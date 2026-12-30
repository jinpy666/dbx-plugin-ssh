//! Start marker for sudo execs.
//!
//! The command handed to `sudo` is wrapped so the shell prints a random
//! marker as its very first action. Everything ahead of the marker is the
//! authentication dialog (prompts, PAM chatter, echoed answers) and never
//! reaches the caller; the marker itself is the proof that authentication
//! completed, which lets `exec` bound the authentication phase instead of
//! waiting out the whole command timeout.

use super::sanitize_sudo_command;

/// Prompt rendered by sudo on both exec lanes. With a PTY the sudo/PAM password
/// reader flushes typed-ahead input (termios TCSAFLUSH), so phase 1's pipe
/// cannot be relied on and recovery rides prompt detection — which needs a
/// prompt that actually renders and matches the classifier's password patterns.
/// The pipe lane renders it too: PAM second-factor modules commonly ask with
/// `PAM_PROMPT_ECHO_OFF`, which sudo prints with the `-p` text, so `-p ''` made
/// a sudo parked on that prompt invisible — the exec silently waited out its
/// whole timeout. Everything ahead of the start marker is dropped from the
/// output, so the rendered prompt no longer pollutes it.
pub(crate) const SUDO_PASSWORD_PROMPT: &str = "[sudo] password: ";

/// Prefix of the start marker. The wrapped shell prints `echo <marker>` as its
/// very first action, so everything ahead of the marker is sudo/PAM chatter and
/// the marker itself is the proof that authentication completed.
pub(crate) const SUDO_START_MARKER_PREFIX: &str = "__DBX_SUDO_START_";

/// A fresh random start marker.
pub(crate) fn sudo_start_marker() -> String {
    format!(
        "{SUDO_START_MARKER_PREFIX}{}",
        uuid::Uuid::new_v4().simple()
    )
}

/// `echo <marker>; <command>` — the script body of a one-shot sudo exec. The
/// marker only tells the watcher that sudo finished authenticating; the exit
/// status is still the command's own. Markers are generated from `[A-Za-z0-9_]`
/// only, so `echo` needs no quoting.
pub(super) fn sudo_command_body(command: &str, marker: &str) -> String {
    format!("echo {marker}; {command}")
}

/// `sudo -S -p '…' sh -c '<script>'` for a caller-composed script body. The
/// persistent privileged shell arranges its own start marker (terminal modes
/// must be settled before the marker, so long command lines never meet a
/// canonical-mode tty).
pub(super) fn sudo_script_line(script: &str) -> String {
    format!(
        "sudo -S -p '{SUDO_PASSWORD_PROMPT}' {}",
        sanitize_sudo_command(script)
    )
}

/// `sudo -n sh -c '<script>'`: the passwordless counterpart of
/// [`sudo_script_line`].
pub(super) fn sudo_n_script_line(script: &str) -> String {
    format!("sudo -n {}", sanitize_sudo_command(script))
}

/// True when a failed `sudo -n` run's output says sudo refused for want of a
/// password: it exits before starting the command, so rerunning the
/// command through Quick Sudo cannot double-execute it.
pub(crate) fn sudo_refused_for_password(output: &str) -> bool {
    output.to_ascii_lowercase().contains("password is required")
}

/// Error for a failed `sudo -n` run. Only a sudo that refused for want of a
/// password gets the configuration hint; a command that failed on its
/// own (the passwordless lane runs ordinary commands here) must not be blamed
/// on missing credentials.
pub(crate) fn sudo_n_failure_message(exit_code: i32, output: &str) -> String {
    if sudo_refused_for_password(output) {
        format!(
            "sudo exited {exit_code}: {output} (no password configured - run sudo in \
             the terminal first or configure Quick Sudo)"
        )
    } else {
        format!("sudo exited {exit_code}: {output}")
    }
}

use russh::client::Handle;
use tokio::sync::watch;

use super::channel_ledger;
use super::{
    abort_exec_channel, apply_channel_env, apply_connection_env, merge_channel_env, wait_cancelled,
    ExecOutcome, PromptContext, SshClient, SudoAuth, EXEC_CANCELLED_MESSAGE,
};

