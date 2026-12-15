//! Remote command execution with Quick Sudo support, ported from the
//! tiny-rdm auth-orchestration pipeline: `sudo -S` password injection over
//! stdin plus automatic follow-up answers for 2FA/TOTP prompts.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use data_encoding::{BASE32, HEXLOWER};
use hmac::{Hmac, KeyInit, Mac};
use russh::client::Handle;
use russh::ChannelMsg;
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};
use tokio::sync::watch;

use crate::ssh::{channel_ledger, SshClient};

pub const SUDO_EXEC_TIMEOUT: Duration = Duration::from_secs(90);
pub const PLAIN_EXEC_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_AUTH_ROUNDS: u32 = 3;

/// Cancellation outcome for the `*_cancellable` exec variants. Reaching the
/// caller as a regular `Err` is deliberate: every exec error path already
/// funnels through [`abort_exec_channel`], so a cancelled run closes the
/// channel (and lets sshd reap the remote process) instead of leaking it.
pub const EXEC_CANCELLED_MESSAGE: &str = "Remote command was cancelled";

/// A never-firing cancel receiver for call sites that have no cancellation
/// surface (metrics collectors, docker listings, the keepalive probe): they
/// keep the plain signatures while the internals stay cancellation-aware.
pub fn never_cancels() -> watch::Receiver<bool> {
    watch::channel(false).1
}

/// Resolves once a cancellation is requested. A dropped sender (the exec
/// registry entry was removed because the task already finished) counts as
/// "never" so the select arms fall through to normal completion.
async fn wait_cancelled(cancel: &mut watch::Receiver<bool>) {
    loop {
        if *cancel.borrow() {
            return;
        }
        if cancel.changed().await.is_err() {
            // Sender dropped = nobody can cancel anymore: the future must
            // stay PENDING forever. Completing here would make the biased
            // select arms take the cancel branch and instantly fail the exec
            // — `never_cancels()` drops its sender immediately, so every
            // plain/internal exec (metrics, processes, docker, completion)
            // would return "cancelled" without ever dialing the remote.
            std::future::pending::<()>().await;
        }
    }
}

const PASSWORD_PROMPT_PATTERS: &[&str] = &[
    "password:",
    "passphrase:",
    "pass phrase",
    "[sudo] password for",
    "密码:",
    "密码：",
    // 「口令」与既有「密码」同构（评审 round-3 经确认补录）；两档冒号宽度
    // 与「密码」一致。带冒号限定避免误中「口令错误：」这类失败消息。
    "口令:",
    "口令：",
];

const TOTP_PROMPT_PATTERS: &[&str] = &[
    "verification code",
    "verification code:",
    "otp:",
    // JumpServer 堡垒机（koko）的 MFA 提问：[OTP Code]: / [RADIUS Code]:，
    // 指令行 "Please Enter MFA Code."（见 koko pkg/auth/mfa_option.go）。
    "otp code",
    "mfa code",
    // 阿里云 Bastionhost 官方 SSH 运维提问原文："Please Input Mfa Code (SMS):"。
    // "mfa code" 子串本已命中，显式收录防止子串列表收紧后静默失效；
    // 说明行 "Two-Step Verification required" 刻意不入表——那是上下文不是输入位。
    "please input mfa code",
    "mfa:",
    "totp:",
    "2fa code",
    "one-time password",
    "one time password",
    "authentication code",
    "动态密码",
    "验证码",
    "一次性密码",
];

const AUTH_FAILURE_MARKERS: &[&str] = &[
    "sorry, try again",
    "authentication failure",
    "incorrect password",
];

/// Wraps a command in `sh -c '…'` with POSIX single-quote escaping so sudo
/// receives one argument and metacharacters cannot escape the quoting.
pub fn sanitize_sudo_command(command: &str) -> String {
    let escaped = command.replace('\'', r"'\''");
    format!("sh -c '{escaped}'")
}

/// Prompt rendered by the PTY sudo lane. With a PTY the sudo/PAM password
/// reader flushes typed-ahead input (termios TCSAFLUSH), so phase 1's pipe
/// cannot be relied on and recovery rides prompt detection — which needs a
/// prompt that actually renders and matches [`PASSWORD_PROMPT_PATTERNS`].
/// The pipe path's `-p ''` renders nothing and left sudo blocked on the TTY
/// until the exec deadline (every SFTP sudo op hung for its full timeout).
pub(crate) const SUDO_PTY_PROMPT: &str = "[sudo] password: ";

/// Builds the `sudo -S` command line: a silent prompt on the pipe path
/// (password arrives via stdin before any prompt is watched), a detectable
/// prompt on the PTY path (the watcher answers what it can see).
fn sudo_command_line(use_pty: bool, command: &str) -> String {
    let prompt_flag = if use_pty {
        format!("-p '{}'", SUDO_PTY_PROMPT)
    } else {
        "-p ''".to_string()
    };
    format!("sudo -S {prompt_flag} {}", sanitize_sudo_command(command))
}

/// Removes the PTY lane's rendered prompt(s) from the head of exec output so
/// downstream consumers (base64 reads, `echo 1` probes, ls/stat parsers) see
/// only the command's own output. Retry rounds stack several prompts; only
/// leading echoes are stripped.
fn strip_sudo_pty_prompt(output: &str) -> &str {
    let mut current = output;
    while let Some(rest) = current.strip_prefix(SUDO_PTY_PROMPT) {
        current = rest;
    }
    current
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
// 变体名刻意与协议值一一对应（off / password_only / password_plus_otp /
// password_then_otp），共享的 Password 前缀是契约不是冗余。
#[allow(clippy::enum_variant_names)]
pub enum AuthFlowMode {
    /// 2FA 自动应答关闭（0.4.77 起连接表单默认值）：密码类提示照常应答，
    /// OTP/组合提示永不自动回码。存量连接缺省该字段时仍走 PasswordThenOtp，
    /// 运行时语义不受新默认值影响。
    Off,
    PasswordOnly,
    PasswordPlusOtp,
    PasswordThenOtp,
}

impl AuthFlowMode {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "off" | "disabled" => Self::Off,
            "password" | "password_only" => Self::PasswordOnly,
            "password+otp" | "password_totp" | "password_plus_otp" => Self::PasswordPlusOtp,
            _ => Self::PasswordThenOtp,
        }
    }

    /// Canonical protocol name (as stored in Quick Sudo profiles and
    /// reported by `ssh/settings/get`).
    pub fn name(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::PasswordOnly => "password_only",
            Self::PasswordPlusOtp => "password_plus_otp",
            Self::PasswordThenOtp => "password_then_otp",
        }
    }

    fn allows_otp_after_password(self) -> bool {
        match self {
            Self::Off => false,
            Self::PasswordOnly => false,
            Self::PasswordPlusOtp => true,
            Self::PasswordThenOtp => true,
        }
    }

    /// True when a *merged* prompt (one question that asks for both the
    /// password and the code) must be answered with the concatenation. Both
    /// OTP modes do this: a merged prompt cannot be split, so sending only the
    /// password half always fails. `PasswordOnly` / `Off` keep sending the
    /// password half alone — they never auto-answer OTP by definition.
    fn answers_merged_prompt_with_otp(self) -> bool {
        matches!(self, Self::PasswordPlusOtp | Self::PasswordThenOtp)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PromptKind {
    Password,
    Totp,
    Combined,
}

#[derive(Debug, Clone)]
pub enum TotpSecret {
    /// RFC 6238 shared secret with parameters.
    Key {
        key: Vec<u8>,
        digits: u32,
        period: u64,
        algorithm: TotpAlgorithm,
    },
    /// Static numeric code (4-10 digits) that is not time-based.
    Static(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TotpAlgorithm {
    Sha1,
    Sha256,
    Sha512,
}

/// Quick Sudo orchestration settings resolved from a stored connection.
/// Shared behind an `Arc<RwLock<…>>` so runtime settings updates apply to
/// running terminals and exec calls immediately, mirroring tiny-rdm's
/// per-output `resolveAuthOrchestrationForProfile` lookups.
#[derive(Debug, Clone, Default)]
pub struct SudoAuth {
    /// Password piped to `sudo -S`; falls back to the login password.
    pub password: String,
    /// One or more TOTP secrets (newline/semicolon separated in the source
    /// field); rotating OTP selection prefers unused codes with the longest
    /// remaining validity, exactly like tiny-rdm's resolveRotatingOTP.
    /// Usage/committed state lives in the process-global OTP ledgers (see
    /// [`otp_usage_ledger`] / [`committed_otp_ledger`]) so it outlives this
    /// instance.
    pub totp_secrets: Vec<TotpSecret>,
    /// Ledger scope for OTP usage/committed marks (see
    /// [`otp_usage_ledger`] / [`committed_otp_ledger`]): identifies the
    /// credential consumer as `user@host:port` so two connections sharing
    /// one secret do not swallow each other's codes — a code burned on
    /// server A must still be submittable on server B within the same
    /// window. Set by the credential-resolution sites; empty = unscoped
    /// (tests).
    pub otp_ledger_scope: String,
    pub password_prompt_hint: String,
    pub totp_prompt_hint: String,
    pub flow_mode: Option<AuthFlowMode>,
}

impl SudoAuth {
    pub fn new(sudo_password: &str, login_password: &str, totp_secret: &str, hints: Hints) -> Self {
        let password = if sudo_password.trim().is_empty() {
            login_password.to_string()
        } else {
            sudo_password.trim().to_string()
        };
        Self {
            password,
            totp_secrets: parse_totp_secrets(totp_secret),
            password_prompt_hint: hints.password,
            totp_prompt_hint: hints.totp,
            flow_mode: hints.flow_mode,
            ..Default::default()
        }
    }

    pub fn totp_configured(&self) -> bool {
        !self.totp_secrets.is_empty()
    }

    /// True when the auth can answer something (a sudo password or a TOTP
    /// secret); drives whether the in-terminal watcher is attached. With the
    /// flow mode off, a TOTP secret alone answers nothing, so it no longer
    /// justifies arming the watcher.
    pub fn useful(&self) -> bool {
        !self.password.is_empty()
            || (self.totp_configured() && self.flow_mode() != AuthFlowMode::Off)
    }

    fn flow_mode(&self) -> AuthFlowMode {
        self.flow_mode.unwrap_or(AuthFlowMode::PasswordThenOtp)
    }

    fn classify(&self, prompt: &str) -> Option<PromptKind> {
        classify_auth_prompt(prompt, self)
    }

    /// Returns the answer to send for a detected prompt, if one is configured.
    /// OTP answers go through [`Self::take_totp_answer`], so a code that was
    /// already submitted within its replay window is skipped (with a log)
    /// instead of being injected twice.
    pub(crate) fn answer_for(&self, kind: PromptKind) -> Option<String> {
        match kind {
            PromptKind::Password => (!self.password.is_empty()).then(|| self.password.clone()),
            // Flow off: the OTP secret is never spent on prompts (manual 2FA).
            PromptKind::Totp => {
                if self.flow_mode() == AuthFlowMode::Off {
                    None
                } else {
                    self.totp_answer_logged()
                }
            }
            PromptKind::Combined => {
                let password = (!self.password.is_empty()).then(|| self.password.clone())?;
                // 同一条提问里既有密码又有验证码（合并提问）：两种 OTP 模式都
                // 必须拼接——只回密码对真正的合并提问无法通过。没有可用验证码
                // （未配置密钥 / 落在重放窗口）时退回密码单发，把"再问一次"
                // 交给服务器。
                if self.flow_mode().answers_merged_prompt_with_otp() {
                    match self.totp_answer_logged() {
                        Some(code) => Some(format!("{password}{code}")),
                        None => Some(password),
                    }
                } else {
                    Some(password)
                }
            }
        }
    }

    /// Resolves the OTP answer for a prompt, logging (and skipping) when the
    /// only available code was already committed inside its replay window.
    fn totp_answer_logged(&self) -> Option<String> {
        match self.take_totp_answer() {
            Ok(code) => Some(code),
            Err(reason) => {
                eprintln!("[ssh] otp auto-answer skipped: {reason}");
                None
            }
        }
    }

    /// [`Self::answer_for`] 的终端 watcher 变体：OTP 承载型回答（Totp，以及
    /// password_plus_otp 的 Combined）在"唯一可用码已提交且重放窗口未关"时
    /// 返回 `(None, Some(下次可答时刻))`，由调用方推迟到下一个窗口重试；
    /// 其余情形与 `answer_for` 完全一致（永不推迟）。静态恢复码不变，
    /// 重试无意义，同样不推迟。
    pub(crate) fn answer_for_with_retry(&self, kind: PromptKind) -> (Option<String>, Option<u64>) {
        let otp_bearing = self.flow_mode() != AuthFlowMode::Off
            && (matches!(kind, PromptKind::Totp)
                || (kind == PromptKind::Combined
                    && self.flow_mode().answers_merged_prompt_with_otp()));
        if !otp_bearing {
            return (self.answer_for(kind), None);
        }
        match self.take_totp_answer() {
            Ok(code) => {
                let answer = if kind == PromptKind::Combined {
                    format!("{}{code}", self.password)
                } else {
                    code
                };
                (Some(answer), None)
            }
            Err(reason) => {
                eprintln!("[ssh] otp auto-answer deferred: {reason}");
                (None, self.otp_retry_boundary())
            }
        }
    }

    /// 下一个 TOTP 窗口边界（+1s 余量）：此刻之后 `take_totp_answer` 会选中
    /// 全新窗口的码。仅当存在轮转密钥时才有意义；纯静态密钥返回 None。
    fn otp_retry_boundary(&self) -> Option<u64> {
        let now = unix_now();
        let period = self
            .totp_secrets
            .iter()
            .filter_map(|secret| match secret {
                TotpSecret::Key { period, .. } => Some(*period),
                TotpSecret::Static(_) => None,
            })
            .min()?;
        Some((now / period + 1) * period + 1)
    }

    /// Picks the code to auto-submit for an OTP prompt, or explains why the
    /// submission must be skipped: a code that was already injected while its
    /// acceptance window (±1 step) is still open must not be replayed
    /// (tiny-rdm's isOTPUsageMarked semantics, hardened to a hard skip). The
    /// chosen code is marked committed on return, so later prompts in the
    /// same window are skipped instead of re-submitting it.
    pub(crate) fn take_totp_answer(&self) -> Result<String, String> {
        let now = unix_now();
        let selection = self
            .current_totp_selection()
            .ok_or_else(|| "no TOTP secret is configured or currently valid".to_string())?;
        let mut committed = committed_otp_ledger()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        committed.retain(|_, until| is_totp_in_replay_window(now, *until));
        let key = format!(
            "{}|{}|{}",
            self.otp_ledger_scope, selection.fingerprint, selection.code
        );
        if let Some(until) = committed.get(&key).copied() {
            return Err(format!(
                "code {} was already submitted and its replay window (±1 step) stays open for {}s",
                selection.code,
                until.saturating_sub(now)
            ));
        }
        committed.insert(
            key,
            totp_replay_window_expiry(selection.valid_until, selection.period),
        );
        Ok(selection.code)
    }

    /// Picks the OTP code to use right now across all configured secrets.
    /// Ordering: unused codes first (a code this target already submitted
    /// inside its replay window counts as used), then codes with enough of
    /// their window left, then the least recently selected secret — this is
    /// what makes rotation continue **across** TOTP windows, where the
    /// per-window usage marks are gone and every secret has a fresh code —
    /// then longest remaining validity, configured order as the stable
    /// tie-break. When every candidate is used the best code is still
    /// returned as a fallback (the replay guard in [`Self::take_totp_answer`]
    /// decides whether it may actually go out).
    ///
    /// Usage marks live in the process-global usage ledger until their window
    /// expires, so back-to-back MCP exec calls — each resolving a fresh
    /// `SudoAuth` — keep rotating to an unused secret instead of resubmitting
    /// the first secret's code. The last-selected ledger deliberately
    /// outlives a window: with three secrets and one prompt per window the
    /// first secret would otherwise be picked forever.
    fn current_totp_selection(&self) -> Option<TotpSelection> {
        let now = unix_now();
        // Scope marks to this auth's credential consumer so the rotation
        // ledger is shared across calls/sessions for the same target while
        // distinct targets (which validate codes independently) never
        // interfere.
        let scope = self.otp_ledger_scope.as_str();
        let mut usage = otp_usage_ledger()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        usage.retain(|_, valid_until| *valid_until > now);
        // A code another session already injected stays unavailable for its
        // replay window even after this window's usage mark expired (static
        // codes are the case that outlives a single usage window). Treating
        // it as used lets the selector fall through to another secret instead
        // of selecting a code the guard below would refuse.
        let mut committed = committed_otp_ledger()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        committed.retain(|_, until| is_totp_in_replay_window(now, *until));
        let mut rotation = otp_rotation_ledger()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());

        struct Candidate {
            fingerprint: String,
            code: String,
            valid_until: u64,
            period: u64,
            remaining: u64,
            usage_key: String,
            used: bool,
            last_selected: u64,
        }
        let mut candidates: Vec<Candidate> = self
            .totp_secrets
            .iter()
            .map(|secret| {
                let fingerprint = otp_secret_fingerprint(secret);
                match secret {
                    TotpSecret::Static(code) => {
                        let valid_until = now.saturating_add(OTP_STATIC_WINDOW);
                        // Static codes carry no aligned window: keying usage
                        // on the fingerprint alone keeps marks stable across
                        // calls whose `now + window` boundary moved.
                        Candidate {
                            usage_key: format!("{scope}|{fingerprint}|{code}"),
                            fingerprint,
                            code: code.clone(),
                            valid_until,
                            period: OTP_STATIC_WINDOW,
                            remaining: OTP_STATIC_WINDOW,
                            used: false,
                            last_selected: 0,
                        }
                    }
                    TotpSecret::Key {
                        key,
                        digits,
                        period,
                        algorithm,
                    } => {
                        let counter = now / period;
                        let valid_until = (counter + 1) * period;
                        let code = hotp(key, counter, *digits, *algorithm);
                        Candidate {
                            usage_key: format!("{scope}|{fingerprint}|{valid_until}|{code}"),
                            fingerprint,
                            code,
                            valid_until,
                            period: *period,
                            remaining: valid_until.saturating_sub(now),
                            used: false,
                            last_selected: 0,
                        }
                    }
                }
            })
            .filter(|candidate| candidate.valid_until > now)
            .collect();
        for candidate in &mut candidates {
            candidate.used = usage.contains_key(&candidate.usage_key)
                || committed.contains_key(&format!(
                    "{scope}|{}|{}",
                    candidate.fingerprint, candidate.code
                ));
            candidate.last_selected = rotation
                .get(&format!("{scope}|{}", candidate.fingerprint))
                .copied()
                .unwrap_or(0);
        }
        // `sort_by` is stable, so the configured secret order stays the
        // tie-break. Least-recently-selected before the remaining-validity
        // comparison is what rotates across windows; the enough-remaining
        // tier only steers away from a code that is about to expire.
        candidates.sort_by(|a, b| {
            a.used
                .cmp(&b.used)
                .then(
                    (b.remaining >= OTP_MIN_REMAINING_SECS)
                        .cmp(&(a.remaining >= OTP_MIN_REMAINING_SECS)),
                )
                .then(a.last_selected.cmp(&b.last_selected))
                .then(b.remaining.cmp(&a.remaining))
        });
        let chosen = candidates.first()?;
        usage.insert(chosen.usage_key.clone(), chosen.valid_until);
        rotation.insert(format!("{scope}|{}", chosen.fingerprint), now);
        rotation.retain(|_, last| now.saturating_sub(*last) <= OTP_ROTATION_MEMORY_SECS);
        Some(TotpSelection {
            fingerprint: chosen.fingerprint.clone(),
            code: chosen.code.clone(),
            valid_until: chosen.valid_until,
            period: chosen.period,
        })
    }
}

/// Process-global ledger of OTP selections, keyed by usage key (see
/// [`current_totp_selection`]) with the selection's window expiry as the
/// value. Global — not per `SudoAuth` — because MCP exec calls resolve a
/// fresh instance per call while rotation must survive across calls, which
/// mirrors tiny-rdm's service-level `markOTPUsage`; in-memory only, cleared
/// on sidecar restart.
fn otp_usage_ledger() -> &'static Mutex<HashMap<String, u64>> {
    static LEDGER: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    LEDGER.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Process-global rotation history: `scope|secret-fingerprint -> unix seconds
/// of the last selection`. The usage ledger above only lasts one TOTP window,
/// so it cannot carry rotation across windows; this ledger can, making one
/// prompt per window cycle A→B→C instead of always restarting at A. Entries
/// older than [`OTP_ROTATION_MEMORY_SECS`] are pruned on every selection.
fn otp_rotation_ledger() -> &'static Mutex<HashMap<String, u64>> {
    static LEDGER: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    LEDGER.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Process-global record of codes already auto-submitted, keyed by
/// `scope|secret-fingerprint|code` with their replay-window expiry
/// (`validUntil + period`, i.e. including the ±1-step acceptance slack).
/// Global for the same reason as [`otp_usage_ledger`].
fn committed_otp_ledger() -> &'static Mutex<HashMap<String, u64>> {
    static LEDGER: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    LEDGER.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Serializes tests that touch the process-global OTP ledgers and hands
/// each one a clean slate: hold the returned guard for the whole test so
/// parallel tests neither share marks nor wipe each other mid-run.
#[cfg(test)]
fn otp_ledger_test_guard() -> std::sync::MutexGuard<'static, ()> {
    static SERIAL: OnceLock<Mutex<()>> = OnceLock::new();
    let serial = SERIAL.get_or_init(|| Mutex::new(()));
    let guard = serial.lock().unwrap_or_else(|poison| poison.into_inner());
    otp_usage_ledger()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clear();
    committed_otp_ledger()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clear();
    otp_rotation_ledger()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clear();
    guard
}

/// Stable ledger-key prefix for a secret: a short SHA-256 fingerprint of
/// its canonical form (key material, digits, period, algorithm — or the
/// static code), so marks written by one resolved `SudoAuth` match lookups
/// from the next call regardless of how the secret list was ordered or
/// merged. Only the fingerprint is stored, never the secret.
fn otp_secret_fingerprint(secret: &TotpSecret) -> String {
    let canonical = match secret {
        TotpSecret::Key {
            key,
            digits,
            period,
            algorithm,
        } => format!("k:{}:{digits}:{period}:{algorithm:?}", HEXLOWER.encode(key)),
        TotpSecret::Static(code) => format!("s:{code}"),
    };
    let digest = Sha256::digest(canonical.as_bytes());
    HEXLOWER.encode(&digest)[..16].to_string()
}

/// Ledger scope for the connection a resolved [`SudoAuth`] serves: the OTP
/// usage/committed marks are keyed per target so back-to-back calls against
/// the same host rotate across their shared ledger while a second host
/// reusing the same secret is never blocked by the first host's history.
pub fn otp_ledger_scope_for(username: &str, host: &str, port: u16) -> String {
    format!("{username}@{host}:{port}")
}

/// Nominal replay window for static OTP codes, which carry no period of
/// their own (mirrors tiny-rdm's `otpReuseWindowFallback`).
const OTP_STATIC_WINDOW: u64 = 30;
/// A rotating code with less than this much of its window left is used only
/// when no other candidate has more: submitting it risks the code rolling
/// over while it travels to the server (the original `>= 5s` rule).
const OTP_MIN_REMAINING_SECS: u64 = 5;
/// How long a secret stays "recently selected" for rotation. Long enough to
/// span any TOTP period the parser accepts (<= 120s) and everyday sudo
/// gaps, short enough that removed/re-added secrets do not stay stale.
const OTP_ROTATION_MEMORY_SECS: u64 = 24 * 60 * 60;

/// One OTP selection with the data the replay guard needs.
struct TotpSelection {
    /// Ledger-key prefix identifying the secret the code came from.
    fingerprint: String,
    code: String,
    /// Unix seconds after which the code's own window expires.
    valid_until: u64,
    /// Secret period (or the static fallback window).
    period: u64,
}

/// Replay-window expiry for a committed code: its nominal validity plus one
/// extra step, because servers commonly accept the previous and next
/// window's code alongside the current one (the ±1-step slack).
pub fn totp_replay_window_expiry(valid_until: u64, period: u64) -> u64 {
    valid_until.saturating_add(period)
}

/// True while a committed code must not be auto-submitted again.
pub fn is_totp_in_replay_window(now: u64, committed_until: u64) -> bool {
    now <= committed_until
}

/// How often the per-connection sudo keepalive refreshes the timestamp:
/// 4 minutes, comfortably under every common sudo `timestamp_timeout`
/// (tiny-rdm's sudoKeepaliveLoop refreshes on the same order).
pub const SUDO_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(240);

/// Consecutive failed `sudo -nv` validations after which the keepalive loop
/// stops itself (the timestamp is gone; the next sudo exec re-registers).
pub const SUDO_KEEPALIVE_MAX_FAILURES: u32 = 2;

/// Advances the sudo keepalive consecutive-failure counter: success resets
/// it, a failure increments it, and reaching
/// [`SUDO_KEEPALIVE_MAX_FAILURES`] returns `None` — the caller must stop the
/// loop and drop its registration.
pub fn keepalive_failure_step(failures: u32, succeeded: bool) -> Option<u32> {
    if succeeded {
        return Some(0);
    }
    let next = failures + 1;
    (next < SUDO_KEEPALIVE_MAX_FAILURES).then_some(next)
}

#[derive(Debug, Clone, Default)]
pub struct Hints {
    pub password: String,
    pub totp: String,
    pub flow_mode: Option<AuthFlowMode>,
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0)
}

