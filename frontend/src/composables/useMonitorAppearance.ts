// 监控面板独立根应用的外观、语言与插件字体同步组合式。
//
// MonitorPanel 由 main.ts 作为独立根组件挂载（不经 App.vue），因此自行承担：
// 1. 宿主 locale / appearance / theme 通道订阅；
// 2. 插件字体设置（ssh-terminal-font-family / ssh-terminal-font-size）首读、
//    进程内总线监听与跨 webview 轮询同步（useAppearanceCrossSurfaceSync）；
// 3. 将合成后的根字号（rem 基准）与字体族写到 documentElement，并在卸载时复原。

import { computed, onBeforeUnmount, ref } from "vue";
import {
  applyAppearanceColorVars,
  subscribeHostEnvironment,
} from "../../../shared/frontend/hostThemeRuntime";
import type { KvBacking } from "../../../shared/frontend/pluginStorage";
import {
  DBX_POPOVER,
  DEFAULT_TERMINAL_FONT_SIZE,
  resolveAppearance,
  type DbxPluginAppearanceInput,
} from "../lib/appearance";
import { createCrossSurfaceStorageReader, subscribeStorageEvents } from "../lib/appearanceSync";
import { isDbxPluginTheme, onHostThemeChange, themeToAppearance } from "../lib/hostTheme";
import { resolveMonitorFontVars } from "../lib/monitorTypography";
import { loadTerminalAppearance } from "../lib/terminalAppearance";
import { subscribeTerminalAppearanceBus } from "../lib/terminalAppearanceBus";
import { loadTerminalFontOverride, type TerminalFontOverride } from "../lib/terminalFont";
import { useAppearanceCrossSurfaceSync } from "./useAppearanceCrossSurfaceSync";

export function useMonitorAppearance(options: {
  api: typeof window.dbxPlugin;
  storage: KvBacking;
}) {
  const { api, storage } = options;
  const locale = ref(api?.locale || "zh-CN");
  const hostFontSize = ref(DEFAULT_TERMINAL_FONT_SIZE);
  const fontOverride = ref<TerminalFontOverride>(loadTerminalFontOverride(storage));

  const savedRootFontSize = typeof document !== "undefined" ? document.documentElement.style.fontSize : "";
  const savedUiFont = typeof document !== "undefined" ? document.documentElement.style.getPropertyValue("--ui-font-family") : "";
  const savedTermFont = typeof document !== "undefined" ? document.documentElement.style.getPropertyValue("--terminal-font-family") : "";

  function applyTypography(): void {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const vars = resolveMonitorFontVars(fontOverride.value, hostFontSize.value);
    root.style.fontSize = `${vars.rootFontSizePx}px`;
    if (vars.uiFontFamily) root.style.setProperty("--ui-font-family", vars.uiFontFamily);
    else root.style.removeProperty("--ui-font-family");
    if (vars.monoFontFamily) root.style.setProperty("--terminal-font-family", vars.monoFontFamily);
    else root.style.removeProperty("--terminal-font-family");
  }

  function applyHostAppearance(next: DbxPluginAppearanceInput): void {
    const resolved = resolveAppearance(next);
    hostFontSize.value = resolved.terminal.fontSize;
    if (typeof document !== "undefined") {
      const root = document.documentElement;
      root.dataset.theme = resolved.colorScheme;
      root.style.colorScheme = resolved.colorScheme;
      applyAppearanceColorVars(root, resolved.colors);
      root.style.setProperty("--popover", DBX_POPOVER[resolved.colorScheme]);
    }
    applyTypography();
  }

  applyTypography();
  if (api?.appearance) applyHostAppearance(api.appearance);
  else if (isDbxPluginTheme(api?.theme)) applyHostAppearance(themeToAppearance(api.theme));

  if (api?.ready && typeof api.ready.then === "function") {
    void api.ready.then(() => {
      if (api.locale) locale.value = api.locale;
      if (api.appearance) applyHostAppearance(api.appearance);
      else if (isDbxPluginTheme(api.theme)) applyHostAppearance(themeToAppearance(api.theme));
    }).catch(() => undefined);
  }

  const unsubscribeEnv = api
    ? subscribeHostEnvironment<DbxPluginAppearance, DbxPluginTheme>(
        api,
        {
          onLocale: (nextLocale) => {
            if (nextLocale) locale.value = nextLocale;
          },
          onAppearance: applyHostAppearance,
          onTheme: (theme) => applyHostAppearance(themeToAppearance(theme)),
        },
        { themeChannel: onHostThemeChange },
      )
    : () => {};

  const unsubscribeBus = subscribeTerminalAppearanceBus(() => {
    fontOverride.value = loadTerminalFontOverride(storage);
    applyTypography();
  });

  useAppearanceCrossSurfaceSync({
    reader: createCrossSurfaceStorageReader(),
    subscribe: subscribeStorageEvents,
    currentAppearance: () => loadTerminalAppearance(storage),
    currentFont: () => fontOverride.value,
    adopt: (decision) => {
      if (decision.font) {
        fontOverride.value = decision.font;
        applyTypography();
      }
    },
  });

  const panelStyle = computed(() => {
    const vars = resolveMonitorFontVars(fontOverride.value, hostFontSize.value);
    return {
      fontSize: "0.75rem",
      fontFamily: vars.uiFontFamily ?? "var(--ui-font-family)",
    };
  });

  onBeforeUnmount(() => {
    unsubscribeEnv();
    unsubscribeBus();
    if (typeof document !== "undefined") {
      const root = document.documentElement;
      root.style.fontSize = savedRootFontSize;
      if (savedUiFont) root.style.setProperty("--ui-font-family", savedUiFont);
      else root.style.removeProperty("--ui-font-family");
      if (savedTermFont) root.style.setProperty("--terminal-font-family", savedTermFont);
      else root.style.removeProperty("--terminal-font-family");
    }
  });

  return { locale, fontOverride, panelStyle };
}
