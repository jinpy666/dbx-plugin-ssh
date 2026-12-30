/**
 * Split panes（分屏副终端）：在同一个工作台 tab 内并排显示多个终端会话，
 * 对标 SecureCRT 的 tiled sessions。
 *
 * 设计契约（与后端协议对齐，见 docs/PROTOCOL.zh-CN.md）：
 * - 后端一切按 sessionId 寻址（ssh/terminal/out|in/{id}、resize、replay、
 *   close），副屏只是"同一 webview 内的第二个/第三个会话视图"，不需要任何
 *   后端改动。
 * - 副屏会话用复制会话同款链路打开：`ssh/session/open` + 当前连接的
 *   `reuseAuthenticatedTransport`（复用已认证 transport，免二次认证）。
 * - 镜像副屏（跨连接）：从 `ssh/sessions/list` 选任意存活会话挂载——sidecar
 *   的二进制帧按 channel 广播到插件的全部 webview，前端按 sessionId 路由
 *   （本文件 acceptFrame 即路由终点）；输入经 `ssh/terminal/in/{id}` 直接
 *   驱动远端 PTY。镜像会话的所有权仍在原工作台：原 tab 关闭时会话随之关闭，
 *   副屏只呈现断开态，绝不代替原 tab 执行 close。
 * - 控制帧（stream===2）携带会话状态文本（ssh-session-exited 等），副屏按
 *   同语义落到断开态。
 */
import { computed, ref, type Ref } from "vue";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { randomUUID } from "../lib/uuid";
import { SPLIT_GROUP_MAX, splitPaneScrollback } from "../lib/splitGroup";
import { useSplitGroupLayout } from "./useSplitGroupLayout";
import { useSplitPaneFill } from "./useSplitPaneFill";
import { createPaneRuntime, useSplitFrameRouter } from "./useSplitFrameRouter";
import { openSplitGroupPanes, type SplitConnectionTarget } from "./useSplitGroup";
import { applyNoWrapWidth, registerAltScreenWatch } from "../lib/terminalNoWrap";
import { useSplitPaneExtras } from "./useSplitPaneExtras";

export const SPLIT_PANE_MAX = 3;
// #327 分屏组上限（含主窗格，即最多 SPLIT_GROUP_MAX-1 个副屏）：常量在 lib/splitGroup，开窗逻辑在 useSplitGroup。
export { SPLIT_GROUP_MAX };
export type { SplitConnectionTarget, SplitGroupOpenResult } from "./useSplitGroup";
export interface SplitPaneRecord {
  id: string;
  sessionId: string;
  /** xterm 实例绑定键：重连换 sessionId 时保持不变以保留历史输出。 */
  terminalKey?: string;
  connectionId: string;
  /** 会话归属的工作台 id（镜像会话=原工作台；本工作台开的=本工作台）。 */
  ownerWorkbenchId: string;
  title: string;
  subtitle: string;
  /** true = 挂载的其他工作台/其他连接的存活会话，关闭副屏不关会话。 */
  mirrored: boolean;
  /** empty = 仅占位、尚未绑定会话（用户点标题选会话后填上）。 */
  state: "empty" | "connecting" | "connected" | "closed" | "reconnecting";
  error: string;
  /** 断线自动重连的当前尝试序号与下一次执行时刻（UI 倒计时用）。 */
  reconnectAttempt?: number;
  reconnectNextAt?: number;
}

export interface SplitPaneFrame {
  stream: number;
  data: Uint8Array;
}

export interface SplitPaneSessionSummary {
  sessionId: string;
  connectionId?: string;
  workbenchId?: string;
  connected?: boolean;
  readOnly?: boolean;
  host?: string;
  port?: number;
  username?: string;
  createdAt?: number;
}

/** 已保存的 SSH 连接（host.listConnections 脱敏行）：未打开的连接也能在分屏选择器里选。 */
export interface SplitSavedConnection {
  id: string;
  name: string;
  host?: string;
  username?: string;
  port?: number;
  readOnly?: boolean;
}