/// Parses one or more TOTP secrets separated by newlines or semicolons
/// (tiny-rdm's multi-secret `TOTPSecretRefs` equivalent).
pub fn parse_totp_secrets(input: &str) -> Vec<TotpSecret> {
    input
        .split(['\n', '\r', ';'])
        .filter_map(parse_totp_secret)
        .collect()
}

/// Parses a TOTP secret reference: an `otpauth://totp/…` URI, a base32 key,
/// or a static numeric code. Returns `None` for empty or unusable values.
pub fn parse_totp_secret(input: &str) -> Option<TotpSecret> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed
        .strip_prefix("otpauth://")
        .or_else(|| trimmed.strip_prefix("OTPAUTH://"))
    {
        return parse_otpauth(rest);
    }
    if is_numeric_otp(trimmed) {
        return Some(TotpSecret::Static(trimmed.to_string()));
    }
    let key = BASE32
        .decode(trimmed.to_ascii_uppercase().as_bytes())
        .ok()?;
    if key.is_empty() {
        return None;
    }
    Some(TotpSecret::Key {
        key,
        digits: 6,
        period: 30,
        algorithm: TotpAlgorithm::Sha1,
    })
}

fn parse_otpauth(rest: &str) -> Option<TotpSecret> {
    let (scheme_path, query) = rest.split_once('?').unwrap_or((rest, ""));
    if !scheme_path
        .split('/')
        .next()
        .is_some_and(|label| label.eq_ignore_ascii_case("totp"))
    {
        return None;
    }
    let mut secret = None;
    let mut digits = 6_u32;
    let mut period = 30_u64;
    let mut algorithm = TotpAlgorithm::Sha1;
    for pair in query.split('&') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        match key {
            "secret" => {
                secret = BASE32
                    .decode(value.to_ascii_uppercase().as_bytes())
                    .ok()
                    .filter(|decoded| !decoded.is_empty());
            }
            "digits" => digits = value.parse().ok().filter(|d| (6..=8).contains(d))?,
            "period" => period = value.parse().ok().filter(|&p| (1..=120).contains(&p))?,
            "algorithm" => {
                algorithm = match value.to_ascii_uppercase().as_str() {
                    "SHA256" => TotpAlgorithm::Sha256,
                    "SHA512" => TotpAlgorithm::Sha512,
                    _ => TotpAlgorithm::Sha1,
                };
            }
            _ => {}
        }
    }
    Some(TotpSecret::Key {
        key: secret?,
        digits,
        period,
        algorithm,
    })
}

fn is_numeric_otp(input: &str) -> bool {
    (4..=10).contains(&input.len()) && input.bytes().all(|byte| byte.is_ascii_digit())
}

fn hotp(key: &[u8], counter: u64, digits: u32, algorithm: TotpAlgorithm) -> String {
    let message = counter.to_be_bytes();
    let digest: Vec<u8> = match algorithm {
        TotpAlgorithm::Sha1 => {
            let mut mac = <Hmac<Sha1> as KeyInit>::new_from_slice(key)
                .expect("HMAC accepts keys of any length");
            mac.update(&message);
            mac.finalize().into_bytes().to_vec()
        }
        TotpAlgorithm::Sha256 => {
            let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(key)
                .expect("HMAC accepts keys of any length");
            mac.update(&message);
            mac.finalize().into_bytes().to_vec()
        }
        TotpAlgorithm::Sha512 => {
            let mut mac = <Hmac<Sha512> as KeyInit>::new_from_slice(key)
                .expect("HMAC accepts keys of any length");
            mac.update(&message);
            mac.finalize().into_bytes().to_vec()
        }
    };
    let offset = (digest[digest.len() - 1] & 0x0f) as usize;
    let binary = ((digest[offset] as u32 & 0x7f) << 24)
        | ((digest[offset + 1] as u32) << 16)
        | ((digest[offset + 2] as u32) << 8)
        | digest[offset + 3] as u32;
    let code = binary % 10_u32.pow(digits);
    format!("{code:0width$}", width = digits as usize)
}

/// Strips ANSI escape sequences and non-printable control characters, then
/// trims the result so prompt fragments can be matched reliably.
pub fn normalize_auth_prompt_text(input: &str) -> String {
    let stripped = strip_ansi_control_sequences(&input.replace('\r', "\n"));
    let cleaned: String = stripped
        .chars()
        .filter(|&character| {
            character == '\n' || character == '\t' || character == ' ' || !character.is_control()
        })
        .collect();
    cleaned.trim().to_string()
}

/// Hard cap for custom prompt hints so a runaway `settings/set` update (or a
/// malformed host-provided config) cannot store unbounded junk on the
/// connection and every live session.
pub const MAX_PROMPT_HINT_LEN: usize = 512;

/// Normalizes a user-provided prompt hint for reliable matching: strips ANSI
/// escape sequences and control characters, trims, and caps the length.
/// Malformed hints degrade to their printable residue instead of poisoning
/// the prompt classifier or the stored connection.
pub fn sanitize_prompt_hint(input: &str) -> String {
    let mut normalized = normalize_auth_prompt_text(input);
    if normalized.len() > MAX_PROMPT_HINT_LEN {
        // Cut on a char boundary so the hint stays valid UTF-8.
        let mut end = MAX_PROMPT_HINT_LEN;
        while !normalized.is_char_boundary(end) {
            end -= 1;
        }
        normalized.truncate(end);
    }
    normalized
}

/// Strips ANSI escape sequences (CSI/OSC/2-byte escapes) while keeping every
/// other byte, including CR/LF and whitespace. Shared by the auth-prompt
/// normalizer and the telnet declarative watch, which matches anchored
/// success/failure regexes against terminal output (NyaTerm strips ANSI the
/// same way before its auto-login matching).
pub(crate) fn strip_ansi_control_sequences(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != 0x1b {
            output.push(bytes[index]);
            index += 1;
            continue;
        }
        if index + 1 >= bytes.len() {
            break;
        }
        match bytes[index + 1] {
            b'[' => {
                index += 2;
                while index < bytes.len() && !(0x40..=0x7e).contains(&bytes[index]) {
                    index += 1;
                }
                index += 1;
            }
            b']' => {
                index += 2;
                while index < bytes.len() {
                    if bytes[index] == 0x07 {
                        break;
                    }
                    if bytes[index] == 0x1b && index + 1 < bytes.len() && bytes[index + 1] == b'\\'
                    {
                        index += 1;
                        break;
                    }
                    index += 1;
                }
                index += 1;
            }
            _ => index += 2,
        }
    }
    String::from_utf8_lossy(&output).into_owned()
}

pub(crate) fn classify_auth_prompt(prompt: &str, auth: &SudoAuth) -> Option<PromptKind> {
    let trimmed = normalize_auth_prompt_text(prompt);
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_lowercase();
    // Hints are matched against the normalized prompt text, so legacy or
    // host-provided hints carrying control characters/ANSI sequences are
    // normalized the same way instead of never matching.
    let password_hint = normalize_auth_prompt_text(&auth.password_prompt_hint).to_lowercase();
    let password_hint_matched = !password_hint.is_empty() && lower.contains(&password_hint);
    let totp_hint = normalize_auth_prompt_text(&auth.totp_prompt_hint).to_lowercase();
    let totp_hint_matched = !totp_hint.is_empty() && lower.contains(&totp_hint);
    let password_builtin = PASSWORD_PROMPT_PATTERS.iter().any(|p| lower.contains(p));
    let totp_builtin = TOTP_PROMPT_PATTERS.iter().any(|p| lower.contains(p));
    // OTP 信号优先于用户自定义的"密码提示词"：堡垒机把 MFA 提问写成
    // "[OTP Code]: "，用户若把这串可见文案填进密码提示词字段，旧逻辑会把
    // 提问判成密码提问、把登录密码当作验证码回给服务器（必然认证失败，
    // issue #30）。只有内置密码模式才允许把提问拉回密码侧。
    let password_matched =
        password_builtin || (password_hint_matched && !totp_builtin && !totp_hint_matched);
    let totp_matched = totp_builtin || totp_hint_matched;
    match (password_matched, totp_matched) {
        (true, true) => Some(PromptKind::Combined),
        (false, true) => Some(PromptKind::Totp),
        (true, false) => Some(PromptKind::Password),
        (false, false) => None,
    }
}

/// Reclassifies a chunk that matched both the password and OTP patterns once
/// the password has already been supplied. The pipe lane pre-pipes the
/// password, so sudo reads it immediately and the PAM OTP prompt follows in
/// the same write (no tty means no echo newline to split them); treating that
/// as a merged prompt would let the "password already answered" guard drop the
/// whole chunk and leave sudo waiting for a code until the exec deadline.
fn effective_prompt_kind(kind: PromptKind, password_answered: bool) -> PromptKind {
    if kind == PromptKind::Combined && password_answered {
        PromptKind::Totp
    } else {
        kind
    }
}

pub(crate) fn can_respond_to_prompt(
    mode: AuthFlowMode,
    kind: PromptKind,
    password_answered: bool,
) -> bool {
    match kind {
        // `exec_with_sudo` pipes the password before any prompt is watched
        // (`password_answered` starts true); answering a visible password
        // prompt again would queue a second password line and shift every
        // later OTP answer one read out of position.
        PromptKind::Password => !password_answered,
        PromptKind::Totp => {
            mode.allows_otp_after_password()
                && (mode != AuthFlowMode::PasswordThenOtp || password_answered)
        }
        PromptKind::Combined => {
            // 合并提问（同一条提问里既有密码又有验证码）：密码尚未通过管道
            // 喂入/此前未应答时四种模式都会应答——OTP 模式拼接验证码，密码
            // 类模式只回密码半边。密码已经喂过后再出现的"合并提问"只可能
            // 来自命令自身的输出（伪提示词）：再答一次会把 Quick Sudo 密码
            // （甚至烧掉一枚 TOTP 码）写进命令 stdin，随命令输出回显泄漏。
            !password_answered
        }
    }
}

/// Result of a remote command execution.
pub struct ExecOutcome {
    pub output: String,
    pub exit_code: i32,
}

/// One CHANNEL_REQUEST "env" entry with its failure policy. Built-in
/// defaults stay best-effort: default sshd configs only `AcceptEnv LANG`
/// and `LC_*`, so e.g. the internal `SUDO_ASKPASS` clear is commonly
/// refused and the caller must not care. Client-specified `setEnv` entries
/// are strict — a silently dropped variable changes what the remote command
/// ends up seeing.
#[derive(Debug, PartialEq, Eq)]
struct ChannelEnv {
    key: String,
    value: String,
    strict: bool,
}

/// Merges built-in channel env defaults with the connection's client
/// `setEnv` entries: user entries win on duplicate keys and every variable
/// ends up requested exactly once — dedup is decided locally here instead
/// of relying on server-side ordering of duplicate env requests.
fn merge_channel_env(defaults: &[(&str, &str)], user_env: &[(String, String)]) -> Vec<ChannelEnv> {
    let mut merged: Vec<ChannelEnv> = defaults
        .iter()
        .map(|(key, value)| ChannelEnv {
            key: (*key).to_string(),
            value: (*value).to_string(),
            strict: false,
        })
        .collect();
    for (key, value) in user_env {
        match merged.iter_mut().find(|entry| entry.key == *key) {
            Some(slot) => {
                slot.value = value.clone();
                slot.strict = true;
            }
            None => merged.push(ChannelEnv {
                key: key.clone(),
                value: value.clone(),
                strict: true,
            }),
        }
    }
    merged
}

/// Requests the merged environment on a session channel before its
/// shell/exec request. Strict (user-configured) entries fail the whole
/// channel setup with the variable named; best-effort defaults keep the
/// historical swallow-and-continue behavior. russh's `set_env` is
/// fire-and-forget, so "failure" here means a broken channel/transport —
/// a server that drops a variable for lack of `AcceptEnv` stays silent by
/// protocol design, exactly like the ssh(1) client.
async fn apply_channel_env(
    channel: &mut russh::Channel<russh::client::Msg>,
    env: &[ChannelEnv],
) -> Result<(), String> {
    for entry in env {
        if let Err(error) = channel.set_env(true, &entry.key, &entry.value).await {
            if entry.strict {
                return Err(format!(
                    "Failed to set remote environment variable '{}': {error}",
                    entry.key
                ));
            }
        }
    }
    Ok(())
}

/// Requests a connection's client-specified `setEnv` entries on a bare
/// channel (interactive session path; no built-in defaults to merge).
/// Semantics are the client-specified half of ssh's SetEnv/SendEnv: only
/// entries from this connection's config are transmitted, never the local
/// process environment.
pub(crate) async fn apply_connection_env(
    channel: &mut russh::Channel<russh::client::Msg>,
    set_env: &[(String, String)],
) -> Result<(), String> {
    apply_channel_env(channel, &merge_channel_env(&[], set_env)).await
}

/// Runs a command without privilege escalation on a new channel.
pub async fn exec_plain(
    handle: &Handle<SshClient>,
    command: &str,
    timeout: Duration,
    set_env: &[(String, String)],
) -> Result<ExecOutcome, String> {
    exec_plain_cancellable(handle, command, timeout, set_env, &mut never_cancels()).await
}

/// [`exec_plain`] with a cancellation surface: the signal is honored at the
/// next await point (channel open, env/exec start, output collection), and a
/// cancelled run always closes the channel through the regular error path —
/// dropping a russh `Channel` never sends SSH_MSG_CHANNEL_CLOSE, so the
/// remote process would survive the task (a mid-authentication `sudo` keeps
/// the timestamp lock and deadlocks every later sudo on the connection).
pub async fn exec_plain_cancellable(
    handle: &Handle<SshClient>,
    command: &str,
    timeout: Duration,
    set_env: &[(String, String)],
    cancel: &mut watch::Receiver<bool>,
) -> Result<ExecOutcome, String> {
    exec_plain_watched(handle, command, timeout, set_env, cancel, None).await
}

/// [`exec_plain_cancellable`] with an optional [`ExecWatch`]: stdout/stderr
/// chunks are streamed to the observer as they arrive and `timeout` becomes an
/// idle limit (any chunk re-arms it) instead of a total-duration limit.
pub async fn exec_plain_watched(
    handle: &Handle<SshClient>,
    command: &str,
    timeout: Duration,
    set_env: &[(String, String)],
    cancel: &mut watch::Receiver<bool>,
    watch: Option<&ExecWatch>,
) -> Result<ExecOutcome, String> {
    // Dial: no exec issued yet, so a plain error return leaks nothing.
    let (mut channel, _ledger) = tokio::select! {
        biased;
        _ = wait_cancelled(cancel) => return Err(EXEC_CANCELLED_MESSAGE.to_string()),
        opened = channel_ledger::open_session_guarded(handle, "exec") =>
            opened.map_err(|error| format!("Failed to open exec channel: {error}"))?,
    };
    // env/exec start: the command may have been accepted by the time the
    // cancel lands, so this arm closes the channel before returning.
    tokio::select! {
        biased;
        _ = wait_cancelled(cancel) => {
            // 取消落在 env/exec 启动竞速里：exec 请求可能已发出（进程已
            // 在对端拉起），统一走 abort 逐级 signal 兜住这个竞态（W02）。
            return Err(
                abort_exec_channel(&mut channel, false, EXEC_CANCELLED_MESSAGE.to_string()).await
            );
        }
        started = async {
            apply_connection_env(&mut channel, set_env).await?;
            channel
                .exec(true, command.as_bytes())
                .await
                .map_err(|error| format!("Failed to start command: {error}"))
        } => started?,
    }
    match run_to_completion(&mut channel, timeout, None, cancel, watch).await {
        Ok(outcome) => Ok(outcome),
        Err(error) => Err(abort_exec_channel(&mut channel, false, error).await),
    }
}

/// Runs a command with Quick Sudo: pipes the password to `sudo -S` stdin and,
/// while the command is still authenticating, watches the prompt stream for
/// 2FA/TOTP follow-up prompts and answers them automatically. When no
/// password is configured it falls back to non-interactive `sudo -n`.
pub async fn exec_with_sudo(
    handle: &Handle<SshClient>,
    auth: &SudoAuth,
    command: &str,
    timeout: Duration,
    use_pty: bool,
    set_env: &[(String, String)],
) -> Result<ExecOutcome, String> {
    exec_with_sudo_cancellable(
        handle,
        auth,
        command,
        timeout,
        use_pty,
        set_env,
        &mut never_cancels(),
    )
    .await
}

/// [`exec_with_sudo`] with a cancellation surface (same semantics as
/// [`exec_plain_cancellable`]: cancel lands at the next await point and the
/// channel is always closed, so an interrupted `sudo -S` releases the
/// timestamp lock).
pub async fn exec_with_sudo_cancellable(
    handle: &Handle<SshClient>,
    auth: &SudoAuth,
    command: &str,
    timeout: Duration,
    use_pty: bool,
    set_env: &[(String, String)],
    cancel: &mut watch::Receiver<bool>,
) -> Result<ExecOutcome, String> {
    exec_with_sudo_watched(
        handle, auth, command, timeout, use_pty, set_env, cancel, None,
    )
    .await
}

/// [`exec_with_sudo_cancellable`] with an optional [`ExecWatch`] (streamed
/// output, idle-limit `timeout`); authentication handling is unchanged.
#[allow(clippy::too_many_arguments)]
pub async fn exec_with_sudo_watched(
    handle: &Handle<SshClient>,
    auth: &SudoAuth,
    command: &str,
    timeout: Duration,
    use_pty: bool,
    set_env: &[(String, String)],
    cancel: &mut watch::Receiver<bool>,
    watch: Option<&ExecWatch>,
) -> Result<ExecOutcome, String> {
    if auth.password.is_empty() {
        let command_line = format!("sudo -n {}", sanitize_sudo_command(command));
        let (mut channel, _ledger) = tokio::select! {
            biased;
            _ = wait_cancelled(cancel) => return Err(EXEC_CANCELLED_MESSAGE.to_string()),
            opened = channel_ledger::open_session_guarded(handle, "sudo") =>
                opened.map_err(|error| format!("Failed to open sudo channel: {error}"))?,
        };
        tokio::select! {
            biased;
            _ = wait_cancelled(cancel) => {
                // 取消落在 env/exec 启动竞速里：统一走 abort 兜住竞态（W02，
                // 见 exec_plain_watched 同款注释）。
                return Err(
                    abort_exec_channel(&mut channel, false, EXEC_CANCELLED_MESSAGE.to_string())
                        .await
                );
            }
            started = async {
                apply_connection_env(&mut channel, set_env).await?;
                channel
                    .exec(true, command_line.as_bytes())
                    .await
                    .map_err(|error| format!("Failed to start sudo command: {error}"))
            } => started?,
        }
        let outcome = match run_to_completion(&mut channel, timeout, None, cancel, watch).await {
            Ok(outcome) => outcome,
            Err(error) => return Err(abort_exec_channel(&mut channel, false, error).await),
        };
        if outcome.exit_code != 0 {
            return Err(format!(
                "sudo exited {}: {} (no password configured - run sudo in the terminal first or configure Quick Sudo)",
                outcome.exit_code, outcome.output
            ));
        }
        return Ok(outcome);
    }

    let command_line = sudo_command_line(use_pty, command);
    let (mut channel, _ledger) = tokio::select! {
        biased;
        _ = wait_cancelled(cancel) => return Err(EXEC_CANCELLED_MESSAGE.to_string()),
        opened = channel_ledger::open_session_guarded(handle, "sudo") =>
            opened.map_err(|error| format!("Failed to open sudo channel: {error}"))?,
    };
    if use_pty {
        // Some PAM stacks only prompt correctly with a TTY. With a PTY the
        // prompt arrives on the merged stdout stream instead of stderr.
        let _ = channel
            .request_pty(true, "xterm-256color", 24, 80, 0, 0, &[])
            .await;
    }
    // Client setEnv entries are merged with (and win over) the internal
    // SUDO_ASKPASS clear: each variable is requested exactly once with the
    // user value taking precedence, so the two env sources cannot fight
    // over the same key via server-side ordering of duplicate requests.
    let env = merge_channel_env(&[("SUDO_ASKPASS", "")], set_env);
    tokio::select! {
        biased;
        _ = wait_cancelled(cancel) => {
            // 取消落在 env/exec 启动竞速里：统一走 abort 兜住竞态（W02，
            // 见 exec_plain_watched 同款注释）。
            return Err(
                abort_exec_channel(&mut channel, false, EXEC_CANCELLED_MESSAGE.to_string()).await
            );
        }
        started = async {
            apply_channel_env(&mut channel, &env).await?;
            channel
                .exec(true, command_line.as_bytes())
                .await
                .map_err(|error| format!("Failed to start sudo command: {error}"))
        } => started?,
    }

    // Phase 1 (pipe path only): hand sudo the password, with the OTP code
    // (when configured) queued right behind it - `sudo -S` and its PAM stack
    // read the factors sequentially from stdin. With a PTY nothing is
    // pre-piped: the password reader flushes typed-ahead input (termios
    // TCSAFLUSH in the password readers), so the write would be discarded
    // (and echoed into the output stream before the flush) — the watcher
    // below answers the rendered prompt instead.
    let otp_piped = if !use_pty {
        let mut payload = format!("{}\n", auth.password).into_bytes();
        let mut otp_piped = false;
        if let Some(code) = auth.totp_answer_logged() {
            // Already-committed codes inside their replay window are skipped by
            // the watcher path below instead.
            let mut otp_line = code.into_bytes();
            otp_line.push(b'\n');
            payload.extend_from_slice(&otp_line);
            otp_piped = true;
        }
        if let Err(error) = channel.data(payload.as_slice()).await {
            return Err(abort_exec_channel(
                &mut channel,
                false,
                format!("Failed to write sudo password: {error}"),
            )
            .await);
        }
        otp_piped
    } else {
        false
    };

    // Phase 2: watch for follow-up prompts and collect output. On the pipe
    // path both factors were piped, so the watcher only answers hosts that
    // re-prompt and reports sudo's authentication failures; on the PTY path
    // it answers the rendered password/OTP prompts from scratch.
    let outcome = match run_to_completion(
        &mut channel,
        timeout,
        Some((auth, use_pty, otp_piped)),
        cancel,
        watch,
    )
    .await
    {
        Ok(outcome) => outcome,
        Err(error) => return Err(abort_exec_channel(&mut channel, use_pty, error).await),
    };
    if outcome.exit_code != 0 {
        return Err(format!(
            "sudo exited {}: {}",
            outcome.exit_code, outcome.output
        ));
    }
    if use_pty {
        // The rendered prompt rode the merged PTY stream ahead of the
        // command's own output; strip it so base64 reads, `echo 1` probes
        // and ls/stat parsers see only the command output.
        return Ok(ExecOutcome {
            output: strip_sudo_pty_prompt(&outcome.output).to_string(),
            exit_code: outcome.exit_code,
        });
    }
    Ok(outcome)
}

