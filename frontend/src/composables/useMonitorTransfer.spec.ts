// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { useMonitorTransfer } from "./useMonitorTransfer";
import type { RelayTask } from "../lib/hostTransfer";

const t = (key: string) => key;

function task(overrides: Partial<RelayTask> = {}): RelayTask {
  return {
    taskId: "t1",
    kind: "file",
    sourceConnectionId: "src",
    targetConnectionId: "dst",
    sourcePath: "/srv/app.log",
    targetDir: "/backup",
    fileName: "app.log",
    size: 100,
    transferred: 10,
    status: "running",
    startedAt: 1,
    ...overrides,
  };
}

function harness(options: {
  start?: () => Promise<unknown>;
  list?: () => Promise<unknown>;
  fileHistory?: unknown[];
  now?: () => number;
} = {}) {
  const calls: string[] = [];
  let listener: ((event: { method?: string; params?: Record<string, unknown> }) => void) | null = null;
  const pending = new Set<() => unknown>();
  const api = {
    invoke: async (method: string, params?: unknown) => {
      calls.push(`${method}:${JSON.stringify(params ?? {})}`);
      if (method === "sftp/relay/start") {
        return options.start ? options.start() : { taskId: "t1", kind: "file", files: 1, dirs: 0, totalBytes: 100 };
      }
      if (method === "sftp/relay/list") {
        return options.list ? options.list() : { tasks: [task()] };
      }
      if (method === "sftp/relay/history") return { tasks: [] };
      if (method === "sftp/transfer/history") return { tasks: options.fileHistory ?? [] };
      if (method === "sftp/relay/cancel") return { taskId: "t1", status: "cancelling" };
      return {};
    },
    onEvent: (handler: (event: { method?: string; params?: Record<string, unknown> }) => void) => {
      listener = handler;
      return () => {
        listener = null;
      };
    },
  };
  const timers = {
    set: (handler: () => unknown) => {
      pending.add(handler);
      return handler;
    },
    clear: (handle: unknown) => void pending.delete(handle as () => unknown),
  };
  const transfer = useMonitorTransfer({ api, t, timers, pollMs: 2000, now: options.now });
  return {
    transfer,
    calls,
    emit: (event: { method?: string; params?: Record<string, unknown> }) => listener?.(event),
    tick: async (times = 1) => {
      for (let index = 0; index < times; index += 1) {
        for (const handler of [...pending]) await handler();
      }
    },
  };
}

