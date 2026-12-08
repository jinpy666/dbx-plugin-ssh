//! `docker/files/download`（只读）：容器内普通文件的分块读取。
//!
//! 与 `docker/files/read` 相同的路径/id 门与固定脚本体；新增 `offset`
//! 让前端按 4 MiB 块拉取大文件。数据仍走 base64 + NUL 标记，单次上限
//! 8 MiB；`eof`/`nextOffset` 由 sidecar 计算，前端无需猜文件大小。
//!
//! 审计/提权语义与 `files/read` 一致：只读连接放行；显式 `sudo: true`
//! 走 Quick Sudo-first，失败回退 plain 一次，不因权限失败自动引入 sudo。

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::docker;
use crate::exec;
use crate::required_string;
use crate::ssh::SshRuntime;

use super::files::{FILES_PATH_MAX_BYTES, FILES_READ_MAX_BYTES};
use super::local::{find_local_cli, run_local};
use super::scripts::PATH_PREFIX;
use super::{normalize_container_path, validate_container_id, EngineConfig};

pub const FILES_DOWNLOAD_DEFAULT_BYTES: u64 = 4 * 1024 * 1024;
pub const FILES_DOWNLOAD_MAX_BYTES: u64 = FILES_READ_MAX_BYTES;
pub const FILES_DOWNLOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

const DOWNLOAD_SIZE: &str = "DBXDOCKER_DOWNLOAD_SIZE\0";
const DOWNLOAD_BEGIN: &str = "DBXDOCKER_DOWNLOAD_BEGIN\0";
const DOWNLOAD_END: &str = "DBXDOCKER_DOWNLOAD_END\0";
const DOWNLOAD_ERROR: &str = "DBXDOCKER_DOWNLOAD_ERROR\0";

/// 容器内固定脚本：`$1` 路径、`$2` 偏移、`$3` 单次上限。
/// `tail -c +N` 从 N 字节开始（1-based），busybox/GNU 均支持。
pub const DOWNLOAD_INNER: &str = r#"file=$1
offset=$2
limit=$3
if [ ! -f "$file" ]; then
  printf 'DBXDOCKER_DOWNLOAD_ERROR\000not a regular file\000'
  exit 0
fi
if [ ! -r "$file" ]; then
  printf 'DBXDOCKER_DOWNLOAD_ERROR\000file is not readable\000'
  exit 0
fi
if ! command -v base64 >/dev/null 2>&1; then
  printf 'DBXDOCKER_DOWNLOAD_ERROR\000base64 is not available in the container\000'
  exit 0
fi
case "$offset" in
  ''|*[!0-9]*)
    printf 'DBXDOCKER_DOWNLOAD_ERROR\000invalid offset\000'
    exit 0
    ;;
esac
total=$(wc -c < "$file" 2>/dev/null | tr -d '[:space:]') || total=
case "$total" in
  ''|*[!0-9]*)
    printf 'DBXDOCKER_DOWNLOAD_ERROR\000cannot stat file\000'
    exit 0
    ;;
esac
printf 'DBXDOCKER_DOWNLOAD_SIZE\000%s\000' "$total"
printf 'DBXDOCKER_DOWNLOAD_BEGIN\000'
if [ "$offset" -lt "$total" ]; then
  tail -c +$((offset + 1)) "$file" 2>/dev/null | head -c "$limit" | base64 2>/dev/null | tr -d '\n'
fi
printf '\000DBXDOCKER_DOWNLOAD_END\000'
"#;

pub fn parse_offset(params: &Value) -> Result<u64, String> {
    match params.get("offset") {
        None | Some(Value::Null) => Ok(0),
        Some(value) => value
            .as_u64()
            .ok_or_else(|| "Invalid offset: expected a non-negative integer".to_string()),
    }
}

pub fn parse_download_max_bytes(params: &Value) -> Result<u64, String> {
    let max_bytes = match params.get("maxBytes") {
        None | Some(Value::Null) => FILES_DOWNLOAD_DEFAULT_BYTES,
        Some(value) => value.as_u64().ok_or_else(|| {
            format!(
                "Invalid maxBytes: expected an integer between 1 and {FILES_DOWNLOAD_MAX_BYTES}"
            )
        })?,
    };
    if max_bytes == 0 || max_bytes > FILES_DOWNLOAD_MAX_BYTES {
        return Err(format!(
            "Invalid maxBytes {max_bytes}: expected 1-{FILES_DOWNLOAD_MAX_BYTES}"
        ));
    }
    Ok(max_bytes)
}

/// 外层 POSIX 体：路径/offset/limit 只作 `sh -c` 的位置参数。
fn outer_body(engine: &EngineConfig, container_id: &str, inner: &str) -> String {
    format!(
        "{PATH_PREFIX}{export}{cli} exec {id} sh -c {inner} sh \"$1\" \"$2\" \"$3\" 2>&1\n",
        export = engine.env_prefix(),
        cli = engine.cli,
        id = exec::shell_quote(container_id),
        inner = exec::shell_quote(inner),
    )
}

pub fn download_script(
    engine: &EngineConfig,
    container_id: &str,
    path: &str,
    offset: u64,
    max_bytes: u64,
) -> Result<String, String> {
    validate_container_id(container_id)?;
    if max_bytes == 0 || max_bytes > FILES_DOWNLOAD_MAX_BYTES {
        return Err(format!(
            "Invalid maxBytes {max_bytes}: expected 1-{FILES_DOWNLOAD_MAX_BYTES}"
        ));
    }
    let path = normalize_container_path(path)?;
    if path.len() > FILES_PATH_MAX_BYTES {
        return Err("Container path is too long".to_string());
    }
    Ok(format!(
        "sh -c {} sh {} {} {}",
        exec::shell_quote(&outer_body(engine, container_id, DOWNLOAD_INNER)),
        exec::shell_quote(&path),
        offset,
        max_bytes,
    ))
}

