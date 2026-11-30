// 监控面板多选（DESIGN_MONITOR_PANEL §12.1）。
//
// 选择是面板会话态，不落 pluginStore；顺序 = 点击顺序（对比曲线配色按此取色）。
// shift 区间以「上次非 shift 点击」为锚点，按当前可见序展开；可见集变化时
// 由面板调用 prune 剔除失效 id，避免幽灵选择。
import { computed, ref } from "vue";

export function useMonitorSelection() {
  const selectedIds = ref<string[]>([]);
  const visibleOrder = ref<string[]>([]);
  let anchor: string | null = null;

  const count = computed(() => selectedIds.value.length);

  function isSelected(id: string): boolean {
    return selectedIds.value.includes(id);
  }

  function setVisibleOrder(ids: readonly string[]): void {
    visibleOrder.value = [...ids];
  }

  function pushUnique(ids: readonly string[]): void {
    const next = [...selectedIds.value];
    for (const id of ids) {
      if (!next.includes(id)) next.push(id);
    }
    selectedIds.value = next;
  }

  function toggle(id: string, event?: { shiftKey?: boolean }): void {
    if (event?.shiftKey && anchor && anchor !== id) {
      const from = visibleOrder.value.indexOf(anchor);
      const to = visibleOrder.value.indexOf(id);
      if (from !== -1 && to !== -1) {
        const start = Math.min(from, to);
        const end = Math.max(from, to);
        pushUnique(visibleOrder.value.slice(start, end + 1));
        return;
      }
    }
    if (isSelected(id)) {
      selectedIds.value = selectedIds.value.filter((candidate) => candidate !== id);
    } else {
      selectedIds.value = [...selectedIds.value, id];
    }
    anchor = id;
  }

  function selectAll(ids: readonly string[]): void {
    pushUnique(ids);
    anchor = null;
  }

  /** 组头三态：全选该组则整体移除，否则补齐。 */
  function toggleAll(ids: readonly string[]): void {
    if (ids.length > 0 && ids.every((id) => isSelected(id))) {
      const removing = new Set(ids);
      selectedIds.value = selectedIds.value.filter((id) => !removing.has(id));
    } else {
      pushUnique(ids);
    }
    anchor = null;
  }

  function clear(): void {
    selectedIds.value = [];
    anchor = null;
  }

  function prune(valid: ReadonlySet<string>): void {
    selectedIds.value = selectedIds.value.filter((id) => valid.has(id));
    if (anchor && !valid.has(anchor)) anchor = null;
  }

  return {
    selectedIds,
    count,
    isSelected,
    setVisibleOrder,
    toggle,
    selectAll,
    toggleAll,
    clear,
    prune,
  };
}
