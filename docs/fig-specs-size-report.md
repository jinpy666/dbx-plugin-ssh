# FIG 语料体积报告（Lane C'，批次 1 交付）

> 快照：specs `withfig/autocomplete@aef52acf` / parser
> `aws/amazon-q-developer-cli@5c621df6`（见
> `frontend/vendor/fig-specs/snapshot.json` 双 pin）。产物由
> `scripts/sync_fig_specs.mjs` 生成，全量数据以 snapshot.json 为准。

## 结论（供批次 2 决策 D2'）

- 全量语料编译产物 **86.76 MB / 1467 specs**，远超契约预算初值 5 MB；
  以当前单文件 UI 约束（D2'：spec bundled、不引入 chunk）**全量 bundled
  不可行**。
- 批次 1 交付按确定性 allowlist 入包：**724 specs / 4.99 MB**（≤ 5 MB 总量
  预算），覆盖全部 MOST_USED_SPECS（git/docker/ssh/kubectl/npm/aws…）。
- app 实测：`pnpm build` 单文件 `ui/index.html` = **4.2 MB**（语料 minify 后
  约 3 MB + 现有应用），构建/加载无异常。
- 非入包 spec 的编译产物不落库（build/ 只提交 allowlist 命中的文件），
  其体积记录在 snapshot.json `sizes`，需要时重跑 `fig:sync` 即可复现。

## 预算（snapshot.budget；verify/CLI 可覆写）

| 项 | 值 | 说明 |
|---|---|---|
| 语料总量 | 5 MB（契约初值，未调） | 入包 allowlist 实际 4.99 MB |
| 单 spec | **500 KB（由细则初值 300 KB 上调）** | 首测：git spec bundled 409 KB、aws 391 KB——300 KB 会把最常用命令裁掉；见 snapshot.json budget.source |

## 裁剪规则（确定性，同 pin 幂等）

1. 优先级 1：parser 常量 `MOST_USED_SPECS`（单一来源：vendored
   `packages/autocomplete-parser/src/constants.ts`）；
2. 优先级 2：其余 spec 按体积**升序**贪心填充（单位字节覆盖最多命令）；
3. 约束：单 spec ≤ 500 KB 且累计 ≤ 5 MB。

## 全量体积分布（编译产物，降序 Top 15；全表见 snapshot.sizes）

| spec | 体积 | 状态 |
|---|---|---|
| gcloud/compute | 4781 KB | 裁（超单 spec 上限） |
| az/2.53.0/network | 2126 KB | 裁 |
| aws/ec2 | 1616 KB | 裁 |
| aws/sagemaker | 889 KB | 裁 |
| az/2.53.0/storage | 856 KB | 裁 |
| aws/rds | 848 KB | 裁 |
| aws/connect | 666 KB | 裁 |
| az/2.53.0/iot | 659 KB | 裁 |
| aws/s3api | 643 KB | 裁 |
| gcloud/dataproc | 596 KB | 裁 |
| gcloud/container | 596 KB | 裁 |
| aws/iot | 565 KB | 裁 |
| mongocli | 525 KB | 裁 |
| az/2.53.0/sql | 511 KB | 裁 |
| aws/iam | 506 KB | 裁 |

- 超单 spec 上限（>500 KB）共 **16 个**，全部为 aws/gcloud/az 的深层子命令
  spec——即使单独放宽总量也拿不进 5 MB 预算，Top-N 决策可直接跳过；
- 这些 spec 的父命令（aws/gcloud/az 根 spec）已入包，根级子命令表仍可补全，
  仅"进入对应子命令后的下一级"降级 pass-through。

## 裁剪建议序（若批次 2 需进一步压缩，按体积降序剔除）

按 `snapshot.sizes` 降序逐个剔除直至回到目标预算，即 verify 输出的
`trimOrder`；首位依次为：git(409KB)→aws(391KB)→kubectl→az→gcloud→flutter→
docker→pnpm→curl→npx…（git/aws 体积大但属 MOST_USED，建议保留并优先压
budget 之外的按需通道，即批次 2 的按需 spec 分发，而非静态 bundled）。

## skipped（编译失败清单，共 6 个）

| spec | 原因 |
|---|---|
| copilot / pre-commit / serverless / sls | 外部依赖 `yaml` 未 vendored |
| deno / rush | 外部依赖 `strip-json-comments` 未 vendored |

