/*
 * 跨会话分屏的「先摆格、再填会话」：空窗格占位、按窗格挑选已保存连接 / 存活会话、
 * 已绑定窗格的会话替换。
 *
 * 从 useSplitPanes 抽出（单文件体积守卫）：这里只做「连接/会话 → 窗格」的绑定决策，
 * 不碰 xterm 实例与帧队列——挂载/帧路由仍由 useSplitPanes + SplitTerminalPane
 * 负责，两者按 sessionId 变化对齐。
 *
 * 选中某个已保存连接或存活会话时，都会开出一个归属本工作台的独立 PTY
 * （mirrored=false），不再镜像原 sessionId（镜像会跟原窗口共用同一个 shell）：
 * - 已保存连接：宿主 host.listConnections 列出（含未打开的保存连接）；若该连接已有
 *   存活会话则复用它的已认证 transport，否则先让宿主 reopenConnection 回推凭据再
 *   ssh/session/open 新建独立连接。
 * - 存活会话（不在已保存清单里的，如旧宿主/快连）：复用该会话的已认证 transport。
 */
import { computed, ref, type Ref } from "vue";
import { randomUUID } from "../lib/uuid";
import { SPLIT_GROUP_MAX } from "../lib/splitGroup";
import { createPaneRuntime, type SplitFrameRouter } from "./useSplitFrameRouter";
import type {
  SplitPaneInternal,
  SplitPaneRecord,
  SplitPaneSessionSummary,
  SplitSavedConnection,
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
  /** 替换已有窗格前取消其进行中的断线重连/计时器，避免旧回包接管新会话。 */
  cancelReconnect?: (paneId: string) => void;
}

