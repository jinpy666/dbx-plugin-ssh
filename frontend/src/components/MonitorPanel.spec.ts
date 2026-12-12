// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VueWrapper } from "@vue/test-utils";
import { flushPromises, mount } from "@vue/test-utils";
import MonitorPanel from "./MonitorPanel.vue";
import { GROUP_COLOR_PALETTE, groupColorIndex } from "./MonitorCard.vue";
import {
  MONITOR_GROUPS_KEY,
  MONITOR_PRIVACY_KEY,
  MONITOR_WATCHED_KEY,
} from "../composables/useMonitorPanel";
import type { MonitorHistoryEntry, MonitorSample, MonitorSnapshot } from "../lib/monitorProtocol";
import { pluginStore } from "../lib/pluginStore";
import {
  persistTerminalFontFamily,
  persistTerminalFontSize,
  TERMINAL_FONT_FAMILY_KEY,
  TERMINAL_FONT_SIZE_KEY,
} from "../lib/terminalFont";

// 监控面板组件单测（计划 §4-B5）：假 api（stub window.dbxPlugin）+ 真
// pluginStore（happy-dom 下走 guarded localStorage）。编排逻辑本身已在
// useMonitorPanel.spec.ts 覆盖；这里锁定 5 个渲染/联动场景：分组渲染/降级
// 平铺、隐私改名、五态徽标与 Retry 可见性、gap 断档分段、watched 开关联动。

type Row = Record<string, unknown>;

function connectionRow(id: string, extra: Row = {}): Row {
  return { id, name: id.toUpperCase(), dbType: "ssh", connected: true, isConnected: true, providerId: "io.dbx.ssh.connection", connectionType: "ssh", ...extra };
}

function sample(cpuPct: number): MonitorSample {
  return { t: 1, cpuPct, memTotalMb: 2048, memUsedMb: 1024, netRxKbps: 12.5, netTxKbps: 3.5, iface: "eth0" };
}

function snapshot(state: MonitorSnapshot["state"], history: MonitorHistoryEntry[], details: MonitorSnapshot["details"] = null): MonitorSnapshot {
  const samples = history.filter((entry): entry is MonitorSample => !("gap" in entry && entry.gap === true));
  return { state, live: state === "live" ? samples[samples.length - 1] ?? null : null, history, details };
}

function fakeApi(options: { rows?: Row[]; samples?: Record<string, MonitorSnapshot>; latency?: Record<string, { state: string; rttMs: number | null }> } = {}) {
  const invokeCalls: string[] = [];
  const terminals: Array<{ contributionId: string; context: Row; options: Row }> = [];
  const api = {
    locale: "en",
    invoke: async (method: string, params?: unknown) => {
      invokeCalls.push(`${method}:${JSON.stringify(params ?? {})}`);
      if (method === "monitor/status") {
        return { tasks: Object.keys(options.samples ?? {}).map((connectionId) => ({ connectionId, state: options.samples![connectionId].state, since: 1 })) };
      }
      if (method === "monitor/snapshot") return { samples: options.samples ?? {} };
      if (method === "ssh/latency/probe") {
        const ids = ((params as { connectionIds?: string[] } | undefined)?.connectionIds ?? []);
        return { results: ids.map((id) => ({ connectionId: id, ...(options.latency?.[id] ?? { state: "noTransport", rttMs: null }) })) };
      }
      if (method === "monitor/start") return { state: "connecting", since: 1 };
      if (method === "monitor/stop") return { state: "stopped" };
      return {};
    },
    request: async (method: string) => {
      if (method === "host.listConnections") return { connections: options.rows ?? [] };
      return null;
    },
    openWorkbench: async (contributionId: string, context: Row, openOptions: Row) => {
      terminals.push({ contributionId, context, options: openOptions });
      return undefined;
    },
    onEvent: () => () => {},
  };
  return { api, invokeCalls, terminals };
}

