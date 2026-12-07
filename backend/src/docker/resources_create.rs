//! 资源创建（`docker/resources/create`）：卷与网络。
//!
//! 镜像由 `docker/images/pull|tag` 产生，这里只接 `volumes` / `networks`。
//! 请求在进入 CLI 之前完成全部校验（名称/驱动/label 数量与字符集）；远端
//! 命令由固定 flag + 逐个 shell-quote 的位置参数组成，label 值不进入审计。
//! 写入面沿用动作族语义：只读连接拒绝、执行前审计、显式 sudo 一旦执行即终态、
//! 仅 daemon 权限失败回落 Quick Sudo。

use std::time::Duration;

use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::docker;
use crate::required_string;
use crate::ssh::SshRuntime;

use super::container_ops;
use super::resources::{validate_volume_name, ResourceKind};

pub const CREATE_TIMEOUT: Duration = Duration::from_secs(60);

const MAX_LABELS: usize = 16;
const MAX_LABEL_VALUE_BYTES: usize = 256;

/// 只允许创建卷与网络；镜像走 `docker/images/pull|tag`。
pub fn creatable_kind(resource: &str) -> Result<ResourceKind, String> {
    match ResourceKind::parse(resource)? {
        kind @ (ResourceKind::Volumes | ResourceKind::Networks) => Ok(kind),
        other => Err(format!(
            "Unsupported docker resource create '{}': supported volumes, networks (images come from docker/images/pull and docker/images/tag)",
            other.as_str()
        )),
    }
}

/// 网络名与卷名同一字符集，长度按 1–128 钳制（更贴近 Engine 的网络名上限）。
pub fn validate_network_name(name: &str) -> Result<(), String> {
    let bytes = name.as_bytes();
    let valid = (1..=128).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
    if valid {
        return Ok(());
    }
    Err(format!(
        "Invalid network name '{name}': expected letters, digits and _ . - (1-128 chars, must start alphanumeric)"
    ))
}

fn validate_driver(driver: &str) -> Result<(), String> {
    let valid = (1..=64).contains(&driver.len())
        && driver
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
    if valid {
        return Ok(());
    }
    Err(format!(
        "Invalid driver '{driver}': expected letters, digits and _ . - (1-64 chars)"
    ))
}

fn validate_label(label: &str) -> Result<(), String> {
    let Some((key, value)) = label.split_once('=') else {
        return Err(format!("Invalid label '{label}': expected KEY=VALUE"));
    };
    let key_valid = (1..=64).contains(&key.len())
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
    if !key_valid {
        return Err(format!(
            "Invalid label key '{key}': expected letters, digits and _ . - (1-64 chars)"
        ));
    }
    if value.contains('\0') || value.contains('\n') {
        return Err("Label values must not contain NUL or newline bytes".to_string());
    }
    if value.len() > MAX_LABEL_VALUE_BYTES {
        return Err(format!(
            "Label value for '{key}' is too long (max {MAX_LABEL_VALUE_BYTES} bytes)"
        ));
    }
    Ok(())
}

/// `volume|network create` 的动词词干（审计与错误文本共用）。
pub fn engine_verb(kind: ResourceKind) -> &'static str {
    match kind {
        ResourceKind::Volumes => "volume create",
        ResourceKind::Networks => "network create",
        ResourceKind::Images => "image create",
    }
}

/// Pure argv builder shared by the local and remote planes.
pub fn build_create_args(
    kind: ResourceKind,
    name: &str,
    driver: &str,
    internal: bool,
    labels: &[String],
) -> Result<Vec<String>, String> {
    match kind {
        ResourceKind::Volumes => validate_volume_name(name)?,
        ResourceKind::Networks => validate_network_name(name)?,
        ResourceKind::Images => return Err(creatable_kind("images").unwrap_err()),
    }
    if internal && kind != ResourceKind::Networks {
        return Err("internal is only supported for networks".to_string());
    }
    if labels.len() > MAX_LABELS {
        return Err(format!("Too many labels (max {MAX_LABELS})"));
    }
    let driver = driver.trim();
    if !driver.is_empty() {
        validate_driver(driver)?;
    }
    let mut args: Vec<String> = engine_verb(kind).split(' ').map(str::to_string).collect();
    if !driver.is_empty() {
        args.push("--driver".to_string());
        args.push(driver.to_string());
    }
    if kind == ResourceKind::Networks && internal {
        args.push("--internal".to_string());
    }
    for label in labels {
        validate_label(label)?;
        args.push("--label".to_string());
        args.push(label.clone());
    }
    args.push(name.trim().to_string());
    Ok(args)
}

/// Audit text: engine, verb and name only — label values never enter the ledger.
pub fn create_audit_text(engine: &docker::EngineConfig, kind: ResourceKind, name: &str) -> String {
    format!("{} {} {}", engine.cli, engine_verb(kind), name.trim())
}

fn labels_param(params: &Value) -> Result<Vec<String>, String> {
    match params.get("labels") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str().map(str::to_string).ok_or_else(|| {
                    "Invalid labels: expected an array of KEY=VALUE strings".to_string()
                })
            })
            .collect(),
        Some(_) => Err("Invalid labels: expected an array of KEY=VALUE strings".to_string()),
    }
}

pub fn create(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let kind = creatable_kind(required_string(params, "resource")?)?;
    let name = required_string(params, "name")?;
    let driver = params
        .get("driver")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let internal = params.get("internal").and_then(Value::as_bool) == Some(true);
    let labels = labels_param(params)?;
    let args = build_create_args(kind, name, driver, internal, &labels)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let audit_text = create_audit_text(&engine, kind, name);
    let output = container_ops::execute(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        "docker/resources/create",
        &audit_text,
        &args,
        CREATE_TIMEOUT,
    )?;
    Ok(json!({
        "success": true,
        "resource": kind.as_str(),
        "name": name.trim(),
        "output": output,
    }))
}
