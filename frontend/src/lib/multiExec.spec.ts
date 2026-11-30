import { describe, expect, it } from "vitest";
import { commandTooLong, formatExecDuration, summarizeRuns, type MultiExecResult } from "./multiExec";

describe("commandTooLong", () => {
  it("counts UTF-8 bytes", () => {
    expect(commandTooLong("uptime")).toBe(false);
    expect(commandTooLong("a".repeat(8192))).toBe(false);
    expect(commandTooLong("a".repeat(8193))).toBe(true);
    // 中文 3 字节：2731 个字符 = 8193 字节。
    expect(commandTooLong("中".repeat(2731))).toBe(true);
  });
});

describe("summarizeRuns", () => {
  it("counts successes and failures", () => {
    const result: MultiExecResult = {
      runs: [
        { connectionId: "a", success: true, durationMs: 1 },
        { connectionId: "b", success: false, durationMs: 2, error: "no session" },
      ],
      stoppedEarly: false,
    };
    expect(summarizeRuns(result)).toEqual({ ok: 1, failed: 1 });
    expect(summarizeRuns(null)).toEqual({ ok: 0, failed: 0 });
  });
});

describe("formatExecDuration", () => {
  it("formats milliseconds, seconds and minutes", () => {
    expect(formatExecDuration(12)).toBe("12ms");
    expect(formatExecDuration(1500)).toBe("1.5s");
    expect(formatExecDuration(65_000)).toBe("1m 5s");
  });
});
