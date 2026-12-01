# 设计：多服务器监控面板（Monitor Panel）

> 状态：V1 已实现；V2 增量（多主机对照 / 跨主机互传 / 批量执行）已实现并通过本地验证。
> `ssh/multi-exec` 属命令执行面变更，合并前仍需人工评审（AGENTS.md）。
> 对标：motty（/Users/Jinpy/btroot/motty）`remotestats` + `monitoring` + `workbench/monitor*.go`
> 关联需求：罗列多个 SSH 服务器的监控卡片，按分组配色等排列；学 motty 补齐缺失特性；
> V2 追加「多主机同时 review + 多主机 SFTP 互传」

## 0. 决策记录（已与用户确认）

| 决策点 | 结论 |
|---|---|
| 监控范围 | 已连接会话为主；未连接主机通过 `reopenConnection` 托管拉起（宿主已有 API，`PluginWorkbenchHost.vue:590`） |
| 分组数据来源 | 宿主连接树已有分组（`sidebarLayout`，`connectionStore.ts:4750`）但 `listConnections` 未暴露 → **在宿主仓库提 issue → 认领 → 开发 → PR** |
| 发布时序 | **方案 A 两阶段解耦**：插件先行，分组缺失时降级平铺；宿主 API 落地后零改动自动启用 |
| 面板形态 | **独立 workbench contribution**（与 `io.dbx.ssh.tunnels` 同范式），不碰 App.vue |
| 未连接策略 | **逐主机开关**：开启才拉起并采集，关闭停采集（不断开 SSH，宿主无 disconnect API） |
| 采集方式 | **长驻流式**（学 motty）：每会话常驻 exec channel，秒级计数器行协议，sidecar 差分 |
| V1 范围 | 核心 dashboard + 直达终端按钮 + 慢采样详情 + 隐私模式 |
| V2 review 形态 | **多选 + 对比抽屉**（可排序指标表 + 跨主机叠加曲线），不新增独立表格视图；review 数据全部由现有 `monitor/snapshot` 推导，不加聚合协议 |
| V2 互传入口 | **面板内互传对话框**（工具栏 / 卡片菜单 / 多选批量三入口），不做双栏拖拽页签 |
| V2 传输通道 | **sidecar 直传**：新 `sftp/relay/*`，双端 SFTP 在 sidecar 内流式泵送，字节不经 webview；现有 SFTP 右键「发送到会话…」前端中继保持不动 |
| V2 互传粒度 | 单文件或整目录（目录复用 `scan_remote_tree` 的遍历与上限）；V1 不做断点续传 |
| V2 阈值 | `ssh-monitor-thresholds` 持久化（CPU/内存/磁盘百分比），`issues` 过滤按真实等级；不提供告警通知/导出 |
| V2 批量执行 | 新 `ssh/multi-exec`，复用 MCP `multi_exec` 安全门；sudo 一律拒绝，危险命令显式确认，结果表展示截断输出 |

## 1. 架构总览

```
DBX 宿主
 ├─ sidebarLayout 分组树 ──(Phase 2: listConnections 暴露 groupId)──┐
 ├─ reopenConnection(connId) ──→ connection/connect 凭据推送 ──┐   │
 └─ host.storage（watched 开关表 / 隐私模式）                   │   │
                                                               ▼   ▼
插件前端（新增，全部不碰 App.vue）                     MonitorPanel.vue
 ├─ main.ts 第三个路由分支（isMonitorContext）
 ├─ composables/useMonitorPanel.ts（编排：开关/storage/snapshot 轮询）
 └─ components/MonitorPanel.vue + MonitorCard.vue
                                                               │ monitor/*（新协议族）
                                                               ▼
Rust sidecar backend/src/monitor.rs（新）
 ├─ MonitorRegistry：connectionId → MonitorTask（常驻 tokio 任务）
 │   ├─ 快通道：常驻 exec channel，1s 一行计数器（CPU/内存/网络）
 │   ├─ 慢通道：常驻 exec channel，5s 一行（load/df/uptime/who）
 │   └─ 内存环形缓冲（cap 720 点，断档记 gap，不落盘）
 └─ 复用 metrics.rs 脚本改造 + metrics_history.rs 的环形 cap 模式
```

工作台内现有 F2 浮卡（`ssh/metrics` pull 制）**保持不动**：那是单机深度视图，与本面板是多机总览，互不依赖。

