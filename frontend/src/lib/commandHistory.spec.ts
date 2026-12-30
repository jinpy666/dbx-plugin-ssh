import { describe, expect, it } from "vitest";
import {
  isPersistableCommand,
  mergeShellHistory,
  mergeShellHistoryEntries,
  parseShellHistoryEntries,
  parseShellHistoryText,
  persistableCommandHistoryBuckets,
  pruneHistoryCountsBuckets,
  pushCommandHistory,
  recordHistoryCount,
  sanitizeCommandHistoryBuckets,
  sanitizeCommandHistoryLimit,
  sanitizeHistoryCounts,
  sanitizeHistoryCountsBuckets,
  stripTruncatedShellHead,
  trimCommandHistoryBuckets,
  trimHistoryCountsBuckets,
} from "./commandHistory";

describe("command history", () => {
  it("keeps multiline commands intact for in-session reruns", () => {
    const command = ["llamafactory-cli api \\", "--model_name_or_path ~/.cache/modelscope/hub/models/Qwen/Qwen3/"].join("\n");
    expect(pushCommandHistory([], command)).toEqual([command]);
  });
});

describe("parseShellHistoryText", () => {
  it("keeps plain bash history lines in file order (oldest on top)", () => {
    expect(parseShellHistoryText("ls -la\nkubectl get pods\n")).toEqual(["ls -la", "kubectl get pods"]);
  });

  it("strips zsh EXTENDED_HISTORY metadata prefixes", () => {
    expect(parseShellHistoryText(": 1700000000:0;vim /etc/nginx.conf\n: 1700000005:3;systemctl restart nginx")).toEqual([
      "vim /etc/nginx.conf",
      "systemctl restart nginx",
    ]);
  });

  it("joins backslash continuation lines into one command", () => {
    expect(parseShellHistoryText("tail -n 100 /var/log/syslog \\\n  | grep -i error\ndone-cmd")).toEqual([
      "tail -n 100 /var/log/syslog   | grep -i error",
      "done-cmd",
    ]);
  });

  it("keeps literal double-backslash tails and drops empty lines", () => {
    expect(parseShellHistoryText('echo "path\\\\" \n\n   \nnext')).toEqual(['echo "path\\\\"', "next"]);
  });
});

describe("parseShellHistoryEntries (历史文件自带的时间戳)", () => {
  it("carries zsh EXTENDED_HISTORY seconds into milliseconds", () => {
    expect(parseShellHistoryEntries(": 1700000000:0;ls -la\n: 1700000005:3;systemctl restart nginx")).toEqual([
      { command: "ls -la", ts: 1700000000000 },
      { command: "systemctl restart nginx", ts: 1700000005000 },
    ]);
  });

  it("attaches bash HISTTIMEFORMAT `#epoch` lines to the next command", () => {
    const raw = "#1700000000\nvim /etc/hosts\n#1700000100\nssh db1";
    expect(parseShellHistoryEntries(raw)).toEqual([
      { command: "vim /etc/hosts", ts: 1700000000000 },
      { command: "ssh db1", ts: 1700000100000 },
    ]);
  });

  it("keeps the first physical line's timestamp on backslash continuations", () => {
    const raw = ": 1700000000:0;tail -n 100 /var/log/syslog \\\n  | grep -i error";
    expect(parseShellHistoryEntries(raw)).toEqual([
      { command: "tail -n 100 /var/log/syslog   | grep -i error", ts: 1700000000000 },
    ]);
  });

  it("leaves ts null for plain history files without timestamps", () => {
    expect(parseShellHistoryEntries("ls\n\npwd")).toEqual([
      { command: "ls", ts: null },
      { command: "pwd", ts: null },
    ]);
  });
});

describe("mergeShellHistoryEntries", () => {
  it("returns ring and time mapping together, newest remote commands at the front of the appended tail", () => {
    const merged = mergeShellHistoryEntries(
      ["git status"],
      [
        { command: "old-cmd", ts: 1000 },
        { command: "newer-cmd", ts: 2000 },
      ],
    );
    expect(merged.commands).toEqual(["git status", "newer-cmd", "old-cmd"]);
    expect(merged.times).toEqual({ "old-cmd": 1000, "newer-cmd": 2000 });
  });

  it("still reports timestamps for commands already in the ring (caller fills missing fields)", () => {
    const merged = mergeShellHistoryEntries(["old-cmd"], [{ command: "old-cmd", ts: 1000 }]);
    expect(merged.commands).toEqual(["old-cmd"]);
    expect(merged.times).toEqual({ "old-cmd": 1000 });
  });

  it("drops timestamps of commands truncated out of the ring and of unfiltered junk", () => {
    const merged = mergeShellHistoryEntries(
      ["keep"],
      [
        { command: "x".repeat(250), ts: 5 },
        { command: "mysql -u root --password=hunter2", ts: 6 },
        { command: "older", ts: 1 },
        { command: "newest", ts: 2 },
      ],
      2,
    );
    // 环容量 2：keep + newest 存续，older 被截掉，其时间不落盘。
    expect(merged.commands).toEqual(["keep", "newest"]);
    expect(merged.times).toEqual({ newest: 2 });
  });
});

