//! 容器复制（`docker/clone`）：从 `docker inspect` 读取源容器的受控配置，
//! 用既有 create 管线新建一个**停止状态**的副本。
//!
//! 复制范围（与参考工作台的 duplicate 语义对齐）：固定源镜像 ID、命令、
//! 环境变量、用户、工作目录、重启策略与非 Compose 标签。明确排除：端口
//! 发布、挂载、网络、特权/设备/资源限制、可写层内容与 Compose 身份标签。
//! `Entrypoint` 不在 CLI `--entrypoint` 的单值能力内，保持镜像默认值并在
//! 协议文档注明差异。审计文本只含引擎/镜像/新名称/源容器 id，不含环境变量
//! 或命令参数。

use std::collections::BTreeMap;
use std::time::Duration;

use serde_json::Value;
use tokio::runtime::Runtime;

use crate::docker;
use crate::required_string;
use crate::ssh::SshRuntime;

use super::container_ops::{
    build_create_args, execute, parse_container_id, validate_container_name, CreateRequest,
};
use super::image_ops::run_readonly;

pub const CLONE_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_CLONE_ENV: usize = 128;
const MAX_CLONE_LABELS: usize = 64;
const COMPOSE_LABEL_PREFIX: &str = "com.docker.compose.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloneConfig {
    pub source_name: String,
    pub image: String,
    pub command: Vec<String>,
    pub environment: Vec<String>,
    pub user: String,
    pub working_dir: String,
    pub labels: BTreeMap<String, String>,
    pub restart_policy: String,
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    value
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

fn restart_policy(value: Option<&Value>) -> String {
    let Some(policy) = value.and_then(Value::as_object) else {
        return "no".to_string();
    };
    let name = policy
        .get("Name")
        .and_then(Value::as_str)
        .unwrap_or("no")
        .to_string();
    let retries = policy
        .get("MaximumRetryCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if name == "on-failure" && retries > 0 {
        format!("on-failure:{retries}")
    } else {
        name
    }
}

/// Parses `docker inspect` output (array form, first object) into the
/// controlled clone subset. Missing/unknown fields degrade to empty values.
pub fn parse_inspect(output: &str) -> Result<CloneConfig, String> {
    // ssh/local collectors may append stderr warnings before or after the
    // JSON document; parse the first JSON value and ignore trailing text.
    let trimmed = output.trim();
    let start = trimmed
        .find(['[', '{'])
        .ok_or("docker inspect produced no JSON document")?;
    let mut stream = serde_json::Deserializer::from_str(&trimmed[start..]).into_iter::<Value>();
    let parsed: Value = stream
        .next()
        .ok_or("docker inspect produced no JSON document")?
        .map_err(|error| format!("Could not parse docker inspect output: {error}"))?;
    let value = match parsed {
        Value::Array(items) => items
            .into_iter()
            .next()
            .ok_or("docker inspect returned an empty array")?,
        Value::Object(_) => parsed,
        _ => return Err("docker inspect returned an unexpected JSON shape".to_string()),
    };
    let config = value
        .get("Config")
        .and_then(Value::as_object)
        .ok_or("docker inspect output has no Config object")?;
    let source_name = value
        .get("Name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim_start_matches('/')
        .to_string();
    let image = value
        .get("Image")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .or_else(|| config.get("Image").and_then(Value::as_str))
        .ok_or("docker inspect output has no image reference")?
        .to_string();
    super::container_ops::validate_image_reference(&image)?;
    let environment = string_array(config.get("Env"))
        .into_iter()
        .filter(|entry| entry.contains('='))
        .take(MAX_CLONE_ENV)
        .collect();
    let labels: BTreeMap<String, String> = config
        .get("Labels")
        .and_then(Value::as_object)
        .map(|labels| {
            labels
                .iter()
                .filter(|(key, _)| !key.starts_with(COMPOSE_LABEL_PREFIX))
                .filter_map(|(key, value)| {
                    value.as_str().map(|value| (key.clone(), value.to_string()))
                })
                .take(MAX_CLONE_LABELS)
                .collect()
        })
        .unwrap_or_default();
    let working_dir = config
        .get("WorkingDir")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let working_dir = if working_dir.starts_with('/') {
        working_dir
    } else {
        String::new()
    };
    Ok(CloneConfig {
        source_name,
        image,
        command: string_array(config.get("Cmd")),
        environment,
        user: config
            .get("User")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        working_dir,
        labels,
        restart_policy: restart_policy(
            value
                .get("HostConfig")
                .and_then(|host| host.get("RestartPolicy")),
        ),
    })
}

/// `source-copy`, truncated to the 128-char container-name budget.
pub fn derive_clone_name(source_name: &str) -> String {
    let base = if source_name.is_empty() {
        "container"
    } else {
        source_name
    };
    let suffix = "-copy";
    let limit = 128usize.saturating_sub(suffix.len());
    let mut name: String = base.chars().take(limit).collect();
    name.push_str(suffix);
    name
}

pub fn resolve_clone_name(requested: &str, source_name: &str) -> Result<String, String> {
    let name = requested.trim();
    if name.is_empty() {
        let derived = derive_clone_name(source_name);
        validate_container_name(&derived)?;
        return Ok(derived);
    }
    validate_container_name(name)?;
    Ok(name.to_string())
}

pub fn build_clone_request(config: &CloneConfig, name: &str) -> CreateRequest {
    CreateRequest {
        name: name.to_string(),
        image: config.image.clone(),
        command: config.command.clone(),
        environment: config.environment.clone(),
        ports: Vec::new(),
        mounts: Vec::new(),
        network: String::new(),
        restart_policy: config.restart_policy.clone(),
        start: false,
        user: config.user.clone(),
        working_dir: config.working_dir.clone(),
        labels: config.labels.clone(),
    }
}

pub fn clone_audit_text(
    engine: &docker::EngineConfig,
    request: &CreateRequest,
    source_id: &str,
) -> String {
    format!(
        "{} create {} (name={}, clone-of={})",
        engine.cli,
        request.image.trim(),
        request.name.trim(),
        source_id
    )
}

pub fn clone(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let source_id = required_string(params, "containerId")?;
    docker::validate_container_id(source_id)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let requested = params
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let inspect = run_readonly(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        &["inspect".to_string(), source_id.to_string()],
        CLONE_TIMEOUT,
    )?;
    let config = parse_inspect(&inspect)?;
    let name = resolve_clone_name(requested, &config.source_name)?;
    let request = build_clone_request(&config, &name);
    let args = build_create_args(&request)?;
    let audit = clone_audit_text(&engine, &request, source_id);
    let output = execute(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        "docker/clone",
        &audit,
        &args,
        CLONE_TIMEOUT,
    )?;
    let id = parse_container_id(&output).ok_or_else(|| {
        format!(
            "{} created the clone but did not return its ID: {}",
            engine.cli,
            docker::output_snippet(&output)
        )
    })?;
    Ok(serde_json::json!({
        "id": id,
        "name": name,
        "sourceId": source_id,
        "image": request.image,
        "started": false,
    }))
}
