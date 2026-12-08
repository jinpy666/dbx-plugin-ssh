//! 镜像操作（`docker/images/pull|tag|untag|history`）。
//!
//! 拉取/打标签/删标签是写入面：只读连接拒绝、意图审计、显式 sudo-first 与
//! daemon 权限失败回落复用 [`container_ops::execute`]；层历史是只读采集，
//! 只读连接放行。镜像引用沿用创建表单的字符集门，命令参数逐个 shell-quote
//! 后进入远端命令，本地目标 argv 直呼。

use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::docker;
use crate::required_string;
use crate::ssh::SshRuntime;

use super::container_ops::{self, remote_command, validate_image_reference};
use super::local::{find_local_cli, run_local};
use super::resources::parse_human_bytes;

pub const IMAGE_PULL_TIMEOUT: Duration = Duration::from_secs(600);
pub const IMAGE_PUSH_TIMEOUT: Duration = Duration::from_secs(900);
pub const IMAGE_SAVE_TIMEOUT: Duration = Duration::from_secs(600);
pub const IMAGE_MUTATION_TIMEOUT: Duration = Duration::from_secs(30);
pub const IMAGE_HISTORY_TIMEOUT: Duration = Duration::from_secs(30);

pub const HISTORY_FORMAT: &str =
    "{{.ID}}\\t{{.CreatedAt}}\\t{{.CreatedBy}}\\t{{.Size}}\\t{{.Comment}}";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageLayer {
    pub id: String,
    pub created_at: String,
    pub created_by: String,
    pub size: String,
    pub size_bytes: u64,
    pub comment: String,
}

pub fn pull_args(image: &str) -> Vec<String> {
    vec!["pull".to_string(), "--quiet".to_string(), image.to_string()]
}

pub fn tag_args(image: &str, target: &str) -> Vec<String> {
    vec!["tag".to_string(), image.to_string(), target.to_string()]
}

pub fn untag_args(reference: &str) -> Vec<String> {
    vec!["rmi".to_string(), reference.to_string()]
}

pub fn push_args(image: &str) -> Vec<String> {
    vec!["push".to_string(), image.to_string()]
}

pub fn save_args(image: &str, path: &str) -> Vec<String> {
    vec![
        "image".to_string(),
        "save".to_string(),
        "-o".to_string(),
        path.to_string(),
        image.to_string(),
    ]
}

pub fn history_args(image: &str) -> Vec<String> {
    vec![
        "history".to_string(),
        "--no-trunc".to_string(),
        "--format".to_string(),
        HISTORY_FORMAT.to_string(),
        image.to_string(),
    ]
}

/// Tag target must be a repository reference, never an image id/digest.
pub fn validate_tag_target(target: &str) -> Result<(), String> {
    validate_image_reference(target)?;
    if target.contains('@') {
        return Err(format!(
            "Invalid tag target '{target}': expected repository[:tag], not a digest"
        ));
    }
    if docker::validate_image_id(target).is_ok() {
        return Err(format!(
            "Invalid tag target '{target}': expected repository[:tag], not an image id"
        ));
    }
    Ok(())
}

/// Untag removes one reference; bare image ids belong to `docker/resources/remove`.
pub fn validate_untag_reference(reference: &str) -> Result<(), String> {
    validate_image_reference(reference)?;
    if reference.contains('@') {
        return Err(format!(
            "Invalid untag reference '{reference}': expected repository[:tag], not a digest"
        ));
    }
    if docker::validate_image_id(reference).is_ok() {
        return Err(format!(
            "Invalid untag reference '{reference}': use docker/resources/remove for image ids"
        ));
    }
    Ok(())
}

/// Push needs a repository reference: ids and digests are not pushable.
pub fn validate_push_reference(image: &str) -> Result<(), String> {
    validate_image_reference(image)?;
    if image.contains('@') {
        return Err(format!(
            "Invalid push reference '{image}': expected repository[:tag], not a digest"
        ));
    }
    if docker::validate_image_id(image).is_ok() {
        return Err(format!(
            "Invalid push reference '{image}': expected repository[:tag], not an image id"
        ));
    }
    Ok(())
}

/// Export targets an absolute `.tar` path on the engine host; the workbench can
/// then pull it over SFTP. Relative paths, `..` segments and NUL/newlines are
/// rejected before any CLI runs.
pub fn validate_export_path(path: &str) -> Result<(), String> {
    let value = path.trim();
    if value.is_empty() || value.len() > 4096 {
        return Err("Invalid export path: expected a non-empty absolute path".to_string());
    }
    if !value.starts_with('/') {
        return Err(format!(
            "Invalid export path '{value}': expected an absolute path"
        ));
    }
    if value.contains("..") || value.contains('\0') || value.contains('\n') {
        return Err(format!(
            "Invalid export path '{value}': '..', NUL and newlines are not allowed"
        ));
    }
    if !value.to_ascii_lowercase().ends_with(".tar") {
        return Err(format!(
            "Invalid export path '{value}': expected a .tar file name"
        ));
    }
    Ok(())
}

