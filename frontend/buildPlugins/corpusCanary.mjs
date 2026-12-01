// 构建护栏：FIG 语料在单文件 UI 里只能内联一份（issue #326）。
//
// 背景：语料约 4.4MB（min）。此前主 bundle 与 inline worker 各打包一份，体积翻倍。
// 现在 worker 不 import 语料（figSourceEngine 与 figCompletionSource 拆分，语料经
// specTransfer 按需从主线程取）。这里挑一段"语料里只出现一次"的描述文本做金丝雀，
// build.mjs 在产物里数它的出现次数：恰好 1 次才合格；>1 说明语料又被重复内联
// （例如有人让 worker 重新 import 了 spec-manifest），0 说明语料被误删。
//
// 金丝雀只取 [A-Za-z0-9 ,.-] 字符（不含引号/反斜杠/换行）：经压缩器改写引号风格、
// 转义、字符串提取（internDuplicateLiterals）后文本内容不变，可直接子串计数。

import fs from "node:fs/promises";
import path from "node:path";

const CANDIDATE = /description: "([A-Za-z0-9 ,.-]{60,200})"/g;

async function listJsFiles(directory) {
  const out = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) out.push(...(await listJsFiles(full)));
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out.sort();
}

/**
 * 在语料目录（vendor/fig-specs/build）里挑一个只出现一次的描述文本。
 * @returns {Promise<string>}
 */
export async function pickCorpusCanary(corpusDirectory) {
  const files = await listJsFiles(corpusDirectory);
  const texts = await Promise.all(files.map((file) => fs.readFile(file, "utf8")));
  const all = texts.join("\n");
  for (const text of texts) {
    for (const match of text.matchAll(CANDIDATE)) {
      const candidate = match[1];
      if (all.split(candidate).length - 1 === 1) return candidate;
    }
  }
  throw new Error(`corpusCanary: ${corpusDirectory} 里找不到唯一出现的描述文本，请更新 buildPlugins/corpusCanary.mjs`);
}

/**
 * 断言产物里语料金丝雀恰好出现一次。
 * @param {string} html  最终自包含 html
 * @param {string} canary pickCorpusCanary 的结果
 */
export function assertCorpusInlinedOnce(html, canary) {
  const count = html.split(canary).length - 1;
  if (count !== 1) {
    throw new Error(
      `FIG 语料应只内联一份，金丝雀文本在产物中出现 ${count} 次（预期 1）。` +
        (count > 1
          ? "疑似 inline worker 又 import 了语料（见 figSourceEngine.ts / specTransfer.ts 头注释）。"
          : "语料疑似被误删或未打入产物。"),
    );
  }
}
