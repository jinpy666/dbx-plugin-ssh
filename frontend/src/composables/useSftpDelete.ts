import type { Ref } from "vue";
import type { SftpEntryKind } from "../lib/sftpEntries";
import { advanceBatchProgress, createBatchProgress, type BatchProgressState } from "../lib/sftpBatchProgress";

// 列表条目的最小结构（App.vue 的 SftpEntry 为局部接口，按消费字段收敛）。
type DeleteEntry = { uri: string; name: string; kind: SftpEntryKind };
// 批量删除一次 RPC 的返回：逐项归因，未删除项进 failed。
type BatchDeleteResult = { deleted: string[]; failed: Array<{ path: string; error: string }> };
// 整批删除走一次远端 rm：大目录树可能较久，给 10 分钟预算。
const DELETE_BATCH_TIMEOUT_MS = 10 * 60 * 1000;
// 批次进度状态（App.vue 的 batchProgress 使用的结构，lib/sftpBatchProgress

/** SFTP 删除与批量操作：单条删除（sudo 通道分流）、多选批量删除（W03 起
 *  一次 RPC：sftp/deleteMany / sudo/removeMany + 本地对账，零重列）、批量
 *  归档（sftp/archive 逐项 + 批次进度）。batchProgress 批次进度为外部编辑/
 *  文件夹上传共用，仍由 App.vue 持有；clearRowSelection/archiveBusy 分别来
 *  自 useSftpSelectionClipboard/useSftpArchive（晚于本域调用点），以惰性注
 *  入；onDeleted 由 App.vue 注入（按后端确认的 deleted 从列表/选中/侧栏树
 *  摘除，lib/sftpDeleteReconcile）。批量删除的规划/对账逻辑参考
 *  apolloqi123/dbx-plugin-remotex（MIT）。 */
