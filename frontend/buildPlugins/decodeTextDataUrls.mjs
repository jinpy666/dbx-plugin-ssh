// 构建期插件：把"文本类 base64 data URL"改写成 `charset=utf-8,` + encodeURIComponent(明文)。
// issue #326 单文件 UI 体积瘦身。
//
// 背景：Vite 对 `new URL("./x.js", import.meta.url)` 这类资源引用做内联时一律输出
// `data:<mime>;base64,…`。对文本资源（JS / CSS）这是纯损失：base64 让体积 +33%，
// 而且 base64 文本几乎不可压缩（gzip 后仍 ~75%），明文 JS 却能压到 ~25%。主 bundle 里
// 目前有两处：@file-viewer/pptx 的 worker（~580KB 明文 → 774KB base64）与
// @file-viewer 的样式表。
//
// 语义保持：
// - URL 仍是 `data:` 方案（CSP 判定不变）、MIME 不变，只是载荷由 base64 换成
//   百分号编码的同一份 UTF-8 字节，浏览器解码后得到逐字节相同的资源；
// - 只改写"整串就是 data URL"的字符串字面量，且 base64 必须能严格按 UTF-8 解码并
//   重新编码回完全相同的字节（否则原样保留——二进制/非 UTF-8 一律不碰）；
// - 明文以 JSON 字符串字面量嵌入（孤立代理项会被转义，U+2028/2029 在 ES2019+ 合法）；
// - 值位置判定与 internDuplicateLiterals 共用（属性键/指令/import-export 等不改）。
//
// 须排在 internDuplicateLiterals 之前运行（renderChunk 按插件顺序）：明文 JS 里的重复
// 字面量不会被提取（它们在字符串里，不是 AST 字面量），但避免两个插件互相读到对方半成品。

import { parseAst } from "vite";
import { isNonValuePosition, stringValueOf } from "./internDuplicateLiterals.mjs";

const TEXT_DATA_URL = /^data:(text\/javascript|text\/css);base64,([A-Za-z0-9+/]+={0,2})$/;
/** 低于此长度的 data URL 不值得改写（收益可忽略，且避免动到小图标样式）。 */
const MIN_BASE64_LENGTH = 4096;

/** base64 → UTF-8 明文；无法严格往返（非 UTF-8 / 含 BOM 等）→ null。 */
export function decodeUtf8Base64(base64) {
  try {
    const bytes = Buffer.from(base64, "base64");
    // Buffer 对畸形 base64 宽容：要求重新编码后与原串一致（忽略填充差异）
    if (bytes.toString("base64").replace(/=+$/, "") !== base64.replace(/=+$/, "")) return null;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!Buffer.from(text, "utf8").equals(bytes)) return null;
    return text;
  } catch {
    return null;
  }
}

/** 纯函数核心（便于单测）：返回 { code, stats } 或 null（无改动 / 校验失败）。 */
export function decodeTextDataUrlsInCode(code, options = {}) {
  const parse = options.parse ?? ((source) => parseAst(source));
  const warn = options.onWarn ?? (() => {});
  const minBase64Length = options.minBase64Length ?? MIN_BASE64_LENGTH;

  let ast;
  try {
    ast = parse(code);
  } catch (error) {
    warn(`解析失败，跳过 data URL 改写：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }

  const edits = [];
  let savedChars = 0;
  const visit = (node, parent, key) => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, parent, key);
      return;
    }
    if (typeof node.type !== "string") return;
    if (node.end - node.start > minBase64Length) {
      const value = stringValueOf(node);
      if (value !== undefined && value.startsWith("data:text/") && !isNonValuePosition(parent, key)) {
        const match = TEXT_DATA_URL.exec(value);
        const text = match === null || match[2].length < minBase64Length ? null : decodeUtf8Base64(match[2]);
        if (match !== null && text !== null) {
          // Reflect.apply 而非直接 encodeURIComponent(常量)：压缩器会把"纯函数 + 常量实参"
          // 在编译期折叠成百分号编码后的巨大字面量（体积反而 +40%），必须阻止折叠。
          const replacement = `("data:${match[1]};charset=utf-8,"+Reflect.apply(encodeURIComponent,void 0,[${JSON.stringify(text)}]))`;
          edits.push([node.start, node.end, replacement]);
          savedChars += node.end - node.start - replacement.length;
        }
      }
    }
    for (const childKey of Object.keys(node)) {
      if (childKey === "type" || childKey === "start" || childKey === "end") continue;
      visit(node[childKey], node, childKey);
    }
  };
  visit(ast, null, "");
  if (edits.length === 0) return null;

  edits.sort((a, b) => a[0] - b[0]);
  const pieces = [];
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
    warn(`改写结果未通过语法校验，放弃 data URL 改写：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  return { code: output, stats: { replacements: edits.length, savedChars } };
}

/** Vite/rolldown 插件：只在 build 的入口 chunk 上运行。 */
export function decodeTextDataUrls(options = {}) {
  return {
    name: "dbx:decode-text-data-urls",
    apply: "build",
    renderChunk(code, chunk) {
      if (!chunk.isEntry) return null;
      const result = decodeTextDataUrlsInCode(code, {
        ...options,
        onWarn: (message) => this.warn(`[decode-text-data-urls] ${message}`),
      });
      if (result === null) return null;
      console.log(
        `[decode-text-data-urls] ${result.stats.replacements} 处文本 data URL 由 base64 改为明文，预计省 ${(result.stats.savedChars / 1024).toFixed(0)}KB 字符`,
      );
      return { code: result.code, map: null };
    },
  };
}
