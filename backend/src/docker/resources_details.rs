//! Docker 资源详情（`docker/resources/inspect`）的纯解析与安全投影。
//!
//! 输入是 `docker image|volume|network inspect` 的 stdout（可能夹带 stderr
//! 警告文本），取首个 JSON 对象。输出只保留白名单字段：
//! - 镜像：id/标签/摘要/时间/大小/架构/OS/作者/labels；**绝不**返回
//!   `Config.Env`、`History` 或 `Config` 本体。
//! - 卷：name/driver/scope/mountpoint/labels/createdAt；**绝不**返回
//!   `Options`（可能含凭据）。
//! - 网络：id/name/driver/scope/internal/attachable/labels/IPAM 子网；
//!   `Containers` 投影成 usedBy 行。
//!
//! usedBy 的另一来源是 `docker ps -a --filter … --format` 的三列制表输出，
//! 逐行解析、坏行跳过。投影结果不进入审计或日志。

use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Map, Value};

use super::resources::ResourceKind;

pub const RESOURCE_DETAILS_TIMEOUT: Duration = Duration::from_secs(30);
/// usedBy 行格式：`{{.ID}}\t{{.Names}}\t{{.State}}`（docker 自己的 `\t` 转义）。
pub const USED_BY_FORMAT: &str = "{{.ID}}\\t{{.Names}}\\t{{.State}}";

const MAX_USED_BY: usize = 64;
const MAX_LIST_ITEMS: usize = 64;
const MAX_LABELS: usize = 64;
const MAX_LABEL_BYTES: usize = 1024;

/// One container that references the inspected resource.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsedByRow {
    pub id: String,
    pub name: String,
    pub state: String,
}

/// Parses the first JSON object out of `docker inspect` output. ssh/local
/// collectors may append stderr warnings before or after the document, so
/// the parser starts at the first `[`/`{` and ignores trailing text — same
/// tolerance as the clone dialog's inspect reader.
pub fn parse_inspect_document(output: &str) -> Result<Value, String> {
    let trimmed = output.trim();
    let start = trimmed
        .find(['[', '{'])
        .ok_or("docker inspect produced no JSON document")?;
    let mut stream = serde_json::Deserializer::from_str(&trimmed[start..]).into_iter::<Value>();
    let parsed = stream
        .next()
        .ok_or("docker inspect produced no JSON document")?
        .map_err(|error| format!("Could not parse docker inspect output: {error}"))?;
    match parsed {
        Value::Array(items) => match items.into_iter().next() {
            Some(value @ Value::Object(_)) => Ok(value),
            Some(_) => Err("docker inspect returned an unexpected JSON shape".to_string()),
            None => Err("docker inspect returned an empty array".to_string()),
        },
        value @ Value::Object(_) => Ok(value),
        _ => Err("docker inspect returned an unexpected JSON shape".to_string()),
    }
}