/// How [`start_sudo_exec`] set a sudo channel up: what `run_to_completion`
/// needs to watch the authentication phase, plus the ledger guard that logs
/// the channel's CLOSE when it is finally dropped.
pub(super) struct SudoStart {
    pub(super) marker: String,
    /// A PTY was requested: the prompt rides the merged stdout stream.
    pub(super) use_pty: bool,
    /// `sudo -n` because no password is configured: a failure is worded as
    /// a missing-credential problem only when sudo itself asked for one.
    pub(super) passwordless: bool,
    /// `(use_pty, otp_piped)` — the dialog state of the credential lane.
    /// `None` for `sudo -n`, which never prompts.
    pub(super) prompt: Option<(bool, bool)>,
    /// Kept alive while the channel runs; dropping it logs CLOSE.
    #[allow(dead_code)]
    pub(super) ledger: channel_ledger::ChannelOpenGuard,
}

impl SudoStart {
    pub(super) fn prompt_context<'a>(&self, auth: &'a SudoAuth) -> Option<PromptContext<'a>> {
        self.prompt
            .map(|(use_pty, otp_piped)| (auth, use_pty, otp_piped))
    }
}

/// Opens a channel and starts `sudo sh -c '<script>'` on it (both lanes: the
/// credential lane pipes the password ahead of the first prompt), then
/// returns while sudo is still authenticating. `marker` is the start marker
/// the script prints once authentication is over. The caller hands the channel
/// to `run_to_completion`, which watches that phase until the marker shows.
/// `label` names the channel in the per-connection channel ledger.
#[allow(clippy::too_many_arguments)]
pub(super) async fn start_sudo_exec(
    handle: &Handle<SshClient>,
    label: &'static str,
    auth: &SudoAuth,
    script: &str,
    marker: &str,
    use_pty: bool,
    set_env: &[(String, String)],
    cancel: &mut watch::Receiver<bool>,
) -> Result<(russh::Channel<russh::client::Msg>, SudoStart), String> {
    let (mut channel, ledger) = tokio::select! {
        biased;
        _ = wait_cancelled(cancel) => return Err(EXEC_CANCELLED_MESSAGE.to_string()),
        opened = channel_ledger::open_session_guarded(handle, label) =>
            opened.map_err(|error| format!("Failed to open sudo channel: {error}"))?,
    };
    if auth.password.is_empty() {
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
                    .exec(true, sudo_n_script_line(script).as_bytes())
                    .await
                    .map_err(|error| format!("Failed to start sudo command: {error}"))
            } => started?,
        }
        return Ok((
            channel,
            SudoStart {
                marker: marker.to_string(),
                use_pty: false,
                passwordless: true,
                prompt: None,
                ledger,
            },
        ));
    }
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
                .exec(true, sudo_script_line(script).as_bytes())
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
    Ok((
        channel,
        SudoStart {
            marker: marker.to_string(),
            use_pty,
            passwordless: false,
            prompt: Some((use_pty, otp_piped)),
            ledger,
        },
    ))
}

/// Error for a sudo command that exited non-zero.
pub(super) fn sudo_exit_error(start: &SudoStart, outcome: &ExecOutcome) -> String {
    if start.passwordless {
        sudo_n_failure_message(outcome.exit_code, &outcome.output)
    } else {
        format!("sudo exited {}: {}", outcome.exit_code, outcome.output)
    }
}

/// Ceiling for the authentication-phase buffer. That phase prints prompts and
/// error lines, so anything larger is a noisy PAM stack; only the tail is kept
/// (the marker is still found) so a hostile stream cannot grow sidecar memory.
pub(super) const SUDO_AUTH_BUFFER_MAX: usize = 64 * 1024;

/// One fed chunk, split at the start marker.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct SudoChunk {
    /// Bytes of this chunk that belong to the authentication phase (ahead of
    /// the marker): the only text the prompt watcher may ever see.
    pub(super) auth: Vec<u8>,
    /// Bytes of this chunk that are command output.
    pub(super) output: Vec<u8>,
}

/// Streams one sudo exec's output. Everything before the start marker is the
/// authentication dialog (prompts, PAM chatter, echoed answers): buffered for
/// the prompt watcher and never returned as command output. From the marker on,
/// bytes pass through unchanged. If the marker never shows up (a sudo wrapper,
/// a non-POSIX shell), [`Self::auth_text`] hands the buffered text back so the
/// caller can fall back to the pre-marker behaviour.
#[derive(Debug)]
pub(crate) struct SudoOutputStream {
    marker: Vec<u8>,
    buffer: Vec<u8>,
    started: bool,
    /// The marker ended a chunk: swallow the line break that opens the next one.
    skip_line_break: bool,
}

