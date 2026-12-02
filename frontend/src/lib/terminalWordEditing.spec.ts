import { describe, expect, it } from "vitest";
import {
  LineTrustTracker,
  readTerminalEchoBeforeCursor,
  readTerminalPromptSlice,
  terminalWordEditingInput,
  wordEditingLineUntrusted,
  type TerminalEchoReaderLike,
} from "./terminalWordEditing";

const event = (key: string, patch = {}) => ({
  type: "keydown", key, altKey: true, ctrlKey: false, metaKey: false,
  shiftKey: false, isComposing: false, keyCode: 0,
  getModifierState: () => false, ...patch,
});
const options = { enabled: true, alternateActive: false, hotkeyMatched: false };

describe("Alt/Option word editing", () => {
  it.each([
    ["ArrowLeft", "\x1bb"], ["ArrowRight", "\x1bf"],
    ["Backspace", "\x1b\x7f"], ["Delete", "\x1bd"],
  ])("maps %s, including key repeats", (key, bytes) => {
    expect(terminalWordEditingInput(event(key), options)).toBe(bytes);
    expect(terminalWordEditingInput(event(key, { repeat: true }), options)).toBe(bytes);
  });

  it.each([
    { altKey: false }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true },
    { isComposing: true }, { keyCode: 229 }, { type: "keyup" },
    { getModifierState: (key: string) => key === "AltGraph" },
  ])("preserves other modifiers and composition: %j", patch => {
    expect(terminalWordEditingInput(event("ArrowLeft", patch), options)).toBeUndefined();
  });

  it.each([
    { enabled: false }, { alternateActive: true }, { hotkeyMatched: true },
  ])("preserves opt-out, full-screen input and user hotkeys: %j", patch => {
    expect(terminalWordEditingInput(event("ArrowLeft"), { ...options, ...patch })).toBeUndefined();
  });

  it.each(["ArrowUp", "ArrowDown", "b", "f", "Dead", "toString"])("leaves %s untouched", key => {
    expect(terminalWordEditingInput(event(key), options)).toBeUndefined();
  });

  it("keeps stale suggestions suppressed through further typing until a new line", () => {
    for (const data of ["\x1bb", "\x1bf", "\x1b\x7f", "\x1bd"]) {
      expect(wordEditingLineUntrusted(false, data)).toBe(true);
    }
    for (const data of ["x", "\x7f", "\t", "\x1b[C"]) {
      expect(wordEditingLineUntrusted(true, data)).toBe(true);
    }
    for (const data of ["\r", "\n", "\x03"]) {
      expect(wordEditingLineUntrusted(true, data)).toBe(false);
    }
    expect(wordEditingLineUntrusted(false, "x")).toBe(false);
  });

  it("marks shell-owned line rewrites as untrusted on their own", () => {
    // Tab（shell 自己的补全）、Ctrl+W/A/E/R、方向键/Home/End/历史序列都会
    // 让增量模型与真实行失步；此后普通键入不得把它重新变成可信。
    for (const data of ["\t", "\x17", "\x01", "\x05", "\x12"]) {
      expect(wordEditingLineUntrusted(false, data)).toBe(true);
    }
    for (const data of ["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\x1b[H", "\x1b[F", "\x1bOH", "\x1b[3~"]) {
      expect(wordEditingLineUntrusted(false, data)).toBe(true);
    }
    // 序列被拆包：末尾残留 ESC / CSI / SS3 起始符同样不可追踪。
    for (const data of ["\x1b", "\x1b[", "\x1b[1", "\x1bO"]) {
      expect(wordEditingLineUntrusted(false, data)).toBe(true);
    }
    // 多字节块内嵌控制序列同样命中。
    expect(wordEditingLineUntrusted(false, "ab\x17")).toBe(true);
  });

  it("keeps ordinary typing trusted and resets only on a new line", () => {
    expect(wordEditingLineUntrusted(false, "abc")).toBe(false);
    expect(wordEditingLineUntrusted(false, "/opt/aa")).toBe(false);
    // 键入不解除不可信：只有回车/Ctrl+C 开新行才恢复。
    expect(wordEditingLineUntrusted(true, "abc")).toBe(true);
    expect(wordEditingLineUntrusted(true, "\r")).toBe(false);
  });
});

function fakeTerminal(
  rows: Array<{ cells: Array<{ chars: string; width?: number }>; isWrapped?: boolean }>,
  cursorRow: number,
  cursorX: number,
  cols = 40,
): TerminalEchoReaderLike {
  return {
    cols,
    buffer: {
      active: {
        type: "normal",
        cursorX,
        cursorY: cursorRow,
        viewportY: 0,
        baseY: 0,
        getLine: (y: number) => {
          const row = rows[y];
          if (!row) return undefined;
          return {
            isWrapped: Boolean(row.isWrapped),
            getCell: (x: number) => {
              const cell = row.cells[x];
              return { getChars: () => cell?.chars ?? "", getWidth: () => cell?.width ?? 1 };
            },
          };
        },
      },
    },
  };
}

function asciiCells(text: string, cols = 40): Array<{ chars: string; width: number }> {
  return Array.from({ length: cols }, (_, i) => ({
    chars: i < text.length ? text[i]! : "",
    width: 1,
  }));
}