export interface SplitPaneRuntime {
  /** 所属窗格 id：控制帧落断开态时直接用它定位，不再线性反查。 */
  paneId: string;
  terminal?: Terminal;
  fit?: FitAddon;
  lastSequence: number;
  pending: Map<number, SplitPaneFrame>;
  /** pending 内所有帧 data 的字节和（帧路由双上限裁剪用）。 */
  pendingBytes: number;
  replayInFlight: boolean;
  /** #374：窗格独立流式输出解码器（跨连接编码不同 / 多会话交错输出不共享 carry）。 */
  decodeOutput?: (data: Uint8Array) => Uint8Array;
  /** macOS WebKit IME fallback 的释放函数（mountPane 装配，卸载时执行）。 */
  disposeInputFallback?: () => void;
}

export interface UseSplitPanesDeps {
  t: (key: string, values?: Record<string, string | number>) => string;
  notify: (message: string) => void;
  showError: (cause: unknown, scope: string) => void;
  connectionId: () => string | undefined;
  workbenchId: () => string | undefined;
  mainSessionId: () => string | undefined;
  connected: () => boolean;
  isSshMode: () => boolean;
  /** App 侧合成外观（字体/主题/行为项与主终端一致）创建副屏 xterm。 */
  createPaneTerminal: (paneId: string) => { terminal: Terminal; fit: FitAddon };
  /** macOS WebKit IME fallback（fork 0.1.9 移植）：mountPane 在 terminal.open
   *  之后调用（element/textarea 此时才存在）；返回的 dispose 在窗格卸载时执行。
   *  缺省则不装配（主终端路径不受影响）。 */
  attachPaneInputFallback?: (paneId: string, terminal: Terminal) => (() => void) | undefined;
  spawnDimensions: () => { cols: number; rows: number };
  enqueueInput: (sessionId: string, data: Uint8Array) => void;
  encodePaneText?: (connectionId: string | undefined, text: string) => Uint8Array | Promise<Uint8Array>;
  invoke: <T = unknown>(method: string, params?: unknown, options?: { timeoutMs?: number }) => Promise<T>;
  /** #306 无折行偏好（权威态在 App 的 terminalBehavior）。 */
  noWrapPrefs: () => { enabled: boolean; columns: number };
  /** #327 回推宿主连接凭据（未连接的目标连接开会话前使用）；缺省则不重试。 */
  reopenConnection?: (connectionId: string) => Promise<boolean>;
  /** #374：按连接创建窗格独立解码器（避免多窗格共享同一个流式 decoder carry）。 */
  createOutputDecoder?: (connectionId: string) => (data: Uint8Array) => Uint8Array;
  /** host.listConnections（宿主只读连接表）：选择器展示已保存的 SSH 连接（含未打开）。 */
  listHostConnections?: () => Promise<unknown>;
  /** 共享主终端的危险粘贴确认弹窗（Promise 拒绝时丢弃输入）。 */
  confirmRiskyPaste?: (text: string) => Promise<boolean>;
  warnOnMultilinePaste?: () => boolean;
  /** 分屏粘贴前复用主终端设置做文本变换并读取括号粘贴总闸；缺省按原文/终端协商。 */
  preparePasteText?: (text: string) => { payload: string; bracketedPaste: boolean };
  /** 广播输入开启时，把输入同步给主终端 / 接收主终端的输入。 */
  sendInputToMain?: (data: Uint8Array) => void;
  focusMainTerminal?: () => void; mainBracketedPasteMode?: () => boolean;
}

export interface SplitPaneInternal {
  record: SplitPaneRecord;
  runtime: SplitPaneRuntime;
}

const SPLIT_WIDTH_KEY = "ssh-split-pane-width";
const SPLIT_WIDTH_DEFAULT = 360;
const SPLIT_HEIGHT_KEY = "ssh-split-pane-height";
const SPLIT_HEIGHT_DEFAULT = 320;
const SPLIT_DIRECTION_KEY = "ssh-split-pane-dir";
const SPLIT_GROUP_WIDTH_KEY = "ssh-split-group-width";

