import type { Ref } from "vue";
import { useConnectionLatency } from "./useConnectionLatency";
import type { MonitorConnectionRow } from "../lib/monitorProtocol";

/** 监控卡片延迟（#328/#327 遗留）：复用既有 useConnectionLatency（5s 探测、不可见暂停、
 * 旧 sidecar unsupported 停表），不新增任何探测循环。面板是独立 webview，这里是本面板
 * 唯一的探测实例；只追踪已连接的行（未连接行没有 transport，探测只会白白往返），
 * 其余行由卡片显示「—」。 */
export function useMonitorLatency(connections: Ref<MonitorConnectionRow[]>) {
  const { rowFor } = useConnectionLatency({
    ids: () => connections.value.filter((row) => row.connected === true || row.isConnected === true).map((row) => row.id),
  });
  return { latencyRowFor: rowFor };
}
