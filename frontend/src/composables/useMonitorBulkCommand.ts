// 多主机批量执行编排（DESIGN_MONITOR_PANEL §14）：命令/目标/确认态 + RPC。
//
// 前端不做危险命令判定（服务端 `multi_exec::command_gate` 是唯一权威）；
// 这里只负责长度上限、空态与结果落地。
import { computed, ref } from "vue";
import {
  MULTI_EXEC_MAX_TARGETS,
  commandTooLong,
  type MultiExecResult,
  type MultiExecRun,
} from "../lib/multiExec";
import { randomUUID } from "../lib/uuid";

interface BulkCommandApi {
  invoke(method: string, params?: unknown): Promise<unknown>;
  /** 逐目标进度事件；旧宿主缺省时退化为聚合 RPC 一次性返回。 */
  onEvent?(listener: (event: unknown) => void): () => void;
}

interface RunProgressEvent {
  method?: string;
  params?: { requestId?: string; run?: MultiExecRun };
}

function newRequestId(): string {
  // 非安全上下文（局域网 HTTP）下 crypto.randomUUID 缺失，走统一的 uuid shim。
  return randomUUID();
}

export function useMonitorBulkCommand(options: {
  api: BulkCommandApi;
  t: (key: string) => string;
}) {
  const targetIds = ref<string[]>([]);
  const command = ref("");
  const confirmDestructive = ref(false);
  const running = ref(false);
  const result = ref<MultiExecResult | null>(null);
  const lastError = ref("");
  let activeRequestId: string | null = null;

  const tooLong = computed(() => commandTooLong(command.value));
  const canRun = computed(
    () =>
      targetIds.value.length > 0 &&
      command.value.trim().length > 0 &&
      !tooLong.value &&
      !running.value,
  );

  function setTargets(ids: readonly string[]): void {
    targetIds.value = [...ids].slice(0, MULTI_EXEC_MAX_TARGETS);
  }

  function removeTarget(id: string): void {
    targetIds.value = targetIds.value.filter((candidate) => candidate !== id);
  }

  /** 聚合 RPC 返回前先按 requestId 落到同一结果表，完成一台显示一台。 */
  function handleProgress(raw: unknown): void {
    const event = raw as RunProgressEvent;
    if (event?.method !== "ssh/multi-exec/progress") return;
    const payload = event.params;
    const run = payload?.run;
    if (!run || !activeRequestId || payload?.requestId !== activeRequestId) return;
    const runs = [...(result.value?.runs ?? [])];
    const index = runs.findIndex((entry) => entry.connectionId === run.connectionId);
    if (index >= 0) runs[index] = run;
    else runs.push(run);
    result.value = { runs, stoppedEarly: result.value?.stoppedEarly ?? false };
  }

  async function run(): Promise<void> {
    if (!canRun.value) return;
    running.value = true;
    lastError.value = "";
    // 先铺占位行：目标一发起就可见，收到进度/终态再逐行替换。
    result.value = {
      runs: targetIds.value.map((connectionId) => ({
        connectionId,
        success: false,
        durationMs: 0,
        running: true,
      })),
      stoppedEarly: false,
    };
    const requestId = newRequestId();
    activeRequestId = requestId;
    const unsubscribe = options.api.onEvent?.(handleProgress) ?? null;
    try {
      const final = (await options.api.invoke("ssh/multi-exec", {
        targets: targetIds.value,
        command: command.value.trim(),
        confirmDestructive: confirmDestructive.value,
        parallel: 2,
        timeoutSecs: 30,
        requestId,
      })) as MultiExecResult;
      // 终态以聚合结果为准；之后到达的迟到事件不再改写。
      activeRequestId = null;
      result.value = final;
    } catch (error) {
      // 整次调用失败（参数/传输错误）时占位行没有意义，清掉交给错误提示。
      result.value = null;
      lastError.value =
        error instanceof Error
          ? error.message
          : String((error as { message?: unknown })?.message ?? error);
    } finally {
      activeRequestId = null;
      unsubscribe?.();
      running.value = false;
    }
  }

  function reset(): void {
    result.value = null;
    lastError.value = "";
    confirmDestructive.value = false;
  }

  return {
    targetIds,
    command,
    confirmDestructive,
    running,
    result,
    lastError,
    tooLong,
    canRun,
    setTargets,
    removeTarget,
    run,
    reset,
  };
}
