# FIG 补全描述中文译表（issue #263）

命令补全弹窗的描述文案来自 vendored FIG/Amazon Q 英文语料。本文档描述
「描述翻译覆盖层」的结构、键语法、覆盖率工具与术语约定。覆盖层在渲染前
按界面语言（当前仅 zh-CN）优先取译文，缺失即回退英文原文，永不影响候选
的 id/排序/Tab 行为。

## 布局

- 运行时覆盖层：`frontend/src/lib/completion/i18n/descriptionOverlay.ts`
  （`withDescriptionOverlay` 装饰器，包在 engine runner 外侧；译表经
  `import.meta.glob` 懒加载，单文件构建下各表仍是独立模块、首用才求值）。
- 译表：`frontend/src/lib/completion/i18n/zh-CN/<command>.json`，
  一命令一文件，文件名 = manifest 命令名。社区 PR 只需新增/编辑 JSON。
- 工具：`node scripts/fig_i18n.mjs stats|missing|check`（见脚本头注释）。
- 一致性门禁：`frontend/src/lib/completion/i18n/descriptionOverlay.corpus.spec.ts`
  （键漂移/失效即测试失败；与 CLI `fig_i18n check` 同一套实现）。

## 键语法

键 = 空格分隔的路径段（不含根命令），末段为子命令名或选项名；段内别名用
`|` 连接（须与语料 `name` 数组一致）。示例（git 译表）：

    "commit -m|--message": "使用给定内容作为提交信息"
    "stash push -p|--patch": "交互式选择要 stash 的补丁块"
    "--all": "显示所有…"          ← 根级选项直接写选项名

持久选项写在**定义它的节点**路径下；运行时查找会自深而浅回溯祖先节点，
故后代命令位也能命中。语料中未收录的命令/选项不必翻译（缺失回退英文）。

## 术语表（译文约定）

保持技术术语英文原词，不硬译；语句尽量简短（弹窗宽度有限）。

| 英文 | 中文 | 备注 |
|---|---|---|
| commit | 提交 | git |
| stage / index | 暂存区 | |
| worktree | 工作区 | |
| repository | 仓库 | |
| remote | 远程（仓库） | |
| branch | 分支 | |
| tag | 标签 | |
| stash | stash（贮藏） | 保留 stash 原词 |
| rebase / cherry-pick / merge | rebase / cherry-pick / 合并 | git 动词保留原词 |
| refspec / upstream | refspec / 上游 | |
| container | 容器 | docker |
| image | 镜像 | docker 镜像 ≠ git mirror |
| mirror | 镜像 | 语境区分 |
| volume | 卷 | docker |
| registry | 仓库 / registry | docker 惯用「镜像仓库」语境 |
| service / stack / swarm | service / stack / swarm | docker 编排名词保留 |
| option / flag | 选项 | |
| subcommand | 子命令 | |
| passphrase | 口令短语 | |
| token | token | |
| endpoint / socket | endpoint / socket | |
| daemon | 守护进程 / daemon | 视语句 |
| recursive | 递归 | |
| symlink | 符号链接 | |
| inode | inode | |
| pseudo-TTY / pty | 伪终端（pseudo-TTY） | |

不确定、易误译的条目**不译**（回退英文）。

## 体积

译表经懒加载并入单文件 UI（无 chunk）；当前 161 个命令、约 1 万条译文
（覆盖其描述总数的 99.9%以上）。对 `ui/index.html` 的体积增量由两部分组成：
译表本身（raw 约 +540KB / gzip 约 +140KB）与为翻译而新纳入语料的 12 个运维
spec（raw 约 +770KB / gzip 约 +156KB，见 `docs/fig-specs-size-report.md`）。
合并时（含其它改动）整体 raw 25.36MB → 26.87MB（+6.0%），gzip 6.90MB → 7.24MB
（+5.0%）。补充大量新译表时先跑 `scripts/fig_i18n.mjs stats` 并在 PR 中给出
前后体积增量（宿主 UI 是自包含 srcdoc，体积敏感）。

## 语料裁剪说明

allowlist（≤5MB 预算）之外未入包的命令（kubectl、systemctl、tar、apt、
yum、pip、rsync、docker-compose 等）无英文描述可覆盖，故无译表；扩充
入包需走 `scripts/sync_fig_specs.mjs` 的预算裁剪流程（见
docs/fig-specs-size-report.md），不属于译表工作。
