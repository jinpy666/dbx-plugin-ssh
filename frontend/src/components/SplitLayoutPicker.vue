<script setup lang="ts">
/**
 * 分屏布局选择器：一张「小方格矩阵」（5 列 × 4 行）。鼠标滑过某一格时，从
 * 左上角到该格形成一个矩形选区（阴影高亮），矩形就是分屏预览——列数×行数
 * ＝窗格总数与排列；点一下即按该矩形摆出分屏。
 *
 * 悬停状态刻意留在组件内：App.vue 是个上万行的巨型组件，把 hover 事件抬到
 * 父级会让整棵模板在每次鼠标移动时重渲染（用户反馈「卡卡的」），这里局部
 * 重渲染只有 20 个格子。
 *
 * 计数口径：选区覆盖的格子数 = 含主窗格在内的窗格总数（主窗格占掉左上角
 * 一格），真正新增的空窗格是「总数 - 1」。
 */
import { computed, ref } from "vue";

const props = defineProps<{
  /** 含主窗格在内的最终总窗格上限（默认分屏组上限 SPLIT_GROUP_MAX）。 */
  maxTotal: number;
  t: (key: string, values?: Record<string, string | number>) => string;
}>();

const emit = defineEmits<{ create: [rows: number, cols: number] }>();

const LAYOUT_COLS = 5;
const LAYOUT_ROWS = 4;
const columnOptions = Array.from({ length: LAYOUT_COLS }, (_, index) => index + 1);
const rowOptions = Array.from({ length: LAYOUT_ROWS }, (_, index) => index + 1);

const anchor = ref<HTMLElement>();
/** 默认停在 1×1（只含主窗格），鼠标进入矩阵后再铺选区。 */
const hoverRow = ref(1);
const hoverCol = ref(1);

/** 扁平的格子列表（行优先），模板一次渲染成 CSS grid。 */
const cells = computed(() =>
  rowOptions.flatMap((row) => columnOptions.map((col) => ({ key: `${row}-${col}`, row, col }))),
);

const maxTotal = computed(() => Math.max(props.maxTotal, 1));
/** 选区覆盖的窗格总数（含主窗格），超出配额时截断。 */
const total = computed(() => Math.min(hoverRow.value * hoverCol.value, maxTotal.value));
const clamped = computed(() => hoverRow.value * hoverCol.value > maxTotal.value);
const hint = computed(() => props.t("splitPaneLayoutHint", { count: total.value }));
/** 矩形的视觉方向 → 结果方向，和实际落地一致（宽/正方＝左右并排）。 */
const directionLabel = computed(() =>
  props.t(hoverCol.value >= hoverRow.value ? "splitPaneDirectionRight" : "splitPaneDirectionBottom"),
);

function inRegion(row: number, col: number): boolean {
  return row <= hoverRow.value && col <= hoverCol.value;
}

function highlight(row: number, col: number): void {
  hoverRow.value = row;
  hoverCol.value = col;
}

function onMouseLeave(): void {
  // 键盘焦点仍在矩阵内时保留高亮，避免 Enter 触发的格子与提示不一致。
  if (anchor.value?.contains(document.activeElement)) return;
  highlight(1, 1);
}

function pick(row = hoverRow.value, col = hoverCol.value): void {
  // 只选 1 格意味着「只有主窗格」，没有可分的，点了也不该有任何动作。
  if (Math.min(row * col, maxTotal.value) < 2) return;
  emit("create", row, col);
}
</script>

<template>
  <div ref="anchor" class="split-layout-picker" @mouseleave="onMouseLeave">
    <button
      v-for="cell in cells"
      :key="cell.key"
      type="button"
      class="split-layout-picker-cell"
      :class="{ 'in-region': inRegion(cell.row, cell.col), 'is-end': cell.row === hoverRow && cell.col === hoverCol }"
      :aria-label="`${cell.col} × ${cell.row}`"
      @mouseenter="highlight(cell.row, cell.col)"
      @focus="highlight(cell.row, cell.col)"
      @click="pick(cell.row, cell.col)"
    />
    <p class="split-layout-preview-hint" :class="{ 'is-clamped': clamped }">
      {{ hoverCol }} × {{ hoverRow }} · {{ hint }}
      · {{ directionLabel }}
      <span v-if="clamped" class="split-layout-clamp">{{ t("splitPaneMaxPanes", { max: maxTotal }) }}</span>
    </p>
  </div>
</template>
