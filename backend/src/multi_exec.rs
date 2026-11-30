//! `ssh_multi_exec` 的纯逻辑（IMPL_PLAN_NETCATTY A2-T3）：targets 归一化、
//! 保序去重、上限校验与命令文本门禁。零 I/O，单测见本文件 tests。

use std::sync::Arc;

use dbx_plugin_sdk::PluginEmitter;
use serde_json::{json, Value};

use crate::ssh::SshRuntime;

/// Parallel aggregate cap (IMPL_PLAN §1.1: parallel 上限 10 目标).
pub const MULTI_EXEC_MAX_TARGETS: usize = 10;

/// One normalized multi-exec target: the raw selector text the caller sent
/// plus the resolved registry identity the row reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetRef {
    pub raw: String,
    pub connection_id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
}

/// Validates count/ordering on the RAW selector list: 1–10 entries, no
/// empty strings, duplicates removed preserving first occurrence. Registry
/// resolution happens per target in the handler (async), so this stays
/// pure over the raw strings.
pub fn normalize_targets(raw: &[String]) -> Result<Vec<String>, String> {
    if raw.is_empty() {
        return Err("targets must contain at least one connection reference".to_string());
    }
    if raw.len() > MULTI_EXEC_MAX_TARGETS {
        return Err(format!(
            "targets is capped at {MULTI_EXEC_MAX_TARGETS}; got {}",
            raw.len()
        ));
    }
    let mut seen = std::collections::HashSet::new();
    let mut unique = Vec::with_capacity(raw.len());
    for target in raw {
        if target.trim().is_empty() {
            return Err("targets must be non-empty strings".to_string());
        }
        if seen.insert(target.as_str()) {
            unique.push(target.clone());
        }
    }
    Ok(unique)
}

/// Command-text gate shared by every target of one multi-exec call
/// (arguments-only checks; the per-connection read-only flag is enforced
/// per dial in the handler). Mirrors the `ssh_exec` gate: destructive
/// commands need `confirmDestructive` and are refused outright on
/// read-only; no sudo — escalation goes through single-target
/// `ssh_exec_sudo`, so any `sudo …` command is refused here outright.
pub fn command_gate(
    command: &str,
    read_only: bool,
    confirm_destructive: bool,
) -> Result<(), String> {
    use crate::mcp_safety::{assess_command, runs_under_sudo, CommandRisk};
    if runs_under_sudo(command) {
        return Err(
            "ssh_multi_exec does not run privileged commands; use single-target \
             ssh_exec_sudo for escalation"
                .to_string(),
        );
    }
    match assess_command(command) {
        CommandRisk::Destructive(reason) if read_only => Err(format!(
            "Refused on read-only connection ({reason}): {command}"
        )),
        CommandRisk::Destructive(reason) => {
            if confirm_destructive {
                Ok(())
            } else {
                Err(format!(
                    "Command looks destructive ({reason}): {command}. \
                     Retry with confirmDestructive: true if this is intended."
                ))
            }
        }
        CommandRisk::Unknown if read_only => Err(format!(
            "Connection is read-only and the command is not recognized as read-only: \
             {command}. Only inspection commands pass."
        )),
        _ => Ok(()),
    }
}

/// Builds the per-target resolved identity from a registry `StoredConnection`
/// payload (subset of fields the result row reports). Pure over JSON so
/// tests avoid the registry.
pub fn target_from_connection(raw: &str, connection: &Value) -> Option<TargetRef> {
    let id = connection.get("id").and_then(Value::as_str)?;
    let host = connection.get("host").and_then(Value::as_str)?;
    let username = connection.get("username").and_then(Value::as_str)?;
    let port = connection
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|value| u16::try_from(value).ok())
        .unwrap_or(22);
    Some(TargetRef {
        raw: raw.to_string(),
        connection_id: id.to_string(),
        host: host.to_string(),
        port,
        username: username.to_string(),
    })
}

/// 批量执行的单路输出上限（合并 stdout+stderr，与 `exec_plain` 同源）。
pub const MULTI_EXEC_MAX_OUTPUT_BYTES: usize = 64 * 1024;

/// 并发波次宽度：默认 2，clamp 1..=4（避免一次拉满远端连接）。
pub fn normalize_parallel(requested: Option<u64>) -> usize {
    requested.unwrap_or(2).clamp(1, 4) as usize
}

/// 单目标命令超时：默认 30s，clamp 5..=600。
pub fn normalize_timeout_secs(requested: Option<u64>) -> u64 {
    requested.unwrap_or(30).clamp(5, 600)
}

