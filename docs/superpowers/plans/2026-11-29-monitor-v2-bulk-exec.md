# 实现计划：监控面板 V2 阶段 3 —— 多主机批量执行

> Spec：`docs/DESIGN_MONITOR_PANEL.zh-CN.md` §14（已批准）；协议见
> `docs/PROTOCOL.zh-CN.md`「ssh/multi-exec」节。
> 范围：工作台 RPC `ssh/multi-exec` + 批量执行对话框。
> 安全属性：命令执行面变更，**必须人工 review**；sudo 一律拒绝；只读/危险门在服务端。

## 0. 硬规则

- 只用**已连接会话**的 live handle 执行（监控面板的主机本就已连接）；不新拨、不碰凭据。
- 服务端逐目标执行 `multi_exec::command_gate`，`read_only` 取自 `StoredConnection`，不信任前端。
- 输出为合并 stdout+stderr（与 `exec_plain` 一致），单路截断 64 KiB；不伪造分路字段。
- 目标 1–10、命令 ≤8192 字节、`parallel` clamp 1..4、`timeoutSecs` clamp 5..600。
- 失败行不中止整次调用；`stopOnError` 只阻止**下一波**目标启动。

## 1. 文件结构

| 文件 | 职责 |
|---|---|
| `backend/src/multi_exec.rs`（改） | 纯逻辑补充：`normalize_parallel` / `normalize_timeout` / `truncate_output`；保留现有 targets/gate 与测试 |
| `backend/src/ssh/exec_methods.rs`（改） | `SshRuntime::exec_on_live_connection(connection_id, command, timeout)`：取 live handle + `set_env`，调 `exec::exec_plain`；无会话返回明确错误 |
| `backend/src/main.rs`（改） | `ssh/multi-exec` 路由：校验、波次并发、门禁、结果行 |
| `frontend/src/lib/multiExec.ts`（新） | 类型、截断预览、结果汇总、校验（纯函数） |
| `frontend/src/composables/useMonitorBulkCommand.ts`（新） | 对话框状态、执行、结果、确认 |
| `frontend/src/components/MonitorBulkCommandDialog.vue`（新） | 目标/命令/确认/结果表 |
| `frontend/src/components/MonitorPanel.vue`（改） | 多选工具条「批量执行」入口 |
| `frontend/src/mockDbxHost.ts`（改） | `ssh/multi-exec` mock |
| `frontend/src/lib/i18n.ts`（改） | 七语文案 |

## 2. 后端任务

### 任务 1：纯逻辑补充 + 单测

`multi_exec.rs` 追加：

```rust
pub const MULTI_EXEC_MAX_OUTPUT_BYTES: usize = 64 * 1024;
pub fn normalize_parallel(requested: Option<u64>) -> usize;   // 默认 2，clamp 1..=4
pub fn normalize_timeout_secs(requested: Option<u64>) -> u64; // 默认 30，clamp 5..=600
pub fn truncate_output(text: &str, max_bytes: usize) -> (String, bool);
// 在 char 边界截断；返回 (截断后, truncated)
```

单测：

- `normalize_parallel(None)=2`、`0→1`、`99→4`；
- `normalize_timeout_secs(None)=30`、`1→5`、`9999→600`；
- `truncate_output`：ASCII 边界、多字节字符不被劈开、恰好等于上限不标记、空串；
- 现有 `normalize_targets` / `command_gate` 测试保持通过。

提交：`feat(exec): 批量执行参数与输出纯逻辑`。

### 任务 2：live-session 执行原语

`ssh/exec_methods.rs`：

```rust
/// 在连接的存活会话上执行命令（监控面板批量执行专用）。
/// 返回 (output, exit_code, read_only)；无 live 会话报错。
pub async fn exec_on_live_connection(
    &self,
    connection_id: &str,
    command: &str,
    timeout_secs: u64,
) -> Result<(String, i32, bool), String>;
```

实现：

1. `let handle = self.live_handle_for_connection(connection_id).await.ok_or("No live SSH session for connection …")?;`
2. 取 `StoredConnection`（`self.stored_connection(connection_id)`）拿 `read_only` 与 `set_env`；
3. `exec::exec_plain(&handle, command, Duration::from_secs(timeout_secs), &set_env).await`
   → `(outcome.output, outcome.exit_code, read_only)`。

单测（无 SSH）：错误分支——未知连接/无会话返回含 `No live SSH session` 的错误；
read_only 读取用现有 `tests.rs` 的 fixture 或标记为集成手工项。

提交：`feat(exec): 连接级 live 会话执行原语`。

### 任务 3：`ssh/multi-exec` 路由

`main.rs` handler：

```rust
"ssh/multi-exec" => {
    let raw_targets: Vec<String> = params.get("targets")...; // 逐项 string 校验
    let targets = multi_exec::normalize_targets(&raw_targets)?;
    let command = required_string(&params, "command")?.trim().to_string();
    if command.is_empty() { return Err("command must be non-empty".into()); }
    if command.len() > 8192 { return Err("command is capped at 8192 bytes".into()); }
    let parallel = multi_exec::normalize_parallel(params.get("parallel").and_then(Value::as_u64));
    let timeout = multi_exec::normalize_timeout_secs(params.get("timeoutSecs").and_then(Value::as_u64));
    let confirm = params.get("confirmDestructive").and_then(Value::as_bool).unwrap_or(false);
    let stop_on_error = params.get("stopOnError").and_then(Value::as_bool).unwrap_or(false);
    // 先逐目标做参数级 gate（read_only 在执行时拿到后**再**判一次，见任务 2）
    self.runtime.block_on(run_multi_exec(self.ssh.clone(), targets, command, parallel, timeout, confirm, stop_on_error))
}
```

