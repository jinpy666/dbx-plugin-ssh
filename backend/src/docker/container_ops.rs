//! 容器创建 / 重命名（`docker/create`、`docker/rename`）。
//!
//! 创建请求在进入任何 CLI 之前完成全量校验：名称/镜像/网络/重启策略、
//! 环境变量与命令长度、端口范围和协议、挂载源/目标与只读标记。远端执行
//! 文本由每个参数单独 `shell_quote` 组合，环境变量与命令不会拼进脚本本体；
//! 审计文本只含引擎/动词/镜像/名称，**绝不包含环境变量值或命令参数**。
//!
//! 写入面沿用 `docker/action` 的语义：只读连接拒绝、意图行先落盘、显式
//! sudo-first（一旦实际执行即终态）、daemon 权限失败才回落 Quick Sudo。

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::docker;
use crate::exec;
use crate::required_string;
use crate::ssh::SshRuntime;

use super::audit;
use super::local::{find_local_cli, run_local};

pub const CREATE_TIMEOUT: Duration = Duration::from_secs(120);
pub const RENAME_TIMEOUT: Duration = Duration::from_secs(30);

const MAX_ARGS: usize = 128;
const MAX_ARG_BYTES: usize = 8 * 1024;
const MAX_ENV: usize = 128;
const MAX_PORTS: usize = 64;
const MAX_MOUNTS: usize = 64;

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PortBinding {
    #[serde(default)]
    pub host_ip: String,
    #[serde(default)]
    pub host_port: Option<u16>,
    pub container_port: u16,
    #[serde(default)]
    pub protocol: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MountBinding {
    #[serde(rename = "type", default)]
    pub mount_type: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub read_only: bool,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CreateRequest {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub image: String,
    #[serde(default)]
    pub command: Vec<String>,
    #[serde(default)]
    pub environment: Vec<String>,
    #[serde(default)]
    pub ports: Vec<PortBinding>,
    #[serde(default)]
    pub mounts: Vec<MountBinding>,
    #[serde(default)]
    pub network: String,
    #[serde(default)]
    pub restart_policy: String,
    #[serde(default)]
    pub start: bool,
    /// 容器复制用：创建表单不暴露，但 clone 需要保留源容器配置。
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub working_dir: String,
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
}

pub fn validate_container_name(name: &str) -> Result<(), String> {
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
        "Invalid container name '{name}': expected letters, digits and _ . - (1-128 chars, must start alphanumeric)"
    ))
}

pub fn validate_image_reference(image: &str) -> Result<(), String> {
    let valid = !image.is_empty()
        && image.len() <= 512
        && !image.starts_with('-')
        && image.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'_' | b'.' | b'-' | b'/' | b':' | b'@' | b'+')
        });
    if valid {
        return Ok(());
    }
    Err(format!(
        "Invalid image reference '{image}': expected registry/path[:tag|@digest] (1-512 chars)"
    ))
}

fn validate_env_entry(entry: &str) -> Result<(), String> {
    let Some((key, value)) = entry.split_once('=') else {
        return Err(format!(
            "Invalid environment entry '{entry}': expected KEY=VALUE"
        ));
    };
    let valid_key = !key.is_empty()
        && key.len() <= 128
        && (key.as_bytes()[0].is_ascii_alphabetic() || key.as_bytes()[0] == b'_')
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
    if !valid_key {
        return Err(format!(
            "Invalid environment key '{key}': expected [A-Za-z_][A-Za-z0-9_]*"
        ));
    }
    if value.contains('\0') {
        return Err("Environment values must not contain NUL bytes".to_string());
    }
    if value.len() > MAX_ARG_BYTES {
        return Err(format!(
            "Environment value for '{key}' is too long (max {MAX_ARG_BYTES} bytes)"
        ));
    }
    Ok(())
}

fn validate_command_arg(arg: &str) -> Result<(), String> {
    if arg.contains('\0') {
        return Err("Command arguments must not contain NUL bytes".to_string());
    }
    if arg.len() > MAX_ARG_BYTES {
        return Err(format!(
            "Command argument is too long (max {MAX_ARG_BYTES} bytes)"
        ));
    }
    Ok(())
}

