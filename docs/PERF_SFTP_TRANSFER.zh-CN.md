# SFTP 传输吞吐：根因、改动与实测（2026-11）

> 分支 `codex/ssh/sftp-throughput`，基线 `053cc382`。相关 issue：#237（内网 3.5 GB 包慢、腾讯云上传卡住）、
> #284（覆盖上传慢）、#305（几 KB 文件「一直卡着没动静」）、#329（「SFTP 下载分块等待超时」）。
> 所有数字都做了 SHA-256 双端校验；测量环境见每一节的说明。

## 1. 先量，再改

历史文档里的「上传 spool 633–1078 MB/s、下载 113–118 MB/s」全部来自 Python 驱动
（`scripts/perf_baseline_test.py`，本机回环）。真实链路从未量过，而用户的抱怨都在真实链路上。
本轮加了两个工具：

- `scripts/latency_proxy.py`：给本机 sshd 加单向延迟 / 带宽上限（无需 tc netem，macOS 可用）；
- `scripts/e2e_transfer_live.mjs`：**真实工作台**（vite 开发包，无头 Chrome）+ **真实 sidecar** + 真实 sshd，
  桥扮演宿主（可选给每条消息加延迟，模拟宿主 IPC），用 DevTools 协议操作真实的传输 UI。

延迟代理下的基线（`perf_baseline_test.py`，50 MiB）：

| 链路 | 下载 | 说明 |
| --- | --- | --- |
| 本机回环 | 9–17 MB/s | 不稳定 |
| RTT 50 ms | **0.6 MB/s（82 s）** | 用户说的「几十 M 的文件一直下不下来」 |

代理统计的字节数给出了根因：**8 MiB 的下载从服务器拉回了 194 MiB**。

## 2. 根因与改动

| # | 根因 | 改动 | 证据 |
| --- | --- | --- | --- |
| 1 | 下载逐片 `seek`：russh-sftp 的 `File::seek` 作废读预取队列，在途大读的回包仍占通道；预取未完成时前台又重读一遍 | 顺序读不 seek、每片读满；预取任务持锁到落槽 | 过读 ~20× → 0；50 MiB@50 ms RTT 82 s → 0.8 s |
| 2 | 单通道下载吞吐 ≈ 通道窗口 / RTT（OpenSSH 2 MiB） | 并行车道：最多 4 条额外 SFTP 通道**按片条带化**读取 | RTT 50 / 100 ms：18.6 / 9.6 → 68 / 35 MB/s |
| 3 | 「每条车道读一整段」在限速链路上慢 2 s 再跳 16 MiB（每条车道是独立 `sftp-server` 进程，平分带宽） | 片队列按文件顺序领取；片长 32 KiB 起放大；消费者只等「本片到齐」 | 8 MB/s 链路首字节 2.28 s → 0.12 s |
| 4 | 本机落盘的下载仍把每个字节经 webview 拖一遍再丢掉，每片一次 RPC；慢链路触发工作台的分块超时 | **自主下载**：sidecar 自驱分块循环并收尾，字节不过桥；新增 `sftp/transfer/pause` | E2E：`next` 258 次 → 0，回传帧 258 → 0 |
| 5 | 上传推送是单通道，受服务端授予的窗口限制 | 多通道并行推送（4 条） | 50 ms RTT：26 → 59 MB/s；100 ms：15.7 → 46.7 |
| 6 | 上传「暂存完才开始推送」，两段相加 | 边收边推 | 200 MiB@50 ms：总耗时 4.6 → 2.6 s |
| 7 | 前端逐片停等 ack；读侧每片一次 `fileTransfer.read`（base64）且读完才发 | 8 片在途窗口（W07 起分块 1 MiB，窗口改为 3 片 × 1 MiB ≈ 3 MiB 在途）；1 MiB 块读侧流水线（单个读在途，读块因子 1） | 见 §3 |
| 8 | 目录列表的符号链接探测逐个等待 | 探测成批并发（高层 64 个一批；latin-1 `stat_many`） | 200 链接@100 ms：21.4 s → 1.04 s |

### 两处撤回

- **SSH 通道窗口 8 MiB → 保持 2 MiB**。第一版把接收窗口调到 8 MiB（50 ms RTT 下载 18 → 67 MB/s），但
  russh 没有按通道设窗口的接口，终端通道同样被放大：限速 1 MB/s 的链路上 `yes` 洪泛后按 Ctrl-C，
  下一条输出从 1.95 s 推迟到 9.8 s（正是 #302 的症状）。吞吐改由并行车道提供。
