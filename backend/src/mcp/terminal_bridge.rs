//! Terminal-UI MCP bridge helpers: routes visible-terminal MCP calls
//! (`ssh_terminal_input`, `ssh_exec` / `ssh_exec_sudo` with `runInTerminal` or
//! connection `agentTerminalMode != Off`) from headless MCP sidecars (`--mcp`
//! stdio and `dbx-mcp` `LocalBackend`) into the running `DBX.app` workbench
//! sidecar over `app_bridge`, while preventing bridge-hop loops.

use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

use super::{
    app_bridge, arg_bool, arg_u64, connection_list_result, endpoint_selector,
    is_connection_bound_tool, resolve_connection_in_bridge_list, McpState, StoredConnection,
    NO_TERMINAL_SESSION_MESSAGE,
};

/// Internal marker stamped on arguments forwarded over `/call-plugin-tool` so
/// the receiving `DBX.app` sidecar strips it on entry and never re-forwards
/// back into `app_bridge` even before any workbench session is opened.
pub(super) const BRIDGE_HOP_KEY: &str = "_dbxBridgeHop";

/// Clones `arguments` with resolved `connectionId` and `_dbxBridgeHop: true`.
pub(super) fn stamp_bridge_hop(arguments: &Value, connection_id: &str) -> Value {
    let mut stamped = arguments.clone();
    if let Some(map) = stamped.as_object_mut() {
        map.insert("connectionId".to_string(), json!(connection_id));
        map.insert(BRIDGE_HOP_KEY.to_string(), json!(true));
    }
    stamped
}

/// Removes `_dbxBridgeHop` from `arguments` and returns whether it was `true`.
pub(super) fn strip_bridge_hop_flag(arguments: &mut Value) -> bool {
    arguments
        .as_object_mut()
        .and_then(|map| map.remove(BRIDGE_HOP_KEY))
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
}

/// True when the bridge reached the running app and the app answered
/// `/call-plugin-tool` with a non-200 status: a real tool-level refusal or
/// failure (read-only gate, sudo whitelist, missing session, dial timeout).
/// A 404 means the route itself is missing (older app) and transport
/// failures (reset, connect, timeout) mean the app never answered — those
/// stay in the "bridge unavailable" bucket and keep the self-heal fallthrough.
pub(super) fn app_answered_with_refusal(error: &str) -> bool {
    error.starts_with("DBX app bridge returned HTTP ")
        && !error.starts_with("DBX app bridge returned HTTP 404")
}

/// `ssh_terminal_input` has no inline-credential fallback: when the DBX app
/// bridge answered `/call-plugin-tool` with a real tool-level HTTP error
/// (anything other than 404 route-missing), surface that refusal (read-only,
/// sudo whitelist, or missing session) instead of swallowing it.
pub(super) fn should_surface_bridge_error(tool_name: &str, error: &str) -> bool {
    tool_name == "ssh_terminal_input" && app_answered_with_refusal(error)
}

impl McpState {
    pub(super) fn bridge_app_data_dir(&self) -> Option<&Path> {
        self.bridge_app_data_dir.as_deref()
    }

