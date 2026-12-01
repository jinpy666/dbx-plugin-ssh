#!/usr/bin/env node
// FIG 命令补全描述翻译：覆盖率 / 缺失键 / 键校验 CLI（零联网，读 vendored 语料）。
//
//   node scripts/fig_i18n.mjs stats [--locale zh-CN] [--all]   覆盖率统计（默认只列已有译表的命令；--all 含全部入包命令的汇总）
//   node scripts/fig_i18n.mjs missing <command> [--json]       列出某命令缺失的描述键（含英文原文，可直接复制进译表）
//   node scripts/fig_i18n.mjs check [--locale zh-CN]           校验：译表键必须存在于语料、译文非空；失败非零退出
//
// 译表位置：frontend/src/lib/completion/i18n/<locale>/<command>.json（键语法见 scripts/fig_i18n/lib.mjs）。

import fs from "node:fs";
import path from "node:path";
import { LOCALES, buildDir, commandReport, listTables } from "./fig_i18n/lib.mjs";

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name) => args.includes(name);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const locale = opt("--locale", "zh-CN");
if (!LOCALES.includes(locale)) {
  console.error(`未知 locale: ${locale}（支持 ${LOCALES.join(", ")}）`);
  process.exit(2);
}
const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) : "0.0") + "%";

if (cmd === "stats") {
  const tables = listTables(locale);
  let total = 0;
  let done = 0;
  const rows = [];
  for (const c of tables) {
    const r = await commandReport(locale, c);
    total += r.total;
    done += r.translated;
    rows.push(r);
  }
  rows.sort((a, b) => b.translated - a.translated);
  for (const r of rows) {
    console.log(`${r.command.padEnd(12)} ${String(r.translated).padStart(5)} / ${String(r.total).padEnd(5)} ${pct(r.translated, r.total)}`);
  }
  console.log(`-- ${tables.length} 个命令已有译表；已译 ${done} / 这些命令的描述总数 ${total}（${pct(done, total)}）`);
  if (flag("--all")) {
    let all = 0;
    const walk = (dir, prefix) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (f.isDirectory()) walk(path.join(dir, f.name), `${prefix}${f.name}/`);
        else if (f.name.endsWith(".js") && prefix === "") all++;
      }
    };
    walk(buildDir, "");
    console.log(`-- 入包根 spec 共 ${all} 个；译表覆盖 ${tables.length} 个（${pct(tables.length, all)}）`);
  }
} else if (cmd === "missing") {
  const c = args[1];
  if (!c || c.startsWith("--")) {
    console.error("用法: node scripts/fig_i18n.mjs missing <command> [--json]");
    process.exit(2);
  }
  const r = await commandReport(locale, c);
  if (!r.bundled) {
    console.error(`语料中没有 ${c}（未入包；见 docs/fig-specs-size-report.md）`);
    process.exit(1);
  }
  if (flag("--json")) {
    console.log(JSON.stringify(Object.fromEntries(r.missing.map((e) => [e.key, ""])), null, 2));
  } else {
    for (const e of r.missing) console.log(`${e.key}\t${e.description.replace(/\s+/g, " ")}`);
    console.error(`-- ${c}: 已译 ${r.translated} / ${r.total}（${pct(r.translated, r.total)}），缺 ${r.missing.length}`);
  }
} else if (cmd === "check") {
  let bad = 0;
  for (const c of listTables(locale)) {
    const r = await commandReport(locale, c);
    if (!r.bundled) {
      console.error(`${c}: 语料中不存在该命令（译表文件名必须等于 manifest 命令名）`);
      bad++;
      continue;
    }
    for (const i of r.invalid) {
      console.error(`${c}: 失效键 "${i.key}" — ${i.why}`);
      bad++;
    }
  }
  if (bad) {
    console.error(`fig_i18n check: ${bad} 个问题`);
    process.exit(1);
  }
  console.log(`fig_i18n check: ${listTables(locale).length} 个译表全部有效`);
} else {
  console.error("用法: node scripts/fig_i18n.mjs <stats|missing|check> [...]");
  process.exit(2);
}
