// 监控面板健康模型（DESIGN_MONITOR_PANEL §12.3）：阈值 wire 拆装 + 主机等级。
//
// 纯函数：面板/对比抽屉/卡片都从同一处取等级，避免三套阈值语义。等级只影响
// 展示与 issues 过滤，不改采集频率，也不要求后端新增协议。
import type { MonitorSnapshot } from "./monitorProtocol";

export const MONITOR_THRESHOLDS_KEY = "ssh-monitor-thresholds";

export interface MonitorThresholds {
  version: 1;
  cpuPct: number;
  memPct: number;
  diskPct: number;
}

export const DEFAULT_MONITOR_THRESHOLDS: MonitorThresholds = {
  version: 1,
  cpuPct: 90,
  memPct: 90,
  diskPct: 90,
};

const MIN_THRESHOLD = 50;
const MAX_THRESHOLD = 100;
/** warn 带：达到阈值的 90% 即提示，但不判 critical。 */
const WARN_RATIO = 0.9;

export type MonitorHealthLevel = "ok" | "warn" | "critical";

export interface MonitorHealthReason {
  /** i18n 键；渲染方用自己的 `t` 翻译，避免纯逻辑层写死语言。 */
  key: string;
  values?: Record<string, string | number>;
}

export interface MonitorHealth {
  level: MonitorHealthLevel;
  /** 触发原因（tooltip 用）；等级 ok 时为空。 */
  reasons: MonitorHealthReason[];
  cpuPct: number | null;
  memPct: number | null;
  diskPct: number | null;
}

function metricReason(
  key: string,
  metricKey: string,
  pct: number,
  limit: number,
  extra: Record<string, number> = {},
): MonitorHealthReason {
  return { key, values: { metricKey, pct, limit, ...extra } };
}

/** 把 reason 里的 metricKey 换成当前语言的实际指标名。 */
export function formatHealthReason(
  reason: MonitorHealthReason,
  t: (key: string, values?: Record<string, string | number>) => string,
): string {
  const values: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(reason.values ?? {})) {
    values[key] = key === "metricKey" && typeof value === "string" ? t(value) : value;
  }
  return t(reason.key, values);
}

export function formatHealthReasons(
  reasons: readonly MonitorHealthReason[],
  t: (key: string, values?: Record<string, string | number>) => string,
): string {
  return reasons.map((reason) => formatHealthReason(reason, t)).join(" · ");
}

function clampThreshold(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, Math.round(value)));
}

/**
 * 阈值 wire 解析：接受已序列化 JSON 字符串或对象；任何坏形态整体回落默认值，
 * 单键坏只回落该键。宿主 storage 缺失/损坏时面板必须仍可用。
 */
export function parseMonitorThresholds(raw: unknown): MonitorThresholds {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return { ...DEFAULT_MONITOR_THRESHOLDS };
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ...DEFAULT_MONITOR_THRESHOLDS };
  }
  const record = value as Partial<Record<keyof MonitorThresholds, unknown>>;
  return {
    version: 1,
    cpuPct: clampThreshold(record.cpuPct, DEFAULT_MONITOR_THRESHOLDS.cpuPct),
    memPct: clampThreshold(record.memPct, DEFAULT_MONITOR_THRESHOLDS.memPct),
    diskPct: clampThreshold(record.diskPct, DEFAULT_MONITOR_THRESHOLDS.diskPct),
  };
}

export function serializeMonitorThresholds(value: MonitorThresholds): string {
  return JSON.stringify(parseMonitorThresholds(value));
}

function percent(part: number, total: number): number | null {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return null;
  return (part / total) * 100;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 最满挂载的 used/total 百分比；无磁盘明细返回 null。 */
export function worstDiskPct(snapshot: MonitorSnapshot | null | undefined): number | null {
  const disks = snapshot?.details?.disks ?? [];
  let worst: number | null = null;
  for (const disk of disks) {
    const pct = percent(disk.usedKb, disk.totalKb);
    if (pct === null) continue;
    if (worst === null || pct > worst) worst = pct;
  }
  return worst === null ? null : round1(worst);
}

function classify(
  pct: number | null,
  threshold: number,
  metricKey: string,
  reasons: MonitorHealthReason[],
): MonitorHealthLevel {
  if (pct === null) return "ok";
  const measured = round1(pct);
  if (pct >= threshold) {
    reasons.push(metricReason("monitor.healthMetricCritical", metricKey, measured, threshold));
    return "critical";
  }
  // 预警带用真实比较值（threshold×0.9），不能写成“85% ≥ 90%”。
  if (pct >= threshold * WARN_RATIO) {
    reasons.push(
      metricReason("monitor.healthMetricWarn", metricKey, measured, threshold, {
        warn: round1(threshold * WARN_RATIO),
      }),
    );
    return "warn";
  }
  return "ok";
}

const LEVEL_RANK: Record<MonitorHealthLevel, number> = { ok: 0, warn: 1, critical: 2 };

export function healthRank(level: MonitorHealthLevel): number {
  return LEVEL_RANK[level];
}

/**
 * 主机健康等级：任务失败/不支持直接 critical；否则按 CPU/内存/最满磁盘与阈值比。
 * `state` 用面板的任务状态（`stateOf`），不依赖 snapshot.state。
 */
export function monitorHealth(
  state: string,
  snapshot: MonitorSnapshot | null | undefined,
  thresholds: MonitorThresholds,
): MonitorHealth {
  const live = snapshot?.live ?? null;
  const cpuPct = live ? round1(live.cpuPct) : null;
  const memPct = live ? percent(live.memUsedMb, live.memTotalMb) : null;
  const diskPct = worstDiskPct(snapshot);
  const reasons: MonitorHealthReason[] = [];
  let level: MonitorHealthLevel = "ok";

  if (state === "failed" || state === "unsupported") {
    reasons.push({
      key: state === "failed" ? "monitor.healthStateFailed" : "monitor.healthStateUnsupported",
    });
    level = "critical";
  }

  const bump = (next: MonitorHealthLevel) => {
    if (healthRank(next) > healthRank(level)) level = next;
  };
  bump(classify(cpuPct, thresholds.cpuPct, "monitor.cpu", reasons));
  bump(classify(memPct, thresholds.memPct, "monitor.memory", reasons));
  bump(classify(diskPct, thresholds.diskPct, "monitor.compareDisk", reasons));

  if (level === "ok") reasons.length = 0;
  return {
    level,
    reasons,
    cpuPct: cpuPct === null ? null : round1(cpuPct),
    memPct: memPct === null ? null : round1(memPct),
    diskPct,
  };
}

export function countIssues(rows: ReadonlyArray<{ health: MonitorHealth }>): number {
  return rows.filter((row) => row.health.level !== "ok").length;
}
