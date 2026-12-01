// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyExtractProgress,
  cancelExtractJob,
  ExtractCancelledError,
  extractPercent,
  extractProgress,
  resetExtractJobForTest,
  runExtract,
} from "./useExtractJob";

// 远端解包作业的前端侧：execId 对号、进度归并、取消语义。后端的「无进展判停 /
// 暂存清理」由 Rust 单测与 smoke_tar_lane_robust.py 覆盖。

const args = { sessionId: "s1", archivePath: "/srv/a.tar", destinationPath: "/srv", overwrite: true, archiveSize: 1000 };

beforeEach(() => resetExtractJobForTest());
afterEach(() => vi.unstubAllGlobals());

function stubInvoke(handler: (method: string, params?: Record<string, unknown>) => Promise<unknown>) {
  const invoke = vi.fn(handler);
  vi.stubGlobal("dbxPlugin", { invoke });
  return invoke;
}

describe("extract job", () => {
  it("shows progress only for the active execId and clears when the call settles", async () => {
    let execId = "";
    const invoke = stubInvoke(async (method, params) => {
      if (method !== "sftp/extract") return {};
      execId = String(params?.execId);
      applyExtractProgress({ execId: "someone-else", phase: "extracting", doneBytes: 999, totalBytes: 1000 });
      expect(extractProgress.value?.doneBytes).toBeUndefined();
      applyExtractProgress({ execId, phase: "extracting", doneBytes: 250, totalBytes: 1000, elapsedMs: 4000 });
      expect(extractProgress.value).toMatchObject({ phase: "extracting", doneBytes: 250, totalBytes: 1000, elapsedMs: 4000 });
      expect(extractPercent(extractProgress.value!)).toBe(25);
      return { success: true, mode: "staged", entries: 7 };
    });
    const result = await runExtract(args);
    expect(result).toEqual({ mode: "staged", entries: 7 });
    expect(extractProgress.value).toBeUndefined();
    expect(invoke.mock.calls[0]![1]).toMatchObject({ archiveSize: 1000, execId });
  });

  it("reports unknown progress (server without /proc) as no percentage", () => {
    stubInvoke(async () => ({}));
    const pending = runExtract(args);
    const execId = extractProgress.value!.execId;
    applyExtractProgress({ execId, phase: "extracting", doneBytes: null, totalBytes: 1000, progressKnown: false, elapsedMs: 12_000 });
    expect(extractProgress.value!.doneBytes).toBeUndefined();
    expect(extractPercent(extractProgress.value!)).toBeUndefined();
    return pending;
  });

  it("cancel goes through ssh/exec/cancel with the same execId and maps the rejection", async () => {
    let release: (value: never) => void = () => undefined;
    const invoke = stubInvoke((method) => {
      if (method === "sftp/extract") return new Promise((_, reject) => { release = reject as never; });
      return Promise.resolve({ success: true });
    });
    const pending = runExtract(args);
    const execId = extractProgress.value!.execId;
    await cancelExtractJob();
    await cancelExtractJob(); // 幂等：不重复发取消
    expect(invoke.mock.calls.filter(([method]) => method === "ssh/exec/cancel")).toEqual([["ssh/exec/cancel", { execId }]]);
    release(new Error("extract cancelled") as never);
    await expect(pending).rejects.toBeInstanceOf(ExtractCancelledError);
    expect(extractProgress.value).toBeUndefined();
  });

  it("a cancel that lost the race (job finished anyway) is a success, not an error", async () => {
    let resolve: (value: unknown) => void = () => undefined;
    stubInvoke((method) => (method === "sftp/extract" ? new Promise((r) => { resolve = r; }) : Promise.resolve({})));
    const pending = runExtract(args);
    await cancelExtractJob();
    resolve({ success: true, mode: "direct", entries: 2 });
    await expect(pending).resolves.toEqual({ mode: "direct", entries: 2 });
  });

  it("propagates real failures untouched when no cancel was requested", async () => {
    stubInvoke(async () => { throw new Error("extract stalled: no progress for 121s"); });
    await expect(runExtract(args)).rejects.toThrow("extract stalled");
    expect(extractProgress.value).toBeUndefined();
  });

  it("cancelling with nothing running is a no-op", async () => {
    const invoke = stubInvoke(async () => ({}));
    await cancelExtractJob();
    expect(invoke).not.toHaveBeenCalled();
  });
});
