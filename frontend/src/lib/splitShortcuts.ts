// 分屏窗格快捷键纯解析：Alt+1 主终端，Alt+2..9 第 1..8 个副屏，
// Alt+方向键切窗格，Alt+W 关闭当前副屏，Alt+M 最大化/还原当前副屏。
export type SplitShortcut =
  | { type: "focus-index"; index: number }
  | { type: "focus-direction"; direction: "left" | "right" | "up" | "down" }
  | { type: "close-pane" }
  | { type: "toggle-maximize" };

const DIRECTION_BY_KEY: Record<string, "left" | "right" | "up" | "down"> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

export function matchSplitShortcut(
  key: string,
  modifiers: { altKey: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
  code = "",
): SplitShortcut | null {
  if (!modifiers.altKey || modifiers.ctrlKey || modifiers.metaKey) return null;
  // macOS 上 Option+数字/字母的 event.key 会变成特殊字符（如 Option+2 → ™），回退用物理键位 code。
  const digit = /^[1-9]$/.test(key) ? key : /^Digit([1-9])$/.exec(code)?.[1];
  if (digit) return { type: "focus-index", index: Number(digit) - 1 };
  const direction = DIRECTION_BY_KEY[key] ?? DIRECTION_BY_KEY[code];
  if (direction) return { type: "focus-direction", direction };
  const lower = key.toLowerCase();
  const physical = /^Key([WM])$/.exec(code)?.[1]?.toLowerCase();
  if (lower === "w" || physical === "w") return { type: "close-pane" };
  if (lower === "m" || physical === "m") return { type: "toggle-maximize" };
  return null;
}