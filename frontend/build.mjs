import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import vue from "@vitejs/plugin-vue";
import tailwindcss from "@tailwindcss/vite";
import { internDuplicateLiterals } from "./buildPlugins/internDuplicateLiterals.mjs";
import { decodeTextDataUrls } from "./buildPlugins/decodeTextDataUrls.mjs";
import { assertCorpusInlinedOnce, pickCorpusCanary } from "./buildPlugins/corpusCanary.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const temporary = path.join(root, "dist");
const output = path.resolve(root, "../ui");

await build({
  root,
  configFile: false,
  // 体积瘦身插件（均只作用于入口 chunk，顺序有意义，详见各插件头注释）：
  // - decodeTextDataUrls：文本类 base64 data URL（pptx worker / 样式表）改为明文；
  // - internDuplicateLiterals：重复长字面量（rtf.js 码页表等）提取为单份常量。
  plugins: [vue(), tailwindcss(), decodeTextDataUrls(), internDuplicateLiterals()],
  base: "./",
  resolve: {
    alias: {
      "@": path.resolve(root, "src"),
    },
  },
  build: {
    outDir: temporary,
    emptyOutDir: true,
    cssCodeSplit: false,
    assetsInlineLimit: 10 * 1024 * 1024,
    // rolldown（vite 8 内置）：inlineDynamicImports 已弃用，codeSplitting: false
    // 为官方等价项（单 bundle 内联全部 dynamic imports），产物结构不变。
    rollupOptions: { output: { codeSplitting: false } },
  },
});

let html = await fs.readFile(path.join(temporary, "index.html"), "utf8");
const scriptMatch = html.match(/<script[^>]+src="\.\/([^"]+\.js)"[^>]*><\/script>/);
if (!scriptMatch) throw new Error("Vite output did not contain a JavaScript entry");
const script = await fs.readFile(path.join(temporary, scriptMatch[1]), "utf8");
// 内联双层转义：① `</script` 防止提前闭合；② `<!--` 防止 HTML 解析器进入
// script 注释态（highlight.js 语言定义同时含 `<!--` 与 `<script` 字面量，
// 组合起来会让真实闭合标签失效）——`\!` 在 JS 字符串/正则中均等价 `!`，语义不变。
const inlineScript = script.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
html = html.replace(scriptMatch[0], () => `<script type="module">${inlineScript}</script>`);

const styleMatch = html.match(/<link[^>]+href="\.\/([^"]+\.css)"[^>]*>/);
if (styleMatch) {
  const style = await fs.readFile(path.join(temporary, styleMatch[1]), "utf8");
  const inlineStyle = style.replace(/<\/style/gi, "<\\/style");
  html = html.replace(styleMatch[0], () => `<style>${inlineStyle}</style>`);
}

if (html.includes(scriptMatch[0])) {
  throw new Error("Self-contained UI still contains the external JavaScript entry tag");
}
if (styleMatch && html.includes(styleMatch[0])) {
  throw new Error("Self-contained UI still contains the external stylesheet tag");
}
// 只统计真实标签开口（`<script` 后跟空白或 `>`）；依赖代码里的正则字面量
// （如 `<script(?=\s|>)`）与内联 HTML 模板串（file-viewer capability-text-tools
// 的 railroad-diagrams）后随 `(`/引号，不应计入宿主文档的标签结构。
const shell = html.slice(0, html.indexOf("<script type=\"module\">"));
const scriptOpenings = (shell.match(/<script(?=[\s>])/gi) ?? []).length + 1;
const scriptClosings = (html.slice(html.lastIndexOf("</script>"))).match(/<\/script>/gi)?.length ?? 0;
if (scriptOpenings !== 1 || scriptClosings !== 1) {
  throw new Error("Self-contained UI contains an invalid script structure");
}

// 语料只内联一份（issue #326）：worker 载荷不得再带一份 FIG 语料。
assertCorpusInlinedOnce(html, await pickCorpusCanary(path.join(root, "vendor/fig-specs/build")));

await fs.mkdir(output, { recursive: true });
await fs.writeFile(path.join(output, "index.html"), html, "utf8");
console.log(`Wrote self-contained plugin UI to ${path.join(output, "index.html")}`);