- **多流预读窗口默认关闭**。对 ≥256 MiB 的文件实测 300 MiB@50 ms RTT 只有 18 MB/s 且过读 4×；
  关掉后单句柄顺序读 72 MB/s。偏好项保留，显式设阈值才启用。

## 3. 真实工作台 + 真实 sidecar（`e2e_transfer_live.mjs`）

同一套 E2E，基线（`053cc382`）与本分支对照，64 MiB，桥给每条消息加固定延迟：

| 每条消息延迟 | 上传暂存段：基线 → 本分支 | 上传推送段 | 下载：基线 → 本分支 |
| --- | --- | --- | --- |
| 0 ms | 0.96 s（256 次读）→ 0.65 s（65 次读） | 0.25 s → 0.03 s | 3.92 s → 0.12 s |
| 2 ms | 2.66 s → 1.11 s | 0.27 s → 0.02 s | 3.99 s → 0.12 s |
| 5 ms | 5.37 s → 1.93 s | 0.23 s → 0.02 s | 3.96 s → 0.11 s |

E2E 同时断言：上传 / 下载 / 暂停恢复 / 取消四个场景逐字节一致；自主下载零 `next`、零回传帧；
同一时刻只有一个 `fileTransfer.read` 在途；页面零异常、零 console 错误。

**这不是真实宿主的数字。** 宿主桥的真实每条消息开销仍然未知；E2E 证明的是结构性差异
（往返次数、过桥字节数），以及前端改动在真实 sidecar 协议上工作正常。真实宿主上的复测步骤：
安装到 DBX 后在「设置 → 诊断」看 sidecar 日志里的 `pushing over N lane(s)`，并对比系统 `scp` 的耗时。

## 4. 复现

```bash
docker start dbx-ssh-test            # linuxserver/openssh-server，127.0.0.1:2222
export DBX_PLUGIN_SIDECAR=backend/target/release/dbx-plugin-ssh
python3 scripts/latency_proxy.py --listen 2223 --delay-ms 25 &     # RTT ≈ 50 ms
python3 scripts/sftp_throughput_bench.py --port 2223 --mb 200      # 吞吐 + 代理字节数
python3 scripts/smoke_download_lanes.py                            # 续传/取消/交错/远端变短
python3 scripts/smoke_autonomous_download.py --port 2228 --rate-mbps 8   # 需限速代理
python3 scripts/smoke_upload_early_push.py
python3 scripts/smoke_lane_budget.py
python3 scripts/smoke_list_symlinks.py --port 2325 --time --encoding latin-1
node scripts/e2e_transfer_live.mjs --mb 64 --ipc-delay-ms 2          # 无头 Chrome
```

## 5. 已知边界

- 车道依赖服务器允许多开 SFTP 通道（`MaxSessions`）；开不出就少用几条，退回单通道。
- 慢链路上排在队尾的车道请求要等其它车道的在途数据传完；请求超时放宽到 600 s，改由「整板 120 s
  无任何进展」判定降级。服务器真停摆时，最长约 3 分钟后才由单句柄路径的超时浮出错误。
- 自主下载只对本机落盘生效；浏览器模式与跨会话中继仍是分块驱动。
- latin-1 车道的上传与压缩 / lzpack / sudo / 续传上传不走边收边推（它们的 finish 需要完整 spool）。
- E2E 观察到一个与本分支无关的现象：工作台「启动中」时点击工具栏按钮，连接不会继续建立。
  未处理，值得单独立项。

## 6. 第二轮：目录下载与小文件（分支 `codex/ssh/sftp-speed`，基线 `43102069`）

第一轮之后单个大文件已经接近链路上限（本机回环 ~390 MB/s、50 ms RTT ~70–80 MB/s，本轮复测无回退）。
issue #305（几 KB 文件「一直卡着」）与 #329/#237 的剩余抱怨集中在**目录**与**大量小文件**上。
测量环境：本机一次性 sshd（仅 localhost、临时 ed25519 密钥，`SetEnv COPYFILE_DISABLE=1`）+ `latency_proxy.py`
（单向 25 ms，RTT ≈ 50 ms）；Linux 对照用一次性 `linuxserver/openssh-server` 容器（密钥认证）。所有数字都做了
逐文件 SHA-256 校验（`verified=True`）。**仍是 Python 驱动 + 真实 sidecar，不是真实宿主。**

