// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { useMonitorBulkCommand } from "./useMonitorBulkCommand";

const t = (key: string) => key;

function harness(invoke: (method: string, params?: unknown) => Promise<unknown>) {
  const calls: Array<{ method: string; params: unknown }> = [];
  let listener: ((event: unknown) => void) | null = null;
  const api = {
    invoke: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      return invoke(method, params);
    },
    onEvent: (handler: (event: unknown) => void) => {
      listener = handler;
      return () => {
        listener = null;
      };
    },
  };
  return {
    command: useMonitorBulkCommand({ api, t }),
    calls,
    emit: (event: unknown) => listener?.(event),
  };
}

describe("useMonitorBulkCommand", () => {
  it("requires targets and a non-empty command", () => {
    const { command } = harness(async () => ({ runs: [], stoppedEarly: false }));
    expect(command.canRun.value).toBe(false);
    command.setTargets(["a"]);
    expect(command.canRun.value).toBe(false);
    command.command.value = "uptime";
    expect(command.canRun.value).toBe(true);
  });

  it("caps targets at the server limit", () => {
    const { command } = harness(async () => ({ runs: [], stoppedEarly: false }));
    command.setTargets(Array.from({ length: 12 }, (_, index) => `c${index}`));
    expect(command.targetIds.value).toHaveLength(10);
  });

  it("rejects over-long commands", () => {
    const { command } = harness(async () => ({ runs: [], stoppedEarly: false }));
    command.setTargets(["a"]);
    command.command.value = "a".repeat(8193);
    expect(command.tooLong.value).toBe(true);
    expect(command.canRun.value).toBe(false);
  });

  it("sends the documented payload and keeps the result", async () => {
    const { command, calls } = harness(async () => ({
      runs: [{ connectionId: "a", success: true, exitCode: 0, output: "ok", durationMs: 1 }],
      stoppedEarly: false,
    }));
    command.setTargets(["a", "b"]);
    command.command.value = "  uptime  ";
    command.confirmDestructive.value = true;
    await command.run();
    expect(calls[0]).toMatchObject({
      method: "ssh/multi-exec",
      params: {
        targets: ["a", "b"],
        command: "uptime",
        confirmDestructive: true,
        parallel: 2,
        timeoutSecs: 30,
        requestId: expect.any(String),
      },
    });
    expect(command.result.value?.runs).toHaveLength(1);
    expect(command.running.value).toBe(false);
  });

  it("renders per-target progress before the aggregate returns", async () => {
    let resolveRun!: (value: unknown) => void;
    let requestId = "";
    const pending = new Promise<unknown>((resolve) => {
      resolveRun = resolve;
    });
    const { command, emit } = harness(async (_method, params) => {
      requestId = (params as { requestId: string }).requestId;
      return pending;
    });
    command.setTargets(["a", "b"]);
    command.command.value = "uptime";
    const running = command.run();
    expect(command.result.value?.runs.every((run) => run.running)).toBe(true);
    emit({
      method: "ssh/multi-exec/progress",
      params: { requestId, run: { connectionId: "a", success: true, exitCode: 0, durationMs: 1 } },
    });
    expect(command.result.value?.runs.map((run) => [run.connectionId, run.running ?? false])).toEqual([
      ["a", false],
      ["b", true],
    ]);

    resolveRun({
      runs: [
        { connectionId: "a", success: true, exitCode: 0, durationMs: 1 },
        { connectionId: "b", success: true, exitCode: 0, durationMs: 2 },
      ],
      stoppedEarly: false,
    });
    await running;
    expect(command.result.value?.runs.map((run) => run.connectionId)).toEqual(["a", "b"]);
  });

  it("surfaces server errors and can reset", async () => {
    const { command } = harness(async () => {
      throw new Error("Connection is read-only and the command is not recognized as read-only");
    });
    command.setTargets(["a"]);
    command.command.value = "rm -rf /";
    await command.run();
    expect(command.lastError.value).toContain("read-only");
    command.reset();
    expect(command.result.value).toBeNull();
    expect(command.lastError.value).toBe("");
    expect(command.confirmDestructive.value).toBe(false);
  });

  it("removes targets", () => {
    const { command } = harness(async () => ({ runs: [], stoppedEarly: false }));
    command.setTargets(["a", "b"]);
    command.removeTarget("a");
    expect(command.targetIds.value).toEqual(["b"]);
  });
});
