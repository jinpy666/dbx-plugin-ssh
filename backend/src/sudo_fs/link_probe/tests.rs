// issue #330：sudo 车道软链目标探测的单测。分三层：纯解析/命令构造、注入防护
// 与降级，以及把生成的命令交给本机 `sh -c` 在临时目录里真正执行的端到端用例。
use super::*;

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
