<script setup lang="ts">
// 多选工具条 + 批量开终端确认（DESIGN_MONITOR_PANEL §12.4）。
// 纯展示：动作全部由 useMonitorBulkActions 提供，经 emits 回传。
import type { MonitorConnectionRow } from "../lib/monitorProtocol";
import { SPLIT_GROUP_MAX } from "../lib/splitGroup";

const props = defineProps<{
  count: number;
  busy: boolean;
  notice: string;
  confirmRows: MonitorConnectionRow[] | null;
  t: (key: string, values?: Record<string, string | number>) => string;
}>();

const emit = defineEmits<{
  (event: "select-all"): void;
  (event: "clear"): void;
  (event: "watch-on"): void;
  (event: "watch-off"): void;
  (event: "open-terminals"): void;
  (event: "open-split"): void;
  (event: "compare"): void;
  (event: "send-to-host"): void;
  (event: "bulk-exec"): void;
  (event: "cancel-confirm"): void;
  (event: "confirm-terminals"): void;
}>();
</script>

<template>
  <div v-if="count" class="monitor-selection" data-testid="monitor-selection">
    <strong class="monitor-selection-count">{{ t("monitor.selectedCount", { count }) }}</strong>
    <button type="button" class="monitor-selection-btn" data-testid="monitor-select-all" @click="emit('select-all')">
      {{ t("monitor.selectAllVisible") }}
    </button>
    <button type="button" class="monitor-selection-btn" data-testid="monitor-selection-clear" @click="emit('clear')">
      {{ t("monitor.clearSelection") }}
    </button>
    <button type="button" class="monitor-selection-btn" :disabled="busy" data-testid="monitor-bulk-watch-on" @click="emit('watch-on')">
      {{ t("monitor.bulkWatchOn") }}
    </button>
    <button type="button" class="monitor-selection-btn" :disabled="busy" data-testid="monitor-bulk-watch-off" @click="emit('watch-off')">
      {{ t("monitor.bulkWatchOff") }}
    </button>
    <button type="button" class="monitor-selection-btn" data-testid="monitor-bulk-terminal" @click="emit('open-terminals')">
      {{ t("monitor.bulkOpenTerminals") }}
    </button>
    <button type="button" class="monitor-selection-btn" :title="t('monitor.bulkOpenSplitHint', { max: SPLIT_GROUP_MAX })" data-testid="monitor-bulk-split" @click="emit('open-split')">
      {{ t("monitor.bulkOpenSplit") }}
    </button>
    <button type="button" class="monitor-selection-btn" data-testid="monitor-bulk-compare" @click="emit('compare')">
      {{ t("monitor.compare") }}
    </button>
    <button type="button" class="monitor-selection-btn" data-testid="monitor-bulk-send-to-host" @click="emit('send-to-host')">
      {{ t("monitor.sendToHost") }}
    </button>
    <button type="button" class="monitor-selection-btn" data-testid="monitor-bulk-exec-open" @click="emit('bulk-exec')">
      {{ t("monitor.bulkExec") }}
    </button>
    <span v-if="notice" class="monitor-bulk-notice" role="status" aria-live="polite" data-testid="monitor-bulk-notice">{{ notice }}</span>
  </div>

  <div v-if="props.confirmRows" class="monitor-confirm" data-testid="monitor-bulk-terminal-confirm">
    <p>{{ t("monitor.bulkConfirmOpen", { count: props.confirmRows.length }) }}</p>
    <div class="monitor-confirm-actions">
      <button type="button" @click="emit('cancel-confirm')">{{ t("cancel") }}</button>
      <button type="button" class="monitor-confirm-primary" data-testid="monitor-bulk-terminal-confirm-yes" @click="emit('confirm-terminals')">
        {{ t("confirm") }}
      </button>
    </div>
  </div>
</template>
