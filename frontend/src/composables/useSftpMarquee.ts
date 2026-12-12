import { onBeforeUnmount, ref, type Ref } from "vue";
import { marqueeRowRange, mergeMarqueeSelection } from "../lib/sftpMarquee";

// issue #360：SFTP 文件列表框选（marquee）事件接线。几何/集合计算在
// lib/sftpMarquee（有单测），这里只做指针事件与滚动的编排：
//   - 仅鼠标左键在「空白处」（非行/按钮/输入框/表头/列宽手柄）按下才起框，
//     行上单击/Ctrl/Shift 选择、双击、右键、拖放上传、重命名聚焦均不受影响；
//   - 普通拖动替换选择，Ctrl/Shift 拖动在按下时刻的选择快照上追加；
//   - 命中区间基于全量 visibleEntries（与渲染窗口无关，同既有选择语义），
//     起点锚定为滚动内容坐标，拖动中滚动（滚轮/边缘自动滚动）后重算命中；
//   - 松开时把行尾锚点回给调用方（后续 Shift+点击 从该行扩展）。
// 触摸/笔不启用：列表的触摸滚动是原生手势，不与框选抢占。

export interface MarqueeBoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 距视口上下边缘多少 px 内开始自动滚动。 */
const MARQUEE_EDGE_PX = 24;
/** 自动滚动最大速度（px/帧），越贴近边缘越快。 */
const MARQUEE_MAX_SPEED_PX = 16;
/** 位移超过该阈值才算「拖动框选」，否则视为空白处单击（清除选择）。 */
const MARQUEE_CLICK_THRESHOLD_PX = 3;

interface MarqueeBandState {
  /** 按下时刻的锚点（滚动内容坐标）：横向/纵向滚动都不漂移。 */
  startContentX: number;
  startContentY: number;
  /** 按下时的屏幕坐标（判定拖动方向与点击阈值）。 */
  startScreenX: number;
  startScreenY: number;
  additive: boolean;
  /** 位移过阈值后置真：之后的移动才参与命中计算。 */
  moved: boolean;
  /** 按下时刻的选择快照（additive 合并基线）。 */
  baseline: string[];
  lastClientX: number;
  lastClientY: number;
  lastRange: { start: number; end: number } | null;
}

