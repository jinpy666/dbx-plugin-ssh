// lib/splitGroup 纯函数回归（#327 遗留）：
// - scrollback 预算（分屏组性能实测后的修复）；
// - 布局记忆的净化/排序/合并/相邻交换（只记排布，不记目标/命令）；
// - 批量命令「分屏窗格目标」集合运算（不动发送路径与只读语义）。
import { describe, expect, it } from "vitest";
import {
  SPLIT_GROUP_MAX,
  SPLIT_GROUP_SCROLLBACK_BUDGET,
  SPLIT_GROUP_SCROLLBACK_MIN,
  applyPaneSelection,
  mergeLayoutOrder,
  movedBy,
  orderByLayout,
  sanitizeSplitGroupLayout,
  splitGridTemplate,
  splitPaneScrollback,
  splitPaneTargetIds,
} from "./splitGroup";

describe("splitPaneScrollback（分屏组 scrollback 预算）", () => {
  it("小分屏（≤3 窗格）保持用户设置", () => {
    expect(splitPaneScrollback(25_000, 1)).toBe(25_000);
    expect(splitPaneScrollback(25_000, 3)).toBe(25_000);
  });

  it("分屏组按窗格数均摊总预算，且不超过用户设置", () => {
    const share = splitPaneScrollback(25_000, 20);
    expect(share).toBeLessThanOrEqual(SPLIT_GROUP_SCROLLBACK_BUDGET / 20);
    expect(share).toBeGreaterThanOrEqual(SPLIT_GROUP_SCROLLBACK_MIN);
    expect(share).toBe(3_000);
  });

  it("单格不低于下限；非法输入回下限", () => {
    expect(splitPaneScrollback(25_000, 200)).toBe(SPLIT_GROUP_SCROLLBACK_MIN);
    expect(splitPaneScrollback(0, 2)).toBe(SPLIT_GROUP_SCROLLBACK_MIN);
    expect(splitPaneScrollback(Number.NaN, 10)).toBe(SPLIT_GROUP_SCROLLBACK_MIN);
  });

  it("用户设置低于均摊值时尊重用户（只降不升）", () => {
    expect(splitPaneScrollback(500, 20)).toBe(500);
  });
});

describe("sanitizeSplitGroupLayout / orderByLayout / mergeLayoutOrder / movedBy", () => {
  it("净化：非法形状回默认（自动列、空顺序）", () => {
    expect(sanitizeSplitGroupLayout(null)).toEqual({ columns: 0, order: [] });
    expect(sanitizeSplitGroupLayout("junk")).toEqual({ columns: 0, order: [] });
    expect(sanitizeSplitGroupLayout({ columns: 9, order: ["", 3, "a", "a"] })).toEqual({ columns: 0, order: ["a"] });
    expect(sanitizeSplitGroupLayout({ columns: 2, order: ["b", "a"] })).toEqual({ columns: 2, order: ["b", "a"] });
  });

  it("orderByLayout：记忆序在前且稳定，未记忆的保持原相对顺序", () => {
    const items = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
    expect(orderByLayout(items, ["c", "a"], (item) => item.id).map((item) => item.id)).toEqual(["c", "a", "b", "d"]);
    expect(orderByLayout(items, [], (item) => item.id).map((item) => item.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("mergeLayoutOrder：当前序优先，旧记忆保序去重，截断到上限", () => {
    expect(mergeLayoutOrder(["n1", "n2"], ["n2", "old"])).toEqual(["n1", "n2", "old"]);
    expect(mergeLayoutOrder([], Array.from({ length: 80 }, (_, i) => `c${i}`)).length).toBe(60);
  });

  it("movedBy：相邻交换；越界返回等价副本", () => {
    expect(movedBy([1, 2, 3], 0, -1)).toEqual([1, 2, 3]);
    expect(movedBy([1, 2, 3], 0, 1)).toEqual([2, 1, 3]);
    expect(movedBy([1, 2, 3], 2, 1)).toEqual([1, 2, 3]);
    expect(movedBy([1, 2, 3], 1, -1)).toEqual([2, 1, 3]);
  });

  it("splitGridTemplate：0=auto-fill，n=固定 n 列", () => {
    expect(splitGridTemplate(0)).toContain("auto-fill");
    expect(splitGridTemplate(3)).toBe("repeat(3, minmax(0, 1fr))");
  });
});

describe("批量命令的分屏窗格目标（纯集合运算）", () => {
  const paneIds = ["pane-1", "pane-2"];

  it("splitPaneTargetIds 只取批量目标列表里确实存在的窗格会话", () => {
    expect(splitPaneTargetIds(["pane-1", "other", "pane-2"], paneIds)).toEqual(["pane-1", "pane-2"]);
    expect(splitPaneTargetIds(["other"], paneIds)).toEqual([]);
  });

  it("applyPaneSelection：include 去重并入；exclude 剔除；only 仅窗格", () => {
    expect(applyPaneSelection(["a", "pane-1"], paneIds, "include")).toEqual(["a", "pane-1", "pane-2"]);
    expect(applyPaneSelection(["a", "pane-1", "pane-2"], paneIds, "exclude")).toEqual(["a"]);
    expect(applyPaneSelection(["a", "pane-1"], paneIds, "only")).toEqual(["pane-1", "pane-2"]);
    expect(applyPaneSelection([], ["pane-1"], "include")).toEqual(["pane-1"]);
  });

  it("上限常量仍是 20（含主窗格）", () => {
    expect(SPLIT_GROUP_MAX).toBe(20);
  });
});
