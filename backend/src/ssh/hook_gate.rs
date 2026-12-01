//! #108 堡垒机兼容：自动向 PTY 键入 hook 之前的「正向证据」门。
//!
//! 会话打开后，插件会在 shell 提示符出现时向 PTY 键入一行 OSC 7 hook 安装
//! 脚本（目录跟随 / 提示符换行修复），以及（用户显式开启目录跟随时）立即键入。
//! 对普通 sshd 这是安全的——键入的字节被 readline 当命令行执行。但在堡垒机
//! （登录后先出主机菜单、二次验证码、Opt> 提示符……）上，同一行字节会被菜单
//! 脚本当成「选择」：无效输入刷屏重绘，甚至落进「默认/上次连接的主机」，
//! 表现为「列表一闪而过、自动进入固定一台」（复现与证据见
//! `docs/BASTION_COMPAT.zh-CN.md`，`scripts/smoke_bastion.py`）。
//!
//! 本模块只看会话启动阶段被扣住的输出（横幅 + 提示符），不发任何字节：
//!
//! * [`StartupEvidence::Menu`]：出现菜单/二次输入特征——编号选项列表、「请输入/
//!   请选择/Opt>」类提示、以冒号收尾的输入提示（`Password:`、`请输入序号：`）。
//!   无论其后提示符长什么样，一律不自动键入。
//! * [`StartupEvidence::Shell`]：shell 提示符的正向证据——尾巴形似提示符
//!   （`$ # % > ❯` + 空格，或 powerline/箭头字形），或输出里带 shell 提示符才会
//!   发的终端序列（标题 OSC 0/2、cwd OSC 7、OSC 133、`ESC[?2004h` 括号粘贴）。
//! * [`StartupEvidence::Unknown`]：两者都没有——隐式安装一律放弃（fail-closed）。
//!
//! 隐式安装（探测完成/提示符静默/兜底超时/用户先输入）要求 `Shell`；用户显式
//! 开启目录跟随只在判为 `Menu` 时拒绝（显式意图 + 未见菜单特征 = 放行）。

use super::terminal_stream::{ends_with_prompt_tail, tail_looks_like_prompt};
use super::*;

/// 只看缓冲末尾这么多字节：横幅可能很长，菜单/提示符特征都在最后几屏。
const EVIDENCE_WINDOW: usize = 8 * 1024;
/// 编号选项行扫描范围（提示符之前的最后 N 个可见行）：菜单的选项列表紧贴提示符，
/// 而 MOTD 里偶发的编号内容后面通常还跟着别的行，扫得太远会把普通服务器误判成菜单。
const OPTION_SCAN_LINES: usize = 12;
/// 横幅关键词扫描范围（最后 N 个可见行）。
const BANNER_SCAN_LINES: usize = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum StartupEvidence {
    Shell,
    Menu,
    Unknown,
}

struct Scan {
    /// 去掉终端控制序列后的可见文本。
    visible: String,
    /// 出现过只有 shell 提示符/readline 才会发的序列。
    integration: bool,
}

fn scan(output: &[u8]) -> Scan {
    let start = output.len().saturating_sub(EVIDENCE_WINDOW);
    let bytes = &output[start..];
    let mut visible = Vec::with_capacity(bytes.len());
    let mut integration = false;
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != 0x1b {
            visible.push(bytes[index]);
            index += 1;
            continue;
        }
        index += 1;
        match bytes.get(index) {
            Some(b'[') => {
                index += 1;
                let params_start = index;
                while index < bytes.len() && !(0x40..=0x7e).contains(&bytes[index]) {
                    index += 1;
                }
                if bytes.get(index) == Some(&b'h') && &bytes[params_start..index] == b"?2004" {
                    integration = true;
                }
                index += 1;
            }
            Some(b']') => {
                index += 1;
                let code_start = index;
                while index < bytes.len() && bytes[index] != 0x07 && bytes[index] != 0x1b {
                    index += 1;
                }
                let body = &bytes[code_start..index.min(bytes.len())];
                let code = body.split(|byte| *byte == b';').next().unwrap_or_default();
                if matches!(code, b"0" | b"1" | b"2" | b"7" | b"133" | b"633" | b"1337") {
                    integration = true;
                }
                match bytes.get(index) {
                    Some(0x1b) => index += 2, // ESC \ （ST）
                    Some(_) => index += 1,    // BEL
                    None => {}
                }
            }
            // 字符集选择等三字节序列：ESC ( B
            Some(b'(' | b')' | b'*' | b'+' | b'#') => index += 2,
            Some(_) => index += 1,
            None => {}
        }
    }
    Scan {
        visible: String::from_utf8_lossy(&visible).into_owned(),
        integration,
    }
}

