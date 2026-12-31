import { type Ref } from "vue";
import type { SftpEntryKind } from "../lib/sftpEntries";
import type { TransferTask } from "../lib/transferQueue";

type DownloadListEntry = { uri: string; name: string; kind: SftpEntryKind; size?: number };
import { confirmDialog } from "../lib/confirmDialog";
import { formatBytes } from "../lib/format";
import { MIB } from "../lib/settingsModel";
import { folderDownloadOutcome, type FolderDownloadFinish } from "../lib/sftpFolderDownload";
import { standaloneArrayBuffer } from "../lib/standaloneBuffer";
import type { DownloadChunkWaiter } from "./useTransferQueue";
import { isLiveTransferStatus } from "../lib/transferOrder";
import {
  classifyDownloadChunkWait,
  downloadChunkWaitDelayMs,
  DOWNLOAD_CHUNK_WAIT_MAX_MS,
  DOWNLOAD_CHUNK_WAIT_MAX_STATUS_FAILURES,
} from "../lib/downloadChunkWait";

/** SFTP 下载落盘链：单文件/目录/批量下载（saveToLocal 直落 vs 分块拉取）、
 * 本机能力探测缓存、宿主 saveFile 兜底（沙箱 iframe 内 <a download> 被静默
 * 丢弃，issue #93）、下载目录/「每次询问」/冲突策略联动、落盘后定位/打开。
 * 分块暂停/取消等待器经 useTransferQueue 解构传入（引用语义）。 */
