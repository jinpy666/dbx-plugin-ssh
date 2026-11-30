/**
 * SFTP 面板快捷键注册表（issue #337 第 3 点）：默认键 + 可自定义。
 *
 * 与终端快捷键（terminalHotkeys.ts）的关系：
 * - 组合串语法/规范化/显示直接复用终端同一套（keyComboFromEvent / sanitizeKeyCombo /
 *   formatHotkeyDisplay），编辑器 UI 体验一致；
 * - 作用域互不相交：本表只在 SFTP 面板持有焦点时派发（App 的 onSftpPaneKeydown /
 *   文件行 keydown），终端热键只在 xterm 持有焦点时派发，所以同一组合可同时存在于
 *   两张表而不会双触发；
 * - 与终端表不同，这里允许「裸键」：F1–F24 / Delete / Insert 这类不产生文本输入的键
 *   单独成键（F2 重命名、F5 刷新、Delete 删除本来就是裸键）；其余按键仍要求带修饰键，
 *   否则一个字母键就会吞掉文件名类型搜索。Backspace 必须带修饰键（macOS 的 Delete 键
 *   就是 Backspace，裸绑删除误伤代价不对称）。
 * - 输入控件/可编辑区内不派发（那里的按键是文本编辑）：见 isTextEditingTarget。
 * - 只读连接上改写类动作（重命名/删除/新建文件夹）不派发；刷新/上一级始终可用。
 */

import { formatHotkeyDisplay, keyComboFromEvent, sanitizeKeyCombo, type ModifierEventLike } from "./terminalHotkeys";
import { pluginStore } from "./pluginStore";

export const SFTP_HOTKEYS_KEY = "ssh-sftp-hotkeys";

export type SftpHotkeyActionId = "rename" | "delete" | "refresh" | "go-up" | "new-folder";

export interface SftpHotkeyAction {
  id: SftpHotkeyActionId;
  labelKey: string;
  /** 改写远端内容：只读连接上不派发。 */
  writes: boolean;
  apple: readonly string[];
  other: readonly string[];
}

export const SFTP_HOTKEY_ACTIONS: readonly SftpHotkeyAction[] = [
  { id: "rename", labelKey: "sftpHotkeys.actionRename", writes: true, apple: ["F2"], other: ["F2"] },
  { id: "delete", labelKey: "sftpHotkeys.actionDelete", writes: true, apple: ["Delete"], other: ["Delete"] },
  { id: "refresh", labelKey: "sftpHotkeys.actionRefresh", writes: false, apple: ["F5"], other: ["F5"] },
  { id: "go-up", labelKey: "sftpHotkeys.actionGoUp", writes: false, apple: ["Meta+Up"], other: ["Alt+Up"] },
  { id: "new-folder", labelKey: "sftpHotkeys.actionNewFolder", writes: true, apple: ["Meta+Shift+N"], other: ["Ctrl+Shift+N"] },
];

export const SFTP_HOTKEY_ACTION_IDS: readonly SftpHotkeyActionId[] = SFTP_HOTKEY_ACTIONS.map((action) => action.id);

export type SftpHotkeyBindings = Record<SftpHotkeyActionId, string[]>;

/** 允许不带修饰键的按键 token（不产生文本输入）。 */
const BARE_KEY_PATTERN = /^(F([1-9]|1[0-9]|2[0-4])|Delete|Insert)$/i;

const NAMED_TOKENS = new Map(["Up", "Down", "Left", "Right", "PageUp", "PageDown", "Home", "End", "Delete", "Insert", "Enter", "Tab", "Space", "Escape", "Backspace"].map((token) => [token.toLowerCase(), token]));

/** 保留给标准编辑/剪贴板语义的组合（SFTP 复制/粘贴、输入框编辑），不允许改绑。 */
const RESERVED_LETTERS = new Set(["A", "C", "V", "X", "Z", "Y"]);

export function isReservedSftpCombo(combo: string): boolean {
  const parts = combo.split("+");
  const token = parts[parts.length - 1] ?? "";
  const modifiers = parts.slice(0, -1);
  if (!RESERVED_LETTERS.has(token)) return false;
  // 仅 Ctrl/Meta（± Shift）+ 字母算保留；Alt 系组合不在此列。
  return modifiers.length > 0 && modifiers.every((m) => m === "Ctrl" || m === "Meta" || m === "Shift") && modifiers.some((m) => m === "Ctrl" || m === "Meta");
}

/**
 * 归一化一个组合：先走终端同款 sanitizeKeyCombo（带修饰键），失败再接受白名单裸键。
 * 保留组合返回 null。
 */
export function sanitizeSftpCombo(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let combo = sanitizeKeyCombo(trimmed);
  if (!combo && BARE_KEY_PATTERN.test(trimmed)) {
    const match = /^f(\d+)$/i.exec(trimmed);
    combo = match ? `F${match[1]}` : trimmed[0]!.toUpperCase() + trimmed.slice(1).toLowerCase();
  }
  if (!combo) return null;
  // sanitizeKeyCombo 对命名键（Up/Delete…）的大小写不归一（"cmd+up" → "Meta+up"），
  // 而事件侧生成的是规范 token，不归一则手写/导入的绑定永远匹配不上。
  const parts = combo.split("+");
  const last = parts[parts.length - 1]!;
  parts[parts.length - 1] = NAMED_TOKENS.get(last.toLowerCase()) ?? last;
  combo = parts.join("+");
  if (isReservedSftpCombo(combo)) return null;
  return combo;
}

/** 键盘事件 → 组合串；裸键同样成立（F2/Delete/F5）。 */
export function sftpComboFromEvent(event: ModifierEventLike): string | null {
  return keyComboFromEvent(event);
}

