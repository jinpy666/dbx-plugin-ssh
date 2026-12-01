// @vitest-environment happy-dom（RTFJS 渲染等价测试需要 DOM）
// internDuplicateLiterals 构建插件单测：
//   1. 去重基本语义 + 运行时等价（对改写前后的代码分别求值，比较结果）；
//   2. 不可替换位置（属性键/类成员键/指令/import-export 说明符/标签模板）保持原样；
//   3. 转义与特殊字符（引号、反斜杠、孤立代理项、U+2028）按原样源码文本共享，值不变；
//   4. 校验失败/解析失败时放弃改写（不产出坏代码）；
//   5. 真实依赖回归：对 rtf.js 的真实 bundle（码页表逐字重复的来源）改写后，
//      在多个码页上逐字节扫描渲染，结果与原 bundle 完全一致。

import { describe, expect, it } from "vitest";
import { parseAst as realParse } from "vite";
import fs from "node:fs";
import path from "node:path";
// @ts-expect-error 构建期 .mjs 无类型声明
import { internDuplicateLiteralsInCode } from "./internDuplicateLiterals.mjs";

type Result = { code: string; stats: { groups: number; replacements: number; savedChars: number } } | null;
const intern = (code: string, options: Record<string, unknown> = {}): Result =>
  internDuplicateLiteralsInCode(code, options);

/** 求值：代码把结果写到 globalThis.__r（程序是 ESM 形态，不含 import/export）。 */
function run(code: string): unknown {
  (globalThis as { __r?: unknown }).__r = undefined;
  new Function(code)();
  return (globalThis as { __r?: unknown }).__r;
}

const LONG = "The quick brown fox jumps over the lazy dog, again and again and again.";
const LONG2 = "Zwölf Boxkämpfer jagen Viktor quer über den großen Sylter Deich — und zurück!";

describe("internDuplicateLiterals：基本语义", () => {
  it("重复的长字面量只留一份，运行结果与改写前一致", () => {
    const src = `
      const a = "${LONG}";
      function f() { return "${LONG}" + "!"; }
      const o = { k: "${LONG}", list: ["${LONG2}", "${LONG2}", "${LONG2}"] };
      globalThis.__r = JSON.stringify([a, f(), o, a === f().slice(0, -1)]);
    `;
    const result = intern(src);
    expect(result).not.toBeNull();
    const out = (result as NonNullable<Result>).code;
    expect(out.split(LONG).length - 1).toBe(1); // 仅声明处一份
    expect(out.split(LONG2).length - 1).toBe(1);
    expect(run(out)).toBe(run(src));
    expect((result as NonNullable<Result>).stats.groups).toBe(2);
    expect((result as NonNullable<Result>).stats.replacements).toBe(3 + 3); // LONG×3 + LONG2×3
  });

  it("低于长度阈值 / 低于出现次数 → 不处理（返回 null）", () => {
    expect(intern(`globalThis.__r = ["short", "short", "short"];`)).toBeNull();
    expect(intern(`globalThis.__r = ["${LONG}"];`)).toBeNull();
    expect(intern(`globalThis.__r = ["${LONG}", "${LONG}"];`, { minLength: 500 })).toBeNull();
    expect(intern(`globalThis.__r = ["${LONG}", "${LONG}"];`, { minOccurrences: 3 })).toBeNull();
  });

  it("无插值模板字面量与普通字面量按运行时值归并", () => {
    const src = `globalThis.__r = ["${LONG}", \`${LONG}\`, 'x' + "${LONG}"].join("|");`;
    const result = intern(src) as NonNullable<Result>;
    expect(result).not.toBeNull();
    expect(result.stats.replacements).toBe(3);
    expect(run(result.code)).toBe(run(src));
  });

  it("带插值的模板字面量不动；其中嵌套的普通长字面量仍可被替换", () => {
    const src = `
      const n = 3;
      globalThis.__r = [\`${LONG} \${n}\`, \`${LONG} \${n}\`, \`pre \${"${LONG}"} post\`, "${LONG}"].join("|");
    `;
    const result = intern(src) as NonNullable<Result>;
    expect(result).not.toBeNull();
    expect(run(result.code)).toBe(run(src));
    // 带插值的模板原样保留
    expect(result.code).toContain("`" + LONG + " ${n}`");
  });
});

