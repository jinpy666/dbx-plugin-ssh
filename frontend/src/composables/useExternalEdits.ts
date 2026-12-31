import { computed, ref, watch, type Ref } from "vue";
import { detectRemoteConflict, enqueueWatchModified, hasRemoteBaseline, popWatchModified, registerWatch, updateWatchBaseline, watchName, type ModifiedPrompt, type RemoteStamp, type WatchRegistry } from "../lib/watchEdits";
import { formatBytes } from "../lib/format";
import { loadEditorConfig, resolveEditorForFile, sanitizeEditorConfig, saveEditorConfig, type EditorConfig, type KnownEditor, type ResolvedEditor } from "../lib/editorRules";
import type { SftpEntryKind } from "../lib/sftpEntries";
import type { TransferTask } from "../lib/transferQueue";

/** 外部编辑条目（App.vue 局部接口 SftpEntry 按消费字段收敛）。 */
interface ExternalEditEntry {
  uri: string;
  name: string;
  kind: SftpEntryKind;
}

/** 外部编辑专用下载的 start 回显（App.vue 局部接口 DownloadInfo 按消费字段收敛）。 */
interface ExternalEditDownloadInfo {
  taskId: string;
  fileName: string;
  size: number;
  compression?: string;
}

/** 外部编辑器回传（P2-5，桌面端；M15 起逐文件化）：watch/file-modified 确认
 * 状态机 + watch/upload 串行链 +「在外部编辑器中打开」的下载/打开入口。
 * 下载走 saveToLocal 直落 remote-edit 目录，复用传输队列的暂停/chunk-waiter
 * 原语（经 options 注入；waitForDownloadChunk/probeLocalCapabilities 所在
 * composable 装配在本域之后，以惰性 getter 解 TDZ）。 */
