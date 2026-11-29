// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { ref } from "vue";
import { useMonitorGrouping } from "./useMonitorGrouping";
import { GROUP_COLOR_PALETTE, groupColorIndex } from "../components/MonitorCard.vue";
import type { MonitorConnectionRow, MonitorGroupConfig, MonitorSnapshot } from "../lib/monitorProtocol";

// 面板分组/过滤/可见性推导（自 MonitorPanel 纯搬移）：tree 镜像 vs 自建
// 分组回退、tab 前缀两个维度、状态筛选 + 检索 + 隐私序号在 cardEntries 内
// 统一计算。这里全部走纯 refs，不挂组件。

function row(id: string, extra: Partial<MonitorConnectionRow> = {}): MonitorConnectionRow {
  return { id, name: id.toUpperCase(), dbType: "ssh", ...extra };
}

function snapshot(state: MonitorSnapshot["state"]): MonitorSnapshot {
  return { state, live: null, history: [], details: null };
}

function mount(options: {
  rows: MonitorConnectionRow[];
  snapshots?: Record<string, MonitorSnapshot>;
  watched?: Record<string, unknown>;
  tasks?: Array<{ connectionId: string }>;
  groups?: MonitorGroupConfig[];
}) {
  const connections = ref(options.rows);
  const snapshots = ref<Record<string, MonitorSnapshot>>(options.snapshots ?? {});
  const watched = ref<Record<string, unknown>>(options.watched ?? {});
  const tasks = ref<Array<{ connectionId: string }>>(options.tasks ?? []);
  const pluginGroups = ref<MonitorGroupConfig[]>(options.groups ?? []);
  return {
    connections,
    snapshots,
    watched,
    tasks,
    pluginGroups,
    ...useMonitorGrouping({ connections, snapshots, watched, tasks, pluginGroups }),
  };
}

describe("useMonitorGrouping without tree data", () => {
  const groups: MonitorGroupConfig[] = [
    { id: "g1", name: "Prod", color: GROUP_COLOR_PALETTE[2]!, connectionIds: ["c1", "c2"] },
    { id: "g2", name: "Empty", color: "", connectionIds: [] },
  ];

  it("falls back to configured groups plus a trailing ungrouped bucket", () => {
    const grouping = mount({ rows: [row("c1"), row("c2"), row("c3")], groups });
    expect(grouping.hasTree.value).toBe(false);
    expect(grouping.groups.value.map((group) => `${group.id}:${group.rows.length}`)).toEqual(["g1:2", ":1"]);
    // 空组不出区块（tab 仍保留作入口）。
    expect(grouping.groupTabs.value.map((tab) => tab.id)).toEqual(["group:g1", "group:g2"]);
  });

  it("keeps the empty configured group as a tab but renders no section for it", () => {
    const grouping = mount({ rows: [row("c1")], groups });
    grouping.activeTab.value = "group:g2";
    // 空组不在 groups 里（没有区块可渲染），tab 仍是入口。
    expect(grouping.groupTabs.value.map((tab) => tab.id)).toContain("group:g2");
    expect(grouping.visibleGroups()).toEqual([]);
  });

  it("filters other groups down to the active group's members", () => {
    const grouping = mount({ rows: [row("c1"), row("c2"), row("c3")], groups });
    grouping.activeTab.value = "group:g1";
    const visible = grouping.visibleGroups();
    expect(visible.map((group) => group.id)).toEqual(["g1"]);
    expect(visible[0]!.rows.map((entry) => entry.id)).toEqual(["c1", "c2"]);
  });
});

describe("useMonitorGrouping with host tree data", () => {
  const rows = [
    row("c1", { groupId: "h1", groupName: "Prod" }),
    row("c2", { groupId: "h1", groupName: "Prod" }),
    row("c3", { groupId: "h2" }),
    row("c4"),
  ];
  const groups: MonitorGroupConfig[] = [
    { id: "g1", name: "Mine", color: "", connectionIds: ["c1", "c3"] },
  ];

  it("mirrors the host tree in first-appearance order with an ungrouped tail", () => {
    const grouping = mount({ rows, groups });
    expect(grouping.hasTree.value).toBe(true);
    expect(grouping.treeGroups.value.map((group) => `${group.id}:${group.name}:${group.rows.length}`)).toEqual([
      "h1:Prod:2",
      "h2:h2:1",
      "::1",
    ]);
    expect(grouping.groups.value).toEqual(grouping.treeGroups.value);
    expect(grouping.groupTabs.value.map((tab) => `${tab.id}:${tab.tree}`)).toEqual([
      "tree:h1:true",
      "tree:h2:true",
      "group:g1:false",
    ]);
  });

  it("filters a tree tab and a plugin-group tab over the mirrored tree", () => {
    const grouping = mount({ rows, groups });
    grouping.activeTab.value = "tree:h2";
    expect(grouping.visibleGroups().map((group) => group.id)).toEqual(["h2"]);

    grouping.activeTab.value = "group:g1";
    const visible = grouping.visibleGroups();
    expect(visible.map((group) => `${group.id}:${group.rows.map((entry) => entry.id).join(",")}`)).toEqual([
      "h1:c1",
      "h2:c3",
    ]);
    // tree 模式下空组成员视图丢弃（没有尾部平铺桶入口）。
    expect(visible.some((group) => group.id === "")).toBe(false);
  });

  it("returns all groups for the 'all' tab", () => {
    const grouping = mount({ rows, groups });
    expect(grouping.visibleGroups()).toEqual(grouping.groups.value);
  });
});

