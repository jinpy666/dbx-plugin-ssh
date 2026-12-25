<script setup lang="ts">
/**
 * 分屏副终端窗格：承载副会话的独立 xterm 实例。
 *
 * 终端实例由 useSplitPanes.mountPane() 在挂载时创建（外观与主终端同源），
 * 本组件只负责 DOM 容器、尺寸观察（ResizeObserver → ssh/terminal/resize）
 * 与窗格壳（标题/状态徽标/关闭）。「选择会话」是该窗格上的紧凑 Popover
 * （session-menu 同款列表语义），不再铺满整个分屏区。
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ChevronLeft, ChevronRight, Loader2, MousePointerClick, Terminal as TerminalIcon, X } from "@lucide/vue";
import { Popover, PopoverAnchor, PopoverContent } from "./ui/popover";
import type { SplitPaneRecord, SplitPaneSessionSummary, UseSplitPanes } from "../composables/useSplitPanes";

const props = defineProps<{
  pane: SplitPaneRecord;
  split: UseSplitPanes;
  t: (key: string, values?: Record<string, string | number>) => string;
  /** #306 无折行模式：容器横向滚动承载宽列画布（权威态在 App 的 terminalBehavior）。 */
  noWrap: boolean;
  /** #327 遗留：分屏组网格态——显示窗格顺序按钮（按 DOM 序前移/后移一格）。 */
  grid?: boolean;
  /** 本窗格正在挑会话（App 侧 pickTarget === pane.id）：锚定本窗格弹出选择器。 */
  pickOpen?: boolean;
  pickLoading?: boolean;
  pickRows?: SplitPaneSessionSummary[];
}>();

const emit = defineEmits<{
  (event: "move", delta: -1 | 1): void;
  (event: "pick"): void;
  (event: "close-pick"): void;
  (event: "attach", row: SplitPaneSessionSummary): void;
}>();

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

/** 镜像会话选择行的展示文本：user@host:port，缺字段时逐级回落。 */
function rowLabel(row: { username?: string; host?: string; port?: number }): string {
  const user = typeof row.username === "string" && row.username ? row.username : "";
  const host = typeof row.host === "string" && row.host ? row.host : "";
  const endpoint = user && host ? `${user}@${host}` : host || "?";
  return typeof row.port === "number" && row.port > 0 ? `${endpoint}:${row.port}` : endpoint;
}
</script>

<template>
  <Popover :open="pickOpen ?? false" @update:open="(open) => { if (!open) emit('close-pick'); }">
    <PopoverAnchor as-child>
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
    </PopoverAnchor>
    <!-- 选择会话弹层：session-menu 同款紧凑列表（不再铺满分屏区）。 -->
    <PopoverContent v-if="pickOpen" class="popover session-menu-popover split-pick-popover" align="start" :side-offset="5">
      <h3>{{ t("splitPanePickFor", { title: pane.title }) }}</h3>
      <div v-if="pickLoading" class="empty compact"><Loader2 class="spinning" />{{ t("loading") }}</div>
      <template v-else>
        <!-- 当前存活会话：跨 tab / 跨连接的镜像来源。连接编排归宿主
             （#327 结论：插件不提供保存连接的一键式拨号入口），这里只做镜像。 -->
        <button
          v-for="row in pickRows"
          :key="row.sessionId"
          type="button"
          class="session-menu-item"
          @click="emit('attach', row)"
        >
          <TerminalIcon /><span class="mono">{{ rowLabel(row) }}</span>
        </button>
        <p v-if="!pickRows?.length" class="muted split-picker-empty">{{ t("splitPaneNoOtherSessions") }}</p>
      </template>
    </PopoverContent>
  </Popover>
</template>
