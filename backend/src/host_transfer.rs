//! 跨主机 SFTP 互传的纯规划层（DESIGN_MONITOR_PANEL §13）。
//!
//! 这里只做无 IO 的校验与命名：请求参数、绝对路径/`..` 拒绝、目标拼接、
//! 临时件路径、失败摘要与状态迁移。真正的双端泵在 `ssh/host_transfer.rs`，
//! 单测不依赖 SSH/SFTP。

use serde_json::{json, Value};

use crate::model::normalize_remote_path;

/// 单条远端路径上限（与常见 SFTP 实现一致，防止超长路径打爆命令/包）。
pub const MAX_RELAY_PATH_LEN: usize = 4096;
/// 失败摘要内联上限（与 `sftp_tree` 同口径）。
pub const RELAY_FAILURE_INLINE_LIMIT: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayRequest {
    pub source_connection_id: String,
    pub source_path: String,
    pub target_connection_id: String,
    pub target_dir: String,
    pub overwrite: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl RelayStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "queued" => Some(Self::Queued),
            "running" => Some(Self::Running),
            "completed" => Some(Self::Completed),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayFailure {
    pub path: String,
    pub error: String,
}

/// 取必填字符串参数并 trim；空串/纯空白按缺失处理（relay 请求参数）。
pub fn required_param<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{key} is required"))
}

/// 单文件复制的失败结果。
///
/// 取消时携带已写入的字节数：临时件虽然会被删除，但“已走多远”是用户对
/// 取消任务的预期，终态进度不应回跳到上一个文件边界。其他失败只统计已提交
/// 的文件（`copied = 0`），避免把已删除的 `.part` 算成进度。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayCopyFailure {
    pub message: String,
    pub copied: u64,
    pub cancelled: bool,
}

impl RelayCopyFailure {
    pub fn failed(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            copied: 0,
            cancelled: false,
        }
    }

    /// 复制中断：取消保留已写字节，读写/提交失败归零并给出错误信息。
    pub fn copy_error(message: String, copied: u64, cancelled: bool) -> Self {
        Self {
            message,
            copied: if cancelled { copied } else { 0 },
            cancelled,
        }
    }
}

fn validate_absolute(path: &str, label: &str) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(format!("{label} is required"));
    }
    if trimmed.len() > MAX_RELAY_PATH_LEN {
        return Err(format!("{label} exceeds {MAX_RELAY_PATH_LEN} bytes"));
    }
    if trimmed.contains('\0') {
        return Err(format!("{label} contains a NUL byte"));
    }
    if !trimmed.starts_with('/') {
        return Err(format!("{label} must be an absolute remote path"));
    }
    if trimmed.split('/').any(|component| component == "..") {
        return Err(format!("{label} must not contain `..` segments"));
    }
    normalize_remote_path(trimmed)
}

/// 请求级校验：连接不同、源路径非根、目标目录可归一。
pub fn validate_relay_request(request: &RelayRequest) -> Result<(), String> {
    if request.source_connection_id.trim().is_empty() {
        return Err("sourceConnectionId is required".to_string());
    }
    if request.target_connection_id.trim().is_empty() {
        return Err("targetConnectionId is required".to_string());
    }
    if request.source_connection_id == request.target_connection_id {
        return Err(
            "source and target connections must differ; use sftp/copy for same-host copies"
                .to_string(),
        );
    }
    let source = validate_absolute(&request.source_path, "sourcePath")?;
    if source == "/" {
        return Err("sourcePath cannot be the remote root".to_string());
    }
    validate_absolute(&request.target_dir, "targetDir")?;
    Ok(())
}

/// 校验并归一化请求路径。
///
/// 扫描与目标拼接都用归一化后的值：`/srv/app/` 与 `/srv//app` 必须和
/// `/srv/app` 产生同样的根前缀，否则 `strip_prefix` 失败会把文件退回
/// 本机下载用的净化相对名（`a.` → `a`），静默改名甚至覆盖同名文件。
pub fn normalized_relay_request(request: &RelayRequest) -> Result<RelayRequest, String> {
    validate_relay_request(request)?;
    Ok(RelayRequest {
        source_path: validate_absolute(&request.source_path, "sourcePath")?,
        target_dir: validate_absolute(&request.target_dir, "targetDir")?,
        ..request.clone()
    })
}

/// 源路径的最后一段（文件/目录名）。根路径没有基名。
pub fn relay_basename(source_path: &str) -> Result<&str, String> {
    let trimmed = source_path.trim().trim_end_matches('/');
    trimmed
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .ok_or_else(|| "sourcePath has no file name".to_string())
}

/// 目标落点：`<targetDir>/<源 basename>`（与 `sftp/copy` 的 toDir 语义一致）。
pub fn relay_target_path(target_dir: &str, source_path: &str) -> Result<String, String> {
    let name = relay_basename(source_path)?;
    let dir = validate_absolute(target_dir, "targetDir")?;
    Ok(if dir == "/" {
        format!("/{name}")
    } else {
        format!("{dir}/{name}")
    })
}