impl SudoOutputStream {
    pub(super) fn new(marker: &str) -> Self {
        Self {
            marker: marker.as_bytes().to_vec(),
            buffer: Vec::new(),
            started: false,
            skip_line_break: false,
        }
    }

    /// True once the start marker has been seen: the command is running.
    pub(super) fn is_started(&self) -> bool {
        self.started
    }

    #[cfg(test)]
    pub(crate) fn buffered_len(&self) -> usize {
        self.buffer.len()
    }

    /// Authentication-phase text buffered so far.
    pub(crate) fn auth_text(&self) -> String {
        String::from_utf8_lossy(&self.buffer)
            .trim_end_matches('\n')
            .to_string()
    }

    /// Authentication-phase bytes buffered so far, verbatim — for a stream
    /// observer that parses the stream itself (a line protocol must keep its
    /// final line break).
    pub(super) fn auth_bytes(&self) -> &[u8] {
        &self.buffer
    }

    /// Feeds one chunk and splits it at the start marker: the bytes ahead of
    /// the marker belong to the authentication phase, the rest is command
    /// output (empty while the marker has not been seen).
    pub(super) fn push(&mut self, data: &[u8]) -> SudoChunk {
        if self.started {
            return SudoChunk {
                auth: Vec::new(),
                output: self.strip_pending_line_break(data).to_vec(),
            };
        }
        self.buffer.extend_from_slice(data);
        // Where this chunk's first byte sits in the buffer once the cap has
        // trimmed it (the chunk itself may be partly trimmed).
        let mut chunk_start = self.buffer.len() - data.len();
        if self.buffer.len() > SUDO_AUTH_BUFFER_MAX {
            let excess = self.buffer.len() - SUDO_AUTH_BUFFER_MAX;
            self.buffer.drain(..excess);
            chunk_start = chunk_start.saturating_sub(excess);
        }
        let Some(position) = marker_position(&self.buffer, &self.marker) else {
            return SudoChunk {
                auth: data.to_vec(),
                output: Vec::new(),
            };
        };
        self.started = true;
        let auth_end = position.saturating_sub(chunk_start).min(data.len());
        let rest = &self.buffer[position + self.marker.len()..];
        let output = match strip_line_break(rest) {
            Some(rest) => rest.to_vec(),
            None => {
                self.skip_line_break = true;
                Vec::new()
            }
        };
        SudoChunk {
            auth: data[..auth_end].to_vec(),
            output,
        }
    }

    fn strip_pending_line_break<'a>(&mut self, data: &'a [u8]) -> &'a [u8] {
        if self.skip_line_break {
            self.skip_line_break = false;
            return strip_line_break(data).unwrap_or(data);
        }
        data
    }
}

/// `data` without a leading `\r\n` or `\n`, or `None` when it has none.
fn strip_line_break(data: &[u8]) -> Option<&[u8]> {
    if data.starts_with(b"\r\n") {
        Some(&data[2..])
    } else if data.first() == Some(&b'\n') {
        Some(&data[1..])
    } else {
        None
    }
}

