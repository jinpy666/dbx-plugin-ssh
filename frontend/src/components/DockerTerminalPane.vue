<script setup lang="ts">
// Docker 容器终端（B5）：工作台「终端」tab。xterm ↔ `docker/terminal/*`。
//
// 输出走二进制通道（已按帧序号解码/合流/背压），键入走
// `createTerminalInputQueue`（8 字节序号 + 串行发送，只发
// `docker/terminal/in/{id}`）。容器退出/关闭显示终态；错误就地展示。
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Loader2, RotateCw } from "@lucide/vue";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { useDockerTerminal } from "../composables/useDockerTerminal";
import { writeDockerTerminalFrames } from "../lib/dockerTerminalFrames";
import { createOutputGate, type OutputGate } from "../lib/terminalBackpressure";
import { createTerminalWriteThrottle, type TerminalWriteThrottle } from "../lib/terminalWriteThrottle";
import { currentHostTerminalOptions, currentHostTerminalTheme } from "../lib/terminalHostTheme";
import { handleTerminalColorQuery } from "../lib/terminalOsc";

interface TerminalTarget {
  id: string;
  name?: string;
}

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  target: TerminalTarget;
  /** 通用参数（target/sessionId/cli/socket/host/needsSudo）。 */
  params: () => Record<string, unknown>;
  active: boolean;
}>();

const host = ref<HTMLElement | null>(null);
const error = ref("");
const endedReason = ref("");
const exitCode = ref<number | null>(null);
const connecting = ref(false);
let terminal: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let throttle: TerminalWriteThrottle | null = null;
let gate: OutputGate | null = null;
let resizeObserver: ResizeObserver | null = null;
let appearanceObserver: MutationObserver | null = null;
let appearanceFrame = 0;
let oscDisposables: Array<{ dispose(): void }> = [];

const handle = useDockerTerminal({
  onData(data) {
    if (!terminal || !gate || !throttle) return;
    writeDockerTerminalFrames(
      [{ stream: 0, sequence: 0, data }],
      gate,
      throttle,
    );
  },
  onEnd(reason, code) {
    endedReason.value = reason;
    exitCode.value = code;
  },
  onError(message) {
    error.value = message;
  },
});

const statusText = computed(() => {
  if (error.value) return error.value;
  if (endedReason.value === "closed") return props.t("docker.terminalClosed");
  if (endedReason.value === "exited") {
    const code = exitCode.value;
    return code === null
      ? props.t("docker.terminalExited")
      : props.t("docker.terminalExitedCode", { code });
  }
  if (endedReason.value === "error") return props.t("docker.terminalError");
  return "";
});

/** 外观设置变更（宿主切主题/改配色/改字号）时就地刷新，不重建终端。 */
function applyAppearanceToTerminal(): void {
  if (!terminal) return;
  const { patch, behavior, font, theme } = currentHostTerminalOptions();
  terminal.options.theme = theme;
  terminal.options.fontFamily = font.fontFamily;
  terminal.options.fontSize = font.fontSize;
  terminal.options.fontWeight = patch.fontWeight;
  terminal.options.fontWeightBold = patch.fontWeightBold;
  terminal.options.lineHeight = patch.lineHeight;
  terminal.options.letterSpacing = patch.letterSpacing;
  terminal.options.cursorStyle = patch.cursorStyle;
  terminal.options.cursorBlink = patch.cursorBlink;
  terminal.options.cursorInactiveStyle = patch.cursorInactiveStyle;
  terminal.options.drawBoldTextInBrightColors = patch.drawBoldTextInBrightColors;
  terminal.options.minimumContrastRatio = patch.minimumContrastRatio;
  terminal.options.scrollback = behavior.scrollback;
  terminal.options.scrollOnUserInput = behavior.scrollOnUserInput;
  terminal.options.wordSeparator = behavior.wordSeparator;
  terminal.options.ignoreBracketedPasteMode = behavior.ignoreBracketedPasteMode;
  terminal.options.macOptionIsMeta = behavior.macOptionIsMeta;
  fitAddon?.fit();
  void handle.resize(terminal.cols, terminal.rows);
}

