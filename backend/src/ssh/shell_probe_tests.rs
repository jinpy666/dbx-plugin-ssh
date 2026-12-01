//! shell 探测与终端 channel 流水线（shell_probe.rs，#326 后续）的回归。
//!
//! 用一个会记录「线路上谁先到、到了什么」的 russh 服务端，把确认延迟人为拉长
//! （模拟高 RTT），断言：
//! - 终端 channel 的 `CHANNEL_OPEN` 先于探测 channel 到达，且两者背靠背（探测不再
//!   等终端确认 + PTY/shell 请求之后才起步）；
//! - PTY/shell 请求仍落在终端 channel 上、探测的 exec 仍落在探测 channel 上、探测
//!   结果仍驱动 per-prompt hook 写入终端；
//! - 服务端只放行一个 session channel（MaxSessions=1）时，被拒的是探测，终端照常打开；
//! - spawn 命令会话 / 终端打开失败的行为不变（不探测 / 报同样的错误）。

use super::*;
use dbx_plugin_sdk::PluginTransport;
use russh::server::{Auth, ChannelOpenHandle, Msg, Server as _, Session};
use russh::{Channel, ChannelId, ChannelOpenFailure, MethodSet, Pty};
use shell_probe::ShellProbe;
use std::sync::atomic::AtomicBool;
use std::time::Instant as StdInstant;

const PROBE_COMMAND: &str = "printf '%s' \"$SHELL\"";

#[derive(Debug, Clone, PartialEq, Eq)]
enum Event {
    Open { index: usize, id: ChannelId },
    Pty { id: ChannelId },
    Shell { id: ChannelId },
    Exec { id: ChannelId, command: String },
    Data { id: ChannelId, text: String },
}

type Events = Arc<Mutex<Vec<(StdInstant, Event)>>>;

#[derive(Clone)]
struct WireServer {
    events: Events,
    /// 确认 `CHANNEL_OPEN` 前人为等待多久（模拟 RTT）。
    confirm_delay: Duration,
    /// 最多放行几个 session channel，超出的被拒（MaxSessions 语义）。
    max_sessions: usize,
    opened: Arc<std::sync::atomic::AtomicUsize>,
}

impl WireServer {
    fn push(&self, event: Event) {
        self.events.lock().unwrap().push((StdInstant::now(), event));
    }
}

impl russh::server::Server for WireServer {
    type Handler = Self;
    fn new_client(&mut self, _peer: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl russh::server::Handler for WireServer {
    type Error = russh::Error;

    // none 即放行：本文件只关心认证之后的会话建立。
    async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let index = self
            .opened
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.push(Event::Open {
            index,
            id: channel.id(),
        });
        if index >= self.max_sessions {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        // 不阻塞服务端读循环：确认在后台延迟发出，后续请求照常到达。
        let delay = self.confirm_delay;
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            reply.accept().await;
        });
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _col_width: u32,
        _row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.push(Event::Pty { id: channel });
        session.channel_success(channel)?;
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.push(Event::Shell { id: channel });
        session.channel_success(channel)?;
        // 一个形似提示符的尾巴：读循环据此判定 readline 已就绪。
        session.data(channel, b"mock$ ".to_vec())?;
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let command = String::from_utf8_lossy(data).into_owned();
        self.push(Event::Exec {
            id: channel,
            command: command.clone(),
        });
        session.channel_success(channel)?;
        if command == PROBE_COMMAND {
            session.data(channel, b"/bin/bash".to_vec())?;
            session.eof(channel)?;
            session.close(channel)?;
        }
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.push(Event::Data {
            id: channel,
            text: String::from_utf8_lossy(data).into_owned(),
        });
        Ok(())
    }
}

