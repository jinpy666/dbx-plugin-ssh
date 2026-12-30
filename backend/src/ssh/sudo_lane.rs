//! How a session reaches root for sudo-lane commands (权限探测).
//!
//! The first sudo-lane call of a session runs one plain exec — `id -u` plus
//! `sudo -n true` — and caches the answer on the session:
//!
//! * [`SudoLane::Root`] — the login user already is root; sudo-lane commands
//!   run as-is, with no `sudo` and no credential handling (works on hosts
//!   that do not even ship sudo).
//! * [`SudoLane::Passwordless`] — sudo does not prompt (NOPASSWD); commands
//!   run through `sudo -n`, so no password is piped and no OTP code is spent.
//! * [`SudoLane::Credentials`] — Quick Sudo answers the prompts.
//! * [`SudoLane::Unknown`] — the probe itself failed; the historical path
//!   (credential orchestration) is used unchanged.
//!
//! Detection matters because a sudo parked on a prompt nobody answers used to
//! wait out the whole command timeout (the SFTP "switch to sudo mode" hang),
//! and because sudo's timestamp record is tty/ppid-scoped: a `sudo` that
//! succeeded in the terminal never carries over to a later exec channel.

use super::*;

/// Privilege lane resolved for one session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SudoLane {
    /// The login user is root: sudo-lane commands run without `sudo`.
    Root,
    /// `sudo -n true` succeeds: no credential orchestration is needed.
    Passwordless,
    /// sudo needs a password: Quick Sudo answers it.
    Credentials,
    /// The probe failed or printed something unexpected.
    Unknown,
}

/// The probe: a plain exec that never prompts. `id -u` is consulted first so a
/// root session is recognised even where sudo is not installed; `sudo -n` can
/// only succeed or fail on its own.
pub(crate) const SUDO_LANE_PROBE: &str = concat!(
    "if [ \"$(id -u 2>/dev/null)\" = 0 ]; then echo DBX-SUDO-LANE=root; ",
    "elif sudo -n true 2>/dev/null; then echo DBX-SUDO-LANE=passwordless; ",
    "else echo DBX-SUDO-LANE=credentials; fi",
);

/// `sudo -n true` answers in milliseconds; the ceiling only bounds a PAM stack
/// that hangs before even printing a prompt.
pub(crate) const SUDO_LANE_PROBE_TIMEOUT_SECS: u64 = 10;

const LANE_VERDICT_PREFIX: &str = "DBX-SUDO-LANE=";

/// Reads the probe's verdict: the last line that starts with the verdict
/// prefix. Login banners and sudo warnings around it are ignored; anything
/// else (no verdict, truncated verdict, non-zero exit) is [`SudoLane::Unknown`]
/// so the caller keeps the historical behaviour instead of guessing.
pub(crate) fn parse_sudo_lane_probe(output: &str, exit_code: i32) -> SudoLane {
    if exit_code != 0 {
        return SudoLane::Unknown;
    }
    let mut verdicts = output
        .lines()
        .map(|line| line.trim_end_matches('\r'))
        .filter_map(|line| line.strip_prefix(LANE_VERDICT_PREFIX));
    match verdicts.next_back() {
        Some("root") => SudoLane::Root,
        Some("passwordless") => SudoLane::Passwordless,
        Some("credentials") => SudoLane::Credentials,
        _ => SudoLane::Unknown,
    }
}

/// True when a [`SudoLane::Passwordless`] run failed because sudo wanted a
/// password for this particular command (a sudoers `PASSWD:` exception after
/// `sudo -n true` had succeeded): sudo exited before starting the command, so
/// rerunning it through Quick Sudo is safe and is the only way forward.
pub(crate) fn needs_credentials_fallback(error: &str) -> bool {
    crate::exec::sudo_refused_for_password(error)
}

impl SshRuntime {
    /// Privilege lane for a session's sudo-lane commands: the first call
    /// probes, later calls reuse the cached answer. A probe that fails is
    /// cached as [`SudoLane::Unknown`] too, so a broken exec environment
    /// never makes every sudo call pay for a second, failing exec.
    pub(super) async fn sudo_lane_for(
        session: &Arc<SessionEntry>,
        set_env: &[(String, String)],
    ) -> SudoLane {
        if let Some(lane) = cached_sudo_lane(session) {
            return lane;
        }
        let lane = match exec::exec_plain(
            &session.handle,
            SUDO_LANE_PROBE,
            Duration::from_secs(SUDO_LANE_PROBE_TIMEOUT_SECS),
            set_env,
        )
        .await
        {
            Ok(outcome) => parse_sudo_lane_probe(&outcome.output, outcome.exit_code),
            Err(error) => {
                eprintln!("[ssh] sudo lane probe failed, keeping Quick Sudo: {error}");
                SudoLane::Unknown
            }
        };
        remember_sudo_lane(session, lane);
        lane
    }
}

