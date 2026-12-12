// issue #360：SFTP 面板框选（marquee / rubber-band）与批量选择的纯计算层。
// 只做几何与集合运算，不碰 DOM——事件接线在 composables/useSftpMarquee；
// 行区间模型与虚拟滚动窗口无关（spacer 抵消后行 i 的内容区间恒为
// [headerHeight + i*rowHeight, headerHeight + (i+1)*rowHeight)）。

export interface MarqueeGeometry {
  /** 列表表头（.file-header，sticky）的高度：行带从它之下开始。 */
  headerHeight: number;
  /** 单行总高（px），与虚拟窗口的 rowHeight 同源。 */
  rowHeight: number;
  /** 可见条目总数（过滤后的全量，非渲染窗口）。 */
  total: number;
}

export interface MarqueeRowRange {
  start: number;
  end: number;
}

/**
 * 内容坐标带 [contentTop, contentBottom]（相对滚动内容顶部，已含 scrollTop）
 * 与哪些行相交。区间端点不做交换（调用方传入有序带）；带完全落在表头内、
 * 最后一行之下或列表为空时返回 null（本次无命中）。
 */
export function marqueeRowRange(geometry: MarqueeGeometry, contentTop: number, contentBottom: number): MarqueeRowRange | null {
  const { headerHeight, rowHeight, total } = geometry;
  if (total <= 0 || rowHeight <= 0) return null;
  if (contentBottom <= headerHeight) return null;
  const listBottom = headerHeight + total * rowHeight;
  if (contentTop >= listBottom) return null;
  const start = Math.max(0, Math.floor((contentTop - headerHeight) / rowHeight));
  const end = Math.min(total - 1, Math.ceil((contentBottom - headerHeight) / rowHeight) - 1);
  if (end < start) return null;
  return { start, end };
}

/**
 * 框选命中行并入选择集。replace 模式返回命中行本身（文件管理器惯例：普通拖动
 * 替换现有选择）；additive 模式在基线上做并集（Ctrl/Shift 拖动追加），基线序
 * 在前、命中序在后，重复 URI 去重。基线取按下时刻的选择快照，拖动中往复
 * 移动选框不会累积漂移。
 */
export function mergeMarqueeSelection(baseline: readonly string[], hitUris: readonly string[], additive: boolean): string[] {
  if (!additive) return [...hitUris];
  const merged = [...baseline];
  const seen = new Set(merged);
  for (const uri of hitUris) {
    if (!seen.has(uri)) {
      seen.add(uri);
      merged.push(uri);
    }
  }
  return merged;
}

/**
 * 反选：返回可见列表中不在当前选择集里的条目（保持可见序）。当前选择里的
 * 失效 URI（已被删/被过滤出可见列表）随之丢弃——反选结果只含可见行。
 */
export function invertSelectionUris(current: readonly string[], visibleUris: readonly string[]): string[] {
  const selected = new Set(current);
  return visibleUris.filter((uri) => !selected.has(uri));
}
