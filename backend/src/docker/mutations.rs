//! 破坏性 Docker 方法（`docker/action`、`docker/files/write`、
//! `docker/files/delete`）：从 `rpc` 拆出的执行体，保留原有的本地直连、
//! 只读门、先审计后执行与 Quick Sudo 回落；新增显式 `sudo: true` 的
//! sudo-first 路径（回退 plain 一次）。审计命令文本在 sudo 模式下加
//! `sudo ` 前缀。`rpc` 只保留同名的短分派。

use std::time::Instant;

use serde_json::{json, Value};
use tokio::runtime::Runtime;

use crate::docker;
use crate::required_string;
use crate::ssh::SshRuntime;

use super::rpc::{audit_action_failure, audit_action_intent};
use super::sudo_mode::{sudo_audit_command, sudo_exec};

pub fn action(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let container_id = required_string(params, "containerId")?;
    docker::validate_container_id(container_id)?;
    let action = docker::parse_action(required_string(params, "action")?)?;
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    if target == docker::DockerTarget::Local {
        // 本机动作同样先审计再执行；本机没有只读连接语义，
        // 破坏性确认由前端/MCP 确认门承担。
        audit_action_intent(
            &ssh.data_dir(),
            &docker::action_command(&engine, action, container_id),
        );
        let started = Instant::now();
        return match runtime.block_on(docker::perform_action_local(&engine, container_id, action)) {
            Ok(payload) => Ok(payload),
            Err(error) => {
                audit_action_failure(
                    &ssh.data_dir(),
                    &docker::action_command(&engine, action, container_id),
                    &error,
                    started.elapsed().as_millis() as u64,
                );
                Err(error)
            }
        };
    }
    let session_id = required_string(params, "sessionId")?;
    // 只读连接直接拒绝：动作会改变远端容器状态。
    runtime.block_on(ssh.ensure_writable(session_id))?;
    // 审计/展示文本用短形态（cli 动词 id）；实际执行命令额外
    // 带端点 export 前缀（POSIX），sudo 回落重放同一条文本。
    let command = sudo_audit_command(&docker::action_command(&engine, action, container_id), sudo);
    let exec_text = docker::exec_command(&engine, action, container_id);
    // 执行前写审计（意图行）：即使 sidecar 中途退出，账本上也留
    // 有一条记录；失败时补一行带错误详情的失败行。
    audit_action_intent(&ssh.data_dir(), &command);
    let started = Instant::now();
    let failure = |error: String| {
        audit_action_failure(
            &ssh.data_dir(),
            &command,
            &error,
            started.elapsed().as_millis() as u64,
        );
        error
    };
    // 显式 sudo：先提权执行一次。提权命令一旦真正跑起来，结果就是终态——
    // 非零退出也绝不回退 plain 重跑，避免 restart/rm 等动作被执行两次。
    // 只有提权管线本身不可用（Quick Sudo 未配置/只读/白名单拒绝）才回退。
    if sudo {
        match docker::sudo_attempt(
            ssh,
            runtime,
            session_id,
            &exec_text,
            docker::ACTION_TIMEOUT.as_secs(),
        ) {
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
                    return Ok(json!({ "success": true, "output": output }));
                }
                return Err(failure(format!(
                    "{} {} failed (exit {}): {}",
                    engine.cli,
                    action.as_str(),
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
    let plain = runtime.block_on(ssh.exec(
        session_id,
        None,
        &exec_text,
        false,
        Some(docker::ACTION_TIMEOUT.as_secs()),
    ))?;
    let exit_code = plain.get("exitCode").and_then(Value::as_i64).unwrap_or(-1) as i32;
    let output = plain
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if exit_code == 0 {
        return Ok(json!({ "success": true, "output": output }));
    }
    if docker::is_daemon_permission_failure(exit_code, &output) {
        // daemon socket 权限失败是唯一允许回落 sudo 的失败形态：
        // 其余失败重试可能把半执行的动作应用两次。回落走与
        // ssh/exec 同一条 Quick Sudo 管线（编排凭据、use_pty、
        // keepalive 全部复用），连接级 sudoers 白名单同语义生效，
        // 白名单放行时以重建后的 token 命令提权重跑。
        let sudo_command = runtime.block_on(ssh.ensure_sudo_allowed(session_id, &exec_text))?;
        return match runtime.block_on(ssh.exec(
            session_id,
            None,
            &sudo_command,
            true,
            Some(docker::ACTION_TIMEOUT.as_secs()),
        )) {
            Ok(sudo_response) => {
                let sudo_output = sudo_response
                    .get("output")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                Ok(json!({ "success": true, "output": sudo_output }))
            }
            Err(error) => Err(failure(docker::sudo_fallback_error(error))),
        };
    }
    Err(failure(format!(
        "{} {} failed (exit {}): {}",
        engine.cli,
        action.as_str(),
        exit_code,
        output
    )))
}

/// `docker/files/write`：base64 解码后 ≤64 KiB，同目录临时文件 + `mv`
/// 原子覆盖；只读连接拒绝（§5.4），审计行只含路径与字节数（§5.8）。
pub fn files_write(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let container_id = required_string(params, "containerId")?;
    docker::validate_container_id(container_id)?;
    let path = docker::validate_mutation_path(required_string(params, "path")?)?;
    let (data_base64, bytes) = docker::parse_write_data(params)?;
    let overwrite = docker::parse_overwrite(params)?;
    let temp_path = docker::write_temp_path(&path)?;
    let command = sudo_audit_command(
        &docker::files_write_command(&engine, container_id, &path, bytes),
        sudo,
    );
    if target == docker::DockerTarget::Local {
        audit_action_intent(&ssh.data_dir(), &command);
        let started = Instant::now();
        return match runtime.block_on(docker::collect_files_write_local(
            &engine,
            container_id,
            &path,
            &data_base64,
            overwrite,
            &temp_path,
        )) {
            Ok(payload) => Ok(payload),
            Err(error) => {
                audit_action_failure(
                    &ssh.data_dir(),
                    &command,
                    &error,
                    started.elapsed().as_millis() as u64,
                );
                Err(error)
            }
        };
    }
    let session_id = required_string(params, "sessionId")?;
    // 只读连接直接拒绝：写容器内文件是破坏性动作。与 `ensure_writable`
    // 同查询同文案，但把判定收敛到可离线单测的 `docker::mutation_access`。
    let read_only = runtime.block_on(ssh.session_read_only(session_id))?;
    docker::mutation_access(read_only)?;
    let script = docker::files_write_script(
        &engine,
        container_id,
        &path,
        &data_base64,
        overwrite,
        &temp_path,
    )?;
    audit_action_intent(&ssh.data_dir(), &command);
    let started = Instant::now();
    // 显式 sudo：脚本本身是自包含的 `sh -c ...`，可直接作为提权命令体。
    // 提权失败/结果不可用时回退 plain 一次。
    if sudo {
        match try_sudo_files_write(
            ssh,
            runtime,
            session_id,
            &script,
            &path,
            docker::FILES_WRITE_TIMEOUT.as_secs(),
        ) {
            SudoMutation::Executed(result) => {
                if let Err(error) = &result {
                    audit_action_failure(
                        &ssh.data_dir(),
                        &command,
                        error,
                        started.elapsed().as_millis() as u64,
                    );
                }
                return result;
            }
            SudoMutation::Unavailable => {}
        }
    }
    let response = match runtime.block_on(ssh.exec(
        session_id,
        None,
        &script,
        false,
        Some(docker::FILES_WRITE_TIMEOUT.as_secs()),
    )) {
        Ok(response) => response,
        Err(error) => {
            audit_action_failure(
                &ssh.data_dir(),
                &command,
                &error,
                started.elapsed().as_millis() as u64,
            );
            return Err(error);
        }
    };
    let output = response
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let failure = response
        .get("exitCode")
        .and_then(Value::as_i64)
        .filter(|code| *code != 0)
        .map(|code| {
            format!(
                "docker/files/write failed (exit {code}): {}",
                docker::output_snippet(output)
            )
        });
    let result = match failure {
        Some(error) => Err(error),
        None => docker::files_write_payload(output, &path),
    };
    if let Err(error) = &result {
        audit_action_failure(
            &ssh.data_dir(),
            &command,
            error,
            started.elapsed().as_millis() as u64,
        );
    }
    result
}

/// `docker/files/delete`：非递归只删普通文件/链接，目录报错；递归拒绝
/// 容器根与 `/proc`、`/sys`、`/dev` 挂载点；本机删除要求 `confirm: true`。
pub fn files_delete(ssh: &SshRuntime, runtime: &Runtime, params: &Value) -> Result<Value, String> {
    let engine = docker::parse_engine(params)?;
    let target = docker::parse_target(params)?;
    let sudo = docker::parse_sudo(params);
    docker::ensure_sudo_remote(target, sudo)?;
    let container_id = required_string(params, "containerId")?;
    docker::validate_container_id(container_id)?;
    let recursive = docker::parse_recursive(params)?;
    let path = docker::validate_delete_path(required_string(params, "path")?, recursive)?;
    let command = sudo_audit_command(
        &docker::files_delete_command(&engine, container_id, &path),
        sudo,
    );
    if target == docker::DockerTarget::Local {
        if !docker::parse_confirm(params)? {
            return Err("docker/files/delete on the local host requires confirm: true".to_string());
        }
        audit_action_intent(&ssh.data_dir(), &command);
        let started = Instant::now();
        return match runtime.block_on(docker::collect_files_delete_local(
            &engine,
            container_id,
            &path,
            recursive,
        )) {
            Ok(payload) => Ok(payload),
            Err(error) => {
                audit_action_failure(
                    &ssh.data_dir(),
                    &command,
                    &error,
                    started.elapsed().as_millis() as u64,
                );
                Err(error)
            }
        };
    }
    let session_id = required_string(params, "sessionId")?;
    // 只读连接直接拒绝：删除容器内文件是破坏性动作（同 `ensure_writable`）。
    let read_only = runtime.block_on(ssh.session_read_only(session_id))?;
    docker::mutation_access(read_only)?;
    let script = docker::files_delete_script(&engine, container_id, &path, recursive)?;
    audit_action_intent(&ssh.data_dir(), &command);
    let started = Instant::now();
    if sudo {
        match try_sudo_files_delete(
            ssh,
            runtime,
            session_id,
            &script,
            &path,
            docker::FILES_DELETE_TIMEOUT.as_secs(),
        ) {
            SudoMutation::Executed(result) => {
                if let Err(error) = &result {
                    audit_action_failure(
                        &ssh.data_dir(),
                        &command,
                        error,
                        started.elapsed().as_millis() as u64,
                    );
                }
                return result;
            }
            SudoMutation::Unavailable => {}
        }
    }
    let response = match runtime.block_on(ssh.exec(
        session_id,
        None,
        &script,
        false,
        Some(docker::FILES_DELETE_TIMEOUT.as_secs()),
    )) {
        Ok(response) => response,
        Err(error) => {
            audit_action_failure(
                &ssh.data_dir(),
                &command,
                &error,
                started.elapsed().as_millis() as u64,
            );
            return Err(error);
        }
    };
    let output = response
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let failure = response
        .get("exitCode")
        .and_then(Value::as_i64)
        .filter(|code| *code != 0)
        .map(|code| {
            format!(
                "docker/files/delete failed (exit {code}): {}",
                docker::output_snippet(output)
            )
        });
    let result = match failure {
        Some(error) => Err(error),
        None => docker::files_delete_payload(output, &path),
    };
    if let Err(error) = &result {
        audit_action_failure(
            &ssh.data_dir(),
            &command,
            error,
            started.elapsed().as_millis() as u64,
        );
    }
    result
}

/// 显式 sudo 的一次写删尝试。`Unavailable` 只表示提权管线本身没跑起来
/// （Quick Sudo 未配置/只读连接/白名单拒绝），调用方可以安全回退 plain；
/// 一旦命令真正执行，`Executed` 里的结果就是终态——非零退出/解析失败
/// 也绝不能再跑 plain，否则写删会被重复执行。
enum SudoMutation {
    Unavailable,
    Executed(Result<Value, String>),
}

fn try_sudo_files_write(
    ssh: &SshRuntime,
    runtime: &Runtime,
    session_id: &str,
    script: &str,
    path: &str,
    timeout_secs: u64,
) -> SudoMutation {
    let Ok(response) = sudo_exec(ssh, runtime, session_id, script, timeout_secs) else {
        return SudoMutation::Unavailable;
    };
    let output = response
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let failure = response
        .get("exitCode")
        .and_then(Value::as_i64)
        .filter(|code| *code != 0)
        .map(|code| {
            format!(
                "docker/files/write failed (exit {code}): {}",
                docker::output_snippet(output)
            )
        });
    SudoMutation::Executed(match failure {
        Some(error) => Err(error),
        None => docker::files_write_payload(output, path),
    })
}

fn try_sudo_files_delete(
    ssh: &SshRuntime,
    runtime: &Runtime,
    session_id: &str,
    script: &str,
    path: &str,
    timeout_secs: u64,
) -> SudoMutation {
    let Ok(response) = sudo_exec(ssh, runtime, session_id, script, timeout_secs) else {
        return SudoMutation::Unavailable;
    };
    let output = response
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let failure = response
        .get("exitCode")
        .and_then(Value::as_i64)
        .filter(|code| *code != 0)
        .map(|code| {
            format!(
                "docker/files/delete failed (exit {code}): {}",
                docker::output_snippet(output)
            )
        });
    SudoMutation::Executed(match failure {
        Some(error) => Err(error),
        None => docker::files_delete_payload(output, path),
    })
}
