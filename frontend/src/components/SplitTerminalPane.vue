<script setup lang="ts">
/**
 * 分屏副终端窗格：独立 xterm、标题栏（复制/最大化/广播排除/重连/关闭）、
 * 断线重连提示条与粘贴拦截。终端实例由 useSplitPanes.mountPane 创建。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ChevronLeft, ChevronRight, Copy, Loader2, Maximize2, Minimize2, MousePointerClick, RefreshCw, Volume2, VolumeX, X } from "@lucide/vue";
import type { SplitPaneRecord, UseSplitPanes } from "../composables/useSplitPanes";
import { TERMINAL_RECONNECT_DELAYS } from "../lib/terminalReconnect";

const props = defineProps<{
  pane: SplitPaneRecord;
  split: UseSplitPanes;
  t: (key: string, values?: Record<string, string | number>) => string;
  noWrap: boolean;
  grid?: boolean;
  index: number;
  active: boolean;
  maximized: boolean;
  broadcast: boolean;
  broadcastMuted: boolean;
}>();

const emit = defineEmits<{ (event: "move", delta: -1 | 1): void; (event: "pick"): void; (event: "clone"): void; (event: "swap", sourceId: string): void; (event: "host-contextmenu", mouseEvent: MouseEvent): void; (event: "host-middleclick", mouseEvent: MouseEvent): void; (event: "host-wheel", wheelEvent: WheelEvent): void }>();
const dragOver = ref(false);
const editingTitle = ref(false);
const titleDraft = ref("");
const titleInput = ref<HTMLInputElement>();
const canClone = computed(() => props.split.canCloneSession.value);
const canDuplicate = computed(
  () => props.pane.state === "connected" && !props.pane.mirrored && Boolean(props.pane.connectionId),
);
const maxReconnectAttempts = TERMINAL_RECONNECT_DELAYS.length;

const host = ref<HTMLElement>();
const now = ref(Date.now());
let countdownTimer: number | undefined;
let resizeObserver: ResizeObserver | undefined;
let lastCols = 0;
let lastRows = 0;

function syncSize() {
  const runtime = props.split.runtimeFor(props.pane.id);
  const terminal = runtime?.terminal;
  const fit = runtime?.fit;
  if (!terminal || !fit || !host.value?.clientWidth || !host.value.clientHeight) return;
  try {
    fit.fit();
    props.split.applyPaneNoWrap(props.pane.id);
    if (terminal.cols !== lastCols || terminal.rows !== lastRows) {
      lastCols = terminal.cols;
      lastRows = terminal.rows;
      props.split.resizePane(props.pane.id, terminal.cols, terminal.rows);
    }
  } catch {
    /* iframe 切 tab 时静默跳过 */
  }
}

function clearCountdown(): void {
  if (countdownTimer !== undefined) {
    window.clearInterval(countdownTimer);
    countdownTimer = undefined;
  }
}

function syncCountdown(): void {
  clearCountdown();
  if (props.pane.state !== "reconnecting") return;
  now.value = Date.now();
  countdownTimer = window.setInterval(() => {
    now.value = Date.now();
  }, 250);
}

const reconnectSeconds = computed(() => {
  const nextAt = props.pane.reconnectNextAt ?? 0;
  return Math.max(0, Math.ceil((nextAt - now.value) / 1000));
});

function mountTerminal(): void {
  if (!host.value) return;
  props.split.mountPane(props.pane.id, host.value);
  syncSize();
  resizeObserver = new ResizeObserver(() => syncSize());
  resizeObserver.observe(host.value);
}

function disposeTerminal(): void {
  resizeObserver?.disconnect();
  resizeObserver = undefined;
  lastCols = 0;
  lastRows = 0;
}

onMounted(() => {
  mountTerminal();
  syncCountdown();
});

// 正常绑定/替换会话时 terminalKey 变化 → 重建 xterm；断线重连保留旧 key → 保留历史输出。
watch(
  () => props.pane.terminalKey ?? props.pane.sessionId,
  async (next, previous) => {
    disposeTerminal();
    if (previous) props.split.unmountPane(props.pane.id);
    if (!next) return;
    await nextTick();
    mountTerminal();
  },
);

watch(
  () => props.pane.state,
  (state) => {
    syncCountdown();
    if (state !== "connected") return;
    // 连接建立前 fit 触发的 resize 会被 resizePane 的连接态门丢弃；切到 connected 后
    // 用当前窗格尺寸补发一次，保证新开/替换/手动重连的 PTY 行列与窗格一致。
    lastCols = 0;
    lastRows = 0;
    void nextTick().then(() => {
      if (props.pane.state === "connected") syncSize();
    });
  },
);

onBeforeUnmount(() => {
  clearCountdown();
  disposeTerminal();
  props.split.unmountPane(props.pane.id);
});

