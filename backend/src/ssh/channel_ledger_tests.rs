//! channel ledger 单元测试：台账记录/移除/拒绝 dump、轮转边界、label 脱敏与
//! 并发写线程的落盘完整性。测试全部使用临时目录，不触碰真实数据目录。

use super::channel_ledger::*;
use russh::{ChannelOpenFailure, Error as RusshError};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

const CONN_A: usize = 0x1111;
const CONN_B: usize = 0x2222;

fn read_lines(path: &std::path::Path) -> Vec<String> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(str::to_string)
        .collect()
}

#[test]
fn per_connection_ledger_tracks_and_removes_channels() {
    let mut state = LiveState::default();
    let open_a1 = state.open(CONN_A, "ssh/pty", 3, 1_000);
    let open_a2 = state.open(CONN_A, "exec", 7, 1_500);
    let open_b = state.open(CONN_B, "sftp", 3, 1_700);

    assert_eq!(open_a1, "OPEN id=3 label=ssh/pty t=1000 live=1");
    assert_eq!(open_a2, "OPEN id=7 label=exec t=1500 live=2");
    assert_eq!(open_b, "OPEN id=3 label=sftp t=1700 live=1");
    assert_eq!(state.live_count(CONN_A), 2);
    assert_eq!(state.live_count(CONN_B), 1);

    // 同一 channel id 在不同连接上互不覆盖。
    let close_a2 = state.close(CONN_A, 7, 2_500);
    assert_eq!(close_a2, "CLOSE id=7 label=exec t=2500 live=1");
    assert_eq!(state.live_count(CONN_A), 1);
    assert_eq!(state.live_count(CONN_B), 1);

    // 幂等关闭：重复关闭不会变成负数活数。
    let close_again = state.close(CONN_A, 7, 2_600);
    assert_eq!(close_again, "CLOSE id=7 label=unknown t=2600 live=1");
    assert_eq!(state.live_count(CONN_A), 1);
}

#[test]
fn refusal_dumps_only_this_connections_live_set_sorted_with_ages() {
    let mut state = LiveState::default();
    state.open(CONN_A, "ssh/pty", 3, 1_000);
    state.open(CONN_A, "sftp", 9, 2_000);
    state.open(CONN_A, "exec", 12, 4_500);
    state.open(CONN_B, "other-conn", 1, 0);

    let line = state.refused(CONN_A, "exec", "max-sessions", 5_000);
    assert_eq!(
        line,
        "REFUSED label=exec reason=max-sessions t=5000 live=3 lanes=0 \
         [3:ssh/pty:4s 9:sftp:3s 12:exec:0s]"
    );
    // 其他连接的通道不进入本连接的 dump。
    assert!(!line.contains("other-conn"));

    let empty = state.refused(CONN_B, "sftp/lane", "budget", 6_000);
    assert_eq!(
        empty,
        "REFUSED label=sftp/lane reason=budget t=6000 live=1 lanes=0 [1:other-conn:6s]"
    );
}

#[test]
fn lane_budget_counters_are_reported_in_refusal_dump() {
    let mut state = LiveState::default();
    state.lane_acquired(CONN_A);
    state.lane_acquired(CONN_A);
    state.open(CONN_A, "ssh/pty", 2, 100);
    assert_eq!(
        state.refused(CONN_A, "sftp/lane", "budget", 900),
        "REFUSED label=sftp/lane reason=budget t=900 live=1 lanes=2 [2:ssh/pty:0s]"
    );
    state.lane_released(CONN_A);
    // 释放次数多于获取也不会下溢。
    state.lane_released(CONN_A);
    state.lane_released(CONN_A);
    assert_eq!(
        state.refused(CONN_A, "sftp/lane", "budget", 1_000),
        "REFUSED label=sftp/lane reason=budget t=1000 live=1 lanes=0 [2:ssh/pty:0s]"
    );
}

#[test]
fn labels_are_sanitized_to_a_single_whitelisted_token() {
    assert_eq!(sanitize_label("ssh/pty"), "ssh/pty");
    assert_eq!(
        sanitize_label("bad\nlabel\r\twith spaces"),
        "bad_label__with_spaces"
    );
    assert_eq!(sanitize_label(""), "unknown");
    assert_eq!(sanitize_label("***"), "___");
    let long = "a".repeat(MAX_LABEL_CHARS + 20);
    assert_eq!(sanitize_label(&long).len(), MAX_LABEL_CHARS);

    let mut state = LiveState::default();
    let injected = state.open(CONN_A, "evil\nOPEN id=99 label=spoof", 1, 10);
    assert!(!injected.contains('\n') && !injected.contains('\r'));
    assert_eq!(injected.matches("OPEN ").count(), 1);
    assert!(injected.contains("label=evil_OPEN_id_99_label_spoof"));
}

