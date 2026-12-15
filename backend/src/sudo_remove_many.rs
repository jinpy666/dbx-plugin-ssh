//! `sudo/removeMany`：一次 RPC 批量递归删除，Quick Sudo 认证只发生一次。
//!
//! 与 sudo_fs 的 mkdir/remove/remove_all 同族，但 sudo_fs.rs 冻结行数，故
//! 独立成文件；规划逻辑复用 `crate::delete_plan`（归一/去重/祖先折叠/分片
//! /`rm -rf` 拼装），命令红线与 sudo_fs 相同：路径逐个 `shell_quote`、
//! `--` 永远在路径之前。执行入口 `run` 照 `ssh/transfer_rpc.rs` 模式解包
//! 参数，分派表保持每方法一行。
//!
//! 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）。

use std::sync::Arc;

use serde_json::{json, Value};

use crate::delete_plan::{
    build_rm_rf_command, chunk_delete_paths, normalize_delete_paths, parse_delete_paths,
};
use crate::ssh::SshRuntime;
use crate::sudo_fs::{remove_all, sudo_exec};

/// 批量 `rm -rf` 单片的预算（与 `sftp/deleteMany` 的 300 秒对齐；per-path
/// `remove_all` 归因沿用 `remove_all` 自身的写预算）。
const TIMEOUT_DELETE_SECS: u64 = 300;

/// `sudo_exec` 的远端命令非零退出错误前缀（由 `sudo_fs::sudo_exec` 统一
/// 构造）。只有以它开头的错误才是「这一片/这一项 rm 失败」，其余（会话
/// 不存在、只读、Quick Sudo 未启用、通道/认证/超时等）是基础设施错误，
/// 必须作为顶层 `Err` 返回而不是记进逐项 `failed`。
const COMMAND_EXIT_PREFIX: &str = "sudo command exited ";

/// 非零退出的输出里出现这些 sudo 自身/认证失败文案时，不是单项 `rm` 失败，
/// 而是「sudo 不可用/凭据缺失」类基础设施错误，必须顶层返回。
const AUTH_FAILURE_HINTS: &[&str] = &[
    "sudo: a password is required",
    "sudo: no password was provided",
    "sudo: a terminal is required to read the password",
    "incorrect password attempts",
    "sudo: command not found",
];

fn is_item_command_failure(error: &str) -> bool {
    error.starts_with(COMMAND_EXIT_PREFIX)
        && !AUTH_FAILURE_HINTS.iter().any(|hint| error.contains(hint))
}

/// 批量递归删除：去重/祖先折叠后按 128 项分片，每片一次 `rm -rf -- ...`。
/// 入口先过写门禁（`ensure_writable`：会话存在且非只读）。某片 `rm` 非零
/// 退出时逐项 `remove_all` 归因——`rm -rf` 的 `-f` 对已不存在的路径仍
/// 成功，无需存在性预检；基础设施错误立即中止并顶层返回，不吞成 failed。
/// 返回 `{ deleted, failed }`。
pub(crate) async fn remove_many(
    runtime: &SshRuntime,
    session_id: &str,
    paths: &[String],
) -> Result<Value, String> {
    runtime.ensure_writable(session_id).await?;
    let paths = normalize_delete_paths(paths)?;
    let mut deleted: Vec<String> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    for chunk in chunk_delete_paths(&paths) {
        match sudo_exec(
            runtime,
            session_id,
            &build_rm_rf_command(&chunk),
            TIMEOUT_DELETE_SECS,
        )
        .await
        {
            Ok(_) => {
                deleted.extend(chunk);
                continue;
            }
            Err(error) if is_item_command_failure(&error) => {}
            Err(error) => return Err(error),
        }
        for path in chunk {
            match remove_all(runtime, session_id, &path).await {
                Ok(()) => deleted.push(path),
                Err(error) if is_item_command_failure(&error) => {
                    failed.push(json!({ "path": path, "error": error }));
                }
                Err(error) => return Err(error),
            }
        }
    }
    Ok(json!({ "deleted": deleted, "failed": failed }))
}

/// 工作台 `sudo/removeMany` 分派臂入口：解包参数 + block_on（模式照
/// `ssh/transfer_rpc.rs`——分派表保持每方法一行，参数解包住实现旁边）。
pub(crate) fn run(
    ssh: &Arc<SshRuntime>,
    runtime: &tokio::runtime::Runtime,
    params: &Value,
) -> Result<Value, String> {
    let session_id = crate::required_string(params, "sessionId")?;
    let paths = parse_delete_paths(params)?;
    runtime.block_on(remove_many(ssh, session_id, &paths))
}

#[cfg(test)]
mod tests {
    use super::is_item_command_failure;

    #[test]
    fn classifies_item_rm_failures_vs_infrastructure_errors() {
        assert!(is_item_command_failure(
            "sudo command exited 1: rm: cannot remove '/x': Permission denied"
        ));
        // 基础设施/认证错误不能被当成单项 rm 失败吞掉。
        assert!(!is_item_command_failure(
            "SSH session was not found or expired"
        ));
        assert!(!is_item_command_failure(
            "Write/terminal operation is disabled by the read-only connection setting"
        ));
        assert!(!is_item_command_failure(
            "Quick Sudo is disabled for this connection"
        ));
        assert!(!is_item_command_failure(
            "Sudo execution is disabled by the read-only connection setting"
        ));
        // 非零退出但输出是 sudo 自身的凭据/可用性错误 → 仍是基础设施错误。
        assert!(!is_item_command_failure(
            "sudo command exited 1: sudo: a password is required"
        ));
        assert!(!is_item_command_failure(
            "sudo command exited 1: sudo: a terminal is required to read the password"
        ));
        assert!(!is_item_command_failure(
            "sudo command exited 1: sudo: 3 incorrect password attempts"
        ));
        assert!(!is_item_command_failure(
            "sudo command exited 127: sudo: command not found"
        ));
    }
}
