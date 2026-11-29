import { describe, expect, it } from "vitest";
import type { FigSourceRequest, FigSpecManifest } from "./source";
import type { ParserCommand, ParserEngineApi, ParserOption, ParserResult, ParserSubcommand } from "./parserTypes";
import { SuggestionFlag } from "./parserTypes";
import { buildCommandNameResponse, buildSpecItems } from "./figCandidates";

// 候选枚举（自 figCompletionSource 纯搬移）：只依赖上游状态机给出的
// suggestionFlags/searchTerm/completionObj，本文件不做解析。用最小假
// engine 与 spec 面锁定「前缀过滤 / 上限 / 去重 / exhausted / hidden /
// 编辑范围」这些此前只在整条补全链路里被间接覆盖的语义。

const request: FigSourceRequest = {
  line: "gi",
  requestId: 7,
  revision: 3,
  sessionId: "sess-1",
  trigger: "typing",
};

function tokenAt(text: string, startIndex: number, endIndex: number) {
  return { text, node: { startIndex, endIndex } };
}

describe("buildCommandNameResponse", () => {
  const command: ParserCommand = { tokens: [tokenAt("gi", 20, 22)] };

  it("returns null when no manifest command matches the search term", () => {
    const manifest: FigSpecManifest = { ls: {}, git: {} };
    const response = buildCommandNameResponse({
      manifest,
      sourceId: "fig",
      request,
      command,
      searchTerm: "zzz",
    });
    expect(response).toBeNull();
  });

  it("prefix-filters, sorts, and builds command items over the last token", () => {
    const manifest: FigSpecManifest = { ls: {}, git: {}, "git-flow": {}, grep: {} };
    const response = buildCommandNameResponse({
      manifest,
      sourceId: "fig",
      request,
      command,
      searchTerm: "g",
    });
    expect(response).not.toBeNull();
    expect(response!.requestId).toBe(7);
    expect(response!.revision).toBe(3);
    expect(response!.state).toBe("ready");
    expect(response!.context).toEqual({ command: "g", commandPath: [], tokenStart: 20, tokenEnd: 22 });
    expect(response!.items.map((item) => item.id)).toEqual(["fig:git", "fig:git-flow", "fig:grep"]);
    const git = response!.items[0]!;
    expect(git.label).toBe("git");
    expect(git.kind).toBe("command");
    expect(git.score).toBe(460);
    expect(git.source).toBe("fig-spec");
    // 命令名补全在 token 后补空格；光标落在替换文本末尾。
    expect(git.edit).toEqual({ text: "git ", replaceStart: 20, replaceEnd: 22, cursorOffset: 24 });
  });

  it("caps the command list at 32 entries after sorting", () => {
    const manifest: FigSpecManifest = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`cmd${String(index).padStart(2, "0")}`, {}]),
    );
    const response = buildCommandNameResponse({
      manifest,
      sourceId: "fig",
      request,
      command,
      searchTerm: "cmd",
    });
    expect(response!.items).toHaveLength(32);
    expect(response!.items[0]!.id).toBe("fig:cmd00");
    expect(response!.items[31]!.id).toBe("fig:cmd31");
  });

  it("falls back to offset 0 when the token has no node offsets", () => {
    const response = buildCommandNameResponse({
      manifest: { git: {} },
      sourceId: "fig",
      request,
      command: { tokens: [tokenAt("gi", 0, 0)] },
      searchTerm: "gi",
    });
    expect(response!.items[0]!.edit.replaceStart).toBe(0);
    expect(response!.items[0]!.edit.replaceEnd).toBe(0);
  });
});

function stubEngine(counts: Map<ParserOption, number> = new Map()): ParserEngineApi {
  return {
    countEqualOptions: (option: ParserOption) => counts.get(option) ?? 0,
  } as unknown as ParserEngineApi;
}

function resultOf(
  completionObj: ParserSubcommand,
  suggestionFlags: number,
  searchTerm = "",
  currentArg: ParserResult["currentArg"] = null,
): ParserResult {
  return {
    completionObj,
    passedOptions: [],
    annotations: [],
    currentArg,
    searchTerm,
    suggestionFlags,
  };
}

const token = tokenAt("-a", 3, 5);

