use super::*;

/// Publish every queued output chunk now. Called before state frames, control
/// actions and channel teardown so nothing can overtake buffered PTY bytes.
async fn flush_terminal_output(
    batch: &mut TerminalOutputBatch,
    session_id: &str,
    replay: &Arc<AsyncMutex<ReplayBuffer>>,
    emitter: &PluginEmitter,
) {
    if let Some(ready) = batch.flush() {
        publish_terminal(session_id, ready.stream, ready.data, replay, emitter).await;
    }
}

/// Feed one PTY chunk through the coalescer; the returned batches (stream
/// switch and/or size cap, never a split fragment) publish in order.
async fn queue_terminal_output(
    batch: &mut TerminalOutputBatch,
    session_id: &str,
    stream: TerminalStream,
    data: Vec<u8>,
    replay: &Arc<AsyncMutex<ReplayBuffer>>,
    emitter: &PluginEmitter,
) {
    for ready in batch.push(stream, data, Instant::now()) {
        publish_terminal(session_id, ready.stream, ready.data, replay, emitter).await;
    }
}

impl SshRuntime {
    pub(super) async fn open_session_timed(
        self: &Arc<Self>,
        request: &SessionOpenRequest,
        operation_id: &str,
        emitter: PluginEmitter,
        phase_clock: Arc<PhaseClock>,
    ) -> Result<Value, String> {
        // WT-4 (WezTerm `spawn` parity): resolve the optional command-session
        // request BEFORE any dial or transport lease, so a malformed command
        // fails closed without touching the shared transport at all. The
        // normalized command is wrapped as `sh -c '<escaped>'` here so the
        // exec branch stays a single `Some`/`None` decision.
        let spawn_exec = normalized_spawn_command(request.spawn_command.as_deref())?
            .map(|command| spawn_exec_payload(&command));
        let connection_id = request.connection_id.as_str();
        let workbench_id = request.workbench_id.as_str();
        let reuse_authenticated_transport = request.reuse_authenticated_transport;
        let cols = request.cols;
        let rows = request.rows;
        let connection = self
            .connections
            .read()
            .map_err(|_| "Connection registry is poisoned".to_string())?
            .get(connection_id)
            .cloned()
            .ok_or("Connection is not active; reopen it from DBX")?;
        // A copied workbench gets its own PTY channel, replay buffer and
        // terminal task, but deliberately shares the already authenticated
        // SSH transport. This avoids replaying an MFA challenge without ever
        // caching or reusing the OTP itself. A normal "new session" keeps the
        // old behavior and establishes a fully independent transport.
        let reuse_source = if reuse_authenticated_transport {
            let sessions = self.sessions.read().await;
            let source = if let Some(source_session_id) =
                request.reuse_authenticated_session_id.as_deref()
            {
                sessions
                    .get(source_session_id)
                    .filter(|entry| {
                        entry.connection_id == connection_id
                            && entry.connected.load(Ordering::Acquire)
                    })
                    .cloned()
            } else {
                // Compatibility for direct callers that know only the older
                // boolean contract: choose a deterministic live source.
                sessions
                    .values()
                    .filter(|entry| {
                        entry.connection_id == connection_id
                            && entry.connected.load(Ordering::Acquire)
                    })
                    .min_by_key(|entry| entry.created_seq)
                    .cloned()
            };
            source
                .map(|source| {
                    let orchestration = source
                        .orchestration
                        .read()
                        .map_err(|_| "SSH authentication state is unavailable".to_string())?
                        .clone();
                    // Reserve while the sessions read lock still prevents
                    // close_session from removing/releasing the source.
                    source.transport_lease.retain();
                    Ok::<_, String>((
                        Arc::clone(&source.handle),
                        Arc::clone(&source.transport_lease),
                        orchestration,
                    ))
                })
                .transpose()?
        } else {
            None
        };
        if reuse_authenticated_transport && reuse_source.is_none() {
            return Err(
                "No live authenticated SSH connection is available to duplicate; use New session to reconnect"
                    .to_string(),
            );
        }
        let (connection, handle, transport_lease, inherited_orchestration, reused_transport) =
            if let Some((handle, transport_lease, orchestration)) = reuse_source {
                eprintln!(
                    "[ssh-trace] open_session connection_id={connection_id} workbench_id={workbench_id} reuse_authenticated_transport=true"
                );
                (
                    connection,
                    handle,
                    transport_lease,
                    Some(orchestration),
                    true,
                )
            } else {
                eprintln!(
                    "[ssh-trace] open_session connection_id={connection_id} workbench_id={workbench_id} -> {}:{} auth={:?} reuse_authenticated_transport=false",
                    connection.host, connection.port, connection.authentication
                );
                // D9: 拨号前解析 password_command，使取回的凭据同时作用于登录链与
                // 本会话的 sudo 编排（下游 dial_and_authenticate 看到非空密码即不再
                // 重复执行——单次执行语义）。
                let connection = resolve_password_command(&connection).await;
                let (handle, jump_chain) = self
                    .connect_authenticated(&connection, operation_id, Some(emitter.clone()))
                    .await?;
                eprintln!("[ssh-trace] open_session dial+auth ok");
                let handle = Arc::new(handle);
                let ledger_key = channel_ledger::connection_key(handle.as_ref());
                (
                    connection,
                    handle,
                    Arc::new(SharedTransportLease::new(
                        jump_chain.into_iter().map(Arc::new).collect::<Vec<_>>(),
                        ledger_key,
                    )),
                    None,
                    false,
                )
            };
        let terminal = async {
            let remote_shell = RemoteShell::Unknown;
            let directory_tracking_supported = true;
            // #326：shell 探测与终端 channel 同时起步（shell_probe.rs）。
            // #108：禁用自动键入的连接不探测 shell（探测结果只用于装 hook）。
            let (opened, probe) = open_terminal_channel_with_probe(
                &handle,
                wants_shell_probe(
                    spawn_exec.as_deref(),
                    &connection.remote_command,
                    connection.disable_auto_input,
                ),
                &phase_clock,
                reused_transport,
            )
            .await;
            let (mut channel, ledger) = opened?;
            phase_clock.mark("channel_open");
            channel
                .request_pty(true, "xterm-256color", cols.max(1), rows.max(1), 0, 0, &[])
                .await
                .map_err(|error| format!("Failed to request SSH PTY: {error}"))?;
            // Client-specified SetEnv rides on the interactive session too,
            // in ssh(1) order: PTY first, env next, shell/exec last.
            exec::apply_connection_env(&mut channel, &connection.set_env).await?;
            // X11 forwarding (OpenSSH -X parity): gated on the connection-scoped
            // preference; a refused request only disables X11, never the shell.
            if crate::x11::enabled_from(&self.data_dir) {
                match crate::x11::arm_session() {
                    Ok(cookie_hex) => {
                        if let Err(error) = channel
                            .request_x11(true, false, crate::x11::X11_AUTH_PROTOCOL, cookie_hex, 0)
                            .await
                        {
                            eprintln!("[x11] x11-req refused by server: {error}");
                        }
                    }
                    Err(error) => eprintln!("[x11] cannot arm the forwarding gate: {error}"),
                }
            }
            if let Some(command) = spawn_exec.as_deref() {
                // WT-4 (command session): exec `sh -c '<escaped command>'`
                // instead of a shell — see docs/PROTOCOL.zh-CN.md「同
                // transport 命令会话」. Explicit per-open request wins over
                // the connection-level remote_command.
                channel
                    .exec(true, command.as_bytes())
                    .await
                    .map_err(|error| format!("Failed to start remote command: {error}"))?;
            } else if connection.remote_command.is_empty() {
                channel
                    .request_shell(true)
                    .await
                    .map_err(|error| format!("Failed to start SSH shell: {error}"))?;
            } else {
                channel
                    .exec(true, connection.remote_command.as_bytes())
                    .await
                    .map_err(|error| format!("Failed to start remote command: {error}"))?;
            }
            Ok::<_, String>((
                remote_shell,
                directory_tracking_supported,
                channel,
                probe,
                ledger,
            ))
        }
        .await;
        let (mut remote_shell, directory_tracking_supported, mut channel, probe, ledger) =
            match terminal {
                Ok(terminal) => terminal,
                Err(error) => {
                    transport_lease.release().await;
                    return Err(error);
                }
            };

        let mut session_id = request
            .requested_session_id
            .as_deref()
            .filter(|id| valid_requested_session_id(id))
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let (terminal_tx, mut terminal_rx) = mpsc::channel(256);
        let replay = Arc::new(AsyncMutex::new(ReplayBuffer::default()));
        let bound_profile = {
            let store = sudo_profiles::load_store(&self.data_dir);
            effective_sudo_profile(&connection, &store)
        };
        let orchestration =
            Arc::new(RwLock::new(inherited_orchestration.unwrap_or_else(|| {
                resolved_sudo_auth(&connection, bound_profile.as_ref())
            })));
        // In-terminal Quick Sudo: answers sudo password / 2FA prompts while
        // the user keeps typing normal commands (ported from tiny-rdm). The
        // watcher is attached here and re-synced on every runtime settings
        // update, so configuring Quick Sudo after connecting still arms it.
        let entry = Arc::new(SessionEntry {
            connection_id: connection.id.clone(),
            workbench_id: RwLock::new(workbench_id.to_string()),
            read_only: connection.read_only,
            connected: AtomicBool::new(true),
            created_at_secs: unix_now_secs(),
            created_seq: self.session_seq.fetch_add(1, Ordering::Relaxed),
            handle,
            phase_clock: phase_clock.clone(),
            transport_lease,
            orchestration: orchestration.clone(),
            sudo_lane: Mutex::new(None),
            sudo_shell: Arc::new(AsyncMutex::new(None)),
            auto_sudo: Arc::new(Mutex::new(None)),
            auto_sudo_approval: Arc::new(Mutex::new(None)),
            triggers: Arc::new(Mutex::new(None)),
            terminal_tx,
            replay: replay.clone(),
            sftp: AsyncMutex::new(None),
            sftp_ledger: Mutex::new(None),
            agent_recorder: Arc::new(Mutex::new(None)),
            session_recorder: Arc::new(Mutex::new(None)),
            agent_exec_lock: Arc::new(AsyncMutex::new(())),
        });
        Self::sync_auto_sudo(&entry, &connection);
        Self::sync_triggers(&entry, &connection);
        let mut sessions = self.sessions.write().await;
        if sessions.contains_key(&session_id) {
            session_id = Uuid::new_v4().to_string();
        }
        sessions.insert(session_id.clone(), entry.clone());

        // Terminal activity keepalive (opt-in per connection): resets
        // server-side idle policies that watch PTY input, which protocol
        // keepalives don't satisfy. Holds only the command sender, so the
        // loop ends as soon as the session's read loop drops its receiver.
        if connection.terminal_keepalive_secs > 0 && !connection.disable_auto_input {
            spawn_terminal_keepalive(
                entry.terminal_tx.clone(),
                connection.terminal_keepalive_secs,
            );
        }

        // Prompt-hook arming (issue t8y2/dbx#10750): every interactive shell
        // session arms the per-prompt OSC 7 hook for its whole lifetime so the
        // frontend can keep the next prompt off the tail of un-newlined output
        // (FinalShell/WindTerm behavior); the SFTP directory-follow toggle
        // consumes the same frames. Detection runs off the read loop — probing
        // inside a select! arm can stall the loop for the detection timeout —
        // and the resolved shell rides the command queue into the loop, FIFO
        // with the startup-commands input lines below. Only real shell
        // sessions: spawn exec / remote_command replace the shell, so typing
        // the hook line there would feed the command's stdin.
        // `probe` 仅在交互式 shell 会话且未禁用自动键入时创建（见上方 terminal 块）。
        if let Some(probe) = probe {
            let hook_tx = entry.terminal_tx.clone();
            tokio::spawn(async move {
                let shell = probe.finish().await;
                let _ = hook_tx
                    .send(TerminalCommand::InstallPromptHook { shell })
                    .await;
            });
        }

        // Startup commands (Tabby "Login scripts" parity, M7 P0-4): after the
        // shell is up, type the connection's pre-configured command sequence
        // through the same input channel the keepalive uses. Only for real
        // shell sessions — a RemoteCommand or WT-4 spawn exec replaces the
        // shell, so typing into it is a semantic conflict (documented in
        // PROTOCOL.zh-CN.md). The event reports only the count and completion:
        // command contents can carry secrets and never reach logs or events.
        if spawn_exec.is_none()
            && !connection.disable_auto_input
            && startup_commands::executes_for(&connection.remote_command)
        {
            // Form field (#343) first, then the workbench list; read-only
            // connections only ever type provably read-only commands.
            let outcome = startup_form::build_plan(
                &connection.startup_commands,
                startup_commands::load_plan(&self.data_dir, &connection.id),
                connection.read_only,
            );
            let startup_skipped = outcome.skipped;
            let plan = outcome.commands;
            if !plan.is_empty() {
                let terminal_tx = entry.terminal_tx.clone();
                let startup_emitter = emitter.clone();
                let startup_session_id = session_id.clone();
                let startup_count = plan.len();
                tokio::spawn(async move {
                    let completed = startup_commands::inject_sequence(&plan, |payload| {
                        let terminal_tx = terminal_tx.clone();
                        async move {
                            terminal_tx
                                .send(TerminalCommand::Input(payload))
                                .await
                                .is_ok()
                        }
                    })
                    .await;
                    let _ = startup_emitter.event(
                        "ssh/startup",
                        json!({
                            "sessionId": startup_session_id,
                            "count": startup_count,
                            "completed": completed,
                            "skipped": startup_skipped,
                        }),
                    );
                });
            }
        }

        let task_id = session_id.clone();
        let directory_marker_id = session_id.clone();
        let sessions = self.sessions.clone();
        // 自发断开收尾要清传输登记（'static spawn 拿不到 &self）：克隆运行时
        // 句柄进读循环任务。
        let runtime_for_cleanup = Arc::clone(self);
        // Auto-record 提示事件在 spawn 之后仍要用 emitter（主闭包已 move 走
        // 原值），提前留一个克隆；录制器槽同理（entry 已 move 进读循环任务）。
        let auto_record_emitter = emitter.clone();
        let auto_record_slot = Arc::clone(&entry.session_recorder);
        let auto_record_connection_id = entry.connection_id.clone();
        // #108：连接级「禁用自动键入」。开启时根本不探测 shell、不装 hook，
        // 启动输出也不再被扣住（见 defer_initial_prompt）。
        let auto_input_disabled = connection.disable_auto_input;
        let defer_initial_prompt = !auto_input_disabled
            && interactive_shell_session(spawn_exec.as_deref(), &connection.remote_command);
        tokio::spawn(phase_clock.clone().scope_owned(async move {
            // Dropping the guard when the read loop exits logs CLOSE.
            let _ledger = ledger;
            let mut initial_output = defer_initial_prompt.then_some(Vec::new());
            let initial_output_started = defer_initial_prompt.then_some(Instant::now());
            let mut disconnect_reason = None;
            let mut directory_filter = DirectoryHandshakeFilter::default();
            let mut directory_tracking_enabled = false;
            // #287：shell 探测可能在登录 shell 读完 rc、把 tty 交给 readline
            // 之前就返回。此时写 hook 会被行规程原样回显、随后又被 readline
            // 重绘，屏幕上就出现两遍脚本文本。推迟到首个提示符可见（或用户
            // 先输入）后再写。
            let mut pending_prompt_hook: Option<RemoteShell> = None;
            // #108：启动输出的证据判定（None = 尚未判定）。判为菜单/二次输入后，
            // 本会话任何路径（含显式目录跟随）都不再自动向 PTY 键入 hook。
            let mut startup_evidence: Option<hook_gate::StartupEvidence> = None;
            // 启动窗口内收到的显式「开启目录跟随」：等证据，见 notify_unavailable_if_wanted。
            let mut explicit_hook_wanted = false;
            // 提示符尾巴第一次出现的时刻。SSH 分片会让缓冲末尾「暂时」不带
            // 换行，只有静默一拍（见 ticker 的 PROMPT_TAIL_SETTLE）才说明那是
            // 真提示符而不是横幅被拆包。
            let mut prompt_tail_since: Option<Instant> = None;
            // #90：ZMODEM 触发检测（远端 sz 发起的 ZRQINIT）。字节全透传，
            // 检测器只产出事件边沿；事件窗口超时后自动复位（详见
            // zmodem_detect 模块注释）。
            let mut zmodem_detector = crate::zmodem_detect::Detector::new();
            let mut directory_timeout = tokio::time::interval(Duration::from_millis(250));
            directory_timeout.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            // 跨帧 UTF-8 增量解码的尾部残留：多字节字符恰跨 SSH 包边界时，
            // 逐帧独立 lossy 解码会把字符劈成两个 U+FFFD，中文提示词的触发器/
            // auto-sudo 匹配稳定 miss（帧边界取决于远端写盘分片，非确定）。
            // 只有 stdout 进文本观察链（stderr 直喂 recorder 原始字节）。
            let mut stdout_utf8_carry: Vec<u8> = Vec::new();
            // #352：把同一 PTY 读循环里的连续小帧合并成有界批再发。洪峰时
            // sshd 每包几百字节，宿主桥会把每一帧当独立事件（base64 + Tauri
            // emit），事件率可达数万/秒；前置合帧把过桥事件数压回字节上限
            // 的量级，且不改变字节顺序与流标签。
            let mut output_batch = TerminalOutputBatch::new(TERMINAL_BATCH_BYTES, TERMINAL_BATCH_DELAY);
            loop {
                // #326：提示符静默判定按尾巴形状精确唤醒，不再等 250ms ticker 对齐。
                let settle_at = prompt_settle_deadline(pending_prompt_hook, initial_output.as_deref(), prompt_tail_since);
                let output_at = output_batch.deadline();
                tokio::select! {
                    _ = wake_at(output_at) => {
                        if let Some(ready) = output_batch.poll(Instant::now()) {
                            publish_terminal(&task_id, ready.stream, ready.data, &replay, &emitter).await;
                        }
                    }
                    _ = async {
                        tokio::select! { _ = directory_timeout.tick() => {}, _ = wake_at(settle_at) => {} }
                    } => {
                        // 控制/状态发布（启动尾部、hook、目录跟踪失败等）必须先
                        // 排空已合帧的数据，避免状态帧越过更早的 PTY 字节。
                        flush_terminal_output(&mut output_batch, &task_id, &replay, &emitter).await;
                        // #287 主路径：尾巴静默一拍即视为提示符。ticker 250ms
                        // 一跳、数据到达会刷新 prompt_tail_since，所以这里只
                        // 会在「shell 停在提示符等输入」时命中；持续输出的横幅
                        // 永远刷得到新时刻，不会被误判成就绪。
                        let tail_settled = prompt_tail_settled(prompt_tail_since, initial_output.as_deref());
                        let flush_hook = initial_output.as_deref().is_some_and(|buffer| {
                            should_flush_pending_hook(pending_prompt_hook, buffer, tail_settled)
                        });
                        let mut flush_hook = flush_hook;
                        if flush_hook {
                            // #108：没有 shell 提示符的正向证据（菜单/二次输入/未知）就
                            // 不键入 hook，被扣住的启动输出原样放行（提示符不会被重绘）。
                            if let Some(data) = hook_gate::release_unless_shell(&mut startup_evidence, &mut pending_prompt_hook, &mut initial_output) {
                                flush_hook = false;
                                prompt_tail_since = None;
                                if !data.is_empty() {
                                    publish_terminal(&task_id, TerminalStream::Stdout, data, &replay, &emitter).await;
                                }
                                hook_gate::notify_unavailable_if_wanted(&mut explicit_hook_wanted, &task_id, &replay, &emitter).await;
                            }
                        }
                        if flush_hook {
                            // 先取走缓冲再装 hook：后续 stdout 直接走正常发布
                            // 路径，脚本只写一次。
                            let held = initial_output.take().unwrap_or_default();
                            let shell = pending_prompt_hook.take().unwrap_or(remote_shell);
                            remote_shell = shell;
                            directory_tracking_enabled = true;
                            directory_filter.begin(directory_tracking_marker(&directory_marker_id));
                            let script = directory_tracking_script(&directory_marker_id, shell);
                            if channel.data(script.as_bytes()).await.is_err() { break; }
                            if let Some(data) = Some(strip_trailing_prompt(held))
                                .filter(|data| !data.is_empty())
                            {
                                publish_terminal(&task_id, TerminalStream::Stdout, data, &replay, &emitter).await;
                            }
                            prompt_tail_since = None;
                        }
                        if initial_output_started.is_some_and(|started| started.elapsed() >= REMOTE_SHELL_DETECTION_TIMEOUT + Duration::from_secs(1)) {
                            if let Some(data) = initial_output.take() {
                                // #287 兜底：一直没有识别出提示符（例如自定
                                // 义 shell 提示带换行），但又必须释放被扣住的
                                // 启动输出。此刻 shell 早已就绪，补装 hook，
                                // 避免用户不输入时目录跟踪永远不生效。
                                if let Some(shell) = pending_prompt_hook
                                    .take()
                                    .filter(|_| hook_gate::shell_evidence(&mut startup_evidence, &data))
                                {
                                    directory_tracking_enabled = true;
                                    directory_filter.begin(directory_tracking_marker(&directory_marker_id));
                                    let script = directory_tracking_script(&directory_marker_id, shell);
                                    if channel.data(script.as_bytes()).await.is_err() { break; }
                                }
                                if !data.is_empty() {
                                    publish_terminal(&task_id, TerminalStream::Stdout, data, &replay, &emitter).await;
                                }
                                if !directory_tracking_enabled {
                                    hook_gate::notify_unavailable_if_wanted(&mut explicit_hook_wanted, &task_id, &replay, &emitter).await;
                                }
                            }
                        }
                        if let Some(data) = directory_filter.flush_if_timed_out() {
                            // 与主数据路径同一检测器：握手窗口里冲刷的字节同样
                            // 参与 ZMODEM 触发检测（#90）。字节照常发布，检测器
                            // 只产出事件边沿。
                            if zmodem_detector.feed(&data, unix_now_ms()) {
                                let _ = emitter.event(
                                    "ssh/zmodem",
                                    json!({ "sessionId": task_id, "kind": "zrqinit" }),
                                );
                            }
                            if !data.is_empty() {
                                publish_terminal(&task_id, TerminalStream::Stdout, data, &replay, &emitter).await;
                            }
                        }
                        if directory_filter.take_failed() {
                            directory_tracking_enabled = false;
                            publish_terminal(
                                &task_id,
                                TerminalStream::State,
                                b"directory-tracking-unavailable".to_vec(),
                                &replay,
                                &emitter,
                            ).await;
                        }
                        // 推迟的 OTP 应答：TOTP 窗口滚动后自动补答（并发同靶
                        // sudo 提示撞重放保护时的排队语义）。先取值再写通道，
                        // 让互斥锁守卫在 .await 前释放。
                        let deferred_otp = entry
                            .auto_sudo
                            .lock()
                            .unwrap_or_else(|poison| poison.into_inner())
                            .as_mut()
                            .and_then(|auto| auto.take_deferred_otp(unix_now_secs()));
                        if let Some((kind, answer)) = deferred_otp {
                            let mut payload = answer.into_bytes();
                            payload.push(b'\r');
                            if channel.data(&payload[..]).await.is_err() { break; }
                            let _ = emitter.event("ssh/auto-sudo", json!({
                                "sessionId": task_id,
                                "kind": if kind == exec::AutoSudoKind::Totp { "otp" } else { "password" },
                            }));
                        }
                    }
                    command = terminal_rx.recv() => {
                        // 控制命令（键入/resize/目录跟踪/关闭）与已缓冲输出有
                        // 序关系：先落屏再处理，避免 UI 看到的输出顺序倒置。
                        flush_terminal_output(&mut output_batch, &task_id, &replay, &emitter).await;
                        match command {
                        Some(TerminalCommand::Input(data)) => {
                            // #287：用户在首个提示符出现前就输入。先补装
                            // hook，让脚本排在按键之前；否则脚本字节会在
                            // readline 就绪后重绘，插进用户正在输入的行里。
                            if let Some(data) = hook_gate::release_unless_shell(&mut startup_evidence, &mut pending_prompt_hook, &mut initial_output) {
                                // #108：先于提示符的输入同样要先有正向证据，否则不抢先装 hook。
                                if !data.is_empty() {
                                    publish_terminal(&task_id, TerminalStream::Stdout, data, &replay, &emitter).await;
                                }
                                hook_gate::notify_unavailable_if_wanted(&mut explicit_hook_wanted, &task_id, &replay, &emitter).await;
                            }
                            if let Some(shell) = pending_prompt_hook.take() {
                                if let Some(held) = initial_output.take() {
                                    if let Some(held) = Some(strip_trailing_prompt(held))
                                        .filter(|data| !data.is_empty())
                                    {
                                        publish_terminal(
                                            &task_id,
                                            TerminalStream::Stdout,
                                            held,
                                            &replay,
                                            &emitter,
                                        )
                                        .await;
                                    }
                                }
                                directory_tracking_enabled = true;
                                directory_filter
                                    .begin(directory_tracking_marker(&directory_marker_id));
                                let script =
                                    directory_tracking_script(&directory_marker_id, shell);
                                if channel.data(script.as_bytes()).await.is_err() { break; }
                            }
                            // Feed the keystrokes to the auto-sudo watcher before
                            // writing: it needs the submitted command line to tell
                            // sudo's bare `Password:` prompt from `docker login`'s
                            // identical one. Lock released before the await.
                            let mut approval_cancelled = false;
                            if let Ok(mut slot) = entry.auto_sudo.lock() {
                                if let Some(auto) = slot.as_mut() {
                                    auto.note_input(&data);
                                    approval_cancelled = !auto.is_approval_pending();
                                }
                            }
                            if approval_cancelled {
                                // Typing means the operator took the prompt over
                                // manually; drop the dialog request so a late
                                // approve cannot inject credentials.
                                let _ = entry
                                    .auto_sudo_approval
                                    .lock()
                                    .unwrap_or_else(|poison| poison.into_inner())
                                    .take();
                            }
                            if channel.data(&data[..]).await.is_err() { break; }
                        }
                        Some(TerminalCommand::Resize { cols, rows }) => {
                            let _ = channel.window_change(cols.max(1), rows.max(1), 0, 0).await;
                        }
                        Some(TerminalCommand::DirectoryTracking { enabled }) => {
                            if !enabled {
                                // Session-open arming made the hook session
                                // infrastructure: turning SFTP directory-follow
                                // off stops only the frontend navigation, while
                                // the per-prompt hook (and the prompt-newline
                                // fix built on it) stays armed for the session's
                                // lifetime. Tearing it down here would silently
                                // regress #10750 for follow-off users.
                                continue;
                            }
                            // #108：禁用自动键入，或启动输出判为菜单/二次输入（堡垒机）时，
                            // 显式开启——包括前端按持久化偏好在会话打开后自动发来的——
                            // 同样不键入 hook，按「不可用」回报，终端保持可用。
                            if auto_input_disabled || hook_gate::explicit_blocked(&mut startup_evidence, initial_output.as_deref()) {
                                pending_prompt_hook = None;
                                if let Some(data) = initial_output.take().filter(|data| !data.is_empty()) {
                                    publish_terminal(&task_id, TerminalStream::Stdout, data, &replay, &emitter).await;
                                }
                                explicit_hook_wanted = true;
                                hook_gate::notify_unavailable_if_wanted(&mut explicit_hook_wanted, &task_id, &replay, &emitter).await;
                                continue;
                            }
                            // 启动窗口还开着（启动输出仍被扣住）：此刻没有任何证据可判，
                            // 立刻键入就是赌。会话打开时的后台探测随后必到（InstallPromptHook），
                            // 它与提示符静默/兜底/用户输入三处共用同一道证据门——这里只记下
                            // 「用户要了」，没装上时按 unavailable 回报。
                            if initial_output.is_some() && !directory_tracking_enabled {
                                explicit_hook_wanted = true;
                                continue;
                            }
                            if remote_shell == RemoteShell::Unknown {
                                remote_shell = detect_remote_shell(&entry.handle).await;
                            }
                            if remote_shell == RemoteShell::Other {
                                publish_terminal(
                                    &task_id,
                                    TerminalStream::State,
                                    b"directory-tracking-unavailable".to_vec(),
                                    &replay,
                                    &emitter,
                                ).await;
                                continue;
                            }
                            if directory_tracking_enabled {
                                continue;
                            }
                            // 显式开启目录跟踪会立刻安装 hook；取消 #287 的
                            // 延迟安装，避免 stdout 路径稍后再写一次同一脚本。
                            pending_prompt_hook = None;
                            let deferring_initial_prompt = initial_output.is_some();
                            if let Some(data) = initial_output.take().map(strip_trailing_prompt).filter(|data| !data.is_empty()) {
                                publish_terminal(&task_id, TerminalStream::Stdout, data, &replay, &emitter).await;
                            }
                            directory_tracking_enabled = true;
                            directory_filter.begin(directory_tracking_marker(&directory_marker_id));
                            if !deferring_initial_prompt {
                                publish_terminal(
                                    &task_id,
                                    TerminalStream::Stdout,
                                    b"\r\x1b[2K".to_vec(),
                                    &replay,
                                    &emitter,
                                ).await;
                            }
                            let script = directory_tracking_script(&directory_marker_id, remote_shell);
                            if channel.data(script.as_bytes()).await.is_err() { break; }
                        }
                        Some(TerminalCommand::InstallPromptHook { shell }) => {
                            // Detection normally finishes after the shell's first
                            // prompt. Hold that prompt off-screen and publish only
                            // the post-install one, instead of clearing an already
                            // visible line and causing a flash.
                            if matches!(shell, RemoteShell::Bash | RemoteShell::Zsh)
                                && !directory_tracking_enabled
                                && hook_gate::arm_on_probe(&mut startup_evidence, initial_output.as_deref())
                            {
                                // #287：探测可能先于登录 shell 的 rc/MOTD 完成。
                                // 只有缓冲区已经以“提示符尾巴”（非换行结尾）
                                // 收束时，才说明 readline 已经接管 tty、可以安全
                                // 写入；空缓冲或整行换行结尾说明 rc/MOTD 还在
                                // 跑，先记下 shell，等首个提示符（或用户输入）
                                // 再装，避免行规程回显 + readline 重绘两份。
                                let ready_now =
                                    initial_output.as_deref().is_some_and(ends_with_prompt_tail);
                                if initial_output.is_some() && !ready_now {
                                    remote_shell = shell;
                                    pending_prompt_hook = Some(shell);
                                } else {
                                    let buffered = initial_output.take();
                                    if let Some(data) = buffered.map(strip_trailing_prompt).filter(|data| !data.is_empty()) {
                                        publish_terminal(&task_id, TerminalStream::Stdout, data, &replay, &emitter).await;
                                    }
                                    remote_shell = shell;
                                    directory_tracking_enabled = true;
                                    directory_filter.begin(directory_tracking_marker(&directory_marker_id));
                                    let script = directory_tracking_script(&directory_marker_id, shell);
                                    if channel.data(script.as_bytes()).await.is_err() { break; }
                                }
                            } else {
                                if let Some(data) = initial_output.take().filter(|data| !data.is_empty()) {
                                    publish_terminal(&task_id, TerminalStream::Stdout, data, &replay, &emitter).await;
                                }
                                if !directory_tracking_enabled {
                                    hook_gate::notify_unavailable_if_wanted(&mut explicit_hook_wanted, &task_id, &replay, &emitter).await;
                                }
                            }
                        }
                        Some(TerminalCommand::AutoSudoDecision { request_id, approved }) => {
                            // Only the request still on screen may be answered:
                            // a late click from a dismissed prompt is ignored.
                            let matched = {
                                let mut slot = entry
                                    .auto_sudo_approval
                                    .lock()
                                    .unwrap_or_else(|poison| poison.into_inner());
                                if slot.as_ref().is_some_and(|pending| pending.request_id == request_id) {
                                    slot.take().is_some()
                                } else {
                                    false
                                }
                            };
                            if matched {
                                let answer = if approved {
                                    entry
                                        .auto_sudo
                                        .lock()
                                        .unwrap_or_else(|poison| poison.into_inner())
                                        .as_mut()
                                        .and_then(|auto| auto.take_approved_answer())
                                } else {
                                    if let Some(auto) = entry
                                        .auto_sudo
                                        .lock()
                                        .unwrap_or_else(|poison| poison.into_inner())
                                        .as_mut()
                                    {
                                        auto.deny_approval();
                                    }
                                    None
                                };
                                if let Some((kind, answer)) = answer {
                                    let mut payload = answer.into_bytes();
                                    payload.push(b'\r');
                                    if channel.data(&payload[..]).await.is_err() { break; }
                                    let _ = emitter.event("ssh/auto-sudo", json!({
                                        "sessionId": task_id,
                                        "kind": if kind == exec::AutoSudoKind::Totp { "otp" } else { "password" },
                                    }));
                                }
                            }
                        }
                        Some(TerminalCommand::Close { reason }) => {
                            disconnect_reason = reason;
                            let _ = channel.close().await;
                            break;
                        }
                        None => break,
                        }
                    },
                    message = channel.wait() => {
                        let (data, stream) = match message {
                            Some(ChannelMsg::Data { data }) => {
                                mark_once_current("first_remote_output");
                                (data.to_vec(), TerminalStream::Stdout)
                            }
                            Some(ChannelMsg::ExtendedData { data, .. }) => (data.to_vec(), TerminalStream::Stderr),
                            // #108 堡垒机跟进取证：目标机 exit 后应回到堡垒机的
                            // 服务器列表（同一通道续用），通道不该关闭。区分
                            // 「远端主动 EOF/Close」与流自然结束，为下一轮定位
                            // 是哪一侧先收线留下凭据（DBX 插件日志可见）。
                            Some(msg @ (ChannelMsg::Eof | ChannelMsg::Close)) => {
                                flush_terminal_output(&mut output_batch, &task_id, &replay, &emitter).await;
                                if let Some(data) = initial_output.take().filter(|data| !data.is_empty()) {
                                    publish_terminal(&task_id, TerminalStream::Stdout, data, &replay, &emitter).await;
                                }
                                // exit-signal（强杀）先于 Eof/Close 到达时已写入
                                // disconnect_reason，这里不覆盖；否则按干净退出归档。
                                disconnect_reason = remote_channel_closed_reason(disconnect_reason);
                                eprintln!("[ssh] terminal session {task_id}: channel ended by remote ({msg:?})");
                                break;
                            }
                            // SSH RFC 4254：shell 被信号终止时服务端先发
                            // exit-signal 再关 channel。记下强杀档位，随后的
                            // Eof/Close 不得降级为 remote-exit，前端据此保留
                            // tab 并提示「会话被远端终止」而不是静默关闭。
                            Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                                flush_terminal_output(&mut output_batch, &task_id, &replay, &emitter).await;
                                disconnect_reason = Some(REMOTE_KILLED_REASON);
                                eprintln!("[ssh] terminal session {task_id}: remote process killed by {signal_name:?}");
                                continue;
                            }
                            Some(ChannelMsg::ExitStatus { exit_status }) => {
                                flush_terminal_output(&mut output_batch, &task_id, &replay, &emitter).await;
                                // 干净退出先到：同样预置 reason，供后续
                                // Eof/Close 归档（exit_status 由终端输出自身呈现）。
                                if disconnect_reason.is_none() {
                                    disconnect_reason = remote_channel_exit_reason(Some(ChannelMsg::ExitStatus { exit_status }));
                                }
                                continue;
                            }
                            None => {
                                flush_terminal_output(&mut output_batch, &task_id, &replay, &emitter).await;
                                if let Some(data) = initial_output.take().filter(|data| !data.is_empty()) {
                                    publish_terminal(&task_id, TerminalStream::Stdout, data, &replay, &emitter).await;
                                }
                                eprintln!("[ssh] terminal session {task_id}: channel stream ended");
                                break;
                            }
                            _ => {
                                flush_terminal_output(&mut output_batch, &task_id, &replay, &emitter).await;
                                continue;
                            }
                        };
                        if stream == TerminalStream::Stdout {
                            let carry = &mut stdout_utf8_carry;
                            let chunk_text = decode_stream_text(carry, &data);
                            // Expect 式触发器先于终端 auto-sudo 观察（契约 D1
                            // 互斥防双答）：本 chunk 被触发器应答则跳过
                            // auto-sudo，反之亦然。锁在 .await 前释放。
                            let trigger_hit = {
                                let mut slot = entry
                                    .triggers
                                    .lock()
                                    .unwrap_or_else(|poison| poison.into_inner());
                                slot.as_mut().and_then(|engine| {
                                    engine.observe(&chunk_text, unix_now_ms()).map(|decision| {
                                        (
                                            decision,
                                            engine.placeholders().clone(),
                                            engine.pacing(),
                                        )
                                    })
                                })
                            };
                            let auto_observation = if trigger_hit.is_none() {
                                entry
                                    .auto_sudo
                                    .lock()
                                    .unwrap_or_else(|poison| poison.into_inner())
                                    .as_mut()
                                    .and_then(|auto| auto.observe_with_approval(&chunk_text))
                            } else {
                                None
                            };
                            if let Some((decision, placeholders, (sleep_ms, pass_sleep))) =
                                trigger_hit
                            {
                                // command 应答在本地先执行（10s 超时、退出码
                                // 校验；日志只记失败原因，绝不落命令输出）。
                                let segments = match decision.kind {
                                    triggers::TriggerKind::Command => {
                                        match decision.command.as_deref().map(|command| {
                                            triggers::run_credential_command(
                                                command,
                                                &placeholders,
                                            )
                                        }) {
                                            Some(runner) => match runner.await {
                                                Ok(answer) => triggers::pass_sleep_segments(
                                                    &answer,
                                                    sleep_ms,
                                                    pass_sleep,
                                                ),
                                                Err(error) => {
                                                    eprintln!(
                                                        "[ssh] trigger stage {}: {error}",
                                                        decision.stage
                                                    );
                                                    Vec::new()
                                                }
                                            },
                                            None => Vec::new(),
                                        }
                                    }
                                    _ => decision.segments,
                                };
                                // 分段写回：段间按 sleepMs 停顿（契约 §2.1）。
                                // timeout 决策没有可发送段但视为已处理；命令
                                // 执行失败则什么都没发。
                                let mut answered =
                                    matches!(decision.kind, triggers::TriggerKind::Timeout);
                                let mut channel_dead = false;
                                for (payload, delay_ms) in &segments {
                                    if *delay_ms > 0 {
                                        tokio::time::sleep(Duration::from_millis(*delay_ms))
                                            .await;
                                    }
                                    if channel.data(&payload[..]).await.is_err() {
                                        channel_dead = true;
                                        break;
                                    }
                                    answered = true;
                                }
                                if channel_dead {
                                    break;
                                }
                                // D6：事件只带 {sessionId, stage, kind}，永不
                                // 携带应答内容。命令执行失败时不发事件（不能
                                // 让宿主提示一次不存在的应答）。
                                if answered {
                                    let _ = emitter.event(
                                        "ssh/trigger",
                                        json!({
                                            "sessionId": task_id,
                                            "stage": decision.stage,
                                            "kind": decision.kind.name(),
                                        }),
                                    );
                                }
                            } else if let Some(observation) = auto_observation {
                                match observation {
                                    exec::AutoSudoObservation::Answer(kind, answer) => {
                                        let mut payload = answer.into_bytes();
                                        payload.push(b'\r');
                                        if channel.data(&payload[..]).await.is_err() { break; }
                                        let _ = emitter.event("ssh/auto-sudo", json!({
                                            "sessionId": task_id,
                                            "kind": if kind == exec::AutoSudoKind::Totp { "otp" } else { "password" },
                                        }));
                                    }
                                    exec::AutoSudoObservation::ApprovalRequired { kind, command } => {
                                        // Read-only opt-in: nothing is written
                                        // until the workbench confirms. The
                                        // request id is single-use and only the
                                        // RPC matching it can queue a decision.
                                        let request_id = Uuid::new_v4().to_string();
                                        *entry
                                            .auto_sudo_approval
                                            .lock()
                                            .unwrap_or_else(|poison| poison.into_inner()) =
                                            Some(PendingAutoSudoApproval {
                                                request_id: request_id.clone(),
                                            });
                                        let _ = emitter.event(
                                            "ssh/auto-sudo/approval-required",
                                            json!({
                                                "sessionId": task_id,
                                                "requestId": request_id,
                                                "kind": if kind == exec::AutoSudoKind::Totp { "otp" } else { "password" },
                                                "command": command,
                                            }),
                                        );
                                    }
                                    exec::AutoSudoObservation::ApprovalCancelled => {
                                        // The prompt disappeared (shell prompt
                                        // returned); a dialog still open in the
                                        // workbench can no longer match.
                                        let _ = entry
                                            .auto_sudo_approval
                                            .lock()
                                            .unwrap_or_else(|poison| poison.into_inner())
                                            .take();
                                    }
                                }
                            }
                            // Agent terminal capture: feed the recorder
                            // installed by `exec_in_terminal` so the AI sees
                            // what the terminal shows.
                            if let Ok(mut slot) = entry.agent_recorder.lock() {
                                if let Some(recorder) = slot.as_mut() {
                                    recorder.observe(&chunk_text);
                                }
                            }
                        }
                        if stream == TerminalStream::Stdout {
                            if let Some(buffer) = initial_output.as_mut() {
                                buffer.extend_from_slice(&data);
                                // #287：启动输出一直被扣住到首个提示符。
                                // 提示符不带换行，但「缓冲区此刻不以换行收尾」
                                // 本身不足以证明 readline 已接管——SSH 会按包
                                // 拆分横幅的长行，任何一次分片都让缓冲末尾暂时
                                // 没有换行。据此立刻写 hook 会在 rc/MOTD 仍在
                                // 输出时把脚本回显出来，正是要修的症状。这里只
                                // 记「尾巴出现时刻」，真正的 flush 交给 250ms
                                // ticker：尾巴静默一拍（150ms 无新数据）才说明
                                // shell 停在提示符上等输入；持续输出的横幅每次
                                // 都会刷新该时刻，不会误判。
                                prompt_tail_since = if ends_with_prompt_tail(buffer) {
                                    Some(Instant::now())
                                } else {
                                    None
                                };
                                continue;
                            }
                        }
                        let Some(data) = directory_filter.filter(&data) else { continue; };
                        // #90 ZMODEM 触发检测：远端 `sz` 用 ZRQINIT 开启下载会
                        // 话。ZMODEM 下载接收已由前端 sentry（zmodem.js）承接，
                        // 字节一律原样透传给终端路径（sentry 会消费协议帧）；
                        // 检测器只产出事件边沿（40s 事件窗口内去重重试），供
                        // UX 提示/观测。只在 Stdout 上扫（sz 的协议帧走
                        // stdout；stderr 原样直通）。ZRINIT（rz 上传）不触发；
                        // 窗口超时后自动复位，后续 `sz` 会再次上报。
                        let zmodem_detected =
                            stream == TerminalStream::Stdout && zmodem_detector.feed(&data, unix_now_ms());
                        if zmodem_detected {
                            let _ = emitter.event(
                                "ssh/zmodem",
                                json!({ "sessionId": task_id, "kind": "zrqinit" }),
                            );
                        }
                        if !data.is_empty() {
                            // Session recording capture: everything the terminal
                            // shows (stdout + stderr, post-filter) lands in the
                            // cast file when a recording is active.
                            if stream != TerminalStream::State {
                                if let Ok(mut slot) = entry.session_recorder.lock() {
                                    if let Some(recorder) = slot.as_mut() {
                                        recorder.observe(&data);
                                    }
                                }
                            }
                            queue_terminal_output(&mut output_batch, &task_id, stream, data, &replay, &emitter).await;
                        }
                        if directory_filter.take_failed() {
                            directory_tracking_enabled = false;
                            flush_terminal_output(&mut output_batch, &task_id, &replay, &emitter).await;
                            publish_terminal(
                                &task_id,
                                TerminalStream::State,
                                b"directory-tracking-unavailable".to_vec(),
                                &replay,
                                &emitter,
                            ).await;
                        }
                    }
                }
            }
            // 读循环结束前必须把已合帧的尾部输出落屏，再发断开状态帧。
            flush_terminal_output(&mut output_batch, &task_id, &replay, &emitter).await;
            entry.connected.store(false, Ordering::Release);
            // Auto-stop an active session recording: the file is finalized
            // even when the workbench never sent `ssh/recording/stop`.
            if let Ok(mut slot) = entry.session_recorder.lock() {
                if let Some(recorder) = slot.take() {
                    if let Err(error) = recorder.finish() {
                        eprintln!("[ssh-trace] recording auto-stop failed: {error}");
                    }
                }
            }
            publish_terminal(
                &task_id,
                TerminalStream::State,
                terminal_disconnect_state(disconnect_reason).to_vec(),
                &replay,
                &emitter,
            )
            .await;
            let _ = emitter.event(
                "ssh/session/state",
                session_disconnected_event(&task_id, &entry.connection_id, disconnect_reason),
            );
            // #373：自发断开（网络掉线、远端 shell 退出）不走 close_session，
            // 会话绑定的端口映射必须随会话一起 teardown——否则监听口僵留、
            // 状态永远停在「运行中」，每次连接都在死句柄上 open 失败（SendError
            // / open-failed），还挡住重连后的自动重建（端点冲突 + autoStart 命中
            // 活跃行）。趁会话仍在注册表清，-R 的服务端监听取消可搭尚未关闭的
            // handle；与 close_session 的收尾同序，幂等（行已删即空转）。
            runtime_for_cleanup.stop_session_forwards(&task_id).await;
            let removed = sessions.write().await.remove(&task_id);
            if let Some(removed) = removed {
                removed.transport_lease.release().await;
            }
            // 会话消失也要清传输登记（upload/download 表项、.part/spool 暂存、
            // metrics 缓存等）：它们此前只在 close_session 清——网络自发断开
            // 路径漏掉，表项与暂存文件会一直挂到 sidecar 退出。
            if let Err(error) = runtime_for_cleanup
                .cleanup_session_transfers(&task_id)
                .await
            {
                eprintln!("[ssh-trace] transfer cleanup after disconnect failed: {error}");
            }
        }));

