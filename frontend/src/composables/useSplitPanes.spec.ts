// @vitest-environment happy-dom
// issue #304：「希望能快速创建几个分屏子窗口」——addPanes(count) 一次动作
// 并行开多个副屏窗格（与用户快速连点 addPane 走完全相同的会话管线，只是
// 并行触发），并把上限/失败语义钉进回归锚点。
import { describe, expect, it, vi } from "vitest";
import { SPLIT_GROUP_MAX, SPLIT_PANE_MAX, useSplitPanes, type UseSplitPanesDeps } from "./useSplitPanes";

type InvokeMock = ReturnType<typeof vi.fn>;

// 覆盖项按「测试里实际自造的 mock」放宽签名：vi.fn(async () => ...) 的类型是
// Mock<具体签名>，直接塞进 UseSplitPanesDeps 的泛型 invoke 会 TS2322，所以在
// 入参处放宽，再在 deps 字面量处统一断言回真实契约。
type DepOverrides = {
  invoke?: InvokeMock;
  notify?: InvokeMock;
  listHostConnections?: () => Promise<unknown>;
  reopenConnection?: (connectionId: string) => Promise<boolean>;
};

function makeDeps(overrides: DepOverrides = {}) {
  const invoke = vi.fn(async () => ({}));
  const notify = vi.fn();
  const deps = {
    t: (key: string, values?: Record<string, string | number>) => (values ? `${key}:${JSON.stringify(values)}` : key),
    notify,
    showError: vi.fn(),
    connectionId: () => "conn-1",
    workbenchId: () => "wb-1",
    mainSessionId: () => "main-session",
    connected: () => true,
    isSshMode: () => true,
    createPaneTerminal: () => {
      throw new Error("xterm 挂载不在本单测范围（mountPane 由组件触发）");
    },
    spawnDimensions: () => ({ cols: 80, rows: 24 }),
    enqueueInput: vi.fn(),
    invoke,
    noWrapPrefs: () => ({ enabled: false, columns: 0 }),
    ...overrides,
  } as unknown as UseSplitPanesDeps;
  return {
    deps,
    invoke: (overrides?.invoke ?? invoke) as InvokeMock,
    notify: (overrides?.notify ?? notify) as InvokeMock,
  };
}

/** acceptFrame 的线格式：[stream:u8][sequence:u64 BE][data]。 */
function frameBytes(seq: number, text: string): Uint8Array {
  const data = new TextEncoder().encode(text);
  const payload = new Uint8Array(9 + data.length);
  payload[0] = 1; // 数据流（CONTROL_STREAM = 2 是控制流）
  const view = new DataView(payload.buffer);
  view.setBigUint64(1, BigInt(seq), false);
  payload.set(data, 9);
  return payload;
}

