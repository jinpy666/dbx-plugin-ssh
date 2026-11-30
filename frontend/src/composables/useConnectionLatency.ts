import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { LatencyPoller, LATENCY_POLL_INTERVAL_MS } from "./connectionLatencyPoller";
import type { LatencyRow } from "../lib/connectionLatency";

/** 连接延迟自动检测（#328）：每 5s 探测一次被追踪的连接，结果按连接 id 常驻可读，
 * 不依赖是否打开了终端会话（只要 sidecar 里有该连接的 transport）。
 * App.vue 只做最小接线：传入「当前要追踪的连接 id」，读 rowFor(id)。 */
export function useConnectionLatency(options: {
  ids: () => string[];
  intervalMs?: number;
}) {
  const rows = ref<Record<string, LatencyRow>>({});
  const unsupported = ref(false);

  const poller = new LatencyPoller({
    getIds: options.ids,
    invoke: (method, params, opts) => window.dbxPlugin.invoke(method, params, opts),
    onRows: (next) => {
      rows.value = { ...rows.value, ...next };
    },
    onUnsupported: () => {
      unsupported.value = true;
    },
    isHidden: () => typeof document !== "undefined" && document.hidden,
    intervalMs: options.intervalMs ?? LATENCY_POLL_INTERVAL_MS,
  });

  function rowFor(id: string | undefined | null): LatencyRow | undefined {
    return id ? rows.value[id] : undefined;
  }

  const onVisibility = () => {
    if (typeof document !== "undefined" && !document.hidden) poller.refreshNow();
  };

  onMounted(() => {
    poller.start();
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  });
  onBeforeUnmount(() => {
    poller.stop();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
  });
  // 追踪集合变化（如打开 dock 连接菜单）立刻补测，不等下一个 5s。
  watch(() => options.ids().join("|"), () => poller.refreshNow());

  return { rows, rowFor, unsupported, refreshNow: () => poller.refreshNow() };
}
