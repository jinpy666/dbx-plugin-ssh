// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）features/transfers/composables/useTransferOperations.ts
// uploadSource 的最终远端名解析（W06）：首次解析走同名策略；随后按批次内
// reserved 集合让位（含远端解析后的名字）——同批两个条目都可能探测到「不
// 存在」并解析到同一个远端名，后写覆盖前写，表现为只传了一部分。名字改位
// 后没有远端预检，再按策略解析一次，避免撞上远端已有项。纯逻辑经注入解析器
// 可单测，uploadSource 只负责传参。

import { reserveUploadName } from "./uploadNames";

/** uploadSource 选项（W06 增补 displayName/displayFolder/reserved/forceAskDuplicates）。 */
export interface UploadSourceOptions {
  duplicatePreCheckedAbsent?: boolean;
  batchId?: string;
  lzpack?: boolean;
  sessionId?: string;
  sudoLane?: boolean;
  /** 任务卡展示名（文件夹整包上传的临时隐藏归档名替代，事件/对账不覆盖）。 */
  displayName?: string;
  /** 展示为文件夹而非归档文件。 */
  displayFolder?: boolean;
  /** 批次内已占用名集合（让位用）。 */
  reserved?: Set<string>;
  /** 拖拽/文件行入口：同名必问（无视用户默认策略），预检失败失败关闭。 */
  forceAskDuplicates?: boolean;
  /** 本批独立决策 token（并发批次「应用到本批」互不串扰，评审 r1）。 */
  batchToken?: number;
}

export type UploadDuplicateResolver = (
  name: string,
  targetDir: string,
  askOptions?: { forceAskDuplicates?: boolean; batchToken?: number },
) => Promise<{ name: string; proceed: boolean; prechecked?: boolean }>;

export async function resolveUploadTargetName(
  name: string,
  targetDir: string,
  resume: unknown,
  options: Pick<UploadSourceOptions, "duplicatePreCheckedAbsent" | "reserved" | "forceAskDuplicates" | "batchToken"> | undefined,
  resolveDuplicate: UploadDuplicateResolver,
): Promise<{ proceed: boolean; name: string }> {
  let uploadName = name;
  const resolve = (candidate: string) => {
    const askOptions = options?.forceAskDuplicates || options?.batchToken !== undefined
      ? { ...(options?.forceAskDuplicates ? { forceAskDuplicates: true } : {}), ...(options?.batchToken !== undefined ? { batchToken: options.batchToken } : {}) }
      : undefined;
    return resolveDuplicate(candidate, targetDir, askOptions);
  };
  if (!resume && !options?.duplicatePreCheckedAbsent) {
    const resolved = await resolve(name);
    if (!resolved.proceed) return { proceed: false, name: uploadName };
    uploadName = resolved.name;
  }
  if (!resume && options?.reserved) {
    const reservedName = reserveUploadName(uploadName, options.reserved);
    if (reservedName !== uploadName) {
      const resolved = await resolve(reservedName);
      if (!resolved.proceed) return { proceed: false, name: uploadName };
      // 解析结果就是预留名时不要再预留一次（会平白多出 "(1)"）。
      uploadName = resolved.name === reservedName ? reservedName : reserveUploadName(resolved.name, options.reserved);
    } else {
      uploadName = reservedName;
    }
  }
  return { proceed: true, name: uploadName };
}
