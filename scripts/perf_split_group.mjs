#!/usr/bin/env node
/**
 * perf_split_group.mjs — 分屏组（?splitconns=N）性能实测（#327 遗留）。
 *
 * 用 vite dev server + mock 夹具 + 系统 Chrome（playwright-core，/tmp/dbx-ui-mock）：
 *  - 首屏：goto → N 个窗格全部 connected 的耗时；
 *  - 内存：CDP Performance.getMetrics（JSHeapUsedSize/Nodes，GC 后）+ 渲染进程 RSS
 *    （xterm 缓冲是 TypedArray，不计入 JS 堆，必须看 RSS）；
 *  - 洪泛：向全部副屏各灌 FLOOD_LINES 行输出（填 scrollback），测 RSS 与长任务；
 *  - 滚动帧率：在网格上滚轮；输入帧率：主终端连续键入；rAF 间隔统计 fps / p95。
 *
 * 缺 playwright-core / Chrome 时 SKIP（exit 0）。仅输出 JSON，不写仓库文件。
 *
 * Usage: node scripts/perf_split_group.mjs [--panes 19] [--flood 20000] [--width 1440] [--height 900] [--label before]
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, item, index, all) => {
  if (item.startsWith("--")) acc.push([item.slice(2), all[index + 1] && !all[index + 1].startsWith("--") ? all[index + 1] : "1"]);
  return acc;
}, []));
const PANES = Number(args.panes ?? 19);
const FLOOD_LINES = Number(args.flood ?? 20000);
const WIDTH = Number(args.width ?? 1440);
const HEIGHT = Number(args.height ?? 900);
const LABEL = args.label ?? "run";

function skip(reason) {
  console.log(`SKIP: ${reason}`);
  process.exit(process.env.DBX_SMOKE_STRICT === "1" ? 1 : 0);
}

let chromium;
for (const dir of ["/tmp/dbx-ui-mock"]) {
  if (!existsSync(join(dir, "node_modules/playwright-core/index.mjs"))) continue;
  ({ chromium } = await import(pathToFileURL(join(dir, "node_modules/playwright-core/index.mjs")).href));
  break;
}
if (!chromium) skip("playwright-core not available at /tmp/dbx-ui-mock");

const vite = spawn(process.execPath, [join(ROOT, "frontend", "node_modules", "vite", "bin", "vite.js")], {
  cwd: join(ROOT, "frontend"),
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, NO_COLOR: "1" },
});
let out = "";
vite.stdout.on("data", (d) => { out += String(d); });
vite.stderr.on("data", () => {});
let baseUrl = "";
for (const deadline = Date.now() + 120_000; Date.now() < deadline;) {
  const match = /(https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+)\//.exec(out);
  if (match) { baseUrl = `${match[1]}/mock.html`; break; }
  await sleep(300);
}
if (!baseUrl) { vite.kill(); skip("vite did not start"); }

const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--enable-precise-memory-info", "--js-flags=--expose-gc"] });
const result = { label: LABEL, panes: PANES, viewport: `${WIDTH}x${HEIGHT}`, floodLines: FLOOD_LINES };
try {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  // 渲染进程 RSS：按本次 playwright 临时 profile 过滤 ps 里的 --type=renderer 进程并求和
  //（xterm 缓冲/DOM 不全在 JS 堆里）。找不到返回 null。
  const rendererRssMb = () => {
    try {
      const lines = execFileSync("ps", ["-A", "-o", "rss=,command="]).toString().split("\n");
      const profiles = lines.filter((l) => /--user-data-dir=\S*playwright_chromiumdev_profile/.test(l) && /--remote-debugging-pipe/.test(l) && !/--type=/.test(l));
      const profile = profiles.length ? /--user-data-dir=(\S+)/.exec(profiles[profiles.length - 1])?.[1] : "";
      if (!profile) return null;
      const kb = lines.filter((l) => l.includes("--type=renderer") && l.includes(profile)).reduce((sum, l) => sum + (Number(l.trim().split(/\s+/)[0]) || 0), 0);
      return kb ? +(kb / 1024).toFixed(1) : null;
    } catch { return null; }
  };
  const snapshot = async (tag) => {
    await cdp.send("HeapProfiler.collectGarbage").catch(() => undefined);
    const metrics = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
    return {
      tag,
      jsHeapUsedMB: +(metrics.JSHeapUsedSize / 1048576).toFixed(1),
      domNodes: metrics.Nodes,
      rendererRssMB: rendererRssMb(),
      scriptSec: +metrics.ScriptDuration.toFixed(2),
      layouts: metrics.LayoutCount,
    };
  };
  const frameProbe = (durationMs) => page.evaluate((ms) => new Promise((resolve) => {
    const deltas = [];
    let last = performance.now();
    const start = last;
    const tick = (now) => {
      deltas.push(now - last);
      last = now;
      if (now - start < ms) requestAnimationFrame(tick); else {
        const sorted = [...deltas].sort((a, b) => a - b);
        resolve({ frames: deltas.length, fps: +(deltas.length / ((now - start) / 1000)).toFixed(1), p95Ms: +sorted[Math.floor(sorted.length * 0.95)].toFixed(1), maxMs: +sorted[sorted.length - 1].toFixed(1) });
      }
    };
    requestAnimationFrame(tick);
  }), durationMs);

  const t0 = Date.now();
  await page.goto(`${baseUrl}?render=dom&splitconns=${PANES}&splitnofail=1&rw=1`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction((n) => document.querySelectorAll(".split-pane[data-state=connected]").length >= n, PANES, { timeout: 60_000 });
  result.firstScreenMs = Date.now() - t0;
  await sleep(1500);
  result.afterOpen = await snapshot("afterOpen");

  // 洪泛前基线：空闲帧率
  result.idleFrames = await frameProbe(2000);

  // 滚动：网格上滚轮
  await page.mouse.move(WIDTH * 0.8, HEIGHT * 0.5);
  const scrollP = frameProbe(2500);
  for (let i = 0; i < 25; i += 1) { await page.mouse.wheel(0, i % 2 ? -300 : 300); await sleep(80); }
  result.scrollFrames = await scrollP;

  // 输入：主终端连续键入
  await page.mouse.click(120, HEIGHT * 0.5); // 分屏列覆盖主终端中心，点左缘
  const typeP = frameProbe(2500);
  await page.keyboard.type("echo performance-probe-0123456789", { delay: 20 });
  result.inputFrames = await typeP;

  // 洪泛：分块灌入，填满各窗格 scrollback
  await page.evaluate(() => {
    window.__longTasks = 0;
    window.__longTaskMs = 0;
    new PerformanceObserver((list) => { for (const e of list.getEntries()) { window.__longTasks += 1; window.__longTaskMs += e.duration; } }).observe({ entryTypes: ["longtask"] });
  });
  const floodStart = Date.now();
  const chunk = 2000;
  for (let sent = 0; sent < FLOOD_LINES; sent += chunk) {
    await page.evaluate((n) => window.__dbxMockFloodSplit(n), Math.min(chunk, FLOOD_LINES - sent));
    await sleep(120);
  }
  result.floodEnqueueMs = Date.now() - floodStart;
  await sleep(4000);
  result.afterFlood = await snapshot("afterFlood");
  result.longTasksDuringFlood = await page.evaluate(() => ({ count: window.__longTasks, totalMs: Math.round(window.__longTaskMs) }));

  // 洪泛后再测滚动/输入（缓冲已满）
  const scrollP2 = frameProbe(2500);
  for (let i = 0; i < 25; i += 1) { await page.mouse.wheel(0, i % 2 ? -300 : 300); await sleep(80); }
  result.scrollFramesAfterFlood = await scrollP2;
  const typeP2 = frameProbe(2500);
  await page.keyboard.type("echo second-probe-0123456789", { delay: 20 });
  result.inputFramesAfterFlood = await typeP2;
  // 洪泛进行中的输入/帧率（持续输出 + 键入）
  const busyP = frameProbe(3000);
  const busyFlood = (async () => { for (let i = 0; i < 6; i += 1) { await page.evaluate(() => window.__dbxMockFloodSplit(500)); await sleep(450); } })();
  await page.keyboard.type("echo busy-0123456789", { delay: 30 });
  await busyFlood;
  result.busyFrames = await busyP;
  result.scrollbackSetting = await page.evaluate(() => {
    const t = document.querySelector(".split-pane .xterm");
    return t ? "xterm-present" : "no-xterm";
  });
} finally {
  await browser.close();
  vite.kill();
}
console.log(JSON.stringify(result, null, 2));
