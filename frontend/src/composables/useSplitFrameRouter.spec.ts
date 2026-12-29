// @vitest-environment happy-dom
// #369 后续优化：分屏帧路由回归——sessionId 索引（含重绑/关闭）、rAF 合批 +
// 相邻数据帧合并写、控制帧不参与合并、pending 双上限裁剪、选择器重复绑定过滤
// 与并发请求竞态。
import { describe, expect, it, vi } from "vitest";
import { useSplitPanes, type UseSplitPanesDeps } from "./useSplitPanes";

type InvokeMock = ReturnType<typeof vi.fn>;

interface MakePanesOptions {
  invoke?: InvokeMock;
  sessions?: unknown[];
}

/** acceptFrame 的线格式：[stream:u8][sequence:u64 BE][data]。 */
function frameBytes(stream: number, seq: number, text: string): Uint8Array {
  const data = new TextEncoder().encode(text);
  const payload = new Uint8Array(9 + data.length);
  payload[0] = stream;
  const view = new DataView(payload.buffer);
  view.setBigUint64(1, BigInt(seq), false);
  payload.set(data, 9);
  return payload;
}

/** 等一拍 rAF 合批窗口（happy-dom 的 rAF 约 16ms 一次，留足余量）。 */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 40));
}

function makePanes(options: MakePanesOptions = {}) {
  const written: string[] = [];
  const invoke =
    options.invoke ??
    vi.fn(async (method: string, _params?: unknown) => {
      if (method === "ssh/sessions/list") return { sessions: options.sessions ?? [] };
      return {};
    });
  const deps = {
    t: (key: string, values?: Record<string, string | number>) => (values ? `${key}:${JSON.stringify(values)}` : key),
    notify: vi.fn(),
    showError: vi.fn(),
    connectionId: () => "conn-1",
    workbenchId: () => "wb-1",
    mainSessionId: () => "main-session",
    connected: () => true,
    isSshMode: () => true,
    createPaneTerminal: () => ({
      terminal: {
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
      },
      fit: { fit: vi.fn(), proposeDimensions: () => ({ cols: 80, rows: 24 }) },
    }),
    spawnDimensions: () => ({ cols: 80, rows: 24 }),
    enqueueInput: vi.fn(),
    invoke,
    noWrapPrefs: () => ({ enabled: false, columns: 0 }),
  } as unknown as UseSplitPanesDeps;
  return { deps, invoke, written };
}

