# Changelog

本文件记录终端（Terminal）的面向用户的版本变更。除非另有说明，版本日期以 GitHub Release 发布日为准。

This file records user-facing changes for Terminal. Unless noted otherwise, version dates follow the corresponding GitHub Release.

## [Unreleased]

- **外部编辑器双击与冲突保护**：双击 SFTP 文件可按扩展名映射/默认编辑器/系统程序用外部编辑器打开（下载副本 → 本机打开 → 保存回传）；打开时提示并记录远端大小/修改时间基线，回传前先探测远端状态——被他人改动或已消失时弹确认框（覆盖/取消），网络/RPC 异常不误报「已消失」，上传成功后刷新基线。文案七语齐全。
  **External-editor double-click with conflict protection.** Double-clicking an SFTP file opens it in an external editor (extension mapping / default editor / system program: download copy, open locally, upload back on save); opening shows a notice and records a remote size/mtime baseline, and before uploading back the plugin probes the remote state — a remote change or disappearance prompts for overwrite/cancel, transient RPC errors are not misreported as "missing", and the baseline refreshes after upload. All seven locales included.
- **SFTP sudo 下载 0700 暂存回退**：源目录对登录用户不可穿越（`/root`、他人 0700 家目录）时按 `test -x` 探测，暂存改放 `/var/tmp`（再退回 `/tmp`），下载管线不变。
  **SFTP sudo download fallback staging for untraversable 0700 directories.** When the login user cannot traverse the source directory (`/root`, another account's 0700 home), a `test -x` probe moves the staging temp file to `/var/tmp` (then `/tmp`) while keeping the download pipeline unchanged.
- **SFTP 列表体验**：记住每个连接/目录的滚动位置（LRU 200 条）；表头任意列（含名称列）可拖拽重排并持久化，隐藏列保留原相对位置，拖拽时源列高亮 + 列间插入指示线；列宽拖拽改为固定像素轨道（拖某列不再连带改变其他列、不再触发排序）并补列间分隔线。
  **SFTP list experience.** Per-connection/per-directory scroll positions are remembered (LRU 200); any header column (including Name) can be drag-reordered and persisted, hidden columns keep their relative position, and dragging highlights the source column plus an insertion indicator between columns; column resizing uses fixed pixel tracks (dragging one column no longer shifts the others or triggers sorting) with visible column separators.
- **服务器指标进程采集增强**：`ps` 一次采集四张榜共用，`ps -eo` 不可用时 `ps aux` 兜底；按 pid 读取 `/proc/<pid>/{exe,cwd,cmdline}` 推导可辨认短名（`exe`/`cwd`/`displayName` 为可选字段），内存榜扩到前 10，概览页新增「内存使用详细」卡。
  **Richer server-metrics process collection.** One `ps` snapshot feeds all four lists, with a `ps aux` fallback when `ps -eo` is unavailable; `/proc/<pid>/{exe,cwd,cmdline}` derive recognizable short names (optional `exe`/`cwd`/`displayName`), the memory list grows to top 10, and the overview gains a memory-detail card.
- **SFTP 下载两段流水线**：拿到第 N 块响应后先发第 N+1 块请求再等/写第 N 块帧（请求与帧交付重叠），并支持同一任务两个在途分块等待器。
  **Two-stage SFTP download pipeline.** After the N-th chunk response the next chunk request is issued before awaiting/writing the N-th frame (overlapping request and frame delivery), with two in-flight chunk waiters per task.
- **SFTP 交互修复**：鼠标侧键后退/前进、点击行后补焦使 Delete/F2/Enter 生效、列表刷新同时刷新侧栏树；sudo exec 超时报错附带远端输出尾部 400 字符。
  **SFTP interaction fixes.** Mouse back/forward side buttons, focus restore after clicking a row so Delete/F2/Enter work, sidebar tree refresh alongside the list, and sudo exec timeouts include the last 400 characters of remote output.

## [0.7.26] — 2027-01-01

正式版，汇总 0.7.26-beta.1 ～ beta.5：SSH 终端与 SFTP 文件名编码（UTF-8 / GBK / GB18030，#374）· SFTP sudo 会话级持久特权 shell 与 sudo 认证探测快速失败 · 分屏补全 / 交互 / 落屏性能增强 · macOS 中文输入法加固 · 命令历史按使用频次排序与持久化历史敏感过滤收紧 · 传输阶段文案细分与编辑器语法着色扩展（RemoteX fork 吸收轮）· 端口映射僵尸修复（#373）· 本地 PowerShell→WSL 历史回填追加修复（#378）· 批量上传目标目录预填终端 cwd（#370 收尾）。

Stable release rolling up 0.7.26-beta.1 through beta.5: SSH terminal and SFTP file-name encoding (UTF-8 / GBK / GB18030, #374), session-scoped persistent privileged sudo shell with authentication probing and fast-fail, split-pane completion/interaction/rendering enhancements, hardened macOS CJK IME handling, usage-ranked command history with stricter persisted-secret filtering, per-phase transfer labels and richer editor syntax colors (RemoteX fork absorption round), zombie port-mapping fix (#373), history fill-back fix inside nested POSIX shells (#378), and batch-upload target following the terminal cwd (#370 follow-up).

### 新功能与增强

- **连接级终端编码（beta.2，#374）**：连接表单「高级选项」新增「终端编码」（默认 `UTF-8`，可选 `GBK` / `GB18030`），面向系统 locale 或日志为中文传统编码的存量服务器：终端输出流按所选编码解码后进 xterm 渲染，键入与粘贴的非 ASCII 文本按所选编码回传远端 PTY，双向乱码一次配平。架构上 `ssh/terminal/out` 通道保持原始 PTY 字节——ZMODEM/TRZSZ 带内文件传输与后端传输检测依赖 8-bit 透明——解码在前端渲染边界流式完成（跨 chunk 截断序列由解码器 carry 承接）；浏览器没有 GBK 编码器，输入方向经 sidecar 新增的 `ssh/terminal/encodeText` 纯转换 RPC（encoding_rs），纯 ASCII 键入直走原有快路径（GBK ASCII 兼容，延迟零变化），连续 IME 上屏按序入队，ZMODEM/TRZSZ 传输期间输入走传输专用路径不经编码。已知边界：自动应答（expect 触发 / 自动 sudo）与录制仍按 UTF-8 字节识别——ASCII 提示词（`Password:`）不受影响，中文提示词识别降级。
  **Connection-level terminal encoding (beta.2, #374).** The connection form's advanced options gain "Terminal encoding" (default `UTF-8`, plus `GBK` / `GB18030`) for legacy servers whose locale or logs use traditional Chinese encodings: the output stream is decoded with the chosen encoding before xterm renders it, and typed/pasted non-ASCII input is encoded back to the remote PTY — garbled text fixed in both directions. The `ssh/terminal/out` channel keeps raw PTY bytes (in-band ZMODEM/TRZSZ transfers and backend transfer detection rely on 8-bit transparency); decoding happens at the frontend render boundary as a streaming decoder (chunk-split sequences ride the decoder carry). Browsers ship no GBK encoder, so the input direction goes through a new pure conversion RPC `ssh/terminal/encodeText` on the sidecar (encoding_rs): pure-ASCII typing stays on the fast path (GBK is ASCII-compatible, zero added latency), consecutive IME commits queue in order, and ZMODEM/TRZSZ transfer input rides the dedicated transfer path untouched. Known edge: auto-reply observers (expect triggers / auto sudo) and recordings still read raw bytes as UTF-8 — ASCII prompts (`Password:`) are unaffected; CJK prompt detection degrades.
- **会话内右键切换编码（beta.2，#374）**：终端右键菜单新增「终端编码」子菜单（UTF-8 / GBK / GB18030，当前项打勾），临时切换当前工作台的解码与输入编码——偶发查看 GBK 输出不必改连接配置；连接切换自动复位回表单值，已渲染内容不重绘（Xshell 同款惯例）。
  **In-session encoding switch (beta.2, #374).** The terminal context menu gains a "Terminal encoding" submenu (UTF-8 / GBK / GB18030, current entry checked) that temporarily switches the workbench's decode and input encoding — handy for peeking at GBK output without editing the connection. Switching connections resets to the form value; already-rendered content is not redrawn (same convention as Xshell).
- **SFTP 文件名编码扩展 GBK / GB18030（beta.2，#374）**：文件名编码偏好（设置 → 传输的全局选项 + 连接级覆盖）新增 `GBK` / `GB18030` 两档——全 GBK 环境下含中文名的远端文件列表显示、上传/下载/改名/删除等 24 个字节保真入口全量生效（传输车道判定从 latin-1 专属泛化为「任意固定编码」，wire `%XX` 转义闭环不变）；GBK 编不出的字符按 WHATWG 规则落数字字符引用，解码不可还原的字节名保留 `lossy` 提示徽标。
  **SFTP name encoding gains GBK / GB18030 (beta.2, #374).** The file name encoding preference (global in Settings → Transfer and per-connection) adds `GBK` / `GB18030`: listings with Chinese names on all-GBK servers display correctly, and all 24 byte-faithful entries (upload/download/rename/delete and the rest) take effect (the transfer lane predicate generalizes from latin-1-only to "any fixed encoding", with the wire `%XX` escape loop unchanged); characters GBK cannot map fall back to numeric character references per WHATWG, and undecodable byte names keep the `lossy` badge.
- **SFTP sudo 会话级持久特权 shell（beta.3）**：插件内部 sudo 车道（SFTP sudo 文件族、sudo 上传/下载的远端步骤、解压 sudo 探测、Docker 面板 sudo 重采）改走会话级持久特权 shell——每会话认证一次，后续命令零重复认证。命令以 `<key> <tag>` 行写入、`__DBX_ACK__`/`__DBX_DONE__ <tag> <rc>` 成帧，每条命令独立子 shell 并挂 `</dev/null`；`stty -icanon` 解除规范模式 4095 字节行上限（1.1 MB 写入实测逐字节一致）。失败语义：特权 shell 在 ACK 前丢失自动重建并重跑一次，ACK 后丢失报「result is unknown」不盲目重跑；会话关闭即回收，不留远端进程。工作台 `ssh/exec`（含 sudo:true）与 MCP `ssh_exec_sudo` 保持一条命令一次 exec 不变。
  **Session-scoped persistent privileged shell for sudo lanes (beta.3).** The plugin-internal sudo lanes (SFTP sudo file family, remote steps of sudo upload/download, extract sudo probing, Docker panel sudo re-sampling) now ride a session-scoped persistent privileged shell — one authentication per session, none repeated afterwards. Commands are framed via a `<key> <tag>` line and `__DBX_ACK__` / `__DBX_DONE__ <tag> <rc>` markers, each running in its own subshell with `</dev/null`; `stty -icanon` lifts the canonical-mode 4095-byte line limit (verified byte-for-byte on a 1.1 MB write). Failure semantics: a shell lost before ACK is rebuilt and the command rerun once; a loss after ACK reports "result is unknown" instead of blindly rerunning; closing the session reclaims everything, leaving no remote processes. Workbench `ssh/exec` (including `sudo: true`) and MCP `ssh_exec_sudo` keep one exec per command.
- **sudo 认证探测与快速失败（beta.3）**：登录用户已是 root 直通不加 sudo；`sudo -n` 免密直接走免密车道（sudoers PASSWD 例外自动换道 Quick Sudo 重跑）；其余才由 Quick Sudo 应答（设置更新后自动重探）。sudo 命令行携带随机启动标记：标记之前是认证阶段，受阻 10s/30s 即以 `sudo authentication stalled` 快速失败并点名受阻因子，不再等满 60s 误报「命令可能仍在运行」；标记之后只属于命令本体——输出里的伪提示词永不被应答，密码形提问按位置分辨（密码已付后再见密码形提问判为 OTP 追问）。
  **Sudo authentication probing and fast-fail (beta.3).** Root users pass through without sudo; passwordless `sudo -n` takes the passwordless lane (a sudoers PASSWD exception automatically switches to a Quick Sudo rerun); everything else is answered by Quick Sudo (re-probed automatically when its settings change). Sudo command lines carry a random start marker: stalls in the authentication phase before the marker fail fast after 10s/30s as `sudo authentication stalled` naming the blocking factor, instead of burning the full 60s and falsely reporting the command may still be running; output past the marker belongs to the command only — fake prompts there are never answered, and a password-shaped prompt after the password was already paid is treated as an OTP follow-up.
- **分屏窗格补全与建议（beta.3）**：激活窗格接入命令历史/快捷命令建议与结构化补全浮层（↑↓ 选择、Tab/Enter/Esc 与手动补全热键），行缓冲、回显锚点与信任恢复同步；切换/关闭/重连窗格自动复位浮层。
  **Split-pane completion & suggestions (beta.3).** The active pane now gets command history / quick command suggestions and the structured completion overlay (↑↓ to pick, Tab/Enter/Esc plus manual completion hotkeys), with line buffer, echo anchor and trust restore kept in sync; switching, closing or reconnecting a pane resets the overlay.
- **分屏交互增强（beta.3）**：新增分屏快捷命令与模板菜单、布局与广播输入增强；支持断线重连、标题重命名、最大化与拖拽互换；分屏选择器展示已保存的 SSH 连接（含未打开的），点击可新开独立会话。
  **Split-pane interaction (beta.3).** Quick commands and template menus per pane, layout and broadcast-input enhancements, reconnect on drop, title rename, maximize and drag-swap; the pane picker lists saved SSH connections (including ones not currently open) and opens a fresh independent session on click.
- **分屏落屏性能与稳健性（beta.3）**：帧路由改为 sessionId 索引 O(1)，落屏走 rAF 合批并把相邻数据帧合并为单次 `terminal.write`；帧序号 hi/lo 双 u32 拼回避免 BigInt 分配；pending 帧加 4 MiB 上限，条数/字节超限丢最旧并推进序号，后续帧仍能落屏（原实现清空队列会永久卡在缺口）。
  **Split-pane rendering performance & robustness (beta.3).** Frame routing is an O(1) sessionId index; painting batches via rAF and merges adjacent data frames into a single `terminal.write`; sequence numbers reassemble from two u32 halves without BigInt allocations; the pending queue gains a 4 MiB cap that drops the oldest and advances the sequence on overflow so later frames still land (the old clear-on-overflow stuck the pane at the gap forever).
- **终端中文输入法加固（macOS）（beta.4）**：简体拼音等组合中途按 Caps Lock（含 WKWebView 把 Caps Lock 报成 macOS 虚拟键码 57 的形态）不再把未上屏预输入提前发进 PTY、组合结束再提交一遍（`dock` → `dockdock`）——锁定键不再交给 xterm，组合期间任何非 229、非修饰键的 keydown 在捕获层吞掉；keyCode=229 判定前移并收紧提交后抑制窗内的 textarea 清空时机，中英文切换、提交候选词后的重复输入一并治理；**分屏窗格此前完全没装 WebKit 输入兜底，本版补齐**（装载与释放随窗格生命周期）。真实 xterm CompositionHelper 集成测试端到端锁死回归。
  **Hardened CJK IME handling in the terminal (macOS) (beta.4).** Pressing Caps Lock mid-composition (including WKWebView reporting it as macOS virtual key code 57) no longer leaks the unfinished pinyin pre-edit to the PTY and commits it again on compositionend (`dock` → `dockdock`) — lock keys never reach xterm and any non-229, non-modifier keydown is swallowed at capture phase during composition; the keyCode=229 check moved ahead of the direct-key path with a tighter textarea-clear guard inside the post-commit window, covering duplicate input after IME switches and candidate commits; **split panes, which previously had no WebKit input fallback at all, now install one** with pane-lifecycle-bound cleanup. Real-xterm integration tests lock the regression end to end.
- **命令历史与建议按使用频次排序（beta.4）**：命令使用次数按连接分桶持久化（仅记可落盘命令），模糊建议给高频命令 log2 封顶加分——跑过千次的 grep 不会永久压过精确前缀命中；↑ 历史面板条目右侧显示 ×N 次数徽标（悬停提示七语），面板模糊检索同样穿频次排序。
  **Command history & suggestions ranked by usage (beta.4).** Per-connection usage counts persist (persistable commands only); fuzzy suggestions add a log2-capped bonus for frequently used commands so a thousand-run grep never permanently outranks a precise prefix hit; the ↑ history panel shows an ×N count badge per entry (tooltip localized in seven languages) and its fuzzy search honors the same ranking.
- **持久化历史敏感过滤收紧（beta.4）**：除既有的 `password:`/`token=` 冒号形态外，旗标形态（`--token=xxx`、行尾裸词）、`bearer`/`authorization:`、`aws_secret`、`tskey-` 前缀、PEM 私钥头、URL 内嵌凭据（`://user:pass@host`）与 `sshpass` 命令不再写入持久层（内存历史保留，读档时按新规则重滤旧条目）。
  **Stricter secret filtering for persisted history (beta.4).** Beyond the existing `password:`/`token=` colon shapes, flag forms (`--token=xxx`, bare trailing words), `bearer`/`authorization:`, `aws_secret`, `tskey-` prefixes, PEM private-key headers, embedded URL credentials (`://user:pass@host`) and `sshpass` commands no longer reach the persistent store (in-memory history is kept; stored entries are re-filtered on load).
- **传输阶段文案细分（beta.4）**：上传「传了两遍」观感治理的收尾——进度条/字节口径此前已只跟真实网络字节，本版把本机不定态的状态文案按阶段细分：缓冲中 / 压缩中 / 解压中 / 准备中（七语），切换计数器的瞬间不再统一显示「缓冲中」。
  **Per-phase transfer labels (beta.4).** Finishing the "transferred twice" fix: the progress bar/byte counters already follow real network bytes only; the status text for local indeterminate phases now distinguishes Buffering / Compressing / Extracting / Preparing (seven languages) instead of showing a single "Buffering" label.
- **编辑器语法着色扩展（beta.4）**：新增 meta（markdown 标点/预处理行/diff 头）、inserted/deleted（diff 行）配色，宏与内建（Rust `println!`、Python `print`、shell 内建）走函数色，shell 变量/properties 键等定义名显式给色——暗色主题下不再出现「几乎看不见、像被注释掉」的行。
  **Richer editor syntax colors (beta.4).** New meta (markdown punctuation/preprocessor lines/diff headers) and inserted/deleted (diff lines) palettes; macros and builtins (Rust `println!`, Python `print`, shell builtins) take the function color and definition names (shell variables, properties keys) get explicit colors — no more near-invisible "looks commented out" lines on dark themes.

### 修复

- **SSH 会话失效后端口映射随会话清理（beta.1，#373）**：运行中的本地端口映射（`-L`）在 SSH 会话网络断开或远端 shell 退出后仍显示「运行中」，新连接立即读到 EOF（sidecar 报 `Channel send error`，channel-debug.log 记 `REFUSED reason=open-failed`），且必须手动停启才能恢复。根因是会话自发结束不走 `close_session`：终端读循环的断开收尾移除了会话本身，却没有 teardown 会话绑定的映射——监听任务持着死句柄继续接受连接，状态永远停在 `active`，还挡住重连后「自动启用已保存映射」（命中冲突预检与运行态判定）。现在读循环收尾与 `close_session` 同序清理（监听口随 abort 释放、状态广播 `stopped`、registry 摘除），重连成功后已保存映射按既有自动启用逻辑用新会话重建；不经 `ssh/session/close` 的会话结束（含远端 shell 正常退出）一并覆盖。
  **Port mappings die with a dead SSH session (beta.1, #373).** A running local mapping (`-L`) kept showing "running" after the SSH session dropped (network loss or remote shell exit); new connections opened and immediately hit EOF (`Channel send error` in sidecar stderr, `REFUSED reason=open-failed` in channel-debug.log), and the mapping only recovered after a manual stop/start. The root cause: a spontaneous session end never goes through `close_session` — the terminal read loop's disconnect finalization removed the session itself but never tore down session-scoped mappings, so the accept task kept serving connections on the dead handle with state stuck at `active`, which also blocked the post-reconnect auto-start of saved mappings (via the conflict pre-check and the running-state match). The read-loop finalization now sweeps session forwards in the same order as `close_session` (listen port released with the abort, state broadcast as `stopped`, registry row removed), so after a reconnect the saved mappings re-establish on the new session through the existing auto-start flow; session endings that bypass `ssh/session/close`, including a clean remote shell exit, are covered as well.
- **本地 PowerShell/cmd 会话进入 WSL/bash 后历史回填追加（beta.3，#378）**：整行替换（历史面板回填/建议填充）的清行字节按会话启动的 shell 程序兜底选中 PSReadLine 分支（Ctrl+Home/End），而 readline 不绑定该序列——回填文本追加拼接成一行（表现为 `exitwslwsll` 式粘连）。提示符采样新增 POSIX 形态（bash 默认 `\u@\h:\w`、`[user@host dir]`、`➜`/`❯`、python `>>>`），命中即改走 readline 的 Ctrl+U 清行；未命中保持原行为，深度定制提示符的覆盖后续跟进。
  **History fill-back appended lines inside nested POSIX shells (beta.3, #378).** Whole-line replacement (history panel fill-back / suggestion fill) picked its erase keys from the session's launching shell program, landing on the PSReadLine branch (Ctrl+Home/End) which readline does not bind — the erase became a no-op and filled text appended to the line (`exitwslwsll`-style concatenation). The prompt sampler now also recognizes POSIX prompt shapes (bash default `\u@\h:\w`, `[user@host dir]`, `➜`/`❯`, python `>>>`) and switches to readline's Ctrl+U erase on a hit; a miss keeps the previous behavior, with deeply customized prompts to be covered later.
- **分屏断开联动、独立解码器与并发替换泄漏（beta.3）**：修复分屏窗格的断开联动与独立解码器，及并发替换泄漏。
  **Split-pane disconnect, decoder and concurrent-replacement leak (beta.3).** Fixed disconnect propagation, per-pane decoders, and a concurrent replacement leak in split panes.
- **分屏非 UTF-8 输入编码与文件拖放误发（beta.3）**：修复分屏窗格非 UTF-8 输入编码；修复向分屏拖放文件误发主连接；修复快捷键边界问题。
  **Split-pane non-UTF-8 input encoding & drag-drop misrouting (beta.3).** Fixed non-UTF-8 input encoding in split panes, file drops onto a pane mistakenly hitting the main connection, and hotkey edge cases.
- **同会话双挂白屏（beta.3）**：分屏选择器过滤已绑定到其他窗格的会话，防止同一会话挂到两个窗格导致第二窗格白屏。
  **White pane when one session binds twice (beta.3).** The pane picker now filters sessions already bound to another pane, preventing the second pane from rendering blank.
- **批量上传目标目录不随终端当前目录更新（beta.5，#370）**：终端里 `cd` 后打开批量条切到「上传」，目标目录停留在上次使用的旧目录（全局持久，甚至可能是另一台服务器上的路径），要手动复制路径进去。进入上传模式时的预填改走终端拖拽上传同一条解析链——终端 cwd（OSC 7/633 跟踪，与「跟随终端」开关无关地持续记录）优先，其次 sftp/home 探测的主目录，cwd 未知才回落上次使用目录/主目录；「从命令切到上传」即见当前 shell 目录，不再要求手动粘贴。不引入新设置，所有开关默认值不变；已知边界：批量条常驻上传模式期间 shell 再 `cd` 不自动跟随（切换/重开该模式才重新解析）。新增 useBatchUpload 预填解析 7 用例锁死回归。
  **Batch upload target directory now follows the terminal cwd (beta.5, #370).** After `cd`-ing in the terminal, switching the batch bar to upload mode kept showing the last-used directory (persisted globally, possibly from another server) and the path had to be pasted manually. Entering upload mode now resolves the prefill through the same chain as terminal drag-drop uploads — terminal cwd (OSC 7/633 tracking, recorded regardless of the "follow terminal" toggle) first, then the probed SFTP home, falling back to the last-used directory/home only when the cwd is unknown; switching from command to upload now shows the shell's current directory with no manual pasting. No new settings and no default changes; known boundary: while the bar stays in upload mode, later `cd`s do not auto-follow (the directory re-resolves on each mode switch/re-entry). Seven new useBatchUpload prefill tests lock the regression.

### 验证

- 本次转正以 beta.5（`1d9325cd`）基线重跑：`validate_manifests.py ssh --tag ssh-v0.7.26`、`validate_repo.py`、结构白名单 `--check`、`cargo fmt --check` / `clippy --locked --all-targets -- -D warnings` / `cargo test --locked`（1868 通过 / 0 失败 / 1 ignored）、前端 `vue-tsc` + vitest 365 文件 / 3756 用例 + `pnpm run build` 全过；未重跑完整 `scripts/test.sh`（会装进真实 DBX，沿用 beta.5 全套 all green 结论）。各 beta 周期验证结论见对应小节（beta.1 容器冒烟「自发死亡」用例纳入 CI 红绿实证；beta.2 真容器冒烟 `smoke_fs_test.py` 125/0/0 新增 #374 组；beta.3 sudo 持久特权车道实时容器 85/85×2 场景、#378 真 pty 实测并以 12 单测钉住；beta.4 IME 真实 xterm CompositionHelper 集成测试端到端锁死；beta.5 `scripts/test.sh --skip-host` 全套 all green）。

## [0.7.26-beta.5] — 2027-01-01

预发版：批量条上传目标目录跟随终端 cwd（#370 收尾）。

Beta release: the batch bar's upload target directory now follows the terminal cwd (#370 follow-up).

### 修复（beta.5）

- **批量上传目标目录不随终端当前目录更新（#370）**：终端里 `cd` 后打开批量条切到「上传」，目标目录停留在上次使用的旧目录（全局持久，甚至可能是另一台服务器上的路径），要手动复制路径进去。进入上传模式时的预填改走终端拖拽上传同一条解析链——终端 cwd（OSC 7/633 跟踪，与「跟随终端」开关无关地持续记录）优先，其次 sftp/home 探测的主目录，cwd 未知才回落上次使用目录/主目录；「从命令切到上传」即见当前 shell 目录，不再要求手动粘贴。不引入新设置，所有开关默认值不变；已知边界：批量条常驻上传模式期间 shell 再 `cd` 不自动跟随（切换/重开该模式才重新解析）。新增 useBatchUpload 预填解析 7 用例锁死回归。
  **Batch upload target directory now follows the terminal cwd (#370).** After `cd`-ing in the terminal, switching the batch bar to upload mode kept showing the last-used directory (persisted globally, possibly from another server) and the path had to be pasted manually. Entering upload mode now resolves the prefill through the same chain as terminal drag-drop uploads — terminal cwd (OSC 7/633 tracking, recorded regardless of the "follow terminal" toggle) first, then the probed SFTP home, falling back to the last-used directory/home only when the cwd is unknown; switching from command to upload now shows the shell's current directory with no manual pasting. No new settings and no default changes; known boundary: while the bar stays in upload mode, later `cd`s do not auto-follow (the directory re-resolves on each mode switch/re-entry). Seven new useBatchUpload prefill tests lock the regression.

## [0.7.26-beta.4] — 2026-12-30

预发版：macOS 中文输入法终端加固 · 命令历史/建议按使用频次排序 · 持久化历史敏感过滤收紧 · 传输阶段文案细分 · 编辑器语法着色扩展（跟进 RemoteX fork 0.1.7–0.1.9）。

Beta release: hardened CJK IME handling in the terminal · command history & suggestions ranked by usage · stricter secret filtering for persisted history · per-phase transfer labels · richer editor syntax colors (following the RemoteX fork 0.1.7–0.1.9).

### 新功能与增强

- **终端中文输入法加固（macOS）**：简体拼音等组合中途按 Caps Lock（含 WKWebView 把 Caps Lock 报成 macOS 虚拟键码 57 的形态）不再把未上屏预输入提前发进 PTY、组合结束再提交一遍（`dock` → `dockdock`）——锁定键不再交给 xterm，组合期间任何非 229、非修饰键的 keydown 在捕获层吞掉；keyCode=229 判定前移并收紧提交后抑制窗内的 textarea 清空时机，中英文切换、提交候选词后的重复输入一并治理；**分屏窗格此前完全没装 WebKit 输入兜底，本版补齐**（装载与释放随窗格生命周期）。真实 xterm CompositionHelper 集成测试端到端锁死回归。
  **Hardened CJK IME handling in the terminal (macOS).** Pressing Caps Lock mid-composition (including WKWebView reporting it as macOS virtual key code 57) no longer leaks the unfinished pinyin pre-edit to the PTY and commits it again on compositionend (`dock` → `dockdock`) — lock keys never reach xterm and any non-229, non-modifier keydown is swallowed at capture phase during composition; the keyCode=229 check moved ahead of the direct-key path with a tighter textarea-clear guard inside the post-commit window, covering duplicate input after IME switches and candidate commits; **split panes, which previously had no WebKit input fallback at all, now install one** with pane-lifecycle-bound cleanup. Real-xterm integration tests lock the regression end to end.
- **命令历史与建议按使用频次排序**：命令使用次数按连接分桶持久化（仅记可落盘命令），模糊建议给高频命令 log2 封顶加分——跑过千次的 grep 不会永久压过精确前缀命中；↑ 历史面板条目右侧显示 ×N 次数徽标（悬停提示七语），面板模糊检索同样穿频次排序。
  **Command history & suggestions ranked by usage.** Per-connection usage counts persist (persistable commands only); fuzzy suggestions add a log2-capped bonus for frequently used commands so a thousand-run grep never permanently outranks a precise prefix hit; the ↑ history panel shows an ×N count badge per entry (tooltip localized in seven languages) and its fuzzy search honors the same ranking.
- **持久化历史敏感过滤收紧**：除既有的 `password:`/`token=` 冒号形态外，旗标形态（`--token=xxx`、行尾裸词）、`bearer`/`authorization:`、`aws_secret`、`tskey-` 前缀、PEM 私钥头、URL 内嵌凭据（`://user:pass@host`）与 `sshpass` 命令不再写入持久层（内存历史保留，读档时按新规则重滤旧条目）。
  **Stricter secret filtering for persisted history.** Beyond the existing `password:`/`token=` colon shapes, flag forms (`--token=xxx`, bare trailing words), `bearer`/`authorization:`, `aws_secret`, `tskey-` prefixes, PEM private-key headers, embedded URL credentials (`://user:pass@host`) and `sshpass` commands no longer reach the persistent store (in-memory history is kept; stored entries are re-filtered on load).
- **传输阶段文案细分**：上传「传了两遍」观感治理的收尾——进度条/字节口径此前已只跟真实网络字节，本版把本机不定态的状态文案按阶段细分：缓冲中 / 压缩中 / 解压中 / 准备中（七语），切换计数器的瞬间不再统一显示「缓冲中」。
  **Per-phase transfer labels.** Finishing the "transferred twice" fix: the progress bar/byte counters already follow real network bytes only; the status text for local indeterminate phases now distinguishes Buffering / Compressing / Extracting / Preparing (seven languages) instead of showing a single "Buffering" label.
- **编辑器语法着色扩展**：新增 meta（markdown 标点/预处理行/diff 头）、inserted/deleted（diff 行）配色，宏与内建（Rust `println!`、Python `print`、shell 内建）走函数色，shell 变量/properties 键等定义名显式给色——暗色主题下不再出现「几乎看不见、像被注释掉」的行。
  **Richer editor syntax colors.** New meta (markdown punctuation/preprocessor lines/diff headers) and inserted/deleted (diff lines) palettes; macros and builtins (Rust `println!`, Python `print`, shell builtins) take the function color and definition names (shell variables, properties keys) get explicit colors — no more near-invisible "looks commented out" lines on dark themes.

## [0.7.26-beta.3] — 2026-12-30

预发版：SFTP sudo 会话级持久特权 shell（每会话认证一次）· 分屏补全与交互增强 · 本地 PowerShell→WSL 历史回填追加修复（#378）。

Beta release: session-scoped persistent privileged sudo shell for SFTP · split-pane completion & interaction enhancements · fix for history fill-back appending inside nested POSIX shells (#378).

### 新功能与增强

- **SFTP sudo 会话级持久特权 shell**：插件内部 sudo 车道（SFTP sudo 文件族、sudo 上传/下载的远端步骤、解压 sudo 探测、Docker 面板 sudo 重采）改走会话级持久特权 shell——每会话认证一次，后续命令零重复认证。命令以 `<key> <tag>` 行写入、`__DBX_ACK__`/`__DBX_DONE__ <tag> <rc>` 成帧，每条命令独立子 shell 并挂 `</dev/null`；`stty -icanon` 解除规范模式 4095 字节行上限（1.1 MB 写入实测逐字节一致）。失败语义：特权 shell 在 ACK 前丢失自动重建并重跑一次，ACK 后丢失报「result is unknown」不盲目重跑；会话关闭即回收，不留远端进程。工作台 `ssh/exec`（含 sudo:true）与 MCP `ssh_exec_sudo` 保持一条命令一次 exec 不变。
  **Session-scoped persistent privileged shell for sudo lanes.** The plugin-internal sudo lanes (SFTP sudo file family, remote steps of sudo upload/download, extract sudo probing, Docker panel sudo re-sampling) now ride a session-scoped persistent privileged shell — one authentication per session, none repeated afterwards. Commands are framed via a `<key> <tag>` line and `__DBX_ACK__` / `__DBX_DONE__ <tag> <rc>` markers, each running in its own subshell with `</dev/null`; `stty -icanon` lifts the canonical-mode 4095-byte line limit (verified byte-for-byte on a 1.1 MB write). Failure semantics: a shell lost before ACK is rebuilt and the command rerun once; a loss after ACK reports "result is unknown" instead of blindly rerunning; closing the session reclaims everything, leaving no remote processes. Workbench `ssh/exec` (including `sudo: true`) and MCP `ssh_exec_sudo` keep one exec per command.
- **sudo 认证探测与快速失败**：登录用户已是 root 直通不加 sudo；`sudo -n` 免密直接走免密车道（sudoers PASSWD 例外自动换道 Quick Sudo 重跑）；其余才由 Quick Sudo 应答（设置更新后自动重探）。sudo 命令行携带随机启动标记：标记之前是认证阶段，受阻 10s/30s 即以 `sudo authentication stalled` 快速失败并点名受阻因子，不再等满 60s 误报「命令可能仍在运行」；标记之后只属于命令本体——输出里的伪提示词永不被应答，密码形提问按位置分辨（密码已付后再见密码形提问判为 OTP 追问）。
  **Sudo authentication probing and fast-fail.** Root users pass through without sudo; passwordless `sudo -n` takes the passwordless lane (a sudoers PASSWD exception automatically switches to a Quick Sudo rerun); everything else is answered by Quick Sudo (re-probed automatically when its settings change). Sudo command lines carry a random start marker: stalls in the authentication phase before the marker fail fast after 10s/30s as `sudo authentication stalled` naming the blocking factor, instead of burning the full 60s and falsely reporting the command may still be running; output past the marker belongs to the command only — fake prompts there are never answered, and a password-shaped prompt after the password was already paid is treated as an OTP follow-up.
- **分屏窗格补全与建议**：激活窗格接入命令历史/快捷命令建议与结构化补全浮层（↑↓ 选择、Tab/Enter/Esc 与手动补全热键），行缓冲、回显锚点与信任恢复同步；切换/关闭/重连窗格自动复位浮层。
  **Split-pane completion & suggestions.** The active pane now gets command history / quick command suggestions and the structured completion overlay (↑↓ to pick, Tab/Enter/Esc plus manual completion hotkeys), with line buffer, echo anchor and trust restore kept in sync; switching, closing or reconnecting a pane resets the overlay.
- **分屏交互增强**：新增分屏快捷命令与模板菜单、布局与广播输入增强；支持断线重连、标题重命名、最大化与拖拽互换；分屏选择器展示已保存的 SSH 连接（含未打开的），点击可新开独立会话。
  **Split-pane interaction.** Quick commands and template menus per pane, layout and broadcast-input enhancements, reconnect on drop, title rename, maximize and drag-swap; the pane picker lists saved SSH connections (including ones not currently open) and opens a fresh independent session on click.
- **分屏落屏性能与稳健性**：帧路由改为 sessionId 索引 O(1)，落屏走 rAF 合批并把相邻数据帧合并为单次 `terminal.write`；帧序号 hi/lo 双 u32 拼回避免 BigInt 分配；pending 帧加 4 MiB 上限，条数/字节超限丢最旧并推进序号，后续帧仍能落屏（原实现清空队列会永久卡在缺口）。
  **Split-pane rendering performance & robustness.** Frame routing is an O(1) sessionId index; painting batches via rAF and merges adjacent data frames into a single `terminal.write`; sequence numbers reassemble from two u32 halves without BigInt allocations; the pending queue gains a 4 MiB cap that drops the oldest and advances the sequence on overflow so later frames still land (the old clear-on-overflow stuck the pane at the gap forever).

### 修复（beta.3）

- **本地 PowerShell/cmd 会话进入 WSL/bash 后历史回填追加（#378）**：整行替换（历史面板回填/建议填充）的清行字节按会话启动的 shell 程序兜底选中 PSReadLine 分支（Ctrl+Home/End），而 readline 不绑定该序列——回填文本追加拼接成一行（表现为 `exitwslwsll` 式粘连）。提示符采样新增 POSIX 形态（bash 默认 `\u@\h:\w`、`[user@host dir]`、`➜`/`❯`、python `>>>`），命中即改走 readline 的 Ctrl+U 清行；未命中保持原行为，深度定制提示符的覆盖后续跟进。
  **History fill-back appended lines inside nested POSIX shells (#378).** Whole-line replacement (history panel fill-back / suggestion fill) picked its erase keys from the session's launching shell program, landing on the PSReadLine branch (Ctrl+Home/End) which readline does not bind — the erase became a no-op and filled text appended to the line (`exitwslwsll`-style concatenation). The prompt sampler now also recognizes POSIX prompt shapes (bash default `\u@\h:\w`, `[user@host dir]`, `➜`/`❯`, python `>>>`) and switches to readline's Ctrl+U erase on a hit; a miss keeps the previous behavior, with deeply customized prompts to be covered later.
- **分屏断开联动、独立解码器与并发替换泄漏**：修复分屏窗格的断开联动与独立解码器，及并发替换泄漏。
  **Split-pane disconnect, decoder and concurrent-replacement leak.** Fixed disconnect propagation, per-pane decoders, and a concurrent replacement leak in split panes.
- **分屏非 UTF-8 输入编码与文件拖放误发**：修复分屏窗格非 UTF-8 输入编码；修复向分屏拖放文件误发主连接；修复快捷键边界问题。
  **Split-pane non-UTF-8 input encoding & drag-drop misrouting.** Fixed non-UTF-8 input encoding in split panes, file drops onto a pane mistakenly hitting the main connection, and hotkey edge cases.
- **同会话双挂白屏**：分屏选择器过滤已绑定到其他窗格的会话，防止同一会话挂到两个窗格导致第二窗格白屏。
  **White pane when one session binds twice.** The pane picker now filters sessions already bound to another pane, preventing the second pane from rendering blank.

## [0.7.26-beta.2] — 2026-12-29

预发版：SSH 终端字符编码支持（UTF-8 / GBK / GB18030，#374）。

Beta release: terminal character encoding for SSH sessions (UTF-8 / GBK / GB18030, #374).

### 新功能与增强

- **连接级终端编码（#374）**：连接表单「高级选项」新增「终端编码」（默认 `UTF-8`，可选 `GBK` / `GB18030`），面向系统 locale 或日志为中文传统编码的存量服务器：终端输出流按所选编码解码后进 xterm 渲染，键入与粘贴的非 ASCII 文本按所选编码回传远端 PTY，双向乱码一次配平。架构上 `ssh/terminal/out` 通道保持原始 PTY 字节——ZMODEM/TRZSZ 带内文件传输与后端传输检测依赖 8-bit 透明——解码在前端渲染边界流式完成（跨 chunk 截断序列由解码器 carry 承接）；浏览器没有 GBK 编码器，输入方向经 sidecar 新增的 `ssh/terminal/encodeText` 纯转换 RPC（encoding_rs），纯 ASCII 键入直走原有快路径（GBK ASCII 兼容，延迟零变化），连续 IME 上屏按序入队，ZMODEM/TRZSZ 传输期间输入走传输专用路径不经编码。已知边界：自动应答（expect 触发 / 自动 sudo）与录制仍按 UTF-8 字节识别——ASCII 提示词（`Password:`）不受影响，中文提示词识别降级。
  **Connection-level terminal encoding (#374).** The connection form's advanced options gain "Terminal encoding" (default `UTF-8`, plus `GBK` / `GB18030`) for legacy servers whose locale or logs use traditional Chinese encodings: the output stream is decoded with the chosen encoding before xterm renders it, and typed/pasted non-ASCII input is encoded back to the remote PTY — garbled text fixed in both directions. The `ssh/terminal/out` channel keeps raw PTY bytes (in-band ZMODEM/TRZSZ transfers and backend transfer detection rely on 8-bit transparency); decoding happens at the frontend render boundary as a streaming decoder (chunk-split sequences ride the decoder carry). Browsers ship no GBK encoder, so the input direction goes through a new pure conversion RPC `ssh/terminal/encodeText` on the sidecar (encoding_rs): pure-ASCII typing stays on the fast path (GBK is ASCII-compatible, zero added latency), consecutive IME commits queue in order, and ZMODEM/TRZSZ transfer input rides the dedicated transfer path untouched. Known edge: auto-reply observers (expect triggers / auto sudo) and recordings still read raw bytes as UTF-8 — ASCII prompts (`Password:`) are unaffected; CJK prompt detection degrades.
- **会话内右键切换编码（#374）**：终端右键菜单新增「终端编码」子菜单（UTF-8 / GBK / GB18030，当前项打勾），临时切换当前工作台的解码与输入编码——偶发查看 GBK 输出不必改连接配置；连接切换自动复位回表单值，已渲染内容不重绘（Xshell 同款惯例）。
  **In-session encoding switch (#374).** The terminal context menu gains a "Terminal encoding" submenu (UTF-8 / GBK / GB18030, current entry checked) that temporarily switches the workbench's decode and input encoding — handy for peeking at GBK output without editing the connection. Switching connections resets to the form value; already-rendered content is not redrawn (same convention as Xshell).
- **SFTP 文件名编码扩展 GBK / GB18030（#374）**：文件名编码偏好（设置 → 传输的全局选项 + 连接级覆盖）新增 `GBK` / `GB18030` 两档——全 GBK 环境下含中文名的远端文件列表显示、上传/下载/改名/删除等 24 个字节保真入口全量生效（传输车道判定从 latin-1 专属泛化为「任意固定编码」，wire `%XX` 转义闭环不变）；GBK 编不出的字符按 WHATWG 规则落数字字符引用，解码不可还原的字节名保留 `lossy` 提示徽标。
  **SFTP name encoding gains GBK / GB18030 (#374).** The file name encoding preference (global in Settings → Transfer and per-connection) adds `GBK` / `GB18030`: listings with Chinese names on all-GBK servers display correctly, and all 24 byte-faithful entries (upload/download/rename/delete and the rest) take effect (the transfer lane predicate generalizes from latin-1-only to "any fixed encoding", with the wire `%XX` escape loop unchanged); characters GBK cannot map fall back to numeric character references per WHATWG, and undecodable byte names keep the `lossy` badge.

### 验证

- 后端 `cargo clippy -D warnings` + `cargo test` 1842 用例、前端 `vue-tsc` + vitest 3667 用例、`pnpm run build`、连接表单契约（626 组合 + 七语）、结构白名单 `--check`、`validate_repo.py` 全过；真容器冒烟 `smoke_fs_test.py` 125/0/0（新增 #374 组：encodeText 纯转换 + GBK 偏好白名单 + GBK 裸包建目录/列表/写读往返）、`smoke_test.py`、`smoke_mcp.py` 全绿。附带修复 #373 清扫回归钉的随机失败（`ForwardRegistry` 为 HashMap，遍历顺序随进程种子变化，断言改顺序无关；该钉自合入起约一半进程必挂，Windows CI 稳定命中）。

## [0.7.26-beta.1] — 2026-12-29

预发版：SSH 会话失效后端口映射僵尸修复（#373）。

Beta release: zombie port mappings after a dead SSH session (#373).

### 修复

- **SSH 会话失效后端口映射随会话清理（#373）**：运行中的本地端口映射（`-L`）在 SSH 会话网络断开或远端 shell 退出后仍显示「运行中」，新连接立即读到 EOF（sidecar 报 `Channel send error`，channel-debug.log 记 `REFUSED reason=open-failed`），且必须手动停启才能恢复。根因是会话自发结束不走 `close_session`：终端读循环的断开收尾移除了会话本身，却没有 teardown 会话绑定的映射——监听任务持着死句柄继续接受连接，状态永远停在 `active`，还挡住重连后「自动启用已保存映射」（命中冲突预检与运行态判定）。现在读循环收尾与 `close_session` 同序清理（监听口随 abort 释放、状态广播 `stopped`、registry 摘除），重连成功后已保存映射按既有自动启用逻辑用新会话重建；不经 `ssh/session/close` 的会话结束（含远端 shell 正常退出）一并覆盖。
  **Port mappings die with a dead SSH session (#373).** A running local mapping (`-L`) kept showing "running" after the SSH session dropped (network loss or remote shell exit); new connections opened and immediately hit EOF (`Channel send error` in sidecar stderr, `REFUSED reason=open-failed` in channel-debug.log), and the mapping only recovered after a manual stop/start. The root cause: a spontaneous session end never goes through `close_session` — the terminal read loop's disconnect finalization removed the session itself but never tore down session-scoped mappings, so the accept task kept serving connections on the dead handle with state stuck at `active`, which also blocked the post-reconnect auto-start of saved mappings (via the conflict pre-check and the running-state match). The read-loop finalization now sweeps session forwards in the same order as `close_session` (listen port released with the abort, state broadcast as `stopped`, registry row removed), so after a reconnect the saved mappings re-establish on the new session through the existing auto-start flow; session endings that bypass `ssh/session/close`, including a clean remote shell exit, are covered as well.

### 验证

- 新增容器冒烟用例（`scripts/smoke_forward_test.py` 自发死亡场景，已纳入 CI ssh-smoke）红绿双向实证：pre-fix 二进制复现僵尸行、post-fix 行移除且端口释放；新增单元钉 `ssh/forward_teardown_tests.rs`（清扫范围、幂等、端口释放）。前端 `vue-tsc` + vitest 3656 用例、`pnpm run build`、后端 `cargo clippy -D warnings` + `cargo test`、`validate_repo.py`、结构白名单 `--check` 全过。
## [0.7.25] — 2026-12-25

正式版，汇总 0.7.24-beta.1 与 0.7.25-beta.1：同一工作台跨会话分屏（布局图格选布局 · 田字平铺 · 存活会话镜像填充，#369）· 快速命令导出（#371）· 上传任务卡落点路径显示（#370）· sz 下载单次定位回归加固（#350）。

Stable release rolling up 0.7.24-beta.1 and 0.7.25-beta.1: cross-session split panes within one workbench (layout thumbnails, 田 tiling, live-session mirror fill, #369), quick command export (#371), upload task-card landing path (#370), and a single-reveal regression guard for sz downloads (#350).

### 新功能与增强

- **工具条分屏菜单（布局图示，beta.1）**：分屏入口在「服务器监控」图标旁，点击弹出的面板不再让用户选数字，而是一片 5 列 × 4 行的小方格矩阵；鼠标滑到哪一格，就从左上角到该格铺出矩形选区（阴影高亮），矩形本身即分屏预览——列×行＝布局，格子数＝含主窗格在内的窗格总数（主窗格占掉左上角一格，所以选 2 格就是「主 + 1 个新窗格」），下方同步显示「N × M · 共几个窗格」，点击即按该矩形摆出 总数 - 1 个空窗格（超过剩余配额时截断并提示）；单行 / 单列矩形沿用贴边分屏（宽＝右侧列、高＝底部横排），多行多列的矩形则铺满整个终端区：主窗格占左上角一格，空窗格行主序填满其余格子，2×2 就是标准「田」字，提示行写出格数与「并排 / 堆叠」，不再让人靠猜。悬停选区收在独立组件 `SplitLayoutPicker` 里，矩阵滑动只重渲染那 20 个格子，不再牵动整棵工作台模板。空窗格标题显示「终端 N」，点窗格里的「选择会话」或右键窗格标题即可填进去（空窗格填充 / 已绑定窗格替换）。已绑定窗格替换时，旧会话若由本工作台创建则随替换关闭，镜像会话只本地摘除。面板另有「挂载其他会话」（先补一格再挑会话）与「显示 / 隐藏分屏窗格」，右键同一个工具条按钮也能打开。窗格总数仍受分屏组上限约束（含主窗格 20 个），达到上限时给出可见提示而不是静默失败。
  **Toolbar split menu with layout thumbnails (beta.1).** The split entry sits next to the server-monitor icon; instead of picking a number, the panel now shows a 5-column by 4-row matrix of small cells. Hovering a cell lays a rectangular selection from the top-left corner to that cell (shadow highlight); the rectangle itself is the split preview: columns by rows give the layout and the cell count is the total pane count including the main pane (the main pane occupies the top-left cell, so 2 cells means main + 1 new pane), echoed underneath as "N × M · panes", and clicking lays out that total minus one empty panes (truncated with a notice when it exceeds the remaining quota). Single-row or single-column rectangles keep the edge split (wide = right column, tall = bottom band); multi-row or multi-column rectangles instead cover the whole terminal area, with the main pane in the top-left cell and the empty panes filling the remaining cells in row-major order, so 2×2 gives the classic 田 tile. The hint line spells out the cell count plus "side by side" or "stacked" so the mapping needs no guessing. The hover selection lives in a dedicated `SplitLayoutPicker` component, so sweeping the matrix only re-renders those 20 cells instead of the whole workbench template. An empty pane is titled "Terminal N"; clicking its "Pick session" button or right-clicking its header fills it, either into an empty pane or by replacing the session already bound to that pane. Replacing closes the previous session when this workbench created it and only detaches a mirrored one. The panel also carries "Mount session" (add a placeholder, then pick) and a show/hide toggle, and right-clicking the same toolbar button opens it too. The group cap (20 panes including the main one) still applies, with a visible notice instead of a silent no-op.
- **会话选择器只列存活会话（beta.1，#369 review）**：选择器不提供「保存的连接」一键拨号入口——连接多选/批量打开与分屏编排归宿主（#327 结论），且宿主桥对 `host.listConnections` 只回脱敏 id/name、插件拿不到凭据，直拨路径连不通或退化为要求重输凭据；镜像挂载只认其他连接 / 其他标签页的存活会话，需要新连接时先在宿主开标签页再镜像。选择器为空时提示先打开其他连接。
  **The session picker lists live sessions only (beta.1, #369 review).** The picker no longer offers one-click dialing of saved connections: connection multi-select/batch-open and split orchestration belong to the host (#327), and the host bridge only returns sanitized id/name pairs from `host.listConnections` — the plugin never sees credentials, so direct dialing either cannot work or would degrade into re-entering them. Mirroring only lists live sessions from other connections and tabs; to fill a pane with a new connection, open its tab in the host first. The picker explains this when the list is empty.
- **终端右键定向分屏（beta.1）**：终端右键菜单在原有「快速分屏」之外新增「左右分屏」与「上下分屏」——先按所选方向切换布局，再自动补一格并打开会话选择器，挑中的存活会话直接填进新窗格，不需要先点工具条。窗格标题右键等价于「为该窗格挑会话」（空窗格填充 / 已绑定窗格替换），窗格标题的提示文案随之说明该手势。
  **Directional split from the terminal context menu (beta.1).** Alongside the existing "quick split" entry, the terminal context menu now offers "Split left/right" and "Split top/bottom": the layout switches to the chosen direction, one placeholder pane is added, and the session picker opens so the chosen live session lands in that new pane without touching the toolbar first. Right-clicking a pane header is the equivalent "pick a session for this pane" gesture (fill an empty pane, replace a bound one), and the pane header tooltip now says so.
- **快速命令导出（0.7.24-beta.1，#371）**：设置 → 终端 → 快速命令的管理视图新增「导出」（导入旁，空清单禁用）——把现有快速命令集合序列化为导入可回读的 JSON 文件（`[{name, command}]` 通用数组格式），经宿主保存通道落盘（沙箱内不弹浏览器下载），导入的去重/上限策略对导出文件照常生效
  **Quick command export (0.7.24-beta.1, #371).** The quick commands manager (Settings → Terminal) gains an "Export" action next to Import (disabled when the list is empty) — it serializes the current command set into the same JSON shape the importer reads back (`[{name, command}]`) and saves it through the host save channel (no browser download inside the sandbox). Import's dedup/limit policies apply to exported files as usual.

### 改进

- **上传任务卡显示落点路径（0.7.24-beta.1，#370）**：上传开始后任务卡直接显示完整远端落点路径——同名让位改名（默认策略）后能立刻看到文件落在哪个目录、叫什么名字，不再需要猜
  **Upload task cards show the landing path (0.7.24-beta.1, #370).** Upload task cards now display the full remote destination path as soon as the transfer starts — after a same-name rename (the default collision policy) you can immediately see which directory the file landed in and under which name.

### 修复

- **空窗格不再向后端打空会话 RPC（beta.1）**：`state: "empty"` 的占位窗格在关闭、随分屏栏一起销毁、替换绑定时都不会再调用 `ssh/session/close`（此前会给空 `sessionId` 发请求）；终端输出帧路由对空 `sessionId` 直接早退，避免空窗格在填充前误匹配到别人的帧。
  **Empty panes no longer send session RPCs (beta.1).** Placeholder panes in the `state: "empty"` state no longer call `ssh/session/close` when closed, disposed with the split bar, or rebound (previously an empty `sessionId` was still sent); terminal frame routing short-circuits on an empty `sessionId` so a placeholder cannot mis-route another session's frames.
- **镜像/回放首帧不再丢失（beta.1，#369 review）**：窗格绑定会话后立即发起回放，但 xterm 实例要等 `SplitTerminalPane` 的 `sessionId` watch 走完 `nextTick` 才挂好——挂载前到达的回放/广播帧在「写入时实例还不存在」的分支被静默丢弃，挂载后首屏内容缺失甚至白屏。现在帧路由在实例未挂载时只入 `pending` 队列不落盘，`mountPane` 建好实例后按序补写（序号去重语义不变），单测钉住「挂载前攒帧、挂载后补写」的时序。
  **Mirrored/replayed first frames are no longer lost (beta.1, #369 review).** Pane binding starts the replay immediately, but the xterm instance only exists after `SplitTerminalPane`'s `sessionId` watch completes its `nextTick`; frames arriving in that window hit the "no terminal to write to" branch and were silently dropped, leaving the first screen missing or blank after mount. Frame routing now parks frames in the `pending` queue while the instance is absent and `mountPane` flushes them in order once the terminal exists (sequence dedup semantics unchanged), with a unit test pinning the buffer-then-flush timing.

### 验证

- 前端 `vue-tsc`、vitest 3656 用例（含「挂载前攒帧、挂载后补写」时序锚点与 sz 整场会话 reveal 单次回归）、`pnpm run build`、`validate_repo.py`、结构白名单 `--check` 通过；beta.1 发布管线五平台构建全绿。本次正式版发布管线跑过 validate 与五平台构建。

## [0.7.25-beta.1] — 2026-12-25

预发布：同一工作台跨会话分屏——布局图格选布局 · 田字形平铺 · 存活会话镜像填充（#369）。
Pre-release: cross-session split panes within one workbench — layout thumbnails, 田 tiling, live-session mirror fill (#369).

### 新功能与增强

- **工具条分屏菜单（布局图示）**：分屏入口在「服务器监控」图标旁，点击弹出的面板不再让用户选数字，而是一片 5 列 × 4 行的小方格矩阵；鼠标滑到哪一格，就从左上角到该格铺出矩形选区（阴影高亮），矩形本身即分屏预览——列×行＝布局，格子数＝含主窗格在内的窗格总数（主窗格占掉左上角一格，所以选 2 格就是「主 + 1 个新窗格」），下方同步显示「N × M · 共几个窗格」，点击即按该矩形摆出 总数 - 1 个空窗格（超过剩余配额时截断并提示）；单行 / 单列矩形沿用贴边分屏（宽＝右侧列、高＝底部横排），多行多列的矩形则铺满整个终端区：主窗格占左上角一格，空窗格行主序填满其余格子，2×2 就是标准「田」字，提示行写出格数与「并排 / 堆叠」，不再让人靠猜。悬停选区收在独立组件 `SplitLayoutPicker` 里，矩阵滑动只重渲染那 20 个格子，不再牵动整棵工作台模板。空窗格标题显示「终端 N」，点窗格里的「选择会话」或右键窗格标题即可填进去（空窗格填充 / 已绑定窗格替换）。已绑定窗格替换时，旧会话若由本工作台创建则随替换关闭，镜像会话只本地摘除。面板另有「挂载其他会话」（先补一格再挑会话）与「显示 / 隐藏分屏窗格」，右键同一个工具条按钮也能打开。窗格总数仍受分屏组上限约束（含主窗格 20 个），达到上限时给出可见提示而不是静默失败。
  **Toolbar split menu with layout thumbnails.** The split entry sits next to the server-monitor icon; instead of picking a number, the panel now shows a 5-column by 4-row matrix of small cells. Hovering a cell lays a rectangular selection from the top-left corner to that cell (shadow highlight); the rectangle itself is the split preview: columns by rows give the layout and the cell count is the total pane count including the main pane (the main pane occupies the top-left cell, so 2 cells means main + 1 new pane), echoed underneath as "N × M · panes", and clicking lays out that total minus one empty panes (truncated with a notice when it exceeds the remaining quota). Single-row or single-column rectangles keep the edge split (wide = right column, tall = bottom band); multi-row or multi-column rectangles instead cover the whole terminal area, with the main pane in the top-left cell and the empty panes filling the remaining cells in row-major order, so 2×2 gives the classic 田 tile. The hint line spells out the cell count plus "side by side" or "stacked" so the mapping needs no guessing. The hover selection lives in a dedicated `SplitLayoutPicker` component, so sweeping the matrix only re-renders those 20 cells instead of the whole workbench template. An empty pane is titled "Terminal N"; clicking its "Pick session" button or right-clicking its header fills it, either into an empty pane or by replacing the session already bound to that pane. Replacing closes the previous session when this workbench created it and only detaches a mirrored one. The panel also carries "Mount session" (add a placeholder, then pick) and a show/hide toggle, and right-clicking the same toolbar button opens it too. The group cap (20 panes including the main one) still applies, with a visible notice instead of a silent no-op.
- **会话选择器只列存活会话（#369 review）**：选择器不提供「保存的连接」一键拨号入口——连接多选/批量打开与分屏编排归宿主（#327 结论），且宿主桥对 `host.listConnections` 只回脱敏 id/name、插件拿不到凭据，直拨路径连不通或退化为要求重输凭据；镜像挂载只认其他连接 / 其他标签页的存活会话，需要新连接时先在宿主开标签页再镜像。选择器为空时提示先打开其他连接。
  **The session picker lists live sessions only (#369 review).** The picker no longer offers one-click dialing of saved connections: connection multi-select/batch-open and split orchestration belong to the host (#327), and the host bridge only returns sanitized id/name pairs from `host.listConnections` — the plugin never sees credentials, so direct dialing either cannot work or would degrade into re-entering them. Mirroring only lists live sessions from other connections and tabs; to fill a pane with a new connection, open its tab in the host first. The picker explains this when the list is empty.
- **终端右键定向分屏**：终端右键菜单在原有「快速分屏」之外新增「左右分屏」与「上下分屏」——先按所选方向切换布局，再自动补一格并打开会话选择器，挑中的存活会话直接填进新窗格，不需要先点工具条。窗格标题右键等价于「为该窗格挑会话」（空窗格填充 / 已绑定窗格替换），窗格标题的提示文案随之说明该手势。
  **Directional split from the terminal context menu.** Alongside the existing "quick split" entry, the terminal context menu now offers "Split left/right" and "Split top/bottom": the layout switches to the chosen direction, one placeholder pane is added, and the session picker opens so the chosen live session lands in that new pane without touching the toolbar first. Right-clicking a pane header is the equivalent "pick a session for this pane" gesture (fill an empty pane, replace a bound one), and the pane header tooltip now says so.

### 修复

- **空窗格不再向后端打空会话 RPC**：`state: "empty"` 的占位窗格在关闭、随分屏栏一起销毁、替换绑定时都不会再调用 `ssh/session/close`（此前会给空 `sessionId` 发请求）；终端输出帧路由对空 `sessionId` 直接早退，避免空窗格在填充前误匹配到别人的帧。
  **Empty panes no longer send session RPCs.** Placeholder panes in the `state: "empty"` state no longer call `ssh/session/close` when closed, disposed with the split bar, or rebound (previously an empty `sessionId` was still sent); terminal frame routing short-circuits on an empty `sessionId` so a placeholder cannot mis-route another session's frames.
- **镜像/回放首帧不再丢失（#369 review）**：窗格绑定会话后立即发起回放，但 xterm 实例要等 `SplitTerminalPane` 的 `sessionId` watch 走完 `nextTick` 才挂好——挂载前到达的回放/广播帧在「写入时实例还不存在」的分支被静默丢弃，挂载后首屏内容缺失甚至白屏。现在帧路由在实例未挂载时只入 `pending` 队列不落盘，`mountPane` 建好实例后按序补写（序号去重语义不变），单测钉住「挂载前攒帧、挂载后补写」的时序。
  **Mirrored/replayed first frames are no longer lost (#369 review).** Pane binding starts the replay immediately, but the xterm instance only exists after `SplitTerminalPane`'s `sessionId` watch completes its `nextTick`; frames arriving in that window hit the "no terminal to write to" branch and were silently dropped, leaving the first screen missing or blank after mount. Frame routing now parks frames in the `pending` queue while the instance is absent and `mountPane` flushes them in order once the terminal exists (sequence dedup semantics unchanged), with a unit test pinning the buffer-then-flush timing.

## [0.7.24-beta.1] — 2026-12-24

预发布：快速命令导出 · 上传任务卡落点路径显示（#371、#370），sz 下载单次定位回归测试（#350）。
Pre-release: quick command export · upload task-card landing path (#371, #370), single-reveal regression test for sz downloads (#350).

### 新功能与增强

- **快速命令导出（#371）**：设置 → 终端 → 快速命令的管理视图新增「导出」（导入旁，空清单禁用）——把现有快速命令集合序列化为导入可回读的 JSON 文件（`[{name, command}]` 通用数组格式），经宿主保存通道落盘（沙箱内不弹浏览器下载），导入的去重/上限策略对导出文件照常生效
  **Quick command export (#371).** The quick commands manager (Settings → Terminal) gains an "Export" action next to Import (disabled when the list is empty) — it serializes the current command set into the same JSON shape the importer reads back (`[{name, command}]`) and saves it through the host save channel (no browser download inside the sandbox). Import's dedup/limit policies apply to exported files as usual.

### 改进

- **上传任务卡显示落点路径（#370）**：上传开始后任务卡直接显示完整远端落点路径——同名让位改名（默认策略）后能立刻看到文件落在哪个目录、叫什么名字，不再需要猜
  **Upload task cards show the landing path (#370).** Upload task cards now display the full remote destination path as soon as the transfer starts — after a same-name rename (the default collision policy) you can immediately see which directory the file landed in and under which name.

## [0.7.23] — 2026-12-20

正式版，汇总 beta.1：sz/ZMODEM 大文件下载修复（适配宿主插件桥 2 MiB 上限）· Windows CI 回归作业编译修复。

Stable release rolling up beta.1: the sz/ZMODEM large-download fix (fitting the host plugin bridge's 2 MiB cap) and a compile fix for the Windows CI regression job.

### 修复（beta.1）

- **sz/ZMODEM 大文件下载报 "Plugin bridge request is too large"（#361）**：宿主插件桥对插件所有请求的 params JSON 有 2 MiB 上限（报错即宿主原文），0.7.22 的分块落盘按 8 MiB 假设设计——每片 2 MiB 原始字节 base64 后约 2.67 MB，实机宿主上第一片即被拒绝，大文件 sz/tsz 必然失败。现在单次落盘与分片阈值都降为 1 MiB（base64 后约 1.33 MB，留足余量），sz 与 trzsz 共用的落盘通道一并修复，并新增 2 MiB 预算回归单测防再犯
  **sz/ZMODEM large downloads failing with "Plugin bridge request is too large" (#361).** The host plugin bridge caps every request's JSON params at 2 MiB (the error text is verbatim from the host), while the 0.7.22 chunked save was sized against an 8 MiB assumption — each 2 MiB raw chunk is about 2.67 MB once base64-encoded, so the very first chunk was rejected on the real host and large sz/tsz saves always failed. Both the single-shot threshold and the chunk size are now 1 MiB (about 1.33 MB base64, comfortable margin), fixing the shared save channel for sz and trzsz alike, with a new regression unit test pinning the 2 MiB budget.
- **Windows CI 回归作业编译失败**：GPU collector 的 deadline 实测用例依赖 POSIX `sh` 与 `std::os::unix`，此前未按平台门控，Windows 作业在 `cargo test` 编译期即失败。现按仓库既有惯例对模块加 `#[cfg(unix)]` 门控；不影响任何平台产物
  **Windows CI regression job failing to compile.** The GPU collector's real-deadline tests depend on POSIX `sh` and `std::os::unix` but were not platform-gated, so the Windows job failed at `cargo test` compile time. The module is now `#[cfg(unix)]`-gated following the existing repo idiom; no shipped artifacts are affected.

### 验证

- 前端 `vue-tsc`、356 文件 / 3624 用例通过；后端 1830 用例通过（0 failed / 1 ignored）；`validate_manifests.py --tag`、`cargo metadata --locked` 通过。beta.1 发布管线五平台构建全绿；本次正式版发布管线跑过 validate 与五平台构建。

## [0.7.23-beta.1] — 2026-12-19

预发布：修复 sz/ZMODEM 大文件下载在实机宿主上报 "Plugin bridge request is too large" 的问题（#361 复发），并把 GPU deadline 测试按平台门控修复 Windows CI。

Pre-release: fixes large sz/ZMODEM downloads failing with "Plugin bridge request is too large" on the real host bridge (#361 recurrence), and gates the GPU deadline tests to unix to repair the Windows CI job.

### 修复

- **sz/ZMODEM 大文件下载报 "Plugin bridge request is too large"（#361）**：宿主插件桥对插件所有请求的 params JSON 有 2 MiB 上限（报错即宿主原文），0.7.22 的分块落盘按 8 MiB 假设设计——每片 2 MiB 原始字节 base64 后约 2.67 MB，实机宿主上第一片即被拒绝，大文件 sz/tsz 必然失败。现在单次落盘与分片阈值都降为 1 MiB（base64 后约 1.33 MB，留足余量），sz 与 trzsz 共用的落盘通道一并修复，并新增 2 MiB 预算回归单测防再犯
  **sz/ZMODEM large downloads failing with "Plugin bridge request is too large" (#361).** The host plugin bridge caps every request's JSON params at 2 MiB (the error text is verbatim from the host), while the 0.7.22 chunked save was sized against an 8 MiB assumption — each 2 MiB raw chunk is about 2.67 MB once base64-encoded, so the very first chunk was rejected on the real host and large sz/tsz saves always failed. Both the single-shot threshold and the chunk size are now 1 MiB (about 1.33 MB base64, comfortable margin), fixing the shared save channel for sz and trzsz alike, with a new regression unit test pinning the 2 MiB budget.
- **Windows CI 回归作业编译失败**：GPU collector 的 deadline 实测用例依赖 POSIX `sh` 与 `std::os::unix`，此前未按平台门控，Windows 作业在 `cargo test` 编译期即失败。现按仓库既有惯例对模块加 `#[cfg(unix)]` 门控；不影响任何平台产物
  **Windows CI regression job failing to compile.** The GPU collector's real-deadline tests depend on POSIX `sh` and `std::os::unix` but were not platform-gated, so the Windows job failed at `cargo test` compile time. The module is now `#[cfg(unix)]`-gated following the existing repo idiom; no shipped artifacts are affected.

## [0.7.22] — 2026-12-16

正式版，汇总 beta.1～beta.4：SFTP 批量删除与文件夹分卡上传 · 万级大目录列举提速 · 国产加速卡监控 · 传输块提升至 1 MiB · 编辑器内置语法高亮与查找替换 · 命令历史加固 · 串口高速波特率 · 大文件下载与取消远端流修复。

Stable release rolling up beta.1–beta.4: one-RPC SFTP batch delete and per-folder upload cards, large-directory listing speedup, domestic accelerator monitoring, 1 MiB transfer chunks, built-in editor highlighting with find/replace, hardened command history, high-speed serial baud rates, plus fixes for large-file downloads and canceled remote streams.

### 新功能与增强

- **串口高速预设与自定义波特率（beta.1，#363）**：连接表单 `serial_baud` 保留既有下拉以 100% 兼容存量配置，补充 `460800` / `921600` / `1500000` / `2000000` 高速预设并新增「自定义」选项；选中自定义时展示条件必填数字框 `serial_baud_custom`（50–4000000 整数，七语同步）。工作台串口连接弹窗同步扩充高速预设并补齐 50–4000000 整数校验与错误提示。
  **High-speed presets and custom serial baud rates (beta.1, #363).** The connection form keeps `serial_baud` as a select for full backwards compatibility, adds `460800` / `921600` / `1500000` / `2000000` high-speed presets plus a "Custom" choice, and reveals a conditionally required numeric `serial_baud_custom` field (50–4000000 integer, localized in all seven languages). The workbench serial connect dialog mirrors the expanded presets and validates integer rates within 50–4000000 before connecting.
- **SFTP 万级大目录列举提速（beta.2，#365）**：`sftp/list` / `sudo/listDir` / `filesystem/list` 改走会话级裸包慢启动流水线 `READDIR`（窗口 2→4→8→16，替代逐个往返），超过 4 MiB 的响应自动按快照分页（`listingId` + `offset`）续取，绕开 8 MiB JSON 帧上限；5 万条目的目录从永久「加载中」降到约 0.9 s，小目录响应形状不变。老旧服务器兼容模式退回严格串行，通道不可用时自动回退原客户端
  **Large-directory SFTP listing (beta.2, #365).** Directory listings now use a session-level slow-start pipelined `READDIR` (window 2→4→8→16) instead of one round trip per batch, and responses over 4 MiB are paginated through an in-memory snapshot (`listingId` + `offset`) so they never hit the 8 MiB JSON frame limit. A 50,000-entry directory that used to stay on “loading” forever now lists in about 0.9 s; small directories keep the exact same response shape, compatibility mode stays strictly serial, and any channel failure falls back to the previous client.
- **国产加速卡监控（beta.2，#364）**：GPU 监控在 `nvidia-smi` 之外新增国产加速卡探测——`mthreads-gmi`、`hy-smi`、`cnmon`、`mx-smi`、`ixsmi`、`brsmi`、`efsmi`（表格 / CSV / KV / JSON / XML 多版式解析），未被 CLI 覆盖的厂商回退 Linux DRM sysfs + `lspci`；设备带厂商徽标，厂商工具未上报的指标降级为「–」而不是 0。单工具 2 s 限时、6 s 软截止、外层 10 s 硬顶，任一工具挂起都不会拖垮基础指标。国产卡的进程列表暂不采集，界面如实标注「未采集」
  **Domestic accelerator monitoring (beta.2, #364).** GPU monitoring now probes domestic accelerator CLIs (`mthreads-gmi`, `hy-smi`, `cnmon`, `mx-smi`, `ixsmi`, `brsmi`, `efsmi`; table, CSV, key-value, JSON and XML layouts) on top of `nvidia-smi`, falling back to Linux DRM sysfs plus `lspci` for vendors no CLI covers. Cards carry a vendor badge, missing counters degrade to a dash instead of a misleading 0, each tool is capped at 2 s under a 6 s soft deadline (10 s hard cap), and the process list is honestly reported as not collected for domestic cards.
- **SFTP 单 RPC 批量删除（beta.4）**：多选文件/目录删除新增 `sftp/deleteMany` / `sudo/removeMany`，归一化去重、祖先折叠（同时选中 `/a` 与 `/a/b` 只删 `/a`）后按 128 项分片，每片一次 `rm -rf --` / `rm -f --`，整单拒绝根路径 `/`；非递归遇到非空目录归入 `failed` 不连带递归，失败片逐项回退 SFTP 并先探测「已不存在视为已删」，latin-1 连接走裸包逐项字节保真，只读连接拒绝执行。前端按返回 `deleted` 本地对账（列表 / 侧栏树 / 选中集合即时摘除，不整页重列），`failed` 逐项提示。协议见 PROTOCOL「sftp/deleteMany」节
  **One-RPC SFTP batch delete (beta.4).** Multi-select delete now calls `sftp/deleteMany` / `sudo/removeMany`: paths are normalized, deduplicated and ancestor-folded, then sent in 128-entry chunks with one `rm -rf --` / `rm -f --` per chunk; a root `/` anywhere rejects the whole batch. Non-recursive deletes of non-empty directories are reported in `failed` without cascading, failed chunks fall back to per-item SFTP (treating already-missing paths as deleted), latin-1 sessions keep byte-exact raw-SFTP deletes, and read-only connections are refused. The frontend reconciles the returned `deleted` list locally across the directory list, sidebar tree and selection without a full reload and reports every `failed` entry.
- **文件夹上传按顶层分卡与逐项容错（beta.4）**：一批里的每个顶层文件夹各自一条流式 tar 上传任务卡（卡片显示文件夹名），散文件仍走逐文件车道；单个文件/会话内非致命失败计数继续、结束汇总成功与失败数，仅会话丢失、断连与鉴权失败等致命条件停止整批。同名文件夹复用冲突弹窗（覆盖=递归删除旧目录后上传、重命名=远端唯一名、取消=整根跳过）并支持「应用到本批」（文件夹与文件决策槽分开）；同批内重名自动让位为 `name (1).ext`，裸文件与远端同名冲突预检失败时失败关闭不静默覆盖
  **Per-folder upload cards and per-item fault tolerance (beta.4).** Each top-level folder in a batch now gets its own streaming-tar upload card labeled with the folder name while loose files keep the per-file lane. Ordinary per-file failures count and continue with a final uploaded/failed summary; only fatal conditions such as a lost session, disconnect or authentication failure stop the batch. Existing-folder conflicts reuse the duplicate prompt (overwrite deletes the old tree first, rename picks a remote-unique name, cancel skips the whole root) with an “apply to this batch” option kept separate for files and folders. In-batch duplicates are auto-renamed to `name (1).ext`, and duplicate pre-check failures for loose files fail closed instead of silently overwriting.
- **传输 IPC 块提升至 1 MiB（beta.4）**：数据面 `TRANSFER_CHUNK_SIZE` 从 256 KiB 提升到 1 MiB（仍走二进制通道帧，不经 JSON/base64；恰 1 MiB 接受、1 MiB + 1 字节拒绝），IPC 事件与二进制帧条数降为原来的 1/4；前端上传在途窗口从 8 片调整为 3 片（约 3 MiB），读块因子从 4 降为 1（单次读取仍为 1 MiB），进度节流保持 100 ms 不变；协议文档与 mock 通告同步为 1048576
  **Transfer IPC chunks raised to 1 MiB (beta.4).** The data-plane `TRANSFER_CHUNK_SIZE` rises from 256 KiB to 1 MiB while staying on binary channel frames (no JSON/base64) with exact 1 MiB accepted and 1 MiB + 1 byte rejected, cutting IPC events and binary frames to one quarter. The frontend upload in-flight window changes from 8 to 3 chunks (~3 MiB) and the read-piece factor from 4 to 1 (a single read is still 1 MiB), while progress throttling remains 100 ms; protocol docs and mock advertisements now report 1048576.
- **命令历史与远端导入加固（beta.4）**：↑ 召回后编辑（含重定向 `>`/`>>`、变量与字形提示符 `❯`/`➜` 等）时写入完整命令行，不再按提示符二次裁断；解析 zsh `EXTENDED_HISTORY` 与 bash `HISTTIMEFORMAT` 时间戳并入时间映射，面板在打开期间就地刷新（保持高亮项与输入行、空历史首次导入补一次回填）；`tail` 截断产生的首条半行与续行链丢弃，多连接并发的远端导入按各自作用域桶落盘不串；sudo 密码、OTP、`[y/N]`、选择/确认及 `> ` 提示行的应答不入史
  **Hardened command history and remote import (beta.4).** Editing a recalled history line (including redirects `>`/`>>`, variables and glyph prompts such as `❯`/`➜`) now records the complete command instead of re-cutting at a prompt delimiter. zsh `EXTENDED_HISTORY` and bash `HISTTIMEFORMAT` timestamps are merged into the time map, and an open panel refreshes in place while keeping the highlighted entry and input line (filling once when imported into an initially empty history). The partial first line and continuation chain from a truncated `tail` are dropped, concurrent remote imports stay in their own connection scope buckets, and answers to sudo credentials, OTP, `[y/N]`, selection/confirmation and `> ` prompts are never recorded.
- **编辑器内置高亮与查找替换（beta.4）**：SFTP 文本编辑器为 Shell、Nginx、Tcl、Makefile 提供内置语法模式（修正 `$#`、`${x#y}`、heredoc、`/*.conf`、Makefile recipe 等注释误判），其余语言仍按需加载 `@codemirror/language-data` 并在失败时降级纯文本；新增 Ctrl/Cmd+F 查找替换浮层（Ctrl/Cmd+H 展开替换、F3/Shift+F3 循环、Esc 关闭；只读预览隐藏替换入口且不可写文档），全部命中统一语义色高亮、当前命中额外描边，查找框聚焦时仍可见；新增 5 条查找替换文案七语齐备
  **Built-in editor highlighting and find/replace (beta.4).** The SFTP text editor gains built-in Shell, Nginx, Tcl and Makefile modes (fixing comment misdetection for `$#`, `${x#y}`, heredocs, `/*.conf` and Makefile recipes) while other languages stay lazily loaded through `@codemirror/language-data` with plain-text fallback. A Ctrl/Cmd+F find/replace overlay adds Ctrl/Cmd+H replace, F3/Shift+F3 cycling and Esc close; read-only previews hide replace and never mutate the document. All matches use a semantic highlight color with an extra outline on the active match, remaining visible while the find box is focused, with five new localized strings across all seven languages.
- **界面圆角跟随宿主令牌（beta.4）**：从宿主下发的 `--radius-md` 派生 `--radius-xs/sm/control/lg/panel/pill` 等圆角令牌，Docker 窗口/弹窗/资源列表/监控面板、命令建议与补全菜单、批量发送条、侧栏面板等固定 4/6/8/10 px 圆角改用令牌；宿主未下发令牌（旧宿主或 mock）时保持原 6 px 回退，胶囊与小徽标保持原样
  **UI radii follow host tokens (beta.4).** Radius tokens `--radius-xs/sm/control/lg/panel/pill` are derived from the host-provided `--radius-md`, replacing hard-coded 4/6/8/10 px radii across Docker windows/dialogs/resource lists/monitor panels, command suggestion and completion menus, batch-send bars and sidebar panels. Hosts without the token (older hosts or mocks) keep the existing 6 px fallback, and pills and tiny badges are unchanged.
- **SSH 通道台账诊断日志（beta.4）**：新增 `<plugin_data_dir>/channel-debug.log`（Unix 0600，256 KiB 轮转保留一代 `.1`），按连接记录通道 OPEN/CLOSE 及打开/关闭时刻、label、id 与在册计数，本地车道预算或远端拒绝时输出 `REFUSED` dump（含 lane 计数与通道年龄）；覆盖终端 PTY、shell 探测、主 SFTP、并行 SFTP 车道、exec/sudo/keepalive、Docker logs/terminal、监控、任务流/脚本上传与用户端口转发。热路径有界队列非阻塞入队，写失败忽略，队列满时丢弃计数并由写线程落 `DROPPED` 行；日志只含白名单消毒后的静态 label 与静态拒绝分类，不记录负载、命令、远端路径、连接名或主机名
  **SSH channel ledger diagnostic log (beta.4).** A new `<plugin_data_dir>/channel-debug.log` (Unix 0600, 256 KiB rotation keeping one `.1` generation) records per-connection channel OPEN/CLOSE events with timestamps, labels, ids and live counts, and dumps the live set on local lane-budget or remote channel refusals (including lane count and channel age). Coverage spans terminal PTY, shell probing, main and parallel SFTP lanes, exec/sudo/keepalive, Docker logs/terminal, monitoring, task streams/scripts and user port forwarding. Hot paths use a bounded non-blocking queue with failures ignored; when full, dropped lines are counted and surfaced by the writer as a `DROPPED` line. The log contains only whitelisted static labels and static refusal categories—never payloads, commands, remote paths, connection names or hostnames.

### 修复

- **大文件 SFTP 下载卡在 0 B 后失败（beta.3，#366）**：默认「智能压缩」下，超过 64 MiB 的 `.tar` 等文件会先在远端整文件 gzip，备份包这类压不动的文件要在零字节状态下等几分钟；随后回退普通传输时，任务因没有本机写入目标而丢字节——进度冲到 100% 后报 `Failed to move the download into '…'`，落盘目录里没有文件。现在下载前先让远端对文件头做一次 64 MiB 取样：头部压不动、或按实测速度整文件压不完的，直接按普通模式启动，首片即有进度；压缩准备中途回退时，本机落盘任务会补建写入目标并正常完成；传输面板重开时，远端压缩中的任务显示为「缓冲中」而不是「传输中 0 B」
  **Large SFTP downloads stalling at 0 B and then failing (beta.3, #366).** With the default smart-compression setting, files over 64 MiB such as `.tar` archives were gzipped in full on the remote first, so barely compressible backups spent minutes at zero bytes; the fallback to a plain transfer then discarded the bytes because the task had no local sink, ending at 100 % with `Failed to move the download into '…'` and no file on disk. Downloads now take a 64 MiB head sample on the remote first: files whose head does not compress, or whose full gzip would not finish in time at the measured speed, start on the plain pipeline with progress from the first chunk; if the compressed path falls back mid-way, local-save downloads rebuild their sink and complete normally; and a reopened transfer panel shows a remotely compressing task as buffering instead of “transferring 0 B”.
- **取消远端流占用 MaxSessions 槽（beta.4）**：取消/超时非 PTY 的 `docker logs -f`、监控循环（含 watchdog 重开）、`ssh/exec`、任务脚本等远端流时，关闭通道前逐级发送 SSH signal（HUP → TERM → KILL），每级最多等待 100 ms 等对端关闭或 EOF/退出码、总上限 200 ms，最后 EOF + CLOSE，避免远端进程在通道关闭后继续存活并占满 sshd 的 `MaxSessions`；PTY 会话由 sshd 关闭时回收进程组，保持原有 EOF + CLOSE
  **Canceled remote streams no longer leak MaxSessions slots (beta.4).** Canceling or timing out non-PTY streams such as `docker logs -f`, monitoring loops (including watchdog restarts), `ssh/exec` and task scripts now sends SSH signals in escalating order (HUP → TERM → KILL) before closing—waiting up to 100 ms per level for peer close/EOF/exit status with a 200 ms total bound—then finishes with EOF + CLOSE, so remote processes cannot outlive the channel and exhaust sshd's `MaxSessions`. PTY sessions keep the existing EOF + CLOSE path because sshd signals their process group on close.
- **中文输入法提交后重复字符（beta.4）**：macOS WKWebView 下 CJK 组合输入提交后，IME 补发的 ASCII `insertText` 与 xterm textarea diff 会各触发一次输入造成双打（如 `dockdock`）；现在跟踪组合期间的 keyCode 229 keydown，在 `compositionend` 后 80 ms 窗口内抑制重复输入并清空 textarea diff，纯英文输入、粘贴与批量发送不受影响
  **Doubled characters after CJK IME commit (beta.4).** On macOS WKWebView, an ASCII `insertText` replayed by the IME after a CJK composition and xterm's own textarea diff could both emit input, producing doubled characters such as `dockdock`. Tracking keyCode 229 keydowns during composition and suppressing both within an 80 ms window after `compositionend` stops the duplicate while leaving plain English input, paste and batch send untouched.
- **终端单个 `*` 通配符不显示（beta.2，#365）**：ZMODEM 空闲检测器此前扣留行尾的 `*` 等待下一帧，输入 `ls test*` 时 `*` 要到回车或再敲字符才出现。现在 `*` / `**` 零延迟回显，仅在控制字节 `**\x18` 到达后短暂缓冲（150 ms 兜底放行），放行后晚到的续帧仍可检测
  **A lone `*` not echoing in the terminal (beta.2, #365).** The idle ZMODEM detector held trailing `*` characters for the next frame, so typing `ls test*` showed no `*` until Enter or the next keystroke. Asterisks now echo immediately; only the control-byte prefix `**\x18` is briefly buffered (released after 150 ms), and a header that completes after that release is still detected.
- **sz 大文件栈溢出（beta.2，#361）**：合并大帧触发 `zmodem.js` 调用栈溢出，约 11 MB 的文件接收中途崩溃；改为 16 KiB 分块喂入并支持 sidecar 分块落盘
  **Stack overflow on large sz transfers (beta.2, #361).** Merged large frames overflow the call stack inside `zmodem.js`, crashing receptions of roughly 11 MB files; input is now consumed in 16 KiB chunks and large saves stream to disk through the sidecar.
- **上传进度跑两遍与 `No such file`（beta.2，#352）**：缓冲阶段的重复 0→100 进度消除；远端父目录在上传前校验。sudo 车道此前漏掉这道校验（暂存落在登录用户家目录，两轮进度跑完后 `sudo mv` 才失败），拖拽上传的 `~` / 相对路径目标此前会变成死路径，均已修复
  **Doubled upload progress and `No such file` (beta.2, #352).** The duplicated 0→100 progress during the staging phase is gone and the remote parent directory is validated before upload. The sudo lane previously skipped that check (staging landed in the login user's home and `sudo mv` failed only after both progress runs), and drop targets given as `~` or relative paths became dead paths; both are fixed.

### 重要变更

- **宿主 API 下限提升到 1.5.0（beta.4）**：`manifest.json` 的 `engines.host_api` 从 `>=1.0.0` 收紧到 `>=1.5.0`，需要 DBX 0.6.72 及以上（`mcp` 贡献点自该版本起可被宿主解析；更早宿主会整份 manifest 拒读）。不新增、删除或改名任何 MCP 工具，stdio `--mcp` 行为不变。
  **Host API floor raised to 1.5.0 (beta.4).** `engines.host_api` in `manifest.json` tightens from `>=1.0.0` to `>=1.5.0`, requiring DBX 0.6.72 or newer (hosts from that release can parse the `mcp` contribution; older hosts reject the whole manifest). No MCP tools are added, removed or renamed, and stdio `--mcp` behavior is unchanged.
- **新增诊断日志文件（beta.4）**：插件数据目录会写入 `<plugin_data_dir>/channel-debug.log`（Unix 0600，约 256 KiB 轮转保留一份 `.1`）；仅记录通道 label、时间、id 与计数，不含负载、命令、远端路径、连接名或主机名。
  **New diagnostic log file (beta.4).** The plugin data directory now receives `<plugin_data_dir>/channel-debug.log` (Unix 0600, rotating around 256 KiB with one `.1` generation); it records only channel labels, timestamps, ids and counts—never payloads, commands, remote paths, connection names or hostnames.

### 验证

- 前端 `vue-tsc`、356 文件 / 3623 用例、`build` 全部通过；后端 `cargo fmt --check`、`cargo clippy --locked --all-targets -D warnings`、1830 用例通过（0 failed / 1 ignored，0 warning）；`validate_repo.py`、vendor lockstep、RDP vendor integrity、connection-forms、mock host registry、`refresh_structure_allowlist.mjs --check` 全过。beta.4 发布管线五平台构建全绿。

## [0.7.22-beta.4] — 2026-12-16

预发布：借鉴社区 Fork RemoteX 的一批改进——SFTP 单 RPC 批量删除、文件夹按顶层分卡上传与逐项容错、1 MiB 传输块、命令历史与远端导入加固、Shell/Nginx/Tcl/Makefile 编辑器语法高亮与查找替换、界面圆角跟随宿主令牌，并修复取消远端流占用 MaxSessions 与中文输入法双打。

Pre-release: ports a batch of improvements from the community fork RemoteX — one-RPC SFTP batch delete, per-folder upload cards with per-item fault tolerance, 1 MiB transfer chunks, hardened command history and remote history import, built-in Shell/Nginx/Tcl/Makefile editor highlighting with find/replace, host-derived radius tokens, and fixes for canceled remote streams leaking MaxSessions slots and doubled CJK IME input.

### 新功能与增强

- **SFTP 单 RPC 批量删除**：多选文件/目录删除新增 `sftp/deleteMany` / `sudo/removeMany`，归一化去重、祖先折叠（同时选中 `/a` 与 `/a/b` 只删 `/a`）后按 128 项分片，每片一次 `rm -rf --` / `rm -f --`，整单拒绝根路径 `/`；非递归遇到非空目录归入 `failed` 不连带递归，失败片逐项回退 SFTP 并先探测「已不存在视为已删」，latin-1 连接走裸包逐项字节保真，只读连接拒绝执行。前端按返回 `deleted` 本地对账（列表 / 侧栏树 / 选中集合即时摘除，不整页重列），`failed` 逐项提示。协议见 PROTOCOL「sftp/deleteMany」节
  **One-RPC SFTP batch delete.** Multi-select delete now calls `sftp/deleteMany` / `sudo/removeMany`: paths are normalized, deduplicated and ancestor-folded, then sent in 128-entry chunks with one `rm -rf --` / `rm -f --` per chunk; a root `/` anywhere rejects the whole batch. Non-recursive deletes of non-empty directories are reported in `failed` without cascading, failed chunks fall back to per-item SFTP (treating already-missing paths as deleted), latin-1 sessions keep byte-exact raw-SFTP deletes, and read-only connections are refused. The frontend reconciles the returned `deleted` list locally across the directory list, sidebar tree and selection without a full reload and reports every `failed` entry.
- **文件夹上传按顶层分卡与逐项容错**：一批里的每个顶层文件夹各自一条流式 tar 上传任务卡（卡片显示文件夹名），散文件仍走逐文件车道；单个文件/会话内非致命失败计数继续、结束汇总成功与失败数，仅会话丢失、断连与鉴权失败等致命条件停止整批。同名文件夹复用冲突弹窗（覆盖=递归删除旧目录后上传、重命名=远端唯一名、取消=整根跳过）并支持「应用到本批」（文件夹与文件决策槽分开）；同批内重名自动让位为 `name (1).ext`，裸文件与远端同名冲突预检失败时失败关闭不静默覆盖
  **Per-folder upload cards and per-item fault tolerance.** Each top-level folder in a batch now gets its own streaming-tar upload card labeled with the folder name while loose files keep the per-file lane. Ordinary per-file failures count and continue with a final uploaded/failed summary; only fatal conditions such as a lost session, disconnect or authentication failure stop the batch. Existing-folder conflicts reuse the duplicate prompt (overwrite deletes the old tree first, rename picks a remote-unique name, cancel skips the whole root) with an “apply to this batch” option kept separate for files and folders. In-batch duplicates are auto-renamed to `name (1).ext`, and duplicate pre-check failures for loose files fail closed instead of silently overwriting.
- **传输 IPC 块提升至 1 MiB**：数据面 `TRANSFER_CHUNK_SIZE` 从 256 KiB 提升到 1 MiB（仍走二进制通道帧，不经 JSON/base64；恰 1 MiB 接受、1 MiB + 1 字节拒绝），IPC 事件与二进制帧条数降为原来的 1/4；前端上传在途窗口从 8 片调整为 3 片（约 3 MiB），读块因子从 4 降为 1（单次读取仍为 1 MiB），进度节流保持 100 ms 不变；协议文档与 mock 通告同步为 1048576
  **Transfer IPC chunks raised to 1 MiB.** The data-plane `TRANSFER_CHUNK_SIZE` rises from 256 KiB to 1 MiB while staying on binary channel frames (no JSON/base64) with exact 1 MiB accepted and 1 MiB + 1 byte rejected, cutting IPC events and binary frames to one quarter. The frontend upload in-flight window changes from 8 to 3 chunks (~3 MiB) and the read-piece factor from 4 to 1 (a single read is still 1 MiB), while progress throttling remains 100 ms; protocol docs and mock advertisements now report 1048576.
- **命令历史与远端导入加固**：↑ 召回后编辑（含重定向 `>`/`>>`、变量与字形提示符 `❯`/`➜` 等）时写入完整命令行，不再按提示符二次裁断；解析 zsh `EXTENDED_HISTORY` 与 bash `HISTTIMEFORMAT` 时间戳并入时间映射，面板在打开期间就地刷新（保持高亮项与输入行、空历史首次导入补一次回填）；`tail` 截断产生的首条半行与续行链丢弃，多连接并发的远端导入按各自作用域桶落盘不串；sudo 密码、OTP、`[y/N]`、选择/确认及 `> ` 提示行的应答不入史
  **Hardened command history and remote import.** Editing a recalled history line (including redirects `>`/`>>`, variables and glyph prompts such as `❯`/`➜`) now records the complete command instead of re-cutting at a prompt delimiter. zsh `EXTENDED_HISTORY` and bash `HISTTIMEFORMAT` timestamps are merged into the time map, and an open panel refreshes in place while keeping the highlighted entry and input line (filling once when imported into an initially empty history). The partial first line and continuation chain from a truncated `tail` are dropped, concurrent remote imports stay in their own connection scope buckets, and answers to sudo credentials, OTP, `[y/N]`, selection/confirmation and `> ` prompts are never recorded.
- **编辑器内置高亮与查找替换**：SFTP 文本编辑器为 Shell、Nginx、Tcl、Makefile 提供内置语法模式（修正 `$#`、`${x#y}`、heredoc、`/*.conf`、Makefile recipe 等注释误判），其余语言仍按需加载 `@codemirror/language-data` 并在失败时降级纯文本；新增 Ctrl/Cmd+F 查找替换浮层（Ctrl/Cmd+H 展开替换、F3/Shift+F3 循环、Esc 关闭；只读预览隐藏替换入口且不可写文档），全部命中统一语义色高亮、当前命中额外描边，查找框聚焦时仍可见；新增 5 条查找替换文案七语齐备
  **Built-in editor highlighting and find/replace.** The SFTP text editor gains built-in Shell, Nginx, Tcl and Makefile modes (fixing comment misdetection for `$#`, `${x#y}`, heredocs, `/*.conf` and Makefile recipes) while other languages stay lazily loaded through `@codemirror/language-data` with plain-text fallback. A Ctrl/Cmd+F find/replace overlay adds Ctrl/Cmd+H replace, F3/Shift+F3 cycling and Esc close; read-only previews hide replace and never mutate the document. All matches use a semantic highlight color with an extra outline on the active match, remaining visible while the find box is focused, with five new localized strings across all seven languages.
- **界面圆角跟随宿主令牌**：从宿主下发的 `--radius-md` 派生 `--radius-xs/sm/control/lg/panel/pill` 等圆角令牌，Docker 窗口/弹窗/资源列表/监控面板、命令建议与补全菜单、批量发送条、侧栏面板等固定 4/6/8/10 px 圆角改用令牌；宿主未下发令牌（旧宿主或 mock）时保持原 6 px 回退，胶囊与小徽标保持原样
  **UI radii follow host tokens.** Radius tokens `--radius-xs/sm/control/lg/panel/pill` are derived from the host-provided `--radius-md`, replacing hard-coded 4/6/8/10 px radii across Docker windows/dialogs/resource lists/monitor panels, command suggestion and completion menus, batch-send bars and sidebar panels. Hosts without the token (older hosts or mocks) keep the existing 6 px fallback, and pills and tiny badges are unchanged.
- **SSH 通道台账诊断日志**：新增 `<plugin_data_dir>/channel-debug.log`（Unix 0600，256 KiB 轮转保留一代 `.1`），按连接记录通道 OPEN/CLOSE 及打开/关闭时刻、label、id 与在册计数，本地车道预算或远端拒绝时输出 `REFUSED` dump（含 lane 计数与通道年龄）；覆盖终端 PTY、shell 探测、主 SFTP、并行 SFTP 车道、exec/sudo/keepalive、Docker logs/terminal、监控、任务流/脚本上传与用户端口转发。热路径有界队列非阻塞入队，写失败忽略，队列满时丢弃计数并由写线程落 `DROPPED` 行；日志只含白名单消毒后的静态 label 与静态拒绝分类，不记录负载、命令、远端路径、连接名或主机名
  **SSH channel ledger diagnostic log.** A new `<plugin_data_dir>/channel-debug.log` (Unix 0600, 256 KiB rotation keeping one `.1` generation) records per-connection channel OPEN/CLOSE events with timestamps, labels, ids and live counts, and dumps the live set on local lane-budget or remote channel refusals (including lane count and channel age). Coverage spans terminal PTY, shell probing, main and parallel SFTP lanes, exec/sudo/keepalive, Docker logs/terminal, monitoring, task streams/scripts and user port forwarding. Hot paths use a bounded non-blocking queue with failures ignored; when full, dropped lines are counted and surfaced by the writer as a `DROPPED` line. The log contains only whitelisted static labels and static refusal categories—never payloads, commands, remote paths, connection names or hostnames.

### 修复

- **取消远端流占用 MaxSessions 槽**：取消/超时非 PTY 的 `docker logs -f`、监控循环（含 watchdog 重开）、`ssh/exec`、任务脚本等远端流时，关闭通道前逐级发送 SSH signal（HUP → TERM → KILL），每级最多等待 100 ms 等对端关闭或 EOF/退出码、总上限 200 ms，最后 EOF + CLOSE，避免远端进程在通道关闭后继续存活并占满 sshd 的 `MaxSessions`；PTY 会话由 sshd 关闭时回收进程组，保持原有 EOF + CLOSE
  **Canceled remote streams no longer leak MaxSessions slots.** Canceling or timing out non-PTY streams such as `docker logs -f`, monitoring loops (including watchdog restarts), `ssh/exec` and task scripts now sends SSH signals in escalating order (HUP → TERM → KILL) before closing—waiting up to 100 ms per level for peer close/EOF/exit status with a 200 ms total bound—then finishes with EOF + CLOSE, so remote processes cannot outlive the channel and exhaust sshd's `MaxSessions`. PTY sessions keep the existing EOF + CLOSE path because sshd signals their process group on close.
- **中文输入法提交后重复字符**：macOS WKWebView 下 CJK 组合输入提交后，IME 补发的 ASCII `insertText` 与 xterm textarea diff 会各触发一次输入造成双打（如 `dockdock`）；现在跟踪组合期间的 keyCode 229 keydown，在 `compositionend` 后 80 ms 窗口内抑制重复输入并清空 textarea diff，纯英文输入、粘贴与批量发送不受影响
  **Doubled characters after CJK IME commit.** On macOS WKWebView, an ASCII `insertText` replayed by the IME after a CJK composition and xterm's own textarea diff could both emit input, producing doubled characters such as `dockdock`. Tracking keyCode 229 keydowns during composition and suppressing both within an 80 ms window after `compositionend` stops the duplicate while leaving plain English input, paste and batch send untouched.

### 重要变更

- **宿主 API 下限提升到 1.5.0**：`manifest.json` 的 `engines.host_api` 从 `>=1.0.0` 收紧到 `>=1.5.0`，需要 DBX 0.6.72 及以上（`mcp` 贡献点自该版本起可被宿主解析；更早宿主会整份 manifest 拒读）。不新增、删除或改名任何 MCP 工具，stdio `--mcp` 行为不变。
  **Host API floor raised to 1.5.0.** `engines.host_api` in `manifest.json` tightens from `>=1.0.0` to `>=1.5.0`, requiring DBX 0.6.72 or newer (hosts from that release can parse the `mcp` contribution; older hosts reject the whole manifest). No MCP tools are added, removed or renamed, and stdio `--mcp` behavior is unchanged.
- **新增诊断日志文件**：插件数据目录会写入 `<plugin_data_dir>/channel-debug.log`（Unix 0600，约 256 KiB 轮转保留一份 `.1`）；仅记录通道 label、时间、id 与计数，不含负载、命令、远端路径、连接名或主机名。
  **New diagnostic log file.** The plugin data directory now receives `<plugin_data_dir>/channel-debug.log` (Unix 0600, rotating around 256 KiB with one `.1` generation); it records only channel labels, timestamps, ids and counts—never payloads, commands, remote paths, connection names or hostnames.

## [0.7.22-beta.3] — 2026-12-15

预发布：修复大文件 SFTP 下载在「智能压缩」下长时间停在 0 B、随后失败且没有文件落盘的问题。

Pre-release: fixes large SFTP downloads that stalled at 0 B under smart compression and then failed without writing a file.

### 修复

- **大文件 SFTP 下载卡在 0 B 后失败（#366）**：默认「智能压缩」下，超过 64 MiB 的 `.tar` 等文件会先在远端整文件 gzip，备份包这类压不动的文件要在零字节状态下等几分钟；随后回退普通传输时，任务因没有本机写入目标而丢字节——进度冲到 100% 后报 `Failed to move the download into '…'`，落盘目录里没有文件。现在下载前先让远端对文件头做一次 64 MiB 取样：头部压不动、或按实测速度整文件压不完的，直接按普通模式启动，首片即有进度；压缩准备中途回退时，本机落盘任务会补建写入目标并正常完成；传输面板重开时，远端压缩中的任务显示为「缓冲中」而不是「传输中 0 B」
  **Large SFTP downloads stalling at 0 B and then failing (#366).** With the default smart-compression setting, files over 64 MiB such as `.tar` archives were gzipped in full on the remote first, so barely compressible backups spent minutes at zero bytes; the fallback to a plain transfer then discarded the bytes because the task had no local sink, ending at 100 % with `Failed to move the download into '…'` and no file on disk. Downloads now take a 64 MiB head sample on the remote first: files whose head does not compress, or whose full gzip would not finish in time at the measured speed, start on the plain pipeline with progress from the first chunk; if the compressed path falls back mid-way, local-save downloads rebuild their sink and complete normally; and a reopened transfer panel shows a remotely compressing task as buffering instead of “transferring 0 B”.

## [0.7.22-beta.2] — 2026-12-15

预发布：SFTP 万级大目录列举从永久「加载中」降到亚秒级并修复终端单个 `*` 通配符不回显；GPU 监控新增国产加速卡探测；修复 sz 大文件栈溢出与上传缓冲阶段进度跑两遍。

Pre-release: large SFTP directories (tens of thousands of entries) now list in under a second instead of hanging, a lone `*` typed in the terminal echoes immediately, GPU monitoring detects domestic accelerators, and fixes land for the sz stack overflow on large files and doubled upload progress.

### 新功能与增强

- **国产加速卡监控（#364）**：GPU 监控在 `nvidia-smi` 之外新增国产加速卡探测——`mthreads-gmi`、`hy-smi`、`cnmon`、`mx-smi`、`ixsmi`、`brsmi`、`efsmi`（表格 / CSV / KV / JSON / XML 多版式解析），未被 CLI 覆盖的厂商回退 Linux DRM sysfs + `lspci`；设备带厂商徽标，厂商工具未上报的指标降级为「–」而不是 0。单工具 2 s 限时、6 s 软截止、外层 10 s 硬顶，任一工具挂起都不会拖垮基础指标。国产卡的进程列表暂不采集，界面如实标注「未采集」
  **Domestic accelerator monitoring (#364).** GPU monitoring now probes domestic accelerator CLIs (`mthreads-gmi`, `hy-smi`, `cnmon`, `mx-smi`, `ixsmi`, `brsmi`, `efsmi`; table, CSV, key-value, JSON and XML layouts) on top of `nvidia-smi`, falling back to Linux DRM sysfs plus `lspci` for vendors no CLI covers. Cards carry a vendor badge, missing counters degrade to a dash instead of a misleading 0, each tool is capped at 2 s under a 6 s soft deadline (10 s hard cap), and the process list is honestly reported as not collected for domestic cards.
- **SFTP 万级大目录列举提速（#365）**：`sftp/list` / `sudo/listDir` / `filesystem/list` 改走会话级裸包慢启动流水线 `READDIR`（窗口 2→4→8→16，替代逐个往返），超过 4 MiB 的响应自动按快照分页（`listingId` + `offset`）续取，绕开 8 MiB JSON 帧上限；5 万条目的目录从永久「加载中」降到约 0.9 s，小目录响应形状不变。老旧服务器兼容模式退回严格串行，通道不可用时自动回退原客户端
  **Large-directory SFTP listing (#365).** Directory listings now use a session-level slow-start pipelined `READDIR` (window 2→4→8→16) instead of one round trip per batch, and responses over 4 MiB are paginated through an in-memory snapshot (`listingId` + `offset`) so they never hit the 8 MiB JSON frame limit. A 50,000-entry directory that used to stay on “loading” forever now lists in about 0.9 s; small directories keep the exact same response shape, compatibility mode stays strictly serial, and any channel failure falls back to the previous client.

### 修复

- **终端单个 `*` 通配符不显示（#365）**：ZMODEM 空闲检测器此前扣留行尾的 `*` 等待下一帧，输入 `ls test*` 时 `*` 要到回车或再敲字符才出现。现在 `*` / `**` 零延迟回显，仅在控制字节 `**\x18` 到达后短暂缓冲（150 ms 兜底放行），放行后晚到的续帧仍可检测
  **A lone `*` not echoing in the terminal (#365).** The idle ZMODEM detector held trailing `*` characters for the next frame, so typing `ls test*` showed no `*` until Enter or the next keystroke. Asterisks now echo immediately; only the control-byte prefix `**\x18` is briefly buffered (released after 150 ms), and a header that completes after that release is still detected.
- **sz 大文件栈溢出（#361）**：合并大帧触发 `zmodem.js` 调用栈溢出，约 11 MB 的文件接收中途崩溃；改为 16 KiB 分块喂入并支持 sidecar 分块落盘
  **Stack overflow on large sz transfers (#361).** Merged large frames overflow the call stack inside `zmodem.js`, crashing receptions of roughly 11 MB files; input is now consumed in 16 KiB chunks and large saves stream to disk through the sidecar.
- **上传进度跑两遍与 `No such file`（#352）**：缓冲阶段的重复 0→100 进度消除；远端父目录在上传前校验。sudo 车道此前漏掉这道校验（暂存落在登录用户家目录，两轮进度跑完后 `sudo mv` 才失败），拖拽上传的 `~` / 相对路径目标此前会变成死路径，均已修复
  **Doubled upload progress and `No such file` (#352).** The duplicated 0→100 progress during the staging phase is gone and the remote parent directory is validated before upload. The sudo lane previously skipped that check (staging landed in the login user's home and `sudo mv` failed only after both progress runs), and drop targets given as `~` or relative paths became dead paths; both are fixed.

## [0.7.22-beta.1] — 2026-12-14

预发布：串口协议新增常见嵌入式高速波特率预设（含 1500000）与任意自定义波特率输入，并打通连接表单串口线路参数到工作台的端到端透传。

Pre-release: adds common embedded high-speed baud rate presets (including 1500000) and custom baud rate entry for serial connections, and wires saved serial form parameters end to end into the workbench.

### 新功能与增强

- **串口高速预设与自定义波特率（#363）**：连接表单 `serial_baud` 保留既有下拉以 100% 兼容存量配置，补充 `460800` / `921600` / `1500000` / `2000000` 高速预设并新增「自定义」选项；选中自定义时展示条件必填数字框 `serial_baud_custom`（50–4000000 整数，七语同步）。工作台串口连接弹窗同步扩充高速预设并补齐 50–4000000 整数校验与错误提示。
  **High-speed presets and custom serial baud rates (#363).** The connection form keeps `serial_baud` as a select for full backwards compatibility, adds `460800` / `921600` / `1500000` / `2000000` high-speed presets plus a "Custom" choice, and reveals a conditionally required numeric `serial_baud_custom` field (50–4000000 integer, localized in all seven languages). The workbench serial connect dialog mirrors the expanded presets and validates integer rates within 50–4000000 before connecting.

### 修复

- **串口连接表单线路参数透传与校验（#363）**：移除工作台对 `serial_baud` 的 6 值硬编码白名单；sidecar 对 `protocol = serial` 跳过 TCP `host`/`port` 强校验并在 `connection/test` 与 `connection/connect` 校验波特率区间（越界明确报错而非静默回落 115200），同时暂存串口线路参数经 `connection/protocol` 回传工作台，确保已保存串口连接与重连均按表单参数直启。
  **End-to-end serial form config passthrough and validation (#363).** Removes the workbench's six-value `serial_baud` allowlist. The sidecar now skips TCP `host`/`port` validation for `protocol = serial`, validates configured baud rates during `connection/test` and `connection/connect` (failing loudly instead of silently falling back to 115200), and stages serial line settings for `connection/protocol` so saved connections and reconnects honor the form values.

## [0.7.21] — 2026-12-12

正式版，汇总 beta.1～beta.2：修复 sz/ZMODEM 下载失败后的终端刷屏与零反馈、SFTP 粘贴上传导致宿主重启；新增 SFTP 框选与行复选框多选、全选反选、紧凑行高，以及监控分组中同名主机的身份区分。

Stable release rolling up beta.1–beta.2: fixes terminal flooding and silent failures after a failed sz/ZMODEM download and a host restart triggered by pasting into the SFTP pane, and adds SFTP marquee and per-row checkbox selection, select all/invert, compact rows, plus identity hints that disambiguate same-named hosts in monitor groups.

### 新功能与增强

- **SFTP 框选与批量选择（#360）**：文件列表空白处按住左键拖动即可像文件管理器一样框选（普通拖动替换现有选择，Ctrl/Shift 拖动追加，支持拖动中滚轮与上下边缘自动滚动）；面板内 Ctrl/Cmd+A 全选可见项，空白处右键新增「全选 / 反选 / 清除选择」；列设置新增「紧凑行高」开关（28px 行距并隐藏权限行，持久化），虚拟窗口行高与样式同源联动。另修复清除选择后残留一行高亮、框选拖动中批量栏插入导致列表跳动。
  **SFTP marquee and batch selection (#360).** Dragging from an empty area of the file list now rubber-band selects like a file manager (plain drag replaces, Ctrl/Shift drag appends, wheel and edge auto-scroll work mid-drag). Ctrl/Cmd+A selects every visible entry, the blank-area context menu gains select all / invert / clear selection, and the column settings add a persisted "compact rows" switch (28px rows with the permissions line hidden, with the virtual window height tied to the same values). Clearing a selection no longer leaves a phantom highlighted row, and the batch bar no longer shifts the list mid-drag.

- **SFTP 行复选框与表头三态全选（#360 续作）**：每行 Name 列前新增复选框，点击增量勾选/取消、不影响其他行，行本身的单击替换与 Ctrl/Shift 语义不变；表头复选框按可见条目选中数显示 未选/半选/全选 三态，点击在全选可见项与清除之间切换，口径与 Ctrl/Cmd+A、右键「全选」一致；双击复选框不会误触打开文件，紧凑行高（28px）下同样居中可用。
  **Per-row SFTP checkboxes and tri-state header select-all (#360 follow-up).** Each file row gains a checkbox before the name column; clicking toggles that row without touching the rest, while plain click, Ctrl and Shift row semantics stay unchanged. The header checkbox shows none / indeterminate / all based on how many visible entries are selected and toggles between selecting every visible entry and clearing them, matching Ctrl/Cmd+A and the blank-area context menu. Double-clicking a checkbox no longer opens the file, and the layout stays centered in compact 28px rows.

- **监控分组中同名主机的身份区分（#358）**：虚拟机命名相似时分组的成员 chip、监控卡片与对比抽屉会显示「分组 · user@host[:port]」副信息（非 22 端口才带端口），隐私模式下与名称一并隐藏。
  **Same-named hosts are distinguishable in monitor groups (#358).** Group member chips, monitor cards and the compare drawer show a "group · user@host[:port]" detail line (port only when not 22), hidden together with the name in privacy mode.

### 修复

- **sz 下载失败后终端刷屏、`**B08…` 残留与零反馈（#361）**：zmodem.js 对无会话字节一律回显 `to_terminal`（检测用的 ZRQINIT 与收尾 ZFIN 都会上屏）；lrzsz `sz` 在收到中止后仍会盲发完当前文件，接收会话拆除后残余正文被当成普通输出刷屏；落盘尾段挂起时接收态永久停留且无提示。现修复为：中止/失败的接收进入在途帧隔离（静默、提示符、新一轮 ZRQINIT 或 10s 硬顶放行，正常完成不隔离）；完整 hex 首帧在 consume 期间抑制回显；三条落盘路径统一 60s 兜底超时并按失败可见收尾；结束但零文件保存时给出提示。
  **Failed sz downloads no longer flood the terminal (#361).** zmodem.js echoes every session-less byte to `to_terminal` (both the detecting ZRQINIT and the trailing ZFIN), and lrzsz `sz` keeps blind-sending the current file after an abort, so residual content was printed as ordinary output once the receive session was torn down; a hung save tail also left the transfer stuck forever without feedback. Aborted/failed receives now quarantine in-flight frames (released on idle, a shell prompt, a fresh ZRQINIT or a 10s cap; normal completion is never quarantined), complete hex first frames suppress their echo during consume, all three save paths share a 60s timeout ending in a visible failure, and a zero-file finish shows a notice.

- **SFTP 粘贴上传导致宿主重启（#362）**：0.7.20 的粘贴路径调用了 `getAsFileSystemHandle()`，在沙箱 iframe 内会触发浏览器进程侧的剪贴板文件句柄注册，WebView2 失败恢复随即重启应用。现改为复用拖拽的 `webkitGetAsEntry` 遍历（目录走文件夹管线，纯文件走原车道，能力缺失时回退 `files`），删除只为该调用存在的模块。
  **Pasting into the SFTP pane no longer restarts the host (#362).** The 0.7.20 paste path called `getAsFileSystemHandle()`, which registers clipboard file handles in the browser process from inside the sandboxed iframe and made the WebView2 failure recovery restart the app. Paste now reuses the drag-and-drop `webkitGetAsEntry` walk (directories go through the folder pipeline, plain files keep the old lane, `files` is the fallback), and the module that only existed for that call is gone.

### 验证

- 前端 335 文件 / 3301 用例、`vue-tsc`、`npm run build`、`cargo metadata --locked`、`validate_repo` 全部通过；mock 页浏览器走查覆盖复选框、框选、表头三态与紧凑行高。

## [0.7.21-beta.2] — 2026-12-12

预发布：SFTP 文件列表新增每行复选框与表头三态全选，多选不再只能从空白处框选触发。

Pre-release: the SFTP file list gains per-row checkboxes and a tri-state header select-all, so multi-select no longer has to start from an empty-area drag.

### 新功能与增强

- **SFTP 文件行复选框与表头三态全选（#360 续作）**：每行 Name 列前新增复选框，点击增量勾选/取消、不影响其他行，行本身的单击替换与 Ctrl/Shift 语义不变；表头复选框按可见条目选中数显示 未选/半选/全选 三态，点击在全选可见项与清除之间切换，口径与 Ctrl/Cmd+A、右键「全选」一致；双击复选框不会误触打开文件，紧凑行高（28px）下同样居中可用。
  **Per-row SFTP checkboxes and tri-state header select-all (#360 follow-up).** Each file row gains a checkbox before the name column; clicking toggles that row without touching the rest, while plain click, Ctrl and Shift row semantics stay unchanged. The header checkbox shows none / indeterminate / all based on how many visible entries are selected and toggles between selecting every visible entry and clearing them, matching Ctrl/Cmd+A and the blank-area context menu. Double-clicking a checkbox no longer opens the file, and the layout stays centered in compact 28px rows.

## [0.7.21-beta.1] — 2026-12-12

预发布：修复 sz/ZMODEM 下载失败后的终端刷屏与零反馈、SFTP 粘贴上传导致宿主重启；新增 SFTP 框选/全选反选/紧凑行高，以及监控分组中同名主机的身份区分。

Pre-release: fixes terminal flooding and silent failures after a failed sz/ZMODEM download and a host restart triggered by pasting into the SFTP pane, and adds SFTP marquee selection, select all/invert, compact rows, plus identity hints that disambiguate same-named hosts in monitor groups.

### 修复

- **sz 下载失败后终端刷屏、`**B08…` 残留与零反馈（#361）**：zmodem.js 对无会话字节一律回显 `to_terminal`（检测用的 ZRQINIT 与收尾 ZFIN 都会上屏）；lrzsz `sz` 在收到中止后仍会盲发完当前文件，接收会话拆除后残余正文被当成普通输出刷屏；落盘尾段挂起时接收态永久停留且无提示。现修复为：中止/失败的接收进入在途帧隔离（静默、提示符、新一轮 ZRQINIT 或 10s 硬顶放行，正常完成不隔离）；完整 hex 首帧在 consume 期间抑制回显；三条落盘路径统一 60s 兜底超时并按失败可见收尾；结束但零文件保存时给出提示。
  **Failed sz downloads no longer flood the terminal (#361).** zmodem.js echoes every session-less byte to `to_terminal` (both the detecting ZRQINIT and the trailing ZFIN), and lrzsz `sz` keeps blind-sending the current file after an abort, so residual content was printed as ordinary output once the receive session was torn down; a hung save tail also left the transfer stuck forever without feedback. Aborted/failed receives now quarantine in-flight frames (released on idle, a shell prompt, a fresh ZRQINIT or a 10s cap; normal completion is never quarantined), complete hex first frames suppress their echo during consume, all three save paths share a 60s timeout ending in a visible failure, and a zero-file finish shows a notice.
- **SFTP 粘贴上传导致宿主重启（#362）**：0.7.20 的粘贴路径调用了 `getAsFileSystemHandle()`，在沙箱 iframe 内会触发浏览器进程侧的剪贴板文件句柄注册，WebView2 失败恢复随即重启应用。现改为复用拖拽的 `webkitGetAsEntry` 遍历（目录走文件夹管线，纯文件走原车道，能力缺失时回退 `files`），删除只为该调用存在的模块。
  **Pasting into the SFTP pane no longer restarts the host (#362).** The 0.7.20 paste path called `getAsFileSystemHandle()`, which registers clipboard file handles in the browser process from inside the sandboxed iframe and made the WebView2 failure recovery restart the app. Paste now reuses the drag-and-drop `webkitGetAsEntry` walk (directories go through the folder pipeline, plain files keep the old lane, `files` is the fallback), and the module that only existed for that call is gone.

### 新功能与增强

- **SFTP 框选与批量选择（#360）**：文件列表空白处按住左键拖动即可像文件管理器一样框选（普通拖动替换现有选择，Ctrl/Shift 拖动追加，支持拖动中滚轮与上下边缘自动滚动）；面板内 Ctrl/Cmd+A 全选可见项，空白处右键新增「全选 / 反选 / 清除选择」；列设置新增「紧凑行高」开关（28px 行距并隐藏权限行，持久化），虚拟窗口行高与样式同源联动。另修复清除选择后残留一行高亮、框选拖动中批量栏插入导致列表跳动。
  **SFTP marquee and batch selection (#360).** Dragging from an empty area of the file list now rubber-band selects like a file manager (plain drag replaces, Ctrl/Shift drag appends, wheel and edge auto-scroll work mid-drag). Ctrl/Cmd+A selects every visible entry, the blank-area context menu gains select all / invert / clear selection, and the column settings add a persisted "compact rows" switch (28px rows with the permissions line hidden, with the virtual window height tied to the same values). Clearing a selection no longer leaves a phantom highlighted row, and the batch bar no longer shifts the list mid-drag.
- **监控分组中同名主机的身份区分（#358）**：虚拟机命名相似时分组的成员 chip、监控卡片与对比抽屉会显示「分组 · user@host[:port]」副信息（非 22 端口才带端口），隐私模式下与名称一并隐藏。
  **Same-named hosts are distinguishable in monitor groups (#358).** Group member chips, monitor cards and the compare drawer show a "group · user@host[:port]" detail line (port only when not 22), hidden together with the name in privacy mode.

## [0.7.20] — 2026-12-08

正式版，汇总 beta.1～beta.2：Docker 工作台能力对齐（资源视图、镜像操作、容器增量、引擎清理与 Compose）· 容器复制、资源详情与容器文件下载 · 文件夹粘贴、终端洪峰输出与传输进度修复。

Stable release rolling up beta.1–beta.2: Docker workbench parity (resource views, image operations, container additions, engine cleanup and Compose), container cloning, resource details and container file download, plus fixes for folder pasting, terminal output floods and transfer progress.

### 新功能与增强

- **Docker 资源视图（beta.1）**：浮窗一级页签扩展为容器 / 镜像 / 卷 / 网络 / Compose / 引擎。镜像按 id 合并多标签，卷与网络展示驱动/范围/挂载点，搜索按空白分词 AND；卷与网络支持创建（名称/驱动/label 校验）与删除。
  **Docker resource views (beta.1).** The window now has containers / images / volumes / networks / Compose / engine tabs. Images merge tags by id, volumes and networks show driver/scope/mountpoint, search is whitespace-token AND, and volumes/networks can be created (name/driver/label validation) and removed.

- **镜像操作（beta.1）**：拉取、推送、导出为 `.tar`（引擎主机绝对路径）、打标签、按标签删除、层历史。推送沿用引擎已有的 registry 登录；导出不经过 sidecar 转发大文件。
  **Image operations (beta.1).** Pull, push, export to a `.tar` on the engine host, tag, delete one tag and inspect layer history. Push reuses the engine's registry login; export never streams large blobs through the sidecar.

- **容器创建/重命名/暂停/提交（beta.1）**：创建（名称/镜像/命令/环境变量/端口/挂载/网络/重启策略）、重命名、暂停/恢复、提交为镜像（仓库/标签/备注/暂停开关，备注不入审计）。
  **Container create/rename/pause/commit (beta.1).** Create (name/image/command/env/ports/mounts/network/restart policy), rename, pause/resume and commit to an image (repository/tag/message/pause; the message never reaches the audit log).

- **引擎清理（beta.1）**：`docker system df` 概览与按目标清理（已停止容器 / 悬空镜像 / 未使用卷 / 未使用网络 / 构建缓存）。先预览对象与可回收空间，执行要求显式确认并携带预览数量，引擎侧漂移即拒绝。
  **Engine cleanup (beta.1).** `docker system df` overview plus per-target prune (stopped containers, dangling images, unused volumes, unused networks, build cache). Preview lists objects and reclaimable space; execution needs explicit confirmation and the previewed count, and is refused when the engine drifted.

- **Compose（beta.1）**：项目清单（名称/状态/配置文件）与受控动作 stop/restart/down/up；`up` 使用绝对 `.yml`/`.yaml` 文件并可选 `--build`，`down` 保留项目卷。
  **Compose (beta.1).** Project listing (name/status/config files) with controlled stop/restart/down/up; `up` takes an absolute `.yml`/`.yaml` file and optionally `--build`, while `down` keeps project volumes.

- **容器复制（beta.2）**：容器行菜单新增「复制」，默认名 `<源名>-copy`。按 `docker inspect` 受控复制固定镜像 ID、命令、`KEY=value` 环境变量、用户、绝对工作目录、重启策略与非 Compose 标签；不复制端口、挂载、网络、特权、设备与资源限制。对话框提示环境变量/标签可能含敏感信息，且复制品不保留网络与挂载隔离。
  **Container clone (beta.2).** A row action prefills `<source>-copy` and copies the pinned image ID, command, `KEY=value` environment entries, user, absolute working directory, restart policy and non-Compose labels from `docker inspect`, but never ports, mounts, networks, privileges, devices or resource limits. The dialog warns that env/labels may contain secrets and that network/mount isolation is not preserved.

- **资源详情（beta.2）**：镜像/卷/网络行新增详情弹窗。镜像只投影安全字段（不含 `Config.Env` 与构建历史），卷不返回驱动 `Options`，网络展示 IPAM 与已挂接容器，并按 `docker ps -a --filter` 计算 usedBy。
  **Resource details (beta.2).** Image/volume/network rows gain a details dialog. Images project safe fields only (no `Config.Env` or build history), volumes omit driver `Options`, networks show IPAM and attached containers, and usedBy is computed with `docker ps -a --filter`.

- **容器文件下载（beta.2）**：文件页签每个文件行新增下载；按 4 MiB 分块调用只读 `docker/files/download`（默认 4 MiB、上限 8 MiB），优先流式写入宿主 `fileTransfer`，缺失时合并后 `saveFile`，浏览器环境回落 Blob 下载，带进度与错误提示。
  **Container file download (beta.2).** Each file row can be downloaded in 4 MiB chunks through the read-only `docker/files/download` (4 MiB default, 8 MiB cap). Chunks stream to the host `fileTransfer` when available, otherwise merge into `saveFile`, with a Blob fallback in browsers plus progress and error reporting.

### 修复

- **SFTP 粘贴文件夹被上传为同名文件（beta.2，#353）**：Finder/资源管理器复制的目录占位不再按普通文件上传；粘贴入口同步读取 `getAsFileSystemHandle()` 并递归目录树，与拖拽文件夹共用建目录、重复目标策略与进度卡，纯文件粘贴行为不变。
  **Pasting a folder uploads its tree (beta.2, #353).** Directory placeholders from Finder/Explorer are no longer uploaded as regular files; the paste entry point reads `getAsFileSystemHandle()` synchronously and walks the tree, sharing the drag-and-drop folder pipeline (directory creation, duplicate-target policy, progress card). Plain-file paste is unchanged.

- **终端洪峰输出压垮宿主桥（beta.2，#352）**：SSH 读循环改为有界合帧（64 KiB 或 8 ms 先到者 flush），同流连续 chunk 合并、流切换先排空；55 MiB 日志的宿主桥帧数从 86,296 → 986（约 87.5 倍），尾部输出顺序与标记不丢。
  **Terminal output floods are batched (beta.2, #352).** The SSH read loop now batches with a 64 KiB / 8 ms bound, merging consecutive same-stream chunks and flushing before a stream switch. A 55 MiB log drops from 86,296 to 986 host-bridge frames (~87.5×) with output order and trailing markers intact.

- **不定态传输阶段恒显 0%（beta.2，#352）**：`staging`/`compressing`/`decompressing`/`ready` 阶段隐藏百分比，与进度条的不定态划分一致，避免字节行先爬满再重新爬升的「上传跑两遍」观感。
  **Indeterminate transfers no longer show 0% (beta.2, #352).** `staging`/`compressing`/`decompressing`/`ready` hide the percentage, matching the indeterminate bar and removing the "upload runs twice" impression.

- **可续传列表混入 finish 中任务（beta.2）**：live 集合同时排除 `uploads` 与 `finishing_uploads`，已收满、正在推送的任务不再出现在断点续传列表。
  **Resumable list excludes finishing uploads (beta.2).** The live set now excludes both `uploads` and `finishing_uploads`, so fully received tasks awaiting background push no longer appear as resumable.

### 重要变更

- **流式 sudo 语义（beta.2）**：容器终端（`NonInteractive`）与日志跟随在 sudo 模式下先过规范化 allowlist；日志流额外要求已预热的 `sudo -n` 并拒绝只读连接，审计文本使用 `sudo docker ...` 形式。
  **Streaming sudo semantics (beta.2).** Container terminals (`NonInteractive`) and log-follow streams must pass the canonical allowlist in sudo mode; log streams additionally require a warmed `sudo -n` and reject read-only connections, and audit text uses the `sudo docker ...` form.

- **sudo 回落不再重放（beta.2）**：容器创建、动作与资源删除改用 `SudoAttempt`；提权管线在命令可能已执行后失败时不再回退 plain 重放。
  **No sudo fallback replay (beta.2).** Container create, actions and resource removal use `SudoAttempt`, so a command that may already have run is never replayed without sudo after an ambiguous failure.

- **显式 SSH 目标不再改道（beta.2）**：容器列表显式指定 SSH 连接时不再枚举其他会话或回落本地目标。
  **Explicit SSH targets no longer retarget (beta.2).** A container list bound to an explicit SSH connection no longer enumerates other sessions or falls back to local.

### 安全与验证

- 全部写入面沿用既有模型：只读连接拒绝、执行前审计、显式 sudo 一旦执行即终态、仅 daemon 权限失败回落 Quick Sudo；审计文本不含环境变量、命令参数、label 值、提交备注与 Compose 文件内容。legacy 标记仅按整行匹配；终端关闭墓碑移入状态锁，消除同 ID 重开竞态。
- 单测：后端 1719 通过，前端 331 文件 / 3249 用例；`clippy -D warnings`、`fmt --check`、typecheck、build 全通过。
- 真机：`scripts/smoke_docker_local.py` 与 `scripts/simulate_docker_workbench.py` 覆盖容器复制字段逐项断言、资源详情安全投影与真实 usedBy、3 MiB 文件分块下载 SHA-256 一致、Compose 全生命周期与引擎清理，结束后零残留。

## [0.7.20-beta.2] — 2026-12-08

预发布：在 beta.1 的 Docker 工作台基础上补齐容器复制、资源详情与容器文件下载，
并入文件夹粘贴、终端洪峰输出与传输进度修复。

Pre-release: on top of beta.1's Docker workbench, this adds container cloning,
resource details and container file download, plus fixes for folder pasting,
terminal output floods and transfer progress.

### 新功能与增强

- **容器复制**：容器行菜单新增「复制」，默认名 `<源名>-copy`。按 `docker inspect` 受控复制固定镜像 ID、命令、`KEY=value` 环境变量、用户、绝对工作目录、重启策略与非 Compose 标签；不复制端口、挂载、网络、特权、设备与资源限制。对话框提示环境变量/标签可能含敏感信息，且复制品不保留网络与挂载隔离。
  **Container clone.** A row action prefills `<source>-copy` and copies the pinned image ID, command, `KEY=value` environment entries, user, absolute working directory, restart policy and non-Compose labels from `docker inspect`, but never ports, mounts, networks, privileges, devices or resource limits. The dialog warns that env/labels may contain secrets and that network/mount isolation is not preserved.
- **资源详情**：镜像/卷/网络行新增详情弹窗。镜像只投影安全字段（不含 `Config.Env` 与构建历史），卷不返回驱动 `Options`，网络展示 IPAM 与已挂接容器，并按 `docker ps -a --filter` 计算 usedBy。
  **Resource details.** Image/volume/network rows gain a details dialog. Images project safe fields only (no `Config.Env` or build history), volumes omit driver `Options`, networks show IPAM and attached containers, and usedBy is computed with `docker ps -a --filter`.
- **容器文件下载**：文件页签每个文件行新增下载；按 4 MiB 分块调用只读 `docker/files/download`（默认 4 MiB、上限 8 MiB），优先流式写入宿主 `fileTransfer`，缺失时合并后 `saveFile`，浏览器环境回落 Blob 下载，带进度与错误提示。
  **Container file download.** Each file row can be downloaded in 4 MiB chunks through the read-only `docker/files/download` (4 MiB default, 8 MiB cap). Chunks stream to the host `fileTransfer` when available, otherwise merge into `saveFile`, with a Blob fallback in browsers plus progress and error reporting.

### 修复

- **SFTP 粘贴文件夹被上传为同名文件（#353）**：Finder/资源管理器复制的目录占位不再按普通文件上传；粘贴入口同步读取 `getAsFileSystemHandle()` 并递归目录树，与拖拽文件夹共用建目录、重复目标策略与进度卡，纯文件粘贴行为不变。
  **Pasting a folder uploads its tree (#353).** Directory placeholders from Finder/Explorer are no longer uploaded as regular files; the paste entry point reads `getAsFileSystemHandle()` synchronously and walks the tree, sharing the drag-and-drop folder pipeline (directory creation, duplicate-target policy, progress card). Plain-file paste is unchanged.
- **终端洪峰输出压垮宿主桥（#352）**：SSH 读循环改为有界合帧（64 KiB 或 8 ms 先到者 flush），同流连续 chunk 合并、流切换先排空；55 MiB 日志过桥帧数 86,296 → 986（约 87.5 倍），尾部输出顺序与标记不丢。
  **Terminal output floods are batched (#352).** The SSH read loop now batches with a 64 KiB / 8 ms bound, merging consecutive same-stream chunks and flushing before a stream switch. A 55 MiB log drops from 86,296 to 986 host-bridge frames (~87.5×) with output order and trailing markers intact.
- **不定态传输阶段恒显 0%（#352）**：`staging`/`compressing`/`decompressing`/`ready` 阶段隐藏百分比，与进度条的不定态划分一致，避免字节行先爬满再重新爬升的「上传跑两遍」观感。
  **Indeterminate transfers no longer show 0% (#352).** `staging`/`compressing`/`decompressing`/`ready` hide the percentage, matching the indeterminate bar and removing the "upload runs twice" impression.
- **可续传列表混入 finish 中任务**：live 集合同时排除 `uploads` 与 `finishing_uploads`，已收满、正在推送的任务不再出现在断点续传列表。
  **Resumable list excludes finishing uploads.** The live set now excludes both `uploads` and `finishing_uploads`, so fully received tasks awaiting background push no longer appear as resumable.

### 重要变更

- **流式 sudo 语义**：容器终端（`NonInteractive`）与日志跟随在 sudo 模式下先过规范化 allowlist；日志流额外要求已预热的 `sudo -n` 并拒绝只读连接，审计文本使用 `sudo docker ...` 形式。
  **Streaming sudo semantics.** Container terminals (`NonInteractive`) and log-follow streams must pass the canonical allowlist in sudo mode; log streams additionally require a warmed `sudo -n` and reject read-only connections, and audit text uses the `sudo docker ...` form.
- **sudo 回落不再重放**：容器创建、动作与资源删除改用 `SudoAttempt`；提权管线在命令可能已执行后失败时不再回退 plain 重放。
  **No sudo fallback replay.** Container create, actions and resource removal use `SudoAttempt`, so a command that may already have run is never replayed without sudo after an ambiguous failure.
- **显式 SSH 目标不再改道**：容器列表显式指定 SSH 连接时不再枚举其他会话或回落本地目标。
  **Explicit SSH targets no longer retarget.** A container list bound to an explicit SSH connection no longer enumerates other sessions or falls back to local.

### 安全与验证

- 解析与竞态加固：legacy 标记仅按整行匹配；终端关闭墓碑移入状态锁，消除同 ID 重开竞态。
- 单测：后端 1719 通过，前端 331 文件 / 3249 用例；`clippy -D warnings`、`fmt --check`、typecheck、build 全通过。
- 真机：容器复制字段逐项断言（固定镜像/命令/env/user/workdir/重启策略/label，排除端口/挂载/网络）；资源详情安全投影与真实 usedBy；3 MiB 文件分块下载 SHA-256 与容器内 `sha256sum` 一致。

## [0.7.20-beta.1] — 2026-12-07

预发布：Docker 工作台能力对齐参考插件。容器、镜像、卷与网络、引擎清理与
Compose 五块补齐，跨十批提交。

Pre-release: the Docker workbench catches up with the reference plugin across
containers, images, volumes and networks, engine cleanup and Compose.

### 新功能与增强

- **Docker 资源视图**：浮窗一级页签扩展为容器 / 镜像 / 卷 / 网络 / Compose / 引擎。镜像按 id 合并多标签，卷与网络展示驱动/范围/挂载点，搜索按空白分词 AND；卷与网络支持创建（名称/驱动/label 校验）与删除。
  **Docker resource views.** The window now has containers / images / volumes / networks / Compose / engine tabs. Images merge tags by id, volumes and networks show driver/scope/mountpoint, search is whitespace-token AND, and volumes/networks can be created (name/driver/label validation) and removed.
- **镜像操作**：拉取、推送、导出为 `.tar`（引擎主机绝对路径）、打标签、按标签删除、层历史。推送沿用引擎已有的 registry 登录；导出不经过 sidecar 转发大文件。
  **Image operations.** Pull, push, export to a `.tar` on the engine host, tag, delete one tag and inspect layer history. Push reuses the engine's registry login; export never streams large blobs through the sidecar.
- **容器增量**：创建（名称/镜像/命令/环境变量/端口/挂载/网络/重启策略）、重命名、暂停/恢复、提交为镜像（仓库/标签/备注/暂停开关，备注不入审计）。
  **Container additions.** Create (name/image/command/env/ports/mounts/network/restart policy), rename, pause/resume and commit to an image (repository/tag/message/pause; the message never reaches the audit log).
- **引擎清理**：`docker system df` 概览与按目标清理（已停止容器 / 悬空镜像 / 未使用卷 / 未使用网络 / 构建缓存）。先预览对象与可回收空间，执行要求显式确认并携带预览数量，引擎侧漂移即拒绝。
  **Engine cleanup.** `docker system df` overview plus per-target prune (stopped containers, dangling images, unused volumes, unused networks, build cache). Preview lists objects and reclaimable space; execution needs explicit confirmation and the previewed count, and is refused when the engine drifted.
- **Compose**：项目清单（名称/状态/配置文件）与受控动作 stop/restart/down/up；`up` 使用绝对 `.yml`/`.yaml` 文件并可选 `--build`，`down` 保留项目卷。
  **Compose.** Project listing (name/status/config files) with controlled stop/restart/down/up; `up` takes an absolute `.yml`/`.yaml` file and optionally `--build`, while `down` keeps project volumes.

### 安全与验证

- 全部写入面沿用既有模型：只读连接拒绝、执行前审计、显式 sudo 一旦执行即终态、仅 daemon 权限失败回落 Quick Sudo；审计文本不含环境变量、命令参数、label 值、提交备注与 Compose 文件内容。
- 单测：后端 1683 通过，前端 324 文件 / 3211 用例；`clippy -D warnings`、`fmt --check`、typecheck、build 全通过。
- 真机：`scripts/smoke_docker_local.py` 覆盖各方法非法参数门禁；`scripts/simulate_docker_workbench.py` 跑通 Compose up/list/restart/stop/down、卷网络创建删除、容器 create→commit→export→清理与清理预览，结束后零残留。

## [0.7.19] — 2026-12-06

正式版，汇总 beta.1～beta.6：只读连接 Quick Sudo 逐条确认 · Docker 面板 sudo 模式与空状态 · sz 下载兼容 lrzsz 0.13.x 与重复定位修复 · 补全菜单交互与删空恢复 · 多格式预览引擎升级。

Stable release rolling up beta.1–beta.6: per-command Quick Sudo approval on read-only connections, Docker panel sudo mode and empty state, sz downloads with lrzsz 0.13.x plus duplicate-reveal fix, completion menu interaction and restore-after-clear, and the multi-format preview engine upgrade.

### 新功能与增强

- **只读连接上的 Quick Sudo 逐条确认（beta.6）**：只读连接新增连接级开关「只读连接允许 sudo」（`allow_read_only_sudo`，默认关闭）。开启后，终端输入 sudo 命令时 sidecar 先通过 `ssh/auto-sudo/approval-required` 把即将执行的命令原文交给工作台，用户确认后才注入本次密码或 TOTP，并照常发 `ssh/auto-sudo` 审计事件；拒绝、回到 shell 提示符或手动键入都会作废请求。裸 `Password:` 仍需 sudo 上下文；SFTP、Docker、extract 与内部 sudo 写入继续拒绝。
  **Per-command Quick Sudo approval on read-only connections (beta.6).** An opt-in `allow_read_only_sudo` switch makes sudo work behind a per-command confirmation: the sidecar emits `ssh/auto-sudo/approval-required`, injects the password or TOTP only after the workbench approves, and still emits the `ssh/auto-sudo` audit event. Denial, a returned shell prompt or manual typing cancels the request; bare `Password:` still requires sudo context, and SFTP, Docker, extract and internal sudo writes stay blocked.

- **Docker 面板 sudo 模式（beta.2）**：Docker 浮窗新增显式 sudo 开关（仅 SSH 目标）；未加入 docker 组但配置了 Quick Sudo 的连接可以 root 查看与操作容器，一次性命令走 sudo-first（复用连接级 sudoers 白名单，密码只走 stdin），流式日志与容器终端只接受预热的 `sudo -n`。
  **Docker panel sudo mode (beta.2).** An explicit sudo switch on SSH targets lets connections outside the docker group list and mutate containers as root; one-shot commands go sudo-first through the connection's sudoers allowlist with the password kept on stdin, while streaming logs and container terminals only accept a pre-warmed `sudo -n`.

### 修复

- **Docker 容器列表空状态（beta.3）**：列表为空或筛选无结果时显示图标、说明与清空筛选提示，七语文案同步。
  **Docker container list empty state (beta.3).** The list now shows an icon, explanation and clear-filter hint in all seven locales.

- **sz 下载兼容 lrzsz 0.13.x（beta.2）**：修复 ZCRCW 帧尾不回 ZACK、每文件只接受一个 ZDATA 头导致的传输卡死，0.12.20 与 0.13.1 均可落盘。
  **sz downloads work with lrzsz 0.13.x (beta.2).** ZCRCW frame ends are ACKed and fresh ZDATA headers stay accepted until ZEOF, restoring transfers for both 0.12.20 and 0.13.1.

- **sz 下载后重复打开下载目录（beta.4）**：post-ZFIN 容错收尾与正常完成收尾都触发 `local/reveal`；完成收尾改为一次性，补齐回归测试（#350）。
  **sz downloads reveal the folder once (beta.4).** Completion finalisation is now one-shot, so the download directory opens once (#350).

- **补全菜单交互（beta.1）**：`↑`/`↓` 循环切换时高亮项自动滚入可视区并解除 hover 预选；默认高亮第 0 项可由 `Tab` 直接填充（不再停在公共前缀边界）；`↑` 召回历史或改写后删空当前行会自动恢复命令建议，新增 `LineTrustTracker` 兼容 CJK 双宽字符、ConPTY 重绘、`\b \b` 擦除与右侧 `RPROMPT`。
  **Completion menu interaction (beta.1).** The highlighted item scrolls into view when cycling and hover pre-selection is disarmed; `Tab` accepts the default-highlighted first item instead of stalling at the common-prefix boundary; clearing the line after history recall or editing restores suggestions via a new `LineTrustTracker` that tolerates CJK widths, ConPTY repaints, `\b \b` erasure and a fixed `RPROMPT`.

- **多格式预览引擎升级至 `@file-viewer/*@3.3.7`（beta.5）**：14 个包统一升级，并修正 `FileViewerPreview` 向 `:type` 误传原始 MIME（导致核心拼出 `.application/pdf`）的问题，按文件名与 `extensionForMime` 传入归一化扩展名。
  **Multi-format preview engine upgraded to `@file-viewer/*@3.3.7` (beta.5).** All 14 packages are upgraded, and `FileViewerPreview` now passes normalized extensions to `:type` instead of raw MIME strings.

## [0.7.19-beta.6] — 2026-12-06

### 新功能与增强

- **只读连接上的 Quick Sudo 逐条确认**：只读连接新增连接级开关「只读连接允许 sudo」（`allow_read_only_sudo`，默认关闭）。开启后，在终端输入 sudo 命令时不再直接失效：sidecar 先通过 `ssh/auto-sudo/approval-required` 事件把即将执行的命令原文交给工作台，用户确认后才注入本次 sudo 密码或 TOTP，并照常发 `ssh/auto-sudo` 审计事件；拒绝、回到 shell 提示符或手动键入都会作废该请求。裸 `Password:` 仍需 sudo 上下文，通用自定义提示词在只读连接上不自动应答。SFTP、Docker、extract 与内部 sudo 写入仍保持只读拒绝；工作台 `ssh/exec` 仅在携带用户确认标记时放行。
  **Per-command confirmation for Quick Sudo on read-only connections.** Read-only connections gain an opt-in "Allow sudo on read-only connections" switch (`allow_read_only_sudo`, default off). When on, a sudo command typed in the terminal no longer fails outright: the sidecar emits `ssh/auto-sudo/approval-required` with the exact command, and only injects the sudo password or TOTP after the workbench confirms, still emitting the `ssh/auto-sudo` audit event. Denial, a returned shell prompt, or manual typing cancels the request. Bare `Password:` prompts still require sudo context, and generic custom hints are not auto-answered on read-only connections. SFTP, Docker, extract, and internal sudo writes remain blocked; workbench `ssh/exec` only passes with the explicit confirmation flag.

## [0.7.19-beta.5] — 2026-12-05

### 优化与修复

- **升级多格式预览引擎至 `@file-viewer/*@3.3.7` 并修复 `:type` 扩展名语义**：将 14 个 `@file-viewer/*` 依赖从 `3.1.2` 统一升级至 `3.3.7`（改善电子表格网格与多格式渲染）；修正 `FileViewerPreview` 向 `@file-viewer/vue3` 传递 `:type` 时误传原始 MIME（导致核心拼出 `.application/pdf`）的问题，改为按文件名与 `extensionForMime` 传入归一化扩展名；同步解除单测中的 `3.1.2` 硬编码路径并补齐回归测试。
  **Upgrade `@file-viewer/*` to `3.3.7` and fix `:type` extension contract.** Upgraded all 14 `@file-viewer/*` packages from `3.1.2` to `3.3.7`, fixed `FileViewerPreview` to pass normalized file extensions instead of raw MIME strings to `:type` (avoiding `.application/pdf` lookup failures), removed the hardcoded `3.1.2` test path, and added regression tests.

## [0.7.19-beta.4] — 2026-12-03

### 修复

- **sz 下载后重复打开下载目录**：同一次 sz 下载的 post-ZFIN 容错收尾与正常完成收尾都会触发 `local/reveal`，导致下载目录被打开两次。完成收尾改为一次性，只有真正完成收尾的路径播报并定位目录；补齐回归测试（#350）。
  **sz downloads reveal the folder once.** The post-ZFIN tolerance path and the normal completion path both called `local/reveal`, opening the download directory twice for one transfer. Completion is now one-shot: only the path that actually finalizes the transfer announces and reveals it, with a regression test (#350).

## [0.7.19-beta.3] — 2026-12-03

### 修复

- **Docker 容器列表空状态**：容器列表为空时不再留白，列表区居中显示容器图标、「没有容器」与说明；筛选无结果时显示「没有匹配当前筛选的容器」及清空筛选提示，七语文案同步。
  **Docker container list empty state.** An empty container list no longer renders blank: the list area now centres a container icon, "No containers" and a hint, while a filtered-out list shows "No containers match the current filter" with a clear-filter hint, in all seven locales.

## [0.7.19-beta.2] — 2026-12-02

### 新功能与增强

- **Docker 面板 sudo 模式**：Docker 浮窗新增显式 sudo 开关（仅 SSH 目标可用）。未加入 docker 组、但连接已配置 Quick Sudo 时，可直接以 root 查看与操作容器；一次性命令走 sudo-first（复用连接级 sudoers 白名单，密码只走 stdin），动作/文件写删只在提权管线本身不可用时回退 plain，命令一旦实际执行不会重复；流式日志与容器终端只接受已预热的 `sudo -n`，密码不进入 PTY 或日志流。本地目标在调用 CLI 前拒绝。
  **Docker panel sudo mode.** The Docker window now has an explicit sudo switch for SSH targets: connections that are not in the docker group but have Quick Sudo configured can list and mutate containers as root. One-shot commands go sudo-first through the connection's sudoers allowlist with the password kept on stdin; destructive actions and file writes fall back to plain only when the sudo pipeline itself is unavailable, and never re-run a command that already executed. Streaming logs and container terminals only accept a pre-warmed `sudo -n`, so the password never reaches the PTY or logs. Local targets are rejected before any CLI call.

### 修复

- **sz 下载兼容 lrzsz 0.13.x**：修复远端 `sz` 在 ZRPOS 后首个数据块以 ZCRCW 结束并要求 ACK 时传输永久卡在首块的问题——zmodem.js 0.1.10 对帧尾子包不回 ZACK，且每个文件只接受一个 ZDATA 头；现通过依赖补丁让 ZCRCW 也回 ZACK、并在 ZEOF 前持续接受新的 ZDATA 头，lrzsz 0.12.20 与 0.13.1 均可正常落盘。
  **sz downloads work with lrzsz 0.13.x.** Fixed the transfer stalling on the first data block when the remote `sz` ends it with ZCRCW and waits for an ACK: zmodem.js 0.1.10 skipped the ZACK for frame-end subpackets and accepted only one ZDATA header per file; the dependency patch now ACKs ZCRCW and keeps accepting fresh ZDATA headers until ZEOF, restoring downloads for both lrzsz 0.12.20 and 0.13.1.

## [0.7.19-beta.1] — 2026-12-02

### 修复

- **补全菜单高亮跟随滚动**：修复 `↑`/`↓` 切换补全菜单（含首尾循环跳转）时高亮项可能落在可视区外的问题；补全菜单与命令建议浮层现在会在选中项或高度约束变化后就近滚动当前项，并同步解除 hover 预选，避免列表程序化滚动把另一行带到静止鼠标下方触发 `mouseenter` 反向抢选。
  **Completion menu highlight follows scrolling.** Fixed the highlighted completion item dropping out of view when cycling the menu with `↑`/`↓` (including wrap-around); the completion menu and command-suggestion popover now scroll the active option into view after selection or height changes, and disarm hover pre-selection so programmatic scrolling can't let a row under a resting mouse steal the selection.

- **默认高亮项可直接 Tab 填充**：移除未按 `↑`/`↓` 时 `Tab` 只推进最长公共前缀、到公共边界静默吞键的门控——默认视觉高亮的第 0 项现在可由 `Tab` 直接接受（例如 `docker ps ` 下按 `Tab` 直接填入首项，不再停在 `docker ps -` 无响应），与菜单底部「Tab 填充」提示一致；保留同一请求两段渲染（静态候选 + 异步合并）期间对用户已选条目的锚定。
  **Tab accepts the default-highlighted item.** Removed the gate that made `Tab` advance only the longest common prefix (silently swallowing the key at the prefix boundary) until arrow keys were pressed: the visually highlighted first item is now accepted directly by `Tab` (e.g. under `docker ps `, `Tab` fills the first suggestion instead of stalling at `docker ps -`), matching the menu's fill hint; anchoring of an explicit user selection across a request's two-phase render (static candidates + async merge) is preserved.

- **删空当前行自动恢复补全**：`↑` 召回历史或改写当前行后删空提示符行，命令建议现在会自动恢复——新增 `LineTrustTracker` 在可信空行首键快照逻辑提示符行切片（兼容 CJK 双宽字符、ConPTY 空宽格重绘、`\b \b` 空格擦除与右侧固定 `RPROMPT`），回显落定且无在途输入时核验屏幕切片，光标左右两侧均回到初始空提示符状态才恢复可信态并重新补全，杜绝单次退格或 `Home`/`Ctrl+A` 误恢复。
  **Completion restores after clearing the line.** After `↑` history recall or rewriting the current line, clearing the prompt line now restores command suggestions: a new `LineTrustTracker` snapshots the logical prompt-line slice on the first keystroke of a trusted empty line (tolerating CJK wide characters, ConPTY empty-cell repaints, `\b \b` space erasure and a fixed right `RPROMPT`), verifies the on-screen slice once echo settles with no in-flight input, and only restores trust when both sides of the cursor are back to the initial empty-prompt state — so a single backspace or `Home`/`Ctrl+A` never falsely triggers a refill.

## [0.7.18] — 2026-12-01

### 新功能与增强

- **Docker 容器管理独立浮窗（beta.1）**：容器列表/详情分栏（日志/文件/终端/资源四页签），首轮自动以日志打开运行中的容器，分栏 25%–70% 可拖拽或方向键调整；容器终端与日志流复用工作台终端的宿主主题、配色方案、字体与行为设置（补 Unicode 11 宽度表与 OSC 10/11 颜色应答），实时跟随；资源页改为 CPU/内存仪表盘 + 网络/IO 趋势卡片（复用 MetricsPanel 曲线与格式化口径），按容器保留约 3 分钟采样。
  **Detachable Docker container window (beta.1).** Container list + detail split with Logs/Files/Terminal/Resources tabs, auto-opening a running container's logs on first launch, split width 25%–70% draggable or arrow-key adjustable; container terminal and log streams reuse the workbench terminal's host theme, colour scheme, font and behaviour settings (plus the Unicode 11 width table and OSC 10/11 colour replies) and follow live; the Resources tab becomes a CPU/memory dashboard plus network/IO trend cards (MetricsPanel curves and formatting), keeping about 3 minutes of samples per container.

- **SFTP 传输提速与健壮性（beta.2）**：目录下载并行车道（2000 个小文件 260s → 16s，含 100MiB 文件的目录 44s → 2s），树扫描逐层并发，并发上传不再互相排队；小文件上传 ~6 → ~4.2 个往返（尺寸校验改同句柄 FSTAT，完整性不减）；≥200 文件整包车道解包改为带心跳的监工作业（按「无进展」判停，3GiB 归档实测通过），传输面板新增解包进度卡片，失败/取消自动清理暂存，BusyBox/无 tar 服务器自动回退逐文件车道；修复自动 gzip 目录下载在本地多出 `name (1).ext` 重复副本。
  **SFTP transfer speed and robustness (beta.2).** Folder downloads move to parallel lanes (2,000 small files 260s → 16s; with a 100 MiB file 44s → 2s), tree scanning is level-parallel, and concurrent uploads stop queueing; small-file uploads drop from ~6 to ~4.2 round trips (same-handle FSTAT size check, integrity unchanged); ≥200-file archive unpacking runs under a heartbeat supervisor that stops on lack of progress (verified with a 3 GiB archive), with an unpack progress card in the transfer panel, staging cleanup on failure/cancel, and automatic per-file fallback on BusyBox or tar-less servers; fixed auto-gzip folder downloads leaving duplicate `name (1).ext` copies locally.

- **连接更快、更可见（beta.2）**：每 5s 自动探测连接延迟（SSH keepalive 层，不产生终端输出，断线显示「—」），常驻 SFTP 侧栏连接名行/连接信息弹层/监控卡片，连接信息新增耗时分解；会话建立提速（shell 探测与终端 channel 并发打开、加密私钥解码与拨号并行、多地址主机 RFC 8305 错峰竞速，300ms RTT 下首屏快约 250–370ms），认证请求顺序与错误文案不变，提供降级开关 `DBX_SSH_SERIAL_SHELL_PROBE` / `DBX_SSH_DISABLE_KEY_PREFETCH`。
  **Faster, more visible connections (beta.2).** Latency is probed every 5 seconds at the SSH keepalive layer (no terminal output, "—" when disconnected) and pinned in the SFTP sidebar, the connection-info popover and monitor cards, with a new timing breakdown; session setup is faster (the shell probe opens concurrently with the terminal channel, encrypted-key decoding runs in parallel with dialling, multi-address hosts race per RFC 8305; first prompt lands ~250–370ms sooner at 300ms RTT); auth order and error wording unchanged, with `DBX_SSH_SERIAL_SHELL_PROBE` / `DBX_SSH_DISABLE_KEY_PREFETCH` fallback switches.

- **监控与分屏（beta.2）**：多选连接分屏打开（≤20，同一窗格组），卡片头部重排并展示延迟，批量命令可勾选/排除分屏窗格并显示目标数，分屏布局记忆，scrollback 组内均摊（19 窗格灌满渲染内存约 -379MB），<500px 自动单列。
  **Monitor and split panes (beta.2).** Open multiple selected connections as split panes (≤20 in one pane group) with rearranged card headers showing latency, batch commands that include/exclude split panes with target counts, remembered split layouts, scrollback amortised across the group (~-379MB render memory with 19 panes flooded), and a single column below 500px.

- **连接与会话设置（beta.2）**：每连接「连接后执行命令」（`startup_commands`，只读连接不执行）；连接级「禁用自动键入」（`disable_auto_input`）+ 会话自动键入正向证据门（#108，本地模拟堡垒机复现并验证，真实堡垒机待反馈）；SFTP 快捷键可自定义并新增 `F5`/上一级/新建文件夹；sudo 车道识别目录软链并进入（#330）；连接后自动拉取主目录/侧栏根展开失败不再误弹「SFTP 操作失败」（#209）。
  **Connection and session settings (beta.2).** Per-connection "run after connect" (`startup_commands`, skipped on read-only connections); connection-level "disable auto-typing" (`disable_auto_input`) plus a positive-evidence gate for session auto-typing (#108, reproduced and verified against a local simulated bastion, real-bastion feedback pending); remappable SFTP shortcuts with new `F5`/parent/new-folder; the sudo lane recognises and enters directory symlinks (#330); auto-fetching the home directory after connect no longer pops a spurious "SFTP operation failed" (#209).

- **命令补全中文（beta.2，#263）**：zh-CN 下 161 个命令、约 1 万条中文描述（缺省回退英文，其余语言不受影响）；新纳入 kubectl/systemctl/tmux/tar/apt/docker-compose/rsync/go/pip 等 12 个 spec，译表欢迎社区 PR（`docs/FIG_DESC_I18N.zh-CN.md`）。
  **Chinese command completion (beta.2, #263).** 161 commands with about 10,000 Chinese descriptions under zh-CN (falls back to English by default; other languages unaffected); 12 new specs incl. kubectl/systemctl/tmux/tar/apt/docker-compose/rsync/go/pip; translation PRs welcome (`docs/FIG_DESC_I18N.zh-CN.md`).

- **UI 瘦身（beta.2）**：单文件 UI 26.87MB → 20.93MB（gzip 7.24MB → 5.96MB，约 -22%/-18%），DOMContentLoaded 约 -13.5%（语料去重：worker 按需向主线程取 spec；依赖重复长字面量构建期去重）；代价：每命令首次补全 +~4ms。
  **UI slimming (beta.2).** Single-file UI 26.87MB → 20.93MB (gzip 7.24MB → 5.96MB, ~-22%/-18%), DOMContentLoaded ~-13.5% (corpus dedup: workers fetch specs from the main thread on demand; build-time dedup of repeated dependency literals); trade-off: +~4ms first completion per command.

### 修复（beta.3）

- **Docker 面板终端配色跟随**：修复容器终端与日志面板未识别 `data-dbx-theme` / `data-theme` 导致深色宿主下误选浅色配色方案、同窗口修改插件终端配色/字号/行为不实时联动的问题；切换主题或外观时就地实时生效。
  **Docker terminal colour following.** Fixed the container terminal and log panes misdetecting `data-dbx-theme` / `data-theme` (picking light schemes on dark hosts) and not following same-window changes to plugin colour scheme, font size or behaviour; theme/appearance changes now apply in place, live.

- **Docker 面板日志页签布局**：修复日志页签首次在隐藏态挂载导致网格 `0×0` 错乱、非 PTY 日志流缺少 EOL 转换出现阶梯错位、快速切换页签时异步停止竞态误销毁新打开日志终端的问题。
  **Docker log tab layout.** Fixed the Logs tab mounting hidden at `0×0` with a broken grid, staircase line breaks from missing EOL conversion on non-PTY log streams, and a fast-tab-switch race where stopping the previous stream disposed the newly opened log terminal.

- **监控面板字体与字号联动**：修复正文受全局 `12px` 根字号影响偏小（`8.25px–9px`）且不跟随插件字体设置的问题；默认 `13px` 插件字号现对齐 `16px` 监控设计基准，随插件字号等比缩放并联动自定义字体族（含 CJK 回退链）。
  **Monitor font scaling.** Fixed monitor body text rendering undersized (`8.25px–9px` under the `12px` root) and ignoring plugin font settings; the default `13px` plugin font size now maps to the `16px` design grid, scaling proportionally and following custom font families (incl. the CJK fallback chain).

- **MCP 可视终端发送与回显**：补齐 `--mcp` stdio 下 `ssh_terminal_input` 的本地桥接转发及 `runInTerminal` 连接名解析；修复无头 `dbx mcp` 未动态重读 `agent-modes.json`、未将 `ssh_terminal_input` 与可见终端路由的 `ssh_exec`/`ssh_exec_sudo` 转发至 DBX 终端 UI 的问题（`_dbxBridgeHop` 与 `workbench_hosted` 双重防环，只读门/灾难命令门/sudo 白名单门保持双重执行）。
  **MCP visible-terminal send and echo.** Added the missing `--mcp` stdio app-bridge forwarding for `ssh_terminal_input` and `runInTerminal` connection-name resolution; fixed headless `dbx mcp` neither reloading `agent-modes.json` nor relaying `ssh_terminal_input` and terminal-routed `ssh_exec`/`ssh_exec_sudo` into the DBX terminal UI (double loop guards, with the read-only / destructive-command / sudo-whitelist gates enforced both before the bridge and on the DBX side).

### 重要变更

- **MCP 工具面**：`ssh_multi_exec` 移除（工具 16 → 15），调用返回迁移提示（改用并行 `ssh_exec`）；多主机聚合执行保留在工作台「批量命令」。依赖旧提示词的外部 agent 需迁移。
  **MCP tool surface.** `ssh_multi_exec` is removed (16 → 15 tools); calls return a migration hint (use parallel `ssh_exec`); multi-host aggregate execution lives in the workbench "batch commands". External agents relying on the old prompt need to migrate.

## [0.7.18-beta.3] — 2026-12-01

### 修复

- **Docker 面板终端配色与日志布局**：修复 Docker 终端与日志面板未识别 `data-dbx-theme` / `data-theme` 导致深色宿主下误选浅色配色方案、以及同窗口调整插件配色/字体/行为时不实时联动的问题；修复容器日志页签首次在隐藏态挂载导致网格错乱、缺少 `\n` 换行转换出现阶梯错位，以及快速切换页签时异步停止竞态误销毁新终端的问题。
  **Docker terminal colours and log layout.** Fixed the Docker terminal and log panes misdetecting the host theme (`data-dbx-theme` / `data-theme`) and failing to follow live plugin colour-scheme, font and terminal-behaviour changes; fixed the container Logs tab opening at `0×0` while hidden, staircase line breaks from missing EOL conversion, and a tab-switch race where stopping the previous stream disposed the newly opened terminal.

- **监控面板字号与字体联动**：修复监控面板受全局 `12px` 根字号影响默认正文偏小（`8.25px–9px`）且不跟随插件字体设置的问题；现默认 `13px` 插件字号对齐 `16px` 监控设计基准，随插件字号等比缩放并联动自定义字体族。
  **Monitor panel font scaling.** Fixed the monitor panel rendering undersized text (`8.25px–9px` under the `12px` root) and ignoring plugin font settings; the default `13px` plugin font size now maps to the `16px` design grid, scaling proportionally with font-size overrides and following custom font families.

- **MCP 可视终端发送与回显**：修复 `--mcp` stdio 下 `ssh_terminal_input` 未纳入桥接转发列表导致无法向打开的 DBX 终端发送输入，以及 `dbx mcp`（无头 sidecar）下未动态重读 `agent-modes.json` 且未将 `ssh_terminal_input` 与可见终端路由的 `ssh_exec` / `ssh_exec_sudo` 转发至 `DBX.app` 终端 UI 的问题。
  **MCP visible-terminal input and echo.** Fixed `ssh_terminal_input` missing from `--mcp` stdio app-bridge forwarding, and fixed headless `dbx mcp` sidecars neither reloading `agent-modes.json` on toolbar toggles nor relaying `ssh_terminal_input` and terminal-routed `ssh_exec` / `ssh_exec_sudo` calls into the open `DBX.app` terminal UI.

## [0.7.18-beta.2] — 2026-12-01

- **SFTP 传输提速与健壮性（预发布）**。目录下载改为并行车道（2000 个小文件 260s → 16s，含 100MiB 文件的目录 44s → 2s），树扫描逐层并发，会话级 SFTP 去互斥后并发上传不再互相排队；修复自动 gzip 的目录下载会在本地多出 `name (1).ext` 重复副本；单个小文件上传由约 6 个往返降到约 4.2 个（尺寸校验改为同句柄 FSTAT，完整性不减）；≥200 个文件的整包车道解包改为带心跳的监工作业，按「无进展」而非总时长判停，3GiB 归档实测通过，传输面板新增解包进度卡片，失败/取消会清理暂存，BusyBox 与无 tar 的服务器自动回退逐文件车道。
  **SFTP transfer speed and robustness (prerelease).** Folder downloads use parallel lanes (2,000 small files 260s → 16s; a folder with a 100 MiB file 44s → 2s), tree scanning is level-parallel, and dropping the session-level SFTP mutex stops concurrent uploads queueing behind each other. Fixed auto-gzip folder downloads leaving duplicate `name (1).ext` copies locally; a small-file upload drops from about 6 to about 4.2 round trips (the size check now uses FSTAT on the same handle, so integrity is not weakened). The ≥200-file archive lane now unpacks through a heartbeat supervisor that gives up on lack of progress rather than total time (verified with a 3 GiB archive), the transfer panel shows an unpack progress card, failures and cancellations clean up staging, and BusyBox or tar-less servers fall back to the per-file lane automatically.

- **连接更快、更可见**。每 5 秒自动探测连接延迟（SSH keepalive 层，不产生终端输出），断线/失败显示「—」，常驻显示在 SFTP 侧栏连接名行、连接信息弹层与监控卡片；连接信息新增耗时分解。会话建立提速：shell 探测与终端 channel 并发打开、加密私钥解码与拨号并行、多地址主机名按 RFC 8305 错峰竞速、非 RSA 密钥不再白等 RSA 哈希探测、首屏提示符窗口收紧（300ms RTT 下首屏快约 250–370ms）。认证请求顺序与错误文案不变，并提供降级开关 `DBX_SSH_SERIAL_SHELL_PROBE`、`DBX_SSH_DISABLE_KEY_PREFETCH`。
  **Faster, more visible connections.** Connection latency is probed every 5 seconds at the SSH keepalive layer (no terminal output), shows "—" when disconnected or failing, and is pinned in the SFTP sidebar, the connection-info popover and monitor cards; connection info gains a timing breakdown. Session setup is faster: the shell probe opens concurrently with the terminal channel, encrypted private keys decode in parallel with dialing, multi-address hosts race per RFC 8305, non-RSA keys no longer wait on the RSA hash probe, and the first-prompt quiet window is tighter (about 250–370 ms faster to first prompt at 300 ms RTT). Authentication request order and error text are unchanged; the escape hatches are `DBX_SSH_SERIAL_SHELL_PROBE` and `DBX_SSH_DISABLE_KEY_PREFETCH`.

- **监控与分屏**。多主机对照、跨主机互传与批量执行（V2）；监控面板多选后可「分屏打开」（最多 20 个，进同一窗格组），卡片头部重排并展示延迟，批量命令可勾选/排除分屏窗格并显示目标数，分屏布局（列数与顺序）可记忆；分屏组按总预算均摊 scrollback，19 个窗格灌满后渲染进程内存约 -379MB；窄于 500px 时强制单列。
  **Monitor and split panes.** Multi-host comparison, cross-host transfer and batch execution (V2); the monitor panel can open a multi-selection as split panes (up to 20, one pane group), cards get a re-laid-out header with latency, batch commands can include or exclude split panes and show the target count, and the split layout (columns and order) is remembered. Scrollback is shared across a split group by total budget (about 379 MB less renderer memory with 19 panes filled), and the grid collapses to one column below 500 px.

- **连接与会话设置**。新增每连接「连接后执行命令」（`startup_commands`，只读连接不执行）；新增连接级「禁用自动键入」（`disable_auto_input`）及会话自动键入的正向证据门——针对堡垒机菜单会把 hook 安装行当作输入而自动进入某台主机的问题（#108，已在本地模拟堡垒机上复现并验证，真实堡垒机仍待用户反馈）。SFTP 面板快捷键可自定义并新增 F5 刷新、上一级、新建文件夹；sudo 车道列目录现在也能识别目录软链并进入（#330）；连接后自动拉取主目录、自动展开侧栏树根失败时不再弹全局「SFTP 操作失败」横幅，手动操作仍有反馈（#209）。
  **Connection and session settings.** New per-connection "run after connect" commands (`startup_commands`; not run on read-only connections); new per-connection "disable auto-typing" (`disable_auto_input`) plus a positive-evidence gate before any session auto-typing, addressing bastion menus that read the hook-install line as input and drop into a host (#108; reproduced against a local simulated bastion, real bastions still await user feedback). SFTP panel shortcuts are customizable with new F5 refresh, parent folder and new folder; the sudo lane now recognizes directory symlinks and can enter them (#330); failures of the automatic home-directory fetch and sidebar root auto-expand after connecting no longer raise the global "SFTP operation failed" banner, while manual actions still report errors (#209).

- **命令补全中文描述（#263）**。zh-CN 下命令补全弹窗的描述改为中文，覆盖 161 个命令、约 1 万条（git、docker、kubectl、systemctl、tar、apt、rsync、aws 顶层、各类网络与文本工具等），缺失项回退英文，其余语言不受影响；为此新纳入 kubectl、systemctl、tmux、tar、apt、docker-compose、rsync、go、pip 等 12 个运维常用 spec。译表独立成文件，欢迎社区 PR 增补（见 `docs/FIG_DESC_I18N.zh-CN.md`）。
  **Chinese descriptions for command completion (#263).** Under zh-CN, completion descriptions are shown in Chinese for 161 commands and about 10,000 entries (git, docker, kubectl, systemctl, tar, apt, rsync, top-level aws, common network and text tools, and more), falling back to English where missing; other locales are unaffected. Twelve commonly used ops specs (kubectl, systemctl, tmux, tar, apt, docker-compose, rsync, go, pip and more) were added to the corpus for this. Translation tables are separate files and community PRs are welcome (see `docs/FIG_DESC_I18N.zh-CN.md`).

- **界面体积瘦身**。单文件 UI 由 26.87MB 降到 20.93MB（gzip 7.24MB → 5.96MB，约 -22% / -18%），DOMContentLoaded 约 -13.5%：FIG 语料不再在主 bundle 与 inline worker 中各存一份，改为 worker 按需向主线程取；构建期去重依赖里重复的长字符串字面量。首次键入某命令的补全多约 4ms。
  **Smaller UI bundle.** The single-file UI shrinks from 26.87 MB to 20.93 MB (gzip 7.24 MB → 5.96 MB, about -22% / -18%) and DOMContentLoaded improves by about 13.5%: the FIG corpus is no longer embedded twice (main bundle and inline worker; the worker now fetches specs from the main thread on demand), and repeated long string literals in dependencies are deduplicated at build time. The first completion for a given command costs about 4 ms more.

- **⚠️ MCP 工具面变更**。`ssh_multi_exec` 已从 MCP 工具面移出（工具数 16 → 15，不再出现在 `tools/list`）；调用会返回迁移提示，请改用并行 `ssh_exec`。多主机聚合执行仍保留在工作台「批量命令」中。依赖旧提示词的外部 agent 需要迁移。
  **⚠️ MCP tool surface change.** `ssh_multi_exec` has been removed from the MCP tool surface (16 → 15 tools, no longer listed in `tools/list`); calling it returns a migration hint to use parallel `ssh_exec` instead. Multi-host aggregate execution remains in the workbench "Batch commands". External agents relying on the old prompt need to migrate.

## [0.7.18-beta.1] — 2026-11-29

- **Docker 容器管理独立浮窗（预发布）**。容器列表与详情分栏（日志 / 文件 / 终端 / 资源四页签），首轮自动以日志打开运行中容器，分栏可拖拽或用方向键调整（25%–70%）；容器终端与日志流复用工作台终端的宿主主题、配色方案、字体覆盖、Unicode 11 宽度表与 OSC 10/11 颜色应答，宿主切主题或改字号时就地跟随；资源页改为 CPU / 内存仪表盘 + 网络 / IO 趋势卡片，按容器保留 3 分钟采样；窄分栏下页头折行、页签去图标、资源页单列、文件页收起类型/大小并上下堆叠预览；确认弹窗回退默认 `docker` CLI，portal 弹层恢复既定宽度，容器终端重开前清理旧会话输出。
  **0.7.18-beta.1 (prerelease).** Docker now has its own floating window with a list/detail split (logs, files, terminal, resources); the first running container opens on Logs automatically and the split is resizable by drag or arrow keys (25%–70%). The container terminal and log stream reuse the workbench terminal's host theme, colour schemes, font overrides, Unicode 11 width table and OSC 10/11 colour replies, following live theme and font-size changes. The resource tab mirrors the metrics panel with CPU/memory gauges plus network/IO trend cards and per-container three-minute history. Narrow splits wrap the detail header, drop tab icons, collapse the monitor to one column and stack the file preview while hiding type/size columns; the confirm dialog falls back to the default `docker` CLI, portaled dialogs/popovers regain their intended widths, and reopening a container PTY clears stale output.

## [0.7.17] — 2026-11-28

- **0.7.17 正式版**。汇总 beta.1～beta.2：只读连接禁止命令执行与终端注入（P0 安全加固——原只读命令白名单可被进程替换、重定向与带写参数的动词穿透，只读连接现为 inspection-only，巡检走 `sftp_list_dir` / `sftp_stat` / `sftp_read_file`）；SFTP 跨会话传输「发送到会话…」——右键把选中的文件/文件夹经前端中继泵到其他在线服务器，进度/取消/暂停全在传输面板，文件夹按 cp -r 语义整树中继、目标侧逐级建目录（#334）；修复撞名上传「自动重命名」策略**静默覆盖远端同名文件**的数据丢失 bug——`sftp/rename-unique` 探测极性在 10 月加固批次被改反，撞名烧满 999 次探测后失败、前端回落原名，慢链路上表现为任务长时间停在「等待中」（#337）；修复 sz 下载 ~10MB 文件进度走完无任何反馈——完成结算早于落盘保存，成功提示被静默跳过而文件其实已存盘（#336）；SFTP 面板快捷键 `F2` 重命名 / `Delete` 删除（面板空白焦点下也生效）+ 传输 tab 改叫「传输」、上传设置独立分组（#337）。
  **0.7.17 stable.** Includes beta.1–beta.2: read-only connections now refuse command execution and terminal injection (P0 — the old read-only whitelist was unsound against process substitution, redirection, and read-looking verbs with mutating arguments; inspection belongs to `sftp_list_dir` / `sftp_stat` / `sftp_read_file`); cross-session transfer "Send to session…" relays selected files and folders to another live server with progress/cancel/pause in the transfer panel and cp -r semantics for whole-folder trees (#334); fixed a data-loss bug where same-name uploads silently overwrote the remote file under the default auto-rename policy — the rename-unique probe was inverted, burning 999 LSTAT probes per collision with minutes-long "queued" stalls on slow links (#337); fixed missing sz download completion feedback on ~10MB files, where the completion settled before the in-flight save and the notice was silently skipped even though the file did land on disk (#336); SFTP panel shortcuts F2 rename / Delete delete (also when no row is focused) with the transfer tab renamed "Transfer" and upload settings grouped separately (#337).

## [0.7.17-beta.2] — 2026-11-28

### 修复
- **撞名上传「自动重命名」恢复让位语义（数据丢失修复）**：默认策略下撞名上传会**静默覆盖远端同名文件**——`sftp/rename-unique` 的「存在/缺失」探测在 10 月加固批次中被改反（sudo 车道语义正确、冒烟恰好只测 sudo 车道，回归漏网）：撞名时烧满 999 次 LSTAT 后必然失败（慢链路上任务长时间停在「等待中」），前端回落原名直接覆盖（#337）。恢复「首个空闲候选」语义（`report.pdf` → `report(1).pdf`），探测失败（权限等）仍如实上抛，绝不静默放行覆盖。
  **Same-name uploads under the default auto-rename policy silently OVERWROTE the remote file.** The rename-unique exists/absent probe was inverted since the October hardening batch (sudo-lane polarity was correct and smoke only covered that lane, so the regression slipped through): every collision burned 999 LSTAT probes and failed — minutes-long "queued" stalls on slow links — and the frontend fell back to the original name. First-free-candidate semantics restored; probe failures still surface as errors instead of overwriting (#337).

- **sz 下载完成反馈不再丢失**：~10MB 文件下载进度走完后没有任何提示——接收会话在 `session_end` 即结算，落盘保存（同步 base64 + IPC）必输给 sz 的 ZFIN/"OO" 收尾往返，完成回调读到已保存计数为 0，成功提示与「在文件夹中显示」被静默跳过；**文件其实已经存盘**（#336）。现在完成结算等待全部在途落盘落账后再兑现；hostSave 通道从不计数的次生问题一并修复。
  **sz downloads of ~10MB showed no completion feedback.** The receive session settled at session_end before the in-flight save finished, so the success notice and reveal actions were silently skipped even though the file did land on disk (#336). Completion now waits for outstanding saves to settle, and the hostSave channel finally counts saved files.

### 新增
- **SFTP 跨会话传输「发送到会话…」**：右键把选中的文件/**文件夹**经前端中继泵送到其他在线服务器（#334 阶段 1+2）。目标会话 + 目标目录确认后后台传输，进度/取消/暂停全在传输面板；下载腿按原始字节拉取、上传腿按目标会话投递（与批量上传同通道），内存峰值单片；文件夹按 cp -r 语义整树中继——BFS 遍历（上限镜像后端扫描口径，symlink 不跟随防环）、目标侧逐前缀建目录，目标列表复用批量条会话刷新并过滤本地/只读/死会话。不新增 sidecar 方法，全复用既有管线。
  **Cross-session transfer: right-click → "Send to session…"** relays selected files and folders to another live server (#334 phase 1+2) with progress/cancel/pause in the transfer panel — a raw-byte download leg piped into the cross-connection upload lane with one-chunk memory footprint; folders relay whole trees (cp -r semantics, bounded BFS walk, symlinks not followed) with per-level directory creation on the target.

- **SFTP 面板快捷键 + 上传设置独立分组**：面板级 `F2` 重命名（单选）、`Delete` 删除（单选确认、多选批量确认），面板空白/工具栏按钮焦点下也生效（此前只有文件行持有焦点时才响应）；输入控件内不接管；快捷键页补默认键说明。传输 tab 改叫「传输」（不再叫「下载设置」），上传并发与「远端已有同名文件时」独立成「上传设置」组并前移（#337）。
  **SFTP panel shortcuts and regrouped upload settings.** F2 renames the single selection and Delete deletes (single confirm / multi batch) even when no row is focused; the transfer tab is renamed "Transfer" with upload concurrency and duplicate policy moved into a dedicated "Uploads" group, plus an SFTP shortcut note on the hotkeys page (#337).

## [0.7.17-beta.1] — 2026-11-26

### 安全
- **只读连接禁止命令执行与终端注入（P0）**：`ssh_exec` 与 `ssh_terminal_input` 在只读连接上直接拒绝，不再依赖"只读命令白名单"。该白名单对 shell 解析不 sound——进程替换（`cat <(rm -rf /tmp/x)`）、输入重定向，以及形似只读但带写参数的动词（`hostname <名>`、`date -s`、`uniq IN OUT`、`git log --output=FILE`、`file -C`、`ss -K`、`journalctl --flush`）都能穿透；`ssh_terminal_input` 的"纯控制字符"门也挡不住一个 `\r` 回车执行 PTY 里已有的输入。只读连接现为 inspection-only，巡检改用 `sftp_list_dir` / `sftp_stat` / `sftp_read_file`；`confirmDestructive` 不能覆盖只读，`ssh_multi_exec` 继续逐目标拒绝只读连接。
  **Read-only connections now refuse command execution and terminal injection (P0).** `ssh_exec` and `ssh_terminal_input` are rejected outright instead of relying on the read-only command whitelist, which is not sound against shell parsing: process substitution (`cat <(rm -rf /tmp/x)`), input redirection, and read-looking verbs with mutating arguments (`hostname NEW`, `date -s`, `uniq IN OUT`, `git log --output=FILE`, `file -C`, `ss -K`, `journalctl --flush`) all slipped through, while a single `\r` could run whatever the live PTY already held. Read-only connections are inspection-only now; use `sftp_list_dir` / `sftp_stat` / `sftp_read_file`. `confirmDestructive` cannot override read-only, and `ssh_multi_exec` keeps refusing each read-only target.

## [0.7.16] — 2026-11-26

- **0.7.16 正式版**。汇总 beta.1～beta.2：MCP 内联拨号支持出站代理——新增 `socksProxy`（SOCKS5）/ `httpProxy`（HTTP CONNECT）工具参数（可带用户名密码认证、互斥、与 `jumpHosts` 跳板链兼容），AI 直连只允许代理出网的机器不再失败，引用已保存连接仍由宿主 runtime 隧道端点接管（#324）；「下载到…」按连接记忆上次落点——手动选过的目录下次弹窗预填、目录选择器直接从该处打开，不再从「此电脑」根页重新导航，「设为默认地址」全局默认与其并行不冲突（#303 反馈）。
  **0.7.16 stable.** Includes beta.1–beta.2: inline MCP dials gain outbound proxy support — new `socksProxy` (SOCKS5) / `httpProxy` (HTTP CONNECT) tool parameters (optional auth, mutually exclusive, composable with the `jumpHosts` chain) so AI-driven connections to proxy-only hosts no longer fail, while saved-connection traffic keeps routing through the host runtime tunnel endpoint (#324); "Download to…" now remembers the last chosen folder per connection — the ask dialog prefills it and the folder picker opens there instead of the This-PC root page, with the global default-dir toggle running in parallel (#303 feedback).

## [0.7.16-beta.2] — 2026-11-25

### 新增
- **「下载到…」记忆上次落点**：手动选择下载目录后按连接（“项目”）记住该位置，下次下载询问弹窗预填、目录选择器直接从该处打开，不再每次从「此电脑」根页重新导航；「设为默认地址」全局默认与连接级记忆并行不冲突（#303 反馈）。

## [0.7.16-beta.1] — 2026-11-25

### 新增
- **MCP 内联拨号支持出站代理**：新增 `socksProxy`（SOCKS5）/ `httpProxy`（HTTP CONNECT）工具参数（可带用户名密码 Basic 认证，端口缺省 1080/8080，仅作用初始拨号，与 `jumpHosts` 跳板链兼容），AI 直连只允许代理出网的机器不再失败；引用已保存连接的路径仍由宿主 runtime 隧道端点接管，不受影响（#324）。

## [0.7.15] — 2026-11-23

- **0.7.15 正式版**。汇总 beta.1～beta.3：修复日志洪峰卡死（帧到达只入队、rAF 合帧排水 + 输入超时按拥塞处理不再误报重连，#302）与小文件上传兜底等待（watchdog 1s 起步退避、ACK 阶梯轮询，#305）；修复 Windows 本地终端上下方向键切历史乱行（PSReadLine 用 Ctrl+Home+Ctrl+End，#317）；批量命令支持多行粘贴（逐行执行、Shift+Enter 换行，#310）；修复远端 sz/ZMODEM 下载握手帧被合帧吞掉导致完全无反馈（按完整握手帧定界，#307）；修复空格密码无法保存并连接（#215）；MCP 工具无选择器调用改报「未选择连接」+ 连接发现指引，不再误导 AI 编造 host；识别 sudo-rs（Ubuntu 25.10+）密码提示；新增 SFTP 右键「下载到…」（#303）；终端可选关闭自动换行（默认列数 1000，全屏程序自动回退，#306）；工具栏 15 个次要按钮逐个可隐藏（#309）；快速分屏一键并行开满副屏（#304）；SFTP 上传在途窗口加深至 2MiB、ACK 滞后徽标（#237 Part 1）。
  **0.7.15 stable.** Includes beta.1–beta.3: log-flood freeze fix (frames enqueued then drained on rAF, input timeout treated as congestion instead of reconnect ladder, #302) and small-upload fallback waits (1s watchdog backoff, stepped ACK polling, #305); Windows local terminal ↑/↓ history recall no longer appends garbled lines (Ctrl+Home+Ctrl+End for PSReadLine, #317); batch commands accept multi-line paste executed line-by-line with Shift+Enter for manual breaks (#310); remote `sz`/ZMODEM downloads no longer stay silent when framing merges the handshake bytes (whole-handshake-frame delimiting, #307); space-only passwords save and connect (#215); MCP tool calls without a connection selector now report "No connection selected" with discovery guidance instead of misleading per-field errors; sudo-rs (Ubuntu 25.10+) password prompts recognized; SFTP right-click "Download to…" (#303); optional terminal line-wrap off with 1000-column default and automatic fullscreen fallback (#306); 15 secondary toolbar buttons individually hideable (#309); one-click quick split opening all remaining panes in parallel (#304); SFTP upload in-flight window deepened to 2MiB with an ACK-lag badge (#237 Part 1).

## [0.7.15-beta.3] — 2026-11-22

### 修复
- **Windows 本地终端上下方向键切历史乱行**：本地 PowerShell 经 shell
  integration 启用 Warp 式历史面板后，回填清行固定发 Ctrl+U——PSReadLine
  的 Windows 编辑模式（默认）不绑定该键，清行变 no-op，历史命令文本被
  追加到现有行上，↑↓ 越切越乱。现在按 shell 能力选择清行序列：
  PowerShell 用 Ctrl+Home+Ctrl+End（PSReadLine 默认绑定）、cmd 按行长退格、
  其余保持 Ctrl+U 语义；SSH 路径不受影响（#317）。

### 新增
- **快速分屏**：分屏悬浮工具条与终端右键菜单新增「快速分屏」——一次动作
  并行开满剩余副屏窗格（上限 3），与逐个点「+」同一条会话管线，单窗格
  失败只落本窗格断开态，不再逐个连点等待（#304）。

### 优化
- **SFTP 上传吞吐（Part 1）**：上传推送腿在途窗口从 512KiB 加深到 2MiB
  （64 深度 × 32KiB 分块，与 OpenSSH sftp -R 64 同量级；老服务器兼容模式
  不变），高 RTT 链路不再被「窗口/RTT」封顶；ACK 兜底等待期间传输卡片
  显示「确认滞后」徽标，不再长时间静默无反馈（#237，上传并发多流续做）。

## [0.7.15-beta.2] — 2026-11-21

### 修复
- **批量命令支持多行粘贴**：批量命令条此前是单行输入框，粘贴多行脚本时
  换行被浏览器丢弃、整段挤成一行执行。现改为自增高输入区：粘贴的每一行
  都会作为独立回车逐行进入远端 shell；Enter 发送、Shift+Enter 手动换行，
  ↑↓ 在多行文本内移动光标、首/末行才翻历史；草稿含换行时命令条自动增高
  并给终端让位，不遮挡末行（#310）。
- **sz 命令下载无任何反馈**：远端 `sz` 下载时状态条、进度、完成通知全不
  出现。根因是日志洪峰合帧优化（beta.1）把 ZMODEM 握手首帧与命令回显等
  尾随字节拼进同一批数据，zmodem.js 的会话检测静默失效且无法自愈。现在
  空闲阶段按完整握手帧定界喂入，字节逐个恰好送达一次，检测在任何合帧
  批次下都能触发（#307）。
- **空格密码无法保存并连接**：密码为一个空格（或含首尾空格）时「保存并
  连接」按钮置灰。原因是表单必填判定把空白统一视为未填；现在密码类字段
  仅空字符串才算缺失，空格密码完整保存、逐字生效；host/用户名等其他字段
  的空白仍视为未填（#215）。
- **MCP 无选择器调用误导 AI 编造连接**：外部 AI 调用 `ssh_exec_sudo` 等
  工具漏传连接选择器时，逐字段报 "Missing parameter: host" 会让 AI 误判
  host 必填并自行编造 host+username 重试。现在改报 "No connection
  selected" 并列出三条正确路径（含 `ssh_list_connections`），initialize
  的 instructions 同步下发「先发现连接、再传 connectionId」。

### 新增
- **工具栏按钮可配置隐藏**：设置 → 终端新增「工具栏按钮」分组，录制终端、
  端口映射、Docker、监控、审计日志等 15 个次要按钮逐按钮开关，默认全部
  显示（与现状零差异）；连接、SFTP、设置等核心入口保持常显（#309）。
- **sudo-rs（Ubuntu 25.10+）密码提示识别**：Ubuntu 25.10 起 sudo 换为
  Rust 重实现，提示变为 `[sudo: authenticate] Password:`，终端自动提权
  因此失灵。现在识别该提示并按经典 sudo 同等策略应答；`Login:` 等非密码
  消息不代答。
## [0.7.15-beta.1] — 2026-11-19

### 修复
- **大量日志输出卡死**：远端瞬间刷屏（ffmpeg 转码、构建日志）时终端冻结、
  稍后还可能误报重连。根因是每帧输出都同步跑完整条中间件链（zmodem 扫描、
  trzsz、OSC 解析、ANSI 剥离）吃满主线程，洪峰把输入通道一并压垮，输入超时
  被误判为失联触发重连。现在帧到达只入队，统一到 rAF 排水并把连续数据帧合并
  成单段后整链每帧只跑一遍；输入超时时若输出仍在到达，按拥塞处理、不再触发
  重连梯子（#302）。
- **小文件上传卡住很久才提示成功**：分片 ACK 或完成事件在宿主桥上偶发丢失
  时，兜底要等满 30s + 15s 轮询才结算。完成 watchdog 改 1s 起步逐级退避
  （15s 封顶），ACK 等待器改 3s 起步阶梯轮询、达标即放行；顺带修复大分片
  慢链路 30s 误判失败的隐性问题（#305）。

### 新增
- **右键「下载到…」**：单次下载直接指定保存目录，不必先去设置翻转「使用
  默认地址」——该能力本就存在，只是入口较深（#303）。
- **终端关闭自动换行**：设置 → 终端新增开关与列数（默认 1000）。开启后长行
  保持单行并横向滚动，适合查看日志/JSON/SQL；vim、htop 等全屏程序激活期间
  自动回退可视宽度，退出后恢复。主终端与分屏副终端行为一致（#306）。

## [0.7.14-beta.2.9] — 2026-11-13

### 修复
- **分屏窗格底部黑条**：每个副屏窗格底部出现一条全宽黑边。原因是 xterm 6.1-beta
  给 `.xterm-viewport` 的库默认背景为 `#000`，其矩形覆盖整个窗格，而 fit 按行高
  取整后的画面高度与窗格底边存在富余（最多一个行高），富余处露出黑底。主终端
  已有同款压底规则（beta.2.x 之前的 padding 环带修复），分屏窗格漏配——补上
  `.split-pane-host .xterm .xterm-viewport { background: var(--ssh-terminal-background) }`，
  与主终端观感一致（滚动条同步隐藏）。

## [0.7.14-beta.2.8] — 2026-11-13

### 调整
- **分屏工具条默认隐藏**：右下角三按钮悬浮条由「35% 半透明常驻」改为「默认
  完全隐藏（opacity: 0），悬停分屏区域或键盘聚焦时显形」。半透明常驻在深色
  终端上会被误认为是一条黑边；隐藏后分屏画面无任何附加痕迹，功能不变。

## [0.7.14-beta.2.7] — 2026-11-13

### 新增
- **批量上传（多目标会话）**：批量命令条新增「命令 / 上传」双模式切换（分段控件，
  目标勾选与结果浮条两模式共用）。上传模式与批量发送命令同一套交互：勾选多个
  目标会话 → 填写上传服务器路径（`~`/相对路径自动归一为绝对路径，上次目录记忆
  落 pluginStore）→ `<input type="file" multiple>` 选择本地文件（同名同大小去重，
  「文件（N）」弹窗可查看/移除/清空）→ 同名文件策略（覆盖 / 保留两者 / 跳过）→
  点击上传，逐目标逐文件投递到 `sftp/upload/*` 分块通道。
- **跨连接可用**：sidecar 的 `sftp/upload/*` 只按 sessionId 寻址（ensure_writable
  仅查只读门禁），批量上传把目标 sessionId 显式传进传输队列的 `uploadSource`——
  其他连接/标签页的存活会话同样能传（与 `ssh/terminal/batchInput` 同一寻址方式）。
  传输面板进度/暂停/取消、spool 暂存、压缩决策与普通上传完全同一条管线。
- **重名策略逐台判定**：多台服务器目录内容天然不同，`sftp/exists` /
  `sftp/rename-unique` 在每个目标上各判一次（跳过/保留两者），不拿一台的结果套
  全部；探测失败回落覆盖语义不阻断。
- **结果浮条**：上传中显示「正在上传 N/M · 文件 N/M · 目标 · 文件名」；结束后
  「N 成功 / M 失败 / K 跳过」逐行（目标 · 文件 · 原因），全部成功 3.5s 自动收起，
  与批量发送同语义。七语文案齐备（supplemental 追加块）。

### 验证
- vitest：新增 `lib/batchUpload.spec.ts` 13 项（目录归一/去重/目标筛选/汇总）；
  七语键集对齐、i18n 引用、popover 收口结构守卫、pluginStore 白名单同步后全绿
  （2256+ 项）。
- playwright + mock 宿主（`?rw=1` 可写夹具）端到端：切上传模式 → 路径预填
  `/home/demo` → 选 2 个文件（弹窗列出名称/大小/移除）→ 点上传 → 浮条
  「2 upload(s) completed」，传输面板出现任务卡。

## [0.7.14-beta.2.6] — 2026-11-13

### 优化（分屏工具条布局）
- **副屏工具条悬浮化**：分屏区底部的「切换排列 / 新增副屏 / 镜像其他会话」
  三个带文字按钮此前作为 flex 项参与布局——row（上下排列）模式下会挤占
  窗格横向空间，窗格多时按钮还会换行成一条高列（实测占掉 ~220px 宽）。
  现改为绝对定位悬浮在分屏区右下角的**纯图标**工具条（文案进 tooltip 与
  aria-label，无障碍不回退），仅 ~70×24px，不再占用任何窗格空间；平时
  35% 透明度常驻，悬停分屏区或键盘聚焦时完全显形。column / row 两模式
  行为一致，会话选择浮层（z=8）打开时工具条自动被覆盖。

## [0.7.14-beta.2.3] — 2026-11-13

### 修复
- **工作台白屏（宿主握手不落定）**：`main.ts` 的 boot 在 `await api.ready` /
  `host.getContext` 上无限等待，宿主与 sidecar 握手未走完时永久白屏且无任何报错。
  现两处均加 3s 超时兜底，超时用宿主同步注入的 `api.context` + 空对象挂载工作台
  （连接表单/工具条照常可用，后续 context/appearance 推送仍会补齐）。
- **补全 worker 起不来**：vendored `autocomplete-engine/parser.js` 在模块顶层给
  `window.resetCaches` / `window.listCache` 赋值，而该文件经 `?worker&inline` 在
  Worker 作用域求值（无 `window`）→ `ReferenceError: window is not defined`，
  worker 整个死掉。现加 `typeof window !== "undefined"` 护栏。
- **桥缺失兜底**：`window.dbxPlugin.workbench?.onClose` → 全链可选链，避免桥未注入时
  setup 抛 TypeError 直接白屏。

## [0.7.14-beta.2.4] — 2026-11-13

### 修复（白屏真因）
- **工作台白屏（setup 期 SecurityError）**：工作台 iframe 为
  `sandbox="allow-scripts"`（opaque origin），访问 `localStorage` 直接抛
  `SecurityError`。分屏 composable 在 setup 顶层裸读
  `localStorage.getItem("ssh-split-pane-width")`，异常中断整个 App 挂载 →
  永久白屏，且只留一条 `console.error`（外壳 webview 无 devtools 时不可见）。
  本地 dev/mock（localhost 有正常 origin）完全复现不到，故前两轮未命中。
  现改为 `readStoredSplitWidth()`：捕获异常回落默认 360px，列宽偏好不落盘也
  不影响分屏功能。
- **启动失败可视化**：`main.ts` 挂载改为 try/catch + `app.config.errorHandler`，
  首个 setup/render 异常直接绘制在 #app 内（含 message + stack），不再出现
  「白屏无提示」。仅在容器从未渲染成功时接管，运行期偶发错误不抢屏。

### 验证
- 模拟 opaque origin（`localStorage` getter 抛 SecurityError）+ mock 宿主：
  新构建 `#app` 完整挂载并显示工作台；同场景旧构建（2.2/2.3）`#app` 子节点为 0
  且控制台为 `SecurityError: Access is denied for this document.` —— 白屏原因
  闭环确认。

## [0.7.14-beta.2.5] — 2026-11-13

### 新增
- **分屏「上下排列」模式**：副屏区可贴底横排（主终端在上、副屏全宽在下，
  对标 CRT 上下 tiled），与既有「右列纵排」一键互切。副屏 footer 新增
  「切换排列」按钮，方向与两个轴向尺寸（列宽/区高）分别记忆落盘（沙箱
  安全读写）；分隔条按方向自动切换横/纵拖拽（区高 140–900px）。
- batch-bar / marker 底栏与副屏区共存：底部让位（两种模式都修，右列模式
  此前 footer 会被底栏盖住属潜在缺陷）。

### 验证
- opaque origin 模拟（localStorage 抛 SecurityError）+ mock 宿主下：
  column（width 360 / --dbx-split-width）↔ row（height 320 /
  --dbx-split-height）双向切换正常；batch-bar+marker 同开时副屏区底距
  66px、主终端 bottom 386px，几何一致无遮挡。

## [Unreleased]

## [0.7.14] — 2026-11-14

- **0.7.14 正式版**。汇总 beta.1～beta.2.9：分屏副终端（纵排/横排、镜像其他会话，对标 SecureCRT tiled sessions）；复制会话一级入口（免二次认证另开会话 tab，对标 clone session）；批量上传（多目标会话、重名策略逐台判定、跨连接投递）；VNC 支持 Tight 编码并改为整帧节拍修复逐行刷新（#276），VNC/RDP 独立连接与快速图标入口；TOTP 跨窗口轮换改为最久未选中 LRU；修复沙箱 opaque origin 下 localStorage SecurityError 导致的白屏（握手 3s 超时兜底、启动失败可视化）；修复分屏窗格底部黑条；Win7 本地终端不再拖死整个插件（ConPTY 预探测 + SDK worker 池全面 panic 隔离，#286）；终端 shell 集成脚本延迟到远端就绪后写入、消除提示符回显重复（#287）；覆盖上传每文件 6 次往返降为 3 次、覆盖耗时与首传对齐（#284）；预览模式持久化并支持 Ctrl/Cmd+S 保存、Esc 退出（#288）；exit 命令后关闭菜单栏不再重复建连（#285）；区分远端强杀与正常退出。
  **0.7.14 stable.** Includes beta.1–beta.2.9: split terminal panes (row/column layouts, session mirroring, SecureCRT tiled-sessions parity); one-click duplicate session over the already-authenticated transport (clone-session parity); batch upload to multiple target sessions with per-target duplicate-name policies; VNC Tight encoding with whole-frame pacing to fix line-by-line refresh (#276), standalone VNC/RDP connections with quick entry icons; TOTP cross-window rotation switched to a least-recently-used pick; sandbox white-screen fix for opaque-origin localStorage SecurityError (3s handshake timeout, visualized startup failure); split-pane bottom black-bar fix; Win7 no longer drags the whole plugin down (ConPTY pre-probe plus full panic isolation in the SDK worker pool, #286); shell-integration hook install deferred until the remote shell is ready, removing duplicated prompt echo (#287); overwriting uploads drop from 6 to 3 round-trips per file so overwrite matches fresh-upload timing (#284); preview mode persistence with Ctrl/Cmd+S save and Esc exit (#288); the menu bar closes after `exit` so connections are not re-established (#285); remote hard-kill is distinguished from clean exit.

## [0.7.14-beta.2.2] — 2026-11-13

- **分屏副终端（对标 SecureCRT tiled sessions）**。工具条新增「分屏终端」按钮：点击在当前工作台右侧展开分屏栏并自动打开第一个副屏终端——副屏经复制会话同款链路在**当前已认证 transport** 上另开 channel（独立 PTY、免二次认证/免堡垒机口令），最多 3 个副屏（主 + 3 = 4 路同屏）；分隔条可拖拽调整副屏列宽（偏好落 `ssh-split-pane-width`）。副屏底部提供「新增副屏」与「镜像其他会话」入口：后者从 `ssh/sessions/list` 挑选任意存活会话（含其他连接、其他标签页的会话）挂载为镜像窗格——输出按 sidecar 二进制帧的 sessionId 路由（replay 回填历史），输入经 `ssh/terminal/in/{id}` 直接驱动远端 PTY；镜像会话所有权仍在原工作台，原 tab 关闭后镜像窗格落断开态、不代替关闭。主会话断开时非镜像副屏联动落断开态；工作台拆除时本工作台打开的副屏会话随 `ssh/session/close` 清理。外观（字体/主题/回滚）与主终端同一套设置合成；七语文案齐备。已知边界：副屏为精简终端（无搜索/建议/ZMODEM/OSC 扩展、外观变更需重开窗格生效）；镜像窗格依赖宿主把插件二进制帧广播到全部 webview（与 boot-restore attach 同一通道假设），若宿主按 webview 收敛事件则镜像模式无效、同连接副屏不受影响。
  **Split terminal panes (SecureCRT tiled-sessions parity).** A new "Split terminal" toolbar button expands a pane column on the right of the workbench and opens the first split terminal over the **already-authenticated transport** (same chain as Duplicate session: independent PTY, no second login or jump-host OTP), up to 3 panes (main + 3 = 4-way); the divider is draggable (width persisted to `ssh-split-pane-width`). The footer offers "Add split pane" and "Mirror session": the latter mounts any live session from `ssh/sessions/list` (including other connections/tabs) as a mirrored pane — output is routed per sessionId from the sidecar's broadcast binary frames (replay backfills history), input drives the remote PTY via `ssh/terminal/in/{id}`; mirrored sessions stay owned by their original workbench, so closing the source tab lands the pane in a disconnected state instead of closing the session. When the main session disconnects, non-mirrored panes follow; workbench teardown closes panes opened by this workbench. Pane appearance (font/theme/scrollback) is synthesized from the same settings as the main terminal; all seven locales covered. Known edges: split panes are lean terminals (no search/suggestions/ZMODEM/OSC extensions; appearance changes apply to newly opened panes); mirrored panes rely on the host broadcasting plugin binary frames to all webviews (the same channel assumption as boot-restore attach) — if the host scopes events per webview, mirror mode is inert while same-connection panes keep working.

## [0.7.14-beta.2.1] — 2026-11-13

- **工具条直出「复制会话」（同连接多开终端 tab，对标 SecureCRT Clone Session）**。此前同一连接的多开入口只藏在「+」会话下拉里（新建会话 / 复制会话 / 命令会话），容易被误判为「一个连接只能开一个会话 tab」。现在工具条会话分组前新增一级「复制会话（免再次验证）」按钮：点击即在当前已认证 SSH transport 上另开 channel 打开独立工作台 tab（独立 PTY、独立回放缓冲、免二次认证与堡垒机动态口令），与下拉菜单里的同名项共用 `openCopiedSessionTab()`。未连接时按钮置灰，RDP/本地终端形态不显示。
  **First-class "Duplicate session" toolbar button for multiple terminal tabs per connection (SecureCRT Clone Session parity).** The multi-tab entries used to live only inside the "+" session dropdown, which read as "one connection = one session tab". A dedicated "Duplicate session (reuse login)" button now sits next to the session group: one click opens another workbench tab on the already-authenticated SSH transport (independent PTY and replay buffer, no second login or jump-host OTP). It reuses `openCopiedSessionTab()` — the same handler as the dropdown item. Disabled while disconnected; hidden for RDP/local terminal surfaces.

## [0.7.14-beta.2] — 2026-11-09

- **VNC/RDP 独立连接类型与快速图标入口（对标 local shell 双层结构）**。DBX 连接列表可直接创建 VNC 连接（主机/端口 5900/可选密码）与 RDP 连接（主机/端口 3389/用户名/密码/域/分辨率/证书策略/剪贴板，仍受「实验性 RDP」开关约束）；应用工具栏与命令面板新增 VNC、RDP 两个快速图标入口，无连接直开对应连接弹窗，取消或断开后落回可重连的空态卡片。RDP 首次连接被实验门拦截时覆盖层提供「启用并重试」一键出口（与设置页同一偏好键，持久化生效）。文案覆盖全部七种语言。
  **Dedicated VNC/RDP connection types and quick-connect toolbar icons, mirroring the local-shell two-layer entry structure.** VNC (host/port 5900/optional password) and RDP (host/port 3389/username/password/domain/resolution/certificate policy/clipboard, still gated by the experimental-RDP preference) can now be created directly in the DBX connection list. The app toolbar and command palette gain VNC and RDP quick-connect icons that open the matching connect dialog connectionless, landing on a reconnect card after cancel or disconnect. When the experimental gate blocks a first RDP session, the overlay offers one-click "Enable & retry" (same persisted preference key as Settings). All seven locales are covered.

- **VNC Tight/JPEG 编码与整帧下发落地**。随 0.7.14 线首发进发布物：服务端协商 Tight/JPEG 编码与整帧下发节拍，缩放三档（适应/拉伸/实际大小）与剪贴板 UTF-8 通道、剪贴板回声过滤一并交付。
  **VNC Tight/JPEG encoding and full-frame delivery shipped.** Lands in the 0.7.14 line: server-negotiated Tight/JPEG encoding with full-frame delivery cadence, three scaling modes (fit/stretch/actual), the UTF-8 clipboard channel and clipboard echo filtering.

## [0.7.14-beta.1] — 2026-11-08

- **窄屏 solo 布局下半空白修复**（#262, PR #278）。DBX 侧栏挤压使插件视口落入 <900px 断点时，SFTP 收起（solo）后窄屏列规则特异性 `(0,3,1)` 压过 solo 豁免 `(0,2,1)`，终端高度被钉死在 `var(--pane-split, 52%)` 回落值，下半整片空白；「始终上下」同样受影响。窄屏 solo 豁免叠加 `.panes--solo` 提升到 `(0,4,1)`，终端恢复全高；非 solo 两栏让位布局不变。
  **Fix half-screen blank area in narrow solo layout** (#262, PR #278). When the DBX side panel shrank the viewport below the 900px breakpoint, the narrow column rule `(0,3,1)` overrode the solo exemption `(0,2,1)`, pinning the terminal to the `--pane-split` fallback (52%) with the lower half blank (also affected "Always stacked"). The solo exemption now adds `.panes--solo` for `(0,4,1)` specificity; non-solo split layouts are unchanged.

- **VNC 画面逐条推进优化实验 A1**（#276, PR #279）。链路分析确认单在途 FramebufferUpdateRequest + 16ms 防抖 + 8ms poll 粒度导致扫描台阶数由轮次决定（解释了 JPEG/CopyRect/合并瓦片/调节拍均无效）。实验 A1：事件拉干后立即重发增量 `Refresh`（增量语义，无全量重刷风险），供 reporter 复现视频对比；若收益有限将继续 A2（并发多区域请求）与 B（同轮矩形合并，验证宿主桥 per-message 固耗）。
  **VNC refresh pipeline experiment A1** (#276, PR #279). Analysis showed single in-flight FramebufferUpdateRequest + 16ms debounce + 8ms poll made scan steps round-count bound (explaining why JPEG/CopyRect/tile-merge/cadence tuning had no effect). A1 sends the next incremental Refresh immediately after draining events (incremental semantics, no full-refresh storm) for reporter validation; A2 (concurrent region requests) and B (merge rects per round to probe host-bridge per-message overhead) follow if needed.

## [0.7.13] — 2026-11-06

- **0.7.13 正式版**。汇总 beta.1～beta.7：sudo 密码不再误注入 `docker login`/`mysql -p` 等同形密码提示（安全修复）；SFTP 双击文件行为可设为直接编辑（设置·传输·文件浏览，默认预览）；路径栏提交文件路径转预览并修复后续 ENOTDIR；VNC 会话可发送 Ctrl+Alt+Del；上传即时占位卡；传输历史显示时间与耗时；sz/ZMODEM 下载后自动定位落盘目录（桌面端改为直接落下载目录）；自动重连后回到原工作目录；终端「半屏」自愈看门狗；vi 普通模式粘贴经 bracketed paste 完整落盘；预览滚动条常驻、sz 大文件不再误判会话失效、Windows stdio 按平台定位 app-data、补齐 MCP 工具 manifest 权限；终端点击焦点加固与 Docker 面板本地目标。
  **0.7.13 stable.** Includes beta.1–beta.7: sudo credentials are no longer injected into look-alike prompts from `docker login` / `mysql -p` and friends (security fix); SFTP double-click can open files directly in edit mode (Settings → Transfer → File browsing, default stays preview); the path bar opens file paths in preview with the follow-up ENOTDIR fixed; VNC sessions can send Ctrl+Alt+Del; instant upload placeholder cards; transfer-history timestamps; sz/ZMODEM downloads land in the download folder automatically (desktop behavior change); automatic return to the previous working directory after reconnect; a self-healing watchdog for half-screen terminals; bracketed paste for vi normal mode; persistent preview scrollbars, a sz large-transfer false-failure fix, per-platform Windows app-data and MCP manifest permissions; terminal focus hardening and a local-target Docker panel.

## [0.7.13-beta.7] — 2026-11-06

- **sudo 密码不再误注入其他交互式程序（安全修复）**。`docker login`、`podman login`、`gh auth login`、`mysql -p`、`ssh-add` 等程序的裸 `Password: ` 提示与 sudo 提示逐字符相同，旧的终端自动应答逻辑会把它当作 sudo 提示，无条件注入 sudo 密码：既让这些程序登录必然失败，也把 sudo 口令泄漏给了它们。现在改为只有当操作者刚提交的命令行确实是 sudo 调用时才自动应答；sudo 之外的一切密码提示一律透传给用户手动输入。
  **Sudo credential no longer leaks to other interactive programs (security fix).** Bare `Password: ` prompts from `docker login`, `podman login`, `gh auth login`, `mysql -p`, `ssh-add` and friends are byte-identical to sudo's prompt, and the terminal auto-responder used to inject the configured sudo credential into any of them — breaking those logins and leaking the secret. The auto-answer now fires only when the operator's just-submitted command line is actually a sudo invocation; every non-sudo prompt passes through for manual entry.

## [0.7.13-beta.6] — 2026-11-06

- **路径栏提交文件后不再报 ENOTDIR（#268 跟进）**。beta.5 实测反馈：路径栏提交文件路径打开预览后，路径栏仍停留在文件路径；编辑保存触发的列表刷新拿它继续 list → `Failure: …: not a directory`。现在 stat 确认是文件后，路径栏回退父目录并立即重载列表——路径栏/列表/预览三者状态一致，保存后的刷新落在父目录、能看到刚改的文件。注：该修复原计划随 beta.5 发布，但漏合入 main，beta.5 不含；本次随 beta.6 补上。
  **No more ENOTDIR after committing a file path (#268 follow-up).** beta.5 field feedback: after the path bar opened a file in preview, it kept showing the file path, and the save-triggered list refresh listed the file again → `Failure: …: not a directory`. Once stat confirms a file, the path bar now falls back to the parent directory and reloads immediately — path bar, listing and preview stay consistent, and the post-save refresh lands in the parent directory showing the just-edited file. Note: this fix was intended for beta.5 but was accidentally left out of main; it ships in beta.6.

## [0.7.13-beta.5] — 2026-11-06

## [0.7.13-beta.4] — 2026-11-05

- **VNC 支持发送 Ctrl+Alt+Del（#264）**。Windows Server 登录界面需要 CAD 解锁，但本机系统/宿主把该组合键拦截，到不了插件。VNC 会话运行时画布右上角新增常驻「发送 Ctrl+Alt+Del」按钮，按 SAS 语义显式发送按键序列（三键按下后逆序释放），与实体键盘等效。
  **Send Ctrl+Alt+Del in VNC sessions (#264).** Windows Server lock screens need CAD, but the local OS/host webview swallows the chord before it reaches the plugin. A persistent "Send Ctrl+Alt+Del" button now sits at the top-right of the canvas while a VNC session runs, emitting the SAS key sequence (three keys down, released in reverse order) — equivalent to a physical keyboard.
- **上传即时占位卡（#272）**。大文件拖入后，传输面板在重名预检与 upload/start 多次往返期间是一段空白，让人误以为拖拽没成功。现在拖入即显示「排队中」卡片（文件名 + 大小），start 返回后无缝切换为真实进度。
  **Instant upload placeholder cards (#272).** After dropping a large file, the transfer panel showed nothing until the duplicate check and upload/start RPC round-trips completed, which looked like a failed drop. A "queued" card (name + size) now appears immediately and swaps seamlessly into the real progress card once the task starts.
- **传输历史卡片显示时间（#269）**。历史条目按「状态 · 大小 · 时间」三段展示传输开始时间（本地时区），悬停显示耗时。
  **Timestamps in transfer history (#269).** History entries now show the transfer start time (local timezone) as status · size · time, with the duration on hover.
- **SFTP 路径栏提交文件路径转预览（#268）**。路径栏输入文件路径回车时不再抛 `SFTP operation failed` 原始错误串：补一次 stat，文件直接以双击同款入口打开预览（预览内可「在外部编辑器中打开」，保存自动回传）；目标确为目录（如权限拒绝）或 stat 失败时维持原错误横幅。
  **Path bar opens files in preview (#268).** Pressing Enter on a file path in the SFTP location bar no longer surfaces a raw `SFTP operation failed` banner: a follow-up stat opens the file in the preview pane (same entry as double-click, with the external-editor menu inside); if the target really is a directory (e.g. permission denied) or the stat fails, the original banner is kept.

## [0.7.13-beta.3] — 2026-11-05

- **sz/ZMODEM（含 trzsz）下载后自动定位落盘目录修复（#245）**。0.7.11 起宣传的「收完自动在系统文件管理器定位下载目录」在桌面版实际不会触发：下载走了宿主 fileTransfer 保存通道，而自动定位与完成通知里的「在文件夹中显示」依赖 sidecar 本机落盘通道返回的本机路径——桌面版上这条路径不会被走到。现在三条下载链路（SFTP / sz / trzsz）统一落盘通道优先级：本机可落盘优先走 sidecar（下载目录设置、「每次询问」、「在文件夹中显示」全部生效），仅 web/docker 无本机文件系统时走宿主 fileTransfer 流式保存，最后浏览器/宿主 saveFile 兜底。**行为变化**：桌面端 sz/trzsz 保存从「逐文件弹原生保存框」变为「直接落下载目录（与 SFTP 一致）」。
  **Auto-reveal for sz/ZMODEM (and trzsz) downloads fixed (#245).** The auto-reveal promised since 0.7.11 never fired on desktop: downloads went through the host fileTransfer channel, while reveal and the "reveal in folder" button depend on the local path returned by the sidecar sink. All three download lanes (SFTP / sz / trzsz) now share one sink-priority contract — local sidecar sink first (download-dir preference, ask-each-time and reveal all work), host fileTransfer only for web/docker, browser/host saveFile as the last resort. **Behavior change**: on desktop, sz/trzsz saving switches from a per-file native save dialog to landing directly in the download directory (same as SFTP).
- **终端「半屏」自愈看门狗（#262）**。宿主切换标签页时沙箱 iframe 短暂脱离，一次终端尺寸同步可能被静默吞掉或被零尺寸守卫丢弃，回切后不再有触发信号，行列停在旧值、内容只占窗口一角。新增看门狗周期比对终端实际行列与容器应有行列，失配即自动补偿 refit（约 1 秒内自愈），不依赖宿主可见性事件。
  **Terminal fit watchdog (#262).** When the host switches tabs, the sandboxed iframe detaches briefly and one terminal resize sync can be silently dropped; after returning, no signal fires again and the terminal keeps stale rows/columns, rendering only part of the pane. A watchdog now compares the proposed geometry with xterm's actual rows/columns and compensates with a refit on mismatch (~1s self-heal), independent of host visibility events.
- **自动重连后回到原工作目录（#270）**。连接中断自动重连后，新 shell 从 home 目录启动，用户不注意会在错误路径下操作。现在重连成功后自动 `cd` 回断开前的工作目录：路径取自终端 OSC 7 / OSC 633 / OSC 1337 上报（跨重连存活），经单引号转义与控制字符守卫后走输入队列注入，与用户键入同通道；无法确定路径时静默保持现状行为。同时修复重连提示误读 SFTP 面板路径的问题，七语提示改为「已回到原目录」。
  **Restore the working directory after auto-reconnect (#270).** After an auto-reconnect the fresh shell started in home. The terminal now automatically `cd`s back to the pre-disconnect directory: the path comes from the terminal-side OSC 7 / OSC 633 / OSC 1337 reports, is single-quote escaped with control-character guards, and is injected through the same input queue as user keystrokes; when no path is known the previous behavior is kept. Also fixed the reconnect notice reading the SFTP panel path instead of the terminal cwd; notices in all seven languages now say "restored working directory".

## [0.7.13-beta.2] — 2026-11-03

- **vi/vim 普通模式粘贴首部被吃修复（#260）**。在 vi 编辑器里粘贴多行文本时，开头若干字节会丢失、只剩中段（如粘 5 行只剩 `T=2` 起的内容）。根因是粘贴的字节在远端处于 vi 普通模式时被逐字解释成编辑命令（`D/B/X/_` 是命令，`S` 还会清行并进入插入模式），并非丢数据。现在终端在远端协商开启 bracketed paste（DECSET 2004，vim 8+ 默认支持）后会把粘贴自动包上 `CSI 200~…201~`，vim 将其整体按粘贴对象处理，普通模式粘贴也能完整落盘；重跑最近命令等「仿键入」通道仍然裸发，保证回车立即执行。老版 nvi 等不协商 2004 的编辑器请先按 `i` 进入插入模式再粘贴。
  **vi normal-mode paste truncation fixed (#260).** Pasting multi-line text into vi/vim could eat leading bytes and keep only the middle segment. Root cause: with the remote in vi normal mode, pasted bytes were interpreted as editor commands — not data loss. The terminal now wraps paste bytes in bracketed-paste sentinels (`CSI 200~…201~`) whenever the remote negotiates mode 2004 (default since vim 8+), so even normal-mode paste lands intact. The imitative-typing lane (rerun last command) stays unwrapped so the trailing Enter executes immediately. Legacy editors that never negotiate 2004 (e.g. old nvi) still need insert mode (`i`) before pasting.

## [0.7.13-beta.1] — 2026-11-02

- **用户反馈四项修复（#243/#254/#253/#255）**。文件预览滚动条改为常驻可见（此前 thin 值在新版 Chromium/WebKit 引擎下被回退成闲置隐藏的系统 overlay 滚动条）；sz/ZMODEM 大文件传输不再因补发缓存洪溢误判会话失效，改为跳到最新输出并保持连接；Windows stdio 模式按平台定位 app-data（`%APPDATA%\com.dbx.app`），不再需要手动设置 `DBX_APP_DATA_DIR`；补齐 4 个 MCP 工具的 manifest 权限声明（`ssh_close`、`ssh_list_known_hosts`、`ssh_list_connections`、`ssh_remove_known_host`），AI 授权页恢复全部 16 个工具。
  **Four community-reported fixes.** Preview scrollbars are now persistently visible (a non-auto `scrollbar-width` had disabled the custom scrollbar styling in newer Chromium/WebKit engines). Large sz/ZMODEM transfers no longer kill the session when the replay buffer overflows — the terminal resyncs to the latest output instead. Windows stdio mode resolves the app-data directory per platform (`%APPDATA%\com.dbx.app`), so `DBX_APP_DATA_DIR` is no longer required. The manifest now declares permission levels for the four missing MCP tools, restoring all 16 tools on the AI authorization page.

- **终端焦点加固（#247）与 Docker 面板本地目标**。点击终端宿主时在捕获阶段显式聚焦输入区，规避宿主 WebView 下 WebGL 画布层吞掉焦点传递的输入失效；Docker 面板支持本地/SSH 目标模式，本地终端场景直接查看本机容器。
  **Terminal focus hardening and Docker local target.** Clicking the terminal host now focuses the xterm input area in the capture phase, working around WebView focus loss on the WebGL canvas layer. The Docker panel gains a local/SSH target mode so the local terminal scenario inspects the machine's own containers.

## [0.7.12] — 2026-10-30

- **监控与运维体验全面升级**。服务器指标改为紧凑卡片与逐核视图，CPU 与网络共用 1 秒采样窗口，GPU/NPU 探测并行且最多等待 3 秒；进程和 Docker 表格统一使用 UI Table 组件，固定操作列并支持横向滚动；网络接口移除误导性的相对峰值进度条，折叠零流量虚拟接口；权限码支持一键显示/隐藏，隐藏后文件名与图标单行居中并记住偏好。
  **Monitoring and operations experience upgraded.** Server metrics now use compact cards and per-core views, with CPU and network sharing a 1-second sampling window and parallel GPU/NPU probes capped at 3 seconds. Process and Docker tables share the UI Table component, sticky actions and horizontal scrolling. Misleading relative-rate bars and idle virtual interfaces are removed from the network view. POSIX permissions can be toggled with a persisted preference, collapsing file names and icons into a centered single-line row when hidden.

- **终端与界面清理**。移除与终端重复的“运行命令”弹窗，插件显示名调整为 SSH，避免加载时出现“终端 · 终端”；修复进程工具栏对齐和 Tabs 选中态。
  **Terminal and UI cleanup.** Removes the redundant Run Command dialog, renames the plugin display to SSH to avoid a duplicated Terminal · Terminal loading label, and fixes process-toolbar alignment and tab selection styling.

## [0.7.11] — 2026-10-28

- **0.7.11 正式版**。汇总 beta.1～beta.3：MCP 只读控权加固与后台任务日志移入操作系统临时目录；SFTP 大文件下载并发多流提速；连接后自动启用已保存端口映射；sz/ZMODEM 完成后自动定位下载目录；终端路径补全、缓存编辑范围与动态候选调度修复；文件预览恢复滚动条。
  **0.7.11 stable.** Includes the beta.1–beta.3 changes: stronger MCP read-only enforcement and OS-temp storage for background task logs; concurrent multi-stream downloads for large SFTP files; automatic startup of saved port forwards on connect; automatic reveal of the download folder after sz/ZMODEM; terminal path-completion, cached edit-range and dynamic-generator fixes; and restored scrollbars in file previews.

- **SFTP 交互与连接生命周期优化**。文件列表改为响应式比例列与双行名称，权限以 POSIX 符号显示，文件类型解析忽略 URL 查询参数与 fragment；目录树、快捷路径与拖拽上传的视觉层级统一。连接改名后 tab 标题实时跟随并保留多会话编号；旧会话因连接编辑失效时使用最新配置重建，不再停留在回附错误，重建前清理旧终端缓冲避免登录信息堆积；主动删除连接仍不自动重连。
  **SFTP interaction and connection lifecycle improvements.** The file list now uses responsive proportional columns and two-line names, shows POSIX permissions, and ignores URL query strings and fragments when resolving file types; the directory tree, quick paths and drag-upload presentation share a consistent visual hierarchy. Tabs now follow connection renames while preserving session numbers. When editing a connection invalidates the old session, the workbench reconnects with the latest configuration instead of parking on an attach error, clearing the old terminal buffer so login banners do not accumulate; intentional connection deletion still does not trigger reconnects.

- **Windows 连接导入修复**。修复 Windows 原生导入文件选择对话框，并正确解码 Xshell 导出包中的 GBK 中文条目名。
  **Windows connection import fixes.** Fixes the native import picker on Windows and decodes GBK Chinese entry names in Xshell export archives correctly.

- **宿主基线与版本标识**。`engines.dbx` 提升为 `>=0.6.59`：当前 MCP `tools/access` 声明由该版本首次支持，旧宿主会拒绝整份 manifest，不能继续宣称兼容。manifest / Cargo 版本同步为 `0.7.11`，RDP `client_build` 更新为 711。调度任务（task-provider）声明继续摘除，待 DBX 上游发布对应能力后恢复。
  **Host baseline and version identity.** `engines.dbx` now requires `>=0.6.59`, the first host release that supports the current MCP `tools/access` declarations; older hosts reject the whole manifest and must not be offered an incompatible update. The manifest and Cargo versions move to `0.7.11`, and the RDP `client_build` becomes 711. The scheduler task-provider declaration stays withheld until DBX ships the corresponding host capability.

## [0.7.11-beta.3] — 2026-10-28

- **`ssh_run_bg` 后端任务日志改落操作系统临时目录**。此前后台任务把日志和 pid 文件写在服务器
  `~/.dbx-ssh-tasks/`，任务跑完也不回收，长期使用会在远端家目录堆积垃圾。现在每次任务用
  `mktemp -d` 在操作系统临时目录（`$TMPDIR`，默认 `/tmp`）下建一个 0700、随机名的私有目录，
  日志落在其中；这类目录由系统自身的临时目录清理策略（systemd-tmpfiles / macOS periodic /
  tmpwatch）按保留期自动回收。随机目录名同时保留了原有的抗预占语义——共租用户无法事先创建或
  用符号链接劫持任务路径（早前把目录挪进家目录正是为了这一点）。临时目录不可用的主机仍回退到
  家目录下的 `mktemp -d` 目录。响应新增说明：远端未回显 `LOG=` 时 `logPath` 为空并附
  `warning` 字段，不再回落到一个可能不存在的猜测路径。
  **`ssh_run_bg` task logs now land in the OS temp directory.** Background tasks used to write
  their log and pid file to `~/.dbx-ssh-tasks/` on the remote host and never cleaned up, so
  long-term use left clutter in the remote home directory. Each task now gets a `mktemp -d`
  directory (mode 0700, random name) under the OS temp dir (`$TMPDIR`, `/tmp` by default) and
  logs into it, so the server's own tmp reaper (systemd-tmpfiles, macOS periodic, tmpwatch)
  reclaims it on its retention schedule. The random directory name preserves the
  anti-preemption property that motivated moving into `$HOME` earlier — a co-tenant cannot
  pre-create or symlink-bait the task path. Hosts where the temp dir is unusable still fall
  back to a `mktemp -d` directory under `$HOME`. The response also changes shape when the
  remote never echoes `LOG=`: `logPath` is empty and a `warning` field explains why, instead
  of falling back to a guessed path that may not exist.

## [0.7.11-beta.2] — 2026-10-28

> 预发布基线说明延续 0.7.11-beta.1：调度任务（task-provider）功能声明继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。
> **Pre-release baseline note (carried over from 0.7.11-beta.1):** the scheduler task-provider declaration stays withheld until the DBX host ships the capability.

- **SFTP 大文件下载并发多流提速（#237 二期）**。单个大文件（≥256 MiB，可用偏好
  `transfer_multistream_min_mib` 调整，设为 0 关闭）下载时，sidecar 会在后台用最多 4 路并发
  流预读后续分块并按偏移拼装——此前单文件下载本质是单流串行（一期预取只消掉了每块一个往返
  的等待），内网高带宽链路上 3.5GB 级安装包这类文件的吞吐现在随并发流数扩展，可接近跑满链路。
  操作方式与进度、取消、断点续传完全不变；对不支持并发读的服务器自动降级回单流，老旧服务器
  兼容模式、下载限速、压缩包下载等场景维持原有单流通道。上传暂不做对称改造（远端顺序写无出
  块落盘保证，风险大于收益）。
  **Concurrent multi-stream speedup for large SFTP downloads (#237 phase 2).** Single-file
  downloads of 256 MiB or more (tunable via the `transfer_multistream_min_mib` preference,
  0 disables) now keep up to 4 parallel read streams running in the sidecar, prefetching
  upcoming chunks and reassembling them by offset — single-file downloads were effectively
  serial before (the phase-1 prefetch only removed one round-trip per chunk), so on
  high-bandwidth LAN links multi-GB files such as 3.5GB installers now scale with stream
  count instead of stalling on one stream. Controls, progress, cancel and resume semantics
  are unchanged; servers that cannot handle concurrent reads fall back to a single stream
  automatically, and legacy-server compat mode, download throttling and compressed downloads
  keep the original single-stream lane. Uploads intentionally stay single-stream (remote
  sequential writes have no out-of-order placement guarantee).

- **连接自动启用已保存端口映射（#248）**。SSH 会话建立（含标签恢复与重连）后，自动启用该连接已保存的端口映射预设：已在运行或端口冲突的预设自动跳过（与映射弹窗「启用所有已保存」同一判定），启动结果以提示条反馈，无预设时完全静默——隧道场景不再需要每次连完手动点「启用所有已保存」。
  **Saved port forwards now auto-start on connect (#248).** When an SSH session is established (including tab restores and reconnects), the connection's saved port-forward presets start automatically: running or conflicting presets are skipped with the same semantics as the dialog's "start all saved" button, the outcome is surfaced as a notice, and connections without presets stay completely silent.

- **sz/ZMODEM 收完自动定位下载目录（#245）**。zmodem sz 接收完成后自动在文件管理器中定位落盘目录（路径经 sidecar 归属校验；web/docker 无本机文件系统能力时静默跳过）——完成提示与「在文件夹中显示」按钮保留，不再需要手动翻找下载目录。
  **Downloads folder opens automatically after sz/ZMODEM completes (#245).** When a zmodem sz receive finishes, the file manager now reveals the saved location automatically (path ownership validated by the sidecar; silently skipped where no local filesystem is available, e.g. web/docker) — the completion notice and the reveal button stay.

## [0.7.11-beta.1] — 2026-10-28

> 预发布基线说明延续 0.7.10：调度任务（task-provider）功能声明继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。
> **Pre-release baseline note (carried over from 0.7.10):** the scheduler task-provider declaration stays withheld until the DBX host ships the capability.

- **MCP 只读控权加固（#246）**。修复两处可让"只读"连接被写操作绕过的门禁缺口：① 无 `connectionId` 的内联凭据拨打此前按 `host + port + username` 三元组精确匹配注册表，换个用户名或端口写法重拨同一台服务器即可绕过已保存连接的只读标志——现在按端点身份分层比对（先精确三元组，其次主机+用户名任意端口，最后主机+端口任意账号），端点上存在任一只读注册即拒绝（fail-closed），精确命中的可写注册不受同端点只读兄弟账号误伤；② `ssh_remove_known_host`（删除本地 known_hosts 条目）此前不在只读写门内，只读连接可通过 MCP 直接改写本地信任存储，现已纳入写门（仍不进确认门与连接作用域门，保持其"本地工具"契约）。新增"默认拒绝"对齐单测：今后新增工具若未在任何门禁分类中登记，测试直接失败，不会再静默漏网。
  **MCP read-only enforcement hardened (#246).** Fixes two gaps that let write operations bypass a "read-only" connection: (1) inline dials without a `connectionId` were matched against the registry by exact `host + port + username`, so re-dialing the same server under a different username or port spelling walked around the saved connection's read-only flag — matching is now tiered by endpoint identity (exact triple first, then host+username across ports, then host+port across accounts) and any read-only registration on that endpoint blocks the dial (fail-closed), while an exact writable registration still dials writable; (2) `ssh_remove_known_host` (deleting a local known-hosts entry) was outside the read-only write gate, letting a read-only connection rewrite the local trust store over MCP — it is now write-gated (still outside the confirm and connection-scope gates, keeping its "local tool" contract). A new default-deny alignment test fails the build when a future tool is added without a gate classification, so tools can no longer silently skip the gate.

- **文件预览恢复滚动条（#243）**。插件全局隐藏滚动条的样式规则此前未给预览弹窗豁免，yml/json/log 等长文档在预览里内部可滚却看不到滚动条，无法直接定位位置；现按文件列表同款配色为预览的 CodeMirror 文本/编辑区、hex 视图与 Markdown 渲染容器恢复滚动条（Firefox `scrollbar-width: thin` + WebKit 10px）。
  **Scrollbars restored in the file preview dialog (#243).** The plugin-wide hidden-scrollbar style rule had no exemption for the preview dialog, so long yml/json/log documents scrolled internally with no visible scrollbar to grab; the CodeMirror text/edit surface, the hex view and the Markdown renderer inside the preview now get scrollbars back, styled like the file list (`scrollbar-width: thin` on Firefox plus 10px WebKit bars).


- **服务器终端输入与路径补全修复**。`cd ` 一类路径补全不再被 Fig 语料里的隐藏特殊参数（`-`/`~`）抢占——此前菜单只剩这两项，Tab 会把 `cd -` 写进输入行，原生路径补全永远到不了 shell；现在隐藏建议不进候选，本地没有候选时 Tab 原样透传。多候选时 Tab 只补公共前缀，方向键或鼠标明确选中后才接受该项，不再默认替用户填第一项。修复缓存命中后候选编辑范围停留在旧行尾的问题（`git checkout m` 续打成 `ma` 接受 `main` 不再得到 `maina`），以及异步/Worker 形态的补全引擎不调度动态候选的问题。SSH 目标的补全查询现在在终端当前目录执行（此前非空 cwd 一律被拒），切目录只作用于该次查询，不改变交互式会话。Ctrl+W 的行模型对齐 bash readline，保留被删词前的分隔空白（`cd /opt/` → `cd `）；原生 Tab、方向键等 shell 自有行改写之后，自动建议与 ghost 暂停到新的一行开始。
  **Server terminal input and path completion fixes.** Path completion such as `cd ` is no longer hijacked by the hidden special arguments in the Fig corpus (`-`/`~`): the menu used to contain only those two, so Tab wrote `cd -` into the input line and native path completion never reached the shell — hidden suggestions are excluded now, and Tab passes straight through when there is no local candidate. With several candidates, Tab only extends the shared prefix; arrow keys or an explicit pointer selection decide which item is accepted instead of silently filling the first one. Also fixed: a cached generator result kept the previous line's edit range (`git checkout m` extended to `ma`, accepting `main`, used to produce `maina`), and asynchronous/Worker-shaped completion engines never scheduled dynamic candidates. Completion queries for SSH targets now run in the terminal's current directory (a non-empty cwd used to be rejected outright), and the directory switch is scoped to that one query without touching the interactive session. The Ctrl+W line model now matches bash readline by keeping the separator before the deleted word (`cd /opt/` → `cd `), and auto-suggestions and ghost text pause after shell-owned line rewrites such as native Tab or arrow keys until a new line starts.

- **定时任务支持本地 Shell 目标与脚本文件**。调度任务编辑器新增两处能力：任务连接可选「本地 Shell」（新连接类型 `io.dbx.ssh.local`——表单只有连接名与可选 Shell 绝对路径，无网络端点、无凭据），让定时/常驻命令直接运行在 DBX 所在机器上（进程级应用环境变量与工作目录，流式日志、取消、超时与 SSH 同契约；取消/超时按进程组 TERM→SIGKILL 清理，本地路径忽略 PTY 选项）；两个触发器均新增可选「脚本文件」字段（带本机文件选择器），与「命令」互斥、至少填一个——SSH 连接把脚本上传到远端 `mktemp` 临时文件以 bash（无则 sh）执行、run 结束必删临时文件，本地 Shell 直接执行该文件。本地化覆盖全部既有语言。
  **Scheduled tasks gain a local shell target and script files.** The task editor adds two capabilities: task connections may bind a "Local shell" target (new connection type `io.dbx.ssh.local` — the form carries only a display name and an optional absolute shell path, no network endpoint and no credentials) so scheduled and resident commands run on the machine running DBX itself (environment and working directory apply at the process level; streaming logs, cancel and timeout follow the same contract as SSH, with cancel/timeout tearing down the whole process group TERM→SIGKILL; the PTY field is ignored on local targets); and both triggers gain an optional "Script file" field (with a native file picker), mutually exclusive with "Command" and at least one required — SSH targets upload the script to a remote `mktemp` temp file, run it with bash (falling back to sh) and always remove the temp file afterwards, while local-shell targets execute the file directly. Localizations cover every shipped language.

## [0.7.10] — 2026-10-26

- **0.7.10 正式版**。主体内容与 [0.7.10-beta.2](#0710-beta2--2026-10-25) 预发布一致（MCP 尺寸设置保存修复 #241）；另含 beta.2 之后合入的内容：SFTP 加载态改为浮层——换目录/刷新时目录列表不再被「加载中」占位上下顶跳，加载期间保留旧行与滚动位置（`role=status` 保持读屏播报）；vim 等 alternate 屏程序下 Ctrl+F 不再弹本地搜索（#108 反馈三）——alternate 屏一律放行远端（vim/less/tmux copy-mode 的向前翻页），本地搜索由可配置热键（默认 Ctrl+Shift+F）全场景兜底。manifest 版本从 `0.7.10-beta.2` 提升为 `0.7.10`；rdp client_build 断言更新为 710（(0\*100+7)\*100+10）。调度任务功能声明延续摘除——待 DBX 上游发布宿主侧 task-provider 能力后恢复。
  **0.7.10 stable.** The core content matches the [0.7.10-beta.2](#0710-beta2--2026-10-25) pre-release (the MCP size-limit save fix #241). Beyond beta.2 it also carries: the SFTP loading state is now an overlay — the directory list no longer jumps up and down when switching directories or refreshing, since the old rows and scroll position stay in place while loading (with `role=status` keeping the state announceable to screen readers); and Ctrl+F no longer opens the local search box inside alternate-screen programs like vim (#108 feedback 3) — the alternate screen always passes Ctrl+F through to the remote (page-forward in vim/less/tmux copy-mode), with local search available everywhere via the configurable hotkey (default Ctrl+Shift+F). The manifest version moves `0.7.10-beta.2` → `0.7.10`; the rdp client_build assertion follows the stable convention and becomes 710 ((0\*100+7)\*100+10). The scheduler feature declaration stays withheld until the DBX host ships the task-provider capability.

## [0.7.10-beta.2] — 2026-10-25

> 预发布基线说明同 [0.7.10-beta.1](#0710-beta1--2026-10-25)：调度任务（task-provider）功能声明继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。
> **Pre-release baseline note:** same as [0.7.10-beta.1](#0710-beta1--2026-10-25) — the scheduler task-provider declaration stays withheld until the DBX host ships the capability.

- **MCP 尺寸设置可正常保存（#241）**。修复三处叠加造成的「保存后又还原」：读取上限默认 256 KiB，回填时被四舍五入成 0，令整段 MCP 表单持续校验失败；校验失败时该段被静默跳过，主保存仍提示「设置已保存」；越界输入（如读取上限填 1024 MiB，sidecar 上限为 8 MiB）只由 sidecar 拒绝，界面既无上限提示也无错误留存。现在亚 MiB 值按小数回填（默认显示 0.25）、输入接受正数并按 sidecar 上限预校验、面板标注各字段上限；MCP 段未提交时不再谎报保存成功。
  **MCP size limits now save correctly (#241).** Fixes three combined causes of "save, then it reverts": the 256 KiB default read limit was rounded to 0 on load, leaving the whole MCP form permanently invalid; an invalid form was skipped silently while the main save still reported success; and an over-ceiling value (e.g. 1024 MiB for the read limit, whose sidecar ceiling is 8 MiB) was only rejected by the sidecar, with no ceiling hint and no visible error. Sub-MiB values now keep their decimals (0.25 by default), inputs accept positive numbers and are pre-validated against the sidecar ceilings, each ceiling is shown in the panel, and a skipped MCP section no longer reports a successful save.

- manifest 版本从 `0.7.10-beta.1` 提升为 `0.7.10-beta.2`；rdp client_build 断言保持 700（0.7.x-beta 家族的 minor 段带 `-beta` 后缀按 0 计）。
  The manifest version moves `0.7.10-beta.1` → `0.7.10-beta.2`; the rdp client_build assertion stays 700 (the `-beta` suffix in the minor segment counts as 0 for the 0.7.x-beta family).

## [0.7.10-beta.1] — 2026-10-25

> 预发布基线说明（延续 0.7.7 系列）：调度任务（task-provider）功能声明继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。sidecar `task/*` 实现与本地 Shell 连接类型保留，待上游发布后恢复。
> **Pre-release note (carried over from the 0.7.7 line):** the scheduler task-provider contribution stays withheld — the DBX host has not shipped the task-provider capability yet. The sidecar `task/*` implementation and the Local shell connection type are kept; the declaration returns once upstream ships.

- **SFTP 预览弹窗文件类型图标与「打开方式」入口**。列表与预览标题按扩展名渲染文件类型图标：单一映射表按扩展名给出图标与主题色，未知类型回落通用文件图标，PDF 使用独立的双色文档块图标；预览弹窗新增「打开方式」子菜单，复用右键的「下载副本 + 外部编辑器」链路并支持已知编辑器与自定义命令，多格式预览同步接入。七语文案补齐。
  **File-type icons and an "Open with" entry in the SFTP preview dialog.** The list and preview title render a per-extension file-type icon from a single mapping table (unknown types fall back to the generic file icon, PDF gets its own two-tone document icon); the preview dialog gains an "Open with" submenu that reuses the context-menu "download a copy + external editor" chain, covering known editors and custom commands, and the multi-format previews are wired in too. All seven languages are covered.

- **SFTP sudo 模式卡死修复（跨 TOTP 窗口补答）**。根因：sudo 时间戳按 tty/父进程记账，跨 SSH exec 通道不共享，SFTP 的每个文件操作都会重新认证；TOTP 重放保护拒绝当前窗口的旧码后，exec 车道静默不写 stdin，远端停在 OTP 提示符直到超时（30/60/120 秒）。现 exec 车道复用 `answer_for_with_retry`：重放受阻时等下一个 TOTP 窗口边界用新码补答，截止时间最多顺延一次（保留命令原有剩余预算），仍超出或静态码无法轮转则立即失败并给出可操作提示；密码已预灌时把拼接在同一 chunk 的 Combined 提示降级为 Totp，避免 OTP 提示被整体忽略；GNU/BSD 方言回退只在远端明确拒绝选项时触发，超时或认证失败不再二次 sudo；SFTP 面板加载中允许切换 sudo 模式。
  **SFTP sudo mode no longer hangs (answers across TOTP window boundaries).** Root cause: sudo timestamps are accounted per tty/parent process and are not shared across SSH exec channels, so every SFTP file operation re-authenticates; once TOTP replay protection rejects the current window's code, the exec lane silently stops writing stdin and the remote sits at the OTP prompt until the 30/60/120-second timeout. The exec lane now reuses `answer_for_with_retry`: when a replay is refused it waits for the next TOTP window boundary and answers with a fresh code, extending the deadline at most once (preserving the command's remaining budget), and fails immediately with an actionable message when that is still not enough or the secret is static; when the password was pre-fed, a Combined prompt arriving in the same chunk is downgraded to Totp so the OTP prompt is not dropped; GNU/BSD dialect fallback only triggers on an explicit remote rejection and never retries sudo after a timeout or auth failure; the SFTP panel can switch sudo mode while loading.

- manifest 版本从 `0.7.9` 提升为 `0.7.10-beta.1`；rdp client_build 断言按预发布口径更新为 700。
  The manifest version moves `0.7.9` → `0.7.10-beta.1`; the rdp client_build assertion follows the pre-release convention and becomes 700.

## [0.7.9] — 2026-10-24

- **0.7.9 正式版**。主体内容与 [0.7.9-beta.3](#079-beta3--2026-10-23) 预发布一致：SFTP 自适应传输引擎一期（自研 lzpack `.dbxz` 压缩包模式、下载预取与裸包写流水线、传输性能模型闭环）、sudo PTY 车道假死修复、多格式预览（图片/Office/PDF/媒体/表格/Markdown）、一批 issue 修复（#214 预览选区高亮、#216 历史面板手动输入联动、#217 堡垒机目标会话注册表清理、#218 连接过渡反馈、#219 字体控件覆盖态同步、#220 触摸板幽灵拖选守卫、#223 乱码定性文档、#224a 命令参数即时提示 v1、MCP SFTP 错误串回填数字状态码）；另含 beta.3 之后合入的内容：Alt/Option 按词编辑（←/→ 跳词、Backspace/Delete 删词，终端设置可关，词编辑后暂停不可信补全）、SFTP 面板打开固定从服务器主目录开始（不再继承其他主机的路径）、SFTP 工具栏新增「定位到终端目录」按钮（与跟随终端开关解耦的一次性跳转）、MCP stdio 面支持 MCP 2026-07-28 修订版（成功结果强制 `resultType`、`initialize` 版本协商回显、`server/discover` 能力发现）。manifest 版本从 `0.7.9-beta.3` 提升为 `0.7.9`。调度任务功能声明延续摘除——待 DBX 上游发布宿主侧 task-provider 能力后恢复。
  **0.7.9 stable.** The core content matches the [0.7.9-beta.3](#079-beta3--2026-10-23) pre-release: adaptive SFTP transfer engine phase one (self-contained lzpack `.dbxz` archive mode, download prefetch and raw-write pipelining, and the closed-loop transfer performance model), the sudo PTY lane hang fix, multi-format preview (image/Office/PDF/media/spreadsheet/Markdown), and the issue sweep (#214 preview selection highlight, #216 history-panel typing linkage, #217 bastion target-session registry cleanup, #218 connection transition feedback, #219 font control override sync, #220 touchpad ghost-drag guard, #223 garbled-text writeup, #224a flag hints v1, and MCP SFTP error strings carrying numeric status codes). Beyond beta.3 it also carries: Alt/Option word editing (←/→ word movement, Backspace/Delete word deletion, opt-out in terminal settings, stale suggestions paused after edits), the SFTP panel opening at the server home directory instead of inheriting another host's path, a new SFTP toolbar "jump to terminal directory" button (a one-shot jump decoupled from the follow toggle), and MCP 2026-07-28 conformance on the stdio face (mandatory `resultType`, `initialize` version-negotiation echo, and `server/discover`). The manifest version moves `0.7.9-beta.3` → `0.7.9`. The scheduler feature declaration stays withheld until the DBX host ships the task-provider capability.

## [0.7.9-beta.3] — 2026-10-23

> 预发布基线说明（延续 0.7.7 系列）：调度任务（task-provider）功能声明继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。sidecar `task/*` 实现与本地 Shell 连接类型保留，待上游发布后恢复。
> **Pre-release note (carried over from the 0.7.7 line):** the scheduler task-provider contribution stays withheld — the DBX host has not shipped the task-provider capability yet. The sidecar `task/*` implementation and the Local shell connection type are kept; the declaration returns once upstream ships.

- **SFTP 自适应传输引擎一期**。三块能力：①自研 lzpack 压缩包模式（`sftp/upload/start` 增 `mode:"lzpack"` 交付 `<目标名>.dbxz`；`sftp/download/start` 增 `expandLzpack:true` 还原原始文件）——压缩/解压全在本地（DBXZ v1 容器，LZ77 + RAW 回退），远端零依赖，shell-less 服务器完整可用，文件菜单新增「压缩上传为 .dbxz / 解压 .dbxz」两入口；②下载预取与裸包写流水线：普通单文件下载后台预读下一片（命中省一个整 RTT），latin-1 裸包上传改 8×32KiB 有界在途窗口统一收 ACK，高延迟链路吞吐显著提升；③传输性能模型：每连接上传/下载分离 EMA 带宽 + codec 实测吞吐回灌，显式压缩 start 时顾问预测（样本不足沉默、负收益仅日志提示不拦截），连接断开清理档案。
  **Adaptive SFTP transfer engine, phase one.** Three blocks: (1) self-contained lzpack archive mode (`mode:"lzpack"` on upload delivers `<name>.dbxz`; `expandLzpack:true` on download restores the original file) — compression and decompression run entirely locally (DBXZ v1 container, LZ77 with RAW fallback), zero remote dependencies, fully usable on shell-less servers; the file menu gains "Upload as compressed (.dbxz)" and "Expand .dbxz" entries. (2) Download prefetch and raw-write pipelining: plain single-file downloads pre-read the next chunk in the background (a hit saves a full RTT), latin-1 raw uploads switch to a bounded 8×32 KiB in-flight window with batched ACKs, markedly better throughput on high-latency links. (3) Transfer performance model: per-connection upload/download EMA bandwidth plus measured codec throughput, an advisor prediction on explicit-compression starts (silent when under-sampled, log-only on negative gain — never blocks), and profile cleanup on disconnect.

- **sudo PTY 车道修复**（`sudo_use_pty` 连接）：PTY 下 sudo/PAM 密码读取器冲掉预灌输入（termios TCSAFLUSH），原管道路径提示词永不渲染导致挂满超时；现走「可见提示词 + watcher 补答 + 输出剥提示词」，sudo 车道 SFTP 操作不再假死。
  **sudo PTY lane fix** (for `sudo_use_pty` connections): under a PTY the sudo/PAM password reader flushes typed-ahead input (termios TCSAFLUSH), so the pipe-path silent prompt never rendered and every sudo-lane SFTP op ran to full timeout; now uses a visible prompt with watcher answering and prompt stripping from output.

- **多格式预览**（自 files 插件移植）：图片/Office/PDF/媒体/表格/Markdown 预览链路，sftp/read(offset) 1MiB 流式拼装（≤256MiB），进度/取消/断点续传；sudo 模式整链换 sudo/readFile。
  **Multi-format preview** (ported from the files plugin): image/Office/PDF/media/spreadsheet/Markdown pipelines stream via `sftp/read(offset)` in 1 MiB slices (≤256 MiB) with progress, cancel and resume; sudo mode switches the whole chain to sudo/readFile.

- 新增默认开启的 Alt/Option 按词编辑：←/→ 跳词，Backspace/Delete 删除光标前/后的词；可在终端设置关闭。保留自定义热键、输入法和全屏程序按键，并在词编辑后暂停不可信的补全提示。
  Add default-on Alt/Option word movement and deletion with a terminal settings opt-out; preserve custom hotkeys, composition and alternate-screen keys, and suppress stale suggestions after word edits.

- **一批 issue 修复**：#214 预览选区高亮、#216 历史面板手动输入联动（打字收起/常驻过滤）、#217 堡垒机目标会话注册表清理、#218 连接过渡反馈、#219 字体控件覆盖态同步、#220 触摸板幽灵拖选守卫、#223 乱码定性文档、#224a 命令参数即时提示 v1、MCP SFTP 错误串回填数字状态码。
  **Issue sweep:** #214 preview selection highlight, #216 history-panel typing linkage, #217 bastion target-session registry cleanup, #218 connection transition feedback, #219 font control override sync, #220 touchpad ghost-drag guard, #223 garbled-text writeup, #224a flag hints v1, and MCP SFTP error strings carrying numeric status codes.

- 完整实测与决策口径见 `docs/PERF_REPORT_SFTP_TURBO.zh-CN.md`（lzpack 微基准三档、真机 100MiB 端到端、跨平台 musl 双架构 check；Windows 构建由 CI windows job 覆盖）。
  Full measurements and decision rationale in `docs/PERF_REPORT_SFTP_TURBO.zh-CN.md`.

## [0.7.9-beta.2] — 2026-10-19

> 预发布基线说明（延续 0.7.7 系列）：调度任务（task-provider）功能声明继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。sidecar `task/*` 实现与本地 Shell 连接类型保留，待上游发布后恢复。
> **Pre-release note (carried over from the 0.7.7 line):** the scheduler task-provider contribution stays withheld — the DBX host has not shipped the task-provider capability yet. The sidecar `task/*` implementation and the Local shell connection type are kept; the declaration returns once upstream ships.

- **SFTP 上传大文件 flush timeout 修复（#206）**。SFTP 库按单个请求默认 10 秒超时，慢链路/经跳板时大文件上传的批量在途写请求单个确认超时即整体失败；现统一放宽到 60 秒（老旧服务器兼容模式的串行并发语义不变），覆盖工作台主 SFTP、定时任务脚本上传与 MCP 三处会话创建点。
  **Large-upload "flush timeout" fixed (#206).** The SFTP library applies a 10-second default timeout per request, so on slow links or through jump hosts a single in-flight WRITE acknowledgement over budget failed the whole upload; the per-request timeout is now uniformly widened to 60s (compat-mode serialised concurrency unchanged) across all three session creation sites: the workbench SFTP, scheduled-task script upload and MCP.
- **上下布局分栏拖动生效 + 把手提示按轴向（#207）**。「始终上下」与窄屏断点下两栏高度此前被样式钉死在 52%/48%，拖动把手与键盘微调均不生效；现高度由分栏比例驱动（拖拽、↑/↓ 微调与持久化即时生效），把手悬浮提示在纵向布局显示「调整高度」（七语）。
  **Stacked-layout split dragging works, with axis-aware divider hints (#207).** In the always-stacked layout and the narrow-viewport breakpoint the two panes were pinned to 52%/48% by CSS, so dragging the divider (and keyboard nudging) did nothing; heights now follow the split ratio (drag, ↑/↓ nudge and persistence apply immediately), and the divider tooltip reads "resize height" in the stacked layout (all seven languages).
- **SFTP 目录跟随/自动加载失败静默化（#209）**。连堡垒机时 SFTP 面板挂载堡垒机自身文件系统，目录跟随与连接后自动首拉用目标机路径加载失败会弹全局错误横幅；现改为面板内低调软提示条（含路径与重试按钮，原始错误进悬停提示），sudo 权限墙引导迁入软条，用户手动操作失败行为不变。
  **Quiet in-panel failures for SFTP directory-follow and auto-load (#209).** Against bastion hosts the SFTP panel mounts the bastion's own filesystem, so follow-the-terminal and post-connect auto loads failed with a global error banner; failures now surface as a low-key in-panel soft bar (path + retry, raw error in a hover tooltip), the sudo-permission-wall guidance moved into the soft bar, and manual actions keep the banner.
- **Ctrl+R 历史面板热键在 alternate 屏透传远端（#108 反馈二顺带）**。热键在功能开启但门控关闭时一律吞键，vim 的 Ctrl+R（redo）、less/tmux copy-mode 的 ^R 被无声吞掉；现总开关关闭或 alternate 屏时透传远端，传输占用/OTP 待答/浮层开启等场景维持吞键（避免污染传输字节流或验证码输入）。堡垒机列表页按 ↑ 弹历史窗的主修复（正向证据门）随 composer 特性线交付。
  **History-panel hotkey (Ctrl+R) now passes through to the remote on the alternate screen (#108 feedback 2).** With the feature enabled but a gate closed the hotkey was swallowed with no action, eating vim's Ctrl+R (redo) and less/tmux copy-mode ^R; it now passes through when the master switch is off or the alternate screen is active, while transfer-busy/OTP-pending/overlay-open states keep swallowing (keeping transfer byte streams and code prompts clean). The primary fix for the bastion list capturing ↑ (a positive-evidence gate) ships with the composer feature line.

## [0.7.9-beta.1] — 2026-10-19

> 预发布基线说明（延续 0.7.7 系列）：调度任务（task-provider）功能声明继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。sidecar `task/*` 实现与本地 Shell 连接类型保留，待上游发布后恢复。
> **Pre-release note (carried over from the 0.7.7 line):** the scheduler task-provider contribution stays withheld — the DBX host has not shipped the task-provider capability yet. The sidecar `task/*` implementation and the Local shell connection type are kept; the declaration returns once upstream ships.

- **web/Docker 部署浏览器侧 SSH 传输中断自愈**。HTTP(S) 浏览器部署下，浏览器与宿主之间的连接中断此前不产生任何 SSH 会话事件：终端停在旧画面，键盘输入被一次永不落定的桥接发送堵住后续所有击键，网络恢复后也不会自动回到会话。现新增传输看守：online/offline 事件给即时信号；对 navigator.onLine 恒真的 Docker/WebSocket 路径用有界探测兜底（5s 间隔、8s 超时，另加 2s 同源可达性探测决定何时安全重连）；探测走只读 replay RPC，顺带补齐中断期间丢失的输出帧；连通后自动重新 attach 会话。输入队列的桥接发送加超时上限，单次失联的发送不再把后续击键链在永不结算的 Promise 后。
  **Browser-side SSH transport self-healing for web/Docker deployments.** In HTTP(S) browser deployments, an outage between the browser and the host previously produced no SSH session event at all: the terminal froze on stale output, one never-settling bridge send stalled every later keystroke, and connectivity coming back did not rejoin the session. A transport watcher now uses online/offline events for an immediate signal and covers Docker/WebSocket paths where navigator.onLine stays true with a bounded probe (5s interval, 8s timeout, plus a 2s same-origin reachability check to decide when re-attaching is safe); the probe is the read-only replay RPC, which also backfills output frames missed during the outage; the session re-attaches automatically once connectivity returns. Bridge sends from the input queue get a bounded timeout so one dropped connection can no longer chain every later keystroke behind a promise that never settles.
- **批量发送全部成功后结果浮条自动收起**。「已发送到 N 个会话」此前只能手动关闭；现全部成功 3.5 秒后自动收起（与普通通知 toast 同时长），有失败行或发送异常时常驻供逐行排查，手动关闭保留。
  **Batch-send summary bar auto-dismisses after full success.** The "Sent to N session(s)" bar used to stay until manually closed; on full success it now auto-dismisses after 3.5 seconds (same duration as ordinary notice toasts), while partial failures and send errors stay visible for row-by-row triage, with manual close kept.
- **批量发送快速命令选择对齐右上角面板形态**。平铺下拉换成同形态弹层：搜索框、可折叠分组头（组名 + 计数徽标，与面板共用折叠状态）、命令卡片显示名称与命令预览；点击卡片回填批量输入框（发送仍由回车/发送按钮触发）；无真实分组时保持平铺，不渲染噪声组头。
  **Batch-send quick-command picker now mirrors the top-right quick-commands panel.** The flat dropdown becomes a same-shaped popover: a search box, collapsible group headers (name + count badge, sharing the panel's collapse state) and command cards showing the name with a command preview; clicking a card fills the batch input (sending stays on Enter/the send button); with no real groups the list stays flat instead of rendering noise headers.

## [0.7.8] — 2026-10-19

- **0.7.8 正式版**。内容与 [0.7.8-beta.1](#078-beta1--2026-10-18) 预发布完全一致：web 刷新后连接恢复失败修复（#202——后端幂等注册 + 残留清扫顺带修 Quick Sudo 保活静默失效，前端主动请求宿主重开）、lrzsz `rz` 直传上传支持与 trz/zmodem 传输鼠标指针修复（#171）、Ctrl+F 打开终端搜索（#108）、快速指令分组与上限 200（#201）、SFTP 面板布局方向偏好自动/始终上下/始终左右（#187）、Docker 面板宽度可拖拽 300~720 持久化（#170）、MCP 工具面二轮瘦身 tools/list 实测 43,842 字符并文档化预算口径（#203，#190/#188 同根因随本轮解决）、设置页配色方案排版修复（#163），经 beta 验证后仅版本号转正；manifest 版本从 `0.7.8-beta.1` 提升为 `0.7.8`。调度任务功能声明延续摘除——待 DBX 上游发布宿主侧 task-provider 能力后恢复。
  **0.7.8 stable.** Content is identical to the [0.7.8-beta.1](#078-beta1--2026-10-18) pre-release: the web-refresh connection-recovery fix (#202 — idempotent re-registration + residue sweep on the backend, which also fixes Quick Sudo keepalives silently breaking, plus the frontend actively asking the host to reopen), classic lrzsz `rz` upload support and the transfer-time mouse-pointer fix (#171), Ctrl+F terminal search (#108), quick-command groups with the 200-entry cap (#201), the SFTP pane layout-direction preference auto/always-stacked/always-side-by-side (#187), the draggable 300–720px Docker panel width (#170), the second MCP tool-face slimming round with tools/list measured at 43,842 chars and the budget contract documented (#203; #190/#188 share the root cause and are resolved by the same round), and the color-scheme settings layout fix (#163) — promoted after beta validation with only the version number finalized; the manifest version moves `0.7.8-beta.1` → `0.7.8`. The scheduler feature declaration stays withheld until the DBX host ships the task-provider capability.

## [0.7.8-beta.1] — 2026-10-18

> 预发布基线说明（延续 0.7.7 系列）：调度任务（task-provider）功能声明继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。sidecar `task/*` 实现与本地 Shell 连接类型保留，待上游发布后恢复。
> **Pre-release note (carried over from the 0.7.7 line):** the scheduler task-provider contribution stays withheld — the DBX host has not shipped the task-provider capability yet. The sidecar `task/*` implementation and the Local shell connection type are kept; the declaration returns once upstream ships.

- **web 刷新后连接恢复失败修复（#202）**。浏览器直接刷新打开中的连接时，工作台此前无限重试「正在连接（第 13 次尝试）」永不成功：web 刷新不重启宿主、不会重放 `connection/connect`，而 sidecar 连接注册表在纯内存中，boot-restore 重试窗口内永远等不到凭据。后端现把同连接重复注册改为严格幂等并清扫上一轮残留（绑定死会话的 Quick Sudo 保活——顺带修复刷新重连后保活静默失效、孤儿会话缓存、无会话的端口转发表），空注册表下 open/attach/write/close 立即返回结构化错误（单测逐字锁定）；前端恢复失败时主动请求宿主重开连接（`reopenConnection` 幂等），宿主明确拒绝后立即失败不再空烧重试窗口。
  **Connection recovery after a browser refresh fixed (#202).** Refreshing the browser with a live connection used to spin forever on "connecting (attempt 13)": a web refresh does not restart the host and therefore never replays `connection/connect`, while the sidecar connection registry lives purely in memory, so the boot-restore retry window waited for credentials that could never arrive. The backend now treats re-registering the same connection as strictly idempotent and sweeps the previous round's residue (Quick Sudo keepalives bound to dead sessions — also fixing keepalives silently breaking after refresh-reconnect, orphaned session caches, and port-forward tables without sessions), and open/attach/write/close against an empty registry fail fast with structured errors (locked verbatim by unit tests); the frontend actively asks the host to reopen the connection on restore failure (`reopenConnection` is idempotent) and fails immediately once the host explicitly refuses instead of burning the retry window.
- **lrzsz `rz` 直传上传支持（#171）**。此前仅 `sz` 下载自动接收（0.7.4 起）与 trzsz `trz`/`tsz`；现支持经典 lrzsz 的 `rz`：检测按完整 hex ZRINIT 帧匹配（`**\x18B` 前缀 + 帧体 + CRC16-CCITT 校验通过）才触发，任何不完整/歧义序列一律不接管；触发时不自动占线，终端上方出现非阻塞提示「选择文件上传 / 取消」，确认后才弹文件选择（10 秒未确认自动取消并回注 abort 序列），rz 重发的 keep-alive ZRINIT 不叠加提示。误报样例（含 `**` 前缀的普通文本、坏 CRC 帧）均有单测锁定。
  **Classic lrzsz `rz` upload support (#171).** Only `sz` auto-receive (since 0.7.4) and trzsz `trz`/`tsz` worked before; the classic lrzsz `rz` now works too. Detection engages only on a complete hex ZRINIT frame (`**\x18B` prefix + body + a passing CRC16-CCITT check) and never on partial or ambiguous sequences; engaging does not seize the terminal — a non-blocking banner offers "choose files to upload / cancel", the file picker opens only after confirmation (auto-cancels with the abort sequence after 10s), and rz's keep-alive ZRINIT re-sends never stack prompts. False-positive samples (plain text containing `**`, bad-CRC frames) are locked by unit tests.
- **trz/zmodem 传输期间鼠标指针不可见修复（#171）**。传输占用期间终端面板现显式钉住系统箭头光标（类切换强制命中重算），进度卡取消按钮可点性不受影响。
  **Mouse pointer stays visible during trz/zmodem transfers (#171).** While a transfer owns the terminal, the pane now pins the system arrow cursor explicitly (the class toggle forces a hit-test recompute); the progress card's cancel button keeps working.
- **Ctrl+F 打开终端搜索（#108）**。Ctrl+F 此前被 ghost 命令建议的「整段接受」占用，无法搜索终端内容；现仅当 ghost 建议实际可见待接受时 Ctrl+F 才是接受键，其余情况直接打开终端搜索（iTerm2 同位）；→ / Ctrl+E 接受行为不变，trz/zmodem 传输占用期间按键照旧透传。
  **Ctrl+F opens terminal search (#108).** Ctrl+F used to be captured by the ghost suggestion's "accept whole suggestion" binding, leaving terminal content unsearchable; it now accepts a suggestion only when one is actually visible and pending, and opens terminal search otherwise (iTerm2 parity). → / Ctrl+E acceptance is unchanged, and keys still pass through while a trz/zmodem transfer owns the input.
- **快速指令分组与上限放宽（#201）**。上限从 20 条放宽到 200 条；命令可归属分组（未分组恒排最前、空组自然消失），设置页与工作台弹层均支持分组折叠展示，编辑时可选既有组或新建分组，组头可改名/解散（带确认弹窗）；旧数据自动迁移到「未分组」，schema 保持扁平、兼容云同步；计数文案改为「N 组 · M 条」，搜索同时匹配组名。
  **Quick-command groups and a higher cap (#201).** The limit rises from 20 to 200 entries; commands can belong to groups (ungrouped always sorts first, empty groups disappear), both the settings page and the workbench popup show collapsible groups, the editor offers existing or new groups, and group headers can be renamed or dissolved (with a confirm dialog); existing data migrates to "ungrouped" automatically while the schema stays flat and cloud-sync compatible; the counter reads "N groups · M entries" and search matches group names too.
- **SFTP 面板位置可固定在底部（#187）**。布局方向此前完全由视口宽度决定（≤900px 上下、宽屏左右）；现设置 → 终端 → 工作台布局新增「布局方向」三选：自动（默认，保持现状）/ 始终上下（终端在上、SFTP 在下）/ 始终左右，持久化并随 workbenchState 跨重启同步；强制纵向时分栏拖拽把手自动按 Y 轴/高度方向工作。
  **The SFTP pane can now be pinned to the bottom (#187).** Pane direction used to follow the viewport alone (stacked at ≤900px, side-by-side above); Settings → Terminal → Workbench layout gains a three-way "layout direction" preference: auto (default, unchanged behavior) / always stacked (terminal on top, SFTP at the bottom) / always side-by-side, persisted and synced across restarts via workbenchState; the split drag handle works along the Y axis/height when forced vertical.
- **Docker 面板宽度可拖拽（#170）**。面板宽度此前固定导致内容显示不全；现左缘新增拖拽手柄，宽度可调（300~720px），拖完自动记忆（重启读回）；表格列在宽面板下自然展宽，窄面板维持横向滚动兜底。
  **Docker panel width is now draggable (#170).** The fixed width previously cut content off; a drag handle on the left edge resizes the panel (300–720px) and the chosen width is remembered across restarts; table columns stretch naturally on wider panels while narrow widths keep the horizontal-scroll fallback.
- **MCP 工具面二轮瘦身，tools/list 实测 43,842 字符（#203）**。第一轮瘦身（0.7.7 的 33→16 工具）后 raw `tools/list` 仍达 49,492 字符，桥包装文本 ≈44.5k，贴 Claude Code ≈50,000 字符落盘线无余量；本轮只精简工具描述文案（不动工具数/方法名/参数名/语义/安全警告）后实测 raw **43,842 字符**、桥文本 ≈39.5k，余量约 10k。预算测试收紧为断言 raw ≤ 50,000，注释与 PROTOCOL 文档写明计量口径（桥文本 ≈ raw × 0.9；Claude Code ≈50k 最严、Qoder CLI ≈75k）；AI 助手无法调用 SSH 工具（#190）与「SSH 通道是否支持 agent MCP」（#188）同根因，随本轮一并解决。
  **Second MCP tool-face slimming round — tools/list measured at 43,842 chars (#203).** After the first round (33→16 tools in 0.7.7) the raw `tools/list` still measured 49,492 chars with a ≈44.5k bridge-wrapped text, hugging Claude Code's ≈50,000-char persistence threshold with no headroom; this round trims tool description prose only (tool count, method names, parameters, semantics and safety warnings untouched), landing at a measured **43,842 raw chars** (≈39.5k bridged, ~10k of headroom). The budget test now asserts raw ≤ 50,000, with the measurement contract documented in the test comment and the PROTOCOL doc (bridge text ≈ raw × 0.9; Claude Code ≈50k strictest, Qoder CLI ≈75k). The AI-assistant tool-call failures (#190) and the "does the SSH channel support agent MCP" question (#188) share this root cause and are resolved by the same round.
- **设置页配色方案排版修复（#163）**。预设方案 chips 换行时被 flex 压缩出裁切重叠（现正常换行、行高一致、超长名称省略号截断）；「主题名称 + 保存当前为我的主题 + 恢复默认外观」行的间距与按钮对齐与其他设置区块统一（英文长文案不再折行错乱）。
  **Color-scheme settings page layout fixed (#163).** Preset scheme chips no longer clip/overlap when wrapping (clean wraps, uniform row height, ellipsis for long names), and the theme-name + save + restore row now aligns with the other settings blocks (long English labels no longer wrap messily).

## [0.7.7] — 2026-10-17

- **0.7.7 正式版**。内容与 [0.7.7-beta.1](#077-beta1--2026-10-16) / [0.7.7-beta.2](#077-beta2--2026-10-17) 两个预发布完全一致：连接提速（消除 SSH 拨号前 4.5 秒协议查询空等）、宽字符行关键词高亮与链接定位修复（#185）、终端 2026 同步窗跨帧边界长时间卡死修复（codex cli 流式应用）、手动重连前先恢复 SSH 连接注册、本地任务进程组 killpg 化（以上 beta.1）；SFTP 上传批次卡收尾与失败可见（#165）、本地终端中文乱码全平台收口（#173——Unix locale 注入 + Windows ConPTY UTF-8 代码页）、批量操作目标行跟随终端改名（#193b，需宿主 ≥ `workbenchTitles` 通道，缺字段宿主优雅降级；#193a 的宿主侧修复见宿主仓库对应 PR，不随本插件交付）、命令历史采集修复 Tab 补全/方向键脱敏行与历史条数可配置（#192）、快捷指令执行后 ghost 行内建议残留消除（#196）、SFTP 拖拽取消后高亮卡住修复（#197），经 beta 验证后仅版本号转正；manifest 版本从 `0.7.7-beta.2` 提升为 `0.7.7`。调度任务功能声明继续摘除——待 DBX 上游发布宿主侧 task-provider 能力后恢复。
  **0.7.7 stable.** Content is identical to the [0.7.7-beta.1](#077-beta1--2026-10-16) / [0.7.7-beta.2](#077-beta2--2026-10-17) pre-releases: faster connects (the 4.5-second pre-dial protocol-query idle is gone), keyword highlight and link positioning on wide-character rows (#185), the long terminal stall when a CSI ?2026 synchronized-update window spans a read boundary (codex cli), manual reconnects restoring the SSH connection registration first, and killpg-based local task teardown (beta.1); the SFTP upload batch card settle and failure visibility (#165), the cross-platform CJK local-shell fix (#173 — Unix locale fallback plus Windows ConPTY UTF-8 code page), batch-send target rows following renamed terminals (#193b, requires a host with `workbenchTitles`, degrading gracefully without it; the #193a host-side fix lives in the host repository and does not ship with this plugin), command-history capture fixes for Tab-completion/arrow-desynced lines plus a configurable history limit (#192), the quick-command ghost-suggestion residue fix (#196), and the SFTP drag-cancel highlight fix (#197) — promoted after beta validation with only the version number finalized; the manifest version moves `0.7.7-beta.2` → `0.7.7`. The scheduler feature declaration stays withheld until the DBX host ships the task-provider capability.

## [0.7.7-beta.2] — 2026-10-17

> 预发布基线说明（延续 beta.1）：调度任务（task-provider）功能声明继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。sidecar `task/*` 实现与本地 Shell 连接类型保留，待上游发布后恢复。
> **Pre-release note (carried over from beta.1):** the scheduler task-provider contribution stays withheld on this line — the DBX host has not shipped the task-provider capability yet. The sidecar `task/*` implementation and the Local shell connection type are kept; the declaration returns once upstream ships.

- **上传批次卡收尾与失败可见（#165）**。批次卡此前在整批结束后永久悬挂，且任务账本 30 秒终态清收删掉任务行后聚合归零、卡片回跳成「0/N · 0%」；现批次编排结束（含失败中止）后经 2.5 秒保留窗口统一收尾清卡，批间重叠由批次键守卫；面板重开时后端重列任务不再冲掉前端批次键。批次卡新增失败后缀（仅在有失败时出现）：失败计入完成数、不吞总数。
  **Batch card wrap-up and failure visibility (#165).** The batch card used to linger forever after a batch finished, and the transfer ledger's 30-second terminal sweep deleted the task rows the aggregation reads, regressing the card to "0/N · 0%". The card now clears 2.5s after the batch orchestration settles (including mid-batch failure aborts), with the batch id guarding overlapping batches; reopening the panel no longer wipes the frontend-only batch key when the backend re-lists tasks. The card gains a failed suffix (shown only when failures exist): failed files count toward progress without eating the total.
- **本地终端中文乱码修复（#173）**。DBX 以 GUI 进程启动插件 sidecar，GUI 会话不携带 `LANG`，本地 Shell 的 PTY 子 shell 因此回落 C locale——中日韩输入按字节断裂（行编辑、补全、文件名显示乱码；macOS 终端 App 惯常代设的 LANG 在这里无人补上）。现 `local/terminal/start` 在净化后的用户 env 与继承环境都未携带非空 `LANG`/`LC_ALL`/`LC_CTYPE` 时注入 UTF-8 locale（macOS `en_US.UTF-8`、Linux `C.UTF-8`）：用户在环境变量偏好/连接表单显式设置的 locale 永不被覆盖。Windows 侧同 issue 一并收口：中文 Windows 的 ConPTY 子进程控制台默认落在 GBK 代码页 936，一切信任控制台代码页的输出（`cmd type`、git、node 一类 UTF-8 程序）与终端的 UTF-8 错位，中文必然乱码；现按 shell 类型在 spawn argv 上注入 UTF-8 预设——`chcp 65001` 翻转控制台输入/输出代码页（conhost 字节转换与 CRT 跟随），PowerShell 额外预置 `[Console]::OutputEncoding=UTF8`（ConsoleHost 用进程启动时缓存的该编码解码原生命令输出，.NET Framework 缓存不随 `chcp` 更新，实测 `cmd /c chcp` 已报 65001 而 `cmd /c type` 一个 UTF-8 文件仍乱码，两层都设后字节精确）——PS 折入既有的 `-Command` 载荷（integration 注入关闭时补 `-NoExit -Command` 保持交互），cmd 包一层 `/k chcp 65001>nul&title %COMSPEC%`（`title` 复位，避免 chcp 命令行残留为会话标题），wsl 与未知 shell 不动（WSL 自成 UTF-8 世界、任意 shell 无安全 argv 注入面）。改写仅涉 argv：用户显式 env 合并语义不受影响，`chcp` 自身输出已静音，ConPTY 启动握手与启动窗口 resize 门控看到的流量不变。已知取舍：代码页切到 65001 后，仍按 GBK 编码输出的遗留程序（如 `type` 一个 ANSI/GBK 编码文件）会反过来乱码——与 Windows Terminal「使用 Unicode UTF-8」测试选项及所有现代终端同一取舍。
  **Local terminal CJK garbling fixed (#173).** DBX launches the plugin sidecar as a GUI process, and GUI sessions carry no `LANG`, so the local shell's PTY child fell back to the C locale — CJK input broke down per byte (line editing, completion and filename display garbled; the LANG that Terminal.app-like apps usually set was never provided here). `local/terminal/start` now injects a UTF-8 locale (macOS `en_US.UTF-8`, Linux `C.UTF-8`) when neither the sanitized user env nor the inherited environment names a non-empty `LANG`/`LC_ALL`/`LC_CTYPE`: a locale explicitly set in the env preferences or the connection form is never overridden. The Windows side of the same issue is closed here too: on a Chinese/GBK Windows the ConPTY child console boots at code page 936, where every program that trusts the console code page (`cmd type`, git, node — UTF-8 emitters) mis-aligns with the terminal's UTF-8 and CJK output garbles; the spawn argv now injects UTF-8 presets per shell kind — `chcp 65001` flips the console input/output code page (conhost byte conversions and the CRT follow), and PowerShell additionally presets `[Console]::OutputEncoding=UTF8` (ConsoleHost decodes native-command output through that process-start-cached encoding; .NET Framework never re-reads it after `chcp` — measured: `cmd /c chcp` reported 65001 while `cmd /c type` of a UTF-8 file still garbled, and presetting both layers made the bytes exact) — folded into PowerShell's existing `-Command` payload (with a `-NoExit -Command` stand-in keeping the shell interactive when integration injection is off), and cmd wrapped as `/k chcp 65001>nul&title %COMSPEC%` (the `title` reset keeps the chcp command line from lingering as the session title), while wsl and unknown shells stay untouched (WSL runs its own UTF-8 world and arbitrary shells have no safe argv seam). The rewrite is argv-only: the user env merge semantics are untouched, `chcp`'s own output is suppressed, and the ConPTY startup handshake and startup-window resize gate see the same traffic as before. Known trade-off: at code page 65001, legacy programs that still emit GBK (e.g. `type` of an ANSI/GBK-encoded file) garble the other way round — the same trade as Windows Terminal's "Use Unicode UTF-8" beta option and every modern terminal.
- **批量操作目标行跟随终端改名（#193b，需宿主 ≥ `workbenchTitles` 通道）**。批量发送面板的目标行标签此前只认连接名：用户给底部 dock 终端条目改名后，面板里仍显示连接名。现宿主 `host.listConnections` 每行新增 `workbenchTitles`（宿主按「dock 终端条目 → 工作台 tab」聚合、dock 在前），标签优先级扩展为 标题 → 连接名 → user@host；旧宿主缺该字段时行为完全不变。
  **Batch-send target rows follow renamed terminals (#193b, requires a host with `workbenchTitles`).** Batch-send rows previously only knew the connection name, so renaming a bottom-dock terminal entry never showed up in the panel. The host's `host.listConnections` rows now carry `workbenchTitles` (aggregated as dock entries first, then workbench tabs); the label priority becomes title → connection name → user@host, with behavior unchanged on hosts that lack the field.
- **命令历史采集修复 Tab 补全与方向键脱敏行（#192）+ 历史条数可配置**。历史面板此前只在「按键模型逐字出现在屏幕回显」时采集命令：Tab 补全后继续输入（cp/mv 补全路径、sh 脚本名）会让模型停在过期前缀上，方向键召回（重跑 sh 脚本的最常用姿势）与光标移动又让模型整段被 ESC 块跳过——两类日常流程的命令都进不了历史。现 EnterLineTracker 按行记录「首个行重写事件时的模型锚点 + 其后可见按键回显活性证明」，从屏幕反向提取命令（证明在光标行、锚在重写前缀，venv 式提示符与重定向已验证）；反斜杠续行（多行 cp/管道）并入单条，与远端历史导入同语义，Ctrl+C 丢弃草稿；凭据/选择类提示与 readline 反向搜索 UI 行双重拒绝（延续 #150）。命令历史上限改为可配置（设置项，默认不变）。
  **Command history captures Tab/arrow-desynced lines (#192) and a configurable history cap.** The history panel previously recorded a command only when the keystroke model appeared verbatim in the screen echo: typing after Tab completion desynced the model onto a stale prefix, and arrow-key recall (the usual way to re-run a script) or cursor moves left the model empty — both everyday flows silently never reached history. EnterLineTracker now records, per line, the model at the first line-rewrite event (anchor) plus the visible keys typed after it (echo-liveness proof) and re-derives the command from the screen; backslash continuations join into a single entry with the same semantics as the remote history import, Ctrl+C discards the draft, credential/selection prompts and readline reverse-search UI lines stay rejected (carrying #150 forward). The history count becomes configurable in settings (default unchanged).
- **快捷指令执行后 ghost 行内建议残留消除（#196）**。快捷指令 Run/Paste 与 sudo -v 刷新是 PTY 程序化写入、不经用户键入路由，ghost 门状态机不推进——已展示的灰字建议重锚到回滚贴底的光标行上且不自动消失（「执行快捷指令后最下面有个文字挡住光标行」）。现 writeQuickCommand（Run/Paste 两态）与 sendSudoRefresh 在写入前先消除 ghost，对齐粘贴路径的既有语义；带组合桩回归用例（修复前 4 例失败，修复后全绿）。
  **Ghost inline suggestions no longer linger after quick commands (#196).** Quick-command Run/Paste and the sudo -v refresh write to the PTY programmatically, bypassing the user-typing route, so the ghost gate never advances and a shown suggestion re-anchors onto the cursor row and stays there ("text blocking the cursor line after running a quick command"). writeQuickCommand (both modes) and sendSudoRefresh now dismiss the ghost before sending, matching the existing paste-path semantics, with a composed-stub regression spec (4 failing cases before the fix, all green after).
- **SFTP 拖拽高亮在拖拽取消后不再卡住（#197）**。文件拖入经子元素离开窗格时（拖出窗口、Esc 取消）`@dragleave.self` 不触发，SFTP 窗格的上传高亮遮罩永久卡住。现按 `relatedTarget` 判定离开（子树内离开保持高亮不闪烁，指向外部或 null 即复位），终端窗格高亮同生命周期，另加窗口级 dragleave 兜底；组合式生命周期用例 + smoke 走查复现旧失败。
  **SFTP drag highlight unsticks when a drag is cancelled without drop (#197).** File drags entering the SFTP pane lit the upload overlay, but `@dragleave.self` only cleared it when the leave fired on the pane element itself — a leave bubbling from a child (dragging out of the window, Esc cancel) swallowed the event and the pane stayed stuck on the overlay. The reset now decides by `relatedTarget` (leaves inside the subtree keep the highlight without flicker, leaves pointing outside or null reset it), the terminal pane highlight shares the same lifecycle, and a window-level dragleave fallback clears both flags; covered by a composable lifecycle spec and a smoke_ui_mock walkthrough reproducing the old failure.

## [0.7.7-beta.1] — 2026-10-16

> 预发布基线说明：调度任务（task-provider）功能声明继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。sidecar `task/*` 实现与本地 Shell 连接类型保留，待上游发布后恢复。
> **Pre-release note:** the scheduler task-provider contribution stays withheld — the DBX host has not shipped the task-provider capability yet. The sidecar `task/*` implementation and the Local shell connection type are kept; the declaration returns once upstream ships.

> 预发布基线说明：调度任务（task-provider）功能声明继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。sidecar `task/*` 实现与本地 Shell 连接类型保留，待上游发布后恢复。
> **Pre-release note:** the scheduler task-provider contribution stays withheld — the DBX host has not shipped the task-provider capability yet. The sidecar `task/*` implementation and the Local shell connection type are kept; the declaration returns once upstream ships.

- **连接提速：SSH 连接不再白等 4.5 秒**。0.7.6 引入的 `connection/protocol` 前端查询窗口对 SSH 连接永远拿不到答案（sidecar 只暂存非 SSH 协议），于是每次打开 SSH 连接都在拨号前多等一整个窗口；现 sidecar 对已登记的 SSH 连接直接回答 `"ssh"`，前端窗口同时从「恢复态 10×500ms / 常规 2×250ms」收敛到「4×250ms / 2×250ms」，实测同一连接的协议查询从 10 次、跨 4.5 秒降到 4 次、跨 0.75 秒。
  **Faster connects: SSH no longer idles for 4.5 seconds.** The `connection/protocol` query window introduced in 0.7.6 could never be answered for SSH connections (the sidecar only stages non-SSH protocols), so every SSH connection spent a full window waiting before dialing; the sidecar now answers `"ssh"` for registered SSH connections and the frontend window shrinks from 10×500ms (restore) / 2×250ms (regular) to 4×250ms / 2×250ms — the measured query burst for one connection drops from 10 calls over 4.5 seconds to 4 calls over 0.75 seconds.
- **宽字符行上关键词高亮与链接定位修复（#185）**。关键词高亮、动作链接常驻虚线与可点击链接在含中文等宽字符的行上整体左移：命中的 start/end 是 `translateToString` 文本的 UTF-16 下标，而装饰的 x/width 与链接 range 需要的是单元格列号，每个宽字符差 1 列——中文行上时间戳、IP 尾部露白、命中点涂错，链接悬停与点击也点不中。现按「字符 → 列号」表换算后再挂装饰：优先取 xterm `translateToString` 的 `outColumns` 输出，公开包装类不转发该参数或旧版 xterm 不支持时逐格 `getCell()` 回退（宽字符按格宽前进、行尾补哨兵），两代实现都有配套用例覆盖。
  **Keyword highlights and links now line up on wide-character rows (#185).** Highlight overlays, persistent action-link underlines and clickable links all shifted left on rows containing CJK and other wide characters: match start/end are UTF-16 indices from `translateToString`, while decoration x/width and link ranges need terminal cell columns — every wide character costs one column, so timestamps and IPs leaked their tails on Chinese rows and link clicks missed. Decorations are now placed through a character-to-column table: xterm's `translateToString` `outColumns` output when available, with a cell-by-cell `getCell()` fallback (wide characters advance by cell width, end-of-row sentinel) when the public wrapper doesn't forward the parameter or older xterm lacks it; both paths carry dedicated test coverage.
- **终端 2026 同步窗跨帧边界不再长时间卡死**。PTY 读边界把一帧的同步输出窗（CSI ?2026 h…l）切成两个数据块时，结束序列会被渲染 hold 队列挡住，而 hold 期间的写入不调度任何 flush，唯一出口是 1MiB 字节帽——codex cli 这类每帧重绘都包同步窗的流式应用要积 20 分钟以上才渲染一次，表现为终端长时间静止。现 hold 到 100ms（对标 WezTerm 的同步超时）即整批放行，结束序列先到则取消定时器；健康应用的同帧 h/l 配对行为不变。
  **Terminal no longer stalls for a long time when a 2026 synchronized-update window spans a read boundary.** When a PTY read boundary splits one frame's synchronized-update window (CSI ?2026 h…l) into two chunks, the end sequence gets stuck behind the render hold queue — and writes during a hold schedule no flush, so the only escape was the 1MiB byte cap; streaming apps like codex cli that wrap every frame in a sync window could sit frozen for 20+ minutes. The hold now releases the whole batch after 100ms (matching WezTerm's sync timeout) and an earlier end sequence cancels the timer; well-behaved same-frame h/l pairs behave exactly as before.
- **手动重连前先恢复 SSH 连接注册**。工作台还活着但 sidecar 里的连接注册已失效时（例如连接在侧边栏被编辑——宿主摘掉 connected 标记且不回推插件），重连只会拿旧凭据反复失败。现在「Connection is not active」类错误的第一次重试前，前端先请宿主按 vault 最新配置重放连接生命周期（凭据不下发 webview），再进入有界轮询；宿主重开失败立即呈现错误，不再对空连接表反复发起会话打开。
  **Manual reconnects restore the SSH connection registration first.** When a live workbench outlives its sidecar connection registration (for example after the connection was edited in the sidebar — the host drops the connected flag without notifying the plugin), reconnects kept failing on stale credentials. The first retry for a "Connection is not active" error now asks the host to replay the connection lifecycle from the vault-backed latest configuration (credentials never reach the webview) before the bounded polling resumes; a failed reopen surfaces the error immediately instead of hammering session opens against an empty connection table.
- **内部：本地任务进程组终止改用 `killpg` 直接系统调用**。本地 Shell/定时任务的进程组清理此前经外部 `kill` 二进制组杀，其负 pid argv 处理在部分环境下有误伤宿主进程的风险；改为 `libc::killpg` 直接系统调用后无外部二进制解析风险，进程组拆除延迟也更低（免一次 fork/exec）。
  **Internal: local task process-group teardown uses the killpg syscall directly.** Local shell/task process-group teardown previously shelled out to the external `kill` binary, whose negative-pid argv handling risks collateral damage to host processes in some environments; the direct `libc::killpg` syscall removes that risk and tears the group down faster (no fork/exec).
## [0.7.6] — 2026-10-12

- **0.7.6 正式版**。内容与 [0.7.6-beta.1](#076-beta1--2026-10-12) / [0.7.6-beta.2](#076-beta2--2026-10-12) / [0.7.6-beta.3](#076-beta3--2026-10-12) 三个预发布完全一致：关键词高亮显示方式全局可选（#180）、工作台布局/视图偏好跨重启持久化与水合登记修复（#178/#181）、SFTP 自动连接偏好（#179）、本地 Shell 全套增强（右键粘贴修复、复制反馈与选区快照、设置保存、env/cwd 启动参数、「选择 Shell 打开」）、Docker 容器 shell 退出不再接力（#182）与表格横向滚动回流，经 beta 验证后仅版本号转正；manifest 版本从 `0.7.6-beta.3` 提升为 `0.7.6`。调度任务功能声明继续摘除——待 DBX 上游发布宿主侧 task-provider 能力后恢复。
  **0.7.6 stable.** Content is identical to the [0.7.6-beta.1](#076-beta1--2026-10-12) / [0.7.6-beta.2](#076-beta2--2026-10-12) / [0.7.6-beta.3](#076-beta3--2026-10-12) pre-releases: the keyword-highlight display mode (#180), cross-restart workbench layout persistence with hydration-registration fixes (#178/#181), the SFTP auto-connect preference (#179), the full local-shell enhancement set (right-click paste fix, copy feedback and selection snapshot, settings save, env/cwd launch parameters, "Open with Shell"), Docker container-shell no-chain-after-exit (#182) and the carried-over table-scrolling fix — promoted after beta validation with only the version number finalized; the manifest version moves `0.7.6-beta.3` → `0.7.6`. The scheduler feature declaration stays withheld until the DBX host ships the task-provider capability.

## [0.7.6-beta.3] — 2026-10-12

> 预发布基线说明（延续 beta.1）：调度任务（task-provider）功能声明在本预发布线继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。sidecar `task/*` 实现与本地 Shell 连接类型保留，待上游发布后恢复。
> **Pre-release note (carried over from beta.1):** the scheduler task-provider contribution stays withheld on this line — the DBX host has not shipped the task-provider capability yet. The sidecar `task/*` implementation and the Local shell connection type are kept; the declaration returns once upstream ships.

- **本地 Shell：启动目录、环境变量与「选择 Shell 打开」**。`local/terminal/start` 新增 `env` 参数（逐条净化：空名/`=`/控制字符/超限丢弃，TERM 族托管键忽略）；`io.dbx.ssh.local` 连接表单新增 cwd/env 字段，设置菜单新增「启动目录 + 环境变量编辑器」（偏好 localShellCwd/localShellEnv，与连接级合并：cwd 重开继承 > 连接 > 偏好，env 同名连接覆盖）；会话菜单新增「选择 Shell 打开」子页（dock「+」同款发现列表，一次性 override 不改默认偏好）；本地模式面板收口三层防线（进入前收起 SFTP 分栏/批量栏、恢复层不水合分栏、overlay 补 localUiMode 门），修掉 SSH 分栏切本地与布局镜像带病启动的幽灵分栏。
  **Local shell: working directory, environment variables, and "Open with Shell".** `local/terminal/start` gains a sanitized `env` parameter; the `io.dbx.ssh.local` connection form gains cwd/env fields and settings gains a "startup directory + environment variable editor" (connection-level wins over preferences); the session menu gains an "Open with Shell" subpage (one-shot override, default preference untouched); and the local-mode panel collapse now has three layers of defense, fixing ghost split panes when switching from SSH splits or restoring from a poisoned layout mirror.
- **Docker：容器 shell 退出后不再接力（#182）**。此前 `bash || zsh || fish || ash || sh` 链在命令非零退出后继续启动后续 shell——用户 `exit` 后仍留在容器内并看到缺 shell 报错；现改为 `command -v` 探测后 `exec` 启动，所选 shell 以任意状态退出即结束会话并保留退出码。
  **Docker: container shell no longer chains after exit (#182).** The previous `bash || zsh || …` fallback kept starting the next shell after a non-zero exit, trapping users inside the container with a missing-shell error; it now probes with `command -v` and `exec`s the shell, so any exit ends the session and preserves the exit code.
- **Docker：表格横向滚动三修（0.7.5 修复回流）**。表格横向滚动条修复此前随 0.7.5 发布（滚动条可见 + 名称/操作列粘性），但未回流主线、0.7.6 系列一度退化；本次自 0.7.5 发布线收编。
  **Docker: table horizontal scrolling (0.7.5 fix carried over).** The scrollbar-visibility and sticky name/action column fixes shipped in 0.7.5 but never made it back into the mainline, regressing in the 0.7.6 series; this release brings the fix over from the 0.7.5 release line.

## [0.7.6-beta.2] — 2026-10-12

> 预发布基线说明（延续 beta.1）：调度任务（task-provider）功能声明在本预发布线继续摘除——DBX 上游尚未发布宿主侧 task-provider 能力。sidecar `task/*` 实现与本地 Shell 连接类型保留，待上游发布后恢复。
> **Pre-release note (carried over from beta.1):** the scheduler task-provider contribution stays withheld on this line — the DBX host has not shipped the task-provider capability yet. The sidecar `task/*` implementation and the Local shell connection type are kept; the declaration returns once upstream ships.

- **关键词高亮显示方式全局可选「背景色块 / 字体颜色」（#180）**。规则色此前只有「装饰层半透明铺底」一种画法；设置页新增全局显示方式开关——「字体颜色」把规则色交给 xterm decoration 的 `foregroundColor` 直接染命中字形（只染字、不铺底），DOM 与 WebGL 两条渲染路径都生效，GPU 渲染不受影响；默认「背景色块」与既有行为完全一致，脏值一律回落，升级不改动画法。
  **Keyword highlights gain a global display mode: background block or text color (#180).** Rule colors previously had a single rendering style (a translucent overlay fill). Settings now offer a global display-mode switch — "text color" hands the rule color to the xterm decoration `foregroundColor`, tinting only the matched glyphs with no fill; it is consumed by both the DOM and WebGL render paths, so GPU rendering is unaffected. The default "background block" keeps the existing behavior verbatim, and any stale stored value falls back to it.
- **工作台布局与视图偏好跨重启持久化（#178）**。终端/SFTP 左右布局、分栏比例、SFTP 面板开合、自定义列显隐与列宽、显示隐藏文件、排序规则此前随会话孤儿化，重启一律回落硬编码默认；现在经双持久层（pluginStore 全局偏好 + 布局镜像）跨重启保留，宿主 workbenchState 桥的每工作台恢复仍优先。空提示符快捷键引导的开关与「用过即散」旗标补齐水合登记，重启后设置不再丢失。
  **Workbench layout and view preferences now survive restarts (#178).** Pane order, split ratio, SFTP pane visibility, custom column visibility/widths, hidden-file display and sort rules were previously keyed to the session and reset to hardcoded defaults on every restart; they now persist through a dual layer (a pluginStore global preference plus a layout mirror), while per-workbench state restored via the host workbenchState bridge still wins. The prompt-hints onboarding toggle and its one-shot dismissal flag are now registered for hydration, so those settings also survive restarts.
- **SFTP 自动连接偏好（#179）**。新增全局「SFTP 自动连接」开关（默认开，行为不变）：关闭后连接成功不再自动拉取远端列表——未开 SFTP 子系统的服务器不再每次连接弹错误横幅；首次手动打开 SFTP 面板时惰性补载一次。入口在「自定义列」popover。
  **SFTP auto-connect preference (#179).** A new global "SFTP auto-connect" switch (default on, unchanged behavior): when off, a successful connect no longer prefetches the remote listing — servers without an SFTP subsystem stop surfacing an error banner on every connect, and the first manual open of the SFTP pane lazily fetches the listing once. The switch lives in the "Customize columns" popover.
- **本地 Shell 终端右键粘贴修复**。会话门此前只检查 SSH 会话，本地 Shell/Telnet/串口会话下粘贴确认后字节静默丢失（感知为「右键没动静」）；会话门改为按活动传输判定，与终端写入分派对齐，本地粘贴顺带进入命令历史采集。
  **Local shell terminals: right-click paste is fixed.** The paste gate only checked the SSH session, so on local shell/Telnet/serial sessions confirmed paste bytes were silently dropped (the menu appeared to do nothing); the gate now accepts whichever transport is active, matching the terminal-write dispatch, and local pastes join command-history capture as well.
- **右键复制反馈、选区快照与本地 Shell 设置保存（#178 跟进）**。空选区点「复制」此前无任何反馈且菜单不关，现在无论成败都关菜单并给明确提示；选区在菜单打开瞬间快照，弹层接管焦点后不再复制到空串。本地 Shell 连接的设置保存按钮此前恒灰（会话元数据按 SSH 假设缺失即卡死），现在本地会话放行全局偏好保存、仅跳过 SSH 会话级段。
  **Right-click copy feedback, selection snapshot, and Local shell settings save (#178 follow-up).** Clicking "Copy" with an empty selection previously gave no feedback and left the menu open; the menu now always closes and empty selections say so explicitly. The selection is snapshotted the moment the menu opens, so focus-taking popovers no longer copy an empty string. The Local shell settings save button was permanently disabled because session metadata was assumed to be SSH-shaped; local sessions now save global preferences while skipping only the SSH session-scoped sections.
- **内部：CI 基线修复**。Rust 侧清零 clippy `-D warnings`（`let _ =` 单元值、参数数量上限、悬空 doc comment）并补齐 `cargo fmt`；同步 main 的关键词显示方式与持久化两个特性（合并冲突按双持久层语义收口）。前端 RDP 模块断链在本预发布线此前已修复。
  **Internal: CI baseline repairs.** The Rust side is now clean under clippy `-D warnings` (unit `let _ =` bindings, argument-count ceiling, dangling doc comments) and `cargo fmt` is applied; the keyword display-mode and persistence features are merged in from main with the conflict resolved under the dual persistence-layer semantics. The frontend RDP module breakage was already fixed earlier on this pre-release line.

## [0.7.6-beta.1] — 2026-10-12

> 预发布基线说明：调度任务（task-provider）功能声明在本预发布线摘除——DBX 上游尚未发布宿主侧 task-provider 能力，声明会在宿主加载时报未知贡献类型。sidecar `task/*` 实现与本地 Shell 连接类型保留，待上游发布后恢复。
> **Pre-release note:** the scheduler task-provider contribution is withheld on this line — the DBX host has not shipped the task-provider capability yet and rejects the unknown contribution type at load time. The sidecar `task/*` implementation and the Local shell connection type are kept; the declaration returns once upstream ships.

- **本地 Shell 连接可直接打开**。`io.dbx.ssh.local` 连接此前只能作为（未发布的）调度任务目标，宿主侧要求每个连接提供者声明工作台或文件系统提供者，双击已保存的本地 Shell 连接会报 "does not declare a workbench or filesystem provider"。现在该连接声明 Terminal 工作台，`connection/protocol` 返回 `local` 协议，工作台按本地 Shell 路由（`local/terminal/start`）而不再误拨 SSH。
  **Local shell connections are now openable.** The `io.dbx.ssh.local` provider previously existed only as a (yet unreleased) scheduler target; the host requires every connection provider to declare a workbench or filesystem provider, so opening a saved Local shell connection failed with "does not declare a workbench or filesystem provider". The connection now declares the Terminal workbench, `connection/protocol` reports the `local` protocol, and the workbench routes it to a local shell session instead of dialing SSH.
- **RDP：CredSSP 通道绑定修复（域机 EPA 强制可用）**。域控开启扩展保护（EPA）强制时 NTLM 认证结构性被拒——CredSSP 客户端从不发送 `tls-server-end-point` 通道绑定哈希。补丁横跨 vendored 认证链五个 crate（channel bindings 装配、NTLM MIC 纳入、`connect_finalize` 透传），公司域机由 CredSSP 结构性失败收敛为服务器凭据级判定。
  **RDP: CredSSP channel-binding fix (EPA-enforced domain machines).** With Extended Protection enforced, NTLM authentication was structurally refused because the CredSSP client never sent the `tls-server-end-point` channel-binding hash. The patch spans five vendored authentication-chain crates (binding assembly, NTLM MIC inclusion, `connect_finalize` pass-through); domain-joined hosts now fall back from a structural CredSSP failure to a normal credential-level verdict.
- **RDP 工作台整理**。RDP 连接隐藏 SSH 专属工具组（sudo/SFTP/隧道等），新增缩放与大文本粘贴工具；RDP 后端由单文件拆为模块组（会话/帧/输入/证书/剪贴板/安全/限额/wire）。
  **RDP workbench clean-up.** RDP connections hide the SSH-specific toolbar groups (sudo/SFTP/tunnels) and gain zoom plus large-text paste tools; the RDP backend is split from a single file into a module group (session/frame/input/cert/clipboard/security/limits/wire).
- **导入对话框在 Windows 置顶（#160）**。「导入连接」第二段系统文件对话框没有置顶 owner，常弹在 DBX 主窗之后——用户以为导入未执行而重试，撞上防重入守卫报 "already open"。对话框现挂不可见置顶 owner 表单，守卫文案给出「可能被遮挡」指引。
  **Import dialog stays on top on Windows (#160).** The second native file dialog had no topmost owner and often opened behind the DBX window — users assumed the import did nothing and retried into the single-flight guard. The dialog now parents to an invisible topmost owner form, and the guard message explains the window may be behind.
- **MCP 工具清单瘦身（#172）**。`tools/list` 串行化 143.7k 字符，桥模式下被 MCP 客户端判超限落盘。自明参数描述整条去除、行为语义参数保留精简版，降到 100.2k（约 -30%），并以预算测试钉住上限。
  **MCP tool listing slimmed (#172).** `tools/list` serialized to 143.7k chars and exceeded MCP client result caps in bridge mode. Self-evident parameters drop their descriptions entirely while behavioral ones keep condensed wording, bringing it to 100.2k (about -30%), with a budget test pinning the ceiling.
- **SFTP「打开方式」兼容自定义下载目录（#175）**。remote-edit 路径守卫回落在默认基址解析，自定义下载目录的用户全部校验必然失败（"not inside the remote-edit directory"）。守卫与前端取值同源（downloadDir 偏好优先），跨目录文件依旧被拒。
  **SFTP "Open with" honors a custom download directory (#175).** The remote-edit path gate resolved against the default base, so users with a custom download directory always failed validation ("not inside the remote-edit directory"). The gate now resolves from the same source as the frontend (the downloadDir preference wins), while cross-directory files stay rejected.
- **Docker 面板兼容旧版 daemon 并按工作台绑定（#168）**。`docker ps --format` 的 `.State` 占位符需 Docker 1.13+，旧 CLI 整条模板报错且被静默——面板空列表无提示；现自动回退 legacy 占位符集并由 Status 文本推导状态。多台服务器同时有会话时面板此前绑「全局最新会话」而错乱，现严格绑定所在工作台的连接。
  **Docker panel supports legacy daemons and binds to its workbench (#168).** The `.State` placeholder needs Docker 1.13+; older CLIs fail the whole template silently, leaving an unexplained empty list — the collectors now fall back to a legacy placeholder set and derive state from the Status text. The panel previously bound to the globally newest session and mixed machines up; it now binds strictly to its own workbench's connection.
- **SFTP 多文件上传批次进度卡（#165）**。一次选择/拖拽/粘贴的多文件在传输面板聚合成「文件 N/M · 总字节」进度卡，整批常驻填补逐文件卡交接空窗（"传完就没、突然又来几个进度条"）；文件夹上传同款语义。七语覆盖。
  **Batch progress card for multi-file SFTP uploads (#165).** Files picked/dropped/pasted together aggregate into a "files N/M · bytes" progress card that stays up for the whole batch, filling the gap between per-file cards ("finished, nothing there, then more bars suddenly"); folder uploads keep their existing aggregate card. All seven languages covered.
- **工作台布局持久化修复（#178、#176-3）**。三层根因：空提示符引导的消散旗标两键漏注册持久化白名单（每次重开都弹引导）；宿主未实现 workbenchState 桥时 paneOrder/自定义表头/SFTP 面板开合/列宽整组静默不持久（新增 pluginStore 单键镜像兜底）；恢复路径不等异步水合完成。隐藏文件显隐与列表排序规则一并接入持久化。
  **Workbench layout persistence fixed (#178, #176-3).** Three stacked causes: the prompt-hints dismissal keys were missing from the hydration whitelist (the guide bar reappeared on every relaunch); without the host's optional workbenchState bridge the pane order, custom column headers, SFTP pane toggle and column widths silently never persisted (now mirrored into pluginStore as a fallback); and the restore path raced the asynchronous hydration. Show-hidden-files and the list sort rule are persisted too.

## [0.7.5-beta.1] — 2026-10-07

- **SFTP 大目录滚动修复**。文件较多时鼠标滚动失效、列表展示不全——虚拟滚动的窗口 spacer 与行列表被 v-else 写成了互斥：滚动过前几行（spacer 开始撑高）后整个行列表就不再渲染（2000 文件夹具实测：滚到底行数为 0）。现在 spacer 与行并存，滚到底最后一个文件可见；新增 2000 行大目录 mock 夹具与 App.vue 源码结构守卫用例防回归。
  **SFTP large-directory scrolling fix.** With many files, wheel scrolling died and the list was cut off — the virtual-scroll window spacer and the row list were wrongly paired with v-else, so past the first few rows (once the spacer started growing) the entire row list stopped rendering (measured with a 2000-file fixture: zero rows rendered at the bottom). Spacer and rows now coexist and the last file is reachable, with a 2000-row mock fixture and an App.vue source-structure guard test to prevent regressions.
- **弹窗窄视口溢出修复**。窗口较窄时弹窗右半偏出屏幕（最宽的审计日志 680px 弹窗最先暴露）——DialogContent 定位器是 grid 但未定义轨道，弹窗 `width: min(680px, 100%)` 的百分比按内容尺寸解析、收缩失效。定位器显式 `minmax(0, 1fr)` 列/行轨道后，所有弹窗在窄视口正确收缩并保持居中，宽视口行为不变；新增定位器结构守卫用例。
  **Narrow-viewport dialog overflow fix.** On narrower windows dialogs (the widest, Audit log at 680px, first to show it) had their right half pushed off-screen — the DialogContent positioner was a grid with no explicit tracks, so the dialog's `width: min(680px, 100%)` resolved its percentage against content size and never clamped. The positioner now pins `minmax(0, 1fr)` columns/rows; every dialog shrinks and stays centered on narrow viewports, unchanged at wide ones, with a positioner structure guard test.
- **文本预览选区色加深**。打开文本文件后鼠标选取的高亮与背景几乎无法区分（亮色主题下对比度仅 ~1.2:1）——明暗两套选区色加深并提高不透明度（light `#93b4e088`→`#7cabecad`、dark `#5f6f8a88`→`#6481b8ad`），选中范围清晰可辨。
  **Text-preview selection color deepened.** The mouse-selection highlight in an opened text file was nearly indistinguishable from the background (~1.2:1 contrast on the light theme) — both light and dark selection colors are deepened with higher opacity (light `#93b4e088`→`#7cabecad`, dark `#5f6f8a88`→`#6481b8ad`) so selections read clearly.

## [0.7.5] — 2026-10-07

- **0.7.5 正式版**。内容与 [0.7.5-beta.2](#075-beta2--2026-10-07) / [0.7.5-beta.3](#075-beta3--2026-10-07) 两个预发布完全一致（#151 SFTP 大目录滚动、#153 弹窗窄视口溢出、#155 文本预览选区色、Docker 面板表格布局共四处修复，经 beta 验证后仅版本号转正）；manifest 版本从 `0.7.5-beta.3` 提升为 `0.7.5`，RDP client_build 编码恢复按 patch 段计算（705）。不含 scheduler 任务功能——该功能需宿主侧配套，待 DBX 支持后在 main 上另行发版。
  **0.7.5 stable.** Content is identical to the [0.7.5-beta.2](#075-beta2--2026-10-07) / [0.7.5-beta.3](#075-beta3--2026-10-07) pre-releases (four fixes: #151 SFTP large-directory scrolling, #153 narrow-viewport dialog overflow, #155 text-preview selection color, and the Docker panel table layout — promoted after beta validation with only the version number finalized); the manifest version moves `0.7.5-beta.3` → `0.7.5` and the RDP client_build encoding returns to the plain patch segment (705). No scheduler feature — that needs matching host support and ships later from main.

## [0.7.5-beta.3] — 2026-10-07

- **Docker 面板表格布局修复**。列内容过宽时横向滚动条被全局隐藏规则吞掉、操作列的下拉按钮被内容推出视口。现横向溢出时滚动条显式可见可拖(.file-rows 同款例外);容器名首列与操作按钮末列改为粘性列——滚动中名称固定靠左、操作按钮固定靠右永不被遮挡,粘性列带浮层同底色与 1px 分隔缘;表格切 separate 边框模型(Firefox 粘性单元格边框正确随滚动绘制,视觉等价)。
  **Docker panel table layout fix.** With wide content the horizontal scrollbar was swallowed by the global scrollbar-hiding rule and the row actions' dropdown trigger was pushed out of view. The scrollbar is now explicitly visible on horizontal overflow (same exception pattern as .file-rows); the container-name first column and the actions last column are sticky — the name stays pinned left and the dropdown trigger stays pinned right while scrolled content slides beneath, each on an opaque popover background with a 1px separator edge. The table switched to the separate border model so Firefox paints sticky-cell borders correctly (visually identical).

## [0.7.5-beta.2] — 2026-10-07

基于 0.7.4 的三个 bug 修复预发布(不含 0.7.5 调度任务功能;该功能需宿主侧配套,待 DBX 支持后另行发版)。
Three bug fixes on top of 0.7.4 as a pre-release (no scheduler feature — that needs matching host support and ships later).

- **SFTP 大目录滚动修复**(#151)。文件较多时鼠标滚动失效、列表展示不全——虚拟滚动的窗口 spacer 与行列表被 v-else 写成了互斥:滚动过前几行(spacer 开始撑高)后整个行列表就不再渲染(2000 文件夹具实测:滚到底行数为 0)。现在 spacer 与行并存,滚到底最后一个文件可见;新增 2000 行大目录 mock 夹具与 App.vue 源码结构守卫用例防回归。
  **SFTP large-directory scrolling fix (#151).** With many files, wheel scrolling died and the list was cut off — the virtual-scroll window spacer and the row list were wrongly paired with v-else, so past the first few rows (once the spacer started growing) the entire row list stopped rendering (measured with a 2000-file fixture: zero rows rendered at the bottom). Spacer and rows now coexist and the last file is reachable, with a 2000-row mock fixture and an App.vue source-structure guard test to prevent regressions.
- **弹窗窄视口溢出修复**(#153)。窗口较窄时弹窗右半偏出屏幕(最宽的审计日志 680px 弹窗最先暴露)——DialogContent 定位器是 grid 但未定义轨道,弹窗 `width: min(680px, 100%)` 的百分比按内容尺寸解析、收缩失效。定位器显式 `minmax(0, 1fr)` 列/行轨道后,所有弹窗在窄视口正确收缩并保持居中,宽视口行为不变;新增定位器结构守卫用例。
  **Narrow-viewport dialog overflow fix (#153).** On narrower windows dialogs (the widest, Audit log at 680px, first to show it) had their right half pushed off-screen — the DialogContent positioner was a grid with no explicit tracks, so the dialog's `width: min(680px, 100%)` resolved its percentage against content size and never clamped. The positioner now pins `minmax(0, 1fr)` columns/rows; every dialog shrinks and stays centered on narrow viewports, unchanged at wide ones, with a positioner structure guard test.
- **文本预览选区色加深**(#155)。打开文本文件后鼠标选取的高亮与背景几乎无法区分(亮色主题下对比度仅 ~1.2:1)——明暗两套选区色加深并提高不透明度(light `#93b4e088`→`#7cabecad`、dark `#5f6f8a88`→`#6481b8ad`),选中范围清晰可辨。
  **Text-preview selection color deepened (#155).** The mouse-selection highlight in an opened text file was nearly indistinguishable from the background (~1.2:1 contrast on the light theme) — both light and dark selection colors are deepened with higher opacity (light `#93b4e088`→`#7cabecad`, dark `#5f6f8a88`→`#6481b8ad`) so selections read clearly.

## [0.7.4] — 2026-10-05

- **0.7.4 正式版**。内容与 [0.7.4-beta.1](#074-beta1--2026-10-05) 完全一致（sz 自动接收 + 终端/导入/批量发送加固 + 键权仲裁器工程项），经 beta 验证后仅版本号转正；manifest 版本从 `0.7.4-beta.1` 提升为 `0.7.4`，RDP client_build 编码恢复按 patch 段计算（704）。
  **0.7.4 stable.** Content is identical to [0.7.4-beta.1](#074-beta1--2026-10-05) (automatic sz receive + terminal/import/batch-send hardening + the key-arbiter engineering work), promoted after beta validation with only the version number finalized; the manifest version moves `0.7.4-beta.1` → `0.7.4` and the RDP client_build encoding returns to the plain patch segment (704).

## [0.7.4-beta.1] — 2026-10-05

- **ZMODEM 下载（sz）自动接收**。远端跑 `sz` 时终端自动接管收流：进度浮条（文件名/百分比/多文件计数/速度）+ 取消按钮，落盘与 trzsz 下载同一三段式——宿主 fileTransfer 逐块流式写入（不在内存攒整文件）、本机 sidecar 落盘（支持下载目录设置/每次询问/撞名冲突处理，完成后可一键「在文件夹中显示」）、web/docker 模式浏览器 saveFile 兜底（512 MiB 上限）。远端提供的文件名经净化处理（剥离路径段防 `../../` 逃逸、Windows 保留名/非法字符），上传期间或 trzsz 传输中的 `sz` 请求自动拒绝（远端干净退出）。检测器从「拦截协议帧」改为「透传+事件窗口」——协议帧必须原样到达前端 sentry 才能开接收会话；原「请改用 SFTP 面板」提示退役。会话录制文件将包含 sz 协议帧（与 trzsz 现状一致）。
  **ZMODEM downloads (sz) are now received automatically.** When the remote runs `sz`, the terminal takes over the stream: a progress overlay (file name, percent, multi-file counter, speed) with a cancel button, and saving through the same three-tier pipeline as trzsz downloads — streaming per-chunk writes via the host fileTransfer bridge (no whole-file buffering), sidecar saves to the local downloads directory (download-dir settings, ask-every-time, conflict resolution, reveal-in-folder), or the browser saveFile fallback in web/docker mode (512 MiB cap). Remote-provided file names are sanitized (path segments stripped against `../../` escapes, Windows reserved names and illegal glyphs), and an `sz` arriving during a pending rz upload or an active trzsz transfer is cleanly denied. The backend detector switched from suppressing protocol bytes to pass-through plus a dedup-only event window — the frames must reach the frontend sentry for a receive session to open, and the old "use the SFTP panel" notice is retired. Session recordings will contain sz protocol frames (consistent with the existing trzsz behavior).
- **导入对话框加固与跨平台一致**。「从文件导入私钥 / 导入连接」的系统对话框三处脚本插值补齐转义（AppleScript 路径中的 `"`/`\`、PowerShell 文案中的 `'`——含特殊字符的路径此前会让对话框静默失败乃至注入脚本）；同一对话框被占用时第二次「导入」立即提示「已在打开中」，不再并发弹出叠着的两个窗口；Linux 上 kdialog 的文件过滤从只认第一个扩展名改为与 zenity 同一扩展名集合（同一来源在不同桌面过滤范围一致）。
  **Import dialog hardening & cross-platform consistency.** Three script interpolation sites in the native pickers ("Import private key" / "Import connections") now escape properly (AppleScript `"`/`\` in paths, PowerShell `'` in labels — paths with such characters previously failed silently or could inject script); a second "Import" click while a dialog is already open now says so instead of stacking a second window; and on Linux the kdialog file filter accepts the full extension set instead of only the first one (same filtering as zenity).
- **终端提示符与转义序列修复**。远端 dotfile 自带 OSC 7 目录上报与插件钩子同时在场时，每个提示符前恒多一个空行——已去重；被截断的 CSI 转义序列后紧跟的提示帧此前漏判，导致该次输出后提示符仍然粘连输出尾部——现在正确重同步并补换行。
  **Terminal prompt & escape-sequence fixes.** When a remote dotfile emits its own OSC 7 alongside the plugin's hook, a spurious blank line appeared before every prompt — now deduplicated; a prompt frame arriving right after a truncated CSI escape sequence was missed (prompt still glued to output tails) — scanning now resynchronizes and inserts the newline correctly.
- **批量发送准确性**。本地终端会话在发送前复核存活——目标刷新到点击发送之间已关闭的会话现在如实报失败（此前恒报成功、命令悄悄丢失）；目标列表刷新加过期响应守卫（快速开合下拉不再被旧响应覆盖）；「保存为快速命令」的默认名按 code point 截断（emoji 不再被劈成乱码）。
  **Batch-send accuracy.** Local terminal sessions are liveness-checked right before sending — sessions closed between target refresh and the send click now honestly report failure (they used to always report success while silently dropping the command); the target list refresh discards stale responses (fast popover toggling no longer clobbers fresh data); quick-command default names truncate by code point (emoji no longer split into mojibake).
- **sudo 读文件与自动应答**。`sudo/readFile` 的显式 `length` 超上限时钳到 8 MiB 并如实上报 `truncated`（此前传超大值会把整个文件经 base64 约 4 倍放大灌进内存）；登录期密码自动应答词表补「口令:」（与「密码:」同构，中文提示的堡垒机/服务器不再停在提问）。
  **sudo reads & auto-answer.** An oversized explicit `length` on `sudo/readFile` is clamped to 8 MiB with `truncated` reported honestly (a huge value previously buffered the whole file at ~4× size through base64); the login password auto-answer vocabulary gains 「口令:」 (parallel to 「密码:」), so Chinese-prompting hosts no longer stall on the question.
- **会话关闭报错修正**。关闭会话时传输清理失败不再让「关闭会话」误报失败（会话此刻已关，报错只会误导重试并吃到 "not found"）——降级为 stderr 日志。
  **Session-close error fix.** A transfer-cleanup failure while closing a session no longer fails the close itself (the session is already gone; the error only misled retries into "not found") — it is logged to stderr instead.
- **工程门禁**。提示词判定引入前后端共同加载的统一语料（词表单侧改动不再静默漂移，语料即契约）；终端浮层（历史面板/引导条/ghost 建议/补全菜单/建议浮层/quick-select）的手工互斥矩阵收口为单一键权仲裁器优先级表，#150/#152 全部回归场景以快照用例钉死——下一个浮层的接入成本从改 N 处门降为加一行 claim。
  **Engineering gates.** Prompt-classification now runs on a shared corpus loaded by both the Rust and frontend test suites (single-side vocabulary changes can no longer drift silently — the corpus is the contract); the terminal overlays' hand-maintained mutual-exclusion matrix (history panel / prompt hints / ghost / completion menu / suggestions / quick-select) is collapsed into a single key-arbiter priority table with every #150/#152 regression scenario pinned as snapshot cases — integrating the next overlay costs one claim line instead of N gate edits.

## [0.7.3] — 2026-10-02

- **恢复连接右键动态端口映射二级菜单**。宿主 0.6.30 已发布 `dynamic` context-menu 贡献点，manifest 恢复 `manage-tunnels` 的 `dynamic: true`（0.7.2 曾因宿主未发布该字段而临时降级为声明式 `open-workbench`）。右键二级菜单重新提供管理入口、按预设逐条启动/停止、批量启动与停止所有映射；sidecar 侧 `contextMenu/resolve/manage-tunnels` 实现一直保留，本次无需后端改动。`engines.dbx` 相应收紧为 `>=0.6.30`——更早的宿主 manifest 解析器不认识 `dynamic` 字段会拒绝安装，版本约束给出干净的不兼容提示。
  **Restored the dynamic connection context-menu submenu for port forwards.** DBX 0.6.30 has shipped the `dynamic` context-menu contribution, so the manifest restores `dynamic: true` on `manage-tunnels` (0.7.2 had temporarily downgraded the entry to a declarative `open-workbench` action). The submenu again offers the manage entry, per-profile start/stop, start-all and stop-all; the sidecar's `contextMenu/resolve/manage-tunnels` implementation was kept all along, so no backend change is needed. `engines.dbx` is tightened to `>=0.6.30` — older hosts reject the manifest outright on the unknown `dynamic` field, and the version constraint turns that into a clean incompatibility message.

## [0.7.2] — 2026-10-01

- **修复 0.7.1 安装失败**。manifest 的连接右键「端口映射」项携带了宿主尚未发布的 `dynamic` 字段，宿主 manifest 解析器（`deny_unknown_fields`）会拒绝整个 manifest 并报 "unknown field `dynamic`"，现行全部 DBX 版本（含 0.6.29）都无法安装 0.7.1。现改为宿主已支持的声明式 `open-workbench` action：右键「端口映射」直接打开该连接的端口映射管理界面；依赖宿主动态菜单能力的逐条/批量二级菜单暂缓启用（sidecar 侧 `contextMenu/resolve/manage-tunnels` 实现保留，宿主能力在 0.6.29 之后的版本发布后，加回 `dynamic: true` 即恢复）。
  **Fixed: 0.7.1 failed to install.** The connection context-menu "Port forwards" entry carried a `dynamic` field the host has not shipped yet; the host manifest parser (`deny_unknown_fields`) rejects the whole manifest with "unknown field `dynamic`", so no current DBX version (including 0.6.29) could install 0.7.1. The entry now uses the host-supported declarative `open-workbench` action: right-clicking a connection opens that connection's port-forward manager directly. The per-profile start/stop submenu that depends on the unreleased host dynamic-menu capability is disabled for now (the sidecar's `contextMenu/resolve/manage-tunnels` implementation is kept; re-adding `dynamic: true` once the host capability ships, in a version after 0.6.29, restores it).

## [0.7.1] — 2026-10-01

- **修复内部远端采集在真实会话上全部秒失败**。命令取消重构引入的 watch 等待在「发送端已丢弃」分支错误地立即完成——`biased` select 的取消臂因此恒被抢占，`never_cancels()` 直通道上的每个 exec（metrics/processes/docker 面板/completion 执行器）未拨远端就返回 "Remote command was cancelled"（beta.16 起潜伏，冒烟此前未覆盖该车道）。修复为永久挂起（发送端丢弃 = 无人能再取消 = 走正常完成），并把把错误行为钉成契约的单测改判为断言挂起。
  **Fixed: every internal remote collection failed instantly on live sessions.** The cancellation-rework watch waiter completed immediately on a dropped sender, so the biased select's cancel arm always won — every exec on the `never_cancels()` direct path (metrics, processes, docker panel, completion executor) returned "Remote command was cancelled" without ever dialing the remote (latent since beta.16; the smoke suite had not covered that lane). It now parks forever (dropped sender = nobody can cancel = normal completion), and the unit test that had pinned the buggy behavior now asserts the pending semantics.

- **传输与远端进程安全加固**。远端命令取消改为优雅关闭通道（此前丢弃 russh Channel——远端进程残留、sudo timestamp 锁死）；会话自发断开（网络丢失）现在完整清理上传表项、`.part`/spool 与 metrics；SFTP 客户端缓存新增失效路径（死通道不再让该会话 SFTP 永久报错），树下载遇通道死亡立即中止整批，不再烧完队列逐文件登记失败。
  **Transfer & remote-process hardening.** Cancelling a remote command now closes the channel gracefully (previously it dropped the russh Channel, leaving remote processes behind and the sudo timestamp locked); a spontaneously dropped session (network loss) now cleans upload entries, `.part`/spool files and metrics; the SFTP client cache gained an invalidation path (a dead channel no longer errors that session's SFTP forever), and tree downloads abort the whole batch on channel death instead of failing every remaining file one by one.
- **数据完整性 fail-closed**。`rename-unique` 与 `copy` 占用预检遇到瞬时 lstat 错误不再当作「目标不存在/未占用」——链路抖动下曾可能静默覆盖既有文件；sudo 写暂存名与归档暂存名掺 uuid，并发同路径不再交错产出损坏文件。
  **Data-integrity fail-closed.** Transient lstat errors in `rename-unique` and copy occupancy pre-checks are no longer treated as "target absent/unoccupied" (a link flap could silently overwrite an existing file); sudo write-staging and archive staging names now carry a uuid so concurrent same-path writes can no longer corrupt each other.
- **吞吐与内存**。下载分片复用已打开的远端句柄（每片省 2 个 RTT，高延迟链路吞吐大幅提升）；MCP sftp_upload 超限文件不再全量读入内存、sftp_download 改为流式落盘；MCP multi_exec 的 parallel 模式此前实为串行（10 条 300 秒命令排 3000 秒），改真并发；connections 写锁不再横跨整个 SFTP 传输（一次大传输不再堵死全部 MCP 工具调用）。
  **Throughput & memory.** Download chunks reuse the open remote handle (2 fewer RTTs per chunk — a large win on high-latency links); MCP sftp_upload no longer buffers oversized files fully in memory and sftp_download streams to disk; MCP multi_exec's parallel mode was actually serial (ten 300s commands queued for 3000s) and is now truly concurrent; the connections write lock no longer spans whole SFTP transfers, so one big transfer can no longer stall every MCP tool call.
- **前端批处理与面板修复**。数千文件批次的传输调度从 O(n³) 降到摊还 O(1)（大批次不再冻结主线程）；修回放加载竞态/倍速跳变、重连定时器叠加双开会话、OTP 面板失败后每秒重试、列宽拖拽监听泄漏、补全 worker 线程泄漏等；指标卡失败提示补七语文案。
  **Front-end batching & panel fixes.** Transfer scheduling for multi-thousand-file batches dropped from O(n³) to amortized O(1) (large batches no longer freeze the UI); fixed replay-load races/speed-jump drift, reconnect timer stacking that double-opened sessions, the OTP panel's per-second retry hammering, column-drag listener leaks and completion worker leaks; metrics failure notices gained localized copy in all seven languages.
- **MCP/stdio 稳健性**。stdio 行读取带上限预检（对端无换行流不再全额缓冲）；sudo 读文件 8 MiB 上限；confirm 弹窗被人工改写后的命令重跑全部安全闸（破坏性/白名单/只读不再被绕过）。
  **MCP/stdio robustness.** stdio line reads bound-check before buffering (a newline-less stream no longer buffers unbounded); sudo file reads capped at 8 MiB; a command hand-edited in the MCP confirm dialog now re-runs all safety gates (destructive/allowlist/read-only checks can no longer be bypassed).
- **工程门禁**。sidecar 方法名升级四路比对（backend 分派 ↔ mock 桩 ↔ 前端 invoke ↔ 协议文档）并纳入 CI；修复脚本对连字符方法名与别名分支的两个盲区，暴露的 10 个缺口逐一处置。完整审查清单与待办见 `docs/REVIEW_FOLLOWUPS.zh-CN.md`。
  **Engineering gates.** Sidecar method names are now checked four ways (backend dispatch ↔ mock stubs ↔ frontend invoke ↔ protocol doc) in CI; two script blind spots (hyphenated method names and alias arms) fixed, with all 10 exposed gaps resolved. The full review list and remaining todos live in `docs/REVIEW_FOLLOWUPS.zh-CN.md`.

## [0.7.1-beta.17] — 2026-09-30

- 新增 SOCKS5 动态端口映射：支持 IPv4、IPv6 和远端解析的域名目标；独立映射无需打开终端，并在停止最后一条映射或断开连接时释放 SSH 传输。
- 连接右键端口映射菜单根据已保存预设和实时状态提供二级菜单，可逐条或批量启动、停止；管理入口改为宿主弹框，SSH 终端右上角按钮复用同一管理界面。
- 管理界面即时同步从右键菜单启动的映射；界面文案统一使用“端口映射”，并补齐七语翻译。此功能依赖具备动态插件菜单与弹框能力的 DBX 0.6.28 构建。

## [0.7.1-beta.16] — 2026-09-30

- **SFTP sudo 上传车道（UploadSudo）：sudo 模式下向 root 目录上传不再撞权限墙**。新增 sudo/upload/start|finish：分块先落登录用户 home 暂存件（`.dbx-sudo-ul-*`），提交走单条 `sudo mv`（目标同名先让位备份、失败回滚，`sudo chmod` 保持权限位）；分块帧/进度/取消/断点续传全复用既有上传管线，压缩通道在 sudo 车道强制关闭。前端 sudo 模式 + 可写判定全链自动换道（上传、重复名预检、文件夹建目录、预览回落下载）；`sftp/rename-unique` 支持sudo 探测让位；协议文档登记「sudo 上传」边界（mv 跨盘非原子、home 暂存空间）。
  **SFTP sudo upload lane (UploadSudo): uploading into root-owned directories under sudo mode no longer hits the permission wall.** New sudo/upload/start|finish methods spool chunks to a home-directory staging file (`.dbx-sudo-ul-*`) and commit with a single `sudo mv` (existing target is moved aside as backup with rollback on failure; `sudo chmod` preserves permission bits). Chunk frames/progress/cancel/resumable upload reuse the existing pipeline; the compression channel is force-disabled on the sudo lane. The frontend switches the whole chain automatically under sudo + writable (upload, duplicate-name precheck, folder mkdir, preview fallback download); `sftp/rename-unique` gained sudo-aware collision probing; the protocol doc registers the lane's boundaries (mv is non-atomic across devices, home staging space).
- **dock 底部栏快捷工具条 + tab↔面板外观即时同步**。dock 面板（surface=panel）新增 30px 精简工具条：左组系统信息带（CPU/内存/网速，复用 ssh/metrics 5s 轮询，失败自动隐藏），右组透明 ghost 按钮——在 tab 打开当前连接、SFTP 文件面板开关（默认不开、不自动建会话）、录屏、SFTP 传输弹层、字号 A±、配色快切（按宿主明暗档过滤）、设置与工具条收起（偏好记忆，右上低透明微钮还原）。tab 工作台与 dock 面板此前是两个独立 webview、改配色互不同步——现在外观三键（配色方案/字体族/字号）跨表面秒级联动（1.5s 轮询直读宿主桥 + 可见性/焦点即拍，双闸门防「自写未落地被旧值打回」）。
  **Dock quick toolbar + instant appearance sync between tab and panel.** The dock panel (surface=panel) gains a slim 30px toolbar: a left system-info strip (CPU/memory/network rates via the existing ssh/metrics 5s poll, auto-hidden on failure) and right-aligned transparent ghost buttons — open this connection in a tab, SFTP file-pane toggle (closed by default, no auto-session), recording, SFTP transfers popover, font A±, color-scheme quick switch (filtered by the host tone), settings, and a collapsible toolbar (persisted preference, restored via a faint corner button). The tab workbench and the dock panel are separate webviews and previously never synced appearance changes — the three appearance keys (scheme/font family/size) now propagate across surfaces within ~1.5s (bridge polling + visibility/focus catch-up, with a double gate that never lets an in-flight local write be reverted by stale reads).

## [0.7.1-beta.15] — 2026-09-30

- **修复工具条连接标识显示 UUID：宿主下发的 connection 配置被形状守卫整包丢弃**。M32（serial/rdp 路由）提交时把 `connection` computed 的守卫从 `typeof value !== "object"` 误写为 `=== "object"`，恰好把宿主注入的连接配置对象拒掉、`connection` 恒为空——工具条标题只能回落显示 connectionId（UUID）。现在守卫复原（对象之外视为缺失），只读徽标、连接色点与工具条着色、写门禁的 readOnly 分量、telnet/vnc/serial/rdp 协议路由一并恢复；工具条主标题改为连接名优先（未命名回退 `user@host:port`，hover 仍见技术标识，与连接卡同口径）。
  **Fixed: the toolbar showed a UUID because a flipped shape guard dropped the host-provided connection object.** The M32 (serial/rdp routing) commit changed the `connection` computed's guard from `typeof value !== "object"` to `=== "object"`, which rejects exactly the connection object the host injects, leaving it permanently empty — the toolbar could only fall back to the connectionId (UUID). The guard is restored (anything but an object counts as missing); the read-only badge, connection color dot/tint, the readOnly component of the write gate and telnet/vnc/serial/rdp protocol routing all come back. The toolbar title now prefers the connection name (falling back to `user@host:port` when unnamed, hover keeps the technical identity — matching the connect card).
- **history 面板选中即回填（shell ↑ 语义）**。打开/↑↓/悬停激活/搜索框重过滤都把当前高亮命令实时写入输入行（整行擦重打、不回车，行内容与面板高亮恒一致）；键位映射收拢为纯函数 `resolveHistoryPanelKey`——顶部最旧一条 ↑ 停住不回绕，Esc 及底部最新一条再 ↓ 恢复打开前的原输入行并收起；Enter/Tab 确认收起不执行（不新增自动执行命令路径）。
  **History panel now live-fills the input line on selection (shell ↑ semantics).** Open/arrow moves/hover activation/re-filtering all write the highlighted command into the input line as you navigate (whole-line rewrite, no Enter — the line always matches the panel highlight); key handling is consolidated into the pure `resolveHistoryPanelKey` — ↑ stops at the oldest entry instead of wrapping, and Esc (or ↓ past the newest) restores the pre-open input line and closes; Enter/Tab confirm and close without executing (no new auto-execute path).

## [0.7.1-beta.14] — 2026-09-30

- **修复压缩上传「看起来没生效」：传输面板的 gz 徽标此前对上传永不显示**。M33 压缩通道的决策与执行本身正常（端到端实测正常），但上传进度事件从未携带 `compression` 字段（协议文档写了要有）、前端也不消费 start 响应里的它——上传卡片永远不出 gzip 徽标，压没压缩无从判断。现在上传事件与下载同语义恒带该字段（预压不划算/推送或远端解压失败回退时降级 `none` 清徽标），任务建卡即从 start 响应点亮；顺带把 gunzip 失败回退普通推送前先断链远端临时件（远端僵尸解压进程不会再与回退推送写同一文件交错——此前可能静默损坏）。
  **Fixed: the gz badge never showed on uploads, making the compressed channel look broken.** The M33 decision/execution pipeline itself was fine (verified end-to-end), but upload progress events never carried the `compression` field (the protocol doc said they should) and the front end ignored it in the start response — upload cards never showed the gzip badge. Upload events now match downloads: always present, downgraded to `none` when the compressed path falls back, lit from the start response. Fallback plain pushes now also unlink the remote temp first so a zombie remote gunzip can no longer interleave writes with the push (previously silent corruption was possible).
- **新增拖拽文件夹上传（web 车道）**。SFTP 面板与终端的 DOM 拖放经 `webkitGetAsEntry` 同步收根 + 有界递归遍历（≤5 万文件/64 层）产出相对路径清单：拖入含目录即走文件夹上传管线（保留目录结构，空文件夹给明确提示），纯文件保持单文件语义（询问/重命名策略不变）；`webkitGetAsEntry` 不可用时回退原 `dataTransfer.files` 行为，Firefox 这类不给拖拽文件清单的浏览器也能正常弹落点询问。宿主桥 filedrop 契约增可选 `relativePath`——桌面宿主遍历目录后附带即可复用同一管线，旧宿主不带则行为不变（桌面宿主对目录的拒收在宿主仓库侧另行修复）。
  **New: drag-and-drop folder upload (web lane).** DOM drops on the SFTP pane and the terminal collect entries synchronously via `webkitGetAsEntry` and walk the tree with bounds (≤50k files, depth 64): drops containing directories go through the folder-upload pipeline (structure preserved, explicit notice for empty folders) while pure file drops keep single-file semantics (ask/rename policies unchanged); without `webkitGetAsEntry` the old `dataTransfer.files` behavior applies, and Firefox-style browsers that expose no dropped files still get the landing-directory prompt. The host bridge filedrop contract gains an optional `relativePath` — desktop hosts that walk directories can reuse the same pipeline, older hosts are unaffected (the desktop host's directory rejection is being fixed in the host repo).
- **传输链路双车道评审加固**。终态事件丢失不再挂死整批上传——收尾等待器自带 15 秒轮询兜底、传输面板对账改走统一结算（此前对账绕过等待器，一条丢失的完成事件就让剩余文件永不派发）；会话关闭现在与取消同等清理全部临时资产（树半成品根目录、压缩 plain/.gz、远端临时件——此前只删 `.part`，16GiB 级残留可累积），sidecar 启动时清扫孤儿临时件，超龄（>7 天）上传断点连同 meta 回收（断点续传仍跨重启，但不跨 7 天窗口）；上传取消立即生效且不再中止同批剩余文件（此前要等满 30 秒超时且整批报错）；sudo 下载并发尊重「最大并发传输」偏好与兼容模式（此前硬编码 3 路）；压缩下载的字节供给段进度不再冻结在解压终值（补 `transferring` 阶段，进度/速度恢复真实）；压缩通道决策三处收敛为单入口、远端工具探测按会话缓存（目录批量上传不再逐文件探测）；文件夹上传接入并发调度（尊重批次并发偏好）并去掉 ask 模式下的重复存在性预检；批次并发不再超过会话深度导致整批报错；压缩树回退普通管线后空目录不再丢失。
  **Transfer pipeline hardening (dual-lane review fixes).** A lost terminal event no longer wedges an upload batch — completion waiters poll the sidecar every 15s as a fallback and the panel reconciliation settles through the shared path (it previously bypassed waiters, so one lost `completed` event stalled the rest of the batch forever). Session close now cleans every transfer asset like cancel does (tree remnants, compressed staging, remote temps — previously only `.part`, letting 16GiB-scale leftovers accumulate), the sidecar sweeps orphan temps on startup, and resumable upload spools older than 7 days are reclaimed with their meta (resume still survives restarts, just not across the 7-day window). Cancelling an upload takes effect immediately and no longer aborts the rest of the batch (previously a 30s timeout plus a batch-wide error). sudo downloads respect the max-active-transfer preference and compat mode (previously hardcoded to 3). Compressed-download supply progress no longer freezes at the decompressed total (a `transferring` phase was added). The compression decision lives in a single entry point and remote tool probes are cached per session (folder batch uploads no longer probe per file). Folder uploads join the concurrent scheduler (batch concurrency preference respected) and skip their duplicate existence pre-check in ask mode; batch concurrency is clamped to the session depth instead of erroring whole batches; compressed trees that fall back to the plain pipeline no longer lose empty directories.
- **修复独立运行/mock 模式整站黑底黑字的根因（主题接管误判）**。外观变量应用判定「宿主是否接管」此前读 computed 值——独立运行下 tailwind theme 层的 `--color-*` 别名与桥引用互相成环、恒为空不可分辨，而插件自己 inline 过的色板又让 boot 后紧随的 appearance 重放误判「宿主接管」并撤掉自己的色板，复活 `--background` ↔ `--color-background` 循环；现在只看宿主 SDK inline 写入的令牌，重放保持幂等。另将 `<html lang>` 同步跟随界面语言（此前 locale 切到 ja 而 lang 滞留 zh-CN，读屏/拼写检查按错语言）。
  **Fixed: the real cause of the all-black standalone/mock theme (host take-over misdetection).** Whether the host owns the palette is now judged only by the `--color-*` tokens the host SDK inlines on the root (computed values were unreadable: the tailwind alias layer and bridge references form a cycle in standalone mode, and the plugin's own inlined palette made the appearance replay right after boot misdetect take-over and strip itself, reviving the variable loop). `<html lang>` now follows the UI locale too (it used to stay zh-CN after switching to ja, so screen readers/spell check picked the wrong language).

## [0.7.1-beta.13] — 2026-09-29

- **新增 SFTP 大文件压缩传输（gzip 混合方案）**。超过阈值的可压缩文件在上传/下载/目录下载时先 gzip 压缩再过网络、对端解回原样——压缩端用程序内置 flate2（纯 Rust），对端由远端 `gzip`/`gunzip`/`tar` 工具承担（任务开始时探测）。策略三态（设置 → 传输）：**智能**（默认——综合文件大小/类型/远端工具与本机 CPU：≤2 核自动跳过、上传实测压缩速率过低自动回退）、**始终尝试**、**关闭**；生效阈值默认 64 MiB 可配（0=不限）。扩展名黑名单（图片/视频/压缩包等再压不缩的类型）、只读连接、latin-1 编码、压缩率不划算（压缩后 ≥95% 原体积）、远端缺工具——全部静默回退普通传输，功能可降不可死；压缩上传的断点续传不受影响，压缩下载不支持断点（自动走普通管线续传）。传输面板显示 gz 徽标与压缩/拉取/解压阶段进度。实现上无新增 RPC 方法：现有传输方法响应增 `compression` 字段、进度事件增压缩阶段，协议见 PROTOCOL「压缩传输（gzip 混合方案）」节。
  **New: SFTP large-file compressed transfer (hybrid gzip).** Files above the threshold are gzip-compressed before crossing the network on upload/download/folder-download and restored verbatim on the other side — the compressing side uses the built-in flate2 (pure Rust) while the peer side is served by remote `gzip`/`gunzip`/`tar` (probed per task). Three strategies in Settings → Transfer: **Smart** (default — weighs file size/type, remote tools and this machine's CPU: skips on ≤2 cores, falls back automatically when measured upload compression is too slow), **Always try**, **Off**; the threshold defaults to 64 MiB (0 = no minimum). Incompressible types, read-only connections, latin-1 lanes and pointless ratios (≥95% of original) all fall back to plain transfer silently; compressed-upload resume is unaffected, compressed downloads don't resume (plain pipeline takes over). The transfer panel shows a gz badge and compression/fetch/decompress phases. No new RPC methods — existing transfer methods gain a `compression` field and progress events gain compression phases; see PROTOCOL「压缩传输（gzip 混合方案）」.
- **终端历史面板：手动键入命令采集 + 面板内搜索**。无 shell integration 的 SSH/本地会话（远端无 OSC 633 E 帧）在回车点兜底采集键入命令——门过滤（空行/全屏程序/传输占用/命令运行中）加回显对照，关闭回显的凭据输入（sudo/ssh 密码）绝不入史；顺带修复命令历史从未真正落盘的既有 bug（此前刷新/重开会话即清空）。面板新增搜索输入框：打开即聚焦、打字即过滤（fzf 风格子序列评分），↑↓/Enter/Tab/Esc 照常导航回填。
  **Terminal history panel: manual-typed command capture + in-panel search.** SSH/local sessions without shell integration now capture typed commands at the Enter point as a fallback — gated (empty lines/full-screen programs/transfers/running commands) with echo comparison, so echo-disabled credential inputs (sudo/ssh passwords) never enter history; also fixes a long-standing bug where command history was never actually persisted (a refresh cleared it). The panel gains a search box: focused on open, filters as you type (fzf-style subsequence scoring) with unchanged ↑↓/Enter/Tab/Esc navigation.
- **历史面板对齐 shell ↑ 方向并导入远端 shell 历史**。条目顺序统一为旧上新下（与 shell readline ↑ 一致），打开时高亮最新执行的命令、↑ 逐格上翻更旧；连接建立后经非交互通道拉取一次远端历史存量（HISTFILE 优先，回落 `~/.bash_history`/`~/.zsh_history`，tail 500 条，zsh EXTENDED_HISTORY 元数据剥离）合并进命令环，每会话仅拉一次。
  **History panel aligns with shell ↑ direction and imports remote shell history.** Entries now read old-on-top/new-on-bottom (matching readline ↑), with the newest highlighted on open; after connecting, one non-interactive fetch merges the remote history file (HISTFILE first, falling back to `~/.bash_history`/`~/.zsh_history`, tail 500, zsh EXTENDED_HISTORY metadata stripped) into the command ring, once per session.
- **远端历史导入兼容 BusyBox 并支持失败重试**。路由器/NAS 上的 BusyBox `tail` 不识别 `--` 分隔符导致导入静默失败——去掉分隔符并把路径改为 ~ 展开；拉取失败/空输出不再永久放弃，面板下次打开时按需重拉一次。
  **Remote history import: BusyBox compatibility and retry on failure.** BusyBox `tail` on routers/NAS rejects the `--` separator (silent empty import) — the separator is gone and paths now expand `~`; a failed/empty fetch is no longer abandoned permanently and is retried once on the next panel open.

## [0.7.1-beta.12] — 2026-09-29

- **新增 Warp 式 history 面板（↑ 唤起命令历史可视化）**。终端里按裸 ↑ 即在输入行上方展开全宽面板：fzf 式子序列检索 + 子串回落、输入即过滤（行缓冲即 query）、每条命令右侧显示相对执行时间；↑↓ 导航、Enter/Tab 仅回填输入行不自动执行（不新增自动执行命令路径），Esc 关闭。alternate 屏（vim/htop）、命令运行中、传输占用、既有浮层开启时不抢 ↑（shell 原生 readline 历史保留），⌘⇧H / Ctrl+Shift+H 为可配置补充入口；会话切换 / 命令开始执行 / 清屏兜底关闭。数据沿用全局命令历史并新增执行时间映射（统一采集口 `pushTerminalCommandHistory`，四个采集点共用；旧历史无时间则不显示时间列）。
  **New: Warp-style history panel (raise with ↑).** Pressing bare ↑ in the terminal opens a full-width panel above the input line: fzf-style subsequence matching with substring fallback, filter-as-you-type (the line buffer is the query) and a relative execution time per entry; ↑↓ navigates, Enter/Tab only refills the input line without executing (no new auto-execute path) and Esc closes. Bare ↑ is not grabbed when an alternate screen (vim/htop) is active, a command is running, a transfer is in flight or another overlay is open (shell readline history stays reachable); ⌘⇧H / Ctrl+Shift+H is the configurable secondary entry. The panel closes on session switch, command start and clear-screen. Data reuses the global command history plus a new execution-time map (one unified collector `pushTerminalCommandHistory` shared by all four collection points; older entries without timestamps simply show no time column).
- **Docker 面板浮层化：不再挤占终端布局**。面板从 `.docker-pane` 停靠分栏（divider 拖宽、终端/SFTP 让宽）改为 metrics 同款右上浮层（`.docker-float`，挂终端面板内右上角，自右缘向左覆盖终端一角），不占分栏宽度、永不遮挡 SFTP 面板，X/Esc 随时可关；workbenchState 停写 `dockerPaneWidth`（旧值残留无害）。
  **Docker panel is now a floating overlay.** The panel moved from the docked `.docker-pane` split (divider drag, terminal/SFTP giving way) to a metrics-style top-right float (`.docker-float`, anchored inside the terminal pane, overlapping the terminal's right edge) — it no longer takes split width, never covers the SFTP panel, and closes with X/Esc anytime; workbenchState no longer persists `dockerPaneWidth` (stale values are harmless).
- **工程：工作台前端完成结构性拆分**。App.vue 从 14,281 行拆至 ~8,700 行，40 个功能域收口为 composables（传输/导航/会话/事件分派等），纯代码层次拆分、零行为变化；ConPTY 启动探针扩展覆盖 cmd/PowerShell/WSL 三种 shell。
  **Engineering: the workbench front end finished a structural split.** App.vue went from 14,281 to ~8,700 lines with 40 domain composables (transfers, navigation, sessions, event dispatch, …) — pure code restructuring with zero behavior change; the ConPTY startup probe now covers cmd/PowerShell/WSL shells.

## [0.7.1-beta.11] — 2026-09-29

- **修复 Windows 本地终端启动残影的真正成因：ConPTY 握手应答用了错误的值**。ConPTY 以 `PSEUDOCONSOLE_INHERIT_CURSOR` 创建，开场 `CSI 6n` 问的是「终端光标在哪」并把子进程放到该位置；此前 sidecar 用**视口尺寸**应答，等于宣称光标在最后一行——conhost 于是把首字符留在顶部（cmd 的 `M`、WSL 的 `d`）并从底部整屏重画横幅（PowerShell 提示符画两遍）。前三轮修复（spawn 尺寸稳定、同尺寸 resize 去重、启动窗口 resize 门控）都作用于另一条 resize 通路，所以毫无改观。现在工作台在启动时上报终端真实光标（`cursorRow`/`cursorCol`），sidecar 归一化后如实应答——shell 就从用户看到的光标处开始输出。
  **The real cause of the Windows local-terminal startup artifact: the ConPTY handshake was answered with the wrong value.** ConPTY is created with `PSEUDOCONSOLE_INHERIT_CURSOR`, so its opening `CSI 6n` asks where the terminal's cursor is and starts the child there; the sidecar answered with the **viewport size**, i.e. "your cursor is on the last row" — conhost left the first glyph at the top (cmd's `M`, WSL's `d`) and re-drew the whole banner from the inherited bottom row (PowerShell's prompt twice). The three earlier fixes all worked on the other resize path, which is why nothing changed. The workbench now reports the terminal's real cursor at spawn (`cursorRow`/`cursorCol`) and the sidecar answers truthfully, so the shell starts where the user sees the cursor.

## [0.7.1-beta.10] — 2026-09-29

- **修复 Windows 本地终端启动顶部孤字/双提示符在宿主改面板几何时仍复现**：此前两轮修复（spawn 前等插件面板布局稳定、同尺寸 resize 去重）只挡住了插件自己引起的重绘；DBX 宿主在 spawn 之后仍会继续整理 dock/tab 面板几何，这类真实跨几何 resize 落在 shell 开场横幅/首个提示符的输出窗口内，ConPTY 整屏重序列化与输出交错，仍会渲染出顶部孤字（cmd 的 "M"、WSL 的 "d"）或重复提示符（PowerShell 两行 `PS …>`）。现在仅 Windows：spawn 起 3 秒启动窗口内，横幅正在写（距上次输出不足 500ms）时的 resize 请求被扣留并合并，输出安静满 500ms（或窗口到期）后一次性应用最终几何——静止屏幕上的 ConPTY 重绘是幂等重排，不再产生副本；首个输出之前与窗口之外的 resize 立即应用，Unix 平台不受影响。
  **Fix Windows startup orphan-glyph / duplicated prompt resurfacing when the host reshapes the panel after spawn:** the two earlier fixes (pre-spawn layout settling, same-size resize dedup) only removed repaints the plugin itself caused; the host keeps settling dock/tab geometry after spawn, and those real cross-geometry resizes still landed inside the shell's opening output window, where ConPTY's whole-screen re-serialization interleaved with the banner into an orphan glyph (cmd's "M", WSL's "d") or a duplicated prompt (two `PS …>` lines in PowerShell). Windows-only now: within a 3s startup window, resizes arriving while output is in flight (less than 500ms since the last PTY output) are held and merged; the final geometry applies once output stays quiet for 500ms (or the window expires) — the repaint over a static screen is an idempotent re-layout. Resizes before the first output and past the window still apply immediately; Unix is unaffected.
- **安全加固：sudo 白名单执行语义收口（评审第七轮）**：sudo 白名单此前按"文本匹配"放行、实际经 `sh -c` 执行，存在语义缝隙——现在由 sidecar 逐 token shell-quote 重建放行命令并执行重建版，`LD_PRELOAD=` 前缀赋值被物理剥离、被尾部 `*` 吞掉的元字符 token 失去 shell 语义（此前可借道提权到任意 root 代码）；Quick Sudo 密码/TOTP 不再可能被喂进"密码已答后出现的合并伪提示词"（Combined 分支加 password_answered 门）；sudo 辅助命令输出上限 16MiB/流（超限截断但持续 drain），防恶意远端在超时窗口内灌爆 sidecar 内存；后台任务目录迁至 `$HOME/.dbx-ssh-tasks`（0700），共租用户无法预占/symlink 劫持任务日志。
  **Security hardening: sudo allowlist execution semantics tightened (review round 7):** the allowlist matched text but executed via `sh -c`; the sidecar now rebuilds the allowed command token-by-token with shell quoting and executes the rebuilt form — `LD_PRELOAD=` prefixes are stripped and glob-swallowed metacharacters lose shell meaning (previously an escalation path to arbitrary root code); Quick Sudo passwords/TOTP can no longer be fed to merged fake prompts after the password was already answered (password_answered gate on the Combined branch); sudo helper output is capped at 16MiB/stream (truncated, drain continues) so a malicious remote cannot balloon sidecar memory; the background-task directory moved to `$HOME/.dbx-ssh-tasks` (0700), out of symlink hijack reach from co-tenants.
- **端口映射添加表单修复**：`<form disabled>` 是无效属性——无会话时输入框仍可编辑、仅按钮变灰，用户填完内容点击无任何反馈；改用合法的 `<fieldset :disabled>` 真正禁用控件并显示"请先建立会话"提示（七语）；提交加忙碌锁（防连点重复发起、慢 RPC 时按钮显示加载态），提交失败错误文案显示在弹窗内。与评审第七轮的"在途守卫"合并实现为同一 `submitting` 状态。
  **Port-forward form fixes:** `<form disabled>` is an invalid attribute — without a session the inputs stayed editable and only the button greyed out, so a filled form died silently; replaced with a real `<fieldset :disabled>` plus a visible "establish a session first" hint (7 locales); submit now has a busy lock (no double submissions, spinner during slow RPC) and failures render inside the dialog. Merged with review round 7's in-flight guard into a single `submitting` state.
- **评审第七轮·前端确定性缺陷**：OtpPanel 打开新建/编辑对话框时清除上次遗留的 backend 错误；App.vue 目录链接目标 hydration 带代次复核（快速导航时旧目录的 readlink 晚到批次不再覆盖新目录状态）；卸载清单补 recordingElapsedTimer 与 DockerPanel fillReset。
  **Review round 7 · frontend determinism fixes:** OtpPanel clears the stale backend error when reopening create/edit dialogs; App.vue link-target hydration carries an epoch re-check (late readlink batches from a previous directory no longer overwrite the new one); unmount cleanup adds recordingElapsedTimer and DockerPanel fillReset.

## [0.7.1-beta.9] — 2026-09-27

- **修复 Windows 本地终端提示符渲染两遍（PowerShell 等无 banner shell）**：本地 shell 现在等终端面板布局稳定后再 spawn——dock「+」新开 tab 时 webview 可能尚未布局完成（宿主 0 尺寸回落 80×24、web 字体换装改变单元格度量），shell 按临时尺寸启动后，布局到位的真实 fit 是一次跨几何 resize，ConPTY 整屏重绘＝提示符/横幅画两遍；现在逐帧采样至连续两次 fit 一致（限时 1.5s 兜底）才以最终尺寸启动。
  **Fix duplicated prompt on Windows local terminal start (PowerShell and other banner-less shells):** the local shell now spawns only after the terminal panel's layout has settled — on a dock "+" fresh tab the webview may still be laying out (zero-size host falls back to 80×24, web font swap changes cell metrics), so the shell started at a temporary size and the later real fit became a cross-geometry ConPTY repaint, drawing the prompt twice; spawn now waits for two consecutive identical fits (bounded at 1.5s).
- **dock「+」默认 Shell 启动项提为顶层首位，shell 分组更名「本地SHELL」并默认折叠**：默认 Shell 启动项不再带 `group`（宿主将其平铺在弹窗首位，单击即开），本机扫描到的 shell 子项收进可折叠分组，组标签改为「本地SHELL」（随界面语言），宿主默认折叠该分组。
  **Dock "+" default-shell entry promoted to the top; shell group renamed "Local shell", collapsed by default:** the default-shell launcher no longer carries a `group` (the host pins it as the picker's first row — one click to open); the machine-scanned shell entries move into the collapsible group (localized label, e.g. "本地SHELL"), which the host renders collapsed by default.

## [0.7.1-beta.8] — 2026-09-27

- **修复 Windows 本地终端启动 banner 重复渲染**：sidecar 对本地终端的同尺寸 resize 请求直接丢弃（Windows ConPTY 对同尺寸 `ResizePseudoConsole` 也会整屏重绘缓冲区，与 shell 启动横幅输出竞态，产生顶部孤字/底部重复 banner），仅真实几何变化才到达 PTY。
  **Fix duplicated banner on Windows local terminal start:** same-size resize requests are now dropped before reaching ConPTY — ConPTY re-serializes its whole screen buffer even for same-size resizes, racing the shell banner into a duplicated prompt; only real geometry changes reach the PTY.
- **dock「+」启动项重构为「本地终端」可折叠分组**：`local/terminal/launch-options` 返回的每一项携带 `group` 本地化标签——首项为默认 Shell 启动项（描述展示解析后的默认 Shell，`localShell` 偏好优先），其余为本机扫描到的 shell 子项（`context` 固定 `shell` 程序）；宿主渲染为单个可折叠「本地终端」分组，与下方连接分组同一交互。
  **Dock "+" launch options reworked into a collapsible "Local terminal" group:** every entry now carries a localized `group` label — the first entry launches with the resolved default shell (shown in its description, `localShell` preference first) followed by one entry per machine-scanned shell; the host renders them as one collapsible section matching the connection groups below.

## [0.7.1-beta.7] — 2026-09-27

- **统一终端文案并本地化工作台标签**：sidecar 错误文案去掉「SSH terminal」式旧称（如 `SSH terminal is closed` → `Terminal is closed`、`Failed to open SSH terminal channel` → `Failed to open terminal channel`）；工作台标签标题改为跟随界面语言（中文环境显示「终端」，此前为静态英文 Terminal）。
  **Unified terminal copy and localized the workbench tab title:** sidecar error strings drop the legacy "SSH terminal" wording (`SSH terminal is closed` → `Terminal is closed`, `Failed to open SSH terminal channel` → `Failed to open terminal channel`); the workbench tab title now follows the UI locale ("终端" in Chinese instead of a static English "Terminal").
- **dock「+」启动项标签简化**：启动项标签由「本地终端（自动检测）」简化为「本地终端」，实际使用的 Shell 仍在描述行展示（默认 Shell：…）；仅文案变化，行为不变。
  **Dock "+" launch entry label simplified:** the entry label drops the "(auto-detect)" suffix and is now just "Local terminal"; the effective shell still shows in the description line. Copy-only change, no behavior change.

## [0.7.1-beta.6] — 2026-09-27

- **dock「+」启动选项收敛为单项 + 默认 Shell 可配置**：`local/terminal/launch-options` 只返回一项「本地终端（自动检测）」（接受宿主下发的 `locale`，描述展示解析后的默认 Shell；逐 shell 启动入口保留在工作台 shell 选择器）；设置·终端新增「默认 Shell」选择器（`localShell` 偏好，与工具条 shell 选择器同存储键），dock 新开的本地终端按该配置启动。
  **Dock "+" launch options collapsed to one entry + configurable default shell:** `local/terminal/launch-options` returns a single localized "Local terminal (auto-detect)" entry whose description shows the resolved default shell; Settings · Terminal gains a "Default shell" selector (the `localShell` preference shared with the toolbar shell picker), honored by local terminals opened from the dock.

## [0.7.1-beta.5] — 2026-09-27

### 修复 / Fixed

- **Windows 孤儿进程根治**：sidecar 死亡（崩溃/更新/宿主退出）时本地终端的 ConPTY conhost + shell 全树由进程级 Job Object（kill-on-close）兜底回收，不再残留烧满核心的孤儿 conhost；挂载失败仅记日志不阻断启动。
  **Windows orphan reaping:** a process-level kill-on-close Job Object tears down the whole ConPTY conhost + shell tree when the sidecar dies (crash, update, host exit); assignment failure is logged only, never fatal.
- **本地终端启动不再静默卡死**：`local/terminal/start` 调用补 10s 超时（宿主桥丢响应时 promise 不再永久挂起，超时给出错误提示）；启动中状态新增可见加载覆盖层（此前为零反馈黑屏）；七语文案齐备。
  **Local terminal start hardening:** 10s timeout on the start invoke (a dropped bridge response no longer pends forever and surfaces an error), a visible starting overlay (previously a silent black screen) and localized copy in all seven languages.

### 冒烟 / Tooling

- `scripts/sidecar_client.py` Windows 兼容：管道读改线程探活（原 `select()` 在 Windows 管道句柄必然 `WinError 10038`）+ stderr 后台排空（防 sidecar 日志塞满管道缓冲卡死）；`smoke_local_terminal.py` 首次在 Windows 真机全绿。
  **smoke client Windows support:** thread-based readability probing and stderr draining let `smoke_local_terminal.py` pass natively on Windows for the first time.
## [0.7.1-beta.4] — 2026-09-27

Tabby / NetCatty 五协议对标批（协议处理加固 + 测试面扩容，后端 617 / 前端 646 单测 + 8 个真机 smoke 全绿；对标与决策记录见 `docs/TABBY_PROTOCOL_PARITY.zh-CN.md`、`docs/AUTH_ADVERSARIAL_REVIEW.zh-CN.md`）。

### 新增 / Added（M2 W2b）

- **Docker 管理面板**：`docker/list|logs|action`（白名单 start/stop/restart/kill/rm + 容器 ID hex 门 + 只读连接拒绝 + 审计日志前后落笔）；sudo 回退走 Quick Sudo 管线（密码只走 stdin）；MCP 新增 `docker_list`（只读）与 `docker_action`（destructive 提示）；侧栏面板含 10s 轮询（3 连败停轮询）、日志抽屉、rm/kill 确认框、"在终端打开"剪贴板降级。
  **Docker management panel:** allow-listed container actions with hex-id gate, read-only refusal and audit trail; sudo fallback via the Quick Sudo pipeline; MCP tools; side panel with polling, log drawer and destructive-action confirms.
- **watcher 文件自动回传（桌面端）**：`watch/start|stop|stop-all`（notify 非递归 + 会话去重表 + 500ms 去抖 + 启动 2s 抑制窗），len/mtime/SHA256 三元指纹确认内容真变才广播 `watch/file-modified`；会话关闭自动回收。
  **File watcher (desktop):** notify-based non-recursive watches with session dedup, 500ms debounce, 2s suppression window and len/mtime/SHA256 fingerprints — `watch/file-modified` only fires on real content changes.
- **OTP 面板**：条目列表 + TOTP 倒计时环形（reused 提示）、HOTP 生成（counter+1 持久化）、扫码导入（图片 base64 → `otp/import-qr` 预填）、新增/编辑（secret 遮蔽，编辑留空保留旧密钥）、连接绑定、发送验证码到终端。
  **OTP panel:** entry list with countdown, HOTP generation, QR import, masked editing, connection bindings and send-to-terminal.
- **导入向导**：主文件与可选 WindTerm `user.config` 走有界二进制分块与 ACK 的临时流式预览（64 MiB 总预算、超时/取消即清理），可导出脱敏规范化 JSON；插件不再保存导入会话，密码、私钥内容与口令绝不导出或持久化。
  **Import wizard:** bounded binary chunks with ACKs provide temporary previews for the main export and optional WindTerm `user.config` (64 MiB total; timeout/cancel cleans up), with sanitized normalized JSON export; imported sessions are never stored and passwords, private-key material and passphrases never leave the sidecar.
- **终端大输出保护**：写入积压 ≥128KiB 进入 strained（32KiB 分帧、挂起 gutter/高亮扫描），<64KiB 恢复；七语提示。
  **Large-output protection:** write backlog ≥128KiB strains the terminal (32KiB framing, gutter/highlight scans suspended) until <64KiB; localized notice.
- **终端右键菜单 + 选中文本在线搜索**：Copy/Paste/搜索引擎列表（可配 `ctx_search_engines`，%s 模板）；宿主 openExternal 缺失时降级复制链接。
  **Terminal context menu + online search:** copy/paste and configurable search engines (`ctx_search_engines`); falls back to copying the link until the host ships openExternal.
- **背景图**：`local/wallpaper/get|set|clear`（≤8MiB，png/jpeg/webp 魔数校验，tmp+rename 原子写）；Appearance 设置开关 + 透明度滑杆；开启时挂起 WebGL 回退 DOM 渲染。
  **Wallpaper:** validated get/set/clear protocol, Appearance toggle with opacity slider; enabling suspends WebGL in favour of DOM rendering.

### 新增 / Added（M2 W2a）

- **OTP 中心化库**：TOTP/HOTP 算法（RFC 4226/6238 向量单测）、`otpauth://` 解析、二维码扫码导入（`rqrr`+`image`，新依赖）、条目库（secret 经 vault 加密落盘）、连接绑定、跨路径共享的 TOTP 防重放缓存；登录/sudo 自动应答取码新增「绑定条目」来源（连接 `totp_secret` 优先级不变）。MCP 无新增工具（`otp/*` 为 workbench 内部协议）。
  **Centralized OTP library:** TOTP/HOTP with RFC vectors, otpauth:// parsing, QR import (rqrr+image, new deps), encrypted entry store, connection bindings and a shared replay guard; login/sudo auto-answer now consults bound entries after the connection `totp_secret`.
- **会话导入（Xshell / MobaXterm / WindTerm）**：`.xts`（ZIP+GBK+INI）、`.mxtsessions`（INI 管道格式）、`.sessions`（JSON+PBKDF2-SHA3-512/AES-CBC 主密码解密）解析器；现采用 `import/preview/start|finish|cancel` 临时流式预览与脱敏导出，旧 `import/commit` 与插件私有连接存储已移除；zip-bomb 防护（条目/单条/总量上限）。新依赖 `zip`/`encoding_rs`/`sha3`/`cbc`/`aes`/`pbkdf2`。
  **Session import:** parsers for Xshell/MobaXterm/WindTerm now use temporary `import/preview/start|finish|cancel` streaming previews and sanitized exports; the old `import/commit` and plugin-private connection storage are removed, with zip-bomb guards retained.
- **Telnet 会话**（明文协议，UI 提示仅限可信网络）：手写 IAC 协商（WILL/DO/NAWS、跨块状态机、IAC IAC 还原）、回车与 Backspace 模式、Expect 自动登录（复用 triggers 规则解析）、`telnet/start|write|resize|close|list` + `telnet/terminal/out` 帧通道；工作台 "New Telnet session" 入口（与 SSH/本地会话互斥确认后切换）。
  **Telnet sessions:** hand-rolled IAC negotiation with cross-chunk state machine, enter/backspace modes, Expect auto-login reusing the trigger rule parser, and a workbench entry with mutual-exclusion confirm.

### 新增 / Added

- **终端命令建议浮层**（对标 NyaTerm）：终端内输入时按模糊评分浮出历史/快捷命令建议（↑↓ 选择、Tab 填充、Enter 执行、Esc 关闭）；采集挂接 shell integration 命令标记与命令条执行路径，沿用密钥样过滤，Expect/OTP 注入文本不入库；alternate buffer/pager/抑制程序集（htop/less/man/journalctl/tail -f 等）五门抑制；设置键 `history_suggestions_enabled`（默认开）与长度上下限。
  **Terminal command suggestions:** fuzzy-scored history/quick-command overlay in the terminal (↑↓ select, Tab fill, Enter run, Esc dismiss); collection hooks shell-integration command markers and the command bar, reuses the secret-like filter, and never records Expect/OTP injected text; suppressed in alternate buffers, pagers and a suppressive-program set; new `history_suggestions_enabled` and length-limit preferences.

- **动作链接**（默认关闭，对标 NyaTerm）：识别终端输出中的 IPv4、`host:port` 与压缩包文件名并加下划线，点击把建议命令（`ping`/`nc -vz`/`unzip` 等）填入输入行而不执行；三类匹配器独立开关；与既有 IP/关键词高亮让位共存。
  **Action links (off by default):** underline IPv4, host:port and archive names in terminal output; clicking fills the suggested command (`ping`/`nc -vz`/`unzip`…) into the input line without running it; three matcher toggles; yields to the existing keyword/IP highlights.

- **行号/时间戳 gutter**（默认关闭，对标 NyaTerm）：终端左缘行号列与行首写时间戳列（回车重盖当前行），格式串可配（`[HH:mm:ss]` 默认，token 化）；wrapped 行只标首行，alternate buffer 隐藏，读不到渲染尺寸时整体降级隐藏。
  **Line-number / timestamp gutter (off by default):** left gutter with line numbers and first-write timestamps (Enter restamps the current line), configurable token-based format; wrapped lines mark their first row only, hidden in the alternate buffer, degrades gracefully.

- **GPU / Ascend NPU 监控**（对标 NyaTerm）：`ssh_metrics` 新增 `gpu`/`npu` sections——NVIDIA 经 `nvidia-smi`（利用率/显存/温度/功耗/风扇/pstate + 计算进程按 uuid 归卡），Ascend 经 `npu-smi info`（AI Core/HBM/健康度/功耗 + CANN 版本从安装元数据读取）；MCP `ssh_metrics` 自动受益；监控面板新增卡片区（警戒色阈值、空进程态、不可用弱化提示）。
  **GPU / Ascend NPU monitoring:** `ssh_metrics` gains `gpu`/`npu` sections — NVIDIA via nvidia-smi (utilization/memory/temp/power/fan/pstate plus compute processes keyed by uuid), Ascend via npu-smi info (AI Core/HBM/health/power with the CANN version read from install metadata); the MCP tool benefits automatically and the metrics panel renders per-device cards with warning colours and graceful unavailable states.

- **传输并发与重复目标策略**：上传并发可配置（`transfer_concurrency`，1–10 默认 3，暂停占位/取消释放槽位）；远端同名文件按 `transfer_duplicate_policy` 处理——自动改名（默认，`name(1)..name(999)` 经新 `sftp/rename-unique`）/覆盖/逐个询问（支持应用到全部）。
  **Transfer concurrency and duplicate policy:** configurable upload concurrency (`transfer_concurrency`, 1–10, default 3; paused transfers keep their slot, cancelled release it); remote name clashes follow `transfer_duplicate_policy` — auto-rename (default, via the new `sftp/rename-unique`), overwrite, or per-batch ask with apply-to-all.

### 新增 / Added（五协议对标批）

- **Agent 认证预算计划器**：agent 密钥逐个尝试现在受预算约束（默认 5 次——OpenSSH `MaxAuthTries` 默认 6 次含 none 探测），服务器已示意 keyboard-interactive（partial success）时立即转入 MFA 应答而不再烧掉剩余尝试名额；传输层错误首个即停，错误原文直接呈现，预算耗尽时提示改用指定私钥，不再只给笼统的"身份被拒"。
  **Agent auth budget planner:** identity attempts are now budgeted (5 by default — OpenSSH's `MaxAuthTries` of 6 includes the leading none probe), a partial-success nudge toward keyboard-interactive switches to MFA answering immediately instead of burning remaining attempts, the first transport error stops the loop with its original message, and an exhausted budget suggests pinning a private key instead of a generic rejection.

- **SFTP 文件名不可解码标记**：服务器 locale 非 UTF-8（如 GBK）时文件名里的损坏字符现在会被标记（`sftp/list` 与 sudo 列表恒定输出 `lossy`），SFTP 面板对这类条目显示警示图标与七语提示，引导修正远端 `LANG`；协议层已在解码时丢弃原始字节，任何客户端编码器都无法还原，因此不做转码器。
  **Undecodable SFTP name flag:** names damaged by a non-UTF-8 server locale (GBK etc.) are now flagged (`lossy` on `sftp/list` and sudo listings) with a warning icon and a seven-language hint in the SFTP pane; the wire layer already discards the raw bytes, so no client-side codec could recover them.

- **none 探测广告集门（reconcile）**：none 探测拿到的服务器广告集现在会约束后续密码 / keyboard-interactive 的尝试（两份广告集都放行才尝试、冲突取严；服务器未提供广告集时保持旧行为），密码型连接在被明确拒绝的方法上不再浪费尝试次数。
  **None-probe advertisement gate:** the method set advertised to the none probe now also constrains later password / keyboard-interactive attempts (both sets must allow a method; the stricter side wins; missing sets keep the old behavior), so password connections stop wasting attempts on explicitly rejected methods.

### 修复 / Fixed

- **trzsz 进度不再回跳与虚报**：乱序/重放的进度事件不再让进度条倒退，会话总量不再被重复的 size 通告或超长尾块虚增，重跑传输不再继承上一轮的总量分母，非数值的 size 通告被忽略。
  **trzsz progress no longer jumps backwards or overcounts:** out-of-order / replayed progress events can no longer move the bar backwards, session totals are no longer inflated by duplicate size announcements or oversized trailing chunks, re-runs no longer inherit the previous total, and non-numeric sizes are ignored.

- **含 `..` 的上传目标不再落错临时目录**：上传临时件（`.part`/`.backup`)现在与规范化后的最终目标同目录，原子改名前提在所有路径形态下成立；相对路径父目录弹空时显式报错。
  **Upload targets containing `..` stage in the right directory:** upload temporaries (`.part`/`.backup`) now sit next to the normalized final target, keeping the atomic rename precondition for every path shape; relative paths whose parent collapses away fail with an explicit error.

- **会话导入加固**：OpenSSH `Host a,b` 逗号分隔列表拆分为独立条目（此前整体当作一个具名主机，导入必然连不上的坏条目）；预览文本先剥离 ANSI 控制序列再按上限截断；Host/Match 超长参数按字符边界安全截断。
  **Import hardening:** comma-separated `Host a,b` lists now split into separate entries (previously imported as one unresolvable name); preview text strips ANSI escape sequences before the length cap; overlong Host/Match arguments are truncated on char boundaries.
- **Auto 认证失败聚合去重**：keyboard-interactive 在 partial-success 续答与专属阶段被多次记录时合并 detail，聚合消息不再重复同一方法，「每方法一条、按首试顺序」不变量在 debug 构建不再假失败。
  **Auto-auth dedup:** repeated keyboard-interactive records merge their details instead of duplicating entries in the aggregated failure message.
- **Windows PowerShell 集成脚本兼容 Restricted 策略**：以进程级 `-ExecutionPolicy Bypass` 运行临时目录集成脚本（不改机器/用户策略；组策略强制时保持原 fail-safe 行为）。
  **PowerShell Restricted-policy compatibility:** the temp-dir integration script now runs with process-scoped `-ExecutionPolicy Bypass`; group-policy-enforced machines keep the previous fail-safe behavior.
- **安全加固**：终端录像文件 0600 / 目录 0700 落盘（录像含回显输出，对齐 otp_store 纪律）；telnet 写入与二进制输入通道 64KiB 载荷硬帽；终端输入计数诊断日志 256KB 上限截断。
  **Hardening:** session recordings persist 0600 (dir 0700); telnet input channels cap payloads at 64 KiB; the terminal-input diagnostic log truncates at 256 KiB.
- `.dbx-store.json` 声明 `host.storage` 与 `host.clipboard:read` 宿主能力。
  **Store metadata:** declare `host.storage` and `host.clipboard:read` host capabilities.

### 构建 / Build

- **Vendored RDP 链完整性硬门**：`verify_rdp_vendor_integrity.py` 默认比对 vendored 树 tree-sha256；CI 与发布流程启用 `--require-recorded-hashes`（六个 crate 登记 tarball+树双哈希并逐文件比对）；vendor README 回填实际差异面并修正此前「无补丁」的不实声明。
  **Vendored RDP integrity gate:** tree-digest verification runs by default; CI and release enforce `--require-recorded-hashes` with dual-hash registration and per-file comparison for all six crates; the vendor README records the actual patch surface.
- CI 冒烟新增 `smoke_ssh_config_import.py` 与 `smoke_spawn_session_test.py`（WT-3/WT-4 端到端回归）。
  **CI:** add ssh-config import and same-transport spawn-session smoke regressions.

## [0.6.0] — 2026-09-22

0.6.0 正式版，收束 0.6.0-beta.1–4 的全部变更。

The 0.6.0 stable release, collecting everything from 0.6.0-beta.1 through beta.4.

### 新增 / Added

- **SSH 端口映射（-L/-R）**：工作台新增转发面板（`PortForwardDialog`），sidecar 支持用户级本地/远程端口映射；录入带校验与冲突预检，监听地址输入与接口选择合并为一个字段。
  **SSH port forwarding (-L/-R):** the workbench gains a forwarding panel backed by user-level local/remote tunnels in the sidecar; input is validated with conflict pre-checks, and the listen-host input and interface picker are merged into one field.

- **终端 electerm 对标特性**：xterm 升级到 6.1（beta 线起步），新增 electerm 风格全选快捷键与工作台设置中的终端字号调整（issue #31）；WebGL 渲染器在上下文丢失后按有界预算自动重建，不再黑屏。
  **electerm-parity terminal features:** xterm upgraded to 6.1 (entered on the beta line), electerm-style select-all shortcut and a terminal font-size setting in the workbench settings dialog (issue #31); the WebGL renderer rebuilds itself after context loss within a bounded budget instead of leaving a black canvas.

### 修复 / Fixed

- **macOS 快速输入不再丢键/串键**：WKWebView 下绕开 xterm 6.1 延迟 textarea diff 的直写提交路径，输入队列按传输顺序回放，快速连续输入不再丢字符。
  **Fast typing on macOS no longer drops or scrambles keys:** the macOS WKWebView path routes direct key commits around xterm 6.1's deferred textarea diff, and the input queue replays in transport order.

- **上传不再被宿主桥故障卡死**（#83/#79）：宿主文件桥 pick/读盘失败时自动回退 webview 原生文件选择器（File API）重挑继续上传；宿主级拖入上传读盘失败同样回退。三条拖拽上传链路（终端、SFTP 面板、宿主级拖入）统一共用「已连接 + 可写会话」门禁——宿主级拖入此前不设防，只读连接也能发起上传——拒绝时给出七语提示而不是静默吞掉；SFTP 面板仅在文件拖入时点亮放置高亮。
  **Uploads survive host-bridge failures (#83/#79):** when the host file bridge fails on pick or read, the webview's native file picker (File API) opens so the upload can continue; host-level drop uploads fall back the same way. All three drop-upload channels (terminal, SFTP pane, host-level drop) now share one connected + writable-session gate — the host channel previously had no gate and allowed uploads on read-only connections — and refusals show a seven-language notice instead of failing silently; the SFTP pane only lights its drop highlight for file drags.

## [0.4.79] — 2026-09-18

### 改进 / Improved

- **Sudo 与 2FA 不再藏在「高级选项」里**：这两个入口原本挂在默认关闭的 `advanced_options` 后面，用户配不出 MFA 也找不到 sudo 凭据（issue #17/#30 的结构性原因）。现在 `sudo_source`（默认「自定义（本连接）」——sudo 密码留空时回落登录密码，新连接开箱即有可用的 sudo 编排；不需要 sudo 的场景仍可显式选「关闭」）与 `auth_flow_mode`（默认「关闭（不自动应答 OTP）」）常显，默认表单只多两行；明细字段仍按来源/模式按需展开（选「自定义」才出现 sudo 密码、请求 PTY、白名单，选 OTP 模式才出现 TOTP 密钥与提示词）。`advanced_options` 移到 sudo/2FA 块**之后**，只收起超时、保活、环境变量、自动应答、只读，说明改为直接列出内容；字段顺序同时调整为「连接 → 认证 → Sudo → 2FA → 高级」。
  **Sudo and 2FA are no longer hidden behind "Show advanced options".** Both were gated by a switch that defaults to off, which is why users could not find the MFA setup or the sudo credentials (the structural cause behind issues #17/#30). `sudo_source` (default Custom — an empty sudo password falls back to the login password, so new connections get working sudo orchestration out of the box; hosts that should not touch sudo can still pick Off explicitly) and `auth_flow_mode` (default Off, never auto-answer OTP) are now always visible - a new connection gains two rows - while their detail fields still open on demand (Custom reveals the sudo password, PTY request and allowlist; an OTP mode reveals the TOTP secret and prompt hints). `advanced_options` moved *below* the sudo/2FA block and now only collapses timeouts, keepalive, environment, automatic replies and read-only, with a description that lists its contents; field order is now connection -> authentication -> sudo -> 2FA -> advanced.

- **私钥路径恢复「可手输」，密钥下拉不再撑长**：`private_key_path` 去掉 `options_action`——声明它会让宿主把字段渲染成纯下拉（无法输入路径），与宿主隧道密钥字段（输入框 + 浏览）体验不一致，也会让 `~/.ssh` 之外的密钥没法录入。现在字段保持普通输入框，选择交给宿主内置本地密钥建议器（桌面端）与「选择文件…」按钮（桌面选路径 / Web·Docker 上传到「私钥内容」）。`keys/discover/options` 保留为后端能力，label 由 `文件名 · 算法 · [已加密] · SHA256:指纹` 改为**路径本身**，避免下拉控件被长文本撑开；算法与指纹仍在 `keys/discover` 返回值里。
  **Private key path is typable again, and the key dropdown stops stretching.** `private_key_path` no longer declares `options_action` - that made the host render a select-only control (no manual input), which neither matched the host's own tunnel key field (text input plus browse) nor allowed keys outside `~/.ssh`. The field stays a plain input; selection comes from the host's built-in local-key suggestion list (desktop) and the file button (desktop picks a path; Web/Docker uploads into the pasted-key field). `keys/discover/options` stays a backend capability, and its label is now the key path itself instead of `basename · algorithm · [encrypted] · SHA256:fingerprint`, so the control is no longer stretched by long text; algorithm and fingerprint remain in `keys/discover`.

- **连接表单私钥录入新增「选择文件」通道**：`private_key_path` 现声明宿主 `picker`（Host API 1.1）——桌面端用原生对话框选择任意位置的私钥（写回绝对路径），Web/Docker 没有客户端文件系统时同一个按钮降级为上传，把文件内容写入「私钥内容」（secret 槽位）并清空路径。与原有的发现下拉、粘贴内容并存；路径与内容互斥（选文件会清掉已粘贴/上传的内容，反之亦然），不会出现"重新选路径后旧上传仍在生效"。刻意不声明扩展名过滤，避免 `id_rsa` / `id_ed25519` 这类无扩展名密钥在原生对话框里被置灰。该属性只在认识它的宿主发行版上能解析（旧宿主 `deny_unknown_fields` 会拒绝整份 manifest），因此 `engines.dbx` 固定为 `>=0.6.16`——0.6.16 是首个提供 `picker` 的发行版；走上传通道时私钥内容会复制到服务端连接密钥库。
  **Connection form private key: file picker channel.** `private_key_path` now declares the host `picker` (Host API 1.1): the desktop opens a native dialog and keeps the chosen absolute path, while Web/Docker builds — which have no client filesystem — turn the same button into an upload that writes the file content into the pasted-key field and clears the path. It stacks on top of the discovery dropdown and pasting, and path/content stay exclusive (choosing a file clears the pasted or uploaded copy and vice versa). No `accept` filter on purpose, so extension-less keys such as `id_rsa` / `id_ed25519` stay selectable. The attribute only parses on a host release that ships it (older hosts reject the manifest via `deny_unknown_fields`), so `engines.dbx` is pinned to `>=0.6.16`, the first release that parses it.

### 修复 / Fixed

- **终端快速输入不再串字**：连续快敲时按键会被远端 shell 收成乱序串（如 `ls` 敲多次出现 `lllslllllllss`）。根因在 sidecar SDK 的二进制帧分发：帧虽按线序到达，却被无序地丢进多线程 worker 池，同一终端通道的相邻按键帧并发执行，应用顺序失去保证。现在同一通道（同一会话的终端输入 / 上传流）的帧严格按到达顺序执行，不同通道仍然并行，JSON 请求路径不变；新增 SDK 单测锁定「同通道 FIFO」与「跨通道并发」两个性质。
  **Fast terminal typing no longer scrambles keystrokes:** rapid input used to reach the remote shell reordered (typing `ls` repeatedly could yield `lllslllllllss`). The cause was the sidecar SDK's binary-frame dispatch: frames arrive on the wire in order but were handed to a multi-threaded worker pool unsynchronized, so adjacent keystroke frames on one terminal channel could run concurrently and apply out of order. Frames on the same channel (a session's terminal input / upload stream) now execute strictly in arrival order, different channels stay concurrent, and the JSON request path is unchanged; new SDK tests pin both the per-channel FIFO and cross-channel concurrency properties.

- **2FA 关闭时不再残留「密码提示」行**：连接表单的 `password_prompt_hint`（密码提示）原先挂在「高级选项 + sudo 来源」上，与 TOTP 密钥、OTP 提示词不同组——2FA 选「关闭」时前两者折叠，密码提示却仍然出现，读起来像条件失效。现在它移入 2FA 块、紧挨 OTP 提示词，并只在自动回码的两种模式（`先密码,再 OTP` / `密码与 OTP 组合`）下与 TOTP 字段同现；高级区开关不再影响它，`global`（提示词整体由全局配置接管）时照旧隐藏。「Passphrase command」同步收紧为仅密钥类认证（`private-key` / `private-key-password`）下显示——密码 / agent 认证下它完全不生效，此前却照常出现。
  **The stray "Password prompt" row is gone when 2FA is off.** The connection form's `password_prompt_hint` used to hang off "advanced options + sudo source", in a different group than the TOTP secret and the OTP hint - picking "Off" folded those two but left the password hint visible, which read as a broken condition. It now lives inside the 2FA block next to the OTP hint and appears together with the TOTP fields only in the two auto-answer modes (`password-then-OTP` / `password+OTP combined`); the advanced switch no longer affects it, and a `global` profile (which owns the hints) keeps it hidden as before. "Passphrase command" is likewise tightened to key-based auth (`private-key` / `private-key-password`) - under password or agent auth it never had any effect yet still showed.

- **登录期 MFA（JumpServer / 堡垒机）**：`先密码，再 OTP` 在"密码或公钥先被服务器接受、再用 keyboard-interactive 问 MFA"的流程下不再把 OTP 提问留空；提问识别覆盖 koko 的 `[OTP Code]: ` 与 `Please Enter MFA Code.`，密码提示词也不会再劫持 OTP 提问（把登录密码当验证码回给服务器）；私钥 / SSH Agent 的 partial success 会续答 MFA，不再直接报"认证被拒"。登录提问的密码半边固定为登录口令（不再误用单独的 sudo 口令），`global` 模式下登录期 MFA 也能读到全局 Quick Sudo 配置的流程模式与 TOTP 密钥。认证失败信息会点名服务器提问并指路 2FA 配置。新增 `scripts/smoke_login_mfa_test.py`：10 个组合场景（四种提问形态 × 密码/私钥/全局配置 × 流程模式）端到端回归（issue #17 / #30）。
  **Login-time MFA (JumpServer / bastion hosts):** `Password first, then OTP` no longer leaves the MFA question blank when the password or public key is accepted first and keyboard-interactive follows; prompt recognition covers koko's `[OTP Code]: ` and `Please Enter MFA Code.`, a password hint can no longer hijack the OTP prompt (which used to send the login password as the code), and partial key / agent success continues into MFA instead of failing outright. Failure messages now name the server's prompt and point at the 2FA settings (issues #17 / #30).

- **合并提问（密码与验证码同一条）**：两种 OTP 模式都拼接成"密码+验证码"再回答（以前 `先密码，再 OTP` 只回密码半边，真正的合并提问必然失败）；终端内合并提问同样处理，`password_only` / `off` 仍只回密码半边。
  **Merged prompts (password and code in one question):** both OTP modes now answer with password + code concatenated instead of sending only the password half; the in-terminal watcher behaves the same, while `password_only` / `off` keep sending the password half alone.

- **连接表单 2FA 文案与顺序**：`Off` 选项改为"关闭（不自动应答 OTP）"（插件不提供手工输入通道，"手动输入"名不副实），2FA 说明补上选型指引（先问验证码/合并提问请选「密码与 OTP 组合」），TOTP 与提示词字段说明补上堡垒机示例与"填错字段不会生效"提示，OTP 提示词字段移到密码提示词之前；工作台设置弹窗同步加了一条 2FA 选型说明（七语）。
  **Connection form 2FA copy and field order:** the `Off` option is now "Off (never auto-answer OTP)", the 2FA description carries the selection guidance, the TOTP/hint fields mention bastion wording and the field-placement caveat, the OTP prompt field moved above the password prompt field, and the workbench settings dialog gained a 2FA selection hint (7 locales).

- **依赖宿主 DBX ≥ 0.6.16**：连接表单的私钥 `picker`（文件选择/上传）与条件显隐/条件必填一起，把 `engines.dbx` 从 `>=0.6.14` 抬到 `>=0.6.16`——0.6.16 是首个解析 `picker` 的发行版，旧宿主的 `deny_unknown_fields` 会直接拒绝整份 manifest（解析先于版本检查，所以该下限只声明事实、由契约脚本断言只许上移）。
  **Requires DBX ≥ 0.6.16.** The private-key `picker` (file dialog / upload) needs a host parser that knows the attribute: older hosts reject the whole manifest via `deny_unknown_fields`, so `engines.dbx` moves from `>=0.6.14` to `>=0.6.16`, the first release that ships it. The contract script pins the floor so it can only move up.

- **连接成功后 IP/关键词高亮一直闪**：0.4.78 的"连接后补一次重绘 + 重扫"只治了过渡丢帧，真正的病灶是装饰层自己喂出来的自激回路——每次重绘都把视口内的高亮装饰整组拆掉重建，而 xterm 在装饰注册/销毁后会再触发一次整幅重绘，于是"重绘 → 扫描 → 拆建 → 重绘"永不停歇（headless Chrome 实测：连接落定约 2.5 秒起，空闲终端 4 秒内 296 次整屏重绘、装饰 DOM 拆建各 2637 次；关掉高亮则 0 次）。现在只有"本帧重绘**且**文本确实变了"的行才重建装饰，滚出视口的行照旧释放，回路被掐断（同样场景：0 次拆建、0 次额外重绘）。顺带修正 `onRender` 视口相对行号与缓冲绝对行号的换算，避免缓冲区滚过一屏后原地改写（进度行、`\r` 覆盖）的行残留旧色块。
  **IP/keyword highlights kept flickering after a successful connect:** the 0.4.78 "force one repaint + rescan after connect" only papered over the dropped transition frame; the real cause was a self-sustaining loop in the decoration layer — every repaint tore down and rebuilt all in-viewport highlight decorations, and xterm fires another full repaint right after decoration registration/disposal, so "repaint → scan → rebuild → repaint" never stopped (headless Chrome: starting ~2.5s after the session settles, an idle terminal produced 296 full-screen repaints and 2637 decoration DOM add/remove pairs in 4s, versus 0 with highlighting off). Decorations are now rebuilt only for rows that were repainted *and* whose text actually changed, while rows scrolled out of the viewport are still released (same scenario: 0 rebuilds, 0 extra repaints). The viewport-relative → buffer-absolute mapping of `onRender` is also corrected so in-place rewrites (progress lines, `\r` overwrites) no longer leave stale colour blocks once the buffer has scrolled past one screen.

### 验证 / Validation

- 前端：460 个测试通过（新增 6 个覆盖装饰保留策略与行号换算的回归用例），类型检查与生产构建通过。浏览器走查（headless Chrome + `mock.html?fresh=1&slow=2` 连接流程）：空闲 12 秒装饰拆建 0 次、额外重绘 0 次；注入含 IP 的新输出后高亮即时出现且不再抖动；滚回历史、回看中写入、原地改写三类场景装饰数稳定。
  Frontend: 460 tests passed (6 new regression cases covering the rebuild policy and row mapping), type check and production build passed. Browser walkthrough (headless Chrome, `mock.html?fresh=1&slow=2` connect flow): 12s idle produced 0 decoration rebuilds and 0 extra repaints; injecting new output with an IP highlighted immediately without churn; scrollback, writing while scrolled back, and in-place rewrites all kept a stable decoration count.

## [0.4.78] — 2026-09-18

### 新增 / Added

- **界面字体实时跟随 DBX 全局字体**：插件 UI 与终端字体不再写死内置回退值，改为直接引用宿主 `--font-sans` / `--font-mono` 令牌——此前 `:root` 内联样式压过主题桥引用导致宿主字体永不生效；DBX 改全局字体后经令牌推送实时生效（依赖会在字体变更时主动推送 token 的宿主版本）。
  **UI and terminal fonts now follow the DBX global font in real time:** instead of hardcoding the plugin's built-in fallback fonts, fonts resolve through the host's `--font-sans` / `--font-mono` tokens — previously an inline `:root` style overrode the theme bridge's token references so the host font never applied. Font changes in DBX now take effect live via token push (requires a host build that pushes font tokens on change).

### 改进 / Improved

- **断线重连体验**：「重新连接」在凭据暂不可用（DBX/插件重载后连接注册表为空）时不再瞬间失败，进入最长 30 秒的有界自动重试并显示等待文案；期间从侧边栏重开该连接即自动连上。待宿主支持插件重载后主动重推连接配置后，将无需任何手动操作。
  **Reconnect UX:** clicking "Reconnect" when credentials are temporarily unavailable (connection registry empty after DBX/plugin reload) no longer fails instantly — it enters a bounded 30s auto-retry with a waiting hint; reopening the connection from the sidebar within the window connects automatically. Once the host re-pushes connection configs on plugin reload, no manual step is needed.

- **界面打磨**：录制记录列表改为标准列表项（行间单条发丝分隔线、行 hover 底色，消除双线）；全局 Quick Sudo 配置弹窗重排（高度随内容、工具行承载计数与主按钮「新建配置」、空态图标居中）。
  **UI polish:** the recordings list is now standard list items (single hairline separators, row hover background — no more double divider lines); the global Quick Sudo profiles dialog is restructured (content-height, a toolbar row with the count and a primary "New profile" button, centered empty state with icon).

- **UI 组件体系迁移**：全部对话框、工具栏弹出层、下拉选择、右键菜单、开关与通知横幅从手写实现迁移到 reka-ui（shadcn-vue 风格 wrapper，见 `frontend/src/components/ui/`）+ Tailwind 工具类；视觉与交互语义保持不变（Esc 分层关闭链、焦点归还、幽灵点击守卫等既有行为原样保留），单一文件产物形态不变。
  **UI component migration:** every dialog, toolbar popover, dropdown select, context menu, switch, and toast banner moved from hand-rolled implementations to reka-ui (shadcn-vue-style wrappers under `frontend/src/components/ui/`) with Tailwind utilities; visuals and interaction semantics are unchanged (the layered Esc close chain, focus return, and ghost-click guard are preserved), and the single-file bundle shape is intact.

- **无障碍提升**：弹窗标题接入 reka DialogTitle（读屏可正确公告对话框用途）；对话框 Tab 焦点圈定由 FocusScope 承担；右键菜单获得完整的方向键/Enter/Esc 键盘导航；下拉选择支持键盘检索与明确的选中态公告；通知/错误横幅改为 reka Toast，读屏经 aria-live 区域公告内容，悬停暂停倒计时、滑动关闭开箱即用；工具栏切换钮补齐 aria-pressed，传输状态条补 role="status"，title 提示对键盘聚焦同样生效。
  **Accessibility upgrades:** dialog headings now use reka DialogTitle (screen readers announce dialog purpose correctly); Tab focus trapping in dialogs is handled by FocusScope; context menus gained full arrow-key/Enter/Esc keyboard navigation; dropdown selects support keyboard typeahead and explicit selected-state announcement; notice/error banners are now reka Toasts announced via an aria-live region with pause-on-hover and swipe-to-dismiss; toolbar toggle buttons expose aria-pressed, transfer status bars expose role="status", and title tooltips also appear on keyboard focus.

### 修复 / Fixed

- **macOS 上连接成功后 IP/关键词高亮闪烁、点一下就好**：0.4.77 的连接成功过渡（卡片遮盖 → 终端显示）在 Mac WKWebView 上会漏一帧重绘，高亮装饰停留在过渡前状态，直到第一次点击/输入才刷新。连接落定为 connected 后下一帧主动做一次全量刷新 + 高亮视口重扫（等价于用户首次点击的效果），Windows 行为不变。
  **IP/keyword highlights flickered after a successful connect on macOS until the first click:** the 0.4.77 connect-success transition (card overlay → terminal reveal) drops a repaint frame under WKWebView, leaving highlight decorations stuck in their pre-transition state until the first click or keystroke. The session now forces a full refresh plus a highlight viewport rescan on the frame after the session settles into `connected` (equivalent to that first click). Windows behavior is unchanged.

- **设置弹窗左栏选中项隐形、hover 无反馈、药丸左角被削平**：迁移 reka Tabs 后，`.modal button:not(...)` 按钮复位选择器的实际特异性（`:not()` 按参数计，(0,3,1)）压过了左栏页签的选中/hover 规则 (0,3,0)，把选中药丸的背景抹成透明——白字落在白底上完全看不见；且 `.settings-body` 的 `overflow-y: auto` 使其成为水平裁剪盒，`.settings-layout` 抵消弹窗 padding 的负 margin 冲不出裁剪盒，左栏左边 16px 被整体切掉（药丸左角变直角、视觉贴边）。修复：复位选择器排除 `data-slot="tabs-trigger"`；负 margin 移到 `.settings-body` 自身（裁剪盒扩到弹窗边缘）；hover 底色从亮色主题下近乎隐形的 `--accent` 改为前景色 8% 混合（明暗两态均可见）；左栏水平留白 12px，与宿主设置侧栏一致。
  **Settings dialog sidebar: selected item invisible, no hover feedback, pill's left corners clipped flat:** after the reka Tabs migration, the `.modal button:not(...)` button-reset selector's real specificity (`:not()` counts its argument — (0,3,1)) overrode the sidebar tab active/hover rules (0,3,0) and stripped the active pill's background — white text on a white dialog. Worse, `.settings-body`'s `overflow-y: auto` turns it into a horizontal clip box, so `.settings-layout`'s negative margin (meant to cancel the modal padding) could not escape it — the sidebar's left 16px was sliced off (square left pill corners, pill hugging the edge). Fixes: the reset excludes `data-slot="tabs-trigger"`; the negative margin moved onto `.settings-body` itself so the clip box spans to the modal edge; hover uses an 8% foreground mix (visible in both themes) instead of the near-invisible light-theme `--accent`; sidebar horizontal padding is 12px, matching the DBX settings sidebar.

- **取消重连后点「连接」仍拿旧凭据空转**：在侧边栏改密码/连接信息触发重连、点「取消」、修正凭据后再点「连接」，仍用 sidecar 里的过期凭据反复失败，把 inactive 重试梯子耗尽才落到错误态。「连接」与「重连」改为同路径——先 `host.reopenConnection` 请宿主按最新配置重开连接、刷新凭据，再打开会话。自动重连梯子的第一级重试同样先刷新凭据：改密码后终端断开可自动恢复，不再呈现需要手动自救的假错误。
  **"Connect" after cancelling a reconnect still spun on stale credentials:** after editing the password/connection in the sidebar triggered a reconnect, clicking Cancel, fixing the credential and clicking "Connect" still failed repeatedly with the sidecar's expired credentials until the inactive-retry ladder exhausted. "Connect" now shares the "Reconnect" path — it first asks the host to reopen the connection with the latest config (`host.reopenConnection`) before opening the session. The first rung of the auto-reconnect ladder refreshes credentials the same way, so a terminal drop after a password edit self-heals instead of surfacing a false error.

- **Linux 老系统上插件启动即崩溃**：在 glibc 低于 2.39 的发行版（Ubuntu 22.04 / Debian 11 等）上 sidecar 无法加载，DBX 报 "Plugin 'io.dbx.ssh' exited with status exit status: 1"。Linux 构建改为全静态 musl 二进制（x86_64 / arm64），流水线强制校验包内二进制无动态链接，并在 debian:11（glibc 2.31）与 alpine（musl）容器中真实执行冒烟。
  **Plugin failed to start on older Linux systems:** on distros with glibc older than 2.39 (Ubuntu 22.04 / Debian 11, …) the sidecar failed the dynamic loader and DBX reported "Plugin 'io.dbx.ssh' exited with status exit status: 1". Linux builds are now fully static musl binaries (x86_64 / arm64); the pipeline hard-fails if the packaged binary is dynamically linked and smoke-executes it inside debian:11 (glibc 2.31) and alpine (musl) containers.

- **慢速网络下连接测试报费解的宿主超时**：未展开「高级选项」的连接，存储的 `connect_timeout_secs` 为 0，宿主把 `connection/test` 的 RPC 截止按宿主回退定为 10 秒，而插件 sidecar 的拨号预算默认 30 秒——拨号超过 10 秒时宿主直接杀掉请求，用户只看到 "request 'connection/test' timed out after 10 seconds"。现在 sidecar 的测试拨号预算对齐宿主截止并预留 1 秒（缺省 → 9 秒），超时时报出带补救指引的错误（"Increase 'SSH timeout' under Advanced options and retry"）。遗留宿主侧诉求：宿主物化连接配置时应应用 manifest 声明的 30s 默认值，而非回退到 10s。工作台会话打开路径行为不变。
  **Cryptic host RPC timeout on connection test over slow networks:** for connections whose Advanced options were never expanded, the stored `connect_timeout_secs` is 0 and the host applies its own 10s fallback as the `connection/test` RPC deadline, while the plugin sidecar budgeted 30s — any dial past 10s was killed by the host with a bare "request 'connection/test' timed out after 10 seconds". The sidecar now aligns its test dial budget to the host deadline with a 1s margin (9s when the field is absent) and reports an actionable timeout ("Increase 'SSH timeout' under Advanced options and retry"). Remaining host-side ask: the host should apply the manifest's 30s default when materializing connection configs instead of falling back to 10s. The workbench session-open path is unchanged.

### 验证 / Validation

- 前端：454 个测试通过，类型检查和生产构建通过；`smoke_ui_mock.mjs` 与 `smoke_ui_fresh_review.mjs` 浏览器走查（headless Chrome）全部通过。后端：`cargo test` 通过（含 preferences 白名单校验与合并语义）。流水线：`check_candidates.py` 强制 Linux 候选包内二进制为全静态 ELF（PT_INTERP 探测），CI 另在 debian:11 与 alpine 容器内执行包内二进制冒烟。
  Frontend: 454 tests passed; type checking and production build passed; `smoke_ui_mock.mjs` and `smoke_ui_fresh_review.mjs` browser walkthroughs (headless Chrome) are all green. Backend: `cargo test` passed (including preferences whitelist validation and merge semantics). Pipeline: `check_candidates.py` now hard-requires the Linux candidate's packaged binary to be a fully static ELF (PT_INTERP probe), and CI additionally smoke-executes the packaged binary inside debian:11 and alpine containers.

## [0.4.77] — 2026-09-17

发布地址 / Release: [ssh-v0.4.77](https://github.com/jinpy666/dbx-plugin-ssh/releases/tag/ssh-v0.4.77)

### 新增 / Added

- **Termius 风格连接卡片**：连接过程从裸 spinner 升级为完整卡片——主机信息与身份行、进度线动画、可展开的连接日志（尝试次数、host-key 确认、重试、失败分类）、取消按钮，以及"进度到顶 → 对号 → 短暂停留"的连接成功过渡。
  **Termius-style connect card:** the connecting state is now a full card — host identity, animated progress track, expandable connect log (attempts, host-key prompts, retries, failure categories), cancel, and a "fill → check → hold" success transition.

- **会话与输入可靠性**：同一连接在多个工作台间隔离 SSH 会话；快速输入增加有界背压；粘贴输入统一为 PTY Enter；多行快捷命令完整保留；host 主题等宽字体与终端同步。
  **Session and input reliability:** isolated SSH sessions per workbench on the same connection, bounded backpressure for rapid input, pasted input normalized to PTY Enter, multiline quick commands preserved, and host mono font tokens synced with the terminal.

### 改进 / Improved

- **私钥路径字段**：改为文本输入框 + 右侧「选择本机 SSH 密钥…」下拉（宿主原生特判），不再收缩成一个孤立的小箭头。
  **Private key path field:** now a text input with a native "pick a local SSH key" dropdown, instead of collapsing into a bare chevron.

### 修复 / Fixed

- 连接成功动画播放期间，SFTP/工具栏不再提前渲染（消除抖动）；终端关键词高亮装饰层不再穿透连接遮罩；输入时高亮不再整屏闪烁，且高亮跟随行编辑。
  During the connect-success animation, SFTP/toolbar no longer render early (no flicker); keyword-highlight decorations no longer paint through the connect overlay; highlights no longer flicker while typing and now follow line edits.

### 构建 / Build

- 新增 `.gitattributes` 统一 LF 检出，Windows 本地构建与 CI（Linux）产物逐字节一致。
  Added `.gitattributes` enforcing LF checkouts so Windows builds are byte-identical to CI builds.

### 验证 / Validation

- 前端：458 个测试通过，类型检查和生产构建通过。
  Frontend: 458 tests passed; type checking and production build passed.
- CI：仓库契约、前端、Rust sidecar、SSH 容器冒烟、Windows 连接配置回归全部通过。
  CI: repository contracts, frontend, Rust sidecar, SSH container smoke, and Windows connection-config regression all passed.

## [0.4.76] — 2026-09-15

发布地址 / Release: [ssh-v0.4.76](https://github.com/jinpy666/dbx-plugin-ssh/releases/tag/ssh-v0.4.76)

### 改进 / Improved

- **传输历史与下载工作流**：完善下载完成后的状态、进度展示和本地文件操作入口，并统一传输历史记录与恢复任务的界面反馈。
  **Transfer history and download workflows:** Improved completed-download state, progress presentation, local file actions, and the UI feedback shared by transfer history and resumable tasks.

- **跨平台 UI 与发布准备**：补齐运行时环境声明、国际化文案和发布安装脚本，确保构建后的插件 UI 与安装流程保持一致。
  **Cross-platform UI and release readiness:** Added runtime environment declarations, localized copy, and release installation handling so the packaged UI and install flow stay aligned.

### 验证 / Validation

- 前端：420 个测试通过，类型检查和生产构建通过。
  Frontend: 420 tests passed; type checking and production build passed.
- Rust：457 个测试通过，Clippy 严格检查通过。
  Rust: 457 tests passed; strict Clippy checks passed.
- MCP、SSH/SFTP、OTP、触发器、性能和 UI walkthrough smoke 全部通过。
  MCP, SSH/SFTP, OTP, trigger, performance, and UI walkthrough smoke tests all passed.

## [0.4.75] — 2026-09-15

发布地址 / Release: [ssh-v0.4.75](https://github.com/jinpy666/dbx-plugin-ssh/releases/tag/ssh-v0.4.75)

### 新增 / Added

- **触发器驱动的 SSH 认证流程**：支持 Expect 风格的终端触发器，可根据服务器输出匹配正则并发送文本、密钥槽位中的 secret，或执行本地命令；规则支持超时、等待间隔和条件回复。
  **Trigger-driven SSH authentication:** Added Expect-style terminal triggers that match regular expressions in server output and respond with text, secret-store values, or local commands, with timeout, delay, and conditional-response support.

- **外部凭据命令**：新增 `password_command` 和 `passphrase_command`，可在连接时从本地密码管理器或脚本获取登录密码、私钥口令；显式配置的凭据优先于命令结果。
  **External credential commands:** Added `password_command` and `passphrase_command` for retrieving login passwords and private-key passphrases from a local password manager or script at connection time; explicit credentials always take precedence.

- **系统剪贴板文件上传**：聚焦 SFTP 面板后，可使用 Ctrl/Cmd+V 将系统剪贴板中的本地文件直接上传到当前远程目录；Upload 按钮和拖放上传继续可用。
  **Native clipboard file uploads:** With the SFTP panel focused, Ctrl/Cmd+V can upload local files from the system clipboard into the current remote directory. The Upload button and drag-and-drop flow remain available.

- **SSH 算法兼容策略**：新增 `secure`、`compatible` 和 `legacy` 三种策略，分别用于严格安全连接、兼容 SHA-1 MAC 的旧服务器，以及需要更老旧 KEX/CBC 算法的服务器。
  **Configurable SSH algorithm policies:** Added `secure`, `compatible`, and `legacy` profiles for strict security, older servers requiring SHA-1 MACs, and legacy KEX/CBC compatibility.

- **下载完成后的本地操作**：下载记录现在可以直接打开文件或在文件管理器中定位，减少终端、文件管理器之间的切换。
  **Post-download local actions:** Completed downloads can now be opened directly or revealed in the system file manager, reducing context switching after transfers.

### 改进 / Improved

- 连接表单、生命周期参数和 MCP 连接参数统一支持触发器、外部凭据命令和 SSH 算法策略，配置行为保持一致。
  Connection forms, lifecycle parameters, and MCP connection arguments now share the same support for triggers, external credential commands, and SSH algorithm policies.

- 跳板机连接会继承 SSH 算法策略，避免多跳连接在中间节点上出现不一致的协商行为。
  ProxyJump connections inherit the SSH algorithm policy so multi-hop sessions negotiate consistently across intermediate hosts.

- 兼容模式仍将安全算法置于优先位置，只在必要时追加兼容算法；未知策略值会回退到更严格的 `secure` 配置，不会意外开启 legacy 算法。
  Compatible mode keeps secure algorithms first and only appends compatibility algorithms when needed; unknown policy values fail closed to the stricter `secure` profile instead of enabling legacy algorithms unexpectedly.

- MCP 工具描述补充了新参数、认证流程和安全边界，便于 DBX MCP 桥及其他 MCP 客户端正确发现和调用。
  MCP tool descriptions now document the new parameters, authentication flows, and safety boundaries so the DBX MCP bridge and other MCP clients can discover and use them correctly.

### 修复 / Fixed

- 修复下载完成后只能看到路径、无法从插件界面继续操作的问题。
  Fixed the post-download workflow where users could see the saved path but could not continue with a local file action from the plugin UI.

- 修复非法触发器配置可能被静默忽略的问题；无效 JSON、无法编译的正则、未知 secret 槽位和超出限制的规则现在会在连接阶段明确失败。
  Fixed invalid trigger configurations being silently ignored; malformed JSON, uncompileable regular expressions, unknown secret slots, and oversized rule sets now fail clearly during connection setup.

- 修复密码认证在使用外部密码命令时仍要求填写静态密码的问题。
  Fixed password authentication continuing to require a static password when an external password command is configured.

- 加强本地文件打开入口的路径校验：只有本插件已记录且成功完成的下载文件才允许通过插件操作系统接口打开，避免按钮成为任意本地路径打开入口。
  Hardened local-file actions so only files recorded as successfully completed downloads by this plugin can be opened through the plugin's OS integration, preventing the action from becoming an arbitrary local-path opener.

### 安全与兼容性 / Security & Compatibility

- 触发器发送的 secret 通过 DBX secret binding 解析，不写入普通配置、日志或 MCP 参数；服务器输出可能诱导触发器匹配，请只对可信服务器启用自动回复。
  Trigger secrets are resolved through DBX secret bindings and are not written to ordinary configuration, logs, or MCP arguments. Because server output can intentionally influence matching, enable automatic responses only for trusted servers.

- 新增能力要求 DBX `>=0.5.77` 和 Host API `>=1.0.0`。
  The new capabilities require DBX `>=0.5.77` and Host API `>=1.0.0`.

- 本版本保持现有 SSH/SFTP 连接配置兼容；未配置算法策略时使用 `compatible` 默认行为，现有连接无需迁移。
  Existing SSH/SFTP connection configurations remain compatible. Connections without an explicit algorithm policy use the `compatible` default and require no migration.

### 验证 / Validation

- 前端：420 个测试通过，类型检查和生产构建通过。
  Frontend: 420 tests passed; type checking and production build passed.

- Rust：456 个测试通过，格式检查、Clippy 和锁定依赖构建通过。
  Rust: 456 tests passed; formatting, Clippy, and locked-dependency builds passed.

- 发布包：Linux x64/arm64、macOS x64/arm64、Windows x64 均已构建并上传。
  Release packages: Linux x64/arm64, macOS x64/arm64, and Windows x64 were built and uploaded.

## 历史版本 / Previous releases

- [GitHub Releases](https://github.com/jinpy666/dbx-plugin-ssh/releases)
