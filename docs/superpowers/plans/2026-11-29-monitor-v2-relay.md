# 实现计划：监控面板 V2 阶段 2 —— 跨主机 SFTP 互传

> Spec：`docs/DESIGN_MONITOR_PANEL.zh-CN.md` §13（已批准）；协议已登记
> `docs/PROTOCOL.zh-CN.md`「sftp/relay/*」节。
> 范围：sidecar 双端 SFTP 直传 + 面板互传对话框 + 传输中心。
> 安全属性：目标端写操作、跨连接、可取消；属 high-risk，合并前人工 review。

## 0. 硬规则

- 不新增依赖；读写均走 `russh-sftp` 既有会话能力。
- **不持有两端会话锁跨块**：只在 open/create/rename/remove 时短暂加锁，文件句柄在锁外读写
  （照抄 `ssh/upload_finish.rs:520` 的模式），避免互传把 SFTP 工作台锁死，也避免 A→B 与
  B→A 两个任务死锁。
- 目标端任何时刻不直接写最终路径：临时件 + `commit_remote_file` 原子提交。
- 取消检查在每块边界；取消/失败必须删除临时件。
- `latin-1` 任一端直接拒绝；错误文案可读，不含路径原文以外的敏感信息。

## 1. 文件结构

| 文件 | 职责 |
|---|---|
| `backend/src/host_transfer.rs`（新） | 纯规划：参数校验、路径/基名、冲突策略、临时名、失败摘要、状态机（无 IO，可单测） |
| `backend/src/ssh/host_transfer.rs`（新） | `RelayRegistry` + `SshRuntime::start_relay` / `cancel_relay` / `relay_list` / `relay_history` + 流式泵 |
| `backend/src/ssh.rs`（改） | `SshRuntime` 增加 `relays: Arc<RelayRegistry>` |
| `backend/src/ssh/lifecycle.rs`（改） | 构造 `relays` |
| `backend/src/main.rs`（改） | 路由 `sftp/relay/*`；`sftp/list`、`sftp/home` 接受 `connectionId` |
| `backend/src/transfer_history.rs`（改） | `merge_transition` 保留 relay 附加字段 |
| `frontend/src/lib/hostTransfer.ts`（新） | 协议类型、表单校验、队列合并/进度归并（纯函数） |
| `frontend/src/composables/useMonitorTransfer.ts`（新） | RPC 编排、事件订阅、轮询兜底、重试 |
| `frontend/src/components/MonitorTransferDialog.vue`（新） | 源/目标主机与路径选择 |
| `frontend/src/components/MonitorTransferCenter.vue`（新） | 队列/历史、取消、重试 |
| `frontend/src/components/MonitorPanel.vue`（改） | 工具栏/卡片/多选入口 |
| `frontend/src/mockDbxHost.ts`（改） | `sftp/relay/*` mock，供 UI 测试与 smoke |
| `frontend/src/lib/i18n.ts`（改） | 七语文案 |

## 2. 后端任务

### 任务 1：`host_transfer.rs` 纯规划

测试（模块内 `#[cfg(test)]`）：

- `validate_relay_request`：
  - 相对路径 / 空白路径 / `..` 段 → 错误；
  - 源与目标同连接 → 错误；
  - 源 basename 为空（`/`）→ 错误；
  - 目录目标已存在且 `overwrite=false` → 错误；
  - 合法输入通过。
- `relay_target_path(target_dir, source_path)`：文件/目录两种基名拼接，去除多余斜杠。
- `relay_temp_path(target, task_id, index)`：同目录、包含 taskId+index、以 `.part` 结尾，
  且与最终名不同。
- `RelayFailureSummary`：内联上限 50，`total` 计数不受上限影响。
- `RelayStatus` 迁移：`queued→running→completed|failed|cancelled`，非法迁移报错。

接口：

```rust
pub const MAX_RELAY_TASKS: usize = 4;
pub const MAX_RELAY_TARGETS: usize = 10; // 与多机执行无关，预留/校验用
pub struct RelayRequest { pub source_connection_id: String, pub source_path: String,
                          pub target_connection_id: String, pub target_dir: String, pub overwrite: bool }
pub fn validate_relay_request(request: &RelayRequest) -> Result<(), String>;
pub fn relay_target_path(target_dir: &str, source_path: &str) -> Result<String, String>;
pub fn relay_temp_path(target: &str, task_id: &str, index: usize) -> Result<(String, String), String>;
// 返回 (temporary, backup)
pub struct RelayFailureSummary { pub rows: Vec<RelayFailure>, pub total: u64 }
pub fn failure_summary(rows: Vec<RelayFailure>) -> serde_json::Value;
```

路径校验复用 `crate::model::normalize_remote_path`，另拒绝长度 >4096 的路径与 NUL 字节。

提交：`feat(relay): 跨主机传输规划与校验`。

### 任务 2：历史字段

`backend/src/transfer_history.rs::merge_transition` 在固定行上追加可选字段（仅在输入存在时）：

`kind`、`sourceConnectionId`、`targetConnectionId`、`sourcePath`、`targetDir`、`files`、`dirs`、
`failed`、`totalBytes`。`sessionId` 对 relay 行为空串；`direction:"relay"`。

单测：写入 relay 行 → `load_history` 读回字段完整；普通上传行不受影响；同 taskId 终态合并
保留 `startedAt` 与端点字段。

提交：`feat(relay): 传输历史记录跨主机字段`。

### 任务 3：运行时与流式泵

`backend/src/ssh/host_transfer.rs`：

```rust
pub struct RelayRegistry {
    tasks: std::sync::Mutex<HashMap<String, RelayTaskHandle>>,
}
pub struct RelayTaskHandle {
    pub row: Arc<std::sync::Mutex<serde_json::Value>>, // 状态/进度
    pub cancel: Arc<AtomicBool>,
    pub finished_at: Option<Instant>,
}
impl RelayRegistry {
    pub fn insert(&self, task_id: &str, handle: RelayTaskHandle);
    pub fn remove_finished_over(&self, keep: usize);
    pub fn list(&self) -> Value;                      // 活动 + 最近 20 条
    pub fn cancel(&self, task_id: &str) -> Option<Arc<AtomicBool>>;
    fn update(&self, task_id: &str, patch: serde_json::Value);
}
impl SshRuntime {
    pub async fn start_relay(self: &Arc<Self>, params: Value, emitter: &PluginEmitter) -> Result<Value, String>;
    pub fn relay_list(&self) -> Value;
    pub fn relay_history(&self, limit: usize) -> Value;
    pub fn relay_cancel(&self, task_id: &str) -> Value;
}
```

`start_relay` 步骤：

1. 解析 `RelayRequest`；`validate_relay_request`；
2. `resolve_sftp_encoding(source_session)` / `(target_session)`，任一 `Latin1` → 错误；
3. `ensure_writable(target_session).await?`；
4. `try_acquire_owned` 全局 4 permits，失败返回 `relay task limit reached (4)`；
5. 源 `symlink_metadata`：symlink → 拒绝；普通文件 vs 目录；
6. 文件：size > `MAX_TRANSFER_SIZE` → 拒绝；目录：`scan_remote_tree(&source_sftp, path)`，
   超限错误来自 `TreeScanCapacity`，根路径失败直接报错；
7. 目标冲突预检：文件 `metadata(final).is_ok()` 且 `!overwrite` → 错误；目录目标存在且
   `!overwrite` → 错误；
8. 生成 `taskId`，登记 registry（状态 `queued`）→ 写历史 start 行；
9. `tokio::spawn` 执行；返回 `{taskId, kind, files, dirs, totalBytes}`。

泵实现（`run_relay`）：

```rust
let mut src = source_sftp.lock().await.open(remote_path.clone()).await?;
let mut dst = target_sftp.lock().await.create(temporary.clone()).await?;
let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];
let mut transferred = 0u64;
loop {
    if cancel.load(Ordering::Acquire) { /* drop dst; remove temp; cancelled */ }
    let read = src.read(&mut buf).await?;
    if read == 0 { break }
    dst.write_all(&buf[..read]).await?;
    transferred += read as u64;
    if throttle.should_emit(transferred >= size) { emitter.event("sftp/transfer/progress", payload)?; }
}
dst.flush().await?; drop(dst); drop(src);
target_sftp.lock().await.commit_remote_file(&temporary, &final_path, &backup).await?;
```

- 进度 payload：`{taskId, kind:"relay", direction:"relay", sourceConnectionId, targetConnectionId,
  fileName, fileIndex, fileCount, size, transferred, status:"running"}`；终态 `completed/failed/cancelled` 直发。
- 目录：先 `create_dir(target_root)`（已存在且 overwrite 时忽略 already-exists），再按
  `TreeScan.dirs` 顺序建子目录；逐文件跑同一泵；单文件失败记入 `failed` 并继续；
  最终 `status = failed`（有失败）或 `completed`；`transferred` 为累计字节。
- 取消：任务每一阶段（含 scan 后、每文件间）检查标志；取消后清理当前临时件，终态 `cancelled`。
- 失败清理：当前文件临时件删除；已完成的保留（不做整树回滚，摘要明示）。
- 历史终态：写一行包含 `files/dirs/failed/totalBytes` + `finishedAt`。
- `relay_list`：活动任务行 + 最近 20 条已结束行（内存）；`relay_history`：读
  `transfer_history::load_history` 过滤 `kind=="relay"`，取前 `limit`。
- `relay_cancel`：未知任务返回 `{taskId, status:"unknown"}`；已结束返回现状态；活动置标志
  并立即返回 `{taskId, status:"cancelling"}`（终态事件随后到达）。

单测（无真实 SSH）：

- registry 增删/上限/最近完成裁剪；
- 进度 payload 形状（camelCase）；
- 状态迁移与 `relay_cancel` 三种分支；
- 历史过滤只取 relay 行。

提交：`feat(relay): sidecar 双端流式互传`。

### 任务 4：路由与 `connectionId`

`backend/src/main.rs`：

- 新增路由（放在 `sftp/transfer/*` 旁）：
  - `"sftp/relay/start" => self.runtime.block_on(self.ssh.start_relay(params, emitter))`
  - `"sftp/relay/cancel" => Ok(self.ssh.relay_cancel(required_string(&params,"taskId")?))`
  - `"sftp/relay/list" => Ok(self.ssh.relay_list())`
  - `"sftp/relay/history" => Ok(self.ssh.relay_history(limit))`（`limit` 默认 50，clamp 1..200）
- `"sftp/list"`、`"sftp/home"` 改用 `self.filesystem_session(&params)?`（同时接受
  `sessionId` / `connectionId`）；错误文案保持旧样。

提交：`feat(relay): 路由与连接级 SFTP 浏览`。

## 3. 前端任务

### 任务 5：`hostTransfer.ts`

纯函数测试：

- `relayPlanError(sourceId, targetId, sourcePath, targetDir)`：空值/同主机/相对路径返回文案 key；
- `joinRemotePath(dir, name)`：去重斜杠、保留根；
- `mergeRelayTasks(current, incoming)`：按 `taskId` 合并，终态不被旧 `running` 覆盖；
- `relayProgressPercent(task)`：`size=0` 时为 null，clamp 0..100；
- `formatRelaySpeed(bytes, ms)`（可选）。

类型与 `docs/PROTOCOL` 一致：`RelayTask`、`RelayTaskStatus`、`RelayStartResult`。

提交：`feat(relay): 前端互传纯逻辑`。

### 任务 6：`useMonitorTransfer.ts`

测试（假 api + 手动事件回调）：

- `start()` 调 `sftp/relay/start`，成功后刷新列表；错误保留对话框并返回可读消息；
- `cancel(taskId)` 调 `sftp/relay/cancel`；
- 事件 `sftp/transfer/progress` 且 `kind==="relay"` 时合并到队列，非 relay 事件忽略；
- 轮询 `sftp/relay/list` 覆盖事件丢失（终态以 list 为准）；
- `history()` 调 `sftp/relay/history`；
- `retry(task)` 用原参数重发；
- `dispose()` 停止轮询并取消事件订阅。

接口：

```ts
export function useMonitorTransfer(options: {
  api: Pick<MonitorApi, "invoke" | "onEvent">;
  t: (key: string) => string;
  onError: (error: unknown, message: string) => void;
}) {
  const tasks = ref<RelayTask[]>([]);
  const history = ref<RelayTask[]>([]);
  const busy = ref(false);
  async function start(input: RelayStartInput): Promise<RelayStartResult | null>;
  async function cancel(taskId: string): Promise<void>;
  async function refresh(): Promise<void>;
  async function loadHistory(): Promise<void>;
  async function retry(task: RelayTask): Promise<void>;
  function dispose(): void;
  return { tasks, history, busy, start, cancel, refresh, loadHistory, retry, dispose };
}
```

- 轮询 2s；`document.visibilityState === "hidden"` 可降频至 10s（可选）。
- 事件订阅复用 `window.dbxPlugin.onEvent`，面板卸载 `dispose`。

提交：`feat(relay): 互传编排与队列订阅`。

### 任务 7：`MonitorTransferDialog.vue`

- props：`hosts`（已连接主机）、`initialSourceId`、`t`；emits `submit(input)`、`close`。
- 两个远端浏览列（源/目标）：面包屑 + `sftp/list`（`connectionId` + `path`），
  目录双击进入、`..` 返回；源列文件可选、目标列只选目录。
- 校验：源/目标必选且不同、源路径非空、目标目录非空；错误行内联显示。
- 覆盖开关；总大小 >1GiB 时提交前二次确认（内联确认条，不阻塞）。
- 测试：mock `sftp/list` 渲染条目、双击进入、提交 payload 形状、同主机禁提交。

提交：`feat(relay): 互传对话框`。

### 任务 8：`MonitorTransferCenter.vue`

- props：`tasks`、`history`、`t`；emits `cancel`、`retry`、`close`、`refresh`。
- 活动区：源→目标、文件名、进度条、速度、状态；按钮取消/重试（仅 failed）。
- 历史区：状态、时间、大小；空态文案。
- 测试：进度渲染、取消 emit、failed 重试 emit、空态。

提交：`feat(relay): 传输中心`。

### 任务 9：面板接线与 mock

- 工具栏「互传」按钮打开对话框；卡片菜单与多选「发送到主机…」预填源主机。
- `useMonitorTransfer` 在面板 `onMounted` 启动轮询、`onBeforeUnmount` dispose。
- 对话框提交后打开传输中心。
- `mockDbxHost.ts` 实现：
  - `sftp/relay/start` 返回 `{taskId:"mock-relay",kind:"file",files:1,dirs:0,totalBytes:…}`；
  - `sftp/relay/list` 返回一条 `running`；
  - `sftp/relay/cancel` 返回 `cancelled`；
  - `sftp/relay/history` 返回空数组；
  - `sftp/list` 已支持 `path`（保持）。
- i18n 七语：`monitor.transfer*`、`monitor.sendToHost`、`relay.*` 状态与错误键。

提交：`feat(monitor): 面板互传入口与传输中心`。

## 4. 验证

```bash
cargo fmt --manifest-path backend/Cargo.toml --check
cargo clippy --locked --manifest-path backend/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path backend/Cargo.toml
pnpm --dir frontend typecheck
pnpm --dir frontend test
node scripts/mock_host_registry_check.mjs
node scripts/smoke_ui_mock.mjs
```

手工（两台测试容器，禁止生产主机）：

1. 小文件 A→B、B→A 同时进行，互不阻塞且 SFTP 面板仍可浏览；
2. 目录（含空目录/符号链接/超限文件）→ 目标布局正确，符号链接跳过计入摘要；
3. 传输中取消 → 无 `.part` 残留，历史为 cancelled；
4. 目标只读连接 / 目标目录已存在 `overwrite=false` → 启动被拒；
5. 断网 → 任务失败、临时件清理、重试可成功；
6. latin-1 连接 → 明确拒绝文案。
