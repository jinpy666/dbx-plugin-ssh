// 分屏插件侧增强（从 useSplitPanes 抽出以守体积预算）：输入广播、危险粘贴确认、
// 断线自动重连、最大化/焦点管理、快捷命令多窗格发送。xterm 实例与帧队列仍归
// useSplitPanes / useSplitFrameRouter 所有，这里只共享状态与注入依赖。
import { ref, watch, type Ref } from "vue";
import { randomUUID } from "../lib/uuid";
import { buildPasteConfirmation } from "../lib/dangerousCommands";
import { normalizeTerminalInputBytes } from "../lib/terminalInput";
import { bracketedPasteWirePayload } from "../lib/terminalInteraction";
import { TERMINAL_RECONNECT_DELAYS, terminalReconnectDelay } from "../lib/terminalReconnect";
import type { SplitFrameRouter } from "./useSplitFrameRouter";
import type { SplitPaneInternal, SplitPaneRecord, SplitPaneRuntime, UseSplitPanesDeps } from "./useSplitPanes";

const RECONNECT_MAX_ATTEMPTS = TERMINAL_RECONNECT_DELAYS.length;
const SPLIT_PANE_TITLE_MAX = 120;

/** 粘贴文本按「接收端终端是否协商 2004」逐端编码（广播到不同模式窗格时不串格式）。 */
function splitPasteWire(payload: string, bracketedPaste: boolean, negotiated: boolean, imitativeTyping = false): string {
  return bracketedPasteWirePayload(payload, { negotiated: negotiated && bracketedPaste, imitativeTyping });
}
/** 重连保留旧 xterm 历史，但需退出旧程序留下的备用屏/鼠标上报/隐藏光标等终端模式。 */
function resetPaneTerminalModes(terminal: SplitPaneRuntime["terminal"]): void {
  if (!terminal) return;
  const seq = ["\x1b[0m\x1b[r\x1b[4l\x1b[?6l\x1b[?7h\x1b[?25h"];
  try {
    if (terminal.buffer?.active?.type === "alternate") seq.unshift("\x1b[?1049l\x1b[?47l");
    if (terminal.modes?.mouseTrackingMode && terminal.modes.mouseTrackingMode !== "none") seq.unshift("\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l");
    if (terminal.modes?.applicationCursorKeysMode) seq.unshift("\x1b[?1l");
    if (terminal.modes?.bracketedPasteMode) seq.unshift("\x1b[?2004l");
  } catch {
    /* 测试替身缺少 modes/buffer：仍写通用复位序列 */
  }
  try {
    if (typeof terminal.write === "function") terminal.write(seq.join(""));
  } catch {
    /* 终端已释放 */
  }
}

export interface SplitPaneExtrasContext {
  deps: UseSplitPanesDeps;
  panes: Ref<SplitPaneRecord[]>;
  internals: Map<string, SplitPaneInternal>;
  router: SplitFrameRouter;
}