/// Aborts an exec channel after a failed/aborted remote run. Dropping a
/// russh `Channel` does NOT send SSH_MSG_CHANNEL_CLOSE, so the remote
/// process would keep waiting on stdin forever - a mid-authentication
/// `sudo` holds the sudo timestamp lock and deadlocks every later sudo on
/// the connection. Close the channel so sshd reaps the process.
///
/// W02：仅 EOF+CLOSE 不够——非 PTY 通道的关闭不通知远端子进程，被取消的
/// `tail -f` / `docker logs -f` 这类命令会带着它的 sshd 会话继续运行
/// （MaxSessions 泄漏）。abort 先逐级 SSH signal 再关闭，覆盖两种情形：
/// exec 已启动（命令任意，按可能长驻判定）；取消落在 env/exec 启动竞速
/// 里（exec 请求可能已在对端拉起进程，signal 同样兜住）。PTY 会话 sshd
/// 关闭时已对进程组发信号，无需客户端重复发（判定见
/// `ssh::exec_cancel::needs_signal_reap`）。非 PTY 总等待上限 200ms
/// （级间 settle 各 100ms），超时即升级返回。
async fn abort_exec_channel(
    channel: &mut russh::Channel<russh::client::Msg>,
    use_pty: bool,
    error: String,
) -> String {
    // exec 已启动，命令任意：按可能长驻判定（跟随命令走这条路径回收）。
    if crate::ssh::exec_cancel::needs_signal_reap(use_pty, true) {
        crate::ssh::exec_cancel::signal_and_close(channel).await;
    } else {
        let _ = channel.eof().await;
        let _ = channel.close().await;
    }
    error
}

/// True when the failure happened before the remote command could have
/// started (dead pooled transport, refused channel open): retrying the tool
/// call cannot double-execute the command. Anything after `channel.exec()`
/// was accepted is NOT retry-safe (the command may have run server-side), so
/// those errors stay terminal and the caller decides whether rerunning is
/// safe.
pub fn is_pre_exec_transport_error(error: &str) -> bool {
    const PRE_EXEC_MARKERS: [&str; 4] = [
        "Failed to open exec channel",
        "Failed to open sudo channel",
        "Failed to start command",
        "Failed to start sudo command",
    ];
    PRE_EXEC_MARKERS.iter().any(|marker| error.contains(marker))
}

/// `(auth, use_pty, otp_piped)` — the third flag records that the OTP code
/// was already piped to stdin in phase 1, so the watcher must treat the
/// prompt that consumed it as answered instead of burning the next
/// secret's code on the same prompt.
type PromptContext<'a> = (&'a SudoAuth, bool, bool);

const SUDO_WAIT_TIMEOUT_MESSAGE: &str =
    "Timed out waiting for the remote command to finish. The command may \
     STILL be running on the remote host - check for stray processes or \
     package-manager locks before retrying; for long jobs start them \
     detached (ssh_run_bg + ssh_task_status) instead of extending the wait.";

/// Extra time granted to an exec whose OTP answer has to wait for the next
/// TOTP window. One full code period (60s in the slowest common setup) plus
/// margin; a boundary farther away than this cannot plausibly belong to the
/// configured secret, so the call fails fast instead of stretching the wait.
const OTP_DEFER_GRACE: Duration = Duration::from_secs(70);

/// Result of inspecting one output chunk for an authentication prompt.
enum PromptAction {
    /// Nothing recognized, or a prompt this auth/mode must not answer.
    Ignore,
    /// The answer was written to the channel stdin.
    Answered,
    /// The only usable TOTP code was already submitted for this target. The
    /// prompt is still displayed remotely; ask again at the returned unix
    /// second (next code window) instead of leaving it unanswered until the
    /// exec deadline.
    Deferred { kind: PromptKind, at: u64 },
    /// The prompt can never be answered automatically, or the channel write
    /// failed; abort the exec with this message.
    Failure(String),
}

/// Scheduling outcome for a deferred OTP prompt.
#[derive(Debug, PartialEq, Eq)]
enum OtpRetryPlan {
    /// The next window lands inside the original deadline.
    Wait,
    /// The next window lands past the deadline but within [`OTP_DEFER_GRACE`];
    /// the deadline may be pushed once to cover it.
    Extend,
    /// Too far away to be a window of the configured secret.
    TooLate,
}

fn plan_otp_retry(wait: Duration, remaining: Duration) -> OtpRetryPlan {
    if wait <= remaining {
        OtpRetryPlan::Wait
    } else if wait <= remaining.saturating_add(OTP_DEFER_GRACE) {
        OtpRetryPlan::Extend
    } else {
        OtpRetryPlan::TooLate
    }
}

/// Observer for a long-running remote command (folder-archive extraction):
/// stdout chunks are forwarded in arrival order instead of buffered in the
/// outcome, and the exec `timeout` turns into an idle limit that every
/// received chunk re-arms. Whether the command succeeded is the observer's
/// call (it reads its own protocol lines), not the channel exit status.
pub struct ExecWatch {
    chunks: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
}

impl ExecWatch {
    pub fn new(chunks: tokio::sync::mpsc::UnboundedSender<Vec<u8>>) -> Self {
        Self { chunks }
    }

    fn forward(&self, data: &[u8]) {
        // A dropped receiver only means nobody listens any more.
        let _ = self.chunks.send(data.to_vec());
    }
}

/// Per-stream output ceiling for `run_to_completion`. A hostile or merely
/// over-productive remote (`cat /dev/urandom`) would otherwise balloon
/// sidecar memory until the deadline; past the cap chunks are dropped while
/// the read loop keeps draining so the channel never back-pressures.
const MAX_EXEC_OUTPUT_BYTES: usize = 16 * 1024 * 1024;

fn append_capped(buffer: &mut Vec<u8>, data: &[u8]) {
    if buffer.len() >= MAX_EXEC_OUTPUT_BYTES {
        return;
    }
    let remaining = MAX_EXEC_OUTPUT_BYTES - buffer.len();
    let take = data.len().min(remaining);
    buffer.extend_from_slice(&data[..take]);
}

async fn run_to_completion(
    channel: &mut russh::Channel<russh::client::Msg>,
    timeout: Duration,
    prompt_context: Option<PromptContext<'_>>,
    cancel: &mut watch::Receiver<bool>,
    watch: Option<&ExecWatch>,
) -> Result<ExecOutcome, String> {
    let mut deadline = tokio::time::Instant::now() + timeout;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code: Option<i32> = None;
    let mut closed = false;
    let mut auth_rounds = 0_u32;
    // A deferred OTP answer: the prompt stays on screen remotely and becomes
    // answerable at the next code window. Storing the kind lets the timer arm
    // retry without re-classifying (the prompt line is already gone).
    let mut pending_otp: Option<(PromptKind, tokio::time::Instant)> = None;
    let mut deadline_extended = false;
    // The pipe path pre-pipes the password before any prompt is watched
    // (`password_answered` starts true); on the PTY path nothing is
    // pre-piped — the flushed write never reached sudo — so the rendered
    // prompt must be answered from scratch.
    let mut password_answered = prompt_context
        .as_ref()
        .map(|(_, use_pty, _)| !use_pty)
        .unwrap_or(false);
    let mut otp_answered = prompt_context
        .as_ref()
        .map(|(_, _, otp_piped)| *otp_piped)
        .unwrap_or(false);
    let prompt_auth = prompt_context.as_ref().map(|(auth, _, _)| *auth);

    while !closed {
        // A deferred prompt comes due: answer it with a code from the new
        // window, or re-arm when the window edge has not fully passed yet.
        if let Some((kind, at)) = pending_otp {
            if tokio::time::Instant::now() >= at {
                pending_otp = None;
                let auth = prompt_auth.expect("deferred OTP requires a prompt context");
                match answer_prompt(
                    channel,
                    auth,
                    kind,
                    &mut auth_rounds,
                    &mut password_answered,
                    &mut otp_answered,
                )
                .await
                {
                    PromptAction::Answered | PromptAction::Ignore => {}
                    PromptAction::Deferred { kind, at } => {
                        schedule_deferred_otp(
                            &mut pending_otp,
                            &mut deadline,
                            &mut deadline_extended,
                            kind,
                            at,
                        )?;
                    }
                    PromptAction::Failure(error) => return Err(error),
                }
            }
        }
        let retry_sleep = async {
            match pending_otp.as_ref() {
                Some((_, at)) => tokio::time::sleep_until(*at).await,
                None => std::future::pending::<()>().await,
            }
        };
        let message = tokio::select! {
            biased;
            // Cancel lands here even mid-collection: returning Err routes
            // through the caller's abort_exec_channel, which closes the
            // channel so sshd reaps the remote process.
            _ = wait_cancelled(cancel) => return Err(EXEC_CANCELLED_MESSAGE.to_string()),
            // The retry body runs at the top of the loop, outside the select,
            // so the `channel.wait()` future's mutable borrow is released
            // before stdin is written.
            _ = retry_sleep, if pending_otp.is_some() => continue,
            waited = tokio::time::timeout_at(deadline, channel.wait()) =>
                waited.map_err(|_| SUDO_WAIT_TIMEOUT_MESSAGE.to_string())?,
        };
        let message = match message {
            Some(message) => message,
            None => break,
        };
        match message {
            ChannelMsg::Data { ref data } => {
                match watch {
                    // Streamed instead of buffered; the idle limit re-arms.
                    Some(watched) => {
                        watched.forward(data);
                        deadline = tokio::time::Instant::now() + timeout;
                    }
                    None => append_capped(&mut stdout, data),
                }
                if let Some((auth, use_pty, _)) = prompt_context.as_ref() {
                    if *use_pty {
                        apply_prompt_action(
                            maybe_answer_prompt(
                                channel,
                                auth,
                                &String::from_utf8_lossy(data),
                                &mut auth_rounds,
                                &mut password_answered,
                                &mut otp_answered,
                            )
                            .await,
                            &mut pending_otp,
                            &mut deadline,
                            &mut deadline_extended,
                        )?;
                    }
                }
            }
            ChannelMsg::ExtendedData { ref data, .. } => {
                append_capped(&mut stderr, data);
                if watch.is_some() {
                    deadline = tokio::time::Instant::now() + timeout;
                }
                if let Some((auth, _, _)) = prompt_context.as_ref() {
                    apply_prompt_action(
                        maybe_answer_prompt(
                            channel,
                            auth,
                            &String::from_utf8_lossy(data),
                            &mut auth_rounds,
                            &mut password_answered,
                            &mut otp_answered,
                        )
                        .await,
                        &mut pending_otp,
                        &mut deadline,
                        &mut deadline_extended,
                    )?;
                }
            }
            ChannelMsg::ExitStatus { exit_status } => {
                exit_code = Some(exit_status as i32);
            }
            // EOF only means the peer closed its output stream; servers send
            // exit-status after it and Close last (RFC 4254). Treating EOF as
            // terminal dropped the exit code and turned failures into
            // `unwrap_or(0)` successes. The outer deadline still bounds a
            // server that never closes.
            ChannelMsg::Close => {
                closed = true;
            }
            _ => {}
        }
    }

    let mut output = String::from_utf8_lossy(&stdout)
        .trim_end_matches('\n')
        .to_string();
    let stderr_text = String::from_utf8_lossy(&stderr).trim().to_string();
    if output.is_empty() {
        if !stderr_text.is_empty() {
            output = stderr_text;
        }
    } else if !stderr_text.is_empty() && exit_code.unwrap_or(0) != 0 {
        output.push('\n');
        output.push_str(&stderr_text);
    }
    Ok(ExecOutcome {
        output,
        exit_code: exit_code.unwrap_or(0),
    })
}

/// Applies one [`PromptAction`] to the exec loop state, scheduling a deferred
/// OTP retry or propagating a terminal failure.
fn apply_prompt_action(
    action: PromptAction,
    pending_otp: &mut Option<(PromptKind, tokio::time::Instant)>,
    deadline: &mut tokio::time::Instant,
    deadline_extended: &mut bool,
) -> Result<(), String> {
    match action {
        PromptAction::Ignore | PromptAction::Answered => Ok(()),
        PromptAction::Deferred { kind, at } => {
            schedule_deferred_otp(pending_otp, deadline, deadline_extended, kind, at)
        }
        PromptAction::Failure(error) => Err(error),
    }
}

/// Arms the retry timer for a replay-blocked OTP prompt. The deadline is
/// pushed at most once, by no more than [`OTP_DEFER_GRACE`]; a boundary
/// farther away than that is a configuration problem (static code, mismatched
/// secret) and fails immediately with an actionable message instead of
/// silently burning the whole exec timeout.
fn schedule_deferred_otp(
    pending_otp: &mut Option<(PromptKind, tokio::time::Instant)>,
    deadline: &mut tokio::time::Instant,
    deadline_extended: &mut bool,
    kind: PromptKind,
    at: u64,
) -> Result<(), String> {
    let now_unix = unix_now();
    let wait = Duration::from_secs(at.saturating_sub(now_unix));
    let now = tokio::time::Instant::now();
    let retry_at = now + wait;
    let remaining = deadline.saturating_duration_since(now);
    match plan_otp_retry(wait, remaining) {
        OtpRetryPlan::Wait => {
            *pending_otp = Some((kind, retry_at));
            Ok(())
        }
        OtpRetryPlan::Extend if !*deadline_extended => {
            // Preserve the command's original budget after the auth wait, plus
            // a small margin for the window edge itself.
            *deadline = retry_at + remaining + Duration::from_secs(1);
            *deadline_extended = true;
            *pending_otp = Some((kind, retry_at));
            eprintln!(
                "[ssh] otp auto-answer deferred: next code window in {}s, extending the command deadline",
                wait.as_secs()
            );
            Ok(())
        }
        OtpRetryPlan::Extend | OtpRetryPlan::TooLate => Err(format!(
            "sudo authentication timed out: the current one-time code was already used for this \
             target and the next code window is {}s away, past the command deadline. Retry after \
             {}s (or check the Quick Sudo TOTP configuration).",
            wait.as_secs(),
            wait.as_secs()
        )),
    }
}

/// Detects auth prompts in a freshly received chunk and answers them on the
/// channel stdin. A replay-blocked TOTP prompt is reported as
/// [`PromptAction::Deferred`] so the caller can wait for the next window
/// instead of leaving sudo blocked until the exec deadline.
async fn maybe_answer_prompt(
    channel: &mut russh::Channel<russh::client::Msg>,
    auth: &SudoAuth,
    chunk: &str,
    auth_rounds: &mut u32,
    password_answered: &mut bool,
    otp_answered: &mut bool,
) -> PromptAction {
    let normalized = normalize_auth_prompt_text(chunk).to_lowercase();
    if normalized.is_empty() {
        return PromptAction::Ignore;
    }
    if AUTH_FAILURE_MARKERS
        .iter()
        .any(|marker| normalized.contains(marker))
    {
        return PromptAction::Failure(format!("sudo authentication failed: {normalized}"));
    }
    let mode = auth.flow_mode();
    let Some(kind) = auth.classify(&normalized) else {
        return PromptAction::Ignore;
    };
    // 管道路径把密码预灌进 stdin（`password_answered` 已为 true），没有 tty
    // 就没有回显换行，sudo 的密码提示与 PAM 的 OTP 提示会拼在同一个 chunk
    // 里，被 classify 判成 Combined；而 Combined + 密码已答会被
    // `can_respond_to_prompt` 整体忽略——远端于是永远等验证码直到 exec 超时
    // （SFTP sudo 卡死的第二个触发点）。密码半边已付过时，真正待答的是
    // OTP，按 Totp 处理；mode 不允许 OTP 时下面的 can_respond 仍会拒绝。
    let kind = effective_prompt_kind(kind, *password_answered);
    if *auth_rounds >= MAX_AUTH_ROUNDS {
        return PromptAction::Ignore;
    }
    if matches!(kind, PromptKind::Totp | PromptKind::Combined) && *otp_answered {
        return PromptAction::Ignore;
    }
    if !can_respond_to_prompt(mode, kind, *password_answered) {
        return PromptAction::Ignore;
    }
    answer_prompt(
        channel,
        auth,
        kind,
        auth_rounds,
        password_answered,
        otp_answered,
    )
    .await
}