async function startTitleEdit(): Promise<void> {
  if (editingTitle.value) return;
  titleDraft.value = props.pane.title;
  editingTitle.value = true;
  await nextTick();
  titleInput.value?.focus();
  titleInput.value?.select();
}

function commitTitleEdit(): void {
  if (!editingTitle.value) return;
  editingTitle.value = false;
  props.split.renamePane(props.pane.id, titleDraft.value);
}

function cancelTitleEdit(): void {
  if (!editingTitle.value) return;
  editingTitle.value = false;
  titleDraft.value = props.pane.title;
}

function onTitleKeydown(event: KeyboardEvent): void {
  event.stopPropagation();
  if (event.isComposing) return;
  if (event.key === "Enter") {
    event.preventDefault();
    commitTitleEdit();
    props.split.focusPane(props.pane.id);
  } else if (event.key === "Escape") {
    event.preventDefault();
    cancelTitleEdit();
    props.split.focusPane(props.pane.id);
  }
}

function onDragStart(event: DragEvent): void {
  if (editingTitle.value || (event.target as HTMLElement | null)?.closest("button")) {
    event.preventDefault();
    return;
  }
  event.dataTransfer?.setData("application/x-dbx-split-pane", props.pane.id);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
}

function onDragOver(event: DragEvent): void {
  if (!Array.from(event.dataTransfer?.types ?? []).includes("application/x-dbx-split-pane")) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  dragOver.value = true;
}

function onDrop(event: DragEvent): void {
  if (!Array.from(event.dataTransfer?.types ?? []).includes("application/x-dbx-split-pane")) return;
  event.preventDefault();
  event.stopPropagation();
  dragOver.value = false;
  const source = event.dataTransfer?.getData("application/x-dbx-split-pane");
  if (source && source !== props.pane.id) emit("swap", source);
}

function onPaste(event: ClipboardEvent): void {
  const target = event.target;
  if (!(target instanceof Element) || !target.closest(".split-pane-host")) return;
  event.preventDefault();
  event.stopPropagation();
  const text = event.clipboardData?.getData("text/plain") ?? "";
  void props.split.handlePanePaste(props.pane.id, text);
}

/** 点标题栏空白/标题名后把键盘焦点交给本窗格终端，避免输入仍落到上一个窗格。 */
function onHeaderClick(event: MouseEvent): void {
  const target = event.target;
  if (target instanceof Element && target.closest("button, input")) return;
  props.split.focusPane(props.pane.id);
}

function onHostWheel(event: WheelEvent): void {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  emit("host-wheel", event);
}
</script>

