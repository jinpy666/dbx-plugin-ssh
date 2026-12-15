<script setup lang="ts">
// 多主机对比抽屉（DESIGN_MONITOR_PANEL §12.2）：指标表 + 跨主机叠加曲线。
// 数据由面板从现有 snapshot 派生；本组件只做排序/图例/渲染，不发 RPC。
import { computed, ref } from "vue";
import { X } from "@lucide/vue";
import {
  alignMonitorSeries,
  defaultCompareOrder,
  sortCompareRows,
  type MonitorCompareMetric,
  type MonitorCompareRow,
  type MonitorCompareSortKey,
} from "../lib/monitorCompare";
import type { MonitorHistoryEntry } from "../lib/monitorProtocol";
import { formatHealthReasons } from "../lib/monitorHealth";
import { GROUP_COLOR_PALETTE } from "./MonitorCard.vue";

const props = defineProps<{
  rows: MonitorCompareRow[];
  entriesByHost: Record<string, readonly MonitorHistoryEntry[]>;
  metric: MonitorCompareMetric;
  t: (key: string, values?: Record<string, string | number>) => string;
}>();

const emit = defineEmits<{
  (event: "close"): void;
  (event: "open-terminal", row: MonitorCompareRow): void;
  (event: "locate", id: string): void;
  (event: "update:metric", metric: MonitorCompareMetric): void;
}>();

type SortState = MonitorCompareSortKey | "health";

const sortKey = ref<SortState>("health");
const sortDir = ref<"asc" | "desc">("desc");
const hiddenIds = ref<string[]>([]);

const displayRows = computed(() =>
  sortKey.value === "health"
    ? defaultCompareOrder(props.rows)
    : sortCompareRows(props.rows, sortKey.value, sortDir.value),
);

const aligned = computed(() => alignMonitorSeries(props.entriesByHost, props.metric, 120));

const chartMax = computed(() => {
  let max = 0;
  for (const series of aligned.value.series) {
    if (hiddenIds.value.includes(series.id)) continue;
    for (const value of series.values) {
      if (value !== null && value > max) max = value;
    }
  }
  return max > 0 ? max : 1;
});

