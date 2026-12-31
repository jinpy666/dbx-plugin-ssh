import { describe, expect, it } from "vitest";
import appVueSource from "../App.vue?raw";
import sftpErrorsSource from "./sftpErrors?raw";
import { Osc7DirectoryParser, parseOsc7Path } from "./terminalDirectoryTracking";
import { describeReconnectCountdown, describeReconnectRestoredNotice, isConnectionInactiveError, isSessionGoneError, shouldReattachTerminal, terminalReconnectDelay } from "./terminalReconnect";
import { advanceBatchProgress, batchProgressPercent, createBatchProgress } from "./sftpBatchProgress";
import { sampleTransferSpeed } from "./transferSpeed";
import { DANGEROUS_COMMAND_PATTERNS, buildPasteConfirmation, inspect } from "./dangerousCommands";
import { clampFontSize } from "./terminalZoom";
import { pushPathHistory, sanitizePathHistories } from "./sftpPathHistory";
import { formatBytes, formatRate } from "./format";
import { expandSelection, filterSftpEntries } from "./sftpFileFilters";
import { getSshWorkbenchSplitLayout, resolveSftpPaneOpen, sanitizeSftpPaneDefaultOpen, resolveDirectoryFollow, sanitizeDirectoryFollowPref, sanitizeSftpAutoConnectPref, shouldLazyLoadSftpListing, sanitizeWorkbenchLayoutPrefs } from "./workbenchLayout";
import { commandMarkerTooltip, formatCommandDuration, getOsc633ParserState, Osc633CommandParser, parseOsc633StreamChunk, runningCommandElapsedMs } from "./terminalCommandMarkers";
import { describeWorkbenchSessionStatus, isUsableSshSession, normalizeSshSessionStatus } from "./sessionStatus";
import { sanitizeCommandOutput, stripCommandEcho, stripHiddenCommandEchoes, stripTerminalControlSequences } from "./terminalOutputText";
import { browseCommandHistory, isPersistableCommand, pushCommandHistory, sanitizeCommandHistory } from "./commandHistory";
import { formatAuthMethodLabel, formatLatency } from "./connectionInfo";
import { normalizeQuickCommands, removeQuickCommand, upsertQuickCommand, QUICK_COMMANDS_LIMIT, type QuickCommand } from "./quickCommands";
import { resolveWorkbenchLocale, workbenchMessage, workbenchMessageTable, type WorkbenchLocale } from "./i18n";

