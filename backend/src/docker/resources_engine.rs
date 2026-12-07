//! Docker 引擎概览：`docker version` / `docker info` 的 JSON 与
//! `docker system df` 文本采集、摘要与磁盘占用解析。拆自 `resources`，
//! 保持单文件预算；只读、无用户输入进入脚本。

use serde::Serialize;
use serde_json::{json, Value};

use super::parse::{marker_section, parse_probe_before};
use super::resources::{parse_human_bytes, probe_prefix};
use super::EngineConfig;

/// 引擎概览采集体：探针 + version/info 的 JSON + `system df` 文本。
pub fn engine_body(engine: &EngineConfig) -> String {
    format!(
        "{probe}\
         echo DBXDOCKER_VERSION\n\
         {cli} version --format '{{{{json .}}}}' 2>/dev/null\n\
         echo DBXDOCKER_INFO\n\
         {cli} info --format '{{{{json .}}}}' 2>/dev/null\n\
         echo DBXDOCKER_DF\n\
         {cli} system df 2>/dev/null\n",
        probe = probe_prefix(engine),
        cli = engine.cli,
    )
}

pub fn engine_script(engine: &EngineConfig) -> String {
    format!("sh -s <<'DBXDOCKER'\n{}DBXDOCKER\n", engine_body(engine))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskUsageRow {
    /// `images` / `containers` / `volumes` / `buildCache`（或原样小写标签）。
    pub kind: String,
    pub total: u64,
    pub active: u64,
    pub size: String,
    pub size_bytes: u64,
    pub reclaimable: String,
    pub reclaimable_bytes: u64,
    pub reclaimable_percent: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineSummary {
    pub engine_version: String,
    pub api_version: String,
    pub operating_system: String,
    pub architecture: String,
    pub kernel_version: String,
    pub storage_driver: String,
    pub containers: u64,
    pub containers_running: u64,
    pub containers_paused: u64,
    pub containers_stopped: u64,
    pub images: u64,
    pub docker_root_dir: String,
    pub security_options: Vec<String>,
    pub warnings: Vec<String>,
}

/// `docker system df` 的每行：`TYPE TOTAL ACTIVE SIZE RECLAIMABLE[(%)]`.
/// TYPE 可能含空格（`Local Volumes`），用第一个纯数字 token 作分界。
pub fn parse_system_df(section: &str) -> Vec<DiskUsageRow> {
    let mut rows = Vec::new();
    for line in section.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.to_ascii_lowercase().starts_with("type") {
            continue;
        }
        let tokens: Vec<&str> = trimmed.split_whitespace().collect();
        let Some(total_index) = tokens
            .iter()
            .position(|token| !token.is_empty() && token.chars().all(|ch| ch.is_ascii_digit()))
        else {
            continue;
        };
        if total_index == 0 {
            continue;
        }
        let kind = disk_kind(&tokens[..total_index].join(" "));
        let total = tokens[total_index].parse::<u64>().unwrap_or(0);
        let active = tokens
            .get(total_index + 1)
            .and_then(|token| token.parse::<u64>().ok())
            .unwrap_or(0);
        let size = tokens.get(total_index + 2).copied().unwrap_or("0B");
        let reclaimable = tokens.get(total_index + 3).copied().unwrap_or("0B");
        let mut reclaimable_percent = None;
        for token in tokens.iter().skip(total_index + 4) {
            let inner = token
                .strip_prefix('(')
                .and_then(|value| value.strip_suffix("%)"))
                .or_else(|| token.strip_suffix('%'));
            if let Some(value) = inner {
                reclaimable_percent = value.parse::<u64>().ok();
                break;
            }
        }
        rows.push(DiskUsageRow {
            kind,
            total,
            active,
            size: size.to_string(),
            size_bytes: parse_human_bytes(size),
            reclaimable: reclaimable.to_string(),
            reclaimable_bytes: parse_human_bytes(reclaimable),
            reclaimable_percent,
        });
    }
    rows
}

fn disk_kind(label: &str) -> String {
    match label.trim().to_ascii_lowercase().as_str() {
        "images" => "images".to_string(),
        "containers" => "containers".to_string(),
        "local volumes" | "volumes" => "volumes".to_string(),
        "build cache" | "build cache (dockerfile)" => "buildCache".to_string(),
        "networks" => "networks".to_string(),
        other => other.replace(' ', "_"),
    }
}

/// Human size 解析由资源清单模块统一提供。
fn value_str(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn value_u64(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn value_strings(value: &Value, key: &str) -> Vec<String> {
    value
        .get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_json_section(section: &str) -> Value {
    serde_json::from_str(section.trim()).unwrap_or(Value::Null)
}

/// Assembles `{available, needsSudo, version, info, summary, diskUsage}`.
/// Missing JSON degrades to an empty summary instead of an RPC error: the
/// CLI can be an old build or a wrapper that ignores `--format`.
pub fn engine_payload(output: &str) -> Value {
    let probe = parse_probe_before(output, "DBXDOCKER_VERSION");
    let available = probe.docker_found && probe.daemon_ok;
    let needs_sudo = probe.docker_found && !probe.daemon_ok;
    let version = parse_json_section(marker_section(
        output,
        "DBXDOCKER_VERSION",
        Some("DBXDOCKER_INFO"),
    ));
    let info = parse_json_section(marker_section(
        output,
        "DBXDOCKER_INFO",
        Some("DBXDOCKER_DF"),
    ));
    let disk_usage = parse_system_df(marker_section(output, "DBXDOCKER_DF", None));
    let server = version.get("Server").unwrap_or(&Value::Null);
    let summary = EngineSummary {
        engine_version: {
            let value = value_str(server, "Version");
            if value.is_empty() {
                value_str(&info, "ServerVersion")
            } else {
                value
            }
        },
        api_version: value_str(server, "ApiVersion"),
        operating_system: value_str(&info, "OperatingSystem"),
        architecture: value_str(&info, "Architecture"),
        kernel_version: value_str(&info, "KernelVersion"),
        storage_driver: value_str(&info, "Driver"),
        containers: value_u64(&info, "Containers"),
        containers_running: value_u64(&info, "ContainersRunning"),
        containers_paused: value_u64(&info, "ContainersPaused"),
        containers_stopped: value_u64(&info, "ContainersStopped"),
        images: value_u64(&info, "Images"),
        docker_root_dir: value_str(&info, "DockerRootDir"),
        security_options: value_strings(&info, "SecurityOptions"),
        warnings: value_strings(&info, "Warnings"),
    };
    json!({
        "available": available,
        "needsSudo": needs_sudo,
        "version": version,
        "info": info,
        "summary": summary,
        "diskUsage": disk_usage,
    })
}

pub fn engine_unavailable_payload(needs_sudo: bool) -> Value {
    json!({
        "available": false,
        "needsSudo": needs_sudo,
        "version": Value::Null,
        "info": Value::Null,
        "summary": Value::Null,
        "diskUsage": [],
    })
}
