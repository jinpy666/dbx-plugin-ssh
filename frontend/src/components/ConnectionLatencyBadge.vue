<script setup lang="ts">
// 连接延迟徽标（#328）：「12 ms」按档位着色；断线/探测失败/无 transport 显示「—」。
// 纯展示，tooltip 说明数值含义（SSH 层往返，非命令耗时）。
import { computed } from "vue";
import { formatLatencyBadge, latencyLevel, latencyTitleKey, type LatencyRow } from "../lib/connectionLatency";

const props = defineProps<{
  row?: LatencyRow | null;
  t: (key: string, values?: Record<string, string | number>) => string;
}>();

const text = computed(() => formatLatencyBadge(props.row));
const level = computed(() => latencyLevel(props.row));
const title = computed(() => props.t(latencyTitleKey(props.row)));
</script>

<template>
  <span class="latency-badge mono" :class="`latency-${level}`" :title="title" data-testid="latency-badge">{{ text }}</span>
</template>

<style scoped>
.latency-badge {
  font-size: 11px;
  line-height: 1;
  padding: 2px 5px;
  border-radius: 8px;
  white-space: nowrap;
  color: var(--muted-foreground, #8a8f98);
  background: color-mix(in srgb, currentColor 10%, transparent);
}
.latency-good { color: #3fb950; }
.latency-warn { color: #d29922; }
.latency-bad { color: #f85149; }
</style>
