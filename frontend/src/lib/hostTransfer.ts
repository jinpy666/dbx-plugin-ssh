// 跨主机互传的前端纯逻辑（DESIGN_MONITOR_PANEL §13.5）。
//
// 协议字段与 docs/PROTOCOL.zh-CN.md「sftp/relay/*」一致；这里只做表单校验、
// 路径拼接、任务合并与进度换算，RPC 编排在 composables/useMonitorTransfer。

export type RelayStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "cancelling" | "unknown";
export type RelayKind = "file" | "dir";

export interface RelayTask {
  taskId: string;
  kind: RelayKind;
  sourceConnectionId: string;
  targetConnectionId: string;
  sourcePath: string;
  targetDir: string;
  fileName: string;
  size: number;
  transferred: number;
  status: RelayStatus;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  files?: number;
  dirs?: number;
  failed?: Array<{ path: string; error: string }>;
}

export interface RelayStartInput {
  sourceConnectionId: string;
  sourcePath: string;
  targetConnectionId: string;
  targetDir: string;
  overwrite?: boolean;
}

export interface RelayStartResult {
  taskId: string;
  kind: RelayKind;
  files: number;
  dirs: number;
  totalBytes: number;
}

/** 表单错误返回 i18n 键；合法返回 null。 */
export function relayPlanError(input: RelayStartInput): string | null {
  if (!input.sourceConnectionId) return "monitor.transferSourceRequired";
  if (!input.sourcePath.trim()) return "monitor.transferSourcePathRequired";
  if (!input.targetConnectionId) return "monitor.transferTargetRequired";
  if (!input.targetDir.trim()) return "monitor.transferTargetDirRequired";
  if (input.sourceConnectionId === input.targetConnectionId) return "monitor.transferSameHost";
  if (input.sourcePath.trim() === "/") return "monitor.transferSourcePathRequired";
  if (!input.sourcePath.trim().startsWith("/")) return "monitor.transferAbsolutePath";
  if (!input.targetDir.trim().startsWith("/")) return "monitor.transferAbsolutePath";
  if (input.sourcePath.trim().split("/").includes("..")) return "monitor.transferRelativeSegments";
  if (input.targetDir.trim().split("/").includes("..")) return "monitor.transferRelativeSegments";
  return null;
}

/** POSIX 远端路径拼接：去重斜杠，保留根。 */
export function joinRemotePath(dir: string, name: string): string {
  const base = dir.trim().replace(/\/+$/, "") || "/";
  const clean = name.replace(/^\/+/, "");
  return base === "/" ? `/${clean}` : `${base}/${clean}`;
}

export function isTerminalRelayStatus(status: RelayStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/**
 * 按 taskId 合并任务：终态永不被旧的 running 覆盖；新任务按 startedAt 新→旧。
 * 返回新数组，便于 Vue 触发更新。
 */
export function mergeRelayTasks(current: readonly RelayTask[], incoming: readonly RelayTask[]): RelayTask[] {
  const byId = new Map(current.map((task) => [task.taskId, task]));
  for (const task of incoming) {
    const previous = byId.get(task.taskId);
    if (previous && isTerminalRelayStatus(previous.status) && !isTerminalRelayStatus(task.status)) continue;
    byId.set(task.taskId, task);
  }
  return [...byId.values()].sort((left, right) => right.startedAt - left.startedAt);
}

/**
 * 进度事件合并：事件只带少量字段（taskId/status/transferred/...），不得覆盖
 * 列表行已有的 sourcePath 等；新任务先落一条占位行，随后 list 轮询补齐。
 */
export function applyRelayProgress(
  current: readonly RelayTask[],
  progress: Partial<RelayTask> & { taskId: string },
): RelayTask[] {
  const index = current.findIndex((task) => task.taskId === progress.taskId);
  if (index === -1) {
    return mergeRelayTasks(current, [{
      taskId: progress.taskId,
      kind: progress.kind === "dir" ? "dir" : "file",
      sourceConnectionId: progress.sourceConnectionId ?? "",
      targetConnectionId: progress.targetConnectionId ?? "",
      sourcePath: "",
      targetDir: "",
      fileName: progress.fileName ?? "",
      size: progress.size ?? 0,
      transferred: progress.transferred ?? 0,
      status: progress.status ?? "running",
      startedAt: progress.startedAt ?? Date.now(),
    }]);
  }
  const existing = current[index];
  // 终态后到达的旧 running 事件不能把任务重新打开。
  if (isTerminalRelayStatus(existing.status) && !isTerminalRelayStatus(progress.status ?? existing.status)) {
    return [...current];
  }
  // 事件里的 `kind` 是任务族标识（"relay"），行里的 `kind` 是源对象类型
  // （"file"/"dir"）；只有后者能覆盖，否则会把 RelayTask.kind 污染成 "relay"。
  const { kind, ...rest } = progress;
  const merged = [...current];
  merged[index] = {
    ...existing,
    ...rest,
    kind: kind === "file" || kind === "dir" ? kind : existing.kind,
  };
  return merged;
}

/** 进度百分比（0..100）；总大小未知返回 null。 */
export function relayPercent(task: Pick<RelayTask, "size" | "transferred">): number | null {
  if (!Number.isFinite(task.size) || task.size <= 0) return null;
  return Math.min(100, Math.max(0, (task.transferred / task.size) * 100));
}

export interface RelayRateSample {
  transferred: number;
  at: number;
}

/**
 * 相邻两次采样的平均速率（bytes/s）。无前值、时钟未前进或字节数回退
 * （重试/新任务复用 taskId）时返回 0，避免把重置算成负速度。
 */
export function relaySpeed(previous: RelayRateSample | undefined, transferred: number, now: number): number {
  if (!previous) return 0;
  const elapsedSeconds = (now - previous.at) / 1000;
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) return 0;
  const delta = transferred - previous.transferred;
  if (!Number.isFinite(delta) || delta <= 0) return 0;
  return delta / elapsedSeconds;
}

/** 速率展示（复用字节单位）；未知/零速率返回空串，调用侧隐藏。 */
export function formatRelaySpeed(bytesPerSec: number | undefined): string {
  if (!bytesPerSec || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  return `${formatRelayBytes(bytesPerSec)}/s`;
}

/** 字节数 → 可读值（1 位小数）。 */
export function formatRelayBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}
