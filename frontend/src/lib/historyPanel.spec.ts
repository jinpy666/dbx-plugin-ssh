// historyPanel 纯逻辑单测：过滤（空 query 全量 / 模糊排序 / 子串回落 /
// 上限截断）、循环导航与越界收拢、打开门判定矩阵。
import { describe, expect, it } from "vitest";
import {
  HISTORY_META_LIMIT,
  HISTORY_PANEL_LIMIT,
  HISTORY_TIMES_LIMIT,
  bareArrowUpInvokesHistoryPanel,
  canOpenHistoryPanel,
  chooseHistoryPanelPlacement,
  integratedPromptIdleForArrowUp,
  clampHistoryPanelIndex,
  commandHistoryHotkeyPassthrough,
  decorateHistoryEntries,
  persistableHistoryMetaBuckets,
  pruneHistoryTimesBuckets,
  recordHistoryMeta,
  sanitizeHistoryMeta,
  sanitizeHistoryMetaBuckets,
  sanitizeHistoryTimesBuckets,
  filterHistoryEntries,
  filterHistoryEntriesByPrefix,
  historyInputLineUntouched,
  moveHistoryPanelIndex,
  pruneHistoryTimes,
  recordHistoryTime,
  refreshHistoryPanelState,
  relativeHistoryAge,
  resolveHistoryPanelKey,
  resolveHistoryPanelTypeAction,
  sanitizeHistoryTimes,
} from "./historyPanel";

const HISTORY = [
  "kubectl get pods -n prod",
  "tail -f /var/log/syslog",
  "docker compose up -d",
  "git status",
  "echo hello",
];

describe("filterHistoryEntriesByPrefix（Warp ↑ 前缀搜索：已输入行做种子）", () => {
  it("keeps only commands starting with the prefix, case-insensitive, in history order", () => {
    expect(filterHistoryEntriesByPrefix(["cd /var", "ls -la", "cd ~/logs", "CD other"], "cd")).toEqual(["cd /var", "cd ~/logs", "CD other"]);
    expect(filterHistoryEntriesByPrefix(HISTORY, "TAILY")).toEqual([]);
  });

  it("caps to the newest entries when matches overflow the limit", () => {
    const flood = Array.from({ length: HISTORY_PANEL_LIMIT + 10 }, (_, i) => `cmd-${i}`);
    const capped = filterHistoryEntriesByPrefix(flood, "cmd-");
    expect(capped).toHaveLength(HISTORY_PANEL_LIMIT);
    expect(capped[0]).toBe("cmd-10");
    expect(capped[capped.length - 1]).toBe("cmd-59");
  });

  it("empty prefix degrades to the full view (newest kept)", () => {
    expect(filterHistoryEntriesByPrefix(["a", "b"], "")).toEqual(["a", "b"]);
  });
});

describe("filterHistoryEntries", () => {  it("empty query returns the newest entries capped at the limit, oldest on top (shell ↑ direction)", () => {
    const expected = [...HISTORY].reverse();
    expect(filterHistoryEntries(HISTORY, "")).toEqual(expected);
    expect(filterHistoryEntries(HISTORY, "   ")).toEqual(expected);
    const long = Array.from({ length: HISTORY_PANEL_LIMIT + 10 }, (_, i) => `cmd-${i}`);
    expect(filterHistoryEntries(long, "")).toHaveLength(HISTORY_PANEL_LIMIT);
    // 取最新的 50 条(cmd-0..cmd-49,cmd-0 最新)后反转:底部是最新。
    expect(filterHistoryEntries(long, "")[0]).toBe("cmd-49");
    expect(filterHistoryEntries(long, "")[HISTORY_PANEL_LIMIT - 1]).toBe("cmd-0");
  });

  it("ranks fuzzy matches by subsequence score, most-relevant at the bottom", () => {
    const rows = filterHistoryEntries(HISTORY, "kube");
    expect(rows[0]).toBe("kubectl get pods -n prod");
  });

  it("ranks multiple fuzzy hits by score and reverses into oldest-on-top order", () => {
    // "up"：docker 的 "up" 词首+连续命中得分最高；kubectl 里 u…p 的跨段子序列
    // 次之；其余无子序列命中。输出旧上新下:相关性最高的 docker 在底部。
    expect(filterHistoryEntries(HISTORY, "up")).toEqual(["kubectl get pods -n prod", "docker compose up -d"]);
  });

  it("handles over-long queries (beyond the search length gate) via substring fallback", () => {
    const long = "kubectl get pods -n prod and a very long continuation".slice(0, 80);
    expect(filterHistoryEntries(HISTORY, long)).toEqual([]);
    expect(filterHistoryEntries([...HISTORY, `run ${long}`], long)).toEqual([`run ${long}`]);
  });

  it("returns empty for queries matching nothing", () => {
    expect(filterHistoryEntries(HISTORY, "zzzz")).toEqual([]);
  });
});

