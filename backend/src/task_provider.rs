//! Scheduler Task Provider (`io.dbx.ssh.tasks`) — the plugin side of the
//! frozen Scheduler / Task Center contract
//! (`integration/docs/adr/scheduler-task-contract.md` §6).
//!
//! Division of labor: the host Scheduler owns trigger / queue / retry /
//! timeout policy / cancel bookkeeping / run state persistence; this module
//! owns the SSH protocol side — dialing through the existing connection
//! lifecycle, streaming stdout/stderr, honoring cancel with a real remote
//! teardown, resident supervision with a bounded restart policy, and
//! heartbeats.
//!
//! Hard rules enforced here:
//! - Only the five fixed RPCs exist (`task/validate|execute|start|stop|
//!   status`); there is deliberately no `ssh/runScheduledCommand`-style
//!   provider-specific surface.
//! - Credentials never enter task config, params, logs or events: task
//!   config carries a `connectionId`, the command text and env only, and
//!   every emitted line goes through [`Redactor`] with the connection's
//!   secret material before it leaves the process.
//! - Cancel/timeout actually stop the remote process: the channel is
//!   closed (`EOF` + `CLOSE`) so sshd reaps the command instead of leaking
//!   it — same invariant as `exec::exec_plain_cancellable`.
//! - Resident restarts are bounded (`max_restarts` within
//!   `restart_window_seconds`); exceeding the bound degrades the session
//!   instead of crash-looping forever.
//!
//! Run-mode executes are synchronous on purpose: the request future resolves
//! with the final `{success, exitCode, message, artifacts}` payload, and the
//! host's own execution-policy timeout plus `task/stop` remain the external
//! cancel paths.
//!
//! Bound-connection providers: besides SSH connections the provider accepts
//! `io.dbx.ssh.local` targets (`src/local_target.rs`) so scheduled commands
//! can run on the machine running DBX itself. The local-vs-SSH decision is
//! the stored connection's provider marker (the host rehydrates local
//! targets through `connection/connect`, the plugin registers them in
//! `SshRuntime::local_targets`); on a local target the run spawns the
//! connection's shell through `tokio::process::Command` — no TCP, no
//! credential pipeline — with the same streaming, cancel (process-group
//! kill), timeout, env and working-directory semantics as the SSH path.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::exec::exec_plain;
use crate::local_target::LocalTarget;
use dbx_plugin_sdk::PluginEmitter;
use russh::client::Handle;
use russh::ChannelMsg;
use russh_sftp::client::SftpSession;
use serde_json::{json, Value};
use tokio::io::AsyncBufReadExt;
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;
use tokio::sync::watch;

use crate::ssh::{sftp_client_config, SshClient, SshRuntime};

/// Machine-readable error codes prefixed onto RPC error strings. The host
/// maps these onto `TaskError` kinds / reserved `error_code` vocabulary
/// (ADR §5.4/§8.4): `invalid_config` / `connection_missing` /
/// `permission_denied` are non-retryable, `timeout` / `cancelled` map to
/// their run states, everything unprefixed stays a plain transport failure.
pub(crate) const CODE_INVALID_CONFIG: &str = "invalid_config";
pub(crate) const CODE_CONNECTION_MISSING: &str = "connection_missing";
pub(crate) const CODE_TIMEOUT: &str = "timeout";
pub(crate) const CODE_CANCELLED: &str = "cancelled";

const TRIGGERS: [&str; 2] = ["execute", "resident"];

/// Per-stream partial-line flush cap: a silent `tail -F` writing one giant
/// line must still produce visible log events instead of buffering forever.
const PARTIAL_LINE_LIMIT: usize = 8192;
/// Resident heartbeat cadence while the channel is alive: a quiet `tail -F`
/// produces no output chunks, so the ticker is what advances `heartbeatAt`
/// for the host supervisor.
const RESIDENT_HEARTBEAT_SECS: u64 = 20;
/// Config-independent restart ceiling: even a misconfigured task cannot ask
/// the supervisor for an unbounded loop.
const HARD_MAX_RESTARTS: u32 = 50;
/// Backoff floor: an immediate restart storm on a dead endpoint is worse
/// than a slightly slow one.
const MIN_RESTART_BACKOFF_SECS: u64 = 1;
/// Local script uploads (and their SSH temp-file round-trip) are small by
/// nature — a scheduler task bootstrap script, not a data transfer. The cap
/// keeps one fat `script_path` from stalling the channel for minutes; real
/// file movement belongs on the SFTP surface.
const SCRIPT_UPLOAD_LIMIT: usize = 4 * 1024 * 1024;

fn task_error(code: &str, message: impl std::fmt::Display) -> String {
    format!("{code}: {message}")
}

// ---------------------------------------------------------------------------
// Task config
// ---------------------------------------------------------------------------

/// Provider-side snapshot of one task invocation's config. Keys follow the
/// manifest form-field keys (`snake_case`, `binding: "config"`); the host
/// forwards the form values verbatim inside `task.config`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TaskConfig {
    /// Inline command text. Empty when the run uses `script_path` instead —
    /// the two are mutually exclusive and at least one must be set.
    pub command: String,
    /// Local script file (the plugin's own machine) executed instead of
    /// `command`. SSH targets upload it to a remote `mktemp` file first;
    /// local-shell targets execute the file directly. Empty = command mode.
    pub script_path: String,
    pub working_directory: String,
    pub environment: Vec<(String, String)>,
    /// Run-mode only: plugin-side wall-clock deadline. Absent means the host
    /// execution policy owns the timeout (`timeout` is still reported when
    /// the host cancels for its own deadline).
    pub timeout_seconds: Option<u64>,
    /// Request a PTY: output becomes a single merged stream (PTY merges
    /// stderr into stdout by SSH protocol semantics), documented trade-off
    /// for commands that need a TTY.
    pub pty: bool,
    /// Resident-mode only: bounded restart policy (ADR §2.5 execution-side
    /// mirror). Clamped by [`RestartPolicy::parse`] into the hard bounds.
    pub restart: RestartPolicy,
}

/// Bounded restart policy for resident sessions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RestartPolicy {
    pub max_restarts: u32,
    pub backoff_seconds: u64,
    /// Sliding window the restart count applies to; `None` counts over the
    /// sidecar process lifetime.
    pub window_seconds: Option<u64>,
}

impl Default for RestartPolicy {
    fn default() -> Self {
        Self {
            max_restarts: 5,
            backoff_seconds: 10,
            window_seconds: None,
        }
    }
}

impl RestartPolicy {
    fn parse(value: &Value, errors: &mut Vec<String>) -> Self {
        let mut policy = Self::default();
        if let Some(raw) = value.get("max_restarts") {
            match raw.as_u64().map(|n| u32::try_from(n).ok()) {
                Some(Some(n)) if n <= HARD_MAX_RESTARTS => policy.max_restarts = n,
                _ => errors.push(format!(
                    "max_restarts must be an integer between 0 and {HARD_MAX_RESTARTS}"
                )),
            }
        }
        if let Some(raw) = value.get("restart_backoff_seconds") {
            match raw.as_u64() {
                Some(n) if (MIN_RESTART_BACKOFF_SECS..=3600).contains(&n) => {
                    policy.backoff_seconds = n;
                }
                _ => errors.push(format!(
                    "restart_backoff_seconds must be between {MIN_RESTART_BACKOFF_SECS} and 3600"
                )),
            }
        }
        if let Some(raw) = value.get("restart_window_seconds") {
            match raw.as_u64() {
                Some(n) if (1..=86_400).contains(&n) => policy.window_seconds = Some(n),
                _ => errors.push("restart_window_seconds must be between 1 and 86400".to_string()),
            }
        }
        policy
    }

    /// Pure restart-budget decision: `history` holds the instants of past
    /// restarts. A restart is allowed only while the (window-pruned) history
    /// still has budget left; otherwise the caller degrades the session.
    fn restart_allowed(&self, history: &[Instant], now: Instant) -> bool {
        let recent = match self.window_seconds {
            Some(window) => {
                let cutoff = now.checked_sub(Duration::from_secs(window));
                history
                    .iter()
                    .copied()
                    .filter(|instant| cutoff.is_none_or(|cutoff| *instant >= cutoff))
                    .count()
            }
            None => history.len(),
        };
        recent < self.max_restarts as usize
    }
}

/// Parses one `KEY=VALUE` environment entry. Keys must be valid POSIX
/// variable names; values must not carry raw newlines (they would break the
/// `export` script framing).
fn parse_env_entry(entry: &str) -> Result<(String, String), String> {
    let Some((key, value)) = entry.split_once('=') else {
        return Err(format!("environment entry {entry:?} must be KEY=VALUE"));
    };
    let key = key.trim();
    let valid_key = !key.is_empty()
        && key
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !valid_key {
        return Err(format!(
            "environment key {key:?} must match [A-Za-z_][A-Za-z0-9_]*"
        ));
    }
    if value.contains('\n') || value.contains('\r') {
        return Err(format!(
            "environment value for {key:?} must not contain line breaks"
        ));
    }
    Ok((key.to_string(), value.to_string()))
}

/// Collects (not first-fail) validation errors so the host form can show
/// every problem at once; `warnings` carries non-fatal observations.
fn validate_task_config(trigger_id: &str, config: &Value) -> (Vec<String>, Vec<String>) {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    if !TRIGGERS.contains(&trigger_id) {
        errors.push(format!(
            "unknown trigger {trigger_id:?}; expected one of {TRIGGERS:?}"
        ));
    }
    let command = config
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    // `script_path` is the second (mutually exclusive) way to name what runs.
    // Type check first so a mistyped value surfaces as its own error instead
    // of silently counting as "empty".
    if let Some(script_path) = config.get("script_path") {
        if !script_path.is_null() && script_path.as_str().is_none() {
            errors.push("script_path must be a string".to_string());
        }
    }
    let script_path = config
        .get("script_path")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if command.is_empty() && script_path.is_empty() {
        errors.push("either command or script_path is required".to_string());
    } else if !command.is_empty() && !script_path.is_empty() {
        // Deliberately a hard error, not a precedence rule: silently picking
        // one side would run something the author did not review.
        errors.push("command and script_path are mutually exclusive; set exactly one".to_string());
    }
    if let Some(environment) = config.get("environment").and_then(Value::as_str) {
        for line in environment.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if let Err(error) = parse_env_entry(line) {
                errors.push(error);
            }
        }
    } else if config.get("environment").is_some() {
        errors.push("environment must be a multi-line KEY=VALUE string".to_string());
    }
    if let Some(raw) = config.get("timeout_seconds") {
        match raw.as_u64() {
            Some(n) if (1..=86_400).contains(&n) => {}
            _ => errors.push("timeout_seconds must be an integer between 1 and 86400".to_string()),
        }
    }
    if let Some(raw) = config.get("pty") {
        if raw.as_bool().is_none() {
            errors.push("pty must be a boolean".to_string());
        } else if raw.as_bool() == Some(true) {
            warnings.push(
                "with pty enabled stdout and stderr arrive merged on the stdout stream".to_string(),
            );
        }
    }
    // Restart knobs are only meaningful for the resident trigger; unknown
    // keys elsewhere are a typo the form would silently swallow.
    if trigger_id != "resident" {
        for key in [
            "max_restarts",
            "restart_backoff_seconds",
            "restart_window_seconds",
        ] {
            if config.get(key).is_some() {
                warnings.push(format!("{key} only applies to the resident trigger"));
            }
        }
    }
    if trigger_id == "resident" {
        RestartPolicy::parse(config, &mut errors);
    }
    (errors, warnings)
}