describe("stripTruncatedShellHead (tail 截断后的首部清理)", () => {
  it("drops the first physical line so a truncated command never imports as complete", () => {
    expect(stripTruncatedShellHead(["first", "second", "third"])).toEqual(["second", "third"]);
    expect(stripTruncatedShellHead([])).toEqual([]);
  });

  it("drops the whole logical command when the first line starts a backslash continuation", () => {
    // 首行 `cmd \` 属于被截断的多行命令；后续物理行单独看像合法命令，必须一起丢。
    expect(stripTruncatedShellHead(["cmd \\", "  --flag", "next-cmd"])).toEqual(["next-cmd"]);
    expect(stripTruncatedShellHead(["cmd \\", "  a \\", "  b", "next-cmd"])).toEqual(["next-cmd"]);
  });

  it("keeps literal double-backslash heads (not a continuation) from swallowing extra lines", () => {
    expect(stripTruncatedShellHead(["echo path\\\\", "next-cmd"])).toEqual(["next-cmd"]);
  });
});

describe("mergeShellHistory", () => {
  it("appends unseen remote history after the session ring, newest of the two at the front", () => {
    const merged = mergeShellHistory(["git status"], ["old-cmd", "newer-cmd"]);
    expect(merged).toEqual(["git status", "newer-cmd", "old-cmd"]);
  });

  it("skips commands already in the ring, secrets and over-long lines", () => {
    const secret = "mysql -u root --password=hunter2";
    const merged = mergeShellHistory(["git status", "old-cmd"], ["old-cmd", secret, "x".repeat(250), "keep-me"]);
    // keep-me 是远端补充,插在环尾(更旧端)。
    expect(merged).toEqual(["git status", "old-cmd", "keep-me"]);
  });

  it("caps the merged ring at the limit", () => {
    const current = ["a", "b"];
    const remote = Array.from({ length: 120 }, (_, i) => `remote-${i}`);
    const merged = mergeShellHistory(current, remote, 100);
    expect(merged).toHaveLength(100);
    expect(merged[0]).toBe("a");
    // 远端补充按新旧插在环尾:最旧的被截掉(122 条截到 100,丢 r0..r21)。
    expect(merged[99]).toBe("remote-22");
  });
});

describe("sanitizeCommandHistoryBuckets", () => {
  it("migrates the legacy global ring into the legacy scope", () => {
    expect(sanitizeCommandHistoryBuckets(["echo a", "echo b"], { legacyScope: "local" })).toEqual({ local: ["echo a", "echo b"] });
  });

  it("drops junk and empty legacy rings", () => {
    expect(sanitizeCommandHistoryBuckets(null, { legacyScope: "local" })).toEqual({});
    expect(sanitizeCommandHistoryBuckets("not an array", { legacyScope: "local" })).toEqual({});
    expect(sanitizeCommandHistoryBuckets(["", "   "], { legacyScope: "local" })).toEqual({});
  });

  it("sanitizes each scope bucket independently", () => {
    const raw = {
      "conn-1": ["kubectl get pods", "x".repeat(250)],
      "conn-2": "junk",
      "": ["dropped-empty-scope"],
    };
    expect(sanitizeCommandHistoryBuckets(raw, { legacyScope: "local" })).toEqual({ "conn-1": ["kubectl get pods"] });
  });
});

describe("persistableCommandHistoryBuckets", () => {
  it("filters secret-like and over-long commands per bucket and drops empty buckets", () => {
    const secret = "mysql -u root --password=hunter2";
    const buckets = {
      "conn-1": ["keep-me", secret, "x".repeat(250)],
      "conn-2": [secret],
    };
    expect(persistableCommandHistoryBuckets(buckets)).toEqual({ "conn-1": ["keep-me"] });
  });

  it("rejects the tightened credential shapes (flag form, PEM, URL creds, sshpass, bearer)", () => {
    // 旗标形态（--token=xxx、行尾裸词）不带冒号也要拦；裸 -p 不在词表，放行。
    expect(isPersistableCommand("login --token")).toBe(false);
    expect(isPersistableCommand("backup --token=abc123")).toBe(false);
    expect(isPersistableCommand("mysql -u root --passwd")).toBe(false);
    expect(isPersistableCommand("mysql -u root -p")).toBe(true); // 裸 -p 不在旗标词表，放行
    expect(isPersistableCommand("openssl req --auth-key")).toBe(false);
    expect(isPersistableCommand("sshpass -p secret ssh root@h")).toBe(false);
    // PEM 私钥头 / URL 内嵌凭据 / bearer / 供应商密钥前缀。
    expect(isPersistableCommand("echo -----begin openssh private key-----")).toBe(false);
    expect(isPersistableCommand("psql postgres://u:p@host/db")).toBe(false);
    expect(isPersistableCommand("curl -H 'Authorization: Bearer abc' https://x")).toBe(false);
    expect(isPersistableCommand("slurry tskey-abc123def456 check")).toBe(false);
    expect(isPersistableCommand("docker ps -a")).toBe(true);
  });
});

