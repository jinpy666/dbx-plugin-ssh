//! 远端 tar 作业（列档 / 解包 / 能力探测）的 shell 脚本与行协议。
//!
//! 为什么不是一条 `tar -xzf` 直接 exec：整包车道（folderArchive）与右键
//! 解包都曾是「一次 exec + 固定 120 s 总时长超时」——大归档（数 GB、gzip、
//! 慢盘）必然超时，超时后 sidecar 只关 channel，**远端 tar 仍在后台继续写**
//! （无 PTY 时关 channel 不发信号），用户看到失败、文件却还在悄悄增长。
//!
//! 现在远端跑一个小的 POSIX sh「监工」脚本：
//! - tar 在子 shell 里跑，stdin 是脚本打开的 fd 3（归档）。fd 3 与 tar（及
//!   gzip 子进程）共享同一个 open file description，所以 Linux 上
//!   `/proc/<脚本 pid>/fdinfo/3` 的 `pos` 就是「已读归档字节数」——对 `.tar`
//!   与 `.tar.gz` 都准确，且不依赖任何额外工具；
//! - 脚本每 ~2 s 打印一行心跳 `P <pos|->`，sidecar 据此判「无进展」而非
//!   「总时长」；没有 /proc 的服务器（macOS/BSD）心跳里 pos 为 `-`，退化为
//!   随归档大小放宽的总预算；
//! - stdout 管道断开（sidecar 取消/超时/断网）→ 下一次心跳触发 SIGPIPE/HUP
//!   陷阱：杀掉 tar（先 TERM+CONT，兜底 KILL）、清暂存目录与临时目录后退出，
//!   不留后台写盘进程；
//! - 成败只认脚本自己打印的 `X <code>` 行——SSH 通道退出码在被信号杀死时
//!   缺失（旧实现里会被 `unwrap_or(0)` 当成功）。
//!
//! 解包默认先解到目标目录下的 `.dbx-extract-<id>` 暂存目录，成功后把顶层
//! 条目 `mv` 进位（同文件系统 rename，O(1)）；任何失败/取消只需删暂存目录，
//! 目标目录里不会出现「半个文件夹」。目标里已有同名顶层条目（合并覆盖语义）
//! 时无法原子化，退回直接解包，中途失败的残留由「归档保留 + 幂等重解」兜底。
//!
//! 脚本是**静态**文本，用户可控值（路径、顶层条目名）一律作为位置参数经
//! `shell_quote` 传入，从不拼进脚本语法位；每行以 `;` 或 `then`/`do`/`{`
//! 结尾，运行时折成单行（csh/tcsh 登录 shell 不允许引号内换行）。

use crate::exec::shell_quote;