impl TaskConfig {
    /// Strict parse for execution paths: any validation error fails the run
    /// up front (non-retryable `invalid_config`).
    fn parse(trigger_id: &str, config: &Value) -> Result<Self, String> {
        let (errors, _warnings) = validate_task_config(trigger_id, config);
        if let Some(error) = errors.first() {
            return Err(task_error(CODE_INVALID_CONFIG, error.clone()));
        }
        let command = config
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let environment = config
            .get("environment")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| {
                let line = line.trim();
                (!line.is_empty())
                    .then(|| parse_env_entry(line).ok())
                    .flatten()
            })
            .collect();
        Ok(Self {
            command,
            script_path: config
                .get("script_path")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string(),
            working_directory: config
                .get("working_directory")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string(),
            environment,
            timeout_seconds: config
                .get("timeout_seconds")
                .and_then(Value::as_u64)
                .filter(|n| (1..=86_400).contains(n)),
            pty: config.get("pty").and_then(Value::as_bool).unwrap_or(false),
            restart: {
                let mut errors = Vec::new();
                RestartPolicy::parse(config, &mut errors)
            },
        })
    }
}

/// POSIX single-quoted shell literal (`'` → `'\''`).
fn shell_single_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// Builds the remote script: exports first, then an optional guarded
/// `cd`, then the user command as the last line so the channel's exit
/// status is the command's own. Multi-line on purpose — `cd X && cmd`
/// would leak later statements out of the directory.
fn build_script(config: &TaskConfig) -> String {
    build_script_with(config, &config.command)
}

/// [`build_script`] with the trailing statement supplied by the caller —
/// the script-file path replaces the inline command with an interpreter
/// invocation while keeping the env/cd framing identical.
fn build_script_with(config: &TaskConfig, final_statement: &str) -> String {
    let mut lines = Vec::new();
    for (key, value) in &config.environment {
        lines.push(format!("export {}={}", key, shell_single_quote(value)));
    }
    if !config.working_directory.is_empty() {
        // 125: distinct from typical command failures so a bad directory is
        // recognizable in exit codes; the following lines never run.
        lines.push(format!(
            "cd {} || exit 125",
            shell_single_quote(&config.working_directory)
        ));
    }
    lines.push(final_statement.to_string());
    lines.join("\n")
}

/// Interpreter invocation for an uploaded script file. `bash` when the
/// server has one (most scripts assume bashisms), `sh` as the POSIX
/// fallback; the temp path is single-quoted verbatim.
fn script_command_line(has_bash: bool, temp_path: &str) -> String {
    let interpreter = if has_bash { "bash" } else { "sh" };
    format!("{interpreter} {}", shell_single_quote(temp_path))
}

// ---------------------------------------------------------------------------
// Local shell targets (io.dbx.ssh.local)
// ---------------------------------------------------------------------------

/// Command-flag spelling for the connection's shell: `cmd.exe` takes `/C`,
/// every POSIX shell (and PowerShell's `-c` alias) takes `-c`. Compares the
/// basename case-insensitively (Windows paths are case-insensitive) so
/// `C:\WINDOWS\system32\cmd.EXE` matches too.
fn local_command_flag(shell: &str) -> &'static str {
    let basename = shell
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(shell)
        .to_ascii_lowercase();
    let basename = basename.strip_suffix(".exe").unwrap_or(&basename);
    if basename == "cmd" {
        "/C"
    } else {
        "-c"
    }
}

/// What a local spawn executes: in command mode the raw command text after
/// the shell flag; in script mode the file path itself as the shell's single
/// argument — `shell <script>` runs a non-executable file without a content
/// round-trip through argv and without chmod. Unlike the SSH path there is
/// no in-script `export`/`cd` framing: environment and working directory
/// apply at the process level (`Command::envs`/`current_dir`), so values
/// never need shell quoting.
fn local_spawn_args(shell: &str, config: &TaskConfig) -> Vec<String> {
    if config.script_path.is_empty() {
        vec![
            local_command_flag(shell).to_string(),
            config.command.clone(),
        ]
    } else {
        vec![config.script_path.clone()]
    }
}

/// Cancellation/timeout teardown for a local child: TERM the whole process
/// group (the spawn created one, so `shell -c` compound commands cannot
/// leave grandchildren behind), give it a short grace window, then escalate
/// to SIGKILL — both the group (direct `killpg` syscall) and the leader
/// unconditionally through `start_kill`. Reaping stays with the caller.
#[cfg(unix)]
async fn terminate_local_process(child: &mut tokio::process::Child) {
    let Some(pid) = child.id() else {
        return; // already exited and reaped by a previous pass
    };
    // Direct killpg syscall, not the external `kill` binary: the binary's
    // argv handling is environment-sensitive (a GitHub runner image change
    // made the group TERM there take down the runner agent mid-job, red CI
    // across main and PRs from 2026-10-12 on), and the fork/exec per
    // teardown is avoidable overhead.
    let group = pid as libc::pid_t;
    // SAFETY: killpg only sends a signal to the process group `group`; a
    // vanished group fails with ESRCH, which we deliberately ignore.
    unsafe {
        libc::killpg(group, libc::SIGTERM);
    }
    let deadline = Instant::now() + Duration::from_millis(1_500);
    while Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // SAFETY: as above.
    unsafe {
        libc::killpg(group, libc::SIGKILL);
    }
    let _ = child.start_kill();
}

/// Windows has no POSIX process groups; `kill_on_drop` plus the direct
/// `TerminateProcess` behind `start_kill` is the best available teardown
/// for the spawned shell itself.
#[cfg(not(unix))]
async fn terminate_local_process(child: &mut tokio::process::Child) {
    let _ = child.start_kill();
}

// ---------------------------------------------------------------------------
// Secret redaction (ADR §10: logs/events never carry credential material)
// ---------------------------------------------------------------------------

/// Accumulates connection secret material and scrubs it from every emitted
/// message. Values shorter than 4 chars are ignored (redacting "a" would
/// mangle normal text while leaking nothing meaningful).
#[derive(Default)]
pub(crate) struct Redactor {
    secrets: Vec<String>,
}

impl Redactor {
    fn add(&mut self, secret: &str) {
        let secret = secret.trim();
        if secret.chars().count() >= 4 && !self.secrets.iter().any(|s| s == secret) {
            self.secrets.push(secret.to_string());
        }
    }

    /// Collects every credential the connect pipeline holds for this
    /// connection, including jump-host secrets (their dial errors never
    /// embed them, but defense in depth is free here).
    pub(crate) fn from_connection(connection: &crate::model::StoredConnection) -> Self {
        let mut redactor = Self::default();
        redactor.add(&connection.password);
        redactor.add(&connection.sudo_password);
        redactor.add(&connection.totp_secret);
        redactor.add(&connection.private_key_passphrase);
        redactor.add(&connection.private_key);
        for jump in &connection.jump_hosts {
            redactor.add(&jump.password);
            redactor.add(&jump.private_key_passphrase);
            redactor.add(&jump.totp_secret);
        }
        redactor
    }

    pub(crate) fn scrub(&self, text: &str) -> String {
        let mut text = text.to_string();
        for secret in &self.secrets {
            if text.contains(secret.as_str()) {
                text = text.replace(secret.as_str(), "[redacted]");
            }
        }
        text
    }
}

// ---------------------------------------------------------------------------
// Log plumbing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LogStream {
    Stdout,
    Stderr,
    System,
}

impl LogStream {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Stdout => "stdout",
            Self::Stderr => "stderr",
            Self::System => "system",
        }
    }

    /// Default level per the contract's `debug|info|warn|error` vocabulary:
    /// remote stderr is `warn` (frequent and benign for `tail -F`-style
    /// commands), not `error`.
    fn default_level(&self) -> &'static str {
        match self {
            Self::Stderr => "warn",
            _ => "info",
        }
    }
}

/// Formats a unix timestamp as RFC3339 UTC (`1970-01-01T00:00:00Z` style).
/// chrono is not a dependency of this crate, and the contract's event shape
/// wants a self-describing timestamp on every log line.
pub(crate) fn rfc3339(timestamp_secs: u64) -> String {
    let days = (timestamp_secs / 86_400) as i64;
    let secs_of_day = timestamp_secs % 86_400;
    // Howard Hinnant's civil_from_days: days since epoch → y/m/d (proleptic
    // Gregorian, valid for the whole u64 second range we can ever see).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        secs_of_day / 3_600,
        (secs_of_day % 3_600) / 60,
        secs_of_day % 60
    )
}

fn rfc3339_now() -> String {
    rfc3339(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    )
}

/// Line-oriented buffering for a channel stream: complete lines are emitted
/// as they complete; a partial line longer than [`PARTIAL_LINE_LIMIT`] is
/// flushed early so progress stays visible.
#[derive(Default)]
struct LineBuffer {
    pending: Vec<u8>,
}

impl LineBuffer {
    fn push(&mut self, data: &[u8], mut emit: impl FnMut(String)) {
        self.pending.extend_from_slice(data);
        while let Some(position) = self.pending.iter().position(|&byte| byte == b'\n') {
            let line: Vec<u8> = self.pending.drain(..position).collect();
            self.pending.remove(0); // the '\n'
            emit(String::from_utf8_lossy(&line).into_owned());
        }
        if self.pending.len() >= PARTIAL_LINE_LIMIT {
            let drained = std::mem::take(&mut self.pending);
            emit(String::from_utf8_lossy(&drained).into_owned());
        }
    }

    fn flush(&mut self, mut emit: impl FnMut(String)) {
        if !self.pending.is_empty() {
            let drained = std::mem::take(&mut self.pending);
            emit(String::from_utf8_lossy(&drained).into_owned());
        }
    }
}

async fn wait_cancelled(cancel: &mut watch::Receiver<bool>) {
    loop {
        if *cancel.borrow_and_update() {
            return;
        }
        // Sender dropped = the run was deregistered (finished); treat as a
        // cancel signal so a supervisor never outlives its registry entry.
        if cancel.changed().await.is_err() {
            return;
        }
    }
}

