/**
 * sftp/list 响应容错（UI_SCAN R3-P2-3）：真实 sidecar 契约不应返回 null/
 * 畸形行，但网络或版本错配下防御缺失会把"单行坏数据"放大成"整个列表僵死"
 * （null entries 让 for-of 抛 TypeError、null 行让排序比较器抛错）。
 * sanitize 规则：非数组 → 空数组；非对象行丢弃；缺 kind 的行降级为 file
 * （渲染占位而不是整表丢弃）；size/modifiedAt 非数值时取中性默认。
 * owner/group（属主/属组，issue #34）是可选字符串，非字符串一律归一为
 * 缺省（UI 渲染 "-"）。
 */
export type SftpEntryKind = "file" | "directory" | "symlink" | "other";

/** 符号链接目标类型（issue #330）：sidecar 仅对 `kind === "symlink"` 的
 * 条目做一次跟随探测，成功时回传；缺省表示未知（旧 sidecar、探测失败或
 * 断链），此时一切行为维持旧语义（链接图标、双击不进入）。 */
export type SftpEntryTargetKind = "directory" | "file" | "other";

export interface SftpSanitizedEntry {
  name: string;
  uri: string;
  kind: SftpEntryKind;
  /** 仅 symlink 条目可能带；缺省即未知。 */
  targetKind?: SftpEntryTargetKind;
  size?: number;
  modifiedAt?: number;
  permissions?: string;
  contentType?: string;
  /** 属主用户；缺省即"未知"（渲染 "-"）。 */
  owner?: string;
  /** 属组；缺省即"未知"（渲染 "-"）。 */
  group?: string;
  /** M14-B：显示名不可忠实还原（wire 名含 U+FFFD）时由 sidecar 标记。 */
  lossy?: boolean;
}

const KNOWN_KINDS: readonly SftpEntryKind[] = ["file", "directory", "symlink", "other"];
const KNOWN_TARGET_KINDS: readonly SftpEntryTargetKind[] = ["directory", "file", "other"];

/** 条目是否可按目录进入（issue #330）：真目录，或"目标确实是目录"的符号
 * 链接。**只用于渲染与导航**——删除/重命名/递归判定必须继续用
 * `kind === "directory"`（`useSftpDelete`），否则删除链接会变成递归删目标。 */
export function sftpEntryIsDirectoryLike(
  kind: string | undefined,
  targetKind?: string | undefined,
): boolean {
  if (kind === "directory") return true;
  return kind === "symlink" && targetKind === "directory";
}

/** kind → 图标类别（issue #36）：只有"可进入的目录"才允许显示文件夹图标；
 * 目录符号链接（目标为目录，issue #330）同样显示文件夹；普通 symlink 渲染
 * 为链接文档；`other`/未知（含旧 sidecar 的容错输入）一律按普通文件渲染，
 * 保证无扩展名/普通文件永远不会出现文件夹图标。 */
export function sftpEntryIconKind(
  kind: string | undefined,
  targetKind?: string | undefined,
): "folder" | "file" | "link" {
  if (sftpEntryIsDirectoryLike(kind, targetKind)) return "folder";
  if (kind === "symlink") return "link";
  return "file";
}

/** 可选显示列；属主与属组默认收起，权限并入名称列第二行。 */
export type SftpColumn = "size" | "modified" | "kind" | "permissions" | "owner" | "group";

/** 可选显示列的默认顺序（名称列始终是可拖拽列之一，但不属于 SftpColumn）。 */
export const SFTP_OPTIONAL_COLUMN_ORDER = ["modified", "size", "kind", "owner", "group"] as const;
const KNOWN_COLUMNS: readonly SftpColumn[] = SFTP_OPTIONAL_COLUMN_ORDER;

/** 可选显示列的联合类型（不含权限列，权限并入名称列第二行）。 */
export type SftpOptionalColumn = (typeof SFTP_OPTIONAL_COLUMN_ORDER)[number];

/** 列表列顺序条目：名称列 + 可选显示列。隐藏列仍保留在顺序数组里，
 * 重新显示时回到原来的相对位置。 */
export type SftpListColumn = "name" | SftpOptionalColumn;

/** 默认采用名称 / 修改时间 / 大小 / 类型，给文件名保留主要空间。 */
export const DEFAULT_VISIBLE_COLUMNS: SftpColumn[] = ["modified", "size", "kind"];

/** 默认列顺序：名称 / 修改时间 / 大小 / 类型 / 属主 / 属组。 */
export const DEFAULT_LIST_COLUMN_ORDER: SftpListColumn[] = ["name", ...SFTP_OPTIONAL_COLUMN_ORDER];

/** 列顺序容错：只收已知列名并去重，缺失的列按默认顺序追加到尾部；
 * 旧持久化记录没有该字段、或字段损坏时都能得到完整顺序。 */
