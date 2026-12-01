# 堡垒机兼容（issue #108）：模拟器、复现与加固

> 基线 `b29e5159`（main）。结论先行：登录后「列表一闪、自动进入固定一台」的**自动键入假设已在本地模拟堡垒机上复现**——
> 插件向 PTY 键入的 hook 安装行（及其后的回车）会被菜单当成「选择」。已加两道防线：
> 会话启动输出的**正向证据门**（`backend/src/ssh/hook_gate.rs`）与**连接级 `disable_auto_input` 开关**。
> 「exit 后整个连接断开」在模拟器上**未发现插件误判**，见 §5。真实阿里云堡垒机的行为**尚未验证**，见 §7、§8。

## 1. 模拟器

文件：`scripts/bastion_sim.py`（模拟器 + 一次性 sshd 夹具）、`scripts/smoke_bastion.py`（用真实 sidecar 二进制跑的烟测）。
仅依赖系统 `/usr/sbin/sshd`、`ssh`、`ssh-keygen`、`bash`、Python 3；缺失时烟测 SKIP（exit 0）。
全程只监听 `127.0.0.1`、临时密钥、临时数据目录（`/tmp` 下），结束时回收 sshd 与 sidecar 进程；不碰任何真实凭据、真实 `~/.ssh` 或外部主机。

模拟器 = 一个以普通用户身份起的一次性 sshd + `ForceCommand` 菜单脚本。**菜单进程自己把读到的每一行输入记进 JSONL 事件日志**
（`start`/`read`/`invalid`/`enter-target`/`target-exit`/…，带 `tty` 标志与 `SSH_ORIGINAL_COMMAND`），
所以「插件有没有往菜单里键入东西」是证据而不是推测。

### 菜单形态（`--form`）

| 形态 | 行为 | 对应的真实实现 |
| --- | --- | --- |
| A | 严格数字菜单：序号回车进入目标；无效输入报错并重绘；目标 `exit` 后回到菜单（同一通道续用） | 数字选择型堡垒机 |
| B | 菜单后进入目标 shell：数字选择，**直接回车 = 上次连接的主机（默认项）**；进入目标后菜单进程退出（目标 `exit` = 通道被关闭） | 带默认项、一次性跳转的登录脚本 |
| C | 兜底型：读到的**任意一行**都当选择——数字取对应主机，其余任何文本（含空行）一律落到「上次连接的主机」；`exit` 后回菜单 | 把输入当检索词/默认回车的菜单 |

目标机默认是本机 bash（提示符 `[TARGET <主机名>]$ `）；`--target ssh` 时改为另一个本机 sshd（`ssh -tt` 链路），用于「目标用另一个 sshd 端口模拟」。

### exec 通道行为（`--exec-mode`）

会话打开时插件会另开一条 **exec 通道**探测远端 shell（`printf '%s' "$SHELL"`，见 `terminal_stream.rs::detect_remote_shell`）。
堡垒机怎么处理这条 exec，决定 hook 有没有被「放行」的机会：

| 模式 | 行为 | 插件侧结果 |
| --- | --- | --- |
| `shell` | exec 交给真实登录 shell 执行（菜单写在登录 shell 启动文件里的实现形态） | 探测得到 `/bin/bash`/`/bin/zsh` → **会安装 hook**（风险路径） |
| `menu` | 纯 `ForceCommand`：exec 请求也跑菜单（无 TTY，stdin=通道） | 探测输出是菜单文本 → 判 Other，不装 hook；但会在堡垒机侧多拉起一个无 TTY 菜单进程 |
| `reject` | 拒绝 exec（退出码 127） | 判 Other，不装 hook |

`--login-shell bash|zsh` 控制 `shell` 模式下探测得到哪种 shell（zsh 的 hook 末尾多一个空回车，见 §2）。

### 手动试用

```bash
python3 scripts/bastion_sim.py serve --form C --exec-mode shell     # 打印 ssh 命令与事件日志路径，Ctrl-C 退出
DBX_PLUGIN_SIDECAR=.target/debug/dbx-plugin-ssh python3 scripts/smoke_bastion.py              # 全部场景（约 2.5 分钟）
DBX_PLUGIN_SIDECAR=... python3 scripts/smoke_bastion.py --observe --only C-shell,A-shell      # 只取证、不因断言失败退出
```

