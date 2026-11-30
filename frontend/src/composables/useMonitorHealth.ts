// 监控阈值偏好（DESIGN_MONITOR_PANEL §12.3）：读写 ssh-monitor-thresholds。
//
// 宿主 storage 能力缺失或抛错时降级为内存值——阈值是展示偏好，不能因为
// 持久化失败阻断面板。
import { ref } from "vue";
import type { KvBacking } from "../../../shared/frontend/pluginStorage";
import {
  DEFAULT_MONITOR_THRESHOLDS,
  MONITOR_THRESHOLDS_KEY,
  parseMonitorThresholds,
  serializeMonitorThresholds,
  type MonitorThresholds,
} from "../lib/monitorHealth";

type StorageLike = Pick<KvBacking, "getItem" | "setItem">;

export function useMonitorHealth(options: { storage: StorageLike }) {
  function read(): MonitorThresholds {
    try {
      return parseMonitorThresholds(options.storage.getItem(MONITOR_THRESHOLDS_KEY));
    } catch {
      return { ...DEFAULT_MONITOR_THRESHOLDS };
    }
  }

  const thresholds = ref<MonitorThresholds>(read());

  function persist(): void {
    try {
      options.storage.setItem(MONITOR_THRESHOLDS_KEY, serializeMonitorThresholds(thresholds.value));
    } catch {
      // 内存值继续生效；下次面板启动回落默认值。
    }
  }

  function setThresholds(patch: Partial<Omit<MonitorThresholds, "version">>): void {
    thresholds.value = parseMonitorThresholds({ ...thresholds.value, ...patch });
    persist();
  }

  function resetThresholds(): void {
    thresholds.value = { ...DEFAULT_MONITOR_THRESHOLDS };
    persist();
  }

  return { thresholds, setThresholds, resetThresholds };
}
