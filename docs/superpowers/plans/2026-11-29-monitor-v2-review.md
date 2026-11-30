# 实现计划：监控面板 V2 阶段 1 —— 多主机对照 review

> Spec：`docs/DESIGN_MONITOR_PANEL.zh-CN.md` §12（已批准）。
> 范围：**纯前端**。多选、对比抽屉、阈值等级、批量启停/开终端。不新增 sidecar 协议。
> 执行纪律：一 agent 一 worktree；不动 `Cargo.lock`、`ui/`、版本号；不打包不安装。

## 0. 硬规则

```bash
export PATH="$HOME/.nvm/versions/node/v22.21.0/bin:$HOME/Library/pnpm:$HOME/.cargo/bin:$PATH"
```

- 每个任务先写失败测试（vitest），再实现，再跑该文件测试；任务末提交
  `feat(monitor): …` / `test(monitor): …`。
- 不引入新依赖。曲线用原生 SVG；弹层/下拉沿用 `components/ui/*` 现有组件。
- 所有文案进 `frontend/src/lib/i18n.ts` 七语；`en` 为基准键集。
- 监控数据只来自现有 `monitor/snapshot`；**不要**新增轮询或协议调用。

## 1. 文件结构

| 文件 | 职责 |
|---|---|
| `frontend/src/lib/monitorHealth.ts`（新） | 阈值 wire 解析/序列化、主机健康等级、异常计数（纯函数） |
| `frontend/src/lib/monitorCompare.ts`（新） | 对比行构造/排序、曲线按秒对齐与 Gap 保留（纯函数） |
| `frontend/src/composables/useMonitorHealth.ts`（新） | 阈值读写 `ssh-monitor-thresholds`（`pluginStore`） |
| `frontend/src/composables/useMonitorSelection.ts`（新） | 选择集合、shift 区间、全选/清空、失效剔除 |
| `frontend/src/components/MonitorThresholdMenu.vue`（新） | 阈值浮层（CPU/内存/磁盘 + 重置） |
| `frontend/src/components/MonitorCompareDrawer.vue`（新） | 指标表 + 叠加曲线 + 图例 |
| `frontend/src/components/MonitorCard.vue`（改） | 复选框、健康色点、发送到主机入口 |
| `frontend/src/components/MonitorPanel.vue`（改） | 选择条、对比/互传/阈值按钮、批量启停/开终端 |
| `frontend/src/lib/pluginStore.ts`（改） | 注册 `ssh-monitor-thresholds` |
| `frontend/src/lib/i18n.ts`（改） | 七语文案 |

## 2. 任务

### 任务 1：`monitorHealth.ts`

先写 `frontend/src/lib/monitorHealth.spec.ts`：

- `parseMonitorThresholds`：`null`/坏 JSON/越界（40、120、NaN）→ 默认 90；合法值原样；
  缺单键只补该键。
- `serializeMonitorThresholds` 输出 `{version:1,cpuPct,memPct,diskPct}` 且数值为整数。
- `monitorHealth`：
  - `state:"failed"` → `critical`，`reasons` 含 `state:failed`；
  - `live.cpuPct=95`、阈值 90 → `critical`；
  - `cpuPct=85` → `warn`；
  - 内存 `memUsedMb/memTotalMb=0.92` → `critical`（内存阈值）；
  - `details.disks` 取最满挂载：`usedKb/totalKb=0.91` → `critical`；
  - 无快照/`connecting` → `ok` 且指标为 `null`；
  - 多指标同时超限时 `reasons` 全部保留，等级取最高。
- `healthRank("critical"|"warn"|"ok")` = 2/1/0；`countIssues(rows)` 只数 `level!=="ok"`。

实现要点：