async fn spawn_wire_server(
    confirm_delay: Duration,
    max_sessions: usize,
) -> (u16, Events, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind wire server");
    let port = listener.local_addr().expect("addr").port();
    let mut methods = MethodSet::empty();
    methods.push(russh::MethodKind::None);
    let config = Arc::new(russh::server::Config {
        methods,
        keys: vec![russh::keys::PrivateKey::from(
            russh::keys::ssh_key::private::Ed25519Keypair::from_seed(
                &[9; russh::keys::ssh_key::private::Ed25519PrivateKey::BYTE_SIZE],
            ),
        )],
        auth_rejection_time: Duration::from_millis(5),
        auth_rejection_time_initial: Some(Duration::from_millis(5)),
        ..Default::default()
    });
    let events: Events = Arc::new(Mutex::new(Vec::new()));
    let mut server = WireServer {
        events: events.clone(),
        confirm_delay,
        max_sessions,
        opened: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
    };
    let task = tokio::spawn(async move {
        let _ = server.run_on_socket(config, &listener).await;
    });
    (port, events, task)
}

fn test_emitter() -> PluginEmitter {
    let output: Arc<Mutex<Box<dyn std::io::Write + Send>>> =
        Arc::new(Mutex::new(Box::new(Vec::<u8>::new())));
    PluginEmitter::for_tests(output, PluginTransport::JsonLines)
}

fn open_request(spawn_command: Option<&str>) -> SessionOpenRequest {
    SessionOpenRequest {
        connection_id: "wire-conn".into(),
        workbench_id: "workbench-1".into(),
        reuse_authenticated_transport: false,
        reuse_authenticated_session_id: None,
        requested_session_id: None,
        spawn_command: spawn_command.map(str::to_owned),
        cols: 80,
        rows: 24,
    }
}

async fn open_on(
    port: u16,
    spawn_command: Option<&str>,
) -> (Arc<SshRuntime>, Result<Value, String>) {
    let data_dir = std::env::temp_dir().join(format!("dbx-shell-probe-{}", Uuid::new_v4()));
    let runtime = Arc::new(SshRuntime::new(data_dir).with_auto_trust_keys());
    let connection = StoredConnection::from_lifecycle_params(&json!({
        "connection": {
            "id": "wire-conn",
            "name": "wire",
            "db_type": "ssh",
            "host": "127.0.0.1",
            "port": port,
            "username": "uqzvhgtr",
            "external_config": { "authentication": "auto" },
        }
    }))
    .expect("connection");
    runtime.store_connection(connection).unwrap();
    let result = runtime
        .open_session(&open_request(spawn_command), "wire-open", test_emitter())
        .await;
    (runtime, result)
}

