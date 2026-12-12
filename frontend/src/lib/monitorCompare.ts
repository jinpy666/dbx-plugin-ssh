// 多主机对照数据（DESIGN_MONITOR_PANEL §12.2）：指标行、排序、曲线对齐。
//
// 纯函数，数据全部来自现有 monitor/snapshot：live 出实时值、details 出
// load/磁盘/uptime、history 出曲线。不新增聚合协议，也不改轮询节奏。
import { healthRank, monitorHealth, worstDiskPct, type MonitorHealth, type MonitorThresholds } from "./monitorHealth";
import type { MonitorHistoryEntry, MonitorSample, MonitorSnapshot } from "./monitorProtocol";

export interface MonitorCompareRow {
  id: string;
  name: string;
  state: string;
  health: MonitorHealth;
  cpuPct: number | null;
  memPct: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
  netRxKbps: number | null;
  netTxKbps: number | null;
  load1: number | null;
  diskPct: number | null;
  uptimeSec: number | null;
  /** 同名主机的区分信息（issue #358）：`分组 · user@host`；隐私模式/未知为空。 */
  detail?: string;
}

export type MonitorCompareSortKey =
  | "name"
  | "state"
  | "cpu"
  | "mem"
  | "netRx"
  | "netTx"
  | "load"
  | "disk"
  | "uptime";

export type MonitorCompareMetric = "cpu" | "mem" | "net";

/** 状态排序权重（降序时 live 在前，失败沉底）。 */
const STATE_RANK: Record<string, number> = {
  live: 4,
  connecting: 3,
  stopped: 2,
  unsupported: 1,
  failed: 0,
};

function isGap(entry: MonitorHistoryEntry): boolean {
  return (entry as { gap?: unknown }).gap === true;
}

function memPctOf(sample: MonitorSample | null | undefined): number | null {
  if (!sample || sample.memTotalMb <= 0) return null;
  return Math.round((sample.memUsedMb / sample.memTotalMb) * 1000) / 10;
}

export function buildCompareRow(input: {
  id: string;
  name: string;
  index: number;
  state: string;
  privacy: boolean;
  snapshot: MonitorSnapshot | null | undefined;
  thresholds: MonitorThresholds;
  detail?: string;
}): MonitorCompareRow {
  const live = input.snapshot?.live ?? null;
  const details = input.snapshot?.details ?? null;
  return {
    id: input.id,
    name: input.privacy ? `#${input.index}` : input.name,
    detail: input.privacy ? "" : (input.detail ?? ""),
    state: input.state,
    health: monitorHealth(input.state, input.snapshot, input.thresholds),
    cpuPct: live ? Math.round(live.cpuPct * 10) / 10 : null,
    memPct: memPctOf(live),
    memUsedMb: live ? live.memUsedMb : null,
    memTotalMb: live ? live.memTotalMb : null,
    netRxKbps: live ? live.netRxKbps : null,
    netTxKbps: live ? live.netTxKbps : null,
    load1: details ? details.load1 : null,
    diskPct: worstDiskPct(input.snapshot),
    uptimeSec: details ? details.uptimeSec : null,
  };
}

function valueFor(row: MonitorCompareRow, key: Exclude<MonitorCompareSortKey, "name">): number {
  switch (key) {
    case "state":
      return STATE_RANK[row.state] ?? -1;
    case "cpu":
      return row.cpuPct ?? Number.NaN;
    case "mem":
      return row.memPct ?? Number.NaN;
    case "netRx":
      return row.netRxKbps ?? Number.NaN;
    case "netTx":
      return row.netTxKbps ?? Number.NaN;
    case "load":
      return row.load1 ?? Number.NaN;
    case "disk":
      return row.diskPct ?? Number.NaN;
    case "uptime":
      return row.uptimeSec ?? Number.NaN;
  }
}

/**
 * 稳定排序：null 恒沉底（升降序一致），同值时保持输入顺序。
 * 默认顺序由 `defaultCompareOrder` 提供（异常等级优先）。
 */
export function sortCompareRows(
  rows: readonly MonitorCompareRow[],
  key: MonitorCompareSortKey,
  dir: "asc" | "desc",
): MonitorCompareRow[] {
  const factor = dir === "asc" ? 1 : -1;
  return [...rows].sort((left, right) => {
    if (key === "name") {
      return left.name.localeCompare(right.name) * factor;
    }
    const leftValue = valueFor(left, key);
    const rightValue = valueFor(right, key);
    const leftNull = Number.isNaN(leftValue);
    const rightNull = Number.isNaN(rightValue);
    if (leftNull && rightNull) return 0;
    if (leftNull) return 1;
    if (rightNull) return -1;
    if (leftValue === rightValue) return 0;
    return leftValue < rightValue ? -factor : factor;
  });
}

/** 打开抽屉/首次渲染的默认序：异常等级降序，同级 CPU 降序，null 沉底。 */
export function defaultCompareOrder(rows: readonly MonitorCompareRow[]): MonitorCompareRow[] {
  return [...rows].sort((left, right) => {
    const byHealth = healthRank(right.health.level) - healthRank(left.health.level);
    if (byHealth !== 0) return byHealth;
    if (left.cpuPct === null && right.cpuPct === null) return 0;
    if (left.cpuPct === null) return 1;
    if (right.cpuPct === null) return -1;
    return right.cpuPct - left.cpuPct;
  });
}

export function pickCompareMetric(sample: MonitorSample, metric: MonitorCompareMetric): number {
  switch (metric) {
    case "cpu":
      return sample.cpuPct;
    case "mem":
      return sample.memTotalMb > 0 ? (sample.memUsedMb / sample.memTotalMb) * 100 : 0;
    case "net":
      return sample.netRxKbps + sample.netTxKbps;
  }
}

export interface AlignedMonitorSeries {
  /** 每桶起点（Unix 秒），下标与 values 对齐。 */
  times: number[];
  series: Array<{ id: string; values: Array<number | null> }>;
}

/**
 * 按 1s 桶对齐多主机曲线：以所有样本的最大时间戳为右端，取 `windowSec` 个桶；
 * 同桶多条样本取最后一条（Gap 视作 null），缺桶为 null。不做任何插值。
 */
export function alignMonitorSeries(
  entriesByHost: Record<string, readonly MonitorHistoryEntry[]>,
  metric: MonitorCompareMetric,
  windowSec: number,
): AlignedMonitorSeries {
  const window = Math.max(1, Math.floor(windowSec));
  let newest: number | null = null;
  for (const entries of Object.values(entriesByHost)) {
    for (const entry of entries) {
      if (newest === null || entry.t > newest) newest = entry.t;
    }
  }
  if (newest === null) return { times: [], series: [] };

  const nowSec = Math.floor(newest / 1000);
  const startSec = nowSec - window + 1;
  const times = Array.from({ length: window }, (_, index) => startSec + index);
  const series = Object.entries(entriesByHost).map(([id, entries]) => {
    const buckets = new Map<number, number | null>();
    for (const entry of entries) {
      const bucket = Math.floor(entry.t / 1000);
      if (bucket < startSec || bucket > nowSec) continue;
      buckets.set(bucket, isGap(entry) ? null : pickCompareMetric(entry as MonitorSample, metric));
    }
    return {
      id,
      values: times.map((second) => (buckets.has(second) ? buckets.get(second)! : null)),
    };
  });
  return { times, series };
}