### 6.1 仍然存在的瓶颈与证据

| # | 现象 | 根因 | 改动 |
| --- | --- | --- | --- |
| 1 | 目录下载里的大文件 2.3 MB/s（50 ms RTT；单文件下载同链路 70 MB/s） | 树下载的逐片循环**每 256 KiB 重新 `open` + `read` + `close`（3 个往返）**，不流水线、不条带化 | 自主树下载改由 `ssh/tree_parallel.rs` 驱动：最多 4 条额外 SFTP 通道（占车道许可）上各 4 个文件工作线程，读侧滑动窗口，≥ 8 MiB 文件跨通道条带化，`close` 不等待 |
| 2 | 2000 个小文件目录下载 260 s（8 个/s） | 文件间完全串行，每个文件 2–3 个往返；高层客户端 `open` 还要排队等会话互斥锁 | 同上：16 个文件在途，走各自通道的裸包客户端（无共享锁） |
| 3 | 树扫描本身要 24 s（100 个目录 @50 ms） | 逐目录 `read_dir`（open + readdir…+ close ≈ 4 个往返）严格串行 | 按层并发列目录（每批 16 个，持一次会话守卫，结果仍按串行 BFS 顺序消费） |
| 4 | 小文件上传并发开到 8 也只有 4 个/s（并发 3 → 4.1 个/s，串行 3.1 个/s） | `Arc<Mutex<SftpSession>>`：`create`、尺寸校验 `stat`、提交的 `stat`+`rename` 都在守卫内等往返，所有并发上传与目录列表彼此排队 | 新增 `shared_sftp::SharedSftp`：`SftpSession` 全部是 `&self` 方法、库按请求 id 复用，去掉无意义的互斥。**老旧服务器兼容模式仍保留闸门**（与旧行为逐字等价） |
| 5 | 压缩树（`compression=gzip`，目录总量大时自动触发）下载后本地出现 `name (1).ext` 副本，磁盘与耗时翻倍 | 解包进 staging 根后，逐片回放又把同一路径开 `.part` 再写一遍，改名撞名让位成 ` (1)` | 压缩树回放只记进度，不再落盘（`finish_tree_file`）；Linux 容器与 macOS 服务端均复现并验证修复 |
| 6 | 文件夹上传（<200 个文件的逐文件车道）逐目录串行 `createDirectory` | 前端 `for … await mkdir` | `groupDirectoriesByDepth`：同层并发（≤8/批），父层先于子层 |

### 6.2 前后对照（同一台机器、同一代理，RTT ≈ 50 ms 除非注明）

| 场景 | 优化前 | 优化后 |
| --- | --- | --- |
| 目录下载 2000 × 4 KiB 文件，100 个目录（总耗时 / 其中扫描） | 260.0 s / 23.9 s | **16.1 s / 2.0 s**（16×） |
| 目录下载 200 × 4 KiB 文件（20 目录） | 26.6 s / 4.7 s | **2.7 s / 0.9 s**（~10×） |
| 目录下载含 1 个 100 MiB 文件（`transfer_compress_mode=off`） | 44.2 s（2.3 MB/s） | **2.2 s（~65 MB/s 传输段）**（~20×） |
| 同上，本机回环 400 MiB 文件 + 4 小文件 | 1.45 s | 1.05 s |
| 目录下载 2000 × 4 KiB，本机回环 | 11.95 s | 6.56 s |
| 小文件上传 60–80 个 × 4 KiB，并发 3（工作台默认） | 4.1 个/s | **7.2 个/s** |
| 小文件上传 80 个，并发 8（`transfer_max_active=8`） | 4.2 个/s（并发无收益） | **15.4 个/s** |
| 压缩树下载（100 MiB，Linux 容器） | 产生 `(1)` 重复副本，校验失败 | 校验通过 |
| 单个 200 MiB 文件上传 / 下载（回环；50 ms） | 302 / 389 MB/s；79 / 69 MB/s | 326 / 388 MB/s；82 / 70 MB/s（噪声内，无回退） |

### 6.3 复现