均为数据转换类第三方库（spec 在模块顶层解析 YAML/JSON 字面量），与补全
语义无关；如批次 2 需要这 6 个 spec，再评估按 vendor 依赖闭包补入
（fig:sync 的 `NPM_PACKAGES` 列表），当前不引入。

## 其他

- vendor 产物 `fig:sync` 全目录（845 文件）同 pin 二次运行哈希一致（幂等）；
  snapshot `generatedAt` 取 parser pin 的提交时间而非运行时刻。
- 语料中 6 个 versioned spec（az/fig/heroku/shopify/infracost/@usermn/sdc）
  经 `@fig/autocomplete-helpers` 编译入包；其中 default export 为函数者
  （az/fig 等 6 个）由 `figCompletionSource.prewarm()` 异步解析，未完成前
  该命令名按 pass-through 降级。

## 运维优先名单与预算变更（issue #263 A 路）

> 契约性改动（allowlist/体积预算），供 integrator 裁决。

**背景**：体积贪心（升序）把常用运维命令 kubectl/systemctl/tmux/tar/apt/docker-compose/
rsync/go/pip 等（单个 20–190KB）裁在 cutoff（≈18.7KB 之外且 5MB 用尽）之外，
中文描述覆盖层（docs/FIG_DESC_I18N.zh-CN.md）对它们无物可译。上游
withfig/autocomplete master 即 pin `aef52acf`（无新提交），parser 上游已删，故无升级
可做，只能调整入包名单。

**机制**（`scripts/sync_fig_specs.mjs`）：入包优先级 = MOST_USED_SPECS →
`OPS_PRIORITY_SPECS`（插件自有，顺序即入包顺序）→ 体积升序贪心。运维名单走**单列预留**
（`opsReserveBytes` 560KiB），不挤占通用预算（`generalBytes` 5040KiB），总量硬上限
`totalBytes` = 5600KiB ≈ 5.47MB。pip3 上游仅是 `{ ...pip, name: "pip3" }`，编译时会把
194KB 的 pip 再内联一遍（258KB）；入包改写为 71B 的包装模块 `build/pip3.js`
（`snapshot.aliasWrappers`），不重复体积。

**纳入（12 项，合计 555.4KiB）**：kubectl 105.7KB、pip 193.7KB（+pip3 包装 71B）、tmux 42.0KB、
systemctl 41.4KB、tar 37.2KB、apt 29.9KB、python3 26.6KB、ansible-playbook 27.3KB、
docker-compose 23.0KB、rsync 21.7KB、go 20.3KB。

**未纳入及理由**：cargo（191KB，828 条描述里绝大多数是 crates 相关子命令，服务器侧使用率
低，增量体积与价值不成比例）；helm 67KB / pnpm 40KB / gh 96KB / less 27KB 另议（可后续并入
名单，只需追加名字并上调 `OPS_RESERVE_BYTES`）；yum / journalctl / awk / ufw / iptables /
redis-cli / ss / ip / netstat 上游无 spec，无法纳入。

**预算折算**：region 路径规范化（见下）使每个 spec 平均少约 100B（全量约 -74KB）；为保持原
724 个 spec 集合不变，通用预算按规范化后实际体积从 5120KiB 折算为 5040KiB（原集合合计
5037.4KiB，下一个候选 18.7KB 放不下）。

**可复现性修复**：编译产物里的 `//#region <路径>` 注释含临时目录绝对路径与相对深度，跨机器/临时
目录重跑会让全部 build/*.js 与 snapshot.sizes 出 diff（本次为此一次性规范化为
`//#region fig-autocomplete/src/<name>.ts`，已入包的 724 个 build 文件仅该行变化）。另：
`parser.js` 的 window 守卫本地补丁此前是手改，重跑 sync 会被还原，现由 `patchParserBundle`
机械重放（锚点缺失即失败）；并发编译的 outDir 竞态（父 spec `aws`/`az`/`gcloud` 的 emptyOutDir 会清掉并发构建的子 spec 产物，
表现为 aws/acm* 等偶发 ENOENT、snapshot.sizes/skipped 抖动）已按「/ → __」展平 outDir 根治，并保留 ≤2 次重试兜底。
实测：默认 TMPDIR 连续多次运行、三个不同 TMPDIR 冷启动运行，vendor 目录 diff 均为空。