## 2. sidecar 协议：`monitor/*` 方法族

命名遵循 `docs/PROTOCOL.zh-CN.md` 的 `<域>/<动作>` + camelCase，需同步文档。

| 方法 | 入参 | 返回 |
|---|---|---|
| `monitor/start` | `{connectionId}` | `{state, since}`；幂等：已存在返回现状态 |
| `monitor/stop` | `{connectionId}` | `{state:"stopped"}` |
| `monitor/status` | 无 | `{tasks:[{connectionId,state,error?,since,primaryInterface?}]}` |
| `monitor/snapshot` | `{connectionIds?:string[], points?:number=120}` | `{samples:{[connectionId]:{state, live:Sample, history:(Sample|Gap)[], details?:Details}}}` |
| `monitor/details` | `{connectionId}` | Details（load/df/who，慢通道最新值） |

`Sample`（camelCase，单位与现有 `ssh/metrics` 一致）：`{t, cpuPct, memTotalMb, memUsedMb, netRxKbps, netTxKbps, iface?}`；
`Gap`：`{t, gap:true}`（断档标记，前端 sparkline 跳线不插值）；
`Details`：`{load1, load5, load15, uptimeSec, disks:[{mount,totalMb,usedMb}], users:[{user,tty,from}]}`。

### 任务状态机（学 motty 六态精简为五态）

```
connecting ──脚本就绪──▶ live ──ssh 会话关闭/超时──▶ failed(error) ──Retry──▶ connecting
                            │ 脚本报 unsupported          │
                            ▼                            ▼
                       unsupported                    stopped（显式 stop）
```

- **failed 即终态**，不静默重试；面板卡片给显式 Retry 按钮（学 motty，避免静默后台重试制造意外流量）。
- `connecting`：`monitor/start` 已发出但尚未收到第一行输出（超时 10s → failed）。
- 底层 ssh 会话消失（宿主断开/用户关闭终端最后一个引用）：任务转 failed，error 记原因；面板置灰并提示「会话已关闭」。

## 3. 长驻流式采集（学 motty stats.go v2）

### 3.1 行协议

改造 `metrics.rs` 的 `METRICS_SCRIPT` 为循环版（版本行 `# dbx-mon-v1`）：

```
dbx-mon-cap <uname>              # 能力行；procfs 不可读 → 打 dbx-mon-unsupported 后退出
dbx-mon <epoch_ms> c=<cpu_total_ticks>,<cpu_idle_ticks> m=<mem_total_kb>,<mem_avail_kb> n=<rx>,<tx>,<iface> l=<load1x100>
```

- **服务端零算术**（学 motty）：脚本只输出内核累计计数器（`/proc/stat`、`/proc/meminfo`、`/proc/net/dev`、`/proc/loadavg`），差分、速率、百分比全在 sidecar。
- 主网卡选择沿用 motty 思路：`/proc/net/route` 默认路由接口，**接口切换即断轴**（记一次 Gap）。
- `MemAvailable` 缺失时按 motty 公式自算（`MemFree+Buffers+Cached+SReclaimable-Shmem`，clamp）。
- 非 Linux 远端（BSD/macOS）：V1 先 `unsupported` 优雅降级；V2 考虑复用现有 `ssh/metrics` 的 sysctl 分支。
- 首采样基线（学 motty 0.25s 双快照）：任务启动时先连发两次快照取基线，首屏几乎立即出图。

### 3.2 任务模型（backend/src/monitor.rs 新文件）

- `MonitorRegistry`（`Mutex<HashMap<connectionId, MonitorTask>>`），每任务 2 条常驻 exec channel（快 1s / 慢 5s，互不阻塞——学 motty 快慢分离，慢 df 不卡 CPU 曲线）。
- 快通道空转看门狗：>3×周期未收到行 → 重开通道；连续 2 次失败 → failed 终态。
- 内存环形缓冲 `VecDeque<Sample|Gap>`，cap 720 点（12 分钟 @1s；点数对齐 `metrics_history.rs::MAX_SAMPLES` 语义）。**不落盘**（与 motty 边界一致；V2 可选持久化）。
- 慢通道独立缓冲，cap 144 点（12 分钟 @5s）。
- 并发上限 24 任务，超出 `monitor/start` 返回错误（防通道风暴）。
- 会话引用：sidecar 收到连接关闭事件时任务自动终态化。

