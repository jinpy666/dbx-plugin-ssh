//! Docker 清理（`docker/prune/preview` / `docker/prune/apply`）。
//!
//! 预览是只读采集：按目标列出「将被删除」的对象（已停止容器 / 悬空镜像 /
//! 未使用卷 / 未使用网络）并从 `docker system df` 读取可回收空间；`buildCache`
//! 没有可枚举对象，只报可回收量。执行面复用
//! [`container_ops::execute`] 的只读门 / 执行前审计 / 显式 sudo-first /
//! daemon 权限回落，另外要求 `confirm: true`，并可选 `expectedCount`：
//! 执行前重采一次数量，与预览不一致就拒绝（避免预览后环境漂移误删）。

use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::docker;
use crate::required_string;
use crate::ssh::SshRuntime;

use super::container_ops;
use super::local::{find_local_cli, run_local};
use super::parse::{marker_section, parse_probe_before};
use super::resources_engine::parse_system_df;

/// 预览是只读采集，与资源清单同一上限；执行可能要删除大量层，放宽到 120s。
pub const PRUNE_PREVIEW_TIMEOUT: Duration = Duration::from_secs(30);
pub const PRUNE_TIMEOUT: Duration = Duration::from_secs(120);

pub const PRUNE_MARKER: &str = "DBXDOCKER_PRUNE";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PruneTarget {
    Containers,
    Images,
    Volumes,
    Networks,
    BuildCache,
}

impl PruneTarget {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "containers" => Ok(Self::Containers),
            "images" => Ok(Self::Images),
            "volumes" => Ok(Self::Volumes),
            "networks" => Ok(Self::Networks),
            "buildCache" | "build-cache" => Ok(Self::BuildCache),
            _ => Err(format!(
                "Unsupported prune target '{value}'. Supported: containers, images, volumes, networks, buildCache"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Containers => "containers",
            Self::Images => "images",
            Self::Volumes => "volumes",
            Self::Networks => "networks",
            Self::BuildCache => "buildCache",
        }
    }

    /// `docker system df` 的 kind 键（用于取可回收空间）。
    pub fn disk_kind(self) -> &'static str {
        match self {
            Self::Containers => "containers",
            Self::Images => "images",
            Self::Volumes => "volumes",
            Self::Networks => "networks",
            Self::BuildCache => "buildCache",
        }
    }

    /// 清空动词（审计/错误文本用）。`buildCache` 走 `builder prune`。
    pub fn verb(self) -> &'static str {
        match self {
            Self::Containers => "container prune",
            Self::Images => "image prune",
            Self::Volumes => "volume prune",
            Self::Networks => "network prune",
            Self::BuildCache => "builder prune",
        }
    }

    pub(super) fn preview_args(self) -> Vec<&'static str> {
        match self {
            Self::Containers => vec![
                "ps",
                "-a",
                "--filter",
                "status=exited",
                "--filter",
                "status=created",
                "--filter",
                "status=dead",
                "--format",
                "{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.Status}}",
            ],
            Self::Images => vec![
                "images",
                "--filter",
                "dangling=true",
                "--no-trunc",
                "--format",
                "{{.ID}}\\t{{.Repository}}\\t{{.Tag}}\\t{{.Size}}",
            ],
            Self::Volumes => vec![
                "volume",
                "ls",
                "--filter",
                "dangling=true",
                "--format",
                "{{.Name}}\\t{{.Driver}}",
            ],
            Self::Networks => vec![
                "network",
                "ls",
                "--filter",
                "dangling=true",
                "--format",
                "{{.ID}}\\t{{.Name}}\\t{{.Driver}}",
            ],
            // 构建缓存没有可枚举对象，可回收量只从 `system df` 读。
            Self::BuildCache => vec!["builder", "df"],
        }
    }

    /// `docker <verb> -f` 的 argv 形状。
    pub fn prune_args(self) -> Vec<String> {
        let mut args: Vec<String> = self.verb().split(' ').map(str::to_string).collect();
        args.push("-f".to_string());
        args
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneItem {
    pub id: String,
    pub label: String,
    pub detail: String,
}

/// 把目标采集命令拼进 POSIX 采集体；无用户输入进入脚本文本。
pub fn preview_body(engine: &docker::EngineConfig, target: PruneTarget) -> String {
    let cli = &engine.cli;
    let args = target
        .preview_args()
        .iter()
        .map(|arg| format!("'{arg}'"))
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "{probe}echo {PRUNE_MARKER}\n{cli} {args} 2>/dev/null\necho DBXDOCKER_DF\n{cli} system df 2>/dev/null\n",
        probe = super::resources::probe_prefix(engine),
        cli = cli,
        args = args,
    )
}

pub fn preview_script(engine: &docker::EngineConfig, target: PruneTarget) -> String {
    format!(
        "sh -s <<'DBXDOCKER'\n{}DBXDOCKER\n",
        preview_body(engine, target)
    )
}