export function sanitizeSftpColumnOrder(value: unknown): SftpListColumn[] {
  const defaults = DEFAULT_LIST_COLUMN_ORDER;
  if (!Array.isArray(value)) return [...defaults];
  const result: SftpListColumn[] = [];
  for (const item of value) {
    if (typeof item === "string" && (defaults as readonly string[]).includes(item) && !result.includes(item as SftpListColumn)) {
      result.push(item as SftpListColumn);
    }
  }
  for (const column of defaults) {
    if (!result.includes(column)) result.push(column);
  }
  return result;
}

/** 把 source 列移到 target 列的前/后，返回新数组（不改原数组）。 */
export function reorderSftpColumn<T extends string>(
  order: readonly T[],
  source: T,
  target: T,
  position: "before" | "after",
): T[] {
  if (source === target || !order.includes(source) || !order.includes(target)) return [...order];
  const next = order.filter((column) => column !== source);
  const targetIndex = next.indexOf(target);
  next.splice(position === "after" ? targetIndex + 1 : targetIndex, 0, source);
  return next;
}

/** 各列默认宽度（px）；name 列自动伸缩不占固定值。 */
export const DEFAULT_COLUMN_WIDTHS: Record<SftpColumn, number> = {
  size: 80,
  modified: 130,
  kind: 64,
  owner: 100,
  group: 100,
  permissions: 90,
};

/** 每列最小宽度（px）：修改时间 72（短日期可读），其余 60–68。 */
export const COLUMN_MIN_WIDTHS: Record<SftpColumn, number> = {
  size: 68,
  modified: 72,
  kind: 60,
  owner: 68,
  group: 68,
  permissions: 68,
};
export const COLUMN_WIDTH_MAX = 400;

/** 名称列最小宽度（px）：中文文件名不折叠/省略的下限。 */
export const NAME_COLUMN_MIN = 90;
/** 名称列最大宽度（px）。 */
export const NAME_COLUMN_MAX = 600;

export function sanitizeVisibleColumns(value: unknown): SftpColumn[] {
  if (!Array.isArray(value)) return [...DEFAULT_VISIBLE_COLUMNS];
  const columns = value.filter(
    (column): column is SftpColumn =>
      typeof column === "string" && (KNOWN_COLUMNS as readonly string[]).includes(column),
  );
  return columns.length > 0 ? columns : [...DEFAULT_VISIBLE_COLUMNS];
}

export function parseSftpPermissionVisibility(value: unknown): boolean {
  return value !== false && value !== "false";
}

export function sftpFileTypeName(name: string): string {
  const cleanName = name.split(/[?#]/)[0];
  const dot = cleanName.lastIndexOf(".");
  return dot > 0 && dot < cleanName.length - 1 ? cleanName.slice(dot + 1).toLowerCase() : "";
}

export function formatSftpPermissions(permissions: string | undefined, kind: SftpEntryKind): string {
  if (!permissions) return "";
  if (!/^[0-7]{3,4}$/.test(permissions)) return permissions;
  const mode = Number.parseInt(permissions, 8);
  const type = kind === "directory" ? "d" : kind === "symlink" ? "l" : "-";
  const triplets = [
    { shift: 6, special: 0o4000, executable: "s", inert: "S" },
    { shift: 3, special: 0o2000, executable: "s", inert: "S" },
    { shift: 0, special: 0o1000, executable: "t", inert: "T" },
  ];
  const bits = triplets.map(({ shift, special, executable, inert }) => {
    const value = (mode >> shift) & 0o7;
    const text = `${value & 0o4 ? "r" : "-"}${value & 0o2 ? "w" : "-"}${value & 0o1 ? "x" : "-"}`;
    if (mode & special) return `${text.slice(0, 2)}${value & 0o1 ? executable : inert}`;
    return text;
  });
  return `${type}${bits.join("")}`;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function sanitizeSftpEntries(value: unknown): SftpSanitizedEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: SftpSanitizedEntry[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    if (typeof record.name !== "string" || !record.name) continue;
    if (typeof record.uri !== "string" || !record.uri) continue;
    const kind = KNOWN_KINDS.find((candidate) => candidate === record.kind) ?? "file";
    const targetKind = KNOWN_TARGET_KINDS.find((candidate) => candidate === record.targetKind);
    entries.push({
      ...(record as Omit<SftpSanitizedEntry, "kind">),
      name: record.name,
      uri: record.uri,
      kind,
      targetKind,
      size: typeof record.size === "number" ? record.size : undefined,
      modifiedAt: typeof record.modifiedAt === "number" ? record.modifiedAt : undefined,
      permissions: typeof record.permissions === "string" ? record.permissions : undefined,
      owner: optionalString(record.owner),
      group: optionalString(record.group),
      lossy: record.lossy === true ? true : undefined,
    });
  }
  return entries;
}
