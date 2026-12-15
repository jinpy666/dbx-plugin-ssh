// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）features/sftp/composables/transfer/useFolderUpload.ts
import { ref, type Ref } from "vue";
import { advanceFolderUploadDirectories, buildFolderUploadPlan, createFolderUploadProgress, folderUploadOutcome, groupDirectoriesByDepth, settleFolderUploadFile, type FolderUploadProgress } from "../lib/folderUpload";
import { createTarChunkSource, shouldFolderArchive, type FolderArchiveEntry } from "../lib/folderArchive";
import { folderOverwriteTarget, folderUploadRootPath, folderUploadRootPaths, groupFolderUploadByRoot, rewriteRootPath } from "../lib/folderUploadGroups";
import { reserveUploadName } from "../lib/uploadNames";
import { isFatalUploadCause } from "../lib/uploadBatchFaults";
import { isTransferCancelledCause, runTransfers } from "../lib/transferQueue";
import { ExtractCancelledError, runExtract } from "./useExtractJob";

interface FolderUploadEntry {
  name: string;
  relativePath: string;
  size: number;
  readChunk: (offset: number, length: number) => Promise<Uint8Array>;
}

/** 同名根目录的裁决结果：覆盖（删除后上传）/ 重命名（新名字上传）/ 取消（整根跳过）。 */
export type FolderConflictChoice = "overwrite" | "rename" | undefined;

/** 文件夹上传（issue #78，W06 按顶层分卡）：纯前端编排，复用既有 sftp/upload
 * 管线 —— 选目录 → buildFolderUploadPlan 生成远端目录集 + 文件清单 → 顶层
 * 根目录逐个冲突裁决（覆盖/重命名/取消 +「应用到本批」）→ 归档车道按根分组：
 * 每个顶层文件夹一条流式 tar 任务（displayName=根名，传输面板一张卡，失败只
 * 影响该文件夹），散文件（无目录段）不进归档、走逐文件车道的同名策略；逐文
 * 件车道保留原有逐目录 ensure + 并发上传，单项失败计 failed 不中止整批。
 * 致命条件（会话丢失/断连、鉴权失败）才停止整批（见 uploadBatchFaults）。
 * 能力探测：浏览器无 webkitdirectory 支持时入口隐藏（onMounted 一次性探测）。 */