export function useSftpDownload(options: {
  t: (key: string, values?: Record<string, string | number>) => string;
  showNotice: (message: string, actions?: Array<{ label: string; run: () => void }>) => void;
  showError: (cause: unknown, target?: "terminal" | "sftp", retry?: () => void) => void;
  session: Ref<{ sessionId?: string } | undefined>;
  entries: Ref<DownloadListEntry[]>;
  fileMenu: Ref<{ entry: DownloadListEntry; selection: string[] } | undefined>;
  localDownloadDir: Ref<string>;
  localCanSave: Ref<boolean>;
  transferTasks: Record<string, TransferTask>;
  cancelledTransferTasks: Set<string>;
  downloadChunkWaiters: Map<string, DownloadChunkWaiter[]>;
  waitWhilePaused: (taskId: string) => Promise<void> | undefined;
  /** 自主下载：挂起直到终态 progress 事件（事件丢失时由状态轮询兜底结算）。 */
  waitForTransferCompletion: (taskId: string, status?: string) => Promise<void>;
  loadDownloadDir: () => string;
  loadDownloadUseDefaultDir: () => boolean;
  askDownloadTarget: (fileName: string) => Promise<{ dir: string; setDefault: boolean } | undefined>;
  applyChosenDirAsDefault: (dir: string) => void;
  resolveDownloadConflictFor: (dir: string, fileName: string) => Promise<"rename" | "overwrite" | undefined>;
  openTransferPanel: () => void;
  pathFromUri: (uri: string) => string;
  /** sudo 模式 + 可写连接（UploadSudo/DownloadSudo 同源判定）：批量下载对
   * 普通文件走 sudo 车道，与右键单项下载的分流一致；目录仍走普通树下载。 */
  sudoDownload: () => boolean;
}) {
  const { t, showNotice, showError, session, entries, fileMenu, localDownloadDir, localCanSave, transferTasks, cancelledTransferTasks, downloadChunkWaiters, waitWhilePaused, waitForTransferCompletion, loadDownloadDir, loadDownloadUseDefaultDir, askDownloadTarget, applyChosenDirAsDefault, resolveDownloadConflictFor, openTransferPanel, pathFromUri, sudoDownload } = options;

// 列表条目/下载起始信息的最小结构（App.vue 的 SftpEntry/DownloadInfo 为局部接口）。
type DownloadListEntry = { uri: string; name: string; kind: SftpEntryKind; size?: number };
type DownloadStartInfo = { taskId: string; fileName: string; size: number; chunkSize: number; resumeOffset?: number; fileCount?: number; compression?: string; [key: string]: unknown };

// Above this size the browser download path buffers the whole file in memory, so ask first.
const WEB_DOWNLOAD_WARNING_BYTES = 512 * MIB;

/** 压缩下载的 prep 等待（M33）：start 返回 compression=gzip 时，sidecar 正
 * 在后台做「远端 gzip/tar → 拉取 → 本地解压」，分块泵必须等 ready 才能开
 * 始（staging 未就绪时 download/next 直接报错）。事件丢失时以 status 轮询
 * 兜底（1s 间隔，ready 标记 / 任务终态 / 用户取消三种出口），上限 15 分钟
 * ——16GiB 归档的打包+解压在本机盘上也不该更久。 */
async function waitForDownloadReady(taskId: string, compression: string | undefined): Promise<void> {
  if (compression !== "gzip") return;
  const deadline = Date.now() + 15 * 60 * 1000;
  // 单次查询失败不判死（桥抖动/sidecar 瞬忙），连续失败才中止——一次抖动
  // 就取消一个仍在健康打包的任务太脆（与 useTransferQueue watchdog 的口径
  // 一致：查询失败不算终态）。连续上限 ≈10 轮，远短于 15 分钟窗口。
  let pollFailures = 0;
  const maxConsecutivePollFailures = 10;
  while (Date.now() < deadline) {
    if (cancelledTransferTasks.has(taskId)) throw new Error(t("transferStatus.cancelled"));
    const status = await window.dbxPlugin.invoke<{ ready?: boolean; status?: string } | undefined>("sftp/transfer/status", { taskId }).catch(() => undefined);
    if (!status) {
      pollFailures += 1;
      if (pollFailures >= maxConsecutivePollFailures) throw new Error(t("errors.downloadChunkTimeout"));
    } else {
      pollFailures = 0;
      // 已完成也是就绪：自主任务可能在两次轮询之间跑完。
      if (status.ready || status.status === "completed") return;
      // prep 期任务已终态（issue #366：回退到普通管线时本机落点建不出来，
      // 后端就地 failed；或他处取消）：按终态立即出环，交给调用方的失败闭环，
      // 不再空转到 15 分钟上限后才报「压缩准备超时」。
      const state = typeof status.status === "string" ? status.status : "";
      if (state && !isLiveTransferStatus(state)) {
        throw Object.assign(new Error(transferTasks[taskId]?.error || t(`transferStatus.${state}`)), { code: state === "cancelled" ? "transfer-cancelled" : "transfer-terminal" });
      }
    }
    await new Promise((resolve) => window.setTimeout(resolve, 1000));
  }
  throw new Error(t("transferCompress.prepTimeout"));
}

// 本机落盘能力探测（sidecar local/capabilities）：宿主缺 fileTransfer API 时，
// 桌面端 sidecar 可直接把下载写进本机下载目录；web/docker 模式探测失败或
// canSaveLocal=false 时回退浏览器 <a download>。结果按工作台生命周期缓存。
let localCapabilities: Promise<{ canSaveLocal: boolean; downloadsDir: string } | undefined> | undefined;

function probeLocalCapabilities() {
  localCapabilities ??= window.dbxPlugin
    .invoke<{ canSaveLocal: boolean; downloadsDir: string }>("local/capabilities")
    .then((result) => {
      localDownloadDir.value = result.downloadsDir || "";
      localCanSave.value = result.canSaveLocal;
      return result;
    })
    .catch(() => undefined);
  return localCapabilities;
}

/** 单文件/目录下载入口；forceSudo 走 sudo/download/start（M14-C DownloadSudo，
 * root 大文件二进制下载）——start 换方法换参数名（path），分块循环、finish、
 * 取消与进度面板全部复用既有下载管线，取消路径的 sftp/transfer/cancel 对
 * sudo 任务同样生效（sidecar 会顺带清掉远端临时件）。askTarget（issue #303
 * 右键「下载到…」）：对该次下载强制走目录询问，不必翻转全局「使用默认地址」。 */
async function downloadEntry(entry: DownloadListEntry, forceSudo = false, expandLzpack = false, askTarget = false) {
  fileMenu.value = undefined;
  // 目录条目走递归文件夹下载（tree/start + 同一分块管线）；文件沿用单文件管线。
  // sudo 下载只覆盖普通文件：root 目录没有对应的暂存语义，明确拒绝。
  if (forceSudo && entry.kind !== "file") {
    showError(new Error(t("sudoDownload.filesOnly")));
    return;
  }
  // 显式解压下载（ST10）：仅普通文件——.dbxz 源不存在目录形态；sudo 车道
  // 不参与（root 车道无解压语义）。
  if (expandLzpack && entry.kind !== "file") {
    showError(new Error(t("sftpLzpack.filesOnly")));
    return;
  }
  if (entry.kind === "directory") {
    await downloadDirectoryEntry(entry);
    return;
  }
  openTransferPanel();
  if (!session.value || entry.kind !== "file") return;
  // Prefer the sidecar local sink on desktop so completed downloads retain a
  // validated localPath for the reveal/open actions in the transfer panel and
  // persisted history. Fall back to the host file-transfer bridge when a
  // local filesystem is unavailable (web/docker).
  const local = await probeLocalCapabilities();
  const saveToLocal = !!local?.canSaveLocal;
  // 「使用默认地址」关闭时先选保存目录；取消则整次下载不发生。
  // 仅本地落盘可指定目录——web/docker 浏览器下载由浏览器决定位置。
  let dirOverride = "";
  let setDefaultAfter = false;
  if (saveToLocal && (askTarget || !loadDownloadUseDefaultDir())) {
    const chosen = await askDownloadTarget(entry.name);
    if (chosen === undefined) return;
    dirOverride = chosen.dir.trim();
    setDefaultAfter = chosen.setDefault;
  }
  // 冲突策略：ask 且确实撞名时先问，取消则整次下载不发生（仅本地落盘可查本机目录）。
  const conflict = saveToLocal ? await resolveDownloadConflictFor(dirOverride, entry.name) : undefined;
  if (saveToLocal && conflict === undefined) return;
  const fileTransfer = saveToLocal ? undefined : window.dbxPlugin.fileTransfer;
  // Web/Docker mode has no local sink and no host save dialog; the whole file
  // is buffered in browser memory before saving, so warn before large ones.
  if (!fileTransfer && !saveToLocal && (entry.size || 0) > WEB_DOWNLOAD_WARNING_BYTES && !(await confirmDialog(t("webDownload.largeWarning", { name: entry.name, size: formatBytes(entry.size || 0) }), { danger: false }))) return;

  let info: DownloadStartInfo | undefined;
  let target: { handleId: string; chunkBytes: number } | undefined;
  const chunks = fileTransfer || saveToLocal ? undefined : ([] as Uint8Array[]);
  try {
    const startParams = {
      sessionId: session.value.sessionId,
      saveToLocal,
      // 本机落盘时字节由 sidecar 直接写盘：请它自己跑完分块循环并收尾
      // （autonomous），这里只等进度与终态事件——不再逐片 invoke(next) 把
      // 同样的字节经桥拖回来一遍。浏览器模式（无本机落盘）仍走分块帧。
      autonomous: saveToLocal,
      downloadDir: dirOverride || loadDownloadDir() || undefined,
      conflict: conflict === "overwrite" ? "overwrite" : undefined,
    };
    // sudo 下载族参数名用 path（与 sudo/stat 等同族一致），sftp 族用 remotePath。
    info = forceSudo
      ? await window.dbxPlugin.invoke<DownloadStartInfo>("sudo/download/start", { ...startParams, path: pathFromUri(entry.uri) })
      : await window.dbxPlugin.invoke<DownloadStartInfo>("sftp/download/start", { ...startParams, remotePath: pathFromUri(entry.uri), expandLzpack: expandLzpack || undefined });
    // 小文件的终态事件可能先于这一行到达：自主任务已有行就不覆盖回 0。
    if (!(info.autonomous === true && transferTasks[info.taskId])) {
      transferTasks[info.taskId] = { taskId: info.taskId, sessionId: session.value.sessionId, direction: "download", fileName: info.fileName, size: info.size, transferred: 0, status: "queued", joinedAt: Date.now(), compression: info.compression === "gzip" ? "gzip" : info.compression === "lzpack" ? "lzpack" : undefined };
    }
    // 压缩任务等 prep 就绪（M33）：普通任务（含 sudo/回退）立即返回。
    await waitForDownloadReady(info.taskId, info.compression);
    let localPath: string | undefined;
    if (info.autonomous === true) {
      // 暂停期间终态事件不会到来，但等待器只认终态，不需要在循环里让位。
      await waitForTransferCompletion(info.taskId, transferTasks[info.taskId]?.status);
      localPath = transferTasks[info.taskId]?.localPath;
      if (!localPath) {
        // 终态事件丢失、由状态轮询结算：从账本补回落盘路径。
        localPath = await window.dbxPlugin.invoke<{ localPath?: string }>("sftp/transfer/status", { taskId: info.taskId }).then((status) => status?.localPath).catch(() => undefined);
      }
    } else {
    // beginSave 在用户取消原生保存框时按契约返回 null：必须立刻终止整个下载，
    // 否则 target=null 会让循环滑进「只推进度不写盘」分支，最终提示成功却无文件。
    target = fileTransfer ? (await fileTransfer.beginSave({ name: info.fileName, size: info.size })) ?? undefined : undefined;
    if (fileTransfer && !target) {
      await window.dbxPlugin.invoke("sftp/transfer/cancel", { taskId: info.taskId, reason: "user" }).catch(() => undefined);
      cancelledTransferTasks.add(info.taskId);
      throw new Error(t("transferStatus.cancelled"));
    }
    // 两段流水线：每块一次 host↔sidecar↔WebView 往返（256 KiB/块 + 二进制帧
    // 解码）是低 RTT 链路上的固定成本，远端预取/多流都掩盖不了。拿到第 N 块
    // 的响应后先发第 N+1 块请求，再等/写第 N 块的帧，让请求与帧交付重叠；
    // 发新请求前仍检查暂停，暂停后不再继续拉流。
    let offset = 0;
    const chunkTaskId = info.taskId;
    const issueChunk = (chunkOffset: number) => {
      const chunk = waitForDownloadChunk(chunkTaskId, chunkOffset);
      const result = window.dbxPlugin.invoke<{ length: number; eof: boolean }>("sftp/download/next", { taskId: chunkTaskId, offset: chunkOffset });
      // Cancellation interrupts via the chunk waiter; swallow the rejection of the
      // in-flight request so it cannot surface as an unhandled promise rejection.
      result.catch(() => undefined);
      return { chunk, result };
    };
    let pending: ReturnType<typeof issueChunk> | undefined = offset < info.size ? issueChunk(0) : undefined;
    while (pending) {
      await waitWhilePaused(info.taskId);
      const current = pending;
      const result = await current.result;
      if (!result.eof && result.length === 0) throw new Error(t("errors.downloadEmptyChunk"));
      const nextOffset = offset + result.length;
      pending = undefined;
      if (!result.eof && nextOffset < info.size) {
        await waitWhilePaused(info.taskId);
        pending = issueChunk(nextOffset);
      }
      const chunk = await current.chunk;
      if (chunk.byteLength !== result.length) throw new Error(t("errors.downloadChunkLength"));
      if (chunks) {
        chunks.push(chunk);
        offset += chunk.byteLength;
      } else if (fileTransfer && target) {
        // issue #116：同 trzsz 落盘——transfer 列表只收 ArrayBuffer，交独立 buffer。
        const write = await fileTransfer.write(target.handleId, offset, standaloneArrayBuffer(chunk));
        offset = write.nextOffset;
      } else {
        offset += chunk.byteLength;
      }
      const task = transferTasks[info.taskId];
      if (task) {
        task.status = "running";
        task.transferred = offset;
      }
      if (result.eof) break;
    }
    if (target) {
      await fileTransfer!.finish(target.handleId);
      target = undefined;
    } else if (chunks) {
      await saveHostFile(chunks, info.fileName);
    }
    const finishResult = await window.dbxPlugin.invoke<{ localPath?: string }>("sftp/download/finish", { taskId: info.taskId });
    localPath = finishResult?.localPath;
    }
    cancelledTransferTasks.delete(info.taskId);
    const task = transferTasks[info.taskId];
    if (task) {
      task.status = "completed";
      task.transferred = info.size;
      if (localPath) task.localPath = localPath;
    }
    // 完成闭环：本机落盘的下载给出「打开文件 / 打开目录」动作。
    if (localPath) {
      const savedPath = localPath;
      showNotice(t("downloadedTo", { name: info.fileName, path: savedPath }), [
        { label: t("openDownloadedFile"), run: () => void openTransferTarget(savedPath) },
        { label: t("revealInFolder"), run: () => void revealTransferTarget(savedPath) },
      ]);
    } else {
      showNotice(t("downloaded", { name: info.fileName }));
    }
    if (setDefaultAfter) applyChosenDirAsDefault(dirOverride);
  } catch (cause) {
    if (info) {
      // 流水线下可能有 2 个在途等待器：全部摘掉并拒绝，避免悬挂到 30s 超时。
      for (const waiter of downloadChunkWaiters.get(info.taskId) ?? []) window.clearTimeout(waiter.timer);
      downloadChunkWaiters.delete(info.taskId);
    }
    if (target && fileTransfer) await fileTransfer.cancel(target.handleId).catch(() => undefined);
    if (info) await window.dbxPlugin.invoke("sftp/transfer/cancel", { taskId: info.taskId }).catch(() => undefined);
    if (info && cancelledTransferTasks.delete(info.taskId)) {
      const task = transferTasks[info.taskId];
      if (task) task.status = "cancelled";
      showNotice(t("transferStatus.cancelled"));
    } else {
      // 失败闭环：横幅带「重试」，按原入口完整重跑（含询问/冲突流程）。
      showError(cause, "sftp", () => void downloadEntry(entry, forceSudo, expandLzpack));
    }
  }
}

// —— 递归文件夹下载（issue #46）：目录条目 → sftp/download/tree/start ——
// 复用单文件下载的分块循环（saveToLocal 语义：字节留在 sidecar 落盘，前端
// 只跟进度）；与文件下载的差异：必须本机落盘（web/docker 无本地文件系统时
// 不可用），循环跑到 eof 为止（空树也会先收到一次空 eof 块），根名撞车由
// sidecar 自动让位（无「覆盖」语义），取消/未完成时 sidecar 整树删除。
async function downloadDirectoryEntry(entry: DownloadListEntry) {
  fileMenu.value = undefined;
  openTransferPanel();
  if (!session.value || entry.kind !== "directory") return;
  const local = await probeLocalCapabilities();
  if (!local?.canSaveLocal) {
    showError(new Error(t("folderDownload.unsupported")));
    return;
  }
  // 「使用默认地址」关闭时先选保存目录；取消则整次下载不发生。
  let dirOverride = "";
  let setDefaultAfter = false;
  if (!loadDownloadUseDefaultDir()) {
    const chosen = await askDownloadTarget(entry.name);
    if (chosen === undefined) return;
    dirOverride = chosen.dir.trim();
    setDefaultAfter = chosen.setDefault;
  }
  let info: DownloadStartInfo | undefined;
  try {
    // start 里做远端递归扫描（有界）：树很大时这一步本身耗时，给足超时。
    info = await window.dbxPlugin.invoke<DownloadStartInfo>("sftp/download/tree/start", {
      sessionId: session.value.sessionId,
      remotePath: pathFromUri(entry.uri),
      // 文件夹下载恒为本机落盘：sidecar 自己跑完分块循环并收尾。
      autonomous: true,
      downloadDir: dirOverride || loadDownloadDir() || undefined,
    }, { timeoutMs: 10 * 60 * 1000 });
    if (!(info.autonomous === true && transferTasks[info.taskId])) {
    transferTasks[info.taskId] = {
      taskId: info.taskId,
      sessionId: session.value.sessionId,
      direction: "download",
      fileName: info.fileName,
      size: info.size,
      transferred: 0,
      status: "running",
      fileCount: info.fileCount,
      compression: info.compression === "gzip" ? "gzip" : undefined,
    };
    }
    // 压缩树等「远端 tar.gz → 拉取 → 本地解包」prep 就绪（M33）。
    await waitForDownloadReady(info.taskId, info.compression);
    let outcome: ReturnType<typeof folderDownloadOutcome>;
    if (info.autonomous === true) {
      await waitForTransferCompletion(info.taskId, transferTasks[info.taskId]?.status);
      // 终态事件带回 finish 的全部字段（localPath/计数/失败样本）。
      outcome = folderDownloadOutcome(transferTasks[info.taskId]);
    } else {
    let offset = 0;
    const chunkTaskId = info.taskId;
    const issueChunk = (chunkOffset: number) => {
      const chunk = waitForDownloadChunk(chunkTaskId, chunkOffset);
      const result = window.dbxPlugin.invoke<{ length: number; eof: boolean }>("sftp/download/next", { taskId: chunkTaskId, offset: chunkOffset });
      // 取消会通过分块等待器中断；吞掉在途请求的拒绝避免 unhandled rejection。
      result.catch(() => undefined);
      return { chunk, result };
    };
    let pending: ReturnType<typeof issueChunk> | undefined = issueChunk(0);
    while (pending) {
      await waitWhilePaused(info.taskId);
      const current = pending;
      const result = await current.result;
      if (!result.eof && result.length === 0) throw new Error(t("errors.downloadEmptyChunk"));
      const nextOffset = offset + result.length;
      pending = undefined;
      if (!result.eof) {
        await waitWhilePaused(info.taskId);
        pending = issueChunk(nextOffset);
      }
      const chunk = await current.chunk;
      offset = nextOffset;
      if (chunk.byteLength && chunk.byteLength !== result.length) throw new Error(t("errors.downloadChunkLength"));
      const task = transferTasks[info.taskId];
      if (task) {
        task.status = "running";
        task.transferred = offset;
      }
      if (result.eof) break;
    }
    const finish = await window.dbxPlugin.invoke<FolderDownloadFinish>("sftp/download/finish", { taskId: info.taskId }, { timeoutMs: 30 * 60 * 1000 });
    outcome = folderDownloadOutcome(finish);
    }
    cancelledTransferTasks.delete(info.taskId);
    const task = transferTasks[info.taskId];
    if (task) {
      task.status = "completed";
      task.transferred = info.size;
      if (outcome.localPath) task.localPath = outcome.localPath;
      task.failedCount = outcome.failedCount || undefined;
      task.failureSample = outcome.failureSample || undefined;
      task.currentFile = undefined;
    }
    const revealActions = outcome.localPath
      ? [
          {
            label: t("revealInFolder"),
            run: () => {
              const savedPath = outcome.localPath;
              if (savedPath) void revealTransferTarget(savedPath);
            },
          },
        ]
      : [];
    let message: string;
    if (outcome.partial) {
      message = t("folderDownload.completedWithFailures", { path: outcome.localPath, count: outcome.failedCount, total: outcome.fileCount });
    } else {
      message = t("downloadedToDir", { count: outcome.fileCount, path: outcome.localPath });
    }
    if (outcome.skippedCount) message += t("folderDownload.skippedNote", { count: outcome.skippedCount });
    showNotice(message, revealActions);
    if (setDefaultAfter) applyChosenDirAsDefault(dirOverride);
  } catch (cause) {
    if (info) {
      for (const waiter of downloadChunkWaiters.get(info.taskId) ?? []) window.clearTimeout(waiter.timer);
      downloadChunkWaiters.delete(info.taskId);
      await window.dbxPlugin.invoke("sftp/transfer/cancel", { taskId: info.taskId }).catch(() => undefined);
      if (cancelledTransferTasks.delete(info.taskId)) {
        const task = transferTasks[info.taskId];
        if (task) task.status = "cancelled";
        showNotice(t("transferStatus.cancelled"));
      } else {
        showError(cause, "sftp", () => void downloadDirectoryEntry(entry));
      }
    } else {
      showError(cause, "sftp", () => void downloadDirectoryEntry(entry));
    }
  }
}

// 多选批量下载：文件与目录混选，逐项走各自管线（单项失败不阻断剩余项）。
// sudo 模式 + 可写连接时普通文件换 sudo 车道（DownloadSudo），目录保持
// 普通树下载（sudo 下载无目录暂存语义）。
async function batchDownload() {
  const menu = fileMenu.value;
  fileMenu.value = undefined;
  if (!menu) return;
  const sudoFiles = sudoDownload();
  const uris = menu.selection.length ? menu.selection : [menu.entry.uri];
  const targets = entries.value.filter((entry: DownloadListEntry) => uris.includes(entry.uri));
  for (const entry of targets) {
    if (entry.kind !== "file" && entry.kind !== "directory") continue;
    await downloadEntry(entry, sudoFiles && entry.kind === "file");
  }
}

// 宿主单次落盘上限（pluginHostBridge MAX_BRIDGE_SAVE_BYTES）：超出时明确报错，
// 绝不回退 iframe 内 <a download>——sandbox="allow-scripts" 下该动作被浏览器
// 静默丢弃，正是 issue #93「提示成功但本机没有文件」的根因。
const HOST_SAVE_MAX_BYTES = 512 * MIB;

/**
 * 无 fileTransfer 宿主（DBX 0.6.14–0.6.17 及全部 web/docker 旧宿主）的落盘路径：
 * 把整包字节交给宿主顶层页面（host.saveFile）保存。宿主顶层文档不受插件 iframe
 * 的 sandbox 约束；桌面端宿主同时弹出原生保存对话框。用户取消返回 null。
 */
async function saveHostFile(chunks: Uint8Array[], fileName: string): Promise<void> {
  if (!window.dbxPlugin.saveFile) throw new Error(t("errors.localSaveUnavailable"));
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  if (total > HOST_SAVE_MAX_BYTES) throw new Error(t("errors.localSaveTooLarge", { size: formatBytes(total), limit: formatBytes(HOST_SAVE_MAX_BYTES) }));
  // Runtime chunks always come from decodeBase64 (ArrayBuffer-backed); merge
  // into one buffer because host.saveFile is a single-shot, no-append bridge.
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const saved = await window.dbxPlugin.saveFile({ fileName, contentType: "application/octet-stream" }, merged);
  if (!saved) throw new Error(t("transferStatus.cancelled"));
}

function waitForDownloadChunk(taskId: string, offset: number) {
  return new Promise<Uint8Array>((resolve, reject) => {
    const startedAt = Date.now();
    let settled = false;
    let statusFailures = 0;
    // 一个任务可同时有两个在途等待器（流水线预发的下一块 + 本块），按 offset
    // 登记成数组：结算/超时只摘自己那一项，不误伤另一块（自定义流水线）。
    const waiter = {
      offset,
      resolve: (bytes: Uint8Array) => settle(() => resolve(bytes)),
      reject: (error: Error) => settle(() => reject(error)),
      timer: 0,
    } as DownloadChunkWaiter;
    const dropWaiter = () => {
      const current = downloadChunkWaiters.get(taskId);
      if (!current) return;
      const index = current.indexOf(waiter);
      if (index >= 0) current.splice(index, 1);
      if (current.length === 0) downloadChunkWaiters.delete(taskId);
    };
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(waiter.timer);
      dropWaiter();
      outcome();
    };
    const arm = (step: number) => {
      waiter.timer = window.setTimeout(async () => {
        if (settled) return;
        if (Date.now() - startedAt >= DOWNLOAD_CHUNK_WAIT_MAX_MS) {
          settle(() => reject(new Error(t("errors.downloadChunkTimeout"))));
          return;
        }
        // 首查/重查只确认任务是否还健康（#329）：慢链路上一片读满 1 MiB
        // 可能远超 30s，固定死线会误杀仍在推进的下载（与 #305 上传 ACK
        // 同一根因）。查询失败不算终态，连续失败才判失联。
        const snapshot = await window.dbxPlugin
          .invoke<{ status?: string; transferred?: number }>("sftp/transfer/status", { taskId })
          .catch(() => undefined);
        // 状态 RPC 在途期间本片二进制帧可能已到达（App.vue 已结算并摘除本
        // 等待器）——此时不能再排下一轮。
        if (settled) return;
        const outcome = classifyDownloadChunkWait(snapshot, offset);
        if (outcome === "unavailable") statusFailures += 1;
        else statusFailures = 0;
        if (
          outcome === "terminal"
          || outcome === "chunk-lost"
          || statusFailures >= DOWNLOAD_CHUNK_WAIT_MAX_STATUS_FAILURES
        ) {
          settle(() => reject(new Error(t("errors.downloadChunkTimeout"))));
          return;
        }
        arm(step + 1);
      }, downloadChunkWaitDelayMs(step));
    };
    // 先登记再起表：预发的下一块可能在本等待器登记前就回来。
    const existing = downloadChunkWaiters.get(taskId) ?? [];
    existing.push(waiter);
    downloadChunkWaiters.set(taskId, existing);
    arm(0);
  });
}

// 在文件管理器中定位本机落盘的下载（sidecar 校验过该路径确为本插件记录）。
async function revealTransferTarget(path: string) {
  try {
    await window.dbxPlugin.invoke("local/reveal", { path });
  } catch (cause) {
    showError(cause);
  }
}

// 在系统默认应用中打开已完成的下载；sidecar 会校验路径必须来自本插件
// 的完成历史，避免把这个按钮变成任意本机路径打开入口。
async function openTransferTarget(path: string) {
  try {
    await window.dbxPlugin.invoke("local/open", { path });
  } catch (cause) {
    showError(cause);
  }
}


  return {
    waitForDownloadChunk,
    waitForDownloadReady,
    probeLocalCapabilities,
    downloadEntry,
    batchDownload,
    saveHostFile,
    revealTransferTarget,
    openTransferTarget,
  };
}