/// `1) web-01`、`[2] db`、`3. x`、`4、x`、`5:  x` 或 `6   x`（两个以上空格的表格式）。
fn numbered_option_line(line: &str) -> bool {
    let line = line.trim_start();
    let line = line.strip_prefix(['[', '(', '（', '【']).unwrap_or(line);
    let digits = line.chars().take_while(char::is_ascii_digit).count();
    if digits == 0 || digits > 3 {
        return false;
    }
    let rest = &line[digits..];
    let mut chars = rest.chars();
    match chars.next() {
        Some(')' | ']' | '）' | '】' | '.' | '、' | ':' | '：' | '-') => {
            // 之后必须还有内容（排除孤立的 `1.`/版本号 `1.2.3` 这类）。
            let after = chars.as_str();
            after
                .trim()
                .chars()
                .next()
                .is_some_and(|c| !c.is_ascii_digit())
        }
        Some(' ') => rest.starts_with("  ") && rest.trim().chars().next().is_some(),
        _ => false,
    }
}

fn words_lower(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect()
}

const CJK_CHOICE_TOKENS: &[&str] = &["请输入", "请选择", "输入序号", "选择序号", "序号", "编号"];
const CHOICE_WORDS: &[&str] = &[
    "opt", "option", "options", "select", "choose", "choice", "input", "search", "menu",
];
const BANNER_TOKENS: &[&str] = &[
    "请输入",
    "请选择",
    "输入序号",
    "选择序号",
    "主机列表",
    "资产列表",
    "服务器列表",
    "选择主机",
    "host list",
    "select a host",
    "select host",
    "select server",
    "choose a host",
    "please select",
    "please choose",
    "please input",
    "enter the number",
    "enter number",
    "opt>",
];

/// 末尾的未换行文本是否像「向用户要输入」而不是 shell 提示符。
fn tail_is_input_prompt(tail: &str) -> bool {
    let trimmed = tail.trim_end();
    let Some(last) = trimmed.chars().last() else {
        return false;
    };
    // Password: / Verification code: / 请输入序号： / Select host: / Continue?
    if matches!(last, ':' | '：' | '?' | '？') {
        return true;
    }
    if CJK_CHOICE_TOKENS
        .iter()
        .any(|token| trimmed.contains(token))
    {
        return true;
    }
    if last == '>' {
        let lower = trimmed.to_lowercase();
        // `[Host]>`（方括号内没有 user@host 形态）
        let bracketed = lower.starts_with('[') && lower.ends_with("]>") && !lower.contains('@');
        let words = words_lower(&lower);
        return bracketed
            || words
                .iter()
                .any(|word| CHOICE_WORDS.contains(&word.as_str()));
    }
    false
}

/// 菜单/二次输入特征：见模块注释。
fn looks_like_menu(visible: &str) -> bool {
    let tail_start = visible.rfind(['\n', '\r']).map_or(0, |index| index + 1);
    let (head, tail) = visible.split_at(tail_start);
    if tail_is_input_prompt(tail) {
        return true;
    }
    let lines: Vec<&str> = head
        .split(['\n', '\r'])
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let recent = &lines[lines.len().saturating_sub(OPTION_SCAN_LINES)..];
    if recent
        .iter()
        .filter(|line| numbered_option_line(line))
        .count()
        >= 2
    {
        return true;
    }
    let banner = &lines[lines.len().saturating_sub(BANNER_SCAN_LINES)..];
    let lower = banner.join("\n").to_lowercase();
    BANNER_TOKENS.iter().any(|token| lower.contains(token))
}

/// 箭头/powerline 类提示符字形：行尾（`❯ `、`λ `、私有区字形）或行首的箭头
/// （oh-my-zsh robbyrussell：`➜  dir git:(main) ✗ `）。
fn tail_has_prompt_glyph(visible: &str) -> bool {
    const ARROWS: &[char] = &['❯', '➜', '➤', '»', 'λ', '▶', '❱', '›', '→'];
    let tail_start = visible.rfind(['\n', '\r']).map_or(0, |index| index + 1);
    let tail = visible[tail_start..].trim();
    let ends = tail
        .chars()
        .last()
        .is_some_and(|c| ARROWS.contains(&c) || ('\u{e000}'..='\u{f8ff}').contains(&c));
    let starts = tail.chars().next().is_some_and(|c| ARROWS.contains(&c));
    ends || starts
}

