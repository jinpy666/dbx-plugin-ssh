// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import MonitorCompareDrawer from "./MonitorCompareDrawer.vue";
import type { MonitorCompareRow } from "../lib/monitorCompare";
import type { MonitorHealth } from "../lib/monitorHealth";
import type { MonitorHistoryEntry } from "../lib/monitorProtocol";

const t = (key: string) => key;

function health(level: MonitorHealth["level"]): MonitorHealth {
  return { level, reasons: level === "ok" ? [] : [{ key: `reason:${level}` }], cpuPct: null, memPct: null, diskPct: null };
}

function row(id: string, cpuPct: number, level: MonitorHealth["level"] = "ok"): MonitorCompareRow {
  return {
    id,
    name: id.toUpperCase(),
    state: "live",
    health: health(level),
    cpuPct,
    memPct: 25,
    memUsedMb: 250,
    memTotalMb: 1000,
    netRxKbps: 10,
    netTxKbps: 5,
    load1: 0.5,
    diskPct: 80,
    uptimeSec: 7200,
  };
}

function history(): MonitorHistoryEntry[] {
  return [1000, 2000, 3000].map((tick) => ({
    t: tick,
    cpuPct: tick / 1000,
    memTotalMb: 1000,
    memUsedMb: 250,
    netRxKbps: 1,
    netTxKbps: 1,
  }));
}

function mountDrawer(rows = [row("b", 20, "warn"), row("a", 60, "critical")]) {
  return mount(MonitorCompareDrawer, {
    props: {
      rows,
      entriesByHost: { a: history(), b: history() },
      metric: "cpu" as const,
      t,
    },
  });
}

describe("MonitorCompareDrawer", () => {
  it("shows critical rows first by default", () => {
    const wrapper = mountDrawer();
    const ids = wrapper.findAll('[data-testid="monitor-compare-row"]').map((node) => node.text());
    expect(ids[0]).toContain("A");
    expect(ids[1]).toContain("B");
  });

  it("sorts by a clicked column", async () => {
    const wrapper = mountDrawer();
    await wrapper.get('[data-testid="monitor-compare-th-cpu"] button').trigger("click");
    const texts = wrapper.findAll('[data-testid="monitor-compare-row"]').map((node) => node.text());
    expect(texts[0]).toContain("A");
    await wrapper.get('[data-testid="monitor-compare-th-cpu"] button').trigger("click");
    const ascending = wrapper.findAll('[data-testid="monitor-compare-row"]').map((node) => node.text());
    expect(ascending[0]).toContain("B");
  });

  it("emits open-terminal when a row is clicked", async () => {
    const wrapper = mountDrawer();
    await wrapper.get('[data-testid="monitor-compare-row"]').trigger("click");
    const emitted = wrapper.emitted("open-terminal");
    expect(emitted).toHaveLength(1);
    expect((emitted![0][0] as MonitorCompareRow).id).toBe("a");
  });

  it("locates a card without opening its terminal", async () => {
    const wrapper = mountDrawer();
    await wrapper.get('[data-testid="monitor-compare-locate-b"]').trigger("click");
    expect(wrapper.emitted("locate")?.[0]).toEqual(["b"]);
    expect(wrapper.emitted("open-terminal")).toBeUndefined();
  });

  it("hides a series from the legend", async () => {
    const wrapper = mountDrawer();
    const before = wrapper.findAll('[data-testid="monitor-compare-series"]').length;
    expect(before).toBeGreaterThan(0);
    await wrapper.get('[data-testid="monitor-compare-legend-a"]').trigger("click");
    await wrapper.get('[data-testid="monitor-compare-legend-b"]').trigger("click");
    expect(wrapper.findAll('[data-testid="monitor-compare-series"]')).toHaveLength(0);
  });

  it("emits metric changes and renders the empty state", async () => {
    const wrapper = mountDrawer();
    await wrapper.get('[data-testid="monitor-compare-metric-net"]').trigger("click");
    expect(wrapper.emitted("update:metric")?.[0]).toEqual(["net"]);

    const empty = mountDrawer([]);
    expect(empty.text()).toContain("monitor.compareEmpty");
    expect(empty.find('[data-testid="monitor-compare-table"]').exists()).toBe(false);
  });
});
