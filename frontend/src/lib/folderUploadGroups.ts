// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）features/sftp/lib/transfer/folderOverwrite.ts
// 文件夹上传按顶层分组的纯函数层：一次上传（拖拽/选择/宿主桥）可能带一个
// 或多个顶层文件夹（多根拖拽）。归档车道按「根目录」分组——每个根一条流式
// tar 任务（失败只影响该文件夹）；散文件（无目录段）不进归档，转逐文件车道。
//
// 根名必须是一个安全段：拒绝 ""/"."/".."/"/"/含分隔符/首尾空格；相对路径
// 直接复用 folderUpload 的 normalizeRelativeSegments（反斜杠、空段、`.`、
// `..` 回弹），保证根提取、分组、改名重写与组包计划边界一致（评审 r1）。
// 零 UI / 零 RPC 依赖。

import { normalizeRelativeSegments } from "./folderUpload";

/** 相对路径 → 段序列（与 buildFolderUploadPlan 共用同一归一）。 */
function relativeSegments(relativePath: string): string[] {
  return normalizeRelativeSegments(relativePath);
}

/** 根段是否可安全拼到 base 之下（单段、非相对特殊名、非绝对）。 */
function isSafeRoot(root: string): boolean {
  return root.length > 0
    && root === root.trim()
    && root !== "."
    && root !== ".."
    && root !== "/"
    && !root.includes("/")
    && !root.includes("\\")
    && !root.includes("\0");
}

/**
 * 单条相对路径的顶层根目录名：没有目录段（裸文件）或根不合法时返回
 * undefined。与 folderUploadRootPaths 共用同一套归一规则。
 */
export function folderUploadRootPath(relativePath: string): string | undefined {
  const segments = relativeSegments(relativePath);
  if (segments.length < 2) return undefined;
  const root = segments[0];
  return isSafeRoot(root) ? root : undefined;
}

/**
 * 从文件夹上传条目提取顶层根目录名：去重、归一、过滤非法值、字典序排序。
 * 裸文件（没有任何目录段，如 `a.txt`）不产生根——它们本就落在 base 下，
 * 不能把文件名当成「待覆盖目录」。
 */
export function folderUploadRootPaths(entries: readonly { relativePath: string }[]): string[] {
  const roots = new Set<string>();
  for (const entry of entries) {
    const root = folderUploadRootPath(entry.relativePath);
    if (root) roots.add(root);
  }
  return [...roots].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** 一个顶层根目录与其名下条目（组内保持出现顺序）。 */
export interface FolderUploadGroup<Entry> {
  root: string;
  files: Entry[];
}

/**
 * 把计划文件按顶层根目录分组：每组一条归档任务（传输面板一张卡）；无目录
 * 段的散文件单列（bareFiles），交给逐文件车道的同名策略，不被归档解包
 * 覆盖。组按首次出现顺序排列，组内与散文件都保持输入顺序。
 */
export function groupFolderUploadByRoot<Entry extends { relativePath: string }>(files: readonly Entry[]): { groups: Array<FolderUploadGroup<Entry>>; bareFiles: Entry[] } {
  const byRoot = new Map<string, Entry[]>();
  const bareFiles: Entry[] = [];
  for (const file of files) {
    const root = folderUploadRootPath(file.relativePath);
    if (!root) {
      bareFiles.push(file);
      continue;
    }
    const group = byRoot.get(root);
    if (group) group.push(file);
    else byRoot.set(root, [file]);
  }
  return { groups: [...byRoot].map(([root, groupFiles]) => ({ root, files: groupFiles })), bareFiles };
}

/** 根目录改名后的相对路径：按共用归一后的段拼接，只替换第一段（根），
 * 不再按 root.length+1 切片（避免反斜杠/尾斜杠/空白路径截错，评审 r1）。 */
export function rewriteRootPath(relativePath: string, renamed: ReadonlyMap<string, string>): string {
  const segments = relativeSegments(relativePath);
  if (segments.length < 2) return relativePath;
  const root = segments[0]!;
  if (!isSafeRoot(root)) return relativePath;
  const target = renamed.get(root);
  if (!target) return relativePath;
  return [target, ...segments.slice(1)].join("/");
}

/**
 * 根目录的远端目标路径：`joinRemote(baseDir, root)`。根不合法（空/dot/
 * dotdot/绝对/多段）时返回空串，调用方据此跳过该根（绝不允许越出 base）。
 */
export function folderOverwriteTarget(baseDir: string, root: string, joinRemote: (parent: string, name: string) => string): string {
  const rawRoot = String(root ?? "");
  if (!isSafeRoot(rawRoot)) return "";
  const base = String(baseDir ?? "").trim() || "/";
  return joinRemote(base, rawRoot);
}
