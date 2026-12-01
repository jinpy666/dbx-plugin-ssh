// 延迟探测 / 连接耗时分解的 mock 夹具（#328 / #326）：当前连接在线（几十 ms 内小幅
// 抖动），其余连接按「无 transport」返回，覆盖徽标的数值与「—」两种形态。

export const MOCK_CONNECT_TIMINGS = [
  { name: "tcp_kex_hostkey", tookMs: 21, atMs: 21 },
  { name: "auth_none_probe", tookMs: 20, atMs: 41 },
  { name: "auth", tookMs: 22, atMs: 63 },
  { name: "channel_open", tookMs: 11, atMs: 74 },
  { name: "first_remote_output", tookMs: 0, atMs: 95 },
  { name: "first_terminal_publish", tookMs: 0, atMs: 140 },
];

export function mockLatencyProbe(params: unknown, currentConnectionId: string | undefined, offline: boolean) {
  const raw = (params as { connectionIds?: unknown } | undefined)?.connectionIds;
  const ids = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
  return {
    results: ids.map((id) =>
      id === currentConnectionId && !offline
        ? { connectionId: id, sessionId: "visual-session", state: "ok", rttMs: 24 + (Date.now() % 7) }
        : { connectionId: id, state: "noTransport", rttMs: null },
    ),
  };
}
