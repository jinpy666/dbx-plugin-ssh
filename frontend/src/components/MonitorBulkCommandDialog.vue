<script setup lang="ts">
// 多主机批量执行对话框（DESIGN_MONITOR_PANEL §14）。
// 服务端负责 sudo/只读/危险命令门禁；本组件只收集目标、命令与显式确认，
// 并渲染逐主机结果（合并输出按服务端截断）。
import { computed } from "vue";
import { Loader2, X } from "@lucide/vue";
import type { MonitorConnectionRow } from "../lib/monitorProtocol";
import { formatExecDuration, summarizeRuns, type MultiExecResult } from "../lib/multiExec";

const props = defineProps<{
  hosts: MonitorConnectionRow[];
  targetIds: string[];
  command: string;
  confirmDestructive: boolean;
  running: boolean;
  tooLong: boolean;
  canRun: boolean;
  result: MultiExecResult | null;
  error: string;
  t: (key: string, values?: Record<string, string | number>) => string;
}>();

const emit = defineEmits<{
  (event: "update:command", value: string): void;
  (event: "update:confirmDestructive", value: boolean): void;
  (event: "remove-target", id: string): void;
  (event: "run"): void;
  (event: "close"): void;
}>();

const targets = computed(() =>
  props.targetIds
    .map((id) => props.hosts.find((host) => host.id === id))
    .filter((host): host is MonitorConnectionRow => !!host),
);
const summary = computed(() => summarizeRuns(props.result));
</script>

<template>
  <div class="monitor-dialog-backdrop" data-testid="monitor-bulk-exec-dialog">
    <section class="monitor-dialog monitor-bulk-exec">
      <header class="monitor-dialog-head">
        <strong>{{ t("monitor.bulkExecTitle") }}</strong>
        <button type="button" class="monitor-icon-btn" :aria-label="t('monitor.close')" data-testid="monitor-bulk-exec-close" @click="emit('close')">
          <X :size="14" aria-hidden="true" />
        </button>
      </header>

      <div class="monitor-bulk-targets" data-testid="monitor-bulk-exec-targets">
        <span v-for="host in targets" :key="host.id" class="monitor-bulk-target">
          {{ host.name }}
          <button type="button" :aria-label="t('monitor.bulkExecRemoveTarget')" :data-testid="`monitor-bulk-exec-remove-${host.id}`" @click="emit('remove-target', host.id)">×</button>
        </span>
      </div>

      <label class="monitor-bulk-command">
        <textarea
          :value="command"
          rows="4"
          spellcheck="false"
          :placeholder="t('monitor.bulkExecPlaceholder')"
          data-testid="monitor-bulk-exec-command"
          @input="emit('update:command', ($event.target as HTMLTextAreaElement).value)"
        ></textarea>
      </label>
      <p v-if="tooLong" class="monitor-transfer-error" data-testid="monitor-bulk-exec-too-long">{{ t("monitor.bulkExecTooLong") }}</p>

      <p class="monitor-bulk-hint">{{ t("monitor.bulkExecSafetyHint") }}</p>
      <label class="monitor-transfer-overwrite">
        <input
          type="checkbox"
          :checked="confirmDestructive"
          data-testid="monitor-bulk-exec-confirm"
          @change="emit('update:confirmDestructive', ($event.target as HTMLInputElement).checked)"
        />
        <span>{{ t("monitor.bulkExecConfirm") }}</span>
      </label>

      <p v-if="error" class="monitor-transfer-error" data-testid="monitor-bulk-exec-error">{{ error }}</p>

      <div v-if="result" class="monitor-bulk-results" data-testid="monitor-bulk-exec-results">
        <p class="monitor-bulk-summary">
          {{ t("monitor.bulkExecSummary", { ok: summary.ok, failed: summary.failed }) }}
          <span v-if="result.stoppedEarly"> · {{ t("monitor.bulkExecStopped") }}</span>
        </p>
        <article
          v-for="run in result.runs"
          :key="run.connectionId"
          class="monitor-bulk-run"
          :class="{ 'is-failed': !run.success }"
          data-testid="monitor-bulk-exec-result-row"
        >
          <div class="monitor-bulk-run-head">
            <strong>{{ hosts.find((host) => host.id === run.connectionId)?.name ?? run.connectionId }}</strong>
            <span v-if="run.running" class="monitor-bulk-exit">
              <Loader2 :size="12" class="monitor-spin" aria-hidden="true" />
              {{ t("monitor.bulkExecRunning") }}
            </span>
            <span v-else-if="run.success" class="monitor-bulk-exit">{{ t("monitor.bulkExecExit", { code: run.exitCode ?? 0 }) }}</span>
            <span v-else class="monitor-bulk-exit">{{ t("monitor.bulkExecFailed") }}</span>
            <span v-if="!run.running" class="monitor-bulk-duration">{{ formatExecDuration(run.durationMs) }}</span>
          </div>
          <p v-if="run.error" class="monitor-transfer-error">{{ run.error }}</p>
          <pre v-if="run.output" class="monitor-bulk-output">{{ run.output }}</pre>
          <p v-if="run.truncated" class="monitor-bulk-hint">{{ t("monitor.bulkExecTruncated") }}</p>
        </article>
      </div>

      <footer class="monitor-dialog-actions">
        <button type="button" @click="emit('close')">{{ t("close") }}</button>
        <button type="button" class="monitor-dialog-primary" :disabled="!canRun" data-testid="monitor-bulk-exec-run" @click="emit('run')">
          <Loader2 v-if="running" :size="14" class="monitor-spin" aria-hidden="true" />
          {{ t("monitor.bulkExecRun") }}
        </button>
      </footer>
    </section>
  </div>
</template>
