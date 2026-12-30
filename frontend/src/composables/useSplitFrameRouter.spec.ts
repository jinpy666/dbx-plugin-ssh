// @vitest-environment happy-dom
// #369 后续优化：分屏帧路由回归——sessionId 索引（含重绑/关闭）、rAF 合批 +
// 相邻数据帧合并写、控制帧不参与合并、pending 双上限裁剪、选择器按存活会话
// 复制新会话（不再镜像原 sessionId）与并发请求竞态。
import { describe, expect, it, vi } from "vitest";
import { useSplitPanes, type UseSplitPanesDeps } from "./useSplitPanes";
import { TerminalStreamDecoder } from "../lib/terminalEncoding";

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
    await pane.attachPane({ sessionId: "live-1", connectionId: "conn-x", workbenchId: "wb-other" });
    const entry = pane.panes.value[0];
    pane.mountPane(entry.id, document.createElement("div"));
    pane.acceptFrame(entry.sessionId, frameBytes(1, 1, "a"));
    pane.acceptFrame(entry.sessionId, frameBytes(1, 2, "b"));
    pane.acceptFrame(entry.sessionId, frameBytes(1, 3, "c"));
    expect(written).toEqual([]); // 进帧只入 pending，未到合批时机
    await nextFrame();
    expect(written).toEqual(["abc"]);
  });

  it("#374 分屏落屏前经 decodeOutput 解码（GBK → UTF-8）", async () => {
    const { deps, written } = makePanes();
    deps.createOutputDecoder = () => {
      const codec = new TerminalStreamDecoder("gbk");
      return (data) => codec.decodeBytes(data);
    };
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "live-gbk", connectionId: "conn-x", workbenchId: "wb-other" });
    const entry = pane.panes.value[0];
    pane.mountPane(entry.id, document.createElement("div"));
    const data = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]); // GBK「你好」
    const payload = new Uint8Array(9 + data.length);
    payload[0] = 1;
    new DataView(payload.buffer).setBigUint64(1, 1n, false);
    payload.set(data, 9);
    pane.acceptFrame(entry.sessionId, payload);
    await nextFrame();
    expect(written).toEqual(["你好"]);
  });

  it("控制帧不参与合并、按原顺序落断开态", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "live-2", connectionId: "conn-x", workbenchId: "wb-other" });
    const entry = pane.panes.value[0];
    const sid = entry.sessionId;
    pane.mountPane(entry.id, document.createElement("div"));
    pane.acceptFrame(sid, frameBytes(1, 1, "before"));
    pane.acceptFrame(sid, frameBytes(2, 2, "ssh-session-exited"));
    pane.acceptFrame(sid, frameBytes(1, 3, "after"));
    await nextFrame();
    expect(written).toEqual(["before", "after"]);
    const closed = pane.panes.value.find((item) => item.id === entry.id);
    expect(closed?.state).toBe("closed");
    expect(closed?.error).toBe("exited");
  });

  it("相邻控制帧各自独立落账，不拼成一段状态文本", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "ctrl", connectionId: "conn-x", workbenchId: "wb-other" });
    const entry = pane.panes.value[0];
    const sid = entry.sessionId;
    pane.mountPane(entry.id, document.createElement("div"));
    pane.acceptFrame(sid, frameBytes(1, 1, "before"));
    pane.acceptFrame(sid, frameBytes(2, 2, "ssh-session-exited"));
    pane.acceptFrame(sid, frameBytes(2, 3, "ssh-session-killed"));
    pane.acceptFrame(sid, frameBytes(1, 4, "after"));
    await nextFrame();
    expect(written).toEqual(["before", "after"]);
    const closed = pane.panes.value.find((item) => item.id === entry.id);
    expect(closed?.state).toBe("closed");
    // 后到的控制帧单独解码落账：error 应为 killed 的语义，而非两段状态拼接。
    expect(closed?.error).toBe("killed");
  });

  it("已绑定窗格替换会话后，旧 sessionId 的帧不再路由、新会话帧命中", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "old-s", connectionId: "conn-x", workbenchId: "wb-other" });
    const paneId = pane.panes.value[0].id;
    const oldSid = pane.panes.value[0].sessionId;
    pane.mountPane(paneId, document.createElement("div"));
    pane.acceptFrame(oldSid, frameBytes(1, 1, "old"));
    await nextFrame();
    expect(written).toEqual(["old"]);
    await pane.openPicker(paneId);
    await pane.attachPane({ sessionId: "new-s", connectionId: "conn-x", workbenchId: "wb-other" });
    const newSid = pane.panes.value[0].sessionId;
    expect(newSid).not.toBe(oldSid);
    pane.acceptFrame(oldSid, frameBytes(1, 2, "stale"));
    pane.acceptFrame(newSid, frameBytes(1, 1, "new"));
    await nextFrame();
    expect(written).toEqual(["old", "new"]);
  });

  it("挂载前 pending 超过条数上限：丢最旧并推进游标，挂载后从剩余最早帧继续落屏", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "flood", connectionId: "conn-x", workbenchId: "wb-other" });
    const entry = pane.panes.value[0];
    // 4097 帧：上限 4096，最旧的 seq=1 被丢弃，lastSequence 推进到 1。
    for (let seq = 1; seq <= 4097; seq += 1) pane.acceptFrame(entry.sessionId, frameBytes(1, seq, `${seq}|`));
    pane.mountPane(entry.id, document.createElement("div"));
    expect(written.length).toBe(1);
    expect(written[0].startsWith("2|")).toBe(true);
    expect(written[0].endsWith("4097|")).toBe(true);
    expect(written[0].split("|").length - 1).toBe(4096);
  });

  it("#374 每个窗格独立解码器：跨连接多会话交错输出不共享流式 carry", async () => {
    const { deps, written } = makePanes();
    const factory = vi.fn((id: string) => {
      const codec = new TerminalStreamDecoder(id === "conn-gbk" ? "gbk" : "utf-8");
      return (data: Uint8Array) => codec.decodeBytes(data);
    });
    deps.createOutputDecoder = factory;
    const pane = useSplitPanes(deps);
    await pane.openConnectionPanes([
      { id: "conn-gbk", name: "gbk" },
      { id: "conn-utf8", name: "utf8" },
    ]);
    const gbkPane = pane.panes.value.find((p) => p.connectionId === "conn-gbk")!;
    const utfPane = pane.panes.value.find((p) => p.connectionId === "conn-utf8")!;
    pane.mountPane(gbkPane.id, document.createElement("div"));
    pane.mountPane(utfPane.id, document.createElement("div"));
    const rawFrame = (seq: number, bytes: number[]) => {
      const payload = new Uint8Array(9 + bytes.length);
      payload[0] = 1;
      new DataView(payload.buffer).setBigUint64(1, BigInt(seq), false);
      payload.set(bytes, 9);
      return payload;
    };
    pane.acceptFrame(gbkPane.sessionId, rawFrame(1, [0xc4]));
    pane.acceptFrame(utfPane.sessionId, frameBytes(1, 1, "X"));
    await nextFrame();
    pane.acceptFrame(gbkPane.sessionId, rawFrame(2, [0xe3]));
    await nextFrame();
    expect(factory.mock.calls.map((call) => call[0]).sort()).toEqual(["conn-gbk", "conn-utf8"]);
    expect(written.join("")).toBe("X你");
  });

  it("notifyMainDisconnected 只联动指定连接的非镜像已连接窗格", async () => {
    const { deps } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.openConnectionPanes([
      { id: "conn-a", name: "A" },
      { id: "conn-b", name: "B" },
    ]);
    pane.notifyMainDisconnected("conn-a");
    const byId = new Map(pane.panes.value.map((entry) => [entry.connectionId, entry]));
    expect(byId.get("conn-a")?.state).toBe("reconnecting");
    expect(byId.get("conn-a")?.reconnectAttempt).toBe(1);
    expect(byId.get("conn-b")?.state).toBe("connected");
    pane.disposeAll();
    expect(byId.get("conn-b")?.state).toBe("connected");
  });

  it("同窗格并发替换：过期请求只回收自己刚开的后端会话，旧会话由最新请求关闭", async () => {
    const gates = new Map<string, (value: { sessionId: string }) => void>();
    let initialOpened = false;
    const invoke = vi.fn((method: string, params?: unknown) => {
      if (method === "ssh/session/open") {
        const p = params as { reuseAuthenticatedSessionId?: string };
        if (!initialOpened) {
          initialOpened = true;
          return Promise.resolve({});
        }
        const source = p.reuseAuthenticatedSessionId ?? "";
        return new Promise<{ sessionId: string }>((resolve) => gates.set(source, resolve));
      }
      if (method === "ssh/sessions/list") {
        return Promise.resolve({
          sessions: [
            { sessionId: "src-a", connectionId: "conn-a", connected: true },
            { sessionId: "src-b", connectionId: "conn-b", connected: true },
          ],
        });
      }
      return Promise.resolve({});
    });
    const { deps } = makePanes({ invoke });
    const pane = useSplitPanes(deps);
    await pane.addPanes(1);
    const target = pane.panes.value[0];
    const oldSid = target.sessionId;
    await pane.openPicker(target.id);
    const first = pane.attachPane({ sessionId: "src-a", connectionId: "conn-a" });
    await pane.openPicker(target.id);
    const second = pane.attachPane({ sessionId: "src-b", connectionId: "conn-b" });
    gates.get("src-b")!({ sessionId: "actual-b" });
    await second;
    expect(pane.panes.value[0].sessionId).toBe("actual-b");
    expect(pane.panes.value[0].connectionId).toBe("conn-b");
    gates.get("src-a")!({ sessionId: "actual-a" });
    await first;
    const closeIds = invoke.mock.calls
      .filter((call) => call[0] === "ssh/session/close")
      .map((call) => (call[1] as { sessionId: string }).sessionId);
    expect(closeIds.filter((id) => id === oldSid)).toHaveLength(1);
    expect(closeIds).toContain("actual-a");
    expect(closeIds).not.toContain("actual-b");
    expect(pane.panes.value[0].sessionId).toBe("actual-b");
    expect(pane.panes.value[0].state).toBe("connected");
  });

  it("替换打开期间关闭窗格：返回后回收新旧两个后端会话", async () => {
    let resolveOpen: ((value: { sessionId: string }) => void) | undefined;
    let initialOpened = false;
    const invoke = vi.fn((method: string, _params?: unknown) => {
      if (method === "ssh/session/open") {
        if (!initialOpened) {
          initialOpened = true;
          return Promise.resolve({});
        }
        return new Promise<{ sessionId: string }>((resolve) => {
          resolveOpen = resolve;
        });
      }
      if (method === "ssh/sessions/list") {
        return Promise.resolve({
          sessions: [{ sessionId: "src-x", connectionId: "conn-x", connected: true }],
        });
      }
      return Promise.resolve({});
    });
    const { deps } = makePanes({ invoke });
    const pane = useSplitPanes(deps);
    await pane.addPanes(1);
    const target = pane.panes.value[0];
    const oldSid = target.sessionId;
    await pane.openPicker(target.id);
    const opening = pane.attachPane({ sessionId: "src-x", connectionId: "conn-x" });
    pane.closePane(target.id);
    resolveOpen!({ sessionId: "actual-x" });
    await opening;
    const closeIds = invoke.mock.calls
      .filter((call) => call[0] === "ssh/session/close")
      .map((call) => (call[1] as { sessionId: string }).sessionId);
    expect(closeIds).toContain(oldSid);
    expect(closeIds).toContain("actual-x");
    expect(pane.panes.value).toHaveLength(0);
  });

  it("挂载前整段回放 601 帧（后端 2 MiB 环形缓冲实测帧数）全部保留、不触发裁剪", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "replay", connectionId: "conn-x", workbenchId: "wb-other" });
    const entry = pane.panes.value[0];
    for (let seq = 1; seq <= 601; seq += 1) pane.acceptFrame(entry.sessionId, frameBytes(1, seq, `${seq}|`));
    pane.mountPane(entry.id, document.createElement("div"));
    expect(written.length).toBe(1);
    expect(written[0].startsWith("1|")).toBe(true);
    expect(written[0].endsWith("601|")).toBe(true);
    expect(written[0].split("|").length - 1).toBe(601);
  });

  it("选择器中的会话按复制新会话处理：不镜像原 sessionId，重复选择会各自开出独立会话", async () => {
    const { deps, invoke } = makePanes({
      sessions: [
        { sessionId: "s1", connectionId: "conn-a", connected: true, workbenchId: "wb-other" },
        { sessionId: "s2", connectionId: "conn-b", connected: true, workbenchId: "wb-other" },
      ],
    });
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "s1", connectionId: "conn-a", workbenchId: "wb-other" });
    pane.addEmptyPanes(1);
    const emptyPaneId = pane.panes.value.find((entry) => entry.state === "empty")?.id ?? "";
    await pane.openPicker(emptyPaneId);
    // 已绑定/本工作台会话同样可选：它们只是复制来源，不共享 sessionId。
    expect(pane.pickRows.value.map((row) => row.sessionId)).toEqual(["s1", "s2"]);
    invoke.mockClear();
    await pane.attachPane({ sessionId: "s1", connectionId: "conn-a", host: "10.0.0.1", username: "root" });
    const panes = pane.panes.value;
    expect(panes.length).toBe(2);
    expect(panes.every((entry) => entry.mirrored === false && entry.state === "connected")).toBe(true);
    expect(panes[0].sessionId).not.toBe(panes[1].sessionId);
    expect(panes[0].sessionId).not.toBe("s1");
    expect(panes[1].sessionId).not.toBe("s1");
    const methods = invoke.mock.calls.map((call) => call[0]);
    expect(methods).toContain("ssh/session/open");
    expect(methods).not.toContain("ssh/terminal/replay");
    const openCall = invoke.mock.calls.find((call) => call[0] === "ssh/session/open");
    expect(openCall?.[1]).toMatchObject({
      connectionId: "conn-a",
      workbenchId: "wb-1",
      reuseAuthenticatedTransport: true,
      reuseAuthenticatedSessionId: "s1",
    });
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
      return Promise.resolve({
        sessions: [{ sessionId: "fresh", connectionId: "conn-fresh", connected: true, workbenchId: "wb-other" }],
      });
    });
    const { deps } = makePanes({ invoke });
    const pane = useSplitPanes(deps);
    const first = pane.openPicker(null);
    const second = pane.openPicker(null);
    await second;
    expect(pane.pickRows.value.map((row) => row.sessionId)).toEqual(["fresh"]);
    releaseFirst?.({ sessions: [{ sessionId: "stale", connectionId: "conn-stale", connected: true, workbenchId: "wb-other" }] });
    await first;
    expect(pane.pickRows.value.map((row) => row.sessionId)).toEqual(["fresh"]);
  });

  it("closePane 后该会话的帧不再进入（索引已摘除）", async () => {
    const { deps, written } = makePanes();
    const pane = useSplitPanes(deps);
    await pane.attachPane({ sessionId: "gone-s", connectionId: "conn-x", workbenchId: "wb-other" });
    const entry = pane.panes.value[0];
    pane.mountPane(entry.id, document.createElement("div"));
    pane.closePane(entry.id);
    pane.acceptFrame(entry.sessionId, frameBytes(1, 1, "should-not-write"));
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