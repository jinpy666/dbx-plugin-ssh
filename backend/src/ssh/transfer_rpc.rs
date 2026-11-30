//! Transfer RPC arms that unpack more than a couple of arguments. The
//! dispatch table in `main.rs` keeps one line per method (the shape
//! `docker::rpc` established); the argument parsing, the per-connection
//! encoding lookup and the pause switch live here, next to the code that
//! implements them.

use super::*;

/// `autonomous` on the download start RPCs: the workbench asks the sidecar to
/// run the chunk loop itself, so the bytes never cross the plugin bridge. The
/// sidecar honours it only where it writes the user's disk directly.
fn autonomous_flag(params: &Value) -> bool {
    params
        .get("autonomous")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// The workbench's `resolve_sftp_encoding` (M16): connection override >
/// global preference > auto. An unknown session follows the global setting.
fn encoding_for(
    ssh: &Arc<SshRuntime>,
    runtime: &tokio::runtime::Runtime,
    session_id: &str,
) -> NameEncoding {
    let connection_id = runtime.block_on(ssh.connection_id_for_session(session_id));
    crate::preferences::sftp_name_encoding_for(&ssh.data_dir, connection_id.as_deref())
}

fn optional_flag(params: &Value, key: &str) -> bool {
    params.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn optional_dir(params: &Value) -> Option<String> {
    params
        .get("downloadDir")
        .and_then(Value::as_str)
        .map(str::to_string)
}

pub(crate) fn download_start(
    ssh: &Arc<SshRuntime>,
    runtime: &tokio::runtime::Runtime,
    params: &Value,
    emitter: &PluginEmitter,
) -> Result<Value, String> {
    let session_id = crate::required_string(params, "sessionId")?;
    let remote_path = crate::required_string(params, "remotePath")?;
    let offset = crate::optional_u64(params, "offset", 0);
    let save_to_local = optional_flag(params, "saveToLocal");
    let download_dir = optional_dir(params);
    let conflict = params.get("conflict").and_then(Value::as_str);
    // 判定走连接级优先级（M16）：连接覆盖 > 全局偏好 > 缺省
    // auto。M28-B 修 D-7：单文件下载判分支按生效编码区分——
    // auto 一律走高层客户端（auto 列表 uri 字面 `%` 未自转义，
    // wire 串里的 `%XX` 是文件名字面量），latin-1 维持
    // has_wire_escapes 判裸包车道。
    let encoding = encoding_for(ssh, runtime, session_id);
    // 显式解压下载（ST10）：expandLzpack=true 时源是 .dbxz，交付
    // 原始文件（本地自研解压，远端零依赖）。
    let expand_lzpack = optional_flag(params, "expandLzpack");
    runtime.block_on(ssh.start_download(
        session_id,
        remote_path,
        offset,
        save_to_local,
        download_dir.as_deref(),
        conflict,
        encoding,
        expand_lzpack,
        autonomous_flag(params),
        emitter,
    ))
}

pub(crate) fn tree_start(
    ssh: &Arc<SshRuntime>,
    runtime: &tokio::runtime::Runtime,
    params: &Value,
    emitter: &PluginEmitter,
) -> Result<Value, String> {
    let session_id = crate::required_string(params, "sessionId")?;
    let remote_path = crate::required_string(params, "remotePath")?;
    let download_dir = optional_dir(params);
    // 判定走连接级优先级（M16）：连接覆盖 > 全局偏好（整树 latin-1 遍历）。
    let encoding = encoding_for(ssh, runtime, session_id);
    runtime.block_on(ssh.start_tree_download(
        session_id,
        remote_path,
        download_dir.as_deref(),
        encoding,
        autonomous_flag(params),
        emitter,
    ))
}

pub(crate) fn sudo_start(
    ssh: &Arc<SshRuntime>,
    runtime: &tokio::runtime::Runtime,
    params: &Value,
    emitter: &PluginEmitter,
) -> Result<Value, String> {
    let session_id = crate::required_string(params, "sessionId")?;
    let path = crate::required_string(params, "path")?;
    let save_to_local = optional_flag(params, "saveToLocal");
    let download_dir = optional_dir(params);
    let conflict = params.get("conflict").and_then(Value::as_str);
    runtime.block_on(ssh.start_sudo_download(
        session_id,
        path,
        save_to_local,
        download_dir.as_deref(),
        conflict,
        autonomous_flag(params),
        emitter,
    ))
}

/// `sftp/transfer/pause`: the workbench's pause button reaches an autonomous
/// download (its chunk loop runs inside the sidecar) through this switch;
/// chunk-driven tasks ignore it — the workbench simply stops asking.
pub(crate) fn pause(ssh: &Arc<SshRuntime>, params: &Value) -> Result<Value, String> {
    let paused = params
        .get("paused")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    ssh.pause_download(crate::required_string(params, "taskId")?, paused)?;
    Ok(json!({ "success": true }))
}
