// 跨主机互传编排（DESIGN_MONITOR_PANEL §13.5）：RPC + 事件 + 轮询兜底。
//
// 事件只做加速：`sftp/relay/list` 的 2s 轮询是状态真相，事件丢失/乱序不会
// 让任务卡在 running。面板关闭不影响 sidecar 任务。
import { ref } from "vue";
import {
  applyRelayProgress,
  isTerminalRelayStatus,
  mergeRelayTasks,
  relaySpeed,
  type RelayRateSample,
  type RelayStartInput,
  type RelayStartResult,
  type RelayTask,
} from "../lib/hostTransfer";
import type { MonitorTimers } from "../lib/monitorProtocol";
import { pickFileTransferHistory, type TransferHistoryEntry } from "../lib/transferHistory";

interface RelayEvent {
  method?: string;
  params?: Record<string, unknown>;
}

interface TransferApi {
  invoke(method: string, params?: unknown): Promise<unknown>;
  /** 真桥同时投递后端事件与环境事件；这里只关心 method/params，其余忽略。 */
  onEvent?(listener: (event: unknown) => void): () => void;
}

const defaultTimers: MonitorTimers = {
  set: (handler, timeoutMs) => window.setInterval(() => void handler(), timeoutMs),
  clear: (handle) => window.clearInterval(handle as number),
};

/** 空闲轮询降频：所有任务已终态时每 N 拍才真正请求一次（2s → 10s）。 */
const IDLE_POLL_DIVISOR = 5;

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

export function useMonitorTransfer(options: {
  api: TransferApi;
  t: (key: string) => string;
  timers?: MonitorTimers;
  pollMs?: number;
  /** 可注入时钟（测试用）；默认 Date.now。 */
  now?: () => number;
}) {
  const timers = options.timers ?? defaultTimers;
  const pollMs = options.pollMs ?? 2000;
  const clock = options.now ?? Date.now;
  const tasks = ref<RelayTask[]>([]);
  const history = ref<RelayTask[]>([]);
  const speeds = ref<Record<string, number>>({});
  const fileHistory = ref<TransferHistoryEntry[]>([]);
  const busy = ref(false);
  const lastError = ref("");
  const lastSamples = new Map<string, RelayRateSample>();
  let timer: unknown = null;
  let unsubscribe: (() => void) | null = null;
  let idleTicks = 0;

  /** 采样两拍之间的平均速率；终态任务立即停止展示速率。 */
  function updateSpeeds(): void {
    const now = clock();
    const next: Record<string, number> = {};
    for (const task of tasks.value) {
      if (isTerminalRelayStatus(task.status)) {
        lastSamples.delete(task.taskId);
        continue;
      }
      const speed = relaySpeed(lastSamples.get(task.taskId), task.transferred, now);
      // 只在轮询里采样：事件只刷新进度，避免同一时刻重复采样把速率清零。
      if (speed > 0) next[task.taskId] = speed;
      lastSamples.set(task.taskId, { transferred: task.transferred, at: now });
    }
    speeds.value = next;
  }

  async function refresh(): Promise<void> {
    try {
      const listed = (await options.api.invoke("sftp/relay/list")) as { tasks?: RelayTask[] } | null;
      const incoming = listed?.tasks ?? [];
      const known = new Set(incoming.map((task) => task.taskId));
      // list 是状态真相：sidecar 重启后本地仍挂着的 running 任务不再被后端
      // 认识，必须剪掉，否则会永久停在进行中（历史区会显示它已中断）。
      tasks.value = mergeRelayTasks(tasks.value, incoming).filter(
        (task) => known.has(task.taskId) || isTerminalRelayStatus(task.status),
      );
      updateSpeeds();
    } catch {
      // 轮询失败静默；下一拍重试。
    }
  }

  /** 上传/下载历史（只读分区）：旧宿主没有该方法时静默留空。 */
  async function loadFileHistory(): Promise<void> {
    try {
      const listed = (await options.api.invoke("sftp/transfer/history", { limit: 50 })) as { tasks?: unknown } | null;
      const known = new Set([...tasks.value, ...history.value].map((task) => task.taskId));
      fileHistory.value = pickFileTransferHistory(listed?.tasks, known, 20);
    } catch {
      fileHistory.value = [];
    }
  }

  async function loadHistory(): Promise<void> {
    try {
      const listed = (await options.api.invoke("sftp/relay/history", { limit: 50 })) as { tasks?: RelayTask[] } | null;
      history.value = listed?.tasks ?? [];
    } catch {
      // 历史是 UX 数据，失败不冒泡。
    }
    await loadFileHistory();
  }

  async function startRelay(input: RelayStartInput): Promise<RelayStartResult | null> {
    if (busy.value) return null;
    busy.value = true;
    lastError.value = "";
    try {
      const result = (await options.api.invoke("sftp/relay/start", input)) as RelayStartResult;
      await refresh();
      await loadHistory();
      return result;
    } catch (error) {
      lastError.value = errorMessage(error) || options.t("monitor.transferStartFailed");
      return null;
    } finally {
      busy.value = false;
    }
  }

  async function cancel(taskId: string): Promise<void> {
    try {
      await options.api.invoke("sftp/relay/cancel", { taskId });
      await refresh();
    } catch (error) {
      lastError.value = errorMessage(error) || options.t("monitor.transferCancelFailed");
    }
  }

  async function retry(task: RelayTask): Promise<RelayStartResult | null> {
    return startRelay({
      sourceConnectionId: task.sourceConnectionId,
      sourcePath: task.sourcePath,
      targetConnectionId: task.targetConnectionId,
      targetDir: task.targetDir,
      overwrite: true,
    });
  }

  function handleEvent(raw: unknown): void {
    const event = raw as RelayEvent;
    if (event?.method !== "sftp/transfer/progress") return;
    const payload = event.params;
    if (!payload || payload.kind !== "relay" || typeof payload.taskId !== "string") return;
    tasks.value = applyRelayProgress(tasks.value, payload as Partial<RelayTask> & { taskId: string });
  }

  /** 定时拍：有进行中任务时每拍请求；全部终态时降频，仍保留兜底。 */
  function tick(): void {
    if (tasks.value.length > 0 && tasks.value.every((task) => isTerminalRelayStatus(task.status))) {
      idleTicks += 1;
      if (idleTicks % IDLE_POLL_DIVISOR !== 0) return;
    } else {
      idleTicks = 0;
    }
    void refresh();
  }

  function startPolling(): void {
    if (timer !== null) return;
    idleTicks = 0;
    unsubscribe = options.api.onEvent?.(handleEvent) ?? null;
    timer = timers.set(tick, pollMs);
    void refresh();
  }

  /** 传输中心关闭时停掉 2s 轮询与事件订阅；重新打开再 startPolling。 */
  function stopPolling(): void {
    if (timer !== null) {
      timers.clear(timer);
      timer = null;
    }
    unsubscribe?.();
    unsubscribe = null;
  }

  function dispose(): void {
    stopPolling();
  }

  return {
    tasks,
    history,
    speeds,
    fileHistory,
    busy,
    lastError,
    refresh,
    loadHistory,
    loadFileHistory,
    startRelay,
    cancel,
    retry,
    startPolling,
    stopPolling,
    dispose,
  };
}
