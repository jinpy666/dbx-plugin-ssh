// 远端 shell 历史导入的纯逻辑回归：tail 多取一行丢半条、时间戳合并与实时值
// 优先（拒绝超前时钟）、容量与变更判定（环满时只换条目不增长度也要落盘）。
import { describe, expect, it } from "vitest";
import {
  REMOTE_HISTORY_FETCH_LIMIT,
  prepareRemoteShellHistoryMerge,
  remoteShellHistoryFetchCommand,
} from "./remoteShellHistory";

function prepare(output: string, overrides: Partial<Parameters<typeof prepareRemoteShellHistoryMerge>[0]> = {}) {
  return prepareRemoteShellHistoryMerge({
    output,
    limit: 100,
    currentCommands: [],
    currentTimes: {},
    now: 1_700_000_100_000,
    ...overrides,
  });
}

describe("remoteShellHistoryFetchCommand", () => {
  it("fetches one extra line so tail truncation never imports a half command", () => {
    const command = remoteShellHistoryFetchCommand();
    expect(command).toContain(`tail -n ${REMOTE_HISTORY_FETCH_LIMIT + 1} `);
    expect(command).toContain("~/.bash_history");
    expect(command).toContain("~/.zsh_history");
  });
});

describe("prepareRemoteShellHistoryMerge", () => {
  it("merges zsh timestamps into the ring and times map", () => {
    const result = prepare(": 1700000000:0;ls -la\n: 1700000005:3;pwd\n");
    expect(result?.commands).toEqual(["pwd", "ls -la"]);
    expect(result?.times).toEqual({ "ls -la": 1700000000000, pwd: 1700000005000 });
    expect(result?.ringChanged).toBe(true);
    expect(result?.timesChanged).toBe(true);
  });

  it("drops the partial first line when tail truncated the file", () => {
    const lines = Array.from({ length: REMOTE_HISTORY_FETCH_LIMIT + 1 }, (_, i) => `cmd-${i}`);
    const result = prepare(`${lines.join("\n")}\n`, { limit: 1000 });
    // 多取一行后丢首行：cmd-0 是 tail 截断产生的半条记录候选，不能入史。
    expect(result?.commands).toContain("cmd-1");
    expect(result?.commands).not.toContain("cmd-0");
    expect(result?.commands).toHaveLength(REMOTE_HISTORY_FETCH_LIMIT);
    expect(result?.commands[0]).toBe(`cmd-${REMOTE_HISTORY_FETCH_LIMIT}`);
  });

  it("keeps live timestamps over imported ones", () => {
    const result = prepare(": 1700000000:0;pwd\n", {
      currentCommands: ["pwd"],
      currentTimes: { pwd: 1_700_000_090_000 },
    });
    expect(result?.times.pwd).toBe(1_700_000_090_000);
    expect(result?.timesChanged).toBe(false);
  });

  it("rejects imported timestamps far ahead of the local clock", () => {
    const result = prepare(": 1900000000:0;future-cmd\n");
    expect(result?.commands).toEqual(["future-cmd"]);
    expect(result?.times["future-cmd"]).toBeUndefined();
    expect(result?.timesChanged).toBe(false);
  });

  it("reports only timesChanged when a full ring keeps its commands but gains metadata", () => {
    const result = prepare(": 1700000001:0;live-a\n", {
      limit: 2,
      currentCommands: ["live-a", "live-b"],
    });
    expect(result?.commands).toEqual(["live-a", "live-b"]);
    expect(result?.ringChanged).toBe(false);
    expect(result?.timesChanged).toBe(true);
    expect(result?.times["live-a"]).toBe(1700000001000);
  });

  it("reports no changes when every imported command is already up to date", () => {
    const result = prepare(": 1700000000:0;ls -la\n", {
      currentCommands: ["ls -la"],
      currentTimes: { "ls -la": 1_700_000_000_000 },
    });
    expect(result?.commands).toEqual(["ls -la"]);
    expect(result?.ringChanged).toBe(false);
    expect(result?.timesChanged).toBe(false);
  });

  it("normalizes CRLF remote output and returns null when no command parsed", () => {
    const result = prepare(": 1700000000:0;ls -la\r\n: 1700000005:0;pwd\r\n");
    expect(result?.commands).toEqual(["pwd", "ls -la"]);
    expect(prepare("   \n\n")).toBeNull();
  });
});