        // Auto-record（M14）：偏好开启时对每个新会话自动挂录制器。只读连接
        // 不禁用（录制是被动输出捕获）；已有录制进行中则跳过——两种情形都
        // 经 `ssh/recording/auto` 事件提示一次，负载只带 id 不带内容。
        let emitter = auto_record_emitter;
        if session_recording::auto_record_enabled() {
            let mut slot = auto_record_slot
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if slot.is_some() {
                let _ = emitter.event(
                    "ssh/recording/auto",
                    json!({
                        "sessionId": session_id,
                        "skipped": true,
                    }),
                );
            } else {
                let recording_id = Uuid::new_v4().to_string();
                match session_recording::SessionRecorder::start(
                    &self.data_dir,
                    &recording_id,
                    &auto_record_connection_id,
                    &connection.host,
                    &session_id,
                    80,
                    24,
                ) {
                    Ok(recorder) => {
                        *slot = Some(recorder);
                        let _ = emitter.event(
                            "ssh/recording/auto",
                            json!({
                                "sessionId": session_id,
                                "recordingId": recording_id,
                            }),
                        );
                    }
                    Err(error) => {
                        eprintln!("[ssh-trace] auto-record start failed: {error}");
                    }
                }
            }
        }

        Ok(json!({
            "sessionId": session_id,
            "connectionId": connection.id,
            "connected": true,
            "sequence": 0,
            "chunkSize": TRANSFER_CHUNK_SIZE,
            "directoryTrackingSupported": directory_tracking_supported
        }))
    }
}