    /// L1 stdio bridge fallback decision: `Ok(Some((connection_id, arguments)))`
    /// when the call must be forwarded through the DBX app bridge, `Ok(None)`
    /// when the local path owns the call, `Err` for an actionable ambiguity.
    pub(super) async fn bridge_forward_plan(
        &self,
        name: &str,
        arguments: &Value,
    ) -> Result<Option<(String, Value)>, String> {
        if !self.bridge_fallback || !is_connection_bound_tool(name) {
            return Ok(None);
        }
        if arg_bool(arguments, "runInTerminal").unwrap_or(None) == Some(true) {
            return Ok(None);
        }
        if let Some(id) = arguments
            .get("connectionId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            let registered = self.dbx_connections.read().await.contains_key(id);
            return Ok((!registered).then(|| (id.to_string(), arguments.clone())));
        }
        if arguments.get("connectionName").is_none() && endpoint_selector(arguments).is_none() {
            return Ok(None);
        }
        match self.registered_connection_by_ref(arguments).await {
            Ok(Some(_)) | Err(_) => Ok(None),
            Ok(None) => {
                match app_bridge::list_plugin_connections_in(self.bridge_app_data_dir()).await {
                    // The bridge list is authoritative: a miss or ambiguity
                    // with no local path left is answered with the resolution
                    // guidance (closest names, candidate list) instead of the
                    // generic "not registered" rewrite. Inline credentials
                    // still fall through to the local dial.
                    Ok(entries) => match resolve_connection_in_bridge_list(&entries, arguments) {
                        Ok(id) => {
                            let mut forwarded = arguments.clone();
                            if let Some(map) = forwarded.as_object_mut() {
                                map.insert("connectionId".to_string(), json!(id.clone()));
                            }
                            Ok(Some((id, forwarded)))
                        }
                        Err(error) => {
                            if self.bridge_failure_leaves_no_local_path(arguments).await {
                                Err(error)
                            } else {
                                Ok(None)
                            }
                        }
                    },
                    // No authoritative answer (app down, route missing): keep
                    // the legacy fallthrough so local validation and inline
                    // dials still run.
                    Err(_) => Ok(None),
                }
            }
        }
    }

    /// stdio connection resolution: reads the bridge list (no app wake-up —
    /// a down bridge simply fails the resolution and the call degrades) and
    /// applies the same exact-name / unique-endpoint rules as the lifecycle
    /// registry.
    pub(super) async fn resolve_connection_via_bridge(
        &self,
        arguments: &Value,
    ) -> Result<String, String> {
        let entries = app_bridge::list_plugin_connections_in(self.bridge_app_data_dir()).await?;
        resolve_connection_in_bridge_list(&entries, arguments)
    }

    /// `ssh_list_connections`: saved-connection discovery for stdio agents.
    pub(super) async fn ssh_list_connections_tool(&self) -> Result<Value, String> {
        let registry: Vec<StoredConnection> = self
            .dbx_connections
            .read()
            .await
            .values()
            .cloned()
            .collect();
        let bridge = app_bridge::list_plugin_connections_in(self.bridge_app_data_dir()).await;
        let scope = self.effective_scope();
        Ok(connection_list_result(bridge, &registry, &scope))
    }

    /// True when this `McpState` runs in a headless MCP process (`--mcp` stdio
    /// or `dbx-mcp` CLI) rather than inside `DBX.app` itself, and is allowed
    /// to relay terminal-bound calls over `app_bridge`.
    pub(super) fn can_forward_terminal_to_app(&self, from_app_bridge: bool) -> bool {
        self.bridge_fallback && !from_app_bridge && !self.runtime.is_workbench_hosted()
    }

    /// Forwards one connection-bound tool call through the DBX app bridge (L1).
    /// `ssh_terminal_input` requires an already-open live terminal in `DBX.app`,
    /// so it probes `bridge_port_alive_in` without launching a cold app or
    /// stalling on the 30s wake budget; other tools keep `ensure_app_bridge_in`.
    pub(super) async fn forward_tool_via_bridge(
        &self,
        name: &str,
        connection_id: &str,
        arguments: &Value,
    ) -> Result<Value, String> {
        let app_data_dir = self.bridge_app_data_dir();
        if name == "ssh_terminal_input" {
            if app_bridge::bridge_port_alive_in(app_data_dir)
                .await
                .is_none()
            {
                return Err(NO_TERMINAL_SESSION_MESSAGE.to_string());
            }
        } else {
            app_bridge::ensure_app_bridge_in(app_data_dir, app_bridge::DEFAULT_ENSURE_WAIT).await?;
        }
        let timeout_secs = arg_u64(arguments, "timeoutSecs")
            .ok()
            .flatten()
            .map(|secs| secs.clamp(5, 300))
            .unwrap_or(300);
        let payload = stamp_bridge_hop(arguments, connection_id);
        app_bridge::call_plugin_tool_in(
            app_data_dir,
            connection_id,
            name,
            payload,
            Duration::from_secs(timeout_secs),
        )
        .await
    }