function ensureTerminal(): boolean {
  if (terminal) return true;
  if (!host.value) return false;
  const { patch, behavior, font, theme } = currentHostTerminalOptions();
  terminal = new Terminal({
    convertEol: false,
    cursorBlink: patch.cursorBlink,
    cursorStyle: patch.cursorStyle,
    cursorInactiveStyle: patch.cursorInactiveStyle,
    fontFamily: font.fontFamily,
    fontSize: font.fontSize,
    fontWeight: patch.fontWeight,
    fontWeightBold: patch.fontWeightBold,
    lineHeight: patch.lineHeight,
    letterSpacing: patch.letterSpacing,
    drawBoldTextInBrightColors: patch.drawBoldTextInBrightColors,
    minimumContrastRatio: patch.minimumContrastRatio,
    scrollback: behavior.scrollback,
    scrollOnUserInput: behavior.scrollOnUserInput,
    wordSeparator: behavior.wordSeparator,
    ignoreBracketedPasteMode: behavior.ignoreBracketedPasteMode,
    macOptionIsMeta: behavior.macOptionIsMeta,
    // Unicode11Addon 的 activeVersion 走 proposed API（与工作台终端一致）。
    allowProposedApi: true,
    theme,
  });
  fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(host.value);
  // 与工作台终端一致：emoji/新版 CJK 按两列计宽，表格/对齐输出不会错位。
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
  // vim/tmux 启动时用 OSC 10/11 查询前景/背景色；xterm 内核不应答，需按当前
  // 生效主题补答，否则容器内 TUI 会按内建色板渲染。颜色"设置"分支交回内核。
  oscDisposables = [
    terminal.parser.registerOscHandler(10, (data) =>
      handleTerminalColorQuery(terminal!, 10, currentHostTerminalTheme().foreground, "#c9d1d9", data)),
    terminal.parser.registerOscHandler(11, (data) =>
      handleTerminalColorQuery(terminal!, 11, currentHostTerminalTheme().background, "#0d1117", data)),
  ];
  terminal.onData((data) => {
    handle.sendInput(new TextEncoder().encode(data));
  });
  terminal.onResize(({ cols, rows }) => {
    void handle.resize(cols, rows);
  });
  throttle = createTerminalWriteThrottle({
    sink(data) {
      terminal?.write(data);
      terminal?.scrollToBottom();
    },
  });
  gate = createOutputGate();
  fitAddon.fit();
  return true;
}

function disposeTerminal(): void {
  for (const disposable of oscDisposables) disposable.dispose();
  oscDisposables = [];
  throttle?.dispose();
  throttle = null;
  gate = null;
  terminal?.dispose();
  terminal = null;
  fitAddon = null;
}

async function begin(): Promise<void> {
  if (!props.active) return;
  error.value = "";
  endedReason.value = "";
  exitCode.value = null;
  await nextTick();
  if (!ensureTerminal()) return;
  fitAddon?.fit();
  const size = terminal;
  // 每次打开都是新 PTY：清掉上一段会话的横幅/提示，避免切页签回来看到两份
  // 起始输出（关闭时只停流，xterm 缓冲仍在）。
  size?.reset();
  connecting.value = true;
  const started = await handle.open({
    ...props.params(),
    containerId: props.target.id,
    shell: "auto",
    cols: size?.cols ?? 80,
    rows: size?.rows ?? 24,
  });
  connecting.value = false;
  if (!started) {
    error.value = error.value || props.t("docker.terminalStartFailed");
  } else {
    terminal?.focus();
  }
}

async function retry(): Promise<void> {
  await handle.close();
  await begin();
}

watch(
  () => props.active,
  (active) => {
    if (active) void begin();
    else void handle.close();
  },
  { immediate: true },
);

watch(
  () => props.target.id,
  () => {
    if (props.active) void retry();
  },
);

onMounted(() => {
  if (host.value && typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(() => {
      fitAddon?.fit();
      if (terminal) void handle.resize(terminal.cols, terminal.rows);
    });
    resizeObserver.observe(host.value);
  }
  // 宿主外观（主题/配色方案/字体）经 documentElement 的 class/style 下发；
  // 与工作台终端一样就地跟随，容器终端不必重开就能换主题。
  if (typeof MutationObserver === "function") {
    appearanceObserver = new MutationObserver(() => {
      if (appearanceFrame) return;
      if (typeof requestAnimationFrame !== "function") {
        applyAppearanceToTerminal();
        return;
      }
      appearanceFrame = requestAnimationFrame(() => {
        appearanceFrame = 0;
        applyAppearanceToTerminal();
      });
    });
    appearanceObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  appearanceObserver?.disconnect();
  appearanceObserver = null;
  if (appearanceFrame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(appearanceFrame);
  appearanceFrame = 0;
  void handle.close();
  disposeTerminal();
});
</script>

<template>
  <div class="docker-terminal-pane">
    <div class="docker-terminal-host" ref="host" />
    <div v-if="connecting" class="docker-terminal-status">
      <Loader2 class="docker-terminal-spinner" />
      <span>{{ props.t("docker.terminalConnecting") }}</span>
    </div>
    <div v-else-if="statusText" class="docker-terminal-status" :title="statusText">
      <span class="docker-terminal-status-text">{{ statusText }}</span>
      <button type="button" class="docker-terminal-retry" :title="props.t('docker.terminalRetry')" :aria-label="props.t('docker.terminalRetry')" @click="retry">
        <RotateCw />
      </button>
    </div>
  </div>
</template>

<style scoped>
.docker-terminal-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  gap: 0.25rem;
}
.docker-terminal-host {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  /* 与工作台终端同一底色变量；内边距/视口规则在 style.css 里共用。 */
  background: var(--ssh-terminal-background);
}
.docker-terminal-status {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.25rem 0.5rem;
  font-size: 0.75rem;
  color: var(--muted-foreground, #888);
  border-top: 1px solid var(--border, #333);
}
.docker-terminal-status-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.docker-terminal-spinner {
  width: 0.9rem;
  height: 0.9rem;
  animation: spin 1s linear infinite;
}
.docker-terminal-retry {
  display: inline-flex;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.docker-terminal-retry svg {
  width: 0.9rem;
  height: 0.9rem;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
