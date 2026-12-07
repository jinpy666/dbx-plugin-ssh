//! 资源删除（`docker/resources/remove`）的审计落盘。与 `docker/action`
//! 的审计同一账本形状，但 tool 名独立，便于按操作面过滤。意图行先落盘
//! （sidecar 在执行前崩溃也能追溯），失败补一行带错误详情。

use std::path::Path;

use crate::audit_log;

fn append(
    data_dir: &Path,
    tool: &str,
    command: &str,
    outcome: audit_log::EntryOutcome,
    error: Option<&str>,
    duration_ms: u64,
) {
    let ts_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default();
    let entry = audit_log::AuditEntry {
        ts_ms,
        tool: tool.to_string(),
        connection_id: String::new(),
        gate: audit_log::GateOutcome::Pass,
        approval: audit_log::ApprovalTrail::None,
        outcome,
        exit_code: None,
        duration_ms,
        mode: audit_log::ExecMode::Stdio,
        command: Some(command.to_string()),
        output: None,
        error: error.map(|value| value.chars().take(256).collect()),
    };
    if let Err(error) = audit_log::append(data_dir, &entry) {
        eprintln!("[docker] audit append failed: {error}");
    }
}

pub fn intent(data_dir: &Path, tool: &str, command: &str) {
    append(
        data_dir,
        tool,
        command,
        audit_log::EntryOutcome::Ok,
        None,
        0,
    );
}

pub fn failure(data_dir: &Path, tool: &str, command: &str, error: &str, duration_ms: u64) {
    append(
        data_dir,
        tool,
        command,
        audit_log::EntryOutcome::Error,
        Some(error),
        duration_ms,
    );
}
