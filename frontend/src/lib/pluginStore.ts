// ssh 插件工作台 UI 状态持久化单点（宿主 host.storage，Host API 1.2）。
//
// 背景：工作台 iframe 是 opaque origin，localStorage 直接抛 SecurityError，
// 本插件全部"活"的前端 UI 偏好键在真机上静默失效；统一经 pluginStore
// （宿主桥 → guarded localStorage → 内存，见 shared/frontend/pluginStorage）
// 读写，键名保持不变。通道与降级语义、旧键搬家见适配器文档。
//
// 明确不进本 store 的键（保持直读 localStorage）：以下键全部是
// sidecar preferences.json 权威 + localStorage 仅作 web 直连场景的同步缓存
// （App.vue cachePrefs/hydratePrefs 写穿，迁走即双权威）：
// - ssh-download-directory / ssh-download-use-default-dir /
//   ssh-download-conflict-policy
// - ssh-transfer-concurrency / ssh-transfer-max-active /
//   ssh-transfer-download-limit-kib / ssh-transfer-duplicate-policy /
//   ssh-transfer-compress-mode / ssh-transfer-compress-threshold-mib
// - ssh-sftp-compat-mode / ssh-sftp-name-encoding
// - ssh-history-suggestions-enabled / ssh-history-suggestion-min-chars /
//   ssh-history-suggestion-max-chars
// 另：
// - ssh-quick-commands：曾是 localStorage 活键（M32 前旧档），M32 迁 sidecar
//   后本键闲置；存储迁移批 1（IMPL_PLAN_STORAGE_SYNC）重新以同名键成为
//   pluginStore 活键——同名接力让适配器的惰性搬家自动把 localStorage 旧档
//   带入宿主通道，sidecar 旧数据则由调用方经 RPC 一次性搬迁（键缺失才搬）。
// - dbx-term-diag（App.vue）：控制台手动开启的诊断开关，非用户偏好，
//   沙箱内本就不可写，guarded 直读保持原状。

import { createPluginKvStore } from "../../../shared/frontend/pluginStorage";

