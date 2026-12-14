//! 分块本机落盘（`local/save/{start,chunk,finish,cancel}`，issue #361）。
//!
//! 为什么不能全靠单次 `local/saveFile`：宿主与插件 SDK 的 JSON 帧上限均为
//! 8 MiB（`MAX_JSON_BYTES`），单次 base64 编码在 ~5.9 MiB 原始文件即撞线，
//! 超过该体积的 `sz` / `trzsz` 下载会在落盘收尾阶段直接失败甚至断连。
//! 本模块把落盘拆成「创建 `.part` 暂存件 → 顺序追加分块 → sync + 原子改名
//! 并登记传输历史（供 `local/reveal` / `local/open` 校验）」三步；取消或异常
//! 退出通过 `Drop` 关闭句柄并删除未提交的 `.part` 文件（Windows 兼容）。

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// 单片原始字节上限：4 MiB 原始数据经 base64 约 5.33 MiB，留足余量低于 8 MiB JSON 帧上限。
pub const LOCAL_SAVE_CHUNK_MAX_BYTES: usize = 4 * 1024 * 1024;
/// 流式落盘单文件总上限（与前端 `HOST_SAVE_MAX_BYTES` 对齐：512 MiB）。
pub const LOCAL_SAVE_STREAM_MAX_BYTES: u64 = 512 * 1024 * 1024;
/// 同时打开的分块落盘会话上限，防止异常调用泄漏文件描述符。
const MAX_ACTIVE_SAVES: usize = 16;
/// 静默超过该时长的未提交会话在新 `start` 时自动清理。
const IDLE_SAVE_TTL: Duration = Duration::from_secs(300);

struct LocalSaveSession {
    file: Option<File>,
    part_path: PathBuf,
    target_dir: PathBuf,
    safe_name: String,
    overwrite: bool,
    written: u64,
    started_at_ms: u64,
    last_activity: Instant,
    committed: bool,
}

impl Drop for LocalSaveSession {
    fn drop(&mut self) {
        // Windows 要求先关闭句柄再删文件；未提交的暂存件一律清理。
        self.file.take();
        if !self.committed {
            let _ = std::fs::remove_file(&self.part_path);
        }
    }
}

#[derive(Default)]
pub struct LocalSaveRegistry {
    sessions: Mutex<HashMap<String, LocalSaveSession>>,
}