/// Writes the answer for an already-classified prompt. Split from detection so
/// the deferred-retry timer can answer the same prompt again later without the
/// (now consumed) prompt text.
async fn answer_prompt(
    channel: &mut russh::Channel<russh::client::Msg>,
    auth: &SudoAuth,
    kind: PromptKind,
    auth_rounds: &mut u32,
    password_answered: &mut bool,
    otp_answered: &mut bool,
) -> PromptAction {
    let (answer, retry_at) = auth.answer_for_with_retry(kind);
    let Some(answer) = answer else {
        // A window boundary means the only usable code was already spent on
        // this target: defer rather than park on the prompt. Without one, a
        // configured rotating secret cannot produce another code (static OTP);
        // fail fast with the reason. No secret at all is manual 2FA: leave the
        // prompt to the user, exactly as before.
        if let Some(at) = retry_at {
            return PromptAction::Deferred { kind, at };
        }
        let otp_bearing = matches!(kind, PromptKind::Totp)
            || (kind == PromptKind::Combined && auth.flow_mode().answers_merged_prompt_with_otp());
        if otp_bearing && auth.totp_configured() && auth.flow_mode() != AuthFlowMode::Off {
            return PromptAction::Failure(
                "sudo authentication is blocked: the configured one-time code was already used \
                 and cannot rotate (static code). Update the Quick Sudo TOTP secret or wait for \
                 the replay window to close, then retry."
                    .to_string(),
            );
        }
        // Merged prompts may still carry a password-only answer (no TOTP
        // secret configured) — keep the historical fallback instead of
        // abandoning a prompt the old code answered.
        let Some(fallback) = auth.answer_for(kind) else {
            return PromptAction::Ignore;
        };
        return send_auth_answer(
            channel,
            fallback,
            kind,
            auth.flow_mode(),
            auth.totp_configured(),
            auth_rounds,
            password_answered,
            otp_answered,
        )
        .await;
    };
    send_auth_answer(
        channel,
        answer,
        kind,
        auth.flow_mode(),
        auth.totp_configured(),
        auth_rounds,
        password_answered,
        otp_answered,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn send_auth_answer(
    channel: &mut russh::Channel<russh::client::Msg>,
    answer: String,
    kind: PromptKind,
    mode: AuthFlowMode,
    totp_configured: bool,
    auth_rounds: &mut u32,
    password_answered: &mut bool,
    otp_answered: &mut bool,
) -> PromptAction {
    let mut payload = answer.into_bytes();
    payload.push(b'\n');
    if let Err(error) = channel.data(&payload[..]).await {
        return PromptAction::Failure(format!("Failed to write auth answer: {error}"));
    }
    match kind {
        PromptKind::Password => *password_answered = true,
        PromptKind::Totp => *otp_answered = true,
        PromptKind::Combined => {
            *password_answered = true;
            // OTP 模式下的合并应答携带了验证码：标记已用，避免后续提示
            // 在同一窗口里再烧一码。
            if mode.answers_merged_prompt_with_otp() && totp_configured {
                *otp_answered = true;
            }
        }
    }
    *auth_rounds += 1;
    PromptAction::Answered
}

/// Validates a cached sudo timestamp without prompting; used by the
/// background keepalive loop.
pub async fn validate_sudo_timestamp(handle: &Handle<SshClient>) -> Result<(), String> {
    let (mut channel, _ledger) = channel_ledger::open_session_guarded(handle, "sudo/keepalive")
        .await
        .map_err(|error| format!("Failed to open sudo keepalive channel: {error}"))?;
    channel
        .exec(true, b"sudo -nv")
        .await
        .map_err(|error| format!("Failed to start sudo keepalive: {error}"))?;
    let outcome = run_to_completion(
        &mut channel,
        Duration::from_secs(15),
        None,
        &mut never_cancels(),
        None,
    )
    .await?;
    if outcome.exit_code == 0 {
        Ok(())
    } else {
        Err("sudo timestamp expired".to_string())
    }
}

/// Single-quote shell escaping for embedding a path in a remote command.
pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// Server metrics collected with read-only commands: /proc readers on Linux
/// with sysctl/`vm_stat`/`iostat` fallbacks on macOS, `df -kP` for mounts,
/// plus the network-rate and top-process extensions. Thin delegation to
/// [`crate::metrics`], which owns the extended collector and parsers.
pub async fn collect_metrics(handle: &Handle<SshClient>) -> Result<serde_json::Value, String> {
    crate::metrics::collect_metrics(handle).await
}

/// Parses the output of the collector script (`METRICS_SCRIPT` in metrics.rs)
/// into a metrics JSON object.
/// Pure so it can be unit-tested without a server.
pub fn parse_metrics_output(output: &str) -> serde_json::Value {
    use serde_json::json;

    let mut hostname = serde_json::Value::Null;
    let mut kernel = serde_json::Value::Null;
    let mut loadavg = String::new();
    let mut uptime = String::new();
    let mut nproc: serde_json::Value = serde_json::Value::Null;
    let mut mem_kib: HashMap<&str, u64> = HashMap::new();
    let mut cpu_samples: Vec<Vec<u64>> = Vec::new();
    let mut disks = Vec::new();
    let mut section = "";

    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if is_section_marker(line) {
            section = line;
            continue;
        }
        if let Some(rest) = line.strip_prefix("hostname=") {
            hostname = json!(rest);
        } else if let Some(rest) = line.strip_prefix("kernel=") {
            kernel = json!(rest);
        } else if let Some(rest) = line.strip_prefix("loadavg=") {
            loadavg = rest.to_string();
        } else if let Some(rest) = line.strip_prefix("uptime=") {
            uptime = rest.to_string();
        } else if let Some(rest) = line.strip_prefix("nproc=") {
            nproc = rest
                .parse::<u32>()
                .map(|v| json!(v))
                .unwrap_or(serde_json::Value::Null);
        } else if section == "--mem--" {
            // "MemTotal:       16384 kB"
            if let Some((key, value)) = rest_after_colon(line) {
                if let Some(kib) = value
                    .split_whitespace()
                    .next()
                    .and_then(|n| n.parse::<u64>().ok())
                {
                    mem_kib.insert(key, kib);
                }
            }
        } else if section == "--cpu--" {
            if let Some(rest) = line.strip_prefix("cpu ") {
                let values = rest
                    .split_whitespace()
                    .filter_map(|n| n.parse::<u64>().ok())
                    .collect::<Vec<_>>();
                if values.len() >= 4 {
                    cpu_samples.push(values);
                }
            }
        } else if section == "--df--" {
            // filesystem total used avail pct mount
            let fields = line.split_whitespace().collect::<Vec<_>>();
            // 严格行形校验：容量三列必须是数字、百分比列必须以 % 结尾、挂载点
            // 必须是绝对路径。段切换认所有 `--name--` 标记（is_section_marker），
            // `--os--` 之后的 os-release 行根本到不了这里；行形校验只兜底
            // 非标记形状的杂散行。
            //
            // 列从右往左锚定（mount 恒为最后一列）：文件系统名可能含空格——
            // Windows 本地采集经 Git-Bash sh，MSYS df 把 Git 安装根报成
            // `C:/Program Files/Git`，左锚定会把系统盘整行拒掉。
            if fields.len() >= 6 && fields[fields.len() - 1].starts_with('/') {
                if let (Ok(total_kib), Ok(used_kib), Ok(available_kib)) = (
                    fields[fields.len() - 5].parse::<u64>(),
                    fields[fields.len() - 4].parse::<u64>(),
                    fields[fields.len() - 3].parse::<u64>(),
                ) {
                    if let Some(percent) = fields[fields.len() - 2]
                        .strip_suffix('%')
                        .and_then(|p| p.parse::<f64>().ok())
                    {
                        disks.push(json!({
                            "filesystem": fields[..fields.len() - 5].join(" "),
                            "mount": fields[fields.len() - 1],
                            // 伪造采集源的容量值可逼近 u64 上限：饱和避免
                            // release 回绕 / debug panic。
                            "totalBytes": total_kib.saturating_mul(1024),
                            "usedBytes": used_kib.saturating_mul(1024),
                            "availableBytes": available_kib.saturating_mul(1024),
                            "percentUsed": percent,
                        }));
                    }
                }
            }
        }
    }

    let mut cpu_percent = serde_json::Value::Null;
    if cpu_samples.len() == 2 {
        let first = &cpu_samples[0];
        let second = &cpu_samples[1];
        let delta: Vec<i64> = second
            .iter()
            .zip(first.iter())
            .map(|(next, prev)| *next as i64 - *prev as i64)
            .collect();
        let total: i64 = delta.iter().sum();
        // Columns are user nice system idle iowait …; idle time is idle+iowait.
        let idle = delta.get(3).copied().unwrap_or(0) + delta.get(4).copied().unwrap_or(0);
        if total > 0 {
            cpu_percent =
                json!(((total - idle) as f64 * 100.0 / total as f64 * 10.0).round() / 10.0);
        }
    }

    let loads: Vec<f64> = loadavg
        .split_whitespace()
        .take(3)
        .filter_map(|n| n.parse::<f64>().ok())
        .collect();
    let (load1, load5, load15) = match loads.as_slice() {
        [one, five, fifteen] => (json!(one), json!(five), json!(fifteen)),
        _ => (
            serde_json::Value::Null,
            serde_json::Value::Null,
            serde_json::Value::Null,
        ),
    };
    let mem_total = mem_kib.get("MemTotal").copied().unwrap_or(0) * 1024;
    // Linux ≥3.14 reports MemAvailable directly; pre-3.14 kernels and the
    // MSYS /proc shim the local collector hits on Windows (Git-Bash sh) only
    // carry MemFree — fall back to the classic free+buffers+cached estimate,
    // otherwise `used` degenerates to the full total and the dock band pins
    // MEM at 100%.
    let mem_available = match mem_kib.get("MemAvailable") {
        Some(available) => available.saturating_mul(1024),
        None => mem_kib
            .get("MemFree")
            .copied()
            .unwrap_or(0)
            .saturating_add(mem_kib.get("Buffers").copied().unwrap_or(0))
            .saturating_add(mem_kib.get("Cached").copied().unwrap_or(0))
            .saturating_mul(1024),
    };
    // 异常数据源可能让回退估计超过 MemTotal（used 饱和到 0，MEM 带倒挂）：
    // classic free 同样把 available 夹紧在 total 以内。
    let mem_available = mem_available.min(mem_total);
    let swap_total = mem_kib.get("SwapTotal").copied().unwrap_or(0) * 1024;
    let swap_free = mem_kib.get("SwapFree").copied().unwrap_or(0) * 1024;
    let uptime_seconds = uptime
        .split_whitespace()
        .next()
        .and_then(|n| n.parse::<f64>().ok())
        .map(|v| json!(v as u64))
        .unwrap_or(serde_json::Value::Null);

    json!({
        "hostname": hostname,
        "kernel": kernel,
        "uptimeSeconds": uptime_seconds,
        "cpu": { "cores": nproc, "percent": cpu_percent, "load1": load1, "load5": load5, "load15": load15 },
        "memory": {
            "totalBytes": mem_total,
            "availableBytes": mem_available,
            "usedBytes": mem_total.saturating_sub(mem_available),
            "swapTotalBytes": swap_total,
            "swapUsedBytes": swap_total.saturating_sub(swap_free),
        },
        "disks": disks,
    })
}

fn rest_after_colon(line: &str) -> Option<(&str, &str)> {
    let (key, value) = line.split_once(':')?;
    Some((key.trim(), value.trim()))
}

/// `--name--` 形状的段标记（内部只允许小写字母/数字/连字符）。解析器只消费
/// --mem--/--cpu--/--df-- 三段，但必须识别**所有**标记：只认三个会让未来新增
/// 段（如 --os-- 的 os-release）的内容漏进当前段——落在 df 段里就是幽灵磁盘行。
fn is_section_marker(line: &str) -> bool {
    let Some(inner) = line
        .strip_prefix("--")
        .and_then(|rest| rest.strip_suffix("--"))
    else {
        return false;
    };
    !inner.is_empty()
        && inner
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Parses `df -kP <path>` output (header stripped) into a usage object.
pub fn parse_disk_usage(df_output: &str) -> Option<serde_json::Value> {
    use serde_json::json;
    // `df -kP <path>` prints one data line for the filesystem holding the
    // path, but that line does not necessarily start with '/': overlay and
    // tmpfs mounts (containers!) name their filesystem `overlay`/`tmpfs`.
    // Prefer a device-style line, then fall back to any 6-field line whose
    // block counts parse as numbers (the POSIX header says "1024-blocks",
    // so it never passes the numeric check).
    let candidate = |line: &str| -> Option<serde_json::Value> {
        let fields = line.split_whitespace().collect::<Vec<_>>();
        if fields.len() < 6 {
            return None;
        }
        Some(json!({
            "filesystem": fields[0],
            "mount": fields[5],
            "totalBytes": fields[1].parse::<u64>().ok()? * 1024,
            "usedBytes": fields[2].parse::<u64>().ok()? * 1024,
            "availableBytes": fields[3].parse::<u64>().ok()? * 1024,
            "percentUsed": fields[4].trim_end_matches('%').parse::<f64>().ok()?,
        }))
    };
    df_output
        .lines()
        .rev()
        .find_map(|line| {
            line.trim()
                .starts_with('/')
                .then(|| candidate(line))
                .flatten()
        })
        .or_else(|| df_output.lines().rev().find_map(candidate))
}

/// Tracks whether the first authentication factor is already behind us during
/// a keyboard-interactive handshake, mirroring tiny-rdm's per-connection
/// state. `password_then_otp` gates OTP answers on this flag so a bare OTP
/// question cannot be answered before the password step.
#[derive(Debug, Default)]
pub struct KeyboardInteractiveState {
    password_answered: bool,
}

impl KeyboardInteractiveState {
    /// Seeds the state for a keyboard-interactive exchange that starts *after*
    /// the first factor was already accepted. JumpServer/koko accepts the
    /// password (or publickey) with `partial_success` and only then asks for
    /// the MFA code over keyboard-interactive; without this seed the MFA
    /// question looks like "the password has not been sent yet" and
    /// `password_then_otp` leaves it blank, so the login can never succeed.
    pub fn first_factor_accepted() -> Self {
        Self {
            password_answered: true,
        }
    }
}

/// Joins a keyboard-interactive challenge's `name` and `instructions` into the
/// fallback text used to classify prompts whose own wording is unrecognized.
/// koko sends the readable "Please Enter MFA Code." as instructions while the
/// prompt itself is "[OTP Code]: ", so users who copy the visible line into
/// the OTP hint would otherwise never match anything. Server-controlled text,
/// so it is stripped of control characters and capped like a user hint.
pub fn keyboard_interactive_challenge_context(name: &str, instructions: &str) -> String {
    let mut context = String::new();
    for part in [name, instructions] {
        let part = sanitize_prompt_hint(part);
        if part.is_empty() || context.contains(&part) {
            continue;
        }
        if !context.is_empty() {
            context.push('\n');
        }
        context.push_str(&part);
    }
    context
}

/// Builds automatic answers for a keyboard-interactive login round. Prompts
/// are classified individually; a prompt whose own wording is unrecognized
/// falls back to the challenge `name`/`instructions`. Unknown or unanswered
/// prompts get an empty string so the server can re-prompt or fail cleanly.
/// Ported from tiny-rdm's keyboardInteractivePasswordAuth callback.
pub fn keyboard_interactive_answers(
    auth: &SudoAuth,
    state: &mut KeyboardInteractiveState,
    challenge_context: &str,
    prompts: &[russh::client::Prompt],
) -> Vec<String> {
    let mode = auth.flow_mode();
    let mut password_answered_round = false;
    let context_kind = (!challenge_context.trim().is_empty())
        .then(|| classify_auth_prompt(challenge_context, auth))
        .flatten();
    let answers = prompts
        .iter()
        .map(
            |prompt| match classify_auth_prompt(&prompt.prompt, auth).or(context_kind) {
                Some(PromptKind::Password) => {
                    if auth.password.is_empty() {
                        String::new()
                    } else {
                        password_answered_round = true;
                        auth.password.clone()
                    }
                }
                Some(PromptKind::Totp) => {
                    if !can_respond_to_prompt(
                        mode,
                        PromptKind::Totp,
                        state.password_answered || password_answered_round,
                    ) {
                        String::new()
                    } else {
                        auth.totp_answer_logged().unwrap_or_default()
                    }
                }
                Some(PromptKind::Combined) => {
                    if auth.password.is_empty() {
                        String::new()
                    } else if mode.answers_merged_prompt_with_otp() {
                        match auth.totp_answer_logged() {
                            Some(code) => {
                                password_answered_round = true;
                                format!("{}{}", auth.password, code)
                            }
                            // 没有可用验证码（未配置密钥 / 仍在重放窗口）：退回
                            // 密码单发，让服务器自行重问，而不是整条留空。
                            None => {
                                password_answered_round = true;
                                auth.password.clone()
                            }
                        }
                    } else {
                        password_answered_round = true;
                        auth.password.clone()
                    }
                }
                None => String::new(),
            },
        )
        .collect();
    if password_answered_round {
        state.password_answered = true;
    }
    answers
}

/// True when the last non-empty line of the terminal output looks like a
/// shell prompt, meaning any in-flight auth sequence has finished.
pub(crate) fn has_shell_prompt(normalized: &str) -> bool {
    normalized
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .is_some_and(|line| {
            let line = line.trim_end();
            line.ends_with('$') || line.ends_with('#')
        })
}

/// A live prompt arrives alone or right behind the echoed command. Anything
/// longer is a screen dump (`cat`, `grep`, a pager, a vim redraw) whose text
/// can end with a config key that reads exactly like a prompt.
const MAX_PROMPT_CHUNK_LINES: usize = 8;

/// Real prompts are short; a file line that merely mentions `password:` is
/// usually not.
const MAX_PROMPT_LINE_LEN: usize = 160;

/// DEC private modes that switch the terminal to its alternate screen buffer.
/// While one of them is set, a full-screen program (vim, less, top, man) owns
/// the terminal and repaints arbitrary file content into it.
const ALT_SCREEN_MODES: [u16; 3] = [47, 1047, 1049];

/// Longest escape-sequence fragment carried across chunk boundaries so a
/// terminal-mode switch split by the transport is never lost.
const MAX_ESCAPE_CARRY: usize = 32;

/// Longest input line kept for the sudo-context check. Real command lines are
/// far shorter; the cap only keeps a paste of a huge blob from growing the
/// watcher's buffer without bound.
const MAX_INPUT_LINE_LEN: usize = 4096;

/// Returns the last visible line of a chunk when the chunk still looks like a
/// live prompt: few lines, prompt starting at column 0. Screen dumps are
/// rejected here so their content can never be mistaken for a prompt.
pub(crate) fn prompt_tail_line(normalized: &str) -> Option<&str> {
    let lines: Vec<&str> = normalized
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect();
    if lines.len() > MAX_PROMPT_CHUNK_LINES {
        return None;
    }
    let last = lines.last()?.trim_end();
    if last.is_empty() || last.len() > MAX_PROMPT_LINE_LEN {
        return None;
    }
    // Real prompts start at column 0; indented text is file content (a nested
    // YAML key, a diff hunk, a log continuation line).
    if last.starts_with([' ', '\t']) {
        return None;
    }
    Some(last)
}

/// How much context a password prompt line carries on its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PasswordPromptShape {
    /// sudo names itself: `[sudo] password for <user>:` (classic sudo) or
    /// `[sudo: authenticate] Password:` (sudo-rs, Ubuntu 25.10+).
    /// Self-identifying, so it can be answered on sight.
    SudoNamed,
    /// A bare `password:` / `passphrase:` / `密码:` line. macOS sudo and
    /// passphrase readers print exactly this, but so do `docker login`,
    /// `passwd` and every other password consumer — the text alone cannot
    /// tell them apart, so this shape only counts right after a sudo command.
    Bare,
}

/// Classifies the chunk's last line as a password prompt when it ends with the
/// prompt colon and opens with one of the built-in password patterns. A YAML
/// `password: value` key, a grep hit or a log line ends with its value (or is
/// indented), so it never matches.
pub(crate) fn password_prompt_shape(normalized: &str) -> Option<PasswordPromptShape> {
    let line = prompt_tail_line(normalized)?;
    if !(line.ends_with(':') || line.ends_with('：')) {
        return None;
    }
    let lower = line.to_lowercase();
    // sudo names its own prompt and may follow the lecture sentence, so an
    // inline match is fine. The bare forms (password:/passphrase:/密码:/口令:)
    // have to open the line — prompt column 0 — so a nested YAML key, a log
    // continuation or a diff hunk never qualifies.
    if lower.contains("[sudo] password for") {
        return Some(PasswordPromptShape::SudoNamed);
    }
    // sudo-rs (Ubuntu 25.10+, the Rust reimplementation) renders
    // `[<program>: <configured prompt>] <PAM message>`, by default
    // `[sudo: authenticate] Password: `. The bracket names sudo itself, so
    // the password message that follows is as trustworthy as the classic
    // prompt; a hidden prompt for something else (e.g. `Login:`) stays bare.
    // The configured prompt may carry brackets of its own (`-p '[sudo]
    // password: '`), so the PAM message follows the *last* `]` on the line.
    let sudo_rs_pam_message = lower
        .strip_prefix("[sudo:")
        .and_then(|rest| rest.rsplit_once(']'))
        .map(|(_, message)| message);
    if sudo_rs_pam_message.is_some_and(|message| {
        PASSWORD_PROMPT_PATTERS
            .iter()
            .any(|pattern| message.contains(pattern))
    }) {
        return Some(PasswordPromptShape::SudoNamed);
    }
    PASSWORD_PROMPT_PATTERS
        .iter()
        .any(|pattern| lower.starts_with(pattern))
        .then_some(PasswordPromptShape::Bare)
}

/// Shell wrappers that prefix a real command without becoming it. Their own
/// arguments (a duration, a nice level) still need skipping, which
/// [`next_command_word`] handles.
fn is_command_word_wrapper(word: &str) -> bool {
    matches!(
        word,
        "command"
            | "nohup"
            | "exec"
            | "time"
            | "builtin"
            | "env"
            | "nice"
            | "ionice"
            | "timeout"
            | "setsid"
            | "stdbuf"
            | "unbuffer"
            | "chronic"
            | "eatmydata"
    )
}

/// True when a `NAME=value` word is a leading environment assignment.
fn is_env_assignment(word: &str) -> bool {
    let Some((name, _)) = word.split_once('=') else {
        return false;
    };
    !name.is_empty()
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
        && !name.starts_with(|ch: char| ch.is_ascii_digit())
}

/// True when a token is a wrapper's own argument rather than the command it
/// wraps: an option (`-n`, `--preserve-status`) or a bare duration/count
/// (`10s`, `5`, `0.5`).
fn is_wrapper_argument(word: &str) -> bool {
    if word.starts_with('-') {
        return true;
    }
    word.chars()
        .all(|ch| ch.is_ascii_digit() || matches!(ch, '.' | 's' | 'm' | 'h' | 'd'))
        && word.chars().any(|ch| ch.is_ascii_digit())
}

/// Strips quotes from one token so `"sudo"` and `'sudo'` compare equal.
fn unquote(word: &str) -> &str {
    word.trim_matches(|ch| matches!(ch, '\'' | '"'))
}

/// True when a command word is `sudo`, including path-qualified forms
/// (`/usr/bin/sudo`, `./sudo`).
fn is_sudo_command(word: &str) -> bool {
    let word = unquote(word);
    word == "sudo"
        || word
            .strip_suffix("/sudo")
            .is_some_and(|prefix| !prefix.is_empty())
}

/// Depth cap for nested shells/substitutions so pathological input cannot
/// recurse without bound.
const MAX_COMMAND_NESTING: usize = 4;

/// Splits a command line into the segments a shell would run, breaking at
/// top-level `;`, `&`, `|`, `&&`, `||`, newlines and subshell parentheses.
/// Quotes are respected so `sh -c 'a; b'` stays one segment.
fn split_shell_segments(line: &str, out: &mut Vec<String>) {
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        if let Some(active) = quote {
            current.push(ch);
            if ch == active {
                quote = None;
            } else if ch == '\\' && active == '"' {
                if let Some(escaped) = chars.next() {
                    current.push(escaped);
                }
            }
            continue;
        }
        match ch {
            '\'' | '"' => {
                quote = Some(ch);
                current.push(ch);
            }
            ';' | '&' | '|' | '\n' | '(' | ')' => {
                // Collapse `&&`/`||`: the second character is the same
                // separator and would only produce an empty segment.
                if matches!(ch, '&' | '|') && chars.peek() == Some(&ch) {
                    chars.next();
                }
                let segment = current.trim();
                if !segment.is_empty() {
                    out.push(segment.to_string());
                }
                current.clear();
            }
            _ => current.push(ch),
        }
    }
    let segment = current.trim();
    if !segment.is_empty() {
        out.push(segment.to_string());
    }
}

/// Returns the leading `NAME=value` / wrapper tokens' remainder: the command
/// word of a segment, plus whatever follows it.
fn command_word_and_rest(segment: &str) -> Option<(&str, &str)> {
    let mut rest = segment.trim();
    loop {
        let mut parts = rest.splitn(2, char::is_whitespace);
        let word = parts.next()?;
        let tail = parts.next().unwrap_or("").trim_start();
        if word.is_empty() {
            return None;
        }
        let bare = unquote(word.trim_start_matches('\\'));
        if is_env_assignment(bare) {
            rest = tail;
            continue;
        }
        if is_command_word_wrapper(bare) {
            // Skip the wrapper's own arguments before the wrapped command.
            let mut remaining = tail;
            loop {
                let mut inner = remaining.splitn(2, char::is_whitespace);
                let next = inner.next().unwrap_or("");
                if next.is_empty() {
                    return None;
                }
                if is_wrapper_argument(unquote(next)) {
                    remaining = inner.next().unwrap_or("").trim_start();
                    continue;
                }
                // `timeout 10s nice -n 5 sudo x`: recurse through the chain.
                break;
            }
            rest = remaining;
            continue;
        }
        return Some((bare, tail));
    }
}

/// Extracts `-c` payloads and `$(…)` / backtick substitutions from a segment
/// so their inner command lines get judged too.
fn nested_command_strings(segment: &str) -> Vec<String> {
    let mut nested = Vec::new();
    let mut after_c = false;
    for token in segment.split_whitespace() {
        if after_c {
            nested.push(unquote(token).to_string());
            after_c = false;
            continue;
        }
        if token == "-c" {
            after_c = true;
            continue;
        }
        // Combined short options (`bash -lc "…"`, `bash -ec "…"`): the `-c`
        // letter inside the bundle still makes its next argument a script.
        if let Some(bundle) = token.strip_prefix('-') {
            if !bundle.starts_with('-') && bundle.chars().any(|ch| ch == 'c') {
                after_c = true;
            }
        }
    }
    // Command substitution: `$(...)` and `` `...` ``.
    let mut rest = segment;
    while let Some(start) = rest.find("$(") {
        let after = &rest[start + 2..];
        let mut depth = 1usize;
        let mut end = None;
        for (index, ch) in after.char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        end = Some(index);
                        break;
                    }
                }
                _ => {}
            }
        }
        let Some(end) = end else { break };
        nested.push(after[..end].to_string());
        rest = &after[end + 1..];
    }
    let mut backtick_rest = segment;
    while let Some(start) = backtick_rest.find('`') {
        let after = &backtick_rest[start + 1..];
        let Some(end) = after.find('`') else { break };
        nested.push(after[..end].to_string());
        backtick_rest = &after[end + 1..];
    }
    nested
}

/// True when any command on the submitted input line is a sudo invocation.
///
/// This is the general rule behind in-terminal Quick Sudo: a bare `Password:`
/// prompt is answered only when sudo is what the operator actually started.
/// It is deliberately a *command* question, not a tool list — `podman login`,
/// `gh auth login`, `mysql -p`, `psql`, `ssh-add`, `gpg`, `passwd` and every
/// other password consumer are excluded by the same rule, and any new tool is
/// covered without touching this list.
///
/// Separators, wrappers and nesting are followed so the common real-world
/// spellings all arm the watcher (`make && sudo make install`,
/// `timeout 30 sudo x`, `sh -c 'sudo ls'`, `$(which sudo) -v`), while a mere
/// mention does not (`grep sudo log`, `echo sudo`, `docker login sudo.example.com`).
pub(crate) fn submitted_command_uses_sudo(line: &str) -> bool {
    fn scan(line: &str, depth: usize) -> bool {
        if depth > MAX_COMMAND_NESTING {
            return false;
        }
        let mut segments = Vec::new();
        split_shell_segments(line, &mut segments);
        for segment in &segments {
            if let Some((word, _rest)) = command_word_and_rest(segment) {
                if is_sudo_command(word) {
                    return true;
                }
            }
            // Scripts handed to a shell (`sh -c 'sudo ls'`) and command
            // substitutions run commands of their own, wherever they appear.
            for nested in nested_command_strings(segment) {
                if scan(&nested, depth + 1) {
                    return true;
                }
            }
        }
        false
    }
    scan(line, 0)
}

/// True when a connection's `remote_command` runs sudo. That command replaces
/// the interactive shell, so the watcher never sees a typed line and has to be
/// seeded from the configuration instead. Judged by the same parser as typed
/// input, so a mere mention (`echo sudo`) does not arm the watcher.
pub(crate) fn remote_command_invokes_sudo(command: &str) -> bool {
    submitted_command_uses_sudo(command)
}

/// What the state machine decided to type into the terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoSudoKind {
    Password,
    Totp,
}

/// One evaluated output chunk. Normal mode only yields `Answer`; read-only
/// approval mode yields `ApprovalRequired` instead and writes nothing until
/// the workbench confirms the displayed command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoSudoObservation {
    Answer(AutoSudoKind, String),
    ApprovalRequired {
        kind: AutoSudoKind,
        command: String,
    },
    /// A pending approval was invalidated by a returned shell prompt.
    ApprovalCancelled,
}

/// Copy of a submitted command safe to put in a UI event: control characters
/// (including newlines and terminal escapes) collapse to spaces, runs of
/// whitespace collapse, and the result is bounded so a huge pasted line cannot
/// bloat the event payload.
fn sanitize_display_command(command: &str) -> String {
    const MAX_CHARS: usize = 400;
    let cleaned: String = command
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let mut text = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() > MAX_CHARS {
        text = text.chars().take(MAX_CHARS).collect::<String>();
        text.push('…');
    }
    if text.is_empty() {
        "sudo".to_string()
    } else {
        text
    }
}

