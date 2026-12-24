// @vitest-environment happy-dom
// 分屏副终端（#304 / #327 / 跨会话分屏）单测：空窗格占位、按窗格定向填充会话、
// 回放时机（xterm ready 后再 replay）、镜像/替换语义与 RPC 边界。
import { describe, expect, it, vi } from "vitest";
import { SPLIT_GROUP_MAX, useSplitPanes, type UseSplitPanesDeps } from "./useSplitPanes";

type InvokeMock = ReturnType<typeof vi.fn>;

// 覆盖项按「测试里实际自造的 mock」放宽签名：vi.fn(async () => ...) 的类型是
// Mock<具体签名>，直接塞进 UseSplitPanesDeps 的泛型 invoke 会 TS2322，所以在
// 入参处放宽，再在 deps 字面量处统一断言回真实契约。
type DepOverrides = {
  invoke?: InvokeMock;
  notify?: InvokeMock;
  createPaneTerminal?: UseSplitPanesDeps["createPaneTerminal"];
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

describe("useSplitPanes 分屏", () => {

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

    it("选择器按目标窗格过滤：该窗格已绑定的会话不在候选里", async () => {
      const invoke = vi.fn(async (method: string, _params?: unknown) =>
        method === "ssh/sessions/list" ? { sessions: sessionRows(["s1", "s2"]) } : {},
      );
      const { deps } = makeDeps({ invoke });
      const pane = useSplitPanes(deps);
      pane.addEmptyPanes(1);
      const paneId = pane.panes.value[0].id;
      await pane.openPicker(paneId);
      expect(pane.pickRows.value.map((row) => row.sessionId)).toEqual(["s1", "s2"]);
      await pane.attachPane({ sessionId: "s1", host: "10.0.0.1", username: "root" });
      await pane.openPicker(paneId);
      expect(pane.pickRows.value.map((row) => row.sessionId)).toEqual(["s2"]);
    });

    it("空窗格填会话：不关旧会话；replay 等 xterm ready（markPaneReady）才触发", async () => {
      const { deps, invoke } = makeDeps();
      const pane = useSplitPanes(deps);
      pane.addEmptyPanes(1);
      const paneId = pane.panes.value[0].id;
      await pane.openPicker(paneId);
      invoke.mockClear();
      await pane.attachPane({ sessionId: "mirror-1", connectionId: "conn-9", host: "10.0.0.9", username: "deploy", workbenchId: "wb-2" });
      // 绑定时 xterm 还没挂载：不发 replay，窗格停在 connecting。
      expect(invoke.mock.calls.map((call) => call[0])).not.toContain("ssh/terminal/replay");
      expect(pane.panes.value[0].state).toBe("connecting");
      expect(pane.panes.value[0].subtitle).toBe("deploy@10.0.0.9");
      // xterm ready 后才回放，回放成功置 connected。
      await pane.markPaneReady(paneId);
      const methods = invoke.mock.calls.map((call) => call[0]);
      expect(methods).not.toContain("ssh/session/close");
      const replayCall = invoke.mock.calls.find((call) => call[0] === "ssh/terminal/replay");
      expect(replayCall?.[1]).toEqual({ sessionId: "mirror-1", afterSequence: 0 });
      const entry = pane.panes.value[0];
      expect(entry.id).toBe(paneId);
      expect(entry.sessionId).toBe("mirror-1");
      expect(entry.mirrored).toBe(true);
      expect(entry.state).toBe("connected");
    });

    it("已绑定窗格替换会话：旧的随替换关闭、窗格 id 复用、等新 xterm ready 再回放", async () => {
      const { deps, invoke } = makeDeps();
      const pane = useSplitPanes(deps);
      await pane.addPane();
      const target = pane.panes.value[0];
      await pane.openPicker(target.id);
      invoke.mockClear();
      await pane.attachPane({ sessionId: "mirror-2", host: "h2" });
      const closeCall = invoke.mock.calls.find((call) => call[0] === "ssh/session/close");
      expect(closeCall?.[1]).toEqual({ sessionId: target.sessionId });
      expect(invoke.mock.calls.map((call) => call[0])).not.toContain("ssh/terminal/replay");
      expect(pane.panes.value[0].state).toBe("connecting");
      await pane.markPaneReady(target.id);
      const replayCall = invoke.mock.calls.find((call) => call[0] === "ssh/terminal/replay");
      expect(replayCall?.[1]).toEqual({ sessionId: "mirror-2", afterSequence: 0 });
      const entry = pane.panes.value[0];
      expect(entry.id).toBe(target.id);
      expect(entry.sessionId).toBe("mirror-2");
      expect(entry.mirrored).toBe(true);
      expect(entry.state).toBe("connected");
    });

    it("xterm 挂载前到达的帧不丢：留在 pending，ready 后按序写入并接着回放剩余", async () => {
      const written: string[] = [];
      const terminal = {
        options: { scrollback: 0 },
        cols: 80,
        rows: 24,
        open: vi.fn(),
        onData: vi.fn(),
        dispose: vi.fn(),
        resize: vi.fn(),
        write: (data: Uint8Array) => {
          written.push(new TextDecoder().decode(data));
        },
        buffer: { active: { type: "normal" } },
        parser: { registerCsiHandler: vi.fn() },
      };
      const fit = { fit: vi.fn(), proposeDimensions: () => ({ cols: 80, rows: 24 }) };
      const { deps, invoke } = makeDeps({
        createPaneTerminal: () => ({ terminal, fit }) as unknown as ReturnType<UseSplitPanesDeps["createPaneTerminal"]>,
      });
      const pane = useSplitPanes(deps);
      pane.addEmptyPanes(1);
      const paneId = pane.panes.value[0].id;
      await pane.openPicker(paneId);
      await pane.attachPane({ sessionId: "m1", host: "h" });
      invoke.mockClear();
      const frame = (seq: number, text: string) => {
        const body = new TextEncoder().encode(text);
        const out = new Uint8Array(9 + body.length);
        out[0] = 1;
        new DataView(out.buffer).setBigUint64(1, BigInt(seq), false);
        out.set(body, 9);
        return out;
      };
      // xterm 尚未 ready：帧只进 pending，不写、不消费、也不提前触发 replay。
      pane.acceptFrame("m1", frame(1, "hello "));
      pane.acceptFrame("m1", frame(2, "world"));
      expect(written).toEqual([]);
      expect(invoke).not.toHaveBeenCalled();
      expect(pane.panes.value[0].state).toBe("connecting");
      // SplitTerminalPane 挂 xterm 并 ready：先落屏缓冲帧，再从已消费序号之后回放。
      pane.mountPane(paneId, document.createElement("div"));
      await pane.markPaneReady(paneId);
      expect(written).toEqual(["hello ", "world"]);
      const replayCall = invoke.mock.calls.find((call) => call[0] === "ssh/terminal/replay");
      expect(replayCall?.[1]).toEqual({ sessionId: "m1", afterSequence: 2 });
      expect(pane.panes.value[0].state).toBe("connected");
    });

    it("回放失败时窗格落到断开态并带错误文本", async () => {
      const invoke = vi.fn(async (method: string) => {
        if (method === "ssh/terminal/replay") throw new Error("session gone");
        return {};
      });
      const { deps } = makeDeps({ invoke });
      const pane = useSplitPanes(deps);
      pane.addEmptyPanes(1);
      const paneId = pane.panes.value[0].id;
      await pane.openPicker(paneId);
      await pane.attachPane({ sessionId: "m2", host: "h" });
      await pane.markPaneReady(paneId);
      const entry = pane.panes.value[0];
      expect(entry.state).toBe("closed");
      expect(entry.error).toContain("session gone");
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
