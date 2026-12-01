//! Connection-form startup commands (issue #343) and the final per-session
//! plan: the form field "Commands after connect" (one command per line) is
//! merged with the workbench list from `startup_commands` and run through the
//! read-only gate (read-only connections type nothing). Pure functions, unit-testable without SSH; command text
//! never reaches logs, audit or events (only counts do).

#[cfg(test)]
use crate::startup_commands::MAX_COMMAND_BYTES;
use crate::startup_commands::{clean_command, StartupCommand, DEFAULT_DELAY_MS, MAX_COMMANDS};

/// Outcome of assembling the final plan for one session.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct PlanOutcome {
    pub commands: Vec<StartupCommand>,
    /// Lines/entries dropped by the form-line cleaning rules or the read-only
    /// gate. Count only — contents never leave this module.
    pub skipped: usize,
}

/// Parses the connection-form field (issue #343): one command per line.
///
/// Layer order and limits mirror the workbench list: blank lines are ignored,
/// at most [`MAX_COMMANDS`] commands, each capped at [`MAX_COMMAND_BYTES`],
/// default pause [`DEFAULT_DELAY_MS`] before each. A line carrying control
/// characters (anything below 0x20 except tab, or DEL) is dropped and counted:
/// a pasted ESC/Ctrl-C sequence must not be able to drive the PTY beyond "type
/// a command and press Enter". Returns `(commands, dropped_lines)`.
pub(crate) fn parse_form_commands(raw: &str) -> (Vec<StartupCommand>, usize) {
    let mut commands = Vec::new();
    let mut dropped = 0usize;
    for line in raw.split('\n') {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        if line
            .chars()
            .any(|c| (c.is_control() && c != '\t') || c == '\u{7f}')
        {
            dropped += 1;
            continue;
        }
        if commands.len() >= MAX_COMMANDS {
            dropped += 1;
            continue;
        }
        if let Some(command) = clean_command(line) {
            commands.push(StartupCommand {
                command,
                delay_ms: DEFAULT_DELAY_MS,
            });
        }
    }
    (commands, dropped)
}

/// Read-only gate. Startup commands are typed into the PTY by the sidecar on
/// the user's behalf, i.e. automated command injection — exactly what a
/// `read_only` connection forbids (MCP refuses `ssh_exec` / `ssh_terminal_input`
/// there outright since 0.7.17; "inspection-only"). So on a read-only
/// connection NO startup command is typed, whatever its content: a
/// classifier-based allowlist would re-open the process-substitution /
/// redirection bypasses that release closed. Non-read-only connections are
/// unfiltered (it is the user's own configuration). Returns
/// `(commands, skipped)`.
pub(crate) fn gate_for_read_only(
    commands: Vec<StartupCommand>,
    read_only: bool,
) -> (Vec<StartupCommand>, usize) {
    if read_only {
        let skipped = commands.len();
        (Vec::new(), skipped)
    } else {
        (commands, 0)
    }
}

/// Final plan for a session. Order: the connection-form lines first (the
/// connection's own baseline, e.g. `cd /srv/app`), then the workbench list
/// from `preferences.json` (finer per-command delays/toggles) — so the
/// workbench list can build on the form's working directory. Both layers go
/// through the read-only gate. Reconnects and duplicated sessions open a new
/// PTY through `open_session`, so the plan runs again on each; attaching to an
/// already-running session never does.
pub(crate) fn build_plan(
    form_text: &str,
    stored: Vec<StartupCommand>,
    read_only: bool,
) -> PlanOutcome {
    let (mut commands, mut skipped) = parse_form_commands(form_text);
    commands.extend(stored);
    let (commands, gated) = gate_for_read_only(commands, read_only);
    skipped += gated;
    PlanOutcome { commands, skipped }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd(text: &str) -> StartupCommand {
        StartupCommand {
            command: text.into(),
            delay_ms: DEFAULT_DELAY_MS,
        }
    }

    #[test]
    fn form_commands_split_lines_skip_blanks_and_default_delay() {
        let (commands, dropped) = parse_form_commands("cd /srv/app\r\n\n   \nexport A=1\n\tls -la");
        assert_eq!(dropped, 0);
        assert_eq!(
            commands,
            vec![cmd("cd /srv/app"), cmd("export A=1"), cmd("\tls -la")]
        );
        assert_eq!(parse_form_commands("").0, Vec::<StartupCommand>::new());
    }

    #[test]
    fn form_commands_drop_control_characters_and_count_them() {
        // ESC / Ctrl-C / NUL / DEL 行整行丢弃并计数，其余行照常保留。
        let (commands, dropped) =
            parse_form_commands("ok\nbad\u{1b}[2J\nctrl\u{3}c\nnul\u{0}\ndel\u{7f}\nfine two");
        assert_eq!(commands, vec![cmd("ok"), cmd("fine two")]);
        assert_eq!(dropped, 4);
    }

    #[test]
    fn form_commands_cap_count_and_size() {
        let many = (0..MAX_COMMANDS + 5)
            .map(|i| format!("echo {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let (commands, dropped) = parse_form_commands(&many);
        assert_eq!(commands.len(), MAX_COMMANDS);
        assert_eq!(dropped, 5);
        let (long, _) = parse_form_commands(&"a".repeat(MAX_COMMAND_BYTES + 100));
        assert_eq!(long[0].command.len(), MAX_COMMAND_BYTES);
    }

    #[test]
    fn plan_runs_form_lines_before_workbench_list() {
        let stored = vec![StartupCommand {
            command: "ls".into(),
            delay_ms: 5,
        }];
        let outcome = build_plan("cd /srv\npwd", stored.clone(), false);
        assert_eq!(outcome.skipped, 0);
        assert_eq!(
            outcome.commands,
            vec![cmd("cd /srv"), cmd("pwd"), stored[0].clone()]
        );
    }

    #[test]
    fn read_only_connections_type_nothing_even_for_read_only_looking_commands() {
        let stored = vec![cmd("rm -rf /tmp/x"), cmd("df -h")];
        // 非只读：不过滤（用户自己的配置）。
        let open = build_plan("touch /tmp/a\nls", stored.clone(), false);
        assert_eq!(open.commands.len(), 4);
        assert_eq!(open.skipped, 0);
        // 只读：连 `ls` / `df -h` 这类看似只读的也不键入（与 MCP 只读连接「禁止
        // 终端注入」同口径，不依赖分类器），全部计入 skipped。
        let locked = build_plan("touch /tmp/a\nls\nsudo reboot", stored, true);
        assert!(locked.commands.is_empty());
        assert_eq!(locked.skipped, 5);
    }
}