/// In-terminal Quick Sudo, ported from tiny-rdm's detectAndHandleSudo and
/// handleOrchestrationPrompt: watches PTY output and answers sudo password /
/// 2FA prompts automatically while the user keeps typing normal commands.
/// The auth settings are read through a shared lock on every chunk, so
/// runtime settings updates apply without reopening the terminal.
pub struct TerminalAutoSudo {
    auth: Arc<RwLock<SudoAuth>>,
    sudo_pending: bool,
    password_sent: bool,
    otp_sent: bool,
    /// True while the command the user last submitted was a sudo invocation,
    /// so a bare `Password:` prompt belongs to sudo. `docker login`, `passwd`
    /// and `ssh-add` print the same line and must stay untouched.
    sudo_context: bool,
    /// Input of the line still being typed (no terminator seen yet).
    input_line: String,
    /// 推迟的 OTP 应答（并发同靶场景）：同一 otp_ledger_scope（user@host:port）
    /// 的多个终端会话几乎同时弹出 OTP 提示时，当前窗口唯一的码已被先到的
    /// 会话提交，重放保护会拒绝重复注入——后到的提示不应就此晾死，而是
    /// 记下"下一个窗口再答"，由终端读循环周期性重试（`take_deferred_otp`）。
    /// 仅轮转密钥（Key）适用；静态恢复码永远不变，重试无意义。
    otp_deferred_kind: Option<PromptKind>,
    otp_deferred_until: Option<u64>,
    /// True while a full-screen program owns the alternate screen buffer.
    /// Redraws there are file content, so auto-answers must stay off.
    alt_screen: bool,
    /// Tail of an escape sequence split across chunk boundaries.
    escape_carry: String,
    /// Read-only connections with the explicit per-connection opt-in: answer
    /// only after the workbench confirms each command, never silently.
    approval_mode: bool,
    /// True between `ApprovalRequired` and the decision (or any invalidation).
    /// Blocks duplicate prompts while the dialog is open.
    approval_pending: bool,
    /// Set when the operator starts typing over a prompt that had a dialog:
    /// no new dialog may pop up until Enter (a new command) or the shell
    /// prompt, or typing the password by hand would reopen it mid-keystroke.
    approval_suppressed: bool,
    /// Prompt kind captured for the pending approval, used to recompute the
    /// answer at decision time (a TOTP code may have rolled while waiting).
    approval_prompt: Option<PromptKind>,
    /// The pending prompt was a bare `Password:` (one-shot sudo context).
    approval_bare: bool,
    /// The submitted command behind the current sudo context, shown in the
    /// confirmation dialog. Sanitized and bounded when recorded.
    last_sudo_command: String,
}

impl TerminalAutoSudo {
    pub fn new(auth: Arc<RwLock<SudoAuth>>) -> Self {
        Self {
            auth,
            sudo_pending: false,
            password_sent: false,
            otp_sent: false,
            sudo_context: false,
            input_line: String::new(),
            otp_deferred_kind: None,
            otp_deferred_until: None,
            alt_screen: false,
            escape_carry: String::new(),
            approval_mode: false,
            approval_pending: false,
            approval_suppressed: false,
            approval_prompt: None,
            approval_bare: false,
            last_sudo_command: String::new(),
        }
    }

    /// Enables per-command confirmation for read-only connections. Switching
    /// the mode invalidates any pending approval: it was captured under the
    /// previous policy.
    pub fn set_read_only_approval(&mut self, enabled: bool) {
        if self.approval_mode != enabled {
            self.approval_mode = enabled;
            self.approval_suppressed = false;
            self.cancel_approval();
        }
    }

    /// Records the configured `remote_command` for the confirmation dialog;
    /// sessions with a shell never need this (the typed line is captured).
    pub fn set_display_command(&mut self, command: &str) {
        if !command.trim().is_empty() {
            self.last_sudo_command = sanitize_display_command(command);
        }
    }

    pub fn is_approval_pending(&self) -> bool {
        self.approval_pending
    }

    /// Drops a pending approval without answering the prompt. The frontend
    /// treats a missing pending request as "no decision" and closes its dialog
    /// on the next event; the remote prompt stays untouched for manual input.
    pub fn cancel_approval(&mut self) {
        self.approval_pending = false;
        self.approval_prompt = None;
        self.approval_bare = false;
        // A deferred OTP belongs to the auto-answer policy. If approval mode
        // took over (or the operator typed), it must not be injected later by
        // the periodic retry without a fresh confirmation.
        self.otp_deferred_kind = None;
        self.otp_deferred_until = None;
    }

    /// The workbench refused (or could not answer) the pending prompt. Keep
    /// the dialog closed on redraws until the operator submits a new line or
    /// reaches a shell prompt.
    pub fn deny_approval(&mut self) {
        self.cancel_approval();
        self.approval_suppressed = true;
    }

    /// Called after the workbench approved the pending command. Recomputes the
    /// answer from the live auth state so a waiting TOTP window is not stale.
    pub fn take_approved_answer(&mut self) -> Option<(AutoSudoKind, String)> {
        if !self.approval_pending {
            return None;
        }
        let Some(prompt) = self.approval_prompt.take() else {
            self.approval_pending = false;
            self.approval_bare = false;
            return None;
        };
        let bare = std::mem::take(&mut self.approval_bare);
        self.approval_pending = false;
        let auth = self
            .auth
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        let (answer, _) = auth.answer_for_with_retry(prompt);
        let Some(answer) = answer else {
            // Confirmed but no credential is available (source turned off, no
            // OTP code in this window): do not reopen the dialog on redraws.
            self.approval_suppressed = true;
            return None;
        };
        if matches!(prompt, PromptKind::Password | PromptKind::Combined) {
            self.password_sent = true;
        }
        if prompt == PromptKind::Totp
            || (prompt == PromptKind::Combined && auth.flow_mode().answers_merged_prompt_with_otp())
        {
            self.otp_sent = true;
        }
        self.sudo_pending = true;
        if bare {
            self.sudo_context = false;
        }
        let kind = if prompt == PromptKind::Totp {
            AutoSudoKind::Totp
        } else {
            AutoSudoKind::Password
        };
        Some((kind, answer))
    }

    fn display_command(&self) -> String {
        sanitize_display_command(&self.last_sudo_command)
    }

    /// Tracks `CSI ? <modes> h|l` transitions for the alternate screen buffer.
    /// A fragment cut by a chunk boundary is carried over, so entry/exit is
    /// never lost.
    fn track_alternate_screen(&mut self, chunk: &str) {
        let mut scan = std::mem::take(&mut self.escape_carry);
        scan.push_str(chunk);
        let bytes = scan.as_bytes();
        let mut index = 0;
        while index < bytes.len() {
            if bytes[index] != 0x1b {
                index += 1;
                continue;
            }
            if index + 2 >= bytes.len() || bytes[index + 1] != b'[' || bytes[index + 2] != b'?' {
                index += 1;
                continue;
            }
            let mut cursor = index + 3;
            let mut modes: Vec<u16> = Vec::new();
            let mut value: u32 = 0;
            let mut has_digits = false;
            let mut terminator = None;
            while cursor < bytes.len() {
                let byte = bytes[cursor];
                if byte.is_ascii_digit() {
                    value = value
                        .saturating_mul(10)
                        .saturating_add(u32::from(byte - b'0'));
                    has_digits = true;
                    cursor += 1;
                    continue;
                }
                if has_digits {
                    modes.push(value as u16);
                    value = 0;
                    has_digits = false;
                }
                if byte == b';' {
                    cursor += 1;
                    continue;
                }
                if byte == b'h' || byte == b'l' {
                    terminator = Some(byte);
                    cursor += 1;
                }
                break;
            }
            match terminator {
                Some(final_byte) => {
                    if modes.iter().any(|mode| ALT_SCREEN_MODES.contains(mode)) {
                        self.alt_screen = final_byte == b'h';
                    }
                    index = cursor;
                }
                None => {
                    // Unterminated sequence: hold the fragment for the next
                    // chunk instead of dropping the mode change on the floor.
                    let carry = &scan[index..];
                    if carry.len() <= MAX_ESCAPE_CARRY {
                        self.escape_carry.push_str(carry);
                    }
                    return;
                }
            }
        }
    }

    /// Seeds the sudo context for sessions whose command comes from the
    /// connection instead of the keyboard (`remote_command`, e.g. `sudo -i`):
    /// there is no submitted input line to derive it from.
    pub fn seed_sudo_context(&mut self, active: bool) {
        self.sudo_context = active;
    }

