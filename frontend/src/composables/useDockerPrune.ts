// Docker 清理数据面：预览（只读）与执行（confirm + expectedCount 漂移门）。
// 参数沿用容器数据面的 dockerParams()（会话/引擎/sudo），错误只落在本
// composable，不污染引擎概览的加载错误。
import { ref } from "vue";
import {
  dockerPrunePreviewPayload,
  dockerPruneResultPayload,
  emptyDockerPrunePreview,
  type DockerPrunePreview,
  type DockerPruneTarget,
} from "../lib/dockerPrune";

type Invoke = (
  method: string,
  params?: Record<string, unknown>,
  options?: { timeoutMs?: number },
) => Promise<unknown>;

export interface DockerPruneOptions {
  params: () => Record<string, unknown>;
  invoke?: Invoke;
}

const PREVIEW_TIMEOUT_MS = 45_000;
const APPLY_TIMEOUT_MS = 150_000;

export function useDockerPrune(options: DockerPruneOptions) {
  const invoke: Invoke =
    options.invoke ??
    ((method, params, invokeOptions) => window.dbxPlugin.invoke(method, params, invokeOptions));

  const preview = ref<DockerPrunePreview | null>(null);
  const loading = ref(false);
  const applying = ref(false);
  const error = ref("");
  const reclaimed = ref("");
  let revision = 0;

  function reset(): void {
    revision += 1;
    preview.value = null;
    loading.value = false;
    applying.value = false;
    error.value = "";
    reclaimed.value = "";
  }

  async function load(target: DockerPruneTarget): Promise<void> {
    const current = ++revision;
    loading.value = true;
    error.value = "";
    reclaimed.value = "";
    preview.value = emptyDockerPrunePreview(target);
    try {
      const raw = await invoke(
        "docker/prune/preview",
        { ...options.params(), pruneTarget: target },
        { timeoutMs: PREVIEW_TIMEOUT_MS },
      );
      if (current !== revision) return;
      preview.value = dockerPrunePreviewPayload(raw, target);
    } catch (cause) {
      if (current !== revision) return;
      error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (current === revision) loading.value = false;
    }
  }

  /**
   * Runs the cleanup for the loaded preview. `expectedCount` is sent so the
   * sidecar refuses when the engine drifted between preview and confirm.
   */
  async function apply(): Promise<boolean> {
    const current = preview.value;
    if (!current) return false;
    applying.value = true;
    error.value = "";
    try {
      const raw = await invoke(
        "docker/prune/apply",
        {
          ...options.params(),
          pruneTarget: current.target,
          confirm: true,
          expectedCount: current.count,
        },
        { timeoutMs: APPLY_TIMEOUT_MS },
      );
      const result = dockerPruneResultPayload(raw);
      reclaimed.value = result.reclaimed;
      preview.value = { ...current, count: 0, items: [], reclaimable: "0B", reclaimableBytes: 0 };
      return result.success;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      applying.value = false;
    }
  }

  return { preview, loading, applying, error, reclaimed, load, apply, reset };
}
