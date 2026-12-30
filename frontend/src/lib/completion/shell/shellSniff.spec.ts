import { afterEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { createEraseShellKindSniffer, createTerminalShellSniffer, detectPosixPromptLine } from "./shellSniff";

// Windows shell 提示符采样器（自 useCommandSuggestions 纯搬移）：光标行向上
// 至多 3 行找 PS/CMD 提示符；1s TTL 缓存（含 miss）。这里用最小假 terminal
// 覆盖命中/未命中/缓存/异常/非 normal buffer 五类路径。

function fakeTerminal(lines: string[], options: { cursorY?: number; baseY?: number; type?: string } = {}) {
  const cursorY = options.cursorY ?? Math.max(0, lines.length - 1);
  const term = {
    buffer: {
      active: {
        type: options.type ?? "normal",
        baseY: options.baseY ?? 0,
        cursorY,
        length: lines.length,
        getLine: (rowY: number) => ({
          translateToString: () => lines[rowY] ?? "",
        }),
      },
    },
  };
  return term as unknown as Terminal;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createTerminalShellSniffer", () => {
  it("returns null when the terminal is not mounted yet", () => {
    const sniff = createTerminalShellSniffer(() => undefined);
    expect(sniff()).toBeNull();
  });

  it("detects a PowerShell prompt on the cursor line", () => {
    const sniff = createTerminalShellSniffer(() => fakeTerminal(["PS C:\\Users\\me>"]));
    expect(sniff()).toBe("powershell");
  });

  it("detects a cmd prompt up to two rows above the cursor", () => {
    const sniff = createTerminalShellSniffer(() => fakeTerminal(["C:\\Windows\\system32>dir", "", ""], { cursorY: 2 }));
    expect(sniff()).toBe("cmd");
  });

  it("does not match a POSIX prompt", () => {
    const sniff = createTerminalShellSniffer(() => fakeTerminal(["user@host:~$ ls"]));
    expect(sniff()).toBeNull();
  });

  it("caches the result for 1s, including misses", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const getLine = vi.fn((rowY: number) => ({ translateToString: (): string => (rowY === 0 ? "C:\\tmp>" : "") }));
    const term = {
      buffer: { active: { type: "normal", baseY: 0, cursorY: 0, length: 1, getLine } },
    } as unknown as Terminal;
    const sniff = createTerminalShellSniffer(() => term);

    expect(sniff()).toBe("cmd");
    expect(getLine).toHaveBeenCalledTimes(1);
    // TTL 内再问：直接返回缓存，不重扫 buffer。
    expect(sniff()).toBe("cmd");
    expect(getLine).toHaveBeenCalledTimes(1);
    // 过期后重扫（此时提示符已变成 POSIX）→ miss 也缓存。
    now.mockReturnValue(2_001);
    getLine.mockImplementation(() => ({ translateToString: () => "user@host:~$ " }));
    expect(sniff()).toBeNull();
    expect(getLine).toHaveBeenCalledTimes(2);
    getLine.mockImplementation(() => ({ translateToString: () => "PS C:\\>" }));
    now.mockReturnValue(2_500);
    expect(sniff()).toBeNull();
    expect(getLine).toHaveBeenCalledTimes(2);
  });

  it("returns null for the alternate buffer and when the buffer read throws", () => {
    const alt = createTerminalShellSniffer(() => fakeTerminal(["PS C:\\>"], { type: "alternate" }));
    expect(alt()).toBeNull();

    const exploding = {
      buffer: {
        active: {
          type: "normal",
          baseY: 0,
          cursorY: 0,
          length: 1,
          getLine: () => {
            throw new Error("renderer torn down");
          },
        },
      },
    } as unknown as Terminal;
    expect(createTerminalShellSniffer(() => exploding)()).toBeNull();
  });
});