impl LocalSaveRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn handle_rpc(
        &self,
        method: &str,
        params: &Value,
        data_dir: &Path,
    ) -> Result<Value, String> {
        match method {
            "local/save/start" => {
                let name = required_str(params, "name")?;
                let target_dir = params.get("targetDir").and_then(Value::as_str);
                let conflict = params.get("conflict").and_then(Value::as_str);
                self.start(data_dir, name, target_dir, conflict)
            }
            "local/save/chunk" => {
                let save_id = required_str(params, "saveId")?;
                let offset = params
                    .get("offset")
                    .and_then(Value::as_u64)
                    .ok_or("Missing required integer parameter: offset")?;
                let data_base64 = required_str(params, "dataBase64")?;
                let data = BASE64_STANDARD
                    .decode(data_base64)
                    .map_err(|error| format!("dataBase64 is not valid base64: {error}"))?;
                self.append(save_id, offset, &data)
            }
            "local/save/finish" => {
                let save_id = required_str(params, "saveId")?;
                self.finish(data_dir, save_id)
            }
            "local/save/cancel" => {
                let save_id = required_str(params, "saveId")?;
                Ok(json!({ "cancelled": self.cancel(save_id)? }))
            }
            other => Err(format!("Unsupported local save method: {other}")),
        }
    }

    pub fn start(
        &self,
        data_dir: &Path,
        name: &str,
        target_dir: Option<&str>,
        conflict: Option<&str>,
    ) -> Result<Value, String> {
        let safe_name = crate::local_downloads::sanitize_file_name(name);
        let dir = target_dir
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                crate::local_downloads::downloads_base_dir(|key| std::env::var_os(key), data_dir)
            });
        if !dir.is_absolute() {
            return Err("Download directory must be an absolute path".to_string());
        }
        std::fs::create_dir_all(&dir).map_err(|error| {
            format!(
                "Failed to create download directory '{}': {error}",
                dir.display()
            )
        })?;

        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "Local save registry is poisoned".to_string())?;
        sessions.retain(|_, session| session.last_activity.elapsed() <= IDLE_SAVE_TTL);
        if sessions.len() >= MAX_ACTIVE_SAVES {
            return Err("Too many concurrent local saves in progress".to_string());
        }

        let save_id = format!("local-save-{}", uuid::Uuid::new_v4());
        let part_path = dir.join(format!(".dbx-{save_id}.part"));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&part_path)
            .map_err(|error| {
                format!(
                    "Failed to create temp file '{}': {error}",
                    part_path.display()
                )
            })?;

        let now_ms = unix_now_ms();
        sessions.insert(
            save_id.clone(),
            LocalSaveSession {
                file: Some(file),
                part_path,
                target_dir: dir,
                safe_name,
                overwrite: matches!(conflict, Some("overwrite")),
                written: 0,
                started_at_ms: now_ms,
                last_activity: Instant::now(),
                committed: false,
            },
        );
        Ok(json!({ "saveId": save_id }))
    }

    pub fn append(&self, save_id: &str, offset: u64, data: &[u8]) -> Result<Value, String> {
        if data.is_empty() {
            return Err("Local save chunk must not be empty".to_string());
        }
        if data.len() > LOCAL_SAVE_CHUNK_MAX_BYTES {
            return Err(format!(
                "Local save chunk exceeds limit of {LOCAL_SAVE_CHUNK_MAX_BYTES} bytes"
            ));
        }
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "Local save registry is poisoned".to_string())?;
        let session = sessions
            .get_mut(save_id)
            .ok_or_else(|| format!("Unknown local save session: {save_id}"))?;
        if offset != session.written {
            return Err(format!(
                "Local save offset mismatch: expected {}, got {offset}",
                session.written
            ));
        }
        let next_offset = session
            .written
            .checked_add(data.len() as u64)
            .filter(|total| *total <= LOCAL_SAVE_STREAM_MAX_BYTES)
            .ok_or_else(|| {
                format!("Local save is limited to {LOCAL_SAVE_STREAM_MAX_BYTES} bytes")
            })?;
        let file = session
            .file
            .as_mut()
            .ok_or_else(|| format!("Local save session already closed: {save_id}"))?;
        file.write_all(data).map_err(|error| {
            format!("Failed to write '{}': {error}", session.part_path.display())
        })?;
        session.written = next_offset;
        session.last_activity = Instant::now();
        Ok(json!({
            "written": data.len(),
            "nextOffset": next_offset,
        }))
    }

    pub fn finish(&self, data_dir: &Path, save_id: &str) -> Result<Value, String> {
        let mut session = {
            let mut sessions = self
                .sessions
                .lock()
                .map_err(|_| "Local save registry is poisoned".to_string())?;
            sessions
                .remove(save_id)
                .ok_or_else(|| format!("Unknown local save session: {save_id}"))?
        };
        if let Some(mut file) = session.file.take() {
            file.flush().map_err(|error| {
                format!("Failed to flush '{}': {error}", session.part_path.display())
            })?;
            file.sync_all().map_err(|error| {
                format!("Failed to sync '{}': {error}", session.part_path.display())
            })?;
        }
        let path = crate::local_downloads::final_download_path(
            &session.target_dir,
            &session.safe_name,
            session.overwrite,
        );
        std::fs::rename(&session.part_path, &path).map_err(|error| {
            format!(
                "Failed to commit '{}' to '{}': {error}",
                session.part_path.display(),
                path.display()
            )
        })?;
        session.committed = true;
        let final_name = path
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_else(|| session.safe_name.clone());
        let finished_at = unix_now_ms();
        crate::transfer_history::record_transition(
            data_dir,
            &json!({
                "taskId": save_id,
                "direction": "download",
                "fileName": final_name,
                "size": session.written,
                "transferred": session.written,
                "status": "completed",
                "startedAt": session.started_at_ms,
                "finishedAt": finished_at,
                "localPath": path.to_string_lossy(),
            }),
        )?;
        Ok(json!({
            "localPath": path.to_string_lossy(),
            "name": final_name,
        }))
    }

    pub fn cancel(&self, save_id: &str) -> Result<bool, String> {
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "Local save registry is poisoned".to_string())?;
        Ok(sessions.remove(save_id).is_some())
    }
}

