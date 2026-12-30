//! Authentication phase of a sudo exec.
//!
//! From exec start until the start marker ([`super::sudo_start`]) sudo may be
//! parked on a prompt. This module owns that phase's state ([`SudoDialog`]),
//! its watchdog ([`sudo_auth_deadline`] / [`sudo_auth_stall_message`]) and
//! the deferred-answer bookkeeping for replay-protected OTP codes.

use std::time::Duration;

use super::{unix_now, AuthFlowMode, PromptKind, SudoAuth};

/// A recognized prompt that this auth must not answer: sudo is parked on it and
/// nothing else will arrive until it is answered, so waiting longer only burns
/// the command's time budget.
pub(super) const SUDO_AUTH_STALL_TIMEOUT: Duration = Duration::from_secs(10);
/// Wall-clock ceiling for the whole authentication phase. Any interactive sudo
/// that has not produced the start marker this long after its last deliberate
/// wait (a deferred OTP code) is stuck in PAM — the previous behaviour was to
/// wait out the command timeout and report the command as possibly still
/// running.
pub(super) const SUDO_AUTH_PHASE_TIMEOUT: Duration = Duration::from_secs(30);

/// Earliest instant at which a sudo that has not printed its start marker is
/// declared stuck: `SUDO_AUTH_STALL_TIMEOUT` after a prompt was left unanswered,
/// else `SUDO_AUTH_PHASE_TIMEOUT` after the exec began. `deferral` is time spent
/// deliberately waiting for the next TOTP window and does not count.
pub(super) fn sudo_auth_deadline(
    started_at: std::time::Instant,
    unanswered_since: Option<std::time::Instant>,
    deferral: Duration,
) -> std::time::Instant {
    let silent = started_at + SUDO_AUTH_PHASE_TIMEOUT + deferral;
    unanswered_since.map_or(silent, |since| {
        (since + SUDO_AUTH_STALL_TIMEOUT).min(silent)
    })
}

/// Error for a sudo exec whose authentication phase hit [`sudo_auth_deadline`].
/// Names the factor sudo is blocked on so the user can fix Quick Sudo instead of
/// retrying blind; never blames the command, which has not started.
pub(super) fn sudo_auth_stall_message(
    unanswered: Option<PromptKind>,
    auth: &SudoAuth,
    limit: Duration,
) -> String {
    const OTP_WAIT: &str = "sudo is waiting for a one-time code (second factor)";
    let (what, why) = match unanswered {
        None => (
            "sudo did not finish authenticating",
            "no further prompt was printed and the command never started",
        ),
        Some(PromptKind::Password) => (
            "sudo asked for another password after the first one was accepted",
            "usually a second factor (OTP) prompt, which sudo renders exactly \
             like the password prompt",
        ),
        Some(PromptKind::Totp | PromptKind::Combined) => {
            if auth.flow_mode() == AuthFlowMode::Off {
                (OTP_WAIT, "2FA auto-answer is off for this connection")
            } else if !auth.totp_configured() {
                (OTP_WAIT, "no TOTP secret is configured for this connection")
            } else {
                (
                    OTP_WAIT,
                    "no unused code is available in the current window",
                )
            }
        }
    };
    format!(
        "sudo authentication stalled: {what} ({why}); gave up after {}s instead of \
         waiting for the command timeout. Check this connection's Quick Sudo \
         settings (2FA mode, TOTP secret, prompt hints), or run the command in \
         the terminal.",
        limit.as_secs()
    )
}

/// Meaning of the `index`-th password-shaped prompt of one sudo dialog (1-based).
/// `piped` counts the factors the pipe lane pre-piped: 1 for the password, 2
/// with a code. PAM second-factor modules mostly ask with `PAM_PROMPT_ECHO_OFF`,
/// which sudo renders with the `-p` text — identical to the password prompt — so
/// position is the only way to tell them apart: a prompt beyond the piped
/// factors, once the password is paid for, is the next question (the OTP).
pub(super) fn password_shaped_prompt_kind(
    index: u32,
    piped: u32,
    password_answered: bool,
) -> Option<PromptKind> {
    if index <= piped {
        None
    } else if password_answered {
        Some(PromptKind::Totp)
    } else {
        Some(PromptKind::Password)
    }
}

