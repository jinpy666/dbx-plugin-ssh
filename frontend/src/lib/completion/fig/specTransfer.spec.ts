// @vitest-environment happy-dom（经 figSourceEngine 引入 parser 产物，其模块顶层向 window 注册调试钩子）
// 语料传输（specTransfer）+ 懒 worker handler 的单测与"全语料差分"守护。
//
// 差分的意义：worker 看到的 spec 是主线程语料经 JSON 往返 + 函数占位后的副本
// （见 specTransfer.ts 头注释）。只要引擎的静态候选路径对函数字段只做 typeof 判别、
// 从不调用，两条路径的 resolve 输出就必须逐字节一致。本文件对**真实全量语料**逐
// 命令构造多种行形态（命令名前缀 / 根位 / 选项位 / 子命令位 / 选项值位 / sudo 类
// 包装器后），分别走"主线程直连引擎"与"懒 worker handler（init → miss → 取回 →
// 重跑）"，要求输出完全相等。默认深度 1（CI 友好）；FIG_DIFF_EXHAUSTIVE=1 深度 3、
// 全量子命令/选项，供 spec 同步（sync_fig_specs）后人工/夜间全量验证。

import { describe, expect, it } from "vitest";
import { createLazyWorkerMessageHandler, MAX_SPEC_ROUNDS, SPEC_FETCH_TIMEOUT_MS } from "../worker/engine.worker";
import type { EngineWorkerOutbound, EngineWorkerSpecRequest } from "../worker/engineRunner";
import type { CompletionResponse } from "../core/types";
import { figCompletionSource, figSpecProvider } from "./figCompletionSource";
// 测试专用：直读生成语料取"原始对象"做结构比对（生产代码走 figSpecProvider）
import figSpecManifestForTestRaw from "../../../../vendor/fig-specs/spec-manifest.generated";
import type { FigCompletionSource, FigSourceRequest, FigSpecManifest } from "./source";
import {
  FN_MARKER,
  SpecStore,
  createSpecProvider,
  reviveSpec,
  serializeSpec,
  type SpecProvider,
} from "./specTransfer";

// ---------------------------------------------------------------------------
// 1. 序列化 / 反序列化
// ---------------------------------------------------------------------------

describe("specTransfer 序列化", () => {
  it("数据字段 JSON 往返等价；函数 → 占位 → typeof function 的占位函数", () => {
    const raw = {
      name: ["git", "g"],
      description: "the stupid content tracker",
      args: [{ name: "x", isOptional: true, generators: { script: ["git", "branch"], postProcess: () => [] } }],
      options: [{ name: "--flag", args: { suggestions: ["a", { name: "b", icon: "fig://x" }] } }],
      parserDirectives: { flagsArePosixNoncompliant: true },
    };
    const json = serializeSpec(raw);
    expect(json).not.toBeNull();
    expect(json).toContain(JSON.stringify(FN_MARKER));
    const revived = reviveSpec(json as string) as typeof raw;
    expect(revived.name).toEqual(["git", "g"]);
    expect(revived.args[0].generators.script).toEqual(["git", "branch"]);
    expect(typeof revived.args[0].generators.postProcess).toBe("function");
    expect(revived.options[0].args.suggestions).toEqual(["a", { name: "b", icon: "fig://x" }]);
    expect(revived.parserDirectives).toEqual({ flagsArePosixNoncompliant: true });
  });

  it("undefined 与稀疏数组空洞保真：undefined 属性保键、显式 undefined 元素 ≠ 空洞 ≠ null", () => {
    // eslint-disable-next-line no-sparse-arrays
    const raw = { name: ["-H", , "--hostname"], explicit: ["a", undefined, "b"], extra: undefined, nested: [{ a: undefined }] };
    const revived = reviveSpec(serializeSpec(raw) as string) as typeof raw;
    expect(revived.name).toHaveLength(3);
    expect(1 in revived.name).toBe(false); // 仍是空洞
    expect(revived.explicit).toHaveLength(3);
    expect(1 in revived.explicit).toBe(true); // 显式 undefined 不是空洞
    expect(revived.explicit[1]).toBeUndefined();
    expect(Object.keys(revived)).toEqual(["name", "explicit", "extra", "nested"]);
    expect("extra" in revived).toBe(true);
    expect(Object.keys(revived.nested[0])).toEqual(["a"]);
    // 引擎视角的关键差异：filter 跳过空洞，但会保留显式 undefined/null
    expect(revived.name.filter(() => true)).toEqual(["-H", "--hostname"]);
  });

  it("顶层函数（versioned spec）→ 占位函数；undefined / 循环引用 → null", () => {
    expect(typeof reviveSpec(serializeSpec(() => 1) as string)).toBe("function");
    expect(serializeSpec(undefined)).toBeNull();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(serializeSpec(cyclic)).toBeNull();
  });

  it("createSpecProvider：names = 自有键；非自有键（原型链）→ null", () => {
    const provider = createSpecProvider({ git: { name: "git" }, ls: { name: "ls" } } as FigSpecManifest);
    expect(provider.names).toEqual(["git", "ls"]);
    expect(provider.serialize("git")).toBe('{"name":"git"}');
    expect(provider.serialize("constructor")).toBeNull();
    expect(provider.serialize("nope")).toBeNull();
  });
});