/** 本插件全部活的 UI 状态键（宿主 storage 无列键方法，水合需显式声明）。 */
export const PLUGIN_STORE_KEYS: readonly string[] = [
  "sftp-path-history",
  "ssh-command-history",
  // 命令 → 最近执行时刻（Warp 式 history 面板右侧相对时间），与命令环同一
  // 采集口推进；wire 形态 [{c,t}]，命令环清空/淘汰时同步修剪。
  "ssh-command-history-times",
  // history 面板富元数据（执行时长 + 退出码，wire 形态 [{c,d,x}]）：与命令环
  // 同一采集口推进、随命令环修剪（App.vue persistCommandHistoryMeta）。
  // 必须在册：宿主 storage 水合只拉白名单键，漏注册 = 每次启动面板列全丢。
  "ssh-command-history-meta",
  "ssh-sftp-pane-open",
  // 批量上传（多目标会话）上次使用的目标目录：跨会话复用同一落点。
  "ssh-batch-upload-dir",
  // 「下载到…」按连接记住上次手动选择的落点（issue #303）：wire 形态
  // {[connectionId]: dir} 单键桶（宿主 storage 无列键方法，动态键名
  // 登记不进白名单——与 ssh-docker-engine 同款单键 JSON 桶）。
  "ssh-download-to-dir",
  "ssh-follow-directory",
  "ssh-sftp-show-permissions",
  // issue #360 紧凑行高（28px 档）：App.vue 读写的纯前端 UI 偏好；漏登记 =
  // 水合不拉，重启后静默回落 44px（同上 double-click-action 的教训）。
  "ssh-sftp-compact-rows",
  // 文件浏览双击行为（preview/edit，issue #288）：此前只在运行时写入、漏登记
  // 水合白名单，关闭连接重开工作台后 getItem 命中不到 → 静默回落 preview。
  "ssh-sftp-double-click-action",
  "ssh-sftp-side-tab",
  "ssh-sftp-side-collapsed",
  "ssh-terminal-select-copy",
  "ssh-keyword-highlight",
  // 关键词显示方式（keywordHighlight.ts 自治读写，#180）：bg | text。漏登记 =
  // 水合不拉，用户切「字体颜色」后重启静默回落「背景色块」。
  "ssh-keyword-display-mode",
  "ssh-batch-bar-open",
  "ssh-terminal-search-options",
  // 分屏组布局记忆（#327 遗留，useSplitGroupLayout）：{columns, order[]}，只记排布不记目标/命令。
  // 漏登记 = 水合不拉，列数/顺序重启后静默回落。
  "ssh-split-group-layout",
  "ssh-terminal-webgl",
  "ssh-terminal-font-size",
  "ssh-terminal-font-family",
  "ssh-terminal-behavior",
  "ssh-terminal-hotkeys",
  // SFTP 面板快捷键（issue #337，sftpHotkeys.ts 经 useSftpHotkeys 读写）：漏登记 =
  // 水合不拉，自定义键位重启后静默回落默认。
  "ssh-sftp-hotkeys",
  "ssh-terminal-appearance",
  // dock 面板（底部栏）精简工具条的隐藏偏好（"1" = 隐藏）。
  "ssh-panel-toolbar-hidden",
  // 工具栏按钮可配置隐藏（issue #309，toolbarVisibility.ts 自治读写）：单键
  // JSON，false = 隐藏，未登记 id 恒显示。漏登记 = 水合不拉，重启静默回全显。
  "ssh-toolbar-hidden-buttons",
  // Docker 浮层宽度（issue #170，拖拽手柄调宽 300..720）：persistDockerPanelWidth
  // 写穿。漏登记 = 水合不拉，拖宽后重启回落默认 680。
  "ssh-docker-panel-width",
  // 结构化补全引擎选择（FIG wave-1，契约 §2.3）：SettingsDialog 引擎下拉
  // 自治读写，App 每次调度前直读（fig-safe 默认 / fig / off；fig 与 fig-safe
  // 批次 1 行为相同，差异自 generator 接线起）。
  "ssh-completion-engine",
  // 会话连接弹窗的上次参数记忆（Telnet/Serial/VNC）：弹窗打开时回填、
  // 提交时写穿；凭据类字段不落盘。
  "telnet-connect-last",
  "serial-connect-last",
  "vnc-connect-last",
  // 行内 ghost 自动建议（对标 Warp 线 1）：SettingsDialog 开关行自治读写，
  // 默认开。
  "ssh-terminal-ghost-suggest",
  // 「Tab 接受建议」可选开关（ghostAcceptKey.ts 自治读写，默认关）。
  "ssh-ghost-tab-accept",
  // 「Ctrl+F 发送到远端 shell」可选开关（issue #332，ghostAcceptKey.ts
  // 自治读写，默认关）：开 = Ctrl+F 不接受 ghost、不开终端搜索，一律透传。
  "ssh-terminal-ctrl-f-passthrough",
  // 历史面板功能开关（issue #169）：关 = 面板整体不可唤起（↑ 与 Ctrl+R 归还
  // 远端 shell 原生历史/反向搜索）。SettingsDialog 开关行自治读写，默认开。
  "ssh-history-panel-enabled",
  // 裸 ↑ 唤起独立开关（issue #108 反馈二）：默认开，叠加 Warp 式正向证据门
  // （App 侧 integratedPromptIdle：仅 OSC 633 集成确认的空闲提示符可接管，
  // 堡垒机等非集成会话 ↑ 恒透传）。SettingsDialog 开关行自治读写；漏登记
  // = 真机写入落盘但水合不拉，重启静默回默认（issue #178 同款坑）。
  "ssh-history-panel-arrow-up",
  // 历史显示条数（issue #192）：命令环上限（10..1000 钳制，默认 100）。App
  // 权威态（采集口/水合/合并穿参），SettingsDialog 数字行自治读写 + 上抛。
  // 漏登记 = 水合不拉，改完条数重启静默回 100。
  "ssh-command-history-limit",
  // 历史面板打字联动档位（issue #216）：开（默认）打字即收面板；关面板常驻
  // 实时过滤。漏登记 = 真机写入落盘但水合不拉，重启永远读不回（同 #178 的
  // 白名单漏登记教训）。
  "ssh-history-panel-type-close",
  // 空提示符快捷键引导条（terminalPromptHints.ts 自治读写）：设置开关 +
  // 用过即散的一次性旗标。此前漏登记白名单——真机写入落盘但水合不拉，
  // 重启永远读不回（issue #178），补登记后恢复持久化。
  "ssh-terminal-prompt-hints-enabled",
  "ssh-terminal-prompt-hints-dismissed",
  // 命令参数即时提示开关（issue #224 第 1 条，flagHints.ts 自治读写）：
  // 漏登记 = 真机写入落盘但水合不拉，重启读不回（#178 白名单教训同款）。
  "ssh-terminal-flag-hints-enabled",
  // 跨重启的布局/视图全局偏好（issue #178）：单键 JSON（paneOrder/splitRatio/
  // SFTP 面板开合/列显隐与列宽/显示隐藏文件/排序），writeWorkbenchState 写穿。
  "ssh-workbench-layout",
  // 建议黑名单（对标 Warp IgnoredSuggestionsModel，suggestionBlocklist.ts
  // 自治读写）：点 ✗ 屏蔽的单条建议不再提示。
  "ssh-suggestion-blocklist",
  // AI 助手三开关 + AI 修复「不再询问」授权位（Warp AI 对齐批）：单键 JSON
  // 映射（search/fix/assist/fixConsent），lib/aiSettings.ts 拆装。
  "ssh-ai-assist",
  // Docker/Podman 引擎连接设置：单键 JSON 映射（connectionKey → settings）。
  // 按连接的动态键无法在创建期声明（宿主 storage 无列键），收进一个结构化
  // 值由 dockerEngine.ts 自行拆装；曾用 localStorage 动态键，在工作台
  // opaque origin 沙箱里属性访问即抛 SecurityError，从未发布过无需迁移。
  "ssh-docker-engine",
  // Per-connection SSH forwarding presets used by the independent tunnel manager.
  "ssh-tunnel-profiles",
  // 存储迁移批 1（IMPL_PLAN_STORAGE_SYNC）：全局偏好三域的权威键——快速命令
  // / 关键词高亮规则 / SFTP 路径书签。原 sidecar JSON 文件降级为一次性迁移
  // 种子（各域 load*FromStore 返回 null 才搬迁，空清单不复活）。
  "ssh-quick-commands",
  "ssh-highlight-rules",
  "ssh-sftp-bookmarks",
  // MCP 设置镜像（批 1 收尾）：sidecar 仍即时消费 mcp-settings.json，本键只
  // 存可同步子集作云同步载荷（保存双写 + 启动播种/收敛，settingsModel.ts）。
  "ssh-mcp-settings",
  // 存储迁移批 2（IMPL_PLAN_STORAGE_SYNC）：连接级设置四域的镜像键（值内
  // 按 connectionId 分桶，connectionSettingMirror.ts 助手）。sidecar 仍即时
  // 权威（审批门/会话启动/SFTP 列目录现读），镜像只作云同步载荷；条目级
  // 播种/收敛在设置弹窗与工具栏面板。
  "ssh-startup-commands",
  "ssh-name-encoding-overrides",
  "ssh-agent-modes",
  "ssh-agent-approved-commands",
  // 存储迁移批 3（IMPL_PLAN_STORAGE_SYNC）：传输/下载/历史建议 14 个偏好键合并单镜像（preferencesMirror.ts，
  // 键名与 local/preferences wire 一致）；sidecar 即时权威，保存双写 + 启动播种/收敛。
  "ssh-preferences-mirror",
  // 外部编辑器配置（扩展名→编辑器关联/默认编辑器/自定义命令/回传策略）：
  // 单键 JSON（editorRules.ts 拆装净化），纯前端消费——打开时把解析结果
  // 传给 sidecar `local/open-with`，sidecar 不读此配置。
  "ssh-editor-config",
  // 空提示符快捷键引导的两键（issue #176-3）：曾漏注册——写入宿主 storage
  // 但启动从不水合，消散旗标每次重开丢失，引导条每次都弹。
  "ssh-terminal-prompt-hints-enabled",
  "ssh-terminal-prompt-hints-dismissed",
  // 工作台 UI 布局镜像（issue #178，workbenchUiMirror.ts 拆装）：宿主缺
  // workbenchState 桥时的持久兜底（paneOrder/表头/面板开合/列宽/排序等）。
  "ssh-workbench-ui",
  // 多服务器监控面板（DESIGN_MONITOR_PANEL / 计划 §4-B3）三个 UI 偏好键：
  // watched 为单键 JSON 映射（wire 形态 {"version":1,"watched":{[connectionId]:
  // {"addedAt":number}}}，useMonitorPanel.ts 拆装；逐主机「加入监控」开关，
  // 重开面板据此 reconcile 自动补启/自动停）；privacy "1"|"0"（隐私模式，
  // 截图安全：卡片名打码为 #序号）；refresh-ms "2000"|"5000"|"10000"|"30000"|
  // "60000"（面板轮询间隔，snapshot 失败停轮询后重开沿用上次选择）。
  "ssh-monitor-watched",
  "ssh-monitor-privacy",
  "ssh-monitor-refresh-ms",
  // 监控分组配置（wire {groups:[{id,name,color,connectionIds}]}）：面板 tab/区块/配色单一来源。
  "ssh-monitor-groups",
  // 监控阈值（wire {version:1,cpuPct,memPct,diskPct}，monitorHealth.ts 拆装）：
  // 只驱动卡片色点/对比表/issues 过滤，不影响采集频率。宿主 storage 不可用时
  // 会话内使用默认 90/90/90。
  "ssh-monitor-thresholds",
  // 分屏布局模板（splitExtras.ts）：单键 JSON 数组，只在用户主动应用时恢复。
  "ssh-split-layout-templates",
];

export const pluginStore = createPluginKvStore([...PLUGIN_STORE_KEYS]);

// 结构化补全引擎（FIG wave-1 契约 §2.3）：三态 + 缺省/容错归一到 fig-safe。
// App（调度门）与 SettingsDialog（下拉读写）共用同一类型与净化函数，避免
// 两处字面量分叉；键随 PLUGIN_STORE_KEYS 声明（宿主 storage 水合后可读）。
export type CompletionEngineSetting = "fig-safe" | "fig" | "off";
export const COMPLETION_ENGINE_KEY = "ssh-completion-engine";

export function sanitizeCompletionEngine(value: unknown): CompletionEngineSetting {
  return value === "fig" || value === "off" ? value : "fig-safe";
}

/** 每次调度前直读（无缓存即时生效；存储不可用时回默认）。 */
export function loadCompletionEngine(): CompletionEngineSetting {
  try {
    return sanitizeCompletionEngine(pluginStore.getItem(COMPLETION_ENGINE_KEY));
  } catch {
    return "fig-safe";
  }
}