pub fn download_args(
    container_id: &str,
    path: &str,
    offset: u64,
    max_bytes: u64,
) -> Result<Vec<String>, String> {
    validate_container_id(container_id)?;
    if max_bytes == 0 || max_bytes > FILES_DOWNLOAD_MAX_BYTES {
        return Err(format!(
            "Invalid maxBytes {max_bytes}: expected 1-{FILES_DOWNLOAD_MAX_BYTES}"
        ));
    }
    let path = normalize_container_path(path)?;
    Ok(vec![
        "exec".to_string(),
        container_id.to_string(),
        "sh".to_string(),
        "-c".to_string(),
        DOWNLOAD_INNER.to_string(),
        "sh".to_string(),
        path,
        offset.to_string(),
        max_bytes.to_string(),
    ])
}

fn marker_message(output: &str, marker: &str) -> Option<String> {
    let start = output.find(marker)? + marker.len();
    let rest = &output[start..];
    let end = rest.find('\0')?;
    Some(rest[..end].to_string())
}

fn marker_body<'a>(output: &'a str, begin: &str, end: &str) -> Option<&'a str> {
    let start = output.find(begin)? + begin.len();
    let length = output[start..].find(end)?;
    Some(&output[start..start + length])
}

pub fn download_payload(
    output: &str,
    path: &str,
    offset: u64,
    max_bytes: u64,
) -> Result<Value, String> {
    if let Some(message) = marker_message(output, DOWNLOAD_ERROR) {
        return Err(format!("docker/files/download: {message}"));
    }
    let size_text = marker_message(output, DOWNLOAD_SIZE).ok_or_else(|| {
        format!(
            "docker/files/download failed: {}",
            docker::output_snippet(output)
        )
    })?;
    let total: u64 = size_text
        .trim()
        .parse()
        .map_err(|_| format!("docker/files/download: invalid size '{size_text}'"))?;
    let body = marker_body(output, DOWNLOAD_BEGIN, DOWNLOAD_END).ok_or_else(|| {
        format!(
            "docker/files/download failed: {}",
            docker::output_snippet(output)
        )
    })?;
    let data = STANDARD
        .decode(body.trim_matches(|c: char| c == '\0' || c.is_whitespace()))
        .map_err(|error| {
            format!("docker/files/download: invalid base64 from container: {error}")
        })?;
    let remaining = total.saturating_sub(offset);
    let expected = remaining.min(max_bytes) as usize;
    if data.len() != expected {
        return Err(format!(
            "docker/files/download: expected {expected} bytes from container, got {}",
            data.len()
        ));
    }
    let next_offset = offset.saturating_add(data.len() as u64);
    Ok(json!({
        "path": path,
        "offset": offset,
        "nextOffset": next_offset,
        "size": total,
        "dataBase64": STANDARD.encode(&data),
        "eof": next_offset >= total,
    }))
}

pub async fn collect_download_local(
    engine: &EngineConfig,
    container_id: &str,
    path: &str,
    offset: u64,
    max_bytes: u64,
) -> Result<Value, String> {
    let args = download_args(container_id, path, offset, max_bytes)?;
    let Some(cli) = find_local_cli(&engine.cli) else {
        return Err(super::files::missing_cli_error(engine));
    };
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let (code, output) = run_local(
        &cli,
        &refs,
        FILES_DOWNLOAD_TIMEOUT,
        engine.endpoint.as_deref(),
    )
    .await?;
    if code != 0 {
        return Err(format!(
            "docker/files/download failed (exit {code}): {}",
            docker::output_snippet(&output)
        ));
    }
    download_payload(&output, path, offset, max_bytes)
}

pub fn download(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let container_id = required_string(params, "containerId")?;
    docker::validate_container_id(container_id)?;
    let path = normalize_container_path(required_string(params, "path")?)?;
    let offset = parse_offset(params)?;
    let max_bytes = parse_download_max_bytes(params)?;
    if target == docker::DockerTarget::Local {
        return runtime.block_on(collect_download_local(
            &engine,
            container_id,
            &path,
            offset,
            max_bytes,
        ));
    }
    let session_id = required_string(params, "sessionId")?;
    let script = download_script(&engine, container_id, &path, offset, max_bytes)?;
    if sudo {
        if let Ok(response) = docker::sudo_exec(
            ssh,
            runtime,
            session_id,
            &script,
            FILES_DOWNLOAD_TIMEOUT.as_secs(),
        ) {
            let output = response
                .get("output")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let exit_ok = !matches!(
                response.get("exitCode").and_then(Value::as_i64),
                Some(code) if code != 0
            );
            if exit_ok {
                if let Ok(payload) = download_payload(output, &path, offset, max_bytes) {
                    return Ok(payload);
                }
            }
        }
    }
    let response = runtime.block_on(ssh.exec(
        session_id,
        None,
        &script,
        false,
        Some(FILES_DOWNLOAD_TIMEOUT.as_secs()),
    ))?;
    let output = response
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if let Some(code) = response.get("exitCode").and_then(Value::as_i64) {
        if code != 0 {
            return Err(format!(
                "docker/files/download failed (exit {code}): {}",
                docker::output_snippet(output)
            ));
        }
    }
    download_payload(output, &path, offset, max_bytes)
}
