// 终端历史面板与批量命令条共享的远程命令历史：
// 内存环形（最新置顶、去重、上限 100 条），localStorage 只持久化非敏感命令。
// 纯函数；localStorage 读写留在调用方。

export const COMMAND_HISTORY_LIMIT = 100;
// 持久化单条命令的最大长度：超长命令多半是一次性脚本片段，重放价值低。
export const PERSISTED_COMMAND_MAX_LENGTH = 200;
// 历史条数可配置（issue #192）：上下界钳制——下限保证面板翻页价值，上限
// 防止宿主 storage 单值膨胀（环是纯内存数组，条目本身另有 200 字符截断）。
export const MIN_COMMAND_HISTORY_LIMIT = 10;
export const MAX_COMMAND_HISTORY_LIMIT = 1000;

/** 归一化用户配置的历史条数：非法/越界回钳到界内，不可解析回默认值。 */
export function sanitizeCommandHistoryLimit(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return COMMAND_HISTORY_LIMIT;
  return Math.min(MAX_COMMAND_HISTORY_LIMIT, Math.max(MIN_COMMAND_HISTORY_LIMIT, Math.trunc(parsed)));
}
// 疑似内嵌凭据的命令不落 localStorage（内存历史仍保留，便于当前会话重放）。
// 收紧版（吸收 dbx-plugin-remotex 0.1.9）：在冒号形态外新增旗标形态
// （--token=xxx、行尾裸词）、authorization/bearer、aws_secret、tskey- 前缀、
// PEM 私钥头、URL 内嵌凭据与 sshpass。
const SECRET_LIKE_PATTERN = /(?:password|passwd|passphrase|token|secret|api[-_]?key|access[-_]?key|private[-_]?key|auth[-_]?key|authorization)\s*[:=]|(?:^|\s)--?(?:password|passwd|token|secret|api[-_]?key|auth[-_]?key)(?:[=\s]|$)|\bauthorization\s*:|\bbearer\s+\S|\baws_secret|\btskey-[\w-]{8,}|-----begin|:\/\/[^\s/:@]+:[^\s/@]+@|\bsshpass\b/i;

/** 记录一条命令：去重后置顶，截断到上限；空命令原样返回等价副本。 */
export function pushCommandHistory(history: string[], command: string, limit = COMMAND_HISTORY_LIMIT): string[] {
  const trimmed = command.trim();
  if (!trimmed) return [...history];
  return [trimmed, ...history.filter((item) => item !== trimmed)].slice(0, limit);
}

/** 该命令是否适合写入 localStorage（非空、不超长、无内嵌凭据痕迹）。 */
export function isPersistableCommand(command: string, maxLength = PERSISTED_COMMAND_MAX_LENGTH): boolean {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > maxLength || /\n|\r/.test(trimmed)) return false;
  return !SECRET_LIKE_PATTERN.test(trimmed);
}

/** ↑↓ 浏览历史：index 为 -1 表示未处于浏览态。向上到顶停住，向下越过最新一条回到回退草稿。 */
export function browseCommandHistory(
  history: string[],
  index: number,
  direction: "up" | "down",
  fallbackDraft = "",
): { index: number; draft: string } {
  if (!history.length) return { index: -1, draft: fallbackDraft };
  if (direction === "up") {
    const next = Math.min(index + 1, history.length - 1);
    return { index: next, draft: history[next] };
  }
  if (index <= 0) return { index: -1, draft: fallbackDraft };
  return { index: index - 1, draft: history[index - 1] };
}