/// 同目录临时件/备份名：同任务不同文件用 index 去重，绝不等于最终路径。
pub fn relay_temp_path(
    target: &str,
    task_id: &str,
    index: usize,
) -> Result<(String, String), String> {
    let (dir, name) = target
        .rsplit_once('/')
        .ok_or_else(|| "target path must be absolute".to_string())?;
    if name.is_empty() {
        return Err("target path has no file name".to_string());
    }
    let dir = if dir.is_empty() { "/" } else { dir };
    let stem = format!(".dbx-relay-{task_id}-{index}");
    Ok((
        if dir == "/" {
            format!("/{stem}.part")
        } else {
            format!("{dir}/{stem}.part")
        },
        if dir == "/" {
            format!("/{stem}.bak")
        } else {
            format!("{dir}/{stem}.bak")
        },
    ))
}

/// 历史行是否属于跨主机互传：落盘时 `direction` 固定写 `"relay"`，
/// 而 `kind` 是源对象类型（`file` / `dir`），不能拿来当任务族标识。
pub fn is_relay_history_row(row: &Value) -> bool {
    row.get("direction").and_then(Value::as_str) == Some("relay")
}

/// 把扫描器的 JSON 失败行转成 relay 失败摘要行，保证“扫描跳过”不被静默吞掉。
pub fn relay_failures_from_scan(failures: &[Value]) -> Vec<RelayFailure> {
    failures
        .iter()
        .filter_map(|failure| {
            Some(RelayFailure {
                path: failure.get("path")?.as_str()?.to_string(),
                error: failure.get("error")?.as_str()?.to_string(),
            })
        })
        .collect()
}

/// 用进程内活动任务覆盖持久历史里的同一 taskId。
///
/// `load_history` 会把所有 `running`/`queued` 行降级成“sidecar 重启失败”，
/// 但正在跑的任务也有一条 queued 落盘行；历史查询若不覆盖，会把活动任务
/// 误报成 failed。这里只覆盖活任务确实报告过的字段，并清掉降级时写入的
/// `error`/`finishedAt`。
pub fn overlay_relay_live_rows(mut rows: Vec<Value>, live: &[Value]) -> Vec<Value> {
    use std::collections::HashMap;
    let live_by_id: HashMap<&str, &Value> = live
        .iter()
        .filter_map(|row| {
            row.get("taskId")
                .and_then(Value::as_str)
                .map(|task_id| (task_id, row))
        })
        .collect();
    for row in &mut rows {
        let Some(task_id) = row
            .get("taskId")
            .and_then(Value::as_str)
            .map(str::to_string)
        else {
            continue;
        };
        let Some(live_row) = live_by_id.get(task_id.as_str()) else {
            continue;
        };
        let Some(target) = row.as_object_mut() else {
            continue;
        };
        for key in [
            "status",
            "fileName",
            "size",
            "transferred",
            "finishedAt",
            "failed",
            "failedCount",
        ] {
            match live_row.get(key) {
                Some(value) => {
                    target.insert(key.to_string(), value.clone());
                }
                None => {
                    target.remove(key);
                }
            }
        }
        match live_row.get("error") {
            Some(value) => {
                target.insert("error".to_string(), value.clone());
            }
            None => {
                target.remove("error");
            }
        }
    }
    rows
}