    /// Records keystrokes typed by the user so a submitted command line can
    /// tell sudo's bare `Password:` prompt from every other program's. Only
    /// real operator input reaches this: the watcher's own answers are written
    /// straight to the channel, never back through the input queue.
    pub fn note_input(&mut self, data: &[u8]) {
        // Submitting a line or cancelling while a confirmation dialog is open
        // means the operator took the prompt over manually; a later approval
        // must not double-answer. Plain characters are not enough: the
        // terminal keepalive injects space+backspace on its own schedule.
        if self.approval_pending && data.iter().any(|byte| matches!(byte, b'\r' | b'\n' | 0x03)) {
            self.cancel_approval();
            // Keep the dialog from reopening on every echoed prompt redraw
            // until a new command or shell prompt.
            self.approval_suppressed = true;
        }
        // Escape sequences (arrows, function keys) only move the cursor or
        // edit the line, so their effect cannot be reconstructed reliably —
        // drop them and keep the plain text. A line the user edited with the
        // cursor keys may therefore be misread, but it errs toward "not sudo",
        // which only costs a manual password entry.
        let text = String::from_utf8_lossy(data);
        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            match ch {
                '\r' | '\n' => self.commit_input_line(),
                '\x03' | '\x15' => self.input_line.clear(),
                '\x7f' | '\x08' => {
                    self.input_line.pop();
                }
                '\x1b' => {
                    // CSI: `ESC [ params final`; SS3: `ESC O char`.
                    match chars.peek() {
                        Some('[') => {
                            chars.next();
                            for param in chars.by_ref() {
                                if ('\x40'..='\x7e').contains(&param) {
                                    break;
                                }
                            }
                        }
                        Some('O') => {
                            chars.next();
                            chars.next();
                        }
                        _ => {}
                    }
                }
                control if control.is_control() => {}
                printable => {
                    if self.input_line.len() < MAX_INPUT_LINE_LEN {
                        self.input_line.push(printable);
                    }
                }
            }
        }
    }

    /// Evaluates the finished input line for the next prompt classification.
    fn commit_input_line(&mut self) {
        let line = std::mem::take(&mut self.input_line);
        if line.trim().is_empty() {
            // A bare Enter on the previous prompt is not a command.
            return;
        }
        self.sudo_context = submitted_command_uses_sudo(&line);
        // A finished line is a fresh command: manual takeover no longer
        // suppresses dialogs (a re-prompt after a wrong password may ask
        // again).
        self.approval_suppressed = false;
        if self.sudo_context {
            self.last_sudo_command = sanitize_display_command(&line);
        }
    }

    /// Feeds one terminal output chunk and returns the answer to type back
    /// (without the carriage return), if any prompt was answered. Test-only:
    /// production goes through [`Self::observe_with_approval`] so read-only
    /// sessions can hold the answer for confirmation.
    #[cfg(test)]
    pub fn observe(&mut self, chunk: &str) -> Option<(AutoSudoKind, String)> {
        match self.observe_inner(chunk) {
            Some(AutoSudoObservation::Answer(kind, answer)) => Some((kind, answer)),
            _ => None,
        }
    }

    /// Read-loop entry point: same evaluation as [`Self::observe`], but a
    /// read-only session in approval mode yields `ApprovalRequired` instead of
    /// an answer. Callers that never confirm must keep using `observe` (its
    /// approval results are intentionally invisible).
    pub fn observe_with_approval(&mut self, chunk: &str) -> Option<AutoSudoObservation> {
        self.observe_inner(chunk)
    }

    fn observe_inner(&mut self, chunk: &str) -> Option<AutoSudoObservation> {
        self.track_alternate_screen(chunk);
        if self.alt_screen {
            // A full-screen program is repainting the terminal: prompt-shaped
            // text in its output is file content, never a live question.
            return None;
        }
        let auth = self
            .auth
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        let auth = &auth;
        let normalized = normalize_auth_prompt_text(chunk);
        if normalized.is_empty() {
            return None;
        }
        if has_shell_prompt(&normalized) {
            self.sudo_pending = false;
            self.password_sent = false;
            self.otp_sent = false;
            self.otp_deferred_kind = None;
            self.otp_deferred_until = None;
            // The submitted command has finished: whatever it asked for is
            // answered, and the next prompt belongs to a new program.
            self.sudo_context = false;
            self.approval_suppressed = false;
            if self.approval_pending {
                self.cancel_approval();
                return Some(AutoSudoObservation::ApprovalCancelled);
            }
            return None;
        }
        // One dialog per prompt: redraws of the same prompt must not open a
        // second request, and manual takeover blocks re-arming until the
        // operator submits a new command or reaches a shell prompt.
        if self.approval_pending || self.approval_suppressed {
            return None;
        }
        let lower = normalized.to_lowercase();
        let mode = auth.flow_mode();
        let kind = classify_auth_prompt(&lower, auth);
        // Credentials are only typed into a live prompt line, never into a
        // screen of output that happens to mention a password. The shape check
        // runs on the escape-stripped chunk before the leading trim: that trim
        // would move an indented file line into the prompt column.
        let shape_text = strip_ansi_control_sequences(&chunk.replace('\r', "\n"));
        let prompt_line = prompt_tail_line(&shape_text).is_some();
        let password_shape = password_prompt_shape(&shape_text);
        // sudo is the only program whose password prompt the watcher may answer
        // from text alone: `[sudo] password for` names itself. A bare
        // `Password:` line is equally what `docker login`, `podman login`,
        // `passwd`, `ssh-add` and every other password consumer print, so it
        // counts only while the command the user just submitted was a sudo
        // invocation.
        let password_prompt = match password_shape {
            Some(PasswordPromptShape::SudoNamed) => true,
            Some(PasswordPromptShape::Bare) => {
                if !self.sudo_context && !auth.password.is_empty() {
                    // Make "why wasn't my password typed?" answerable from the
                    // log: the watcher saw a bare prompt but deliberately left
                    // it to the program the operator started.
                    eprintln!(
                        "[ssh] terminal auto-sudo: bare password prompt left to the running program (not a sudo command; configure a password prompt hint if this one really is sudo)"
                    );
                }
                self.sudo_context
            }
            None => false,
        };

        if self.sudo_pending {
            match kind {
                Some(PromptKind::Totp) => {
                    if self.otp_sent
                        || !can_respond_to_prompt(mode, PromptKind::Totp, self.password_sent)
                    {
                        return None;
                    }
                }
                _ => return None,
            }
        }

        // Direct sudo password prompts are answered unconditionally — but a
        // merged prompt ([sudo] password + verification code in one line) is
        // not a plain password prompt: sending only the password half always
        // fails, so it falls through to the combined handling below.
        // The chunk also has to *look* like a prompt: its last line starts at
        // column 0 and ends with the prompt colon. A config key, a log line or
        // a grep hit that merely contains `password:` never matches.
        if password_prompt && !matches!(kind, Some(PromptKind::Totp | PromptKind::Combined)) {
            if auth.password.is_empty() {
                // Make the silent no-answer case diagnosable: the watcher is
                // armed but holds no credential (sudo source off/unbound, or
                // neither the connection nor the login path has a password).
                eprintln!(
                    "[ssh] terminal auto-sudo: sudo password prompt detected but no sudo password is configured (check the connection's sudo source / global profile binding)"
                );
                return None;
            }
            if self.approval_mode {
                // Read-only opt-in: show the command and wait. State flags stay
                // untouched until `take_approved_answer` so a denial leaves the
                // prompt exactly as the remote printed it.
                self.approval_pending = true;
                self.approval_prompt = Some(PromptKind::Password);
                self.approval_bare = matches!(password_shape, Some(PasswordPromptShape::Bare));
                return Some(AutoSudoObservation::ApprovalRequired {
                    kind: AutoSudoKind::Password,
                    command: self.display_command(),
                });
            }
            self.sudo_pending = true;
            self.password_sent = true;
            // One-shot: the context was earned by the submitted command and is
            // spent here. A later program started from a shell prompt must earn
            // its own, or `sudo -v && docker login` would leave it armed.
            if matches!(password_shape, Some(PasswordPromptShape::Bare)) {
                self.sudo_context = false;
            }
            return Some(AutoSudoObservation::Answer(
                AutoSudoKind::Password,
                auth.password.clone(),
            ));
        }

        // Generic prompts are only auto-answered when custom hints are
        // configured; broad default patterns would false-positive on other
        // interactive programs (tiny-rdm applies the same guard). Exception: a
        // merged prompt that already carries a password-pattern hit ([sudo]
        // password + code in one line) is specific enough to answer without a
        // hint — answering only its password half would always fail.
        let has_custom_hint = !auth.password_prompt_hint.trim().is_empty()
            || !auth.totp_prompt_hint.trim().is_empty();
        let sudo_like_merged = matches!(kind, Some(PromptKind::Combined)) && password_prompt;
        // Hints are matched the same way: only a live prompt line, never a
        // screen of output that happens to contain the hint text.
        if !prompt_line {
            return None;
        }
        if !has_custom_hint && !sudo_like_merged {
            return None;
        }
        let kind = kind?;
        if !can_respond_to_prompt(mode, kind, self.password_sent) {
            return None;
        }
        if self.approval_mode {
            // Only prompts that provably belong to the sudo command may wake
            // the confirmation dialog; custom-hint answers for unrelated
            // programs stay off on a read-only connection.
            let sudo_origin = sudo_like_merged
                || (kind == PromptKind::Totp && (self.sudo_pending || self.sudo_context));
            if !sudo_origin {
                return None;
            }
            self.approval_pending = true;
            self.approval_prompt = Some(kind);
            self.approval_bare = false;
            return Some(AutoSudoObservation::ApprovalRequired {
                kind: if kind == PromptKind::Totp {
                    AutoSudoKind::Totp
                } else {
                    AutoSudoKind::Password
                },
                command: self.display_command(),
            });
        }
        let (answer, otp_retry_at) = auth.answer_for_with_retry(kind);
        let Some(answer) = answer else {
            // 码已在重放窗口内被同靶的其他会话提交：不注入、不晾死，
            // 推迟到下一个 TOTP 窗口由读循环重试补答。
            self.otp_deferred_kind = Some(kind);
            self.otp_deferred_until = otp_retry_at;
            return None;
        };
        let auto_kind = match kind {
            PromptKind::Totp => AutoSudoKind::Totp,
            _ => AutoSudoKind::Password,
        };
        if matches!(kind, PromptKind::Password | PromptKind::Combined) {
            self.password_sent = true;
        }
        if matches!(kind, PromptKind::Totp)
            || (kind == PromptKind::Combined && mode.answers_merged_prompt_with_otp())
        {
            self.otp_sent = true;
        }
        self.sudo_pending = true;
        Some(AutoSudoObservation::Answer(auto_kind, answer))
    }

    /// 重试被推迟的 OTP 应答；由终端读循环周期性调用（`now` 为调用方传入的
    /// 当前 unix 秒，便于测试注入）。仅当提示序列仍挂起（未被 shell prompt
    /// 复位，也尚未直接应答过 OTP）且推迟时刻已到时才尝试；拿到新窗口的码
    /// 即清掉推迟态并返回应答，仍拿不到则顺延到下一个窗口。
    pub fn take_deferred_otp(&mut self, now: u64) -> Option<(AutoSudoKind, String)> {
        if self.otp_sent {
            self.otp_deferred_kind = None;
            self.otp_deferred_until = None;
            return None;
        }
        let kind = self.otp_deferred_kind?;
        let due = self.otp_deferred_until?;
        if now < due {
            return None;
        }
        let auth = self
            .auth
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        let (answer, retry_at) = auth.answer_for_with_retry(kind);
        match answer {
            Some(text) => {
                self.otp_deferred_kind = None;
                self.otp_deferred_until = None;
                self.otp_sent = true;
                let auto_kind = if kind == PromptKind::Totp {
                    AutoSudoKind::Totp
                } else {
                    AutoSudoKind::Password
                };
                Some((auto_kind, text))
            }
            None => {
                // 新窗口的码又被同靶会话抢了：继续顺延（重试时刻必然后移）。
                self.otp_deferred_until = retry_at.or(self.otp_deferred_until);
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // RFC 6238 appendix B vectors use the ASCII secret of "12345678901234567890".
    const RFC_KEY: &[u8] = b"12345678901234567890";

    #[test]
    fn rfc6238_sha1_vectors() {
        // (counter, 8-digit code) from RFC 6238 appendix B.
        let vectors = [
            (1_u64, "94287082"),
            (0x23523EC, "07081804"),
            (0x23523ED, "14050471"),
            (0x273EF07, "89005924"),
            (0x3F940AA, "69279037"),
            (0x27BC86AA, "65353130"),
        ];
        for (counter, expected) in vectors {
            assert_eq!(hotp(RFC_KEY, counter, 8, TotpAlgorithm::Sha1), expected);
        }
    }

    #[test]
    fn parses_base32_and_static_secrets() {
        let base32 = parse_totp_secret("JBSWY3DPEHPK3PXP").unwrap();
        match base32 {
            TotpSecret::Key { digits, period, .. } => {
                assert_eq!(digits, 6);
                assert_eq!(period, 30);
            }
            other => panic!("expected key, got {other:?}"),
        }
        match parse_totp_secret("12345678").unwrap() {
            TotpSecret::Static(code) => assert_eq!(code, "12345678"),
            other => panic!("expected static, got {other:?}"),
        }
        assert!(parse_totp_secret("  ").is_none());
        assert!(parse_totp_secret("not base32!!").is_none());
    }

    #[test]
    fn parses_otpauth_uri() {
        let secret = parse_totp_secret(
            "otpauth://totp/ACME:alice?secret=JBSWY3DPEHPK3PXP&issuer=ACME&digits=8&period=60&algorithm=SHA256",
        )
        .unwrap();
        match secret {
            TotpSecret::Key {
                key,
                digits,
                period,
                algorithm,
            } => {
                assert_eq!(key, b"Hello!\xde\xad\xbe\xef");
                assert_eq!(digits, 8);
                assert_eq!(period, 60);
                assert_eq!(algorithm, TotpAlgorithm::Sha256);
            }
            other => panic!("expected key, got {other:?}"),
        }
        assert!(parse_totp_secret("otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP").is_none());
    }

    #[test]
    fn sanitizes_sudo_commands() {
        assert_eq!(sanitize_sudo_command("ls -la"), "sh -c 'ls -la'");
        assert_eq!(
            sanitize_sudo_command("echo 'hi'; rm -rf /tmp/x"),
            "sh -c 'echo '\\''hi'\\''; rm -rf /tmp/x'"
        );
    }

    #[test]
    fn sanitizes_prompt_hints_against_adversarial_input() {
        // ANSI sequences and control characters are stripped, not stored.
        assert_eq!(
            sanitize_prompt_hint("\x1b[1midentity token\x1b[0m\u{7}"),
            "identity token"
        );
        assert_eq!(
            sanitize_prompt_hint("  duo \r passcode \n"),
            "duo \n passcode"
        );
        // Overlong hints are capped on a char boundary.
        let long = "a".repeat(MAX_PROMPT_HINT_LEN + 4096);
        let sanitized = sanitize_prompt_hint(&long);
        assert!(sanitized.len() <= MAX_PROMPT_HINT_LEN);
        let multibyte = "密".repeat(MAX_PROMPT_HINT_LEN / 2 + 16);
        assert!(sanitize_prompt_hint(&multibyte).is_char_boundary(0));
        assert!(sanitize_prompt_hint(&multibyte).len() <= MAX_PROMPT_HINT_LEN);
        // Clean input passes through unchanged.
        assert_eq!(
            sanitize_prompt_hint("verification code"),
            "verification code"
        );
    }

    #[test]
    fn classify_matches_hints_despite_control_characters() {
        // A hint stored before sanitization existed (or delivered by an older
        // host) still matches the normalized prompt text.
        let auth = SudoAuth {
            password: "pw".into(),
            totp_secrets: Vec::new(),
            password_prompt_hint: "\x1b[1midentity token\x1b[0m".into(),
            totp_prompt_hint: String::new(),
            flow_mode: None,
            ..Default::default()
        };
        assert_eq!(
            auth.classify("Enter identity token:"),
            Some(PromptKind::Password)
        );
    }

    #[test]
    fn shared_prompt_corpus_matches_backend_vocab() {
        // 架构评审 WATCH：前后端提示词词表防漂移——语料在 shared/prompt-corpus.json，
        // 前端 promptCorpus.spec.ts 加载同一份；改词表必须同步语料，任一侧先改
        // 即在此失败。
        let corpus: serde_json::Value =
            serde_json::from_str(include_str!("../../shared/prompt-corpus.json"))
                .expect("shared/prompt-corpus.json parses");
        let auth = SudoAuth::default();
        for case in corpus["cases"].as_array().expect("cases array") {
            let text = case["text"].as_str().expect("case text");
            let expected = match case["backend"].as_str().expect("backend expectation") {
                "password" => Some(PromptKind::Password),
                "totp" => Some(PromptKind::Totp),
                "combined" => Some(PromptKind::Combined),
                "none" => None,
                other => panic!("unknown backend expectation: {other}"),
            };
            assert_eq!(
                classify_auth_prompt(text, &auth),
                expected,
                "case {text:?} diverges from the shared prompt corpus"
            );
        }
    }

    #[test]
    fn auth_flow_mode_parse_falls_back_for_adversarial_values() {
        // Unknown / hostile values degrade to the default flow instead of
        // panicking or producing an invalid mode.
        for value in [
            "",
            "garbage",
            "password\u{0}otp",
            "PASSWORD+OTP ",
            " password_only\t",
        ] {
            let _ = AuthFlowMode::parse(value);
        }
        assert_eq!(
            AuthFlowMode::parse("garbage"),
            AuthFlowMode::PasswordThenOtp
        );
        assert_eq!(
            AuthFlowMode::parse("PASSWORD+OTP"),
            AuthFlowMode::PasswordPlusOtp
        );
        assert_eq!(
            AuthFlowMode::parse(" password_only\t"),
            AuthFlowMode::PasswordOnly
        );
    }

    #[test]
    fn off_flow_keeps_password_and_never_spends_otp() {
        // `off`（0.4.77 起连接表单默认）继续应答密码类提示，但 OTP 密钥哪怕
        // 已配置也绝不自动回码（登录 keyboard-interactive、sudo watcher、
        // 组合提示三条路径一致），且纯 OTP 凭据不再视作「有用」。
        let totp_only = SudoAuth::new(
            "",
            "",
            "JBSWY3DPEHPK3PXP\n123456",
            Hints {
                password: String::new(),
                totp: String::new(),
                flow_mode: Some(AuthFlowMode::Off),
            },
        );
        assert!(totp_only.totp_configured());
        assert!(
            !totp_only.useful(),
            "totp-only auth must not arm the watcher when off"
        );
        assert!(totp_only.answer_for(PromptKind::Totp).is_none());
        let (answer, retry_at) = totp_only.answer_for_with_retry(PromptKind::Totp);
        assert!(answer.is_none());
        assert!(retry_at.is_none(), "off must not schedule an OTP retry");
        // 密码路径不受 off 影响：组合提示仍回密码半段（拒答会晾死会话）。
        let with_password = SudoAuth::new(
            "",
            "login",
            "JBSWY3DPEHPK3PXP",
            Hints {
                password: String::new(),
                totp: String::new(),
                flow_mode: Some(AuthFlowMode::Off),
            },
        );
        assert!(with_password.useful());
        assert_eq!(
            with_password.answer_for(PromptKind::Combined).as_deref(),
            Some("login")
        );
        assert!(!can_respond_to_prompt(
            AuthFlowMode::Off,
            PromptKind::Totp,
            true
        ));
        assert!(can_respond_to_prompt(
            AuthFlowMode::Off,
            PromptKind::Password,
            false
        ));
        assert!(can_respond_to_prompt(
            AuthFlowMode::Off,
            PromptKind::Combined,
            false
        ));
        assert_eq!(AuthFlowMode::parse("off"), AuthFlowMode::Off);
        assert_eq!(AuthFlowMode::parse("Disabled"), AuthFlowMode::Off);
        assert_eq!(AuthFlowMode::Off.name(), "off");
    }

    #[test]
    fn totp_secret_parsing_degrades_for_malformed_input() {
        // Multi-line input keeps the usable lines and drops the junk.
        let secrets = parse_totp_secrets("JBSWY3DPEHPK3PXP\nnot base32!!\n\n123456");
        assert_eq!(secrets.len(), 2);
        assert!(matches!(secrets[0], TotpSecret::Key { .. }));
        assert!(matches!(secrets[1], TotpSecret::Static(_)));
        // A space-laden pseudo-base32 line is rejected rather than decoded.
        assert!(parse_totp_secret("JBSW Y3DP EHPK 3PXP").is_none());
        // Semicolon-separated multi-secret input behaves like newlines.
        assert_eq!(parse_totp_secrets("JBSWY3DPEHPK3PXP;;bad value!").len(), 1);
        assert!(parse_totp_secrets("").is_empty());
    }

    #[test]
    fn classifies_prompts_with_hints_and_defaults() {
        let auth = SudoAuth {
            password: "pw".into(),
            totp_secrets: parse_totp_secrets("JBSWY3DPEHPK3PXP"),
            password_prompt_hint: String::new(),
            totp_prompt_hint: String::new(),
            flow_mode: None,
            ..Default::default()
        };
        assert_eq!(
            auth.classify("[sudo] password for user:"),
            Some(PromptKind::Password)
        );
        assert_eq!(auth.classify("Verification code:"), Some(PromptKind::Totp));
        assert_eq!(auth.classify("密码："), Some(PromptKind::Password));
        assert_eq!(auth.classify("some regular output"), None);

        let hinted = SudoAuth {
            password: "pw".into(),
            totp_secrets: Vec::new(),
            password_prompt_hint: "identity token".into(),
            totp_prompt_hint: "duo passcode".into(),
            flow_mode: None,
            ..Default::default()
        };
        assert_eq!(
            hinted.classify("Enter identity token:"),
            Some(PromptKind::Password)
        );
        assert_eq!(hinted.classify("Duo passcode:"), Some(PromptKind::Totp));
    }

    #[test]
    fn ansi_and_control_sequences_are_stripped() {
        assert_eq!(
            normalize_auth_prompt_text("\x1b[1m[sudo] password\x1b[0m for u: "),
            "[sudo] password for u:"
        );
        assert_eq!(normalize_auth_prompt_text("\r\nOTP:\u{7}"), "OTP:");
    }

    #[test]
    fn flow_modes_gate_otp_answers() {
        assert!(can_respond_to_prompt(
            AuthFlowMode::PasswordThenOtp,
            PromptKind::Totp,
            true
        ));
        assert!(!can_respond_to_prompt(
            AuthFlowMode::PasswordThenOtp,
            PromptKind::Totp,
            false
        ));
        assert!(!can_respond_to_prompt(
            AuthFlowMode::PasswordOnly,
            PromptKind::Totp,
            true
        ));
        assert!(can_respond_to_prompt(
            AuthFlowMode::PasswordPlusOtp,
            PromptKind::Totp,
            false
        ));
        assert!(can_respond_to_prompt(
            AuthFlowMode::PasswordOnly,
            PromptKind::Combined,
            false
        ));
        // Piped-credential replay guard: a "merged prompt" surfacing after
        // the password went down the stdin pipe is command output spoofing
        // it — answering would echo the credential into the command's stdin.
        assert!(!can_respond_to_prompt(
            AuthFlowMode::PasswordOnly,
            PromptKind::Combined,
            true
        ));
        assert!(!can_respond_to_prompt(
            AuthFlowMode::PasswordPlusOtp,
            PromptKind::Combined,
            true
        ));
    }

    #[test]
    fn piped_password_is_not_reanswered_on_visible_prompt() {
        // exec_with_sudo pipes the password before watching prompts; a second
        // copy would desync the stdin line stream against the OTP answer.
        assert!(!can_respond_to_prompt(
            AuthFlowMode::PasswordThenOtp,
            PromptKind::Password,
            true
        ));
        assert!(can_respond_to_prompt(
            AuthFlowMode::PasswordThenOtp,
            PromptKind::Password,
            false
        ));
    }

    #[test]
    fn append_capped_truncates_at_the_ceiling_and_keeps_head_bytes() {
        let mut buffer = vec![b'x'; MAX_EXEC_OUTPUT_BYTES - 1];
        append_capped(&mut buffer, &[b'a'; 16]);
        assert_eq!(buffer.len(), MAX_EXEC_OUTPUT_BYTES);
        assert_eq!(*buffer.last().unwrap(), b'a');
        // Past the cap the chunk is dropped entirely (drain keeps flowing).
        append_capped(&mut buffer, &[b'y'; 16]);
        assert_eq!(buffer.len(), MAX_EXEC_OUTPUT_BYTES);
        assert_eq!(*buffer.last().unwrap(), b'a');
    }

    #[test]
    fn sudo_password_overrides_login_password() {
        let auth = SudoAuth::new("sudo-pw", "login-pw", "", Hints::default());
        assert_eq!(auth.password, "sudo-pw");
        let fallback = SudoAuth::new("", "login-pw", "", Hints::default());
        assert_eq!(fallback.password, "login-pw");
    }

    #[test]
    fn combined_answers_follow_flow_mode() {
        let _otp_ledger = otp_ledger_test_guard();
        let mut auth = SudoAuth {
            password: "pw".into(),
            totp_secrets: parse_totp_secrets("123456"),
            password_prompt_hint: String::new(),
            totp_prompt_hint: String::new(),
            flow_mode: Some(AuthFlowMode::PasswordThenOtp),
            ..Default::default()
        };
        // 合并提问（一条提问同时要密码与验证码）：两种 OTP 模式都拼接，
        // 只回密码对真正的合并提问无法通过。每个模式换一个码，避免进程级
        // 防重放台账把后一次调用吃掉。
        assert_eq!(auth.answer_for(PromptKind::Combined).unwrap(), "pw123456");
        auth.flow_mode = Some(AuthFlowMode::PasswordPlusOtp);
        auth.totp_secrets = parse_totp_secrets("654321");
        assert_eq!(auth.answer_for(PromptKind::Combined).unwrap(), "pw654321");
        // 密码类模式只回密码半边（永不自动回 OTP）。
        auth.flow_mode = Some(AuthFlowMode::PasswordOnly);
        assert_eq!(auth.answer_for(PromptKind::Combined).unwrap(), "pw");
        auth.flow_mode = Some(AuthFlowMode::Off);
        assert_eq!(auth.answer_for(PromptKind::Combined).unwrap(), "pw");
    }

    fn prompt(text: &str, echo: bool) -> russh::client::Prompt {
        russh::client::Prompt {
            prompt: text.to_string(),
            echo,
        }
    }

    fn terminal_auth() -> SudoAuth {
        SudoAuth {
            password: "pw".into(),
            totp_secrets: parse_totp_secrets("654321"),
            password_prompt_hint: String::new(),
            totp_prompt_hint: String::new(),
            flow_mode: None,
            ..Default::default()
        }
    }

    #[test]
    fn keyboard_interactive_answers_follow_flow_mode() {
        let _otp_ledger = otp_ledger_test_guard();
        let mut state = KeyboardInteractiveState::default();
        let auth = terminal_auth();

        // Round 1: password question.
        let answers = keyboard_interactive_answers(
            &auth,
            &mut state,
            "",
            &[
                prompt("Password:", false),
                prompt("Enter account name:", true),
            ],
        );
        assert_eq!(answers, vec!["pw".to_string(), String::new()]);
        assert!(state.password_answered);

        // Round 2: TOTP is allowed because a password round already succeeded.
        let answers = keyboard_interactive_answers(
            &auth,
            &mut state,
            "",
            &[prompt("Verification code:", false)],
        );
        assert_eq!(answers, vec!["654321".to_string()]);

        // password+otp combined prompts concatenate when configured. A
        // distinct static code: the process-global replay guard already saw
        // "654321" go out in round 2, so the same code must not be answered
        // again inside its window.
        let mut plus = terminal_auth();
        plus.flow_mode = Some(AuthFlowMode::PasswordPlusOtp);
        plus.totp_secrets = parse_totp_secrets("998877");
        let answers = keyboard_interactive_answers(
            &plus,
            &mut KeyboardInteractiveState::default(),
            "",
            &[prompt("Password: otp:", false)],
        );
        assert_eq!(answers, vec!["pw998877".to_string()]);

        // password_only never answers OTP.
        let mut only = terminal_auth();
        only.flow_mode = Some(AuthFlowMode::PasswordOnly);
        let answers = keyboard_interactive_answers(
            &only,
            &mut KeyboardInteractiveState::default(),
            "",
            &[prompt("Verification code:", false)],
        );
        assert_eq!(answers, vec![String::new()]);
    }

    #[test]
    fn keyboard_interactive_without_totp_leaves_prompts_blank() {
        let mut auth = terminal_auth();
        auth.totp_secrets = Vec::new();
        let answers = keyboard_interactive_answers(
            &auth,
            &mut KeyboardInteractiveState::default(),
            "",
            &[prompt("Verification code:", false)],
        );
        assert_eq!(answers, vec![String::new()]);
    }

    /// JumpServer/koko 的登录期 MFA：密码（或公钥）被 partial success 接受后，
    /// 服务器用 keyboard-interactive 提问 "Please Enter MFA Code." + "[OTP Code]: "。
    /// 这里逐条钉住修复后的行为（issue #17 / #30）。
    #[test]
    fn koko_mfa_prompt_is_answered_after_partial_success_password() {
        let _otp_ledger = otp_ledger_test_guard();
        let mut auth = terminal_auth();
        auth.flow_mode = Some(AuthFlowMode::PasswordThenOtp);
        let prompt = prompt("[OTP Code]: ", false);

        // 未播种（密码尚未提交）：先密码再 OTP 的语义仍然拦住裸 OTP 提问。
        let answers = keyboard_interactive_answers(
            &auth,
            &mut KeyboardInteractiveState::default(),
            "",
            std::slice::from_ref(&prompt),
        );
        assert_eq!(answers, vec![String::new()]);

        // 前置认证 partial success（koko 的密码已通过）后必须自动回码。
        let answers = keyboard_interactive_answers(
            &auth,
            &mut KeyboardInteractiveState::first_factor_accepted(),
            "",
            std::slice::from_ref(&prompt),
        );
        assert_eq!(answers, vec!["654321".to_string()]);
    }

    #[test]
    fn keyboard_interactive_falls_back_to_challenge_instructions() {
        let _otp_ledger = otp_ledger_test_guard();
        let mut auth = terminal_auth();
        auth.flow_mode = Some(AuthFlowMode::PasswordThenOtp);
        // 提问文案本身认不出来时，用 koko 的指令行兜底（用户照屏幕抄进
        // OTP 提示词的也是这句话）。
        let context = keyboard_interactive_challenge_context("jumper", "Please Enter MFA Code.");
        let answers = keyboard_interactive_answers(
            &auth,
            &mut KeyboardInteractiveState::first_factor_accepted(),
            &context,
            &[prompt("Code: ", false)],
        );
        assert_eq!(answers, vec!["654321".to_string()]);

        // 指令行缺省时不得凭空回码。
        let answers = keyboard_interactive_answers(
            &auth,
            &mut KeyboardInteractiveState::first_factor_accepted(),
            &keyboard_interactive_challenge_context("jumper", ""),
            &[prompt("Code: ", false)],
        );
        assert_eq!(answers, vec![String::new()]);
    }

    /// issue #30：用户把 "OTP Code" 填进了密码提示词字段。旧逻辑把它判成密码
    /// 提问，于是把登录密码当验证码回给服务器（必然被拒）。OTP 信号必须优先。
    #[test]
    fn password_hint_cannot_hijack_an_otp_prompt() {
        let _otp_ledger = otp_ledger_test_guard();
        let mut auth = terminal_auth();
        auth.flow_mode = Some(AuthFlowMode::PasswordThenOtp);
        auth.password_prompt_hint = "OTP Code".into();
        assert_eq!(
            classify_auth_prompt("[OTP Code]: ", &auth),
            Some(PromptKind::Totp)
        );
        let answers = keyboard_interactive_answers(
            &auth,
            &mut KeyboardInteractiveState::first_factor_accepted(),
            "",
            &[prompt("[OTP Code]: ", false)],
        );
        assert_eq!(answers, vec!["654321".to_string()]);
        assert_ne!(answers[0], auth.password);

        // 内置密码模式仍然把真正的密码提问判成密码（提示词重叠不影响）。
        assert_eq!(
            classify_auth_prompt("<user>@root@host's password: ", &auth),
            Some(PromptKind::Password)
        );
    }

    /// 阿里云 Bastionhost 的官方 SSH 运维形态：说明行 "Two-Step Verification
    /// required" + 提问行 "Please Input Mfa Code (SMS):"。提问行必须凭内置
    /// pattern 识别（不经提示词）；说明行是上下文——既不构成验证码提问，
    /// 也不得让文案未知的提问回码。
    #[test]
    fn aliyun_bastionhost_prompt_shapes() {
        let _otp_ledger = otp_ledger_test_guard();
        let mut auth = terminal_auth();
        auth.flow_mode = Some(AuthFlowMode::PasswordThenOtp);

        // 提问行原文命中，无需任何提示词。
        assert_eq!(
            classify_auth_prompt("Please Input Mfa Code (SMS): ", &auth),
            Some(PromptKind::Totp)
        );

        // 说明行单独出现不构成验证码提问；未知提问借它兜底也不得回码。
        assert_eq!(
            classify_auth_prompt("Two-Step Verification required", &auth),
            None
        );
        let context =
            keyboard_interactive_challenge_context("jumper", "Two-Step Verification required");
        let answers = keyboard_interactive_answers(
            &auth,
            &mut KeyboardInteractiveState::first_factor_accepted(),
            &context,
            &[prompt("Code: ", false)],
        );
        assert_eq!(answers, vec![String::new()]);

        // 完整一问（真实说明 + 真实提问）照常回码。
        let answers = keyboard_interactive_answers(
            &auth,
            &mut KeyboardInteractiveState::first_factor_accepted(),
            &context,
            &[prompt("Please Input Mfa Code (SMS): ", true)],
        );
        assert_eq!(answers, vec!["654321".to_string()]);
    }

    /// 登录期 2FA 组合矩阵：流程模式 × 服务器提问形态 × 首因子是否已过。
    /// 每个用例用各自独立的静态码，避免进程级防重放台账把后一个用例吃掉。
    #[test]
    fn keyboard_interactive_combination_matrix() {
        let _otp_ledger = otp_ledger_test_guard();
        struct Case {
            mode: AuthFlowMode,
            first_factor: bool,
            context: &'static str,
            prompts: Vec<&'static str>,
            expect: Vec<&'static str>,
            code: &'static str,
        }
        let cases = vec![
            // off：密码类提问照答，OTP 永不自动回码（即使首因子已过）。
            Case {
                mode: AuthFlowMode::Off,
                first_factor: true,
                context: "",
                prompts: vec!["Password:"],
                expect: vec!["pw"],
                code: "111111",
            },
            Case {
                mode: AuthFlowMode::Off,
                first_factor: true,
                context: "",
                prompts: vec!["[OTP Code]: "],
                expect: vec![""],
                code: "222222",
            },
            // password_only：同上，只服务密码。
            Case {
                mode: AuthFlowMode::PasswordOnly,
                first_factor: true,
                context: "",
                prompts: vec!["[OTP Code]: "],
                expect: vec![""],
                code: "333333",
            },
            // 先密码再 OTP：首因子已过则回码；未过则留空（保护）。
            Case {
                mode: AuthFlowMode::PasswordThenOtp,
                first_factor: true,
                context: "",
                prompts: vec!["[OTP Code]: "],
                expect: vec!["444444"],
                code: "444444",
            },
            Case {
                mode: AuthFlowMode::PasswordThenOtp,
                first_factor: false,
                context: "",
                prompts: vec!["[OTP Code]: "],
                expect: vec![""],
                code: "555555",
            },
            // 合并提问（服务器把密码与验证码放一行）：两种 OTP 模式都拼接——
            // 只回密码对真正的合并提问无法通过。
            Case {
                mode: AuthFlowMode::PasswordPlusOtp,
                first_factor: false,
                context: "",
                prompts: vec!["Password: OTP Code: "],
                expect: vec!["pw888888"],
                code: "888888",
            },
            Case {
                mode: AuthFlowMode::PasswordThenOtp,
                first_factor: true,
                context: "",
                prompts: vec!["Password: OTP Code: "],
                expect: vec!["pw666666"],
                code: "666666",
            },
            // 密码类模式仍只回密码半边（永不自动回 OTP）。
            Case {
                mode: AuthFlowMode::PasswordOnly,
                first_factor: true,
                context: "",
                prompts: vec!["Password: OTP Code: "],
                expect: vec!["pw"],
                code: "161616",
            },
            Case {
                mode: AuthFlowMode::Off,
                first_factor: true,
                context: "",
                prompts: vec!["Password: OTP Code: "],
                expect: vec!["pw"],
                code: "171717",
            },
            // MFA 先问（反问顺序）：先密码再 OTP 留空；+合并模式不设密码门槛，回码。
            Case {
                mode: AuthFlowMode::PasswordThenOtp,
                first_factor: false,
                context: "",
                prompts: vec!["Please enter OTP code"],
                expect: vec![""],
                code: "121212",
            },
            Case {
                mode: AuthFlowMode::PasswordPlusOtp,
                first_factor: false,
                context: "",
                prompts: vec!["Please enter OTP code"],
                expect: vec!["131313"],
                code: "131313",
            },
            // 提问文案认不出时用挑战 name/instructions 兜底（koko 形状）。
            Case {
                mode: AuthFlowMode::PasswordThenOtp,
                first_factor: true,
                context: "Please Enter MFA Code.",
                prompts: vec!["Code: "],
                expect: vec!["141414"],
                code: "141414",
            },
        ];
        for case in cases {
            let auth = SudoAuth {
                password: "pw".into(),
                totp_secrets: parse_totp_secrets(case.code),
                password_prompt_hint: String::new(),
                totp_prompt_hint: String::new(),
                flow_mode: Some(case.mode),
                ..Default::default()
            };
            let mut state = if case.first_factor {
                KeyboardInteractiveState::first_factor_accepted()
            } else {
                KeyboardInteractiveState::default()
            };
            let prompts: Vec<_> = case
                .prompts
                .iter()
                .map(|text| prompt(text, false))
                .collect();
            let answers = keyboard_interactive_answers(&auth, &mut state, case.context, &prompts);
            let expected: Vec<String> = case.expect.iter().map(|text| text.to_string()).collect();
            assert_eq!(
                answers, expected,
                "mode={:?} first_factor={} prompts={:?} context={:?}",
                case.mode, case.first_factor, case.prompts, case.context
            );
        }

        // 同一轮内先密码、后验证码：in-round 提升，不依赖 partial success
        // （PAM 风格主机把密码放在 KI 里问）。
        let auth = SudoAuth {
            password: "pw".into(),
            totp_secrets: parse_totp_secrets("151515"),
            password_prompt_hint: String::new(),
            totp_prompt_hint: String::new(),
            flow_mode: Some(AuthFlowMode::PasswordThenOtp),
            ..Default::default()
        };
        let mut state = KeyboardInteractiveState::default();
        let answers = keyboard_interactive_answers(
            &auth,
            &mut state,
            "",
            &[prompt("Password:", false), prompt("OTP Code: ", false)],
        );
        assert_eq!(answers, vec!["pw".to_string(), "151515".to_string()]);
    }

    #[test]
    fn terminal_auto_sudo_answers_sudo_password() {
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        assert_eq!(
            auto.observe("[sudo] password for user: "),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
        // A shell prompt resets the auth sequence.
        assert_eq!(auto.observe("user@host:~$ "), None);
        // Direct sudo prompts keep working after the reset.
        assert_eq!(
            auto.observe("We trust you... [sudo] password for user:"),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
    }

    #[test]
    fn terminal_auto_sudo_read_only_waits_for_approval() {
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        auto.set_read_only_approval(true);
        auto.note_input(b"sudo systemctl restart nginx\r");
        let observation = auto.observe_with_approval("[sudo] password for user: ");
        match observation {
            Some(AutoSudoObservation::ApprovalRequired { kind, command }) => {
                assert_eq!(kind, AutoSudoKind::Password);
                assert_eq!(command, "sudo systemctl restart nginx");
            }
            other => panic!("expected approval request, got {other:?}"),
        }
        // Nothing is written before the workbench confirms.
        assert!(auto.is_approval_pending());
        // The approval path recomputes the credential at decision time.
        assert_eq!(
            auto.take_approved_answer(),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
        assert!(!auto.is_approval_pending());
        assert_eq!(auto.take_approved_answer(), None);
    }

    #[test]
    fn terminal_auto_sudo_read_only_denial_and_cancel_leave_prompt_alone() {
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        auto.set_read_only_approval(true);
        auto.note_input(b"sudo -i\r");
        assert!(matches!(
            auto.observe_with_approval("[sudo] password for user: "),
            Some(AutoSudoObservation::ApprovalRequired { .. })
        ));
        auto.cancel_approval();
        assert_eq!(auto.take_approved_answer(), None);

        // A returned shell prompt invalidates a pending request.
        auto.note_input(b"sudo -i\r");
        assert!(matches!(
            auto.observe_with_approval("[sudo] password for user: "),
            Some(AutoSudoObservation::ApprovalRequired { .. })
        ));
        assert_eq!(
            auto.observe_with_approval("user@host:~$ "),
            Some(AutoSudoObservation::ApprovalCancelled)
        );
        assert!(!auto.is_approval_pending());

        // Typing over the prompt takes it over; a late approval must not fire.
        auto.note_input(b"sudo -i\r");
        assert!(matches!(
            auto.observe_with_approval("[sudo] password for user: "),
            Some(AutoSudoObservation::ApprovalRequired { .. })
        ));
        auto.note_input(b"\x03");
        assert!(!auto.is_approval_pending());
        assert_eq!(auto.take_approved_answer(), None);

        // A workbench refusal keeps redraws from reopening the dialog until a
        // new command line is submitted.
        auto.note_input(b"sudo -i\r");
        assert!(matches!(
            auto.observe_with_approval("[sudo] password for user: "),
            Some(AutoSudoObservation::ApprovalRequired { .. })
        ));
        auto.deny_approval();
        assert_eq!(
            auto.observe_with_approval("[sudo] password for user: "),
            None
        );
        auto.note_input(b"sudo -i\r");
        assert!(matches!(
            auto.observe_with_approval("[sudo] password for user: "),
            Some(AutoSudoObservation::ApprovalRequired { .. })
        ));
    }

    #[test]
    fn terminal_auto_sudo_read_only_ignores_non_sudo_prompts() {
        let mut auth = terminal_auth();
        auth.password_prompt_hint = "password".into();
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(auth)));
        auto.set_read_only_approval(true);
        // Bare prompt without a submitted sudo command belongs to another
        // program (docker login/passwd/ssh-add): no approval dialog.
        assert_eq!(auto.observe_with_approval("Password: "), None);
        // Custom-hint matches are equally not sudo on a read-only connection.
        auto.note_input(b"docker login\r");
        assert_eq!(auto.observe_with_approval("Password: "), None);
        // The named sudo prompt still asks.
        assert!(matches!(
            auto.observe_with_approval("[sudo] password for user: "),
            Some(AutoSudoObservation::ApprovalRequired { .. })
        ));
    }

    #[test]
    fn terminal_auto_sudo_read_only_requires_approval_for_otp() {
        let _otp_ledger = otp_ledger_test_guard();
        let mut auth = terminal_auth();
        auth.totp_prompt_hint = "verification code".into();
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(auth)));
        auto.set_read_only_approval(true);
        auto.note_input(b"sudo -v\r");
        assert!(matches!(
            auto.observe_with_approval("[sudo] password for user: "),
            Some(AutoSudoObservation::ApprovalRequired {
                kind: AutoSudoKind::Password,
                ..
            })
        ));
        assert_eq!(
            auto.take_approved_answer(),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
        // The 2FA prompt that follows the approved password is confirmed again.
        assert!(matches!(
            auto.observe_with_approval("verification code: "),
            Some(AutoSudoObservation::ApprovalRequired {
                kind: AutoSudoKind::Totp,
                ..
            })
        ));
        assert_eq!(
            auto.take_approved_answer(),
            Some((AutoSudoKind::Totp, "654321".to_string()))
        );
    }

    #[test]
    fn terminal_auto_sudo_answers_sudo_rs_password() {
        // sudo-rs (Ubuntu 25.10+, the Rust reimplementation) renders
        // `[sudo: authenticate] Password: ` instead of the classic
        // `[sudo] password for <user>:`. The bracket still names sudo itself,
        // so this prompt is answered without a preceding sudo command line.
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        // The bracket alone is not enough: a hidden prompt that asks for
        // something else must stay unanswered (echo-on prompts render as
        // `[sudo: input needed ...`, but keep the guard shape explicit).
        assert_eq!(auto.observe("[sudo: authenticate] Login: "), None);
        assert_eq!(
            auto.observe("[sudo: authenticate] Password: "),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
        // The PTY sudo lane passes `-p '[sudo] password: '`; sudo-rs wraps the
        // configured prompt in its own bracket, so the PAM message follows the
        // last `]` — the nested rendering is still sudo naming itself.
        let mut pty_auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        assert_eq!(
            pty_auto.observe("[sudo: [sudo] password: ] Password: "),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
    }

    #[test]
    fn terminal_auto_sudo_ignores_fullscreen_redraws() {
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        // Entering the alternate screen buffer (vim/less/top) must disable the
        // watcher: a redraw echoes file content, including lines that read
        // exactly like a sudo prompt.
        assert_eq!(auto.observe("\x1b[?1049h\x1b[H\x1b[2J"), None);
        assert_eq!(auto.observe("\x1b[3;1H[sudo] password for user:"), None);
        assert_eq!(
            auto.observe("\x1b[4;1H    password:\x1b[5;1H\"conf.yml\" 12L, 340B"),
            None
        );
        // Leaving the alternate screen re-arms the watcher.
        assert_eq!(auto.observe("\x1b[?1049l"), None);
        assert_eq!(
            auto.observe("[sudo] password for user: "),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
    }

    #[test]
    fn terminal_auto_sudo_tracks_mode_switches_split_across_chunks() {
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        assert_eq!(auto.observe("\x1b[?10"), None);
        assert_eq!(auto.observe("49h"), None);
        assert_eq!(auto.observe("[sudo] password for user: "), None);
        assert_eq!(auto.observe("\x1b[?1049l"), None);
        assert_eq!(
            auto.observe("[sudo] password for user: "),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
    }

    #[test]
    fn terminal_auto_sudo_ignores_file_content_that_mentions_passwords() {
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        // Config key with a value: the line does not end with the prompt colon.
        assert_eq!(auto.observe("password: hunter2"), None);
        // Nested YAML key: indented, so it never sits in the prompt column.
        assert_eq!(auto.observe("      password:"), None);
        // A cat/grep dump is long, so it cannot be a live prompt.
        let dump = "spring:\n  datasource:\n    url: jdbc:mysql://db:3306/app\n    username: app\n    password:\n    driver: com.zaxxer.hikari.HikariDataSource\n    lazy: true\n    pool-name: main\npassword:\n";
        assert_eq!(auto.observe(dump), None);
        // A standalone bare prompt with no sudo command behind it is another
        // program's (docker login, passwd): the watcher stays out.
        auto.note_input(b"cat conf.yml\r");
        assert_eq!(auto.observe("Password:\n"), None);
        // A real prompt, even behind the echoed command, still answers.
        assert_eq!(
            auto.observe("user@host:~$ sudo ls\n[sudo] password for user:"),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
    }

    /// `docker login` prints a bare `Password: ` line that is
    /// character-for-character sudo's macOS prompt. Typing the sudo password
    /// into it both breaks the login and leaks the credential, so a bare
    /// prompt is answered only when the submitted command was a sudo call.
    #[test]
    fn terminal_auto_sudo_leaves_bare_password_prompts_to_other_programs() {
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        // No command submitted: a bare prompt belongs to whatever just ran.
        assert_eq!(auto.observe("Password: "), None);
        // docker login is not sudo, even though its prompt looks identical.
        auto.note_input(b"docker login registry.example.com\r");
        assert_eq!(auto.observe("Username: "), None);
        auto.note_input(b"hktkosl1099\r");
        assert_eq!(auto.observe("Password: "), None);
        // Typing a password afterwards leaves the watcher unarmed too.
        auto.note_input(b"my-secret\r");
        assert_eq!(auto.observe("Login Succeeded\n"), None);
    }

    /// The same bare prompt is sudo's own when the submitted line invoked sudo.
    #[test]
    fn terminal_auto_sudo_answers_bare_prompt_after_sudo_command() {
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        auto.note_input(b"sudo docker ps\r");
        assert_eq!(
            auto.observe("Password: "),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
        // The context is spent, so a second bare prompt in the same sequence
        // does not get a second password injected.
        assert_eq!(auto.observe("Password: "), None);
    }

    /// The rule is "did the operator start sudo", not a list of tools. Every
    /// interactive password consumer must therefore stay untouched without
    /// being named anywhere in the implementation.
    #[test]
    fn terminal_auto_sudo_leaves_every_other_password_tool_alone() {
        let consumers = [
            "podman login quay.io",
            "podman login --username u quay.io",
            "docker login",
            "nerdctl login",
            "buildah login quay.io",
            "skopeo login quay.io",
            "oc login https://api.example.com",
            "kubectl config set-credentials u --password-stdin",
            "gh auth login",
            "glab auth login",
            "aws configure",
            "mysql -u root -p",
            "psql -U postgres",
            "mongo -u admin -p",
            "redis-cli --pass secret",
            "ssh-add ~/.ssh/id_ed25519",
            "ssh-keygen -p -f ~/.ssh/id_rsa",
            "gpg --export-secret-keys",
            "openssl enc -aes-256-cbc -in f",
            "passwd",
            "passwd someuser",
            "htpasswd -c .htpasswd user",
            "smbclient //host/share -U user",
            "ftp example.com",
            "sftp example.com",
            "rsync -e ssh host:/a ./b",
            "git push https://user@host/repo",
            "npm login",
            "pip config set global.index-url x",
            "vault login",
            "consul acl bootstrap",
            "ssh host sudo.example.com",
            "chpasswd",
            "sudoers_parser",
        ];
        for line in consumers {
            let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
            auto.note_input(format!("{line}\r").as_bytes());
            assert_eq!(
                auto.observe("Password: "),
                None,
                "{line:?} is not sudo and must not be auto-answered"
            );
        }
    }

    /// Real sudo spellings, including indirection, must all arm the watcher.
    #[test]
    fn terminal_auto_sudo_recognizes_indirect_sudo_invocations() {
        let sudo_lines = [
            "sudo ls",
            "sudo -i",
            "sudo -u root bash",
            "/usr/bin/sudo ls",
            "./sudo ls",
            "make && sudo make install",
            "cd /tmp; sudo rm -rf x",
            "a||sudo b",
            "a&&sudo b",
            "ls | sudo tee out",
            "SUDO_ASKPASS=x sudo ls",
            "LS=1 nohup sudo ls",
            "command sudo ls",
            "time sudo ls",
            "nice -n 5 sudo ls",
            "timeout 30s sudo ls",
            "timeout --signal=9 10 sudo x",
            "sudo -E env LS=1 ls",
            "\"sudo\" ls",
            "sh -c 'sudo ls'",
            "bash -lc \"sudo -v\"",
            "echo $(sudo which ls)",
            "echo `sudo printenv PATH`",
        ];
        for line in sudo_lines {
            let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
            auto.note_input(format!("{line}\r").as_bytes());
            assert_eq!(
                auto.observe("Password: "),
                Some((AutoSudoKind::Password, "pw".to_string())),
                "{line:?} starts sudo and must be answered"
            );
        }
    }

    #[test]
    fn terminal_auto_sudo_sudo_context_survives_wrappers_and_operators() {
        for line in ["sudo -v", "cd /tmp && sudo make", "SUDO_ASKPASS=x sudo ls"] {
            let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
            auto.note_input(format!("{line}\r").as_bytes());
            assert_eq!(
                auto.observe("Password:"),
                Some((AutoSudoKind::Password, "pw".to_string())),
                "line {line:?} should arm the watcher"
            );
        }
        // A mere mention of sudo in an argument is not a sudo invocation.
        for line in [
            "grep sudo log",
            "echo sudo",
            "docker login sudo.example.com",
        ] {
            let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
            auto.note_input(format!("{line}\r").as_bytes());
            assert_eq!(
                auto.observe("Password:"),
                None,
                "line {line:?} must not arm"
            );
        }
    }

    #[test]
    fn submitted_command_uses_sudo_reads_the_command_word() {
        assert!(submitted_command_uses_sudo("sudo ls"));
        assert!(submitted_command_uses_sudo("  sudo   -u root ls "));
        assert!(submitted_command_uses_sudo("/usr/bin/sudo ls"));
        assert!(submitted_command_uses_sudo("sudo"));
        assert!(submitted_command_uses_sudo("ls | sudo tee out"));
        assert!(submitted_command_uses_sudo("LS=1 nohup sudo ls"));
        assert!(!submitted_command_uses_sudo(""));
        assert!(!submitted_command_uses_sudo("sudoedit /etc/hosts"));
        assert!(!submitted_command_uses_sudo("echo sudo ls"));
        assert!(!submitted_command_uses_sudo("grep -r sudo ."));
        assert!(!submitted_command_uses_sudo("docker login"));
        // A shell prompt inside the typed text does not fake a command start.
        assert!(!submitted_command_uses_sudo("printf 'x' ; echo done"));
    }

    #[test]
    fn remote_command_sudo_seeds_the_context() {
        for command in ["sudo -i", "sh -c 'sudo ls'", "/usr/bin/sudo -u root bash"] {
            assert!(
                remote_command_invokes_sudo(command),
                "{command:?} runs sudo"
            );
        }
        for command in ["", "bash -l", "echo sudo", "vim /etc/hosts"] {
            assert!(
                !remote_command_invokes_sudo(command),
                "{command:?} does not run sudo"
            );
        }
        // A seeded context answers the bare prompt the remote command opens.
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        auto.seed_sudo_context(remote_command_invokes_sudo("sudo -i"));
        assert_eq!(
            auto.observe("Password: "),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
    }

    #[test]
    fn terminal_auto_sudo_requires_hints_for_generic_otp_prompts() {
        let _otp_ledger = otp_ledger_test_guard();
        // Without a custom hint, generic OTP prompts stay untouched.
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(terminal_auth())));
        assert_eq!(auto.observe("Verification code: "), None);

        // With a hint but password_then_otp mode, a standalone OTP prompt is
        // still skipped: the password must come first.
        let mut hinted = terminal_auth();
        hinted.totp_prompt_hint = "verification code".into();
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(hinted.clone())));
        assert_eq!(auto.observe("sudo: verification code: "), None);

        // password_plus_otp hosts ask for the OTP directly.
        hinted.flow_mode = Some(AuthFlowMode::PasswordPlusOtp);
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(hinted)));
        assert_eq!(
            auto.observe("sudo: verification code: "),
            Some((AutoSudoKind::Totp, "654321".to_string()))
        );
        // The OTP is only answered once per auth sequence.
        assert_eq!(auto.observe("sudo: verification code: "), None);
    }

    #[test]
    fn terminal_auto_sudo_answers_merged_prompt() {
        let _otp_ledger = otp_ledger_test_guard();
        // 终端内的合并提问（密码与验证码同一条）：OTP 模式拼接应答，不必先
        // 出现过密码提示——提问本身就带着密码。每个用例换一个码，避免进程级
        // 防重放台账吃掉后续断言。
        let merged = |mode: AuthFlowMode, code: &str| {
            let mut auth = terminal_auth();
            auth.flow_mode = Some(mode);
            auth.totp_secrets = parse_totp_secrets(code);
            auth
        };
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(merged(
            AuthFlowMode::PasswordThenOtp,
            "654321",
        ))));
        assert_eq!(
            auto.observe("[sudo] password for user: OTP Code: "),
            Some((AutoSudoKind::Password, "pw654321".to_string()))
        );
        // 密码类模式仍只回密码半边（永不自动回 OTP）。
        let mut only = TerminalAutoSudo::new(Arc::new(RwLock::new(merged(
            AuthFlowMode::PasswordOnly,
            "654322",
        ))));
        assert_eq!(
            only.observe("[sudo] password for user: OTP Code: "),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
    }

    #[test]
    fn terminal_auto_sudo_answers_totp_after_sudo_password() {
        let _otp_ledger = otp_ledger_test_guard();
        let mut auth = terminal_auth();
        auth.totp_prompt_hint = "verification code".into();
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(auth)));
        assert_eq!(
            auto.observe("[sudo] password for user: "),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
        assert_eq!(
            auto.observe("verification code: "),
            Some((AutoSudoKind::Totp, "654321".to_string()))
        );
        // Shell prompt closes the sequence and re-arms everything.
        assert_eq!(auto.observe("user@host:~$ "), None);
        assert_eq!(
            auto.observe("[sudo] password for user: "),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
    }

    #[test]
    fn terminal_auto_sudo_without_password_stays_silent() {
        let mut auth = terminal_auth();
        auth.password = String::new();
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(auth)));
        assert_eq!(auto.observe("[sudo] password for user: "), None);
    }

    // 并发同靶 sudo：同一 otp_ledger_scope 的另一个会话已提交当前窗口唯一的码，
    // 后到的 OTP 提示应推迟到窗口滚动后补答，而不是永远晾在提示符上。
    #[test]
    fn concurrent_same_target_otp_prompt_defers_then_answers_next_window() {
        let _otp_ledger = otp_ledger_test_guard();
        let mut auth = terminal_auth();
        auth.totp_prompt_hint = "verification code".into();
        auth.totp_secrets = vec![TotpSecret::Key {
            key: RFC_KEY.to_vec(),
            digits: 6,
            period: 30,
            algorithm: TotpAlgorithm::Sha1,
        }];
        let scope = auth.otp_ledger_scope.clone();
        let fingerprint = otp_secret_fingerprint(&auth.totp_secrets[0]);

        // 模拟会话 A：已提交当前窗口的码（提交账本在重放窗口内）。
        let now = unix_now();
        let period = 30u64;
        let counter = now / period;
        let code = hotp(RFC_KEY, counter, 6, TotpAlgorithm::Sha1);
        committed_otp_ledger()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(
                format!("{scope}|{fingerprint}|{code}"),
                totp_replay_window_expiry((counter + 1) * period, period),
            );

        // 会话 B：密码已答，OTP 提示撞上重放保护 → 跳过并进入推迟态。
        let mut auto = TerminalAutoSudo::new(Arc::new(RwLock::new(auth)));
        assert_eq!(
            auto.observe("[sudo] password for user: "),
            Some((AutoSudoKind::Password, "pw".to_string()))
        );
        assert_eq!(auto.observe("verification code: "), None);
        // 窗口未滚动前不得补答。
        assert_eq!(auto.take_deferred_otp(now), None);

        // 窗口滚动：旧提交过期（回拨账本时间模拟时钟前进），推迟重试到期。
        let boundary = (counter + 1) * period + 1;
        committed_otp_ledger()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(
                format!("{scope}|{fingerprint}|{code}"),
                now.saturating_sub(1),
            );
        let answered = auto.take_deferred_otp(boundary);
        assert_eq!(answered.map(|(kind, _)| kind), Some(AutoSudoKind::Totp));
        // 推迟态一次性：补答后不再重复注入。
        assert_eq!(auto.take_deferred_otp(boundary), None);
    }

    #[test]
    fn shell_prompt_detection_matches_last_line() {
        assert!(has_shell_prompt("output line\nuser@host:~$ "));
        assert!(has_shell_prompt("root@host:~# "));
        assert!(!has_shell_prompt("[sudo] password for user:"));
        assert!(!has_shell_prompt(""));
    }

    #[test]
    fn parses_server_metrics_output() {
        let output = "\
hostname=web-01
kernel=6.1.0-18-amd64
loadavg=0.28 0.42 0.35 1/887 23456
uptime=987654.32 456789.01
nproc=8
--mem--
MemTotal:       16308856 kB
MemFree:        1234567 kB
MemAvailable:   12000000 kB
SwapTotal:      2047996 kB
SwapFree:       2047996 kB
--cpu--
cpu  100 0 200 8000 40 0 0 0 0 0
cpu  200 0 300 8100 40 0 0 0 0 0
--df--
/dev/sda1 51469868 23456780 25879924 48% /
tmpfs 8154428 0 8154428 0% /dev/shm
/dev/sdb1 103080888 53456780 44349988 55% /data
";
        let metrics = parse_metrics_output(output);
        assert_eq!(metrics["hostname"], "web-01");
        assert_eq!(metrics["cpu"]["cores"], 8);
        assert_eq!(metrics["cpu"]["load1"], 0.28);
        assert_eq!(metrics["uptimeSeconds"], 987654);
        // busy delta = (200-100)+(300-200) = 200; total delta = 200+100 = 300 → 66.7%
        assert_eq!(metrics["cpu"]["percent"], 66.7);
        assert_eq!(metrics["memory"]["totalBytes"], 16_308_856_u64 * 1024);
        assert_eq!(
            metrics["memory"]["usedBytes"],
            (16_308_856_u64 - 12_000_000) * 1024
        );
        assert_eq!(metrics["memory"]["swapUsedBytes"], 0);
        let disks = metrics["disks"].as_array().unwrap();
        assert_eq!(disks.len(), 3);
        assert_eq!(disks[1]["mount"], "/dev/shm");
        assert_eq!(disks[2]["percentUsed"], 55.0);
    }

    #[test]
    fn meminfo_without_mem_available_falls_back_to_free() {
        // MSYS（Windows 上 Git-Bash sh 的 /proc 垫片）只有 MemTotal/MemFree：
        // 旧内核同形。缺 MemAvailable 时回退 classic free+buffers+cached，
        // 否则 used=total，本地终端信息带 MEM 恒定 100%。
        let output = "\
hostname=win-pc
--mem--
MemTotal:       16772124 kB
MemFree:        10700520 kB
SwapTotal:       2490368 kB
SwapFree:        2490368 kB
--cpu--
cpu  100 0 200 8000
cpu  200 0 300 8100
";
        let metrics = parse_metrics_output(output);
        assert_eq!(metrics["memory"]["totalBytes"], 16_772_124_u64 * 1024);
        assert_eq!(metrics["memory"]["availableBytes"], 10_700_520_u64 * 1024);
        assert_eq!(
            metrics["memory"]["usedBytes"],
            (16_772_124_u64 - 10_700_520) * 1024
        );
        // 老内核的 Buffers/Cached 也在估计之列。
        let with_buffers = parse_metrics_output(
            "--mem--\nMemTotal: 100 kB\nMemFree: 10 kB\nBuffers: 5 kB\nCached: 8 kB\n",
        );
        assert_eq!(with_buffers["memory"]["availableBytes"], 23 * 1024);
    }

    #[test]
    fn meminfo_fallback_is_clamped_to_total() {
        // 异常数据源可能让 free+buffers+cached 超过 MemTotal：available 钳到
        // total、used 归零，MEM 带不至于倒挂（classic free 同样夹紧）。
        let metrics = parse_metrics_output("--mem--\nMemTotal: 100 kB\nMemFree: 900 kB\n");
        assert_eq!(metrics["memory"]["totalBytes"], 100 * 1024);
        assert_eq!(metrics["memory"]["availableBytes"], 100 * 1024);
        assert_eq!(metrics["memory"]["usedBytes"], 0);
    }

    #[test]
    fn df_section_rejects_os_release_bleed() {
        // 段切换认所有 `--name--` 标记，--os-- 之后的 os-release 行整体跳过；
        // 行形校验只兜底非标记形状的杂散行。VERSION_ID 一行在形状上完全合法
        // （末 token 以 / 开头、三列数字、% 后缀）——没有标记识别时它会变成
        // 挂载点 /ghost" 的幽灵磁盘行。
        let output = "\
--df--
/dev/vda1 41022688 16785408 22573568 44% /
--os--
NAME=\"Alibaba Cloud Linux\"
PRETTY_NAME=\"Alibaba Cloud Linux release 3 (OpenAnolis)\"
VERSION_ID=\"3 2 4096 100 55% /ghost\"
";
        let metrics = parse_metrics_output(output);
        let disks = metrics["disks"].as_array().unwrap();
        assert_eq!(disks.len(), 1);
        assert_eq!(disks[0]["mount"], "/");
    }

    #[test]
    fn df_row_with_spaces_in_filesystem_parses() {
        // Windows 本地采集（Git-Bash sh → MSYS df）：文件系统名含空格
        // （`C:/Program Files/Git` 即 Git 安装根/系统盘）。列右锚定后整行
        // 可解析，左锚定会把 C 盘从本地终端的磁盘列表里丢掉。
        let output = "\
--df--
E:                     262126588 184832468  77294120      71% /e
C:/Program Files/Git   100955784  60314920  40640864      60% /
";
        let metrics = parse_metrics_output(output);
        let disks = metrics["disks"].as_array().unwrap();
        assert_eq!(disks.len(), 2);
        assert_eq!(disks[0]["filesystem"], "E:");
        assert_eq!(disks[0]["mount"], "/e");
        assert_eq!(disks[1]["filesystem"], "C:/Program Files/Git");
        assert_eq!(disks[1]["mount"], "/");
        assert_eq!(disks[1]["totalBytes"], 100_955_784_u64 * 1024);
        assert_eq!(disks[1]["percentUsed"], 60.0);
    }

    #[test]
    fn parses_disk_usage_for_a_path() {
        let usage = parse_disk_usage(
            "Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/sda1         51469868  23456780  25879924      48% /",
        )
        .unwrap();
        assert_eq!(usage["filesystem"], "/dev/sda1");
        assert_eq!(usage["mount"], "/");
        assert_eq!(usage["totalBytes"], 51_469_868_u64 * 1024);
        assert_eq!(usage["percentUsed"], 48.0);
        assert!(parse_disk_usage("no output").is_none());
    }

    #[test]
    fn parses_disk_usage_for_non_device_filesystems() {
        // Containers (overlay) and tmpfs mounts do not start with '/' —
        // found by the local_ubuntu MCP coverage pass against the
        // dbx-ssh-test container.
        let usage = parse_disk_usage(
            "Filesystem     1024-blocks      Used Available Capacity Mounted on\noverlay           91029504  76153516  14875988      84% /",
        )
        .unwrap();
        assert_eq!(usage["filesystem"], "overlay");
        assert_eq!(usage["mount"], "/");
        assert_eq!(usage["totalBytes"], 91_029_504_u64 * 1024);
        assert_eq!(usage["availableBytes"], 14_875_988_u64 * 1024);
        assert_eq!(usage["percentUsed"], 84.0);
    }

    #[test]
    fn shell_quotes_paths() {
        assert_eq!(shell_quote("/var/log/it's"), "'/var/log/it'\\''s'");
    }

    #[test]
    fn sudo_command_line_keeps_silent_prompt_on_the_pipe_path() {
        // 无 PTY 时密码经管道预灌，`-p ''` 避免提示词污染输出——既有契约。
        assert_eq!(
            sudo_command_line(false, "ls -la"),
            "sudo -S -p '' sh -c 'ls -la'"
        );
    }

    #[test]
    fn sudo_command_line_renders_detectable_prompt_on_the_pty_path() {
        // PTY 密码读取器会冲掉预灌输入（TCSAFLUSH），兜底只能靠提示词检测；
        // 提示词必须真的渲染且能被 PASSWORD_PROMPT_PATTERS 命中——`-p ''`
        // 会让 sudo 在 TTY 上等一个永远等不到的密码，直到 exec 超时。
        let line = sudo_command_line(true, "ls -la");
        assert!(!line.contains("-p ''"));
        assert!(line.contains(SUDO_PTY_PROMPT));
        assert!(line.starts_with("sudo -S -p '"));
        assert!(line.ends_with("sh -c 'ls -la'"));
        // 提示词必须命中内置密码提示匹配（watcher 分类的前提）。
        let lowered = SUDO_PTY_PROMPT.to_lowercase();
        assert!(PASSWORD_PROMPT_PATTERS.iter().any(|p| lowered.contains(p)));
    }

    #[test]
    fn strip_sudo_pty_prompt_removes_only_leading_prompt_echoes() {
        // 认证后命令输出从提示词同一行继续：单次提示词被剥掉。
        assert_eq!(
            strip_sudo_pty_prompt("[sudo] password: total 20\ndrwx"),
            "total 20\ndrwx"
        );
        // 错误密码重试轮次会连续渲染多份提示词。
        assert_eq!(
            strip_sudo_pty_prompt("[sudo] password: [sudo] password: 1"),
            "1"
        );
        // 时间戳有效时无提示词，输出原样。
        assert_eq!(strip_sudo_pty_prompt("inner.txt\n"), "inner.txt\n");
        // 命令自身输出中出现的同形文本不在头部，不剥。
        assert_eq!(
            strip_sudo_pty_prompt("ok\n[sudo] password: "),
            "ok\n[sudo] password: "
        );
    }

    #[test]
    fn keepalive_failure_step_stops_after_two_consecutive_failures() {
        // Success resets the counter.
        assert_eq!(keepalive_failure_step(0, true), Some(0));
        assert_eq!(keepalive_failure_step(1, true), Some(0));
        // First failure keeps the loop alive, second one stops it.
        assert_eq!(keepalive_failure_step(0, false), Some(1));
        assert_eq!(keepalive_failure_step(1, false), None);
    }

    #[test]
    fn totp_replay_window_covers_the_one_step_slack() {
        // A 30s code valid until T stays blocked until T + one period.
        assert_eq!(totp_replay_window_expiry(1_000, 30), 1_030);
        assert_eq!(totp_replay_window_expiry(60, 90), 150);
        assert!(is_totp_in_replay_window(1_030, 1_030));
        assert!(!is_totp_in_replay_window(1_031, 1_030));
        assert!(is_totp_in_replay_window(500, 1_030));
    }

    #[test]
    fn take_totp_answer_skips_recommitted_codes_within_window() {
        let _otp_ledger = otp_ledger_test_guard();
        let auth = SudoAuth {
            password: "pw".into(),
            totp_secrets: parse_totp_secrets("654321"),
            ..Default::default()
        };
        let first = auth.take_totp_answer().expect("first submission");
        assert_eq!(first, "654321");
        let error = auth.take_totp_answer().expect_err("replay must be skipped");
        assert!(
            error.contains("already submitted") && error.contains("replay window"),
            "{error}"
        );
        // answer_for routes through the same guard, so prompts inside the
        // window get no answer instead of a duplicated injection.
        assert_eq!(auth.answer_for(PromptKind::Totp), None);
    }

    // Exec 车道（SFTP sudo）在重放窗口内必须拿到「下一窗口」边界并推迟补答；
    // 终端车道的 answer_for_with_retry 已具备该语义，这里钉住 exec 路径复用它
    // 后不会退化成静默跳过（那会让 sudo 晾在提示符上直到 exec 超时）。
    #[test]
    fn replay_blocked_otp_yields_a_retry_boundary_for_the_exec_lane() {
        let _otp_ledger = otp_ledger_test_guard();
        let auth = SudoAuth {
            password: "pw".into(),
            totp_secrets: parse_totp_secrets("JBSWY3DPEHPK3PXP"),
            flow_mode: Some(AuthFlowMode::PasswordThenOtp),
            ..Default::default()
        };
        let (answer, boundary) = auth.answer_for_with_retry(PromptKind::Totp);
        assert!(answer.is_some());
        assert_eq!(boundary, None);

        let (answer, boundary) = auth.answer_for_with_retry(PromptKind::Totp);
        assert!(answer.is_none(), "replay must not resubmit the code");
        assert!(
            boundary.is_some(),
            "exec lane needs a retry boundary instead of a silent skip"
        );
    }

    // 静态 OTP 码无法轮转：拿不到边界时 exec 车道必须快速失败并给出可操作
    // 信息，而不是等满超时（answer_for_with_retry 的 (None, None) 形状）。
    #[test]
    fn replay_blocked_static_code_has_no_retry_boundary() {
        let _otp_ledger = otp_ledger_test_guard();
        let auth = SudoAuth {
            flow_mode: Some(AuthFlowMode::PasswordThenOtp),
            totp_secrets: parse_totp_secrets("654321"),
            ..Default::default()
        };
        assert!(auth.answer_for_with_retry(PromptKind::Totp).0.is_some());
        let (answer, boundary) = auth.answer_for_with_retry(PromptKind::Totp);
        assert!(answer.is_none());
        assert_eq!(boundary, None);
    }

    #[test]
    fn deferred_otp_retry_plan_respects_the_deadline_and_grace() {
        assert_eq!(
            plan_otp_retry(Duration::from_secs(5), Duration::from_secs(10)),
            OtpRetryPlan::Wait
        );
        // Next window past the deadline but inside the one-window grace.
        assert_eq!(
            plan_otp_retry(Duration::from_secs(30), Duration::from_secs(10)),
            OtpRetryPlan::Extend
        );
        assert_eq!(
            plan_otp_retry(Duration::from_secs(80), Duration::from_secs(10)),
            OtpRetryPlan::Extend
        );
        // Beyond the grace (e.g. a static/foreign secret): fail fast.
        assert_eq!(
            plan_otp_retry(Duration::from_secs(81), Duration::from_secs(10)),
            OtpRetryPlan::TooLate
        );
    }

    #[test]
    fn password_already_answered_downgrades_a_coalesced_chunk_to_otp() {
        // Pipe lane: password prompt + OTP prompt in one chunk after the
        // pre-piped password. The OTP half must still be actionable.
        assert_eq!(
            effective_prompt_kind(PromptKind::Combined, true),
            PromptKind::Totp
        );
        assert_eq!(
            effective_prompt_kind(PromptKind::Combined, false),
            PromptKind::Combined
        );
        // Everything else keeps its classification.
        assert_eq!(
            effective_prompt_kind(PromptKind::Password, true),
            PromptKind::Password
        );
        assert_eq!(
            effective_prompt_kind(PromptKind::Totp, false),
            PromptKind::Totp
        );
    }

    #[test]
    fn deferred_otp_deadline_is_extended_at_most_once() {
        let now = tokio::time::Instant::now();
        let mut deadline = now + Duration::from_secs(10);
        let mut extended = false;
        let mut pending = None;

        // 30s window edge: past the 10s deadline, inside the grace.
        let at = unix_now() + 30;
        schedule_deferred_otp(
            &mut pending,
            &mut deadline,
            &mut extended,
            PromptKind::Totp,
            at,
        )
        .expect("one extension is allowed");
        assert!(pending.is_some());
        assert!(extended);
        assert!(deadline > now + Duration::from_secs(10));

        // A later boundary that still misses the (extended) deadline fails
        // instead of extending the wait again forever.
        let error = schedule_deferred_otp(
            &mut pending,
            &mut deadline,
            &mut extended,
            PromptKind::Totp,
            unix_now() + 200,
        )
        .expect_err("second extension must be refused");
        assert!(error.contains("one-time code was already used"), "{error}");
    }

    #[test]
    fn committed_otp_state_shares_across_clones() {
        let _otp_ledger = otp_ledger_test_guard();
        let auth = SudoAuth {
            totp_secrets: parse_totp_secrets("334455"),
            ..Default::default()
        };
        assert!(auth.take_totp_answer().is_ok());
        let clone = auth.clone();
        let error = clone
            .take_totp_answer()
            .expect_err("clone shares the state");
        assert!(error.contains("already submitted"), "{error}");
    }
}