describe("internDuplicateLiterals：不可替换位置保持语义", () => {
  it("非计算属性键、类成员键保持字符串键；计算键与值位置可替换", () => {
    const src = `
      const o = { "${LONG}": 1, ["${LONG}"]: 2, v: "${LONG}" };
      class C {
        "${LONG2}" = 1;
        static "${LONG2}x" = "${LONG2}";
        ["${LONG2}m"]() { return "${LONG2}"; }
      }
      const c = new C();
      globalThis.__r = JSON.stringify([Object.keys(o), o, Object.getOwnPropertyNames(c), C["${LONG2}x"], c["${LONG2}m"]()]);
    `;
    const result = intern(src) as NonNullable<Result>;
    expect(result).not.toBeNull();
    // 键位置的原始字面量必须原样保留
    expect(result.code).toContain(`{ "${LONG}": 1,`);
    expect(result.code).toContain(`"${LONG2}" = 1;`);
    expect(run(result.code)).toBe(run(src));
  });

  it("指令、import/export 字符串说明符、标签模板、对象解构键保持原样；其余重复值位置照常去重", () => {
    const src = `
      "${LONG}";
      function g() { "${LONG}"; return String.raw\`${LONG}\` + String.raw\`${LONG}\`; }
      const { "${LONG2}": picked = "${LONG2}" } = { "${LONG2}": undefined };
      const keep = ["${LONG2}", "${LONG2}"];
      globalThis.__r = JSON.stringify([g(), picked, keep]);
      export { picked as "${LONG2} exported" };
    `;
    const result = intern(src) as NonNullable<Result>;
    expect(result).not.toBeNull();
    // 说明符 / 指令 / 标签模板 / 解构键位置都不动
    expect(result.code).toContain(`export { picked as "${LONG2} exported" };`);
    expect(result.code).toContain("String.raw`" + LONG + "`");
    expect(result.code).toContain(`const { "${LONG2}": picked =`);
    // 值位置（默认值 + 数组元素）共 3 处被替换
    expect(result.stats.replacements).toBe(3);
    const noExport = (text: string) => text.replace(/export \{[^}]*\};/, "");
    expect(run(noExport(result.code))).toBe(run(noExport(src)));
  });

  it("特殊字符：引号/反斜杠/孤立代理项/U+2028/CJK 按原样源码文本共享，值不变", () => {
    const tricky = "He said \"hi\" and 'bye'\n\\ \ud800 \u2028 😀 中文字符串中文字符串中文字符串";
    const dq = JSON.stringify(tricky); // 双引号形态（孤立代理项/U+2028 被转义成 \uXXXX）
    const sq = "'" + dq.slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'") + "'";
    const tpl = "`" + dq.slice(1, -1).replace(/\\"/g, '"').replace(/`/g, "\\`").replace(/\$\{/g, "\\${") + "`";
    const src = `globalThis.__r = JSON.stringify([ ${dq}, ${dq}, ${sq}, ${tpl} ]);`;
    const result = intern(src) as NonNullable<Result>;
    expect(result).not.toBeNull();
    expect(result.stats.replacements).toBe(4);
    expect(run(result.code)).toBe(run(src));
    expect(JSON.parse(run(result.code) as string)).toEqual([tricky, tricky, tricky, tricky]);
  });

  it("标识符前缀与源码冲突时自动加盐，仍可运行", () => {
    const src = `var __dl0 = "mine"; globalThis.__r = [__dl0, "${LONG}", "${LONG}"].join("|");`;
    const result = intern(src) as NonNullable<Result>;
    expect(result).not.toBeNull();
    expect(result.code).not.toMatch(/var __dl0=/);
    expect(run(result.code)).toBe(run(src));
  });
});