describe("SSH workbench protocol helpers", () => {
  it("parses OSC 7 markers split across terminal frames", () => {
    const parser = new Osc7DirectoryParser();
    expect(parser.push("prompt\u001b]7;file://server/home/us")).toEqual([]);
    expect(parser.push("er%20name\u0007$ ")).toEqual(["/home/user name"]);
    expect(parseOsc7Path("invalid")).toBeNull();
  });

  it("skips plain byte chunks without ESC but keeps decoding when a carry is pending", () => {
    // 快路径（首帧优化）：不含 ESC 且无 pending 的字节块零解码返回；
    // 跨块序列在 carry 期间仍必须继续拼接。字节块同样适用。
    const parser = new Osc7DirectoryParser();
    expect(parser.push(new TextEncoder().encode("plain output\r\n"))).toEqual([]);
    expect(parser.push(new TextEncoder().encode("\u001b]7;file://server/ho"))).toEqual([]);
    expect(parser.push(new TextEncoder().encode("me/data\u0007"))).toEqual(["/home/data"]);
    // reset 后 pending/decoder 全清，续块不再拼接旧序列。
    parser.push("prompt\u001b]7;file://server/half");
    parser.reset();
    expect(parser.push("alf\u0007")).toEqual([]);
  });

  it("keeps OSC 633 fast-path chunks allocation-free when no escape sequence is present", () => {
    const parser = new Osc633CommandParser();
    expect(parser.push(new TextEncoder().encode("plain output\r\n"))).toEqual({});
  });
  it("uses bounded reconnect backoff only for the same live session", () => {
    expect([0, 1, 2, 3, 99].map(terminalReconnectDelay)).toEqual([500, 1000, 2000, 5000, 5000]);
    expect(shouldReattachTerminal({ disposed: false, state: "connecting", expectedSessionId: "a", currentSessionId: "a" })).toBe(true);
    expect(shouldReattachTerminal({ disposed: false, state: "connected", expectedSessionId: "a", currentSessionId: "b" })).toBe(false);
  });

  it("computes the reconnect countdown from the scheduled retry timestamp", () => {
    // No retry pending: no countdown to render.
    expect(describeReconnectCountdown({ pending: false, attempt: 1, nextAt: Date.now() + 1000, now: Date.now(), delayMs: 1000 })).toBeNull();
    expect(describeReconnectCountdown({ pending: true, attempt: 1, nextAt: 0, now: Date.now(), delayMs: 1000 })).toBeNull();
    expect(describeReconnectCountdown({ pending: true, attempt: 1, nextAt: 10_000, now: Date.now(), delayMs: 0 })).toBeNull();
    // First retry: 3s of the 5s backoff elapsed -> 2s left, 60% through.
    expect(describeReconnectCountdown({ pending: true, attempt: 1, nextAt: 10_000, now: 8000, delayMs: 5000 })).toEqual({ seconds: 2, attempt: 1, percent: 60 });
    // The last instant clamps at zero instead of going negative.
    expect(describeReconnectCountdown({ pending: true, attempt: 2, nextAt: 10_000, now: 12_500, delayMs: 5000 })).toEqual({ seconds: 0, attempt: 2, percent: 100 });
    // A fraction of a second still rounds up to 1 visible second.
    expect(describeReconnectCountdown({ pending: true, attempt: 1, nextAt: 10_000, now: 9200, delayMs: 2000 })).toEqual({ seconds: 1, attempt: 1, percent: 60 });
  });

  it("shows the restored notice only after a reconnect, with cwd context when known", () => {
    // Normal initial connect: no notice at all.
    expect(describeReconnectRestoredNotice({ wasReconnecting: false, path: "/home/demo" })).toBeNull();
    // Reconnect with a known working directory surfaces the cwd variant.
    expect(describeReconnectRestoredNotice({ wasReconnecting: true, path: "/home/demo" })).toEqual({ key: "reconnectRestored.cwd", values: { path: "/home/demo" } });
    // Whitespace-only path falls back to the plain variant.
    expect(describeReconnectRestoredNotice({ wasReconnecting: true, path: "  " })).toEqual({ key: "reconnectRestored.plain", values: {} });
    expect(describeReconnectRestoredNotice({ wasReconnecting: true, path: "" })).toEqual({ key: "reconnectRestored.plain", values: {} });
  });

  it("aggregates batch progress across succeeded and failed items", () => {
    const initial = createBatchProgress(4);
    expect(initial).toEqual({ total: 4, done: 0, failed: 0, current: "" });
    expect(batchProgressPercent(createBatchProgress(0))).toBe(0);

    let state = advanceBatchProgress(initial, { name: "a.log", ok: true });
    state = advanceBatchProgress(state, { name: "b.log", ok: true });
    expect(state).toEqual({ total: 4, done: 2, failed: 0, current: "b.log" });
    expect(batchProgressPercent(state)).toBe(50);

    // A failed item counts as processed so a failed batch still shows how far
    // it got, and the initial state is never mutated.
    state = advanceBatchProgress(state, { name: "broken", ok: false });
    expect(state).toEqual({ total: 4, done: 2, failed: 1, current: "broken" });
    expect(batchProgressPercent(state)).toBe(75);
    expect(initial).toEqual({ total: 4, done: 0, failed: 0, current: "" });

    // The percentage clamps at 100 for out-of-range bookkeeping.
    expect(batchProgressPercent({ total: 2, done: 5, failed: 0, current: "" })).toBe(100);
    expect(batchProgressPercent(advanceBatchProgress(state, { name: "", ok: true }))).toBe(100);
  });

  it("smooths transfer speed and preserves pane order", () => {
    const initial = sampleTransferSpeed(undefined, 0, 0);
    const sampled = sampleTransferSpeed(initial, 2048, 1000);
    expect(sampled.speed).toBe(2048);
    expect(getSshWorkbenchSplitLayout("sftp-left").flexDirection).toBe("row-reverse");
  });

  it("recognizes the retryable boot race but not the permanent inactive-connection failure", () => {
    // The sidecar's stable open failure: credentials were never delivered, so
    // the boot-restore retry ladder must not cycle on it.
    expect(isConnectionInactiveError(new Error("Connection is not active; reopen it from DBX"))).toBe(true);
    expect(isConnectionInactiveError("connection is not active")).toBe(true);
    // Everything else (activation races, dial failures) keeps the retry path.
    expect(isConnectionInactiveError(new Error("Plugin backend is not running"))).toBe(false);
    expect(isConnectionInactiveError(new Error("Connection refused by host"))).toBe(false);
    expect(isConnectionInactiveError(undefined)).toBe(false);
    expect(isConnectionInactiveError("")).toBe(false);
  });

  it("classifies the dead-session contract that must resync and reconnect", () => {
    // Both sidecar spellings (session() / write_terminal()) mean the session
    // object is gone: replays can never succeed and input is swallowed.
    expect(isSessionGoneError(new Error("SSH session was not found or expired"))).toBe(true);
    expect(isSessionGoneError("SSH session was not found")).toBe(true);
    expect(isSessionGoneError(new Error("No live SSH session is attached to this workbench"))).toBe(true);
    // Transient failures keep the plain error banner path.
    expect(isSessionGoneError(new Error("SSH input queue is closed"))).toBe(false);
    expect(isSessionGoneError(new Error("Connection refused by host"))).toBe(false);
    expect(isSessionGoneError(undefined)).toBe(false);
    expect(isSessionGoneError("")).toBe(false);
  });

  it("resolves the SFTP pane visibility from the workbench state or the global default", () => {
    expect(resolveSftpPaneOpen({}, true)).toBe(true);
    expect(resolveSftpPaneOpen({}, false)).toBe(false);
    // The persisted per-workbench flag wins over the global default.
    expect(resolveSftpPaneOpen({ sftpPaneOpen: true }, false)).toBe(true);
    expect(resolveSftpPaneOpen({ sftpPaneOpen: false }, true)).toBe(false);
    // Corrupted values fall back to the default instead of coercing.
    expect(resolveSftpPaneOpen({ sftpPaneOpen: "yes" }, true)).toBe(true);
    expect(resolveSftpPaneOpen({ sftpPaneOpen: 0 }, false)).toBe(false);
  });

  it("parses the persisted SFTP default-open preference defensively", () => {
    // Global default is OFF: only the explicit opt-in opens new workbenches
    // with the SFTP pane visible.
    expect(sanitizeSftpPaneDefaultOpen(null)).toBe(false);
    expect(sanitizeSftpPaneDefaultOpen("true")).toBe(true);
    expect(sanitizeSftpPaneDefaultOpen("garbage")).toBe(false);
    expect(sanitizeSftpPaneDefaultOpen("false")).toBe(false);
  });

  it("sanitizes the cross-restart layout preference payload (issue #178)", () => {
    // 非对象/损坏输入：视为无偏好档，调用方保持当前值。
    expect(sanitizeWorkbenchLayoutPrefs(null)).toBeNull();
    expect(sanitizeWorkbenchLayoutPrefs("json")).toBeNull();
    expect(sanitizeWorkbenchLayoutPrefs([1, 2])).toBeNull();
    // 合法载荷逐字段收下。
    expect(sanitizeWorkbenchLayoutPrefs({
      paneOrder: "sftp-left",
      paneDirection: "vertical",
      splitRatio: 62,
      sftpPaneOpen: true,
      visibleColumns: ["size", "modified"],
      sftpColumnOrder: ["name", "size", "modified", "kind", "owner", "group"],
      sftpColumnWidths: { size: 90, modified: 140 },
      sftpNameWidth: 260,
      showHidden: true,
      sort: { column: "modified", direction: "desc" },
    })).toEqual({
      paneOrder: "sftp-left",
      paneDirection: "vertical",
      splitRatio: 62,
      sftpPaneOpen: true,
      visibleColumns: ["size", "modified"],
      sftpColumnOrder: ["name", "size", "modified", "kind", "owner", "group"],
      sftpColumnWidths: { size: 90, modified: 140 },
      sftpNameWidth: 260,
      showHidden: true,
      sort: { column: "modified", direction: "desc" },
    });
    expect(sanitizeWorkbenchLayoutPrefs({ sftpColumnOrder: ["name", 42] })).toEqual({});
    // 越界/非法字段逐个丢弃，其余保留；排序仅认三种列与两个方向。
    expect(sanitizeWorkbenchLayoutPrefs({
      paneOrder: "top-left",
      paneDirection: "diagonal",
      splitRatio: 99,
      sort: { column: "owner", direction: "asc" },
      showHidden: "yes",
    })).toEqual({});
    expect(sanitizeWorkbenchLayoutPrefs({ sort: { column: "size", direction: "up" } })).toEqual({});
    // 布局方向（issue #187）：三种合法值全收，其余丢弃。
    expect(sanitizeWorkbenchLayoutPrefs({ paneDirection: "horizontal" })).toEqual({ paneDirection: "horizontal" });
    expect(sanitizeWorkbenchLayoutPrefs({ paneDirection: "auto" })).toEqual({ paneDirection: "auto" });
    expect(sanitizeWorkbenchLayoutPrefs({ paneDirection: 1 })).toEqual({});
  });

  it("resolves the directory-follow switch from the workbench state or the global preference", () => {
    expect(resolveDirectoryFollow({}, false)).toBe(false);
    expect(resolveDirectoryFollow({}, true)).toBe(true);
    // The persisted per-workbench flag wins over the global preference.
    expect(resolveDirectoryFollow({ followDirectory: true }, false)).toBe(true);
    expect(resolveDirectoryFollow({ followDirectory: false }, true)).toBe(false);
    // Corrupted values fall back to the preference instead of coercing.
    expect(resolveDirectoryFollow({ followDirectory: "yes" }, true)).toBe(true);
    expect(resolveDirectoryFollow({ followDirectory: 0 }, false)).toBe(false);
  });

  it("parses the persisted directory-follow preference defensively", () => {
    // Global default is OFF: only the explicit opt-in starts new workbenches
    // with directory following enabled.
    expect(sanitizeDirectoryFollowPref(null)).toBe(false);
    expect(sanitizeDirectoryFollowPref("true")).toBe(true);
    expect(sanitizeDirectoryFollowPref("garbage")).toBe(false);
    expect(sanitizeDirectoryFollowPref("false")).toBe(false);
  });

  it("parses the persisted SFTP auto-connect preference defensively", () => {
    // Global default is ON (#179): only the explicit opt-out stops prefetching
    // the remote listing on connect (servers without SFTP keep erroring).
    expect(sanitizeSftpAutoConnectPref(null)).toBe(true);
    expect(sanitizeSftpAutoConnectPref("true")).toBe(true);
    expect(sanitizeSftpAutoConnectPref("garbage")).toBe(true);
    expect(sanitizeSftpAutoConnectPref("false")).toBe(false);
  });

  it("lazy-loads the SFTP listing only on the first manual pane open of a live session", () => {
    // Auto-connect off: opening the pane fires the session's first listing.
    expect(shouldLazyLoadSftpListing({ paneOpen: true, sessionLive: true, listingLoaded: false })).toBe(true);
    // A pane that was already open (e.g. default-open preference on connect)
    // must not trigger; the watch only fires on the closed → open transition.
    expect(shouldLazyLoadSftpListing({ paneOpen: false, sessionLive: true, listingLoaded: false })).toBe(false);
    // No live session: nothing to list.
    expect(shouldLazyLoadSftpListing({ paneOpen: true, sessionLive: false, listingLoaded: false })).toBe(false);
    // Already fetched this session: the refresh button is the explicit path.
    expect(shouldLazyLoadSftpListing({ paneOpen: true, sessionLive: true, listingLoaded: true })).toBe(false);
  });
});