/// 公共前导：临时目录、陷阱、心跳与监工。调用方已设置 `A D Z I`。
///
/// `nap` 的单位是 1/100 s：起步 8 次 20 ms 短睡（几十毫秒内跑完的小归档不为
/// 轮询粒度多付 100 ms+），之后 100 ms；不支持小数 sleep 的系统退化为整秒。
///
/// 等 tar 退出看的是 tar 进程本身（`kill -0`），**不是** `$T/code`：写 code 的监工
/// 子 shell 可能先于 tar 被信号带走（macOS sshd 在客户端断开时会把 HUP 发给整个
/// 会话进程组，子 shell 默认处置即死，永远不会写 code——旧写法会白等满 10 s 才走
/// kill -9，实测 smoke 里清理比 12 s 观察窗口还慢）。
///
/// 读 pid/退出码一律用 `read` 内建而非 `$(cat …)`：管道断开后失败的 `echo`
/// 会把那行心跳留在 bash 的 stdio 缓冲里，随后 fork 的命令替换子进程会把它
/// 当输出刷出来，污染 `$(…)` 的结果（pid 变成 `123\nP -`，kill 失败、远端
/// tar 残留——单测真实复现过）。
const PRELUDE: &str = r#"
T=$(mktemp -d "${TMPDIR:-/tmp}/dbx-tar.XXXXXX" 2>/dev/null);
if [ -z "$T" ]; then echo "X 70 cannot create a temporary directory"; exit 0; fi;
M=direct; X=$D; PD=; NN=0;
nap() {
NN=$((NN+1));
if [ "$NN" -le 8 ]; then
if sleep 0.02 2>/dev/null; then U=2; else sleep 1; U=100; fi;
elif sleep 0.1 2>/dev/null; then U=10; else sleep 1; U=100; fi;
};
cleanup() {
if [ "$M" = stage ] && [ -d "$X" ]; then chmod -R u+rwX "$X" 2>/dev/null; rm -rf "$X"; fi;
rm -rf "$T";
};
stop() {
if [ -s "$T/pid" ]; then read -r PD <"$T/pid"; kill "$PD" 2>/dev/null; kill -CONT "$PD" 2>/dev/null; fi;
W=0;
while [ -n "$PD" ] && kill -0 "$PD" 2>/dev/null && [ "$W" -lt 1000 ]; do nap; W=$((W+U)); done;
if [ -n "$PD" ] && kill -0 "$PD" 2>/dev/null; then kill -9 "$PD" 2>/dev/null; sleep 1; fi;
};
abort() {
trap - PIPE HUP INT TERM;
stop;
cleanup;
exit 1;
};
trap abort HUP INT TERM PIPE;
beat() {
Q=-;
if [ -r "/proc/$$/fdinfo/3" ]; then
while read -r K Y; do if [ "$K" = "pos:" ]; then Q=$Y; fi; done <"/proc/$$/fdinfo/3";
fi;
echo "P $Q" || abort;
};
run() {
( sh -c 'echo $$ >"$1"; shift; exec "$@"' sh "$T/pid" "$@" <&3 >"$T/out" 2>"$T/err"; echo $? >"$T/code.n"; mv "$T/code.n" "$T/code" ) &
R=0;
while [ ! -f "$T/code" ]; do
nap; R=$((R+U));
if [ "$R" -ge 200 ]; then R=0; beat; fi;
done;
read -r C <"$T/code";
};
if [ ! -f "$A" ] || [ ! -r "$A" ]; then echo "X 66 cannot read archive"; cleanup; exit 0; fi;
"#;

/// 列档：`$1`=归档 `$2`=z 标志（`z`/`n`）。输出 `L <成员名>`（成功才输出）、
/// `E <stderr 末 20 行>`、`X <code>`。
const LIST_BODY: &str = r#"
exec 3<"$A";
F=-tf; if [ "$Z" = z ]; then F=-tzf; fi;
run tar "$F" -;
if [ "$C" = 0 ]; then sed 's/^/L /' "$T/out"; fi;
tail -n 20 "$T/err" | sed 's/^/E /';
cleanup;
echo "X $C";
"#;

/// 解包：`$1`=归档 `$2`=目标目录 `$3`=z 标志 `$4`=暂存 id（`-`=禁用暂存）
/// `$5..`=顶层条目名（暂存模式进位用）。输出 `M stage|direct`、心跳、
/// `E ...`、`X <code>`。
const EXTRACT_BODY: &str = r#"
mkdir -p "$D" || { echo "X 73 cannot create destination"; cleanup; exit 0; };
if [ "$I" != - ] && [ "$#" -gt 0 ]; then
M=stage;
for E in "$@"; do if [ -e "$D/$E" ] || [ -L "$D/$E" ]; then M=direct; fi; done;
fi;
if [ "$M" = stage ]; then
X="$D/.dbx-extract-$I";
mkdir "$X" || { echo "X 73 cannot create staging directory"; M=direct; cleanup; exit 0; };
fi;
echo "M $M";
exec 3<"$A";
F=-xf; if [ "$Z" = z ]; then F=-xzf; fi;
run tar "$F" - -C "$X" --;
if [ "$C" = 0 ] && [ "$M" = stage ]; then
echo "G";
for E in "$@"; do
if [ -e "$D/$E" ] || [ -L "$D/$E" ]; then C=75; echo "destination appeared during extraction: $E" >>"$T/err"; break; fi;
mv -- "$X/$E" "$D/$E" || { C=76; echo "could not move into place: $E" >>"$T/err"; break; };
done;
fi;
tail -n 20 "$T/err" | sed 's/^/E /';
cleanup;
echo "X $C";
"#;

