<script setup lang="ts">
// 连接信息弹层里的「延迟」与「连接耗时分解」两组 dt/dd（#328 / #326）。多根片段，直接
// 嵌在父级 <dl> 里。新 sidecar：徽标自动刷新；旧 sidecar（unsupported）：退回手动 echo 测量。
import { computed } from "vue";
import ConnectionLatencyBadge from "./ConnectionLatencyBadge.vue";
import { connectTimingRows, type ConnectTimingPhase, type LatencyRow } from "../lib/connectionLatency";

const props = defineProps<{
  row?: LatencyRow | null;
  unsupported: boolean;
  legacyText: string;
  legacyFailed: boolean;
  canMeasure: boolean;
  phases: ConnectTimingPhase[];
  t: (key: string, values?: Record<string, string | number>) => string;
}>();
defineEmits<{ (event: "measure"): void }>();

const timingRows = computed(() => connectTimingRows(props.phases));
</script>

<template>
  <dt>{{ t("connectionInfoLatency") }}</dt>
  <dd v-if="!unsupported">
    <ConnectionLatencyBadge :row="row" :t="t" />
    <span class="connection-latency-hint">{{ t("latency.autoHint") }}</span>
  </dd>
  <dd v-else>
    <span class="mono">{{ legacyText }}</span>
    <span v-if="legacyFailed" class="task-error">{{ t("connectionInfoFailed") }}</span>
    <button class="link-button" :disabled="!canMeasure" @click="$emit('measure')">{{ t("connectionInfoMeasure") }}</button>
  </dd>
  <!-- #326：连接耗时分解（DNS/TCP/握手/认证/开通道/首屏），反馈「连接慢」时直接截图。 -->
  <dt class="connect-timings-title">{{ t("connectTimings.title") }}</dt>
  <dd class="connect-timings" data-testid="connect-timings">
    <p v-if="!timingRows.length" class="connection-latency-hint">{{ t("connectTimings.empty") }}</p>
    <ul v-else>
      <li v-for="item in timingRows" :key="item.name">
        <span>{{ item.labelKey ? t(item.labelKey) : item.name }}</span>
        <span class="mono">{{ item.parallel ? t("connectTimings.atMs", { ms: item.valueMs }) : t("connectTimings.tookMs", { ms: item.valueMs }) }}</span>
      </li>
    </ul>
  </dd>
</template>