/** null 处断线：把每条曲线切成若干 polyline 段。 */
function segments(values: Array<number | null>): string[] {
  const width = 600;
  const height = 160;
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const paths: string[] = [];
  let current: string[] = [];
  values.forEach((value, index) => {
    if (value === null) {
      if (current.length > 1) paths.push(current.join(" "));
      current = [];
      return;
    }
    const x = index * step;
    const y = height - Math.min(1, Math.max(0, value / chartMax.value)) * (height - 10);
    current.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  if (current.length > 1) paths.push(current.join(" "));
  return paths;
}

const visibleSeries = computed(() =>
  aligned.value.series
    .map((series, index) => ({
      ...series,
      color: GROUP_COLOR_PALETTE[index % GROUP_COLOR_PALETTE.length],
      row: props.rows.find((row) => row.id === series.id),
      hidden: hiddenIds.value.includes(series.id),
    }))
    .filter((series) => !series.hidden),
);

function toggleSort(key: MonitorCompareSortKey): void {
  if (sortKey.value === key) {
    sortDir.value = sortDir.value === "asc" ? "desc" : "asc";
    return;
  }
  sortKey.value = key;
  sortDir.value = key === "name" ? "asc" : "desc";
}

function toggleHidden(id: string): void {
  hiddenIds.value = hiddenIds.value.includes(id)
    ? hiddenIds.value.filter((candidate) => candidate !== id)
    : [...hiddenIds.value, id];
}

function stateLabel(state: string): string {
  if (!state) return "—";
  const key = `monitor.badge${state.charAt(0).toUpperCase()}${state.slice(1)}`;
  return props.t(key);
}

function pct(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(1)}%`;
}

function rate(value: number | null): string {
  return value === null ? "—" : value.toFixed(1);
}

function memoryText(row: MonitorCompareRow): string {
  if (row.memPct === null || row.memUsedMb === null || row.memTotalMb === null) return "—";
  return `${row.memPct.toFixed(0)}% (${row.memUsedMb} / ${row.memTotalMb} MB)`;
}

function uptimeText(seconds: number | null): string {
  if (seconds === null) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

const COLUMNS: Array<{ key: MonitorCompareSortKey; labelKey: string }> = [
  { key: "name", labelKey: "monitor.compareHost" },
  { key: "state", labelKey: "monitor.compareState" },
  { key: "cpu", labelKey: "monitor.cpu" },
  { key: "mem", labelKey: "monitor.memory" },
  { key: "netRx", labelKey: "monitor.compareNetDown" },
  { key: "netTx", labelKey: "monitor.compareNetUp" },
  { key: "load", labelKey: "monitor.compareLoad" },
  { key: "disk", labelKey: "monitor.compareDisk" },
  { key: "uptime", labelKey: "monitor.compareUptime" },
];
</script>

<template>
  <aside class="monitor-compare" data-testid="monitor-compare-drawer">
    <header class="monitor-compare-head">
      <strong>{{ t("monitor.compareTitle") }}</strong>
      <span class="monitor-compare-count">{{ rows.length }}</span>
      <button type="button" class="monitor-icon-btn" :aria-label="t('monitor.close')" :title="t('monitor.close')" data-testid="monitor-compare-close" @click="emit('close')">
        <X :size="14" aria-hidden="true" />
      </button>
    </header>

    <p v-if="!rows.length" class="monitor-empty">{{ t("monitor.compareEmpty") }}</p>

    <template v-else>
      <div class="monitor-compare-table-wrap">
        <table class="monitor-compare-table" data-testid="monitor-compare-table">
          <thead>
            <tr>
              <th v-for="column in COLUMNS" :key="column.key" :data-testid="`monitor-compare-th-${column.key}`">
                <button type="button" class="monitor-compare-sort" @click="toggleSort(column.key)">
                  {{ t(column.labelKey) }}
                  <span v-if="sortKey === column.key" aria-hidden="true">{{ sortDir === "asc" ? "▲" : "▼" }}</span>
                </button>
              </th>
              <th class="monitor-compare-actions">{{ t("monitor.compareLocate") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="row in displayRows"
              :key="row.id"
              class="monitor-compare-row"
              :class="`is-${row.health.level}`"
              data-testid="monitor-compare-row"
              @click="emit('open-terminal', row)"
            >
              <td class="monitor-compare-host">
                <span class="monitor-health-dot" :class="`is-${row.health.level}`" :title="formatHealthReasons(row.health.reasons, t)" aria-hidden="true"></span>
                <span>{{ row.name }}</span>
                <!-- issue #358：同名主机靠「分组 · user@host」副标题区分；隐私模式/未知不渲染。 -->
                <small v-if="row.detail" class="monitor-compare-host-detail">{{ row.detail }}</small>
              </td>
              <td>{{ stateLabel(row.state) }}</td>
              <td>{{ pct(row.cpuPct) }}</td>
              <td>{{ memoryText(row) }}</td>
              <td>{{ rate(row.netRxKbps) }}</td>
              <td>{{ rate(row.netTxKbps) }}</td>
              <td>{{ row.load1 === null ? "—" : row.load1.toFixed(2) }}</td>
              <td>{{ pct(row.diskPct) }}</td>
              <td>{{ uptimeText(row.uptimeSec) }}</td>
              <td class="monitor-compare-actions">
                <button
                  type="button"
                  class="monitor-compare-locate"
                  :data-testid="`monitor-compare-locate-${row.id}`"
                  @click.stop="emit('locate', row.id)"
                >
                  {{ t("monitor.compareLocate") }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="monitor-compare-chart-head">
        <div class="monitor-compare-metrics" role="group" :aria-label="t('monitor.compareTitle')">
          <button
            v-for="metricOption in (['cpu', 'mem', 'net'] as MonitorCompareMetric[])"
            :key="metricOption"
            type="button"
            class="monitor-filter-btn"
            :aria-pressed="metric === metricOption"
            :data-testid="`monitor-compare-metric-${metricOption}`"
            @click="emit('update:metric', metricOption)"
          >
            {{ t(`monitor.compareMetric${metricOption.charAt(0).toUpperCase()}${metricOption.slice(1)}`) }}
          </button>
        </div>
      </div>

      <svg class="monitor-compare-chart" viewBox="0 0 600 160" preserveAspectRatio="none" data-testid="monitor-compare-chart">
        <line v-for="line in 4" :key="line" x1="0" :y1="line * 32" x2="600" :y2="line * 32" class="monitor-compare-grid" />
        <template v-for="series in visibleSeries" :key="series.id">
          <polyline
            v-for="(path, index) in segments(series.values)"
            :key="`${series.id}-${index}`"
            :points="path"
            fill="none"
            :stroke="series.color"
            stroke-width="2"
            vector-effect="non-scaling-stroke"
            data-testid="monitor-compare-series"
          />
        </template>
      </svg>

      <div class="monitor-compare-legend">
        <button
          v-for="(series, index) in aligned.series"
          :key="series.id"
          type="button"
          class="monitor-compare-legend-item"
          :class="{ 'is-hidden': hiddenIds.includes(series.id) }"
          :data-testid="`monitor-compare-legend-${series.id}`"
          @click="toggleHidden(series.id)"
        >
          <span class="monitor-compare-swatch" :style="{ backgroundColor: GROUP_COLOR_PALETTE[index % GROUP_COLOR_PALETTE.length] }"></span>
          {{ rows.find((row) => row.id === series.id)?.name ?? series.id }}
        </button>
      </div>
    </template>
  </aside>
</template>

<style scoped>
.monitor-compare {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 40;
  display: flex;
  flex-direction: column;
  gap: 0.625rem;
  padding: 0.75rem;
  border-left: 1px solid var(--border);
  background: var(--background);
  min-width: 20rem;
  max-width: 42rem;
  width: 40vw;
  overflow: auto;
  box-shadow: -12px 0 32px rgb(0 0 0 / 18%);
}
.monitor-compare-head {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.monitor-compare-head strong {
  font-size: 0.875rem;
}
.monitor-compare-count {
  font-size: 0.6875rem;
  color: var(--muted-foreground);
  margin-right: auto;
}
.monitor-compare-table-wrap {
  overflow: auto;
}
.monitor-compare-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.6875rem;
  white-space: nowrap;
}
.monitor-compare-table th,
.monitor-compare-table td {
  padding: 0.25rem 0.375rem;
  border-bottom: 1px solid var(--border);
  text-align: right;
}
.monitor-compare-table th:nth-child(-n + 2),
.monitor-compare-table td:nth-child(-n + 2) {
  text-align: left;
}
.monitor-compare-sort {
  border: none;
  background: transparent;
  color: var(--muted-foreground);
  font-size: inherit;
  cursor: pointer;
  padding: 0;
}
.monitor-compare-row {
  cursor: pointer;
}
.monitor-compare-row:hover {
  background: var(--muted);
}
.monitor-compare-row.is-critical {
  color: var(--destructive, #dc2626);
}
.monitor-compare-row.is-warn {
  color: var(--warning, #d97706);
}
.monitor-compare-host {
  display: flex;
  align-items: center;
  gap: 0.3125rem;
}
.monitor-health-dot {
  width: 0.4375rem;
  height: 0.4375rem;
  border-radius: 999px;
  background: var(--muted-foreground);
  flex: none;
}
.monitor-health-dot.is-warn {
  background: var(--warning, #d97706);
}
.monitor-health-dot.is-critical {
  background: var(--destructive, #dc2626);
}
.monitor-compare-chart-head {
  display: flex;
  justify-content: flex-end;
}
.monitor-compare-metrics {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: var(--radius-panel);
  overflow: hidden;
}
.monitor-compare-chart {
  width: 100%;
  height: 10rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-panel);
}
.monitor-compare-grid {
  stroke: var(--border);
  stroke-width: 1;
  opacity: 0.5;
}
.monitor-compare-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem;
}
.monitor-compare-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  font-size: 0.6875rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.125rem 0.5rem;
  background: transparent;
  color: var(--muted-foreground);
  cursor: pointer;
}
.monitor-compare-legend-item.is-hidden {
  opacity: 0.45;
  text-decoration: line-through;
}
.monitor-compare-actions {
  width: 1%;
  white-space: nowrap;
  text-align: right;
}
.monitor-compare-locate {
  border: 1px solid var(--border);
  border-radius: 5px;
  background: transparent;
  color: var(--muted-foreground);
  font-size: 0.6875rem;
  padding: 0.0625rem 0.375rem;
  cursor: pointer;
}
.monitor-compare-swatch {
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 2px;
}
</style>