fn parse_containers(section: &str) -> Vec<PruneItem> {
    section
        .lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split('\t').collect();
            if fields.len() < 4 || fields[0].trim().is_empty() {
                return None;
            }
            Some(PruneItem {
                id: fields[0].trim().to_string(),
                label: fields[1].trim().to_string(),
                detail: format!("{} · {}", fields[2].trim(), fields[3].trim()),
            })
        })
        .collect()
}

fn parse_dangling_images(section: &str) -> Vec<PruneItem> {
    section
        .lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split('\t').collect();
            if fields.len() < 4 || fields[0].trim().is_empty() {
                return None;
            }
            let repo = fields[1].trim();
            let tag = fields[2].trim();
            let label = if repo.is_empty() || repo == "<none>" {
                "<none>".to_string()
            } else if tag.is_empty() || tag == "<none>" {
                repo.to_string()
            } else {
                format!("{repo}:{tag}")
            };
            Some(PruneItem {
                id: fields[0].trim().to_string(),
                label,
                detail: fields[3].trim().to_string(),
            })
        })
        .collect()
}

fn parse_volumes(section: &str) -> Vec<PruneItem> {
    section
        .lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split('\t').collect();
            if fields.is_empty() || fields[0].trim().is_empty() {
                return None;
            }
            Some(PruneItem {
                id: fields[0].trim().to_string(),
                label: fields[0].trim().to_string(),
                detail: fields
                    .get(1)
                    .map(|value| value.trim())
                    .unwrap_or("")
                    .to_string(),
            })
        })
        .collect()
}

fn parse_networks(section: &str) -> Vec<PruneItem> {
    section
        .lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split('\t').collect();
            if fields.len() < 3 || fields[0].trim().is_empty() {
                return None;
            }
            Some(PruneItem {
                id: fields[0].trim().to_string(),
                label: fields[1].trim().to_string(),
                detail: fields[2].trim().to_string(),
            })
        })
        .collect()
}

fn parse_items(target: PruneTarget, section: &str) -> Vec<PruneItem> {
    match target {
        PruneTarget::Containers => parse_containers(section),
        PruneTarget::Images => parse_dangling_images(section),
        PruneTarget::Volumes => parse_volumes(section),
        PruneTarget::Networks => parse_networks(section),
        PruneTarget::BuildCache => Vec::new(),
    }
}

/// 从 `system df` 里取目标的可回收空间；老引擎没有对应行时返回 `(0, "0B")`。
pub fn reclaimable_for(target: PruneTarget, df_section: &str) -> (u64, String) {
    let rows = parse_system_df(df_section);
    match rows.iter().find(|row| row.kind == target.disk_kind()) {
        Some(row) => (row.reclaimable_bytes, row.reclaimable.clone()),
        None => (0, "0B".to_string()),
    }
}

/// 组装预览 payload。探针缺失/daemon 拒绝都降级为 `available:false`。
pub fn preview_payload(output: &str, target: PruneTarget) -> Value {
    let probe = parse_probe_before(output, PRUNE_MARKER);
    let available = probe.docker_found && probe.daemon_ok;
    let needs_sudo = probe.docker_found && !probe.daemon_ok;
    let items = if available {
        parse_items(
            target,
            marker_section(output, PRUNE_MARKER, Some("DBXDOCKER_DF")),
        )
    } else {
        Vec::new()
    };
    let (reclaimable_bytes, reclaimable) = if available {
        reclaimable_for(target, marker_section(output, "DBXDOCKER_DF", None))
    } else {
        (0, "0B".to_string())
    };
    json!({
        "available": available,
        "needsSudo": needs_sudo,
        "target": target.as_str(),
        "count": items.len(),
        "items": items,
        "reclaimable": reclaimable,
        "reclaimableBytes": reclaimable_bytes,
    })
}

pub fn preview_unavailable_payload(target: PruneTarget, needs_sudo: bool) -> Value {
    json!({
        "available": false,
        "needsSudo": needs_sudo,
        "target": target.as_str(),
        "count": 0,
        "items": [],
        "reclaimable": "0B",
        "reclaimableBytes": 0,
    })
}

/// 从 `prune -f` 的输出里取回收空间（`Total reclaimed space: 1.2GB`）。
pub fn parse_reclaimed(output: &str) -> String {
    for line in output.lines() {
        if !line.to_ascii_lowercase().contains("reclaimed") {
            continue;
        }
        if let Some((_, value)) = line.rsplit_once(':') {
            return value.trim().to_string();
        }
    }
    String::new()
}

fn target_param(params: &Value) -> Result<PruneTarget, String> {
    PruneTarget::parse(required_string(params, "pruneTarget")?)
}

pub(super) fn expected_count(params: &Value) -> Result<Option<u64>, String> {
    match params.get("expectedCount") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .map(Some)
            .ok_or_else(|| "Invalid expectedCount: expected a non-negative integer".to_string()),
    }
}

