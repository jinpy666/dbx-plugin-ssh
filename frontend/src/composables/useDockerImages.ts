// Docker 镜像操作数据面：拉取/打标签/删标签/层历史。参数沿用容器数据面的
// dockerParams()（会话、引擎与 sudo 设置），错误只落在本 composable，不污染
// 资源列表的加载错误。
import { ref } from "vue";
import {
  dockerImageHistoryPayload,
  type DockerImageLayer,
} from "../lib/dockerImages";

type Invoke = (
  method: string,
  params?: Record<string, unknown>,
  options?: { timeoutMs?: number },
) => Promise<unknown>;

export interface DockerImagesOptions {
  params: () => Record<string, unknown>;
  invoke?: Invoke;
}

const PULL_TIMEOUT_MS = 620_000;
const PUSH_TIMEOUT_MS = 920_000;
const EXPORT_TIMEOUT_MS = 620_000;
const MUTATION_TIMEOUT_MS = 45_000;
const HISTORY_TIMEOUT_MS = 45_000;

export function useDockerImages(options: DockerImagesOptions) {
  const invoke: Invoke =
    options.invoke ??
    ((method, params, invokeOptions) => window.dbxPlugin.invoke(method, params, invokeOptions));

  const busy = ref(false);
  const error = ref("");
  const layers = ref<DockerImageLayer[]>([]);

  async function pull(image: string): Promise<boolean> {
    busy.value = true;
    error.value = "";
    try {
      await invoke(
        "docker/images/pull",
        { ...options.params(), image },
        { timeoutMs: PULL_TIMEOUT_MS },
      );
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function tag(image: string, target: string): Promise<boolean> {
    busy.value = true;
    error.value = "";
    try {
      await invoke(
        "docker/images/tag",
        { ...options.params(), image, targetReference: target },
        { timeoutMs: MUTATION_TIMEOUT_MS },
      );
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function push(image: string): Promise<boolean> {
    busy.value = true;
    error.value = "";
    try {
      await invoke(
        "docker/images/push",
        { ...options.params(), image },
        { timeoutMs: PUSH_TIMEOUT_MS },
      );
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function exportImage(image: string, path: string): Promise<boolean> {
    busy.value = true;
    error.value = "";
    try {
      await invoke(
        "docker/images/export",
        { ...options.params(), image, path },
        { timeoutMs: EXPORT_TIMEOUT_MS },
      );
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function untag(reference: string): Promise<boolean> {
    busy.value = true;
    error.value = "";
    try {
      await invoke(
        "docker/images/untag",
        { ...options.params(), reference },
        { timeoutMs: MUTATION_TIMEOUT_MS },
      );
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function loadHistory(image: string): Promise<boolean> {
    busy.value = true;
    error.value = "";
    layers.value = [];
    try {
      const raw = await invoke(
        "docker/images/history",
        { ...options.params(), image },
        { timeoutMs: HISTORY_TIMEOUT_MS },
      );
      layers.value = dockerImageHistoryPayload(raw).layers;
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  return { busy, error, layers, pull, push, exportImage, tag, untag, loadHistory };
}
