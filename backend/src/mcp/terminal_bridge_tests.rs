//! Unit & in-process integration tests for terminal-UI MCP bridge routing
//! (`--mcp` stdio and `dbx-mcp` `LocalBackend` → `DBX.app` `/call-plugin-tool`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use dbx_plugin_sdk::{PluginEmitter, PluginTransport};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::terminal_bridge::{
    app_answered_with_refusal, stamp_bridge_hop, strip_bridge_hop_flag, BRIDGE_HOP_KEY,
};
use super::*;
use crate::agent_terminal::{self, AgentTerminalMode};

fn test_emitter() -> PluginEmitter {
    let output: Arc<Mutex<Box<dyn std::io::Write + Send>>> =
        Arc::new(Mutex::new(Box::new(Vec::<u8>::new())));
    PluginEmitter::for_tests(output, PluginTransport::JsonLines)
}

/// Minimal async HTTP/1.1 stub for `DBX.app`'s local TCP bridge, bound to
/// `127.0.0.1:0` and published into an isolated `TempDir/mcp-bridge-port` so
/// parallel tests never touch process env vars or any real `DBX.app` instance.
async fn spawn_stub_app_bridge(
    tool_status: u16,
    tool_response: Value,
) -> (
    tempfile::TempDir,
    Arc<Mutex<Vec<Value>>>,
    tokio::task::JoinHandle<()>,
) {
    let app_dir = tempfile::tempdir().expect("tempdir for stub app bridge");
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind ephemeral bridge port");
    let port = listener.local_addr().expect("local addr").port();
    std::fs::write(app_dir.path().join("mcp-bridge-port"), format!("{port}\n"))
        .expect("write mcp-bridge-port");

    let recorded: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let recorded_clone = Arc::clone(&recorded);
    let task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let recorded_inner = Arc::clone(&recorded_clone);
            let reply_doc = tool_response.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 65_536];
                let mut read_total = 0usize;
                loop {
                    let n = match stream.read(&mut buf[read_total..]).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    read_total += n;
                    let text = String::from_utf8_lossy(&buf[..read_total]);
                    if let Some((head, body)) = text.split_once("\r\n\r\n") {
                        let content_len = head
                            .lines()
                            .find_map(|line| {
                                let (k, v) = line.split_once(':')?;
                                k.eq_ignore_ascii_case("content-length")
                                    .then(|| v.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                            .unwrap_or(0);
                        if body.len() >= content_len {
                            break;
                        }
                    }
                }
                let raw = String::from_utf8_lossy(&buf[..read_total]);
                let Some((head, body)) = raw.split_once("\r\n\r\n") else {
                    return;
                };
                let path = head
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("");
                let (status, payload) = match path {
                    "/list-plugin-connections" => (
                        200u16,
                        serde_json::to_string(&json!({
                            "connections": [{
                                "id": "conn-stub-1",
                                "name": "prod-web-01",
                                "host": "web.example.test",
                                "port": 22,
                                "username": "deploy",
                                "authentication": "password",
                                "readOnly": false,
                            }]
                        }))
                        .unwrap(),
                    ),
                    "/call-plugin-tool" => {
                        if let Ok(parsed) = serde_json::from_str::<Value>(body.trim()) {
                            recorded_inner.lock().unwrap().push(parsed);
                        }
                        let text = if let Some(s) = reply_doc.as_str() {
                            s.to_string()
                        } else {
                            serde_json::to_string(&reply_doc).unwrap()
                        };
                        (tool_status, text)
                    }
                    _ => (404u16, "not found".to_string()),
                };
                let reason = if status == 200 { "OK" } else { "Error" };
                let http = format!(
                    "HTTP/1.1 {status} {reason}\r\n\
                     Content-Type: application/json\r\n\
                     Content-Length: {}\r\n\
                     Connection: close\r\n\r\n\
                     {payload}",
                    payload.len()
                );
                let _ = stream.write_all(http.as_bytes()).await;
            });
        }
    });
    (app_dir, recorded, task)
}

fn lifecycle_payload(id: &str) -> Value {
    json!({
        "connection": {
            "id": id,
            "name": "prod-web-01",
            "host": "web.example.test",
            "port": 22,
            "username": "deploy",
            "password": "unit-test-placeholder",
        },
        "runtime": { "host": "web.example.test", "port": 22 },
        "operationId": "op-terminal-bridge",
    })
}

