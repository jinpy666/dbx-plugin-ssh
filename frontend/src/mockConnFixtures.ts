// 监控面板 / 分屏组走查夹具（从 mockDbxHost 抽出，守结构预算）。
//
// ?conns=N（≤60）：host.listConnections 返回 N 条 SSH 连接（分 Production/Staging/Development
//   三组，每 7 条里 1 条未连接），用于验证长列表、多选与分屏组上限。缺省保持单连接夹具。
// ?splitconns=N（≤60）：工作台 context.plugin.splitConnections 注入 N 个额外连接（#327，
//   监控面板「分屏打开」在宿主侧的等价物）；每第 6 个 id 含 "fail"，开会话时模拟认证失败，
//   每第 5 个标记 connected:false 以走 reopenConnection 分支。
//   &splitnofail=1：全部成功（性能实测用，20 窗格同时在线）。
//   性能走查钩子：window.__dbxMockFloodSplit(lines) 向全部副屏会话各灌 N 行输出。
const params = new URLSearchParams(location.search);
const clampCount = (name: string) => Math.min(Math.max(Number.parseInt(params.get(name) ?? "0", 10) || 0, 0), 60);

export const connsFixtureCount = clampCount("conns");
export const splitConnsFixtureCount = clampCount("splitconns");
const splitNoFail = params.get("splitnofail") === "1";
const splitSessionIds = new Set<string>();
let splitEmit: ((sessionId: string, text: string, seq?: number) => void) | undefined;
const splitSeq = new Map<string, number>();
let floodLine = 0;
/** 已开的分屏会话 → 连接 id（mockSplitSessionsList 用）。 */
const splitSessions = new Map<string, string>();
(window as unknown as { __dbxMockFloodSplit?: (lines: number) => number }).__dbxMockFloodSplit = (lines: number) => {
  if (!splitEmit) return 0;
  const body = Array.from({ length: lines }, (_, i) => `line ${floodLine + i} ${"x".repeat(40)}\r\n`).join("");
  floodLine += lines;
  for (const sid of splitSessionIds) {
    const seq = (splitSeq.get(sid) ?? 1) + 1;
    splitSeq.set(sid, seq);
    splitEmit(sid, body, seq);
  }
  return splitSessionIds.size;
};

export function mockManyConnections(treeGroups: boolean) {
  const groups = [["tree-prod", "Production"], ["tree-stg", "Staging"], ["tree-dev", "Development"]];
  return Array.from({ length: connsFixtureCount }, (_, index) => {
    const n = String(index + 1).padStart(2, "0");
    const [groupId, groupName] = groups[index % groups.length];
    const up = (index + 1) % 7 !== 0;
    return {
      id: index === 0 ? "visual-connection" : `conn-${n}`,
      name: `${groupName.toLowerCase()}-node-${n}.example.internal`,
      dbType: "plugin",
      connected: up,
      isConnected: up,
      providerId: "io.dbx.ssh.connection",
      connectionType: "ssh",
      readOnly: false,
      // 宿主 PluginConnectionSummary 自带的连接元数据（issue #358：同名主机靠
      // 它区分）；mock 与真机 wire 同形。RFC 5737 文档地址段，不指向真实主机。
      username: "deploy",
      host: `192.0.2.${index + 1}`,
      port: index % 5 === 4 ? 6001 : 22,
      ...(treeGroups ? { groupId, groupName } : {}),
    };
  });
}

export function mockSplitConnections(): Array<{ id: string; name: string; connected: boolean }> {
  return Array.from({ length: splitConnsFixtureCount }, (_, index) => {
    const n = String(index + 1).padStart(2, "0");
    const failing = !splitNoFail && (index + 1) % 6 === 0;
    return { id: failing ? `conn-split-fail-${n}` : `conn-split-${n}`, name: `split-host-${n}`, connected: splitNoFail || (index + 1) % 5 !== 0 };
  });
}

/** ssh/sessions/list 的分屏窗格行（批量命令「窗格目标」走查用）。 */
export function mockSplitSessionsList() {
  return Array.from(splitSessions, ([sessionId, connectionId]) => ({
    sessionId,
    connectionId,
    workbenchId: "mock-workbench",
    connected: true,
    readOnly: false,
    host: `${connectionId}.example.internal`,
    port: 22,
    username: "deploy",
    createdAt: Math.floor(Date.now() / 1000),
    authMethod: "private-key",
  }));
}

/** 副屏会话：按请求 id 回会话并往该会话通道推一帧提示符；conn-split-fail-* 抛认证失败。 */
export async function mockSplitSessionOpen(
  open: { connectionId: string; requestedSessionId?: string; workbenchId?: string },
  emit: (sessionId: string, text: string, seq?: number) => void,
) {
  await new Promise((resolve) => setTimeout(resolve, 80));
  if (open.connectionId.includes("fail")) throw new Error("SSH password authentication failed: password rejected by server");
  const sessionId = open.requestedSessionId || `mock-pane-${open.connectionId}`;
  splitEmit = emit;
  splitSessionIds.add(sessionId);
  splitSessions.set(sessionId, open.connectionId);
  setTimeout(() => emit(sessionId, `${open.connectionId} ~ % `), 60);
  return { sessionId, connectionId: open.connectionId, workbenchId: open.workbenchId, connected: true, sequence: 0, chunkSize: 1048576, directoryTrackingSupported: true };
}
