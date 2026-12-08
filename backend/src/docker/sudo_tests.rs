//! 显式 sudo 模式（协议 `sudo: true`）的纯函数/脚本形态单测。
//!
//! 不连真实 sudo 主机：解析、目标拒绝、流式脚本形态与终端授权真值表
//! 都可以离线锁定。

use serde_json::json;

use crate::exec;

use super::*;

#[test]
fn parse_sudo_defaults_to_false_and_accepts_booleans_only() {
    assert!(!parse_sudo(&json!({})));
    assert!(!parse_sudo(&json!({ "sudo": false })));
    assert!(parse_sudo(&json!({ "sudo": true })));
    // Non-boolean values degrade to the default instead of erroring.
    assert!(!parse_sudo(&json!({ "sudo": "true" })));
    assert!(!parse_sudo(&json!({ "sudo": 1 })));
    assert!(!parse_sudo(&json!({ "sudo": null })));
}

#[test]
fn explicit_sudo_is_rejected_for_the_local_target() {
    assert_eq!(
        ensure_sudo_remote(DockerTarget::Local, true).unwrap_err(),
        "Sudo mode is only available for SSH targets"
    );
    assert!(ensure_sudo_remote(DockerTarget::Local, false).is_ok());
    assert!(ensure_sudo_remote(DockerTarget::Ssh, false).is_ok());
    assert!(ensure_sudo_remote(DockerTarget::Ssh, true).is_ok());
}

#[test]
fn logs_stream_script_sudo_uses_noninteractive_sudo_and_quotes_the_id() {
    let engine = EngineConfig::default();
    let id = "d4a7c9f1e2b3a1c0d4e5f6a7b8c9d0e1";
    let body = logs_stream_body(&engine, 5000, false);
    assert!(!body.contains(id));
    assert!(body.contains("-- \"$1\""));

    // The legacy shape stays byte-identical (no sudo anywhere).
    let plain = logs_stream_script(&engine, id, 5000, false).unwrap();
    assert_eq!(
        plain,
        format!("sh -c {} sh '{}'", exec::shell_quote(&body), id)
    );
    assert!(!plain.contains("sudo -n"));

    // Explicit sudo: only `sudo -n`, id still a quoted positional argv.
    let sudo = logs_stream_script_sudo(&engine, id, 5000, false).unwrap();
    assert_eq!(
        sudo,
        format!("sudo -n sh -c {} sh '{}'", exec::shell_quote(&body), id)
    );
    assert!(sudo.starts_with("sudo -n sh -c "), "{sudo}");
    assert!(!sudo.contains("sudo -S"), "{sudo}");
    // Tail is still clamped to the documented band.
    assert!(sudo.contains("--tail 2000"), "{sudo}");
    // The id gate applies to the sudo variant too.
    assert!(logs_stream_script_sudo(&engine, "web-nginx", 200, false).is_err());
    assert_eq!(
        logs_stream_approval_command(&engine, id, 5000, false).unwrap(),
        format!("docker logs --follow --tail 2000 {id}")
    );
    assert_eq!(
        logs_stream_approval_command(&engine, id, 10, true).unwrap(),
        format!("docker logs --follow --tail 10 --timestamps {id}")
    );
    assert!(logs_stream_approval_command(&engine, "web-nginx", 200, false).is_err());
}

#[test]
fn explicit_sudo_terminal_access_matches_the_needs_sudo_truth_table() {
    for needs_sudo in [false, true] {
        for sudo in [false, true] {
            for warm in [false, true] {
                let effective_needs_sudo = needs_sudo || sudo;
                let result = terminal_access(false, effective_needs_sudo, warm);
                match (effective_needs_sudo, warm) {
                    (false, _) => assert_eq!(result.unwrap(), SudoPlan::Plain),
                    (true, true) => assert_eq!(result.unwrap(), SudoPlan::NonInteractive),
                    (true, false) => {
                        let error = result.unwrap_err();
                        assert!(error.contains("does not inject sudo passwords"), "{error}");
                    }
                }
            }
        }
    }
    // Read-only still wins over any sudo hint.
    assert!(terminal_access(true, true, true).is_err());
}

#[test]
fn sudo_mode_prefixes_mutation_audit_text_only_when_enabled() {
    assert_eq!(
        sudo_audit_command("docker restart d4a7c9f1e2b3", true),
        "sudo docker restart d4a7c9f1e2b3"
    );
    assert_eq!(
        sudo_audit_command("docker restart d4a7c9f1e2b3", false),
        "docker restart d4a7c9f1e2b3"
    );
}
