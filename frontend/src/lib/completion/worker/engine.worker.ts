// engine.worker（FIG 批次 2-2）：inline worker 入口。把真实 FigCompletionSource
// 实现（vendored amazon-q parser，经冻结接缝 fig/source.ts）搬进 worker 线程执行。
//
// 纪律（roadmap 批次 2-2 / 方案 §43/§44）：
// - 只 import 引擎本体（figSourceEngine.ts）；**不 import 语料**——语料只在主 bundle
//   里内联一份，worker 经 spec-request 按需向主线程取回（fig/specTransfer.ts，
//   issue #326 单文件体积：此前语料在 worker 里又打包一份，~4.4MB raw / ~0.9MB gzip）；
// - 线协议 = engineRunner.ts 的 EngineWorker* 类型（此处仅 type-only import，
//   编译期擦除）；
// - 任何异常 → 回 response:null（pass-through 空响应），worker 内绝不死；
//   onmessage 接线层再兜一层 try/catch（§43：补全失败不得影响输入链路）。
//
// 懒语料流程（createLazyWorkerMessageHandler）：init 带来全部 spec 名 → resolve 时
// 引擎读到未装载的 spec 记一次 miss（返回 undefined）→ 本次结果作废，向主线程
// spec-request 取回 JSON → 装载并以全新引擎实例重跑（旧实例已缓存 undefined→null）
// → 无 miss 时回执。每轮至少装载一个新名称，MAX_SPEC_ROUNDS 兜底。
//
// 测试注记：模块导入安全——Node（vitest 默认环境）无 self 时跳过接线；
// 单测直接驱动导出的 createWorkerMessageHandler / createLazyWorkerMessageHandler
// （纯函数化，不依赖全局）。

import type { CompletionResponse } from "../core/types";
import type { FigCompletionSource, FigSourceRequest, FigSpecManifest } from "../fig/source";
import { createFigSourceEngine } from "../fig/figSourceEngine";
import { SpecStore } from "../fig/specTransfer";
import type { EngineWorkerOutbound, EngineWorkerRequest, EngineWorkerResponse } from "./engineRunner";

const TRIGGERS: ReadonlyArray<FigSourceRequest["trigger"]> = ["typing", "tab", "manual"];

/**
 * 单条消息处理（纯函数化便于单测）：收到合法 resolve 请求 → source.resolve →
 * post 一条回执；畸形消息静默忽略；source 异常/非法产物 → response:null。
 * post 自身抛错也吞掉（worker 内绝不死）。
 */
export function createWorkerMessageHandler(
  source: FigCompletionSource,
  post: (message: EngineWorkerResponse) => void,
): (data: unknown) => void {
  return (data: unknown) => {
    try {
      const request = parseRequest(data);
      if (request === null) return;
      let response: CompletionResponse | null = null;
      try {
        const outcome = source.resolve(request);
        response = isResponseLike(outcome) ? outcome : null;
      } catch {
        response = null; // 实现约定吞异常（source.ts §3.1），这里再兜一层
      }
      post({
        kind: "response",
        requestId: request.requestId,
        revision: request.revision,
        sessionId: request.sessionId,
        response,
      });
    } catch {
      // post 失败等一切意外到此吞掉：worker 不因单条消息退出
    }
  };
}

/** 单请求最多向主线程取 spec 的轮数（链式 loadSpec / isCommand 包装器的深度远小于此）。 */
export const MAX_SPEC_ROUNDS = 6;
/** 主线程不回 spec-reply 时的等待上限：超时 → 本次请求回 null（pass-through）。 */
export const SPEC_FETCH_TIMEOUT_MS = 5000;

export interface LazyWorkerHandlerOptions {
  post: (message: EngineWorkerOutbound) => void;
  /** 测试注入：默认 figSourceEngine（真实 parser）。manifest = 懒视图。 */
  createSource?: (manifest: FigSpecManifest) => FigCompletionSource;
  fetchTimeoutMs?: number;
}

function postResponse(
  post: (message: EngineWorkerOutbound) => void,
  request: FigSourceRequest,
  response: CompletionResponse | null,
): void {
  post({
    kind: "response",
    requestId: request.requestId,
    revision: request.revision,
    sessionId: request.sessionId,
    response,
  });
}

/** 同步 resolve 的兜底封装：异常 / 非法产物 → null。 */
function resolveSafely(source: FigCompletionSource, request: FigSourceRequest): CompletionResponse | null {
  try {
    const outcome = source.resolve(request);
    return isResponseLike(outcome) ? outcome : null;
  } catch {
    return null;
  }
}

/**
 * 懒语料版消息处理：在 createWorkerMessageHandler 的"resolve → 回执"之上增加
 * init / spec-reply 两类入站消息与 spec-request 出站消息（见文件头流程）。
 * 回执顺序不保证与请求顺序一致（需要取 spec 的请求晚于不需要的）——runner 按
 * requestId 结清、controller 三重 guard，与既有 Promise 契约一致。
 */
