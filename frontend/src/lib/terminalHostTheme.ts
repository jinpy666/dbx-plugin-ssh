// 工作台外终端（容器 PTY / 容器日志流）的宿主外观与插件偏好合成。
//
// 统一从宿主根节点（data-theme / data-dbx-theme / --color-* / --background）
// 与 pluginStore（配色方案 / 字体覆盖 / 行为设置）合成生效的 xterm 选项，
// 并提供 `subscribeHostTerminalAppearance` 订阅宿主切主题及插件终端设置变更，
// 让容器终端与容器日志流无需重开即可实时跟随 DBX 主题和插件终端配色/字号。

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
  terminalPaddingVars,
  type TerminalAppearanceSettings,
  type TerminalOptionPatch,
} from "./terminalAppearance";
import { subscribeTerminalAppearanceBus } from "./terminalAppearanceBus";
import {
  loadTerminalBehavior,
  terminalBehaviorOptionPatch,
  type TerminalBehaviorOptionPatch,
} from "./terminalBehavior";
import { loadTerminalFontOverride } from "./terminalFont";
import type { TerminalThemeLike } from "./terminalScheme";

interface HostPluginRuntimeLike {
  appearance?: {
    colorScheme?: unknown;
    colors?: { background?: unknown; foreground?: unknown };
    terminal?: { fontFamily?: unknown; fontSize?: unknown };
  };
  theme?: {
    appearance?: unknown;
    tokens?: Record<string, unknown>;
  };
  onAppearanceChange?(listener: (appearance: unknown) => void): () => void;
}

function hostPluginApi(): HostPluginRuntimeLike | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { dbxPlugin?: HostPluginRuntimeLike }).dbxPlugin;
}

function usableCssToken(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || /^var\s*\(/i.test(trimmed)) return "";
  return trimmed;
}

function inlineRootToken(name: string): string {
  if (typeof document === "undefined") return "";
  return usableCssToken(document.documentElement.style.getPropertyValue(name));
}

function computedRootToken(name: string): string {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return "";
  return usableCssToken(getComputedStyle(document.documentElement).getPropertyValue(name));
}

function normalizeSchemeTag(value: unknown): "light" | "dark" | null {
  return value === "light" || value === "dark" ? value : null;
}

/**
 * 当前宿主明暗：兼容插件 `data-theme`、宿主 SDK `data-dbx-theme`、显式 `.light`/`.dark`
 * 类名、内联 `color-scheme` 与桥对象快照；均未声明时回落规范默认 `dark`（与 style.css
 * `:root` 及 `resolveAppearance` 口径一致）。
 */
export function currentHostColorScheme(): "light" | "dark" {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    const byData = normalizeSchemeTag(root.dataset.theme) ?? normalizeSchemeTag(root.dataset.dbxTheme);
    if (byData) return byData;
    if (root.classList.contains("light")) return "light";
    if (root.classList.contains("dark")) return "dark";
    const byStyle = normalizeSchemeTag(root.style.colorScheme.trim());
    if (byStyle) return byStyle;
  }
  const api = hostPluginApi();
  return (
    normalizeSchemeTag(api?.appearance?.colorScheme) ??
    normalizeSchemeTag(api?.theme?.appearance) ??
    "dark"
  );
}

/** 生效中的 xterm 主题：宿主基底（底色净化 + ANSI）→ 用户配色方案。 */
export function currentHostTerminalTheme(): TerminalThemeLike {
  const scheme = currentHostColorScheme();
  const palette = DBX_APPEARANCE_PALETTES[scheme];
  const api = hostPluginApi();
  const background =
    inlineRootToken("--color-background") ||
    inlineRootToken("--background") ||
    usableCssToken(api?.appearance?.colors?.background) ||
    usableCssToken(api?.theme?.tokens?.["--color-background"]) ||
    computedRootToken("--color-background") ||
    computedRootToken("--background") ||
    palette.background;
  const foreground =
    inlineRootToken("--color-foreground") ||
    inlineRootToken("--foreground") ||
    usableCssToken(api?.appearance?.colors?.foreground) ||
    usableCssToken(api?.theme?.tokens?.["--color-foreground"]) ||
    computedRootToken("--color-foreground") ||
    computedRootToken("--foreground") ||
    palette.foreground;
  const stored = loadTerminalAppearance();
  const base = baseHostTerminalTheme({ background, foreground }, scheme);
  return applySchemeToTerminalTheme(base, stored.settings, stored.customSchemes, scheme);
}

