// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）features/sftp/composables/transfer/useUploadDuplicates.ts
import { ref, type Ref } from "vue";

/** 上传重复弹窗的最小结构（App.vue 的 UploadDuplicatePrompt 为局部接口，
 * 按消费字段收敛）。 */
interface UploadDuplicatePromptState {
  fileName: string;
  path: string;
  resolve: (choice: "overwrite" | "rename" | undefined) => void;
}

/** 上传重复目标策略（自 useUploadChain 纯搬移，P1-5）：预检 + 重命名/覆盖/
 * 询问「应用到本批」。批量决策是「每批次开头清 undefined」的契约——调用方
 * 经 resetBatchDecision 落实，残留的「应用到本批=覆盖」会让本批归档撞名时
 * 静默放行（解包恒覆盖，属破坏性结果）。决策槽按 files / folders 分开（W06）：
 * 文件夹冲突（覆盖/重命名/取消整根）与文件冲突的批量选择互不串扰，否则对
 * 文件夹勾了「应用到本批」会连带把后续文件冲突也静默放行。
 * 单槽弹窗互斥（promise 链）：runTransfers 以批次上限并发跑上传，两个并发
 * 任务同时撞名时，后问直接覆盖弹窗会把先问的 resolve 顶掉——该 worker 永久
 * await、批次挂死、并发槽泄漏。串成链后，后到者的询问在先到者结算完成后再
 * 占槽；弹窗 UI 保持一次只问一个。 */