/// Start offset of the marker in `buffer`, or `None`. The marker is printed by
/// `echo` on its own line, so it must be followed by a line break or end the
/// buffer (the break may still be in flight); the text before it is whatever
/// sudo printed last (the password prompt has no trailing break on the pipe
/// lane), so no anchor is required there. A marker embedded in a longer word
/// (`<marker>x`) is command output, not a marker.
fn marker_position(buffer: &[u8], marker: &[u8]) -> Option<usize> {
    let mut from = 0;
    while let Some(offset) = find_subslice(&buffer[from..], marker) {
        let position = from + offset;
        let after = &buffer[position + marker.len()..];
        if after.is_empty() || after[0] == b'\n' || after.starts_with(b"\r\n") {
            return Some(position);
        }
        from = position + 1;
    }
    None
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::super::{classify_auth_prompt, Hints, PromptKind, SudoAuth};
    use super::*;

    #[test]
    fn sudo_command_line_renders_a_detectable_prompt_on_both_lanes() {
        // 管道车道的 `-p ''` 让"停在无法应答的提示上"完全不可见（静默等满 exec
        // 超时，报的却是"远端命令可能仍在运行"）。两条车道统一渲染可识别提示词；
        // 标记前的杂音由 `SudoOutputStream` 剥离，不再污染命令输出。
        let marker = sudo_start_marker();
        assert!(marker.starts_with(SUDO_START_MARKER_PREFIX));
        assert_eq!(
            sudo_script_line(&sudo_command_body("ls -la", &marker)),
            format!("sudo -S -p '{SUDO_PASSWORD_PROMPT}' sh -c 'echo {marker}; ls -la'")
        );
        // 提示词必须被分类器判成密码提问（watcher 应答的前提）。
        let auth = SudoAuth::new("", "", "", Hints::default());
        assert_eq!(
            classify_auth_prompt(SUDO_PASSWORD_PROMPT, &auth),
            Some(PromptKind::Password)
        );
    }

    #[test]
    fn sudo_start_markers_are_unique_per_command() {
        assert_ne!(sudo_start_marker(), sudo_start_marker());
    }

    #[test]
    fn sudo_script_lines_run_a_whole_script() {
        // 持久特权 shell 自己安排启动标记：`stty` 要在标记之前生效，所以这里
        // 拿到的是裸脚本体，不再自动包一层 `echo <marker>;`。
        let script = "stty -echo 2>/dev/null; echo __DBX_SUDO_START_m__";
        assert_eq!(
            sudo_script_line(script),
            format!("sudo -S -p '{SUDO_PASSWORD_PROMPT}' sh -c '{script}'")
        );
        assert_eq!(sudo_n_script_line("it's"), "sudo -n sh -c 'it'\\''s'");
    }

    #[test]
    fn sudo_shell_script_quotes_the_command_inside_the_marker_wrapper() {
        assert_eq!(
            sudo_script_line(&sudo_command_body(
                "echo 'hi'; rm -rf /tmp/x",
                "__DBX_SUDO_START_x__"
            )),
            format!(
                "sudo -S -p '{SUDO_PASSWORD_PROMPT}' sh -c 'echo __DBX_SUDO_START_x__; \
             echo '\\''hi'\\''; rm -rf /tmp/x'"
            )
        );
    }

    #[test]
    fn sudo_output_stream_starts_at_the_marker_line() {
        let marker = "__DBX_SUDO_START_m__";
        // PTY 车道：提示词 + 回显换行在前，标记行之后才是命令输出。
        let mut stream = SudoOutputStream::new(marker);
        assert_eq!(stream.push(b"[sudo] password for u: \r\n").output, b"");
        assert!(!stream.is_started());
        assert_eq!(
            stream
                .push(format!("{marker}\r\ntotal 20\r\n").as_bytes())
                .output,
            b"total 20\r\n"
        );
        assert!(stream.is_started());
        assert_eq!(stream.push(b"file\r\n").output, b"file\r\n");
        // 管道车道：提示词与标记同一行（无回显换行）。
        let mut stream = SudoOutputStream::new(marker);
        assert_eq!(
            stream
                .push(format!("[sudo] password for u: {marker}\n1\n").as_bytes())
                .output,
            b"1\n"
        );
        // 标记刚到达、换行尚未到达：下一块开头的换行被吞掉。
        let mut stream = SudoOutputStream::new(marker);
        assert_eq!(stream.push(marker.as_bytes()).output, b"");
        assert!(stream.is_started());
        assert_eq!(stream.push(b"\n1\n").output, b"1\n");
        // 标记跨块到达。
        let mut stream = SudoOutputStream::new(marker);
        assert_eq!(stream.push(b"__DBX_SUDO_ST").output, b"");
        assert_eq!(stream.push(b"ART_m__\nok").output, b"ok");
        assert!(stream.is_started());
    }

    #[test]
    fn sudo_output_stream_keeps_markerless_output_for_legacy_hosts() {
        // 标记从未出现（sudo 是包装脚本 / 非 POSIX sh）：原文保留，调用方退回旧行为。
        let mut stream = SudoOutputStream::new("__DBX_SUDO_START_m__");
        assert_eq!(stream.push(b"[sudo] password for u: 1\n").output, b"");
        assert!(!stream.is_started());
        assert_eq!(stream.auth_text(), "[sudo] password for u: 1");
        // 标记必须独占行尾：命令输出里同前缀的文件名不算标记。
        let mut stream = SudoOutputStream::new("__DBX_SUDO_START_m__");
        assert_eq!(stream.push(b"__DBX_SUDO_START_m__x\n1\n").output, b"");
        assert!(!stream.is_started());
    }

    #[test]
    fn sudo_output_stream_bounds_the_authentication_buffer() {
        // 认证阶段不该有大输出；畸形/嘈杂的 PAM 栈不能把 sidecar 内存撑爆，
        // 缓冲只保留尾部（标记仍可识别）。
        let mut stream = SudoOutputStream::new("__DBX_SUDO_START_m__");
        let noise = vec![b'x'; 64 * 1024];
        for _ in 0..4 {
            assert_eq!(stream.push(&noise).output, b"");
        }
        assert!(stream.buffered_len() <= SUDO_AUTH_BUFFER_MAX);
        assert_eq!(stream.push(b"\n__DBX_SUDO_START_m__\nok").output, b"ok");
        assert!(stream.is_started());
    }

    #[test]
    fn sudo_output_stream_hands_raw_bytes_to_a_stream_observer() {
        // 标记从未出现的流式作业（解压观察者按行协议解析）：交给观察者的必须是
        // 原始字节，末尾换行不能被裁——否则最后一行 Exit(...) 永远不算完整行。
        let mut stream = SudoOutputStream::new("__DBX_SUDO_START_m__");
        assert_eq!(stream.push(b"DBX-BEAT 1\nDBX-EXIT 0 done\n").output, b"");
        assert_eq!(stream.auth_bytes(), b"DBX-BEAT 1\nDBX-EXIT 0 done\n");
        // 给人看的文本仍裁掉末尾换行。
        assert_eq!(stream.auth_text(), "DBX-BEAT 1\nDBX-EXIT 0 done");
    }

    #[test]
    fn sudo_output_stream_hands_the_watcher_only_pre_marker_bytes() {
        // watcher 只能看标记之前的字节：承载标记的 chunk 里，标记后的文本已经是
        // 命令输出——命令首行若长得像提示词，整块送进分类器会把验证码/密码敲进
        // 正在运行的命令（password_then_otp + TOTP 下还会烧掉一枚码）。
        let marker = "__DBX_SUDO_START_m__";
        // 提示词与标记同块（管道车道：提示词无换行），命令首行是伪提示词。
        let mut stream = SudoOutputStream::new(marker);
        let chunk = stream.push(format!("[sudo] pw: {marker}\necho [sudo] pw: decoy\n").as_bytes());
        assert_eq!(chunk.auth, b"[sudo] pw: ".to_vec());
        assert_eq!(chunk.output, b"echo [sudo] pw: decoy\n".to_vec());
        // 标记独占块首（PTY 车道常见形态）：整块都是命令输出，watcher 看不到任何字节。
        let mut stream = SudoOutputStream::new(marker);
        let chunk = stream.push(format!("{marker}\r\n[sudo] pw: decoy\r\n").as_bytes());
        assert!(chunk.auth.is_empty(), "{:?}", chunk.auth);
        assert_eq!(chunk.output, b"[sudo] pw: decoy\r\n".to_vec());
        // 标记之前的块：整块属于认证阶段。
        let mut stream = SudoOutputStream::new(marker);
        let chunk = stream.push(b"[sudo] pw: ");
        assert_eq!(chunk.auth, b"[sudo] pw: ".to_vec());
        assert!(chunk.output.is_empty());
        // 标记跨块：本块在标记前的部分才属于认证阶段。
        let chunk = stream.push(format!("tail {marker}\r\nok\r\n").as_bytes());
        assert_eq!(chunk.auth, b"tail ".to_vec());
        assert_eq!(chunk.output, b"ok\r\n".to_vec());
        // 启动后：全部是命令输出。
        let chunk = stream.push(b"[sudo] pw: more\r\n");
        assert!(chunk.auth.is_empty());
        assert_eq!(chunk.output, b"[sudo] pw: more\r\n".to_vec());
    }

    #[test]
    fn sudo_n_failure_blames_missing_credentials_only_when_sudo_did() {
        // sudo 自己因要密码而拒绝（启动命令之前就退出）：给出配置提示。
        let refused = sudo_n_failure_message(1, "sudo: a password is required");
        assert!(
            refused.starts_with("sudo exited 1: sudo: a password is required ("),
            "{refused}"
        );
        assert!(refused.contains("configure Quick Sudo"), "{refused}");
        assert!(sudo_refused_for_password("sudo: a password is required"));
        // 命令自身的失败（免密主机上的 ls 报不存在）：不得归因于凭据。
        let missing =
            sudo_n_failure_message(2, "ls: cannot access '/nope': No such file or directory");
        assert_eq!(
            missing,
            "sudo exited 2: ls: cannot access '/nope': No such file or directory"
        );
        assert!(!sudo_refused_for_password(
            "sudo exited 127: sudo: docker: command not found"
        ));
        assert!(!sudo_refused_for_password(
            "Timed out waiting for the remote command"
        ));
    }
}
