/*
 * 跨会话分屏的「先摆格、再填会话」：空窗格占位、按窗格定向挑选存活会话、
 * 已绑定窗格的会话替换。
 *
 * 从 useSplitPanes 抽出（单文件体积守卫）：这里只做「会话 → 窗格」的绑定决策，
 * 不碰 xterm 实例与帧队列——挂载/帧路由仍由 useSplitPanes + SplitTerminalPane
 * 负责，两者按 sessionId 变化对齐。
 */
import { ref, type Ref } from "vue";
import { randomUUID } from "../lib/uuid";
import { SPLIT_GROUP_MAX } from "../lib/splitGroup";
import type {
  SplitPaneInternal,
  SplitPaneRecord,
  SplitPaneSavedConnection,
  SplitPaneSessionSummary,
  UseSplitPanesDeps,
} from "./useSplitPanes";

export interface SplitPaneFillContext {
  deps: UseSplitPanesDeps;
  panes: Ref<SplitPaneRecord[]>;
  splitOpen: Ref<boolean>;
  internals: Map<string, SplitPaneInternal>;
  /** 断开态落账由 useSplitPanes 提供（它同时管标题栏与帧队列）。 */
  markPaneClosed: (paneId: string, message: string) => void;
}

export function useSplitPaneFill({ deps, panes, splitOpen, internals, markPaneClosed }: SplitPaneFillContext) {
  const pickOpen = ref(false);
  const pickLoading = ref(false);
  const pickRows = ref<SplitPaneSessionSummary[]>([]);
  /** 宿主保存的连接（点击即拨号并挂到目标窗格）：老宿主没有扩展点时为空。 */
  const pickConnections = ref<SplitPaneSavedConnection[]>([]);
  /** 会话选择器的目标窗格：null = 新建窗格；窗格 id = 把会话挂到该窗格（空窗格填充 / 已绑定窗格替换）。 */
  const pickTarget = ref<string | null>(null);

  /** 空窗格剩余配额（含主窗格，与分屏组上限一致）。 */
  function emptyPaneQuota(): number {
    return Math.max(0, SPLIT_GROUP_MAX - 1 - panes.value.length);
  }

  /** 把 internals 里的记录同步回 reactive 数组（同一个 id 只保留一条）。 */
  function syncRecord(record: SplitPaneRecord): void {
    const index = panes.value.findIndex((entry) => entry.id === record.id);
    if (index >= 0) panes.value[index] = { ...record };
  }

  /**
   * 先摆布局、后挑会话：新建 `count` 个空窗格占位（不连接任何会话），用户再
   * 逐个点窗格标题从存活会话里挑一个填进去。数量截断到剩余配额，创建后自动
   * 展开分屏栏；返回实际创建数量（0 = 已达上限）。
   */
  function addEmptyPanes(count: number): number {
    const quota = Math.min(Math.max(Math.floor(count) || 0, 0), emptyPaneQuota());
    if (quota <= 0) {
      deps.notify(deps.t("splitPaneMaxPanes", { max: SPLIT_GROUP_MAX - 1 }));
      return 0;
    }
    const workbenchId = deps.workbenchId() ?? "";
    const created: SplitPaneRecord[] = [];
    for (let index = 0; index < quota; index += 1) {
      const paneId = randomUUID();
      const record: SplitPaneRecord = {
        id: paneId,
        sessionId: "",
        connectionId: "",
        ownerWorkbenchId: workbenchId,
        title: deps.t("splitPanePaneTitle", { n: panes.value.length + created.length + 2 }),
        subtitle: deps.t("splitPaneEmptyHint"),
        mirrored: false,
        state: "empty",
        error: "",
      };
      internals.set(paneId, { record, runtime: { lastSequence: 0, pending: new Map(), replayInFlight: false } });
      created.push(record);
    }
    panes.value = [...panes.value, ...created];
    splitOpen.value = true;
    return created.length;
  }

  /** 工具条「挂载其他会话」：先补一格空窗格当落点，再开选择器（挑会话 = 新建窗格）。 */
  async function pickNewPane(): Promise<void> {
    if (emptyPaneQuota() > 0) addEmptyPanes(1);
    const last = panes.value[panes.value.length - 1];
    await openPicker(last?.id ?? null);
  }

  /** 镜像副屏：挂载任意存活会话（含其他连接/其他 tab）。 */
  async function openPicker(paneId?: string | null): Promise<void> {
    pickTarget.value = typeof paneId === "string" && paneId ? paneId : null;
    pickOpen.value = true;
    pickLoading.value = true;
    pickRows.value = [];
    pickConnections.value = [];
    const targetSessionId = pickTarget.value ? internals.get(pickTarget.value)?.record.sessionId ?? "" : "";
    // 两个来源并行加载：存活会话（镜像）与宿主保存的连接（直接拨号）。
    // 连接列表失败只降级隐藏该分区，不影响会话列表（老宿主没有扩展点）。
    const connectionLoad = deps.listConnections
      ? deps.listConnections().catch((): SplitPaneSavedConnection[] => [])
      : Promise.resolve<SplitPaneSavedConnection[]>([]);
    try {
      const [result, connections] = await Promise.all([
        deps.invoke<{ sessions?: SplitPaneSessionSummary[] }>("ssh/sessions/list", {}, { timeoutMs: 10_000 }),
        connectionLoad,
      ]);
      const ownWorkbenchId = deps.workbenchId();
      pickRows.value = (result?.sessions ?? []).filter(
        (session) =>
          session &&
          typeof session.sessionId === "string" &&
          session.connected !== false &&
          session.sessionId !== targetSessionId &&
          session.workbenchId !== ownWorkbenchId,
      );
      pickConnections.value = (connections ?? []).filter(
        (connection) =>
          connection &&
          typeof connection.id === "string" &&
          connection.id !== "" &&
          connection.readOnly !== true,
      );
    } catch (cause) {
      deps.showError(cause, "terminal");
    } finally {
      pickLoading.value = false;
    }
  }

  function closePicker(): void {
    pickOpen.value = false;
    pickTarget.value = null;
  }

  /**
   * 点击一个保存的连接：直接 `ssh/session/open` 拨号，把拿到的新会话挂进目标
   * 窗格（没有目标窗格就补一格）。与镜像不同，这个会话归本工作台所有，关闭
   * 副屏即关闭会话；旧会话按「替换」语义先释放（镜像会话只摘除）。
   */
  async function attachSavedConnection(connection: SplitPaneSavedConnection): Promise<void> {
    if (connection.readOnly) {
      deps.notify(deps.t("splitPaneConnectionReadOnly"));
      return;
    }
    const targetId = pickTarget.value && internals.has(pickTarget.value) ? pickTarget.value : "";
    let internal = targetId ? internals.get(targetId) : undefined;
    if (!internal) {
      addEmptyPanes(1);
      const last = panes.value[panes.value.length - 1];
      internal = last ? internals.get(last.id) : undefined;
      if (!internal) return;
    }
    const pane = internal;
    pickOpen.value = false;
    pickTarget.value = null;
    splitOpen.value = true;
    // 逐格替换：老会话若是镜像只摘视图，是本工作台的会话则一并关闭。
    if (!pane.record.mirrored && pane.record.sessionId && pane.record.state !== "closed") {
      void deps.invoke("ssh/session/close", { sessionId: pane.record.sessionId }).catch(() => undefined);
    }
    pane.runtime.pending.clear();
    pane.runtime.lastSequence = 0;
    pane.runtime.replayInFlight = false;
    pane.record.sessionId = "";
    pane.record.connectionId = connection.id;
    pane.record.ownerWorkbenchId = deps.workbenchId() ?? "";
    pane.record.title = connection.name || deps.t("splitPanePaneTitle", { n: panes.value.length + 1 });
    pane.record.subtitle = connection.connectionType || connection.providerId || "";
    pane.record.mirrored = false;
    pane.record.state = "connecting";
    pane.record.error = "";
    syncRecord(pane.record);
    const dimensions = deps.spawnDimensions();
    try {
      const info = await deps.invoke<{ sessionId: string }>(
        "ssh/session/open",
        {
          connectionId: connection.id,
          workbenchId: deps.workbenchId() ?? "",
          requestedSessionId: randomUUID(),
          cols: dimensions.cols,
          rows: dimensions.rows,
        },
        { timeoutMs: 120_000 },
      );
      if (!info?.sessionId) throw new Error("ssh/session/open returned no session");
      pane.record.sessionId = info.sessionId;
      // 会话在 open 返回前就开始出帧：绑定后回放一次补上这段输出。
      await deps.invoke("ssh/terminal/replay", { sessionId: info.sessionId, afterSequence: 0 }, { timeoutMs: 30_000 });
      if (pane.record.state === "connecting") {
        pane.record.state = "connected";
        syncRecord(pane.record);
      }
    } catch (cause) {
      markPaneClosed(pane.record.id, cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function attachPane(summary: SplitPaneSessionSummary): Promise<void> {
    const targetId = pickTarget.value;
    if (targetId && internals.has(targetId)) {
      await rebindPane(targetId, summary);
      return;
    }
    if (panes.value.length >= SPLIT_GROUP_MAX - 1) {
      deps.notify(deps.t("splitPaneMaxPanes", { max: SPLIT_GROUP_MAX - 1 }));
      return;
    }
    const paneId = randomUUID();
    const host = typeof summary.host === "string" && summary.host ? summary.host : "";
    const user = typeof summary.username === "string" && summary.username ? summary.username : "";
    const endpoint = user && host ? `${user}@${host}` : host || summary.sessionId.slice(0, 8);
    const record: SplitPaneRecord = {
      id: paneId,
      sessionId: summary.sessionId,
      connectionId: summary.connectionId ?? "",
      ownerWorkbenchId: summary.workbenchId ?? "",
      title: deps.t("splitPaneMirrorTitle"),
      subtitle: endpoint,
      mirrored: true,
      state: "connecting",
      error: "",
    };
    internals.set(paneId, { record, runtime: { lastSequence: 0, pending: new Map(), replayInFlight: false } });
    panes.value = [...panes.value, record];
    pickOpen.value = false;
    pickTarget.value = null;
    splitOpen.value = true;
    try {
      // 历史回放：帧经 ssh/terminal/out/{id} 广播回来，acceptFrame 按序去重落屏。
      await deps.invoke("ssh/terminal/replay", { sessionId: summary.sessionId, afterSequence: 0 }, { timeoutMs: 30_000 });
      const target = internals.get(paneId);
      if (target && target.record.state === "connecting") {
        target.record.state = "connected";
        const index = panes.value.findIndex((entry) => entry.id === paneId);
        if (index >= 0) panes.value[index] = { ...panes.value[index], state: "connected" };
      }
    } catch (cause) {
      // 会话可能在挂载间隙退出：保持窗格并给出错误文本，不自动移除。
      markPaneClosed(paneId, cause instanceof Error ? cause.message : String(cause));
    }
  }

  /**
   * 把会话绑定到既有窗格：空窗格直接填充，已绑定窗格按「替换」处理——旧会话
   * 属于本工作台的随替换关闭，镜像会话只摘除。终端实例由 SplitTerminalPane
   * 按 sessionId 变化重建，这里只重置运行时序号并重新回放。
   */
  async function rebindPane(paneId: string, summary: SplitPaneSessionSummary): Promise<void> {
    const internal = internals.get(paneId);
    if (!internal) return;
    const previous = internal.record;
    pickOpen.value = false;
    pickTarget.value = null;
    splitOpen.value = true;
    internal.runtime.pending.clear();
    internal.runtime.lastSequence = 0;
    internal.runtime.replayInFlight = false;
    if (!previous.mirrored && previous.sessionId && previous.state !== "closed") {
      void deps.invoke("ssh/session/close", { sessionId: previous.sessionId }).catch(() => undefined);
    }
    const host = typeof summary.host === "string" && summary.host ? summary.host : "";
    const user = typeof summary.username === "string" && summary.username ? summary.username : "";
    const endpoint = user && host ? `${user}@${host}` : host || summary.sessionId.slice(0, 8);
    internal.record.sessionId = summary.sessionId;
    internal.record.connectionId = summary.connectionId ?? "";
    internal.record.ownerWorkbenchId = summary.workbenchId ?? "";
    internal.record.title = deps.t("splitPaneMirrorTitle");
    internal.record.subtitle = endpoint;
    internal.record.mirrored = true;
    internal.record.state = "connecting";
    internal.record.error = "";
    syncRecord(internal.record);
    try {
      await deps.invoke("ssh/terminal/replay", { sessionId: summary.sessionId, afterSequence: 0 }, { timeoutMs: 30_000 });
      if (internal.record.state === "connecting") {
        internal.record.state = "connected";
        syncRecord(internal.record);
      }
    } catch (cause) {
      markPaneClosed(paneId, cause instanceof Error ? cause.message : String(cause));
    }
  }

  return {
    pickOpen,
    pickLoading,
    pickRows,
    pickConnections,
    pickTarget,
    addEmptyPanes,
    pickNewPane,
    openPicker,
    closePicker,
    attachPane,
    attachSavedConnection,
  };
}

export type UseSplitPaneFill = ReturnType<typeof useSplitPaneFill>;
