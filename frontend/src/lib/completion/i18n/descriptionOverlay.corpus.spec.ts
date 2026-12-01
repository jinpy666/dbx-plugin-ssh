// 译表 ↔ 语料一致性门禁（issue #263，防译文键漂移/失效）：
//   1. 每个译表的键必须能在 vendored FIG 语料中定位到有英文描述的节点；
//   2. 译文必须非空字符串；
//   3. 译表对应的命令必须在入包 manifest 中（文件名 = manifest 命令名）；
//   4. 至少覆盖一条描述（避免只增空表）。
// 校验逻辑与 scripts/fig_i18n.mjs CLI 共用 scripts/fig_i18n/lib.mjs（零依赖），
// 运行期经 @vite-ignore 的动态 import 加载（scripts/ 在 vitest root 之外）。

import { describe, expect, it } from "vitest";

// frontend/src/lib/completion/i18n/ → 仓库根（上溯 5 级）。
// 前端 tsconfig 无 @types/node（types: ["vite/client"]），node 内建模块仅在
// 运行时（vitest node 环境）动态 import，不进类型层；scripts/ 在 vitest root
// 之外，lib.mjs 以 @vite-ignore 的文件 URL 动态加载（与 CLI 共用同一实现）。
const libUrl = new URL("../../../../../scripts/fig_i18n/lib.mjs", import.meta.url).href;

interface CommandReport {
  command: string;
  bundled: boolean;
  total: number;
  translated: number;
  invalid: { key: string; why: string }[];
}

const loadLib = async (): Promise<{
  listTables: (locale: string) => string[];
  commandReport: (locale: string, command: string) => Promise<CommandReport>;
}> => await import(/* @vite-ignore */ libUrl);

describe("zh-CN 译表与 vendored 语料一致性", () => {
  it("scripts/fig_i18n/lib.mjs 存在（共享校验实现）", { timeout: 30_000 }, async () => {
    expect(typeof loadLib).toBe("function");
    const lib = await loadLib();
    expect(typeof lib.commandReport).toBe("function");
  });

  it("全部译表的键都存在于语料且译文非空（键漂移即失败）", { timeout: 120_000 }, async () => {
    const lib = await loadLib();
    const tables = lib.listTables("zh-CN");
    expect(tables.length).toBeGreaterThan(0);
    const problems: string[] = [];
    for (const command of tables) {
      const report = await lib.commandReport("zh-CN", command);
      if (!report.bundled) problems.push(`${command}: 语料/manifest 中不存在该命令`);
      if (report.translated === 0) problems.push(`${command}: 译表未覆盖任何描述`);
      for (const invalid of report.invalid) {
        problems.push(`${command}: 键 "${invalid.key}" 失效 — ${invalid.why}`);
      }
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });
});