/// 能力探测：`$1`=目标目录。完整走一遍「建档 → 列档 → 解包」（与真实作业
/// 同样的 `-f - -C -- ` 形态），再报告 gzip 往返、/proc 进度与可用空间。
/// 输出 `V <版本文本>`、`T 0|1`、`C 0|1`、`Z 0|1`、`F 0|1`、`D <KiB|->`。
const PROBE_SCRIPT: &str = r#"
D=$1;
T=$(mktemp -d "${TMPDIR:-/tmp}/dbx-probe.XXXXXX" 2>/dev/null);
if [ -z "$T" ]; then echo "X 70 cannot create a temporary directory"; exit 0; fi;
if command -v tar >/dev/null 2>&1; then echo "T 1"; else echo "T 0"; rm -rf "$T"; echo "X 0"; exit 0; fi;
echo "V $(tar --version 2>&1 | head -n 3 | tr '\n' ' ')";
OK=0;
if mkdir "$T/s" "$T/o" "$T/z" && echo dbx >"$T/s/f" && tar -cf "$T/a.tar" -C "$T/s" -- f >/dev/null 2>&1 && tar -tf - <"$T/a.tar" >"$T/l" 2>/dev/null && tar -xf - -C "$T/o" -- <"$T/a.tar" >/dev/null 2>&1 && [ -f "$T/o/f" ]; then OK=1; fi;
echo "C $OK";
G=0;
if [ "$OK" = 1 ] && tar -czf "$T/a.tgz" -C "$T/s" -- f >/dev/null 2>&1 && tar -xzf - -C "$T/z" -- <"$T/a.tgz" >/dev/null 2>&1 && [ -f "$T/z/f" ]; then G=1; fi;
echo "Z $G";
exec 3<"$T/a.tar";
if [ -r "/proc/$$/fdinfo/3" ]; then echo "F 1"; else echo "F 0"; fi;
exec 3<&-;
while [ ! -d "$D" ] && [ "$D" != / ] && [ "$D" != . ]; do D=$(dirname "$D"); done;
Y=$(df -kP "$D" 2>/dev/null | tail -n 1);
set -- $Y;
echo "D ${4:--}";
rm -rf "$T";
echo "X 0";
"#;

/// 折成单行：丢注释与空行，行间用空格连接（脚本按「行尾 `;` 或关键字」书写，
/// 折行不改语义；测试里用真实 `sh` 校验）。
fn one_line(script: &str) -> String {
    script
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .collect::<Vec<_>>()
        .join(" ")
}

fn z_flag(compressed: bool) -> &'static str {
    if compressed {
        "z"
    } else {
        "n"
    }
}

fn job_command(prelude_vars: &str, body: &str, args: &[String]) -> String {
    let script = one_line(&format!("{prelude_vars}\n{PRELUDE}\n{body}"));
    let mut command = format!("sh -c {} dbx-tar-job", shell_quote(&script));
    for arg in args {
        command.push(' ');
        command.push_str(&shell_quote(arg));
    }
    command
}

/// 列档命令。
pub(crate) fn build_list_command(archive: &str, compressed: bool) -> String {
    job_command(
        "A=$1; Z=$2; D=/; I=-; shift 2;",
        LIST_BODY,
        &[archive.to_string(), z_flag(compressed).to_string()],
    )
}

/// 解包命令。`stage_id` 为 `Some` 且所有 `top_entries` 都在目标下不存在时，
/// 脚本在 `<dest>/.dbx-extract-<id>` 暂存后进位；否则直接解到目标目录。
pub(crate) fn build_extract_command(
    archive: &str,
    destination: &str,
    compressed: bool,
    stage_id: Option<&str>,
    top_entries: &[String],
) -> String {
    let mut args = vec![
        archive.to_string(),
        destination.to_string(),
        z_flag(compressed).to_string(),
        stage_id.unwrap_or("-").to_string(),
    ];
    args.extend(top_entries.iter().cloned());
    job_command("A=$1; D=$2; Z=$3; I=$4; shift 4;", EXTRACT_BODY, &args)
}