`run_multi_exec`（新私有 async fn，放 `main.rs` 底部或 `multi_exec.rs` 的 async 部分）：

- 波次循环：`for chunk in targets.chunks(parallel)`；每波 `JoinSet::spawn`（或 `join_all`）执行
  `runtime.exec_on_live_connection(id, &command, timeout)`；
- 每目标在执行前用返回的 `read_only` 调 `multi_exec::command_gate(&command, read_only, confirm)`，
  门禁失败 → 行 `{success:false, error}`，不执行；
- 成功行：`{connectionId, success:true, exitCode, output: truncated.0, truncated: truncated.1, durationMs}`；
- 失败行：`{connectionId, success:false, error, durationMs}`；
- `stopOnError` 且本波有失败 → `stoppedEarly=true`，不再启动下一波；
- 结果按 targets 原始顺序返回（`JoinSet` 完成序不保证，用 `connectionId → row` 映射回填）。

参数校验错误统一返回 `Err(String)`；单目标错误只进结果行。

提交：`feat(exec): 多主机聚合执行 RPC`。

### 任务 4：mock 与契约脚本

- `mockDbxHost.ts`：`ssh/multi-exec` 返回 `{runs:[{connectionId, success:true, exitCode:0, output:"mock ok", truncated:false, durationMs:1}], stoppedEarly:false}`；
- `node scripts/mock_host_registry_check.mjs` 必须通过（新方法已登记 mock，不需要 ALLOWLIST）。

提交：`test(exec): mock 批量执行方法`。

## 3. 前端任务

### 任务 5：`multiExec.ts`

```ts
export interface MultiExecRun { connectionId: string; success: boolean; exitCode?: number;
  output?: string; truncated?: boolean; durationMs: number; error?: string }
export interface MultiExecResult { runs: MultiExecRun[]; stoppedEarly: boolean }
export function summarizeRuns(result: MultiExecResult): { ok: number; failed: number };
export function commandTooLong(command: string): boolean; // >8192 字节（TextEncoder）
export function formatExecDuration(ms: number): string;
```

单测：汇总计数、超长命令（ASCII 与多字节）、耗时格式化（<1s / 秒 / 分）。

提交：`feat(exec): 前端批量执行纯逻辑`。

### 任务 6：`useMonitorBulkCommand.ts`

测试：

- 目标列表可增删；空目标/空命令时 `canRun=false`；
- `run()` 调 `ssh/multi-exec`，payload 含 `targets/command/parallel/timeoutSecs/confirmDestructive`；
- 返回行按目标顺序展示；失败行保留；
- `stop()` 仅重置本地状态（RPC 不可取消，文案说明）；
- 危险命令提示：前端只做「是否勾选确认」开关，判定由服务端返回错误行。

接口：

```ts
export function useMonitorBulkCommand(options: {
  api: Pick<MonitorApi, "invoke">;
  t: (key: string) => string;
  onError: (error: unknown, message: string) => void;
}) {
  const targetIds = ref<string[]>([]);
  const command = ref("");
  const confirmDestructive = ref(false);
  const running = ref(false);
  const result = ref<MultiExecResult | null>(null);
  const canRun = computed(() => targetIds.value.length > 0 && command.value.trim().length > 0 && !running.value);
  async function run(): Promise<void>;
  function reset(): void;
  return { targetIds, command, confirmDestructive, running, result, canRun, run, reset };
}
```

提交：`feat(exec): 批量执行编排`。

### 任务 7：`MonitorBulkCommandDialog.vue`

- props `hosts`（选中主机行）、`t`；emits `close`。
- 目标 chip 列表（可移除）；命令 textarea；危险命令确认 checkbox；「执行」按钮。
- 结果表：主机 / 状态 / exit code / 耗时 / 输出（`<pre>` 可展开，`truncated` 提示）。
- 执行中禁用重复提交；关闭时若有结果重置。
- 测试：空命令禁用、执行后渲染行、失败行红色、truncated 提示。

提交：`feat(monitor): 批量执行对话框`。

### 任务 8：面板接线 + i18n

- 多选工具条新增「批量执行」→ 打开对话框，目标预填选中主机。
- i18n 七语：`monitor.bulkExec*`、`bulkExec.running/completed/failed/confirm/readonlyHint/outputTruncated/stop`。
- 面板测试：按钮在 0 选择时禁用/隐藏；打开对话框时传入选中 id。

提交：`feat(monitor): 多选批量执行入口`。

## 4. 安全评审清单（合并前人工确认）

- [ ] `read_only` 取服务端 `StoredConnection`，前端不可覆盖；
- [ ] `command_gate` 对每个目标都执行，sudo 在 gate 前拒绝；
- [ ] 目标上限 10、命令上限 8192、输出上限 64 KiB、timeout/parallel clamp；
- [ ] 无凭据/密码进入日志或错误行；
- [ ] 结果行不含 `StoredConnection` 全量字段；
- [ ] 与 MCP `ssh_multi_exec` 的行为差异（live-only、合并输出、允许只读白名单）已写入 PROTOCOL。

## 5. 验证

```bash
cargo fmt --manifest-path backend/Cargo.toml --check
cargo clippy --locked --manifest-path backend/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path backend/Cargo.toml
pnpm --dir frontend typecheck
pnpm --dir frontend test
node scripts/mock_host_registry_check.mjs
```

手工：3 台测试容器执行 `uptime`；只读连接执行 `uptime`（应通过白名单）与 `rm`（应被拒）；
危险命令未勾选确认被拒；一台断网时其他行仍完成；结果表截断提示。