## 2. 假设验证：hook 被菜单当成输入（已复现）

**假设**：会话打开后插件经 exec 探测到 bash/zsh，会向 PTY 键入含回车的 hook 安装行；堡垒机用 bash+菜单脚本实现时，这一行被当成菜单选择。
`ends_with_prompt_tail` 门控只看「末尾未换行」，对「请输入序号: 」这类菜单提示同样成立。

**复现**（基线 sidecar，`--observe --only …`，菜单事件日志为准）：

| 场景（exec=shell） | 基线现象 |
| --- | --- |
| C / bash 或 zsh | 菜单读到 hook 行 → **自动选中「上次连接的主机」db-01**，终端出现 `[TARGET db-01]$`；列表只闪一下就被目标机提示符覆盖——与 issue「固定进入最近一次手动连过的那台」一致 |
| B / zsh | zsh 的 hook 在安装行后还有一个空回车 → 触发**默认项**，同样自动进入目标 |
| A / bash 或 zsh | 菜单读到 hook 行 → 报「无效输入」并整屏重绘（zsh 还多吞一个空行）；没有自动进入，但菜单被污染且被键入的脚本回显在屏幕上 |
| B / bash | 无效输入重绘 |
| 显式路径：A、C | 前端 `afterSessionConnected` 在持久化的「跟随目录」偏好为开时，会话打开后立刻发 `ssh/terminal/directoryTracking(enabled=true)`，**绕过提示符门控、立即键入**——比隐式路径更早，是同一问题的第二条入口 |
| 用户配置了启动命令 | 启动命令（按延迟键入，无任何提示符门控）也落进菜单/目标 |
| `exec=menu` / `exec=reject` | 探测结果不是 shell → 不装 hook，不受影响（但 `menu` 模式会多拉起一个无 TTY 菜单进程，见 §6） |

> 终端 canonical 模式有行长上限（macOS 1024 字节），所以 bash 的 hook 行在模拟器里被拆成两段读到；Linux 上是 4096，整行一次读到。不影响结论。

**复现步骤**（基线 = `b29e5159`，不含本轮加固；脚本本身与基线无关，可直接对旧二进制运行）：

```bash
git worktree add /tmp/bastion-baseline b29e5159 && cd /tmp/bastion-baseline
CARGO_TARGET_DIR=/tmp/bastion-baseline/.target cargo build --locked --manifest-path backend/Cargo.toml
cd <本分支> && DBX_PLUGIN_SIDECAR=/tmp/bastion-baseline/.target/debug/dbx-plugin-ssh \
  python3 scripts/smoke_bastion.py --observe --keep --only C-shell,A-shell,B-shell-zsh,explicit-C
# 输出里 “菜单事件: [(start..), (read, <hook 行尾>), (enter-target, db-01)]” 即证据；--keep 保留 sidecar stderr 与事件日志
```

基线取证摘录（C / bash，exec=shell）：`start(exec: printf '%s' "$SHELL") → exec-passthrough → start(tty) → read(hook 行) → enter-target(db-01)`；
终端尾部为 `…请输入序号: 正在连接 db-01 …[TARGET db-01]$`。加固后同场景事件只有前三项，菜单一直停在 `请输入序号: `。

**插件会向 PTY 自动键入的全部来源**（逐项核对过）：

1. 会话打开后 hook 安装行——隐式四条路径（探测完成且提示符已就绪 / 提示符静默 150ms / 6s 兜底 / 用户先于提示符输入）+ 显式 `ssh/terminal/directoryTracking`；
2. 启动命令（`startup_commands`，用户配置）；
3. 终端活动保活（`terminal_keepalive_secs`，用户配置，空格+退格）；
4. 终端 Quick Sudo 自动应答、Expect 触发器（用户配置）。

登录期的 keyboard-interactive/MFA 应答走认证通道，**不属于** PTY 键入，本次未改动。

## 3. 加固

### 3.1 正向证据门（`backend/src/ssh/hook_gate.rs`）