export function useFolderUpload(options: {
  t: (key: string, values?: Record<string, string | number>) => string;
  showNotice: (message: string) => void;
  showError: (cause: unknown, target?: "terminal" | "sftp") => void;
  session: Ref<{ sessionId?: string } | undefined>;
  connected: Ref<boolean>;
  canWrite: Ref<boolean>;
  currentPath: Ref<string>;
  sftpNameEncodingState: Ref<string>;
  /** 批次并发上限（与 useUploadChain 同源：批次并发与会话深度取小）。 */
  batchTransferLimit: () => number;
  loadTransferDuplicatePolicy: () => "rename" | "ask" | "overwrite";
  uploadSource: (name: string, size: number, readChunk: (offset: number, length: number) => Promise<Uint8Array>, resume?: { taskId: string; remotePath: string }, targetDir?: string, options?: { duplicatePreCheckedAbsent?: boolean; batchId?: string; displayName?: string; displayFolder?: boolean; reserved?: Set<string>; forceAskDuplicates?: boolean; lzpack?: boolean; batchToken?: number }) => Promise<boolean>;
  resolveUploadDuplicateName: (name: string, targetDir: string, askOptions?: { forceAskDuplicates?: boolean; batchToken?: number }) => Promise<{ name: string; proceed: boolean; prechecked?: boolean }>;
  /** 文件夹根冲突询问（覆盖/重命名/取消 + 应用到本批勾选框，同一弹窗）。 */
  askFolderConflict: (name: string, path: string, batchToken?: number) => Promise<FolderConflictChoice>;
  resetBatchDecision: () => number | undefined;
  loadDirectory: (path?: string) => Promise<void>;
  openTransferPanel: () => void;
  joinRemote: (parent: string, name: string) => string;
  /** UploadSudo：与 useTransferQueue 同源判定（sudo 模式 + 可写连接）。重复
   * 预检（exists/rename-unique）与文件夹上传的逐目录建目录随之换 sudo 族——
   * 目标目录（如 /root）对登录用户不可读时 SFTP 探测/建目录必失败。 */
  sudoUpload: () => boolean;
}) {
  const { t, showNotice, showError, session, connected, canWrite, currentPath, sftpNameEncodingState, batchTransferLimit, loadTransferDuplicatePolicy, uploadSource, resolveUploadDuplicateName, askFolderConflict, resetBatchDecision, loadDirectory, openTransferPanel, joinRemote, sudoUpload } = options;

  // 文件夹上传（issue #78）：webkitdirectory 选择器 + 能力探测（缺失时入口隐藏）。
  const folderUploadInput = ref<HTMLInputElement>();
  const folderUploadSupported = ref(false);
  // 文件夹批量上传的聚合进度（复用传输面板展示；目录 X/Y · 文件 N/M）。
  const folderUploadProgress = ref<FolderUploadProgress>();

  // 会话存活快照：致命判定（uploadBatchFaults）与 delivered 分类都用它。
  const sessionAlive = () => !!session.value?.sessionId && connected.value !== false;

  function chooseFolderUpload() {
    if (!connected.value || !canWrite.value || !folderUploadSupported.value) return;
    openTransferPanel();
    folderUploadInput.value?.click();
  }

  function onFolderUploadInput(event: Event) {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files || []);
    input.value = "";
    if (!files.length) return;
    void uploadFolderFiles(files.map((file) => ({
      name: file.name,
      relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || "",
      size: file.size,
      readChunk: (offset: number, length: number) => file.slice(offset, offset + length).arrayBuffer().then((buffer) => new Uint8Array(buffer)),
    }))).catch(showError);
  }

  /** 整包车道上传前的服务器能力探测：返回不可用时的提示键，可用返回 undefined。 */
  async function probeTarLane(sessionId: string, destination: string, archiveSize: number): Promise<string | undefined> {
    try {
      const probe = (await window.dbxPlugin.invoke("sftp/extract/probe", { sessionId, destinationPath: destination, archiveSize, sudo: sudoUpload() })) as
        | { supported?: boolean; tar?: boolean; selfTest?: boolean; enoughSpace?: boolean | null }
        | undefined;
      if (probe?.supported) return undefined;
      if (probe?.tar === false || probe?.selfTest === false) return "folderArchive.fallbackNoTar";
      if (probe?.enoughSpace === false) return "folderArchive.fallbackNoSpace";
      return "folderArchive.fallbackProbe";
    } catch {
      return "folderArchive.fallbackProbe";
    }
  }

  async function removeArchive(sessionId: string, archivePath: string) {
    if (!archivePath) return;
    await window.dbxPlugin.invoke(sudoUpload() ? "sudo/remove" : "sftp/delete", { sessionId, path: archivePath }).catch(() => undefined);
  }

  /** 批次内每个顶层根目录的存在性预检 + 冲突裁决（覆盖/重命名/跳过）。
   * （移植 apolloqi123/dbx-plugin-remotex（MIT）resolveFolderRoots。）
   * 同一弹窗带「应用到本批」勾选框：多个同名文件夹只问一次，后续沿用同一
   * 选择。覆盖 = 递归删除旧目录后上传；重命名 = 用 sftp/rename-unique 的远端
   * 唯一名上传（不删除旧目录）；取消 = 整根跳过。根不合法、预检失败、删除/
   * 改名失败都失败关闭（blocked），其下条目全跳过——预检失败绝不能当成
   * 「不存在」继续，归档解包恒覆盖，会静默盖掉未知的既有目录。 */
  async function resolveFolderRoots(roots: readonly string[], base: string, sessionId: string, batchToken?: number): Promise<{ blocked: Set<string>; overwritten: Set<string>; renamed: Map<string, string>; cancelled: Set<string> }> {
    const blocked = new Set<string>();
    const overwritten = new Set<string>();
    const renamed = new Map<string, string>();
    const cancelled = new Set<string>();
    // 批量改名候选彼此也可能撞名（同批两个 photos 都改名成 photos (1)）。
    const usedRootNames = new Set(roots);
    for (const root of roots) {
      const targetPath = folderOverwriteTarget(base, root, joinRemote);
      if (!targetPath) {
        // 非法根（空/dot/dotdot/绝对/多段）绝不拼路径删除；整根跳过。
        blocked.add(root);
        continue;
      }
      let exists = false;
      try {
        // sudo 车道预检换 sudo/exists（目标目录对登录用户不可读时 sftp/exists 恒 false）。
        const existsMethod = sudoUpload() ? "sudo/exists" : "sftp/exists";
        const probe = await window.dbxPlugin.invoke<{ exists: boolean }>(existsMethod, { sessionId, path: targetPath });
        exists = probe.exists === true;
      } catch (cause) {
        // 无法确认目标是否存在时不能静默按「不存在」继续——解包恒覆盖。失败关闭。
        showError(cause, "sftp");
        blocked.add(root);
        continue;
      }
      if (!exists) continue;
      const choice = batchToken === undefined ? await askFolderConflict(root, targetPath) : await askFolderConflict(root, targetPath, batchToken);
      if (!choice) {
        blocked.add(root);
        cancelled.add(root);
        continue;
      }
      if (choice === "overwrite") {
        try {
          // 覆盖 = 整目录删除后再上传：保留旧目录里的残留文件会让「覆盖文件夹」
          // 名不副实（解包/逐文件只覆盖同名项）。
          if (sudoUpload()) await window.dbxPlugin.invoke("sudo/removeAll", { sessionId, path: targetPath });
          else await window.dbxPlugin.invoke("sftp/delete", { sessionId, path: targetPath, recursive: true });
          overwritten.add(root);
        } catch (cause) {
          showError(cause, "sftp");
          blocked.add(root);
        }
        continue;
      }
      // rename：远端唯一名（不与旧目录冲突，也不与本批其他根撞名）。
      try {
        const result = await window.dbxPlugin.invoke<{ name: string }>("sftp/rename-unique", { sessionId, dir: base, name: root, sudo: sudoUpload() });
        const unique = reserveUploadName(result.name || root, usedRootNames);
        if (unique !== root) renamed.set(root, unique);
      } catch (cause) {
        // 改名探测失败不能回落原名覆盖已存在的根目录。
        showError(cause, "sftp");
        blocked.add(root);
      }
    }
    return { blocked, overwritten, renamed, cancelled };
  }

  async function uploadFolderFiles(entries: readonly FolderUploadEntry[], baseDir?: string, uploadOptions?: { forceAskDuplicates?: boolean }) {
    if (!session.value || !canWrite.value) return;
    // 并发 run 闭包里不能用 session.value（TS 无法跨异步闭包收窄）：守卫后
    // 捕获一次。
    const sessionId = session.value.sessionId;
    if (!sessionId) return;
    // 批量决策是「每批次开头清 undefined」的契约：文件夹入口同样要清，否则
    // 上一批的「应用到本批=覆盖」残留会让本批撞名时静默放行（解包恒覆盖，
    // 属破坏性结果）。
    const batchToken = resetBatchDecision();
    const batchOption = batchToken === undefined ? {} : { batchToken };
    // baseDir：终端/宿主桥拖入的自定义落点；缺省仍是 SFTP 当前目录。
    const base = baseDir ?? currentPath.value;
    const plan = buildFolderUploadPlan(entries);
    if (!plan.files.length) {
      showNotice(t("folderUpload.empty"));
      return;
    }
    // 整文件夹冲突裁决（多根逐个确认/沿用批量选择）必须在归档/逐文件之前。
    const roots = folderUploadRootPaths(plan.files);
    const { blocked, overwritten, renamed } = await resolveFolderRoots(roots, base, sessionId, batchToken);
    const uploadFiles = plan.files
      .filter((file) => {
        const root = folderUploadRootPath(file.relativePath);
        return !root || !blocked.has(root);
      })
      .map((file) => ({ name: file.name, relativePath: rewriteRootPath(file.relativePath, renamed), size: file.size, readChunk: file.source.readChunk }));
    // 被阻断根（取消/预检或改名失败）的文件数：全部被阻断时不能静默结束，
    // 尾注也统一按 blocked 计入跳过（失败根另外已有 showError 展示）。
    const blockedFiles = plan.files.filter((file) => {
      const root = folderUploadRootPath(file.relativePath);
      return !!root && blocked.has(root);
    }).length;
    if (!uploadFiles.length) {
      if (blockedFiles) showNotice(t("uploadBatch.skipped", { count: blockedFiles }));
      return;
    }
    // 路径重写（根改名）后重建计划：目录集与相对路径一起更新。
    const uploadPlan = buildFolderUploadPlan(uploadFiles);

    openTransferPanel();
    let progress = createFolderUploadProgress(uploadPlan);
    // fatal 后禁止任何在途 worker 把已清空的进度卡写回陈旧值（评审 r1 #5）；
    // finally 统一收尾清理。
    let aborted = false;
    const publish = (currentFile = "") => {
      if (aborted) return;
      folderUploadProgress.value = { ...progress, currentFile };
    };
    publish();

    let skipped = 0;
    const blockedSkipped = blockedFiles;
    let failed = 0;
    let cancelNoticed = false;
    let cancelledFiles = 0;
    // 归档车道按根目录逐个上传（每个文件夹一条传输任务），裸文件（混合拖入的
    // 单个文件）没有根段，交给下方逐文件车道按同名策略处理。
    const { groups, bareFiles } = groupFolderUploadByRoot(uploadPlan.files);
    let perFileFiles = [...bareFiles];
    // 未成功落地的根（失败/取消/会话丢失）：目录进度不把它们算作完成。
    const unresolvedRoots = new Set<string>();

    try {
    if (sftpNameEncodingState.value !== "latin-1" && groups.length && shouldFolderArchive(groups.reduce((count, group) => count + group.files.length, 0))) {
      const prepared: Array<{ root: string; files: typeof uploadPlan.files; archivePath: string; source: NonNullable<ReturnType<typeof createTarChunkSource>> }> = [];
      let tooLarge = false;
      for (const group of groups) {
        // 同组内成员路径也可能重复（重名让位后仍可能残余）：按归档名去重。
        const memberPaths = new Set<string>();
        const archiveEntries: FolderArchiveEntry[] = group.files.map((file) => ({
          relativePath: reserveUploadName(file.relativePath, memberPaths),
          size: file.size,
          readChunk: file.source.readChunk,
        }));
        // 隐藏唯一归档名：归档只是传输载体，不再参与同名策略（冲突裁决已在
        // 根级做过）；唯一名避免多根并发落盘互相覆盖。
        const uniqueSuffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        const safeStem = group.root.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "folder";
        const source = createTarChunkSource(archiveEntries, `.sshx-upload-${safeStem}-${uniqueSuffix}.tar`);
        if (!source) {
          tooLarge = true;
          break;
        }
        prepared.push({ root: group.root, files: group.files, archivePath: joinRemote(base, source.name), source });
      }
      // 上传整包之前先探测（整批一次，archiveSize 用归档精确字节数）：服务器
      // 没有可用 tar 或目标盘放不下「归档 + 解包产物」时整批回退逐文件车道
      // ——传完几 GB 才发现解不了包代价太大。探测本身失败（exec 被禁等）同样
      // 按不支持处理。
      const unsupported = tooLarge ? "folderArchive.tooLarge" : await probeTarLane(sessionId, base, prepared.reduce((sum, group) => sum + group.source.size, 0));
      if (!unsupported) {
        {
          for (const group of prepared) {
            progress.currentFile = group.root;
            publish(group.root);
            try {
              // displayName 用根目录名：每个文件夹在传输面板各自一条任务卡。
              const uploaded = await uploadSource(group.source.name, group.source.size, group.source.readChunk, undefined, base, { duplicatePreCheckedAbsent: true, displayName: group.root, displayFolder: true, ...batchOption });
              if (!uploaded) {
                unresolvedRoots.add(group.root);
                if (sessionAlive()) skipped += group.files.length;
                else {
                  failed += group.files.length;
                  // 归档任务返回 false 且会话已丢失：按致命停止后续根/裸文件。
                  throw Object.assign(new Error(t("uploadBatch.sessionLost")), { code: "upload-session-lost" });
                }
              } else {
                // 解包期间后端每 ~2 s 报一次进度（extractProgress 卡片），超时按
                // 「无进展」判而非总时长；失败/取消/判停时暂存目录由远端脚本清理。
                await runExtract({ sessionId, archivePath: group.archivePath, destinationPath: base, overwrite: true, sudo: sudoUpload(), archiveSize: group.source.size });
                // 归档是传输载体：解包成功即清理（sudo 车道 sudo/remove）。
                await removeArchive(sessionId, group.archivePath);
                for (const file of group.files) progress = settleFolderUploadFile(progress, { file, ok: true });
              }
            } catch (cause) {
              if (cause instanceof ExtractCancelledError) {
                // 用户取消：归档只是载体，不留几 GB 的垃圾；每个根是独立任务，
                // 取消只收当前文件夹，其余继续。
                await removeArchive(sessionId, group.archivePath);
                unresolvedRoots.add(group.root);
                if (!cancelNoticed) {
                  showNotice(t("folderArchive.cancelled"));
                  cancelNoticed = true;
                }
                skipped += group.files.length;
                cancelledFiles += group.files.length;
              } else if (isTransferCancelledCause(cause)) {
                // 上传归档时用户取消当前任务：只收当前文件夹，其余继续（与
                // runTransfers 的「取消当前项、继续派发」语义一致）。
                await removeArchive(sessionId, group.archivePath);
                unresolvedRoots.add(group.root);
                if (!cancelNoticed) {
                  showNotice(t("transferStatus.cancelled"));
                  cancelNoticed = true;
                }
                skipped += group.files.length;
                cancelledFiles += group.files.length;
              } else if (isFatalUploadCause(cause, sessionAlive())) {
                // 致命（会话丢失/断连、鉴权失败）：放行错误 → 整批停止派发，
                // 剩余文件夹不再上传；错误由入口 .catch(showError) 展示一次。
                aborted = true;
                folderUploadProgress.value = undefined;
                throw cause;
              } else {
                // 普通失败只影响该文件夹：其余根继续（失败时归档保留——后端
                // 报错里写明路径，可重试或右键手工解包）。
                failed += group.files.length;
                unresolvedRoots.add(group.root);
                showError(cause, "sftp");
              }
            }
            if (unresolvedRoots.has(group.root)) {
              for (const file of group.files) progress = settleFolderUploadFile(progress, { file, ok: false });
            }
            publish();
          }
          // 目录进度按「成功落地的根」计数（失败/取消的根不冒充已完成）。
          const archivedDirs = uploadPlan.directories.filter((directory) => {
            const root = folderUploadRootPath(`${directory}/file`);
            return !!root && !unresolvedRoots.has(root);
          }).length;
          progress = { ...progress, directoriesDone: archivedDirs };
        }
      } else {
        showNotice(t(unsupported));
        perFileFiles = [...uploadPlan.files];
      }
    } else {
      perFileFiles = [...uploadPlan.files];
    }

    if (perFileFiles.length) {
      const perFilePlan = buildFolderUploadPlan(perFileFiles.map((file) => ({ name: file.name, relativePath: file.relativePath, size: file.size, readChunk: file.source.readChunk })));
      // 目录按深度分层 ensure：集合已去重，父层先于子层，同层并发；单目录失败
      // 不阻断（文件上传会因目录缺失自然失败并计入 failed），创建失败只降级提示。
      const mkdirMethod = sudoUpload() ? "sudo/mkdir" : "sftp/createDirectory";
      // 本批成功新建的目录（相对路径）：MKDIR 成功 = 该目录此前不存在 = 空
      // 目录，其下的文件不可能撞名——逐文件 exists/rename 预检全部免掉。
      const createdDirs = new Set<string>();
      for (const batch of groupDirectoriesByDepth(perFilePlan.directories)) {
        await Promise.all(batch.map(async (relative) => {
          try {
            await window.dbxPlugin.invoke(mkdirMethod, { sessionId, path: joinRemote(base, relative) });
            createdDirs.add(relative);
            progress = advanceFolderUploadDirectories(progress);
          } catch {
            // 已存在/权限不足等：由后续文件上传结果兜底，这里不中止整批；
            // 失败目录不计入「已完成」（避免目录 100% 而文件失败的自相矛盾）。
          }
          publish();
        }));
      }
      // 逐文件车道也可能遇到批内同名：按目标目录预留名字（含远端解析后的最终
      // 名让位，uploadSource 内部消费 reserved）。
      const reservedByDir = new Map<string, Set<string>>();
      let fileError: unknown;
      await runTransfers(perFilePlan.files.map((file, index) => ({ file, entry: file.source, index })), batchTransferLimit(), {
        id: (item) => `folder-${item.index}`,
        run: async (item) => {
          const { file, entry } = item;
          progress.currentFile = file.relativePath;
          publish(file.relativePath);
          const segments = file.relativePath.split("/");
          const dirSegments = segments.slice(0, -1);
          const fileName = segments[segments.length - 1];
          const targetDir = dirSegments.length ? joinRemote(base, dirSegments.join("/")) : base;
          const reserved = reservedByDir.get(targetDir) ?? new Set<string>();
          reservedByDir.set(targetDir, reserved);
          const root = folderUploadRootPath(file.relativePath);
          // uploadSource 的 false = 用户放弃 / 会话丢失（不是成功）：必须按
          // skipped/failed 记账，否则完成提示会把未上传的文件算作已上传。
          const delivered = (ok: boolean): "uploaded" | "skipped" | "failed" =>
            ok ? "uploaded" : sessionAlive() ? "skipped" : "failed";
          try {
            const outcome = await (async (): Promise<"uploaded" | "skipped" | "failed"> => {
              if (root && overwritten.has(root)) {
                // 根目录已确认覆盖并递归删除：不再做逐文件 exists 预检/弹窗
                //（同一文件夹只在根级问一次）。
                return delivered(await uploadSource(fileName, file.size, entry.readChunk, undefined, targetDir, { duplicatePreCheckedAbsent: true, reserved, ...batchOption }));
              }
              if (uploadOptions?.forceAskDuplicates) {
                // 拖拽批次的逐文件回退：同名必问，且失败关闭（预检失败抛错交
                // 上层按致命/失败分类，不静默覆盖）。
                const resolved = await resolveUploadDuplicateName(fileName, targetDir, { forceAskDuplicates: true, ...batchOption });
                if (!resolved.proceed) return "skipped";
                return delivered(await uploadSource(resolved.name, file.size, entry.readChunk, undefined, targetDir, { duplicatePreCheckedAbsent: resolved.prechecked === true, reserved, forceAskDuplicates: true, ...batchOption }));
              }
              if (loadTransferDuplicatePolicy() === "ask") {
                // ask 模式批量降级：预检已存在则跳过；不存在则带 preCheckedAbsent
                // 上传，免去 uploadSource 内的第二次 exists（评审 M-4）。预检失败
                // 不带该标记——交回 uploadSource 二次解析，绝不当成「不存在」
                // 直接覆盖（W06 要求 4）。sudo 车道预检换 sudo/exists。
                if (!createdDirs.has(dirSegments.join("/"))) {
                  const existsMethod = sudoUpload() ? "sudo/exists" : "sftp/exists";
                  const probe = await window.dbxPlugin.invoke<{ exists: boolean }>(existsMethod, { sessionId, path: joinRemote(targetDir, fileName) }).catch(() => undefined);
                  if (probe?.exists === true) return "skipped";
                  if (probe?.exists === false) {
                    return delivered(await uploadSource(fileName, file.size, entry.readChunk, undefined, targetDir, { duplicatePreCheckedAbsent: true, reserved, ...batchOption }));
                  }
                }
                return delivered(await uploadSource(fileName, file.size, entry.readChunk, undefined, targetDir, createdDirs.has(dirSegments.join("/")) ? { duplicatePreCheckedAbsent: true, reserved, ...batchOption } : { reserved, ...batchOption }));
              }
              // 落点在本批新建目录里：目录为空，撞名不可能发生，跳过 uploadSource
              // 内部的 exists/rename 预检（issue #305 遗留：高 RTT 链路上每文件
              // 1–2 个探测往返）；rename 策略仍按原名下发，免探测标记交回。
              const freshDir = dirSegments.length > 0 && createdDirs.has(dirSegments.join("/"));
              return delivered(await uploadSource(fileName, file.size, entry.readChunk, undefined, targetDir, freshDir ? { duplicatePreCheckedAbsent: true, reserved, ...batchOption } : { reserved, ...batchOption }));
            })();
            if (outcome === "skipped") skipped += 1;
            else if (outcome === "failed") {
              // 会话在批中丢失：不能再记成「跳过」而静默消失，按致命停止整批。
              failed += 1;
              throw Object.assign(new Error(t("uploadBatch.sessionLost")), { code: "upload-session-lost" });
            }
            progress = settleFolderUploadFile(progress, { file, ok: outcome === "uploaded" });
          } catch (cause) {
            if (isTransferCancelledCause(cause)) {
              // 取消不是失败：计跳过并给一次取消提示（与归档车道一致）。
              skipped += 1;
              cancelledFiles += 1;
              if (!cancelNoticed) {
                showNotice(t("transferStatus.cancelled"));
                cancelNoticed = true;
              }
            } else if (isFatalUploadCause(cause, sessionAlive())) {
              // 致命（会话丢失/断连、鉴权失败）：放行 → 整批停止派发。
              aborted = true;
              folderUploadProgress.value = undefined;
              throw cause;
            } else {
              failed += 1;
              fileError ??= cause;
            }
            progress = settleFolderUploadFile(progress, { file, ok: false });
          }
          publish();
        },
      });
      if (fileError) showError(fileError, "sftp");
    }
    } finally {
      if (aborted) folderUploadProgress.value = undefined;
    }

    const outcome = folderUploadOutcome(progress, skipped, failed);
    folderUploadProgress.value = undefined;
    if (cancelNoticed && !outcome.uploaded && outcome.failed === 0) {
      // 全部取消/跳过：取消提示已经说明结果，不再追加「完成 0 个文件」；
      // 但用户主动放弃的重复项仍要给出跳过计数。
      const declined = Math.max(0, skipped - cancelledFiles) + blockedSkipped;
      if (declined) showNotice(t("folderUpload.skippedNote", { count: declined }));
      return;
    }
    if (outcome.uploaded) await loadDirectory();
    let message: string;
    if (outcome.failed) {
      message = t("folderUpload.completedWithFailures", { count: outcome.failed, total: outcome.fileCount });
    } else {
      message = t("folderUpload.completed", { count: outcome.uploaded });
    }
    const declined = Math.max(0, outcome.skipped - cancelledFiles) + blockedSkipped;
    if (declined) message += t("folderUpload.skippedNote", { count: declined });
    showNotice(message);
  }

  return { folderUploadInput, folderUploadSupported, folderUploadProgress, chooseFolderUpload, onFolderUploadInput, uploadFolderFiles };
}