    /// Relays a terminal-routed `ssh_exec` / `ssh_exec_sudo` call to `DBX.app`'s
    /// local TCP bridge, which opens/focuses the connection's workbench tab and
    /// runs the command on the app's own sidecar (echoing into the terminal UI).
    pub(super) async fn ssh_exec_app_bridge(
        &self,
        name: &str,
        connection_id: &str,
        arguments: &Value,
        timeout_secs: Option<Duration>,
        wake_app: bool,
    ) -> Result<Value, String> {
        let app_data_dir = self.bridge_app_data_dir();
        if wake_app {
            app_bridge::ensure_app_bridge_in(app_data_dir, app_bridge::DEFAULT_ENSURE_WAIT).await?;
        } else if app_bridge::bridge_port_alive_in(app_data_dir)
            .await
            .is_none()
        {
            return Err(NO_TERMINAL_SESSION_MESSAGE.to_string());
        }
        let timeout = timeout_secs.unwrap_or(Duration::from_secs(300));
        let payload = stamp_bridge_hop(arguments, connection_id);
        app_bridge::call_plugin_tool_in(app_data_dir, connection_id, name, payload, timeout)
            .await
            .map_err(|error| format!("{error}. Open the connection in DBX and retry"))
    }

    /// Headless embedded-MCP (`dbx-mcp` `LocalBackend`) relay for terminal-routed
    /// `ssh_exec` / `ssh_exec_sudo`: `dbx-mcp` carries an emitter and lifecycle
    /// credentials, but owns no workbench UI (`sessions` is always empty). When
    /// this process is not workbench-hosted and holds no local terminal session,
    /// relay the call into `DBX.app` instead of timing out 20s locally.
    pub(super) async fn forward_headless_terminal_exec_if_needed(
        &self,
        name: &str,
        connection_id: &str,
        arguments: &Value,
        explicit: bool,
        timeout_secs: Option<Duration>,
        from_app_bridge: bool,
    ) -> Option<Result<Value, String>> {
        if !self.can_forward_terminal_to_app(from_app_bridge) {
            return None;
        }
        if self
            .runtime
            .session_id_for_connection(connection_id)
            .await
            .is_ok()
        {
            return None;
        }
        Some(
            self.ssh_exec_app_bridge(name, connection_id, arguments, timeout_secs, explicit)
                .await,
        )
    }

    /// Headless embedded-MCP (`dbx-mcp`) relay for `ssh_terminal_input`: when
    /// this sidecar holds no local PTY for `connection_id` and `DBX.app`'s
    /// bridge is live, forward the raw input to `DBX.app` so it lands in the
    /// user's open terminal tab.
    pub(super) async fn forward_headless_terminal_input_if_needed(
        &self,
        connection_id: &str,
        arguments: &Value,
        from_app_bridge: bool,
    ) -> Option<Result<Value, String>> {
        if !self.can_forward_terminal_to_app(from_app_bridge) {
            return None;
        }
        app_bridge::bridge_port_alive_in(self.bridge_app_data_dir()).await?;
        match self
            .forward_tool_via_bridge("ssh_terminal_input", connection_id, arguments)
            .await
        {
            Ok(envelope) => Some(Ok(envelope)),
            Err(error) if should_surface_bridge_error("ssh_terminal_input", &error) => {
                Some(Err(error))
            }
            Err(_) => None,
        }
    }

    /// Resolves `connectionName` / unique `host+username` through `DBX.app`'s
    /// saved-connection list when `--mcp` stdio `runInTerminal: true` was
    /// called without an explicit `connectionId`. Inline-only unresolvable
    /// endpoints still return `None` and hit the standard saved-connection
    /// guidance refusal without waking the app.
    pub(super) async fn resolve_stdio_terminal_connection(
        &self,
        arguments: &Value,
    ) -> Option<String> {
        if !self.bridge_fallback {
            return None;
        }
        if arguments.get("connectionName").is_none() && endpoint_selector(arguments).is_none() {
            return None;
        }
        self.resolve_connection_via_bridge(arguments).await.ok()
    }
}
