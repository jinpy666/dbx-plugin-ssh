import { describe, expect, it } from "vitest";
import {
  firstString,
  isOptionExhausted,
  isRecord,
  lastAnnotationType,
  lineLengthOf,
  mapArgSuggestionKind,
  pickCurrentArg,
  safeFlatten,
  safeIndex,
} from "./parserUtils";
import { TokenType, type ParserAnnotation, type ParserEngineApi, type ParserOption, type ParserState } from "./parserTypes";

// 防御性工具（自 figCompletionSource 纯搬移）：不信任 vendored parser 的
// 动态面，任何异常按调用方约定收敛为安全默认值。

function engine(overrides: Partial<ParserEngineApi> = {}): ParserEngineApi {
  return {
    flattenAnnotations: (annotations: ParserAnnotation[]) => annotations.flatMap((entry) => [entry, ...(entry.subtokens ?? [])]),
    countEqualOptions: () => 0,
    ...overrides,
  } as unknown as ParserEngineApi;
}

describe("isRecord / firstString / lineLengthOf", () => {
  it("recognises plain objects only", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(true); // 数组是对象——调用方另判 Array.isArray
    expect(isRecord(null)).toBe(false);
    expect(isRecord("x")).toBe(false);
  });

  it("takes the first string from a value or array", () => {
    expect(firstString("run")).toBe("run");
    expect(firstString(["run", "r"])).toBe("run");
    expect(firstString([1, "later"])).toBe("later");
    expect(firstString([1, 2])).toBeNull();
    expect(firstString(undefined)).toBeNull();
  });

  it("falls back to 0 for a token without offsets", () => {
    expect(lineLengthOf({ text: "x", node: { startIndex: 1, endIndex: 4 } })).toBe(4);
    expect(lineLengthOf({ text: "x", node: undefined as unknown as { startIndex: number; endIndex: number } })).toBe(0);
    expect(lineLengthOf(undefined)).toBe(0);
  });
});

describe("safeIndex", () => {
  it("returns the value when it is finite and clamps to the minimum", () => {
    expect(safeIndex(5, 0, 0)).toBe(5);
    expect(safeIndex(-3, 0, 0)).toBe(0);
    expect(safeIndex(2, 9, 4)).toBe(4);
  });

  it("uses the fallback (then the minimum) for invalid values", () => {
    expect(safeIndex(undefined, 7, 0)).toBe(7);
    expect(safeIndex("8", 7, 0)).toBe(7);
    expect(safeIndex(Number.NaN, Number.POSITIVE_INFINITY, 3)).toBe(3);
    expect(safeIndex(undefined, Number.NaN, 3)).toBe(3);
  });
});

describe("safeFlatten / lastAnnotationType", () => {
  it("returns an empty list when the engine throws or returns a non-array", () => {
    expect(safeFlatten(engine({ flattenAnnotations: () => { throw new Error("boom"); } }), [])).toEqual([]);
    expect(safeFlatten(engine({ flattenAnnotations: () => null as never }), [])).toEqual([]);
    expect(safeFlatten(engine(), undefined as never)).toEqual([]);
  });

  it("reads the last flattened annotation type and defaults to none", () => {
    const state = {
      annotations: [{ type: "subcommand" }, { type: "option", subtokens: [{ type: "option_arg" }] }],
    } as unknown as ParserState;
    expect(lastAnnotationType(engine(), state)).toBe("option_arg");
    expect(lastAnnotationType(engine(), { annotations: [] } as unknown as ParserState)).toBe(TokenType.None);
  });
});

describe("pickCurrentArg", () => {
  const arg = (name: string, extra: Record<string, unknown> = {}) => ({ name, ...extra });

  it("prefers the option arg when it is variadic or required", () => {
    const state = {
      optionArgState: { index: 0, args: [arg("option", { isVariadic: true }), arg("second")] },
      subcommandArgState: { index: 0, args: [arg("sub")] },
    } as unknown as ParserState;
    expect(pickCurrentArg(state)?.name).toBe("option");
  });

  it("prefers the subcommand arg when the option arg is optional", () => {
    const state = {
      optionArgState: { index: 0, args: [arg("option", { isOptional: true })] },
      subcommandArgState: { index: 0, args: [arg("sub")] },
    } as unknown as ParserState;
    expect(pickCurrentArg(state)?.name).toBe("sub");
  });

  it("falls back through subcommand → option → null", () => {
    const optionalOption = {
      optionArgState: { index: 0, args: [arg("option", { isOptional: true })] },
      subcommandArgState: { index: 3, args: [arg("sub")] },
    } as unknown as ParserState;
    expect(pickCurrentArg(optionalOption)?.name).toBe("option");

    const empty = {
      optionArgState: { index: 0, args: null },
      subcommandArgState: { index: 0, args: null },
    } as unknown as ParserState;
    expect(pickCurrentArg(empty)).toBeNull();
  });
});

describe("isOptionExhausted", () => {
  const option: ParserOption = { name: ["-a"] };

  it("counts against the default limit of one", () => {
    expect(isOptionExhausted(engine({ countEqualOptions: () => 0 }), option, [])).toBe(false);
    expect(isOptionExhausted(engine({ countEqualOptions: () => 1 }), option, [option])).toBe(true);
  });

  it("honours explicit repeatability", () => {
    expect(isOptionExhausted(engine({ countEqualOptions: () => 5 }), { ...option, isRepeatable: true }, [])).toBe(false);
    const twice: ParserOption = { ...option, isRepeatable: 2 };
    expect(isOptionExhausted(engine({ countEqualOptions: () => 1 }), twice, [])).toBe(false);
    expect(isOptionExhausted(engine({ countEqualOptions: () => 2 }), twice, [])).toBe(true);
  });

  it("treats a missing option as never exhausted and swallows engine failures", () => {
    expect(isOptionExhausted(engine(), undefined, [])).toBe(false);
    expect(
      isOptionExhausted(engine({ countEqualOptions: () => { throw new Error("boom"); } }), option, []),
    ).toBe(false);
  });
});

describe("mapArgSuggestionKind", () => {
  it("maps fig suggestion types onto completion kinds", () => {
    expect(mapArgSuggestionKind("file")).toBe("file");
    expect(mapArgSuggestionKind("folder")).toBe("directory");
    expect(mapArgSuggestionKind("subcommand")).toBe("subcommand");
    expect(mapArgSuggestionKind("option")).toBe("option");
    expect(mapArgSuggestionKind("unknown")).toBe("argument");
    expect(mapArgSuggestionKind(undefined)).toBe("argument");
  });
});