对被扣住的启动输出（横幅 + 首个提示符）做纯函数判定，**不发任何字节**：

| 判定 | 条件（节选） | 隐式安装 | 显式开启目录跟随 |
| --- | --- | --- | --- |
| `Menu` | 编号选项列表（提示符前最后 12 行内 ≥2 行 `1) …`/`[2] …`/`3. …`/`4、…`/两空格表格式）；`请输入/请选择/输入序号/主机列表/Please select/Opt>`；尾巴以 `:` `：` `?` 收尾（`Password:`、`请输入序号：`）；`[Host]>`、含 select/choose/input/option 的 `>` 提示 | **不装** | **拒绝** |
| `Shell` | 尾巴形似提示符（`$ # % > ❯ ` + 空格，忽略其后控制序列）、箭头/powerline 字形，或出现 shell 才发的序列（OSC 0/1/2/7/133/633/1337 标题/cwd/集成、`ESC[?2004h` 括号粘贴）；**且**无 Menu 特征 | 安装（行为同前） | 安装 |
| `Unknown` | 两者都没有 | **不装**（fail-closed） | 放行（显式意图 + 未见菜单特征） |

- 隐式四条路径（探测完成 / 提示符静默 / 兜底超时 / 用户先于提示符输入）**逐条**过门；不装时被扣住的启动输出**原样放行（含末尾提示符）**——不装 hook 就不会有重绘补回那一行。判定结果记在会话里，之后任何路径不再重试。
- 显式 `directoryTracking(enabled=true)`：启动窗口内（启动输出仍被扣住）**不再立刻键入**，只记下「用户要了」，改走同一道门；最终没装上时回报流 2 状态帧 `directory-tracking-unavailable`，前端据此关闭跟随开关并提示（沿用既有文案），终端保持可用。启动窗口外（会话已稳定运行后用户手动开）行为不变，除非本会话启动输出已判为 `Menu`。
- 主机名含 `select`/`host` 等词的普通提示符不会误判（`tail` 的选择词检查只对 `>` 结尾的提示生效）；MOTD 里的「3 updates can be applied」「1 device has a firmware upgrade」不构成编号列表。单测覆盖 14 类真实提示符、11 类堡垒机画面、MOTD 与主机名反例。

### 3.2 连接级开关 `disable_auto_input`

连接表单新增布尔字段（高级选项，默认 `false`，七语文案）：开启后插件**不向终端自动键入任何内容**——
不探测 shell（也就少开一条 exec 通道）、不装 hook、不执行启动命令、不发保活击键、不挂终端 auto-sudo 与触发器；
显式 `directoryTracking` 一律回 `directory-tracking-unavailable`。用户自己的按键照常透传，登录认证（含 MFA）不受影响。
启动输出不再被扣住（没有 hook 要等提示符），菜单第一时间完整显示。

### 3.3 偏离与取舍（请人工评审）

- **启动命令不过证据门**：它是用户在连接上显式配置的按键序列（Tabby login-script 语义，常见用途恰恰是替用户在堡垒机菜单里选主机），按配置原样键入；只受 `disable_auto_input` 约束。烟测 `C-startup` 断言：菜单读到的输入恰为用户配置的那一行，没有额外 hook。
- **`Unknown` 的隐式安装默认放弃**：提示符既不像 `$#%>❯`、又不带任何 shell 才会发的序列（例如旧版 bash 的纯 powerline 提示符，且无标题 OSC）时不再自动装 hook，目录跟随/提示符换行修复对这类会话不自动生效。显式开启仍可装。
- **显式路径对 `Unknown` 放行**：避免「用户明确开了跟随却完全不可用」；代价是启动输出恰好既无菜单特征又无 shell 证据的堡垒机，仍靠 `disable_auto_input` 兜底。
- **用户先于提示符输入时不再抢先装 hook**（第 4 条隐式路径）：此刻启动输出里若还没有 shell 证据，就按 `Unknown` 放弃。这只影响「探测已返回、首个提示符尚未出现、用户/启动命令已先敲键」的窄窗口，换来的是启动命令（常用来替用户在菜单里选主机）不会被 hook 行抢在前面。
- 编号列表 / 冒号尾等规则会让「MOTD 里恰有紧贴提示符的编号列表」的普通服务器被判 `Menu`——该会话 hook 与显式开启都不会装（fail-closed 方向，可用性损失仅限目录跟随/提示符换行修复）。
- 菜单特征是启发式（中英文关键词 + 编号列表 + 冒号尾），**无法覆盖所有堡垒机**；真实阿里云堡垒机的画面尚未采集（§8）。