/**
 * 副屏列宽的首读必须自带兜底：工作台 iframe 是 `sandbox="allow-scripts"`
 * （opaque origin），`localStorage` 一访问就抛 SecurityError（同 App.vue 下载
 * 偏好处的注释）。本函数在 setup 顶层执行，裸读会让整个工作台挂载中断 →
 * 空白面板且无任何 JS 报错，而本地 dev/mock（localhost 有正常 origin）完全
 * 复现不到。读取失败按默认宽度继续，功能不受影响。
 */
function readStoredSplitWidth(): number {
  try {
    const raw = window.localStorage?.getItem(SPLIT_WIDTH_KEY);
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  } catch {
    /* 沙箱禁止 localStorage：用默认宽度 */
  }
  return SPLIT_WIDTH_DEFAULT;
}

function readStoredSplitHeight(): number {
  try {
    const raw = window.localStorage?.getItem(SPLIT_HEIGHT_KEY);
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  } catch {
    /* 沙箱禁止 localStorage：用默认高度 */
  }
  return SPLIT_HEIGHT_DEFAULT;
}

function readStoredSplitDirection(): "column" | "row" {
  try {
    return window.localStorage?.getItem(SPLIT_DIRECTION_KEY) === "row" ? "row" : "column";
  } catch {
    /* 沙箱禁止 localStorage：默认右列布局 */
  }
  return "column";
}

/** 分屏组网格默认占宽：视口 60%，低于 480 时取 480（多列网格的最小可用宽度）。 */
function defaultGroupWidth(): number {
  const viewport = typeof window !== "undefined" ? window.innerWidth : 0;
  return Math.max(480, Math.round(viewport * 0.6));
}

