// 高频命令译表覆盖率下限（issue #263）：git / docker 是补全弹窗里描述条数最多、
// 使用频率最高的两个命令，译文覆盖率不得回退到 98% 以下（语料同步后新增的英文描述
// 需要及时补译，或在 PR 里说明原因）。其余命令的一致性由 corpus.spec 保证。
// 与 corpus.spec 相同：经 @vite-ignore 的动态 import 复用 scripts/fig_i18n/lib.mjs。

import { describe, expect, it } from "vitest";

const libUrl = new URL("../../../../../scripts/fig_i18n/lib.mjs", import.meta.url).href;

interface CommandReport {
  command: string;
  bundled: boolean;
  total: number;
  translated: number;
}

const loadLib = async (): Promise<{
  commandReport: (locale: string, command: string) => Promise<CommandReport>;
}> => await import(/* @vite-ignore */ libUrl);

const FLOOR = 0.98;

describe("zh-CN 高频命令译表覆盖率下限", () => {
  for (const command of ["git", "docker"]) {
    it(`${command} 覆盖率 ≥ ${FLOOR * 100}%`, { timeout: 60_000 }, async () => {
      const lib = await loadLib();
      const report = await lib.commandReport("zh-CN", command);
      expect(report.bundled).toBe(true);
      expect(report.total).toBeGreaterThan(0);
      expect(report.translated / report.total).toBeGreaterThanOrEqual(FLOOR);
    });
  }
});
