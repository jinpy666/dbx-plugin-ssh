// @vitest-environment happy-dom
// issue #304：「希望能快速创建几个分屏子窗口」——addPanes(count) 一次动作
// 并行开多个副屏窗格（与用户快速连点 addPane 走完全相同的会话管线，只是
// 并行触发），并把上限/失败语义钉进回归锚点。
import { describe, expect, it, vi } from "vitest";
import { SPLIT_GROUP_MAX, SPLIT_PANE_MAX, useSplitPanes, type UseSplitPanesDeps } from "./useSplitPanes";

type InvokeMock = ReturnType<typeof vi.fn>;

function makeDeps(overrides?: { invoke?: InvokeMock; notify?: InvokeMock }) {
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
  } as UseSplitPanesDeps;
  return {
    deps,
    invoke: (overrides?.invoke ?? invoke) as InvokeMock,
    notify: (overrides?.notify ?? notify) as InvokeMock,
  };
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
});