## 4. 回归结果

- `scripts/smoke_bastion.py` 全量 **95/95** 断言通过（基线同脚本在 `A/B/C × shell` 等场景失败即复现证据）。
- 普通 OpenSSH（`PlainSshd`，zsh 登录 shell）：隐式 hook 仍装上（OSC 7 帧出现）、显式开启仍装上、启动命令照常执行；`disable_auto_input` 下三者都不发生且手动键入正常。
- Rust 单测 1531 项通过（新增 `ssh::hook_gate` 12 项：提示符/菜单/Unknown/主机名/MOTD/编号行及其与提示符的距离/探测闸门/释放闸门/显式闸门及其判定保留/字段解析）；`cargo fmt --check`、`clippy -D warnings`、前端 typecheck/test（3012）/build、`mock_host_registry_check`、`connection-forms/verify.mjs`、`validate_repo`、vendor 校验、UI mock/settings 走查均通过。
- 项目自带的 docker 烟测（`smoke_prompt_newline.py` 等）依赖 `dbx-ssh-test` 容器，本轮**未运行**（不得占用他人容器）；普通 OpenSSH 回归由 `smoke_bastion.py` 的 `plain-*`/`explicit-plain`/`startup-plain` 场景承担。

## 5. 「exit 后整个连接断开」判定

用模拟器的两种形态对照，插件行为如下（均由烟测断言）：

- **形态 A（堡垒机 exit 后回菜单，同一通道续用）**：目标 `exit` 后菜单重新出现，会话仍连接、无 `ssh/session/state: disconnected` 事件、可再选一台（含目标是另一个 sshd 的 `ssh -tt` 链路）。插件**没有**把目标机 shell 退出当成会话结束。
- **形态 B（菜单进程随目标退出，堡垒机关闭通道）**：插件收到通道关闭后只回收该会话，上报 `reason: "remote-exit"`；同一认证传输上的其它会话（`reuseAuthenticatedTransport` 衍生）**不受影响**，仍可继续使用；sidecar 日志有 `terminal session …: channel ended by remote (Eof|Close)`，可区分是哪一侧收线。
- 结论：**未发现插件把通道 EOF/Close 误判为整连接断开而丢失传输**。若真实堡垒机在 exit 后确实关了通道，那是堡垒机行为（形态 B）；若它本应回菜单却关了通道，更可能是 §2 的自动键入让会话进入了「直连目标」的不同模式——**待用户关闭自动键入后复测**（§8）。
- 局限：OpenSSH sshd 无法模拟「只发 `SSH_MSG_CHANNEL_EOF`、不发 close、随后继续发数据」的非常规实现。当前代码把 `Eof` 与 `Close` 同样视为会话结束，符合 RFC 4254 对 EOF 的语义；若真实堡垒机有此行为，日志里的收线方标注会直接暴露。
- 产品层面的相关缺口（**未做**，仅记录）：最后一个会话的通道关闭后传输随之释放，「新建会话」需要重新认证（含 MFA）。要做到「exit 后无需重认证」需引入类似 `ControlPersist` 的传输保活窗口，属于独立特性。

## 6. 其它观察

- **裸 ↑ 被劫持**：main 上已有「裸 ↑ 正向证据门」（`integratedPromptIdleForArrowUp`：只有见过 shell 集成标记且无命令执行时才接管 ↑）。本轮的证据门让堡垒机会话不再被装 hook，自然也拿不到集成标记，两者方向一致；**前端无需改动**。真机效果待用户确认。
- **exec 探测的副作用**（`--exec-mode menu`）：纯 `ForceCommand` 堡垒机会因 exec 探测多拉起一个无 TTY 的菜单进程（stdin 不关闭，等到 5s 超时），可能产生额外的审计会话/最近主机记录。是否发生在阿里云堡垒机上**未验证**；`disable_auto_input` 开启时不做探测。
- 启动窗口内的目录跟随显式请求不再在 sidecar 里内联等待 shell 探测，减少了堡垒机 exec 慢响应时读循环被阻塞的窗口。

