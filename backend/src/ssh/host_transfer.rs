//! 跨主机 SFTP 直传（DESIGN_MONITOR_PANEL §13 / `sftp/relay/*`）。
//!
//! 两端各自持有独立 SFTP 句柄；文件内容只在 sidecar 内从源 `File` 读入内存
//! 缓冲区再写入目标 `File`，全程不经 webview。会话锁只用于 open/create/
//! rename/remove 的短临界区，绝不跨块持有——互传不会锁死 SFTP 工作台，也
//! 不会让 A→B 与 B→A 两个任务互相等待。
//!
//! 目标端永远先写同目录 `.part` 临时件，成功后用既有 `commit_remote_file`
//! 原子提交；取消/失败清理临时件。目录遍历复用 `scan_remote_tree` 的上限与
//! 符号链接跳过语义。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::OwnedSemaphorePermit;

use super::relay_registry::MAX_RELAY_TASKS;
use super::transfer_paths::commit_remote_file;
use super::tree_fs::scan_remote_tree;
use super::*;
use crate::host_transfer::{
    failure_summary, is_relay_history_row, normalized_relay_request, overlay_relay_live_rows,
    relay_failures_from_scan, relay_target_path, relay_temp_path, required_param, RelayCopyFailure,
    RelayFailure, RelayRequest, RelayStatus,
};
use crate::progress_throttle::ProgressThrottle;
use crate::sftp_name::NameEncoding;
use crate::transfer_history;

const RELAY_CANCELLED: &str = "relay cancelled";

// 进度载荷字段全部来自协议契约；拆结构体只会把同一组参数搬来搬去。
#[allow(clippy::too_many_arguments)]
fn relay_progress(
    task_id: &str,
    source_connection_id: &str,
    target_connection_id: &str,
    file_name: &str,
    file_index: usize,
    file_count: usize,
    total_bytes: u64,
    transferred: u64,
    status: &str,
) -> Value {
    json!({
        "taskId": task_id,
        "kind": "relay",
        "direction": "relay",
        "sourceConnectionId": source_connection_id,
        "targetConnectionId": target_connection_id,
        "fileName": file_name,
        "fileIndex": file_index,
        "fileCount": file_count,
        "size": total_bytes,
        "transferred": transferred,
        "status": status,
    })
}

struct RelayJob {
    task_id: String,
    request: RelayRequest,
    kind: &'static str,
    target_root: String,
    dirs: Vec<String>,
    files: Vec<(String, String, u64)>,
    /// 扫描阶段跳过的条目（不可读目录、超限文件、非法名），必须进入失败汇总。
    scan_failures: Vec<RelayFailure>,
    total_bytes: u64,
    source_sftp: Arc<AsyncMutex<SftpSession>>,
    target_sftp: Arc<AsyncMutex<SftpSession>>,
    cancel: Arc<AtomicBool>,
    emitter: PluginEmitter,
    _permit: OwnedSemaphorePermit,
}