```bash
# 一次性 sshd：密钥认证，只监听 127.0.0.1:2431（脚本参数见 scripts/sftp_tree_bench.py 头注释）
python3 scripts/latency_proxy.py --listen 2432 --target-port 2431 --delay-ms 25 &
export DBX_PLUGIN_SIDECAR=$PWD/.target/release/dbx-plugin-ssh
python3 scripts/sftp_tree_bench.py --port 2432 --key <临时私钥> --user $USER --phase tree-download --files 2000 --dirs 100
python3 scripts/sftp_tree_bench.py --port 2432 --key <临时私钥> --user $USER --phase tree-download --files 4 --big-mb 100 --pref transfer_compress_mode=off
python3 scripts/sftp_tree_bench.py --port 2432 --key <临时私钥> --user $USER --phase upload-files --upload-files 80 --concurrency 8 --pref transfer_max_active=8
python3 scripts/smoke_tree_parallel.py --port 2431 --key <临时私钥>            # 正确性：镜像/空文件/空目录/unicode/权限失败
python3 scripts/smoke_tree_parallel.py --port <限速代理> --key <临时私钥> --slow   # 另含取消清理、暂停/恢复
```

### 6.4 未覆盖 / 已知边界

- 并行树下载只对**自主、普通（非 gzip 暂存）、非 latin-1、未限速**的树生效；拿不到车道许可（并发传输占满、
  服务器 `MaxSessions` 太小）时回退旧的逐片循环（仍是参考实现）。
- 单文件上传仍是每文件 ~6 个往返（create、write、close、尺寸校验、`stat`、`rename`）；尺寸校验是防「服务器丢写」
  的安全网，本轮未动。
- ≥ 200 个文件的目录上传走 tar 整包车道（一次上传 + 一条远端 `tar`），本轮未重测。
- 真实宿主的 IPC 开销仍未测量。

## 7. 第三轮：单文件上传与 tar 整包车道（分支 `codex/ssh/upload-small`，基线 `a5607a5d`）

§6.4 点名的两项遗留——「单文件上传 ~6 个往返」与「tar 整包车道未重测」——本轮闭环。
测量环境同 §6（本地一次性 sshd + `latency_proxy.py`，RTT ≈ 50 ms；Python 驱动真实 sidecar），
逐文件 SHA-256 全部 `verified=True`。工具：`scripts/sftp_small_upload_bench.py`（单文件/批次打点）、
`scripts/smoke_folder_archive.py`（tar 车道正确性）。

### 7.1 单文件上传：~6–7.5 往返 → 4.2–4.3 往返（新建/覆盖同价）

改动前的单文件（≤8 MiB 单车道）往返构成：`create`(1) → 写片(1) → `flush`=排空写回执+FSYNC(2) →
路径 STAT 尺寸校验(1) → 甩手 CLOSE(0，**写回执与 CLOSE 状态被丢弃**) → 提交：STAT(target)(1) →
SETSTAT∥RENAME-aside(1) → RENAME(1)，合计新建 6.4、覆盖 7.5 RTT。三处收减：

| 改动 | 语义 |
| --- | --- |
| `finish_sole_lane`（单车道收尾） | FSYNC/FSTAT/可选 FSETSTAT 一批发出（SFTP 服务端按通道内顺序执行，FSTAT 必见全部写入），CLOSE 改为 await：2 个往返，且**每次写回执、FSYNC、尺寸全部仍被校验**（尺寸改由写同一句柄的 FSTAT，强于原路径 STAT） |
| `create ∥ STAT(target)` 目标探测（`push_spool` 的 `probe_target`） | 提交要用的目标属性与 create 同一往返取回，提交时免单独 STAT。陈旧探测的安全性由下一行兜底 |
| 投机提交（`commit_remote_file_probed`） | `SETSTAT ∥ RENAME(target→backup，恒发) ∥ RENAME(temp→target)` 单往返。目标存在则**先挪 backup 再落位**（绝不无条件覆盖）；推送中出现的第三方文件被挪进 `.backup` 且**保留不删**；SETSTAT/最终 RENAME 失败照旧回滚、删暂存、原文不动（#37）；未探测路径为 STAT∥aside + SETSTAT∥final 两往返 |

实测（50 ms RTT，中位数）：新建 264 ms（5.3 RTT）→ **213 ms（4.3）**；覆盖 372 ms（7.5）→
**212 ms（4.2）**；0 B/1 KiB/64 KiB/1 MiB 全部一致（1 MiB 的纯传输时间已含在内）。
多车道大文件推送收尾未动（flush + 路径 STAT），但提交序列同样省 1 个往返。

