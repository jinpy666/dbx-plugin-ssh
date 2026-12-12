// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import MonitorGroupManager from "./MonitorGroupManager.vue";
import type { MonitorConnectionRow, MonitorGroupConfig } from "../lib/monitorProtocol";

// issue #358：不同分组里有同名主机，勾选成员时只显示名称分不清——chip 附带
// 「分组 · user@host」副标题（隐私模式下不显示）。
function sameName(id: string, host: string, groupName: string): MonitorConnectionRow {
  return { id, name: "web-01", dbType: "ssh", host, username: "ops", groupName };
}

function mountManager(privacy = false) {
  return mount(MonitorGroupManager, {
    props: {
      t: (key: string) => key,
      open: true,
      groups: [{ id: "g1", name: "核心", color: "", connectionIds: [] }] satisfies MonitorGroupConfig[],
      connections: [sameName("c1", "10.0.0.5", "华东"), sameName("c2", "10.0.0.9", "华南")],
      hasTree: false,
      treeGroups: [],
      activeTab: "all",
      privacy,
      createGroup: () => null,
      renameGroup: () => undefined,
      deleteGroup: () => undefined,
      setGroupColor: () => undefined,
      toggleGroupMember: () => undefined,
    },
  });
}

describe("MonitorGroupManager member chips (issue #358)", () => {
  it("tells same-named hosts apart with their group and address", () => {
    const chips = mountManager().findAll(".monitor-member-chip");
    expect(chips.map((chip) => chip.find(".monitor-member-name").text())).toEqual(["web-01", "web-01"]);
    expect(chips.map((chip) => chip.find(".monitor-member-detail").text())).toEqual(["华东 · ops@10.0.0.5", "华南 · ops@10.0.0.9"]);
  });

  it("hides the identifying detail in privacy mode", () => {
    const wrapper = mountManager(true);
    expect(wrapper.findAll(".monitor-member-detail")).toHaveLength(0);
    expect(wrapper.findAll(".monitor-member-chip").map((chip) => chip.text())).toEqual(["#1", "#2"]);
  });
});
