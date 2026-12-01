//! Sudo-backed filesystem operations, mirroring tiny-rdm's Sudo SFTP surface.
//!
//! Every function shells out through [`SshRuntime::exec`] with `sudo = true`,
//! so Quick Sudo orchestration (password injection, PTY/MFA) and the
//! read-only connection guard apply uniformly without any duplication here.
//! Remote paths are always POSIX single-quoted (embedded quotes become
//! `'\''`), matching tiny-rdm's `shQuoted` helper.

use std::collections::HashMap;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde_json::{json, Value};

use crate::model::{normalize_remote_path, sftp_uri, SftpEntry};
use crate::ssh::SshRuntime;

/// Per-command timeouts, sized per operation family (exec clamps to 5..300).
const TIMEOUT_QUICK_SECS: u64 = 30;
const TIMEOUT_LIST_SECS: u64 = 60;
const TIMEOUT_READ_SECS: u64 = 60;
const TIMEOUT_WRITE_SECS: u64 = 120;
/// Raw payload embedded per remote command in [`write_file`]; base64 expands
/// it by ~4/3, keeping the exec request well below channel packet limits.
const WRITE_CHUNK_BYTES: usize = 96 * 1024;

/// Wraps a path in single quotes for safe shell interpolation, replacing any
/// embedded quote with the POSIX `'\''` escape (tiny-rdm's shQuoted).
///
/// Canonical implementation lives in [`crate::exec::shell_quote`]; re-exported
/// here so the sudo family keeps its local name and `sudo_download`'s import
/// path is unchanged.
#[doc(hidden)]
pub(crate) use crate::exec::shell_quote;

/// Runs one command with Quick Sudo and returns its output, failing on a
/// non-zero exit code (mirrors tiny-rdm's execSudoResultMap handling).
pub(crate) async fn sudo_exec(
    runtime: &SshRuntime,
    session_id: &str,
    command: &str,
    timeout_secs: u64,
) -> Result<String, String> {
    let response = runtime
        .exec(session_id, None, command, true, Some(timeout_secs))
        .await?;
    let output = response
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let exit_code = response
        .get("exitCode")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if exit_code != 0 {
        return Err(format!("sudo command exited {exit_code}: {output}"));
    }
    Ok(output)
}

// ---------------------------------------------------------------------------
// stat
// ---------------------------------------------------------------------------

/// GNU coreutils stat: type|inode|size|mtime|perm|user|uid|group|gid
const GNU_STAT_FORMAT: &str = "%F|%i|%s|%Y|%a|%U|%u|%G|%g";
/// BSD/macOS stat:  type|inode|size|mtime|perm|user|uid|group|gid
const BSD_STAT_FORMAT: &str = "%HT|%i|%z|%m|%Lp|%Su|%u|%Sg|%g";

/// Fields shared by both stat dialects, already normalized for JSON output.
struct StatInfo {
    kind: &'static str,
    size: u64,
    modified_at: u64,
    mode: String,
    owner: String,
    group: String,
    owner_uid: Option<u64>,
    group_gid: Option<u64>,
}

/// Maps a `stat` file-type description (GNU `%F` or BSD `%HT`) to the kind
/// vocabulary used by `sftp/list` entries. GNU prints "regular empty file"
/// for zero-length regular files, hence the prefix match.
fn classify_file_type(file_type: &str) -> &'static str {
    let lowered = file_type.trim().to_ascii_lowercase();
    if lowered == "directory" {
        "directory"
    } else if lowered.starts_with("regular") || lowered == "file" {
        "file"
    } else if lowered.contains("symbolic link") {
        "symlink"
    } else {
        "other"
    }
}

/// Formats numeric permission bits as a 3-4 digit octal string ("0755").
fn format_mode_bits(bits: u32) -> String {
    format!("{:04o}", bits & 0o7777)
}

/// Parses `stat -c '%F|%i|%s|%Y|%a|%U|%u|%G|%g'` output (GNU coreutils).
fn parse_gnu_stat_line(line: &str) -> Option<StatInfo> {
    let fields = line.trim().split('|').collect::<Vec<_>>();
    if fields.len() < 9 {
        return None;
    }
    let mode = u32::from_str_radix(fields[4].trim(), 8).ok()?;
    Some(StatInfo {
        kind: classify_file_type(fields[0]),
        size: fields[2].trim().parse().unwrap_or(0),
        modified_at: fields[3].trim().parse().unwrap_or(0),
        mode: format_mode_bits(mode),
        owner: fields[5].trim().to_string(),
        owner_uid: fields[6].trim().parse().ok(),
        group: fields[7].trim().to_string(),
        group_gid: fields[8].trim().parse().ok(),
    })
}

/// Parses BSD stat output — `stat -f '%HT|%i|%z|%m|%Lp|%Su|%u|%Sg|%g'`.
/// BSD %Lp is decimal st_mode including file-type bits; mask to 0o7777.
fn parse_bsd_stat_line(line: &str) -> Option<StatInfo> {
    let fields = line.trim().split('|').collect::<Vec<_>>();
    if fields.len() < 9 {
        return None;
    }
    let mode = fields[4].trim().parse::<u32>().ok()?;
    Some(StatInfo {
        kind: classify_file_type(fields[0]),
        size: fields[2].trim().parse().unwrap_or(0),
        modified_at: fields[3].trim().parse().unwrap_or(0),
        mode: format_mode_bits(mode),
        owner: fields[5].trim().to_string(),
        owner_uid: fields[6].trim().parse().ok(),
        group: fields[7].trim().to_string(),
        group_gid: fields[8].trim().parse().ok(),
    })
}

/// True when a failed sudo command looks like the remote tool rejected one of
/// our options — the only case where trying the other dialect (`ls` GNU vs
/// BusyBox, `stat` GNU vs BSD) is meaningful. Timeouts and authentication
/// failures must never trigger a second sudo invocation: every exec channel
/// authenticates from scratch, so a blind retry doubles the stall and burns
/// another TOTP window (the exact failure mode behind the SFTP sudo hang).
fn is_unsupported_option_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    const MARKERS: [&str; 5] = [
        "unrecognized option",
        "invalid option",
        "illegal option",
        "unknown option",
        // Some BusyBox builds echo the offending flag without the word
        // "option", so the GNU-only spelling is itself a dialect signal.
        "time-style",
    ];
    MARKERS.iter().any(|marker| lower.contains(marker))
}

