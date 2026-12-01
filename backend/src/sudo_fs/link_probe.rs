//! sudo 车道列目录的软链目标探测（issue #330）。
//!
//! `sudo/listDir` 的条目来自 `ls -la` 文本，`l` 类型只说明是链接。这里在**同一条**
//! 远端命令里追加一个常量探测段（POSIX shell 内建判型），一次 exec / 一次 sudo
//! 认证同时拿到列表与软链目标类型；探测失败时字段缺省，退回旧行为。
//! 命令构造、记录解析与降级语义的完整说明见 `docs/PROTOCOL.zh-CN.md` 的
//! `sudo/listDir` 节。

use std::collections::HashMap;

use serde_json::{json, Value};

use super::{
    is_unsupported_option_error, parse_ls_output, shell_quote, sudo_exec, TIMEOUT_LIST_SECS,
};
use crate::model::{normalize_remote_path, SftpEntry};
use crate::ssh::SshRuntime;

/// Symlink name → probed target kind (`directory`/`file`); names without a
/// record keep `target_kind: None` (dangling, looping, over the cap, no probe).
pub(super) type LinkKinds = HashMap<String, &'static str>;

/// 单次 sudo 列目录里最多探测目标类型的软链数。超出上限的软链不探测
/// （保持链接图标，等同改动前行为）：封顶让"成千上万软链的目录"（如
/// `/usr/lib`）既不拖长列表，也不会把探测段输出撑到不合理的体积。
const SYMLINK_PROBE_MAX: usize = 1000;
/// 探测段的墙钟上限（秒），仅在远端有 `timeout` 命令时生效（GNU
/// coreutils / BusyBox；stock macOS 没有）。指向失联网络挂载（NFS stale）
/// 的软链会让 `stat` 卡死，没有上限的话整个列表要等到 [`TIMEOUT_LIST_SECS`]
/// 超时才失败；有上限时探测段被杀，已输出的记录仍保留，列表照常返回。
const SYMLINK_PROBE_TIMEOUT_SECS: u64 = 10;

/// 探测脚本（`sh -c` 的 $1=目录、$2=记录前缀 nonce、$3=数量上限）。
///
/// - 脚本是**常量**，不拼接任何调用方数据；目录/nonce/上限都以位置参数
///   传入，名字只会作为 `"$f"` 的**数据**出现，永远不会被当作代码解析。
/// - 只用 POSIX 内建（`[ -L ]`/`[ -d ]`/`[ -e ]`、`printf`、
///   `for` 通配），不会为每个条目 fork 子进程；`.[!.]* ..?* *` 覆盖全部
///   隐藏与非隐藏条目且不含 `.`/`..`（dash/BusyBox ash/bash/macOS sh 均支持）。
/// - `[ -d ]`/`[ -e ]` 跟随链接（与 sftp 车道的 STAT 语义一致）：目录 → `d`，
///   其它一切存在的目标 → `f`——sftp 车道把设备/套接字/管道同样归为
///   `file`（`FileType::Other => "file"`），两条车道同目标同答案；悬空链接
///   与环路链接 `-e` 均为假，直接跳过——不输出记录、不报错、不会死循环
///   （环路由内核 `ELOOP` 终止）。
/// - 记录格式 `<nonce><kind><name>\n`，nonce 每次调用随机生成，名字里的
///   换行/任意字节都不会与记录边界混淆。
/// - 脚本任何失败都 `exit 0`，探测段永远不让整个列表命令失败。
const SYMLINK_PROBE_SCRIPT: &str = concat!(
    r#"cd -- "$1" 2>/dev/null || exit 0; "#,
    r#"n=0; "#,
    r#"for f in .[!.]* ..?* *; do "#,
    r#"[ -L "$f" ] || continue; "#,
    r#"n=$((n+1)); "#,
    r#"[ "$n" -gt "$3" ] && break; "#,
    r#"if [ -d "$f" ]; then k=d; "#,
    r#"elif [ -e "$f" ]; then k=f; "#,
    r#"else continue; fi; "#,
    r#"printf "%s%s%s\n" "$2" "$k" "$f"; "#,
    r#"done; exit 0"#,
);

/// 每次列目录生成一个新的记录前缀。随机部分让带恶意文件名的目录无法在
/// 输出里伪造探测记录（伪造最多只影响图标，但没必要留这个口子）。
fn new_probe_nonce() -> String {
    format!("__dbxlnk_{}__", uuid::Uuid::new_v4().simple())
}