/// Parses `docker history --format` lines. Layer ids can be `<missing>`; the
/// comment keeps any remaining tabs because it is the last field.
pub fn parse_history_section(section: &str) -> Vec<ImageLayer> {
    let mut layers = Vec::new();
    for line in section.lines() {
        let fields: Vec<&str> = line.splitn(5, '\t').collect();
        if fields.len() < 4 || fields[0].trim().is_empty() {
            continue;
        }
        let size = fields.get(3).map(|value| value.trim()).unwrap_or("");
        layers.push(ImageLayer {
            id: fields[0].trim().to_string(),
            created_at: fields[1].trim().to_string(),
            created_by: fields[2].trim().to_string(),
            size: size.to_string(),
            size_bytes: parse_human_bytes(size),
            comment: fields
                .get(4)
                .map(|value| value.trim())
                .unwrap_or("")
                .to_string(),
        });
    }
    layers
}

/// Read-only execution shared by `docker/images/history`: local argv or
/// remote shell text, explicit sudo-first, daemon-permission fallback.
#[allow(clippy::too_many_arguments)]
pub(super) fn run_readonly(
    ssh: &SshRuntime,
    runtime: &Runtime,
    params: &Value,
    target: docker::DockerTarget,
    sudo: bool,
    engine: &docker::EngineConfig,
    args: &[String],
    timeout: Duration,
) -> Result<String, String> {
    let failure_text = |code: i32, output: &str| {
        format!(
            "{} {} failed (exit {}): {}",
            engine.cli,
            args.first().map(String::as_str).unwrap_or(""),
            code,
            output
        )
    };
    if target == docker::DockerTarget::Local {
        let Some(cli) = find_local_cli(&engine.cli) else {
            return Err(format!("{} CLI not found on this machine", engine.cli));
        };
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let (exit_code, output) =
            runtime.block_on(run_local(&cli, &refs, timeout, engine.endpoint.as_deref()))?;
        if exit_code == 0 {
            return Ok(output);
        }
        return Err(failure_text(exit_code, &output));
    }
    let session_id = required_string(params, "sessionId")?;
    let exec_text = remote_command(engine, args);
    if sudo {
        if let Ok(response) =
            docker::sudo_exec(ssh, runtime, session_id, &exec_text, timeout.as_secs())
        {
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
            return Err(failure_text(exit_code, &output));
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
    if docker::is_daemon_permission_failure(exit_code, &output) && !sudo {
        if let Ok(sudo_command) = runtime.block_on(ssh.ensure_sudo_allowed(session_id, &exec_text))
        {
            if let Ok(sudo_response) = runtime.block_on(ssh.exec(
                session_id,
                None,
                &sudo_command,
                true,
                Some(timeout.as_secs()),
            )) {
                return Ok(sudo_response
                    .get("output")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string());
            }
        }
    }
    Err(failure_text(exit_code, &output))
}

pub fn pull(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let image = required_string(params, "image")?;
    validate_image_reference(image)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let args = pull_args(image);
    let audit = format!("{} pull {}", engine.cli, image);
    let output = container_ops::execute(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        "docker/images/pull",
        &audit,
        &args,
        IMAGE_PULL_TIMEOUT,
    )?;
    Ok(json!({ "image": image, "output": output }))
}

pub fn tag(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let image = required_string(params, "image")?;
    validate_image_reference(image)?;
    let target = required_string(params, "targetReference")?;
    validate_tag_target(target)?;
    let engine = docker::parse_engine(params)?;
    let docker_target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(docker_target, sudo)?;
    let args = tag_args(image, target);
    let audit = format!("{} tag {} {}", engine.cli, image, target);
    container_ops::execute(
        ssh,
        runtime,
        params,
        docker_target,
        sudo,
        &engine,
        "docker/images/tag",
        &audit,
        &args,
        IMAGE_MUTATION_TIMEOUT,
    )?;
    Ok(json!({ "success": true, "image": image, "targetReference": target }))
}

pub fn untag(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let reference = required_string(params, "reference")?;
    validate_untag_reference(reference)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let args = untag_args(reference);
    let audit = format!("{} rmi {}", engine.cli, reference);
    let output = container_ops::execute(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        "docker/images/untag",
        &audit,
        &args,
        IMAGE_MUTATION_TIMEOUT,
    )?;
    Ok(json!({ "success": true, "reference": reference, "output": output }))
}

pub fn push(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let image = required_string(params, "image")?;
    validate_push_reference(image)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let args = push_args(image);
    let audit = format!("{} push {}", engine.cli, image);
    let output = container_ops::execute(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        "docker/images/push",
        &audit,
        &args,
        IMAGE_PUSH_TIMEOUT,
    )?;
    Ok(json!({ "success": true, "image": image, "output": output }))
}

pub fn export(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let image = required_string(params, "image")?;
    validate_image_reference(image)?;
    let path = required_string(params, "path")?;
    validate_export_path(path)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let args = save_args(image, path);
    let audit = format!("{} image save -o {} {}", engine.cli, path.trim(), image);
    let output = container_ops::execute(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        "docker/images/export",
        &audit,
        &args,
        IMAGE_SAVE_TIMEOUT,
    )?;
    Ok(json!({ "success": true, "image": image, "path": path.trim(), "output": output }))
}

pub fn history(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let image = required_string(params, "image")?;
    validate_image_reference(image)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let args = history_args(image);
    let output = run_readonly(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        &args,
        IMAGE_HISTORY_TIMEOUT,
    )?;
    Ok(json!({
        "image": image,
        "layers": parse_history_section(&output),
    }))
}