export function useUploadDuplicatePolicy(options: {
  session: Ref<{ sessionId?: string } | undefined>;
  transferDuplicateState: Ref<"rename" | "ask" | "overwrite">;
  sudoUpload: () => boolean;
  joinRemote: (parent: string, name: string) => string;
}) {
  const { session, transferDuplicateState, sudoUpload, joinRemote } = options;

  type DuplicateChoice = "overwrite" | "rename";
  interface BatchDecision { file?: DuplicateChoice; folder?: DuplicateChoice }
  // 每个批次一个 token 与独立决策槽（W06 评审 r1）：并发批次互不清空/复用
  // 对方的「应用到本批」；files/folders 仍分开。旧调用不传 token 时退回当前
  // 批次（resetBatchDecision 生成的最新 token）。
  let currentBatchToken = 0;
  const batchDecisions = new Map<number, BatchDecision>();
  let promptToken: number | undefined;
  // 当前弹窗所属车道：resolveUploadDuplicate 按它写入对应槽。
  let promptKind: "file" | "folder" = "file";

  function decisionFor(token?: number): BatchDecision {
    const key = token ?? currentBatchToken;
    let entry = batchDecisions.get(key);
    if (!entry) {
      entry = {};
      batchDecisions.set(key, entry);
      while (batchDecisions.size > 32) {
        const oldest = batchDecisions.keys().next().value;
        if (oldest === undefined) break;
        batchDecisions.delete(oldest);
      }
    }
    return entry;
  }

  /** 批次开头新建独立决策 token（每批次一次，见上方契约）。返回的 token
   * 需随本批的 resolveUploadDuplicateName / askFolderConflict 调用透传。 */
  function resetBatchDecision(): number {
    currentBatchToken += 1;
    const token = currentBatchToken;
    batchDecisions.set(token, {});
    while (batchDecisions.size > 32) {
      const oldest = batchDecisions.keys().next().value;
      if (oldest === undefined) break;
      batchDecisions.delete(oldest);
    }
    return token;
  }

  const uploadDuplicatePrompt = ref<UploadDuplicatePromptState | null>(null);
  const uploadDuplicateApplyAll = ref(false);

  function resolveUploadDuplicate(choice: "overwrite" | "rename" | undefined) {
    if (choice !== undefined && uploadDuplicateApplyAll.value) {
      const slot = decisionFor(promptToken);
      if (promptKind === "folder") slot.folder = choice;
      else slot.file = choice;
    }
    uploadDuplicatePrompt.value?.resolve(choice);
    uploadDuplicatePrompt.value = null;
    uploadDuplicateApplyAll.value = false;
    promptKind = "file";
    promptToken = undefined;
  }

  let uploadDuplicateAskChain: Promise<unknown> = Promise.resolve();

  function askUploadDuplicate(fileName: string, path: string, kind: "file" | "folder" = "file", token?: number): Promise<"overwrite" | "rename" | undefined> {
    const batchKey = token ?? currentBatchToken;
    const decided = (): DuplicateChoice | undefined => {
      const slot = decisionFor(batchKey);
      return kind === "folder" ? slot.folder : slot.file;
    };
    const existing = decided();
    if (existing !== undefined) return Promise.resolve(existing);
    const asked = uploadDuplicateAskChain.then(() => {
      // 排队期间同批前一个弹窗可能已确立「应用到本批」：已决定就不
      // 再弹第二个窗（并发同名只问一次，评审 r1 #4）。
      const current = decided();
      if (current !== undefined) return current;
      return new Promise<"overwrite" | "rename" | undefined>((resolve) => {
        promptKind = kind;
        promptToken = batchKey;
        uploadDuplicatePrompt.value = { fileName, path, resolve };
      });
    });
    uploadDuplicateAskChain = asked.catch(() => undefined);
    return asked;
  }

  /**
   * 解析上传的最终远端文件名：目标已存在时按策略返回 proceed=false（放弃）或
   * 调整后的名字（rename 经后端 sftp/rename-unique 探测 name(1)..name(999)）。
   * prechecked=true 表示返回的名字已确认不冲突，调用方可带
   * duplicatePreCheckedAbsent 省掉 uploadSource 内的二次探测（评审 M-4）。
   *
   * options.forceAskDuplicates（W06）：本批次无视用户默认策略（rename/
   * overwrite）强制弹既有询问——拖拽/文件行入口要求「同名必问」。预检失败
   * 必须失败关闭（抛错而不是当成「不存在」继续）：静默覆盖远端同名文件属
   * 破坏性结果。非强制路径保留旧兼容语义（旧 sidecar 无 sftp/exists 时仍能
   * 上传，探测失败回落原名）。
   */
  async function resolveUploadDuplicateName(name: string, targetDir: string, askOptions?: { forceAskDuplicates?: boolean; batchToken?: number }): Promise<{ name: string; proceed: boolean; prechecked?: boolean }> {
    const sessionId = session.value?.sessionId;
    if (!sessionId) return { name, proceed: true, prechecked: false };
    const forceAsk = askOptions?.forceAskDuplicates === true;
    // 旧调用不传 token 时在进入时固定当前批（不能等 await 弹窗后再读
    // currentBatchToken：等待期间另一批 reset 会串槽，评审 r2 Minor）。
    const batchToken = askOptions?.batchToken ?? currentBatchToken;
    const slot = decisionFor(batchToken);
    const policy = transferDuplicateState.value;
    // issue #284：覆盖策略下 exists 探测不影响结果——目标存不存在都按原名下发，
    // 却让每个文件白付一次 stat 往返。小文件批量覆盖上传时这笔开销按文件数
    // 放大，公网 RTT 下就是「首传 1 分钟、覆盖十几分钟」的一部分。ask 模式
    // 已批量选了覆盖时同理（探测结果同样不可能改变本次解析结果）。强制询问
    // 入口不享受免探测：同名必问是它的契约。
    if (policy === "overwrite" && !forceAsk) return { name, proceed: true, prechecked: true };
    if (policy === "ask" && !forceAsk && slot.file === "overwrite") return { name, proceed: true, prechecked: true };
    const targetPath = joinRemote(targetDir, name);
    let exists = false;
    try {
      // sudo 车道预检换 sudo/exists（目标目录不可读时 sftp/exists 恒 false）。
      const existsMethod = sudoUpload() ? "sudo/exists" : "sftp/exists";
      const probe = await window.dbxPlugin.invoke<{ exists: boolean }>(existsMethod, { sessionId, path: targetPath });
      exists = probe.exists === true;
    } catch (cause) {
      // 强制询问入口（拖拽/文件行）预检失败必须失败关闭：直接按原名下发等于
      // 静默覆盖。非强制路径保留旧的兼容语义（旧 sidecar 无 sftp/exists 时
      // 仍能上传）。
      if (forceAsk) throw cause;
      return { name, proceed: true, prechecked: false };
    }
    if (!exists) return { name, proceed: true, prechecked: true };
    // 批量决策（勾选「应用到本批」落槽）优先；没有槽值时弹窗询问，本次选择
    // 直接作用于本文件（不落槽——没勾选就不能替同批后续项做主）。排队等待
    // 弹窗期间同批前一个可能已确立批量决策，结算后再复查槽值。
    let decision = slot.file;
    if ((forceAsk || policy === "ask") && decision === undefined) {
      const choice = await askUploadDuplicate(name, targetPath, "file", batchToken);
      if (!choice) return { name, proceed: false, prechecked: false };
      decision = decisionFor(batchToken).file ?? choice;
    }
    if ((forceAsk || policy === "ask") && decision === "overwrite") return { name, proceed: true, prechecked: true };
    // rename（或 ask 选了重命名）：后端探测不冲突新名。rename-unique 失败
    // 必须失败关闭（抛错交上层按致命/失败分类）：回落原名会在远端同名目标
    // 已存在时静默覆盖（评审 r1 #3）。
    try {
      const result = await window.dbxPlugin.invoke<{ name: string }>("sftp/rename-unique", { sessionId, dir: targetDir, name, sudo: sudoUpload() });
      return { name: result.name || name, proceed: true, prechecked: true };
    } catch (cause) {
      throw cause;
    }
  }

  /** 文件夹根冲突询问（W06）：复用同名弹窗（覆盖 / 重命名 / 取消 + 应用到
   * 本批勾选框）。已通过「应用到本批」确立批量决策时沿用，不再逐个弹窗。 */
  async function askFolderConflict(name: string, path: string, batchToken?: number): Promise<"overwrite" | "rename" | undefined> {
    const slot = decisionFor(batchToken);
    if (slot.folder !== undefined) return slot.folder;
    const choice = await askUploadDuplicate(name, path, "folder", batchToken);
    return decisionFor(batchToken).folder ?? choice;
  }

  return { uploadDuplicatePrompt, uploadDuplicateApplyAll, resolveUploadDuplicate, resolveUploadDuplicateName, askFolderConflict, resetBatchDecision };
}
