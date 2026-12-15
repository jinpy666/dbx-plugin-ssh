// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
// 编辑器查找命中装饰：匹配集合 → 高亮范围 / DecorationSet 的纯函数，以及
// StateField 接线（EditorView.decorations 只做接线，不在此模块承担查找逻辑）。
//
// 为什么用 Decoration.mark 而不是只设 selection：焦点在查找框时编辑器处于
// 「未聚焦」状态，选区底色几乎不可见——装饰不受焦点影响，全部命中与当前
// 命中都能看清（当前命中额外描边）。样式在 textPreviewTheme.ts 以宿主语义
// 变量 `var(--warning)` 定义，不写死琥珀色。

import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { FindMatchRange } from "./editorFind";

export const SEARCH_MATCH_CLASS = "cm-find-match";
export const SEARCH_MATCH_ACTIVE_CLASS = "cm-find-match-active";

export interface SearchHighlightRange {
  from: number;
  to: number;
  active: boolean;
}

export interface SearchHighlightsState {
  matches: readonly FindMatchRange[];
  active: number;
}

/** 匹配集合 → 合法高亮范围（纯函数）：过滤越界/空/反向/非有限值，
 *  active 按原始匹配下标对应；文档长度变短或清空时安全返回空集。 */
export function searchHighlightRanges(
  matches: readonly FindMatchRange[],
  activeIndex: number,
  docLength: number,
): SearchHighlightRange[] {
  if (!(docLength > 0) || !Number.isFinite(docLength)) return [];
  const activeValid = Number.isInteger(activeIndex) && activeIndex >= 0;
  const ranges: SearchHighlightRange[] = [];
  matches.forEach((match, index) => {
    if (!match || !Number.isFinite(match.from) || !Number.isFinite(match.to)) return;
    const from = Math.trunc(match.from);
    const to = Math.trunc(match.to);
    if (from < 0 || to > docLength || from >= to) return;
    ranges.push({ from, to, active: activeValid && index === activeIndex });
  });
  return ranges;
}

/** 当前命中额外附带激活类（配合主题里的加粗描边）。 */
export function searchHighlightClass(active: boolean): string {
  return active ? `${SEARCH_MATCH_CLASS} ${SEARCH_MATCH_ACTIVE_CLASS}` : SEARCH_MATCH_CLASS;
}

/** 匹配集合 → DecorationSet（纯函数）。空集返回 Decoration.none。 */
export function buildSearchHighlightDecorations(
  matches: readonly FindMatchRange[],
  activeIndex: number,
  docLength: number,
): DecorationSet {
  const ranges = searchHighlightRanges(matches, activeIndex, docLength);
  if (!ranges.length) return Decoration.none;
  return Decoration.set(
    ranges.map((range) =>
      Decoration.mark({ class: searchHighlightClass(range.active) }).range(range.from, range.to),
    ),
    true,
  );
}

/** 查找匹配集同步 effect。 */
export const setSearchHighlights = StateEffect.define<SearchHighlightsState>();

/** 把当前匹配集映射为编辑器装饰；文档编辑时先随 changes 映射旧装饰。 */
export const searchHighlightsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    let next = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(setSearchHighlights)) continue;
      const { matches, active } = effect.value;
      next = buildSearchHighlightDecorations(matches, active, transaction.state.doc.length);
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** TextPreview 接入用的扩展集合。 */
export const searchHighlightsExtension: Extension = [searchHighlightsField];
