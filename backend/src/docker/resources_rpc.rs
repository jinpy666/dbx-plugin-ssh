//! `docker/resources/list`、`docker/resources/inspect`、`docker/resources/remove`、
//! `docker/engine/info` 的分派体。列表/详情/引擎是只读采集（只读连接放行），
//! 删除是破坏性动作（只读连接拒绝、执行前审计、显式 sudo-first + daemon
//! 权限失败回落）。`main.rs` 只保留字面量方法名 + 一行委托。

use std::time::Instant;

use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::docker;
use crate::required_string;
use crate::ssh::SshRuntime;

use super::audit;
use super::image_ops;

const AUDIT_TOOL_REMOVE: &str = "docker/resources/remove";

/// Reads the `resource` parameter (`images` / `volumes` / `networks`).
fn resource_kind(params: &Value) -> Result<docker::ResourceKind, String> {
    docker::ResourceKind::parse(required_string(params, "resource")?)
}

pub fn resources_list(
    ssh: &SshRuntime,
    runtime: &Runtime,
    params: &Value,
) -> Result<Value, String> {
    let kind = resource_kind(params)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    if target == docker::DockerTarget::Local {
        return runtime.block_on(docker::collect_resources_local(&engine, kind));
    }
    let session_id = required_string(params, "sessionId")?;
    let timeout = docker::RESOURCES_TIMEOUT.as_secs();
    let body = docker::resources_body(&engine, kind);
    // Explicit sudo first; an unusable result falls through to plain once.
    if sudo {
        if let Ok(response) = docker::sudo_exec(ssh, runtime, session_id, &body, timeout) {
            let output = response
                .get("output")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let payload = docker::resources_payload(output, kind);
            if payload["available"] == true {
                return Ok(payload);
            }
        }
    }
    let script = docker::resources_script(&engine, kind);
    let response = runtime.block_on(ssh.exec(session_id, None, &script, false, Some(timeout)))?;
    let output = response
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let payload = docker::resources_payload(&output, kind);
    if payload["needsSudo"] != true || sudo {
        return Ok(payload);
    }
    // found-but-denied and Quick Sudo configured: elevated re-sample once,
    // keeping the degraded plain payload on any failure (read-only calls
    // must not fail just because elevation is unavailable).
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
        let sudo_payload = docker::resources_payload(sudo_output, kind);
        if sudo_payload["available"] == true {
            return Ok(sudo_payload);
        }
    }
    Ok(payload)
}

pub fn engine_info(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    if target == docker::DockerTarget::Local {
        return runtime.block_on(docker::collect_engine_local(&engine));
    }
    let session_id = required_string(params, "sessionId")?;
    let timeout = docker::RESOURCES_TIMEOUT.as_secs();
    let body = docker::engine_body(&engine);
    if sudo {
        if let Ok(response) = docker::sudo_exec(ssh, runtime, session_id, &body, timeout) {
            let output = response
                .get("output")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let payload = docker::engine_payload(output);
            if payload["available"] == true {
                return Ok(payload);
            }
        }
    }
    let script = docker::engine_script(&engine);
    let response = runtime.block_on(ssh.exec(session_id, None, &script, false, Some(timeout)))?;
    let output = response
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let payload = docker::engine_payload(&output);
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
        let sudo_payload = docker::engine_payload(sudo_output);
        if sudo_payload["available"] == true {
            return Ok(sudo_payload);
        }
    }
    Ok(payload)
}