describe("split frame router", () => {
  it("挂载后同一帧内到达的相邻数据帧合批成一次 terminal.write", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "live-1", workbenchId: "wb-other" });
    const paneId = pane.panes.value[0].id;
    pane.mountPane(paneId, document.createElement("div"));
    pane.acceptFrame("live-1", frameBytes(1, 1, "a"));
    pane.acceptFrame("live-1", frameBytes(1, 2, "b"));
    pane.acceptFrame("live-1", frameBytes(1, 3, "c"));
    expect(written).toEqual([]); // 进帧只入 pending，未到合批时机
    await nextFrame();
    expect(written).toEqual(["abc"]);
  });

  it("控制帧不参与合并、按原顺序落断开态", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "live-2", workbenchId: "wb-other" });
    const paneId = pane.panes.value[0].id;
    pane.mountPane(paneId, document.createElement("div"));
    pane.acceptFrame("live-2", frameBytes(1, 1, "before"));
    pane.acceptFrame("live-2", frameBytes(2, 2, "ssh-session-exited"));
    pane.acceptFrame("live-2", frameBytes(1, 3, "after"));
    await nextFrame();
    expect(written).toEqual(["before", "after"]);
    const entry = pane.panes.value.find((item) => item.id === paneId);
    expect(entry?.state).toBe("closed");
    expect(entry?.error).toBe("exited");
  });

  it("已绑定窗格替换会话后，旧 sessionId 的帧不再路由、新 sessionId 命中", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "old-s", workbenchId: "wb-other" });
    const paneId = pane.panes.value[0].id;
    pane.mountPane(paneId, document.createElement("div"));
    pane.acceptFrame("old-s", frameBytes(1, 1, "old"));
    await nextFrame();
    expect(written).toEqual(["old"]);
    await pane.openPicker(paneId);
    await pane.attachPane({ sessionId: "new-s", workbenchId: "wb-other" });
    pane.acceptFrame("old-s", frameBytes(1, 2, "stale"));
    pane.acceptFrame("new-s", frameBytes(1, 1, "new"));
    await nextFrame();
    expect(written).toEqual(["old", "new"]);
  });

  it("挂载前 pending 超过条数上限：丢最旧并推进游标，挂载后从剩余最早帧继续落屏", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "flood", workbenchId: "wb-other" });
    const paneId = pane.panes.value[0].id;
    // 4097 帧：上限 4096，最旧的 seq=1 被丢弃，lastSequence 推进到 1。
    for (let seq = 1; seq <= 4097; seq += 1) pane.acceptFrame("flood", frameBytes(1, seq, `${seq}|`));
    pane.mountPane(paneId, document.createElement("div"));
    expect(written.length).toBe(1);
    expect(written[0].startsWith("2|")).toBe(true);
    expect(written[0].endsWith("4097|")).toBe(true);
    expect(written[0].split("|").length - 1).toBe(4096);
  });

  it("挂载前整段回放 601 帧（后端 2 MiB 环形缓冲实测帧数）全部保留、不触发裁剪", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "replay", workbenchId: "wb-other" });
    const paneId = pane.panes.value[0].id;
    for (let seq = 1; seq <= 601; seq += 1) pane.acceptFrame("replay", frameBytes(1, seq, `${seq}|`));
    pane.mountPane(paneId, document.createElement("div"));
    expect(written.length).toBe(1);
    expect(written[0].startsWith("1|")).toBe(true);
    expect(written[0].endsWith("601|")).toBe(true);
    expect(written[0].split("|").length - 1).toBe(601);
  });

  it("相邻控制帧各自独立落账，不拼成一段状态文本", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "ctrl", workbenchId: "wb-other" });
    const paneId = pane.panes.value[0].id;
    pane.mountPane(paneId, document.createElement("div"));
    pane.acceptFrame("ctrl", frameBytes(1, 1, "before"));
    pane.acceptFrame("ctrl", frameBytes(2, 2, "ssh-session-exited"));
    pane.acceptFrame("ctrl", frameBytes(2, 3, "ssh-session-killed"));
    pane.acceptFrame("ctrl", frameBytes(1, 4, "after"));
    await nextFrame();
    expect(written).toEqual(["before", "after"]);
    const entry = pane.panes.value.find((item) => item.id === paneId);
    expect(entry?.state).toBe("closed");
    // 后到的控制帧单独解码落账：error 应为 killed 的语义，而非两段状态拼接。
    expect(entry?.error).toBe("killed");
  });

  it("已绑定到其他窗格的会话不出现在选择器候选里", async () => {
    const { deps } = makePanes({
      sessions: [
        { sessionId: "s1", connected: true, workbenchId: "wb-other" },
        { sessionId: "s2", connected: true, workbenchId: "wb-other" },
      ],
    });
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "s1", workbenchId: "wb-other" });
    pane.addEmptyPanes(1);
    const emptyPaneId = pane.panes.value.find((entry) => entry.state === "empty")?.id ?? "";
    await pane.openPicker(emptyPaneId);
    expect(pane.pickRows.value.map((row) => row.sessionId)).toEqual(["s2"]);
  });

  it("选择器并发请求只采用最新一次的回包", async () => {
    let releaseFirst: ((value: { sessions: unknown[] }) => void) | undefined;
    let listCalls = 0;
    const invoke = vi.fn((method: string) => {
      if (method !== "ssh/sessions/list") return Promise.resolve({});
      listCalls += 1;
      if (listCalls === 1) {
        return new Promise<{ sessions: unknown[] }>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve({ sessions: [{ sessionId: "fresh", connected: true, workbenchId: "wb-other" }] });
    });
    const { deps } = makePanes({ invoke });
    const pane = useSplitPanes(deps);
    const first = pane.openPicker(null);
    const second = pane.openPicker(null);
    await second;
    expect(pane.pickRows.value.map((row) => row.sessionId)).toEqual(["fresh"]);
    releaseFirst?.({ sessions: [{ sessionId: "stale", connected: true, workbenchId: "wb-other" }] });
    await first;
    expect(pane.pickRows.value.map((row) => row.sessionId)).toEqual(["fresh"]);
  });

  it("closePane 后该会话的帧不再进入（索引已摘除）", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "gone-s", workbenchId: "wb-other" });
    const paneId = pane.panes.value[0].id;
    pane.mountPane(paneId, document.createElement("div"));
    pane.closePane(paneId);
    pane.acceptFrame("gone-s", frameBytes(1, 1, "should-not-write"));
    await nextFrame();
    expect(written).toEqual([]);
  });

  it("addPane 新开的副屏会话已登记索引，挂载后帧可路由", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.addPane();
    const entry = pane.panes.value[0];
    pane.mountPane(entry.id, document.createElement("div"));
    pane.acceptFrame(entry.sessionId, frameBytes(1, 1, "hello"));
    await nextFrame();
    expect(written).toEqual(["hello"]);
  });

  it("openConnectionPanes 开的窗格同样登记进索引", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.openConnectionPanes([{ id: "c1", name: "host-1" }]);
    const entry = pane.panes.value[0];
    pane.mountPane(entry.id, document.createElement("div"));
    pane.acceptFrame(entry.sessionId, frameBytes(1, 1, "group"));
    await nextFrame();
    expect(written).toEqual(["group"]);
  });
});