describe("SpecStore 懒 manifest", () => {
  it("未装载 → undefined 并记 miss；装载后返回 spec；不可用名称不再 miss", () => {
    const store = new SpecStore(["git", "ls", "gone"]);
    const manifest = store.createManifest();
    expect(Object.keys(manifest)).toEqual(["git", "ls", "gone"]);
    expect(store.takeMisses()).toEqual([]); // Object.keys 不触发 getter
    expect(manifest.git).toBeUndefined();
    expect(manifest.git).toBeUndefined();
    expect(store.takeMisses()).toEqual(["git"]); // 去重 + 取走即清空
    expect(store.takeMisses()).toEqual([]);

    store.put("git", '{"name":"git"}');
    store.put("gone", null);
    const next = store.createManifest();
    expect(next.git).toEqual({ name: "git" });
    expect(next.gone).toBeUndefined();
    expect(store.takeMisses()).toEqual([]);
    expect(store.has("git")).toBe(true);
    expect(store.has("ls")).toBe(false);
  });

  it("非法 JSON 装载 → 视为不可用（不抛）；非自有键沿用 Object.prototype 行为", () => {
    const store = new SpecStore(["bad"]);
    store.put("bad", "{not json");
    const manifest = store.createManifest();
    expect(manifest.bad).toBeUndefined();
    expect(store.takeMisses()).toEqual([]);
    // 与直连语料（普通对象字面量）一致：constructor 命中 Object，且不产生 miss
    expect(typeof manifest.constructor).toBe("function");
    expect(store.takeMisses()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. 懒 worker handler 的协议行为（Fake 引擎）
// ---------------------------------------------------------------------------

type Posted = EngineWorkerOutbound;

function resolveMessage(requestId: number, line = "git ch") {
  return { kind: "resolve", requestId, revision: 1, sessionId: "s", line, trigger: "typing" };
}

/** Fake 引擎：读取 manifest.git；缺失 → 返回 null 响应（模拟"spec 未装载"的降级结果）。 */
function makeProbeSource(manifest: FigSpecManifest, probes: string[] = ["git"]): FigCompletionSource {
  return {
    id: "probe",
    resolve(request: FigSourceRequest): CompletionResponse | null {
      const found = probes.map((name) => (manifest as Record<string, unknown>)[name]);
      if (found.some((spec) => spec === undefined)) return null;
      return {
        requestId: request.requestId,
        revision: request.revision,
        state: "ready",
        items: [],
        context: { command: JSON.stringify(found), commandPath: [], tokenStart: 0, tokenEnd: 0 },
      };
    },
  };
}

describe("createLazyWorkerMessageHandler", () => {
  it("miss → spec-request → spec-reply → 以新实例重跑后回执（首次结果作废）", async () => {
    const posted: Posted[] = [];
    const handle = createLazyWorkerMessageHandler({
      post: (m) => posted.push(m),
      createSource: (manifest) => makeProbeSource(manifest),
    });
    handle({ kind: "init", names: ["git", "ls"] });
    handle(resolveMessage(1));
    // 同步阶段：只发出 spec-request，尚无回执
    expect(posted).toEqual([{ kind: "spec-request", id: 1, names: ["git"] }]);

    handle({ kind: "spec-reply", id: 1, specs: { git: '{"name":"git"}' } });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const response = posted.find((m) => m.kind === "response");
    expect(response).toMatchObject({ kind: "response", requestId: 1, revision: 1, sessionId: "s" });
    expect((response as { response: CompletionResponse }).response.context?.command).toBe('[{"name":"git"}]');
  });

  it("已装载的 spec 不再请求：第二个请求直接同步回执", async () => {
    const posted: Posted[] = [];
    const handle = createLazyWorkerMessageHandler({
      post: (m) => posted.push(m),
      createSource: (manifest) => makeProbeSource(manifest),
    });
    handle({ kind: "init", names: ["git"] });
    handle(resolveMessage(1));
    handle({ kind: "spec-reply", id: 1, specs: { git: "{}" } });
    await new Promise((r) => setTimeout(r, 0));
    posted.length = 0;
    handle(resolveMessage(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(posted.map((m) => m.kind)).toEqual(["response"]);
  });

  it("并发请求同名 spec：只发一次 spec-request，两者都得到回执", async () => {
    const posted: Posted[] = [];
    const handle = createLazyWorkerMessageHandler({
      post: (m) => posted.push(m),
      createSource: (manifest) => makeProbeSource(manifest),
    });
    handle({ kind: "init", names: ["git"] });
    handle(resolveMessage(1));
    handle(resolveMessage(2));
    expect(posted.filter((m) => m.kind === "spec-request")).toHaveLength(1);
    handle({ kind: "spec-reply", id: 1, specs: { git: "{}" } });
    await new Promise((r) => setTimeout(r, 0));
    const ids = posted.filter((m) => m.kind === "response").map((m) => (m as { requestId: number }).requestId).sort();
    expect(ids).toEqual([1, 2]);
  });

  it("主线程回 null（名称不可用）→ 稳定降级为引擎对 undefined 的结果，不重复请求", async () => {
    const posted: Posted[] = [];
    const handle = createLazyWorkerMessageHandler({
      post: (m) => posted.push(m),
      createSource: (manifest) => makeProbeSource(manifest),
    });
    handle({ kind: "init", names: ["git"] });
    handle(resolveMessage(1));
    handle({ kind: "spec-reply", id: 1, specs: { git: null } });
    await new Promise((r) => setTimeout(r, 0));
    expect(posted.filter((m) => m.kind === "spec-request")).toHaveLength(1);
    expect(posted.find((m) => m.kind === "response")).toMatchObject({ requestId: 1, response: null });
  });

  it("链式依赖：每轮取回一批，直到无 miss；轮数超限 → response:null", async () => {
    const chain = ["a", "b", "c"];
    const posted: Posted[] = [];
    const handle = createLazyWorkerMessageHandler({
      post: (m) => posted.push(m),
      // 每轮只会读到第一个缺失的名称（模拟 loadSpec 链：读到 a 才知道要 b）
      createSource: (manifest) => ({
        id: "chain",
        resolve(request) {
          for (const name of chain) {
            if ((manifest as Record<string, unknown>)[name] === undefined) return null;
          }
          return { requestId: request.requestId, revision: request.revision, state: "ready", items: [] };
        },
      }),
    });
    handle({ kind: "init", names: chain });
    handle(resolveMessage(1));
    let guard = 0;
    while (!posted.some((m) => m.kind === "response") && guard < 10) {
      const request = [...posted].reverse().find((m) => m.kind === "spec-request") as EngineWorkerSpecRequest;
      handle({ kind: "spec-reply", id: request.id, specs: Object.fromEntries(request.names.map((n) => [n, "{}"])) });
      await new Promise((r) => setTimeout(r, 0));
      guard += 1;
    }
    expect(posted.find((m) => m.kind === "response")).toMatchObject({ requestId: 1 });
    expect(MAX_SPEC_ROUNDS).toBeGreaterThanOrEqual(3);
  });

  it("主线程不回复 → 超时后回 response:null（不悬挂），随后可重试", async () => {
    const posted: Posted[] = [];
    const handle = createLazyWorkerMessageHandler({
      post: (m) => posted.push(m),
      createSource: (manifest) => makeProbeSource(manifest),
      fetchTimeoutMs: 20,
    });
    handle({ kind: "init", names: ["git"] });
    handle(resolveMessage(1));
    await new Promise((r) => setTimeout(r, 60));
    expect(posted.find((m) => m.kind === "response")).toMatchObject({ requestId: 1, response: null });
    // 超时不记为"已装载"：下一次请求会重新发 spec-request
    posted.length = 0;
    handle(resolveMessage(2));
    expect(posted).toEqual([{ kind: "spec-request", id: 2, names: ["git"] }]);
    expect(SPEC_FETCH_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("畸形入站消息静默忽略：init 非数组 / spec-reply 未知 id / 非对象", () => {
    const posted: Posted[] = [];
    const handle = createLazyWorkerMessageHandler({ post: (m) => posted.push(m), createSource: (manifest) => makeProbeSource(manifest) });
    expect(() => {
      handle(undefined);
      handle(7);
      handle({ kind: "init", names: "nope" });
      handle({ kind: "spec-reply", id: 99, specs: {} });
      handle({ kind: "spec-reply", id: "x", specs: {} });
      handle({ kind: "mystery" });
    }).not.toThrow();
    expect(posted).toEqual([]);
  });

  it("第二次 init 被忽略（不丢已装载语料）", async () => {
    const posted: Posted[] = [];
    const handle = createLazyWorkerMessageHandler({
      post: (m) => posted.push(m),
      createSource: (manifest) => makeProbeSource(manifest),
    });
    handle({ kind: "init", names: ["git"] });
    handle(resolveMessage(1));
    handle({ kind: "spec-reply", id: 1, specs: { git: "{}" } });
    await new Promise((r) => setTimeout(r, 0));
    handle({ kind: "init", names: [] });
    posted.length = 0;
    handle(resolveMessage(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(posted.map((m) => m.kind)).toEqual(["response"]);
  });
});

// ---------------------------------------------------------------------------
// 3. 全语料差分：直连引擎 vs 懒 worker handler（真实 parser + 真实语料）
// ---------------------------------------------------------------------------

// 前端 tsconfig 不含 node 类型：经 globalThis 读环境变量（vitest 跑在 Node 上）。
const EXHAUSTIVE =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.FIG_DIFF_EXHAUSTIVE === "1";
const MAX_DEPTH = EXHAUSTIVE ? 3 : 1;
const MAX_CHILDREN = EXHAUSTIVE ? Infinity : 6;

function namesOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 从原始 spec 展开行：根位、选项位、选项值位、子命令位（BFS 到 MAX_DEPTH）。 */
function expandLines(prefix: string, spec: unknown, depth: number, out: string[]): void {
  out.push(`${prefix} `, `${prefix} -`, `${prefix} --`);
  if (!isRecord(spec)) return;
  const options = Array.isArray(spec.options) ? spec.options.filter(isRecord) : [];
  for (const option of options.slice(0, MAX_CHILDREN)) {
    const flag = namesOf(option.name).find((n) => n.startsWith("-"));
    if (flag === undefined) continue;
    out.push(`${prefix} ${flag}`);
    if (option.args !== undefined) out.push(`${prefix} ${flag} `, `${prefix} ${flag}=`);
  }
  if (depth >= MAX_DEPTH) return;
  const subs = Array.isArray(spec.subcommands) ? spec.subcommands.filter(isRecord) : [];
  for (const sub of subs.slice(0, MAX_CHILDREN)) {
    const name = namesOf(sub.name)[0];
    if (name === undefined) continue;
    out.push(`${prefix} ${name.slice(0, 2)}`); // 子命令名前缀（非行尾空白）
    expandLines(`${prefix} ${name}`, sub, depth + 1, out);
  }
}

/** 懒 handler 的进程内泵：spec-request 由 createSpecProvider（真实主线程路径）回复。 */
function makeLazyPump(provider: SpecProvider) {
  const waiters = new Map<number, (response: CompletionResponse | null) => void>();
  let specRequests = 0;
  let handle: (data: unknown) => void = () => undefined;
  handle = createLazyWorkerMessageHandler({
    post: (message) => {
      if (message.kind === "spec-request") {
        specRequests += 1;
        const specs: Record<string, string | null> = {};
        for (const name of message.names) specs[name] = provider.serialize(name);
        queueMicrotask(() => handle({ kind: "spec-reply", id: message.id, specs }));
        return;
      }
      waiters.get(message.requestId)?.(message.response);
      waiters.delete(message.requestId);
    },
  });
  handle({ kind: "init", names: provider.names });
  let nextId = 1;
  return {
    get specRequests() {
      return specRequests;
    },
    resolve(line: string): Promise<CompletionResponse | null> {
      const requestId = nextId;
      nextId += 1;
      return new Promise((resolve) => {
        waiters.set(requestId, resolve);
        handle({ kind: "resolve", requestId, revision: 1, sessionId: "s", line, trigger: "typing" });
      });
    },
  };
}

function directResponse(line: string, requestId: number): CompletionResponse | null {
  return figCompletionSource.resolve({ line, requestId, revision: 1, sessionId: "s", trigger: "typing" });
}

const figSpecManifestForTest = figSpecManifestForTestRaw as unknown as Record<string, unknown>;

describe("全语料差分：懒 worker 路径 ≡ 主线程直连", () => {
  it("语料规模与供给端一致（防 manifest 空/半截）", () => {
    expect(figSpecProvider.names.length).toBeGreaterThan(500);
    expect(figSpecProvider.names).toContain("git");
    expect(figSpecProvider.serialize("git")?.length ?? 0).toBeGreaterThan(1000);
  });

  it("全语料结构保真：每个 spec 序列化往返后与原对象严格同构（函数仅比 typeof）", () => {
    const bad: string[] = [];
    const same = (x: unknown, y: unknown, path: string): boolean => {
      if (typeof x === "function" || typeof y === "function") return typeof x === typeof y;
      if (typeof x !== "object" || x === null || typeof y !== "object" || y === null) return Object.is(x, y);
      if (Object.getPrototypeOf(x) !== Object.getPrototypeOf(y)) return false;
      if (Array.isArray(x)) {
        const ya = y as unknown[];
        if (x.length !== ya.length) return false;
        for (let i = 0; i < x.length; i += 1) {
          if (i in x !== i in ya) return false;
          if (i in x && !same(x[i], ya[i], `${path}[${i}]`)) return false;
        }
        return true;
      }
      const kx = Object.keys(x);
      const ky = Object.keys(y);
      if (kx.length !== ky.length || kx.some((key, i) => key !== ky[i])) return false;
      return kx.every((key) => same((x as Record<string, unknown>)[key], (y as Record<string, unknown>)[key], `${path}.${key}`));
    };
    for (const name of figSpecProvider.names) {
      const raw = figSpecManifestForTest[name];
      const json = figSpecProvider.serialize(name);
      if (json === null) {
        if (raw !== undefined) bad.push(`${name}: 序列化为 null`);
        continue;
      }
      if (!same(raw, reviveSpec(json), name)) bad.push(name);
    }
    expect(bad).toEqual([]);
  });

  it(
    EXHAUSTIVE ? "逐行输出一致（exhaustive：深度 3、全部子命令/选项）" : "逐行输出一致（默认：深度 1）",
    async () => {
      const pump = makeLazyPump(figSpecProvider);
      const lines: string[] = [];
      const names = figSpecProvider.names;
      for (const name of names) {
        // 命令名补全：前缀 1~3 字符（非行尾空白 → commandNameResponse）
        for (let k = 1; k <= Math.min(3, name.length); k += 1) lines.push(name.slice(0, k));
        const json = figSpecProvider.serialize(name);
        const spec = json === null ? undefined : reviveSpec(json);
        expandLines(name, spec, 0, lines);
      }
      // 常见包装器（isCommand 参数 → 运行时按 token 名再查 manifest）
      for (const wrapper of ["sudo", "env", "xargs", "time", "watch", "nohup", "nice", "command", "exec"]) {
        if (!names.includes(wrapper)) continue;
        for (const target of ["git", "docker", "kubectl", "ls", "npm", "aws"]) {
          if (names.includes(target)) lines.push(`${wrapper} ${target} `, `${wrapper} ${target} -`);
        }
      }
      // 多段命令行 / 空白 / 非命令
      lines.push("git status && docker ", "ls | grep ", "", " ", "unknown-cmd ", "constructor ", "toString ", "__proto__ ", "hasOwnProperty ");

      const mismatches: string[] = [];
      let compared = 0;
      for (const line of lines) {
        const requestId = compared + 1;
        const direct = directResponse(line, requestId);
        const lazy = await pump.resolve(line);
        compared += 1;
        // 回执 requestId 由各自请求决定：统一成同一个 id 再比
        const norm = (r: CompletionResponse | null) => (r === null ? "null" : JSON.stringify({ ...r, requestId: 0 }));
        if (norm(direct) !== norm(lazy)) {
          mismatches.push(line);
          if (mismatches.length >= 20) break;
        }
      }
      expect(mismatches).toEqual([]);
      expect(compared).toBeGreaterThan(EXHAUSTIVE ? 60_000 : 20_000); // 实测 ~26k / ~86k 行，全部逐字节一致
      // 懒路径确实在按需取 spec（而不是一次性全量）：请求数远小于总行数
      expect(pump.specRequests).toBeGreaterThan(0);
      expect(pump.specRequests).toBeLessThanOrEqual(figSpecProvider.names.length);
    },
    EXHAUSTIVE ? 30 * 60_000 : 120_000,
  );
});