/// Read-only resource details. The id/name gate runs before any I/O and
/// read-only SSH connections are allowed. Explicit sudo is tried first;
/// daemon-permission failures fall back to Quick Sudo once inside
/// [`image_ops::run_readonly`]. The usedBy probe is best-effort: an inspect
/// document is still useful when the extra `docker ps` fails.
pub fn resources_inspect(
    ssh: &SshRuntime,
    runtime: &Runtime,
    params: &Value,
) -> Result<Value, String> {
    let kind = resource_kind(params)?;
    let id = required_string(params, "id")?.to_string();
    docker::validate_resource_id(kind, &id)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let args = docker::inspect_args(kind, &id);
    let output = image_ops::run_readonly(
        ssh,
        runtime,
        params,
        target,
        sudo,
        &engine,
        &args,
        docker::RESOURCE_DETAILS_TIMEOUT,
    )?;
    let document = docker::parse_inspect_document(&output)?;
    let details = match kind {
        docker::ResourceKind::Images => docker::image_details(&document),
        docker::ResourceKind::Volumes => docker::volume_details(&document),
        docker::ResourceKind::Networks => docker::network_details(&document),
    };
    let used_by = match docker::used_by_args(kind, &id) {
        Some(used_args) => image_ops::run_readonly(
            ssh,
            runtime,
            params,
            target,
            sudo,
            &engine,
            &used_args,
            docker::RESOURCE_DETAILS_TIMEOUT,
        )
        .map(|output| docker::parse_used_by_section(&output))
        .unwrap_or_default(),
        None => docker::network_used_by(&document),
    };
    Ok(docker::details_payload(kind, &id, details, used_by))
}

/// Destructive resource removal. The id/name gate runs before any I/O;
/// read-only SSH connections are refused; the audit intent is written
/// before execution and a failure row follows on error. Explicit sudo is
/// terminal once it actually runs (never replayed plain), matching
/// `docker/action`; automatic elevation only happens on daemon-permission
/// failures.
pub fn resources_remove(
    ssh: &SshRuntime,
    runtime: &Runtime,
    params: &Value,
) -> Result<Value, String> {
    let kind = resource_kind(params)?;
    let id = required_string(params, "id")?.to_string();
    docker::validate_resource_id(kind, &id)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let timeout = docker::RESOURCES_TIMEOUT.as_secs();
    let audit_command = docker::remove_audit_command(&engine, kind, &id);
    if target == docker::DockerTarget::Local {
        let data_dir = ssh.data_dir();
        audit::intent(&data_dir, AUDIT_TOOL_REMOVE, &audit_command);
        let started = Instant::now();
        return match runtime.block_on(docker::remove_resource_local(&engine, kind, &id)) {
            Ok(payload) => Ok(payload),
            Err(error) => {
                audit::failure(
                    &data_dir,
                    AUDIT_TOOL_REMOVE,
                    &audit_command,
                    &error,
                    started.elapsed().as_millis() as u64,
                );
                Err(error)
            }
        };
    }
    let session_id = required_string(params, "sessionId")?;
    runtime.block_on(ssh.ensure_writable(session_id))?;
    let command = docker::sudo_audit_command(&audit_command, sudo);
    let exec_text = docker::remove_exec_command(&engine, kind, &id);
    let data_dir = ssh.data_dir();
    audit::intent(&data_dir, AUDIT_TOOL_REMOVE, &command);
    let started = Instant::now();
    let failure = |error: String| {
        audit::failure(
            &data_dir,
            AUDIT_TOOL_REMOVE,
            &command,
            &error,
            started.elapsed().as_millis() as u64,
        );
        error
    };
    if sudo {
        match docker::sudo_attempt(ssh, runtime, session_id, &exec_text, timeout) {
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
                    return Ok(json!({ "success": true, "id": id, "output": output }));
                }
                return Err(failure(format!(
                    "{} {} failed (exit {}): {}",
                    engine.cli,
                    kind.remove_verb(),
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
    let plain = runtime.block_on(ssh.exec(session_id, None, &exec_text, false, Some(timeout)))?;
    let exit_code = plain.get("exitCode").and_then(Value::as_i64).unwrap_or(-1) as i32;
    let output = plain
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if exit_code == 0 {
        return Ok(json!({ "success": true, "id": id, "output": output }));
    }
    if docker::is_daemon_permission_failure(exit_code, &output) {
        let sudo_command = runtime.block_on(ssh.ensure_sudo_allowed(session_id, &exec_text))?;
        return match runtime.block_on(ssh.exec(
            session_id,
            None,
            &sudo_command,
            true,
            Some(timeout),
        )) {
            Ok(sudo_response) => {
                let sudo_output = sudo_response
                    .get("output")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                Ok(json!({ "success": true, "id": id, "output": sudo_output }))
            }
            Err(error) => Err(failure(docker::sudo_fallback_error(error))),
        };
    }
    Err(failure(format!(
        "{} {} failed (exit {}): {}",
        engine.cli,
        kind.remove_verb(),
        exit_code,
        output
    )))
}
