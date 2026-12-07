// Compose 项目清单数据面：`docker/compose/list` 的加载/刷新。参数沿用容器
// 数据面的 dockerParams()；只在视图可见或收到页头刷新信号时请求。
import { ref, watch } from "vue";
import {
  dockerComposePayload,
  emptyDockerComposePayload,
  type DockerComposePayload,
} from "../lib/dockerCompose";

type Invoke = (
  method: string,
  params?: Record<string, unknown>,
  options?: { timeoutMs?: number },
) => Promise<unknown>;

export interface DockerComposeOptions {
  params: () => Record<string, unknown>;
  refreshSignal?: () => number;
  invoke?: Invoke;
}

const COMPOSE_TIMEOUT_MS = 45_000;
const ACTION_TIMEOUT_MS = 320_000;

export function useDockerCompose(options: DockerComposeOptions) {
  const invoke: Invoke =
    options.invoke ??
    ((method, params, invokeOptions) => window.dbxPlugin.invoke(method, params, invokeOptions));

  const payload = ref<DockerComposePayload>(emptyDockerComposePayload());
  const loading = ref(false);
  const error = ref("");
  let revision = 0;

  async function load(): Promise<void> {
    const current = ++revision;
    loading.value = true;
    error.value = "";
    try {
      const raw = await invoke("docker/compose/list", options.params(), {
        timeoutMs: COMPOSE_TIMEOUT_MS,
      });
      if (current !== revision) return;
      payload.value = dockerComposePayload(raw);
    } catch (cause) {
      if (current !== revision) return;
      error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (current === revision) loading.value = false;
    }
  }

  watch(
    () => options.refreshSignal?.() ?? 0,
    () => void load(),
    { immediate: true },
  );

  async function action(
    project: string,
    name: string,
    extra?: { configFile?: string; build?: boolean },
  ): Promise<boolean> {
    error.value = "";
    try {
      await invoke(
        name === "up" ? "docker/compose/up" : "docker/compose/action",
        {
          ...options.params(),
          project,
          action: name,
          confirm: true,
          ...(name === "up" ? { configFile: extra?.configFile ?? "", build: extra?.build === true } : {}),
        },
        { timeoutMs: ACTION_TIMEOUT_MS },
      );
      await load();
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    }
  }

  return { payload, loading, error, load, action };
}