/** 解析 host.listConnections 响应（裸数组 / {connections} 双兼容），只保留 SSH 已保存连接。 */
function parseSavedSshConnections(payload: unknown): SplitSavedConnection[] {
  const rawRows: unknown[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray((payload as { connections?: unknown }).connections)
      ? (payload as { connections: unknown[] }).connections
      : [];
  const rows: SplitSavedConnection[] = [];
  const seen = new Set<string>();
  for (const raw of rawRows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    if (typeof row.id !== "string" || !row.id.trim() || seen.has(row.id)) continue;
    const dbType = typeof row.dbType === "string" ? row.dbType : "";
    const providerId = typeof row.providerId === "string" ? row.providerId : "";
    const connectionType = typeof row.connectionType === "string" ? row.connectionType : undefined;
    // 与监控面板同口径：真机 dbType=plugin + provider io.dbx.ssh.* + type=ssh；
    // 兼容原生 dbType=ssh；极老宿主只回 id/name（类型字段都缺）时按本插件 SSH 连接处理。
    const isSsh =
      connectionType === "ssh" ||
      (connectionType === undefined &&
        (dbType === "ssh" ||
          providerId.startsWith("io.dbx.ssh.") ||
          (dbType === "" && providerId === "")));
    if (!isSsh) continue;
    seen.add(row.id);
    rows.push({
      id: row.id,
      name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : row.id,
      host: typeof row.host === "string" && row.host ? row.host : undefined,
      username: typeof row.username === "string" && row.username ? row.username : undefined,
      port: typeof row.port === "number" && row.port > 0 ? row.port : undefined,
      readOnly: row.readOnly === true,
    });
  }
  return rows;
}

export function useSplitPaneFill({ deps, panes, splitOpen, internals, router, markPaneClosed, cancelReconnect }: SplitPaneFillContext) {
  const pickOpen = ref(false);
  const pickLoading = ref(false);
  const pickRows = ref<SplitPaneSessionSummary[]>([]);
  /** 已保存的 SSH 连接（host.listConnections）：含尚未打开的保存连接。 */
  const pickSaved = ref<SplitSavedConnection[]>([]);
  /** 会话选择器的目标窗格：null = 新建窗格；窗格 id = 把连接/会话挂到该窗格（空窗格填充 / 已绑定窗格替换）。 */
  const pickTarget = ref<string | null>(null);
  /** connectionId → 当前存活 sessionId：点已保存连接时优先复用它的已认证 transport。 */
  const savedLiveByConnection = new Map<string, string>();
  /** 选择器请求序号：并发打开时只有最新一次请求的回包允许落到 pickRows / pickSaved。 */
  let pickRequestSeq = 0;
  /** 同窗格并发替换的请求代次 + 首次替换前仍待清理的旧会话（最新请求成功后才关）。 */
  const pendingOpens = new WeakMap<SplitPaneInternal, { token: number; oldSessionId: string }>();
  let openTokenSeq = 0;
  const closeSessionQuietly = (sessionId: string): void => {
    if (!sessionId) return;
    void deps.invoke("ssh/session/close", { sessionId }).catch(() => undefined);
  };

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
   * 逐个点窗格标题从已保存连接 / 存活会话里挑一个填进去。数量截断到剩余配额，
   * 创建后自动展开分屏栏；返回实际创建数量（0 = 已达上限）。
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
        terminalKey: "",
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
    if (emptyPaneQuota() <= 0) {
      deps.notify(deps.t("splitPaneMaxPanes", { max: SPLIT_GROUP_MAX - 1 }));
      return;
    }
    addEmptyPanes(1);
    const last = panes.value[panes.value.length - 1];
    await openPicker(last?.id ?? null);
  }

  /**
   * 会话选择器：并行读取
   * - ssh/sessions/list：存活会话；
   * - host.listConnections：宿主连接表里已保存的 SSH 连接（含未打开的 222/223/…）。
   * 已保存连接单独成节（点击可新开会话）；未出现在保存清单里的存活会话仍列在
   * 存活会话节，避免同一连接重复出现两行。
   */
  async function openPicker(paneId?: string | null): Promise<void> {
    pickTarget.value = typeof paneId === "string" && paneId ? paneId : null;
    pickOpen.value = true;
    pickLoading.value = true;
    pickRows.value = [];
    pickSaved.value = [];
    savedLiveByConnection.clear();
    const requestSeq = (pickRequestSeq += 1);
    try {
      const [sessionsResult, savedResult] = await Promise.allSettled([
        deps.invoke<{ sessions?: SplitPaneSessionSummary[] }>("ssh/sessions/list", {}, { timeoutMs: 10_000 }),
        deps.listHostConnections ? Promise.resolve().then(() => deps.listHostConnections!()) : Promise.resolve(null),
      ]);
      if (requestSeq !== pickRequestSeq) return;
      let liveRows: SplitPaneSessionSummary[] = [];
      if (sessionsResult.status === "fulfilled") {
        liveRows = (sessionsResult.value?.sessions ?? []).filter(
          (session) =>
            session &&
            typeof session.sessionId === "string" &&
            session.connected !== false &&
            typeof session.connectionId === "string" &&
            Boolean(session.connectionId),
        );
      } else {
        deps.showError(sessionsResult.reason, "terminal");
      }
      for (const row of liveRows) {
        if (row.connectionId && !savedLiveByConnection.has(row.connectionId)) {
          savedLiveByConnection.set(row.connectionId, row.sessionId);
        }
      }
      const saved = savedResult.status === "fulfilled" ? parseSavedSshConnections(savedResult.value) : [];
      pickSaved.value = saved;
      const savedIds = new Set(saved.map((connection) => connection.id));
      pickRows.value = liveRows.filter((row) => !row.connectionId || !savedIds.has(row.connectionId));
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
   * 在指定窗格（空窗格填充 / 已绑定窗格替换）或新窗格里开出独立会话。
   * - 有 `originSessionId`：复用来源会话已认证的 transport（同连接新 PTY 免重登，
   *   MFA 不再弹）；若来源会话已失效且允许回退，经宿主 reopenConnection 后改为
   *   新建连接。
   * - 无来源会话（未打开的已保存连接）：先请宿主 reopenConnection 回推凭据，再走
   *   ssh/session/open 新建独立连接；首败再补一次 reopen 重试（与分屏组同语义）。
   */
  async function openPaneSession(options: {
    targetPaneId?: string | null;
    connectionId: string;
    originSessionId?: string;
    host?: string;
    username?: string;
    port?: number;
    subtitle?: string;
    title?: string;
    reopenBeforeOpen?: boolean;
    reopenIfFailed?: boolean;
  }): Promise<void> {
    const workbenchId = deps.workbenchId();
    if (!workbenchId) return;
    const existing = options.targetPaneId ? internals.get(options.targetPaneId) : undefined;
    if (!existing && panes.value.length >= SPLIT_GROUP_MAX - 1) {
      deps.notify(deps.t("splitPaneMaxPanes", { max: SPLIT_GROUP_MAX - 1 }));
      return;
    }
    const requestedSessionId = randomUUID();
    // 只能用显式传入的来源会话（已保存但未打开的连接没有来源，不能回退到主会话，
    // 否则后端会因 source.connection_id ≠ 目标 connectionId 拒绝复用 transport）。
    const sourceSessionId = options.originSessionId;
    const host = typeof options.host === "string" && options.host ? options.host : "";
    const user = typeof options.username === "string" && options.username ? options.username : "";
    const endpoint = user && host ? `${user}@${host}` : host || "";
    const fallbackSubtitle = typeof options.port === "number" && options.port > 0 && endpoint ? `${endpoint}:${options.port}` : endpoint;
    const subtitle = options.subtitle?.trim() || fallbackSubtitle;
    let internal: SplitPaneInternal;
    let created: SplitPaneRecord | null = null;
    let oldSessionId = "";
    if (existing) {
      cancelReconnect?.(existing.record.id);
      const previous = existing.record;
      const pending = pendingOpens.get(existing);
      // 并发替换沿用首次替换前仍存活的旧会话，防止中间请求把 requestedSessionId
      // 误当旧会话关闭后导致真正的旧会话泄漏。
      if (pending) {
        oldSessionId = pending.oldSessionId;
      } else if (!previous.mirrored && previous.sessionId && previous.state !== "closed") {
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
      internal.record.terminalKey = requestedSessionId;
      internal.record.connectionId = options.connectionId;
      internal.record.ownerWorkbenchId = workbenchId;
      internal.record.title = options.title?.trim() || deps.t("splitPanePaneTitle", { n: (index >= 0 ? index : panes.value.length) + 2 });
      internal.record.subtitle = subtitle;
      internal.record.mirrored = false;
      internal.record.state = "connecting";
      internal.record.error = "";
      router.resetOutputDecoder(internal);
      router.bindSession(requestedSessionId, internal);
      syncRecord(internal.record);
    } else {
      const paneId = randomUUID();
      const record: SplitPaneRecord = {
        id: paneId,
        sessionId: requestedSessionId,
        terminalKey: requestedSessionId,
        connectionId: options.connectionId,
        ownerWorkbenchId: workbenchId,
        title: options.title?.trim() || deps.t("splitPanePaneTitle", { n: panes.value.length + 2 }),
        subtitle,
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
    const openToken = (openTokenSeq += 1);
    pendingOpens.set(internal, { token: openToken, oldSessionId });
    pickOpen.value = false;
    pickTarget.value = null;
    splitOpen.value = true;
    if (created) panes.value = [...panes.value, created];
    let oldClosed = false;
    const closeOldSession = () => {
      if (oldClosed || !oldSessionId) return;
      oldClosed = true;
      closeSessionQuietly(oldSessionId);
    };
    const openOnce = (reuseSource?: string) =>
      deps.invoke<{ sessionId?: string }>("ssh/session/open", {
        connectionId: options.connectionId,
        workbenchId,
        requestedSessionId,
        reuseAuthenticatedTransport: Boolean(reuseSource),
        reuseAuthenticatedSessionId: reuseSource,
        ...deps.spawnDimensions(),
      }, { timeoutMs: 120_000 });
    const tryReopen = async (): Promise<boolean> => {
      if (!deps.reopenConnection) return false;
      try {
        return await deps.reopenConnection(options.connectionId);
      } catch {
        return false;
      }
    };
    try {
      let info: { sessionId?: string } | undefined;
      if (sourceSessionId) {
        try {
          info = await openOnce(sourceSessionId);
        } catch (first) {
          if (!options.reopenIfFailed) throw first;
          const ok = await tryReopen();
          if (!ok) throw first;
          info = await openOnce(undefined);
        }
      } else {
        let reopened = false;
        if (options.reopenBeforeOpen) reopened = await tryReopen();
        try {
          info = await openOnce(undefined);
        } catch (first) {
          if (!options.reopenIfFailed || reopened) throw first;
          const ok = await tryReopen();
          if (!ok) throw first;
          info = await openOnce(undefined);
        }
      }
      const actual = info?.sessionId && typeof info.sessionId === "string" ? info.sessionId : requestedSessionId;
      const latest = pendingOpens.get(internal)?.token === openToken;
      if (!latest) {
        // 同窗格已被更新的替换请求接管：只回收自己刚开的后端会话，旧会话与窗格态归最新请求。
        closeSessionQuietly(actual);
        return;
      }
      pendingOpens.delete(internal);
      if (internals.get(paneId) !== internal) {
        // 打开期间窗格已被关闭：回收新旧两个后端会话，避免泄漏。
        closeSessionQuietly(actual);
        closeOldSession();
        return;
      }
      closeOldSession();
      if (internal.record.state !== "connecting") {
        closeSessionQuietly(actual);
        return;
      }
      if (actual !== requestedSessionId) {
        // 后端改写了会话 id（requestedSessionId 被占用等）：以返回值为准。
        internal.record.sessionId = actual;
        internal.record.terminalKey = actual;
        router.bindSession(actual, internal);
      }
      internal.record.state = "connected";
      syncRecord(internal.record);
    } catch (cause) {
      if (pendingOpens.get(internal)?.token !== openToken) return;
      pendingOpens.delete(internal);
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

  /** 「复制当前窗格为独立会话」：以该窗格的连接/会话为来源，新建一个独立副屏。 */
  async function duplicatePane(paneId: string): Promise<void> {
    if (!deps.isSshMode()) {
      deps.notify(deps.t("splitPaneSshOnly"));
      return;
    }
    const source = internals.get(paneId);
    if (!source || source.record.mirrored || source.record.state !== "connected" || !source.record.connectionId) return;
    await openPaneSession({
      targetPaneId: null,
      connectionId: source.record.connectionId,
      originSessionId: source.record.sessionId,
      title: source.record.title,
    });
  }

  /** 选择器点击某条存活会话：以该会话为来源复制新会话，挂到目标窗格或新窗格。 */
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
      port: summary.port,
      reopenIfFailed: true,
    });
  }

  /** 选择器点击某条已保存的 SSH 连接：打开（或复制）独立会话，挂到目标窗格或新窗格。 */
  async function attachSavedConnection(connection: SplitSavedConnection): Promise<void> {
    if (!deps.isSshMode()) {
      deps.notify(deps.t("splitPaneSshOnly"));
      return;
    }
    if (typeof connection?.id !== "string" || !connection.id) return;
    const liveSessionId = savedLiveByConnection.get(connection.id);
    await openPaneSession({
      targetPaneId: pickTarget.value,
      connectionId: connection.id,
      originSessionId: liveSessionId,
      host: connection.host,
      username: connection.username,
      port: connection.port,
      title: connection.name?.trim() || connection.id,
      reopenBeforeOpen: !liveSessionId,
      reopenIfFailed: true,
    });
  }

  return {
    pickOpen,
    pickLoading,
    pickRows,
    pickSaved,
    pickTarget,
    canCloneSession,
    addEmptyPanes,
    pickNewPane,
    openPicker,
    closePicker,
    attachPane,
    attachSavedConnection,
    cloneSessionInto,
    duplicatePane,
    openPaneSession,
  };
}

export type UseSplitPaneFill = ReturnType<typeof useSplitPaneFill>;