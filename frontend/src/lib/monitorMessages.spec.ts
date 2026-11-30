// 监控面板文案（计划 §4-B6）：七 locale 的 monitor 命名空间键集/占位符/非空
// 校验。键集全等由 workbench.spec 的全表对比兜底，这里聚焦 monitor.* 子集的
// 语义契约：en 为基准的 29 键在其余六语逐一在场、无空串、无占位符漂移，
// 并抽查关键徽标键在各语都不是键名本身（防漏译渲染成原始键）。
import { describe, expect, it } from "vitest";
import { MONITOR_FILTER_KEYS } from "../composables/useMonitorGrouping";
import { workbenchMessage, workbenchMessageTable, type WorkbenchLocale } from "./i18n";

const LOCALES: WorkbenchLocale[] = ["en", "es", "it", "ja", "pt-BR", "zh-CN", "zh-TW"];

/** en 基准键清单（计划 §4-B6 明细）：新增/删除键必须同步此处与其余六语。 */
const MONITOR_KEYS = [
  "monitor.title",
  "monitor.privacy",
  "monitor.privacyHint",
  "monitor.refresh",
  "monitor.filterAll",
  "monitor.filterLive",
  "monitor.filterIssues",
  "monitor.badgeConnecting",
  "monitor.badgeLive",
  "monitor.badgeFailed",
  "monitor.badgeUnsupported",
  "monitor.badgeStopped",
  "monitor.addWatch",
  "monitor.removeWatch",
  "monitor.openTerminal",
  "monitor.retry",
  "monitor.details",
  "monitor.detailsLoad",
  "monitor.detailsUptime",
  "monitor.detailsDisks",
  "monitor.detailsUsers",
  "monitor.sessionClosed",
  "monitor.close",
  "monitor.pollStopped",
  "monitor.emptyGroup",
  "monitor.noServers",
  "monitor.groupAll",
  "monitor.groupColor",
  "monitor.groupDelete",
  "monitor.groupManage",
  "monitor.groupName",
  "monitor.groupNew",
  "monitor.taskLimit",
  "monitor.cpu",
  "monitor.memory",
  "monitor.network",
  // 卡片检索（监控面板搜索批）：七语齐全由下面的键集/占位符断言兜底。
  "monitor.searchPlaceholder",
  "monitor.searchClear",
  // #327 多选分屏打开 / 批量开终端跳过提示 / 摘要（monitor-split-group 增量表）。
  "monitor.summary",
  "monitor.bulkTerminalsSkipped",
  "monitor.bulkOpenSplit",
  "monitor.bulkOpenSplitHint",
  "monitor.bulkSplitLimit",
  "monitor.bulkSplitOpening",
  "monitor.searchNoMatch",
  // V2 多选/对比/阈值/批量（DESIGN_MONITOR_PANEL §12）。
  "monitor.selectHint",
  "monitor.selectGroup",
  "monitor.selectedCount",
  "monitor.selectAllVisible",
  "monitor.clearSelection",
  "monitor.bulkWatchOn",
  "monitor.bulkWatchOff",
  "monitor.bulkOpenTerminals",
  "monitor.bulkConfirmOpen",
  "monitor.bulkWatchResultOn",
  "monitor.bulkWatchResultOff",
  "monitor.bulkWatchFailed",
  "monitor.compare",
  "monitor.compareHint",
  "monitor.compareTitle",
  "monitor.compareEmpty",
  "monitor.compareHost",
  "monitor.compareState",
  "monitor.compareLocate",
  "monitor.compareNetDown",
  "monitor.compareNetUp",
  "monitor.compareLoad",
  "monitor.compareDisk",
  "monitor.compareUptime",
  "monitor.compareMetricCpu",
  "monitor.compareMetricMem",
  "monitor.compareMetricNet",
  "monitor.thresholds",
  "monitor.thresholdCpu",
  "monitor.thresholdMem",
  "monitor.thresholdDisk",
  "monitor.thresholdReset",
  "monitor.healthWarn",
  "monitor.healthCritical",
  "monitor.healthStateFailed",
  "monitor.healthStateUnsupported",
  "monitor.healthMetricCritical",
  "monitor.healthMetricWarn",
  "monitor.sendToHost",
  // V2 跨主机互传（DESIGN_MONITOR_PANEL §13）。
  "monitor.transfer",
  "monitor.transferTitle",
  "monitor.transferSource",
  "monitor.transferSourcePath",
  "monitor.transferSourceHint",
  "monitor.transferTarget",
  "monitor.transferTargetDir",
  "monitor.transferTargetHint",
  "monitor.transferLoading",
  "monitor.transferOverwrite",
  "monitor.transferSubmit",
  "monitor.transferSubmitConfirm",
  "monitor.transferSize",
  "monitor.transferDirSizeHint",
  "monitor.transferLargeConfirm",
  "monitor.transferDirConfirm",
  "monitor.transferStartFailed",
  "monitor.transferCancelFailed",
  "monitor.transferCenter",
  "monitor.transferEmpty",
  "monitor.transferActive",
  "monitor.transferFinished",
  "monitor.transferFileHistory",
  "monitor.transferUpload",
  "monitor.transferDownload",
  "monitor.transferRetry",
  "monitor.transferSourceRequired",
  "monitor.transferSourcePathRequired",
  "monitor.transferTargetRequired",
  "monitor.transferTargetDirRequired",
  "monitor.transferSameHost",
  "monitor.transferAbsolutePath",
  "monitor.transferRelativeSegments",
  "monitor.transferStatusQueued",
  "monitor.transferStatusRunning",
  "monitor.transferStatusCompleted",
  "monitor.transferStatusFailed",
  "monitor.transferStatusCancelled",
  "monitor.transferStatusCancelling",
  "monitor.transferStatusUnknown",
  // V2 批量执行（DESIGN_MONITOR_PANEL §14）。
  "monitor.bulkExec",
  "monitor.bulkExecTitle",
  "monitor.bulkExecRemoveTarget",
  "monitor.bulkExecPlaceholder",
  "monitor.bulkExecTooLong",
  "monitor.bulkExecSafetyHint",
  "monitor.bulkExecConfirm",
  "monitor.bulkExecSummary",
  "monitor.bulkExecStopped",
  "monitor.bulkExecFailed",
  "monitor.bulkExecExit",
  "monitor.bulkExecTruncated",
  "monitor.bulkExecRun",
  "monitor.bulkExecRunning",
] as const;

