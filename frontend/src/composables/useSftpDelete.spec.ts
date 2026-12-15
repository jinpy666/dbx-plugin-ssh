// @vitest-environment happy-dom
// useSftpDelete 行为测试：批量删除自 W03 起「一次 RPC」——sftp/deleteMany /
// sudo/removeMany 返回 { deleted, failed }，成功/部分失败按 deleted 通知
// onDeleted 供 App 本地对账（零重列），只有 RPC 整体异常才回退 loadDirectory
// 全量刷新。单项删除保持旧行为（sftp/delete + 全量重列）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import type { Ref } from "vue";
import type { SftpEntryKind } from "../lib/sftpEntries";
import type { BatchProgressState } from "../lib/sftpBatchProgress";
import { useSftpDelete } from "./useSftpDelete";

type DeleteEntry = { uri: string; name: string; kind: SftpEntryKind };
type BatchDeleteResult = { deleted: string[]; failed: Array<{ path: string; error: string }> };

const BATCH_TIMEOUT_MS = 10 * 60 * 1000;

function mountDelete(options: {
  onDeleted?: (paths: string[]) => void;
  failBatchPaths?: string[];
  sudo?: boolean;
  rejectBatch?: boolean;
  failPath?: string;
} = {}) {
  const invoke = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "sftp/deleteMany" || method === "sudo/removeMany") {
      if (options.rejectBatch) throw new Error("batch delete failed");
      const paths = method === "sudo/removeMany"
        ? ((params.paths as string[] | undefined) ?? [])
        : (((params.items as Array<{ path: string }> | undefined) ?? []).map((item) => item.path));
      const failedPaths = options.failBatchPaths ?? [];
      const failed = paths
        .filter((path) => failedPaths.includes(path))
        .map((path) => ({ path, error: "delete failed" }));
      const deleted = paths.filter((path) => !failedPaths.includes(path));
      return { deleted, failed } satisfies BatchDeleteResult;
    }
    if (params.path === options.failPath) throw new Error("delete failed");
    return {};
  });
  (window as unknown as { dbxPlugin: unknown }).dbxPlugin = { invoke };

  const deleteTarget = ref<DeleteEntry | undefined>(undefined);
  const selectedEntries = ref<DeleteEntry[]>([]);
  const batchDeleteOpen = ref(false);
  const deleteSubmitting = ref(false);
  const batchDeleteSubmitting = ref(false);
  const batchProgress = ref<BatchProgressState | null>(null);
  const showNotice = vi.fn();
  const showError = vi.fn();
  const loadDirectory = vi.fn(async (_path?: string) => {});
  const clearRowSelection = vi.fn();

  const deletion = useSftpDelete({
    t: (key: string, values?: Record<string, string | number>) =>
      values ? `${key}|${JSON.stringify(values)}` : key,
    showNotice,
    showError,
    session: ref({ sessionId: "s1" }),
    sudoMode: ref(options.sudo === true),
    currentPath: ref("/home"),
    deleteTarget,
    deleteSubmitting,
    batchDeleteOpen,
    batchDeleteSubmitting,
    batchProgress,
    selectedEntries: selectedEntries as Ref<DeleteEntry[]>,
    pathFromUri: (uri) => uri.replace(/^sftp:/, ""),
    joinRemote: (parent, name) => `${parent.replace(/\/+$/, "")}/${name}`,
    loadDirectory,
    clearRowSelection,
    archiveBusy: ref(false),
    onDeleted: options.onDeleted,
  });

  return {
    deletion,
    invoke,
    deleteTarget,
    selectedEntries,
    batchDeleteOpen,
    deleteSubmitting,
    batchDeleteSubmitting,
    batchProgress,
    showNotice,
    showError,
    loadDirectory,
    clearRowSelection,
  };
}

const file = (path: string): DeleteEntry => ({
  uri: `sftp:${path}`,
  name: path.slice(path.lastIndexOf("/") + 1),
  kind: "file",
});

const dir = (path: string): DeleteEntry => ({
  uri: `sftp:${path}`,
  name: path.slice(path.lastIndexOf("/") + 1),
  kind: "directory",
});

afterEach(() => {
  delete (window as unknown as { dbxPlugin?: unknown }).dbxPlugin;
});