## 4. 逐主机开关与生命周期

- **storage 结构**（`host.storage`，插件侧 `shared/frontend/pluginStorage`）：`monitor:{version:1, watched:{[connectionId]:{addedAt}}, privacy:false}`。
- **开启**：写 watched → 未连接则 `reopenConnection(connectionId)`（密码未保存时宿主弹密码框，属预期交互）→ 宿主推 `connection/connect` → `monitor/start`。**连接建立感知机制**：面板不依赖推送事件，由 `useMonitorPanel` 低频轮询 `ssh/sessions/list`（复用现有轮询模式），发现 `watched ∩ connected` 中存在未启任务者即补 `monitor/start`（同时覆盖「面板未开时新连接不自动启采」空窗的面板 boot 恢复）。
- **关闭**：`monitor/stop` + 从 watched 移除；**不断开 SSH 连接**（宿主无 disconnect 插件 API，已列入 feature request 可选项）。
- **恢复**（学 motty「采样与可见性解耦」，适配我们模型）：sidecar 任务与面板可见性解耦——面板关闭任务照跑；面板 boot 时读 watched 表，对其中已连接者补 `monitor/start`（覆盖「面板未开时新连接不自动启采」的空窗）。
- **列表数据源**：`host.listConnections({all:true})`（全量、secret-free、含 `connected` 布尔）∪ sidecar `ssh/sessions/list`（交叉校验）。

## 5. UI：MonitorPanel.vue

- **路由**：`main.ts` 仿 `isTunnelManagerContext` 加 `isMonitorContext` 分支（依据宿主 context 的 contributionId）。
- **布局**：分组区块按序排列；每组 = 组头（色条 + 组名 + 计数）+ 组内**等宽网格** `repeat(auto-fill, minmax(260px,1fr))`；无分组 → 单一平铺区。
- **配色**：组名 hash → 8 色板索引（固定色板，跟随宿主侧栏组色语义；Phase 1 无分组时不着色）。
- **卡片**（MonitorCard.vue）：
  - 头部：主机名（隐私模式下「Server #序号」）+ 状态徽标（五态）+「打开终端」按钮（复用 `openWorkbench` 现有调用模式）+ 未连接卡片显示「加入监控」开关
  - 中部：三条 sparkline（CPU/内存/网络），复用 `lib/metricsSparkline.ts`，Gap 断档跳线
  - 底部：实时值 + 展开按钮 → 详情抽屉（load/df/who，慢通道数据）
- **工具栏**：全局隐私模式开关、全局刷新间隔选择（2/5/10/30/60s，默认 5s）、状态筛选（全部/Live/异常）。
- **i18n**：`frontend/src/lib/i18n.ts` 七语新增键；manifest contribution label/description 七语。

## 6. 宿主侧 feature request（issue → 认领 → PR）

在宿主仓库提 issue（先 issue 后 claim，按用户工作流）：

1. **主项**：`host.listConnections({all:true})` 返回值增加 `groupId` / `groupName`（可选 `groupOrder`，或保证数组顺序即侧栏布局顺序）。数据源已在 `connectionStore.ts`（`appendConnectionToLayout`、`renameConnectionGroup`）；改动点参照 #12603 那次 `listConnections` 扩展提交的模式（`PluginWorkbenchHost.vue:593` scrub + 类型声明 + 沙箱 SDK shim `pluginHostBridge.ts:1454`）。
2. **可选子项**：`host.disconnectConnection(connectionId)`——支撑监控开关「关闭则断开」语义；缺失时 V1 关开关只停采集。

插件侧消费方式：`listConnections` 响应中**字段探测**（有 `groupId` 键则启用分组渲染），不依赖 host_api 版本号，满足 `engines.host_api: ">=1.0.0"` 基线的 optional 降级纪律。

## 7. motty 特性取舍表