describe("useMonitorTransfer", () => {
  it("starts a relay, refreshes the queue and clears the busy flag", async () => {
    const { transfer, calls } = harness();
    const result = await transfer.startRelay({
      sourceConnectionId: "src",
      sourcePath: "/srv/app.log",
      targetConnectionId: "dst",
      targetDir: "/backup",
    });
    expect(result?.taskId).toBe("t1");
    expect(calls[0]).toContain("sftp/relay/start");
    expect(calls.some((call) => call.startsWith("sftp/relay/list:"))).toBe(true);
    expect(transfer.tasks.value.map((entry) => entry.taskId)).toEqual(["t1"]);
    expect(transfer.busy.value).toBe(false);
  });

  it("surfaces start failures without throwing", async () => {
    const { transfer } = harness({
      start: async () => {
        throw new Error("relay task limit reached (4)");
      },
    });
    const result = await transfer.startRelay({
      sourceConnectionId: "src",
      sourcePath: "/srv/app.log",
      targetConnectionId: "dst",
      targetDir: "/backup",
    });
    expect(result).toBeNull();
    expect(transfer.lastError.value).toContain("relay task limit");
  });

  it("merges relay progress events and ignores other transfers", async () => {
    const { transfer, emit, tick } = harness();
    transfer.startPolling();
    await tick(1);
    emit({ method: "sftp/transfer/progress", params: { kind: "upload", taskId: "t1", transferred: 99 } });
    expect(transfer.tasks.value[0].transferred).toBe(10);
    emit({
      method: "sftp/transfer/progress",
      params: { kind: "relay", taskId: "t1", status: "completed", transferred: 100 },
    });
    expect(transfer.tasks.value[0]).toMatchObject({
      status: "completed",
      transferred: 100,
      sourcePath: "/srv/app.log",
      kind: "file",
    });
    transfer.dispose();
  });

  it("cancels and retries through the documented RPCs", async () => {
    const { transfer, calls } = harness();
    await transfer.cancel("t1");
    expect(calls).toContain('sftp/relay/cancel:{"taskId":"t1"}');

    await transfer.retry(task({ sourcePath: "/srv/old.log" }));
    const start = calls.find((call) => call.startsWith("sftp/relay/start:"));
    expect(start).toContain('"overwrite":true');
    expect(start).toContain("/srv/old.log");
  });

  it("derives speeds from consecutive polls and clears them on terminal states", async () => {
    let clock = 0;
    let transferred = 10;
    let status: RelayTask["status"] = "running";
    const { transfer } = harness({
      now: () => clock,
      list: async () => ({ tasks: [task({ transferred, status })] }),
    });
    await transfer.refresh();
    expect(transfer.speeds.value.t1).toBeUndefined();

    clock = 2000;
    transferred = 210;
    await transfer.refresh();
    expect(transfer.speeds.value.t1).toBe(100);

    clock = 4000; // 一拍没有新字节：速率归零，不保留陈旧读数
    await transfer.refresh();
    expect(transfer.speeds.value.t1).toBeUndefined();

    clock = 6000;
    status = "completed";
    await transfer.refresh();
    expect(transfer.speeds.value.t1).toBeUndefined();
  });

  it("drops a local running task the backend no longer lists", async () => {
    let listed: RelayTask[] = [task()];
    const { transfer } = harness({ list: async () => ({ tasks: listed }) });
    await transfer.refresh();
    expect(transfer.tasks.value.map((entry) => entry.taskId)).toEqual(["t1"]);

    listed = [];
    await transfer.refresh();
    expect(transfer.tasks.value).toEqual([]);
  });

  it("loads upload/download history, excluding relay rows and known tasks", async () => {
    const { transfer, calls } = harness({
      fileHistory: [
        { taskId: "u1", direction: "upload", status: "completed", finishedAt: 2, size: 10, fileName: "a.bin" },
        { taskId: "t1", direction: "relay", kind: "relay", status: "completed", finishedAt: 3 },
        { taskId: "d1", direction: "download", status: "failed", finishedAt: 1 },
      ],
    });
    await transfer.loadHistory();
    expect(calls).toContain('sftp/transfer/history:{"limit":50}');
    expect(transfer.fileHistory.value.map((entry) => entry.taskId)).toEqual(["u1", "d1"]);
  });

  it("polls every tick while a task is still running", async () => {
    const { transfer, calls, tick } = harness();
    transfer.startPolling();
    const lists = () => calls.filter((call) => call.startsWith("sftp/relay/list:")).length;
    const initial = lists();
    await tick(2);
    expect(lists()).toBe(initial + 2);
    transfer.dispose();
  });

  it("backs off polling to every fifth tick once every task is terminal", async () => {
    const { transfer, calls, tick } = harness({
      list: async () => ({ tasks: [task({ status: "completed" })] }),
    });
    transfer.startPolling();
    await transfer.refresh(); // 确保终态任务已落盘到 tasks 后再数拍
    const lists = () => calls.filter((call) => call.startsWith("sftp/relay/list:")).length;
    const initial = lists();
    await tick(4);
    expect(lists()).toBe(initial);
    await tick(1);
    expect(lists()).toBe(initial + 1);
    transfer.dispose();
  });

  it("stops polling and unsubscribes on dispose", async () => {
    const { transfer, calls, tick } = harness();
    transfer.startPolling();
    await tick(1);
    transfer.dispose();
    const settled = calls.length;
    await tick(1);
    expect(calls.length).toBe(settled);
  });
});