fn cached_sudo_lane(session: &SessionEntry) -> Option<SudoLane> {
    *session
        .sudo_lane
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
}

/// Stores (or replaces) the session's lane — also how the fallback from
/// [`SudoLane::Passwordless`] and the settings-reset write to the cache.
pub(super) fn remember_sudo_lane(session: &SessionEntry, lane: SudoLane) {
    *session
        .sudo_lane
        .lock()
        .unwrap_or_else(|poison| poison.into_inner()) = Some(lane);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_each_lane() {
        assert_eq!(
            parse_sudo_lane_probe("DBX-SUDO-LANE=root\n", 0),
            SudoLane::Root
        );
        assert_eq!(
            parse_sudo_lane_probe("DBX-SUDO-LANE=passwordless\n", 0),
            SudoLane::Passwordless
        );
        assert_eq!(
            parse_sudo_lane_probe("DBX-SUDO-LANE=credentials\n", 0),
            SudoLane::Credentials
        );
        // CRLF（PTY 风格的 shell）与首尾空白不影响裁决。
        assert_eq!(
            parse_sudo_lane_probe("\nDBX-SUDO-LANE=root\r\n", 0),
            SudoLane::Root
        );
    }

    #[test]
    fn banner_noise_around_the_verdict_is_tolerated() {
        // 登录 shell 的 motd、sudo 的告警行都不是裁决；只认最后一个裁决行。
        let output = "Welcome to Ubuntu 22.04\nsudo: unable to resolve host abc: Name or service not known\nDBX-SUDO-LANE=credentials\n";
        assert_eq!(parse_sudo_lane_probe(output, 0), SudoLane::Credentials);
    }

    #[test]
    fn root_is_recognised_before_sudo_is_consulted() {
        // root 会话不跑 `sudo -n true`：没装 sudo 的 root 主机也要能判成 root。
        let id_check = SUDO_LANE_PROBE.find("id -u").expect("probe checks id -u");
        let sudo_check = SUDO_LANE_PROBE
            .find("sudo -n true")
            .expect("probe tries sudo -n true");
        assert!(id_check < sudo_check);
    }

    #[test]
    fn unrecognized_output_keeps_the_historical_path() {
        assert_eq!(parse_sudo_lane_probe("", 0), SudoLane::Unknown);
        assert_eq!(
            parse_sudo_lane_probe("command not found", 127),
            SudoLane::Unknown
        );
        assert_eq!(
            parse_sudo_lane_probe("DBX-SUDO-LANE=root", 1),
            SudoLane::Unknown
        );
        assert_eq!(
            parse_sudo_lane_probe("DBX-SUDO-LANE=banana\n", 0),
            SudoLane::Unknown
        );
        // 截断/变形的裁决不算数。
        assert_eq!(
            parse_sudo_lane_probe("DBX-SUDO-LANE=pass\n", 0),
            SudoLane::Unknown
        );
        assert_eq!(
            parse_sudo_lane_probe("xDBX-SUDO-LANE=root\n", 0),
            SudoLane::Unknown
        );
    }

    #[test]
    fn probe_never_prompts() {
        // 探测必须无交互：`sudo -n` 永不提问，要密码时立即落到 credentials。
        assert!(SUDO_LANE_PROBE.contains("sudo -n true"));
        assert!(SUDO_LANE_PROBE.contains("DBX-SUDO-LANE=credentials"));
    }

    #[test]
    fn passwordless_lane_falls_back_only_when_sudo_asked_for_a_password() {
        // sudoers 例外（`NOPASSWD: /bin/ls, PASSWD: ALL`）：-n 对这条命令要密码。
        assert!(needs_credentials_fallback(
            "sudo exited 1: sudo: a password is required (no password configured - run sudo in the terminal first or configure Quick Sudo)"
        ));
        // 命令自身失败/不存在：重试无济于事。
        assert!(!needs_credentials_fallback(
            "sudo exited 1: ls: cannot open directory '/x': Permission denied"
        ));
        assert!(!needs_credentials_fallback(
            "sudo exited 127: sudo: docker: command not found"
        ));
        assert!(!needs_credentials_fallback(
            "Timed out waiting for the remote command"
        ));
    }
}
