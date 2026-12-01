// 监控面板字号与字体族合成纯逻辑。
//
// 根因背景：style.css 将 `:root` 设为 `font-size: 12px`，而监控面板及其全部子组件
// （MonitorPanel / MonitorCard / monitorPanel.css / 抽屉 / 弹窗）均按 16px 基准
// 书写 rem（0.9375rem=15px、0.8125rem=13px、0.75rem=12px、0.6875rem=11px），
// 导致默认字号整体缩水 25%（正文跌至 8.25px–9px），且不随插件字体设置变化。
//
// 合成策略：
// - 以插件默认终端字号（13px）对应监控面板设计网格 16px 根字号；用户调整插件字号
//   （或宿主下发不同基准字号）时按 `fontSize * 16 / 13` 等比缩放 `:root` 的 `rem`
//   基准，使面板标题、卡片正文、徽标及 rem 网格列宽同步缩放而不撑破布局。
// - 用户显式配置了插件字体族（`ssh-terminal-font-family`）时覆盖面板字体链并补齐
//   CJK 回退；未配置（跟随宿主）时保持宿主 `--font-sans` / `--font-mono` 令牌链。

import { DEFAULT_TERMINAL_FONT_SIZE } from "./appearance";
import type { TerminalFontOverride } from "./terminalFont";
import { clampFontSize } from "./terminalZoom";

export const MONITOR_BASE_REM_PX = 16;
export const MONITOR_BASE_FONT_SIZE = DEFAULT_TERMINAL_FONT_SIZE;

const CJK_UI_FALLBACK = '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';

/** 插件生效字号（px）→ 监控面板根 `rem` 基准像素值（默认 13 → 16px）。 */
export function monitorRootFontSizePx(terminalFontSize: number): number {
  const safe = Number.isFinite(terminalFontSize)
    ? clampFontSize(terminalFontSize, 0)
    : MONITOR_BASE_FONT_SIZE;
  return Math.round(((safe * MONITOR_BASE_REM_PX) / MONITOR_BASE_FONT_SIZE) * 100) / 100;
}

/**
 * 插件字体覆盖态 → 监控面板生效字体变量（null = 移除内联覆盖，回归宿主令牌桥）。
 */
export function resolveMonitorFontVars(
  override: TerminalFontOverride,
  hostFontSize: number = MONITOR_BASE_FONT_SIZE,
): {
  effectiveFontSize: number;
  rootFontSizePx: number;
  uiFontFamily: string | null;
  monoFontFamily: string | null;
} {
  const effectiveFontSize = override.fontSize ?? (
    Number.isFinite(hostFontSize) && hostFontSize > 0 ? hostFontSize : MONITOR_BASE_FONT_SIZE
  );
  const family = override.fontFamily?.trim() || null;
  const uiFontFamily = family
    ? (/pingfang|yahei|noto\s+sans\s+cjk/i.test(family) ? family : `${family}, ${CJK_UI_FALLBACK}`)
    : null;
  return {
    effectiveFontSize,
    rootFontSizePx: monitorRootFontSizePx(effectiveFontSize),
    uiFontFamily,
    monoFontFamily: family,
  };
}
