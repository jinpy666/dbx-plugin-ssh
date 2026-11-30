import { describe, expect, it } from "vitest";
import { useMonitorHealth } from "./useMonitorHealth";
import { DEFAULT_MONITOR_THRESHOLDS, MONITOR_THRESHOLDS_KEY } from "../lib/monitorHealth";

function memoryStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    snapshot: () => map,
  };
}

describe("useMonitorHealth", () => {
  it("starts from defaults when storage is empty", () => {
    const health = useMonitorHealth({ storage: memoryStorage() });
    expect(health.thresholds.value).toEqual(DEFAULT_MONITOR_THRESHOLDS);
  });

  it("hydrates and persists threshold updates", () => {
    const storage = memoryStorage({ [MONITOR_THRESHOLDS_KEY]: '{"version":1,"cpuPct":70,"memPct":80,"diskPct":85}' });
    const health = useMonitorHealth({ storage });
    expect(health.thresholds.value.cpuPct).toBe(70);

    health.setThresholds({ cpuPct: 95 });
    expect(health.thresholds.value).toEqual({ version: 1, cpuPct: 95, memPct: 80, diskPct: 85 });
    expect(JSON.parse(storage.snapshot().get(MONITOR_THRESHOLDS_KEY)!)).toEqual({
      version: 1,
      cpuPct: 95,
      memPct: 80,
      diskPct: 85,
    });
  });

  it("clamps bad updates and resets to defaults", () => {
    const health = useMonitorHealth({ storage: memoryStorage() });
    health.setThresholds({ cpuPct: 120, memPct: 10 });
    expect(health.thresholds.value.cpuPct).toBe(100);
    expect(health.thresholds.value.memPct).toBe(50);
    health.resetThresholds();
    expect(health.thresholds.value).toEqual(DEFAULT_MONITOR_THRESHOLDS);
  });

  it("keeps working when storage throws", () => {
    const storage = {
      getItem: () => {
        throw new Error("storage unavailable");
      },
      setItem: () => {
        throw new Error("storage unavailable");
      },
    };
    const health = useMonitorHealth({ storage });
    expect(health.thresholds.value).toEqual(DEFAULT_MONITOR_THRESHOLDS);
    health.setThresholds({ cpuPct: 80 });
    expect(health.thresholds.value.cpuPct).toBe(80);
  });
});