export function useSplitPaneExtras({ deps, panes, internals, router }: SplitPaneExtrasContext) {
  const broadcastInput = ref(false);
  const broadcastMutedIds = ref<Set<string>>(new Set());
  const maximizedPaneId = ref<string | null>(null);
  const activePaneId = ref<string | null>(null);
  const reconnectTimers = new Map<string, number>();
  const reconnectInFlight = new Set<string>();
  /** 每个窗格当前有效的重连批次令牌：替换会话/关闭窗格后旧异步回包不得接管新状态。 */
  const reconnectTokens = new Map<string, number>();
  let reconnectTokenSeq = 0;
  // 最大化期间新增窗格：自动退出最大化，避免新窗格被隐藏看不见。
  watch(
    () => panes.value.length,
    (length, previous) => {
      if (length > previous && maximizedPaneId.value) maximizedPaneId.value = null;
    },
  );

  function syncPaneRecord(paneId: string): void {
    const internal = internals.get(paneId);
    if (!internal) return;
    const index = panes.value.findIndex((entry) => entry.id === paneId);
    if (index >= 0) panes.value[index] = { ...internal.record };
  }
  /** 窗格文本按目标连接编码：纯 ASCII 或未注入编码器时同步 UTF-8，非 ASCII 走连接的异步编码。 */
  function encodeTextFor(connectionId: string | undefined, text: string): Uint8Array | Promise<Uint8Array> {
    if (!deps.encodePaneText || !/[^\x00-\x7f]/.test(text)) return new TextEncoder().encode(text);
    return deps.encodePaneText(connectionId, text);
  }
  function sendPaneText(paneId: string, sessionId: string, text: string): void {
    const internal = internals.get(paneId);
    if (!internal || internal.record.state !== "connected" || internal.record.sessionId !== sessionId || !text) return;
    dispatchPaneText(internal, text);
    if (!broadcastInput.value) return;
    const mainSession = deps.mainSessionId();
    for (const target of internals.values()) {
      if (target === internal || target.record.state !== "connected" || broadcastMutedIds.value.has(target.record.id)) continue;
      if (mainSession && target.record.sessionId === mainSession) continue;
      dispatchPaneText(target, text);
    }
    if (deps.connected() && deps.isSshMode() && mainSession !== internal.record.sessionId) {
      dispatchMainText(text);
    }
  }
  /** 按单个窗格连接编码后入队（广播/粘贴逐端编码，不把 GBK 字节串给 UTF-8 窗格）。 */
  function dispatchPaneText(target: SplitPaneInternal, text: string): void {
    const sessionId = target.record.sessionId;
    if (!sessionId) return;
    const deliver = (bytes: Uint8Array) => {
      if (internals.get(target.record.id) !== target || target.record.state !== "connected" || target.record.sessionId !== sessionId) return;
      deps.enqueueInput(sessionId, normalizeTerminalInputBytes(bytes));
    };
    const encoded = encodeTextFor(target.record.connectionId, text);
    if (encoded instanceof Uint8Array) deliver(encoded);
    else void encoded.then(deliver).catch((cause) => deps.showError(cause, "terminal"));
  }
  function dispatchMainText(text: string): void {
    if (!deps.sendInputToMain) return;
    const connectionId = deps.connectionId();
    const mainSessionId = deps.mainSessionId();
    const deliver = (bytes: Uint8Array) => {
      if (deps.connected() && deps.isSshMode() && deps.mainSessionId() === mainSessionId) {
        deps.sendInputToMain?.(normalizeTerminalInputBytes(bytes));
      }
    };
    const encoded = encodeTextFor(connectionId, text);
    if (encoded instanceof Uint8Array) deliver(encoded);
    else void encoded.then(deliver).catch((cause) => deps.showError(cause, "terminal"));
  }
  function clearReconnectTimer(paneId: string): void {
    const timer = reconnectTimers.get(paneId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      reconnectTimers.delete(paneId);
    }
  }

  function clearReconnectState(internal: SplitPaneInternal): void {
    delete internal.record.reconnectAttempt;
    delete internal.record.reconnectNextAt;
  }

  function cancelPaneReconnect(paneId: string): void {
    const internal = internals.get(paneId);
    clearReconnectTimer(paneId);
    reconnectInFlight.delete(paneId);
    reconnectTokens.delete(paneId);
    if (internal) clearReconnectState(internal);
  }

  function schedulePaneReconnect(paneId: string, immediate = false): void {
    const internal = internals.get(paneId);
    if (!internal) return;
    if (internal.record.mirrored || !internal.record.connectionId || !deps.isSshMode()) {
      clearReconnectTimer(paneId);
      reconnectInFlight.delete(paneId);
      reconnectTokens.delete(paneId);
      internal.record.state = "closed";
      internal.record.error = internal.record.error || deps.t("splitPaneDisconnected");
      clearReconnectState(internal);
      syncPaneRecord(paneId);
      return;
    }
    clearReconnectTimer(paneId);
    const nextAttempt = (internal.record.reconnectAttempt ?? 0) + 1;
    if (nextAttempt > RECONNECT_MAX_ATTEMPTS) {
      internal.record.state = "closed";
      internal.record.error = deps.t("splitPaneReconnectFailed", {
        reason: internal.record.error || deps.t("splitPaneDisconnected"),
      });
      clearReconnectState(internal);
      syncPaneRecord(paneId);
      return;
    }
    const delay = immediate ? 0 : terminalReconnectDelay(nextAttempt - 1);
    internal.record.state = "reconnecting";
    // 重试等待期间保留上一次失败原因（首次断线才落通用文案）。
    internal.record.error = internal.record.error || deps.t("splitPaneDisconnected");
    internal.record.reconnectAttempt = nextAttempt;
    internal.record.reconnectNextAt = Date.now() + delay;
    if (nextAttempt === 1) {
      try {
        internal.runtime.terminal?.writeln(`\r\n\x1b[2m── ${deps.t("splitPaneReconnectNotice")} ──\x1b[0m`);
      } catch {
        /* 终端尚未挂载/已释放：忽略装饰行 */
      }
    }
    syncPaneRecord(paneId);
    if (immediate) {
      delete internal.record.reconnectNextAt;
      syncPaneRecord(paneId);
      void runPaneReconnect(paneId);
      return;
    }
    const timer = window.setTimeout(() => {
      reconnectTimers.delete(paneId);
      void runPaneReconnect(paneId);
    }, delay);
    reconnectTimers.set(paneId, timer);
  }

  async function runPaneReconnect(paneId: string): Promise<void> {
    const internal = internals.get(paneId);
    if (!internal || internal.record.state !== "reconnecting" || reconnectInFlight.has(paneId)) return;
    clearReconnectTimer(paneId);
    const connectionId = internal.record.connectionId;
    const workbenchId = deps.workbenchId();
    if (!connectionId || !workbenchId || !deps.isSshMode()) {
      reconnectInFlight.delete(paneId);
      markPaneClosed(paneId, deps.t("splitPaneDisconnected"));
      return;
    }
    const attempt = Math.max(1, internal.record.reconnectAttempt ?? 1);
    // 旧记录可能没有 terminalKey（键回退到原 sessionId）：重连后仍要保留该键，避免重建 xterm 丢历史。
    const preservedTerminalKey = internal.record.terminalKey || internal.record.sessionId;
    if (!internal.record.terminalKey) internal.record.terminalKey = preservedTerminalKey;
    const token = ++reconnectTokenSeq;
    reconnectTokens.set(paneId, token);
    const isCurrentRun = () => internals.get(paneId) === internal && reconnectTokens.get(paneId) === token;
    reconnectInFlight.add(paneId);
    const requestedSessionId = randomUUID();
    router.unbindSession(internal);
    const runtime: SplitPaneRuntime = internal.runtime;
    runtime.pending.clear();
    runtime.pendingBytes = 0;
    runtime.lastSequence = 0;
    runtime.replayInFlight = false;
    router.resetOutputDecoder(internal);
    router.bindSession(requestedSessionId, internal);
    internal.record.sessionId = requestedSessionId;
    syncPaneRecord(paneId);
    const openOnce = (reuseSource?: string) => {
      const term = internal.runtime.terminal;
      const dims = term ? { cols: term.cols, rows: term.rows } : deps.spawnDimensions();
      return deps.invoke<{ sessionId?: string }>("ssh/session/open", {
        connectionId,
        workbenchId,
        requestedSessionId,
        reuseAuthenticatedTransport: Boolean(reuseSource),
        reuseAuthenticatedSessionId: reuseSource,
        ...dims,
      }, { timeoutMs: 120_000 });
    };
    const reuseMain = deps.connected() && deps.connectionId() === connectionId ? deps.mainSessionId() : undefined;
    try {
      let info: { sessionId?: string } | undefined;
      try {
        info = await openOnce(reuseMain);
      } catch (first) {
        if (!deps.reopenConnection) throw first;
        const ok = await deps.reopenConnection(connectionId);
        if (!ok) throw first;
        info = await openOnce(undefined);
      }
      const actual = info?.sessionId && typeof info.sessionId === "string" ? info.sessionId : requestedSessionId;
      if (!isCurrentRun() || internal.record.state !== "reconnecting") {
        if (actual) void deps.invoke("ssh/session/close", { sessionId: actual }).catch(() => undefined);
        return;
      }
      internal.record.sessionId = actual;
      if (actual !== requestedSessionId) {
        // 仅重绑路由，保留重连期间按 requestedSessionId 到达的待落屏帧与序号游标。
        router.bindSession(actual, internal);
      }
      internal.record.state = "connected";
      internal.record.error = "";
      clearReconnectState(internal);
      syncPaneRecord(paneId);
      // 新 PTY 按窗格当前尺寸再校准一次（等待期间面板尺寸可能变化）。
      const terminal = internal.runtime.terminal;
      if (terminal) {
        void deps.invoke("ssh/terminal/resize", { sessionId: actual, cols: terminal.cols, rows: terminal.rows }).catch(() => undefined);
      }
      resetPaneTerminalModes(terminal);
      try {
        terminal?.writeln(`\r\n\x1b[2m── ${deps.t("splitPaneReconnected")} ──\x1b[0m`);
      } catch {
        /* 忽略 */
      }
    } catch (cause) {
      if (!isCurrentRun() || internal.record.state !== "reconnecting") return;
      const reason = cause instanceof Error ? cause.message : String(cause);
      if (attempt >= RECONNECT_MAX_ATTEMPTS) {
        internal.record.state = "closed";
        internal.record.error = deps.t("splitPaneReconnectFailed", { reason });
        clearReconnectState(internal);
        syncPaneRecord(paneId);
      } else {
        internal.record.reconnectAttempt = attempt;
        internal.record.error = reason || deps.t("splitPaneDisconnected");
        schedulePaneReconnect(paneId, false);
      }
    } finally {
      if (reconnectTokens.get(paneId) === token) {
        reconnectTokens.delete(paneId);
        reconnectInFlight.delete(paneId);
      }
    }
  }

  function reconnectPaneNow(paneId: string): void {
    const internal = internals.get(paneId);
    if (!internal || internal.record.mirrored) return;
    if (!internal.record.connectionId || !deps.isSshMode()) return;
    if (internal.record.state === "connected" || internal.record.state === "empty") return;
    clearReconnectTimer(paneId);
    // 手动「立即重连」允许顶掉卡在途中的旧尝试：旧回包令牌失效后会自行关闭刚开的会话。
    reconnectInFlight.delete(paneId);
    reconnectTokens.delete(paneId);
    if (!internal.record.reconnectAttempt || internal.record.state === "closed") {
      internal.record.reconnectAttempt = 1;
    }
    internal.record.state = "reconnecting";
    internal.record.error = deps.t("splitPaneDisconnected");
    delete internal.record.reconnectNextAt;
    syncPaneRecord(paneId);
    void runPaneReconnect(paneId);
  }

  function markPaneClosed(paneId: string, message: string, state?: string): void {
    const internal = internals.get(paneId);
    if (!internal) return;
    if (
      state === "ssh-transport-disconnected" &&
      !internal.record.mirrored &&
      internal.record.connectionId &&
      deps.isSshMode()
    ) {
      // 重连中重复控制帧/用户已 exit 的 closed 窗格都不覆盖既有状态。
      if (internal.record.state === "connected" && !reconnectInFlight.has(paneId)) {
        schedulePaneReconnect(paneId, false);
      }
      return;
    }
    clearReconnectTimer(paneId);
    reconnectInFlight.delete(paneId);
    reconnectTokens.delete(paneId);
    if (maximizedPaneId.value === paneId) maximizedPaneId.value = null;
    internal.record.state = "closed";
    internal.record.error = message || deps.t("splitPaneDisconnected");
    clearReconnectState(internal);
    syncPaneRecord(paneId);
  }

  function isBroadcastMuted(paneId: string): boolean {
    return broadcastMutedIds.value.has(paneId);
  }

  function togglePaneBroadcastMute(paneId: string): void {
    const next = new Set(broadcastMutedIds.value);
    if (next.has(paneId)) next.delete(paneId);
    else next.add(paneId);
    broadcastMutedIds.value = next;
  }

  function setBroadcastInput(enabled: boolean): void {
    broadcastInput.value = enabled;
    if (!enabled) broadcastMutedIds.value = new Set();
  }

  function toggleBroadcastInput(): void {
    setBroadcastInput(!broadcastInput.value);
  }

  function broadcastInputFromMain(
    data: Uint8Array,
    paste?: { payload: string; bracketedPaste: boolean; imitativeTyping?: boolean },
    text?: string,
  ): void {
    if (!broadcastInput.value || !deps.connected() || !deps.isSshMode()) return;
    const fallback = normalizeTerminalInputBytes(data);
    const mainSession = deps.mainSessionId();
    for (const internal of internals.values()) {
      if (internal.record.state !== "connected" || broadcastMutedIds.value.has(internal.record.id)) continue;
      // 旧镜像窗格若正挂载主会话，广播回写会形成主终端重复输入。
      if (mainSession && internal.record.sessionId === mainSession) continue;
      if (paste) {
        dispatchPaneText(
          internal,
          splitPasteWire(
            paste.payload,
            paste.bracketedPaste,
            Boolean(internal.runtime.terminal?.modes?.bracketedPasteMode),
            paste.imitativeTyping === true,
          ),
        );
      } else if (text !== undefined && /[^\x00-\x7f]/.test(text)) {
        dispatchPaneText(internal, text);
      } else {
        deps.enqueueInput(internal.record.sessionId, fallback);
      }
    }
  }

  function handlePaneInput(paneId: string, data: Uint8Array): void {
    const internal = internals.get(paneId);
    if (!internal || internal.record.state !== "connected") return;
    const bytes = normalizeTerminalInputBytes(data);
    deps.enqueueInput(internal.record.sessionId, bytes);
    if (!broadcastInput.value) return;
    const mainSession = deps.mainSessionId();
    for (const target of internals.values()) {
      if (target === internal || target.record.state !== "connected" || broadcastMutedIds.value.has(target.record.id)) continue;
      if (mainSession && target.record.sessionId === mainSession) continue;
      deps.enqueueInput(target.record.sessionId, bytes);
    }
    if (deps.connected() && deps.isSshMode() && mainSession !== internal.record.sessionId) {
      deps.sendInputToMain?.(bytes);
    }
  }

  /** xterm onData 入口：逐键快路径同步发送（含 Enter 单个 \r），多字符/多行片段才走粘贴确认。 */
  function handlePaneDataText(paneId: string, text: string): void {
    const initial = internals.get(paneId);
    if (!initial || initial.record.state !== "connected" || !text) return;
    const initialSessionId = initial.record.sessionId;
    // Enter 键的 onData 是单个 "\r"，不能被 buildPasteConfirmation 误判成多行粘贴。
    if (text.length <= 1 && !/[^\x00-\x7f]/.test(text)) {
      handlePaneInput(paneId, new TextEncoder().encode(text));
      return;
    }
    const confirmation = buildPasteConfirmation(text, { warnOnMultiline: deps.warnOnMultilinePaste?.() ?? true });
    if (!confirmation.required) {
      sendPaneText(paneId, initialSessionId, text);
      return;
    }
    void (async () => {
      if (!deps.confirmRiskyPaste) return;
      let accepted = false;
      try {
        accepted = await deps.confirmRiskyPaste(text);
      } catch {
        accepted = false;
      }
      if (!accepted) return;
      sendPaneText(paneId, initialSessionId, text);
    })();
  }

  async function handlePanePaste(paneId: string, text: string): Promise<void> {
    const internal = internals.get(paneId);
    if (!internal || internal.record.state !== "connected" || !text) return;
    const initialSessionId = internal.record.sessionId;
    const prepared = deps.preparePasteText ? deps.preparePasteText(text) : { payload: text, bracketedPaste: true };
    const payload = prepared.payload;
    if (!payload) return;
    const confirmation = buildPasteConfirmation(payload, { warnOnMultiline: deps.warnOnMultilinePaste?.() ?? true });
    if (confirmation.required) {
      if (!deps.confirmRiskyPaste) return;
      let accepted = false;
      try {
        accepted = await deps.confirmRiskyPaste(payload);
      } catch {
        accepted = false;
      }
      if (!accepted) return;
    }
    if (internals.get(paneId) !== internal || internal.record.state !== "connected" || internal.record.sessionId !== initialSessionId) return;
    const terminal = internal.runtime.terminal;
    const pasted = payload.replace(/\r\n|\r/g, "\n");
    const wireFor = (targetTerminal: SplitPaneRuntime["terminal"]) =>
      splitPasteWire(pasted, prepared.bracketedPaste, Boolean(targetTerminal?.modes?.bracketedPasteMode));
    dispatchPaneText(internal, wireFor(terminal));
    if (broadcastInput.value) {
      const mainSession = deps.mainSessionId();
      for (const target of internals.values()) {
        if (target === internal || target.record.state !== "connected" || broadcastMutedIds.value.has(target.record.id)) continue;
        if (mainSession && target.record.sessionId === mainSession) continue;
        dispatchPaneText(target, wireFor(target.runtime.terminal));
      }
      if (deps.connected() && deps.isSshMode() && mainSession !== internal.record.sessionId) {
        dispatchMainText(splitPasteWire(pasted, prepared.bracketedPaste, deps.mainBracketedPasteMode?.() ?? false));
      }
    }
    terminal?.focus();
  }

  function sendCommandText(text: string, execute = true): number {
    const trimmed = text.trim();
    if (!trimmed) return 0;
    const payload = execute ? `${trimmed}\r` : trimmed;
    const targets: SplitPaneInternal[] = [];
    if (broadcastInput.value) {
      const mainSession = deps.mainSessionId();
      for (const internal of internals.values()) {
        if (internal.record.state === "connected" && !broadcastMutedIds.value.has(internal.record.id) && (!mainSession || internal.record.sessionId !== mainSession)) {
          targets.push(internal);
        }
      }
    } else {
      const active = activePaneId.value ? internals.get(activePaneId.value) : undefined;
      if (active?.record.state === "connected") {
        targets.push(active);
      } else if (!activePaneId.value && deps.sendInputToMain && deps.connected() && deps.isSshMode()) {
        dispatchMainText(payload);
        return 1;
      } else {
        const first = [...internals.values()].find((internal) => internal.record.state === "connected");
        if (first) { activePaneId.value = first.record.id; targets.push(first); }
      }
    }
    for (const target of targets) dispatchPaneText(target, payload);
    let sent = targets.length;
    if (broadcastInput.value && deps.sendInputToMain && deps.connected() && deps.isSshMode()) {
      dispatchMainText(payload);
      sent += 1;
    }
    return sent;
  }

  function setActivePane(paneId: string | null): void {
    activePaneId.value = paneId && internals.has(paneId) ? paneId : null;
  }

  function focusPane(paneId: string | null): void {
    if (!paneId) {
      activePaneId.value = null;
      maximizedPaneId.value = null;
      deps.focusMainTerminal?.();
      return;
    }
    const internal = internals.get(paneId);
    if (!internal) return;
    activePaneId.value = paneId;
    // 焦点切到别的窗格/主终端时退出最大化，避免把键盘焦点留在被隐藏的窗格上。
    if (maximizedPaneId.value && maximizedPaneId.value !== paneId) maximizedPaneId.value = null;
    internal.runtime.terminal?.focus();
  }

  function toggleMaximizePane(paneId: string): void {
    const internal = internals.get(paneId);
    if (!internal) return;
    if (maximizedPaneId.value === paneId) {
      maximizedPaneId.value = null;
      activePaneId.value = paneId;
      internal.runtime.terminal?.focus();
      return;
    }
    maximizedPaneId.value = paneId;
    activePaneId.value = paneId;
    internal.runtime.terminal?.focus();
  }

  /** 修改窗格标题：空标题忽略，超长截断，同步到共享记录供模板/复制使用。 */
  function renamePane(paneId: string, rawTitle: string): boolean {
    const internal = internals.get(paneId);
    const title = typeof rawTitle === "string" ? rawTitle.trim().slice(0, SPLIT_PANE_TITLE_MAX) : "";
    if (!internal || !title) return false;
    if (internal.record.title === title) return true;
    internal.record.title = title;
    syncPaneRecord(paneId);
    return true;
  }

  function cleanupPane(paneId: string): void {
    const wasActive = activePaneId.value === paneId;
    clearReconnectTimer(paneId);
    reconnectInFlight.delete(paneId);
    reconnectTokens.delete(paneId);
    if (maximizedPaneId.value === paneId) maximizedPaneId.value = null;
    if (activePaneId.value === paneId) activePaneId.value = null;
    if (broadcastMutedIds.value.has(paneId)) {
      const next = new Set(broadcastMutedIds.value);
      next.delete(paneId);
      broadcastMutedIds.value = next;
    }
    if (wasActive) {
      // closePane 同步删除窗格后再交接焦点：优先剩余已连接窗格，否则回主终端。
      queueMicrotask(() => {
        if (activePaneId.value !== null) return;
        const next = [...internals.values()].find((item) => item.record.state === "connected");
        focusPane(next ? next.record.id : null);
      });
    }
  }

  function reset(): void {
    for (const timer of reconnectTimers.values()) window.clearTimeout(timer);
    reconnectTimers.clear();
    reconnectInFlight.clear();
    reconnectTokens.clear();
    broadcastInput.value = false;
    broadcastMutedIds.value = new Set();
    maximizedPaneId.value = null;
    activePaneId.value = null;
  }

  /** 清理窗格显示状态（closePane 用；保留会话/路由处理在 useSplitPanes）。 */
  return {
    broadcastInput,
    setBroadcastInput,
    toggleBroadcastInput,
    broadcastInputFromMain,
    isBroadcastMuted,
    togglePaneBroadcastMute,
    maximizedPaneId,
    toggleMaximizePane,
    activePaneId,
    setActivePane,
    focusPane,
    handlePaneInput,
    handlePaneDataText,
    handlePanePaste,
    sendCommandText,
    markPaneClosed,
    reconnectPaneNow,
    renamePane,
    cancelPaneReconnect,
    cleanupPane,
    reset,
  };
}

export type UseSplitPaneExtras = ReturnType<typeof useSplitPaneExtras>;