/// 失败摘要：内联最多 50 条，完整计数独立返回（对齐 `sftp_tree`）。
pub fn failure_summary(rows: Vec<RelayFailure>) -> Value {
    let total = rows.len();
    let inline = rows
        .into_iter()
        .take(RELAY_FAILURE_INLINE_LIMIT)
        .map(|failure| json!({ "path": failure.path, "error": failure.error }))
        .collect::<Vec<_>>();
    json!({ "failed": inline, "failedCount": total })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> RelayRequest {
        RelayRequest {
            source_connection_id: "src".into(),
            source_path: "/srv/app".into(),
            target_connection_id: "dst".into(),
            target_dir: "/backup".into(),
            overwrite: false,
        }
    }

    #[test]
    fn normalized_request_strips_redundant_slashes_for_the_walk() {
        let mut req = request();
        req.source_path = " /srv//app/ ".into();
        req.target_dir = "/backup//".into();
        let normalized = normalized_relay_request(&req).unwrap();
        assert_eq!(normalized.source_path, "/srv/app");
        assert_eq!(normalized.target_dir, "/backup");
        assert_eq!(normalized.overwrite, req.overwrite);

        let mut root = request();
        root.source_path = "/".into();
        assert!(normalized_relay_request(&root).is_err());

        let mut escape = request();
        escape.source_path = "/srv/../etc".into();
        assert!(normalized_relay_request(&escape).is_err());
    }

    #[test]
    fn rejects_same_connection_and_bad_paths() {
        let mut same = request();
        same.target_connection_id = "src".into();
        assert!(validate_relay_request(&same)
            .unwrap_err()
            .contains("must differ"));

        for bad in ["", "relative/path", "/srv/../etc", "/srv/\0x"] {
            let mut req = request();
            req.source_path = bad.into();
            assert!(
                validate_relay_request(&req).is_err(),
                "path {bad:?} must fail"
            );
        }

        let mut root = request();
        root.source_path = "/".into();
        assert!(validate_relay_request(&root)
            .unwrap_err()
            .contains("remote root"));

        let mut relative_target = request();
        relative_target.target_dir = "backup".into();
        assert!(validate_relay_request(&relative_target).is_err());
    }

    #[test]
    fn accepts_normalized_paths_and_strips_trailing_slashes() {
        let mut req = request();
        req.source_path = "/srv//app/".into();
        req.target_dir = "/backup//".into();
        validate_relay_request(&req).unwrap();
        assert_eq!(relay_basename(&req.source_path).unwrap(), "app");
        assert_eq!(
            relay_target_path(&req.target_dir, &req.source_path).unwrap(),
            "/backup/app"
        );
        assert_eq!(relay_target_path("/", "/srv/app").unwrap(), "/app");
    }

    #[test]
    fn temp_paths_stay_in_the_target_directory_and_are_unique() {
        let target = "/backup/app.tar";
        let (part0, bak0) = relay_temp_path(target, "task", 0).unwrap();
        let (part1, _) = relay_temp_path(target, "task", 1).unwrap();
        assert_eq!(part0, "/backup/.dbx-relay-task-0.part");
        assert_eq!(bak0, "/backup/.dbx-relay-task-0.bak");
        assert_ne!(part0, part1);
        assert_ne!(part0, target);
        assert_eq!(
            relay_temp_path("/rootfile", "t", 0).unwrap().0,
            "/.dbx-relay-t-0.part"
        );
    }

    #[test]
    fn failure_summary_caps_inline_rows_but_keeps_the_count() {
        let rows = (0..60)
            .map(|index| RelayFailure {
                path: format!("/f{index}"),
                error: "denied".into(),
            })
            .collect();
        let summary = failure_summary(rows);
        assert_eq!(
            summary["failed"].as_array().unwrap().len(),
            RELAY_FAILURE_INLINE_LIMIT
        );
        assert_eq!(summary["failedCount"], 60);
    }

    #[test]
    fn relay_history_rows_are_identified_by_direction_not_kind() {
        assert!(is_relay_history_row(&json!({
            "taskId": "t1", "direction": "relay", "kind": "dir", "status": "completed"
        })));
        assert!(is_relay_history_row(&json!({
            "taskId": "t2", "direction": "relay", "kind": "file", "status": "failed"
        })));
        assert!(!is_relay_history_row(&json!({
            "taskId": "u1", "direction": "upload", "kind": "file", "status": "completed"
        })));
        assert!(!is_relay_history_row(&json!({ "taskId": "x" })));
    }

    #[test]
    fn scan_failures_become_relay_failure_rows() {
        let converted = relay_failures_from_scan(&[
            json!({ "path": "big.bin", "error": "too large" }),
            json!({ "error": "missing path" }),
        ]);
        assert_eq!(converted.len(), 1);
        assert_eq!(converted[0].path, "big.bin");
        assert_eq!(converted[0].error, "too large");
    }

    #[test]
    fn live_relay_rows_override_the_restart_downgrade() {
        let persisted = vec![json!({
            "taskId": "relay-1", "direction": "relay", "kind": "dir",
            "status": "failed", "transferred": 0, "fileName": "",
            "finishedAt": null,
            "error": "Transfer was interrupted by a sidecar restart",
        })];
        let live = vec![json!({
            "taskId": "relay-1", "status": "running", "transferred": 4096,
            "fileName": "app.bin",
        })];
        let merged = overlay_relay_live_rows(persisted, &live);
        assert_eq!(merged[0]["status"], "running");
        assert_eq!(merged[0]["transferred"], 4096);
        assert_eq!(merged[0]["fileName"], "app.bin");
        assert!(
            merged[0].get("error").is_none(),
            "stale restart error cleared"
        );
        assert_eq!(merged[0]["kind"], "dir", "source kind preserved");
        assert_eq!(merged[0]["direction"], "relay");

        // Rows without a live counterpart keep the restart downgrade.
        let only = overlay_relay_live_rows(merged, &[]);
        assert_eq!(only[0]["status"], "running");
    }

    #[test]
    fn cancelled_copy_keeps_partial_bytes_but_failed_copy_does_not() {
        let cancelled = RelayCopyFailure::copy_error("relay cancelled".into(), 4096, true);
        assert!(cancelled.cancelled);
        assert_eq!(cancelled.copied, 4096);

        let failed = RelayCopyFailure::copy_error("Relay write failed".into(), 4096, false);
        assert!(!failed.cancelled);
        assert_eq!(failed.copied, 0, "removed .part bytes are not progress");
        assert_eq!(RelayCopyFailure::failed("Target already exists").copied, 0);
    }

    #[test]
    fn terminal_statuses() {
        assert_eq!(RelayStatus::parse("running"), Some(RelayStatus::Running));
        assert_eq!(RelayStatus::parse("bogus"), None);
        assert!(RelayStatus::Completed.is_terminal());
        assert!(RelayStatus::Failed.is_terminal());
        assert!(RelayStatus::Cancelled.is_terminal());
        assert!(!RelayStatus::Queued.is_terminal());
        assert!(!RelayStatus::Running.is_terminal());
    }
}