| motty 特性 | V1 | V2+ | 不做 |
|---|---|---|---|
| 多机 dashboard 多面板制（面板=主机集合+间隔+保留期） | 简化为单面板全局间隔 | 多面板配置 | — |
| 分组来自主机目录 + 组筛选/搜索/拖拽排序 | 组区块排列 + 状态筛选 | 搜索、拖拽排序 | — |
| 长驻流式脚本、服务端零算术 | ✅ | — | — |
| NaN 断档语义、网卡切换断轴 | ✅ | — | — |
| 快慢双采样（慢 df/load/who 不卡 CPU） | ✅ | — | — |
| 0.25s 双快照首采样 | ✅ | — | — |
| 状态徽标 | 五态 | — | — |
| 错误终态化 + 显式 Retry | ✅ | — | — |
| 每行直达终端 | ✅ | — | — |
| 隐私模式 | ✅ | — | — |
| 采样与可见性解耦 | 适配版（见 §4） | — | — |
| 环形缓冲不落盘 | ✅ | 可选持久化 | — |
| 阈值/异常等级 | — | ✅（V2：CPU/内存/磁盘阈值 + issues 过滤） | — |
| 告警通知/导出报表 | — | — | ✅（与 motty 边界一致，V2 不做） |

## 8. 兼容与降级

- Host API ≥1.0 基线：`reopenConnection`（1.0 已有）、`listConnections`（**provider-scoped 分支**，无新权限依赖——本插件即 DBX 的 SSH provider，`io.dbx.ssh.connection` 下的全部连接可枚举；带 `all` 的分支需 `host.connections:read` 权限，manifest 未声明，不采用）、`host.storage`（capabilities.storage 缺失时 watched 不持久化，降级为会话内状态）、分组字段探测（§6）。
- 连接过滤：provider-scoped 列表已天然限于 SSH/VNC/RDP/本地 shell 等 `io.dbx.ssh.*` provider；监控列表再按 dbType 过滤仅留 `ssh`，排除本地 shell 与远程桌面。

## 9. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 长驻 channel 弱网断流 | 看门狗重开（§3.2）+ failed 终态不重试 |
| N 台常驻通道开销 | 24 任务上限；快慢通道各一条/会话，非轮询风暴 |
| 面板未开时新连接不自动启采 | 面板 boot 恢复逻辑（§4）+ status 兜底 |
| 宿主分组 API 排期不定 | 字段探测降级平铺，功能不残 |
| 改动面 | App.vue 零改动；协议新增为平行族，`ssh/metrics` 不动 |

## 10. 测试策略

- **Rust**：`monitor.rs` 单测——行协议解析（含 unsupported/cap 行）、差分与速率、环形缓冲 Gap 语义、状态机迁移、并发上限；沿用 `metrics.rs`/`metrics_history.rs` 既有测试风格。
- **前端**：`MonitorPanel.spec.ts`——分组渲染/降级平铺、隐私模式、开关编排（mock bridge）、五态徽标、sparkline Gap 跳线；`useMonitorPanel` 纯逻辑抽测。
- **协议一致性**：`PROTOCOL.zh-CN.md` 同步 `monitor/*` 五方法；跑 `scripts/` 下协议审计脚本。
- **手工验证**：mock host（`mockDbxHost.ts` 扩展）+ 真机 1/3/10 台服务器对比基线。

## 11. 交付物清单

| 层 | 文件 |
|---|---|
| manifest | 第三个 workbench contribution `io.dbx.ssh.monitor`（七语）、七语 i18n |
| backend | 新 `monitor.rs`（任务模型/协议/缓冲/方法）；`model.rs` 注册；`main.rs` 路由 |
| frontend | `MonitorPanel.vue`、`MonitorCard.vue`、`useMonitorPanel.ts`、`main.ts` 路由分支、`env.d.ts` 能力位注释、`mockDbxHost.ts` |
| 复用 | `metrics.rs` 脚本改造（新增循环版常量，保留原版）、`metricsSparkline.ts`、`shared/frontend/pluginStorage` |
| 文档 | `PROTOCOL.zh-CN.md`、`FEATURE_PARITY.zh-CN.md` 新条目、本设计文档 |
| 宿主仓库 | feature request issue（主项+可选子项）→ 认领 → 宿主 PR（独立工作流，不阻塞插件 Phase 1） |

---

# V2 增量：多主机同时 review + 跨主机互传

> 决策见 §0；实现计划见 `docs/superpowers/plans/2026-11-29-monitor-v2-*.md`。

## 12. 多主机对照视图（Review）

### 12.1 选择模型