async function mountPanel(options: { rows?: Row[]; samples?: Record<string, MonitorSnapshot>; latency?: Record<string, { state: string; rttMs: number | null }> } = {}): Promise<{ wrapper: VueWrapper; invokeCalls: string[]; terminals: Array<{ contributionId: string; context: Row; options: Row }> }> {
  const ctx = fakeApi(options);
  vi.stubGlobal("dbxPlugin", ctx.api);
  const wrapper = mount(MonitorPanel, { props: { context: {} } });
  await flushPromises();
  return { wrapper, invokeCalls: ctx.invokeCalls, terminals: ctx.terminals };
}

afterEach(() => {
  pluginStore.removeItem(MONITOR_WATCHED_KEY);
  pluginStore.removeItem(MONITOR_PRIVACY_KEY);
  pluginStore.removeItem(MONITOR_GROUPS_KEY);
  pluginStore.removeItem("ssh-monitor-thresholds");
  pluginStore.removeItem(TERMINAL_FONT_FAMILY_KEY);
  pluginStore.removeItem(TERMINAL_FONT_SIZE_KEY);
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("MonitorPanel", () => {
  it("renders grouped sections from plugin group config and falls back to a flat grid without config", async () => {
    // 自建分组驱动（面板 tab/区块/配色单一来源）：预置 ssh-monitor-groups，
    // 组序 = 配置序；tab 条渲染「全部 + 各组」。
    pluginStore.setItem(
      MONITOR_GROUPS_KEY,
      JSON.stringify({
        groups: [
          { id: "g1", name: "Prod", color: GROUP_COLOR_PALETTE[2], connectionIds: ["c1", "c2"] },
          { id: "g2", name: "Staging", color: "", connectionIds: ["c3"] },
        ],
      }),
    );
    const grouped = await mountPanel({
      rows: [connectionRow("c1"), connectionRow("c2"), connectionRow("c3")],
      samples: { c1: snapshot("live", [sample(10)]), c2: snapshot("live", [sample(20)]), c3: snapshot("live", [sample(30)]) },
    });
    const headers = grouped.wrapper.findAll("[data-group-id]");
    expect(headers.map((header) => header.attributes("data-group-id"))).toEqual(["g1", "g2"]);
    expect(headers[0].text()).toContain("Prod");
    expect(headers[1].text()).toContain("Staging");
    expect(headers[0].text()).toContain("2");
    expect(headers[1].text()).toContain("1");
    // 组头色条取组配置色（g1 显式色板值；g2 无配置走 hash 派生）。
    expect(headers[0].find(".monitor-group-accent").attributes("style")).toContain(GROUP_COLOR_PALETTE[2]);
    expect(headers[1].find(".monitor-group-accent").attributes("style")).toContain(GROUP_COLOR_PALETTE[groupColorIndex("g2")]);
    // tab 条：全部 + 两个组 tab。
    const tabs = grouped.wrapper.findAll(".monitor-tab");
    expect(tabs.map((tab) => tab.text())).toEqual(["All", "Prod", "Staging", "Manage groups"]);
    expect(grouped.wrapper.findAll("article")).toHaveLength(3);
    grouped.wrapper.unmount();

    // 无分组配置 → 单一平铺区（无组头，无组 tab）。
    // 无分组配置 → 单一平铺区（无组头，无组 tab）；先清上一场景的 storage 残留。
    pluginStore.removeItem(MONITOR_GROUPS_KEY);
    const flat = await mountPanel({
      rows: [connectionRow("c1"), connectionRow("c2"), connectionRow("c3")],
      samples: { c1: snapshot("live", [sample(10)]), c2: snapshot("live", [sample(20)]), c3: snapshot("live", [sample(30)]) },
    });
    expect(flat.wrapper.findAll("article")).toHaveLength(3);
    expect(flat.wrapper.find("[data-group-id]").exists()).toBe(false);
    expect(flat.wrapper.findAll(".monitor-tab").map((tab) => tab.text())).toEqual(["All", "Manage groups"]);
    flat.wrapper.unmount();
  });

  it("masks server names with per-group ordinals under privacy mode", async () => {
    const rows = [
      connectionRow("c1", { groupId: "g1", groupName: "Prod" }),
      connectionRow("c2", { groupId: "g1", groupName: "Prod" }),
    ];
    const samples = { c1: snapshot("live", [sample(10)]), c2: snapshot("live", [sample(20)]) };
    const plain = await mountPanel({ rows, samples });
    expect(plain.wrapper.findAll(".monitor-card-name").map((node) => node.text())).toEqual(["C1", "C2"]);
    plain.wrapper.unmount();

    pluginStore.setItem(MONITOR_PRIVACY_KEY, "1");
    const masked = await mountPanel({ rows, samples });
    expect(masked.wrapper.findAll(".monitor-card-name").map((node) => node.text())).toEqual(["#1", "#2"]);
    // 关闭隐私 → 写回 "0"（偏好持久化联动）。
    await masked.wrapper.find("[data-testid='monitor-privacy-toggle']").trigger("click");
    await flushPromises();
    expect(pluginStore.getItem(MONITOR_PRIVACY_KEY)).toBe("0");
    masked.wrapper.unmount();
  });

  // issue #358：同名主机靠「分组 · user@host」副标题区分；隐私模式下一并隐藏。
  it("shows group and address beside the card name and masks them under privacy mode", async () => {
    const rows = [
      connectionRow("c1", { host: "10.0.0.5", username: "ops", port: 22 }),
      connectionRow("c2", { host: "10.0.0.9", username: "ops", port: 6001 }),
    ];
    const samples = { c1: snapshot("live", [sample(10)]), c2: snapshot("live", [sample(20)]) };
    const plain = await mountPanel({ rows, samples });
    expect(plain.wrapper.findAll(".monitor-card-name").map((node) => node.text())).toEqual(["C1", "C2"]);
    expect(plain.wrapper.findAll(".monitor-card-detail").map((node) => node.text())).toEqual(["ops@10.0.0.5", "ops@10.0.0.9:6001"]);
    plain.wrapper.unmount();

    pluginStore.setItem(MONITOR_PRIVACY_KEY, "1");
    const masked = await mountPanel({ rows, samples });
    expect(masked.wrapper.findAll(".monitor-card-name").map((node) => node.text())).toEqual(["#1", "#2"]);
    expect(masked.wrapper.findAll(".monitor-card-detail")).toHaveLength(0);
    masked.wrapper.unmount();
  });

  it("renders the five-state badge, dims failed cards and only shows Retry there", async () => {
    const mounted = await mountPanel({
      rows: [connectionRow("c1"), connectionRow("c2"), connectionRow("c3"), connectionRow("c4"), connectionRow("c5")],
      samples: {
        c1: snapshot("live", [sample(10)]),
        c2: snapshot("failed", [sample(10)]),
        c3: snapshot("unsupported", []),
        c4: snapshot("connecting", []),
        c5: snapshot("stopped", []),
      },
    });
    const badges = mounted.wrapper.findAll(".monitor-badge");
    expect(badges.map((badge) => `${badge.attributes("data-state")}:${badge.text()}`)).toEqual([
      "live:Live",
      "failed:Failed",
      "unsupported:Not supported",
      "connecting:Connecting",
      "stopped:Stopped",
    ]);
    const article = (id: string) => mounted.wrapper.find(`article[data-connection-id='${id}']`);
    expect(article("c2").classes()).toContain("monitor-card--dimmed");
    expect(article("c2").findAll("button").some((button) => button.text() === "Retry")).toBe(true);
    for (const id of ["c1", "c3", "c4", "c5"]) {
      expect(article(id).findAll("button").some((button) => button.text() === "Retry")).toBe(false);
    }
    // unsupported 说明文案（占位区正文复用徽标文案）。
    expect(article("c3").find(".monitor-placeholder").text()).toContain("Not supported");
    // 终端按钮仅在已连接卡片出现；点击走 openWorkbench（App.vue openConnectionSurface 形状）。
    expect(article("c1").find("button[aria-label='Open terminal']").exists()).toBe(true);
    await article("c1").find("button[aria-label='Open terminal']").trigger("click");
    await flushPromises();
    expect(mounted.terminals).toEqual([
      {
        contributionId: "io.dbx.ssh.workbench",
        context: { connectionId: "c1", providerId: "io.dbx.ssh.connection", connectionType: "ssh", connection: { id: "c1", name: "C1", readOnly: false } },
        options: { forceNew: true, target: "tab" },
      },
    ]);
    mounted.wrapper.unmount();
  });

  it("shows connection latency on the card meta row and falls back to the em dash (#327 leftover)", async () => {
    const mounted = await mountPanel({
      rows: [connectionRow("c1"), connectionRow("c2")],
      samples: { c1: snapshot("live", [sample(10)]), c2: snapshot("live", [sample(10)]) },
      latency: { c1: { state: "ok", rttMs: 12 } },
    });
    const meta = (id: string) => mounted.wrapper.find(`article[data-connection-id='${id}'] .monitor-card-meta`);
    // 第二行承载：状态徽标 + 健康点 + 延迟徽标；头部第一行不再有徽标
    expect(meta("c1").find(".monitor-badge").exists()).toBe(true);
    expect(mounted.wrapper.find("article[data-connection-id='c1'] .monitor-card-head .monitor-badge").exists()).toBe(false);
    expect(meta("c1").find(".latency-badge").text()).toBe("12 ms");
    expect(meta("c1").find(".latency-badge").classes()).toContain("latency-good");
    // 无 transport / 未探测 → 「—」，且不带档位色
    expect(meta("c2").find(".latency-badge").text()).toBe("—");
    expect(meta("c2").find(".latency-badge").classes()).toContain("latency-none");
    // 探测走面板唯一轮询器：一条 ssh/latency/probe，携带全部连接 id
    const probes = mounted.invokeCalls.filter((call) => call.startsWith("ssh/latency/probe:"));
    expect(probes.length).toBeGreaterThanOrEqual(1);
    expect(probes[0]).toContain("c1");
    expect(probes[0]).toContain("c2");
    mounted.wrapper.unmount();
  });

  it("splits sparklines into segments at gap markers and renders none for all-gap history", async () => {
    const history: MonitorHistoryEntry[] = [sample(1), { t: 2, gap: true }, sample(3)];
    const mounted = await mountPanel({
      rows: [connectionRow("c1"), connectionRow("c2")],
      samples: {
        c1: snapshot("live", history),
        c2: snapshot("connecting", [{ t: 1, gap: true }, { t: 2, gap: true }]),
      },
    });
    const cpu = mounted.wrapper.find("article[data-connection-id='c1'] svg[data-metric='cpu']");
    expect(cpu.findAll("polyline")).toHaveLength(2);
    const allGap = mounted.wrapper.find("article[data-connection-id='c2'] svg[data-metric='cpu']");
    expect(allGap.findAll("polyline")).toHaveLength(0);
    mounted.wrapper.unmount();
  });

  it("mirrors the dock tree: host groupId rows render as tree tabs/sections and member chips group by tree", async () => {
    // tree 模式（宿主 PR #15003 字段在位）：区块镜像宿主侧栏组；tab = tree:前缀；
    // 管理浮层成员区按 tree 分节（组头全选）。
    pluginStore.setItem(
      MONITOR_GROUPS_KEY,
      JSON.stringify({ groups: [{ id: "g-mon", name: "My monitor", color: "", connectionIds: [] }] }),
    );
    const mounted = await mountPanel({
      rows: [
        connectionRow("c1", { groupId: "h1", groupName: "Prod" }),
        connectionRow("c2", { groupId: "h1", groupName: "Prod" }),
        connectionRow("c3", { groupId: "h2", groupName: "Staging" }),
      ],
      samples: { c1: snapshot("live", [sample(10)]), c2: snapshot("live", [sample(20)]), c3: snapshot("live", [sample(30)]) },
    });
    // tab 条：全部 + 两个 tree 组（只读镜像）+ 自建组（过滤视图）+ 管理。
    const tabs = mounted.wrapper.findAll(".monitor-tab").map((tab) => tab.text());
    expect(tabs).toEqual(["All", "Prod", "Staging", "My monitor", "Manage groups"]);
    // 区块镜像 tree：组名/计数来自宿主 groupName。
    const headers = mounted.wrapper.findAll("[data-group-id]");
    expect(headers.map((header) => header.attributes("data-group-id"))).toEqual(["h1", "h2"]);
    expect(headers[0].text()).toContain("Prod");
    expect(headers[0].text()).toContain("2");
    // tree 组 tab 点击 → 只渲染该组区块。
    await mounted.wrapper.findAll(".monitor-tab").filter((tab) => tab.text() === "Staging")[0].trigger("click");
    const stagingHeaders = mounted.wrapper.findAll("[data-group-id]");
    expect(stagingHeaders.map((header) => header.attributes("data-group-id"))).toEqual(["h2"]);
    mounted.wrapper.unmount();
  });

  it("selects cards, shows the bulk bar, and opens the comparison drawer", async () => {
    const mounted = await mountPanel({
      rows: [connectionRow("c1"), connectionRow("c2")],
      samples: { c1: snapshot("live", [sample(10)]), c2: snapshot("live", [sample(20)]) },
    });
    expect(mounted.wrapper.find("[data-testid='monitor-selection']").exists()).toBe(false);
    await mounted.wrapper.find("article[data-connection-id='c1'] [data-testid='monitor-card-select']").trigger("click");
    const bar = mounted.wrapper.find("[data-testid='monitor-selection']");
    expect(bar.exists()).toBe(true);
    expect(bar.text()).toContain("1 selected");
    expect(mounted.wrapper.find("article[data-connection-id='c1']").classes()).toContain("monitor-card--selected");

    await mounted.wrapper.find("[data-testid='monitor-compare-open']").trigger("click");
    const drawer = mounted.wrapper.find("[data-testid='monitor-compare-drawer']");
    expect(drawer.exists()).toBe(true);
    expect(drawer.findAll("[data-testid='monitor-compare-row']")).toHaveLength(1);

    await mounted.wrapper.find("[data-testid='monitor-compare-close']").trigger("click");
    expect(mounted.wrapper.find("[data-testid='monitor-compare-drawer']").exists()).toBe(false);
    mounted.wrapper.unmount();
  });

  it("opens the transfer dialog and the bulk-exec dialog from the panel", async () => {
    const mounted = await mountPanel({ rows: [connectionRow("c1"), connectionRow("c2")] });
    await mounted.wrapper.find("[data-testid='monitor-transfer-open']").trigger("click");
    await flushPromises();
    expect(mounted.wrapper.find("[data-testid='monitor-transfer-dialog']").exists()).toBe(true);
    await mounted.wrapper.find("[data-testid='monitor-transfer-close']").trigger("click");

    await mounted.wrapper.find("article[data-connection-id='c1'] [data-testid='monitor-card-select']").trigger("click");
    await mounted.wrapper.find("[data-testid='monitor-bulk-exec-open']").trigger("click");
    const dialog = mounted.wrapper.find("[data-testid='monitor-bulk-exec-dialog']");
    expect(dialog.exists()).toBe(true);
    expect(dialog.text()).toContain("C1");
    mounted.wrapper.unmount();
  });

  it("removes selected servers from monitoring in one bulk action", async () => {
    const mounted = await mountPanel({ rows: [connectionRow("c1"), connectionRow("c2")] });
    await mounted.wrapper.find("article[data-connection-id='c1'] [data-testid='monitor-card-select']").trigger("click");
    await mounted.wrapper.find("[data-testid='monitor-bulk-watch-off']").trigger("click");
    await flushPromises();
    expect(mounted.invokeCalls).toContain('monitor/stop:{"connectionId":"c1"}');
    expect(mounted.wrapper.find("[data-testid='monitor-bulk-notice']").text()).toContain("Removed 1 servers");
    mounted.wrapper.unmount();
  });

  it("persists threshold edits and uses them for the issues filter", async () => {
    const mounted = await mountPanel({
      rows: [connectionRow("c1"), connectionRow("c2")],
      samples: {
        c1: snapshot("live", [sample(50)]),
        c2: snapshot("live", [sample(10)]),
      },
    });
    // 默认阈值 90：50% 不进 issues。
    await mounted.wrapper.find("[data-testid='monitor-filter-issues']").trigger("click");
    expect(mounted.wrapper.findAll("article")).toHaveLength(0);

    await mounted.wrapper.find("[data-testid='monitor-thresholds']").trigger("click");
    const cpu = mounted.wrapper.find("[data-testid='monitor-threshold-cpu']");
    await cpu.setValue(50);
    await cpu.trigger("change");
    expect(JSON.parse(pluginStore.getItem("ssh-monitor-thresholds") as string).cpuPct).toBe(50);
    // 阈值下调后 50% 成为 critical，issues 过滤只剩 c1。
    expect(mounted.wrapper.findAll("article").map((card) => card.attributes("data-connection-id"))).toEqual(["c1"]);
    mounted.wrapper.unmount();
  });

  it("wires the watch toggle to monitor/start and monitor/stop with the watched key persisted", async () => {
    const mounted = await mountPanel({ rows: [connectionRow("c1")] });
    // 未 watched：卡片头部显示「加入监控」。
    const add = mounted.wrapper.find("article[data-connection-id='c1'] button[aria-label='Add to monitor']");
    expect(add).toBeTruthy();
    await add!.trigger("click");
    await flushPromises();
    expect(mounted.invokeCalls).toContain('monitor/start:{"connectionId":"c1"}');
    const raw = JSON.parse(pluginStore.getItem(MONITOR_WATCHED_KEY) as string) as { watched: Record<string, { addedAt: number }> };
    expect(Object.keys(raw.watched)).toEqual(["c1"]);

    // 已 watched：按钮翻转为「移出监控」→ stop + 删键。
    const stop = mounted.wrapper.find("article[data-connection-id='c1'] button[aria-label='Remove from monitor']");
    expect(stop).toBeTruthy();
    await stop!.trigger("click");
    await flushPromises();
    expect(mounted.invokeCalls).toContain('monitor/stop:{"connectionId":"c1"}');
    const rawAfter = JSON.parse(pluginStore.getItem(MONITOR_WATCHED_KEY) as string) as { watched: Record<string, unknown> };
    expect(rawAfter.watched).toEqual({});
    mounted.wrapper.unmount();
  });
});

// 卡片检索（新特性）：多主机场按名称/类型/分组定位；空白分词 AND、标识字段
// 子序列模糊，全本地过滤。这里锁定「过滤 → 清空恢复 → 无命中空态」链路
// （纯函数语义在 lib/monitorSearch.spec.ts）。
describe("MonitorPanel 卡片检索", () => {
  const rows = [
    connectionRow("c1", { name: "Production DB", groupName: "prod" }),
    connectionRow("c2", { name: "staging-db-01", groupName: "stage" }),
    connectionRow("c3", { name: "cache" }),
  ];
  const cardNames = (wrapper: VueWrapper) => wrapper.findAll(".monitor-card-name").map((node) => node.text());

  it("filters by name/type/group, matches fuzzy subsequences, and clears", async () => {
    const mounted = await mountPanel({ rows });
    const search = mounted.wrapper.find("[data-testid='monitor-search']");
    expect(cardNames(mounted.wrapper)).toEqual(["Production DB", "staging-db-01", "cache"]);

    // 名称子串 + 分组名同词命中。
    await search.setValue("prod");
    expect(cardNames(mounted.wrapper)).toEqual(["Production DB"]);

    // 空白分词 AND：两个词都得命中（名称内）。
    await search.setValue("staging db");
    expect(cardNames(mounted.wrapper)).toEqual(["staging-db-01"]);

    // 子序列模糊："sgdb" 命中 "staging-db-01"。
    await search.setValue("sgdb");
    expect(cardNames(mounted.wrapper)).toEqual(["staging-db-01"]);

    // 命中最后一个卡片（名称子串）。
    await search.setValue("cache");
    expect(cardNames(mounted.wrapper)).toEqual(["cache"]);

    // 清空按钮恢复全量并复位输入框。
    await mounted.wrapper.find("[data-testid='monitor-search-clear']").trigger("click");
    expect((search.element as HTMLInputElement).value).toBe("");
    expect(cardNames(mounted.wrapper)).toEqual(["Production DB", "staging-db-01", "cache"]);
    mounted.wrapper.unmount();
  });

  it("shows the search-specific empty state instead of the empty-group copy", async () => {
    const mounted = await mountPanel({ rows });
    await mounted.wrapper.find("[data-testid='monitor-search']").setValue("zzz");
    expect(mounted.wrapper.findAll("article")).toHaveLength(0);
    expect(mounted.wrapper.find("[data-testid='monitor-empty-group']").exists()).toBe(false);
    const empty = mounted.wrapper.find("[data-testid='monitor-no-match']");
    expect(empty.exists()).toBe(true);
    expect(empty.text()).toBe("No hosts match the search");
    mounted.wrapper.unmount();
  });

  it("combines the search query with the status filter", async () => {
    const mounted = await mountPanel({
      rows,
      samples: { c1: snapshot("live", [sample(10)]), c2: snapshot("failed", [sample(20)]) },
    });
    await mounted.wrapper.find("[data-testid='monitor-filter-issues']").trigger("click");
    await mounted.wrapper.find("[data-testid='monitor-search']").setValue("db");
    // 状态筛 issues 只留 failed/unsupported，检索再按名称过滤。
    expect(mounted.wrapper.findAll("article").map((card) => card.attributes("data-connection-id"))).toEqual(["c2"]);
    mounted.wrapper.unmount();
  });

  // 回归：分组管理浮层外抽成 MonitorGroupManager.vue 后父模板必须保持组件
  // 导入（曾漏 import → 浮层永久不渲染、无任何既有用例报警）。
  it("opens the extracted group-manager overlay and creates a group", async () => {
    const mounted = await mountPanel({ rows });
    expect(mounted.wrapper.find("[data-testid='monitor-group-manager']").exists()).toBe(false);

    await mounted.wrapper.find("[data-testid='monitor-group-manage']").trigger("click");
    const manager = mounted.wrapper.find("[data-testid='monitor-group-manager']");
    expect(manager.exists()).toBe(true);

    await manager.find(".monitor-group-new input").setValue("Ops");
    await manager.find(".monitor-group-new").trigger("submit");
    await flushPromises();
    expect(mounted.wrapper.findAll(".monitor-group-row")).toHaveLength(1);
    // 新建后自动选中该组 tab。
    expect(mounted.wrapper.find(".monitor-tab.is-active").text()).toContain("Ops");

    await mounted.wrapper.find("[data-testid='monitor-group-close']").trigger("click");
    expect(mounted.wrapper.find("[data-testid='monitor-group-manager']").exists()).toBe(false);
    mounted.wrapper.unmount();
  });

  it("auto-selects the first configured group when the manager opens", async () => {
    pluginStore.setItem(
      MONITOR_GROUPS_KEY,
      JSON.stringify({ groups: [{ id: "g1", name: "Prod", color: "", connectionIds: ["c1"] }] }),
    );
    const mounted = await mountPanel({ rows: [connectionRow("c1")] });
    await mounted.wrapper.find("[data-testid='monitor-group-manage']").trigger("click");
    await flushPromises();
    // 浮层打开 → 编辑目标自动切到首个自建组（成员区依赖它）。
    expect(mounted.wrapper.find(".monitor-tab.is-active").text()).toContain("Prod");
    mounted.wrapper.unmount();
  });

  it("raises default root font-size to 16px and follows plugin font family/size settings live", async () => {
    const mounted = await mountPanel({ rows: [connectionRow("c1")] });
    expect(document.documentElement.style.fontSize).toBe("16px");

    persistTerminalFontSize(16);
    persistTerminalFontFamily("'JetBrains Mono', monospace");
    await flushPromises();

    expect(document.documentElement.style.fontSize).toBe("19.69px");
    expect(document.documentElement.style.getPropertyValue("--ui-font-family")).toContain("JetBrains Mono");
    expect(document.documentElement.style.getPropertyValue("--terminal-font-family")).toBe("'JetBrains Mono', monospace");

    mounted.wrapper.unmount();
    expect(document.documentElement.style.fontSize).toBe("");
  });
});
