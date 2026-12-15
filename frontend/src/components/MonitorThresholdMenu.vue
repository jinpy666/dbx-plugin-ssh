<script setup lang="ts">
// 阈值浮层（DESIGN_MONITOR_PANEL §12.3）：CPU/内存/磁盘三个百分比。
// 纯展示 + 输入归一：clamp 与解析复用 monitorHealth 的纯函数，父层只负责持久化。
import { onClickOutside } from "@vueuse/core";
import { ref, watch } from "vue";
import { SlidersHorizontal } from "@lucide/vue";
import {
  DEFAULT_MONITOR_THRESHOLDS,
  parseMonitorThresholds,
  type MonitorThresholds,
} from "../lib/monitorHealth";

const props = defineProps<{
  thresholds: MonitorThresholds;
  t: (key: string) => string;
}>();

const emit = defineEmits<{
  (event: "update", patch: Partial<Omit<MonitorThresholds, "version">>): void;
  (event: "reset"): void;
  (event: "close"): void;
}>();

const root = ref<HTMLElement | null>(null);
const open = ref(false);
const draft = ref<MonitorThresholds>({ ...props.thresholds });

watch(
  () => props.thresholds,
  (value) => {
    if (!open.value) draft.value = { ...value };
  },
  { deep: true },
);

onClickOutside(root, () => {
  if (!open.value) return;
  open.value = false;
  emit("close");
});

function toggle(): void {
  open.value = !open.value;
  if (open.value) draft.value = { ...props.thresholds };
  else emit("close");
}

function commit(): void {
  const next = parseMonitorThresholds(draft.value);
  draft.value = next;
  emit("update", { cpuPct: next.cpuPct, memPct: next.memPct, diskPct: next.diskPct });
}

function reset(): void {
  draft.value = { ...DEFAULT_MONITOR_THRESHOLDS };
  emit("reset");
}
</script>

<template>
  <div ref="root" class="monitor-threshold-menu">
    <button
      type="button"
      class="monitor-icon-btn"
      :aria-label="t('monitor.thresholds')"
      :title="t('monitor.thresholds')"
      :aria-expanded="open"
      data-testid="monitor-thresholds"
      @click="toggle"
    >
      <SlidersHorizontal :size="14" aria-hidden="true" />
    </button>
    <div v-if="open" class="monitor-threshold-popover" data-testid="monitor-thresholds-popover">
      <label class="monitor-threshold-row">
        <span>{{ t("monitor.thresholdCpu") }}</span>
        <input v-model.number="draft.cpuPct" type="number" min="50" max="100" step="1" data-testid="monitor-threshold-cpu" @change="commit" />
      </label>
      <label class="monitor-threshold-row">
        <span>{{ t("monitor.thresholdMem") }}</span>
        <input v-model.number="draft.memPct" type="number" min="50" max="100" step="1" data-testid="monitor-threshold-mem" @change="commit" />
      </label>
      <label class="monitor-threshold-row">
        <span>{{ t("monitor.thresholdDisk") }}</span>
        <input v-model.number="draft.diskPct" type="number" min="50" max="100" step="1" data-testid="monitor-threshold-disk" @change="commit" />
      </label>
      <div class="monitor-threshold-actions">
        <button type="button" class="monitor-threshold-reset" data-testid="monitor-threshold-reset" @click="reset">
          {{ t("monitor.thresholdReset") }}
        </button>
        <button type="button" class="monitor-threshold-done" @click="emit('close'); open = false">
          {{ t("monitor.close") }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.monitor-threshold-menu {
  position: relative;
  display: inline-flex;
}
.monitor-threshold-popover {
  position: absolute;
  top: calc(100% + 0.375rem);
  right: 0;
  z-index: 30;
  width: 13rem;
  padding: 0.625rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-panel);
  background: var(--popover, #fff);
  box-shadow: 0 10px 30px rgb(0 0 0 / 18%);
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}
.monitor-threshold-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  font-size: 0.75rem;
  color: var(--muted-foreground);
}
.monitor-threshold-row input {
  width: 5rem;
  padding: 0.2rem 0.375rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--background);
  color: var(--foreground);
  font-size: 0.75rem;
}
.monitor-threshold-actions {
  display: flex;
  justify-content: space-between;
  gap: 0.375rem;
}
.monitor-threshold-actions button {
  font-size: 0.75rem;
  padding: 0.25rem 0.5rem;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: transparent;
  color: var(--muted-foreground);
  cursor: pointer;
}
.monitor-threshold-done {
  background: var(--primary) !important;
  border-color: var(--primary) !important;
  color: var(--primary-foreground, #fff) !important;
}
</style>