export function useSftpMarquee(options: {
  fileRowsEl: Ref<HTMLElement | null>;
  /** 选框覆盖层的定位容器（.file-table，CSS 已 position:relative）。 */
  fileTableEl: Ref<HTMLElement | null>;
  visibleEntries: Ref<ReadonlyArray<{ uri: string }>>;
  rowHeight: Ref<number>;
  selectedUris: Ref<string[]>;
  /** 主高亮锚（模板 selectedPath || selectedUriSet 双条件）：替换为空时须同步
   *  清空，否则被清选择的行仍以 selectedPath 单独保持高亮（幻影选中）。 */
  selectedPath: Ref<string>;
  /** 松开时回传行尾锚点（按拖动方向取首/末命中行）；无命中不回调。 */
  onAnchor: (uri: string) => void;
}) {
  const { fileRowsEl, fileTableEl, visibleEntries, rowHeight, selectedUris, selectedPath, onAnchor } = options;
  const marqueeBox = ref<MarqueeBoxRect | null>(null);
  let band: MarqueeBandState | null = null;
  let rafId = 0;

  /** 指针当前位置的内容坐标与按点组成的有序带 [top, bottom]。 */
  function bandContentRange(clientX: number, clientY: number): { top: number; bottom: number; left: number; right: number; rows: HTMLElement; rect: DOMRect } | null {
    const rows = fileRowsEl.value;
    if (!rows || !band) return null;
    const rect = rows.getBoundingClientRect();
    const x = clientX - rect.left + rows.scrollLeft;
    const y = clientY - rect.top + rows.scrollTop;
    return {
      top: Math.min(band.startContentY, y),
      bottom: Math.max(band.startContentY, y),
      left: Math.min(band.startContentX, x),
      right: Math.max(band.startContentX, x),
      rows,
      rect,
    };
  }

  function headerHeight(rows: HTMLElement): number {
    const header = rows.querySelector<HTMLElement>(".file-header");
    return header?.offsetHeight ?? 0;
  }

  function applyHit(range: { start: number; end: number } | null, additive: boolean) {
    if (!band) return;
    band.lastRange = range;
    const hit = range ? visibleEntries.value.slice(range.start, range.end + 1).map((entry) => entry.uri) : [];
    const merged = mergeMarqueeSelection(band.baseline, hit, additive);
    selectedUris.value = merged;
    // 替换语义清空了选择（拖过空白区）时同步清主高亮，避免幻影选中。
    if (!additive && !merged.length) selectedPath.value = "";
  }

  function updateBand(clientX: number, clientY: number) {
    if (!band) return;
    band.lastClientX = clientX;
    band.lastClientY = clientY;
    // 阈值内不算框选：padTop 区的零位移“点击”几何上落在首行条带里，放行会
    // 误选第 0 行；真正的空白单击语义（清除选择）在 pointerup 里处理。
    if (!band.moved) {
      const distance = Math.max(Math.abs(clientX - band.startScreenX), Math.abs(clientY - band.startScreenY));
      if (distance < MARQUEE_CLICK_THRESHOLD_PX) return;
      band.moved = true;
    }
    const zone = bandContentRange(clientX, clientY);
    if (!zone) return;
    const table = fileTableEl.value;
    if (table) {
      const tableRect = table.getBoundingClientRect();
      marqueeBox.value = {
        left: zone.left - zone.rows.scrollLeft + zone.rect.left - tableRect.left,
        top: zone.top - zone.rows.scrollTop + zone.rect.top - tableRect.top,
        width: zone.right - zone.left,
        height: zone.bottom - zone.top,
      };
    }
    applyHit(
      marqueeRowRange({ headerHeight: headerHeight(zone.rows), rowHeight: rowHeight.value, total: visibleEntries.value.length }, zone.top, zone.bottom),
      band.additive,
    );
  }

  // 边缘自动滚动：指针停在视口上下边缘时按帧推进滚动，每帧按新 scrollTop
  // 重算选框与命中（大目录拖到视口外续选）。未过拖动阈值不滚：空白处靠边
  // 的单击不该自己把列表推走。
  function edgeAutoscrollTick() {
    if (!band) return;
    if (!band.moved) {
      rafId = requestAnimationFrame(edgeAutoscrollTick);
      return;
    }
    const rows = fileRowsEl.value;
    if (!rows) return;
    const rect = rows.getBoundingClientRect();
    const y = band.lastClientY;
    let delta = 0;
    if (y < rect.top + MARQUEE_EDGE_PX) delta = -edgeSpeed(rect.top + MARQUEE_EDGE_PX - y);
    else if (y > rect.bottom - MARQUEE_EDGE_PX) delta = edgeSpeed(y - (rect.bottom - MARQUEE_EDGE_PX));
    if (delta) {
      rows.scrollTop += delta;
      updateBand(band.lastClientX, band.lastClientY);
    }
    rafId = requestAnimationFrame(edgeAutoscrollTick);
  }

  function edgeSpeed(edgeDistance: number): number {
    return Math.max(2, Math.round((1 - edgeDistance / MARQUEE_EDGE_PX) * MARQUEE_MAX_SPEED_PX));
  }

  function onDocumentPointerMove(event: PointerEvent) {
    updateBand(event.clientX, event.clientY);
  }

  function onDocumentPointerUp(event: PointerEvent) {
    const finished = band;
    endBand();
    if (!finished) return;
    // 阈值内松开 = 空白处单击：普通点击清除选择（文件管理器惯例）；带修饰键
    // 的点击不改动选择。拖动框选的命中结果在移动中已应用，这里只回锚点。
    if (!finished.moved) {
      if (!finished.additive) {
        selectedUris.value = [];
        selectedPath.value = "";
      }
      return;
    }
    // 行尾锚点：向下拖取末命中行，向上拖取首命中行——后续 Shift+点击
    // 从该行扩展，与文件管理器一致。
    if (finished.lastRange) {
      const downward = event.clientY >= finished.startScreenY;
      const index = downward ? finished.lastRange.end : finished.lastRange.start;
      const uri = visibleEntries.value[index]?.uri;
      if (uri) onAnchor(uri);
    }
  }

  function endBand() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    band = null;
    marqueeBox.value = null;
    document.body.classList.remove("sftp-marquee-active");
    document.removeEventListener("pointermove", onDocumentPointerMove);
    document.removeEventListener("pointerup", onDocumentPointerUp);
    document.removeEventListener("pointercancel", endBand);
    fileRowsEl.value?.removeEventListener("scroll", onRowsScroll);
  }

  function onRowsScroll() {
    if (band) updateBand(band.lastClientX, band.lastClientY);
  }

  /** 绑定到 .file-rows 的 @pointerdown：只认鼠标左键 + 空白目标。 */
  function onFileRowsPointerDown(event: PointerEvent) {
    if (event.button !== 0 || event.pointerType !== "mouse") return;
    const target = event.target as Element | null;
    // 行/表头排序钮/列宽手柄/重命名输入框等交互元素一律让路；表头空白区
    // 也不起框（表头不是条目区，避免表头横拖误清选择）。
    if (!target || target.closest(".file-row, .file-header, .col-resizer, button, input, select, textarea, a, [contenteditable='true'], .rename-input")) return;
    const rows = fileRowsEl.value;
    if (!rows) return;
    const rect = rows.getBoundingClientRect();
    // 原生滚动条也以 .file-rows 为目标：落在滚动条上不起框，避免 preventDefault
    // 干扰拖动滚动条（clientWidth/Height 不含滚动条区域）。
    if (event.clientX - rect.left >= rows.clientWidth || event.clientY - rect.top >= rows.clientHeight) return;
    band = {
      startContentX: event.clientX - rect.left + rows.scrollLeft,
      startContentY: event.clientY - rect.top + rows.scrollTop,
      startScreenX: event.clientX,
      startScreenY: event.clientY,
      additive: event.ctrlKey || event.metaKey || event.shiftKey,
      moved: false,
      baseline: [...selectedUris.value],
      lastClientX: event.clientX,
      lastClientY: event.clientY,
      lastRange: null,
    };
    // 阻止从空白处发起的原生文本选择/兼容鼠标事件链；面板聚焦不受影响
    // （focusSftpPaneOnPointerDown 在 pointerdown 上手动聚焦，不走默认行为）。
    event.preventDefault();
    document.body.classList.add("sftp-marquee-active");
    document.addEventListener("pointermove", onDocumentPointerMove);
    document.addEventListener("pointerup", onDocumentPointerUp);
    document.addEventListener("pointercancel", endBand);
    rows.addEventListener("scroll", onRowsScroll);
    rafId = requestAnimationFrame(edgeAutoscrollTick);
    updateBand(event.clientX, event.clientY);
  }

  onBeforeUnmount(endBand);

  return {
    marqueeBox,
    onFileRowsPointerDown,
  };
}