/// Only a real HTTP answer from the app counts as a tool-level failure;
/// transport failures and a missing route keep the "bridge unavailable"
/// semantics (and therefore the self-heal fallthrough).
#[test]
fn app_answered_with_refusal_only_matches_real_http_answers() {
    assert!(app_answered_with_refusal(
        "DBX app bridge returned HTTP 502: {\"error\":\"SSH connection timed out after 15 seconds\"}"
    ));
    assert!(app_answered_with_refusal(
        "DBX app bridge returned HTTP 500: refusal"
    ));
    assert!(!app_answered_with_refusal(
        "DBX app bridge returned HTTP 404: not found"
    ));
    assert!(!app_answered_with_refusal(
        "DBX app bridge read failed: Connection reset by peer (os error 54)"
    ));
    assert!(!app_answered_with_refusal(
        "DBX app bridge port not found: the DBX app has not published mcp-bridge-port"
    ));
}

#[tokio::test]
async fn stdio_ssh_terminal_input_forwards_via_app_bridge_and_resolves_connection_name() {
    let envelope = json!({
        "content": [{ "type": "text", "text": "{\"sent\":true,\"sessionId\":\"sess-ui-1\"}" }],
        "isError": false,
    });
    let (app_dir, recorded, server_task) = spawn_stub_app_bridge(200, envelope).await;

    let data_dir = tempfile::tempdir().unwrap();
    let mut state = McpState::new(data_dir.path().to_path_buf());
    state.bridge_app_data_dir = Some(app_dir.path().to_path_buf());

    // 1. Direct connectionId in stdio mode forwards to /call-plugin-tool.
    let res = state
        .call_tool(
            "ssh_terminal_input",
            &json!({
                "connectionId": "conn-stub-1",
                "input": "echo hello-ui",
                "appendNewline": true,
            }),
            None,
        )
        .await
        .expect("stdio ssh_terminal_input should forward via app bridge");
    assert_eq!(res["isError"], false);
    let inner: Value = serde_json::from_str(res["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(inner["sent"], true);
    assert_eq!(inner["sessionId"], "sess-ui-1");

    // 2. connectionName in stdio mode resolves through /list-plugin-connections first.
    let res_by_name = state
        .call_tool(
            "ssh_terminal_input",
            &json!({
                "connectionName": "prod-web-01",
                "input": "y\r",
            }),
            None,
        )
        .await
        .expect("connectionName ssh_terminal_input should resolve and forward");
    assert_eq!(res_by_name["isError"], false);

    let calls = recorded.lock().unwrap().clone();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["tool"], "ssh_terminal_input");
    assert_eq!(calls[0]["connection_id"], "conn-stub-1");
    assert_eq!(calls[0]["arguments"]["input"], "echo hello-ui");
    assert_eq!(calls[0]["arguments"][BRIDGE_HOP_KEY], true);
    assert_eq!(calls[1]["connection_id"], "conn-stub-1");
    assert_eq!(calls[1]["arguments"]["connectionId"], "conn-stub-1");

    server_task.abort();
}

#[tokio::test]
async fn stdio_ssh_terminal_input_surfaces_app_side_refusal_instead_of_swallowing() {
    let (app_dir, _recorded, server_task) = spawn_stub_app_bridge(
        500,
        json!("Tool ssh_terminal_input runs shell input and is refused on read-only connections"),
    )
    .await;

    let data_dir = tempfile::tempdir().unwrap();
    let mut state = McpState::new(data_dir.path().to_path_buf());
    state.bridge_app_data_dir = Some(app_dir.path().to_path_buf());

    let error = state
        .call_tool(
            "ssh_terminal_input",
            &json!({ "connectionId": "conn-stub-1", "input": "ls\r" }),
            None,
        )
        .await
        .expect_err("HTTP 500 refusal from DBX.app must surface");
    assert!(error.contains("read-only"), "unexpected error: {error}");

    server_task.abort();
}

/// A forwarded call whose app-side execution fails has no local path left
/// (name-only selector, empty lifecycle registry). The app's real error must
/// surface instead of being rewritten into a "connection not registered"
/// lookup miss that reads like a naming problem.
#[tokio::test]
async fn stdio_bridge_failure_surfaces_app_error_instead_of_a_lookup_miss() {
    let (app_dir, recorded, server_task) = spawn_stub_app_bridge(
        502,
        json!({ "error": "SSH connection timed out after 15 seconds" }),
    )
    .await;

    let data_dir = tempfile::tempdir().unwrap();
    let mut state = McpState::new(data_dir.path().to_path_buf());
    state.bridge_app_data_dir = Some(app_dir.path().to_path_buf());

    for selector in [
        json!({ "connectionName": "prod-web-01", "path": "/" }),
        json!({ "connectionId": "conn-stub-1", "path": "/" }),
    ] {
        let error = state
            .call_tool("sftp_stat", &selector, None)
            .await
            .expect_err("an app-side 502 must surface, not be rewritten");
        assert!(
            error.contains("SSH connection timed out after 15 seconds"),
            "the app-side error must survive: {error}"
        );
        assert!(
            error.contains("app-side failure"),
            "the error must say where it came from: {error}"
        );
        assert!(
            !error.contains("No connection named") && !error.contains("is not registered"),
            "a forwarded-and-failed call must not be re-labelled as a lookup miss: {error}"
        );
    }
    assert_eq!(
        recorded.lock().unwrap().len(),
        2,
        "both selectors must reach the app bridge before failing"
    );

    server_task.abort();
}

/// The honesty fix must not break the local inline-credential path: a
/// complete endpoint still leaves the call servable locally, so a bridge
/// failure keeps the existing fallthrough instead of surfacing early.
#[tokio::test]
async fn bridge_failure_keeps_local_path_for_complete_inline_credentials() {
    let data_dir = tempfile::tempdir().unwrap();
    let state = McpState::new(data_dir.path().to_path_buf());

    assert!(
        state
            .bridge_failure_leaves_no_local_path(&json!({ "connectionName": "prod-web-01" }))
            .await,
        "a name-only call has no local path"
    );
    assert!(
        state
            .bridge_failure_leaves_no_local_path(&json!({ "connectionId": "conn-stub-1" }))
            .await,
        "an unknown id has no local path"
    );
    assert!(
        !state
            .bridge_failure_leaves_no_local_path(&json!({
                "host": "192.0.2.10",
                "username": "ops",
                "password": "unit-test-placeholder",
            }))
            .await,
        "a complete inline endpoint must keep the local fallback"
    );
    assert!(
        !state
            .bridge_failure_leaves_no_local_path(&json!({
                "host": "192.0.2.10",
                "username": "ops",
            }))
            .await,
        "an endpoint-only selector keeps inline-dial semantics (validation first)"
    );
}

/// A name the bridge list does not contain is answered with the closest
/// saved names (or the ambiguity list) instead of the generic "not
/// registered + bridge unavailable" message that reads like a connection
/// registry problem.
#[tokio::test]
async fn stdio_bridge_resolution_miss_surfaces_name_guidance() {
    let (app_dir, _recorded, server_task) =
        spawn_stub_app_bridge(200, json!({ "content": [], "isError": false })).await;

    let data_dir = tempfile::tempdir().unwrap();
    let mut state = McpState::new(data_dir.path().to_path_buf());
    state.bridge_app_data_dir = Some(app_dir.path().to_path_buf());

    let error = state
        .call_tool(
            "sftp_stat",
            &json!({ "connectionName": "prod-web-02", "path": "/" }),
            None,
        )
        .await
        .expect_err("an unresolvable name must surface the resolution guidance");
    assert!(
        error.contains("Closest saved names") && error.contains("prod-web-01"),
        "near miss must suggest the saved name: {error}"
    );
    assert!(
        !error.contains("is registered with this plugin session"),
        "a name miss must not be re-labelled as a registration problem: {error}"
    );

    server_task.abort();
}

#[tokio::test]
async fn stdio_run_in_terminal_resolves_saved_connection_name_and_refuses_unknown_inline() {
    let envelope = json!({
        "content": [{ "type": "text", "text": "{\"output\":\"ok\\n\",\"mode\":\"terminal\"}" }],
        "isError": false,
    });
    let (app_dir, recorded, server_task) = spawn_stub_app_bridge(200, envelope).await;

    let data_dir = tempfile::tempdir().unwrap();
    let mut state = McpState::new(data_dir.path().to_path_buf());
    state.bridge_app_data_dir = Some(app_dir.path().to_path_buf());

    // Saved connectionName + runInTerminal: true resolves to conn-stub-1 and forwards.
    let ok = state
        .call_tool(
            "ssh_exec",
            &json!({
                "connectionName": "prod-web-01",
                "command": "uname -a",
                "runInTerminal": true,
            }),
            None,
        )
        .await
        .expect("saved connectionName with runInTerminal should forward");
    let inner: Value = serde_json::from_str(ok["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(inner["mode"], "terminal");
    {
        let calls = recorded.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["connection_id"], "conn-stub-1");
        assert_eq!(calls[0]["arguments"]["runInTerminal"], true);
    }

    // Unsaved inline endpoint + runInTerminal: true still fails fast with guidance.
    let err = state
        .call_tool(
            "ssh_exec",
            &json!({
                "host": "203.0.113.99",
                "username": "nobody",
                "command": "true",
                "runInTerminal": true,
            }),
            None,
        )
        .await
        .expect_err("unsaved inline endpoint must be refused for runInTerminal");
    assert!(
        err.contains("runInTerminal needs a saved DBX connection"),
        "unexpected error: {err}"
    );

    server_task.abort();
}

#[tokio::test]
async fn headless_dbx_mcp_forwards_terminal_tools_and_reloads_agent_modes_from_disk() {
    let envelope = json!({
        "content": [{
            "type": "text",
            "text": "{\"output\":\"echoed-in-ui\\n\",\"exitCode\":null,\"mode\":\"terminal\",\"incomplete\":false,\"interrupted\":false}"
        }],
        "isError": false,
    });
    let (app_dir, recorded, server_task) = spawn_stub_app_bridge(200, envelope).await;

    // Shared plugin data_dir between DBX.app sidecar and headless dbx-mcp sidecar.
    let shared_plugin_dir = tempfile::tempdir().unwrap();
    let headless_runtime = Arc::new(SshRuntime::new(shared_plugin_dir.path().to_path_buf()));
    assert!(!headless_runtime.is_workbench_hosted());

    let mut headless_mcp = McpState::shared(Arc::clone(&headless_runtime));
    headless_mcp.bridge_app_data_dir = Some(app_dir.path().to_path_buf());

    // 1. Explicit runInTerminal: true via call_dbx (emitter: Some) relays to DBX.app!
    let explicit_res = headless_mcp
        .call_dbx(
            &json!({
                "tool": "ssh_exec",
                "arguments": { "command": "pwd", "runInTerminal": true },
                "lifecycle": lifecycle_payload("conn-stub-1"),
            }),
            test_emitter(),
        )
        .await
        .expect("dbx-mcp explicit runInTerminal must relay to DBX.app");
    let explicit_inner: Value =
        serde_json::from_str(explicit_res["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(explicit_inner["mode"], "terminal");

    // 2. User toggles Bot mode ("autonomous") in DBX.app AFTER dbx-mcp started:
    //    persisted to <shared_plugin_dir>/agent-modes.json.
    let mut modes = HashMap::new();
    modes.insert("conn-stub-1".to_string(), AgentTerminalMode::Auto);
    agent_terminal::save_modes(shared_plugin_dir.path(), &modes).unwrap();
    assert_eq!(
        headless_runtime.agent_terminal_mode("conn-stub-1"),
        AgentTerminalMode::Auto,
        "headless runtime must reload agent-modes.json written by DBX.app"
    );

    // Plain ssh_exec (no runInTerminal arg) now routes through DBX.app's visible terminal!
    let auto_res = headless_mcp
        .call_dbx(
            &json!({
                "tool": "ssh_exec",
                "arguments": { "command": "whoami" },
                "lifecycle": lifecycle_payload("conn-stub-1"),
            }),
            test_emitter(),
        )
        .await
        .expect("dbx-mcp plain ssh_exec under AgentTerminalMode::Auto must relay to DBX.app");
    let auto_inner: Value =
        serde_json::from_str(auto_res["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(auto_inner["mode"], "terminal");

    // 3. ssh_terminal_input via call_dbx (emitter: Some) also relays to DBX.app!
    let input_res = headless_mcp
        .call_dbx(
            &json!({
                "tool": "ssh_terminal_input",
                "arguments": { "input": "ls -la", "appendNewline": true },
                "lifecycle": lifecycle_payload("conn-stub-1"),
            }),
            test_emitter(),
        )
        .await
        .expect("dbx-mcp ssh_terminal_input must relay to DBX.app");
    assert_eq!(input_res["isError"], false);

    let calls = recorded.lock().unwrap().clone();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0]["tool"], "ssh_exec");
    assert_eq!(calls[0]["arguments"]["command"], "pwd");
    assert_eq!(calls[1]["tool"], "ssh_exec");
    assert_eq!(calls[1]["arguments"]["command"], "whoami");
    assert_eq!(calls[2]["tool"], "ssh_terminal_input");
    assert_eq!(calls[2]["arguments"]["input"], "ls -la");
    for call in &calls {
        assert_eq!(call["arguments"][BRIDGE_HOP_KEY], true);
    }

    server_task.abort();
}

#[tokio::test]
async fn bridge_hop_flag_and_workbench_hosted_prevent_forwarding_loops() {
    let envelope = json!({
        "content": [{ "type": "text", "text": "{\"sent\":true}" }],
        "isError": false,
    });
    let (app_dir, recorded, server_task) = spawn_stub_app_bridge(200, envelope).await;

    let mut args = stamp_bridge_hop(&json!({ "input": "uptime\r" }), "conn-stub-1");
    assert_eq!(args[BRIDGE_HOP_KEY], true);
    assert!(strip_bridge_hop_flag(&mut args));
    assert!(args.get(BRIDGE_HOP_KEY).is_none());

    // Case A: receiving a bridge-forwarded call (`_dbxBridgeHop: true`) on a runtime
    // with no open session must NOT re-forward back to app_bridge!
    let data_dir_a = tempfile::tempdir().unwrap();
    let mut state_a = McpState::shared(Arc::new(SshRuntime::new(data_dir_a.path().to_path_buf())));
    state_a.bridge_app_data_dir = Some(app_dir.path().to_path_buf());
    let err_a = state_a
        .call_dbx(
            &json!({
                "tool": "ssh_terminal_input",
                "arguments": { "input": "uptime\r", "_dbxBridgeHop": true },
                "lifecycle": lifecycle_payload("conn-stub-1"),
            }),
            test_emitter(),
        )
        .await
        .expect_err("bridge-hopped call with no local session must fail locally, never loop");
    assert!(
        err_a.contains(NO_TERMINAL_SESSION_MESSAGE),
        "unexpected error: {err_a}"
    );
    assert!(
        recorded.lock().unwrap().is_empty(),
        "bridge-hopped call must never hit /call-plugin-tool again"
    );

    // Case B: workbench-hosted runtime (`agent_mode_get` or `store_connection` called)
    // owns the UI and must NEVER forward back into app_bridge either.
    let data_dir_b = tempfile::tempdir().unwrap();
    let app_runtime = Arc::new(SshRuntime::new(data_dir_b.path().to_path_buf()));
    let _ = app_runtime.agent_mode_get("conn-stub-1").await.unwrap();
    assert!(app_runtime.is_workbench_hosted());

    let mut state_b = McpState::shared(app_runtime);
    state_b.bridge_app_data_dir = Some(app_dir.path().to_path_buf());
    let err_b = state_b
        .call_dbx(
            &json!({
                "tool": "ssh_terminal_input",
                "arguments": { "input": "uptime\r" },
                "lifecycle": lifecycle_payload("conn-stub-1"),
            }),
            test_emitter(),
        )
        .await
        .expect_err("workbench-hosted sidecar with closed tab must fail locally, never loop");
    assert!(
        err_b.contains(NO_TERMINAL_SESSION_MESSAGE),
        "unexpected error: {err_b}"
    );
    assert!(
        recorded.lock().unwrap().is_empty(),
        "workbench-hosted sidecar must never hit /call-plugin-tool"
    );

    server_task.abort();
}