/// 在 UTF-8 字符边界截断输出；返回 (文本, 是否截断)。
pub fn truncate_output(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

/// 逐目标进度事件（可选）：带回 `requestId`，工作台据此在聚合 RPC 返回前
/// 先渲染已完成的目标；没有 requestId 的旧调用不产生事件。
fn emit_run(emitter: Option<&PluginEmitter>, request_id: Option<&str>, run: &Value) {
    let (Some(emitter), Some(request_id)) = (emitter, request_id) else {
        return;
    };
    if let Err(error) = emitter.event(
        "ssh/multi-exec/progress",
        json!({ "requestId": request_id, "run": run }),
    ) {
        eprintln!("[ssh-multi-exec] progress event failed: {}", error.message);
    }
}

/// `ssh/multi-exec` 的执行体：先逐目标过门禁，再按波次并发执行。
/// 结果按调用方 targets 顺序回填；`stopOnError` 只阻止下一波启动。
#[allow(clippy::too_many_arguments)]
pub async fn run_aggregate(
    ssh: Arc<SshRuntime>,
    targets: Vec<String>,
    command: String,
    parallel: usize,
    timeout_secs: u64,
    confirm_destructive: bool,
    stop_on_error: bool,
    request_id: Option<String>,
    emitter: Option<&PluginEmitter>,
) -> Result<Value, String> {
    let mut rows: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    let mut stopped_early = false;
    // Gate evaluation happens inside each wave: a target that fails the gate
    // (or has no live session) must not prevent its wave peers from running.
    // `stopOnError` then only blocks the *next* wave, matching the protocol.
    'waves: for wave in targets.chunks(parallel.max(1)) {
        let mut executable = Vec::new();
        let mut wave_failed = false;
        for connection_id in wave {
            match ssh.connection_read_only(connection_id).await {
                Ok(read_only) => match command_gate(&command, read_only, confirm_destructive) {
                    Ok(()) => executable.push(connection_id.clone()),
                    Err(error) => {
                        wave_failed = true;
                        let row = json!({
                            "connectionId": connection_id,
                            "success": false,
                            "error": error,
                            "durationMs": 0,
                        });
                        emit_run(emitter, request_id.as_deref(), &row);
                        rows.insert(connection_id.clone(), row);
                    }
                },
                Err(error) => {
                    wave_failed = true;
                    let row = json!({
                        "connectionId": connection_id,
                        "success": false,
                        "error": error,
                        "durationMs": 0,
                    });
                    emit_run(emitter, request_id.as_deref(), &row);
                    rows.insert(connection_id.clone(), row);
                }
            }
        }

        if !executable.is_empty() {
            let mut set = tokio::task::JoinSet::new();
            for connection_id in executable {
                let ssh = Arc::clone(&ssh);
                let command = command.clone();
                set.spawn(async move {
                    let started = std::time::Instant::now();
                    let outcome = ssh
                        .exec_on_live_connection(
                            &connection_id,
                            &command,
                            timeout_secs,
                            confirm_destructive,
                        )
                        .await;
                    (connection_id, outcome, started.elapsed().as_millis() as u64)
                });
            }
            while let Some(joined) = set.join_next().await {
                match joined {
                    Ok((connection_id, outcome, duration_ms)) => {
                        let row = match outcome {
                            Ok((output, exit_code, _)) => {
                                let (output, truncated) =
                                    truncate_output(&output, MULTI_EXEC_MAX_OUTPUT_BYTES);
                                json!({
                                    "connectionId": connection_id.clone(),
                                    "success": true,
                                    "exitCode": exit_code,
                                    "output": output,
                                    "truncated": truncated,
                                    "durationMs": duration_ms,
                                })
                            }
                            Err(error) => {
                                wave_failed = true;
                                json!({
                                    "connectionId": connection_id.clone(),
                                    "success": false,
                                    "error": error,
                                    "durationMs": duration_ms,
                                })
                            }
                        };
                        emit_run(emitter, request_id.as_deref(), &row);
                        rows.insert(connection_id, row);
                    }
                    Err(error) => {
                        wave_failed = true;
                        eprintln!("[ssh-multi-exec] task join failed: {error}");
                    }
                }
            }
        }

        if wave_failed && stop_on_error {
            stopped_early = true;
            break 'waves;
        }
    }

    let runs = targets
        .into_iter()
        .filter_map(|connection_id| rows.remove(&connection_id))
        .collect::<Vec<_>>();
    Ok(json!({ "runs": runs, "stoppedEarly": stopped_early }))
}