- 卡片头复选框；组头三态全选（全选/半选/清空）；工具栏显示「已选 N」。
- `shift + 点击` 按**当前可见顺序**（`visibleGroups()` 拍平后的 `cardEntries`）做区间选择，与文件列表的选择语义一致。
- 选择是面板会话态，不写 `pluginStore`；连接消失、被筛掉或任务移除时在 `watch` 中自动剔除，避免「幽灵选择」。
- 选中集合是批量动作的唯一输入：加入/移出监控、打开终端、批量执行、发送到主机、打开对比。唯一例外：对比在**零选择**时回退为全部可见主机（快速总览）；一旦有选择，对比只看选中集合。

### 12.2 对比抽屉

`MonitorCompareDrawer.vue` 为右侧全高抽屉（宽 640px，窄窗口降级为整宽），上下两段：

1. **指标表**：`主机 | 状态 | CPU% | 内存 | 网络↓ | 网络↑ | load1 | 最满磁盘% | uptime`。
   - 每列可点表头排序（默认按异常等级降序，同级按 CPU 降序）；再次点击切换升/降。
   - 异常等级用色点 + 数值着色表达；`failed/unsupported/stopped` 行置灰并显示原因。
   - 行点击 → 该主机终端；行尾「定位」→ 关闭抽屉并滚动到卡片。
2. **叠加曲线**：指标切换（CPU / 内存 / 网络），每台一条折线，颜色按选择序取 `GROUP_COLOR_PALETTE`（超过 8 台循环，图例带主机名）；Gap 处断线，不插值；图例可单机显隐。

数据全部来自现有快照：`snapshots[id].live` 出实时值，`.history` 出曲线，`.details` 出 load/磁盘/uptime。**不新增 `monitor/compare` 协议**；曲线沿用当前 120 点窗口，避免提高轮询负载。

### 12.3 阈值与异常等级

- 持久化键：`ssh-monitor-thresholds = { version: 1, cpuPct, memPct, diskPct }`，默认 `90/90/90`，取值 clamp 到 `50..100`。
- 每主机等级（纯函数 `monitorHealth.ts`）：
  - `critical`：任务 `failed`/`unsupported`，或任一指标 ≥ 对应阈值；
  - `warn`：任一指标 ≥ 阈值 × 0.9；
  - `ok`：其余（含 `connecting`/`stopped` 无实时值的情况，按状态徽标叙事）。
- 内存百分比 = `memUsedMb / memTotalMb`；磁盘百分比取 `details.disks` 中 `usedKb/totalKb` 的最大值；CPU/网络取 `live`。
- `issues` 过滤从「仅 failed/unsupported」升级为「等级 ≠ ok」；卡片加等级色点，组头显示异常计数，工具栏摘要增加异常数。
- 阈值浮层只影响前端判定，不改采集频率与后端协议。

### 12.4 批量动作

- 加入/移出监控：对选中主机**顺序**调用现有 `toggleWatch`（避免同时拉起多台连接形成凭据弹窗风暴），逐台收集成功/失败并在末尾汇总提示。
- 打开终端：顺序调用 `openTerminal`；超过 6 台先弹确认。
- 批量执行、发送到主机：打开对应对话框并预填选中主机。
- 已移除/断开的连接在动作前再次过滤，失败行不阻断其余目标。

## 13. 跨主机互传（SFTP Relay）

### 13.1 协议：`sftp/relay/*`

| 方法 | 入参 | 返回 |
|---|---|---|
| `sftp/relay/start` | `{sourceConnectionId, sourcePath, targetConnectionId, targetDir, overwrite?: false}` | `{taskId, kind:"file"\|"dir", files, dirs, totalBytes}` |
| `sftp/relay/cancel` | `{taskId}` | `{taskId, status}`：运行中返回 `"cancelling"`，终态/未知任务幂等返回现状态 |
| `sftp/relay/list` | `{}` | `{tasks:[…]}`：本进程活动任务 + 最近 20 条已结束任务 |
| `sftp/relay/history` | `{limit?: number=50}` | `{tasks:[…]}`：持久化历史（复用 `transfer-history.json`，按 `direction:"relay"` 过滤；`kind` 是源对象类型 `file`/`dir`） |

