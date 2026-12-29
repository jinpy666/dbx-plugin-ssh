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
import { createPaneRuntime, type SplitFrameRouter } from "./useSplitFrameRouter";
import type {
  SplitPaneInternal,
  SplitPaneRecord,
  SplitPaneSessionSummary,
  UseSplitPanesDeps,
} from "./useSplitPanes";

export interface SplitPaneFillContext {
  deps: UseSplitPanesDeps;
  panes: Ref<SplitPaneRecord[]>;
  splitOpen: Ref<boolean>;
  internals: Map<string, SplitPaneInternal>;
  /** 帧路由：会话索引随窗格绑定 / 重绑 / 关闭同步更新。 */
  router: SplitFrameRouter;
  /** 断开态落账由 useSplitPanes 提供（它同时管标题栏与帧队列）。 */
  markPaneClosed: (paneId: string, message: string) => void;
}

export function useSplitPaneFill({ deps, panes, splitOpen, internals, router, markPaneClosed }: SplitPaneFillContext) {
  const pickOpen = ref(false);
  const pickLoading = ref(false);
  const pickRows = ref<SplitPaneSessionSummary[]>([]);
  /** 会话选择器的目标窗格：null = 新建窗格；窗格 id = 把会话挂到该窗格（空窗格填充 / 已绑定窗格替换）。 */
  const pickTarget = ref<string | null>(null);
  /** 选择器请求序号：并发打开时只有最新一次请求的回包允许落到 pickRows。 */
  let pickRequestSeq = 0;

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
      internals.set(paneId, { record, runtime: createPaneRuntime(paneId) });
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
    const targetSessionId = pickTarget.value ? internals.get(pickTarget.value)?.record.sessionId ?? "" : "";
    const requestSeq = (pickRequestSeq += 1);
    // 连接编排归宿主（#327 结论：插件不提供一键式连接分屏入口），选择器只列
    // 存活会话做镜像挂载；列表失败按原有错误链路提示。
    try {
      const result = await deps.invoke<{ sessions?: SplitPaneSessionSummary[] }>("ssh/sessions/list", {}, { timeoutMs: 10_000 });
      if (requestSeq !== pickRequestSeq) return;
      const ownWorkbenchId = deps.workbenchId();
      // 已绑在任何窗格上的会话不再是候选：同一会话挂进两个窗格时帧路由只喂第一个，
      // 第二个永远白屏（含目标窗格自己已绑的，原有排除语义一并保留）。
      const boundSessions = new Set(panes.value.map((entry) => entry.sessionId).filter(Boolean));
      pickRows.value = (result?.sessions ?? []).filter(
        (session) =>
          session &&
          typeof session.sessionId === "string" &&
          session.connected !== false &&
          session.sessionId !== targetSessionId &&
          !boundSessions.has(session.sessionId) &&
          session.workbenchId !== ownWorkbenchId,
      );
    } catch (cause) {
      if (requestSeq === pickRequestSeq) deps.showError(cause, "terminal");
    } finally {
      if (requestSeq === pickRequestSeq) pickLoading.value = false;
    }
  }

  function closePicker(): void {
    pickRequestSeq += 1;
    pickOpen.value = false;
    pickLoading.value = false;
    pickTarget.value = null;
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
    const internal: SplitPaneInternal = { record, runtime: createPaneRuntime(paneId) };
    internals.set(paneId, internal);
    router.bindSession(summary.sessionId, internal);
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
    internal.runtime.pendingBytes = 0;
    internal.runtime.lastSequence = 0;
    internal.runtime.replayInFlight = false;
    if (!previous.mirrored && previous.sessionId && previous.state !== "closed") {
      void deps.invoke("ssh/session/close", { sessionId: previous.sessionId }).catch(() => undefined);
    }
    const host = typeof summary.host === "string" && summary.host ? summary.host : "";
    const user = typeof summary.username === "string" && summary.username ? summary.username : "";
    const endpoint = user && host ? `${user}@${host}` : host || summary.sessionId.slice(0, 8);
    internal.record.sessionId = summary.sessionId;
    router.bindSession(summary.sessionId, internal);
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
    pickTarget,
    addEmptyPanes,
    pickNewPane,
    openPicker,
    closePicker,
    attachPane,
  };
}

export type UseSplitPaneFill = ReturnType<typeof useSplitPaneFill>;
