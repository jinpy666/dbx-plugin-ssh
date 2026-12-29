<script setup lang="ts">
/**
 * 分屏副终端窗格：承载副会话的独立 xterm 实例。
 *
 * 终端实例由 useSplitPanes.mountPane() 在挂载时创建（外观与主终端同源），
 * 本组件只负责 DOM 容器、尺寸观察（ResizeObserver → ssh/terminal/resize）
 * 与窗格壳（标题/状态徽标/关闭）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ChevronLeft, ChevronRight, Copy, MousePointerClick, X } from "@lucide/vue";
import type { SplitPaneRecord, UseSplitPanes } from "../composables/useSplitPanes";

const props = defineProps<{
  pane: SplitPaneRecord;
  split: UseSplitPanes;
  t: (key: string, values?: Record<string, string | number>) => string;
  /** #306 无折行模式：容器横向滚动承载宽列画布（权威态在 App 的 terminalBehavior）。 */
  noWrap: boolean;
  /** #327 遗留：分屏组网格态——显示窗格顺序按钮（按 DOM 序前移/后移一格）。 */
  grid?: boolean;
}>();

const emit = defineEmits<{ (event: "move", delta: -1 | 1): void; (event: "pick"): void; (event: "clone"): void }>();
/** 当前主会话是否可复制到本窗格（computed 在 split 对象内，模板取 .value 保持响应）。 */
const canClone = computed(() => props.split.canCloneSession.value);

const host = ref<HTMLElement>();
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
    // #306：无折行模式在 fit 之后抬列（备用屏自动回退），再以最终列数同步 PTY。
    props.split.applyPaneNoWrap(props.pane.id);
    if (terminal.cols !== lastCols || terminal.rows !== lastRows) {
      lastCols = terminal.cols;
      lastRows = terminal.rows;
      props.split.resizePane(props.pane.id, terminal.cols, terminal.rows);
    }
  } catch {
    /* iframe 随宿主切 tab 短暂脱离 DOM：静默跳过，回切后由下一次观察自愈 */
  }
}

onMounted(() => {
  if (!host.value) return;
  props.split.mountPane(props.pane.id, host.value);
  syncSize();
  resizeObserver = new ResizeObserver(() => syncSize());
  resizeObserver.observe(host.value);
});

// 空窗格填充 / 已绑定窗格替换会话：sessionId 变化后按新会话重建 xterm 实例。
watch(
  () => props.pane.sessionId,
  async (next, previous) => {
    resizeObserver?.disconnect();
    resizeObserver = undefined;
    lastCols = 0;
    lastRows = 0;
    if (previous) props.split.unmountPane(props.pane.id);
    if (!next) return;
    await nextTick();
    if (!host.value) return;
    props.split.mountPane(props.pane.id, host.value);
    syncSize();
    resizeObserver = new ResizeObserver(() => syncSize());
    resizeObserver.observe(host.value);
  },
);

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = undefined;
  props.split.unmountPane(props.pane.id);
});
</script>

<template>
  <div class="split-pane" :data-state="pane.state">
    <header
      class="split-pane-head"
      :title="t('splitPaneHeadHint')"
      @contextmenu.prevent.stop="emit('pick')"
    >
      <span class="split-pane-title" :title="pane.subtitle ? `${pane.title} · ${pane.subtitle}` : pane.title">
        <span class="split-pane-dot" aria-hidden="true" />{{ pane.title }}<span v-if="pane.subtitle" class="split-pane-sub mono">{{ pane.subtitle }}</span>
      </span>
      <span v-if="pane.state === 'closed'" class="split-pane-badge" :title="pane.error">{{ pane.error }}</span>
      <span v-if="grid" class="split-pane-order">
        <button
          type="button"
          class="split-pane-order-btn"
          :title="t('splitPaneMoveUp')"
          :aria-label="t('splitPaneMoveUp')"
          @click="emit('move', -1)"
        ><ChevronLeft :size="13" aria-hidden="true" /></button>
        <button
          type="button"
          class="split-pane-order-btn"
          :title="t('splitPaneMoveDown')"
          :aria-label="t('splitPaneMoveDown')"
          @click="emit('move', 1)"
        ><ChevronRight :size="13" aria-hidden="true" /></button>
      </span>
      <button
        type="button"
        class="split-pane-close"
        :title="t('splitPaneClose')"
        :aria-label="t('splitPaneClose')"
        @click="split.closePane(pane.id)"
      ><X /></button>
    </header>
    <div v-if="pane.state !== 'empty'" ref="host" class="split-pane-host" :class="{ 'terminal-h-scroll': noWrap }" />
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
  </div>
</template>