describe("moveHistoryPanelIndex / clampHistoryPanelIndex", () => {
  it("wraps around both edges", () => {
    expect(moveHistoryPanelIndex(0, -1, 3)).toBe(2);
    expect(moveHistoryPanelIndex(2, 1, 3)).toBe(0);
    expect(moveHistoryPanelIndex(1, 1, 3)).toBe(2);
  });

  it("stays at zero for an empty list", () => {
    expect(moveHistoryPanelIndex(0, 1, 0)).toBe(0);
    expect(clampHistoryPanelIndex(5, 0)).toBe(0);
  });

  it("clamps after re-filtering shrinks the list", () => {
    expect(clampHistoryPanelIndex(7, 3)).toBe(2);
    expect(clampHistoryPanelIndex(-1, 3)).toBe(0);
  });
});

describe("resolveHistoryPanelKey (shell ↑ 语义键位映射)", () => {
  it("moves within the list and stays at the oldest (top) edge instead of wrapping", () => {
    expect(resolveHistoryPanelKey("ArrowUp", 2, 3)).toEqual({ kind: "move", delta: -1 });
    expect(resolveHistoryPanelKey("ArrowDown", 0, 3)).toEqual({ kind: "move", delta: 1 });
    // 顶部是最旧一条：再 ↑ 停住（消费但不回绕到最新）。
    expect(resolveHistoryPanelKey("ArrowUp", 0, 3)).toEqual({ kind: "stay" });
  });

  it("cancels on Esc and on ↓ past the newest (bottom) entry", () => {
    expect(resolveHistoryPanelKey("Escape", 1, 3)).toEqual({ kind: "cancel" });
    expect(resolveHistoryPanelKey("ArrowDown", 2, 3)).toEqual({ kind: "cancel" });
    expect(resolveHistoryPanelKey("ArrowDown", 0, 1)).toEqual({ kind: "cancel" });
  });

  it("fills the active entry on Enter/Tab and closes when the list is empty", () => {
    expect(resolveHistoryPanelKey("Enter", 2, 3)).toEqual({ kind: "fill" });
    expect(resolveHistoryPanelKey("Tab", 0, 1)).toEqual({ kind: "fill" });
    expect(resolveHistoryPanelKey("Enter", 0, 0)).toEqual({ kind: "close" });
    expect(resolveHistoryPanelKey("Tab", 0, 0)).toEqual({ kind: "close" });
  });

  it("lets unrelated keys pass through to the shell", () => {
    expect(resolveHistoryPanelKey("a", 1, 3)).toBeNull();
    expect(resolveHistoryPanelKey("Home", 1, 3)).toBeNull();
  });
});

describe("canOpenHistoryPanel", () => {
  const open = {
    completionOpen: false,
    suggestionOpen: false,
    quickSelectOpen: false,
    searchOpen: false,
    alternateActive: false,
    commandRunning: false,
    transferBusy: false,
    interactivePromptPending: false,
  };

  it("opens when every gate is clear", () => {
    expect(canOpenHistoryPanel(open)).toBe(true);
  });

  it("is blocked while any overlay, alternate screen, running command or transfer owns the input", () => {
    for (const key of Object.keys(open) as Array<keyof typeof open>) {
      expect(canOpenHistoryPanel({ ...open, [key]: true })).toBe(false);
    }
  });

  it("does not grab ↑ while an interactive prompt is pending (#150: MFA/选择场景 ↑ 留给远端)", () => {
    expect(canOpenHistoryPanel({ ...open, interactivePromptPending: true })).toBe(false);
  });
});

