// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
// 编辑器 Makefile 着色（插件自带实现）。
//
// language-data 里没有 Makefile 语言，这类文件此前整篇按纯文本显示；服务器上
// 又很常见。这里给出一套够用的着色：注释、变量引用（`$(VAR)` / `${VAR}` /
// `$@`）、赋值名、目标名、指令（`include` / `ifeq` / `define`…）与字符串。
//
// 注释规则：make 行内 `#` 到行尾（`$(shell echo '#')` 这类括号内的 `#` 已被
// 整段变量引用吞掉，不会误判）；`\#` 是转义文本。配方行（Tab 开头）交给
// shell：只有「词首」`#` 才是注释（空白/`;|&()<>` 之后），`--flag`/URL 中的
// `#` 保持普通文字。`\` 续行的下一行仍是同一逻辑行，不按 target /
// assignment / directive 解析。

import { StreamLanguage, type StreamParser, type StringStream } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { scanBalanced } from "./streamScan";

/** make 指令（行首出现时着色为关键字）。 */
const DIRECTIVES = new Set([
  "include", "-include", "sinclude", "ifeq", "ifneq", "ifdef", "ifndef",
  "else", "endif", "define", "endef", "export", "unexport", "override",
  "undefine", "vpath",
]);

/** 词中字符：目标/依赖/变量名里的 `.`、`-`、`/`、`%`、`*` 都算词内。 */
const WORD_CHARS = /[^\s:=#|;(){}"'\\]/;

interface MakefileState {
  /** 上一行以 `\` 结尾：本行（下一行）是续行。 */
  continued: boolean;
  /** 当前行是否为上一条语句的续行（整行跳过 target/assignment/directive 判定）。 */
  inContinuation: boolean;
  /** 当前行属于配方上下文（Tab 开头的命令或其续行）。 */
  inRecipe: boolean;
}

/** 配方行（shell）中 `#` 何时开启注释：词首（行首本身已由空白/Tab 占位）。 */
function recipeStartsComment(stream: StringStream): boolean {
  if (stream.start === 0) return true;
  const previous = stream.string.charAt(stream.start - 1);
  return /\s/.test(previous) || ";|&()<>`".includes(previous);
}

function tokenBase(stream: StringStream, state: MakefileState): string | null {
  if (stream.eatSpace()) return null;
  const ch = stream.next();
  if (!ch) return null;

  if (ch === "#") {
    if (state.inRecipe && !recipeStartsComment(stream)) {
      stream.eatWhile(WORD_CHARS);
      return null;
    }
    stream.skipToEnd();
    return "comment";
  }
  if (ch === "\\") {
    if (stream.eol()) state.continued = true;
    else stream.next();
    return null;
  }
  if (ch === "$") {
    const next = stream.peek();
    if (next === "(" || next === "{") {
      scanBalanced(stream, next, next === "(" ? ")" : "}");
      return "variableName";
    }
    if (next && /[@<^?*+%]/.test(next)) {
      stream.next();
      return "variableName";
    }
    return null;
  }
  if (ch === '"' || ch === "'") {
    const quote = ch;
    while (!stream.eol()) {
      const inner = stream.next();
      if (inner === "\\") stream.next();
      else if (inner === quote) break;
    }
    return "string";
  }
  if (ch === "=") return "operator";
  if ((ch === ":" || ch === "?" || ch === "+" || ch === "!") && stream.peek() === "=") {
    stream.next();
    return "operator";
  }
  if (ch === ":" || ch === "|" || ch === ";" || ch === "?" || ch === "+") return "punctuation";

  stream.eatWhile(WORD_CHARS);
  const word = stream.current();
  if (!word) return null;
  // 配方行（Tab 开头）交给 shell，`--flag=value` 不是 make 赋值。
  const recipe = state.inRecipe;
  const continuation = state.inContinuation;
  const rest = stream.string.slice(stream.pos);
  // `VAR =` / `VAR :=` / `VAR ::=` / `VAR ?=` / `VAR +=` / `VAR !=`：赋值名
  // （`=` 前允许空格）。
  if (!recipe && !continuation && /^\s*(?:=|:=|::=|\?=|\+=|!=)/.test(rest)) return "variableName.definition";
  // `目标:`（行首或紧跟上一条规则之后；`:=` 已在上面排除）。
  if (!recipe && !continuation && /^\s*:(?!=|:=)/.test(rest)) {
    const linePrefix = stream.string.slice(0, stream.start).trim();
    return linePrefix === "" || linePrefix.endsWith(":") ? "propertyName" : null;
  }
  if (!recipe && !continuation && DIRECTIVES.has(word)) return "keyword";
  return null;
}

const makefileParser: StreamParser<MakefileState> = {
  name: "makefile",
  startState: () => ({ continued: false, inContinuation: false, inRecipe: false }),
  copyState: (state) => ({
    continued: state.continued,
    inContinuation: state.inContinuation,
    inRecipe: state.inRecipe,
  }),
  token: (stream, state) => {
    if (stream.sol()) {
      state.inContinuation = state.continued;
      state.continued = false;
      state.inRecipe =
        (stream.string.startsWith("\t") && !state.inContinuation) || (state.inContinuation && state.inRecipe);
    }
    return tokenBase(stream, state);
  },
  blankLine: (state) => {
    state.continued = false;
    state.inContinuation = false;
    state.inRecipe = false;
    return false;
  },
  languageData: {
    commentTokens: { line: "#" },
  },
};

/** Makefile 语言扩展。 */
let cached: Extension | undefined;

export function makefileLanguage(): Extension {
  cached ??= StreamLanguage.define(makefileParser);
  return cached;
}
