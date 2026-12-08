//! 显式 sudo 模式（协议可选参数 `sudo: true`）：一次性命令的 sudo-first
//! 执行助手。提权只复用 Quick Sudo 管线——先过连接级 sudoers 白名单
//! （[`crate::ssh::SshRuntime::ensure_sudo_allowed`]），再以 `sudo=true`
//! 执行，密码只走 stdin、绝不进入命令行。
//!
//! 流式日志与容器终端没有密码注入面，不走这里：它们只接受已预热的
//! `sudo -n`（见 [`super::logs_batch`] 与 [`super::terminal`]）。

use serde_json::Value;
use tokio::runtime::Runtime;

use crate::ssh::SshRuntime;

/// Runs `command` through the connection's sudo allowlist and the Quick
/// Sudo pipeline (credential orchestration reuses `ssh/exec`'s stdio path).
pub fn sudo_exec(
    ssh: &SshRuntime,
    runtime: &Runtime,
    session_id: &str,
    command: &str,
    timeout_secs: u64,
) -> Result<Value, String> {
    let sudo_command = runtime.block_on(ssh.ensure_sudo_allowed(session_id, command))?;
    runtime.block_on(ssh.exec(session_id, None, &sudo_command, true, Some(timeout_secs)))
}

/// Audit/display text for a sudo-mode mutation: `sudo <command>`.
pub fn sudo_audit_command(command: &str, sudo: bool) -> String {
    if sudo {
        format!("sudo {command}")
    } else {
        command.to_string()
    }
}

/// Outcome of one explicit-sudo attempt, split so callers never replay a
/// command after execution may have started.
pub enum SudoAttempt {
    /// The elevated command actually ran; the payload is `ssh/exec`'s
    /// response (exit code may still be nonzero).
    Ran(Value),
    /// The sudo pipeline or allowlist was unavailable before anything ran;
    /// the caller may fall back to the plain command exactly once.
    Unavailable,
}

/// Prepare the allowlist command, then run it once. `Err` means execution
/// may have started (transport/timeout) and must be terminal; `Unavailable`
/// means it never started and a plain fallback is safe.
pub fn sudo_attempt(
    ssh: &SshRuntime,
    runtime: &Runtime,
    session_id: &str,
    command: &str,
    timeout_secs: u64,
) -> Result<SudoAttempt, String> {
    let sudo_command = match runtime.block_on(ssh.ensure_sudo_allowed(session_id, command)) {
        Ok(command) => command,
        Err(_) => return Ok(SudoAttempt::Unavailable),
    };
    let response =
        runtime.block_on(ssh.exec(session_id, None, &sudo_command, true, Some(timeout_secs)))?;
    Ok(SudoAttempt::Ran(response))
}
