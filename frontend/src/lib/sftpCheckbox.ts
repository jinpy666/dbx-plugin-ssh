// issue #360 续作：SFTP 文件列表复选框多选纯计算。与 DOM/虚拟窗口解耦，
// 口径与框选（sftpMarquee）一致：只作用于调用方给定的可见条目集合。

export type MasterCheckState = "all" | "some" | "none";

/** 行级复选框：增量 toggle，保持其余选择与顺序不动。 */
export function toggleSelectedUri(uris: string[], uri: string): string[] {
  return uris.includes(uri) ? uris.filter((item) => item !== uri) : [...uris, uri];
}

/** 表头三态：按「可见条目中被选中的数量」判定（空列表恒为 none）。 */
export function masterCheckState(selectedVisibleCount: number, total: number): MasterCheckState {
  if (total <= 0 || selectedVisibleCount <= 0) return "none";
  if (selectedVisibleCount >= total) return "all";
  return "some";
}

/** 表头点击：未全选 → 追加全部可见条目；已全选 → 只移除可见条目
 * （不可见残留不误删，防御性：导航后选择应已清空）。 */
export function toggleMasterSelection(uris: string[], visibleUris: string[]): string[] {
  if (!visibleUris.length) return uris;
  const selected = new Set(uris);
  const visibleSet = new Set(visibleUris);
  if (visibleUris.every((uri) => selected.has(uri))) {
    return uris.filter((uri) => !visibleSet.has(uri));
  }
  return [...uris, ...visibleUris.filter((uri) => !selected.has(uri))];
}
