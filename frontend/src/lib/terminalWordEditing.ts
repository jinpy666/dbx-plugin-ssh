import { cursorAbsoluteRow } from "./terminalAnchor";

/** Readline/Emacs word commands; word boundaries remain owned by the shell. */
const WORD_KEYS: Readonly<Record<string, string>> = {
  ArrowLeft: "\x1bb",
  ArrowRight: "\x1bf",
  Backspace: "\x1b\x7f",
  Delete: "\x1bd",
};

export function terminalWordEditingInput(
  event: Pick<KeyboardEvent, "type" | "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "isComposing" | "keyCode" | "getModifierState">,
  options: { enabled: boolean; alternateActive: boolean; hotkeyMatched: boolean },
): string | undefined {
  if (!options.enabled || options.alternateActive || options.hotkeyMatched) return;
  if (event.type !== "keydown" || event.isComposing || event.keyCode === 229) return;
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.getModifierState("AltGraph")) return;
  return Object.hasOwn(WORD_KEYS, event.key) ? WORD_KEYS[event.key] : undefined;
}

/**
 * Input the append-only line model cannot follow, so auto suggestions must stop
 * trusting it until a fresh line starts:
 * - Tab: the shell's own completion rewrites the line, and the inserted text
 *   never reaches the key model;
 * - Ctrl+W (delete word) plus the cursor/history edits Ctrl+A/Ctrl+E/Ctrl+R;
 * - CSI/SS3 cursor, Home/End and history-navigation sequences, which redraw
 *   the line from shell state.
 * Deliberately conservative: modelling every mid-line edit of every shell is
 * out of scope, so anything ambiguous keeps the model untrusted.
 */
const UNTRACKABLE_SEQUENCES: readonly string[] = [
  "\t",
  "\x17",
  "\x01",
  "\x05",
  "\x12",
  "\x1b[A",
  "\x1b[B",
  "\x1b[C",
  "\x1b[D",
  "\x1b[H",
  "\x1b[F",
  "\x1bOA",
  "\x1bOB",
  "\x1bOC",
  "\x1bOD",
  "\x1bOH",
  "\x1bOF",
  "\x1b[1~",
  "\x1b[3~",
  "\x1b[4~",
  "\x1b[7~",
  "\x1b[8~",
  ...Object.values(WORD_KEYS),
];