**评审点名（数据完整性）**：①旧路径丢弃写回执是本轮修复的缺陷，不是新引入的风险；②探测陈旧只可能
错置 SETSTAT 的 mode 位，不会覆盖未见内容（aside 结果在提交时重推导「目标是否存在」）；③
「推送前存在、提交时已消失」的目标：aside 失败 NO_SUCH_FILE → 纯 rename 落位，与原行为一致。

### 7.2 批次自适应并发：评估结论 = 不改代码，尊重用户上限

120 × 4 KiB @50 ms RTT：并发 1 = 4.3 个/s，并发 3（默认）= **10.7 个/s**（§6 基线 8.0），
并发 8（`transfer_max_active=8`）= 20.5 个/s；本机回环并发 3 ≈ 并发 8（~55 个/s，饱和）。
批次并发已是 `min(transfer_concurrency, transfer_max_active)`——两个都是用户设置，
**上限内已取到最大，没有可以悄悄放宽的空间**；要更快只能由用户在高 RTT 链路上同时调高两个偏好
（设置面板已可配）。单文件往返消减对全部并发档位生效（并发 3：8.0 → 10.7 个/s）。

### 7.3 tar 整包车道重测：阈值 200 维持

203 文件（200×~1 KiB + unicode 名 + 空文件 + 1 MiB + GNU LongLink 长名）打成 1.4 MiB tar：
50 ms RTT 下上传 0.22 s + 远端解包 0.26 s = **0.48 s**；逐文件车道同规模 ≈ 19 s（10.7 个/s），
40×。正确性（`smoke_folder_archive.py` 11 项全过）：逐文件 SHA-256、unicode/长名/空文件、
符号链接成员透传、`../` 与绝对路径成员拒绝（解包前拦截）、坏档（全零）拒绝、覆盖语义
（overwrite=true 幂等；不带 overwrite 报 already contains）、只读目标目录失败上抛、
推送中取消清干净远端 `.dbx-upload-*` 暂存（取消/暂停：`sftp/transfer/pause` 仅下载车道，上传无暂停）。
**空目录**：`webkitdirectory` 的 FileList 不携带空目录，tar/逐文件两条车道都无法表达（平台输入边界，
登记为已知限制，非本轮回归）。tar 车道 mode 统一 0644/uid=gid=0 依旧（前端写 tar 头既有边界）。

### 7.4 复现

```bash
# 一次性 sshd（127.0.0.1:2441，密钥认证）+ 代理（RTT ≈ 50 ms）
python3 scripts/latency_proxy.py --listen 2442 --target-port 2441 --delay-ms 25 &
export DBX_PLUGIN_SIDECAR=$PWD/.target/release/dbx-plugin-ssh
python3 scripts/sftp_small_upload_bench.py --port 2442 --rtt-ms 50 --key <临时私钥> --overwrite
python3 scripts/sftp_small_upload_bench.py --port 2442 --rtt-ms 50 --key <临时私钥> --phase batch --batch-files 120 --concurrency 1,3,8 --pref transfer_max_active=8
python3 scripts/smoke_folder_archive.py --port 2442 --rtt-ms 50 --key <临时私钥>
```

### 7.5 未覆盖 / 已知边界

- 真实宿主 IPC 每条消息开销仍未测量（沿 §3 的结论）。
- 多车道大文件的收尾仍是 flush + 路径 STAT：评估结论见 §8.5（不做）。
- `sftp/extract` 的固定 120 s 总时长超时：已在 §8 改为「无进展」判停并压测（1.5/3 GiB、gzip、慢盘、取消、断网）。

## 8. 第四轮：tar 整包车道的远端解包健壮性（分支 `codex/ssh/tar-lane-robust`，基线 `b29e5159`）

§7.5 留下的风险：`sftp/extract` 是「一次 exec + 固定 120 s 总时长」，没压测过大归档。本轮先复现，再改。
环境：一次性 Alpine 容器（GNU tar 1.35 / BusyBox tar 1.36.1 / 删掉 tar 的变体；sshd 仅 127.0.0.1，
临时 ed25519 密钥，含 sudo）+ 本机 macOS sshd（bsdtar、无 /proc）+ `latency_proxy.py`（RTT ≈ 50 ms）；
Python 驱动真实 release sidecar（`scripts/smoke_tar_lane_robust.py`），全部逐文件 SHA-256 校验。

### 8.1 问题与证据（基线 sidecar，同一脚本）

「慢盘」用 `pv -L` 节流 tar 的读取速度模拟（仍在前进，只是慢）：96 MiB 归档 @ 0.7 MiB/s ≈ 137 s。

