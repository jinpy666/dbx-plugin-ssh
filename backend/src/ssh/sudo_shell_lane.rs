//! Routing sudo-lane commands through the session's persistent privileged
//! shell (`exec::SudoShell`): which calls use it, how they queue on it, and
//! when the one-shot exec has to take over.
//!
//! Only the plugin's own sudo lanes (the SFTP file family and its likes —
//! short commands the plugin composed itself) use the shell. The user's
//! workbench commands keep the per-command exec: they may run for long, and
//! the shell must stay free for the file operations behind them.

use super::sudo_lane::{needs_credentials_fallback, SudoLane};
use super::*;

/// Outcome of routing one sudo-lane command through the session's persistent
/// privileged shell.
pub(super) enum ShellAttempt {
    /// The shell settled it (success, the command's failure, or an
    /// authentication / timeout / cancellation error of its own).
    Handled(Result<exec::ExecOutcome, String>),
    /// The passwordless spawn was refused because this command needs a
    /// password after all: the credential lane has to take over.
    CredentialsRequired,
    /// The shell is serving a long command (a docker action, the staged copy
    /// of a big sudo download) beyond the queue grace: the caller runs this
    /// command as a one-shot exec instead, exactly as before the shell.
    Busy,
}

/// How long a command waits for a busy shell when a one-shot exec of its own
/// would cost nothing (NOPASSWD) or only a password prompt the watcher
/// answers unseen.
const SUDO_SHELL_QUEUE_GRACE: Duration = Duration::from_secs(2);

/// `(queue budget, fall back to a one-shot exec when it runs out)` for one
/// command. A second authentication on a 2FA host would need an OTP code of
/// its own, so there the command waits for the shell for its whole budget.
fn queue_budget(lane: SudoLane, totp_configured: bool, timeout: Duration) -> (Duration, bool) {
    if lane == SudoLane::Passwordless || !totp_configured {
        (SUDO_SHELL_QUEUE_GRACE.min(timeout), true)
    } else {
        (timeout, false)
    }
}

impl SshRuntime {
    /// Runs one sudo-lane command in the session's persistent privileged
    /// shell, spawning (authenticating) it on first use. Commands queue on
    /// the shell; see [`queue_budget`] for how long, and
    /// [`ShellAttempt::Busy`] for what happens next.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn exec_in_sudo_shell(
        session: &Arc<SessionEntry>,
        lane: SudoLane,
        orchestration: &SudoAuth,
        connection: &StoredConnection,
        command: &str,
        timeout: Duration,
        use_pty: bool,
        cancel: &mut tokio::sync::watch::Receiver<bool>,
    ) -> ShellAttempt {
        let (budget, one_shot_when_busy) =
            queue_budget(lane, orchestration.totp_configured(), timeout);
        let mut slot = tokio::select! {
            biased;
            _ = exec::wait_cancelled(cancel) => {
                return ShellAttempt::Handled(Err(exec::EXEC_CANCELLED_MESSAGE.to_string()));
            }
            locked = tokio::time::timeout(budget, session.sudo_shell.lock()) => match locked {
                Ok(slot) => slot,
                // Nothing is spent on authenticating this command on its own:
                // no reason to keep it waiting behind a long one.
                Err(_) if one_shot_when_busy => return ShellAttempt::Busy,
                Err(_) => {
                    return ShellAttempt::Handled(Err(exec::SUDO_SHELL_BUSY_MESSAGE.to_string()));
                }
            },
        };
        // The passwordless lane spawns through `sudo -n`: no credentials and no
        // OTP code are spent on a host that does not ask for them.
        let passwordless_auth = SudoAuth::default();
        let auth = if lane == SudoLane::Passwordless {
            &passwordless_auth
        } else {
            orchestration
        };
        let mut retried = false;
        loop {
            if slot.is_none() {
                match exec::SudoShell::spawn(&session.handle, auth, use_pty, &connection.set_env)
                    .await
                {
                    Ok(shell) => *slot = Some(shell),
                    Err(error) => {
                        return if lane == SudoLane::Passwordless
                            && needs_credentials_fallback(&error)
                            && !orchestration.password.is_empty()
                        {
                            ShellAttempt::CredentialsRequired
                        } else {
                            // Reported as is: a second attempt would ask for the
                            // factors a second time.
                            ShellAttempt::Handled(Err(error))
                        };
                    }
                }
            }
            let shell = slot.as_mut().expect("spawned above");
            match shell.run(command, timeout, cancel).await {
                Ok(outcome) => {
                    let result = if outcome.exit_code != 0 {
                        Err(format!(
                            "sudo exited {}: {}",
                            outcome.exit_code, outcome.output
                        ))
                    } else {
                        Ok(outcome)
                    };
                    return ShellAttempt::Handled(result);
                }
                Err(error) => {
                    // Unusable from here on: the command may still be running
                    // inside it, or the channel is gone.
                    if let Some(shell) = slot.take() {
                        shell.abort().await;
                    }
                    // A shell lost before it acknowledged the line never started
                    // the command — one attempt on a fresh shell is safe. Lost
                    // after it, the command's fate is unknown and it is not rerun.
                    let lost_before_ack = matches!(
                        error,
                        exec::ShellRunError::Closed {
                            acknowledged: false
                        }
                    );
                    if lost_before_ack && !retried {
                        retried = true;
                        continue;
                    }
                    return ShellAttempt::Handled(Err(error.message()));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn busy_shell_budget_prefers_a_cheap_one_shot() {
        let timeout = Duration::from_secs(60);
        // NOPASSWD host: a one-shot exec costs nothing, so the queue is
        // abandoned quickly instead of stalling behind a long command.
        assert_eq!(
            queue_budget(SudoLane::Passwordless, true, timeout),
            (SUDO_SHELL_QUEUE_GRACE, true)
        );
        // Password-only host: the watcher answers that prompt on its own.
        assert_eq!(
            queue_budget(SudoLane::Credentials, false, timeout),
            (SUDO_SHELL_QUEUE_GRACE, true)
        );
        // 2FA host: a second authentication would need an OTP code of its
        // own — the command waits for the shell instead.
        assert_eq!(
            queue_budget(SudoLane::Credentials, true, timeout),
            (timeout, false)
        );
        // Never queue longer than the command itself may run.
        let short = Duration::from_millis(500);
        assert_eq!(
            queue_budget(SudoLane::Passwordless, false, short),
            (short, true)
        );
    }
}
