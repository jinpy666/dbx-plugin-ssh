//! Docker 资源清单（镜像 / 卷 / 网络）与引擎概览：固定 POSIX 采集脚本 +
//! 纯解析器。与 `docker/list` 同族，不接 daemon API、零新增依赖。
//!
//! 采集面只读、无用户输入进入脚本文本；删除动作的 id/name 门与审计在
//! `resources_rpc`。格式模板按老 CLI 兜底（字段缺失时整行输出为空，由
//! `*_LEGACY` 段落重采），与 `PS_FORMAT_LEGACY` 同一思路。

use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::parse::{marker_section, parse_probe_before};
use super::scripts::PATH_PREFIX;
use super::EngineConfig;

/// 资源清单与引擎概览的单次采集上限（一次 `docker images`/`info`）。
pub const RESOURCES_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResourceKind {
    Images,
    Volumes,
    Networks,
}

impl ResourceKind {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "images" => Ok(Self::Images),
            "volumes" => Ok(Self::Volumes),
            "networks" => Ok(Self::Networks),
            _ => Err(format!(
                "Unsupported docker resource '{value}'. Supported: images, volumes, networks"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Images => "images",
            Self::Volumes => "volumes",
            Self::Networks => "networks",
        }
    }

    pub fn marker(self) -> &'static str {
        match self {
            Self::Images => "DBXDOCKER_IMAGES",
            Self::Volumes => "DBXDOCKER_VOLUMES",
            Self::Networks => "DBXDOCKER_NETWORKS",
        }
    }

    pub fn legacy_marker(self) -> &'static str {
        match self {
            Self::Images => "DBXDOCKER_IMAGES_LEGACY",
            Self::Volumes => "DBXDOCKER_VOLUMES_LEGACY",
            Self::Networks => "DBXDOCKER_NETWORKS_LEGACY",
        }
    }

    pub fn remove_verb(self) -> &'static str {
        match self {
            Self::Images => "image rm",
            Self::Volumes => "volume rm",
            Self::Networks => "network rm",
        }
    }
}

/// `docker images --format`（6 列：id/repository/tag/digest/created/size）。
pub const IMAGES_FORMAT: &str =
    "{{.ID}}\\t{{.Repository}}\\t{{.Tag}}\\t{{.Digest}}\\t{{.CreatedAt}}\\t{{.Size}}";
/// `docker images` 老 CLI（<17.06）没有 `.Digest`，整行模板会输出空。
pub const IMAGES_FORMAT_LEGACY: &str =
    "{{.ID}}\\t{{.Repository}}\\t{{.Tag}}\\t{{.CreatedAt}}\\t{{.Size}}";
/// `docker volume ls --format`（4 列）。`.Mountpoint` 在较老版本缺失。
pub const VOLUMES_FORMAT: &str = "{{.Name}}\\t{{.Driver}}\\t{{.Scope}}\\t{{.Mountpoint}}";
pub const VOLUMES_FORMAT_LEGACY: &str = "{{.Name}}\\t{{.Driver}}\\t{{.Scope}}";
/// `docker network ls --format`（5 列）。`.Internal` 在较老版本缺失。
pub const NETWORKS_FORMAT: &str = "{{.ID}}\\t{{.Name}}\\t{{.Driver}}\\t{{.Scope}}\\t{{.Internal}}";
pub const NETWORKS_FORMAT_LEGACY: &str = "{{.ID}}\\t{{.Name}}\\t{{.Driver}}\\t{{.Scope}}";

pub(super) fn probe_prefix(engine: &EngineConfig) -> String {
    format!(
        "{PATH_PREFIX}{export}\
         echo DBXDOCKER_PROBE\n\
         if command -v {cli} >/dev/null 2>&1; then echo docker-found; else echo docker-missing; fi\n\
         if {cli} info >/dev/null 2>&1; then echo daemon-ok; else echo daemon-denied; fi\n",
        export = engine.env_prefix(),
        cli = engine.cli,
    )
}