fn validate_network_name(network: &str) -> Result<(), String> {
    let valid = (1..=128).contains(&network.len())
        && network
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
    if valid {
        return Ok(());
    }
    Err(format!(
        "Invalid network name '{network}': expected letters, digits and _ . - (1-128 chars)"
    ))
}

/// Returns the normalized policy (`no` when empty). `on-failure:N` is
/// accepted for API callers; the workbench form only sends the base modes.
pub fn normalize_restart_policy(policy: &str) -> Result<String, String> {
    let value = policy.trim().to_ascii_lowercase();
    if value.is_empty() {
        return Ok("no".to_string());
    }
    if matches!(
        value.as_str(),
        "no" | "always" | "unless-stopped" | "on-failure"
    ) {
        return Ok(value);
    }
    if let Some(retries) = value.strip_prefix("on-failure:") {
        if !retries.is_empty()
            && retries.len() <= 4
            && retries.bytes().all(|byte| byte.is_ascii_digit())
            && retries.parse::<u16>().map(|n| n <= 1000).unwrap_or(false)
        {
            return Ok(value);
        }
    }
    Err(format!(
        "Unsupported restart policy '{policy}': expected no, always, unless-stopped, on-failure or on-failure:N"
    ))
}

fn render_port(binding: &PortBinding) -> Result<String, String> {
    if binding.container_port == 0 {
        return Err("Container port must not be 0".to_string());
    }
    let protocol = binding.protocol.trim().to_ascii_lowercase();
    let protocol = if protocol.is_empty() {
        "tcp".to_string()
    } else {
        protocol
    };
    if protocol != "tcp" && protocol != "udp" {
        return Err(format!(
            "Unsupported port protocol '{}': expected tcp or udp",
            binding.protocol
        ));
    }
    let host_ip = binding.host_ip.trim();
    if !host_ip.is_empty()
        && (host_ip.len() > 64
            || !host_ip
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b':' | b'-')))
    {
        return Err(format!("Invalid host IP '{host_ip}'"));
    }
    let mut rendered = String::new();
    if !host_ip.is_empty() {
        if host_ip.contains(':') && !host_ip.starts_with('[') {
            rendered.push('[');
            rendered.push_str(host_ip);
            rendered.push(']');
        } else {
            rendered.push_str(host_ip);
        }
        rendered.push(':');
        let host_port = binding
            .host_port
            .ok_or("hostPort is required when hostIp is set")?;
        rendered.push_str(&host_port.to_string());
        rendered.push(':');
    } else if let Some(host_port) = binding.host_port {
        rendered.push_str(&host_port.to_string());
        rendered.push(':');
    }
    rendered.push_str(&binding.container_port.to_string());
    rendered.push('/');
    rendered.push_str(&protocol);
    Ok(rendered)
}

fn render_mount(binding: &MountBinding) -> Result<String, String> {
    let mount_type = binding.mount_type.trim().to_ascii_lowercase();
    if mount_type != "bind" && mount_type != "volume" {
        return Err(format!(
            "Unsupported mount type '{}': expected bind or volume",
            binding.mount_type
        ));
    }
    let source = binding.source.trim();
    if source.is_empty() {
        return Err("Mount source must not be empty".to_string());
    }
    if source.contains(',') || source.contains('\0') || source.len() > 4096 {
        return Err(format!(
            "Invalid mount source '{source}': commas/NUL are not supported"
        ));
    }
    if mount_type == "bind" {
        if !source.starts_with('/') {
            return Err(format!(
                "Bind mount source '{source}' must be an absolute path"
            ));
        }
    } else {
        docker::validate_volume_name(source)?;
    }
    let target = docker::normalize_container_path(&binding.target)?;
    if target.contains(',') {
        return Err("Mount target must not contain commas".to_string());
    }
    let mut rendered = format!("type={mount_type},source={source},target={target}");
    if binding.read_only {
        rendered.push_str(",readonly");
    }
    Ok(rendered)
}

