// 监控面板的多选/对比/批量动作编排（DESIGN_MONITOR_PANEL §12）。
//
// 从 MonitorPanel.vue 抽出的原因：面板只保留渲染与接线，选择顺序、对比行
// 派生、批量启停/开终端的确认与结果提示都在这里，便于无组件单测。
import { computed, ref, watch, type Ref } from "vue";
import { buildCompareRow, type MonitorCompareMetric, type MonitorCompareRow } from "../lib/monitorCompare";
import { monitorHealth, type MonitorHealth, type MonitorThresholds } from "../lib/monitorHealth";
import { monitorIdentityDetail, type MonitorConnectionRow, type MonitorSnapshot } from "../lib/monitorProtocol";
import type { MonitorCardEntry, MonitorGroupView } from "./useMonitorGrouping";
import { SPLIT_GROUP_MAX } from "../lib/splitGroup";
import { useMonitorSelection } from "./useMonitorSelection";

export function useMonitorBulkActions(options: {
  connections: Ref<MonitorConnectionRow[]>;
  snapshots: Ref<Record<string, MonitorSnapshot>>;
  tasks: Ref<Array<{ connectionId: string; state?: string }>>;
  privacy: Ref<boolean>;
  thresholds: Ref<MonitorThresholds>;
  visibleGroups: () => MonitorGroupView[];
  cardEntries: (group: MonitorGroupView) => MonitorCardEntry[];
  stateOf: (row: MonitorConnectionRow) => string;
  toggleWatch: (connectionId: string, on: boolean) => Promise<void>;
  openTerminal: (row: MonitorConnectionRow) => void;
  /** #327 分屏打开（缺省时入口不生效）。 */
  openSplitGroup?: (main: MonitorConnectionRow, rest: MonitorConnectionRow[]) => void;
  t: (key: string, values?: Record<string, string | number>) => string;
  /** 单主机健康等级（面板注入，保持 issues 过滤与卡片同一口径）。 */
  healthFor: (connectionId: string) => MonitorHealth;
  /** > 此数量打开终端前确认。 */
  terminalConfirmThreshold?: number;
}) {
  const selection = useMonitorSelection();
  const compareOpen = ref(false);
  const compareMetric = ref<MonitorCompareMetric>("cpu");
  const bulkNotice = ref("");
  const bulkBusy = ref(false);
  const bulkTerminalConfirm = ref<MonitorConnectionRow[] | null>(null);
  let noticeTimer: number | null = null;

  const visibleEntries = computed(() => options.visibleGroups().flatMap((group) => options.cardEntries(group)));

  watch(
    visibleEntries,
    (entries) => {
      const ids = entries.map((entry) => entry.row.id);
      selection.setVisibleOrder(ids);
      selection.prune(new Set(ids));
    },
    { immediate: true },
  );

  /** 选中主机；无选择时对比视图退化为「当前可见主机」。 */
  const selectedRows = computed(() => {
    const byId = new Map(options.connections.value.map((row) => [row.id, row]));
    const ids = selection.count.value > 0
      ? selection.selectedIds.value
      : visibleEntries.value.map((entry) => entry.row.id);
    return ids.map((id) => byId.get(id)).filter((row): row is MonitorConnectionRow => !!row);
  });

  function compareRowFor(row: MonitorConnectionRow, fallbackIndex: number): MonitorCompareRow {
    const index = visibleEntries.value.findIndex((entry) => entry.row.id === row.id);
    return buildCompareRow({
      id: row.id,
      name: row.name,
      index: index >= 0 ? index + 1 : fallbackIndex,
      state: options.stateOf(row),
      privacy: options.privacy.value,
      snapshot: options.snapshots.value[row.id],
      thresholds: options.thresholds.value,
      // issue #358：对比表里同名主机靠副标题区分（隐私判定在 buildCompareRow 内）。
      detail: monitorIdentityDetail(row),
    });
  }

  const compareRows = computed<MonitorCompareRow[]>(() =>
    selectedRows.value.map((row, index) => compareRowFor(row, index + 1)),
  );

  const compareEntries = computed(() => {
    const entries: Record<string, MonitorSnapshot["history"]> = {};
    for (const row of selectedRows.value) entries[row.id] = options.snapshots.value[row.id]?.history ?? [];
    return entries;
  });

  function selectAllVisible(): void {
    selection.selectAll(visibleEntries.value.map((entry) => entry.row.id));
  }

  const groupIds = (group: MonitorGroupView): string[] =>
    options.cardEntries(group).map((entry) => entry.row.id);
  const groupAllSelected = (group: MonitorGroupView): boolean => {
    const ids = groupIds(group);
    return ids.length > 0 && ids.every((id) => selection.isSelected(id));
  };
  const groupSomeSelected = (group: MonitorGroupView): boolean =>
    groupIds(group).some((id) => selection.isSelected(id));

  function openCompare(): void {
    if (!selectedRows.value.length) return;
    compareOpen.value = true;
  }

  function closeCompare(): void {
    compareOpen.value = false;
  }

  function openTerminalFromCompare(row: MonitorCompareRow): void {
    const connection = options.connections.value.find((candidate) => candidate.id === row.id);
    if (connection) options.openTerminal(connection);
  }

  function locateCard(id: string): void {
    compareOpen.value = false;
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id;
    document.querySelector(`[data-connection-id="${escaped}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function showBulkNotice(message: string): void {
    bulkNotice.value = message;
    if (noticeTimer !== null) window.clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => {
      bulkNotice.value = "";
      noticeTimer = null;
    }, 5000);
  }

  async function bulkWatch(on: boolean): Promise<void> {
    if (bulkBusy.value) return;
    const rows = selectedRows.value;
    if (!rows.length) return;
    bulkBusy.value = true;
    try {
      let applied = 0;
      let failed = 0;
      for (const row of rows) {
        try {
          await options.toggleWatch(row.id, on);
          applied += 1;
        } catch {
          // 单台失败不阻断其余主机；提示里分别给出成功/失败数。
          failed += 1;
        }
      }
      const base = options.t(on ? "monitor.bulkWatchResultOn" : "monitor.bulkWatchResultOff", { count: applied });
      showBulkNotice(failed ? `${base} · ${options.t("monitor.bulkWatchFailed", { failed })}` : base);
    } finally {
      bulkBusy.value = false;
    }
  }

  function requestBulkTerminals(): void {
    const rows = selectedRows.value.filter((row) => row.connected === true || row.isConnected === true);
    // 未连接的所选项不会开终端：明确告知跳过了几个（此前全未连接时点击毫无反应）。
    const skipped = selectedRows.value.length - rows.length;
    if (skipped > 0) showBulkNotice(options.t("monitor.bulkTerminalsSkipped", { count: skipped }));
    if (!rows.length) return;
    const threshold = options.terminalConfirmThreshold ?? 6;
    if (rows.length > threshold) {
      bulkTerminalConfirm.value = rows;
      return;
    }
    for (const row of rows) options.openTerminal(row);
  }

  /** #327：把所选连接并入同一个工作台窗格组（≤ SPLIT_GROUP_MAX，含主窗格）。
   * 超限不静默截断——明确提示需取消的个数；已连接的排前（主窗格优先取已连接，
   * 免得主连接还要等宿主现拉）。 */
  function requestSplitGroup(): void {
    const rows = selectedRows.value;
    if (!rows.length || !options.openSplitGroup) return;
    if (rows.length > SPLIT_GROUP_MAX) {
      showBulkNotice(options.t("monitor.bulkSplitLimit", { max: SPLIT_GROUP_MAX, count: rows.length, over: rows.length - SPLIT_GROUP_MAX }));
      return;
    }
    const isUp = (row: MonitorConnectionRow) => row.connected === true || row.isConnected === true;
    const ordered = [...rows.filter(isUp), ...rows.filter((row) => !isUp(row))];
    const [main, ...rest] = ordered;
    if (rows.length > 1) showBulkNotice(options.t("monitor.bulkSplitOpening", { count: rows.length }));
    options.openSplitGroup(main, rest);
  }

  function confirmBulkTerminals(): void {
    const rows = bulkTerminalConfirm.value ?? [];
    bulkTerminalConfirm.value = null;
    for (const row of rows) options.openTerminal(row);
  }

  function dispose(): void {
    if (noticeTimer !== null) window.clearTimeout(noticeTimer);
    noticeTimer = null;
  }

  return {
    ...selection,
    visibleEntries,
    selectedRows,
    compareOpen,
    compareMetric,
    compareRows,
    compareEntries,
    bulkNotice,
    bulkBusy,
    bulkTerminalConfirm,
    selectAllVisible,
    groupIds,
    groupAllSelected,
    groupSomeSelected,
    openCompare,
    closeCompare,
    openTerminalFromCompare,
    locateCard,
    bulkWatch,
    requestBulkTerminals,
    requestSplitGroup,
    confirmBulkTerminals,
    dispose,
  };
}
