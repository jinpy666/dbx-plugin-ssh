// Docker 引擎概览数据面：`docker/engine/info` 的加载/刷新。参数沿用容器
// 数据面的 dockerParams()；只在视图可见或收到页头刷新信号时请求。
import { ref, watch } from "vue";
import { dockerEnginePayload, type DockerEnginePayload } from "../lib/dockerResources";

type Invoke = (
  method: string,
  params?: Record<string, unknown>,
  options?: { timeoutMs?: number },
) => Promise<unknown>;

export interface DockerEngineOptions {
  params: () => Record<string, unknown>;
  enabled?: () => boolean;
  refreshSignal?: () => number;
  invoke?: Invoke;
}

const ENGINE_TIMEOUT_MS = 30_000;
const EMPTY_PAYLOAD: DockerEnginePayload = {
  available: false,
  needsSudo: false,
  summary: null,
  diskUsage: [],
};

export function useDockerEngine(options: DockerEngineOptions) {
  const invoke: Invoke =
    options.invoke ??
    ((method, params, invokeOptions) => window.dbxPlugin.invoke(method, params, invokeOptions));

  const payload = ref<DockerEnginePayload>({ ...EMPTY_PAYLOAD });
  const loading = ref(false);
  const error = ref("");
  let revision = 0;

  async function load(): Promise<void> {
    if (options.enabled && !options.enabled()) return;
    const current = ++revision;
    loading.value = true;
    error.value = "";
    try {
      const raw = await invoke("docker/engine/info", options.params(), {
        timeoutMs: ENGINE_TIMEOUT_MS,
      });
      if (current !== revision) return;
      payload.value = dockerEnginePayload(raw);
    } catch (cause) {
      if (current !== revision) return;
      error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (current === revision) loading.value = false;
    }
  }

  watch(
    () => [options.enabled?.() ?? true, options.refreshSignal?.() ?? 0],
    ([enabled]) => {
      if (enabled) void load();
    },
    { immediate: true },
  );

  return { payload, loading, error, load };
}