describe("useSftpDelete", () => {
  it("批量删除成功：只调一次 sftp/deleteMany，onDeleted 收到 deleted，零重列", async () => {
    const onDeleted = vi.fn();
    const h = mountDelete({ onDeleted });
    h.selectedEntries.value = [file("/home/a.txt"), dir("/home/logs")];
    h.batchDeleteOpen.value = true;

    await h.deletion.confirmBatchDelete();

    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenCalledWith(
      "sftp/deleteMany",
      {
        sessionId: "s1",
        items: [
          { path: "/home/a.txt", recursive: false },
          { path: "/home/logs", recursive: true },
        ],
      },
      { timeoutMs: BATCH_TIMEOUT_MS },
    );
    expect(onDeleted).toHaveBeenCalledTimes(1);
    expect(onDeleted).toHaveBeenCalledWith(["/home/a.txt", "/home/logs"]);
    expect(h.loadDirectory).not.toHaveBeenCalled();
    expect(h.batchDeleteOpen.value).toBe(false);
    expect(h.clearRowSelection).toHaveBeenCalledTimes(1);
    expect(h.showNotice).toHaveBeenCalledWith("deleted");
    expect(h.showError).not.toHaveBeenCalled();
    expect(h.batchDeleteSubmitting.value).toBe(false);
    expect(h.batchProgress.value).toBeNull();
  });

  it("批量删除部分失败：逐项报错、对话框保持打开，onDeleted 只含成功路径，零重列", async () => {
    const onDeleted = vi.fn();
    const h = mountDelete({ onDeleted, failBatchPaths: ["/home/bad.txt"] });
    h.selectedEntries.value = [file("/home/ok.txt"), file("/home/bad.txt")];
    h.batchDeleteOpen.value = true;

    await h.deletion.confirmBatchDelete();

    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.showError).toHaveBeenCalledTimes(1);
    const message = String(h.showError.mock.calls[0]?.[0]);
    expect(message).toContain("/home/bad.txt: delete failed");
    expect(message).not.toContain("/home/ok.txt");
    expect(onDeleted).toHaveBeenCalledWith(["/home/ok.txt"]);
    expect(h.loadDirectory).not.toHaveBeenCalled();
    expect(h.batchDeleteOpen.value).toBe(true);
    expect(h.clearRowSelection).not.toHaveBeenCalled();
    expect(h.showNotice).not.toHaveBeenCalled();
    expect(h.batchDeleteSubmitting.value).toBe(false);
    expect(h.batchProgress.value).toBeNull();
  });

  it("批量删除全部失败：不重列、不清选中、对话框保持打开，等待用户重试", async () => {
    const onDeleted = vi.fn();
    const h = mountDelete({ onDeleted, failBatchPaths: ["/home/ok.txt", "/home/bad.txt"] });
    h.selectedEntries.value = [file("/home/ok.txt"), file("/home/bad.txt")];
    h.batchDeleteOpen.value = true;

    await h.deletion.confirmBatchDelete();

    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.showError).toHaveBeenCalledTimes(1);
    const message = String(h.showError.mock.calls[0]?.[0]);
    expect(message).toContain("/home/ok.txt: delete failed");
    expect(message).toContain("/home/bad.txt: delete failed");
    expect(onDeleted).not.toHaveBeenCalled();
    expect(h.loadDirectory).not.toHaveBeenCalled();
    expect(h.clearRowSelection).not.toHaveBeenCalled();
    expect(h.batchDeleteOpen.value).toBe(true);
    expect(h.showNotice).not.toHaveBeenCalled();
    expect(h.batchProgress.value).toBeNull();
  });

  it("sudo 模式：只调一次 sudo/removeMany，参数为 paths 数组", async () => {
    const onDeleted = vi.fn();
    const h = mountDelete({ onDeleted, sudo: true });
    h.selectedEntries.value = [file("/var/log/a.txt"), dir("/var/log/app")];
    h.batchDeleteOpen.value = true;

    await h.deletion.confirmBatchDelete();

    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenCalledWith(
      "sudo/removeMany",
      { sessionId: "s1", paths: ["/var/log/a.txt", "/var/log/app"] },
      { timeoutMs: BATCH_TIMEOUT_MS },
    );
    expect(onDeleted).toHaveBeenCalledWith(["/var/log/a.txt", "/var/log/app"]);
    expect(h.batchDeleteOpen.value).toBe(false);
  });

  it("批量删除 RPC 异常：showError + 回退 loadDirectory 全量刷新，不通知 onDeleted", async () => {
    const onDeleted = vi.fn();
    const h = mountDelete({ onDeleted, rejectBatch: true });
    h.selectedEntries.value = [file("/home/a.txt")];

    await h.deletion.confirmBatchDelete();

    expect(h.showError).toHaveBeenCalledTimes(1);
    expect(onDeleted).not.toHaveBeenCalled();
    expect(h.loadDirectory).toHaveBeenCalledTimes(1);
    expect(h.batchDeleteSubmitting.value).toBe(false);
    expect(h.batchProgress.value).toBeNull();
  });

  it("单项删除保持旧行为：sftp/delete + loadDirectory，不经 onDeleted", async () => {
    const onDeleted = vi.fn();
    const h = mountDelete({ onDeleted });
    h.deleteTarget.value = file("/home/a.txt");

    await h.deletion.confirmDelete();

    expect(h.invoke).toHaveBeenCalledWith("sftp/delete", {
      sessionId: "s1",
      path: "/home/a.txt",
      recursive: false,
    });
    expect(h.loadDirectory).toHaveBeenCalledTimes(1);
    expect(onDeleted).not.toHaveBeenCalled();
    expect(h.showNotice).toHaveBeenCalledWith("deleted");
  });
});