fn resource_snippet(engine: &EngineConfig, kind: ResourceKind) -> String {
    let cli = &engine.cli;
    let marker = kind.legacy_marker();
    match kind {
        ResourceKind::Images => format!(
            "imgs=$({cli} images --no-trunc --format '{IMAGES_FORMAT}' 2>/dev/null)\n\
             if [ -n \"$imgs\" ]; then printf '%s\\n' \"$imgs\"; else\n\
             echo {marker}\n\
             {cli} images --no-trunc --format '{IMAGES_FORMAT_LEGACY}' 2>/dev/null\n\
             fi\n"
        ),
        ResourceKind::Volumes => format!(
            "vols=$({cli} volume ls --format '{VOLUMES_FORMAT}' 2>/dev/null)\n\
             if [ -n \"$vols\" ]; then printf '%s\\n' \"$vols\"; else\n\
             echo {marker}\n\
             {cli} volume ls --format '{VOLUMES_FORMAT_LEGACY}' 2>/dev/null\n\
             fi\n"
        ),
        ResourceKind::Networks => format!(
            "nets=$({cli} network ls --format '{NETWORKS_FORMAT}' 2>/dev/null)\n\
             if [ -n \"$nets\" ]; then printf '%s\\n' \"$nets\"; else\n\
             echo {marker}\n\
             {cli} network ls --format '{NETWORKS_FORMAT_LEGACY}' 2>/dev/null\n\
             fi\n"
        ),
    }
}

/// 远端采集体：探针 + 资源标记 + 采集段落。显式 sudo 与自动提权复用
/// 同一份 body（`sudo -S sh -c '<body>'`，密码走 stdin）。
pub fn resources_body(engine: &EngineConfig, kind: ResourceKind) -> String {
    format!(
        "{}echo {}\n{}",
        probe_prefix(engine),
        kind.marker(),
        resource_snippet(engine, kind)
    )
}

pub fn resources_script(engine: &EngineConfig, kind: ResourceKind) -> String {
    format!(
        "sh -s <<'DBXDOCKER'\n{}DBXDOCKER\n",
        resources_body(engine, kind)
    )
}

/// One grouped image row: `docker images` emits one line per tag; rows that
/// share an image id are merged so the UI can show every repository tag
/// under one image (same shape as the reference Docker workbench).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageRow {
    pub id: String,
    pub repo_tags: Vec<String>,
    pub repo_digests: Vec<String>,
    pub created_at: String,
    pub size: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumeRow {
    pub name: String,
    pub driver: String,
    pub scope: String,
    pub mountpoint: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkRow {
    pub id: String,
    pub name: String,
    pub driver: String,
    pub scope: String,
    pub internal: bool,
}

fn split_legacy<'a>(section: &'a str, marker: &str) -> (&'a str, Option<&'a str>) {
    match section.find(marker) {
        Some(index) => (&section[..index], Some(&section[index + marker.len()..])),
        None => (section, None),
    }
}

fn parse_bool(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "true" | "1" | "yes"
    )
}

/// Parses the tab-separated `docker images` section, grouping tags by id.
/// Malformed rows are skipped line by line, same tolerance as `ps`.
pub fn parse_images_section(section: &str) -> Vec<ImageRow> {
    use std::collections::HashMap;
    let mut rows: Vec<ImageRow> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for line in section.lines() {
        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() < 5 {
            continue;
        }
        let id = fields[0].trim();
        if id.is_empty() {
            continue;
        }
        let (repo, tag, digest, created, size) = if fields.len() >= 6 {
            (
                fields[1].trim(),
                fields[2].trim(),
                fields[3].trim(),
                fields[4].trim(),
                fields[5].trim(),
            )
        } else {
            (
                fields[1].trim(),
                fields[2].trim(),
                "",
                fields[3].trim(),
                fields[4].trim(),
            )
        };
        let repo_tag = if repo.is_empty() || repo == "<none>" {
            None
        } else if tag.is_empty() || tag == "<none>" {
            Some(repo.to_string())
        } else {
            Some(format!("{repo}:{tag}"))
        };
        let repo_digest = if digest.is_empty() || digest == "<none>" {
            None
        } else {
            Some(digest.to_string())
        };
        let row = ImageRow {
            id: id.to_string(),
            repo_tags: repo_tag.iter().cloned().collect(),
            repo_digests: repo_digest.iter().cloned().collect(),
            created_at: created.to_string(),
            size: size.to_string(),
            size_bytes: parse_human_bytes(size),
        };
        match index.get(id) {
            Some(&position) => {
                let existing = &mut rows[position];
                if let Some(tag) = repo_tag {
                    if !existing.repo_tags.contains(&tag) {
                        existing.repo_tags.push(tag);
                    }
                }
                if let Some(digest) = repo_digest {
                    if !existing.repo_digests.contains(&digest) {
                        existing.repo_digests.push(digest);
                    }
                }
                if existing.created_at.is_empty() {
                    existing.created_at = row.created_at;
                }
                if existing.size.is_empty() {
                    existing.size = row.size;
                    existing.size_bytes = row.size_bytes;
                }
            }
            None => {
                index.insert(id.to_string(), rows.len());
                rows.push(row);
            }
        }
    }
    rows
}

