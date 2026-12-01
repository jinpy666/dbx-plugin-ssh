// 补全描述翻译覆盖层单测（issue #263）。
// 译文键与语料的一致性在 descriptionOverlay.corpus.spec.ts（走 scripts/fig_i18n
// 的同一套校验）；本文件只测覆盖层行为：别名展开、持久选项继承、缺失回退、
// locale 门控（七语界面不受影响）、懒加载时序（首次 thenable、命中后同步）、
// 以及对 item 其他字段的不变性。

import { afterEach, describe, expect, it, vi } from "vitest";
import snapshot from "../../../../vendor/fig-specs/snapshot.json";
import {
  TABLE_ALIASES,
  applyOverlay,
  compileTable,
  expandKey,
  hasTable,
  loadTable,
  lookupDescription,
  overlayLocaleOf,
  resetOverlayCacheForTests,
  rootCommandOf,
  withDescriptionOverlay,
} from "./descriptionOverlay";
import type { CompletionResponse } from "../core/types";
import type { FigCompletionSource, FigSourceRequest } from "../fig/source";

const request = (line: string): FigSourceRequest => ({
  line,
  requestId: 1,
  revision: 1,
  sessionId: "s",
  trigger: "typing",
});

const item = (over: Partial<ImportedItem> = {}): ImportedItem => ({
  id: "-l",
  label: "-l",
  description: "Long format",
  kind: "option",
  score: 400,
  source: "fig-spec",
  edit: { text: "-l", replaceStart: 0, replaceEnd: 0 },
  ...over,
});

type ImportedItem = CompletionResponse["items"][number];

const response = (over: Partial<CompletionResponse> = {}): CompletionResponse => ({
  requestId: 1,
  revision: 1,
  state: "ready",
  context: { command: "ls", commandPath: ["ls"], tokenStart: 0, tokenEnd: 0 },
  items: [item()],
  ...over,
});

const fakeSource = (resp: CompletionResponse | null): FigCompletionSource => ({
  id: "fake",
  resolve: () => resp,
});

afterEach(() => resetOverlayCacheForTests());

describe("overlayLocaleOf", () => {
  it("仅 zh-CN 启用译表；其余界面语言（七语）一律回退英文", () => {
    expect(overlayLocaleOf("zh-CN")).toBe("zh-CN");
    expect(overlayLocaleOf("en")).toBeNull();
    expect(overlayLocaleOf("es")).toBeNull();
    expect(overlayLocaleOf("it")).toBeNull();
    expect(overlayLocaleOf("ja")).toBeNull();
    expect(overlayLocaleOf("pt-BR")).toBeNull();
    expect(overlayLocaleOf("zh-TW")).toBeNull(); // 无可靠简繁转换：宁可回退英文
    expect(overlayLocaleOf(undefined)).toBeNull();
  });
});

describe("expandKey / compileTable", () => {
  it("别名展开为多条；多段取笛卡尔积", () => {
    expect(expandKey("-a|--all")).toEqual(["-a", "--all"]);
    expect(expandKey("-r|-R -f")).toEqual(["-r -f", "-R -f"]);
    expect(expandKey("stash push")).toEqual(["stash push"]);
  });
  it("compileTable 展开别名并跳过空译文", () => {
    const t = compileTable({ "-a|--all": "全部", "-q": "" });
    expect(t.get("-a")).toBe("全部");
    expect(t.get("--all")).toBe("全部");
    expect(t.has("-q")).toBe(false);
  });
});

