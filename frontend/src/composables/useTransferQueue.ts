import { mergeTerminalDetail, type TransferTask } from "../lib/transferQueue";
import { resolveUploadTargetName, type UploadSourceOptions } from "../lib/uploadSourceName";
import { createUploadPieceReader } from "../lib/uploadPieceReader";
import { computed, onBeforeUnmount, reactive, ref, watch, type Ref } from "vue";
import { normalizeTransferStatus } from "../lib/transferHistory";
import { isLiveTransferStatus, sortTransferTasks } from "../lib/transferOrder";
import { mergeTransferProgress, transferCancelReason } from "../lib/transferProgress";
import { clampTransferConcurrency, clampTransferDownloadLimit, clampTransferMaxActive, sanitizeTransferDuplicatePolicy, type TransferDuplicatePolicy } from "../lib/transferQueue";
import { transferPausable } from "../lib/transferResume";
import { sampleTransferSpeed, type TransferSpeedSample } from "../lib/transferSpeed";
import { createTransferCompletionWatch } from "../lib/transferCompletionWatch";
import { createUploadAckWait } from "../lib/transferAckWait";
import { Download } from "@lucide/vue";

/** 下载分块等待器（一个任务可同时挂 ≤2 个：流水线预发的下一块 + 本块）。 */
export interface DownloadChunkWaiter {
  offset: number;
  resolve: (bytes: Uint8Array) => void;
  reject: (error: Error) => void;
  timer: number;
}

/** 传输队列核心（上传/下载统一账本）：任务记录（终态清收 ring）、进度事件
 * 归并与速度采样、暂停/取消语义、断点恢复对账、面板数据源与展示助手、
 * 传输偏好（并发/重复策略/限速，权威态在内存 + sidecar preferences 同步）。
 * uploadSource 是唯一上传入口（useTransferHistory 断点续传/粘贴/拖拽/快速
 * 命令条共用）；选择器/确认弹窗/下载落盘入口仍在 App.vue。 */