/// Extra time granted to an exec whose OTP answer has to wait for the next
/// TOTP window. One full code period (60s in the slowest common setup) plus
/// margin; a boundary farther away than this cannot plausibly belong to the
/// configured secret, so the call fails fast instead of stretching the wait.
const OTP_DEFER_GRACE: Duration = Duration::from_secs(70);

/// Result of inspecting one output chunk for an authentication prompt.
pub(super) enum PromptAction {
    /// Nothing recognized, or a prompt already satisfied (piped or answered).
    Ignore,
    /// The answer was written to the channel stdin.
    Answered,
    /// A recognized prompt that this auth/mode must not answer. sudo is parked
    /// on it; the caller starts the auth-phase stall timer.
    Unanswered(PromptKind),
    /// The only usable TOTP code was already submitted for this target. The
    /// prompt is still displayed remotely; ask again at the returned unix
    /// second (next code window) instead of leaving it unanswered until the
    /// exec deadline.
    Deferred { kind: PromptKind, at: u64 },
    /// The prompt can never be answered automatically, or the channel write
    /// failed; abort the exec with this message.
    Failure(String),
}

/// Mutable state of one exec's sudo authentication dialog.
pub(super) struct SudoDialog {
    pub(super) auth_rounds: u32,
    /// The pipe path pre-pipes the password before any prompt is watched,
    /// so this starts true there; on the PTY path nothing is pre-piped.
    pub(super) password_answered: bool,
    pub(super) otp_answered: bool,
    /// Factors the pipe lane pre-piped: 1 for the password, 2 with a code.
    pub(super) piped: u32,
    /// Password-shaped prompts seen so far; position tells the factors apart.
    pub(super) password_prompts: u32,
    /// A recognized prompt left unanswered, and when it showed up.
    pub(super) unanswered: Option<(PromptKind, std::time::Instant)>,
    pub(super) started_at: std::time::Instant,
    /// Time spent deliberately waiting for the next TOTP window.
    pub(super) deferral: Duration,
}

impl SudoDialog {
    pub(super) fn new(use_pty: bool, otp_piped: bool) -> Self {
        Self {
            auth_rounds: 0,
            password_answered: !use_pty,
            otp_answered: otp_piped,
            piped: if use_pty { 0 } else { 1 + u32::from(otp_piped) },
            password_prompts: 0,
            unanswered: None,
            started_at: std::time::Instant::now(),
            deferral: Duration::ZERO,
        }
    }

    pub(super) fn silent_deadline(&self) -> std::time::Instant {
        self.started_at + SUDO_AUTH_PHASE_TIMEOUT + self.deferral
    }
}

/// Scheduling outcome for a deferred OTP prompt.
#[derive(Debug, PartialEq, Eq)]
enum OtpRetryPlan {
    /// The next window lands inside the original deadline.
    Wait,
    /// The next window lands past the deadline but within [`OTP_DEFER_GRACE`];
    /// the deadline may be pushed once to cover it.
    Extend,
    /// Too far away to be a window of the configured secret.
    TooLate,
}

fn plan_otp_retry(wait: Duration, remaining: Duration) -> OtpRetryPlan {
    if wait <= remaining {
        OtpRetryPlan::Wait
    } else if wait <= remaining.saturating_add(OTP_DEFER_GRACE) {
        OtpRetryPlan::Extend
    } else {
        OtpRetryPlan::TooLate
    }
}

