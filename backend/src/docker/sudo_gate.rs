//! Streaming sudo gates shared by the RPC layer: terminal PTY and log-follow
//! streams execute `sudo -n` directly on an SSH channel, so they need an
//! explicit read-only check and allowlist match before the channel opens.
//! Kept separate from `rpc.rs` to preserve its structure budget.

use tokio::runtime::Runtime;

use crate::ssh::SshRuntime;

use super::terminal::{terminal_sudo_approval_command, SudoPlan, TerminalShell};
use super::{logs_stream_approval_command, EngineConfig};

pub fn terminal(
    ssh: &SshRuntime,
    runtime: &Runtime,
    session_id: &str,
    engine: &EngineConfig,
    container_id: &str,
    shell: TerminalShell,
    plan: SudoPlan,
) -> Result<(), String> {
    if plan != SudoPlan::NonInteractive {
        return Ok(());
    }
    let approval = terminal_sudo_approval_command(engine, container_id, shell);
    runtime.block_on(ssh.ensure_sudo_allowed(session_id, &approval))?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn logs_stream(
    ssh: &SshRuntime,
    runtime: &Runtime,
    session_id: &str,
    connection_id: &str,
    engine: &EngineConfig,
    container_id: &str,
    tail: u64,
    timestamps: bool,
) -> Result<(), String> {
    if !ssh.has_warm_sudo(connection_id) {
        return Err(
            "Sudo mode is enabled but the sudo timestamp is not warmed. \
             Refresh the container list, then retry."
                .to_string(),
        );
    }
    if runtime.block_on(ssh.session_read_only(session_id))? {
        return Err(
            "Sudo log streaming is disabled by the read-only connection setting".to_string(),
        );
    }
    let approval = logs_stream_approval_command(engine, container_id, tail, timestamps)?;
    runtime.block_on(ssh.ensure_sudo_allowed(session_id, &approval))?;
    Ok(())
}
