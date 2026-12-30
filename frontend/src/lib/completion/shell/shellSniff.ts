import type { Terminal } from "@xterm/xterm";
import { detectShellKind } from "./shellBuiltins";

/** Windows shell 提示符采样（shellBuiltins 兜底源的 detect 回调，自
 * useCommandSuggestions 纯搬移）：光标行起向上至多 3 行里找 `PS C:\…>` /
 * `C:\…>` 形态提示符。POSIX 提示符不命中，行为与直连 fig 引擎一致。
 * TTL 1s：键入路径每次调度都会问一次，miss 也廉价（3 行 buffer 扫描）；
 * 短 TTL 保证会话早期（提示符刚到达）尽快收敛。 */
export function createTerminalShellSniffer(termGet: () => Terminal | undefined): () => "powershell" | "cmd" | null {
  const terminalShellSniff = { kind: null as "powershell" | "cmd" | null, at: 0 };
  return () => {
    const now = Date.now();
    if (now - terminalShellSniff.at < 1000) return terminalShellSniff.kind;
    terminalShellSniff.at = now;
    terminalShellSniff.kind = null;
    try {
      const term = termGet();
      if (!term) return null;
      const buffer = term.buffer.active;
      if (buffer.type !== "normal") return null;
      const cursorRow = buffer.baseY + Math.min(buffer.cursorY, buffer.length - 1);
      for (let rowY = cursorRow; rowY >= Math.max(0, cursorRow - 2); rowY -= 1) {
        const text = buffer.getLine(rowY)?.translateToString(true) ?? "";
        const kind = detectShellKind(text);
        if (kind) {
          terminalShellSniff.kind = kind;
          break;
        }
      }
    } catch {
      return null;
    }
    return terminalShellSniff.kind;
  };
}

/** POSIX 行编辑器提示符形态（保守集，只认行首结构化形态，避免把输出行
 *  误判成提示符）：
 * - `user@host:~/dir$` / `root@host:/mnt/c/Users#`（bash 默认 \u@\h:\w，
 *   issue #378 截图里的 WSL 提示符即此形态）
 * - `[user@host dir]$`（部分发行版/嵌入式形态）
 * - `➜` / `❯`（oh-my-zsh / starship 常用提示符符号）
 * - `>>> `（python REPL，同为 readline 行编辑器）
 * Windows 形态不在其列（detectShellKind 先判）；普通输出行不命中。 */
export function detectPosixPromptLine(line: string): boolean {
  const text = String(line ?? "");
  if (/^[^\s@]+@[^\s:]+:\S*[#$]/.test(text)) return true;
  if (/^\s*\[[^\s@]+@[^\s]+[^\]]*\][#$]/.test(text)) return true;
  if (/^\s*(?:➜|❯)/.test(text)) return true;
  return /^\s*>>> /.test(text);
}

/**
 * 整行替换的擦除分支判定（issue #378）：Windows 提示符采样命中 → 该种类；
 * POSIX 提示符采样命中 → Ctrl+U（resolve 为 null，嵌套 readline/wsl 语义）；
 * 两头都 miss → 程序名兜底（行为同修复前）。与 Windows 采样分开成独立
 * 1s TTL 缓存：本采样的消费面（回填擦除）与内建补全 detect 不同型，且
 * posix 命中不允许回落程序名。缓存存 resolve 后的最终种类（posix→null 与
 * 「miss→兜底」区分开，TTL 内空 miss 不会退回 posix 语义）。异常/非
 * normal buffer 时沿用兜底而非 posix——保守方向与修复前一致。
 */
export function createEraseShellKindSniffer(
  termGet: () => Terminal | undefined,
  fallback: () => "powershell" | "cmd" | null,
): () => "powershell" | "cmd" | null {
  const eraseShellSniff = { kind: null as "powershell" | "cmd" | null, at: 0 };
  return () => {
    const now = Date.now();
    if (now - eraseShellSniff.at < 1000) return eraseShellSniff.kind;
    eraseShellSniff.at = now;
    let hit: "powershell" | "cmd" | "posix" | null = null;
    try {
      const term = termGet();
      if (term) {
        const buffer = term.buffer.active;
        if (buffer.type === "normal") {
          const cursorRow = buffer.baseY + Math.min(buffer.cursorY, buffer.length - 1);
          for (let rowY = cursorRow; rowY >= Math.max(0, cursorRow - 2); rowY -= 1) {
            const text = buffer.getLine(rowY)?.translateToString(true) ?? "";
            const windows = detectShellKind(text);
            if (windows) {
              hit = windows;
              break;
            }
            if (detectPosixPromptLine(text)) {
              hit = "posix";
              break;
            }
          }
        }
      }
    } catch {
      /* 采样失败沿用程序名兜底（保守方向与修复前一致） */
    }
    eraseShellSniff.kind = hit === "posix" ? null : (hit ?? fallback());
    return eraseShellSniff.kind;
  };
}