describe("commandHistoryHotkeyPassthrough", () => {
  it("passes through when the master switch is off (#169: Ctrl+R 留给 readline 反向搜索)", () => {
    expect(commandHistoryHotkeyPassthrough({ enabled: false, alternateActive: false })).toBe(true);
  });

  it("passes through on the alternate screen (#108 反馈二: vim 的 Ctrl+R 是 redo，不吞键)", () => {
    expect(commandHistoryHotkeyPassthrough({ enabled: true, alternateActive: true })).toBe(true);
    expect(commandHistoryHotkeyPassthrough({ enabled: false, alternateActive: true })).toBe(true);
  });

  it("keeps swallowing with the panel enabled on the normal screen（传输占用/OTP 待答等 gate 关闭场景不透传 ^R）", () => {
    expect(commandHistoryHotkeyPassthrough({ enabled: true, alternateActive: false })).toBe(false);
  });
});

describe("bareArrowUpInvokesHistoryPanel（issue #108 反馈二：裸 ↑ 三层门）", () => {
  it("requires master switch, the dedicated invoke toggle and the idle gate all at once", () => {
    expect(bareArrowUpInvokesHistoryPanel({ masterEnabled: true, arrowUpInvokeEnabled: true, gateOpen: true })).toBe(true);
    expect(bareArrowUpInvokesHistoryPanel({ masterEnabled: false, arrowUpInvokeEnabled: true, gateOpen: true })).toBe(false);
    expect(bareArrowUpInvokesHistoryPanel({ masterEnabled: true, arrowUpInvokeEnabled: false, gateOpen: true })).toBe(false);
    expect(bareArrowUpInvokesHistoryPanel({ masterEnabled: true, arrowUpInvokeEnabled: true, gateOpen: false })).toBe(false);
  });

  it("gateOpen 参数由调用方叠入 Warp 式正向证据门（integratedPromptIdleForArrowUp）", () => {
    // gateOpen=false 即非集成/命令执行中：↑ 恒透传（堡垒机场景的最终裁决）。
    expect(bareArrowUpInvokesHistoryPanel({ masterEnabled: true, arrowUpInvokeEnabled: true, gateOpen: false })).toBe(false);
  });
});

describe("integratedPromptIdleForArrowUp（Warp 式正向证据门：集成确认 + 空闲提示符）", () => {
  it("claims ↑ only when the OSC 633 integration is installed and no command is active", () => {
    expect(integratedPromptIdleForArrowUp({ integrationInstalled: true, commandActive: false })).toBe(true);
  });

  it("never claims without integration evidence (bastion koko: hook lands in a foreign program)", () => {
    expect(integratedPromptIdleForArrowUp({ integrationInstalled: false, commandActive: false })).toBe(false);
  });

  it("never claims while a command runs (nested ssh / mysql REPL: E frame without D frame)", () => {
    expect(integratedPromptIdleForArrowUp({ integrationInstalled: true, commandActive: true })).toBe(false);
    expect(integratedPromptIdleForArrowUp({ integrationInstalled: false, commandActive: true })).toBe(false);
  });
});

