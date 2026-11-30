<script setup lang="ts">
// 面板内传输中心（DESIGN_MONITOR_PANEL §13.5）：互传任务的活动区 + 历史区，
// 以及既有上传/下载的只读历史分区（跨会话持久历史，实时任务仍归 SFTP 工作台）。
import { computed } from "vue";
import { RefreshCw, X } from "@lucide/vue";
import {
  formatRelayBytes,
  formatRelaySpeed,
  isTerminalRelayStatus,
  relayPercent,
  type RelayTask,
} from "../lib/hostTransfer";
import type { TransferHistoryEntry } from "../lib/transferHistory";

const props = withDefaults(defineProps<{
  tasks: RelayTask[];
  history: RelayTask[];
  speeds?: Record<string, number>;
  fileHistory?: TransferHistoryEntry[];
  t: (key: string, values?: Record<string, string | number>) => string;
}>(), {
  speeds: () => ({}),
  fileHistory: () => [],
});

const emit = defineEmits<{
  (event: "cancel", taskId: string): void;
  (event: "retry", task: RelayTask): void;
  (event: "refresh"): void;
  (event: "close"): void;
}>();

const active = computed(() => props.tasks.filter((task) => !isTerminalRelayStatus(task.status)));
const finished = computed(() => props.tasks.filter((task) => isTerminalRelayStatus(task.status)));
/** 已结束任务已在上方渲染，历史区只补充本进程未见过的行。 */
const historyRows = computed(() => {
  const known = new Set(props.tasks.map((task) => task.taskId));
  return props.history.filter((task) => !known.has(task.taskId));
});

function statusKey(status: RelayTask["status"]): string {
  return `monitor.transferStatus${status.charAt(0).toUpperCase()}${status.slice(1)}`;
}

function percent(task: RelayTask): number {
  return relayPercent(task) ?? 0;
}

function speedLabel(task: RelayTask): string {
  return formatRelaySpeed(props.speeds[task.taskId]);
}

function directionKey(entry: TransferHistoryEntry): string {
  return entry.direction === "download" ? "monitor.transferDownload" : "monitor.transferUpload";
}
</script>