fn required_str<'a>(params: &'a Value, field: &str) -> Result<&'a str, String> {
    params
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("Missing required string parameter: {field}"))
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunked_save_writes_commits_records_history_and_handles_conflicts() {
        let data_dir = tempfile::tempdir().expect("data dir");
        let target_dir = tempfile::tempdir().expect("target dir");
        let target = target_dir.path().to_string_lossy().into_owned();
        let registry = LocalSaveRegistry::new();

        // 多分块落盘：校验内容、消毒文件名、传输历史登记（local/reveal 允许打开）。
        let started = registry
            .start(data_dir.path(), "../sub/app.log", Some(&target), None)
            .expect("start");
        let save_id = started["saveId"].as_str().expect("saveId");
        let c1 = registry.append(save_id, 0, b"hello ").expect("chunk 1");
        assert_eq!(c1["nextOffset"], 6);
        let c2 = registry.append(save_id, 6, b"world").expect("chunk 2");
        assert_eq!(c2["nextOffset"], 11);
        let saved = registry.finish(data_dir.path(), save_id).expect("finish");
        let first_path = PathBuf::from(saved["localPath"].as_str().expect("localPath"));
        assert_eq!(saved["name"], "..subapp.log");
        assert_eq!(std::fs::read(&first_path).expect("read"), b"hello world");
        let history = crate::transfer_history::load_history(data_dir.path());
        assert!(crate::local_downloads::is_recorded_download(
            &history,
            &first_path
        ));

        // 撞名默认让位为 " (1)"。
        let s2 = registry
            .start(data_dir.path(), "../sub/app.log", Some(&target), None)
            .expect("start 2");
        let id2 = s2["saveId"].as_str().expect("saveId 2");
        registry.append(id2, 0, b"second").expect("chunk");
        let saved2 = registry.finish(data_dir.path(), id2).expect("finish 2");
        assert_eq!(saved2["name"], "..subapp (1).log");
        assert_eq!(
            std::fs::read(saved2["localPath"].as_str().unwrap()).unwrap(),
            b"second"
        );

        // conflict = "overwrite" 覆盖原文件且不留 .part 残留。
        let s3 = registry
            .start(
                data_dir.path(),
                "../sub/app.log",
                Some(&target),
                Some("overwrite"),
            )
            .expect("start 3");
        let id3 = s3["saveId"].as_str().expect("saveId 3");
        registry.append(id3, 0, b"replaced").expect("chunk");
        let saved3 = registry.finish(data_dir.path(), id3).expect("finish 3");
        assert_eq!(saved3["localPath"], saved["localPath"]);
        assert_eq!(std::fs::read(&first_path).unwrap(), b"replaced");
        let leftover_parts: Vec<_> = std::fs::read_dir(target_dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".part"))
            .collect();
        assert!(leftover_parts.is_empty());
    }

    #[test]
    fn chunked_save_rejects_bad_offset_relative_dir_and_cleans_up_on_cancel_or_drop() {
        let data_dir = tempfile::tempdir().expect("data dir");
        let target_dir = tempfile::tempdir().expect("target dir");
        let target = target_dir.path().to_string_lossy().into_owned();
        let registry = LocalSaveRegistry::new();

        assert!(registry
            .start(data_dir.path(), "a.log", Some("relative/path"), None)
            .is_err());

        let started = registry
            .start(data_dir.path(), "a.log", Some(&target), None)
            .expect("start");
        let save_id = started["saveId"].as_str().expect("saveId");
        assert!(registry.append(save_id, 1, b"x").is_err());
        assert!(registry.append(save_id, 0, b"").is_err());
        registry.append(save_id, 0, b"partial").expect("chunk");

        assert!(registry.cancel(save_id).expect("cancel"));
        assert!(!registry.cancel(save_id).expect("idempotent cancel"));
        assert!(std::fs::read_dir(target_dir.path())
            .unwrap()
            .next()
            .is_none());

        // 未提交的会话在 registry Drop 时自动清理 .part 文件。
        {
            let scoped = LocalSaveRegistry::new();
            let s = scoped
                .start(data_dir.path(), "b.log", Some(&target), None)
                .expect("start scoped");
            scoped
                .append(s["saveId"].as_str().unwrap(), 0, b"tmp")
                .expect("append");
            assert!(std::fs::read_dir(target_dir.path())
                .unwrap()
                .next()
                .is_some());
        }
        assert!(std::fs::read_dir(target_dir.path())
            .unwrap()
            .next()
            .is_none());
    }

    #[test]
    fn handle_rpc_roundtrips_base64_chunks() {
        let data_dir = tempfile::tempdir().expect("data dir");
        let target_dir = tempfile::tempdir().expect("target dir");
        let target = target_dir.path().to_string_lossy().into_owned();
        let registry = LocalSaveRegistry::new();

        let started = registry
            .handle_rpc(
                "local/save/start",
                &json!({ "name": "huge.log", "targetDir": target }),
                data_dir.path(),
            )
            .expect("rpc start");
        let save_id = started["saveId"].as_str().unwrap();
        let payload = vec![b'Z'; 1024];
        let b64 = BASE64_STANDARD.encode(&payload);
        let chunk = registry
            .handle_rpc(
                "local/save/chunk",
                &json!({ "saveId": save_id, "offset": 0, "dataBase64": b64 }),
                data_dir.path(),
            )
            .expect("rpc chunk");
        assert_eq!(chunk["written"], 1024);
        assert_eq!(chunk["nextOffset"], 1024);
        let done = registry
            .handle_rpc(
                "local/save/finish",
                &json!({ "saveId": save_id }),
                data_dir.path(),
            )
            .expect("rpc finish");
        assert_eq!(
            std::fs::read(done["localPath"].as_str().unwrap()).unwrap(),
            payload
        );
    }
}