```ts
export const MONITOR_THRESHOLDS_KEY = "ssh-monitor-thresholds";
export interface MonitorThresholds { version: 1; cpuPct: number; memPct: number; diskPct: number }
export const DEFAULT_MONITOR_THRESHOLDS: MonitorThresholds = { version: 1, cpuPct: 90, memPct: 90, diskPct: 90 };
export type MonitorHealthLevel = "ok" | "warn" | "critical";
export interface MonitorHealth {
  level: MonitorHealthLevel;
  reasons: string[];
  cpuPct: number | null;
  memPct: number | null;
  diskPct: number | null;
}
export function parseMonitorThresholds(raw: unknown): MonitorThresholds;
export function serializeMonitorThresholds(value: MonitorThresholds): string;
export function monitorHealth(
  state: string,
  snapshot: MonitorSnapshot | null | undefined,
  thresholds: MonitorThresholds,
): MonitorHealth;
export function healthRank(level: MonitorHealthLevel): number;
```

- 阈值 clamp `50..100`，非有限数回落默认；解析同时接受已序列化的 JSON 字符串。
- `warn` 判定 `pct >= threshold * 0.9 && pct < threshold`；`critical` 为 `pct >= threshold`。
- 磁盘百分比用 `Math.round(usedKb / totalKb * 100)`，`totalKb<=0` 跳过该挂载。
- 状态 `failed` / `unsupported` → `critical`；`stopped` / `connecting` 不因状态判异常。

运行：`pnpm --dir frontend exec vitest run src/lib/monitorHealth.spec.ts`。

提交：`feat(monitor): 阈值模型与主机健康等级`。

### 任务 2：`monitorCompare.ts`

先写 `monitorCompare.spec.ts`：

- 行构造：CPU/内存/网络/load1/磁盘/uptime 取自 `live` 与 `details`；无快照为 `null`。
- 隐私模式：`privacy=true` 时 `name = "Server #<index>"`。
- 排序：`sortCompareRows(rows,"cpu","desc")` 异常优先时不打乱同等级顺序（稳定排序：
  先 `healthRank` 降序，再由调用方 key 决定；测试固定输入断言完整 id 序列）。
- 对齐：两台主机 1s 采样但时间戳错开 300ms → 同一秒桶合并；某秒缺样本 → `null`；
  `windowSec` 外的样本不出现；Gap 不产生值。

实现要点：

```ts
export interface MonitorCompareRow {
  id: string; name: string; state: string; health: MonitorHealth;
  cpuPct: number | null; memPct: number | null; memUsedMb: number | null; memTotalMb: number | null;
  netRxKbps: number | null; netTxKbps: number | null; load1: number | null;
  diskPct: number | null; uptimeSec: number | null;
}
export type MonitorCompareSortKey = "name" | "state" | "cpu" | "mem" | "netRx" | "netTx" | "load" | "disk" | "uptime";
export type MonitorCompareMetric = "cpu" | "mem" | "net";

export function buildCompareRow(input: {
  id: string; name: string; index: number; state: string; privacy: boolean;
  snapshot: MonitorSnapshot | null | undefined; thresholds: MonitorThresholds;
}): MonitorCompareRow;

export function sortCompareRows(rows: readonly MonitorCompareRow[], key: MonitorCompareSortKey, dir: "asc" | "desc"): MonitorCompareRow[];

export function pickCompareMetric(sample: MonitorSample, metric: MonitorCompareMetric): number;
// cpu = cpuPct; mem = memTotalMb>0 ? memUsedMb/memTotalMb*100 : 0; net = netRxKbps+netTxKbps

export function alignMonitorSeries(
  entriesByHost: Record<string, readonly MonitorHistoryEntry[]>,
  windowSec: number,
): { times: number[]; series: Array<{ id: string; values: Array<number | null> }> };
```

- 对齐实现：取所有样本 `t` 的最大值 `nowMs`；桶宽 1000ms；`startSec = floor(nowMs/1000) - windowSec + 1`；
  `times = [startSec..nowSec]`；每主机每桶取**最后一条** Sample（同秒多条时），Gap 置 `null`。
- 排序稳定：JS `Array.prototype.sort` 稳定；`null` 恒排末尾（升降都一样），避免「无数据压顶」。
- 名称排序用 `localeCompare`；`state` 用既有状态序（live > connecting > stopped > unsupported > failed？按文案顺序即可，测试锁死）。

运行 `vitest run src/lib/monitorCompare.spec.ts`；提交 `feat(monitor): 对比行与曲线对齐`。

