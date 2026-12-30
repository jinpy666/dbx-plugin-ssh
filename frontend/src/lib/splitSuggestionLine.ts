import { applyLineEditControlChar } from "./terminalLineModel";

/**
 * 分屏副窗格的行缓冲推进（对齐主终端 trackPendingInput 的纯键入模型）：
 * - ESC 序列（方向键/Home/End 等）整体跳过，后续由 LineTrustTracker 标记失真；
 * - 回车 / 换行 / Ctrl+C 清行；退格削尾；Tab 不改模型（shell 补全另由信任态抑制）；
 * - Ctrl+U / Ctrl+W 等行编辑控制字节走 applyLineEditControlChar，其余忽略。
 */
export function advanceSplitSuggestionLine(line: string, data: string): string {
  if (data.includes("\u001b")) return line;
  let next = line;
  for (const char of data) {
    if (char === "\r" || char === "\n" || char === "\u0003") next = "";
    else if (char === "\u007f") next = next.slice(0, -1);
    else if (char === "\t") continue;
    else {
      const edited = applyLineEditControlChar(next, char);
      if (edited !== null) next = edited;
      else if (char >= " ") next += char;
    }
  }
  return next;
}