impl SshRuntime {
    /// `sftp/relay/start`：校验 → 解析两端会话 → 预检 → 登记 → 后台泵。
    pub async fn start_relay(
        self: &Arc<Self>,
        params: Value,
        emitter: &PluginEmitter,
    ) -> Result<Value, String> {
        let request = RelayRequest {
            source_connection_id: required_param(&params, "sourceConnectionId")?.to_string(),
            source_path: required_param(&params, "sourcePath")?.to_string(),
            target_connection_id: required_param(&params, "targetConnectionId")?.to_string(),
            target_dir: required_param(&params, "targetDir")?.to_string(),
            overwrite: params
                .get("overwrite")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        };
        let request = normalized_relay_request(&request)?;

        let source_session = self
            .session_id_for_connection(&request.source_connection_id)
            .await?;
        let target_session = self
            .session_id_for_connection(&request.target_connection_id)
            .await?;
        for (label, connection_id) in [
            ("source", request.source_connection_id.as_str()),
            ("target", request.target_connection_id.as_str()),
        ] {
            let encoding =
                crate::preferences::sftp_name_encoding_for(&self.data_dir, Some(connection_id));
            if encoding == NameEncoding::Latin1 {
                return Err(format!(
                    "Cross-host transfer does not support latin-1 name encoding yet ({label} connection)"
                ));
            }
        }
        self.ensure_writable(&target_session).await?;

        let Some(permit) = self.relays.try_acquire() else {
            return Err(format!("relay task limit reached ({MAX_RELAY_TASKS})"));
        };

        let source_sftp = self.sftp(&source_session).await?;
        let target_sftp = self.sftp(&target_session).await?;

        let metadata = source_sftp
            .lock()
            .await
            .symlink_metadata(request.source_path.clone())
            .await
            .map_err(|error| format!("Failed to stat source path: {error}"))?;
        if metadata.is_symlink() {
            return Err("Refusing to relay a symlink; send its target instead".to_string());
        }

        let (kind, target_root, dirs, files, scan_failures, total_bytes) = if metadata.is_dir() {
            let scan = scan_remote_tree(&source_sftp, &request.source_path).await?;
            let scan_failures = relay_failures_from_scan(&scan.failures);
            let target_root = relay_target_path(&request.target_dir, &request.source_path)?;
            let root_exists = target_sftp
                .lock()
                .await
                .metadata(target_root.clone())
                .await
                .is_ok();
            if root_exists && !request.overwrite {
                return Err(format!(
                    "Target folder already exists: {target_root}. Enable overwrite to merge"
                ));
            }
            // 目标端保留 wire 原字节名（不套本机下载用的净化规则），避免
            // 尾点/控制字符/反斜杠等合法 POSIX 名称被折叠后互相覆盖。
            let source_prefix = format!("{}/", request.source_path);
            let mut dirs = Vec::with_capacity(scan.dirs.len());
            for (index, relative) in scan.dirs.iter().enumerate() {
                let raw = scan
                    .raw_dirs
                    .get(index)
                    .map(String::as_str)
                    .unwrap_or(relative);
                dirs.push(format!("{target_root}/{raw}"));
            }
            let files = scan
                .files
                .iter()
                .map(|file| {
                    let raw_relative = file
                        .remote_path
                        .strip_prefix(&source_prefix)
                        .unwrap_or(&file.relative);
                    (
                        file.remote_path.clone(),
                        format!("{target_root}/{raw_relative}"),
                        file.size,
                    )
                })
                .collect::<Vec<_>>();
            (
                "dir",
                target_root,
                dirs,
                files,
                scan_failures,
                scan.total_bytes(),
            )
        } else {
            let size = metadata.size.unwrap_or(0);
            if size > MAX_TRANSFER_SIZE {
                return Err(format!(
                    "Source file exceeds the {} GiB transfer limit",
                    MAX_TRANSFER_SIZE / (1024 * 1024 * 1024)
                ));
            }
            let target = relay_target_path(&request.target_dir, &request.source_path)?;
            if !request.overwrite
                && target_sftp
                    .lock()
                    .await
                    .metadata(target.clone())
                    .await
                    .is_ok()
            {
                return Err(format!(
                    "Target already exists: {target}. Enable overwrite to replace it"
                ));
            }
            (
                "file",
                target.clone(),
                Vec::new(),
                vec![(request.source_path.clone(), target, size)],
                Vec::new(),
                size,
            )
        };

        let task_id = Uuid::new_v4().to_string();
        let started_at = unix_now_ms();
        let file_count = files.len();
        let file_name = files
            .first()
            .and_then(|(source, _, _)| source.rsplit('/').next().map(str::to_string))
            .unwrap_or_default();
        let row = json!({
            "taskId": task_id,
            "kind": kind,
            "sourceConnectionId": request.source_connection_id.clone(),
            "targetConnectionId": request.target_connection_id.clone(),
            "sourcePath": request.source_path.clone(),
            "targetDir": request.target_dir.clone(),
            "fileName": file_name,
            "size": total_bytes,
            "transferred": 0,
            "status": RelayStatus::Queued.as_str(),
            "startedAt": started_at,
            "files": file_count,
            "dirs": dirs.len(),
        });
        let cancel = Arc::new(AtomicBool::new(false));
        self.relays
            .insert(&task_id, row.clone(), Arc::clone(&cancel));
        self.record_relay_history(&row);

        let job = RelayJob {
            task_id: task_id.clone(),
            request: request.clone(),
            kind,
            target_root,
            dirs,
            files,
            scan_failures,
            total_bytes,
            source_sftp,
            target_sftp,
            cancel,
            emitter: emitter.clone(),
            _permit: permit,
        };
        let this = Arc::clone(self);
        tokio::spawn(async move {
            this.run_relay(job).await;
        });

        Ok(json!({
            "taskId": task_id,
            "kind": kind,
            "files": file_count,
            "dirs": row.get("dirs").cloned().unwrap_or(json!(0)),
            "totalBytes": total_bytes,
        }))
    }

