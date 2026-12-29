# HANDOFF

> New agent: read this file first. Do not scan the whole repository.
> Open only the files listed below. If architecture is unclear, query `graphify-out/` first.
> Refresh the auto block with `handoff update`; human sections are preserved.

<!-- handoff:auto:start -->
updated: 2026-12-19 14:26:23 +0800
repo: /Users/Jinpy/btroot/dbx-plugins/ssh
branch: main
base: 808da15e chore(release): 0.7.20 发布准备
head: a4e4b38a chore(release): 0.7.23-beta.1 发布准备
worktree: /Users/Jinpy/btroot/dbx-plugins/ssh
dirty: 1 file(s)
?? HANDOFF.md
diffstat:
.github/workflows/ci.yml                           |   7 +
 .github/workflows/release.yml                      |  36 +-
 .zcode/skills/dbx-ssh-dev/SKILL.md                 |   4 +-
 CHANGELOG.md                                       | 214 +++++++
 backend/Cargo.lock                                 |   2 +-
 backend/Cargo.toml                                 |   2 +-
 backend/src/delete_plan.rs                         | 310 ++++++++++
 backend/src/docker/logs_stream.rs                  |  27 +-
 backend/src/docker/terminal_io.rs                  |   7 +-
 backend/src/exec.rs                                |  56 +-
 backend/src/forward.rs                             |  22 +-
 backend/src/local_save_stream.rs                   | 436 ++++++++++++++
 backend/src/main.rs                                | 133 ++++-
 backend/src/mcp.rs                                 |   4 +-
 backend/src/mcp_manifest_tests.rs                  | 269 +++++++++
 backend/src/metrics_gpu.rs                         | 652 +++-----------------
 backend/src/metrics_gpu/ascend.rs                  | 218 +++++++
 backend/src/metrics_gpu/deadline_tests.rs          | 189 ++++++
 backend/src/metrics_gpu/domestic.rs                | 133 +++++
 backend/src/metrics_gpu/domestic/kv.rs             | 294 +++++++++
 backend/src/metrics_gpu/domestic/tables.rs         | 491 +++++++++++++++
 backend/src/metrics_gpu/domestic/units.rs          | 320 ++++++++++
 backend/src/metrics_gpu/domestic_tests.rs          | 641 ++++++++++++++++++++
 backend/src/metrics_gpu/metrics_gpu_tests.rs       | 374 ++++++++++++
 backend/src/metrics_gpu/nvidia.rs                  |  74 +++