describe("useMonitorGrouping cardEntries", () => {
  const rows = [
    row("c1"),
    row("c2"),
    row("c3"),
    row("c4"),
  ];
  const snapshots = {
    c1: snapshot("live"),
    c2: snapshot("failed"),
    c3: snapshot("unsupported"),
  };

  function entriesOf(options: Parameters<typeof mount>[0]) {
    const grouping = mount(options);
    const group = grouping.groups.value.find((candidate) => candidate.id === "")!;
    return { grouping, entries: grouping.cardEntries(group) };
  }

  it("computes card state from snapshots, falling back to connecting for watched rows", () => {
    const grouping = mount({ rows, snapshots, watched: { c4: { addedAt: 1 } } });
    expect(grouping.stateOf(rows[0]!)).toBe("live");
    expect(grouping.stateOf(rows[1]!)).toBe("failed");
    expect(grouping.stateOf(rows[2]!)).toBe("unsupported");
    expect(grouping.stateOf(rows[3]!)).toBe("connecting");
    expect(grouping.stateOf(row("c9"))).toBe("");
  });

  it("ignores unknown snapshot states and treats an in-flight task as watched", () => {
    const grouping = mount({
      rows: [row("c1"), row("c2")],
      snapshots: { c1: { state: "bogus" as MonitorSnapshot["state"], live: null, history: [], details: null } },
      tasks: [{ connectionId: "c2" }],
    });
    // 非法快照态回退空态（watched 表里没有就不冒充 connecting）。
    expect(grouping.stateOf(row("c1"))).toBe("");
    // 任务在采等同于开启监控（开关 on 态），首个快照未落时不带状态徽标。
    expect(grouping.watchActive(row("c2"))).toBe(true);
    expect(grouping.stateOf(row("c2"))).toBe("");
  });

  it("applies the status filter and the search query, numbering only visible rows", () => {
    const { grouping, entries } = entriesOf({ rows, snapshots });
    expect(entries.map((entry) => entry.privacyIndex)).toEqual([1, 2, 3, 4]);

    grouping.statusFilter.value = "live";
    const liveOnly = grouping.cardEntries(grouping.groups.value[0]!);
    expect(liveOnly.map((entry) => entry.row.id)).toEqual(["c1"]);
    expect(liveOnly.map((entry) => entry.privacyIndex)).toEqual([1]);

    grouping.statusFilter.value = "issues";
    const issues = grouping.cardEntries(grouping.groups.value[0]!);
    expect(issues.map((entry) => entry.row.id)).toEqual(["c2", "c3"]);
    // 隐私序号按筛选后的可见序重新从 1 起。
    expect(issues.map((entry) => entry.privacyIndex)).toEqual([1, 2]);

    grouping.statusFilter.value = "all";
    grouping.query.value = "c4";
    const searched = grouping.cardEntries(grouping.groups.value[0]!);
    expect(searched.map((entry) => entry.row.id)).toEqual(["c4"]);
    expect(searched.map((entry) => entry.privacyIndex)).toEqual([1]);
  });

  it("marks watched cards on the entry", () => {
    const { grouping } = entriesOf({ rows, snapshots, watched: { c1: true } });
    const entries = grouping.cardEntries(grouping.groups.value[0]!);
    expect(entries.map((entry) => `${entry.row.id}:${entry.watched}`)).toEqual([
      "c1:true",
      "c2:false",
      "c3:false",
      "c4:false",
    ]);
  });
});

describe("useMonitorGrouping groupAccent", () => {
  it("prefers the configured color and derives a palette color otherwise", () => {
    const groups: MonitorGroupConfig[] = [
      { id: "g1", name: "Prod", color: GROUP_COLOR_PALETTE[5]!, connectionIds: [] },
      { id: "g2", name: "Mine", color: "", connectionIds: [] },
    ];
    const grouping = mount({ rows: [row("c1")], groups });
    expect(grouping.groupAccent({ id: "g1", name: "Prod", color: "", rows: [] })).toBe(GROUP_COLOR_PALETTE[5]);
    expect(grouping.groupAccent({ id: "g2", name: "Mine", color: "", rows: [] })).toBe(
      GROUP_COLOR_PALETTE[groupColorIndex("g2")],
    );
    expect(grouping.groupAccent({ id: "", name: "", color: "", rows: [] })).toBe(
      GROUP_COLOR_PALETTE[groupColorIndex("")],
    );
  });
});