describe("internDuplicateLiterals：失败保护", () => {
  it("源码解析失败 → null + 警告", () => {
    const warnings: string[] = [];
    expect(intern("const = ;", { onWarn: (m: string) => warnings.push(m) })).toBeNull();
    expect(warnings.join()).toContain("解析失败");
  });

  it("改写结果未通过语法校验 → 放弃改写（null）+ 警告", () => {
    const warnings: string[] = [];
    let calls = 0;
    // 第一次（源码）按真实解析，第二次（校验输出）强制抛错
    const result = internDuplicateLiteralsInCode(`globalThis.__r = ["${LONG}", "${LONG}"];`, {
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

// ---------------------------------------------------------------------------
// 真实依赖回归：rtf.js 码页表
// ---------------------------------------------------------------------------

const RTFJS_DIST = path.resolve(
  __dirname,
  "../node_modules/.pnpm/rtf.js@3.0.9/node_modules/rtf.js/dist/RTFJS.bundle.js",
);

interface RtfDoc {
  render(): Promise<Array<{ textContent: string | null }>>;
}
type RtfjsModule = { Document: new (buffer: ArrayBuffer, settings: Record<string, unknown>) => RtfDoc };

function loadUmd(code: string): RtfjsModule {
  const module = { exports: {} as unknown };
  const stubRequire = () => ({});
  new Function("module", "exports", "require", code).call(globalThis, module, module.exports, stubRequire);
  return module.exports as RtfjsModule;
}

async function renderText(rtfjs: RtfjsModule, codepage: number, bytes: number[]): Promise<string> {
  const escapes = bytes.map((b) => `\\'${b.toString(16).padStart(2, "0")}`).join("");
  const rtf = `{\\rtf1\\ansi\\ansicpg${codepage} ${escapes}}`;
  const buffer = new TextEncoder().encode(rtf).buffer as ArrayBuffer;
  const elements = await new rtfjs.Document(buffer, {}).render();
  return elements.map((el) => el.textContent ?? "").join("\n");
}

describe("真实依赖回归：rtf.js 码页表去重后渲染逐字节一致", () => {
  const source = fs.readFileSync(RTFJS_DIST, "utf8");
  const result = intern(source) as NonNullable<Result>;

  it("改写确实去掉了大量重复（>15% 源码体积）且通过语法校验", () => {
    expect(result).not.toBeNull();
    expect(result.code.length).toBeLessThan(source.length * 0.85);
    expect(result.stats.groups).toBeGreaterThan(300);
  });

  it("双字节码页（932/936/949/950）全部首字节 × 多个尾字节：渲染文本与原 bundle 完全一致", async () => {
    const original = loadUmd(source);
    const interned = loadUmd(result.code);
    const trails = [0x40, 0x41, 0x5a, 0x7e, 0x80, 0xa1, 0xb0, 0xd5, 0xe0, 0xfe];
    let nonAscii = 0;
    for (const codepage of [932, 936, 949, 950]) {
      for (let lead = 0x81; lead <= 0xfe; lead += 1) {
        const bytes: number[] = [];
        for (const trail of trails) bytes.push(lead, trail);
        const a = await renderText(original, codepage, bytes);
        const b = await renderText(interned, codepage, bytes);
        expect(b, `cp${codepage} lead=0x${lead.toString(16)}`).toBe(a);
        nonAscii += [...a].filter((ch) => ch.charCodeAt(0) > 127).length;
      }
    }
    expect(nonAscii).toBeGreaterThan(3_000); // 确实解出了大量 CJK 字符（不是空对空；实测 ~4k）
  }, 120_000);

  it("单字节码页（437/850/874/1250–1258）全部 0x80–0xFF 字节一致", async () => {
    const original = loadUmd(source);
    const interned = loadUmd(result.code);
    const bytes = Array.from({ length: 0x80 }, (_, i) => 0x80 + i);
    for (const codepage of [437, 850, 852, 866, 874, 1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257, 1258]) {
      expect(await renderText(interned, codepage, bytes), `cp${codepage}`).toBe(await renderText(original, codepage, bytes));
    }
  }, 120_000);
});
