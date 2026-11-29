// 工作台外终端（容器 PTY / 容器日志流）的宿主外观快照。
//
// App 已把宿主底色、前景与配色方案合成结果写到 documentElement 的
// `--ssh-terminal-background`（含 backgroundSource 策略），这里读回已解析值，
// 再经同一个 `applySchemeToTerminalTheme` 叠加用户方案——与工作台终端
// createTerminal 走同一条合成链，容器终端不会出现「第二套主题/字号」。
// 纯读取，不做持久化；宿主未下发时回落 DBX 规范板与默认字体。

import {
  DBX_APPEARANCE_PALETTES,
  DEFAULT_TERMINAL_FONT_FAMILY,
  DEFAULT_TERMINAL_FONT_SIZE,
} from "./appearance";
import {
  applySchemeToTerminalTheme,
  baseHostTerminalTheme,
  loadTerminalAppearance,
  terminalOptionPatch,
  type TerminalOptionPatch,
} from "./terminalAppearance";
import {
  loadTerminalBehavior,
  terminalBehaviorOptionPatch,
  type TerminalBehaviorOptionPatch,
} from "./terminalBehavior";
import { loadTerminalFontOverride } from "./terminalFont";
import type { TerminalThemeLike } from "./terminalScheme";

function rootColor(name: string): string {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return "";
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** 当前宿主明暗（App 写入 `.dark` class / dataset.theme）。 */
export function currentHostColorScheme(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

/** 生效中的 xterm 主题：宿主基底（底色净化 + ANSI）→ 用户配色方案。 */
export function currentHostTerminalTheme(): TerminalThemeLike {
  const scheme = currentHostColorScheme();
  const palette = DBX_APPEARANCE_PALETTES[scheme];
  const stored = loadTerminalAppearance();
  const base = baseHostTerminalTheme(
    {
      background: rootColor("--ssh-terminal-background") || palette.background,
      foreground: rootColor("--foreground") || palette.foreground,
    },
    scheme,
  );
  return applySchemeToTerminalTheme(base, stored.settings, stored.customSchemes, scheme);
}

/** 「用户设置优先、未设置跟随宿主」的字体合成（同工作台终端）。 */
export function currentHostTerminalFont(): { fontFamily: string; fontSize: number } {
  const override = loadTerminalFontOverride();
  return {
    fontFamily: override.fontFamily || rootColor("--terminal-font-family") || DEFAULT_TERMINAL_FONT_FAMILY,
    fontSize: override.fontSize ?? DEFAULT_TERMINAL_FONT_SIZE,
  };
}

export interface HostTerminalOptions {
  patch: TerminalOptionPatch;
  behavior: TerminalBehaviorOptionPatch;
  font: { fontFamily: string; fontSize: number };
  theme: TerminalThemeLike;
}

/** 一次取齐新建 xterm 所需的全部外观/行为选项。 */
export function currentHostTerminalOptions(): HostTerminalOptions {
  return {
    patch: terminalOptionPatch(loadTerminalAppearance().settings),
    behavior: terminalBehaviorOptionPatch(loadTerminalBehavior()),
    font: currentHostTerminalFont(),
    theme: currentHostTerminalTheme(),
  };
}
