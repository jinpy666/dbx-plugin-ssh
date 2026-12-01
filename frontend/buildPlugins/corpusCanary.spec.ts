// corpusCanary 单测：金丝雀挑选的唯一性 + 断言的三种结局（0 / 1 / 2 次）。
import { describe, expect, it } from "vitest";
import path from "node:path";
// @ts-expect-error 构建期 .mjs 无类型声明
import { assertCorpusInlinedOnce, pickCorpusCanary } from "./corpusCanary.mjs";

const CORPUS = path.resolve(__dirname, "../vendor/fig-specs/build");

describe("corpusCanary", () => {
  it("在真实语料里挑出一段只出现一次的描述文本（仅含安全字符）", async () => {
    const canary: string = await pickCorpusCanary(CORPUS);
    expect(canary.length).toBeGreaterThanOrEqual(60);
    expect(canary).toMatch(/^[A-Za-z0-9 ,.-]+$/);
  });

  it("语料目录里没有候选时给出可操作的报错", async () => {
    await expect(pickCorpusCanary(path.resolve(__dirname, "../src/lib/completion/core"))).rejects.toThrow(/corpusCanary/);
  });

  it("产物中恰好 1 次通过；0 次（语料丢失）与 2 次（重复内联）都抛错", () => {
    const canary = "a unique description used as a canary inside the corpus, long enough";
    expect(() => assertCorpusInlinedOnce(`x ${canary} y`, canary)).not.toThrow();
    expect(() => assertCorpusInlinedOnce("nothing here", canary)).toThrow(/出现 0 次/);
    expect(() => assertCorpusInlinedOnce(`${canary} ... ${canary}`, canary)).toThrow(/出现 2 次.*inline worker/);
  });
});
