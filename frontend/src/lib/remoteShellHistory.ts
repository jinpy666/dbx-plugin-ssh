// 远端 shell 历史导入的纯逻辑（连接建立/打开面板时经 ssh/exec 拉取 ~/.bash_history /
// ~/.zsh_history / ~/.zhistory）：tail 多取一行丢掉截断半条、解析时间戳、按作用域
// 合并命令环与时间映射并判定是否需要落盘；App.vue 只做 RPC 与桶写入接线。
// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）。
import {
  mergeShellHistoryEntries,
  parseShellHistoryEntries,
  stripTruncatedShellHead,
  type ShellHistoryEntry,
} from "./commandHistory";

/** 单次拉取的物理行上限：多取一行再丢首行（见 stripTruncatedShellHead）。 */
export const REMOTE_HISTORY_FETCH_LIMIT = 500;

/** 远端拉取命令：HISTFILE 优先，回落 bash/zsh 固定文件名；兼容 BusyBox tail。 */
export function remoteShellHistoryFetchCommand(): string {
  return `for f in "$HISTFILE" ~/.bash_history ~/.zsh_history ~/.zhistory; do [ -f "$f" ] && { tail -n ${REMOTE_HISTORY_FETCH_LIMIT + 1} "$f"; break; }; done`;
}

export interface RemoteShellHistoryMergeInput {
  /** ssh/exec 返回的 tail 输出原文。 */
  output: string;
  /** 命令环容量（设置可配 10..1000）。 */
  limit: number;
  /** 发起导入时锁定的作用域桶内现有命令环（最新在前）。 */
  currentCommands: readonly string[];
  /** 该作用域现有「命令 → 执行时刻」映射。 */
  currentTimes: Readonly<Record<string, number>>;
  /** 当前时刻（测试可注入）；用于拒绝远端时钟显著超前的条目。 */
  now?: number;
}

export interface RemoteShellHistoryMergeResult {
  entries: ShellHistoryEntry[];
  commands: string[];
  times: Record<string, number>;
  ringChanged: boolean;
  timesChanged: boolean;
}

/**
 * 解析远端输出并合并到该作用域的命令环/时间映射。返回 null 表示没有可导入
 * 条目（调用方按失败处理允许重试）。时间戳取较新的执行时刻（同一命令可能在
 * 其他 shell 更晚执行过），但拒绝超前本地时钟 60 秒以上的远端值（会让面板
 * 相对时间永远显示为「无」）。环满时合并只换条目、长度不变，逐项比对判定
 * 是否要落盘。
 */
export function prepareRemoteShellHistoryMerge(input: RemoteShellHistoryMergeInput): RemoteShellHistoryMergeResult | null {
  const rawLines = input.output.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const lines = rawLines.length > REMOTE_HISTORY_FETCH_LIMIT ? stripTruncatedShellHead(rawLines) : rawLines;
  const entries = parseShellHistoryEntries(lines.join("\n"));
  if (!entries.length) return null;
  const merged = mergeShellHistoryEntries(input.currentCommands, entries, input.limit);
  const now = input.now ?? Date.now();
  const nextTimes = { ...input.currentTimes };
  let timesChanged = false;
  for (const [entryCommand, ts] of Object.entries(merged.times)) {
    if (ts > now + 60_000) continue;
    const previous = nextTimes[entryCommand];
    if (previous === undefined || ts > previous) {
      nextTimes[entryCommand] = ts;
      timesChanged = true;
    }
  }
  const ringChanged =
    merged.commands.length !== input.currentCommands.length ||
    merged.commands.some((command, index) => command !== input.currentCommands[index]);
  return { entries, commands: merged.commands, times: nextTimes, ringChanged, timesChanged };
}