describe("LineTrustTracker & readTerminalPromptSlice (#347)", () => {
  it("recovers trust when ↑ recalled command is erased back to the empty prompt", () => {
    const tracker = new LineTrustTracker();
    const emptyPrompt = { before: "PS C:\\Users\\Debug> ", afterTrimmed: "" };

    // 1) 空提示符下按 ↑ 召回历史命令：快照空提示符并进入不可信态。
    expect(tracker.onInput("\x1b[A", "", emptyPrompt)).toBe(true);
    expect(tracker.untrusted).toBe(true);

    // 2) 远端回显 "docker ps"：光标行非空，保持不可信。
    expect(
      tracker.tryRecoverOnSettle(tracker.inputEpoch, {
        before: "PS C:\\Users\\Debug> docker ps",
        afterTrimmed: "",
      }),
    ).toBeNull();
    expect(tracker.untrusted).toBe(true);

    // 3) 仅退格 1 次（本地模型虽为空串，但屏幕仍有 "docker p"）：绝不误恢复。
    tracker.onInput("\x7f", "", { before: "PS C:\\Users\\Debug> docker ps", afterTrimmed: "" });
    expect(
      tracker.tryRecoverOnSettle(tracker.inputEpoch, {
        before: "PS C:\\Users\\Debug> docker p",
        afterTrimmed: "",
      }),
    ).toBeNull();
    expect(tracker.untrusted).toBe(true);

    // 4) 继续退格删空整行且回显落定：自动恢复可信态，后续键入 apt 正常触发补全。
    tracker.onInput("\x7f".repeat(8), "", { before: "PS C:\\Users\\Debug> docker p", afterTrimmed: "" });
    expect(tracker.tryRecoverOnSettle(tracker.inputEpoch, emptyPrompt)).toBe("");
    expect(tracker.untrusted).toBe(false);

    expect(tracker.onInput("a", "", emptyPrompt)).toBe(false);
    expect(tracker.untrusted).toBe(false);
  });

  it("does not falsely recover on Home / Ctrl+A when recalled text sits after cursor", () => {
    const tracker = new LineTrustTracker();
    const emptyPrompt = { before: "user@host:~$ ", afterTrimmed: "" };

    tracker.onInput("\x1b[A", "", emptyPrompt);
    tracker.onInput("\x01", "", { before: "user@host:~$ docker ps", afterTrimmed: "" });
    // 光标移回提示符末尾，但右侧仍有 "docker ps"：afterTrimmed 不匹配，拒绝恢复。
    expect(
      tracker.tryRecoverOnSettle(tracker.inputEpoch, {
        before: "user@host:~$ ",
        afterTrimmed: "docker ps",
      }),
    ).toBeNull();
    expect(tracker.untrusted).toBe(true);
  });

  it("ignores stale settle epochs while un-echoed input is still in flight over SSH", () => {
    const tracker = new LineTrustTracker();
    const emptyPrompt = { before: "user@host:~$ ", afterTrimmed: "" };

    tracker.onInput("\x1b[A", "", emptyPrompt);
    const staleEpoch = tracker.inputEpoch - 1;
    // 旧帧回显落定（尚未包含 ↑ 的服务端响应）不得提前恢复。
    expect(tracker.tryRecoverOnSettle(staleEpoch, emptyPrompt)).toBeNull();
    expect(tracker.untrusted).toBe(true);
  });

  it("recovers with the typed tail when line-clear and fresh typing coalesce in one frame", () => {
    const tracker = new LineTrustTracker();
    const emptyPrompt = { before: "$ ", afterTrimmed: "" };

    tracker.onInput("\x1b[A", "", emptyPrompt);
    // 用户按 Ctrl+U 清行后紧接敲入 "ap"，服务端合并为一帧 "$ ap" 返回。
    tracker.onInput("\x15", "", { before: "$ docker ps", afterTrimmed: "" });
    tracker.onInput("a", "", { before: "$ docker ps", afterTrimmed: "" });
    tracker.onInput("p", "a", { before: "$ docker ps", afterTrimmed: "" });

    expect(tracker.tryRecoverOnSettle(tracker.inputEpoch, { before: "$ ap", afterTrimmed: "" })).toBe("ap");
    expect(tracker.untrusted).toBe(false);
  });

  it("preserves prompt snapshot across completion accept replacements on the same line", () => {
    const tracker = new LineTrustTracker();
    const emptyPrompt = { before: "$ ", afterTrimmed: "" };

    tracker.onInput("g", "", emptyPrompt);
    // 补全接受整行回填：reset(true) 保留本行提示符快照。
    tracker.reset(true);
    // 同一行随后按 ← 进入不可信态，再删空回提示符仍能恢复。
    tracker.onInput("\x1b[D", "git checkout ", { before: "$ git checkout ", afterTrimmed: "" });
    expect(tracker.untrusted).toBe(true);
    tracker.onInput("\x15", "git checkout ", { before: "$ git checkout", afterTrimmed: " " });
    expect(tracker.tryRecoverOnSettle(tracker.inputEpoch, emptyPrompt)).toBe("");
    expect(tracker.untrusted).toBe(false);
  });

  it("normalizes wide CJK prompt cells, blank trailing cells, and wrapped command tails", () => {
    const row0 = [
      { chars: "中", width: 2 },
      { chars: "", width: 0 },
      { chars: ">", width: 1 },
      { chars: "", width: 1 }, // ConPTY 光标跳过留下的空宽格，归一化后等价空格
      { chars: "d", width: 1 },
      { chars: "o", width: 1 },
    ];
    const termEmpty = fakeTerminal([{ cells: row0.slice(0, 4) }], 0, 4, 6);
    expect(readTerminalPromptSlice(termEmpty)).toEqual({ before: "中> ", afterTrimmed: "" });

    const termHome = fakeTerminal(
      [
        { cells: row0 },
        { cells: asciiCells("cker", 6), isWrapped: true },
      ],
      0,
      4,
      6,
    );
    expect(readTerminalPromptSlice(termHome)).toEqual({ before: "中> ", afterTrimmed: "docker" });
    expect(readTerminalEchoBeforeCursor(termHome)).toBe("中>");
  });
});