describe("useSplitPanes.addPanes (#304 quick multi-pane)", () => {
  it("一次动作开出请求数量的窗格", async () => {
    const { deps, invoke } = makeDeps();
    const pane = useSplitPanes(deps);
    await pane.addPanes(2);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(pane.panes.value.length).toBe(2);
    expect(pane.splitOpen.value).toBe(true);
    for (const call of invoke.mock.calls) {
      expect(call[0]).toBe("ssh/session/open");
    }
  });

  it("并行触发全部会话打开（不等前一个完成才开下一个）", async () => {
    const gates: Array<(value: unknown) => void> = [];
    const invoke = vi.fn(
      () =>
        new Promise((resolve) => {
          gates.push(resolve);
        }),
    );
    const { deps } = makeDeps({ invoke });
    const pane = useSplitPanes(deps);
    const done = pane.addPanes(3);
    // 同一轮微任务前 invoke 必须已被调用 3 次（串行 await 会在这里只看到 1 次）。
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(pane.panes.value.length).toBe(3);
    for (const resolve of gates) resolve({});
    await done;
    expect(pane.panes.value.every((entry) => entry.state === "connected")).toBe(true);
  });

  it("请求数超过上限时截断到 SPLIT_PANE_MAX 且标题唯一", async () => {
    const { deps, invoke } = makeDeps();
    const pane = useSplitPanes(deps);
    await pane.addPanes(10);
    expect(invoke).toHaveBeenCalledTimes(SPLIT_PANE_MAX);
    expect(pane.panes.value.length).toBe(SPLIT_PANE_MAX);
    const titles = new Set(pane.panes.value.map((entry) => entry.title));
    expect(titles.size).toBe(SPLIT_PANE_MAX);
  });

  it("已达上限时只提示不再开新会话", async () => {
    const { deps, invoke, notify } = makeDeps();
    const pane = useSplitPanes(deps);
    await pane.addPanes(SPLIT_PANE_MAX);
    invoke.mockClear();
    notify.mockClear();
    await pane.addPanes(2);
    expect(invoke).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(pane.panes.value.length).toBe(SPLIT_PANE_MAX);
  });

  it("单个会话打开失败不影响其余窗格（失败窗格落断开态）", async () => {
    const invoke = vi
      .fn()
      .mockImplementationOnce(async () => {
        throw new Error("channel open failed");
      })
      .mockImplementation(async () => ({}));
    const { deps } = makeDeps({ invoke });
    const pane = useSplitPanes(deps);
    await pane.addPanes(3);
    expect(pane.panes.value.length).toBe(3);
    const closed = pane.panes.value.filter((entry) => entry.state === "closed");
    const connected = pane.panes.value.filter((entry) => entry.state === "connected");
    expect(closed.length).toBe(1);
    expect(connected.length).toBe(2);
    expect(closed[0].error).toContain("channel open failed");
  });

  // —— #327 多连接分屏组 ——
  describe("openConnectionPanes（#327）", () => {
    const targets = (n: number, connected = true) =>
      Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, name: `host-${i + 1}`, connected }));

    it("每个目标走独立 session/open（不复用主 transport）并按连接命名窗格", async () => {
      const { deps, invoke } = makeDeps();
      const pane = useSplitPanes(deps);
      const result = await pane.openConnectionPanes(targets(3));
      expect(result.opened).toBe(3);
      expect(invoke).toHaveBeenCalledTimes(3);
      const params = invoke.mock.calls.map((call) => call[1] as Record<string, unknown>);
      expect(params.map((p) => p.connectionId)).toEqual(["c1", "c2", "c3"]);
      expect(params.every((p) => p.reuseAuthenticatedTransport === false)).toBe(true);
      expect(pane.panes.value.map((entry) => entry.title)).toEqual(["host-1", "host-2", "host-3"]);
      expect(pane.panes.value.every((entry) => entry.mirrored === false && entry.state === "connected")).toBe(true);
    });

    it("上限：主窗格 + 副屏合计 ≤ SPLIT_GROUP_MAX，超出部分跳过并在汇总提示里说明", async () => {
      const { deps, invoke, notify } = makeDeps();
      const pane = useSplitPanes(deps);
      const result = await pane.openConnectionPanes(targets(25));
      expect(pane.panes.value.length).toBe(SPLIT_GROUP_MAX - 1);
      expect(invoke).toHaveBeenCalledTimes(SPLIT_GROUP_MAX - 1);
      expect(result.skipped).toBe(25 - (SPLIT_GROUP_MAX - 1));
      expect(notify).toHaveBeenCalledTimes(1); // 单条汇总，横幅不会被后一条覆盖
      expect(notify.mock.calls[0][0]).toContain("splitGroupSkipped");
      expect(pane.splitGrid.value).toBe(true);
    });

    it("跳过主连接自身与重复目标", async () => {
      const { deps, invoke } = makeDeps();
      const pane = useSplitPanes(deps);
      const result = await pane.openConnectionPanes([
        { id: "conn-1" }, // 主连接
        { id: "x" },
        { id: "x" },
      ]);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(result.opened).toBe(1);
    });

    it("失败项落断开态带原因，汇总提示列出失败主机，其余不受影响", async () => {
      const invoke = vi.fn(async (_method: string, params?: unknown) => {
        if ((params as { connectionId: string }).connectionId === "c2") throw new Error("auth rejected");
        return {};
      });
      const { deps, notify } = makeDeps({ invoke });
      const pane = useSplitPanes(deps);
      const result = await pane.openConnectionPanes(targets(3));
      expect(result.opened).toBe(2);
      expect(result.failed).toEqual([{ id: "c2", name: "host-2", error: "auth rejected" }]);
      const closed = pane.panes.value.filter((entry) => entry.state === "closed");
      expect(closed.map((entry) => entry.title)).toEqual(["host-2"]);
      expect(closed[0].error).toContain("auth rejected");
      expect(notify.mock.calls[0][0]).toContain("splitGroupFailed");
      expect(notify.mock.calls[0][0]).toContain("host-2");
    });

    it("面板标记未连接的目标先 reopenConnection 再开会话；已连接的首败后补 reopen 重试一次", async () => {
      const reopenConnection = vi.fn(async (_id: string) => true);
      let failFirstForC2 = true;
      const invoke = vi.fn(async (_method: string, params?: unknown) => {
        if ((params as { connectionId: string }).connectionId === "c2" && failFirstForC2) {
          failFirstForC2 = false;
          throw new Error("unknown connection");
        }
        return {};
      });
      const { deps } = makeDeps({ invoke });
      const pane = useSplitPanes({ ...deps, reopenConnection });
      const result = await pane.openConnectionPanes([
        { id: "c1", name: "down", connected: false },
        { id: "c2", name: "stale", connected: true },
      ]);
      expect(result.opened).toBe(2);
      expect(reopenConnection.mock.calls.map((call) => call[0]).sort()).toEqual(["c1", "c2"]);
      expect(invoke.mock.calls.filter((call) => (call[1] as { connectionId: string }).connectionId === "c2")).toHaveLength(2);
    });

    it("并发受限：同一时刻在途会话 ≤ 4", async () => {
      let inFlight = 0;
      let peak = 0;
      const invoke = vi.fn(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return {};
      });
      const { deps } = makeDeps({ invoke });
      const pane = useSplitPanes(deps);
      await pane.openConnectionPanes(targets(12));
      expect(peak).toBeLessThanOrEqual(4);
      expect(pane.panes.value.length).toBe(12);
    });

    it("网格模式：>3 个副屏才启用，宽度独立且不污染 3 窗格偏好", async () => {
      const { deps } = makeDeps();
      const pane = useSplitPanes(deps);
      await pane.openConnectionPanes(targets(3));
      expect(pane.splitGrid.value).toBe(false);
      const base = pane.splitWidth.value;
      await pane.openConnectionPanes([{ id: "extra" }]);
      expect(pane.splitGrid.value).toBe(true);
      pane.setWidth(900);
      expect(pane.effectiveWidth.value).toBe(900);
      expect(pane.splitWidth.value).toBe(base);
    });

    // —— #327 遗留：布局记忆（列数 / 窗格顺序，见 useSplitGroupLayout）——

    it("列数选择：合法档位生效，非法档位忽略", () => {
      const { deps } = makeDeps();
      const pane = useSplitPanes(deps);
      expect(pane.groupColumns.value).toBe(0);
      pane.setGroupColumns(2);
      expect(pane.groupColumns.value).toBe(2);
      pane.setGroupColumns(7);
      expect(pane.groupColumns.value).toBe(2);
    });

    it("openConnectionPanes 按记忆排位重排目标；movePane 相邻交换窗格", async () => {
      const { deps } = makeDeps();
      const pane = useSplitPanes(deps);
      pane.setGroupColumns(0);
      // 记住一组排位：先开 c9/c8，再清理，记忆里应有 c9、c8
      await pane.openConnectionPanes([{ id: "c9" }, { id: "c8" }]);
      pane.movePane(pane.panes.value[0].id, 1);
      const remembered = pane.panes.value.map((entry) => entry.connectionId);
      expect(remembered).toEqual(["c8", "c9"]);
      // 新组：换一套 deps（共享 pluginStore），目标顺序应按记忆排位把 c8 提到最前
      const next = makeDeps();
      const pane2 = useSplitPanes(next.deps);
      const result = await pane2.openConnectionPanes([{ id: "c7" }, { id: "c9" }, { id: "c8" }]);
      expect(result.opened).toBe(3);
      expect(pane2.panes.value.map((entry) => entry.connectionId).slice(0, 2)).toEqual(["c8", "c9"]);
    });
  });

  // —— 跨会话分屏：空窗格占位 + 按窗格定向填充会话 ——
  describe("跨会话分屏（空窗格 / 定向填充）", () => {
    const sessionRows = (ids: string[]) =>
      ids.map((sessionId) => ({
        sessionId,
        connectionId: `conn-${sessionId}`,
        host: "10.0.0.1",
        username: "root",
        connected: true,
        workbenchId: null,
      }));

    it("addEmptyPanes 只摆空窗格不建会话，配额截断并自动展开", () => {
      const { deps, invoke } = makeDeps();
      const pane = useSplitPanes(deps);
      expect(pane.addEmptyPanes(2)).toBe(2);
      expect(invoke).not.toHaveBeenCalled();
      expect(pane.panes.value.length).toBe(2);
      expect(pane.panes.value.every((entry) => entry.state === "empty" && entry.sessionId === "")).toBe(true);
      expect(pane.splitOpen.value).toBe(true);
      expect(pane.addEmptyPanes(99)).toBe(SPLIT_GROUP_MAX - 1 - 2);
      expect(pane.panes.value.length).toBe(SPLIT_GROUP_MAX - 1);
    });

    it("已达分屏组上限时 addEmptyPanes 只提示并返回 0", () => {
      const { deps, invoke, notify } = makeDeps();
      const pane = useSplitPanes(deps);
      pane.addEmptyPanes(SPLIT_GROUP_MAX - 1);
      invoke.mockClear();
      notify.mockClear();
      expect(pane.addEmptyPanes(1)).toBe(0);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][0]).toContain("splitPaneMaxPanes");
    });

    it("pickNewPane 先补一格空窗格，再以该窗格为目标开选择器", async () => {
      const invoke = vi.fn(async (method: string, _params?: unknown) =>
        method === "ssh/sessions/list" ? { sessions: [] } : {},
      );
      const { deps } = makeDeps({ invoke });
      const pane = useSplitPanes(deps);
      await pane.pickNewPane();
      expect(pane.panes.value.length).toBe(1);
      expect(pane.pickTarget.value).toBe(pane.panes.value[0].id);
      expect(pane.pickOpen.value).toBe(true);
    });

    it("选择器列出全部存活会话（含本工作台）；选中后复制新会话而不是镜像", async () => {
      const invoke = vi.fn(async (method: string, _params?: unknown) =>
        method === "ssh/sessions/list"
          ? {
              sessions: [
                ...sessionRows(["s1", "s2"]),
                { sessionId: "own-1", connectionId: "conn-1", host: "10.0.0.2", username: "me", connected: true, workbenchId: "wb-1" },
                { sessionId: "no-conn", connected: true },
              ],
            }
          : {},
      );
      const { deps } = makeDeps({ invoke });
      const pane = useSplitPanes(deps);
      pane.addEmptyPanes(1);
      const paneId = pane.panes.value[0].id;
      await pane.openPicker(paneId);
      expect(pane.pickRows.value.map((row) => row.sessionId)).toEqual(["s1", "s2", "own-1"]);
      await pane.attachPane({ sessionId: "s1", connectionId: "conn-s1", host: "10.0.0.1", username: "root", workbenchId: "wb-other" });
      const entry = pane.panes.value[0];
      expect(entry.state).toBe("connected");
      expect(entry.mirrored).toBe(false);
      expect(entry.sessionId).not.toBe("s1");
      expect(entry.subtitle).toBe("root@10.0.0.1");
    });

    it("空窗格复制会话：复用来源会话的已认证 transport，新会话独立归属本工作台", async () => {
      const { deps, invoke } = makeDeps();
      const pane = useSplitPanes(deps);
      pane.addEmptyPanes(1);
      const paneId = pane.panes.value[0].id;
      await pane.openPicker(paneId);
      invoke.mockClear();
      await pane.attachPane({ sessionId: "source-1", connectionId: "conn-9", host: "10.0.0.9", username: "deploy", workbenchId: "wb-2" });
      const methods = invoke.mock.calls.map((call) => call[0]);
      expect(methods).not.toContain("ssh/session/close");
      expect(methods).not.toContain("ssh/terminal/replay");
      expect(methods).toContain("ssh/session/open");
      const openParams = invoke.mock.calls.find((call) => call[0] === "ssh/session/open")?.[1] as Record<string, unknown>;
      expect(openParams).toMatchObject({
        connectionId: "conn-9",
        workbenchId: "wb-1",
        reuseAuthenticatedTransport: true,
        reuseAuthenticatedSessionId: "source-1",
      });
      const entry = pane.panes.value[0];
      expect(entry.id).toBe(paneId);
      expect(entry.sessionId).not.toBe("source-1");
      expect(entry.mirrored).toBe(false);
      expect(entry.ownerWorkbenchId).toBe("wb-1");
      expect(entry.state).toBe("connected");
      expect(entry.subtitle).toBe("deploy@10.0.0.9");
    });

    it("已绑定窗格替换会话：旧会话随替换关闭、新会话独立打开且不镜像", async () => {
      const { deps, invoke } = makeDeps();
      const pane = useSplitPanes(deps);
      await pane.addPanes(1);
      const target = pane.panes.value[0];
      await pane.openPicker(target.id);
      invoke.mockClear();
      await pane.attachPane({ sessionId: "source-2", connectionId: "conn-2", host: "h2", username: "root" });
      const closeCall = invoke.mock.calls.find((call) => call[0] === "ssh/session/close");
      expect(closeCall?.[1]).toEqual({ sessionId: target.sessionId });
      const openCall = invoke.mock.calls.find((call) => call[0] === "ssh/session/open");
      // 先开新会话再关旧会话：即使复制来源就是旧会话本身，也不会先掐断复用源 transport。
      const methods = invoke.mock.calls.map((call) => call[0]);
      expect(methods.indexOf("ssh/session/open")).toBeLessThan(methods.indexOf("ssh/session/close"));
      expect(openCall?.[1]).toMatchObject({
        connectionId: "conn-2",
        reuseAuthenticatedTransport: true,
        reuseAuthenticatedSessionId: "source-2",
      });
      const entry = pane.panes.value[0];
      expect(entry.id).toBe(target.id);
      expect(entry.sessionId).not.toBe(target.sessionId);
      expect(entry.sessionId).not.toBe("source-2");
      expect(entry.mirrored).toBe(false);
      expect(entry.state).toBe("connected");
      expect(entry.subtitle).toBe("root@h2");
      expect(invoke.mock.calls.some((call) => call[0] === "ssh/terminal/replay")).toBe(false);
    });

    it("cloneSessionInto：把当前主会话复制到空窗格（新 PTY 免再次验证），或新建窗格", async () => {
      const { deps, invoke } = makeDeps();
      const pane = useSplitPanes(deps);
      pane.addEmptyPanes(1);
      const emptyId = pane.panes.value[0].id;
      await pane.cloneSessionInto(emptyId);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke.mock.calls[0][0]).toBe("ssh/session/open");
      expect(invoke.mock.calls[0][1]).toMatchObject({
        connectionId: "conn-1",
        workbenchId: "wb-1",
        reuseAuthenticatedTransport: true,
        reuseAuthenticatedSessionId: "main-session",
      });
      const filled = pane.panes.value[0];
      expect(filled.id).toBe(emptyId);
      expect(filled.state).toBe("connected");
      expect(filled.mirrored).toBe(false);
      expect(filled.sessionId).not.toBe("");
      expect(pane.canCloneSession.value).toBe(true);
      invoke.mockClear();
      await pane.cloneSessionInto(null);
      expect(pane.panes.value.length).toBe(2);
      expect(pane.panes.value.every((entry) => entry.mirrored === false && entry.state === "connected")).toBe(true);
      expect(pane.panes.value[1].sessionId).not.toBe(pane.panes.value[0].sessionId);
    });

    it("空窗格关闭不问后端要会话关闭", () => {
      const { deps, invoke } = makeDeps();
      const pane = useSplitPanes(deps);
      pane.addEmptyPanes(1);
      const paneId = pane.panes.value[0].id;
      pane.closePane(paneId);
      expect(invoke).not.toHaveBeenCalled();
      expect(pane.panes.value.some((entry) => entry.id === paneId)).toBe(false);
    });

    it("选择器同时列出已保存 SSH 连接（含未打开）与未在保存清单中的存活会话，并去掉重复", async () => {
      const connections = [
        { id: "c222", name: "222", host: "10.0.0.222", username: "root", port: 22, dbType: "plugin", providerId: "io.dbx.ssh.connection", connectionType: "ssh" },
        { id: "c223", name: "223", host: "10.0.0.223", username: "root", port: 22, dbType: "plugin", providerId: "io.dbx.ssh.connection", connectionType: "ssh" },
        { id: "c224", name: "224", host: "10.0.0.224", username: "root", port: 22, dbType: "plugin", providerId: "io.dbx.ssh.connection", connectionType: "ssh" },
        { id: "c225", name: "225", host: "10.0.0.225", username: "root", port: 22, dbType: "plugin", providerId: "io.dbx.ssh.connection", connectionType: "ssh" },
        { id: "mysql-1", name: "MySQL", dbType: "plugin", providerId: "io.dbx.mysql.connection", connectionType: "mysql" },
      ];
      const invoke = vi.fn(async (method: string, _params?: unknown) =>
        method === "ssh/sessions/list"
          ? {
              sessions: [
                { sessionId: "sess-222", connectionId: "c222", workbenchId: "wb-1", connected: true },
                { sessionId: "loose-1", connectionId: "loose-conn", workbenchId: "wb-other", connected: true },
              ],
            }
          : {},
      );
      const listHostConnections = vi.fn(async () => ({ connections }));
      const reopenConnection = vi.fn(async () => true);
      const { deps } = makeDeps({ invoke, listHostConnections, reopenConnection });
      const pane = useSplitPanes(deps);
      pane.addEmptyPanes(1);
      await pane.openPicker(pane.panes.value[0].id);
      expect(listHostConnections).toHaveBeenCalledTimes(1);
      expect(pane.pickSaved.value.map((row) => row.id)).toEqual(["c222", "c223", "c224", "c225"]);
      // c222 已保存且存活：只在「已保存的连接」出现一次；不在保存清单里的存活会话仍列出。
      expect(pane.pickRows.value.map((row) => row.sessionId)).toEqual(["loose-1"]);
      // 点已打开的 222：复用其存活会话 transport 开独立 PTY，不调 reopenConnection。
      const emptyId = pane.panes.value[0].id;
      await pane.attachSavedConnection(pane.pickSaved.value[0]);
      expect(reopenConnection).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledWith(
        "ssh/session/open",
        expect.objectContaining({
          connectionId: "c222",
          reuseAuthenticatedTransport: true,
          reuseAuthenticatedSessionId: "sess-222",
        }),
        expect.any(Object),
      );
      const first = pane.panes.value.find((row) => row.id === emptyId)!;
      expect(first.state).toBe("connected");
      expect(first.mirrored).toBe(false);
      expect(first.title).toBe("222");
      expect(first.subtitle).toBe("root@10.0.0.222:22");
      expect(first.sessionId).not.toBe("sess-222");
      // 点未打开的 223：先让宿主 reopenConnection 回推凭据，再新建独立连接（不复用主会话）。
      await pane.attachSavedConnection(pane.pickSaved.value[1]);
      expect(reopenConnection).toHaveBeenCalledWith("c223");
      const open223 = invoke.mock.calls.find(
        (call) => call[0] === "ssh/session/open" && (call[1] as Record<string, unknown>).connectionId === "c223",
      );
      expect(open223?.[1]).toMatchObject({
        connectionId: "c223",
        reuseAuthenticatedTransport: false,
        reuseAuthenticatedSessionId: undefined,
      });
      const second = pane.panes.value[pane.panes.value.length - 1];
      expect(second.state).toBe("connected");
      expect(second.mirrored).toBe(false);
      expect(second.title).toBe("223");
    });

    it("host.listConnections 缺失或失败时回退为只列存活会话", async () => {
      const invoke = vi.fn(async (method: string, _params?: unknown) =>
        method === "ssh/sessions/list"
          ? { sessions: [{ sessionId: "live-1", connectionId: "conn-1", workbenchId: "wb-other", connected: true }] }
          : {},
      );
      const { deps } = makeDeps({ invoke, listHostConnections: vi.fn(async () => Promise.reject(new Error("unsupported"))) });
      const pane = useSplitPanes(deps);
      await pane.openPicker(null);
      expect(pane.pickSaved.value).toEqual([]);
      expect(pane.pickRows.value.map((row) => row.sessionId)).toEqual(["live-1"]);
      expect(typeof pane.attachSavedConnection).toBe("function");
    });

    it("xterm 挂载前到达的帧先攒在 pending，mountPane 后按序补写（#369 review：首帧不丢）", async () => {
      const written: string[] = [];
      const fakeTerminal = {
        options: { scrollback: 1000 },
        cols: 80,
        rows: 24,
        buffer: { active: { type: "normal" } },
        parser: { registerCsiHandler: vi.fn() },
        onData: vi.fn(),
        open: vi.fn(),
        resize: vi.fn(),
        write: (data: Uint8Array) => written.push(new TextDecoder().decode(data)),
        dispose: vi.fn(),
      };
      const { deps } = makeDeps({
        invoke: vi.fn(async (method: string) =>
          method === "ssh/sessions/list" ? { sessions: [{ sessionId: "live-9", connectionId: "conn-1", workbenchId: "wb-other" }] } : {},
        ),
      });
      (deps as unknown as { createPaneTerminal: () => unknown }).createPaneTerminal = () => ({
        terminal: fakeTerminal,
        fit: { fit: vi.fn(), proposeDimensions: () => ({ cols: 80, rows: 24 }) },
      });
      const pane = useSplitPanes(deps);
      await pane.attachPane({ sessionId: "live-9", connectionId: "conn-1", workbenchId: "wb-other" });
      const entry = pane.panes.value[0];
      const paneId = entry.id;
      // 组件还没挂载（mountPane 未跑）：帧必须只进 pending，不写 xterm。
      pane.acceptFrame(entry.sessionId, frameBytes(1, "first"));
      pane.acceptFrame(entry.sessionId, frameBytes(2, "second"));
      expect(written).toEqual([]);
      // 挂载后一次性按序补写（相邻数据帧已合批，一次 write 落完）。
      pane.mountPane(paneId, document.createElement("div"));
      expect(written).toEqual(["firstsecond"]);
    });

    it("pickNewPane 达上限时提示并不开选择器、不替换最后一格", async () => {
      const { deps, invoke, notify } = makeDeps();
      const pane = useSplitPanes(deps);
      pane.addEmptyPanes(SPLIT_GROUP_MAX - 1);
      const before = pane.panes.value.map((entry) => entry.id);
      invoke.mockClear();
      notify.mockClear();
      await pane.pickNewPane();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][0]).toContain("splitPaneMaxPanes");
      expect(invoke).not.toHaveBeenCalled();
      expect(pane.pickOpen.value).toBe(false);
      expect(pane.panes.value.map((entry) => entry.id)).toEqual(before);
    });

    it("addPane 打开期间关闭窗格：后端返回实际会话 id 后补发 close", async () => {
      let resolveOpen: ((value: { sessionId: string }) => void) | undefined;
      const invoke = vi.fn((method: string, _params?: unknown) => {
        if (method === "ssh/session/open") {
          return new Promise<{ sessionId: string }>((resolve) => {
            resolveOpen = resolve;
          });
        }
        return Promise.resolve({});
      });
      const { deps } = makeDeps({ invoke });
      const pane = useSplitPanes(deps);
      const opening = pane.addPane();
      const paneId = pane.panes.value[0].id;
      pane.closePane(paneId);
      resolveOpen!({ sessionId: "actual-add" });
      await opening;
      const closeIds = invoke.mock.calls
        .filter((call) => call[0] === "ssh/session/close")
        .map((call) => (call[1] as { sessionId: string }).sessionId);
      expect(closeIds).toContain("actual-add");
    });

    it("openConnectionPanes 打开期间关闭窗格：返回后补关实际会话 id", async () => {
      let resolveOpen: ((value: { sessionId: string }) => void) | undefined;
      const invoke = vi.fn((method: string, _params?: unknown) => {
        if (method === "ssh/session/open") {
          return new Promise<{ sessionId: string }>((resolve) => {
            resolveOpen = resolve;
          });
        }
        return Promise.resolve({});
      });
      const { deps } = makeDeps({ invoke });
      const pane = useSplitPanes(deps);
      const opening = pane.openConnectionPanes([{ id: "c1", name: "host-1" }]);
      const paneId = pane.panes.value[0].id;
      pane.closePane(paneId);
      resolveOpen!({ sessionId: "actual-group" });
      await opening;
      const closeIds = invoke.mock.calls
        .filter((call) => call[0] === "ssh/session/close")
        .map((call) => (call[1] as { sessionId: string }).sessionId);
      expect(closeIds).toContain("actual-group");
    });

    it("setDirection 直接定轴、重复设置不翻转；toggleDirection 仍按轴翻转", () => {
      const { deps } = makeDeps();
      const pane = useSplitPanes(deps);
      pane.setDirection("row");
      expect(pane.splitDirection.value).toBe("row");
      pane.setDirection("row");
      expect(pane.splitDirection.value).toBe("row");
      pane.toggleDirection();
      expect(pane.splitDirection.value).toBe("column");
    });
  });
});