<template>
  <aside class="monitor-transfer-center" data-testid="monitor-transfer-center">
    <header class="monitor-transfer-center-head">
      <strong>{{ t("monitor.transferCenter") }}</strong>
      <button type="button" class="monitor-icon-btn" :aria-label="t('monitor.refresh')" :title="t('monitor.refresh')" data-testid="monitor-transfer-refresh" @click="emit('refresh')">
        <RefreshCw :size="14" aria-hidden="true" />
      </button>
      <button type="button" class="monitor-icon-btn" :aria-label="t('monitor.close')" data-testid="monitor-transfer-center-close" @click="emit('close')">
        <X :size="14" aria-hidden="true" />
      </button>
    </header>

    <p v-if="!tasks.length && !history.length && !fileHistory.length" class="monitor-empty">{{ t("monitor.transferEmpty") }}</p>

    <section v-if="active.length" class="monitor-transfer-section">
      <h3>{{ t("monitor.transferActive") }}</h3>
      <article v-for="task in active" :key="task.taskId" class="monitor-transfer-row" data-testid="monitor-transfer-active-row">
        <div class="monitor-transfer-row-head">
          <span class="monitor-transfer-name">{{ task.fileName || task.sourcePath }}</span>
          <span class="monitor-transfer-status">{{ t(statusKey(task.status)) }}</span>
        </div>
        <div class="monitor-transfer-route">{{ task.sourceConnectionId }} → {{ task.targetConnectionId }}</div>
        <div class="monitor-transfer-progress" :aria-valuenow="Math.round(percent(task))" role="progressbar">
          <span :style="{ width: `${percent(task)}%` }"></span>
        </div>
        <div class="monitor-transfer-meta">
          <span>{{ formatRelayBytes(task.transferred) }} / {{ formatRelayBytes(task.size) }}</span>
          <span v-if="speedLabel(task)" class="monitor-transfer-speed" data-testid="monitor-transfer-speed">{{ speedLabel(task) }}</span>
          <button
            v-if="!isTerminalRelayStatus(task.status)"
            type="button"
            class="monitor-transfer-action"
            data-testid="monitor-transfer-cancel"
            @click="emit('cancel', task.taskId)"
          >
            {{ t("cancel") }}
          </button>
        </div>
      </article>
    </section>

    <section v-if="finished.length || historyRows.length" class="monitor-transfer-section">
      <h3>{{ t("monitor.transferFinished") }}</h3>
      <article
        v-for="task in finished"
        :key="task.taskId"
        class="monitor-transfer-row"
        :class="`is-${task.status}`"
        data-testid="monitor-transfer-finished-row"
      >
        <div class="monitor-transfer-row-head">
          <span class="monitor-transfer-name">{{ task.fileName || task.sourcePath }}</span>
          <span class="monitor-transfer-status">{{ t(statusKey(task.status)) }}</span>
        </div>
        <div class="monitor-transfer-route">{{ task.sourceConnectionId }} → {{ task.targetConnectionId }}</div>
        <div class="monitor-transfer-meta">
          <span>{{ formatRelayBytes(task.size) }}</span>
          <button
            v-if="task.status === 'failed'"
            type="button"
            class="monitor-transfer-action"
            data-testid="monitor-transfer-retry"
            @click="emit('retry', task)"
          >
            {{ t("monitor.transferRetry") }}
          </button>
        </div>
        <p v-if="task.error" class="monitor-transfer-error">{{ task.error }}</p>
        <ul v-if="task.failed?.length" class="monitor-transfer-failures" data-testid="monitor-transfer-failures">
          <li v-for="failure in task.failed" :key="`${failure.path}\n${failure.error}`">
            <span class="monitor-transfer-failure-path" :title="failure.path">{{ failure.path }}</span>
            <span class="monitor-transfer-failure-error">{{ failure.error }}</span>
          </li>
        </ul>
      </article>

      <article
        v-for="task in historyRows"
        :key="`history-${task.taskId}`"
        class="monitor-transfer-row is-history"
        :class="`is-${task.status}`"
        data-testid="monitor-transfer-history-row"
      >
        <div class="monitor-transfer-row-head">
          <span class="monitor-transfer-name">{{ task.fileName || task.sourcePath }}</span>
          <span class="monitor-transfer-status">{{ t(statusKey(task.status)) }}</span>
        </div>
        <div class="monitor-transfer-route">{{ task.sourceConnectionId }} → {{ task.targetConnectionId }}</div>
        <div class="monitor-transfer-meta">
          <span>{{ formatRelayBytes(task.size) }}</span>
        </div>
        <p v-if="task.error" class="monitor-transfer-error">{{ task.error }}</p>
        <ul v-if="task.failed?.length" class="monitor-transfer-failures" data-testid="monitor-transfer-history-failures">
          <li v-for="failure in task.failed" :key="`${failure.path}\n${failure.error}`">
            <span class="monitor-transfer-failure-path" :title="failure.path">{{ failure.path }}</span>
            <span class="monitor-transfer-failure-error">{{ failure.error }}</span>
          </li>
        </ul>
      </article>
    </section>

    <section v-if="fileHistory.length" class="monitor-transfer-section">
      <h3>{{ t("monitor.transferFileHistory") }}</h3>
      <article
        v-for="entry in fileHistory"
        :key="`file-${entry.taskId}`"
        class="monitor-transfer-row is-history"
        :class="`is-${entry.status}`"
        data-testid="monitor-transfer-file-history-row"
      >
        <div class="monitor-transfer-row-head">
          <span class="monitor-transfer-name">{{ entry.fileName || entry.taskId }}</span>
          <span class="monitor-transfer-status">{{ t(directionKey(entry)) }}</span>
        </div>
        <div class="monitor-transfer-meta">
          <span>{{ t(statusKey(entry.status)) }}</span>
          <span>{{ formatRelayBytes(entry.size) }}</span>
        </div>
        <p v-if="entry.error" class="monitor-transfer-error">{{ entry.error }}</p>
      </article>
    </section>
  </aside>
</template>