/// Returns file metadata via sudo `stat`, trying GNU `stat -c` first and
/// falling back to `stat -f` on BSD-flavoured systems (tiny-rdm StatSudo).
pub async fn stat(runtime: &SshRuntime, session_id: &str, path: &str) -> Result<Value, String> {
    let path = normalize_remote_path(path)?;
    let gnu = format!("stat -c '{}' -- {}", GNU_STAT_FORMAT, shell_quote(&path));
    let parsed = match sudo_exec(runtime, session_id, &gnu, TIMEOUT_QUICK_SECS).await {
        Ok(output) => parse_gnu_stat_line(&output),
        Err(gnu_error) if is_unsupported_option_error(&gnu_error) => {
            let bsd = format!("stat -f '{}' -- {}", BSD_STAT_FORMAT, shell_quote(&path));
            match sudo_exec(runtime, session_id, &bsd, TIMEOUT_QUICK_SECS).await {
                Ok(output) => Some(parse_bsd_stat_line(&output).ok_or(gnu_error)?),
                Err(_) => return Err(gnu_error),
            }
        }
        Err(error) => return Err(error),
    };
    let info = parsed.ok_or_else(|| format!("Could not parse stat output for {path}"))?;
    Ok(json!({
        "path": path,
        "kind": info.kind,
        "size": info.size,
        "modifiedAt": info.modified_at,
        "mode": info.mode,
        "owner": info.owner,
        "group": info.group,
        // GNU/BSD stat 总是会输出 %u / %g，所以数字字段必然有值。
        // owner / group 这里就是用户名/组名字符串，name 和 display 相同。
        "ownerName": info.owner,
        "ownerUid": info.owner_uid,
        "groupName": info.group,
        "groupGid": info.group_gid,
    }))
}

// ---------------------------------------------------------------------------
// exists / touch
// ---------------------------------------------------------------------------

/// Checks path existence with `test -e` (tiny-rdm Exists, sudo-elevated).
/// The `echo` fallback keeps the shell exit code at zero so a missing path is
/// distinguishable from a command failure.
pub async fn exists(runtime: &SshRuntime, session_id: &str, path: &str) -> Result<bool, String> {
    let path = normalize_remote_path(path)?;
    let command = format!("test -e {} && echo 1 || echo 0", shell_quote(&path));
    let output = sudo_exec(runtime, session_id, &command, TIMEOUT_QUICK_SECS).await?;
    Ok(output.trim() == "1")
}

/// Creates an empty file or refreshes its mtime (tiny-rdm Touch).
pub async fn touch(runtime: &SshRuntime, session_id: &str, path: &str) -> Result<(), String> {
    let path = normalize_remote_path(path)?;
    let command = format!("touch -- {}", shell_quote(&path));
    sudo_exec(runtime, session_id, &command, TIMEOUT_QUICK_SECS)
        .await
        .map(|_| ())
}

// ---------------------------------------------------------------------------
// list_dir
// ---------------------------------------------------------------------------

/// One parsed `ls -l` row before it is joined with the directory path.
struct LsEntry {
    name: String,
    kind: &'static str,
    size: u64,
    modified_at: Option<u64>,
    permissions: Option<String>,
    owner: Option<String>,
    group: Option<String>,
}

/// Maps a symbolic mode column to the `sftp/list` kind vocabulary.
fn kind_from_mode_string(mode: &str) -> &'static str {
    match mode.as_bytes().first() {
        Some(b'd') => "directory",
        Some(b'l') => "symlink",
        Some(b'-') => "file",
        _ => "other",
    }
}

/// Converts a symbolic mode column ("drwxr-xr-t") into numeric permission
/// bits including setuid/setgid/sticky (0755, 4755, 5755, ...).
fn mode_string_to_octal(mode: &str) -> Option<u32> {
    let bytes = mode.as_bytes();
    if bytes.len() < 10 {
        return None;
    }
    let mut bits = 0u32;
    for (shift, triad) in [
        (6_usize, &bytes[1..4]),
        (3, &bytes[4..7]),
        (0, &bytes[7..10]),
    ] {
        let mut value = 0u32;
        if triad[0] != b'-' {
            value |= 0o4;
        }
        if triad[1] != b'-' {
            value |= 0o2;
        }
        if matches!(triad[2], b'x' | b's' | b't') {
            value |= 0o1;
        }
        bits |= value << shift;
    }
    match bytes[3] {
        b's' | b'S' => bits |= 0o4000,
        _ => {}
    }
    match bytes[6] {
        b's' | b'S' => bits |= 0o2000,
        _ => {}
    }
    match bytes[9] {
        b't' | b'T' => bits |= 0o1000,
        _ => {}
    }
    Some(bits & 0o7777)
}

/// Undoes the quoting `ls` applies to unusual names when its stdout is a
/// terminal (possible here when `sudo_use_pty` is enabled): the shell-escape
/// style renders `weird name's` as `'weird name'\''s'`.
fn unquote_ls_name(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        return trimmed[1..trimmed.len() - 1].replace("'\\''", "'");
    }
    trimmed.to_string()
}

/// Returns the text that follows the first `count` whitespace-separated
/// fields and the single separator after them, leaving the remainder (the
/// file name) untouched — interior whitespace included.
fn text_after_fields(line: &str, count: usize) -> Option<&str> {
    let mut rest = line;
    for _ in 0..count {
        rest = rest.trim_start();
        let end = rest.find(char::is_whitespace)?;
        rest = &rest[end..];
    }
    let mut chars = rest.chars();
    chars.next()?;
    Some(chars.as_str())
}

/// Converts one `ls -la` line into an entry, accepting both the GNU
/// `--time-style=+%s` layout (epoch in field 5, name from field 6) and the
/// classic BusyBox layout (date spread over fields 5-7, name from field 8,
/// mtime unavailable). Returns `None` for headers, `.`, `..`, and unparsable
/// rows such as device files whose size column contains a comma.
fn parse_ls_line(line: &str) -> Option<LsEntry> {
    let line = line.trim_end_matches('\r').trim_start();
    if line.is_empty() || line.starts_with("total") || line.starts_with("ls:") {
        return None;
    }
    let fields = line.split_whitespace().collect::<Vec<_>>();
    if fields.len() < 7 || fields[0].len() < 10 {
        return None;
    }
    let mode = fields[0];
    let size = fields[4].parse::<u64>().ok()?;
    let (modified_at, name_start) = match fields[5].parse::<u64>() {
        Ok(epoch) => (Some(epoch), 6_usize),
        Err(_) => (None, 8_usize),
    };
    if fields.len() < name_start + 1 {
        return None;
    }
    // 名字取"前 N 个字段之后"的原文而不是 `join(" ")`：内部连续空白（双空
    // 格、制表符）必须原样保留，否则软链探测按名字回填 targetKind 和后续
    // 按 URI 进入目录都会对不上真实文件名。
    let mut name = text_after_fields(line, name_start)?.to_string();
    // `ls -l` renders symlinks as "name -> target"; keep only the link name.
    if let Some((head, _)) = name.clone().split_once(" -> ") {
        name = head.to_string();
    }
    let name = unquote_ls_name(&name);
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    // Owner/group sit in fields 3/4 on both layouts and `ls -la` always
    // prints them, so sudo listings get names without an extra round trip.
    let (owner, group) = if fields.len() >= 4 {
        (Some(fields[2].to_string()), Some(fields[3].to_string()))
    } else {
        (None, None)
    };
    Some(LsEntry {
        name,
        kind: kind_from_mode_string(mode),
        size,
        modified_at,
        permissions: mode_string_to_octal(mode).map(format_mode_bits),
        owner,
        group,
    })
}

/// Mirrors the private `content_type_for_path` in `ssh.rs` so sudo listings
/// keep the exact same entry shape as `sftp/list` (it cannot be imported).
fn content_type_for_path(path: &str) -> Option<String> {
    let extension = path.rsplit('.').next()?.to_ascii_lowercase();
    let content_type = match extension.as_str() {
        "txt" | "log" | "md" | "rs" | "ts" | "js" | "json" | "yaml" | "yml" | "toml" | "conf" => {
            "text/plain"
        }
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        _ => return None,
    };
    Some(content_type.to_string())
}

