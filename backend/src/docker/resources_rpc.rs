//! `docker/resources/list`、`docker/resources/remove`、`docker/engine/info`
//! 的分派体。列表/引擎是只读采集（只读连接放行），删除是破坏性动作
//! （只读连接拒绝、执行前审计、显式 sudo-first + daemon 权限失败回落）。
//! `main.rs` 只保留字面量方法名 + 一行委托。

use std::time::Instant;

use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::docker;
use crate::required_string;
use crate::ssh::SshRuntime;

use super::audit;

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
        if let Ok(response) = docker::sudo_exec(ssh, runtime, session_id, &exec_text, timeout) {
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