describe("lookupDescription", () => {
  const table = compileTable({
    "stash push": "保存修改",
    "stash push -m|--message": "提交信息", // 持久选项写在定义节点（键与语料路径同构）
    "--all": "全部",
  });
  it("子命令按完整路径命中", () => {
    expect(lookupDescription(table, ["stash"], "subcommand", "push")).toBe("保存修改");
  });
  it("选项先查当前路径，再逐级回溯祖先（持久选项继承），最后查根", () => {
    expect(lookupDescription(table, ["stash", "push"], "option", "-m")).toBe("提交信息");
    expect(lookupDescription(table, ["stash"], "option", "--all")).toBe("全部");
    expect(lookupDescription(table, [], "option", "--all")).toBe("全部");
  });
  it("未命中返回 undefined（回退英文原文）", () => {
    expect(lookupDescription(table, ["remote"], "subcommand", "add")).toBeUndefined();
    expect(lookupDescription(table, ["stash"], "subcommand", "pop")).toBeUndefined();
  });
  it("键入的 token 恰为完整子命令名（无尾随空格）时，候选即 path 末段，按上一级路径命中", () => {
    // `git stash push`：parser 把光标处的 `push` 也标成 Subcommand，path = [stash, push]。
    expect(lookupDescription(table, ["stash", "push"], "subcommand", "push")).toBe("保存修改");
    // 顶层同理：`git stash` → path = [stash]，候选 stash。
    const top = compileTable({ stash: "暂存修改" });
    expect(lookupDescription(top, ["stash"], "subcommand", "stash")).toBe("暂存修改");
  });
  it("末段与 label 相同但上一级路径无该子命令时不误命中", () => {
    expect(lookupDescription(table, ["remote", "add"], "subcommand", "add")).toBeUndefined();
  });
});

describe("applyOverlay", () => {
  it("只替换命中译文条目的 description，其余字段与未命中条目保持引用不变", () => {
    const table = compileTable({ "-l": "长格式" });
    const other = item({ id: "--color", label: "--color", description: "colorize", kind: "option" });
    const sub = item({ id: "add", label: "add", description: "add files", kind: "subcommand" });
    const file = item({ id: "file", label: "file", description: "a file", kind: "argument" });
    const resp = response({ items: [item(), other, sub, file] });
    const out = applyOverlay(resp, table);
    expect(out.items[0].description).toBe("长格式");
    expect(out.items[0].id).toBe("-l");
    expect(out.items[0].edit).toBe(resp.items[0].edit);
    expect(out.items[1]).toBe(other); // 未命中 → 原引用
    expect(out.items[3]).toBe(file); // 非 subcommand/option 类目不处理
    expect(out.items).not.toBe(resp.items);
  });
  it("[persistent] 前缀保留", () => {
    const table = compileTable({ "-v": "详细输出" });
    const resp = response({ items: [item({ id: "-v", label: "-v", description: "[persistent] verbose" })] });
    expect(applyOverlay(resp, table).items[0].description).toBe("[persistent] 详细输出");
  });
  it("无任何命中时返回原对象（引用稳定，同步零开销）", () => {
    const resp = response();
    expect(applyOverlay(resp, compileTable({ "--nope": "x" }))).toBe(resp);
  });
  it("commandPath 深路径：子命令路径作为键前缀", () => {
    const table = compileTable({ "remote add -t": "跟踪分支" });
    const resp = response({
      context: { command: "remote", commandPath: ["git", "remote", "add"], tokenStart: 0, tokenEnd: 0 },
      items: [item({ label: "-t", kind: "option" })],
    });
    expect(applyOverlay(resp, table).items[0].description).toBe("跟踪分支");
  });
});

describe("rootCommandOf", () => {
  it("取 commandPath[0] 的 basename；空路径返回 null", () => {
    expect(rootCommandOf(["git", "remote"])).toBe("git");
    expect(rootCommandOf(["/usr/local/bin/git"])).toBe("git");
    expect(rootCommandOf([])).toBeNull();
  });
});

