// @vitest-environment happy-dom
// #327 遗留：分屏组布局记忆 composable。安全边界回归——只持久化列数与连接
// 排位（「怎么排」），键里绝不出现目标连接集合本身（「开谁」由监控面板本次
// 显式选择决定，restored tab 不重开整组、不重放命令）。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ref } from "vue";
import { useSplitGroupLayout, SPLIT_GROUP_LAYOUT_KEY } from "./useSplitGroupLayout";
import { pluginStore } from "../lib/pluginStore";

beforeEach(() => {
  pluginStore.removeItem(SPLIT_GROUP_LAYOUT_KEY);
});

afterEach(() => {
  pluginStore.removeItem(SPLIT_GROUP_LAYOUT_KEY);
});

describe("useSplitGroupLayout", () => {
  it("默认自动列（0）；setColumns 只接受合法档位并落盘", () => {
    const panes = ref<Array<{ id: string; connectionId: string }>>([]);
    const layout = useSplitGroupLayout(panes);
    expect(layout.columns.value).toBe(0);
    layout.setColumns(3);
    expect(layout.columns.value).toBe(3);
    expect(JSON.parse(pluginStore.getItem(SPLIT_GROUP_LAYOUT_KEY) ?? "{}")).toEqual({ columns: 3, order: [] });
    layout.setColumns(9 as never);
    expect(layout.columns.value).toBe(3);
  });

  it("orderTargets 按记忆排位重排（未记忆的保持原相对顺序）", () => {
    pluginStore.setItem(SPLIT_GROUP_LAYOUT_KEY, JSON.stringify({ columns: 0, order: ["c2"] }));
    const layout = useSplitGroupLayout(ref([]));
    const ordered = layout.orderTargets([{ id: "c1" }, { id: "c2" }, { id: "c3" }]);
    expect(ordered.map((item) => item.id)).toEqual(["c2", "c1", "c3"]);
  });

  it("movePane 相邻交换窗格并把新顺序并入排位记忆", () => {
    const panes = ref([
      { id: "p1", connectionId: "c1" },
      { id: "p2", connectionId: "c2" },
      { id: "p3", connectionId: "c3" },
    ]);
    const layout = useSplitGroupLayout(panes);
    layout.movePane("p2", -1);
    expect(panes.value.map((pane) => pane.id)).toEqual(["p2", "p1", "p3"]);
    const stored = JSON.parse(pluginStore.getItem(SPLIT_GROUP_LAYOUT_KEY) ?? "{}");
    expect(stored.order.slice(0, 3)).toEqual(["c2", "c1", "c3"]);
    // 未知 paneId / 越界：原地不动
    layout.movePane("nope", 1);
    layout.movePane("p3", 1);
    expect(panes.value.map((pane) => pane.id)).toEqual(["p2", "p1", "p3"]);
  });

  it("存储损坏时回默认（自动列、空顺序），不抛错", () => {
    pluginStore.setItem(SPLIT_GROUP_LAYOUT_KEY, "{broken");
    const layout = useSplitGroupLayout(ref([]));
    expect(layout.columns.value).toBe(0);
    expect(layout.orderTargets([{ id: "a" }, { id: "b" }]).map((item) => item.id)).toEqual(["a", "b"]);
  });
});
