// @vitest-environment happy-dom
// 工作台外终端的外观快照：宿主 CSS 变量读取、配色方案叠加、字体覆盖优先级、
// 行为选项一次取齐。容器 PTY 与日志流都依赖这一层，保证与工作台终端同链。
import { afterEach, describe, expect, it } from "vitest";
import {
  currentHostColorScheme,
  currentHostTerminalFont,
  currentHostTerminalOptions,
  currentHostTerminalTheme,
} from "./terminalHostTheme";
import { defaultTerminalAppearanceState, persistTerminalAppearance, TERMINAL_APPEARANCE_KEY } from "./terminalAppearance";
import { pluginStore } from "./pluginStore";
import { TERMINAL_FONT_FAMILY_KEY, TERMINAL_FONT_SIZE_KEY } from "./terminalFont";

function resetDom(): void {
  document.documentElement.className = "";
  document.documentElement.removeAttribute("style");
  pluginStore.removeItem(TERMINAL_APPEARANCE_KEY);
  pluginStore.removeItem(TERMINAL_FONT_FAMILY_KEY);
  pluginStore.removeItem(TERMINAL_FONT_SIZE_KEY);
}

afterEach(resetDom);

describe("currentHostTerminalTheme", () => {
  it("falls back to the DBX dark palette when the host has not published colors", () => {
    document.documentElement.classList.add("dark");
    const theme = currentHostTerminalTheme();
    expect(theme.background).toBe("rgb(19 20 22)");
    expect(theme.foreground).toBe("rgb(215 215 219)");
    expect(theme.black).toBe("#1f2937");
  });

  it("overlays the stored custom scheme on the host base", () => {
    document.documentElement.classList.add("dark");
    const state = defaultTerminalAppearanceState();
    persistTerminalAppearance({
      ...state,
      settings: { ...state.settings, schemeSource: "custom", darkSchemeId: "dracula", backgroundSource: "scheme" },
    });
    const theme = currentHostTerminalTheme();
    expect(theme.background).toBe("#1e1f29");
    expect(theme.foreground).toBe("#f8f8f2");
  });

  it("uses the light palette with a light selection when the host is light", () => {
    const theme = currentHostTerminalTheme();
    expect(currentHostColorScheme()).toBe("light");
    expect(theme.background).toBe("rgb(255 255 255)");
    expect(theme.selectionBackground).toBe("#93b4e088");
  });
});

describe("currentHostTerminalFont", () => {
  it("defaults to the workbench font and size", () => {
    expect(currentHostTerminalFont()).toEqual({
      fontFamily: "'JetBrains Mono', 'Cascadia Mono', Consolas, monospace",
      fontSize: 13,
    });
  });

  it("prefers the persisted per-user override", () => {
    pluginStore.setItem(TERMINAL_FONT_FAMILY_KEY, "Iosevka");
    pluginStore.setItem(TERMINAL_FONT_SIZE_KEY, "16");
    expect(currentHostTerminalFont()).toEqual({ fontFamily: "Iosevka", fontSize: 16 });
  });
});

describe("currentHostTerminalOptions", () => {
  it("bundles appearance, font and behavior options", () => {
    document.documentElement.classList.add("dark");
    const options = currentHostTerminalOptions();
    expect(options.font.fontSize).toBe(13);
    expect(options.theme.background).toBe("rgb(19 20 22)");
    expect(options.patch.cursorStyle).toBe("bar");
    expect(options.behavior.scrollback).toBeGreaterThan(0);
    expect(options.behavior.wordSeparator.length).toBeGreaterThan(0);
  });
});
