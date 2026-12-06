use super::*;

impl SshRuntime {
    /// `ssh/agent/mode/get`: connection-scoped agent terminal mode probe for
    /// the MCP bridge — the DBX app asks this before forwarding a stdio tool
    /// call so it can decide whether the workbench tab must exist for a
    /// terminal-routed exec. No sessionId by design: the caller holds only
    /// the connection id, and unknown ids degrade to `off` instead of
    /// erroring (an old/stale reference must never break the silent path).
    pub async fn agent_mode_get(&self, connection_id: &str) -> Result<Value, String> {
        self.workbench_hosted.store(true, Ordering::Release);
        let has_terminal_session = self.session_id_for_connection(connection_id).await.is_ok();
        Ok(json!({
            "agentTerminalMode": self.agent_terminal_mode(connection_id).name(),
            "hasTerminalSession": has_terminal_session,
        }))
    }

    /// Runs a command on the session's connection, optionally with Quick Sudo
    /// orchestration (password injection plus automatic 2FA/TOTP answers).
    pub async fn exec(
        &self,
        session_id: &str,
        exec_id: Option<&str>,
        command: &str,
        sudo: bool,
        timeout_secs: Option<u64>,
    ) -> Result<Value, String> {
        self.exec_inner(
            session_id,
            exec_id,
            command,
            sudo,
            timeout_secs,
            None,
            false,
        )
        .await
    }

    /// Workbench `ssh/exec` entry: only this path may carry the user's
    /// read-only sudo confirmation. SFTP/Docker/extract/internal sudo lanes
    /// still call [`Self::exec`] and stay rejected on read-only sessions.
    pub async fn exec_workbench(
        &self,
        session_id: &str,
        exec_id: Option<&str>,
        command: &str,
        sudo: bool,
        timeout_secs: Option<u64>,
        read_only_sudo_confirmed: bool,
    ) -> Result<Value, String> {
        self.exec_inner(
            session_id,
            exec_id,
            command,
            sudo,
            timeout_secs,
            None,
            read_only_sudo_confirmed,
        )
        .await
    }

