// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { useMonitorBulkActions } from "./useMonitorBulkActions";
import type { MonitorConnectionRow, MonitorSnapshot } from "../lib/monitorProtocol";
import type { MonitorGroupView } from "./useMonitorGrouping";
import { DEFAULT_MONITOR_THRESHOLDS } from "../lib/monitorHealth";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key;

function row(id: string, connected = true): MonitorConnectionRow {
  return { id, name: id.toUpperCase(), dbType: "ssh", connected, isConnected: connected };
}

function snapshot(): MonitorSnapshot {
  return {
    state: "live",
    live: { t: 1, cpuPct: 10, memTotalMb: 100, memUsedMb: 10, netRxKbps: 1, netTxKbps: 1 },
    history: [],
    details: { load1: 0.1, load5: 0.1, load15: 0.1, uptimeSec: 1, disks: [], users: [] },
  };
}

function setup(rows: MonitorConnectionRow[]) {
  const connections = ref(rows);
  const snapshots = ref(Object.fromEntries(rows.map((entry) => [entry.id, snapshot()])));
  const tasks = ref(rows.map((entry) => ({ connectionId: entry.id, state: "live" })));
  const privacy = ref(false);
  const thresholds = ref({ ...DEFAULT_MONITOR_THRESHOLDS });
  const group: MonitorGroupView = { id: "g", name: "Group", rows };
  const toggleWatch = vi.fn(async (_connectionId: string, _on: boolean) => {});
  const openTerminal = vi.fn((_row: MonitorConnectionRow) => {});
  const openSplitGroup = vi.fn((_main: MonitorConnectionRow, _rest: MonitorConnectionRow[]) => {});
  const actions = useMonitorBulkActions({
    connections,
    snapshots,
    tasks,
    privacy,
    thresholds,
    visibleGroups: () => [group],
    cardEntries: (view) =>
      view.rows.map((entry) => ({ row: entry, privacyIndex: 1, state: "live", watched: true })),
    stateOf: () => "live",
    toggleWatch,
    openTerminal,
    openSplitGroup,
    t,
    healthFor: () => ({ level: "ok", reasons: [], cpuPct: null, memPct: null, diskPct: null }),
    terminalConfirmThreshold: 2,
  });
  return { actions, toggleWatch, openTerminal, openSplitGroup, privacy };
}

