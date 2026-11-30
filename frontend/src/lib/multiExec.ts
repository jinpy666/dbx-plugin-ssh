// 批量执行的前端纯逻辑（DESIGN_MONITOR_PANEL §14）。
//
// 服务端返回合并输出（SSH exec 通道不区分 stdout/stderr）；这里只做计数、
// 长度校验与展示格式化，危险命令判定与只读门禁全部在服务端。

export interface MultiExecRun {
  connectionId: string;
  success: boolean;
  exitCode?: number;
  output?: string;
  truncated?: boolean;
  durationMs: number;
  error?: string;
  /** 前端占位行：已发起、尚未收到该目标的进度/终态结果。 */
  running?: boolean;
}

export interface MultiExecResult {
  runs: MultiExecRun[];
  stoppedEarly: boolean;
}

export const MULTI_EXEC_COMMAND_LIMIT = 8192;
/** 服务端 targets 上限；前端提前截断，避免整次调用被参数校验拒绝。 */
export const MULTI_EXEC_MAX_TARGETS = 10;

/** 命令长度按 UTF-8 字节计（与服务端一致）。 */
export function commandTooLong(command: string): boolean {
  return new TextEncoder().encode(command).length > MULTI_EXEC_COMMAND_LIMIT;
}

export function summarizeRuns(result: MultiExecResult | null): { ok: number; failed: number } {
  if (!result) return { ok: 0, failed: 0 };
  const settled = result.runs.filter((run) => !run.running);
  const ok = settled.filter((run) => run.success).length;
  return { ok, failed: settled.length - ok };
}

export function formatExecDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}
