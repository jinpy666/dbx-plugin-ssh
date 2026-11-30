// 连接延迟轮询器（#328）：每 5s 调一次 `ssh/latency/probe`。纯 TS、依赖注入，
// 便于用假定时器单测；Vue 封装见 useConnectionLatency.ts。
//
// 约束（需求原文）：不得干扰终端交互/不得产生可见输出——探测在 sidecar 里走 SSH 层
// keepalive，这里只负责节奏：
// - 上一次探测未返回不会叠加下一次（setTimeout 链而非 setInterval）；
// - 页面不可见时暂停（后台标签不白白打服务器），恢复可见立刻补测；
// - 旧 sidecar 没有该方法（Method not found）→ 标记 unsupported 并停止轮询。

import { normalizeLatencyRow, type LatencyRow } from "../lib/connectionLatency";

export const LATENCY_POLL_INTERVAL_MS = 5_000;

export interface LatencyPollerDeps {
  /** 当前需要追踪的连接 id（每次探测前重新读取）。 */
  getIds: () => string[];
  invoke: (method: string, params: Record<string, unknown>, options: { timeoutMs: number }) => Promise<unknown>;
  onRows: (rows: Record<string, LatencyRow>) => void;
  onUnsupported: () => void;
  isHidden?: () => boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  intervalMs?: number;
}

export function isMethodNotFound(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /method not found|unimplemented method|unknown method/i.test(message);
}

export class LatencyPoller {
  private timer: unknown = null;
  private running = false;
  private inFlight = false;
  private stopped = true;
  private unsupported = false;
  private readonly intervalMs: number;

  constructor(private readonly deps: LatencyPollerDeps) {
    this.intervalMs = deps.intervalMs ?? LATENCY_POLL_INTERVAL_MS;
  }

  start(): void {
    if (!this.stopped || this.unsupported) return;
    this.stopped = false;
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    this.clear();
  }

  /** 立即补测一次（id 集合变化 / 弹层打开 / 页面恢复可见）。 */
  refreshNow(): void {
    if (this.stopped || this.unsupported) return;
    this.clear();
    void this.tick();
  }

  private clear(): void {
    if (this.timer !== null) {
      (this.deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(this.timer);
      this.timer = null;
    }
  }

  private schedule(): void {
    if (this.stopped || this.unsupported) return;
    this.clear();
    this.timer = (this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(() => {
      this.timer = null;
      void this.tick();
    }, this.intervalMs);
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.inFlight) return;
    if (this.deps.isHidden?.()) {
      // 不可见：不探测，但保持节拍，恢复可见后下一拍自然继续。
      this.schedule();
      return;
    }
    const ids = [...new Set(this.deps.getIds().filter(Boolean))];
    if (ids.length === 0) {
      this.schedule();
      return;
    }
    this.inFlight = true;
    try {
      const result = (await this.deps.invoke("ssh/latency/probe", { connectionIds: ids }, { timeoutMs: 6_000 })) as {
        results?: unknown[];
      };
      const rows: Record<string, LatencyRow> = {};
      for (const raw of result?.results ?? []) {
        const row = normalizeLatencyRow(raw);
        if (row) rows[row.connectionId] = row;
      }
      if (!this.stopped) this.deps.onRows(rows);
    } catch (error) {
      if (isMethodNotFound(error)) {
        this.unsupported = true;
        this.deps.onUnsupported();
        return;
      }
      // 探测整体失败（桥断开/超时）：所有追踪对象按「探测失败」显示 —。
      const rows: Record<string, LatencyRow> = {};
      for (const id of ids) rows[id] = { connectionId: id, state: "timeout", rttMs: null };
      if (!this.stopped) this.deps.onRows(rows);
    } finally {
      this.inFlight = false;
      this.schedule();
    }
  }
}
