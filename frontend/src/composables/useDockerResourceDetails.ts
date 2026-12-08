// Docker 资源详情数据面：打开弹窗时调用 `docker/resources/inspect`，
// 请求带 revision 守卫（快速切换行/关闭弹窗时旧响应直接丢弃）。
import { ref } from "vue";
import {
  dockerResourceDetailsPayload,
  type DockerResourceDetailsPayload,
} from "../lib/dockerResourceDetails";
import type { DockerResourceKind } from "../lib/dockerResources";

type Invoke = (
  method: string,
  params?: Record<string, unknown>,
  options?: { timeoutMs?: number },
) => Promise<unknown>;

const DETAILS_TIMEOUT_MS = 30_000;

export interface DockerResourceDetailsOptions {
  params: () => Record<string, unknown>;
  invoke?: Invoke;
}

export function useDockerResourceDetails(options: DockerResourceDetailsOptions) {
  const invoke: Invoke =
    options.invoke ??
    ((method, params, invokeOptions) => window.dbxPlugin.invoke(method, params, invokeOptions));

  const visible = ref(false);
  const kind = ref<DockerResourceKind>("images");
  const id = ref("");
  const label = ref("");
  const payload = ref<DockerResourceDetailsPayload | null>(null);
  const loading = ref(false);
  const error = ref("");

  let revision = 0;

  async function openDetails(
    nextKind: DockerResourceKind,
    nextId: string,
    nextLabel: string,
  ): Promise<void> {
    const current = ++revision;
    kind.value = nextKind;
    id.value = nextId;
    label.value = nextLabel;
    visible.value = true;
    payload.value = null;
    error.value = "";
    loading.value = true;
    try {
      const raw = await invoke(
        "docker/resources/inspect",
        { ...options.params(), resource: nextKind, id: nextId },
        { timeoutMs: DETAILS_TIMEOUT_MS },
      );
      if (current !== revision) return;
      payload.value = dockerResourceDetailsPayload(raw, nextKind, nextId);
    } catch (cause) {
      if (current !== revision) return;
      error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (current === revision) loading.value = false;
    }
  }

  /** Closes the dialog and invalidates any in-flight response. */
  function closeDetails(): void {
    revision += 1;
    visible.value = false;
    loading.value = false;
    payload.value = null;
    error.value = "";
  }

  return {
    visible,
    kind,
    id,
    label,
    payload,
    loading,
    error,
    openDetails,
    closeDetails,
  };
}