... (+238 more)
commits since base:
a4e4b38a chore(release): 0.7.23-beta.1 发布准备
5878dd73 Merge branch 'codex/ssh/issue361-bridge-2mib-chunk'
6cac98bb fix(zmodem): sz/tsz 落盘分片降到 1MiB，适配宿主插件桥 2MiB params 上限 (#361)
efc2c6d1 Merge branch 'codex/ssh/fix-gpu-deadline-tests-windows-ci'
5a5406a4 fix(ci): GPU deadline 测试加 unix 门控，修复 Windows 回归作业编译失败
895ac1c4 chore(release): 0.7.22 发布准备
64971699 chore(release): 0.7.22-beta.4 发布准备
3f3eed7b test(structure): 刷新冻结行数白名单并格式化合并结果
8c008016 docs: 清理合并冲突标记
e81fbcbc Merge branch 'codex/ssh/fix-gpu-deadline-flaky'
272dd8b4 Merge branch 'codex/ssh/learn-rx-channel-ledger'
c0725002 Merge branch 'codex/ssh/learn-rx-ci-hardening'
2cc34cc1 Merge branch 'codex/ssh/learn-rx-editor-modes'
74a8e53d Merge branch 'codex/ssh/learn-rx-command-history'
73932590 Merge branch 'codex/ssh/learn-rx-radius-tokens'
... (+50 more)
changed files:
M	.github/workflows/ci.yml
M	.github/workflows/release.yml
M	.zcode/skills/dbx-ssh-dev/SKILL.md
M	CHANGELOG.md
M	backend/Cargo.lock
M	backend/Cargo.toml
A	backend/src/delete_plan.rs
M	backend/src/docker/logs_stream.rs
M	backend/src/docker/terminal_io.rs
M	backend/src/exec.rs
M	backend/src/forward.rs
A	backend/src/local_save_stream.rs
M	backend/src/main.rs
M	backend/src/mcp.rs
A	backend/src/mcp_manifest_tests.rs
M	backend/src/metrics_gpu.rs
A	backend/src/metrics_gpu/ascend.rs
A	backend/src/metrics_gpu/deadline_tests.rs
A	backend/src/metrics_gpu/domestic.rs
A	backend/src/metrics_gpu/domestic/kv.rs
A	backend/src/metrics_gpu/domestic/tables.rs
A	backend/src/metrics_gpu/domestic/units.rs
A	backend/src/metrics_gpu/domestic_tests.rs
A	backend/src/metrics_gpu/metrics_gpu_tests.rs
A	backend/src/metrics_gpu/nvidia.rs
... (+237 more)
<!-- handoff:auto:end -->

## 目标
跟进 issue #366（SFTP 下载 5.87 GiB `gitlab_backup.tar` 卡在「传输中 0 B · 0%」两分钟以上，最终失败且没有文件）。用户确认后（原话「提交代码，进行预发布，然后回复issue，引导对方安装测试，反馈」）已走完提交 → 合并 → 发版准备 → 推送 → GitHub Pre-release `0.7.22-beta.3`（Release CI 全绿、五平台资产已挂齐）；issue #366 已回复并引导安装复测，等对方反馈后决定是否关闭。

上一批 #365 / #364 / #352 / #361 已随 `0.7.22-beta.2` 发布闭环（`main` = `9173d5b6` = tag `ssh-v0.7.22-beta.2`，四个 issue 各已回复一条），决策与细节见 CHANGELOG `0.7.22-beta.2` 与 PROTOCOL 对应节。

## 验收标准
- [x] 根因定位（三条，均有 HEAD 发行版二进制上的实验证据，见「已定决策」）
- [x] 三处修复：① 压缩前远端取样——头部压不动或外推压不完的文件直接按普通管线启动，不再进零字节盲阶段；② prep 回退时本机落盘任务补建 sink（此前回退后字节被丢弃、进度 100% 后终态 `failed`）；③ `sftp/transfer/list` 下载行带上 `compression`/`ready`/`phase`（面板回填不再显示成「传输中 0 B」）；评审后加固：取样上限 20s + 超时下界规则、回退落位摘临时件槽位、状态行回退口径、前端 prep 等待环遇终态出环
- [x] 测试与文档：`cargo test` 1781 passed / 0 failed / 1 ignored（新增 10）、前端新增 `useSftpDownload.readyWait.spec.ts` 5 例、冒烟 2 例（`smoke_fs_test.py` 114 / 0 / 0）；`docs/PROTOCOL.zh-CN.md`、`docs/FEATURE_PARITY.zh-CN.md`
- [x] 只读代码评审两轮：首轮 3 Important / 5 Minor 逐条核实后处理（其中「宿主默认 deadline 可能判死 start」的前提已用宿主源码证伪），增量复核结论「可以合并」，无新增 Critical / Important
- [x] 提交 `7014ceb3`（分支 `codex/ssh/issue366-download-compress`）→ `--no-ff` 合并 `059c4d61`（树哈希 `9694e64c…` 与已验证的分支顶端一致）→ 发版准备 `f02ef326`（版本对齐 `0.7.22-beta.3` + CHANGELOG）；与 `ci.yml` 同款的本地校验 12 项全过（`validate_repo`、`cargo metadata --locked`、`cargo test` 1781 / 0 / 1、前端三件套 340 文件 / 3357 tests、`verify_rdp_vendor_integrity --require-recorded-hashes` …），release sidecar（sha256 `b748c1f3…`，自报 `0.7.22-beta.3`）5 条冒烟全过
- [x] 轻量 tag `ssh-v0.7.22-beta.3` → `f02ef326`，原子推送 `main` + tag；GitHub Pre-release 已建（标题「SSH 0.7.22-beta.3（预发版：大文件 SFTP 下载卡在 0 B 修复）」，notes 按 skill 格式），release run `49487065579` 全绿（8/8），五平台 `.dbxp` + `release-candidates.json` 共 6 个资产已挂齐
- [x] issue #366 已回复一条（`issues/366#issuecomment-7727622642`：原因 / 修复 / 下载 `io.dbx.ssh-0.7.22-beta.3-windows-x64.dbxp` 经插件中心本地安装并复测的指引；marked 渲染核对过链接 `href`），issue 保持 OPEN 等对方反馈

## 约束
- 安装与 DBX 重启永远是人工动作；提交 / 推送 / PR / Release / issue 评论一律等用户明确确认，agent 不合并自己的 PR
- 不在 vendored SDK 目录（`shared/sdk/rust/dbx-plugin-sdk`）跑 `cargo fmt`——会重排整个共享文件；该文件只保留最小 diff
- 任何未提交改动都不用 `git checkout -- <file>` / `git stash` 撤销（#364 worker 树上曾因此丢过文件，靠此前读过的内容重建）
- 冒烟脚本必须带隔离的 `DBX_PLUGIN_DATA_DIR=$(mktemp -d)`（不带时 sidecar 读写真实插件数据目录 `~/Library/Application Support/dbx-plugin-data/io.dbx.ssh`），并带 `--port 2223`——本地容器 `dbx-ssh-test-2` 映射在宿主 2223，脚本默认 2222 会 `Connection refused`；sidecar 用 `DBX_PLUGIN_SIDECAR=<worktree>/backend/target/release/dbx-plugin-ssh` 指定
- 结构预算（`backend/src/structure_tests.rs`）：生产文件 ≤ 600 行、测试文件 ≤ 1200 行；allowlist 内的冻结文件只能缩不能涨（`ssh/tests.rs` 4591、`transfer_compress.rs` 832、`main.rs` 3527 …）→ 新代码 / 新测试一律放新文件
- issue / Release 文案里的 URL 不能直接跟全角标点或文案：GitHub 自动链接只按空白截断，`（https://…）修复…` 会把 `）修复…` 吞进 URL → 404（2026-12-15 四条回复因此被用户指出，已就地 PATCH 改为 `[发布页](URL)`）。一律写成 `[文案](URL)`；行内加粗 `**` 前面留空格（紧跟汉字不生效）；发布前用 `frontend/node_modules/.pnpm/marked@*/node_modules/marked/lib/marked.esm.js` 本地渲染核对 `href`
- CHANGELOG 由集成者在发版准备提交里写，修复分支不改 `CHANGELOG.md`
- `ci.yml` 的 validate 作业比本地清单多跑 `node scripts/refresh_structure_allowlist.mjs --check`（守卫登记的冻结文件行数缩了要 `--write` 刷新）——发版前本地先跑一遍

## 已定决策
- 根因（实验 A1 / B / C，HEAD 发行版二进制 sha256 `83fe535b…`）：① 默认偏好下 ≥64 MiB 且扩展名不在黑名单的 `.tar` 选 gzip，远端整文件压缩是零字节盲阶段（5.87 GiB 在 16 vCPU 测试机上 141s，exec 硬上限 300s）；② prep 回退后任务仍是 `sink = None` / `staged_plain` 从未创建 → 分块字节被丢弃 → 进度 100% → 改名不存在的暂存件 → `failed`，无文件；③ `transfer_list` 下载行丢了 `phase`，面板重开显示「传输中 0 B」。关闭压缩（实验 C）同一文件走普通车道正常完成、sha256 一致
- 取样（`backend/src/ssh/download_sample.rs`）：决策为 gzip 后、登记任务前，远端只读执行 `head -c 67108864 '<src>' | gzip -c | wc -c`（exec 上限 20s，`crate::exec::shell_quote` 转义，不落临时件）。头部压缩后 ≥ 原始 95% → `NotWorthwhile`；按实测耗时外推整文件 > 240s（exec 300s 上限内留余量）→ `TooSlow`；两者都把决策改回 `none`。**取样失败 / 输出解析不了不拦**（沿用原决策）——取样只是避免盲阶段的优化，不能成为新的失败源；取样自身超时（整条时限耗尽才回来的失败）按「至少花了 20s」外推，整文件必然超预算（size > 768 MiB）的同样判 `TooSlow`，上限下调后慢远端不会因此掉回盲阶段
- 取样在 `sftp/download/start` 内同步执行，上限 20s（取样期间前端还没有任务行，评审后从 60s 下调）。宿主对未传 `timeoutMs` 的 invoke 不设期限（Tauri `src-tauri/src/commands/plugins.rs:461`、HTTP `crates/dbx-web/src/routes/plugins.rs:409` 都是 `timeout = None` → `receiver.await`），`sftp/download/start` 只有前端三处调用且都不传超时 → 不会被宿主提前掐断产生孤儿任务；sidecar SDK 4 个 worker 线程，取样期间其它 RPC 不被阻塞
- prep 回退：先摘 prep 登记 → `settle_download_fallback`（`sink.is_none()` 且有 `final_dir` 的任务按 start 时解析的落点 / 冲突策略补建 sink）→ 同步单锁的 `install_fallback_sink` 一次装好 sink、摘掉 `staged_plain` / `gz_staging` / `remote_temp` / `final_dir` 槽位（临时件 prep 已清，终态不再二次清理刷噪音）→ 成功才发 `ready` 事件。sink 建不出来就地终态 `failed`（`fail_autonomous_download` 对自主 / 浏览器模式同样成立）；取消 RPC 与建 sink 擦肩（任务已摘除）则删掉新建的 `.part`、不发事件。registry 的 `compression` 保持原决策值，状态 / 列表行按 `serving_plain` 报 `compression:"none"`（面板回填不复活 gzip 徽标；旧 PROTOCOL「改回 none」与代码不符，已改正）
- `transfer_list` 下载行抽成 `download_status_row` 与 `transfer_status` 共用（纯搬移），status 行顺带带上 `fileName`；前端 `waitForDownloadReady` 轮询到终态（failed / cancelled）即以任务错误出环（code `transfer-terminal` / `transfer-cancelled`，与 completion watch 同口径），`completed` 视为就绪
- 不做流式解压（边拉边解）重构：能结构性消除盲阶段，但改动面大，留作后续；冻结文件不涨行——取样逻辑与回归用例分别放新文件，`transfer_compress.rs` 与 HEAD 逐字节一致
- 评审取舍：不查取样管道 exitCode（取的是 `wc` 的，区分不了缺 `head`，误判方向只有 Proceed = 沿用原决策）；树下载回退残留槽位、relay 的 ready 等待在 try 之外两处既有问题不在本 PR 扩面

## 相关文件
- 修复：`backend/src/ssh/download_sample.rs`（新，209 行）、`backend/src/ssh/download_compress_tests.rs`（新，311 行）、`frontend/src/composables/useSftpDownload.ts`（+ 新 `useSftpDownload.readyWait.spec.ts`，105 行）、`backend/src/ssh/download_prep.rs`、`download_start.rs`、`transfer_registry.rs`、`tree_download.rs`（仅注释）、`backend/src/ssh.rs`（两个 `mod`）、`backend/src/ssh/tests.rs`（仅 `idle_download_state` 改 `pub(super)`）
- 冒烟与文档：`scripts/smoke_fs_test.py`（压缩组 #366 两例）、`docs/PROTOCOL.zh-CN.md`（「压缩前取样」段 + 回退描述 + list 行说明）、`docs/FEATURE_PARITY.zh-CN.md`
- 只读参考：`backend/src/ssh/{download_chunk,download_autonomous,download_complete,download_lanes,transfer_rpc,state}.rs`、`backend/src/transfer_compress.rs`、`frontend/src/composables/useTransferQueue.ts`、`frontend/src/lib/{transferDisplay,transferCompletionWatch,transferOrder}.ts`；宿主超时（外部仓库）`/Users/Jinpy/btroot/dbx/crates/dbx-plugin-runtime/src/plugins/runtime.rs`；复现脚本与日志（仓库外）`/tmp/issue366-repro/`（`repro_download.py`、`run-B.log`、`run-FINAL.log`、`final*.log`）

## 已改动
- `main` = `f02ef326`（已推送 origin，`9173d5b6..f02ef326`）：`7014ceb3`（fix，13 文件 +927 / −82）← `059c4d61`（merge）← `f02ef326`（发版准备，4 文件 +14 / −3）；工作区干净（仅 `HANDOFF.md` 未跟踪，不入库）；`cnb` 镜像远端未推送

## 验证
- 2026-12-15 最终复核（worktree 现状，全部重跑取新证据）：`cargo fmt --check` / `cargo clippy --locked --all-targets -- -D warnings` 通过；`cargo test --locked` **1781 passed / 0 failed / 1 ignored**（`main` 基线 1771 + 新增 10）；仓库门禁全过：`validate_repo.py`、`check_vendor_lockstep.py`、`verify_rdp_vendor_integrity.py`、`mock_host_registry_check.mjs`（233 methods，docs 234/233）、`connection-forms/verify.mjs`
- 前端门禁（本次有前端改动）：`vue-tsc --noEmit` + `vitest` 340 文件 / 3357 tests + `node build.mjs` 全过；UI walkthrough SKIP（无 playwright-core）。worktree 无依赖，验证时临时软链主 worktree 的 `frontend/node_modules` 并直接调 `.bin`（pnpm 的 deps 状态校验不认软链），验证后软链与生成的 `ui/` 已删
- release sidecar（sha256 `62d5fa5e…`，自报 `0.7.22-beta.2`）：`smoke_fs_test.py` **PASS 114 / SKIP 0 / FAIL 0**（75.1s，含 #366 两例）、`smoke_autonomous_download.py`、`smoke_download_lanes.py`、`smoke_folder_download.py`、`smoke_test.py` 全过
- issue 原场景（5.87 GiB 随机 `.tar`，默认偏好，最终二进制）：取样 1.52s 判 `NotWorthwhile` → `compression:"none"` → 首个进度立即出现 → 15.6s `completed`，sha256 一致，无 `.dbx-download-` 残留（对照 HEAD 发行版：盲阶段 141s → 回退 → `failed`，无文件）；回归面（前一版二进制 `7b0f6be8…`）：可压缩样本仍走 `gzip` 且字节一致、只读目录触发真实回退后 `completed` 字节一致、5.87 GiB 可压缩文本取样 `Proceed` 走完整 gzip 路径 sha256 一致
- 测试产物已清理：容器 `/config/issue366`（两轮共 19 GB）与本地冒烟临时目录；容器内 12 月 8 日的 `.dbx-*` 目录不是本任务产物，未动

## 未决问题
- `main` 的 push CI「Validate repository contracts」自 `9173d5b6`（beta.2 发版提交）起失败：`node scripts/refresh_structure_allowlist.mjs --check` 发现守卫登记的冻结文件行数已变小（`sftp_raw.rs` 1648→1635、`sudo_fs.rs` 853→851），需 `--write` 刷新（只改 `backend/src/structure_tests.rs` 两个数字）；既有漂移、与 #366 无关，不影响 release 流水线（本次 release run 全绿），但 push CI（run `49487032959`）整体 failure：Rust ✓ / Frontend ✓ / validate ✗，下游作业（容器冒烟 / Windows 回归 / 候选包）因此被跳过；修复需再推一次 `main`，待用户点头
- 取样的已知边界：耗时在本地测得、含 exec 建链开销（不随文件大小放大），高延迟链路上可能偏保守判 `TooSlow`（退普通管线——安全但损失压缩收益）；64–768 MiB 的文件在极慢远端（20s 压不完 64 MiB）上仍会进盲阶段（有界，回退已能落盘）；头部取样对「头部可压、主体不可压」的文件不具代表性；取样期间（常见 1–3s，上限 20s）前端还没有任务行
- 评审残留（既有、可选，未在本 PR 扩面）：树下载回退（`tree_download.rs` 的 Fallback 块）同样残留 `gz_staging` / `remote_temp` 槽位，终态二次清理刷 stderr 噪音；`useSftpRelay.ts` 的 `waitForDownloadReady` 在 try 之外
- 流式解压（边拉边解）可结构性消除盲阶段，未做
- 遗留（上一批）：宿主 filesystem-provider 尚未实现分页续取（外部宿主仓库，只读）；后端早取消未接协议面；SFTPv4+ 服务器每次列表先试裸包再回退（无负缓存）；国产卡未在真实硬件验收，进程列表不采集

## 下一步
- [ ] 等 issue #366 报告者用 `0.7.22-beta.3` 复测的反馈；符合预期后关闭 issue，不符合则按截图 / 版本号跟进
- [ ] 待用户点头：`node scripts/refresh_structure_allowlist.mjs --write` 刷新守卫并推送，让 `main` 的 push CI 转绿
- [ ] 安装 / 升级 DBX 插件与重启 DBX 永远是人工动作（`scripts/install.sh` 不由 agent 执行）；可选（待用户点头）：给 `.zcode/skills/dbx-ssh-dev/SKILL.md` 补速查——「vendored SDK 目录内禁止 `cargo fmt`」「冒烟容器端口 2223」「CI validate 多跑 `refresh_structure_allowlist.mjs --check`」，独立小提交

## 不要做
- 不要全仓 `tree` / `rg`；不改 `node_modules/`、`dist/`、`ui/` 生成物；并行 worktree 下不裸 `git stash`
