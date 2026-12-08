/**
 * Clipboard directory traversal (File System Access lane).
 *
 * A Finder/Explorer copy puts the pasted entries on the clipboard as file
 * items, but `clipboardData.files` only carries a zero-byte `File` for a
 * directory. Chromium exposes the real entry (file or directory) through
 * `DataTransferItem.getAsFileSystemHandle()` instead — see
 * content/browser/file_system_access/file_system_access_clipboard_browsertest.cc.
 *
 * The handle reads must be started synchronously inside the paste handler:
 * `getAsFileSystemHandle()` depends on the paste event's user activation and
 * the clipboard item list is only valid for the duration of the event. The
 * resulting promises can be scanned asynchronously afterwards.
 *
 * Pure DOM/File glue, no UI or sidecar dependency; unit tests in
 * clipboardEntries.spec.ts.
 */

export interface ClipboardFileSystemHandleLike {
  kind: string;
  name: string;
  getFile?: () => Promise<File>;
  entries?: () => AsyncIterable<[string, ClipboardFileSystemHandleLike]> | Iterable<[string, ClipboardFileSystemHandleLike]>;
}

export interface ClipboardHandleItemLike {
  kind?: string;
  getAsFileSystemHandle?: () => Promise<ClipboardFileSystemHandleLike | null>;
}

export interface ClipboardEntry {
  file: File;
  /** 相对粘贴根路径（`/` 分隔）；顶层文件不带目录前缀。 */
  relativePath: string;
}

export interface ClipboardEntryScan {
  entries: ClipboardEntry[];
  /** 粘贴根中的目录数（>0 时调用方走文件夹上传管线）。 */
  directories: number;
}

// 与拖拽遍历同一量级防呆：超限按已得内容继续。
const MAX_FILES = 50_000;
const MAX_DEPTH = 64;

/**
 * 事件处理器内同步发起句柄读取。返回 null = 环境没有
 * `getAsFileSystemHandle`（回退既有 `files` 车道）；空数组 = 有 API 但
 * 剪贴板里没有文件条目（纯文本粘贴）。
 */
export function collectClipboardHandleReads(
  items: ArrayLike<ClipboardHandleItemLike> | null | undefined,
): Array<Promise<ClipboardFileSystemHandleLike | null>> | null {
  if (!items) return null;
  const reads: Array<Promise<ClipboardFileSystemHandleLike | null>> = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item || item.kind !== "file") continue;
    const read = item.getAsFileSystemHandle;
    if (typeof read !== "function") return null;
    try {
      reads.push(read.call(item).catch(() => null));
    } catch {
      reads.push(Promise.resolve(null));
    }
  }
  return reads;
}

/** 遍历粘贴句柄，产出文件清单与根目录数（目录内成员的 relativePath 带完整相对路径）。 */
export async function scanClipboardHandles(
  reads: readonly Promise<ClipboardFileSystemHandleLike | null>[],
): Promise<ClipboardEntryScan> {
  const scan: ClipboardEntryScan = { entries: [], directories: 0 };
  const handles = await Promise.all(reads);
  for (const handle of handles) {
    if (!handle) continue;
    if (handle.kind === "directory") {
      scan.directories += 1;
      await collectDirectory(handle, handle.name, scan.entries, 0);
    } else if (handle.kind === "file") {
      await collectFile(handle, handle.name, scan.entries);
    }
  }
  return scan;
}

function joinPath(prefix: string, name: string): string {
  return prefix ? `${prefix}/${name}` : name;
}

async function collectFile(handle: ClipboardFileSystemHandleLike, relativePath: string, out: ClipboardEntry[]): Promise<void> {
  if (out.length >= MAX_FILES || typeof handle.getFile !== "function") return;
  try {
    const file = await handle.getFile();
    if (file) out.push({ file, relativePath });
  } catch {
    // 单个条目读失败不阻断整批（与拖拽遍历同款容错）。
  }
}

async function collectDirectory(handle: ClipboardFileSystemHandleLike, prefix: string, out: ClipboardEntry[], depth: number): Promise<void> {
  if (out.length >= MAX_FILES || depth >= MAX_DEPTH || typeof handle.entries !== "function") return;
  try {
    for await (const [, child] of handle.entries()) {
      if (out.length >= MAX_FILES) return;
      if (!child) continue;
      const relativePath = joinPath(prefix, child.name);
      if (child.kind === "directory") await collectDirectory(child, relativePath, out, depth + 1);
      else if (child.kind === "file") await collectFile(child, relativePath, out);
    }
  } catch {
    // 目录读取中途失败：保留已收集内容，后续上传阶段各自兜底报错。
  }
}