pub fn parse_volumes_section(section: &str) -> Vec<VolumeRow> {
    let mut rows = Vec::new();
    for line in section.lines() {
        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() < 3 || fields[0].trim().is_empty() {
            continue;
        }
        rows.push(VolumeRow {
            name: fields[0].trim().to_string(),
            driver: fields[1].trim().to_string(),
            scope: fields[2].trim().to_string(),
            mountpoint: fields
                .get(3)
                .map(|value| value.trim())
                .unwrap_or("")
                .to_string(),
        });
    }
    rows
}

pub fn parse_networks_section(section: &str) -> Vec<NetworkRow> {
    let mut rows = Vec::new();
    for line in section.lines() {
        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() < 4 || fields[0].trim().is_empty() {
            continue;
        }
        rows.push(NetworkRow {
            id: fields[0].trim().to_string(),
            name: fields[1].trim().to_string(),
            driver: fields[2].trim().to_string(),
            scope: fields[3].trim().to_string(),
            internal: fields
                .get(4)
                .map(|value| parse_bool(value))
                .unwrap_or(false),
        });
    }
    rows
}

/// Human size → bytes. Docker reports decimal units (`MB`) and Podman may
/// report IEC (`MiB`); both are accepted, `--`/`N/A` become 0.
pub fn parse_human_bytes(text: &str) -> u64 {
    let text = text.trim();
    if text.is_empty()
        || text == "--"
        || text.eq_ignore_ascii_case("n/a")
        || text.eq_ignore_ascii_case("unknown")
    {
        return 0;
    }
    let split = text
        .find(|ch: char| ch.is_ascii_alphabetic())
        .unwrap_or(text.len());
    let (number, unit) = text.split_at(split);
    let Ok(value) = number.trim().parse::<f64>() else {
        return 0;
    };
    let multiplier = match unit.trim().to_ascii_lowercase().as_str() {
        "" | "b" => 1.0,
        "kb" => 1e3,
        "mb" => 1e6,
        "gb" => 1e9,
        "tb" => 1e12,
        "pb" => 1e15,
        "kib" => 1024.0,
        "mib" => 1024.0_f64.powi(2),
        "gib" => 1024.0_f64.powi(3),
        "tib" => 1024.0_f64.powi(4),
        "pib" => 1024.0_f64.powi(5),
        _ => 1.0,
    };
    if !value.is_finite() || value < 0.0 {
        return 0;
    }
    (value * multiplier).round() as u64
}

pub fn resources_payload(output: &str, kind: ResourceKind) -> Value {
    let probe = parse_probe_before(output, kind.marker());
    let available = probe.docker_found && probe.daemon_ok;
    let needs_sudo = probe.docker_found && !probe.daemon_ok;
    let section = marker_section(output, kind.marker(), None);
    let (modern, legacy) = split_legacy(section, kind.legacy_marker());
    let items = match kind {
        ResourceKind::Images => {
            let mut items = parse_images_section(modern);
            if let Some(legacy) = legacy {
                merge_images(&mut items, parse_images_section(legacy));
            }
            to_values(items)
        }
        ResourceKind::Volumes => {
            let mut items = parse_volumes_section(modern);
            if let Some(legacy) = legacy {
                merge_volumes(&mut items, parse_volumes_section(legacy));
            }
            to_values(items)
        }
        ResourceKind::Networks => {
            let mut items = parse_networks_section(modern);
            if let Some(legacy) = legacy {
                merge_networks(&mut items, parse_networks_section(legacy));
            }
            to_values(items)
        }
    };
    json!({
        "available": available,
        "needsSudo": needs_sudo,
        "resource": kind.as_str(),
        "items": items,
    })
}

