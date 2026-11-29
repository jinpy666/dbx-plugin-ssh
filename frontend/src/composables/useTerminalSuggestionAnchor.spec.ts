// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { useTerminalSuggestionAnchor } from "./useTerminalSuggestionAnchor";

// 建议浮层光标锚点（自 useCommandSuggestions 纯搬移，issue #120）：以
// .xterm-screen 为原点换算光标格；渲染器尺寸读不到时用 DOM 实测兜底，
// 都读不到则返回 null（浮层降级贴底）。这里用最小假 terminal 覆盖
// 私有尺寸与 DOM 兜底两条路径及异常收敛。

const HOST_RECT = { left: 0, top: 5 };
const SCREEN_RECT = { left: 10, top: 20, width: 640, height: 320 };

function fakeTerminal(options: { core?: boolean; rows?: boolean } = {}) {
  const screen = { getBoundingClientRect: () => SCREEN_RECT };
  const rows = { children: [{ getBoundingClientRect: () => ({ height: 20 }) }] };
  const element = {
    querySelector: (selector: string) => {
      if (selector === ".xterm-screen") return screen;
      if (selector === ".xterm-rows") return options.rows === false ? null : rows;
      return null;
    },
    getBoundingClientRect: () => SCREEN_RECT,
  };
  const term = {
    element,
    cols: 80,
    buffer: { active: { cursorX: 5, cursorY: 3, baseY: 0, viewportY: 0 } },
    ...(options.core === false
      ? {}
      : { _core: { _renderService: { dimensions: { css: { cell: { width: 8, height: 16 } } } } } }),
  };
  return term as unknown as Terminal;
}

const host = {
  getBoundingClientRect: () => HOST_RECT,
  clientHeight: 300,
} as unknown as HTMLElement;

describe("useTerminalSuggestionAnchor", () => {
  it("returns null without a terminal or host", () => {
    expect(useTerminalSuggestionAnchor({ terminal: () => undefined, getTerminalHost: () => host }).readTerminalCellFrame()).toBeNull();
    expect(
      useTerminalSuggestionAnchor({ terminal: () => fakeTerminal(), getTerminalHost: () => null }).readTerminalSuggestionAnchor(),
    ).toBeNull();
  });

  it("derives the anchor from the xterm renderer cell metrics", () => {
    const anchor = useTerminalSuggestionAnchor({ terminal: () => fakeTerminal(), getTerminalHost: () => host });
    expect(anchor.readTerminalCellFrame()).toEqual({
      originLeft: 10,
      originTop: 15,
      cellWidth: 8,
      cellHeight: 16,
      cursorX: 5,
      visibleRow: 3,
    });
    expect(anchor.readTerminalSuggestionAnchor()).toEqual({ x: 50, y: 63, cellHeight: 16, cellWidth: 8 });
    // 翻转定位的可视底界取 host 净高（让位后的高度）。
    expect(anchor.suggestionViewport.value).toEqual({ height: 300 });
  });

  it("falls back to DOM measurement when the renderer cell size is unavailable", () => {
    const anchor = useTerminalSuggestionAnchor({
      terminal: () => fakeTerminal({ core: false }),
      getTerminalHost: () => host,
    });
    // 列宽 = screen 宽 / cols = 640 / 80；行高取首个渲染行。
    const frame = anchor.readTerminalCellFrame();
    expect(frame).toMatchObject({ cellWidth: 8, cellHeight: 20 });
    expect(anchor.readTerminalSuggestionAnchor()).toEqual({ x: 50, y: 75, cellHeight: 20, cellWidth: 8 });
  });

  it("returns null when neither source can measure the cell", () => {
    const anchor = useTerminalSuggestionAnchor({
      terminal: () => fakeTerminal({ core: false, rows: false }),
      getTerminalHost: () => host,
    });
    expect(anchor.readTerminalCellFrame()).toBeNull();
    expect(anchor.readTerminalSuggestionAnchor()).toBeNull();
    // 读不到时不刷新可视底界（保持上一次值）。
    expect(anchor.suggestionViewport.value).toEqual({ height: 0 });
  });

  it("swallows buffer read failures", () => {
    const term = fakeTerminal();
    Object.defineProperty(term, "buffer", {
      get: () => {
        throw new Error("renderer torn down");
      },
    });
    const anchor = useTerminalSuggestionAnchor({ terminal: () => term, getTerminalHost: () => host });
    expect(anchor.readTerminalCellFrame()).toBeNull();
  });
});
