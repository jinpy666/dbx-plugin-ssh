<script setup lang="ts">
// 容器资源页（B2）：对齐工作台 MetricsPanel 的呈现——同一套卡片圆角、仪表盘、
// 面积曲线与数值排版；数据仍来自 docker/stats（单容器快照 + 每容器趋势）。
// 纯渲染：轮询/趋势环缓冲在 useDockerStats，选中容器过滤在 DockerWindow。
import { computed } from "vue";
import { Activity, Cpu, HardDrive, Wifi } from "@lucide/vue";
import {
  aggregateDockerStats,
  dockerStatsSeries,
  formatBytes,
  formatPercent,
  formatRate,
  type DockerStatsPoint,
  type DockerStatsSnapshot,
} from "../lib/dockerStats";
import { smoothSparklinePath, sparklinePath } from "../lib/metricsSparkline";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  /** 已过滤到选中容器的快照（通常一条 sample）。 */
  snapshot: DockerStatsSnapshot;
  /** 选中容器在面板打开期间的采样序列；< 2 点不画曲线。 */
  history?: readonly DockerStatsPoint[];
  /** 轮询失败文案（空串 = 正常）。 */
  error?: string;
}>();

const sample = computed(() => props.snapshot.stats[0]);
const totals = computed(() => aggregateDockerStats(props.snapshot.stats));
const cpuPercent = computed(() => Math.round(sample.value?.cpuPercent ?? 0));
const memPercent = computed(() => Math.round(sample.value?.memPercent ?? 0));

/** 与 MetricsPanel 同款 56px 仪表盘：r=18 周长 113.097，偏移按百分比。 */
function gaugeOffset(percent: number): number {
  const circumference = 2 * Math.PI * 18;
  return circumference - (Math.max(0, Math.min(100, percent)) / 100) * circumference;
}

const CHART_WIDTH = 120;
const CHART_HEIGHT = 18;

/** CPU/内存固定 0–100 上限，网络按窗口峰值。 */
function areaPath(key: "cpuPercent" | "memPercent" | "netBytesPerSec", max?: number) {
  const series = dockerStatsSeries(props.history ?? [], key);
  // 单点只是占位、画不出趋势：等第二个采样再出现，避免一开页就闪一根竖线。
  if (series.length < 2) return { line: "", fill: "" };
  const points = sparklinePath(series, CHART_WIDTH, CHART_HEIGHT, max);
  return { line: smoothSparklinePath(points), fill: smoothSparklinePath(points, CHART_HEIGHT) };
}

const trend = computed(() => ({
  cpu: areaPath("cpuPercent", 100),
  mem: areaPath("memPercent", 100),
  net: areaPath("netBytesPerSec"),
}));
</script>

<template>
  <section class="docker-monitor" :aria-label="props.t('docker.statsTitle')">
    <div class="docker-monitor-head">
      <span class="docker-monitor-title">{{ props.t("docker.statsTitle") }}</span>
      <span class="docker-monitor-hint mono">{{ sample?.name || "" }}</span>
    </div>

    <p v-if="props.error" class="docker-monitor-error">{{ props.t("docker.statsUnavailable") }}</p>

    <div v-if="sample && !props.error" class="docker-monitor-grid" data-test="docker-monitor-grid">
      <article class="docker-metric-card docker-metric-cpu">
        <div class="docker-metric-main">
          <div class="docker-metric-copy">
            <span class="docker-metric-label"><Cpu :size="12" />CPU</span>
            <strong :class="{ hot: cpuPercent >= 80 }">{{ cpuPercent }}%</strong>
            <small>{{ formatPercent(sample.cpuPercent) }} of one core</small>
          </div>
          <div class="docker-gauge">
            <svg viewBox="0 0 44 44" aria-hidden="true">
              <circle class="docker-gauge-track" cx="22" cy="22" r="18" />
              <circle class="docker-gauge-value" cx="22" cy="22" r="18" :stroke-dashoffset="gaugeOffset(cpuPercent)" />
            </svg>
            <span>{{ cpuPercent }}%</span>
          </div>
        </div>
        <svg v-if="trend.cpu.line" class="docker-metric-area" viewBox="0 0 120 18" preserveAspectRatio="none" aria-hidden="true" data-test="docker-trend-cpu">
          <path class="docker-metric-fill" :d="trend.cpu.fill" />
          <path class="docker-metric-line" :d="trend.cpu.line" />
        </svg>
      </article>

      <article class="docker-metric-card docker-metric-mem">
        <div class="docker-metric-main">
          <div class="docker-metric-copy">
            <span class="docker-metric-label"><Activity :size="12" />MEM</span>
            <strong :class="{ hot: memPercent >= 80 }">{{ memPercent }}%</strong>
            <small>{{ formatBytes(totals.memBytes) }} / {{ formatBytes(totals.memLimitBytes) }}</small>
          </div>
          <div class="docker-gauge">
            <svg viewBox="0 0 44 44" aria-hidden="true">
              <circle class="docker-gauge-track" cx="22" cy="22" r="18" />
              <circle class="docker-gauge-value" cx="22" cy="22" r="18" :stroke-dashoffset="gaugeOffset(memPercent)" />
            </svg>
            <span>{{ memPercent }}%</span>
          </div>
        </div>
        <svg v-if="trend.mem.line" class="docker-metric-area" viewBox="0 0 120 18" preserveAspectRatio="none" aria-hidden="true" data-test="docker-trend-mem">
          <path class="docker-metric-fill" :d="trend.mem.fill" />
          <path class="docker-metric-line" :d="trend.mem.line" />
        </svg>
      </article>

      <article class="docker-metric-card docker-metric-net">
        <span class="docker-metric-label"><Wifi :size="12" />NET</span>
        <div class="docker-metric-rates">
          <strong>↓ {{ formatRate(totals.netRxRate) }}</strong>
          <strong>↑ {{ formatRate(totals.netTxRate) }}</strong>
        </div>
        <svg v-if="trend.net.line" class="docker-metric-area" viewBox="0 0 120 18" preserveAspectRatio="none" aria-hidden="true" data-test="docker-trend-net">
          <path class="docker-metric-fill" :d="trend.net.fill" />
          <path class="docker-metric-line" :d="trend.net.line" />
        </svg>
      </article>

      <article class="docker-metric-card docker-metric-io">
        <span class="docker-metric-label"><HardDrive :size="12" />IO</span>
        <div class="docker-metric-rates">
          <strong>R {{ formatBytes(totals.blockReadBytes) }}</strong>
          <strong>W {{ formatBytes(totals.blockWriteBytes) }}</strong>
        </div>
        <small class="docker-metric-foot">PIDs {{ totals.pids }}</small>
      </article>
    </div>

    <p v-else-if="!props.error" class="docker-monitor-empty">{{ props.t("docker.statsUnavailable") }}</p>
  </section>
