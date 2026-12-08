//! `docker/terminal/open` 执行体（自 `rpc.rs` 拆出以守住结构行数预算）。
//! 授权/只读/审计/注册表语义与 `rpc.rs` 的其他终端方法一致。

use std::sync::Arc;

use dbx_plugin_sdk::PluginEmitter;
use serde_json::Value;
use tokio::runtime::Runtime;

use crate::docker;
use crate::ssh::SshRuntime;
use crate::{optional_u64, required_string};

use super::rpc::audit_action_intent;

pub fn open(
    ssh: &SshRuntime,
    runtime: &Runtime,
    emitter: &PluginEmitter,
    params: &Value,
) -> Result<Value, String> {
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let container_id = required_string(params, "containerId")?.to_string();
    docker::validate_container_id(&container_id)?;
    let shell = docker::TerminalShell::parse(params.get("shell").and_then(Value::as_str))?;
    let cols = params.get("cols").and_then(Value::as_u64);
    let rows = params.get("rows").and_then(Value::as_u64);
    let (cols, rows) = docker::clamp_terminal_size(cols, rows);
    let requested_terminal_id = params
        .get("requestedTerminalId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let after_sequence = optional_u64(params, "afterSequence", 0);
    let needs_sudo = params
        .get("needsSudo")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let (connection_id, source, terminal_sudo) = match target {
        docker::DockerTarget::Local => {
            // 本机没有「只读连接」语义，但也不注入 sudo 密码：容器 CLI 权限
            // 不足时直接给出可读提示（用户可自行把账号加入 docker 组）。
            let plan = docker::terminal_access(false, needs_sudo, false)?;
            let program = docker::find_local_cli(&engine.cli).ok_or_else(|| {
                format!(
                    "Container CLI '{}' was not found on this machine",
                    engine.cli
                )
            })?;
            (
                "local".to_string(),
                docker::TerminalSource::Local {
                    program,
                    args: docker::terminal_local_args(&container_id, shell),
                    endpoint: engine.endpoint.clone(),
                },
                plan == docker::SudoPlan::NonInteractive,
            )
        }
        docker::DockerTarget::Ssh => {
            let session_id = required_string(params, "sessionId")?;
            // 只读连接直接拒绝（容器终端可写容器内文件、可改状态）。
            runtime.block_on(ssh.ensure_writable(session_id))?;
            let connection_id = runtime
                .block_on(ssh.connection_id_for_session(session_id))
                .ok_or("SSH session was not found or expired")?;
            let warm = ssh.has_warm_sudo(&connection_id);
            let effective_needs_sudo = needs_sudo || sudo;
            let plan = docker::terminal_access(false, effective_needs_sudo, warm)?;
            // Canonical CLI form through the allowlist before opening a PTY.
            docker::sudo_gate::terminal(
                ssh,
                runtime,
                session_id,
                &engine,
                &container_id,
                shell,
                plan,
            )?;
            let handle = runtime
                .block_on(ssh.live_handle_for_connection(&connection_id))
                .ok_or_else(|| format!("no live SSH session for connection '{connection_id}'"))?;
            let command = docker::terminal_ssh_command(
                &engine,
                &container_id,
                shell,
                plan == docker::SudoPlan::NonInteractive,
            );
            (
                connection_id,
                docker::TerminalSource::Ssh { handle, command },
                plan == docker::SudoPlan::NonInteractive,
            )
        }
    };

    // 授权/引擎校验通过后、真正建 PTY 前写审计意图行；命令文本不含键入字节。
    audit_action_intent(
        &ssh.data_dir(),
        &docker::terminal_audit_command(&engine, &container_id, shell, terminal_sudo),
    );
    let sink: Arc<dyn docker::StreamSink> = Arc::new(emitter.clone());
    runtime.block_on(docker::TerminalRegistry::global().open(
        docker::TerminalOpenRequest {
            connection_id,
            container_id,
            shell,
            cols,
            rows,
            requested_terminal_id,
            after_sequence,
            source,
        },
        sink,
    ))
}