export function useSplitPanes(deps: UseSplitPanesDeps) {
  const panes = ref<SplitPaneRecord[]>([]) as Ref<SplitPaneRecord[]>;
  const splitOpen = ref(false);
  const splitWidth = ref<number>(readStoredSplitWidth());
  // 布局方向：column=右侧副屏列（纵向堆叠）；row=底部副屏区（横向并排，主终端
  // 在上、副屏全宽在下，对标 CRT 的上下 tiled）。方向与两个轴向的尺寸独立记忆。
  const splitDirection = ref<"column" | "row">(readStoredSplitDirection());
  const splitHeight = ref<number>(readStoredSplitHeight());
  // #327 分屏组（>SPLIT_PANE_MAX 个副屏）切网格布局；宽度单独记（不落盘、不污染 3 窗格偏好）。
  const splitGrid = computed(() => panes.value.length > SPLIT_PANE_MAX);
  const groupWidth = ref<number | null>((() => { try { const n = Number(window.localStorage?.getItem(SPLIT_GROUP_WIDTH_KEY)); return Number.isFinite(n) && n > 0 ? n : null; } catch { return null; } })());
  const effectiveWidth = computed(() =>
    splitGrid.value ? (groupWidth.value ?? defaultGroupWidth()) : splitWidth.value,
  );
  const internals = new Map<string, SplitPaneInternal>();
  // #327 遗留：网格列数 + 窗格顺序记忆（只记排布，不记目标/命令）。
  const groupLayout = useSplitGroupLayout(panes);
  // 帧路由单独成模块（sessionId 索引 + rAF 合批 + 帧合并），内部与 fill / 分屏组共享。
  // extras 先占位：router 的控制帧回调需要调用 extras.markPaneClosed（完成后再接线）。
  let extras!: ReturnType<typeof useSplitPaneExtras>;
  const router = useSplitFrameRouter(
    (paneId, message, state) => extras.markPaneClosed(paneId, message, state),
    deps.createOutputDecoder,
  );
  extras = useSplitPaneExtras({ deps, panes, internals, router });
  const closedCallback = (paneId: string, message: string) => extras.markPaneClosed(paneId, message);
  // 空窗格 / 定向填充逻辑单独成模块（体积守卫），状态与回调经上下文共享。
  const fill = useSplitPaneFill({ deps, panes, splitOpen, internals, router, markPaneClosed: closedCallback, cancelReconnect: extras.cancelPaneReconnect });
  const {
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
  } = fill;
  const { broadcastInput, setBroadcastInput, toggleBroadcastInput, broadcastInputFromMain, isBroadcastMuted,
    togglePaneBroadcastMute, maximizedPaneId, toggleMaximizePane, activePaneId, setActivePane, focusPane,
    handlePaneInput, handlePanePaste, sendCommandText, markPaneClosed, reconnectPaneNow, renamePane,
    cleanupPane: cleanupPaneExtras, reset: resetPaneExtras,
  } = extras;

  function runtimeFor(paneId: string): SplitPaneRuntime | undefined {
    return internals.get(paneId)?.runtime;
  }

  function setWidth(width: number): void {
    if (splitGrid.value) {
      groupWidth.value = Math.min(Math.max(Math.round(width), 320), 4000);
      try { window.localStorage?.setItem(SPLIT_GROUP_WIDTH_KEY, String(groupWidth.value)); } catch { /* 持久化失败不影响功能 */ }
      return;
    }
    const clamped = Math.min(Math.max(Math.round(width), 220), 1200);
    splitWidth.value = clamped;
    try {
      window.localStorage?.setItem(SPLIT_WIDTH_KEY, String(clamped));
    } catch {
      /* 持久化失败（沙箱禁 localStorage）不影响功能 */
    }
  }

  /** row 模式的副屏区高度（分隔条纵向拖拽；下限保证窗格标题栏 + 可用终端行）。 */
  function setHeight(height: number): void {
    const clamped = Math.min(Math.max(Math.round(height), 140), 900);
    splitHeight.value = clamped;
    try {
      window.localStorage?.setItem(SPLIT_HEIGHT_KEY, String(clamped));
    } catch {
      /* 持久化失败（沙箱禁 localStorage）不影响功能 */
    }
  }

  /** column（右列纵排）↔ row（底部横排）切换；方向记忆落盘，失败不影响切换。 */
  function applyDirection(direction: "column" | "row"): void {
    splitDirection.value = direction;
    try {
      window.localStorage?.setItem(SPLIT_DIRECTION_KEY, direction);
    } catch {
      /* 持久化失败（沙箱禁 localStorage）不影响功能 */
    }
  }

  function setDirection(direction: "column" | "row"): void {
    if (splitDirection.value === direction) return;
    applyDirection(direction);
  }

  function toggleDirection(): void {
    applyDirection(splitDirection.value === "column" ? "row" : "column");
  }

  function toggleSplit(): void {
    if (!splitOpen.value) {
      splitOpen.value = true;
      if (!panes.value.length) void addPane();
      return;
    }
    // 关闭分屏栏：只收起视图，副屏会话保留（backend 会话仍活），再次展开即可回附；同时退出最大化/关选择器/回焦主终端。
    // 广播输入必须同步关闭，否则隐藏窗格仍会收到主终端键入。
    splitOpen.value = false; setBroadcastInput(false); closePicker(); focusPane(null);
  }

  function togglePane(): void {
    if (!splitOpen.value) {
      splitOpen.value = true;
      if (!panes.value.length) void addPane();
      return;
    }
    if (panes.value.length >= SPLIT_PANE_MAX) {
      deps.notify(deps.t("splitPaneMaxPanes", { max: SPLIT_PANE_MAX }));
      return;
    }
    void addPane();
  }

  /** 同连接新 shell：复制会话链路（复用主会话已认证的 transport）。 */
  async function addPane(): Promise<void> {
    if (panes.value.length >= SPLIT_PANE_MAX) {
      deps.notify(deps.t("splitPaneMaxPanes", { max: SPLIT_PANE_MAX }));
      return;
    }
    const connectionId = deps.connectionId();
    const workbenchId = deps.workbenchId();
    const mainSessionId = deps.mainSessionId();
    if (!connectionId || !workbenchId) return;
    if (!deps.isSshMode()) {
      deps.notify(deps.t("splitPaneSshOnly"));
      return;
    }
    const sessionId = randomUUID();
    const paneId = randomUUID();
    const record: SplitPaneRecord = {
      id: paneId,
      sessionId,
      terminalKey: sessionId,
      connectionId,
      ownerWorkbenchId: workbenchId,
      title: deps.t("splitPanePaneTitle", { n: panes.value.length + 2 }),
      subtitle: "",
      mirrored: false,
      state: "connecting",
      error: "",
    };
    const paneInternal: SplitPaneInternal = { record, runtime: createPaneRuntime(paneId) };
    internals.set(paneId, paneInternal);
    router.bindSession(sessionId, paneInternal);
    panes.value = [...panes.value, record];
    try {
      const info = await deps.invoke<{ sessionId?: string }>("ssh/session/open", {
        connectionId,
        workbenchId,
        requestedSessionId: sessionId,
        // 复制会话同款：复用主会话已认证 transport，免二次认证/免堡垒机口令。
        // 主会话不在线时后端按原语义报错，副屏落断开态，不静默降级重拨。
        reuseAuthenticatedTransport: Boolean(mainSessionId),
        reuseAuthenticatedSessionId: mainSessionId,
        ...deps.spawnDimensions(),
      }, { timeoutMs: 120_000 });
      const actual = info?.sessionId && typeof info.sessionId === "string" ? info.sessionId : sessionId;
      const target = internals.get(paneId);
      if (!target || target.record.sessionId !== sessionId) {
        // 打开期间窗格被关闭或被另一次选择替换：回收新建会话，避免后端会话泄漏。
        if (actual) void deps.invoke("ssh/session/close", { sessionId: actual }).catch(() => undefined);
        return;
      }
      if (target.record.state !== "connecting") { // 控制帧已置 closed，迟到成功回包不得复活
        void deps.invoke("ssh/session/close", { sessionId: actual }).catch(() => undefined);
        return;
      }
      if (actual !== sessionId) {
        // 后端改写了会话 id（requestedSessionId 被占用等）：以返回值为准。
        target.record.sessionId = actual;
        target.record.terminalKey = actual;
        router.bindSession(actual, target);
        const index = panes.value.findIndex((entry) => entry.id === paneId);
        if (index >= 0) panes.value[index] = { ...panes.value[index], sessionId: actual, terminalKey: actual };
      }
      target.record.state = "connected";
      const index = panes.value.findIndex((entry) => entry.id === paneId);
      if (index >= 0) panes.value[index] = { ...panes.value[index], state: "connected" };
      splitOpen.value = true;
    } catch (cause) {
      const target = internals.get(paneId);
      if (!target || target.record.sessionId !== sessionId || target.record.state !== "connecting") return;
      markPaneClosed(paneId, cause instanceof Error ? cause.message : String(cause));
      deps.showError(cause, "terminal");
    }
  }

  /**
   * #304 快速多窗格：一次动作并行开 `count` 个副屏（截断到剩余配额）。
   * 与用户快速连点 addPane 完全同一条会话管线，只是并行触发——addPane 在
   * 首个 await 前同步登记窗格记录，并行调用因此互不抢占配额、标题唯一；
   * 单个会话打开失败只影响该窗格（落断开态），不回滚其余窗格。
   */
  async function addPanes(count: number): Promise<void> {
    if (panes.value.length >= SPLIT_PANE_MAX) {
      deps.notify(deps.t("splitPaneMaxPanes", { max: SPLIT_PANE_MAX }));
      return;
    }
    const quota = Math.min(Math.max(Math.floor(count), 0), SPLIT_PANE_MAX - panes.value.length);
    if (quota <= 0) return;
    await Promise.all(Array.from({ length: quota }, () => addPane()));
  }

  /** #327 多连接分屏组（逻辑见 useSplitGroup）。 */
  function openConnectionPanes(targets: SplitConnectionTarget[]) {
    return openSplitGroupPanes({ deps, panes, splitOpen, internals, router, markPaneClosed }, groupLayout.orderTargets(targets));
  }

  function mountPane(paneId: string, host: HTMLElement): void {
    const internal = internals.get(paneId);
    if (!internal || internal.runtime.terminal) return;
    const { terminal, fit } = deps.createPaneTerminal(paneId);
    // 分屏组（>3 窗格）按总预算均摊 scrollback：19 副屏灌满默认 25000 行曾 +~510MB RSS。
    terminal.options.scrollback = splitPaneScrollback(terminal.options.scrollback ?? 0, panes.value.length);
    internal.runtime.terminal = terminal;
    internal.runtime.fit = fit;
    terminal.onData((data) => extras.handlePaneDataText(paneId, data));
    terminal.open(host);
    try {
      fit.fit();
    } catch {
      /* 宿主切 tab 时 iframe 短暂脱离：静默跳过 */
    }
    // #306：备用屏切换（vim/htop）时窗格同样在宽列/可视列间同步并补发 PTY resize。
    registerAltScreenWatch(terminal, () => {
      applyPaneNoWrap(paneId);
      const runtime = internal.runtime;
      if (runtime.terminal) resizePane(paneId, runtime.terminal.cols, runtime.terminal.rows);
    });
    // macOS WebKit IME fallback（fork 0.1.9 移植）：open 之后 element/textarea
    // 才存在，装配点必须在这里；dispose 随窗格卸载执行。
    internal.runtime.disposeInputFallback = deps.attachPaneInputFallback?.(paneId, terminal) ?? undefined;
    // #369 review：实例就绪后补写挂载间隙攒下的帧（回放与广播输出按序落屏）。
    router.drain(internal.runtime);
  }

  /** 组件卸载（窗格关闭/工作台拆除）时释放 xterm 实例；会话关闭由 closePane 负责。 */
  function unmountPane(paneId: string): void {
    const internal = internals.get(paneId);
    if (!internal) return;
    internal.runtime.disposeInputFallback?.();
    internal.runtime.disposeInputFallback = undefined;
    try {
      internal.runtime.terminal?.dispose();
    } catch {
      /* 已释放则忽略 */
    }
    internal.runtime.terminal = undefined;
    internal.runtime.fit = undefined;
  }

  function resizePane(paneId: string, cols: number, rows: number): void {
    const internal = internals.get(paneId);
    if (!internal || internal.record.state !== "connected") return;
    void deps.invoke("ssh/terminal/resize", { sessionId: internal.record.sessionId, cols, rows }).catch(() => undefined);
  }

  // —— #306 无折行模式：窗格宽度统一从 App 侧偏好解析（SplitTerminalPane 的
  // fit 之后调用；设置开关/列数变化时由 App 经 resyncPaneWidths 全量重排）。 ——

  function applyPaneNoWrap(paneId: string): void {
    const internal = internals.get(paneId);
    const runtime = internal?.runtime;
    if (!runtime?.terminal || !runtime.fit) return;
    const prefs = deps.noWrapPrefs();
    applyNoWrapWidth(runtime.terminal, {
      enabled: prefs.enabled,
      configuredCols: prefs.columns,
      viewportCols: runtime.fit.proposeDimensions()?.cols,
    });
  }

  /** 设置开关/列数变化后的全量重排：逐窗格 fit → 抬列 → 补发 PTY resize。 */
  function resyncPaneWidths(): void {
    for (const paneId of internals.keys()) {
      const internal = internals.get(paneId);
      const runtime = internal?.runtime;
      if (!runtime?.terminal || !runtime.fit) continue;
      try {
        runtime.fit.fit();
      } catch {
        /* iframe 短暂脱离 DOM：跳过该窗格 */
        continue;
      }
      applyPaneNoWrap(paneId);
      resizePane(paneId, runtime.terminal.cols, runtime.terminal.rows);
    }
  }

  function closePane(paneId: string): void {
    const internal = internals.get(paneId);
    if (!internal) return;
    cleanupPaneExtras(paneId);
    if (pickOpen.value && pickTarget.value === paneId) closePicker();
    router.unbindSession(internal);
    internals.delete(paneId);
    panes.value = panes.value.filter((entry) => entry.id !== paneId);
    internal.runtime.disposeInputFallback?.();
    internal.runtime.disposeInputFallback = undefined;
    internal.runtime.terminal?.dispose();
    // 镜像会话所有权在原工作台，只本地摘除；本工作台开的副屏会话随关随清。
    // 空窗格还没有会话：不发 close，避免给空 sessionId 打后端。
    if (!internal.record.mirrored && internal.record.sessionId && internal.record.state !== "closed") {
      void deps.invoke("ssh/session/close", { sessionId: internal.record.sessionId }).catch(() => undefined);
    }
    if (!panes.value.length) { splitOpen.value = false; setBroadcastInput(false); closePicker(); }
  }

  function disposeAll(): void {
    resetPaneExtras();
    for (const [paneId, internal] of [...internals.entries()]) {
      internals.delete(paneId);
      internal.runtime.disposeInputFallback?.();
      internal.runtime.disposeInputFallback = undefined;
      internal.runtime.terminal?.dispose();
      if (!internal.record.mirrored && internal.record.sessionId && internal.record.state !== "closed") {
        void deps.invoke("ssh/session/close", { sessionId: internal.record.sessionId }).catch(() => undefined);
      }
    }
    router.reset();
    panes.value = [];
    splitOpen.value = false;
    pickOpen.value = false;
    pickTarget.value = null;
  }

  /** 主会话 transport 断开时的同连接兜底联动：同连接窗格自动进入重连梯子。 */
  function notifyMainDisconnected(connectionId?: string): void {
    const target = connectionId || deps.connectionId();
    if (!target) return;
    for (const { record } of internals.values()) {
      if (!record.mirrored && record.state === "connected" && record.connectionId === target) {
        extras.markPaneClosed(record.id, deps.t("splitPaneDisconnected"), "ssh-transport-disconnected");
      }
    }
  }

  /** #374：主连接切换编码后重建同连接窗格解码器，避免旧流式 carry 污染后续输出。 */
  function resetOutputDecoders(connectionId?: string): void {
    for (const internal of internals.values()) {
      if (!connectionId || internal.record.connectionId === connectionId) {
        router.resetOutputDecoder(internal);
      }
    }
  }

  return {
    panes,
    splitOpen,
    splitWidth,
    splitHeight,
    splitDirection,
    splitGrid,
    effectiveWidth,
    groupColumns: groupLayout.columns,
    setGroupColumns: groupLayout.setColumns,
    movePane: groupLayout.movePane,
    swapPanes: groupLayout.swapPanes,
    pickOpen,
    pickLoading,
    pickRows,
    pickSaved,
    pickTarget,
    toggleSplit,
    togglePane,
    toggleDirection,
    setDirection,
    addPane,
    addPanes,
    addEmptyPanes,
    pickNewPane,
    openConnectionPanes,
    openPicker,
    closePicker,
    attachPane,
    attachSavedConnection,
    cloneSessionInto,
    duplicatePane,
    openPaneSession,
    canCloneSession,
    closePane,
    acceptFrame: router.acceptFrame,
    handlePaneInput,
    handlePanePaste,
    resizePane,
    runtimeFor,
    mountPane,
    unmountPane,
    setWidth,
    setHeight,
    disposeAll,
    notifyMainDisconnected,
    resetOutputDecoders,
    markPaneClosed,
    applyPaneNoWrap,
    resyncPaneWidths,
    // 插件侧增强（extras 已在上方解构并接线）
    broadcastInput,
    setBroadcastInput,
    toggleBroadcastInput,
    broadcastInputFromMain,
    isBroadcastMuted,
    togglePaneBroadcastMute,
    sendCommandText,
    maximizedPaneId,
    toggleMaximizePane,
    activePaneId,
    setActivePane,
    focusPane,
    reconnectPaneNow, renamePane,
  };
}

export type UseSplitPanes = ReturnType<typeof useSplitPanes>;
