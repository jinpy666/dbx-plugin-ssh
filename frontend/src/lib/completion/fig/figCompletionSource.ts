// 主线程默认 FigCompletionSource：figSourceEngine（vendored amazon-q parser 驱动）
// + 静态 bundled 的全量语料（vendor/fig-specs/spec-manifest.generated.ts）。
//
// 拆分原因（issue #326 单文件体积）：引擎本体不得 import 语料，否则 inline worker
// 为了复用引擎会把 ~4.4MB（min）语料再打包一份。worker 改 import figSourceEngine，
// 语料经 specTransfer 协议按需从本模块导出的 figSpecProvider 取回——整个单文件
// UI 只内联一份语料。主线程（fallback / collectGenerators / 单测）行为不变。

import { FigSourceEngine, type FigSourceOptions as EngineOptions, type FigSourceRuntime } from "./figSourceEngine";
import { createSpecProvider, type SpecProvider } from "./specTransfer";
import type { FigSpecManifest } from "./source";
// @ts-nocheck 无法只作用于单条 import；manifest 为生成物（自带 @ts-nocheck）
import generatedManifest from "../../../../vendor/fig-specs/spec-manifest.generated";

export type { FigSourceRuntime };

const generatedManifestStore = generatedManifest as unknown as FigSpecManifest;

export interface FigSourceOptions {
  /** 测试/fixture 注入点；默认使用生成的全量 manifest。 */
  manifest?: EngineOptions["manifest"];
}

export class FigCompletionSourceImpl extends FigSourceEngine {
  constructor(options: FigSourceOptions = {}) {
    super({ manifest: options.manifest ?? generatedManifestStore });
  }
}

// ---------------------------------------------------------------------------
// 默认实例（Lane A' 的注入来源；单测可经 createFigCompletionSource 换 fixture）
// 导出类型保持实现类：App 的 generator 通道需要 collectGenerators（批次 2-1
// 第二通道）；实现类可赋给冻结接口 FigCompletionSource，接缝不受影响。
// ---------------------------------------------------------------------------

export function createFigCompletionSource(options: FigSourceOptions = {}): FigCompletionSourceImpl {
  return new FigCompletionSourceImpl(options);
}

export const figCompletionSource = createFigCompletionSource();

/** 语料供给端（主线程）：inline worker 按名取回 spec（序列化形态见 specTransfer）。 */
export const figSpecProvider: SpecProvider = createSpecProvider(generatedManifestStore);

export default figCompletionSource;
