//! 连接延迟探测（#328「自动检测连接延迟」）：对已建立的 SSH transport 发 SSH
//! 层 keepalive（全局请求 `want_reply=true`）并计时，得到真实的网络往返时延。
//!
//! 为什么是 SSH 层 ping 而不是 `echo` 命令：
//! - 不开 channel、不碰 PTY，终端里不会有任何可见输出或回显，也不会进 shell history；
//! - 不触发 sudo/审计、不占 MaxSessions，对服务器零额外登录；
//! - 计时的是 transport 往返（不含 shell 启动/命令执行），数值更稳。
//!
//! 未建立 transport 的连接没有可测对象，如实返回 `noTransport`（前端显示「—」），
//! 绝不为了测延迟而新拨号/登录（会触发真实认证与服务器审计）。

use super::*;

/// 单次探测超时：超过即判 `timeout`（前端显示「—」）。
pub(super) const LATENCY_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum LatencyState {
    /// 收到服务端应答（成功或「请求不识别」失败都算一次有效往返）。
    Ok,
    /// 超时无应答：链路卡住或服务端不再响应。
    Timeout,
    /// transport 已断开。
    Disconnected,
    /// 该连接当前没有已建立的 transport（未开会话）。
    NoTransport,
}

impl LatencyState {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            LatencyState::Ok => "ok",
            LatencyState::Timeout => "timeout",
            LatencyState::Disconnected => "disconnected",
            LatencyState::NoTransport => "noTransport",
        }
    }
}

/// 一次探测的结果。`rtt_ms` 仅在 `Ok` 时有值。
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct LatencyOutcome {
    pub state: LatencyState,
    pub rtt_ms: Option<f64>,
}

impl LatencyOutcome {
    fn of(state: LatencyState) -> Self {
        Self {
            state,
            rtt_ms: None,
        }
    }
}

/// 对一个 transport 做一次 ping 计时。泛型 handler 便于用测试服务端验证。
///
/// russh 的 `send_ping` 在连接已死、应答 oneshot 被丢弃时也会返回 `Ok`（且几乎
/// 瞬时），所以返回后必须再确认句柄未关闭，否则会把「断线」误报成「0ms」。
pub(super) async fn ping_handle<H: client::Handler>(
    handle: &Handle<H>,
    timeout: Duration,
) -> LatencyOutcome {
    if handle.is_closed() {
        return LatencyOutcome::of(LatencyState::Disconnected);
    }
    let started = Instant::now();
    match tokio::time::timeout(timeout, handle.send_ping()).await {
        Err(_elapsed) => LatencyOutcome::of(LatencyState::Timeout),
        Ok(Err(_send_error)) => LatencyOutcome::of(LatencyState::Disconnected),
        Ok(Ok(())) => {
            if handle.is_closed() {
                LatencyOutcome::of(LatencyState::Disconnected)
            } else {
                LatencyOutcome {
                    state: LatencyState::Ok,
                    rtt_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
                }
            }
        }
    }
}

impl SshRuntime {
    /// `ssh/latency/probe`：探测指定连接（缺省 = 全部已有会话的连接）的 RTT。
    ///
    /// 每个连接只探一个 transport（最新建立且仍连着的会话），并发执行，
    /// 总耗时 ≤ [`LATENCY_PROBE_TIMEOUT`]。只读：不改会话状态、不写任何输出。
    pub async fn probe_latency(&self, requested: Option<Vec<String>>) -> Value {
        // (connection_id → (created_seq, session_id, handle))
        let mut best: HashMap<String, (u64, String, Arc<Handle<SshClient>>)> = HashMap::new();
        {
            let sessions = self.sessions.read().await;
            for (session_id, entry) in sessions.iter() {
                if !entry.connected.load(Ordering::Acquire) {
                    continue;
                }
                let replace = best
                    .get(&entry.connection_id)
                    .is_none_or(|(seq, _, _)| entry.created_seq > *seq);
                if replace {
                    best.insert(
                        entry.connection_id.clone(),
                        (entry.created_seq, session_id.clone(), entry.handle.clone()),
                    );
                }
            }
        }
        let mut targets: Vec<String> = match requested {
            Some(ids) => ids,
            None => best.keys().cloned().collect(),
        };
        targets.sort();
        targets.dedup();

        let mut probes = tokio::task::JoinSet::new();
        let mut results: Vec<Value> = Vec::with_capacity(targets.len());
        for connection_id in targets {
            match best.get(&connection_id) {
                Some((_, session_id, handle)) => {
                    let handle = handle.clone();
                    let session_id = session_id.clone();
                    probes.spawn(async move {
                        let outcome = ping_handle(handle.as_ref(), LATENCY_PROBE_TIMEOUT).await;
                        latency_row(&connection_id, Some(&session_id), outcome)
                    });
                }
                None => results.push(latency_row(
                    &connection_id,
                    None,
                    LatencyOutcome::of(LatencyState::NoTransport),
                )),
            }
        }
        while let Some(joined) = probes.join_next().await {
            if let Ok(row) = joined {
                results.push(row);
            }
        }
        results.sort_by(|a, b| a["connectionId"].as_str().cmp(&b["connectionId"].as_str()));
        json!({ "results": results })
    }
}

