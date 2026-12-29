/*
 * 跨会话分屏的「先摆格、再填会话」：空窗格占位、按窗格挑选存活会话复制为新会话、
 * 已绑定窗格的会话替换。
 *
 * 从 useSplitPanes 抽出（单文件体积守卫）：这里只做「会话 → 窗格」的绑定决策，
 * 不碰 xterm 实例与帧队列——挂载/帧路由仍由 useSplitPanes + SplitTerminalPane
 * 负责，两者按 sessionId 变化对齐。
 *
 * 选中某个存活会话 / 点「复制会话」时，在当前侧车共享的已认证 transport 上
 * 另开一个独立 PTY（ssh/session/open + reuseAuthenticatedTransport），新会话
 * 归属本工作台（mirrored=false）：独立回放缓冲、独立输入输出、关闭窗格只关
 * 自己；不再以镜像方式挂载原 sessionId（镜像会跟原窗口共用同一个 shell）。
 */
import { computed, ref, type Ref } from "vue";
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

  /** 当前主会话是否可复用已认证 transport 复制出新会话（SSH 且主连接在线）。 */
  const canCloneSession = computed(
    () => deps.isSshMode() && deps.connected() && Boolean(deps.connectionId()) && Boolean(deps.workbenchId()),
  );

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

  /** 会话选择器：列出所有存活会话（含当前工作台自己的主会话，便于同连接多开）。 */
  async function openPicker(paneId?: string | null): Promise<void> {
    pickTarget.value = typeof paneId === "string" && paneId ? paneId : null;
    pickOpen.value = true;
    pickLoading.value = true;
    pickRows.value = [];
    const requestSeq = (pickRequestSeq += 1);
    // 存活会话列表是复制来源：选中后经 ssh/session/open 在其已认证 transport 上
    // 另开独立 PTY；列表失败按原有错误链路提示。
    try {
      const result = await deps.invoke<{ sessions?: SplitPaneSessionSummary[] }>("ssh/sessions/list", {}, { timeoutMs: 10_000 });
      if (requestSeq !== pickRequestSeq) return;
      pickRows.value = (result?.sessions ?? []).filter(
        (session) =>
          session &&
          typeof session.sessionId === "string" &&
          session.connected !== false &&
          typeof session.connectionId === "string" &&
          Boolean(session.connectionId),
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

  /**
   * 在指定窗格（空窗格填充 / 已绑定窗格替换）或新窗格里复制出一个独立会话：
   * ssh/session/open 复用来源会话的已认证 transport，不重复登录/MFA；新会话
   * 归属本工作台（mirrored=false），回放缓冲与输入输出都独立。
   */
  async function openPaneSession(options: {
    targetPaneId?: string | null;
    connectionId: string;
    originSessionId?: string;
    host?: string;
    username?: string;
  }): Promise<void> {
    const workbenchId = deps.workbenchId();
    if (!workbenchId) return;
    const existing = options.targetPaneId ? internals.get(options.targetPaneId) : undefined;
    if (!existing && panes.value.length >= SPLIT_GROUP_MAX - 1) {
      deps.notify(deps.t("splitPaneMaxPanes", { max: SPLIT_GROUP_MAX - 1 }));
      return;
    }
    const requestedSessionId = randomUUID();
    const sourceSessionId = options.originSessionId || deps.mainSessionId();
    const host = typeof options.host === "string" && options.host ? options.host : "";
    const user = typeof options.username === "string" && options.username ? options.username : "";
    const endpoint = user && host ? `${user}@${host}` : host || "";
    let internal: SplitPaneInternal;
    let created: SplitPaneRecord | null = null;
    let oldSessionId = "";
    if (existing) {
      const previous = existing.record;
      // 复用既有窗格：旧会话属于本工作台的等新会话开成功后再关（若选中的复制来源
      // 正好就是旧会话本身，先关会把复用源 transport 关掉导致新开失败）。
      if (!previous.mirrored && previous.sessionId && previous.state !== "closed") {
        oldSessionId = previous.sessionId;
      }
      internal = existing;
      const runtime = internal.runtime;
      runtime.pending.clear();
      runtime.pendingBytes = 0;
      runtime.lastSequence = 0;
      runtime.replayInFlight = false;
      const index = panes.value.findIndex((entry) => entry.id === previous.id);
      internal.record.sessionId = requestedSessionId;
      internal.record.connectionId = options.connectionId;
      internal.record.ownerWorkbenchId = workbenchId;
      internal.record.title = deps.t("splitPanePaneTitle", { n: (index >= 0 ? index : panes.value.length) + 2 });
      internal.record.subtitle = endpoint;
      internal.record.mirrored = false;
      internal.record.state = "connecting";
      internal.record.error = "";
      router.bindSession(requestedSessionId, internal);
      syncRecord(internal.record);
    } else {
      const paneId = randomUUID();
      const record: SplitPaneRecord = {
        id: paneId,
        sessionId: requestedSessionId,
        connectionId: options.connectionId,
        ownerWorkbenchId: workbenchId,
        title: deps.t("splitPanePaneTitle", { n: panes.value.length + 2 }),
        subtitle: endpoint,
        mirrored: false,
        state: "connecting",
        error: "",
      };
      internal = { record, runtime: createPaneRuntime(paneId) };
      internals.set(paneId, internal);
      router.bindSession(requestedSessionId, internal);
      created = record;
    }
    const paneId = internal.record.id;
    pickOpen.value = false;
    pickTarget.value = null;
    splitOpen.value = true;
    if (created) panes.value = [...panes.value, created];
    let oldClosed = false;
    const closeOldSession = () => {
      if (oldClosed || !oldSessionId) return;
      oldClosed = true;
      void deps.invoke("ssh/session/close", { sessionId: oldSessionId }).catch(() => undefined);
    };
    try {
      const info = await deps.invoke<{ sessionId?: string }>("ssh/session/open", {
        connectionId: options.connectionId,
        workbenchId,
        requestedSessionId,
        reuseAuthenticatedTransport: Boolean(sourceSessionId),
        reuseAuthenticatedSessionId: sourceSessionId,
        ...deps.spawnDimensions(),
      }, { timeoutMs: 120_000 });
      const actual = info?.sessionId && typeof info.sessionId === "string" ? info.sessionId : requestedSessionId;
      if (internals.get(paneId) !== internal) {
        // 打开期间窗格已被关闭：回收刚建的后端会话，避免泄漏。
        void deps.invoke("ssh/session/close", { sessionId: actual }).catch(() => undefined);
        closeOldSession();
        return;
      }
      closeOldSession();
      if (actual !== requestedSessionId) {
        // 后端改写了会话 id（requestedSessionId 被占用等）：以返回值为准。
        internal.record.sessionId = actual;
        router.bindSession(actual, internal);
      }
      if (internal.record.state === "connecting") {
        internal.record.state = "connected";
        syncRecord(internal.record);
      }
    } catch (cause) {
      closeOldSession();
      if (internals.get(paneId) !== internal) return;
      markPaneClosed(paneId, cause instanceof Error ? cause.message : String(cause));
      deps.showError(cause, "terminal");
    }
  }

  /** 「复制会话」：复制当前主会话（同连接新 PTY，免再次验证）；`paneId` 为空则新建窗格。 */
  async function cloneSessionInto(paneId?: string | null): Promise<void> {
    if (!deps.isSshMode()) {
      deps.notify(deps.t("splitPaneSshOnly"));
      return;
    }
    const connectionId = deps.connectionId();
    if (!connectionId || !deps.workbenchId() || !deps.connected()) return;
    await openPaneSession({ targetPaneId: paneId ?? null, connectionId, originSessionId: deps.mainSessionId() });
  }

  /** 选择器点击某行：以该存活会话为来源复制新会话，挂到目标窗格或新窗格。 */
  async function attachPane(summary: SplitPaneSessionSummary): Promise<void> {
    if (!deps.isSshMode()) {
      deps.notify(deps.t("splitPaneSshOnly"));
      return;
    }
    const connectionId =
      typeof summary.connectionId === "string" && summary.connectionId ? summary.connectionId : deps.connectionId() ?? "";
    if (!connectionId) return;
    await openPaneSession({
      targetPaneId: pickTarget.value,
      connectionId,
      originSessionId: summary.sessionId,
      host: summary.host,
      username: summary.username,
    });
  }

  return {
    pickOpen,
    pickLoading,
    pickRows,
    pickTarget,
    canCloneSession,
    addEmptyPanes,
    pickNewPane,
    openPicker,
    closePicker,
    attachPane,
    cloneSessionInto,
  };
}

export type UseSplitPaneFill = ReturnType<typeof useSplitPaneFill>;
