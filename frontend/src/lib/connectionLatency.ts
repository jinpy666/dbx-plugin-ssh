// 连接延迟（#328）与连接耗时分解（#326）的展示辅助：纯函数，无副作用。
// 延迟数值来自 sidecar `ssh/latency/probe`（SSH 层 keepalive 往返，不开 channel、
// 不碰 PTY）；耗时分解来自 `ssh/sessions/list` 的 `connectTimings`。

export type LatencyState = "ok" | "timeout" | "disconnected" | "noTransport";

export interface LatencyRow {
  connectionId: string;
  sessionId?: string;
  state: LatencyState;
  rttMs: number | null;
}

export type LatencyLevel = "good" | "warn" | "bad" | "none";

/** 断线/探测失败/无 transport 一律展示的占位（#328：显示「—」）。 */
export const LATENCY_PLACEHOLDER = "—";

export function isLatencyState(value: unknown): value is LatencyState {
  return value === "ok" || value === "timeout" || value === "disconnected" || value === "noTransport";
}

/** 归一化 sidecar 返回的一行；形状不对返回 null（旧/异常 sidecar 不致崩溃）。 */
export function normalizeLatencyRow(raw: unknown): LatencyRow | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.connectionId !== "string" || !row.connectionId) return null;
  const state = isLatencyState(row.state) ? row.state : "timeout";
  const rtt = typeof row.rttMs === "number" && Number.isFinite(row.rttMs) && row.rttMs >= 0 ? row.rttMs : null;
  return {
    connectionId: row.connectionId,
    sessionId: typeof row.sessionId === "string" ? row.sessionId : undefined,
    state,
    // 只有 ok 才信任数值，避免「断线却显示上次的 0ms」。
    rttMs: state === "ok" ? rtt : null,
  };
}

/** "12 ms" / "1.2 s" / "—"。 */
export function formatLatencyBadge(row: LatencyRow | undefined | null): string {
  if (!row || row.state !== "ok" || row.rttMs === null) return LATENCY_PLACEHOLDER;
  const ms = row.rttMs;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)} s`;
  return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`;
}

/** 颜色档位：<100ms 良好，<300ms 一般，其余较差；无数据不着色。 */
export function latencyLevel(row: LatencyRow | undefined | null): LatencyLevel {
  if (!row || row.state !== "ok" || row.rttMs === null) return "none";
  if (row.rttMs < 100) return "good";
  if (row.rttMs < 300) return "warn";
  return "bad";
}

/** 徽标 tooltip 对应的 i18n key。 */
export function latencyTitleKey(row: LatencyRow | undefined | null): string {
  switch (row?.state) {
    case "ok":
      return "latency.titleOk";
    case "timeout":
      return "latency.titleTimeout";
    case "disconnected":
      return "latency.titleDisconnected";
    default:
      return "latency.titleNoTransport";
  }
}

// ---- 连接耗时分解 ----

export interface ConnectTimingPhase {
  name: string;
  /** 本阶段自身耗时（ms）；并行阶段为 0。 */
  tookMs: number;
  /** 相对会话打开起点的累计时刻（ms）。 */
  atMs: number;
}

/** 与登录并行发生、只有「累计时刻」意义的阶段。 */
const PARALLEL_PHASES = new Set(["first_remote_output", "shell_detect_done", "first_terminal_publish"]);

const PHASE_LABEL_KEYS: Record<string, string> = {
  dns_resolve: "connectTimings.dns_resolve",
  tcp_connect: "connectTimings.tcp_connect",
  tcp_kex_hostkey: "connectTimings.tcp_kex_hostkey",
  auth_none_probe: "connectTimings.auth_none_probe",
  auth_key_decode: "connectTimings.auth_key_decode",
  auth_rsa_hash_probe: "connectTimings.auth_rsa_hash_probe",
  auth: "connectTimings.auth",
  channel_open: "connectTimings.channel_open",
  first_remote_output: "connectTimings.first_remote_output",
  shell_detect_done: "connectTimings.shell_detect_done",
  first_terminal_publish: "connectTimings.first_terminal_publish",
};

/** 内部/汇总标记不展示（旧版本 sidecar 曾上报 dial_auth_total、pty_shell_request）。 */
const HIDDEN_PHASES = new Set(["dial_auth_total", "pty_shell_request"]);

export function normalizeConnectTimings(raw: unknown): ConnectTimingPhase[] {
  if (!Array.isArray(raw)) return [];
  const rows: ConnectTimingPhase[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.name !== "string" || !row.name) continue;
    const tookMs = typeof row.tookMs === "number" && Number.isFinite(row.tookMs) ? row.tookMs : 0;
    const atMs = typeof row.atMs === "number" && Number.isFinite(row.atMs) ? row.atMs : 0;
    rows.push({ name: row.name, tookMs, atMs });
  }
  return rows;
}

export interface ConnectTimingDisplayRow {
  name: string;
  labelKey: string | null;
  /** 串行阶段：本阶段耗时；并行阶段：累计时刻。 */
  valueMs: number;
  parallel: boolean;
}

/** 供弹层渲染：过滤内部汇总行；串行阶段取 tookMs，并行阶段取 atMs。 */
export function connectTimingRows(phases: ConnectTimingPhase[]): ConnectTimingDisplayRow[] {
  return phases
    .filter((phase) => !HIDDEN_PHASES.has(phase.name))
    .map((phase) => {
      const parallel = PARALLEL_PHASES.has(phase.name);
      return {
        name: phase.name,
        labelKey: PHASE_LABEL_KEYS[phase.name] ?? null,
        valueMs: parallel ? phase.atMs : phase.tookMs,
        parallel,
      };
    });
}
