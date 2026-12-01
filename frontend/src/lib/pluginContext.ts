// PR-A4 context.plugin namespace (HOST_PLUGIN_UI_SPEC §4/§7.5/§11): the plugin payload
// Plugin payload goes only into context.plugin; workbenchId/restored/surface/connectionId are host-reserved
// fields are injected by the host into the final context and must never be forged by the plugin. Local-terminal
// `plugin.mode === "local-terminal"` — the legacy top-level `{ localTerminal: true }`
// shape was removed with the host A1 contract (hard switch on both read and write sides in-repo, no dual-read compat). Pure functions.
import { normalizeConnectionText } from "./connectionInfo";

/**
 * Reads `context.plugin.mode`; missing/non-object/array payloads or a non-string mode return
 * empty string; callers compare against a concrete mode name (`readPluginMode(ctx) === "local-terminal"`).
 */
export function readPluginMode(context: Record<string, unknown> | undefined | null): string {
  const plugin = context?.plugin;
  if (!plugin || typeof plugin !== "object" || Array.isArray(plugin)) return "";
  const mode = (plugin as Record<string, unknown>).mode;
  return typeof mode === "string" ? mode : "";
}

/** The connection context-menu action supplies a public connection summary.
 * Some host versions leave connectionId out and only provide its id field. */
export function tunnelManagerConnectionId(context: Record<string, unknown> | undefined | null): string {
  if (!context || context.providerId || context.connection) return "";
  const id = normalizeConnectionText(context.id);
  const connectionId = normalizeConnectionText(context.connectionId);
  if (id && connectionId && id !== connectionId) return "";
  if (id) return id;
  const isSummary = typeof context.name === "string" || typeof context.dbType === "string";
  return isSummary ? connectionId : "";
}

export function isTunnelManagerContext(context: Record<string, unknown> | undefined | null): boolean {
  return !!tunnelManagerConnectionId(context);
}

/**
 * Monitor workbench gate on the plugin payload: toolbar entries inject
 * `plugin.mode = "monitor"` (same shape as the local-terminal gate) so routing
 * still lands on MonitorPanel when the host's init message carries no usable
 * contributionId. The connection context-menu entry relies on the
 * contribution-id gate instead (host-minted context, no plugin payload).
 */
export function isMonitorContext(context: Record<string, unknown> | undefined | null): boolean {
  return readPluginMode(context) === "monitor";
}

/**
 * Host-authoritative workbenchId: injected by Host API 1.1+; legacy hosts (1.0, which do not inject the
 * field) fall back to the caller's locally generated id, keeping sessions scoped per workbench instance.
 */
export function resolveWorkbenchId(context: Record<string, unknown> | undefined | null, fallback: string): string {
  return normalizeConnectionText(context?.workbenchId) || fallback;
}

/**
 * Reads `context.plugin.shell` — when the bottom dock "+" creates a local terminal it starts the
 * selected type (e.g. zsh/fish); when absent or default it falls back to the caller's shell preference.
 */
export function readPluginShell(context: Record<string, unknown> | undefined | null): string {
  const plugin = context?.plugin;
  if (!plugin || typeof plugin !== "object" || Array.isArray(plugin)) return "";
  const shell = (plugin as Record<string, unknown>).shell;
  return typeof shell === "string" ? shell.trim() : "";
}

/**
 * Monitor 面板（多服务器监控，DESIGN_MONITOR_PANEL）的 workbench contribution id，
 * 与 Lane C 在 manifest contributions 注册的 id 保持一致；宿主 dbx-plugin-init
 * 事件携带该 id 时 main.ts 优先路由到 MonitorPanel（早于 tunnels 弹层）。
 */
export const MONITOR_CONTRIBUTION_ID = "io.dbx.ssh.monitor";

export function isMonitorContribution(contributionId: string | undefined | null): boolean {
  return contributionId === MONITOR_CONTRIBUTION_ID;
}

function trimText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** #327 分屏组目标：监控面板「分屏打开」经 `context.plugin.splitConnections` 传入的
 * 额外连接（不含主连接，主连接即 context.connectionId）。畸形条目静默丢弃；上限
 * 裁剪交给 useSplitPanes（它掌握当前窗格配额）。 */
export function readSplitConnections(
  context: Record<string, unknown> | undefined | null,
): Array<{ id: string; name?: string; connected?: boolean }> {
  const plugin = context?.plugin;
  if (!plugin || typeof plugin !== "object" || Array.isArray(plugin)) return [];
  const raw = (plugin as Record<string, unknown>).splitConnections;
  if (!Array.isArray(raw)) return [];
  const out: Array<{ id: string; name?: string; connected?: boolean }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const id = trimText(row.id);
    if (!id) continue;
    const name = trimText(row.name);
    out.push({
      id,
      ...(name ? { name } : {}),
      ...(typeof row.connected === "boolean" ? { connected: row.connected } : {}),
    });
  }
  return out;
}

/** 复制会话/新建 tab 时摘掉一次性的分屏组载荷，避免新 tab 再开一遍整组连接。 */
export function stripSplitConnections(context: Record<string, unknown>): Record<string, unknown> {
  const plugin = context.plugin;
  if (!plugin || typeof plugin !== "object" || Array.isArray(plugin) || !("splitConnections" in plugin)) return context;
  const { splitConnections: _drop, ...rest } = plugin as Record<string, unknown>;
  return { ...context, plugin: rest };
}