export function useExternalEdits(options: {
  t: (key: string, values?: Record<string, string | number>) => string;
  showNotice: (message: string) => void;
  showError: (cause: unknown, target?: "terminal" | "sftp") => void;
  loadDirectory: (path?: string) => Promise<void>;
  session: Ref<{ sessionId: string } | undefined>;
  sudoMode: Ref<boolean>;
  openTransferPanel: () => void;
  transferTasks: Record<string, TransferTask>;
  pathFromUri: (uri: string) => string;
  waitWhilePaused: (taskId: string) => Promise<void> | undefined;
  waitForDownloadChunk: (taskId: string, offset: number) => Promise<unknown>;
  waitForDownloadReady: (taskId: string, compression: string | undefined) => Promise<void>;
  cancelledTransferTasks: Set<string>;
  downloadChunkWaiters: Map<string, { timer: number }[]>;
  probeLocalCapabilities: () => Promise<{ canSaveLocal: boolean; downloadsDir: string } | null | undefined>;
  loadDownloadDir: () => string;
  copyTextToClipboard: (value: string, noticeKey: string, values?: Record<string, string | number>) => void;
  closeFileMenu: () => void;
}) {
  const {
    t,
    showNotice,
    showError,
    loadDirectory,
    session,
    sudoMode,
    openTransferPanel,
    transferTasks,
    pathFromUri,
  waitWhilePaused,
  waitForDownloadChunk,
  waitForDownloadReady,
    cancelledTransferTasks,
    downloadChunkWaiters,
    probeLocalCapabilities,
    loadDownloadDir,
    copyTextToClipboard,
    closeFileMenu,
  } = options;

// —— 外部编辑器回传（P2-5，桌面端；M15 起多文件并行）：文件先经 sftp/download
// 落到 <下载目录>/remote-edit/<ts>/，watch/start 注册监听（同一会话可同时挂
// 多个远端文件，注册表按 watchId 记、同远端路径按粒度顶替）；编辑器保存经
// watch/file-modified 事件回来逐文件排队弹确认，上传走 watch/upload（sidecar
// 从本机路径读字节、原子写回远端，写门禁与其他 SFTP 写一致）。
const externalEditBusy = ref(false);
const activeExternalWatches = ref<WatchRegistry>({});
const watchModifiedQueue = ref<ModifiedPrompt[]>([]);
/** 当前待确认 = 队列头：决议（上传/总是/取消）才出队，后到文件不顶替。 */
const watchModifiedPrompt = computed<ModifiedPrompt | null>(() => watchModifiedQueue.value[0] ?? null);


/** 远端冲突确认（上传前 stat 发现打开后远端已变/消失时弹窗）。 */
interface WatchConflictPrompt {
  watchId: string;
  name: string;
  kind: "changed" | "missing";
  baseText: string;
  currentText?: string;
}
const watchConflictPrompt = ref<WatchConflictPrompt | null>(null);
let conflictResolver: ((overwrite: boolean) => void) | null = null;

function resolveWatchConflict(overwrite: boolean) {
  const resolve = conflictResolver;
  conflictResolver = null;
  watchConflictPrompt.value = null;
  resolve?.(overwrite);
}

/** 远端快照人性化文本（大小 · 时间）用于冲突对话框。 */
function formatRemoteStamp(stamp: { size?: number; modifiedAt?: number } | undefined): string {
  const size = typeof stamp?.size === "number" ? formatBytes(stamp.size) : "–";
  const time = typeof stamp?.modifiedAt === "number" ? new Date(stamp.modifiedAt * 1000).toLocaleString() : "–";
  return `${size} · ${time}`;
}

type RemoteStampProbe =
  | { kind: "ok"; stamp: RemoteStamp }
  | { kind: "missing" }
  | { kind: "unknown" };

/** 读一次远端元数据（先 exists 区分「确实不存在」与 RPC/网络错误，再 stat）。
 *  返回 unknown 时调用方不得把它当成「文件已消失」误报。 */
async function fetchRemoteStamp(sessionId: string, remotePath: string): Promise<RemoteStampProbe> {
  try {
    const exists = await window.dbxPlugin.invoke<{ exists?: boolean }>(
      sudoMode.value ? "sudo/exists" : "sftp/exists",
      { sessionId, path: remotePath },
    );
    if (exists?.exists === false) return { kind: "missing" };
    const stat = await window.dbxPlugin.invoke<{ size?: number; modifiedAt?: number }>(
      sudoMode.value ? "sudo/stat" : "sftp/stat",
      { sessionId, path: remotePath },
    );
    return { kind: "ok", stamp: { size: stat.size, modifiedAt: stat.modifiedAt } };
  } catch {
    return { kind: "unknown" };
  }
}

/** 上传前远端冲突检查：无基线/未变更/无法判定返回 null；否则返回待确认的冲突描述。 */
async function checkWatchConflict(watchId: string): Promise<WatchConflictPrompt | null> {
  const entry = activeExternalWatches.value[watchId];
  if (!entry || !hasRemoteBaseline(entry)) return null;
  const sessionId = entry.sessionId ?? session.value?.sessionId;
  if (!sessionId) return null;
  const probe = await fetchRemoteStamp(sessionId, entry.remotePath);
  // 网络抖动/RPC 失败无法判定远端状态：不误报「已消失」，跳过本次冲突拦截。
  if (probe.kind === "unknown") return null;
  const current = probe.kind === "missing" ? null : probe.stamp;
  const verdict = detectRemoteConflict(entry, current);
  if (verdict.kind === "none") return null;
  const baseText = formatRemoteStamp({ size: entry.remoteSize, modifiedAt: entry.remoteMtime });
  if (verdict.kind === "missing") return { watchId, name: entry.name, kind: "missing", baseText };
  return { watchId, name: entry.name, kind: "changed", baseText, currentText: formatRemoteStamp(verdict.current) };
}

function askWatchConflict(prompt: WatchConflictPrompt): Promise<boolean> {
  // 上传链本就串行，只应有一个未决冲突；若还有旧的按取消收掉避免悬挂。
  if (conflictResolver) resolveWatchConflict(false);
  watchConflictPrompt.value = prompt;
  return new Promise<boolean>((resolve) => {
    conflictResolver = resolve;
  });
}
// 「总是上传」记住的 watchId：同一监听上的后续保存直接推回，不再逐次确认。
const alwaysUploadWatches = new Set<string>();
// watch/upload 串行链：sidecar 的 .dbx-part 暂存本就按调用隔离，前端再把
// 回传排成一队，避免并发回传的 notice/目录刷新互相覆盖（上传不丢，逐个执行）。
let watchUploadChain: Promise<void> = Promise.resolve();

// —— 编辑器映射（扩展名 → 编辑器）与回传策略 ——
// 配置单键存 pluginStore（editorRules.ts 净化），本域是唯一读写口：App 的
// 右键子菜单与设置面板都经这里的 ref 消费。known 目录来自 sidecar
// `local/editors/list`（进程内缓存，配置面板可显式重探）。
const editorConfig = ref<EditorConfig>(loadEditorConfig());
const externalEditors = ref<KnownEditor[]>([]);
let externalEditorsLoaded = false;

/** 覆盖写回编辑器配置（设置面板/「记住为默认」共用入口），净化后落存储。 */
function updateEditorConfig(next: EditorConfig) {
  editorConfig.value = sanitizeEditorConfig(next);
  saveEditorConfig(editorConfig.value);
}

/** 拉取知名编辑器目录（local/editors/list，探测走文件系统/PATH 不 spawn）。 */
async function ensureExternalEditors(): Promise<KnownEditor[]> {
  if (externalEditorsLoaded) return externalEditors.value;
  try {
    const payload = await window.dbxPlugin.invoke<{ editors: KnownEditor[] }>("local/editors/list");
    externalEditors.value = payload.editors ?? [];
    externalEditorsLoaded = true;
  } catch (cause) {
    showError(cause, "sftp");
  }
  return externalEditors.value;
}

// —— 外部编辑器回传（P2-5；M15 起逐文件化）——
// watch/file-modified 的确认策略（三档收敛为一条判定）：「总是上传」的
// watchId 记忆命中、或全局回传策略为 auto（FinalShell 式保存即回传，默认）
// 时直接进上传串行链；否则事件入队、逐个弹确认框（后到文件的 modified 事件
// 排队等待，不顶替未决确认、不丢事件），用户对队头决议（上传一次 / 总是上传
// / 取消）后才轮到下一个文件。watch/upload 由 sidecar 从 remote-edit 下载路径
// 读字节、经 sftp/write 同款原子提交写回远端（写门禁 ensure_writable 在后端
// 强制）。完成后刷新当前目录，让大小/修改时间立即反映编辑后的内容。
function handleWatchModified(watchId: string) {
  // 不认识的 watchId（监听已被顶替/会话已关）静默丢弃，不弹窗也不上传。
  if (!activeExternalWatches.value[watchId]) return;
  if (alwaysUploadWatches.has(watchId) || editorConfig.value.uploadPolicy === "auto") {
    void uploadWatchedFile(watchId);
    return;
  }
  watchModifiedQueue.value = enqueueWatchModified(watchModifiedQueue.value, activeExternalWatches.value, watchId);
}

/** 队头决议完成（上传/取消）：弹出队头，露出下一条待确认。过期决议
 * （watchId 已不是队头）由 popWatchModified 拒绝，不动后面的文件。 */
function resolveWatchHead(watchId: string) {
  const next = popWatchModified(watchModifiedQueue.value, watchId);
  if (next) watchModifiedQueue.value = next;
}

/** watch/upload 串行链入口：排入队尾逐个执行，返回前不入队。 */
function uploadWatchedFile(watchId: string) {
  watchUploadChain = watchUploadChain.then(() => invokeWatchUpload(watchId));
}

async function invokeWatchUpload(watchId: string) {
  externalEditBusy.value = true;
  try {
    const conflict = await checkWatchConflict(watchId);
    if (conflict) {
      const overwrite = await askWatchConflict(conflict);
      if (!overwrite) {
        showNotice(t("sftpEdit.conflictCancelled", { name: watchName(activeExternalWatches.value, watchId) }));
        return;
      }
    }
    await window.dbxPlugin.invoke<{ remotePath: string; size: number }>("watch/upload", { watchId });
    showNotice(t("sftpEdit.uploaded", { name: watchName(activeExternalWatches.value, watchId) }));
    // 上传成功后刷新基线：远端现在就等于本地副本；stat 读不到时清空基线
    // （宁可后续不弹冲突提示，也不要拿旧基线反复误报）。
    const entry = activeExternalWatches.value[watchId];
    const sessionId = entry?.sessionId ?? session.value?.sessionId;
    if (entry && sessionId) {
      const fresh = await fetchRemoteStamp(sessionId, entry.remotePath);
      activeExternalWatches.value = updateWatchBaseline(
        activeExternalWatches.value,
        watchId,
        fresh.kind === "ok" ? fresh.stamp : undefined,
      );
    }
    // 刷新当前目录，让大小/修改时间立即反映编辑后的内容。
    await loadDirectory();
  } catch (cause) {
    showError(cause, "sftp");
  } finally {
    externalEditBusy.value = false;
  }
}

/** 取消当前队头的确认（该文件本次保存不回传）。 */
function dismissWatchModified() {
  const prompt = watchModifiedPrompt.value;
  if (prompt) resolveWatchHead(prompt.watchId);
}

/** 「上传一次」：决议当前队头后排入上传链。 */
function uploadWatchedFileOnce() {
  const prompt = watchModifiedPrompt.value;
  if (!prompt) return;
  resolveWatchHead(prompt.watchId);
  void uploadWatchedFile(prompt.watchId);
}

/** 「总是上传」：记住当前队头的 watchId 后决议并入上传链。 */
function uploadWatchedFileAlways() {
  const prompt = watchModifiedPrompt.value;
  if (!prompt) return;
  alwaysUploadWatches.add(prompt.watchId);
  resolveWatchHead(prompt.watchId);
  void uploadWatchedFile(prompt.watchId);
}

/** 本地路径拼接（下载目录 + remote-edit 子目录），兼容结尾分隔符。 */
function joinLocalPath(dir: string, suffix: string): string {
  return `${dir.replace(/[\\/]+$/, "")}/${suffix.replace(/^\/+/, "")}`;
}

/** 精简单文件下载（外部编辑专用）：saveToLocal 直落 `downloadDir`，冲突直接
 * 覆盖（目录带时间戳不会撞名），完成后返回 sidecar 落盘的绝对路径。 */
async function downloadForExternalEdit(entry: ExternalEditEntry, downloadDir: string): Promise<string | undefined> {
  if (!session.value || entry.kind !== "file") return undefined;
  openTransferPanel();
  const info = await window.dbxPlugin.invoke<ExternalEditDownloadInfo>("sftp/download/start", {
    sessionId: session.value.sessionId,
    remotePath: pathFromUri(entry.uri),
    saveToLocal: true,
    downloadDir,
    conflict: "overwrite",
  });
  transferTasks[info.taskId] = { taskId: info.taskId, sessionId: session.value.sessionId, direction: "download", fileName: info.fileName, size: info.size, transferred: 0, status: "queued", joinedAt: Date.now(), compression: info.compression === "gzip" ? "gzip" : undefined };
  try {
    // 压缩任务等 prep 就绪（M33，与主下载路径同语义）：start 返回 compression=gzip
    // 时 sidecar 在后台做「远端 gzip → 拉取 → 解压」，staging 未就绪时
    // download/next 直接报 "still preparing"——超阈值大文件（如 157MB SQL）prep
    // 要数十秒，首泵必撞，必须先等 ready（含 fallback/cancel/超时出口）。
    // 等待器自身抛错（prep 超时/用户取消）也要走 catch 清理任务。
    await waitForDownloadReady(info.taskId, info.compression);
    // 两段流水线（与 useSftpDownload 同款）：拿到第 N 块响应后先发 N+1 块
    // 请求，再等本块帧——每块一次 IPC 往返是低 RTT 链路上的固定成本。
    let offset = 0;
    const issueChunk = (chunkOffset: number) => {
      const chunk = waitForDownloadChunk(info.taskId, chunkOffset);
      const result = window.dbxPlugin.invoke<{ length: number; eof: boolean }>("sftp/download/next", { taskId: info.taskId, offset: chunkOffset });
      // 取消经 chunk waiter 中断；吞掉在途请求的 rejection 以免变成 unhandled。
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
      await current.chunk;
      offset = nextOffset;
      const task = transferTasks[info.taskId];
      if (task) {
        task.status = "running";
        task.transferred = offset;
      }
      if (result.eof) break;
    }
    const finish = await window.dbxPlugin.invoke<{ localPath?: string }>("sftp/download/finish", { taskId: info.taskId });
    cancelledTransferTasks.delete(info.taskId);
    const task = transferTasks[info.taskId];
    if (task) {
      task.status = "completed";
      task.transferred = info.size;
      if (finish?.localPath) task.localPath = finish.localPath;
    }
    return finish?.localPath;
  } catch (cause) {
    for (const waiter of downloadChunkWaiters.get(info.taskId) ?? []) window.clearTimeout(waiter.timer);
    downloadChunkWaiters.delete(info.taskId);
    await window.dbxPlugin.invoke("sftp/transfer/cancel", { taskId: info.taskId }).catch(() => undefined);
    throw cause;
  }
}

/** 打开目标 → sidecar 调用：known 走 editorId、custom 走 custom 命令串，
 * system 保持旧 `local/open`（OS 默认程序）。三条路共用下载历史 allowlist。 */
async function invokeOpenFor(localPath: string, resolved: ResolvedEditor): Promise<void> {
  if (resolved.kind === "system") {
    await window.dbxPlugin.invoke("local/open", { path: localPath });
    return;
  }
  if (resolved.kind === "known") {
    await window.dbxPlugin.invoke("local/open-with", { path: localPath, editorId: resolved.editor.id });
    return;
  }
  await window.dbxPlugin.invoke("local/open-with", {
    path: localPath,
    custom: { name: resolved.editor.name, command: resolved.editor.command },
  });
}

/** 「在外部编辑器中打开」（P2-5；M15 起逐文件化；M-编辑器映射增强）：下载 →
 * watch/start → 按扩展名映射解析的编辑器打开（override 供「打开方式」子菜单
 * 临时指定）→ 通知。仅桌面端可用（web/docker 的 sidecar 不在本机，无法监听
 * 也无法回传）。映射解析：关联表 → 默认编辑器 → 系统默认程序（editorRules）。
 * 可并发打开多个文件：每次打开独立下载、独立注册 watch，互不顶替（同远端
 * 路径的重复打开由注册表与 sidecar 的 per-path dedup 收敛为最新）。 */
async function openInExternalEditor(entry: ExternalEditEntry, override?: ResolvedEditor) {
  closeFileMenu();
  if (!session.value) return;
  const local = await probeLocalCapabilities();
  if (!local?.canSaveLocal) {
    showNotice(t("sftpEdit.desktopOnly"));
    return;
  }
  try {
    const editors = await ensureExternalEditors();
    const resolved = override ?? resolveEditorForFile(entry.name, editorConfig.value, editors);
    showNotice(t("sftpEdit.opening", { name: entry.name }));
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const dir = joinLocalPath(loadDownloadDir() || local.downloadsDir, `remote-edit/${stamp}`);
    const localPath = await downloadForExternalEdit(entry, dir);
    if (!localPath || !session.value) return;
    const sessionId = session.value.sessionId;
    const remotePath = pathFromUri(entry.uri);
    // 下载完成后的远端元数据作为冲突检查基线（探测失败则缺省，上传时跳过检查）。
    const baselineProbe = await fetchRemoteStamp(sessionId, remotePath);
    const baseline = baselineProbe.kind === "ok" ? baselineProbe.stamp : undefined;
    const watch = await window.dbxPlugin.invoke<{ watchId: string }>("watch/start", {
      sessionId,
      remotePath,
      localPath,
    });
    alwaysUploadWatches.delete(watch.watchId);
    activeExternalWatches.value = registerWatch(activeExternalWatches.value, {
      watchId: watch.watchId,
      name: entry.name,
      remotePath,
      sessionId,
      remoteSize: baseline?.size,
      remoteMtime: baseline?.modifiedAt,
    });
    // 宿主校验该路径确为本插件完成的下载（防任意路径打开/执行原语）。
    try {
      await invokeOpenFor(localPath, resolved);
    } catch {
      await window.dbxPlugin.invoke("local/reveal", { path: localPath });
    }
    copyTextToClipboard(localPath, "sftpEdit.pathCopied");
    // 回传策略决定提示语：auto 说明保存即自动回传；ask 提示等确认后回传。
    showNotice(
      t(
        editorConfig.value.uploadPolicy === "auto" ? "sftpEdit.watchingAuto" : "sftpEdit.watching",
        { name: entry.name },
      ),
    );
  } catch (cause) {
    showError(cause, "sftp");
  }
}

  return {
    externalEditBusy,
    activeExternalWatches,
    watchModifiedQueue,
    watchModifiedPrompt,
    watchConflictPrompt,
    resolveWatchConflictOverwrite: () => resolveWatchConflict(true),
    resolveWatchConflictCancel: () => resolveWatchConflict(false),
    alwaysUploadWatches,
    handleWatchModified,
    dismissWatchModified,
    uploadWatchedFileOnce,
    uploadWatchedFileAlways,
    joinLocalPath,
    openInExternalEditor,
    editorConfig,
    updateEditorConfig,
    externalEditors,
    ensureExternalEditors,
  };
}
