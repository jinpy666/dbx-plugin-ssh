<script setup lang="ts">
// 容器日志页（自 DockerLogsDrawer 内嵌化）：快照式 docker/logs 保留为降级
// 视图；页签激活时用只读 xterm 渲染 `docker/logs/stream/start` 的持续输出
// （ANSI 颜色 / UTF-8 多字节 / \r 覆盖行 / 非 TTY 裸 \n 都由 xterm 正确处理）。
//
// 布局与切换要点：
// - 切回页签时先把宿主容器显隐置为可见，等 DOM 落定后再挂载 xterm 并调用
//   FitAddon.fit()，避免在 display:none (0×0) 状态下初始化导致字格测量与行布局错乱；
// - endStream 先同步销毁当前 xterm 再异步发 stop RPC，并用代际号隔离快速来回切页签；
// - 订阅 ResizeObserver 与终端外观总线，分栏拖拽及 DBX/插件主题切换均实时跟随。
import { Loader2, RefreshCw } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { useDockerLogStream } from "../composables/useDockerLogStream";
import { createOutputGate, type OutputGate } from "../lib/terminalBackpressure";
import { createTerminalWriteThrottle, type TerminalWriteThrottle } from "../lib/terminalWriteThrottle";
import {
  applyHostTerminalSurfaceVars,
  currentHostTerminalOptions,
  subscribeHostTerminalAppearance,
} from "../lib/terminalHostTheme";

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
const streamStarting = ref(false);
let sessionRevision = 0;
let terminal: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let throttle: TerminalWriteThrottle | null = null;
let gate: OutputGate | null = null;
let resizeObserver: ResizeObserver | null = null;
let unsubscribeAppearance: (() => void) | null = null;
let fitFrame = 0;

const showTerminal = computed(() => streamActive.value || streamStarting.value);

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

function hostHasLayout(): boolean {
  const el = terminalHost.value;
  return Boolean(el && el.clientWidth > 0 && el.clientHeight > 0);
}

function fitIfVisible(): void {
  if (!terminal || !props.active || !showTerminal.value || !hostHasLayout()) return;
  fitAddon?.fit();
  if (follow.value) terminal.scrollToBottom();
}

function schedulePostPaintFit(revision: number): void {
  if (fitFrame && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(fitFrame);
    fitFrame = 0;
  }
  if (typeof requestAnimationFrame !== "function") {
    fitIfVisible();
    return;
  }
  fitFrame = requestAnimationFrame(() => {
    fitFrame = 0;
    if (revision === sessionRevision) fitIfVisible();
  });
}

function applyAppearanceToTerminal(): void {
  const options = currentHostTerminalOptions();
  applyHostTerminalSurfaceVars(terminalHost.value, options);
  if (!terminal) return;
  const { patch, behavior, font, theme } = options;
  terminal.options.theme = theme;
  terminal.options.fontFamily = font.fontFamily;
  terminal.options.fontSize = font.fontSize;
  terminal.options.fontWeight = patch.fontWeight;
  terminal.options.fontWeightBold = patch.fontWeightBold;
  terminal.options.lineHeight = patch.lineHeight;
  terminal.options.letterSpacing = patch.letterSpacing;
  terminal.options.drawBoldTextInBrightColors = patch.drawBoldTextInBrightColors;
  terminal.options.minimumContrastRatio = patch.minimumContrastRatio;
  terminal.options.scrollback = behavior.scrollback;
  terminal.options.wordSeparator = behavior.wordSeparator;
  fitIfVisible();
}

function resetStreamPipeline(): void {
  throttle?.dispose();
  throttle = createTerminalWriteThrottle({
    sink(data) {
      terminal?.write(data);
      if (follow.value) terminal?.scrollToBottom();
    },
  });
  gate = createOutputGate();
}

