import type { SftpEntryKind, SftpEntryTargetKind, SftpColumn, SftpListColumn } from "../lib/sftpEntries";
import { COLUMN_MIN_WIDTHS, COLUMN_WIDTH_MAX, NAME_COLUMN_MAX, NAME_COLUMN_MIN, SFTP_OPTIONAL_COLUMN_ORDER, reorderSftpColumn, sftpEntryIsDirectoryLike } from "../lib/sftpEntries";
import type { SftpTypeFilter } from "../lib/sftpFileFilters";

type SftpSortColumn = "name" | "size" | "modified";
import { computed, nextTick, onBeforeUnmount, ref, watch, type Ref } from "vue";
import { filterSftpEntries } from "../lib/sftpFileFilters";
import { computeWindow } from "../lib/virtualWindow";
import { sftpCheckTrack, sftpColumnTrack, sftpGridMinWidthForOrder, sftpNameTrack } from "../lib/sftpGrid";
import { ArrowDown, ArrowUp, ArrowUpDown } from "@lucide/vue";
import { createSftpScrollMemory } from "../lib/sftpScrollMemory";

/** 复用 Collator 实例（issue #365）：`localeCompare` 每次带 options 会重新构造
 *  collator，50,000 条排序从 ~1.7s 降至 ~140ms。 */
const SFTP_NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// 列表条目的最小结构（App.vue 的 SftpEntry 为局部接口，按消费字段收敛）。
type ListingEntry = { uri: string; name: string; kind: SftpEntryKind; targetKind?: SftpEntryTargetKind; size?: number; modifiedAt?: number; owner?: string; group?: string; permissions?: string; lossy?: boolean };

/** SFTP 列表布局：排序（目录优先 + 名称/大小/时间）、搜索防抖过滤、
 * 类型/隐藏过滤联动、响应式 grid 列宽（比例分配 + 拖拽调整下限 + 持久化经
 * persistState）、虚拟滚动窗口（44px 行高 + overscan）。 */