## 7. 已验证 / 未验证

| 项 | 状态 |
| --- | --- |
| hook 安装行被菜单当成输入、自动进入「上次主机」（形态 B/C，exec 放行 shell） | **已复现**（模拟器 + 真实 sidecar） |
| 显式目录跟随（前端持久化偏好）是同一问题的第二入口 | **已复现** |
| 证据门/开关加固后，模拟器 A/B/C × exec 三态菜单零输入 | **已验证** |
| 普通 OpenSSH 上 hook/显式/启动命令不退化 | **已验证**（本地 sshd） |
| exit 回菜单 / 通道关闭时插件行为 | **已验证**（形态 A/B） |
| 阿里云堡垒机的 exec 通道行为（放行/拒绝/跑菜单） | **未验证** |
| 阿里云堡垒机的菜单画面能否被判为 `Menu`（启发式覆盖面） | **未验证** |
| 真实用户场景下「列表一闪」是否就是 hook，而非 exec 探测或其它输入 | **未验证**（需用户关闭自动键入后复测） |
| 真实堡垒机 exit 后断开的责任方 | **未验证** |
| 非常规 EOF-only 实现 | **未验证**（模拟器无法覆盖） |
| docker 烟测套件（不得占用他人容器） | **未运行** |

## 8. 请真实用户补充的信息

1. **堡垒机产品与版本**（阿里云堡垒机 V3/V4 还是其它？是否自建 `ForceCommand`/登录脚本？），以及插件版本。
2. **认证与 MFA 方式**：密码/密钥/二次验证（短信、TOTP、手机确认），MFA 是在登录期（keyboard-interactive）还是进入后在终端里提示。
3. **登录后的终端录制**：用同一账号在系统 `ssh`（或 `script`）里录一份「登录 → 列表 → 选择目标 → `exit`」的完整终端输出（脱敏），确认菜单提示符的确切字样与 `exit` 后的行为。
4. **`ssh -vvv` 脱敏日志**：重点看会话建立后是否有额外 channel 请求（`exec`、`subsystem`、`pty-req`），以及 `exit` 时服务端发的是 `exit-status`/`eof`/`close` 中的哪些、顺序如何。
5. **开启「禁用自动键入」后是否仍复现**：在该连接的「高级选项」里勾选「禁用自动键入」，重新连接——列表是否停留、是否仍被自动选择、`exit` 后是否回列表。**这是区分「自动键入」与「其它原因」最直接的一步。**
6. 若仍复现：DBX 插件日志里 `[ssh] terminal session …: channel ended by remote (…)` 与 `[ssh-trace]` 相关行（会话打开到断开前后）。
7. 是否配置过**启动命令**、**终端保活**、**自动应答规则/Quick Sudo**；是否开启过「跟随目录」（该偏好是全局持久化的，会在每个新会话打开后自动触发显式安装）。

## 9. 文件清单

- `scripts/bastion_sim.py`、`scripts/smoke_bastion.py`：模拟器与烟测（新增）。
- `backend/src/ssh/hook_gate.rs`：证据门与闸门函数、单测（新增）；`ssh.rs` 注册模块。
- `backend/src/ssh/open_session.rs`：四条隐式路径 + 显式路径各接一道闸门；保活/启动命令/探测按开关跳过。
- `backend/src/ssh/settings.rs`：auto-sudo 与触发器按开关不挂载。
- `backend/src/model.rs`、`backend/src/mcp.rs`：`disable_auto_input` 字段；`backend/src/structure_tests.rs`：行数白名单随之更新。
- `manifest.json`、`scripts/connection-forms/verify.mjs`、`docs/PROTOCOL.zh-CN.md`：表单字段、字段校验与协议说明同步。