export function createLazyWorkerMessageHandler(options: LazyWorkerHandlerOptions): (data: unknown) => void {
  const { post } = options;
  const createSource = options.createSource ?? ((manifest) => createFigSourceEngine({ manifest }));
  const fetchTimeoutMs = options.fetchTimeoutMs ?? SPEC_FETCH_TIMEOUT_MS;

  let store = new SpecStore([]);
  let source = createSource(store.createManifest());
  let initialized = false;
  let nextFetchId = 1;
  /** 在途的取回：name → 该批次 Promise（resolve(true)=已装载，false=超时/失败）。 */
  const inflight = new Map<string, Promise<boolean>>();
  const waiters = new Map<number, (specs: Record<string, unknown>) => void>();

  /** 装载新 spec 后必须换引擎：旧实例的 convertedCache 已缓存 undefined→null。 */
  const rebuildSource = (): void => {
    source = createSource(store.createManifest());
  };

  const fetchNames = (names: string[]): Promise<boolean> => {
    const pending: Promise<boolean>[] = [];
    const fresh: string[] = [];
    for (const name of names) {
      if (store.has(name)) continue;
      const running = inflight.get(name);
      if (running !== undefined) pending.push(running);
      else fresh.push(name);
    }
    if (fresh.length > 0) {
      const id = nextFetchId;
      nextFetchId += 1;
      const batch = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          resolve(false);
        }, fetchTimeoutMs);
        waiters.set(id, (specs) => {
          clearTimeout(timer);
          for (const name of fresh) {
            const json = specs[name];
            store.put(name, typeof json === "string" ? json : null);
          }
          rebuildSource();
          resolve(true);
        });
      });
      for (const name of fresh) inflight.set(name, batch);
      void batch.then(() => {
        for (const name of fresh) inflight.delete(name);
      });
      pending.push(batch);
      try {
        post({ kind: "spec-request", id, names: fresh });
      } catch {
        // 通道已坏：超时定时器兜底结清
      }
    }
    return Promise.all(pending).then((results) => results.every(Boolean));
  };

  const answer = async (request: FigSourceRequest): Promise<void> => {
    let response: CompletionResponse | null = null;
    try {
      for (let round = 0; round <= MAX_SPEC_ROUNDS; round += 1) {
        const outcome = resolveSafely(source, request);
        const misses = store.takeMisses();
        if (misses.length === 0) {
          response = outcome;
          break;
        }
        if (round === MAX_SPEC_ROUNDS) break;
        if (!(await fetchNames(misses))) break;
      }
    } catch {
      response = null;
    }
    try {
      postResponse(post, request, response);
    } catch {
      // post 失败吞掉：worker 不因单条消息退出
    }
  };

  return (data: unknown) => {
    try {
      if (typeof data !== "object" || data === null) return;
      const kind = (data as { kind?: unknown }).kind;
      if (kind === "init") {
        const names = (data as { names?: unknown }).names;
        if (initialized || !Array.isArray(names)) return;
        initialized = true;
        store = new SpecStore(names.filter((name): name is string => typeof name === "string"));
        rebuildSource();
        return;
      }
      if (kind === "spec-reply") {
        const { id, specs } = data as { id?: unknown; specs?: unknown };
        if (typeof id !== "number" || typeof specs !== "object" || specs === null) return;
        const waiter = waiters.get(id);
        if (waiter === undefined) return;
        waiters.delete(id);
        waiter(specs as Record<string, unknown>);
        return;
      }
      const request = parseRequest(data);
      if (request === null) return;
      void answer(request);
    } catch {
      // 一切意外在此吞掉：worker 不因单条消息退出
    }
  };
}

/** 协议解码：非 resolve / 字段形态不符 → null（静默忽略）；trigger 容错为
 * "typing"（source 侧仅作调度提示，非法值不值得弃整条请求）。 */
function parseRequest(data: unknown): FigSourceRequest | null {
  if (typeof data !== "object" || data === null) return null;
  const raw = data as Partial<EngineWorkerRequest>;
  if (raw.kind !== "resolve") return null;
  if (typeof raw.requestId !== "number") return null;
  if (typeof raw.revision !== "number") return null;
  if (typeof raw.sessionId !== "string") return null;
  if (typeof raw.line !== "string") return null;
  const trigger = TRIGGERS.includes(raw.trigger as FigSourceRequest["trigger"])
    ? (raw.trigger as FigSourceRequest["trigger"])
    : "typing";
  return {
    line: raw.line,
    requestId: raw.requestId,
    revision: raw.revision,
    sessionId: raw.sessionId,
    trigger,
  };
}

/** 回执产物的最小形态校验：requestId/revision 数字 + items 数组（controller
 * 侧三重 guard 仍会做最终裁决，此处防畸形结构上 line）。 */
function isResponseLike(value: unknown): value is CompletionResponse {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<CompletionResponse>;
  return (
    typeof candidate.requestId === "number" &&
    typeof candidate.revision === "number" &&
    Array.isArray(candidate.items)
  );
}

// ---------------------------------------------------------------------------
// 入口接线：真实 source + postMessage 通道（Node/vitest 导入时静默跳过）
// ---------------------------------------------------------------------------

/** 最小 worker 宿主面（避免引入 webworker lib 与 DOM lib 的全局声明冲突）。 */
interface WorkerScope {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

const selfRef = (globalThis as { self?: unknown }).self;
if (typeof selfRef === "object" && selfRef !== null) {
  const scope = selfRef as Partial<WorkerScope>;
  const post = scope.postMessage;
  if (typeof post === "function") {
    const handleMessage = createLazyWorkerMessageHandler({
      post: (message) => {
        post.call(selfRef, message);
      },
    });
    scope.onmessage = (event: { data: unknown }) => {
      try {
        handleMessage(event?.data);
      } catch {
        // handler 内部已兜底；此层防御 event 形态异常，worker 内绝不死
      }
    };
  }
}