/// 探测命令。
pub(crate) fn build_probe_command(destination: &str) -> String {
    format!(
        "sh -c {} dbx-tar-probe {}",
        shell_quote(&one_line(PROBE_SCRIPT)),
        shell_quote(destination)
    )
}

/// 暂存 id 必须是安全的路径片段（脚本会 `rm -rf "$D/.dbx-extract-$I"`）。
pub(crate) fn is_safe_stage_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        && id != "-"
}

/// 顶层条目名能否安全走「暂存后进位」：作为位置参数传递没有注入问题，但
/// 控制字符会让列档行协议失真，`.`/`..`/空名没有意义。
pub(crate) fn is_stageable_entry(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.chars().any(char::is_control)
}

/// 一行远端输出的语义。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum JobLine {
    /// 心跳：已读归档字节数；`None` = 服务器无 /proc，进度未知。
    Beat(Option<u64>),
    /// 作业模式：`stage` / `direct`。
    Mode(String),
    /// 进入收尾（顶层条目进位）。
    Finalizing,
    /// 列档成员名。
    Member(String),
    /// tar stderr 末行。
    Diag(String),
    /// 终态：脚本自己的退出码（`0` 才算成功）与可选说明。
    Exit(i32, String),
    /// 探测：键 + 值。
    Probe(char, String),
    /// 其它（sudo 提示回显等），忽略。
    Other,
}

pub(crate) fn parse_line(line: &str) -> JobLine {
    let line = line.trim_end_matches('\r');
    let (tag, rest) = match line.split_once(' ') {
        Some((tag, rest)) => (tag, rest),
        None => (line, ""),
    };
    match tag {
        "P" => JobLine::Beat(rest.trim().parse::<u64>().ok()),
        "M" => JobLine::Mode(rest.trim().to_string()),
        "G" if rest.is_empty() => JobLine::Finalizing,
        "L" => JobLine::Member(rest.to_string()),
        "E" => JobLine::Diag(rest.to_string()),
        "X" => {
            let (code, message) = rest.split_once(' ').unwrap_or((rest, ""));
            match code.trim().parse::<i32>() {
                Ok(code) => JobLine::Exit(code, message.trim().to_string()),
                Err(_) => JobLine::Other,
            }
        }
        "V" | "T" | "C" | "Z" | "F" | "D" => {
            JobLine::Probe(tag.chars().next().unwrap_or('?'), rest.trim().to_string())
        }
        _ => JobLine::Other,
    }
}

/// 把任意切分的 stdout 块还原成完整行（块边界可落在行中间）。
#[derive(Default)]
pub(crate) struct LineBuffer {
    pending: Vec<u8>,
}

impl LineBuffer {
    pub(crate) fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(chunk);
        let mut lines: Vec<String> = Vec::with_capacity(4);
        while let Some(index) = self.pending.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.pending.drain(..=index).collect();
            lines.push(String::from_utf8_lossy(&line[..line.len() - 1]).into_owned());
        }
        lines
    }
}

/// 探测结果。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct TarProbe {
    pub present: bool,
    pub round_trip: bool,
    pub gzip: bool,
    pub progress: bool,
    pub version: String,
    pub free_kib: Option<u64>,
}

impl TarProbe {
    pub(crate) fn from_output(output: &str) -> Self {
        let mut probe = TarProbe::default();
        for line in output.lines() {
            if let JobLine::Probe(key, value) = parse_line(line) {
                match key {
                    'T' => probe.present = value == "1",
                    'C' => probe.round_trip = value == "1",
                    'Z' => probe.gzip = value == "1",
                    'F' => probe.progress = value == "1",
                    'V' => probe.version = value,
                    'D' => probe.free_kib = value.parse().ok(),
                    _ => {}
                }
            }
        }
        probe
    }

    /// `gnu` / `bsd` / `busybox` / `unknown`。
    pub(crate) fn flavor(&self) -> &'static str {
        let version = self.version.to_ascii_lowercase();
        if version.contains("busybox") {
            "busybox"
        } else if version.contains("gnu tar") {
            "gnu"
        } else if version.contains("bsdtar") || version.contains("libarchive") {
            "bsd"
        } else {
            "unknown"
        }
    }

    pub(crate) fn supported(&self) -> bool {
        self.present && self.round_trip
    }
}