/// Arms the retry timer for a replay-blocked OTP prompt. The deadline is
/// pushed at most once, by no more than [`OTP_DEFER_GRACE`]; a boundary
/// farther away than that is a configuration problem (static code, mismatched
/// secret) and fails immediately with an actionable message instead of
/// silently burning the whole exec timeout.
#[allow(clippy::too_many_arguments)]
pub(super) fn schedule_deferred_otp(
    pending_otp: &mut Option<(PromptKind, tokio::time::Instant)>,
    deadline: &mut tokio::time::Instant,
    deadline_extended: &mut bool,
    dialog: &mut SudoDialog,
    kind: PromptKind,
    at: u64,
) -> Result<(), String> {
    let now_unix = unix_now();
    let wait = Duration::from_secs(at.saturating_sub(now_unix));
    let now = tokio::time::Instant::now();
    let retry_at = now + wait;
    let remaining = deadline.saturating_duration_since(now);
    match plan_otp_retry(wait, remaining) {
        OtpRetryPlan::Wait => {
            *pending_otp = Some((kind, retry_at));
            dialog.deferral += wait;
            Ok(())
        }
        OtpRetryPlan::Extend if !*deadline_extended => {
            // Preserve the command's original budget after the auth wait, plus
            // a small margin for the window edge itself.
            *deadline = retry_at + remaining + Duration::from_secs(1);
            *deadline_extended = true;
            *pending_otp = Some((kind, retry_at));
            dialog.deferral += wait;
            eprintln!(
                "[ssh] otp auto-answer deferred: next code window in {}s, extending the command deadline",
                wait.as_secs()
            );
            Ok(())
        }
        OtpRetryPlan::Extend | OtpRetryPlan::TooLate => Err(format!(
            "sudo authentication timed out: the current one-time code was already used for this \
             target and the next code window is {}s away, past the command deadline. Retry after \
             {}s (or check the Quick Sudo TOTP configuration).",
            wait.as_secs(),
            wait.as_secs()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::super::{parse_totp_secrets, Hints, SudoAuth};
    use super::*;

    #[test]
    fn sudo_auth_deadline_is_the_earliest_of_stall_and_silent_bounds() {
        use std::time::{Duration, Instant};
        let started = Instant::now();
        // 无可见提示：认证阶段整体上限（等下一个验证码窗口的推迟时间不计入）。
        assert_eq!(
            sudo_auth_deadline(started, None, Duration::ZERO),
            started + SUDO_AUTH_PHASE_TIMEOUT
        );
        assert_eq!(
            sudo_auth_deadline(started, None, Duration::from_secs(44)),
            started + SUDO_AUTH_PHASE_TIMEOUT + Duration::from_secs(44)
        );
        // 停在未应答的提示上：停滞上限先到。
        let asked = started + Duration::from_secs(3);
        assert_eq!(
            sudo_auth_deadline(started, Some(asked), Duration::ZERO),
            asked + SUDO_AUTH_STALL_TIMEOUT
        );
        // 停滞上限不会晚于静默上限。
        let late = started + SUDO_AUTH_PHASE_TIMEOUT + Duration::from_secs(60);
        assert_eq!(
            sudo_auth_deadline(started, Some(late), Duration::ZERO),
            started + SUDO_AUTH_PHASE_TIMEOUT
        );
    }

    #[test]
    fn sudo_auth_stall_message_names_the_blocked_factor() {
        let mut off = SudoAuth::new(
            "",
            "",
            "",
            Hints {
                flow_mode: Some(AuthFlowMode::Off),
                ..Default::default()
            },
        );
        off.totp_secrets = parse_totp_secrets("JBSWY3DPEHPK3PXP");
        let message =
            sudo_auth_stall_message(Some(PromptKind::Totp), &off, SUDO_AUTH_STALL_TIMEOUT);
        assert!(message.contains("one-time code"), "{message}");
        assert!(message.contains("2FA auto-answer is off"), "{message}");

        let on = SudoAuth::new(
            "",
            "",
            "",
            Hints {
                flow_mode: Some(AuthFlowMode::PasswordThenOtp),
                ..Default::default()
            },
        );
        let message = sudo_auth_stall_message(Some(PromptKind::Totp), &on, SUDO_AUTH_STALL_TIMEOUT);
        assert!(
            message.contains("no TOTP secret is configured"),
            "{message}"
        );
        // 密码已答后又见密码形提示：多半是第二因子（OTP 模块用 ECHO_OFF 提问，
        // sudo 以 -p 文本渲染，与密码提示同形）。
        let message =
            sudo_auth_stall_message(Some(PromptKind::Password), &on, SUDO_AUTH_STALL_TIMEOUT);
        assert!(message.contains("second factor"), "{message}");
        // 静默：标记从未出现。文案讲清是认证没完成，而不是"远端命令仍在运行"。
        let message = sudo_auth_stall_message(None, &on, SUDO_AUTH_PHASE_TIMEOUT);
        assert!(
            message.contains("did not finish authenticating"),
            "{message}"
        );
        assert!(message.contains("30"), "{message}");
        assert!(!message.contains("STILL be running"), "{message}");
    }

    #[test]
    fn later_password_shaped_prompt_is_the_follow_up_factor() {
        // PTY 车道无预灌：首个提示是密码。
        assert_eq!(
            password_shaped_prompt_kind(1, 0, false),
            Some(PromptKind::Password)
        );
        // 密码已付后再来的密码形提示：下一个 PAM 提问（OTP）。
        assert_eq!(
            password_shaped_prompt_kind(2, 0, true),
            Some(PromptKind::Totp)
        );
        // 管道车道预灌了密码与验证码：前两次提示对号入座，不作答；第三次才是追问。
        assert_eq!(password_shaped_prompt_kind(1, 2, true), None);
        assert_eq!(password_shaped_prompt_kind(2, 2, true), None);
        assert_eq!(
            password_shaped_prompt_kind(3, 2, true),
            Some(PromptKind::Totp)
        );
    }

    #[test]
    fn deferred_otp_retry_plan_respects_the_deadline_and_grace() {
        assert_eq!(
            plan_otp_retry(Duration::from_secs(5), Duration::from_secs(10)),
            OtpRetryPlan::Wait
        );
        // Next window past the deadline but inside the one-window grace.
        assert_eq!(
            plan_otp_retry(Duration::from_secs(30), Duration::from_secs(10)),
            OtpRetryPlan::Extend
        );
        assert_eq!(
            plan_otp_retry(Duration::from_secs(80), Duration::from_secs(10)),
            OtpRetryPlan::Extend
        );
        // Beyond the grace (e.g. a static/foreign secret): fail fast.
        assert_eq!(
            plan_otp_retry(Duration::from_secs(81), Duration::from_secs(10)),
            OtpRetryPlan::TooLate
        );
    }

    #[test]
    fn deferred_otp_deadline_is_extended_at_most_once() {
        let now = tokio::time::Instant::now();
        let mut deadline = now + Duration::from_secs(10);
        let mut extended = false;
        let mut pending = None;

        // 30s window edge: past the 10s deadline, inside the grace.
        let at = unix_now() + 30;
        schedule_deferred_otp(
            &mut pending,
            &mut deadline,
            &mut extended,
            &mut SudoDialog::new(false, false),
            PromptKind::Totp,
            at,
        )
        .expect("one extension is allowed");
        assert!(pending.is_some());
        assert!(extended);
        assert!(deadline > now + Duration::from_secs(10));

        // A later boundary that still misses the (extended) deadline fails
        // instead of extending the wait again forever.
        let error = schedule_deferred_otp(
            &mut pending,
            &mut deadline,
            &mut extended,
            &mut SudoDialog::new(false, false),
            PromptKind::Totp,
            unix_now() + 200,
        )
        .expect_err("second extension must be refused");
        assert!(error.contains("one-time code was already used"), "{error}");
    }
}
