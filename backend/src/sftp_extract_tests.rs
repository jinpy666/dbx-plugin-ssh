//! `sftp_tar_job` 脚本（真实 `sh` 实跑）与 `sftp_extract` 纯逻辑的单测。
//!
//! 脚本测试在本机 `/bin/sh`（以及存在时的 `dash`）上跑：本机是 macOS，没有
//! /proc，所以覆盖的是「pos 未知」分支；/proc 进度分支由 Linux 容器 smoke
//! （scripts/smoke_tar_lane_robust.py）覆盖。

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use crate::sftp_extract::{
    blind_budget, failure_message, plan_stage, required_free_bytes, Abort, JobEnd, ListSummary,
    Watchdog,
};
use crate::sftp_tar_job::{
    build_extract_command, build_list_command, build_probe_command, is_safe_stage_id,
    is_stageable_entry, parse_line, JobLine, LineBuffer, TarProbe,
};

static COUNTER: AtomicU32 = AtomicU32::new(0);

struct Sandbox {
    root: PathBuf,
}

impl Sandbox {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "dbx-tar-job-test-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(root.join("tmp")).unwrap();
        fs::create_dir_all(root.join("dest")).unwrap();
        Self { root }
    }
    fn tmp(&self) -> PathBuf {
        self.root.join("tmp")
    }
    fn dest(&self) -> PathBuf {
        self.root.join("dest")
    }
    fn path(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = Command::new("chmod")
            .arg("-R")
            .arg("u+rwX")
            .arg(&self.root)
            .status();
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn shells() -> Vec<&'static str> {
    let mut found = vec!["sh"];
    if Path::new("/bin/dash").exists() || Path::new("/usr/bin/dash").exists() {
        found.push("dash");
    }
    found
}

/// 造一个含若干文件的 tar（`top/…`），返回归档路径。
fn make_tar(sandbox: &Sandbox, name: &str, files: &[(&str, &str)]) -> PathBuf {
    let src = sandbox.path("src");
    for (rel, body) in files {
        let path = src.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }
    let archive = sandbox.path(name);
    let status = Command::new("tar")
        .arg("-cf")
        .arg(&archive)
        .arg("-C")
        .arg(&src)
        .arg("--")
        .arg("top")
        .status()
        .unwrap();
    assert!(status.success());
    archive
}

fn run_command(
    shell: &str,
    command: &str,
    sandbox: &Sandbox,
    path_prefix: Option<&Path>,
) -> Vec<String> {
    let mut cmd = Command::new(shell);
    cmd.arg("-c").arg(command).env("TMPDIR", sandbox.tmp());
    if let Some(prefix) = path_prefix {
        let path = format!(
            "{}:{}",
            prefix.display(),
            std::env::var("PATH").unwrap_or_default()
        );
        cmd.env("PATH", path);
    }
    let output = cmd.output().unwrap();
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::to_string)
        .collect()
}

fn exit_of(lines: &[String]) -> Option<i32> {
    lines.iter().rev().find_map(|line| match parse_line(line) {
        JobLine::Exit(code, _) => Some(code),
        _ => None,
    })
}