    async fn run_relay(self: Arc<Self>, job: RelayJob) {
        self.relays.update(
            &job.task_id,
            json!({ "status": RelayStatus::Running.as_str() }),
        );
        let dir_failures = if job.kind == "dir" {
            match super::relay_dirs::ensure_relay_dirs(
                &job.target_sftp,
                &job.target_root,
                &job.dirs,
            )
            .await
            {
                Ok(failures) => failures,
                Err(error) => {
                    self.finish_relay(&job, RelayStatus::Failed, 0, None, Some(error), None);
                    return;
                }
            }
        } else {
            Vec::new()
        };

        // 空目录没有文件循环可观察取消标志；先把“启动后立刻取消”落成终态。
        if job.cancel.load(Ordering::Acquire) {
            self.finish_relay(&job, RelayStatus::Cancelled, 0, None, None, None);
            return;
        }

        let file_count = job.files.len();
        let mut transferred = 0u64;
        let mut failures: Vec<RelayFailure> = job.scan_failures.clone();
        failures.extend(dir_failures);
        let mut cancelled = false;
        // 终态事件要报告“实际中断在哪个文件”，而不是计划里的最后一个文件；
        // 目录任务取消时两者通常不同，前端会用它覆盖进度区文件名。
        let mut last_index: Option<usize> = None;
        // 直接借用计划列表：5 万文件的目录任务克隆一遍路径是纯浪费。
        for (index, (source_path, target_path, size)) in job.files.iter().enumerate() {
            if job.cancel.load(Ordering::Acquire) {
                cancelled = true;
                break;
            }
            let file_name = source_path.rsplit('/').next().unwrap_or("").to_string();
            last_index = Some(index);
            self.relays.update(
                &job.task_id,
                json!({
                    "fileName": file_name,
                    "transferred": transferred,
                }),
            );
            match self
                .relay_copy_file(
                    &job,
                    source_path,
                    target_path,
                    index,
                    file_count,
                    *size,
                    transferred,
                )
                .await
            {
                Ok(copied) => transferred += copied,
                Err(failure) if failure.cancelled => {
                    transferred += failure.copied;
                    cancelled = true;
                    break;
                }
                Err(failure) => {
                    failures.push(RelayFailure {
                        path: source_path.clone(),
                        error: failure.message,
                    });
                }
            }
            self.relays
                .update(&job.task_id, json!({ "transferred": transferred }));
        }

        let status = if cancelled {
            RelayStatus::Cancelled
        } else if failures.is_empty() {
            RelayStatus::Completed
        } else {
            RelayStatus::Failed
        };
        let summary = failure_summary(failures);
        let error =
            if status == RelayStatus::Failed && summary["failedCount"].as_u64().unwrap_or(0) > 0 {
                Some(format!(
                    "{} item(s) failed; see the transfer center for details",
                    summary["failedCount"]
                ))
            } else {
                None
            };
        self.finish_relay(&job, status, transferred, Some(summary), error, last_index);
    }

    #[allow(clippy::too_many_arguments)]
    async fn relay_copy_file(
        &self,
        job: &RelayJob,
        source_path: &str,
        target_path: &str,
        index: usize,
        file_count: usize,
        file_size: u64,
        base_transferred: u64,
    ) -> Result<u64, RelayCopyFailure> {
        let exists = job
            .target_sftp
            .lock()
            .await
            .metadata(target_path.to_string())
            .await
            .is_ok();
        if exists && !job.request.overwrite {
            return Err(RelayCopyFailure::failed(
                "Target already exists and overwrite is disabled",
            ));
        }
        let (temporary, backup) =
            relay_temp_path(target_path, &job.task_id, index).map_err(RelayCopyFailure::failed)?;
        let file_name = source_path.rsplit('/').next().unwrap_or("").to_string();
        let mut source = job
            .source_sftp
            .lock()
            .await
            .open(source_path.to_string())
            .await
            .map_err(|error| {
                RelayCopyFailure::failed(format!("Failed to open source file: {error}"))
            })?;
        let mut target = job
            .target_sftp
            .lock()
            .await
            .create(temporary.clone())
            .await
            .map_err(|error| {
                RelayCopyFailure::failed(format!("Failed to create target temp file: {error}"))
            })?;

        let mut buffer = vec![0_u8; TRANSFER_CHUNK_SIZE];
        let mut copied = 0u64;
        let mut throttle = ProgressThrottle::default();
        let outcome: Result<(), (String, bool)> = async {
            loop {
                if job.cancel.load(Ordering::Acquire) {
                    return Err((RELAY_CANCELLED.to_string(), true));
                }
                let read = source
                    .read(&mut buffer)
                    .await
                    .map_err(|error| (format!("Relay read failed: {error}"), false))?;
                if read == 0 {
                    break;
                }
                target
                    .write_all(&buffer[..read])
                    .await
                    .map_err(|error| (format!("Relay write failed: {error}"), false))?;
                copied += read as u64;
                let total_transferred = base_transferred + copied;
                if throttle.should_emit(file_size > 0 && copied >= file_size) {
                    let payload = relay_progress(
                        &job.task_id,
                        &job.request.source_connection_id,
                        &job.request.target_connection_id,
                        &file_name,
                        index,
                        file_count,
                        job.total_bytes,
                        total_transferred,
                        RelayStatus::Running.as_str(),
                    );
                    if let Err(error) = job.emitter.event("sftp/transfer/progress", payload) {
                        eprintln!("[sftp-relay] progress event failed: {}", error.message);
                    }
                    self.relays
                        .update(&job.task_id, json!({ "transferred": total_transferred }));
                }
            }
            target
                .flush()
                .await
                .map_err(|error| (format!("Relay flush failed: {error}"), false))?;
            Ok(())
        }
        .await;
        drop(target);
        drop(source);

        if let Err((message, cancelled)) = outcome {
            let _ = job.target_sftp.lock().await.remove_file(temporary).await;
            return Err(RelayCopyFailure::copy_error(message, copied, cancelled));
        }
        if let Err(error) =
            commit_remote_file(&job.target_sftp, &temporary, target_path, &backup).await
        {
            // commit 失败时 helper 按约定把临时件留给调用方清理；互传保证
            // “失败/取消不留 .part”，这里补最后一步。
            let _ = job.target_sftp.lock().await.remove_file(temporary).await;
            return Err(RelayCopyFailure::failed(error));
        }
        Ok(copied)
    }