</template>

<style scoped>
.docker-monitor {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 10px;
  overflow: auto;
  padding: 10px 12px 14px;
  color: var(--foreground);
}

.docker-monitor-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}

.docker-monitor-title {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: var(--muted-foreground);
}

.docker-monitor-hint {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10px;
  opacity: 0.6;
}

.docker-monitor-error,
.docker-monitor-empty {
  margin: 0;
  padding: 12px 2px;
  color: var(--muted-foreground);
  font-size: 12px;
}

/* 与 MetricsPanel 的概览卡同为两列：CPU/MEM 一行、NET/IO 一行。 */
.docker-monitor-grid {
  display: grid;
  gap: 10px;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.docker-metric-card {
  --metric-accent: var(--info);
  display: flex;
  min-width: 0;
  min-height: 124px;
  flex-direction: column;
  justify-content: space-between;
  gap: 8px;
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--border) 82%, transparent);
  border-radius: var(--radius-panel);
  padding: 12px;
  background: color-mix(in srgb, var(--muted) 30%, transparent);
}

.docker-metric-cpu { --metric-accent: var(--info); }
.docker-metric-mem { --metric-accent: var(--success); }
.docker-metric-net { --metric-accent: #a855f7; }
.docker-metric-io { --metric-accent: var(--warning); }

.docker-metric-main {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.docker-metric-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
}

.docker-metric-label {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--muted-foreground);
  font-size: 11px;
  font-weight: 550;
}

.docker-metric-label svg { color: var(--metric-accent); }

.docker-metric-copy strong,
.docker-metric-rates strong {
  color: var(--metric-accent);
  font-family: var(--terminal-font-family);
  font-size: 20px;
  font-weight: 700;
  line-height: 1.1;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
}

.docker-metric-copy strong { font-size: 26px; }
.docker-metric-copy strong.hot { color: var(--warning); }

.docker-metric-copy small {
  overflow: hidden;
  color: var(--muted-foreground);
  font-family: var(--terminal-font-family);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.docker-metric-rates {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.docker-metric-rates strong {
  white-space: nowrap;
}

.docker-metric-foot {
  color: var(--muted-foreground);
  font-family: var(--terminal-font-family);
  font-size: 10px;
}

.docker-gauge {
  position: relative;
  display: flex;
  width: 52px;
  height: 52px;
  flex: 0 0 52px;
  align-items: center;
  justify-content: center;
}

.docker-gauge svg {
  width: 52px;
  height: 52px;
  transform: rotate(-90deg);
}

.docker-gauge circle { fill: none; stroke-width: 3.5; }
.docker-gauge-track { stroke: color-mix(in srgb, var(--muted-foreground) 15%, transparent); }
.docker-gauge-value { stroke: var(--metric-accent); stroke-dasharray: 113.097; stroke-linecap: round; transition: stroke-dashoffset 400ms ease; }
.docker-gauge span {
  position: absolute;
  font-family: var(--terminal-font-family);
  font-size: 9px;
  font-weight: 700;
}

.docker-metric-area {
  display: block;
  width: 100%;
  height: 36px;
  overflow: visible;
}

.docker-metric-line {
  fill: none;
  stroke: var(--metric-accent);
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
  vector-effect: non-scaling-stroke;
}

.docker-metric-fill {
  fill: color-mix(in srgb, var(--metric-accent) 18%, transparent);
  stroke: none;
}

/* 容器宽度查询（container 定义在 DockerDetailPane 的 .docker-detail）。
   窄详情改成单列，卡片里的数值/单位不再被挤成省略号。 */
@container (max-width: 520px) {
  .docker-monitor-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