describe("workbench localization", () => {
  const locales: WorkbenchLocale[] = ["en", "es", "it", "ja", "pt-BR", "zh-CN", "zh-TW"];
  const requiredKeys = ["connecting", "reconnect", "upload", "uploaded", "downloaded", "newFolder", "delete", "deleteTitle", "deleted", "name", "size", "modified", "permissions", "transfers", "terminalCopy", "terminalPaste", "zmodemUpload", "terminalSearch.open", "terminalPasteConfirm.title", "terminalDanger.title", "terminalZoom.fontSize", "terminalCommand.running", "terminalCommand.finished", "terminalCommand.hint", "sessionStatus.connecting", "sessionStatus.connected", "sessionStatus.reconnecting", "sessionStatus.disconnected", "sessionStatus.error"];

  it("resolves every supported locale and falls back to Simplified Chinese", () => {
    expect(resolveWorkbenchLocale("zh-HK")).toBe("zh-TW");
    expect(resolveWorkbenchLocale("fr-FR")).toBe("zh-CN");
    for (const locale of locales) {
      for (const key of requiredKeys) expect(workbenchMessage(locale, key)).not.toBe(key);
    }
  });

  it("translates the batch-3 sftp panel keys for every locale", () => {
    const sftpKeys = [
      "sftpSearch.placeholder",
      "sftpSearch.footerMatch",
      "sftpFilter.all",
      "sftpBatch.delete",
      "sftpNewFile.action",
      "sftpAttrs.action",
      "sftpAttrs.kind.directory",
      "sftpPathHistory.title",
      "sftpQuickPath.title",
      "sftpCopy.copy",
      "sftpPaste.action",
      "connectionInactive",
      "sftpPane.open",
      "sftpPane.close",
      "sftpPane.defaultOpen",
      "sftpPane.defaultOpenHint",
    ];
    for (const locale of locales) {
      for (const key of sftpKeys) expect(workbenchMessage(locale, key)).not.toBe(key);
    }
    // 中文块必须是真实翻译而不是英文回退。
    expect(workbenchMessage("zh-CN", "sftpNewFile.action")).not.toBe(workbenchMessage("en", "sftpNewFile.action"));
    expect(workbenchMessage("ja", "sftpBatch.delete")).not.toBe(workbenchMessage("en", "sftpBatch.delete"));
  });

  it("keeps every message key present in all seven locales", () => {
    const enTable = workbenchMessageTable("en");
    const enKeys = Object.keys(enTable);
    expect(enKeys.length).toBeGreaterThan(200);
    for (const locale of locales.filter((candidate) => candidate !== "en")) {
      const table = workbenchMessageTable(locale);
      const missing = enKeys.filter((key) => !(key in table));
      const extra = Object.keys(table).filter((key) => !(key in enTable));
      expect(missing, `${locale} is missing keys: ${missing.join(", ")}`).toEqual([]);
      expect(extra, `${locale} has extra keys: ${extra.join(", ")}`).toEqual([]);
      for (const [key, value] of Object.entries(table)) {
        expect(value.length, `${locale}.${key} is empty`).toBeGreaterThan(0);
      }
    }
  });

  it("keeps template placeholders aligned with the English source", () => {
    const enTable = workbenchMessageTable("en");
    for (const locale of locales.filter((candidate) => candidate !== "en")) {
      const table = workbenchMessageTable(locale);
      for (const [key, template] of Object.entries(table)) {
        const expected = [...enTable[key].matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
        const actual = [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
        expect(actual, `${locale}.${key} placeholders drift from en`).toEqual(expected);
      }
    }
  });

  it("resolves every errors.* key referenced by the app in all seven locales", () => {
    // errors.* 全部走 supplemental 表；漏译会让横幅原样回显 key（拖拽上传
    // 权限拒绝曾把 "errors.permissionDenied" 直接展示给用户）。反向提取
    // App.vue / sftpErrors.ts 里的 t("errors.*") 字面量，新 key 漏补即在
    // 此处红，防止同类问题复发。
    const keys = new Set<string>();
    for (const source of [appScript, composablesScript, sftpErrorsSource]) {
      for (const match of source.matchAll(/\bt\("errors\.[A-Za-z0-9.]+"/g)) {
        keys.add(match[0].slice(3, -1));
      }
    }
    expect([...keys].sort()).toEqual([
      "errors.downloadChunkLength",
      "errors.downloadChunkTimeout",
      "errors.downloadEmptyChunk",
      "errors.hostBridgeMissing",
      "errors.localFileShortRead",
      "errors.localSaveTooLarge",
      "errors.localSaveUnavailable",
      "errors.permissionDenied",
      "errors.probeOutput",
      "errors.remoteNotFound",
      "errors.sessionChanged",
      "errors.sftpListExpired",
      "errors.workbenchDetached",
    ]);
    for (const locale of locales) {
      for (const key of keys) expect(workbenchMessage(locale, key), `${locale} missing ${key}`).not.toBe(key);
    }
    // 中文块必须是真实翻译而不是英文回退。
    expect(workbenchMessage("zh-CN", "errors.permissionDenied")).not.toBe(workbenchMessage("en", "errors.permissionDenied"));
    expect(workbenchMessage("ja", "errors.remoteNotFound")).not.toBe(workbenchMessage("en", "errors.remoteNotFound"));
  });
});

describe("sftp panel search, type filter, and multi-select", () => {
  const entries = [
    { name: "alpha.txt", kind: "file" as const },
    { name: "Beta", kind: "directory" as const },
    { name: "gamma.log", kind: "file" as const },
  ];

  it("filters the current listing by search text and entry type", () => {
    expect(filterSftpEntries(entries, "  ALP ", "all")).toEqual([entries[0]]);
    expect(filterSftpEntries(entries, "", "directory").map((entry) => entry.name)).toEqual(["Beta"]);
    expect(filterSftpEntries(entries, "", "file").map((entry) => entry.name)).toEqual(["alpha.txt", "gamma.log"]);
    expect(filterSftpEntries(entries, "missing", "all")).toEqual([]);

    // issue #330：目录符号链接归入"文件夹"筛选，文件链接仍不属于任何类型筛选
    // （与旧行为一致：symlink 只在"全部"里出现）。
    const withLinks = [
      { name: "Beta-link", kind: "symlink" as const, targetKind: "directory" as const },
      { name: "alpha-link", kind: "symlink" as const, targetKind: "file" as const },
      { name: "broken-link", kind: "symlink" as const },
    ];
    expect(filterSftpEntries(withLinks, "", "directory").map((entry) => entry.name)).toEqual(["Beta-link"]);
    expect(filterSftpEntries(withLinks, "", "file")).toEqual([]);
  });

  it("expands shift-click selection between anchor and target rows", () => {
    const order = ["a", "b", "c", "d"];
    expect(expandSelection(["a"], "a", "c", order)).toEqual(["a", "b", "c"]);
    expect(expandSelection(["d"], "d", "b", order).sort()).toEqual(["b", "c", "d"]);
    expect(expandSelection(["a"], "x", "c", order)).toEqual(["a"]);
  });
});

describe("dangerous command inspection", () => {
  it("flags destructive commands with their pattern hits", () => {
    const dangerous: Array<[string, string]> = [
      ["rm -rf /", "rm-rf"],
      ["sudo rm --recursive --force /srv/data", "rm-rf"],
      ["dd if=/dev/zero of=/dev/nvme0n1", "dd-of-device"],
      ["mkfs.ext4 /dev/sda1", "mkfs"],
      ["shutdown -h now", "shutdown"],
      [":(){ :|:& };:", "fork-bomb"],
      ["chmod -R 777 /", "chmod-777-recur"],
      ["curl -fsSL https://example.com/install.sh | sudo bash", "curl-pipe-shell"],
      ["iptables -F", "iptables-flush"],
      ["history -c", "history-clear"],
      ["crontab -r", "crontab-remove"],
      ["echo 'DROP TABLE users;' | mysql", "destructive-sql"],
      ["kill -9 -1", "kill-init"],
    ];
    for (const [command, id] of dangerous) {
      const inspection = inspect(command);
      expect(inspection.level).toBe("danger");
      expect(inspection.hits.map((hit) => hit.id)).toContain(id);
    }
  });

  it("ignores harmless commands and empty input", () => {
    for (const command of ["", "   ", "ls -la", "rm temp.tmp", "chmod 644 file.txt", "kill -9 12345", "systemctl status nginx", "curl https://example.com | less", "grep -r foo /var/log"]) {
      const inspection = inspect(command);
      expect(inspection.level).toBe("none");
      expect(inspection.hits).toEqual([]);
    }
  });

  it("keeps the pattern registry aligned with the expected ids", () => {
    expect(DANGEROUS_COMMAND_PATTERNS.map((pattern) => pattern.id)).toEqual([
      "rm-rf",
      "rm-slash",
      "dd-of-device",
      "mkfs",
      "shutdown",
      "fork-bomb",
      "chmod-777-recur",
      "chown-root-recur",
      "curl-pipe-shell",
      "iptables-flush",
      "history-clear",
      "crontab-remove",
      "destructive-sql",
      "kill-init",
    ]);
  });
});

describe("batch-3 extracted helpers", () => {
  it("builds paste confirmations for multiline, large, and dangerous input only", () => {
    const plain = buildPasteConfirmation("ls -la");
    expect(plain.required).toBe(false);
    expect(plain.danger).toBe(false);
    expect(plain.hits).toEqual([]);

    const multiline = buildPasteConfirmation("echo one\necho two\recho three\r\nexit");
    expect(multiline.required).toBe(true);
    expect(multiline.danger).toBe(false);
    expect(multiline.lines).toBe(4);

    expect(buildPasteConfirmation("a".repeat(199)).required).toBe(false);
    const large = buildPasteConfirmation("b".repeat(200));
    expect(large.required).toBe(true);
    expect(large.chars).toBe(200);

    const dangerous = buildPasteConfirmation("rm -rf /tmp/scratch");
    expect(dangerous.required).toBe(true);
    expect(dangerous.danger).toBe(true);
    expect(dangerous.hits.map((hit) => hit.id)).toContain("rm-rf");
  });

  it("truncates the paste preview at 400 characters with an ellipsis", () => {
    const exact = buildPasteConfirmation("x".repeat(400));
    expect(exact.preview).toBe("x".repeat(400));
    const overflow = buildPasteConfirmation(`y${"z".repeat(400)}`);
    expect(overflow.preview).toBe(`y${"z".repeat(399)}…`);
    expect(overflow.preview.length).toBe(401);
  });

  it("clamps terminal font zoom between 8 and 32", () => {
    expect(clampFontSize(13, 1)).toBe(14);
    expect(clampFontSize(13, -3)).toBe(10);
    expect(clampFontSize(8, -5)).toBe(8);
    expect(clampFontSize(32, 5)).toBe(32);
    expect(clampFontSize(13, 100)).toBe(32);
    expect(clampFontSize(13, 0)).toBe(13);
  });

  it("keeps per-connection path histories deduplicated, newest first, and bounded", () => {
    expect(pushPathHistory({}, "c1", "/var/log")).toEqual({ c1: ["/var/log"] });

    const histories = { c1: ["/a", "/b", "/c"] };
    expect(pushPathHistory(histories, "c1", "/b")).toEqual({ c1: ["/b", "/a", "/c"] });

    const rotated = { c1: ["/1", "/2", "/3", "/4", "/5", "/6", "/7", "/8", "/9", "/10"] };
    expect(pushPathHistory(rotated, "c1", "/11")["c1"]).toHaveLength(10);
    expect(pushPathHistory(rotated, "c1", "/11")["c1"][0]).toBe("/11");

    expect(pushPathHistory(histories, "", "/x")).toEqual(histories);
    expect(pushPathHistory(histories, "c1", "")).toEqual(histories);
    expect(pushPathHistory({ c1: ["/a"] }, "c2", "/y", 2)).toEqual({ c1: ["/a"], c2: ["/y"] });
    expect(pushPathHistory({ c2: ["/y", "/z"] }, "c2", "/w", 2)).toEqual({ c2: ["/w", "/y"] });
  });

  it("sanitizes corrupted persisted path histories instead of trusting them", () => {
    // Well-formed input survives unchanged.
    expect(sanitizePathHistories({ c1: ["/a", "/b"] })).toEqual({ c1: ["/a", "/b"] });
    // Non-objects (arrays, primitives, null, garbage JSON) collapse to {}.
    expect(sanitizePathHistories(["/a"])).toEqual({});
    expect(sanitizePathHistories("junk")).toEqual({});
    expect(sanitizePathHistories(42)).toEqual({});
    expect(sanitizePathHistories(null)).toEqual({});
    expect(sanitizePathHistories(undefined)).toEqual({});
    // Per-connection values that are not string arrays are dropped; string
    // entries are kept, non-string elements filtered, and length re-capped.
    expect(
      sanitizePathHistories({
        ok: ["/keep", 5, null, "/also-kept"],
        broken: "not-an-array",
        numeric: 7,
        empty: [],
      }),
    ).toEqual({ ok: ["/keep", "/also-kept"] });
    expect(
      sanitizePathHistories({ c1: ["/1", "/2", "/3", "/4", "/5", "/6", "/7", "/8", "/9", "/10", "/11"] }, 10)["c1"],
    ).toHaveLength(10);
  });

  it("formats byte sizes and transfer rates", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KiB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MiB");
    expect(formatBytes(3 * 1024 ** 3)).toBe("3.00 GiB");
    expect(formatBytes(2 * 1024 ** 4)).toBe("2.00 TiB");

    expect(formatRate(0)).toBe("0 B/s");
    expect(formatRate(-5)).toBe("0 B/s");
    expect(formatRate(Number.NaN)).toBe("0 B/s");
    expect(formatRate(2048.6)).toBe("2.0 KiB/s");
  });
});

describe("OSC 633 command markers (ported from tiny-rdm)", () => {
  const OSC = "\u001b]633;";
  const BEL = "\u0007";
  const ST = "\u001b\\";

  it("handles Cwd frames split across chunks", () => {
    const state = getOsc633ParserState();
    const first = parseOsc633StreamChunk(`before ${OSC}P;Cwd=/project`, state);
    expect(first.clean).toBe("before ");
    expect(first.updates.cwd).toBeUndefined();
    expect(state.carry).toBe(`${OSC}P;Cwd=/project`);

    const second = parseOsc633StreamChunk(`/src${BEL} after`, state);
    expect(second.clean).toBe(" after");
    expect(second.updates.cwd).toBe("/project/src");
    expect(state.carry).toBe("");
  });

  it("keeps unknown OSC 633 payloads in visible output", () => {
    const state = getOsc633ParserState();
    const output = `x${OSC}P;Foo=abc${BEL}y`;
    const result = parseOsc633StreamChunk(output, state);
    expect(result.updates).toEqual({});
    expect(result.clean).toBe(output);
    expect(state.carry).toBe("");
  });

  it("parses both BEL and ST terminators", () => {
    const state = getOsc633ParserState();
    const result = parseOsc633StreamChunk(`a${OSC}P;Cwd=/home${BEL}b${OSC}P;Shell=/bin/zsh${ST}c`, state);
    expect(result.clean).toBe("abc");
    expect(result.updates.cwd).toBe("/home");
    expect(result.updates.shell).toBe("/bin/zsh");
  });

  it("tracks the full command cycle A/E/C/D with exit codes", () => {
    const state = getOsc633ParserState();
    const result = parseOsc633StreamChunk(`${OSC}A${BEL}${OSC}E;git status${BEL}prefix ${OSC}C${BEL}${OSC}D;2${BEL}suffix`, state);
    expect(result.clean).toBe("prefix suffix");
    expect(result.updates.command).toBe("git status");
    expect(result.updates.commandActive).toBe(false);
    expect(result.updates.lastExitCode).toBe(2);
    expect(result.updates.commandPhase).toBe("completed");
    expect(result.updates.shellIntegrationInstalled).toBe(true);
  });

  it("supports split ST terminator bytes", () => {
    const state = getOsc633ParserState();
    const first = parseOsc633StreamChunk(`${OSC}D;9\u001b`, state);
    expect(first.updates.commandActive).toBeUndefined();
    expect(first.updates.lastExitCode).toBeUndefined();

    const second = parseOsc633StreamChunk("\\", state);
    expect(second.updates.commandActive).toBe(false);
    expect(second.updates.lastExitCode).toBe(9);
    expect(second.updates.commandPhase).toBe("completed");
    expect(state.carry).toBe("");
  });

  it("does not hold ordinary ANSI escapes in carry", () => {
    const state = getOsc633ParserState();
    const first = parseOsc633StreamChunk("text\u001b[", state);
    expect(first.clean).toBe("text\u001b[");
    expect(first.updates).toEqual({});
    expect(state.carry).toBe("");

    const second = parseOsc633StreamChunk("31mred\u001b]", state);
    expect(second.clean).toBe("31mred");
    expect(state.carry).toBe("\u001b]");
  });

  it("closes an active command on the next prompt when D is missing", () => {
    const state = getOsc633ParserState();
    const result = parseOsc633StreamChunk(`${OSC}E;sleep 1${BEL}${OSC}A${BEL}`, state);
    expect(result.updates.command).toBe("sleep 1");
    expect(result.updates.commandActive).toBe(false);
    expect(result.updates.commandPhase).toBe("prompt");
    expect(result.updates.lastCommandStartAt).toBeGreaterThan(0);
    expect(result.updates.lastCommandEndAt).toBeGreaterThanOrEqual(result.updates.lastCommandStartAt ?? 0);
    expect(result.updates.lastCommandDuration).toBeGreaterThanOrEqual(0);
  });

  it("formats command durations for the marker strip", () => {
    expect(formatCommandDuration(null)).toBe("0ms");
    expect(formatCommandDuration(-3)).toBe("0ms");
    expect(formatCommandDuration(850)).toBe("850ms");
    expect(formatCommandDuration(1200)).toBe("1.2s");
    expect(formatCommandDuration(125_000)).toBe("2m05s");
  });

  it("ticks the running marker duration only while a command is active", () => {
    expect(runningCommandElapsedMs(null, 1000)).toBeNull();
    expect(runningCommandElapsedMs(undefined, 1000)).toBeNull();
    expect(runningCommandElapsedMs(0, 1000)).toBeNull();
    // Clock skew between frames must not render a negative duration.
    expect(runningCommandElapsedMs(2000, 1000)).toBeNull();
    expect(runningCommandElapsedMs(1000, 1000)).toBe(0);
    expect(runningCommandElapsedMs(1000, 1500)).toBe(500);
    expect(runningCommandElapsedMs(1000, 4250)).toBe(3250);
  });

  it("composes the marker hover tooltip from available parts only", () => {
    const labels = { command: "Command", exitCode: "Exit code", duration: "Duration", directory: "Directory" };
    expect(commandMarkerTooltip({ command: "git status", exitCode: 0, durationMs: 1200, cwd: "/repo" }, labels)).toBe(
      "Command: git status\nExit code: 0\nDuration: 1.2s\nDirectory: /repo",
    );
    // A still-running command falls back to the live tick for the duration
    // and omits the exit code line entirely.
    expect(commandMarkerTooltip({ command: "sleep 5", elapsedMs: 850 }, labels)).toBe("Command: sleep 5\nDuration: 850ms");
    // Missing parts are omitted instead of rendering placeholder noise.
    expect(commandMarkerTooltip({}, labels)).toBe("");
    expect(commandMarkerTooltip({ command: "  ", exitCode: null, durationMs: null, cwd: "" }, labels)).toBe("");
    // Whitespace-only commands and directories are trimmed away.
    expect(commandMarkerTooltip({ command: " ls -l", exitCode: 3, cwd: " /var/log " }, labels)).toBe(
      "Command: ls -l\nExit code: 3\nDirectory: /var/log",
    );
  });
});

describe("session status semantics (ported from tiny-rdm)", () => {
  it("normalizes disconnected-like and error-like statuses", () => {
    expect(normalizeSshSessionStatus("closed")).toBe("disconnected");
    expect(normalizeSshSessionStatus("disconnected")).toBe("disconnected");
    expect(normalizeSshSessionStatus("stopped")).toBe("disconnected");
    expect(normalizeSshSessionStatus("timeout")).toBe("error");
    expect(normalizeSshSessionStatus("failed")).toBe("error");
    expect(normalizeSshSessionStatus("pending")).toBe("connecting");
    expect(normalizeSshSessionStatus("")).toBe("disconnected");
  });

  it("treats connected, connecting, and idle sessions as usable", () => {
    expect(isUsableSshSession({ status: "connected" })).toBe(true);
    expect(isUsableSshSession({ status: "connecting" })).toBe(true);
    expect(isUsableSshSession({ status: "idle" })).toBe(true);
    expect(isUsableSshSession({ status: "closed" })).toBe(false);
  });

  it("surfaces the workbench reconnecting phase between attach retries", () => {
    expect(describeWorkbenchSessionStatus("connecting")).toBe("connecting");
    expect(describeWorkbenchSessionStatus("connecting", { reattaching: true })).toBe("reconnecting");
    expect(describeWorkbenchSessionStatus("connected")).toBe("connected");
    expect(describeWorkbenchSessionStatus("disconnected")).toBe("disconnected");
    expect(describeWorkbenchSessionStatus("error")).toBe("error");
    // Robust against odd strings coming from host or sidecar events.
    expect(describeWorkbenchSessionStatus("dialing")).toBe("connecting");
    expect(describeWorkbenchSessionStatus("still-alive")).toBe("disconnected");
  });
});

describe("terminal output text sanitization (ported from tiny-rdm)", () => {
  const BEL = "\u0007";

  it("strips title OSC and CSI sequences for plain text", () => {
    expect(stripTerminalControlSequences(`\u001b]0;root@vagrant: ~${BEL}\u001b[Kroot@vagrant:~# `)).toBe("root@vagrant:~# ");
    expect(stripTerminalControlSequences("plain output")).toBe("plain output");
    expect(stripTerminalControlSequences("")).toBe("");
  });

  it("removes the echoed command line and queues unseen commands for later chunks", () => {
    const command = "systemctl status nginx";
    const echoed = `root@host:~# ${command}\r\nreal output\r\n`;
    expect(stripCommandEcho(echoed, command)).toBe("real output\r\n");

    const result = stripHiddenCommandEchoes("visible output\r\n", [command]);
    expect(result.output).toBe("visible output\r\n");
    expect(result.remainingCommands).toEqual([command]);
  });

  it("renders exec output as plain text with trailing control noise removed", () => {
    expect(sanitizeCommandOutput("\u001b[32mOK\u001b[0m\n\u001b]633;D;0\u0007\r\n")).toBe("OK");
    expect(sanitizeCommandOutput(undefined)).toBe("");
    expect(sanitizeCommandOutput("value \u0000")).toBe("value");
  });
});

describe("command history ring buffer (command dialog)", () => {
  it("deduplicates, keeps newest first and clamps to the limit", () => {
    let history = pushCommandHistory([], "ls -la", 3);
    history = pushCommandHistory(history, "df -h", 3);
    // Re-running an older command moves it to the top instead of duplicating.
    history = pushCommandHistory(history, "ls -la", 3);
    expect(history).toEqual(["ls -la", "df -h"]);
    history = pushCommandHistory(history, "uptime", 3);
    history = pushCommandHistory(history, "free -m", 3);
    expect(history).toEqual(["free -m", "uptime", "ls -la"]);
    // Blank commands never enter the history.
    expect(pushCommandHistory(history, "   ", 3)).toEqual(history);
    expect(pushCommandHistory(history, "", 3)).toEqual(history);
  });

  it("browses history with ↑↓ and restores the draft past the newest entry", () => {
    const history = ["tail -f app.log", "df -h", "ls"];
    // ↑ from the draft goes to the newest command.
    expect(browseCommandHistory(history, -1, "up", "tail")).toEqual({ index: 0, draft: "tail -f app.log" });
    expect(browseCommandHistory(history, 0, "up", "tail")).toEqual({ index: 1, draft: "df -h" });
    // Clamped at the oldest entry.
    expect(browseCommandHistory(history, 2, "up", "tail")).toEqual({ index: 2, draft: "ls" });
    // ↓ walks back down and eventually restores the backed-up draft.
    expect(browseCommandHistory(history, 2, "down", "tail")).toEqual({ index: 1, draft: "df -h" });
    expect(browseCommandHistory(history, 0, "down", "tail")).toEqual({ index: -1, draft: "tail" });
    expect(browseCommandHistory(history, -1, "down", "tail")).toEqual({ index: -1, draft: "tail" });
    // Empty history is a no-op that keeps the draft.
    expect(browseCommandHistory([], -1, "up", "draft")).toEqual({ index: -1, draft: "draft" });
  });

  it("keeps secret-like, oversized and multiline commands out of persistence", () => {
    expect(isPersistableCommand("systemctl status nginx")).toBe(true);
    expect(isPersistableCommand("echo password=hunter2 > /dev/null")).toBe(false);
    expect(isPersistableCommand("curl -H 'X-API-Key: abc' https://host")).toBe(false);
    expect(isPersistableCommand("export TOKEN=abc123")).toBe(false);
    expect(isPersistableCommand("echo one\ntwo")).toBe(false);
    expect(isPersistableCommand("x".repeat(201))).toBe(false);
    expect(isPersistableCommand("   ")).toBe(false);
  });

  it("sanitizes persisted history read back from localStorage", () => {
    const raw = ["ok cmd", 42, "echo password=x", "ok cmd", "   ", "multi\nline", `x`.repeat(300), "second"];
    expect(sanitizeCommandHistory(raw, 100)).toEqual(["ok cmd", "second"]);
    expect(sanitizeCommandHistory(raw, 1)).toEqual(["ok cmd"]);
    expect(sanitizeCommandHistory(null)).toEqual([]);
    expect(sanitizeCommandHistory("not an array")).toEqual([]);
  });
});

describe("quick commands CRUD (toolbar dropdown)", () => {
  const qc = (id: string, name: string, command: string): QuickCommand => ({ id, name, command });

  it("normalizes persisted entries: drops invalid, dedupes ids and caps the limit", () => {
    const raw = [
      qc("a", "Disk", "df -h"),
      { id: "b", command: "uptime" }, // name falls back to the command
      qc("a", "Dup", "echo dup"), // duplicate id dropped
      { id: "", command: "echo no-id" }, // invalid id dropped
      { id: "c", name: "No command" }, // empty command dropped
      "not an object",
      ...Array.from({ length: 205 }, (_, i) => qc(`fill-${i}`, `n${i}`, `cmd ${i}`)),
    ];
    const list = normalizeQuickCommands(raw);
    expect(list).toHaveLength(QUICK_COMMANDS_LIMIT);
    expect(list[0]).toEqual({ id: "a", name: "Disk", command: "df -h" });
    expect(list[1]).toEqual({ id: "b", name: "uptime", command: "uptime" });
    expect(list.map((item) => item.id)).not.toContain("fill-199");
    expect(normalizeQuickCommands(null)).toEqual([]);
  });

  it("upserts in place, appends new entries and drops the oldest beyond the limit", () => {
    const list = [qc("a", "A", "cmd a"), qc("b", "B", "cmd b")];
    // Update in place.
    expect(upsertQuickCommand(list, qc("a", "A2", "cmd a2"))).toEqual([qc("a", "A2", "cmd a2"), qc("b", "B", "cmd b")]);
    // Append at the end; name defaults to the command.
    expect(upsertQuickCommand(list, qc("c", "  ", "cmd c"))).toEqual([qc("a", "A", "cmd a"), qc("b", "B", "cmd b"), qc("c", "cmd c", "cmd c")]);
    // Blank command is a no-op.
    expect(upsertQuickCommand(list, qc("d", "D", "   "))).toEqual(list);
    // Over the limit the oldest (front) entry is evicted.
    const full = Array.from({ length: QUICK_COMMANDS_LIMIT }, (_, i) => qc(`k${i}`, `n${i}`, `cmd ${i}`));
    const next = upsertQuickCommand(full, qc("new", "New", "cmd new"));
    expect(next).toHaveLength(QUICK_COMMANDS_LIMIT);
    expect(next[0].id).toBe("k1");
    expect(next.at(-1)!.id).toBe("new");
    // The input list is never mutated.
    expect(list).toEqual([qc("a", "A", "cmd a"), qc("b", "B", "cmd b")]);
  });

  it("removes by id and leaves unknown ids untouched", () => {
    const list = [qc("a", "A", "cmd a"), qc("b", "B", "cmd b")];
    expect(removeQuickCommand(list, "a")).toEqual([qc("b", "B", "cmd b")]);
    expect(removeQuickCommand(list, "missing")).toEqual(list);
  });
});

describe("connection info latency formatting", () => {
  it("formats round-trip latency for the info panel", () => {
    expect(formatLatency(null)).toBe("–");
    expect(formatLatency(undefined)).toBe("–");
    expect(formatLatency(Number.NaN)).toBe("–");
    expect(formatLatency(-5)).toBe("–");
    expect(formatLatency(0.2)).toBe("<1 ms");
    expect(formatLatency(12.4)).toBe("12 ms");
    expect(formatLatency(999)).toBe("999 ms");
    expect(formatLatency(1250)).toBe("1.3 s");
  });
});

describe("connection info auth method label", () => {
  const translate = (method: string) => ({ password: "密码", agent: "SSH 代理" })[method] || method;
  it("localizes known method names from ssh/sessions/list", () => {
    expect(formatAuthMethodLabel("password", translate)).toBe("密码");
    expect(formatAuthMethodLabel("private-key-password", translate)).toBe("private-key-password");
    expect(formatAuthMethodLabel("none", translate)).toBe("none");
  });
  it("shows unknown methods verbatim and missing values as a placeholder", () => {
    expect(formatAuthMethodLabel("external-sso", translate)).toBe("external-sso");
    expect(formatAuthMethodLabel("", translate)).toBe("–");
    expect(formatAuthMethodLabel(null, translate)).toBe("–");
    expect(formatAuthMethodLabel(undefined, translate, "n/a")).toBe("n/a");
  });
});

// ---------------------------------------------------------------------------
// App.vue 弹层接入结构防线（round2）：UI 扫描六轮收敛后新增弹层已三次漏接入
// 收口机制（highlight/agentMode 漏 Esc 链、alertTriage 漏焦点表 + Esc 链）。
// 本组用例从 App.vue 源码反向提取模板中所有 modal/popover 的守卫状态 ref，
// 断言每个 ref 至少被 modalOpenStates（焦点管理）/ onDocumentKeydown（Esc
// 关闭链）/ closeToolbarPopovers（互斥族）之一覆盖，防"新增弹层漏接入"复发。
// ---------------------------------------------------------------------------

// App.vue 的 SFC 块序为 script → template → style（对两种块序都稳健地按块
// 边界切分，而非假定顺序）：模板 = <template> 起点至 <style> 前最后一个
// </template>（嵌套 template 元素的闭合符在行内，不会命中行首最后一个）。
const appStyleIndex = appVueSource.indexOf("<style");
const appTemplate = appVueSource.slice(appVueSource.lastIndexOf("<template>"), appVueSource.lastIndexOf("</template>", appStyleIndex));
const appScript = appVueSource.slice(appVueSource.indexOf("<script"), appVueSource.indexOf("</script>"));

// App.vue 持续模块化（状态/接线迁 composables/）：结构守卫的扫描范围相应
// 演进为 App.vue + composables 联合源，防止"迁走即失守"。
const composablesScript = Object.values(
  import.meta.glob("../composables/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
).join("\n");

/** 模板中 class 含 marker 且由 v-if 守卫的元素 → 守卫表达式的状态 ref 基名。
 *  reka Popover 面板（Phase 5）无 v-if：内容 portal、由包裹的 <Popover :open="ref">
 *  受控，向回找最近的 Popover 根提取守卫 ref。Phase 6 的 Dialog 同理：弹窗壳是
 *  <Dialog :open="ref"><DialogContent class="modal …">，marker 命中 DialogContent
 *  的 class，向回找最近的 Dialog 根（open 表达式可带 !! 前缀或 === 比较）。 */
function templateGuardRefs(classMarker: string): string[] {
  const refs = new Set<string>();
  const marker = new RegExp(`class="[^"]*${classMarker}`, "g");
  for (let hit = marker.exec(appTemplate); hit; hit = marker.exec(appTemplate)) {
    const tagStart = appTemplate.lastIndexOf("<", hit.index);
    const guard = appTemplate.slice(tagStart, hit.index).match(/v-if="([A-Za-z_$][\w$]*)/);
    if (guard) {
      refs.add(guard[1]);
      continue;
    }
    // 无 v-if 守卫（portal 受控面板）：取最近的 Popover/Dialog 根（两者索引较大者
    // 才是当前面板的包裹根，取错会把弹窗误归给更早的 popover）。
    let bestStart = -1;
    let bestMatch: RegExpMatchArray | null = null;
    for (const rootTag of ["Popover", "Dialog"]) {
      const rootStart = appTemplate.lastIndexOf(`<${rootTag} :open="`, tagStart);
      if (rootStart <= bestStart) continue;
      const root = appTemplate.slice(rootStart).match(new RegExp(`<${rootTag} :open="!*([A-Za-z_$][\\w$]*)`));
      if (root) {
        bestStart = rootStart;
        bestMatch = root;
      }
    }
    if (bestMatch) refs.add(bestMatch[1]);
  }
  return [...refs];
}

/** 脚本中 startMarker 起到 endMarker 止的代码块内出现过的 `.value` 状态名。 */
function scriptBlockRefs(startMarker: string, endMarker: string): Set<string> {
  const start = appScript.indexOf(startMarker);
  const body = start >= 0 ? appScript.slice(start, appScript.indexOf(endMarker, start)) : "";
  return new Set([...body.matchAll(/([A-Za-z_$][\w$]*)\.value/g)].map((match) => match[1]));
}

describe("App.vue popover/modal wiring structural guard", () => {
  const popoverRefs = templateGuardRefs("popover");
  // Phase 6：弹窗壳为 <Dialog :open="ref"><DialogContent class="modal …>，
  // marker 取 "modal "（尾空格）以排除 replay-modal/-modal 变体类的误命中。
  const modalRefs = templateGuardRefs("modal ");
  // FolderPickerDialog 内部已迁 reka Dialog，App 侧仍是组件标签上的 v-if 守卫。
  const folderPickerGuard = appTemplate.match(/<FolderPickerDialog\s+v-if="([A-Za-z_$][\w$]*)/);
  if (folderPickerGuard) modalRefs.push(folderPickerGuard[1]);
  const focusTableRefs = scriptBlockRefs("const modalOpenStates = computed(() => [", "]);");
  const escChainRefs = scriptBlockRefs("function onDocumentKeydown(event: KeyboardEvent)", "\nfunction ");
  const familyRefs = scriptBlockRefs("function closeToolbarPopovers()", "\nfunction ");

  it("extracts a non-empty template inventory (guards against vacuous regex passes)", () => {
    // 提取逻辑本身失效（模板改写导致 regex 不再匹配）时先在这里暴露，
    // 避免后续断言因空集合而静默通过。
    // M32-A2：highlightMenuOpen 弹层已随高亮规则管理迁设置·终端而下线。
    for (const ref of ["quickMenuOpen", "connectionInfoOpen", "agentModeOpen", "bookmarkSaveOpen", "columnsOpen", "transferPanelOpen", "batchTargetsOpen", "pathHistoryOpen", "sessionMenuOpen"]) {
      expect(popoverRefs, `popover 提取丢失 ${ref}`).toContain(ref);
    }
    // settingsDialog 抽出独立组件后，settingsOpen/profilesOpen 的 Dialog 模板
    // 不在 App.vue 里，modal 清单只剩 App 内联弹窗；两个 open ref 仍在
    // modalOpenStates（Esc 链）里覆盖。
    for (const ref of ["alertTriageOpen", "hostKeyPrompt", "folderPickerTarget"]) {
      expect(modalRefs, `modal 提取丢失 ${ref}`).toContain(ref);
    }
  });

  it("wires every modal/popover state ref into at least one close mechanism", () => {
    const covered = (ref: string) => focusTableRefs.has(ref) || escChainRefs.has(ref) || familyRefs.has(ref);
    const missing = [...popoverRefs, ...modalRefs].filter((ref) => !covered(ref));
    expect(missing, `状态 ref 未接入任何收口机制（modalOpenStates / Esc 链 / closeToolbarPopovers）: ${missing.join(", ")}`).toEqual([]);
  });

  it("keeps every Dialog modal ref inside modalOpenStates (focus trap table)", () => {
    // modalOpenStates 驱动弹层焦点进入 / Tab 陷阱 / 触发元素归还（R3-P1-2）；
    // alertTriage 曾因不在表内导致打开不聚焦、Esc 关不掉（round1 P1-1）。
    const missing = modalRefs.filter((ref) => !focusTableRefs.has(ref));
    expect(missing, `modal 未进 modalOpenStates（焦点管理失效）: ${missing.join(", ")}`).toEqual([]);
  });

  it("routes every toolbar popover toggle through closeToolbarPopovers", () => {
    // M32-A2：toggleHighlightMenu 已随高亮弹层迁设置·终端而下线。
    for (const name of ["toggleQuickMenu", "toggleConnectionInfo", "toggleAgentModeMenu", "toggleBookmarkSave", "toggleColumnsMenu", "toggleTransferPanel", "togglePathHistoryMenu", "toggleSessionMenu"]) {
      // toggle 可能随模块化迁入 composables/：App.vue 找不到时到联合源里找。
      const haystack = appScript.includes(`function ${name}(`) ? appScript : `${appScript}\n${composablesScript}`;
      const start = haystack.indexOf(`function ${name}(`);
      expect(start, `缺少 toggle 函数 ${name}()`).toBeGreaterThanOrEqual(0);
      const body = haystack.slice(start, haystack.indexOf("\n}", start));
      expect(body, `${name}() 未走 closeToolbarPopovers 统一收口`).toContain("closeToolbarPopovers()");
    }
  });
});

// issue #93 防线：下载落盘不允许回退到插件 iframe 内的 <a download>。
// sandbox="allow-scripts" 下浏览器会静默丢弃该动作（无报错、无下载事件），
// 表现为「提示已下载但本机没有文件」。唯一可靠兜底是宿主 host.saveFile
// （顶层页面落盘）；本组用例从 App.vue 源码反向锁定该约束，防复发。
describe("App.vue template component resolution guard", () => {
  // 模板里用了未注册的组件标签时，Vue 把它当未知自定义元素原样输出——
  // 不报构建错误、界面静默劣化（ContextMenuSub 曾因此整个平铺失效，
  // 真机截图回归 2026-10-03）。此守卫强制模板中每个 PascalCase 标签都有
  // 对应的 script setup 导入。
  const VUE_BUILTINS = new Set(["Transition", "TransitionGroup", "KeepAlive", "Teleport", "Suspense", "TeleportStatic"]);
  const importedNames = new Set<string>();
  const importRe = /import\s+(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*["']/g;
  for (const hit of appScript.matchAll(importRe)) {
    if (hit[1]) importedNames.add(hit[1]);
    for (const spec of (hit[2] || "").split(",")) {
      const alias = spec.trim().split(/\s+as\s+/).pop()?.trim();
      if (alias) importedNames.add(alias);
    }
  }
  // #326：预览组件改为 defineAsyncComponent(() => import(...)) 的本地绑定，
  // 不再走静态 import；它们同样是模板可解析的 script-setup 绑定。
  for (const hit of appScript.matchAll(/const\s+([\w$]+)\s*=\s*defineAsyncComponent\s*\(/g)) {
    importedNames.add(hit[1]);
  }
  const templateTags = new Set<string>();
  for (const hit of appTemplate.matchAll(/<([A-Z][A-Za-z0-9]*)(?=[\s/>])/g)) {
    templateTags.add(hit[1]);
  }

  it("extracts a non-empty tag inventory (guards against vacuous regex passes)", () => {
    for (const tag of ["ContextMenu", "ContextMenuItem", "Dialog", "SettingsDialog"]) {
      expect(templateTags, `模板标签提取丢失 ${tag}`).toContain(tag);
    }
    expect(importedNames.size).toBeGreaterThan(50);
  });

  it("resolves every PascalCase template tag to a script-setup import", () => {
    const unresolved = [...templateTags].filter((tag) => !importedNames.has(tag) && !VUE_BUILTINS.has(tag));
    expect(unresolved, `未导入的模板组件: ${unresolved.join(", ")}`).toEqual([]);
  });
});

describe("issue #93 download fallback policy", () => {
  it("never creates in-iframe anchor downloads in any save path", () => {
    // 主链路（SFTP 下载 / trzsz / GIF 导出）不得出现 document.createElement("a")+
    // click() 的浏览器兜底——历史函数 saveBrowserDownload 曾三处引用。
    expect(appScript).not.toContain("saveBrowserDownload");
    expect(appScript).not.toContain("anchor.download");
  });

  it("routes the no-fileTransfer fallback through the host saveFile bridge", () => {
    const saveHaystack = appScript.includes("async function saveHostFile(") ? appScript : `${appScript}\n${composablesScript}`;
    const start = saveHaystack.indexOf("async function saveHostFile(");
    expect(start).toBeGreaterThanOrEqual(0);
    const body = saveHaystack.slice(start, saveHaystack.indexOf("\n}", start));
    // 必须走宿主桥、检查存在性、超限明确报错、取消显式抛错。
    expect(body).toContain("window.dbxPlugin.saveFile");
    expect(body).toContain('errors.localSaveUnavailable');
    expect(body).toContain("errors.localSaveTooLarge");
    expect(body).toContain('if (!saved)');
  });

  it("aborts the whole download when beginSave resolves null (user cancel)", () => {
    // beginSave 契约：用户取消原生保存框返回 null。旧代码只判 truthy，
    // null 会让分块循环滑进「只推进度不写盘」分支并最终提示下载成功。
    const entryHaystack = appScript.includes("async function downloadEntry(") ? appScript : `${appScript}\n${composablesScript}`;
    const start = entryHaystack.indexOf("async function downloadEntry(");
    const body = entryHaystack.slice(start, entryHaystack.indexOf("\n  } catch (cause)", start));
    expect(body).toContain("?? undefined");
    expect(body).toContain("transferStatus.cancelled");
    // trzsz 批量路径同样不得忽略 null 句柄（函数可能随模块化迁入 composables/）。
    const trzszHaystack = appScript.includes("async function saveTrzszDownloadedFiles(") ? appScript : `${appScript}\n${composablesScript}`;
    const trzszStart = trzszHaystack.indexOf("async function saveTrzszDownloadedFiles(");
    const trzszBody = trzszHaystack.slice(trzszStart, trzszHaystack.indexOf("\n  for (const file of saving) {\n    const target = await fileTransfer.beginSave", trzszStart));
    expect(trzszBody).toContain("if (!target)");
  });
});

// SFTP 文件列表「spacer 与行并存」结构防线（issue #151）：窗口化虚拟滚动的
// padTop spacer 曾被行列表 v-for 的 v-else 错误配对——滚动过前几行
// （padTop>0）后整个行列表不再渲染，大目录表现为「滚动失效、列表展示不全」
// （2000 行夹具实测：滚到底 renderedRows=0）。行 v-for 禁止 v-else：
// spacer 与行列表必须并存，而非互斥。
it("keeps the SFTP file-list v-for independent of the pad-top spacer (no v-else)", () => {
  const start = appTemplate.indexOf('ref="fileRowsEl"');
  expect(start).toBeGreaterThan(-1);
  const triggerEnd = appTemplate.indexOf("</ContextMenuTrigger>", start);
  const block = appTemplate.slice(start, triggerEnd > -1 ? triggerEnd : appTemplate.length);
  const spacerIdx = block.indexOf("virtualFileWindow.padTop");
  expect(spacerIdx).toBeGreaterThan(-1);
  const vForIdx = block.indexOf('v-for="entry in windowedEntries"', spacerIdx);
  expect(vForIdx).toBeGreaterThan(-1);
  const tagOpen = block.slice(block.lastIndexOf("<button", vForIdx), block.indexOf(">", vForIdx) + 1);
  expect(tagOpen).not.toContain("v-else");
});