| | 基线 `b29e5159` | 本轮 |
| --- | --- | --- |
| 解包 137 s 的归档 | **120.0 s 报错** `Timed out waiting for the remote command to finish…`；**远端 tar 继续写**（失败后 6 s 目标目录 84140 → 88412 KiB），用户看到失败而文件在悄悄增长，重试会叠起第二个 tar | **141.0 s 完成**，SHA-256 一致，无残留 |
| 大归档进度 | 无（用户看到的只是「卡住」） | 每 ~2 s 一条 `sftp/extract/progress`（已读归档字节/总字节），传输面板卡片 + 取消按钮 |
| 取消 | 无取消句柄；超时只关 channel（无 PTY 时远端进程不受信号） | `ssh/exec/cancel {execId}`，远端 ≤ ~4 s 内杀 tar、清暂存 |
| 越界成员校验 | 列档输出被 exec 的 16 MiB 上限截断，截断点之后的越界成员漏检 | 流式逐行校验，失败关闭 |
| 退出码 | 被信号杀死时通道无退出码，`unwrap_or(0)` 当成功 | 成败只认脚本自己的 `X <code>` 行 |

### 8.2 改动（`backend/src/sftp_extract.rs`、`sftp_tar_job.rs`、`exec.rs` 的 `ExecWatch`）

1. **心跳 + 无进展判停**：远端静态 POSIX sh 监工脚本每 ~2 s 报归档读位置（脚本自己开 fd 3，tar/gzip 共享同一
   open file description，读 `/proc/<pid>/fdinfo/3`；`.tar.gz` 同样准确）。`stallTimeoutSecs`（缺省 120 s，
   5–3600）内位置不前进才判停——**总时长不设上限**。无 /proc（macOS/BSD）退化为总预算
   `300 s + 归档/2 MiB·s⁻¹`（封顶 4 h）。心跳消失 60 s 由 exec 空闲超时兜底。
2. **暂存进位 + 自清理**：顶层条目都不存在时解到 `<dest>/.dbx-extract-<id>` 再 `mv` 进位；失败/取消/判停/管道断开
   时脚本自己杀 tar（TERM+CONT，兜底 KILL）并清暂存/临时目录。已有同名条目（合并覆盖）或顶层条目 > 32 个
   （逐条 `mv` 太慢）时直接解包，失败残留由「归档保留 + 幂等重解」兜底（文案明说）。
3. **上传前探测** `sftp/extract/probe`：远端用与真实作业同样的 `-f - -C --` 形态完整走一遍建档/列档/解包，
   并查剩余空间（要求 ≥ 2×归档 + 32 MiB）；无 tar / 自检失败 / 空间不足 / 探测本身失败 → 前端**无声**回退逐文件
   车道（一条提示，不报错、不先传几个 GB 才发现解不了）。
4. 前端：进度卡片 + 取消；取消则删归档，其它失败保留归档（报错写明路径，重试幂等）；右键「解压」同样受益。

### 8.3 验证（`smoke_tar_lane_robust.py`，全部 PASS）

| 场景 | 目标 | 结果 |
| --- | --- | --- |
| probe / roundtrip / merge / safety | GNU、BusyBox、macOS | 全过。BusyBox 自己把 `../x` 洗成 `x` 再解（我们的列档校验看到的已是洗过的名字），实测没有任何文件逃出目标 |
| 无 tar | 删 tar 的容器 | `supported=false, tar=false`；直接 extract 报 `exited with status 127`，无崩溃、无残留 |
| 3.0 GiB 归档（232 文件） | GNU，RTT 50 ms，tar 读速节流 100 MB/s | 上传 94.4 s；解包 31.3 s，15 条心跳，SHA-256 全一致，无残留 |
| 1.5 GiB 归档（不节流） | GNU / macOS | 上传 45.0 s / 40.2 s；解包 1.7 s / 1.6 s |
| 慢但在前进 | GNU、BusyBox | 49 MiB @ 2 MiB/s，判停阈值 10 s：总 24.5 s / 24.4 s **不超时**（总时长 ≈ 2.4×阈值） |
| 卡死（SIGSTOP tar） | GNU、BusyBox | 阈值 10 s：冻结后 12.8–12.9 s 判停；tar 被杀、暂存/临时目录清除、目标无半个文件夹、归档保留；**重试成功** |
| 取消 | GNU、BusyBox、macOS(盲模式) | tar 被杀、暂存清除、归档保留；合并(direct)模式下既有文件原样 |
| gzip 归档（615 MiB） | GNU | 位置进度穿过 gzip 子进程正确（列档、解包各一遍，进度按阶段从 0 起）；取消后 tar 与 gzip 都不残留 |
| sudo（管道 + PTY 两种模式） | GNU | 解包/取消/判停全过；文件属主 root；PTY 下心跳照常穿过 sudo 编排 |
| 断网（杀代理） | GNU | 客户端立即报 `interrupted`；远端自行清理（tar 无、暂存无）；重连后重试解包与 SHA-256 全一致 |
| 黑洞（TCP 在、无数据） | GNU | 客户端 60 s 后放弃（心跳失联）；远端因管道仍开着**后台跑完**（完整、无暂存）；重试走 direct 幂等 |