/// `ssh/multi-exec` 的请求解析 + 执行入口（main.rs 只保留路由分发）。
pub async fn handle_request(
    ssh: Arc<SshRuntime>,
    params: Value,
    emitter: &PluginEmitter,
) -> Result<Value, String> {
    let raw_targets = params
        .get("targets")
        .and_then(Value::as_array)
        .ok_or("targets must be an array of 1-10 connection ids")?
        .iter()
        .map(|value| {
            value
                .as_str()
                .map(str::to_string)
                .filter(|text| !text.is_empty())
                .ok_or_else(|| "targets must be non-empty strings".to_string())
        })
        .collect::<Result<Vec<String>, String>>()?;
    let targets = normalize_targets(&raw_targets)?;
    let command = params
        .get("command")
        .and_then(Value::as_str)
        .ok_or("command is required")?
        .trim()
        .to_string();
    if command.is_empty() {
        return Err("command must be non-empty".to_string());
    }
    if command.len() > 8192 {
        return Err("command is capped at 8192 bytes".to_string());
    }
    let parallel = normalize_parallel(params.get("parallel").and_then(Value::as_u64));
    let timeout_secs = normalize_timeout_secs(params.get("timeoutSecs").and_then(Value::as_u64));
    let confirm = params
        .get("confirmDestructive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let stop_on_error = params
        .get("stopOnError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let request_id = params
        .get("requestId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .map(str::to_string);
    run_aggregate(
        ssh,
        targets,
        command,
        parallel,
        timeout_secs,
        confirm,
        stop_on_error,
        request_id,
        Some(emitter),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raws(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    // —— A2-T3：targets 归一化 / 去重 / 上限 ——

    #[test]
    fn targets_dedupe_preserving_first_occurrence() {
        let normalized = normalize_targets(&raws(&["b", "a", "b", "c", "a"])).unwrap();
        assert_eq!(normalized, raws(&["b", "a", "c"]));
    }

    #[test]
    fn targets_reject_empty_and_oversize() {
        assert!(normalize_targets(&raws(&[])).is_err());
        assert!(normalize_targets(&raws(&["a", ""])).is_err());
        assert!(normalize_targets(&raws(&["a", "  "])).is_err());
        let too_many: Vec<String> = (0..11).map(|index| format!("t{index}")).collect();
        let error = normalize_targets(&too_many).unwrap_err();
        assert!(error.contains("capped at 10"), "{error}");
        // 10 targets pass.
        let exactly_ten: Vec<String> = (0..10).map(|index| format!("t{index}")).collect();
        assert_eq!(normalize_targets(&exactly_ten).unwrap().len(), 10);
    }

    // —— A2-T3：命令门禁 ——

    #[test]
    fn command_gate_blocks_sudo_altogether() {
        let error = command_gate("sudo systemctl restart nginx", false, false).unwrap_err();
        assert!(error.contains("ssh_exec_sudo"), "{error}");
        // sudo 检查先于灾难检查。
        assert!(command_gate("sudo rm -rf /", false, true).is_err());
    }

    #[test]
    fn command_gate_destructive_needs_confirmation_and_readonly_refuses() {
        assert!(command_gate("rm -rf /", false, false).is_err());
        assert!(command_gate("rm -rf /", false, true).is_ok());
        let error = command_gate("rm -rf /", true, true).unwrap_err();
        assert!(error.contains("read-only"), "{error}");
    }

    #[test]
    fn command_gate_readonly_unknown_and_plain_paths() {
        // 只读连接：非白名单命令拒绝，巡检命令放行。
        let error = command_gate("systemctl restart nginx", true, false).unwrap_err();
        assert!(error.contains("read-only"), "{error}");
        assert!(command_gate("df -h", true, false).is_ok());
        // 可写连接：写类（Unknown）直接放行。
        assert!(command_gate("systemctl restart nginx", false, false).is_ok());
    }

    #[test]
    fn normalize_parallel_and_timeout_clamp() {
        assert_eq!(normalize_parallel(None), 2);
        assert_eq!(normalize_parallel(Some(0)), 1);
        assert_eq!(normalize_parallel(Some(99)), 4);
        assert_eq!(normalize_timeout_secs(None), 30);
        assert_eq!(normalize_timeout_secs(Some(1)), 5);
        assert_eq!(normalize_timeout_secs(Some(99_999)), 600);
    }

    #[test]
    fn truncate_output_respects_char_boundaries() {
        assert_eq!(truncate_output("abc", 10), ("abc".to_string(), false));
        assert_eq!(truncate_output("abcdef", 3), ("abc".to_string(), true));
        // 中文占 3 字节：上限 4 只能落在第一个字符之后。
        let (text, truncated) = truncate_output("中文", 4);
        assert_eq!(text, "中");
        assert!(truncated);
        assert_eq!(truncate_output("", 0), (String::new(), false));
    }

    #[test]
    fn target_row_extracts_registry_identity() {
        let row = target_from_connection(
            "web-01",
            &serde_json::json!({ "id": "conn-9", "host": "web.local",
                                 "port": 2222, "username": "ops" }),
        )
        .unwrap();
        assert_eq!(row.connection_id, "conn-9");
        assert_eq!(row.raw, "web-01");
        assert_eq!(row.host, "web.local");
        assert_eq!(row.port, 2222);
        assert_eq!(row.username, "ops");
        // 缺字段/非法端口按 None 处理，handler 报该目标失败。
        assert!(target_from_connection("x", &serde_json::json!({ "host": "h" })).is_none());
    }
}
