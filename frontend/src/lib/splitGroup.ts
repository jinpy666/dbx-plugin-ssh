/** #327 多连接分屏组上限：含主窗格共 20 个连接（issue 用户明确诉求）。
 * 独立小模块：监控面板（选择侧校验）与工作台（useSplitPanes 配额）共用，
 * 监控面板 bundle 不必为一个常量引入终端相关依赖。 */
export const SPLIT_GROUP_MAX = 20;

// —— 性能：分屏组 scrollback 预算（#327 遗留实测）——
// 实测（19 副屏、各灌满 scrollback）：默认 25000 行/窗格 → 渲染进程 +~510MB RSS。
// 副屏是「并排看多台」的概览窗格，不是主终端；组内窗格数 > SPLIT_PANE_MAX 时把
// 总行数预算（SPLIT_GROUP_SCROLLBACK_BUDGET）按窗格数均摊，单格不低于
// SPLIT_GROUP_SCROLLBACK_MIN、不超过用户设置。≤SPLIT_PANE_MAX 的小分屏不受影响。
export const SPLIT_GROUP_SCROLLBACK_BUDGET = 60_000;
export const SPLIT_GROUP_SCROLLBACK_MIN = 1_000;
const SPLIT_PANE_SMALL_MAX = 3;

export function splitPaneScrollback(userScrollback: number, paneCount: number): number {
  if (!Number.isFinite(userScrollback) || userScrollback <= 0) return SPLIT_GROUP_SCROLLBACK_MIN;
  if (paneCount <= SPLIT_PANE_SMALL_MAX) return userScrollback;
  const share = Math.max(SPLIT_GROUP_SCROLLBACK_MIN, Math.floor(SPLIT_GROUP_SCROLLBACK_BUDGET / paneCount / 100) * 100);
  return Math.min(userScrollback, share);
}

// —— 布局记忆（网格列数 + 窗格顺序）——
// 只记「怎么排」，从不记「开谁 / 发什么」：目标连接永远来自监控面板本次的显式选择，
// restored 的 tab 不重开整组、不重放命令（见 App.vue splitGroupOpened 守卫）。
export const SPLIT_GROUP_COLUMN_CHOICES: readonly number[] = [0, 1, 2, 3, 4];
export const SPLIT_GROUP_ORDER_MEMORY = 60;

export interface SplitGroupLayout {
  /** 0 = 自动（按宽度 auto-fill），1..4 = 固定列数。 */
  columns: number;
  /** 连接 id 的排位记忆（靠前者靠前），跨组复用；最多 SPLIT_GROUP_ORDER_MEMORY 条。 */
  order: string[];
}

export const SPLIT_GROUP_LAYOUT_DEFAULT: SplitGroupLayout = { columns: 0, order: [] };

export function sanitizeSplitGroupLayout(raw: unknown): SplitGroupLayout {
  if (!raw || typeof raw !== "object") return { ...SPLIT_GROUP_LAYOUT_DEFAULT, order: [] };
  const record = raw as Record<string, unknown>;
  const columns = typeof record.columns === "number" && SPLIT_GROUP_COLUMN_CHOICES.includes(record.columns) ? record.columns : 0;
  const order: string[] = [];
  if (Array.isArray(record.order)) {
    for (const item of record.order) {
      if (typeof item === "string" && item && !order.includes(item)) order.push(item);
      if (order.length >= SPLIT_GROUP_ORDER_MEMORY) break;
    }
  }
  return { columns, order };
}

/** 按记忆排位稳定排序：已记忆的按记忆序在前，未记忆的保持原相对顺序在后。 */
export function orderByLayout<T>(items: readonly T[], order: readonly string[], keyOf: (item: T) => string): T[] {
  const rank = new Map(order.map((id, index) => [id, index]));
  const known = items.filter((item) => rank.has(keyOf(item)));
  const unknown = items.filter((item) => !rank.has(keyOf(item)));
  known.sort((a, b) => (rank.get(keyOf(a)) ?? 0) - (rank.get(keyOf(b)) ?? 0));
  return [...known, ...unknown];
}

/** 把当前窗格顺序并入排位记忆：当前顺序在前，其余旧记忆保序在后，截断到上限。 */
export function mergeLayoutOrder(current: readonly string[], previous: readonly string[]): string[] {
  const merged: string[] = [];
  for (const id of [...current, ...previous]) {
    if (id && !merged.includes(id)) merged.push(id);
    if (merged.length >= SPLIT_GROUP_ORDER_MEMORY) break;
  }
  return merged;
}

/** 相邻交换（delta=-1 前移 / +1 后移）；越界返回原数组副本。 */
export function movedBy<T>(list: readonly T[], index: number, delta: -1 | 1): T[] {
  const next = [...list];
  const target = index + delta;
  if (index < 0 || index >= next.length || target < 0 || target >= next.length) return next;
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

/** 网格列模板：0 = 自动（≥240px/列 auto-fill），n = 固定 n 列（minmax(0,1fr) 允许收窄）。 */
export function splitGridTemplate(columns: number): string {
  return columns > 0 ? `repeat(${columns}, minmax(0, 1fr))` : "repeat(auto-fill, minmax(240px, 1fr))";
}

// —— 批量命令的分屏窗格目标（App 批量条 → ssh/terminal/batchInput）——
/** 批量条里的目标行里，属于本分屏组窗格的会话 id（排除主会话/其他工作台会话）。 */
export function splitPaneTargetIds(targetSessionIds: readonly string[], paneSessionIds: readonly string[]): string[] {
  const panes = new Set(paneSessionIds);
  return targetSessionIds.filter((id) => panes.has(id));
}

/** 「选择/排除分屏窗格」：include=把窗格目标并入已选；exclude=从已选里剔除；
 * 只做集合运算，不触碰发送路径。安全边界：批量发送是 PTY 键盘语义（与手工键入
 * 一致，只读连接按设计允许键入；sidecar startup_commands 对登录命令另做只读
 * 过滤），真正的命令执行面 `ssh/multi-exec`（只读拒绝/危险命令确认/sudo 拒绝）
 * 不经此路径；前端危险命令确认（confirmRiskyPaste）作用于整条命令、与目标无关，
 * 不受本函数影响。 */
export function applyPaneSelection(selected: readonly string[], paneTargetIds: readonly string[], mode: "include" | "exclude" | "only"): string[] {
  const panes = new Set(paneTargetIds);
  if (mode === "only") return [...paneTargetIds];
  if (mode === "exclude") return selected.filter((id) => !panes.has(id));
  const next = [...selected];
  for (const id of paneTargetIds) if (!next.includes(id)) next.push(id);
  return next;
}