- 连接解析：`sourceConnectionId` / `targetConnectionId` 经 `session_id_for_connection` 解析到会话；不接受 `sessionId`，避免前端猜测「哪条工作台会话」。
- 进度事件复用 `sftp/transfer/progress`，新增字段 `kind:"relay"`、`sourceConnectionId`、`targetConnectionId`、`fileIndex`、`fileCount`；`direction` 取 `"relay"`。SFTP 工作台的 `updateTransfer` 显式丢弃 `kind/direction == "relay"` 的载荷，避免 relay 任务在文件传输队列里变成幽灵上传并自动打开浮窗。
- 任务行（list/history）字段：`{taskId, kind, sourceConnectionId, targetConnectionId, sourcePath, targetDir, fileName, size, transferred, status, startedAt, finishedAt?, error?, files, dirs, failed?}`。

### 13.2 任务模型

```
queued ──开始泵送──▶ running ──全部文件完成──▶ completed
                         │ 单文件/整树失败 ──▶ failed（汇总 failed[]）
                         └─ 用户 cancel ─────▶ cancelled（清理临时件）
```

- 全局并发上限 4 个 relay 任务，超出 `sftp/relay/start` 返回明确错误；单任务内文件**顺序**传输（避免双端 SFTP 被并发读写压垮）。
- 单文件：源端 `read` 256KiB → 目标端写 `.dbx-relay-<taskId>-<n>.part` → 成功后经 `commit_remote_file` 原子替换最终名（旧目标暂存 `.bak` 并在失败时回滚）；取消/失败删除临时件。**任何时刻不直接写最终路径**，避免半截文件。取消时终态 `transferred` 保留该文件已写入的字节（临时件虽删除，但进度不回跳到上一文件边界）；普通失败只计已提交文件，不把已删除的 `.part` 算成进度。
- 目录：源端 `scan_remote_tree` 遍历（5 万文件 / 1 万目录 / 深度 64 / 单文件 16GiB 上限，符号链接跳过），扫描阶段的逐路径失败（不可读目录、超限文件、非法名）计入任务 `failed/failedCount`，不会静默 `completed`；目标端逐级建目录；单文件失败记入汇总并继续，整树不因一个文件失败而中止。
- 目标相对路径直接使用扫描得到的 wire 原字节名（不套本机下载用的净化规则）：尾点、空格、Unicode、反斜杠等 POSIX 合法名称原样保留，不会因净化折叠而互相覆盖。`start` 会先归一化 `sourcePath`/`targetDir`（折叠重复 `/`、去尾斜杠），扫描与目标拼接都用归一化值，因此 `/srv/app/` 与 `/srv//app` 不会让 `strip_prefix` 失配而退回净化名。latin-1 端到端保真仍留 V3（需要 raw 包车道）。
- 失败摘要内联上限 50 条（对齐 `sftp_tree`），完整计数单独返回。

### 13.3 冲突与覆盖

- `overwrite:false`（默认）：单文件目标已存在 → 该文件失败；目录目标已存在 → **启动前拒绝**（提示改用覆盖或换目录），避免「合并写一半」的歧义。
- `overwrite:true`：文件覆盖；目录目标存在时合并，同名文件覆盖。
- 源为目录时，目标实际路径为 `<targetDir>/<源 basename>`；源为文件时目标为 `<targetDir>/<源文件名>`。

### 13.4 安全与边界

- 目标连接只读 → 拒绝（写操作）；源连接只读允许（只读采集）。
- 源/目标同一连接 → 拒绝，提示使用现有 `sftp/copy`（同机 `cp` 更快且不跨网络）。
- 不提供 sudo 车道；目标路径必须可写，权限错误按文件失败汇总。
- `sftp_name_encoding = latin-1` 的任一端明确拒绝并给出可读错误（V2 保持该边界）。原因：`russh-sftp` 高层客户端对非法文件名已做 `from_utf8_lossy`，不可逆；端到端字节保真需要 raw 包车道，属于独立的安全评审项，留待 V3 单独立项。
- 单任务总字节上限沿用 16GiB/文件；目录总大小不设硬上限。已在浏览列表中选中的单文件 >1GiB 时，对话框要求二次点击确认；目录大小在启动扫描前未知，对话框提示「开始后统计」，不阻塞提交。
- 任务生命周期在 sidecar，面板关闭/切换不影响；取消在块边界生效并清理临时件，终态保留已复制字节供传输中心展示。

### 13.5 面板 UI