pub(super) fn classify_startup_output(output: &[u8]) -> StartupEvidence {
    let scanned = scan(output);
    if looks_like_menu(&scanned.visible) {
        return StartupEvidence::Menu;
    }
    if scanned.integration
        || tail_looks_like_prompt(output)
        || (ends_with_prompt_tail(output) && tail_has_prompt_glyph(&scanned.visible))
    {
        return StartupEvidence::Shell;
    }
    StartupEvidence::Unknown
}

/// Shell 探测完成时的闸门（隐式安装路径 1）。返回 `true` = 继续原有的安装/挂起
/// 逻辑；`false` = 不装，调用方按「非 bash/zsh」原样放行启动输出。
///
/// * 启动输出已被放行（探测慢于兜底计时）：没有可判定的证据，不装。
/// * 提示符尚未出现：先挂起，等 flush/兜底/用户输入三处调用 [`release_unless_shell`]。
/// * 提示符已就绪：当场判定，只有 `Shell` 才装。
pub(super) fn arm_on_probe(evidence: &mut Option<StartupEvidence>, held: Option<&[u8]>) -> bool {
    match held {
        None => false,
        Some(buffer) if !ends_with_prompt_tail(buffer) => true,
        Some(buffer) => shell_evidence(evidence, buffer),
    }
}

/// 判定并记下证据；`true` = 有 shell 提示符的正向证据。
pub(super) fn shell_evidence(evidence: &mut Option<StartupEvidence>, held: &[u8]) -> bool {
    let verdict = classify_startup_output(held);
    *evidence = Some(verdict);
    verdict == StartupEvidence::Shell
}

/// 挂起的 hook 即将安装前（提示符静默 / 兜底超时 / 用户先输入）的闸门。
/// 有 pending 且证据不足时取消 pending，并交出被扣住的启动输出（原样、含末尾
/// 提示符——不装 hook 就不会有重绘补回那一行），由调用方发布；否则返回 `None`
/// 并保持原有安装流程。
pub(super) fn release_unless_shell(
    evidence: &mut Option<StartupEvidence>,
    pending: &mut Option<RemoteShell>,
    held: &mut Option<Vec<u8>>,
) -> Option<Vec<u8>> {
    pending.as_ref()?;
    if shell_evidence(evidence, held.as_deref().unwrap_or_default()) {
        return None;
    }
    *pending = None;
    held.take()
}

/// 显式开启目录跟随（含前端按持久化偏好在会话打开后自动调用）的闸门：
/// 启动输出（尚被扣住时现判，否则沿用先前判定）为菜单/二次输入时拒绝。
pub(super) fn explicit_blocked(
    evidence: &mut Option<StartupEvidence>,
    held: Option<&[u8]>,
) -> bool {
    // 只记下有结论的判定：启动输出还没收全时的 Unknown 不能盖住日后更完整的判定。
    if let Some(buffer) = held {
        let verdict = classify_startup_output(buffer);
        if verdict != StartupEvidence::Unknown {
            *evidence = Some(verdict);
        }
    }
    *evidence == Some(StartupEvidence::Menu)
}

