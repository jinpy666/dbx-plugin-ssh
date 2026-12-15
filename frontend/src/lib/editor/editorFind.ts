// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
// 编辑器查找/替换纯逻辑：匹配由文档文本 + RegExp 计算，避免依赖
// @codemirror/search 的 UI 和额外依赖。组件侧只做状态与事件接线。

export interface FindOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  useRegex: boolean;
}

export interface FindMatchRange {
  from: number;
  to: number;
}

export interface FindSelection {
  from: number;
  to: number;
  head: number;
}

export interface CollectFindMatchesResult {
  matches: FindMatchRange[];
  invalidRegex: boolean;
}

export const MAX_FIND_MATCHES = 10_000;

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 查询串 → 正则源；空查询返回 null；全字匹配套 `\b(?:...)\b`。 */
export function findPatternSource(query: string, options: Pick<FindOptions, "wholeWord" | "useRegex">): string | null {
  if (!query) return null;
  const source = options.useRegex ? query : escapeRegExp(query);
  return options.wholeWord ? `\\b(?:${source})\\b` : source;
}

/** 查询串 → 全局正则（非法正则返回 null）。 */
export function buildFindPattern(query: string, options: FindOptions): RegExp | null {
  const source = findPatternSource(query, options);
  if (source === null) return null;
  try {
    return new RegExp(source, options.caseSensitive ? "gu" : "giu");
  } catch {
    return null;
  }
}

/** 收集全部匹配（跳过零宽匹配，受上限保护）；非法正则不抛错。 */
export function collectFindMatches(
  text: string,
  query: string,
  options: FindOptions,
  limit = MAX_FIND_MATCHES,
): CollectFindMatchesResult {
  const pattern = buildFindPattern(query, options);
  if (!pattern) return { matches: [], invalidRegex: pattern === null && query.length > 0 };
  const matches: FindMatchRange[] = [];
  for (const match of text.matchAll(pattern)) {
    const from = match.index ?? 0;
    const length = match[0].length;
    if (length === 0) continue;
    matches.push({ from, to: from + length });
    if (matches.length >= limit) break;
  }
  return { matches, invalidRegex: false };
}

/** 当前命中：优先与选区完全一致的匹配，否则取光标及之后的第一个，末尾回绕到 0。 */
export function activeFindIndex(matches: readonly FindMatchRange[], selection?: FindSelection): number {
  if (!matches.length) return 0;
  const head = selection?.head ?? 0;
  let index = selection
    ? matches.findIndex((match) => match.from === selection.from && match.to === selection.to)
    : -1;
  if (index < 0) index = matches.findIndex((match) => match.from >= head);
  if (index < 0) index = 0;
  return index;
}

/** 选区是否正好落在某个匹配上。 */
export function selectionMatches(
  selection: FindSelection | undefined,
  match: FindMatchRange | undefined,
): boolean {
  return !!selection && !!match && selection.from === match.from && selection.to === match.to;
}

/** 循环步进（正负方向都回绕；空列表返回 0）。 */
export function cycleFindIndex(index: number, length: number, step: number): number {
  if (length <= 0) return 0;
  return (((index + step) % length) + length) % length;
}

/** 替换文本：正则模式支持 `$1` 捕获组，非法正则退回字面替换。 */
export function replacementForMatch(
  matchedText: string,
  replacement: string,
  query: string,
  options: FindOptions,
): string {
  if (!options.useRegex) return replacement;
  const source = findPatternSource(query, options);
  if (!source) return replacement;
  try {
    return matchedText.replace(
      new RegExp(source, options.caseSensitive ? "u" : "iu"),
      replacement,
    );
  } catch {
    return replacement;
  }
}

/** 全部替换的 changes（逆序排列，便于直接 dispatch 不漂移偏移）。 */
export function replacementChanges(
  text: string,
  matches: readonly FindMatchRange[],
  replacement: string,
  query: string,
  options: FindOptions,
): Array<{ from: number; to: number; insert: string }> {
  return [...matches]
    .sort((a, b) => b.from - a.from)
    .map((match) => ({
      from: match.from,
      to: match.to,
      insert: replacementForMatch(text.slice(match.from, match.to), replacement, query, options),
    }));
}