describe("history times (Warp 式相对时间的数据面)", () => {
  it("sanitizeHistoryTimes keeps only well-formed entries and caps to the limit", () => {
    expect(sanitizeHistoryTimes(null)).toEqual({});
    expect(sanitizeHistoryTimes("junk")).toEqual({});
    expect(sanitizeHistoryTimes([{ c: "ls", t: 100 }, { c: "", t: 5 }, { c: "rm", t: -1 }, { c: "ok", t: "x" }, "junk", null])).toEqual({ ls: 100 });
    const flood = Array.from({ length: HISTORY_TIMES_LIMIT + 10 }, (_, i) => ({ c: `cmd-${i}`, t: i + 1 }));
    const sanitized = sanitizeHistoryTimes(flood);
    expect(Object.keys(sanitized)).toHaveLength(HISTORY_TIMES_LIMIT);
    expect(sanitized["cmd-0"]).toBeUndefined();
    expect(sanitized[`cmd-${HISTORY_TIMES_LIMIT + 9}`]).toBe(HISTORY_TIMES_LIMIT + 10);
  });

  it("recordHistoryTime upserts and evicts the oldest beyond the limit", () => {
    let times = recordHistoryTime({}, "a", 1);
    times = recordHistoryTime(times, "b", 2);
    times = recordHistoryTime(times, "a", 3);
    expect(times).toEqual({ b: 2, a: 3 });
    for (let i = 0; i < HISTORY_TIMES_LIMIT; i += 1) times = recordHistoryTime(times, `x${i}`, 10 + i);
    // 102 条裁到 100：按时间序淘汰最旧的两条（b@2、a@3）。
    expect(Object.keys(times)).toHaveLength(HISTORY_TIMES_LIMIT);
    expect(times.b).toBeUndefined();
    expect(times.a).toBeUndefined();
    expect(times.x0).toBe(10);
    expect(times.x99).toBe(109);
    expect(recordHistoryTime(times, "   ", 99)).toEqual(times);
  });

  it("evicts by execution time after imported history breaks insertion order", () => {
    // 远端导入把很旧的时间戳插到已有实时记录之后；此时按插入顺序裁会误删
    // 仍在命令环里的实时条目。
    const times = { live: 1000, "remote-old": 1, "remote-new": 2 };
    const next = recordHistoryTime(times, "new-live", 2000, 3);
    expect(next).toEqual({ live: 1000, "remote-new": 2, "new-live": 2000 });
    expect(next["remote-old"]).toBeUndefined();
  });

  it("sanitizeHistoryTimes keeps the newest timestamps regardless of array order", () => {
    expect(
      sanitizeHistoryTimes(
        [
          { c: "old", t: 1 },
          { c: "new", t: 5 },
          { c: "mid", t: 3 },
        ],
        2,
      ),
    ).toEqual({ mid: 3, new: 5 });
  });

  it("pruneHistoryTimes drops entries no longer present in the history ring", () => {
    expect(pruneHistoryTimes({ a: 1, b: 2, gone: 3 }, ["a", "b"])).toEqual([{ c: "a", t: 1 }, { c: "b", t: 2 }]);
  });

  it("decorateHistoryEntries attaches timestamps, null when unknown", () => {
    expect(decorateHistoryEntries(["ls", "cd .."], { ls: 42 })).toEqual([
      { command: "ls", ts: 42, durationMs: null, exitCode: null },
      { command: "cd ..", ts: null, durationMs: null, exitCode: null },
    ]);
  });
});

describe("history meta (批 4d 富元数据: 时长/退出码)", () => {
  it("sanitizeHistoryMeta keeps valid rows, drops invalid, caps at limit", () => {
    const meta = sanitizeHistoryMeta([
      { c: "ls -la", d: 1200, x: 0 },
      { c: "fail", x: 1 },
      { c: "timed", d: 500 },
      { c: "", d: 1 },
      { c: "norow" },
      "junk",
    ]);
    expect(meta).toEqual({
      "ls -la": { durationMs: 1200, exitCode: 0 },
      fail: { durationMs: null, exitCode: 1 },
      timed: { durationMs: 500, exitCode: null },
    });
    expect(sanitizeHistoryMeta("junk")).toEqual({});
    const flood = Array.from({ length: HISTORY_META_LIMIT + 10 }, (_, i) => ({ c: `cmd-${i}`, d: i + 1 }));
    const capped = sanitizeHistoryMeta(flood);
    expect(Object.keys(capped)).toHaveLength(HISTORY_META_LIMIT);
    expect(capped["cmd-0"]).toBeUndefined();
    expect(capped[`cmd-${HISTORY_META_LIMIT + 9}`]).toEqual({ durationMs: HISTORY_META_LIMIT + 10, exitCode: null });
  });

  it("recordHistoryMeta merges partial patches and prunes to live commands", () => {
    const live = new Set(["ls", "gone"]);
    let meta = recordHistoryMeta({}, "ls", { exitCode: 0 }, live);
    meta = recordHistoryMeta(meta, "ls", { durationMs: 300 }, live);
    meta = recordHistoryMeta(meta, "gone", { exitCode: 2 }, live);
    meta = recordHistoryMeta(meta, "unknown", { exitCode: 9 }, live);
    expect(meta).toEqual({ ls: { durationMs: 300, exitCode: 0 }, gone: { durationMs: null, exitCode: 2 } });
  });

  it("decorateHistoryEntries carries meta into panel rows", () => {
    const entries = decorateHistoryEntries(["fail"], {}, { fail: { durationMs: 1500, exitCode: 1 } });
    expect(entries).toEqual([{ command: "fail", ts: null, durationMs: 1500, exitCode: 1 }]);
  });
});