function ensureTerminal(): boolean {
  if (terminal) return true;
  const host = terminalHost.value;
  if (!host) return false;
  const options = currentHostTerminalOptions();
  applyHostTerminalSurfaceVars(host, options);
  const { patch, behavior, font, theme } = options;
  terminal = new Terminal({
    disableStdin: true,
    // docker logs 走非 PTY 管道，大多数容器日志行尾为裸 \n：开启 convertEol
    // 防止换行后列不归零形成阶梯错位，同时保留 \r 进度覆盖语义。
    convertEol: true,
    allowProposedApi: true,
    fontFamily: font.fontFamily,
    fontSize: font.fontSize,
    fontWeight: patch.fontWeight,
    fontWeightBold: patch.fontWeightBold,
    lineHeight: patch.lineHeight,
    letterSpacing: patch.letterSpacing,
    drawBoldTextInBrightColors: patch.drawBoldTextInBrightColors,
    minimumContrastRatio: patch.minimumContrastRatio,
    scrollback: behavior.scrollback,
    wordSeparator: behavior.wordSeparator,
    theme,
  });
  fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(host);
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
  resetStreamPipeline();
  if (hostHasLayout()) fitAddon.fit();
  return true;
}

function disposeTerminal(): void {
  if (fitFrame && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(fitFrame);
    fitFrame = 0;
  }
  throttle?.dispose();
  throttle = null;
  gate = null;
  terminal?.dispose();
  terminal = null;
  fitAddon = null;
}

async function beginStream(): Promise<void> {
  if (!props.active) return;
  const revision = ++sessionRevision;
  streamError.value = "";
  endedReason.value = "";
  // 先让宿主容器脱离 v-show 隐藏态，nextTick 后 xterm.open 才能量到真实尺寸。
  streamStarting.value = true;
  await nextTick();
  if (revision !== sessionRevision || !props.active) return;
  const reusing = terminal !== null;
  if (!ensureTerminal()) {
    streamStarting.value = false;
    return;
  }
  if (reusing) {
    resetStreamPipeline();
    terminal?.reset();
  }
  applyAppearanceToTerminal();
  schedulePostPaintFit(revision);
  const started = await start({
    ...(props.streamBase ?? {}),
    containerId: props.target.id,
    tail: Number(props.tail) || 200,
    timestamps: false,
  });
  if (revision !== sessionRevision) return;
  streamStarting.value = false;
  if (!started && !streamError.value) {
    streamError.value = props.t("docker.logsStreamUnavailable");
  } else if (started) {
    schedulePostPaintFit(revision);
  }
}

async function endStream(): Promise<void> {
  sessionRevision += 1;
  streamStarting.value = false;
  // 先同步销毁 xterm 再等待 stop RPC：防止快速切回日志页签时旧 stop 完成后误拆新终端。
  disposeTerminal();
  await stop();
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

onMounted(() => {
  if (terminalHost.value && typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(() => fitIfVisible());
    resizeObserver.observe(terminalHost.value);
  }
  unsubscribeAppearance = subscribeHostTerminalAppearance(() => {
    applyAppearanceToTerminal();
  });
});

onBeforeUnmount(() => {
  sessionRevision += 1;
  streamStarting.value = false;
  resizeObserver?.disconnect();
  resizeObserver = null;
  unsubscribeAppearance?.();
  unsubscribeAppearance = null;
  disposeTerminal();
  void stop({ notify: true });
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
    <p v-else-if="endedReason && !showTerminal" class="docker-hint">{{ props.t("docker.logsStreamEnded", { reason: endedReason }) }}</p>
    <div v-if="props.meta" class="docker-logs-meta mono">
      {{ props.meta.image }} · {{ props.meta.status }}<template v-if="props.meta.health"> · {{ props.meta.health }}</template>
    </div>
    <div ref="terminalHost" v-show="showTerminal" class="docker-logs-term"></div>
    <pre v-if="!showTerminal && props.text" class="docker-logs-pre mono">{{ props.text }}</pre>
    <p v-else-if="!showTerminal && !props.busy && !props.error" class="docker-empty">{{ props.t("docker.logsEmpty") }}</p>
  </div>
</template>

<style scoped>
.docker-logs-pane {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  padding: 8px 10px 10px;
}

.docker-empty {
  opacity: 0.65;
  font-size: 12px;
  padding: 8px 4px;
}

.docker-hint {
  flex: 0 0 auto;
  margin: 0;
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
  flex: 0 0 auto;
  min-width: 0;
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
  flex: 0 0 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  opacity: 0.65;
}

.docker-logs-term {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 160px;
  border-radius: 6px;
  overflow: hidden;
  /* 内边距与底色交给共享的 .xterm 规则（见 style.css），和工作台终端一致。 */
  background: var(--ssh-terminal-background);
}

.docker-logs-pre {
  flex: 1 1 auto;
  min-width: 0;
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