fn latency_row(connection_id: &str, session_id: Option<&str>, outcome: LatencyOutcome) -> Value {
    let mut row = json!({
        "connectionId": connection_id,
        "state": outcome.state.as_str(),
        "rttMs": outcome.rtt_ms.map(|value| (value * 10.0).round() / 10.0),
    });
    if let Some(session_id) = session_id {
        row["sessionId"] = Value::from(session_id);
    }
    row
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::server::{Auth, Server as _};
    use russh::{MethodKind, MethodSet};
    use std::sync::atomic::AtomicBool;

    struct AcceptAny;

    impl client::Handler for AcceptAny {
        type Error = russh::Error;
        async fn check_server_key(
            &mut self,
            _key: &russh::keys::ssh_key::PublicKey,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    #[derive(Clone)]
    struct Echoless;

    impl russh::server::Server for Echoless {
        type Handler = Self;
        fn new_client(&mut self, _peer: Option<std::net::SocketAddr>) -> Self {
            Self
        }
    }

    impl russh::server::Handler for Echoless {
        type Error = russh::Error;
        async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }
    }

    async fn spawn_server() -> (u16, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut methods = MethodSet::empty();
        methods.push(MethodKind::None);
        let key = russh::keys::PrivateKey::from(
            russh::keys::ssh_key::private::Ed25519Keypair::from_seed(&[9u8; 32]),
        );
        let config = Arc::new(russh::server::Config {
            methods,
            keys: vec![key],
            ..Default::default()
        });
        let mut server = Echoless;
        let task = tokio::spawn(async move {
            let _ = server.run_on_socket(config, &listener).await;
        });
        (port, task)
    }

    /// 可暂停的 TCP 中继：`frozen` 置位后双向停止转发（模拟链路黑洞）。
    async fn spawn_freezable_proxy(target: u16) -> (u16, Arc<AtomicBool>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let frozen = Arc::new(AtomicBool::new(false));
        let flag = frozen.clone();
        tokio::spawn(async move {
            let Ok((inbound, _)) = listener.accept().await else {
                return;
            };
            let Ok(outbound) = TcpStream::connect(("127.0.0.1", target)).await else {
                return;
            };
            let (mut ir, mut iw) = inbound.into_split();
            let (mut or, mut ow) = outbound.into_split();
            let up = flag.clone();
            let a = tokio::spawn(async move {
                let mut buf = vec![0u8; 16 * 1024];
                while let Ok(n) = ir.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if up.load(Ordering::SeqCst) {
                        continue;
                    }
                    if ow.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            });
            let down = flag;
            let b = tokio::spawn(async move {
                let mut buf = vec![0u8; 16 * 1024];
                while let Ok(n) = or.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if down.load(Ordering::SeqCst) {
                        continue;
                    }
                    if iw.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            });
            let _ = tokio::join!(a, b);
        });
        (port, frozen)
    }

    async fn connect(port: u16) -> Handle<AcceptAny> {
        let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let mut handle =
            client::connect_stream(Arc::new(client::Config::default()), stream, AcceptAny)
                .await
                .unwrap();
        let auth = handle.authenticate_none("probe").await.unwrap();
        assert!(auth.success());
        handle
    }

    #[tokio::test]
    async fn healthy_transport_reports_a_small_positive_rtt() {
        let (port, server) = spawn_server().await;
        let handle = connect(port).await;
        let outcome = ping_handle(&handle, Duration::from_secs(2)).await;
        server.abort();
        assert_eq!(outcome.state, LatencyState::Ok);
        let rtt = outcome.rtt_ms.expect("rtt");
        assert!(rtt > 0.0 && rtt < 500.0, "{rtt}");
    }

    #[tokio::test]
    async fn frozen_link_times_out_instead_of_hanging() {
        let (port, server) = spawn_server().await;
        let (proxy_port, frozen) = spawn_freezable_proxy(port).await;
        let handle = connect(proxy_port).await;
        assert_eq!(
            ping_handle(&handle, Duration::from_secs(2)).await.state,
            LatencyState::Ok
        );
        frozen.store(true, Ordering::SeqCst);
        let started = std::time::Instant::now();
        let outcome = ping_handle(&handle, Duration::from_millis(300)).await;
        server.abort();
        assert_eq!(outcome, LatencyOutcome::of(LatencyState::Timeout));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn dropped_connection_is_disconnected_not_zero_ms() {
        let (port, server) = spawn_server().await;
        let handle = connect(port).await;
        server.abort();
        // 服务端任务被 abort 后 listener 与连接任务一并关闭。
        tokio::time::sleep(Duration::from_millis(200)).await;
        let outcome = ping_handle(&handle, Duration::from_secs(2)).await;
        assert_eq!(outcome.state, LatencyState::Disconnected, "{outcome:?}");
        assert_eq!(outcome.rtt_ms, None);
    }

    #[tokio::test]
    async fn unknown_and_idle_connections_report_no_transport() {
        let runtime =
            SshRuntime::new(std::env::temp_dir().join(format!("dbx-latency-{}", Uuid::new_v4())));
        let value = runtime
            .probe_latency(Some(vec![
                "b-conn".into(),
                "a-conn".into(),
                "a-conn".into(),
            ]))
            .await;
        let rows = value["results"].as_array().unwrap();
        assert_eq!(rows.len(), 2, "duplicates collapse");
        assert_eq!(rows[0]["connectionId"], "a-conn");
        for row in rows {
            assert_eq!(row["state"], "noTransport");
            assert!(row["rttMs"].is_null());
            assert!(row.get("sessionId").is_none());
        }
        // 缺省 = 全部已有会话；没有会话就是空列表。
        assert_eq!(runtime.probe_latency(None).await["results"], json!([]));
    }

    #[test]
    fn rows_round_to_one_decimal_and_carry_the_session_id() {
        let row = latency_row(
            "c1",
            Some("s1"),
            LatencyOutcome {
                state: LatencyState::Ok,
                rtt_ms: Some(12.3456),
            },
        );
        assert_eq!(row["rttMs"], json!(12.3));
        assert_eq!(row["sessionId"], "s1");
        assert_eq!(row["state"], "ok");
    }
}
