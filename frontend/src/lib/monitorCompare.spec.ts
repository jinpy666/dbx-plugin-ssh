import { describe, expect, it } from "vitest";
import {
  alignMonitorSeries,
  buildCompareRow,
  defaultCompareOrder,
  pickCompareMetric,
  sortCompareRows,
  type MonitorCompareRow,
} from "./monitorCompare";
import { DEFAULT_MONITOR_THRESHOLDS, type MonitorHealth } from "./monitorHealth";
import type { MonitorSnapshot } from "./monitorProtocol";

function snapshot(overrides: Partial<MonitorSnapshot> = {}): MonitorSnapshot {
  return {
    state: "live",
    live: {
      t: 1000,
      cpuPct: 42,
      memTotalMb: 1000,
      memUsedMb: 250,
      netRxKbps: 10,
      netTxKbps: 5,
    },
    history: [],
    details: {
      load1: 0.5,
      load5: 0.4,
      load15: 0.3,
      uptimeSec: 7200,
      disks: [
        { mount: "/", totalKb: 1000, usedKb: 500 },
        { mount: "/data", totalKb: 1000, usedKb: 800 },
      ],
      users: [],
    },
    ...overrides,
  };
}

function health(level: MonitorHealth["level"]): MonitorHealth {
  return { level, reasons: [], cpuPct: null, memPct: null, diskPct: null };
}

function row(id: string, cpuPct: number | null, level: MonitorHealth["level"] = "ok"): MonitorCompareRow {
  return {
    id,
    name: id,
    state: "live",
    health: health(level),
    cpuPct,
    memPct: null,
    memUsedMb: null,
    memTotalMb: null,
    netRxKbps: null,
    netTxKbps: null,
    load1: null,
    diskPct: null,
    uptimeSec: null,
  };
}

describe("buildCompareRow", () => {
  it("maps live and detail fields", () => {
    const built = buildCompareRow({
      id: "a",
      name: "prod-a",
      index: 1,
      state: "live",
      privacy: false,
      snapshot: snapshot(),
      thresholds: DEFAULT_MONITOR_THRESHOLDS,
    });
    expect(built).toMatchObject({
      id: "a",
      name: "prod-a",
      state: "live",
      cpuPct: 42,
      memPct: 25,
      memUsedMb: 250,
      memTotalMb: 1000,
      netRxKbps: 10,
      netTxKbps: 5,
      load1: 0.5,
      diskPct: 80,
      uptimeSec: 7200,
    });
    expect(built.health.level).toBe("ok");
  });

  // issue #358：同名主机靠副标题区分；隐私模式下与名称一并隐藏。
  it("carries the identity detail and hides it in privacy mode", () => {
    const input = { id: "a", name: "prod-a", index: 1, state: "live", snapshot: snapshot(), thresholds: DEFAULT_MONITOR_THRESHOLDS, detail: "生产 · ops@10.0.0.5" };
    expect(buildCompareRow({ ...input, privacy: false }).detail).toBe("生产 · ops@10.0.0.5");
    expect(buildCompareRow({ ...input, privacy: true }).detail).toBe("");
  });

  it("masks names in privacy mode", () => {
    const built = buildCompareRow({
      id: "a",
      name: "secret-host",
      index: 3,
      state: "live",
      privacy: true,
      snapshot: snapshot(),
      thresholds: DEFAULT_MONITOR_THRESHOLDS,
    });
    expect(built.name).toBe("#3");
  });

  it("keeps metrics null without a snapshot", () => {
    const built = buildCompareRow({
      id: "a",
      name: "prod-a",
      index: 1,
      state: "connecting",
      privacy: false,
      snapshot: null,
      thresholds: DEFAULT_MONITOR_THRESHOLDS,
    });
    expect(built.cpuPct).toBeNull();
    expect(built.memPct).toBeNull();
    expect(built.diskPct).toBeNull();
    expect(built.uptimeSec).toBeNull();
  });
});

describe("sortCompareRows", () => {
  it("sorts numeric axes and keeps null last in both directions", () => {
    const rows = [row("a", 10), row("b", null), row("c", 30)];
    expect(sortCompareRows(rows, "cpu", "desc").map((entry) => entry.id)).toEqual(["c", "a", "b"]);
    expect(sortCompareRows(rows, "cpu", "asc").map((entry) => entry.id)).toEqual(["a", "c", "b"]);
  });

  it("is stable for equal values", () => {
    const rows = [row("a", 10), row("b", 10), row("c", 10)];
    expect(sortCompareRows(rows, "cpu", "desc").map((entry) => entry.id)).toEqual(["a", "b", "c"]);
  });

  it("sorts by name", () => {
    const rows = [row("b", 1), row("a", 2), row("c", 3)];
    expect(sortCompareRows(rows, "name", "asc").map((entry) => entry.id)).toEqual(["a", "b", "c"]);
  });
});

describe("defaultCompareOrder", () => {
  it("puts critical before warn before ok, then CPU desc", () => {
    const rows = [row("ok", 99, "ok"), row("warn", 50, "warn"), row("crit", 10, "critical"), row("warn2", 80, "warn")];
    expect(defaultCompareOrder(rows).map((entry) => entry.id)).toEqual(["crit", "warn2", "warn", "ok"]);
  });
});

describe("pickCompareMetric", () => {
  it("derives cpu, memory and network values", () => {
    const sample = snapshot().live!;
    expect(pickCompareMetric(sample, "cpu")).toBe(42);
    expect(pickCompareMetric(sample, "mem")).toBe(25);
    expect(pickCompareMetric(sample, "net")).toBe(15);
  });
});

describe("alignMonitorSeries", () => {
  it("buckets by second, keeps the last sample, and preserves gaps", () => {
    const aligned = alignMonitorSeries(
      {
        a: [
          { t: 1000, cpuPct: 1, memTotalMb: 1, memUsedMb: 0, netRxKbps: 0, netTxKbps: 0 },
          { t: 1300, cpuPct: 2, memTotalMb: 1, memUsedMb: 0, netRxKbps: 0, netTxKbps: 0 },
          { t: 2000, cpuPct: 3, memTotalMb: 1, memUsedMb: 0, netRxKbps: 0, netTxKbps: 0 },
          { t: 3000, gap: true },
          { t: 4000, cpuPct: 5, memTotalMb: 1, memUsedMb: 0, netRxKbps: 0, netTxKbps: 0 },
        ],
      },
      "cpu",
      4,
    );
    expect(aligned.times).toEqual([1, 2, 3, 4]);
    expect(aligned.series).toEqual([{ id: "a", values: [2, 3, null, 5] }]);
  });

  it("aligns hosts with offset timestamps and fills missing buckets", () => {
    const aligned = alignMonitorSeries(
      {
        a: [{ t: 5000, cpuPct: 10, memTotalMb: 1, memUsedMb: 0, netRxKbps: 0, netTxKbps: 0 }],
        b: [{ t: 5200, cpuPct: 20, memTotalMb: 1, memUsedMb: 0, netRxKbps: 0, netTxKbps: 0 }],
      },
      "cpu",
      2,
    );
    expect(aligned.times).toEqual([4, 5]);
    expect(aligned.series).toEqual([
      { id: "a", values: [null, 10] },
      { id: "b", values: [null, 20] },
    ]);
  });

  it("returns empty output without entries", () => {
    expect(alignMonitorSeries({}, "cpu", 10)).toEqual({ times: [], series: [] });
  });
});