/// Closes the channel so sshd reaps the remote command. Dropping a russh
/// `Channel` never sends SSH_MSG_CHANNEL_CLOSE — the explicit close is what
/// makes cancel/timeout a real teardown instead of a status flip. 只用于
/// exec 未启动的取消臂与 PTY 会话（sshd 关闭时已对进程组发信号）；非 PTY
/// 已启动脚本的取消/超时走 `exec_cancel::signal_and_close`（W02）。
async fn close_channel(channel: &mut russh::Channel<russh::client::Msg>) {
    let _ = channel.eof().await;
    let _ = channel.close().await;
}

/// How one streamed run ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RunEnd {
    Completed(Option<i32>),
    Cancelled,
    TimedOut,
}

/// Opens a session channel, runs `script`, streams stdout/stderr lines
/// through `on_log`, and honors cancel plus an optional deadline. On cancel
/// or timeout the channel is torn down before returning: 非 PTY 先逐级
/// SSH signal 再 EOF+CLOSE（W02，远端脚本可能比通道活得久），PTY 依赖
/// sshd 关闭时的进程组信号。Runs with `pty` merge stderr into stdout
/// (protocol semantics); `on_tick` fires on the heartbeat cadence and is
/// only passed by resident supervision (its return keeps the loop alive —
/// never cancel).
async fn run_streaming(
    handle: &Handle<SshClient>,
    script: &str,
    pty: bool,
    timeout: Option<Duration>,
    cancel: &mut watch::Receiver<bool>,
    mut on_log: impl FnMut(LogStream, String),
    mut on_tick: Option<&mut (dyn FnMut() + Send)>,
) -> Result<RunEnd, String> {
    let (mut channel, _ledger) = tokio::select! {
        biased;
        _ = wait_cancelled(cancel) => return Ok(RunEnd::Cancelled),
        opened = crate::ssh::channel_ledger::open_session_guarded(handle, "task/stream") =>
            opened.map_err(|error| format!("Failed to open exec channel: {error}"))?,
    };
    if pty {
        // Best-effort: PTY-less servers still run the command.
        let _ = channel
            .request_pty(true, "xterm-256color", 24, 80, 0, 0, &[])
            .await;
    }
    tokio::select! {
        biased;
        _ = wait_cancelled(cancel) => {
            close_channel(&mut channel).await;
            return Ok(RunEnd::Cancelled);
        }
        started = channel.exec(true, script.as_bytes()) =>
            started.map_err(|error| format!("Failed to start command: {error}"))?,
    }
    let deadline = timeout.map(|t| tokio::time::Instant::now() + t);
    let mut heartbeat = tokio::time::interval(Duration::from_secs(RESIDENT_HEARTBEAT_SECS));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut stdout = LineBuffer::default();
    let mut stderr = LineBuffer::default();
    let mut exit_code: Option<i32> = None;
    // Macro (not a closure): each expansion's `on_log` borrows are temporary,
    // so the collect loop below can keep using `on_log` between flushes.
    macro_rules! flush_buffers {
        () => {{
            stdout.flush(&mut |line| on_log(LogStream::Stdout, line));
            stderr.flush(&mut |line| on_log(LogStream::Stderr, line));
        }};
    }
    loop {
        let message = tokio::select! {
            biased;
            _ = wait_cancelled(cancel) => {
                flush_buffers!();
                // W02：非 PTY 任务脚本（跟随/长驻）在通道关闭后仍会运行，
                // 先逐级 SSH signal 再关闭；PTY 会话 sshd 关闭时已对进程
                // 组发信号，无需重复。
                if crate::ssh::exec_cancel::needs_signal_reap(pty, true) {
                    crate::ssh::exec_cancel::signal_and_close(&mut channel).await;
                } else {
                    close_channel(&mut channel).await;
                }
                return Ok(RunEnd::Cancelled);
            }
            _ = heartbeat.tick() => {
                if let Some(on_tick) = on_tick.as_deref_mut() {
                    on_tick();
                }
                continue;
            }
            waited = async {
                match deadline {
                    Some(deadline) => tokio::time::timeout_at(deadline, channel.wait())
                        .await
                        .map_err(|_| ()),
                    None => Ok(channel.wait().await),
                }
            } => match waited {
                Ok(message) => message,
                Err(()) => {
                    flush_buffers!();
                    // W02：超时同样是主动收尾，signal 语义同取消臂。
                    if crate::ssh::exec_cancel::needs_signal_reap(pty, true) {
                        crate::ssh::exec_cancel::signal_and_close(&mut channel).await;
                    } else {
                        close_channel(&mut channel).await;
                    }
                    return Ok(RunEnd::TimedOut);
                }
            },
        };
        match message {
            Some(ChannelMsg::Data { ref data }) => {
                stdout.push(data, |line| on_log(LogStream::Stdout, line));
            }
            Some(ChannelMsg::ExtendedData { ref data, .. }) => {
                stderr.push(data, |line| on_log(LogStream::Stderr, line));
            }
            Some(ChannelMsg::ExitStatus { exit_status }) => {
                exit_code = Some(i32::try_from(exit_status).unwrap_or(-1));
            }
            Some(_) => {}
            None => break,
        }
    }
    flush_buffers!();
    Ok(RunEnd::Completed(exit_code))
}

/// Local-shell counterpart of [`run_streaming`]: spawns `shell args` on the
/// machine running DBX (no PTY — the `pty` field is SSH-protocol specific
/// and ignored here), pipes stdout/stderr through the same line buffering
/// into `on_log`, and honors cancel plus an optional deadline. Cancel and
/// timeout kill the whole process group, not just the shell leader. The
/// heartbeat tick mirrors the SSH path so resident supervision keeps
/// advancing `heartbeatAt` while a quiet process holds the pipes open.
#[allow(clippy::too_many_arguments)]
async fn run_local_streaming(
    shell: &str,
    args: &[String],
    working_directory: &str,
    environment: &[(String, String)],
    timeout: Option<Duration>,
    cancel: &mut watch::Receiver<bool>,
    mut on_log: impl FnMut(LogStream, String),
    mut on_tick: Option<&mut (dyn FnMut() + Send)>,
) -> Result<RunEnd, String> {
    let mut command = tokio::process::Command::new(shell);
    command
        .args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        // Backstop: a dropped (abandoned) future must not leak the process.
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    if !working_directory.is_empty() {
        // A missing directory surfaces as the spawn error below with the OS
        // message — the local analogue of the SSH path's `exit 125`.
        command.current_dir(working_directory);
    }
    for (key, value) in environment {
        command.env(key, value);
    }
    if *cancel.borrow_and_update() {
        return Ok(RunEnd::Cancelled);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("Failed to spawn local shell {shell:?}: {error}"))?;
    // Pipe readers feed one channel; the single select loop below keeps
    // emission ordered and closure-owned (no shared mutable logger). Each
    // pump owns its reader task; both sides share the log channel.
    let (sender, mut receiver) = mpsc::unbounded_channel::<(LogStream, Vec<u8>)>();
    fn pump_stream<R>(
        pipe: Option<R>,
        stream: LogStream,
        sender: &mpsc::UnboundedSender<(LogStream, Vec<u8>)>,
    ) where
        R: tokio::io::AsyncRead + Unpin + Send + 'static,
    {
        let Some(pipe) = pipe else {
            return;
        };
        let sender = sender.clone();
        let mut reader = tokio::io::BufReader::new(pipe);
        tokio::spawn(async move {
            let mut buffer = Vec::with_capacity(512);
            loop {
                buffer.clear();
                match reader.read_until(b'\n', &mut buffer).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if sender.send((stream, buffer.clone())).is_err() {
                            break;
                        }
                    }
                }
            }
        });
    }
    pump_stream(child.stdout.take(), LogStream::Stdout, &sender);
    pump_stream(child.stderr.take(), LogStream::Stderr, &sender);
    drop(sender);
    let deadline = timeout.map(|t| tokio::time::Instant::now() + t);
    let mut heartbeat = tokio::time::interval(Duration::from_secs(RESIDENT_HEARTBEAT_SECS));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut stdout = LineBuffer::default();
    let mut stderr = LineBuffer::default();
    loop {
        let chunk = tokio::select! {
            biased;
            _ = wait_cancelled(cancel) => {
                terminate_local_process(&mut child).await;
                stdout.flush(&mut |line| on_log(LogStream::Stdout, line));
                stderr.flush(&mut |line| on_log(LogStream::Stderr, line));
                return Ok(RunEnd::Cancelled);
            }
            _ = heartbeat.tick() => {
                if let Some(on_tick) = on_tick.as_deref_mut() {
                    on_tick();
                }
                continue;
            }
            waited = async {
                match deadline {
                    Some(deadline) => tokio::time::timeout_at(deadline, receiver.recv())
                        .await
                        .map_err(|_| ()),
                    None => Ok(receiver.recv().await),
                }
            } => match waited {
                Ok(chunk) => chunk,
                Err(()) => {
                    terminate_local_process(&mut child).await;
                    stdout.flush(&mut |line| on_log(LogStream::Stdout, line));
                    stderr.flush(&mut |line| on_log(LogStream::Stderr, line));
                    return Ok(RunEnd::TimedOut);
                }
            },
        };
        let Some((stream, bytes)) = chunk else {
            // Both pipe readers finished: the child closed its streams.
            break;
        };
        match stream {
            LogStream::Stdout => stdout.push(&bytes, |line| on_log(LogStream::Stdout, line)),
            _ => stderr.push(&bytes, |line| on_log(LogStream::Stderr, line)),
        }
    }
    stdout.flush(&mut |line| on_log(LogStream::Stdout, line));
    stderr.flush(&mut |line| on_log(LogStream::Stderr, line));
    let status = tokio::select! {
        biased;
        _ = wait_cancelled(cancel) => {
            terminate_local_process(&mut child).await;
            child.wait().await
        }
        waited = child.wait() => waited,
    };
    let exit_code = status
        .ok()
        .and_then(|status| status.code())
        // Terminated by a signal (or a platform without exit codes): report
        // the SSH-path sentinel for "no exit status".
        .unwrap_or(-1);
    Ok(RunEnd::Completed(Some(exit_code)))
}

// ---------------------------------------------------------------------------
// SSH script-file runs (script_path → remote mktemp round-trip)
// ---------------------------------------------------------------------------

/// Reads the task's local script file. The plugin and the file share one
/// trust domain (the file was picked on this machine), so content is read
/// verbatim; size is capped at [`SCRIPT_UPLOAD_LIMIT`].
fn read_script_file(script_path: &str) -> Result<Vec<u8>, String> {
    let metadata = std::fs::metadata(script_path)
        .map_err(|error| format!("script_path {script_path:?} is not readable: {error}"))?;
    if !metadata.is_file() {
        return Err(format!("script_path {script_path:?} is not a regular file"));
    }
    if metadata.len() as usize > SCRIPT_UPLOAD_LIMIT {
        return Err(format!(
            "script_path {script_path:?} exceeds the {} MiB script limit",
            SCRIPT_UPLOAD_LIMIT / (1024 * 1024)
        ));
    }
    std::fs::read(script_path)
        .map_err(|error| format!("Failed to read script_path {script_path:?}: {error}"))
}