fn collect_local(
    runtime: &Runtime,
    engine: &docker::EngineConfig,
    target: PruneTarget,
) -> Result<Value, String> {
    let Some(cli) = find_local_cli(&engine.cli) else {
        return Ok(preview_unavailable_payload(target, false));
    };
    let endpoint = engine.endpoint.as_deref();
    let (code, info) = runtime.block_on(run_local(
        &cli,
        &["info", "--format", "{{.ServerVersion}}"],
        PRUNE_PREVIEW_TIMEOUT,
        endpoint,
    ))?;
    if code != 0 {
        return Ok(preview_unavailable_payload(
            target,
            docker::is_daemon_permission_failure(code, &info),
        ));
    }
    let (_, listing) = runtime.block_on(run_local(
        &cli,
        &target.preview_args(),
        PRUNE_PREVIEW_TIMEOUT,
        endpoint,
    ))?;
    let (_, df) = runtime.block_on(run_local(
        &cli,
        &["system", "df"],
        PRUNE_PREVIEW_TIMEOUT,
        endpoint,
    ))?;
    Ok(preview_payload(
        &format!(
            "DBXDOCKER_PROBE\ndocker-found\ndaemon-ok\n{PRUNE_MARKER}\n{listing}\nDBXDOCKER_DF\n{df}"
        ),
        target,
    ))
}

/// 采集一次预览（远端脚本或本机 argv），带显式 sudo-first 与 daemon 权限回落。
fn collect(
    ssh: &SshRuntime,
    runtime: &Runtime,
    params: &Value,
    engine: &docker::EngineConfig,
    target: PruneTarget,
    docker_target: docker::DockerTarget,
    sudo: bool,
) -> Result<Value, String> {
    if docker_target == docker::DockerTarget::Local {
        return collect_local(runtime, engine, target);
    }
    let session_id = required_string(params, "sessionId")?;
    let timeout = PRUNE_PREVIEW_TIMEOUT.as_secs();
    let body = preview_body(engine, target);
    if sudo {
        if let Ok(response) = docker::sudo_exec(ssh, runtime, session_id, &body, timeout) {
            let output = response
                .get("output")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let payload = preview_payload(output, target);
            if payload["available"] == true {
                return Ok(payload);
            }
        }
    }
    let script = preview_script(engine, target);
    let response = runtime.block_on(ssh.exec(session_id, None, &script, false, Some(timeout)))?;
    let output = response
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let payload = preview_payload(output, target);
    if payload["needsSudo"] != true || sudo {
        return Ok(payload);
    }
    let sudo_body = match runtime.block_on(ssh.ensure_sudo_allowed(session_id, &body)) {
        Ok(rebuilt) => rebuilt,
        Err(_) => return Ok(payload),
    };
    if let Ok(sudo_response) =
        runtime.block_on(ssh.exec(session_id, None, &sudo_body, true, Some(timeout)))
    {
        let sudo_output = sudo_response
            .get("output")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let sudo_payload = preview_payload(sudo_output, target);
        if sudo_payload["available"] == true {
            return Ok(sudo_payload);
        }
    }
    Ok(payload)
}

pub fn preview(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let target = target_param(params)?;
    let engine = docker::parse_engine(params)?;
    let docker_target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(docker_target, sudo)?;
    collect(ssh, runtime, params, &engine, target, docker_target, sudo)
}

pub fn apply(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let target = target_param(params)?;
    if params.get("confirm").and_then(Value::as_bool) != Some(true) {
        return Err(format!(
            "docker/prune/apply requires confirm: true (pruneTarget '{}'); preview first with docker/prune/preview",
            target.as_str()
        ));
    }
    let expected = expected_count(params)?;
    let engine = docker::parse_engine(params)?;
    let docker_target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(docker_target, sudo)?;
    if let Some(expected) = expected {
        let current = collect(ssh, runtime, params, &engine, target, docker_target, sudo)?;
        if current["available"] != true {
            return Err(format!("{} is not reachable, nothing pruned", engine.cli));
        }
        let count = current.get("count").and_then(Value::as_u64).unwrap_or(0);
        if count != expected {
            return Err(format!(
                "Refusing to prune: the preview expected {expected} item(s) but the engine now reports {count}. Refresh the preview and retry."
            ));
        }
    }
    let args = target.prune_args();
    let audit = format!("{} {}", engine.cli, args.join(" "));
    let output = container_ops::execute(
        ssh,
        runtime,
        params,
        docker_target,
        sudo,
        &engine,
        "docker/prune/apply",
        &audit,
        &args,
        PRUNE_TIMEOUT,
    )?;
    Ok(json!({
        "success": true,
        "target": target.as_str(),
        "reclaimed": parse_reclaimed(&output),
        "output": output,
    }))
}
