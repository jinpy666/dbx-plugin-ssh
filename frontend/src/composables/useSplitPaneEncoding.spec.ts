// @vitest-environment happy-dom
// 分屏窗格文本输入编码：非 UTF-8 连接经 encodePaneText 异步编码后再入队，广播逐端编码；
// 编码期间窗格被关闭/替换时不得把迟到字节发进旧会话。
import { describe, expect, it, vi } from "vitest";
import { useSplitPanes, type UseSplitPanesDeps } from "./useSplitPanes";

function makeDeps(overrides: Partial<UseSplitPanesDeps> = {}) {
  const invoke = vi.fn(async () => ({}));
  return {
    invoke,
    deps: {
      t: (key: string, values?: Record<string, string | number>) => (values ? `${key}:${JSON.stringify(values)}` : key),
      notify: vi.fn(),
      showError: vi.fn(),
      connectionId: () => "conn-1",
      workbenchId: () => "wb-1",
      mainSessionId: () => "main-session",
      connected: () => true,
      isSshMode: () => true,
      createPaneTerminal: () => {
        throw new Error("unused");
      },
      spawnDimensions: () => ({ cols: 80, rows: 24 }),
      enqueueInput: vi.fn(),
      invoke,
      noWrapPrefs: () => ({ enabled: false, columns: 0 }),
      warnOnMultilinePaste: () => false,
      ...overrides,
    } as unknown as UseSplitPanesDeps,
  };
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe("useSplitPanes text input encoding", () => {
  it("非 ASCII 键入走编码器；纯 ASCII 单键保持同步 UTF-8 快路径", async () => {
    const encodePaneText = vi.fn(async (id: string | undefined, text: string) => new TextEncoder().encode(`[${id}]${text}`));
    const { deps, invoke } = makeDeps({ encodePaneText });
    const enqueue = deps.enqueueInput as ReturnType<typeof vi.fn>;
    let onData: ((data: string) => void) | undefined;
    (deps as unknown as { createPaneTerminal: () => unknown }).createPaneTerminal = () => ({
      terminal: {
        options: { scrollback: 1000 }, cols: 80, rows: 24, modes: { bracketedPasteMode: false },
        parser: { registerCsiHandler: vi.fn() }, onData: (cb: (data: string) => void) => { onData = cb; },
        open: vi.fn(), dispose: vi.fn(), write: vi.fn(), writeln: vi.fn(), focus: vi.fn(),
      } as never,
      fit: { fit: vi.fn(), proposeDimensions: () => ({ cols: 80, rows: 24 }) } as never,
    });
    const pane = useSplitPanes(deps);
    await pane.addPane();
    const record = pane.panes.value[0];
    pane.mountPane(record.id, document.createElement("div"));
    onData?.("a");
    expect(encodePaneText).not.toHaveBeenCalled();
    expect(new TextDecoder().decode(enqueue.mock.calls[0][1] as Uint8Array)).toBe("a");
    onData?.("你");
    expect(encodePaneText).toHaveBeenCalledWith("conn-1", "你");
    await flush();
    expect(new TextDecoder().decode(enqueue.mock.calls[1][1] as Uint8Array)).toBe("[conn-1]你");
    expect(invoke).toHaveBeenCalledTimes(1);
    pane.disposeAll();
  });

  it("粘贴与快捷命令按窗格连接异步编码；编码期间窗格关闭则丢弃迟到字节", async () => {
    let release: ((bytes: Uint8Array) => void) | undefined;
    const encodePaneText = vi.fn((_id: string | undefined, _text: string) => new Promise<Uint8Array>((resolve) => { release = resolve; }));
    const { deps } = makeDeps({ encodePaneText });
    const enqueue = deps.enqueueInput as ReturnType<typeof vi.fn>;
    const pane = useSplitPanes(deps);
    await pane.addPane();
    const record = pane.panes.value[0];
    await pane.handlePanePaste(record.id, "中文");
    expect(encodePaneText).toHaveBeenCalledWith("conn-1", "中文");
    release?.(new Uint8Array([0xaa, 0xbb]));
    await flush();
    expect(Array.from(enqueue.mock.calls[0][1] as Uint8Array)).toEqual([0xaa, 0xbb]);
    enqueue.mockClear();
    const sent = pane.sendCommandText("部署", false);
    expect(sent).toBe(1);
    expect(encodePaneText).toHaveBeenLastCalledWith("conn-1", "部署");
    pane.closePane(record.id);
    release?.(new Uint8Array([0xcc]));
    await flush();
    expect(enqueue).not.toHaveBeenCalled();
    pane.disposeAll();
  });

  it("广播粘贴逐端编码：GBK 源窗格/同连接窗格走异步编码，UTF-8 连接窗格同步直出", async () => {
    const encodePaneText = vi.fn((id: string | undefined, text: string) => {
      const wire = `[${id}]${text}`;
      return id === "conn-1" ? Promise.resolve(new TextEncoder().encode(wire)) : new TextEncoder().encode(wire);
    });
    const { deps } = makeDeps({ encodePaneText });
    const enqueue = deps.enqueueInput as ReturnType<typeof vi.fn>;
    const sendInputToMain = vi.fn();
    Object.assign(deps, { sendInputToMain, mainBracketedPasteMode: () => false });
    const pane = useSplitPanes(deps);
    await pane.addPanes(2);
    await pane.openConnectionPanes([{ id: "conn-2" }]);
    const records = pane.panes.value;
    pane.toggleBroadcastInput();
    await pane.handlePanePaste(records[0].id, "中文");
    await flush();
    const lastBySession = (sessionId: string) => {
      const calls = enqueue.mock.calls.filter((call) => call[0] === sessionId);
      return new TextDecoder().decode(calls.at(-1)?.[1] as Uint8Array);
    };
    expect(lastBySession(records[0].sessionId)).toBe("[conn-1]中文");
    expect(lastBySession(records[1].sessionId)).toBe("[conn-1]中文");
    expect(lastBySession(records[2].sessionId)).toBe("[conn-2]中文");
    expect(new TextDecoder().decode(sendInputToMain.mock.calls[0][0] as Uint8Array)).toBe("[conn-1]中文");
    enqueue.mockClear();
    pane.broadcastInputFromMain(new TextEncoder().encode("主"), undefined, "主");
    await flush();
    expect(lastBySession(records[0].sessionId)).toBe("[conn-1]主");
    expect(lastBySession(records[1].sessionId)).toBe("[conn-1]主");
    expect(lastBySession(records[2].sessionId)).toBe("[conn-2]主");
    pane.disposeAll();
  });
});