/** 解析 localStorage 读回的历史：只保留合法字符串并按持久化规则过滤、去重、截断。 */
export function sanitizeCommandHistory(raw: unknown, limit = COMMAND_HISTORY_LIMIT): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!isPersistableCommand(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

// —— 远端 shell 历史导入（↑ history 面板的内容补全）——插件自采集的历史只
// 覆盖本插件会话期间敲的命令;面板要与 shell 原生 history 对齐,还需远端
// 历史文件(~/.bash_history / ~/.zsh_history)里的存量记录。ssh/exec 拉取
// tail 输出后,这里做纯解析与合并。

// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）：历史文件时间戳解析与
// tail 截断首部清理。
/**
 * 解析远端历史文件的 tail 文本为命令列表(旧→新)。处理两种格式:
 * - zsh EXTENDED_HISTORY 元数据前缀 `: <ts>:<dur>;`;
 * - 尾反斜杠续行(bash/zsh 历史文件把续行命令存成多行,拼接为一整条;
 *   bash 真实多行命令不带尾反斜杠,会被拆成多条——可接受的近似)。
 */
export function parseShellHistoryText(raw: string): string[] {
  return parseShellHistoryEntries(raw).map((entry) => entry.command);
}

/** 远端历史条目：命令 + 可选执行时刻（毫秒）。历史文件自带的时间戳是面板
 *  「N 分钟前」字段的唯一来源（导入的存量命令没有实时采集时间）。 */
export interface ShellHistoryEntry {
  command: string;
  ts: number | null;
}

/** 解析远端历史文件为带时间戳的条目（旧→新）。支持 zsh EXTENDED_HISTORY
 *  （`: <ts>:<dur>;<cmd>`，秒级）与 bash HISTTIMEFORMAT（命令前的
 *  `#<epoch>` 行）；时间戳只取逻辑首行，续行拼接沿用 bash/zsh 的尾反斜杠
 *  语义。无时间戳的条目 ts = null（面板不渲染相对时间）。 */
export function parseShellHistoryEntries(raw: string): ShellHistoryEntry[] {
  const out: ShellHistoryEntry[] = [];
  let pending = "";
  let pendingTs: number | null = null;
  // bash 时间戳行(`#<epoch>`)先于命令出现:记住它,下一条命令消费后清空。
  let bashTs: number | null = null;
  for (const line of raw.split("\n")) {
    let text = line;
    const zshMeta = /^:\s*(\d+):(\d+);/.exec(text);
    if (zshMeta) {
      text = text.slice(zshMeta[0].length);
      // 秒级 epoch → 毫秒;续行中的元数据不算新条目（防御,正常不会出现）。
      if (!pending) pendingTs = epochSecondsToMs(zshMeta[1]);
    }
    const bashMeta = /^#(\d{9,})$/.exec(text);
    if (bashMeta) {
      bashTs = epochSecondsToMs(bashMeta[1]);
      continue;
    }
    // 反斜杠续行:奇数个尾反斜杠才是续行(偶数个是字面量转义)。
    const trailingBackslashes = /\\+$/.exec(text)?.[0].length ?? 0;
    if (trailingBackslashes % 2 === 1) {
      if (!pending) pendingTs = pendingTs ?? bashTs ?? null;
      bashTs = null;
      pending += text.slice(0, -1);
      continue;
    }
    if (!pending) pendingTs = pendingTs ?? bashTs ?? null;
    bashTs = null;
    pending += text;
    const joined = pending.trim();
    if (joined) out.push({ command: joined, ts: pendingTs });
    pending = "";
    pendingTs = null;
  }
  const tail = pending.trim();
  if (tail) out.push({ command: tail, ts: pendingTs });
  return out;
}

/** 秒级 epoch → 毫秒;非法/非正数返回 null（面板按「无时间」处理）。 */
function epochSecondsToMs(seconds: string): number | null {
  const parsed = Number.parseInt(seconds, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed * 1000;
}

/**
 * 把远端历史(旧→新)合并进命令环(最新在前):环里已有的命令不动,
 * 新增的按新旧插在环尾(更旧端),整体截断到上限。逐条过持久化过滤
 * (凭据/超长拒收),保证合并结果可直接持久化。
 */
export function mergeShellHistory(current: string[], shellLines: readonly (string)[], limit = COMMAND_HISTORY_LIMIT): string[] {
  return mergeShellHistoryEntries(
    current,
    shellLines.map((command) => ({ command, ts: null })),
    limit,
  ).commands;
}

/** 带时间戳的远端历史合并：命令环与「命令 → 执行时刻」映射同步产出。时间戳
 *  只落在仍存续于环内的条目上（截断掉的不留孤儿），且调用方应保留已有的
 *  实时采集时间（远端历史是存量，实时值更新）。 */
export function mergeShellHistoryEntries(
  current: readonly string[],
  entries: readonly ShellHistoryEntry[],
  limit = COMMAND_HISTORY_LIMIT,
): { commands: string[]; times: Record<string, number> } {
  const seen = new Set(current);
  const extra: ShellHistoryEntry[] = [];
  const importedTimes: Record<string, number> = {};
  for (const entry of entries) {
    const trimmed = entry.command.trim();
    if (!trimmed || !isPersistableCommand(trimmed)) continue;
    if (typeof entry.ts === "number" && Number.isFinite(entry.ts) && entry.ts > 0) importedTimes[trimmed] = entry.ts;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    extra.push({ command: trimmed, ts: entry.ts });
  }
  extra.reverse();
  const commands = [...current, ...extra.map((entry) => entry.command)].slice(0, limit);
  const kept = new Set(commands);
  const times: Record<string, number> = {};
  for (const [command, ts] of Object.entries(importedTimes)) {
    if (kept.has(command)) times[command] = ts;
  }
  return { commands, times };
}

/** 远端历史 tail 截断后的首部清理（调用方只在取满上限+1 行时使用）：tail 按
 *  物理行截取，首行虽是完整物理行，却可能是被截断的多行命令的中段。先丢首行
 *  （旧行为，避免把半条命令当完整命令导入）；若首行以奇数反斜杠续行，则同一
 *  逻辑命令的后续物理行一并丢弃——它们单独看像合法命令，实际只是参数片段。 */
export function stripTruncatedShellHead(lines: readonly string[]): string[] {
  if (!lines.length) return [];
  const continues = (/\\+$/.exec(lines[0])?.[0].length ?? 0) % 2 === 1;
  const out = lines.slice(1);
  if (!continues) return out;
  while (out.length) {
    const line = out.shift() as string;
    if ((/\\+$/.exec(line)?.[0].length ?? 0) % 2 === 0) break;
  }
  return out;
}

// —— 按作用域分桶（scope = 连接 id；本地/串口终端固定桶）——多终端（多连接）
// 各占一桶，↑ 面板/建议/ghost/命令弹窗只读当前作用域，历史不再互串。存储键
// 保持单键（宿主 storage 无列键、按连接动态键不可声明，同 ssh-docker-engine
// 先例），值内分桶；旧版全局环（裸 string[]）一次性迁入 legacyScope 桶
// （升级不丢档），SSH 连接随后以各自 shell 历史文件回填，来源回到终端本身。

export interface CommandHistoryBucketOptions {
  /** 旧版全局环（升级前档）的迁入目标桶。 */
  legacyScope: string;
}

export type CommandHistoryBuckets = Record<string, string[]>;

/** 解析分桶历史档：逐桶 sanitize；旧档（裸数组）整体迁入 legacyScope。 */
export function sanitizeCommandHistoryBuckets(raw: unknown, options: CommandHistoryBucketOptions, limit = COMMAND_HISTORY_LIMIT): CommandHistoryBuckets {
  if (Array.isArray(raw)) {
    const legacy = sanitizeCommandHistory(raw, limit);
    return legacy.length && options.legacyScope ? { [options.legacyScope]: legacy } : {};
  }
  if (!raw || typeof raw !== "object") return {};
  const out: CommandHistoryBuckets = {};
  for (const [scope, bucket] of Object.entries(raw)) {
    if (!scope.trim()) continue;
    const rows = sanitizeCommandHistory(bucket, limit);
    if (rows.length) out[scope] = rows;
  }
  return out;
}

/** 持久化前逐桶过滤（凭据/超长/多行拒收）并丢弃空桶。 */
export function persistableCommandHistoryBuckets(buckets: Readonly<CommandHistoryBuckets>): CommandHistoryBuckets {
  const out: CommandHistoryBuckets = {};
  for (const [scope, bucket] of Object.entries(buckets)) {
    if (!scope.trim()) continue;
    const rows = bucket.filter((command) => isPersistableCommand(command));
    if (rows.length) out[scope] = rows;
  }
  return out;
}

/** 条数收紧时逐桶裁到新上限（最新在前，裁掉的是最旧的尾部），空桶丢弃。 */
export function trimCommandHistoryBuckets(buckets: Readonly<CommandHistoryBuckets>, limit: number): CommandHistoryBuckets {
  const out: CommandHistoryBuckets = {};
  for (const [scope, bucket] of Object.entries(buckets)) {
    if (!scope.trim()) continue;
    const rows = bucket.slice(0, limit);
    if (rows.length) out[scope] = rows;
  }
  return out;
}

// —— 命令使用频次（吸收 dbx-plugin-remotex 0.1.9，对标 motty Entry.Count）：
// 按作用域分桶存储，历史面板 ×N 徽标与建议排序共用。wire 形态与时间映射
// 一致（条目数组），容量跟命令环上限走。

export type HistoryCountsBuckets = Record<string, Record<string, number>>;
export type HistoryCountsWireBuckets = Record<string, Array<{ c: string; n: number }>>;

export function sanitizeHistoryCounts(raw: unknown, limit = COMMAND_HISTORY_LIMIT): Record<string, number> {
  if (!Array.isArray(raw)) return {};
  const rows: Array<[string, number]> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { c, n } = item as { c?: unknown; n?: unknown };
    if (typeof c !== "string" || !c.trim()) continue;
    if (typeof n !== "number" || !Number.isFinite(n) || n < 1) continue;
    rows.push([c.trim(), Math.floor(n)]);
  }
  // 保留次数最高的 limit 条（旧数组顺序不代表频次）。
  rows.sort((a, b) => b[1] - a[1]);
  const out: Record<string, number> = {};
  for (const [command, count] of rows.slice(0, Math.max(0, limit))) out[command] = count;
  return out;
}

export function recordHistoryCount(counts: Readonly<Record<string, number>>, command: string): Record<string, number> {
  const trimmed = command.trim();
  if (!trimmed) return { ...counts };
  return { ...counts, [trimmed]: (counts[trimmed] ?? 0) + 1 };
}

export function sanitizeHistoryCountsBuckets(raw: unknown, options: CommandHistoryBucketOptions, limit = COMMAND_HISTORY_LIMIT): HistoryCountsBuckets {
  if (Array.isArray(raw)) {
    const legacy = sanitizeHistoryCounts(raw, limit);
    return Object.keys(legacy).length && options.legacyScope ? { [options.legacyScope]: legacy } : {};
  }
  if (!raw || typeof raw !== "object") return {};
  const out: HistoryCountsBuckets = {};
  for (const [scope, bucket] of Object.entries(raw)) {
    if (!scope.trim()) continue;
    const rows = sanitizeHistoryCounts(bucket, limit);
    if (Object.keys(rows).length) out[scope] = rows;
  }
  return out;
}

export function pruneHistoryCountsBuckets(counts: Readonly<HistoryCountsBuckets>, rings: Readonly<Record<string, readonly string[]>>): HistoryCountsWireBuckets {
  const out: HistoryCountsWireBuckets = {};
  for (const [scope, bucket] of Object.entries(counts)) {
    const live = new Set(rings[scope] ?? []);
    const rows = Object.entries(bucket)
      .filter(([command]) => live.has(command))
      .map(([c, n]) => ({ c, n }));
    if (rows.length) out[scope] = rows;
  }
  return out;
}

export function trimHistoryCountsBuckets(counts: Readonly<HistoryCountsBuckets>, rings: Readonly<Record<string, readonly string[]>>): HistoryCountsBuckets {
  const out: HistoryCountsBuckets = {};
  for (const [scope, bucket] of Object.entries(counts)) {
    const live = new Set(rings[scope] ?? []);
    const rows: Record<string, number> = {};
    for (const [command, n] of Object.entries(bucket)) {
      if (live.has(command)) rows[command] = n;
    }
    if (Object.keys(rows).length) out[scope] = rows;
  }
  return out;
}
