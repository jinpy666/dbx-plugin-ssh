<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from "vue";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { ImageAddon } from "@xterm/addon-image";
import { WebglAddon } from "@xterm/addon-webgl";
import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import {
  Archive,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Disc,
  Eye,
  EyeOff,
  Film,
  Pause,
  Play,
  ArrowLeftRight,
  ArrowUp,
  ArrowUpDown,
  Bot,
  Braces,
  ClipboardPaste,
  Scan,
  StretchHorizontal,
  Proportions,
  Columns3,
  Rows3,
  LayoutGrid,
  Copy,
  Crosshair,
  Diff,
  Download,
  Eraser,
  ExternalLink,
  Activity,
  FilePlus,
  FileText,
  FileUp,
  Plus,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderUp,
  Gauge,
  ImagePlay,
  History,
  Home,
  Info,
  Languages,
  Link2,
  ListChecks,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  Network,
  PackageOpen,
  Palette,
  FileArchive,
  PanelRightClose,
  Pencil,
  PlugZap,
  Radio,
  RefreshCw,
  Save,
  Scissors,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Siren,
  Square,
  SquarePlus,
  ListPlus,
  Star,
  Terminal as TerminalIcon,
  TextSelect,
  Trash2,
  TriangleAlert,
  Upload,
  X,
  Zap,
} from "@lucide/vue";
import {
  detectTrzszAnnounceFromBytes,
  resolveTerminalInputRoute,
} from "./lib/terminalTrzsz";
import { Osc7DirectoryParser } from "./lib/terminalDirectoryTracking";
import { PromptNewlineTransformer } from "./lib/terminalPromptNewline";
import { handleOsc52ClipboardWrite } from "./lib/terminalOsc";
import { confirmDialog, useConfirmDialogHost } from "./lib/confirmDialog";
import { subscribeHostEnvironment } from "../../shared/frontend/hostThemeRuntime";
import {
  cwdFromUserVar,
  parseOsc1337SetUserVar,
  parseOsc777Notify,
  parseOsc9Notification,
  shouldOsc7FollowOverrideUserVarCwd,
} from "./lib/terminalOscChannels";
import { findForwardConflict, forwardStartParams, parseForwards } from "./lib/portForward";
import { loadTunnelProfiles, type TunnelProfile } from "./lib/tunnelProfiles";
import { rememberDownloadToDir, sanitizeDownloadToMemory } from "./lib/downloadToMemory";
import {
  createTerminalCopyCache,
  resolveTerminalKeyAction,
  resolveTerminalPasteText,
  sanitizeSearchOptions,
  isApplePlatform,
  TERMINAL_SEARCH_OPTIONS_KEY,
  terminalSearchSeedFromSelection,
  normalizeDropTargetDir,
  resolveDropTargetDir,
  transferBusyPaneClass,
  bracketedPasteWirePayload,
  type TerminalSearchOptions,
} from "./lib/terminalInteraction";
import { createTerminalWriteThrottle, type TerminalWriteThrottle } from "./lib/terminalWriteThrottle";
import { dockerTerminalChannelId } from "./lib/dockerTerminalFrames";
import { createOutputGate } from "./lib/terminalBackpressure";
import { createGhostSelectionGuard } from "./lib/terminalGhostSelectionGuard";
import { createTerminalInputQueue, terminalInputChannel, TerminalInputTimeoutError } from "./lib/terminalInputQueue";
import { mergeTerminalFrames } from "./lib/terminalFrameBatch";
import { inputTimeoutIndicatesStall } from "./lib/terminalInputGuard";
import { applyNoWrapWidth, isAltScreenSwitch, registerAltScreenWatch, resolveNoWrapTargetCols } from "./lib/terminalNoWrap";
import { SERIAL_STREAM_STDIN, isKnownStreamTag, supportsBinaryInput } from "./lib/serialTerminalFrames";
import { buildRestoreCwdCommand, describeReconnectRestoredNotice, isConnectionInactiveError, isSessionGoneError, shouldReattachTerminal, terminalReconnectDelay, TERMINAL_RECONNECT_DELAYS } from "./lib/terminalReconnect";
import { TERMINAL_TRANSPORT_PROBE_TIMEOUT_MS, useTerminalTransportWatch } from "./composables/useTerminalTransportWatch";
import { useTerminalFitWatch } from "./composables/useTerminalFitWatch";
import { classifyConnectError, connectErrorKey } from "./lib/connectError";
import { decideConnectRetry, isDuplicatedTransportUnavailableError } from "./lib/connectRetry";
import { reopenHostConnection } from "./lib/hostReopen";
import { workbenchCloseTargets } from "./lib/workbenchCloseSessions";
import {
  createSessionTransportReuseState,
  fallbackToFreshTransport,
  markSessionTransportOpenSucceeded,
  sessionTransportOpenParams,
} from "./lib/sessionTransportReuse";
import { createConnectLog, latestConnectProgress } from "./lib/connectLog";
import { pickModalFocusTarget } from "./lib/modalFocus";
import { buildPasteConfirmation, type PasteConfirmation } from "./lib/dangerousCommands";
import { readClipboardText, writeClipboardText, type ClipboardDeps } from "./lib/clipboardBridge";
import { rememberOutboundVncClipboard } from "./lib/vncClipboardEcho";
import { friendlySftpError } from "./lib/sftpErrors";
import { paneDirectionClass, paneSplitCssVar, resolvePaneDirection, sanitizePaneDirection, terminalFlexBasis, type PaneDirectionPref } from "./lib/paneLayout";
import { isCountdownActive } from "./lib/recordingCountdown";
import { type SftpTypeFilter } from "./lib/sftpFileFilters";
import { masterCheckState } from "./lib/sftpCheckbox";
import {
  defaultBookmarkLabel,
  listBookmarks,
  loadSftpBookmarksFromStore,
  persistSftpBookmarks,
  removeBookmark as removeBookmarkFromList,
  SFTP_BOOKMARKS_LIMIT,
  SFTP_BOOKMARK_LABEL_MAX_LENGTH,
  upsertBookmark,
  validateBookmarkInput,
  type SftpBookmark,
} from "./lib/sftpBookmarks";
import {
  extractMcpSettingsMirror,
  loadMcpSettingsMirror,
  mcpSettingsMirrorEquals,
  parseSftpDoubleClickAction,
  persistMcpSettingsMirror,
  type SftpDoubleClickAction,
} from "./lib/settingsModel";
import { previewEditKeyAction } from "./lib/previewEditKeys";
import {
  clampSuggestionMaxChars,
  clampSuggestionMinChars,
  extractPreferencesMirror,
  loadPreferencesMirror,
  persistPreferencesMirror,
  preferencesMirrorEquals,
  sanitizeConflictPolicy,
  sanitizeTransferCompressMode,
  sanitizeTransferCompressThresholdMib,
  type SftpCompressMode,
} from "./lib/preferencesMirror";
import { COMMAND_HISTORY_LIMIT, isPersistableCommand, persistableCommandHistoryBuckets, pruneHistoryCountsBuckets, pushCommandHistory, recordHistoryCount, sanitizeCommandHistoryBuckets, sanitizeCommandHistoryLimit, sanitizeHistoryCountsBuckets, trimCommandHistoryBuckets, trimHistoryCountsBuckets } from "./lib/commandHistory";
import { prepareRemoteShellHistoryMerge, remoteShellHistoryFetchCommand } from "./lib/remoteShellHistory";
import { EnterLineTracker, acceptCommandWithContinuation, canCaptureEnterLine, extractEchoedCommand, isLineReplacingControlChar, isLineReplacingEscape, resolveEnterCommand } from "./lib/terminalEnterCapture";
import { applyLineEditControlChar } from "./lib/terminalLineModel";
import { loadCtrlFPassthrough, loadGhostTabAccept, matchesGhostFullAccept, matchesGhostWordAccept, resolveCtrlFRoute, saveCtrlFPassthrough, saveGhostTabAccept } from "./lib/ghostAcceptKey";
import { isPasswordPromptLine, loadPromptHintsDismissed, loadPromptHintsEnabled, savePromptHintsDismissed, savePromptHintsEnabled, shouldShowPromptHints } from "./lib/terminalPromptHints";
import { loadFlagHintEnabled, resolveFlagHint, saveFlagHintEnabled, shouldShowFlagHint, FLAG_HINTS, type FlagHint } from "./lib/flagHints";
import { readWorkbenchUiMirror, writeWorkbenchUiMirror } from "./lib/workbenchUiMirror";
// 终端交互提示守卫（issue #150 及其反馈扩展）：远端询问输入/要求选择（MFA/
// 验证码/密码待输入、选择菜单、y/n 确认）时，↑/↓ 留给远端交互，不唤起历史
// 面板；键入应答不开建议/ghost 浮层。
import { interactivePromptNearCursor, isInteractivePromptPending } from "./lib/interactivePromptGuard";
import { evaluateGhost } from "./lib/terminalGhostSuggest";
import { ARBITER_PRIORITIES, resolveKeyOwners, type ArbiterClaim, type ClaimKey, type KeyOwners, type OverlayId } from "./lib/overlayArbiter";
// AI 助手（Warp AI 对齐批，IMPL_PLAN_WARP_AI_TERMINAL）：宿主 AI 通道封装 +
// `#` 命令搜索状态机 + 失败修复（输出采集/脱敏）+ 请求构造。插件零密钥，
// provider/模型全在宿主 Settings → AI；能力缺失全链路降级。
import { aiBridgeAvailable, aiCompletionAvailable, aiRecommendationsAvailable, clearAiRecommendations, generateAiText, listAiModels, openAiConversation, pickDefaultAiModel, setAiRecommendations } from "./lib/aiBridge";
import { TailCapture } from "./lib/aiCapture";
import { parseAiResultText } from "./lib/aiResultParse";
import { buildAiAssistRequest, buildAiFixPrompt, buildAiFixRequest, buildAiSearchPrompt, buildAiSearchRequest } from "./lib/aiRequests";
import { canActivateAiSearch, classifyAiSearchInput, createAiSearchState, nextAiSearchState, type AiSearchState } from "./lib/aiSearchMode";
import { loadAiSettings, saveAiSettings, sanitizeAiSettings, type AiSettings } from "./lib/aiSettings";
import { loadToolbarVisibility, saveToolbarVisibility, type ToolbarButtonId, type ToolbarVisibility } from "./lib/toolbarVisibility";
import { isExpectedNonZeroExit, shouldOfferAiFix } from "./lib/aiFix";
import { prepareAiOutputSnapshot, stripAnsiEscapes } from "./lib/outputRedaction";
// 结构化补全（FIG wave-1 最终架构）：唯一结构化补全来源 = fig 引擎
// （vendored amazon-q parser + 全量语料，经冻结接缝 FigCompletionSource 注入
// CompletionController）；legacy 补全目录已退役，无命中即
// pass-through（菜单关、Tab 交 shell），不造假候选。
import type { CompletionItem } from "./lib/completion/core/types";
import { sanitizeNameEncoding, type SftpNameEncoding } from "./lib/sftpName";
import { TERMINAL_ENCODINGS, TerminalStreamDecoder, sanitizeTerminalEncoding, type TerminalEncoding } from "./lib/terminalEncoding";
import { batchUploadPercent, clampTransferConcurrency, clampTransferDownloadLimit, clampTransferMaxActive, runTransfers, sanitizeTransferDuplicatePolicy, type TransferDuplicatePolicy, type TransferTask,
} from "./lib/transferQueue";
import { filterQuickCommands, groupQuickCommands, quickCommandGroupCount, type QuickCommandGroupView, QUICK_COMMANDS_LIMIT } from "./lib/quickCommands";
import { serializeQuickCommandExport } from "./lib/quickCommandImport";
import { exportSanitizedJson } from "./lib/sanitizedDownload";
import { flippedOverlayBottom, overlayBelowTop, type SuggestionAnchor } from "./lib/overlayPlacement";
import { choosePromptHintsPlacement, PROMPT_HINTS_FALLBACK_BAR_HEIGHT } from "./lib/terminalPromptHints";
import { registerWatch } from "./lib/watchEdits";
import { batchTargetLabel } from "./lib/batchSend";
import { formatLatency, formatAuthMethodLabel, normalizeConnectionPort, normalizeConnectionText, type KnownAuthMethod } from "./lib/connectionInfo";
import { DEFAULT_SERIAL_BAUD, parseStoredSerialConfig, resolveSerialBaudRate, type StoredSerialConfig } from "./lib/serialBaud";
import { readPluginMode, readPluginShell, readSplitConnections, resolveWorkbenchId, stripSplitConnections } from "./lib/pluginContext";
import { createWorkbenchTitleSync, readListedConnectionName, resolveWorkbenchTitle } from "./lib/workbenchTitle";
import { clampFontSize } from "./lib/terminalZoom";
import { loadLastConnectParams } from "./lib/connectLastParams";
import { pluginStore } from "./lib/pluginStore";
import { loadTerminalFontOverride, resolveTerminalFont, type TerminalFontOverride } from "./lib/terminalFont";
import type { DownloadConflictPolicy } from "./lib/downloadPrefs";
import { commandMarkerTooltip, formatCommandDuration, Osc633CommandParser, runningCommandElapsedMs, type Osc633StreamUpdates } from "./lib/terminalCommandMarkers";
import { batchProgressPercent, type BatchProgressState } from "./lib/sftpBatchProgress";
import { describeWorkbenchSessionStatus, type WorkbenchSessionStatus } from "./lib/sessionStatus";
import { normalizeTerminalInputBytes, shellKindFromProgramName } from "./lib/terminalInput";
import { type TerminalSyncOutput } from "./lib/terminalModeQueries";
import { installMacWebkitInputFallback, isLockKeyEvent } from "./lib/terminalWebkitInput";
import { formatBytes, formatRate } from "./lib/format";
import { formatHistoryDuration, formatHistoryStartedAt } from "./lib/transferHistory";
import { resolveAppearance } from "./lib/appearance";
import { isDbxPluginTheme, onHostThemeChange, themeToAppearance } from "./lib/hostTheme";
import { AGENT_MODES } from "./lib/agentTerminal";
import { purposeKeyLabel, sanitizeTriagePayload, severityClass } from "./lib/alertTriage";
import {
  highlightFillStyle,
  highlightTextStyle,
  matchesInLine,
  shouldRebuildHighlightRow,
  toAbsoluteRowRange,
} from "./lib/keywordHighlight";
// 动作链接（P1-2，默认关闭）+ 行号/时间戳 gutter（P1-3，默认关闭）。
import { createActionLinkProvider } from "./lib/actionLinksAddon";
import {
  matchActionLinks,
  sanitizeActionLinksSettings,
  type ActionLinkMatch,
  type ActionLinkMatcherToggles,
  type ActionLinksSettings,
} from "./lib/actionLinksMatcher";
// 命中是文本下标，装饰要的是单元格列号：宽字符行（CJK）不换算就会整段左移。
import { lineColumnTable, matchToColumns } from "./lib/terminalLineColumns";
import {
  computeGutterRows,
  getRenderCellHeight,
  sanitizeGutterSettings,
  trimTimestampMap,
  GUTTER_TIMESTAMP_RETENTION_ROWS,
  type GutterRow,
  type GutterSettings,
} from "./lib/terminalGutter";
import { transferPausable } from "./lib/transferResume";
import { transferBarValue, transferBytesTitle, transferPercent, transferShowsPercent, transferShownBytes, transferStatusKey } from "./lib/transferDisplay";
import { auditKindLabel, auditKindOptions, auditOutcomeLabel } from "./lib/auditLog";
import { useAuditLogViewer } from "./composables/useAuditLogViewer";
import { useSessionReconnect } from "./composables/useSessionReconnect";
import { usePluginEvents } from "./composables/usePluginEvents";
import { useRdpSession } from "./rdp/useRdpSession";
import { useRdpWorkbench } from "./rdp/useRdpWorkbench";
import { useConnectCard } from "./composables/useConnectCard";
import { useProtocolFrameBuffers } from "./composables/useProtocolFrameBuffers";
import { useUploadChain } from "./composables/useUploadChain";
import { useFilePreview } from "./composables/useFilePreview";
import { useSftpDownload } from "./composables/useSftpDownload";
import { useSftpDelete } from "./composables/useSftpDelete";
import { useSftpListLayout } from "./composables/useSftpListLayout";
import { useSftpSelectionClipboard } from "./composables/useSftpSelectionClipboard";
import { useSftpMarquee } from "./composables/useSftpMarquee";
import { useSftpNavigation } from "./composables/useSftpNavigation";
import { useTerminalAppearance } from "./composables/useTerminalAppearance";
import { useTerminalBell } from "./composables/useTerminalBell";
import { useTerminalFontZoom } from "./composables/useTerminalFontZoom";
import { useAppearanceCrossSurfaceSync } from "./composables/useAppearanceCrossSurfaceSync";
import { useTerminalMouse } from "./composables/useTerminalMouse";
import { useTransferQueue } from "./composables/useTransferQueue";
import { useCommandSuggestions } from "./composables/useCommandSuggestions";
import { useGhostSuggest } from "./composables/useGhostSuggest";
import { useQuickSelect } from "./composables/useQuickSelect";
import { useSftpRename } from "./composables/useSftpRename";
import { useSftpCreateDirectory } from "./composables/useSftpCreateDirectory";
import { useConnectionInfo } from "./composables/useConnectionInfo";
import { useConnectionLatencyView } from "./composables/useConnectionLatencyView";
import ConnectionLatencyInfoRows from "./components/ConnectionLatencyInfoRows.vue";
import { useSftpArchive } from "./composables/useSftpArchive";
import { applyExtractProgress, cancelExtractJob, extractProgress } from "./composables/useExtractJob";
import ExtractProgressCard from "./components/ExtractProgressCard.vue";
import { useSftpPathHistory } from "./composables/useSftpPathHistory";
import { useSymlink } from "./composables/useSymlink";
import { useZmodem } from "./composables/useZmodem";
import { useExternalEdits } from "./composables/useExternalEdits";
import { useSftpSidebar } from "./composables/useSftpSidebar";
import { useBatchSend } from "./composables/useBatchSend";
import { useBatchUpload } from "./composables/useBatchUpload";
// #327 遗留：分屏组列数选项 + 批量条「窗格目标」集合运算（纯函数收口在 lib/splitGroup）。
import { SPLIT_GROUP_COLUMN_CHOICES, applyPaneSelection, splitPaneScrollback, splitPaneTargetIds } from "./lib/splitGroup";
import { useSftpRelay } from "./composables/useSftpRelay";
import { useMetricsPanel, type ServerMetrics } from "./composables/useMetricsPanel";
import { useTrzsz } from "./composables/useTrzsz";
import { useRecording } from "./composables/useRecording";
import { useHighlightRules } from "./composables/useHighlightRules";
import { useQuickCommands } from "./composables/useQuickCommands";
import { useAgentTerminalMode } from "./composables/useAgentTerminalMode";
import { useAlertTriage } from "./composables/useAlertTriage";
import { type TransferHistoryEntry } from "./lib/transferHistory";
import { useTransferHistory } from "./composables/useTransferHistory";
import { resolveSftpPaneOpen, sanitizeSftpPaneDefaultOpen, resolveDirectoryFollow, sanitizeDirectoryFollowPref, sanitizeSftpAutoConnectPref, shouldLazyLoadSftpListing, sanitizeWorkbenchLayoutPrefs, type SshWorkbenchPaneOrder } from "./lib/workbenchLayout";
import { pickLiveSessionForReattach, pickProtocolSessionForReattach, type SessionSummary } from "./lib/sessionRestore";
import { toolbarTintStyle } from "./lib/toolbarTint";
import { createGhostClickGuard } from "./lib/ghostClickGuard";
import {
  COLUMN_MIN_WIDTHS,
  COLUMN_WIDTH_MAX,
  DEFAULT_COLUMN_WIDTHS,
  DEFAULT_LIST_COLUMN_ORDER,
  DEFAULT_VISIBLE_COLUMNS,
  formatSftpPermissions,
  NAME_COLUMN_MAX,
  NAME_COLUMN_MIN,
  parseSftpPermissionVisibility,
  sanitizeSftpColumnOrder,
  sanitizeVisibleColumns,
  sftpEntryIconKind,
  sftpEntryIsDirectoryLike,
  sftpFileTypeName,
  type SftpColumn,
  type SftpListColumn,
  type SftpOptionalColumn,
} from "./lib/sftpEntries";
import { fileIcon, fileIconClass } from "./lib/fileIcons";
import {
  folderUploadPercent,
} from "./lib/folderUpload";
import { decideFileRowAction } from "./lib/fileRowKeydown";
import { decideSftpHotkey, decideSftpRowHotkey, isTextEditingTarget } from "./lib/sftpHotkeys"; import { useSftpHotkeys } from "./composables/useSftpHotkeys";
import { createCrossSurfaceStorageReader, subscribeStorageEvents } from "./lib/appearanceSync";
import { attachWebglRenderer, loadWebglEnabled, persistWebglEnabled, syncWebglRenderer, type WebglRecoveryOptions, type WebglRendererLike } from "./lib/terminalWebgl";
import { activeProfileId, loadTerminalAppearance, persistTerminalAppearance, terminalOptionPatch, type TerminalAppearanceState } from "./lib/terminalAppearance";
import { LineTrustTracker, readTerminalEchoBeforeCursor, readTerminalPromptSlice, terminalWordEditingInput } from "./lib/terminalWordEditing";
import { advanceSplitSuggestionLine } from "./lib/splitSuggestionLine";
import { BUILTIN_TERMINAL_SCHEMES, schemeTone } from "./lib/terminalScheme";
import {
  loadTerminalBehavior,
  persistTerminalBehavior,
  resolveRightClickBehavior,
  sanitizeTerminalBehavior,
  terminalBehaviorOptionPatch,
  transformPasteText,
  type TerminalBehaviorSettings,
} from "./lib/terminalBehavior";
import {
  formatHotkeyDisplay,
  keyComboFromEvent,
  loadTerminalHotkeys,
  matchTerminalHotkey,
  persistTerminalHotkeys,
  sanitizeTerminalHotkeys,
  type TerminalHotkeyActionId,
  type TerminalHotkeyBindings,
} from "./lib/terminalHotkeys";
import { bridgeBinaryBytes } from "../../shared/frontend/binaryEvent";
import { findTreeNode } from "./lib/sftpDirTree";
// +W03：批删单 RPC 本地对账（列表/选中/侧栏树按 deleted 同步摘除）。
import { pruneDeletedEntries, pruneDeletedUris, pruneTreePaths } from "./lib/sftpDeleteReconcile";
import { workbenchMessage } from "./lib/i18n";
import { randomUUID } from "./lib/uuid";
import TerminalSearchPanel from "./components/TerminalSearchPanel.vue";
import TerminalQuickSelectPanel from "./components/TerminalQuickSelectPanel.vue";
import TerminalHistoryPanel from "./components/TerminalHistoryPanel.vue";
import TerminalPromptHints from "./components/TerminalPromptHints.vue";
import FlagHintBar from "./components/FlagHintBar.vue";
import {
  bareArrowUpInvokesHistoryPanel,
  canOpenHistoryPanel,
  integratedPromptIdleForArrowUp,
  clampHistoryPanelIndex,
  commandHistoryHotkeyPassthrough,
  decorateHistoryEntries,
  filterHistoryEntries,
  filterHistoryEntriesByPrefix,
  historyInputLineUntouched,
  moveHistoryPanelIndex,
  persistableHistoryMetaBuckets,
  pruneHistoryTimesBuckets,
  recordHistoryMeta,
  recordHistoryTime,
  refreshHistoryPanelState,
  resolveHistoryPanelKey,
  resolveHistoryPanelTypeAction,
  sanitizeHistoryMetaBuckets,
  sanitizeHistoryTimesBuckets,
  type HistoryPanelEntry,
} from "./lib/historyPanel";
import TerminalGutter from "./components/TerminalGutter.vue";
import SplitTerminalPane from "./components/SplitTerminalPane.vue";
import SplitLayoutPicker from "./components/SplitLayoutPicker.vue";
import SplitTemplateMenu from "./components/SplitTemplateMenu.vue";
import SplitQuickMenu from "./components/SplitQuickMenu.vue";
import { planSplitLayout, tileGeometry } from "./lib/splitLayout";
import { SPLIT_GROUP_MAX, SPLIT_PANE_MAX, useSplitPanes } from "./composables/useSplitPanes";
import { useSplitShortcuts } from "./composables/useSplitShortcuts";
import CommandSuggestions from "./components/CommandSuggestions.vue";
import CompletionMenu from "./components/CompletionMenu.vue";
import ConnectingCard from "./components/ConnectingCard.vue";
import MetricsPanel from "./components/MetricsPanel.vue";
import FolderPickerDialog from "./components/FolderPickerDialog.vue";
import FileOpenWithMenu from "./components/FileOpenWithMenu.vue";
import SideNavPanel from "./components/SideNavPanel.vue";
import ConnectionLatencyBadge from "./components/ConnectionLatencyBadge.vue";
import DockerWindow from "./components/DockerWindow.vue";
import DockerWhaleLogo from "./components/DockerWhaleLogo.vue";
import { Switch } from "./components/ui/switch";
import { Checkbox } from "./components/ui/checkbox";
import { defaultPatternFor, newCustomEditorId, resolveEditorForFile, sanitizeEditorConfig, type CustomEditor, type EditorConfig, type KnownEditor, type ResolvedEditor } from "./lib/editorRules";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "./components/ui/context-menu";
import { Popover, PopoverAnchor, PopoverContent } from "./components/ui/popover";
import { Dialog, DialogContent, DialogTitle } from "./components/ui/dialog";
import SettingsDialog from "./components/SettingsDialog.vue";
import TerminalContextMenu, {
  buildSearchUrl,
  DEFAULT_CTX_SEARCH_ENGINES_TEXT,
  parseCtxSearchEnginesText,
  type CtxSearchEngine,
} from "./components/TerminalContextMenu.vue";
import PortForwardDialog from "./components/PortForwardDialog.vue";
import TelnetConnectDialog, { type TelnetConnectOptions } from "./components/TelnetConnectDialog.vue";
import SerialConnectDialog, { type SerialConnectOptions } from "./components/SerialConnectDialog.vue";
// 串口文件上传（NyaTerm 对齐 P0-3）：弹窗 + overlay 状态机在 lib/serialUpload。
import SerialUploadDialog from "./components/SerialUploadDialog.vue";
import {
  initialSerialUploadState,
  serialUploadActive,
  serialUploadPercent,
  streamSerialUploadFile,
  type SerialUploadProtocol,
  type SerialUploadUiState,
} from "./lib/serialUpload";
// VNC 会话（nyaterm-parity P2 2d）：连接表单 + 画布表面，帧通道在
// handleBinary 的 vnc/frame/{id} 分支接入。
import VncConnectDialog, { type VncConnectOptions } from "./components/VncConnectDialog.vue";
import VncSurface from "./components/VncSurface.vue";
import { buildCtrlAltDelKeyEvents, type VncInputEvent } from "./lib/vncFrame";
// RDP 会话（nyaterm-parity P3-4）：画布与 VNC 同构（同一 44 字节 patch 头，
// 解码复用 vncFrame），输入走扫描码/unicode 双通道，证书确认走
// connection/challenge kind=rdp-certificate 分支。
import RdpConnectDialog, { type RdpConnectOptions } from "./rdp/RdpConnectDialog.vue";
import RdpSurface from "./rdp/RdpSurface.vue";
import {
  initialRdpSessionState,
  rdpCertStatusKey,
  rdpErrorKindKey,
  type RdpSessionStateView,
} from "./rdp/rdpFrame";
import { ToastAction, ToastClose, ToastProvider, ToastRoot, ToastViewport } from "./components/ui/toast";

// 预览链路（CodeMirror 语言包、@file-viewer 的 PDF/Office/表格/媒体等
// renderer）体积占整个单文件 UI 的大头，但只有用户真正打开文件预览时才
// 用得上。宿主以 srcdoc 单文件加载工作台，静态 import 会让这份代码在
// 每次连接首屏就被解析/求值，直接拖慢「点击连接 → 终端可用」（#326）。
// 改成异步组件后模块体保留在惰性函数里，首屏只付文本解析成本，首次打开
// 预览时再求值（单 bundle 内 import() 不产生网络请求，仍是即成）。
const TextPreview = defineAsyncComponent(() => import("./components/TextPreview.vue"));
const PreviewPane = defineAsyncComponent(() => import("./components/PreviewPane.vue"));
const JsonPreviewPanel = defineAsyncComponent(() => import("./components/JsonPreviewPanel.vue"));

interface SessionInfo {
  sessionId: string;
  connectionId: string;
  workbenchId?: string;
  connected: boolean;
  sequence: number;
  chunkSize: number;
  directoryTrackingSupported?: boolean;
  replay?: ReplayResult;
}

interface ReplayResult {
  frameCount: number;
  firstAvailableSequence: number;
  tailSequence: number;
  complete: boolean;
}

interface SftpEntry {
  name: string;
  uri: string;
  kind: "file" | "directory" | "symlink" | "other";
  /** issue #330：sidecar 对 symlink 跟随探测的结果；缺省=未知（旧版本/
   * 断链/探测失败），行为与旧版一致（链接图标、双击不进入）。 */
  targetKind?: "directory" | "file" | "other";
  size?: number;
  modifiedAt?: number;
  permissions?: string;
  contentType?: string;
  /** 属主用户/属组（includeOwner 时由 sidecar 返回；缺失显示 "-"）。 */
  owner?: string;
  group?: string;
  /** M14-B：显示名不可忠实还原（wire 名含 U+FFFD）；传输仍走 uri。 */
  lossy?: boolean;
}

interface SftpStatInfo {
  path: string;
  kind: SftpEntry["kind"];
  size?: number;
  modifiedAt?: number;
  mode?: string;
  owner?: string;
  group?: string;
  ownerName?: string | null;
  ownerUid?: number | null;
  groupName?: string | null;
  groupGid?: number | null;
}

// 服务器内复制/剪切/粘贴的剪贴板：仅当前连接内有效。
interface SftpClipboard {
  mode: "copy" | "cut";
  paths: string[];
  connectionId: string;
}

interface HostKeyPrompt {
  challengeId: string;
  operationId: string;
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
}


interface WorkbenchState {
  sessionId?: string;
  terminalSequence?: number;
  sftpPath?: string;
  followDirectory?: boolean;
  sudoMode?: boolean;
  splitRatio?: number;
  paneOrder?: SshWorkbenchPaneOrder;
  sftpPaneOpen?: boolean;
  visibleColumns?: SftpColumn[];
  sftpColumnOrder?: SftpListColumn[];
  sftpColumnWidths?: Partial<Record<SftpColumn, number>>;
  sftpNameWidth?: number | null;
  /** 旧六列布局的版本标记。 */
  columnsV2?: boolean;
  /** 双行名称与类型列布局的版本标记。 */
  columnsV3?: boolean;
  /** RDP 会话内用户选择的桌面尺寸（P0-2）：恢复 tab 时优先于连接表单 rdp_resolution。 */
  rdpWidth?: number;
  rdpHeight?: number;
  /** SFTP 隐藏文件显隐（issue #178）：此前完全未持久化。 */
  sftpShowHidden?: boolean;
  /** SFTP 列表排序规则（issue #178）：此前完全未持久化。 */
  sftpSort?: { column: SftpSortColumn; direction: "asc" | "desc" };
}

interface RuntimeEndpoint {
  host?: string;
  port?: number;
}

interface ConnectionSummary {
  name?: string;
  host?: string;
  port?: number;
  username?: string;
  color?: string;
  readOnly?: boolean;
  /** 连接备注（#329，manifest note 字段 binding=config）；真实宿主的 webview
   *  上下文不带 external_config，缺失时以 connection/protocol 返回的 note 兜底。 */
  note?: string;
  /** 宿主连接表单的 protocol 字段（缺省 ssh）：非 SSH 连接在 openSession 里路由到各自会话。 */
  protocol?: "ssh" | "telnet" | "vnc" | "serial" | "rdp";
  /** 串口连接配置（M32-B，manifest serial_* 字段；缺失时回落连接表单）。 */
  serialPort?: string;
  serialBaud?: number;
  serialDataBits?: "7" | "8";
  serialParity?: "none" | "even" | "odd";
  serialStopBits?: "1" | "2";
  serialBackspace?: "del" | "ctrl_h";
  /** #374 终端字符编码（manifest terminal_encoding，external_config 键面）：
   *  工作台渲染/输入转换的缺省编码；会话内右键可临时切换（不回写表单）。 */
  terminalEncoding?: TerminalEncoding;
  /** RDP 连接配置（M32-B，manifest rdp_* 字段）。 */
  rdpDomain?: string;
  rdpWidth?: number;
  rdpHeight?: number;
  rdpCertificatePolicy?: "prompt" | "strict" | "accept-temporarily";
  rdpClipboard?: boolean;
}

interface DownloadInfo {
  taskId: string;
  fileName: string;
  size: number;
  chunkSize: number;
  // 断点续传：start 带 offset 时回显的恢复起点。
  resumeOffset?: number;
  // 目录下载（tree/start）扩展：扫描得到的整树规模。
  fileCount?: number;
  dirCount?: number;
  skippedCount?: number;
}

interface DiskUsage {
  filesystem: string;
  mount: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  percentUsed: number;
}

// 列类型移到 lib/sftpEntries（issue #34：owner/group 属主/属组列，默认关）。
type SftpSortColumn = "name" | "size" | "modified";

// 粘贴防护：内容含换行或达到该字符数时先确认（对齐 tiny-rdm TerminalPane 阈值）。
const PASTE_CONFIRM_CHAR_THRESHOLD = 200;
// SFTP 路径历史：每连接最多保留 10 条，存 pluginStore（宿主 host.storage；对齐 tiny-rdm pathHistory）。
// Upper bound for out-of-order terminal frames held while waiting for the
// missing sequence; the replay path re-delivers anything dropped beyond it.
const TERMINAL_PENDING_FRAME_LIMIT = 1024;
// #302 合帧上限：单次 drain 合并的数据段字节峰值。只约束单段拼接的内存
// 上限（超过就在帧间切段），不改变帧序与语义；xterm 写入另有 1MiB 节流帽。
const TERMINAL_MERGED_FLUSH_BYTES = 4 * 1024 * 1024;
// 命令历史 / 终端字号：pluginStore 持久化（敏感命令不入持久层；快速命令已迁 sidecar，见 QUICK_COMMANDS_KEY）。
const COMMAND_HISTORY_KEY = "ssh-command-history";
// 执行时间并行映射（Warp 式 history 面板的右侧相对时间）：command → 最近一次
// 执行时刻。不改 commandHistory（string[]）的形状——suggestion/ghost/批量命令条
// 多处消费零波及；时间只有面板用。
const COMMAND_HISTORY_TIMES_KEY = "ssh-command-history-times";
const COMMAND_HISTORY_META_KEY = "ssh-command-history-meta";
// 命令使用频次分桶（吸收 dbx-plugin-remotex 0.1.9，对标 motty Entry.Count）：
// 面板 ×N 徽标与建议频次排序共用；只记可持久化命令（敏感命令不计次）。
const COMMAND_HISTORY_COUNTS_KEY = "ssh-command-history-counts";
// 终端字号/字体族键移入 lib/terminalFont.ts（issue #31 字体单独设置）统一管理。
// SFTP 面板默认打开偏好：pluginStore 全局持久化（"false" = 新工作台仅终端）。
const SFTP_PANE_OPEN_KEY = "ssh-sftp-pane-open";
// 跨重启的布局/视图全局偏好（issue #178）：单键 JSON，记录最近一次的
// paneOrder / splitRatio / SFTP 面板开合 / 列显隐与列宽 / 显示隐藏文件 / 排序。
// writeWorkbenchState 写穿（persistState 防抖统一触发），restoreUiState 启动
// 水合为新工作台初始值；workbenchState 会话恢复字段存在时仍优先覆盖。
const WORKBENCH_LAYOUT_KEY = "ssh-workbench-layout";
// 目录跟随全局偏好：pluginStore 持久化（"true" = 新工作台初始即开启；per-tab
// 的 workbenchState.followDirectory 仍优先，恢复的 tab 不被全局值覆盖）。
const FOLLOW_DIRECTORY_KEY = "ssh-follow-directory";
// SFTP 自动连接偏好：pluginStore 持久化（"false" = 连接成功后不自动加载
// SFTP 目录；服务端未开 SFTP 时避免每次连接弹错误横幅，issue #179）。
const SFTP_AUTO_CONNECT_KEY = "ssh-sftp-auto-connect";
const DOWNLOAD_DIR_KEY = "ssh-download-directory";
// 是否默认下载到「下载保存目录」（默认开）；关闭则每次下载打开目录选择窗口。
const DOWNLOAD_USE_DEFAULT_KEY = "ssh-download-use-default-dir";
// 文件已存在时的处理策略：rename（自动重命名，默认）/ ask（询问我）/ overwrite（覆盖）。
const DOWNLOAD_CONFLICT_KEY = "ssh-download-conflict-policy";
// 上传并发（P1-5，1..10，默认 3）与重复目标策略（rename 默认）：sidecar
const SFTP_COMPAT_MODE_KEY = "ssh-sftp-compat-mode";
const SFTP_NAME_ENCODING_KEY = "ssh-sftp-name-encoding";
// 压缩传输（M33，gzip 混合方案）：策略三态（auto=智能综合判断含弱 CPU
// 门槛，默认 / on=始终尝试 / off=关闭）+ 生效阈值 MiB（默认 64，0=不限
// 下限）；sidecar preferences 同步，键名与后端白名单一致。
const TRANSFER_COMPRESS_MODE_KEY = "ssh-transfer-compress-mode";
const TRANSFER_COMPRESS_THRESHOLD_KEY = "ssh-transfer-compress-threshold-mib";
// 命令输入建议（P1-1）：开关 + 查询长度上下限；同一偏好链路持久化。
const SUGGESTIONS_ENABLED_KEY = "ssh-history-suggestions-enabled";
const SUGGESTIONS_MIN_CHARS_KEY = "ssh-history-suggestion-min-chars";
const SUGGESTIONS_MAX_CHARS_KEY = "ssh-history-suggestion-max-chars";
// 下载偏好的内存权威态：setup 早期（downloadUseDefaultDraft 初始化）就会被读，
// 必须声明在所有读取点之前（存储语义见下方 loadDownloadDir 一带的注释）。
const downloadDirState = ref("");
const downloadUseDefaultState = ref(true);
const downloadConflictState = ref<DownloadConflictPolicy>("rename");
// 上传并发/重复策略与命令建议的内存权威态（hydratePrefs 时被 sidecar 值覆盖）。
// M14-B 三键：会话级并发深度（1-8，默认 3）、老旧服务器兼容模式（默认关）、
// 文件名显示编码（auto/latin-1，默认 auto）。权威态在此，sidecar preferences 同步。
// 下载限速权威态（KiB/s，0=不限速）；sidecar preferences 同步。
const sftpCompatModeState = ref(false);
const sftpNameEncodingState = ref<SftpNameEncoding>("auto");
// 压缩传输（M33）：策略默认 auto、阈值默认 64 MiB（0=不限下限，上限 65536）。
const transferCompressModeState = ref<SftpCompressMode>("auto");
const transferCompressThresholdState = ref(64);
const suggestionsEnabledState = ref(true);
const suggestionMinCharsState = ref(1);
const suggestionMaxCharsState = ref(64);
// ghost 接受键（Warp 多键模型）：→ / Ctrl+F / Ctrl+E 整段、Ctrl+→ 逐词恒可用
// （lib/ghostAcceptKey.ts 匹配矩阵）；唯一可配置项是「Tab 接受建议」开关
// （Warp Tab key behavior），pluginStore 权威 + 内存态供按键分支与键帽回显。
// issue #108a 起 Ctrl+F 只在 ghost 建议可见待接受时作接受键，无 ghost 归终端
// 搜索（iTerm2 同位，resolveCtrlFRoute 判定）；→ / Ctrl+E 行为不变。
const ghostTabAccept = ref(loadGhostTabAccept());
// 键位胶囊（Warp accept-autosuggestion-hint 同位）的下拉菜单与展示标签。
const ghostKeycapMenuOpen = ref(false);
const ghostAcceptKeyLabel = computed(() => (ghostTabAccept.value ? "Tab" : "→"));
function setGhostTabAccept(value: boolean) {
  ghostTabAccept.value = value;
  saveGhostTabAccept(value);
}
// 「Ctrl+F 发送到远端 shell」（issue #332）：默认关（现状）；开启后 Ctrl+F
// 不再整段接受 ghost、不再打开终端搜索，一律透传远端（readline
// forward-char 等）。终端搜索仍走可配置热键（默认 Ctrl+Shift+F）。
const ctrlFPassthrough = ref(loadCtrlFPassthrough());
function setCtrlFPassthrough(value: boolean) {
  ctrlFPassthrough.value = value;
  saveCtrlFPassthrough(value);
}

// 存储迁移批 3：传输/下载/建议偏好消毒器已下沉 lib/preferencesMirror
// （镜像 schema 同处、可单测），App 统一从那里导入。
// —— AI 助手（Warp AI 对齐批，IMPL_PLAN_WARP_AI_TERMINAL）——
// 设置权威值 pluginStore（单键 JSON），内存态供门控与设置页回显；bridge 能力
// 位挂载后再探一次（桥 bootstrap 与 UI 挂载同批完成），运行时调用点各做新鲜
// 探测（aiBridgeOk），不受挂载时序影响。
const aiSettingsState = ref<AiSettings>(loadAiSettings());
const aiBridgeReady = ref(false);
const aiSearchState = ref<AiSearchState>(createAiSearchState());
// `#` 直连生成的等待态（2026-10-02 反馈：发起后无任何提示，用户不知道在等
// AI 返回）：pending 期间输入冻结（全部吞键）、提示条切 loading 形态、Esc
// 本地放弃（放弃 = 过期令牌，迟到的结果不回填）；generateText 无取消桥
// （宿主扩展清单项），放弃只能做到「结果不插入」。
const aiSearchPending = ref(false);
const aiSearchPendingQuery = ref("");
let aiSearchToken = 0;
const aiSearchAnchor = ref<SuggestionAnchor | null>(null);
// 修复条状态：command/exitCode/output 已是脱敏后快照（触发时一次成型），
// anchorY 为触发光标行顶（相对 terminal-host），bottom 样式按它落位。
const aiFixBar = ref<{ command: string; exitCode: number; output: string; anchorY: number } | null>(null);
// 执行期输出采集（仅 fix 开启时有意义；采集与解码器随会话复位）。
const aiOutputCapture = new TailCapture();
let aiOutputDecoder = new TextDecoder("utf-8", { fatal: false });
function aiBridgeOk(): boolean {
  return aiBridgeAvailable(window.dbxPlugin);
}
function updateAiSettings(patch: Partial<AiSettings>) {
  aiSettingsState.value = sanitizeAiSettings({ ...aiSettingsState.value, ...patch });
  saveAiSettings(aiSettingsState.value);
}
// 工具栏按钮可配置隐藏（issue #309）：默认全显示（false 才落盘），设置·终端
// 「工具栏按钮」分组逐按钮开关，权威值 pluginStore（单键 JSON）。隐藏只收敛
// 主工作台工具条视觉密度，功能仍经既有入口可达；核心入口不进清单。
const toolbarVisibilityState = ref<ToolbarVisibility>(loadToolbarVisibility());
function setToolbarButtonVisible(id: ToolbarButtonId, visible: boolean) {
  toolbarVisibilityState.value = { ...toolbarVisibilityState.value, [id]: visible };
  saveToolbarVisibility(toolbarVisibilityState.value);
}
/** 模板门控辅助：隐藏 = 显式 false；常显按钮不进清单恒 true。 */
function toolbarButtonVisible(id: ToolbarButtonId): boolean {
  return toolbarVisibilityState.value[id] !== false;
}
function resetAiFixConsent() {
  updateAiSettings({ fixConsent: false });
  showNotice(t("aiSettings.resetConsentDone"));
}
/** AI 上下文公共位（多语言 / 多系统 / 多 shell，Warp AI 对齐批）：locale 让
 *  LLM 以终端用户语言回答；shell 语义是命令生成的关键——本地终端取 shell
 *  偏好（basename）与平台口径，SSH 只在提示符采样判出 PowerShell/cmd 时带
 *  （复用补全的采样，不为 AI 另写探测；远端 OS 刻意不发探测命令，AI 从输出
 *  推断——诚实省略优于猜测）。 */
function aiContextExtras() {
  const extras: Record<string, unknown> = { locale: locale.value };
  if (connectionId.value) extras.connectionId = connectionId.value;
  if (terminalCwd.value) extras.cwd = terminalCwd.value;
  if (isLocalMode.value) {
    const shellProgram = localShellPref.value || localShells.value.find((entry) => entry.isDefault)?.program;
    if (shellProgram) extras.shell = shellProgram.split(/[\\/]/).pop();
    const platform = typeof navigator !== "undefined" ? navigator.platform.toLowerCase() : "";
    extras.os = applePlatform ? "macos" : platform.includes("win") ? "windows" : "linux";
  } else {
    const sniffed = sniffTerminalShell();
    if (sniffed) extras.shell = sniffed;
  }
  return extras;
}

// Apple 平台判定（Cmd 为主修饰键）：既有的全选语义与新增的快捷键默认键位都要用，
// 因此在此单点声明，供后面的偏好初始值与终端选项复用。
const applePlatform = isApplePlatform();
// decoration 引擎护栏：全局在档 decoration 上限（超限停止本帧注册）。
const HIGHLIGHT_DECORATION_LIMIT = 400;
// rAF 节流目标：≤30fps（约 33ms 一帧）。
const HIGHLIGHT_SCAN_MIN_INTERVAL_MS = 33;

type TerminalSearchMatchState = "idle" | "match" | "no-match";

const terminalHost = ref<HTMLElement>();
const sftpPane = ref<HTMLElement>();
const paneContainer = ref<HTMLElement>();
const zmodemInput = ref<HTMLInputElement>();
const hostContext = ref<Record<string, unknown>>({});
let transportReuseState = createSessionTransportReuseState({});
// Bottom dock panel surface (surface=panel, host §8.3): hide the workbench identity block so the panel
// and focus the terminal itself; multi-open/shell switching goes through the panel "+" menu (bridge openWorkbench opens another panel).
// Declared early: the batch bar / sftp pane initializers below must know the surface at setup time.
// 宿主表面词表（开放集合，未知回退）："tab" 主工作台多标签 / "dock" 底部栏
// （2026-09-30 起，旧值 "panel" 兼容期保留）/ "sidebar-left|right" / "window" 预留。
const panelSurface = computed(() => hostContext.value.surface === "dock" || hostContext.value.surface === "panel");
// 宿主未下发 appearance 前的兜底：DBX `.dark` 规范令牌。
const appearance = ref(resolveAppearance());
const terminalState = ref<"connecting" | "connected" | "disconnected" | "error">("connecting");
const terminalError = ref("");
// 连接卡片：用户取消（在途 open 无法中止，仅切换 UI 态并在 promise 落地后回收
// 孤儿会话）、Show logs 展开态与连接尝试日志（环形 200 条，跨尝试保留历史）。
const connectCancelled = ref(false);
// 连接成功后立即揭示终端；success 标记只用于非阻塞的视觉状态。
const connectSucceeded = ref(false);
// 手动重连撞上 "Connection is not active"（sidecar 注册表丢凭据）：卡片保持
// connecting 态并提示用户在 DBX 侧边栏重开连接，插件在有界窗口内自动轮等待宿主重放凭据。
const inactiveWaiting = ref(false);
const connectLogsOpen = ref(false);
const connectLog = createConnectLog();
const sftpError = ref("");
const sftpErrorRetry = ref<(() => void) | null>(null);
const sftpErrorOpen = ref(false);
const sftpErrorKey = ref(0);
const notice = ref("");
const noticeActions = ref<Array<{ label: string; run: () => void }>>([]);
const noticeOpen = ref(false);
const noticeKey = ref(0);
const session = ref<SessionInfo>();
const currentPath = ref("/");
const entries = shallowRef<SftpEntry[]>([]);
const selectedPath = ref("");
const loadingFiles = ref(false);
const hostKeyPrompt = ref<HostKeyPrompt>();
const rememberHostKey = ref(true);
const splitRatio = ref(58);
const paneOrder = ref<SshWorkbenchPaneOrder>("terminal-left");
// 布局方向偏好（issue #187）：auto 沿用 CSS 断点（窄屏上下/宽屏左右）；
// vertical 始终上下（终端在上、SFTP 在下），horizontal 始终左右。持久化走
// WORKBENCH_LAYOUT_KEY 布局偏好档（与 paneOrder 同层，writeWorkbenchState 写穿）。
const paneDirection = ref<PaneDirectionPref>("auto");
// SFTP 面板可见性：每个工作台即时开关（写入 workbenchState）；
// 新工作台的初始值取全局"默认打开"偏好（pluginStore）。
const sftpPaneOpen = ref(loadSftpPaneDefaultOpen());
const sftpPaneDefaultOpen = ref(loadSftpPaneDefaultOpen());
// 本会话是否已成功加载过 SFTP 目录：自动连接关闭时，手动打开面板的瞬间
// 据此惰性补载（每会话一次，断开重置）。
const sftpListingLoaded = ref(false);
const sftpAutoConnect = ref(loadSftpAutoConnect());
// sftp/home 探测结果：quick tab 置顶展示（获取失败时该项隐藏）。
const sftpHomePath = ref("");
// 终端行为偏好（对标 Tabby「Terminal」页）：右键语义、剪贴板、响铃、渲染细项，
// 单键 pluginStore 持久化（宿主 host.storage → localStorage 降级）；选中复制
// 是其一个字段（旧键镜像保降级，见 LEGACY_SELECT_COPY_KEY）。
const terminalBehavior = ref<TerminalBehaviorSettings>(loadTerminalBehavior());
/** 选中复制（既有消费点：选区变更钩子与设置页开关）。 */
const termSelectCopy = computed(() => terminalBehavior.value.copyOnSelect);
// 终端快捷键绑定（对标 Tabby「Hotkeys」页）：平台默认 + 用户改写，单键持久化。
const terminalHotkeys = ref<TerminalHotkeyBindings>(loadTerminalHotkeys(applePlatform));
const { sftpHotkeys } = useSftpHotkeys(); // SFTP 面板快捷键（#337）：与设置页共享的惰性单例
// 沙箱宿主读不到系统剪贴板：右键粘贴的降级链靠这份插件视图内的复制副本。
const terminalCopyCache = createTerminalCopyCache();
const followDirectory = ref(loadDirectoryFollowPref());
// 终端 shell 最近一次上报的 cwd（OSC 7 / OSC 633 Cwd，无论跟随开关是否打开
// 都记录）：终端拖拽上传的「当前目录」落点解析靠它，避免误用 SFTP 面板的
// 浏览目录（初始值 "/"，拼根路径会被服务器以权限拒绝）。
const terminalCwd = ref("");
const directoryTrackingSupported = ref<boolean | undefined>();
const SFTP_SHOW_PERMISSIONS_KEY = "ssh-sftp-show-permissions";
const showSftpPermissions = ref(parseSftpPermissionVisibility(pluginStore.getItem(SFTP_SHOW_PERMISSIONS_KEY)));
// issue #360 紧凑行高：纯前端 pluginStore 单键（同 showSftpPermissions 家族）。
// 紧凑档行高 28px 且隐藏权限行；虚拟窗口行高经 sftpFileRowHeight 与 CSS 同源。
const SFTP_COMPACT_ROWS_KEY = "ssh-sftp-compact-rows";
const sftpCompactRows = ref(pluginStore.getItem(SFTP_COMPACT_ROWS_KEY) === "true");
// 行高三档与 style.css 的 .file-row 高度保持同源：紧凑 28 / 隐藏权限 32 / 默认 44。
const sftpFileRowHeight = computed(() => (sftpCompactRows.value ? 28 : showSftpPermissions.value ? 44 : 32));
// 文件浏览（双击文件行为）：preview=预览（默认）/ edit=直接进编辑态。纯前端
// 偏好（不入 sidecar preferences 白名单），默认不落键；权威态在此，设置弹窗
// 经 transferPrefs 适配器读写，双击链路经 useFilePreview 消费。
const SFTP_DOUBLE_CLICK_ACTION_KEY = "ssh-sftp-double-click-action";
const sftpDoubleClickAction = ref<SftpDoubleClickAction>(parseSftpDoubleClickAction(pluginStore.getItem(SFTP_DOUBLE_CLICK_ACTION_KEY)));
const visibleColumns = ref<SftpColumn[]>([...DEFAULT_VISIBLE_COLUMNS]);
/** 列顺序（名称列 + 可选列，含隐藏列）；表头拖拽排序后持久化。 */
const sftpColumnOrder = ref<SftpListColumn[]>([...DEFAULT_LIST_COLUMN_ORDER]);
/** 列菜单只列可选列，顺序跟随用户拖拽结果。 */
const orderedOptionalColumns = computed<SftpOptionalColumn[]>(() =>
  sftpColumnOrder.value.filter((column): column is SftpOptionalColumn => column !== "name"),
);
/** 每列当前宽度（px）。 */
const sftpColumnWidths = reactive<Record<SftpColumn, number>>({ ...DEFAULT_COLUMN_WIDTHS });
/** 名称列宽度（px）；null = 未拖过，弹性填充剩余空间。 */
const sftpNameWidth = ref<number | null>(null);
/** 正在拖拽的列（含 name）；null 表示没在拖。 */
const sort = ref<{ column: SftpSortColumn; direction: "asc" | "desc" }>({ column: "name", direction: "asc" });
// 传输队列核心：任务账本/进度/暂停取消/偏好收口在 composables/useTransferQueue。
const {
  TRANSFER_CONCURRENCY_KEY,
  TRANSFER_MAX_ACTIVE_KEY,
  TRANSFER_DOWNLOAD_LIMIT_KEY,
  TRANSFER_DUPLICATE_KEY,
  transferTasks,
  pausedTaskIds,
  transferPanelOpen,
  transferSpeeds,
  transferHistoryMenu,
  transferConcurrencyState,
  transferMaxActiveState,
  transferDownloadLimitState,
  transferDuplicateState,
  cancelledTransferTasks,
  uploadAckWaiters, recordUploadAck, recordUploadFailure, waitForTransferCompletion, abandonTransferWaiters,
  downloadChunkWaiters,
  updateTransfer,
  transferList,
  activeTransfers,
  restoreTransfers,
  reconcileActiveTransfers,
  refreshTransferPanel,
  loadTransferConcurrency,
  persistTransferConcurrency,
  loadTransferDuplicatePolicy,
  persistTransferDuplicatePolicy,
  loadTransferMaxActive,
  persistTransferMaxActive,
  loadTransferDownloadLimit,
  persistTransferDownloadLimit,
  uploadSource,
  waitWhilePaused,
  toggleTransferPause,
  cancelTransfer,
} = useTransferQueue({
  t: (key, values) => t(key, values),
  showError,
  session, currentPath, panelSurface,
  resolveUploadDuplicateName: (name, targetDir, askOptions) => resolveUploadDuplicateName(name, targetDir, askOptions),
  joinRemote, writeU64, syncPrefs,
  refreshTransferHistory: () => refreshTransferHistory(),
  refreshResumableUploads: () => refreshResumableUploads(),
  // UploadSudo：sudo 模式 + 可写连接时上传走 sudo 车道（sudo/upload/*）。
  // 只读连接不切——sudo 族对只读 fail closed，普通下载/上传可读目标不受影响。
  sudoUpload: () => sudoMode.value && canWrite.value,
});
const columnsOpen = ref(false);
const sudoMode = ref(false);

const deleteTarget = ref<SftpEntry>();
const deleteSubmitting = ref(false);
const dragActive = ref(false);
// Terminal-local drag overlay: true only while files are dragged over the
// terminal pane and the drop can actually be accepted (writable session).
const terminalDragActive = ref(false);
// 窗口级兜底（issue #197）：拖拽离开 webview 窗口或被 Esc 取消时，最后一次
// dragleave 的 relatedTarget 为空——无论高亮来自哪条链路（面板 DOM 事件或宿主
// 桥 onDragState）都复位，SFTP 面板不再停留在「上传」悬浮层。子元素间移动的
// leave relatedTarget 非空，不会误触发。
function resetDragHighlightOnWindowLeave(event: DragEvent) {
  if (event.relatedTarget) return;
  dragActive.value = false;
  terminalDragActive.value = false;
}
// 右键菜单由 reka ContextMenu 承载（定位/碰撞/Esc/外点关闭均交给 reka）；
// 这里只保留受控 open 状态与负载数据，坐标由 trigger 从原生事件捕获。
const terminalMenuOpen = ref(false);
// 行右键菜单：selection 为打开菜单瞬间的多选快照（>1 时切换为批量区）。
const fileMenu = ref<{ entry: SftpEntry; selection: string[] }>();
// 文件列表空白处右键：新建文件夹 / 新建文件 / 刷新（拦截浏览器默认菜单）。
const blankMenu = ref(false);
// 侧栏（目录树/快捷路径）行右键：打开 / 复制路径 / 复制文件名 / 压缩。
const sideMenu = ref<{ path: string }>();
const commandRunning = ref(false);
// 命令历史按作用域隔离（scope = 连接 id；本地/串口终端各占固定桶）：↑ history
// 面板/建议/ghost/批量命令条只读当前作用域的桶，多终端（多连接）历史不再互串
// ——以终端的历史为准。三个 pluginStore 键保持单键（宿主 storage 无列键、
// 按连接动态键不可声明，同 ssh-docker-engine 先例），值内分桶；旧版全局环
// 一次性迁入 local 桶，SSH 连接以各自 shell 历史文件回填（loadRemoteShellHistory）。
// scope 引用后段声明的 connectionId/serialSession——可写 computed 惰性求值，
// 首读在挂载后，无 TDZ 问题（watch 则必须放 setup 尾部，同 promptHints 先例）。
const HISTORY_SCOPE_LOCAL = "local";
const HISTORY_SCOPE_SERIAL = "serial";
const historyScope = computed(
  () => connectionId.value || (serialSession.value ? HISTORY_SCOPE_SERIAL : HISTORY_SCOPE_LOCAL),
);
const EMPTY_HISTORY_RING: string[] = [];
const EMPTY_HISTORY_TIMES: Record<string, number> = {};
const EMPTY_HISTORY_META: Record<string, import("./lib/historyPanel").HistoryMetaRow> = {};
const EMPTY_HISTORY_COUNTS: Record<string, number> = {};
// 历史显示条数（issue #192）：命令环上限，设置弹窗可配（10..1000，默认 100）。
// 权威态在此（采集口 pushCommandHistory / 水合 sanitize / shell 历史合并
// mergeShellHistory 三处穿参）；SettingsDialog 数字行自治读写 pluginStore
// 后经 update:command-history-limit 上抛，收紧时各桶立即裁剪并落盘。
const COMMAND_HISTORY_LIMIT_STORE_KEY = "ssh-command-history-limit";
function loadCommandHistoryLimitFromStore(): number {
  try {
    return sanitizeCommandHistoryLimit(pluginStore.getItem(COMMAND_HISTORY_LIMIT_STORE_KEY));
  } catch {
    return COMMAND_HISTORY_LIMIT;
  }
}
const commandHistoryLimit = ref(loadCommandHistoryLimitFromStore());
function applyCommandHistoryLimit(next: number) {
  const limit = sanitizeCommandHistoryLimit(next);
  commandHistoryLimit.value = limit;
  // 收紧立即生效：各桶裁到新上限（最新在前，裁最旧），times/meta 以命令环
  // 为准的修剪在随后 persist 中自然跟进。
  historyBuckets.value = trimCommandHistoryBuckets(historyBuckets.value, limit);
  // 次数分桶随命令环裁剪：环里已不存在的命令次数一并淘汰（fork 0.1.9 口径）。
  historyCountsBuckets.value = trimHistoryCountsBuckets(historyCountsBuckets.value, historyBuckets.value);
  persistCommandHistory();
  persistCommandHistoryTimes();
  persistCommandHistoryMeta();
  persistCommandHistoryCounts();
}
const historyBuckets = ref<Record<string, string[]>>(loadCommandHistoryBuckets());
const historyTimeBuckets = ref<Record<string, Record<string, number>>>(loadCommandHistoryTimesBuckets());
const historyMetaBuckets = ref<Record<string, Record<string, import("./lib/historyPanel").HistoryMetaRow>>>(loadCommandHistoryMetaBuckets());
const historyCountsBuckets = ref<Record<string, Record<string, number>>>(loadCommandHistoryCountsBuckets());
// 当前作用域的活跃视图（可写 computed）：采集/清空/回填照旧写这三个名字，
// 落点即当前连接的桶；缺桶时返回稳定空对象，避免消费方被新引用反复触发。
const commandHistory = computed<string[]>({
  get: () => historyBuckets.value[historyScope.value] ?? EMPTY_HISTORY_RING,
  set: (next) => {
    historyBuckets.value = { ...historyBuckets.value, [historyScope.value]: next };
  },
});
// 命令 → 最近执行时刻（Warp 式 history 面板相对时间的数据面），与命令环同采集口推进。
const commandHistoryTimes = computed<Record<string, number>>({
  get: () => historyTimeBuckets.value[historyScope.value] ?? EMPTY_HISTORY_TIMES,
  set: (next) => {
    historyTimeBuckets.value = { ...historyTimeBuckets.value, [historyScope.value]: next };
  },
});
// 富元数据映射（批 4d，Warp command search 同位）：命令 → {时长, 退出码}，
// OSC 633 D 帧写入；并行结构与时间映射同款，随其持久化。
const commandHistoryMeta = computed<Record<string, import("./lib/historyPanel").HistoryMetaRow>>({
  get: () => historyMetaBuckets.value[historyScope.value] ?? EMPTY_HISTORY_META,
  set: (next) => {
    historyMetaBuckets.value = { ...historyMetaBuckets.value, [historyScope.value]: next };
  },
});
// 命令 → 累计执行次数（频次排序与面板 ×N 徽标的数据面），与命令环同采集口推进。
const commandHistoryCounts = computed<Record<string, number>>({
  get: () => historyCountsBuckets.value[historyScope.value] ?? EMPTY_HISTORY_COUNTS,
  set: (next) => {
    historyCountsBuckets.value = { ...historyCountsBuckets.value, [historyScope.value]: next };
  },
});
// 快速命令：用户自定义片段（≤200 条），全局存储在插件数据目录（sidecar），
// 所有连接/工作台共享；状态与 PTY 写入语义收口在 composables/useQuickCommands。
const {
  quickCommands,
  quickSaving,
  quickImportBusy,
  hydrateQuickCommands,
  deleteQuickCommand,
  sendQuickCommand,
  pasteQuickCommand,
  sendSudoRefresh,
  saveQuickCommand,
  renameQuickCommandGroupById,
  dissolveQuickCommandGroupById,
  importQuickCommands,
} = useQuickCommands({
  t: (key, values) => t(key, values),
  showNotice,
  showError,
  session,
  commandRunning,
  terminalTransferBusy: () => terminalTransferBusy.value,
  terminal: () => terminal,
  trackPendingInput,
  sendTerminalBytes,
  // 惰性求值：hideGhostSuggestion 由下方 useGhostSuggest 解构（issue #196，
  // 快捷指令程序化写入前消除行内 ghost，防残影重锚到底部光标行）。
  hideGhostSuggestion: () => hideGhostSuggestion(),
});
const quickMenuOpen = ref(false);
// Termius Snippets 式面板状态：搜索过滤 / 卡片展开。
const quickSearch = ref("");
const quickExpandedId = ref<string | null>(null);
const filteredQuickCommands = computed(() => filterQuickCommands(quickCommands.value, quickSearch.value));
// 分组视图（issue #201）：派生组 + 折叠态（会话内 UI 态，不持久化）。仅一条
// 未分组时不渲染组头（等同旧扁平视图，避免噪声）；有真实分组才分组展示。
const groupedQuickCommands = computed<QuickCommandGroupView[]>(() => groupQuickCommands(filteredQuickCommands.value));
const quickHasRealGroups = computed(() => quickCommandGroupCount(quickCommands.value) > 0);
const quickCollapsedGroups = ref<string[]>([]);
function toggleQuickGroupCollapse(groupId: string) {
  const index = quickCollapsedGroups.value.indexOf(groupId);
  if (index >= 0) quickCollapsedGroups.value.splice(index, 1);
  else quickCollapsedGroups.value.push(groupId);
}
function quickGroupName(group: QuickCommandGroupView): string {
  return group.id ? group.name : t("quickCommandsUngrouped");
}
const quickCommandGroupSummary = computed(() => t("quickCommandsGroupSummary", { groups: quickCommandGroupCount(quickCommands.value), count: quickCommands.value.length }));
// 命令建议 + 结构化补全（FIG wave-1）：浮层/引擎/调度中枢收口在
// composables/useCommandSuggestions。
const {
  suggestionOpen,
  suggestionItems,
  suggestionActiveIndex,
  suggestionAnchor,
  suggestionQuery,
  suggestionViewport,
  completionOpen,
  completionItems,
  completionActiveIndex,
  activateCompletion,
  completionAnchor,
  completionLoading,
  closeSuggestions,
  handleSuggestionKey,
  handleCompletionKey,
  refreshSuggestionsAfterInput,
  refreshCompletionMenu,
  openCompletionsManually,
  sniffTerminalShell,
  replaceTerminalLineWith,
  fillSuggestion,
  acceptCompletionRow,
  syncSuggestionAnchorsOnSettle,
  readTerminalCellFrame,
  readTerminalSuggestionAnchor,
  completionController,
  lastTerminalCommand,
  resetSuggestionsForSession,
  ignoreSuggestion,
} = useCommandSuggestions({
  terminal: () => splitSuggestionTerminal(),
  getTerminalHost: () => splitSuggestionHost(),
  sendTerminalBytes: (data) => sendSuggestionTerminalBytes(data),
  getPendingTerminalInput: () => (splitSuggestionPaneId() ? splitSuggestionState()?.line ?? "" : pendingTerminalInput),
  isInputLineTrusted: () => (splitSuggestionPaneId() ? !splitSuggestionState()?.tracker.untrusted : !lineTrustTracker.untrusted),
  getLocale: () => locale.value,
  setPendingTerminalInput: (value) => setSuggestionPendingInput(value),
  commandRunning,
  isCommandRunning: () => (splitSuggestionPaneId() ? false : commandRunning.value),
  isTerminalTransferBusy: () => (splitSuggestionPaneId() ? false : terminalTransferBusy.value),
  terminalCwd, commandHistory, quickCommands, commandHistoryCounts,
  suggestionsEnabledState, suggestionMinCharsState, suggestionMaxCharsState,
  session,
  getSessionId: () =>
    splitSuggestionPaneId()
      ? splitSuggestionPane()?.sessionId ?? ""
      : session.value?.sessionId ?? localSession.value?.sessionId ?? serialSession.value?.sessionId ?? "",
  getSshSessionId: () => (splitSuggestionPaneId() ? undefined : session.value?.sessionId),
  getLocalSessionId: () => (splitSuggestionPaneId() ? undefined : localSession.value?.sessionId),
  // issue #317：本地 Windows shell（PSReadLine/cmd 不认 Ctrl+U 清行）的
  // 行清字节能力兜底；SSH 会话（含分屏窗格）恒 null（readline Ctrl+U 语义不变）。
  getLocalShellEraseKind: () =>
    splitSuggestionPaneId() ? null : isLocalMode.value ? shellKindFromProgramName(localSession.value?.shell) : null,
  persistCommandHistory,
  isHistoryPanelOpen: () => historyPanelOpen.value,
  updateHistoryPanelFilter,
  pushTerminalCommandHistory,
  syncHistoryPanelAnchor: () => { historyPanelAnchor.value = readTerminalSuggestionAnchor(); },
  // 数据分工（#138 批 2）：ghost 开启时前缀延伸命中让位行内 ghost，模糊
  // 浮层不弹。ghostEnabled 在下方 useGhostSuggest 才创建，惰性求值闭包
  // 仅在 onData 期调用，无初始化顺序问题；分屏窗格不做行内 ghost，关闭
  // 让位后历史建议/结构化补全照常显示。
  inlineGhostActive: () => (splitSuggestionPaneId() ? false : ghostEnabled.value),
  // 终端交互提示待答（issue #150 及其反馈扩展）：询问输入/选择处不开建议/补全。
  isInteractivePromptPending: () => interactivePromptGatePending(splitSuggestionTerminal()),
});

// —— 快速命令数据面（M32-A3）：RPC 全部留在 App，编辑器/导入视图在
// QuickCommandsSection（设置·终端），经 SettingsDialog 上抛意图。 ——

// 导出（issue #371）：序列化为导入可回读的 JSON（[{name,command}]）后经宿主
// saveFile / fileTransfer / 浏览器兜底落盘——复用 ImportWizard 的导出通道
// （lib/sanitizedDownload.ts，沙箱内不尝试浏览器下载）。
async function exportQuickCommands() {
  try {
    const bytes = new TextEncoder().encode(serializeQuickCommandExport(quickCommands.value));
    const result = await exportSanitizedJson(bytes, "quick-commands.json");
    if (result !== "cancelled") showNotice(t("quickCommandsExportDone", { count: quickCommands.value.length }));
  } catch (cause) {
    showError(cause);
  }
}



function toggleQuickExpand(id: string) {
  quickExpandedId.value = quickExpandedId.value === id ? null : id;
}
// 批量发送命令条（Electerm quick-command bar 风格）：常驻贴在终端底部，回车
// 生效只读门禁（来自 ssh/sessions/list 行的 readOnly：表单 read_only ∥
// 宿主标准 read_only）。后端门禁为权威来源，前端据此禁用写操作。
const connectionReadOnly = ref(false);
const settingsOpen = ref(false);
// reka Select 不接受空串 option value（空串 = 未选中占位）；空值选项用哨兵值双向映射。
const SELECT_EMPTY_SENTINEL = "__empty__";
const auditOpen = ref(false);
const profilesOpen = ref(false);
const chmodTarget = ref<SftpEntry>();
const chmodDraft = ref("");
const chmodSubmitting = ref(false);
const diskUsage = ref<DiskUsage>();
const searchOpen = ref(false);
// 打开搜索面板时的种子状态：选区首行预填 + 持久化的选项开关（见 openTerminalSearch）。
const searchSeedQuery = ref("");
const searchSeedOptions = ref<TerminalSearchOptions>(sanitizeSearchOptions(null));
const searchMatchState = ref<TerminalSearchMatchState>("idle");
const searchResultIndex = ref(0);
const searchResultCount = ref(0);
// Quick Select Mode（WT-1，对标 WezTerm）：注册表动作 quick-select 唤起，
// Warp 式 history 面板（↑ 唤起，对标 Warp command history）：commandHistory
// 可视化快速回填（选中即回填不执行，行内容与面板高亮恒一致）。打开后焦点
// 留在命令行（#138 交互跟进），↑↓/Enter/Tab/Esc 由 App 的面板分支统一消费；
// 搜索框点击聚焦后字符键实时过滤，其余按键放行。
const historyPanelOpen = ref(false);
// 历史面板功能开关（issue #169）：默认开（现状）；关闭后面板整体不可唤起
// （Ctrl+R / Ctrl+Shift+H 走 shell 原生反向搜索），提示符下的裸 ↑ 是否唤起
// 另由独立开关控制（见 historyPanelArrowUpInvoke，issue #108 反馈二）。
// 命令历史采集与建议浮层是独立功能（各有开关），不受此键影响。SettingsDialog
// 开关行自治持久化（pluginStore: ssh-history-panel-enabled），这里只握内存
// 权威态（两端各自水合同一键）。
const historyPanelEnabled = ref(loadHistoryPanelEnabledPref());
function loadHistoryPanelEnabledPref(): boolean {
  try {
    return pluginStore.getItem("ssh-history-panel-enabled") !== "0";
  } catch {
    return true;
  }
}
function setHistoryPanelEnabled(next: boolean) {
  historyPanelEnabled.value = next;
}
// 裸 ↑ 唤起独立开关（issue #108 反馈二）：默认开，叠加 Warp 式正向证据门
// （integratedPromptIdle）——堡垒机等非集成会话拿不到证据，↑ 恒透传，无需
// 用户感知此开关；面板另有 command-history 热键（默认 Ctrl+R /
// Ctrl+Shift+H）唤起。偏好写穿在 SettingsDialog（pluginStore:
// ssh-history-panel-arrow-up），这里只握内存权威态。面板已开着时 ↑↓ 导航
// 不受此开关影响。
const historyPanelArrowUpInvoke = ref(loadHistoryPanelArrowUpInvokePref());
function loadHistoryPanelArrowUpInvokePref(): boolean {
  try {
    return pluginStore.getItem("ssh-history-panel-arrow-up") !== "0";
  } catch {
    return true;
  }
}

// 手动输入联动（issue #216）：面板开着时在终端打字——true（默认）收起面板
// 不遮挡输入行；false 面板常驻并按输入行实时过滤（高亮锚定底部最匹配项）。
// 同 enabled 的两端自治模式：SettingsDialog 写穿 pluginStore，这里只握内存
// 权威态（各自水合同一键 ssh-history-panel-type-close）。
const historyPanelTypeClose = ref(loadHistoryPanelTypeClosePref());
function loadHistoryPanelTypeClosePref(): boolean {
  try {
    return pluginStore.getItem("ssh-history-panel-type-close") !== "0";
  } catch {
    return true;
  }
}
function setHistoryPanelArrowUpInvoke(next: boolean) {
  historyPanelArrowUpInvoke.value = next;
}

function setHistoryPanelTypeClose(next: boolean) {
  historyPanelTypeClose.value = next;
}
// 热键唤起时置 true（挂载即聚焦搜索框，批 3d）；裸 ↑ 唤起恒 false。
const historyPanelFocusSearch = ref(false);
// 面板内搜索框的 query（点击聚焦后打字即过滤；关闭随面板清空）。
const historyPanelQuery = ref("");
// 前缀模式（Warp ↑ 前缀搜索同位）：裸 ↑ 打开时以打开前的真实输入行为过滤
// 词（屏幕对账取行，见 openHistoryPanel），此后终端打字实时收窄（refine
// HistoryPanelFromInput）、搜索框获得输入即切回模糊模式。热键入口与空行
// 打开恒为模糊全量视图。
const historyPanelPrefixMode = ref(false);
const historyPanelEntries = ref<HistoryPanelEntry[]>([]);
const historyPanelActiveIndex = ref(0);
const historyPanelAnchor = ref<SuggestionAnchor | null>(null);
// 打开前的输入行快照：选中同步会改写行缓冲，取消导航（Esc / 底部再 ↓）时
// 原样恢复，等价 shell readline 的历史栈回退。原始屏幕回显也留一份：模型
// 不跟踪 Alt+./Ctrl+Y 这类 readline 编辑，空历史导入回填前用它判断输入行
// 是否被用户动过。
let historyPanelOriginalLine = "";
let historyPanelOriginalEcho: string | null = null;
const pasteConfirm = ref<PasteConfirmation>();
// 终端拖入文件的落点询问：null 表示取消；"cwd" 用解析后的 shell/SFTP 当前
// 目录（resolveDropTargetDir：终端 cwd 跟随 → SFTP home → 面板当前目录），
// 弹窗展示解析结果；{ dir } 是用户输入的目标目录（文件原名落其下）。
const terminalFontSize = ref(appearance.value.terminal.fontSize);
// 终端字体单独设置（issue #31）：字体族/字号的用户覆盖，null 字段 = 跟随宿主。
// setup 期读取安全：loadTerminalFontOverride 经 pluginStore（内部全 guarded，
// opaque origin 不抛错），见 lib/terminalFont.ts 说明。
const terminalFontOverride = ref<TerminalFontOverride>(loadTerminalFontOverride());
// 终端外观偏好（对标 Tabby 的 Settings → Appearance）：配色方案两槽（随宿主
// 亮暗自动切换）、底色策略、字体间距、光标形态与多套主题快照。默认态为
// schemeSource: "host"，即不启用任何方案、行为与既有版本完全一致。
//
// 字体字段（font）不在此持久化状态里作为真相：权威态是 terminalFontOverride
// （Ctrl+滚轮缩放也写它）。读取时用 terminalAppearanceState 覆盖合成，避免
// 「缩放改过字号后主题仍高亮」这类双真相漂移。
const terminalAppearance = ref<TerminalAppearanceState>(loadTerminalAppearance());
const terminalAppearanceState = computed<TerminalAppearanceState>(() => ({
  ...terminalAppearance.value,
  font: { family: terminalFontOverride.value.fontFamily, size: terminalFontOverride.value.fontSize },
}));
// 当前配置命中的主题 id（null = 已改动，不再等于任何预设/我的主题）。
const activeAppearanceThemeId = computed(() => activeProfileId(terminalAppearanceState.value));
// 设置弹窗（独立组件 SettingsDialog）：实例 ref 用于 Esc 内联分层消费与
// 下载草稿回填；下载偏好权威态在本组件，经适配器交给组件读写。
const settingsDialog = ref<InstanceType<typeof SettingsDialog>>();
const downloadPrefsAdapter = {
  loadDir: loadDownloadDir,
  loadUseDefault: loadDownloadUseDefaultDir,
  loadConflict: loadDownloadConflictPolicy,
  persistDir: persistDownloadDir,
  persistUseDefault: persistDownloadUseDefaultDir,
  persistConflict: persistDownloadConflictPolicy,
};
// 传输并发/重复策略与命令建议的读写适配器（权威态在本组件，同下载偏好）。
const transferPrefsAdapter = {
  loadConcurrency: loadTransferConcurrency,
  loadDuplicatePolicy: loadTransferDuplicatePolicy,
  persistConcurrency: persistTransferConcurrency,
  persistDuplicatePolicy: persistTransferDuplicatePolicy,
  loadMaxActive: loadTransferMaxActive,
  persistMaxActive: persistTransferMaxActive,
  loadDownloadLimit: loadTransferDownloadLimit,
  persistDownloadLimit: persistTransferDownloadLimit,
  loadCompatMode: loadSftpCompatMode,
  persistCompatMode: persistSftpCompatMode,
  loadNameEncoding: loadSftpNameEncoding,
  persistNameEncoding: persistSftpNameEncoding,
  loadCompressMode: loadTransferCompressMode,
  persistCompressMode: persistTransferCompressMode,
  loadCompressThreshold: loadTransferCompressThreshold,
  persistCompressThreshold: persistTransferCompressThreshold,
  loadDoubleClickAction: loadSftpDoubleClickAction,
  persistDoubleClickAction: persistSftpDoubleClickAction,
};
const suggestionPrefsAdapter = {
  loadEnabled: loadSuggestionsEnabled,
  loadMinChars: loadSuggestionMinChars,
  loadMaxChars: loadSuggestionMaxChars,
  persistEnabled: persistSuggestionsEnabled,
  persistMinChars: persistSuggestionMinChars,
  persistMaxChars: persistSuggestionMaxChars,
};
// 终端 WebGL 渲染加速（对标 iShell GPU 加速）：pluginStore 全局偏好，
// 默认开；WebGL 不可用（headless/无 context）时静默回退 DOM 渲染。只有主
// 终端长期挂 renderer；回放弹窗保持 DOM 渲染，GIF 导出在导出期间给离屏
// 终端临时挂载（取像素依赖 canvas），导出完随终端 dispose 释放 context。
const webglEnabled = ref(loadWebglEnabled());
// 背景图开启时强制回退 DOM 渲染器（见 rendererWebglEffective watch）。
const rendererWebglEffective = computed(() => webglEnabled.value && !wallpaperActive.value);
const webglRenderer = ref<WebglRendererLike | null>(null);
// GPU 重置/驱动切换后有限次重建 renderer（Tabby 同款策略）：成功经
// onRecovered 回填引用，偏好已关闭则放弃重建，预算耗尽静默留在 DOM 渲染。
function webglRecoveryOptions(): WebglRecoveryOptions<WebglRendererLike> {
  return {
    onRecovered: (addon) => {
      webglRenderer.value = addon;
    },
    enabled: () => webglEnabled.value,
  };
}
// True while attachSession sits inside its bounded backoff loop; turns the
// status pill and overlay into the dedicated "reconnecting" phase.
const commandMarker = reactive({
  installed: false,
  active: false,
  command: "",
  exitCode: null as number | null,
  durationMs: null as number | null,
  cwd: "",
  // Start timestamp of the currently running command; drives the 1s tick that
  // keeps the marker strip duration live while a command is in flight.
  startedAt: null as number | null,
});
// Live elapsed milliseconds for the running marker (null when idle or finished).
const commandMarkerElapsed = ref<number | null>(null);
// 裸 ↑ 的 Warp 式正向证据门（issue #108 反馈二，学习 Warp 接管模型）：
// OSC 633 集成标记（钩子注入成功）+ 无命令在执行 = 「集成 shell 的空闲
// 提示符」——唯一允许面板接管 ↑ 的状态。堡垒机 koko（钩子无效 → 无标记）、
// 嵌套 ssh / mysql 等前台程序（E 帧后无 D 帧 → active 恒 true）拿不到证据，
// ↑ 恒透传；不再靠「无反向信号」猜测普通屏全屏程序。
const integratedPromptIdle = computed(() =>
  integratedPromptIdleForArrowUp({
    integrationInstalled: commandMarker.installed,
    commandActive: commandMarker.active,
  }),
);
const sftpSearch = ref("");
const sftpTypeFilter = ref<SftpTypeFilter>("all");
/** 默认隐藏以 "." 开头的 Unix 隐藏文件、__pycache__ 等系统缓存条目；
 *  用户可通过过滤栏眼睛图标切换。 */
const sftpShowHidden = ref(false);
/** 显示/隐藏文件切换进全局布局偏好（issue #178），重启不再回落默认隐藏。 */
function toggleSftpShowHidden() {
  sftpShowHidden.value = !sftpShowHidden.value;
  persistState();
}
const selectedUris = ref<string[]>([]);
// 选中态热点查询走 Set：行 class 绑定与 selectedEntries 每次渲染对全部
// 可见条目各查一次，数组 includes 是 O(条目×选中数)（万行目录 × 多选
// 1000 项 ≈ 每帧千万次比较）；Set 写入仍走 selectedUris 数组。
const selectedUriSet = computed(() => new Set(selectedUris.value));
const lastClickedUri = ref("");
const sftpClipboard = ref<SftpClipboard>();
const pasteBusy = ref(false);
// SFTP 路径书签（全局清单，sftp-bookmarks.json）：路径栏星标收藏 + 路径弹层内跳转/删除。
const sftpBookmarks = ref<SftpBookmark[]>([]);
const bookmarkSaveOpen = ref(false);
const bookmarkSaving = ref(false);
const bookmarkLabelDraft = ref("");
const newFileDialog = ref(false);
const newFileDraft = ref("");
const newFileSubmitting = ref(false);
const attrsTarget = ref<SftpEntry>();
const attrsInfo = ref<SftpStatInfo>();
/** WindTerm 风格属主显示：用户名:组名（uid:gid），名字 = uid 数字时只显示一次。 */
const attrsOwnerDisplay = computed(() => {
  const ai = attrsInfo.value;
  if (!ai) return "–";
  const name = ai.ownerName || ai.owner || "–";
  const gname = ai.groupName || ai.group || "–";
  const label = `${name}:${gname}`;
  if (ai.ownerUid == null || ai.groupGid == null) return label;
  // 如果 ownerName 为 null 且 owner 就是 uid 数字字符串，不重复括号
  const ownerIsUid = ai.ownerName == null && ai.owner === String(ai.ownerUid);
  const groupIsGid = ai.groupName == null && ai.group === String(ai.groupGid);
  if (ownerIsUid && groupIsGid) return label;
  return `${label} (${ai.ownerUid}:${ai.groupGid})`;
});
const attrsLoading = ref(false);
const attrsMode = ref("");
const attrsSubmitting = ref(false);
const batchDeleteOpen = ref(false);
const batchDeleteSubmitting = ref(false);
// Aggregated progress for multi-item batch operations (delete / archive);
// null while no batch is in flight.
const batchProgress = ref<BatchProgressState | null>(null);

let terminal: Terminal | undefined;
let fitAddon: FitAddon | undefined;
let searchAddon: SearchAddon | undefined;
let osc52Disposable: { dispose(): void } | undefined;
// WT-2：OSC 通知/SetUserVar 白名单通道（OSC 9 / 777 / 1337）的 disposable：
// createTerminal 挂一次，终端销毁统一释放。解析与防御上限在 lib/terminalOscChannels.ts。
let oscFeedDisposables: { dispose(): void }[] = [];
// SetUserVar cwd 元数据（优先通道）的最新上报；null 表示通道未启用，OSC 7
// 提示符通道照旧跟随（回落语义不变）。裁决规则见 shouldOsc7FollowOverrideUserVarCwd。
let userVarCwdEvent: { path: string; at: number } | null = null;
// 主题色解析失败时颜色查询的兜底应答（深色系常规值，仅在宿主下发非法颜色时触达）。
let terminalPasteHandler: ((event: ClipboardEvent) => void) | undefined;
let terminalWheelHandler: ((event: WheelEvent) => void) | undefined;
// 点击定位光标（iTerm2 风格）：按下位置记忆 + 松开时判定“原地点击”。
let terminalMouseDownHandler: ((event: MouseEvent) => void) | undefined;
let terminalMouseUpHandler: ((event: MouseEvent) => void) | undefined;
let terminalHostFocusHandler: (() => void) | undefined;
let terminalMouseMoveHandler: ((event: MouseEvent) => void) | undefined;
let ghostSelectionGuardHostMouseDownHandler: (() => void) | undefined;
let ghostSelectionGuardHostMouseMoveHandler: ((event: MouseEvent) => void) | undefined;
// #220 触摸板幽灵拖选守卫：上游 SelectionService._handleMouseMove 武装后不
// 检查 event.buttons——mouseup 被 IME 候选窗/触摸板手势吞掉后，无按键移动
// 鼠标会持续扩展选区（直到 Esc/回车）。守卫在无按键移动且选区串持续变化时
// 清一次选区（纯逻辑在 lib/terminalGhostSelectionGuard，单测锁定误清边界）。
const ghostSelectionGuard = createGhostSelectionGuard({ clearSelection: () => terminal?.clearSelection() });
function onWindowMouseUpGhostGuard() {
  ghostSelectionGuard.onMouseUp();
}
let pasteConfirmResolver: ((accepted: boolean) => void) | undefined;
// 通用应用内确认弹窗（SSH-H1）：原语在 lib/confirmDialog（SettingsDialog/
// QuickCommandsSection 等子组件共用），此处只挂宿主渲染；模板/关框/Esc/
// teardown 统一经 resolvePendingConfirmDialog 结算。
const { pendingConfirmDialog, resolveConfirmDialog: resolvePendingConfirmDialog } = useConfirmDialogHost();
let resizeObserver: ResizeObserver | undefined;
let disposeInput: { dispose(): void } | undefined;
let disposeWebkitInputFallback: (() => void) | undefined;
let disposeSelectionCopy: { dispose(): void } | undefined;
let disposeTerminalBell: { dispose(): void } | undefined;
/** 响铃视觉提示的短暂高亮（xterm 6.x 无 bellStyle，须自行实现）。 */
let unsubscribeEvent: (() => void) | undefined;
let unsubscribeBinary: (() => void) | undefined;
// 宿主 fileTransfer 桥拖放事件（宿主 1.1 optional）注销句柄：OS 级拖入上传
// 与终端/SFTP 面板共享同一道门禁，见 handleHostFileDrop。
let unsubscribeFileDrag: (() => void) | undefined;
let unsubscribeFileDrop: (() => void) | undefined;
// X-P2/P3/P4 收敛：宿主环境订阅聚合句柄（shared/frontend/hostThemeRuntime）。
let unsubscribeEnvironment: (() => void) | undefined;
let persistTimer = 0;
let resizeTimer = 0;
let disposed = false;
const OPEN_RETRY_MAX = 3;
let openRetryAttempt = 0;
let lastSequence = 0;
let replayInFlight = false;
// Consecutive replays that returned complete without filling the detected
// sequence hole. A sidecar that keeps reporting complete on a gap that never
// closes cannot self-heal by retrying — after a few attempts the drain must
// resync past the hole instead of spinning the replay loop forever.
let replayNoProgress = 0;
let commandMarkerTimer = 0;
let pendingTerminalInput = "";
const lineTrustTracker = new LineTrustTracker();
let latestOutputInputEpoch = 0;
let activeTerminalSessionId = "";
const pendingTerminalFrames = new Map<number, { stream: number; data: Uint8Array }>();
// 最近一次终端帧到达时刻（#302 输入守卫）：输入超时时若输出仍在到达，
// transport 显然活着，只是请求路径拥塞——不按失联上报。
let lastTerminalDataAt = 0;
// rAF 合帧调度（#302）：handleBinary 每帧到达只入队不定排，drain 与 xterm
// 写入节流同帧对齐；隐藏标签页 rAF 停摆时退化为宏任务，后台输出不滞留。
let terminalDrainHandle: number | null = null;
const directoryParser = new Osc7DirectoryParser();
// 提示符换行修复（t8y2/dbx#10750）：sidecar 给每个交互 shell 会话武装了
// 按提示符发 OSC 7 的钩子，这里把帧当作"提示符即将绘制"的信号——可见输出
// 不在行首就在帧前补 CRLF。字节级透传，无钩子流恒等直通。
const promptNewline = new PromptNewlineTransformer();
// OSC 633 shell-integration markers (pure frontend parse; no-op streams pass through).
const commandMarkerParser = new Osc633CommandParser();

// —— 本地终端（sidecar 所在机器的交互式登录 shell）——
// 与 SSH 会话共用同一条渲染管线（乱序重组/补发/633 命令标记/输出节流），
// 同一时刻只展示一个会话：进入本地模式前先经确认关闭 SSH 会话。会话帧用
// 独立的 sequence/pending 状态，避免与 SSH 流互染。
const localSession = ref<{ sessionId: string; shell: string } | null>(null);
const localState = ref<"starting" | "running" | "exited">("exited");
const localExitCode = ref<number | null>(null);
const localOpenConfirmOpen = ref(false);
const isLocalMode = computed(() => localSession.value !== null);
// A4 restored shell (spec §7.6/§8.4): a restored local tab never auto-starts a shell; the exit
// overlay as the shell state waiting for an explicit start; cleared once a shell actually comes up (startLocalTerminal succeeds)
// cleared. localUiMode = "local-terminal UI state" (running session or restored shell); SSH-only toolbar actions gate on it,
// SSH-only toolbar actions and display branches gate on it, decoupled from session existence.
const localShellRestored = ref(false);
// Telnet 会话（P2-3）：与 SSH/本地终端同款互斥展示。并入 localUiMode 后，
// 所有 SSH-only 工具栏分支对 Telnet 自动隐藏；Telnet 专属分支按 isTelnetMode
// 优先接在既有 localSession 分支前面。
const telnetSession = ref<{ sessionId: string; host: string; port: number } | null>(null);
const telnetDialogOpen = ref(false);
const telnetState = ref<"idle" | "connecting" | "running" | "closed">("idle");
const telnetError = ref("");
const isTelnetMode = computed(() => telnetSession.value !== null);
const telnetTarget = computed(() => (telnetSession.value ? `${telnetSession.value.host}:${telnetSession.value.port}` : ""));
// 串口会话（P3 + B1 增强）：与 SSH/本地/Telnet 同款互斥展示，并入
// localUiMode。出帧由读线程单线程递增 sequence；键盘输入主路径走
// `serial/terminal/in/{id}` 二进制写通道（B1，Stdin=3 标签），JSON
// `serial/write` 保留为兼容/降级路径；resize 无协议概念（设计稿 §4）。
const serialSession = ref<{ sessionId: string; port: string; baudRate: number } | null>(null);
const serialDialogOpen = ref(false);
const serialState = ref<"idle" | "running" | "closed">("idle");
const serialError = ref("");
// B1 解码契约：输出帧遇到未知流标签（> Stdin=3）一律静默丢弃并计数。
// B1 能力开关：true = 键盘走二进制写通道。初始值取 serial/start 的
// binaryInput 能力字段（未声明 = 旧 sidecar → JSON 兼容路径）；通道报错
// （未知方法/会话消失）时 send 回调一次性降级 JSON。
const serialBinaryInput = ref(true);
const isSerialMode = computed(() => serialSession.value !== null);
const serialTarget = computed(() => (serialSession.value ? `${serialSession.value.port}@${serialSession.value.baudRate}` : ""));
// 串口文件上传 overlay 状态：进度由 sidecar 的 serial/upload/progress 事件
// 驱动；running 期间吞掉键入（协议控制字符窗口）且禁止并发第二次 upload。
const serialUpload = ref<SerialUploadUiState>(initialSerialUploadState());
const serialUploadDialogOpen = ref(false);
let serialUploadAbortRequested = false;
const serialUploadBusy = computed(() => serialUploadActive(serialUpload.value));
const serialUploadOverlayVisible = computed(() => serialUpload.value.phase !== "idle");
const serialUploadPercentValue = computed(() => serialUploadPercent(serialUpload.value));
const serialUploadStatusLabel = computed(() => {
  const upload = serialUpload.value;
  if (upload.phase === "complete") return t("serial.upload.complete", { name: upload.fileName });
  if (upload.phase === "failed") return t("serial.upload.failed", { reason: upload.reason });
  return t("serial.upload.running", { name: upload.fileName, percent: serialUploadPercentValue.value });
});
// VNC 会话（nyaterm-parity P2 2d）：与 SSH/本地/Telnet/串口同款互斥展示，
// 并入 localUiMode。与终端会话不同，VNC 画面走 VncSurface 画布（xterm
// 仍然挂着但被画布盖住），帧从 vnc/frame/{id} 二进制通道解码成 patch。
const vncSession = ref<{ sessionId: string; host: string; port: number } | null>(null);
const vncDialogOpen = ref(false);
const vncState = ref<"idle" | "connecting" | "running" | "closed">("idle");
const vncError = ref("");
const vncScaleMode = ref<VncConnectOptions["scaleMode"]>("fit");
const vncSurface = ref<InstanceType<typeof VncSurface> | null>(null);
const isVncMode = computed(() => vncSession.value !== null);
const vncTarget = computed(() => (vncSession.value ? `${vncSession.value.host}:${vncSession.value.port}` : ""));
// RDP 会话（nyaterm-parity P3-4）：与 SSH/本地/Telnet/串口/VNC 同款互斥展示，
// 并入 localUiMode。画面走 RdpSurface 画布（帧从 rdp/frame/{id} 解码），状态
// 经 lib/rdpFrame 的纯 reducer 折叠（connecting/connected/reconnecting/closed
// + errorKind），断线重连展示手动 rdp/reconnect 出口。
const rdpSession = ref<{ sessionId: string; host: string; port: number } | null>(null);
const rdpDialogOpen = ref(false);
// 快速入口直通（对标 local-terminal passthrough）：host 以 command context
// plugin.mode="vnc"/"rdp" 打开本工作台（工具栏/命令面板 open-*-session）时，
// 无 connectionId，弹各自连接弹窗建立临时会话；取消/断开后落回可重连的
// 空态卡片，不显示 SSH 连接卡。
const quickConnectProtocol = ref<"" | "vnc" | "rdp">("");
const quickConnectMode = computed(() => quickConnectProtocol.value !== "");
// RDP 实验门拦截态（sidecar rdp/start 前置检查拒绝时置位）：展示一键
// 「启用实验性 RDP 并重试」覆盖层；启用成功即清位（偏好持久化，永久生效）。
const rdpGateBlocked = ref(false);
const rdpGateEnabling = ref(false);
// RDP 实验开关的只读快照（hydratePrefs 拉取；设置弹窗改动后由
// enableRdpExperimental 同步回写）。
const rdpExperimentalPref = ref(false);
// RDP 实验门控的权威在后端（rdp/start 前置检查 local/preferences 的
// rdp_experimental_enabled，直接 RPC 也无法绕过）；M32-A 移除工具条入口后
// 前端不再持有内存门副本。
const rdpState = ref<RdpSessionStateView>(initialRdpSessionState());
const rdpScaleMode = ref<RdpConnectOptions["scaleMode"]>("fit");
const rdpSurface = ref<InstanceType<typeof RdpSurface> | null>(null);
// 超大剪贴板的分片拼接缓冲（sidecar C2 修复：>8 MiB 的 JSON 事件会被 SDK
// 上限静默丢弃，后端按 chunkIndex/chunkTotal 分片发送；sessionId 隔离防串话）。
const rdpClipboardChunks = new Map<string, { parts: string[]; received: number }>();
const isRdpMode = computed(() => rdpSession.value !== null);
const rdpTarget = computed(() => (rdpSession.value ? `${rdpSession.value.host}:${rdpSession.value.port}` : ""));
const localUiMode = computed(() => isLocalMode.value || localShellRestored.value || isTelnetMode.value || isSerialMode.value || isVncMode.value || isRdpMode.value);
// —— 本地终端偏好（sidecar preferences.json 持久化；iframe 沙箱无 localStorage）——
// shell 空串 = 跟随自动探测；integration 缺省开。
const localShellPref = ref("");
const localShellIntegrationPref = ref(true);
// 本地 Shell 启动目录/环境变量（localShellCwd/localShellEnv 偏好）。envPref
// 保留未填完的草稿行作为 UI 模型；持久化与 spawn 载荷都取净化后的副本。
const localShellCwdPref = ref("");
const localShellEnvPref = ref<Array<{ name: string; value: string }>>([]);
// 净化视图：名字非空的行（与 sidecar 的 sanitize_env_pair 边界对齐的前端版）。
const localShellEnvClean = computed(() =>
  localShellEnvPref.value
    .map((pair) => ({ name: pair.name.trim(), value: pair.value }))
    .filter((pair) => pair.name),
);
// shell 选择器菜单：打开 shell 选项视图时拉一次 local/shells/list。
// 会话下拉（新建/复制/命令会话/本地终端/Shell 选项）单入口状态；shell 视图
// 为同弹层内的视图切换（非独立 popover，Esc/外点由 reka 随弹层整体收口）。
const sessionMenuOpen = ref(false);
const sessionTitleDialogOpen = ref(false);
const sessionTitleDraft = ref("");
const sessionMenuShellOpen = ref(false);
// 「选择 Shell 打开」子视图：同弹层视图切换（dock「+」同款列表），语义是
// 一次性 override 打开，与设置子视图（radio = 默认偏好）刻意分开。
const sessionMenuShellPickOpen = ref(false);
// Dock 面板表面的配色快切弹层（底部栏精简工具条）：列出与当前宿主明暗档
// 同调性的方案，单击即写入对应槽位并启用 custom 来源；「跟随宿主」恢复 host。
const panelPaletteOpen = ref(false);
// dock 工具条隐藏偏好（pluginStore 单键，跨会话记忆）：隐藏后由右上角低透明度
// 微钮还原（ChevronDown），避免「藏了找不回」。
const panelToolbarHidden = ref(pluginStore.getItem("ssh-panel-toolbar-hidden") === "1");
function togglePanelToolbar() {
  panelToolbarHidden.value = !panelToolbarHidden.value;
  try {
    if (panelToolbarHidden.value) pluginStore.setItem("ssh-panel-toolbar-hidden", "1");
    else pluginStore.removeItem("ssh-panel-toolbar-hidden");
  } catch {
    // 存储不可用时仅本次会话生效。
  }
}
const panelPaletteSlot = computed<"darkSchemeId" | "lightSchemeId">(() =>
  appearance.value.colorScheme === "light" ? "lightSchemeId" : "darkSchemeId",
);
const panelSchemeChoices = computed(() => {
  const tone = panelPaletteSlot.value === "lightSchemeId" ? "light" : "dark";
  return [...BUILTIN_TERMINAL_SCHEMES, ...terminalAppearance.value.customSchemes].filter((scheme) => schemeTone(scheme) === tone);
});
const panelActiveSchemeId = computed(() => terminalAppearance.value.settings.schemeSource === "custom" ? terminalAppearance.value.settings[panelPaletteSlot.value] : null);
/** 配色快切：null = 跟随宿主（关闭 custom 来源）；非空写入当前明暗档槽位。 */
function pickPanelScheme(id: string | null) {
  panelPaletteOpen.value = false;
  updateTerminalAppearance(id == null
    ? { schemeSource: "host" }
    : { schemeSource: "custom", [panelPaletteSlot.value]: id });
}
const localShells = ref<Array<{ program: string; name: string; isDefault: boolean; isUserShell: boolean; injectable?: boolean }>>([]);
const localShellsLoading = ref(false);
// 上次本地会话跟踪到的 cwd：重开时继承（VS Code 新终端继承工作区目录惯例）。
const localLastCwd = ref("");
// 本地终端最近命令（633;E 收集， newest-first，cap 20）：右键菜单"重跑"用。
// 注入关闭时无命令边界，本功能静默缺席。
const localRecentCommands = ref<string[]>([]);
// 当前偏好 shell 是否支持注入（ksh/csh/cmd 等裸 shell 灰掉开关）。
const selectedShellInjectable = computed<boolean | undefined>(() => {
  if (!localShellPref.value) return undefined;
  return localShells.value.find((entry) => entry.program === localShellPref.value)?.injectable;
});

// Large-output rendering throttle: coalesce consecutive PTY frames into one
// merged xterm write per animation frame (capped, order preserving). The sink
// reads `terminal` lazily so it also works across terminal recreation. The
// write completion callback is the gutter timestamp capture point (P1-3): it
// stamps the logical rows each merged batch actually produced.
//
// 大输出保护（IMPL_PLAN Task P2-7）：积压口径 = 已交给 xterm 但 write 回调尚未
// 触发（还没解析完）的字节数。≥128KiB 进入 strained：合并批次按 32KiB 分帧写、
// 挂起 gutter/关键词高亮/动作链接扫描；回落到 64KiB 以下自动恢复并补扫一次。
const outputGate = createOutputGate();
let outputInFlightBytes = 0;
function settleOutputChunk(chunk: Uint8Array, settledEpoch: number) {
  outputInFlightBytes = Math.max(0, outputInFlightBytes - chunk.byteLength);
  // 写入完成回调同时是模式复评点；恢复时挂起的扫描由 onOutputGateRelease 补上。
  if (outputGate.feed(outputInFlightBytes) && outputGate.mode === "normal") onOutputGateRelease();
  const recovered = lineTrustTracker.tryRecoverOnSettle(settledEpoch, readTerminalPromptSlice(terminal));
  if (recovered !== null) {
    pendingTerminalInput = recovered;
    enterLineTracker.reset();
    promptHintsLineEmpty.value = recovered === "";
    flagHintLine.value = recovered;
    if (recovered) {
      refreshSuggestionsAfterInput(recovered.slice(-1), recovered.slice(0, -1));
      refreshGhostAfterInput(recovered.slice(-1));
    }
  }
  stampGutterWrittenRows();
  syncSuggestionAnchorsOnSettle();
  syncGhostAnchorOnSettle();
}
function onOutputGateRelease() {
  showNotice(t("backpressure.released"));
  rescanHighlightViewport();
  if (actionLinksEnabled.value && terminal) scheduleActionLinkScan(0, terminal.rows - 1);
  scheduleGutterRecompute();
}
const terminalWriteThrottle: TerminalWriteThrottle = createTerminalWriteThrottle({
  sink: (data) => {
    if (!terminal) return;
    const settledEpoch = latestOutputInputEpoch;
    outputInFlightBytes += data.byteLength;
    if (outputGate.feed(outputInFlightBytes) && outputGate.mode === "strained") {
      showNotice(t("backpressure.engaged"));
      scheduleGutterRecompute();
    }
    if (outputGate.mode === "strained") {
      for (const frame of outputGate.write(data)) terminal.write(frame, () => settleOutputChunk(frame, settledEpoch));
    } else {
      terminal.write(data, () => settleOutputChunk(data, settledEpoch));
    }
  },
});
// DECSET 2026 同步渲染（WT-1，对标 WezTerm 帧合并）：`CSI ? 2026 h` 期间挂起
// 合帧通道的定时提交、写入持续入队，`CSI ? 2026 l` 把积压整批合并一次提交——
// vim 重绘 / cat 大文件在同步窗内的中间帧不再逐帧上屏，撕裂闪烁随之收敛。
// 积压受合帧通道 1MiB 字节上限约束；hold 另有 100ms 截止时限：PTY 读边界把
// 同步窗切成两帧时（codex 30fps 小帧流下必然发生），release 自身被 hold 挡在
// 队列里，不定时放行会一直积到字节帽才渲染——表现为终端长时间"卡死"。
// 防卡死优先于帧完整，异常驻留同步态时按 deadline 强制放行。
const terminalSyncOutput: TerminalSyncOutput = {
  begin: () => terminalWriteThrottle.setHold(true),
  end: () => terminalWriteThrottle.setHold(false),
};
// #33/#71 快速输入丢字母的分层计数：keys(onData 实际路由到 PTY 的按键)、
// sends(提交给宿主桥的帧)、acks(sidecar 确认收到的帧)、errors(桥拒绝)、
// swallowed(被 zmodem/trzsz 路由吞掉的按键)。宿主开启 localStorage 的
// dbx-term-diag=1 后每 2s 在控制台输出；始终挂在 window 上便于随时读取。
const terminalDiag = reactive({ keys: 0, sends: 0, acks: 0, errors: 0, swallowed: 0 });
const terminalDiagVisible = ref(false);
let terminalDiagTimer = 0;
if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__dbxTerminalDiag = terminalDiag;
  let diagEnabled = false;
  try {
    diagEnabled = window.localStorage?.getItem("dbx-term-diag") === "1";
  } catch {
    // 沙箱策略禁止 localStorage 时诊断保持关闭。
  }
  if (diagEnabled) {
    // 句柄入 onBeforeUnmount 清理：webview 反复重建时残留的 interval 会一直
    // 打 console 并持有 reactive 对象。
    terminalDiagTimer = window.setInterval(() => {
      console.info("[term-diag]", JSON.stringify(terminalDiag));
    }, 2000);
  }
}

const terminalInputQueue = createTerminalInputQueue({
  // Only SSH sends use the reconnect watcher below. A stalled local PTY or
  // Telnet send must not be mislabeled as an exited local process or SSH loss.
  sendTimeoutMs: (sessionId) => (sessionId === session.value?.sessionId ? 8_000 : 0),
  send: (sessionId, payload) => {
    terminalDiag.sends += 1;
    // 通道按会话身份选择（telnet: 前缀 / 本地会话 / SSH，见
    // terminalInputChannel）：本地会话误发 ssh 通道会被 sidecar 的 SSH
    // 会话表拒收，表现为终端看似在线却打不进字。
    return window.dbxPlugin.sendBinary(terminalInputChannel(sessionId, localSession.value?.sessionId), payload);
  },
  onError: (cause) => {
    terminalDiag.errors += 1;
    terminalInputQueue.reset();
    // 本地会话的输入错误（进程退出/会话被回收）直接落退出态，不走 SSH 重连梯子。
    if (isLocalMode.value) {
      markLocalExited(null);
      return;
    }
    const sshSessionId = session.value?.sessionId;
    if (!isTelnetMode.value && sshSessionId && (cause instanceof TerminalInputTimeoutError || isSessionGoneError(cause))) {
      // #302：终端输出仍在到达（宽限期内）说明 SSH 通道活着，输入超时只是
      // 请求路径拥塞（洪峰后桥上排队）——按失联上报会把一次拥塞放大成整套
      // 重连梯子。这里只复位队列丢弃拥塞键入，下一击键自愈。
      if (cause instanceof TerminalInputTimeoutError && inputTimeoutIndicatesStall(lastTerminalDataAt, Date.now())) return;
      terminalTransportWatch.reportUnavailable(sshSessionId);
      return;
    }
    showError(cause, "terminal");
    // 会话被外部杀掉（宿主重推连接的 disconnect、sidecar 重启）时本 tab 无
    // 事件感知，终端看似活着实则打不进字。输入撞上死会话时按传输断开的
    // 同款有界梯子自动重连。错误串契约见 backend ssh.rs session()。
    if (terminalState.value === "connected" && !reconnectPending.value && isSessionGoneError(cause)) scheduleSessionReconnect();
  },
});

// 串口专用输入队列：与 SSH/Telnet 共用同一有序实现，但负载带 Stdin 流
// 标签（B1 TerminalFrame 形状），序列号独立计数；宿主对未知通道/方法报错
// 时一次性降级 JSON 兼容路径（serialBinaryInput）。
const serialInputQueue = createTerminalInputQueue({
  frameTag: SERIAL_STREAM_STDIN,
  send: (sessionId, payload) => {
    if (!sessionId.startsWith("serial:")) return;
    return window.dbxPlugin
      .sendBinary(`serial/terminal/in/${sessionId.slice("serial:".length)}`, payload)
      .catch((cause: unknown) => {
        serialBinaryInput.value = false;
        throw cause;
      });
  },
  onError: (cause) => showError(cause, "terminal"),
});

const locale = ref("zh-CN");
const sessionTitleOverride = ref("");
const t = (key: string, values: Record<string, string | number> = {}) => workbenchMessage(locale.value, key, values);
let syncWorkbenchTitle: ReturnType<typeof createWorkbenchTitleSync> | undefined;
watch([locale, () => (hostContext.value.connection as { name?: string } | undefined)?.name, sessionTitleOverride], ([value, name, custom]) => {
  const resolved = resolveWorkbenchTitle(custom, name, workbenchMessage(value, "pluginName"));
  document.title = resolved.title;
  if (resolved.shouldSync && window.dbxPlugin) {
    syncWorkbenchTitle ??= createWorkbenchTitleSync(window.dbxPlugin);
    void syncWorkbenchTitle(resolved.title);
  }
}, { immediate: true });
// html lang 同步跟随 locale：屏幕阅读器/拼写检查按它选语言，滞留 zh-CN 会让
// 其他语种读错音（i18n 走查实录：locale=ja 时翻译已切换而 lang 仍为 zh-CN）。
watch(locale, (value) => { document.documentElement.lang = value; }, { immediate: true });
const connectionId = computed(() => normalizeConnectionText(hostContext.value.connectionId));
const CONNECTION_NAME_REFRESH_MS = 1000;
let connectionNameTimer = 0;
let connectionNameRefreshInFlight = false;

async function refreshConnectionName(api: DbxPluginApi) {
  const id = connectionId.value;
  if (!id || disposed || connectionNameRefreshInFlight || api.capabilities?.connectionsApi !== true) return;
  connectionNameRefreshInFlight = true;
  try {
    const name = readListedConnectionName(await api.request("host.listConnections"), id);
    if (!name || disposed || id !== connectionId.value) return;
    const current = hostContext.value.connection;
    const connection = current && typeof current === "object" && !Array.isArray(current) ? current as Record<string, unknown> : {};
    if (connection.name === name) return;
    hostContext.value = { ...hostContext.value, connection: { ...connection, name } };
  } catch {
    // 旧宿主或暂时不可用的枚举桥保留上下文里的名称，下一拍自动重试。
  } finally {
    connectionNameRefreshInFlight = false;
  }
}

function startConnectionNameSync(api: DbxPluginApi) {
  void refreshConnectionName(api);
  connectionNameTimer = window.setInterval(() => {
    if (document.visibilityState === "visible") void refreshConnectionName(api);
  }, CONNECTION_NAME_REFRESH_MS);
}

onBeforeUnmount(() => window.clearInterval(connectionNameTimer));
// Host API 1.1 provides a stable workbenchId in the host context; on 1.0 a
// locally generated id keeps session scoping per workbench instance (A4 W1
// helper, spec §11: host-authoritative workbenchId; the fallback covers 1.0
// hosts that omit the injection — see lib/pluginContext.spec.ts).
const fallbackWorkbenchId = randomUUID();
const workbenchId = computed(() => resolveWorkbenchId(hostContext.value, fallbackWorkbenchId));
// —— 分屏副终端（对标 SecureCRT tiled sessions）：状态收口在
// composables/useSplitPanes；副屏会话经复制会话同款链路打开（复用已认证
// transport），镜像副屏可挂载其他连接/其他 tab 的存活会话（sidecar 二进制
// 帧广播到全部 webview，按 sessionId 路由）。App 只保留接线：外观工厂、
// 输入队列复用、事件路由、工具条入口与布局。 ——
const splitPane = useSplitPanes({
  t,
  notify: (message) => showNotice(message),
  showError: (cause) => showError(cause, "terminal"),
  connectionId: () => connectionId.value,
  workbenchId: () => workbenchId.value,
  mainSessionId: () => session.value?.sessionId,
  connected: () => connected.value,
  isSshMode: () => !localUiMode.value && !isTelnetMode.value && !isVncMode.value && !isRdpMode.value && !isSerialMode.value && !localSession.value,
  createPaneTerminal: (paneId) => createSplitPaneTerminal(paneId),
  // macOS WebKit IME fallback（fork 0.1.9 移植）：分屏窗格此前完全没装，
  // CJK 提交双打/丢失风险与主终端修复前一致。onData 走分屏统一入口；右键
  // 菜单打开时暂停直写（与主终端 P2-8 同语义）。释放随窗格卸载走。
  attachPaneInputFallback: (paneId, paneTerminal) => installMacWebkitInputFallback({
    terminal: paneTerminal,
    onData: (data) => {
      if (terminalMenuOpen.value || !data) return;
      handleSplitTerminalInputData(paneId, data);
    },
  }),
  spawnDimensions: () => fitTerminalDimensions(),
  enqueueInput: (sessionId, data) => terminalInputQueue.enqueue(sessionId, data),
  encodePaneText: (id, text) => encodeSplitPaneText(id, text),
  invoke: <T,>(method: string, params?: unknown, options?: { timeoutMs?: number }) => window.dbxPlugin.invoke<T>(method, params, options),
  noWrapPrefs: () => ({ enabled: terminalBehavior.value.noWrap, columns: terminalBehavior.value.noWrapColumns }),
  reopenConnection: (id) => reopenHostConnection(window.dbxPlugin, id),
  createOutputDecoder: (id) => createSplitOutputDecoder(id),
  listHostConnections: () => window.dbxPlugin.request("host.listConnections"),
  confirmRiskyPaste: (text) => confirmRiskyPaste(text),
  warnOnMultilinePaste: () => terminalBehavior.value.warnOnMultilinePaste,
  preparePasteText: (text) => ({ payload: transformPasteText(text, terminalBehavior.value), bracketedPaste: terminalBehavior.value.bracketedPaste }),
  sendInputToMain: (data) => sendTerminalBytes(data),
  focusMainTerminal: () => terminal?.focus(), mainBracketedPasteMode: () => Boolean(terminal?.modes.bracketedPasteMode),
});
const {
  panes: splitPaneRecords,
  splitOpen: splitPaneOpen,
  splitWidth: splitPaneWidth,
  splitHeight: splitPaneHeight,
  splitDirection: splitPaneDirection,
  splitGrid: splitPaneGrid,
  effectiveWidth: splitPaneEffectiveWidth,
  groupColumns: splitPaneGroupColumns,
  setGroupColumns: splitPaneSetGroupColumns,
  movePane: splitPaneMovePane,
  pickOpen: splitPanePickOpen,
  pickLoading: splitPanePickLoading,
  pickRows: splitPanePickRows,
  pickSaved: splitPanePickSaved,
  pickTarget: splitPanePickTarget,
  canCloneSession: splitPaneCanCloneSession,
  broadcastInput: splitPaneBroadcastInput,
  maximizedPaneId: splitPaneMaximizedPaneId,
  activePaneId: splitPaneActivePaneId,
} = splitPane;
useSplitShortcuts(splitPane);
// —— 分屏窗格命令建议/补全上下文：全局只保留一份 useCommandSuggestions，
// 当前激活窗格有自己的行缓冲（含回显失配恢复）与锚点；切回主终端/其他窗格
// 时复位浮层。 ——
interface SplitSuggestionLine {
  sessionId: string;
  line: string;
  tracker: LineTrustTracker;
}
const splitSuggestionLines = new Map<string, SplitSuggestionLine>();

function splitSuggestionPaneId(): string | null {
  return splitPaneActivePaneId.value;
}
function splitSuggestionPane() {
  const id = splitPaneActivePaneId.value;
  return id ? splitPaneRecords.value.find((entry) => entry.id === id) : undefined;
}
function splitSuggestionStateFor(paneId: string, sessionId: string): SplitSuggestionLine {
  let state = splitSuggestionLines.get(paneId);
  if (!state || state.sessionId !== sessionId) {
    state = { sessionId, line: "", tracker: new LineTrustTracker() };
    splitSuggestionLines.set(paneId, state);
  }
  return state;
}
function splitSuggestionState(): SplitSuggestionLine | undefined {
  const pane = splitSuggestionPane();
  return pane?.sessionId ? splitSuggestionStateFor(pane.id, pane.sessionId) : undefined;
}
function splitSuggestionTerminal(): Terminal | undefined {
  const id = splitPaneActivePaneId.value;
  return id ? splitPane.runtimeFor(id)?.terminal : terminal;
}
function splitSuggestionHostFor(paneId: string): HTMLElement | null | undefined {
  const parent = splitPane.runtimeFor(paneId)?.terminal?.element?.parentElement;
  if (parent instanceof HTMLElement) return parent;
  return document.querySelector<HTMLElement>(`.split-pane[data-split-pane-id="${paneId}"] .split-pane-host`);
}
function splitSuggestionHost(): HTMLElement | null | undefined {
  const id = splitPaneActivePaneId.value;
  return id ? splitSuggestionHostFor(id) : terminalHost.value;
}
function setSuggestionPendingInput(value: string): void {
  if (splitSuggestionPaneId()) {
    const state = splitSuggestionState();
    if (state) {
      state.line = value;
      state.tracker.reset(true);
    }
    return;
  }
  pendingTerminalInput = value;
  lineTrustTracker.reset(true);
  // 同 trackPendingInput：整行替换（回填/接受）也改变行空态。
  promptHintsLineEmpty.value = value === "";
  flagHintLine.value = value;
}
function sendSuggestionTerminalBytes(bytes: Uint8Array): void {
  const id = splitSuggestionPaneId();
  if (!id) {
    sendTerminalBytes(bytes);
    return;
  }
  const pane = splitSuggestionPane();
  if (!pane || pane.state !== "connected" || !splitPane.runtimeFor(id)?.terminal) return;
  const text = new TextDecoder().decode(bytes);
  if (/[^\x00-\x7f]/.test(text)) {
    const encoded = encodeSplitPaneText(pane.connectionId, text);
    if (encoded instanceof Uint8Array) {
      if (splitSuggestionPaneId() === id && splitSuggestionPane()?.sessionId === pane.sessionId) {
        splitPane.handlePaneInput(id, encoded);
      }
      return;
    }
    void encoded.then((value) => {
      if (splitSuggestionPaneId() === id && splitSuggestionPane()?.sessionId === pane.sessionId) {
        splitPane.handlePaneInput(id, value);
      }
    }).catch((cause: unknown) => showError(cause, "terminal"));
    return;
  }
  splitPane.handlePaneInput(id, bytes);
}
function handleSplitTerminalInputData(paneId: string, data: string): void {
  const pane = splitPaneRecords.value.find((entry) => entry.id === paneId);
  if (!pane?.sessionId || pane.state !== "connected") return;
  if (splitPaneActivePaneId.value !== paneId) splitPane.setActivePane(paneId);
  const state = splitSuggestionStateFor(paneId, pane.sessionId);
  const term = splitPane.runtimeFor(paneId)?.terminal;
  state.tracker.onInput(data, state.line, readTerminalPromptSlice(term));
  const lineBefore = state.line;
  state.line = advanceSplitSuggestionLine(state.line, data);
  completionController.lineChanged();
  refreshSuggestionsAfterInput(data, lineBefore);
}
function splitSuggestionKey(paneId: string | null): string {
  const pane = paneId ? splitPaneRecords.value.find((entry) => entry.id === paneId) : undefined;
  return pane ? `${pane.id}:${pane.sessionId ?? ""}:${pane.terminalKey ?? ""}:${pane.state}` : "";
}
let activeSplitSuggestionKey = "";
watch(splitPaneActivePaneId, (id) => {
  activeSplitSuggestionKey = splitSuggestionKey(id);
  resetSuggestionsForSession();
}, { flush: "sync" });
watch(splitPaneRecords, (panes) => {
  const live = new Set(panes.map((entry) => entry.id));
  for (const id of splitSuggestionLines.keys()) {
    if (!live.has(id)) splitSuggestionLines.delete(id);
  }
  if (splitPaneActivePaneId.value) {
    const nextKey = splitSuggestionKey(splitPaneActivePaneId.value);
    if (nextKey !== activeSplitSuggestionKey) {
      activeSplitSuggestionKey = nextKey;
      resetSuggestionsForSession();
    }
  }
});
// —— 跨会话分屏菜单（工具条「服务器监控」旁的一级入口 + 右键）——
const splitPaneMenuOpen = ref(false);
/** 还能再开几个窗格（含主窗格上限 SPLIT_GROUP_MAX）。 */
const splitPaneCountMax = computed(() => Math.max(0, SPLIT_GROUP_MAX - 1 - splitPaneRecords.value.length));
/**
 * 布局选择器里能选到的「最终窗格总数」上限（含主窗格）。布局按最终总格数生效：
 * 已有窗格算在选中的格子里，只补开缺少的空窗格，避免在已有分屏上重复叠加。
 */
const splitLayoutMaxTotal = computed(() => SPLIT_GROUP_MAX);
/**
 * 「田」字形平铺模式：选择器选了多行多列的矩形时，副屏不再挤在右侧窄条里，
 * 而是铺满整个终端区、主窗格占左上角一格的网格（用户反馈 2×2 被显示成
 * 「左一列 + 右一列三行」）。0 = 关闭，回到右侧列 / 底部横排。
 */
const splitTileCols = ref(0);
const splitTileMode = computed(() => splitPaneOpen.value && splitTileCols.value > 0 && splitPaneRecords.value.length > 0);
const splitTile = computed(() => tileGeometry(splitTileCols.value, splitPaneRecords.value.length));
watch(splitPaneRecords, (panes) => {
  if (panes.length < 2) splitTileCols.value = 0;
});
// 网格行列变化会改主终端尺寸，重新 fit 一次（等布局稳定后再算）。
watch([splitTileCols, () => splitPaneRecords.value.length], () => scheduleFit());
// RDP 会话生命周期与证书确认：收口在 composables/useRdpSession（rdpSession/
// rdpState/rdpSurface 等模板共享态留守 App.vue，经 options 注入）。
const {
  rdpCertPrompt, rdpCertRemember, rdpCertRemaining,
  startRdpSession, closeRdpSession, sendRdpInput, sendRdpClipboard,
  reconnectRdpSession, resolveRdpCertificate,
} = useRdpSession({
  t, showError, showNotice,
  rdpSession, rdpState, rdpSurface, rdpScaleMode, rdpClipboardChunks,
  workbenchId,
  connectionId,
  isDisposed: () => disposed,
  getTerminal: () => terminal,
  onGateBlocked: () => {
    rdpGateBlocked.value = true;
  },
});
// —— RDP 工作台专属逻辑（大文本粘贴 + 分辨率入口）：收口在 rdp/useRdpWorkbench，
// App.vue 只保留薄挂载点（模板绑定经解构同名透出）。 ——
const {
  rdpPasteOpen, rdpPasteText, rdpTypingBusy, rdpTypingSent, rdpTypingTotal,
  rdpWriteRemoteClipboard, rdpTypeAsKeystrokes,
  RDP_RESOLUTION_PRESETS, rdpResolutionOpen, rdpCustomWidth, rdpCustomHeight, rdpResizing,
  rdpDesktopSize, rdpPersistedSize, rdpResolutionLabel, isRdpResolutionActive,
  rdpWindowProportionPreset, applyRdpResolution, applyRdpCustomResolution,
} = useRdpWorkbench({
  t, showError, showNotice, persistState,
  isRdpMode, rdpSession, rdpSurface,
  sendRdpInput, sendRdpClipboard,
});

const restored = computed(() => hostContext.value.restored === true);
const runtimeEndpoint = computed<RuntimeEndpoint>(() => {
  const value = hostContext.value.runtime;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  return {
    host: normalizeConnectionText(raw.host),
    port: normalizeConnectionPort(raw.port),
  };
});
const connection = computed<ConnectionSummary>(() => {
  const value = hostContext.value.connection;
  // 宿主下发的 connection 是配置对象（mockDbxHost 同契约）；对象之外一律视为缺失。
  if (!value || typeof value !== "object" || Array.isArray(value)) return {} as ConnectionSummary;
  const raw = value as Record<string, unknown>;
  // 宿主把插件表单状态放在嵌套的 external_config 里（生命周期推送同构：
  // model.rs RuntimeEndpoint 即从 connection.external_config 读 protocol）；
  // 顶层拍平与嵌套两级都读，顶层优先。
  const ext = raw.external_config && typeof raw.external_config === "object" && !Array.isArray(raw.external_config)
    ? (raw.external_config as Record<string, unknown>)
    : {};
  const field = (key: string): unknown => raw[key] ?? ext[key];
  // serial/rdp 连接配置（M32-B）：manifest select 存的是字符串值，逐项
  // 白名单归一，非法/缺失回落各 startXXXSession 的默认值。
  const resolution = typeof field("rdp_resolution") === "string" ? (field("rdp_resolution") as string).match(/^(\d{3,4})x(\d{3,4})$/) : null;
  const protocolRaw = typeof field("protocol") === "string" ? (field("protocol") as string) : undefined;
  return {
    name: normalizeConnectionText(raw.name),
    host: normalizeConnectionText(raw.host),
    port: normalizeConnectionPort(raw.port),
    username: normalizeConnectionText(raw.username),
    color: normalizeConnectionText(raw.color),
    readOnly: raw.readOnly === true,
    note: normalizeConnectionText(field("note")),
    protocol: protocolRaw === "telnet" || protocolRaw === "vnc" || protocolRaw === "serial" || protocolRaw === "rdp" ? protocolRaw : "ssh",
    serialPort: normalizeConnectionText(field("serial_port")),
    serialBaud: resolveSerialBaudRate(field("serial_baud"), field("serial_baud_custom")),
    serialDataBits: field("serial_data_bits") === "7" ? "7" : field("serial_data_bits") === "8" ? "8" : undefined,
    serialParity: field("serial_parity") === "even" || field("serial_parity") === "odd" ? (field("serial_parity") as "even" | "odd") : field("serial_parity") === "none" ? ("none" as const) : undefined,
    serialStopBits: field("serial_stop_bits") === "1" ? "1" : field("serial_stop_bits") === "2" ? "2" : undefined,
    serialBackspace: field("serial_backspace") === "ctrl_h" ? "ctrl_h" : field("serial_backspace") === "del" ? "del" : undefined,
    rdpDomain: normalizeConnectionText(field("rdp_domain")),
    rdpWidth: resolution ? Number(resolution[1]) : undefined,
    rdpHeight: resolution ? Number(resolution[2]) : undefined,
    rdpCertificatePolicy: field("rdp_certificate_policy") === "strict"
      ? ("strict" as const)
      : field("rdp_certificate_policy") === "accept-temporarily"
        ? ("accept-temporarily" as const)
        : field("rdp_certificate_policy") === "prompt"
          ? ("prompt" as const)
          : undefined,
    rdpClipboard: field("rdp_clipboard") === undefined ? undefined : field("rdp_clipboard") === true || field("rdp_clipboard") === "true",
    terminalEncoding: sanitizeTerminalEncoding(field("terminal_encoding")),
  };
});
// sidecar 查询到的权威协议（connection/protocol）：真实宿主推给 webview 的
// connection 上下文缺 external_config.protocol，openSession 路由时查询结果必须
// 写回这里，协议路由与连接级门控才有可靠的事实源——只用于当次路由而不落状态的
// 话，isRdpConnection 在真实宿主恒为 ssh 形态，SSH 专属入口全部漏出。
// 连接切换（宿主改推另一连接）即失效，避免把上一连接的协议带给下一个连接。
const storedConnectionProtocol = ref("");
// #374 终端字符编码：工作台级状态，主终端/分屏/回放/AI 采集共用同一解码器
// （TerminalStreamDecoder，跨 chunk carry 流式解码）。缺省跟随连接表单
// terminal_encoding；右键菜单可临时切换（会话内生效，不回写表单、不重绘已
// 渲染内容——Xshell 同款惯例）。切换同时重建 AI 采集解码器的标签。
const terminalEncoding = ref<TerminalEncoding>("utf-8");
const terminalCodec = new TerminalStreamDecoder("utf-8");
/** #374：每个分屏窗格独立解码器；非当前主连接按 utf-8 兜底，避免共享流式 carry。 */
function createSplitOutputDecoder(id: string): (data: Uint8Array) => Uint8Array {
  const codec = new TerminalStreamDecoder(id === connectionId.value ? terminalEncoding.value : "utf-8");
  return (bytes) => codec.decodeBytes(bytes);
}
let splitEncodeChain: Promise<void> = Promise.resolve();
/** 分屏窗格文本输入编码：当前主连接非 UTF-8 时串行走 sidecar 编码；其余连接按解码同口径 UTF-8。 */
function encodeSplitPaneText(id: string | undefined, text: string): Uint8Array | Promise<Uint8Array> {
  if (terminalEncoding.value === "utf-8" || id !== connectionId.value) return new TextEncoder().encode(text);
  const encoding = terminalEncoding.value;
  return new Promise((resolve, reject) => {
    splitEncodeChain = splitEncodeChain.then(async () => {
      try {
        const payload = await window.dbxPlugin.request<{ base64: string }>("ssh/terminal/encodeText", { encoding, text });
        resolve(window.dbxPlugin.decodeBase64(payload.base64));
      } catch (cause) { reject(cause); }
    });
  });
}
function makeAiOutputDecoder(encoding: TerminalEncoding): TextDecoder {
  return new TextDecoder(encoding === "utf-8" ? "utf-8" : "gb18030", { fatal: false });
}
function applyTerminalEncoding(encoding: TerminalEncoding): void {
  terminalEncoding.value = encoding;
  terminalCodec.reset(encoding);
  aiOutputDecoder = makeAiOutputDecoder(encoding);
  splitPane.resetOutputDecoders(connectionId.value);
}
watch(() => connection.value.terminalEncoding, (value) => {
  // 连接切换/重推一律复位为表单值（含 utf-8）：上一连接的临时切换不外溢。
  applyTerminalEncoding(sanitizeTerminalEncoding(value));
});
const storedSerialConfig = ref<StoredSerialConfig | undefined>(undefined);
watch(connectionId, () => {
  storedConnectionProtocol.value = "";
  storedSerialConfig.value = undefined;
});
// 连接协议（对标 Tabby profile）：sidecar 暂存的权威协议 > 宿主连接表单的
// protocol 字段，缺省 ssh。非 SSH 连接由 openSession 路由到各自的会话视图，
// 不建立 SSH 会话。
const connectionProtocol = computed<"ssh" | "telnet" | "vnc" | "serial" | "rdp">(() => {
  const protocol = storedConnectionProtocol.value || connection.value.protocol;
  return protocol === "telnet" || protocol === "vnc" || protocol === "serial" || protocol === "rdp" ? protocol : "ssh";
});
// RDP 连接（宿主表单 protocol=rdp）：SSH/SFTP/主机运维整类能力在 RDP 连接上
// 无处生效，工具条、面板与覆盖层按连接协议整体隐藏（而非置灰）——与 localUiMode
// 的"local 模式隐藏 SSH 专属动作"惯例一致。区别于 isRdpMode（仅 RDP 会话激活
// 期），连接级门控让断开态下残留的 SSH 入口也不再出现。并集 isRdpMode 兜住
// 对话框直连路径（不经 openSession 查询，表单协议无从知晓）与会话已激活、
// 协议查询尚未返回的窗口期——这两段里 SSH 入口同样一处都不该出现。
const isRdpConnection = computed(() => connectionProtocol.value === "rdp" || isRdpMode.value);
const canWrite = computed(() => !connection.value.readOnly && !connectionReadOnly.value);
const selectedEntry = computed(() => entries.value.find((entry) => entry.uri === selectedPath.value));
const connected = computed(() => terminalState.value === "connected" && !!session.value);
const sessionStatus = computed<WorkbenchSessionStatus | "local">(() => (localUiMode.value ? "local" : describeWorkbenchSessionStatus(terminalState.value, { reattaching: reconnectPending.value })));
// 本地模式徽标附带 shell 名（Local · Zsh），一眼可见当前在哪种 shell 里。
const sessionPillText = computed(() => {
  // 串口徽标显示 port@baud（Serial · /dev/ttyUSB0@115200），一眼可见线路参数。
  if (isSerialMode.value) return `${t("serial.pillPrefix")} · ${serialTarget.value}`;
  // Telnet 徽标显示明文目标（Telnet · host:port），提示这是非 SSH 连接。
  if (isTelnetMode.value) return telnetState.value === "connecting" ? t("telnet.connecting") : `${t("telnet.pillPrefix")} · ${telnetTarget.value}`;
  // VNC 徽标显示远端桌面目标（VNC · host:port）。
  if (isVncMode.value) return vncState.value === "connecting" ? t("vnc.connecting") : `${t("vnc.pillPrefix")} · ${vncTarget.value}`;
  // RDP 徽标：连接中/重连中（带退避进度）显示状态，其余显示 host:port。
  if (isRdpMode.value) {
    if (rdpState.value.state === "connecting") return t("rdp.connecting");
    if (rdpState.value.state === "reconnecting") {
      return rdpState.value.maxAttempts > 0
        ? t("rdp.reconnectingAttempt", { attempt: rdpState.value.attempt, max: rdpState.value.maxAttempts })
        : t("rdp.reconnecting");
    }
    return `${t("rdp.pillPrefix")} · ${rdpTarget.value}`;
  }
  if (!isLocalMode.value || !localSession.value) return t(`sessionStatus.${sessionStatus.value}`);
  const kind = localSession.value.shell.split(/[\\/]/).pop() || localSession.value.shell;
  return `${t("sessionStatus.local")} · ${kind}`;
});
// Connect-error friendlification: raw sidecar/russh error strings stay as the
// tooltip detail while the primary line renders a localized per-category hint
// (auth / refused / DNS / timeout / host key). Non-connect errors pass through.
const terminalErrorDetail = computed(() => terminalError.value);
const terminalErrorFriendly = computed(() => {
  const kind = classifyConnectError(terminalError.value);
  return kind ? t(connectErrorKey(kind)) : "";
});
// Reconnect countdown lifecycle: while the backoff loop is pending a 250ms
// tick recomputes the pure countdown; any exit from "reconnecting" stops it.
// Hover tooltip for the terminal command marker strip: full command, exit
// code, duration and working directory (localized, multi-line).
const commandMarkerDetails = computed(() => commandMarkerTooltip(
  {
    command: commandMarker.command,
    exitCode: commandMarker.exitCode,
    durationMs: commandMarker.durationMs,
    elapsedMs: commandMarkerElapsed.value,
    cwd: commandMarker.cwd,
  },
  {
    command: t("terminalCommand.tooltipCommand"),
    exitCode: t("terminalCommand.tooltipExitCode"),
    duration: t("terminalCommand.tooltipDuration"),
    directory: t("terminalCommand.tooltipDirectory"),
  },
));
const connectionIdentity = computed(() => {
  // Connectionless local-terminal tab (including the restored shell): there is no connection identity to show.
  if (localUiMode.value && !connectionId.value) {
    if (isSerialMode.value) return `${t("serial.pillPrefix")} ${serialTarget.value}`;
    if (isTelnetMode.value) return `${t("telnet.pillPrefix")} ${telnetTarget.value}`;
    if (isVncMode.value) return `${t("vnc.pillPrefix")} ${vncTarget.value}`;
    return t("localTerminal.active");
  }
  const host = connection.value.host || connection.value.name || connectionId.value || "–";
  const identity = connection.value.username ? `${connection.value.username}@${host}` : host;
  const port = connection.value.port && connection.value.port !== 22 ? `:${connection.value.port}` : "";
  return `${identity}${port}`;
});
// 认证方式的本地化标签：已知方法名走 i18n，未知值原样展示（只读信息）。
const connectionAuthMethodLabel = computed(() => formatAuthMethodLabel(connectionAuthMethod.value, (method) => {
  const labels: Record<KnownAuthMethod, string> = {
    password: t("authMethodPassword"),
    "private-key": t("authMethodPrivateKey"),
    "private-key-password": t("authMethodPrivateKeyPassword"),
    agent: t("authMethodAgent"),
    auto: t("authMethodAuto"),
    none: t("authMethodNone"),
  };
  return labels[method];
}));
// 连接备注（#329）：webview 上下文若带 note（未来宿主/降级形态）优先，否则
// 用 openSession 里 connection/protocol 查回的 sidecar 权威值。
const storedConnectionNote = ref("");
const connectionNoteText = computed(() => normalizeConnectionText(connection.value.note) || storedConnectionNote.value);
// 连接色染色按主题分级（light 压低 alpha 保 muted 文字 AA 对比度，P2-4）。
const toolbarStyle = computed(() => toolbarTintStyle(connection.value.color, appearance.value.colorScheme));
// 终端让宽（纯计算在 lib/paneLayout）：SFTP 分栏按用户拖拽比例。Docker 面板
// 已改 metrics-float 同款浮层（终端面板内右上角，自右缘向左覆盖终端一角），
// 不再占分栏宽度，终端与 SFTP 布局不受其开合影响。
const terminalBasis = computed(() => ({
  flexBasis: terminalFlexBasis({ sftpOpen: sftpPaneOpen.value, splitRatio: splitRatio.value }),
}));
// 纵向分栏（issue #207）：「始终上下」/ 窄屏断点的两栏高度改由容器上的
// --pane-split 变量消费 splitRatio（拖拽/键盘微调唯一数据源），CSS 不再钉死。
// solo（SFTP 收起）不设变量，回落既有 solo 全屏规则。
const paneSplitStyle = computed(() => paneSplitCssVar({ sftpOpen: sftpPaneOpen.value, splitRatio: splitRatio.value }));
const orderedPaneClass = computed(() => [
  paneOrder.value === "sftp-left" ? "panes panes--reversed" : "panes",
  paneDirectionClass(paneDirection.value),
  sftpPaneOpen.value ? "" : "panes--solo",
].filter(Boolean).join(" "));
// 分栏当前生效轴向：auto 模式下跟随视口断点（与 style.css @media 同值），
// 强制模式恒定。事件时机（拖拽/键盘）现读现用，不做响应式缓存——resize 不会
// 触发重算，但下次事件自然取到新值。
function currentPaneDirection(): "column" | "row" {
  return resolvePaneDirection({ pref: paneDirection.value, viewportWidth: typeof window !== "undefined" ? window.innerWidth : undefined });
}
// 把手提示按轴向：纵向拖的是高度、横向拖的是宽度（与 onDividerKeydown 的
// 方向键映射一致）；跟随 currentPaneDirection 的断点/强制模式。
const dividerResizeHint = computed(() =>
  currentPaneDirection() === "column" ? t("dividerResizeHintHeight") : t("dividerResizeHint"),
);
// 列表排序/搜索/列布局/虚拟滚动：收口在 composables/useSftpListLayout。
const {
  sortedEntries,
  visibleEntries,
  virtualFileWindow,
  windowedEntries,
  fileRowsEl,
  onFileRowsScroll,
  sftpSearchDraft,
  clearSftpSearch,
  orderedVisibleColumns,
  sftpGridStyle,
  sftpFiltersActive,
  toggleColumn,
  columnDropIndicatorLeft,
  columnDragClass,
  onColPointerDown,
  onColResizeStart,
  onColResizeMove,
  onColResizeEnd,
  toggleSort,
  sortIcon,
} = useSftpListLayout({
  entries, sort, visibleColumns, columnOrder: sftpColumnOrder, sftpColumnWidths, sftpNameWidth,
  sftpSearch, sftpTypeFilter, sftpShowHidden,
  session, sudoMode, currentPath,
  scrollNamespace: () => connectionId.value,
  rowHeight: sftpFileRowHeight,
  loadDirectory: (path?: string) => loadDirectory(path),
  persistState,
});

// 文件传输占用统一语义：ZMODEM 或 trzsz 任一持有终端流即视为 busy。
const terminalTransferBusy = computed(() => zmodemBusy.value || trzszBusy.value);
const selectedEntries = computed(() => entries.value.filter((entry) => selectedUriSet.value.has(entry.uri)));

function initialState(): WorkbenchState {
  const value = hostContext.value.workbenchState;
  return value && typeof value === "object" ? (value as WorkbenchState) : {};
}

/** 启动时没有任何可信的初始目录：连接成功后回落服务器主目录（sftp/home）。 */
const sftpInitialPathPending = ref(false);

/** 水合跨重启的布局/视图全局偏好（issue #178）：作为新工作台的初始值——
 *  字段缺省保持硬编码默认，随后 workbenchState 的会话恢复字段存在时覆盖。 */
function applyWorkbenchLayoutPrefs() {
  let prefs = null;
  try {
    prefs = sanitizeWorkbenchLayoutPrefs(JSON.parse(pluginStore.getItem(WORKBENCH_LAYOUT_KEY) ?? "null"));
  } catch {
    prefs = null;
  }
  if (!prefs) return;
  if (prefs.paneOrder) paneOrder.value = prefs.paneOrder;
  if (prefs.paneDirection) paneDirection.value = sanitizePaneDirection(prefs.paneDirection);
  if (prefs.splitRatio !== undefined) splitRatio.value = prefs.splitRatio;
  // 面板开合记的是用户最近一次的手动切换；偏好里没有时维持设置页的
  // 「默认打开」偏好（sftpPaneOpen ref 的初始值即来自它）。
  if (prefs.sftpPaneOpen !== undefined) sftpPaneOpen.value = prefs.sftpPaneOpen;
  if (prefs.visibleColumns) visibleColumns.value = sanitizeVisibleColumns(prefs.visibleColumns);
  if (prefs.sftpColumnOrder) sftpColumnOrder.value = sanitizeSftpColumnOrder(prefs.sftpColumnOrder);
  if (prefs.sftpColumnWidths) {
    const allCols: SftpColumn[] = ["size", "modified", "kind", "owner", "group", "permissions"];
    for (const col of allCols) {
      const num = prefs.sftpColumnWidths[col];
      if (typeof num === "number") sftpColumnWidths[col] = Math.max(COLUMN_MIN_WIDTHS[col], Math.min(COLUMN_WIDTH_MAX, num));
    }
  }
  if (prefs.sftpNameWidth !== undefined) sftpNameWidth.value = Math.max(NAME_COLUMN_MIN, Math.min(NAME_COLUMN_MAX, prefs.sftpNameWidth));
  if (prefs.showHidden !== undefined) sftpShowHidden.value = prefs.showHidden;
  if (prefs.sort) sort.value = prefs.sort;
}

function restoreUiState() {
  // 两层布局持久化（issue #178 双方案合并）：1) pluginStore 全局偏好
  // （ssh-workbench-layout）先水合为新工作台初始值；2) UI 镜像
  // （ssh-workbench-ui，0.7.6-beta.1 起）作底层默认、initialState 作权威
  // 覆盖——宿主缺 workbenchState 桥时 initialState 恒空对象，镜像整组生效；
  // 桥在时每工作台状态照旧优先，镜像只补它没有的键。
  applyWorkbenchLayoutPrefs();
  const mirror = readWorkbenchUiMirror();
  const restored = initialState();
  const state = { ...mirror, ...restored };
  // SFTP 初始目录固定为服务器主目录（sftp/home），不做任何记忆：
  // 镜像 sftpPath 是跨工作台共用的单键，按连接记忆又会因键白名单/读改写串到
  // 别的主机——两者都会让新主机一开面板就停在上台主机的目录并报
  // 「无法加载该路径」。每次打开都从家目录开始，行为可预测。
  sftpInitialPathPending.value = true;
  currentPath.value = "/";
  splitRatio.value = typeof state.splitRatio === "number" && state.splitRatio >= 35 && state.splitRatio <= 80 ? state.splitRatio : splitRatio.value;
  paneOrder.value = state.paneOrder === "sftp-left" ? "sftp-left" : state.paneOrder === "terminal-left" ? "terminal-left" : paneOrder.value;
  // Dock panel surface：SFTP 面板默认不开（不自动列目录/不自动建 SFTP 会话，
  // dock 保持轻量）；需要文件面板时用 panel-actions 的开关手动打开（连接建立时
  // loadDirectory 本就会拉列表，打开即有数据）。
  sftpPaneOpen.value = panelSurface.value ? false : resolveSftpPaneOpen(state, sftpPaneOpen.value);
  // 本地终端工作台没有 SFTP 语义：连接less tab 的恢复态/布局镜像若带开合
  // 记录，会在 !localUiMode 门控下留下幽灵分栏（模板 v-if 只显式防了 RDP），
  // 恢复层一律收起。hostContext 在本函数之前已水合（initialize 7787）。
  if (readPluginMode(hostContext.value) === "local-terminal") sftpPaneOpen.value = false;
  // Dock panel surface：目录跟随是 SFTP 面板能力，面板一律关闭。
  // 恢复的 tab 用 per-workbench 状态；全新工作台回落全局偏好（pluginStore）。
  followDirectory.value = panelSurface.value ? false : resolveDirectoryFollow(state, loadDirectoryFollowPref());
  sudoMode.value = state.sudoMode === true && canWrite.value;
  // 一次性迁移：双行名称与类型列上线前的列偏好重置为新默认；权限并入名称列，
  // 之后的自定义选择照常持久化。
  const legacyColumns = state.visibleColumns != null && state.columnsV3 !== true;
  if (legacyColumns) visibleColumns.value = [...DEFAULT_VISIBLE_COLUMNS];
  else if (state.visibleColumns != null) visibleColumns.value = sanitizeVisibleColumns(state.visibleColumns);
  if (state.sftpColumnOrder != null) sftpColumnOrder.value = sanitizeSftpColumnOrder(state.sftpColumnOrder);
  // 恢复列宽，未知列或越界用默认值兜底；state 无该列宽度时保持当前值
  // （布局偏好层已写入的值或默认值）。
  const saved = state.sftpColumnWidths || {};
  const allCols: SftpColumn[] = ["size", "modified", "kind", "owner", "group", "permissions"];
  for (const col of allCols) {
    const raw = saved[col];
    if (typeof raw === "number") sftpColumnWidths[col] = Math.max(COLUMN_MIN_WIDTHS[col], Math.min(COLUMN_WIDTH_MAX, raw));
  }
  if (typeof state.sftpNameWidth === "number") sftpNameWidth.value = Math.max(NAME_COLUMN_MIN, Math.min(NAME_COLUMN_MAX, state.sftpNameWidth));
  // 镜像/桥里若带 showHidden/sort（ssh-workbench-ui 布局子集，beta.1 起），
  // 字段存在即覆盖偏好水合值；缺字段时保持全局偏好或硬编码默认。
  if (typeof state.sftpShowHidden === "boolean") sftpShowHidden.value = state.sftpShowHidden;
  const savedSort = state.sftpSort;
  if (savedSort && (savedSort.column === "name" || savedSort.column === "size" || savedSort.column === "modified")) {
    sort.value = { column: savedSort.column, direction: savedSort.direction === "desc" ? "desc" : "asc" };
  }
  lastSequence = typeof state.terminalSequence === "number" ? state.terminalSequence : 0;
  // RDP 会话内选择的桌面尺寸（P0-2）：仅在契约门限内采用。
  const rdpSavedWidth = typeof state.rdpWidth === "number" ? state.rdpWidth : 0;
  const rdpSavedHeight = typeof state.rdpHeight === "number" ? state.rdpHeight : 0;
  rdpPersistedSize.value = rdpSavedWidth >= 640 && rdpSavedWidth <= 3840 && rdpSavedHeight >= 480 && rdpSavedHeight <= 2160
    ? { width: rdpSavedWidth, height: rdpSavedHeight }
    : null;
}

function writeWorkbenchState() {
  // 布局镜像不再持久化 SFTP 路径：它是跨工作台共用的单键，路径会被「最后浏览
  // 的那台主机」覆盖，恢复时必然串到别的连接（SFTP 面板现在固定从主目录开始）。
  const uiMirror = {
    followDirectory: followDirectory.value,
    sudoMode: sudoMode.value,
    splitRatio: splitRatio.value,
    paneOrder: paneOrder.value,
    sftpPaneOpen: sftpPaneOpen.value,
    visibleColumns: visibleColumns.value,
    sftpColumnOrder: [...sftpColumnOrder.value],
    columnsV2: true,
    columnsV3: true,
    sftpColumnWidths: { ...sftpColumnWidths } as Record<string, number>,
    sftpNameWidth: sftpNameWidth.value,
    sftpShowHidden: sftpShowHidden.value,
    sftpSort: { column: sort.value.column, direction: sort.value.direction },
  };
  // 布局镜像双写（issue #178）：宿主缺 workbenchState 桥时它是唯一持久层；
  // 桥在时镜像只作恢复兜底（见 restoreUiState 的合并方向）。
  writeWorkbenchUiMirror(uiMirror);
  // 同一载荷写穿跨重启的全局布局偏好（ssh-workbench-layout）：workbenchState 按
  // sessionId 键控、重启即孤儿化，这里把最近一次布局/视图状态另存一份作新工作台初始值。
  try {
    pluginStore.setItem(WORKBENCH_LAYOUT_KEY, JSON.stringify({
      paneOrder: paneOrder.value,
      paneDirection: paneDirection.value,
      splitRatio: splitRatio.value,
      sftpPaneOpen: sftpPaneOpen.value,
      visibleColumns: visibleColumns.value,
      sftpColumnOrder: [...sftpColumnOrder.value],
      sftpColumnWidths: { ...sftpColumnWidths },
      sftpNameWidth: sftpNameWidth.value,
      showHidden: sftpShowHidden.value,
      sort: sort.value,
    }));
  } catch {
    // 存储不可用（沙箱降级链耗尽）：会话恢复态照写，全局偏好退化为本次会话。
  }
  return window.dbxPlugin.workbenchState?.set({
    sessionId: session.value?.sessionId,
    terminalSequence: lastSequence,
    ...uiMirror,
    sftpColumnWidths: { ...sftpColumnWidths },
    ...(rdpPersistedSize.value ? { rdpWidth: rdpPersistedSize.value.width, rdpHeight: rdpPersistedSize.value.height } : {}),
  }).catch(() => undefined);
}

function persistState() {
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    void writeWorkbenchState();
  }, 150);
}

// —— 自定义 tooltip（对齐 DBX 宿主的气泡提示）——
// 全局接管 title 属性：悬停或键盘聚焦时把值挪到 data-tooltip（抑制原生慢速
// 灰框），350ms 后显示主题化气泡；下方空间不足翻到上方。模板无需改动，所有
// 现有和未来的 title 自动生效。
const tooltip = ref<{ text: string; x: number; y: number; above: boolean; arrowOffset: number } | null>(null);
const tooltipBubble = ref<HTMLElement>();
let tooltipEl: HTMLElement | null = null;
let tooltipTimer = 0;

function hideTooltip() {
  window.clearTimeout(tooltipTimer);
  tooltipTimer = 0;
  tooltip.value = null;
  tooltipEl = null;
}

function scheduleTooltip(target: HTMLElement) {
  // title → data-tooltip：Vue 绑定只在值变化时重写 title，下次触发再挪一次。
  const title = target.getAttribute("title");
  if (title !== null) {
    target.setAttribute("data-tooltip", title);
    target.removeAttribute("title");
    // title 挪走后可访问名称会丢（VoiceOver/NVDA 读不出按钮）：回填 aria-label
    // 兜底；已有 aria-label 的元素以它为准，不覆盖。
    if (!target.hasAttribute("aria-label")) target.setAttribute("aria-label", title);
  }
  const text = target.getAttribute("data-tooltip")?.trim();
  if (!text) return;
  tooltipEl = target;
  tooltipTimer = window.setTimeout(() => {
    tooltipTimer = 0;
    if (!target.isConnected) return;
    const rect = target.getBoundingClientRect();
    const above = rect.bottom + 34 > window.innerHeight && rect.top > 34;
    const center = rect.left + rect.width / 2;
    tooltip.value = { text, x: center, y: above ? rect.top - 6 : rect.bottom + 6, above, arrowOffset: 0 };
    // 量出气泡实际宽度后重新钳位，保证整框（而非仅中心点）落在视口内；
    // 小三角按钳位偏差反向偏移，继续对准触发元素。
    void nextTick(() => {
      const bubble = tooltipBubble.value;
      const current = tooltip.value;
      if (!bubble || !current) return;
      const half = bubble.offsetWidth / 2;
      const clamped = Math.max(half + 8, Math.min(current.x, window.innerWidth - half - 8));
      if (clamped !== current.x) {
        tooltip.value = { ...current, x: clamped, arrowOffset: center - clamped };
      }
    });
  }, 350);
}

function onTooltipOver(event: MouseEvent) {
  const target = (event.target as HTMLElement | null)?.closest?.("[title], [data-tooltip]") as HTMLElement | null;
  if (target === tooltipEl) return;
  hideTooltip();
  if (!target) return;
  scheduleTooltip(target);
}

function onTooltipOut(event: MouseEvent) {
  if (!tooltipEl) return;
  const related = event.relatedTarget as HTMLElement | null;
  if (related && tooltipEl.contains(related)) return;
  hideTooltip();
}

// 键盘可达性：focusin/focusout 走同一套气泡（focus 锚定元素本身，
// 不依赖指针位置），blur 时收起。
function onTooltipFocusIn(event: FocusEvent) {
  const target = (event.target as HTMLElement | null)?.closest?.("[title], [data-tooltip]") as HTMLElement | null;
  if (target === tooltipEl) return;
  hideTooltip();
  if (!target) return;
  scheduleTooltip(target);
}

function onTooltipFocusOut(event: FocusEvent) {
  if (!tooltipEl) return;
  const related = event.relatedTarget as HTMLElement | null;
  if (related && tooltipEl.contains(related)) return;
  hideTooltip();
}

// 通知/错误横幅的动作按钮（下载完成的「打开文件/打开目录」、失败的「重试」）。
interface BannerAction {
  label: string;
  run: () => void;
}
// reka Toast 承载展示与计时（悬停暂停/滑动关闭为内建行为）；通知为单实例替换
// 语义——每次 show 递增 key 重挂 ToastRoot，时长重置（3500ms，带动作放宽到 8000ms）。
function showNotice(message: string, actions: BannerAction[] = []) {
  notice.value = message;
  noticeActions.value = actions;
  noticeKey.value += 1;
  noticeOpen.value = true;
}

function onNoticeOpenChange(open: boolean) {
  if (open) return;
  noticeOpen.value = false;
  notice.value = "";
  noticeActions.value = [];
}

function onSftpErrorOpenChange(open: boolean) {
  if (open) return;
  sftpErrorOpen.value = false;
  sftpError.value = "";
  sftpErrorRetry.value = null;
}

function showError(cause: unknown, target: "terminal" | "sftp" = "sftp", retry?: () => void) {
  const message = cause instanceof Error ? cause.message : String(cause);
  // 常见错误（权限不足/文件不存在）翻成友好文案；其余原样透出。
  const display = friendlySftpError(message, (key) => t(key)) ?? message;
  if (target === "terminal") terminalError.value = display;
  else {
    sftpError.value = display;
    sftpErrorRetry.value = retry ?? null;
    // 错误横幅与通知同款自动消失（保留手动关闭），时限放宽到 8s：
    // 错误信息通常更长，需要读完的时间。
    sftpErrorKey.value += 1;
    sftpErrorOpen.value = true;
  }
}

// 宿主派生的终端主题（未启用配色方案时的最终结果）：DBX 面板色 + 内置 16 色
// ANSI。作为「跟随宿主」基底，也是设置页预览的基准。
// 终端外观/主题/字体跟随：收口在 composables/useTerminalAppearance。
const {
  terminalTheme,
  hostTerminalTheme,
  applyTerminalPaddingVars,
  applyTerminalAppearance,
  updateTerminalAppearance,
  applyTerminalAppearanceTheme,
  saveTerminalAppearanceTheme,
  deleteTerminalAppearanceTheme,
  addImportedSchemes,
  removeImportedScheme,
  applyAppearance,
  registerOscColorQueryHandlers,
  hostTerminalFontFamily,
  hostFontObserver,
} = useTerminalAppearance({
  t, showNotice, appearance, terminalAppearance, terminalFontOverride, terminalFontSize,
  terminalWriteThrottle, terminalSyncOutput,
  terminal: () => terminal,
  scheduleFit,
  setTerminalFont: (family, size) => setTerminalFont(family, size),
});

function createTerminal() {
  if (!terminalHost.value || terminal) return;
  // 用户设置优先、未设置跟随宿主（issue #31）：合成一次，字号/字体族同步生效；
  // 重连/新开终端都经此路径拿到最终值。
  const font = resolveTerminalFont(terminalFontOverride.value, {
    fontFamily: hostTerminalFontFamily(appearance.value),
    fontSize: appearance.value.terminal.fontSize,
  });
  const optionPatch = terminalOptionPatch(terminalAppearance.value.settings);
  terminalFontSize.value = font.fontSize;
  const behaviorPatch = terminalBehaviorOptionPatch(terminalBehavior.value);
  terminal = new Terminal({
    convertEol: false,
    cursorBlink: optionPatch.cursorBlink,
    // 默认细竖线（bar）：块状光标在宽字距下显得笨重，竖线更接近常规输入框观感。
    // 具体形态由外观设置覆盖（样式/闪烁/失焦态三档）。
    cursorStyle: optionPatch.cursorStyle,
    cursorInactiveStyle: optionPatch.cursorInactiveStyle,
    fontFamily: font.fontFamily,
    fontSize: font.fontSize,
    fontWeight: optionPatch.fontWeight,
    fontWeightBold: optionPatch.fontWeightBold,
    lineHeight: optionPatch.lineHeight,
    letterSpacing: optionPatch.letterSpacing,
    drawBoldTextInBrightColors: optionPatch.drawBoldTextInBrightColors,
    minimumContrastRatio: optionPatch.minimumContrastRatio,
    // 行为类选项（对标 Tabby「Terminal」页）：回滚行数默认与既有硬编码一致。
    scrollback: behaviorPatch.scrollback,
    scrollOnUserInput: behaviorPatch.scrollOnUserInput,
    wordSeparator: behaviorPatch.wordSeparator,
    ignoreBracketedPasteMode: behaviorPatch.ignoreBracketedPasteMode,
    macOptionIsMeta: behaviorPatch.macOptionIsMeta,
    // SearchAddon 的 highlight decorations 走 proposed API，缺这一项会在
    // findNext/registerDecoration 时直接抛 "allowProposedApi option"。
    allowProposedApi: true,
    theme: terminalTheme(),
  });
  fitAddon = new FitAddon();
  searchAddon = new SearchAddon();
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(searchAddon);
  // 链接点击处理器自持：既做「需按住修饰键才可点」的门禁，也复刻 addon 默认的
  // 反制反向标签劫持（开空白窗 → 清 opener → 导航），不给安全打折扣。
  terminal.loadAddon(new WebLinksAddon(openTerminalLink));
  terminal.open(terminalHost.value);
  // 对标 electerm 的终端体验增强（须在 open 之后挂载）：
  // - Unicode 11 宽度表：emoji/新版 CJK 符号按两列计宽，旧宽度表会错位对齐；
  // - 内联图像（sixel + iTerm2 OSC 1337）：imgcat/chafa/htop 图表可渲染，
  //   像素上限与 electerm 同款 32MiB。
  // 连字 addon（@xterm/addon-ligatures）暂不引入：其 opentype.js 依赖走 Node
  // 内置模块，Electron（electerm）可用，本插件的沙箱 iframe 模块求值即崩，
  // 上游尚无浏览器安全构建。
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
  terminal.loadAddon(new ImageAddon({ pixelLimit: 33_554_432 }));
  registerOscColorQueryHandlers();
  osc52Disposable = terminal.parser.registerOscHandler(52, (data) =>
    handleOsc52ClipboardWrite(data, (text) => {
      // 远端主动写剪贴板同样进插件视图副本，供沙箱宿主的右键粘贴降级。
      terminalCopyCache.set(text);
      return writeClipboardText(text, clipboardDeps());
    }),
  );
  // WT-2（WezTerm 对标）：OSC 通知与 SetUserVar 白名单通道。xterm 内核对未知
  // OSC 静默吞掉不渲染不回显（terminalProtocolMatrix.spec.ts 实测锚点），要
  // 消费必须在 parser 层挂 handler。xterm 6 对同一 OSC id 的多 handler 按
  // 「后注册先执行」派发、true 即截停：本组 handler 只对白名单 payload 返回
  // true，其余返回 false 落回 ImageAddon（OSC 1337 内联图像）等既有通道。
  const showTerminalOscNotice = (title: string, body: string) => {
    // 通知来自远端会话，正文原样透出（已截断/压行）；无标题时补七语来源标题，
    // 与 SFTP/下载等同面通知区分开。
    showNotice(`${title || t("terminalOsc.defaultTitle")}: ${body}`);
  };
  oscFeedDisposables = [
    // OSC 9（iTerm2 growl 风格）：payload 即正文。
    terminal.parser.registerOscHandler(9, (data) => {
      const notice = parseOsc9Notification(data);
      if (notice) showTerminalOscNotice(notice.title, notice.body);
      return notice !== null;
    }),
    // OSC 777：仅消费 `notify;TITLE;BODY` 类（kitty/urxvt 约定），其余种类不认识
    // 不消费（白名单语义）。
    terminal.parser.registerOscHandler(777, (data) => {
      const notice = parseOsc777Notify(data);
      if (notice) showTerminalOscNotice(notice.title, notice.body);
      return notice !== null;
    }),
    // OSC 1337 SetUserVar（iTerm2 shell 集成）：cwd 元数据走目录跟随优先通道，
    // cd 即刻跟随、不等提示符时刻的 OSC 7；其余 user-var 只确认消费不动作
    // （WezTerm user-var-changed 事件的等价消费面，后续可在此扩展）。
    terminal.parser.registerOscHandler(1337, (data) => {
      const userVar = parseOsc1337SetUserVar(data);
      if (!userVar) return false;
      const cwd = cwdFromUserVar(userVar.name, userVar.value);
      if (cwd) {
        userVarCwdEvent = { path: cwd, at: Date.now() };
        terminalCwd.value = cwd;
        // 本地终端模式没有远端 SFTP 可跟随（loadDirectory 作用于 SSH 会话）。
        if (followDirectory.value && !isLocalMode.value) void loadDirectory(cwd, true);
      }
      return true;
    }),
  ];
  // #306：备用屏切换（vim/htop 进入/退出）自动在宽列/可视列间同步并补发 PTY resize。
  registerAltScreenWatch(terminal, scheduleNoWrapSync);
  terminal.attachCustomKeyEventHandler(handleTerminalKey);
  searchAddon.onDidChangeResults(({ resultCount, resultIndex }) => {
    if (!searchOpen.value) return;
    searchResultCount.value = resultCount;
    searchResultIndex.value = resultCount > 0 && resultIndex >= 0 ? resultIndex + 1 : 0;
    searchMatchState.value = resultCount > 0 ? "match" : "no-match";
  });
  // Named handler: main's WKWebView input-loss fallback shares this route.
  // Gate is local-terminal aware (a4): no SSH session AND no local shell means
  // there is no PTY to receive input.
  const routeTerminalData = (data: string) => {
    if (!session.value && !localSession.value) return;
    // 文件传输占用路由：trzsz 持有流时，传输中的输入进 filter（Ctrl+C 停传输、
    // 其余吞掉），等待协商期直接吞掉（防止杂散键入干扰 trz 握手）；zmodem 持有
    // 流时输入保持阻塞，否则走普通 PTY 键盘写入（8 字节序号前缀已封装）。
    const route = resolveTerminalInputRoute({ zmodemBusy: zmodemBusy.value, trzszBusy: trzszBusy.value });
    if (route === "trzsz") {
      feedTrzszTerminalInput(data);
      terminalDiag.swallowed += 1;
      return;
    }
    if (route === "blocked") {
      terminalDiag.swallowed += 1;
      return;
    }
    // `#` 直连生成等待期：输入冻结（全部吞键防误操作/重复发起），Esc 本地
    // 放弃——令牌过期，迟到的结果不回填（generateText 无取消桥）。
    if (aiSearchPending.value) {
      if (data === "\u001b") {
        aiSearchToken += 1;
        aiSearchPending.value = false;
        aiSearchPendingQuery.value = "";
        aiSearchAnchor.value = null;
        showNotice(t("aiSearch.abandonedNotice"));
      }
      terminalDiag.swallowed += 1;
      return;
    }
    // # AI 命令搜索模式（Warp AI Command Search 同位）：激活后 onData 全部
    // 改道本地状态机，字节不进 PTY（退出无需擦远端）；回车发起宿主 AI 会话。
    if (aiSearchState.value.active) {
      const previous = aiSearchState.value;
      const next = nextAiSearchState(aiSearchState.value, classifyAiSearchInput(data));
      aiSearchState.value = next.state;
      if (next.action === "submit") void submitAiSearch(previous.query);
      else if (next.action === "cancel") closeAiSearch();
      else syncAiSearchAnchor();
      terminalDiag.swallowed += 1;
      return;
    }
    // 激活判定：空行键入 #、能力+开关就绪、所有浮层/执行态门干净——# 字节
    // 不发远端（能力缺失时 # 照常放行，shell 注释语义天然兜底）。
    if (
      data === "#" &&
      pendingTerminalInput === "" &&
      aiBridgeOk() &&
      aiSettingsState.value.search &&
      canActivateAiSearch({
        alternateActive: terminal?.buffer.active.type === "alternate",
        commandRunning: commandRunning.value,
        transferBusy: terminalTransferBusy.value,
        suggestionOpen: suggestionOpen.value,
        completionOpen: completionOpen.value,
        historyPanelOpen: historyPanelOpen.value,
        quickSelectOpen: quickSelectOpen.value,
        searchOpen: searchOpen.value,
      })
    ) {
      aiSearchState.value = { active: true, query: "" };
      dismissPromptHints();
      syncAiSearchAnchor();
      terminalDiag.swallowed += 1;
      return;
    }
    // 首帧优化：键入字节先发送，输入记录随后同步完成，bookkeeping 不阻塞发送路径。
    // 命令建议（P1-1）：行快照先于 trackPendingInput 取（\r 会清空行缓冲），
    // 之后按输入事件推进抑制门并刷新浮层。快速命令/粘贴/自动应答不走路由，
    // 天然不会触发浮层，也不会进入采集。
    sendTerminalInputText(data);
    const lineBeforeInput = pendingTerminalInput;
    trackPendingInput(data);
    // 历史面板手动输入联动（issue #216 × #108 反馈二合并裁决）：
    // prefix 模式（裸 ↑ 前缀搜索唤起）由 refineHistoryPanelFromInput 独占
    // ——backspace 收窄/打字实时过滤/回车与 Ctrl+C 收口都是该模式的核心
    // 交互，typeClose 的「打字即收」语义在此让位（面板内容正随输入联动，
    // 收起反而打断）。普通模式（热键/点击唤起）走 typeClose 裁决：开启
    // 一律收起（任何编辑都表示用户已离开面板语境），关闭时回车收起、其余
    // 键入进常驻过滤。
    refineHistoryPanelFromInput(data);
    if (historyPanelOpen.value && !historyPanelPrefixMode.value) {
      if (resolveHistoryPanelTypeAction(historyPanelTypeClose.value, data) === "close") {
        closeHistoryPanel();
      } else {
        historyPanelQuery.value = pendingTerminalInput;
        updateHistoryPanelFilter(false);
      }
    }
    refreshSuggestionsAfterInput(data, lineBeforeInput);
    refreshGhostAfterInput(data);
    terminalDiag.keys += 1;
  };
  disposeInput = terminal.onData(routeTerminalData);
  // xterm.js 6.1 still drops rapid direct commits on macOS WKWebView when an
  // IME reports printable keys as keyCode=229 (#5887/#6045/#6144 upstream).
  // The adapter runs before xterm's hidden textarea listeners and routes only
  // single-byte text outside real composition through the same PTY path.
  // 右键菜单打开时暂停直写捕获（P2-8）：菜单操作不该漏进 PTY。
  disposeWebkitInputFallback = installMacWebkitInputFallback({ terminal, onData: (data) => {
    if (terminalMenuOpen.value) return;
    routeTerminalData(data);
  } });
  // 选中复制（可在设置里关闭）：选择一变化即静默写入剪贴板，不弹提示。
  // 系统剪贴板写链可能整体失败（沙箱 iframe），插件视图副本必须照记——
  // 右键粘贴在宿主读链断掉时靠它兜底。
  disposeSelectionCopy = terminal.onSelectionChange(() => {
    if (!termSelectCopy.value || !terminal?.hasSelection()) return;
    const selection = terminal.getSelection();
    terminalCopyCache.set(selection);
    void writeClipboardText(selection, clipboardDeps()).catch(() => undefined);
  });
  // 终端响铃（对标 Tabby「Terminal → Sound」）：xterm 6.x 移除了 bellStyle，
  // 只在每次响铃时抛 onBell，因此「关闭 / 视觉 / 听觉」三态只能由这里自行实现。
  disposeTerminalBell = terminal.onBell(handleTerminalBell);
  // 捕获阶段的 paste 监听：拦截 Ctrl+V 之外的所有粘贴路径（浏览器右键菜单等），
  // 统一走风险确认后再写入终端。
  terminalPasteHandler = (event) => interceptTerminalPaste(event);
  terminalHost.value.addEventListener("paste", terminalPasteHandler, true);
  terminalWheelHandler = (event) => handleTerminalWheel(event);
  terminalHost.value.addEventListener("wheel", terminalWheelHandler, { passive: false, capture: true });
  terminalMouseDownHandler = (event) => handleTerminalMouseDown(event);
  terminalHost.value.addEventListener("mousedown", terminalMouseDownHandler);
  terminalMouseUpHandler = (event) => handleTerminalMouseUp(event);
  terminalHost.value.addEventListener("mouseup", terminalMouseUpHandler);
  // #247 加固：宿主 WKWebView 下 WebGL 画布层可能吞掉 mousedown 的焦点传递
  // （DOM 渲染点行元素正常聚焦，WebGL 渲染点 canvas 后 textarea 不聚焦→无法
  // 键入）。capture 阶段在 xterm 内部处理之前显式聚焦；xterm 焦点链正常时
  // 是幂等 no-op，选中拖拽不受影响（focus 在 mousedown 即达成）。
  terminalHostFocusHandler = () => terminal?.focus();
  terminalHost.value.addEventListener("mousedown", terminalHostFocusHandler, true);
  // #220 守卫接线：mousedown/mouseup 只喂状态机（真实拖选不干预），mousemove
  // 做无按键扩展判定——两拍窗口内选区串持续变化即清一次。监听挂终端宿主，
  // 与既有 per-terminal 处理器同生命周期（onBeforeUnmount 成对摘除）。
  ghostSelectionGuardHostMouseDownHandler = () => ghostSelectionGuard.onMouseDown();
  terminalHost.value.addEventListener("mousedown", ghostSelectionGuardHostMouseDownHandler, true);
  ghostSelectionGuardHostMouseMoveHandler = (event) => {
    const verdict = ghostSelectionGuard.onMouseMove({
      buttons: event.buttons,
      selection: terminal?.hasSelection() ? terminal.getSelection() ?? null : null,
    });
    if (verdict === "cleared") terminal?.clearSelection();
  };
  terminalHost.value.addEventListener("mousemove", ghostSelectionGuardHostMouseMoveHandler);
  // 终端宿主尺寸变化（窗口缩放/命令条让位）时：fit 重排行数之外，还要
  // 重读建议浮层锚点——光标行/列的像素位置随行高与滚动变化，浮层开着时
  // 停在旧位置会错位或越过新边界（review 第二批：resize 主动重定位）。
  resizeObserver = new ResizeObserver(() => {
    scheduleFit();
    syncSuggestionAnchorsOnSettle();
    syncGhostAnchorOnSettle();
  });
  resizeObserver.observe(terminalHost.value);
  if (webglEnabled.value && !wallpaperActive.value) {
    webglRenderer.value = attachWebglRenderer(terminal, () => new WebglAddon(), webglRecoveryOptions());
  }
  if (highlightEnabled.value) attachHighlightRender();
  if (actionLinksEnabled.value) attachActionLinks();
  if (isGutterActive()) attachGutterListeners();
  scheduleFit();
}

// 设置开关即时生效：开=挂 renderer（失败静默回退 DOM），关=dispose。
function setWebglEnabled(next: boolean) {
  webglEnabled.value = next;
  persistWebglEnabled(next);
  if (!terminal) return;
  webglRenderer.value = syncWebglRenderer(terminal, next, webglRenderer.value, () => new WebglAddon(), webglRecoveryOptions());
}

/**
 * 终端快捷键派发（对标 Tabby「Hotkeys」页）：先由 lib 侧把事件折算成规范组合串
 * （基于 event.code，Shift 恒保留为修饰键，故 Ctrl+= 与 Ctrl+Shift+= 不会塌成一个），
 * 再到用户可改写的注册表里查动作。lib 只做纯解析与匹配，命令执行留在 App。
 *
 * 默认表刻意不绑裸 Ctrl+A / Ctrl+C / Ctrl+F：这些要留给远端 shell 的
 * readline 与 SIGINT，只有 macOS 的 Cmd 系列、以及其余平台的 Ctrl+Shift 系列被占用。
 */
function handleTerminalKey(event: KeyboardEvent) {
  if (event.type !== "keydown") return true;
  // 锁定键（Caps Lock/Num Lock/Scroll Lock）不产生终端字节，绝不交给 xterm：
  // xterm 的 CompositionHelper 在组合期间遇到未特判的 keydown 会同步
  // finalize 组合，把尚未上屏的拼音预输入提前发往 PTY，随后 compositionend
  // 再发一次——正是中文输入法按 Caps Lock 时的「提前发送/重复输入」
  // （fork 0.1.9 修复 1）。返回 false 只让 xterm 跳过，不 preventDefault
  // （大小写锁定照常生效）。
  if (isLockKeyEvent(event)) return false;
  // 右键菜单打开时暂停终端键盘捕获（P2-8）：按键归菜单导航，不落远端 shell
  // （macOS 直写路径已在 onData 包装层同步暂停）。不取消浏览器默认动作。
  if (terminalMenuOpen.value) return false;
  // xterm 的 false 只跳过终端处理，不会取消浏览器默认动作或冒泡。
  const consume = () => {
    event.preventDefault();
    event.stopPropagation();
    return false;
  };
  // IME 组合中不出 ghost（组合文本尚未落行；提交后的 onData 会重算）。
  if (event.isComposing || event.keyCode === 229) hideGhostSuggestion();
  // ghost 逐词接受（Ctrl+→ / Ctrl+Shift+→，macOS / Windows·Linux 同收；
  // Warp word-accept）：只注入剩余文本的首个「空白串 + 词」块。#138 批 2 起
  // 与结构化补全菜单同屏共存——菜单只占用 ↑↓/Tab/Esc，带修饰的 → 归 ghost。
  // 复查 commandRunning/传输占用（与 evaluateGhost 同门）：update 与 accept
  // 之间远端可能已开跑（回车竞态），不能把剩余字节打进运行中的命令。
  if (
    ghostMatch.value &&
    !suggestionOpen.value &&
    matchesGhostWordAccept(event.key, event) &&
    !(commandRunning.value || terminalTransferBusy.value)
  ) {
    acceptGhostSuggestionWord();
    return consume();
  }
  // ghost 整段接受（Warp 口径三键恒可用：裸 → / Ctrl+F / Ctrl+E——ghost 态
  // 光标在行尾，截获 0x06/0x05 等价 → 与 End，无 ghost 时照发远端 readline；
  // 「Tab 接受建议」开关开启时 Tab 在无菜单态也接受，菜单开着则归菜单）：
  // #138 批 2 起不再被结构化补全菜单抑制（菜单不占用裸 →；ghost 是行内灰
  // 字、菜单在光标行上/下，同屏共存）。历史建议浮层开着时无 ghost（数据分
  // 工），此判保持。未命中接受键的按键原样放行给 shell。
  if (
    ghostMatch.value &&
    !suggestionOpen.value &&
    (matchesGhostFullAccept(event.key, event, { ctrlFPassthrough: ctrlFPassthrough.value }) || (ghostTabAccept.value && event.key === "Tab" && !completionOpen.value)) &&
    !(event.ctrlKey && event.key === "Tab") &&
    !(commandRunning.value || terminalTransferBusy.value)
  ) {
    // 用过即散：接受 ghost 命中引导条教的键位（→ / Ctrl+F / Ctrl+E），此后不再教。
    dismissPromptHints();
    acceptGhostSuggestion();
    return consume();
  }
  // Ctrl+F 终端搜索（issue #108a，iTerm2 同位）：ghost 建议可见待接受时上方
  // 分支已把 Ctrl+F 消费为整段接受（Warp 键位模型不变）；无 ghost 才轮到
  // 搜索。传输占用（trz/zmodem 协议拥有输入流）时放行——与 resolveTerminalInputRoute
  // 同判，不打断传输（Ctrl+F 的 0x06 由传输 filter/远端自行解释）；alternate
  // 屏（vim 的 Ctrl+F 是向前翻页，#108 反馈三）同样放行远端，本地搜索走
  // Ctrl+Shift+F 热键兜底。
  if (
    event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
    event.key.toLowerCase() === "f" &&
    resolveCtrlFRoute({
      ghostVisible: !!ghostMatch.value,
      transferBusy: terminalTransferBusy.value,
      alternateActive: terminal?.buffer.active.type === "alternate",
      ctrlFPassthrough: ctrlFPassthrough.value,
    }) === "search"
  ) {
    openTerminalSearch();
    return consume();
  }
  // 命令建议浮层开启时优先消费导航/回填键；Tab 仅在延伸/显式选中时回填，
  // 其余关闭浮层放行 shell 补全（issue #138）。结构化补全浮层（线 2）优先级
  // 更高，按键语义相同（↑↓/Tab/Enter/Esc）。
  if (
    completionOpen.value &&
    overlayOwnsKey(terminalOverlayKeyOwners(), event, "completion") &&
    handleCompletionKey(event)
  )
    return consume();
  if (
    suggestionOpen.value &&
    overlayOwnsKey(terminalOverlayKeyOwners(), event, "suggestion") &&
    handleSuggestionKey(event)
  )
    return consume();
  // Warp 式 history 面板（↑ 唤起）：面板开启时优先消费导航/回填键（↑↓ 移动、
  // Enter/Tab 回填、Esc 关闭），其余按键原样放行——焦点回到终端时打字仍会
  // 走 onData 链刷新锚点。未开启时裸 ↑ 经仲裁器唤起门打开全量视图（过滤交给
  // 面板内搜索框，不读行缓冲）；alternate 屏（vim/htop 靠 ↑ 导航）、命令运行中、
  // 传输占用、既有浮层开启时不抢 ↑，shell 原生 readline 历史在那些场景依旧可达。
  if (
    historyPanelOpen.value &&
    overlayOwnsKey(terminalOverlayKeyOwners(), event, "historyPanel") &&
    handleHistoryPanelKey(event)
  )
    return consume();
  if (
    event.type === "keydown" &&
    event.key === "ArrowUp" &&
    !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) &&
    !event.isComposing &&
    event.keyCode !== 229 &&
    terminalOverlayKeyOwners().arrowUp === "historyPanel"
  ) {
    openHistoryPanel();
    return consume();
  }
  // 搜索框已打开时 Esc 先关面板，不参与快捷键匹配（关闭键不可改写）。
  {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.shiftKey && (event.key === "d" || event.key === "D")) {
      // 快速输入丢失诊断浮层（#33/#71）：三计数锁定丢失层，双击浮层关闭。
      terminalDiagVisible.value = !terminalDiagVisible.value;
      return consume();
    }
  }
  if (event.key === "Escape" && terminalOverlayKeyOwners().escape === "search") {
    closeTerminalSearch();
    return consume();
  }
  // ghost 键位胶囊菜单开着时 Esc 先收菜单，不落远端（批 4e）。
  if (event.key === "Escape" && terminalOverlayKeyOwners().escape === "ghost") {
    ghostKeycapMenuOpen.value = false;
    return consume();
  }
  // Quick Select 浮层按键（WT-1）：↑↓ 移动、Enter 复制当前项、Esc 关闭。
  // 浮层是被动的（焦点留在终端、不接管键盘），未命中的按键原样放行远端 shell。
  if (
    quickSelectOpen.value &&
    overlayOwnsKey(terminalOverlayKeyOwners(), event, "quickSelect") &&
    handleQuickSelectKey(event)
  )
    return consume();
  const combo = keyComboFromEvent(event);
  if (!combo) return true;
  const hotkey = matchTerminalHotkey(terminalHotkeys.value, combo);
  const wordInput = terminalWordEditingInput(event, {
    enabled: terminalBehavior.value.altWordEditing,
    alternateActive: terminal?.buffer.active.type === "alternate",
    hotkeyMatched: hotkey != null,
  });
  if (wordInput !== undefined && terminal) {
    // input() fires onData: keep transfer gates, AI routing, history tracking
    // and the ordered PTY queue shared with native xterm keyboard input.
    terminal.input(wordInput, true);
    return consume();
  }
  switch (hotkey) {
    case "search":
      openTerminalSearch();
      return consume();
    case "quick-select":
      if (quickSelectOpen.value) closeQuickSelect();
      else openQuickSelect();
      return consume();
    case "command-history":
      // ↑ 裸键之外的补充唤起（可配置键位，默认含 Ctrl+R——Warp Command Search
      // 的默认键 workspace:show_command_search）：同一 gate，开↔关 toggle；
      // 热键入口聚焦搜索框（批 3d）——热键用户要的就是 Warp Ctrl+R 式搜索流。
      // 总开关关闭（issue #169）或 alternate 屏（vim 的 Ctrl+R 是 redo，less/
      // tmux copy-mode 同理，#108 反馈二顺带修复）时不 consume：原样透传远端；
      // 其余 gate 关闭场景维持吞键（传输占用放行 ^R 会污染 zmodem/trzsz
      // 字节流，交互提示待答会把控制字符打进 OTP 输入）。
      if (commandHistoryHotkeyPassthrough({ enabled: historyPanelEnabled.value, alternateActive: terminal?.buffer.active.type === "alternate" })) return true;
      if (historyPanelOpen.value) closeHistoryPanel();
      else if (historyPanelGateOpen()) openHistoryPanel(true);
      return consume();
    case "completions":
      // 手动唤起结构化补全菜单（Warp completions 手动键同位）：只在输入面
      // 可用时开门——history 面板/终端搜索占用时不开（避免浮层叠在其下），
      // alternate 屏/命令运行中/传输占用与自动弹出路径同门；菜单已开时等于
      // 重算刷新。引擎 off 或无候选由 controller 原样关闭，无副作用。
      if (historyPanelOpen.value || searchOpen.value) return consume();
      if (commandRunning.value || terminalTransferBusy.value || terminal?.buffer.active.type === "alternate") return consume();
      // 用过即散：手动补全命中引导条教的键位（Ctrl+Space），此后不再教。
      dismissPromptHints();
      openCompletionsManually();
      return consume();
    case "ai-fix":
      // 失败命令 AI 修复（Warp Fix-with-AI 同位）：修复条在场才动作；缺席时
      // 放行远端（键位未占用任何远端常用语义，放行最诚实）。
      if (!aiFixBar.value) return true;
      void aiFixFromBar();
      return consume();
    case "ai-assist":
      // 唤起 AI 助手（Warp Agent Mode 入口同位）：开关关闭/能力缺失给可见
      // 降级提示并消费；就绪则选中文本/屏幕尾部快照发起 ask 会话。
      if (!aiBridgeOk() || !aiSettingsState.value.assist) {
        showNotice(t("aiAssist.unavailable"));
        return consume();
      }
      void aiAssistFromTerminal();
      return consume();
    case "copy":
      // 无选区时不消费：裸 Ctrl+C 仍要作为 SIGINT 发给远端。
      if (!terminal?.hasSelection()) return true;
      void copyTerminalSelection();
      return consume();
    case "paste":
      // 不取消默认动作：放行浏览器原生 paste 事件（自带真实 clipboardData，
      // 沙箱 iframe 中无需剪贴板读权限），由 terminalHost 的 capture 拦截器
      // 统一走风险确认。stopPropagation 挡住宿主/文档级快捷键；返回 false
      // 让 xterm 跳过该键，否则 Ctrl+V 会先作为 ^V 字符发给远端。
      event.stopPropagation();
      return false;
    case "select-all":
      selectAllTerminal();
      return consume();
    case "clear":
      clearTerminal();
      return consume();
    case "zoom-in":
      adjustTerminalZoom(1);
      return consume();
    case "zoom-out":
      adjustTerminalZoom(-1);
      return consume();
    case "reset-zoom":
      resetTerminalZoom();
      return consume();
    case "scroll-to-top":
      terminal?.scrollToTop();
      return consume();
    case "scroll-to-bottom":
      terminal?.scrollToBottom();
      return consume();
    default:
      return true;
  }
}

// 终端响铃：视觉/听觉两态收口在 composables/useTerminalBell。
const {
  terminalBellFlash,
  handleTerminalBell,
} = useTerminalBell({ terminalBehavior });

/**
 * 链接点击（对标 Tabby「Mouse → Require a key to click links」）：链接修饰键未按下
 * 时直接忽略，把点击还给下面的终端内容。
 *
 * 打开动作逐句复刻 addon 内置处理器（先开空窗拿句柄 → 清 opener → 改写 location），
 * 只是多了上面这道修饰键闸门：清 opener 是防「反向标签劫持」的关键，不能省。
 * 沙箱 iframe 未开 allow-popups 时 window.open 会返回 null，此时静默放弃。
 */
// 终端鼠标交互：链接/中键粘贴/缩放滚轮/点击定位光标收口在 composables/useTerminalMouse。
const {
  openTerminalLink,
  handleTerminalMiddleClick,
  handleTerminalWheel,
  handleTerminalMouseDown,
  handleTerminalMouseUp,
} = useTerminalMouse({
  terminalBehavior, terminalMenuOpen,
  closeFileMenu: () => { fileMenu.value = undefined; },
  pasteTerminal,
  adjustTerminalZoom: (delta) => adjustTerminalZoom(delta),
  terminal: () => terminal,
  getTerminalHost: () => terminalHost.value,
  session,
  sendTerminalBytes,
  zmodemBusy: () => zmodemBusy.value,
  trzszBusy: () => trzszBusy.value,
});

// 终端缩放与字体设置落地：收口在 composables/useTerminalFontZoom。
const {
  adjustTerminalZoom,
  resetTerminalZoom,
  setTerminalFont,
  applyTerminalFontSize,
  applyTerminalFontSettings,
} = useTerminalFontZoom({
  t, showNotice, appearance, terminalAppearance, terminalFontOverride, terminalFontSize,
  terminal: () => terminal,
  scheduleFit,
  hostTerminalFontFamily,
});

// 跨表面终端外观同步（tab ↔ dock 底部栏）：两个表面是独立 webview，外观三键
// 写穿宿主 storage 后对端无通知（桥无 storage 变更事件）——host 通道低频轮询
// 直读桥、localStorage 档（浏览器直连）另有原生 storage 事件即时补拍；隐藏
// 期间停轮询、复现即补。防「自写未落地被读回旧值回落」的双闸门在 lib 状态机，
// 外观与字体写入分别经两条深度 watch 进闸。
const appearanceCrossSurfaceSync = useAppearanceCrossSurfaceSync({
  reader: createCrossSurfaceStorageReader(),
  subscribe: subscribeStorageEvents,
  currentAppearance: () => terminalAppearance.value,
  currentFont: () => terminalFontOverride.value,
  adopt: (decision) => {
    // 只落地非空部分：字体未变时不重写终端字体（避免无谓的持久化回声）。
    if (decision.appearance) {
      terminalAppearance.value = decision.appearance;
      persistTerminalAppearance(decision.appearance);
      applyTerminalAppearance();
    }
    if (decision.font) setTerminalFont(decision.font.fontFamily, decision.font.fontSize);
  },
});
watch(terminalAppearance, () => appearanceCrossSurfaceSync.noteAppearanceWrite(), { deep: true });
watch(terminalFontOverride, () => appearanceCrossSurfaceSync.noteFontWrite());

function openTerminalSearch() {
  if (!terminal) return;
  terminalMenuOpen.value = false;
  // iTerm2 风格：打开搜索时用当前选区首行预填查询，并带入持久化的选项开关。
  searchSeedQuery.value = terminalSearchSeedFromSelection(terminal.getSelection() || "");
  searchSeedOptions.value = sanitizeSearchOptions(pluginStore.getItem(TERMINAL_SEARCH_OPTIONS_KEY));
  searchOpen.value = true;
}

function closeTerminalSearch() {
  searchOpen.value = false;
  resetSearchResults();
  searchAddon?.clearDecorations();
  terminal?.focus();
}

function clearTerminalSearch() {
  resetSearchResults();
  searchAddon?.clearDecorations();
}

function resetSearchResults() {
  searchMatchState.value = "idle";
  searchResultIndex.value = 0;
  searchResultCount.value = 0;
}

// ---------------------------------------------------------------------------
// Quick Select Mode（WT-1，对标 WezTerm Quick Select）：注册表动作唤起浮层，
// 纯逻辑模块抽取可视区命中（正则/容量/去重见 lib/quickSelect.ts），这里只做
// 状态与复制接线。复制链与选中复制一致（插件视图副本 + 剪贴板桥逐级降级）。
// ---------------------------------------------------------------------------
// Quick Select：命中抽取/浮层/按键消费收口在 composables/useQuickSelect。
const {
  quickSelectOpen,
  quickSelectHits,
  quickSelectActive,
  openQuickSelect,
  closeQuickSelect,
  moveQuickSelectActive,
  copyQuickSelectHit,
  handleQuickSelectKey,
} = useQuickSelect({
  t, showNotice, showError,
  terminal: () => terminal,
  terminalMenuOpen, terminalCopyCache, clipboardDeps,
});

// ---------------------------------------------------------------------------
// Warp 式 history 面板（对标 Warp command history）：↑ 裸键（或注册表
// command-history 动作）唤起，commandHistory 过滤结果可视化快速回填。
// 纯逻辑（过滤/键位映射/门判定）在 lib/historyPanel.ts；这里只做状态接线——
// 打开即全量视图 + 聚焦面板内搜索框（过滤只认搜索框 query，不读行缓冲——
// 行缓冲模型在 Ctrl+U/方向键编辑后会残留残影）。选中即回填（shell ↑ 语义）：
// 打开/↑↓/点击/搜索框重过滤都把当前高亮命令实时写进输入行（replace
// TerminalLineWith 整行擦重打，不回车），行内容与面板高亮恒一致；悬停只
// 浏览不改高亮不改输入（选中只认键盘与点击）；取消导航（Esc / 底部最新一条
// 再 ↓）恢复打开前的原输入行并收起面板。
// ---------------------------------------------------------------------------
/** 打开门：任一浮层/alternate 屏/命令运行中/传输占用/终端交互提示待答
 *  （issue #150 及其反馈扩展，询问输入/选择场景）时不拦截 ↑。 */
function historyPanelGateOpen(): boolean {
  return canOpenHistoryPanel({
    completionOpen: completionOpen.value,
    suggestionOpen: suggestionOpen.value,
    quickSelectOpen: quickSelectOpen.value,
    searchOpen: searchOpen.value,
    alternateActive: terminal?.buffer.active.type === "alternate",
    commandRunning: commandRunning.value,
    transferBusy: terminalTransferBusy.value,
    interactivePromptPending: interactivePromptGatePending(),
  });
}

// ---------------------------------------------------------------------------
// 浮层键权仲裁器接线（docs/IMPL_PLAN_OVERLAY_KEY_ARBITER.zh-CN.md）：
// claims 的可见性沿用各浮层既有判定（can*/gate/open 布尔），判定零迁移——
// 仲裁器只把「这个键维度此刻归谁」收口为查表。惰性求值：仅浮层分支到达时
// 才构建/采样（普通键入不读 buffer，热路径零增量）。优先级一律取
// ARBITER_PRIORITIES 表，接线处不写数字。ghost 的 → 族接受分支不查表（其
// 组合键条件即让位编码的另一半，见 overlayArbiter.ts ClaimKey 注）。
function priority(key: ClaimKey, overlay: OverlayId): number {
  return ARBITER_PRIORITIES[key][overlay] ?? 0;
}

function terminalOverlayKeyOwners(): KeyOwners {
  const panelOpen = historyPanelOpen.value;
  return resolveKeyOwners([
    // 历史面板：开着全占导航/接受/Esc；关着仅持有裸 ↑ 的唤起——gate 判
    // false 即不可见，↑ 归远端（#150 交互提示待答态由此编码）。
    ...panelClaims(panelOpen),
    // 引导条锚点：唯一锚点 claimant；其他浮层在场时其自身 overlayOpen 门
    // （shouldShowPromptHints）已置不可见，仲裁器兜底不双持。
    { overlay: "promptHints", key: "anchor", priority: priority("anchor", "promptHints"), visible: promptHintsVisible.value },
    // ghost：→ 族词块/整段接受（让位建议浮层——数据分工；运行中/传输占用
    // 在分支内复查回车竞态）与键位胶囊菜单的 Esc；Tab 接受仅在开关开启且
    // 菜单未开时可见（对 completion 让位）。→ 族分支本体不查表（其组合键
    // 条件即让位编码的另一半），Tab/Esc 维度由 handleSuggestionKey 等查表。
    { overlay: "ghost", key: "tab", priority: priority("tab", "ghost"), visible: !!ghostMatch.value && !suggestionOpen.value && ghostTabAccept.value && !completionOpen.value },
    { overlay: "ghost", key: "accept", priority: priority("accept", "ghost"), visible: !!ghostMatch.value && !suggestionOpen.value },
    { overlay: "ghost", key: "escape", priority: priority("escape", "ghost"), visible: ghostKeycapMenuOpen.value },
    // 补全/建议/quick-select/搜索：开着即声明各自键域（判定在各 handler
    // 内，查表只决定轮不轮到它）。
    ...fourKeyClaims("completion", completionOpen.value),
    ...fourKeyClaims("suggestion", suggestionOpen.value),
    { overlay: "quickSelect", key: "arrowUp", priority: priority("arrowUp", "quickSelect"), visible: quickSelectOpen.value },
    { overlay: "quickSelect", key: "arrowDown", priority: priority("arrowDown", "quickSelect"), visible: quickSelectOpen.value },
    { overlay: "quickSelect", key: "enter", priority: priority("enter", "quickSelect"), visible: quickSelectOpen.value },
    { overlay: "quickSelect", key: "escape", priority: priority("escape", "quickSelect"), visible: quickSelectOpen.value },
    { overlay: "search", key: "escape", priority: priority("escape", "search"), visible: searchOpen.value },
  ]);
}

/** 面板 claims：开 = 导航/Enter/Tab/Esc 全占；关 = 仅裸 ↑ 的唤起门。
 *  唤起门三层叠加：issue #169 功能开关 + issue #108 反馈二的裸 ↑ 独立开关
 *  + Warp 式正向证据门（integratedPromptIdle——仅集成 shell 的空闲提示符
 *  可接管；热键入口 command-history 不受证据门约束）。 */
function panelClaims(panelOpen: boolean): ArbiterClaim[] {
  const gate = priority("arrowUp", "historyPanel");
  const arrowUpGate =
    panelOpen ||
    bareArrowUpInvokesHistoryPanel({
      masterEnabled: historyPanelEnabled.value,
      arrowUpInvokeEnabled: historyPanelArrowUpInvoke.value,
      gateOpen: historyPanelGateOpen() && integratedPromptIdle.value,
    });
  return [
    { overlay: "historyPanel", key: "arrowUp", priority: gate, visible: arrowUpGate },
    { overlay: "historyPanel", key: "arrowDown", priority: gate, visible: panelOpen },
    { overlay: "historyPanel", key: "enter", priority: priority("enter", "historyPanel"), visible: panelOpen },
    { overlay: "historyPanel", key: "tab", priority: priority("tab", "historyPanel"), visible: panelOpen },
    { overlay: "historyPanel", key: "escape", priority: priority("escape", "historyPanel"), visible: panelOpen },
  ];
}

/** 导航类浮层（补全/建议）的标准四键 claims：↑↓/Enter/Tab/Esc。 */
function fourKeyClaims(overlay: OverlayId, visible: boolean): ArbiterClaim[] {
  return (["arrowUp", "arrowDown", "enter", "tab", "escape"] as const).map((key) => ({
    overlay,
    key,
    priority: priority(key, overlay),
    visible,
  }));
}

/** 事件 → 键维度；不映射的按键（字母/修饰系）不参与浮层仲裁。 */
function keyEventClaimKey(event: KeyboardEvent): ClaimKey | null {
  if (event.key === "ArrowUp") return "arrowUp";
  if (event.key === "ArrowDown") return "arrowDown";
  if (event.key === "Enter") return "enter";
  if (event.key === "Tab") return "tab";
  if (event.key === "ArrowRight") return "accept";
  if (event.key === "Escape") return "escape";
  return null;
}

function overlayOwnsKey(owners: KeyOwners, event: KeyboardEvent, overlay: OverlayId): boolean {
  const dimension = keyEventClaimKey(event);
  return dimension !== null && owners[dimension] === overlay;
}

/** focusSearch（批 3d）：热键唤起（⌘⇧H / Ctrl+R / Ctrl+Shift+H）传 true——
 *  打开即聚焦面板搜索框（Warp Ctrl+R 心智，打字即模糊过滤）；裸 ↑ 唤起不
 *  传，焦点留在命令行（shell ↑ 心智）。两个入口两种心智，互不打断。 */
function openHistoryPanel(focusSearch = false) {
  if (!terminal) return;
  // 用过即散：面板是引导条教的键位之一，真用过就不再教（持久化旗标）。
  dismissPromptHints();
  terminalMenuOpen.value = false;
  historyPanelFocusSearch.value = focusSearch;
  // 打开前的输入行快照要做屏幕对账（issue #169）：模型行失真（Tab 补全后停
  // 在前缀）时直接存模型行，Esc 取消导航会把 `cd blen` 写回屏幕上本已是
  // `cd blender/` 的行，补全结果被吞。以回显提取的真实行为快照；屏幕不可
  // 测时回落模型行。
  historyPanelOriginalEcho = readEchoTextBeforeCursor();
  historyPanelOriginalLine = extractEchoedCommand(historyPanelOriginalEcho, pendingTerminalInput) ?? pendingTerminalInput;
  // 前缀过滤种子（Warp「↑ performs a prefix search based on input」）：取行
  // 模型而非屏幕对账行——对账提取以模型行在屏幕文本上的首次出现为锚，历史
  // 命令留在屏上时会撞锚取出多行垃圾串。过滤是无破坏行为（不改行、搜索框
  // 可见可清），模型轻微陈旧（Tab 补全等）代价可接受。非热键入口且行非空
  // 才进前缀模式。
  const seededPrefix = !focusSearch && pendingTerminalInput.trim().length > 0;
  historyPanelPrefixMode.value = seededPrefix;
  historyPanelQuery.value = seededPrefix ? pendingTerminalInput.trim() : "";
  // 远端历史导入尚未成功时(首次拉取赶上会话未就绪/超时),打开面板顺带重试
  // 一次;loadRemoteShellHistory 按会话去重,成功过即跳过。
  const panelSessionId = session.value?.sessionId;
  if (panelSessionId && !isLocalMode.value) void loadRemoteShellHistory(panelSessionId);
  // 前缀种子零命中时回落全量视图（面板开了却空屏比全量更费解）；其余照种子。
  let next = decorateHistoryEntries(
    historyPanelPrefixMode.value ? filterHistoryEntriesByPrefix(commandHistory.value, historyPanelQuery.value) : filterHistoryEntries(commandHistory.value, "", undefined, commandHistoryCounts.value),
    commandHistoryTimes.value,
    commandHistoryMeta.value,
    commandHistoryCounts.value,
  );
  if (historyPanelPrefixMode.value && next.length === 0 && commandHistory.value.length > 0) {
    historyPanelPrefixMode.value = false;
    historyPanelQuery.value = "";
    next = decorateHistoryEntries(filterHistoryEntries(commandHistory.value, "", undefined, commandHistoryCounts.value), commandHistoryTimes.value, commandHistoryMeta.value, commandHistoryCounts.value);
  }
  historyPanelEntries.value = next;
  // shell ↑ 语义:初始高亮最底部(最新执行的命令/最新命中),↑ 一直往上翻更旧
  // 的;打开即回填——按下 ↑ 的瞬间输入行就出现最新一条(前缀模式即最新命中),
  // 与 shell 完全一致。
  historyPanelActiveIndex.value = clampHistoryPanelIndex(next.length - 1, next.length);
  syncHistoryPanelLine();
  historyPanelAnchor.value = readTerminalSuggestionAnchor();
  hideGhostSuggestion();
  // 与建议/补全浮层互斥：打开时连带关闭结构化补全（含在途结果）并落输入门，
  // 后续选中回填触发的 lineChanged 重调度不再把补全菜单滑到面板之下；开启
  // 期间 onData 键入分流本就不开浮层，两侧单向互斥闭环。
  closeSuggestions();
  historyPanelOpen.value = true;
}

function closeHistoryPanel() {
  if (!historyPanelOpen.value) return;
  historyPanelOpen.value = false;
  historyPanelQuery.value = "";
  historyPanelPrefixMode.value = false;
  historyPanelEntries.value = [];
  historyPanelActiveIndex.value = 0;
  historyPanelAnchor.value = null;
  terminal?.focus();
}

/** 高亮项实时回填输入行（shell ↑ 语义）：光标处内容与面板高亮一致；行内容
 *  已相同时跳过（重复激活/重过滤不产生无谓的擦除重打字节）。悬停不改行——
 *  面板条目不派发悬停激活，选中只认键盘 ↑↓ 与点击。 */
function syncHistoryPanelLine() {
  const entry = historyPanelEntries.value[historyPanelActiveIndex.value];
  if (!entry || pendingTerminalInput === entry.command) return;
  replaceTerminalLineWith(entry.command, false);
}

/** 取消导航：恢复打开前的原输入行并收起面板。行未被改写过（无候选/未同步/
 *  用户此后自己在终端打字）时为零字节操作。 */
function cancelHistoryPanelSelection() {
  if (pendingTerminalInput !== historyPanelOriginalLine) replaceTerminalLineWith(historyPanelOriginalLine, false);
  closeHistoryPanel();
}

function moveHistoryPanelActive(delta: number) {
  historyPanelActiveIndex.value = moveHistoryPanelIndex(historyPanelActiveIndex.value, delta, historyPanelEntries.value.length);
  syncHistoryPanelLine();
}

/** 开启期间的过滤联动:前缀模式按已输入行前缀精确收窄（filterHistory
 *  EntriesByPrefix），模糊模式走搜索框 query 的子序列检索（点击聚焦后,打字
 *  即过滤;终端焦点路径的打字进命令行,仅前缀模式下镜像收窄,见 refine）。重算
 *  条目后高亮置底(最新/最相关匹配,shell ↑ 语义),锚点跟随光标。syncLine 仅
 *  搜索框驱动的重过滤置真——高亮变化同步进输入行;终端 onData 的无参重算路
 *  径不改行(用户正在终端打字,行内容不归面板管)。 */
function updateHistoryPanelFilter(syncLine = false) {
  if (!historyPanelOpen.value) return;
  const filtered = historyPanelPrefixMode.value
    ? filterHistoryEntriesByPrefix(commandHistory.value, historyPanelQuery.value)
    : filterHistoryEntries(commandHistory.value, historyPanelQuery.value, undefined, commandHistoryCounts.value);
  const next = decorateHistoryEntries(filtered, commandHistoryTimes.value, commandHistoryMeta.value, commandHistoryCounts.value);
  historyPanelEntries.value = next;
  historyPanelActiveIndex.value = clampHistoryPanelIndex(next.length - 1, next.length);
  historyPanelAnchor.value = readTerminalSuggestionAnchor();
  if (syncLine) syncHistoryPanelLine();
}

/** 面板开启期间数据面异步变化（远端 shell 历史导入到达）的就地刷新：重算
 *  条目但保持当前高亮项（按命令文本重定位）与输入行不动；打开时历史为空且
 *  用户未动过输入行时，补一次与「带历史打开」一致的初始回填。 */
function refreshHistoryPanelInPlace() {
  if (!historyPanelOpen.value) return;
  const screen = readEchoTextBeforeCursor();
  const lineUntouched = historyInputLineUntouched(pendingTerminalInput, historyPanelOriginalLine, screen, historyPanelOriginalEcho);
  const refreshed = refreshHistoryPanelState({
    open: true,
    previousEntries: historyPanelEntries.value,
    activeIndex: historyPanelActiveIndex.value,
    prefixMode: historyPanelPrefixMode.value,
    query: historyPanelQuery.value,
    history: commandHistory.value,
    times: commandHistoryTimes.value,
    meta: commandHistoryMeta.value,
    counts: commandHistoryCounts.value,
    inputLineUntouched: lineUntouched,
    originalLineEmpty: historyPanelOriginalLine.length === 0,
  });
  if (!refreshed) return;
  historyPanelEntries.value = refreshed.entries;
  historyPanelActiveIndex.value = refreshed.activeIndex;
  historyPanelAnchor.value = readTerminalSuggestionAnchor();
  if (refreshed.shouldSyncLine) syncHistoryPanelLine();
}

/** Warp「Keep typing to filter」：前缀模式下终端打字实时推进过滤词。过滤词
 *  镜像行模型（trackPendingInput 已同步退格/Ctrl+U/W 等行编辑），打字只重算
 *  不改行（高亮 ≠ 行内容，↑ 才回填——Warp 同语义）；回车/Ctrl+C 即执行/放弃，
 *  面板收场。仅挂终端键入路由（routeTerminalData），粘贴/批量发送等旁路不
 *  推进面板。 */
function refineHistoryPanelFromInput(data: string) {
  if (!historyPanelOpen.value || !historyPanelPrefixMode.value) return;
  if (data.includes("\r") || data.includes("\n") || data.includes("\u0003")) {
    closeHistoryPanel();
    return;
  }
  historyPanelQuery.value = pendingTerminalInput;
  updateHistoryPanelFilter(false);
}

/** 选中回填：抹掉当前行缓冲后写入命令文本，不回车（用户可再编辑/自行执行）。
 *  键盘导航路径行内容已同步，这里只做收起；点击路径兜底整行替换。 */
/** 点击路径的选中回填：抹掉当前行缓冲后写入命令文本，不回车（用户可再
 *  编辑/自行执行）。键盘导航路径不再经此——行内容已实时同步，Enter/Tab 在
 *  handleHistoryPanelKey 按焦点来源分流，整行替换会覆盖用户对行的编辑。 */
function selectHistoryEntry(command: string) {
  closeHistoryPanel();
  replaceTerminalLineWith(command, false);
}

/** 面板开启时的按键消费（键位→动作映射在 lib/historyPanel.resolveHistory
 *  PanelKey）：↑↓ 移动并实时同步行、Esc/底部再 ↓ 取消恢复原行，其余按键
 *  放行。Enter/Tab 确认收起按焦点来源分流（#138 交互跟进）：命令行路径
 *  return false 放行——行内容已与高亮实时同步，回车执行当前行（shell ↑
 *  语义）、Tab 交远端补全；搜索框路径消费按键并归还终端焦点，不代执行。
 *  两侧都不做整行替换——那会覆盖用户对行的编辑。 */
function handleHistoryPanelKey(event: KeyboardEvent, fromSearchBox = false): boolean {
  if (event.type !== "keydown" || event.isComposing || event.keyCode === 229) return false;
  const action = resolveHistoryPanelKey(event.key, historyPanelActiveIndex.value, historyPanelEntries.value.length);
  if (!action) return false;
  if (action.kind === "move") moveHistoryPanelActive(action.delta);
  else if (action.kind === "stay") {
    // 顶部最旧一条再 ↑：消费按键、停住不回绕也不关面板（readline 到最旧即止；
    // #138 丝滑度 review P0-D——原先落进兜底 else 被当成 close，翻到顶面板
    // 直接消失）。
  }
  else if (action.kind === "fill" || action.kind === "close") {
    closeHistoryPanel();
    return fromSearchBox ? true : false;
  } else if (action.kind === "cancel") cancelHistoryPanelSelection();
  else closeHistoryPanel();
  return true;
}

/** 面板搜索框的键盘转发：焦点在输入框时导航/确认/关闭键由 App 的同一
 *  handleHistoryPanelKey 以搜索框路径消费（preventDefault 挡住输入框的
 *  光标移动/焦点转移/表单提交），其余字符键放行进 query。 */
function handleHistoryPanelPanelKey(event: KeyboardEvent) {
  if (handleHistoryPanelKey(event, true)) {
    event.preventDefault();
    event.stopPropagation();
  }
}

// ---------------------------------------------------------------------------
// AI 助手（Warp AI 对齐批，IMPL_PLAN_WARP_AI_TERMINAL）：# 命令搜索 / 失败
// 修复 / 唤起助手。三条体验都只「发送快照到宿主 AI 面板」——AI 生成内容一律
// 不回写 PTY、不代执行（执行权在人，红线见方案 §0）；插件零密钥，能力缺失
// 全链路可见降级（aiBridgeOk 各调用点新鲜探测）。
// ---------------------------------------------------------------------------

function syncAiSearchAnchor() {
  aiSearchAnchor.value = readTerminalSuggestionAnchor();
}

// AI 搜索条定位：底边贴光标行顶并留 gap——浮在光标行上方，不遮输入行
// （与 TerminalPromptHints 同一语义；此前 top 贴光标行顶，与光标同行）。
// 包含块高度优先实测 terminal-pane（batch/标记条让位时 host 比 pane 矮，
// 与 history 面板同一坐标系），退化用 suggestionViewport；皆不可测时不给
// 内联样式，走 CSS 兜底位（贴终端底部左缘）。
const aiSearchBarEl = ref<HTMLElement | null>(null);
const aiSearchBarStyle = computed(() => {
  const anchor = aiSearchAnchor.value;
  if (!anchor) return undefined;
  const containerHeight = aiSearchBarEl.value?.parentElement?.clientHeight || suggestionViewport.value.height || 0;
  if (!(containerHeight > 0)) return undefined;
  // 光标在第一行/近顶时上方放不下提示条，翻到光标行下方（与
  // TerminalPromptHints 同一放置语义，choosePromptHintsPlacement 共用）。
  const barHeight = aiSearchBarEl.value?.offsetHeight || PROMPT_HINTS_FALLBACK_BAR_HEIGHT;
  if (choosePromptHintsPlacement(anchor.y, containerHeight, barHeight) === "below") {
    // bottom 显式置 auto：CSS 兜底位有 bottom:12px，内联只给 top 时两者同时
    // 生效会把绝对定位元素拉伸成「通天框」（真机截图回归）。
    return { left: `${anchor.x}px`, top: `${overlayBelowTop(anchor.y, anchor.cellHeight ?? 0)}px`, bottom: "auto" };
  }
  return { left: `${anchor.x}px`, bottom: `${flippedOverlayBottom(anchor.y, containerHeight)}px` };
});

function closeAiSearch() {
  aiSearchState.value = createAiSearchState();
  aiSearchAnchor.value = null;
}

/** `#` 发起：优先直连生成（aiCompletion 能力位，桌面运行时）——列模型 →
 *  挑默认 → generateText（prompt 与面板会话共用 buildAiSearchPrompt）→
 *  **生成即回填光标处（Warp 同款默认插入，2026-10-02 体验反馈：回填确认层
 *  拆除）**——回填不等于执行，回车权仍在用户（红线不变）；Why 行走通知提示。
 *  首行为空/异常/直连能力缺失回退既有面板会话路径。 */
async function submitAiSearch(query: string) {
  const trimmed = query.trim();
  closeAiSearch();
  if (!trimmed) return;
  const api = window.dbxPlugin;
  if (aiCompletionAvailable(api)) {
    // 等待态：提示条切 loading（query 冻结显示），Esc 可放弃；令牌防迟到
    // 结果回填。listAiModels/generateText 两段 await 全程在 pending 内。
    const token = ++aiSearchToken;
    aiSearchPendingQuery.value = trimmed;
    aiSearchPending.value = true;
    // closeAiSearch 会清锚点，等待条渲染依赖它——重读一次（同一 tick，光标
    // 未动，坐标不变）。
    aiSearchAnchor.value = readTerminalSuggestionAnchor();
    try {
      const model = pickDefaultAiModel(await listAiModels(api));
      if (!model) throw new Error("no configured ai model");
      const result = (await generateAiText(api, { configId: model.configId, model: model.model, prompt: buildAiSearchPrompt({ query: trimmed }) })).trim();
      if (token !== aiSearchToken) return; // 用户已放弃：结果丢弃不回填
      const parsed = parseAiResultText(result);
      if (!parsed) throw new Error("empty ai response");
      replaceTerminalLineWith(parsed.command, false);
      terminal?.focus();
      showNotice(parsed.why || t("aiSearch.filledNotice"));
      return;
    } catch {
      if (token !== aiSearchToken) return; // 放弃后失败同样静默（不打扰）
      // 直连失败（无模型/宿主确认取消/供应商错误已泛化）→ 回退面板会话。
    } finally {
      if (token === aiSearchToken) {
        aiSearchPending.value = false;
        aiSearchPendingQuery.value = "";
        aiSearchAnchor.value = null;
      }
    }
  }
  const sent = await openAiConversation(api, buildAiSearchRequest({ query: trimmed, context: aiContextExtras() })).catch(() => false);
  showNotice(t(sent ? "aiSearch.sentNotice" : "aiSearch.unavailable"));
}

// —— 推荐位（P2，host.ai.setRecommendations）：修复条在场时向宿主 AI 面板
// 推一张「修复上次失败命令」卡（≤5 张、随工作台存续）；清空点与新命令开始/
// 条消失/会话复位对齐，best-effort 不阻塞主链路。
let fixRecommendationPushed = false;
function pushFixRecommendation() {
  const bar = aiFixBar.value;
  const api = window.dbxPlugin;
  if (!bar || fixRecommendationPushed || !aiRecommendationsAvailable(api)) return;
  fixRecommendationPushed = true;
  void setAiRecommendations(api, {
    context: { ...aiContextExtras(), command: bar.command, exitCode: bar.exitCode, kind: "ai-fix" },
    items: [{ id: "ssh-ai-fix", label: t("aiFix.recommendation"), prompt: `Fix this failed command: ${bar.command} (exit code ${bar.exitCode})`, order: 0 }],
  }).catch(() => undefined);
}
function clearFixRecommendation() {
  if (!fixRecommendationPushed) return;
  fixRecommendationPushed = false;
  void clearAiRecommendations(window.dbxPlugin).catch(() => undefined);
}

/** 本地白名单分诊（ssh/alert/triage 既有 RPC，best-effort）：category +
 *  白名单建议命令作 prompt 提示位，帮 LLM 收窄误诊面；失败静默跳过。 */
async function aiFixTriageHint(output: string): Promise<string | undefined> {
  if (!output.trim()) return undefined;
  try {
    const view = await window.dbxPlugin.invoke<{ category?: string; suggestions?: Array<{ command?: string }> }>("ssh/alert/triage", { payload: output });
    const commands = (view?.suggestions ?? []).map((item) => item?.command).filter((c): c is string => typeof c === "string" && c.length > 0).slice(0, 3);
    if (!view?.category && !commands.length) return undefined;
    return [`category=${view?.category ?? "unknown"}`, ...(commands.length ? [`whitelisted suggestions: ${commands.join("; ")}`] : [])].join(", ");
  } catch {
    return undefined;
  }
}

/** 修复条发起：优先直连生成（aiCompletion 能力位，桌面运行时）——列模型 →
 *  挑默认 → generateText → 弹生成结果确认 → **用户显式确认后回填输入行**
 *  （不回车不执行，红线不变）；直连不可用/失败/取消回退面板会话（ask/agent
 *  由设置 opt-in）。首次发送过快照预览确认（记「不再询问」）。 */
async function aiFixFromBar() {
  const bar = aiFixBar.value;
  if (!bar) return;
  const api = window.dbxPlugin;
  if (!aiBridgeOk()) {
    showNotice(t("aiFix.unavailable"));
    return;
  }
  if (!aiSettingsState.value.fixConsent) {
    const message = `${t("aiFix.confirmBody", { command: bar.command, code: String(bar.exitCode) })}\n\n${bar.output}`;
    const accepted = await confirmDialog(message);
    if (!accepted) return;
    updateAiSettings({ fixConsent: true });
  }
  if (aiCompletionAvailable(api)) {
    try {
      const model = pickDefaultAiModel(await listAiModels(api));
      if (!model) throw new Error("no configured ai model");
      const triageHint = await aiFixTriageHint(bar.output);
      const prompt = buildAiFixPrompt({ command: bar.command, exitCode: bar.exitCode, output: bar.output, triageHint });
      const result = (await generateAiText(api, { configId: model.configId, model: model.model, prompt })).trim();
      // Warp 同款默认插入（2026-10-02 体验反馈，与 `#` 路径一致）：生成即回填
      // 光标处，不弹回填确认——回填不等于执行，回车权仍在用户；Why 行走通知。
      const parsed = parseAiResultText(result);
      if (!parsed) throw new Error("empty ai response");
      aiFixBar.value = null;
      clearFixRecommendation();
      replaceTerminalLineWith(parsed.command, false);
      terminal?.focus();
      showNotice(parsed.why || t("aiFix.filledNotice"));
      return;
    } catch {
      // 直连失败（无模型/宿主确认取消/供应商错误已泛化）→ 回退面板会话。
    }
  }
  const sent = await openAiConversation(api, buildAiFixRequest({ command: bar.command, exitCode: bar.exitCode, output: bar.output, context: aiContextExtras(), agentMode: aiSettingsState.value.agentMode })).catch(() => false);
  if (sent) {
    aiFixBar.value = null;
    clearFixRecommendation();
  }
  showNotice(t(sent ? "aiFix.sentNotice" : "aiFix.unavailable"));
}

/** 无选区时取 buffer 尾部 n 行（可读文本；发送前统一过脱敏管线）。 */
function readTerminalTailLines(lines: number): string {
  const term = terminal;
  if (!term) return "";
  try {
    const buffer = term.buffer.active;
    const start = Math.max(0, buffer.length - lines);
    const rows: string[] = [];
    for (let y = start; y < buffer.length; y += 1) rows.push(buffer.getLine(y)?.translateToString(true) ?? "");
    return rows.join("\n").replace(/\s+$/, "");
  } catch {
    return "";
  }
}

/** ai-assist 热键：选中文本优先，无选区取屏幕尾部 40 行；快照过脱敏管线后
 *  发起 ask 会话。空上下文也可发（通用协助）。 */
async function aiAssistFromTerminal() {
  if (!aiBridgeOk()) {
    showNotice(t("aiAssist.unavailable"));
    return;
  }
  const selection = terminal?.hasSelection() ? (terminal.getSelection() ?? "") : "";
  const raw = selection || readTerminalTailLines(40);
  const sent = await openAiConversation(window.dbxPlugin, buildAiAssistRequest({ query: "", selection: prepareAiOutputSnapshot(raw), context: aiContextExtras(), agentMode: aiSettingsState.value.agentMode })).catch(() => false);
  showNotice(t(sent ? "aiAssist.sentNotice" : "aiAssist.unavailable"));
}

/** 修复条样式：底边贴触发光标行顶（宿主净高/锚点不可测时回退 40px，clamp ≥2px）。 */
const aiFixBarStyle = computed(() => {
  const bar = aiFixBar.value;
  if (!bar) return undefined;
  const hostHeight = suggestionViewport.value.height || 0;
  const bottom = hostHeight > 0 && bar.anchorY >= 0 ? Math.max(2, hostHeight - bar.anchorY + 2) : 40;
  return { bottom: `${bottom}px` };
});

function runTerminalSearch(query: string, options: { caseSensitive: boolean; regex: boolean; wholeWord: boolean }, direction: "next" | "prev") {
  if (!searchAddon || !query) return;
  const searchOptions: ISearchOptions = {
    caseSensitive: options.caseSensitive,
    regex: options.regex,
    wholeWord: options.wholeWord,
    decorations: {
      matchBackground: "#64748b55",
      matchOverviewRuler: "#64748b",
      activeMatchBackground: "#3b82f655",
      activeMatchColorOverviewRuler: "#3b82f6",
    },
  };
  if (direction === "prev") searchAddon.findPrevious(query, searchOptions);
  else searchAddon.findNext(query, searchOptions);
}

// —— 行改写追踪（issue #192 失真回退采集）：键入模型在 Tab 补全 / ↑ 召回 /
// 光标移动等 shell 改写行的事件后与真实行失真（事件本身不进模型），主路径
// 的「模型行 ⊂ 屏幕行」对照从此永远失配 → 漏采。状态机在 EnterLineTracker
// （lib/terminalEnterCapture.ts）：改写前缀 = 首个改写事件时的模型行（提取
// 锚），改写后键入 = 回显活性证据（关回显的凭据输入永不上屏 → 拒采）。
const enterLineTracker = new EnterLineTracker();
// 反斜杠续行草稿（多行命令）：暂存去续行反斜杠的前段，下一行回车拼接。
let pendingContinuation = "";

function trackPendingInput(data: string) {
  lineTrustTracker.onInput(data, pendingTerminalInput, readTerminalPromptSlice(terminal));
  if (data.includes("\u001b")) {
    // ESC 序列块（↑ 召回 / Home / End / 方向键）：readline 会改写整行，键入
    // 模型自此失真——整块跳过模型记账（原行为不变），但改写事件必须记账，
    // 否则回退采集失去全部证据（issue #192：↑ 召回改参后回车不入史）。
    // ↑/↓（含 Ctrl+P/N 的 ESC 形式）与 Alt+./Alt+R 整体替换行内容；光标移动/
    // Home/End 只挪光标，行内容不变，仍保留模型锚点可信。
    enterLineTracker.noteRewrite(pendingTerminalInput, { lineReplaced: isLineReplacingEscape(data) });
    return;
  }
  for (const character of data) {
    if (character === "\r" || character === "\n" || character === "\u0003") {
      // 回车执行点（Ctrl+C 是清行不是执行）：远端未装 shell integration 的
      // SSH 会话没有 OSC 633 E 帧，手动键入的命令只有这里能入 commandHistory
      // （↑ history 面板的数据源）。门过滤 + 回显对照见 lib/terminalEnterCapture.ts。
      if (character !== "\u0003") captureEnterLine(pendingTerminalInput);
      pendingTerminalInput = "";
      enterLineTracker.reset();
      // Ctrl+C 放弃当前（可能未完成的续行）命令：续行草稿一并作废。
      if (character === "\u0003") pendingContinuation = "";
    }
    else if (character === "\u007f") {
      pendingTerminalInput = pendingTerminalInput.slice(0, -1);
      // 退格与远端行编辑同步（该字符模型与屏幕都不再有），证据尾巴同步削。
      enterLineTracker.noteBackspace();
    }
    else if (character === "\t") {
      // Tab 补全：shell 改写行且补全插入段不进模型（#169 只覆盖「补全后立
      // 即回车」——前缀仍是子串；继续键入即失真）。记改写事件走回退采集。
      enterLineTracker.noteRewrite(pendingTerminalInput);
    }
    else {
      // readline 行编辑控制字节（Ctrl+U 清行 / Ctrl+W 删词）：回显不可见但
      // 真实行已变，模型必须跟上，否则建议/补全对着死字符检索（#138 review
      // P0-B）。未认领的字节按原逻辑放行（可打印追加，其余忽略）——忽略的
      // 控制字节（Ctrl+A/E/L/R 等）同样是 shell 行改写，记改写事件。
      const edited = applyLineEditControlChar(pendingTerminalInput, character);
      if (edited !== null) pendingTerminalInput = edited;
      else if (character >= " ") {
        pendingTerminalInput += character;
        enterLineTracker.notePrintable(character);
      }
      else enterLineTracker.noteRewrite(pendingTerminalInput, { lineReplaced: isLineReplacingControlChar(character) });
    }
  }
  // 行缓冲变更点（FIG wave-1 锚点）：revision 前进作废在途结果 + 防抖调度
  // （输入门未放行时只作废不调度；常规键入路径随后由
  // refreshSuggestionsAfterInput 的 request("typing") 即时冲掉防抖）。
  completionController.lineChanged();
  // 引导条的行空判定与行缓冲同步推进（pendingTerminalInput 是普通变量，
  // 引导条显隐要响应式，就在这个唯一汇点镜像一份）。
  promptHintsLineEmpty.value = pendingTerminalInput === "";
  // flag hint 行镜像（issue #224 第 1 条）：pendingTerminalInput 是普通
  // let，computed 读不到变化——flagHintLine 在两个写汇点镜像（同
  // promptHintsLineEmpty 的先例），flagHint computed 只读镜像。
  flagHintLine.value = pendingTerminalInput;
}

/** 回车行兜底采集：门过滤 + 回显对照后写入 commandHistory；与 E 帧/命令
 *  弹窗采集共用 pushTerminalCommandHistory，重复命令由环去重置顶，时间戳
 *  覆盖更新（回车先采、E 帧后到，最终值一致）。
 *  issue #192 两段增强：① 模型失真回退——Tab 补全后继续键入 / ↑ 召回后编
 *  辑的行，模型与屏幕对照必然失配，改以行改写状态（改写前缀锚 + 键入尾巴
 *  回显证据）从屏幕直接提取（extractDesyncedCommand），凭据/选择提示形态
 *  命中即拒；② 反斜杠续行合并——尾奇数反斜杠的行暂存，与下一行拼接成一条
 *  入史（与远端历史文件导入 parseShellHistoryText 同语义），Ctrl+C 作废草稿。 */
function captureEnterLine(line: string) {
  if (
    !canCaptureEnterLine(line, {
      alternateActive: terminal?.buffer.active.type === "alternate",
      transferBusy: terminalTransferBusy.value || serialUploadBusy.value,
      shellCommandActive: commandMarker.active,
    })
  ) {
    return;
  }
  const echo = readEchoTextBeforeCursor();
  // 以屏幕回显提取的命令入史（issue #169）：模型行只含键入前缀，Tab 补全/
  // 历史展开后的真实命令（`cd blen` → `cd blender/`）只在回显里；本行发生
  // 过行改写时模型已知失真，优先走失真回退提取（resolveEnterCommand 统一
  // 裁决主路径/回退/提示行应答拒采），两级都拒采则放弃（宁可漏采，不错采）。
  const extracted = resolveEnterCommand(echo, line, enterLineTracker.snapshot(), enterLineTracker.hasRewrite(), enterLineTracker.hasLineReplaced());
  if (!extracted) return;
  const { entry, pending } = acceptCommandWithContinuation(pendingContinuation, extracted);
  pendingContinuation = pending;
  if (entry) pushTerminalCommandHistory(entry);
}

/**
 * 读光标前（含向上折行链）的屏幕文本，作回显对照源。拼接含提示符前缀
 * （prompt 边界不可知），对照语义因此是「模型行是屏幕文本的子串」而非全等；
 * buffer 不可测（测试/渲染器未就绪）返回 null，由 echoConfirmsLine 放行。
 */
function readEchoTextBeforeCursor(): string | null {
  return readTerminalEchoBeforeCursor(terminal);
}

// ---------------------------------------------------------------------------
// 命令输入建议浮层（P1-1）：采集→抑制门→检索→定位→按键消费。
// 采集走三条真实来源：① 批量命令条执行（已入 commandHistory）；
// ② OSC 633 shell-integration E 帧（applyCommandMarker）；③ 回车行兜底
// 采集（trackPendingInput 的 \r 分支 → captureEnterLine，覆盖无 shell
// integration 的 SSH/本地会话——远端没装 integration 时 E 帧不存在，
// 手动键入的命令此前从不入史）。兜底路径的门过滤 + 回显对照（凭据类
// 关回显输入绝不入史）在 lib/terminalEnterCapture.ts。Expect/OTP 自动
// 应答由 sidecar 直接注入 PTY，与 onData 用户输入不同源，永不入历史。
// ---------------------------------------------------------------------------

/** 仅收历史建议浮层（不 dismiss 补全调度）：历史建议无匹配的回落分支用。
 *  worker 模式下本次键入的补全响应还在途——dismiss 会把 revision 顶掉，
 *  响应到达时被三重 guard 丢弃，表现为"敲错→退格→再输入，补全不再弹出"
 *  （每个键入都重复 dismiss → 永久失效，直到命中历史建议才恢复）。 */

// ---------------------------------------------------------------------------
// 终端行内 ghost 自动建议（对标 Warp/fish autosuggest）：门状态机与前缀扩展
// 匹配在 lib/terminalGhostSuggest.ts，这里只做三件事——xterm buffer 行尾采样、
// overlay 锚点计算、接受时向 PTY 注入剩余字节（等价用户键入，无协议改动）。
// 渲染选 overlay DOM 而非 xterm decoration：ghost 逐键刷新，decoration 注册/
// 销毁生命周期重；overlay 与既有 action-link-hint 同机制，零 buffer 侵入，
// 不影响选区/搜索/屏幕阅读器。
// ---------------------------------------------------------------------------

/** 设置开关（SettingsDialog 自治持久化，经 update:ghost-suggest 即时上抛）。 */
// ghost 行内建议：状态机/门/接受语义收口在 composables/useGhostSuggest。
const {
  ghostEnabled,
  ghostMatch,
  ghostAnchor,
  setGhostEnabled,
  hideGhostSuggestion,
  resetGhostSuggestion,
  refreshGhostAfterInput,
  acceptGhostSuggestion,
  acceptGhostSuggestionWord,
  syncGhostAnchorOnSettle,
} = useGhostSuggest({
  terminal: () => terminal,
  sendTerminalBytes,
  getPendingTerminalInput: () => pendingTerminalInput,
  isInputLineTrusted: () => !lineTrustTracker.untrusted,
  appendToPendingTerminalInput: (data) => { pendingTerminalInput += data; },
  commandRunning, terminalTransferBusy, commandHistory, quickCommands,
  suggestionOpen, historyPanelOpen, completionController,
  suggestionMinCharsState, suggestionMaxCharsState,
  // 终端交互提示待答（issue #150 及其反馈扩展）：询问输入/选择处不出 ghost。
  isInteractivePromptPending: () => interactivePromptGatePending(),
  readTerminalCellFrame,
});
/** #374：终端输入文本路由。非 UTF-8 编码且含非 ASCII 的键入/粘贴（IME 上屏、
 * 中文粘贴）经 `ssh/terminal/encodeText` 编码后走既有有序队列；纯 ASCII 直走
 * 原快路径（GBK ASCII 兼容，键入延迟零变化）；utf-8 会话与本地终端完全走原
 * 路径。zmodem/trzsz 传输期间输入在 resolveTerminalInputRoute 已分流到传输
 * filter 原始路径，不经过本函数的编码分支。 */
function sendTerminalInputText(text: string) {
  if (terminalEncoding.value === "utf-8" || localSession.value || !/[^\x00-\x7f]/.test(text)) {
    const bytes = new TextEncoder().encode(text);
    sendTerminalBytes(bytes);
    splitPane.broadcastInputFromMain(bytes, undefined, text);
    return;
  }
  enqueueEncodedSshInput(text);
}
// encodeText 是异步 RPC：用 promise 链串行化，保证连续 IME 上屏/粘贴分块的
// 入队顺序与用户输入顺序一致（单飞失败不阻塞后续输入，只弹错误）。
let encodeInputChain: Promise<void> = Promise.resolve();
function enqueueEncodedSshInput(text: string) {
  encodeInputChain = encodeInputChain.then(async () => {
    try {
      const payload = await window.dbxPlugin.request<{ base64: string }>("ssh/terminal/encodeText", {
        encoding: terminalEncoding.value,
        text: text.replace(/\r\n|\r|\n/g, "\r"),
      });
      const bytes = window.dbxPlugin.decodeBase64(payload.base64);
      sendTerminalBytes(bytes);
      splitPane.broadcastInputFromMain(bytes, undefined, text);
    } catch (cause) {
      showError(cause, "terminal");
    }
  });
}

function sendTerminalBytes(data: Uint8Array) {
  // 串口会话优先：B1 主路径走 `serial/terminal/in/{id}` 二进制写通道（专用
  // 有序队列 + Stdin 流标签帧）；宿主报错（未知通道/旧 sidecar）一次性降级
  // serial/write JSON 兼容路径。
  if (serialSession.value) {
    // 上传进行中吞掉键入：X/Y/ZMODEM 的 ACK/NAK/CAN 控制字符窗口内，
    // 用户字节会污染协议流（进度状态在终端 overlay 上提示"传输中"）。
    // B1 互斥：二进制写帧与 JSON 键入共用这道前端闸门；sidecar 侧另有
    // 二进制帧拒收后盾。
    if (serialUploadBusy.value) return;
    if (serialBinaryInput.value) {
      serialInputQueue.enqueue(`serial:${serialSession.value.sessionId}`, normalizeTerminalInputBytes(data));
      return;
    }
    const dataBase64 = window.dbxPlugin.encodeBase64(normalizeTerminalInputBytes(data));
    void window.dbxPlugin.invoke("serial/write", { sessionId: serialSession.value.sessionId, dataBase64 }).catch((cause) => showError(cause, "terminal"));
    return;
  }
  // Telnet 会话优先：同一终端视图同一时刻只挂一个会话（SSH/本地/Telnet 互斥），
  // telnet: 前缀在队列 send 回调里拆成 telnet/terminal/in/{id} 通道。
  if (telnetSession.value) {
    terminalInputQueue.enqueue(`telnet:${telnetSession.value.sessionId}`, normalizeTerminalInputBytes(data));
    return;
  }
  // Ignore typing while an SSH session is reconnecting. Keeping bytes in a
  // stale session queue can replay partial commands after the browser returns.
  if (!localSession.value && terminalState.value !== "connected") return;
  const sessionId = localSession.value?.sessionId ?? session.value?.sessionId;
  if (!sessionId) return;
  terminalInputQueue.enqueue(sessionId, normalizeTerminalInputBytes(data));
}

/** 分屏窗格复制：写入插件副本并尝试系统剪贴板（与主终端同一条降级链）。 */
async function copySplitPaneSelection(paneTerminal: Terminal) {
  const text = paneTerminal.getSelection();
  if (!text) return;
  terminalCopyCache.set(text);
  try {
    await writeClipboardText(text, clipboardDeps());
    showNotice(t("terminalCopied"));
  } catch {
    showError(new Error(t("terminalCopyUnavailable")), "terminal");
  }
  paneTerminal.focus();
}

/** 分屏窗格右键粘贴：读系统剪贴板失败时回退插件副本/当前选区。 */
async function pasteSplitPaneFromClipboard(paneId: string, paneTerminal: Terminal) {
  let clipboardText: string | null = null;
  let blocked = false;
  try {
    clipboardText = await readClipboardText(clipboardDeps());
  } catch {
    blocked = true;
  }
  const text = blocked
    ? resolveTerminalPasteText({ cachedText: terminalCopyCache.get(), selectionText: paneTerminal.getSelection() || null })
    : clipboardText || null;
  if (!text) {
    showError(new Error(t("terminalPasteUseShortcut")), "terminal");
    paneTerminal.focus();
    return;
  }
  await splitPane.handlePanePaste(paneId, text);
}

function onSplitPaneHostContextMenu(paneId: string, event: MouseEvent) {
  const paneTerminal = splitPane.runtimeFor(paneId)?.terminal;
  if (!paneTerminal) return;
  const action = resolveRightClickBehavior(terminalBehavior.value, {
    hasSelection: paneTerminal.hasSelection(),
    shiftKey: event.shiftKey,
  });
  if (action === "copy" || (action === "menu" && paneTerminal.hasSelection())) {
    void copySplitPaneSelection(paneTerminal);
  } else if (action === "paste" || action === "menu") {
    void pasteSplitPaneFromClipboard(paneId, paneTerminal);
  }
}

/** 分屏副终端外观工厂：与主终端同一套字体/主题/行为项合成（createTerminal
 * 的精简版——副屏不挂搜索/建议/ZMODEM/OSC 扩展，保证行为面最小）。 */
function onSplitPaneHostMiddleClick(paneId: string, event: MouseEvent) {
  if (!terminalBehavior.value.pasteOnMiddleClick) return;
  event.preventDefault();
  const paneTerminal = splitPane.runtimeFor(paneId)?.terminal;
  if (paneTerminal) void pasteSplitPaneFromClipboard(paneId, paneTerminal);
}

function isSplitFileDrag(event: DragEvent): boolean {
  return Boolean(event.dataTransfer?.types.includes("Files"));
}
/** 分屏窗格内阻止文件拖放冒泡到主终端：上传落点/目标都是主连接，跨连接窗格拖入会传错主机与目录。 */
function onSplitColumnDragEnter(event: DragEvent): void {
  if (!isSplitFileDrag(event)) return;
  terminalDragActive.value = false;
  event.stopPropagation();
}
function onSplitColumnDragOver(event: DragEvent): void {
  if (!isSplitFileDrag(event)) return;
  terminalDragActive.value = false;
  event.preventDefault();
  event.stopPropagation();
}
function onSplitColumnDrop(event: DragEvent): void {
  if (!isSplitFileDrag(event)) return;
  terminalDragActive.value = false;
  event.preventDefault();
  event.stopPropagation();
  showNotice(t("splitPaneFileDropUnsupported"));
}

function createSplitPaneTerminal(paneId: string) {
  const font = resolveTerminalFont(terminalFontOverride.value, {
    fontFamily: hostTerminalFontFamily(appearance.value),
    fontSize: appearance.value.terminal.fontSize,
  });
  const optionPatch = terminalOptionPatch(terminalAppearance.value.settings);
  const behaviorPatch = terminalBehaviorOptionPatch(terminalBehavior.value);
  const paneTerminal = new Terminal({
    convertEol: false,
    cursorBlink: optionPatch.cursorBlink,
    cursorStyle: optionPatch.cursorStyle,
    cursorInactiveStyle: optionPatch.cursorInactiveStyle,
    fontFamily: font.fontFamily,
    fontSize: font.fontSize,
    fontWeight: optionPatch.fontWeight,
    fontWeightBold: optionPatch.fontWeightBold,
    lineHeight: optionPatch.lineHeight,
    letterSpacing: optionPatch.letterSpacing,
    drawBoldTextInBrightColors: optionPatch.drawBoldTextInBrightColors,
    minimumContrastRatio: optionPatch.minimumContrastRatio,
    scrollback: behaviorPatch.scrollback,
    scrollOnUserInput: behaviorPatch.scrollOnUserInput,
    wordSeparator: behaviorPatch.wordSeparator,
    ignoreBracketedPasteMode: behaviorPatch.ignoreBracketedPasteMode,
    macOptionIsMeta: behaviorPatch.macOptionIsMeta,
    allowProposedApi: true,
    theme: terminalTheme(),
  });
  const paneFit = new FitAddon();
  paneTerminal.loadAddon(paneFit);
  paneTerminal.loadAddon(new Unicode11Addon());
  paneTerminal.unicode.activeVersion = "11";
  const originalWrite = paneTerminal.write.bind(paneTerminal);
  paneTerminal.write = ((data: string | Uint8Array, callback?: () => void) => {
    const state = splitSuggestionLines.get(paneId);
    const settledEpoch = state?.tracker.inputEpoch ?? 0;
    originalWrite(data, () => {
      callback?.();
      const current = splitSuggestionLines.get(paneId);
      const pane = splitPaneRecords.value.find((entry) => entry.id === paneId);
      if (current && pane?.sessionId === current.sessionId) {
        const recovered = current.tracker.tryRecoverOnSettle(settledEpoch, readTerminalPromptSlice(paneTerminal));
        if (recovered !== null) {
          current.line = recovered;
          if (recovered && splitPaneActivePaneId.value === paneId) {
            refreshSuggestionsAfterInput(recovered.slice(-1), recovered.slice(0, -1));
          }
        }
      }
      if (splitPaneActivePaneId.value === paneId) syncSuggestionAnchorsOnSettle();
    });
  }) as typeof paneTerminal.write;
  paneTerminal.onData((data) => {
    if (data) handleSplitTerminalInputData(paneId, data);
  });
  // 分屏与主终端一致的选中复制 / 键盘复制粘贴（Ctrl+V 放行原生 paste 事件）。
  paneTerminal.onSelectionChange(() => {
    if (!terminalBehavior.value.copyOnSelect || !paneTerminal.hasSelection()) return;
    const selection = paneTerminal.getSelection();
    if (!selection) return;
    terminalCopyCache.set(selection);
    void writeClipboardText(selection, clipboardDeps()).catch(() => undefined);
  });
  paneTerminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    // 锁定键不产生终端字节，不进 xterm（组合中途按下会同步 finalize 预输入，
    // 同主终端 handleTerminalKey；fork 0.1.9 修复 1）。不 preventDefault。
    if (isLockKeyEvent(event)) return false;
    if (splitPaneActivePaneId.value !== paneId) splitPane.setActivePane(paneId);
    if (splitPaneActivePaneId.value === paneId) {
      const consume = () => {
        event.preventDefault();
        event.stopPropagation();
        return false;
      };
      if (completionOpen.value && handleCompletionKey(event)) return consume();
      if (suggestionOpen.value && handleSuggestionKey(event)) return consume();
      const combo = keyComboFromEvent(event);
      const hotkey = combo ? matchTerminalHotkey(terminalHotkeys.value, combo) : null;
      if (hotkey === "completions") {
        if (!(historyPanelOpen.value || searchOpen.value) && paneTerminal.buffer.active.type !== "alternate") {
          dismissPromptHints();
          openCompletionsManually();
        }
        return consume();
      }
    }
    const action = resolveTerminalKeyAction({
      mod: applePlatform ? event.metaKey : event.ctrlKey,
      shiftKey: event.shiftKey,
      key: event.key,
      hasSelection: paneTerminal.hasSelection(),
    });
    if (action === "paste") {
      // 不取消默认动作：让原生 paste 事件触发 SplitTerminalPane 的捕获处理。
      event.stopPropagation();
      return false;
    }
    if (action === "copy") {
      event.preventDefault();
      event.stopPropagation();
      void copySplitPaneSelection(paneTerminal);
      return false;
    }
    return true;
  });
  return { terminal: paneTerminal, fit: paneFit };
}

/** 主终端改字体/缩放/主题/行为设置时，已打开的分屏 xterm 同步同一套选项并重算 PTY 尺寸。 */
function syncSplitTerminalOptions() {
  const font = resolveTerminalFont(terminalFontOverride.value, {
    fontFamily: hostTerminalFontFamily(appearance.value),
    fontSize: appearance.value.terminal.fontSize,
  });
  const optionPatch = terminalOptionPatch(terminalAppearance.value.settings);
  const behaviorPatch = terminalBehaviorOptionPatch(terminalBehavior.value);
  const theme = terminalTheme();
  const scrollback = splitPaneScrollback(behaviorPatch.scrollback, splitPane.panes.value.length);
  for (const pane of splitPane.panes.value) {
    const runtime = splitPane.runtimeFor(pane.id);
    const term = runtime?.terminal;
    if (!term) continue;
    term.options.fontFamily = font.fontFamily;
    term.options.fontSize = font.fontSize;
    term.options.fontWeight = optionPatch.fontWeight;
    term.options.fontWeightBold = optionPatch.fontWeightBold;
    term.options.lineHeight = optionPatch.lineHeight;
    term.options.letterSpacing = optionPatch.letterSpacing;
    term.options.cursorBlink = optionPatch.cursorBlink;
    term.options.cursorStyle = optionPatch.cursorStyle;
    term.options.cursorInactiveStyle = optionPatch.cursorInactiveStyle;
    term.options.drawBoldTextInBrightColors = optionPatch.drawBoldTextInBrightColors;
    term.options.minimumContrastRatio = optionPatch.minimumContrastRatio;
    term.options.scrollback = scrollback;
    term.options.scrollOnUserInput = behaviorPatch.scrollOnUserInput;
    term.options.wordSeparator = behaviorPatch.wordSeparator;
    term.options.ignoreBracketedPasteMode = behaviorPatch.ignoreBracketedPasteMode;
    term.options.macOptionIsMeta = behaviorPatch.macOptionIsMeta;
    term.options.theme = theme;
    try {
      runtime?.fit?.fit();
      splitPane.applyPaneNoWrap(pane.id);
      if (term.cols > 0 && term.rows > 0) splitPane.resizePane(pane.id, term.cols, term.rows);
    } catch {
      /* 隐藏/最大化中的窗格等可见尺寸恢复后由 ResizeObserver 重算 */
    }
  }
  scheduleFit();
}
watch([terminalFontOverride, terminalAppearance, terminalBehavior, appearance], () => syncSplitTerminalOptions(), { deep: true });
// 窗格数变化时重算分屏 scrollback 均摊并补一次 fit（新增/关闭窗格后各格预算一致）。
watch(() => splitPane.panes.value.length, () => syncSplitTerminalOptions());

/** 分屏分隔条拖拽：column 模式横向拖调列宽（220px 下限）；row 模式（上下
 * 排列）纵向拖调副屏区高度（140px 下限）。拖拽方向与分隔条位置反向：
 * 右列往左拖变宽，底部区往上拖变高。偏好即时落盘。 */
function onSplitDividerPointerDown(event: PointerEvent) {
  const row = splitPaneDirection.value === "row";
  const startX = event.clientX;
  const startY = event.clientY;
  const startWidth = splitPaneEffectiveWidth.value;
  const startHeight = splitPaneHeight.value;
  const onMove = (moveEvent: PointerEvent) => {
    if (row) splitPane.setHeight(startHeight + (startY - moveEvent.clientY));
    else splitPane.setWidth(startWidth - (moveEvent.clientX - startX));
    scheduleFit();
  };
  const onUp = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    scheduleFit();
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

/** 切换 column（右列纵排）↔ row（底部横排）：方向由 composable 落盘，
 * 主终端与副屏 xterm 均由 resize/fit 链路自适应新几何。 */
function onSplitDirectionToggle() {
  // 田字/网格布局下再点方向按钮＝回到普通贴边分屏并切换方向，避免困在网格态。
  splitTileCols.value = 0;
  splitPane.toggleDirection();
  scheduleFit();
}

/** 右键菜单选「向右侧/向底部」：先退出田字/网格，再定方向并挑窗格会话。 */
function onSplitChooseDirection(direction: "column" | "row") {
  splitTileCols.value = 0;
  splitPane.setDirection(direction);
  onSplitPanePickNew();
}

/** 双击分隔条：按当前容器尺寸均分主/副区域，并记忆该比例（setWidth/setHeight 落盘）。 */
function onSplitDividerDblClick() {
  const container = paneContainer.value;
  if (!container) return;
  if (splitPaneDirection.value === "row") splitPane.setHeight(Math.round(container.clientHeight / 2));
  else splitPane.setWidth(Math.round(container.clientWidth / 2));
  scheduleFit();
}

function onSplitTemplateTileCols(cols: number) {
  splitTileCols.value = cols;
  scheduleFit();
}

/** 分屏菜单与其他工具条弹层互斥：开自己的层之前先收别人的层。 */
function toggleSplitPaneMenu(): void {
  const next = !splitPaneMenuOpen.value;
  closeToolbarPopovers();
  splitPaneMenuOpen.value = next;
}

function openSplitPaneMenu(): void {
  closeToolbarPopovers();
  splitPaneMenuOpen.value = true;
}

/**
 * 布局选择器回传的矩形（行 × 列，含主窗格）：格子数＝含主窗格的窗格总数，
 * 主窗格占掉左上角一格，所以真正新增的空窗格是 总数 - 1。方向与视觉一致
 * （宽/正方 → 左右并排 `column`，高 → 上下堆叠 `row`），换算收在
 * lib/splitLayout.planSplitLayout 里，单测覆盖。
 */
function onSplitLayoutCreate(rows: number, cols: number): void {
  const plan = planSplitLayout(rows, cols, SPLIT_GROUP_MAX);
  const existing = splitPaneRecords.value.length;
  const remaining = Math.max(0, SPLIT_GROUP_MAX - 1 - existing);
  // 选中矩形是「含主窗格在内的最终窗格总数」：已有窗格占格，只补齐差额。
  const count = Math.min(Math.max(plan.count - existing, 0), remaining);
  if (plan.count < existing) {
    showNotice(t("splitPaneLayoutTooSmall", { count: existing + 1 }));
    return;
  }
  splitPaneMenuOpen.value = false;
  // 多行多列（田）或一行多列（横排铺满）都走网格；2 格的窄条仍用贴边分屏。
  const tile = (rows > 1 || cols > 1) && rows * cols >= 3;
  splitTileCols.value = tile ? Math.min(cols, 5) : 0;
  splitPane.setDirection(plan.direction);
  if (!tile && plan.columns > 1 && plan.count > 1) splitPaneSetGroupColumns(plan.columns);
  const created = count > 0 ? splitPane.addEmptyPanes(count) : 0;
  if (created > 0) showNotice(t("splitPaneCreated", { count: created }));
  scheduleFit();
}

/** 打开会话选择器：paneId=null 走「新建窗格」，否则填充/替换该窗格。 */
function openSplitPanePicker(paneId: string | null): void {
  splitPaneMenuOpen.value = false;
  void splitPane.openPicker(paneId);
}

/** 工具条「挂载其他会话」：新建一格空窗格作为落点后挑会话。 */
function onSplitPanePickNew(): void {
  splitPaneMenuOpen.value = false;
  void splitPane.pickNewPane();
}

/** 分屏栏显示开关（菜单项；与工具条按钮同语义）。 */
function onSplitPanelToggle(): void {
  splitPaneMenuOpen.value = false;
  splitPane.toggleSplit();
  scheduleFit();
}

/** 选择器标题：带目标窗格时提示「为某窗格挑选会话」。 */
const splitPanePickTitle = computed(() => {
  const targetId = splitPanePickTarget.value;
  if (!targetId) return t("splitPaneMirrorPick");
  const pane = splitPaneRecords.value.find((entry) => entry.id === targetId);
  return pane ? t("splitPanePickFor", { title: pane.title }) : t("splitPaneMirrorPick");
});

/** 镜像会话选择行的展示文本：user@host:port，缺字段时逐级回落。 */
function splitPaneRowLabel(row: { username?: string; host?: string; port?: number }): string {
  const user = typeof row.username === "string" && row.username ? row.username : "";
  const host = typeof row.host === "string" && row.host ? row.host : "";
  const endpoint = user && host ? `${user}@${host}` : host || "?";
  return typeof row.port === "number" && row.port > 0 ? `${endpoint}:${row.port}` : endpoint;
}

/** 已保存 SSH 连接行的显示名（连接名优先，缺省回落 id）。 */
function splitPaneSavedLabel(row: { id: string; name?: string }): string {
  return row.name?.trim() || row.id;
}

/** 已保存连接行的悬停提示：连接名 + user@host[:port]。 */
function splitPaneSavedTitle(row: { id: string; name?: string; username?: string; host?: string; port?: number }): string {
  const endpoint = row.host ? splitPaneRowLabel(row) : "";
  return [splitPaneSavedLabel(row), endpoint].filter(Boolean).join(" · ");
}

/** 主终端容器让位样式：column 模式供 --dbx-split-width 收窄右缘；row 模式
 * （上下排列）供 --dbx-split-height 收窄底缘。 */
const splitHostStyle = computed<Record<string, string>>(() => {
  const style: Record<string, string> = {};
  if (!splitPaneOpen.value || !splitPaneRecords.value.length) return style;
  // 田字形：主窗格只占左上角一格，其余交给铺满终端区的网格。
  // 注意：只把百分比作为 CSS 变量下发（由 terminal-host 的内联样式消费），
  // 不能把 right/bottom 直接写到 .terminal-pane 上——那是相对定位的整块主窗格，
  // 写 right/bottom 会把整块主窗格连同分屏网格一起往左上挪出屏幕（黑屏/溢出）。
  if (splitTileMode.value) {
    style["--dbx-tile-right"] = `${splitTile.value.mainRightPercent}%`;
    style["--dbx-tile-bottom"] = `${splitTile.value.mainBottomPercent}%`;
    return style;
  }
  if (splitPaneDirection.value === "row") style["--dbx-split-height"] = `${splitPaneHeight.value}px`;
  else style["--dbx-split-width"] = `${splitPaneEffectiveWidth.value}px`;
  return style;
});

/** 田字形：只收窄主终端宿主（xterm 画布）到左上角一格，分屏网格仍铺满整个终端区。 */
const splitTileHostStyle = computed<Record<string, string> | undefined>(() => {
  if (!splitTileMode.value) return undefined;
  const barInset = connected.value && batchBarOpen.value ? (batchBarTall.value ? 84 : 42) : 0;
  const markerInset = commandMarker.installed ? 24 : 0;
  const extra = barInset + markerInset;
  return {
    right: `${splitTile.value.mainRightPercent}%`,
    bottom: extra
      ? `calc(${splitTile.value.mainBottomPercent}% + ${extra}px)`
      : `${splitTile.value.mainBottomPercent}%`,
  };
});

function scheduleFit() {
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    if (!terminal || !fitAddon || !terminalHost.value?.clientWidth || !terminalHost.value.clientHeight) return;
    try {
      fitAddon.fit();
      // #306：无折行模式抬列（备用屏已回退到可视宽度），以最终列数通知 PTY。
      applyNoWrapWidthForMain();
      // trzsz 进度条按终端列宽渲染（filter 内部文本进度条虽未启用，列宽保持同步）。
      setTrzszTerminalColumns(terminal.cols);
      notifyTerminalPtyResize();
    } catch {
      // The iframe can briefly be detached while DBX switches tabs.
    }
  }, 20);
}

/** PTY 尺寸同步（telnet NAWS / local / ssh 三通道）。 */
function notifyTerminalPtyResize() {
  if (!terminal) return;
  const sshSessionId = activeTerminalSessionId || session.value?.sessionId;
  if (telnetSession.value) {
    // Telnet NAWS：sidecar 发 SB NAWS 子协商，尽力而为。
    void window.dbxPlugin.notify("telnet/resize", { sessionId: telnetSession.value.sessionId, cols: terminal.cols, rows: terminal.rows }).catch(() => undefined);
  } else if (localSession.value) {
    void window.dbxPlugin.notify("local/terminal/resize", { sessionId: localSession.value.sessionId, cols: terminal.cols, rows: terminal.rows }).catch(() => undefined);
  } else if (sshSessionId) {
    void window.dbxPlugin.notify("ssh/terminal/resize", { sessionId: sshSessionId, cols: terminal.cols, rows: terminal.rows }).catch(() => undefined);
  }
}

// #306 无折行模式：主终端宽度统一从 resolveNoWrapTargetCols 解析（fit 覆盖、
// #262 看门狗目标、备用屏回退共用同一解析器，互相不打架）。返回列数是否变化，
// 调用方据此补发 PTY resize。
function applyNoWrapWidthForMain(): boolean {
  if (!terminal || !fitAddon) return false;
  return applyNoWrapWidth(terminal, {
    enabled: terminalBehavior.value.noWrap,
    configuredCols: terminalBehavior.value.noWrapColumns,
    viewportCols: fitAddon.proposeDimensions()?.cols,
  });
}

// 备用屏切换（vim/htop 进入/退出）→ rAF 去抖同步列数与 PTY。
let noWrapSyncHandle: number | null = null;
function scheduleNoWrapSync() {
  if (noWrapSyncHandle !== null) return;
  noWrapSyncHandle = requestAnimationFrame(() => {
    noWrapSyncHandle = null;
    if (applyNoWrapWidthForMain()) notifyTerminalPtyResize();
  });
}

/** Synchronous fit for spawn-time sizing: returns the real panel cols/rows.
 * Sessions MUST be spawned at this size — spawning at xterm's 80×24 default
 * and fitting right after makes ConPTY/PSReadLine repaint the prompt at the
 * new geometry (a second prompt line with a blank gap), which users read as
 * broken rendering. fit() throws when the iframe is detached mid-tab-switch;
 * fall back to the current terminal dims in that case. */
function fitTerminalDimensions(): { cols: number; rows: number } {
  if (!terminal || !fitAddon) return { cols: 120, rows: 32 };
  try {
    if (!terminalHost.value?.clientWidth || !terminalHost.value.clientHeight) {
      return { cols: terminal.cols, rows: terminal.rows };
    }
    fitAddon.fit();
    applyNoWrapWidthForMain();
    setTrzszTerminalColumns(terminal.cols);
  } catch {
    // The iframe can briefly be detached while DBX switches tabs.
  }
  return { cols: terminal.cols, rows: terminal.rows };
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/** Spawn-size gate for local shells. ConPTY repaints the whole screen buffer
 * on every changed resize, and one racing the shell's opening output renders
 * as a duplicated prompt/banner. On a dock "+" fresh tab the webview can
 * still be settling when the start request fires — zero-size host (fit then
 * falls back to xterm's default 80×24) or a pending web font swap (changes
 * cell metrics) — so the spawn size would differ from the panel's steady
 * state and the later real fit becomes a cross-geometry repaint. Poll frames
 * until two consecutive fits agree on a laid-out host; after maxWaitMs give
 * up with the last sample (never blocks boot indefinitely). */
async function settledTerminalDimensions(maxWaitMs = 1500): Promise<{ cols: number; rows: number }> {
  const deadline = Date.now() + maxWaitMs;
  try {
    // Wait out the font swap with half the budget so the sample loop below
    // keeps its share; document.fonts can be missing in older webviews.
    await Promise.race([
      document.fonts?.ready ?? Promise.resolve(),
      new Promise((resolve) => window.setTimeout(resolve, maxWaitMs / 2)),
    ]);
  } catch {
    // Font readiness is best-effort; the consecutive-fit samples still guard.
  }
  let last: { cols: number; rows: number } | null = null;
  while (Date.now() < deadline) {
    await nextAnimationFrame();
    const host = terminalHost.value;
    if (!host?.clientWidth || !host.clientHeight) {
      // Not laid out yet — a fit here would silently measure nothing.
      last = null;
      continue;
    }
    const dims = fitTerminalDimensions();
    if (last && dims.cols === last.cols && dims.rows === last.rows) return dims;
    last = dims;
  }
  return last ?? fitTerminalDimensions();
}

/** The terminal's on-screen cursor (1-based) at spawn time. ConPTY's opening
 * CSI 6n asks where the cursor is and starts the shell there
 * (PSEUDOCONSOLE_INHERIT_CURSOR), so the sidecar must answer with this — and
 * the answer decides where the banner/prompt is drawn: the viewport size (what
 * the sidecar used to send) inherits the last row and re-serializes the screen
 * mid-banner, which is the stray first glyph users see. cursorY is
 * viewport-relative (0 = the row at baseY) and cursorX is the column, so both
 * need the +1 to become the 1-based position conhost expects. */
function terminalCursorPosition(): { cursorRow: number; cursorCol: number } {
  const buffer = terminal?.buffer.active;
  if (!buffer) return { cursorRow: 1, cursorCol: 1 };
  return { cursorRow: buffer.cursorY + 1, cursorCol: buffer.cursorX + 1 };
}

function stopCommandMarkerTick() {
  if (commandMarkerTimer) {
    window.clearInterval(commandMarkerTimer);
    commandMarkerTimer = 0;
  }
  commandMarkerElapsed.value = null;
}

function startCommandMarkerTick(startedAt: number) {
  stopCommandMarkerTick();
  commandMarkerTimer = window.setInterval(() => {
    commandMarkerElapsed.value = runningCommandElapsedMs(startedAt, Date.now());
  }, 1000);
  commandMarkerElapsed.value = runningCommandElapsedMs(startedAt, Date.now());
}

function resetCommandMarker() {
  commandMarkerParser.reset();
  // 提示符换行状态同属会话流：不把上一会话的行首游标与不完整序列带进新流。
  promptNewline.reset();
  stopCommandMarkerTick();
  // 会话切换/断开连带复位 SetUserVar cwd 优先通道：不把上一会话的目录裁决
  // 带进新会话（OSC 7 回落立即恢复权威）。
  userVarCwdEvent = null;
  commandMarker.installed = false;
  commandMarker.active = false;
  commandMarker.command = "";
  commandMarker.exitCode = null;
  commandMarker.durationMs = null;
  commandMarker.cwd = "";
  commandMarker.startedAt = null;
  // 会话切换/断开：建议浮层与抑制门锁存一并复位（P1-1）；ghost 门同步复位。
  lineTrustTracker.reset(false);
  latestOutputInputEpoch = 0;
  resetSuggestionsForSession();
  closeHistoryPanel();
  resetGhostSuggestion();
  // AI 助手状态随会话复位（Warp AI 对齐批）：# 模式/修复条/推荐卡/输出采集
  // 缓冲（解码器重建，避免跨会话的多字节残态）。
  closeAiSearch();
  if (promptHintsQuietTimer) {
    clearTimeout(promptHintsQuietTimer);
    promptHintsQuietTimer = undefined;
  }
  promptHintsOutputQuiet.value = true;
  aiSearchToken += 1;
  aiSearchPending.value = false;
  aiSearchPendingQuery.value = "";
  aiFixBar.value = null;
  clearFixRecommendation();
  aiOutputCapture.reset();
  aiOutputDecoder = new TextDecoder("utf-8", { fatal: false });
}

function applyCommandMarker(updates: Osc633StreamUpdates) {
  if (updates.shellIntegrationInstalled !== undefined) commandMarker.installed = updates.shellIntegrationInstalled;
  if (updates.commandActive !== undefined) commandMarker.active = updates.commandActive;
  if (updates.command !== undefined) commandMarker.command = updates.command;
  // A fresh "E" frame starts a new command: clear the previous result so the
  // strip flips to the running state. The "A" frame's lastExitCode=null reset
  // is ignored on purpose — the finished result stays visible at the prompt
  // until the next command starts.
  // 最近命令收集：仅 E 帧写 updates.command，故以其存在为准——不能挂在
  // commandActive 上，E 与 D 常在同一段输出里（命令快进快出时合并后的终值
  // 是 false），挂在 phase 上会漏采（与 D/A 退出码覆写同源的合并陷阱）。
  if (updates.command !== undefined && updates.command.trim()) {
    const command = updates.command.trim();
    lastTerminalCommand.value = command;
    // 命令历史采集（P1-1）：shell integration 会话（本地 + SSH）把 E 帧命令行
    // 写入 commandHistory 环形；持久化沿用 SECRET_LIKE/长度过滤，命令执行中
    // 顺带收起浮层。与 onData 回车行采集去重由 pushCommandHistory 保证。
    pushTerminalCommandHistory(command);
    if (isLocalMode.value && command !== localRecentCommands.value[0]) {
      localRecentCommands.value = [command, ...localRecentCommands.value.filter((c) => c !== command)].slice(0, 20);
    }
    closeSuggestions();
    // 命令开始执行：history 面板一并收起（面板开启时 ↑↓/Enter 均被吞键，
    // 正常到不了这里；E 帧旁路（粘贴多行/快速命令）执行时兜底关闭）。
    closeHistoryPanel();
    // AI 修复（Warp AI 对齐批）：E 帧 = 新命令边界——快进快出命令的
    // commandActive 合并终值是 false（E/C/D 同 chunk），清零不能挂在它上。
    // 采集缓冲清零 + 旧修复条让位 + 推荐卡撤下。
    aiOutputCapture.reset();
    aiFixBar.value = null;
    clearFixRecommendation();
  }
  if (updates.commandActive === true) {
    commandMarker.exitCode = null;
    commandMarker.durationMs = null;
    // A fresh "E" frame also starts the 1s tick so the marker strip shows a
    // live duration while the command runs; the final durationMs from the
    // "D" frame takes over once the tick stops.
    commandMarker.startedAt = Date.now();
    startCommandMarkerTick(commandMarker.startedAt);
  } else if (updates.commandActive === false) {
    stopCommandMarkerTick();
  }
  if (updates.lastExitCode !== undefined && updates.lastExitCode !== null) commandMarker.exitCode = updates.lastExitCode;
  if (updates.lastCommandDuration !== undefined) commandMarker.durationMs = updates.lastCommandDuration;
  // 富元数据采集（批 4d）：D 帧的退出码/时长归档到命令 → 元数据映射（Warp
  // command search 的时长/退出码列）；合并写（两值分帧到达），随时间映射同款
  // 存续集淘汰 + 持久化。
  if ((updates.lastExitCode !== undefined && updates.lastExitCode !== null) || updates.lastCommandDuration !== undefined) {
    const command = commandMarker.command;
    if (command) {
      commandHistoryMeta.value = recordHistoryMeta(
        commandHistoryMeta.value,
        command,
        {
          exitCode: updates.lastExitCode !== undefined && updates.lastExitCode !== null ? updates.lastExitCode : undefined,
          durationMs: updates.lastCommandDuration ?? undefined,
        },
        new Set(commandHistory.value),
        commandHistoryLimit.value,
      );
      persistCommandHistoryMeta();
    }
  }
  if (updates.cwd !== undefined) {
    commandMarker.cwd = updates.cwd;
    if (updates.cwd) terminalCwd.value = updates.cwd;
    if (isLocalMode.value) localLastCwd.value = updates.cwd;
    // OSC 633 Cwd doubles as a directory-follow fallback when the backend could
    // not install OSC 7 tracking but the remote shell integration emits 633 frames.
    if (followDirectory.value && directoryTrackingSupported.value === false && updates.cwd) {
      void loadDirectory(updates.cwd, true);
    }
  }
}

/** AI 修复条触发（Warp Fix-with-AI 同位，在 writeTerminalOutput 的采集之后
 *  调用——快进快出命令 E/C/D 同 chunk，快照必须含同 chunk 正文）：非零退出 +
 *  门干净 + 非预期非零命令（test/grep 豁免，lib/aiFix）→ 以当前快照出条；
 *  anchorY 取当前光标行顶。 */
function maybeOfferAiFix(updates: Osc633StreamUpdates) {
  const exitCode = updates.lastExitCode;
  const command = commandMarker.command;
  if (typeof exitCode !== "number" || exitCode === 0 || !command) return;
  if (
    !shouldOfferAiFix(
      { bridgeAvailable: aiBridgeOk(), fixEnabled: aiSettingsState.value.fix, alternateActive: terminal?.buffer.active.type === "alternate" },
      exitCode,
      command,
    )
  ) {
    return;
  }
  aiFixBar.value = {
    command,
    exitCode,
    output: prepareAiOutputSnapshot(aiOutputCapture.raw()),
    anchorY: readTerminalSuggestionAnchor()?.y ?? -1,
  };
  pushFixRecommendation();
}

function writeTerminalOutput(data: Uint8Array) {
  const now = Date.now();
  for (const path of directoryParser.push(data)) {
    // WT-2：SetUserVar cwd 优先通道在位且刚更新时，提示符 OSC 7 的旧值不回踩
    // （裁决见 shouldOsc7FollowOverrideUserVarCwd；无该通道时行为与从前一致）。
    if (!shouldOsc7FollowOverrideUserVarCwd(userVarCwdEvent, path, now)) continue;
    terminalCwd.value = path;
    if (followDirectory.value) void loadDirectory(path, true);
  }
  // AI 修复输出采集（Warp AI 对齐批）：解码与 OSC 解析同流，命令执行期
  // （active）的输出文本进尾部环形缓冲；快进快出的命令（E/C/D 同一 chunk）
  // 由 D 帧判定一并采集——wasActive 覆盖长输出的中间 chunk，D 帧 chunk 覆盖
  // 尾段正文。剥 ANSI 后入缓冲——633 帧噪声不进 AI 快照。
  markTerminalOutputActive();
  const aiChunkWasActive = commandMarker.active;
  const aiChunkUpdates = commandMarkerParser.push(data);
  applyCommandMarker(aiChunkUpdates);
  // AI 修复输出采集（Warp AI 对齐批）：解析（E 帧清零缓冲）之后的同 chunk
  // 正文照采——执行期 chunk 靠 active 判定，快进快出命令靠 D 帧 chunk 判定。
  if (aiChunkWasActive || commandMarker.active || aiChunkUpdates.lastExitCode != null) aiOutputCapture.append(stripAnsiEscapes(aiOutputDecoder.decode(data, { stream: true })));
  maybeOfferAiFix(aiChunkUpdates);
  // 提示符换行修复（t8y2/dbx#10750）：OSC 7 帧前按需补 CRLF。备用屏
  // （vim/top 绝对定位重绘）与 zmodem/trzsz 传输期间只跟踪不插入——二进制
  // 显示流与全屏应用的画面不容忍多余换行。directoryParser/采集链仍吃原始
  // 字节：变换器只做插入，帧本身原样保留。
  const suppressPromptNewline = terminalTransferBusy.value || terminal?.buffer.active.type === "alternate";
  latestOutputInputEpoch = lineTrustTracker.inputEpoch;
  // #374：渲染边界解码（utf-8 原引用透传；gbk/gb18030 解码→UTF-8 字节，
  // 写入链/throttle/outputGate 的字节契约不变）。zmodem/trzsz 帧在
  // consumeFrameViaZmodem 已分流，天然不经过本点。
  terminalWriteThrottle.write(terminalCodec.decodeBytes(promptNewline.push(data, { suppressInsert: suppressPromptNewline })));
}

/**
 * Terminal output dispatch: ZMODEM owns the stream while busy; otherwise the
 * frame feeds the trzsz filter, which passes it through to the terminal and
 * watches for the remote `::TRZSZ:TRANSFER:` announce to take over exactly
 * one transfer. Plain frames thus reach the terminal untouched.
 */
function dispatchTerminalOutput(data: Uint8Array) {
  if (zmodemBusy.value) {
    writeTerminalOutput(data);
    return;
  }
  const announce = detectTrzszAnnounceFromBytes(data);
  if (announce) handleTrzszAnnounce(announce);
  ensureTrzszFilter().processServerOutput(data);
}

// ZMODEM 上传/下载：sentry/检测/进度/落盘/收尾收口在 composables/useZmodem。
const {
  zmodemState,
  zmodemSpeed,
  zmodemFileIndex,
  zmodemFileCount,
  zmodemBusy,
  zmodemPercent,
  zmodemStatusLabel,
  resetZmodemSentry,
  finishZmodemUpload,
  cancelZmodemUpload,
  onZmodemInput,
  consumeFrameViaZmodem,
} = useZmodem({
  t, showNotice, showError, connected,
  terminal: () => terminal,
  sendTerminalBytes, dispatchTerminalOutput,
  loadDirectory: (path?: string) => loadDirectory(path),
  // 懒引用：save 链/trzszBusy 都在本调用点之后才声明（TDZ），闭包只在传输时执行。
  receiveAllowed: () => !trzszBusy.value,
  // 经典 rz 提示（issue #171）：选文件必须在用户手势内触发隐藏 input click；
  // 取消/超时后收起提示横幅。
  pickUploadFiles: () => zmodemInput.value?.click(),
  dismissNotice: () => { noticeOpen.value = false; noticeActions.value = []; },
  probeLocalCapabilities: () => probeLocalCapabilities(),
  saveHostFile: (chunks, fileName) => saveHostFile(chunks, fileName),
  loadDownloadUseDefaultDir, askDownloadTarget, loadDownloadDir, resolveDownloadConflictFor,
  applyChosenDirAsDefault,
  revealTransferTarget: (path) => revealTransferTarget(path),
});

// trzsz (trz / tsz)：状态/进度/落盘收口在 composables/useTrzsz（终端流集成点在上方）。
const {
  trzszInput,
  trzszPhase,
  trzszDirection,
  trzszFileName,
  trzszFileIndex,
  trzszFileCount,
  trzszPercent,
  trzszSpeed,
  trzszMessage,
  trzszBusy,
  trzszOverlayVisible,
  trzszStatusLabel,
  ensureTrzszFilter,
  handleTrzszAnnounce,
  cancelTrzszTransfer,
  teardownTrzsz,
  chooseTrzszUpload,
  onTrzszPickInput,
  onTrzszPickCancel,
  feedTrzszTerminalInput,
  setTrzszTerminalColumns,
} = useTrzsz({
  t, showNotice, showError, session, canWrite, zmodemBusy, terminalMenuOpen,
  terminal: () => terminal,
  writeTerminalOutput, sendTerminalBytes,
  probeLocalCapabilities: () => probeLocalCapabilities(),
  saveHostFile: (chunks, fileName) => saveHostFile(chunks, fileName),
  loadDownloadUseDefaultDir, askDownloadTarget, loadDownloadDir, resolveDownloadConflictFor,
  applyChosenDirAsDefault,
  revealTransferTarget: (path) => revealTransferTarget(path),
});

// 协议帧缓冲（local/telnet/serial）：收口在 composables/useProtocolFrameBuffers。
const {
  localLastSequence,
  localPendingFrames,
  localReplayInFlight,
  localReplayNoProgress,
  markLocalExited,
  drainLocalTerminalFrames,
  telnetLastSequence,
  telnetPendingFrames,
  telnetReplayInFlight,
  telnetReplayNoProgress,
  markTelnetClosed,
  drainTelnetFrames,
  serialLastSequence,
  serialPendingFrames,
  serialReplayInFlight,
  serialReplayNoProgress,
  serialUnknownStreamFrames,
  markSerialClosed,
  drainSerialFrames,
  requestLocalReplay,
} = useProtocolFrameBuffers({
  t,
  dispatchTerminalOutput, showNotice,
  localSession, localState, localExitCode, stopCommandMarkerTick,
  telnetSession, telnetState, telnetError,
  serialSession, serialState, serialError,
});

function handleBinary(event: DbxPluginBinaryEvent) {
  // 容器终端输出由 DockerTerminalPane 的组合式自行订阅；主工作台绝不能把
  // docker/terminal/out/* 落进下面的 ssh 分支（会污染 SSH sequence 状态）。
  if (dockerTerminalChannelId(event.channel) !== null) return;
  if (event.channel.startsWith("local/terminal/out/")) {
    const localId = event.channel.slice("local/terminal/out/".length);
    if (!localSession.value || localId !== localSession.value.sessionId) return;
    const payload = bridgeBinaryBytes(event, window.dbxPlugin.decodeBase64);
    if (payload.length < 9) return;
    const sequence = readU64(payload, 1);
    if (sequence <= localLastSequence.value) return;
    localPendingFrames.set(sequence, { stream: payload[0], data: payload.slice(9) });
    drainLocalTerminalFrames();
    return;
  }
  if (event.channel.startsWith("telnet/terminal/out/")) {
    // Telnet 输出帧与 local/SSH 同形（9 字节 TerminalFrame 前缀），独立
    // sequence/pending 状态避免与 SSH/本地流互染。
    const telnetId = event.channel.slice("telnet/terminal/out/".length);
    if (!telnetSession.value || telnetId !== telnetSession.value.sessionId) return;
    const payload = bridgeBinaryBytes(event, window.dbxPlugin.decodeBase64);
    if (payload.length < 9) return;
    const sequence = readU64(payload, 1);
    if (sequence <= telnetLastSequence.value) return;
    telnetPendingFrames.set(sequence, { stream: payload[0], data: payload.slice(9) });
    drainTelnetFrames();
    return;
  }
  if (event.channel.startsWith("serial/terminal/out/")) {
    // 串口输出帧与 local/SSH/Telnet 同形（9 字节 TerminalFrame 前缀，stream
    // 恒为 Stdout），独立 sequence/pending 状态避免与其它会话流互染。
    const serialId = event.channel.slice("serial/terminal/out/".length);
    if (!serialSession.value || serialId !== serialSession.value.sessionId) return;
    const payload = bridgeBinaryBytes(event, window.dbxPlugin.decodeBase64);
    if (payload.length < 9) return;
    // B1 解码契约：未知流标签（> Stdin=3）一律静默丢帧并计数，不断连。
    if (!isKnownStreamTag(payload[0])) {
      serialUnknownStreamFrames.value += 1;
      return;
    }
    const sequence = readU64(payload, 1);
    if (sequence <= serialLastSequence.value) return;
    serialPendingFrames.set(sequence, { stream: payload[0], data: payload.slice(9) });
    drainSerialFrames();
    return;
  }
  if (event.channel.startsWith("vnc/frame/")) {
    // VNC 帧补丁（44 字节头 + RGBA payload，sidecar 单调递增 sequence）。
    // 交给 VncSurface 解码 + rAF 合帧绘制；乱序帧在组件内丢弃。
    const vncId = event.channel.slice("vnc/frame/".length);
    if (!vncSession.value || vncId !== vncSession.value.sessionId) return;
    const payload = bridgeBinaryBytes(event, window.dbxPlugin.decodeBase64);
    if (vncState.value !== "running") vncState.value = "running";
    vncSurface.value?.acceptFrame(payload);
    return;
  }
  if (event.channel.startsWith("rdp/frame/")) {
    // RDP 帧补丁：与 vnc/frame 同一 44 字节 patch 头 + RGBA（解码复用
    // vncFrame），sequence 跨重连单调。首个桌面帧同时把状态推到 running。
    const rdpId = event.channel.slice("rdp/frame/".length);
    if (!rdpSession.value || rdpId !== rdpSession.value.sessionId) return;
    const payload = bridgeBinaryBytes(event, window.dbxPlugin.decodeBase64);
    if (rdpState.value.state !== "running") rdpState.value = { ...rdpState.value, state: "running" };
    rdpSurface.value?.acceptFrame(payload);
    return;
  }
  const sessionId = activeTerminalSessionId || session.value?.sessionId;
  if (sessionId && event.channel === `ssh/terminal/out/${sessionId}`) {
    const payload = bridgeBinaryBytes(event, window.dbxPlugin.decodeBase64);
    if (payload.length < 9) return;
    const sequence = readU64(payload, 1);
    if (sequence <= lastSequence) return;
    pendingTerminalFrames.set(sequence, { stream: payload[0], data: payload.slice(9) });
    scheduleTerminalDrain();
    return;
  }
  // 分屏副终端：主会话之外的 ssh/terminal/out/{id} 帧按 sessionId 路由到
  // 对应副屏窗格（sidecar 二进制帧广播到插件的全部 webview，本 webview 只
  // 认领自己挂载的副屏会话）。
  if (event.channel.startsWith("ssh/terminal/out/")) {
    splitPane.acceptFrame(
      event.channel.slice("ssh/terminal/out/".length),
      bridgeBinaryBytes(event, window.dbxPlugin.decodeBase64),
    );
    return;
  }
  const taskId = event.channel.startsWith("sftp/download/") ? event.channel.slice("sftp/download/".length) : "";
  const waiters = downloadChunkWaiters.get(taskId);
  if (!waiters?.length) return;
  const payload = bridgeBinaryBytes(event, window.dbxPlugin.decodeBase64);
  if (payload.length < 8) return;
  // 流水线下同一任务可有两个在途等待器（本块 + 预发的下一块），按帧头
  // offset 精确配对；未匹配的帧直接丢弃（与旧版 mismatch 语义一致）。
  const frameOffset = readU64(payload, 0);
  const index = waiters.findIndex((entry) => entry.offset === frameOffset);
  if (index < 0) return;
  const [waiter] = waiters.splice(index, 1);
  if (waiters.length === 0) downloadChunkWaiters.delete(taskId);
  window.clearTimeout(waiter.timer);
  waiter.resolve(payload.slice(8));
}

/** #302：终端帧合帧调度。洪峰时每帧同步跑一遍中间件链（zmodem 扫描、
 * trzsz、OSC、stripAnsi）会吃满主线程，把桥背压传导成整会话停摆；入队后
 * 统一到 rAF 排水，与 xterm 写入节流同帧对齐，延迟上限不劣于现状。 */
function scheduleTerminalDrain() {
  if (terminalDrainHandle !== null) return;
  if (typeof document !== "undefined" && !document.hidden && typeof requestAnimationFrame === "function") {
    terminalDrainHandle = requestAnimationFrame(() => {
      terminalDrainHandle = null;
      drainTerminalFrames();
    });
  } else {
    terminalDrainHandle = window.setTimeout(() => {
      terminalDrainHandle = null;
      drainTerminalFrames();
    }, 0);
  }
}

function drainTerminalFrames() {
  // 两段式消费（先收齐再处理）：本次 drain 期间处理产生的同步副作用不会
  // 与下一批帧交错，乱序重组语义不变。
  const batch: { stream: number; data: Uint8Array }[] = [];
  let frame = pendingTerminalFrames.get(lastSequence + 1);
  while (frame) {
    pendingTerminalFrames.delete(lastSequence + 1);
    lastSequence += 1;
    batch.push(frame);
    frame = pendingTerminalFrames.get(lastSequence + 1);
  }
  if (batch.length) lastTerminalDataAt = Date.now();
  for (const segment of mergeTerminalFrames(batch, TERMINAL_MERGED_FLUSH_BYTES)) {
    if (segment.stream === 2) {
      const state = new TextDecoder().decode(segment.data);
      if (state === "directory-tracking-unavailable") {
        followDirectory.value = false;
        directoryTrackingSupported.value = false;
        showNotice(t("directoryTrackingUnavailable"));
      } else {
        terminalState.value = "disconnected";
        terminalError.value =
          state === "ssh-transport-disconnected"
            ? t("transportDisconnected")
            : state === "ssh-session-exited"
              ? t("disconnected")
              : state === "ssh-session-killed"
                ? t("remoteSessionKilled")
                : state || t("disconnected");
        if (state === "ssh-transport-disconnected" && session.value?.sessionId) {
          terminalTransportWatch.reportUnavailable(session.value.sessionId);
        }
        // 仅 transport 断开时兜底联动同连接非镜像副屏（主 shell exit/killed 只影响主终端）。
        if (state === "ssh-transport-disconnected") splitPane.notifyMainDisconnected(connectionId.value);
      }
    } else {
      consumeFrameViaZmodem(segment.data);
    }
  }
  persistState();
  // A stalled gap must not grow the pending map without bound: once the
  // buffer overshoots, drop it and let the replay re-deliver everything
  // after the last in-order sequence.
  if (pendingTerminalFrames.size > TERMINAL_PENDING_FRAME_LIMIT) {
    pendingTerminalFrames.clear();
  }
  const firstPending = Math.min(...pendingTerminalFrames.keys());
  if (Number.isFinite(firstPending) && firstPending > lastSequence + 1 && !replayInFlight && session.value) {
    const holeAt = lastSequence;
    replayInFlight = true;
    // A session-gone replay failure must resync and reconnect: the hole can
    // never be filled (the session object is gone server-side), so the
    // ssh-transport-disconnected state frame stuck behind it would otherwise
    // freeze the drain forever and the tab keeps claiming "connected".
    let sessionGone = false;
    void window.dbxPlugin.invoke<ReplayResult>("ssh/terminal/replay", { sessionId: session.value.sessionId, afterSequence: lastSequence })
      .then((result) => {
        if (!result.complete) {
          // 环形缓冲（2 MiB）已淘汰洞前缀：活会话不能误判成已退出——sz/ZMODEM
          // 大文件传输的 PTY 洪流必然冲垮补发窗口（issue #254）。resync 到缓冲
          // 尾部并保住会话；丢掉的输出若是 zmodem 二进制流，传输由 zmodem 自身
          // 的重传/用户重跑兜底，与本地终端「补发不完整只 resync」同一策略。
          pendingTerminalFrames.clear();
          lastSequence = result.tailSequence;
          replayNoProgress = 0;
          showNotice(t("replayGapResynced"));
          return;
        }
        // The replay returned healthy but the hole below firstPending is still
        // there: those frames are gone for good (e.g. sequence numbering
        // restarted across a reconnect). Retry once more, then resync the
        // cursor past the hole — dropping the missing prefix beats spinning
        // this replay loop forever and freezing the workbench.
        if (lastSequence === holeAt) {
          replayNoProgress += 1;
          if (replayNoProgress >= 3) {
            lastSequence = firstPending - 1;
            replayNoProgress = 0;
          }
        } else {
          replayNoProgress = 0;
        }
      })
      .catch((cause) => {
        if (isSessionGoneError(cause) && firstPending > lastSequence) {
          sessionGone = true;
          lastSequence = firstPending - 1;
          replayNoProgress = 0;
          return;
        }
        showError(cause, "terminal");
      })
      .finally(() => {
        replayInFlight = false;
        drainTerminalFrames();
        // Run after the resync drain above delivered the buffered disconnect
        // state frame (it flips the state off "connected"); the ladder then
        // picks the reconnect up unless one is already pending.
        if (sessionGone && !reconnectPending.value && !disposed) scheduleSessionReconnect();
      });
  }
}

// 本地终端输出与 SSH 同一帧协议（stream + u64 sequence），复用乱序重组与
// 空洞补发；State 帧到来即落退出态。补发不完整只 resync 到缓冲尾部——
// 环形缓冲淘汰不可恢复，但活会话不能被误判成已退出。

// 传输断开/会话被杀的统一入口：有界退避自动重连，梯子耗尽才落到
// disconnected 终态等待手动重连。
// 重连梯子：收口在 composables/useSessionReconnect。
const {
  reconnectPending,
  reconnectCountdown,
  reconnectWasPending,
  reconnectTimer,
  reconnectAttempt,
  reconnectCountdownTimer,
  reconnectNextAt,
  reconnectDelayMs,
  scheduleSessionReconnect,
  cancelSessionReconnect,
} = useSessionReconnect({
  t,
  terminalState, terminalError,
  isDisposed: () => disposed,
  openSession,
  requestHostReopenConnection,
});
const terminalTransportWatch = useTerminalTransportWatch({
  t,
  terminalState,
  terminalError,
  session,
  resetInputQueue: () => terminalInputQueue.reset(),
  probeTransport: (sessionId) => window.dbxPlugin.invoke<ReplayResult>(
    "ssh/terminal/replay",
    { sessionId, afterSequence: lastSequence },
    { timeoutMs: TERMINAL_TRANSPORT_PROBE_TIMEOUT_MS },
  ),
  attachSession,
});
// issue #262 防御修复：宿主切 tab 令沙箱 iframe 短暂脱离时 scheduleFit 的
// fit 抛错被静默吞掉/零尺寸守卫丢弃，回切后 ResizeObserver 不再触发，行列
// 停在旧值呈现"半屏"。看门狗按周期比对 proposeDimensions 与实际行列，失配
// 即补偿 refit（无活跃会话时空转）。
const terminalFitWatch = useTerminalFitWatch({
  hasActiveSession: () => !!(activeTerminalSessionId || session.value?.sessionId || localSession.value || telnetSession.value),
  // #306：无折行模式下看门狗的目标列数取宽列（备用屏回退），否则每秒误报
  // 失配触发 fit 抖动。
  getProposedDimensions: () => {
    if (!terminal || !fitAddon) return undefined;
    const proposed = fitAddon.proposeDimensions();
    if (!proposed) return undefined;
    return {
      cols: resolveNoWrapTargetCols({
        enabled: terminalBehavior.value.noWrap,
        configuredCols: terminalBehavior.value.noWrapColumns,
        viewportCols: proposed.cols,
        alternate: terminal.buffer.active.type === "alternate",
      }),
      rows: proposed.rows,
    };
  },
  getTerminalDimensions: () => (terminal ? { cols: terminal.cols, rows: terminal.rows } : undefined),
  scheduleFit,
});
terminalFitWatch.start();
// 连接卡片四态与手动重连入口：收口在 composables/useConnectCard（会话主干
// openSession/closeSession/宿主重开留守 App.vue，经 options 注入）。
const { connectCardState, connectLogEntries, reconnect, cancelConnect, startConnect, reconnectNow } = useConnectCard({
  t,
  terminalState,
  connectCancelled, connectSucceeded, connectLog,
  reconnectPending, reconnectAttempt, reconnectTimer,
  getTerminal: () => terminal,
  resetGutterTimestamps,
  requestHostReopenConnection,
  openSession,
  closeSession,
});

// #218 连接过渡反馈：connecting 态把最新连接日志行透出为状态行（工作台启动
// → 第 N 次尝试 → 主机密钥确认 → …），过渡不再是一行静态文案；等待宿主重开
// 的口径优先（既有行为），日志为空的启动空窗回落静态「连接中」。
const connectCardStatusText = computed(() => {
  if (inactiveWaiting.value) return t("connectCard.waitingReopen");
  if (connectCardState.value === "connecting") return latestConnectProgress(connectLogEntries.value);
  return "";
});


// 宿主推给 webview 的 connection 上下文缺 external_config.protocol，向
// sidecar 查询 lifecycle 暂存的权威协议；宿主尚未推送该连接时返回空串。
// sidecar 现在对已登记的 SSH 连接也回答 "ssh"（backend/src/main.rs 的
// connection/protocol），所以 SSH 连接首个查询即可命中——这个窗口只用于吸收
// 恢复态标签更晚的凭据重推，以及非 SSH 协议的迟到推送：恢复态 4×250ms、常规
// 2×250ms。旧 sidecar 对 SSH 仍回空串，最多多等 0.75s，路由结果不变；真未命中
// 的连接落进既有重试梯子（每次重试都会重新查询，协议一到就路由）。
async function resolveStoredConnectionProtocol(connectionId: string, bootRestore: boolean): Promise<{ protocol: string; note: string; shell: string; cwd: string; env: Array<{ name: string; value: string }>; serial?: StoredSerialConfig }> {
  const attempts = bootRestore ? 4 : 2;
  const delayMs = 250;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const result = await window.dbxPlugin.invoke<{ protocol?: string; note?: string; shell?: string; cwd?: string; env?: Array<{ name?: unknown; value?: unknown }>; serial?: unknown }>("connection/protocol", { connectionId });
      const protocol = typeof result?.protocol === "string" ? result.protocol : "";
      if (protocol) {
        return {
          protocol,
          // 连接备注（#329）：sidecar 从 lifecycle external_config.note 取值；
          // 旧 sidecar 无此键 → 空串（连接信息面板不显示该行）。
          note: typeof result.note === "string" ? result.note.trim() : "",
          shell: typeof result.shell === "string" ? result.shell : "",
          // 连接表单的启动目录/环境变量（旧 sidecar 无键 → 空 = 未配置）。
          cwd: typeof result.cwd === "string" ? result.cwd.trim() : "",
          env: Array.isArray(result.env)
            ? result.env
                .filter((entry): entry is { name: string; value: string } => typeof entry === "object" && entry !== null && typeof (entry as { name?: unknown }).name === "string" && typeof (entry as { value?: unknown }).value === "string")
                .map((entry) => ({ name: entry.name, value: entry.value }))
            : [],
          serial: parseStoredSerialConfig(result.serial),
        };
      }
    } catch {
      // sidecar 未就绪/旧版 sidecar 无此方法：按未暂存处理，走推送协议。
      return { protocol: "", note: "", shell: "", cwd: "", env: [] };
    }
    if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return { protocol: "", note: "", shell: "", cwd: "", env: [] };
}

// RDP 路由重入保护（与 sidecar 同 workbenchId 幂等查重双保险）：reconnect
// 梯子/宿主 replay 并发触发的 openSession 会同时抵达 RDP 路由，两次 rdp/start
// 会让 Windows 单会话策略互踢会话 → 前端持有的旧 sessionId 收到断开事件 →
// 重连梯子再触发，工作台卡死在"连接中"。启动期间置位吞掉并发重入。
let rdpRouteInFlight = false;
async function routeRdpConnection(): Promise<void> {
  if (rdpRouteInFlight) return;
  rdpRouteInFlight = true;
  try {
    if (!(await startRdpFromConnection())) rdpDialogOpen.value = true;
  } finally {
    rdpRouteInFlight = false;
  }
}

// 对话框发起的 RDP（回落/手动路径）：不经 openSession 的协议查询，表单协议
// 无从判定——发起前把 tab 级协议置为 rdp，会话断开/关闭后连接级门控仍成立。
async function connectViaRdpDialog(options: RdpConnectOptions): Promise<boolean> {
  storedConnectionProtocol.value = "rdp";
  return startRdpSession(options);
}

// RDP 实验门一键出口：持久化启用（与设置弹窗同一 local/preferences/set 键，
// 后端 rdp/start 前置检查随即放行）后立即重试——上次连接参数有 host 就用
// 记忆参数直连（凭据缺省走 NLA 提示流），没有就回落连接弹窗。
async function enableRdpExperimentalAndRetry() {
  if (rdpGateEnabling.value) return;
  rdpGateEnabling.value = true;
  try {
    await window.dbxPlugin.invoke("local/preferences/set", { rdp_experimental_enabled: true });
    rdpExperimentalPref.value = true;
    rdpGateBlocked.value = false;
    const last = loadLastConnectParams<RdpConnectOptions>("rdp-connect-last");
    // rdp-connect-last 的 port 是表单原始字符串（persistLastRdpForm 不转型）。
    const lastPort = Number.parseInt(String(last?.port ?? ""), 10);
    if (typeof last?.host === "string" && last.host) {
      storedConnectionProtocol.value = "rdp";
      await startRdpSession({
        host: last.host,
        port: Number.isInteger(lastPort) && lastPort > 0 && lastPort <= 65535 ? lastPort : 3389,
        username: "",
        width: 1280,
        height: 800,
        certificatePolicy: "prompt",
        clipboard: true,
        scaleMode: "fit",
      });
    } else {
      rdpDialogOpen.value = true;
    }
  } catch (cause) {
    showError(cause, "terminal");
  } finally {
    rdpGateEnabling.value = false;
  }
}

async function openSession(forceNew = false, bootRestore = false, isRetry = false, hostReopenAttempted = false) {
  if (!connectionId.value || !workbenchId.value) return;
  // 协议路由（对标 Tabby profile）：Telnet/VNC 连接不建 SSH 会话，直接驱动
  // 各自的会话启动；启动失败回落连接弹窗（预填 host/port，可改后重试）。
  // 宿主推给 webview 的 connection 上下文缺 external_config.protocol（该字
  // 段只随 lifecycle connection/connect 走向 sidecar），SSH 形态先向 sidecar
  // 查询权威协议再路由——lifecycle 推送与 webview 创建存在固有竞态，用短重
  // 试吸收（恢复态标签的凭据重推更晚，窗口放宽到 ~5s，对齐 BOOT_RESTORE 节奏）。
  if (connectionProtocol.value === "ssh" && connectionId.value) {
    const stored = await resolveStoredConnectionProtocol(connectionId.value, bootRestore);
    const storedProtocol = stored.protocol;
    storedConnectionNote.value = stored.note;
    // 权威协议写回响应式状态（storedConnectionProtocol）：路由之外的连接级
    // 门控（isRdpConnection）也以它为准，否则真实宿主下 RDP 连接的 SSH 入口
    // 整组漏出（宿主推送上下文缺 protocol，查询结果不落状态就只够当次路由）。
    if (storedProtocol) storedConnectionProtocol.value = storedProtocol;
    if (storedProtocol === "telnet") {
      if (!(await startTelnetFromConnection())) telnetDialogOpen.value = true;
      return;
    }
    if (storedProtocol === "vnc") {
      if (!(await startVncFromConnection())) vncDialogOpen.value = true;
      return;
    }
    if (storedProtocol === "serial") {
      storedSerialConfig.value = stored.serial;
      if (!(await startSerialFromConnection(stored.serial))) serialDialogOpen.value = true;
      return;
    }
    if (storedProtocol === "rdp") {
      await routeRdpConnection();
      return;
    }
    if (storedProtocol === "local") {
      // 本地 Shell 连接（io.dbx.ssh.local）：无网络语义，直接在连接绑定的
      // 工作台里开本地终端；连接表单 shell/cwd/env 为空时逐级回落偏好/默认
      // 解析链（cwd/env 的合并优先级见 startLocalTerminal）。
      await startLocalTerminal(stored.shell.trim() || undefined, {
        cwd: stored.cwd || undefined,
        env: stored.env.length ? stored.env : undefined,
      });
      return;
    }
  }
  if (connectionProtocol.value === "telnet") {
    if (!(await startTelnetFromConnection())) telnetDialogOpen.value = true;
    return;
  }
  if (connectionProtocol.value === "vnc") {
    if (!(await startVncFromConnection())) vncDialogOpen.value = true;
    return;
  }
  // M32-B：serial/rdp 连接记录与 telnet/vnc 同模式路由——配置驱动会话启动，
  // 缺字段/启动失败回落各自连接表单（对话框自带上次参数预填）。
  if (connectionProtocol.value === "serial") {
    if (!(await startSerialFromConnection())) serialDialogOpen.value = true;
    return;
  }
  if (connectionProtocol.value === "rdp") {
    await routeRdpConnection();
    return;
  }
  window.clearTimeout(reconnectTimer.value);
  reconnectAttempt.value = 0;
  // Boot-time tab restore can race the host's plugin activation and fail the
  // very first ssh/session/open; a bounded retry self-heals the restored
  // terminal instead of parking it on a manual reconnect button.
  // P1-1：重试计数只在"新入口"（用户动作 / 断线重连 / 初次打开）归零；
  // 重试定时器重入时必须保留计数，否则 OPEN_RETRY_MAX 永远打不满，
  // 认证失败等秒级永久错误会无限重试、错误文案永不呈现。
  if (!isRetry) openRetryAttempt = 0;
  // 重试重入保留等待提示；新入口（用户动作 / 断线重连 / 初次打开）重置。
  if (!isRetry) inactiveWaiting.value = false;
  // A session opened over a stale one must not inherit a stuck ZMODEM
  // overlay (zmodemBusy would keep swallowing terminal input).
  cancelZmodemUpload();
  // 同理不继承上一个会话的 trzsz 传输占用（在途传输一并停掉）。
  teardownTrzsz();
  // 同理不继承上一个会话的 AI 审批队列 / 执行横幅（切换会话清空全部排队挑战）。
  clearAgentPrompts();
  agentRunning.value = undefined;
  terminalState.value = "connecting";
  terminalError.value = "";
  reconnectPending.value = false;
  terminalInputQueue.reset();
  resetCommandMarker();
  connectCancelled.value = false;
  connectSucceeded.value = false;
  connectLog.push("info", t("connectCard.log.attempt", { attempt: openRetryAttempt + 1 }));
  // 强制替换已失效的会话时开始一份新的终端记录，不把历次登录欢迎信息
  // 和旧会话输出继续堆在当前缓冲区里。
  if (forceNew) {
    terminal?.clear();
    resetGutterTimestamps();
  }
  if (forceNew && session.value) await closeSession(false);
  createTerminal();
  // A retry is only worth it for fast failures (boot-restore races with
  // plugin activation). A real dial failure takes tens of seconds — retrying
  // those just turns one error into minutes of spinner.
  const attemptStarted = Date.now();
  const attemptTimeoutMs = openRetryAttempt === 0 ? 120_000 : 30_000;
  try {
    const requestedSessionId = randomUUID();
    activeTerminalSessionId = requestedSessionId;
    lastSequence = 0;
    pendingTerminalFrames.clear();
    replayNoProgress = 0;
    const info = await window.dbxPlugin.invoke<SessionInfo>("ssh/session/open", {
      connectionId: connectionId.value,
      workbenchId: workbenchId.value,
      requestedSessionId,
      ...sessionTransportOpenParams(transportReuseState),
      // spawn 即真实面板尺寸，理由同 local/terminal/start（fitTerminalDimensions）。
      ...fitTerminalDimensions(),
    }, { timeoutMs: attemptTimeoutMs });
    // 用户取消后在途 open 仍可能成功（invoke 无法中止）：立即关闭这个孤儿
    // 会话并提前返回——不置 connected、不补发 replay，卡片停在已取消态。
    // 工作台拆除（workbench/close 或卸载）同理：复制 tab 即开即关时 onClose
    // 里 session.value 还是 undefined、sidecar 的 close_workbench 也扫不到
    // 未注册的在途会话，成功返回即成孤儿并永久滞留批量目标注册表
    // （issue #217）。拆除中的 webview 日志不可见，静默关闭即可。
    if (connectCancelled.value || disposed) {
      void window.dbxPlugin.invoke("ssh/session/close", { sessionId: info.sessionId }).catch(() => undefined);
      if (!disposed) connectLog.push("warn", t("connectCard.log.orphanClosed"));
      return;
    }
    // The caller-provided id lets the binary listener accept first output before
    // the long-running open RPC resolves. The returned id remains authoritative.
    const requestedMatches = info.sessionId === requestedSessionId;
    markSessionTransportOpenSucceeded(transportReuseState, info.sessionId);
    activeTerminalSessionId = info.sessionId;
    session.value = info;
    directoryTrackingSupported.value = info.directoryTrackingSupported ?? true;
    if (!requestedMatches) {
      // Older sidecars ignore requestedSessionId, or the backend had to avoid a
      // collision. Discard frames captured under the speculative id and replay
      // the authoritative stream from its beginning.
      lastSequence = 0;
      pendingTerminalFrames.clear();
      replayNoProgress = 0;
    }
    connectSucceeded.value = true;
    hostReopenFailed = false;
    inactiveWaiting.value = false;
    connectLog.push("info", t("connectCard.log.connected", { seconds: ((Date.now() - attemptStarted) / 1000).toFixed(1) }));
    const replay = await window.dbxPlugin.invoke<ReplayResult>("ssh/terminal/replay", {
      sessionId: info.sessionId,
      afterSequence: requestedMatches ? lastSequence : 0,
    });
    if (!replay.complete) throw new Error(t("sessionUnrecoverable"));
    connectSucceeded.value = false;
    terminalState.value = "connected";
    await afterSessionConnected();
    // WKWebView（macOS 宿主）在"卡片遮盖 → 终端显示"过渡后可能漏一帧重绘，
    // 高亮装饰停留在过渡前状态直到首次交互（Mac 用户反馈"连接成功后 IP 高亮
    // 闪烁、点一下就好"）。状态落定为 connected 后下一帧主动全量刷新并重扫
    // 高亮，等价于那次点击；对 Chromium 是无害的一次多余重绘。
    window.requestAnimationFrame(() => {
      if (disposed || !terminal || terminalState.value !== "connected") return;
      terminal.refresh(0, terminal.rows - 1);
      rescanHighlightViewport();
    });
  } catch (cause) {
    if (disposed) return;
    connectSucceeded.value = false;
    // 用户已取消：不重试、不呈现错误，卡片停在已取消态等 Connect 重新发起。
    if (connectCancelled.value) return;
    // The selected source may close between opening the child workbench and
    // its first sidecar call. Downgrade once, explicitly, to a normal login;
    // subsequent failures follow the ordinary permanent-error policy.
    if (
      isDuplicatedTransportUnavailableError(cause)
      && fallbackToFreshTransport(transportReuseState)
    ) {
      connectLog.push("warn", t("connectCard.log.duplicateFallback"));
      await openSession(false, bootRestore, true);
      return;
    }
    const attemptMs = Date.now() - attemptStarted;
    // "Connection is not active"：sidecar 连接注册表还没有该连接。web 刷新后
    // 宿主进程不重启、不会重放 connection/connect（#202），boot 恢复与手动
    // 场景等价——首败都主动请求宿主按最新配置重开一次（幂等；webview 拿不到
    // 凭据，boot 态调用安全），成功后在有界窗口内轮询。宿主请求失败则立即
    // 呈现错误。认证 / host-key 拒绝是秒级永久错误，重试不可能自愈——跳过
    // 重试直接进 error 态，呈现 friendly 文案 + Reconnect 出口（P1-1）。
    // 决策细节见 connectRetry.ts。
    const inactive = isConnectionInactiveError(cause);
    // A live workbench can outlast its sidecar connection registration. Ask
    // the host to replay the vault-backed lifecycle once before polling for
    // the new registration. The webview never receives the credentials.
    if (inactive && openRetryAttempt === 0 && !hostReopenAttempted) {
      await requestHostReopenConnection();
    }
    // 预拨号面板的引导竞态：宿主在创建条目时已开始 connect，openSession 只
    // 是跑在了 connect 推送前面——用短间隔轮询等它落地，而不是 2s 退避梯子。
    const preconnect = bootRestore && panelSurface.value && hostContext.value.connectionPreconnected === true;
    const decision = decideConnectRetry({
      cause,
      attempt: openRetryAttempt,
      maxAttempts: OPEN_RETRY_MAX,
      attemptMs,
      inactive,
      bootRestore,
      preconnect,
      hostReopenFailed,
    });
    if (decision.kind === "retry") {
      openRetryAttempt = decision.attempt;
      // 只有手动入口的 inactive 轮询需要"请在侧边栏重开"提示；boot 恢复由宿主自动重放。
      inactiveWaiting.value = inactive && !bootRestore;
      terminalState.value = "connecting";
      connectLog.push("warn", t("connectCard.log.retry", { seconds: decision.delayMs / 1000 }));
      reconnectTimer.value = window.setTimeout(() => {
        if (!disposed) void openSession(false, bootRestore, true);
      }, decision.delayMs);
      return;
    }
    inactiveWaiting.value = false;
    terminalState.value = "error";
    activeTerminalSessionId = "";
    // 日志记录分类后的友好原因（与卡片错误行同源），未分类时保留原始错误串。
    const rawReason = cause instanceof Error ? cause.message : String(cause ?? "");
    const reasonKind = classifyConnectError(rawReason);
    connectLog.push("error", t("connectCard.log.failed", { reason: inactive ? t("connectionInactive") : reasonKind ? t(connectErrorKey(reasonKind)) : rawReason }));
    showError(inactive ? new Error(t("connectionInactive")) : cause, "terminal");
  }
}

async function attachSession(sessionId: string, retryReference: string = initialState().sessionId || "") {
  terminalState.value = "connecting";
  terminalInputQueue.reset();
  connectCancelled.value = false;
  // attach（tab 恢复）不播成功过渡动画，直接进终端。
  connectSucceeded.value = false;
  activeTerminalSessionId = sessionId;
  try {
    const info = await window.dbxPlugin.invoke<SessionInfo>("ssh/session/attach", {
      connectionId: connectionId.value,
      workbenchId: workbenchId.value,
      afterSequence: lastSequence,
    }, { timeoutMs: 15_000 });
    if (info.sessionId !== sessionId) throw new Error(t("errors.sessionChanged"));
    session.value = info;
    terminalState.value = "connected";
    reconnectPending.value = false;
    if (info.replay && !info.replay.complete) {
      terminalState.value = "error";
      terminalError.value = t("sessionUnrecoverable");
      return;
    }
    reconnectAttempt.value = 0;
    await afterSessionConnected();
  } catch (cause) {
    // 编辑连接后宿主会销毁旧会话；此时继续回附没有恢复对象，直接用最新配置
    // 创建新会话，而不是把 "No live SSH session" 当作终态错误展示。
    if (!disposed && isSessionGoneError(cause)) {
      reconnectAttempt.value = 0;
      reconnectPending.value = false;
      await requestHostReopenConnection();
      await openSession(true);
      return;
    }
    if (!shouldReattachTerminal({ disposed, state: terminalState.value, expectedSessionId: sessionId, currentSessionId: retryReference })) {
      terminalState.value = "error";
      reconnectPending.value = false;
      activeTerminalSessionId = "";
      showError(cause, "terminal");
      return;
    }
    const delay = terminalReconnectDelay(reconnectAttempt.value++);
    // Once the backoff ladder is exhausted, the stored session is gone for
    // good (e.g. the app was killed while the tab was open): re-attaching a
    // dead session id can never succeed, so fall back to a fresh open.
    if (reconnectAttempt.value > TERMINAL_RECONNECT_DELAYS.length) {
      reconnectAttempt.value = 0;
      reconnectPending.value = false;
      reconnectTimer.value = window.setTimeout(() => void openSession(true), delay);
      terminalError.value = t("reattachingTerminal");
      return;
    }
    reconnectNextAt.value = Date.now() + delay;
    reconnectDelayMs.value = delay;
    reconnectPending.value = true;
    reconnectTimer.value = window.setTimeout(() => void attachSession(sessionId), delay);
    terminalError.value = t("reattachingTerminal");
  }
}

// #248 连接自动启用已保存端口映射：会话建立后按当前连接的隧道预设逐条启动。
// 已在跑/端口冲突的预设跳过（与映射弹窗「启用所有已保存」同一判定语义）；
// 失败不阻断连接流——计数提示复用弹窗的 profilesStarted 文案，全失败时展示
// 首条错误；无预设时完全静默。
function normalizedForwardHost(value: string): string {
  return value.trim().replace(/^\[|\]$/g, "").toLowerCase() || "127.0.0.1";
}
function matchingRunningForward(profile: TunnelProfile, forwards: ReturnType<typeof parseForwards>) {
  return forwards.find((row) => row.state !== "stopped" && row.state !== "error"
    && row.kind === profile.kind && row.listenHost === normalizedForwardHost(profile.listenHost)
    && row.listenPort === Number(profile.listenPort)
    && (profile.kind === "dynamic" || (row.targetHost === normalizedForwardHost(profile.targetHost) && row.targetPort === Number(profile.targetPort))));
}
async function autoStartTunnelProfiles() {
  const cid = connectionId.value;
  const sid = session.value?.sessionId;
  if (!cid || !sid || localUiMode.value) return;
  const profiles = loadTunnelProfiles(cid);
  if (!profiles.length) return;
  try {
    const payload = await window.dbxPlugin.invoke<unknown>("ssh/forward/list", { connectionId: cid });
    const running = parseForwards(payload);
    let started = 0;
    let firstFailure = "";
    for (const profile of profiles) {
      if (matchingRunningForward(profile, running) || findForwardConflict(running, profile)) continue;
      try {
        await window.dbxPlugin.invoke("ssh/forward/start", forwardStartParams(profile, sid, false));
        started += 1;
      } catch (cause) {
        firstFailure ||= cause instanceof Error ? cause.message : String(cause);
      }
    }
    if (started) showNotice(t("forwards.profilesStarted", { count: started }));
    else if (firstFailure) showNotice(firstFailure);
  } catch {
    // forward/list 不可用（如旧 sidecar）：静默跳过自动启用。
  }
}

async function afterSessionConnected() {
  terminalError.value = "";
  terminal?.focus();
  scheduleFit();
  await writeWorkbenchState();
  if (followDirectory.value) await setDirectoryTracking(true);
  void autoStartTunnelProfiles();
  if (sftpAutoConnect.value) {
    void refreshSftpHomePath();
    // #209 自动首拉走安静失败模式：失败落面板内软提示条，不弹全局错误横幅
    // （服务端停在堡垒机列表等场景的失败对用户是噪音）。
    // 没有可信初始目录时一律回落服务器主目录：面板不再继承「上一次别的
    // 主机」的路径（跨主机串目录修复）。
    if (sftpInitialPathPending.value) {
      sftpInitialPathPending.value = false;
      await Promise.all([loadHomeQuiet().catch(() => loadDirectory("/", false, true)), restoreTransfers()]);
    } else {
      await Promise.all([loadDirectory(currentPath.value, false, true), restoreTransfers()]);
      // 面板当前目录可能已被删除/改名：首拉失败时再回落一次主目录，避免停在
      // 一条永远打不开的路径上（只在首次首拉发生，不参与后续手动导航）。
      if (sftpSoftError.value) await loadHomeQuiet().catch(() => undefined);
    }
    // 侧栏 tree tab 可见时补拉根节点（首连/重连后缓存仍为空的场景）。
    ensureSideTreeRoot();
  } else {
    // 自动连接已关：连接成功不碰 SFTP 子系统——列表首拉、主目录探测、侧栏
    // 树根都不发（服务端未开 SFTP 时不再每次连接弹错误横幅）；侧栏树展开/
    // 刷新与首次手动打开面板（sftpPaneOpen watch 惰性补载）时才连。
    await restoreTransfers();
  }
  // 「在外部编辑器中打开」菜单项的可用性依赖本机落盘能力，连接后即探测
  // （结果按工作台生命周期缓存，web/docker 为 false → 菜单项保持禁用）。
  void probeLocalCapabilities();
  // 远端 shell 历史导入(↑ history 面板内容对齐 shell history):异步拉取,
  // 不阻塞会话建立;失败静默(受限 shell/无历史文件时回落仅本会话采集)。
  const connectedSessionId = session.value?.sessionId;
  if (connectedSessionId) void loadRemoteShellHistory(connectedSessionId);
  // After an auto-reconnect succeeds, tell the user the session is back and
  // which working directory context it resumed with (pure-function chosen).
  if (reconnectWasPending.value) {
    reconnectWasPending.value = false;
    // #270 重连恢复原工作目录：新 shell 从 home 启动，把 cd 经输入队列写入
    // 新 PTY（与用户键入同通道，PTY 缓冲保证 shell 未就绪也不丢字）。cwd 取
    // 终端侧 terminalCwd（OSC 7/633/1337 上报，跨重连存活）——不再读 SFTP
    // 面板路径（那是另一条目录体系，跨主机串目录）。无 cwd（裸 sh 无 OSC 7）
    // 或含控制字符时 buildRestoreCwdCommand 返回 null，静默降级为现状行为。
    const restoredCwd = terminalCwd.value;
    const restoreCommand = restoredCwd ? buildRestoreCwdCommand(restoredCwd) : null;
    if (restoreCommand && connectedSessionId) terminalInputQueue.enqueue(connectedSessionId, new TextEncoder().encode(restoreCommand));
    const restored = describeReconnectRestoredNotice({ wasReconnecting: true, path: restoredCwd });
    // Dock panel surface：目录提示属 SFTP/目录跟随域，面板里不弹。
    if (restored && !panelSurface.value) showNotice(t(restored.key, restored.values));
  }
}

async function closeSession(updateStatus = true) {
  const sessionId = session.value?.sessionId;
  session.value = undefined;
  activeTerminalSessionId = "";
  clearAgentPrompts();
  agentRunning.value = undefined;
  // Closing mid-ZMODEM aborts the transfer silently instead of leaving the
  // busy overlay and the dead sentry attached to the workbench.
  cancelZmodemUpload();
  // trzsz 在途传输同样静默停止（死会话上的 sendToServer 会因无 sessionId 空转）。
  teardownTrzsz();
  pendingTerminalFrames.clear();
  if (terminalDrainHandle !== null) {
    // rAF 与 setTimeout 共用 number 句柄；挂起中的排水一并取消，避免卸载后
    // 触碰已清空的状态。
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(terminalDrainHandle);
    window.clearTimeout(terminalDrainHandle);
    terminalDrainHandle = null;
  }
  lastSequence = 0;
  // 新会话尚未收到任何输出：守卫时间戳归零，输入超时按真实失联处理。
  lastTerminalDataAt = 0;
  terminalInputQueue.reset();
  reconnectPending.value = false;
  resetCommandMarker();
  // 新会话的 SFTP 目录视为未加载：自动连接关闭时，重连后手动打开面板会重新补载。
  sftpListingLoaded.value = false;
  // #209：面板内软错误条（跟随/自动首拉失败态）不跨会话存留。
  sftpSoftError.value = null;
  // 外部编辑器监听挂在会话上：断开前先停掉（后端 ssh/session/close 兜底）。
  // M15 多文件：清空整个 watch 注册表与逐文件确认队列。
  if (sessionId) {
    void window.dbxPlugin.invoke("watch/stop-all", { sessionId }).catch(() => undefined);
    activeExternalWatches.value = {};
    watchModifiedQueue.value = [];
  }
  if (sessionId) await window.dbxPlugin.invoke("ssh/session/close", { sessionId }).catch(() => undefined);
  if (updateStatus) {
    terminalState.value = "disconnected";
    terminalError.value = t("disconnected");
  }
  persistState();
}

// —— 本地终端生命周期 ——
// 退出态统一入口：exitCode 为 null 表示 sidecar 未上报（进程被杀/会话已回收），
// 覆盖层对 null 只显示"已退出"，有值时显示退出码。

async function startLocalTerminal(
  shellOverride?: string,
  connection?: { cwd?: string; env?: Array<{ name: string; value: string }> },
) {
  if (localState.value === "starting" || isLocalMode.value) return;
  localState.value = "starting";
  // 本地模式与 SFTP 分栏/批量栏互斥（对齐 RDP 进入会话前的收口惯例 4348）：
  // 按钮层的 !localUiMode 门控只藏入口、不收已开的面板——SSH 工作台带分栏切
  // 本地、或恢复态 tab 从布局镜像水合出 sftpPaneOpen=true，都会留下对着空
  // 会话的幽灵分栏。persistState 由既有 watch 带上。
  if (sftpPaneOpen.value) sftpPaneOpen.value = false;
  if (batchBarOpen.value) batchBarOpen.value = false;
  try {
    const info = await window.dbxPlugin.invoke<{ sessionId: string; shell: string }>("local/terminal/start", {
      workbenchId: workbenchId.value,
      // spawn 尺寸必须等于面板稳定后的尺寸（单靠 fitTerminalDimensions 不够——
      // dock「+」新 tab 此时可能还没布局完，fit 回落 80×24，稍后的真实 fit 是
      // 一次跨几何 resize，ConPTY 整屏重绘＝提示符/横幅渲染两遍）。
      ...(await settledTerminalDimensions()),
      // ConPTY 以 PSEUDOCONSOLE_INHERIT_CURSOR 创建，开场 CSI 6n 问的是
      // 「终端光标在哪」，子进程从该位置开始输出——必须回真实光标位置；
      // 回视口尺寸等于宣称光标在最后一行，横幅会被从底部重画（顶部孤字/
      // 双提示符的来源）。
      ...terminalCursorPosition(),
      // Shell precedence: explicit dock choice > user preference > auto-detection.
      ...(shellOverride?.trim() ? { shell: shellOverride.trim() } : localShellPref.value ? { shell: localShellPref.value } : {}),
      ...(localShellIntegrationPref.value ? {} : { shellIntegration: false }),
      // cwd 优先级：重开继承上次跟踪目录 > 连接表单启动目录 > 偏好启动目录
      // > 不传（家目录）。目录可能已被删，sidecar 会回落家目录。
      ...(localLastCwd.value
        ? { cwd: localLastCwd.value }
        : connection?.cwd
          ? { cwd: connection.cwd }
          : localShellCwdPref.value
            ? { cwd: localShellCwdPref.value }
            : {}),
      // 环境变量：偏好与连接表单合并（同名时连接表单覆盖），sidecar 侧还有
      // 一道同规则净化兜底。
      ...(() => {
        const pairs = [...localShellEnvClean.value, ...(connection?.env ?? [])];
        return pairs.length ? { env: Object.fromEntries(pairs.map((pair) => [pair.name, pair.value])) } : {};
      })(),
      // spawn 是快路径，但宿主桥丢响应时 promise 永久 pending＝纯黑屏；
      // 与同文件其他交互调用一致地给超时，失败落入 catch 走 showError。
    }, { timeoutMs: 10_000 });
    if (disposed) {
      void window.dbxPlugin.invoke("local/session/close", { sessionId: info.sessionId }, { timeoutMs: 10_000 }).catch(() => undefined);
      return;
    }
    localSession.value = { sessionId: info.sessionId, shell: info.shell };
    localState.value = "running";
    // The restored shell ends here: the session was explicitly restarted.
    localShellRestored.value = false;
    localExitCode.value = null;
    localLastSequence.value = 0;
    localPendingFrames.clear();
    localReplayNoProgress.value = 0;
    resetCommandMarker();
    await nextTick();
    scheduleFit();
    terminal?.focus();
  } catch (cause) {
    localState.value = "exited";
    showError(cause, "terminal");
  }
}

async function closeLocalTerminal() {
  const sessionId = localSession.value?.sessionId;
  localSession.value = null;
  localState.value = "exited";
  localPendingFrames.clear();
  localOpenConfirmOpen.value = false;
  sessionMenuOpen.value = false;
  sessionMenuShellOpen.value = false;
  sessionMenuShellPickOpen.value = false;
  if (!sessionId) return;
  await window.dbxPlugin.invoke("local/session/close", { sessionId }, { timeoutMs: 10_000 }).catch(() => undefined);
  terminal?.focus();
}

// —— Telnet 会话生命周期（P2-3，与本地终端同款互斥与补发机制）——
// 退出态统一入口：error 为 null 表示 sidecar 未带原因（会话已被回收），
// 非空时在退出覆盖层展示（连接失败/对端断开）。

async function startTelnetSession(options: TelnetConnectOptions): Promise<boolean> {
  // 同一终端视图互斥：残留的 closed 会话先清场再开新连接。
  if (telnetSession.value && telnetState.value !== "closed") await closeTelnetSession();
  // 自动登录两种形态互斥：声明式（提示正则 + 凭据，sidecar 落内置默认正则）
  // 优先；否则走 Expect 规则 + 密文槽。凭据只进 start 载荷与发送计划，
  // sidecar 侧不落日志/事件。
  const autoLogin = options.declarative
    ? { declarative: options.declarative }
    : options.rules
      ? {
          rules: options.rules,
          secrets: [options.secret1 ?? "", options.secret2 ?? ""],
        }
      : undefined;
  try {
    const info = await window.dbxPlugin.invoke<{ sessionId: string; host: string; port: number }>("telnet/start", {
      connectionId: connectionId.value || undefined,
      workbenchId: workbenchId.value,
      host: options.host,
      port: options.port,
      runtimeHost: runtimeEndpoint.value.host || options.host,
      runtimePort: runtimeEndpoint.value.port || options.port,
      enterMode: options.enterMode,
      backspaceMode: options.backspaceMode,
      ...fitTerminalDimensions(),
      ...(autoLogin ? { autoLogin } : {}),
    });
    if (disposed) {
      void window.dbxPlugin.invoke("telnet/close", { sessionId: info.sessionId }).catch(() => undefined);
      return false;
    }
    telnetSession.value = { sessionId: info.sessionId, host: info.host, port: info.port };
    telnetState.value = "connecting";
    telnetError.value = "";
    telnetLastSequence.value = 0;
    telnetPendingFrames.clear();
    telnetReplayNoProgress.value = 0;
    await nextTick();
    scheduleFit();
    terminal?.focus();
    return true;
  } catch (cause) {
    showError(cause, "terminal");
    return false;
  }
}

async function closeTelnetSession() {
  const sessionId = telnetSession.value?.sessionId;
  telnetSession.value = null;
  telnetState.value = "idle";
  telnetError.value = "";
  telnetPendingFrames.clear();
  if (!sessionId) return;
  await window.dbxPlugin.invoke("telnet/close", { sessionId }).catch(() => undefined);
  terminal?.focus();
}

// —— VNC 会话生命周期（nyaterm-parity P2 2d，与 Telnet 同款互斥展示）——
// 画面走 VncSurface 画布；帧/输入/剪贴板各走独立通道。退出覆盖层展示
// sidecar 带回的原因文本（认证失败/服务端强制 Tight 等）。
function markVncClosed(error: string | null) {
  if (!vncSession.value || vncState.value === "closed") return;
  vncState.value = "closed";
  if (error !== null) vncError.value = error;
}

async function startVncSession(options: VncConnectOptions): Promise<boolean> {
  // 同一终端视图互斥：残留的 closed 会话先清场再开新连接。
  if (vncSession.value && vncState.value !== "closed") await closeVncSession();
  try {
    const info = await window.dbxPlugin.invoke<{ sessionId: string; host: string; port: number }>("vnc/start", {
      connectionId: connectionId.value || undefined,
      workbenchId: workbenchId.value,
      host: options.host,
      port: options.port,
      runtimeHost: runtimeEndpoint.value.host || options.host,
      runtimePort: runtimeEndpoint.value.port || options.port,
      scaleMode: options.scaleMode,
      ...(options.password ? { password: options.password } : {}),
    });
    if (disposed) {
      void window.dbxPlugin.invoke("vnc/close", { sessionId: info.sessionId }).catch(() => undefined);
      return false;
    }
    vncSession.value = { sessionId: info.sessionId, host: info.host, port: info.port };
    vncScaleMode.value = options.scaleMode;
    vncState.value = "connecting";
    vncError.value = "";
    vncSurface.value?.reset();
    await nextTick();
    vncSurface.value?.$el?.querySelector("canvas")?.focus();
    return true;
  } catch (cause) {
    showError(cause, "terminal");
    return false;
  }
}

// —— 连接驱动的会话启动（对标 Tabby profile 打开）：非 SSH 连接从宿主
// 连接表单直启各自会话；参数 = 连接 host/port + 上次使用记忆的偏好。
// 凭据不随连接持久化，需要自动登录/VNC 密码时从工具栏弹窗进入；直启
// 失败回落弹窗（预填 host/port，可改后重试）。
async function startTelnetFromConnection(): Promise<boolean> {
  const conn = connection.value;
  if (!conn.host) return false;
  const last = loadLastConnectParams<TelnetConnectOptions>("telnet-connect-last");
  return startTelnetSession({
    host: conn.host,
    port: conn.port && conn.port > 0 ? conn.port : 23,
    enterMode: last.enterMode === "cr" || last.enterMode === "lf" ? last.enterMode : "crlf",
    backspaceMode: last.backspaceMode === "ctrl_h" ? "ctrl_h" : "del",
  });
}

async function startVncFromConnection(): Promise<boolean> {
  const conn = connection.value;
  if (!conn.host) return false;
  const last = loadLastConnectParams<VncConnectOptions>("vnc-connect-last");
  return startVncSession({
    host: conn.host,
    port: conn.port && conn.port > 0 ? conn.port : 5900,
    scaleMode: last.scaleMode === "stretch" || last.scaleMode === "actual" ? last.scaleMode : "fit",
  });
}

// M32-B：串口连接路由——从连接 config 组装 SerialConnectOptions。设备路径
// 是唯一硬前提（其余参数有 sidecar 默认值）；startSerialSession 内部吞错并
// 落 showError，成功与否以 serialSession 挂载为准。
async function startSerialFromConnection(stored: StoredSerialConfig | undefined = storedSerialConfig.value): Promise<boolean> {
  const conn = connection.value;
  const portName = stored?.portName || conn.serialPort;
  if (!portName) return false;
  await startSerialSession({
    portName,
    baudRate: stored?.baudRate ?? conn.serialBaud ?? DEFAULT_SERIAL_BAUD,
    dataBits: stored?.dataBits ?? conn.serialDataBits ?? "8",
    parity: stored?.parity ?? conn.serialParity ?? "none",
    stopBits: stored?.stopBits ?? conn.serialStopBits ?? "1",
    backspaceMode: stored?.backspaceMode ?? conn.serialBackspace ?? "del",
  });
  return serialSession.value !== null;
}

// M32-B：RDP 连接路由——host/port 走连接绑定字段，domain/分辨率/证书策略/
// 剪贴板走 rdp_* config 字段；凭据（密码）不在连接配置内，由 RDP 会话自身的
// NLA/证书提示流兜底。失败回落 RdpConnectDialog（上次参数预填）。
async function startRdpFromConnection(): Promise<boolean> {
  const conn = connection.value;
  if (!conn.host) return false;
  // RDP 连接不渲染 SFTP 面板/分栏/批量发送栏：若同 tab 之前是 SSH 会话残留
  // 的开启态，进入 RDP 会话前收掉，避免隐藏门控下的幽灵分栏占位。
  if (sftpPaneOpen.value) sftpPaneOpen.value = false;
  if (batchBarOpen.value) batchBarOpen.value = false;
  return startRdpSession({
    host: conn.host,
    port: conn.port && conn.port > 0 ? conn.port : 3389,
    username: conn.username || "",
    // 尺寸优先级（P0-2）：workbenchState 里用户会话内选择的尺寸 > 连接表单
    // rdp_resolution > 默认 1280x800。
    width: rdpPersistedSize.value?.width ?? conn.rdpWidth ?? 1280,
    height: rdpPersistedSize.value?.height ?? conn.rdpHeight ?? 800,
    certificatePolicy: conn.rdpCertificatePolicy ?? "prompt",
    clipboard: conn.rdpClipboard ?? true,
    scaleMode: "fit",
    ...(conn.rdpDomain ? { domain: conn.rdpDomain } : {}),
  });
}

async function closeVncSession() {
  const sessionId = vncSession.value?.sessionId;
  vncSession.value = null;
  vncState.value = "idle";
  vncError.value = "";
  if (!sessionId) return;
  await window.dbxPlugin.invoke("vnc/close", { sessionId }).catch(() => undefined);
  terminal?.focus();
}

function sendVncInput(event: VncInputEvent) {
  const sessionId = vncSession.value?.sessionId;
  if (!sessionId) return;
  void window.dbxPlugin.invoke("vnc/input", { sessionId, ...event }).catch(() => undefined);
}

// issue #264：Windows Server 登录界面要按 Ctrl+Alt+Del 解锁，但本机 webview
// 把该组合键拦在插件之外（VncSurface 对 ctrl/meta 组合一律不转发）。SAS 只能
// 显式按键序列发送；逐条 await 保证 sidecar mpsc 里的按下/释放顺序不被打乱。
async function sendVncCtrlAltDel() {
  const sessionId = vncSession.value?.sessionId;
  if (!sessionId) return;
  for (const event of buildCtrlAltDelKeyEvents()) {
    await window.dbxPlugin.invoke("vnc/input", { sessionId, ...event }).catch(() => undefined);
  }
}

function sendVncClipboard(text: string) {
  const sessionId = vncSession.value?.sessionId;
  if (!sessionId || !text) return;
  rememberOutboundVncClipboard(text);
  void window.dbxPlugin.invoke("vnc/set-clipboard", { sessionId, text }).catch(() => undefined);
  showNotice(t("vnc.clipboardSent"));
}

// —— RDP 会话生命周期（nyaterm-parity P3-4，与 VNC 同款互斥展示）——
// 画面走 RdpSurface 画布；帧/输入/剪贴板/指针各走独立通道，断线重连由
// sidecar 退避梯子驱动（reconnecting 态展示进度），graceful close/终态错误
// 落退出覆盖层（带 errorKind 友好文案 + 手动 rdp/reconnect 出口）。

/** 退出覆盖层主文案：errorKind 友好化（raw error 作细节行展示）。 */
const rdpClosedTitle = computed(() => {
  const kind = rdpErrorKindKey(rdpState.value.errorKind);
  return kind ? t(`rdp.error.${kind}`) : t("rdp.closed");
});


// —— 串口会话生命周期（P3，与 Telnet 同款互斥展示；无 replay，掉帧仅按
// pending 上限清空兜底）——
// 退出态统一入口：error 为 null 表示 sidecar 未带原因（主动关闭），
// 非空时在退出覆盖层展示（读线程 IO 失败/设备拔线）。

async function startSerialSession(options: SerialConnectOptions) {
  // 同一终端视图互斥：残留的 closed 会话先清场再开新连接。
  if (serialSession.value && serialState.value !== "closed") await closeSerialSession();
  try {
    // 线上字段为 snake_case：SerialStartRequest 未启用 camelCase rename；
    // 响应则由 sidecar 手拼 json!，sessionId/port/baudRate 为 camelCase，
    // binaryInput 为 B1 能力字段（旧 sidecar 缺失 → JSON 兼容路径）。
    const info = await window.dbxPlugin.invoke<{ sessionId: string; port: string; baudRate: number; binaryInput?: boolean }>("serial/start", {
      workbenchId: workbenchId.value,
      port_name: options.portName,
      baud_rate: options.baudRate,
      data_bits: options.dataBits,
      parity: options.parity,
      stop_bits: options.stopBits,
      backspace_mode: options.backspaceMode,
    });
    if (disposed) {
      void window.dbxPlugin.invoke("serial/close", { sessionId: info.sessionId }).catch(() => undefined);
      return;
    }
    serialSession.value = { sessionId: info.sessionId, port: info.port, baudRate: info.baudRate };
    serialState.value = "running";
    serialError.value = "";
    serialLastSequence.value = 0;
    serialPendingFrames.clear();
    serialUnknownStreamFrames.value = 0;
    // 能力探测降级（设计稿 §2）：未声明 binaryInput 的 sidecar 走 JSON
    // serial/write；通道报错时再一次性降级（send 回调）。
    serialBinaryInput.value = supportsBinaryInput(info);
    serialInputQueue.reset();
    // 从 A4 恢复外壳 tab 直接起串口时清掉外壳态，退出覆盖层随即让位。
    localShellRestored.value = false;
    await nextTick();
    scheduleFit();
    terminal?.focus();
  } catch (cause) {
    showError(cause, "terminal");
  }
}

async function closeSerialSession() {
  const sessionId = serialSession.value?.sessionId;
  serialSession.value = null;
  serialState.value = "idle";
  serialError.value = "";
  serialPendingFrames.clear();
  serialUnknownStreamFrames.value = 0;
  serialBinaryInput.value = true;
  serialInputQueue.reset();
  // 上传挂在会话上：随会话关闭一并终止（sidecar cancel 幂等）。
  if (serialUpload.value.phase !== "idle") {
    serialUploadAbortRequested = true;
    if (sessionId) void window.dbxPlugin.invoke("serial/upload/cancel", { sessionId }).catch(() => undefined);
    serialUpload.value = initialSerialUploadState();
  }
  if (!sessionId) return;
  await window.dbxPlugin.invoke("serial/close", { sessionId }).catch(() => undefined);
  terminal?.focus();
}

// —— 串口文件上传（NyaTerm 对齐 P0-3）——————————————————————————
// 起点：SerialUploadDialog 选好文件/协议；文件字节经 File API 分块
// （≤64KiB）送入 sidecar，协议时序完全由 sidecar 引擎驱动。
async function startSerialUpload(request: { file: File; protocol: SerialUploadProtocol }) {
  const sessionId = serialSession.value?.sessionId;
  if (!sessionId || serialUploadBusy.value) return;
  serialUploadAbortRequested = false;
  serialUpload.value = {
    phase: "running",
    fileName: request.file.name,
    protocol: request.protocol,
    sent: 0,
    total: request.file.size,
    reason: "",
  };
  try {
    await streamSerialUploadFile(request.file, {
      sessionId,
      protocol: request.protocol,
      fileName: request.file.name,
      bridge: window.dbxPlugin,
      readChunk: async (start, end) => new Uint8Array(await request.file.slice(start, end).arrayBuffer()),
      shouldAbort: () => serialUploadAbortRequested,
    });
  } catch (cause) {
    if ((cause as Error)?.message === "tooLarge") {
      showError(t("serial.upload.tooLarge"), "terminal");
    } else {
      showError(cause, "terminal");
    }
    serialUpload.value = { ...initialSerialUploadState(), phase: "failed", reason: String((cause as Error)?.message ?? cause) };
  }
}

// overlay 上的取消：中断本地送数并让 sidecar 发协议取消序列（X/Y: CAN×8，
// Z: ZDLE×5+BS×5），引擎落 Failed 事件后由 progress 归并到 overlay。
function cancelSerialUpload() {
  if (!serialUploadBusy.value) return;
  const sessionId = serialSession.value?.sessionId;
  serialUploadAbortRequested = true;
  if (sessionId) void window.dbxPlugin.invoke("serial/upload/cancel", { sessionId }).catch(() => undefined);
  serialUpload.value = { ...serialUpload.value, phase: "failed", reason: "cancelled" };
}

// HOST_PLUGIN_UI_SPEC §8.3/§7.4 workbench/close 两段式关闭：宿主拆除 panel/tab webview
// 前先通知本 workbench 释放自己的 sidecar scope（PTY 会话），避免孤儿 PTY 活到 sidecar
// 退出。特 性探测：旧宿主不发 workbench/close，也无此 API。置 disposed 拦住在途的
// 异步启动流程（startLocalTerminal 会据此回收刚开的会话）。
// 桥未注入（宿主激活/握手失败）时 dbxPlugin 可能整个缺失：可选链全链兜底，
// 否则 setup 直接抛 TypeError 变成永久白屏（现场见 beta.2.1/2.2）。
if (window.dbxPlugin?.workbench?.onClose) {
  window.dbxPlugin.workbench.onClose(async () => {
    disposed = true;
    // 只枚举本工作台自有会话（workbenchCloseTargets 契约）：同连接其他 tab、
    // 底部 dock 终端等兄弟工作台的会话不在列表里，关闭本 tab 绝不波及它们。
    // 连接级清场（connection/disconnect）是宿主生命周期语义，插件不代劳。
    const ownedSessions = workbenchCloseTargets([
      ["local/session/close", localSession.value?.sessionId],
      ["ssh/session/close", session.value?.sessionId],
      ["telnet/close", telnetSession.value?.sessionId],
      ["serial/close", serialSession.value?.sessionId],
      ["vnc/close", vncSession.value?.sessionId],
      ["rdp/close", rdpSession.value?.sessionId],
    ]);
    await Promise.allSettled(ownedSessions.map(([method, sessionId]) => window.dbxPlugin.notify(method, { sessionId })));
    localSession.value = null;
    session.value = undefined;
    telnetSession.value = null;
    serialSession.value = null;
    vncSession.value = null;
    rdpSession.value = null;
    rdpDesktopSize.value = null;
    rdpClipboardChunks.clear();
  });
}

// "Close" on a restored shell: there is no session to close — fall into the same disconnected state as an SSH restored tab
// (no connection replay, spec §7.6) and the exit overlay steps aside.
function dismissRestoredLocalShell() {
  localShellRestored.value = false;
  localState.value = "exited";
  terminalState.value = "disconnected";
  terminalError.value = t("restartDisconnected");
}

// Toolbar local-terminal button: running -> close; restored shell -> reopen directly (nothing to close, skipping
// SSH confirm flow); serial/telnet mode -> close that session; an SSH state walks the existing confirm flow.
function toggleLocalTerminal() {
  if (isRdpMode.value) {
    void closeRdpSession();
    return;
  }
  if (isVncMode.value) {
    void closeVncSession();
    return;
  }
  if (isSerialMode.value) {
    void closeSerialSession();
    return;
  }
  if (isTelnetMode.value) {
    void closeTelnetSession();
    return;
  }
  if (localShellRestored.value) {
    void restartLocalTerminal();
    return;
  }
  if (isLocalMode.value) {
    void closeLocalTerminal();
    return;
  }
  requestLocalTerminal();
}

// 右键菜单"重跑最近命令"：把命令写入本地 PTY（危险命令复用粘贴确认），
// 补回车立即执行；多行命令归一为回车分隔。
async function rerunLocalCommand(command: string) {
  if (!localSession.value) return;
  const payload = command.replace(/\r\n|\r|\n/g, "\r") + "\r";
  trackPendingInput(payload);
  // 仿键入：回车要立刻执行，不套 2004 包裹（包裹会让远端把回车当粘贴内容）。
  await sendConfirmedPaste(payload, { imitativeTyping: true });
}

async function restartLocalTerminal(shellOverride?: string) {
  await closeLocalTerminal();
  await startLocalTerminal(shellOverride);
}

// 一次性 shell override 的确认挂起：requestLocalTerminal 在 SSH 在连时先走
// 确认弹窗，所选 shell 存这里；确认/取消两路各自消费/清空（watch 兜底）。
let pendingLocalShellOverride = "";

// SSH 会话在连/连接中/重连中时先经确认关闭（本地模式与 SSH 会话互斥展示，
// connecting 途中放行会让在途 ssh/session/open 成功后与本地会话抢同一终端
// 视图），再开本地终端。
function requestLocalTerminal(shellOverride?: string) {
  // 串口/Telnet/VNC/RDP 会话占用终端视图时不开本地终端（互斥展示）。
  if (isSerialMode.value || isTelnetMode.value || isVncMode.value || isRdpMode.value) return;
  if (isLocalMode.value || localState.value === "starting") return;
  if (session.value || reconnectPending.value || terminalState.value === "connecting") {
    pendingLocalShellOverride = shellOverride ?? "";
    localOpenConfirmOpen.value = true;
    return;
  }
  void startLocalTerminal(shellOverride);
}

async function confirmLocalTerminal() {
  localOpenConfirmOpen.value = false;
  const shellOverride = pendingLocalShellOverride || undefined;
  pendingLocalShellOverride = "";
  await closeSession();
  await startLocalTerminal(shellOverride);
}

// 确认弹窗取消（按钮/X/外点/Esc 多路）统一清掉挂起的 override，避免残留到
// 下一次无 override 的确认；confirm 路径在本行同步消费后才会触发本 watch。
watch(localOpenConfirmOpen, (open) => {
  if (!open) pendingLocalShellOverride = "";
});

// 会话菜单「选择 Shell 打开」：一次性 override（dock per-shell 语义），不动
// localShell 默认偏好。已在本地模式（运行中或恢复态）= 换 shell 重启；SSH 在
// 连时走既有确认流（override 经 pendingLocalShellOverride 透传）。
function pickLocalShell(program?: string) {
  sessionMenuOpen.value = false;
  sessionMenuShellPickOpen.value = false;
  if (localShellRestored.value || isLocalMode.value) {
    void restartLocalTerminal(program);
    return;
  }
  requestLocalTerminal(program);
}

// 下拉内切到 shell 选择视图：同弹层视图切换，菜单不关，顺带懒加载 shell 列表。
function openSessionShellPick() {
  sessionMenuShellPickOpen.value = true;
  void openLocalShellPrefs();
}

// —— shell 选择器：多平台 shell 发现 + 偏好（VS Code terminal profiles 简化版）——
// 发现清单两个入口（设置菜单 / dock「+」面板菜单）共用；失败静默降级为仅
// 自动探测入口，loading 守卫防重入。
async function loadLocalShells() {
  if (localShellsLoading.value || localShells.value.length) return;
  localShellsLoading.value = true;
  try {
    const result = await window.dbxPlugin.invoke<{ shells: typeof localShells.value }>("local/shells/list", {}, { timeoutMs: 10_000 });
    localShells.value = result.shells || [];
  } catch {
    // 旧 sidecar 无发现方法：菜单退化为仅注入开关（start 仍走自动探测）。
  } finally {
    localShellsLoading.value = false;
  }
}

async function openLocalShellPrefs() {
  await loadLocalShells();
}

// Dock panel "+": opens another dock entry with the selected shell type via the bridge openWorkbench
// (the host owns the surface: inside a panel webview -> a new dock entry; inside a tab -> a new tab).
const localShellSurfaceOpen = ref(false);
// host.listConnections (PR-A4 generic extension point): a read-only, secret-free list of the plugin's own connections,
// for in-panel connection switching; hosts without it degrade to a hidden connection section.
const dockConnections = ref<Array<{ id: string; name: string; providerId: string; connectionType?: string; readOnly?: boolean }>>([]);
async function openLocalShellSurfaceMenu() {
  localShellSurfaceOpen.value = true;
  await loadLocalShells();
  try {
    // 宿主 dispatch 返回裸数组（PluginConnectionSummary[]）；兼容旧包裹形状。
    // （包裹形状曾让真机 dock 连接列表恒空——与监控面板同款 wire 误设。）
    const listed = await window.dbxPlugin.request<Array<{ id: string; name: string; providerId: string; connectionType?: string; readOnly?: boolean }> | { connections?: Array<{ id: string; name: string; providerId: string; connectionType?: string; readOnly?: boolean }> }>("host.listConnections");
    const rawRows = Array.isArray(listed) ? listed : (listed?.connections ?? []);
    dockConnections.value = rawRows;
  } catch {
    // Legacy hosts without the listConnections extension point: the connection section stays hidden.
    dockConnections.value = [];
  }
}
function openConnectionSurface(connection: (typeof dockConnections.value)[number]) {
  localShellSurfaceOpen.value = false;
  void window.dbxPlugin.openWorkbench?.(
    "io.dbx.ssh.workbench",
    {
      connectionId: connection.id,
      providerId: connection.providerId,
      connectionType: connection.connectionType,
      connection: { id: connection.id, name: connection.name, readOnly: connection.readOnly === true },
    },
    { forceNew: true },
  );
}
function openLocalShellSurface(program?: string) {
  localShellSurfaceOpen.value = false;
  void window.dbxPlugin.openWorkbench?.(
    "io.dbx.ssh.workbench",
    { plugin: { mode: "local-terminal", ...(program ? { shell: program } : {}) } },
    { forceNew: true },
  );
}

async function setLocalShellPref(program: string) {
  localShellPref.value = program;
  try {
    await window.dbxPlugin.invoke("local/preferences/set", { localShell: program });
  } catch {
    // 旧 sidecar：会话内存态兜底。
  }
}

async function setLocalShellIntegrationPref(enabled: boolean) {
  localShellIntegrationPref.value = enabled;
  try {
    await window.dbxPlugin.invoke("local/preferences/set", { localShellIntegration: enabled });
  } catch {
    // 旧 sidecar：会话内存态兜底。
  }
}

// 启动目录：空串 = 恢复默认（家目录）；sidecar 在 start 时校验现存目录。
async function setLocalShellCwd(dir: string) {
  localShellCwdPref.value = dir.trim();
  try {
    await window.dbxPlugin.invoke("local/preferences/set", { localShellCwd: localShellCwdPref.value });
  } catch {
    // 旧 sidecar：会话内存态兜底。
  }
}

// 环境变量：持久化取净化副本（未填名的草稿行不落库，保留在 UI 里继续编辑）；
// 名字重复时后者覆盖前者（与 start 载荷的 map 语义一致）。
async function setLocalShellEnv() {
  try {
    await window.dbxPlugin.invoke("local/preferences/set", { localShellEnv: localShellEnvClean.value });
  } catch {
    // 旧 sidecar：会话内存态兜底。
  }
}

function addLocalShellEnvRow() {
  localShellEnvPref.value = [...localShellEnvPref.value, { name: "", value: "" }];
}

function removeLocalShellEnvRow(index: number) {
  localShellEnvPref.value = localShellEnvPref.value.filter((_, i) => i !== index);
  void setLocalShellEnv();
}

// P0.2 self-open: opens a separate connectionless local-terminal tab through the host openWorkbench bridge.
// A4 target contract (spec §4/§11): the plugin payload lives only in context.plugin and the instance identity
// (workbenchId) is generated by the host — when a legacy host omits it, the workbenchId fallback covers it.
// The menu item is hidden on hosts without this bridge.
const canOpenLocalTab = computed(() => Boolean(window.dbxPlugin?.openWorkbench));

async function openLocalTerminalTab() {
  const api = window.dbxPlugin;
  if (!api.openWorkbench) return;
  await api.openWorkbench(
    "io.dbx.ssh.workbench",
    { plugin: { mode: "local-terminal" } },
    { forceNew: true },
  );
}

// webview 重建后接回 sidecar 里仍活着的本地 shell（workbench/close 才回收）。
async function reattachLocalSession(): Promise<boolean> {
  try {
    const result = await window.dbxPlugin.invoke<{ sessions?: Array<{ sessionId: string; workbenchId: string; shell: string }> }>(
      "local/session/list",
      {},
      { timeoutMs: 10_000 },
    );
    const match = (result?.sessions || []).find((session) => session.workbenchId === workbenchId.value);
    if (!match) return false;
    localSession.value = { sessionId: match.sessionId, shell: match.shell };
    localState.value = "running";
    localExitCode.value = null;
    localLastSequence.value = 0;
    localPendingFrames.clear();
    // 回放走统一补发路径（requestLocalReplay，自带超时与 resync）：环形缓冲
    // 淘汰过帧的活会话（累计输出 > 2MiB 必然发生）接回尾部继续，而不是被
    // !complete 误判成已退出——shell 在 sidecar 里还活着。
    requestLocalReplay(0, null);
    await nextTick();
    scheduleFit();
    return true;
  } catch {
    return false;
  }
}

// 手动重连前请宿主按当前最新配置重开连接：连接在侧边栏被编辑（如改密码）后，
// 宿主会摘掉 connected 标记且不回推插件，sidecar 里存的凭据就此过期——不先
// 重开的话 openSession 只会拿旧凭据反复失败。宿主以打开连接的同款流程重新
// 下发配置（含 vault 里的最新凭据）。失败记录下来，避免后续对空连接表
// 反复发起 ssh/session/open；旧宿主仍可在连接表已有记录时继续拨号。
let hostReopenFailed = false;
async function requestHostReopenConnection(): Promise<boolean> {
  if (!connectionId.value) return false;
  const restored = await reopenHostConnection(window.dbxPlugin, connectionId.value);
  hostReopenFailed = !restored;
  return restored;
}

// 新建会话（同连接再开一个 tab）：context 复制当前一份并换发新 workbenchId——
// 后端按 workbenchId 开独立 PTY（#41 会话隔离），多个 tab 互不干扰、boot 恢复
// 各回各的会话。克隆的 workbenchState 摘掉 sessionId/terminalSequence，避免新
// tab 尝试回附旧会话。forceNew 让宿主跳过"同 connectionId 复用已有 tab"的查重
// （桥路径不传 connectionId，按钮开的 tab 会互相查重，导致只能多开一个）；
// 旧宿主忽略第三参，退化为原查重行为。connectionId 显式写入 context：宿主的
// 重推凭据（reinit re-push）与 hostContext 合并都键在 context.connectionId 上，
// 不能依赖宿主已把它合进 context（旧宿主没有那层合并）。
function sessionTabContext(reuseAuthenticatedTransport: boolean, spawnCommand?: string): Record<string, unknown> {
  const context: Record<string, unknown> = {
    // 分屏组载荷是一次性的（监控面板「分屏打开」）：新 tab 不得再开一遍整组连接。
    ...stripSplitConnections(hostContext.value),
    connectionId: connectionId.value,
    workbenchId: randomUUID(),
    reuseAuthenticatedTransport,
    reuseAuthenticatedSessionId: reuseAuthenticatedTransport ? session.value?.sessionId : undefined,
    // WT-4（WezTerm spawn 对标）：命令会话的一次性打开参数。非宿主保留
    // 字段，随 context 原样透传给新工作台，由 sessionTransportReuse 状态
    // 消费；契约见 docs/PROTOCOL.zh-CN.md「同 transport 命令会话」。
    spawnCommand: spawnCommand?.trim() || undefined,
  };
  const persisted = context.workbenchState;
  if (persisted && typeof persisted === "object") {
    const { sessionId: _sessionId, terminalSequence: _terminalSequence, ...rest } = persisted as Record<string, unknown>;
    context.workbenchState = rest;
  }
  return context;
}

function openNewSessionTab() {
  const api = window.dbxPlugin;
  if (!api.openWorkbench || !connectionId.value) return;
  // target: "tab"：面板表面（dock iframe）调用时显式指定主工作台 tab 落点；
  // tab 表面调用本就落 tab，旧宿主忽略该选项回落面板条目（可选降级）。
  void api.openWorkbench("io.dbx.ssh.workbench", sessionTabContext(false), { forceNew: true, target: "tab" });
}

// 复制会话：新 tab 仍拥有独立 PTY、回放缓冲和 workbenchId，但后端在当前
// 已认证 SSH transport 上另开 channel，因此堡垒机不会再次发起 MFA。这里不
// 复制或缓存 OTP；若原 transport 已失效，后端会要求走“新建会话”重新连接。
function openCopiedSessionTab() {
  const api = window.dbxPlugin;
  if (!api.openWorkbench || !connectionId.value || !connected.value) return;
  void api.openWorkbench("io.dbx.ssh.workbench", sessionTabContext(true), { forceNew: true, target: "tab" });
}

// 监控面板入口：打开 io.dbx.ssh.monitor 独立 tab，并携带当前连接摘要（面板
// 侧字段探测消费，可用于定位/高亮该主机；缺 openWorkbench 桥的老宿主隐藏按钮）。
const canOpenMonitorPanel = computed(() => Boolean(window.dbxPlugin?.openWorkbench));
function openMonitorPanel() {
  const api = window.dbxPlugin;
  if (!api.openWorkbench || !connectionId.value) return;
  void api.openWorkbench(
    "io.dbx.ssh.monitor",
    {
      // plugin.mode 自证身份：老宿主 init 不带 contributionId 时 main.ts 仍可靠
      // isMonitorContext 路由到 MonitorPanel（照 local-terminal 先例）。
      plugin: { mode: "monitor" },
      connectionId: connectionId.value,
      connection: { id: connectionId.value, name: connection.value.name, readOnly: connection.value.readOnly === true },
    },
    { forceNew: true, target: "tab" },
  );
}

// 命令会话（WT-4，WezTerm spawn 对标）：复制会话的同族入口，channel 启动
// 动作从 shell 换成执行指定命令（独立 PTY，后端 shell 单引号转义）。弹窗
// 收命令后 forceNew 开新 tab；共享 transport 引用、MaxSessions 失败可见等
// 语义全部复用复制会话链路（PROTOCOL「同 transport 命令会话」节）。
const spawnSessionDialogOpen = ref(false);
const spawnSessionCommand = ref("");

function openCommandSessionTab() {
  if (!window.dbxPlugin?.openWorkbench || !connectionId.value || !connected.value) return;
  spawnSessionCommand.value = "";
  spawnSessionDialogOpen.value = true;
}

function confirmCommandSessionTab() {
  const command = spawnSessionCommand.value.trim();
  const api = window.dbxPlugin;
  if (!api?.openWorkbench || !connectionId.value || !connected.value || !command) return;
  spawnSessionDialogOpen.value = false;
  void api.openWorkbench("io.dbx.ssh.workbench", sessionTabContext(true, command), { forceNew: true, target: "tab" });
}


// 传输历史 + 断点续传：状态与 sidecar 接线收口在 composables/useTransferHistory。
const {
  transferHistory,
  transferHistoryLoading,
  transferHistoryFailed,
  transferHistoryClearOpen,
  refreshTransferHistory,
  confirmTransferHistoryClear,
  resumableTasks,
  resumableLoading,
  resumeInput,
  resumeTargetTaskId,
  refreshResumableUploads,
  beginResumeUpload,
  onResumeFilePicked,
} = useTransferHistory({ t, showNotice, showError, uploadSource, loadDirectory: (path?: string) => loadDirectory(path) });


async function resolveHostKey(accept: boolean) {
  const prompt = hostKeyPrompt.value;
  if (!prompt) return;
  hostKeyPrompt.value = undefined;
  try {
    await window.dbxPlugin.invoke("connection/challenge/resolve", {
      challengeId: prompt.challengeId,
      operationId: prompt.operationId,
      accept,
      remember: accept && rememberHostKey.value,
    });
    connectLog.push("info", t("connectCard.log.hostKeyResolved"));
  } catch (cause) {
    showError(cause, "terminal");
  }
}


// AI 终端同步执行：审批队列/执行横幅/模式切换收口在 composables/useAgentTerminalMode。
const {
  agentPromptCommand,
  agentPromptRemaining,
  agentPromptExpired,
  agentPromptRemember,
  agentPromptQueue,
  agentRunning,
  agentModeOpen,
  agentMode,
  agentModeBusy,
  agentModeHint,
  agentPromptHead,
  clearAgentPrompts,
  stopAgentPromptTimer,
  dismissAgentPrompt,
  resolveAgentPrompt,
  interruptAgentRun,
  toggleAgentModeMenu,
  refreshAgentMode,
  applyAgentMode,
} = useAgentTerminalMode({ t, showError, session, connectionId: () => connectionId.value, sendTerminalBytes, closeToolbarPopovers });

// 告警排查：状态与分诊交互收口在 composables/useAlertTriage。
const {
  alertTriageOpen,
  alertTriageBusy,
  alertTriageError,
  alertTriagePayload,
  alertTriageResult,
  openAlertTriage,
  runAlertTriage,
  sendSuggestionToTerminal,
  copySuggestions,
} = useAlertTriage({ t, showError, showNotice, session, terminal: () => terminal, trackPendingInput, sendTerminalBytes, clipboardDeps });

// 端口映射（-L/-R）管理弹窗：全部逻辑在 components/PortForwardDialog.vue，
// 这里只保留工具栏入口的开关状态。
const forwardsOpen = ref(false);

// Docker 浮窗与监控相互独立，工具栏按钮只控制它自己。
const metricsTab = ref<"overview" | "processes" | "disks" | "network">("overview");
const dockerOpen = ref(false);
const closeDocker = () => { dockerOpen.value = false; };
function toggleDockerPanel() {
  dockerOpen.value = !dockerOpen.value;
  if (dockerOpen.value) closeMetrics();
}

// 关键词高亮：规则表 CRUD 收口在 composables/useHighlightRules（渲染引擎在下方）。
const {
  highlightRules,
  highlightSaving,
  highlightEnabled,
  highlightDisplayMode,
  compiledHighlightRules,
  hydrateHighlightRules,
  saveHighlightRule,
  toggleHighlightRule,
  deleteHighlightRule,
  setHighlightDisplayMode,
} = useHighlightRules({ showError });

// 「字体颜色」= 把规则色交给 decoration 的 foregroundColor，由渲染器写进该格字形：
// DOM 渲染器落到单元格 span 的 color（DomRendererRowFactory），WebGL 渲染器在
// CellColorResolver 里把 foregroundColorRGB 折进该格 fg 属性（glyph atlas 以 fg
// 为键、会自动重新光栅化）——两条渲染路径都生效，故无需回退 DOM、GPU 照常。
const keywordTextColorActive = computed(() => highlightDisplayMode.value === "text");

// ---- decoration 引擎 ----
// onRender({start,end}) 给的是"本帧实际重绘的行区间"（输入时常常只有光标一行），
// 不是整个视口：合并进 pending 区间，经 setTimeout 节流（≤30fps）后统一扫描；
// 扫描时装饰去留按 buffer.viewportY 的真实视口判定（见 scanHighlightRange）。
// alt buffer 与 normal buffer 走同一路径（buffer.active 直接扫描）。
let highlightRenderDisposable: { dispose(): void } | undefined;
// 每行一个组（marker + decorations + 该行登记时的文本）；行滚出视口整组 dispose。
// text 用于"文本未变则整组保留"：xterm 在装饰 dispose/注册后自身会再触发整幅
// 重绘（实测 30fps 持续循环），无脑拆建会让空闲终端陷入"重绘→扫描→拆建→重绘"
// 的自激回路，高亮层反复摘挂即是用户看到的闪烁。
const highlightDecorationsByRow = new Map<number, { text: string; dispose(): void }>();
let highlightDecorationCount = 0;
let highlightScanScheduled = false;
let highlightLastScanAt = 0;
let highlightPendingRange: { start: number; end: number } | undefined;

function clearHighlightDecorations() {
  for (const entry of highlightDecorationsByRow.values()) entry.dispose();
  highlightDecorationsByRow.clear();
  highlightDecorationCount = 0;
}

function attachHighlightRender() {
  if (!terminal || highlightRenderDisposable || !highlightEnabled.value) return;
  highlightRenderDisposable = terminal.onRender(({ start, end }) => scheduleHighlightScan(start, end));
  rescanHighlightViewport();
}

function detachHighlightRender() {
  highlightRenderDisposable?.dispose();
  highlightRenderDisposable = undefined;
  clearHighlightDecorations();
}

function rescanHighlightViewport() {
  if (!terminal || !highlightEnabled.value) return;
  scheduleHighlightScan(0, terminal.rows - 1);
}

function scheduleHighlightScan(start: number, end: number) {
  if (!terminal || !highlightEnabled.value || !compiledHighlightRules.value.length) return;
  // 大输出保护生效期挂起扫描，恢复时由 onOutputGateRelease 补扫视口。
  if (outputGate.mode === "strained") return;
  highlightPendingRange = highlightPendingRange
    ? { start: Math.min(highlightPendingRange.start, start), end: Math.max(highlightPendingRange.end, end) }
    : { start, end };
  if (highlightScanScheduled) return;
  highlightScanScheduled = true;
  const wait = Math.max(0, HIGHLIGHT_SCAN_MIN_INTERVAL_MS - (performance.now() - highlightLastScanAt));
  window.setTimeout(runHighlightScan, wait);
}

function runHighlightScan() {
  highlightScanScheduled = false;
  highlightLastScanAt = performance.now();
  const range = highlightPendingRange;
  highlightPendingRange = undefined;
  if (!range || !terminal || !highlightEnabled.value) return;
  scanHighlightRange(range.start, range.end);
}

function scanHighlightRange(start: number, end: number) {
  const term = terminal;
  if (!term) return;
  const buffer = term.buffer.active;
  // onRender 的 start/end 是视口相对行号，这里的 row / viewportY 是缓冲绝对行号
  // （换算与裁剪见 toAbsoluteRowRange：漏了这步，滚过一屏后脏行判定永不命中）。
  const dirty = toAbsoluteRowRange(start, end, buffer.viewportY, buffer.length);
  // onRender 给的是"本帧重绘的行"（输入时常常只有光标行），不是视口——装饰的
  // 去留必须按视口判定，否则每次击键都把整屏高亮 dispose 掉再异步补回（可见闪烁）。
  const vpFrom = Math.max(0, Math.min(buffer.viewportY, buffer.length - 1));
  const vpTo = Math.min(buffer.length - 1, vpFrom + term.rows - 1);
  for (const [row, entry] of highlightDecorationsByRow) {
    // 拆组条件（视口外 / 本帧重绘且文本变了）见 shouldRebuildHighlightRow；
    // "重绘但文本没变就保留"是掐断"拆建→重绘"自激回路的关键。
    const dirtyRow = row >= dirty.from && row <= dirty.to;
    const currentText = dirtyRow ? buffer.getLine(row)?.translateToString(true) ?? "" : entry.text;
    if (!shouldRebuildHighlightRow({ row, viewportFrom: vpFrom, viewportTo: vpTo, dirty: dirtyRow, previousText: entry.text, currentText })) continue;
    entry.dispose();
    highlightDecorationsByRow.delete(row);
  }
  const compiled = compiledHighlightRules.value;
  if (!compiled.length) return;
  // registerMarker 的 offset 相对光标绝对行（baseY + cursorY）；marker dispose 时
  // xterm 会连带 dispose 挂在其上的 decoration。
  const base = buffer.baseY + buffer.cursorY;
  for (let row = vpFrom; row <= vpTo; row++) {
    if (highlightDecorationsByRow.has(row)) continue;
    if (highlightDecorationCount >= HIGHLIGHT_DECORATION_LIMIT) return;
    const bufferLine = buffer.getLine(row);
    const lineText = bufferLine?.translateToString(true) ?? "";
    if (!lineText) continue;
    const matches = matchesInLine(lineText, compiled);
    if (!matches.length) continue;
    // 命中是文本下标，decoration 的 x/width 是单元格列号：宽字符（CJK、全角标点）在文本里
    // 占 1 个单元、在终端里占 2 列，直接用下标会让整段高亮左移——前面有几个宽字符就少几列
    // （中文行里越靠右的命中越歪，IP/时间戳会整段露白）。只有真有命中的行才补一次列号表，
    // 其余行继续走 translateToString 的内部缓存。
    const columns = bufferLine ? lineColumnTable(bufferLine, lineText.length) : undefined;
    const marker = term.registerMarker(row - base);
    if (!marker) continue;
    const disposables: Array<{ dispose(): void }> = [marker];
    const entry = {
      text: lineText,
      decorations: 0,
      dispose() {
        for (const disposable of disposables.splice(0)) disposable.dispose();
        // 计数只增不减会顶到全局上限、高亮逐渐不再出现（看起来像闪烁后消失）。
        highlightDecorationCount -= entry.decorations;
        entry.decorations = 0;
      },
    };
    for (const match of matches) {
      if (highlightDecorationCount >= HIGHLIGHT_DECORATION_LIMIT) break;
      // 「字体颜色」模式：把规则色交给 decoration 的 foregroundColor——无覆盖层、
      // 无需逐帧重放（渲染器每次重绘都会重新查询 decoration），也不与配色方案/主题
      // 的调色板打架。DOM 与 WebGL 两条渲染路径都消费该字段。
      const { x, width } = matchToColumns(columns, match.start, match.end);
      const decoration = term.registerDecoration(
        keywordTextColorActive.value
          ? { marker, x, width, foregroundColor: highlightTextStyle(match.color) }
          : { marker, x, width },
      );
      if (decoration) {
        if (!keywordTextColorActive.value) {
          // 背景色块模式保持原样：xterm 6 的 DOM renderer 仍不把 registerDecoration
          // 的 backgroundColor 选项应用到 cell（且 CM_RGB 路径会丢 alpha，实心色会
          // 盖字形），着色继续走 onRender 在 overlay 元素上半透明自绘。注意 overlay
          // 元素由 BufferDecorationRenderer 在渲染刷新帧里创建：窗口被遮挡/rAF 冻结
          // 期间注册的高亮要等下一次刷新帧才显色（可见后一帧内自愈，属显示时序而非
          // 逻辑缺陷——逐字符 span 是 cell 层 run 拆分，不代表 decoration 丢失）。
          decoration.onRender((element) => {
            element.style.backgroundColor = highlightFillStyle(match.color);
          });
        }
        disposables.push(decoration);
        entry.decorations++;
        highlightDecorationCount++;
      }
    }
    highlightDecorationsByRow.set(row, entry);
  }
}

// 规则表/显示方式变化：全量清理后重扫当前视口（即时生效语义）。显示方式切换必须
// 重建 decoration——背景色块画在 overlay 元素上、字体颜色是 registerDecoration 的
// foregroundColor 选项，两者无法就地改样式互转。
watch([compiledHighlightRules, highlightDisplayMode], () => {
  clearHighlightDecorations();
  rescanHighlightViewport();
});

// ---------------------------------------------------------------------------
// 动作链接 + 行号/时间戳 gutter（IMPL_PLAN Task P1-2 / P1-3，均默认关闭）。
// 偏好权威态在此，经 sidecar preferences.json（backend/src/preferences.rs 的
// 固定 allowlist，local/preferences/get|set）持久化；设置页控件在
// SettingsDialog「终端」分类，经 update:* 增量上抛。
// ---------------------------------------------------------------------------

async function persistTerminalFeaturePrefs(patch: Record<string, unknown>) {
  try {
    await window.dbxPlugin.invoke("local/preferences/set", patch);
  } catch {
    // 旧 sidecar 无这些键位：与 localShell 等同款，当前会话内存态兜底。
  }
}

// ---- 动作链接（P1-2）----
const actionLinksSettings = ref<ActionLinksSettings>(sanitizeActionLinksSettings(undefined));
const actionLinksEnabled = computed(() => actionLinksSettings.value.enabled);
// 与关键词高亮同帧率上限 / 同量级装饰总数护栏。
const ACTION_LINK_SCAN_MIN_INTERVAL_MS = 33;
const ACTION_LINK_DECORATION_LIMIT = 400;
let actionLinkProviderDisposable: { dispose(): void } | undefined;
let actionLinkRenderDisposable: { dispose(): void } | undefined;
let actionLinkScanScheduled = false;
let actionLinkLastScanAt = 0;
let actionLinkPendingRange: { start: number; end: number } | undefined;
// 每行一组（marker + 虚线 decorations + 登记文本）；去留条件复用关键词高亮的
// shouldRebuildHighlightRow——"本帧重绘且文本未变则整组保留"是防自激回路的
// 关键（xterm 在装饰注册/销毁后会再触发整幅重绘）。
const actionLinkDecorationsByRow = new Map<number, { text: string; dispose(): void }>();
let actionLinkDecorationCount = 0;
// 悬停 / Alt+点击的命令预览浮签（terminal-pane 内绝对定位，pointer-events 关）。
const actionLinkHint = ref<{ x: number; y: number; text: string } | null>(null);

function clearActionLinkDecorations() {
  for (const entry of actionLinkDecorationsByRow.values()) entry.dispose();
  actionLinkDecorationsByRow.clear();
  actionLinkDecorationCount = 0;
}

function attachActionLinks() {
  if (!terminal || actionLinkProviderDisposable || !actionLinksEnabled.value) return;
  actionLinkProviderDisposable = terminal.registerLinkProvider(
    createActionLinkProvider(terminal, {
      matchers: actionLinksSettings.value.matchers,
      callbacks: {
        onActivate: handleActionLinkActivate,
        onHover: showActionLinkHintAt,
        onLeave: hideActionLinkHint,
      },
    }),
  );
  actionLinkRenderDisposable = terminal.onRender(({ start, end }) => scheduleActionLinkScan(start, end));
  scheduleActionLinkScan(0, terminal.rows - 1);
}

function detachActionLinks() {
  actionLinkProviderDisposable?.dispose();
  actionLinkProviderDisposable = undefined;
  actionLinkRenderDisposable?.dispose();
  actionLinkRenderDisposable = undefined;
  clearActionLinkDecorations();
  hideActionLinkHint();
}

// 点击 = 把建议命令送进现有 PTY 输入通路（不含换行：shell 输入行停在原地，
// 用户可补改后再回车执行）。Alt+点击 = 仅预览命令文本，不向 PTY 写入。
function handleActionLinkActivate(match: ActionLinkMatch, event: MouseEvent) {
  if (event.altKey) {
    showActionLinkHintAt(match, event);
    return;
  }
  const sessionId = localSession.value?.sessionId ?? session.value?.sessionId;
  if (!sessionId) return;
  sendTerminalBytes(new TextEncoder().encode(match.command));
  terminal?.focus();
}

function showActionLinkHintAt(match: ActionLinkMatch, event: MouseEvent) {
  const host = terminalHost.value;
  if (!host) return;
  const bounds = host.getBoundingClientRect();
  actionLinkHint.value = {
    x: Math.min(Math.max(event.clientX - bounds.left + 10, 4), Math.max(4, bounds.width - 280)),
    y: Math.max(4, event.clientY - bounds.top - 34),
    text: match.command,
  };
}

function hideActionLinkHint() {
  actionLinkHint.value = null;
}

function scheduleActionLinkScan(start: number, end: number) {
  if (!terminal || !actionLinksEnabled.value) return;
  // 大输出保护生效期挂起扫描，恢复时由 onOutputGateRelease 补扫视口。
  if (outputGate.mode === "strained") return;
  actionLinkPendingRange = actionLinkPendingRange
    ? { start: Math.min(actionLinkPendingRange.start, start), end: Math.max(actionLinkPendingRange.end, end) }
    : { start, end };
  if (actionLinkScanScheduled) return;
  actionLinkScanScheduled = true;
  const wait = Math.max(0, ACTION_LINK_SCAN_MIN_INTERVAL_MS - (performance.now() - actionLinkLastScanAt));
  window.setTimeout(runActionLinkScan, wait);
}

function runActionLinkScan() {
  actionLinkScanScheduled = false;
  actionLinkLastScanAt = performance.now();
  const range = actionLinkPendingRange;
  actionLinkPendingRange = undefined;
  if (!range || !terminal || !actionLinksEnabled.value) return;
  scanActionLinkRange(range.start, range.end);
}

function scanActionLinkRange(start: number, end: number) {
  const term = terminal;
  if (!term) return;
  const buffer = term.buffer.active;
  // onRender 的视口相对行号 → 缓冲绝对行号 + 视口判定，与关键词高亮同款换算。
  const dirty = toAbsoluteRowRange(start, end, buffer.viewportY, buffer.length);
  const vpFrom = Math.max(0, Math.min(buffer.viewportY, buffer.length - 1));
  const vpTo = Math.min(buffer.length - 1, vpFrom + term.rows - 1);
  for (const [row, entry] of actionLinkDecorationsByRow) {
    // 防自激：仅"滚出视口"或"本帧重绘且文本确实变化"才拆组重建。
    const dirtyRow = row >= dirty.from && row <= dirty.to;
    const currentText = dirtyRow ? buffer.getLine(row)?.translateToString(true) ?? "" : entry.text;
    if (!shouldRebuildHighlightRow({ row, viewportFrom: vpFrom, viewportTo: vpTo, dirty: dirtyRow, previousText: entry.text, currentText })) continue;
    entry.dispose();
    actionLinkDecorationsByRow.delete(row);
  }
  const matchers = actionLinksSettings.value.matchers;
  const keywordRules = compiledHighlightRules.value;
  const base = buffer.baseY + buffer.cursorY;
  for (let row = vpFrom; row <= vpTo; row++) {
    if (actionLinkDecorationsByRow.has(row)) continue;
    if (actionLinkDecorationCount >= ACTION_LINK_DECORATION_LIMIT) return;
    const bufferLine = buffer.getLine(row);
    const lineText = bufferLine?.translateToString(true) ?? "";
    if (!lineText) continue;
    const matches = matchActionLinks(lineText, matchers);
    if (!matches.length) continue;
    // 让位：与用户关键词高亮同段命中的范围跳过（高亮是用户显式配置的规则）。
    const keywordSpans = keywordRules.length ? matchesInLine(lineText, keywordRules) : [];
    const visible = keywordSpans.length
      ? matches.filter((match) => !keywordSpans.some((span) => match.start < span.end && match.end > span.start))
      : matches;
    if (!visible.length) continue;
    // 常驻虚线同样按单元格列号绘制（理由见关键词高亮处）；让位过滤仍在下标空间做，
    // 只比较命中区间的重叠关系，不需要换算。
    const columns = bufferLine ? lineColumnTable(bufferLine, lineText.length) : undefined;
    const marker = term.registerMarker(row - base);
    if (!marker) continue;
    const disposables: Array<{ dispose(): void }> = [marker];
    const entry = {
      text: lineText,
      decorations: 0,
      dispose() {
        for (const disposable of disposables.splice(0)) disposable.dispose();
        actionLinkDecorationCount -= entry.decorations;
        entry.decorations = 0;
      },
    };
    for (const match of visible) {
      if (actionLinkDecorationCount >= ACTION_LINK_DECORATION_LIMIT) break;
      const { x, width } = matchToColumns(columns, match.start, match.end);
      const decoration = term.registerDecoration({ marker, x, width });
      if (!decoration) continue;
      // 虚线下划线画在装饰元素下缘（装饰层在文字层上方，无填充不遮字形）。
      decoration.onRender((element) => {
        element.style.borderBottom = "1px dashed var(--primary)";
      });
      disposables.push(decoration);
      entry.decorations++;
      actionLinkDecorationCount++;
    }
    actionLinkDecorationsByRow.set(row, entry);
  }
}

// 设置变化（总开关或三类匹配器）：即时生效——provider 构造时快照 matchers，
// 任何变化都重建；关闭时零挂钩子（摘 provider + 清 decoration）。
watch(actionLinksSettings, (next) => {
  if (!terminal) return;
  if (next.enabled) {
    actionLinkProviderDisposable?.dispose();
    actionLinkProviderDisposable = undefined;
    clearActionLinkDecorations();
    attachActionLinks();
  } else {
    detachActionLinks();
  }
}, { deep: true });

// ---- 行号 / 时间戳 gutter（P1-3）----
const gutterSettings = ref<GutterSettings>(sanitizeGutterSettings(undefined));
const gutterRows = ref<GutterRow[]>([]);
const gutterCellHeight = ref<number | null>(null);
// 大输出写入期挂起重算（terminalWriteThrottle 积压 > 256KiB 即跳帧，落定后由
// 下一次 onRender/onScroll 事件跟上），避免 gutter 追帧放大 strained 场景开销。
const GUTTER_SUSPEND_PENDING_BYTES = 256 * 1024;
let gutterRafId = 0;
let gutterScreenOffsetTop = 0;
// 逻辑行首绝对行号 → 写入时刻。裁剪保留视口顶端前 3000 行。
const gutterTimestamps = new Map<number, number>();
let gutterLastStampedRow = -1;
let gutterRenderDisposable: { dispose(): void } | undefined;
let gutterScrollDisposable: { dispose(): void } | undefined;
let gutterResizeDisposable: { dispose(): void } | undefined;
let gutterEnterDisposable: { dispose(): void } | undefined;

const gutterPaneVisible = computed(() => gutterSettings.value.showLineNumbers || gutterSettings.value.showTimestamps);
// gutter 只占终端左 padding 环带：两种开关组合给固定宽度（行号 5 位 + 余量）。
const gutterWidth = computed(() => {
  if (!gutterPaneVisible.value) return 0;
  if (gutterSettings.value.showLineNumbers && gutterSettings.value.showTimestamps) return 132;
  return gutterSettings.value.showLineNumbers ? 56 : 88;
});
// 渲染尺寸读不到（渲染器未就绪/WebGL 恢复中）时整体隐藏降级，不报错。
const gutterVisible = computed(() => gutterPaneVisible.value && gutterCellHeight.value !== null && gutterRows.value.length > 0);
const gutterPaneStyle = computed(() => ({ "--dbx-gutter-width": `${gutterWidth.value}px` }));

function isGutterActive() {
  return gutterPaneVisible.value;
}

function attachGutterListeners() {
  if (!terminal || gutterRenderDisposable || !isGutterActive()) return;
  gutterRenderDisposable = terminal.onRender(() => scheduleGutterRecompute());
  gutterScrollDisposable = terminal.onScroll(() => scheduleGutterRecompute());
  gutterResizeDisposable = terminal.onResize(() => scheduleGutterRecompute());
  // 回车重盖光标逻辑行：独立 onData 挂子（routeTerminalData 输入路由不动）。
  gutterEnterDisposable = terminal.onData((data) => {
    if (!gutterSettings.value.showTimestamps) return;
    if (!data.includes("\r") && !data.includes("\n")) return;
    if (!terminal) return;
    const buffer = terminal.buffer.active;
    stampLogicalLineContaining(buffer.baseY + buffer.cursorY, Date.now());
    scheduleGutterRecompute();
  });
  scheduleGutterRecompute();
}

function detachGutterListeners() {
  gutterRenderDisposable?.dispose();
  gutterRenderDisposable = undefined;
  gutterScrollDisposable?.dispose();
  gutterScrollDisposable = undefined;
  gutterResizeDisposable?.dispose();
  gutterResizeDisposable = undefined;
  gutterEnterDisposable?.dispose();
  gutterEnterDisposable = undefined;
  if (gutterRafId) {
    cancelAnimationFrame(gutterRafId);
    gutterRafId = 0;
  }
  gutterRows.value = [];
  gutterCellHeight.value = null;
}

function scheduleGutterRecompute() {
  if (!isGutterActive()) return;
  // 大输出保护生效期挂起重算（与下方积压跳帧同一目标，口径更早介入）。
  if (outputGate.mode === "strained") return;
  if (gutterRafId) return;
  gutterRafId = window.requestAnimationFrame(runGutterRecompute);
}

function runGutterRecompute() {
  gutterRafId = 0;
  const term = terminal;
  if (!term || !isGutterActive()) return;
  if (terminalWriteThrottle.pendingBytes > GUTTER_SUSPEND_PENDING_BYTES) return;
  if (outputGate.mode === "strained") return;
  gutterCellHeight.value = getRenderCellHeight(term);
  const buffer = term.buffer.active;
  // 首视口行的像素起点 = xterm 元素的 padding-top（gutter 文本与画布行对齐）。
  const paddingTop = term.element ? Number.parseFloat(window.getComputedStyle(term.element).paddingTop) : Number.NaN;
  gutterScreenOffsetTop = Number.isFinite(paddingTop) ? paddingTop : 0;
  gutterRows.value = computeGutterRows({
    cellHeight: gutterCellHeight.value,
    screenOffsetTop: gutterScreenOffsetTop,
    scrollTop: buffer.viewportY,
    buffer: { type: buffer.type, length: buffer.length, getLine: (y) => buffer.getLine(y) },
    rows: term.rows,
    timestamps: gutterTimestamps,
    showLineNumbers: gutterSettings.value.showLineNumbers,
    showTimestamps: gutterSettings.value.showTimestamps,
    timestampFormat: gutterSettings.value.timestampFormat,
  });
  trimTimestampMap(gutterTimestamps, Math.max(0, buffer.viewportY - GUTTER_TIMESTAMP_RETENTION_ROWS));
}

// 时间戳采集挂点：写入节流 sink 的 terminal.write 完成回调（xterm 解析完这批
// 合并字节后触发）。对新写入的逻辑行首盖 Date.now()；原地重写（进度条）只重盖
// 底行；buffer 变短（clear/重连）时整表重置。
function stampGutterWrittenRows() {
  if (!gutterSettings.value.showTimestamps) return;
  if (!terminal) return;
  const buffer = terminal.buffer.active;
  if (buffer.type === "alternate") return;
  const last = buffer.length - 1;
  if (last < 0) return;
  if (last < gutterLastStampedRow) resetGutterTimestamps();
  const now = Date.now();
  const from = Math.max(0, gutterLastStampedRow);
  for (let row = from; row <= last; row++) {
    if (buffer.getLine(row)?.isWrapped) continue;
    gutterTimestamps.set(row, now);
  }
  gutterLastStampedRow = last;
}

// 回车重盖：光标所在逻辑行（含 wrapped 向上回溯）整体盖为回车时刻。
function stampLogicalLineContaining(absoluteRow: number, atMs: number) {
  if (!terminal) return;
  const buffer = terminal.buffer.active;
  if (buffer.type === "alternate") return;
  let row = Math.max(0, Math.min(absoluteRow, buffer.length - 1));
  let scanned = 0;
  while (row > 0 && scanned < 2048 && buffer.getLine(row)?.isWrapped) {
    row -= 1;
    scanned += 1;
  }
  gutterTimestamps.set(row, atMs);
}

function resetGutterTimestamps() {
  gutterTimestamps.clear();
  gutterLastStampedRow = -1;
}

// gutter 设置变化：挂/摘挂子 + 宽度变化后重算终端列宽（xterm 左 padding 随
// --dbx-gutter-width 变化，FitAddon 需要重新 fit）。
watch(gutterSettings, () => {
  if (terminal && isGutterActive()) attachGutterListeners();
  else detachGutterListeners();
  scheduleGutterRecompute();
  scheduleFit();
}, { deep: true });

// 设置页增量上抛：归一化 → sidecar 持久化（watcher 即时挂/摘）。
function updateActionLinksSettings(patch: { enabled?: boolean; matchers?: Partial<ActionLinkMatcherToggles> }) {
  const next = sanitizeActionLinksSettings({
    enabled: patch.enabled ?? actionLinksSettings.value.enabled,
    matchers: { ...actionLinksSettings.value.matchers, ...(patch.matchers ?? {}) },
  });
  actionLinksSettings.value = next;
  void persistTerminalFeaturePrefs({
    action_links_enabled: next.enabled,
    action_links_matchers: { ipv4: next.matchers.ipv4, host_port: next.matchers.hostPort, archive: next.matchers.archive },
  });
}

function updateGutterSettings(patch: { showLineNumbers?: boolean; showTimestamps?: boolean; timestampFormat?: string }) {
  const next = sanitizeGutterSettings({ ...gutterSettings.value, ...patch });
  gutterSettings.value = next;
  void persistTerminalFeaturePrefs({
    terminal_show_line_numbers: next.showLineNumbers,
    terminal_show_timestamps: next.showTimestamps,
    terminal_timestamp_format: next.timestampFormat,
  });
}


watch(() => session.value?.sessionId, (next, previous) => {
  if (next !== previous) {
    // 录制挂在具体 session 上：换会话后本端标记复位（后端随旧会话自动收尾）。
    recordingActive.value = false;
    cancelRecordCountdown();
    stopRecordingClock();
  }
});


// 审计日志查看：状态/拉取/清空确认收口在 composables/useAuditLogViewer。
const {
  auditEntries,
  auditLoading,
  auditLoadFailed,
  auditTruncated,
  auditKindFilter,
  loadAuditEntries,
  openAuditLog,
  visibleAuditEntries,
  auditClearOpen,
  auditClearSubmitting,
  confirmAuditClear,
  auditTime,
  auditRowKindClass,
} = useAuditLogViewer({ locale, auditOpen });


// SFTP 侧栏（tree/quick）：形态偏好/目录树/快捷路径收口在 composables/useSftpSidebar。
const {
  SFTP_QUICK_PATHS,
  sftpSideTab,
  sftpSideCollapsed,
  sftpTree,
  sideQuickPaths,
  expandSideTreeNode,
  ensureSideTreeRoot,
  refreshSideTree,
  invalidateSideTree,
  setSftpSideTab,
  setSftpSideCollapsed,
} = useSftpSidebar({ t, showError, session, sudoMode, sftpHomePath, sftpShowHidden, pathFromUri });
/** 侧栏刷新：目录树与右侧当前目录列表一起重载。原来只调 refreshSideTree，
 *  树重载了而右侧列表停在旧快照，用户看到「刷新后文件内容没变」。 */
function refreshSideTreeAndListing() {
  refreshSideTree();
  void loadDirectory();
}

// 鼠标侧键后退/前进（button 3=后退，4=前进）：在面板 capture 阶段拦下，
// 避免被行选择/框选/子元素 stopPropagation 吞掉，也避免浏览器原生前进/后退
// 或文本选区抢事件；mousedown 记录、mouseup 触发，全程 preventDefault。
let sftpSideButton: "back" | "forward" | null = null;
function onSftpPointerDownCapture(event: PointerEvent) {
  // 侧键不参与面板聚焦/行选择：只截断 pointerdown 传播，不 preventDefault
  // （避免兼容 mouse 事件被抑制后 mousedown/mouseup 收不到）。
  if (event.button === 3 || event.button === 4) event.stopPropagation();
}
function onSftpMouseDown(event: MouseEvent) {
  if (event.button !== 3 && event.button !== 4) {
    // 侧键在面板外松开时 mouseup 收不到：任何普通按键按下都清掉残留态，
    // 避免下一次左键 mouseup 误触发导航。
    sftpSideButton = null;
    return;
  }
  sftpSideButton = event.button === 3 ? "back" : "forward";
  event.preventDefault();
  event.stopPropagation();
}
function onSftpMouseUp(event: MouseEvent) {
  const button = sftpSideButton;
  sftpSideButton = null;
  if (!button) return;
  if (event.button !== 3 && event.button !== 4) return;
  event.preventDefault();
  event.stopPropagation();
  if (modalOpenCount.value) return;
  if (button === "back") void goBack();
  else void goForward();
}
function onSftpAuxClick(event: MouseEvent) {
  if (event.button === 3 || event.button === 4) {
    event.preventDefault();
    event.stopPropagation();
  }
}

/** 工具栏刷新：重载右侧列表，同时把侧栏树标记陈旧（树在下次展开时重拉）。 */
function refreshListingAndTree() {
  invalidateSideTree();
  void loadDirectory();
}
// ST10 显式压缩包上传入口（文件菜单）：单文件选择 → mode=lzpack 上传。
function chooseUploadLzpack() {
  void chooseUpload(true);
}

/** 侧栏（目录树/快捷路径）行右键：打开 / 复制路径 / 复制文件名 / 压缩。
 *  行处理器只记录负载并互斥收口；定位/打开由包裹侧栏的 reka ContextMenuTrigger
 *  从冒泡上来的原生 contextmenu 事件完成（DirTree/SideNavPanel 不能再 prevent/stop）。 */
function openSideMenu(payload: { path: string }) {
  terminalMenuOpen.value = false;
  fileMenu.value = undefined;
  blankMenu.value = false;
  sideMenu.value = { path: payload.path };
}

function sideMenuAction(action: "open" | "copyPath" | "copyName" | "archive") {
  const menu = sideMenu.value;
  sideMenu.value = undefined;
  if (!menu) return;
  if (action === "open") {
    goToPath(menu.path);
    return;
  }
  if (action === "archive") {
    void archiveSidePath(menu.path);
    return;
  }
  const value = action === "copyPath" ? menu.path : remoteBasename(menu.path) || "/";
  copyTextToClipboard(value, action === "copyPath" ? "sftpCopy.copiedPath" : "sftpCopy.copiedName");
}

/** 侧栏目录压缩：归档落在该目录自身所在父目录（与行内 archiveEntry 语义一致）。 */
async function archiveSidePath(path: string) {
  const sessionId = session.value?.sessionId;
  if (!sessionId || archiveBusy.value) return;
  archiveBusy.value = true;
  const archiveName = `${remoteBasename(path) || "root"}.tar.gz`;
  try {
    await window.dbxPlugin.invoke("sftp/archive", {
      sessionId,
      sourcePaths: [path],
      archivePath: joinRemote(parentPath(path), archiveName),
    }, { timeoutMs: 30 * 60 * 1000 });
    showNotice(t("archive.done", { name: archiveName }));
    // 父目录内容已变化：树缓存标记重拉；当前目录正是父目录时同步刷新列表。
    const parentNode = findTreeNode(sftpTree.value, parentPath(path));
    if (parentNode) parentNode.loaded = false;
    if (currentPath.value === parentPath(path)) await loadDirectory();
  } catch (cause) {
    showError(cause);
  } finally {
    archiveBusy.value = false;
  }
}

/** 空白处右键：新建文件夹 / 新建文件 / 上传文件 / 刷新（与行菜单共用同一 ContextMenu 根；
 *  行右键已由 showFileMenu 先行接管，这里按事件目标兜底空白区）。 */
function onFileAreaContextMenu(event: MouseEvent) {
  if ((event.target as HTMLElement).closest(".file-row")) return;
  terminalMenuOpen.value = false;
  fileMenu.value = undefined;
  sideMenu.value = undefined;
  blankMenu.value = true;
}

function blankMenuAction(action: "mkdir" | "newFile" | "upload" | "uploadFolder" | "refresh" | "symlink") {
  const menu = blankMenu.value;
  blankMenu.value = false;
  if (!menu) return;
  if (action === "refresh") {
    void loadDirectory();
    return;
  }
  if (action === "mkdir") {
    operationDraft.value = "";
    operationDialog.value = "mkdir";
  } else if (action === "symlink") {
    beginSymlinkCreate();
  } else if (action === "upload") {
    void chooseUpload();
  } else if (action === "uploadFolder") {
    chooseFolderUpload();
  } else {
    openNewFileDialog();
  }
}

/** 通用剪贴板写入 + 已复制提示（行菜单/侧栏菜单共用；失败走 sftp 错误条）。 */
function copyTextToClipboard(value: string, noticeKey: string, values?: Record<string, string | number>) {
  void writeClipboardText(value, clipboardDeps())
    .then(() => showNotice(t(noticeKey, values)))
    .catch((cause) => showError(cause instanceof Error ? cause : new Error(String(cause))));
}

// R3-P1-3：目录列表加载的单调请求序号。慢链路下"先发 A 后发 B、A 晚到"
// 会把列表/路径/历史整体回跳；只有最新请求允许落地，过期响应整体丢弃。
// SFTP 目录导航：loadDirectory 枢纽/sudo/路径跳转收口在 composables/useSftpNavigation。
const {
  loadHome, loadHomeQuiet,
  refreshSftpHomePath,
  loadDirectory,
  sftpSoftError,
  toggleSudoMode,
  enableSudoModeAndReload,
  goParent,
  setDirectoryTracking,
  goToPath,
  canGoBack, canGoForward, goBack, goForward,
  pathBarEditing, pathBarInputEl, pathBarDraft, pathCrumbs,
  beginPathBarEdit, cancelPathBarEdit, submitPathInput,
} = useSftpNavigation({
  t, showNotice, showError, session, sudoMode, connected, canWrite,
  currentPath, entries, loadingFiles, sftpError, sftpErrorOpen, sftpErrorKey, sftpHomePath,
  visibleColumns, followDirectory, directoryParser, selectedPath, directoryTrackingSupported,
  clearRowSelection: () => clearRowSelection(), parentPath, normalizeRemotePath,
  getPendingTerminalInput: () => pendingTerminalInput,
  persistState, refreshDiskUsage, persistDirectoryFollowPref,
  resetLinkTargets: () => { linkTargets.value = {}; },
  hydrateLinkTargets: (list, isCurrent) => hydrateLinkTargets(list, isCurrent),
  rememberPathHistory: (path) => rememberPathHistory(path),
  closePathHistoryMenu: () => { pathHistoryOpen.value = false; },
  onListingLoaded: () => { sftpListingLoaded.value = true; },
  // issue #268：路径栏提交的是文件而非目录时，以双击同款入口打开预览
  // （预览里就有「在外部编辑器中打开」）。openEntry 在下方 useFilePreview
  // 里定义，回调只在用户交互时触发，不构成初始化顺序依赖。
  openPathBarFile: (target) => {
    void openEntry({ uri: target, name: target.split("/").filter(Boolean).pop() || target, kind: "file" });
  },
});

function togglePaneOrder() {
  paneOrder.value = paneOrder.value === "terminal-left" ? "sftp-left" : "terminal-left";
  persistState();
  void nextTick(scheduleFit);
}

/**
 * 「定位到终端目录」：一次性把 SFTP 面板切到终端当前工作目录。
 *
 * 与「跟随终端」（followDirectory）区分：跟随是持续同步的开关，这里只做一次
 * 跳转，所以关掉跟随时同样可用。cwd 由 OSC 7 / OSC 1337 SetUserVar 上报，
 * 与跟随开关无关地持续更新（见 writeTerminalOutput 与 SetUserVar 处理器）。
 */
function jumpToTerminalDirectory() {
  const cwd = terminalCwd.value;
  if (!connected.value || isLocalMode.value || !cwd) return;
  void loadDirectory(cwd, true);
}

function toggleSftpPane() {
  sftpPaneOpen.value = !sftpPaneOpen.value;
  persistState();
  void nextTick(scheduleFit);
}

// 全局偏好只影响新工作台的初始面板状态；当前工作台不被连带切换。
function toggleSftpPaneDefaultOpen() {
  sftpPaneDefaultOpen.value = !sftpPaneDefaultOpen.value;
  try {
    pluginStore.setItem(SFTP_PANE_OPEN_KEY, sftpPaneDefaultOpen.value ? "true" : "false");
  } catch {
    // localStorage 不可用时偏好仅对当前会话生效。
  }
}

function loadSftpPaneDefaultOpen(): boolean {
  try {
    return sanitizeSftpPaneDefaultOpen(pluginStore.getItem(SFTP_PANE_OPEN_KEY));
  } catch {
    return false;
  }
}

// SFTP 自动连接全局偏好：关闭后连接成功不再自动加载 SFTP 目录（#179）。
function toggleSftpAutoConnect() {
  sftpAutoConnect.value = !sftpAutoConnect.value;
  try {
    pluginStore.setItem(SFTP_AUTO_CONNECT_KEY, sftpAutoConnect.value ? "true" : "false");
  } catch {
    // localStorage 不可用时偏好仅对当前会话生效。
  }
}

function loadSftpAutoConnect(): boolean {
  try {
    return sanitizeSftpAutoConnectPref(pluginStore.getItem(SFTP_AUTO_CONNECT_KEY));
  } catch {
    return true;
  }
}

// 目录跟随全局偏好：开关切换时同步写入（与 per-tab workbenchState 并行，
// 后者为恢复的 tab 提供更精确的状态；这里是新 tab 的缺省来源）。
function loadDirectoryFollowPref(): boolean {
  try {
    return sanitizeDirectoryFollowPref(pluginStore.getItem(FOLLOW_DIRECTORY_KEY));
  } catch {
    return false;
  }
}

function persistDirectoryFollowPref(enabled: boolean) {
  try {
    pluginStore.setItem(FOLLOW_DIRECTORY_KEY, enabled ? "true" : "false");
  } catch {
    // pluginStore 不可用时全局偏好仅对当前会话生效，per-tab 恢复不受影响。
  }
}

// 下载偏好（保存目录 + 每次询问 + 终端字体来源）：权威存储在 sidecar
// preferences.json——工作台 iframe 是 sandbox="allow-scripts"（opaque
// origin），localStorage 直接抛 SecurityError；localStorage 仅作 web
// 浏览器直连场景的同步缓存。
let prefsHydrated: Promise<void> | null = null;

function loadDownloadDir(): string {
  return downloadDirState.value;
}

function persistDownloadDir(value: string) {
  downloadDirState.value = value.trim();
  void syncPrefs();
}

function loadDownloadUseDefaultDir(): boolean {
  return downloadUseDefaultState.value;
}

function persistDownloadUseDefaultDir(value: boolean) {
  downloadUseDefaultState.value = value;
  void syncPrefs();
}

function loadDownloadConflictPolicy(): DownloadConflictPolicy {
  return downloadConflictState.value;
}

function persistDownloadConflictPolicy(value: DownloadConflictPolicy) {
  downloadConflictState.value = sanitizeConflictPolicy(value);
  void syncPrefs();
}

// 上传并发 / 重复目标策略（P1-5）：设置弹窗经适配器读写，权威态在此。

function loadSftpCompatMode(): boolean {
  return sftpCompatModeState.value;
}

function persistSftpCompatMode(value: boolean) {
  sftpCompatModeState.value = value;
  void syncPrefs();
}

// 文件浏览（双击文件行为）：纯前端 pluginStore 单键（同 showSftpPermissions 家族），
// 不进 syncPrefs 的 sidecar preferences 白名单。
function loadSftpDoubleClickAction(): SftpDoubleClickAction {
  return sftpDoubleClickAction.value;
}

function persistSftpDoubleClickAction(value: SftpDoubleClickAction) {
  sftpDoubleClickAction.value = value;
  if (value === "preview") pluginStore.removeItem(SFTP_DOUBLE_CLICK_ACTION_KEY);
  else pluginStore.setItem(SFTP_DOUBLE_CLICK_ACTION_KEY, value);
}

function loadSftpNameEncoding(): SftpNameEncoding {
  return sftpNameEncodingState.value;
}

function persistSftpNameEncoding(value: SftpNameEncoding) {
  sftpNameEncodingState.value = sanitizeNameEncoding(value);
  void syncPrefs();
}

// 压缩传输（M33）：设置弹窗经适配器读写，权威态在此。
function loadTransferCompressMode(): SftpCompressMode {
  return transferCompressModeState.value;
}

function persistTransferCompressMode(value: SftpCompressMode) {
  transferCompressModeState.value = sanitizeTransferCompressMode(value);
  void syncPrefs();
}

function loadTransferCompressThreshold(): number {
  return transferCompressThresholdState.value;
}

function persistTransferCompressThreshold(value: number) {
  transferCompressThresholdState.value = sanitizeTransferCompressThresholdMib(value);
  void syncPrefs();
}

// 命令输入建议（P1-1）：设置弹窗经适配器读写，权威态在此。
function loadSuggestionsEnabled(): boolean {
  return suggestionsEnabledState.value;
}

function persistSuggestionsEnabled(value: boolean) {
  suggestionsEnabledState.value = value;
  void syncPrefs();
}

function loadSuggestionMinChars(): number {
  return suggestionMinCharsState.value;
}

function persistSuggestionMinChars(value: number) {
  suggestionMinCharsState.value = clampSuggestionMinChars(value);
  void syncPrefs();
}

function loadSuggestionMaxChars(): number {
  return suggestionMaxCharsState.value;
}

function persistSuggestionMaxChars(value: number) {
  suggestionMaxCharsState.value = clampSuggestionMaxChars(value);
  void syncPrefs();
}

function cachePrefs() {
  try {
    if (downloadDirState.value) window.localStorage.setItem(DOWNLOAD_DIR_KEY, downloadDirState.value);
    else window.localStorage.removeItem(DOWNLOAD_DIR_KEY);
    // 默认开：只在关闭时落键（"0"），未来默认策略变化时老用户不被钉死。
    if (!downloadUseDefaultState.value) window.localStorage.setItem(DOWNLOAD_USE_DEFAULT_KEY, "0");
    else window.localStorage.removeItem(DOWNLOAD_USE_DEFAULT_KEY);
    if (downloadConflictState.value !== "rename") window.localStorage.setItem(DOWNLOAD_CONFLICT_KEY, downloadConflictState.value);
    else window.localStorage.removeItem(DOWNLOAD_CONFLICT_KEY);
    if (transferConcurrencyState.value !== 3) window.localStorage.setItem(TRANSFER_CONCURRENCY_KEY, String(transferConcurrencyState.value));
    else window.localStorage.removeItem(TRANSFER_CONCURRENCY_KEY);
    if (transferMaxActiveState.value !== 3) window.localStorage.setItem(TRANSFER_MAX_ACTIVE_KEY, String(transferMaxActiveState.value));
    else window.localStorage.removeItem(TRANSFER_MAX_ACTIVE_KEY);
    if (transferDownloadLimitState.value !== 0) window.localStorage.setItem(TRANSFER_DOWNLOAD_LIMIT_KEY, String(transferDownloadLimitState.value));
    else window.localStorage.removeItem(TRANSFER_DOWNLOAD_LIMIT_KEY);
    if (sftpCompatModeState.value) window.localStorage.setItem(SFTP_COMPAT_MODE_KEY, "1");
    else window.localStorage.removeItem(SFTP_COMPAT_MODE_KEY);
    if (sftpNameEncodingState.value !== "auto") window.localStorage.setItem(SFTP_NAME_ENCODING_KEY, sftpNameEncodingState.value);
    else window.localStorage.removeItem(SFTP_NAME_ENCODING_KEY);
    // 压缩传输（M33）：默认 auto/默认 64 时不落键，老用户不被钉死。
    if (transferCompressModeState.value !== "auto") window.localStorage.setItem(TRANSFER_COMPRESS_MODE_KEY, transferCompressModeState.value);
    else window.localStorage.removeItem(TRANSFER_COMPRESS_MODE_KEY);
    if (transferCompressThresholdState.value !== 64) window.localStorage.setItem(TRANSFER_COMPRESS_THRESHOLD_KEY, String(transferCompressThresholdState.value));
    else window.localStorage.removeItem(TRANSFER_COMPRESS_THRESHOLD_KEY);
    if (transferDuplicateState.value !== "rename") window.localStorage.setItem(TRANSFER_DUPLICATE_KEY, transferDuplicateState.value);
    else window.localStorage.removeItem(TRANSFER_DUPLICATE_KEY);
    if (!suggestionsEnabledState.value) window.localStorage.setItem(SUGGESTIONS_ENABLED_KEY, "0");
    else window.localStorage.removeItem(SUGGESTIONS_ENABLED_KEY);
    if (suggestionMinCharsState.value !== 1) window.localStorage.setItem(SUGGESTIONS_MIN_CHARS_KEY, String(suggestionMinCharsState.value));
    else window.localStorage.removeItem(SUGGESTIONS_MIN_CHARS_KEY);
    if (suggestionMaxCharsState.value !== 64) window.localStorage.setItem(SUGGESTIONS_MAX_CHARS_KEY, String(suggestionMaxCharsState.value));
    else window.localStorage.removeItem(SUGGESTIONS_MAX_CHARS_KEY);
  } catch {
    // opaque origin：缓存跳过，内存态仍支撑本次会话。
  }
}

async function syncPrefs() {
  cachePrefs();
  try {
    await window.dbxPlugin.invoke("local/preferences/set", {
      downloadDir: downloadDirState.value,
      downloadUseDefaultDir: downloadUseDefaultState.value,
      downloadConflictPolicy: downloadConflictState.value,
      transfer_concurrency: transferConcurrencyState.value,
      transfer_duplicate_policy: transferDuplicateState.value,
      transfer_max_active: transferMaxActiveState.value,
      transfer_download_limit_kib: transferDownloadLimitState.value,
      sftp_compat_mode: sftpCompatModeState.value,
      sftp_name_encoding: sftpNameEncodingState.value,
      transfer_compress_mode: transferCompressModeState.value,
      transfer_compress_threshold_mib: transferCompressThresholdState.value,
      history_suggestions_enabled: suggestionsEnabledState.value,
      history_suggestion_min_chars: suggestionMinCharsState.value,
      history_suggestion_max_chars: suggestionMaxCharsState.value,
    });
    // 存储迁移批 3：RPC 成功即镜像同一份 14 键子集（云同步载荷；本键无设备
    // 本地字段，localShell 等不在内）。
    persistPreferencesMirror({
      downloadDir: downloadDirState.value,
      downloadUseDefaultDir: downloadUseDefaultState.value,
      downloadConflictPolicy: downloadConflictState.value,
      transfer_concurrency: transferConcurrencyState.value,
      transfer_duplicate_policy: transferDuplicateState.value,
      transfer_max_active: transferMaxActiveState.value,
      transfer_download_limit_kib: transferDownloadLimitState.value,
      sftp_compat_mode: sftpCompatModeState.value,
      sftp_name_encoding: sftpNameEncodingState.value,
      transfer_compress_mode: transferCompressModeState.value,
      transfer_compress_threshold_mib: transferCompressThresholdState.value,
      history_suggestions_enabled: suggestionsEnabledState.value,
      history_suggestion_min_chars: suggestionMinCharsState.value,
      history_suggestion_max_chars: suggestionMaxCharsState.value,
    });
  } catch {
    // 旧 sidecar 无此方法：本次会话内存态兜底（镜像不写，等下次成功）。
  }
}

function hydratePrefs(): Promise<void> {
  // Promise 记忆而非布尔：并发调用（onMounted 与本地终端直通分支）共享同一
  // 次加载，直通分支 await 它时偏好保证已就绪。
  prefsHydrated ??= hydratePrefsOnce();
  return prefsHydrated;
}

async function hydratePrefsOnce() {
  try {
    downloadDirState.value = window.localStorage.getItem(DOWNLOAD_DIR_KEY)?.trim() || "";
    downloadUseDefaultState.value = window.localStorage.getItem(DOWNLOAD_USE_DEFAULT_KEY) !== "0";
    downloadConflictState.value = sanitizeConflictPolicy(window.localStorage.getItem(DOWNLOAD_CONFLICT_KEY));
    transferConcurrencyState.value = clampTransferConcurrency(window.localStorage.getItem(TRANSFER_CONCURRENCY_KEY) ?? undefined);
    transferDuplicateState.value = sanitizeTransferDuplicatePolicy(window.localStorage.getItem(TRANSFER_DUPLICATE_KEY));
    transferMaxActiveState.value = clampTransferMaxActive(window.localStorage.getItem(TRANSFER_MAX_ACTIVE_KEY) ?? undefined);
    transferDownloadLimitState.value = clampTransferDownloadLimit(window.localStorage.getItem(TRANSFER_DOWNLOAD_LIMIT_KEY) ?? undefined);
    sftpCompatModeState.value = window.localStorage.getItem(SFTP_COMPAT_MODE_KEY) === "1";
    sftpNameEncodingState.value = sanitizeNameEncoding(window.localStorage.getItem(SFTP_NAME_ENCODING_KEY));
    transferCompressModeState.value = sanitizeTransferCompressMode(window.localStorage.getItem(TRANSFER_COMPRESS_MODE_KEY));
    transferCompressThresholdState.value = sanitizeTransferCompressThresholdMib(window.localStorage.getItem(TRANSFER_COMPRESS_THRESHOLD_KEY) ?? undefined);
    suggestionsEnabledState.value = window.localStorage.getItem(SUGGESTIONS_ENABLED_KEY) !== "0";
    suggestionMinCharsState.value = clampSuggestionMinChars(window.localStorage.getItem(SUGGESTIONS_MIN_CHARS_KEY));
    suggestionMaxCharsState.value = clampSuggestionMaxChars(window.localStorage.getItem(SUGGESTIONS_MAX_CHARS_KEY));
  } catch {
    // 同上：等待 sidecar 权威值。
  }
  try {
    const prefs = await window.dbxPlugin.invoke<{
      downloadDir?: unknown;
      downloadUseDefaultDir?: unknown;
      downloadConflictPolicy?: unknown;
      localShell?: unknown;
      localShellIntegration?: unknown;
      action_links_enabled?: unknown;
      action_links_matchers?: unknown;
      terminal_show_line_numbers?: unknown;
      terminal_show_timestamps?: unknown;
      terminal_timestamp_format?: unknown;
      transfer_concurrency?: unknown;
      transfer_duplicate_policy?: unknown;
      transfer_max_active?: unknown;
      transfer_download_limit_kib?: unknown;
      sftp_compat_mode?: unknown;
      sftp_name_encoding?: unknown;
      transfer_compress_mode?: unknown;
      transfer_compress_threshold_mib?: unknown;
      history_suggestions_enabled?: unknown;
      history_suggestion_min_chars?: unknown;
      history_suggestion_max_chars?: unknown;
      ctx_search_engines?: unknown;
      wallpaper_enabled?: unknown;
      wallpaper_opacity?: unknown;
      rdp_experimental_enabled?: unknown;
      localShellCwd?: unknown;
      localShellEnv?: unknown;
    }>("local/preferences/get", {});
    // 背景图本体与偏好同拉（旧 sidecar 无 wallpaper/* 时静默缺席）。
    void loadWallpaperImage();
    if (typeof prefs.downloadDir === "string") downloadDirState.value = prefs.downloadDir.trim();
    if (typeof prefs.downloadUseDefaultDir === "boolean") downloadUseDefaultState.value = prefs.downloadUseDefaultDir;
    if (prefs.downloadConflictPolicy !== undefined) downloadConflictState.value = sanitizeConflictPolicy(prefs.downloadConflictPolicy);
    if (typeof prefs.localShell === "string") localShellPref.value = prefs.localShell;
    if (typeof prefs.localShellIntegration === "boolean") localShellIntegrationPref.value = prefs.localShellIntegration;
    // 启动目录/环境变量：结构不合法静默回落默认（旧 sidecar 无键 = undefined）。
    if (typeof prefs.localShellCwd === "string") localShellCwdPref.value = prefs.localShellCwd;
    if (Array.isArray(prefs.localShellEnv)) {
      localShellEnvPref.value = prefs.localShellEnv
        .filter((entry): entry is { name: unknown; value: unknown } => typeof entry === "object" && entry !== null && "name" in entry)
        .map((entry) => ({ name: typeof entry.name === "string" ? entry.name : "", value: typeof entry.value === "string" ? entry.value : "" }));
    }
    // 动作链接 / gutter：键位缺省时保持内存默认（功能关闭），不无谓覆写。
    if (prefs.action_links_enabled !== undefined || prefs.action_links_matchers !== undefined) {
      actionLinksSettings.value = sanitizeActionLinksSettings({ enabled: prefs.action_links_enabled, matchers: prefs.action_links_matchers });
    }
    if (prefs.terminal_show_line_numbers !== undefined || prefs.terminal_show_timestamps !== undefined || prefs.terminal_timestamp_format !== undefined) {
      gutterSettings.value = sanitizeGutterSettings({
        showLineNumbers: prefs.terminal_show_line_numbers,
        showTimestamps: prefs.terminal_show_timestamps,
        timestampFormat: prefs.terminal_timestamp_format,
      });
    }
    if (prefs.transfer_concurrency !== undefined) transferConcurrencyState.value = clampTransferConcurrency(prefs.transfer_concurrency);
    if (prefs.transfer_duplicate_policy !== undefined) transferDuplicateState.value = sanitizeTransferDuplicatePolicy(prefs.transfer_duplicate_policy);
    if (prefs.transfer_max_active !== undefined) transferMaxActiveState.value = clampTransferMaxActive(prefs.transfer_max_active);
    if (prefs.transfer_download_limit_kib !== undefined) transferDownloadLimitState.value = clampTransferDownloadLimit(prefs.transfer_download_limit_kib);
    if (prefs.sftp_compat_mode !== undefined) sftpCompatModeState.value = prefs.sftp_compat_mode === true;
    if (prefs.transfer_compress_mode !== undefined) transferCompressModeState.value = sanitizeTransferCompressMode(prefs.transfer_compress_mode);
    if (prefs.transfer_compress_threshold_mib !== undefined) transferCompressThresholdState.value = sanitizeTransferCompressThresholdMib(prefs.transfer_compress_threshold_mib);
    if (prefs.sftp_name_encoding !== undefined) sftpNameEncodingState.value = sanitizeNameEncoding(prefs.sftp_name_encoding);
    if (prefs.history_suggestions_enabled !== undefined) suggestionsEnabledState.value = prefs.history_suggestions_enabled === true;
    if (prefs.history_suggestion_min_chars !== undefined) suggestionMinCharsState.value = clampSuggestionMinChars(prefs.history_suggestion_min_chars);
    if (prefs.history_suggestion_max_chars !== undefined) suggestionMaxCharsState.value = clampSuggestionMaxChars(prefs.history_suggestion_max_chars);
    // 在线搜索引擎表：键缺省保持默认 Google（ctxSearchEngines 解析对空/非法行鲁棒）。
    if (typeof prefs.ctx_search_engines === "string") ctxSearchEnginesText.value = prefs.ctx_search_engines;
    // 背景图偏好：键缺省保持内存默认（关 / 45%）。
    if (typeof prefs.wallpaper_enabled === "boolean") wallpaperEnabled.value = prefs.wallpaper_enabled;
    if (prefs.wallpaper_opacity !== undefined) wallpaperOpacity.value = Math.min(90, Math.max(10, Math.round(Number(prefs.wallpaper_opacity) || 45)));
    // RDP 实验开关镜像（设置弹窗自持读写，这里只读快照供门控出口判断：
    // rdp/start 被拦时跳过已启用态的重复启用动作）。
    if (typeof prefs.rdp_experimental_enabled === "boolean") rdpExperimentalPref.value = prefs.rdp_experimental_enabled;
    // 存储迁移批 3（IMPL_PLAN_STORAGE_SYNC）：14 个传输/下载偏好键的镜像——
    // store 缺失从 sidecar 播种；漂移（云同步恢复后）则 store 赢：采纳镜像到
    // 状态并推回 sidecar（syncPrefs）。
    const mirrored = loadPreferencesMirror();
    const sidecarView = extractPreferencesMirror(prefs);
    if (mirrored === null) {
      persistPreferencesMirror(sidecarView);
    } else if (!preferencesMirrorEquals(mirrored, sidecarView)) {
      downloadDirState.value = mirrored.downloadDir;
      downloadUseDefaultState.value = mirrored.downloadUseDefaultDir;
      downloadConflictState.value = mirrored.downloadConflictPolicy;
      transferConcurrencyState.value = mirrored.transfer_concurrency;
      transferDuplicateState.value = mirrored.transfer_duplicate_policy;
      transferMaxActiveState.value = mirrored.transfer_max_active;
      transferDownloadLimitState.value = mirrored.transfer_download_limit_kib;
      sftpCompatModeState.value = mirrored.sftp_compat_mode;
      sftpNameEncodingState.value = mirrored.sftp_name_encoding;
      transferCompressModeState.value = mirrored.transfer_compress_mode;
      transferCompressThresholdState.value = mirrored.transfer_compress_threshold_mib;
      suggestionsEnabledState.value = mirrored.history_suggestions_enabled;
      suggestionMinCharsState.value = mirrored.history_suggestion_min_chars;
      suggestionMaxCharsState.value = mirrored.history_suggestion_max_chars;
      void syncPrefs();
    }
    cachePrefs();
  } catch {
    // 旧 sidecar：保留 localStorage 种子或默认。
  }
}

// 建议长度上下限钳制已下沉 lib/preferencesMirror（存储迁移批 3）。
// 「使用默认地址」关闭时，下载/导出前弹出目录选择小窗。resolve 语义：
// { dir, setDefault } = 用户确认（dir 空串 = 默认下载目录；setDefault =
// 勾选了「将此次目录设为默认地址」）；undefined = 取消本次下载。
interface DownloadPrompt {
  fileName: string;
  dir: string;
  setDefault: boolean;
  resolve: (result: { dir: string; setDefault: boolean } | undefined) => void;
}
const downloadPrompt = ref<DownloadPrompt | null>(null);

// 单槽弹窗互斥（与 useUploadChain 的重复询问同款）：并发任务同时触发询问时，
// 后问覆盖槽位会让先问的 promise 永久挂起（该下载/上传静默卡死）。串成链，
// 后到者的询问等先到者结算完成后再占槽；弹窗 UI 保持一次只问一个。
let downloadPromptAskChain: Promise<unknown> = Promise.resolve();

// —— 「下载到…」记忆（issue #303）：按连接（“项目”）记住上次手动选择的 ——

// 落点，下次询问弹窗预填、目录选择器直接开在该处，不必每次从
// 「此电脑」根重新导航。登记键见 PLUGIN_STORE_KEYS；按连接动态键名登记
// 不进白名单，故单键 JSON 桶（同 ssh-docker-engine 先例）。
const DOWNLOAD_TO_DIR_KEY = "ssh-download-to-dir";

function loadDownloadToMemory(): Record<string, string> {
  try {
    return sanitizeDownloadToMemory(JSON.parse(pluginStore.getItem(DOWNLOAD_TO_DIR_KEY) || "{}"));
  } catch {
    return {};
  }
}

const downloadToMemory = ref(loadDownloadToMemory());

function persistDownloadToMemory() {
  try {
    pluginStore.setItem(DOWNLOAD_TO_DIR_KEY, JSON.stringify(downloadToMemory.value));
  } catch {
    // localStorage 不可用时记忆仅对当前会话生效。
  }
}

function askDownloadTarget(fileName: string): Promise<{ dir: string; setDefault: boolean } | undefined> {
  const asked = downloadPromptAskChain.then(
    () =>
      new Promise<{ dir: string; setDefault: boolean } | undefined>((resolve) => {
        downloadPrompt.value = {
          fileName,
          // #303：优先本连接上次「下载到」的落点，其次全局默认目录。
          dir: downloadToMemory.value[connectionId.value || "default"] || loadDownloadDir() || localDownloadDir.value,
          setDefault: false,
          resolve,
        };
      }),
  );
  downloadPromptAskChain = asked.catch(() => undefined);
  return asked;
}

function resolveDownloadPrompt(result?: { dir: string; setDefault: boolean }) {
  if (result?.dir) {
    // #303：手动选过的落点按连接记住（勾选「设为默认地址」时全局默认
    // 已同步回写，此处的连接级记忆与其并行不冲突）。
    downloadToMemory.value = rememberDownloadToDir(
      downloadToMemory.value,
      connectionId.value || "default",
      result.dir,
    );
    persistDownloadToMemory();
  }
  downloadPrompt.value?.resolve(result);
  downloadPrompt.value = null;
}

// 勾选「设为默认地址」后的闭环回写：目录成为新默认 + 自动打开
// 「使用默认地址」开关（设置页草稿同步，弹窗开着也能立即看到）。
function applyChosenDirAsDefault(dir: string) {
  const normalized = dir.trim();
  if (normalized) {
    persistDownloadDir(normalized);
    settingsDialog.value?.setDownloadDirDraft(normalized);
  }
  persistDownloadUseDefaultDir(true);
  settingsDialog.value?.setDownloadUseDefaultDraft(true);
}

// 「浏览」按钮打开应用内目录选择器（FolderPickerDialog，sidecar 列本机
// 目录）：沙箱 iframe 没有目录选择 API，原生系统对话框有窗口层级问题。
// target 记录选中值回填到哪——下载询问弹窗还是设置页草稿。
const folderPickerTarget = ref<"prompt" | "settings" | null>(null);

function onFolderPicked(path: string) {
  if (folderPickerTarget.value === "prompt" && downloadPrompt.value) {
    downloadPrompt.value.dir = path;
  } else if (folderPickerTarget.value === "settings") {
    settingsDialog.value?.setDownloadDirDraft(path);
  }
  folderPickerTarget.value = null;
}

// 「询问我」冲突策略：目标目录已有同名文件时弹确认（自动重命名/覆盖/取消）。
interface DownloadConflictPrompt {
  fileName: string;
  path: string;
  resolve: (choice: "rename" | "overwrite" | undefined) => void;
}
const downloadConflictPrompt = ref<DownloadConflictPrompt | null>(null);

let downloadConflictAskChain: Promise<unknown> = Promise.resolve();

function askDownloadConflict(fileName: string, path: string) {
  const asked = downloadConflictAskChain.then(
    () =>
      new Promise<"rename" | "overwrite" | undefined>((resolve) => {
        downloadConflictPrompt.value = { fileName, path, resolve };
      }),
  );
  downloadConflictAskChain = asked.catch(() => undefined);
  return asked;
}

function resolveDownloadConflict(choice: "rename" | "overwrite" | undefined) {
  downloadConflictPrompt.value?.resolve(choice);
  downloadConflictPrompt.value = null;
}

// 落盘前的冲突解析：返回传给后端的冲突模式，undefined = 用户取消。
// rename/overwrite 策略直接放行；ask 仅在确实撞名时打断，预检失败不阻断。
async function resolveDownloadConflictFor(dir: string, fileName: string): Promise<"rename" | "overwrite" | undefined> {
  const policy = loadDownloadConflictPolicy();
  if (policy !== "ask") return policy;
  const targetDir = dir || loadDownloadDir() || localDownloadDir.value;
  if (!targetDir) return "rename";
  try {
    const probe = await window.dbxPlugin.invoke<{ exists: boolean; path: string }>("local/fs/exists", { dir: targetDir, name: fileName });
    if (!probe.exists) return "rename";
    return await askDownloadConflict(fileName, probe.path);
  } catch {
    return "rename";
  }
}


/**
 * 终端行为落地：把行为偏好写进 xterm 选项。字体/行高/字间距等外观项不在此处
 * （见 applyTerminalAppearance），这里只管行为类选项。
 */
function applyTerminalBehavior() {
  if (!terminal) return;
  const patch = terminalBehaviorOptionPatch(terminalBehavior.value);
  terminal.options.scrollback = patch.scrollback;
  terminal.options.scrollOnUserInput = patch.scrollOnUserInput;
  terminal.options.wordSeparator = patch.wordSeparator;
  terminal.options.ignoreBracketedPasteMode = patch.ignoreBracketedPasteMode;
  terminal.options.macOptionIsMeta = patch.macOptionIsMeta;
}

/** 行为设置局部更新（设置页控件）：归一化 → 持久化 → 即时生效。 */
// 布局方向偏好改动（issue #187）：轴向切换后终端/SFTP 尺寸变化，重排 xterm。
// 持久化由 WORKBENCH_LAYOUT watch 统一写穿。
function setPaneDirection(value: PaneDirectionPref) {
  if (paneDirection.value === value) return;
  paneDirection.value = value;
  scheduleFit();
}

function updateTerminalBehavior(patch: Partial<TerminalBehaviorSettings>) {
  const next = sanitizeTerminalBehavior({ ...terminalBehavior.value, ...patch });
  const copyChanged = next.copyOnSelect !== terminalBehavior.value.copyOnSelect;
  terminalBehavior.value = next;
  persistTerminalBehavior(next);
  applyTerminalBehavior();
  // 无折行开关/列数变化即时生效：主终端经 scheduleFit（debounce+零尺寸守卫）
  // 重排，副屏逐一 fit+抬列并补发 PTY resize（issue #306）。
  scheduleFit();
  splitPane.resyncPaneWidths();
  // 选中复制沿用既有即时反馈文案。
  if (copyChanged) {
    showNotice(t(next.copyOnSelect ? "terminalSelectCopy.enabledNotice" : "terminalSelectCopy.disabledNotice"));
  }
}

/** 快捷键绑定更新：归一化 → 持久化。派发每次按键实时读表，无需重挂钩子。 */
function updateTerminalHotkeys(bindings: TerminalHotkeyBindings) {
  const next = sanitizeTerminalHotkeys(bindings, applePlatform);
  terminalHotkeys.value = next;
  persistTerminalHotkeys(next);
}

function startDividerDrag(event: PointerEvent) {
  const container = paneContainer.value;
  if (!container) return;
  const pointerId = event.pointerId;
  // 纵向布局（强制上下或窄屏断点）把手沿 Y 轴拖拽：按下时定轴，拖动中不变。
  const vertical = currentPaneDirection() === "column";
  const move = (next: PointerEvent) => {
    if (next.pointerId !== pointerId) return;
    const bounds = container.getBoundingClientRect();
    if (vertical) {
      // splitRatio 是终端占比；纵向终端恒在上，把手下移 = 终端变高。
      const fromTop = ((next.clientY - bounds.top) / bounds.height) * 100;
      splitRatio.value = Math.max(35, Math.min(80, fromTop));
    } else {
      const fromLeft = ((next.clientX - bounds.left) / bounds.width) * 100;
      const terminalPercent = paneOrder.value === "terminal-left" ? fromLeft : 100 - fromLeft;
      splitRatio.value = Math.max(35, Math.min(80, terminalPercent));
    }
    scheduleFit();
  };
  // pointercancel 触发时指针已被移出 active 集合：releasePointerCapture 对非
  // active 指针会抛 NotFoundError，必须先摘监听、再守卫释放，否则监听器泄漏、
  // 容器内后续鼠标移动会持续重算分栏（触屏拖动被浏览器接管时必现）。
  const release = (next: PointerEvent) => {
    if (next.pointerId !== pointerId) return;
    container.removeEventListener("pointermove", move);
    container.removeEventListener("pointerup", release);
    container.removeEventListener("pointercancel", release);
    if (container.hasPointerCapture(pointerId)) {
      try { container.releasePointerCapture(pointerId); } catch { /* 已被隐式释放 */ }
    }
    persistState();
  };
  container.setPointerCapture(pointerId);
  container.addEventListener("pointermove", move);
  container.addEventListener("pointerup", release);
  container.addEventListener("pointercancel", release);
}

// 分栏把手键盘通道（pointer 拖拽对键盘用户不可达）：横向布局左右方向键
// ±16px，纵向布局上下方向键 ±16px，Shift 加速 ×3。`delta > 0` 表示「把手
// 向右/向下移」（终端占比随之增大/减小由 nudgeSplitDivider 按轴解释）。
const DIVIDER_KEY_STEP_PX = 16;
function onDividerKeydown(event: KeyboardEvent, nudge: (deltaPx: number) => void) {
  const vertical = currentPaneDirection() === "column";
  const horizontalKeys = event.key === "ArrowLeft" || event.key === "ArrowRight";
  const verticalKeys = event.key === "ArrowUp" || event.key === "ArrowDown";
  if (vertical ? !verticalKeys : !horizontalKeys) return;
  event.preventDefault();
  const magnitude = event.shiftKey ? DIVIDER_KEY_STEP_PX * 3 : DIVIDER_KEY_STEP_PX;
  const forward = vertical ? event.key === "ArrowDown" : event.key === "ArrowRight";
  nudge(forward ? magnitude : -magnitude);
}

function nudgeSplitDivider(deltaPx: number) {
  const container = paneContainer.value;
  if (!container) return;
  const bounds = container.getBoundingClientRect();
  // splitRatio 是终端占比：横向 terminal-left 时把手右移 = 终端变宽（sftp-left
  // 反向）；纵向终端恒在上，把手下移 = 终端变高。
  if (currentPaneDirection() === "column") {
    if (!bounds.height) return;
    splitRatio.value = Math.max(35, Math.min(80, splitRatio.value + (deltaPx / bounds.height) * 100));
  } else {
    if (!bounds.width) return;
    const sign = paneOrder.value === "terminal-left" ? 1 : -1;
    splitRatio.value = Math.max(35, Math.min(80, splitRatio.value + (deltaPx / bounds.width) * 100 * sign));
  }
  scheduleFit();
  persistState();
}


// 文件预览：收口在 composables/useFilePreview。
const {
  previewOpen, previewTitle, previewText, previewLoading, previewPath, previewSize,
  previewEditable, previewDraft, previewSaving, previewMode, previewImageUrl,
  previewImageZoomed, previewTruncated, previewDirty, previewEditableAllowed, jsonPreviewState,
  multiPreviewOpen, multiPreviewPath,
  openEntry, openImagePreview, closePreview, closeMultiFormatPreview, beginPreviewEdit, cancelPreviewEdit, savePreview,
  MAX_INLINE_PREVIEW_BYTES,
} = useFilePreview({
  t, showNotice, showError, session, sudoMode, canWrite,
  doubleClickAction: sftpDoubleClickAction,
  openExternal: (entry) => openExternalDefault(entry as SftpEntry),
  loadDirectory: (path?: string) => loadDirectory(path),
  downloadEntry: (entry, forceSudo?: boolean) => downloadEntry(entry, forceSudo),
  pathFromUri,
});
// 预览最大化：普通预览与多格式预览共用一个会话级开关（不跨重启持久化）。
const previewMaximized = ref(false);
// 多格式预览弹窗的下载/标题辅助：条目对象不在手（路径驱动），构造最小 entry
// 复用既有 downloadEntry 车道（sudo 模式 + 可写时自动走 sudo 下载）。
function previewFileLabel(path: string | null): string {
  return path ? path.split(/[\\/]/).pop() ?? path : "";
}
function downloadMultiPreview(path: string) {
  void downloadEntry({ uri: path, name: previewFileLabel(path), kind: "file" }, sudoMode.value && canWrite.value);
}
// 压缩/解压：行内归档与解包收口在 composables/useSftpArchive。
const {
  archiveBusy,
  isArchiveName,
  archiveDirectoryName,
  archiveEntry,
  extractEntry,
} = useSftpArchive({
  t, showNotice, showError, session, currentPath, pathFromUri, joinRemote, loadDirectory,
  closeFileMenu: () => { fileMenu.value = undefined; },
});

// —— 打开方式子菜单与自定义编辑器命令（编辑器映射增强）——
// 子菜单 = 系统默认 + sidecar 探测到的可用编辑器 + 用户自定义命令，选中即开
// （一次性，不写关联）；持久化关联走设置弹窗或自定义命令弹窗的「记住为默认」。
const availableExternalEditors = computed(() => externalEditors.value.filter((editor) => editor.available));
/** 当前文件按关联/默认解析到的编辑器 id（子菜单打勾标识；system 返回空串）。 */
function mappedEditorIdFor(fileName: string): string {
  const resolved = resolveEditorForFile(fileName, editorConfig.value, externalEditors.value);
  return resolved.kind === "system" ? "" : resolved.editor.id;
}
function openWithSystemEntry(entry: SftpEntry) {
  void openInExternalEditor(entry, { kind: "system" });
}
/** 双击=外部编辑器（设置·传输「文件浏览」）：按关联/默认解析后直接走
 *  下载副本 → 监听 → 本机打开同一条链；无本机下载目录或连接只读时返回 false，
 *  由预览层静默回落（与「编辑」不可编辑时的回落语义一致）。 */
function openExternalDefault(entry: SftpEntry): boolean {
  if (!canWrite.value || !localCanSave.value) return false;
  void openInExternalEditor(entry, resolveEditorForFile(entry.name, editorConfig.value, externalEditors.value));
  return true;
}
function openWithKnownEntry(entry: SftpEntry, editor: KnownEditor) {
  void openInExternalEditor(entry, { kind: "known", editor });
}
function openWithCustomEntry(entry: SftpEntry, editor: CustomEditor) {
  void openInExternalEditor(entry, { kind: "custom", editor });
}

/** 预览弹窗只有远端路径：构造最小 entry 复用右键「打开方式」同一条下载/监听链。 */
function previewEntryFromPath(path: string): SftpEntry {
  return { uri: path, name: previewFileLabel(path), kind: "file" };
}
function openPreviewInLocalEditor(path: string, editor: ResolvedEditor) {
  if (!path) return;
  void openInExternalEditor(previewEntryFromPath(path), editor);
}
function beginPreviewCustomCommand(path: string) {
  if (!path) return;
  beginCustomEditorCommand(previewEntryFromPath(path));
}
function openPreviewWith(editor: ResolvedEditor) {
  openPreviewInLocalEditor(previewPath.value, editor);
}
function openMultiPreviewWith(editor: ResolvedEditor) {
  openPreviewInLocalEditor(multiPreviewPath.value ?? "", editor);
}
function customCommandForPreview() {
  beginPreviewCustomCommand(previewPath.value);
}
function customCommandForMultiPreview() {
  beginPreviewCustomCommand(multiPreviewPath.value ?? "");
}
// 自定义编辑器命令弹窗：命令串由 sidecar argv 化执行（不过 shell），
// 「记住为默认」写入 {pattern → customId} 关联（pattern 取文件扩展名掩码）。
const customEditorOpen = ref(false);
const customEditorEntry = ref<SftpEntry>();
const customEditorName = ref("");
const customEditorCommand = ref("");
const customEditorRemember = ref(true);
const customEditorPattern = computed(() =>
  customEditorEntry.value ? defaultPatternFor(customEditorEntry.value.name) : "*",
);
function beginCustomEditorCommand(entry: SftpEntry) {
  customEditorEntry.value = entry;
  customEditorName.value = "";
  customEditorCommand.value = "";
  customEditorRemember.value = true;
  customEditorOpen.value = true;
}
async function commitCustomEditor() {
  const entry = customEditorEntry.value;
  const command = customEditorCommand.value.trim();
  if (!entry || !command) return;
  const id = newCustomEditorId();
  const name = customEditorName.value.trim() || command.split(/\s+/)[0] || id;
  const next = sanitizeEditorConfig(editorConfig.value);
  next.customEditors = [...next.customEditors, { id, name, command }];
  if (customEditorRemember.value) {
    const pattern = defaultPatternFor(entry.name);
    next.associations = [
      ...next.associations.filter((assoc) => assoc.pattern.toLowerCase() !== pattern.toLowerCase()),
      { pattern, customId: id },
    ];
  }
  updateEditorConfig(next);
  customEditorOpen.value = false;
  await openInExternalEditor(entry, { kind: "custom", editor: { id, name, command } });
}

/** 设置弹窗的外部编辑器适配器：权威态在本域（pluginStore 单键 + 探测缓存）。 */
const editorPrefsAdapter = {
  loadConfig: () => editorConfig.value,
  persistConfig: (value: EditorConfig) => updateEditorConfig(value),
  loadEditors: () => externalEditors.value,
  reloadEditors: () => ensureExternalEditors(),
};

// 行内重命名：提交/短路语义收口在 composables/useSftpRename。
const {
  renamingPath,
  renameDraft,
  renameSubmitting,
  beginRename,
  commitRename,
} = useSftpRename({
  t, showError, session, canWrite, sudoMode, selectedPath, currentPath, pathFromUri, joinRemote, loadDirectory,
});

// 新建目录对话框收口在 composables/useSftpCreateDirectory。
const {
  operationDialog,
  operationDraft,
  createDirectory,
} = useSftpCreateDirectory({ showError, session, sudoMode, currentPath, joinRemote, loadDirectory });


// ---------------------------------------------------------------------------
// SFTP 面板：搜索/多选/批量/新建文件/属性/路径历史/复制粘贴
// ---------------------------------------------------------------------------

// 路径历史：存储/记录/弹层开关收口在 composables/useSftpPathHistory。
const {
  pathHistoryOpen,
  pathHistories,
  currentPathHistory,
  rememberPathHistory,
  togglePathHistoryMenu,
} = useSftpPathHistory({ connectionId, closeToolbarPopovers });

// ---------------------------------------------------------------------------
// SFTP 路径书签（存储迁移批 1）：权威在 pluginStore（宿主 ui-storage.json，随
// DBX secrets 同步加密上云）；sidecar sftp/bookmarks/list 仅作首次拉取的一次性
// 搬迁种子。星标收藏 + 路径弹层跳转/删除。
// ---------------------------------------------------------------------------

async function refreshBookmarks() {
  const stored = loadSftpBookmarksFromStore();
  if (stored !== null) {
    sftpBookmarks.value = stored;
    return;
  }
  try {
    // 键缺失 = 未迁移：sidecar 清单（含空表）一次性搬入并落键。
    sftpBookmarks.value = persistSftpBookmarks(await listBookmarks());
  } catch {
    // 后端未升级/读取失败时保留既有列表（optional 特性静默降级，不阻塞路径栏）。
  }
}

function toggleBookmarkSave() {
  if (!connected.value) return;
  if (bookmarkSaveOpen.value) {
    bookmarkSaveOpen.value = false;
    return;
  }
  closeToolbarPopovers();
  bookmarkLabelDraft.value = defaultBookmarkLabel(currentPath.value);
  bookmarkSaveOpen.value = true;
}

async function confirmBookmarkSave() {
  if (!connected.value || bookmarkSaving.value) return;
  const input = { label: bookmarkLabelDraft.value, path: currentPath.value };
  // 前端先行校验（与后端同规则）：label 空/超长/重复、path 空/超长、超上限。
  const localError = validateBookmarkInput(input, sftpBookmarks.value);
  if (localError) {
    showNotice(t(`sftpBookmark.error.${localError}`, localError === "limitReached" ? { limit: SFTP_BOOKMARKS_LIMIT } : {}));
    return;
  }
  bookmarkSaving.value = true;
  try {
    const { bookmarks, bookmark } = upsertBookmark(sftpBookmarks.value, input);
    sftpBookmarks.value = persistSftpBookmarks(bookmarks);
    bookmarkSaveOpen.value = false;
    showNotice(t("sftpBookmark.saved", { label: bookmark.label }));
  } catch (cause) {
    showError(cause);
  } finally {
    bookmarkSaving.value = false;
  }
}

async function removeBookmark(bookmark: SftpBookmark) {
  sftpBookmarks.value = persistSftpBookmarks(removeBookmarkFromList(sftpBookmarks.value, bookmark.id));
  showNotice(t("sftpBookmark.deleted"));
}

// 连接建立后拉取书签（全局共享，不随会话清空）；打开路径弹层时刷新兜底。
watch(connected, (value) => {
  if (value) void refreshBookmarks();
});
watch(pathHistoryOpen, (open) => {
  if (open) void refreshBookmarks();
});


// 删除与批量操作：收口在 composables/useSftpDelete。
const {
  confirmDelete,
  confirmBatchDelete,
  batchArchive,
} = useSftpDelete({
  t, showNotice, showError, session, sudoMode, currentPath,
  deleteTarget, deleteSubmitting, batchDeleteOpen, batchDeleteSubmitting, batchProgress,
  selectedEntries, pathFromUri, joinRemote, loadDirectory,
  clearRowSelection: () => clearRowSelection(),
  archiveBusy,
  // +W03：批删返回后本地对账（零重列），RPC 异常时 composable 回退全量刷新。
  onDeleted: (deletedPaths) => reconcileSftpDeletion(deletedPaths),
});

// +W03：批删后的本地对账——按后端确认的 deleted 路径，从目录列表/选中集合/
// 侧栏目录树同步摘除（零重列）。失败项不在 deleted 里，保持选中以便重试。
function reconcileSftpDeletion(deletedPaths: string[]) {
  const { kept, removedUris } = pruneDeletedEntries(entries.value, deletedPaths, pathFromUri);
  entries.value = kept;
  if (removedUris.length) {
    selectedUris.value = pruneDeletedUris(selectedUris.value, removedUris);
    if (selectedPath.value && removedUris.includes(selectedPath.value)) selectedPath.value = "";
    if (lastClickedUri.value && removedUris.includes(lastClickedUri.value)) lastClickedUri.value = "";
  }
  pruneTreePaths(sftpTree.value, deletedPaths);
}

function openNewFileDialog() {
  if (!connected.value || !canWrite.value) return;
  newFileDraft.value = "";
  newFileDialog.value = true;
}

async function createNewFile() {
  const sessionId = session.value?.sessionId;
  const name = newFileDraft.value.trim();
  if (!sessionId || !name || newFileSubmitting.value) return;
  newFileSubmitting.value = true;
  try {
    await window.dbxPlugin.invoke(sudoMode.value ? "sudo/touch" : "sftp/touch", {
      sessionId,
      path: joinRemote(currentPath.value, name),
    });
    newFileDialog.value = false;
    showNotice(t("sftpNewFile.done", { name }));
    await loadDirectory();
  } catch (cause) {
    showError(cause);
  } finally {
    newFileSubmitting.value = false;
  }
}

async function openAttributes(entry: SftpEntry) {
  const sessionId = session.value?.sessionId;
  if (!sessionId) return;
  fileMenu.value = undefined;
  attrsTarget.value = entry;
  attrsInfo.value = undefined;
  attrsMode.value = entry.permissions || "";
  attrsLoading.value = true;
  try {
    attrsInfo.value = await window.dbxPlugin.invoke<SftpStatInfo>(sudoMode.value ? "sudo/stat" : "sftp/stat", {
      sessionId,
      path: pathFromUri(entry.uri),
    });
    if (attrsInfo.value?.mode) attrsMode.value = attrsInfo.value.mode;
  } catch (cause) {
    showError(cause);
  } finally {
    attrsLoading.value = false;
  }
}

function closeAttributes() {
  attrsTarget.value = undefined;
  attrsInfo.value = undefined;
}

async function saveAttributesPermissions() {
  const sessionId = session.value?.sessionId;
  const entry = attrsTarget.value;
  const mode = attrsMode.value.trim();
  if (!sessionId || !entry || !mode || attrsSubmitting.value) return;
  attrsSubmitting.value = true;
  try {
    await window.dbxPlugin.invoke(sudoMode.value ? "sudo/chmod" : "sftp/chmod", {
      sessionId,
      path: pathFromUri(entry.uri),
      mode,
    });
    showNotice(t("permissionsUpdated"));
    if (attrsInfo.value) attrsInfo.value = { ...attrsInfo.value, mode };
    await loadDirectory();
  } catch (cause) {
    showError(cause);
  } finally {
    attrsSubmitting.value = false;
  }
}

function remoteBasename(path: string) {
  const index = path.lastIndexOf("/");
  return index < 0 ? path : path.slice(index + 1);
}

// 选中与剪贴板粘贴：收口在 composables/useSftpSelectionClipboard。
const {
  clearRowSelection,
  selectAllVisible,
  invertSelection,
  toggleFileCheck,
  toggleMasterCheck,
  onFileRowMousedown,
  selectFile,
  copySelectedEntries,
  pasteClipboard,
} = useSftpSelectionClipboard({
  t, showNotice, showError, session, canWrite, connectionId, currentPath,
  entries, visibleEntries, selectedPath, selectedUris, selectedUriSet, lastClickedUri,
  sftpClipboard, pasteBusy,
  fileMenu,
  closeFileMenu: () => { fileMenu.value = undefined; },
  joinRemote, remoteBasename, pathFromUri, loadDirectory,
});

// issue #360 续作：表头三态复选框。三态按「可见条目中被选中的数量」判定
// （lib/sftpCheckbox 有单测）；reka 的 checked 接受 "indeterminate" 表示半选。
const sftpMasterCheck = computed(() => {
  const total = visibleEntries.value.length;
  const state = masterCheckState(visibleEntries.value.filter((item) => selectedUriSet.value.has(item.uri)).length, total);
  return state === "all" ? true : state === "some" ? "indeterminate" : false;
});

// issue #360 框选（marquee）：几何/集合计算在 lib/sftpMarquee（有单测），
// 事件编排收口在 useSftpMarquee；选框覆盖层锚在 .file-table（已 position:relative）。
const fileTableEl = ref<HTMLElement | null>(null);
const { marqueeBox, onFileRowsPointerDown } = useSftpMarquee({
  fileRowsEl,
  fileTableEl,
  visibleEntries,
  rowHeight: sftpFileRowHeight,
  selectedUris,
  selectedPath,
  // 松开时把行尾锚点写回：随后 Shift+点击 从框选末行扩展。
  onAnchor: (uri) => {
    lastClickedUri.value = uri;
    selectedPath.value = uri;
  },
});

// R3-P2-5/#337：文件行键盘语义——Enter 打开恒定；重命名/删除走可自定义绑定
// （useSftpHotkeys，默认 F2/Delete）；决策为纯函数（lib/sftpHotkeys，有单测）。
function onFileRowKeydown(event: KeyboardEvent, entry: SftpEntry) {
  const action = decideFileRowAction(event.key, canWrite.value) === "open" ? "open" : decideSftpRowHotkey(event, sftpHotkeys.value, canWrite.value);
  if (!action) return;
  event.preventDefault();
  event.stopPropagation();
  if (action === "open") void openEntry(entry);
  else if (action === "rename") beginRename(entry);
  else deleteTarget.value = entry;
}

// #337-3：SFTP 面板级快捷键（F2/Delete/F5/Alt+↑/新建文件夹，可自定义）；文本输入
// 控件内不接管，行级已接管的键 stopPropagation 不会重复到这里。
function onSftpPaneKeydown(event: KeyboardEvent) {
  if (isTextEditingTarget(event.target)) return;
  // #360：Ctrl/Cmd+A 全选可见条目（A 是保留组合不入热键表；文本输入控件已在
  // 上面让路，终端 xterm 不在本面板子树内，不受影响）。
  if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key === "a" || event.key === "A")) {
    event.preventDefault();
    event.stopPropagation();
    selectAllVisible();
    return;
  }
  const action = decideSftpHotkey(event, sftpHotkeys.value, { canWrite: canWrite.value, connected: connected.value, selectionCount: selectedEntries.value.length, loading: loadingFiles.value, atRoot: currentPath.value === "/" });
  if (!action) return;
  event.preventDefault();
  event.stopPropagation();
  if (action === "rename") beginRename(selectedEntries.value[0]!);
  else if (action === "delete-single") deleteTarget.value = selectedEntries.value[0]!;
  else if (action === "delete-multi") batchDeleteOpen.value = true;
  else if (action === "refresh") void loadDirectory();
  else if (action === "go-up") goParent();
  else { operationDraft.value = ""; operationDialog.value = "mkdir"; }
}

// 外部编辑回传：watch 确认状态机/上传串行链收口在 composables/useExternalEdits。
const {
  externalEditBusy,
  activeExternalWatches,
  watchModifiedQueue,
  watchModifiedPrompt,
  watchConflictPrompt,
  resolveWatchConflictOverwrite,
  resolveWatchConflictCancel,
  alwaysUploadWatches,
  dismissWatchModified,
  uploadWatchedFileOnce,
  uploadWatchedFileAlways,
  handleWatchModified,
  joinLocalPath,
  openInExternalEditor,
  editorConfig,
  updateEditorConfig,
  externalEditors,
  ensureExternalEditors,
} = useExternalEdits({
  t, showNotice, showError, loadDirectory,
  session,
  sudoMode,
  openTransferPanel, transferTasks, pathFromUri, waitWhilePaused, cancelledTransferTasks, downloadChunkWaiters,
  waitForDownloadChunk: (taskId, offset) => waitForDownloadChunk(taskId, offset),
  waitForDownloadReady: (taskId, compression) => waitForDownloadReady(taskId, compression),
  probeLocalCapabilities: () => probeLocalCapabilities(),
  loadDownloadDir, copyTextToClipboard,
  closeFileMenu: () => { fileMenu.value = undefined; },
});


// 符号链接（P2-6）：对话框/提交/tooltip 缓存收口在 composables/useSymlink。
const {
  symlinkDialog,
  symlinkDraft,
  symlinkTargetDraft,
  symlinkSubmitting,
  linkTargets,
  beginSymlinkCreate,
  beginSymlinkEdit,
  commitSymlink,
  linkTargetTitle,
  hydrateLinkTargets,
} = useSymlink({ t, showError, session, currentPath, pathFromUri, joinRemote, loadDirectory });

const localDownloadDir = ref("");
const localCanSave = ref(false);
// 下载落盘链：收口在 composables/useSftpDownload。
const {
  probeLocalCapabilities,
  downloadEntry,
  waitForDownloadChunk,
  waitForDownloadReady,
  batchDownload,
  saveHostFile,
  revealTransferTarget,
  openTransferTarget,
} = useSftpDownload({
  t, showNotice, showError, session, entries, fileMenu,
  localDownloadDir, localCanSave,
  transferTasks, cancelledTransferTasks, downloadChunkWaiters, waitWhilePaused, waitForTransferCompletion,
  loadDownloadDir, loadDownloadUseDefaultDir, askDownloadTarget,
  applyChosenDirAsDefault, resolveDownloadConflictFor,
  openTransferPanel: () => openTransferPanel(),
  pathFromUri,
  // sudo 模式 + 可写连接时批量下载对普通文件走 sudo 车道（与右键单项一致）。
  sudoDownload: () => sudoMode.value && canWrite.value,
});

// 跨会话传输（issue #334 阶段 1）：右键「发送到会话…」经前端中继泵把选中
// 文件送到另一台在线服务器。下载腿/上传腿全部复用既有管线，编排收口在
// composables/useSftpRelay。
const {
  relayPrompt,
  relayTargets,
  relayTargetSession,
  relayTargetDir,
  relayBusy,
  openSendToSession,
  closeSendToSession,
  confirmSendToSession,
} = useSftpRelay({
  t, showNotice, showError, connected, session, currentPath,
  loadBatchTargets: async () => {
    await refreshBatchTargets();
    return batchTargets.value;
  },
  uploadSource,
  waitForDownloadChunk: (taskId, offset) => waitForDownloadChunk(taskId, offset),
  waitForDownloadReady: (taskId, compression) => waitForDownloadReady(taskId, compression),
  loadTransferConcurrency,
  joinRemote,
  pathFromUri,
  openTransferPanel: () => openTransferPanel(),
});

// —— 断点续传：暂停/恢复 + 可续传上传 ———


// —— 上传重复目标策略（P1-5）：上传前 sftp/exists 预检，按 transfer_duplicate_policy
// 决定重命名 / 覆盖 / 询问。询问弹窗支持「应用到全部」（批次内生效）。——

/** 批次级「应用到全部」决策：undefined = 尚未决定（逐个询问）。 */



/**
 * Focus the SFTP workbench itself when the user clicks its blank area. This
 * gives Ctrl/Cmd+V a stable native paste target without stealing focus from
 * path/search inputs or toolbar controls.
 */
function focusSftpPaneOnPointerDown(event: PointerEvent) {
  const target = event.target;
  if (target instanceof Element && target.closest("button, input, select, textarea, a, [contenteditable='true']")) return;
  sftpPane.value?.focus({ preventScroll: true });
}

// 上传链：五路上传入口/重复策略/拖拽落点收口在 composables/useUploadChain。
const {
  uploadInput,
  lzpackUploadInput,
  onLzpackUploadInput,
  folderUploadInput,
  folderUploadSupported,
  folderUploadProgress,
  fileBatchProgress,
  dropUploadPrompt,
  dropUploadTarget,
  dropCwdTarget,
  dropCwdTargetWire,
  dropUploadPathInput,
  dropUploadPathInputEl,
  uploadDuplicatePrompt,
  uploadDuplicateApplyAll,
  resolveUploadDuplicateName,
  resolveUploadDuplicate,
  onUploadInput,
  chooseFolderUpload,
  onFolderUploadInput,
  onSftpClipboardPaste,
  handleHostFileDrop,
  onDrop,
  onSftpDragEnter,
  onSftpDragLeave,
  onTerminalDragEnter,
  onTerminalDragLeave,
  onTerminalDrop,
  chooseUpload,
  confirmDropUpload,
  resolveDropUpload,
} = useUploadChain({
  t, showNotice, showError, session, connected, canWrite, currentPath, sftpHomePath,
  terminalCwd, sftpNameEncodingState, dragActive, terminalDragActive, sftpPaneOpen, terminalTransferBusy,
  uploadSource, loadTransferConcurrency, loadTransferMaxActive, loadTransferDuplicatePolicy, transferDuplicateState,
  transferTasks,
  terminal: () => terminal,
  loadDirectory,
  openTransferPanel,
  joinRemote,
  // 与 useTransferQueue 同源判定：sudo 模式 + 可写连接（UploadSudo 车道）。
  sudoUpload: () => sudoMode.value && canWrite.value,
});

// 沙箱 iframe 的剪贴板依赖注入：宿主桥是 optional 且现网宿主未提供，
// 缺失/拒绝时由 clipboardBridge 逐级降级（见 lib/clipboardBridge.ts）。
function clipboardDeps(): ClipboardDeps {
  return {
    bridge: window.dbxPlugin.clipboard ?? null,
    nativeClipboard: typeof navigator !== "undefined" ? (navigator as Navigator & { clipboard?: ClipboardDeps["nativeClipboard"] }).clipboard ?? null : null,
  };
}

async function copyTerminalSelection() {
  // 选区以菜单打开瞬间的快照优先：弹层接管焦点后实时 getSelection() 可能
  // 已被清空（clipboard 档直通路径不受影响，仍取实时选区）。
  const text = menuSelectionSnapshot.value || terminal?.getSelection() || "";
  menuSelectionSnapshot.value = "";
  // 无论成败都关菜单：静默早退会让菜单挂着，看起来像"复制无效"。
  terminalMenuOpen.value = false;
  if (!text) {
    showError(new Error(t("terminalCopyNoSelection")), "terminal");
    terminal?.focus();
    return;
  }
  terminalCopyCache.set(text);
  try {
    await writeClipboardText(text, clipboardDeps());
    showNotice(t("terminalCopied"));
  } catch {
    showError(new Error(t("terminalCopyUnavailable")), "terminal");
  }
  terminal?.focus();
}

async function pasteTerminal() {
  terminalMenuOpen.value = false;
  let clipboardText: string | null = null;
  let clipboardReadBlocked = false;
  try {
    clipboardText = await readClipboardText(clipboardDeps());
  } catch {
    // 宿主桥缺失 + 沙箱拒绝读：降级到插件视图内的复制副本（选中复制、
    // 菜单复制、远端 OSC 52 都会写入），XShell 式「选中→右键」因此闭环。
    clipboardReadBlocked = true;
  }
  const text = clipboardReadBlocked
    ? resolveTerminalPasteText({ cachedText: terminalCopyCache.get(), selectionText: terminal?.getSelection() || null })
    : clipboardText || null;
  if (!text) {
    // 无任何可用来源：引导走原生 paste 快捷键（Ctrl+V 走 paste 事件，不依赖读权限）。
    showError(new Error(t("terminalPasteUseShortcut")), "terminal");
    terminal?.focus();
    return;
  }
  await sendConfirmedPaste(text);
}

function interceptTerminalPaste(event: ClipboardEvent) {
  event.preventDefault();
  event.stopPropagation();
  // 粘贴路径不出 ghost：立即消除（onData 不经手粘贴正文，下一次可打印键入重算）。
  hideGhostSuggestion();
  const text = event.clipboardData?.getData("text/plain") || "";
  if (!text) return;
  void sendConfirmedPaste(text);
}

// —— 右键菜单「在线搜索」（IMPL_PLAN Task P2-8）——
// 引擎表以原始文本持久化（sidecar preferences，allowlist 键 ctx_search_engines，
// 每行 name|url 模板）；解析收口在 TerminalContextMenu.vue 的纯函数，非法行静默
// 丢弃、解析永不失败（空表只是隐藏 Search online 项）。
const ctxSearchEnginesText = ref(DEFAULT_CTX_SEARCH_ENGINES_TEXT);
const ctxSearchEngines = computed(() => parseCtxSearchEnginesText(ctxSearchEnginesText.value));
function updateCtxSearchEngines(text: string) {
  ctxSearchEnginesText.value = text;
  void persistTerminalFeaturePrefs({ ctx_search_engines: text });
}
function searchSelectionOnline(engine: CtxSearchEngine) {
  terminalMenuOpen.value = false;
  const query = terminal?.getSelection() || "";
  if (!query) return;
  const url = buildSearchUrl(engine, query);
  if (!url) return;
  // TODO(host): 宿主尚未提供 openExternal；待宿主开放后改为直接唤起系统浏览器。
  // 当前兜底：把搜索链接复制进剪贴板并提示（失败走 sftp 错误条）。
  copyTextToClipboard(url, "ctxSearch.linkCopied");
  terminal?.focus();
}

// —— 背景图（IMPL_PLAN Task P2-9，对标 NyaTerm；MVP 简化）——
// 图源权威态在 sidecar（local/wallpaper/get|set|clear，桌面端落盘
// <plugin_data_dir>/wallpaper，≤8MiB png/jpeg/webp）；web/docker 形态 set 失败
// （sidecar 存储不在本机）或旧 sidecar 无此方法时降级为仅本次会话内存态，
// UI 有说明且不持久化。开关/透明度经 preferences allowlist 键持久化。
const wallpaperEnabled = ref(false);
// 百分比 10..=90（sidecar 侧钳制同口径），渲染时 /100。
const wallpaperOpacity = ref(45);
const wallpaperDataUrl = ref("");
const wallpaperSessionOnly = ref(false);
const wallpaperActive = computed(() => wallpaperEnabled.value && !!wallpaperDataUrl.value);
async function loadWallpaperImage() {
  try {
    const result = await window.dbxPlugin.invoke<{ dataUrl?: string }>("local/wallpaper/get", {});
    if (typeof result.dataUrl === "string") wallpaperDataUrl.value = result.dataUrl;
  } catch {
    // 旧 sidecar：背景图缺席，保持内存态。
  }
}
async function setWallpaperImage(image: { base64: string; mime: string }) {
  try {
    const result = await window.dbxPlugin.invoke<{ dataUrl?: string }>("local/wallpaper/set", { imageBase64: image.base64 });
    if (typeof result.dataUrl === "string") wallpaperDataUrl.value = result.dataUrl;
    wallpaperSessionOnly.value = false;
  } catch {
    // web/docker 形态或旧 sidecar：仅本次会话内存态（mime 来自上传文件读取）。
    wallpaperDataUrl.value = `data:${image.mime || "image/png"};base64,${image.base64}`;
    wallpaperSessionOnly.value = true;
  }
}
async function clearWallpaperImage() {
  wallpaperSessionOnly.value = false;
  wallpaperDataUrl.value = "";
  try {
    await window.dbxPlugin.invoke("local/wallpaper/clear", {});
  } catch {
    // 同 set：会话内存态已清，落盘态留待桌面形态下次清除。
  }
}
function updateWallpaperEnabled(enabled: boolean) {
  wallpaperEnabled.value = enabled;
  void persistTerminalFeaturePrefs({ wallpaper_enabled: enabled });
}
function updateWallpaperOpacity(percent: number) {
  wallpaperOpacity.value = Math.min(90, Math.max(10, Math.round(percent)));
  void persistTerminalFeaturePrefs({ wallpaper_opacity: wallpaperOpacity.value });
}
// 背景图生效期强制 DOM 渲染器（P2-9）：WebGL 画布不透明，盖死背景层；关闭
// 背景图后按用户 WebGL 开关恢复。复用现有 syncWebglRenderer 切换点。
// （注册点必须在 wallpaperActive 定义之后：watch 首次求值会沿依赖链触达它。）
watch(rendererWebglEffective, (next) => {
  if (!terminal) return;
  webglRenderer.value = syncWebglRenderer(terminal, next, webglRenderer.value, () => new WebglAddon(), webglRecoveryOptions());
});

async function sendConfirmedPaste(text: string, options?: { imitativeTyping?: boolean }) {
  // 粘贴文本变换的唯一收口：所有粘贴路径（原生 Ctrl+V、右键/菜单粘贴、中键粘贴）
  // 都经这里，保证「去首尾空白 / 换行折空格」只实现一次、不会分叉。
  // 默认两开关均为关闭，因此这里的默认行为与改动前逐字节一致。
  const payload = transformPasteText(text, terminalBehavior.value);
  if (!payload) return;
  const accepted = await confirmRiskyPaste(payload);
  if (!accepted) {
    terminal?.focus();
    return;
  }
  // 会话门按活动传输判定（sendTerminalBytes 已分派 SSH/本地/Telnet/串口）：
  // 只看 SSH session 会让本地 Shell（及 Telnet/串口）的粘贴静默无效果——
  // 确认弹窗照出、字节却永不落终端（用户感知为「右键粘贴没动静」）。
  if (terminalTransferBusy.value) return;
  if (!session.value && !localSession.value && !telnetSession.value && !serialSession.value) return;
  trackPendingInput(payload);
  // vi 普通模式粘贴截断的修复：远端协商了 DECSET 2004（terminal.modes.
  // bracketedPasteMode，受 bracketedPaste 设置总闸）就把上线字节包成
  // `CSI 200~ … CSI 201~`，vim 会把整块按粘贴对象处理，普通模式不再把
  // 粘贴字节当命令吃掉（PTY 复现：无包裹截断头 18 字节、有包裹完整落盘）。
  // 仿键入通道（重跑命令要立刻回车执行）不包裹，否则回车被 2004 吞执行不了。
  const negotiated = Boolean(terminal?.modes.bracketedPasteMode) && terminalBehavior.value.bracketedPaste;
  const wirePayload = bracketedPasteWirePayload(payload, { negotiated, imitativeTyping: options?.imitativeTyping === true });
  const pasteBytes = new TextEncoder().encode(wirePayload);
  sendTerminalBytes(pasteBytes);
  splitPane.broadcastInputFromMain(pasteBytes, {
    payload,
    bracketedPaste: terminalBehavior.value.bracketedPaste,
    imitativeTyping: options?.imitativeTyping === true,
  });
  terminal?.focus();
}

let pasteConfirmAskChain: Promise<unknown> = Promise.resolve();

function confirmRiskyPaste(text: string): Promise<boolean> {
  // 多行/超长粘贴警告可关（对标 Tabby「Clipboard → Warn on multi-line paste」）；
  // 危险命令（rm -rf 等）的确认是安全兜底，不受该开关约束，永远要确认。
  const confirmation = buildPasteConfirmation(text, { warnOnMultiline: terminalBehavior.value.warnOnMultilinePaste });
  if (!confirmation.required) return Promise.resolve(true);
  const asked = pasteConfirmAskChain.then(
    () =>
      new Promise<boolean>((resolve) => {
        // 工作台已卸载：排队中的询问直接拒绝，不留孤儿弹窗态。
        if (disposed) {
          resolve(false);
          return;
        }
        pasteConfirmResolver = resolve;
        pasteConfirm.value = confirmation;
      }),
  );
  pasteConfirmAskChain = asked.catch(() => undefined);
  return asked;
}

function resolvePasteConfirm(accepted: boolean) {
  pasteConfirm.value = undefined;
  const resolve = pasteConfirmResolver;
  pasteConfirmResolver = undefined;
  resolve?.(accepted);
}

function selectAllTerminal() {
  terminal?.selectAll();
  terminalMenuOpen.value = false;
  terminal?.focus();
}

function clearTerminal() {
  terminal?.clear();
  closeHistoryPanel();
  resetGutterTimestamps();
  terminalMenuOpen.value = false;
  terminal?.focus();
}

function chooseZmodem() {
  terminalMenuOpen.value = false;
  zmodemInput.value?.click();
}


// —— 三键均为单键分桶档（值内 Record<scope, …>）：读档经 *Buckets sanitize
// （旧版全局档一次性迁入 local 桶），写档逐桶过滤/修剪后整表落盘。——
function loadCommandHistoryBuckets(): Record<string, string[]> {
  try {
    return sanitizeCommandHistoryBuckets(JSON.parse(pluginStore.getItem(COMMAND_HISTORY_KEY) || "null"), { legacyScope: HISTORY_SCOPE_LOCAL }, commandHistoryLimit.value);
  } catch {
    return {};
  }
}

function persistCommandHistory() {
  try {
    // 逐桶过滤：疑似内嵌凭据 / 超长 / 多行的命令只留在内存，不写持久层。
    pluginStore.setItem(COMMAND_HISTORY_KEY, JSON.stringify(persistableCommandHistoryBuckets(historyBuckets.value)));
  } catch {
    // localStorage 不可用时命令历史仅保留在内存中。
  }
}

// —— 执行时间映射（Warp 式 history 面板右侧相对时间）：分桶 wire 为
// Record<scope, [{c,t}]>，读回经 sanitizeHistoryTimesBuckets，写前逐桶按本
// 作用域历史环修剪。——
function loadCommandHistoryTimesBuckets(): Record<string, Record<string, number>> {
  try {
    return sanitizeHistoryTimesBuckets(JSON.parse(pluginStore.getItem(COMMAND_HISTORY_TIMES_KEY) || "null"), { legacyScope: HISTORY_SCOPE_LOCAL }, commandHistoryLimit.value);
  } catch {
    return {};
  }
}

function persistCommandHistoryTimes() {
  try {
    pluginStore.setItem(COMMAND_HISTORY_TIMES_KEY, JSON.stringify(pruneHistoryTimesBuckets(historyTimeBuckets.value, historyBuckets.value)));
  } catch {
    // 存储不可用时时间戳仅保留在内存中（面板回退为不显示时间）。
  }
}

function loadCommandHistoryMetaBuckets(): Record<string, Record<string, import("./lib/historyPanel").HistoryMetaRow>> {
  try {
    return sanitizeHistoryMetaBuckets(JSON.parse(pluginStore.getItem(COMMAND_HISTORY_META_KEY) || "null"), { legacyScope: HISTORY_SCOPE_LOCAL }, commandHistoryLimit.value);
  } catch {
    return {};
  }
}

function persistCommandHistoryMeta() {
  try {
    pluginStore.setItem(COMMAND_HISTORY_META_KEY, JSON.stringify(persistableHistoryMetaBuckets(historyMetaBuckets.value, historyBuckets.value)));
  } catch {
    // 存储不可用时元数据仅保留在内存中（面板回退为不显示时长/退出码）。
  }
}

// —— 使用次数分桶（吸收 dbx-plugin-remotex 0.1.9）：结构与时间映射同款。
// 写前以命令环为存续集修剪（wire 为 [{c,n}]），读回支持旧档全局数组迁移。
function loadCommandHistoryCountsBuckets(): Record<string, Record<string, number>> {
  try {
    return sanitizeHistoryCountsBuckets(JSON.parse(pluginStore.getItem(COMMAND_HISTORY_COUNTS_KEY) || "null"), { legacyScope: HISTORY_SCOPE_LOCAL }, commandHistoryLimit.value);
  } catch {
    return {};
  }
}

function persistCommandHistoryCounts() {
  try {
    pluginStore.setItem(COMMAND_HISTORY_COUNTS_KEY, JSON.stringify(pruneHistoryCountsBuckets(historyCountsBuckets.value, historyBuckets.value)));
  } catch {
    // 存储不可用时次数仅保留在内存中（徽标/频次排序回退为不计次）。
  }
}

/**
 * 终端命令历史的统一采集口：命令环 + 执行时间映射 + 使用次数同步推进、一并
 * 持久化。四个采集点（trackPendingInput 回车行兜底 / OSC 633 E 帧 / 批量发送 /
 * 建议自动执行）共用，保证环与时间映射不漂移。
 */
function pushTerminalCommandHistory(command: string) {
  commandHistory.value = pushCommandHistory(commandHistory.value, command, commandHistoryLimit.value);
  commandHistoryTimes.value = recordHistoryTime(commandHistoryTimes.value, command, Date.now(), commandHistoryLimit.value);
  // 频次只记可持久化命令：敏感命令不进持久层，次数分桶若照记会在 prune 时
  // 把命令文本随 wire 写出，绕过环的逐桶过滤——宁缺毋滥。
  if (isPersistableCommand(command)) {
    commandHistoryCounts.value = recordHistoryCount(commandHistoryCounts.value, command);
    persistCommandHistoryCounts();
  }
  persistCommandHistory();
  persistCommandHistoryTimes();
}

// —— 远端 shell 历史导入(↑ history 面板内容对齐 shell)——插件自采集只覆盖
// 本会话键入的命令;连接建立后经 ssh/exec(非交互通道,不进终端视图、不回显)
// 拉取远端历史文件存量(~/.bash_history / ~/.zsh_history,HISTFILE 优先),
// 解析合并进命令环。成功过即不再拉;失败(超时/受限 shell/无历史文件)时移出
// 已加载集合,面板下次打开会再试一次——首次拉取赶上会话未就绪也不至于永远
// 只有本会话采集。命令兼容 BusyBox tail(无 `--` 分隔符)与未设 HISTFILE 的
// 非交互 shell(~ 展开回落固定文件名)。
const remoteHistoryLoadedSessions = new Set<string>();

async function loadRemoteShellHistory(sessionId: string) {
  if (!sessionId || remoteHistoryLoadedSessions.has(sessionId)) return;
  remoteHistoryLoadedSessions.add(sessionId);
  try {
    // 作用域在 await 前锁定：拉取期间切连接时结果仍落回发起时的桶，不会把
    // 远端历史串进新连接的条目里。
    const scope = historyScope.value;
    const result = await window.dbxPlugin.invoke<{ success: boolean; output?: string; exitCode?: number }>("ssh/exec", {
      sessionId,
      execId: randomUUID(),
      command: remoteShellHistoryFetchCommand(),
      sudo: false,
    }, { timeoutMs: 15_000 });
    if (!result?.success || !result.output?.trim()) {
      remoteHistoryLoadedSessions.delete(sessionId);
      return;
    }
    const merged = prepareRemoteShellHistoryMerge({
      output: result.output,
      limit: commandHistoryLimit.value,
      currentCommands: historyBuckets.value[scope] ?? [],
      currentTimes: historyTimeBuckets.value[scope] ?? {},
    });
    if (!merged) {
      remoteHistoryLoadedSessions.delete(sessionId);
      return;
    }
    // 先写时间映射再写命令环：面板开启时的就地刷新由命令环变化触发，顺序反了
    // 会先渲染一批「无相对时间」的新条目。环满时只换条目不增长度，按内容判定。
    if (merged.timesChanged) {
      historyTimeBuckets.value = { ...historyTimeBuckets.value, [scope]: merged.times };
      persistCommandHistoryTimes();
    }
    if (merged.ringChanged) {
      historyBuckets.value = { ...historyBuckets.value, [scope]: merged.commands };
      persistCommandHistory();
    }
  } catch {
    // 通道不可用/超时:静默降级;移出集合允许面板下次打开时重试。
    remoteHistoryLoadedSessions.delete(sessionId);
  }
}


// 批量发送：状态/发送/跨工作台广播收口在 composables/useBatchSend。
const {
  batchBarOpen,
  batchTargetsOpen,
  batchLoading,
  batchSending,
  batchTargets,
  batchSelected,
  batchDraft,
  batchError,
  batchSummary,
  batchQuickOpen,
  batchQuickSearch,
  filteredBatchQuickCommands,
  groupedBatchQuickCommands,
  batchQuickPickName,
  batchSaveMode,
  batchSaveName,
  batchSaving,
  batchHistoryIndex,
  batchHistoryBackup,
  batchBarSourceId,
  toggleBatchBar,
  broadcastBatchBarState,
  applyRemoteBatchBarState,
  refreshBatchTargets,
  toggleBatchTargetsPopover,
  toggleBatchTargetId,
  pickBatchTargets,
  pickBatchQuick,
  browseBatchHistoryUp,
  browseBatchHistoryDown,
  onBatchCommandEnterKey,
  batchSessionLabel,
  sendBatchCommand,
  dismissBatchResult,
  openBatchBarSave,
  confirmBatchBarSave,
  cancelBatchBarSave,
} = useBatchSend({
  showError,
  connected,
  session,
  localSession,
  quickCommands,
  commandHistory,
  panelSurface,
  sftpPaneOpen,
  transferPanelOpen,
  persistCommandHistory,
  pushTerminalCommandHistory,
  confirmRiskyPaste,
  terminalInputQueue,
});

// #327 遗留：批量命令条的「分屏窗格」快捷目标——把本工作台分屏组里的会话从
// 「所有活跃会话」里拆出来勾选/排除。只在既有 batchSelected 上做集合运算，
// 发送路径不变（危险命令确认 confirmRiskyPaste → ssh/terminal/batchInput 的
// PTY 键盘语义；只读连接的语义与手工键入一致，不在前端放行任何写操作）。
// 窗格目标先与 ssh/sessions/list 的存活目标求交，死窗格不进计数。
const batchPaneTargetIds = computed(() =>
  splitPaneTargetIds(
    batchTargets.value.map((target) => target.sessionId),
    splitPaneRecords.value.map((pane) => pane.sessionId),
  ),
);
function pickBatchPaneTargets(mode: "include" | "exclude" | "only") {
  batchSelected.value = applyPaneSelection(batchSelected.value, batchPaneTargetIds.value, mode);
}

// 多行批量命令（issue #310）：命令输入为自增高 textarea，草稿含换行时给
// 底部条让出更高空间，避免盖住终端末行；高度跟随草稿内容变化。
const batchDraftInput = ref<HTMLTextAreaElement | null>(null);
const BATCH_DRAFT_MAX_HEIGHT = 72;
function autosizeBatchDraftInput() {
  const el = batchDraftInput.value;
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, BATCH_DRAFT_MAX_HEIGHT)}px`;
}
// batchSaveMode 切换会重挂 textarea，一并纳入 watch 源兜住重挂后的高度。
watch([batchDraft, batchSaveMode], () => void nextTick(autosizeBatchDraftInput));

// 批量上传：与批量发送共用同一条批量条（「命令 / 上传」双模式）与同一份
// 目标勾选；每个目标按自己的 sessionId 走 sftp/upload/* 分块通道（与 SFTP
// 面板单文件上传同一管线），逐台解析同名策略。
const batchUploadInput = ref<HTMLInputElement>();
const {
  batchMode,
  uploadDir,
  uploadPolicy,
  uploadFiles,
  uploading,
  uploadProgress,
  uploadSummary,
  uploadError,
  uploadFilesOpen,
  uploadTotalBytes,
  uploadTargetCount,
  uploadReady,
  setBatchMode,
  pickUploadFiles,
  onUploadFilesInput,
  removeUploadFile,
  clearUploadFiles,
  runBatchUpload,
  dismissUploadResult,
} = useBatchUpload({
  t: (key, values) => t(key, values),
  showError,
  uploadSource,
  batchTargets,
  batchSelected,
  homeDir: computed(() => sftpHomePath.value || currentPath.value || "/"),
  // issue #370：进入上传模式时目标目录预填终端 cwd（OSC 7/633 跟踪，与拖拽
  // 上传同源解析链），cwd 未知回落上次使用目录/主目录。
  terminalCwd,
  sftpHomePath,
  fileInput: batchUploadInput,
});

/** 已选文件字节数展示（与传输面板同口径的 KiB/MiB 进位）。 */
const batchUploadBytesLabel = computed(() => formatBytes(uploadTotalBytes.value));

// 草稿含换行（多行粘贴，issue #310）时批量条增高，终端宿主让位同步上移，
// 避免底部条盖住终端末行；上载模式/单行草稿回落常态高度。
const batchBarTall = computed(() => batchBarOpen.value && batchMode.value === "command" && batchDraft.value.includes("\n"));

// #327 监控面板「分屏打开」：主连接就绪后把 context.plugin.splitConnections 里的其余
// 连接并入本窗格组（一次性；restored 的 tab 不重开整组）。
let splitGroupOpened = false;
watch(connected, (value) => {
  if (!value || splitGroupOpened || restored.value) return;
  const targets = readSplitConnections(hostContext.value);
  if (!targets.length) return;
  splitGroupOpened = true;
  void splitPane.openConnectionPanes(targets);
}, { flush: "post" });

// 连接建立后刷新 AI 模式；断开时收起模式弹出层。
watch(connected, (value) => {
  if (value) {
    void refreshAgentMode();
  } else {
    agentModeOpen.value = false;
  }
});

// ---------------------------------------------------------------------------
// 连接信息面板（只读）

// ---------------------------------------------------------------------------

function toggleQuickMenu() {
  const next = !quickMenuOpen.value;
  closeToolbarPopovers();
  quickMenuOpen.value = next;
  if (next) {
    // 每次打开回到列表态：清空搜索/展开（M32-A3 后弹层只剩列表执行）。
    quickSearch.value = "";
    quickExpandedId.value = null;
  }
}

// 会话下拉：与其它 popover 同款互斥收口；打开时回到动作列表视图。
function toggleSessionMenu() {
  const next = !sessionMenuOpen.value;
  closeToolbarPopovers();
  sessionMenuOpen.value = next;
  if (next) {
    sessionMenuShellOpen.value = false;
    sessionMenuShellPickOpen.value = false;
  }
}

// 自定义当前工作台会话标题（宿主 tab 名）；连接名轮询刷新不覆盖自定义标题。
function openSessionTitleDialog() {
  sessionMenuOpen.value = false;
  const name = (hostContext.value.connection as { name?: string } | undefined)?.name ?? "";
  sessionTitleDraft.value = sessionTitleOverride.value || name;
  sessionTitleDialogOpen.value = true;
}

function submitSessionTitle() {
  const title = sessionTitleDraft.value.trim().slice(0, 80);
  if (!title) return;
  sessionTitleOverride.value = title;
  sessionTitleDialogOpen.value = false;
}

function onSessionTitleKeydown(event: KeyboardEvent) {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  submitSessionTitle();
}

// 下拉内切到 shell 选项视图：同弹层视图切换，菜单不关，顺带懒加载 shell 列表。
function openSessionShellPrefs() {
  sessionMenuShellOpen.value = true;
  void openLocalShellPrefs();
}

function toggleConnectionInfo() {
  const next = !connectionInfoOpen.value;
  closeToolbarPopovers();
  connectionInfoOpen.value = next;
  if (next) {
    if (latencyUnsupported.value) void measureLatency();
    else refreshLatencyNow();
    void refreshConnectionAuthMethod();
    // 发行版徽标数据源是 metrics 快照：未拉过时补拉一次（一次 exec，约 0.4s），
    // 否则从未开过指标浮层的会话在连接信息里永远看不到徽标。
    if (!metrics.value) void refreshMetrics();
  }
}


// ---- 模板内联互斥清单收敛为具名 toggle（round2），与五个函数 toggle 同族 ----

function toggleColumnsMenu() {
  const next = !columnsOpen.value;
  closeToolbarPopovers();
  columnsOpen.value = next;
}

function toggleSftpPermissions() {
  showSftpPermissions.value = !showSftpPermissions.value;
  pluginStore.setItem(SFTP_SHOW_PERMISSIONS_KEY, String(showSftpPermissions.value));
}

// issue #360 紧凑行高：28px 行 + 隐藏权限行（虚拟窗口行高经 sftpFileRowHeight 联动）。
function toggleSftpCompactRows() {
  sftpCompactRows.value = !sftpCompactRows.value;
  pluginStore.setItem(SFTP_COMPACT_ROWS_KEY, String(sftpCompactRows.value));
}

function toggleTransferPanel() {
  const next = !transferPanelOpen.value;
  closeToolbarPopovers();
  if (next) closeMetrics();
  transferPanelOpen.value = next;
}


// 认证方式：读取 ssh/sessions/list 当前会话行的 authMethod（只读方法名，
// 不含任何凭据材料）。失败时面板显示占位符，不影响其他信息。
// 连接信息面板：延迟探测/认证方式只读名称收口在 composables/useConnectionInfo。
const {
  connectionInfoOpen,
  connectionLatency,
  connectionLatencyBusy,
  connectionLatencyFailed,
  connectionAuthMethod,
  connectionTimings,
  refreshConnectionAuthMethod,
  measureLatency,
} = useConnectionInfo({ t, session, connectionReadOnly });

// #328 连接延迟自动检测（每 5s，SSH 层 keepalive，不碰终端）；断线/失败/无 transport 显示「—」。
const { currentLatencyRow, latencyRowFor, latencyUnsupported, refreshLatencyNow } = useConnectionLatencyView({ connectionId, shellMenuOpen: localShellSurfaceOpen, dockConnections });

// 录制目标会话：SSH 连接优先（与既有语义一致）；本地终端（运行中的 shell）
// 走 local/recording 家族——sidecar 侧与 ssh/recording 同形同目录。
// SSH 断开 / 本地 shell 退出时目标消失，录制态由 useRecording 内的 watch 复位。
const recordingTarget = computed<{ kind: "ssh" | "local"; sessionId: string } | undefined>(() => {
  if (connected.value && session.value) return { kind: "ssh", sessionId: session.value.sessionId };
  if (localSession.value) return { kind: "local", sessionId: localSession.value.sessionId };
  return undefined;
});

// 终端录制 + 回放（asciicast v2）：状态与交互收口在 composables/useRecording。
const {
  recordingActive,
    recordingsOpen,
    recordings,
    recordingsLoading,
    recordingDeleteTarget,
    recordingDeleteSubmitting,
    recordingExportingId,
    replayState,
    replayPlaying,
    replaySpeed,
    replayPlayheadMs,
    replayExporting,
    replayHost,
    recordCountdown,
    recordingStartedAt,
    recordingElapsedSec,
    beginRecordCountdown,
    cancelRecordCountdown,
    startRecordingClock,
    stopRecordingClock,
    startRecordingNow,
    toggleRecording,
    loadRecordings,
    toggleRecordings,
    revealRecording,
    exportRecordingTranscript,
    recordingsQuery,
    recordingHits,
    recordingSearchBusy,
    filteredRecordings,
    runRecordingSearch,
    clearRecordingsSearch,
    deleteRecording,
    confirmRecordingDelete,
    recordingClearAllOpen,
    recordingClearAllSubmitting,
    confirmRecordingClearAll,
    REPLAY_EVENT_CAP,
    replayDurationMs,
    loadReplayEvents,
    openReplay,
    closeReplay,
    stopReplayLoop,
    replayFrame,
    toggleReplayPlay,
    onReplaySeek,
    exportRecordingGif,
    exportReplayGif,
    exportRecordingFromList,
    formatDuration,
    formatRecordedAt,
} = useRecording({
  t, showNotice, showError, recordingTarget, appearance, terminalTheme, openTransferTarget, revealTransferTarget,
  terminalFontOverride, terminalAppearance,
  hostFontFamily: () => hostTerminalFontFamily(appearance.value),
  loadDownloadDir, loadDownloadUseDefaultDir, askDownloadTarget, applyChosenDirAsDefault, resolveDownloadConflictFor,
  probeLocalCapabilities, saveHostFile,
  closeMetrics: () => closeMetrics(),
});
// 只读连接上的 Quick Sudo：sidecar 检测到 sudo 提示但不会自动应答，先让
// 用户看到即将执行的命令原文，确认后经 `ssh/auto-sudo/decide` 放行本次凭据。
// 未确认/关闭弹窗一律按拒绝处理；非当前会话的请求直接拒绝，避免阻塞对方 tab。
async function handleReadOnlySudoApproval(request: {
  sessionId: string;
  requestId: string;
  kind: string;
  command: string;
}): Promise<void> {
  const decide = (approved: boolean) =>
    window.dbxPlugin
      .invoke("ssh/auto-sudo/decide", {
        sessionId: request.sessionId,
        requestId: request.requestId,
        approved,
      })
      .catch(() => undefined);
  if (request.sessionId !== session.value?.sessionId) {
    void decide(false);
    return;
  }
  const accepted = await confirmDialog(
    t("readOnlySudo.confirm", { command: request.command || "sudo" }),
  );
  void decide(accepted);
}

// 后端事件分派：收口在 composables/usePluginEvents（30 个 method 分支整体
// 平移，method 键互斥、命中即 return，与原 if 链语义一致）。
const { handlePluginEvent } = usePluginEvents({
  t, session, terminalState, showError, showNotice,
  requestReadOnlySudoApproval: handleReadOnlySudoApproval,
  terminalDiag, batchBarSourceId, applyRemoteBatchBarState,
  hostKeyPrompt, rdpCertPrompt, rdpCertRemember, connectLog,
  scheduleSessionReconnect, cancelSessionReconnect,
  closeWorkbenchAfterRemoteExit: () => window.dbxPlugin.closeWorkbench?.(),
  // 远端强杀：保留 tab 并把提示落到终端错误区（状态帧通常已先行置位，
  // 这里兜底幂等重写，确保即使帧重排也一定看到原因）。
  markRemoteKilled: () => {
    terminalState.value = "disconnected";
    terminalError.value = t("remoteSessionKilled");
  },
  reconnectPending,
  localSession, markLocalExited,
  telnetSession, telnetState, telnetError, markTelnetClosed,
  vncSession, vncState, vncError, markVncClosed,
  serialSession, markSerialClosed, serialUpload,
  rdpSession, rdpState, rdpSurface, rdpClipboardChunks,
  agentPromptQueue, agentRunning, recordingActive, startRecordingClock,
  handleWatchModified, uploadAckWaiters, recordUploadAck, recordUploadFailure, updateTransfer,
});

// 宿主桥事件入口：env 事件由 composable 内窄化排除。
function handleEvent(event: DbxPluginEvent) {
  // 远端解包心跳（整包车道 / 右键解压）：进度卡片由 composables/useExtractJob 持有。
  if (event.type !== "env" && event.method === "sftp/extract/progress") {
    applyExtractProgress(event.params as Record<string, unknown>);
    return;
  }
  handlePluginEvent(event);
}


// 指标卡 + 进程管理（F2）：状态/轮询/采样收口在 composables/useMetricsPanel。
const {
  metricsOpen,
    processesOpen,
    processRows,
    processLoading,
    processSortKey,
    metrics,
    metricsLoading,
    metricsError,
    metricSamples,
    metricsRxSparkline,
    metricsCpuSparkline,
    metricsMemSparkline,
    visibleDiskMounts,
    visibleNetworkInterfaces,
    metricsDistroBadge,
    refreshMetrics,
    metricsLive,
    metricsRefreshMs,
    setMetricsRefreshMs,
    toggleMetricsLive,
    toggleMetrics,
    closeMetrics,
    toggleProcessPanel,
    refreshProcessList,
    sortedProcessRows,
    PROCESS_VISIBLE_LIMIT,
    visibleProcessRows,
    killProcessRow,
} = useMetricsPanel({ t, showNotice, showError, session, transferPanelOpen, recordingsOpen });

// —— dock 面板左上角系统信息（CPU/内存/网速）：复用 ssh/metrics 既有链路 ——

// 本地终端（运行中或恢复的 shell）没有 SSH 会话，面板带改采本机样本：
// local/metrics 复用同一采集脚本走本机 shell（macOS/Linux；Windows 无 sh
// 时结构化报错、整条隐藏）。telnet/serial/vnc/rdp 的用户语义在远端设备，
// 本机指标会造成误导——不适用（connected 分支天然排除它们）。
const localTerminalActive = computed(() => isLocalMode.value || localShellRestored.value);

async function refreshPanelMetrics() {
  if (localTerminalActive.value) {
    const sample = await window.dbxPlugin
      .invoke<ServerMetrics>("local/metrics", {}, { timeoutMs: 30_000 })
      .catch(() => undefined);
    if (sample) {
      metrics.value = sample;
      metricsError.value = "";
    } else {
      metricsError.value = t("metricsLocalUnavailable");
    }
    return;
  }
  void refreshMetrics();
}

// 连接建立（或本地终端激活）后 5s 环境轮询（与指标卡同一采样环；指标卡打开
// 时让位其自带轮询，避免双发）。隐藏的 webview 不打扰；断开/失败整体隐藏。
let panelMetricsTimer = 0;
let panelMetricsKickoff = 0;
watch([connected, panelSurface, localTerminalActive], ([isConnected, onPanel, isLocal]) => {
  window.clearInterval(panelMetricsTimer);
  window.clearTimeout(panelMetricsKickoff);
  if (!onPanel || (!isConnected && !isLocal)) return;
  // 首拍让出 1.2s：连接瞬间的 SFTP 首拉与侧栏树根要占同一条 SSH 连接和远端
  // CPU，而指标脚本自带 1s 采样窗口 + 全表 ps，第一时间挤进去只会拖慢首屏。
  panelMetricsKickoff = window.setTimeout(() => {
    if (!metricsOpen.value && document.visibilityState === "visible") void refreshPanelMetrics();
  }, 1200);
  panelMetricsTimer = window.setInterval(() => {
    if (!metricsOpen.value && !metricsLoading.value && document.visibilityState === "visible") void refreshPanelMetrics();
  }, 5000);
}, { immediate: true });
onBeforeUnmount(() => {
  window.clearInterval(panelMetricsTimer);
  window.clearTimeout(panelMetricsKickoff);
});

// 三项就绪才显示（首拍未回/旧 sidecar 缺 network 字段/请求失败都不渲染占位）。
const panelMetricsVisible = computed(() =>
  panelSurface.value && (connected.value || localTerminalActive.value) && metrics.value != null && !metricsError.value,
);
// SSH 面板指标失败不再静默整条隐藏：降级显示占位带，tooltip 携带原因——
// 「左上角没有 metrics」从无声降级变成可观察状态（exec 通道故障/超时/旧
// sidecar，hover 即见），下一拍成功自愈回正常数值。本地终端的平台性缺失
// （Windows 无 sh）仍按既有约定整条隐藏，不制造噪音。
const panelMetricsFailed = computed(() =>
  panelSurface.value && connected.value && !localTerminalActive.value && !!metricsError.value,
);
const panelMetricsErrorTitle = computed(() => `${t("metrics")}: ${metricsError.value}`);
const panelCpuPercent = computed<number | null>(() => {
  const value = metrics.value?.cpu?.percent;
  return value == null ? null : Math.round(value);
});
const panelMemPercent = computed<number | null>(() => {
  const memory = metrics.value?.memory;
  if (!memory?.totalBytes) return null;
  return Math.round(((memory.usedBytes ?? 0) / memory.totalBytes) * 100);
});
const panelNetRates = computed<{ rx: number; tx: number } | null>(() => {
  let rx = 0;
  let tx = 0;
  let seen = false;
  for (const net of metrics.value?.network ?? []) {
    rx += Math.max(0, net.rxRate || 0);
    tx += Math.max(0, net.txRate || 0);
    seen = true;
  }
  return seen ? { rx, tx } : null;
});

async function refreshDiskUsage() {
  if (!session.value) return;
  const path = currentPath.value;
  const usage = await window.dbxPlugin
    .invoke<DiskUsage>("sftp/diskUsage", { sessionId: session.value.sessionId, path }, { timeoutMs: 30_000 })
    .catch(() => undefined);
  // fire-and-forget 无 epoch 守卫：慢响应/失败落回时目录可能已切换，
  // 按发起时的 path 口径校验，过期快照不回写页脚。
  if (path !== currentPath.value) return;
  diskUsage.value = usage;
}

// 权限矩阵（所有者/属组/其他人 × 读/写/执行）与八进制草稿双向换算：
// 草稿非法或为空时以 0 为基准，setuid/setgid/sticky 高位原样保留。
const PERM_ROLES = [
  { who: 6, key: "permOwner" },
  { who: 3, key: "permGroup" },
  { who: 0, key: "permOthers" },
] as const;
const PERM_COLUMNS = [
  { bit: 4, key: "permRead" },
  { bit: 2, key: "permWrite" },
  { bit: 1, key: "permExec" },
] as const;

function draftModeBits(raw: string): number {
  const text = raw.trim();
  return /^[0-7]{3,4}$/.test(text) ? parseInt(text, 8) : 0;
}

function permBit(raw: string, who: number, bit: number): boolean {
  return Boolean(draftModeBits(raw) & (bit << who));
}

function applyPermBit(raw: string, who: number, bit: number, on: boolean): string {
  const bits = draftModeBits(raw);
  const mode = on ? bits | (bit << who) : bits & ~(bit << who);
  return `0${mode.toString(8)}`;
}

function toggleChmodPerm(who: number, bit: number, event: Event) {
  const input = event.target;
  if (input instanceof HTMLInputElement) chmodDraft.value = applyPermBit(chmodDraft.value, who, bit, input.checked);
}

function toggleAttrsPerm(who: number, bit: number, event: Event) {
  const input = event.target;
  if (input instanceof HTMLInputElement) attrsMode.value = applyPermBit(attrsMode.value, who, bit, input.checked);
}

function beginChmod(entry: SftpEntry) {
  if (!canWrite.value) return;
  chmodTarget.value = entry;
  chmodDraft.value = entry.permissions || "";
  fileMenu.value = undefined;
}

function openSettings() {
  settingsOpen.value = true;
  void probeLocalCapabilities();
}

async function confirmChmod() {
  const entry = chmodTarget.value;
  const mode = chmodDraft.value.trim();
  if (!session.value || !entry || !mode) return;
  chmodSubmitting.value = true;
  try {
    if (sudoMode.value) {
      await window.dbxPlugin.invoke("sudo/chmod", {
        sessionId: session.value.sessionId,
        path: pathFromUri(entry.uri),
        mode,
      });
    } else {
      await window.dbxPlugin.invoke("sftp/chmod", {
        sessionId: session.value.sessionId,
        path: pathFromUri(entry.uri),
        mode,
      });
    }
    chmodTarget.value = undefined;
    await loadDirectory();
    showNotice(t("permissionsUpdated"));
  } catch (cause) {
    showError(cause);
  } finally {
    chmodSubmitting.value = false;
  }
}


// 右键菜单打开瞬间的选区快照（复制用它，而不是点击时刻的实时选区）。
const menuSelectionSnapshot = ref("");

function showTerminalMenu(event: MouseEvent) {
  // RDP 画布占住终端视图时，右键属于远程桌面（画布 mousedown 已把右键发往
  // rdp/input）；本地/SSH 终端菜单整类不适用，压住菜单与系统菜单即返回。
  if (isRdpMode.value || isRdpConnection.value) {
    event.preventDefault();
    return;
  }
  // 右键四档（对标 Tabby「Mouse → Right click」）：off / menu / paste / clipboard。
  // clipboard 档按有无选区决定复制还是粘贴；Shift+右键恒出菜单，是 off 与 paste
  // 档下唯一回到菜单的逃生口（与既有行为一致）。
  // preventDefault 只给非菜单分支：reka 触发器据此跳过开菜单（同时也压住系统菜单）；
  // 菜单分支一旦 preventDefault，ContextMenuTrigger 自己就打不开了。
  const target = resolveRightClickBehavior(terminalBehavior.value, {
    hasSelection: terminal?.hasSelection() ?? false,
    shiftKey: event.shiftKey,
  });
  if (target === "menu") {
    // 打开瞬间快照选区文本：菜单接管焦点后 xterm 可能清空选区，复制时再
    // getSelection() 就会拿到空串（右键复制无效的静默失败路径）。
    menuSelectionSnapshot.value = terminal?.hasSelection() ? (terminal.getSelection() ?? "") : "";
    terminalMenuOpen.value = true;
    fileMenu.value = undefined;
    return;
  }
  event.preventDefault();
  terminalMenuOpen.value = false;
  fileMenu.value = undefined;
  if (target === "paste") void pasteTerminal();
  else if (target === "copy") void copyTerminalSelection();
}

function showFileMenu(event: MouseEvent, entry: SftpEntry) {
  // 不再 preventDefault/stopPropagation：事件要冒泡到包裹 .file-rows 的
  // ContextMenuTrigger 完成定位与打开；空白区与行共用同一菜单根，由容器处理器
  // onFileAreaContextMenu 按事件目标区分（行内目标直接返回）。
  selectedPath.value = entry.uri;
  fileMenu.value = {
    entry,
    selection: [...selectedUris.value],
  };
  terminalMenuOpen.value = false;
  blankMenu.value = false;
  sideMenu.value = undefined;
  transferHistoryMenu.value = undefined;
}

function showTransferHistoryMenu(event: MouseEvent, entry: TransferHistoryEntry) {
  // 浏览器下载、上传及旧记录都可能没有可验证的本机路径：拦截系统菜单与
  // reka 触发器（preventDefault 后 reka 跳过打开），但不展示无效操作。
  if (!entry.localPath) {
    event.preventDefault();
    transferHistoryMenu.value = undefined;
    return;
  }
  transferHistoryMenu.value = { taskId: entry.taskId };
  terminalMenuOpen.value = false;
  fileMenu.value = undefined;
  blankMenu.value = false;
  sideMenu.value = undefined;
}

/**
 * 工具栏弹出层互斥族统一收口（round2：收敛五处 + 三处模板内联的手抄互斥清单）。
 * 打开任一同族弹出层前调用，先关掉全部兄弟弹出层与右键菜单，再由各 toggle
 * 设定自身状态。族成员 = 模板 class="popover" 的九个弹出层（quick-commands /
 * agent-mode / highlight-rules / connection-info / columns / transfer /
 * batch-targets / bookmark-save / path-history）。语义差异说明：统一监控工作台
 * （closeMetrics 自带轮询清理）与批量保存态（batchSaveMode，cancelBatchBarSave
 * 带草稿清理）不属于本族，仍由 Esc 链单独收口；
 * batch-targets 弹层另有 mousedown-capture 点空白收起，此处再关一次幂等无害。
 */
function closeToolbarPopovers() {
  fileMenu.value = undefined;
  terminalMenuOpen.value = false;
  transferHistoryMenu.value = undefined;
  transferPanelOpen.value = false;
  columnsOpen.value = false;
  pathHistoryOpen.value = false;
  quickMenuOpen.value = false;
  connectionInfoOpen.value = false;
  agentModeOpen.value = false;
  bookmarkSaveOpen.value = false;
  batchTargetsOpen.value = false;
  uploadFilesOpen.value = false;
  sessionMenuOpen.value = false;
  splitPaneMenuOpen.value = false;
  sessionMenuShellOpen.value = false;
  sessionMenuShellPickOpen.value = false;
  localShellSurfaceOpen.value = false;
  panelPaletteOpen.value = false;
  rdpPasteOpen.value = false;
  rdpResolutionOpen.value = false;
}

function closeMenus() {
  terminalMenuOpen.value = false;
  fileMenu.value = undefined;
  blankMenu.value = false;
  sideMenu.value = undefined;
  transferHistoryMenu.value = undefined;
  closeToolbarPopovers();
}

/** document click 收口：reka 菜单/弹层内容 portal 到 body，内部点击会冒泡到
 *  document——旧实现面板上有 @click.stop，内部点击从不触发这里的清扫，保持语义一致。
 *  dialog-content 同样排除：模态弹窗（如 Docker 面板的日志抽屉/kill 确认）
 *  portal 在工具条 popover 之外，点弹窗内部不该把背后的工具条弹层连带收掉。 */
function onDocumentClickCloseMenus(event: MouseEvent) {
  if ((event.target as HTMLElement | null)?.closest?.('[data-slot="context-menu-content"], [data-slot="popover-content"], [data-slot="dialog-content"]')) return;
  closeMenus();
}

/** 多选批量：复制所选路径（换行拼接写入剪贴板）。 */
function copySelectedPaths() {
  const menu = fileMenu.value;
  fileMenu.value = undefined;
  if (!menu) return;
  const uris = menu.selection.length ? menu.selection : [menu.entry.uri];
  copyTextToClipboard(uris.map((uri) => pathFromUri(uri)).join("\n"), "sftpCopy.copiedPaths", { count: uris.length });
}

/**
 * 弹层焦点管理（P1-2）：打开时焦点进入弹层首控件、关闭后归还触发元素。
 * 原生 autofocus 在 Vue 动态插入时不生效，改为显式驱动；Tab 圈定已移交
 * reka Dialog 的 FocusScope（Phase 6），Esc 关闭链沿用下方
 * onDocumentKeydown 的分层退出。
 */
// 触发元素栈：与弹层嵌套深度同步 push/pop。右键菜单项这类"打开弹层后自身
// 随菜单卸载"的触发元素无法承接归还焦点，逐层弹出时跳过已断连元素。
const modalTriggerStack: HTMLElement[] = [];
// 弹层外最近聚焦的稳定元素：右键菜单项属瞬态控件（点击打开弹层后随菜单
// 卸载，无法承接归还焦点），归还目标回退到菜单打开前的焦点宿主；
// 弹层内聚焦不覆盖该记录。
let lastStableFocus: HTMLElement | null = null;
// 幽灵点击守卫（R3-P1-1）：焦点归还后短窗内拦截无 mousedown 前驱的合成
// click；决策逻辑走 ghostClickGuard 纯模块（有单测），真实鼠标点击放行。
const ghostClickGuard = createGhostClickGuard();
function onDocumentMouseDownCapture(event: MouseEvent) {
  ghostClickGuard.noteMouseDown();
  // 批量目标/高亮规则两个 popover 的点空白收起已移交 reka DismissableLayer
  // （pointerdown-outside → update:open(false)），capture 手动清扫移除。
}
function onDocumentClickCapture(event: MouseEvent) {
  if (!ghostClickGuard.shouldSuppress()) return;
  event.preventDefault();
  event.stopPropagation();
}
function trackStableFocus(event: FocusEvent) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.closest('[data-slot="dialog-content"]') || target.closest('[data-slot="context-menu-content"]')) return;
  lastStableFocus = target;
}
// 与 Esc 关闭链同源的弹层在开状态（hostKey/agent 审批属安全弹窗：
// 参与聚焦与 Tab 陷阱，但不参与 Esc 关闭）。按模板出现顺序排列，
// 计数变化驱动聚焦/归还；同层互斥由交互保证。
const modalOpenStates = computed(() => [
  localOpenConfirmOpen.value,
  telnetDialogOpen.value,
  serialDialogOpen.value,
  serialUploadDialogOpen.value,
  vncDialogOpen.value,
  rdpDialogOpen.value,
  rdpCertPrompt.value !== null,
  folderPickerTarget.value !== null,
  previewOpen.value,
  multiPreviewOpen.value,
  pasteConfirm.value,
  // 通用确认弹窗（SSH-H1）：模板顺序在 pasteConfirm 之后、dropUpload 之前。
  !!pendingConfirmDialog.value,

  dropUploadPrompt.value,
  downloadPrompt.value !== null,
  downloadConflictPrompt.value !== null,
  uploadDuplicatePrompt.value !== null,
  attrsTarget.value,
  deleteTarget.value,
  batchDeleteOpen.value,
  recordingDeleteTarget.value !== null,
  recordingClearAllOpen.value,
  transferHistoryClearOpen.value,
  chmodTarget.value,
  newFileDialog.value,
  // 跨会话发送（issue #334 阶段 1）：模板顺序在 newFile 之后、SFTP 对话框区。
  !!relayPrompt.value,
  sessionTitleDialogOpen.value,
  operationDialog.value,
  symlinkDialog.value !== null,
  watchModifiedQueue.value.length > 0,
  // 远端冲突确认弹窗（外部编辑器保存回传），模板顺序在 watch 确认弹窗之后、自定义编辑器之前。
  watchConflictPrompt.value !== null,
  // 自定义编辑器命令弹窗（编辑器映射增强），模板顺序在 watch 确认弹窗之后。
  customEditorOpen.value,
  profilesOpen.value,
  auditOpen.value,
  auditClearOpen.value,
  settingsOpen.value,
  alertTriageOpen.value,
  hostKeyPrompt.value,
  agentPromptHead.value,
  spawnSessionDialogOpen.value,
]);
const modalOpenCount = computed(() => modalOpenStates.value.filter(Boolean).length);

/** 当前最顶层弹层容器；无弹层时返回 null（嵌套时取首个命中即最外层——焦点回落语义）。 */
function topModalContainer(): HTMLElement | null {
  if (!modalOpenCount.value) return null;
  return document.querySelector<HTMLElement>('[data-slot="dialog-content"]');
}

function focusTopModal() {
  pickModalFocusTarget(topModalContainer())?.focus({ preventScroll: true });
}

watch(modalOpenCount, (count, previous) => {
  if (count > previous) {
    // 打开：整组从无到有时记录触发元素供关闭归还；嵌套打开（如命令
    // 对话框上叠粘贴确认）逐层入栈。触发元素优先取"弹层外稳定焦点"，
    // 避免抓到已随右键菜单卸载的菜单项。
    for (let i = previous; i < count; i++) {
      modalTriggerStack.push(lastStableFocus ?? document.body);
    }
    void nextTick(focusTopModal);
    return;
  }
  if (!count) {
    // 全部关闭：焦点归还触发按钮；触发元素已随右键菜单等卸载时逐层回退，
    // 找不到任何在档元素则落回 BODY（无焦点宿主可还）。
    while (modalTriggerStack.length) {
      const trigger = modalTriggerStack.pop()!;
      if (trigger.isConnected) {
        // 幽灵点击守卫（R3-P1-1）：键盘 Enter 提交后归还焦点的瞬间，浏览器
        // 会在刚聚焦的按钮上派发一次无 mousedown 的合成 click 并重开弹层；
        // 短窗内拦截该 click，纯键盘流一次 Enter 即成功关闭。
        ghostClickGuard.arm();
        trigger.focus({ preventScroll: true });
        break;
      }
    }
    return;
  }
  // 内层弹层关闭、外层仍在：焦点回落外层弹层首控件。
  void nextTick(focusTopModal);
});

/**
 * Esc 关闭链（一次按键关一层）：预览编辑态 > 预览 > 对话框 > 右键菜单 > 工具栏弹出层。
 * 逐层 if-return：无内容打开时按键穿透，不影响终端内 vim 等自身 Esc 语义。
 */
function onDocumentKeydown(event: KeyboardEvent) {
  // 预览编辑态快捷键（issue #288）：Ctrl/Cmd+S 保存，Esc 退出编辑文本框（回到
  // 只读预览而非直接关窗）。保存后仍保持编辑态，可连续 Ctrl+S 再次保存。
  if (previewOpen.value && previewEditable.value && !pendingConfirmDialog.value) {
    const action = previewEditKeyAction(event);
    if (action === "save") {
      event.preventDefault();
      void savePreview();
      return;
    }
    if (action === "exit") {
      event.preventDefault();
      void cancelPreviewEdit();
      return;
    }
  }
  // Tab 焦点陷阱已移交 reka Dialog 的 FocusScope（每个弹层独立圈定，嵌套时顶层
  // 生效）；此处不再拦截 Tab。注意 FocusScope 的 keydown 挂在内容元素上，冒泡先于
  // 本 document 处理器，若恢复自制陷阱会与 reka 双步进，勿回退。
  if (event.key === "Tab") return;
  if (event.key !== "Escape") return;
  // reka Select/ContextMenu/Popover 弹层打开时 Esc 由 reka 消费（关弹层），不落入下方
  // 弹窗关闭链。本处理器注册早于 DismissableLayer，先跑时弹层 DOM 仍在。
  if (document.querySelector('[data-slot="select-content"], [data-slot="context-menu-content"], [data-slot="popover-content"]')) return;
  // 录制倒计时优先取消（遮罩在终端区，不属于弹层体系）。
  if (isCountdownActive(recordCountdown.value)) {
    cancelRecordCountdown();
    return;
  }
  if (previewOpen.value) {
    closePreview();
    return;
  }
  if (multiPreviewOpen.value) {
    closeMultiFormatPreview();
    return;
  }
  // ---- 对话框（安全取消语义；hostKey/agent 审批等安全弹窗不在此列）----
  if (folderPickerTarget.value) {
    folderPickerTarget.value = null;
    return;
  }
  if (pasteConfirm.value) {
    resolvePasteConfirm(false);
    return;
  }
  if (pendingConfirmDialog.value) {
    resolvePendingConfirmDialog(false);
    return;
  }
  if (dropUploadPrompt.value) {
    resolveDropUpload("cancel");
    return;
  }
  if (downloadPrompt.value) {
    resolveDownloadPrompt(undefined);
    return;
  }
  if (downloadConflictPrompt.value) {
    resolveDownloadConflict(undefined);
    return;
  }
  if (uploadDuplicatePrompt.value) {
    resolveUploadDuplicate(undefined);
    return;
  }
  if (attrsTarget.value) {
    closeAttributes();
    return;
  }
  if (relayPrompt.value) {
    closeSendToSession();
    return;
  }
  if (deleteTarget.value) {
    deleteTarget.value = undefined;
    return;
  }
  if (batchDeleteOpen.value) {
    if (!batchDeleteSubmitting.value) batchDeleteOpen.value = false;
    return;
  }
  if (recordingDeleteTarget.value) {
    if (!recordingDeleteSubmitting.value) recordingDeleteTarget.value = null;
    return;
  }
  if (recordingClearAllOpen.value) {
    if (!recordingClearAllSubmitting.value) recordingClearAllOpen.value = false;
    return;
  }
  if (transferHistoryClearOpen.value) {
    transferHistoryClearOpen.value = false;
    return;
  }
  if (chmodTarget.value) {
    chmodTarget.value = undefined;
    return;
  }
  if (newFileDialog.value) {
    newFileDialog.value = false;
    return;
  }
  if (splitPanePickOpen.value) {
    splitPane.closePicker();
    return;
  }
  if (sessionTitleDialogOpen.value) {
    sessionTitleDialogOpen.value = false;
    return;
  }
  if (operationDialog.value) {
    operationDialog.value = null;
    return;
  }
  if (alertTriageOpen.value) {
    alertTriageOpen.value = false;
    return;
  }
  if (profilesOpen.value) {
    profilesOpen.value = false;
    return;
  }
  if (auditOpen.value) {
    if (auditClearOpen.value) {
      if (!auditClearSubmitting.value) auditClearOpen.value = false;
      return;
    }
    auditOpen.value = false;
    return;
  }
  if (settingsOpen.value) {
    // 内联 profile 管理（设置弹窗内）沿用 profilesOpen→settingsOpen 的逐层
    // 退出语义：先关编辑表单，再收起配置档 section，最后关弹窗
    // （表单/section 状态在 SettingsDialog 内部，经组件实例询问是否已消费）。
    if (settingsDialog.value?.consumeInlineEsc()) return;
    settingsOpen.value = false;
    return;
  }
  // 本层只剩 Docker 浮窗、统一监控工作台、录制浮层与批量保存态。
  // Docker 浮窗里有 xterm：焦点在终端时 Esc 属于终端输入，不关窗。
  if (dockerOpen.value && !(event.target as HTMLElement | null)?.closest?.(".xterm")) {
    closeDocker();
    return;
  }
  if (metricsOpen.value || recordingsOpen.value || batchSaveMode.value) {
    if (batchSaveMode.value) cancelBatchBarSave();
    if (metricsOpen.value) closeMetrics();
    if (recordingsOpen.value) recordingsOpen.value = false;
  }
}

function openTransferPanel() {
  // 右键菜单项打开：菜单项自身随后卸载，互斥族统一收口后再开面板。
  closeToolbarPopovers();
  transferPanelOpen.value = true;
}

function pathFromUri(uri: string) {
  return uri.replace(/^sftp:/, "") || "/";
}

function normalizeRemotePath(path: string) {
  let value = path.trim() || "/";
  try { value = decodeURIComponent(value); } catch {}
  if (!value.startsWith("/")) value = `/${value}`;
  value = value.replace(/\/{2,}/g, "/");
  return value === "/" ? value : value.replace(/\/+$/, "");
}

function joinRemote(parent: string, name: string) {
  return `${parent === "/" ? "" : parent.replace(/\/+$/, "")}/${name.replace(/^\/+/, "")}`;
}

function parentPath(path: string) {
  const normalized = path.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? "/" : normalized.slice(0, index);
}

function formatModified(value?: number) {
  if (!value) return "";
  return new Intl.DateTimeFormat(locale.value, { dateStyle: "short", timeStyle: "short" }).format(new Date(value * 1000));
}


function readU64(bytes: Uint8Array, offset: number) {
  return Number(new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, false));
}

function writeU64(bytes: Uint8Array, offset: number, value: number) {
  new DataView(bytes.buffer, bytes.byteOffset + offset, 8).setBigUint64(0, BigInt(value), false);
}

async function waitForHostApi(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!window.dbxPlugin && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  if (!window.dbxPlugin) throw new Error(t("hostApiUnavailable"));
  return window.dbxPlugin;
}

async function initialize() {
  const api = await waitForHostApi();
  hostContext.value = await Promise.any([
    api.ready,
    api.request<Record<string, unknown>>("host.getContext"),
  ]);
  transportReuseState = createSessionTransportReuseState(hostContext.value);
  locale.value = api.locale || "zh-CN";
  startConnectionNameSync(api);
  // UI 状态恢复必须等 pluginStore 水合（宿主 storage 白名单键异步灌入）：
  // 否则 workbenchUi 镜像与 setup 期的 sftp-pane-open 等键全部读到空档，
  // 布局偏好整组"不持久"（issue #178 的半个根因，另一半是宿主缺桥）。
  await pluginStore.ready.catch(() => undefined);
  // 设置偏好以水合后的持久化值为准重读（issue #216 type-close 同款）：setup
  // 同步初始化时宿主异步 storage 尚未落地，直读必然落在空档，跳过这步用户
  // 设置跨会话不生效。
  historyPanelTypeClose.value = loadHistoryPanelTypeClosePref();
  restoreUiState();
  const appearanceAppliedAtBoot = Boolean(api.appearance || api.theme);
  // 外观偏好的 CSS 部分（终端内边距变量）与宿主是否推送 appearance 无关，
  // 开机先落一次，否则用户设了内边距要等下次主题推送才生效。
  applyTerminalPaddingVars();
  // FIG wave-1：legacy 动态 fs provider 随 legacy spec 目录整体退役；
  // generator 动态候选在批次 2 经 completion/execute 目标机执行接线
  // （前端不直连 shell）。
  if (api.appearance) applyAppearance(api.appearance);
  else if (isDbxPluginTheme(api.theme)) applyAppearance(themeToAppearance(api.theme));
  // 宿主可能在 init 前先应答 host.getContext（如重推连接期间 init 被延迟）：
  // 此时 api.locale/appearance 仍是 bootstrap 默认值。init 落地后重读一次，
  // 否则会话会停在默认英文/默认主题。ready 已解决时 then 立即执行，是幂等重读。
  void api.ready.then(() => {
    if (api.locale) locale.value = api.locale;
    if (!appearanceAppliedAtBoot) {
      if (api.appearance) applyAppearance(api.appearance);
      else if (isDbxPluginTheme(api.theme)) applyAppearance(themeToAppearance(api.theme));
    }
  });
  // X-P2/P3/P4 收敛：env（locale/theme）+ context + appearance 订阅统一走
  // shared/frontend/hostThemeRuntime 单点（真桥无 onLocaleChange/onContextChange
  // 幽灵 API；onContext 旧桥回退 onContextChange；appearance 契约缺失时经
  // theme 通道兜底，两套不同时挂）。
  unsubscribeEnvironment = subscribeHostEnvironment<DbxPluginAppearance, DbxPluginTheme>(api, {
    onLocale: (nextLocale) => (locale.value = nextLocale || "zh-CN"),
    onContext: (context) => {
      hostContext.value = context;
    },
    onAppearance: applyAppearance,
    onTheme: (theme) => applyAppearance(themeToAppearance(theme)),
  }, { themeChannel: onHostThemeChange });
  unsubscribeEvent = api.onEvent(handleEvent);
  unsubscribeBinary = api.onBinary(handleBinary);
  unsubscribeFileDrag = api.fileTransfer?.onDragState((active) => (dragActive.value = active));
  unsubscribeFileDrop = api.fileTransfer?.onDrop((files, drop) => {
    // 宿主目录展开撞上限（如单文件夹 2000 文件）只交付前缀：明确提示而不是
    // 静默丢文件；完整上传指引工具栏「上传文件夹」选择器（浏览器枚举，无此限）。
    if (drop?.truncated) showNotice(t("hostDrop.truncated"));
    void handleHostFileDrop(files);
  });
  // §8.3 面板加载生命周期：探活与终端创建并行。探活只是一次 sidecar 往返，
  // 串行执行会把真正耗时的 openSession 压到整个引导的最后。
  const reattachLookup = readPluginMode(hostContext.value) !== "local-terminal" && connectionId.value && workbenchId.value && !restored.value
    ? findReattachSession()
    : Promise.resolve("");
  await nextTick();
  createTerminal();
  // P0 connectionless local-terminal passthrough (HOST_PLUGIN_UI_SPEC §4/§7.1): when the host opens this workbench with
  // the workbench is opened with the command context (plugin.mode="local-terminal") (command
  // panel / toolbar entry / self-open bridge), the SSH connection flow is skipped and the local terminal opens directly.
  if (readPluginMode(hostContext.value) === "local-terminal") {
    if (!workbenchId.value) throw new Error(t("errors.hostBridgeMissing"));
    await hydratePrefs();
    // Bottom dock / webview rebuild reopen: first reattach the live shell still bound to this workbenchId in the
    // live shell (reopening never leaks a new PTY; spec §10 leaves no PTY behind on close).
    if (await reattachLocalSession()) return;
    // A4 restore semantics (spec §7.6/§8.4): restoring is not re-running the command — a restored tab
    // no automatic shell — just the exit shell until the user explicitly hits "Reopen".
    if (restored.value) {
      localSession.value = null;
      localState.value = "exited";
      localShellRestored.value = true;
      return;
    }
    // Dock "+" creates with the selected shell type (context.plugin.shell); when unset the preference applies.
    await startLocalTerminal(readPluginShell(hostContext.value) || undefined);
    return;
  }
  // 快速入口直通（open-vnc-session / open-rdp-session command）：无连接的
  // VNC/RDP 临时会话。webview 重建先按 workbenchId 接回活会话；恢复态不自动
  // 弹窗（与 A4 restored 语义一致），常态直接弹连接弹窗，取消落空态卡片。
  const bootPluginMode = readPluginMode(hostContext.value);
  if (bootPluginMode === "vnc" || bootPluginMode === "rdp") {
    if (!workbenchId.value) throw new Error(t("errors.hostBridgeMissing"));
    await hydratePrefs();
    if (await reattachProtocolSession()) return;
    if (restored.value) return;
    quickConnectProtocol.value = bootPluginMode;
    if (bootPluginMode === "vnc") {
      storedConnectionProtocol.value = "vnc";
      vncDialogOpen.value = true;
    } else {
      storedConnectionProtocol.value = "rdp";
      rdpDialogOpen.value = true;
    }
    return;
  }
  if (!connectionId.value || !workbenchId.value) throw new Error(t("errors.hostBridgeMissing"));
  const state = initialState();
  if (restored.value) {
    terminalState.value = "disconnected";
    terminalError.value = t("restartDisconnected");
    return;
  }
  // Webview 重建必须先按 workbenchId 接回所有非 SSH 协议会话；这些会话不
  // 写 SSH workbench state，若先走 openSession 会重新创建 Telnet/VNC/RDP/Serial。
  if (await reattachProtocolSession()) return;
  if (typeof state.sessionId === "string" && state.sessionId) await attachSession(state.sessionId);
  else {
    // 宿主切 tab / 左侧菜单重开可能整体重建工作台 webview。只恢复
    // 同一 workbench 的 live session；不能按 connectionId 复用任意会话，
    // 否则打开同一连接的新 Tab 会接管已有 Tab 的 PTY。
    const reattach = await reattachLookup;
    if (reattach) await attachSession(reattach, reattach);
    // 上一轮本地终端还活着（webview 重建但 sidecar 未退出）：接回并补发，
    // 避免孤儿 shell 挂在 sidecar 里。
    else if (await reattachLocalSession()) {
      // 本地模式接管终端。
    }
    // 上来直接连（§8.3 面板加载生命周期）：宿主已在点击创建条目时
    // ensureConnected 预拨（connectionPreconnected 旗标），这里跳过 force
    // 重开（force 会复位共享连接），直接 openSession——拨号未完成时由
    // preconnect 短间隔轮询自愈（250ms 固定节奏，不再是 2s 退避梯子），
    // 拨号失败/永久错误走既有分类报错。
    // 旧宿主无旗标：保留原有 force 重开路径。
    else {
      if (panelSurface.value && !hostContext.value.connectionPreconnected) await requestHostReopenConnection();
      await openSession(false, true);
    }
  }
}

/**
 * Asks the sidecar for the live session bound to this workbench and connection
 * (sidecar `ssh/sessions/list`); "" when none — caller dials a fresh session.
 * Failures degrade to a fresh open instead of blocking the workbench.
 */
async function findReattachSession(): Promise<string> {
  try {
    const result = await window.dbxPlugin.invoke<{ sessions?: SessionSummary[] }>("ssh/sessions/list", {}, { timeoutMs: 10_000 });
    return pickLiveSessionForReattach(result?.sessions, { connectionId: connectionId.value, workbenchId: workbenchId.value });
  } catch {
    return "";
  }
}

type ProtocolSessionKind = "telnet" | "vnc" | "rdp" | "serial";
interface ProtocolSessionSummary extends SessionSummary {
  host?: string;
  port?: number;
  baudRate?: number;
  binaryInput?: boolean;
}

async function reattachProtocolSession(): Promise<boolean> {
  const lists: Array<{ kind: ProtocolSessionKind; method: string }> = [
    { kind: "telnet", method: "telnet/list" },
    { kind: "vnc", method: "vnc/list" },
    { kind: "rdp", method: "rdp/list" },
    { kind: "serial", method: "serial/list" },
  ];
  const candidates = await Promise.all(lists.map(async ({ kind, method }) => {
    try {
      const result = await window.dbxPlugin.invoke<{ sessions?: ProtocolSessionSummary[] }>(method, {}, { timeoutMs: 10_000 });
      const sessionId = pickProtocolSessionForReattach(result?.sessions, workbenchId.value);
      const session = result?.sessions?.find((entry) => entry?.sessionId === sessionId);
      return session ? { kind, session } : null;
    } catch {
      return null;
    }
  }));
  const live = candidates
    .filter((candidate): candidate is { kind: ProtocolSessionKind; session: ProtocolSessionSummary } => candidate !== null)
    .sort((left, right) => (right.session.createdAt ?? 0) - (left.session.createdAt ?? 0))[0];
  if (!live) return false;

  if (live.kind === "telnet") {
    telnetSession.value = { sessionId: live.session.sessionId, host: live.session.host || "", port: live.session.port || 23 };
    telnetState.value = "running";
    telnetLastSequence.value = 0;
    telnetPendingFrames.clear();
    await window.dbxPlugin.invoke<ReplayResult>("telnet/replay", { sessionId: live.session.sessionId, afterSequence: 0 });
  } else if (live.kind === "vnc") {
    vncSession.value = { sessionId: live.session.sessionId, host: live.session.host || "", port: live.session.port || 5900 };
    vncState.value = "running";
    await window.dbxPlugin.invoke("vnc/replay", { sessionId: live.session.sessionId });
  } else if (live.kind === "rdp") {
    rdpSession.value = { sessionId: live.session.sessionId, host: live.session.host || "", port: live.session.port || 3389 };
    rdpState.value = { state: "running", error: "", errorKind: "", attempt: 0, maxAttempts: 0 };
    await window.dbxPlugin.invoke("rdp/replay", { sessionId: live.session.sessionId });
  } else {
    serialSession.value = {
      sessionId: live.session.sessionId,
      port: live.session.port ? String(live.session.port) : "",
      baudRate: live.session.baudRate || 115_200,
    };
    serialState.value = "running";
    serialLastSequence.value = 0;
    serialPendingFrames.clear();
    serialBinaryInput.value = live.session.binaryInput !== false;
    await window.dbxPlugin.invoke<ReplayResult>("serial/replay", { sessionId: live.session.sessionId, afterSequence: 0 });
  }
  await nextTick();
  scheduleFit();
  return true;
}

watch([splitRatio, paneOrder, paneDirection, sftpPaneOpen, followDirectory, sudoMode, visibleColumns, sftpColumnOrder, sftpShowHidden, sort], persistState, { deep: true });

// SFTP 自动连接关闭时的惰性加载：面板从收起到打开的瞬间才补发首次列目录
// （连接时已打开的面板不触发；已加载过或无会话也不触发，见 shouldLazyLoadSftpListing）。
watch(sftpPaneOpen, (open) => {
  if (!shouldLazyLoadSftpListing({ paneOpen: open, sessionLive: !!session.value, listingLoaded: sftpListingLoaded.value })) return;
  // 首次手动打开面板同样回落到服务器主目录。
  if (sftpInitialPathPending.value) {
    sftpInitialPathPending.value = false;
    void loadHomeQuiet().catch(() => loadDirectory("/", false, true));
  } else void loadDirectory();
});

// ---------------------------------------------------------------------------
// MCP 设置镜像（存储迁移批 1，IMPL_PLAN_STORAGE_SYNC）：sidecar 在 MCP serve
// 时直接消费 mcp-settings.json，pluginStore 里只存「云同步载荷」。启动时：
// store 缺失 → 从 sidecar persisted 值播种；存在但与 sidecar 不一致（云同步
// 恢复后）→ 把 store 推回 sidecar。set 是部分更新，localTransferRoot 由
// sidecar 保留，不进镜像。保存侧的双写在 SettingsDialog.saveMcpSettings。
// ---------------------------------------------------------------------------

async function syncMcpSettingsMirror() {
  const stored = loadMcpSettingsMirror();
  try {
    const remote = extractMcpSettingsMirror(await window.dbxPlugin.invoke<unknown>("mcp/settings/get", {}));
    if (stored === null) {
      persistMcpSettingsMirror(remote);
      return;
    }
    if (!mcpSettingsMirrorEquals(stored, remote)) {
      await window.dbxPlugin.invoke("mcp/settings/set", {
        maxReadBytes: stored.maxReadBytes,
        maxUploadBytes: stored.maxUploadBytes,
        maxDownloadBytes: stored.maxDownloadBytes,
        execPermissionMode: stored.execPermissionMode,
        connectionScope: stored.connectionScope,
      });
    }
  } catch {
    // sidecar 不可用（旧版/降级）：跳过，下次启动重试。
  }
}

onMounted(() => {
  document.addEventListener("click", onDocumentClickCloseMenus);
  // #218 连接过渡反馈的启动空窗：workbench 挂载到 openSession 起跑之间
  // （plugin/initialize + 连接装载）connectLog 为空，卡片只能显示静态
  // 「连接中」——先落一条启动行，卡片状态行从第一帧起就有真实进度。
  connectLog.push("info", t("connectCard.log.starting"));
  // AI 桥能力位（Warp AI 对齐批）：桥 bootstrap 与 UI 挂载同批完成，挂载后
  // 探一次供设置页横幅展示；运行时调用点各做新鲜探测（aiBridgeOk）。
  aiBridgeReady.value = aiBridgeOk();
  // 文件夹上传能力探测（issue #78）：webkitdirectory 非标准属性，缺失环境
  // （老 webview）隐藏入口，文件级上传不受影响。
  const folderProbe = document.createElement("input");
  folderProbe.type = "file";
  folderUploadSupported.value = "webkitdirectory" in folderProbe;
  document.addEventListener("click", onDocumentClickCapture, true);
  document.addEventListener("mousedown", onDocumentMouseDownCapture, true);
  // #220：window 捕获的 mouseup 兜底——mouseup 落在终端外（或被 IME 候选窗
  // 吞掉后仍可能漏到 window）时也复位守卫状态机，避免把正常移动误判幽灵。
  window.addEventListener("mouseup", onWindowMouseUpGhostGuard, true);
  document.addEventListener("keydown", onDocumentKeydown);
  document.addEventListener("focusin", trackStableFocus);
  document.addEventListener("mouseover", onTooltipOver);
  document.addEventListener("mouseout", onTooltipOut);
  document.addEventListener("focusin", onTooltipFocusIn);
  document.addEventListener("focusout", onTooltipFocusOut);
  document.addEventListener("pointerdown", hideTooltip, true);
  document.addEventListener("wheel", hideTooltip, true);
  window.addEventListener("dragleave", resetDragHighlightOnWindowLeave);
  hostFontObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
  void hydrateQuickCommands();
  void hydrateHighlightRules();
  void syncMcpSettingsMirror();
  void hydratePrefs();
  void initialize().catch((cause) => {
    terminalState.value = "error";
    showError(cause, "terminal");
  });
});

onBeforeUnmount(() => {
  disposed = true;
  splitPane.disposeAll();
  window.removeEventListener("dragleave", resetDragHighlightOnWindowLeave);
  document.removeEventListener("mouseover", onTooltipOver);
  document.removeEventListener("mouseout", onTooltipOut);
  document.removeEventListener("focusin", onTooltipFocusIn);
  document.removeEventListener("focusout", onTooltipFocusOut);
  document.removeEventListener("pointerdown", hideTooltip, true);
  document.removeEventListener("wheel", hideTooltip, true);
  hostFontObserver.disconnect();
  hideTooltip();
  window.clearTimeout(persistTimer);
  void writeWorkbenchState();
  window.clearTimeout(resizeTimer);
  window.clearTimeout(reconnectTimer.value);
  window.clearInterval(reconnectCountdownTimer.value);
  window.clearInterval(terminalDiagTimer);
  window.clearTimeout(promptHintsQuietTimer);
  stopCommandMarkerTick();
  stopAgentPromptTimer();
  resolvePasteConfirm(false);
  resolvePendingConfirmDialog(false);
  if (terminalHost.value) {
    if (terminalPasteHandler) terminalHost.value.removeEventListener("paste", terminalPasteHandler, true);
    if (terminalWheelHandler) terminalHost.value.removeEventListener("wheel", terminalWheelHandler, true);
    if (terminalMouseDownHandler) terminalHost.value.removeEventListener("mousedown", terminalMouseDownHandler);
    if (terminalMouseUpHandler) terminalHost.value.removeEventListener("mouseup", terminalMouseUpHandler);
    if (terminalHostFocusHandler) terminalHost.value.removeEventListener("mousedown", terminalHostFocusHandler, true);
    if (ghostSelectionGuardHostMouseDownHandler) terminalHost.value.removeEventListener("mousedown", ghostSelectionGuardHostMouseDownHandler, true);
    if (ghostSelectionGuardHostMouseMoveHandler) terminalHost.value.removeEventListener("mousemove", ghostSelectionGuardHostMouseMoveHandler);
    window.removeEventListener("mouseup", onWindowMouseUpGhostGuard, true);
  }
  document.removeEventListener("click", onDocumentClickCloseMenus);
  document.removeEventListener("click", onDocumentClickCapture, true);
  document.removeEventListener("mousedown", onDocumentMouseDownCapture, true);
  document.removeEventListener("keydown", onDocumentKeydown);
  document.removeEventListener("focusin", trackStableFocus);
  unsubscribeEvent?.();
  unsubscribeBinary?.();
  unsubscribeEnvironment?.();
  resizeObserver?.disconnect();
  osc52Disposable?.dispose();
  osc52Disposable = undefined;
  for (const disposable of oscFeedDisposables) disposable.dispose();
  oscFeedDisposables = [];
  disposeInput?.dispose();
  disposeWebkitInputFallback?.();
  disposeWebkitInputFallback = undefined;
  disposeSelectionCopy?.dispose();
  disposeTerminalBell?.dispose();
  disposeTerminalBell = undefined;
  terminalWriteThrottle.dispose();
  // 终端重建/会话关闭：在途写入回调整体作废，保护态复位，避免旧积压误判。
  outputInFlightBytes = 0;
  outputGate.reset();
  detachHighlightRender();
  detachActionLinks();
  detachGutterListeners();
  terminal?.dispose();
  abandonTransferWaiters(t("errors.workbenchDetached"));
});

// 空提示符快捷键引导条（TerminalPromptHints）：引导 Warp 对齐批次的键位
// （↑ 历史 / Ctrl+R 搜索 / Ctrl+Space 补全 / → 接受行内建议）。开关与一次性
// 消散旗标存 pluginStore；显隐门在 lib/terminalPromptHints.ts（纯函数），
// 行空判定经 trackPendingInput / setPendingTerminalInput 两个汇点镜像；
// 用户实际用过任一被引导功能（开面板/手动补全/接受 ghost）即永久消散。
// 声明位置收在 setup 尾部：watch 立即求值 computed（→ terminalTransferBusy
// → zmodemBusy），依赖链上有后段才声明的 const，放前面必踩 TDZ。
const promptHintsEnabled = ref(loadPromptHintsEnabled());
const promptHintsDismissed = ref(loadPromptHintsDismissed());
const promptHintsLineEmpty = ref(true);
const promptHintsAnchor = ref<SuggestionAnchor | null>(null);
// 输出活跃抑制（真机反馈：登录 banner 刷屏期引导条闪现遮挡输出）：写输出即
// 置 quiet=false，600ms 静默后放行（防抖单 timer；会话复位归位）。
const promptHintsOutputQuiet = ref(true);
let promptHintsQuietTimer: ReturnType<typeof setTimeout> | undefined;
function markTerminalOutputActive() {
  promptHintsOutputQuiet.value = false;
  if (promptHintsQuietTimer) clearTimeout(promptHintsQuietTimer);
  promptHintsQuietTimer = setTimeout(() => {
    promptHintsQuietTimer = undefined;
    promptHintsOutputQuiet.value = true;
  }, 600);
}
// 密码提示启发采样：光标行与上一行文本命中 password/passphrase 提示 → 抑制。
function passwordPromptOnScreen(): boolean {
  try {
    const buffer = terminal?.buffer.active;
    if (!buffer || buffer.type !== "normal") return false;
    const row = buffer.baseY + Math.min(buffer.cursorY, buffer.length - 1);
    for (let y = row; y >= Math.max(0, row - 1); y -= 1) {
      if (isPasswordPromptLine(buffer.getLine(y)?.translateToString(true) ?? "")) return true;
    }
  } catch {
    return false;
  }
  return false;
}
// 终端交互提示采样（issue #150 及其反馈扩展）：光标行邻域命中询问输入/
// 选择提示（动态码、密码、选择菜单、y/n 确认）→「交互待答态」。纯判定在
// lib/interactivePromptGuard，这里只做 xterm buffer 读取。
function interactivePromptOnScreen(term: Terminal | undefined = terminal): boolean {
  try {
    const buffer = term?.buffer.active;
    if (!buffer || buffer.type !== "normal") return false;
    const row = buffer.baseY + Math.min(buffer.cursorY, buffer.length - 1);
    return interactivePromptNearCursor(row, (line) => buffer.getLine(line)?.translateToString(true) ?? "");
  } catch {
    return false;
  }
}
/** 「终端交互提示待答」门：交互提示行在场（远端询问输入/要求选择）或连接
 *  挑战弹窗未决（host-key/连接挑战 workbench 回退）任一成立。惰性求值：仅
 *  键入/按键期采样，无 setup 顺序约束；分屏上下文传入活动窗格终端。 */
function interactivePromptGatePending(term: Terminal | undefined = terminal): boolean {
  return isInteractivePromptPending({
    promptLineOnScreen: interactivePromptOnScreen(term),
    challengeDialogPending: !!hostKeyPrompt.value,
  });
}
// 引导条键位标签跟随实时绑定（不写死键名）：历史搜索取 command-history 的
// 首个 Ctrl 系绑定（默认表里即 Ctrl+R，⌘⇧H 在前但 mac 上 ⌘ 系不是终端键位
// 心智），补全取 completions 首个绑定（默认 Ctrl+/）。解绑则隐藏对应项。
function promptHintsKeyLabel(actionId: TerminalHotkeyActionId, preferCtrl: boolean): string {
  const combos = terminalHotkeys.value[actionId] ?? [];
  if (!combos.length) return "";
  const pick = preferCtrl ? (combos.find((combo) => combo.startsWith("Ctrl+")) ?? combos[0]) : combos[0];
  return formatHotkeyDisplay(pick, applePlatform);
}
const promptHintsHistoryKey = computed(() => promptHintsKeyLabel("command-history", true));
const promptHintsCompletionsKey = computed(() => promptHintsKeyLabel("completions", false));
// 引导条的 ↑ 芯片只在裸 ↑ 唤起真的可用时展示（issue #108 反馈二）：静态
// 两开关之外还要求正向证据门在场——非集成会话（堡垒机 koko、fish 等）里
// ↑ 不会生效，芯片一并隐藏；idle 门随时刻变化，芯片只看稳态组合。
const historyPanelArrowUpVisible = computed(() =>
  historyPanelEnabled.value &&
  historyPanelArrowUpInvoke.value &&
  integratedPromptIdle.value &&
  historyPanelGateOpen(),
);
const promptHintsVisible = computed(() =>
  shouldShowPromptHints({
    enabled: promptHintsEnabled.value,
    dismissed: promptHintsDismissed.value,
    sessionActive: isLocalMode.value || !!session.value?.sessionId,
    lineEmpty: promptHintsLineEmpty.value,
    alternateActive: terminal?.buffer.active.type === "alternate",
    commandRunning: commandRunning.value,
    transferBusy: terminalTransferBusy.value,
    overlayOpen: suggestionOpen.value || completionOpen.value || historyPanelOpen.value || quickSelectOpen.value || searchOpen.value,
    aiSearchActive: aiSearchState.value.active,
    outputQuiet: promptHintsOutputQuiet.value,
    passwordPromptOnScreen: passwordPromptOnScreen(),
  }),
);
watch(promptHintsVisible, (visible) => {
  if (visible) promptHintsAnchor.value = readTerminalSuggestionAnchor();
});
function setPromptHintsEnabled(value: boolean) {
  promptHintsEnabled.value = value;
  savePromptHintsEnabled(value);
  // 重开开关即清除消散旗标——用户明确要再看引导。
  if (value && promptHintsDismissed.value) {
    promptHintsDismissed.value = false;
    savePromptHintsDismissed(false);
  }
}
/** 消散（✗ 或用过任一功能）：置位 + 持久化，本安装不再弹。 */
function dismissPromptHints() {
  if (promptHintsDismissed.value) return;
  promptHintsDismissed.value = true;
  savePromptHintsDismissed(true);
}

// 命令参数即时提示条（issue #224 第 1 条，FlagHintBar）：行尾 token 命中
// flagHints 语料即在光标行上方浮释义。零按键纯展示（设计稿硬约束 2）：
// 不进 overlay 键权表、不出候选；ghost/建议/补全/history/quick-select/
// 搜索/# 搜索任一开启即让位（shouldShowFlagHint 的 overlayOpen 门）。
// 开关存 pluginStore（键随白名单声明水合），声明在 setup 尾部——visible
// 依赖链上有后段才声明的门（commandRunning 等），放前段必踩 TDZ。
const flagHintEnabled = ref(loadFlagHintEnabled());
const flagHintAnchor = ref<SuggestionAnchor | null>(null);
const flagHintLine = ref("");
const flagHint = computed<FlagHint | null>(() => resolveFlagHint(flagHintLine.value));
const flagHintVisible = computed(() =>
  shouldShowFlagHint({
    enabled: flagHintEnabled.value,
    hint: flagHint.value !== null,
    alternateActive: terminal?.buffer.active.type === "alternate",
    commandRunning: commandRunning.value,
    transferBusy: terminalTransferBusy.value,
    overlayOpen:
      ghostMatch.value !== null ||
      suggestionOpen.value ||
      completionOpen.value ||
      historyPanelOpen.value ||
      quickSelectOpen.value ||
      searchOpen.value ||
      aiSearchState.value.active,
  }),
);
watch(flagHintVisible, (visible) => {
  if (visible) flagHintAnchor.value = readTerminalSuggestionAnchor();
});
// 远端历史导入可能在历史面板开启期间异步到达：命令环/时间/元数据任一变化
// 都就地刷新面板（flush sync 让刷新与数据写入同 tick 完成；面板未开启时
// refreshHistoryPanelInPlace 直接返回）。三个数据面都监听：导入可能只补时间
// 戳（命令已在环内）而不改命令环。
watch(
  [() => commandHistory.value, () => commandHistoryTimes.value, () => commandHistoryMeta.value],
  () => refreshHistoryPanelInPlace(),
  { flush: "sync" },
);
function setFlagHintEnabled(value: boolean) {
  flagHintEnabled.value = value;
  saveFlagHintEnabled(value);
}
/** 语料出处（hint 条 title）：FLAG_HINTS[command]?.source。 */
function flagHintsSource(command: string): string {
  return FLAG_HINTS[command]?.source ?? "";
}

</script>

<template>
  <main class="workbench" :class="{ 'panel-surface': panelSurface }">
    <!-- dock 工具条隐藏后：右上角低透明度微钮还原（偏好落 pluginStore）。 -->
    <button v-if="panelSurface && panelToolbarHidden" type="button" class="panel-toolbar-reveal" :title="t('panel.showToolbar')" :aria-label="t('panel.showToolbar')" @click="togglePanelToolbar"><ChevronDown /></button>
    <header v-if="!panelSurface || !panelToolbarHidden" class="toolbar" :style="toolbarStyle">
      <!-- 连接信息入口：Info 图标按钮紧跟标识区（状态徽章右侧），弹层左对齐锚定。
           Dock 面板表面整体换用下方 panel-actions 精简组（宿主 chrome 已有标题/关闭）。 -->
      <div v-if="!panelSurface" class="identity-side">
        <div class="identity">
          <span v-if="connection.color" class="connection-color" :style="{ backgroundColor: connection.color }" />
          <!-- 主标题跟随 ConnectingCard 的口径：连接名优先，未命名回退 user@host:port；
               hover 仍可看到技术标识（UUID 只在名称与 host 全缺失时兜底出现）。 -->
          <strong :title="connectionIdentity">{{ connection.name || connectionIdentity }}</strong>
          <span v-if="connection.readOnly || connectionReadOnly" class="read-only-badge">{{ t("readOnly") }}</span>
          <span class="session-pill" :class="`session-${sessionStatus}`"><span class="session-dot" aria-hidden="true" />{{ sessionPillText }}<span v-if="sessionStatus === 'reconnecting' && reconnectCountdown" class="session-pill-countdown mono">{{ t("sessionStatus.reconnectCountdown", { seconds: reconnectCountdown.seconds, attempt: reconnectCountdown.attempt }) }}</span></span>
        </div>
        <Popover :open="connectionInfoOpen" @update:open="(open) => { if (!open) connectionInfoOpen = false; }">
          <PopoverAnchor as-child>
            <button type="button" class="icon-button icon-neutral" :title="t('connectionInfo')" :aria-label="t('connectionInfo')" :aria-expanded="connectionInfoOpen" @click.stop="toggleConnectionInfo"><Info /></button>
          </PopoverAnchor>
          <PopoverContent class="popover connection-info-popover" align="start" :side-offset="5">
          <h3>{{ t("connectionInfo") }}</h3>
          <dl class="connection-info-grid">
            <dt>{{ t("connectionInfoHost") }}</dt><dd class="mono"><span v-if="metricsDistroBadge" class="distro-badge" :style="{ backgroundColor: metricsDistroBadge.color }" :title="metricsDistroBadge.name">{{ metricsDistroBadge.label }}</span> {{ connection.host || connection.name || "–" }}</dd>
            <dt>{{ t("connectionInfoPort") }}</dt><dd class="mono">{{ connection.port || 22 }}</dd>
            <dt>{{ t("connectionInfoUser") }}</dt><dd class="mono">{{ connection.username || "–" }}</dd>
            <dt>{{ t("connectionInfoAuth") }}</dt><dd>{{ connectionAuthMethodLabel }}</dd>
            <template v-if="connectionNoteText"><dt>{{ t("connectionInfoNote") }}</dt><dd class="connection-note">{{ connectionNoteText }}</dd></template>
            <template v-if="connection.readOnly || connectionReadOnly"><dt>{{ t("readOnly") }}</dt><dd>{{ t("yes") }}</dd></template>
            <ConnectionLatencyInfoRows :row="currentLatencyRow" :unsupported="latencyUnsupported" :legacy-text="connectionLatencyBusy ? t('connectionInfoMeasuring') : formatLatency(connectionLatency)" :legacy-failed="connectionLatencyFailed && !connectionLatencyBusy" :can-measure="!connectionLatencyBusy && connected" :phases="connectionTimings" :t="t" @measure="measureLatency" />
          </dl>
          </PopoverContent>
        </Popover>
      </div>
      <div v-if="!panelSurface" class="toolbar-actions">
        <!-- —— SSH 工具组·视图段（分栏/字号）：连接协议门控（!isRdpConnection）
             在组级判一次，组内按钮只保留各自其余条件（localUiMode/panelSurface）；
             RDP 连接下整组不渲染，不产生孤儿按钮。 -->
        <template v-if="!isRdpConnection">
          <button class="icon-button icon-neutral" :title="paneOrder === 'terminal-left' ? t('moveSftpLeft') : t('moveTerminalLeft')" :aria-label="paneOrder === 'terminal-left' ? t('moveSftpLeft') : t('moveTerminalLeft')" :disabled="panelSurface" @click="togglePaneOrder"><ArrowLeftRight /></button>
          <!-- Local terminal UI hides SSH-only actions outright (not disabled): the local
               shell has no SSH session to act on. -->
          <button v-if="!localUiMode" class="icon-button icon-cyan" :class="{ 'is-active': sftpPaneOpen }" :title="sftpPaneOpen ? t('sftpPane.close') : t('sftpPane.open')" :aria-label="sftpPaneOpen ? t('sftpPane.close') : t('sftpPane.open')" :aria-pressed="sftpPaneOpen" :disabled="panelSurface" @click="toggleSftpPane"><FolderOpen v-if="!sftpPaneOpen" /><PanelRightClose v-else /></button>
          <button class="icon-button" :title="t('terminalFontDecrease')" :aria-label="t('terminalFontDecrease')" @click="adjustTerminalZoom(-1)"><span class="font-step-label" aria-hidden="true">A−</span></button>
          <button class="icon-button" :title="t('terminalFontIncrease')" :aria-label="t('terminalFontIncrease')" @click="adjustTerminalZoom(1)"><span class="font-step-label" aria-hidden="true">A+</span></button>
        </template>
        <!-- —— VNC 工具组：缩放三档，与 RDP 组同款图标按钮，避免出现第二套样式。 -->
        <template v-if="isVncMode">
          <div class="rdp-scale-group" role="group" :aria-label="t('vnc.scaleMode')">
            <button class="icon-button rdp-scale-button" :class="{ 'is-active': vncScaleMode === 'fit' }" :title="t('vnc.scaleMode.fit')" :aria-label="t('vnc.scaleMode.fit')" :aria-pressed="vncScaleMode === 'fit'" @click="vncScaleMode = 'fit'"><span class="font-step-label" aria-hidden="true">{{ t("vnc.scaleMode.fit") }}</span></button>
            <button class="icon-button rdp-scale-button" :class="{ 'is-active': vncScaleMode === 'actual' }" :title="t('vnc.scaleMode.actual')" :aria-label="t('vnc.scaleMode.actual')" :aria-pressed="vncScaleMode === 'actual'" @click="vncScaleMode = 'actual'"><span class="font-step-label" aria-hidden="true">1:1</span></button>
            <button class="icon-button rdp-scale-button" :class="{ 'is-active': vncScaleMode === 'stretch' }" :title="t('vnc.scaleMode.stretch')" :aria-label="t('vnc.scaleMode.stretch')" :aria-pressed="vncScaleMode === 'stretch'" @click="vncScaleMode = 'stretch'"><span class="font-step-label" aria-hidden="true">{{ t("vnc.scaleMode.stretch") }}</span></button>
          </div>
        </template>
        <!-- —— RDP 独立工具组（isRdpMode 会话激活期）：缩放三档 + 桌面分辨率 +
             大文本粘贴 + 断开。与 SSH 组互斥、各判一次门控；SSH 工具整类隐藏后，
             这是远程桌面自己需要的操作面。 -->
        <template v-if="isRdpMode">
          <div class="rdp-scale-group" role="group" :aria-label="t('rdp.scaleMode')">
            <button class="icon-button rdp-scale-button" :class="{ 'is-active': rdpScaleMode === 'fit' }" :title="t('rdp.scaleMode.fit')" :aria-label="t('rdp.scaleMode.fit')" :aria-pressed="rdpScaleMode === 'fit'" @click="rdpScaleMode = 'fit'"><Scan /></button>
            <button class="icon-button rdp-scale-button" :class="{ 'is-active': rdpScaleMode === 'actual' }" :title="t('rdp.scaleMode.actual')" :aria-label="t('rdp.scaleMode.actual')" :aria-pressed="rdpScaleMode === 'actual'" @click="rdpScaleMode = 'actual'"><span class="font-step-label" aria-hidden="true">1:1</span></button>
            <button class="icon-button rdp-scale-button" :class="{ 'is-active': rdpScaleMode === 'stretch' }" :title="t('rdp.scaleMode.stretch')" :aria-label="t('rdp.scaleMode.stretch')" :aria-pressed="rdpScaleMode === 'stretch'" @click="rdpScaleMode = 'stretch'"><StretchHorizontal /></button>
          </div>
          <div>
            <Popover :open="rdpResolutionOpen" @update:open="(open) => { if (!open) rdpResolutionOpen = false; }">
              <PopoverAnchor as-child>
                <button class="icon-button icon-cyan" :class="{ 'is-active': rdpResolutionOpen }" :title="t('rdp.resolution.title')" :aria-label="t('rdp.resolution.title')" :aria-expanded="rdpResolutionOpen" @click.stop="rdpResolutionOpen = !rdpResolutionOpen"><Proportions /></button>
              </PopoverAnchor>
              <PopoverContent class="popover rdp-resolution-popover" align="start" :side-offset="5">
                <h3>{{ t("rdp.resolution.title") }}</h3>
                <div class="rdp-resolution-presets">
                  <button v-for="preset in RDP_RESOLUTION_PRESETS" :key="`${preset.width}x${preset.height}`" class="rdp-resolution-item" :class="{ 'is-active': isRdpResolutionActive(preset.width, preset.height) }" :disabled="rdpResizing" @click="applyRdpResolution(preset.width, preset.height)">
                    {{ rdpResolutionLabel(preset.width, preset.height) }}
                  </button>
                  <button class="rdp-resolution-item" :disabled="rdpResizing" @click="applyRdpResolution(rdpWindowProportionPreset().width, rdpWindowProportionPreset().height)">{{ t("rdp.resolution.window") }}</button>
                </div>
                <div class="rdp-resolution-custom">
                  <input v-model="rdpCustomWidth" class="mono" type="number" min="640" max="3840" :placeholder="t('rdp.width')" :aria-label="t('rdp.width')" />
                  <span aria-hidden="true">×</span>
                  <input v-model="rdpCustomHeight" class="mono" type="number" min="480" max="2160" :placeholder="t('rdp.height')" :aria-label="t('rdp.height')" />
                  <button class="primary-button" :disabled="rdpResizing || !rdpCustomWidth || !rdpCustomHeight" @click="applyRdpCustomResolution">{{ t("rdp.resolution.apply") }}</button>
                </div>
                <p v-if="rdpDesktopSize" class="muted rdp-paste-hint">{{ t("rdp.resolution.current", { width: rdpDesktopSize.width, height: rdpDesktopSize.height }) }}</p>
                <p class="muted rdp-paste-hint">{{ t("rdp.resolution.note") }}</p>
              </PopoverContent>
            </Popover>
          </div>
          <div>
            <Popover :open="rdpPasteOpen" @update:open="(open) => { if (!open) rdpPasteOpen = false; }">
              <PopoverAnchor as-child>
                <button class="icon-button icon-cyan" :class="{ 'is-active': rdpPasteOpen }" :title="t('rdp.paste.title')" :aria-label="t('rdp.paste.title')" :aria-expanded="rdpPasteOpen" @click.stop="rdpPasteOpen = !rdpPasteOpen"><ClipboardPaste /></button>
              </PopoverAnchor>
              <PopoverContent class="popover rdp-paste-popover" align="start" :side-offset="5">
                <h3>{{ t("rdp.paste.title") }}</h3>
                <textarea v-model="rdpPasteText" class="rdp-paste-text mono" :placeholder="t('rdp.paste.placeholder')" rows="8" spellcheck="false" />
                <div class="rdp-paste-actions">
                  <button class="primary-button" :disabled="!rdpPasteText" @click="rdpWriteRemoteClipboard">{{ t("rdp.paste.toClipboard") }}</button>
                  <button class="link-button" :disabled="!rdpPasteText || rdpTypingBusy" @click="rdpTypeAsKeystrokes">{{ t("rdp.paste.type") }}</button>
                </div>
                <p class="muted rdp-paste-hint">{{ t("rdp.paste.toClipboardHint") }}</p>
                <p v-if="rdpTypingTotal > 0" class="muted rdp-paste-hint">{{ rdpTypingBusy ? t("rdp.paste.typing", { sent: rdpTypingSent, total: rdpTypingTotal }) : t("rdp.paste.typeDone", { count: rdpTypingSent }) }}</p>
              </PopoverContent>
            </Popover>
          </div>
          <button class="icon-button icon-emerald" :title="t('rdp.disconnect')" :aria-label="t('rdp.disconnect')" @click="closeRdpSession"><PlugZap /></button>
        </template>
        <!-- 工具条语义分组分隔线：两侧（视图段/会话菜单）在 SSH 与 RDP 两种形态
             下都各有一侧可见，永远不会成为孤儿分隔符；其余分隔线全部收进 SSH 组。 -->
        <span class="toolbar-separator" aria-hidden="true" />
        <!-- 复制会话一级入口（对标 SecureCRT「Clone Session」）：此前多开能力只
             藏在「+」会话下拉里，用户容易误判成「一个连接只能开一个会话 tab」。
             这里提为工具条直按钮，行为完全复用 openCopiedSessionTab——forceNew
             新开工作台 tab，并在当前已认证 transport 上另开 channel（不重复 MFA/
             不重复输密码），与「+」菜单里的同名项是同一个函数。 -->
        <button
          v-if="!localUiMode && !isRdpConnection && toolbarButtonVisible('copySession')"
          class="icon-button icon-emerald"
          :disabled="!connectionId || !connected"
          :title="t('copySessionTab')"
          :aria-label="t('copySessionTab')"
          @click="openCopiedSessionTab()"
        ><Copy /></button>
        <!-- 分屏入口移驻「服务器监控」旁（见下），会话菜单保持原位置。 -->
        <!-- 会话下拉：新建 / 复制 / 命令会话 / 本地终端 / Shell 选项收敛为单入口，
             工具条不再平铺五个会话类按钮（视觉走查）。Shell 选项为同弹层视图切换
             （数据与 local/shells/list 懒加载逻辑不变）。 -->
        <div>
          <Popover :open="sessionMenuOpen" @update:open="(open) => { if (!open) sessionMenuOpen = false; }">
            <PopoverAnchor as-child>
              <button class="icon-button icon-emerald" :class="{ 'is-active': sessionMenuOpen }" :title="t('sessionMenu.title')" :aria-label="t('sessionMenu.title')" :aria-expanded="sessionMenuOpen" @click.stop="toggleSessionMenu"><SquarePlus /></button>
            </PopoverAnchor>
            <PopoverContent class="popover session-menu-popover" :class="{ 'session-menu-shell': sessionMenuShellOpen || sessionMenuShellPickOpen }" align="start" :side-offset="5">
              <template v-if="!sessionMenuShellOpen && !sessionMenuShellPickOpen">
                <h3>{{ t("sessionMenu.title") }}</h3>
                <button v-if="!localUiMode && !isRdpConnection" class="session-menu-item" :disabled="!connectionId" @click="sessionMenuOpen = false; openNewSessionTab();"><SquarePlus />{{ t("newSessionTab") }}</button>
                <button v-if="!localUiMode && !isRdpConnection" class="session-menu-item" :disabled="!connectionId || !connected" @click="sessionMenuOpen = false; openCopiedSessionTab();"><Copy />{{ t("copySessionTab") }}</button>
                <button v-if="!localUiMode && !isRdpConnection" class="session-menu-item" :disabled="!connectionId || !connected" @click="sessionMenuOpen = false; openCommandSessionTab();"><TerminalIcon />{{ t("spawnSessionTab") }}</button>
                <button v-if="!localUiMode && !isRdpConnection" class="session-menu-item" :disabled="!connectionId" @click="openSessionTitleDialog"><Pencil />{{ t("sessionTitleRename") }}</button>
                <template v-if="!localUiMode"><hr class="session-menu-separator" /></template>
                <!-- 本地终端：sidecar 所在机器的登录 shell。与 SSH 会话互斥展示，
                     已连接时经确认先关 SSH；退出态由终端覆盖层提供重开出口。
                     Telnet/VNC/RDP/串口模式下为对应的断开动作。 -->
                <button class="session-menu-item" @click="sessionMenuOpen = false; toggleLocalTerminal();"><TerminalIcon />{{ isRdpMode ? t("rdp.disconnect") : isVncMode ? t("vnc.disconnect") : isSerialMode ? t("serial.disconnect") : isTelnetMode ? t("telnet.disconnect") : localUiMode && !localShellRestored ? t("localTerminal.close") : t("localTerminal.open") }}</button>
                <button v-if="!isTelnetMode && !isSerialMode && !isVncMode && !isRdpMode" class="session-menu-item" @click="openSessionShellPick"><ChevronDown />{{ t("localTerminal.pickShell") }}</button>
                <button v-if="!isTelnetMode && !isSerialMode && !isVncMode && !isRdpMode" class="session-menu-item" @click="openSessionShellPrefs"><ChevronDown />{{ t("localTerminal.settings") }}</button>
              </template>
              <template v-else-if="sessionMenuShellPickOpen">
                <header class="session-shell-head">
                  <button class="icon-button compact" :title="t('cancel')" :aria-label="t('cancel')" @click="sessionMenuShellPickOpen = false"><ArrowLeft /></button>
                  <h3>{{ t("localTerminal.pickShell") }}</h3>
                </header>
                <p class="muted local-shell-hint">{{ t("localTerminal.pickShellHint") }}</p>
                <div v-if="localShellsLoading" class="empty compact"><Loader2 class="spinning" />{{ t("loading") }}</div>
                <template v-else-if="localShells.length">
                  <!-- dock「+」同款列表语义：点击即以该 shell 一次性打开/重启，
                       不改 localShell 默认偏好；首项 = 偏好/自动探测链。 -->
                  <button class="shell-surface-item" @click="pickLocalShell()">
                    <TerminalIcon class="h-3.5 w-3.5" />{{ t("localTerminal.autoShell") }}
                  </button>
                  <button v-for="entry in localShells" :key="entry.program" class="shell-surface-item" @click="pickLocalShell(entry.program)">
                    <TerminalIcon class="h-3.5 w-3.5" />{{ entry.name }}<span class="mono local-shell-program">{{ entry.program }}</span>
                    <span v-if="entry.isDefault" class="local-shell-badge">{{ t("localTerminal.defaultBadge") }}</span>
                    <span v-if="entry.isUserShell" class="local-shell-badge">{{ t("localTerminal.userShellBadge") }}</span>
                  </button>
                </template>
                <p v-else class="muted local-shell-hint">{{ t("localTerminal.shellsUnavailable") }}</p>
                <footer class="local-shell-footer">
                  <button class="primary-button" :disabled="localState === 'starting'" @click="sessionMenuOpen = false; sessionMenuShellPickOpen = false; pickLocalShell()">
                    {{ localUiMode ? t("localTerminal.restart") : t("localTerminal.open") }}
                  </button>
                </footer>
              </template>
              <template v-else>
                <header class="session-shell-head">
                  <button class="icon-button compact" :title="t('cancel')" :aria-label="t('cancel')" @click="sessionMenuShellOpen = false"><ArrowLeft /></button>
                  <h3>{{ t("localTerminal.settings") }}</h3>
                </header>
                <p class="muted local-shell-hint">{{ t("localTerminal.settingsHint") }}</p>
                <div v-if="localShellsLoading" class="empty compact"><Loader2 class="spinning" />{{ t("loading") }}</div>
                <template v-else-if="localShells.length">
                  <label v-for="entry in localShells" :key="entry.program" class="agent-mode-option">
                    <input type="radio" name="local-shell" :checked="localShellPref ? localShellPref === entry.program : entry.isDefault" @change="setLocalShellPref(entry.program)" />
                    <span class="local-shell-row">
                      <strong>{{ entry.name }}</strong>
                      <span class="mono local-shell-program">{{ entry.program }}</span>
                      <span v-if="entry.isDefault" class="local-shell-badge">{{ t("localTerminal.defaultBadge") }}</span>
                      <span v-if="entry.isUserShell" class="local-shell-badge">{{ t("localTerminal.userShellBadge") }}</span>
                    </span>
                  </label>
                </template>
                <p v-else class="muted local-shell-hint">{{ t("localTerminal.shellsUnavailable") }}</p>
                <label class="agent-mode-option" :title="selectedShellInjectable === false ? t('localTerminal.injectionUnavailable') : ''">
                  <input type="checkbox" name="local-shell-integration" :checked="localShellIntegrationPref" :disabled="selectedShellInjectable === false" @change="setLocalShellIntegrationPref(($event.target as HTMLInputElement).checked)" />
                  <span>{{ t("localTerminal.injection") }}</span>
                </label>
                <!-- 启动目录 + 环境变量（localShellCwd/localShellEnv 偏好）：
                     change 时落库，草稿行（未填名）只留在 UI 不持久化。 -->
                <div class="local-shell-field">
                  <label class="local-shell-field-label" for="local-shell-cwd">{{ t("localTerminal.cwdLabel") }}</label>
                  <input id="local-shell-cwd" :value="localShellCwdPref" class="mono local-shell-input" :placeholder="t('localTerminal.cwdPlaceholder')" spellcheck="false" @change="setLocalShellCwd(($event.target as HTMLInputElement).value)" />
                  <p class="muted local-shell-hint">{{ t("localTerminal.cwdHint") }}</p>
                </div>
                <div class="local-shell-field">
                  <div class="local-shell-env-head">
                    <span class="local-shell-field-label">{{ t("localTerminal.envLabel") }}</span>
                    <button class="icon-button compact" :title="t('localTerminal.envAdd')" :aria-label="t('localTerminal.envAdd')" @click="addLocalShellEnvRow"><Plus /></button>
                  </div>
                  <div v-for="(_, index) in localShellEnvPref" :key="index" class="local-shell-env-row">
                    <input v-model="localShellEnvPref[index].name" class="mono local-shell-input" :placeholder="t('localTerminal.envName')" :aria-label="t('localTerminal.envName')" spellcheck="false" @change="setLocalShellEnv()" />
                    <input v-model="localShellEnvPref[index].value" class="mono local-shell-input" :placeholder="t('localTerminal.envValue')" :aria-label="t('localTerminal.envValue')" spellcheck="false" @change="setLocalShellEnv()" />
                    <button class="icon-button compact" :title="t('localTerminal.envRemove')" :aria-label="t('localTerminal.envRemove')" @click="removeLocalShellEnvRow(index)"><Trash2 /></button>
                  </div>
                  <p class="muted local-shell-hint">{{ t("localTerminal.envHint") }}</p>
                </div>
                <footer class="local-shell-footer">
                  <!-- 本地模式中按钮保持可用：restart 语义（关当前 → 按新偏好重开）。
                       仅 starting 期间禁用防双击。 -->
                  <button
                    v-if="canOpenLocalTab"
                    class="local-tab-button"
                    :title="t('localTerminal.openInNewTab')" :aria-label="t('localTerminal.openInNewTab')"
                    @click="openLocalTerminalTab"
                  ><SquarePlus /></button>
                  <Popover :open="localShellSurfaceOpen" @update:open="(open) => (localShellSurfaceOpen = open)">
                    <PopoverAnchor as-child>
                      <button
                        v-if="canOpenLocalTab"
                        class="local-tab-button"
                        :title="t('localTerminal.openShellSurface')" :aria-label="t('localTerminal.openShellSurface')"
                        @click="openLocalShellSurfaceMenu"
                      ><ListPlus /></button>
                    </PopoverAnchor>
                    <PopoverContent class="popover" align="end" :side-offset="5">
                      <button class="shell-surface-item" @click="openLocalShellSurface()">
                        <TerminalIcon class="h-3.5 w-3.5" />{{ t("localTerminal.autoShell") }}
                      </button>
                      <!-- 已配置默认 Shell 时隐藏发现列表（与 dock「+」launch-options
                           同规则）：autoShell 项已按偏好打开，无需再选。 -->
                      <template v-if="!localShellPref">
                        <button v-for="entry in localShells" :key="entry.program" class="shell-surface-item" @click="openLocalShellSurface(entry.program)">
                          <TerminalIcon class="h-3.5 w-3.5" />{{ entry.name }}<span class="mono local-shell-program">{{ entry.program }}</span>
                        </button>
                      </template>
                      <template v-if="dockConnections.length">
                        <p class="shell-surface-header">{{ t("localTerminal.connectionTerminals") }}</p>
                        <button v-for="connection in dockConnections" :key="`conn-${connection.id}`" class="shell-surface-item" @click="openConnectionSurface(connection)">
                          <TerminalIcon class="h-3.5 w-3.5" />{{ connection.name }}
                          <ConnectionLatencyBadge class="shell-surface-latency" :row="latencyRowFor(connection.id)" :t="t" />
                        </button>
                      </template>
                    </PopoverContent>
                  </Popover>
                  <button class="primary-button" :disabled="localState === 'starting'" @click="sessionMenuOpen = false; sessionMenuShellOpen = false; localShellRestored || isLocalMode ? restartLocalTerminal() : requestLocalTerminal()">
                    {{ localUiMode ? t("localTerminal.restart") : t("localTerminal.open") }}
                  </button>
                </footer>
              </template>
            </PopoverContent>
          </Popover>
        </div>
        <!-- —— SSH 工具组·运维/命令/记录/SFTP 工具段：组级 !isRdpConnection 判
             一次，段内三条语义分隔线随组渲染，RDP 连接下不会再出现孤儿分隔符。
             组内按钮只保留 localUiMode/isSerialMode/panelSurface 等自身条件。 -->
        <template v-if="!isRdpConnection">
        <!-- 串口文件上传入口（NyaTerm 对齐 P0-3）：仅串口模式可用；传输中禁发。 -->
        <button v-if="isSerialMode" class="icon-button icon-emerald" :title="t('serial.upload.open')" :aria-label="t('serial.upload.open')" :disabled="serialUploadBusy" @click="serialUploadDialogOpen = true"><FileUp /></button>
        <button v-if="!localUiMode" class="icon-button icon-emerald" :title="t('reconnect')" :aria-label="t('reconnect')" :disabled="terminalState === 'connecting' && !reconnectPending" @click="reconnectNow"><PlugZap /></button>
        <!-- 一键 sudo -v：向当前 PTY 写入命令刷新 sudo 凭据缓存；quick sudo 自动应答
             是否启用由连接设置决定（设置弹窗），工作台不再提供开关。 -->
        <button v-if="!localUiMode" class="icon-button icon-emerald" :title="t('sudoRefresh.title')" :aria-label="t('sudoRefresh.title')" :disabled="!connected" @click="sendSudoRefresh"><ShieldCheck /></button>
        <!-- quick sudo profiles 管理入口（M32-A）已归位设置·sudo：工具条不再放
             管理类按钮，sudoRefresh 保留为会话内即时动作。 -->
        <button v-if="!localUiMode && toolbarButtonVisible('alertTriage')" class="icon-button icon-cyan" :title="t('alertTriage.title')" :aria-label="t('alertTriage.title')" @click="openAlertTriage"><Siren /></button>
        <!-- main 新增的端口转发入口同属 SSH 专属：沿用 A4 惯例在本地模式整体隐藏。 -->
        <button v-if="!localUiMode && toolbarButtonVisible('forwards')" class="icon-button icon-cyan" :title="t('forwards.title')" :aria-label="t('forwards.title')" :disabled="!connectionId" @click="forwardsOpen = true"><Network /></button>
        <!-- 监控面板入口（多服务器 dashboard 独立 tab，与连接右键 manage-monitor 同一落点）：SSH 专属，本地模式隐藏。 -->
        <button v-if="!localUiMode && canOpenMonitorPanel && toolbarButtonVisible('monitor')" class="icon-button icon-cyan" :title="t('monitor.title')" :aria-label="t('monitor.title')" :disabled="!connectionId" @click="openMonitorPanel"><Activity /></button>
        <!-- 分屏一级入口：服务器监控图标旁。点击弹出分屏面板——方向（右列/上下）
             + 数量（2/4/6 或自定义），先摆空窗格、再逐格点标题挑会话；右键同一按钮也开此面板。
             窗格标题右键 = 为该窗格挑选会话（空窗格填充 / 已绑定窗格替换）。 -->
        <div v-if="!localUiMode && !isRdpConnection && toolbarButtonVisible('splitPane')">
          <Popover :open="splitPaneMenuOpen" @update:open="(open) => { if (!open) splitPaneMenuOpen = false; }">
            <PopoverAnchor as-child>
              <button
                class="icon-button icon-emerald"
                :class="{ 'is-active': splitPaneOpen }"
                :disabled="!connectionId || !connected"
                :title="t('splitPaneMenuTitle')"
                :aria-label="t('splitPaneMenuTitle')"
                :aria-expanded="splitPaneOpen"
                @click.stop="toggleSplitPaneMenu"
                @contextmenu.prevent.stop="openSplitPaneMenu"
              ><Columns3 /></button>
            </PopoverAnchor>
            <PopoverContent class="popover split-menu-popover" align="start" :side-offset="5">
              <h3>{{ t("splitPaneMenuTitle") }}</h3>
              <!-- 布局选择器（对标 Windows 贴边 / iTerm2 的网格示意）：一整片小方格，
                   鼠标滑到哪一格，就从左上角到该格形成一个矩形选区（阴影高亮）；
                   矩形的列×行就是分屏预览，点一下按该矩形摆空窗格。 -->
              <section class="split-menu-section">
                <span class="split-menu-label">{{ t("splitPaneLayoutLabel") }}</span>
                <div v-if="splitPaneCountMax <= 0" class="split-menu-hint">{{ t("splitPaneMaxPanes", { max: SPLIT_GROUP_MAX - 1 }) }}</div>
                <template v-else>
                  <SplitLayoutPicker :max-total="splitLayoutMaxTotal" :t="t" @create="onSplitLayoutCreate" />
                </template>
              </section>
              <hr class="session-menu-separator" />
              <button type="button" class="session-menu-item" :disabled="!connected || !splitPaneCanCloneSession" @click="splitPaneMenuOpen = false; splitPane.cloneSessionInto(null)"><Copy /><span>{{ t("copySessionTab") }}</span></button>
              <button type="button" class="session-menu-item" @click="onSplitPanePickNew()"><TerminalIcon /><span>{{ t("splitPaneMirror") }}</span></button>
              <button type="button" class="session-menu-item" @click="onSplitPanelToggle()"><LayoutGrid /><span>{{ splitPaneOpen ? t("splitPaneHide") : t("splitPaneShow") }}</span></button>
              <p class="split-menu-hint">{{ t("splitPaneMenuHint") }}</p>
            </PopoverContent>
          </Popover>
        </div>
        <!-- 鲸鱼按钮独立开合 Docker 浮窗；不占用监控工作台 tab。 -->
        <button v-if="toolbarButtonVisible('docker')" class="icon-button icon-blue" :class="{ 'is-active': dockerOpen }" :title="t('docker.toolbarTitle')" :aria-label="t('docker.toolbarTitle')" :aria-pressed="dockerOpen" @click.stop="toggleDockerPanel"><DockerWhaleLogo /></button>
        <label v-if="!localUiMode" class="follow-directory-control" :title="t('followTerminal')">
          <Switch size="sm" :model-value="followDirectory" :disabled="!connected || panelSurface" @update:model-value="setDirectoryTracking" />
          <span>{{ t("followTerminal") }}</span>
        </label>
        <span class="toolbar-separator" aria-hidden="true" />
        <button v-if="!localUiMode && !panelSurface && toolbarButtonVisible('batchSend')" class="icon-button icon-neutral" :class="{ 'is-active': batchBarOpen }" :title="t('batchSendTitle')" :aria-label="t('batchSendTitle')" :aria-pressed="batchBarOpen" :disabled="!connected" @click="toggleBatchBar"><ListChecks /></button>
        <div>
          <Popover :open="quickMenuOpen" @update:open="(open) => { if (!open) quickMenuOpen = false; }">
            <PopoverAnchor as-child>
              <button v-if="toolbarButtonVisible('quickCommands')" class="icon-button icon-amber" :title="t('quickCommands')" :aria-label="t('quickCommands')" :disabled="!connected" @click.stop="toggleQuickMenu"><Zap /></button>
            </PopoverAnchor>
            <PopoverContent class="popover quick-commands-popover" align="end" :side-offset="5">
            <!-- M32-A3 后工具条只留"列表 + 搜索 + 执行"（Termius Snippets 式）：
                 新建/编辑/导入管理归位设置·终端（QuickCommandsSection）。 -->
            <h3>{{ t("quickCommands") }}</h3>
            <p class="quick-command-global-hint">{{ t("quickCommandsGlobalHint") }}</p>
            <div v-if="quickCommands.length" class="quick-search">
              <Search />
              <input v-model="quickSearch" :placeholder="t('quickCommandsSearch')" spellcheck="false" />
            </div>
            <div v-if="!quickCommands.length" class="empty compact">{{ t("quickCommandsEmpty") }}</div>
            <div v-else-if="!filteredQuickCommands.length" class="empty compact">{{ t("quickCommandsNoMatch") }}</div>
            <template v-else-if="quickHasRealGroups">
              <section v-for="group in groupedQuickCommands" :key="group.id || '__ungrouped__'" class="quick-group">
                <button class="quick-group-head" :aria-expanded="!quickCollapsedGroups.includes(group.id)" @click="toggleQuickGroupCollapse(group.id)">
                  <ChevronDown v-if="!quickCollapsedGroups.includes(group.id)" class="quick-group-chevron" />
                  <ChevronRight v-else class="quick-group-chevron" />
                  <span class="quick-group-name">{{ quickGroupName(group) }}</span>
                  <span class="quick-group-count">{{ group.commands.length }}</span>
                </button>
                <template v-if="!quickCollapsedGroups.includes(group.id)">
                  <div v-for="item in group.commands" :key="item.id" class="quick-command-row quick-card" :class="{ expanded: quickExpandedId === item.id }">
                    <button class="quick-card-main" :title="item.command" :aria-label="item.command" @click="toggleQuickExpand(item.id)">
                      <Braces class="quick-card-icon" />
                      <span class="quick-card-text">
                        <strong>{{ item.name }}</strong>
                        <span class="mono">{{ item.command }}</span>
                      </span>
                    </button>
                    <div class="quick-card-actions">
                      <button class="quick-action" :disabled="!connected" @click="sendQuickCommand(item)">{{ t("quickCommandRun") }}</button>
                      <button class="quick-action" :disabled="!connected" @click="pasteQuickCommand(item)">{{ t("quickCommandPaste") }}</button>
                    </div>
                    <div v-if="quickExpandedId === item.id" class="quick-card-full mono">{{ item.command }}</div>
                  </div>
                </template>
              </section>
            </template>
            <div v-for="item in filteredQuickCommands" v-else :key="item.id" class="quick-command-row quick-card" :class="{ expanded: quickExpandedId === item.id }">
              <button class="quick-card-main" :title="item.command" :aria-label="item.command" @click="toggleQuickExpand(item.id)">
                <Braces class="quick-card-icon" />
                <span class="quick-card-text">
                  <strong>{{ item.name }}</strong>
                  <span class="mono">{{ item.command }}</span>
                </span>
              </button>
              <div class="quick-card-actions">
                <button class="quick-action" :disabled="!connected" @click="sendQuickCommand(item)">{{ t("quickCommandRun") }}</button>
                <button class="quick-action" :disabled="!connected" @click="pasteQuickCommand(item)">{{ t("quickCommandPaste") }}</button>
              </div>
              <div v-if="quickExpandedId === item.id" class="quick-card-full mono">{{ item.command }}</div>
            </div>
            <footer class="quick-command-footer quick-command-footer--readonly">
              <span class="quick-command-limit">{{ quickCommandGroupSummary }}</span>
              <span class="quick-command-manage-hint">{{ t("quickCommands.manageHint") }}</span>
            </footer>
            </PopoverContent>
          </Popover>
        </div>
        <div>
          <Popover :open="agentModeOpen" @update:open="(open) => { if (!open) agentModeOpen = false; }">
            <PopoverAnchor as-child>
              <button v-if="toolbarButtonVisible('agentMode')" class="icon-button" :class="agentMode === 'off' ? 'icon-neutral' : 'icon-emerald is-active'" :title="t('agentTerminalQuickHint')" :aria-label="t('agentTerminalQuickHint')" :aria-pressed="agentMode !== 'off'" :disabled="!connected" @click.stop="toggleAgentModeMenu"><Bot /></button>
            </PopoverAnchor>
            <PopoverContent class="popover agent-mode-popover" align="end" :side-offset="5">
            <h3>{{ t("agentTerminalSection") }}</h3>
            <label v-for="mode in AGENT_MODES" :key="mode" class="agent-mode-option">
              <input type="radio" name="agent-mode" :checked="agentMode === mode" :disabled="agentModeBusy" @change="applyAgentMode(mode)" />
              <span>{{ t(`agentTerminal${mode === "off" ? "Off" : mode === "auto" ? "Auto" : "Strict"}`) }}</span>
            </label>
            <p class="muted agent-mode-note">{{ agentModeHint }}</p>
            </PopoverContent>
          </Popover>
        </div>
        <!-- 高亮规则管理（M32-A2）已归位设置·终端（HighlightRulesSection）：
             工具条不再放配置编辑器，渲染扫描（compiledHighlightRules）仍在。 -->
        <span class="toolbar-separator" aria-hidden="true" />
        <button v-if="toolbarButtonVisible('metrics')" class="icon-button icon-emerald" :class="{ 'is-active': metricsOpen }" :title="t('metrics')" :aria-label="t('metrics')" :aria-pressed="metricsOpen" :disabled="!connected" @click="toggleMetrics"><Gauge /></button>
        <button v-if="toolbarButtonVisible('recording')" class="icon-button" :class="{ 'is-recording': recordingActive }" :title="recordingActive ? t('recordingStop') : t('recordingTitle')" :aria-label="recordingActive ? t('recordingStop') : t('recordingTitle')" :disabled="!recordingTarget" @click="toggleRecording"><Disc /></button>
        <button v-if="toolbarButtonVisible('recordings')" class="icon-button" :class="{ 'is-active': recordingsOpen }" :title="t('recordingsTitle')" :aria-label="t('recordingsTitle')" :aria-pressed="recordingsOpen" @click="toggleRecordings"><Film /></button>
        <!-- 设置弹窗承载 SSH/SFTP/终端专属分节（sudo/agent/安全/命名编码…），
             RDP 连接下整类不适用——入口随之隐藏（RDP 实验开关在非 RDP tab 的
             设置·终端里仍可达）；审计日志只记录 SSH/SFTP 操作，RDP 从不入审计。 -->
        <button class="icon-button icon-violet" :title="t('settings')" :aria-label="t('settings')" @click="openSettings"><Settings /></button>
        <button v-if="toolbarButtonVisible('auditLog')" class="icon-button icon-amber" :title="t('auditLog.title')" :aria-label="t('auditLog.title')" @click="openAuditLog"><FileText /></button>
        <span class="toolbar-separator" aria-hidden="true" />
        <div>
          <Popover :open="columnsOpen" @update:open="(open) => { if (!open) columnsOpen = false; }">
            <PopoverAnchor as-child>
              <button v-if="toolbarButtonVisible('columns')" class="icon-button icon-violet" :title="t('customizeColumns')" :aria-label="t('customizeColumns')" :disabled="panelSurface" @click.stop="toggleColumnsMenu"><Columns3 /></button>
            </PopoverAnchor>
            <PopoverContent class="popover columns-popover" align="end" :side-offset="5">
            <label v-for="column in orderedOptionalColumns" :key="column"><input type="checkbox" :checked="visibleColumns.includes(column)" @change="toggleColumn(column)" />{{ column === "kind" ? t("sftpKind") : t(column) }}</label>
            <label><input type="checkbox" :checked="showSftpPermissions" @change="toggleSftpPermissions" />{{ t("sftpShowPermissions") }}</label>
            <label :title="t('sftpCompactRows')"><input type="checkbox" :checked="sftpCompactRows" @change="toggleSftpCompactRows" />{{ t("sftpCompactRows") }}</label>
            <hr class="columns-popover-separator" />
            <label :title="t('sftpPane.defaultOpenHint')"><input type="checkbox" :checked="sftpPaneDefaultOpen" @change="toggleSftpPaneDefaultOpen" />{{ t("sftpPane.defaultOpen") }}</label>
            <label :title="t('sftpPane.autoConnectHint')"><input type="checkbox" :checked="sftpAutoConnect" @change="toggleSftpAutoConnect" />{{ t("sftpPane.autoConnect") }}</label>
            </PopoverContent>
          </Popover>
        </div>
        <div>
          <!-- 历史卡右键菜单（ContextMenu）打开时忽略弹层的外点关闭请求：
               菜单项 pointerdown 相对弹层是"外部"，不加守卫会在 select 前把宿主弹层
               连同菜单一起卸载，动作丢失。 -->
          <button v-if="toolbarButtonVisible('transfers')" class="icon-button icon-blue" :title="t('transfers')" :aria-label="t('transfers')" :disabled="panelSurface" @click.stop="toggleTransferPanel"><ArrowUpDown /><span v-if="activeTransfers" class="activity-dot" /></button>

        </div>
        </template>
      </div>
      <!-- dock 面板左组：系统信息带（CPU/内存/网速，5s 轮询），flex:1 把
           右侧按钮组推到右缘；数据未就绪/不支持时整条隐藏不占位。 -->
      <div v-if="panelSurface" class="panel-toolbar-left">
        <div v-if="panelMetricsVisible" class="panel-metrics" :title="t('metrics')">
          <span>CPU <b>{{ panelCpuPercent ?? "–" }}%</b></span>
          <span>MEM <b>{{ panelMemPercent ?? "–" }}%</b></span>
          <span v-if="panelNetRates">↓ <b>{{ formatRate(panelNetRates.rx) }}</b> ↑ <b>{{ formatRate(panelNetRates.tx) }}</b></span>
        </div>
        <div v-else-if="panelMetricsFailed" class="panel-metrics panel-metrics-degraded" :title="panelMetricsErrorTitle">
          <span>CPU <b>–%</b></span>
          <span>MEM <b>–%</b></span>
        </div>
      </div>
      <!-- Dock 面板表面（底部栏）的精简工具区：宿主 dock chrome 已带标题与
           关闭/收起/最大化，这里只留终端快捷操作——字号、录屏、传输、配色快切、
           设置与工具条收起，密度对齐底部栏（紧凑 30px 工具条 + 透明 ghost 按钮）。 -->
      <div v-if="panelSurface" class="toolbar-actions panel-actions">
        <!-- 在 tab 打开当前连接（宿主 openWorkbench → 新 tab，panel 自己保持轻量）。 -->
        <button v-if="!localUiMode && !isRdpConnection" class="icon-button compact" :title="t('newSessionTab')" :aria-label="t('newSessionTab')" :disabled="!connectionId" @click="openNewSessionTab"><ExternalLink /></button>
        <!-- SFTP 文件面板开关：dock 默认不开，手动开合（连接后列表已就绪）。 -->
        <button v-if="!localUiMode && !isRdpConnection" class="icon-button compact" :class="{ 'is-active': sftpPaneOpen }" :title="sftpPaneOpen ? t('sftpPane.close') : t('sftpPane.open')" :aria-label="sftpPaneOpen ? t('sftpPane.close') : t('sftpPane.open')" :aria-pressed="sftpPaneOpen" @click="toggleSftpPane"><FolderOpen v-if="!sftpPaneOpen" /><PanelRightClose v-else /></button>
        <button v-if="!isRdpConnection" class="icon-button compact" :class="{ 'is-recording': recordingActive }" :title="recordingActive ? t('recordingStop') : t('recordingTitle')" :aria-label="recordingActive ? t('recordingStop') : t('recordingTitle')" :disabled="!recordingTarget" @click="toggleRecording"><Disc /></button>
        <button v-if="!isRdpConnection" class="icon-button compact" :title="t('transfers')" :aria-label="t('transfers')" @click.stop="toggleTransferPanel"><ArrowUpDown /><span v-if="activeTransfers" class="activity-dot" /></button>
        <button v-if="!isRdpMode" class="icon-button compact" :title="t('terminalFontDecrease')" :aria-label="t('terminalFontDecrease')" @click="adjustTerminalZoom(-1)"><span class="font-step-label" aria-hidden="true">A−</span></button>
        <button v-if="!isRdpMode" class="icon-button compact" :title="t('terminalFontIncrease')" :aria-label="t('terminalFontIncrease')" @click="adjustTerminalZoom(1)"><span class="font-step-label" aria-hidden="true">A+</span></button>
        <Popover v-if="!isRdpMode" :open="panelPaletteOpen" @update:open="(open) => { if (!open) panelPaletteOpen = false; }">
          <PopoverAnchor as-child>
            <button class="icon-button compact icon-violet" :class="{ 'is-active': panelPaletteOpen }" :title="t('terminalAppearance.schemeSection')" :aria-label="t('terminalAppearance.schemeSection')" :aria-expanded="panelPaletteOpen" @click.stop="panelPaletteOpen = !panelPaletteOpen"><Palette /></button>
          </PopoverAnchor>
          <PopoverContent class="popover panel-palette-popover" align="end" :side-offset="4">
            <h3>{{ t("terminalAppearance.schemeSection") }}</h3>
            <ul class="panel-palette-list" role="listbox">
              <li>
                <button type="button" class="panel-palette-row" :class="{ selected: panelActiveSchemeId === null }" role="option" :aria-selected="panelActiveSchemeId === null" @click="pickPanelScheme(null)">
                  <span class="panel-palette-name">{{ t("terminalAppearance.modeFollowHost") }}</span>
                </button>
              </li>
              <li v-for="scheme in panelSchemeChoices" :key="scheme.id">
                <button type="button" class="panel-palette-row" :class="{ selected: panelActiveSchemeId === scheme.id }" role="option" :aria-selected="panelActiveSchemeId === scheme.id" :title="scheme.name" :aria-label="scheme.name" @click="pickPanelScheme(scheme.id)">
                  <span class="panel-palette-name">{{ scheme.name }}</span>
                  <span class="panel-palette-swatch" aria-hidden="true"><i v-for="(color, index) in scheme.colors.slice(0, 6)" :key="index" :style="{ background: color }" /></span>
                </button>
              </li>
            </ul>
            <footer class="panel-palette-footer">
              <button type="button" class="link-button" @click="panelPaletteOpen = false; openSettings()"><Settings />{{ t("terminalAppearance.moreSettings") }}</button>
            </footer>
          </PopoverContent>
        </Popover>
        <button v-if="!isRdpConnection" class="icon-button compact" :title="t('settings')" :aria-label="t('settings')" @click="openSettings"><Settings /></button>
        <button class="icon-button compact" :title="t('panel.hideToolbar')" :aria-label="t('panel.hideToolbar')" :aria-pressed="panelToolbarHidden" @click="togglePanelToolbar"><ChevronUp /></button>
      </div>
      <!-- 传输弹层单实例（tab/panel 两表面共用）：Popover 挂在 header 层，锚点是
           工具条右缘下的隐形定位点（.transfer-popover-anchor，固定定位不随表面
           工具条高度变化）；tab 工具条与 dock panel-actions 里的按钮都只是
           toggleTransferPanel 的普通开关——panel 没有这组 tab 工具条实例，
           共享锚点让同一个弹层在两个表面都能弹出（内容单拷贝零复制）。 -->
      <Popover :open="transferPanelOpen" @update:open="(open) => { if (!open && !transferHistoryMenu) transferPanelOpen = false; }">
        <PopoverAnchor as-child>
          <span class="transfer-popover-anchor" aria-hidden="true" />
        </PopoverAnchor>
        <PopoverContent class="popover transfer-popover" align="end" :side-offset="5">
            <h3>{{ t("transfers") }}</h3>
            <div v-if="!transferList.length && !folderUploadProgress && !extractProgress" class="empty compact">{{ t("noTransfers") }}</div>
            <ExtractProgressCard v-if="extractProgress" :locale="locale" :progress="extractProgress" @cancel="cancelExtractJob()" />
            <!-- 文件夹批量上传（issue #78）：聚合进度卡——目录 X/Y · 文件 N/M · 字节。
                 逐文件的任务卡仍会正常出现在下方（uploadSource 注册 transferTasks）。 -->
            <article v-if="folderUploadProgress" class="transfer-card">
              <div class="transfer-title"><FolderUp /><span>{{ t("folderUpload.title") }}</span><strong>{{ folderUploadPercent(folderUploadProgress) }}%</strong></div>
              <progress :value="folderUploadPercent(folderUploadProgress)" max="100" />
              <div class="transfer-meta"><span>{{ t("folderUpload.progress", { dirs: folderUploadProgress.directoriesDone, dirsTotal: folderUploadProgress.directoriesTotal, files: folderUploadProgress.filesDone, filesTotal: folderUploadProgress.filesTotal }) }}</span><span>{{ formatBytes(folderUploadProgress.bytesDone) }} / {{ formatBytes(folderUploadProgress.totalBytes) }}</span></div>
              <p v-if="folderUploadProgress.currentFile" class="transfer-path mono" :title="folderUploadProgress.currentFile">{{ folderUploadProgress.currentFile }}</p>
            </article>
            <!-- 普通多文件上传批次聚合（issue #165）：文件 N/M + 总字节；批次
                 卡整批常驻，填补逐文件卡交接间隙的"传完就没"空窗；批次编排
                 结束后由 lib/fileBatch 延迟收尾清卡（不清会在 30s 终态清收后
                 回跳 0/N·0%）。失败后缀只在有失败时出现（失败计入不吞总数）。 -->
            <article v-if="fileBatchProgress" class="transfer-card">
              <div class="transfer-title"><FileUp /><span>{{ t("uploadBatch.title") }}</span><strong>{{ batchUploadPercent(fileBatchProgress) }}%</strong></div>
              <progress :value="batchUploadPercent(fileBatchProgress)" max="100" />
              <div class="transfer-meta"><span>{{ t("uploadBatch.progress", { files: fileBatchProgress.filesDone, filesTotal: fileBatchProgress.filesTotal }) }}<template v-if="fileBatchProgress.filesFailed"> · {{ t("uploadBatch.failed", { count: fileBatchProgress.filesFailed }) }}</template></span><span>{{ formatBytes(fileBatchProgress.bytesDone) }} / {{ formatBytes(fileBatchProgress.totalBytes) }}</span></div>
              <p v-if="fileBatchProgress.currentFile" class="transfer-path mono" :title="fileBatchProgress.currentFile">{{ fileBatchProgress.currentFile }}</p>
            </article>
            <article v-for="task in transferList" :key="task.taskId" class="transfer-card">
              <div class="transfer-title"><FileUp v-if="task.direction === 'upload'" /><Download v-else /><span>{{ task.fileName || task.taskId }}</span><span v-if="task.compression === 'gzip'" class="transfer-badge" :title="t('transferCompress.badgeHint')">{{ t("transferCompress.badge") }}</span><strong v-if="transferShowsPercent(task)">{{ transferPercent(task) }}%</strong></div>
              <progress :value="transferBarValue(task)" max="100" />
              <div class="transfer-meta"><span>{{ t(`transferStatus.${transferStatusKey(task)}`) }}</span><span v-if="task.ackLagging" class="transfer-badge" :title="t('transferStatus.ackLaggingHint')">{{ t("transferStatus.ackLagging") }}</span><span :title="transferBytesTitle(task)">{{ transferShowsPercent(task) ? `${formatBytes(transferShownBytes(task))} / ${formatBytes(task.size)}` : formatBytes(task.size) }}</span><span v-if="transferSpeeds[task.taskId]">{{ formatBytes(transferSpeeds[task.taskId]) }}/s</span></div>
              <!-- 目录下载：在传文件相对路径，让长传输有可感知的推进。 -->
              <p v-if="task.currentFile" class="transfer-path mono" :title="task.currentFile">{{ task.currentFile }}</p>
              <p v-if="task.localPath" class="transfer-path mono" :title="task.localPath">{{ task.localPath }}</p>
              <!-- 上传落点路径（issue #370）：默认改名让位/非当前目录落点在卡上
                   直接可见，用户不用再猜文件传去了哪、叫什么名。文件夹整包上传
                   的卡展示的是可见目录名，隐藏归档路径不外显。 -->
              <p v-if="task.remotePath && !task.displayFolder" class="transfer-path mono" :title="task.remotePath">{{ task.remotePath }}</p>
              <!-- 目录下载部分失败的汇总由完成 toast 承担：failedCount 与终态
                   同拍赋值，终态卡随即转入历史区，活跃卡上的失败行永远渲染
                   不到（UI 回归确认），故不再放置死分支。 -->
              <div v-if="transferPausable(task.status) || task.status === 'queued' || task.status === 'running' || task.localPath" class="transfer-actions">
                <button v-if="transferPausable(task.status)" class="icon-button" :title="t(pausedTaskIds.has(task.taskId) ? 'transferResume' : 'transferPause')" :aria-label="t(pausedTaskIds.has(task.taskId) ? 'transferResume' : 'transferPause')" @click="toggleTransferPause(task)"><Play v-if="pausedTaskIds.has(task.taskId)" /><Pause v-else /></button>
                <button v-if="task.status === 'queued' || task.status === 'running'" class="icon-button" :title="t('cancel')" :aria-label="t('cancel')" @click="cancelTransfer(task)"><X /></button>
                <button v-if="task.localPath" class="icon-button" :title="t('revealInFolder')" :aria-label="t('revealInFolder')" @click="revealTransferTarget(task.localPath)"><FolderOpen /></button>
                <button v-if="task.localPath" class="icon-button" :title="t('openDownloadedFile')" :aria-label="t('openDownloadedFile')" @click="openTransferTarget(task.localPath)"><FileText /></button>
              </div>
              <p v-if="task.error" class="task-error">{{ task.error }}</p>
            </article>
            <!-- 保留上传断点续传入口；文件选择器本身始终隐藏，仅由 Resume 按钮唤起。 -->
            <template v-if="resumableTasks.length">
              <h3 class="transfer-history-title">{{ t("resumableTitle") }}</h3>
              <article v-for="task in resumableTasks" :key="task.taskId" class="transfer-card">
                <div class="transfer-title"><FileUp /><span :title="task.remotePath">{{ task.fileName }}</span></div>
                <div class="transfer-meta"><span>{{ formatBytes(task.resumableBytes) }} / {{ formatBytes(task.size) }}</span></div>
                <div class="transfer-actions"><button class="icon-button" :title="t('resumableResume')" :aria-label="t('resumableResume')" @click="beginResumeUpload(task)"><Play /></button></div>
              </article>
            </template>
            <input ref="resumeInput" type="file" class="hidden" @change="onResumeFilePicked" />
            <!-- 传输历史与活跃任务并列展示：历史是落盘快照，不应被当前传输状态遮住。 -->
            <div class="transfer-history-head">
              <h3 class="transfer-history-title">{{ t("transfersHistory.title") }}</h3>
              <span class="transfer-history-actions">
                <button type="button" class="icon-button" :title="t('refresh')" :aria-label="t('refresh')" :disabled="transferHistoryLoading || resumableLoading" @click.stop="refreshTransferPanel"><RefreshCw :class="{ spinning: transferHistoryLoading || resumableLoading }" /></button>
                <button type="button" class="icon-button" :title="t('transfersHistory.clear')" :aria-label="t('transfersHistory.clear')" :disabled="!transferHistory.length" @click.stop="transferHistoryClearOpen = true"><Trash2 /></button>
              </span>
            </div>
            <div v-if="transferHistoryFailed" class="empty compact">
              <span>{{ t("transfersHistory.loadFailed") }}</span>
              <button type="button" class="link-button" @click.stop="refreshTransferPanel">{{ t("refresh") }}</button>
            </div>
            <div v-else-if="transferHistoryLoading && !transferHistory.length" class="empty compact"><Loader2 class="spinning" />{{ t("loading") }}</div>
            <div v-else-if="!transferHistory.length" class="empty compact">{{ t("transfersHistory.empty") }}</div>
            <ContextMenu v-for="entry in transferHistory" :key="entry.taskId" :open="transferHistoryMenu?.taskId === entry.taskId" @update:open="(open) => { if (!open && transferHistoryMenu?.taskId === entry.taskId) transferHistoryMenu = undefined; }">
              <ContextMenuTrigger as-child>
                <article class="transfer-card transfer-history-card" @contextmenu="showTransferHistoryMenu($event, entry)">
                  <div class="transfer-title"><FileUp v-if="entry.direction === 'upload'" /><Download v-else /><span :title="entry.fileName">{{ entry.fileName || entry.taskId }}</span></div>
                  <div class="transfer-meta"><span>{{ t(`transferStatus.${entry.status}`) }}</span><span>{{ formatBytes(entry.size) }}</span><span v-if="formatHistoryStartedAt(entry.startedAt)" :title="formatHistoryDuration(entry.startedAt, entry.finishedAt) || undefined">{{ formatHistoryStartedAt(entry.startedAt) }}</span></div>
                  <p v-if="entry.localPath" class="transfer-path mono" :title="entry.localPath">{{ entry.localPath }}</p>
                  <p v-if="entry.error" class="task-error">{{ entry.error }}</p>
                </article>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem @select="entry.localPath && revealTransferTarget(entry.localPath)"><FolderOpen />{{ t("revealInFolder") }}</ContextMenuItem>
                <ContextMenuItem @select="entry.localPath && openTransferTarget(entry.localPath)"><FileText />{{ t("openDownloadedFile") }}</ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
            </PopoverContent>
      </Popover>
    </header>

    <div v-if="tooltip" ref="tooltipBubble" class="app-tooltip" :class="{ 'app-tooltip-above': tooltip.above }" :style="{ left: `${tooltip.x}px`, top: `${tooltip.y}px`, '--arrow-offset': `${tooltip.arrowOffset}px` }" role="tooltip">{{ tooltip.text }}</div>
    <ToastProvider :label="t('notification')">
      <ToastRoot v-if="notice" :key="noticeKey" :open="noticeOpen" :duration="noticeActions.length ? 8000 : 3500" class="notice" @update:open="onNoticeOpenChange">
        <span>{{ notice }}</span>
        <ToastAction v-for="action in noticeActions" :key="action.label" :alt-text="action.label" class="notice-action" @click="action.run()">{{ action.label }}</ToastAction>
      </ToastRoot>
      <ToastViewport class="notice-viewport" />
    </ToastProvider>
    <ToastProvider :label="t('notification')">
      <ToastRoot v-if="sftpError" :key="sftpErrorKey" :open="sftpErrorOpen" :duration="8000" class="error-banner" @update:open="onSftpErrorOpenChange">
        <span>{{ sftpError }}</span>
        <ToastAction v-if="sftpErrorRetry" :alt-text="t('retry')" class="notice-action" @click="sftpErrorRetry()">{{ t("retry") }}</ToastAction>
        <ToastClose :title="t('close')"><X /></ToastClose>
      </ToastRoot>
      <ToastViewport class="error-viewport" />
    </ToastProvider>

    <section ref="paneContainer" :class="orderedPaneClass" :style="paneSplitStyle">
      <ContextMenu :open="terminalMenuOpen" @update:open="(open) => { if (!open) terminalMenuOpen = false; }">
        <ContextMenuTrigger as-child>
      <section class="terminal-pane" :class="{ 'drag-active': terminalDragActive, 'batch-bar-open': connected && batchBarOpen, 'batch-bar-tall': batchBarTall, 'marker-visible': commandMarker.installed, 'gutter-visible': gutterPaneVisible, 'wallpaper-active': wallpaperActive, 'split-maximized': Boolean(splitPaneMaximizedPaneId), ...transferBusyPaneClass(terminalTransferBusy) }" :style="[terminalBasis, gutterPaneStyle, splitHostStyle]" @contextmenu="showTerminalMenu" @dragenter.prevent="onTerminalDragEnter" @dragover.prevent @dragleave="onTerminalDragLeave" @drop.prevent="onTerminalDrop($event)">
        <!-- P2-9 背景图层：pointer-events:none 垫底（DOM 序先于 terminal-host），
             透明度 0.1-0.9 由设置页滑杆控制；开启期间强制 DOM 渲染器透出本层。 -->
        <div v-if="wallpaperActive" class="terminal-wallpaper" :style="{ backgroundImage: `url(${wallpaperDataUrl})`, opacity: wallpaperOpacity / 100 }" aria-hidden="true" />
        <!-- P1-3 行号/时间戳 gutter：绝对定位覆盖左缘 padding 环带（z-index 1，
             低于浮层 z-index 2），xterm 左 padding 随 --dbx-gutter-width 加宽，
             不遮文本；drop-overlay/搜索面板/诊断浮层定位不受影响。 -->
        <TerminalGutter v-if="gutterVisible" :rows="gutterRows" :width="gutterWidth" />
        <div ref="terminalHost" class="terminal-host" data-split-main="true" :class="{ 'bell-flash': terminalBellFlash, 'terminal-h-scroll': terminalBehavior.noWrap }" :style="splitTileHostStyle" @mousedown.middle="handleTerminalMiddleClick" @pointerdown="splitPane.setActivePane(null)" />
        <!-- 分屏副终端列（对标 CRT tiled sessions）：绝对定位贴右缘，宽度可拖
             分隔条调整（偏好落 ssh-split-pane-width）；主 terminal-host 经
             .split-active 收窄右缘让位。窗格纵向堆叠，副屏各自独立 xterm。 -->
        <template v-if="splitPaneRecords.length">
          <div v-if="!splitTileMode" v-show="splitPaneOpen" class="split-divider" :class="{ 'split-divider-row': splitPaneDirection === 'row' }" :aria-orientation="splitPaneDirection === 'row' ? 'horizontal' : 'vertical'" role="separator" @pointerdown.prevent="onSplitDividerPointerDown" @dblclick="onSplitDividerDblClick" />
          <div v-show="splitPaneOpen"
            class="split-column"
            :class="{ 'split-row': splitPaneDirection === 'row', 'split-grid': splitPaneGrid, 'split-grid-fixed': splitPaneGrid && splitPaneGroupColumns > 0, 'split-tile': splitTileMode }"
            @dragenter="onSplitColumnDragEnter"
            @dragover="onSplitColumnDragOver"
            @drop="onSplitColumnDrop"
            :style="splitTileMode
              ? { '--dbx-tile-cols': splitTile.columns, '--dbx-tile-rows': splitTile.rows }
              : splitPaneDirection === 'row'
                ? { height: `${splitPaneHeight}px` }
                : { width: `${splitPaneEffectiveWidth}px`, '--dbx-split-grid-cols': splitPaneGroupColumns || undefined }"
          >
            <!-- 田字形：第一格留给主窗格（主 terminal-host 用 right/bottom 留白占住），
                 从第二格开始行主序铺副窗格。 -->
            <div v-if="splitTileMode" class="split-tile-main-slot" aria-hidden="true" />
            <div v-if="splitPaneBroadcastInput" class="split-broadcast-bar" role="status">
              <Radio :size="13" aria-hidden="true" />
              <span>{{ t("splitPaneBroadcastOn") }}</span>
              <button type="button" class="split-broadcast-off" :title="t('splitPaneBroadcastOff')" :aria-label="t('splitPaneBroadcastOff')" @click="splitPane.toggleBroadcastInput()"><X :size="12" aria-hidden="true" /></button>
            </div>
            <div v-if="splitPaneGrid && !splitTileMode" class="split-grid-bar">
              <span class="split-grid-bar-label">{{ t("splitGroupColumns") }}</span>
              <button
                v-for="choice in SPLIT_GROUP_COLUMN_CHOICES"
                :key="choice"
                type="button"
                class="link-button"
                :class="{ 'is-active': splitPaneGroupColumns === choice }"
                :aria-pressed="splitPaneGroupColumns === choice"
                @click="splitPaneSetGroupColumns(choice)"
              >{{ choice === 0 ? t("splitGroupColumnsAuto") : choice }}</button>
            </div>
            <SplitTerminalPane
              v-for="(entry, i) in splitPaneRecords"
              :key="entry.id"
              :pane="entry"
              :split="splitPane"
              :t="t"
              :no-wrap="terminalBehavior.noWrap"
              :grid="splitPaneGrid"
              :index="i"
              :active="splitPaneActivePaneId === entry.id"
              :maximized="splitPaneMaximizedPaneId === entry.id"
              :broadcast="splitPaneBroadcastInput"
              :broadcast-muted="splitPane.isBroadcastMuted(entry.id)"
              @move="(delta) => splitPaneMovePane(entry.id, delta)"
              @pick="openSplitPanePicker(entry.id)"
              @clone="splitPaneMenuOpen = false; splitPane.cloneSessionInto(entry.id)"
              @swap="(sourceId) => splitPane.swapPanes(sourceId, entry.id)"
              @host-contextmenu="(event) => onSplitPaneHostContextMenu(entry.id, event)"
              @host-middleclick="(event) => onSplitPaneHostMiddleClick(entry.id, event)"
              @host-wheel="(event) => adjustTerminalZoom(event.deltaY < 0 ? 1 : -1)"
            >
              <template #overlay>
                <template v-if="splitPaneActivePaneId === entry.id">
                  <CommandSuggestions
                    v-if="suggestionOpen && suggestionItems.length"
                    :items="suggestionItems"
                    :active-index="suggestionActiveIndex"
                    :anchor="suggestionAnchor"
                    :viewport="suggestionViewport"
                    :t="t"
                    @activate="(index) => (suggestionActiveIndex = index)"
                    @fill="fillSuggestion"
                    @ignore="ignoreSuggestion"
                  />
                  <CompletionMenu
                    v-if="completionOpen && (completionItems.length || completionLoading)"
                    :items="completionItems"
                    :active-index="completionActiveIndex"
                    :anchor="completionAnchor"
                    :viewport="suggestionViewport"
                    :loading="completionLoading"
                    :t="t"
                    @activate="activateCompletion"
                    @accept="acceptCompletionRow"
                  />
                </template>
              </template>
            </SplitTerminalPane>
            <div v-if="splitPanePickOpen" class="split-picker">
              <header class="split-picker-head">
                <h3>{{ splitPanePickTitle }}</h3>
                <button type="button" class="icon-button compact" :title="t('cancel')" :aria-label="t('cancel')" @click="splitPane.closePicker()"><X /></button>
              </header>
              <button v-if="splitPaneCanCloneSession" type="button" class="session-menu-item split-picker-row split-picker-clone" :title="t('copySessionTab')" @click="splitPaneMenuOpen = false; splitPane.cloneSessionInto(splitPanePickTarget)"><Copy /><span>{{ t("copySessionTab") }}</span></button>
              <div v-if="splitPanePickLoading" class="empty compact"><Loader2 class="spinning" />{{ t("loading") }}</div>
              <template v-else>
                <!-- 已保存的 SSH 连接（含未打开）：点击先 reopenConnection 回推凭据再开会话；
                     已连接的保存连接复用当前存活会话 transport。 -->
                <section v-if="splitPanePickSaved.length" class="split-picker-section">
                  <span class="split-picker-section-label">{{ t("splitPaneSavedLabel") }}</span>
                  <button
                    v-for="row in splitPanePickSaved"
                    :key="`saved-${row.id}`"
                    type="button"
                    class="session-menu-item split-picker-row"
                    :title="splitPaneSavedTitle(row)"
                    @click="splitPane.attachSavedConnection(row)"
                  >
                    <TerminalIcon /><span class="mono">{{ splitPaneSavedLabel(row) }}</span>
                  </button>
                </section>
                <!-- 存活会话列表是复制来源：选中即在来源会话的已认证 transport 上
                     另开独立 PTY（新会话归属本工作台，不再镜像原 sessionId）。 -->
                <section v-if="splitPanePickRows.length" class="split-picker-section">
                  <span class="split-picker-section-label">{{ t("splitPaneActiveLabel") }}</span>
                  <button
                    v-for="row in splitPanePickRows"
                    :key="row.sessionId"
                    type="button"
                    class="session-menu-item split-picker-row"
                    @click="splitPane.attachPane(row)"
                  >
                    <TerminalIcon /><span class="mono">{{ splitPaneRowLabel(row) }}</span>
                  </button>
                </section>
                <p v-if="!splitPanePickSaved.length && !splitPanePickRows.length" class="muted split-picker-empty">{{ t("splitPaneNoOtherSessions") }}</p>
              </template>
            </div>
            <!-- 工具条悬浮化（图标按钮 + tooltip 承担文案）：绝对定位钉在分屏区
                 右下角，不再作为 flex 项挤占窗格空间（此前 row 模式下带文字按钮
                 会吃掉一整列宽度并换行成高条）。平时半透明，悬停/聚焦显形。 -->
            <div class="split-footer">
              <button type="button" class="split-footer-button" :class="{ 'is-active': splitPaneBroadcastInput }" :title="t(splitPaneBroadcastInput ? 'splitPaneBroadcastOff' : 'splitPaneBroadcast')" :aria-label="t(splitPaneBroadcastInput ? 'splitPaneBroadcastOff' : 'splitPaneBroadcast')" :aria-pressed="splitPaneBroadcastInput" @click="splitPane.toggleBroadcastInput()"><Radio /></button>
              <button type="button" class="split-footer-button" :title="t('splitPaneLayout')" :aria-label="t('splitPaneLayout')" @click="onSplitDirectionToggle">
                <Rows3 v-if="splitPaneDirection === 'column'" /><Columns3 v-else />
              </button>
              <!-- #304 快速多窗格：一次并行开满剩余窗格（对标 xterminal 的一键多分屏），
                   会话打开与逐个 + 完全同管线（复用已认证 transport），只是并行触发。 -->
              <button type="button" class="split-footer-button" :disabled="splitPaneRecords.length >= 3" :title="t('splitPaneQuickFill')" :aria-label="t('splitPaneQuickFill')" @click="splitPane.addPanes(3)"><LayoutGrid /></button>
              <button type="button" class="split-footer-button" :disabled="splitPaneRecords.length >= 3" :title="t('splitPaneAdd')" :aria-label="t('splitPaneAdd')" @click="splitPane.addPane()"><Plus /></button>
              <button type="button" class="split-footer-button" :title="t('splitPaneMirror')" :aria-label="t('splitPaneMirror')" @click="splitPane.openPicker()"><TerminalIcon /></button>
              <SplitQuickMenu :commands="quickCommands" :split="splitPane" :t="t" />
              <SplitTemplateMenu :split="splitPane" :tile-cols="splitTileCols" :set-tile-cols="onSplitTemplateTileCols" :main-connection-id="connectionId" :main-session-id="session?.sessionId" :main-connected="connected" :t="t" :notify="showNotice" @applied="scheduleFit" />
            </div>
          </div>
        </template>
        <!-- VNC 画布（nyaterm-parity P2 2d）：盖在 xterm 之上（z-index 2），
             帧从 vnc/frame/{id} 二进制通道进入；键盘/鼠标由画布采集后经
             keysym 映射发 vnc/input。连接态/退出覆盖层沿用 terminal-overlay。 -->
        <VncSurface v-if="isVncMode" ref="vncSurface" class="vnc-surface" :scale-mode="vncScaleMode" @input="sendVncInput" @clipboard-out="sendVncClipboard" />
        <!-- issue #264：SAS 浮钮——Windows Server 登录界面需要 Ctrl+Alt+Del，
             本机组合键被宿主拦截，只能由此显式发送按键序列。 -->
        <button v-if="isVncMode && vncState === 'running'" type="button" class="vnc-sas-button" @click="sendVncCtrlAltDel">{{ t("vnc.sendCtrlAltDel") }}</button>
        <!-- RDP 画布（nyaterm-parity P3-4）：盖在 xterm 之上（z-index 2），帧从
             rdp/frame/{id} 二进制通道进入（与 vnc/frame 同一 44 字节 patch 头）；
             键盘经扫描码映射、鼠标/滚轮原样映射发 rdp/input，服务端光标形状
             （rdp/pointer）落到画布 CSS cursor。连接态/退出覆盖层沿用
             terminal-overlay。 -->
        <RdpSurface v-if="isRdpMode" ref="rdpSurface" class="vnc-surface" :scale-mode="rdpScaleMode" @input="sendRdpInput" @clipboard-out="sendRdpClipboard" @desktop-size="(size) => (rdpDesktopSize = size)" />
        <!-- P1-2 动作链接命令预览浮签：悬停 / Alt+点击时显示建议命令文本。 -->
        <div v-if="actionLinkHint" class="action-link-hint mono" :style="{ left: `${actionLinkHint.x}px`, top: `${actionLinkHint.y}px` }">{{ actionLinkHint.text }}</div>
        <!-- #33/#71 快速输入丢失诊断浮层：Ctrl/Cmd+Shift+D 切换。keys=onData
             路由到 PTY 的按键、sends=提交宿主桥的帧、acks=sidecar 确认的帧、
             errors=桥拒绝、swallowed=传输路由吞键。三者对不上即锁定丢失层。 -->
        <div v-if="terminalDiagVisible" class="terminal-diag-overlay" @dblclick="terminalDiagVisible = false">
          keys {{ terminalDiag.keys }} · sends {{ terminalDiag.sends }} · acks {{ terminalDiag.acks }} · errors {{ terminalDiag.errors }} · swallowed {{ terminalDiag.swallowed }}
        </div>
        <!-- 空提示符快捷键引导条（引导 Warp 对齐键位）：空行静置时浮在光标行
             上方，用过任一功能或 ✗ 永久消散（lib/terminalPromptHints.ts 门）；
             定位与建议浮层同一光标锚点坐标系，底边贴光标行顶不遮输入行。 -->
        <TerminalPromptHints
          v-if="promptHintsVisible"
          :locale="locale"
          :ai-search-available="aiBridgeOk() && aiSettingsState.search"
          :arrow-up-history-enabled="historyPanelArrowUpVisible"
          :history-key-label="promptHintsHistoryKey"
          :completions-key-label="promptHintsCompletionsKey"
          :anchor="promptHintsAnchor"
          :viewport="suggestionViewport"
          @dismiss="dismissPromptHints"
        />
        <!-- 命令参数即时提示条（issue #224 第 1 条）：行尾键入 -X/--flag 命中
             语料即浮释义。零按键纯展示（不接管键盘、对指针透明）；浮层在场/
             运行中让位由 flagHintVisible 门判定。定位与引导条同一坐标系。 -->
        <FlagHintBar
          v-if="flagHintVisible && flagHint"
          :locale="locale"
          :flag="flagHint.flag"
          :description="flagHint.description"
          :command="flagHint.command"
          :source="flagHintsSource(flagHint.command)"
          :anchor="flagHintAnchor"
          :viewport="suggestionViewport"
        />
        <!-- 命令模糊建议浮层（P1-1）：锚点为光标像素坐标，读不到时贴终端底部；
             键盘（↑↓/Tab/Enter/Esc）由 handleTerminalKey 在浮层开启时优先消费。 -->
        <CommandSuggestions
          v-if="!splitPaneActivePaneId && suggestionOpen && suggestionItems.length"
          :items="suggestionItems"
          :active-index="suggestionActiveIndex"
          :anchor="suggestionAnchor"
          :viewport="suggestionViewport"
          :t="t"
          @activate="(index) => (suggestionActiveIndex = index)"
          @fill="fillSuggestion"
          @ignore="ignoreSuggestion"
        />
        <!-- 结构化补全浮层（FIG wave-1 最终架构；批次 2-1 两段渲染）：fig 引擎
             候选（CompletionItem）直用展示，keyboard.ts 规则表由
             handleCompletionKey 消费，点击回传 item 由 controller 执行 edit；
             generator 在途且无静态候选时显示 loading 占位行（Tab/Enter 放行
             shell，keyboard.ts loading 态）。 -->
        <CompletionMenu
          v-if="!splitPaneActivePaneId && completionOpen && (completionItems.length || completionLoading)"
          :items="completionItems"
          :active-index="completionActiveIndex"
          :anchor="completionAnchor"
          :viewport="suggestionViewport"
          :loading="completionLoading"
          :t="t"
          @activate="activateCompletion"
          @accept="acceptCompletionRow"
        />
        <!-- 终端行内 ghost 自动建议（对标 Warp/fish）：灰色剩余文本盖在光标右侧，
             接受键可配置（批 4e，默认 →；Ctrl+→ 逐词），handleTerminalKey 消费；
             #138 批 2 起与结构化补全菜单同屏共存。overlay DOM 而非 xterm
             decoration 的理由见 ghost 函数块注释。 -->
        <div
          v-if="ghostMatch && ghostAnchor"
          class="terminal-ghost mono"
          :style="{ left: `${ghostAnchor.x}px`, top: `${ghostAnchor.y}px` }"
        >
          <span aria-hidden="true">{{ ghostMatch.remainder }}</span>
          <!-- 键位胶囊（Warp accept-autosuggestion-hint 同位）：pointer-events
               独立放开供点击改绑菜单；ghost 容器其余区域仍不可交互。 -->
          <button
            v-if="!suggestionOpen"
            type="button"
            class="terminal-ghost-keycap"
            :title="t('terminalGhost.changeKey')" :aria-label="t('terminalGhost.changeKey')"
            @click.stop.prevent="ghostKeycapMenuOpen = !ghostKeycapMenuOpen"
            @mousedown.stop.prevent
          >{{ ghostAcceptKeyLabel }}</button>
          <div v-if="ghostKeycapMenuOpen" class="terminal-ghost-keymenu">
            <button type="button" class="terminal-ghost-keyoption" :class="{ active: !ghostTabAccept }" @click.stop.prevent="setGhostTabAccept(false)">→</button>
            <button type="button" class="terminal-ghost-keyoption" :class="{ active: ghostTabAccept }" @click.stop.prevent="setGhostTabAccept(true)">Tab</button>
            <div class="terminal-ghost-keymenu-note">{{ t("terminalGhost.keysSummary") }}</div>
          </div>
        </div>
        <!-- # AI 命令搜索模式提示（Warp AI Command Search 同位）：激活后 onData
             全部改道本地状态机、字节不进 PTY，提示条浮在光标行上方展示 query 与
             键位（底边贴光标行顶，不遮输入行）；回车发起宿主 AI 会话（ask），
             结果由用户复制回填，插件不代执行。 -->
        <div
          v-if="(aiSearchState.active || aiSearchPending) && aiSearchAnchor"
          ref="aiSearchBarEl"
          class="terminal-ai-search mono"
          :class="{ pending: aiSearchPending }"
          :style="aiSearchBarStyle"
          role="status"
        >
          <span class="terminal-ai-search-badge" aria-hidden="true">#</span>
          <template v-if="aiSearchPending">
            <span class="terminal-ai-search-query">{{ aiSearchPendingQuery }}</span>
            <span class="terminal-ai-search-keys terminal-ai-search-pending"><Loader2 class="spinning" aria-hidden="true" /> {{ t("aiSearch.pendingHint") }}<span aria-hidden="true"> · </span><kbd>Esc</kbd> {{ t("aiSearch.pendingEscHint") }}</span>
          </template>
          <template v-else>
            <span class="terminal-ai-search-query" :class="{ placeholder: !aiSearchState.query }">{{ aiSearchState.query || t("aiSearch.hintPlaceholder") }}</span>
            <span class="terminal-ai-search-keys"><kbd>Enter</kbd> {{ t("aiSearch.hintSubmit") }}<span aria-hidden="true"> · </span><kbd>Esc</kbd> {{ t("aiSearch.hintCancel") }}</span>
          </template>
        </div>
        <!-- 失败命令修复条（Warp Fix-with-AI 同位）：非弹窗不抢焦点，贴触发光标
             行顶；新命令开始/Esc 关闭/会话切换即消失。「用 AI 修复」首次发送过
             快照预览确认，输出已截断+脱敏（prepareAiOutputSnapshot）。 -->
        <div v-if="aiFixBar" class="terminal-ai-fix mono" :style="aiFixBarStyle" role="status">
          <span class="terminal-ai-fix-exit">✗ {{ aiFixBar.exitCode }}</span>
          <span class="terminal-ai-fix-command">{{ aiFixBar.command }}</span>
          <button type="button" class="terminal-ai-fix-btn" @click="aiFixFromBar">{{ t("aiFix.barAction") }}</button>
          <button type="button" class="terminal-ai-fix-close" :title="t('aiFix.barClose')" :aria-label="t('aiFix.barClose')" @click="aiFixBar = null; clearFixRecommendation()">✕</button>
        </div>
        <div v-if="!isRdpConnection && !localUiMode && (terminalDragActive || (dragActive && !sftpPaneOpen))" class="drop-overlay"><FileUp /><strong>{{ t("terminalDrop.hint") }}</strong></div>
        <TerminalSearchPanel
          v-if="searchOpen"
          :locale="locale"
          :initial-query="searchSeedQuery"
          :initial-options="searchSeedOptions"
          :match-state="searchMatchState"
          :result-index="searchResultIndex"
          :result-count="searchResultCount"
          @find-next="(query, options) => runTerminalSearch(query, options, 'next')"
          @find-previous="(query, options) => runTerminalSearch(query, options, 'prev')"
          @clear="clearTerminalSearch"
          @close="closeTerminalSearch"
        />
        <!-- Quick Select Mode（WT-1）：注册表 quick-select 动作唤起，逐项复制命中；
             Esc/↑↓/Enter 由 handleTerminalKey 的浮层分支消费，焦点不离开终端。 -->
        <TerminalQuickSelectPanel
          v-if="quickSelectOpen"
          :locale="locale"
          :hits="quickSelectHits"
          :active-index="quickSelectActive"
          @activate="(index) => (quickSelectActive = index)"
          @copy="copyQuickSelectHit"
          @close="closeQuickSelect"
        />
        <!-- Warp 式 history 面板（↑ 唤起）：commandHistory 可视化快速回填，
             选中（打开/↑↓/点击/搜索过滤）即实时回填输入行（仅回填不执行），
             悬停只浏览不抢高亮不改输入；面板内搜索框聚焦过滤，↑↓/Enter/Tab/
             Esc 经 panel-key 转发给 handleHistoryPanelKey（焦点留在输入框，
             回填后回终端），锚点定位与翻转语义同建议浮层。 -->
        <TerminalHistoryPanel
          v-if="historyPanelOpen"
          :locale="locale"
          :entries="historyPanelEntries"
          :active-index="historyPanelActiveIndex"
          :anchor="historyPanelAnchor"
          :query="historyPanelQuery"
          :viewport="suggestionViewport"
          :focus-search-on-mount="historyPanelFocusSearch"
          @update:query="(value: string) => { historyPanelPrefixMode = false; historyPanelQuery = value; updateHistoryPanelFilter(true); }"
          @panel-key="handleHistoryPanelPanelKey"
          @select="selectHistoryEntry"
          @close="closeHistoryPanel"
        />
        <div v-if="reconnectPending" class="reconnect-banner" role="status">
          <Loader2 class="spinning" />
          <span class="reconnect-text">{{ t("reconnectBanner.label") }}</span>
          <span v-if="reconnectCountdown" class="reconnect-countdown mono">{{ t("sessionStatus.reconnectCountdown", { seconds: reconnectCountdown.seconds, attempt: reconnectCountdown.attempt }) }}</span>
          <span v-if="reconnectCountdown" class="reconnect-attempt">{{ t("reconnectBanner.attempt", { attempt: reconnectCountdown.attempt }) }}</span>
          <progress v-if="reconnectCountdown" :value="reconnectCountdown.percent" max="100" />
          <button class="reconnect-now" @click="reconnectNow">{{ t("reconnectNow") }}</button>
        </div>
        <!-- 录制中悬浮控制条：底部居中，红色呼吸点 + 时长 + 停止 -->
        <div v-if="recordingActive" class="recording-float" role="status">
          <Disc class="recording-float-dot" />
          <span class="recording-elapsed mono">{{ formatDuration(recordingElapsedSec) }}</span>
          <button class="recording-stop" @click="toggleRecording"><Square />{{ t("recordingStop") }}</button>
        </div>
        <!-- 录制开始倒计时遮罩：大数字 3→2→1（:key 重触发放缩动画），Esc/点击取消 -->
        <div v-if="recordCountdown !== null" class="record-countdown-overlay" role="status" @click="cancelRecordCountdown">
          <span class="record-countdown-number" :key="recordCountdown">{{ recordCountdown }}</span>
          <span class="record-countdown-hint">{{ t("recordingCountdownHint") }}</span>
        </div>
        <!-- SSH 连接卡片：本地/串口/Telnet/VNC 会话占用的终端视图不再叠 SSH-only
             卡片（互斥展示）。Dock panel surface 不再显示瞬态连接遮罩（宿主
             预拨号、面板直出终端区域），但 FAILED/disconnected 是死路态——
             连接卡（错误文案 + 重连出口）在面板内同样要呈现，否则面板读作空白。 -->
        <div
          v-if="(!panelSurface || terminalState === 'error' || terminalState === 'disconnected') && !isLocalMode && !localShellRestored && !isSerialMode && !isTelnetMode && !isVncMode && !isRdpConnection && !isRdpMode && !quickConnectMode && !rdpGateBlocked && terminalState !== 'connected' && !reconnectPending"
          class="terminal-overlay"
        >
          <ConnectingCard
            :locale="locale"
            :name="connection.name || connectionIdentity"
            :identity="connectionIdentity"
            :state="connectCardState"
            :status-text="connectCardStatusText"
            :error-text="terminalErrorFriendly || terminalError || t('disconnected')"
            :error-detail="terminalErrorDetail"
            :logs-open="connectLogsOpen"
            :logs="connectLogEntries"
            @cancel="cancelConnect"
            @reconnect="reconnect"
            @connect="startConnect"
            @toggle-logs="connectLogsOpen = !connectLogsOpen"
          />
        </div>
        <!-- #218 面板表面连接中指示：dock/panel 直出终端区域是既定设计（宿主
             预拨号，不叠整卡遮罩），但连接期间面板完全无反馈会读作空白——给
             一颗轻量状态丸（最新连接日志行），不拦截面板交互，connected 即隐。 -->
        <div
          v-if="panelSurface && !isLocalMode && !localShellRestored && !isSerialMode && !isTelnetMode && !isVncMode && !isRdpConnection && !isRdpMode && !quickConnectMode && terminalState === 'connecting' && !reconnectPending"
          class="panel-connect-pill"
          role="status"
        >
          <Loader2 class="spinning" />
          <span>{{ connectCardStatusText || t("connecting") }}</span>
        </div>
        <!-- 本地终端启动中覆盖层：spawn 正常在数百毫秒内返回；卡在 starting
             （宿主桥丢响应、慢盘冷启动）必须有可见反馈，否则就是零信息黑屏。
             超时/失败由 startLocalTerminal 的 catch 接管转 exited + showError。 -->
        <div v-if="(isLocalMode || localShellRestored) && localState === 'starting'" class="terminal-overlay">
          <div class="local-exit-card" role="status">
            <Loader2 class="local-exit-icon spinning" />
            <strong>{{ t("localTerminal.starting") }}</strong>
          </div>
        </div>
        <!-- 本地终端退出态覆盖层（含 A4 恢复外壳：restored tab 未起 shell 时
             也由它承担外壳态，spec §8.4）：显示退出码（sidecar 未上报时不显
             示），给重开与关闭两个出口（VS Code 式终端退出体验）。 -->
        <div v-if="(isLocalMode || localShellRestored) && localState === 'exited'" class="terminal-overlay">
          <div class="local-exit-card" role="status">
            <TerminalIcon class="local-exit-icon" />
            <strong>{{ t("localTerminal.exited") }}</strong>
            <span v-if="localExitCode !== null" class="mono local-exit-code">{{ t("localTerminal.exitCode", { code: localExitCode }) }}</span>
            <div class="local-exit-actions">
              <button class="primary-button" @click="restartLocalTerminal()">{{ t("localTerminal.restart") }}</button>
              <button @click="localShellRestored ? dismissRestoredLocalShell() : closeLocalTerminal()">{{ t("localTerminal.close") }}</button>
            </div>
          </div>
        </div>
        <!-- VNC/RDP 快速入口空态（quickConnectMode）：弹窗取消/会话关闭后落回
             的可重连卡片——不显示 SSH 连接卡（无连接语义），也不留白屏。 -->
        <div v-if="quickConnectMode && !isVncMode && !isRdpMode && !rdpGateBlocked && !vncDialogOpen && !rdpDialogOpen" class="terminal-overlay">
          <div class="local-exit-card" role="status">
            <Monitor class="local-exit-icon" />
            <strong>{{ quickConnectProtocol === "vnc" ? t("vnc.quickCard.title") : t("rdp.quickCard.title") }}</strong>
            <div class="local-exit-actions">
              <button class="primary-button" @click="quickConnectProtocol === 'vnc' ? (vncDialogOpen = true) : (rdpDialogOpen = true)">{{ quickConnectProtocol === "vnc" ? t("vnc.connect") : t("rdp.connect") }}</button>
            </div>
          </div>
        </div>
        <!-- RDP 实验门覆盖层（rdp/start 被偏好拦截）：一键启用（持久化）并重试，
             与设置页同一 local/preferences/set 键；后端门保持权威，这里只是
             更近的出口。 -->
        <div v-if="rdpGateBlocked && !isRdpMode" class="terminal-overlay">
          <div class="local-exit-card" role="status">
            <TriangleAlert class="local-exit-icon" />
            <strong>{{ t("rdp.experimentalGate.title") }}</strong>
            <span class="mono local-exit-code">{{ t("rdp.experimentalGate.hint") }}</span>
            <div class="local-exit-actions">
              <button class="primary-button" :disabled="rdpGateEnabling" @click="enableRdpExperimentalAndRetry">{{ t("rdp.experimentalGate.enable") }}</button>
              <button @click="rdpGateBlocked = false">{{ t("close") }}</button>
            </div>
          </div>
        </div>
        <!-- Telnet 退出覆盖层（连接失败/对端断开）：给出关闭出口，展示
             sidecar 带回的原因文本（明文协议告警在连接弹窗里）。 -->
        <div v-if="isTelnetMode && telnetState === 'closed'" class="terminal-overlay">
          <div class="local-exit-card" role="status">
            <TriangleAlert class="local-exit-icon" />
            <strong>{{ t("telnet.closed") }}</strong>
            <span v-if="telnetError" class="mono local-exit-code">{{ telnetError }}</span>
            <div class="local-exit-actions">
              <button @click="closeTelnetSession">{{ t("telnet.close") }}</button>
            </div>
          </div>
        </div>
        <!-- 串口退出覆盖层（读线程 IO 失败/设备拔线）：给出关闭出口，展示原因。 -->
        <div v-if="isSerialMode && serialState === 'closed'" class="terminal-overlay">
          <div class="local-exit-card" role="status">
            <TriangleAlert class="local-exit-icon" />
            <strong>{{ t("serial.closed") }}</strong>
            <span v-if="serialError" class="mono local-exit-code">{{ serialError }}</span>
            <div class="local-exit-actions">
              <button @click="closeSerialSession">{{ t("serial.close") }}</button>
            </div>
          </div>
        </div>
        <!-- VNC 退出覆盖层（认证失败/服务端强制 Tight/对端断开）：给出关闭
             出口，展示 sidecar 带回的原因文本；明文/经典认证告警在连接弹窗。 -->
        <div v-if="isVncMode && vncState === 'closed'" class="terminal-overlay">
          <div class="local-exit-card" role="status">
            <TriangleAlert class="local-exit-icon" />
            <strong>{{ t("vnc.closed") }}</strong>
            <span v-if="vncError" class="mono local-exit-code">{{ vncError }}</span>
            <div class="local-exit-actions">
              <button @click="closeVncSession">{{ t("vnc.close") }}</button>
            </div>
          </div>
        </div>
        <!-- RDP 重连状态条（退避梯子进行中）：非阻塞展示进度，梯子跑完由
             closed 覆盖层接管（协议：证书/认证/协商失败永不自动重试）。 -->
        <div v-if="isRdpMode && rdpState.state === 'reconnecting'" class="zmodem-status" role="status">
          <Loader2 class="spinning" />
          <span>{{ rdpState.maxAttempts > 0 ? t("rdp.reconnectingAttempt", { attempt: rdpState.attempt, max: rdpState.maxAttempts }) : t("rdp.reconnecting") }}</span>
        </div>
        <!-- RDP 退出覆盖层（graceful close / 终态错误）：errorKind 友好文案为
             主行、sidecar 原因文本为细节行；给出 Reconnect（rdp/reconnect）与
             关闭双出口（协议：服务端主动断开不自动重连，由用户决定）。 -->
        <div v-if="isRdpMode && rdpState.state === 'closed'" class="terminal-overlay">
          <div class="local-exit-card" role="status">
            <TriangleAlert class="local-exit-icon" />
            <strong>{{ rdpClosedTitle }}</strong>
            <span v-if="rdpState.error" class="mono local-exit-code">{{ rdpState.error }}</span>
            <div class="local-exit-actions">
              <button class="primary-button" @click="reconnectRdpSession">{{ t("rdp.reconnect") }}</button>
              <!-- 认证失败是永久错误：重连只会用同一套凭据再撞一次（协议：
                   认证失败永不自动重试），把用户带回可改凭据的连接对话框。 -->
              <button v-if="rdpState.errorKind === 'authentication'" @click="rdpDialogOpen = true">{{ t("rdp.editCredentials") }}</button>
              <button @click="closeRdpSession">{{ t("rdp.close") }}</button>
            </div>
          </div>
        </div>
        <div v-if="commandMarker.installed" class="terminal-command-marker" :class="{ active: commandMarker.active, failed: !commandMarker.active && commandMarker.exitCode !== null && commandMarker.exitCode !== 0 }" :title="commandMarkerDetails" @click="terminal?.focus()">
          <Loader2 v-if="commandMarker.active" class="spinning" />
          <TriangleAlert v-else-if="commandMarker.exitCode" />
          <Info v-else />
          <span v-if="commandMarker.active" class="marker-text">{{ t("terminalCommand.running", { command: commandMarker.command || "…" }) }}</span>
          <span v-if="commandMarker.active && commandMarkerElapsed !== null" class="marker-elapsed mono">{{ formatCommandDuration(commandMarkerElapsed) }}</span>
          <span v-else-if="commandMarker.exitCode !== null" class="marker-text">{{ t("terminalCommand.finished", { code: commandMarker.exitCode, duration: formatCommandDuration(commandMarker.durationMs) }) }}</span>
          <span v-else class="marker-text">{{ t("terminalCommand.hint") }}</span>
          <span v-if="commandMarker.cwd" class="marker-cwd mono">{{ commandMarker.cwd }}</span>
        </div>
        <div v-if="agentRunning" class="agent-run-banner" role="status">
          <Loader2 class="spinning" />
          <span class="agent-run-text">{{ t("agentRunningBanner") }}</span>
          <code class="agent-run-command mono" :title="agentRunning.command">{{ agentRunning.command }}</code>
          <button class="agent-interrupt" @click="interruptAgentRun">{{ t("agentInterrupt") }}</button>
        </div>
        <div v-if="zmodemBusy" class="zmodem-status trzsz-status" role="status">
          <Loader2 class="spinning" />
          <span class="trzsz-label">{{ zmodemStatusLabel }}</span>
          <progress v-if="zmodemState === 'uploading' || zmodemState === 'receiving'" :value="zmodemPercent" max="100" />
          <span v-if="(zmodemState === 'uploading' || zmodemState === 'receiving') && zmodemFileCount > 1" class="trzsz-count mono">{{ zmodemFileIndex }}/{{ zmodemFileCount }}</span>
          <span v-if="zmodemSpeed">{{ formatBytes(zmodemSpeed) }}/s</span>
          <button class="trzsz-cancel" :title="t('cancel')" :aria-label="t('cancel')" @click="cancelZmodemUpload(true)"><X /></button>
        </div>
        <div v-if="trzszOverlayVisible" class="zmodem-status trzsz-status" role="status" :class="{ 'trzsz-done': trzszPhase === 'success', 'trzsz-failed': trzszPhase === 'failed' }">
          <Loader2 v-if="trzszPhase === 'waiting' || trzszPhase === 'transferring'" class="spinning" />
          <TriangleAlert v-else-if="trzszPhase === 'failed'" />
          <span class="trzsz-label">{{ trzszStatusLabel }}</span>
          <progress v-if="trzszPhase === 'transferring'" :value="trzszPercent" max="100" />
          <span v-if="trzszPhase === 'transferring' && trzszFileCount > 1" class="trzsz-count mono">{{ trzszFileIndex }}/{{ trzszFileCount }}</span>
          <span v-if="trzszPhase === 'transferring' && trzszSpeed" class="trzsz-speed">{{ formatBytes(trzszSpeed) }}/s</span>
          <button v-if="trzszBusy" class="trzsz-cancel" :title="t('cancel')" :aria-label="t('cancel')" @click="cancelTrzszTransfer"><X /></button>
        </div>
        <!-- 串口文件上传进度（NyaTerm 对齐 P0-3）：running 吞键入 + 可取消；
             complete/failed 保留展示，由用户点 × 收起。 -->
        <div v-if="serialUploadOverlayVisible" class="zmodem-status trzsz-status" role="status" :class="{ 'trzsz-done': serialUpload.phase === 'complete', 'trzsz-failed': serialUpload.phase === 'failed' }">
          <Loader2 v-if="serialUploadBusy" class="spinning" />
          <TriangleAlert v-else-if="serialUpload.phase === 'failed'" />
          <span class="trzsz-label">{{ serialUploadStatusLabel }}</span>
          <progress v-if="serialUploadBusy" :value="serialUploadPercentValue" max="100" />
          <span class="trzsz-count mono">{{ serialUpload.protocol.toUpperCase() }}</span>
          <button v-if="serialUploadBusy" class="trzsz-cancel" :title="t('cancel')" :aria-label="t('cancel')" @click="cancelSerialUpload"><X /></button>
          <button v-else class="trzsz-cancel" :title="t('close')" :aria-label="t('close')" @click="serialUpload = initialSerialUploadState()"><X /></button>
        </div>
        <section v-if="metricsOpen" class="metrics-float metrics-workbench-float">
          <MetricsPanel
            v-model="metricsTab"
            :locale="locale"
            :metrics="metrics"
            :loading="metricsLoading"
            :error="metricsError"
            :distro-badge="metricsDistroBadge"
            :endpoint="connection.host"
            :live="metricsLive"
            :refresh-ms="metricsRefreshMs"
            :samples="metricSamples"
            :cpu-sparkline="metricsCpuSparkline"
            :mem-sparkline="metricsMemSparkline"
            :rx-sparkline="metricsRxSparkline"
            :disks="visibleDiskMounts"
            :networks="visibleNetworkInterfaces"
            :processes-open="processesOpen"
            :process-count="processRows.length"
            :total-sorted-count="sortedProcessRows.length"
            :process-loading="processLoading"
            :process-sort-key="processSortKey"
            :visible-process-rows="visibleProcessRows"
            :process-cap="PROCESS_VISIBLE_LIMIT"
            @close="closeMetrics"
            @refresh="refreshMetrics"
            @toggle-live="toggleMetricsLive"
            @set-refresh-ms="setMetricsRefreshMs"
            @toggle-processes="toggleProcessPanel"
            @refresh-processes="refreshProcessList"
            @set-process-sort="processSortKey = $event"
            @kill="killProcessRow"
          >
          </MetricsPanel>
        </section>
        <!-- 录制记录浮条：列出 .cast 录制，可回放/导出/删除；
             M14 增加名称+内容搜索（命中行摘录）与 transcript 导出。 -->
        <section v-if="recordingsOpen" class="metrics-float recordings-float">
          <header>
            <h2>{{ t("recordingsTitle") }}</h2>
            <button v-if="recordings.length" class="icon-button recording-delete" :title="t('recordingsClear')" :aria-label="t('recordingsClear')" :disabled="recordingClearAllSubmitting" @click="recordingClearAllOpen = true"><Trash2 /></button>
            <button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="toggleRecordings"><X /></button>
          </header>
          <div class="recordings-search-row" v-if="recordings.length">
            <Search class="recordings-search-icon" />
            <input v-model="recordingsQuery" class="recordings-search" type="search" :placeholder="t('recordingsSearchPlaceholder')" :aria-label="t('recordingsSearchPlaceholder')" />
            <button v-if="recordingsQuery" class="icon-button compact" :title="t('close')" :aria-label="t('close')" @click="clearRecordingsSearch"><X /></button>
          </div>
          <div class="metrics-float-body">
            <div v-if="recordingsLoading && !recordings.length" class="empty compact"><Loader2 class="spinning" />{{ t("loading") }}</div>
            <div v-else-if="!recordings.length" class="empty compact">{{ t("recordingsEmpty") }}</div>
            <div v-else-if="!filteredRecordings.length" class="empty compact">{{ t("recordingsNoMatch") }}</div>
            <template v-for="item in filteredRecordings" :key="item.recordingId">
              <article class="recording-card">
                <Disc class="recording-icon" />
                <div class="recording-text">
                  <span class="recording-host">{{ item.host || item.recordingId }}</span>
                  <span class="recording-meta">{{ formatRecordedAt(item.startedAt) }}<template v-if="item.bytes"> · {{ formatBytes(item.bytes) }}</template></span>
                  <span v-for="(hit, hitIndex) in recordingHits[item.recordingId] ?? []" :key="hitIndex" class="recording-hit mono">{{ hit }}</span>
                </div>
                <span class="recording-duration mono">{{ formatDuration(item.durationSecs ?? 0) }}</span>
                <div class="recording-actions">
                  <button class="icon-button compact" :title="t('replayOpen')" :aria-label="t('replayOpen')" @click="openReplay(item)"><Play /></button>
                  <button class="icon-button compact" :title="t('replayExportGif')" :aria-label="t('replayExportGif')" :disabled="replayExporting" @click="exportRecordingFromList(item)"><Loader2 v-if="recordingExportingId === item.recordingId" class="spinning" /><ImagePlay v-else /></button>
                  <button class="icon-button compact" :title="t('recordingExportTranscript')" :aria-label="t('recordingExportTranscript')" :disabled="replayExporting" @click="exportRecordingTranscript(item)"><FileText /></button>
                  <button v-if="localCanSave" class="icon-button compact" :title="t('revealInFolder')" :aria-label="t('revealInFolder')" @click="revealRecording(item)"><FolderOpen /></button>
                  <button class="icon-button compact recording-delete" :title="t('recordingDelete')" :aria-label="t('recordingDelete')" @click="deleteRecording(item)"><Trash2 /></button>
                </div>
              </article>
            </template>
          </div>
        </section>
        <!-- 回放弹窗：xterm 重放 + 倍速/进度/GIF 导出 -->
        <div v-if="replayState" class="replay-overlay" @click.self="closeReplay">
          <section class="replay-modal">
            <header>
              <h2>{{ t("replayTitle") }}<span class="metrics-host"> · {{ replayState.summary.host || replayState.summary.recordingId }}</span></h2>
              <button class="icon-button" :title="t('replayClose')" :aria-label="t('replayClose')" @click="closeReplay"><X /></button>
            </header>
            <div class="replay-terminal-wrap">
              <div ref="replayHost" class="replay-terminal"></div>
              <div v-if="replayDurationMs <= 0" class="replay-empty">{{ t("replayEmpty") }}</div>
            </div>
            <div class="replay-controls">
              <button class="icon-button" :title="t(replayPlaying ? 'replayPause' : 'replayPlay')" :aria-label="t(replayPlaying ? 'replayPause' : 'replayPlay')" @click="toggleReplayPlay"><Pause v-if="replayPlaying" /><Play v-else /></button>
              <Select :model-value="String(replaySpeed)" @update:model-value="(v) => (replaySpeed = Number(v))">
                <SelectTrigger size="xs" class="replay-speed" :title="t('replaySpeed')">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="0.5">0.5×</SelectItem>
                  <SelectItem value="1">1×</SelectItem>
                  <SelectItem value="2">2×</SelectItem>
                  <SelectItem value="4">4×</SelectItem>
                </SelectContent>
              </Select>
              <input class="replay-seek" type="range" min="0" :max="Math.max(1, replayDurationMs)" :value="replayPlayheadMs" step="100" @input="onReplaySeek" />
              <span class="mono replay-time">{{ formatDuration(replayPlayheadMs / 1000) }} / {{ formatDuration(replayDurationMs / 1000) }}</span>
              <button class="link-button" :disabled="replayExporting" @click="exportReplayGif">{{ replayExporting ? t("replayExporting") : t("replayExportGif") }}</button>
            </div>
          </section>
        </div>
        <!-- 批量发送结果浮条：显示在命令条上方，可手动关闭（命令模式）。 -->
        <div v-if="connected && batchBarOpen && !isRdpConnection && batchMode === 'command' && (batchSummary || batchError)" class="batch-bar-status" role="status">
          <template v-if="batchSummary">
            <p :class="batchSummary.failed ? 'task-error' : 'muted'">
              {{ batchSummary.failed ? t("batchSendPartial", { sent: batchSummary.sent, failed: batchSummary.failed }) : t("batchSendSent", { count: batchSummary.sent }) }}
            </p>
            <div v-if="batchSummary.failed" class="batch-result-list">
              <span v-for="row in batchSummary.rows.filter((item) => !item.success)" :key="row.sessionId" class="batch-result-row mono">
                {{ batchSessionLabel(row.sessionId) }} · {{ row.error || t("batchSendFailed") }}
              </span>
            </div>
          </template>
          <p v-else class="task-error">{{ batchError }}</p>
          <button class="icon-button" :title="t('close')" :aria-label="t('close')" @click="dismissBatchResult"><X /></button>
        </div>
        <!-- 批量上传结果浮条（上传模式）：进度行 → 汇总行；失败/跳过行常驻可查。 -->
        <div v-if="connected && batchBarOpen && !isRdpConnection && batchMode === 'upload' && (uploadProgress || uploadSummary || uploadError)" class="batch-bar-status" role="status">
          <template v-if="uploadProgress">
            <p class="muted">
              <Loader2 class="spinning" />
              {{ t("batchUploadRunning", { target: uploadProgress.targetIndex, targets: uploadProgress.targetCount, file: uploadProgress.fileIndex, files: uploadProgress.fileCount }) }}
              · {{ uploadProgress.label }} · <span class="mono">{{ uploadProgress.fileName }}</span>
            </p>
          </template>
          <template v-else-if="uploadSummary">
            <p :class="uploadSummary.failed ? 'task-error' : 'muted'">
              {{ uploadSummary.failed || uploadSummary.skipped ? t("batchUploadPartial", { uploaded: uploadSummary.uploaded, failed: uploadSummary.failed, skipped: uploadSummary.skipped }) : t("batchUploadDone", { count: uploadSummary.uploaded }) }}
            </p>
            <div v-if="uploadSummary.failed || uploadSummary.skipped" class="batch-result-list">
              <span v-for="row in uploadSummary.rows.filter((item) => item.status !== 'uploaded')" :key="`${row.sessionId}-${row.fileName}`" class="batch-result-row mono" :class="{ 'task-error': row.status === 'failed' }">
                {{ batchSessionLabel(row.sessionId) }} · {{ row.fileName }} · {{ row.status === "skipped" ? t("batchUploadSkipped") : row.error || t("batchUploadFailed") }}
              </span>
            </div>
          </template>
          <p v-else class="task-error">{{ uploadError }}</p>
          <button class="icon-button" :title="t('close')" :aria-label="t('close')" @click="dismissUploadResult"><X /></button>
        </div>
        <!-- 批量发送命令条（Electerm quick-command bar）：贴终端底部，回车即发送；
             目标选择/快速命令切换/保存为快速命令均在条上完成。 -->
        <section v-if="connected && batchBarOpen && !isRdpConnection" class="batch-bar" @contextmenu.stop @mousedown.stop @click.stop>
          <!-- 模式切换（命令 / 上传）：两个模式共用下面的目标勾选与结果浮条，
               区别只在中间那一行控件——避免为批量上传再造一条独立工具条。 -->
          <div class="batch-mode-switch" role="tablist" :aria-label="t('batchUploadSummary')">
            <button type="button" role="tab" :aria-selected="batchMode === 'command'" :class="{ active: batchMode === 'command' }" :title="t('batchModeCommand')" @click="setBatchMode('command')"><TerminalIcon /><span>{{ t("batchModeCommand") }}</span></button>
            <button type="button" role="tab" :aria-selected="batchMode === 'upload'" :class="{ active: batchMode === 'upload' }" :title="t('batchModeUpload')" @click="setBatchMode('upload')"><Upload /><span>{{ t("batchModeUpload") }}</span></button>
          </div>
          <!-- 本地文件选择器：沙箱内唯一可用的"选择文件"通道（File 对象直读字节）。 -->
          <input ref="batchUploadInput" class="hidden" type="file" multiple @change="onUploadFilesInput" />
          <div>
            <!-- 底部条上的 popover 向上展开（reka side="top"，旧绝对定位会被裁切）。 -->
            <Popover :open="batchTargetsOpen" @update:open="(open) => { if (!open) batchTargetsOpen = false; }">
              <PopoverAnchor as-child>
                <button class="batch-bar-targets" :title="t('batchSendTitle')" :aria-label="t('batchSendTitle')" @click.stop="toggleBatchTargetsPopover"><ListChecks /><span>{{ t("batchSendTargets", { count: batchSelected.length, total: batchTargets.length }) }}</span></button>
              </PopoverAnchor>
              <PopoverContent class="popover batch-targets-popover" side="top" align="start" :side-offset="6">
              <p class="muted batch-send-hint">{{ t("batchSendHint") }}</p>
              <div class="command-history-header">
                <span>{{ t("batchSendTargets", { count: batchSelected.length, total: batchTargets.length }) }}</span>
                <span class="batch-target-actions">
                  <button class="link-button" @click="pickBatchTargets('connected')">{{ t("batchSendConnected") }}</button>
                  <button class="link-button" @click="pickBatchTargets('all')">{{ t("batchSendAll") }}</button>
                  <button class="link-button" :disabled="batchLoading" @click="refreshBatchTargets">{{ t("refresh") }}</button>
                </span>
              </div>
              <!-- #327 遗留：分屏组窗格快捷目标（勾选/排除/仅窗格），括号内为即将命中的目标数 -->
              <div v-if="batchPaneTargetIds.length" class="batch-pane-actions" data-testid="batch-pane-actions">
                <span class="batch-pane-label">{{ t("batchPaneTargets", { count: batchPaneTargetIds.length }) }}</span>
                <span class="batch-target-actions">
                  <button class="link-button" data-testid="batch-pane-only" @click="pickBatchPaneTargets('only')">{{ t("batchPaneOnly") }}</button>
                  <button class="link-button" data-testid="batch-pane-include" @click="pickBatchPaneTargets('include')">{{ t("batchPaneInclude") }}</button>
                  <button class="link-button" data-testid="batch-pane-exclude" @click="pickBatchPaneTargets('exclude')">{{ t("batchPaneExclude") }}</button>
                </span>
              </div>
              <div v-if="batchLoading && !batchTargets.length" class="empty compact"><Loader2 class="spinning" /><span>{{ t("batchSendLoading") }}</span></div>
              <div v-else-if="!batchTargets.length" class="empty compact">{{ t("batchSendNoSessions") }}</div>
              <div v-else class="batch-target-list">
                <label v-for="target in batchTargets" :key="target.sessionId" class="batch-target-row" :class="{ offline: target.connected === false }">
                  <input type="checkbox" :checked="batchSelected.includes(target.sessionId)" @change="toggleBatchTargetId(target.sessionId)" />
                  <span class="mono">{{ batchTargetLabel(target) }}</span>
                  <span v-if="target.sessionId === session?.sessionId" class="batch-badge">{{ t("batchSendCurrent") }}</span>
                  <span v-if="target.connected === false" class="batch-badge batch-badge-warn">{{ t("batchSendDisconnected") }}</span>
                  <span v-if="target.readOnly" class="read-only-badge">{{ t("readOnly") }}</span>
                </label>
              </div>
              </PopoverContent>
            </Popover>
          </div>
          <!-- 快速命令弹层：与右上角面板同形态（搜索 + 可折叠分组 + 命令卡片，
               复用面板样式类与折叠态），点击卡片即回填批量输入框（发送仍由
               回车/发送按钮触发）。无真实分组时保持平铺，避免单条未分组的噪声组头。 -->
          <Popover v-if="batchMode === 'command' && !batchSaveMode && quickCommands.length" :open="batchQuickOpen" @update:open="(open) => { if (!open) batchQuickOpen = false; }">
            <PopoverAnchor as-child>
              <button class="batch-bar-quick batch-bar-targets" :title="t('batchSendQuickPick')" :aria-label="t('batchSendQuickPick')" @click.stop="batchQuickOpen = !batchQuickOpen">
                <Braces />
                <span>{{ batchQuickPickName || t("batchSendQuickPick") }}</span>
              </button>
            </PopoverAnchor>
            <PopoverContent class="popover batch-quick-popover" side="top" align="start" :side-offset="6">
              <div class="quick-search">
                <Search />
                <input v-model="batchQuickSearch" :placeholder="t('quickCommandsSearch')" spellcheck="false" />
              </div>
              <div v-if="!filteredBatchQuickCommands.length" class="empty compact">{{ t("quickCommandsNoMatch") }}</div>
              <template v-else-if="quickHasRealGroups">
                <section v-for="group in groupedBatchQuickCommands" :key="group.id || '__ungrouped__'" class="quick-group">
                  <button class="quick-group-head" :aria-expanded="!quickCollapsedGroups.includes(group.id)" @click="toggleQuickGroupCollapse(group.id)">
                    <ChevronDown v-if="!quickCollapsedGroups.includes(group.id)" class="quick-group-chevron" />
                    <ChevronRight v-else class="quick-group-chevron" />
                    <span class="quick-group-name">{{ quickGroupName(group) }}</span>
                    <span class="quick-group-count">{{ group.commands.length }}</span>
                  </button>
                  <template v-if="!quickCollapsedGroups.includes(group.id)">
                    <button v-for="item in group.commands" :key="item.id" class="quick-command-row quick-card" :title="item.command" :aria-label="item.command" @click="pickBatchQuick(item)">
                      <Braces class="quick-card-icon" />
                      <span class="quick-card-text">
                        <strong>{{ item.name }}</strong>
                        <span class="mono">{{ item.command }}</span>
                      </span>
                    </button>
                  </template>
                </section>
              </template>
              <button v-for="item in filteredBatchQuickCommands" v-else :key="item.id" class="quick-command-row quick-card" :title="item.command" :aria-label="item.command" @click="pickBatchQuick(item)">
                <Braces class="quick-card-icon" />
                <span class="quick-card-text">
                  <strong>{{ item.name }}</strong>
                  <span class="mono">{{ item.command }}</span>
                </span>
              </button>
              <footer class="quick-command-footer quick-command-footer--readonly">
                <span class="quick-command-limit">{{ quickCommandGroupSummary }}</span>
              </footer>
            </PopoverContent>
          </Popover>
          <!-- 命令模式：输入 / 快速命令保存 / 发送 -->
          <template v-if="batchMode === 'command'">
          <input
            v-if="batchSaveMode"
            v-model="batchSaveName"
            class="batch-bar-input"
            :placeholder="t('quickCommandsName')"
            :maxlength="60"
            autofocus
            :disabled="batchSaving"
            @keydown.enter="confirmBatchBarSave"
          />
          <!-- 多行命令（issue #310）：textarea 自增高支持多行粘贴，Enter 发送
               （IME 组合中交还输入法），Shift+Enter 换行，↑↓ 光标在首/末行才翻历史 -->
          <textarea
            v-else
            ref="batchDraftInput"
            v-model="batchDraft"
            class="batch-bar-input batch-bar-input--multi mono"
            rows="1"
            spellcheck="false"
            :placeholder="t('batchSendPlaceholder')"
            :disabled="batchSending"
            @input="broadcastBatchBarState()"
            @keydown.up="browseBatchHistoryUp"
            @keydown.down="browseBatchHistoryDown"
            @keydown.enter="onBatchCommandEnterKey"
          />
          <template v-if="batchSaveMode">
            <button class="icon-button icon-emerald" :title="t('save')" :aria-label="t('save')" :disabled="batchSaving" @click="confirmBatchBarSave"><Save /></button>
            <button class="icon-button" :title="t('cancel')" :aria-label="t('cancel')" :disabled="batchSaving" @click="cancelBatchBarSave"><X /></button>
          </template>
          <button
            v-else
            class="icon-button"
            :title="quickCommands.length >= QUICK_COMMANDS_LIMIT ? t('quickCommandsLimit', { count: quickCommands.length, limit: QUICK_COMMANDS_LIMIT }) : t('batchBarSave')" :aria-label="quickCommands.length >= QUICK_COMMANDS_LIMIT ? t('quickCommandsLimit', { count: quickCommands.length, limit: QUICK_COMMANDS_LIMIT }) : t('batchBarSave')"
            :disabled="!batchDraft.trim() || quickCommands.length >= QUICK_COMMANDS_LIMIT"
            @click="openBatchBarSave"
          ><Save /></button>
          <button class="icon-button icon-emerald batch-bar-send" :title="t('batchSendSend')" :aria-label="t('batchSendSend')" :disabled="batchSending || !batchDraft.trim() || !batchSelected.length" @click="sendBatchCommand">
            <Loader2 v-if="batchSending" class="spinning" />
            <Send v-else />
          </button>
          </template>
          <!-- 上传模式：目标目录 + 本地文件 + 同名策略 + 上传；目标勾选沿用上面
               的「目标会话」按钮（同一份 batchSelected）。 -->
          <template v-else>
            <input
              v-model="uploadDir"
              class="batch-bar-input mono"
              spellcheck="false"
              :title="t('batchUploadPath')"
              :placeholder="t('batchUploadPathPlaceholder')"
              :disabled="uploading"
              @keydown.enter="runBatchUpload"
            />
            <button class="batch-bar-targets" :title="t('batchUploadPick')" :aria-label="t('batchUploadPick')" :disabled="uploading" @click="pickUploadFiles"><FileUp /><span>{{ t("batchUploadPick") }}</span></button>
            <Popover :open="uploadFilesOpen" @update:open="(open) => { if (!open) uploadFilesOpen = false; }">
              <PopoverAnchor as-child>
                <button class="batch-bar-targets" :title="t('batchUploadFiles', { count: uploadFiles.length })" :aria-label="t('batchUploadFiles', { count: uploadFiles.length })" @click.stop="uploadFilesOpen = !uploadFilesOpen">
                  <FileText /><span>{{ t("batchUploadFiles", { count: uploadFiles.length }) }}</span>
                </button>
              </PopoverAnchor>
              <PopoverContent class="popover batch-upload-files-popover" side="top" align="end" :side-offset="6">
                <div class="command-history-header">
                  <span>{{ t("batchUploadFiles", { count: uploadFiles.length }) }} · {{ batchUploadBytesLabel }}</span>
                  <button v-if="uploadFiles.length" class="link-button" @click="clearUploadFiles">{{ t("batchUploadClear") }}</button>
                </div>
                <p v-if="!uploadFiles.length" class="muted batch-send-hint">{{ t("batchUploadFilesEmpty") }}</p>
                <div v-else class="batch-upload-file-list">
                  <div v-for="entry in uploadFiles" :key="entry.id" class="batch-upload-file-row">
                    <FileText />
                    <span class="mono batch-upload-file-name">{{ entry.name }}</span>
                    <span class="muted batch-upload-file-size">{{ formatBytes(entry.size) }}</span>
                    <button class="icon-button" :title="t('batchUploadRemove')" :aria-label="t('batchUploadRemove')" @click="removeUploadFile(entry.id)"><X /></button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>
            <select v-model="uploadPolicy" class="batch-upload-policy" :title="t('batchUploadPolicy')" :aria-label="t('batchUploadPolicy')" :disabled="uploading">
              <option value="overwrite">{{ t("batchUploadPolicyOverwrite") }}</option>
              <option value="rename">{{ t("batchUploadPolicyRename") }}</option>
              <option value="skip">{{ t("batchUploadPolicySkip") }}</option>
            </select>
            <button class="icon-button icon-emerald batch-bar-send" :title="t('batchUploadStart')" :aria-label="t('batchUploadStart')" :disabled="!uploadReady" @click="runBatchUpload">
              <Loader2 v-if="uploading" class="spinning" />
              <Upload v-else />
            </button>
          </template>
        </section>
      </section>
        </ContextMenuTrigger>
        <!-- P2-8：Copy/Paste/Search online/Close 由 TerminalContextMenu 承载；
             插件自有菜单项经默认插槽保持在原有位置。 -->
        <TerminalContextMenu
          :open="terminalMenuOpen"
          :has-selection="terminal?.hasSelection() ?? false"
          :can-paste="connected && !terminalTransferBusy"
          :engines="ctxSearchEngines"
          :t="t"
          @copy="copyTerminalSelection"
          @paste="pasteTerminal"
          @search="searchSelectionOnline"
          @close="terminalMenuOpen = false"
        >
          <!-- 本地终端最近命令（VS Code Run Recent Command 简化版）：
               依赖 shell integration 注入的 633;E 命令行。 -->
          <template v-if="isLocalMode && localRecentCommands.length">
            <ContextMenuItem @select="rerunLocalCommand(localRecentCommands[0])"><History />{{ t("localTerminal.rerunLast") }}</ContextMenuItem>
            <ContextMenuItem v-for="command in localRecentCommands.slice(0, 5)" :key="command" @select="rerunLocalCommand(command)"><span class="mono local-rerun-command">{{ command }}</span></ContextMenuItem>
            <ContextMenuSeparator />
          </template>
          <ContextMenuItem @select="selectAllTerminal"><TextSelect />{{ t("terminalSelectAll") }}</ContextMenuItem>
          <ContextMenuItem @select="openTerminalSearch"><Search />{{ t("terminalSearch.open") }}</ContextMenuItem>
          <ContextMenuItem @select="clearTerminal"><Eraser />{{ t("terminalClear") }}</ContextMenuItem>
          <!-- #374 终端字符编码：会话内临时切换（不回写连接表单；已渲染内容
               不重绘）。仅 SSH 终端暴露（本地/RDP 无编码语义）。 -->
          <ContextMenuSub v-if="!localUiMode && !isRdpConnection">
            <ContextMenuSubTrigger class="gap-2"><Languages />{{ t("terminalEncoding.menu") }}<ChevronRight class="ml-auto opacity-60" /></ContextMenuSubTrigger>
            <ContextMenuSubContent class="min-w-44">
              <ContextMenuItem v-for="encoding in TERMINAL_ENCODINGS" :key="encoding" @select="applyTerminalEncoding(encoding)">
                <Check v-if="terminalEncoding === encoding" class="size-4" />
                <span v-else class="size-4" aria-hidden="true" />
                {{ t(`terminalEncoding.${encoding}`) }}
              </ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
          <!-- #304 快速分屏入口下沉到右键菜单：一次动作并行开满窗格（SSH 模式专属），
               分屏未开时首个成功会话会把分屏栏带出来，无需先点工具条按钮。 -->
          <ContextMenuItem v-if="!localUiMode && !isRdpConnection" :disabled="!connected" @select="splitPane.addPanes(3)"><LayoutGrid />{{ t("splitPaneQuickFill") }}</ContextMenuItem>
          <!-- 右键分屏（跨会话）：先定方向，再挑一格存活会话填进新窗格。 -->
          <ContextMenuItem v-if="!localUiMode && !isRdpConnection" :disabled="!connected" @select="onSplitChooseDirection('column')"><Columns3 />{{ t("splitPaneDirectionRight") }}</ContextMenuItem>
          <ContextMenuItem v-if="!localUiMode && !isRdpConnection" :disabled="!connected" @select="onSplitChooseDirection('row')"><Rows3 />{{ t("splitPaneDirectionBottom") }}</ContextMenuItem>
          <ContextMenuItem :disabled="!connected" @select="sendSudoRefresh"><ShieldCheck />{{ t("sudoRefresh.title") }}</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem :disabled="!connected || terminalTransferBusy || !canWrite" @select="chooseZmodem"><FileUp />{{ t("zmodemUpload") }}</ContextMenuItem>
          <ContextMenuItem :disabled="!connected || terminalTransferBusy || !canWrite" @select="chooseTrzszUpload"><FileUp />{{ t("trzszUpload") }}</ContextMenuItem>
        </TerminalContextMenu>
      </ContextMenu>

      <div
        v-if="sftpPaneOpen && !isRdpConnection && !localUiMode"
        class="divider"
        role="separator"
        :aria-orientation="currentPaneDirection() === 'column' ? 'horizontal' : 'vertical'"
        :aria-valuenow="Math.round(splitRatio)"
        aria-valuemin="35"
        aria-valuemax="80"
        :title="dividerResizeHint"
        tabindex="0"
        @pointerdown="startDividerDrag"
        @keydown="onDividerKeydown($event, nudgeSplitDivider)"
      />

      <section v-if="sftpPaneOpen && !isRdpConnection && !localUiMode" ref="sftpPane" class="sftp-pane" tabindex="-1" :class="{ 'drag-active': dragActive }" @pointerdown.capture="onSftpPointerDownCapture" @mousedown.capture="onSftpMouseDown" @mouseup.capture="onSftpMouseUp" @auxclick.capture="onSftpAuxClick" @pointerdown="focusSftpPaneOnPointerDown" @keydown="onSftpPaneKeydown" @paste.capture="onSftpClipboardPaste" @dragenter.prevent="onSftpDragEnter" @dragover.prevent @dragleave="onSftpDragLeave" @drop.prevent="onDrop">
        <div class="path-toolbar">
          <button class="icon-button" :title="t('parentFolder')" :aria-label="t('parentFolder')" :disabled="currentPath === '/'" @click="goParent"><ArrowUp /></button>
          <button class="icon-button icon-amber" :title="t('home')" :aria-label="t('home')" :disabled="!connected" @click="loadHome"><Home /></button>
          <button class="icon-button icon-cyan" :title="t('refresh')" :aria-label="t('refresh')" :disabled="!connected || loadingFiles" @click="refreshListingAndTree()"><RefreshCw :class="{ spinning: loadingFiles }" /></button>
          <!-- 「定位到终端目录」：与「跟随终端」开关无关的一次性跳转；终端尚未
               上报 cwd（精简 shell 无 OSC 7 hook）时置灰，避免跳到 / 造成误解。 -->
          <button class="icon-button" :title="t('locateTerminalDirectory')" :aria-label="t('locateTerminalDirectory')" :disabled="!connected || loadingFiles || !terminalCwd" @click="jumpToTerminalDirectory"><Crosshair /></button>
          <!-- #54 路径栏双态：非编辑态把当前路径渲染成可点击分段（末段为当前位置），
               点击分段直接回跳、点击分段外区域进入编辑；编辑态是原先的完整输入框，
               提交后回到分段展示。分段切分走 remotePathInput（有单测）。 -->
          <div class="path-bar">
            <input
              v-show="pathBarEditing"
              ref="pathBarInputEl"
              v-model="currentPath"
              spellcheck="false"
              @keydown.enter="submitPathInput"
              @keydown.esc="cancelPathBarEdit"
              @blur="pathBarEditing = false"
            />
            <nav v-show="!pathBarEditing" class="path-crumbs" tabindex="0" @click="beginPathBarEdit" @keydown.enter.self.prevent="beginPathBarEdit">
              <template v-for="(crumb, index) in pathCrumbs" :key="crumb.path">
                <!-- 根段本身显示为 "/"，其后不再渲染分隔符，避免「// home」双斜杠 -->
                <span v-if="index && pathCrumbs[index - 1].name !== '/'" class="path-crumb-sep" aria-hidden="true">/</span>
                <button v-if="index < pathCrumbs.length - 1" class="path-crumb mono" :title="crumb.path" @click.stop="goToPath(crumb.path)">{{ crumb.name }}</button>
                <span v-else class="path-crumb current mono" :title="crumb.path" aria-current="location">{{ crumb.name }}</span>
              </template>
            </nav>
          </div>
          <div>
            <Popover :open="bookmarkSaveOpen" @update:open="(open) => { if (!open) bookmarkSaveOpen = false; }">
              <PopoverAnchor as-child>
                <button class="icon-button icon-amber" :title="t('sftpBookmark.add')" :aria-label="t('sftpBookmark.add')" :disabled="!connected" @click.stop="toggleBookmarkSave"><Star /></button>
              </PopoverAnchor>
              <!-- 星标收藏弹层：label 默认取路径末段，可编辑后保存（前端先行校验 + 后端错误回显） -->
              <PopoverContent class="popover bookmark-save-popover" align="end" :side-offset="5">
              <strong class="path-history-title">{{ t("sftpBookmark.add") }}</strong>
              <span class="bookmark-save-path mono" :title="currentPath">{{ currentPath }}</span>
              <input v-model="bookmarkLabelDraft" class="bookmark-label-input mono" :maxlength="SFTP_BOOKMARK_LABEL_MAX_LENGTH" spellcheck="false" :placeholder="t('sftpBookmark.namePlaceholder')" :disabled="bookmarkSaving" autofocus @keydown.enter="confirmBookmarkSave" />
              <div class="bookmark-save-actions">
                <button class="icon-button icon-emerald" :title="t('save')" :aria-label="t('save')" :disabled="bookmarkSaving" @click="confirmBookmarkSave"><Save /></button>
                <button class="icon-button" :title="t('cancel')" :aria-label="t('cancel')" :disabled="bookmarkSaving" @click="bookmarkSaveOpen = false"><X /></button>
              </div>
              </PopoverContent>
            </Popover>
          </div>
          <div>
            <Popover :open="pathHistoryOpen" @update:open="(open) => { if (!open) pathHistoryOpen = false; }">
              <PopoverAnchor as-child>
                <button class="icon-button" :title="t('sftpPathHistory.title')" :aria-label="t('sftpPathHistory.title')" :disabled="!connected" @click.stop="togglePathHistoryMenu"><History /></button>
              </PopoverAnchor>
              <PopoverContent class="popover path-history-popover" align="end" :side-offset="5">
              <strong class="path-history-title">{{ t("sftpPathHistory.title") }}</strong>
              <button v-for="item in currentPathHistory" :key="item" class="path-item mono" :title="item" :aria-label="item" @click="goToPath(item)">{{ item }}</button>
              <div v-if="!currentPathHistory.length" class="empty compact">{{ t("sftpPathHistory.empty") }}</div>
              <!-- 书签区：点击跳转，行尾悬浮删除；全局清单（跨连接共享） -->
              <strong class="path-history-title">{{ t("sftpBookmark.title") }}</strong>
              <template v-if="sftpBookmarks.length">
                <div v-for="bookmark in sftpBookmarks" :key="bookmark.id" class="bookmark-row">
                  <button class="path-item mono" :title="`${bookmark.label} · ${bookmark.path}`" :aria-label="`${bookmark.label} · ${bookmark.path}`" @click="goToPath(bookmark.path)">{{ bookmark.label }}</button>
                  <button class="bookmark-delete" :title="t('delete')" :aria-label="t('delete')" @click.stop="removeBookmark(bookmark)"><Trash2 /></button>
                </div>
              </template>
              <div v-else class="empty compact">{{ t("sftpBookmark.empty") }}</div>
              <strong class="path-history-title">{{ t("sftpQuickPath.title") }}</strong>
              <button v-for="item in SFTP_QUICK_PATHS" :key="item" class="path-item mono" :title="item" :aria-label="item" @click="goToPath(item)">{{ item }}</button>
              </PopoverContent>
            </Popover>
          </div>
          <button class="icon-button" :title="t('sftpPaste.action')" :aria-label="t('sftpPaste.action')" :disabled="!connected || !canWrite || !sftpClipboard || pasteBusy" @click="pasteClipboard"><ClipboardPaste /></button>
          <button class="icon-button icon-teal" :title="`${t('upload')} · Ctrl/Cmd+V`" :aria-label="`${t('upload')} · Ctrl/Cmd+V`" :disabled="!connected || !canWrite" @click.stop="chooseUpload()"><FileUp /></button>
          <button v-if="folderUploadSupported" class="icon-button icon-teal" :title="t('folderUpload.title')" :aria-label="t('folderUpload.action')" :disabled="!connected || !canWrite" @click.stop="chooseFolderUpload"><FolderUp /></button>
          <button class="icon-button icon-amber" :title="t('newFolder')" :aria-label="t('newFolder')" :disabled="!connected || !canWrite" @click="operationDraft = ''; operationDialog = 'mkdir'"><FolderPlus /></button>
          <button class="icon-button icon-amber" :title="t('sftpNewFile.action')" :aria-label="t('sftpNewFile.action')" :disabled="!connected || !canWrite" @click="openNewFileDialog"><FilePlus /></button>
          <label class="follow-directory-control sudo-label" :title="!canWrite ? t('readOnly') : t('sudo.modeHint')">
            <Switch size="sm" :model-value="sudoMode" :disabled="!connected || !canWrite" @update:model-value="toggleSudoMode" />
            <span>{{ t("sudo.mode") }}</span>
          </label>
        </div>
        <!-- SFTP 面板主体：左侧 tree/quick 双 tab 侧栏（可收起）+ 右侧文件区 -->
        <div class="sftp-body">
          <ContextMenu :open="!!sideMenu" @update:open="(open) => { if (!open) sideMenu = undefined; }">
            <!-- display:contents 避免包装 span 参与 flex 布局；行右键经冒泡到达触发器。 -->
            <ContextMenuTrigger class="contents">
          <SideNavPanel
            :tab="sftpSideTab"
            :collapsed="sftpSideCollapsed"
            :tree-root="sftpTree"
            :quick-paths="sideQuickPaths"
            :current-path="currentPath"
            :connection-label="connectionId ? (connection.name || connectionIdentity) : ''"
            :latency="currentLatencyRow"
            :t="t"
            @update:tab="setSftpSideTab"
            @update:collapsed="setSftpSideCollapsed"
            @navigate="goToPath"
            @toggle-node="expandSideTreeNode"
            @refresh-tree="refreshSideTreeAndListing"
            @node-context="openSideMenu"
          />
            </ContextMenuTrigger>
            <!-- 侧栏（目录树/快捷路径）行右键：打开 / 复制路径 / 复制文件名 / 压缩 -->
            <ContextMenuContent>
              <ContextMenuItem @select="sideMenuAction('open')"><Folder />{{ t("openFolder") }}</ContextMenuItem>
              <ContextMenuItem @select="sideMenuAction('copyPath')"><Copy />{{ t("sftpCopy.copyPath") }}</ContextMenuItem>
              <ContextMenuItem @select="sideMenuAction('copyName')"><FileText />{{ t("sftpCopy.copyName") }}</ContextMenuItem>
              <ContextMenuItem :disabled="!canWrite || archiveBusy" @select="sideMenuAction('archive')"><Archive />{{ t("archive.action") }}</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
          <div class="sftp-main">
          <div class="sftp-filter-bar">
            <label class="sftp-search-input">
              <Search />
              <input v-model="sftpSearchDraft" type="search" :placeholder="t('sftpSearch.placeholder')" spellcheck="false" />
              <button v-if="sftpSearchDraft" class="sftp-search-clear" :title="t('cancel')" :aria-label="t('cancel')" @click.prevent="clearSftpSearch"><X /></button>
            </label>
            <Select :model-value="sftpTypeFilter" @update:model-value="(v) => (sftpTypeFilter = v as SftpTypeFilter)">
              <SelectTrigger size="xs" class="sftp-type-filter" :title="t('sftpFilter.all')">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{{ t("sftpFilter.all") }}</SelectItem>
                <SelectItem value="directory">{{ t("sftpFilter.folders") }}</SelectItem>
                <SelectItem value="file">{{ t("sftpFilter.files") }}</SelectItem>
              </SelectContent>
            </Select>
            <button
              class="icon-button sftp-hidden-toggle"
              :class="{ 'is-active': sftpShowHidden }"
              :title="sftpShowHidden ? t('sftpFilter.hideHidden') : t('sftpFilter.showHidden')" :aria-label="sftpShowHidden ? t('sftpFilter.hideHidden') : t('sftpFilter.showHidden')"
              :aria-pressed="sftpShowHidden"
              @click="toggleSftpShowHidden"
            >
              <Eye v-if="sftpShowHidden" />
              <EyeOff v-else />
            </button>
          </div>
          <!-- #360：框选进行中（marqueeBox 非空）隐藏批量栏，避免拖动中途批量栏
               插入把列表顶下去、选框与行的对位漂移；松开后按最终计数出现。 -->
          <div v-if="selectedUris.length > 1 && !marqueeBox" class="sftp-batch-bar">
            <span>{{ t("sftpBatch.selected", { count: selectedUris.length }) }}</span>
            <template v-if="batchProgress">
              <progress class="batch-progress-bar" :value="batchProgressPercent(batchProgress)" max="100" />
              <span class="batch-progress mono">{{ t("sftpBatch.progress", { done: batchProgress.done, total: batchProgress.total }) }}</span>
            </template>
            <button :disabled="!canWrite || archiveBusy || batchDeleteSubmitting" @click="batchArchive"><Archive />{{ t("sftpBatch.archive") }}</button>
            <button class="danger" :disabled="!canWrite || archiveBusy || batchDeleteSubmitting" @click="batchDeleteOpen = true"><Trash2 />{{ t("sftpBatch.delete") }}</button>
            <button @click="clearRowSelection"><X />{{ t("sftpBatch.clear") }}</button>
          </div>
          <!-- #209 目录跟随/连接后自动首拉失败的安静态：不弹全局错误横幅，
               在面板内给一条低调的软提示（原始错误进悬停 tooltip）+ 重试按钮。
               重试按手动导航语义执行（再失败才落全局横幅），成功或任一后续
               手动导航成功即清除；断开会话时一并清除。 -->
          <div v-if="sftpSoftError" class="sftp-soft-error" role="status" :title="sftpSoftError.detail">
            <TriangleAlert class="sftp-soft-error-icon" />
            <span class="sftp-soft-error-text">{{ sftpSoftError.message }}</span>
            <button class="sftp-soft-error-action" @click="sftpSoftError.action.run()">{{ sftpSoftError.action.label }}</button>
          </div>
          <div class="file-table" ref="fileTableEl">
            <!-- 行右键（文件操作）与空白处右键（新建/刷新）共用同一 ContextMenu 根：
                 行处理器 showFileMenu 先行设置负载，容器处理器按事件目标兜空白区；
                 定位/碰撞/Esc/外点关闭均由 reka 承担。 -->
            <ContextMenu :open="!!(fileMenu || blankMenu)" @update:open="(open) => { if (!open) { fileMenu = undefined; blankMenu = false; } }">
              <ContextMenuTrigger as-child>
            <div ref="fileRowsEl" class="file-rows" :class="{ 'file-rows--permissions-hidden': !showSftpPermissions, 'file-rows--compact': sftpCompactRows }" @scroll.passive="onFileRowsScroll" @pointerdown="onFileRowsPointerDown" @contextmenu="onFileAreaContextMenu">
              <div class="file-header" :style="sftpGridStyle">
                <!-- issue #360 续作：表头三态全选。口径与 Ctrl/Cmd+A、右键全选一致（只作用可见条目）。 -->
                <span class="col-check">
                  <Checkbox
                    class="file-check"
                    :model-value="sftpMasterCheck"
                    :disabled="!visibleEntries.length"
                    :aria-label="t('sftpBatch.selectAll')"
                    :title="t('sftpBatch.selectAll')"
                    @update:model-value="toggleMasterCheck"
                  />
                </span>
                <template v-for="column in orderedVisibleColumns" :key="column">
                  <button v-if="column === 'name'" class="col-wrap" :class="columnDragClass(column)" :data-column="column" @pointerdown="(e) => onColPointerDown(column, e)" @click="toggleSort('name')">{{ t("name") }}<component :is="sortIcon('name')" /><span class="col-resizer" @pointerdown="(e) => onColResizeStart('name', e)" @click.stop /></button>
                  <button v-else-if="column === 'modified'" class="col-wrap" :class="columnDragClass(column)" :data-column="column" @pointerdown="(e) => onColPointerDown(column, e)" @click="toggleSort('modified')">{{ t("modified") }}<component :is="sortIcon('modified')" /><span class="col-resizer" @pointerdown="(e) => onColResizeStart('modified', e)" @click.stop /></button>
                  <button v-else-if="column === 'size'" class="col-wrap" :class="columnDragClass(column)" :data-column="column" @pointerdown="(e) => onColPointerDown(column, e)" @click="toggleSort('size')">{{ t("size") }}<component :is="sortIcon('size')" /><span class="col-resizer" @pointerdown="(e) => onColResizeStart('size', e)" @click.stop /></button>
                  <span v-else class="col-wrap" :class="columnDragClass(column)" :data-column="column" :title="column === 'owner' ? t('owner') : column === 'group' ? t('group') : undefined" @pointerdown="(e) => onColPointerDown(column, e)">{{ column === "kind" ? t("sftpKind") : t(column) }}<span class="col-resizer" @pointerdown="(e) => onColResizeStart(column, e)" @click.stop /></span>
                </template>
                <div v-if="columnDropIndicatorLeft !== null" class="col-drop-indicator" :style="{ left: `${columnDropIndicatorLeft}px` }" aria-hidden="true"></div>
              </div>
              <!-- 加载态不再占列表流内空间（原先 v-if + .empty 的 120px 会把整个
                   目录列表往下顶，换目录/刷新时画面上下跳）。改为 .file-table 上的
                   绝对定位浮层，见下方 .sftp-loading-veil：列表几何完全不变，
                   旧行继续留在原位，只在上层盖一层半透明加载提示。 -->
              <!-- 窗口化 spacer：撑起视口外行的总高，滚动条比例保持真实。
                   注意 spacer 与行列表是「并存」关系不是「二选一」：这里绝不能
                   写 v-else——v-else 会绑定到紧邻的 padTop spacer 上，滚动过
                   前几行（padTop>0）后整个行列表就不再渲染，列表随即空白
                   （issue #151：文件多时滚动失效、列表展示不全）。 -->
              <div v-if="virtualFileWindow.padTop" :style="{ height: `${virtualFileWindow.padTop}px` }" aria-hidden="true"></div>
              <button
                v-for="entry in windowedEntries"
                :key="entry.uri"
                class="file-row"
                :class="{ selected: selectedPath === entry.uri || selectedUriSet.has(entry.uri) }"
                :style="sftpGridStyle"
                @mousedown="onFileRowMousedown"
                @click="selectFile(entry, $event)"
                @dblclick="openEntry(entry)"
                @contextmenu="showFileMenu($event, entry)"
                @keydown="onFileRowKeydown($event, entry)"
              >
                <!-- issue #360 续作：行级复选框。点击/双击/键盘在列内消化，不触发行
                     的单击替换选择、双击打开与行快捷键；mousedown 放行默认聚焦。 -->
                <span class="col-check" @click.stop @dblclick.stop @keydown.stop>
                  <Checkbox
                    class="file-check"
                    :model-value="selectedUriSet.has(entry.uri)"
                    :aria-label="t('sftpBatch.selectEntry', { name: entry.name })"
                    :title="t('sftpBatch.selectEntry', { name: entry.name })"
                    @update:model-value="toggleFileCheck(entry)"
                    @mousedown.stop
                  />
                </span>
                <template v-for="column in orderedVisibleColumns" :key="column">
                <span v-if="column === 'name'" class="file-name">
                  <!-- issue #36：图标只认 sftpEntryIconKind —— 仅"可进入的目录"
                       出文件夹，other/未知一律文件图标，普通 symlink 保持链接文档。
                       issue #330：指向目录的 symlink（targetKind==="directory"）
                       同样出文件夹图标。文件类型图标按扩展名区分。 -->
                  <Folder v-if="sftpEntryIconKind(entry.kind, entry.targetKind) === 'folder'" class="folder-icon" />
                  <component
                    :is="fileIcon(entry.name)"
                    v-else-if="sftpEntryIconKind(entry.kind, entry.targetKind) === 'file'"
                    :class="fileIconClass(entry.name)"
                    aria-hidden="true"
                  />
                  <FileText v-else />
                  <span class="file-name-body">
                    <span class="file-name-line">
                      <input
                        v-if="renamingPath === entry.uri"
                        v-model="renameDraft"
                        class="rename-input"
                        :disabled="renameSubmitting"
                        @click.stop
                        @dblclick.stop
                        @keydown.enter.stop="commitRename(entry)"
                        @keydown.escape.stop="renamingPath = ''"
                        @blur="commitRename(entry)"
                      />
                      <span v-else class="file-name-label" :title="linkTargetTitle(entry)">{{ entry.name }}</span>
                      <TriangleAlert
                        v-if="entry.lossy"
                        class="sftp-lossy-icon"
                        :title="t('sftpName.lossyTitle')"
                      />
                    </span>
                    <span v-if="showSftpPermissions && entry.permissions" class="file-name-permissions">{{ formatSftpPermissions(entry.permissions, entry.kind) }}</span>
                  </span>
                </span>
                <span v-else-if="column === 'modified'">{{ formatModified(entry.modifiedAt) }}</span>
                <span v-else-if="column === 'size'">{{ entry.kind === "file" ? formatBytes(entry.size) : "--" }}</span>
                <span v-else-if="column === 'kind'">{{ sftpEntryIsDirectoryLike(entry.kind, entry.targetKind) ? t("sftpFilter.folders") : sftpFileTypeName(entry.name) || t("sftpFilter.files") }}</span>
                <span v-else-if="column === 'owner'" class="mono" :title="entry.owner">{{ entry.owner || "-" }}</span>
                <span v-else-if="column === 'group'" class="mono" :title="entry.group">{{ entry.group || "-" }}</span>
                </template>
              </button>
              <div v-if="virtualFileWindow.padBottom" :style="{ height: `${virtualFileWindow.padBottom}px` }" aria-hidden="true"></div>
              <div v-if="!loadingFiles && !visibleEntries.length" class="empty">{{ entries.length ? t("sftpSearch.noMatch") : t("emptyFolder") }}</div>
            </div>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <!-- 多选感知：右键时已多选（selection > 1）→ 菜单整体切换为批量区，单项动作隐藏 -->
                <template v-if="fileMenu && fileMenu.selection.length > 1">
                  <ContextMenuItem @select="batchDownload"><Download />{{ t("download") }}</ContextMenuItem>
                  <!-- 跨会话发送（issue #334 阶段 1）：选中文件经前端中继泵到
                       其他在线会话（普通文件；文件夹计入跳过并在完成后提示）。 -->
                  <ContextMenuItem :disabled="!connected || relayBusy" @select="openSendToSession(selectedEntries)"><Send />{{ t("sftpRelay.action") }}</ContextMenuItem>
                  <ContextMenuItem :disabled="!canWrite || archiveBusy || batchDeleteSubmitting" @select="batchArchive()"><Archive />{{ t("sftpBatch.archive") }}</ContextMenuItem>
                  <ContextMenuItem variant="destructive" :disabled="!canWrite || archiveBusy || batchDeleteSubmitting" @select="batchDeleteOpen = true"><Trash2 />{{ t("sftpBatch.delete") }}</ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem @select="copySelectedPaths"><Copy />{{ t("sftpCopy.copySelected") }}</ContextMenuItem>
                </template>
                <template v-else-if="fileMenu">
                  <ContextMenuItem v-if="sftpEntryIsDirectoryLike(fileMenu.entry.kind, fileMenu.entry.targetKind) || fileMenu.entry.kind === 'file'" @select="openEntry(fileMenu.entry)"><Folder v-if="sftpEntryIsDirectoryLike(fileMenu.entry.kind, fileMenu.entry.targetKind)" /><FileText v-else />{{ sftpEntryIsDirectoryLike(fileMenu.entry.kind, fileMenu.entry.targetKind) ? t("openFolder") : t("preview") }}</ContextMenuItem>
                  <ContextMenuItem v-if="fileMenu.entry.kind === 'file' || fileMenu.entry.kind === 'directory'" @select="downloadEntry(fileMenu.entry, sudoMode && canWrite && fileMenu.entry.kind === 'file')"><Download />{{ t("download") }}</ContextMenuItem>
                  <!-- 一次性「下载到…」（issue #303）：该次下载强制弹目录询问，
                       不必翻转全局「使用默认地址」；仅文件——目录走递归树下载，
                       目标目录覆盖未接入树下载管线。 -->
                  <ContextMenuItem v-if="fileMenu.entry.kind === 'file'" @select="downloadEntry(fileMenu.entry, sudoMode && canWrite, false, true)"><FolderOpen />{{ t("downloadTo") }}</ContextMenuItem>
                  <!-- 跨会话发送（issue #334）：文件直达；文件夹按 cp -r 语义整树中继。 -->
                  <ContextMenuItem v-if="fileMenu.entry.kind === 'file' || fileMenu.entry.kind === 'directory'" :disabled="!connected || relayBusy" @select="openSendToSession([fileMenu.entry])"><Send />{{ t("sftpRelay.action") }}</ContextMenuItem>
                  <!-- ST10 显式压缩包模式（自研 lzpack，远端零依赖）：文件级入口。
                       压缩上传交付 <名>.dbxz；解压下载要求源是 .dbxz。 -->
                  <ContextMenuItem v-if="fileMenu.entry.kind === 'file' && !sudoMode" :disabled="!canWrite" @select="chooseUploadLzpack()"><PackageOpen />{{ t("sftpLzpack.uploadAction") }}</ContextMenuItem>
                  <ContextMenuItem v-if="fileMenu.entry.kind === 'file' && fileMenu.entry.name.endsWith('.dbxz')" @select="downloadEntry(fileMenu.entry, false, true)"><FileArchive />{{ t("sftpLzpack.expandAction") }}</ContextMenuItem>
                  <!-- 以 root 下载（M14-C DownloadSudo）：root 大文件二进制下载，读只读门禁
                       与 sudo 族一致（sidecar 对只读连接 fail closed，这里 canWrite 同步禁用）。
                       sudo 模式下默认「下载」已自动换 sudo 车道（UploadSudo/DownloadSudo
                       同一判定），该项隐藏避免重复入口。 -->
                  <ContextMenuItem v-if="fileMenu.entry.kind === 'file' && !sudoMode" :disabled="!canWrite" @select="downloadEntry(fileMenu.entry, true)"><Download />{{ t("sudoDownload.action") }}</ContextMenuItem>
                  <!-- 外部编辑器打开方式（编辑器映射增强）：唯一入口——独立
                       「在外部编辑器中打开」已并入子菜单（首项系统默认即原
                       行为），避免双入口语义冲突。web/docker 的 sidecar 不在
                       本机，监听与回传都不可用，localCanSave 未探测到前保持
                       禁用；选中即开（一次性，不写关联），关联管理在设置弹窗
                       「外部编辑器」区。勾选标识当前映射解析命中，右对齐。 -->
                  <ContextMenuSub v-if="fileMenu.entry.kind === 'file'" @update:open="(open: boolean) => { if (open) void ensureExternalEditors(); }">
                    <ContextMenuSubTrigger :disabled="!canWrite || !localCanSave" class="gap-2"><ExternalLink />{{ t("sftpEdit.openWith") }}<ChevronRight class="ml-auto opacity-60" /></ContextMenuSubTrigger>
                    <ContextMenuSubContent class="min-w-52">
                      <ContextMenuItem :disabled="!canWrite || !localCanSave" @select="openWithSystemEntry(fileMenu.entry)">{{ t("sftpEdit.systemDefault") }}<Check v-if="!mappedEditorIdFor(fileMenu.entry.name)" class="ml-auto" /></ContextMenuItem>
                      <template v-if="availableExternalEditors.length">
                        <ContextMenuSeparator />
                        <ContextMenuItem v-for="editor in availableExternalEditors" :key="`known-${editor.id}`" :disabled="!canWrite || !localCanSave" @select="openWithKnownEntry(fileMenu.entry, editor)">{{ editor.name }}<Check v-if="mappedEditorIdFor(fileMenu.entry.name) === editor.id" class="ml-auto" /></ContextMenuItem>
                      </template>
                      <template v-if="editorConfig.customEditors.length">
                        <ContextMenuSeparator />
                        <ContextMenuItem v-for="editor in editorConfig.customEditors" :key="`custom-${editor.id}`" :disabled="!canWrite || !localCanSave" @select="openWithCustomEntry(fileMenu.entry, editor)">{{ editor.name }}<Check v-if="mappedEditorIdFor(fileMenu.entry.name) === editor.id" class="ml-auto" /></ContextMenuItem>
                      </template>
                      <ContextMenuSeparator />
                      <ContextMenuItem :disabled="!canWrite || !localCanSave" @select="beginCustomEditorCommand(fileMenu.entry)"><Pencil />{{ t("sftpEdit.customCommand") }}</ContextMenuItem>
                    </ContextMenuSubContent>
                  </ContextMenuSub>
                  <!-- 符号链接改指向（P2-6）：读取现有 target 预填后 update。 -->
                  <ContextMenuItem v-if="fileMenu.entry.kind === 'symlink'" :disabled="!canWrite" @select="beginSymlinkEdit(fileMenu.entry)"><Link2 />{{ t("symlink.editAction") }}</ContextMenuItem>
                  <ContextMenuItem :disabled="!canWrite" @select="beginRename(fileMenu.entry)"><Pencil />{{ t("rename") }}</ContextMenuItem>
                  <ContextMenuItem @select="copySelectedEntries('copy')"><Copy />{{ t("sftpCopy.copy") }}</ContextMenuItem>
                  <ContextMenuItem :disabled="!canWrite" @select="copySelectedEntries('cut')"><Scissors />{{ t("sftpCopy.cut") }}</ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem @select="copyTextToClipboard(pathFromUri(fileMenu.entry.uri), 'sftpCopy.copiedPath')"><Copy />{{ t("sftpCopy.copyPath") }}</ContextMenuItem>
                  <ContextMenuItem @select="copyTextToClipboard(fileMenu.entry.name, 'sftpCopy.copiedName')"><FileText />{{ t("sftpCopy.copyName") }}</ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem :disabled="!canWrite" @select="beginChmod(fileMenu.entry)"><Lock />{{ t("permissionsEdit") }}</ContextMenuItem>
                  <ContextMenuItem @select="openAttributes(fileMenu.entry)"><Info />{{ t("sftpAttrs.action") }}</ContextMenuItem>
                  <ContextMenuItem v-if="fileMenu.entry.kind === 'directory' || (fileMenu.entry.kind === 'file' && !isArchiveName(fileMenu.entry.name))" :disabled="!canWrite || archiveBusy" @select="archiveEntry(fileMenu.entry)"><Archive />{{ t("archive.action") }}</ContextMenuItem>
                  <ContextMenuItem v-if="fileMenu.entry.kind === 'file' && isArchiveName(fileMenu.entry.name)" :disabled="!canWrite || archiveBusy" @select="extractEntry(fileMenu.entry)"><PackageOpen />{{ t("extract.action") }}</ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem variant="destructive" :disabled="!canWrite" @select="deleteTarget = fileMenu.entry"><Trash2 />{{ t("delete") }}</ContextMenuItem>
                </template>
                <!-- 文件列表空白处右键：全选/反选/清除选择 + 新建文件夹 / 新建文件 / 上传文件 / 刷新 -->
                <template v-else>
                  <!-- #360 多选入口：与 Ctrl/Cmd+A、批量栏同一套可见条目口径。 -->
                  <ContextMenuItem :disabled="!visibleEntries.length" @select="selectAllVisible()"><ListChecks />{{ t("sftpBatch.selectAll") }}</ContextMenuItem>
                  <ContextMenuItem :disabled="!visibleEntries.length" @select="invertSelection()"><Diff />{{ t("sftpBatch.invert") }}</ContextMenuItem>
                  <ContextMenuItem :disabled="!selectedUris.length" @select="clearRowSelection()"><X />{{ t("sftpBatch.clear") }}</ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem :disabled="!canWrite" @select="blankMenuAction('mkdir')"><FolderPlus />{{ t("newFolder") }}</ContextMenuItem>
                  <ContextMenuItem :disabled="!canWrite" @select="blankMenuAction('newFile')"><FilePlus />{{ t("sftpNewFile.action") }}</ContextMenuItem>
                  <ContextMenuItem :disabled="!canWrite" @select="blankMenuAction('symlink')"><Link2 />{{ t("symlink.createAction") }}</ContextMenuItem>
                  <ContextMenuItem :disabled="!connected || !canWrite" @select="blankMenuAction('upload')"><FileUp />{{ t("upload") }}</ContextMenuItem>
                  <ContextMenuItem v-if="folderUploadSupported" :disabled="!connected || !canWrite" @select="blankMenuAction('uploadFolder')"><FolderUp />{{ t("folderUpload.action") }}</ContextMenuItem>
                  <ContextMenuItem :disabled="!connected || loadingFiles" @select="blankMenuAction('refresh')"><RefreshCw />{{ t("refresh") }}</ContextMenuItem>
                </template>
              </ContextMenuContent>
            </ContextMenu>
            <!-- #360 框选选框：绝对定位叠在 .file-table 上（坐标由 useSftpMarquee
                 相对该容器计算），不参与布局、不拦截行事件，松开即消失。 -->
            <div v-if="marqueeBox" class="sftp-marquee-box" :style="{ left: `${marqueeBox.left}px`, top: `${marqueeBox.top}px`, width: `${marqueeBox.width}px`, height: `${marqueeBox.height}px` }" aria-hidden="true"></div>
            <footer class="file-footer"><span>{{ sftpFiltersActive ? t("sftpSearch.footerMatch", { matched: visibleEntries.length, total: entries.length }) : t("items", { count: entries.length }) }}</span><span v-if="diskUsage" :title="`${diskUsage.filesystem} → ${diskUsage.mount}`">{{ formatBytes(diskUsage.availableBytes) }} {{ t("diskFreeOf", { total: formatBytes(diskUsage.totalBytes) }) }}</span><span>{{ currentPath }}</span></footer>
            <!-- 加载浮层：绝对定位叠在列表之上，不参与布局，换目录/刷新时列表不再
                 被「加载中」挤下去；旧目录行保持原位，加载完成后原地替换。 -->
            <div v-if="loadingFiles" class="sftp-loading-veil" role="status" aria-live="polite">
              <Loader2 class="spinning" /><span>{{ t("loading") }}</span>
            </div>
          </div>
          </div>
        </div>
        <div v-if="dragActive" class="drop-overlay"><Download /><strong>{{ t("upload") }}</strong></div>
      </section>
        <DockerWindow
          v-if="dockerOpen"
          :t="t" :target-mode="localTerminalActive ? 'local' : 'ssh'"
          :session-id="localTerminalActive ? '' : session?.sessionId ?? ''"
          :connection-id="localTerminalActive ? '' : connectionId"
          @close="closeDocker"
        />
    </section>

    <!-- 弹层统一迁移 reka Dialog（Strategy B）：portal/遮罩/焦点陷阱/外点关闭由 reka
         承担；Esc 仍由 onDocumentKeydown 分层链独占（内容上一律 @escape-key-down.prevent），
         外点关闭经 update:open(false) 路由到各弹窗的语义取消函数。 -->
    <Dialog :open="previewOpen" @update:open="(open) => { if (!open) closePreview(); }">
      <DialogContent class="modal preview-modal" :class="{ 'preview-modal-max': previewMaximized }" @escape-key-down.prevent>
        <header>
          <DialogTitle class="preview-title">
            <component :is="fileIcon(previewTitle)" :class="fileIconClass(previewTitle)" class="preview-file-icon" aria-hidden="true" />
            <span class="preview-title-text">{{ previewTitle }}</span>
            <span v-if="previewDirty" class="preview-dirty"><span class="preview-dirty-dot" />{{ t("editSave.unsaved") }}</span>
            <span v-else-if="previewTruncated" class="preview-truncated-badge">{{ t("previewDialog.truncated", { limit: formatBytes(MAX_INLINE_PREVIEW_BYTES), size: formatBytes(previewSize) }) }}</span>
          </DialogTitle>
          <!-- 预览内「打开方式」：复用右键子菜单的下载副本 + 外部编辑器链路。 -->
          <div class="preview-actions">
            <button
              type="button"
              :title="t(previewMaximized ? 'previewDialog.restore' : 'previewDialog.maximize')"
              :aria-label="t(previewMaximized ? 'previewDialog.restore' : 'previewDialog.maximize')"
              data-test="preview-maximize"
              @click="previewMaximized = !previewMaximized"
            ><Minimize2 v-if="previewMaximized" /><Maximize2 v-else /></button>
            <FileOpenWithMenu
              :file-name="previewTitle"
              :editors="externalEditors"
              :editor-config="editorConfig"
              :can-open="localCanSave && canWrite"
              :disabled-hint="localCanSave ? undefined : t('sftpEdit.desktopOnly')"
              :t="t"
              @open="openPreviewWith"
              @custom-command="customCommandForPreview"
              @request-editors="ensureExternalEditors"
            />
            <template v-if="previewEditableAllowed">
              <template v-if="!previewEditable">
                <button :title="t('editSave.edit')" :aria-label="t('editSave.edit')" @click="beginPreviewEdit"><Pencil />{{ t("editSave.edit") }}</button>
              </template>
              <template v-else>
                <button :title="t('cancel')" :aria-label="t('cancel')" @click="cancelPreviewEdit">{{ t("cancel") }}</button>
                <button :title="t('editSave.save')" :aria-label="t('editSave.save')" :disabled="previewSaving" @click="savePreview"><Loader2 v-if="previewSaving" class="spinning" /><Save v-else />{{ t("editSave.save") }}</button>
              </template>
            </template>
          </div>
          <button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="closePreview"><X /></button>
        </header>
        <div v-if="previewLoading" class="empty"><Loader2 class="spinning" />{{ t("loading") }}</div>
        <div v-else-if="previewMode === 'image'" class="preview-image-stage">
          <img class="preview-image" :class="{ 'preview-image--full': previewImageZoomed }" :src="previewImageUrl" :alt="previewTitle" :title="previewImageZoomed ? t('imagePreview.zoomOut') : t('imagePreview.zoomIn')" @click="previewImageZoomed = !previewImageZoomed" />
        </div>
        <!-- JSON 候选且非编辑态走格式化预览面板（invalid/too-large 时面板内部降级为
             原始视图 + 提示条）；其余文件与编辑态保持既有 TextPreview。 -->
        <JsonPreviewPanel v-else-if="!previewEditable && jsonPreviewState.kind !== 'unavailable'" :state="jsonPreviewState" :text="previewText" :file-name="previewTitle" :locale="locale" :appearance="appearance" />
        <TextPreview v-else :text="previewText" :file-name="previewTitle" :appearance="appearance" :editable="previewEditable" :t="t" @change="previewDraft = $event" />
      </DialogContent>
    </Dialog>

    <!-- 多格式预览（files 插件同款）：图片/Office/PDF/媒体/表格/Markdown 等走
         分块流式读取 + 内嵌 file-viewer；sudo 模式整条链路换 sudo 车道。 -->
    <Dialog :open="multiPreviewOpen" @update:open="(open) => { if (!open) closeMultiFormatPreview(); }">
      <DialogContent class="modal preview-modal" :class="{ 'preview-modal-max': previewMaximized }" @escape-key-down.prevent>
        <PreviewPane
          :path="multiPreviewPath"
          :session-id="session?.sessionId"
          :sudo="sudoMode && canWrite"
          :can-write="canWrite"
          :appearance="appearance"
          :t="t"
          :editors="externalEditors"
          :editor-config="editorConfig"
          :can-open-local="localCanSave"
          :maximized="previewMaximized"
          @close="closeMultiFormatPreview"
          @saved="showNotice(t('editSave.saved', { name: previewFileLabel(multiPreviewPath) }))"
          @download="(path) => downloadMultiPreview(path)"
          @open-with="openMultiPreviewWith"
          @custom-command="customCommandForMultiPreview"
          @request-editors="ensureExternalEditors"
          @toggle-maximize="previewMaximized = !previewMaximized"
        />
      </DialogContent>
    </Dialog>

    <!-- 端口映射管理（-L/-R/-D）：与连接右键弹框复用预设、列表和操作。
         以 connectionId 创建独立映射，关闭终端不停止端口转发。 -->
    <PortForwardDialog
      :locale="locale"
      :open="forwardsOpen"
      :connection-id="connectionId"
      :session-id="null"
      independent
      @update:open="forwardsOpen = $event"
      @error="showError($event, 'terminal')"
    />

    <Dialog :open="sessionTitleDialogOpen" @update:open="(open) => { if (!open) sessionTitleDialogOpen = false; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("sessionTitleRename") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="sessionTitleDialogOpen = false"><X /></button></header>
        <input v-model="sessionTitleDraft" maxlength="80" autofocus :placeholder="t('sessionTitleRenamePlaceholder')" @keydown="onSessionTitleKeydown" />
        <footer><button @click="sessionTitleDialogOpen = false">{{ t("cancel") }}</button><button class="primary-button" :disabled="!sessionTitleDraft.trim()" @click="submitSessionTitle">{{ t("confirm") }}</button></footer>
      </DialogContent>
    </Dialog>

    <Dialog :open="operationDialog === 'mkdir'" @update:open="(open) => { if (!open) operationDialog = null; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("newFolder") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="operationDialog = null"><X /></button></header>
        <input v-model="operationDraft" autofocus @keydown.enter="createDirectory" />
        <footer><button @click="operationDialog = null">{{ t("cancel") }}</button><button class="primary-button" :disabled="!operationDraft.trim()" @click="createDirectory">{{ t("confirm") }}</button></footer>      </DialogContent>
    </Dialog>

    <!-- 符号链接新建/改指向（P2-6）：target 允许相对路径（symlink 语义），
         编辑模式预填当前指向；改指向后端 readlink 比对做 no-op 兜底。 -->
    <Dialog :open="symlinkDialog !== null" @update:open="(open) => { if (!open) symlinkDialog = null; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="symlinkDialog">
        <header><DialogTitle>{{ symlinkDialog.mode === "edit" ? t("symlink.editTitle", { name: symlinkDialog.name }) : t("symlink.createTitle") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="symlinkDialog = null"><X /></button></header>
        <p v-if="symlinkDialog.mode === 'edit'" class="muted mono">{{ symlinkDialog.linkPath }}</p>
        <input v-if="symlinkDialog.mode === 'create'" v-model="symlinkDraft" autofocus :placeholder="t('symlink.namePlaceholder')" @keydown.enter="commitSymlink" />
        <input v-if="symlinkDialog.mode === 'create'" v-model="symlinkTargetDraft" class="mono" spellcheck="false" :placeholder="t('symlink.targetPlaceholder')" @keydown.enter="commitSymlink" />
        <input v-else v-model="symlinkDraft" class="mono" spellcheck="false" autofocus :placeholder="t('symlink.targetPlaceholder')" @keydown.enter="commitSymlink" />
        <p class="muted">{{ t("symlink.hint") }}</p>
        <footer><button @click="symlinkDialog = null">{{ t("cancel") }}</button><button class="primary-button" :disabled="(symlinkDialog.mode === 'create' ? !symlinkDraft.trim() || !symlinkTargetDraft.trim() : !symlinkDraft.trim()) || symlinkSubmitting" @click="commitSymlink"><Loader2 v-if="symlinkSubmitting" class="spinning" />{{ t("confirm") }}</button></footer>
        </template>
      </DialogContent>
    </Dialog>

    <!-- 外部编辑器保存回传确认（P2-5；M15 起逐文件排队）：队列头逐个弹，
    决议（上传一次 / 总是上传（记住 watchId）/ 取消）才出队，多文件互不顶替。 -->
    <Dialog :open="watchModifiedQueue.length > 0" @update:open="(open) => { if (!open) dismissWatchModified(); }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("sftpEdit.modifiedTitle") }}</DialogTitle><Loader2 v-if="externalEditBusy" class="spinning" /><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="dismissWatchModified"><X /></button></header>
        <p class="sftp-dialog-hint">{{ t("sftpEdit.modifiedMessage", { name: watchModifiedPrompt?.name || "" }) }}</p>
        <footer>
          <button @click="dismissWatchModified">{{ t("cancel") }}</button>
          <button @click="uploadWatchedFileAlways">{{ t("sftpEdit.alwaysUpload") }}</button>
          <button class="primary-button" @click="uploadWatchedFileOnce">{{ t("sftpEdit.uploadOnce") }}</button>
        </footer>
      </DialogContent>
    </Dialog>

    <!-- 外部编辑器保存回传的远端冲突确认：上传前 stat 发现远端在打开后
         已变化/消失时弹此窗；确认才覆盖，取消则保留服务器原文件。 -->
    <Dialog :open="watchConflictPrompt != null" @update:open="(open) => { if (!open) resolveWatchConflictCancel(); }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("sftpEdit.conflictTitle") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="resolveWatchConflictCancel"><X /></button></header>
        <p v-if="watchConflictPrompt?.kind === 'missing'" class="sftp-dialog-hint">{{ t("sftpEdit.conflictGoneMessage", { name: watchConflictPrompt?.name || "" }) }}</p>
        <p v-else class="sftp-dialog-hint">{{ t("sftpEdit.conflictMessage", { name: watchConflictPrompt?.name || "" }) }}</p>
        <p class="muted">{{ t("sftpEdit.conflictDetail", { base: watchConflictPrompt?.baseText || "", current: watchConflictPrompt?.kind === "missing" ? t("sftpEdit.conflictMissing") : (watchConflictPrompt?.currentText || "") }) }}</p>
        <footer>
          <button @click="resolveWatchConflictCancel">{{ t("cancel") }}</button>
          <button class="primary-button" @click="resolveWatchConflictOverwrite">{{ t("sftpEdit.conflictOverwrite") }}</button>
        </footer>
      </DialogContent>
    </Dialog>

    <!-- 自定义编辑器命令（编辑器映射增强）：name/command 记入 pluginStore
         单键配置，「记住为默认」写 {pattern → customId} 关联；确定即用该命令
         打开本次文件。命令串由 sidecar 分词成 argv 直接 spawn（不过 shell）。 -->
    <Dialog :open="customEditorOpen" @update:open="(open) => { if (!open) customEditorOpen = false; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("sftpEdit.customCommandTitle") }}</DialogTitle><button :title="t('close')" class="icon-button" @click="customEditorOpen = false"><X /></button></header>
        <input v-model="customEditorName" :placeholder="t('sftpEdit.customEditorNamePlaceholder')" />
        <input v-model="customEditorCommand" class="mono" spellcheck="false" autofocus :placeholder="t('sftpEdit.customEditorCommandPlaceholder')" />
        <p class="muted">{{ t("sftpEdit.customEditorCommandHint") }}</p>
        <label class="settings-switch-row">
          <Switch v-model="customEditorRemember" size="sm" />
          <span>{{ t("sftpEdit.rememberAssociation", { pattern: customEditorPattern }) }}</span>
        </label>
        <footer><button @click="customEditorOpen = false">{{ t("cancel") }}</button><button class="primary-button" :disabled="!customEditorCommand.trim()" @click="commitCustomEditor">{{ t("sftpEdit.customCommandRun") }}</button></footer>
      </DialogContent>
    </Dialog>

    <Dialog :open="!!chmodTarget" @update:open="(open) => { if (!open) chmodTarget = undefined; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="chmodTarget">
        <header><DialogTitle>{{ t("permissionsEdit") }} · {{ chmodTarget.name }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="chmodTarget = undefined"><X /></button></header>
        <div class="perm-matrix" role="group" :aria-label="t('permissionsEdit')">
          <span></span>
          <span v-for="column in PERM_COLUMNS" :key="column.bit" class="perm-matrix-head">{{ t(column.key) }}</span>
          <template v-for="role in PERM_ROLES" :key="role.who">
            <span class="perm-matrix-role">{{ t(role.key) }}</span>
            <label v-for="column in PERM_COLUMNS" :key="column.bit" class="perm-matrix-cell">
              <input type="checkbox" :checked="permBit(chmodDraft, role.who, column.bit)" @change="toggleChmodPerm(role.who, column.bit, $event)" />
            </label>
          </template>
        </div>
        <input v-model="chmodDraft" class="mono" spellcheck="false" :placeholder="t('permissionsPlaceholder')" @keydown.enter="confirmChmod" />
        <p class="muted">{{ t("permissionsHint") }}</p>
        <footer><button @click="chmodTarget = undefined">{{ t("cancel") }}</button><button class="primary-button" :disabled="!chmodDraft.trim() || chmodSubmitting" @click="confirmChmod">{{ t("confirm") }}</button></footer>
        </template>
      </DialogContent>
    </Dialog>

    <Dialog :open="!!deleteTarget" @update:open="(open) => { if (!open) deleteTarget = undefined; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="deleteTarget">
        <header><DialogTitle>{{ t("deleteTitle") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="deleteTarget = undefined"><X /></button></header>
        <div class="destructive-copy"><div><strong>{{ deleteTarget.name }}</strong><p class="muted">{{ t("deleteMessage") }}</p></div></div>
        <footer><button @click="deleteTarget = undefined">{{ t("cancel") }}</button><button class="danger-button" :disabled="deleteSubmitting" @click="confirmDelete"><Trash2 />{{ t("delete") }}</button></footer>
        </template>
      </DialogContent>
    </Dialog>

    <Dialog :open="batchDeleteOpen" @update:open="(open) => { if (!open) batchDeleteOpen = false; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("sftpBatch.deleteTitle") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="batchDeleteOpen = false"><X /></button></header>
        <div class="destructive-copy"><div><strong>{{ t("sftpBatch.selected", { count: selectedEntries.length }) }}</strong><p class="muted">{{ t("sftpBatch.deleteMessage") }}</p></div></div>
        <div v-if="batchProgress" class="batch-progress-row"><progress class="batch-progress-bar" :value="batchProgressPercent(batchProgress)" max="100" /><span class="batch-progress mono">{{ t("sftpBatch.progress", { done: batchProgress.done, total: batchProgress.total }) }}</span></div>
        <footer><button @click="batchDeleteOpen = false" :disabled="batchDeleteSubmitting">{{ t("cancel") }}</button><button class="danger-button" :disabled="batchDeleteSubmitting" @click="confirmBatchDelete"><Loader2 v-if="batchDeleteSubmitting" class="spinning" /><Trash2 v-else />{{ t("delete") }}</button></footer>
      </DialogContent>
    </Dialog>

    <!-- 录制删除确认：应用内弹窗替代 window.confirm（宿主沙箱 iframe 无 allow-modals，confirm 恒 false） -->
    <!-- 下载/导出前的保存目录选择（设置里开启「每次询问」时出现） -->
    <Dialog :open="!!downloadPrompt" @update:open="(open) => { if (!open) resolveDownloadPrompt(undefined); }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="downloadPrompt">
        <header><DialogTitle>{{ t("downloadSettings.askTitle") }}</DialogTitle><button class="icon-button" :title="t('close')" :aria-label="t('close')" @click="resolveDownloadPrompt(undefined)"><X /></button></header>
        <p class="muted mono">{{ downloadPrompt.fileName }}</p>
        <label class="settings-field">
          <span>{{ t("downloadSettings.directory") }}</span>
          <span class="settings-dir-row">
            <input v-model="downloadPrompt.dir" class="mono" spellcheck="false" autofocus @keydown.enter="resolveDownloadPrompt({ dir: downloadPrompt.dir, setDefault: downloadPrompt.setDefault })" />
            <button v-if="localCanSave" type="button" class="browse-button" :title="t('downloadSettings.browse')" :aria-label="t('downloadSettings.browse')" @click="folderPickerTarget = 'prompt'"><FolderOpen /></button>
          </span>
        </label>
        <label class="settings-field settings-switch-row">
          <input v-model="downloadPrompt.setDefault" type="checkbox" />
          <span>{{ t("downloadSettings.setDefaultThisTime") }}</span>
        </label>
        <p class="muted settings-note">{{ t("downloadSettings.askHint") }}</p>
        <footer>
          <button @click="resolveDownloadPrompt(undefined)">{{ t("cancel") }}</button>
          <button class="primary-button" @click="resolveDownloadPrompt({ dir: downloadPrompt.dir, setDefault: downloadPrompt.setDefault })">{{ t("save") }}</button>
        </footer>
        </template>
      </DialogContent>
    </Dialog>

    <!-- 「询问我」冲突策略：目标目录已有同名文件时的选择 -->
    <Dialog :open="!!downloadConflictPrompt" @update:open="(open) => { if (!open) resolveDownloadConflict(undefined); }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="downloadConflictPrompt">
        <header><DialogTitle>{{ t("downloadConflict.title") }}</DialogTitle><button class="icon-button" :title="t('close')" :aria-label="t('close')" @click="resolveDownloadConflict(undefined)"><X /></button></header>
        <p>{{ t("downloadConflict.message", { name: downloadConflictPrompt.fileName }) }}</p>
        <p class="muted mono">{{ downloadConflictPrompt.path }}</p>
        <footer>
          <button @click="resolveDownloadConflict(undefined)">{{ t("cancel") }}</button>
          <button class="danger-button" @click="resolveDownloadConflict('overwrite')">{{ t("downloadSettings.conflict.overwrite") }}</button>
          <button class="primary-button" @click="resolveDownloadConflict('rename')">{{ t("downloadSettings.conflict.rename") }}</button>
        </footer>
        </template>
      </DialogContent>
    </Dialog>

    <!-- 命令会话（WT-4，WezTerm spawn 对标）：输入命令后在已认证 transport 的新 channel 上执行 -->
    <Dialog :open="spawnSessionDialogOpen" @update:open="(open) => { if (!open) spawnSessionDialogOpen = false; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("spawnSessionDialog.title") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="spawnSessionDialogOpen = false"><X /></button></header>
        <p class="muted">{{ t("spawnSessionDialog.hint") }}</p>
        <input
          v-model="spawnSessionCommand"
          autofocus
          spellcheck="false"
          autocomplete="off"
          :placeholder="t('spawnSessionDialog.placeholder')"
          @keydown.enter="confirmCommandSessionTab"
        />
        <footer>
          <button @click="spawnSessionDialogOpen = false">{{ t("cancel") }}</button>
          <button class="primary-button" :disabled="!spawnSessionCommand.trim()" @click="confirmCommandSessionTab">{{ t("confirm") }}</button>
        </footer>
      </DialogContent>
    </Dialog>

    <!-- 上传重复目标「询问我」（P1-5）：重命名 / 覆盖 / 取消，支持应用到本批次 -->
    <Dialog :open="!!uploadDuplicatePrompt" @update:open="(open) => { if (!open) resolveUploadDuplicate(undefined); }">      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="uploadDuplicatePrompt">
        <header><DialogTitle>{{ t("transferCfg.duplicateTitle") }}</DialogTitle><button class="icon-button" :title="t('close')" :aria-label="t('close')" @click="resolveUploadDuplicate(undefined)"><X /></button></header>
        <p>{{ t("transferCfg.duplicateMessage", { name: uploadDuplicatePrompt.fileName }) }}</p>
        <p class="muted mono">{{ uploadDuplicatePrompt.path }}</p>
        <label class="settings-field settings-switch-row">
          <input v-model="uploadDuplicateApplyAll" type="checkbox" />
          <span>{{ t("transferCfg.applyAll") }}</span>
        </label>
        <footer>
          <button @click="resolveUploadDuplicate(undefined)">{{ t("cancel") }}</button>
          <button class="danger-button" @click="resolveUploadDuplicate('overwrite')">{{ t("transferCfg.policy.overwrite") }}</button>
          <button class="primary-button" @click="resolveUploadDuplicate('rename')">{{ t("transferCfg.policy.rename") }}</button>
        </footer>
        </template>
      </DialogContent>
    </Dialog>

    <Dialog :open="!!recordingDeleteTarget" @update:open="(open) => { if (!open) recordingDeleteTarget = null; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="recordingDeleteTarget">
        <header><DialogTitle>{{ t("recordingDelete") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="recordingDeleteTarget = null"><X /></button></header>
        <div class="destructive-copy"><div><strong>{{ t("recordingDeleteConfirm", { host: recordingDeleteTarget.host || recordingDeleteTarget.recordingId }) }}</strong><p class="muted">{{ formatRecordedAt(recordingDeleteTarget.startedAt) }} · {{ formatDuration(recordingDeleteTarget.durationSecs ?? 0) }}</p></div></div>
        <footer><button @click="recordingDeleteTarget = null" :disabled="recordingDeleteSubmitting">{{ t("cancel") }}</button><button class="danger-button" :disabled="recordingDeleteSubmitting" @click="confirmRecordingDelete"><Loader2 v-if="recordingDeleteSubmitting" class="spinning" /><Trash2 v-else />{{ t("delete") }}</button></footer>
        </template>
      </DialogContent>
    </Dialog>

    <!-- 录制一键清空确认：应用内弹窗（沙箱 iframe confirm 恒 false） -->
    <Dialog :open="recordingClearAllOpen" @update:open="(open) => { if (!open) recordingClearAllOpen = false; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("recordingsClear") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="recordingClearAllOpen = false"><X /></button></header>
        <div class="destructive-copy"><div><strong>{{ t("recordingsClearConfirm", { count: recordings.length }) }}</strong></div></div>
        <footer><button @click="recordingClearAllOpen = false" :disabled="recordingClearAllSubmitting">{{ t("cancel") }}</button><button class="danger-button" :disabled="recordingClearAllSubmitting" @click="confirmRecordingClearAll"><Loader2 v-if="recordingClearAllSubmitting" class="spinning" /><Trash2 v-else />{{ t("delete") }}</button></footer>
      </DialogContent>
    </Dialog>

    <!-- 传输历史清空确认：应用内弹窗（沙箱 iframe confirm 恒 false） -->
    <Dialog :open="transferHistoryClearOpen" @update:open="(open) => { if (!open) transferHistoryClearOpen = false; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("transfersHistory.clear") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="transferHistoryClearOpen = false"><X /></button></header>
        <div class="destructive-copy"><div><strong>{{ t("transfersHistory.clearConfirm") }}</strong></div></div>
        <footer><button @click="transferHistoryClearOpen = false">{{ t("cancel") }}</button><button class="danger-button" @click="confirmTransferHistoryClear"><Trash2 />{{ t("delete") }}</button></footer>
      </DialogContent>
    </Dialog>

    <Dialog :open="newFileDialog" @update:open="(open) => { if (!open) newFileDialog = false; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("sftpNewFile.title") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="newFileDialog = false"><X /></button></header>
        <input v-model="newFileDraft" autofocus spellcheck="false" :placeholder="t('sftpNewFile.placeholder')" @keydown.enter="createNewFile" />
        <footer><button @click="newFileDialog = false">{{ t("cancel") }}</button><button class="primary-button" :disabled="!newFileDraft.trim() || newFileSubmitting" @click="createNewFile"><Loader2 v-if="newFileSubmitting" class="spinning" />{{ t("confirm") }}</button></footer>
      </DialogContent>
    </Dialog>

    <!-- 跨会话发送（issue #334 阶段 1）：目标会话 + 目标目录确认。传输本体走
         传输面板（上传腿卡片，进度/取消/暂停继承），此处只做选择。 -->
    <Dialog :open="!!relayPrompt" @update:open="(open) => { if (!open) closeSendToSession(); }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="relayPrompt">
        <header><DialogTitle>{{ t("sftpRelay.title") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" :disabled="relayBusy" @click="closeSendToSession"><X /></button></header>
        <p class="muted">{{ t("itemsSelected", { count: relayPrompt.count }) }}<template v-if="relayPrompt.skipped">{{ t("sftpRelay.skippedNote", { count: relayPrompt.skipped }) }}</template></p>
        <label class="settings-field">
          <span>{{ t("sftpRelay.targetLabel") }}</span>
          <Select :model-value="relayTargetSession" @update:model-value="(v) => (relayTargetSession = String(v))">
            <SelectTrigger size="xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem v-for="target in relayTargets" :key="target.sessionId" :value="target.sessionId">{{ target.label }}</SelectItem>
            </SelectContent>
          </Select>
        </label>
        <label class="settings-field">
          <span>{{ t("sftpRelay.dirLabel") }}</span>
          <input v-model="relayTargetDir" class="mono" spellcheck="false" />
        </label>
        <p class="muted settings-note">{{ t("sftpRelay.dirHint") }}</p>
        <footer><button @click="closeSendToSession" :disabled="relayBusy">{{ t("cancel") }}</button><button class="primary-button" :disabled="!relayTargetSession || relayBusy" @click="confirmSendToSession"><Loader2 v-if="relayBusy" class="spinning" /><Send v-else />{{ t("confirm") }}</button></footer>
        </template>
      </DialogContent>
    </Dialog>

    <Dialog :open="!!attrsTarget" @update:open="(open) => { if (!open) closeAttributes(); }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="attrsTarget">
        <header><DialogTitle>{{ t("sftpAttrs.title") }} · {{ attrsTarget.name }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="closeAttributes"><X /></button></header>
        <div v-if="attrsLoading" class="empty compact"><Loader2 class="spinning" />{{ t("loading") }}</div>
        <template v-else-if="attrsInfo">
          <dl class="attrs-grid">
            <dt>{{ t("sftpAttrs.path") }}</dt><dd class="mono">{{ attrsInfo.path }}</dd>
            <dt>{{ t("sftpAttrs.type") }}</dt><dd>{{ t(`sftpAttrs.kind.${attrsInfo.kind}`) }}</dd>
            <dt>{{ t("size") }}</dt><dd class="numeric">{{ attrsInfo.kind === "directory" ? "–" : formatBytes(attrsInfo.size || 0) }}</dd>
            <dt>{{ t("sftpAttrs.permissions") }}</dt><dd class="mono">{{ attrsInfo.mode || "–" }}</dd>
            <dt>{{ t("sftpAttrs.owner") }}</dt><dd>{{ attrsOwnerDisplay }}</dd>
            <dt>{{ t("sftpAttrs.modified") }}</dt><dd>{{ formatModified(attrsInfo.modifiedAt) || "–" }}</dd>
          </dl>
          <div class="perm-matrix" role="group" :aria-label="t('sftpAttrs.permissions')">
            <span></span>
            <span v-for="column in PERM_COLUMNS" :key="column.bit" class="perm-matrix-head">{{ t(column.key) }}</span>
            <template v-for="role in PERM_ROLES" :key="role.who">
              <span class="perm-matrix-role">{{ t(role.key) }}</span>
              <label v-for="column in PERM_COLUMNS" :key="column.bit" class="perm-matrix-cell">
                <input type="checkbox" :disabled="!canWrite" :checked="permBit(attrsMode, role.who, column.bit)" @change="toggleAttrsPerm(role.who, column.bit, $event)" />
              </label>
            </template>
          </div>
          <label class="attrs-permissions-edit">
            <span>{{ t("sftpAttrs.permissions") }}</span>
            <input v-model="attrsMode" class="mono" spellcheck="false" :placeholder="t('permissionsPlaceholder')" :disabled="!canWrite" @keydown.enter="saveAttributesPermissions" />
          </label>
          <p class="muted">{{ t("permissionsHint") }}</p>
        </template>
        <footer>
          <button @click="closeAttributes">{{ t("close") }}</button>
          <button class="primary-button" :disabled="!canWrite || !attrsMode.trim() || attrsSubmitting" @click="saveAttributesPermissions"><Loader2 v-if="attrsSubmitting" class="spinning" />{{ t("sftpAttrs.save") }}</button>
        </footer>
        </template>
      </DialogContent>
    </Dialog>

    <!-- 设置弹窗 + quick sudo 配置档管理弹窗：独立组件（设置域 UI/状态集中处；Esc 链与终端偏好仍留在 App）。 -->
    <SettingsDialog
      ref="settingsDialog"
      v-model:open="settingsOpen"
      v-model:profilesOpen="profilesOpen"
      :session-id="session?.sessionId"
      :connection-id="session?.connectionId"
      :terminal-font-size="terminalFontSize"
      :host-font-size="appearance.terminal.fontSize"
      :host-font-family="hostTerminalFontFamily(appearance)"
      :local-download-dir="localDownloadDir"
      :local-can-save="localCanSave"
      :webgl-enabled="webglEnabled"
      :local-shell="localShellPref"
      @set-local-shell="setLocalShellPref"
      :terminal-behavior="terminalBehavior"
      :pane-direction="paneDirection"
      @update:pane-direction="setPaneDirection"
      :toolbar-visibility="toolbarVisibilityState"
      @update-toolbar-visibility="setToolbarButtonVisible"
      :terminal-hotkeys="terminalHotkeys"
      :apple-platform="applePlatform"
      :action-links="actionLinksSettings"
      :gutter="gutterSettings"
      :ctx-search-engines="ctxSearchEnginesText"
      :wallpaper-enabled="wallpaperEnabled"
      :wallpaper-opacity="wallpaperOpacity"
      :wallpaper-session-only="wallpaperSessionOnly"
      :appearance="terminalAppearanceState"
      :custom-themes="terminalAppearance.customThemes"
      :active-theme-id="activeAppearanceThemeId"
      :host-theme="hostTerminalTheme()"
      :host-color-scheme="appearance.colorScheme"
      :download-prefs="downloadPrefsAdapter"
      :transfer-prefs="transferPrefsAdapter"
      :editor-prefs="editorPrefsAdapter"
      :suggestion-prefs="suggestionPrefsAdapter"
      :highlight-rules="highlightRules"
      :highlight-saving="highlightSaving"
      :highlight-display-mode="highlightDisplayMode"
      :quick-commands="quickCommands"
      :quick-saving="quickSaving"
      :quick-importing="quickImportBusy"
      :t="t"
      @notice="(msg: string) => { showNotice(msg); void refreshAgentMode(); }"
      @error="showError"
      @save-highlight-rule="saveHighlightRule"
      @delete-highlight-rule="deleteHighlightRule"
      @toggle-highlight-rule="toggleHighlightRule"
      @update:highlight-display-mode="setHighlightDisplayMode"
      @save-quick-command="saveQuickCommand"
      @delete-quick-command="deleteQuickCommand"
      @import-quick-commands="importQuickCommands"
      @export-quick-commands="exportQuickCommands"
      @rename-quick-command-group="renameQuickCommandGroupById"
      @dissolve-quick-command-group="dissolveQuickCommandGroupById"
      @browse-download-dir="folderPickerTarget = 'settings'"
      @update:webgl="setWebglEnabled"
      @update-behavior="updateTerminalBehavior"
      @update-hotkeys="updateTerminalHotkeys"
      @update:action-links="updateActionLinksSettings"
      @update:gutter="updateGutterSettings"
      @update:ctx-search-engines="updateCtxSearchEngines"
      @update:ghost-suggest="setGhostEnabled"
      @update:history-panel-enabled="setHistoryPanelEnabled"
      @update:history-panel-arrow-up="setHistoryPanelArrowUpInvoke"
      @update:history-panel-type-close="setHistoryPanelTypeClose"
      @update:command-history-limit="applyCommandHistoryLimit"
      :ghost-tab-accept="ghostTabAccept"
      @update:ghost-tab-accept="setGhostTabAccept"
      :ctrl-f-passthrough="ctrlFPassthrough"
      @update:ctrl-f-passthrough="setCtrlFPassthrough"
      :ai-settings="aiSettingsState"
      :ai-bridge-ready="aiBridgeReady"
      @update-ai-settings="updateAiSettings"
      @reset-ai-consent="resetAiFixConsent"
      :prompt-hints-enabled="promptHintsEnabled"
      @update:prompt-hints-enabled="setPromptHintsEnabled"
      :flag-hint-enabled="flagHintEnabled"
      @update:flag-hint-enabled="setFlagHintEnabled"
      @update:wallpaper-enabled="updateWallpaperEnabled"
      @update:wallpaper-opacity="updateWallpaperOpacity"
      @set-wallpaper-image="setWallpaperImage"
      @clear-wallpaper="clearWallpaperImage"
      @apply-font="(payload) => applyTerminalFontSettings(payload.family, payload.size)"
      @update-appearance="updateTerminalAppearance"
      @apply-theme="applyTerminalAppearanceTheme"
      @save-theme="saveTerminalAppearanceTheme"
      @delete-theme="deleteTerminalAppearanceTheme"
      @add-schemes="addImportedSchemes"
      @remove-scheme="removeImportedScheme"
    />

    <Dialog :open="auditOpen" @update:open="(open) => { if (!open) auditOpen = false; }">
      <DialogContent class="modal audit-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("auditLog.title") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="auditOpen = false"><X /></button></header>
        <div class="settings-body">
          <div class="audit-toolbar">
            <Select :model-value="auditKindFilter || SELECT_EMPTY_SENTINEL" @update:model-value="(v) => (auditKindFilter = v === SELECT_EMPTY_SENTINEL ? '' : String(v))">
              <SelectTrigger size="xs" class="audit-kind-select" :aria-label="t('auditLog.kindFilter')">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem :value="SELECT_EMPTY_SENTINEL">{{ t("auditLog.kindAll") }}</SelectItem>
                <SelectItem v-for="kind in auditKindOptions(auditEntries)" :key="kind" :value="kind">{{ auditKindLabel(kind, t) }}</SelectItem>
              </SelectContent>
            </Select>
            <div class="audit-actions">
              <button class="icon-button" :title="t('refresh')" :aria-label="t('refresh')" :disabled="auditLoading" @click="loadAuditEntries"><RefreshCw :class="{ spinning: auditLoading }" /></button>
              <button class="icon-button" :title="t('auditLog.clear')" :aria-label="t('auditLog.clear')" :disabled="!auditEntries.length" @click="auditClearOpen = true"><Trash2 /></button>
            </div>
          </div>
          <div v-if="auditLoading && !auditEntries.length" class="empty compact audit-empty"><Loader2 class="spinning" />{{ t("loading") }}</div>
          <div v-else-if="auditLoadFailed" class="empty compact audit-empty">
            <span>{{ t("auditLog.loadFailed") }}</span>
            <button class="link-button" @click="loadAuditEntries">{{ t("refresh") }}</button>
          </div>
          <div v-else-if="!visibleAuditEntries.length" class="audit-empty"><FileText /><span>{{ t("auditLog.empty") }}</span></div>
          <template v-else>
            <ul class="audit-list">
              <li v-for="(entry, index) in visibleAuditEntries" :key="`${entry.ts}-${entry.kind}-${index}`" class="audit-row">
                <span class="audit-time mono">{{ auditTime(entry.ts) }}</span>
                <span class="audit-kind-badge" :class="auditRowKindClass(entry.kind)">{{ auditKindLabel(entry.kind, t) }}</span>
                <span v-if="entry.connection || entry.sessionId" class="audit-connection mono" :title="entry.connection || entry.sessionId">{{ entry.connection || entry.sessionId }}</span>
                <span v-if="entry.command" class="audit-command mono" :title="entry.command">{{ entry.command }}</span>
                <span v-if="entry.output" class="audit-output mono" :title="entry.output">{{ entry.output }}</span>
                <span v-if="entry.gate" class="audit-gate mono">{{ entry.gate }}</span>
                <span v-if="auditOutcomeLabel(entry, t)" class="audit-outcome" :class="{ error: entry.outcome === 'error' || entry.decision === 'denied' || entry.decision === 'timeout', ok: entry.outcome === 'ok' || entry.decision === 'approved' }">{{ auditOutcomeLabel(entry, t) }}</span>
                <span v-if="entry.exitCode != null" class="audit-time">{{ t("auditLog.exitCode", { code: entry.exitCode }) }}</span>
              </li>
            </ul>
            <p v-if="auditTruncated" class="muted audit-truncated">{{ t("auditLog.truncated") }}</p>
          </template>
        </div>
        <footer><button @click="auditOpen = false">{{ t("close") }}</button></footer>
      </DialogContent>
    </Dialog>

    <!-- 审计日志清空确认：应用内弹窗（沙箱 iframe confirm 恒 false） -->
    <Dialog :open="auditClearOpen" @update:open="(open) => { if (!open) auditClearOpen = false; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header><DialogTitle>{{ t("auditLog.clear") }}</DialogTitle><button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="auditClearOpen = false"><X /></button></header>
        <div class="destructive-copy"><div><strong>{{ t("auditLog.clearConfirm") }}</strong></div></div>
        <footer><button @click="auditClearOpen = false" :disabled="auditClearSubmitting">{{ t("cancel") }}</button><button class="danger-button" :disabled="auditClearSubmitting" @click="confirmAuditClear"><Loader2 v-if="auditClearSubmitting" class="spinning" /><Trash2 v-else />{{ t("delete") }}</button></footer>
      </DialogContent>
    </Dialog>
    <!-- 安全弹窗：不允许 Esc / 点击遮罩关闭，必须显式信任或拒绝（不在 Esc 链中） -->
    <Dialog :open="!!hostKeyPrompt">
      <DialogContent class="modal host-key-modal" @escape-key-down.prevent @pointer-down-outside.prevent>
        <template v-if="hostKeyPrompt">
        <header><DialogTitle>{{ t("hostKeyDialog.title") }}</DialogTitle></header>
        <p>{{ t("hostKeyDialog.desc") }}</p>
        <dl><dt>{{ t("hostKeyDialog.server") }}</dt><dd>{{ hostKeyPrompt.host }}:{{ hostKeyPrompt.port }}</dd><dt>{{ t("hostKeyDialog.keyType") }}</dt><dd>{{ hostKeyPrompt.keyType }}</dd><dt>{{ t("hostKeyDialog.fingerprint") }}</dt><dd class="fingerprint">{{ hostKeyPrompt.fingerprint }}</dd></dl>
        <label class="remember"><input v-model="rememberHostKey" type="checkbox" /> {{ t("hostKeyDialog.remember") }}</label>
        <footer><button @click="resolveHostKey(false)">{{ t("hostKeyDialog.reject") }}</button><button class="primary-button" @click="resolveHostKey(true)">{{ t("hostKeyDialog.trust") }}</button></footer>
        </template>
      </DialogContent>
    </Dialog>

    <!-- RDP 证书确认（rdp-certificate challenge）：安全弹窗，不允许 Esc / 点击
         遮罩关闭；SHA256 指纹 + knownHostStatus 徽标 + 120s 倒计时 + remember，
         超时 fail-closed（应答与 sidecar 超时同样按拒绝处理）。 -->
    <Dialog :open="!!rdpCertPrompt">
      <DialogContent class="modal host-key-modal" @escape-key-down.prevent @pointer-down-outside.prevent>
        <template v-if="rdpCertPrompt">
        <header><DialogTitle>{{ t("rdp.cert.title") }}</DialogTitle></header>
        <p>{{ t("rdp.cert.desc") }}</p>
        <dl>
          <dt>{{ t("rdp.cert.server") }}</dt><dd>{{ rdpCertPrompt.host }}:{{ rdpCertPrompt.port }}</dd>
          <dt>{{ t("rdp.cert.fingerprint") }}</dt><dd class="fingerprint">{{ rdpCertPrompt.fingerprint }}</dd>
        </dl>
        <p class="muted rdp-cert-status">{{ t(`rdp.cert.status.${rdpCertStatusKey(rdpCertPrompt.knownHostStatus)}`) }}</p>
        <label class="remember"><input v-model="rdpCertRemember" type="checkbox" /> {{ t("rdp.cert.remember") }}</label>
        <p class="muted rdp-cert-expires">{{ t("rdp.cert.expires", { seconds: rdpCertRemaining }) }}</p>
        <footer><button @click="resolveRdpCertificate(false)">{{ t("rdp.cert.reject") }}</button><button class="primary-button" @click="resolveRdpCertificate(true)">{{ t("rdp.cert.accept") }}</button></footer>
        </template>
      </DialogContent>
    </Dialog>

    <!-- 安全弹窗：不允许 Esc / 点击遮罩关闭，必须显式批准或拒绝（不在 Esc 链中） -->
    <Dialog :open="!!agentPromptHead">
      <DialogContent class="modal" @escape-key-down.prevent @pointer-down-outside.prevent>
        <template v-if="agentPromptHead">
        <header><DialogTitle>{{ agentPromptHead.source === "mcp" ? t("agentPrompt.mcpSource", { tool: agentPromptHead.tool }) : t("agentPromptTitle") }}</DialogTitle></header>
        <div class="agent-prompt-meta">
          <span>{{ t("agentPromptSource") }} <code class="mono">{{ agentPromptHead.tool }}</code></span>
          <span class="agent-risk-badge" :class="agentPromptHead.risk === 'elevated' ? 'elevated' : 'low'">{{ agentPromptHead.risk === "elevated" ? t("agentPromptRiskElevated") : t("agentPromptRiskLow") }}</span>
        </div>
        <label class="agent-prompt-command">
          <span>{{ t("agentPromptCommandLabel") }}</span>
          <textarea v-model="agentPromptCommand" class="mono" rows="3" spellcheck="false" />
        </label>
        <!-- 记住不限风险档：strict 模式下低危命令同样每次弹审、同样需要免审
             记忆（IMPL_PLAN 预期 strict/auto 下 approve+remember 二次零弹窗）；
             破坏性命令由后端 D2 兜底忽略 remember。 -->
        <label class="agent-prompt-remember">
          <input v-model="agentPromptRemember" type="checkbox" />
          <span>{{ t("approval.remember") }}</span>
        </label>
        <p class="muted agent-prompt-countdown">{{ t("agentPromptTimeoutHint", { seconds: Math.ceil(agentPromptRemaining) }) }}</p>
        <footer><button @click="resolveAgentPrompt('deny')">{{ t("agentPromptDeny") }}</button><button class="primary-button" @click="resolveAgentPrompt('approve')">{{ t("agentPromptApprove") }}</button></footer>
        </template>
      </DialogContent>
    </Dialog>

    <!-- 告警排查：异构告警 → 结构化 + 分类 + 只读诊断命令清单 -->
    <Dialog :open="alertTriageOpen" @update:open="(open) => { if (!open) alertTriageOpen = false; }">
      <DialogContent class="modal alert-triage-modal" @escape-key-down.prevent>
        <header>
          <DialogTitle>{{ t("alertTriage.title") }}</DialogTitle>
          <button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="alertTriageOpen = false"><X /></button>
        </header>
        <p class="muted alert-triage-hint">{{ t("alertTriage.hint") }}</p>
        <textarea v-model="alertTriagePayload" class="mono alert-triage-payload" rows="6" :placeholder="t('alertTriage.placeholder')" :disabled="alertTriageBusy" spellcheck="false" autofocus />
        <p v-if="alertTriageError" class="task-error" role="alert">{{ alertTriageError }}</p>
        <footer class="alert-triage-actions">
          <button class="primary-button" :disabled="alertTriageBusy || !sanitizeTriagePayload(alertTriagePayload)" @click="runAlertTriage">{{ t("alertTriage.analyze") }}</button>
        </footer>
        <div v-if="alertTriageBusy" class="empty compact" role="status"><Loader2 class="spinning" />{{ t("loading") }}</div>
        <div v-else-if="!alertTriageResult && !alertTriageError" class="empty compact">{{ t("alertTriage.emptyResult") }}</div>
        <div v-else-if="alertTriageResult" class="alert-triage-result">
          <div class="alert-triage-summary">
            <span class="alert-severity-badge" :class="severityClass(alertTriageResult.normalized.severity)">{{ t(`alertTriage.severity.${severityClass(alertTriageResult.normalized.severity)}`) }}</span>
            <span class="alert-category">{{ t(`alertTriage.category.${alertTriageResult.category}`) }}</span>
            <strong v-if="alertTriageResult.normalized.title" class="alert-title">{{ alertTriageResult.normalized.title }}</strong>
          </div>
          <p v-if="alertTriageResult.normalized.message" class="muted alert-message mono">{{ alertTriageResult.normalized.message }}</p>
          <p v-if="!alertTriageResult.suggestions.length" class="muted">{{ t("alertTriage.emptyResult") }}</p>
          <ul v-else class="alert-suggestion-list">
            <li v-for="suggestion in alertTriageResult.suggestions" :key="suggestion.command" class="alert-suggestion-row">
              <code class="mono alert-suggestion-command">{{ suggestion.command }}</code>
              <span class="alert-purpose muted">{{ purposeKeyLabel(suggestion.purposeKey, t) }}</span>
              <button :disabled="!session" :title="!session ? t('alertTriage.noSession') : ''" :aria-label="!session ? t('alertTriage.noSession') : ''" @click="sendSuggestionToTerminal(suggestion.command)">{{ t("alertTriage.sendToTerminal") }}</button>
            </li>
          </ul>
          <footer v-if="alertTriageResult.suggestions.length" class="alert-triage-actions">
            <button @click="copySuggestions">{{ t("alertTriage.copyAll") }}</button>
          </footer>
        </div>
      </DialogContent>
    </Dialog>

    <Dialog :open="!!pasteConfirm" @update:open="(open) => { if (!open) resolvePasteConfirm(false); }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="pasteConfirm">
        <header>
          <DialogTitle>{{ pasteConfirm.danger ? t("terminalDanger.title") : t("terminalPasteConfirm.title") }}</DialogTitle>
          <button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="resolvePasteConfirm(false)"><X /></button>
        </header>
        <div v-if="pasteConfirm.danger" class="destructive-copy warning">
          <span class="destructive-icon"><TriangleAlert /></span>
          <div>
            <strong>{{ t("terminalDanger.detected") }}</strong>
            <p class="task-error mono">{{ pasteConfirm.hits.map((hit) => hit.label).join(" · ") }}</p>
            <p class="muted">{{ t("terminalDanger.desc") }}</p>
          </div>
        </div>
        <p v-else class="muted">{{ t("terminalPasteConfirm.desc") }}</p>
        <p class="muted">{{ t("terminalPasteConfirm.summary", { lines: pasteConfirm.lines, chars: pasteConfirm.chars }) }}<template v-if="pasteConfirm.lines > 1"> · {{ t("terminalPasteConfirm.multiline") }}</template></p>
        <pre class="command-output mono">{{ pasteConfirm.preview }}</pre>
        <footer>
          <button @click="resolvePasteConfirm(false)">{{ t("cancel") }}</button>
          <button :class="pasteConfirm.danger ? 'danger-button' : 'primary-button'" @click="resolvePasteConfirm(true)">{{ t("terminalPasteConfirm.confirm") }}</button>
        </footer>
        </template>
      </DialogContent>
    </Dialog>

    <!-- SSH-H1：通用应用内确认弹窗（宿主沙箱 iframe 无 allow-modals，window.confirm
         恒 false）——预览关闭/大文件预览/重命名覆盖/粘贴覆盖/网页大文件下载/进程强杀
         此前在真机上全部静默失效，现统一走本弹窗（Promise 原语同 pasteConfirm）。 -->
    <Dialog :open="!!pendingConfirmDialog" @update:open="(open) => { if (!open) resolvePendingConfirmDialog(false); }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="pendingConfirmDialog">
        <header>
          <DialogTitle>{{ t("confirm") }}</DialogTitle>
          <button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="resolvePendingConfirmDialog(false)"><X /></button>
        </header>
        <p class="muted confirm-message">{{ pendingConfirmDialog.message }}</p>
        <footer>
          <button @click="resolvePendingConfirmDialog(false)">{{ t("cancel") }}</button>
          <button :class="pendingConfirmDialog.danger ? 'danger-button' : 'primary-button'" @click="resolvePendingConfirmDialog(true)">{{ t("confirm") }}</button>
        </footer>
        </template>
      </DialogContent>
    </Dialog>

    <Dialog :open="!!dropUploadPrompt" @update:open="(open) => { if (!open) resolveDropUpload('cancel'); }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <template v-if="dropUploadPrompt">
        <header>
          <DialogTitle>{{ t("terminalDropPrompt.title") }}</DialogTitle>
          <button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="resolveDropUpload('cancel')"><X /></button>
        </header>
        <p class="muted">{{ t("terminalDropPrompt.summary", { count: dropUploadPrompt.files.length }) }}</p>
        <pre class="command-output mono drop-file-list">{{ dropUploadPrompt.files.map((file) => file.name).join("\n") }}</pre>
        <label class="drop-option">
          <input v-model="dropUploadTarget" type="radio" name="drop-upload-target" value="cwd" />
          <span>{{ t("terminalDropPrompt.toCurrent") }}</span>
          <code class="mono">{{ dropCwdTarget }}</code>
        </label>
        <label class="drop-option">
          <input v-model="dropUploadTarget" type="radio" name="drop-upload-target" value="custom" />
          <span>{{ t("terminalDropPrompt.toCustom") }}</span>
        </label>
        <input
          ref="dropUploadPathInputEl"
          v-model="dropUploadPathInput"
          class="drop-path-input mono"
          type="text"
          spellcheck="false"
          :placeholder="t('terminalDropPrompt.pathPlaceholder')"
          :disabled="dropUploadTarget !== 'custom'"
          @keydown.enter.prevent="confirmDropUpload"
        />
        <footer>
          <button @click="resolveDropUpload('cancel')">{{ t("cancel") }}</button>
          <button class="primary-button" :disabled="dropUploadTarget === 'custom' && !normalizeDropTargetDir(dropUploadPathInput)" @click="confirmDropUpload">{{ t("upload") }}</button>
        </footer>
        </template>
      </DialogContent>
    </Dialog>

    <!-- 目录选择器：DOM 末尾渲染，保证叠在设置弹窗/下载询问弹窗之上。
         prompt 场景（下载询问「浏览」）带上弹窗当前目录作为 initialPath
         （#303：从上次落点/默认目录开始，而非「此电脑」根页）；settings
         场景保持旧行为。initialPath 目录已不存在时选择器自行回落。 -->
    <FolderPickerDialog
      v-if="folderPickerTarget"
      :locale="locale"
      :initial-path="folderPickerTarget === 'prompt' ? downloadPrompt?.dir || undefined : undefined"
      @select="onFolderPicked"
      @close="folderPickerTarget = null"
    />

    <!-- Telnet 连接表单（P2-3）：host/port/回退格/回车 + Expect 自动应答。 -->
    <TelnetConnectDialog :locale="locale" :open="telnetDialogOpen" @update:open="(open) => (telnetDialogOpen = open)" @connect="startTelnetSession" />

    <!-- 串口连接表单（P3）：端口发现/波特率/数据位/校验/停止位/退格。 -->
    <SerialConnectDialog :locale="locale" :open="serialDialogOpen" @update:open="(open) => (serialDialogOpen = open)" @connect="startSerialSession" />
    <SerialUploadDialog :locale="locale" :open="serialUploadDialogOpen" :busy="serialUploadBusy" @update:open="(open) => (serialUploadDialogOpen = open)" @start="startSerialUpload" />

    <VncConnectDialog :locale="locale" :open="vncDialogOpen" @update:open="(open) => (vncDialogOpen = open)" @connect="startVncSession" />

    <!-- RDP 连接表单（P3-4）：host/port/NLA 凭据/分辨率/证书策略。 -->
    <RdpConnectDialog :locale="locale" :open="rdpDialogOpen" @update:open="(open) => (rdpDialogOpen = open)" @connect="connectViaRdpDialog" />

    <!-- RDP 确认/VNC 确认/Telnet 确认/串口确认（M32-A 移除）：工具条协议直开
         入口下线后，表单兜底从连接路由失败路径直接弹 ConnectDialog，不再有
         "占用终态先确认替换" 的流程。 -->

    <!-- 本地终端确认：SSH 会话仍连着时先关闭再进入本地模式 -->
    <Dialog :open="localOpenConfirmOpen" @update:open="(open) => { if (!open) localOpenConfirmOpen = false; }">
      <DialogContent class="modal small-modal" @escape-key-down.prevent>
        <header>
          <DialogTitle>{{ t("localTerminal.openConfirmTitle") }}</DialogTitle>
          <button :title="t('close')" :aria-label="t('close')" class="icon-button" @click="localOpenConfirmOpen = false"><X /></button>
        </header>
        <p class="muted">{{ t("localTerminal.openConfirm") }}</p>
        <footer>
          <button @click="localOpenConfirmOpen = false">{{ t("cancel") }}</button>
          <button class="primary-button" @click="confirmLocalTerminal">{{ t("localTerminal.open") }}</button>
        </footer>
      </DialogContent>
    </Dialog>

    <input ref="uploadInput" class="hidden" type="file" multiple @change="onUploadInput" />
    <!-- ST10 显式压缩包上传的 webview 兜底选择器（宿主桥不可用时），单选。 -->
    <input ref="lzpackUploadInput" class="hidden" type="file" @change="onLzpackUploadInput" />
    <!-- webkitdirectory 会自动携带多选语义；目录选择以相对路径（webkitRelativePath）回传。 -->
    <input v-if="folderUploadSupported" ref="folderUploadInput" class="hidden" type="file" multiple webkitdirectory @change="onFolderUploadInput" />
    <input ref="zmodemInput" class="hidden" type="file" multiple @change="onZmodemInput" />
    <input ref="trzszInput" class="hidden" type="file" multiple @change="onTrzszPickInput" @cancel="onTrzszPickCancel" />
  </main>
</template>

<style scoped>
/* 通用确认弹窗消息保留换行（AI 直连生成结果的「命令行 + Why 行」结构化排版
 * 依赖分行；其余单行消息不受影响）。 */
.confirm-message { white-space: pre-line; }
/* SFTP 面板扩展（工作包 B）：搜索/类型过滤、批量条、路径历史、属性弹窗。 */
.sftp-filter-bar { display: flex; align-items: center; gap: 6px; border-bottom: 1px solid var(--border); padding: 5px 7px; }
.sftp-search-input { display: flex; flex: 1; min-width: 0; height: 26px; align-items: center; gap: 5px; border: 1px solid var(--border); border-radius: var(--radius); padding: 0 7px; background: var(--background); }
.sftp-search-input:focus-within { border-color: color-mix(in srgb, var(--primary) 70%, var(--border)); }
.sftp-search-input svg { width: 13px; height: 13px; flex: 0 0 13px; color: var(--muted-foreground); }
.sftp-search-input input { min-width: 0; flex: 1; border: 0; padding: 0; background: transparent; color: var(--foreground); font-size: 12px; outline: none; }
.sftp-search-clear { display: grid; width: 16px; height: 16px; flex: 0 0 16px; border: 0; border-radius: 50%; padding: 0; place-items: center; background: transparent; color: var(--muted-foreground); cursor: pointer; }
.sftp-search-clear:hover { background: var(--accent); color: var(--foreground); }
.sftp-search-clear svg { width: 11px; height: 11px; }
.sftp-type-filter { flex: 0 0 auto; }
.sftp-hidden-toggle { flex: 0 0 auto; width: 26px; height: 26px; border: 1px solid var(--border); border-radius: var(--radius); background: transparent; color: var(--muted-foreground); cursor: pointer; padding: 0; display: inline-grid; place-items: center; }
.sftp-hidden-toggle:hover { background: var(--accent); color: var(--foreground); }
.sftp-hidden-toggle.is-active { color: var(--primary); border-color: color-mix(in srgb, var(--primary) 55%, var(--border)); }
.sftp-hidden-toggle svg { width: 14px; height: 14px; }
.sftp-batch-bar { display: flex; align-items: center; gap: 6px; border-bottom: 1px solid var(--border); padding: 5px 8px; background: color-mix(in srgb, var(--primary) 8%, var(--background)); color: var(--muted-foreground); font-size: 11px; }
.sftp-batch-bar span { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sftp-batch-bar button { display: inline-flex; height: 24px; align-items: center; gap: 4px; border: 1px solid var(--border); border-radius: var(--radius); padding: 0 8px; background: var(--background); color: var(--foreground); font-size: 11px; cursor: pointer; }
.sftp-batch-bar button:hover:not(:disabled) { background: var(--accent); }
.sftp-batch-bar button.danger { color: var(--destructive); }
.sftp-batch-bar button svg { width: 12px; height: 12px; }
/* #209 面板内软错误条：目录跟随/自动首拉失败的安静提示（替代全局错误横幅）。
   低调灰字 + 警示图标贴条展示；重试按钮沿用 notice-action 的轻量描边样式。 */
.sftp-soft-error { display: flex; align-items: center; gap: 6px; border-bottom: 1px solid var(--border); padding: 4px 8px; background: color-mix(in srgb, var(--warning) 7%, var(--background)); color: var(--muted-foreground); font-size: 11px; }
.sftp-soft-error-icon { width: 12px; height: 12px; flex: 0 0 12px; color: var(--warning); }
.sftp-soft-error-text { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sftp-soft-error-action { flex: 0 0 auto; display: inline-flex; height: 20px; align-items: center; border: 1px solid var(--border); border-radius: var(--radius); padding: 0 8px; background: var(--background); color: var(--primary); font-size: 11px; white-space: nowrap; cursor: pointer; }
.sftp-soft-error-action:hover:not(:disabled) { background: var(--accent); }
.sftp-batch-bar .batch-progress { flex: 0 0 auto; overflow: visible; font-variant-numeric: tabular-nums; }
.batch-progress-bar { flex: 0 1 140px; height: 6px; min-width: 80px; accent-color: var(--primary); }
.batch-progress-row { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
.batch-progress-row .batch-progress-bar { flex: 1; }
/* 弹层根规则移到 style.css 全局：portal 后内容根不带本组件 scopeId。 */
.path-history-title { margin: 4px; color: var(--muted-foreground); font-size: 10px; letter-spacing: .04em; text-transform: uppercase; }
.path-history-popover .path-item { display: block; width: 100%; height: 26px; overflow: hidden; border: 0; border-radius: 4px; padding: 0 7px; background: transparent; color: var(--foreground); font-size: 11px; text-align: left; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.path-history-popover .path-item:hover { background: var(--accent); }
/* 书签行：label 跳转 + 行尾悬浮删除（对齐 path-item 观感） */
.bookmark-row { display: flex; align-items: center; gap: 2px; }
.bookmark-row .path-item { flex: 1 1 auto; min-width: 0; }
.bookmark-row .bookmark-delete { display: flex; width: 22px; height: 22px; flex: 0 0 22px; align-items: center; justify-content: center; border: 0; border-radius: 4px; background: transparent; color: var(--muted-foreground); cursor: pointer; opacity: 0; }
.bookmark-row:hover .bookmark-delete, .bookmark-row .bookmark-delete:focus-visible { opacity: 1; }
.bookmark-row .bookmark-delete:hover { color: var(--destructive); background: var(--accent); }
.bookmark-row .bookmark-delete svg { width: 12px; height: 12px; }
/* 星标收藏弹层：路径预览 + 可编辑 label + 保存/取消（根规则见 style.css 全局） */
.bookmark-save-path { overflow: hidden; color: var(--muted-foreground); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.bookmark-label-input { width: 100%; border: 1px solid var(--border); border-radius: 4px; padding: 4px 7px; background: var(--background); color: var(--foreground); font-size: 11px; }
.bookmark-save-actions { display: flex; justify-content: flex-end; gap: 4px; }
/* 传输历史区标题：与任务卡片间的分隔线 */
.transfer-history-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; border-top: 1px solid var(--border); margin-top: 10px; }
.transfer-history-title { margin: 0; padding-top: 8px; }
.transfer-history-actions { display: flex; gap: 2px; padding-top: 6px; }
.attrs-grid { display: grid; grid-template-columns: auto 1fr; gap: 6px 14px; margin: 0; font-size: 12px; }
.attrs-grid dt { max-width: 16ch; overflow: hidden; color: var(--muted-foreground); text-overflow: ellipsis; white-space: nowrap; }
.attrs-grid dd { margin: 0; overflow-wrap: anywhere; }
.attrs-permissions-edit { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.attrs-permissions-edit span { flex: 0 0 auto; color: var(--muted-foreground); }
.attrs-permissions-edit input { flex: 1; }
/* 权限矩阵：所有者/属组/其他人 × 读/写/执行勾选，与八进制输入双向联动 */
.perm-matrix { display: grid; grid-template-columns: minmax(56px, auto) repeat(3, 1fr); gap: 4px 6px; align-items: center; margin: 2px 0 8px; font-size: 12px; }
.perm-matrix-head { color: var(--muted-foreground); font-size: 11px; text-align: center; }
.perm-matrix-role { color: var(--muted-foreground); white-space: nowrap; }
.perm-matrix-cell { display: flex; justify-content: center; }
.perm-matrix-cell input { width: 13px; height: 13px; margin: 0; accent-color: var(--primary); }

/* 工具栏 A+/A- 字号步进按钮（复用 Ctrl+滚轮的 clampFontSize 语义） */
.font-step-label { font-size: 11px; font-weight: 600; line-height: 1; letter-spacing: 0; }

.command-history-header { display: flex; align-items: center; justify-content: space-between; color: var(--muted-foreground); font-size: 10px; letter-spacing: .04em; text-transform: uppercase; }

/* 快速命令栏（工具栏下拉）：M32-A3 后只剩"列表 + 搜索 + 执行"；
   新建/编辑/导入样式随管理视图迁入 QuickCommandsSection。 */
.quick-commands-popover h3 { margin: 2px 4px 6px; font-size: 12px; }


/* RDP 缩放三档按钮组（isRdpMode 工具组）：与 icon-button 同密度，激活态
   走 primary 描边与 icon-emerald 同款强调。 */
.rdp-scale-group { display: flex; align-items: center; gap: 1px; }
.rdp-scale-button.is-active { color: var(--primary); background: color-mix(in srgb, var(--primary) 14%, transparent); }
.rdp-scale-button .font-step-label { font-size: 10px; letter-spacing: .02em; }

/* RDP 大文本粘贴面板（工具栏下拉）：textarea 主输入 + 双通道投递动作。 */
.rdp-paste-popover h3 { margin: 2px 4px 8px; font-size: 12px; }
.rdp-paste-text {
  width: 100%;
  min-height: 140px;
  max-height: 260px;
  resize: vertical;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--background);
  color: var(--foreground);
  padding: 6px 8px;
  font-size: 11px;
  line-height: 1.5;
  outline: none;
}
.rdp-paste-text:focus { border-color: color-mix(in srgb, var(--primary) 70%, var(--border)); }
.rdp-paste-actions { display: flex; align-items: center; gap: 10px; margin-top: 8px; }
.rdp-paste-hint { margin: 6px 4px 0; font-size: 11px; }
/* RDP 分辨率弹层（工具栏下拉）：预设网格 + 自定义宽高行。 */
.rdp-resolution-popover h3 { margin: 2px 4px 8px; font-size: 12px; }
.rdp-resolution-presets { display: flex; flex-wrap: wrap; gap: 6px; }
.rdp-resolution-item {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: transparent;
  color: var(--foreground);
  font-size: 11px;
  padding: 4px 8px;
  cursor: pointer;
}
.rdp-resolution-item:hover { border-color: color-mix(in srgb, var(--primary) 55%, var(--border)); }
.rdp-resolution-item.is-active { color: var(--primary); border-color: var(--primary); background: color-mix(in srgb, var(--primary) 12%, transparent); }
.rdp-resolution-custom { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
.rdp-resolution-custom input {
  width: 72px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--background);
  color: var(--foreground);
  font-size: 11px;
  padding: 4px 6px;
}
.rdp-resolution-custom input:focus { border-color: color-mix(in srgb, var(--primary) 70%, var(--border)); }

/* 搜索行：图标 + 无边框输入（容器边框即输入框）。 */
.quick-search { display: flex; align-items: center; gap: 5px; border: 1px solid var(--border); border-radius: var(--radius); margin-bottom: 4px; padding: 0 8px; background: var(--background); }
.quick-search:focus-within { border-color: color-mix(in srgb, var(--primary) 70%, var(--border)); }
.quick-search svg { width: 13px; height: 13px; flex: 0 0 13px; color: var(--muted-foreground); }
.quick-search input { min-width: 0; flex: 1; height: 26px; border: 0; padding: 0; background: transparent; color: var(--foreground); font-size: 12px; outline: none; }
/* 命令卡片（Termius Snippets 式）：{} 图标 + 名称/命令两行；动作按钮 hover
   或展开时浮现；展开时显示完整命令（自动换行）。 */
.quick-card { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; border: 1px solid transparent; border-radius: var(--radius); padding: 3px 4px; }
.quick-card:hover { background: color-mix(in srgb, var(--accent) 55%, transparent); }
.quick-card.expanded { border-color: var(--border); background: color-mix(in srgb, var(--accent) 40%, transparent); }
.quick-card-main { display: flex; min-width: 0; flex: 1; align-items: center; gap: 8px; border: 0; padding: 3px; background: transparent; color: var(--foreground); text-align: left; cursor: pointer; }
.quick-card-icon { width: 15px; height: 15px; flex: 0 0 15px; color: var(--muted-foreground); }
.quick-card.expanded .quick-card-icon, .quick-card:hover .quick-card-icon { color: var(--primary); }
.quick-card-text { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 1px; }
.quick-card-text strong { max-width: 100%; overflow: hidden; font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.quick-card-text .mono { max-width: 100%; overflow: hidden; color: var(--muted-foreground); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.quick-card-actions { display: flex; flex: 0 0 auto; align-items: center; gap: 3px; opacity: 0; transition: opacity 100ms ease; }
.quick-card:hover .quick-card-actions, .quick-card.expanded .quick-card-actions, .quick-card-actions:focus-within { opacity: 1; }
.quick-action { height: 22px; border: 1px solid var(--border); border-radius: var(--radius); padding: 0 8px; background: var(--background); color: var(--foreground); font-size: 10px; cursor: pointer; }
.quick-action:hover:not(:disabled) { background: var(--accent); }
.quick-card-full { flex: 1 1 100%; margin: 2px 4px 4px 27px; color: var(--foreground); font-size: 11px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
/* 分组头（issue #201）：可折叠 + 组名 + 条数徽标；未分组同样式。 */
.quick-group { display: flex; flex-direction: column; }
.quick-group-head { display: flex; align-items: center; gap: 5px; border: 0; padding: 3px 4px; background: transparent; color: var(--muted-foreground); text-align: left; cursor: pointer; }
.quick-group-head:hover { color: var(--foreground); }
.quick-group-chevron { width: 13px; height: 13px; flex: 0 0 13px; }
.quick-group-name { min-width: 0; flex: 1; overflow: hidden; font-size: 11px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.quick-group-count { flex: 0 0 auto; border-radius: 8px; padding: 0 6px; background: var(--muted); color: var(--muted-foreground); font-size: 9px; line-height: 15px; }
/* 只读 footer：限额 + "管理入口在设置" 指引，不再有编辑动作。 */
.quick-command-footer { display: flex; align-items: center; gap: 8px; border-top: 1px solid var(--border); margin-top: 4px; padding-top: 8px; }
.quick-command-footer--readonly { justify-content: space-between; }
.quick-command-limit { color: var(--muted-foreground); font-size: 10px; white-space: nowrap; }
.quick-command-manage-hint { min-width: 0; overflow: hidden; color: var(--muted-foreground); font-size: 10px; text-align: right; text-overflow: ellipsis; white-space: nowrap; }

/* 连接信息面板（工具栏下拉，只读；根规则见 style.css 全局） */
.connection-info-popover h3 { margin: 4px 0 8px; font-size: 12px; }
.connection-info-grid { display: grid; grid-template-columns: auto 1fr; gap: 6px 14px; margin: 0; font-size: 12px; }
.connection-info-grid dt { max-width: 16ch; overflow: hidden; color: var(--muted-foreground); text-overflow: ellipsis; white-space: nowrap; }
.connection-info-grid dd { display: flex; min-width: 0; align-items: center; gap: 8px; margin: 0; overflow-wrap: anywhere; }
.connection-info-grid dd.connection-note { align-items: flex-start; white-space: pre-wrap; }
.connection-info-grid .task-error { font-size: 10px; }
.connection-info-grid .link-button { flex: 0 0 auto; align-self: center; font-size: 10px; }

/* 终端 MCP 模式快速开关（工具栏弹出层，与设置弹窗共用三档文案；根规则见 style.css 全局） */
.agent-mode-popover h3 { margin: 4px 0 8px; font-size: 12px; }
.agent-mode-option { display: flex; align-items: center; gap: 8px; padding: 4px 0; font-size: 12px; cursor: pointer; }
.agent-mode-note { margin: 8px 0 0; font-size: 11px; }

/* AI 终端同步执行：执行横幅（终端底部，避开命令标记条）+ 审批弹窗 */
.agent-run-banner { position: absolute; z-index: 3; right: 8px; bottom: 36px; left: 8px; display: flex; align-items: center; gap: 8px; border: 1px solid color-mix(in srgb, var(--primary) 40%, var(--border)); border-radius: var(--radius); padding: 6px 8px; background: color-mix(in srgb, var(--background) 92%, transparent); box-shadow: 0 4px 14px color-mix(in srgb, #000 18%, transparent); font-size: 11px; }
.agent-run-banner svg { width: 14px; height: 14px; flex: 0 0 14px; }
.agent-run-text { flex: 0 0 auto; color: var(--foreground); }
.agent-run-command { min-width: 0; flex: 1; overflow: hidden; color: var(--muted-foreground); text-overflow: ellipsis; white-space: nowrap; }
.agent-interrupt { flex: 0 0 auto; height: 24px; border: 1px solid var(--border); border-radius: var(--radius); padding: 0 8px; background: var(--background); color: var(--destructive); font-size: 11px; cursor: pointer; }
.agent-interrupt:hover { background: var(--accent); }
.agent-prompt-meta { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 4px 0; font-size: 12px; }
.agent-risk-badge { flex: 0 0 auto; border-radius: 999px; padding: 2px 8px; font-size: 10px; font-weight: 600; letter-spacing: .02em; }
.agent-risk-badge.low { border: 1px solid var(--border); background: var(--accent); color: var(--muted-foreground); }
.agent-risk-badge.elevated { border: 1px solid color-mix(in srgb, var(--destructive) 55%, transparent); background: color-mix(in srgb, var(--destructive) 12%, transparent); color: var(--destructive); }
.agent-prompt-command { display: flex; flex-direction: column; gap: 5px; padding: 4px 0 8px; font-size: 12px; }
.agent-prompt-command span { color: var(--muted-foreground); }
.agent-prompt-command textarea { width: 100%; resize: vertical; border: 1px solid var(--border); border-radius: 5px; padding: 6px 8px; background: var(--background); color: var(--foreground); font-family: var(--terminal-font-family); font-size: 12px; }
.agent-prompt-command textarea:focus { border-color: color-mix(in srgb, var(--primary) 70%, var(--border)); outline: none; }
.agent-prompt-countdown { padding-bottom: 10px; }
/* —— 断点续传 / 进程管理 / 会话录制（F1-F3）—— */
.is-recording { color: var(--destructive); }
/* 录制中：悬浮控制条（红色呼吸点 + 时长 mono 等宽不跳动 + 停止按钮）。
   锚定视口而非终端面板：面板底边可能探出可视区（批量栏等会推高布局），
   绝对定位会被裁掉半截；fixed 与 toast 通知同款，已验证可靠。 */
.recording-float { position: fixed; z-index: 40; bottom: 64px; left: 50%; display: flex; align-items: center; gap: 8px; transform: translateX(-50%); border: 1px solid color-mix(in srgb, var(--destructive) 45%, var(--border)); border-radius: 999px; padding: 5px 7px 5px 12px; background: color-mix(in srgb, var(--background) 92%, transparent); box-shadow: 0 4px 14px color-mix(in srgb, #000 18%, transparent); font-size: 11px; }
.recording-float-dot { width: 12px; height: 12px; flex: 0 0 12px; color: var(--destructive); animation: record-pulse 1.6s ease-in-out infinite; }
.recording-elapsed { color: var(--foreground); font-size: 11px; font-variant-numeric: tabular-nums; }
.recording-stop { display: inline-flex; align-items: center; gap: 4px; height: 24px; border: 1px solid var(--border); border-radius: 999px; padding: 0 10px; background: var(--background); color: var(--destructive); font-size: 11px; cursor: pointer; }
.recording-stop:hover { background: var(--accent); }
.recording-stop svg { width: 11px; height: 11px; }
@keyframes record-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }

/* 录制开始倒计时遮罩：终端区中央大数字逐级放缩淡入，点击/Esc 取消。 */
.record-countdown-overlay {
  position: absolute;
  z-index: 5;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  background: color-mix(in srgb, var(--background) 62%, transparent);
  cursor: pointer;
  user-select: none;
}
.record-countdown-number {
  color: var(--foreground);
  font-size: 72px;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  text-shadow: 0 4px 24px rgb(0 0 0 / 40%);
  animation: record-countdown-pop 0.9s cubic-bezier(0.2, 0.9, 0.3, 1) both;
}
.record-countdown-hint { color: var(--muted-foreground); font-size: 11px; }
@keyframes record-countdown-pop {
  0% { opacity: 0; transform: scale(1.5); }
  25% { opacity: 1; transform: scale(1); }
  85% { opacity: 1; transform: scale(0.96); }
  100% { opacity: 0.25; transform: scale(0.92); }
}
.recordings-float { width: 440px; }
/* 录制记录列表：shadcn 式行布局——行间距归零，行间仅一条 45% 淡化的发丝线，
   行 hover 出 accent 圆角背景。旧卡片每条 border-top + body gap 会叠出
   "每行上下各一条线"的双线观感，此处整体替换。 */
.recordings-float .metrics-float-body { gap: 0; padding: 4px 6px; }
.recording-card { display: flex; align-items: center; gap: 8px; border-radius: var(--radius); padding: 7px 8px; }
.recording-card + .recording-card { border-top: 1px solid color-mix(in srgb, var(--border) 45%, transparent); }
.recording-card:hover { background: var(--accent); }
.recording-icon { width: 16px; height: 16px; flex: 0 0 16px; color: var(--muted-foreground); }
.recording-text { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 1px; }
.recording-host { overflow: hidden; font-size: 12px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
.recording-meta { overflow: hidden; color: var(--muted-foreground); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.recording-duration { flex: 0 0 auto; color: var(--foreground); font-size: 11px; font-variant-numeric: tabular-nums; }
/* M14：录制搜索行（名称过滤 + 内容全文命中）与命中行摘录。 */
.recordings-search-row { display: flex; align-items: center; gap: 6px; padding: 4px 10px 2px; }
.recordings-search-icon { width: 13px; height: 13px; flex: 0 0 13px; color: var(--muted-foreground); }
.recordings-search { flex: 1; min-width: 0; border: 1px solid var(--border); border-radius: var(--radius); background: var(--background); color: var(--foreground); font-size: 12px; padding: 4px 8px; }
.recordings-search:focus { outline: none; border-color: var(--ring); }
.recording-hit { overflow: hidden; color: var(--muted-foreground); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.recording-actions { display: flex; flex: 0 0 auto; gap: 2px; }
.recording-delete { color: var(--muted-foreground); }
.recording-delete:hover:not(:disabled) { color: var(--destructive); }
.resumable-hint { margin: 2px 0 6px; font-size: 12px; }
.metrics-trend .metrics-trend-line { width: 120px; height: 18px; }
.proc-manage { margin-top: 10px; }
.proc-manage .settings-section-title { display: flex; justify-content: space-between; align-items: center; }
.proc-sort-row { display: flex; gap: 16px; margin: 6px 0; font-size: 12px; color: var(--muted-foreground); }
.proc-sort-option { display: inline-flex; align-items: center; gap: 4px; }
.proc-kill-group { display: flex; gap: 8px; justify-content: flex-end; }
.proc-kill-force { color: var(--destructive); }
/* 回放弹窗并入模态体系：遮罩用 --overlay、z-index 走 80 梯队、圆角同 .modal。 */
.replay-overlay { position: fixed; inset: 0; background: var(--overlay); z-index: 80; display: flex; align-items: center; justify-content: center; }
.replay-modal { background: var(--popover); color: var(--foreground); border: 1px solid var(--border); border-radius: var(--radius-lg, 8px); padding: 16px; width: min(920px, 92vw); display: flex; flex-direction: column; gap: 10px; box-shadow: var(--shadow-modal); }
/* 标题行弹性布局：关闭按钮固定右上角（block 布局下按钮会掉到标题下一行）。 */
.replay-modal header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.replay-modal header h2 { margin: 0; min-width: 0; overflow: hidden; font-size: 14px; text-overflow: ellipsis; white-space: nowrap; }
/* 不固定高度：xterm 26 行实际渲染 442px，写死 420px 会让终端溢出压住下方控制条。 */
.replay-terminal { min-height: 44px; }
.replay-controls { display: flex; align-items: center; gap: 10px; }
.replay-seek { flex: 1; min-width: 0; height: 4px; accent-color: var(--primary); cursor: pointer; }
/* 空录制（00:00/00:00）在终端区中央给提示，不再黑屏干等。 */
.replay-terminal-wrap { position: relative; }
.replay-empty { position: absolute; inset: 0; display: grid; place-items: center; color: var(--muted-foreground); font-size: 12px; pointer-events: none; }
/* 控制行控件对齐：播放钮 24px / 倍速 26px（SelectTrigger xs）/ 导出按钮走次级按钮规范。 */
.replay-controls .link-button { display: inline-flex; height: 24px; align-items: center; align-self: center; border: 1px solid var(--border); border-radius: var(--radius); padding: 0 8px; background: var(--background); color: var(--foreground); font-size: 11px; }
.replay-controls .link-button:hover:not(:disabled) { background: var(--accent); }
.replay-speed { flex: 0 0 auto; width: 76px; }
.replay-time { min-width: 110px; text-align: right; font-size: 12px; color: var(--muted-foreground); }
/* 终端拖入上传落点询问：文件清单限高滚动，路径行对齐 radio 观感。 */
.drop-file-list { max-height: 132px; margin: 0; overflow: auto; white-space: pre; }
.drop-option { display: flex; align-items: center; gap: 7px; margin: 2px 0; font-size: 12px; cursor: pointer; }
.drop-option input { accent-color: var(--primary); }
.drop-option code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted-foreground); font-size: 11px; }
.drop-path-input { width: 100%; height: 26px; border: 1px solid var(--border); border-radius: var(--radius); padding: 0 8px; background: var(--background); color: var(--foreground); font-size: 12px; }
.drop-path-input:focus { outline: none; border-color: color-mix(in srgb, var(--primary) 70%, var(--border)); }
.drop-path-input:disabled { opacity: .5; }

/* —— SFTP 列宽拖拽 —— */
.file-header { position: relative; }
.file-header .col-wrap {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
  min-width: 0;
  padding-right: 6px; /* 给 resizer 留位置 */
}
.file-header .col-wrap > *:not(.col-resizer) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 列间分隔线：表头/数据行在每列右缘画细线，拖拽调宽时列边界清晰可见。 */
.file-header .col-check,
.file-header .col-wrap {
  box-shadow: inset -1px 0 0 color-mix(in srgb, var(--border) 85%, transparent);
}
.file-row > span:not(:last-child) {
  box-shadow: inset -1px 0 0 color-mix(in srgb, var(--border) 50%, transparent);
}
.file-header .col-wrap {
  cursor: grab;
  transition: background-color .12s ease, color .12s ease, box-shadow .12s ease, transform .12s ease;
}
.file-header .col-wrap.dragging {
  opacity: .75;
  cursor: grabbing;
  color: var(--primary);
  background: color-mix(in srgb, var(--primary) 14%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary) 55%, transparent);
  border-radius: 4px;
  transform: translateY(-1px);
}
.file-header .col-wrap.drop-before,
.file-header .col-wrap.drop-after {
  background: color-mix(in srgb, var(--primary) 8%, transparent);
}
.col-drop-indicator {
  position: absolute;
  top: 2px;
  bottom: 2px;
  width: 3px;
  margin-left: -1.5px;
  border-radius: 2px;
  background: var(--primary);
  box-shadow: 0 0 8px color-mix(in srgb, var(--primary) 75%, transparent);
  pointer-events: none;
  z-index: 6;
}
:global(body.reordering-col) { cursor: grabbing !important; user-select: none; }
:global(body.reordering-col *) { cursor: grabbing !important; }
.col-resizer {
  position: absolute;
  right: -3px;
  top: 0;
  bottom: 0;
  width: 6px;
  cursor: col-resize;
  background: transparent;
  z-index: 2;
}
.col-resizer::after {
  content: "";
  position: absolute;
  left: 50%;
  top: 25%;
  bottom: 25%;
  width: 1px;
  background: transparent;
  transition: background-color .15s ease;
  transform: translateX(-50%);
}
.col-resizer:hover::after,
.col-resizer:active::after,
.file-header.resizing .col-resizer::after {
  background: var(--primary);
}
/* 拖拽过程中全局光标 */
body.resizing-col { cursor: col-resize !important; user-select: none; }

/* —— P1-3 行号/时间戳 gutter 的布局联动 ——
   gutter 组件自身样式在 TerminalGutter.vue；这里只做两件事：
   1) gutter 可见时把 xterm 左 padding 加宽 --dbx-gutter-width（FitAddon 读
      element padding 算列数，列宽随之自动收窄，文本不会滑进 gutter 环带）；
   2) 命令预览浮签（悬停 / Alt+点击动作链接时出现），z-index 高于终端宿主
      （z 0）与 gutter（z 1），低于浮层梯队（z 2+）。 */
.terminal-pane.gutter-visible .terminal-host :deep(.xterm) {
  padding-left: calc(var(--dbx-gutter-width, 0px) + var(--ssh-terminal-padding-left, 10px));
}
/* —— P2-9 背景图（对标 NyaTerm，MVP 简化）——
   图层垫底（DOM 序先于 terminal-host，pointer-events 关）；开启期间 pane/
   宿主/xterm 表面底色透明化（color-mix 保留一层底色防纯黑/纯白刺眼），
   !important 压过 xterm 6.x 内联在 .xterm-scrollable-element 的主题背景。
   开启期间渲染器强制回退 DOM（rendererWebglEffective），否则 WebGL 画布
   不透明会盖死本层。 */
.terminal-wallpaper {
  position: absolute;
  z-index: 0;
  inset: 0;
  pointer-events: none;
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
}
.terminal-pane.wallpaper-active { background: color-mix(in srgb, var(--ssh-terminal-background) 55%, transparent); }
.terminal-pane.wallpaper-active .terminal-host { background: transparent; }
.terminal-pane.wallpaper-active .terminal-host :deep(.xterm),
.terminal-pane.wallpaper-active .terminal-host :deep(.xterm .xterm-viewport),
.terminal-pane.wallpaper-active .terminal-host :deep(.xterm .xterm-scrollable-element),
.terminal-pane.wallpaper-active .terminal-host :deep(.xterm .xterm-screen),
.terminal-pane.wallpaper-active .terminal-host :deep(.xterm .xterm-rows) { background: transparent !important; }
.action-link-hint {
  position: absolute;
  z-index: 3;
  max-width: 300px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px 8px;
  background: var(--popover);
  color: var(--foreground);
  font-size: 11px;
  white-space: pre;
  text-overflow: ellipsis;
  box-shadow: var(--shadow-sm, 0 1px 3px rgb(0 0 0 / 0.25));
  pointer-events: none;
}
/* 终端行内 ghost 自动建议（对标 Warp/fish）：灰字盖在光标格上，无交互
   （pointer-events:none），不参与选区/搜索。终端主题色在 xterm 内部渲染，
   CSS 拿不到，故用全局次级前景色 + 低透明度近似 fish 的 dim 灰。 */
.terminal-ghost {
  position: absolute;
  z-index: 3;
  max-width: calc(100% - 16px);
  overflow: visible;
  white-space: pre;
  line-height: 1;
  color: var(--muted-foreground);
  opacity: 0.55;
  pointer-events: none;
}
/* 键位胶囊（批 4e，Warp accept-autosuggestion-hint 同位）：灰字尾巴上的
   小键帽，pointer-events 独立放开；下拉菜单盖在其上方（z-index 高于浮层
   互不干扰）。 */
.terminal-ghost-keycap {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  margin-left: 8px;
  padding: 1px 6px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--muted-foreground);
  font-size: 10px;
  line-height: 1.4;
  cursor: pointer;
  vertical-align: 1px;
}

.terminal-ghost-keycap:hover {
  background: var(--accent);
}

.terminal-ghost-keymenu {
  pointer-events: auto;
  position: absolute;
  left: 0;
  bottom: calc(100% + 4px);
  z-index: 31;
  display: flex;
  flex-direction: column;
  min-width: 120px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--popover);
  box-shadow: var(--shadow-popover);
}

.terminal-ghost-keyoption {
  display: flex;
  align-items: center;
  padding: 4px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--foreground);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
}

.terminal-ghost-keyoption.active,
.terminal-ghost-keyoption:hover {
  background: var(--accent);
}

.terminal-ghost-keymenu-note {
  padding: 4px 8px 2px;
  color: var(--muted-foreground);
  font-size: 10px;
  white-space: nowrap;
}
/* # AI 命令搜索模式提示（Warp AI 对齐批）：浮在光标行上方（底边贴光标行顶）
   的行内提示条，令牌缺失 fallback 保可见（与 ghost 键位胶囊同策略）。 */
.terminal-ai-search {
  position: absolute;
  z-index: 7;
  /* 内联样式缺帧（包含块尚不可测）时的兜底位：贴终端底部左缘。 */
  bottom: 12px;
  left: 8px;
  display: flex;
  max-width: calc(100% - 16px);
  align-items: center;
  gap: 6px;
  overflow: hidden;
  border: 1px solid var(--border, rgb(128 128 132 / 28%));
  border-radius: var(--radius);
  background: var(--popover);
  box-shadow: var(--shadow-popover);
  padding: 3px 8px;
  font-size: 11.5px;
  white-space: nowrap;
  pointer-events: none;
}
.terminal-ai-search-badge {
  display: inline-grid;
  min-width: 16px;
  place-items: center;
  border-radius: 4px;
  background: var(--accent, rgb(255 255 255 / 10%));
  color: var(--accent-foreground, inherit);
  font-weight: 700;
  line-height: 16px;
}
.terminal-ai-search-query {
  min-width: 0;
  overflow: hidden;
  color: var(--popover-foreground);
  text-overflow: ellipsis;
}
.terminal-ai-search-query.placeholder {
  color: var(--muted-foreground);
}
.terminal-ai-search-keys {
  flex: 0 0 auto;
  color: var(--muted-foreground);
  font-size: 10px;
}
.terminal-ai-search.pending .terminal-ai-search-query {
  color: var(--muted-foreground);
}
.terminal-ai-search-pending {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.terminal-ai-search-pending svg {
  width: 11px;
  height: 11px;
  stroke-width: 2;
}
.terminal-ai-search-keys kbd {
  display: inline-grid;
  min-width: 14px;
  place-items: center;
  border: 1px solid var(--border, rgb(128 128 132 / 28%));
  border-radius: 4px;
  background: var(--muted, rgb(255 255 255 / 6%));
  padding: 0 3px;
  font-family: var(--ui-font-family);
  font-size: 9.5px;
  line-height: 14px;
}
/* 失败命令修复条（Warp Fix-with-AI 同位）：单行非弹窗，贴触发光标行顶。 */
.terminal-ai-fix {
  position: absolute;
  right: 8px;
  left: 8px;
  z-index: 8;
  display: flex;
  align-items: center;
  gap: 8px;
  overflow: hidden;
  border: 1px solid var(--border, rgb(128 128 132 / 28%));
  border-radius: var(--radius);
  background: var(--popover);
  box-shadow: var(--shadow-popover);
  padding: 4px 8px;
  font-size: 11.5px;
}
.terminal-ai-fix-exit {
  flex: 0 0 auto;
  border-radius: 999px;
  background: rgb(239 68 68 / 16%);
  color: rgb(239 68 68 / 90%);
  padding: 0 6px;
  font-size: 10.5px;
  line-height: 17px;
}
.terminal-ai-fix-command {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  color: var(--popover-foreground);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.terminal-ai-fix-btn {
  flex: 0 0 auto;
  border: 0;
  border-radius: 4px;
  background: var(--accent, rgb(255 255 255 / 10%));
  color: var(--accent-foreground, inherit);
  cursor: pointer;
  padding: 2px 8px;
  font-size: 11px;
}
.terminal-ai-fix-btn:hover {
  filter: brightness(1.1);
}
.terminal-ai-fix-close {
  flex: 0 0 auto;
  border: 0;
  background: transparent;
  color: var(--muted-foreground);
  cursor: pointer;
  padding: 0 2px;
}
.terminal-ai-fix-close:hover {
  color: var(--popover-foreground);
}
/* RDP 证书确认弹窗：状态徽标 + 倒计时行（弹窗骨架复用 host-key-modal 的
   .remember/.fingerprint 全局类）。 */
.rdp-cert-status { margin: 0 0 8px; font-size: 11px; }
.rdp-cert-expires { margin: 0 0 8px; font-size: 11px; }
</style>
