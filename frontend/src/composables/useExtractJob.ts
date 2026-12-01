import { ref } from "vue";

/** 远端解包作业（sftp/extract）的前端侧：整包上传车道与右键「解压」共用。
 *
 * 后端把解包拆成「列档 → 解包」两段，每 ~2 s 发一条 `sftp/extract/progress`
 * 心跳（已读归档字节数 / 归档大小；服务器无 /proc 时字节未知，只有「仍在
 * 运行」）；超时判据是「无进展」而不是总时长。本模块只做三件事：
 * 1) 生成 execId 并登记为当前作业，让进度事件能对上号；
 * 2) 暴露 `extractProgress` 给传输面板卡片；
 * 3) `cancelExtractJob` 经 `ssh/exec/cancel` 取消——远端脚本在下一次心跳察觉
 *    管道断开后自行杀 tar 并清暂存。
 * 模块级单例：同一时刻只有一个解包作业（整包车道串行，右键解压受 archiveBusy 约束）。 */

export type ExtractPhase = "listing" | "extracting" | "finalizing";

export interface ExtractProgress {
  execId: string;
  phase: ExtractPhase;
  /** 已读归档字节；服务器没有 /proc 时为 undefined（只显示「进行中」）。 */
  doneBytes?: number;
  totalBytes?: number;
  elapsedMs: number;
}

export interface ExtractResult {
  mode: "staged" | "direct";
  entries: number;
}

export const extractProgress = ref<ExtractProgress | undefined>();

let active: { execId: string; cancelRequested: boolean } | undefined;

/** 用户主动取消产生的错误：调用方据此清暂存归档并给「已取消」提示，而不是报错。 */
export class ExtractCancelledError extends Error {
  constructor() {
    super("extract cancelled");
    this.name = "ExtractCancelledError";
  }
}

function num(value: unknown): number | undefined {
  const parsed = Number(value);
  return value !== null && value !== undefined && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function extractPercent(progress: ExtractProgress): number | undefined {
  if (progress.doneBytes === undefined || !progress.totalBytes) return undefined;
  return Math.min(100, Math.floor((progress.doneBytes / progress.totalBytes) * 100));
}

/** `sftp/extract/progress` 事件入口（App.vue 的事件分派转发到这里）。 */
export function applyExtractProgress(params: Record<string, unknown>): void {
  if (!active || String(params.execId || "") !== active.execId) return;
  const phase = params.phase === "finalizing" || params.phase === "extracting" ? params.phase : "listing";
  extractProgress.value = {
    execId: active.execId,
    phase,
    doneBytes: num(params.doneBytes),
    totalBytes: num(params.totalBytes),
    elapsedMs: num(params.elapsedMs) ?? 0,
  };
}

function newExecId(): string {
  return `extract-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
}

/** 无总时长上限：作业按「无进展」由后端判停；这里的宿主调用超时只是兜底上界。 */
const EXTRACT_INVOKE_TIMEOUT_MS = 12 * 60 * 60 * 1000;

export async function runExtract(args: {
  sessionId: string;
  archivePath: string;
  destinationPath: string;
  overwrite: boolean;
  sudo?: boolean;
  archiveSize?: number;
}): Promise<ExtractResult> {
  const execId = newExecId();
  active = { execId, cancelRequested: false };
  extractProgress.value = { execId, phase: "listing", totalBytes: args.archiveSize, elapsedMs: 0 };
  try {
    const result = (await window.dbxPlugin.invoke(
      "sftp/extract",
      {
        sessionId: args.sessionId,
        archivePath: args.archivePath,
        destinationPath: args.destinationPath,
        overwrite: args.overwrite,
        ...(args.sudo ? { sudo: true } : {}),
        ...(args.archiveSize !== undefined ? { archiveSize: args.archiveSize } : {}),
        execId,
      },
      { timeoutMs: EXTRACT_INVOKE_TIMEOUT_MS },
    )) as { mode?: string; entries?: number } | undefined;
    return { mode: result?.mode === "staged" ? "staged" : "direct", entries: Number(result?.entries ?? 0) };
  } catch (cause) {
    // 取消请求在途时的失败即「已取消」。取消落在列档与解包两段之间的毫秒级空档
    // 会丢失（后端没有在途 exec 可取消），作业则会正常完成——此时走成功分支。
    if (active?.cancelRequested) throw new ExtractCancelledError();
    throw cause;
  } finally {
    active = undefined;
    extractProgress.value = undefined;
  }
}

export async function cancelExtractJob(): Promise<void> {
  const job = active;
  if (!job || job.cancelRequested) return;
  job.cancelRequested = true;
  await window.dbxPlugin.invoke("ssh/exec/cancel", { execId: job.execId }).catch(() => undefined);
}

/** 仅测试用：复位模块级状态。 */
export function resetExtractJobForTest(): void {
  active = undefined;
  extractProgress.value = undefined;
}