<template>
  <div
    class="split-pane"
    :class="{ 'is-active': active, 'is-maximized': maximized }"
    :data-state="pane.state"
    :data-split-pane-id="pane.id"
    :data-pane-index="index"
    @pointerdown="split.setActivePane(pane.id)"
    @paste.capture="onPaste"
  >
    <header
      class="split-pane-head"
      :class="{ 'is-drop-target': dragOver }"
      :draggable="editingTitle ? 'false' : 'true'"
      :title="`${t('splitPaneHeadHint')} · ${t('splitPaneRenameHint')} · ${t('splitPaneShortcutHint')}`"
      @contextmenu.prevent.stop="emit('pick')"
      @click="onHeaderClick"
      @dragstart="onDragStart"
      @dragover="onDragOver"
      @dragleave="dragOver = false"
      @drop="onDrop"
    >
      <input
        v-if="editingTitle"
        ref="titleInput"
        v-model="titleDraft"
        class="split-pane-title-input"
        type="text"
        maxlength="120"
        draggable="false"
        :aria-label="t('splitPaneRenameTitle')"
        :placeholder="t('splitPaneRenamePlaceholder')"
        @blur="commitTitleEdit"
        @keydown="onTitleKeydown"
        @pointerdown.stop
        @click.stop
        @dblclick.stop
        @contextmenu.stop
        @dragstart.prevent.stop
      />
      <span
        v-else
        class="split-pane-title"
        tabindex="0"
        role="button"
        :title="`${pane.subtitle ? `${pane.title} · ${pane.subtitle}` : pane.title} · ${t('splitPaneRenameHint')}`"
        @dblclick.stop="startTitleEdit"
        @keydown.enter.prevent.stop="startTitleEdit"
        @keydown.f2.prevent.stop="startTitleEdit"
      >
        <span class="split-pane-dot" aria-hidden="true" />{{ pane.title }}<span v-if="pane.subtitle" class="split-pane-sub mono">{{ pane.subtitle }}</span>
      </span>
      <span class="split-pane-key" aria-hidden="true">Alt+{{ index + 2 }}</span>
      <span v-if="pane.state === 'closed'" class="split-pane-badge" :title="pane.error">{{ pane.error }}</span>
      <span v-if="grid" class="split-pane-order">
        <button
          type="button"
          class="split-pane-order-btn"
          :title="t('splitPaneMoveUp')"
          :aria-label="t('splitPaneMoveUp')"
          @click.stop="emit('move', -1)"
        ><ChevronLeft :size="13" aria-hidden="true" /></button>
        <button
          type="button"
          class="split-pane-order-btn"
          :title="t('splitPaneMoveDown')"
          :aria-label="t('splitPaneMoveDown')"
          @click.stop="emit('move', 1)"
        ><ChevronRight :size="13" aria-hidden="true" /></button>
      </span>
      <button
        v-if="broadcast"
        type="button"
        class="split-pane-action"
        :class="{ 'is-muted': broadcastMuted }"
        :title="t(broadcastMuted ? 'splitPaneBroadcastUnmute' : 'splitPaneBroadcastMute')"
        :aria-label="t(broadcastMuted ? 'splitPaneBroadcastUnmute' : 'splitPaneBroadcastMute')"
        :aria-pressed="!broadcastMuted"
        @click.stop="split.togglePaneBroadcastMute(pane.id)"
      ><VolumeX v-if="broadcastMuted" :size="13" aria-hidden="true" /><Volume2 v-else :size="13" aria-hidden="true" /></button>
      <button
        v-if="canDuplicate"
        type="button"
        class="split-pane-action"
        :title="t('splitPaneDuplicate')"
        :aria-label="t('splitPaneDuplicate')"
        @click.stop="split.duplicatePane(pane.id)"
      ><Copy :size="13" aria-hidden="true" /></button>
      <button
        type="button"
        class="split-pane-action"
        :title="t(maximized ? 'splitPaneRestore' : 'splitPaneMaximize')"
        :aria-label="t(maximized ? 'splitPaneRestore' : 'splitPaneMaximize')"
        @click.stop="split.toggleMaximizePane(pane.id)"
      ><Minimize2 v-if="maximized" :size="13" aria-hidden="true" /><Maximize2 v-else :size="13" aria-hidden="true" /></button>
      <button
        type="button"
        class="split-pane-close"
        :title="t('splitPaneClose')"
        :aria-label="t('splitPaneClose')"
        @click.stop="split.closePane(pane.id)"
      ><X :size="14" /></button>
    </header>
    <div v-if="pane.state !== 'empty'" class="split-pane-body">
      <div
        ref="host"
        class="split-pane-host"
        :class="{ 'terminal-h-scroll': noWrap }"
        @contextmenu.prevent.stop="emit('host-contextmenu', $event)"
        @mousedown.middle="emit('host-middleclick', $event)"
        @wheel="onHostWheel"
      />
      <div class="split-pane-overlay"><slot name="overlay" /></div>
    </div>
    <div v-else class="split-pane-empty">
      <button
        v-if="canClone"
        type="button"
        class="split-pane-empty-pick split-pane-empty-clone"
        :title="t('copySessionTab')"
        :aria-label="t('copySessionTab')"
        @click="emit('clone')"
      >
        <Copy :size="15" aria-hidden="true" />
        <span>{{ t("copySessionTab") }}</span>
      </button>
      <button
        type="button"
        class="split-pane-empty-pick"
        :title="t('splitPanePickSession')"
        :aria-label="t('splitPanePickSession')"
        @click="emit('pick')"
      >
        <MousePointerClick :size="15" aria-hidden="true" />
        <span>{{ t('splitPanePickSession') }}</span>
      </button>
      <span class="split-pane-empty-hint">{{ t('splitPaneEmptyHint') }}</span>
    </div>
    <div v-if="pane.state === 'reconnecting'" class="split-pane-reconnect-bar" role="status">
      <Loader2 class="spinning" :size="13" aria-hidden="true" />
      <span>{{ t("splitPaneReconnecting", { attempt: pane.reconnectAttempt ?? 1, max: maxReconnectAttempts, seconds: reconnectSeconds }) }}</span>
      <button type="button" class="split-pane-reconnect-now" @click.stop="split.reconnectPaneNow(pane.id)">
        <RefreshCw :size="12" aria-hidden="true" />{{ t("splitPaneReconnectNow") }}
      </button>
    </div>
    <div v-else-if="pane.state === 'closed'" class="split-pane-reconnect-bar is-closed" role="status">
      <span class="split-pane-reconnect-error" :title="pane.error">{{ pane.error }}</span>
      <button
        v-if="!pane.mirrored && pane.connectionId"
        type="button"
        class="split-pane-reconnect-now"
        @click.stop="split.reconnectPaneNow(pane.id)"
      >
        <RefreshCw :size="12" aria-hidden="true" />{{ t("splitPaneReconnectNow") }}
      </button>
    </div>
  </div>
</template>