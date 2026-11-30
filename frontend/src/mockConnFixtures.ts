// 监控面板 / 分屏组走查夹具（从 mockDbxHost 抽出，守结构预算）。
//
// ?conns=N（≤60）：host.listConnections 返回 N 条 SSH 连接（分 Production/Staging/Development
//   三组，每 7 条里 1 条未连接），用于验证长列表、多选与分屏组上限。缺省保持单连接夹具。
// ?splitconns=N（≤60）：工作台 context.plugin.splitConnections 注入 N 个额外连接（#327，
//   监控面板「分屏打开」在宿主侧的等价物）；每第 6 个 id 含 "fail"，开会话时模拟认证失败，
//   每第 5 个标记 connected:false 以走 reopenConnection 分支。
const params = new URLSearchParams(location.search);
const clampCount = (name: string) => Math.min(Math.max(Number.parseInt(params.get(name) ?? "0", 10) || 0, 0), 60);

export const connsFixtureCount = clampCount("conns");
export const splitConnsFixtureCount = clampCount("splitconns");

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
      ...(treeGroups ? { groupId, groupName } : {}),
    };
  });
}

export function mockSplitConnections(): Array<{ id: string; name: string; connected: boolean }> {
  return Array.from({ length: splitConnsFixtureCount }, (_, index) => {
    const n = String(index + 1).padStart(2, "0");
    const failing = (index + 1) % 6 === 0;
    return { id: failing ? `conn-split-fail-${n}` : `conn-split-${n}`, name: `split-host-${n}`, connected: (index + 1) % 5 !== 0 };
  });
}

/** 副屏会话：按请求 id 回会话并往该会话通道推一帧提示符；conn-split-fail-* 抛认证失败。 */
export async function mockSplitSessionOpen(
  open: { connectionId: string; requestedSessionId?: string; workbenchId?: string },
  emit: (sessionId: string, text: string) => void,
) {
  await new Promise((resolve) => setTimeout(resolve, 80));
  if (open.connectionId.includes("fail")) throw new Error("SSH password authentication failed: password rejected by server");
  const sessionId = open.requestedSessionId || `mock-pane-${open.connectionId}`;
  setTimeout(() => emit(sessionId, `${open.connectionId} ~ % `), 60);
  return { sessionId, connectionId: open.connectionId, workbenchId: open.workbenchId, connected: true, sequence: 0, chunkSize: 262144, directoryTrackingSupported: true };
}
