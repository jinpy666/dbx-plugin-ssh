// 语料传输层（主线程 ↔ inline worker）：让单文件 UI 里的 FIG 语料只内联一份。
//
// 背景（issue #326）：此前 worker 为了复用引擎把全量语料（~4.4MB min / ~0.9MB gzip）
// 又打包进自己的 inline 载荷，与主 bundle 里（collectGenerators / 主线程 fallback
// 需要）的那一份重复。现在 worker 不含语料：
//   1. 主线程 spawn 后发 init（仅名称表，~10KB）；
//   2. worker 的 manifest 是"懒视图"——每个名称是 getter，已取回则返回 spec，
//      否则记一次 miss 并返回 undefined；
//   3. resolve 结束后若有 miss，worker 向主线程要对应 spec（JSON 文本），装载后
//      以新引擎实例重跑（旧实例的 convertedCache 已被 undefined 污染，必须丢弃）。
//
// 序列化语义（"worker 看到的 spec"与原对象的差异，由 specTransfer.corpus.spec 的
// 全语料差分测试守护）：
// - 数据字段（字符串/数字/布尔/数组/对象）经 JSON 往返，逐位等价；JSON 表达不了的
//   两类值用占位还原：`undefined`（对象属性值——JSON 会丢键）与**稀疏数组空洞**
//   （JSON 会把空洞/undefined 变成 null）。两者在语料里真实存在（next 的
//   `--hostname` 选项别名数组 `["-H", <hole>, "--hostname"]`、rbenv 的
//   `generators: undefined`），而引擎的 filter/flat 等对空洞与 null 行为不同：直接
//   JSON 往返会多出一个名为 "null" 的候选（由全语料差分测试发现）；
// - 函数字段（postProcess/custom/script 函数形态/trigger/…，仅 generator 执行用，
//   resolve 的静态候选路径只做 typeof 判别、从不调用）→ 占位函数：保持
//   typeof === "function" 的分支语义；worker 内永远不调用它们，真正的 generator
//   执行（postProcess）始终在主线程用原始函数完成；
// - 顶层即函数的 versioned spec 同理占位（引擎对其走 versionedResolved，从不调用）。

import type { FigSpecManifest } from "./source";

/** 函数值在 JSON 中的占位串（含 NUL，真实 spec 文本不可能出现）。 */
export const FN_MARKER = "\u0000fn";
/** undefined 值的占位串（同上）。 */
export const UNDEFINED_MARKER = "\u0000undef";
/** 稀疏数组空洞的占位串（同上）。 */
export const HOLE_MARKER = "\u0000hole";

/** worker 内函数占位：被引擎当"存在的函数"判别，但从不应被调用。 */
function figSpecFunctionStub(): undefined {
  return undefined;
}

// ---------------------------------------------------------------------------
// 主线程侧：序列化 + 供给端
// ---------------------------------------------------------------------------

/** 深拷贝成"JSON 可无损表达"的树：函数 / undefined / 数组空洞换占位串。循环引用 → throw。 */
function toTransferable(value: unknown, ancestors: Set<object>): unknown {
  if (typeof value === "function") return FN_MARKER;
  if (value === undefined) return UNDEFINED_MARKER;
  if (typeof value !== "object" || value === null) return value;
  if (ancestors.has(value)) throw new Error("cyclic spec");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const out = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i += 1) {
        out[i] = i in value ? toTransferable(value[i], ancestors) : HOLE_MARKER;
      }
      return out;
    }
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record)) out[key] = toTransferable(record[key], ancestors);
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/** 序列化单个 spec；undefined / 不可序列化（循环引用等）→ null。 */
export function serializeSpec(raw: unknown): string | null {
  if (raw === undefined) return null;
  try {
    return JSON.stringify(toTransferable(raw, new Set()));
  } catch {
    return null;
  }
}

/** 主线程语料供给端：engineRunner 把它接到 worker 的 spec-request。 */
export interface SpecProvider {
  /** 全部 spec 名（= Object.keys(manifest)）；worker 命令名补全只需要它。 */
  readonly names: readonly string[];
  /** 序列化名称对应的 spec；非 manifest 自有键 → null。 */
  serialize(name: string): string | null;
}

export function createSpecProvider(manifest: FigSpecManifest): SpecProvider {
  const names = Object.keys(manifest);
  return {
    names,
    serialize: (name) =>
      Object.prototype.hasOwnProperty.call(manifest, name) ? serializeSpec(manifest[name]) : null,
  };
}

// ---------------------------------------------------------------------------
// worker 侧：反序列化 + 懒 manifest
// ---------------------------------------------------------------------------

function restoreMarkers(value: unknown): unknown {
  if (value === FN_MARKER) return figSpecFunctionStub;
  if (value === UNDEFINED_MARKER) return undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (value[i] === HOLE_MARKER) delete value[i]; // 还原空洞（length 不变）
      else value[i] = restoreMarkers(value[i]);
    }
    return value;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) record[key] = restoreMarkers(record[key]);
    return record;
  }
  return value;
}

/** 反序列化：JSON.parse + 占位还原（函数 → 占位函数、undefined、数组空洞）；非法 JSON → throw（调用方当 unavailable）。 */
export function reviveSpec(json: string): unknown {
  return restoreMarkers(JSON.parse(json));
}

/**
 * worker 内的语料仓库 + 懒 manifest 视图。
 *
 * - names：init 带来的全部名称（命令名补全枚举、getter 键集合）；
 * - put(name, json)：装载主线程回传的 spec（json 为 null / 非法 → 记为"不可用"，
 *   此后 getter 稳定返回 undefined，不再产生 miss）；
 * - createManifest()：返回新视图。引擎实例内部缓存 manifest 读取结果（含 miss 时的
 *   undefined→null），所以每次装载新 spec 后必须用**新视图 + 新引擎实例**。
 *   对象为普通 `{}`（非 null 原型），与原 manifest 同样继承 Object.prototype，
 *   `constructor`/`toString` 等 token 的查找行为与直连语料一致。
 */
export class SpecStore {
  readonly names: readonly string[];
  private readonly loaded = new Map<string, unknown>();
  private readonly misses = new Set<string>();

  constructor(names: readonly string[]) {
    this.names = names;
  }

  /** 已装载（含"不可用"）。 */
  has(name: string): boolean {
    return this.loaded.has(name);
  }

  /** manifest 自有键？（非自有键永不 miss：与直连语料的 undefined 等价。） */
  isKnown(name: string): boolean {
    return this.knownNames().has(name);
  }

  put(name: string, json: string | null): void {
    if (json === null) {
      this.loaded.set(name, undefined);
      return;
    }
    try {
      this.loaded.set(name, reviveSpec(json));
    } catch {
      this.loaded.set(name, undefined);
    }
  }

  /** 取走并清空自上次以来的 miss（按首次出现顺序）。 */
  takeMisses(): string[] {
    const out = [...this.misses];
    this.misses.clear();
    return out;
  }

  createManifest(): FigSpecManifest {
    const view: Record<string, unknown> = {};
    for (const name of this.names) {
      Object.defineProperty(view, name, {
        enumerable: true,
        configurable: true,
        get: () => {
          if (this.loaded.has(name)) return this.loaded.get(name);
          this.misses.add(name);
          return undefined;
        },
      });
    }
    return view;
  }

  private known: Set<string> | null = null;
  private knownNames(): Set<string> {
    return (this.known ??= new Set(this.names));
  }
}
