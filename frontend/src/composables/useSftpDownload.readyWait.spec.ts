// @vitest-environment happy-dom
// issue #366：压缩下载 prep 等待器遇终态立即出环——回退到普通管线时本机落点
// 建不出来会被后端就地 failed（任务进历史、status 仍可查）。修复前等待器只认
// ready / 用户取消两种出口，会空转到 15 分钟上限后才报「压缩准备超时」，与
// 早已变红的任务卡双重报错。
import { ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TransferTask } from "../lib/transferQueue";
import { useSftpDownload } from "./useSftpDownload";

type ChunkWaiter = {
  offset: number;
  resolve: (bytes: Uint8Array) => void;
  reject: (error: Error) => void;
  timer: number;
};

function mountDownload(status: () => Promise<unknown>, tasks: Record<string, Partial<TransferTask>> = {}) {
  const invoke = vi.fn((method: string) =>
    method === "sftp/transfer/status" ? status() : Promise.resolve(undefined));
  (window as unknown as { dbxPlugin: { invoke: typeof invoke } }).dbxPlugin = { invoke };
  const composable = useSftpDownload({
    t: (key) => key,
    showNotice: vi.fn(),
    showError: vi.fn(),
    session: ref({ sessionId: "s1" }),
    entries: ref([]),
    fileMenu: ref(undefined),
    localDownloadDir: ref(""),
    localCanSave: ref(true),
    transferTasks: tasks as Record<string, TransferTask>,
    cancelledTransferTasks: new Set(),
    downloadChunkWaiters: new Map<string, ChunkWaiter>(),
    waitWhilePaused: () => undefined,
    waitForTransferCompletion: async () => undefined,
    loadDownloadDir: () => "",
    loadDownloadUseDefaultDir: () => true,
    askDownloadTarget: vi.fn(),
    applyChosenDirAsDefault: vi.fn(),
    resolveDownloadConflictFor: async () => "overwrite",
    openTransferPanel: vi.fn(),
    pathFromUri: (uri: string) => uri,
    sudoDownload: () => false,
  });
  return { composable, invoke };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("waitForDownloadReady (issue #366)", () => {
  it("fails fast with the task error when the task failed during prep", async () => {
    vi.useFakeTimers();
    const { composable, invoke } = mountDownload(async () => ({ status: "failed" }), {
      "task-1": { error: "Failed to create download directory" },
    });
    const wait = composable.waitForDownloadReady("task-1", "gzip");
    const rejected = expect(wait).rejects.toMatchObject({ message: "Failed to create download directory", code: "transfer-terminal" });
    await vi.advanceTimersByTimeAsync(0);
    await rejected;
    // 第一次轮询就出环，不再按 1s 间隔空转到 15 分钟上限。
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting while the prep is still running, then resolves on ready", async () => {
    vi.useFakeTimers();
    let probe: unknown = { status: "running", ready: false, phase: "compressing" };
    const { composable } = mountDownload(async () => probe);
    const wait = composable.waitForDownloadReady("task-2", "gzip");
    let outcome = "pending";
    void wait.then(() => { outcome = "resolved"; }, () => { outcome = "rejected"; });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(outcome).toBe("pending");

    probe = { status: "running", ready: true };
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBe("resolved");
  });

  it("reports a task cancelled elsewhere as a user cancel", async () => {
    vi.useFakeTimers();
    const { composable } = mountDownload(async () => ({ status: "cancelled" }));
    const wait = composable.waitForDownloadReady("task-3", "gzip");
    const rejected = expect(wait).rejects.toMatchObject({ message: "transferStatus.cancelled", code: "transfer-cancelled" });
    await vi.advanceTimersByTimeAsync(0);
    await rejected;
  });

  it("treats an already completed task as ready", async () => {
    vi.useFakeTimers();
    const { composable } = mountDownload(async () => ({ status: "completed" }));
    const wait = composable.waitForDownloadReady("task-4", "gzip");
    await vi.advanceTimersByTimeAsync(0);
    await expect(wait).resolves.toBeUndefined();
  });

  it("returns immediately for plain downloads", async () => {
    const { composable, invoke } = mountDownload(async () => ({ status: "running" }));
    await expect(composable.waitForDownloadReady("task-5", undefined)).resolves.toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
  });
});