#[test]
fn refusal_reason_is_a_static_category_and_never_echoes_server_text() {
    let other = RusshError::ChannelOpenFailure(ChannelOpenFailure::Other {
        code: 9,
        reason: "remote-secret-path-/home/user".to_string(),
    });
    let reason = refusal_reason(&other);
    assert_eq!(reason, "channel-refused");
    assert!(!reason.contains("secret") && !reason.contains("/home"));

    assert_eq!(
        refusal_reason(&RusshError::ChannelOpenFailure(
            ChannelOpenFailure::AdministrativelyProhibited
        )),
        "max-sessions"
    );
    assert_eq!(
        refusal_reason(&RusshError::ChannelOpenFailure(
            ChannelOpenFailure::ResourceShortage
        )),
        "max-sessions"
    );
    assert_eq!(
        refusal_reason(&RusshError::ChannelOpenFailure(
            ChannelOpenFailure::ConnectFailed
        )),
        "channel-refused"
    );
    assert_eq!(refusal_reason(&RusshError::Disconnect), "open-failed");
}

#[test]
fn writer_rotates_at_256_kib_and_retains_one_generation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join(LOG_NAME);
    // 先用惰性填充把文件推到 256 KiB 边界。
    std::fs::write(&path, vec![b'x'; ROTATE_BYTES as usize]).unwrap();
    let mut writer = LogWriter::with_limit(path.clone(), ROTATE_BYTES);
    writer
        .write_line("OPEN id=1 label=ssh/pty t=1 live=1")
        .unwrap();

    let rotated = rotated_path(&path);
    let old = std::fs::metadata(&rotated).expect("rotated generation");
    assert_eq!(old.len(), ROTATE_BYTES);
    let fresh = read_lines(&path);
    assert_eq!(
        fresh,
        vec!["OPEN id=1 label=ssh/pty t=1 live=1".to_string()]
    );

    // 再写一条仍在 256 KiB 以下，不产生新的轮转；旧的 .1 被覆盖。
    writer
        .write_line("CLOSE id=1 label=ssh/pty t=2 live=0")
        .unwrap();
    assert_eq!(std::fs::metadata(&rotated).unwrap().len(), ROTATE_BYTES);
    assert_eq!(
        read_lines(&path),
        vec![
            "OPEN id=1 label=ssh/pty t=1 live=1".to_string(),
            "CLOSE id=1 label=ssh/pty t=2 live=0".to_string()
        ]
    );
}

#[test]
fn writer_does_not_rotate_below_threshold() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join(LOG_NAME);
    let mut writer = LogWriter::with_limit(path.clone(), 1_024);
    for index in 0..5 {
        writer
            .write_line(&format!("OPEN id={index} label=exec t=1 live=1"))
            .unwrap();
    }
    assert!(!rotated_path(&path).exists());
    assert_eq!(read_lines(&path).len(), 5);
}

#[test]
fn background_writer_thread_preserves_every_line_under_concurrency() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join(LOG_NAME);
    let (tx, rx) = mpsc::channel::<WriterMsg>();
    let writer_path = path.clone();
    let dropped = Arc::new(AtomicU64::new(0));
    let join = std::thread::spawn(move || writer_loop(writer_path, rx, dropped));

    let mut producers = Vec::new();
    for producer in 0..8u32 {
        let tx = tx.clone();
        producers.push(std::thread::spawn(move || {
            for index in 0..25u32 {
                let id = producer * 100 + index;
                tx.send(WriterMsg::Line(format!(
                    "OPEN id={id} label=exec t=1 live=1"
                )))
                .unwrap();
            }
        }));
    }
    drop(tx);
    for producer in producers {
        producer.join().unwrap();
    }

    // 所有发送端已丢弃：写线程排空队列后退出，join 即保证全部落盘。
    join.join().unwrap();

    let lines = read_lines(&path);
    assert_eq!(lines.len(), 1 + 8 * 25, "START + every concurrent line");
    assert!(lines[0].starts_with("START version="));
    let mut ids: Vec<String> = lines[1..]
        .iter()
        .map(|line| {
            let mut parts = line.split_whitespace();
            assert_eq!(parts.next(), Some("OPEN"));
            parts.next().unwrap().to_string()
        })
        .collect();
    let before = ids.len();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), before, "no line lost or duplicated");
    assert_eq!(before, 200);
}