/// 前端显式开启目录跟随时，启动窗口内没法立刻装（要等正向证据）——先记下
/// 「用户要了」，后续任何一条路径最终没装上，都按 `directory-tracking-unavailable`
/// 回报一次，前端据此关掉跟随开关并提示，不会停在「开着却没有 cwd 帧」。
pub(super) async fn notify_unavailable_if_wanted(
    wanted: &mut bool,
    session_id: &str,
    replay: &Arc<AsyncMutex<ReplayBuffer>>,
    emitter: &PluginEmitter,
) {
    if std::mem::take(wanted) {
        publish_terminal(
            session_id,
            TerminalStream::State,
            b"directory-tracking-unavailable".to_vec(),
            replay,
            emitter,
        )
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn classify(text: &str) -> StartupEvidence {
        classify_startup_output(text.as_bytes())
    }

    #[test]
    fn ordinary_shell_prompts_are_positive_evidence() {
        let who = "ops@host";
        let eol = "\r\n";
        let cases: Vec<(&str, String)> = vec![
            (
                "ubuntu bash",
                format!("Last login: Mon Dec  1 09:00:00 2026 from 10.0.0.2{eol}{who}:~$ "),
            ),
            ("root bash", format!("Welcome to Debian{eol}{who}:/etc# ")),
            ("centos bash", "[root@box ~]# ".to_string()),
            ("zsh percent", "plain% ".to_string()),
            ("busybox", "~ # ".to_string()),
            ("dash", "$ ".to_string()),
            ("csh", "host:~ % ".to_string()),
            ("fish", "ops@host ~> ".to_string()),
            ("starship", "\x1b[1;32m❯\x1b[0m ".to_string()),
            (
                "oh-my-zsh arrow",
                "\x1b[1;32m➜ \x1b[36m ~\x1b[0m ".to_string(),
            ),
            ("kali two-line", format!("┌──(kali㉿kali)-[~]{eol}└─$ ")),
            (
                "p10k with 2004h",
                "\x1b[?2004h\x1b[0m\x1b[27m ops@host  ~  ".to_string(),
            ),
            (
                "powerline bash glyph",
                "\x1b[44m ops \x1b[0m\u{e0b0} ".to_string(),
            ),
            (
                "title osc then odd prompt",
                format!("\x1b]0;{who}: ~\x07{who} ~ λ "),
            ),
        ];
        for (name, prompt) in cases {
            assert_eq!(
                classify(&prompt),
                StartupEvidence::Shell,
                "{name}: {prompt:?}"
            );
        }
        // 尾巴以冒号收尾按「要输入」处理，即便带着括号粘贴序列。
        assert_eq!(
            classify("\x1b[?2004hops@host ~ ::: "),
            StartupEvidence::Menu
        );
    }

    #[test]
    fn bastion_menus_are_never_shell_evidence() {
        for (name, screen) in [
            (
                "numbered list + prompt",
                "=== 堡垒机 ===\r\n  1) web-01     10.0.0.11\r\n  2) db-01      10.0.0.12\r\n  q) 退出\r\n请输入序号: ",
            ),
            ("full-width colon", "欢迎\r\n请输入序号："),
            ("koko Opt>", "\x1b]0;JumpServer\x07\r\n    Opt> "),
            ("host bracket", "[Host]> "),
            ("english select", "Select a host:\r\n[1] web  [2] db\r\n> "),
            ("password", "Password: "),
            ("verification", "Verification code: "),
            ("numbered with osc title", "\x1b]0;bastion\x07 1. web-01\r\n 2. db-01\r\n$ "),
            ("table list", "ID   Name\r\n1    web-01\r\n2    db-01\r\n$ "),
            ("choose menu word in prompt", "Choose> "),
            ("banner wording", "Please select the target host\r\n$ "),
        ] {
            assert_eq!(classify(screen), StartupEvidence::Menu, "{name}: {screen:?}");
        }
    }

    #[test]
    fn unrecognized_tails_fail_closed() {
        for screen in [
            "",
            "Welcome to the system",
            "some banner\r\nwith lines\r\n",
            "loading... 42%",
        ] {
            assert_eq!(classify(screen), StartupEvidence::Unknown, "{screen:?}");
        }
    }

    #[test]
    fn hostnames_with_choice_words_do_not_trip_the_menu_check() {
        for prompt in [
            "root@select-01:~# ",
            "user@menu-host:~$ ",
            "[user@input-node ~]$ ",
            "user@options:~% ",
        ] {
            assert_eq!(classify(prompt), StartupEvidence::Shell, "{prompt}");
        }
    }

    #[test]
    fn motd_numbers_are_not_a_menu() {
        let who = "ops@host";
        let motd = format!(
            "Welcome to Ubuntu 22.04.3 LTS\r\n * Documentation:  https://help.ubuntu.com\r\n\
            3 updates can be applied immediately.\r\n1 device has a firmware upgrade available.\r\n\
            Last login: Mon from 10.0.0.1\r\n{who}:~$ "
        );
        assert_eq!(classify(&motd), StartupEvidence::Shell);
    }

    #[test]
    fn numbered_lines_far_from_the_prompt_are_not_a_menu() {
        let mut screen = String::from("Tips:\r\n 1) read the docs\r\n 2) be nice\r\n");
        for index in 0..14 {
            screen.push_str(&format!("motd filler line {index}\r\n"));
        }
        screen.push_str("ops@box:~$ ");
        assert_eq!(classify(&screen), StartupEvidence::Shell);
        // 紧贴提示符的编号列表才算菜单。
        let near = "motd\r\n 1) web\r\n 2) db\r\nops@box:~$ ";
        assert_eq!(classify(near), StartupEvidence::Menu);
    }

    #[test]
    fn explicit_toggle_keeps_the_most_informative_verdict() {
        let mut evidence = None;
        // 启动输出收到一半（无结论）不得盖住后来的菜单判定。
        assert!(!explicit_blocked(&mut evidence, Some(b"partial banner")));
        assert_eq!(evidence, None);
        assert!(explicit_blocked(
            &mut evidence,
            Some("1) a\r\n2) b\r\n请输入序号: ".as_bytes())
        ));
        assert_eq!(evidence, Some(StartupEvidence::Menu));
    }

    #[test]
    fn numbered_option_line_shapes() {
        for line in [
            "1) web",
            "[2] db",
            "3. cache",
            "4、中文",
            "(5) x",
            "6   spaced",
            " 7: seven",
            "1- dash",
        ] {
            assert!(numbered_option_line(line), "{line}");
        }
        for line in [
            "",
            "1",
            "1.",
            "1.2.3",
            "3 updates",
            "web 1) x",
            "1234) x",
            "abc",
        ] {
            assert!(!numbered_option_line(line), "{line}");
        }
    }

    #[test]
    fn arm_on_probe_defers_until_a_prompt_exists_and_fails_closed_without_output() {
        let mut evidence = None;
        assert!(
            !arm_on_probe(&mut evidence, None),
            "output already released: no evidence"
        );
        assert!(
            arm_on_probe(&mut evidence, Some(b"banner line\r\n")),
            "no prompt yet: stay pending"
        );
        assert_eq!(evidence, None);
        assert!(arm_on_probe(&mut evidence, Some(b"user@host:~$ ")));
        assert_eq!(evidence, Some(StartupEvidence::Shell));
        assert!(!arm_on_probe(
            &mut evidence,
            Some("请输入序号: ".as_bytes())
        ));
        assert_eq!(evidence, Some(StartupEvidence::Menu));
    }

    #[test]
    fn release_unless_shell_keeps_pending_for_shells_and_releases_menus_verbatim() {
        let mut evidence = None;
        let mut pending = Some(RemoteShell::Bash);
        let mut held = Some(b"user@host:~$ ".to_vec());
        assert_eq!(
            release_unless_shell(&mut evidence, &mut pending, &mut held),
            None
        );
        assert_eq!(pending, Some(RemoteShell::Bash));
        assert_eq!(held.as_deref(), Some(&b"user@host:~$ "[..]));

        let menu = "1) a\r\n2) b\r\n请输入序号: ";
        let mut pending = Some(RemoteShell::Zsh);
        let mut held = Some(menu.as_bytes().to_vec());
        let released = release_unless_shell(&mut evidence, &mut pending, &mut held);
        assert_eq!(
            released.as_deref(),
            Some(menu.as_bytes()),
            "prompt stays visible: nothing redraws it"
        );
        assert_eq!(pending, None);
        assert_eq!(held, None);
        assert_eq!(evidence, Some(StartupEvidence::Menu));

        // 没有 pending（已装/已取消）时什么都不做，不吞输出。
        let mut pending = None;
        let mut held = Some(b"x".to_vec());
        assert_eq!(
            release_unless_shell(&mut evidence, &mut pending, &mut held),
            None
        );
        assert!(held.is_some());
    }

    #[test]
    fn explicit_toggle_is_blocked_only_by_menu_evidence() {
        let mut evidence = None;
        assert!(
            !explicit_blocked(&mut evidence, Some(b"weird prompt")),
            "unknown + explicit intent: allowed"
        );
        let mut evidence = None;
        assert!(explicit_blocked(
            &mut evidence,
            Some("1) a\r\n2) b\r\n> ".as_bytes())
        ));
        // 之后启动输出已放行：沿用先前判定，持久化偏好触发的自动调用仍被拒。
        assert!(explicit_blocked(&mut evidence, None));
        let mut evidence = None;
        assert!(
            !explicit_blocked(&mut evidence, None),
            "no startup evidence at all: user's explicit act wins"
        );
        let mut evidence = None;
        assert!(!explicit_blocked(&mut evidence, Some(b"user@host:~$ ")));
    }

    /// `disable_auto_input` is a per-connection opt-out of everything the
    /// sidecar would type into the PTY by itself. Absent config means off, so
    /// ordinary connections keep their hook/startup/keepalive behavior.
    #[test]
    fn disable_auto_input_is_opt_in_per_connection() {
        use crate::model::StoredConnection;
        use serde_json::{json, Value};
        let parse = |config: Value| {
            StoredConnection::from_lifecycle_params(&json!({
                "connection": {
                    "id": "bastion",
                    "host": "example.com",
                    "port": 22,
                    "username": "user",
                    "password": "secret",
                    "external_config": config
                }
            }))
            .unwrap()
        };
        assert!(!parse(json!({})).disable_auto_input);
        assert!(!parse(json!({ "disable_auto_input": false })).disable_auto_input);
        assert!(parse(json!({ "disable_auto_input": true })).disable_auto_input);
        // 非布尔值一律按关闭处理（不猜测字符串）。
        assert!(!parse(json!({ "disable_auto_input": "true" })).disable_auto_input);
    }
}