describe("withDescriptionOverlay", () => {
  it("locale 非 zh-CN 时原样同步透传（不加载译表）", () => {
    const inner = fakeSource(response());
    const wrapped = withDescriptionOverlay(inner, () => "en");
    const out = wrapped.resolve(request("ls "));
    expect(out).toBe(inner.resolve(request("ls ")));
  });
  it("无候选/null 响应原样透传", async () => {
    const wrapped = withDescriptionOverlay(fakeSource(null), () => "zh-CN");
    expect(wrapped.resolve(request("ls "))).toBeNull();
    await loadTable("zh-CN", "ls"); // 预热：命中后走纯同步分支
    const empty = response({ items: [] });
    const wrappedEmpty = withDescriptionOverlay(fakeSource(empty), () => "zh-CN");
    expect(wrappedEmpty.resolve(request("ls "))).toBe(empty);
    const noCmd = response({
      items: [],
      context: { command: "definitely-not-bundled", commandPath: ["definitely-not-bundled"], tokenStart: 0, tokenEnd: 0 },
    });
    const wrappedNoCmd = withDescriptionOverlay(fakeSource(noCmd), () => "zh-CN");
    expect(wrappedNoCmd.resolve(request("x "))).toBe(noCmd);
  });
  it("命令无译表时响应原样返回（引用不变）", () => {
    const resp = response({ context: { command: "definitely-not-bundled", commandPath: ["definitely-not-bundled"], tokenStart: 0, tokenEnd: 0 } });
    const wrapped = withDescriptionOverlay(fakeSource(resp), () => "zh-CN");
    expect(hasTable("zh-CN", "definitely-not-bundled")).toBe(false);
    expect(wrapped.resolve(request("x "))).toBe(resp);
  });
  it("zh-CN：首次命中懒加载返回 thenable，加载完成后同步翻译；缓存后为纯同步", async () => {
    resetOverlayCacheForTests();
    const resp = response();
    const inner = fakeSource(resp);
    const wrapped = withDescriptionOverlay(inner, () => "zh-CN");
    const first = wrapped.resolve(request("ls ")) as unknown;
    expect(typeof (first as PromiseLike<CompletionResponse | null>).then).toBe("function");
    const translated = await (first as PromiseLike<CompletionResponse | null>);
    expect(translated?.items[0].description).toContain("长格式");
    // 第二次：表已缓存 → 纯同步，不再返回 Promise
    const second = wrapped.resolve(request("ls "));
    expect(typeof (second as unknown as PromiseLike<CompletionResponse | null>).then).not.toBe("function");
    expect((second as CompletionResponse).items[0].description).toContain("长格式");
    // 原响应对象未被修改（引擎缓存不可变假设）
    expect(resp.items[0].description).toBe("Long format");
  });
  it("inner 返回 thenable（worker runner 形态）时翻译跟随其时序", async () => {
    // worker runner 的冻结签名声明为同步；运行时 thenable 形态与 engineRunner 一致，
    // 故此处以类型桥接模拟（运行时真实 worker 也是这样被 controller 消费的）。
    const inner: FigCompletionSource = {
      id: "fake-worker",
      resolve: (() => Promise.resolve(response())) as unknown as FigCompletionSource["resolve"],
    };
    const wrapped = withDescriptionOverlay(inner, () => "zh-CN");
    const out = wrapped.resolve(request("ls ")) as unknown;
    expect(typeof (out as PromiseLike<CompletionResponse | null>).then).toBe("function");
    const translated = await (out as PromiseLike<CompletionResponse | null>);
    expect(translated?.items[0].description).toContain("长格式");
  });
  it("getLocale 抛错时安全回退（不翻译）", () => {
    const inner = fakeSource(response());
    const wrapped = withDescriptionOverlay(inner, () => {
      throw new Error("boom");
    });
    expect(wrapped.resolve(request("ls "))).toBe(inner.resolve(request("ls ")));
  });
});

describe("loadTable（真实 zh-CN 译表冒烟）", () => {
  it("有译表的命令加载成功且为 Map；不存在的命令返回 null", async () => {
    const table = await loadTable("zh-CN", "ls");
    expect(table).toBeInstanceOf(Map);
    expect(table?.get("-l")).toBeTruthy();
    await expect(loadTable("zh-CN", "definitely-not-a-spec")).resolves.toBeNull();
  });
});

describe("TABLE_ALIASES（别名命令复用译表）", () => {
  it("与 vendored 语料的 alias 包装模块（snapshot.aliasWrappers）一致，防漂移", () => {
    expect(TABLE_ALIASES).toEqual((snapshot as { aliasWrappers?: Record<string, string> }).aliasWrappers ?? {});
  });
  it("别名命令命中目标命令的译表", async () => {
    expect(hasTable("zh-CN", "pip3")).toBe(true);
    const viaAlias = await loadTable("zh-CN", "pip3");
    const direct = await loadTable("zh-CN", "pip");
    expect(viaAlias).toBe(direct);
  });
});
