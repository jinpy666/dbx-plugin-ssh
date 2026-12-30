import { describe, expect, it } from "vitest";
import {
  applyPlaceholders,
  extractPlaceholders,
  normalizeSplitTemplates,
  nextSplitTemplateName,
  pickPaneInDirection,
  removeSplitTemplate,
  upsertSplitTemplate,
  type SplitLayoutTemplate,
} from "./splitExtras";
import { matchSplitShortcut } from "./splitShortcuts";

describe("splitExtras 布局模板", () => {
  it("过滤非法模板、按 id 去重并封顶窗格数", () => {
    const raw = [
      { id: "a", name: "巡检", tileCols: 9, direction: "row", groupColumns: 2, panes: [{ connectionId: "c1", title: "222" }] },
      { id: "a", name: "重复", panes: [{ connectionId: "c2" }] },
      { id: "", name: "无 id", panes: [{ connectionId: "c3" }] },
      { id: "b", name: "空", panes: [] },
      { id: "c", name: "多窗格", panes: Array.from({ length: 30 }, (_, i) => ({ connectionId: `c${i}` })) },
    ];
    const out = normalizeSplitTemplates(raw);
    expect(out.map((item) => item.id)).toEqual(["a", "c"]);
    expect(out[0].tileCols).toBe(5);
    expect(out[0].direction).toBe("row");
    expect(out[0].groupColumns).toBe(2);
    expect(out[1].panes.length).toBe(19);
  });

  it("同名保存覆盖旧模板而不是堆积", () => {
    const base: SplitLayoutTemplate = {
      id: "one",
      name: "生产巡检 2x2",
      tileCols: 2,
      direction: "column",
      groupColumns: 2,
      panes: [{ connectionId: "c1", title: "222", subtitle: "" }],
    };
    const next = upsertSplitTemplate([base], { ...base, id: "two", tileCols: 3 });
    expect(next.length).toBe(1);
    expect(next[0].id).toBe("two");
    expect(next[0].tileCols).toBe(3);
    expect(removeSplitTemplate(next, "two")).toEqual([]);
  });

  it("默认模板名避开已有名称，避免静默覆盖旧模板", () => {
    const list = [{ name: "布局 1" }, { name: "布局 3" }];
    expect(nextSplitTemplateName(list, (n) => `布局 ${n}`)).toBe("布局 4");
    expect(nextSplitTemplateName([], (n) => `布局 ${n}`)).toBe("布局 1");
  });
});

describe("splitExtras 快捷命令变量", () => {
  it("提取并替换 {{变量}} 占位符，未知变量保留原样", () => {
    const command = "ssh {{user}}@{{host}} && echo {{ user }} {{missing}}";
    expect(extractPlaceholders(command)).toEqual(["user", "host", "missing"]);
    expect(applyPlaceholders(command, { user: "root", host: "10.0.0.2" }))
      .toBe("ssh root@10.0.0.2 && echo root {{missing}}");
  });
});

describe("splitExtras 方向导航", () => {
  const rects = [
    { id: "main", left: 0, top: 0, right: 400, bottom: 400 },
    { id: "right-top", left: 400, top: 0, right: 800, bottom: 200 },
    { id: "right-bottom", left: 400, top: 200, right: 800, bottom: 400 },
    { id: "below", left: 0, top: 400, right: 800, bottom: 800 },
  ];
  it("优先选择同排/同列相邻窗格", () => {
    expect(pickPaneInDirection(rects, "main", "right")).toBe("right-top");
    expect(pickPaneInDirection(rects, "main", "down")).toBe("below");
    expect(pickPaneInDirection(rects, "right-bottom", "left")).toBe("main");
    expect(pickPaneInDirection(rects, "main", "up")).toBeNull();
  });
});

describe("splitShortcuts 匹配", () => {
  it("Alt+数字/方向/W/M 命中且排除 Ctrl/Meta", () => {
    expect(matchSplitShortcut("1", { altKey: true })).toEqual({ type: "focus-index", index: 0 });
    expect(matchSplitShortcut("™", { altKey: true }, "Digit2")).toEqual({ type: "focus-index", index: 1 });
    expect(matchSplitShortcut("∑", { altKey: true }, "KeyW")).toEqual({ type: "close-pane" });
    expect(matchSplitShortcut("µ", { altKey: true }, "KeyM")).toEqual({ type: "toggle-maximize" });
    expect(matchSplitShortcut("4", { altKey: true })).toEqual({ type: "focus-index", index: 3 });
    expect(matchSplitShortcut("ArrowLeft", { altKey: true })).toEqual({ type: "focus-direction", direction: "left" });
    expect(matchSplitShortcut("w", { altKey: true })).toEqual({ type: "close-pane" });
    expect(matchSplitShortcut("M", { altKey: true })).toEqual({ type: "toggle-maximize" });
    expect(matchSplitShortcut("1", { altKey: true, ctrlKey: true })).toBeNull();
    expect(matchSplitShortcut("x", { altKey: true })).toBeNull();
    expect(matchSplitShortcut("1", { altKey: false })).toBeNull();
  });
});