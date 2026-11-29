<script setup lang="ts">
// 容器日志页（自 DockerLogsDrawer 内嵌化）：快照式 docker/logs 保留为降级
// 视图；页签激活时用只读 xterm 渲染 `docker/logs/stream/start` 的持续输出
// （ANSI 颜色 / UTF-8 多字节 / \r 覆盖行都由 xterm 正确处理）。跟随开关只
// 控制是否自动滚到底部；tail 选择仍走父组件的快照刷新，并重启流。
//
// 与抽屉版的差异只有外壳：不再自持 Dialog/标题/关闭（由 DockerDetailPane
// 提供页头），`active` 表示页签是否可见——不可见即停流，重回时按新快照重开。
import { Loader2, RefreshCw } from "@lucide/vue";
import { onBeforeUnmount, nextTick, ref, watch } from "vue";
import { Terminal } from "@xterm/xterm";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { useDockerLogStream } from "../composables/useDockerLogStream";
import { createOutputGate, type OutputGate } from "../lib/terminalBackpressure";
import { createTerminalWriteThrottle, type TerminalWriteThrottle } from "../lib/terminalWriteThrottle";
import { loadTerminalAppearance, terminalOptionPatch } from "../lib/terminalAppearance";
import { loadTerminalFontOverride } from "../lib/terminalFont";
import { DBX_APPEARANCE_PALETTES, TERMINAL_ANSI } from "../lib/appearance";
import { pluginStore } from "../lib/pluginStore";

interface LogsTarget {
  id: string;
  name: string;
}

interface LogsMeta {
  image: string;
  status: string;
  health?: string | null;
}

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  /** 页签是否可见；false 时停流并显示快照。 */
  active: boolean;
  target: LogsTarget;
  text: string;
  meta: LogsMeta | null;
  busy: boolean;
  error: string;
  tail: string;
  /** 通用参数（target/sessionId/cli/socket/host），由浮窗的 dockerParams 计算。 */
  streamBase?: Record<string, unknown>;
}>();

const emit = defineEmits<{
  "update:tail": [value: string];
  refresh: [];
}>();

const TAIL_OPTIONS = ["100", "200", "500", "1000", "2000"] as const;

const terminalHost = ref<HTMLElement | null>(null);
const follow = ref(true);
const streamError = ref("");
const endedReason = ref("");
let terminal: Terminal | null = null;
let throttle: TerminalWriteThrottle | null = null;
let gate: OutputGate | null = null;

const { active: streamActive, start, stop } = useDockerLogStream({
  onData(data) {
    if (!terminal || !throttle || !gate) return;
    gate.feed(throttle.pendingBytes);
    for (const part of gate.write(data)) throttle.write(part);
  },
  onEnd(reason) {
    endedReason.value = reason;
  },
  onError(message) {
    streamError.value = message;
  },
});

function ensureTerminal(): boolean {
  if (terminal) return true;
  const host = terminalHost.value;
  if (!host) return false;
  const settings = loadTerminalAppearance(pluginStore).settings;
  const patch = terminalOptionPatch(settings);
  const font = loadTerminalFontOverride(pluginStore);
  const scheme = document.documentElement.classList.contains("dark") ? "dark" : "light";
  const palette = DBX_APPEARANCE_PALETTES[scheme];
  terminal = new Terminal({
    disableStdin: true,
    convertEol: false,
    scrollback: 5000,
    fontFamily: font.fontFamily ?? undefined,
    fontSize: font.fontSize ?? 12,
    fontWeight: patch.fontWeight,
    lineHeight: patch.lineHeight,
    letterSpacing: patch.letterSpacing,
    theme: {
      background: palette.background,
      foreground: palette.foreground,
      cursor: palette.foreground,
      selectionBackground: palette.muted,
      ...TERMINAL_ANSI[scheme],
    },
  });
  terminal.open(host);
  throttle = createTerminalWriteThrottle({
    sink(data) {
      terminal?.write(data);
      if (follow.value) terminal?.scrollToBottom();
    },
  });
  gate = createOutputGate();
  return true;
}

function disposeTerminal(): void {
  throttle?.flush();
  throttle = null;
  gate = null;
  terminal?.dispose();
  terminal = null;
}