fn is_container_id(value: &str) -> bool {
    (12..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Parses `docker ps -a --format '{{.ID}}\t{{.Names}}\t{{.State}}'` rows.
/// Malformed lines (wrong column count, non-hex ids) are skipped one by one.
pub fn parse_used_by_section(section: &str) -> Vec<UsedByRow> {
    let mut rows = Vec::new();
    for line in section.lines() {
        if rows.len() >= MAX_USED_BY {
            break;
        }
        let fields: Vec<&str> = line.trim_end_matches('\r').split('\t').collect();
        if fields.len() < 3 {
            continue;
        }
        let id = fields[0].trim();
        if !is_container_id(id) {
            continue;
        }
        rows.push(UsedByRow {
            id: id.to_string(),
            name: fields[1].trim().to_string(),
            state: fields[2].trim().to_string(),
        });
    }
    rows
}

fn string_at(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn bool_at(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(Value::as_str)
        .filter(|item| !item.is_empty())
        .take(MAX_LIST_ITEMS)
        .map(str::to_string)
        .collect()
}

/// Labels become a JSON object, bounded in count and entry size. Docker
/// label values are always strings; non-string values are dropped rather
/// than stringified.
fn labels_at(value: Option<&Value>) -> Value {
    let Some(map) = value.and_then(Value::as_object) else {
        return Value::Object(Map::new());
    };
    let mut labels = Map::new();
    for (key, value) in map.iter().take(MAX_LABELS) {
        let Some(value) = value.as_str() else {
            continue;
        };
        if key.len() > MAX_LABEL_BYTES || value.len() > MAX_LABEL_BYTES {
            continue;
        }
        labels.insert(key.clone(), Value::String(value.to_string()));
    }
    Value::Object(labels)
}

/// Human size from the inspect byte count. Docker reports decimal units, so
/// `142000000` renders as `142MB`; sub-kilobyte values stay in bytes.
pub fn format_human_bytes(bytes: u64) -> String {
    const UNITS: [&str; 6] = ["B", "kB", "MB", "GB", "TB", "PB"];
    if bytes < 1000 {
        return format!("{bytes}B");
    }
    let mut value = bytes as f64;
    let mut unit = 0usize;
    while value >= 1000.0 && unit + 1 < UNITS.len() {
        value /= 1000.0;
        unit += 1;
    }
    let number = if value >= 100.0 {
        format!("{value:.0}")
    } else if value >= 10.0 {
        format!("{value:.1}")
    } else {
        format!("{value:.2}")
    };
    format!("{number}{}", UNITS[unit])
}

/// Whitelisted image fields: identity, tags, timestamps, size, platform,
/// author and labels. `Config.Env` and `History` never leave this function.
pub fn image_details(document: &Value) -> Value {
    let size = document.get("Size").and_then(Value::as_u64).unwrap_or(0);
    json!({
        "id": string_at(document, "Id"),
        "repoTags": string_array(document.get("RepoTags")),
        "repoDigests": string_array(document.get("RepoDigests")),
        "createdAt": string_at(document, "Created"),
        "size": format_human_bytes(size),
        "sizeBytes": size,
        "architecture": string_at(document, "Architecture"),
        "os": string_at(document, "Os"),
        "author": string_at(document, "Author"),
        "labels": labels_at(document.pointer("/Config/Labels")),
    })
}

/// Whitelisted volume fields. `Options` is deliberately absent: driver
/// options can carry credentials.
pub fn volume_details(document: &Value) -> Value {
    let created_at = document
        .get("CreatedAt")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    json!({
        "name": string_at(document, "Name"),
        "driver": string_at(document, "Driver"),
        "scope": string_at(document, "Scope"),
        "mountpoint": string_at(document, "Mountpoint"),
        "labels": labels_at(document.get("Labels")),
        "createdAt": created_at,
    })
}

/// Whitelisted network fields plus IPAM subnet/gateway pairs.
pub fn network_details(document: &Value) -> Value {
    let ipam = document
        .pointer("/IPAM/Config")
        .and_then(Value::as_array)
        .map(|configs| {
            configs
                .iter()
                .take(MAX_LIST_ITEMS)
                .map(|config| {
                    json!({
                        "subnet": string_at(config, "Subnet"),
                        "gateway": string_at(config, "Gateway"),
                    })
                })
                .collect::<Vec<Value>>()
        })
        .unwrap_or_default();
    json!({
        "id": string_at(document, "Id"),
        "name": string_at(document, "Name"),
        "driver": string_at(document, "Driver"),
        "scope": string_at(document, "Scope"),
        "internal": bool_at(document, "Internal"),
        "attachable": bool_at(document, "Attachable"),
        "labels": labels_at(document.get("Labels")),
        "ipam": ipam,
    })
}

/// Attached containers from `NetworkSettings`-free network inspect output:
/// the `.Containers` map is keyed by container id and carries the name.
pub fn network_used_by(document: &Value) -> Vec<UsedByRow> {
    let Some(containers) = document.get("Containers").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut rows: Vec<UsedByRow> = containers
        .iter()
        .filter(|(id, _)| is_container_id(id))
        .take(MAX_USED_BY)
        .map(|(id, container)| UsedByRow {
            id: id.clone(),
            name: string_at(container, "Name"),
            state: String::new(),
        })
        .collect();
    rows.sort_by(|left, right| {
        left.name
            .cmp(&right.name)
            .then_with(|| left.id.cmp(&right.id))
    });
    rows
}

/// `docker <noun> inspect <id>` argv, quoted per-argument by the shared
/// remote command builder.
pub fn inspect_args(kind: ResourceKind, id: &str) -> Vec<String> {
    let noun = match kind {
        ResourceKind::Images => "image",
        ResourceKind::Volumes => "volume",
        ResourceKind::Networks => "network",
    };
    vec![noun.to_string(), "inspect".to_string(), id.to_string()]
}

/// usedBy argv for images/volumes; networks use the inspect document's
/// `.Containers` map instead.
pub fn used_by_args(kind: ResourceKind, id: &str) -> Option<Vec<String>> {
    let filter = match kind {
        ResourceKind::Images => format!("ancestor={id}"),
        ResourceKind::Volumes => format!("volume={id}"),
        ResourceKind::Networks => return None,
    };
    Some(vec![
        "ps".to_string(),
        "-a".to_string(),
        "--filter".to_string(),
        filter,
        "--format".to_string(),
        USED_BY_FORMAT.to_string(),
    ])
}

/// Final RPC payload: `{resource, id, details, usedBy}`. `details` is
/// already projected; `usedBy` rows only carry id/name/state.
pub fn details_payload(
    kind: ResourceKind,
    id: &str,
    details: Value,
    used_by: Vec<UsedByRow>,
) -> Value {
    json!({
        "resource": kind.as_str(),
        "id": id,
        "details": details,
        "usedBy": used_by,
    })
}
