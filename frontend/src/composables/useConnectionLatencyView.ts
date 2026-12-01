import { computed, type Ref } from "vue";
import { useConnectionLatency } from "./useConnectionLatency";

/** App.vue 的最小接线（#328）：追踪「当前连接 + dock 连接菜单里列出的连接」，
 * 返回当前连接的延迟行与按 id 取行函数。旧 sidecar 无探测方法时 unsupported 为真。 */
export function useConnectionLatencyView(options: {
  connectionId: Ref<string>;
  shellMenuOpen: Ref<boolean>;
  dockConnections: Ref<Array<{ id: string }>>;
}) {
  const { rowFor, unsupported, refreshNow } = useConnectionLatency({
    ids: () => [
      ...(options.connectionId.value ? [options.connectionId.value] : []),
      ...(options.shellMenuOpen.value ? options.dockConnections.value.map((row) => row.id) : []),
    ],
  });
  const currentLatencyRow = computed(() => rowFor(options.connectionId.value));
  return { currentLatencyRow, latencyRowFor: rowFor, latencyUnsupported: unsupported, refreshLatencyNow: refreshNow };
}