小归档快路径的代价（203–206 文件、50 ms RTT，同机同脚本）：基线解包 0.24–0.30 s → 本轮 0.30–0.40 s
（+0.06–0.12 s：每阶段监工脚本启动 ≈ 30 ms，容器内实测）；整条车道 0.48 s → ~0.6 s，仍比逐文件（≈19 s）快 ~30×，
阈值 200 不变。

### 8.4 取消 / 暂停 / 断网语义（登记）

- **取消**：解包中取消（`ssh/exec/cancel`）→ 远端 tar 被杀、暂存清除；取消落在列档与解包两段之间的毫秒空档会
  丢失（作业随后正常完成，前端按成功处理）。推送中取消清暂存沿用上一批结论。
- **暂停**：不支持。上传暂停本就只有下载车道有；tar 不能安全挂起（SIGSTOP 会让心跳位置冻结并被判停）。
- **断网/重连**：客户端侧作业随连接结束；远端在服务器察觉断开后数秒内自行停止并清理，若服务器尚不知道（黑洞）
  则在后台跑完。**不能从中途续传解包**（tar 无法从中间继续），重试从头解——归档已在远端，只重付解包耗时、不重传；
  归档上传本身的断点续传是既有机制（本轮未改）。
- **无进展 ≠ 失败的反例**：NFS 目标上 close 的 flush 若 > 120 s 才返回，位置已读满但仍会被判停——可调大 `stallTimeoutSecs`。

### 8.5 评估后不做的项

- **多车道大文件收尾流水线化**：多车道收尾 = 各车道 flush(2 RTT，并行) + 路径 STAT(1) + 提交(1)。STAT 必须在
  **所有**车道写回执之后才有意义（各车道是独立 sftp 子系统，彼此不保序），所以只能与提交的首个 RENAME 重叠，
  最多省 **1 RTT（RTT 50 ms 时 50 ms）**——占 ≥ 32 MiB 文件传输的 ≤ ~10%（32 MiB @ 75 MB/s），GB 级 < 0.4%。
  代价是「尺寸校验通过之前绝不碰用户目标」这条完整性不变量被削弱（要先把目标挪进 backup 再回滚），且改动不小
  → **不做**。
- **按大小/时间设回退阈值**：超时已与大小解耦（无进展判据），不再需要「超过 X GB 回退逐文件」的时间理由；
  空间不足与无 tar 由探测回退。`MAX_TRANSFER_SIZE`（16 GiB）整包上限不变。
- **gzip 归档的单遍**：列档（越界校验）必须先于解包，gzip 因此解压两遍；保留校验优先于省一遍。

### 8.6 复现

```bash
# 容器：alpine + openssh-server (+ tar / sudo / pv)；本文数据用的 Dockerfile 见 smoke 脚本头注释的做法
export DBX_PLUGIN_SIDECAR=$PWD/.target/release/dbx-plugin-ssh
python3 scripts/smoke_tar_lane_robust.py --key <临时私钥> \
  --target gnu:2461:<container> --proxy-port 2471 --rtt-ms 50 \
  --cases probe,roundtrip,merge,safety,slow,stall,cancel,gz,netcut,blackhole,sudo,big --big-gib 3
python3 scripts/smoke_tar_lane_robust.py --key <临时私钥> --target busybox:2462:<container> --cases probe,roundtrip,merge,safety,slow,stall,cancel
python3 scripts/smoke_tar_lane_robust.py --key <临时私钥> --user $USER --target local:2465:local --cases probe,roundtrip,merge,safety,cancel,big
```

