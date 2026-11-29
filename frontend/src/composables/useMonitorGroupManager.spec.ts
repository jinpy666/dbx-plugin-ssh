// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";
import { useMonitorGroupManager } from "./useMonitorGroupManager";
import type { MonitorGroupView } from "./useMonitorGrouping";
import type { MonitorConnectionRow } from "../lib/monitorProtocol";

// 监控分组管理浮层（自 MonitorPanel 纯搬移）：浮层打开时自动选中编辑目标、
// 新建分组、成员区按 dock 树分节（组头全选整组进/出）与 indeterminate 三态。

const t = (key: string) => {
  const labels: Record<string, string> = { "monitor.groupAll": "Ungrouped", "monitor.groupManage": "Manage groups" };
  return labels[key] ?? key;
};

function row(id: string): MonitorConnectionRow {
  return { id, name: id.toUpperCase(), dbType: "ssh" };
}

function mount(options: { groups?: Array<{ id: string; name: string; color?: string; connectionIds: string[] }>; tab?: string } = {}) {
  const pluginGroups = ref(options.groups ?? []);
  const treeGroups = ref<MonitorGroupView[]>([
    { id: "h1", name: "Prod", rows: [row("c1"), row("c2")] },
    { id: "h2", name: "", rows: [row("c3")] },
    { id: "", name: "", rows: [] },
  ]);
  const activeTab = ref(options.tab ?? "all");
  const createGroup = vi.fn((name: string) => (name.trim() ? "new-group" : null));
  const toggleGroupMember = vi.fn();
  const api = useMonitorGroupManager({ t, pluginGroups, treeGroups, activeTab, createGroup, toggleGroupMember });
  return { ...api, pluginGroups, treeGroups, activeTab, createGroup, toggleGroupMember };
}

describe("useMonitorGroupManager open/select", () => {
  it("selects the first configured group when the overlay opens", async () => {
    const manager = mount({ groups: [{ id: "g1", name: "Prod", connectionIds: [] }] });
    manager.groupManagerOpen.value = true;
    await nextTick();
    expect(manager.activeTab.value).toBe("group:g1");
  });

  it("keeps an existing group tab and does nothing without configured groups", async () => {
    const kept = mount({ groups: [{ id: "g2", name: "B", connectionIds: [] }], tab: "group:g2" });
    kept.groupManagerOpen.value = true;
    await nextTick();
    expect(kept.activeTab.value).toBe("group:g2");

    const empty = mount();
    empty.groupManagerOpen.value = true;
    await nextTick();
    expect(empty.activeTab.value).toBe("all");
  });
});

describe("useMonitorGroupManager submitNewGroup", () => {
  it("clears the draft and jumps to the new group tab", () => {
    const manager = mount();
    manager.draftName.value = "  Ops ";
    manager.submitNewGroup();
    expect(manager.createGroup).toHaveBeenCalledWith("  Ops ");
    expect(manager.draftName.value).toBe("");
    expect(manager.activeTab.value).toBe("group:new-group");
  });

  it("keeps the draft when creation is rejected", () => {
    const manager = mount();
    manager.draftName.value = "   ";
    manager.submitNewGroup();
    expect(manager.draftName.value).toBe("   ");
    expect(manager.activeTab.value).toBe("all");
  });
});

describe("useMonitorGroupManager tree member sections", () => {
  it("returns no sections without an active configured group", () => {
    const manager = mount({ groups: [{ id: "g1", name: "Prod", connectionIds: [] }] });
    expect(manager.treeMemberSections.value).toEqual([]);
    manager.activeTab.value = "group:missing";
    expect(manager.treeMemberSections.value).toEqual([]);
    manager.activeTab.value = "tree:h1";
    expect(manager.treeMemberSections.value).toEqual([]);
  });

  it("computes selected counts and the all-selected flag per tree section", () => {
    const manager = mount({
      groups: [{ id: "g1", name: "Prod", connectionIds: ["c1", "c3"] }],
      tab: "group:g1",
    });
    expect(manager.treeMemberSections.value.map((section) => `${section.id}:${section.selected}:${section.allSelected}`)).toEqual([
      "h1:1:false",
      "h2:1:true",
    ]);
    // 空 row 的区块被过滤；无名区块回退「全部」文案。
    expect(manager.treeMemberSections.value[1]!.name).toBe("Ungrouped");
  });

  it("selects or deselects a whole section without touching peers", () => {
    const manager = mount({
      groups: [{ id: "g1", name: "Prod", connectionIds: ["c1"] }],
      tab: "group:g1",
    });
    const partial = manager.treeMemberSections.value[0]!;
    manager.toggleSection(partial);
    // 只有非成员 c2 被加入（c1 已是成员，不再 toggle）。
    expect(manager.toggleGroupMember.mock.calls).toEqual([["g1", "c2"]]);

    manager.toggleGroupMember.mockClear();
    const full = { ...partial, allSelected: true };
    manager.toggleSection(full);
    // 全选态下只移除成员 c1。
    expect(manager.toggleGroupMember.mock.calls).toEqual([["g1", "c1"]]);
  });

  it("ignores section toggles when no configured group is active", () => {
    const manager = mount({ groups: [{ id: "g1", name: "Prod", connectionIds: [] }] });
    manager.toggleSection({ id: "h1", rows: [row("c1")], allSelected: false });
    expect(manager.toggleGroupMember).not.toHaveBeenCalled();
  });
});

describe("useMonitorGroupManager indeterminate checkbox", () => {
  it("marks partial sections indeterminate and clears it when fully selected", async () => {
    const manager = mount({
      groups: [{ id: "g1", name: "Prod", connectionIds: [] }],
      tab: "group:g1",
    });
    // watcher 非 immediate：ref 注册后由一次成员变化触发三态刷新。
    const input = { indeterminate: false };
    manager.setSectionRef("h1", input);

    manager.pluginGroups.value = [{ id: "g1", name: "Prod", connectionIds: ["c1"] }];
    await nextTick();
    expect(input.indeterminate).toBe(true);

    manager.pluginGroups.value = [{ id: "g1", name: "Prod", connectionIds: ["c1", "c2"] }];
    await nextTick();
    expect(input.indeterminate).toBe(false);

    // 卸载注销后不再写。
    manager.setSectionRef("h1", null);
    manager.pluginGroups.value = [{ id: "g1", name: "Prod", connectionIds: ["c1"] }];
    await nextTick();
    expect(input.indeterminate).toBe(false);
  });
});
