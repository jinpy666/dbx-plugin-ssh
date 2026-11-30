import { describe, expect, it } from "vitest";
import {
  DEFAULT_MONITOR_THRESHOLDS,
  countIssues,
  healthRank,
  monitorHealth,
  parseMonitorThresholds,
  serializeMonitorThresholds,
  worstDiskPct,
} from "./monitorHealth";
import type { MonitorSnapshot } from "./monitorProtocol";

function snapshot(overrides: Partial<MonitorSnapshot> = {}): MonitorSnapshot {
  return {
    state: "live",
    live: {
      t: 1000,
      cpuPct: 10,
      memTotalMb: 1000,
      memUsedMb: 200,
      netRxKbps: 1,
      netTxKbps: 1,
    },
    history: [],
    details: {
      load1: 0.1,
      load5: 0.1,
      load15: 0.1,
      uptimeSec: 3600,
      disks: [{ mount: "/", totalKb: 1000, usedKb: 100 }],
      users: [],
    },
    ...overrides,
  };
}

describe("parseMonitorThresholds", () => {
  it("falls back to defaults for null and malformed input", () => {
    expect(parseMonitorThresholds(null)).toEqual(DEFAULT_MONITOR_THRESHOLDS);
    expect(parseMonitorThresholds("not-json")).toEqual(DEFAULT_MONITOR_THRESHOLDS);
    expect(parseMonitorThresholds([1, 2])).toEqual(DEFAULT_MONITOR_THRESHOLDS);
  });

  it("clamps out-of-range and non-finite values per key", () => {
    expect(parseMonitorThresholds({ cpuPct: 120, memPct: 40, diskPct: Number.NaN })).toEqual({
      version: 1,
      cpuPct: 100,
      memPct: 50,
      diskPct: 90,
    });
  });

  it("accepts serialized JSON and preserves valid values", () => {
    const parsed = parseMonitorThresholds('{"version":1,"cpuPct":75,"memPct":80.6,"diskPct":85}');
    expect(parsed).toEqual({ version: 1, cpuPct: 75, memPct: 81, diskPct: 85 });
  });
});

describe("serializeMonitorThresholds", () => {
  it("normalizes before serializing", () => {
    expect(JSON.parse(serializeMonitorThresholds({ version: 1, cpuPct: 120, memPct: 0, diskPct: 70 }))).toEqual({
      version: 1,
      cpuPct: 100,
      memPct: 50,
      diskPct: 70,
    });
  });
});

describe("monitorHealth", () => {
  it("marks failed and unsupported tasks critical", () => {
    expect(monitorHealth("failed", null, DEFAULT_MONITOR_THRESHOLDS).level).toBe("critical");
    expect(monitorHealth("unsupported", null, DEFAULT_MONITOR_THRESHOLDS).level).toBe("critical");
  });

  it("classifies CPU at and around the threshold", () => {
    const hot = snapshot({ live: { ...snapshot().live!, cpuPct: 95 } });
    const warm = snapshot({ live: { ...snapshot().live!, cpuPct: 85 } });
    expect(monitorHealth("live", hot, DEFAULT_MONITOR_THRESHOLDS).level).toBe("critical");
    expect(monitorHealth("live", warm, DEFAULT_MONITOR_THRESHOLDS).level).toBe("warn");
    expect(monitorHealth("live", snapshot(), DEFAULT_MONITOR_THRESHOLDS).level).toBe("ok");
  });

  it("computes memory percentage from live counters", () => {
    const full = snapshot({ live: { ...snapshot().live!, memUsedMb: 920 } });
    const health = monitorHealth("live", full, DEFAULT_MONITOR_THRESHOLDS);
    expect(health.memPct).toBe(92);
    expect(health.level).toBe("critical");
  });

  it("uses the fullest mount for the disk axis", () => {
    const fullDisk = snapshot({
      details: {
        ...snapshot().details!,
        disks: [
          { mount: "/", totalKb: 1000, usedKb: 100 },
          { mount: "/data", totalKb: 1000, usedKb: 910 },
        ],
      },
    });
    expect(worstDiskPct(fullDisk)).toBe(91);
    const health = monitorHealth("live", fullDisk, DEFAULT_MONITOR_THRESHOLDS);
    expect(health.diskPct).toBe(91);
    expect(health.reasons.some((reason) => reason.values?.metricKey === "monitor.compareDisk")).toBe(true);
    expect(health.level).toBe("critical");
  });

  it("returns ok with null metrics when there is no snapshot", () => {
    const health = monitorHealth("connecting", null, DEFAULT_MONITOR_THRESHOLDS);
    expect(health).toEqual({ level: "ok", reasons: [], cpuPct: null, memPct: null, diskPct: null });
  });

  it("warn reason states the real warn band instead of the hard limit", () => {
    const warm = snapshot({ live: { ...snapshot().live!, cpuPct: 85 } });
    const health = monitorHealth("live", warm, DEFAULT_MONITOR_THRESHOLDS);
    expect(health.level).toBe("warn");
    expect(health.reasons).toHaveLength(1);
    expect(health.reasons[0]).toEqual({
      key: "monitor.healthMetricWarn",
      values: { metricKey: "monitor.cpu", pct: 85, limit: 90, warn: 81 },
    });
  });

  it("keeps every reason and the highest level", () => {
    const hot = snapshot({
      live: { ...snapshot().live!, cpuPct: 95, memUsedMb: 850 },
      details: {
        ...snapshot().details!,
        disks: [{ mount: "/", totalKb: 100, usedKb: 95 }],
      },
    });
    const health = monitorHealth("live", hot, DEFAULT_MONITOR_THRESHOLDS);
    expect(health.level).toBe("critical");
    expect(health.reasons).toHaveLength(3);
  });
});

describe("rank and issue count", () => {
  it("orders levels and counts non-ok rows", () => {
    expect(healthRank("critical")).toBeGreaterThan(healthRank("warn"));
    expect(healthRank("warn")).toBeGreaterThan(healthRank("ok"));
    const rows = [
      { health: { level: "ok" as const, reasons: [], cpuPct: null, memPct: null, diskPct: null } },
      { health: { level: "warn" as const, reasons: [], cpuPct: null, memPct: null, diskPct: null } },
      { health: { level: "critical" as const, reasons: [], cpuPct: null, memPct: null, diskPct: null } },
    ];
    expect(countIssues(rows)).toBe(2);
  });
});
