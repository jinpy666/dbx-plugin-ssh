/**
 * ZMODEM 中止后的在途数据隔离（issue #361）。
 *
 * lrzsz `sz` 整段发送期间不读终端输入，接收方发出中止序列后它仍会把剩余
 * 数据发完；接收会话既已拆除，这些帧失去接管，会被当成普通输出刷进终端
 * （文本文件就是整屏正文，MB 级足以把界面刷死）。中止一个未结束的接收
 * 会话后进入隔离：帧一律丢弃，直到输出静默一小段时间（对端已收尾）、
 * 出现一帧像 shell 提示符的干净文本、或到达硬上限。提示符放行是为了不把
 * 对端退出后的下一条命令回显一并吞掉。
 *
 * 纯计算、不碰定时器，时间由调用方注入；单测见 zmodemAbortQuarantine.spec.ts。
 */

/** 输出静默多久视为对端已收尾。 */
export const QUARANTINE_IDLE_MS = 250;
/** 隔离硬上限：慢链路上对端也可能持续数秒才发完。 */
export const QUARANTINE_MAX_MS = 10_000;

export interface AbortQuarantine {
  hardDeadline: number;
  idleDeadline: number;
}

export function beginAbortQuarantine(now: number): AbortQuarantine {
  return { hardDeadline: now + QUARANTINE_MAX_MS, idleDeadline: now + QUARANTINE_IDLE_MS };
}

const ZDLE = 0x18;

/**
 * 新一轮 ZMODEM 的起始帧哨兵：`**` + ZDLE + 'B' + `00`（ZRQINIT 的 hex
 * 类型字节）。隔离期收到它说明对端已经开始了新的传输（用户中止后立即重试），
 * 必须立刻放行，否则重试的起始帧连检测一起被吞掉。
 */
const ZMODEM_START_FRAME = [0x2a, 0x2a, ZDLE, 0x42, 0x30, 0x30];

function containsBytes(data: Uint8Array, expected: readonly number[]): boolean {
  for (let at = 0; at + expected.length <= data.length; at += 1) {
    let hit = true;
    for (let offset = 0; offset < expected.length; offset += 1) {
      if (data[at + offset] !== expected[offset]) {
        hit = false;
        break;
      }
    }
    if (hit) return true;
  }
  return false;
}

/**
 * 提示符样帧：不含 ZDLE、全是可显示文本（CRLF/TAB/ESC 与高位字节除外），
 * 且末行以 `$` / `#` / `>` / `%` 收尾——bash/zsh 常见 PS1 的末尾形态。
 */
export function looksLikeShellPromptFrame(data: Uint8Array): boolean {
  if (!data.length || data.length > 4096) return false;
  let text = "";
  for (const byte of data) {
    if (byte === ZDLE) return false;
    if (byte < 0x20 && byte !== 0x0d && byte !== 0x0a && byte !== 0x09 && byte !== 0x1b) return false;
    text += String.fromCharCode(byte);
  }
  const lastLine = text.slice(text.lastIndexOf("\n") + 1);
  return /[#$>%] ?$/.test(lastLine);
}

/**
 * 隔离期内一帧如何处置：`"drop"` 丢弃并顺延静默窗口；`"release"` 结束
 * 隔离（本帧照常处理）。
 */
export function quarantineVerdict(quarantine: AbortQuarantine, now: number, data: Uint8Array): "drop" | "release" {
  if (now >= quarantine.hardDeadline || now >= quarantine.idleDeadline) return "release";
  // 新传输的起始帧优先：它带有 ZDLE，提示符判定永远不会放行。
  if (containsBytes(data, ZMODEM_START_FRAME)) return "release";
  if (looksLikeShellPromptFrame(data)) return "release";
  quarantine.idleDeadline = now + QUARANTINE_IDLE_MS;
  return "drop";
}