describe("buildSpecItems options", () => {
  it("collects regular then persistent options, de-duplicates, and prefixes persistent descriptions", () => {
    const options: Record<string, ParserOption> = { "-a": { description: "all" }, "-b": { description: "b" } };
    const persistentOptions: Record<string, ParserOption> = {
      "--verbose": { description: "verbose" },
      "-a": { description: "duplicate" },
    };
    const items = buildSpecItems({
      engine: stubEngine(),
      sourceId: "fig",
      result: resultOf({ options, persistentOptions }, SuggestionFlag.Options),
      token,
      lineLength: 5,
    });
    expect(items.map((item) => item.id)).toEqual(["fig:-a", "fig:-b", "fig:--verbose"]);
    expect(items[0]!.description).toBe("all");
    expect(items[2]!.description).toBe("[persistent] verbose");
    expect(items[0]!.kind).toBe("option");
    expect(items[0]!.score).toBe(400);
    expect(items[0]!.edit).toEqual({ text: "-a", replaceStart: 3, replaceEnd: 5, cursorOffset: 5 });
  });

  it("boosts an exact search-term match and filters by prefix", () => {
    const options: Record<string, ParserOption> = { "-a": {}, "-all": {} };
    const items = buildSpecItems({
      engine: stubEngine(),
      sourceId: "fig",
      result: resultOf({ options }, SuggestionFlag.Options, "-a"),
      token,
      lineLength: 5,
    });
    expect(items.map((item) => item.label)).toEqual(["-a", "-all"]);
    expect(items[0]!.score).toBe(600);
    expect(items[1]!.score).toBe(400);
  });

  it("skips exhausted non-repeatable options but keeps repeatable ones", () => {
    const exhausted: ParserOption = { description: "once" };
    const repeatable: ParserOption = { description: "many", isRepeatable: true };
    const numeric: ParserOption = { description: "twice", isRepeatable: 2 };
    const counts = new Map<ParserOption, number>([
      [exhausted, 1],
      [repeatable, 5],
      [numeric, 1],
    ]);
    const items = buildSpecItems({
      engine: stubEngine(counts),
      sourceId: "fig",
      result: resultOf({ options: { "--once": exhausted, "--many": repeatable, "--twice": numeric } }, SuggestionFlag.Options),
      token,
      lineLength: 5,
    });
    expect(items.map((item) => item.label)).toEqual(["--many", "--twice"]);

    // 数值上限：用到 2 次才 exhausted。
    counts.set(numeric, 2);
    const exhaustedNumeric = buildSpecItems({
      engine: stubEngine(counts),
      sourceId: "fig",
      result: resultOf({ options: { "--twice": numeric } }, SuggestionFlag.Options),
      token,
      lineLength: 5,
    });
    expect(exhaustedNumeric).toEqual([]);
  });
});

describe("buildSpecItems subcommands", () => {
  it("uses the first string of the name array, filters by prefix and de-duplicates", () => {
    const items = buildSpecItems({
      engine: stubEngine(),
      sourceId: "fig",
      result: resultOf(
        {
          subcommands: {
            run: { name: ["run"] },
            status: { name: ["status", "stat"] },
            unnamed: {},
          },
        },
        SuggestionFlag.Subcommands,
        "s",
      ),
      token,
      lineLength: 5,
    });
    expect(items.map((item) => item.label)).toEqual(["status"]);
    expect(items[0]!.kind).toBe("subcommand");
    expect(items[0]!.score).toBe(420);
    expect(items[0]!.edit).toEqual({ text: "status ", replaceStart: 3, replaceEnd: 5, cursorOffset: 10 });
  });

  it("ignores malformed subcommand entries without a string name", () => {
    const items = buildSpecItems({
      engine: stubEngine(),
      sourceId: "fig",
      result: resultOf(
        { subcommands: { odd: { name: [1, 2] } } } as unknown as ParserSubcommand,
        SuggestionFlag.Subcommands,
      ),
      token,
      lineLength: 5,
    });
    expect(items).toEqual([]);
  });
});

describe("buildSpecItems args", () => {
  const currentArg = {
    suggestions: [
      { name: "file.txt", type: "file", description: "a file" },
      { name: "dir", type: "folder" },
      { name: "sub", type: "subcommand" },
      { name: "-", type: "argument" },
      { name: "hidden", hidden: true } as { name: string; hidden: boolean },
    ],
  };

  it("maps suggestion types to item kinds and skips hidden entries", () => {
    const items = buildSpecItems({
      engine: stubEngine(),
      sourceId: "fig",
      result: resultOf({}, SuggestionFlag.Args, "", currentArg),
      token,
      lineLength: 5,
    });
    expect(items.map((item) => `${item.kind}:${item.label}`)).toEqual([
      "file:file.txt",
      "directory:dir",
      "subcommand:sub",
      "argument:-",
    ]);
    expect(items[0]!.description).toBe("a file");
    // 非选项参数补空格；以 "-" 开头的参数保持原样（避免把 `cd -` 变 `cd - `）。
    expect(items[0]!.edit.text).toBe("file.txt ");
    expect(items[3]!.edit.text).toBe("-");
    expect(items[3]!.edit.cursorOffset).toBe(4);
  });

  it("boosts an exact arg match and filters by prefix", () => {
    const items = buildSpecItems({
      engine: stubEngine(),
      sourceId: "fig",
      result: resultOf({}, SuggestionFlag.Args, "dir", currentArg),
      token,
      lineLength: 5,
    });
    expect(items.map((item) => item.label)).toEqual(["dir"]);
    expect(items[0]!.score).toBe(580);

    const none = buildSpecItems({
      engine: stubEngine(),
      sourceId: "fig",
      result: resultOf({}, SuggestionFlag.Args, "zzz", currentArg),
      token,
      lineLength: 5,
    });
    expect(none).toEqual([]);
  });
});

describe("buildSpecItems flags", () => {
  it("returns no items for SuggestionFlag.None or a missing completion object", () => {
    expect(
      buildSpecItems({
        engine: stubEngine(),
        sourceId: "fig",
        result: resultOf({ options: { "-a": {} } }, SuggestionFlag.None),
        token,
        lineLength: 5,
      }),
    ).toEqual([]);
    expect(
      buildSpecItems({
        engine: stubEngine(),
        sourceId: "fig",
        result: resultOf(undefined as unknown as ParserSubcommand, SuggestionFlag.Any),
        token,
        lineLength: 5,
      }),
    ).toEqual([]);
  });
});
