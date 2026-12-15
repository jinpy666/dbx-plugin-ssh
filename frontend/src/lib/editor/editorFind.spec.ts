// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
// 编辑器查找纯逻辑：正则构建（转义/全字/大小写/非法）、匹配收集与上限、
// 当前命中定位、循环切换与替换语义。
import { describe, expect, it } from "vitest";
import {
  MAX_FIND_MATCHES,
  activeFindIndex,
  collectFindMatches,
  cycleFindIndex,
  escapeRegExp,
  findPatternSource,
  replacementChanges,
  replacementForMatch,
  selectionMatches,
  type FindOptions,
} from "./editorFind";

const base: FindOptions = { caseSensitive: false, wholeWord: false, useRegex: false };

describe("find pattern helpers", () => {
  it("escapes regex metacharacters for literal search", () => {
    expect(escapeRegExp("a.b*c?")).toBe("a\\.b\\*c\\?");
    expect(findPatternSource("a.b", base)).toBe("a\\.b");
    expect(findPatternSource("", base)).toBeNull();
  });

  it("wraps whole-word searches and keeps explicit regex source", () => {
    const options: FindOptions = { caseSensitive: true, wholeWord: true, useRegex: true };
    expect(findPatternSource("a\\d+", options)).toBe("\\b(?:a\\d+)\\b");
  });
});

describe("collectFindMatches", () => {
  it("finds all literal matches, case-insensitively by default", () => {
    expect(collectFindMatches("hello world hello Hello", "hello", base)).toEqual({
      matches: [
        { from: 0, to: 5 },
        { from: 12, to: 17 },
        { from: 18, to: 23 },
      ],
      invalidRegex: false,
    });
    expect(collectFindMatches("hello world hello", "hello", { ...base, caseSensitive: true }).matches).toEqual([
      { from: 0, to: 5 },
      { from: 12, to: 17 },
    ]);
  });

  it("honors whole-word matching", () => {
    const result = collectFindMatches("cat category cat", "cat", { ...base, wholeWord: true });
    expect(result.matches).toEqual([
      { from: 0, to: 3 },
      { from: 13, to: 16 },
    ]);
  });

  it("supports regex queries and reports invalid patterns without throwing", () => {
    expect(collectFindMatches("a12 b a3", "a\\d+", { ...base, useRegex: true })).toEqual({
      matches: [
        { from: 0, to: 3 },
        { from: 6, to: 8 },
      ],
      invalidRegex: false,
    });
    expect(collectFindMatches("a12", "[", { ...base, useRegex: true })).toEqual({
      matches: [],
      invalidRegex: true,
    });
    expect(collectFindMatches("a12", "", base)).toEqual({ matches: [], invalidRegex: false });
  });

  it("treats literal metacharacters as text and skips zero-length matches", () => {
    expect(collectFindMatches("a.b axb a.b", "a.b", base).matches).toEqual([
      { from: 0, to: 3 },
      { from: 8, to: 11 },
    ]);
    // 空匹配（如 `x*`）不产生零宽范围
    expect(collectFindMatches("abc", "x*", { ...base, useRegex: true }).matches).toEqual([]);
  });

  it("caps results at the configured limit", () => {
    const text = "a".repeat(MAX_FIND_MATCHES + 5);
    expect(collectFindMatches(text, "a", base).matches).toHaveLength(MAX_FIND_MATCHES);
    expect(collectFindMatches("aaaa", "a", base, 2).matches).toEqual([
      { from: 0, to: 1 },
      { from: 1, to: 2 },
    ]);
  });
});

describe("active match and cycling", () => {
  const matches = [
    { from: 0, to: 5 },
    { from: 12, to: 17 },
    { from: 24, to: 29 },
  ];

  it("prefers an exact selection match, else the first match at/after the caret", () => {
    expect(activeFindIndex(matches, { from: 12, to: 17, head: 12 })).toBe(1);
    expect(activeFindIndex(matches, { from: 6, to: 6, head: 6 })).toBe(1);
    expect(activeFindIndex(matches, { from: 20, to: 20, head: 20 })).toBe(2);
    // 光标在最后一个匹配之后 → 回到第一个
    expect(activeFindIndex(matches, { from: 100, to: 100, head: 100 })).toBe(0);
    expect(activeFindIndex(matches, undefined)).toBe(0);
    expect(activeFindIndex([], { from: 0, to: 0, head: 0 })).toBe(0);
  });

  it("detects whether the selection is exactly one of the matches", () => {
    expect(selectionMatches({ from: 0, to: 5, head: 5 }, matches[0])).toBe(true);
    expect(selectionMatches({ from: 0, to: 4, head: 4 }, matches[0])).toBe(false);
    expect(selectionMatches(undefined, matches[0])).toBe(false);
    expect(selectionMatches({ from: 0, to: 5, head: 5 }, undefined)).toBe(false);
  });

  it("cycles with wrap-around in both directions", () => {
    expect(cycleFindIndex(2, 3, 1)).toBe(0);
    expect(cycleFindIndex(0, 3, -1)).toBe(2);
    expect(cycleFindIndex(1, 3, 1)).toBe(2);
    expect(cycleFindIndex(-1, 3, 0)).toBe(2);
    expect(cycleFindIndex(0, 0, 1)).toBe(0);
  });
});

describe("replacement", () => {
  it("replaces literal matches verbatim", () => {
    expect(replacementForMatch("hello", "hi", "hello", base)).toBe("hi");
  });

  it("supports regex capture replacements and invalid regex fallback", () => {
    const options: FindOptions = { caseSensitive: false, wholeWord: false, useRegex: true };
    expect(replacementForMatch("a12", "$2-$1", "(a)(\\d+)", options)).toBe("12-a");
    expect(replacementForMatch("A12", "$1", "a(\\d+)", options)).toBe("12");
    expect(replacementForMatch("x", "$1", "[", options)).toBe("$1");
  });

  it("builds reverse-ordered changes for replace-all", () => {
    const text = "cat cat";
    const matches = [{ from: 0, to: 3 }, { from: 4, to: 7 }];
    expect(replacementChanges(text, matches, "dog", "cat", base)).toEqual([
      { from: 4, to: 7, insert: "dog" },
      { from: 0, to: 3, insert: "dog" },
    ]);
  });

  it("sorts replacements descending by from for unsorted match input", () => {
    const text = "cat cat cat";
    const matches = [{ from: 8, to: 11 }, { from: 0, to: 3 }, { from: 4, to: 7 }];
    expect(replacementChanges(text, matches, "dog", "cat", base)).toEqual([
      { from: 8, to: 11, insert: "dog" },
      { from: 4, to: 7, insert: "dog" },
      { from: 0, to: 3, insert: "dog" },
    ]);
    // 不修改调用方传入的匹配数组
    expect(matches.map((m) => m.from)).toEqual([8, 0, 4]);
  });
});