/// Pure argv builder shared by the local (direct exec) and remote
/// (shell-quoted) planes. Everything user-controlled is a positional
/// argument to the CLI; fixed flags stay fixed.
pub fn build_create_args(request: &CreateRequest) -> Result<Vec<String>, String> {
    validate_container_name(&request.name)?;
    validate_image_reference(&request.image)?;
    if request.command.len() > MAX_ARGS {
        return Err(format!("Too many command arguments (max {MAX_ARGS})"));
    }
    if request.environment.len() > MAX_ENV {
        return Err(format!("Too many environment entries (max {MAX_ENV})"));
    }
    if request.ports.len() > MAX_PORTS {
        return Err(format!("Too many port bindings (max {MAX_PORTS})"));
    }
    if request.mounts.len() > MAX_MOUNTS {
        return Err(format!("Too many mounts (max {MAX_MOUNTS})"));
    }
    let restart = normalize_restart_policy(&request.restart_policy)?;
    let mut args: Vec<String> = Vec::new();
    if request.start {
        args.push("run".to_string());
        args.push("-d".to_string());
    } else {
        args.push("create".to_string());
    }
    args.push("--name".to_string());
    args.push(request.name.trim().to_string());
    args.push("--restart".to_string());
    args.push(restart);
    super::create_extras::append_identity_args(
        &mut args,
        &request.user,
        &request.working_dir,
        &request.labels,
    )?;
    for entry in &request.environment {
        validate_env_entry(entry)?;
        args.push("--env".to_string());
        args.push(entry.clone());
    }
    for binding in &request.ports {
        args.push("--publish".to_string());
        args.push(render_port(binding)?);
    }
    for mount in &request.mounts {
        args.push("--mount".to_string());
        args.push(render_mount(mount)?);
    }
    let network = request.network.trim();
    if !network.is_empty() {
        validate_network_name(network)?;
        args.push("--network".to_string());
        args.push(network.to_string());
    }
    args.push(request.image.trim().to_string());
    for arg in &request.command {
        validate_command_arg(arg)?;
        args.push(arg.clone());
    }
    Ok(args)
}

/// Audit/display text: engine, verb, image and name only. Environment
/// values, command arguments and mount sources never enter the ledger.
pub fn create_audit_text(engine: &docker::EngineConfig, request: &CreateRequest) -> String {
    let verb = if request.start { "run" } else { "create" };
    format!(
        "{} {} {} (name={})",
        engine.cli,
        verb,
        request.image.trim(),
        request.name.trim()
    )
}

/// Remote command text: fixed CLI + every argv element single-quoted.
pub fn remote_command(engine: &docker::EngineConfig, args: &[String]) -> String {
    let mut text = format!("{}{}", engine.env_prefix(), engine.cli);
    for arg in args {
        text.push(' ');
        text.push_str(&exec::shell_quote(arg));
    }
    text
}

/// Finds the container id in `docker create` / `docker run -d` output,
/// skipping warning lines.
pub fn parse_container_id(output: &str) -> Option<String> {
    output.lines().map(str::trim).find_map(|line| {
        let valid_len = (12..=64).contains(&line.len());
        let hex_only = line
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
        (valid_len && hex_only).then(|| line.to_string())
    })
}

