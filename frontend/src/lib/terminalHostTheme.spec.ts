// @vitest-environment happy-dom
// 工作台外终端的外观快照：宿主 data-dbx-theme / data-theme / --color-* 读取、
// 配色方案叠加、字体覆盖优先级、表面 CSS 变量同步，以及实时变更订阅。
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyHostTerminalSurfaceVars,
  currentHostColorScheme,
  currentHostTerminalFont,
  currentHostTerminalOptions,
  currentHostTerminalTheme,
  subscribeHostTerminalAppearance,
} from "./terminalHostTheme";
import { defaultTerminalAppearanceState, persistTerminalAppearance, TERMINAL_APPEARANCE_KEY } from "./terminalAppearance";
import { pluginStore } from "./pluginStore";
import {
  persistTerminalFontFamily,
  persistTerminalFontSize,
  TERMINAL_FONT_FAMILY_KEY,
  TERMINAL_FONT_SIZE_KEY,
} from "./terminalFont";

function resetDom(): void {
  document.documentElement.className = "";
  document.documentElement.removeAttribute("style");
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-dbx-theme");
  pluginStore.removeItem(TERMINAL_APPEARANCE_KEY);
  pluginStore.removeItem(TERMINAL_FONT_FAMILY_KEY);
  pluginStore.removeItem(TERMINAL_FONT_SIZE_KEY);
  vi.unstubAllGlobals();
}

afterEach(resetDom);

describe("currentHostColorScheme", () => {
  it("defaults to dark when neither host nor plugin theme attributes are present", () => {
    expect(currentHostColorScheme()).toBe("dark");
  });

  it("follows DBX host SDK data-dbx-theme and plugin data-theme attributes", () => {
    document.documentElement.dataset.dbxTheme = "light";
    expect(currentHostColorScheme()).toBe("light");

    document.documentElement.dataset.dbxTheme = "dark";
    expect(currentHostColorScheme()).toBe("dark");

    document.documentElement.dataset.theme = "light";
    expect(currentHostColorScheme()).toBe("light");
  });
});

describe("currentHostTerminalTheme", () => {
  it("falls back to the DBX dark palette when the host has not published colors", () => {
    const theme = currentHostTerminalTheme();
    expect(theme.background).toBe("rgb(19 20 22)");
    expect(theme.foreground).toBe("rgb(215 215 219)");
    expect(theme.black).toBe("#1f2937");
  });

  it("overlays the stored dark custom scheme without requiring a .dark class", () => {
    document.documentElement.dataset.dbxTheme = "dark";
    const state = defaultTerminalAppearanceState();
    persistTerminalAppearance({
      ...state,
      settings: { ...state.settings, schemeSource: "custom", darkSchemeId: "dracula", backgroundSource: "scheme" },
    });
    const theme = currentHostTerminalTheme();
    expect(theme.background).toBe("#1e1f29");
    expect(theme.foreground).toBe("#f8f8f2");
  });

  it("uses the light palette and light custom slot when data-dbx-theme is light", () => {
    document.documentElement.dataset.dbxTheme = "light";
    const theme = currentHostTerminalTheme();
    expect(currentHostColorScheme()).toBe("light");
    expect(theme.background).toBe("rgb(255 255 255)");
    expect(theme.selectionBackground).toBe("#93b4e088");
  });

  it("reads host inline --color-background tokens and keeps host bg when backgroundSource=host", () => {
    document.documentElement.dataset.dbxTheme = "dark";
    document.documentElement.style.setProperty("--color-background", "#181a1f");
    document.documentElement.style.setProperty("--color-foreground", "#e5e7eb");
    const state = defaultTerminalAppearanceState();
    persistTerminalAppearance({
      ...state,
      settings: { ...state.settings, schemeSource: "custom", darkSchemeId: "dracula", backgroundSource: "host" },
    });
    const theme = currentHostTerminalTheme();
    expect(theme.background).toBe("#181a1f");
    expect(theme.foreground).toBe("#e5e7eb");
    // ANSI 色板仍来自 dracula 方案。
    expect(theme.red).toBe("#ff5555");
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

describe("currentHostTerminalOptions & subscribeHostTerminalAppearance", () => {
  it("bundles appearance, font, behavior and surface CSS variables", () => {
    const options = currentHostTerminalOptions();
    expect(options.font.fontSize).toBe(13);
    expect(options.theme.background).toBe("rgb(19 20 22)");
    expect(options.patch.cursorStyle).toBe("bar");
    expect(options.behavior.scrollback).toBeGreaterThan(0);

    const el = document.createElement("div");
    applyHostTerminalSurfaceVars(el, options);
    expect(el.style.getPropertyValue("--ssh-terminal-background")).toBe("rgb(19 20 22)");
  });

  it("notifies subscribers on both plugin scheme/font writes and DBX host theme switches", async () => {
    let hits = 0;
    const stop = subscribeHostTerminalAppearance(() => {
      hits += 1;
    });

    const state = defaultTerminalAppearanceState();
    persistTerminalAppearance({
      ...state,
      settings: { ...state.settings, schemeSource: "custom", darkSchemeId: "dracula" },
    });
    await Promise.resolve();
    expect(hits).toBe(1);

    persistTerminalFontSize(15);
    persistTerminalFontFamily("Fira Code");
    await Promise.resolve();
    expect(hits).toBe(2);

    document.documentElement.setAttribute("data-dbx-theme", "light");
    await Promise.resolve();
    await Promise.resolve();
    expect(hits).toBe(3);

    stop();
    persistTerminalFontSize(17);
    await Promise.resolve();
    expect(hits).toBe(3);
  });
});