#[test]
fn flush_barrier_waits_for_prior_lines() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join(LOG_NAME);
    let (tx, rx) = mpsc::channel::<WriterMsg>();
    let writer_path = path.clone();
    let dropped = Arc::new(AtomicU64::new(0));
    let join = std::thread::spawn(move || writer_loop(writer_path, rx, dropped));
    let (done_tx, done_rx) = mpsc::channel();
    tx.send(WriterMsg::Line(
        "OPEN id=1 label=exec t=1 live=1".to_string(),
    ))
    .unwrap();
    tx.send(WriterMsg::Flush(done_tx)).unwrap();
    done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("writer flushed");
    assert_eq!(read_lines(&path).len(), 2);
    drop(tx);
    join.join().unwrap();
}

#[test]
fn bounded_queue_drops_excess_lines_and_counts_them() {
    let dropped = AtomicU64::new(0);
    let (tx, rx) = mpsc::sync_channel::<WriterMsg>(1);
    assert!(enqueue_line(
        &tx,
        "OPEN id=1 label=exec t=1 live=1".to_string(),
        &dropped
    ));
    assert!(!enqueue_line(
        &tx,
        "OPEN id=2 label=exec t=1 live=1".to_string(),
        &dropped
    ));
    assert!(!enqueue_line(
        &tx,
        "OPEN id=3 label=exec t=1 live=1".to_string(),
        &dropped
    ));
    assert_eq!(dropped.load(Ordering::Relaxed), 2);
    // 接收端释放后队列可继续入队。
    drop(rx);
    assert!(!enqueue_line(
        &tx,
        "OPEN id=4 label=exec t=1 live=1".to_string(),
        &dropped
    ));
    assert_eq!(dropped.load(Ordering::Relaxed), 2);
}

#[test]
fn writer_surfaces_dropped_line_count_and_resets_counter() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join(LOG_NAME);
    let (tx, rx) = mpsc::channel::<WriterMsg>();
    let dropped = Arc::new(AtomicU64::new(2));
    let writer_path = path.clone();
    let writer_dropped = Arc::clone(&dropped);
    let join = std::thread::spawn(move || writer_loop(writer_path, rx, writer_dropped));
    tx.send(WriterMsg::Line(
        "OPEN id=1 label=exec t=1 live=1".to_string(),
    ))
    .unwrap();
    let (done_tx, done_rx) = mpsc::channel();
    tx.send(WriterMsg::Flush(done_tx)).unwrap();
    done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("writer flushed");
    assert_eq!(dropped.load(Ordering::Relaxed), 0);
    let lines = read_lines(&path);
    assert_eq!(lines.len(), 3, "START + DROPPED + line");
    assert!(lines[1].starts_with("DROPPED count=2 t="), "{lines:?}");
    assert_eq!(lines[2], "OPEN id=1 label=exec t=1 live=1");
    drop(tx);
    join.join().unwrap();
}

#[test]
fn refusal_throttle_dedupes_within_window_and_prunes_stale_entries() {
    let mut map: HashMap<(usize, &'static str, &'static str), u64> = HashMap::new();
    assert!(should_log_refusal(
        &mut map,
        (CONN_A, "exec", "max-sessions"),
        1_000
    ));
    assert!(!should_log_refusal(
        &mut map,
        (CONN_A, "exec", "max-sessions"),
        1_500
    ));
    assert!(should_log_refusal(
        &mut map,
        (CONN_A, "exec", "max-sessions"),
        6_000
    ));
    assert!(should_log_refusal(
        &mut map,
        (CONN_A, "sftp", "budget"),
        6_000
    ));
    assert!(!should_log_refusal(
        &mut map,
        (CONN_A, "sftp", "budget"),
        10_999
    ));
    assert!(should_log_refusal(
        &mut map,
        (CONN_A, "sftp", "budget"),
        11_000
    ));
    // 超过 5 秒的旧条目被清理，连接 churn 不会让去重表无限增长。
    assert_eq!(map.len(), 1);
}

