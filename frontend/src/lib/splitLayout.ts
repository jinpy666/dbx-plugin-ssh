/**
 * 分屏布局选择器的「矩形 → 布局计划」换算。抽成纯函数，App.vue 只负责把计划
 * 落到 splitPane 上，单测不需要挂载巨型组件。
 *
 * 计数口径：矩形格子数 = 含主窗格在内的窗格总数（主窗格占掉左上角一格），
 * 真正新增的空窗格是「总数 - 1」。
 *
 * 方向口径与视觉一致（用户反馈过反了）：
 * - 矩形更宽或正方（cols >= rows）→ 窗格左右并排，走右侧列 `column`；
 * - 矩形更高（rows > cols）→ 窗格上下堆叠，走底部横排 `row`。
 * 注意宿主语义：`column` ＝ 并排（右侧列），`row` ＝ 堆叠（底部横排）。
 */
export type SplitLayoutDirection = "column" | "row";

export interface SplitLayoutPlan {
  direction: SplitLayoutDirection;
  /** 真正要新增的空窗格数（可能被剩余配额截断）。 */
  count: number;
  /** 并排布局的列数（1 = 单列/底部横排，不调用 setGroupColumns）。 */
  columns: number;
  /** 选择器里显示的窗格总数（含主窗格）。 */
  total: number;
}

export function planSplitLayout(rows: number, cols: number, maxTotal: number): SplitLayoutPlan {
  const total = Math.max(1, Math.min(rows * cols, Math.max(maxTotal, 1)));
  const count = Math.max(total - 1, 0);
  const sideBySide = cols >= rows;
  return {
    direction: sideBySide ? "column" : "row",
    count,
    columns: sideBySide ? Math.min(cols, 4) : 1,
    total,
  };
}

/** 全窗格铺满的工作台网格（主窗格占左上角一格的「田」字形布局）。 */
export interface SplitTileGeometry {
  /** 网格列数（1..5，选择器矩阵最宽 5 列）。 */
  columns: number;
  /** 网格行数：至少 1 行，且要装下「主窗格 + 所有副窗格」。 */
  rows: number;
  /** 主窗格（.terminal-host）要留出的右侧留白百分比。 */
  mainRightPercent: number;
  /** 主窗格要留出的底部留白百分比。 */
  mainBottomPercent: number;
}

/**
 * 「田」字形平铺几何：选择器选了 rows × cols 的矩形后，网格列数取矩形宽度，
 * 行数按「主窗格 + 副窗格」实际个数重算（副窗格比矩形少时不会空出行，比矩形
 * 多时自动加行），主窗格靠 right/bottom 留白占住左上角一格。
 */
export function tileGeometry(cols: number, paneCount: number): SplitTileGeometry {
  const columns = Math.max(1, Math.min(cols, 5));
  const rows = Math.max(1, Math.ceil((Math.max(paneCount, 0) + 1) / columns));
  return {
    columns,
    rows,
    mainRightPercent: ((columns - 1) / columns) * 100,
    mainBottomPercent: ((rows - 1) / rows) * 100,
  };
}
