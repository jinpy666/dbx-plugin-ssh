import { describe, expect, it } from "vitest";
import { isMonitorContext, isMonitorContribution, isTunnelManagerContext, MONITOR_CONTRIBUTION_ID, readPluginMode, readPluginShell, readSplitConnections, resolveWorkbenchId, stripSplitConnections, tunnelManagerConnectionId } from "./pluginContext";

// Read helpers for the PR-A4 context.plugin namespace. The cases lock two things: type-safe reads of the A4 target shape
// type-safe reads (including the hard-switch rejection of the legacy { localTerminal: true } passthrough shape) and
// workbenchId from legacy hosts (Host API 1.0 does not inject it) falls back for compatibility
// (impl-plan R-legacy-host-compat: the fallback must be kept and covered by a test).
describe("pluginContext (PR-A4 context.plugin namespace)", () => {
  it("recognizes the host's connection context-menu envelope", () => {
    expect(isTunnelManagerContext({ id: "c-1", connectionId: "c-1", dbType: "plugin", name: "server" })).toBe(true);
    expect(tunnelManagerConnectionId({ id: "c-1", dbType: "plugin", name: "server" })).toBe("c-1");
    expect(tunnelManagerConnectionId({ id: "c-1" })).toBe("c-1");
    expect(isTunnelManagerContext({ id: "c-1", dbType: "ssh", name: "server" })).toBe(true);
    expect(isTunnelManagerContext({ connectionId: "c-1", providerId: "io.dbx.ssh.connection", connection: { id: "c-1" } })).toBe(false);
    expect(isTunnelManagerContext({ id: "other", connectionId: "c-1", dbType: "plugin", name: "server" })).toBe(false);
    expect(isTunnelManagerContext({ id: "c-1", connection: { id: "c-1" }, name: "server" })).toBe(false);
  });
  it("readPluginMode reads context.plugin.mode from the A4 shape", () => {
    expect(readPluginMode({ plugin: { mode: "local-terminal" } })).toBe("local-terminal");
    // Reserved extension slot (later mode names such as the P2 panel surface pass through verbatim for the caller to compare).
    expect(readPluginMode({ plugin: { mode: "panel" } })).toBe("panel");
    expect(readPluginMode({ plugin: { mode: "local-terminal", extra: 1 } })).toBe("local-terminal");
  });

  it("readPluginMode rejects the legacy top-level shape and malformed payloads (hard switch)", () => {
    // The legacy { localTerminal: true } passthrough shape no longer triggers local-terminal mode.
    expect(readPluginMode({ localTerminal: true })).toBe("");
    expect(readPluginMode({ localTerminal: true, plugin: { mode: "local-terminal" } })).toBe("local-terminal");
    // the payload must be a plain object and mode must be a string.
    expect(readPluginMode({ plugin: null })).toBe("");
    expect(readPluginMode({ plugin: "local-terminal" })).toBe("");
    expect(readPluginMode({ plugin: [{ mode: "local-terminal" }] })).toBe("");
    expect(readPluginMode({ plugin: {} })).toBe("");
    expect(readPluginMode({ plugin: { mode: 42 } })).toBe("");
    expect(readPluginMode({})).toBe("");
    expect(readPluginMode(undefined)).toBe("");
    expect(readPluginMode(null)).toBe("");
  });

  it("readPluginShell reads the dock-selected shell type from the payload", () => {
    expect(readPluginShell({ plugin: { mode: "local-terminal", shell: "/bin/fish" } })).toBe("/bin/fish");
    expect(readPluginShell({ plugin: { mode: "local-terminal" } })).toBe("");
    expect(readPluginShell({ plugin: { mode: "local-terminal", shell: "   " } })).toBe("");
    expect(readPluginShell({ plugin: { shell: 42 } })).toBe("");
    expect(readPluginShell(undefined)).toBe("");
  });

  it("resolveWorkbenchId prefers the host-injected id", () => {
    expect(resolveWorkbenchId({ workbenchId: "host-workbench-1" }, "fallback")).toBe("host-workbench-1");
    expect(resolveWorkbenchId({ workbenchId: "host-workbench-1", restored: true }, "fallback")).toBe("host-workbench-1");
  });

  it("resolveWorkbenchId falls back on legacy hosts that do not inject the id", () => {
    expect(resolveWorkbenchId({}, "fallback")).toBe("fallback");
    expect(resolveWorkbenchId(undefined, "fallback")).toBe("fallback");
    expect(resolveWorkbenchId(null, "fallback")).toBe("fallback");
    // Blank and serialized null-ish values count as missing (same semantics as normalizeConnectionText).
    expect(resolveWorkbenchId({ workbenchId: "   " }, "fallback")).toBe("fallback");
    expect(resolveWorkbenchId({ workbenchId: "null" }, "fallback")).toBe("fallback");
    expect(resolveWorkbenchId({ workbenchId: 42 }, "fallback")).toBe("fallback");
  });

  it("isMonitorContribution matches only the monitor workbench contribution id", () => {
    expect(isMonitorContribution(MONITOR_CONTRIBUTION_ID)).toBe(true);
    expect(isMonitorContribution("io.dbx.ssh.monitor")).toBe(true);
    // Other workbench contributions (tunnels panel / quick tab) must keep the App route.
    expect(isMonitorContribution("io.dbx.ssh.tunnels")).toBe(false);
    expect(isMonitorContribution("io.dbx.ssh.tunnels.quick")).toBe(false);
    // Legacy hosts never fire dbx-plugin-init with an id → undefined/blank stay on the App route.
    expect(isMonitorContribution(undefined)).toBe(false);
    expect(isMonitorContribution(null)).toBe(false);
    expect(isMonitorContribution("")).toBe(false);
  });

  it("isMonitorContext routes the toolbar entry's self-declared plugin.mode", () => {
    // Toolbar openMonitorPanel injects plugin.mode="monitor" (local-terminal gate shape);
    // hosts whose init message lacks a usable contributionId still land on MonitorPanel.
    expect(isMonitorContext({ plugin: { mode: "monitor" } })).toBe(true);
    // Malformed payloads and other modes keep the caller on the tunnel/App routes.
    expect(isMonitorContext({ plugin: { mode: "local-terminal" } })).toBe(false);
    expect(isMonitorContext({ plugin: "monitor" })).toBe(false);
    expect(isMonitorContext({})).toBe(false);
    expect(isMonitorContext(undefined)).toBe(false);
    // The host-minted connection summary (context-menu entry) has no plugin payload —
    // it must NOT self-route to monitor; it relies on the contribution-id gate, and
    // must never trip the tunnels gate here.
    expect(isMonitorContext({ id: "conn-1", dbType: "ssh", name: "Prod" })).toBe(false);
  });

  // #327 分屏组载荷
  it("reads split connections from context.plugin and drops malformed entries", () => {
    expect(readSplitConnections(undefined)).toEqual([]);
    expect(readSplitConnections({ plugin: [] })).toEqual([]);
    expect(readSplitConnections({ plugin: { splitConnections: "x" } })).toEqual([]);
    expect(
      readSplitConnections({
        plugin: {
          splitConnections: [
            { id: " a ", name: "A", connected: false },
            { id: "" },
            null,
            "x",
            { id: "b", connected: "yes" },
          ],
        },
      }),
    ).toEqual([{ id: "a", name: "A", connected: false }, { id: "b" }]);
  });

  it("strips the one-shot split payload but keeps the rest of context.plugin", () => {
    const stripped = stripSplitConnections({ connectionId: "c", plugin: { mode: "x", splitConnections: [{ id: "a" }] } });
    expect(stripped).toEqual({ connectionId: "c", plugin: { mode: "x" } });
    const untouched = { connectionId: "c" };
    expect(stripSplitConnections(untouched)).toBe(untouched);
  });

  it("monitor split-group workbench context is not mistaken for the tunnel manager or monitor panel", () => {
    const context = {
      connectionId: "c",
      providerId: "io.dbx.ssh.connection",
      connectionType: "ssh",
      connection: { id: "c", name: "C" },
      plugin: { splitConnections: [{ id: "a" }] },
    };
    expect(isTunnelManagerContext(context)).toBe(false);
    expect(isMonitorContext(context)).toBe(false);
  });
});
