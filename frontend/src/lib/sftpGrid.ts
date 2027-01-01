import { COLUMN_MIN_WIDTHS, type SftpColumn, type SftpListColumn, type SftpOptionalColumn } from "./sftpEntries";

/** 名称列未手动指定宽度时的弹性轨道：吃掉剩余空间，可选列保持固定像素宽。 */
export function sftpNameTrack(nameMin: number): string {
  return `minmax(${nameMin}px, 1fr)`;
}

/** 复选框列（issue #360 续作）：固定窄轨，不参与比例分配与列宽拖拽。 */
export const SFTP_CHECK_COL_WIDTH = 18;

export function sftpCheckTrack(): string {
  return `${SFTP_CHECK_COL_WIDTH}px`;
}

/** 可选列固定像素轨道：拖拽某列只改本列宽度，不再用 fr 分摊导致其他列跟着变。 */
export function sftpColumnTrack(column: SftpColumn, width: number): string {
  return `${Math.max(COLUMN_MIN_WIDTHS[column], width)}px`;
}

/** 按当前列顺序计算横向滚动阈值：复选框列固定最前，名称列可出现在任意位置。 */
export function sftpGridMinWidthForOrder(
  order: readonly SftpListColumn[],
  nameMin: number,
  widths: Record<SftpColumn, number>,
): number {
  let total = SFTP_CHECK_COL_WIDTH + 20;
  for (const column of order) {
    total += (column === "name" ? nameMin : Math.max(COLUMN_MIN_WIDTHS[column], widths[column])) + 16;
  }
  return total;
}

/** 兼容旧调用：名称列固定最前时的最小宽度。 */
export function sftpGridMinWidth(nameMin: number, columns: readonly SftpOptionalColumn[], widths: Record<SftpColumn, number>): number {
  return sftpGridMinWidthForOrder(["name", ...columns], nameMin, widths);
}