    fn finish_relay(
        &self,
        job: &RelayJob,
        status: RelayStatus,
        transferred: u64,
        summary: Option<Value>,
        error: Option<String>,
        last_index: Option<usize>,
    ) {
        let mut patch = json!({
            "status": status.as_str(),
            "transferred": transferred,
            "finishedAt": unix_now_ms(),
        });
        if let Some(summary) = &summary {
            patch["failed"] = summary["failed"].clone();
            patch["failedCount"] = summary["failedCount"].clone();
        }
        if let Some(error) = &error {
            patch["error"] = json!(error);
        }
        self.relays.update(&job.task_id, patch.clone());
        if let Some(row) = self.relays.row(&job.task_id) {
            if let Ok(row) = row.lock() {
                self.record_relay_history(&row);
            }
        }
        let last_file = last_index
            .and_then(|index| job.files.get(index))
            .and_then(|(source, _, _)| source.rsplit('/').next())
            .unwrap_or("");
        let payload = relay_progress(
            &job.task_id,
            &job.request.source_connection_id,
            &job.request.target_connection_id,
            last_file,
            last_index.unwrap_or(0),
            job.files.len(),
            job.total_bytes,
            transferred,
            status.as_str(),
        );
        let _ = job.emitter.event("sftp/transfer/progress", payload);
    }

    fn record_relay_history(&self, row: &Value) {
        let mut record = row.clone();
        if let Some(object) = record.as_object_mut() {
            object.insert("sessionId".to_string(), json!(""));
            object.insert("direction".to_string(), json!("relay"));
            object.insert(
                "connectionId".to_string(),
                row.get("sourceConnectionId").cloned().unwrap_or_default(),
            );
        }
        if let Err(error) = transfer_history::record_transition(&self.data_dir, &record) {
            eprintln!("[sftp-relay] failed to persist relay history: {error}");
        }
    }

    pub fn relay_list(&self) -> Value {
        self.relays.list()
    }

    pub fn relay_history(&self, limit: usize) -> Value {
        let limit = limit.clamp(1, 200);
        let rows = transfer_history::load_history(&self.data_dir)
            .into_iter()
            .filter(is_relay_history_row)
            .collect::<Vec<_>>();
        let live = self.relays.list();
        let live_rows = live
            .get("tasks")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut rows = overlay_relay_live_rows(rows, &live_rows);
        rows.sort_by_key(|row| {
            std::cmp::Reverse(row.get("startedAt").and_then(Value::as_u64).unwrap_or(0))
        });
        rows.truncate(limit);
        json!({ "tasks": rows })
    }

    /// `sftp/relay/*` 的路由体：main.rs 只按前缀分发，参数校验留在本模块。
    pub async fn handle_relay_method(
        self: &Arc<Self>,
        method: &str,
        params: Value,
        emitter: &PluginEmitter,
    ) -> Result<Value, String> {
        match method {
            "sftp/relay/start" => self.start_relay(params, emitter).await,
            "sftp/relay/cancel" => Ok(self.relay_cancel(required_param(&params, "taskId")?)),
            "sftp/relay/list" => Ok(self.relay_list()),
            "sftp/relay/history" => {
                let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
                Ok(self.relay_history(limit))
            }
            other => Err(format!("Method not found: {other}")),
        }
    }

    pub fn relay_cancel(&self, task_id: &str) -> Value {
        match self.relays.status_of(task_id) {
            None => json!({ "taskId": task_id, "status": "unknown" }),
            Some(status) if matches!(status.as_str(), "completed" | "failed" | "cancelled") => {
                json!({ "taskId": task_id, "status": status })
            }
            Some(_) => {
                if let Some(cancel) = self.relays.cancel_flag(task_id) {
                    cancel.store(true, Ordering::Release);
                }
                json!({ "taskId": task_id, "status": "cancelling" })
            }
        }
    }
}