- 入口三处：工具栏「互传」、卡片菜单「发送到主机…」、多选批量「发送到主机…」。
- `MonitorTransferDialog.vue`：
  - 源主机下拉（已连接主机，默认卡片对应主机）+ 源路径浏览器（面包屑 + `sftp/list`，可选文件或目录）；
  - 目标主机下拉（已连接且 ≠ 源）+ 目标目录浏览器（仅目录）；
  - 覆盖开关、已选文件大小提示（目录提示启动后统计）、>1GiB 单文件与整目录二次确认、提交按钮；
  - 手动输入路径时先按目录浏览；若不可列（普通文件）则保留为选中文件并回退父目录列表，不显示 “not a directory”；
  - 提交后关闭对话框并打开传输中心。
- `MonitorTransferCenter.vue`：面板内滑出层，按状态分三区——互传进行中（进度、2s 采样速度、取消）、互传已结束（失败重试、逐项失败明细）、上传/下载历史（只读，跨会话持久历史，排除 relay 行）。实时靠事件，2s 轮询 `sftp/relay/list` 兜底；所有互传任务已终态后轮询自动降频到 10s（每 5 拍一次），避免传输中心长时间打开时空转 RPC。上传/下载的**活动**任务仍归 SFTP 工作台队列（`sftp/transfer/list` 需要 `sessionId`），面板只展示其持久历史，避免制造第二套取消/重试语义。
- 远端浏览复用 `sftp/list`（新增 `connectionId` 入参），不依赖 SFTP 工作台已打开。

## 14. 批量执行（`ssh/multi-exec`）

| 方法 | 入参 | 返回 |
|---|---|---|
| `ssh/multi-exec` | `{targets:[connectionId], command, timeoutSecs?:30, parallel?:2, stopOnError?:false, confirmDestructive?:false}` | `{runs:[{connectionId, success, exitCode?, output, truncated, durationMs, error?}], stoppedEarly}` |

- 目标上限 10（对齐 MCP）；命令长度上限 8KiB；每路合并输出（SSH exec 通道不区分 stdout/stderr）截断 64KiB 并置 `truncated:true`。
- 服务端逐目标复用 `multi_exec::command_gate`：**sudo 一律拒绝**；只读连接仅放行白名单；危险命令在 `confirmDestructive` 缺失时拒绝。`read_only` 取目标连接的真实配置，不信任前端；实际拨号前再按最新配置复核一次，避免门禁与执行之间只读开关变化导致漏放。
- `parallel` clamp 1..4；`stopOnError` 为真时首败后不再启动新目标（已启动的跑完）。
- UI：`MonitorBulkCommandDialog.vue` —— 目标列表（选中主机，可移除，前端按服务端上限截断到 10 台）、命令输入、只读/危险提示、执行中运行态、结果表（本地化 exit code / 合并输出 / 耗时，可展开）。前端生成 `requestId` 并订阅 `ssh/multi-exec/progress`：每完成一台就先落到结果表，聚合 RPC 返回后再以完整 `runs` 收敛。
- 该协议属「命令执行面变更」，按 AGENTS.md 必须人工评审后合并；实现排在最后。

## 15. V2 兼容与降级

- 新协议对旧宿主/旧前端完全平行：旧客户端不调用即无影响；`sftp/list|home` 的 `connectionId` 入参是**新增可选路径**，`sessionId` 行为不变。
- 宿主缺少 `reopenConnection` 时：互传目标仅列已连接主机，未连接主机显示「先连接」；不静默拉起。
- 面板 `host.storage` 不可用时：阈值降级为默认值（不持久化），其余功能不受影响。
- 事件丢包：传输中心以 2s `sftp/relay/list` 轮询兜底；完成态以 list/history 为准。
- 24 任务上限不变；对比抽屉、互传、批量执行都不额外占用监控任务。

## 16. V2 测试与交付物