#[cfg(test)]
mod rotation_tests {
    use super::*;

    // The OTP usage/committed ledgers are process-global (MCP exec calls
    // resolve a fresh `SudoAuth` per call, so that is the point under
    // test). Each test holds the ledger guard so parallel tests neither
    // share marks nor wipe each other mid-run.

    /// Three distinct rotating secrets for the cross-window tests. Built from
    /// obvious fixture bytes rather than base32 literals so the test carries
    /// no secret-looking material.
    fn three_distinct_secrets() -> Vec<TotpSecret> {
        [b"alpha-seed".as_slice(), b"bravo-seed", b"charlie-seed"]
            .into_iter()
            .map(|key| TotpSecret::Key {
                key: key.to_vec(),
                digits: 6,
                period: 30,
                algorithm: TotpAlgorithm::Sha1,
            })
            .collect()
    }

    #[test]
    fn parses_multiple_totp_secrets_across_separators() {
        let secrets = parse_totp_secrets("JBSWY3DPEHPK3PXP\nGEZDGNBVGY3TQOJQ; 123456\r\n");
        assert_eq!(secrets.len(), 3);
        assert!(parse_totp_secrets("  \n; ").is_empty());
    }

    #[test]
    fn rotating_totp_avoids_reusing_the_same_code() {
        let _otp_ledger = otp_ledger_test_guard();
        let auth = SudoAuth {
            password: "pw".into(),
            totp_secrets: parse_totp_secrets("JBSWY3DPEHPK3PXP\nGEZDGNBVGY3TQOJQ"),
            ..Default::default()
        };
        let first = auth.current_totp_selection().expect("code").code;
        let second = auth.current_totp_selection().expect("code").code;
        assert_ne!(
            first, second,
            "same-window second answer must use the other secret"
        );
        // Once every candidate is used we fall back instead of failing.
        let third = auth.current_totp_selection().expect("code").code;
        assert!(third == first || third == second);
    }

