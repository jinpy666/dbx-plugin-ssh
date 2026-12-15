// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
// 搜索命中高亮：匹配集合 → 高亮范围 / DecorationSet 的纯函数契约，以及
// StateField 接线（清空、越界、当前命中区分、文档编辑后映射）。
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { Decoration } from "@codemirror/view";
import {
  SEARCH_MATCH_ACTIVE_CLASS,
  SEARCH_MATCH_CLASS,
  buildSearchHighlightDecorations,
  searchHighlightClass,
  searchHighlightRanges,
  searchHighlightsField,
  setSearchHighlights,
} from "./searchHighlights";

interface ColoredRange {
  from: number;
  to: number;
  className: string;
}

function decorationsOf(set: ReturnType<typeof buildSearchHighlightDecorations>, docLength: number): ColoredRange[] {
  const out: ColoredRange[] = [];
  set.between(0, docLength, (from, to, value) => {
    out.push({ from, to, className: (value as unknown as { spec: { class: string } }).spec.class });
  });
  return out;
}

describe("searchHighlightRanges", () => {
  const matches = [
    { from: 0, to: 5 },
    { from: 12, to: 17 },
    { from: 8, to: 11 },
  ];

  it("marks only the active match and keeps every valid match", () => {
    expect(searchHighlightRanges(matches, 1, 20)).toEqual([
      { from: 0, to: 5, active: false },
      { from: 12, to: 17, active: true },
      { from: 8, to: 11, active: false },
    ]);
    expect(searchHighlightRanges(matches, 0, 20)[0].active).toBe(true);
  });

  it("is safe when empty or the active index is out of range", () => {
    expect(searchHighlightRanges([], 0, 10)).toEqual([]);
    expect(searchHighlightRanges(matches, -1, 20).every((range) => !range.active)).toBe(true);
    expect(searchHighlightRanges(matches, 99, 20).every((range) => !range.active)).toBe(true);
    expect(searchHighlightRanges(matches, Number.NaN, 20).every((range) => !range.active)).toBe(true);
  });

  it("drops empty, inverted, negative and out-of-document ranges", () => {
    const unsafe = [
      { from: -1, to: 3 },
      { from: 2, to: 2 },
      { from: 6, to: 4 },
      { from: 0, to: 11 },
      { from: Number.NaN, to: 3 },
      { from: 0, to: 3 },
    ];
    expect(searchHighlightRanges(unsafe, 0, 10)).toEqual([
      { from: 0, to: 3, active: false },
    ]);
    // active 仍按原始匹配下标对应，过滤掉越界项后不会错位
    expect(searchHighlightRanges(unsafe, 5, 10)).toEqual([
      { from: 0, to: 3, active: true },
    ]);
    expect(searchHighlightRanges([{ from: 0, to: 3 }], 0, 0)).toEqual([]);
  });
});

describe("searchHighlightClass and DecorationSet", () => {
  it("uses the shared class plus the active class only for the active range", () => {
    expect(searchHighlightClass(false)).toBe(SEARCH_MATCH_CLASS);
    expect(searchHighlightClass(true)).toBe(`${SEARCH_MATCH_CLASS} ${SEARCH_MATCH_ACTIVE_CLASS}`);
  });

  it("builds sorted Decoration.mark ranges with the expected classes", () => {
    const set = buildSearchHighlightDecorations(
      [{ from: 12, to: 17 }, { from: 0, to: 5 }, { from: 6, to: 9 }],
      0,
      20,
    );
    expect(set).not.toBe(Decoration.none);
    expect(set.size).toBe(3);
    expect(decorationsOf(set, 20)).toEqual([
      { from: 0, to: 5, className: SEARCH_MATCH_CLASS },
      { from: 6, to: 9, className: SEARCH_MATCH_CLASS },
      { from: 12, to: 17, className: `${SEARCH_MATCH_CLASS} ${SEARCH_MATCH_ACTIVE_CLASS}` },
    ]);
  });

  it("returns an empty set for empty or fully out-of-range matches", () => {
    expect(buildSearchHighlightDecorations([], 0, 10)).toBe(Decoration.none);
    expect(decorationsOf(buildSearchHighlightDecorations([{ from: 5, to: 50 }], 0, 10), 10)).toEqual([]);
    expect(buildSearchHighlightDecorations([{ from: 5, to: 50 }], 0, 10)).toBe(Decoration.none);
  });
});

describe("searchHighlightsField", () => {
  function stateWith(doc: string) {
    return EditorState.create({ doc, extensions: [searchHighlightsField] });
  }

  it("applies effects, distinguishes active match and clears on empty matches", () => {
    let state = stateWith("hello world hello");
    state = state.update({
      effects: setSearchHighlights.of({
        matches: [{ from: 0, to: 5 }, { from: 12, to: 17 }],
        active: 0,
      }),
    }).state;
    expect(decorationsOf(state.field(searchHighlightsField), state.doc.length)).toEqual([
      { from: 0, to: 5, className: `${SEARCH_MATCH_CLASS} ${SEARCH_MATCH_ACTIVE_CLASS}` },
      { from: 12, to: 17, className: SEARCH_MATCH_CLASS },
    ]);

    state = state.update({ effects: setSearchHighlights.of({ matches: [], active: 0 }) }).state;
    expect(state.field(searchHighlightsField)).toBe(Decoration.none);
  });

  it("stays safe after document edits (out-of-range matches are dropped)", () => {
    let state = stateWith("hello world");
    state = state.update({
      effects: setSearchHighlights.of({ matches: [{ from: 0, to: 5 }], active: 0 }),
    }).state;
    // 文档缩短：旧的越界装饰经 changes 映射后裁剪，不抛错。
    state = state.update({ changes: { from: 5, to: 11 } }).state;
    const ranges = decorationsOf(state.field(searchHighlightsField), state.doc.length);
    expect(ranges.every((range) => range.from >= 0 && range.to <= state.doc.length && range.from < range.to)).toBe(true);
    // 新 effect 覆盖旧装饰
    state = state.update({ effects: setSearchHighlights.of({ matches: [{ from: 0, to: 5 }], active: 0 }) }).state;
    expect(decorationsOf(state.field(searchHighlightsField), state.doc.length)).toEqual([
      { from: 0, to: 5, className: `${SEARCH_MATCH_CLASS} ${SEARCH_MATCH_ACTIVE_CLASS}` },
    ]);
  });
});
