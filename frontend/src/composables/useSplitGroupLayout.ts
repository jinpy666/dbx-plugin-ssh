// #327 遗留：分屏组布局记忆（网格列数 + 窗格顺序）。
//
// 安全边界（刻意收窄）：只持久化「怎么排」——列数偏好与连接 id 的排位；
// 绝不持久化「开谁」「发什么」「选了谁」。分屏组的目标连接永远来自监控面板本次
// 显式选择（context.plugin.splitConnections），restored 的 tab 由 App.vue 的
// splitGroupOpened/restored 守卫保证不重开整组、不重放命令；本模块不参与那条链路。
import { computed, ref, type Ref } from "vue";
import { pluginStore } from "../lib/pluginStore";
import {
  mergeLayoutOrder,
  movedBy,
  orderByLayout,
  sanitizeSplitGroupLayout,
  SPLIT_GROUP_COLUMN_CHOICES,
  type SplitGroupLayout,
} from "../lib/splitGroup";

export const SPLIT_GROUP_LAYOUT_KEY = "ssh-split-group-layout";

function readLayout(): SplitGroupLayout {
  try {
    const raw = pluginStore.getItem(SPLIT_GROUP_LAYOUT_KEY);
    return sanitizeSplitGroupLayout(raw ? JSON.parse(raw) : null);
  } catch {
    return sanitizeSplitGroupLayout(null);
  }
}

function writeLayout(layout: SplitGroupLayout): void {
  try {
    pluginStore.setItem(SPLIT_GROUP_LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // 存储不可用只失去记忆，不影响功能。
  }
}

export function useSplitGroupLayout(panes: Ref<Array<{ id: string; connectionId: string }>>) {
  const layout = ref<SplitGroupLayout>(readLayout());
  /** 0 = 自动；1..4 = 固定列数。 */
  const columns = computed(() => layout.value.columns);

  function setColumns(next: number): void {
    if (!SPLIT_GROUP_COLUMN_CHOICES.includes(next)) return;
    layout.value = { ...layout.value, columns: next };
    writeLayout(layout.value);
  }

  /** 新开分屏组时按记忆排位重排目标（稳定排序：未记忆的保持原相对顺序在后）。 */
  function orderTargets<T extends { id: string }>(targets: T[]): T[] {
    layout.value = readLayout();
    return orderByLayout(targets, layout.value.order, (target) => target.id);
  }

  /** 窗格前移/后移一格并记忆新顺序（会话/xterm 以 pane.id 为 key，不重建）。 */
  function movePane(paneId: string, delta: -1 | 1): void {
    const index = panes.value.findIndex((pane) => pane.id === paneId);
    if (index < 0) return;
    const next = movedBy(panes.value, index, delta);
    if (next.every((pane, i) => pane === panes.value[i])) return;
    panes.value = next as typeof panes.value;
    layout.value = {
      ...layout.value,
      order: mergeLayoutOrder(next.map((pane) => pane.connectionId), layout.value.order),
    };
    writeLayout(layout.value);
  }

  /** 拖拽窗格标题互换位置（同样以 pane.id 为 key，不重建终端）。 */
  function swapPanes(sourceId: string, targetId: string): void {
    if (sourceId === targetId) return;
    const from = panes.value.findIndex((pane) => pane.id === sourceId);
    const to = panes.value.findIndex((pane) => pane.id === targetId);
    if (from < 0 || to < 0) return;
    const next = [...panes.value];
    [next[from], next[to]] = [next[to], next[from]];
    panes.value = next as typeof panes.value;
    layout.value = {
      ...layout.value,
      order: mergeLayoutOrder(next.map((pane) => pane.connectionId), layout.value.order),
    };
    writeLayout(layout.value);
  }

  return { columns, setColumns, orderTargets, movePane, swapPanes };
}