describe("useMonitorBulkActions", () => {
  it("selects all visible and toggles watch sequentially in selection order", async () => {
    const { actions, toggleWatch } = setup([row("a"), row("b"), row("c")]);
    actions.selectAllVisible();
    expect(actions.count.value).toBe(3);
    await actions.bulkWatch(false);
    expect(toggleWatch.mock.calls.map((call) => call[0])).toEqual(["a", "b", "c"]);
    expect(actions.bulkNotice.value).toContain("monitor.bulkWatchResultOff");
  });

  it("keeps toggling after a host fails and reports both counts", async () => {
    const { actions, toggleWatch } = setup([row("a"), row("b"), row("c")]);
    toggleWatch.mockImplementation(async (connectionId: string) => {
      if (connectionId === "b") throw new Error("boom");
    });
    actions.selectAllVisible();
    await actions.bulkWatch(true);
    expect(toggleWatch.mock.calls.map((call) => call[0])).toEqual(["a", "b", "c"]);
    expect(actions.bulkNotice.value).toContain('"count":2');
    expect(actions.bulkNotice.value).toContain('"failed":1');
  });

  it("builds compare rows with privacy indexes and falls back to visible rows", () => {
    const { actions, privacy } = setup([row("a"), row("b")]);
    expect(actions.compareRows.value.map((entry) => entry.id)).toEqual(["a", "b"]);
    privacy.value = true;
    expect(actions.compareRows.value.map((entry) => entry.name)).toEqual(["#1", "#2"]);
    expect(actions.compareEntries.value.a).toEqual([]);
  });

  // issue #358：对比行带上「分组 · user@host」副标题，隐私模式下隐藏。
  it("carries the identity detail into compare rows", () => {
    const { actions, privacy } = setup([{ ...row("a"), host: "10.0.0.5", username: "ops", groupName: "生产" }, row("b")]);
    expect(actions.compareRows.value.map((entry) => entry.detail)).toEqual(["生产 · ops@10.0.0.5", ""]);
    privacy.value = true;
    expect(actions.compareRows.value.map((entry) => entry.detail)).toEqual(["", ""]);
  });

  it("confirms before opening more terminals than the threshold", () => {
    const { actions, openTerminal } = setup([row("a"), row("b"), row("c")]);
    actions.selectAllVisible();
    actions.requestBulkTerminals();
    expect(openTerminal).not.toHaveBeenCalled();
    expect(actions.bulkTerminalConfirm.value?.map((entry) => entry.id)).toEqual(["a", "b", "c"]);

    actions.confirmBulkTerminals();
    expect(openTerminal.mock.calls.map((call) => call[0].id)).toEqual(["a", "b", "c"]);
    expect(actions.bulkTerminalConfirm.value).toBeNull();
  });

  it("opens terminals immediately at or below the threshold and skips disconnected", () => {
    const { actions, openTerminal } = setup([row("a"), row("b", false)]);
    actions.selectAllVisible();
    actions.requestBulkTerminals();
    expect(openTerminal.mock.calls.map((call) => call[0].id)).toEqual(["a"]);
  });

  it("tells the user how many disconnected hosts were skipped when opening terminals", () => {
    const { actions, openTerminal } = setup([row("a"), row("b", false)]);
    actions.selectAllVisible();
    actions.requestBulkTerminals();
    expect(openTerminal).toHaveBeenCalledTimes(1);
    expect(actions.bulkNotice.value).toBe('monitor.bulkTerminalsSkipped:{"count":1}');
  });

  it("gives feedback instead of silence when no selected host is connected", () => {
    const { actions, openTerminal } = setup([row("a", false), row("b", false)]);
    actions.selectAllVisible();
    actions.requestBulkTerminals();
    expect(openTerminal).not.toHaveBeenCalled();
    expect(actions.bulkNotice.value).toBe('monitor.bulkTerminalsSkipped:{"count":2}');
  });

  // #327 多选分屏打开
  it("opens the selection as one split group with a connected host as the main pane", () => {
    const { actions, openSplitGroup, openTerminal } = setup([row("a", false), row("b"), row("c")]);
    actions.selectAllVisible();
    actions.requestSplitGroup();
    expect(openTerminal).not.toHaveBeenCalled();
    expect(openSplitGroup).toHaveBeenCalledTimes(1);
    const [main, rest] = openSplitGroup.mock.calls[0];
    expect(main.id).toBe("b");
    expect(rest.map((entry) => entry.id)).toEqual(["c", "a"]);
    expect(actions.bulkNotice.value).toContain("monitor.bulkSplitOpening");
  });

  it("refuses more than 20 hosts with an explicit message and opens nothing", () => {
    const rows = Array.from({ length: 23 }, (_, i) => row(`h${i}`));
    const { actions, openSplitGroup } = setup(rows);
    actions.selectAllVisible();
    actions.requestSplitGroup();
    expect(openSplitGroup).not.toHaveBeenCalled();
    expect(actions.bulkNotice.value).toBe('monitor.bulkSplitLimit:{"max":20,"count":23,"over":3}');
  });

  it("accepts exactly 20 hosts", () => {
    const rows = Array.from({ length: 20 }, (_, i) => row(`h${i}`));
    const { actions, openSplitGroup } = setup(rows);
    actions.selectAllVisible();
    actions.requestSplitGroup();
    expect(openSplitGroup).toHaveBeenCalledTimes(1);
    expect(openSplitGroup.mock.calls[0][1]).toHaveLength(19);
  });
});