    /// Rotation must continue across TOTP windows. The usage ledger expires
    /// with its window, so without the cross-window rotation history a
    /// three-secret profile would answer with the first secret forever when
    /// consecutive sudo prompts are more than one window apart.
    #[test]
    fn otp_selection_cycles_secrets_across_windows() {
        let _otp_ledger = otp_ledger_test_guard();
        let auth = SudoAuth {
            totp_secrets: three_distinct_secrets(),
            ..Default::default()
        };
        assert_eq!(auth.totp_secrets.len(), 3, "fixture carries three secrets");
        let mut picks = Vec::new();
        for _ in 0..4 {
            picks.push(auth.current_totp_selection().expect("code").fingerprint);
            // Simulate a window roll: per-window usage marks are pruned, the
            // rotation history survives (that is the point of the change).
            otp_usage_ledger()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .clear();
        }
        assert_ne!(picks[0], picks[1], "second window uses the second secret");
        assert_ne!(picks[1], picks[2], "third window uses the third secret");
        assert_ne!(picks[0], picks[2]);
        assert_eq!(
            picks[0], picks[3],
            "rotation wraps back to the first secret"
        );
    }

    /// A code still inside its replay window is not "available", even when
    /// the per-window usage mark is gone (static codes outlive one usage
    /// window). The selector must fall through to another secret instead of
    /// handing the replay guard a code it will refuse.
    #[test]
    fn otp_selection_skips_a_replay_blocked_code() {
        let _otp_ledger = otp_ledger_test_guard();
        let auth = SudoAuth {
            totp_secrets: three_distinct_secrets(),
            ..Default::default()
        };
        let first = auth.current_totp_selection().expect("code");
        committed_otp_ledger()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(
                format!("|{}|{}", first.fingerprint, first.code),
                first.valid_until + first.period,
            );
        otp_usage_ledger()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
        let next = auth.current_totp_selection().expect("code");
        assert_ne!(
            next.fingerprint, first.fingerprint,
            "a replay-blocked code must not be selected again"
        );
    }

    /// Two `ssh_exec_sudo` calls never share a `SudoAuth` instance (each
    /// call resolves a fresh one), so rotation state must live in the
    /// process-global ledger: the second call inside the same window has to
    /// switch to another secret's unused code instead of resubmitting the
    /// first secret's already-used one, and once every code is used (and
    /// its replay window is open) the guard skips instead of replaying.
    #[test]
    fn otp_rotation_spans_separate_instances() {
        let _otp_ledger = otp_ledger_test_guard();
        let make_call = || SudoAuth {
            password: "pw".into(),
            totp_secrets: parse_totp_secrets("MFRGGZDFMZTWQ2LK\nNBSWY3DPEBLWCZ4A"),
            ..Default::default()
        };
        let first = make_call().take_totp_answer().expect("first call");
        let second = make_call()
            .take_totp_answer()
            .expect("second call must rotate to an unused secret");
        assert_ne!(first, second, "a used code must not be resubmitted");
        let error = make_call()
            .take_totp_answer()
            .expect_err("no unused code is left inside the replay window");
        assert!(error.contains("already submitted"), "{error}");
    }

    /// The committed-replay guard must also span instances: a second exec
    /// call in the same window sees the first call's submission instead of
    /// silently resubmitting the same code.
    #[test]
    fn committed_replay_guard_spans_separate_instances() {
        let _otp_ledger = otp_ledger_test_guard();
        let make_call = || SudoAuth {
            totp_secrets: parse_totp_secrets("778899"),
            ..Default::default()
        };
        assert!(make_call().take_totp_answer().is_ok());
        let error = make_call()
            .take_totp_answer()
            .expect_err("the second call must see the earlier submission");
        assert!(error.contains("already submitted"), "{error}");
    }

    /// Static codes have no aligned time window, so their usage marks must
    /// not be keyed on a per-call `now + window` timestamp: two calls two
    /// seconds apart still have to rotate between the two static secrets.
    #[test]
    fn static_code_usage_keys_do_not_drift_across_calls() {
        let _otp_ledger = otp_ledger_test_guard();
        let make_call = || SudoAuth {
            totp_secrets: parse_totp_secrets("111111\n222222"),
            ..Default::default()
        };
        let first = make_call().take_totp_answer().expect("first call");
        let second = make_call()
            .take_totp_answer()
            .expect("second call must rotate to the other static code");
        assert_ne!(first, second);
    }

    /// Two connections reusing one secret validate codes independently: the
    /// usage/replay marks are scoped per target, so host B can still submit
    /// in the same window the code host A already burned.
    #[test]
    fn otp_ledger_marks_do_not_leak_across_targets() {
        let _otp_ledger = otp_ledger_test_guard();
        let make_call = |scope: &str| SudoAuth {
            totp_secrets: parse_totp_secrets("667788"),
            otp_ledger_scope: scope.into(),
            ..Default::default()
        };
        assert!(make_call("a@h1:22").take_totp_answer().is_ok());
        assert!(
            make_call("b@h2:22").take_totp_answer().is_ok(),
            "host B must not inherit host A's replay guard"
        );
        let error = make_call("a@h1:22")
            .take_totp_answer()
            .expect_err("the same target stays guarded");
        assert!(error.contains("already submitted"), "{error}");
    }

    #[test]
    fn terminal_auto_sudo_reads_settings_updates_live() {
        let shared = Arc::new(RwLock::new(terminal_auth_for("pw1")));
        let mut auto = TerminalAutoSudo::new(shared.clone());
        assert_eq!(
            auto.observe("[sudo] password for user: "),
            Some((AutoSudoKind::Password, "pw1".to_string()))
        );
        assert_eq!(auto.observe("user@host:~$ "), None);

        // Runtime settings update takes effect without recreating anything.
        shared
            .write()
            .unwrap_or_else(|poison| poison.into_inner())
            .password = "pw2".to_string();
        assert_eq!(
            auto.observe("[sudo] password for user: "),
            Some((AutoSudoKind::Password, "pw2".to_string()))
        );
    }

    #[test]
    fn sudo_auth_usefulness_drives_watcher_attach() {
        // No password and no TOTP: the connection cannot answer anything.
        assert!(!SudoAuth::default().useful());
        assert!(terminal_auth_for("").useful(), "TOTP alone is enough");
        assert!(terminal_auth_for("pw").useful());
    }

    /// A watcher never attached for a credential-less session (key-auth
    /// connect, nothing configured yet) must start answering once the user
    /// configures Quick Sudo at runtime — sync re-arms it from the updated
    /// shared auth instead of staying detached for the session's lifetime.
    #[test]
    fn terminal_auto_sudo_arms_after_late_configuration() {
        let shared = Arc::new(RwLock::new(SudoAuth::default()));
        // Pre-configuration: sync sees a useless auth and keeps no watcher,
        // so nothing answers the prompt.
        assert!(!shared.read().unwrap().useful());
        let mut watcher: Option<TerminalAutoSudo> = None;
        assert_eq!(
            watcher
                .as_mut()
                .and_then(|auto| auto.observe("[sudo] password for user: ")),
            None
        );

        // The user saves a sudo password + hint while the terminal is open;
        // sync_auto_sudo re-arms the watcher from the updated shared auth.
        {
            let mut auth = shared.write().unwrap();
            auth.password = "late-pw".to_string();
            auth.password_prompt_hint = "password for".to_string();
        }
        assert!(shared.read().unwrap().useful());
        watcher = Some(TerminalAutoSudo::new(shared.clone()));
        assert_eq!(
            watcher
                .as_mut()
                .and_then(|auto| auto.observe("[sudo] password for user: ")),
            Some((AutoSudoKind::Password, "late-pw".to_string()))
        );
    }

    fn terminal_auth_for(password: &str) -> SudoAuth {
        SudoAuth {
            password: password.to_string(),
            totp_secrets: parse_totp_secrets("654321"),
            ..Default::default()
        }
    }

    /// User setEnv entries win over built-in defaults on duplicate keys and
    /// every variable is requested exactly once (the merged list carries no
    /// duplicates), so the sudo channel cannot see the internal
    /// SUDO_ASKPASS clear clobber a user-configured value.
    #[test]
    fn merge_channel_env_user_entries_win_and_dedup() {
        let user = vec![
            ("LANG".to_string(), "C".to_string()),
            ("SUDO_ASKPASS".to_string(), "/tmp/askpass.sh".to_string()),
        ];
        let merged = merge_channel_env(&[("SUDO_ASKPASS", "")], &user);
        assert_eq!(
            merged,
            vec![
                ChannelEnv {
                    key: "SUDO_ASKPASS".to_string(),
                    value: "/tmp/askpass.sh".to_string(),
                    strict: true,
                },
                ChannelEnv {
                    key: "LANG".to_string(),
                    value: "C".to_string(),
                    strict: true,
                },
            ],
            "user value must replace the default and turn the entry strict"
        );
    }

    /// Without overlap the defaults keep their best-effort policy (default
    /// sshd configs commonly refuse SUDO_ASKPASS) and user entries are
    /// appended strict, in their configured order.
    #[test]
    fn merge_channel_env_keeps_defaults_lenient_and_user_strict() {
        let user = vec![("MY_APP_MODE".to_string(), "debug".to_string())];
        let merged = merge_channel_env(&[("SUDO_ASKPASS", "")], &user);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].key, "SUDO_ASKPASS");
        assert!(!merged[0].strict, "built-in defaults stay best-effort");
        assert_eq!(merged[1].key, "MY_APP_MODE");
        assert_eq!(merged[1].value, "debug");
        assert!(merged[1].strict, "user entries fail loudly when refused");
    }

    /// Empty inputs collapse to an empty request list: connections without
    /// setEnv must not emit any env request at all.
    #[test]
    fn merge_channel_env_empty_inputs_stay_empty() {
        assert!(merge_channel_env(&[], &[]).is_empty());
        let user = vec![("A".to_string(), "1".to_string())];
        assert_eq!(merge_channel_env(&[], &user).len(), 1);
    }

    #[tokio::test]
    async fn wait_cancelled_resolves_on_signal_but_stays_pending_without_one() {
        // 信号路径：send(true) 后立即解除。
        let (tx, mut rx) = tokio::sync::watch::channel(false);
        tx.send(true).expect("send");
        tokio::time::timeout(Duration::from_millis(100), wait_cancelled(&mut rx))
            .await
            .expect("signal resolves the wait");
        // 无信号：保持挂起（超时即证明未误触发）。
        let (tx, mut rx) = tokio::sync::watch::channel(false);
        tokio::time::timeout(Duration::from_millis(20), wait_cancelled(&mut rx))
            .await
            .expect_err("stays pending without a signal");
        drop(tx);
    }

    #[tokio::test]
    async fn wait_cancelled_treats_dropped_sender_as_never() {
        // sender 被丢弃（任务已从注册表移除 / never_cancels 立即弃 sender）
        // = 永不取消：future 必须永久挂起。此前这里错误地断言「立即解除」
        // ——biased select 的取消臂因此抢占工作臂，never_cancels 系 exec
        // （metrics/processes/docker/completion）在真实会话上秒报 cancelled。
        let (tx, mut rx) = tokio::sync::watch::channel(false);
        drop(tx);
        tokio::time::timeout(Duration::from_millis(100), wait_cancelled(&mut rx))
            .await
            .expect_err("dropped sender must park the future, never resolve as cancelled");
    }
}