fn leftovers(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// 行协议
// ---------------------------------------------------------------------------

#[test]
fn parse_line_understands_the_protocol() {
    assert_eq!(parse_line("P 1048576"), JobLine::Beat(Some(1_048_576)));
    assert_eq!(parse_line("P -"), JobLine::Beat(None));
    assert_eq!(parse_line("M stage"), JobLine::Mode("stage".into()));
    assert_eq!(parse_line("G"), JobLine::Finalizing);
    assert_eq!(
        parse_line("L top/a b.txt"),
        JobLine::Member("top/a b.txt".into())
    );
    assert_eq!(parse_line("E tar: oops"), JobLine::Diag("tar: oops".into()));
    assert_eq!(parse_line("X 0"), JobLine::Exit(0, String::new()));
    assert_eq!(
        parse_line("X 70 cannot create a temporary directory"),
        JobLine::Exit(70, "cannot create a temporary directory".into())
    );
    // PTY 车道的 CRLF 与无关输出。
    assert_eq!(parse_line("X 0\r"), JobLine::Exit(0, String::new()));
    assert_eq!(parse_line("sudo: noise"), JobLine::Other);
    assert_eq!(parse_line("X nope"), JobLine::Other);
}

#[test]
fn line_buffer_reassembles_lines_split_across_chunks() {
    let mut buffer = LineBuffer::default();
    assert!(buffer.push(b"P 12").is_empty());
    assert_eq!(buffer.push(b"3\nM st"), vec!["P 123".to_string()]);
    assert_eq!(
        buffer.push(b"age\nX 0\n"),
        vec!["M stage".to_string(), "X 0".to_string()]
    );
    // 多字节字符被切在块边界中间也不丢。
    let text = "L 目录/文件.txt\n".as_bytes();
    let (head, tail) = text.split_at(5);
    assert!(buffer.push(head).is_empty());
    assert_eq!(buffer.push(tail), vec!["L 目录/文件.txt".to_string()]);
}

#[test]
fn commands_are_single_line_and_quote_every_user_value() {
    let hostile = "/tmp/evil'; touch /tmp/pwned #.tar";
    let list = build_list_command(hostile, false);
    let extract = build_extract_command(
        hostile,
        "/opt/my app",
        true,
        Some("abc123"),
        &["a b".into(), "it's".into()],
    );
    for command in [&list, &extract] {
        assert!(!command.contains('\n'), "csh 不允许引号内换行");
        assert!(command.starts_with("sh -c '"), "{command}");
        assert!(
            command.contains(r"'/tmp/evil'\''; touch /tmp/pwned #.tar'"),
            "{command}"
        );
    }
    assert!(
        extract.contains("'/opt/my app' 'z' 'abc123' 'a b' 'it'\\''s'"),
        "{extract}"
    );
    assert!(build_probe_command("/x y").ends_with("dbx-tar-probe '/x y'"));
}

#[test]
fn stage_ids_and_entries_are_validated() {
    assert!(is_safe_stage_id("0123456789abcdef"));
    for bad in ["", "-", "a/b", "a b", "..", "a;b", "$(x)"] {
        assert!(!is_safe_stage_id(bad), "{bad}");
    }
    assert!(!is_safe_stage_id(&"a".repeat(65)));
    for good in ["folder", "my dir", "-rf", ".hidden", "名字"] {
        assert!(is_stageable_entry(good), "{good}");
    }
    for bad in ["", ".", "..", "a/b", "a\nb", "a\rb", "a\u{7}b"] {
        assert!(!is_stageable_entry(bad), "{bad:?}");
    }
}

#[test]
fn plan_stage_requires_sane_entries() {
    let id = plan_stage(&["top".to_string()]).expect("plain entry stages");
    assert!(is_safe_stage_id(&id));
    assert!(plan_stage(&[]).is_none());
    assert!(plan_stage(&["ok".to_string(), "a\nb".to_string()]).is_none());
    let at_limit: Vec<String> = (0..32).map(|i| format!("e{i}")).collect();
    assert!(plan_stage(&at_limit).is_some());
    let many: Vec<String> = (0..33).map(|i| format!("e{i}")).collect();
    assert!(
        plan_stage(&many).is_none(),
        "条目过多退回直接解包（逐条 mv 太慢）"
    );
    assert!(
        plan_stage(&["x".repeat(40 * 1024)]).is_none(),
        "参数体积超限退回直接解包"
    );
}

// ---------------------------------------------------------------------------
// 列档校验汇总
// ---------------------------------------------------------------------------

#[test]
fn list_summary_streams_validation_and_top_entries() {
    let mut summary = ListSummary::default();
    for line in ["./top/", "./top/a.txt", "top/sub/b.txt", "other.txt"] {
        summary.add(line);
    }
    assert!(!summary.unsafe_member);
    assert_eq!(
        summary.top_entries,
        vec!["top".to_string(), "other.txt".to_string()]
    );
    assert_eq!(summary.members, 4);

    for hostile in ["/etc/passwd", "../x", "a/../../x", "./a/../b"] {
        let mut summary = ListSummary::default();
        summary.add("fine.txt");
        summary.add(hostile);
        assert!(summary.unsafe_member, "{hostile}");
    }
    // 含换行的成员名被协议切成两行：后半截仍逐行校验，失败关闭。
    let mut summary = ListSummary::default();
    for line in ["ok\n../evil".split('\n').collect::<Vec<_>>()].concat() {
        summary.add(line);
    }
    assert!(summary.unsafe_member);
}

// ---------------------------------------------------------------------------
// 看门狗：无进展而非总时长
// ---------------------------------------------------------------------------

#[test]
fn watchdog_never_trips_while_progress_advances_even_far_past_the_old_total_limit() {
    let t0 = Instant::now();
    let mut dog = Watchdog::new(Duration::from_secs(120), Some(1 << 30), t0);
    // 慢盘：每 2 s 前进一点，累计远超旧的固定 120 s 总时长。
    for tick in 1..=600u64 {
        let now = t0 + Duration::from_secs(tick * 2);
        dog.on_beat(Some(tick * 1024), now);
        assert!(dog.verdict(now).is_none(), "tick {tick}");
    }
    assert!(dog.progress_known());
}

#[test]
fn watchdog_trips_when_the_read_position_stops_moving() {
    let t0 = Instant::now();
    let mut dog = Watchdog::new(Duration::from_secs(120), Some(1 << 30), t0);
    dog.on_beat(Some(4096), t0 + Duration::from_secs(2));
    dog.on_beat(Some(8192), t0 + Duration::from_secs(4));
    // 之后位置钉死在 8192。
    for tick in 3..=60u64 {
        dog.on_beat(Some(8192), t0 + Duration::from_secs(tick * 2));
    }
    assert!(dog.verdict(t0 + Duration::from_secs(4 + 120)).is_none());
    let verdict = dog
        .verdict(t0 + Duration::from_secs(4 + 121))
        .expect("stalled");
    assert!(verdict.contains("no progress for 121s"), "{verdict}");
    assert!(verdict.contains("8192"), "{verdict}");
}

#[test]
fn watchdog_phase_change_counts_as_progress() {
    let t0 = Instant::now();
    let mut dog = Watchdog::new(Duration::from_secs(10), None, t0);
    dog.on_beat(Some(1), t0);
    dog.on_phase(t0 + Duration::from_secs(9));
    assert!(dog.verdict(t0 + Duration::from_secs(18)).is_none());
    assert!(dog.verdict(t0 + Duration::from_secs(20)).is_some());
}

#[test]
fn watchdog_without_proc_falls_back_to_a_size_scaled_total_budget() {
    let t0 = Instant::now();
    let size = 10u64 * 1024 * 1024 * 1024;
    let mut dog = Watchdog::new(Duration::from_secs(120), Some(size), t0);
    dog.on_beat(None, t0 + Duration::from_secs(2));
    assert!(!dog.progress_known());
    let budget = blind_budget(Some(size));
    // 10 GiB 按 2 MiB/s 保守速率 ≈ 5120 s + 300 s 基础：远大于旧的 120 s。
    assert_eq!(budget, Duration::from_secs(300 + size / (2 * 1024 * 1024)));
    assert!(dog.verdict(t0 + budget - Duration::from_secs(1)).is_none());
    assert!(dog.verdict(t0 + budget + Duration::from_secs(1)).is_some());
    // 封顶与未知大小。
    assert_eq!(blind_budget(Some(u64::MAX)), Duration::from_secs(4 * 3600));
    assert_eq!(blind_budget(None), Duration::from_secs(3600));
    // 没收到过任何心跳不由看门狗判（交给 exec 空闲超时）。
    let silent = Watchdog::new(Duration::from_secs(5), Some(1), t0);
    assert!(silent.verdict(t0 + Duration::from_secs(9999)).is_none());
}

#[test]
fn required_free_space_covers_archive_plus_unpacked_copy() {
    assert_eq!(required_free_bytes(0), 32 * 1024 * 1024);
    assert_eq!(
        required_free_bytes(1 << 30),
        2 * (1 << 30) + 32 * 1024 * 1024
    );
    assert_eq!(required_free_bytes(u64::MAX), u64::MAX);
}

#[test]
fn failure_messages_distinguish_cancel_stall_transport_and_exit_codes() {
    let end = |exit: Option<(i32, &str)>, abort: Option<Abort>, diag: &[&str]| JobEnd {
        exit: exit.map(|(code, message)| (code, message.to_string())),
        diag: diag.iter().map(|line| line.to_string()).collect(),
        abort,
    };
    assert_eq!(
        failure_message("extract", &end(Some((0, "")), None, &[]), "/a.tar", false),
        None
    );
    assert_eq!(
        failure_message(
            "extract",
            &end(None, Some(Abort::Cancelled), &[]),
            "/a.tar",
            false
        )
        .unwrap(),
        "extract cancelled"
    );
    let stalled = failure_message(
        "extract",
        &end(
            None,
            Some(Abort::Stalled("no progress for 121s".into())),
            &[],
        ),
        "/a.tar",
        false,
    )
    .unwrap();
    assert!(stalled.contains("stalled"), "{stalled}");
    assert!(
        stalled.contains("staging directory is removed"),
        "{stalled}"
    );
    assert!(stalled.contains("/a.tar"), "{stalled}");
    let direct = failure_message(
        "extract",
        &end(None, Some(Abort::Stalled("x".into())), &[]),
        "/a.tar",
        true,
    )
    .unwrap();
    assert!(direct.contains("left in place"), "{direct}");
    let transport = failure_message(
        "extract",
        &end(None, Some(Abort::Transport("connection reset".into())), &[]),
        "/a.tar",
        false,
    )
    .unwrap();
    assert!(
        transport.contains("connection reset") && transport.contains("retry"),
        "{transport}"
    );
    let bad = failure_message(
        "extract",
        &end(Some((2, "")), None, &["tar: Unexpected EOF in archive"]),
        "/a.tar",
        false,
    )
    .unwrap();
    assert_eq!(
        bad,
        "extract exited with status 2: tar: Unexpected EOF in archive"
    );
    // 缺 X 行（被信号杀死）绝不当成功。
    assert!(failure_message("extract", &end(None, None, &[]), "/a.tar", false).is_some());
}

// ---------------------------------------------------------------------------
// 脚本实跑
// ---------------------------------------------------------------------------

#[test]
fn list_script_reports_members_and_status() {
    for shell in shells() {
        let sandbox = Sandbox::new();
        let archive = make_tar(
            &sandbox,
            "a b's.tar",
            &[("top/a.txt", "A"), ("top/sub dir/b c.txt", "B")],
        );
        let lines = run_command(
            shell,
            &build_list_command(archive.to_str().unwrap(), false),
            &sandbox,
            None,
        );
        let members: Vec<_> = lines
            .iter()
            .filter_map(|line| match parse_line(line) {
                JobLine::Member(name) => Some(name),
                _ => None,
            })
            .collect();
        assert!(
            members.iter().any(|m| m.trim_end_matches('/') == "top"),
            "{shell}: {lines:?}"
        );
        assert!(
            members.contains(&"top/sub dir/b c.txt".to_string()),
            "{shell}: {lines:?}"
        );
        assert_eq!(exit_of(&lines), Some(0), "{shell}: {lines:?}");
        assert!(
            leftovers(&sandbox.tmp()).is_empty(),
            "{shell}: 临时目录必须清理"
        );
    }
}

#[test]
fn list_script_rejects_corrupt_and_missing_archives() {
    for shell in shells() {
        let sandbox = Sandbox::new();
        let corrupt = sandbox.path("bad.tar");
        fs::write(&corrupt, vec![b'x'; 4096]).unwrap();
        let lines = run_command(
            shell,
            &build_list_command(corrupt.to_str().unwrap(), false),
            &sandbox,
            None,
        );
        assert_ne!(exit_of(&lines), Some(0), "{shell}: {lines:?}");
        assert!(
            !lines.iter().any(|line| line.starts_with("L ")),
            "{shell}: 失败的列档不得输出成员"
        );

        let lines = run_command(
            shell,
            &build_list_command("/nonexistent/x.tar", false),
            &sandbox,
            None,
        );
        assert_eq!(exit_of(&lines), Some(66), "{shell}: {lines:?}");
        assert!(leftovers(&sandbox.tmp()).is_empty());
    }
}

#[test]
fn hostile_names_never_reach_shell_syntax() {
    let sandbox = Sandbox::new();
    let marker = sandbox.path("pwned");
    let evil = format!(
        "{}/x'; touch {}; echo '.tar",
        sandbox.root.display(),
        marker.display()
    );
    let lines = run_command("sh", &build_list_command(&evil, false), &sandbox, None);
    assert_eq!(exit_of(&lines), Some(66), "{lines:?}");
    assert!(!marker.exists(), "注入的命令被执行了");
    let dest = format!(
        "{}/d'; touch {}; echo '",
        sandbox.dest().display(),
        marker.display()
    );
    let lines = run_command(
        "sh",
        &build_extract_command(
            &evil,
            &dest,
            false,
            Some("abc"),
            &[format!("e'; touch {}; echo '", marker.display())],
        ),
        &sandbox,
        None,
    );
    assert_eq!(exit_of(&lines), Some(66), "{lines:?}");
    assert!(!marker.exists(), "注入的命令被执行了");
}

#[test]
fn extract_stages_then_moves_top_level_entries_into_place() {
    for shell in shells() {
        let sandbox = Sandbox::new();
        let archive = make_tar(
            &sandbox,
            "pack.tar",
            &[("top/a.txt", "A"), ("top/sub dir/b c.txt", "B")],
        );
        let command = build_extract_command(
            archive.to_str().unwrap(),
            sandbox.dest().to_str().unwrap(),
            false,
            Some("stage0001"),
            &["top".to_string()],
        );
        let lines = run_command(shell, &command, &sandbox, None);
        assert!(lines.contains(&"M stage".to_string()), "{shell}: {lines:?}");
        assert!(lines.contains(&"G".to_string()), "{shell}: {lines:?}");
        assert_eq!(exit_of(&lines), Some(0), "{shell}: {lines:?}");
        assert_eq!(
            fs::read_to_string(sandbox.dest().join("top/a.txt")).unwrap(),
            "A"
        );
        assert_eq!(
            fs::read_to_string(sandbox.dest().join("top/sub dir/b c.txt")).unwrap(),
            "B"
        );
        assert_eq!(
            leftovers(&sandbox.dest()),
            vec!["top".to_string()],
            "{shell}: 暂存目录必须消失"
        );
        assert!(
            leftovers(&sandbox.tmp()).is_empty(),
            "{shell}: 临时目录必须清理"
        );
    }
}

#[test]
fn extract_merges_directly_when_a_top_level_entry_already_exists() {
    for shell in shells() {
        let sandbox = Sandbox::new();
        let archive = make_tar(&sandbox, "pack.tar", &[("top/a.txt", "NEW")]);
        fs::create_dir_all(sandbox.dest().join("top")).unwrap();
        fs::write(sandbox.dest().join("top/a.txt"), "OLD").unwrap();
        fs::write(sandbox.dest().join("top/keep.txt"), "KEEP").unwrap();
        let command = build_extract_command(
            archive.to_str().unwrap(),
            sandbox.dest().to_str().unwrap(),
            false,
            Some("stage0002"),
            &["top".to_string()],
        );
        let lines = run_command(shell, &command, &sandbox, None);
        assert!(
            lines.contains(&"M direct".to_string()),
            "{shell}: {lines:?}"
        );
        assert_eq!(exit_of(&lines), Some(0), "{shell}: {lines:?}");
        assert_eq!(
            fs::read_to_string(sandbox.dest().join("top/a.txt")).unwrap(),
            "NEW"
        );
        assert_eq!(
            fs::read_to_string(sandbox.dest().join("top/keep.txt")).unwrap(),
            "KEEP"
        );
        assert_eq!(leftovers(&sandbox.dest()), vec!["top".to_string()]);
    }
}

#[test]
fn failed_extraction_leaves_no_half_unpacked_folder() {
    for shell in shells() {
        let sandbox = Sandbox::new();
        let archive = make_tar(
            &sandbox,
            "pack.tar",
            &[("top/a.txt", &"A".repeat(200_000)), ("top/z.txt", "Z")],
        );
        // 截断归档：tar 能开始解包，但中途 EOF。
        let bytes = fs::read(&archive).unwrap();
        fs::write(&archive, &bytes[..bytes.len() / 2]).unwrap();
        let command = build_extract_command(
            archive.to_str().unwrap(),
            sandbox.dest().to_str().unwrap(),
            false,
            Some("stage0003"),
            &["top".to_string()],
        );
        let lines = run_command(shell, &command, &sandbox, None);
        assert_ne!(exit_of(&lines), Some(0), "{shell}: {lines:?}");
        assert!(
            lines.iter().any(|line| line == "M stage"),
            "{shell}: {lines:?}"
        );
        assert!(
            leftovers(&sandbox.dest()).is_empty(),
            "{shell}: 目标里不得留半个文件夹: {:?}",
            leftovers(&sandbox.dest())
        );
        assert!(leftovers(&sandbox.tmp()).is_empty());
    }
}

/// 假 tar：记录 pid 后卡住（或自我暂停），模拟慢盘/挂死的服务器。
#[cfg(unix)]
fn fake_tar_dir(sandbox: &Sandbox, stop_self: bool, kill_parent: bool) -> PathBuf {
    let bin = sandbox.path("bin");
    fs::create_dir_all(&bin).unwrap();
    let pid_file = sandbox.path("fake-tar.pid");
    let kill_parent = if kill_parent { "kill -9 $PPID\n" } else { "" };
    let body = if stop_self {
        format!(
            "#!/bin/sh\necho $$ >{}\n{kill_parent}kill -STOP $$\nsleep 300\n",
            pid_file.display()
        )
    } else {
        format!(
            "#!/bin/sh\necho $$ >{}\n{kill_parent}exec sleep 300\n",
            pid_file.display()
        )
    };
    let script = bin.join("tar");
    fs::write(&script, body).unwrap();
    Command::new("chmod")
        .arg("+x")
        .arg(&script)
        .status()
        .unwrap();
    bin
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    Command::new("kill")
        .arg("-0")
        .arg(pid.to_string())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

/// 测试失败（panic）时也不留下后台进程：杀监工与假 tar。
#[cfg(unix)]
struct ProcessGuard {
    child: std::process::Child,
    pid_file: PathBuf,
}

#[cfg(unix)]
impl Drop for ProcessGuard {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Ok(text) = fs::read_to_string(&self.pid_file) {
            if let Ok(pid) = text.trim().parse::<u32>() {
                let _ = Command::new("kill")
                    .arg("-CONT")
                    .arg(pid.to_string())
                    .stderr(Stdio::null())
                    .status();
                let _ = Command::new("kill")
                    .arg("-9")
                    .arg(pid.to_string())
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }
}

#[cfg(unix)]
fn abort_scenario(shell: &str, stop_self: bool) {
    abort_scenario_with(shell, stop_self, false);
}

/// `kill_parent`：假 tar 起来就把监工子 shell（它的父进程）KILL 掉——复现 macOS sshd
/// 断开时整组收 HUP、写 code 的子 shell 先死的情形；脚本不得因此白等 10 s。
#[cfg(unix)]
fn abort_scenario_with(shell: &str, stop_self: bool, kill_parent: bool) {
    let sandbox = Sandbox::new();
    let archive = make_tar(&sandbox, "pack.tar", &[("top/a.txt", "A")]);
    let bin = fake_tar_dir(&sandbox, stop_self, kill_parent);
    let command = build_extract_command(
        archive.to_str().unwrap(),
        sandbox.dest().to_str().unwrap(),
        false,
        Some("stage0004"),
        &["top".to_string()],
    );
    let path = format!(
        "{}:{}",
        bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let mut child = Command::new(shell)
        .arg("-c")
        .arg(&command)
        .env("TMPDIR", sandbox.tmp())
        .env("PATH", path)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut guard = ProcessGuard {
        child,
        pid_file: sandbox.path("fake-tar.pid"),
    };
    let child = &mut guard.child;
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "M stage", "{shell}");
    // 等假 tar 起来并记下 pid。
    let pid_file = sandbox.path("fake-tar.pid");
    let started = Instant::now();
    let pid: u32 = loop {
        if let Ok(text) = fs::read_to_string(&pid_file) {
            if let Ok(pid) = text.trim().parse() {
                break pid;
            }
        }
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "fake tar did not start"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(process_alive(pid));
    assert!(sandbox.dest().join(".dbx-extract-stage0004").is_dir());
    // 模拟 sidecar 取消/断网：读端关闭 → 下一次心跳（~2 s）撞上断管。
    drop(stdout);
    let waited = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        assert!(
            waited.elapsed() < Duration::from_secs(30),
            "{shell}: 监工没有在断管后退出"
        );
        std::thread::sleep(Duration::from_millis(100));
    };
    assert!(!status.success(), "abort 路径退出码非 0");
    // 心跳 ≤2 s + 杀 tar 的几百 ms；旧的「等 $T/code」写法在子 shell 先死时要白等 10 s+。
    assert!(
        waited.elapsed() < Duration::from_secs(8),
        "{shell}: abort 耗时 {:?}，不该等满 10 s",
        waited.elapsed()
    );
    assert!(
        !process_alive(pid),
        "{shell}: 远端 tar 必须被杀掉（stop_self={stop_self}）"
    );
    assert!(
        leftovers(&sandbox.dest()).is_empty(),
        "{shell}: 暂存目录必须清理: {:?}",
        leftovers(&sandbox.dest())
    );
    assert!(
        leftovers(&sandbox.tmp()).is_empty(),
        "{shell}: 临时目录必须清理"
    );
}

#[cfg(unix)]
#[test]
fn broken_pipe_kills_tar_and_removes_staging() {
    for shell in shells() {
        abort_scenario(shell, false);
    }
}

#[cfg(unix)]
#[test]
fn broken_pipe_still_cleans_up_fast_when_the_supervisor_subshell_died_first() {
    for shell in shells() {
        abort_scenario_with(shell, false, true);
    }
}

#[cfg(unix)]
#[test]
fn broken_pipe_also_reaps_a_stopped_tar() {
    // SIGSTOP 的进程收不到 TERM 直到 CONT——脚本必须两个都发。
    for shell in shells() {
        abort_scenario(shell, true);
    }
}

#[test]
fn probe_script_self_tests_the_local_tar() {
    let sandbox = Sandbox::new();
    let lines = run_command(
        "sh",
        &build_probe_command(sandbox.dest().join("not/yet/there").to_str().unwrap()),
        &sandbox,
        None,
    );
    let probe = TarProbe::from_output(&lines.join("\n"));
    assert!(probe.present, "{lines:?}");
    assert!(probe.supported(), "{lines:?}");
    assert!(probe.gzip, "{lines:?}");
    assert!(
        probe.free_kib.unwrap_or(0) > 0,
        "目标不存在时应向上找到现有祖先目录: {lines:?}"
    );
    assert_ne!(probe.flavor(), "", "{lines:?}");
    assert!(leftovers(&sandbox.tmp()).is_empty());
}

#[cfg(unix)]
#[test]
fn probe_reports_a_missing_tar_without_failing() {
    let sandbox = Sandbox::new();
    // PATH 里只放 sh 需要的最小目录：没有 tar。
    let empty = sandbox.path("emptybin");
    fs::create_dir_all(&empty).unwrap();
    let sh = Command::new("sh")
        .arg("-c")
        .arg("command -v sh")
        .output()
        .unwrap();
    let sh_path = String::from_utf8_lossy(&sh.stdout).trim().to_string();
    let command = build_probe_command("/tmp");
    let output = Command::new(&sh_path)
        .arg("-c")
        .arg(&command)
        .env("PATH", &empty)
        .env("TMPDIR", sandbox.tmp())
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&output.stdout).to_string();
    // 没有 mktemp/tar 时脚本要么报 X 70 要么报 T 0，但绝不能当作支持。
    let probe = TarProbe::from_output(&text);
    assert!(!probe.supported(), "{text}");
}

#[test]
fn tar_probe_flavors_are_recognised() {
    let flavor = |version: &str| {
        TarProbe {
            version: version.to_string(),
            ..Default::default()
        }
        .flavor()
    };
    assert_eq!(flavor("tar (GNU tar) 1.34 Copyright"), "gnu");
    assert_eq!(flavor("bsdtar 3.5.3 - libarchive 3.5.3 zlib/1.2.11"), "bsd");
    assert_eq!(
        flavor(
            "tar: unrecognized option '--version' BusyBox v1.36.1 (2024-01-01) multi-call binary."
        ),
        "busybox"
    );
    assert_eq!(flavor("mystery"), "unknown");
    let parsed = TarProbe::from_output("V GNU tar\nT 1\nC 1\nZ 0\nF 1\nD 2048\nX 0\n");
    assert!(parsed.supported() && parsed.progress && !parsed.gzip);
    assert_eq!(parsed.free_kib, Some(2048));
    assert_eq!(TarProbe::from_output("D -\n").free_kib, None);
}
