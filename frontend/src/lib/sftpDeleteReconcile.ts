// 删除后的本地对账（零重列）：按后端 `sftp/deleteMany` / `sudo/removeMany`
// 返回的 `deleted` 路径，从目录列表、选中集合与侧栏目录树同步摘除——只有
// RPC 整体异常才回退全量刷新。所有匹配都按路径段边界判定：`/a` 覆盖
// `/a/b` 但不覆盖兄弟前缀 `/ab`；`deletedPaths` 为空时不做任何事。
//
// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）。
import type { DirTreeNode } from "./sftpDirTree";

// 列表条目的最小结构（App.vue 的 SftpEntry 按消费字段收敛）。
export type ReconcileEntry = { uri: string };

/** `path` 是否就是 `base` 或位于其下（按路径段边界判定）：`/a` 覆盖 `/a/b`，
 *  但不覆盖兄弟前缀 `/ab`；`base` 为 "/" 时覆盖所有绝对路径。 */
export function isPathAtOrUnder(path: string, base: string): boolean {
  if (path === base) return true;
  if (base === "/") return path.startsWith("/");
  return path.length > base.length && path.startsWith(base) && path[base.length] === "/";
}

/** 摘掉列表里「路径位于任一 deleted 路径之下」的条目：返回保留条目（保持
 *  原顺序）与被摘条目的 uri（供选中集合联动）。 */
export function pruneDeletedEntries<T extends ReconcileEntry>(
  entries: readonly T[],
  deletedPaths: readonly string[],
  pathFromUri: (uri: string) => string,
): { kept: T[]; removedUris: string[] } {
  if (!deletedPaths.length) return { kept: [...entries], removedUris: [] };
  const kept: T[] = [];
  const removedUris: string[] = [];
  for (const item of entries) {
    if (deletedPaths.some((deleted) => isPathAtOrUnder(pathFromUri(item.uri), deleted))) {
      removedUris.push(item.uri);
    } else {
      kept.push(item);
    }
  }
  return { kept, removedUris };
}

/** 从选中集合摘掉被删条目的 uri（保持原顺序）。 */
export function pruneDeletedUris(
  selectedUris: readonly string[],
  removedUris: readonly string[],
): string[] {
  if (!removedUris.length) return [...selectedUris];
  const gone = new Set(removedUris);
  return selectedUris.filter((uri) => !gone.has(uri));
}

/** 从侧栏目录树摘掉位于任一 deleted 路径之下的节点（连同整棵子树）；根
 *  永不删除（"/" 由后端整单拒绝，清单里不该出现，防御式过滤）。返回移除
 *  的节点总数（含后代），无匹配/空列表时返回 0。 */
export function pruneTreePaths(root: DirTreeNode, deletedPaths: readonly string[]): number {
  const deletable = deletedPaths.filter((deleted) => deleted !== "/");
  if (!deletable.length) return 0;
  return pruneChildrenUnder(root, deletable);
}

function pruneChildrenUnder(node: DirTreeNode, deletedPaths: readonly string[]): number {
  let removed = 0;
  const kept: DirTreeNode[] = [];
  for (const child of node.children) {
    if (deletedPaths.some((deleted) => isPathAtOrUnder(child.path, deleted))) {
      removed += countTreeNodes(child);
      continue;
    }
    removed += pruneChildrenUnder(child, deletedPaths);
    kept.push(child);
  }
  node.children = kept;
  return removed;
}

function countTreeNodes(node: DirTreeNode): number {
  return 1 + node.children.reduce((sum, child) => sum + countTreeNodes(child), 0);
}
