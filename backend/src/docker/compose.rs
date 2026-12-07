//! Compose 项目清单（`docker/compose/list`，只读）。
//!
//! `docker compose ls --all --format json` 给出项目名/状态/配置文件；先用
//! `compose version --short` 判断 compose 插件是否可用，缺失时降级为
//! `available:false` 而不是 RPC 错误。不解析 compose 文件本身，零新增依赖。

use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::docker;
use crate::required_string;
use crate::ssh::SshRuntime;

use super::local::{find_local_cli, run_local};
use super::parse::{marker_section, parse_probe_before};
use super::resources::probe_prefix;

pub const COMPOSE_TIMEOUT: Duration = Duration::from_secs(30);
pub const COMPOSE_ACTION_TIMEOUT: Duration = Duration::from_secs(300);
pub const COMPOSE_UP_TIMEOUT: Duration = Duration::from_secs(600);
pub const COMPOSE_MARKER: &str = "DBXDOCKER_COMPOSE";
pub const COMPOSE_VERSION_MARKER: &str = "DBXDOCKER_COMPOSE_VERSION";

/// 按项目名可执行的动作。`up` 需要配置文件与环境变量，暂不开放。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComposeAction {
    Stop,
    Restart,
    Down,
}

impl ComposeAction {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "stop" => Ok(Self::Stop),
            "restart" => Ok(Self::Restart),
            "down" => Ok(Self::Down),
            _ => Err(format!(
                "Unsupported compose action '{value}'. Supported: stop, restart, down"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stop => "stop",
            Self::Restart => "restart",
            Self::Down => "down",
        }
    }
}

/// Compose 项目名：1–63 字符，字母数字开头，允许 `_ . -`。
pub fn validate_project_name(name: &str) -> Result<(), String> {
    let bytes = name.as_bytes();
    let valid = (1..=63).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
    if valid {
        return Ok(());
    }
    Err(format!(
        "Invalid compose project name '{name}': expected letters, digits and _ . - (1-63 chars, must start alphanumeric)"
    ))
}

/// Compose 文件校验：绝对路径、`.yml`/`.yaml`、无 `..`/NUL/换行。
pub fn validate_config_file(path: &str) -> Result<(), String> {
    let value = path.trim();
    if value.is_empty() || value.len() > 4096 || !value.starts_with('/') {
        return Err(format!(
            "Invalid compose file '{value}': expected an absolute path"
        ));
    }
    if value.contains("..") || value.contains('\0') || value.contains('\n') {
        return Err(format!(
            "Invalid compose file '{value}': '..', NUL and newlines are not allowed"
        ));
    }
    let lower = value.to_ascii_lowercase();
    if !lower.ends_with(".yml") && !lower.ends_with(".yaml") {
        return Err(format!(
            "Invalid compose file '{value}': expected a .yml or .yaml file"
        ));
    }
    Ok(())
}

/// `docker compose [-p <project>] -f <file> up -d [--build]` 的 argv 形状。
pub fn up_args(project: &str, config_file: &str, build: bool) -> Vec<String> {
    let mut args: Vec<String> = vec!["compose".to_string()];
    if !project.trim().is_empty() {
        args.push("-p".to_string());
        args.push(project.trim().to_string());
    }
    args.push("-f".to_string());
    args.push(config_file.trim().to_string());
    args.push("up".to_string());
    args.push("-d".to_string());
    if build {
        args.push("--build".to_string());
    }
    args
}

/// `docker compose -p <project> <action>` 的 argv 形状。
pub fn action_args(project: &str, action: ComposeAction) -> Vec<String> {
    vec![
        "compose".to_string(),
        "-p".to_string(),
        project.to_string(),
        action.as_str().to_string(),
    ]
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposeProject {
    pub name: String,
    /// CLI 原文状态，例如 `running(2)` / `exited(1)`。
    pub status: String,
    /// 括号前的状态词（`running` / `exited` / ...），小写。
    pub state: String,
    pub running: u64,
    pub total: u64,
    pub config_files: Vec<String>,
}

/// 远端采集体：探针 + compose 版本 + 项目 JSON。
pub fn compose_body(engine: &docker::EngineConfig) -> String {
    format!(
        "{probe}echo {version_marker}\n\
         {cli} compose version --short 2>/dev/null\n\
         echo {marker}\n\
         {cli} compose ls --all --format json 2>/dev/null\n",
        probe = probe_prefix(engine),
        version_marker = COMPOSE_VERSION_MARKER,
        marker = COMPOSE_MARKER,
        cli = engine.cli,
    )
}

pub fn compose_script(engine: &docker::EngineConfig) -> String {
    format!("sh -s <<'DBXDOCKER'\n{}DBXDOCKER\n", compose_body(engine))
}

/// `running(2)` → (`running`, 2)；没有括号时总量记 0。
pub fn parse_status(status: &str) -> (String, u64, u64) {
    let trimmed = status.trim();
    let state = trimmed
        .split('(')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let total = trimmed
        .rsplit_once('(')
        .and_then(|(_, rest)| rest.trim_end_matches(')').split(',').next())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let running = if state == "running" { total } else { 0 };
    (state, running, total)
}

fn value_str(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn config_files(value: &Value) -> Vec<String> {
    match value.get("ConfigFiles") {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        Some(Value::String(text)) => text
            .split(',')
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    }
}

fn parse_projects(section: &str) -> Vec<ComposeProject> {
    let text = section.trim();
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let name = value_str(item, "Name");
            if name.is_empty() {
                return None;
            }
            let status = value_str(item, "Status");
            let (state, running, total) = parse_status(&status);
            Some(ComposeProject {
                name,
                status,
                state,
                running,
                total,
                config_files: config_files(item),
            })
        })
        .collect()
}