/// 等到 `pred` 对事件快照成立；超时返回最后一次快照供断言报错。
async fn wait_for(
    events: &Events,
    timeout: Duration,
    pred: impl Fn(&[(StdInstant, Event)]) -> bool,
) -> Vec<(StdInstant, Event)> {
    let deadline = StdInstant::now() + timeout;
    loop {
        let snapshot = events.lock().unwrap().clone();
        if pred(&snapshot) || StdInstant::now() >= deadline {
            return snapshot;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn opens(events: &[(StdInstant, Event)]) -> Vec<(StdInstant, ChannelId)> {
    events
        .iter()
        .filter_map(|(at, event)| match event {
            Event::Open { id, .. } => Some((*at, *id)),
            _ => None,
        })
        .collect()
}

fn hook_typed(events: &[(StdInstant, Event)], terminal: ChannelId) -> bool {
    events.iter().any(|(_, event)| {
        matches!(event, Event::Data { id, text } if *id == terminal && text.contains("__DBX_CWD_ACTIVE"))
    })
}

#[tokio::test]
async fn terminal_and_probe_channels_open_back_to_back() {
    // 确认延迟 400ms ≈ 一个很慢的 RTT：旧流程里探测的 CHANNEL_OPEN 要等终端
    // 确认回来（+400ms）后才发出，两次 open 相隔 ≥ 400ms。
    let (port, events, server) = spawn_wire_server(Duration::from_millis(400), 8).await;
    let (runtime, result) = open_on(port, None).await;
    let opened = result.expect("open session");

    let snapshot = wait_for(&events, Duration::from_secs(6), |events| {
        let opened = opens(events);
        opened.len() >= 2 && hook_typed(events, opened[0].1)
    })
    .await;
    let channels = opens(&snapshot);
    assert_eq!(channels.len(), 2, "terminal + probe: {snapshot:?}");
    let (terminal_at, terminal_id) = channels[0];
    let (probe_at, probe_id) = channels[1];
    assert!(
        probe_at.duration_since(terminal_at) < Duration::from_millis(200),
        "the probe must not wait for the terminal channel to be confirmed: gap {:?}",
        probe_at.duration_since(terminal_at)
    );

    // 终端 channel 拿到 PTY + shell，探测 channel 拿到探测 exec，互不串线。
    assert!(snapshot
        .iter()
        .any(|(_, e)| *e == Event::Pty { id: terminal_id }));
    assert!(snapshot
        .iter()
        .any(|(_, e)| *e == Event::Shell { id: terminal_id }));
    assert!(snapshot.iter().any(|(_, e)| *e
        == Event::Exec {
            id: probe_id,
            command: PROBE_COMMAND.to_string()
        }));
    assert!(
        !snapshot
            .iter()
            .any(|(_, e)| matches!(e, Event::Pty { id } | Event::Shell { id } if *id == probe_id)),
        "the probe channel must never get a PTY/shell"
    );
    // 探测结果（bash）仍驱动 hook 写入终端 channel。
    assert!(hook_typed(&snapshot, terminal_id), "{snapshot:?}");

    runtime
        .close_session(opened["sessionId"].as_str().unwrap())
        .await
        .unwrap();
    server.abort();
}

#[tokio::test]
async fn rejected_probe_channel_does_not_break_the_terminal() {
    // MaxSessions=1：终端先到先得，探测被拒——会话照常打开，只是不装 hook。
    let (port, events, server) = spawn_wire_server(Duration::from_millis(20), 1).await;
    let (runtime, result) = open_on(port, None).await;
    let opened = result.expect("terminal must open even when the probe is refused");

    let snapshot = wait_for(&events, Duration::from_secs(3), |events| {
        events.iter().any(|(_, e)| matches!(e, Event::Shell { .. }))
    })
    .await;
    let channels = opens(&snapshot);
    assert_eq!(channels.len(), 2, "{snapshot:?}");
    assert!(snapshot
        .iter()
        .any(|(_, e)| *e == Event::Shell { id: channels[0].1 }));
    // 留出足够时间让 hook 本会被写入。
    tokio::time::sleep(Duration::from_millis(600)).await;
    let snapshot = events.lock().unwrap().clone();
    assert!(
        !hook_typed(&snapshot, channels[0].1),
        "an unknown shell must not get a hook line typed into the PTY"
    );
    runtime
        .close_session(opened["sessionId"].as_str().unwrap())
        .await
        .unwrap();
    server.abort();
}

#[tokio::test]
async fn spawn_command_session_does_not_open_a_probe_channel() {
    let (port, events, server) = spawn_wire_server(Duration::from_millis(20), 8).await;
    let (runtime, result) = open_on(port, Some("echo hi")).await;
    let opened = result.expect("spawn command session");
    let snapshot = wait_for(&events, Duration::from_secs(3), |events| {
        events.iter().any(|(_, e)| matches!(e, Event::Exec { .. }))
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let snapshot_after = events.lock().unwrap().clone();
    assert_eq!(
        opens(&snapshot_after).len(),
        1,
        "command sessions replace the shell, so there is nothing to probe: {snapshot:?}"
    );
    assert!(snapshot_after.iter().any(|(_, e)| matches!(
        e,
        Event::Exec { command, .. } if command == "sh -c 'echo hi'"
    )));
    runtime
        .close_session(opened["sessionId"].as_str().unwrap())
        .await
        .unwrap();
    server.abort();
}

#[tokio::test]
async fn terminal_open_failure_keeps_its_error_message() {
    // 服务端一个 session channel 都不放行：错误文案与旧流程一致，
    // 且不会遗留在途探测。
    let (port, _events, server) = spawn_wire_server(Duration::from_millis(20), 0).await;
    let (_runtime, result) = open_on(port, None).await;
    let error = result.expect_err("terminal open refused");
    assert!(
        error.starts_with("Failed to open terminal channel:"),
        "{error}"
    );
    server.abort();
}

struct SetOnDrop(Arc<AtomicBool>);

impl Drop for SetOnDrop {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

#[tokio::test]
async fn dropping_an_in_flight_probe_cancels_its_task() {
    let dropped = Arc::new(AtomicBool::new(false));
    let guard = SetOnDrop(dropped.clone());
    let probe = ShellProbe::from_task(tokio::spawn(async move {
        let _guard = guard;
        std::future::pending::<RemoteShell>().await
    }));
    tokio::task::yield_now().await;
    drop(probe);
    for _ in 0..100 {
        if dropped.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the probe task kept running after the probe handle was dropped");
}

#[tokio::test]
async fn cancelled_probe_degrades_to_other_shell() {
    let task = tokio::spawn(std::future::pending::<RemoteShell>());
    task.abort();
    assert_eq!(
        ShellProbe::from_task(task).finish().await,
        RemoteShell::Other
    );
}

#[tokio::test]
async fn serial_switch_restores_the_old_probe_after_terminal_confirm_ordering() {
    // 降级开关：探测的 CHANNEL_OPEN 等终端确认（400ms）之后才发出，与旧流程一致。
    let (port, events, server) = spawn_wire_server(Duration::from_millis(400), 8).await;
    let data_dir = std::env::temp_dir().join(format!("dbx-shell-probe-{}", Uuid::new_v4()));
    let runtime = Arc::new(SshRuntime::new(data_dir).with_auto_trust_keys());
    let connection = StoredConnection::from_lifecycle_params(&json!({
        "connection": {
            "id": "wire-conn", "name": "wire", "db_type": "ssh",
            "host": "127.0.0.1", "port": port, "username": "uqzvhgtr",
            "external_config": { "authentication": "auto" },
        }
    }))
    .expect("connection");
    let (handle, _jumps) = runtime
        .connect_headless(&connection)
        .await
        .expect("connect");
    let clock = PhaseClock::start();
    let (opened, probe) =
        shell_probe::open_terminal_channel_ordered(&handle, true, &clock, true).await;
    opened.expect("terminal channel");
    let probe = probe.expect("probe requested");
    let _ = probe.finish().await;
    let channels = opens(&events.lock().unwrap().clone());
    assert_eq!(channels.len(), 2);
    assert!(
        channels[1].0.duration_since(channels[0].0) >= Duration::from_millis(350),
        "serial mode must open the probe channel only after the terminal is confirmed"
    );
    server.abort();
}

/// #108：是否发探测的判定真值表。「禁用自动键入」必须压住探测——否则堡垒机类
/// 连接虽然不装 hook，仍会白开一个 exec 通道去探测 shell。
#[test]
fn shell_probe_is_skipped_when_auto_input_is_disabled() {
    // 普通交互式 shell 会话：探测。
    assert!(shell_probe::wants_shell_probe(None, "", false));
    // 勾选「禁用自动键入」：不探测，即使是交互式 shell 会话。
    assert!(!shell_probe::wants_shell_probe(None, "", true));
    // spawn exec / 连接级 remote_command 本就替换 shell，无论开关如何都不探测。
    assert!(!shell_probe::wants_shell_probe(
        Some("tail -f log"),
        "",
        false
    ));
    assert!(!shell_probe::wants_shell_probe(None, "exec zsh", false));
    assert!(!shell_probe::wants_shell_probe(
        Some("tail -f log"),
        "",
        true
    ));
    assert!(!shell_probe::wants_shell_probe(None, "exec zsh", true));
}