/** A chunk that ends on a partial escape sequence cannot be classified yet. */
const PARTIAL_ESCAPE_TAIL = /(?:\x1b|\x1b\[|\x1b\[[\d;]*|\x1bO)$/;

function untrackableInput(data: string): boolean {
  return UNTRACKABLE_SEQUENCES.some((sequence) => data.includes(sequence)) || PARTIAL_ESCAPE_TAIL.test(data);
}

/** The append-only suggestion model cannot follow shell-owned word edits.
 * Keep it suppressed until a new line; do not guess a remote shell's cursor.
 */
export function wordEditingLineUntrusted(previous: boolean, data: string): boolean {
  if (/[\r\n\x03]/.test(data)) return false;
  return previous || untrackableInput(data);
}

/** 终端 normal buffer 最小读取契约（单测可注入轻量假对象，无需完整 xterm 实例）。 */
export interface TerminalEchoReaderLike {
  cols: number;
  buffer: {
    active: {
      type: string;
      cursorX: number;
      cursorY: number;
      viewportY: number;
      baseY: number;
      getLine(y: number): {
        isWrapped: boolean;
        getCell(x: number): { getChars(): string; getWidth?(): number } | undefined;
      } | undefined;
    };
  };
}

/** 光标所在逻辑行按光标位置切分后的归一化快照（issue #347 空提示符行恢复核验）。 */
export interface TerminalPromptSlice {
  /** 光标前（含向上折行链）的归一化文本：空宽格按空格计，跳过宽字符占位格。 */
  before: string;
  /** 光标后（含向下折行链）去掉首尾空白后的文本（无右侧输入/RPROMPT 时为 ""）。 */
  afterTrimmed: string;
}

/**
 * 读光标前（含向上折行链）的屏幕原始文本，作回车采集回显对照源（issue #169/#192）。
 * buffer 不可测或处于 alternate 屏时返回 null。
 */
export function readTerminalEchoBeforeCursor(terminal: TerminalEchoReaderLike | null | undefined): string | null {
  if (!terminal) return null;
  try {
    const buffer = terminal.buffer.active;
    if (buffer.type !== "normal") return null;
    const rowY = cursorAbsoluteRow(buffer);
    const cursorRow = buffer.getLine(rowY);
    if (!cursorRow) return null;
    const parts: string[] = [];
    let text = "";
    for (let x = 0; x < buffer.cursorX; x += 1) text += cursorRow.getCell(x)?.getChars() ?? "";
    parts.push(text);
    let row = cursorRow;
    while (row.isWrapped && rowY - parts.length >= 0) {
      const previous = buffer.getLine(rowY - parts.length);
      if (!previous) break;
      row = previous;
      let wrapped = "";
      for (let x = 0; x < terminal.cols; x += 1) wrapped += row.getCell(x)?.getChars() ?? "";
      parts.unshift(wrapped);
    }
    return parts.join("");
  } catch {
    return null;
  }
}

function readNormalizedColumns(
  row: { getCell(x: number): { getChars(): string; getWidth?(): number } | undefined },
  startX: number,
  endX: number,
): string {
  let out = "";
  for (let x = startX; x < endX; x += 1) {
    const cell = row.getCell(x);
    if (cell?.getWidth?.() === 0) continue;
    out += cell?.getChars() || " ";
  }
  return out;
}

/**
 * 读当前光标逻辑行的 `{ before, afterTrimmed }` 归一化切片：
 * - `before` 统一把未写宽格归一为空格（兼容 ConPTY 光标前移重绘与 `\b \b` 擦除），
 *   并跳过 CJK 双宽字后的 width=0 占位格；
 * - `afterTrimmed` 聚合光标右侧及向下折行链的可见非空白字符（防 `Home`/`Ctrl+A`
 *   把光标移到行首但右侧仍留有命令正文时误判为空行，同时兼容固定 RPROMPT）。
 */
export function readTerminalPromptSlice(terminal: TerminalEchoReaderLike | null | undefined): TerminalPromptSlice | null {
  if (!terminal) return null;
  try {
    const buffer = terminal.buffer.active;
    if (buffer.type !== "normal") return null;
    const rowY = cursorAbsoluteRow(buffer);
    const cursorRow = buffer.getLine(rowY);
    if (!cursorRow) return null;
    const beforeParts: string[] = [readNormalizedColumns(cursorRow, 0, buffer.cursorX)];
    let upRow = cursorRow;
    while (upRow.isWrapped && rowY - beforeParts.length >= 0) {
      const previous = buffer.getLine(rowY - beforeParts.length);
      if (!previous) break;
      upRow = previous;
      beforeParts.unshift(readNormalizedColumns(upRow, 0, terminal.cols));
    }
    const afterParts: string[] = [readNormalizedColumns(cursorRow, buffer.cursorX, terminal.cols)];
    let nextY = rowY + 1;
    while (true) {
      const next = buffer.getLine(nextY);
      if (!next?.isWrapped) break;
      afterParts.push(readNormalizedColumns(next, 0, terminal.cols));
      nextY += 1;
    }
    return {
      before: beforeParts.join(""),
      afterTrimmed: afterParts.join("").trim(),
    };
  } catch {
    return null;
  }
}

/**
 * 行模型可信度追踪器（issue #347）：
 * - 遇到 ↑/↓/Tab/光标移动/删词等 shell 改写序列后进入不可信态，抑制自动补全；
 * - 在「可信且模型行为空」的首键时刻快照当前空提示符行 `{ before, afterTrimmed }`；
 * - 当回显全部落定（`settledEpoch === inputEpoch`，排除 SSH RTT 在途竞态）且屏幕
 *   精确回到空提示符（或空提示符 + 刚连续键入的纯可见字符尾巴）时自动恢复可信态。
 */
export class LineTrustTracker {
  private untrustedState = false;
  private promptSnapshot: TerminalPromptSlice | null = null;
  private typedTail = "";
  private currentInputEpoch = 0;

  get untrusted(): boolean {
    return this.untrustedState;
  }

  get inputEpoch(): number {
    return this.currentInputEpoch;
  }

  /** 补全/建议整行回填（保留当前提示符快照）或会话复位（清空快照）。 */
  reset(keepPromptSnapshot = false): void {
    this.untrustedState = false;
    this.typedTail = "";
    if (!keepPromptSnapshot) this.promptSnapshot = null;
  }

  onInput(data: string, modelLineBefore: string, screenNow: TerminalPromptSlice | null): boolean {
    this.currentInputEpoch += 1;
    if (/[\r\n\x03]/.test(data)) {
      this.reset(false);
      return false;
    }
    if (!this.untrustedState && screenNow) {
      if (modelLineBefore === "") {
        this.promptSnapshot = screenNow;
      } else if (this.promptSnapshot === null && screenNow.before.endsWith(modelLineBefore)) {
        this.promptSnapshot = {
          before: screenNow.before.slice(0, screenNow.before.length - modelLineBefore.length),
          afterTrimmed: screenNow.afterTrimmed,
        };
      }
    }
    const nextUntrusted = wordEditingLineUntrusted(this.untrustedState, data);
    if (data.includes("\u001b")) {
      this.typedTail = "";
    } else {
      for (const ch of data) {
        if (ch === "\u007f" || ch === "\b") this.typedTail = this.typedTail.slice(0, -1);
        else if (ch >= " ") this.typedTail += ch;
        else this.typedTail = "";
      }
    }
    this.untrustedState = nextUntrusted;
    return this.untrustedState;
  }

  /**
   * 回显写入完成时尝试恢复：返回恢复后的模型行（空行恢复返回 `""`，清行与新键入
   * 同帧合并时返回新键入的可见尾巴），未满足恢复条件返回 `null`。
   */
  tryRecoverOnSettle(settledEpoch: number, screenNow: TerminalPromptSlice | null): string | null {
    if (!this.untrustedState || settledEpoch !== this.currentInputEpoch) return null;
    const snap = this.promptSnapshot;
    if (!snap || !screenNow) return null;
    if (screenNow.afterTrimmed !== snap.afterTrimmed) return null;
    if (screenNow.before !== snap.before + this.typedTail) return null;
    const recoveredLine = this.typedTail;
    this.untrustedState = false;
    this.typedTail = "";
    return recoveredLine;
  }
}