export function useSftpListLayout(options: {
  entries: Ref<ListingEntry[]>;
  sort: Ref<{ column: SftpSortColumn; direction: "asc" | "desc" }>;
  visibleColumns: Ref<SftpColumn[]>;
  /** 列顺序（名称列 + 可选列；含隐藏列，供拖拽排序与恢复）。 */
  columnOrder: Ref<SftpListColumn[]>;
  sftpColumnWidths: Record<SftpColumn, number>;
  sftpNameWidth: Ref<number | null>;
  sftpSearch: Ref<string>;
  sftpTypeFilter: Ref<SftpTypeFilter>;
  sftpShowHidden: Ref<boolean>;
  session: Ref<{ sessionId?: string } | undefined>;
  sudoMode: Ref<boolean>;
  /** 每目录滚动位置记忆的命名空间（通常为连接 id，缺省回退 sessionId）。 */
  scrollNamespace?: () => string;
  /** 当前目录（目录切换时保存旧目录滚动位置并恢复新目录的）。 */
  currentPath: Ref<string>;
  /** 单行总高（px，含分隔线）：与 .file-row 的 CSS 档位保持同源（44/32/28）。 */
  rowHeight: Ref<number>;
  loadDirectory: (path?: string) => Promise<void>;
  persistState: () => void;
}) {
  let sftpResizing: { column: SftpColumn | "name"; startX: number; startWidth: number } | null = null;
  /** 拖列宽/拖列顺序结束后抑制浏览器补发的表头 click（避免误触发排序）。 */
  let suppressColumnSortClick = false;
  const { entries, sort, visibleColumns, columnOrder, sftpColumnWidths, sftpNameWidth, sftpSearch, sftpTypeFilter, sftpShowHidden, session, sudoMode, scrollNamespace, currentPath, rowHeight, loadDirectory, persistState } = options;

/** 当前可见列按用户拖拽后的顺序排列（名称列始终在，隐藏列不出现在轨道里）。 */
const orderedVisibleColumns = computed<SftpListColumn[]>(() => {
  const visible = new Set<SftpColumn>(visibleColumns.value);
  const ordered = columnOrder.value.filter((column) => column === "name" || visible.has(column));
  if (!ordered.includes("name")) ordered.unshift("name");
  for (const column of SFTP_OPTIONAL_COLUMN_ORDER) {
    if (visible.has(column) && !ordered.includes(column)) ordered.push(column);
  }
  return ordered;
});

const sortedEntries = computed(() => {
  const direction = sort.value.direction === "asc" ? 1 : -1;
  return [...entries.value].sort((left, right) => {
    // issue #330：目录符号链接与真目录一起排在前面（与文件夹图标一致）。
    const leftDir = sftpEntryIsDirectoryLike(left.kind, left.targetKind);
    const rightDir = sftpEntryIsDirectoryLike(right.kind, right.targetKind);
    if (leftDir && !rightDir) return -1;
    if (!leftDir && rightDir) return 1;
    let result = 0;
    if (sort.value.column === "size") result = (left.size ?? -1) - (right.size ?? -1);
    else if (sort.value.column === "modified") result = (left.modifiedAt ?? 0) - (right.modifiedAt ?? 0);
    else result = SFTP_NAME_COLLATOR.compare(left.name, right.name);
    return result * direction;
  });
});
const sftpGridStyle = computed(() => {
  // 可选列固定像素宽：拖拽某列只改本列宽度，不再用 fr 分摊导致其他列跟着变。
  // 名称列默认弹性填满剩余空间；用户手动拖过名称列后固定像素宽，列间关系
  // 才稳定（否则弹性名称列会把拖拽量吸收掉）。列顺序跟随用户拖拽结果。
  const nameWidth = sftpNameWidth.value;
  const nameMin = nameWidth ?? NAME_COLUMN_MIN;
  const order = orderedVisibleColumns.value;
  // 复选框列（issue #360 续作）固定窄轨在最前，不参与比例分配与列宽拖拽。
  const cols: string[] = [sftpCheckTrack()];
  for (const column of order) {
    if (column === "name") cols.push(nameWidth === null ? sftpNameTrack(nameMin) : `${nameWidth}px`);
    else cols.push(sftpColumnTrack(column, sftpColumnWidths[column]));
  }
  return {
    gridTemplateColumns: cols.join(" "),
    minWidth: `${sftpGridMinWidthForOrder(order, nameMin, sftpColumnWidths)}px`,
  };
});
const sftpFiltersActive = computed(() => sftpSearch.value.trim() !== "" || sftpTypeFilter.value !== "all" || sftpShowHidden.value);
const visibleEntries = computed(() => filterSftpEntries(sortedEntries.value, sftpSearch.value, sftpTypeFilter.value, sftpShowHidden.value));

// —— 文件列表窗口化（虚拟滚动）——
// 渲染层只挂可见窗口的行（行高 + 上下 spacer 撑总高，滚动条比例真实）；
// 选中、范围选择等逻辑层始终作用于全量 visibleEntries，与窗口无关。
// 方案：docs/SFTP_LIST_VIRTUAL_SCROLL_PLAN.zh-CN.md。行高由调用方给响应式
// 值（issue #360：紧凑行高 28 / 隐藏权限 32 / 默认 44，与 CSS 同源联动）。
const FILE_ROW_OVERSCAN = 10;
const fileRowsEl = ref<HTMLElement | null>(null);
const fileRowsViewportHeight = ref(0);
const fileScrollTop = ref(0);
const virtualFileWindow = computed(() =>
  computeWindow({
    scrollTop: fileScrollTop.value,
    viewportHeight: fileRowsViewportHeight.value,
    rowHeight: rowHeight.value,
    total: visibleEntries.value.length,
    overscan: FILE_ROW_OVERSCAN,
  }),
);
const windowedEntries = computed(() => visibleEntries.value.slice(virtualFileWindow.value.start, virtualFileWindow.value.end));

function onFileRowsScroll(event: Event) {
  fileScrollTop.value = (event.target as HTMLElement).scrollTop;
}

// —— 每目录滚动位置记忆 ——
// 切换目录时先把旧目录的滚动位置记下，等新目录 entries 渲染完（nextTick）
// 再恢复；同目录刷新不触发（currentPath 未变），新目录无记录则回到顶部。
// 命名空间优先用连接 id（跨重连仍记得），缺省回退 sessionId。
const scrollMemory = createSftpScrollMemory();
watch(
  [() => scrollNamespace?.() || session.value?.sessionId || "", () => currentPath.value],
  ([scope, path], previous) => {
    const [previousScope, previousPath] = previous;
    if (previousScope === scope && previousPath === path) return;
    scrollMemory.set(previousScope, previousPath, fileRowsEl.value?.scrollTop ?? fileScrollTop.value);
    const saved = scrollMemory.get(scope, path);
    void nextTick(() => {
      const el = fileRowsEl.value;
      const target = saved ?? 0;
      if (!el) {
        fileScrollTop.value = target;
        return;
      }
      el.scrollTop = target;
      // 回读实际值：目标超出当前列表可滚范围时浏览器会夹紧。
      fileScrollTop.value = el.scrollTop;
    });
  },
);

watch(fileRowsEl, (el, previous) => {
  if (previous === el) return;
  if (fileRowsResizeObserver) {
    fileRowsResizeObserver.disconnect();
    fileRowsResizeObserver = undefined;
  }
  if (!el) return;
  fileRowsViewportHeight.value = el.clientHeight;
  fileRowsResizeObserver = new ResizeObserver(() => {
    if (fileRowsResizeTarget) fileRowsViewportHeight.value = fileRowsResizeTarget.clientHeight;
  });
  fileRowsResizeTarget = el;
  fileRowsResizeObserver.observe(el);
});
let fileRowsResizeObserver: ResizeObserver | undefined;
let fileRowsResizeTarget: HTMLElement | undefined;

// 搜索输入防抖：大目录下每个按键 O(n) 过滤 + 全量 diff 明显掉帧；150ms
// 静默期后一次性生效（footer 计数与过滤随之滞后一拍，可接受）。
const SFTP_SEARCH_DEBOUNCE_MS = 150;
const sftpSearchDraft = ref("");
let sftpSearchDebounce: number | undefined;
watch(sftpSearchDraft, (value) => {
  window.clearTimeout(sftpSearchDebounce);
  sftpSearchDebounce = window.setTimeout(() => {
    sftpSearch.value = value;
  }, SFTP_SEARCH_DEBOUNCE_MS);
});
onBeforeUnmount(() => window.clearTimeout(sftpSearchDebounce));

function clearSftpSearch() {
  window.clearTimeout(sftpSearchDebounce);
  sftpSearchDraft.value = "";
  sftpSearch.value = "";
}

function toggleColumn(column: SftpColumn) {
  const hadOwnerData = visibleColumns.value.includes("owner") || visibleColumns.value.includes("group");
  visibleColumns.value = visibleColumns.value.includes(column) ? visibleColumns.value.filter((value) => value !== column) : [...visibleColumns.value, column];
  persistState();
  // 属主/属组列从关到开：当前列表可能没有 owner/group 数据（此前请求没带
  // includeOwner），重拉一次目录；关列不需要重拉。
  if ((column === "owner" || column === "group") && !hadOwnerData && session.value && !sudoMode.value) {
    void loadDirectory();
  }
}

// —— SFTP 列宽拖拽 ——
// 名称列（弹性填充）从 DOM 实时宽度起算；固定列从记录宽度起算。
function onColResizeStart(column: SftpColumn | "name", event: PointerEvent) {
  event.preventDefault();
  event.stopPropagation();
  // 拖列宽结束后浏览器仍可能给表头按钮补发 click：先置抑制标记，
  // 由 toggleSort 消费（避免调宽时顺带触发排序）。
  suppressColumnSortClick = true;
  (event.target as Element).setPointerCapture?.(event.pointerId);
  let startWidth: number;
  if (column === "name") {
    const cell = (event.target as Element).closest(".col-wrap");
    startWidth = cell ? Math.round(cell.getBoundingClientRect().width) : (sftpNameWidth.value ?? NAME_COLUMN_MIN);
  } else {
    startWidth = sftpColumnWidths[column];
  }
  sftpResizing = { column, startX: event.clientX, startWidth };
  document.body.classList.add("resizing-col");
  document.addEventListener("pointermove", onColResizeMove);
  document.addEventListener("pointerup", onColResizeEnd);
  // 拖拽被系统中断（触摸手势、组件重渲染夺走指针）时 pointerup 永不来：
  // 不收尾则 resizing 卡死、body class 与 document 监听永久残留。
  document.addEventListener("pointercancel", onColResizeEnd);
}
function onColResizeMove(event: PointerEvent) {
  if (!sftpResizing) return;
  const delta = event.clientX - sftpResizing.startX;
  const next = Math.round(sftpResizing.startWidth + delta);
  if (sftpResizing.column === "name") {
    sftpNameWidth.value = Math.max(NAME_COLUMN_MIN, Math.min(NAME_COLUMN_MAX, next));
  } else {
    sftpColumnWidths[sftpResizing.column] = Math.max(COLUMN_MIN_WIDTHS[sftpResizing.column], Math.min(COLUMN_WIDTH_MAX, next));
  }
}
function onColResizeEnd() {
  if (!sftpResizing) return;
  sftpResizing = null;
  document.body.classList.remove("resizing-col");
  document.removeEventListener("pointermove", onColResizeMove);
  document.removeEventListener("pointerup", onColResizeEnd);
  document.removeEventListener("pointercancel", onColResizeEnd);
  // click 若在 pointerup 后同步补发会被 toggleSort 消费；未补发时下个宏任务
  // 恢复标记，避免影响下一次正常点击排序。
  window.setTimeout(() => { suppressColumnSortClick = false; }, 0);
  persistState();
}

// —— 表头列拖拽排序 ——
// 名称列与可选列都可拖动；拖动中只更新落点指示，松手时才重排列顺序并持久化。
// 隐藏列仍保留在 columnOrder 中，重新勾选显示时回到原来的相对位置。
// 采用 pointer 事件而非 HTML5 drag/drop：避免与 SFTP 面板的文件拖入上传
// 处理器抢事件（拖表头时不再触发上传弹窗）。
const columnDragSource = ref<SftpListColumn | null>(null);
const columnDropTarget = ref<{ column: SftpListColumn; position: "before" | "after" } | null>(null);
/** 插入指示线相对 .file-header 左缘的偏移（px）；null=当前没有合法落点。 */
const columnDropIndicatorLeft = ref<number | null>(null);
let columnPointerDrag: { column: SftpListColumn; startX: number; startY: number; active: boolean } | null = null;

function columnDragClass(column: SftpListColumn) {
  return {
    dragging: columnDragSource.value === column,
    "drop-before": columnDropTarget.value?.column === column && columnDropTarget.value.position === "before",
    "drop-after": columnDropTarget.value?.column === column && columnDropTarget.value.position === "after",
  };
}
function endColumnPointerDrag() {
  columnPointerDrag = null;
  columnDragSource.value = null;
  columnDropTarget.value = null;
  columnDropIndicatorLeft.value = null;
  document.body.classList.remove("reordering-col");
  document.removeEventListener("pointermove", onColPointerMove);
  document.removeEventListener("pointerup", onColPointerUp);
  document.removeEventListener("pointercancel", onColPointerCancel);
}
function resolveColumnDropTarget(clientX: number, clientY: number): { column: SftpListColumn; position: "before" | "after"; left: number } | null {
  const source = columnPointerDrag?.column;
  if (!source) return null;
  const element = document.elementFromPoint(clientX, clientY)?.closest(".file-header .col-wrap") as HTMLElement | null;
  const target = element?.dataset.column as SftpListColumn | undefined;
  if (!element || !target || target === source) return null;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0) return null;
  const position = clientX < rect.left + rect.width / 2 ? "before" : "after";
  const headerRect = element.closest(".file-header")?.getBoundingClientRect();
  const left = headerRect ? (position === "before" ? rect.left : rect.right) - headerRect.left : 0;
  return { column: target, position, left };
}
function onColPointerMove(event: PointerEvent) {
  const drag = columnPointerDrag;
  if (!drag) return;
  if (!drag.active) {
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) return;
    drag.active = true;
    columnDragSource.value = drag.column;
    document.body.classList.add("reordering-col");
  }
  event.preventDefault();
  const target = resolveColumnDropTarget(event.clientX, event.clientY);
  columnDropTarget.value = target ? { column: target.column, position: target.position } : null;
  columnDropIndicatorLeft.value = target?.left ?? null;
}
function onColPointerUp(event: PointerEvent) {
  const drag = columnPointerDrag;
  if (!drag) return;
  if (!drag.active) {
    endColumnPointerDrag();
    return;
  }
  const target = resolveColumnDropTarget(event.clientX, event.clientY);
  endColumnPointerDrag();
  event.preventDefault();
  event.stopPropagation();
  // 拖拽结束后浏览器仍可能补发 click：吞掉这次排序点击（无 click 时下个宏任务恢复）。
  suppressColumnSortClick = true;
  window.setTimeout(() => { suppressColumnSortClick = false; }, 0);
  if (!target || target.column === drag.column) return;
  const next = reorderSftpColumn(columnOrder.value, drag.column, target.column, target.position);
  if (next.join("\u0000") === columnOrder.value.join("\u0000")) return;
  columnOrder.value = next;
  persistState();
}
function onColPointerCancel() {
  const drag = columnPointerDrag;
  if (!drag) return;
  if (drag.active) {
    suppressColumnSortClick = true;
    window.setTimeout(() => { suppressColumnSortClick = false; }, 0);
  }
  endColumnPointerDrag();
}
function onColPointerDown(column: SftpListColumn, event: PointerEvent) {
  if (event.button !== 0 || sftpResizing) return;
  if ((event.target as Element | null)?.closest(".col-resizer")) return;
  if (columnPointerDrag) endColumnPointerDrag();
  columnPointerDrag = { column, startX: event.clientX, startY: event.clientY, active: false };
  document.addEventListener("pointermove", onColPointerMove);
  document.addEventListener("pointerup", onColPointerUp);
  document.addEventListener("pointercancel", onColPointerCancel);
}