### 任务 3：阈值持久化

- `pluginStore.ts` 的 `PLUGIN_STORE_KEYS` 追加 `ssh-monitor-thresholds`（放在 `ssh-monitor-groups` 旁，
  注释说明 wire 形态）。
- `useMonitorHealth.spec.ts`：无存储 → 默认；写入后重读；越界值被 clamp；`storage` 抛错不冒泡。
- `useMonitorHealth.ts`：

```ts
export function useMonitorHealth(options: { storage: KvBacking }) {
  const thresholds = ref<MonitorThresholds>(parseMonitorThresholds(options.storage.getItem(MONITOR_THRESHOLDS_KEY)));
  function setThresholds(patch: Partial<Omit<MonitorThresholds, "version">>): void;
  function resetThresholds(): void;
  return { thresholds, setThresholds, resetThresholds };
}
```

存储异常（`getItem`/`setItem` 抛错）必须被吞掉并保留内存值——宿主 storage 能力缺失时面板仍可用。

提交：`feat(monitor): 阈值偏好持久化`。

### 任务 4：`useMonitorSelection.ts`

测试（`useMonitorSelection.spec.ts`）：

- `toggle("a")` → `["a"]`；再 toggle → `[]`。
- `shift` 区间：可见序 `[a,b,c,d]`，选中 `b` 后 shift 点 `d` → `[b,c,d]`；反向同理。
- `selectAll(["a","b"])`；`clear()`。
- `prune(new Set(["b"]))` 后只剩 `b`，且 `lastAnchor` 清空。
- 选择顺序 = 点击顺序（决定曲线颜色），测试断言数组顺序。

接口：

```ts
export function useMonitorSelection() {
  const selectedIds = ref<string[]>([]);
  const count = computed(() => selectedIds.value.length);
  function isSelected(id: string): boolean;
  function toggle(id: string, event?: { shiftKey?: boolean }): void; // 需要可见序
  function setVisibleOrder(ids: readonly string[]): void;            // 面板每次渲染前同步
  function selectAll(ids: readonly string[]): void;
  function clear(): void;
  function prune(valid: ReadonlySet<string>): void;
  return { selectedIds, count, isSelected, toggle, setVisibleOrder, selectAll, clear, prune };
}
```

- `setVisibleOrder` 存当前可见序（不响应式）；`toggle` 的 shift 分支用 anchor→id 的区间；
  `selectAll` 保留已选顺序、追加新 id。
- 面板 `watch` 可见 id 列表变化时调用 `prune(new Set(visibleIds))`。

提交：`feat(monitor): 多选与区间选择`。

### 任务 5：`MonitorCard.vue` 扩展

- 新 props：`selected?: boolean`、`health?: MonitorHealth | null`、`showSelect?: boolean`（默认 true）。
- 新 emits：`select: [id: string, event: MouseEvent]`、`sendToHost: [row: MonitorConnectionRow]`。
- 头部左侧复选框（`data-testid="monitor-card-select"`），点击 `stopPropagation`；
  健康色点（`data-testid="monitor-card-health"`，class 按 `warn/critical`，`title=reasons.join(" · ")`）。
- 头部动作区新增「发送到主机…」按钮（`data-testid="monitor-card-send"`），仅 `state !== "failed"` 时可用；
  保留原有开关/终端/Retry。
- 测试更新 `MonitorCard.spec.ts`：勾选状态渲染、点击 emit、健康点 title、发送按钮 emit。

提交：`feat(monitor): 卡片选择与健康提示`。

### 任务 6：`MonitorThresholdMenu.vue`

- 触发按钮（`data-testid="monitor-thresholds"`）+ 浮层，三个 `number` 输入（min 50 max 100），
  失焦/回车提交 clamp 后的值；「重置」恢复默认。
- props `thresholds`、`t`；emits `update`、`reset`、`close`。
- 测试：输入 120 → emit 100；输入 40 → emit 50；重置 emit。

提交：`feat(monitor): 阈值设置浮层`。

### 任务 7：`MonitorCompareDrawer.vue`