pub fn compose_payload(output: &str) -> Value {
    let probe = parse_probe_before(output, COMPOSE_VERSION_MARKER);
    let found = probe.docker_found && probe.daemon_ok;
    let version = marker_section(output, COMPOSE_VERSION_MARKER, Some(COMPOSE_MARKER))
        .trim()
        .to_string();
    let available = found && !version.is_empty();
    let projects = if available {
        parse_projects(marker_section(output, COMPOSE_MARKER, None))
    } else {
        Vec::new()
    };
    json!({
        "available": available,
        "needsSudo": probe.docker_found && !probe.daemon_ok,
        "composeVersion": if available { version } else { String::new() },
        "projects": projects,
    })
}

pub fn compose_unavailable_payload(needs_sudo: bool) -> Value {
    json!({
        "available": false,
        "needsSudo": needs_sudo,
        "composeVersion": "",
        "projects": [],
    })
}

fn collect_local(runtime: &Runtime, engine: &docker::EngineConfig) -> Result<Value, String> {
    let Some(cli) = find_local_cli(&engine.cli) else {
        return Ok(compose_unavailable_payload(false));
    };
    let endpoint = engine.endpoint.as_deref();
    let (version_code, version) = runtime.block_on(run_local(
        &cli,
        &["compose", "version", "--short"],
        COMPOSE_TIMEOUT,
        endpoint,
    ))?;
    if version_code != 0 || version.trim().is_empty() {
        return Ok(compose_unavailable_payload(false));
    }
    let (_, listing) = runtime.block_on(run_local(
        &cli,
        &["compose", "ls", "--all", "--format", "json"],
        COMPOSE_TIMEOUT,
        endpoint,
    ))?;
    Ok(compose_payload(&format!(
        "DBXDOCKER_PROBE\ndocker-found\ndaemon-ok\n{COMPOSE_VERSION_MARKER}\n{version}\n{COMPOSE_MARKER}\n{listing}"
    )))
}

pub fn list(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    if target == docker::DockerTarget::Local {
        return collect_local(runtime, &engine);
    }
    let session_id = required_string(params, "sessionId")?;
    let timeout = COMPOSE_TIMEOUT.as_secs();
    let body = compose_body(&engine);
    if sudo {
        if let Ok(response) = docker::sudo_exec(ssh, runtime, session_id, &body, timeout) {
            let output = response
                .get("output")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let payload = compose_payload(output);
            if payload["available"] == true {
                return Ok(payload);
            }
        }
    }
    let script = compose_script(&engine);
    let response = runtime.block_on(ssh.exec(session_id, None, &script, false, Some(timeout)))?;
    let output = response
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let payload = compose_payload(&output);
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
        let sudo_payload = compose_payload(sudo_output);
        if sudo_payload["available"] == true {
            return Ok(sudo_payload);
        }
    }
    Ok(payload)
}

/// 编排动作（stop / restart / down）。破坏性：要求 `confirm: true`、只读连接
/// 拒绝、执行前审计；`up` 需要配置文件，未开放。
pub fn action(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let project = required_string(params, "project")?.to_string();
    validate_project_name(&project)?;
    let action = ComposeAction::parse(required_string(params, "action")?)?;
    if params.get("confirm").and_then(Value::as_bool) != Some(true) {
        return Err(format!(
            "docker/compose/action requires confirm: true (project '{project}', action '{}')",
            action.as_str()
        ));
    }
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let args = action_args(&project, action);
    let audit = format!("{} compose -p {} {}", engine.cli, project, action.as_str());
    let output = super::container_ops::execute(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        "docker/compose/action",
        &audit,
        &args,
        COMPOSE_ACTION_TIMEOUT,
    )?;
    Ok(json!({
        "success": true,
        "project": project,
        "action": action.as_str(),
        "output": output,
    }))
}

/// `docker compose [-p proj] -f <file> up -d`：用指定 compose 文件拉起项目。
/// 与 stop/restart/down 一样是破坏性面（会创建/重建容器），要求 confirm。
pub fn up(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let config_file = required_string(params, "configFile")?.to_string();
    validate_config_file(&config_file)?;
    let project = params
        .get("project")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if !project.is_empty() {
        validate_project_name(&project)?;
    }
    if params.get("confirm").and_then(Value::as_bool) != Some(true) {
        return Err(
            "docker/compose/up requires confirm: true (it creates or recreates containers)"
                .to_string(),
        );
    }
    let build = params.get("build").and_then(Value::as_bool) == Some(true);
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let args = up_args(&project, &config_file, build);
    let suffix = if build { " --build" } else { "" };
    let audit = if project.is_empty() {
        format!(
            "{} compose -f {} up -d{suffix}",
            engine.cli,
            config_file.trim()
        )
    } else {
        format!(
            "{} compose -p {} -f {} up -d{suffix}",
            engine.cli,
            project,
            config_file.trim()
        )
    };
    let output = super::container_ops::execute(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        "docker/compose/up",
        &audit,
        &args,
        COMPOSE_UP_TIMEOUT,
    )?;
    Ok(json!({
        "success": true,
        "project": project,
        "configFile": config_file.trim(),
        "build": build,
        "output": output,
    }))
}