export function useTransferQueue(options: {
  t: (key: string, values?: Record<string, string | number>) => string;
  session: Ref<{ sessionId?: string } | undefined>;
  currentPath: Ref<string>;
  panelSurface: Ref<boolean>;
  resolveUploadDuplicateName: (name: string, targetDir: string, askOptions?: { forceAskDuplicates?: boolean; batchToken?: number }) => Promise<{ proceed: boolean; name: string; prechecked?: boolean }>;
  joinRemote: (parent: string, name: string) => string;
  writeU64: (bytes: Uint8Array, offset: number, value: number) => void;
  syncPrefs: () => void;
  showError: (cause: unknown, target?: "terminal" | "sftp") => void;
  refreshTransferHistory: () => Promise<void>;
  refreshResumableUploads: () => Promise<void>;
  /** UploadSudo：sudo 模式 + 可写连接时上传换 sudo 车道——start/finish 换
   * sudo/upload/*（sidecar 把推送落到登录用户 home 暂存件，提交走 sudo mv），
   * 分块二进制帧、进度事件与取消全复用普通管线。断点续传按恢复当刻的开关
   * 状态选道（spool 是本地文件，车道只影响 finish 的远端提交方式）。 */
  sudoUpload: () => boolean;
}) {
  const { t, showError, session, currentPath, panelSurface, resolveUploadDuplicateName, joinRemote, writeU64, syncPrefs, refreshTransferHistory, refreshResumableUploads, sudoUpload } = options;

// preferences 权威存储，localStorage 仅作同步缓存（语义同下载偏好）。
const TRANSFER_CONCURRENCY_KEY = "ssh-transfer-concurrency";
const TRANSFER_MAX_ACTIVE_KEY = "ssh-transfer-max-active";
// 下载限速（issue #66，KiB/s，0=不限速缺省）：同一偏好链路持久化。
const TRANSFER_DOWNLOAD_LIMIT_KEY = "ssh-transfer-download-limit-kib";

const TRANSFER_DUPLICATE_KEY = "ssh-transfer-duplicate-policy";

const transferConcurrencyState = ref(3);

const transferMaxActiveState = ref(3);
// 下载限速权威态（KiB/s，0=不限速）；sidecar preferences 同步。
const transferDownloadLimitState = ref(0);

const transferDuplicateState = ref<TransferDuplicatePolicy>("rename");

const transferTasks = reactive<Record<string, TransferTask>>({});
// issue #272：上传占位卡的本地 key 序号（占位卡在 start RPC 落地前顶住面板）。
let pendingUploadCardSeq = 0;
// 断点续传（F1）：暂停中的任务（两分片之间生效）；等待恢复的回调登记表。
const pausedTaskIds = reactive(new Set<string>());
const pauseWaiters = new Map<string, Array<() => void>>();
// 后端扫描出的可续传上传任务（spool 前缀仍在磁盘上）。
const transferPanelOpen = ref(false);

const transferSpeeds = reactive<Record<string, number>>({});

// 下载历史项右键：只为已有本机落盘路径提供定位/打开操作；taskId 用于按卡受控打开。
const transferHistoryMenu = ref<{ taskId: string }>();

// 终态收尾等待器与分片 ACK 兜底轮询的机制下沉 lib/transferCompletionWatch 与
// lib/transferAckWait（纯搬移）；此处只接任务账本（错误文案/ackLagging 标记）
// 与 sftp/transfer/status RPC 面。ACK 等待器 Map 原样暴露：ACK/error 桥事件
// （usePluginEvents）与取消路径直接结算条目（clearTimeout + delete + settle）。
const uploadAckWait = createUploadAckWait({
  markAckLagging: (taskId) => {
    if (transferTasks[taskId]) transferTasks[taskId].ackLagging = true;
  },
  clearAckLagging: (taskId) => {
    if (transferTasks[taskId]?.ackLagging) delete transferTasks[taskId].ackLagging;
  },
  taskError: (taskId) => transferTasks[taskId]?.error,
  statusLabel: (status) => t(`transferStatus.${status}`),
  fetchStatus: (taskId) => window.dbxPlugin.invoke<{ transferred: number; status: string }>("sftp/transfer/status", { taskId }),
});
const uploadAckWaiters = uploadAckWait.waiters;
// 上传在途窗口（片数，每片 info.chunkSize≈1 MiB，即约 3 MiB 在途）。
const UPLOAD_WINDOW_CHUNKS = 3;
const completionWatch = createTransferCompletionWatch({
  taskError: (taskId) => transferTasks[taskId]?.error,
  statusLabel: (status) => t(`transferStatus.${status}`),
  pollStatus: (taskId) => pollTransferStatus(taskId),
});
// 分片等待器按任务存**数组**：自定义流水线会同时预发下一块，同一任务可能有
// 两个在途等待器，按帧头 offset 精确配对（自定义构建保留的差异）。
const downloadChunkWaiters = new Map<string, DownloadChunkWaiter[]>();
const transferSamples = new Map<string, TransferSpeedSample>();
// Download task ids the user cancelled from the transfer panel; lets the download
// loop distinguish a user cancel (notice) from a real failure (error banner).
const cancelledTransferTasks = new Set<string>();

// 活跃区只显示进行中的任务（queued/running），按 transferOrder 的稳定规则
// 排序：先开始/先加入的排最上，同键用 taskId 兜底（issue #18）。此前这里
// 按对象插入序渲染全部任务：插入序来自后端 HashMap 迭代序 + 事件到达序，
// 终态行还永久堆积，同一张卡就会在面板里"一会儿在上、一会儿在中间、一会儿
// 在下"。终态行由历史区承接（落盘 + 内存合并视图），转终态的同一拍刷新。
const transferList = computed(() =>
  sortTransferTasks(Object.values(transferTasks).filter((task) => isLiveTransferStatus(task.status))),
);
const activeTransfers = computed(() => transferList.value.filter((task) => task.status === "queued" || task.status === "running").length);

function updateTransfer(params: Record<string, unknown>) {
  // 跨主机互传（sftp/relay/*）复用了同一个进度事件通道；它有自己的传输
  // 中心，不能在这里被当成 upload 占位卡，否则会弹出幽灵上传浮窗。
  if (params.kind === "relay" || params.direction === "relay") return;
  const taskId = String(params.taskId || "");
  if (!taskId) return;
  const existing = transferTasks[taskId];
  const status = normalizeTransferStatus(params.status, existing?.status);
  const progress = mergeTransferProgress(existing, params);
  // 速度只采样真实网络推送（uploading/fetching/transferring 阶段）：
  // staging 字节走本机内存/磁盘，压缩/解压是本机 CPU 段，计入都会显示
  // 假速度（issue #60；M33 扩展本地阶段集合）。阶段切换时重置采样窗口。
  const phaseChanged = progress.phase !== existing?.phase;
  if (progress.phase === undefined || progress.phase === "uploading" || progress.phase === "fetching" || progress.phase === "transferring") {
    const sample = sampleTransferSpeed(phaseChanged ? undefined : transferSamples.get(taskId), progress.transferred, performance.now());
    transferSamples.set(taskId, sample);
    transferSpeeds[taskId] = sample.speed;
  } else {
    transferSamples.delete(taskId);
    transferSpeeds[taskId] = 0;
  }
  // 目录下载事件附带的树内字段（fileCount/currentFile）有则透传；
  // 文件下载事件不带这些键，保持原有行为。（issue #46）
  const fileCount = params.fileCount !== undefined ? Number(params.fileCount) : existing?.fileCount;
  const currentFile = typeof params.currentFile === "string" ? params.currentFile : existing?.currentFile;
  // 压缩通道标记（M33）：prep 回退事件（compression=none）清掉徽标。
  const compression = params.compression === "gzip" ? "gzip" as const : params.compression === "lzpack" ? "lzpack" as const : params.compression === "none" ? undefined : existing?.compression;
  transferTasks[taskId] = {
    taskId,
    sessionId: String(params.sessionId || existing?.sessionId || ""),
    direction: params.direction === "download" ? "download" : existing?.direction || "upload",
    fileName: existing?.displayName ?? String(params.fileName || existing?.fileName || ""),
    displayName: existing?.displayName,
    displayFolder: existing?.displayFolder,
    size: progress.size,
    transferred: progress.transferred,
    staged: progress.staged,
    phase: progress.phase,
    compression,
    status,
    error: typeof params.error === "string" ? params.error : existing?.error,
    joinedAt: existing?.joinedAt ?? Date.now(),
    fileCount: Number.isFinite(fileCount) && fileCount! > 0 ? fileCount : undefined,
    currentFile: currentFile || undefined,
    // 事件从不携带批次键（issue #165）：透传首见记录上的 batchId。
    batchId: existing?.batchId,
    // 上传落点路径（issue #370）同为前端一次性写入，事件透传首见值。
    remotePath: existing?.remotePath,
    // 事件从不携带确认滞后键（issue #237）：透传 ACK 兜底轮询的实时标记。
    ackLagging: existing?.ackLagging,
  };
  transferTasks[taskId] = mergeTerminalDetail(transferTasks[taskId], params);
  completionWatch.settle(taskId, status);
  if (!isLiveTransferStatus(status)) scheduleTerminalTaskSweep(taskId);
  if (!existing && isLiveTransferStatus(transferTasks[taskId].status)) {
    // 面板已开时不得重开：openTransferPanel 的"先收口再开"会卸载弹层、
    // 复位滚动位置，用户正往下看历史时会被弹回顶部（issue #18）。互斥族
    // 保证面板开着时没有其他弹层，直接置 open 即可。Dock panel surface
    // 同样不弹：面板是单一聚焦终端，传输记录入口整体禁用。
    if (!transferPanelOpen.value && !panelSurface.value) transferPanelOpen.value = true;
  }
}

// —— 终态任务清收 ——
// transferTasks/transferSpeeds 此前只在视图层过滤，记录本身永不清收：长会话
// 成千上万次小传输会持续累积响应式对象并放大每次进度写入的依赖追踪成本。
// 终态后保留一小段时间供用户看到结果，随后删除任务与速度/采样记录；记录
// 总量超 ring 上限时最老终态先删。活跃任务永不清理；记录删除后同一 taskId
// 再来事件会照常重建（updateTransfer 的 !existing 分支）。
const TERMINAL_TASK_RETENTION_MS = 30_000;
const TERMINAL_TASK_RING_LIMIT = 200;
const terminalTaskSweepTimers = new Map<string, number>();

function dropTransferRecord(taskId: string) {
  const timer = terminalTaskSweepTimers.get(taskId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    terminalTaskSweepTimers.delete(taskId);
  }
  delete transferTasks[taskId];
  delete transferSpeeds[taskId];
  transferSamples.delete(taskId);
}

function scheduleTerminalTaskSweep(taskId: string) {
  if (terminalTaskSweepTimers.has(taskId)) return;
  terminalTaskSweepTimers.set(
    taskId,
    window.setTimeout(() => {
      terminalTaskSweepTimers.delete(taskId);
      dropTransferRecord(taskId);
    }, TERMINAL_TASK_RETENTION_MS),
  );
  enforceTransferRecordRing();
}

function enforceTransferRecordRing() {
  let overflow = Object.keys(transferTasks).length - TERMINAL_TASK_RING_LIMIT;
  if (overflow <= 0) return;
  const sweepable = Object.values(transferTasks)
    .filter((task) => !isLiveTransferStatus(task.status) && terminalTaskSweepTimers.has(task.taskId))
    .sort((a, b) => (a.joinedAt ?? 0) - (b.joinedAt ?? 0));
  for (const task of sweepable) {
    if (overflow <= 0) break;
    dropTransferRecord(task.taskId);
    overflow -= 1;
  }
}

onBeforeUnmount(() => {
  for (const timer of terminalTaskSweepTimers.values()) window.clearTimeout(timer);
  terminalTaskSweepTimers.clear();
});

/** 后端状态快照统一入账（评审 H-1）：面板对账与 watchdog 轮询共用——
 * 终态才生效，且必须穿过 settleTransferCompletion。此前 reconcile 直接改
 * task.status 绕过结算，事件丢失后等待器永不兑现、批次挂死。 */
function applyTransferStatusSnapshot(taskId: string, status: { transferred?: number; status: string; phase?: string }): boolean {
  const task = transferTasks[taskId];
  if (!task) return true;
  const normalized = normalizeTransferStatus(status.status, task.status);
  if (normalized !== "queued" && normalized !== "running") {
    task.status = normalized;
    if (status.transferred != null) {
      // staging 阶段的 transferred 字段是 spool 字节数，不能覆盖真实推送计数。
      if (status.phase === "staging") task.staged = status.transferred;
      else task.transferred = status.transferred;
    }
    completionWatch.settle(taskId, normalized);
    if (!isLiveTransferStatus(normalized)) scheduleTerminalTaskSweep(taskId);
    return true;
  }
  return false;
}

/** 终态兜底轮询：终态已入账返回 true（等待器已结算）；否则继续等下一轮。
 * 查询失败（sidecar 重启中/任务已被清收）不算终态。 */
async function pollTransferStatus(taskId: string): Promise<boolean> {
  try {
    const status = await window.dbxPlugin.invoke<{ transferred?: number; status: string; phase?: string }>("sftp/transfer/status", { taskId });
    return applyTransferStatusSnapshot(taskId, status);
  } catch {
    return false;
  }
}

async function restoreTransfers() {
  if (!session.value) return;
  const result = await window.dbxPlugin.invoke<{ tasks: TransferTask[] }>("sftp/transfer/list", { sessionId: session.value.sessionId }).catch(() => ({ tasks: [] }));
  for (const task of result.tasks) {
    // 后端 list 的 staging 行把 spool 字节放在 transferred 里；恢复到本地
    // 状态时归位到 staged，避免重挂后进度条展示阶段计数（issue #60）。
    if (task.phase === "staging") {
      task.staged = task.transferred;
      task.transferred = 0;
    }
    const existing = transferTasks[task.taskId];
    // joinedAt 只在首次见到时落一次：后端返回序（HashMap 迭代序）不再影响
    // 活跃区排序（issue #18）。batchId 同理透传（issue #165）：它是纯前端
    // 键（后端 list 不带），不透传的话批中关开一次面板，restoreTransfers
    // 整行覆盖就会把批次卡打回 0/N · 0%。
    transferTasks[task.taskId] = { ...task, joinedAt: existing?.joinedAt ?? Date.now(), batchId: existing?.batchId ?? task.batchId };
  }
}

/**
 * 面板打开时对账活跃任务：逐个向后端查询 `sftp/transfer/status`，后端已不
 * 认识的任务（sidecar 重启、页面重载后错过终态事件的“僵尸行”）标记为失败，
 * 终态以服务端为准。查询失败视为任务已死——存活任务的状态查询总会成功。
 * 入账统一走 applyTransferStatusSnapshot（评审 H-1）：直接改状态会绕过
 * settleTransferCompletion，事件丢失时 uploadSource 的收尾等待永不兑现。
 */
async function reconcileActiveTransfers() {
  for (const task of Object.values(transferTasks)) {
    if (task.status !== "queued" && task.status !== "running") continue;
    try {
      const status = await window.dbxPlugin.invoke<{ transferred?: number; status: string; phase?: string }>("sftp/transfer/status", { taskId: task.taskId });
      applyTransferStatusSnapshot(task.taskId, status);
    } catch {
      task.status = "failed";
      task.error = t("transfersHistory.interrupted");
      completionWatch.settle(task.taskId, "failed");
    }
  }
}


/** Refresh every data source rendered by the transfer popover. */
async function refreshTransferPanel() {
  await Promise.all([
    refreshTransferHistory(),
    refreshResumableUploads(),
    restoreTransfers(),
  ]);
  await reconcileActiveTransfers();
}

// 打开传输面板或任一任务转为终态时拉取历史：终态卡从活跃区消失的同一拍
// 进入历史区，不等最后一个任务结束（issue #18：有传输任务时历史也要可查）。
// 打开面板的同时对账活跃任务，防止错过终态事件的行永远卡在 running。
watch(transferPanelOpen, (open) => {
  if (open) {
    void refreshTransferPanel();
  }
});
const liveTransferIds = computed(() =>
  transferList.value.map((task) => task.taskId).join("|"),
);
watch(liveTransferIds, (current, previous) => {
  if (!transferPanelOpen.value) return;
  const before = new Set((previous ?? "").split("|").filter(Boolean));
  const after = new Set(current.split("|").filter(Boolean));
  // 只有任务离开活跃集合（转终态）才刷新；新任务加入由面板打开路径负责。
  const departed = [...before].some((taskId) => !after.has(taskId));
  if (departed) void refreshTransferHistory();
});

function loadTransferConcurrency(): number {
  return transferConcurrencyState.value;
}

function persistTransferConcurrency(value: number) {
  transferConcurrencyState.value = clampTransferConcurrency(value);
  void syncPrefs();
}

function loadTransferDuplicatePolicy(): TransferDuplicatePolicy {
  return transferDuplicateState.value;
}

function persistTransferDuplicatePolicy(value: TransferDuplicatePolicy) {
  transferDuplicateState.value = sanitizeTransferDuplicatePolicy(value);
  void syncPrefs();
}

// M14-B 三键读写（设置弹窗经适配器调用）。
function loadTransferMaxActive(): number {
  return transferMaxActiveState.value;
}

function persistTransferMaxActive(value: number) {
  transferMaxActiveState.value = clampTransferMaxActive(value);
  void syncPrefs();
}

// 下载限速（issue #66）：设置弹窗经适配器读写，权威态在此。
function loadTransferDownloadLimit(): number {
  return transferDownloadLimitState.value;
}

function persistTransferDownloadLimit(value: number) {
  transferDownloadLimitState.value = clampTransferDownloadLimit(value);
  void syncPrefs();
}

/** 单文件上传入口。返回 boolean 供批次调用方区分成功与放弃：true=已交付
 * sidecar（后台推送中也算），false=重复目标弹窗里放弃跳过（无会话同理）——
 * 抛错仍是失败。成功提示的计数只该包含 true 的那份。 */
async function uploadSource(name: string, size: number, readChunk: (offset: number, length: number) => Promise<Uint8Array>, resume?: { taskId: string; remotePath: string }, targetDir?: string, options?: UploadSourceOptions): Promise<boolean> {
  // sessionId：批量上传（useBatchUpload）按目标会话逐个投递，不能锁定当前
  // 工作台会话——sidecar 的 sftp/upload/* 只认 sessionId，跨 tab 的存活会话
  // 同样可传（与 ssh/terminal/batchInput 同一寻址方式）。
  const targetSessionId = options?.sessionId ?? session.value?.sessionId;
  if (!targetSessionId) return false;
  // resume 携带原 taskId/remotePath：后端校验 spool meta 后从已传前缀续接。
  // targetDir 仅新上传生效（终端拖入的自定义目标目录）；缺省仍是 SFTP 当前目录。
  const dir = targetDir ?? currentPath.value;
  // 重复目标预检（P1-5）与批次内重名让位（W06）见 lib/uploadSourceName：
  // duplicatePreCheckedAbsent 省二次探测；reserved 让位含远端解析后同名；
  // forceAskDuplicates（拖拽入口）同名必问且预检失败失败关闭。
  // issue #272：占位卡。exists/rename-unique/upload-start 多次往返 + 大文件
  // 压缩决策落地前，面板先有一张「排队中」卡——否则 100M+ 文件拖入后是一段
  // 空白等待，让人误以为拖拽没成功。转正时沿用 joinedAt 保持活跃区排序稳定
  // （issue #18）；重复目标放弃与 start 抛错两条未转正路径在下方显式清除。
  const pendingKey = `pending-upload-${++pendingUploadCardSeq}`;
  const pendingJoinedAt = Date.now();
  transferTasks[pendingKey] = { taskId: pendingKey, direction: "upload", fileName: options?.displayName ?? name, displayName: options?.displayName, displayFolder: options?.displayFolder, size, transferred: 0, staged: 0, phase: "staging", status: "queued", joinedAt: pendingJoinedAt, batchId: options?.batchId };
  // UploadSudo：车道在任务启动当刻定死，start 与 finish 必须同道（sidecar
  // 按注册表里的 sudo 标记分派提交方式，finish 方法名只是前端契约一致性）。
  // 显式 sessionId（批量上传）不继承当前工作台的 sudo 状态：目标连接是不是
  // sudo 车道由它自己的上下文决定，批量部署走普通车道。
  const sudoLane = options?.sudoLane ?? (options?.sessionId ? false : sudoUpload());
  const startMethod = sudoLane ? "sudo/upload/start" : "sftp/upload/start";
  const finishMethod = sudoLane ? "sudo/upload/finish" : "sftp/upload/finish";
  let uploadName = name;
  let info: { taskId: string; chunkSize: number; resumeOffset?: number; compression?: string };
  try {
    const targetName = await resolveUploadTargetName(name, dir, resume, options, resolveUploadDuplicateName);
    if (!targetName.proceed) {
      delete transferTasks[pendingKey];
      return false;
    }
    uploadName = targetName.name;
    info = await window.dbxPlugin.invoke<{ taskId: string; chunkSize: number; resumeOffset?: number; compression?: string }>(startMethod, resume
      ? { sessionId: targetSessionId, remotePath: resume.remotePath, size, resumeTaskId: resume.taskId }
      : { sessionId: targetSessionId, remotePath: joinRemote(dir, uploadName), size, mode: options?.lzpack ? "lzpack" : undefined });
  } catch (cause) {
    // 预检/重命名抛错或 start 未落地（#272）：占位卡没有真任务可交接，移除后原样抛出。
    delete transferTasks[pendingKey];
    throw cause;
  }
  const startOffset = info.resumeOffset ?? 0;
  // 压缩通道标记（M33）：start 响应即带决策结果，任务卡建卡时就点徽标；
  // 后续 progress 事件（恒带 compression）接手维护，回退时以 none 清除。
  // ST10：显式 lzpack 由调用方 options 声明（响应 compression 恒 none，
  // 交付 <目标名>.dbxz 由后端保证）。
  delete transferTasks[pendingKey];
  // 只继承仍在途行：reconcile 标出的 failed 等终态旧行会让 completionWatch 立刻判死新任务。
  const prev = transferTasks[info.taskId], live = prev && isLiveTransferStatus(prev.status) ? prev : undefined;
  transferTasks[info.taskId] = { taskId: info.taskId, sessionId: targetSessionId, direction: "upload", fileName: options?.displayName ?? uploadName, displayName: options?.displayName, displayFolder: options?.displayFolder, size, transferred: live?.transferred ?? 0, staged: live?.staged ?? startOffset, phase: live?.phase ?? "staging", compression: info.compression === "gzip" ? "gzip" : options?.lzpack ? "lzpack" : live?.compression, status: live?.status ?? (startOffset > 0 ? "running" : "queued"), joinedAt: pendingJoinedAt, batchId: options?.batchId, remotePath: resume?.remotePath ?? joinRemote(dir, uploadName) };
  uploadAckWait.begin(info.taskId, startOffset);
  try {
    let offset = startOffset;
    // 读侧流水线（lib/uploadPieceReader）：按 1 MiB 的块读取、按分片交付，
    // 下一块的读取与本块的分片发送重叠——此前每片「读完才发」，暂存段被
    // 读往返 + 发送串行界死。
    const reader = createUploadPieceReader(readChunk, startOffset, info.chunkSize);
    // 在途窗口：最多 UPLOAD_WINDOW_CHUNKS 片已发出未确认。逐片停等（发一片、
    // 等 ack、再发下一片）让每片都付一整圈 webview→宿主→sidecar→事件回程的
    // 往返，链路再快也被「片长 / 往返」界死；sidecar 本就按到达顺序落 spool
    // 并对每片回累计 nextOffset，所以协议不变，只是前端不再逐片等。
    const inFlight: number[] = [];
    while (offset < size) {
      await waitWhilePaused(info.taskId);
      // 暂停中被取消：releasePause 唤醒后循环会继续 sendBinary 打到已取消的
      // taskId，后端报非取消错误码会把整批剩余任务一起中止（与 H-3 的用户
      // 取消不中止整批语义相悖）。恢复后先查取消集，以 transfer-cancelled
      // 出局，让 runTransfers 继续派发。
      if (cancelledTransferTasks.has(info.taskId)) {
        throw Object.assign(new Error(t("transferStatus.cancelled")), { code: "transfer-cancelled" });
      }
      // sidecar 拒收事件可能在窗口未满、没有等待器时到达——发下一片前先查。
      uploadAckWait.throwIfFailed(info.taskId);
      let chunk: Uint8Array | undefined;
      try {
        chunk = await reader.next();
      } catch (cause) {
        throw Object.assign(cause instanceof Error ? cause : new Error(String(cause)), { code: "upload-read-failed" });
      }
      if (!chunk?.byteLength) throw new Error(t("errors.localFileShortRead"));
      const payload = new Uint8Array(8 + chunk.byteLength);
      writeU64(payload, 0, offset);
      payload.set(chunk, 8);
      const nextOffset = offset + chunk.byteLength;
      // 窗口满：先等最老一片确认，再发新的（等待器只为这一片登记）。
      if (inFlight.length >= UPLOAD_WINDOW_CHUNKS) await uploadAckWait.waitForAck(info.taskId, inFlight.shift()!);
      await window.dbxPlugin.sendBinary(`sftp/upload/${info.taskId}`, payload);
      inFlight.push(nextOffset);
      offset = nextOffset;
    }
    // 收尾：等最后一片被确认（累计 ack，覆盖前面所有在途片）。
    if (inFlight.length) await uploadAckWait.waitForAck(info.taskId, inFlight[inFlight.length - 1]!);
    uploadAckWait.throwIfFailed(info.taskId);
    // finish RPC 只把远端推送交给 sidecar 后台任务就返回（多 GB 文件的推送
    // 可达数十分钟，长持 RPC 会被桥上任何一端的 deadline 判死并"自动取消"，
    // issue #60）；真正的完成/失败由终态 progress 事件回传，这里等它落地。
    try {
      await window.dbxPlugin.invoke(finishMethod, { taskId: info.taskId }, { timeoutMs: 60_000 });
    } catch (cause) {
      throw Object.assign(cause instanceof Error ? cause : new Error(String(cause)), { code: "upload-start-failed" });
    }
    await completionWatch.waitFor(info.taskId, transferTasks[info.taskId]?.status);
    return true;
  } catch (cause) {
    await window.dbxPlugin.invoke("sftp/transfer/cancel", { taskId: info.taskId, reason: transferCancelReason(cause) }).catch(() => undefined);
    throw cause;
  } finally {
    uploadAckWait.forget(info.taskId);
  }
}

// 分片循环在每个分片之间调用；暂停时挂起，恢复后继续。
function waitWhilePaused(taskId: string): Promise<void> | undefined {
  if (!pausedTaskIds.has(taskId)) return undefined;
  return new Promise((resolve) => {
    const waiters = pauseWaiters.get(taskId) ?? [];
    waiters.push(resolve);
    pauseWaiters.set(taskId, waiters);
  });
}

function releasePause(taskId: string) {
  if (pausedTaskIds.delete(taskId)) {
    for (const waiter of pauseWaiters.get(taskId) ?? []) waiter();
  }
  pauseWaiters.delete(taskId);
}

function toggleTransferPause(task: TransferTask) {
  if (!transferPausable(task.status)) return;
  if (pausedTaskIds.has(task.taskId)) releasePause(task.taskId);
  else pausedTaskIds.add(task.taskId);
  // 自主下载的分块循环在 sidecar 里推进，工作台"不发下一片"拦不住它，暂停
  // 必须送到后端。分块驱动的任务忽略这个开关；旧 sidecar 的报错吞掉。
  if (task.direction === "download") {
    void window.dbxPlugin.invoke("sftp/transfer/pause", { taskId: task.taskId, paused: pausedTaskIds.has(task.taskId) }).catch(() => undefined);
  }
}

/** 工作台拆除：所有在途等待器（分片 ACK、下载分块、终态）立即失败，循环
 * 得以收场，不留定时器与悬挂的 Promise。 */
function abandonTransferWaiters(message: string) {
  for (const waiter of uploadAckWaiters.values()) {
    window.clearTimeout(waiter.timer);
    waiter.reject(new Error(message));
  }
  for (const waiters of downloadChunkWaiters.values()) {
    for (const waiter of waiters) {
      window.clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
  }
  for (const waiter of completionWatch.waiters.values()) {
    window.clearTimeout(waiter.watchdog);
    waiter.reject(new Error(message));
  }
}

async function cancelTransfer(task: TransferTask) {
  releasePause(task.taskId);
  if (task.direction === "download") {
    // Reject the pending chunk waiters so the download loop exits immediately
    // instead of waiting for its 30s timeout; the backend cancel follows below.
    for (const waiter of downloadChunkWaiters.get(task.taskId) ?? []) {
      window.clearTimeout(waiter.timer);
      waiter.reject(new Error(t("transferStatus.cancelled")));
    }
    downloadChunkWaiters.delete(task.taskId);
    // 自主下载没有分块等待器，等的是终态事件：按取消结算它。
    completionWatch.settle(task.taskId, "cancelled");
    cancelledTransferTasks.add(task.taskId);
  } else {
    // 上传取消对称地立即释放 ack 等待器（评审 H-3）：后端取消即摘任务，
    // ack 永不再来——不等 30s 超时。错误码 transfer-cancelled 让
    // runTransfers 把用户取消与真实失败区分开、继续派发剩余项。同时登记
    // 取消集：暂停中的任务没有挂起的 ack 等待器，恢复后的分片循环靠它
    // 识别"恢复即终止"（见 uploadSource 的循环头检查）。
    cancelledTransferTasks.add(task.taskId);
    const waiter = uploadAckWaiters.get(task.taskId);
    if (waiter) {
      window.clearTimeout(waiter.timer);
      uploadAckWaiters.delete(task.taskId);
      waiter.reject(Object.assign(new Error(t("transferStatus.cancelled")), { code: "transfer-cancelled" }));
    }
  }
  // reason=user 让后端账本把"用户主动取消"与异常清理区分开（issue #60）。
  await window.dbxPlugin.invoke("sftp/transfer/cancel", { taskId: task.taskId, reason: "user" }).catch((cause) => showError(cause));
}

  // 展示助手（transferPercent/transferBarValue/transferShownBytes/
  // transferBytesTitle）下沉 lib/transferDisplay，模板直接从 lib 取用。

  return {
    TRANSFER_CONCURRENCY_KEY,
    TRANSFER_MAX_ACTIVE_KEY,
    TRANSFER_DOWNLOAD_LIMIT_KEY,
    TRANSFER_DUPLICATE_KEY,
    transferTasks,
    pausedTaskIds,
    transferPanelOpen,
    transferSpeeds,
    transferHistoryMenu,
    transferConcurrencyState,
    transferMaxActiveState,
    transferDownloadLimitState,
    transferDuplicateState,
    cancelledTransferTasks,
    uploadAckWaiters,
    waitForTransferCompletion: (taskId: string, status?: string) => completionWatch.waitFor(taskId, status),
    abandonTransferWaiters,
    recordUploadAck: uploadAckWait.recordAck,
    recordUploadFailure: uploadAckWait.recordFailure,
    downloadChunkWaiters,
    transferList,
    activeTransfers,
    updateTransfer,
    restoreTransfers,
    reconcileActiveTransfers,
    refreshTransferPanel,
    loadTransferConcurrency,
    persistTransferConcurrency,
    loadTransferDuplicatePolicy,
    persistTransferDuplicatePolicy,
    loadTransferMaxActive,
    persistTransferMaxActive,
    loadTransferDownloadLimit,
    persistTransferDownloadLimit,
    uploadSource,
    waitWhilePaused,
    toggleTransferPause,
    cancelTransfer,
  };
}