describe("monitor panel messages", () => {
  it("declares every monitor key in all seven locales", () => {
    for (const locale of LOCALES) {
      const table = workbenchMessageTable(locale);
      const monitorKeys = Object.keys(table).filter((key) => key.startsWith("monitor."));
      expect(monitorKeys.sort(), `${locale} monitor key set`).toEqual([...MONITOR_KEYS].sort());
    }
  });

  it("keeps monitor copy non-empty and placeholder-aligned with en", () => {
    const enTable = workbenchMessageTable("en");
    for (const locale of LOCALES.filter((candidate) => candidate !== "en")) {
      const table = workbenchMessageTable(locale);
      for (const key of MONITOR_KEYS) {
        expect(table[key].length, `${locale}.${key} is empty`).toBeGreaterThan(0);
        const expected = [...enTable[key].matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
        const actual = [...table[key].matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
        expect(actual, `${locale}.${key} placeholders drift from en`).toEqual(expected);
      }
    }
  });

  it("resolves badges and labels to real copy in every locale", () => {
    for (const locale of LOCALES) {
      for (const key of ["monitor.badgeLive", "monitor.badgeFailed", "monitor.addWatch", "monitor.title"]) {
        expect(workbenchMessage(locale, key), `${locale}.${key}`).not.toBe(key);
      }
    }
  });

  it("status filter buttons resolve to real copy (regression: keys once rendered as raw 'monitorFilterAll')", () => {
    for (const locale of LOCALES) {
      for (const key of Object.values(MONITOR_FILTER_KEYS)) {
        expect(workbenchMessage(locale, key), `${locale}.${key}`).not.toBe(key);
      }
    }
  });

  it("split-group copy exists in every locale with aligned placeholders", () => {
    const keys = ["splitGroupResult", "splitGroupFailed", "splitGroupSkipped"];
    const en = workbenchMessageTable("en");
    for (const locale of LOCALES) {
      const table = workbenchMessageTable(locale);
      for (const key of keys) {
        expect(table[key]?.length, `${locale}.${key}`).toBeGreaterThan(0);
        const expected = [...en[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        const actual = [...table[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        expect(actual, `${locale}.${key}`).toEqual(expected);
      }
    }
  });
});