    /// [`Self::exec`] for long-running commands that report their own progress:
    /// stdout is streamed to `watch` as it arrives (not buffered), and
    /// `idle_secs` (clamped 5..=300) is an idle limit — any received chunk
    /// re-arms it — instead of a total-duration limit. The returned `output`
    /// carries only stderr; completion status is the observer's to judge.
    /// `exec_id` is required so the caller can cancel through `ssh/exec/cancel`.
    pub async fn exec_watched(
        &self,
        session_id: &str,
        exec_id: &str,
        command: &str,
        sudo: bool,
        idle_secs: u64,
        watch: exec::ExecWatch,
    ) -> Result<Value, String> {
        self.exec_inner(
            session_id,
            Some(exec_id),
            command,
            sudo,
            Some(idle_secs),
            Some(watch),
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn exec_inner(
        &self,
        session_id: &str,
        exec_id: Option<&str>,
        command: &str,
        sudo: bool,
        timeout_secs: Option<u64>,
        watch: Option<exec::ExecWatch>,
        read_only_sudo_confirmed: bool,
    ) -> Result<Value, String> {
        let session = self.session(session_id).await?;
        let timeout = Duration::from_secs(
            timeout_secs
                .unwrap_or(if sudo {
                    SUDO_EXEC_TIMEOUT.as_secs()
                } else {
                    PLAIN_EXEC_TIMEOUT.as_secs()
                })
                .clamp(5, 300),
        );
        // Connection config is needed on both paths now: Quick Sudo
        // orchestration for sudo, and the client-specified setEnv either way.
        let connection = self
            .connections
            .read()
            .map_err(|_| "Connection registry is poisoned".to_string())?
            .get(&session.connection_id)
            .cloned()
            .ok_or("Connection is not active; reopen it from DBX".to_string())?;
        // Read-only sudo is a per-connection opt-in and only the workbench
        // entry can present the user's confirmation. Everything else keeps
        // the historical hard rejection.
        if sudo && session.read_only {
            if !read_only_sudo_confirmed {
                return Err(
                    "Sudo execution is disabled by the read-only connection setting".to_string(),
                );
            }
            if !connection.allow_read_only_sudo {
                return Err(
                    "Sudo on read-only connections is disabled for this connection".to_string(),
                );
            }
        }
        if sudo && !connection.sudo_enabled() {
            return Err("Quick Sudo is disabled for this connection".to_string());
        }
        let orchestration = session
            .orchestration
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        let keepalive_handle = session.handle.clone();
        let connection_id = session.connection_id.clone();
        let keepalive_session_id = session_id.to_string();
        let handle = session.handle.clone();
        let command = command.to_string();

        let use_pty = if sudo {
            let store = sudo_profiles::load_store(&self.data_dir);
            sudo_profiles::effective_use_pty(
                connection.sudo_use_pty,
                effective_sudo_profile(&connection, &store).as_ref(),
            )
        } else {
            false
        };
        // cancel_exec 经 watch 发信号：exec 在下一个 await 点退出并经既有
        // Err 路径优雅关闭 channel。裸 abort 会在 await 点丢弃 russh
        // Channel——drop 不发 SSH_MSG_CHANNEL_CLOSE，远端进程残留，sudo 还
        // 会持有 timestamp 锁死锁后续 sudo（exec.rs abort_exec_channel 的
        // 自述场景）。
        let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
        let run = async move {
            let outcome = if sudo {
                exec::exec_with_sudo_watched(
                    &handle,
                    &orchestration,
                    &command,
                    timeout,
                    use_pty,
                    &connection.set_env,
                    &mut cancel_rx,
                    watch.as_ref(),
                )
                .await?
            } else {
                exec::exec_plain_watched(
                    &handle,
                    &command,
                    timeout,
                    &connection.set_env,
                    &mut cancel_rx,
                    watch.as_ref(),
                )
                .await?
            };
            Ok(outcome)
        };

        let outcome = match exec_id.filter(|id| !id.is_empty()) {
            Some(exec_id) => {
                let exec_id = exec_id.to_string();
                let task = tokio::spawn(run);
                if let Ok(mut tasks) = self.exec_tasks.lock() {
                    tasks.insert(exec_id.clone(), cancel_tx);
                }
                let result = task
                    .await
                    .map_err(|join_error| {
                        if join_error.is_cancelled() {
                            "Remote command was cancelled".to_string()
                        } else {
                            "Remote command task failed".to_string()
                        }
                    })
                    .and_then(|inner| inner);
                if let Ok(mut tasks) = self.exec_tasks.lock() {
                    tasks.remove(&exec_id);
                }
                result?
            }
            None => run.await?,
        };
        if sudo {
            self.register_sudo_keepalive(&connection_id, &keepalive_session_id, keepalive_handle);
        }
        Ok(self.exec_response(&outcome))
    }

    /// Aborts an in-flight `ssh/exec`; ported from tiny-rdm's AbortCommand.
    /// Sends the cancellation signal instead of aborting the task: the exec
    /// future exits at its next await point and closes the channel through
    /// the regular error path (see [`exec::EXEC_CANCELLED_MESSAGE`]), so the
    /// remote process — and any sudo timestamp lock it holds — is reaped by
    /// sshd instead of leaking with the dropped future.
    pub fn cancel_exec(&self, exec_id: &str) -> Result<(), String> {
        let task = self
            .exec_tasks
            .lock()
            .map_err(|_| "Exec registry is poisoned".to_string())?
            .remove(exec_id);
        match task {
            // Send fails only when the receiver is gone (task already
            // finished; registry removal raced the finish) — nothing to do.
            Some(cancel) => {
                let _ = cancel.send(true);
                Ok(())
            }
            None => Err("Remote command was not found or already finished".to_string()),
        }
    }

    fn exec_response(&self, outcome: &ExecOutcome) -> Value {
        json!({
            "success": true,
            "output": outcome.output,
            "exitCode": outcome.exit_code,
        })
    }

    /// Per-connection AI terminal mode; unknown connections read `off`.
    /// Re-reads `<data_dir>/agent-modes.json` when present so toolbar toggles
    /// saved by `DBX.app` take effect immediately in sibling MCP sidecars.
    pub fn agent_terminal_mode(&self, connection_id: &str) -> AgentTerminalMode {
        if agent_terminal::modes_path(&self.data_dir).exists() {
            let disk = agent_terminal::load_modes(&self.data_dir);
            let mode = disk
                .get(connection_id)
                .copied()
                .unwrap_or(AgentTerminalMode::Off);
            if let Ok(mut modes) = self.agent_modes.lock() {
                *modes = disk;
            }
            return mode;
        }
        self.agent_modes
            .lock()
            .ok()
            .and_then(|modes| modes.get(connection_id).copied())
            .unwrap_or(AgentTerminalMode::Off)
    }

    pub(super) fn set_agent_terminal_mode(
        &self,
        connection_id: &str,
        mode: AgentTerminalMode,
    ) -> Result<(), String> {
        let snapshot = {
            let mut modes = self
                .agent_modes
                .lock()
                .map_err(|_| "Agent mode registry is poisoned".to_string())?;
            if mode == AgentTerminalMode::Off {
                // Persisted off is the default: dropping the entry keeps the
                // file bounded by connections the user actually opted in.
                modes.remove(connection_id);
            } else {
                modes.insert(connection_id.to_string(), mode);
            }
            modes.clone()
        };
        agent_terminal::save_modes(&self.data_dir, &snapshot)
    }

    /// Acquires the session's agent-execution lock for the caller. The owned
    /// guard is returned so `ssh_exec_terminal_tool` can hold it across the
    /// approval wait and the whole run — holding across `await` is the
    /// deliberate serialization (a queued command must wait out an in-flight
    /// approval, not race it). Per-session by design: different connections
    /// keep running in parallel.
    pub(crate) async fn agent_exec_guard(
        &self,
        session_id: &str,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>, String> {
        let session = self.session(session_id).await?;
        let lock = Arc::clone(&session.agent_exec_lock);
        Ok(lock.lock_owned().await)
    }

    /// Runs an AI/MCP command inside the session's interactive PTY: the
    /// command is typed into the user's terminal (visible, interruptible),
    /// the output is captured by a session-level recorder, and the captured
    /// text is returned once a fresh prompt settles. On timeout the partial
    /// output is returned with `incomplete: true` and the command keeps
    /// running in the terminal for the user to take over.
    pub async fn exec_in_terminal(
        &self,
        session_id: &str,
        tool: &str,
        command: &str,
        risk: CommandRisk,
        timeout_secs: Option<u64>,
        emitter: &PluginEmitter,
    ) -> Result<Value, String> {
        let session = self
            .sessions
            .read()
            .await
            .get(session_id)
            .cloned()
            .ok_or(NO_TERMINAL_SESSION_MESSAGE.to_string())?;
        // Strip control characters so the injected text cannot drive the
        // terminal or the auto-sudo state machine (same trust domain as the
        // quick-command bar: raw keyboard input, no shell quoting surface).
        let command = agent_terminal::sanitize_command(command)?;
        let timeout = Duration::from_secs(
            timeout_secs
                .unwrap_or(PLAIN_EXEC_TIMEOUT.as_secs())
                .clamp(5, 300),
        );

        // Install the recorder before injecting so no output is lost. The
        // first line of the command gates settling: without its echo the
        // recorder would settle on the login-banner prompt before the shell
        // even processed the injection (boot-restore race).
        let echo_fragment = command
            .lines()
            .next()
            .unwrap_or_default()
            .trim()
            .to_string();
        {
            let mut slot = session
                .agent_recorder
                .lock()
                .map_err(|_| "Terminal recorder is poisoned".to_string())?;
            let mut recorder = TerminalRecorder::default();
            recorder.arm(&echo_fragment);
            *slot = Some(recorder);
        }
        let _ = emitter.event(
            "ssh/agent/notice",
            json!({
                "sessionId": session_id,
                "tool": tool,
                "command": command,
                "risk": risk.name(),
            }),
        );

        // Inject like the quick-command bar: raw text plus a carriage
        // return on the session's PTY input queue. The send is bounded so a
        // zombie session (dead read loop, full queue) cannot park the agent
        // call forever.
        let payload = format!("{command}\r").into_bytes();
        let injected = tokio::time::timeout(
            Duration::from_secs(5),
            session.terminal_tx.send(TerminalCommand::Input(payload)),
        )
        .await;
        match injected {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                if let Ok(mut slot) = session.agent_recorder.lock() {
                    *slot = None;
                }
                return Err(format!("Terminal is closed: {error}"));
            }
            Err(_) => {
                if let Ok(mut slot) = session.agent_recorder.lock() {
                    *slot = None;
                }
                return Err("Terminal is not accepting input (session unresponsive)".to_string());
            }
        }

        // Poll the recorder: prompt-seen plus 300ms of silence, or deadline.
        // A closed session (workbench tab closed mid-run) ends the wait with
        // a dedicated error instead of masquerading as a timeout.
        let deadline = tokio::time::Instant::now() + timeout;
        let mut poll_cycles = 0usize;
        let timed_out = loop {
            tokio::time::sleep(Duration::from_millis(50)).await;
            poll_cycles += 1;
            let settled = session
                .agent_recorder
                .lock()
                .ok()
                .and_then(|slot| slot.as_ref().map(TerminalRecorder::is_settled))
                .unwrap_or(false);
            if settled {
                break false;
            }
            if poll_cycles.is_multiple_of(20)
                && !self.sessions.read().await.contains_key(session_id)
            {
                if let Ok(mut slot) = session.agent_recorder.lock() {
                    slot.take();
                }
                let _ = emitter.event(
                    "ssh/agent/finish",
                    json!({ "sessionId": session_id, "status": "timeout" }),
                );
                return Err("Terminal session was closed while the command was running".to_string());
            }
            if tokio::time::Instant::now() >= deadline {
                break true;
            }
        };

        // Always remove the recorder; the read loop skips the empty slot.
        let recorder = session
            .agent_recorder
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        let output = match recorder {
            Some(mut recorder) => {
                if timed_out {
                    // Force the capture closed; the command keeps running in
                    // the terminal and the AI gets the partial output.
                    recorder.finish();
                }
                recorder.take_output(&command)
            }
            None => String::new(),
        };

        let _ = emitter.event(
            "ssh/agent/finish",
            json!({
                "sessionId": session_id,
                "status": if timed_out { "timeout" } else { "done" },
            }),
        );

        // exitCode stays null without shell integration: the AI judges from
        // the output text. `interrupted` is reserved for the workbench
        // interrupt button and stays false on this path.
        Ok(json!({
            "output": output,
            "exitCode": null,
            "mode": "terminal",
            "incomplete": timed_out,
            "interrupted": false,
        }))
    }

    /// 在连接的**已连接会话**上执行命令（监控面板 `ssh/multi-exec` 专用）：
    /// 不新拨连接、不碰凭据；返回合并输出、退出码与连接只读标记。真正执行前
    /// 由调用方按只读标记跑 `multi_exec::command_gate`。
    /// 连接只读标记（批量执行门禁用；不信任前端）。
    pub async fn connection_read_only(&self, connection_id: &str) -> Result<bool, String> {
        Ok(self.stored_connection(connection_id).await?.read_only)
    }

    pub async fn exec_on_live_connection(
        &self,
        connection_id: &str,
        command: &str,
        timeout_secs: u64,
        confirm_destructive: bool,
    ) -> Result<(String, i32, bool), String> {
        let stored = self.stored_connection(connection_id).await?;
        // Defense in depth: the caller's wave gate saw an earlier snapshot of
        // the read-only flag. Re-check against the config we are about to dial
        // so a read-only toggle can never slip a write between gate and exec.
        crate::multi_exec::command_gate(command, stored.read_only, confirm_destructive)?;
        let handle = self
            .live_handle_for_connection(connection_id)
            .await
            .ok_or_else(|| format!("No live SSH session for connection '{connection_id}'"))?;
        let outcome = exec::exec_plain(
            &handle,
            command,
            Duration::from_secs(timeout_secs),
            &stored.set_env,
        )
        .await?;
        Ok((outcome.output, outcome.exit_code, stored.read_only))
    }
}
