// decodeTextDataUrls 构建插件单测：文本类 base64 data URL → 明文（charset=utf-8 + 百分号编码）。
//   - 往返逐字节一致；只动"整串就是 JS/CSS base64 data URL"的值位置字面量；
//   - 二进制 / 非 UTF-8 / 非文本 MIME / 过短 / 属性键 / 指令一律不碰；
//   - 真实依赖回归：@file-viewer/pptx 的 worker 经改写后得到逐字节相同的 UTF-8 资源，
//     且改写产物含 Reflect.apply（阻止压缩器把 encodeURIComponent(常量) 折叠回巨大字面量）。

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
// @ts-expect-error 构建期 .mjs 无类型声明
import { decodeTextDataUrlsInCode, decodeUtf8Base64 } from "./decodeTextDataUrls.mjs";

type Result = { code: string; stats: { replacements: number; savedChars: number } } | null;
const decode = (code: string, options: Record<string, unknown> = {}): Result =>
  decodeTextDataUrlsInCode(code, { minBase64Length: 16, ...options });

function run(code: string): unknown {
  (globalThis as { __r?: unknown }).__r = undefined;
  new Function(code)();
  return (globalThis as { __r?: unknown }).__r;
}

const b64 = (text: string | Uint8Array) => Buffer.from(text as string).toString("base64");
/** data URL → 明文（按 charset=utf-8 百分号编码形态解码）。 */
const textOfPercentUrl = (url: string) => decodeURIComponent(url.slice(url.indexOf(",") + 1));

const WORKER_TEXT = 'self.onmessage=e=>{postMessage({ok:"✓ 中文 \\n",q:\'"\',n:1})};\n/* é — */';

describe("decodeUtf8Base64", () => {
  it("合法 UTF-8 往返；非 UTF-8 / 畸形 base64 → null", () => {
    expect(decodeUtf8Base64(b64(WORKER_TEXT))).toBe(WORKER_TEXT);
    expect(decodeUtf8Base64(b64(new Uint8Array([0xff, 0xfe, 0x00, 0x80])))).toBeNull(); // 非法 UTF-8（wasm 等二进制）
    expect(decodeUtf8Base64("not*base64!")).toBeNull();
    expect(decodeUtf8Base64("QUJD*")).toBeNull(); // 含非法字符
  });

  it("含 BOM 的文本按原字节保留（不剥 BOM）", () => {
    const bom = "\uFEFF" + "body{margin:0}";
    expect(decodeUtf8Base64(b64(bom))).toBe(bom);
  });
});

describe("decodeTextDataUrls：改写语义", () => {
  it("JS / CSS data URL → 明文表达式；求值后的 URL 解码回逐字节相同的文本", () => {
    const css = "body{background:url('x.png')}\n.中文{content:\"\\201C\"}";
    const src = `globalThis.__r = JSON.stringify([ "data:text/javascript;base64,${b64(WORKER_TEXT)}", \`data:text/css;base64,${b64(css)}\` ]);`;
    const result = decode(src) as NonNullable<Result>;
    expect(result).not.toBeNull();
    expect(result.stats.replacements).toBe(2);
    expect(result.code).toContain("Reflect.apply(encodeURIComponent");
    expect(result.code).not.toContain("base64");
    const [js, style] = JSON.parse(run(result.code) as string) as string[];
    expect(js.startsWith("data:text/javascript;charset=utf-8,")).toBe(true);
    expect(style.startsWith("data:text/css;charset=utf-8,")).toBe(true);
    expect(textOfPercentUrl(js)).toBe(WORKER_TEXT);
    expect(textOfPercentUrl(style)).toBe(css);
    // 仍是合法 data URL：协议 data:，URL 解析不抛
    expect(new URL(js).protocol).toBe("data:");
  });

  it("作为 new URL(...) 参数 / 赋值右值同样可用：URL 协议 data:，载荷解码后即原文", () => {
    const src = `const u = new URL("data:text/javascript;base64,${b64(WORKER_TEXT)}"); globalThis.__r = [u.protocol, u.href];`;
    const result = decode(src) as NonNullable<Result>;
    const [protocol, href] = run(result.code) as string[];
    expect(protocol).toBe("data:");
    expect(textOfPercentUrl(href)).toBe(WORKER_TEXT);
  });

  it("不碰：二进制/非 UTF-8、非文本 MIME、过短、非整串 data URL、属性键、指令", () => {
    const wasm = `data:application/octet-stream;base64,${b64(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0xff, 0xfe, 0x80]))}`;
    const png = `data:image/png;base64,${b64(WORKER_TEXT)}`;
    const notUtf8 = `data:text/javascript;base64,${b64(new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41]))}`;
    const partial = `x data:text/javascript;base64,${b64(WORKER_TEXT)}`;
    const key = `data:text/javascript;base64,${b64(WORKER_TEXT)}`;
    const src = `
      "${key}";
      const o = { "${key}": 1 };
      globalThis.__r = [${JSON.stringify(wasm)}, ${JSON.stringify(png)}, ${JSON.stringify(notUtf8)}, ${JSON.stringify(partial)}, Object.keys(o)[0]];
    `;
    expect(decode(src)).toBeNull();
    // 过短（低于阈值）不改写
    expect(decodeTextDataUrlsInCode(`globalThis.__r = "data:text/css;base64,${b64("a{b:c}")}";`, { minBase64Length: 4096 })).toBeNull();
  });

  it("解析失败 / 校验失败 → null + 警告，不产出坏代码", () => {
    const warnings: string[] = [];
    expect(decode("const = ;", { onWarn: (m: string) => warnings.push(m) })).toBeNull();
    expect(warnings.join()).toContain("解析失败");

    let calls = 0;
    const ok = `globalThis.__r = "data:text/css;base64,${b64("a{b:c}".repeat(4))}";`;
    const result = decodeTextDataUrlsInCode(ok, {
      minBase64Length: 16,
      onWarn: (m: string) => warnings.push(m),
      parse: (code: string) => {
        calls += 1;
        if (calls === 2) throw new Error("boom");
        return realParse(code);
      },
    });
    expect(result).toBeNull();
    expect(warnings.join()).toContain("未通过语法校验");
  });
});

import { parseAst as realParse } from "vite";

describe("真实依赖回归：@file-viewer/pptx worker", () => {
  const requireHere = createRequire(import.meta.url);
  const requireFromPresentation = createRequire(requireHere.resolve("@file-viewer/renderer-presentation/package.json"));
  const requireFromRendererPptx = createRequire(requireFromPresentation.resolve("@file-viewer/renderer-pptx/package.json"));
  const pptxPkg = requireFromRendererPptx.resolve("@file-viewer/pptx/package.json");
  const worker = path.resolve(path.dirname(pptxPkg), "dist/worker/pptx.worker.js");

  it("改写后得到逐字节相同的 UTF-8 资源，且体积显著下降", () => {
    const bytes = fs.readFileSync(worker);
    const original = `globalThis.__r = new URL("data:text/javascript;base64,${bytes.toString("base64")}").href;`;
    const result = decodeTextDataUrlsInCode(original) as NonNullable<Result>; // 默认阈值（4096）
    expect(result).not.toBeNull();
    expect(result.code.length).toBeLessThan(original.length * 0.85);
    const href = run(result.code) as string;
    expect(href.startsWith("data:text/javascript;charset=utf-8,")).toBe(true);
    expect(Buffer.from(textOfPercentUrl(href), "utf8").equals(bytes)).toBe(true);
  });
});