/// Shared destructive execution: local argv or remote shell text, read-only
/// gate, audit intent/failure, explicit sudo-first and daemon-permission
/// fallback. Returns the CLI output on success.
#[allow(clippy::too_many_arguments)]
pub(super) fn execute(
    ssh: &SshRuntime,
    runtime: &Runtime,
    params: &Value,
    target: docker::DockerTarget,
    sudo: bool,
    engine: &docker::EngineConfig,
    tool: &str,
    audit_text: &str,
    args: &[String],
    timeout: Duration,
) -> Result<String, String> {
    let data_dir = ssh.data_dir();
    let audit_command = docker::sudo_audit_command(audit_text, sudo);
    if target == docker::DockerTarget::Local {
        audit::intent(&data_dir, tool, &audit_command);
        let started = Instant::now();
        let failure = |error: String| {
            audit::failure(
                &data_dir,
                tool,
                &audit_command,
                &error,
                started.elapsed().as_millis() as u64,
            );
            error
        };
        let Some(cli) = find_local_cli(&engine.cli) else {
            return Err(failure(format!(
                "{} CLI not found on this machine",
                engine.cli
            )));
        };
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let (exit_code, output) = runtime
            .block_on(run_local(&cli, &refs, timeout, engine.endpoint.as_deref()))
            .map_err(failure)?;
        if exit_code == 0 {
            return Ok(output);
        }
        return Err(failure(format!(
            "{} {} failed (exit {}): {}",
            engine.cli,
            args.first().map(String::as_str).unwrap_or(""),
            exit_code,
            output
        )));
    }
    let session_id = required_string(params, "sessionId")?;
    runtime.block_on(ssh.ensure_writable(session_id))?;
    let exec_text = remote_command(engine, args);
    audit::intent(&data_dir, tool, &audit_command);
    let started = Instant::now();
    let failure = |error: String| {
        audit::failure(
            &data_dir,
            tool,
            &audit_command,
            &error,
            started.elapsed().as_millis() as u64,
        );
        error
    };
    if sudo {
        match docker::sudo_attempt(ssh, runtime, session_id, &exec_text, timeout.as_secs()) {
            Ok(docker::SudoAttempt::Ran(response)) => {
                let exit_code = response
                    .get("exitCode")
                    .and_then(Value::as_i64)
                    .unwrap_or(-1) as i32;
                let output = response
                    .get("output")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if exit_code == 0 {
                    return Ok(output);
                }
                return Err(failure(format!(
                    "{} {} failed (exit {}): {}",
                    engine.cli,
                    args.first().map(String::as_str).unwrap_or(""),
                    exit_code,
                    output
                )));
            }
            Ok(docker::SudoAttempt::Unavailable) => {}
            Err(error) => {
                return Err(failure(format!("sudo execution failed: {error}")));
            }
        }
    }
    let plain =
        runtime.block_on(ssh.exec(session_id, None, &exec_text, false, Some(timeout.as_secs())))?;
    let exit_code = plain.get("exitCode").and_then(Value::as_i64).unwrap_or(-1) as i32;
    let output = plain
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if exit_code == 0 {
        return Ok(output);
    }
    if docker::is_daemon_permission_failure(exit_code, &output) {
        let sudo_command = runtime.block_on(ssh.ensure_sudo_allowed(session_id, &exec_text))?;
        return match runtime.block_on(ssh.exec(
            session_id,
            None,
            &sudo_command,
            true,
            Some(timeout.as_secs()),
        )) {
            Ok(sudo_response) => Ok(sudo_response
                .get("output")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()),
            Err(error) => Err(failure(docker::sudo_fallback_error(error))),
        };
    }
    Err(failure(format!(
        "{} {} failed (exit {}): {}",
        engine.cli,
        args.first().map(String::as_str).unwrap_or(""),
        exit_code,
        output
    )))
}

pub fn create(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let raw = params
        .get("request")
        .cloned()
        .ok_or("Missing request: expected a create-container object")?;
    let request: CreateRequest = serde_json::from_value(raw)
        .map_err(|error| format!("Invalid docker create request: {error}"))?;
    let args = build_create_args(&request)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let audit_text = create_audit_text(&engine, &request);
    let output = execute(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        "docker/create",
        &audit_text,
        &args,
        CREATE_TIMEOUT,
    )?;
    let id = parse_container_id(&output).ok_or_else(|| {
        format!(
            "{} created the container but did not return its ID: {}",
            engine.cli,
            docker::output_snippet(&output)
        )
    })?;
    Ok(json!({
        "id": id,
        "name": request.name,
        "started": request.start,
        "output": output,
    }))
}

pub fn rename(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let container_id = required_string(params, "containerId")?;
    docker::validate_container_id(container_id)?;
    let name = required_string(params, "name")?;
    validate_container_name(name)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let args = vec![
        "rename".to_string(),
        container_id.to_string(),
        name.to_string(),
    ];
    let audit_text = format!("{} rename {} {}", engine.cli, container_id, name);
    execute(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        "docker/rename",
        &audit_text,
        &args,
        RENAME_TIMEOUT,
    )?;
    Ok(json!({ "success": true, "id": container_id, "name": name }))
}
