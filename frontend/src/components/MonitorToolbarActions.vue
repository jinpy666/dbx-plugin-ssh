<script setup lang="ts">
// 监控工具栏的 V2 动作组（对比 + 阈值）：把面板工具栏的增量按钮收拢到
// 独立组件，主面板保持职责单一、文件体积可控。
import { GitCompareArrows, Send } from "@lucide/vue";
import MonitorThresholdMenu from "./MonitorThresholdMenu.vue";
import type { MonitorThresholds } from "../lib/monitorHealth";

withDefaults(defineProps<{
  selectedCount: number;
  canCompare: boolean;
  canTransfer: boolean;
  issueCount?: number;
  thresholds: MonitorThresholds;
  t: (key: string, values?: Record<string, string | number>) => string;
}>(), {
  issueCount: 0,
});

const emit = defineEmits<{
  (event: "compare"): void;
  (event: "transfer"): void;
  (event: "update", patch: Partial<Omit<MonitorThresholds, "version">>): void;
  (event: "reset"): void;
}>();
</script>

<template>
  <button
    type="button"
    class="monitor-toolbar-btn"
    data-testid="monitor-transfer-open"
    :disabled="!canTransfer"
    :title="t('monitor.transferTitle')"
    @click="emit('transfer')"
  >
    <Send :size="14" aria-hidden="true" />
    <span>{{ t("monitor.transfer") }}</span>
  </button>
  <button
    type="button"
    class="monitor-toolbar-btn"
    data-testid="monitor-compare-open"
    :disabled="!canCompare"
    :title="t('monitor.compareHint')"
    @click="emit('compare')"
  >
    <GitCompareArrows :size="14" aria-hidden="true" />
    <span>{{ t("monitor.compare") }}</span>
    <span v-if="selectedCount" class="monitor-count-badge">{{ selectedCount }}</span>
  </button>
  <MonitorThresholdMenu :thresholds="thresholds" :t="t" @update="(patch) => emit('update', patch)" @reset="emit('reset')" />
  <span
    v-if="issueCount"
    class="monitor-issue-count"
    :title="t('monitor.filterIssues')"
    data-testid="monitor-issue-count"
  >{{ issueCount }}</span>
</template>
