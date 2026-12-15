// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
// Makefile 着色：此前 language-data 无对应语言，整篇按纯文本显示。
import { describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { HighlightStyle, ensureSyntaxTree } from "@codemirror/language";
import { highlightTree, tags } from "@lezer/highlight";
import { makefileLanguage } from "./makefileMode";

const style = HighlightStyle.define([
  { tag: tags.comment, class: "cm-test-comment" },
  { tag: tags.variableName, class: "cm-test-variable" },
  { tag: tags.propertyName, class: "cm-test-target" },
  { tag: tags.keyword, class: "cm-test-keyword" },
  { tag: tags.string, class: "cm-test-string" },
  { tag: tags.operator, class: "cm-test-operator" },
]);

function highlight(text: string, extension: Extension = makefileLanguage()) {
  const state = EditorState.create({ doc: text, extensions: [extension] });
  const tree = ensureSyntaxTree(state, text.length, 10_000);
  const ranges: Array<{ text: string; classes: string[] }> = [];
  if (!tree) return ranges;
  highlightTree(tree, style, (from, to, classes) => {
    ranges.push({ text: text.slice(from, to), classes: classes.split(" ") });
  });
  return ranges;
}

function withClass(text: string, className: string): string[] {
  return highlight(text)
    .filter((range) => range.classes.includes(className))
    .map((range) => range.text);
}

describe("makefileLanguage", () => {
  it("colors comments, targets, assignments, variables and directives", () => {
    const text = [
      "# build config",
      "CC := gcc",
      "CFLAGS = -O2 -Wall",
      ".PHONY: all clean",
      "all: main.o util.o",
      "\t$(CC) $(CFLAGS) -o app main.o",
      "include common.mk",
    ].join("\n");

    expect(withClass(text, "cm-test-comment")).toEqual(["# build config"]);
    expect(withClass(text, "cm-test-variable")).toEqual(["CC", "CFLAGS", "$(CC)", "$(CFLAGS)"]);
    expect(withClass(text, "cm-test-target")).toEqual([".PHONY", "all"]);
    expect(withClass(text, "cm-test-keyword")).toEqual(["include"]);
  });

  it("treats recipe lines as shell instead of make assignments", () => {
    const text = "\t./configure --prefix=$(PREFIX) # note";
    expect(withClass(text, "cm-test-variable")).toEqual(["$(PREFIX)"]);
    expect(withClass(text, "cm-test-comment")).toEqual(["# note"]);

    // recipe 里的 `NAME=value` 是 shell 变量，不是 make 赋值名
    const recipe = "\tFOO=bar ./run $(TARGET)";
    expect(withClass(recipe, "cm-test-variable")).toEqual(["$(TARGET)"]);
    // tab 开头是命令，不是注释/目标
    expect(withClass("\techo hi", "cm-test-comment")).toEqual([]);
    expect(withClass("\techo hi", "cm-test-target")).toEqual([]);
  });

  it("applies shell # semantics and skips directive keywords on recipe lines", () => {
    // recipe 行按 shell 规则：仅词首（空白/;|&()<> 之后）的 # 开启注释。
    expect(withClass("\t# whole line", "cm-test-comment")).toEqual(["# whole line"]);
    expect(withClass("\techo hi;# tight", "cm-test-comment")).toEqual(["# tight"]);
    expect(withClass("\tcurl http://x#y", "cm-test-comment")).toEqual([]);
    expect(withClass("\techo a#b", "cm-test-comment")).toEqual([]);
    // 反引号是词界：与 shellMode 同口径。
    expect(withClass("\techo `date`# after", "cm-test-comment")).toEqual(["# after"]);
    expect(withClass("\techo --flag=a#b", "cm-test-comment")).toEqual([]);
    // 行中词首 # 仍是注释（与既有 `./configure ... # note` 用例自洽）。
    expect(withClass("\techo hi # trailing", "cm-test-comment")).toEqual(["# trailing"]);

    // recipe 行内 include/ifeq 等不标指令关键字（只有 make 语句行才标）。
    expect(withClass("\tinclude foo", "cm-test-keyword")).toEqual([]);
    expect(withClass("\tinclude foo", "cm-test-target")).toEqual([]);
    expect(withClass("include foo", "cm-test-keyword")).toEqual(["include"]);
  });

  it("keeps # inside variable references out of comments", () => {
    expect(withClass("HASH := $(shell echo '#')", "cm-test-comment")).toEqual([]);
    expect(withClass("HASH := ${shell printf '# '}", "cm-test-comment")).toEqual([]);
    // make 的注释可出现在行内任意位置（变量引用内部除外）。
    expect(withClass("VALUE = a#b", "cm-test-comment")).toEqual(["#b"]);
    expect(withClass("VALUE = a # note", "cm-test-comment")).toEqual(["# note"]);
  });

  it("treats escaped # as text, not a comment", () => {
    expect(withClass("VALUE = a\\#b", "cm-test-comment")).toEqual([]);
  });

  it("recognizes all assignment operators and directives", () => {
    const text = [
      "A := 1",
      "B ?= 2",
      "C += 3",
      "D != date",
      "E ::= 5",
      "ifeq ($(A),1)",
      "endif",
      "export B",
      "define TEMPLATE",
      "endef",
    ].join("\n");
    expect(withClass(text, "cm-test-variable")).toEqual(["A", "B", "C", "D", "E"]);
    expect(withClass(text, "cm-test-keyword")).toEqual(["ifeq", "endif", "export", "define", "endef"]);
  });

  it("does not treat := as a target separator", () => {
    const text = "CC := gcc\nall: main.o";
    expect(withClass(text, "cm-test-target")).toEqual(["all"]);
  });

  it("colors automatic and single-char variables", () => {
    expect(withClass("\t$(CC) -c $< -o $@ $^ $? $* $+ $%", "cm-test-variable")).toEqual([
      "$(CC)", "$<", "$@", "$^", "$?", "$*", "$+", "$%",
    ]);
  });

  it("does not mis-parse continued lines as targets or assignments", () => {
    // `\` 续行：下一行仍是上一条语句的延续，不是 target/assignment。
    const text = "VALUE = foo \\\n  bar: baz";
    expect(withClass(text, "cm-test-target")).toEqual([]);
    // 续行后恢复正常解析：下一行才是真 target。
    const resumed = "VALUE = foo \\\n  bar\nall: app";
    expect(withClass(resumed, "cm-test-target")).toEqual(["all"]);
    // 非配方语句的续行即使以 Tab 开头也不得误判为配方行（仍按 make 注释规则）。
    expect(withClass("VALUE = foo \\\n\tbar#baz", "cm-test-comment")).toEqual(["#baz"]);
  });

  it("handles $(...) spanning nested calls and quotes", () => {
    const text = "HASH := $(shell echo \"a)b\" $(X))";
    expect(withClass(text, "cm-test-variable")).toEqual(["HASH", "$(shell echo \"a)b\" $(X))"]);
    expect(withClass(text, "cm-test-comment")).toEqual([]);
  });
});