describe("relativeHistoryAge", () => {
  const now = 1_000_000_000_000;

  it("never for missing or bogus timestamps (incl. future drift)", () => {
    expect(relativeHistoryAge(null, now)).toEqual({ kind: "never" });
    expect(relativeHistoryAge(0, now)).toEqual({ kind: "never" });
    expect(relativeHistoryAge(now + 60_000, now)).toEqual({ kind: "never" });
  });

  it("buckets into just-now / minutes / hours / days", () => {
    expect(relativeHistoryAge(now - 30_000, now)).toEqual({ kind: "just-now" });
    expect(relativeHistoryAge(now - 5 * 60_000, now)).toEqual({ kind: "minutes", count: 5 });
    expect(relativeHistoryAge(now - 3 * 3_600_000, now)).toEqual({ kind: "hours", count: 3 });
    expect(relativeHistoryAge(now - 50 * 3_600_000, now)).toEqual({ kind: "days", count: 2 });
  });
});

describe("chooseHistoryPanelPlacement (Warp 版式：优先输入行上方)", () => {
  it("prefers above whenever the space there clears the chrome floor", () => {
    expect(chooseHistoryPanelPlacement(500, 17, 900)).toBe("above");
    expect(chooseHistoryPanelPlacement(200, 17, 900)).toBe("above");
  });

  it("flips below only when above cannot host the chrome (floor-based, not height-squeeze)", () => {
    // 光标贴视口顶部（如刚 clear）：上方 14px 不可用，下方充足。
    expect(chooseHistoryPanelPlacement(20, 17, 900)).toBe("below");
    // 两侧都跌破下限（矮视口）：取空间更大的一侧（面板收窄 + 内部滚动）。
    expect(chooseHistoryPanelPlacement(100, 17, 120)).toBe("above");
    // 上方 124px ≥ 下限 96：即便按旧挤压规则会翻，现在保持上方（朝向与
    // 高度挤压解耦——2026-10-04 体验反馈）。
    expect(chooseHistoryPanelPlacement(130, 17, 300)).toBe("above");
  });

  // 体验回归（#152 反馈）：光标在视口中部的刀锋线附近时，回填换行使锚点
  // 单行抖动，无迟滞的决策会随每次 ↑↓ 导航反复翻面（忽上忽下）。打开期间
  // 传入 previous 后，跌破铬层下限之前一律维持原侧。
  it("hysteresis: keeps the current side through single-row anchor jitter", () => {
    // 长命令回填使光标行 ±1（y 在 133↔150 间抖动）：两侧都远高于下限，恒保持原侧。
    expect(chooseHistoryPanelPlacement(150, 17, 300, undefined, "above")).toBe("above");
    expect(chooseHistoryPanelPlacement(133, 17, 300, undefined, "above")).toBe("above");
    expect(chooseHistoryPanelPlacement(150, 17, 300, undefined, "below")).toBe("below");
    expect(chooseHistoryPanelPlacement(133, 17, 300, undefined, "below")).toBe("below");
    // 往返扫描刀锋带：带内恒为初始侧；跌破下限仍会翻。
    for (let y = 115; y <= 200; y += 7) {
      expect(chooseHistoryPanelPlacement(y, 17, 300, undefined, "above"), `y=${y}`).toBe("above");
    }
    expect(chooseHistoryPanelPlacement(100, 17, 300, undefined, "above")).toBe("below");
  });

  it("hysteresis still flips when the current side truly cannot host the panel", () => {
    // 上侧只剩铬层以下的空间（y 贴近视口顶）且下侧严格更大 → 翻。
    expect(chooseHistoryPanelPlacement(60, 17, 300, undefined, "above")).toBe("below");
    expect(chooseHistoryPanelPlacement(20, 17, 900, undefined, "above")).toBe("below");
    // 翻到新侧后新侧成为当前侧，立即获得同样的迟滞保护（不回翻）。
    expect(chooseHistoryPanelPlacement(60, 17, 300, undefined, "below")).toBe("below");
  });

  it("viewportless input keeps the previous side (defaults to above)", () => {
    expect(chooseHistoryPanelPlacement(150, 17, 0)).toBe("above");
    expect(chooseHistoryPanelPlacement(150, 17, 0, undefined, "below")).toBe("below");
  });

  it("keeps above when the viewport is unmeasurable", () => {
    expect(chooseHistoryPanelPlacement(300, 17, 0)).toBe("above");
  });
});

