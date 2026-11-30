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
| 7 | 前端逐片停等 ack；读侧每片一次 `fileTransfer.read`（base64）且读完才发 | 8 片在途窗口；1 MiB 块读侧流水线（单个读在途） | 见 §3 |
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
