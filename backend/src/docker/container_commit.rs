//! 容器提交为镜像（`docker/commit`）。
//!
//! `docker commit` 会把容器当前文件系统固化成新镜像：仓库名/标签/备注在进入
//! CLI 前校验，远端命令由固定 flag + 逐个 shell-quote 的参数组成；审计只记
//! `<cli> commit <containerId> <repo:tag>`，备注（可能含内部信息）不落盘。
//! 写入面沿用动作族：只读连接拒绝、执行前审计、显式 sudo 终态、daemon 权限回落。

use std::time::Duration;

use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::docker;
use crate::required_string;
use crate::ssh::SshRuntime;

use super::container_ops::{self, validate_image_reference};
use super::resources::validate_image_id;

pub const COMMIT_TIMEOUT: Duration = Duration::from_secs(300);

const MAX_MESSAGE_BYTES: usize = 512;

/// 目标仓库必须是 `repository` 形式（不带 tag/digest），tag 单独校验后拼接。
pub fn validate_repository(repository: &str) -> Result<(), String> {
    validate_image_reference(repository)?;
    if repository.contains('@') {
        return Err(format!(
            "Invalid repository '{repository}': expected a repository name, not a digest"
        ));
    }
    // 注册表端口 `host:5000/repo` 合法；最后一段里的 `:` 才是 tag。
    let last_segment = repository.rsplit('/').next().unwrap_or(repository);
    if last_segment.contains(':') {
        return Err(format!(
            "Invalid repository '{repository}': pass the tag separately (tag parameter)"
        ));
    }
    if validate_image_id(repository).is_ok() {
        return Err(format!(
            "Invalid repository '{repository}': expected a repository name, not an image id"
        ));
    }
    Ok(())
}

/// Docker tag 字符集：`[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}`。
pub fn validate_tag(tag: &str) -> Result<(), String> {
    let bytes = tag.as_bytes();
    let valid = (1..=128).contains(&bytes.len())
        && (bytes[0].is_ascii_alphanumeric() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
    if valid {
        return Ok(());
    }
    Err(format!(
        "Invalid tag '{tag}': expected letters, digits and _ . - (1-128 chars)"
    ))
}

pub fn validate_commit_message(message: &str) -> Result<(), String> {
    if message.contains('\0') || message.contains('\n') {
        return Err("Commit message must not contain NUL or newline bytes".to_string());
    }
    if message.len() > MAX_MESSAGE_BYTES {
        return Err(format!(
            "Commit message is too long (max {MAX_MESSAGE_BYTES} bytes)"
        ));
    }
    Ok(())
}

/// `docker commit` 输出的镜像 id：新版 CLI 带 `sha256:` 前缀，老版为裸 64 位。
pub fn parse_image_id(output: &str) -> Option<String> {
    output.lines().map(str::trim).find_map(|line| {
        let value = line.strip_prefix("sha256:").unwrap_or(line);
        let valid_len = (12..=64).contains(&value.len());
        let hex_only = value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
        (valid_len && hex_only).then(|| line.to_string())
    })
}

/// `docker commit [-m <msg>] [--no-pause] <container> <repo:tag>` 的 argv 形状。
pub fn commit_args(container_id: &str, image: &str, message: &str, pause: bool) -> Vec<String> {
    let mut args: Vec<String> = vec!["commit".to_string()];
    if !message.is_empty() {
        args.push("-m".to_string());
        args.push(message.to_string());
    }
    if !pause {
        args.push("--no-pause".to_string());
    }
    args.push(container_id.to_string());
    args.push(image.to_string());
    args
}

pub fn commit(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let container_id = required_string(params, "containerId")?;
    docker::validate_container_id(container_id)?;
    let repository = required_string(params, "repository")?;
    validate_repository(repository)?;
    let tag = params
        .get("tag")
        .and_then(Value::as_str)
        .unwrap_or("latest")
        .trim()
        .to_string();
    validate_tag(&tag)?;
    let message = params
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    validate_commit_message(&message)?;
    let pause = params.get("pause").and_then(Value::as_bool) != Some(false);
    let image = format!("{}:{}", repository.trim(), tag);
    let args = commit_args(container_id, &image, &message, pause);
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let audit = format!("{} commit {} {}", engine.cli, container_id, image);
    let output = container_ops::execute(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        "docker/commit",
        &audit,
        &args,
        COMMIT_TIMEOUT,
    )?;
    Ok(json!({
        "success": true,
        "containerId": container_id,
        "image": image,
        "imageId": parse_image_id(&output),
        "output": output,
    }))
}