describe("分桶历史档（scope = 连接 id，本地/串口固定桶）", () => {
  it("sanitizeHistoryTimesBuckets migrates the legacy flat array into the legacy scope", () => {
    expect(sanitizeHistoryTimesBuckets([{ c: "ls", t: 100 }], { legacyScope: "local" })).toEqual({ local: { ls: 100 } });
    expect(sanitizeHistoryTimesBuckets(null, { legacyScope: "local" })).toEqual({});
    expect(sanitizeHistoryTimesBuckets([{ c: "", t: 5 }], { legacyScope: "local" })).toEqual({});
  });

  it("sanitizeHistoryTimesBuckets sanitizes each scope independently", () => {
    const raw = {
      "conn-1": [{ c: "ls", t: 100 }, { c: "bad", t: -1 }],
      "conn-2": "junk",
      "": [{ c: "dropped", t: 1 }],
    };
    expect(sanitizeHistoryTimesBuckets(raw, { legacyScope: "local" })).toEqual({ "conn-1": { ls: 100 } });
  });

  it("sanitizeHistoryMetaBuckets migrates the legacy flat array into the legacy scope", () => {
    expect(sanitizeHistoryMetaBuckets([{ c: "ls", d: 12, x: 0 }], { legacyScope: "local" })).toEqual({ local: { ls: { durationMs: 12, exitCode: 0 } } });
    expect(sanitizeHistoryMetaBuckets("junk", { legacyScope: "local" })).toEqual({});
  });

  it("pruneHistoryTimesBuckets prunes each scope against its own ring and drops empty scopes", () => {
    const times = { "conn-1": { a: 1, gone: 3 }, "conn-2": { gone: 4 } };
    const rings = { "conn-1": ["a", "b"] };
    expect(pruneHistoryTimesBuckets(times, rings)).toEqual({ "conn-1": [{ c: "a", t: 1 }] });
  });

  it("persistableHistoryMetaBuckets keeps only ring-live rows per scope and drops empty scopes", () => {
    const meta = { "conn-1": { a: { durationMs: 1, exitCode: 0 }, gone: { durationMs: 2, exitCode: 1 } } };
    const rings = { "conn-1": ["a"], "conn-2": [] };
    expect(persistableHistoryMetaBuckets(meta, rings)).toEqual({ "conn-1": [{ c: "a", d: 1, x: 0 }] });
  });
});