#[test]
fn init_creates_log_file_for_new_data_dirs_and_is_idempotent() {
    let dir_a = tempfile::tempdir().expect("tempdir");
    let dir_b = tempfile::tempdir().expect("tempdir");
    init(dir_a.path());
    assert!(dir_a.path().join(LOG_NAME).is_file());
    init(dir_b.path());
    assert!(dir_b.path().join(LOG_NAME).is_file());
    init(dir_b.path());
    assert!(dir_b.path().join(LOG_NAME).is_file());
}

// ===== 真实调用路径：mock russh 服务端上的打开/关闭/拒绝 =====

use russh::server::{Auth, ChannelOpenHandle, Msg as ServerMsg, Server as _, Session};
use russh::{Channel as RusshChannel, MethodSet};

#[derive(Clone)]
struct LedgerWireServer {
    allow_sessions: bool,
}

impl russh::server::Server for LedgerWireServer {
    type Handler = Self;
    fn new_client(&mut self, _peer: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl russh::server::Handler for LedgerWireServer {
    type Error = russh::Error;

    async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _channel: RusshChannel<ServerMsg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.allow_sessions {
            reply.accept().await;
        } else {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
        }
        Ok(())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        _channel: RusshChannel<ServerMsg>,
        _host: &str,
        _port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.allow_sessions {
            reply.accept().await;
        } else {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
        }
        Ok(())
    }
}

async fn spawn_ledger_server(allow_sessions: bool) -> (u16, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let mut methods = MethodSet::empty();
    methods.push(russh::MethodKind::None);
    let config = std::sync::Arc::new(russh::server::Config {
        methods,
        keys: vec![russh::keys::PrivateKey::from(
            russh::keys::ssh_key::private::Ed25519Keypair::from_seed(
                &[7; russh::keys::ssh_key::private::Ed25519PrivateKey::BYTE_SIZE],
            ),
        )],
        auth_rejection_time: Duration::from_millis(5),
        auth_rejection_time_initial: Some(Duration::from_millis(5)),
        ..Default::default()
    });
    let mut server = LedgerWireServer { allow_sessions };
    let task = tokio::spawn(async move {
        let _ = server.run_on_socket(config, &listener).await;
    });
    (port, task)
}

async fn connect_ledger_handle(
    port: u16,
) -> (
    Arc<super::SshRuntime>,
    Arc<russh::client::Handle<super::SshClient>>,
    tempfile::TempDir,
) {
    let dir = tempfile::tempdir().expect("tempdir");
    let runtime = Arc::new(super::SshRuntime::new(dir.path().to_path_buf()).with_auto_trust_keys());
    let connection = super::StoredConnection::from_lifecycle_params(&serde_json::json!({
        "connection": {
            "id": "ledger-conn",
            "name": "ledger",
            "db_type": "ssh",
            "host": "127.0.0.1",
            "port": port,
            "username": "tester",
            "external_config": { "authentication": "auto" },
        }
    }))
    .expect("connection");
    let (handle, _jumps) = runtime
        .connect_headless(&connection)
        .await
        .expect("connect");
    (runtime, handle, dir)
}

#[tokio::test]
async fn real_open_path_registers_success_and_unregisters_on_guard_drop() {
    let (port, server) = spawn_ledger_server(true).await;
    let (_runtime, handle, _dir) = connect_ledger_handle(port).await;

    let (channel, guard) = open_session_guarded(&handle, "exec")
        .await
        .expect("session channel opens");
    let id = channel.id().number();
    assert_eq!(snapshot(&handle), vec![(id, "exec".to_string())]);

    drop(guard);
    assert!(
        snapshot(&handle).is_empty(),
        "dropping the guard must remove the live entry"
    );
    drop(channel);
    server.abort();
}

#[tokio::test]
async fn real_open_path_logs_refusal_and_leaves_no_live_entry() {
    let (port, server) = spawn_ledger_server(false).await;
    let (_runtime, handle, _dir) = connect_ledger_handle(port).await;

    let error = open_session_guarded(&handle, "exec")
        .await
        .expect_err("server rejects session channels");
    assert_eq!(refusal_reason(&error), "max-sessions");
    assert!(snapshot(&handle).is_empty());
    server.abort();
}

#[tokio::test]
async fn real_direct_tcpip_path_registers_and_refuses_in_ledger() {
    let (port, server) = spawn_ledger_server(true).await;
    let (_runtime, handle, _dir) = connect_ledger_handle(port).await;

    let (channel, guard) = open_direct_tcpip_guarded(
        &handle,
        "forward/local",
        "127.0.0.1".to_string(),
        80,
        "127.0.0.1".to_string(),
        12345,
    )
    .await
    .expect("direct-tcpip channel opens");
    let live = snapshot(&handle);
    assert_eq!(live.len(), 1);
    assert_eq!(live[0].1, "forward/local");
    drop(guard);
    assert!(snapshot(&handle).is_empty());
    drop(channel);
    server.abort();

    let (port, server) = spawn_ledger_server(false).await;
    let (_runtime, handle, _dir) = connect_ledger_handle(port).await;
    let error = match open_direct_tcpip_guarded(
        &handle,
        "forward/socks",
        "127.0.0.1".to_string(),
        80,
        "127.0.0.1".to_string(),
        12345,
    )
    .await
    {
        Ok(_) => panic!("server rejects direct-tcpip channels"),
        Err(error) => error,
    };
    assert_eq!(refusal_reason(&error), "max-sessions");
    assert!(snapshot(&handle).is_empty());
    server.abort();
}

#[test]
fn production_channel_sites_are_wired_to_the_ledger() {
    let cases: &[(&str, &str, &[&str])] = &[
        (
            "lifecycle.rs",
            include_str!("lifecycle.rs"),
            &["channel_ledger::init"],
        ),
        (
            "leases.rs",
            include_str!("leases.rs"),
            &["lane_acquired_key", "lane_released_key", "refused_key"],
        ),
        (
            "shell_probe.rs",
            include_str!("shell_probe.rs"),
            &["open_session_guarded(handle, \"ssh/pty\")"],
        ),
        (
            "open_session.rs",
            include_str!("open_session.rs"),
            &[
                "let (mut channel, ledger) = opened?;",
                "sftp_ledger: Mutex::new(None)",
            ],
        ),
        (
            "sftp_session.rs",
            include_str!("sftp_session.rs"),
            &[
                "open_session_guarded(&session.handle, \"sftp\")",
                "sftp_ledger",
            ],
        ),
        (
            "terminal_stream.rs",
            include_str!("terminal_stream.rs"),
            &["open_session_guarded(handle, \"shell-probe\")"],
        ),
        (
            "download_lanes.rs",
            include_str!("download_lanes.rs"),
            &["open_session_guarded(&session.handle, \"sftp/lane\")"],
        ),
        (
            "upload_parallel.rs",
            include_str!("upload_parallel.rs"),
            &["open_session_guarded(&session.handle, \"sftp/lane\")"],
        ),
        (
            "tree_parallel.rs",
            include_str!("tree_parallel.rs"),
            &["_lane_ledgers"],
        ),
        (
            "exec.rs",
            include_str!("../exec.rs"),
            &[
                "open_session_guarded(handle, \"exec\")",
                "open_session_guarded(handle, \"sudo/keepalive\")",
            ],
        ),
        (
            "exec/sudo_start.rs",
            include_str!("../exec/sudo_start.rs"),
            &["open_session_guarded(handle, label)"],
        ),
        (
            "exec/sudo_shell.rs",
            include_str!("../exec/sudo_shell.rs"),
            &["\"sudo/shell\""],
        ),
        (
            "docker/logs_stream.rs",
            include_str!("../docker/logs_stream.rs"),
            &["open_session_guarded(handle, \"docker/logs\")"],
        ),
        (
            "docker/terminal_io.rs",
            include_str!("../docker/terminal_io.rs"),
            &["\"docker/terminal\""],
        ),
        (
            "monitor.rs",
            include_str!("../monitor.rs"),
            &["open_session_guarded(handle, \"monitor\")"],
        ),
        (
            "task_provider.rs",
            include_str!("../task_provider.rs"),
            &[
                "open_session_guarded(handle, \"task/stream\")",
                "open_session_guarded(handle, \"task/sftp\")",
            ],
        ),
        (
            "forward.rs",
            include_str!("../forward.rs"),
            &["\"forward/local\"", "\"forward/socks\""],
        ),
    ];
    for (name, source, needles) in cases {
        for needle in *needles {
            assert!(
                source.contains(needle),
                "{name} must wire {needle:?} to the channel ledger"
            );
        }
    }
}