onBeforeUnmount(() => {
  // 拖拽中卸载：document 级监听不随组件作用域回收，必须显式摘除。
  onColResizeEnd();
  endColumnPointerDrag();
  fileRowsResizeObserver?.disconnect();
  fileRowsResizeObserver = undefined;
});

function toggleSort(column: SftpSortColumn) {
  if (suppressColumnSortClick) {
    suppressColumnSortClick = false;
    return;
  }
  sort.value = sort.value.column === column ? { column, direction: sort.value.direction === "asc" ? "desc" : "asc" } : { column, direction: "asc" };
  // 排序进全局布局偏好（issue #178）：与列宽/面板开合同一防抖写穿通道。
  persistState();
}

function sortIcon(column: SftpSortColumn) {
  if (sort.value.column !== column) return ArrowUpDown;
  return sort.value.direction === "asc" ? ArrowUp : ArrowDown;
}


  return {
    sortedEntries,
    visibleEntries,
    virtualFileWindow,
    windowedEntries,
    fileRowsEl,
    onFileRowsScroll,
    sftpSearchDraft,
    clearSftpSearch,
    orderedVisibleColumns,
    sftpGridStyle,
    sftpFiltersActive,
    toggleColumn,
    columnDropIndicatorLeft,
    columnDragClass,
    onColPointerDown,
    onColResizeStart,
    onColResizeMove,
    onColResizeEnd,
    toggleSort,
    sortIcon,
  };
}