describe("refreshHistoryPanelState（面板开启期间就地刷新）", () => {
  const base = {
    open: true,
    previousEntries: [] as Array<{ command: string; ts: number | null; durationMs: number | null; exitCode: number | null }>,
    activeIndex: 0,
    prefixMode: false,
    query: "",
    history: [] as string[],
    times: {},
    meta: {},
    inputLineUntouched: true,
  };

  it("refreshes entries in place without resetting the highlighted entry", () => {
    const result = refreshHistoryPanelState({
      ...base,
      previousEntries: [{ command: "ls -la", ts: null, durationMs: null, exitCode: null }],
      history: ["new-remote", "ls -la"],
    });
    expect(result?.entries.map((entry) => entry.command)).toEqual(["ls -la", "new-remote"]);
    expect(result?.entries[result.activeIndex].command).toBe("ls -la");
    expect(result?.shouldSyncLine).toBe(false);
  });

  it("fills the newest imported command when the panel was opened with empty history", () => {
    const result = refreshHistoryPanelState({ ...base, history: ["remote-cmd"] });
    expect(result?.entries.map((entry) => entry.command)).toEqual(["remote-cmd"]);
    expect(result?.shouldSyncLine).toBe(true);
  });

  it("does not request line sync when the user already edited the input line", () => {
    const result = refreshHistoryPanelState({ ...base, history: ["remote-cmd"], inputLineUntouched: false });
    expect(result?.shouldSyncLine).toBe(false);
  });

  it("does not overwrite a non-empty seeded prefix line when imported history arrives", () => {
    const result = refreshHistoryPanelState({ ...base, history: ["remote-cmd"], originalLineEmpty: false });
    expect(result?.shouldSyncLine).toBe(false);
  });

  it("historyInputLineUntouched requires both the line model and screen echo to match", () => {
    expect(historyInputLineUntouched("ls", "ls", null, null)).toBe(true);
    expect(historyInputLineUntouched("ls -l", "ls", "ls", "ls")).toBe(false);
    expect(historyInputLineUntouched("ls", "ls", "ls", "ls")).toBe(true);
    expect(historyInputLineUntouched("ls", "ls", "ls ", "ls")).toBe(false);
    expect(historyInputLineUntouched("ls", "ls", "anything", null)).toBe(true);
  });

  it("respects prefix mode and query when refreshing", () => {
    const result = refreshHistoryPanelState({ ...base, prefixMode: true, query: "git", history: ["git status", "ls"] });
    expect(result?.entries.map((entry) => entry.command)).toEqual(["git status"]);
  });

  it("returns null when closed and clamps to the newest entry when the highlight disappears", () => {
    expect(refreshHistoryPanelState({ ...base, open: false, history: ["ls"] })).toBeNull();
    const result = refreshHistoryPanelState({
      ...base,
      previousEntries: [{ command: "gone", ts: null, durationMs: null, exitCode: null }],
      history: ["newer", "older"],
    });
    expect(result?.entries[result.activeIndex].command).toBe("newer");
  });
});

describe("resolveHistoryPanelTypeAction (#216)", () => {
  it("typeClose enabled: any typed input closes the panel", () => {
    for (const data of ["x", "a b c", "\r", "\u007f", "\u001b[C"]) {
      expect(resolveHistoryPanelTypeAction(true, data)).toBe("close");
    }
  });

  it("typeClose disabled: printable edits filter, Enter closes", () => {
    expect(resolveHistoryPanelTypeAction(false, "x")).toBe("filter");
    expect(resolveHistoryPanelTypeAction(false, "docker ")).toBe("filter");
    expect(resolveHistoryPanelTypeAction(false, "\r")).toBe("close");
  });
});

// —— 次数徽标与检索穿 counts（吸收 dbx-plugin-remotex 0.1.9）。
describe("history panel usage counts", () => {
  it("decorates entries with usage counts", () => {
    const rows = decorateHistoryEntries(["ls", "git status"], {}, {}, { ls: 3 });
    expect(rows[0]).toMatchObject({ command: "ls", count: 3 });
    expect(rows[1]).not.toHaveProperty("count");
  });

  it("threads counts into fuzzy filtering so frequent commands rank last (newest-like)", () => {
    // dockera 更旧但高频：相关性排序后它最相关，反转（旧上新下）后居底部，
    // 打开面板的初始高亮即它。
    const out = filterHistoryEntries(["dockerb", "dockera"], "doc", 10, { dockera: 16, dockerb: 1 });
    expect(out[out.length - 1]).toBe("dockera");
  });
});