describe("detectPosixPromptLine", () => {
  it("recognizes common POSIX line-editor prompts", () => {
    // WSL 默认 root 形态（issue #378 截图同款）
    expect(detectPosixPromptLine("root@DESKTOP-X:/mnt/c/Users/liyuzhen#")).toBe(true);
    expect(detectPosixPromptLine("user@host:~$ ls")).toBe(true);
    expect(detectPosixPromptLine("[root@server etc]# ")).toBe(true);
    expect(detectPosixPromptLine("➜  project git:(main)")).toBe(true);
    expect(detectPosixPromptLine("❯ ls")).toBe(true);
    expect(detectPosixPromptLine(">>> print(1)")).toBe(true);
  });

  it("does not match windows prompts or ordinary output", () => {
    expect(detectPosixPromptLine("PS C:\\Users\\me>")).toBe(false);
    expect(detectPosixPromptLine("C:\\Windows\\system32>")).toBe(false);
    // conda 提示符（Windows 采样本就 miss，posix 不得误命中 → 走程序名兜底）
    expect(detectPosixPromptLine("(base) PS C:\\Users\\me>wsl")).toBe(false);
    expect(detectPosixPromptLine("total 3")).toBe(false);
    expect(detectPosixPromptLine("")).toBe(false);
  });
});

describe("createEraseShellKindSniffer", () => {
  it("resolves POSIX prompts to Ctrl+U even when the program fallback is powershell (#378)", () => {
    // 本地 PowerShell 会话里进入 WSL：程序名兜底是 powershell（PSReadLine 的
    // Ctrl+Home/End 在 readline 里是未绑定序列，回填变追加），POSIX 提示符
    // 采样命中时必须固定走 Ctrl+U 分支（resolve 为 null）。
    const sniff = createEraseShellKindSniffer(() => fakeTerminal(["root@DESKTOP-X:/mnt/c/Users#"]), () => "powershell");
    expect(sniff()).toBeNull();
  });

  it("keeps windows kinds and the program fallback for non-POSIX screens", () => {
    const fallback = vi.fn((): "powershell" | "cmd" | null => "powershell");
    const ps = createEraseShellKindSniffer(() => fakeTerminal(["PS C:\\Users\\me>"]), fallback);
    expect(ps()).toBe("powershell");
    expect(fallback).not.toHaveBeenCalled();

    // conda 提示符两头都不命中 → 沿用程序名兜底（行为同修复前）。
    const conda = createEraseShellKindSniffer(() => fakeTerminal(["(base) PS C:\\Users\\me>"]), fallback);
    expect(conda()).toBe("powershell");
    expect(fallback).toHaveBeenCalled();

    const cmd = createEraseShellKindSniffer(() => fakeTerminal(["C:\\tmp>"]), () => "cmd");
    expect(cmd()).toBe("cmd");
  });

  it("caches the resolved kind for 1s", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const fallback = vi.fn((): "powershell" | "cmd" | null => "powershell");
    const getLine = vi.fn((rowY: number) => ({ translateToString: (): string => (rowY === 0 ? "root@host:~$ " : "") }));
    const term = {
      buffer: { active: { type: "normal", baseY: 0, cursorY: 0, length: 1, getLine } },
    } as unknown as Terminal;
    const sniff = createEraseShellKindSniffer(() => term, fallback);

    expect(sniff()).toBeNull();
    expect(getLine).toHaveBeenCalledTimes(1);
    expect(sniff()).toBeNull();
    expect(getLine).toHaveBeenCalledTimes(1);
    // 过期后重扫；此时屏幕已是 PS 提示符 → 命中 windows 分支，兜底不再被问。
    now.mockReturnValue(2_001);
    getLine.mockImplementation(() => ({ translateToString: () => "PS C:\\>" }));
    expect(sniff()).toBe("powershell");
    expect(getLine).toHaveBeenCalledTimes(2);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("falls back for alternate buffer, missing terminal, and read errors", () => {
    const fallback = vi.fn((): "powershell" | "cmd" | null => "cmd");
    expect(createEraseShellKindSniffer(() => fakeTerminal(["root@host:~$"], { type: "alternate" }), fallback)()).toBe("cmd");
    expect(createEraseShellKindSniffer(() => undefined, fallback)()).toBe("cmd");

    const exploding = {
      buffer: {
        active: {
          type: "normal",
          baseY: 0,
          cursorY: 0,
          length: 1,
          getLine: () => {
            throw new Error("renderer torn down");
          },
        },
      },
    } as unknown as Terminal;
    expect(createEraseShellKindSniffer(() => exploding, fallback)()).toBe("cmd");
  });
});
