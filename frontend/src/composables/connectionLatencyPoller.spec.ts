import { describe, expect, it, vi } from "vitest";
import { LatencyPoller, isMethodNotFound, type LatencyPollerDeps } from "./connectionLatencyPoller";
import type { LatencyRow } from "../lib/connectionLatency";

function harness(overrides: Partial<LatencyPollerDeps> = {}) {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const rowsSeen: Array<Record<string, LatencyRow>> = [];
  const invoke = vi.fn(async (_method: string, params: Record<string, unknown>) => ({
    results: (params.connectionIds as string[]).map((id) => ({ connectionId: id, state: "ok", rttMs: 20 })),
  }));
  const onUnsupported = vi.fn();
  const poller = new LatencyPoller({
    getIds: () => ["c1"],
    invoke,
    onRows: (rows) => rowsSeen.push(rows),
    onUnsupported,
    setTimer: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimer: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
    ...overrides,
  });
  const fireNext = async () => {
    const next = [...timers].reverse().find((entry) => !entry.cleared);
    next?.fn();
    // 让 tick 的 await 链落地。
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { poller, timers, rowsSeen, invoke, onUnsupported, fireNext };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("LatencyPoller", () => {
  it("probes immediately, then re-arms a 5 s timer", async () => {
    const h = harness();
    h.poller.start();
    await flush();
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenCalledWith("ssh/latency/probe", { connectionIds: ["c1"] }, { timeoutMs: 6_000 });
    expect(h.rowsSeen[0].c1.rttMs).toBe(20);
    expect(h.timers.at(-1)?.ms).toBe(5_000);
    await h.fireNext();
    expect(h.invoke).toHaveBeenCalledTimes(2);
  });

  it("never overlaps probes: a slow probe is not stacked by refreshNow", async () => {
    let release: (() => void) | undefined;
    const h = harness({
      invoke: vi.fn(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ results: [] });
          }),
      ) as unknown as LatencyPollerDeps["invoke"],
    });
    h.poller.start();
    await flush();
    h.poller.refreshNow();
    await flush();
    expect((h.poller as unknown as { deps: { invoke: ReturnType<typeof vi.fn> } }).deps.invoke).toHaveBeenCalledTimes(1);
    release?.();
    await flush();
  });

  it("skips probing while the page is hidden but keeps the cadence", async () => {
    let hidden = true;
    const h = harness({ isHidden: () => hidden });
    h.poller.start();
    await flush();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.timers.length).toBe(1);
    hidden = false;
    await h.fireNext();
    expect(h.invoke).toHaveBeenCalledTimes(1);
  });

  it("does nothing when there is nothing to track", async () => {
    const h = harness({ getIds: () => [] });
    h.poller.start();
    await flush();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.timers.length).toBe(1);
  });

  it("de-duplicates ids and drops empty ones", async () => {
    const h = harness({ getIds: () => ["c1", "", "c1", "c2"] });
    h.poller.start();
    await flush();
    expect(h.invoke.mock.calls[0][1]).toEqual({ connectionIds: ["c1", "c2"] });
  });

  it("marks every tracked connection as failed (—) when the whole probe throws", async () => {
    const h = harness({
      getIds: () => ["c1", "c2"],
      invoke: vi.fn(async () => {
        throw new Error("bridge timeout");
      }) as unknown as LatencyPollerDeps["invoke"],
    });
    h.poller.start();
    await flush();
    expect(h.rowsSeen[0]).toEqual({
      c1: { connectionId: "c1", state: "timeout", rttMs: null },
      c2: { connectionId: "c2", state: "timeout", rttMs: null },
    });
    // 失败后仍继续轮询，链路恢复后自动回到数值。
    expect(h.timers.at(-1)?.cleared).toBe(false);
  });

  it("stops for good on a legacy sidecar without the method", async () => {
    const h = harness({
      invoke: vi.fn(async () => {
        throw new Error("Method not found: ssh/latency/probe");
      }) as unknown as LatencyPollerDeps["invoke"],
    });
    h.poller.start();
    await flush();
    expect(h.onUnsupported).toHaveBeenCalledTimes(1);
    expect(h.timers.length).toBe(0);
    h.poller.refreshNow();
    await flush();
    expect(h.onUnsupported).toHaveBeenCalledTimes(1);
  });

  it("stop() cancels the pending timer and ignores late results", async () => {
    const h = harness();
    h.poller.start();
    await flush();
    h.poller.stop();
    expect(h.timers.at(-1)?.cleared).toBe(true);
  });

  it("recognises the not-supported error shapes", () => {
    expect(isMethodNotFound(new Error("Method not found: x"))).toBe(true);
    expect(isMethodNotFound("unimplemented method: ssh/latency/probe")).toBe(true);
    expect(isMethodNotFound(new Error("socket closed"))).toBe(false);
  });
});