async function beginStream(): Promise<void> {
  streamError.value = "";
  endedReason.value = "";
  await nextTick();
  if (!ensureTerminal()) return;
  const started = await start({
    ...(props.streamBase ?? {}),
    containerId: props.target.id,
    tail: Number(props.tail) || 200,
    timestamps: false,
  });
  if (!started && !streamError.value) {
    streamError.value = props.t("docker.logsStreamUnavailable");
  }
}

async function endStream(): Promise<void> {
  await stop();
  disposeTerminal();
}

function toggleFollow(): void {
  follow.value = !follow.value;
  if (follow.value) terminal?.scrollToBottom();
}

watch(
  () => props.active,
  (active) => {
    if (active) void beginStream();
    else void endStream();
  },
  { immediate: true },
);

watch(
  () => props.target.id,
  () => {
    if (props.active) void beginStream();
  },
);

watch(
  () => props.tail,
  () => {
    if (props.active) void beginStream();
  },
);

onBeforeUnmount(() => {
  void stop({ notify: true });
  disposeTerminal();
});
</script>

<template>
  <div class="docker-logs-pane">
    <div class="docker-logs-bar">
      <label class="docker-tail-label">
        <span>{{ props.t("docker.logsTail") }}</span>
        <Select
          :model-value="props.tail"
          @update:model-value="(value: unknown) => { emit('update:tail', String(value)); emit('refresh'); }"
        >
          <SelectTrigger size="xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem v-for="option in TAIL_OPTIONS" :key="option" :value="option">{{ option }}</SelectItem>
          </SelectContent>
        </Select>
      </label>
      <button
        type="button"
        class="docker-follow-toggle"
        :class="{ 'is-on': follow }"
        :aria-pressed="follow"
        @click="toggleFollow"
      >
        {{ props.t("docker.logsFollow") }}
      </button>
      <button type="button" class="icon-button" :title="props.t('docker.logsRefresh')" :aria-label="props.t('docker.logsRefresh')" @click="emit('refresh')">
        <Loader2 v-if="props.busy" class="spinning" />
        <RefreshCw v-else />
      </button>
    </div>
    <p v-if="props.error" class="docker-hint docker-hint-error">{{ props.t("docker.logsLoadFailed", { error: props.error }) }}</p>
    <p v-if="streamError" class="docker-hint docker-hint-error">{{ props.t("docker.logsStreamError", { error: streamError }) }}</p>
    <p v-else-if="endedReason && !streamActive" class="docker-hint">{{ props.t("docker.logsStreamEnded", { reason: endedReason }) }}</p>
    <div v-if="props.meta" class="docker-logs-meta mono">
      {{ props.meta.image }} · {{ props.meta.status }}<template v-if="props.meta.health"> · {{ props.meta.health }}</template>
    </div>
    <div ref="terminalHost" v-show="streamActive" class="docker-logs-term"></div>
    <pre v-if="!streamActive && props.text" class="docker-logs-pre mono">{{ props.text }}</pre>
    <p v-else-if="!streamActive && !props.busy && !props.error" class="docker-empty">{{ props.t("docker.logsEmpty") }}</p>
  </div>
</template>

<style scoped>
.docker-logs-pane {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  height: 100%;
  padding: 8px 10px 10px;
}

.docker-empty {
  opacity: 0.65;
  font-size: 12px;
  padding: 8px 4px;
}

.docker-hint {
  font-size: 11px;
  opacity: 0.7;
}

.docker-hint-error {
  color: var(--danger, #d64545);
  opacity: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.docker-logs-bar {
  display: flex;
  align-items: center;
  gap: 8px;
}

.docker-follow-toggle {
  margin-left: auto;
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border, #d4d4d8);
  background: transparent;
  color: inherit;
  cursor: pointer;
  opacity: 0.7;
}

.docker-follow-toggle.is-on {
  opacity: 1;
  border-color: var(--accent, #3b82f6);
  color: var(--accent, #3b82f6);
}

.docker-tail-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

.docker-logs-meta {
  font-size: 11px;
  opacity: 0.65;
}

.docker-logs-term {
  flex: 1 1 auto;
  min-height: 160px;
  padding: 6px;
  border-radius: 6px;
  overflow: hidden;
  background: var(--terminal-bg, rgba(0, 0, 0, 0.4));
}

.docker-logs-pre {
  flex: 1 1 auto;
  min-height: 0;
  margin: 0;
  padding: 8px;
  border-radius: 6px;
  background: rgba(128, 128, 128, 0.1);
  overflow: auto;
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
}

.spinning {
  animation: docker-spin 1s linear infinite;
}

@keyframes docker-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