- props：`rows: MonitorCompareRow[]`、`series`（对齐结果）、`metric`、`privacy`、`t`；
  emits `close`、`open-terminal(row)`、`locate(id)`、`update:metric`。
- 表格（`data-testid="monitor-compare-table"`）：表头点击排序（内部 `sortKey/sortDir`），
  默认 `healthRank` 降序；行 `data-testid="monitor-compare-row"`。
- 曲线：原生 SVG `viewBox="0 0 600 160"`，每条 host 一条 `<polyline>`（按 `null` 切段），
  颜色 `GROUP_COLOR_PALETTE[i % 8]`；图例按钮切换 `hiddenIds`；空数据显示
  `t("monitor.compareEmpty")`。
- 指标切换按钮组 CPU/内存/网络。
- 测试：渲染行数、点击表头改序、图例隐藏后曲线段数变化、空态、行点击 emit。

提交：`feat(monitor): 多主机对比抽屉`。

### 任务 8：`MonitorPanel.vue` 接线

- 组合 `useMonitorSelection` / `useMonitorHealth`。
- 可见序：`const visibleEntries = computed(() => visibleGroups().flatMap((group) => cardEntries(group)))`；
  `watch(visibleEntries, (rows) => { setVisibleOrder(rows.map(r => r.row.id)); prune(new Set(ids)); }, {immediate:true})`。
- 工具栏在搜索框后加：已选计数、`对比`（`data-testid="monitor-compare-open"`，count=0 禁用）、
  `互传`（本阶段先禁用/隐藏，阶段 2 接）、阈值菜单。
- 选择条（count>0 时显示）：全选可见 / 清空 / 加入监控 / 移出监控 / 打开终端 / 对比。
- 批量动作：
  - `bulkWatch(on)`：按 `selectedIds` 顺序 `await toggleWatch(id, on)`；失败收集，完成后设置
    `bulkNotice`（成功 n、失败 m，失败主机名最多 3 个），5s 后清空；期间按钮 disabled。
  - `bulkOpenTerminals()`：数量 > 6 时打开内联确认浮层（`bulkConfirm`），确认后顺序 `openTerminal`。
- 卡片传 `:selected="isSelected(entry.row.id)"`、`:health="healthFor(entry.row.id)"`、
  `@select="toggle"`、`@send-to-host="…"`（阶段 2 接）。
- `healthFor` 用 `monitorHealth(stateOf(id), snapshots[id], thresholds)`。
- `issues` 过滤：修改 `useMonitorGrouping` 的 `matchesFilter` 接收 health 判定？为避免跨层依赖，
  在面板内把 `statusFilter` 与健康等级组合：当 `statusFilter==="issues"` 时额外过滤
  `health.level !== "ok"`。测试需覆盖。
- 测试更新：选择后出现选择条；批量移出监控按序调用（mock `toggleWatch`）；对比按钮打开抽屉；
  阈值改动后 issues 过滤生效。

提交：`feat(monitor): 面板多选与批量动作`。

### 任务 9：i18n 七语

新增键（`en` 基准 + 六语翻译）：

```
monitor.selectedCount / selectAllVisible / clearSelection
monitor.compare / compareTitle / compareEmpty / compareMetricCpu / compareMetricMem / compareMetricNet
monitor.thresholds / thresholdCpu / thresholdMem / thresholdDisk / thresholdReset
monitor.healthWarn / healthCritical
monitor.bulkWatchOn / bulkWatchOff / bulkOpenTerminals / bulkResult / bulkConfirmOpen
monitor.sendToHost
```

`i18nKeyReferences.spec.ts` 会扫描引用；跑 `vitest run src/lib/i18nKeyReferences.spec.ts`。

提交：`feat(monitor): 七语对照视图文案`。

### 任务 10：验证

```bash
pnpm --dir frontend typecheck
pnpm --dir frontend test
pnpm --dir frontend build
node scripts/mock_host_registry_check.mjs   # 本阶段无新 RPC，应保持通过
```

手工：3 台以上主机打开对比 → 排序/曲线/阈值/issues/批量启停/批量开终端。
