// 构建期插件：把主 chunk 里重复出现的长字符串字面量提取为 chunk 顶层 `var`，
// 各处引用换成该变量。issue #326 单文件 UI 体积瘦身。
//
// 为什么有用：依赖包里有大量"逐字相同、位置相距很远"的长字面量——rtf.js 的各代码页表
// （936/949/950/932… 的行字符串在多个码页间逐字重复，CJK 每字 3 字节）、
// @file-viewer 各 renderer 重复内置的同一批文案/元数据等。gzip 窗口只有 32KB，
// 相距远的重复无法被压缩，必须在源码层去重。实测主 bundle：raw -5.9%、gzip -4.5%。
//
// 正确性（按构造保证，不依赖启发式）：
// - 只处理 ESTree 的 string `Literal` 与"无插值、单 quasi"的 `TemplateLiteral`，
//   分组键 = 运行时字符串值（Literal.value / quasi.cooked）：值相同才共用；
// - 常量声明沿用首个出现处的**原样源码文本**（保留其引号/转义），语义不变；
// - 不替换"不是取值位置"的节点：非计算属性键 / 类成员键 / import-export 源与说明符 /
//   指令与孤立表达式语句 / 标签模板的 quasi / ImportAttribute；
// - `var` 提升到 chunk 最前，先于任何模块代码执行，嵌套作用域经闭包可见；
// - 改写后重新 parse 验证语法，失败则放弃改写（原样输出，仅警告）——最坏情况只是体积
//   不瘦，绝不会产出坏 bundle；
// - 仅作用于入口 chunk（单文件构建的唯一 chunk）；内联 worker 走独立构建，不受影响。

import { parseAst } from "vite";

const DEFAULT_MIN_LENGTH = 48;
const DEFAULT_MIN_OCCURRENCES = 2;

/** 取值位置判定：返回 true 表示该字面量不可被替换为标识符。 */
export function isNonValuePosition(parent, key) {
  if (!parent) return true;
  switch (parent.type) {
    case "Property":
    case "PropertyDefinition":
    case "MethodDefinition":
    case "AccessorProperty":
      return key === "key" && !parent.computed;
    case "ImportDeclaration":
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration":
    case "ExportDefaultDeclaration":
    case "ImportExpression":
    case "ImportAttribute":
    case "ImportSpecifier":
    case "ExportSpecifier":
    case "ImportNamespaceSpecifier":
    case "ExportNamespaceSpecifier":
      return true;
    case "ExpressionStatement": // 指令（"use strict"）或孤立字面量语句
      return true;
    case "TaggedTemplateExpression":
      return key === "quasi";
    case "TSLiteralType":
    case "TSEnumMember":
    case "TSModuleDeclaration":
      return true;
    default:
      return false;
  }
}

/** 字面量节点 → 运行时字符串值；不适用则 undefined。 */
export function stringValueOf(node) {
  if (node.type === "Literal") return typeof node.value === "string" ? node.value : undefined;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1) {
    const cooked = node.quasis[0].value.cooked;
    return typeof cooked === "string" ? cooked : undefined;
  }
  return undefined;
}

/**
 * 纯函数核心（便于单测）：对一段 ESM 代码做重复长字面量提取。
 * 返回 { code, stats }；无可去重项 / 校验失败 → null。
 *
 * @param {string} code
 * @param {{ minLength?: number, minOccurrences?: number, parse?: (code: string) => unknown,
 *           onWarn?: (message: string) => void, namePrefix?: string }} [options]
 */
export function internDuplicateLiteralsInCode(code, options = {}) {
  const minLength = options.minLength ?? DEFAULT_MIN_LENGTH;
  const minOccurrences = options.minOccurrences ?? DEFAULT_MIN_OCCURRENCES;
  const parse = options.parse ?? ((source) => parseAst(source));
  const namePrefix = options.namePrefix ?? "__dl";
  const warn = options.onWarn ?? (() => {});

  let ast;
  try {
    ast = parse(code);
  } catch (error) {
    warn(`解析失败，跳过字面量去重：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }

  /** @type {Map<string, { raw: string, nodes: Array<[number, number]> }>} */
  const groups = new Map();
  const visit = (node, parent, key) => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, parent, key);
      return;
    }
    if (typeof node.type !== "string") return;
    if (node.end - node.start >= minLength) {
      const value = stringValueOf(node);
      if (value !== undefined && !isNonValuePosition(parent, key)) {
        let group = groups.get(value);
        if (group === undefined) {
          group = { raw: code.slice(node.start, node.end), nodes: [] };
          groups.set(value, group);
        }
        group.nodes.push([node.start, node.end]);
      }
    }
    for (const childKey of Object.keys(node)) {
      if (childKey === "type" || childKey === "start" || childKey === "end") continue;
      visit(node[childKey], node, childKey);
    }
  };
  visit(ast, null, "");

  const duplicated = [];
  for (const group of groups.values()) if (group.nodes.length >= minOccurrences) duplicated.push(group);
  if (duplicated.length === 0) return null;
  // 收益大的先分配（短名）；同收益按首次出现位置，输出确定
  duplicated.sort(
    (a, b) =>
      (b.nodes.length - 1) * b.raw.length - (a.nodes.length - 1) * a.raw.length || a.nodes[0][0] - b.nodes[0][0],
  );

  // 标识符不得与现有源码冲突：前缀在源码中出现则加盐直到唯一
  let prefix = namePrefix;
  let salt = 0;
  while (code.includes(prefix)) {
    salt += 1;
    prefix = `${namePrefix}${salt}_`;
  }

  const declarations = [];
  const edits = [];
  let savedChars = 0;
  duplicated.forEach((group, index) => {
    const name = `${prefix}${index.toString(36)}`;
    declarations.push(`var ${name}=${group.raw};`);
    for (const [start, end] of group.nodes) edits.push([start, end, name]);
    savedChars += (group.nodes.length - 1) * group.raw.length - name.length * group.nodes.length;
  });
  edits.sort((a, b) => a[0] - b[0]);

  const pieces = [declarations.join("\n"), "\n"];
  let cursor = 0;
  for (const [start, end, replacement] of edits) {
    pieces.push(code.slice(cursor, start), replacement);
    cursor = end;
  }
  pieces.push(code.slice(cursor));
  const output = pieces.join("");

  try {
    parse(output);
  } catch (error) {
    warn(`改写结果未通过语法校验，放弃字面量去重：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  return {
    code: output,
    stats: { groups: duplicated.length, replacements: edits.length, savedChars },
  };
}

/** Vite/rolldown 插件：只在 build 的入口 chunk 上运行。 */
export function internDuplicateLiterals(options = {}) {
  return {
    name: "dbx:intern-duplicate-literals",
    apply: "build",
    renderChunk(code, chunk) {
      if (!chunk.isEntry) return null;
      const started = performance.now();
      const result = internDuplicateLiteralsInCode(code, {
        ...options,
        onWarn: (message) => this.warn(`[intern-duplicate-literals] ${message}`),
      });
      if (result === null) return null;
      console.log(
        `[intern-duplicate-literals] ${result.stats.groups} 组重复字面量 / ${result.stats.replacements} 处引用，` +
          `预计省 ${(result.stats.savedChars / 1024).toFixed(0)}KB 字符（${(performance.now() - started).toFixed(0)}ms）`,
      );
      return { code: result.code, map: null };
    },
  };
}