// —— 历史条数可配置（issue #192）：环上限归一化 + 收紧时逐桶裁剪 + 环/合并
// 按上限截断。默认保持 100（COMMAND_HISTORY_LIMIT）不变。
describe("sanitizeCommandHistoryLimit (issue #192)", () => {
  it("defaults to 100 on garbage input", () => {
    expect(sanitizeCommandHistoryLimit(undefined)).toBe(100);
    expect(sanitizeCommandHistoryLimit(null)).toBe(100);
    expect(sanitizeCommandHistoryLimit("abc")).toBe(100);
    expect(sanitizeCommandHistoryLimit(Number.NaN)).toBe(100);
  });

  it("accepts numeric strings and clamps to the configured bounds", () => {
    expect(sanitizeCommandHistoryLimit("250")).toBe(250);
    expect(sanitizeCommandHistoryLimit(500)).toBe(500);
    expect(sanitizeCommandHistoryLimit(3)).toBe(10);
    expect(sanitizeCommandHistoryLimit("0")).toBe(10);
    expect(sanitizeCommandHistoryLimit(99999)).toBe(1000);
    expect(sanitizeCommandHistoryLimit(12.9)).toBe(12);
  });
});

describe("trimCommandHistoryBuckets (issue #192)", () => {
  it("trims each bucket to the new limit from the oldest tail and drops emptied buckets", () => {
    const buckets = {
      "conn-1": ["newest", "mid", "oldest"],
      "conn-2": ["only"],
    };
    expect(trimCommandHistoryBuckets(buckets, 2)).toEqual({ "conn-1": ["newest", "mid"], "conn-2": ["only"] });
    expect(trimCommandHistoryBuckets(buckets, 0)).toEqual({});
  });

  it("leaves buckets untouched when the limit grows", () => {
    const buckets = { "conn-1": ["a", "b"] };
    expect(trimCommandHistoryBuckets(buckets, 100)).toEqual(buckets);
  });
});

describe("configurable limit threading (issue #192)", () => {
  it("pushCommandHistory truncates to the configured limit", () => {
    const history = pushCommandHistory(["b", "a"], "c", 2);
    expect(history).toEqual(["c", "b"]);
  });

  it("sanitizeCommandHistoryBuckets truncates hydrated buckets to the configured limit", () => {
    const raw = { "conn-1": ["a", "b", "c"] };
    expect(sanitizeCommandHistoryBuckets(raw, { legacyScope: "local" }, 2)).toEqual({ "conn-1": ["a", "b"] });
  });

  it("mergeShellHistory truncates the merged ring to the configured limit", () => {
    // shellLines 旧→新；合并后新命令靠前（["z", "c", "b", "a"]），截断丢最旧的 "a"。
    const merged = mergeShellHistory(["z"], ["a", "b", "c"], 3);
    expect(merged).toEqual(["z", "c", "b"]);
  });
});

// —— 命令使用频次（吸收 dbx-plugin-remotex 0.1.9，对标 motty Entry.Count）：
// 按作用域分桶，面板 ×N 徽标与建议排序共用。wire 形态与时间映射一致。
describe("history usage counts", () => {
  it("records counts, sanitizes legacy buckets and trims to live rings", () => {
    const counts = recordHistoryCount(recordHistoryCount({}, "ls"), "ls");
    expect(counts).toEqual({ ls: 2 });
    const buckets = sanitizeHistoryCountsBuckets({ c1: [{ c: "ls", n: 3 }, { c: "bad", n: 0 }] }, { legacyScope: "local" });
    expect(buckets).toEqual({ c1: { ls: 3 } });
    expect(pruneHistoryCountsBuckets(buckets, { c1: ["ls"] })).toEqual({ c1: [{ c: "ls", n: 3 }] });
    expect(trimHistoryCountsBuckets(buckets, { c1: [] })).toEqual({});
  });

  it("migrates legacy wire arrays into the legacy scope and keeps the highest counts", () => {
    expect(sanitizeHistoryCountsBuckets([{ c: "ls", n: 2 }], { legacyScope: "local" })).toEqual({ local: { ls: 2 } });
    expect(sanitizeHistoryCounts([{ c: "a", n: 1 }, { c: "b", n: 5 }, { c: "c", n: 3 }], 2)).toEqual({ b: 5, c: 3 });
    expect(sanitizeHistoryCounts("junk", 2)).toEqual({});
    expect(recordHistoryCount({ ls: 1 }, "   ")).toEqual({ ls: 1 });
  });
});