/// Parses `ls -la` output into `sftp/list`-shaped entries, sorted exactly
/// like `sftp_list_path`: directories first, then case-insensitive names.
///
/// `link_kinds` maps symlink names to their probed target kind (see
/// [`split_probe_output`]); symlinks without an entry stay `target_kind: None`.
fn parse_ls_output(
    directory: &str,
    ls_output: &str,
    link_kinds: &HashMap<String, &'static str>,
) -> Vec<SftpEntry> {
    let base = directory.trim_end_matches('/');
    let mut entries: Vec<SftpEntry> = ls_output
        .lines()
        .filter_map(parse_ls_line)
        .map(|entry| {
            let path = format!("{}/{}", base, entry.name);
            // 只对链接条目回填；普通文件/目录即便恰好与探测记录同名也不采信。
            let target_kind = if entry.kind == "symlink" {
                link_kinds.get(&entry.name).copied()
            } else {
                None
            };
            SftpEntry {
                // sudo 提权的 ls 输出已是文本层；名字仍可能已被上游
                // lossy 解码，含 U+FFFD 即标记不可忠实还原。
                lossy: entry.name.contains('\u{FFFD}'),
                name: entry.name,
                uri: sftp_uri(&path),
                kind: entry.kind,
                size: Some(entry.size),
                modified_at: entry.modified_at,
                permissions: entry.permissions,
                content_type: content_type_for_path(&path),
                owner: entry.owner,
                group: entry.group,
                // issue #330：`ls -l` 文本里 `l` 只说明是链接；目标类型来自
                // 同一次 exec 里的探测段（见 `list_command`），探测失败/
                // 悬空/环路/超上限时缺省，UI 保持链接图标（旧行为）。
                target_kind,
            }
        })
        .collect();
    entries.sort_by(|left, right| {
        let left_dir = left.kind == "directory";
        let right_dir = right.kind == "directory";
        right_dir
            .cmp(&left_dir)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    entries
}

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
fn split_probe_output<'a>(
    output: &'a str,
    nonce: &str,
) -> (&'a str, HashMap<String, &'static str>) {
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
pub async fn list_dir(runtime: &SshRuntime, session_id: &str, path: &str) -> Result<Value, String> {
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

// ---------------------------------------------------------------------------
// read_file / write_file
// ---------------------------------------------------------------------------

/// Per-call ceiling for `sudo/readFile`: the read rides `exec` output, so a
/// read-to-end over a huge root file buffers the whole thing through the
/// output String + base64 decode + re-encode (≈4× file size in RSS) before
/// anyone can react. Callers page with offset/length (the workbench always
/// passes an explicit length); a 0 length — the legacy "read to end" shape —
/// is clamped to this ceiling and reported through `truncated`, matching the
/// chunked contract of every other transfer lane.
pub const MAX_READ_BYTES: u64 = 8 * 1024 * 1024;

/// Reads a byte range via sudo `tail -c`/`head -c` and returns it base64
/// encoded (tiny-rdm ReadFileSudo). One extra byte is requested so a short
/// read is detectable without a second round trip; the surplus is trimmed
/// locally and reported through `truncated`.
pub async fn read_file(
    runtime: &SshRuntime,
    session_id: &str,
    path: &str,
    offset: u64,
    length: u64,
) -> Result<Value, String> {
    let path = normalize_remote_path(path)?;
    // length=0（读到结尾）钳到上限；显式 length 同样钳制——传 u64::MAX 会让
    // `head -c` 变成全文件读取，经 exec String + base64 解码/再编码约 4 倍
    // 文件大小的内存。超出部分照既有 truncated 语义上报。
    let length = if length == 0 {
        MAX_READ_BYTES
    } else {
        length.min(MAX_READ_BYTES)
    };
    // tail counts from byte 1, so +1 converts a zero-based offset.
    let head = if offset == 0 {
        format!(
            "head -c {} -- {} | ",
            length.saturating_add(1),
            shell_quote(&path)
        )
    } else {
        format!(
            "tail -c +{} -- {} | head -c {} | ",
            offset.saturating_add(1),
            shell_quote(&path),
            length.saturating_add(1)
        )
    };
    let command = format!("{head}base64");
    let output = sudo_exec(runtime, session_id, &command, TIMEOUT_READ_SECS).await?;
    let decoded = BASE64_STANDARD
        .decode(
            output
                .bytes()
                .filter(|byte| !byte.is_ascii_whitespace())
                .collect::<Vec<u8>>(),
        )
        .map_err(|error| format!("Remote returned invalid base64 data: {error}"))?;
    let truncated = length > 0 && decoded.len() > length as usize;
    let mut data = decoded;
    if truncated {
        data.truncate(length as usize);
    }
    Ok(json!({
        "dataBase64": BASE64_STANDARD.encode(data),
        "truncated": truncated,
    }))
}

/// Writes a file via sudo, embedding the payload as base64 text (tiny-rdm
/// WriteFileSudo). `SshRuntime::exec` exposes no data-stdin channel (its
/// stdin carries the sudo password), so the payload is chunked to
/// [`WRITE_CHUNK_BYTES`]. Chunks land in `<path>.dbx-part` (first chunk
/// truncates via `>`, later ones append via `>>`) and a final `mv -f` puts
/// the file in place — the SFTP lanes' part-file contract, so a mid-transfer
/// failure (expired sudo timestamp, dropped connection) leaves the original
/// file untouched instead of a half-written truncation.
pub async fn write_file(
    runtime: &SshRuntime,
    session_id: &str,
    path: &str,
    data_base64: &str,
) -> Result<(), String> {
    let path = normalize_remote_path(path)?;
    let data = BASE64_STANDARD
        .decode(
            data_base64
                .bytes()
                .filter(|byte| !byte.is_ascii_whitespace())
                .collect::<Vec<u8>>(),
        )
        .map_err(|error| format!("Invalid base64 file data: {error}"))?;
    // 暂存名掺 uuid：确定性 `<path>.dbx-part` 在两个并发 sudo/writeFile 写
    // 同一路径时块级交错/互相截断，最后各自 mv 同一份 part 落位产出损坏
    // 文件。uuid 隔离后每个调用只 mv 自己的 part，失败清理也只删自己的。
    let part = format!("{}.dbx-part-{}", path, uuid::Uuid::new_v4());
    let part_quoted = shell_quote(&part);
    let path_quoted = shell_quote(&path);
    // Best-effort permission carry-over: `mv` swaps the inode, so an
    // overwrite would otherwise reset an existing file's mode to the umask
    // default. Fails harmlessly when the target does not exist yet.
    let keep_mode = format!(
        "{{ chmod --reference={path_q} {part_q} 2>/dev/null || true; }}",
        path_q = path_quoted,
        part_q = part_quoted
    );
    let finalize = format!("mv -f -- {part_quoted} {path_quoted}");
    if data.is_empty() {
        // `chunks` yields nothing for empty input; create the empty file once.
        let command = format!(": > {part_quoted} && {keep_mode} && {finalize}");
        if let Err(error) = sudo_exec(runtime, session_id, &command, TIMEOUT_WRITE_SECS).await {
            cleanup_part(runtime, session_id, &part_quoted).await;
            return Err(error);
        }
        return Ok(());
    }
    for (index, chunk) in data.chunks(WRITE_CHUNK_BYTES).enumerate() {
        let redirect = if index == 0 { ">" } else { ">>" };
        let command = format!(
            "printf %s '{}' | base64 -d {} {}",
            BASE64_STANDARD.encode(chunk),
            redirect,
            part_quoted
        );
        if let Err(error) = sudo_exec(runtime, session_id, &command, TIMEOUT_WRITE_SECS).await {
            // 清理暂存；目标文件保持原样。
            cleanup_part(runtime, session_id, &part_quoted).await;
            return Err(error);
        }
    }
    let command = format!("{keep_mode} && {finalize}");
    if let Err(error) = sudo_exec(runtime, session_id, &command, TIMEOUT_WRITE_SECS).await {
        // finalize 失败（sudo 时间戳过期、连接断开）同样清理暂存：与分块
        // 错误路径对称，不在远端残留 uuid 命名的 part 文件。
        cleanup_part(runtime, session_id, &part_quoted).await;
        return Err(error);
    }
    Ok(())
}

/// Best-effort 清理 sudo 写入的远端暂存件（清理失败静默——错误主线优先）。
async fn cleanup_part(runtime: &SshRuntime, session_id: &str, part_quoted: &str) {
    let _ = sudo_exec(
        runtime,
        session_id,
        &format!("rm -f -- {part_quoted}"),
        TIMEOUT_QUICK_SECS,
    )
    .await;
}

// ---------------------------------------------------------------------------
// mkdir / remove / remove_all / chmod / rename
// ---------------------------------------------------------------------------

/// Creates a directory (and parents) via sudo `mkdir -p` (tiny-rdm MkdirSudo).
pub async fn mkdir(runtime: &SshRuntime, session_id: &str, path: &str) -> Result<(), String> {
    let path = normalize_remote_path(path)?;
    let command = format!("mkdir -p -- {}", shell_quote(&path));
    sudo_exec(runtime, session_id, &command, TIMEOUT_QUICK_SECS)
        .await
        .map(|_| ())
}

/// Removes a single file via sudo `rm -f` (tiny-rdm RemoveSudo).
pub async fn remove(runtime: &SshRuntime, session_id: &str, path: &str) -> Result<(), String> {
    let path = normalize_remote_path(path)?;
    let command = format!("rm -f -- {}", shell_quote(&path));
    sudo_exec(runtime, session_id, &command, TIMEOUT_QUICK_SECS)
        .await
        .map(|_| ())
}

/// Recursively removes a directory tree via sudo `rm -rf` (tiny-rdm
/// RemoveAllSudo). `rm` never follows symlinks: a symlink operand is removed
/// as a link, and symlinks inside a tree are unlinked, not descended into.
pub async fn remove_all(runtime: &SshRuntime, session_id: &str, path: &str) -> Result<(), String> {
    let path = normalize_remote_path(path)?;
    if path == "/" {
        return Err("Refusing to recursively delete the filesystem root".to_string());
    }
    let command = format!("rm -rf -- {}", shell_quote(&path));
    sudo_exec(runtime, session_id, &command, TIMEOUT_WRITE_SECS)
        .await
        .map(|_| ())
}

/// Validates that a mode is a 3-4 digit octal string ("755", "4755").
fn validate_octal_mode(mode: &str) -> Result<(), String> {
    let valid =
        (3..=4).contains(&mode.len()) && mode.bytes().all(|byte| (b'0'..=b'7').contains(&byte));
    if valid {
        Ok(())
    } else {
        Err(format!("Mode must be 3 or 4 octal digits, got '{mode}'"))
    }
}

/// Changes permission bits via sudo `chmod` (tiny-rdm ChmodSudo).
pub async fn chmod(
    runtime: &SshRuntime,
    session_id: &str,
    path: &str,
    mode: &str,
) -> Result<(), String> {
    let path = normalize_remote_path(path)?;
    validate_octal_mode(mode)?;
    let command = format!("chmod {} -- {}", mode, shell_quote(&path));
    sudo_exec(runtime, session_id, &command, TIMEOUT_QUICK_SECS)
        .await
        .map(|_| ())
}

/// Renames a path via sudo `mv` (tiny-rdm RenameSudo).
pub async fn rename(
    runtime: &SshRuntime,
    session_id: &str,
    old_path: &str,
    new_path: &str,
) -> Result<(), String> {
    let source = normalize_remote_path(old_path)?;
    let target = normalize_remote_path(new_path)?;
    let command = format!("mv -- {} {}", shell_quote(&source), shell_quote(&target));
    sudo_exec(runtime, session_id, &command, TIMEOUT_QUICK_SECS)
        .await
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_is_limited_to_rejected_options() {
        // BusyBox / BSD `ls` and `stat` reject the GNU-only flags with these
        // messages; those are the only failures a second sudo call can fix.
        assert!(is_unsupported_option_error(
            "sudo command exited 1: ls: unrecognized option: time-style=+%s"
        ));
        assert!(is_unsupported_option_error("stat: illegal option -- c"));
        assert!(is_unsupported_option_error("ls: invalid option -- '-'"));
        assert!(is_unsupported_option_error(
            "stat: unknown option -- format"
        ));
        // Timeouts and auth failures must not re-run sudo: it would double the
        // stall and (with TOTP) burn another one-time code, which is exactly
        // the SFTP sudo hang chain.
        assert!(!is_unsupported_option_error(
            "Timed out waiting for the remote command to finish. The command may STILL be running"
        ));
        assert!(!is_unsupported_option_error(
            "sudo command exited 1: sudo: a password is required"
        ));
        assert!(!is_unsupported_option_error(
            "sudo authentication failed: sorry, try again"
        ));
    }

    #[test]
    fn shell_quotes_embedded_single_quotes() {
        assert_eq!(shell_quote("/var/log"), "'/var/log'");
        assert_eq!(shell_quote("/it's/a'file"), "'/it'\\''s/a'\\''file'");
        // Metacharacters stay inert inside the quotes.
        assert_eq!(shell_quote("$(rm -rf /); `id`"), "'$(rm -rf /); `id`'");
        assert_eq!(shell_quote("a'\nb"), "'a'\\''\nb'");
    }

    #[test]
    fn parses_gnu_stat_lines() {
        // GNU stat -c '%F|%i|%s|%Y|%a|%U|%u|%G|%g' — 9 字段
        let info =
            parse_gnu_stat_line("regular file|12345|1024|1720000000|644|root|0|root|0").unwrap();
        assert_eq!(info.kind, "file");
        assert_eq!(info.size, 1024);
        assert_eq!(info.modified_at, 1720000000);
        assert_eq!(info.mode, "0644");
        assert_eq!(info.owner, "root");
        assert_eq!(info.group, "root");
        assert_eq!(info.owner_uid, Some(0));
        assert_eq!(info.group_gid, Some(0));

        // 普通用户 alice (uid=1000, gid=1000) 的 SUID 可执行文件
        let empty =
            parse_gnu_stat_line("regular empty file|99|0|1720000002|4755|alice|1000|wheel|1000")
                .unwrap();
        assert_eq!(empty.kind, "file");
        assert_eq!(empty.mode, "4755");
        assert_eq!(empty.owner_uid, Some(1000));
        assert_eq!(empty.group_gid, Some(1000));

        let dir = parse_gnu_stat_line("directory|2|4096|1720000001|755|root|0|root|0").unwrap();
        assert_eq!(dir.kind, "directory");
        assert_eq!(dir.mode, "0755");

        let link = parse_gnu_stat_line("symbolic link|98|11|1720000003|777|root|0|root|0").unwrap();
        assert_eq!(link.kind, "symlink");

        let device =
            parse_gnu_stat_line("character special file|97|0|1720000004|666|root|0|root|0")
                .unwrap();
        assert_eq!(device.kind, "other");

        assert!(parse_gnu_stat_line("garbage").is_none());
        // 字段数不够（少 2 个 uid/gid）
        assert!(parse_gnu_stat_line("regular file|1|2|3|644|root|root").is_none());
        // mode 非法
        assert!(parse_gnu_stat_line("regular file|1|2|3|999|root|0|root|0").is_none());
    }

    #[test]
    fn parses_bsd_stat_lines() {
        // BSD stat -f '%HT|%i|%z|%m|%Lp|%Su|%u|%Sg|%g' — 9 字段
        let dir = parse_bsd_stat_line("Directory|2|4096|1720000000|16877|root|0|wheel|0").unwrap();
        assert_eq!(dir.kind, "directory");
        assert_eq!(dir.mode, "0755"); // 16877 & 0o7777 = 0o755
        assert_eq!(dir.size, 4096);
        assert_eq!(dir.owner, "root");
        assert_eq!(dir.owner_uid, Some(0));
        assert_eq!(dir.group_gid, Some(0));

        let file =
            parse_bsd_stat_line("File|99|1024|1720000001|33188|alice|1000|staff|500").unwrap();
        assert_eq!(file.kind, "file");
        assert_eq!(file.mode, "0644"); // 33188 & 0o7777 = 0o644
        assert_eq!(file.group, "staff");
        assert_eq!(file.owner_uid, Some(1000));
        assert_eq!(file.group_gid, Some(500));

        let link =
            parse_bsd_stat_line("Symbolic Link|98|11|1720000002|41471|root|0|wheel|0").unwrap();
        assert_eq!(link.kind, "symlink");
        assert_eq!(link.mode, "0777"); // 41471 & 0o7777 = 0o7777
    }

    #[test]
    fn parses_gnu_ls_output_with_epoch_times() {
        let output = "\
total 20
drwxr-xr-x  3 root root 4096 1720000000 .
drwxr-xr-x  1 root root 4096 1720000001 ..
-rw-r--r--  1 root root  123 1720000002 notes.txt
drwxr-xr-x  2 root root 4096 1720000003 sub dir with spaces
lrwxrwxrwx  1 root root   11 1720000004 link -> notes.txt
";
        let entries = parse_ls_output("/var/data", output, &HashMap::new());
        // Directories first, then case-insensitive names.
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["sub dir with spaces", "link", "notes.txt"]);

        let directory = &entries[0];
        assert_eq!(directory.kind, "directory");
        assert_eq!(directory.uri, "sftp:/var/data/sub dir with spaces");
        assert_eq!(directory.size, Some(4096));
        assert_eq!(directory.modified_at, Some(1720000003));
        assert_eq!(directory.permissions.as_deref(), Some("0755"));
        assert!(directory.content_type.is_none());
        assert_eq!(directory.owner.as_deref(), Some("root"));
        assert_eq!(directory.group.as_deref(), Some("root"));

        let link = &entries[1];
        assert_eq!(link.kind, "symlink");
        assert_eq!(link.uri, "sftp:/var/data/link");
        assert_eq!(link.size, Some(11));
        assert_eq!(link.permissions.as_deref(), Some("0777"));
        assert_eq!(link.owner.as_deref(), Some("root"));

        let file = &entries[2];
        assert_eq!(file.kind, "file");
        assert_eq!(file.size, Some(123));
        assert_eq!(file.permissions.as_deref(), Some("0644"));
        assert_eq!(file.content_type.as_deref(), Some("text/plain"));
        assert_eq!(file.owner.as_deref(), Some("root"));
        assert_eq!(file.group.as_deref(), Some("root"));
    }

    #[test]
    fn parses_busybox_ls_output_with_classic_dates() {
        // BusyBox dates span three fields ("Jan 15 10:23" or "Jan 15  2024"),
        // so the mtime is unavailable while names still parse.
        let output = "\
drwxr-xr-x    3 root     root          4096 Jan 15 10:23 .
drwxr-xr-x    1 root     root          4096 Jan 15 10:23 ..
-rw-r--r--    1 root     root           123 Jan 15  2024 old.log
lrwxrwxrwx    1 root     root            11 Jan 15 10:23 lnk
";
        let entries = parse_ls_output("/mnt", output, &HashMap::new());
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["lnk", "old.log"]);

        let log = &entries[1];
        assert_eq!(log.kind, "file");
        assert_eq!(log.size, Some(123));
        assert!(log.modified_at.is_none());
        assert_eq!(log.permissions.as_deref(), Some("0644"));
        assert_eq!(log.uri, "sftp:/mnt/old.log");
        assert_eq!(log.owner.as_deref(), Some("root"));
        assert_eq!(log.group.as_deref(), Some("root"));

        let link = &entries[0];
        assert_eq!(link.kind, "symlink");
        assert!(link.modified_at.is_none());
    }

    #[test]
    fn converts_symbolic_modes_with_special_bits() {
        assert_eq!(mode_string_to_octal("drwxr-xr-x"), Some(0o755));
        assert_eq!(mode_string_to_octal("-rw-r--r--"), Some(0o644));
        assert_eq!(mode_string_to_octal("lrwxrwxrwx"), Some(0o777));
        // setuid + exec, setgid without exec, sticky + exec.
        assert_eq!(mode_string_to_octal("-rwsr-xr-x"), Some(0o4755));
        assert_eq!(mode_string_to_octal("-rwxr-Sr-x"), Some(0o2745));
        assert_eq!(mode_string_to_octal("drwxr-xr-t"), Some(0o1755));
        assert_eq!(mode_string_to_octal("drwsr-xr-t"), Some(0o5755));
        // ACL/selinux markers append an 11th character; first 10 still count.
        assert_eq!(mode_string_to_octal("drwxr-xr-x+"), Some(0o755));
        assert_eq!(mode_string_to_octal("short"), None);
    }

    #[test]
    fn validates_octal_modes() {
        assert!(validate_octal_mode("755").is_ok());
        assert!(validate_octal_mode("0644").is_ok());
        assert!(validate_octal_mode("4755").is_ok());
        assert!(validate_octal_mode("1777").is_ok());
        assert!(validate_octal_mode("9").is_err());
        assert!(validate_octal_mode("999").is_err());
        assert!(validate_octal_mode("07777").is_err());
        assert!(validate_octal_mode("12").is_err());
        assert!(validate_octal_mode("").is_err());
        assert!(validate_octal_mode("rwx").is_err());
        assert!(validate_octal_mode("75 5").is_err());
    }

    // -----------------------------------------------------------------------
    // issue #330：sudo 车道软链目标探测（单次 exec 内完成）
    // -----------------------------------------------------------------------

    const NONCE: &str = "__dbxlnk_test__";

    fn kinds(pairs: &[(&str, &'static str)]) -> HashMap<String, &'static str> {
        pairs
            .iter()
            .map(|(name, kind)| (name.to_string(), *kind))
            .collect()
    }

    #[test]
    fn split_probe_output_separates_ls_text_from_records() {
        let output = format!(
            "total 0\nlrwxrwxrwx 1 root root 3 1720000000 d -> x\n{n}dd\n{n}ffile link\n{n}ddd\n",
            n = NONCE
        );
        let (ls_text, map) = split_probe_output(&output, NONCE);
        assert_eq!(
            ls_text,
            "total 0\nlrwxrwxrwx 1 root root 3 1720000000 d -> x\n"
        );
        assert_eq!(map.len(), 3);
        assert_eq!(map["d"], "directory");
        assert_eq!(map["file link"], "file");
        assert_eq!(map["dd"], "directory");
    }

    #[test]
    fn split_probe_output_keeps_hostile_names_verbatim() {
        // 名字里的换行、引号、$()、反引号、分号都只是数据。
        let hostile = "it's \"q\" $(touch /tmp/x); `id`\nsecond line";
        let output = format!("{n}d{hostile}\n{n}fplain\n", n = NONCE);
        let (_, map) = split_probe_output(&output, NONCE);
        assert_eq!(map[hostile], "directory");
        assert_eq!(map["plain"], "file");

        // 只剥一个终止符：名字末尾自带的换行保留。
        let output = format!("{n}dtrailing\n\n", n = NONCE);
        let (_, map) = split_probe_output(&output, NONCE);
        assert_eq!(map["trailing\n"], "directory");

        // PTY 车道的 CRLF 终止符，以及 exec 吞掉最后一个 `\n` 后只剩的 `\r`。
        let output = format!("{n}dwith pty\r\n{n}ffile\r\n{n}dlast  one\r", n = NONCE);
        let (_, map) = split_probe_output(&output, NONCE);
        assert_eq!(map["with pty"], "directory");
        assert_eq!(map["file"], "file");
        assert_eq!(map["last  one"], "directory");
    }

    #[test]
    fn split_probe_output_ignores_forged_or_malformed_records() {
        // 没有 nonce 的"伪造记录"只是 ls 文本的一部分，不会进映射。
        let output = "lrwxrwxrwx 1 root root 3 1720000000 evil\nddirlink\n__dbxlnk_other__dx\n";
        let (ls_text, map) = split_probe_output(output, NONCE);
        assert_eq!(ls_text, output);
        assert!(map.is_empty());

        // 未知类型字符、空名字、空记录一律丢弃，不 panic。
        let output = format!("ls\n{n}x{n}\n{n}d\n{n}{n}fgood\n", n = NONCE);
        let (_, map) = split_probe_output(&output, NONCE);
        assert_eq!(map.len(), 1);
        assert_eq!(map["good"], "file");
    }

    #[test]
    fn missing_probe_section_degrades_to_plain_listing() {
        // 探测不可用（脚本没有输出）= 旧行为：所有软链都没有 targetKind。
        let output = "\
total 0
lrwxrwxrwx 1 root root 4 1720000000 a -> dir
lrwxrwxrwx 1 root root 4 1720000000 b -> file
";
        let entries = parse_listing_output("/x", output, NONCE);
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|e| e.kind == "symlink"));
        assert!(entries.iter().all(|e| e.target_kind.is_none()));
    }

    #[test]
    fn target_kind_only_applies_to_symlink_entries() {
        let output = "\
total 0
drwxr-xr-x 2 root root 4096 1720000000 same
-rw-r--r-- 1 root root    1 1720000000 plain
lrwxrwxrwx 1 root root    4 1720000000 dirlink -> d
lrwxrwxrwx 1 root root    4 1720000000 filelink -> f
lrwxrwxrwx 1 root root    4 1720000000 broken -> nowhere
lrwxrwxrwx 1 root root    4 1720000000 devlink -> /dev/null
";
        // 探测记录里恰好有与真实目录/普通文件同名的条目：不采信。
        let map = kinds(&[
            ("same", "directory"),
            ("plain", "directory"),
            ("dirlink", "directory"),
            ("filelink", "file"),
            ("devlink", "file"),
        ]);
        let entries = parse_ls_output("/x", output, &map);
        let by_name = |name: &str| entries.iter().find(|e| e.name == name).unwrap();
        assert_eq!(by_name("dirlink").target_kind, Some("directory"));
        assert_eq!(by_name("filelink").target_kind, Some("file"));
        assert_eq!(by_name("devlink").target_kind, Some("file"));
        // 悬空/环路：没有探测记录 → 缺省（与 sftp 车道 STAT 失败一致）。
        assert_eq!(by_name("broken").target_kind, None);
        assert_eq!(by_name("same").target_kind, None);
        assert_eq!(by_name("plain").target_kind, None);
        // kind 仍是 symlink：删除/重命名/递归判型永远按链接自身处理。
        assert_eq!(by_name("dirlink").kind, "symlink");
    }

    #[test]
    fn ls_name_keeps_interior_whitespace() {
        // 内部连续空白（双空格/制表符/NBSP）必须原样保留，否则按名字回填
        // targetKind 与按 URI 进入目录都会对不上真实文件名。
        let output = "\
lrwxrwxrwx 1 root root 3 1720000000 a  b -> t
lrwxrwxrwx 1 root root 3 1720000000 tab\there -> t
lrwxrwxrwx 1 root root 3 Jan 15 10:23 bb  cc -> t
-rw-r--r-- 1 root root 3 1720000000 nb\u{a0}sp
";
        let map = kinds(&[("a  b", "directory"), ("tab\there", "file")]);
        let entries = parse_ls_output("/x", output, &map);
        let by_name = |name: &str| entries.iter().find(|e| e.name == name);
        assert_eq!(by_name("a  b").unwrap().target_kind, Some("directory"));
        assert_eq!(by_name("a  b").unwrap().uri, "sftp:/x/a  b");
        assert_eq!(by_name("tab\there").unwrap().target_kind, Some("file"));
        // BusyBox/BSD 日期布局同样保留双空格。
        assert!(by_name("bb  cc").is_some());
        assert!(by_name("nb\u{a0}sp").is_some());
    }

    #[test]
    fn list_command_has_expected_shape() {
        let cmd = list_command("/var/log", true, NONCE);
        // 先 ls（-H 跟随命令行软链，进入目录软链时列出目标内容）后 `&&` 探测。
        assert!(cmd.starts_with("ls -laH --time-style=+%s -- '/var/log' && { "));
        assert!(cmd.ends_with("; :; }"));
        assert!(cmd.contains(&format!("timeout {SYMLINK_PROBE_TIMEOUT_SECS} sh -c ")));
        assert!(cmd.contains("'/var/log' '__dbxlnk_test__' 1000"));
        // BusyBox/BSD 回退不带 GNU 专有选项。
        let fallback = list_command("/var/log", false, NONCE);
        assert!(fallback.starts_with("ls -laH -- '/var/log' && "));
        assert!(!fallback.contains("--time-style"));
        // 单行命令（普通路径下不含任何换行）。
        assert!(!cmd.contains('\n'));
    }

    #[test]
    fn probe_script_is_constant_and_input_free() {
        // 探测脚本是常量：目录/nonce/上限只走位置参数 $1/$2/$3。无论路径多
        // 恶意，生成命令里的脚本段逐字节相同。
        let a = list_command("/a", true, NONCE);
        let b = list_command("/x'; rm -rf / #$(id)`id`\nz", true, NONCE);
        let script_q = shell_quote(SYMLINK_PROBE_SCRIPT);
        assert!(a.contains(&script_q));
        assert!(b.contains(&script_q));
        assert!(!SYMLINK_PROBE_SCRIPT.contains("rm "));
    }

    #[test]
    fn list_command_quotes_hostile_directory_paths() {
        // 恶意目录名只会作为单引号数据出现：命令里除了 shell_quote 的结果
        // 外，不出现裸露（未被引号包住）的路径片段。
        for path in [
            "/tmp/with space",
            "/tmp/it's",
            "/tmp/new\nline",
            "/tmp/$(touch /tmp/pwn)",
            "/tmp/`touch /tmp/pwn`",
            "/tmp/a;touch /tmp/pwn;#",
            "/tmp/'; touch /tmp/pwn; echo '",
            "/tmp/a&&b||c|d>e<f",
        ] {
            let cmd = list_command(path, true, NONCE);
            let quoted = shell_quote(path);
            assert!(
                cmd.starts_with(&format!("ls -laH --time-style=+%s -- {quoted} && ")),
                "path not quoted for ls: {path:?}"
            );
            // sh -c <script> sh <dir> 的位置参数同样来自 shell_quote。
            assert!(
                cmd.contains(&format!(" sh {quoted} '{NONCE}' {SYMLINK_PROBE_MAX}")),
                "path not quoted for probe: {path:?}"
            );
            // 去掉所有 shell_quote 之后，命令里不应再残留路径特征串。
            let stripped = cmd.replace(&quoted, "");
            assert!(!stripped.contains("touch"), "path leaked: {path:?}");
        }
    }

    // ---- 真机式验证：把生成的命令交给本机 `sh -c` 在临时目录里真正执行 ----
    //
    // 不经 sudo/SSH：只验证"命令 + 解析"端到端行为（含恶意文件名不产生
    // 任何副作用）。本机 ls 可能是 GNU 或 BSD，故只走通用的 `-laH` 回退形态。

    #[cfg(unix)]
    mod local_exec {
        use super::*;
        use std::os::unix::fs::symlink;
        use std::path::Path;
        use std::process::Command;

        fn run_list(path: &Path, env_path: Option<&str>) -> (std::process::Output, String) {
            let path_str = path.to_str().unwrap();
            let cmd = list_command(path_str, false, NONCE);
            let mut command = Command::new("sh");
            command.arg("-c").arg(&cmd);
            // cwd = 目标目录的父目录：任何被误执行的相对路径 `touch` 都会在
            // 测试可观察的位置留下痕迹。
            if let Some(parent) = path.parent() {
                command.current_dir(parent);
            }
            if let Some(env_path) = env_path {
                command.env("PATH", env_path);
            }
            let output = command.output().expect("spawn sh");
            let text = String::from_utf8_lossy(&output.stdout).to_string();
            (output, text)
        }

        fn entry<'a>(entries: &'a [SftpEntry], name: &str) -> &'a SftpEntry {
            entries
                .iter()
                .find(|e| e.name == name)
                .unwrap_or_else(|| panic!("missing entry {name:?} in {:?}", names(entries)))
        }

        fn names(entries: &[SftpEntry]) -> Vec<&str> {
            entries.iter().map(|e| e.name.as_str()).collect()
        }

        /// 造一个覆盖各种软链形态的目录。
        fn build_fixture(root: &Path) {
            std::fs::create_dir(root.join("realdir")).unwrap();
            std::fs::write(root.join("realfile.txt"), "hi").unwrap();
            std::fs::create_dir(root.join("sp ace")).unwrap();
            symlink("realdir", root.join("dirlink")).unwrap();
            symlink("realfile.txt", root.join("filelink")).unwrap();
            symlink("nowhere", root.join("dangling")).unwrap();
            symlink("loopb", root.join("loopa")).unwrap();
            symlink("loopa", root.join("loopb")).unwrap();
            symlink(root.join("realdir"), root.join("abslink")).unwrap();
            symlink("./realdir/../realdir", root.join("relslink")).unwrap();
            symlink("sp ace", root.join("link sp ace")).unwrap();
            symlink("realdir", root.join("it's a link")).unwrap();
            symlink("realdir", root.join("dq\"link")).unwrap();
            symlink("realdir", root.join("dol$(touch PWNED)`id`;x")).unwrap();
            symlink("realdir", root.join("semi;colon")).unwrap();
            symlink("realdir", root.join("two  spaces")).unwrap();
            symlink("realdir", root.join(".hidden")).unwrap();
            symlink("realdir", root.join("-dash")).unwrap();
            symlink("/dev/null", root.join("devlink")).unwrap();
            // 目标本身又是软链（链式）：跟随到目录。
            symlink("dirlink", root.join("chain")).unwrap();
        }

        #[test]
        fn probes_every_symlink_shape_in_one_command() {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("fx");
            std::fs::create_dir(&root).unwrap();
            build_fixture(&root);

            let (output, text) = run_list(&root, None);
            assert!(
                output.status.success(),
                "stderr: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            let entries = parse_listing_output(root.to_str().unwrap(), &text, NONCE);

            for name in [
                "dirlink",
                "abslink",
                "relslink",
                "link sp ace",
                "it's a link",
                "dq\"link",
                "dol$(touch PWNED)`id`;x",
                "semi;colon",
                "two  spaces",
                ".hidden",
                "-dash",
                "chain",
            ] {
                let e = entry(&entries, name);
                assert_eq!(e.kind, "symlink", "{name}");
                assert_eq!(
                    e.target_kind,
                    Some("directory"),
                    "{name} should be dir-like"
                );
            }
            assert_eq!(entry(&entries, "filelink").target_kind, Some("file"));
            // 设备/套接字/管道目标与 sftp 车道同口径归 file。
            assert_eq!(entry(&entries, "devlink").target_kind, Some("file"));
            // 悬空、环路：无 targetKind、不报错、不卡死（命令已正常返回）。
            assert_eq!(entry(&entries, "dangling").target_kind, None);
            assert_eq!(entry(&entries, "loopa").target_kind, None);
            assert_eq!(entry(&entries, "loopb").target_kind, None);
            // 真实条目不带 targetKind。
            assert_eq!(entry(&entries, "realdir").target_kind, None);
            assert_eq!(entry(&entries, "realfile.txt").target_kind, None);
            // 恶意文件名没有被当作代码执行。
            assert!(!root.join("PWNED").exists());
            assert!(!dir.path().join("PWNED").exists());
        }

        #[test]
        fn hostile_directory_names_run_no_code_and_still_list() {
            let dir = tempfile::tempdir().unwrap();
            // 文件名里不能含 `/`，注入的 touch 用相对路径；run_list 的 cwd 是
            // 目标目录的父目录（即这里的 tempdir），被执行就会在此落下标记。
            let marker = dir.path().join("pwned-marker");
            let hostile = dir.path().join(
                "it's \"q\" $(touch pwned-marker) `touch pwned-marker`; touch pwned-marker; #\nnl",
            );
            std::fs::create_dir(&hostile).unwrap();
            std::fs::create_dir(hostile.join("target")).unwrap();
            symlink("target", hostile.join("lnk")).unwrap();

            let (output, text) = run_list(&hostile, None);
            assert!(
                output.status.success(),
                "stderr: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            let entries = parse_listing_output(hostile.to_str().unwrap(), &text, NONCE);
            assert_eq!(entry(&entries, "lnk").target_kind, Some("directory"));
            assert!(!marker.exists(), "hostile directory name was executed");
        }

        #[test]
        fn listing_a_directory_symlink_shows_the_target_contents() {
            // 双击目录软链 = 对软链路径列目录。不带 -H 时 `ls -l` 只显示链接本
            // 身（一行 `l` 条目），带 -H 才是目录内容。
            let dir = tempfile::tempdir().unwrap();
            let real = dir.path().join("real");
            std::fs::create_dir(&real).unwrap();
            std::fs::write(real.join("inside.txt"), "x").unwrap();
            symlink("real", dir.path().join("viewlink")).unwrap();

            let (output, text) = run_list(&dir.path().join("viewlink"), None);
            assert!(
                output.status.success(),
                "stderr: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            let entries =
                parse_listing_output(dir.path().join("viewlink").to_str().unwrap(), &text, NONCE);
            assert_eq!(names(&entries), vec!["inside.txt"]);
            assert_eq!(entries[0].kind, "file");
            // 子条目 URI 以点击的软链路径为前缀（与 sftp 车道的路径语义一致，
            // 不做 realpath），"上一级"按文本父路径回到软链所在目录。
            assert!(entries[0].uri.ends_with("/viewlink/inside.txt"));
        }

        #[test]
        fn failing_ls_skips_the_probe_and_propagates_the_exit_code() {
            let dir = tempfile::tempdir().unwrap();
            let (output, text) = run_list(&dir.path().join("does-not-exist"), None);
            assert!(!output.status.success());
            assert!(!text.contains(NONCE), "probe must not run when ls fails");
        }

        /// 只含 `ls` 与 `sh` 的 PATH：模拟没有 `timeout` 的远端（stock macOS）。
        fn minimal_path(bin: &Path, with_timeout: bool) -> String {
            for tool in ["ls", "sh"] {
                let real = Command::new("sh")
                    .arg("-c")
                    .arg(format!("command -v {tool}"))
                    .output()
                    .unwrap();
                let real = String::from_utf8_lossy(&real.stdout).trim().to_string();
                let _ = symlink(&real, bin.join(tool));
            }
            if with_timeout {
                // 假 timeout：记录首个参数后原样执行其余命令，证明走了 timeout 分支。
                let script = bin.join("timeout");
                std::fs::write(
                    &script,
                    format!(
                        "#!/bin/sh\necho \"$1\" > {}/timeout-arg\nshift\nexec \"$@\"\n",
                        bin.display()
                    ),
                )
                .unwrap();
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            bin.display().to_string()
        }

        #[test]
        fn probe_works_without_and_with_timeout_command() {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("fx");
            std::fs::create_dir(&root).unwrap();
            std::fs::create_dir(root.join("d")).unwrap();
            symlink("d", root.join("dl")).unwrap();

            // 无 timeout：走 else 分支，结果相同（降级为无墙钟上限，非无探测）。
            let bin = dir.path().join("bin-no-timeout");
            std::fs::create_dir(&bin).unwrap();
            let env_path = minimal_path(&bin, false);
            let (output, text) = run_list(&root, Some(&env_path));
            assert!(output.status.success());
            let entries = parse_listing_output(root.to_str().unwrap(), &text, NONCE);
            assert_eq!(entry(&entries, "dl").target_kind, Some("directory"));

            // 有 timeout：走 timeout 分支，且首个参数就是常量上限。
            let bin = dir.path().join("bin-timeout");
            std::fs::create_dir(&bin).unwrap();
            let env_path = minimal_path(&bin, true);
            let (output, text) = run_list(&root, Some(&env_path));
            assert!(output.status.success());
            let entries = parse_listing_output(root.to_str().unwrap(), &text, NONCE);
            assert_eq!(entry(&entries, "dl").target_kind, Some("directory"));
            let arg = std::fs::read_to_string(bin.join("timeout-arg")).unwrap();
            assert_eq!(arg.trim(), SYMLINK_PROBE_TIMEOUT_SECS.to_string());
        }

        #[test]
        fn probe_failure_never_fails_the_listing() {
            // timeout 命令存在但直接失败（如旧版 BusyBox 不认参数）：列表仍然
            // 成功，软链只是没有 targetKind（降级为改动前行为）。
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("fx");
            std::fs::create_dir(&root).unwrap();
            std::fs::create_dir(root.join("d")).unwrap();
            symlink("d", root.join("dl")).unwrap();

            let bin = dir.path().join("bin");
            std::fs::create_dir(&bin).unwrap();
            let env_path = minimal_path(&bin, false);
            let broken = bin.join("timeout");
            std::fs::write(
                &broken,
                "#!/bin/sh\necho 'timeout: invalid number' >&2\nexit 125\n",
            )
            .unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&broken, std::fs::Permissions::from_mode(0o755)).unwrap();

            let (output, text) = run_list(&root, Some(&env_path));
            assert!(
                output.status.success(),
                "probe failure must not fail the listing"
            );
            let entries = parse_listing_output(root.to_str().unwrap(), &text, NONCE);
            assert_eq!(entry(&entries, "dl").kind, "symlink");
            assert_eq!(entry(&entries, "dl").target_kind, None);
            assert_eq!(entry(&entries, "d").kind, "directory");
        }

        #[test]
        fn probe_count_is_capped() {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("fx");
            std::fs::create_dir(&root).unwrap();
            std::fs::create_dir(root.join("d")).unwrap();
            let total = SYMLINK_PROBE_MAX + 7;
            for index in 0..total {
                symlink("d", root.join(format!("l{index:05}"))).unwrap();
            }
            let (output, text) = run_list(&root, None);
            assert!(output.status.success());
            let entries = parse_listing_output(root.to_str().unwrap(), &text, NONCE);
            let links: Vec<_> = entries.iter().filter(|e| e.kind == "symlink").collect();
            assert_eq!(links.len(), total);
            let probed = links
                .iter()
                .filter(|e| e.target_kind == Some("directory"))
                .count();
            // 超出上限的软链保持无 targetKind（旧行为），上限内全部命中。
            assert_eq!(probed, SYMLINK_PROBE_MAX);
            assert_eq!(links.len() - probed, 7);
        }
    }
}