/// 构造"列目录 + 软链目标探测"的**单条**远端命令：
///
/// ```text
/// ls -laH [--time-style=+%s] -- '<dir>' && { <probe>; :; }
/// ```
///
/// - `-H`：`ls -l <指向目录的软链>` 默认只显示链接本身（实测 GNU、BusyBox、
///   BSD 一致），双击进入目录软链会得到一行 `l` 条目而不是目录内容。`-H`
///   只对命令行参数跟随软链，目录内条目仍按 lstat 显示，三种 `ls` 方言都
///   支持；普通文件路径行为不变。
/// - `&&`：`ls` 失败（权限、选项不支持等）时探测段不运行，退出码原样是
///   `ls` 的，错误与 GNU→BusyBox 回退判定保持原有语义。
/// - 探测段结尾 `:`，保证探测的任何失败都不影响退出码。
/// - 所有调用方数据只经 [`shell_quote`] 单引号转义后出现；脚本与数字常量
///   不含调用方输入。
fn list_command(path: &str, gnu_time_style: bool, nonce: &str) -> String {
    let flags = if gnu_time_style {
        "-laH --time-style=+%s"
    } else {
        "-laH"
    };
    let dir = shell_quote(path);
    let script = shell_quote(SYMLINK_PROBE_SCRIPT);
    let nonce = shell_quote(nonce);
    let args = format!("sh -c {script} sh {dir} {nonce} {SYMLINK_PROBE_MAX}");
    format!(
        "ls {flags} -- {dir} && {{ if command -v timeout >/dev/null 2>&1; \
         then timeout {SYMLINK_PROBE_TIMEOUT_SECS} {args}; else {args}; fi 2>/dev/null; :; }}"
    )
}

/// 把 `list_command` 的输出拆成 `ls` 文本和探测记录。
///
/// 输出形如 `<ls 文本><nonce><kind><name>\n<nonce>...`：按 nonce 切分，第一
/// 段是 `ls` 文本，其余每段首字符是类型（`d`/`f`），其后到结尾换行前是
/// 软链名（可含空格、引号、换行等任意字符）。未知类型字符、空段静默丢弃；
/// 输出里根本没有 nonce（探测不可用）时返回空映射——这就是降级路径。
fn split_probe_output<'a>(output: &'a str, nonce: &str) -> (&'a str, LinkKinds) {
    let mut parts = output.split(nonce);
    let ls_text = parts.next().unwrap_or("");
    let mut kinds = HashMap::new();
    for record in parts {
        // 记录以 `\n` 结尾；PTY 车道（`sudo_use_pty`）把它写成 `\r\n`，且
        // exec 输出会吞掉整段输出最后一个 `\n`，只剩末条记录的 `\r`。只剥
        // 这一个终止符，名字自身末尾的换行不受影响（名字以 `\r` 结尾的文件
        // 在两种车道下都无法与终止符区分，视为已知极端情况）。
        let record = record
            .strip_suffix("\r\n")
            .or_else(|| record.strip_suffix('\n'))
            .or_else(|| record.strip_suffix('\r'))
            .unwrap_or(record);
        let mut chars = record.chars();
        let kind = match chars.next() {
            Some('d') => "directory",
            Some('f') => "file",
            _ => continue,
        };
        let name = chars.as_str();
        if !name.is_empty() {
            kinds.insert(name.to_string(), kind);
        }
    }
    (ls_text, kinds)
}

/// 把一次 `list_command` 的完整输出解析为条目（含软链目标类型）。
fn parse_listing_output(directory: &str, output: &str, nonce: &str) -> Vec<SftpEntry> {
    let (ls_text, link_kinds) = split_probe_output(output, nonce);
    parse_ls_output(directory, ls_text, &link_kinds)
}

/// Lists a directory via sudo `ls -laH` (tiny-rdm ListDirSudo) and, in the
/// **same** remote command, probes what each symlink points at (issue #330),
/// so one exec — one sudo authentication — yields both. GNU coreutils render
/// epoch mtimes with `--time-style=+%s`; BusyBox rejects that option, so a
/// plain `ls -laH` retry covers classic-date output (mtime omitted).
pub(super) async fn list_dir(
    runtime: &SshRuntime,
    session_id: &str,
    path: &str,
) -> Result<Value, String> {
    let path = normalize_remote_path(path)?;
    let nonce = new_probe_nonce();
    let gnu = list_command(&path, true, &nonce);
    let output = match sudo_exec(runtime, session_id, &gnu, TIMEOUT_LIST_SECS).await {
        Ok(output) => output,
        Err(gnu_error) if is_unsupported_option_error(&gnu_error) => {
            let fallback = list_command(&path, false, &nonce);
            sudo_exec(runtime, session_id, &fallback, TIMEOUT_LIST_SECS)
                .await
                .map_err(|_| gnu_error)?
        }
        Err(error) => return Err(error),
    };
    let entries = parse_listing_output(&path, &output, &nonce);
    Ok(json!({ "entries": entries }))
}

#[cfg(test)]
mod tests;