export function useSftpDelete(options: {
  t: (key: string, values?: Record<string, string | number>) => string;
  showNotice: (message: string) => void;
  showError: (cause: unknown, target?: "terminal" | "sftp") => void;
  session: Ref<{ sessionId?: string } | undefined>;
  sudoMode: Ref<boolean>;
  currentPath: Ref<string>;
  deleteTarget: Ref<DeleteEntry | undefined>;
  deleteSubmitting: Ref<boolean>;
  batchDeleteOpen: Ref<boolean>;
  batchDeleteSubmitting: Ref<boolean>;
  batchProgress: Ref<BatchProgressState | null>;
  selectedEntries: Ref<DeleteEntry[]>;
  pathFromUri: (uri: string) => string;
  joinRemote: (parent: string, name: string) => string;
  loadDirectory: (path?: string) => Promise<void>;
  clearRowSelection: () => void;
  archiveBusy: Ref<boolean>;
  /** 批量删除返回后回调后端确认删除的路径（失败批次只含已成功项），App
   *  据此做本地对账（零重列）；RPC 整体异常时不回调，调用方回退全量刷新。 */
  onDeleted?: (deletedPaths: string[]) => void;
}) {
  const { t, showNotice, showError, session, sudoMode, currentPath, deleteTarget, deleteSubmitting, batchDeleteOpen, batchDeleteSubmitting, batchProgress, selectedEntries, pathFromUri, joinRemote, loadDirectory, clearRowSelection, archiveBusy, onDeleted } = options;

async function confirmDelete() {
  if (!session.value || !deleteTarget.value) return;
  deleteSubmitting.value = true;
  try {
    const path = pathFromUri(deleteTarget.value.uri);
    if (sudoMode.value) {
      await window.dbxPlugin.invoke(deleteTarget.value.kind === "directory" ? "sudo/removeAll" : "sudo/remove", {
        sessionId: session.value.sessionId,
        path,
      });
    } else {
      await window.dbxPlugin.invoke("sftp/delete", {
        sessionId: session.value.sessionId,
        path,
        recursive: deleteTarget.value.kind === "directory",
      });
    }
    deleteTarget.value = undefined;
    await loadDirectory();
    showNotice(t("deleted"));
  } catch (cause) {
    showError(cause);
  } finally {
    deleteSubmitting.value = false;
  }
}

async function confirmBatchDelete() {
  const sessionId = session.value?.sessionId;
  const targets = selectedEntries.value;
  if (!sessionId || !targets.length || batchDeleteSubmitting.value) return;
  batchDeleteSubmitting.value = true;
  batchProgress.value = createBatchProgress(targets.length);
  // 可信删除清单（后端返回）：成功（含全失败/部分失败）时本地对账，不再
  // 全量重列（重列会清空选中态，破坏 failed 项保持选中可重试）；仅 RPC
  // 整体异常时保持缺省，回退全量刷新（重列出的列表必然与远端一致）。
  let deletedPaths: string[] | undefined;
  try {
    try {
      // 一次 RPC 完成整批（远端按 128 项分片 `rm`），不再逐项 invoke +
      // 逐项 SFTP 往返；sudo 车道同样一次认证跑完整批。
      const items = targets.map((entry) => ({
        path: pathFromUri(entry.uri),
        recursive: entry.kind === "directory",
      }));
      const result = sudoMode.value
        ? await window.dbxPlugin.invoke<BatchDeleteResult>(
            "sudo/removeMany",
            { sessionId, paths: items.map((item) => item.path) },
            { timeoutMs: DELETE_BATCH_TIMEOUT_MS },
          )
        : await window.dbxPlugin.invoke<BatchDeleteResult>(
            "sftp/deleteMany",
            { sessionId, items },
            { timeoutMs: DELETE_BATCH_TIMEOUT_MS },
          );
      // RPC 已成功返回：无论 deleted 是否为空都视为可信结果（全失败时
      // deleted 为空数组，仍不应回退全量刷新清掉选中态）。
      deletedPaths = result.deleted;
      batchProgress.value = {
        total: targets.length,
        done: result.deleted.length,
        failed: result.failed.length,
        current: "",
      };
      if (result.failed.length > 0) {
        // 部分失败：逐项列出「路径: 错误」，对话框保持打开（未删项仍选中，
        // 可直接重试）；已删项仍走本地对账。
        const details = result.failed.map((item) => `${item.path}: ${item.error}`).join("; ");
        showError(`${t("sftpBatch.deleteFailed", { count: result.failed.length })}: ${details}`, "sftp");
      } else {
        batchDeleteOpen.value = false;
        clearRowSelection();
        showNotice(t("deleted"));
      }
      if (result.deleted.length) onDeleted?.(result.deleted);
    } catch (cause) {
      showError(cause, "sftp");
    }
    if (!deletedPaths) await loadDirectory();
  } finally {
    batchDeleteSubmitting.value = false;
    batchProgress.value = null;
  }
}

async function batchArchive() {
  const sessionId = session.value?.sessionId;
  const targets = selectedEntries.value;
  if (!sessionId || !targets.length || archiveBusy.value) return;
  archiveBusy.value = true;
  let progress = createBatchProgress(targets.length);
  batchProgress.value = progress;
  try {
    let done = 0;
    for (const entry of targets) {
      const archiveName = `${entry.name}.tar.gz`;
      try {
        await window.dbxPlugin.invoke("sftp/archive", {
          sessionId,
          sourcePaths: [pathFromUri(entry.uri)],
          archivePath: joinRemote(currentPath.value, archiveName),
        }, { timeoutMs: 30 * 60 * 1000 });
        progress = advanceBatchProgress(progress, { name: archiveName, ok: true });
      } catch (cause) {
        progress = advanceBatchProgress(progress, { name: archiveName, ok: false });
        throw cause;
      }
      batchProgress.value = progress;
      done += 1;
    }
    showNotice(t("sftpBatch.archiveDone", { count: done }));
    await loadDirectory();
  } catch (cause) {
    showError(cause);
    await loadDirectory();
  } finally {
    archiveBusy.value = false;
    batchProgress.value = null;
  }
}


  return {
    confirmDelete,
    confirmBatchDelete,
    batchArchive,
  };
}