impl ResourceKind {
    pub fn unavailable_payload(self, needs_sudo: bool) -> Value {
        json!({
            "available": false,
            "needsSudo": needs_sudo,
            "resource": self.as_str(),
            "items": [],
        })
    }
}

fn to_values<T: Serialize>(items: Vec<T>) -> Value {
    serde_json::to_value(items).unwrap_or_else(|_| Value::Array(Vec::new()))
}

fn merge_images(target: &mut Vec<ImageRow>, incoming: Vec<ImageRow>) {
    for row in incoming {
        if let Some(existing) = target.iter_mut().find(|item| item.id == row.id) {
            for tag in row.repo_tags {
                if !existing.repo_tags.contains(&tag) {
                    existing.repo_tags.push(tag);
                }
            }
            for digest in row.repo_digests {
                if !existing.repo_digests.contains(&digest) {
                    existing.repo_digests.push(digest);
                }
            }
        } else {
            target.push(row);
        }
    }
}

fn merge_volumes(target: &mut Vec<VolumeRow>, incoming: Vec<VolumeRow>) {
    for row in incoming {
        if let Some(existing) = target.iter_mut().find(|item| item.name == row.name) {
            if existing.mountpoint.is_empty() {
                existing.mountpoint = row.mountpoint;
            }
        } else {
            target.push(row);
        }
    }
}

fn merge_networks(target: &mut Vec<NetworkRow>, incoming: Vec<NetworkRow>) {
    for row in incoming {
        if !target.iter().any(|item| item.id == row.id) {
            target.push(row);
        }
    }
}

/// Image id gate: optional `sha256:` prefix plus 12–64 lowercase hex.
pub fn validate_image_id(image_id: &str) -> Result<(), String> {
    let value = image_id.strip_prefix("sha256:").unwrap_or(image_id);
    if (12..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Ok(());
    }
    Err(format!(
        "Invalid image id '{image_id}': expected 12-64 lowercase hex characters (optional sha256: prefix)"
    ))
}

/// Volume name gate: Docker's `[a-zA-Z0-9][a-zA-Z0-9_.-]*`, max 255.
pub fn validate_volume_name(name: &str) -> Result<(), String> {
    let bytes = name.as_bytes();
    let valid = (1..=255).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
    if valid {
        return Ok(());
    }
    Err(format!(
        "Invalid volume name '{name}': expected letters, digits and _ . - (1-255 chars, must start alphanumeric)"
    ))
}

/// Network id gate: 12–64 lowercase hex (same shape as container ids).
pub fn validate_network_id(network_id: &str) -> Result<(), String> {
    if (12..=64).contains(&network_id.len())
        && network_id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Ok(());
    }
    Err(format!(
        "Invalid network id '{network_id}': expected 12-64 lowercase hex characters"
    ))
}

pub fn validate_resource_id(kind: ResourceKind, id: &str) -> Result<(), String> {
    match kind {
        ResourceKind::Images => validate_image_id(id),
        ResourceKind::Volumes => validate_volume_name(id),
        ResourceKind::Networks => validate_network_id(id),
    }
}

/// Short audit/approval text: `<cli> <verb> <id>`.
pub fn remove_audit_command(engine: &EngineConfig, kind: ResourceKind, id: &str) -> String {
    format!("{} {} {}", engine.cli, kind.remove_verb(), id)
}

/// Executed text: endpoint export (if any) plus the audit text.
pub fn remove_exec_command(engine: &EngineConfig, kind: ResourceKind, id: &str) -> String {
    format!(
        "{}{}",
        engine.env_prefix(),
        remove_audit_command(engine, kind, id)
    )
}
