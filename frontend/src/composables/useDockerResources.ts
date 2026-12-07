// Docker 资源清单数据面：按 kind 调用 `docker/resources/list`，本地搜索、
// 选中态与删除（`docker/resources/remove`）。资源视图与引擎概览共用
// `dockerParams()`（会话/引擎/sudo 设置由容器数据面解析），因此这里
// 不再重复会话探测。
import { computed, ref, watch } from "vue";
import {
  dockerResourcePayload,
  dockerResourceRowKey,
  filterDockerResources,
  type DockerResourceKind,
  type DockerResourceRow,
} from "../lib/dockerResources";

type Invoke = (
  method: string,
  params?: Record<string, unknown>,
  options?: { timeoutMs?: number },
) => Promise<unknown>;

export interface DockerResourcesOptions {
  kind: () => DockerResourceKind;
  params: () => Record<string, unknown>;
  /** 视图可见时才加载（页签切换/浮窗关闭不产生后台请求）。 */
  enabled?: () => boolean;
  /** 页头刷新/引擎设置变更时递增，触发重采。 */
  refreshSignal?: () => number;
  invoke?: Invoke;
}

const LIST_TIMEOUT_MS = 20_000;
const REMOVE_TIMEOUT_MS = 40_000;

export function useDockerResources(options: DockerResourcesOptions) {
  const invoke: Invoke =
    options.invoke ??
    ((method, params, invokeOptions) => window.dbxPlugin.invoke(method, params, invokeOptions));

  const items = ref<DockerResourceRow[]>([]);
  const available = ref<boolean | null>(null);
  const needsSudo = ref(false);
  const loading = ref(false);
  const error = ref("");
  const actionError = ref("");
  const query = ref("");
  const selectedKey = ref("");
  const busyKey = ref("");

  let revision = 0;

  const filtered = computed(() =>
    filterDockerResources(options.kind(), items.value, query.value),
  );
  const selected = computed(
    () =>
      items.value.find(
        (row) => dockerResourceRowKey(options.kind(), row) === selectedKey.value,
      ) ?? null,
  );

  function select(row: DockerResourceRow): void {
    selectedKey.value = dockerResourceRowKey(options.kind(), row);
  }

  async function load(): Promise<void> {
    if (options.enabled && !options.enabled()) return;
    const current = ++revision;
    const kind = options.kind();
    loading.value = true;
    error.value = "";
    try {
      const raw = await invoke(
        "docker/resources/list",
        { ...options.params(), resource: kind },
        { timeoutMs: LIST_TIMEOUT_MS },
      );
      if (current !== revision) return;
      const payload = dockerResourcePayload(raw, kind);
      items.value = payload.items;
      available.value = payload.available;
      needsSudo.value = payload.needsSudo;
      if (selectedKey.value && !payload.items.some((row) => dockerResourceRowKey(kind, row) === selectedKey.value)) {
        selectedKey.value = "";
      }
    } catch (cause) {
      if (current !== revision) return;
      error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (current === revision) loading.value = false;
    }
  }

  /** Deletes one row and reloads the list. Returns false when the RPC failed. */
  async function remove(row: DockerResourceRow): Promise<boolean> {
    const kind = options.kind();
    const id = dockerResourceRowKey(kind, row);
    busyKey.value = id;
    actionError.value = "";
    try {
      await invoke(
        "docker/resources/remove",
        { ...options.params(), resource: kind, id },
        { timeoutMs: REMOVE_TIMEOUT_MS },
      );
      if (selectedKey.value === id) selectedKey.value = "";
      await load();
      return true;
    } catch (cause) {
      actionError.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      busyKey.value = "";
    }
  }

  // Kind change clears query/selection; refresh signal keeps them.
  watch(
    () => options.kind(),
    () => {
      query.value = "";
      selectedKey.value = "";
      items.value = [];
      available.value = null;
      needsSudo.value = false;
      actionError.value = "";
      revision += 1;
      void load();
    },
  );

  watch(
    () => [options.enabled?.() ?? true, options.refreshSignal?.() ?? 0],
    ([enabled]) => {
      if (enabled) void load();
    },
    { immediate: true },
  );

  return {
    items,
    filtered,
    selected,
    selectedKey,
    available,
    needsSudo,
    loading,
    error,
    actionError,
    query,
    busyKey,
    load,
    remove,
    select,
  };
}