- **Rust**：`host_transfer.rs` 纯逻辑（路径/冲突/上限/临时名/失败摘要/状态机）、`transfer_history` 新字段、`sftp/relay/*` 路由参数校验；`multi_exec` 共享化后保留 MCP 原有测试。
- **前端**：`monitorHealth.spec.ts`、`monitorCompare.spec.ts`、`hostTransfer.spec.ts`、`useMonitorSelection.spec.ts`、`useMonitorTransfer.spec.ts`、`useMonitorBulkCommand.spec.ts`；`MonitorCompareDrawer.spec.ts`、`MonitorTransferDialog.spec.ts` 以 mock api 覆盖提交/取消/错误路径。
- **契约脚本**：`validate_repo.py`、`mock_host_registry_check.mjs`（新方法登记 mock）、`smoke_ui_mock.mjs`。
- **手工**：两台测试容器间文件/目录互传、取消无残留、只读目标被拒、阈值与 issues、批量启停、批量执行结果表。
- **真机（2026-11-30）**：本机 `dbx-ssh-test`（2222）/`dbx-ssh-test-2`（2223）双容器 + 当前源码构建的 sidecar，`scripts/smoke_relay_multiexec_e2e.py` 58 项断言全绿：目录树 checksum 一致（含 `a`/`a.`、空格、Unicode 原名、尾斜杠源路径）、进度事件、历史落盘、扫描失败不静默、阻塞子目录不影响兄弟、冲突/覆盖、同机/只读/根路径拒绝、1GiB 取消无残留且终态保留已复制字节、multi-exec 双目标输出/超时/只读白名单/危险命令确认/`stopOnError`/流式进度。脚本支持 `DBX_SSH_E2E_HOST`/`DBX_SSH_E2E_PORT_A/B` 覆盖，便于本机 2223 被其他实验代理占用时改用 LAN 地址。未使用生产主机、未安装/重启 DBX。

| 层 | 文件 |
|---|---|
| backend | 新 `host_transfer.rs`、`ssh/host_transfer.rs`；`ssh.rs` 注册表；`main.rs` 路由与 `connectionId` 入参；`transfer_history.rs` 端点字段；`multi_exec.rs` 共享门 |
| frontend | 新 `lib/{monitorHealth,monitorCompare,hostTransfer,multiExec}.ts`、`composables/{useMonitorSelection,useMonitorHealth,useMonitorBulkActions,useMonitorTransfer,useMonitorTransferPanel,useMonitorBulkCommand}.ts`、`components/{MonitorCompareDrawer,MonitorTransferDialog,MonitorTransferCenter,MonitorBulkCommandDialog,MonitorThresholdMenu,MonitorSelectionBar,MonitorToolbarActions}.vue`；改 `MonitorPanel.vue`、`MonitorCard.vue`、`monitorPanel.css`、`lib/i18n/supplemental/monitor-*.ts`、`pluginStore.ts` |
| 文档 | 本文件、`PROTOCOL.zh-CN.md`、`FEATURE_PARITY.zh-CN.md` |

## 17. 分屏组遗留收口（#327/#328 后续，2026-12）

| 项 | 行为 |
|---|---|
| 卡片延迟 | 卡片头部重排为两行：第一行名称 + 3 个图标按钮；第二行状态徽标 + 阈值健康点 + 连接延迟徽标。面板内复用 `useConnectionLatency`（本面板唯一探测实例：5s、不可见暂停、旧 sidecar unsupported 停表），不新增探测循环；无 transport / 探测失败显示「—」。 |
| 批量命令窗格目标 | 批量条目标弹层新增「分屏窗格 (n)」行：仅窗格 / 加窗格 / 排除窗格（n = 窗格会话 ∩ `ssh/sessions/list` 存活目标）。只在既有 `batchSelected` 上做集合运算，发送路径不变（危险命令确认 → `ssh/terminal/batchInput` PTY 键盘语义）；头部计数 `{count}/{total}` 即即将发送的目标数。 |
| 布局记忆 | `ssh-split-group-layout`（pluginStore）：{columns: 0=自动|1..4, order: 连接排位}。只记「怎么排」，绝不记「开谁/选了谁/发什么」——分屏组目标永远来自监控面板本次显式选择，restored tab 不重开整组、不重放命令（`splitGroupOpened`/`restored` 守卫不变）。窗格头部提供前移/后移一格；网格工具条（吸顶）选列数。 |
| 性能 | 实测（`scripts/perf_split_group.mjs`，19 副屏 + mock 夹具）：默认 25000 行 scrollback/格灌满后渲染进程 +~514MB RSS → 分屏组（>3 窗格）按总预算 60k 行均摊（20 格各 3000，单格下限 1000，只降不升），灌满后 RSS +139MB（-375MB）；帧率恒 60fps、洪泛期间 long task 0。窄宽度（<500px）网格压回单列全宽 + 纵向滚动，固定列数同步退化；分屏列宽锁死不超容器（修复 420px 视口左缘 -60px 不可达）。 |