/// Uploads script bytes to a fresh remote `mktemp` file (mode 0600 by
/// mktemp semantics) over an SFTP session opened on the task transport's
/// own handle — no workbench session is involved. Returns the temp path.
async fn ssh_upload_script(handle: &Handle<SshClient>, bytes: &[u8]) -> Result<String, String> {
    let temp_path = exec_plain(handle, "mktemp", Duration::from_secs(30), &[])
        .await
        .map_err(|error| format!("Failed to create remote temp file: {error}"))
        .and_then(|outcome| {
            if outcome.exit_code == 0 {
                let path = outcome.output.trim().to_string();
                if path.is_empty() {
                    Err("Remote mktemp returned an empty path".to_string())
                } else {
                    Ok(path)
                }
            } else {
                Err(format!(
                    "Remote mktemp failed with exit code {}",
                    outcome.exit_code
                ))
            }
        })?;
    let (channel, _ledger) = crate::ssh::channel_ledger::open_session_guarded(handle, "task/sftp")
        .await
        .map_err(|error| format!("Failed to open SFTP channel: {error}"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|error| format!("Failed to start SFTP: {error}"))?;
    let sftp = SftpSession::new_with_config(channel.into_stream(), sftp_client_config(false))
        .await
        .map_err(|error| format!("Failed to initialize SFTP: {error}"))?;
    let upload = async {
        let mut file = sftp
            .create(&temp_path)
            .await
            .map_err(|error| format!("SFTP script upload failed: {error}"))?;
        file.write_all(bytes)
            .await
            .map_err(|error| format!("SFTP script upload failed: {error}"))?;
        file.flush()
            .await
            .map_err(|error| format!("SFTP script upload failed: {error}"))?;
        Ok::<(), String>(())
    }
    .await;
    let _ = sftp.close().await;
    upload?;
    Ok(temp_path)
}

/// Removes an uploaded script temp file. Best-effort by design: it runs on
/// every path after the script run (completed, cancelled, timed out, or
/// failed), and a failed cleanup must never mask the run's real outcome.
async fn ssh_remove_script_file(handle: &Handle<SshClient>, temp_path: &str) {
    let command = format!("rm -f {}", shell_single_quote(temp_path));
    let _ = exec_plain(handle, &command, Duration::from_secs(15), &[]).await;
}

/// Whether the remote server has `bash` — the uploaded script runs under
/// bash when available, `sh` otherwise (Alpine-style images).
async fn ssh_has_bash(handle: &Handle<SshClient>) -> bool {
    matches!(
        exec_plain(handle, "command -v bash", Duration::from_secs(15), &[]).await,
        Ok(outcome) if outcome.exit_code == 0 && !outcome.output.trim().is_empty()
    )
}

// ---------------------------------------------------------------------------
// Request shape (ADR §6.2)
// ---------------------------------------------------------------------------

/// Parsed `task` envelope shared by execute/start.
#[derive(Debug, Clone)]
pub(crate) struct TaskRequest {
    pub task_id: String,
    pub run_id: String,
    pub trigger_id: String,
    pub connection_id: String,
    pub config: Value,
}

impl TaskRequest {
    fn parse(params: &Value) -> Result<Self, String> {
        let task = params
            .get("task")
            .ok_or_else(|| task_error(CODE_INVALID_CONFIG, "Missing task envelope"))?;
        let run_id = task
            .get("runId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .or_else(|| {
                params
                    .get("run")
                    .and_then(|run| run.get("runId"))
                    .and_then(Value::as_str)
            })
            .map(str::to_string)
            .unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
        let connection_id = task
            .get("connectionId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| task_error(CODE_INVALID_CONFIG, "Missing task.connectionId"))?
            .to_string();
        Ok(Self {
            task_id: task
                .get("taskId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            run_id,
            trigger_id: task
                .get("triggerId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            connection_id,
            config: task.get("config").cloned().unwrap_or_else(|| json!({})),
        })
    }
}

// ---------------------------------------------------------------------------
// TaskProvider
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResidentState {
    Starting,
    Running,
    Stopping,
    Stopped,
    Crashed,
    Degraded,
}

impl ResidentState {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Stopping => "stopping",
            Self::Stopped => "stopped",
            Self::Crashed => "crashed",
            Self::Degraded => "degraded",
        }
    }
}

/// Registry entry for one resident session, keyed by `session_id` (the map
/// key is the session id, so it is not duplicated into the struct).
struct ResidentEntry {
    task_id: String,
    state: ResidentState,
    heartbeat_at: Option<SystemTime>,
    restart_count: u32,
    cancel: watch::Sender<bool>,
}

/// Provider state: one instance per sidecar process, shared by the fixed
/// `task/*` RPC arms. Nothing here persists — the host owns persistence and
/// reconciles resident sessions through `task/status` after a sidecar
/// restart (unknown session ids report `stopped`).
pub(crate) struct TaskProvider {
    /// run-mode cancel signals keyed by runId (`task/stop` target).
    runs: Mutex<HashMap<String, watch::Sender<bool>>>,
    /// Per-run monotonic log sequence (contract: starts at 1).
    seqs: Mutex<HashMap<String, u64>>,
    /// Resident sessions keyed by sessionId.
    residents: Mutex<HashMap<String, ResidentEntry>>,
}

impl TaskProvider {
    pub(crate) fn new() -> Self {
        Self {
            runs: Mutex::new(HashMap::new()),
            seqs: Mutex::new(HashMap::new()),
            residents: Mutex::new(HashMap::new()),
        }
    }

    fn next_seq(&self, run_id: &str) -> u64 {
        let mut seqs = self
            .seqs
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let next = seqs.entry(run_id.to_string()).or_insert(0);
        *next += 1;
        *next
    }

    fn drop_seq(&self, run_id: &str) {
        self.seqs
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(run_id);
    }

    fn register_run(&self, run_id: &str) -> watch::Receiver<bool> {
        let (sender, receiver) = watch::channel(false);
        self.runs
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .insert(run_id.to_string(), sender);
        receiver
    }

    fn finish_run(&self, run_id: &str) {
        self.runs
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(run_id);
        self.drop_seq(run_id);
    }

    fn cancel_run(&self, run_id: &str) -> bool {
        self.runs
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .get(run_id)
            .map(|sender| sender.send(true).is_ok())
            .unwrap_or(false)
    }

    fn residents_lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, ResidentEntry>> {
        self.residents
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn emit_state(&self, emitter: &PluginEmitter, request: &TaskRequest, state: &str) {
        let _ = emitter.event(
            "task/state",
            json!({
                "event": "task/state",
                "taskId": request.task_id,
                "runId": request.run_id,
                "state": state,
            }),
        );
    }

    fn emit_progress(&self, emitter: &PluginEmitter, request: &TaskRequest, percent: f64) {
        let _ = emitter.event(
            "task/progress",
            json!({
                "event": "task/progress",
                "taskId": request.task_id,
                "runId": request.run_id,
                "percent": percent,
            }),
        );
    }

    fn emit_resident_state(
        &self,
        emitter: &PluginEmitter,
        task_id: &str,
        run_id: &str,
        session_id: &str,
        state: ResidentState,
    ) {
        let _ = emitter.event(
            "task/state",
            json!({
                "event": "task/state",
                "taskId": task_id,
                "runId": run_id,
                "sessionId": session_id,
                "state": state.as_str(),
            }),
        );
    }

    #[allow(clippy::too_many_arguments)] // flat event fields mirror the frozen payload shape
    fn emit_log(
        &self,
        emitter: &PluginEmitter,
        task_id: &str,
        run_id: &str,
        seq: u64,
        stream: LogStream,
        level: &str,
        message: &str,
    ) {
        let _ = emitter.event(
            "task/log",
            json!({
                "event": "task/log",
                "taskId": task_id,
                "runId": run_id,
                "seq": seq,
                "stream": stream.as_str(),
                "level": level,
                "message": message,
                "timestamp": rfc3339_now(),
            }),
        );
    }

    // -- task/validate ------------------------------------------------------

    /// `task/validate`: pure config/trigger inspection — no dial, no secret
    /// access (ADR §5.2: validation must not touch secret plaintext).
    pub(crate) fn validate_request(params: &Value) -> Result<Value, String> {
        let task = params
            .get("task")
            .ok_or_else(|| task_error(CODE_INVALID_CONFIG, "Missing task envelope"))?;
        let trigger_id = task
            .get("triggerId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let config = task.get("config").cloned().unwrap_or_else(|| json!({}));
        let (mut errors, warnings) = validate_task_config(trigger_id, &config);
        if task
            .get("connectionId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .is_empty()
        {
            // A missing connection makes the task unrunnable but the
            // definition itself may still be edited — a warning keeps the
            // form usable (health model: connection missing = warning).
            errors.push("connectionId is required".to_string());
        }
        Ok(json!({
            "valid": errors.is_empty(),
            "errors": errors,
            "warnings": warnings,
        }))
    }

    // -- task/execute -------------------------------------------------------

    /// `task/execute`: run the command once and resolve with the final
    /// result. Timeout/cancel return typed RPC errors after the remote
    /// process has actually been torn down.
    /// Redaction source for a connection: `Some` when the stored (hydrated)
    /// connection exists; `None` when only a live session does (secrets were
    /// never pushed this process run). Errors with the contract's
    /// `connection_missing` code when neither exists.
    async fn resolve_redactor(ssh: &SshRuntime, connection_id: &str) -> Result<Redactor, String> {
        match ssh.stored_connection(connection_id).await {
            Ok(connection) => Ok(Redactor::from_connection(&connection)),
            Err(error) => {
                if ssh.has_live_session(connection_id).await {
                    Ok(Redactor::default())
                } else {
                    Err(task_error(CODE_CONNECTION_MISSING, error))
                }
            }
        }
    }

    pub(crate) async fn execute(
        &self,
        ssh: &SshRuntime,
        params: &Value,
        emitter: PluginEmitter,
    ) -> Result<Value, String> {
        let request = TaskRequest::parse(params)?;
        if request.trigger_id != "execute" {
            return Err(task_error(
                CODE_INVALID_CONFIG,
                format!("trigger {:?} does not support execute", request.trigger_id),
            ));
        }
        let config = TaskConfig::parse(&request.trigger_id, &request.config)?;
        // Resolve the bound connection's provider marker first: a local
        // shell target skips the SSH credential pipeline entirely (there is
        // no secret material to redact on one). Everything else keeps the
        // fail-fast `connection_missing` behavior — a scheduled run against
        // a dropped connection must not masquerade as a transport failure
        // (ADR §5.4: connection_missing is non-retryable).
        let local_target = ssh.local_target(&request.connection_id).await;
        let redactor = if local_target.is_some() {
            Redactor::default()
        } else {
            match Self::resolve_redactor(ssh, &request.connection_id).await {
                Ok(redactor) => redactor,
                Err(error) => return Err(error),
            }
        };
        let mut cancel = self.register_run(&request.run_id);
        self.emit_state(&emitter, &request, "running");
        self.emit_progress(&emitter, &request, 0.0);
        self.emit_log(
            &emitter,
            &request.task_id,
            &request.run_id,
            self.next_seq(&request.run_id),
            LogStream::System,
            "info",
            &redactor.scrub(&format!("Starting command on {}", request.connection_id)),
        );
        let outcome = if let Some(target) = local_target {
            self.run_local(&target, &request, &config, &mut cancel, &emitter)
                .await
        } else {
            self.run_command(ssh, &request, &config, &redactor, &mut cancel, &emitter)
                .await
        };
        self.finish_run(&request.run_id);
        match outcome {
            Ok(RunEnd::Completed(Some(0))) => {
                self.emit_state(&emitter, &request, "success");
                self.emit_progress(&emitter, &request, 100.0);
                Ok(json!({
                    "success": true,
                    "exitCode": 0,
                    "message": "Command completed",
                    "artifacts": [],
                }))
            }
            Ok(RunEnd::Completed(exit_code)) => {
                self.emit_state(&emitter, &request, "failed");
                let exit_code = exit_code.unwrap_or(-1);
                self.emit_log(
                    &emitter,
                    &request.task_id,
                    &request.run_id,
                    self.next_seq(&request.run_id),
                    LogStream::System,
                    "error",
                    &format!("Command exited with code {exit_code}"),
                );
                Ok(json!({
                    "success": false,
                    "exitCode": exit_code,
                    "message": format!("Command exited with code {exit_code}"),
                    "artifacts": [],
                }))
            }
            Ok(RunEnd::TimedOut) => {
                self.emit_state(&emitter, &request, "timeout");
                Err(task_error(
                    CODE_TIMEOUT,
                    format!(
                        "command exceeded its {}s limit and was stopped",
                        config.timeout_seconds.unwrap_or_default()
                    ),
                ))
            }
            Ok(RunEnd::Cancelled) => {
                self.emit_state(&emitter, &request, "cancelled");
                Err(task_error(CODE_CANCELLED, "command was cancelled"))
            }
            Err(error) => {
                self.emit_state(&emitter, &request, "failed");
                Err(redactor.scrub(&error))
            }
        }
    }

    async fn run_command(
        &self,
        ssh: &SshRuntime,
        request: &TaskRequest,
        config: &TaskConfig,
        redactor: &Redactor,
        cancel: &mut watch::Receiver<bool>,
        emitter: &PluginEmitter,
    ) -> Result<RunEnd, String> {
        // Script mode reads the local file before dialing: a bad
        // `script_path` must fail the run without burning a transport dial.
        let script_bytes = if config.script_path.is_empty() {
            None
        } else {
            Some(read_script_file(&config.script_path)?)
        };
        let transport = ssh
            .task_transport(
                &request.connection_id,
                &format!("task-{}", request.run_id),
                Some(emitter.clone()),
            )
            .await
            .map_err(|error| redactor.scrub(&error))?;
        // Script runs upload the file once and execute it through the
        // existing framing (env exports, guarded cd, interpreter call as the
        // trailing statement so the exit status is the script's own). The
        // temp file is removed on every path below — including cancel,
        // timeout and exec errors — so a crashed run never litters /tmp.
        let (script, uploaded_temp) = match script_bytes {
            None => (build_script(config), None),
            Some(bytes) => {
                let temp_path = ssh_upload_script(transport.handle(), &bytes)
                    .await
                    .map_err(|error| redactor.scrub(&error))?;
                let has_bash = ssh_has_bash(transport.handle()).await;
                let line = script_command_line(has_bash, &temp_path);
                (build_script_with(config, &line), Some(temp_path))
            }
        };
        let outcome = run_streaming(
            transport.handle(),
            &script,
            config.pty,
            config.timeout_seconds.map(Duration::from_secs),
            cancel,
            |stream, message| {
                let message = redactor.scrub(&message);
                self.emit_log(
                    emitter,
                    &request.task_id,
                    &request.run_id,
                    self.next_seq(&request.run_id),
                    stream,
                    stream.default_level(),
                    &message,
                );
            },
            None,
        )
        .await;
        if let Some(temp_path) = uploaded_temp {
            ssh_remove_script_file(transport.handle(), &temp_path).await;
        }
        transport.release().await;
        outcome
    }

    /// Local-shell run (`io.dbx.ssh.local` target): spawn the connection's
    /// shell on this machine with process-level env/cwd and the same
    /// streaming/cancel/timeout contract as the SSH path. Script mode
    /// verifies the file here (before spawn) so a stale path fails the run
    /// with a precise message instead of a shell usage error.
    async fn run_local(
        &self,
        target: &LocalTarget,
        request: &TaskRequest,
        config: &TaskConfig,
        cancel: &mut watch::Receiver<bool>,
        emitter: &PluginEmitter,
    ) -> Result<RunEnd, String> {
        if !config.script_path.is_empty() {
            let path = std::path::Path::new(&config.script_path);
            if !path.is_file() {
                return Err(format!(
                    "script_path {:?} does not exist or is not a file",
                    config.script_path
                ));
            }
        }
        let shell = target.shell_or(&crate::local_terminal::resolve_default_shell(
            &crate::plugin_data_dir(),
        ));
        let args = local_spawn_args(&shell, config);
        run_local_streaming(
            &shell,
            &args,
            &config.working_directory,
            &config.environment,
            config.timeout_seconds.map(Duration::from_secs),
            cancel,
            |stream, message| {
                self.emit_log(
                    emitter,
                    &request.task_id,
                    &request.run_id,
                    self.next_seq(&request.run_id),
                    stream,
                    stream.default_level(),
                    &message,
                );
            },
            None,
        )
        .await
    }

    // -- task/start (resident) ----------------------------------------------

    /// `task/start`: spawn a supervised resident session. Per the contract's
    /// concurrency default (Replace) an existing session for the same task
    /// is stopped first; each TaskDefinition has at most one live session.
    pub(crate) async fn start_resident(
        self: &Arc<Self>,
        ssh: Arc<SshRuntime>,
        params: Value,
        emitter: PluginEmitter,
    ) -> Result<Value, String> {
        let request = TaskRequest::parse(&params)?;
        if request.trigger_id != "resident" {
            return Err(task_error(
                CODE_INVALID_CONFIG,
                format!(
                    "trigger {:?} does not support resident start",
                    request.trigger_id
                ),
            ));
        }
        let config = TaskConfig::parse(&request.trigger_id, &request.config)?;
        // Fail fast before a supervisor is spawned: a missing connection
        // would otherwise burn its restart budget crashing on dial errors.
        // Local shell targets have no credential pipeline to verify —
        // presence in the local-target registry was the connectionMissing
        // check (an unknown id means the host never connected it).
        if ssh.local_target(&request.connection_id).await.is_none() {
            Self::resolve_redactor(&ssh, &request.connection_id).await?;
        }
        // Replace: signal every live session of this task; their supervisor
        // loops observe the cancel and land on `stopped` on their own.
        {
            let mut residents = self.residents_lock();
            for entry in residents.values_mut() {
                if entry.task_id == request.task_id
                    && !matches!(
                        entry.state,
                        ResidentState::Stopped | ResidentState::Degraded
                    )
                {
                    entry.state = ResidentState::Stopping;
                    let _ = entry.cancel.send(true);
                }
            }
        }
        let session_id = format!("resident-{}", uuid::Uuid::new_v4().simple());
        let (cancel, cancel_rx) = watch::channel(false);
        self.residents_lock().insert(
            session_id.clone(),
            ResidentEntry {
                task_id: request.task_id.clone(),
                state: ResidentState::Starting,
                heartbeat_at: Some(SystemTime::now()),
                restart_count: 0,
                cancel,
            },
        );
        self.emit_resident_state(
            &emitter,
            &request.task_id,
            &request.run_id,
            &session_id,
            ResidentState::Starting,
        );
        let provider = Arc::clone(self);
        let supervise_session = session_id.clone();
        tokio::spawn(async move {
            provider
                .resident_supervise(ssh, request, config, supervise_session, cancel_rx, emitter)
                .await;
        });
        Ok(json!({ "sessionId": session_id, "state": "starting" }))
    }

    /// Resident supervision loop: dial → run → on crash obey the bounded
    /// restart policy → degrade when the budget is exhausted. Cancel lands
    /// at every await point and always ends in a real channel teardown.
    async fn resident_supervise(
        self: Arc<Self>,
        ssh: Arc<SshRuntime>,
        request: TaskRequest,
        config: TaskConfig,
        session_id: String,
        mut cancel: watch::Receiver<bool>,
        emitter: PluginEmitter,
    ) {
        // start_resident already verified presence; an empty redactor only
        // means the secrets were never pushed this process run (or the
        // target is a local shell with no credentials at all).
        let redactor = Self::resolve_redactor(&ssh, &request.connection_id)
            .await
            .unwrap_or_default();
        // A local target spawns on this machine; SSH targets keep dialing a
        // transport per restart attempt. The decision re-reads the registry
        // each iteration so a mid-life disconnect+reconnect (possibly as a
        // different provider binding) is honored like any other dial.
        let local_target = ssh.local_target(&request.connection_id).await;
        let script = build_script(&config);
        let mut restarts: Vec<Instant> = Vec::new();
        loop {
            let session_for_tick = session_id.clone();
            let provider_for_tick = Arc::clone(&self);
            let mut on_log = |stream: LogStream, message: String| {
                let message = redactor.scrub(&message);
                provider_for_tick.emit_log(
                    &emitter,
                    &request.task_id,
                    &request.run_id,
                    provider_for_tick.next_seq(&request.run_id),
                    stream,
                    stream.default_level(),
                    &message,
                );
            };
            let mut on_tick = || {
                provider_for_tick.resident_heartbeat(&session_for_tick);
            };
            let outcome = if let Some(target) = local_target.as_ref() {
                // Local shell target: nothing to dial — running starts at the
                // spawn, so the state flip happens right before it.
                self.resident_set_state(&session_id, ResidentState::Running);
                self.emit_resident_state(
                    &emitter,
                    &request.task_id,
                    &request.run_id,
                    &session_id,
                    ResidentState::Running,
                );
                let shell = target.shell_or(&crate::local_terminal::resolve_default_shell(
                    &crate::plugin_data_dir(),
                ));
                let args = local_spawn_args(&shell, &config);
                run_local_streaming(
                    &shell,
                    &args,
                    &config.working_directory,
                    &config.environment,
                    // Contract: timeout_seconds governs run executions and
                    // the resident start phase only — the resident loop
                    // itself is supervised by the restart policy, not a
                    // wall clock.
                    None,
                    &mut cancel,
                    &mut on_log,
                    Some(&mut on_tick),
                )
                .await
            } else {
                // Dial (live session handle or dedicated headless transport).
                let transport = match ssh
                    .task_transport(
                        &request.connection_id,
                        &format!("task-{}", request.run_id),
                        Some(emitter.clone()),
                    )
                    .await
                {
                    Ok(transport) => transport,
                    Err(error) => {
                        let degraded = self
                            .resident_crash_step(
                                &request,
                                &config,
                                &session_id,
                                &emitter,
                                &mut restarts,
                                &mut cancel,
                                &redactor.scrub(&format!("connect failed: {error}")),
                            )
                            .await;
                        if degraded {
                            return;
                        }
                        continue;
                    }
                };
                self.resident_set_state(&session_id, ResidentState::Running);
                self.emit_resident_state(
                    &emitter,
                    &request.task_id,
                    &request.run_id,
                    &session_id,
                    ResidentState::Running,
                );
                let outcome = run_streaming(
                    transport.handle(),
                    &script,
                    config.pty,
                    // Contract: timeout_seconds governs run executions and the
                    // resident start phase only — the resident loop itself is
                    // supervised by the restart policy, not a wall clock.
                    None,
                    &mut cancel,
                    &mut on_log,
                    Some(&mut on_tick),
                )
                .await;
                transport.release().await;
                outcome
            };
            match outcome {
                Ok(RunEnd::Cancelled) => {
                    self.resident_set_state(&session_id, ResidentState::Stopped);
                    self.emit_resident_state(
                        &emitter,
                        &request.task_id,
                        &request.run_id,
                        &session_id,
                        ResidentState::Stopped,
                    );
                    self.emit_log(
                        &emitter,
                        &request.task_id,
                        &request.run_id,
                        self.next_seq(&request.run_id),
                        LogStream::System,
                        "info",
                        "Resident command stopped",
                    );
                    return;
                }
                Ok(RunEnd::TimedOut) => {
                    // Unreachable for residents (no wall-clock deadline), kept
                    // total so the match stays exhaustive.
                    let degraded = self
                        .resident_crash_step(
                            &request,
                            &config,
                            &session_id,
                            &emitter,
                            &mut restarts,
                            &mut cancel,
                            "Resident start phase exceeded its deadline",
                        )
                        .await;
                    if degraded {
                        return;
                    }
                }
                Ok(RunEnd::Completed(Some(0))) => {
                    // A clean exit is a completed session, not a crash: a
                    // resident command that finishes successfully settles the
                    // session as `stopped`, so the host's probe marks the run
                    // successful instead of burning the restart budget on
                    // short commands.
                    self.resident_set_state(&session_id, ResidentState::Stopped);
                    self.emit_resident_state(
                        &emitter,
                        &request.task_id,
                        &request.run_id,
                        &session_id,
                        ResidentState::Stopped,
                    );
                    self.emit_log(
                        &emitter,
                        &request.task_id,
                        &request.run_id,
                        self.next_seq(&request.run_id),
                        LogStream::System,
                        "info",
                        "Resident command completed",
                    );
                    return;
                }
                Ok(RunEnd::Completed(exit_code)) => {
                    let detail = match exit_code {
                        Some(code) => format!("exited with code {code}"),
                        None => "channel closed without an exit status".to_string(),
                    };
                    let degraded = self
                        .resident_crash_step(
                            &request,
                            &config,
                            &session_id,
                            &emitter,
                            &mut restarts,
                            &mut cancel,
                            &format!("Resident command {detail}"),
                        )
                        .await;
                    if degraded {
                        return;
                    }
                }
                Err(error) => {
                    let degraded = self
                        .resident_crash_step(
                            &request,
                            &config,
                            &session_id,
                            &emitter,
                            &mut restarts,
                            &mut cancel,
                            &redactor.scrub(&error),
                        )
                        .await;
                    if degraded {
                        return;
                    }
                }
            }
        }
    }

    /// One crash iteration: record it, then restart (bounded) or degrade.
    /// Returns `true` when the session is finished (degraded or — on cancel
    /// during backoff — stopped).
    #[allow(clippy::too_many_arguments)]
    async fn resident_crash_step(
        &self,
        request: &TaskRequest,
        config: &TaskConfig,
        session_id: &str,
        emitter: &PluginEmitter,
        restarts: &mut Vec<Instant>,
        cancel: &mut watch::Receiver<bool>,
        detail: &str,
    ) -> bool {
        let now = Instant::now();
        restarts.push(now);
        self.resident_set_state(session_id, ResidentState::Crashed);
        self.emit_resident_state(
            emitter,
            &request.task_id,
            &request.run_id,
            session_id,
            ResidentState::Crashed,
        );
        let policy = &config.restart;
        if !policy.restart_allowed(restarts, now) {
            // Surface the exhausted budget through restartCount too: the
            // denied restart still happened as a crash the supervisor
            // handled, and the reconcile view should show it.
            {
                let mut residents = self.residents_lock();
                if let Some(entry) = residents.get_mut(session_id) {
                    entry.restart_count = restarts.len() as u32;
                }
            }
            self.resident_set_state(session_id, ResidentState::Degraded);
            self.emit_resident_state(
                emitter,
                &request.task_id,
                &request.run_id,
                session_id,
                ResidentState::Degraded,
            );
            self.emit_log(
                emitter,
                &request.task_id,
                &request.run_id,
                self.next_seq(&request.run_id),
                LogStream::System,
                "error",
                &format!(
                    "{detail}; restart budget exhausted ({} restarts within {}), session degraded",
                    restarts.len(),
                    policy
                        .window_seconds
                        .map(|window| format!("{window}s window"))
                        .unwrap_or_else(|| "the process lifetime".to_string()),
                ),
            );
            return true;
        }
        let attempt = restarts.len() as u32;
        {
            let mut residents = self.residents_lock();
            if let Some(entry) = residents.get_mut(session_id) {
                entry.restart_count = attempt;
            }
        }
        self.emit_log(
            emitter,
            &request.task_id,
            &request.run_id,
            self.next_seq(&request.run_id),
            LogStream::System,
            "warn",
            &format!(
                "{detail}; restarting ({attempt}/{}) in {}s",
                policy.max_restarts, policy.backoff_seconds
            ),
        );
        let deadline = Instant::now() + Duration::from_secs(policy.backoff_seconds);
        while Instant::now() < deadline {
            if *cancel.borrow_and_update() {
                self.resident_set_state(session_id, ResidentState::Stopped);
                self.emit_resident_state(
                    emitter,
                    &request.task_id,
                    &request.run_id,
                    session_id,
                    ResidentState::Stopped,
                );
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }

    fn resident_set_state(&self, session_id: &str, state: ResidentState) {
        let mut residents = self.residents_lock();
        if let Some(entry) = residents.get_mut(session_id) {
            entry.state = state;
            if state == ResidentState::Running || state == ResidentState::Stopped {
                entry.heartbeat_at = Some(SystemTime::now());
            }
        }
    }

    fn resident_heartbeat(&self, session_id: &str) {
        let mut residents = self.residents_lock();
        if let Some(entry) = residents.get_mut(session_id) {
            entry.heartbeat_at = Some(SystemTime::now());
        }
    }

    // -- task/stop ----------------------------------------------------------

    /// `task/stop`: cancel a run-mode execution (by runId) or stop a
    /// resident session (by sessionId). Idempotent: unknown ids answer `{}`.
    pub(crate) async fn stop(&self, params: &Value) -> Result<Value, String> {
        // Resident first: sessionId is the precise target.
        if let Some(session_id) = params
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            let cancel = {
                let mut residents = self.residents_lock();
                match residents.get_mut(session_id) {
                    Some(entry) => {
                        if matches!(
                            entry.state,
                            ResidentState::Running
                                | ResidentState::Starting
                                | ResidentState::Crashed
                        ) {
                            entry.state = ResidentState::Stopping;
                        }
                        entry.cancel.clone()
                    }
                    None => return Ok(json!({})),
                }
            };
            let _ = cancel.send(true);
            // Wait (bounded) so the response reflects a real teardown, not
            // just an accepted signal.
            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline {
                let state = self
                    .residents_lock()
                    .get(session_id)
                    .map(|entry| entry.state)
                    .unwrap_or(ResidentState::Stopped);
                if matches!(state, ResidentState::Stopped | ResidentState::Degraded) {
                    return Ok(json!({}));
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            return Ok(json!({}));
        }
        if let Some(run_id) = params
            .get("runId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            self.cancel_run(run_id);
        }
        Ok(json!({}))
    }

    // -- task/status --------------------------------------------------------

    /// `task/status`: reconcile view for the host supervisor. Unknown
    /// session ids report `stopped` so a sidecar restart (which loses the
    /// in-memory registry) converges instead of wedging recovery.
    pub(crate) fn status(&self, params: &Value) -> Result<Value, String> {
        let session_id = params
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        let task_id = params
            .get("taskId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        let residents = self.residents_lock();
        let entry = match (session_id, task_id) {
            (Some(session_id), _) => residents.get(session_id),
            (None, Some(task_id)) => residents.values().find(|entry| entry.task_id == task_id),
            (None, None) => {
                return Err(task_error(
                    CODE_INVALID_CONFIG,
                    "sessionId or taskId is required",
                ))
            }
        };
        Ok(match entry {
            Some(entry) => json!({
                "state": entry.state.as_str(),
                "heartbeatAt": entry.heartbeat_at.map(|at| {
                    rfc3339(at.duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0))
                }),
                "restartCount": entry.restart_count,
            }),
            None => json!({
                "state": "stopped",
                "heartbeatAt": Value::Null,
                "restartCount": 0,
            }),
        })
    }
}

// ---------------------------------------------------------------------------
// Tests (pure logic; live end-to-end coverage lives in
// scripts/smoke_task_provider.py against the dbx-ssh-test container)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn config_json(extra: Value) -> Value {
        let mut config = json!({
            "command": "echo hello",
            "working_directory": "/tmp",
            "environment": "FOO=bar\nBAZ=qux",
            "timeout_seconds": 60,
        });
        if let (Some(base), Some(extra)) = (config.as_object_mut(), extra.as_object()) {
            for (key, value) in extra {
                base.insert(key.clone(), value.clone());
            }
        }
        config
    }

    /// JSON string array → Vec<String> for the validate error/warning lists.
    fn strings(value: &Value) -> Vec<String> {
        value
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    }

    // -- validate -----------------------------------------------------------

    #[test]
    fn validate_accepts_a_well_formed_execute_task() {
        let response = TaskProvider::validate_request(&json!({
            "task": {
                "providerId": "io.dbx.ssh.tasks",
                "triggerId": "execute",
                "connectionId": "conn-1",
                "configVersion": 1,
                "config": config_json(json!({})),
            }
        }))
        .expect("validate");
        assert_eq!(response["valid"], true, "{response}");
        assert_eq!(response["errors"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn validate_collects_every_config_error_at_once() {
        let response = TaskProvider::validate_request(&json!({
            "task": {
                "providerId": "io.dbx.ssh.tasks",
                "triggerId": "execute",
                "config": {
                    "command": "",
                    "environment": "GOOD=1\nbad key=no\nMULTI=line\nvalue",                    "timeout_seconds": -5,
                },
            }
        }))
        .expect("validate");
        assert_eq!(response["valid"], false, "{response}");
        let errors = strings(&response["errors"]);
        assert!(
            errors
                .iter()
                .any(|e| e.contains("either command or script_path is required")),
            "{errors:?}"
        );
        assert!(errors.iter().any(|e| e.contains("bad key")), "{errors:?}");
        // `MULTI=line` is a valid KEY=VALUE pair; the bare `value` line is not.
        assert!(
            errors.iter().any(|e| e.contains("environment entry")),
            "{errors:?}"
        );
        assert!(
            errors.iter().any(|e| e.contains("timeout_seconds")),
            "{errors:?}"
        );
        assert!(
            errors
                .iter()
                .any(|e| e.contains("connectionId is required")),
            "missing connection must surface: {errors:?}"
        );
    }

    #[test]
    fn validate_rejects_unknown_trigger_and_non_resident_restart_knobs() {
        let response = TaskProvider::validate_request(&json!({
            "task": {
                "providerId": "io.dbx.ssh.tasks",
                "triggerId": "daemonize",
                "connectionId": "conn-1",
                "config": { "command": "top", "max_restarts": 3 },
            }
        }))
        .expect("validate");
        assert_eq!(response["valid"], false, "{response}");
        let errors = strings(&response["errors"]);
        assert!(
            errors.iter().any(|e| e.contains("unknown trigger")),
            "{errors:?}"
        );
        let warnings = strings(&response["warnings"]);
        assert!(
            warnings
                .iter()
                .any(|w| w.contains("max_restarts only applies to the resident")),
            "{warnings:?}"
        );
    }

    #[test]
    fn validate_warns_when_pty_merges_streams() {
        let response = TaskProvider::validate_request(&json!({
            "task": {
                "providerId": "io.dbx.ssh.tasks",
                "triggerId": "execute",
                "connectionId": "conn-1",
                "config": config_json(json!({ "pty": true })),
            }
        }))
        .expect("validate");
        assert_eq!(response["valid"], true, "{response}");
        let warnings = response["warnings"].as_array().unwrap();
        assert!(warnings
            .iter()
            .any(|warning| warning.as_str().unwrap().contains("merged")));
    }

    // -- script_path vs command ------------------------------------------------

    #[test]
    fn validate_accepts_a_script_only_task() {
        for trigger in ["execute", "resident"] {
            let response = TaskProvider::validate_request(&json!({
                "task": {
                    "providerId": "io.dbx.ssh.tasks",
                    "triggerId": trigger,
                    "connectionId": "conn-1",
                    "config": { "script_path": "/opt/scripts/deploy.sh" },
                }
            }))
            .expect("validate");
            assert_eq!(response["valid"], true, "{trigger}: {response}");
        }
    }

    #[test]
    fn validate_rejects_command_and_script_path_together() {
        let response = TaskProvider::validate_request(&json!({
            "task": {
                "providerId": "io.dbx.ssh.tasks",
                "triggerId": "execute",
                "connectionId": "conn-1",
                "config": {
                    "command": "echo hi",
                    "script_path": "/opt/scripts/deploy.sh",
                },
            }
        }))
        .expect("validate");
        assert_eq!(response["valid"], false, "{response}");
        let errors = strings(&response["errors"]);
        assert!(
            errors
                .iter()
                .any(|e| e.contains("mutually exclusive; set exactly one")),
            "{errors:?}"
        );
        // Strict parse surfaces the same rule as a non-retryable config error.
        let error = TaskConfig::parse(
            "execute",
            &json!({ "command": "echo hi", "script_path": "/x.sh" }),
        )
        .expect_err("both set must fail");
        assert!(error.starts_with("invalid_config:"), "{error}");
    }

    #[test]
    fn validate_rejects_non_string_script_path() {
        let response = TaskProvider::validate_request(&json!({
            "task": {
                "providerId": "io.dbx.ssh.tasks",
                "triggerId": "execute",
                "connectionId": "conn-1",
                "config": { "script_path": 42 },
            }
        }))
        .expect("validate");
        assert_eq!(response["valid"], false, "{response}");
        assert!(
            strings(&response["errors"])
                .iter()
                .any(|e| e.contains("script_path must be a string")),
            "{:?}",
            response["errors"]
        );
    }

    // -- config parsing & script building ------------------------------------

    #[test]
    fn parse_resident_config_applies_restart_defaults_and_bounds() {
        let config = TaskConfig::parse("resident", &json!({ "command": "tail -F x" }))
            .expect("resident config");
        assert_eq!(config.restart, RestartPolicy::default());
        assert!(!config.pty);

        let bounded = TaskConfig::parse(
            "resident",
            &json!({
                "command": "tail -F x",
                "max_restarts": 999,
                "restart_backoff_seconds": 0,
            }),
        )
        .expect_err("out-of-bounds restart knobs must fail validation");
        assert!(bounded.starts_with("invalid_config:"), "{bounded}");
    }

    #[test]
    fn build_script_exports_env_then_guards_cd_then_runs_command() {
        let script = build_script(&TaskConfig {
            command: "make deploy\nmake notify".to_string(),
            script_path: String::new(),
            working_directory: "/opt/app my dir".to_string(),
            environment: vec![
                ("FOO".to_string(), "it's".to_string()),
                ("BAR".to_string(), "x".to_string()),
            ],
            timeout_seconds: None,
            pty: false,
            restart: RestartPolicy::default(),
        });
        // Env first (single-quoted, apostrophe escaped), guarded cd, then
        // the raw command as the trailing statement so the exit status is
        // the command's own.
        assert!(
            script.starts_with("export FOO='it'\\''s'\nexport BAR='x'\n"),
            "{script}"
        );
        assert!(
            script.contains("cd '/opt/app my dir' || exit 125\n"),
            "{script}"
        );
        assert!(script.ends_with("make deploy\nmake notify"), "{script}");
    }

    #[test]
    fn build_script_without_optional_parts_is_just_the_command() {
        let script = build_script(&TaskConfig {
            command: "uptime".to_string(),
            script_path: String::new(),
            working_directory: String::new(),
            environment: Vec::new(),
            timeout_seconds: None,
            pty: false,
            restart: RestartPolicy::default(),
        });
        assert_eq!(script, "uptime");
    }

    #[test]
    fn build_script_with_swaps_the_trailing_statement_for_script_runs() {
        let config = TaskConfig {
            command: String::new(),
            script_path: "/tmp/uploaded.sh".to_string(),
            working_directory: String::new(),
            environment: vec![("FOO".to_string(), "1".to_string())],
            timeout_seconds: None,
            pty: false,
            restart: RestartPolicy::default(),
        };
        let script = build_script_with(&config, &script_command_line(true, "/tmp/uploaded.sh"));
        assert_eq!(script, "export FOO='1'\nbash '/tmp/uploaded.sh'");
    }

    #[test]
    fn script_command_line_picks_bash_or_sh_and_quotes_the_path() {
        assert_eq!(
            script_command_line(true, "/tmp/a b.sh"),
            "bash '/tmp/a b.sh'"
        );
        assert_eq!(script_command_line(false, "/tmp/x.sh"), "sh '/tmp/x.sh'");
    }

    // -- local shell targets ---------------------------------------------------

    #[test]
    fn local_command_flag_only_matches_cmd_exe() {
        assert_eq!(local_command_flag("/bin/bash"), "-c");
        assert_eq!(local_command_flag("/usr/bin/zsh"), "-c");
        assert_eq!(local_command_flag("pwsh"), "-c");
        assert_eq!(local_command_flag("cmd"), "/C");
        assert_eq!(local_command_flag("cmd.exe"), "/C");
        assert_eq!(local_command_flag("C:\\WINDOWS\\system32\\cmd.EXE"), "/C");
    }

    fn local_config_fixture() -> TaskConfig {
        TaskConfig {
            command: "echo hi".to_string(),
            script_path: String::new(),
            working_directory: String::new(),
            environment: Vec::new(),
            timeout_seconds: None,
            pty: false,
            restart: RestartPolicy::default(),
        }
    }

    #[test]
    fn local_spawn_args_run_the_command_via_the_shell_flag() {
        let config = local_config_fixture();
        assert_eq!(
            local_spawn_args("/bin/bash", &config),
            vec!["-c".to_string(), "echo hi".to_string()]
        );
        // cmd.exe spells its flag differently but still gets the raw text.
        assert_eq!(
            local_spawn_args("cmd.exe", &config),
            vec!["/C".to_string(), "echo hi".to_string()]
        );
    }

    #[test]
    fn local_spawn_args_script_mode_hands_the_file_to_the_shell_directly() {
        let mut config = local_config_fixture();
        config.script_path = "/opt/scripts/deploy.sh".to_string();
        // The path becomes the shell's single argument — no content round-trip
        // through argv, and no command text alongside it (validation keeps
        // command and script_path mutually exclusive).
        assert_eq!(
            local_spawn_args("/bin/bash", &config),
            vec!["/opt/scripts/deploy.sh".to_string()]
        );
    }

    // -- restart budget -------------------------------------------------------

    #[test]
    fn restart_budget_is_bounded_within_the_window() {
        let policy = RestartPolicy {
            max_restarts: 3,
            backoff_seconds: 5,
            window_seconds: Some(60),
        };
        let now = Instant::now();
        // Two restarts inside the window: budget remains for one more.
        let within: Vec<Instant> = (0..2)
            .map(|i| now - Duration::from_secs(10 * (i + 1)))
            .collect();
        assert!(policy.restart_allowed(&within, now));
        // A restart older than the window does not count against the budget:
        // 2 stale + 2 recent stays under the cap of 3.
        let stale: Vec<Instant> = vec![
            now - Duration::from_secs(120),
            now - Duration::from_secs(130),
        ];
        let mixed: Vec<Instant> = stale
            .iter()
            .copied()
            .chain(within.iter().copied())
            .collect();
        assert!(policy.restart_allowed(&mixed, now));
        // At the cap the next crash must degrade, not restart.
        let at_cap: Vec<Instant> = (0..3)
            .map(|i| now - Duration::from_secs(i as u64 + 1))
            .collect();
        assert!(!policy.restart_allowed(&at_cap, now));
    }

    #[test]
    fn restart_budget_without_window_counts_process_lifetime() {
        let policy = RestartPolicy {
            max_restarts: 2,
            backoff_seconds: 1,
            window_seconds: None,
        };
        let now = Instant::now();
        let old: Vec<Instant> = vec![now - Duration::from_secs(3_600)];
        assert!(policy.restart_allowed(&old, now));
        let at_cap: Vec<Instant> = vec![now - Duration::from_secs(3_600), now];
        assert!(!policy.restart_allowed(&at_cap, now));
    }

    // -- redaction -------------------------------------------------------------

    #[test]
    fn redactor_masks_connection_secrets_in_emitted_text() {
        // Same lifecycle shape the host pushes on connection/connect (see
        // model.rs tests); secrets are never carried in task config.
        let connection =
            crate::model::StoredConnection::from_lifecycle_params(&serde_json::json!({
                "connection": {
                    "id": "conn-1",
                    "host": "h",
                    "port": 22,
                    "username": "ops",
                    "password": "sup3r-secret-pass",
                    "external_config": { "authentication": "password" },
                }
            }))
            .expect("StoredConnection fixture");
        let redactor = Redactor::from_connection(&connection);
        let leaked = "auth failed for sup3r-secret-pass on host";
        assert_eq!(redactor.scrub(leaked), "auth failed for [redacted] on host");
        // Short secrets are left alone (redacting them mangles normal text).
        let mut tiny = Redactor::default();
        tiny.add("ab");
        assert_eq!(tiny.scrub("abcabd"), "abcabd");
    }

    // -- line buffering ----------------------------------------------------------

    #[test]
    fn line_buffer_emits_complete_lines_and_keeps_partials() {
        let mut buffer = LineBuffer::default();
        let mut emitted = Vec::new();
        buffer.push(b"hello ", |line| emitted.push(line));
        assert!(emitted.is_empty());
        buffer.push(b"world\nnext", |line| emitted.push(line));
        assert_eq!(emitted, vec!["hello world".to_string()]);
        buffer.push(b"\r\n", |line| emitted.push(line));
        // The CR belongs to the previous line's tail and is preserved
        // verbatim; lossy decoding never silently strips it.
        assert_eq!(emitted.last().unwrap(), "next\r");
        let before_flush = emitted.len();
        buffer.flush(|line| emitted.push(line));
        // Nothing pending → flush emits nothing extra.
        assert_eq!(emitted.len(), before_flush);
    }

    #[test]
    fn line_buffer_flushes_oversized_partial_lines() {
        let mut buffer = LineBuffer::default();
        let mut emitted = Vec::new();
        let chunk = vec![b'x'; PARTIAL_LINE_LIMIT];
        buffer.push(&chunk, |line| emitted.push(line));
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].len(), PARTIAL_LINE_LIMIT);
    }

    // -- error codes & timestamps -------------------------------------------------

    #[test]
    fn error_codes_use_the_contract_vocabulary_prefix() {
        assert_eq!(
            task_error(CODE_TIMEOUT, "late"),
            "timeout: late".to_string()
        );
        assert_eq!(
            task_error(CODE_CONNECTION_MISSING, "gone"),
            "connection_missing: gone".to_string()
        );
    }

    #[test]
    fn rfc3339_formats_known_timestamps() {
        assert_eq!(rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339(1_000_000_000), "2001-09-09T01:46:40Z");
        assert_eq!(rfc3339(1_700_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(rfc3339(951_782_400), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn resident_state_serializes_to_contract_vocabulary() {
        assert_eq!(ResidentState::Starting.as_str(), "starting");
        assert_eq!(ResidentState::Running.as_str(), "running");
        assert_eq!(ResidentState::Stopping.as_str(), "stopping");
        assert_eq!(ResidentState::Stopped.as_str(), "stopped");
        assert_eq!(ResidentState::Crashed.as_str(), "crashed");
        assert_eq!(ResidentState::Degraded.as_str(), "degraded");
    }

    // -- request envelope ------------------------------------------------------------

    #[test]
    fn task_request_parse_requires_connection_and_defaults_run_id() {
        let request = TaskRequest::parse(&json!({
            "task": {
                "providerId": "io.dbx.ssh.tasks",
                "triggerId": "execute",
                "connectionId": "conn-1",
                "config": { "command": "uptime" },
            }
        }))
        .expect("request");
        assert_eq!(request.connection_id, "conn-1");
        assert!(
            !request.run_id.is_empty(),
            "runId must be generated when absent"
        );

        let error = TaskRequest::parse(&json!({ "task": { "triggerId": "execute" } }))
            .expect_err("connectionId is mandatory");
        assert!(error.starts_with("invalid_config:"), "{error}");
    }

    #[test]
    fn task_request_accepts_run_envelope_run_id() {
        let request = TaskRequest::parse(&json!({
            "task": { "triggerId": "resident", "connectionId": "c", "config": {} },
            "run": { "runId": "run-42", "attempt": 1 },
        }))
        .expect("request");
        assert_eq!(request.run_id, "run-42");
    }

    // -- local streaming runs (real /bin/sh spawns) ------------------------------

    /// Collects one local run's streams. Unix-gated: the spawn tests drive a
    /// real `/bin/sh`, which Windows runners do not have.
    #[cfg(unix)]
    async fn local_run(
        command: &str,
        working_directory: &str,
        environment: &[(String, String)],
        timeout: Option<Duration>,
        cancel: watch::Receiver<bool>,
    ) -> (RunEnd, Vec<String>, Vec<String>) {
        let config = TaskConfig {
            command: command.to_string(),
            script_path: String::new(),
            working_directory: working_directory.to_string(),
            environment: environment.to_vec(),
            timeout_seconds: None,
            pty: false,
            restart: RestartPolicy::default(),
        };
        let args = local_spawn_args("/bin/sh", &config);
        let mut stdout_lines = Vec::new();
        let mut stderr_lines = Vec::new();
        let mut cancel = cancel;
        let outcome = run_local_streaming(
            "/bin/sh",
            &args,
            working_directory,
            environment,
            timeout,
            &mut cancel,
            |stream, line| match stream {
                LogStream::Stdout => stdout_lines.push(line),
                LogStream::Stderr => stderr_lines.push(line),
                LogStream::System => {}
            },
            None,
        )
        .await;
        (outcome.expect("local run"), stdout_lines, stderr_lines)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_streaming_reports_output_streams_and_exit_code() {
        let (_cancel, cancel_rx) = watch::channel(false);
        let (end, stdout, stderr) = local_run(
            "printf 'a\\nb\\n'; printf 'oops\\n' >&2",
            "",
            &[],
            None,
            cancel_rx,
        )
        .await;
        assert_eq!(end, RunEnd::Completed(Some(0)));
        assert_eq!(stdout, vec!["a".to_string(), "b".to_string()]);
        assert_eq!(stderr, vec!["oops".to_string()]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_streaming_applies_process_env_and_working_directory() {
        let dir = std::env::temp_dir();
        let (_cancel, cancel_rx) = watch::channel(false);
        let (end, stdout, _stderr) = local_run(
            "printf \"$DBX_TASK_PROBE|%s\" \"$(pwd)\"",
            &dir.to_string_lossy(),
            &[("DBX_TASK_PROBE".to_string(), "ok".to_string())],
            None,
            cancel_rx,
        )
        .await;
        assert_eq!(end, RunEnd::Completed(Some(0)), "stdout: {stdout:?}");
        let (probe, cwd) = stdout[0].split_once('|').expect("probe|cwd");
        assert_eq!(probe, "ok");
        // macOS /tmp is a symlink to /private/tmp — compare canonical forms.
        assert_eq!(
            std::path::Path::new(cwd).canonicalize().ok(),
            dir.canonicalize().ok()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_streaming_reports_nonzero_exit_and_timeout() {
        let (_cancel, cancel_rx) = watch::channel(false);
        let (end, _stdout, _stderr) = local_run("exit 7", "", &[], None, cancel_rx).await;
        assert_eq!(end, RunEnd::Completed(Some(7)));

        // A silent process past its deadline ends as TimedOut (the deadline
        // fires on the log channel, not the process exit).
        let (_cancel, cancel_rx) = watch::channel(false);
        let (end, _stdout, _stderr) = local_run(
            "sleep 5",
            "",
            &[],
            Some(Duration::from_millis(150)),
            cancel_rx,
        )
        .await;
        assert_eq!(end, RunEnd::TimedOut);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_streaming_cancel_kills_the_run_promptly() {
        let (cancel, cancel_rx) = watch::channel(false);
        let config = TaskConfig {
            command: "sleep 30".to_string(),
            script_path: String::new(),
            working_directory: String::new(),
            environment: Vec::new(),
            timeout_seconds: None,
            pty: false,
            restart: RestartPolicy::default(),
        };
        let args = local_spawn_args("/bin/sh", &config);
        let cancel = cancel;
        let mut cancel_rx = cancel_rx;
        let run = tokio::spawn(async move {
            run_local_streaming(
                "/bin/sh",
                &args,
                "",
                &[],
                None,
                &mut cancel_rx,
                |stream, line| {
                    let _ = (stream, line);
                },
                None,
            )
            .await
        });
        // Land the cancel mid-run; the teardown (group TERM + grace +
        // escalation) must resolve the run well inside the sleep's lifetime.
        tokio::time::sleep(Duration::from_millis(200)).await;
        let _ = cancel.send(true);
        let outcome = tokio::time::timeout(Duration::from_secs(5), run)
            .await
            .expect("cancel must not hang on a sleeping process")
            .expect("join")
            .expect("local run");
        assert_eq!(outcome, RunEnd::Cancelled);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_run_honors_a_cancel_signal_before_spawn() {
        let (cancel, cancel_rx) = watch::channel(true);
        let (end, _stdout, _stderr) = local_run("echo hi", "", &[], None, cancel_rx).await;
        assert_eq!(end, RunEnd::Cancelled);
        drop(cancel);
    }

    // -- script_path file reading -------------------------------------------------

    #[test]
    fn read_script_file_rejects_missing_paths_and_directories() {
        let error =
            read_script_file("/definitely/not/here/task.sh").expect_err("missing script must fail");
        assert!(error.contains("is not readable"), "{error}");
        let error = read_script_file("/tmp").expect_err("directory must fail");
        assert!(error.contains("not a regular file"), "{error}");
    }

    #[test]
    fn read_script_file_enforces_the_upload_cap() {
        let path = std::env::temp_dir().join(format!("dbx-task-script-{}", uuid::Uuid::new_v4()));
        let big = vec![b'#'; SCRIPT_UPLOAD_LIMIT + 1];
        std::fs::write(&path, &big).expect("write oversized fixture");
        let error = read_script_file(path.to_string_lossy().as_ref())
            .expect_err("oversized script must fail");
        std::fs::remove_file(&path).ok();
        assert!(error.contains("script limit"), "{error}");
    }

    #[test]
    fn read_script_file_returns_exact_bytes() {
        let path = std::env::temp_dir().join(format!("dbx-task-script-{}", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"#!/bin/sh\necho hi\n").expect("write fixture");
        let bytes = read_script_file(path.to_string_lossy().as_ref()).expect("read");
        std::fs::remove_file(&path).ok();
        assert_eq!(bytes, b"#!/bin/sh\necho hi\n");
    }
}
