// FIG 描述翻译覆盖层：语料遍历与键校验（脚本与 vitest 共用，零依赖）。
//
// 键语法（与 frontend/src/lib/completion/i18n/descriptionOverlay.ts 一致）：
//   key  := seg (" " seg)*          空格分隔：子命令路径 + 末段（子命令名或选项名）
//   seg  := name ("|" name)*        同一节点的别名，名字必须出自语料节点的 name 数组
//   根命令名不入键：`git commit -m|--message` 的键写作 "commit -m|--message"；
//   根级选项直接写 "--version"。持久选项写在定义它的节点路径下，子孙节点自动继承。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "../..");
export const buildDir = path.join(repoRoot, "frontend/vendor/fig-specs/build");
export const tableDir = (locale) =>
  path.join(repoRoot, "frontend/src/lib/completion/i18n", locale);
export const LOCALES = ["zh-CN"];

const asNames = (name) => (Array.isArray(name) ? name : typeof name === "string" ? [name] : []);

/** 加载一个 spec 的默认导出（对象；versioned 函数形态返回 null）。 */
export async function loadSpec(command) {
  const file = path.join(buildDir, `${command}.js`);
  if (!fs.existsSync(file)) return null;
  const mod = await import(pathToFileURL(file).href);
  const spec = mod.default;
  return spec && typeof spec === "object" ? spec : null;
}

/**
 * 遍历 spec，产出全部"有英文描述"的子命令/选项：
 *   { key, kind: "subcommand"|"option", description, persistent, nodes: [names[] ...] }
 * key 为规范形式（每段含全部别名，`|` 连接）。
 */
export function collectEntries(spec) {
  const out = [];
  const walk = (node, pathSegs) => {
    for (const opt of Array.isArray(node.options) ? node.options : []) {
      const names = asNames(opt?.name);
      if (!names.length || typeof opt.description !== "string" || !opt.description) continue;
      out.push({
        key: [...pathSegs, names.join("|")].join(" "),
        kind: "option",
        description: opt.description,
        persistent: opt.isPersistent === true,
      });
    }
    for (const sub of Array.isArray(node.subcommands) ? node.subcommands : []) {
      const names = asNames(sub?.name);
      if (!names.length) continue;
      const segs = [...pathSegs, names.join("|")];
      if (typeof sub.description === "string" && sub.description) {
        out.push({ key: segs.join(" "), kind: "subcommand", description: sub.description, persistent: false });
      }
      walk(sub, segs);
    }
  };
  walk(spec, []);
  return out;
}

/** 校验一个键能否在 spec 中定位到节点；返回 null 表示有效，否则给出原因。 */
export function validateKey(spec, key) {
  const segs = key.split(" ");
  if (segs.some((s) => s === "")) return "键含空段/多余空格";
  let node = spec;
  for (let i = 0; i < segs.length; i++) {
    const alts = segs[i].split("|");
    const last = i === segs.length - 1;
    const match = (cand) => {
      const names = asNames(cand?.name);
      return alts.every((a) => names.includes(a));
    };
    const sub = (Array.isArray(node.subcommands) ? node.subcommands : []).find(match);
    if (!last) {
      if (!sub) return `路径段 "${segs[i]}" 在语料中不存在`;
      node = sub;
      continue;
    }
    if (sub && typeof sub.description === "string" && sub.description) return null;
    const opt = (Array.isArray(node.options) ? node.options : []).find(match);
    if (opt && typeof opt.description === "string" && opt.description) return null;
    return sub || opt ? `"${segs[i]}" 无英文描述` : `末段 "${segs[i]}" 在语料中不存在`;
  }
  return "空键";
}

export function listTables(locale) {
  const dir = tableDir(locale);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -5))
    .sort();
}

export function readTable(locale, command) {
  return JSON.parse(fs.readFileSync(path.join(tableDir(locale), `${command}.json`), "utf8"));
}

/** 展开键的别名组合（与运行时一致），用于覆盖率判定。 */
export function expandKey(key) {
  let acc = [[]];
  for (const seg of key.split(" ")) {
    const alts = seg.split("|");
    acc = acc.flatMap((p) => alts.map((a) => [...p, a]));
  }
  return acc.map((p) => p.join(" "));
}

/** 单命令统计：total / translated / missing（规范键 + 英文描述）/ invalid。 */
export async function commandReport(locale, command) {
  const spec = await loadSpec(command);
  if (!spec) return { command, bundled: false, total: 0, translated: 0, missing: [], invalid: [] };
  const entries = collectEntries(spec);
  const table = fs.existsSync(path.join(tableDir(locale), `${command}.json`))
    ? readTable(locale, command)
    : {};
  const covered = new Set();
  const invalid = [];
  for (const [key, value] of Object.entries(table)) {
    const why = validateKey(spec, key);
    if (why) invalid.push({ key, why });
    else if (typeof value !== "string" || !value.trim()) invalid.push({ key, why: "译文为空/非字符串" });
    else for (const k of expandKey(key)) covered.add(k);
  }
  const isCovered = (entry) => expandKey(entry.key).some((k) => covered.has(k));
  const missing = entries.filter((e) => !isCovered(e));
  return {
    command,
    bundled: true,
    total: entries.length,
    translated: entries.length - missing.length,
    missing,
    invalid,
  };
}