/** 「用户设置优先、未设置跟随宿主」的字体合成（同工作台终端）。 */
export function currentHostTerminalFont(): { fontFamily: string; fontSize: number } {
  const override = loadTerminalFontOverride();
  const api = hostPluginApi();
  const hostFamily =
    inlineRootToken("--font-mono") ||
    inlineRootToken("--terminal-font-family") ||
    usableCssToken(api?.appearance?.terminal?.fontFamily) ||
    usableCssToken(api?.theme?.tokens?.["--font-mono"]) ||
    computedRootToken("--terminal-font-family") ||
    DEFAULT_TERMINAL_FONT_FAMILY;
  const rawHostSize = api?.appearance?.terminal?.fontSize;
  const hostSize =
    typeof rawHostSize === "number" && Number.isFinite(rawHostSize) && rawHostSize > 0
      ? rawHostSize
      : DEFAULT_TERMINAL_FONT_SIZE;
  return {
    fontFamily: override.fontFamily || hostFamily,
    fontSize: override.fontSize ?? hostSize,
  };
}

export interface HostTerminalOptions {
  settings: TerminalAppearanceSettings;
  patch: TerminalOptionPatch;
  behavior: TerminalBehaviorOptionPatch;
  font: { fontFamily: string; fontSize: number };
  theme: TerminalThemeLike;
}

/** 一次取齐新建/刷新 xterm 所需的全部外观与行为选项。 */
export function currentHostTerminalOptions(): HostTerminalOptions {
  const stored = loadTerminalAppearance();
  return {
    settings: stored.settings,
    patch: terminalOptionPatch(stored.settings),
    behavior: terminalBehaviorOptionPatch(loadTerminalBehavior()),
    font: currentHostTerminalFont(),
    theme: currentHostTerminalTheme(),
  };
}

/**
 * 将生效底色与内边距变量写到终端宿主节点：即便工作台尚未打开 SSH 会话（如本地
 * Docker 浮窗），容器终端和日志视口的底色/padding 环带也能与 xterm 主题严格一致。
 */
export function applyHostTerminalSurfaceVars(
  element: HTMLElement | null | undefined,
  options: Pick<HostTerminalOptions, "theme" | "settings">,
): void {
  if (!element) return;
  element.style.setProperty("--ssh-terminal-background", options.theme.background);
  const padding = terminalPaddingVars(options.settings);
  const entries: Array<[string, string | null]> = [
    ["--ssh-terminal-padding-left", padding.left],
    ["--ssh-terminal-padding-right", padding.right],
    ["--ssh-terminal-padding-top", padding.top],
    ["--ssh-terminal-padding-bottom", padding.bottom],
  ];
  for (const [name, value] of entries) {
    if (value === null) element.style.removeProperty(name);
    else element.style.setProperty(name, value);
  }
}

/**
 * 订阅宿主主题切换（data-dbx-theme / data-theme / style / env 事件 / appearance
 * 回调）与插件内终端外观/字体/行为设置变更，同一微任务内自动合并去抖。
 */
export function subscribeHostTerminalAppearance(listener: () => void): () => void {
  let disposed = false;
  let queued = false;
  const schedule = () => {
    if (disposed || queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!disposed) listener();
    });
  };

  const unsubs: Array<() => void> = [subscribeTerminalAppearanceBus(schedule)];

  if (typeof document !== "undefined") {
    if (typeof MutationObserver === "function") {
      const observer = new MutationObserver(schedule);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "style", "data-theme", "data-dbx-theme"],
      });
      unsubs.push(() => observer.disconnect());
    }
    document.addEventListener("dbx-plugin-env", schedule);
    unsubs.push(() => document.removeEventListener("dbx-plugin-env", schedule));
  }

  if (typeof window !== "undefined") {
    window.addEventListener("storage", schedule);
    unsubs.push(() => window.removeEventListener("storage", schedule));
  }

  const api = hostPluginApi();
  if (typeof api?.onAppearanceChange === "function") {
    const off = api.onAppearanceChange(() => schedule());
    if (typeof off === "function") unsubs.push(off);
  }

  return () => {
    disposed = true;
    for (const off of unsubs.splice(0)) off();
  };
}
