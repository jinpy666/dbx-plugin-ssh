import { afterEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { createTerminalShellSniffer } from "./shellSniff";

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