/**
 * 录制校验：事件产生的组合是否可作为 SFTP 绑定（带修饰键，或白名单裸键；非保留）。
 * 返回规范化组合或 null（编辑器据此提示「不可用」并继续等待）。
 */
export function recordableSftpCombo(event: ModifierEventLike): string | null {
  const combo = keyComboFromEvent(event);
  return combo ? sanitizeSftpCombo(combo) : null;
}

export function defaultSftpHotkeys(applePlatform: boolean): SftpHotkeyBindings {
  const bindings = {} as SftpHotkeyBindings;
  for (const action of SFTP_HOTKEY_ACTIONS) bindings[action.id] = [...(applePlatform ? action.apple : action.other)];
  return bindings;
}

/** 与终端表同语义：缺失动作回落默认（新增动作不会不可用）；显式空数组 = 用户解绑。 */
export function sanitizeSftpHotkeys(raw: unknown, applePlatform: boolean): SftpHotkeyBindings {
  const defaults = defaultSftpHotkeys(applePlatform);
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const bindings = {} as SftpHotkeyBindings;
  for (const id of SFTP_HOTKEY_ACTION_IDS) {
    const value = source[id];
    if (!Array.isArray(value)) {
      bindings[id] = defaults[id];
      continue;
    }
    const combos: string[] = [];
    for (const entry of value) {
      const combo = sanitizeSftpCombo(entry);
      if (combo && !combos.includes(combo)) combos.push(combo);
    }
    bindings[id] = combos;
  }
  return bindings;
}

export function loadSftpHotkeys(applePlatform: boolean, storage: Pick<Storage, "getItem"> = pluginStore): SftpHotkeyBindings {
  let parsed: unknown;
  try {
    const raw = storage.getItem(SFTP_HOTKEYS_KEY);
    parsed = raw == null ? undefined : JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  return sanitizeSftpHotkeys(parsed, applePlatform);
}

export function persistSftpHotkeys(bindings: SftpHotkeyBindings, storage: Pick<Storage, "setItem"> = pluginStore): void {
  try {
    storage.setItem(SFTP_HOTKEYS_KEY, JSON.stringify(bindings));
  } catch {
    // 存储不可用只失去持久化，本次会话内绑定仍生效。
  }
}

export function sftpHotkeysEqual(a: SftpHotkeyBindings, b: SftpHotkeyBindings): boolean {
  return SFTP_HOTKEY_ACTION_IDS.every((id) => a[id].length === b[id].length && a[id].every((combo, index) => combo === b[id][index]));
}

/** 组合 → 动作；同一组合被多个动作占用时按注册表顺序取靠前者（编辑器只标注冲突不拦截）。 */
export function matchSftpHotkey(bindings: SftpHotkeyBindings, combo: string): SftpHotkeyActionId | null {
  for (const action of SFTP_HOTKEY_ACTIONS) {
    if (bindings[action.id].includes(combo)) return action.id;
  }
  return null;
}

/** 面板级派发结果：重命名/删除按选择规模细分，与既有 UI 分支一一对应。 */
export type SftpHotkeyDispatch = "rename" | "delete-single" | "delete-multi" | "refresh" | "go-up" | "new-folder";

export interface SftpHotkeyContext {
  canWrite: boolean;
  connected: boolean;
  selectionCount: number;
  /** 已在列目录：刷新键不重入。 */
  loading?: boolean;
  /** 已在根目录：上一级无意义。 */
  atRoot?: boolean;
}

/**
 * 面板级派发：事件 + 绑定表 + 上下文 → 动作（null = 不接管，浏览器/终端默认行为照旧）。
 * 重命名只对单选生效（对齐资源管理器）；删除单选走单项确认、多选走批量确认。
 */
export function decideSftpHotkey(event: ModifierEventLike, bindings: SftpHotkeyBindings, context: SftpHotkeyContext): SftpHotkeyDispatch | null {
  if (!context.connected) return null;
  const combo = sftpComboFromEvent(event);
  if (!combo) return null;
  const id = matchSftpHotkey(bindings, combo);
  if (!id) return null;
  const action = SFTP_HOTKEY_ACTIONS.find((candidate) => candidate.id === id)!;
  if (action.writes && !context.canWrite) return null;
  switch (id) {
    case "rename":
      return context.selectionCount === 1 ? "rename" : null;
    case "delete":
      if (context.selectionCount <= 0) return null;
      return context.selectionCount === 1 ? "delete-single" : "delete-multi";
    case "refresh":
      return context.loading ? null : "refresh";
    case "go-up":
      return context.atRoot ? null : "go-up";
    case "new-folder":
      return "new-folder";
  }
}

/**
 * 文件行级派发（行持有焦点时）：重命名/删除作用于该行本身，不依赖选择集——保持
 * 既有行为；其余动作返回 null 让事件冒泡到面板级处理器。
 */
export function decideSftpRowHotkey(event: ModifierEventLike, bindings: SftpHotkeyBindings, canWrite: boolean): "rename" | "delete" | null {
  if (!canWrite) return null;
  const combo = sftpComboFromEvent(event);
  if (!combo) return null;
  const id = matchSftpHotkey(bindings, combo);
  return id === "rename" || id === "delete" ? id : null;
}

/** 目标是否为文本编辑上下文（输入框/下拉/可编辑区）：这类场景快捷键让位给文本编辑。 */
export function isTextEditingTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  return target.isContentEditable || Boolean(target.closest("[contenteditable='true']"));
}

export function formatSftpHotkey(combo: string, applePlatform: boolean): string {
  return formatHotkeyDisplay(combo, applePlatform);
}
