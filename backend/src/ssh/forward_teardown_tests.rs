//! #373 回归钉：自发断开的清理路径复用 `stop_session_forwards`——这里以单元
//! 粒度钉住它依赖的缝隙语义，容器冒烟（`scripts/smoke_forward_test.py` 的
//! spontaneous-death 用例）覆盖端到端。会话注册表里没有对应会话时（读循环
//! 收尾的调用时点附近会话可能已摘），清扫必须照样生效且只波及该会话的行。

use super::*;

fn mapping_row(id: &str, session_id: &str, listen_port: u16) -> Arc<forward::ForwardEntry> {
    Arc::new(forward::ForwardEntry {
        id: id.to_string(),
        session_id: session_id.to_string(),
        connection_id: "conn".to_string(),
        kind: forward::ForwardKind::Local,
        listen_host: "127.0.0.1".to_string(),
        listen_port,
        target_host: "127.0.0.1".to_string(),
        target_port: 22,
        transport: None,
        bound_port: AtomicU32::new(u32::from(listen_port)),
        state: Mutex::new(forward::ForwardState::Active),
        error: Mutex::new(None),
        connections_total: AtomicU64::new(0),
        connections_active: AtomicI64::new(0),
        bytes_up: AtomicU64::new(0),
        bytes_down: AtomicU64::new(0),
        listener_task: Mutex::new(None),
        relays: Mutex::new(Vec::new()),
        emitter: None,
        stopping: AtomicBool::new(false),
    })
}

fn row_state(entry: &forward::ForwardEntry) -> forward::ForwardState {
    entry
        .state
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clone()
}

#[tokio::test]
async fn session_sweep_removes_only_that_sessions_rows() {
    let data_dir = std::env::temp_dir().join(format!("dbx-373-sweep-{}", Uuid::new_v4()));
    let runtime = SshRuntime::new(data_dir);
    let dying = mapping_row("fwd-dying", "session-dying", 40001);
    let other = mapping_row("fwd-other", "session-other", 40002);
    let independent = mapping_row("fwd-independent", "", 40003);
    runtime.forwards.insert(dying.clone());
    runtime.forwards.insert(other.clone());
    runtime.forwards.insert(independent.clone());

    runtime.stop_session_forwards("session-dying").await;

    let mut remaining: Vec<String> = runtime
        .forwards
        .rows()
        .iter()
        .map(|row| row.id.clone())
        .collect();
    // ForwardRegistry 底层是 HashMap：rows() 遍历顺序随机（此前硬编码插入序
    // 使本钉 ~50% 随进程种子抛硬币，Windows CI 稳定命中失败）。清扫语义与
    // 顺序无关——排序后做集合比较。
    remaining.sort();
    assert_eq!(
        remaining,
        vec!["fwd-independent".to_string(), "fwd-other".to_string()]
    );
    assert_eq!(row_state(&dying), forward::ForwardState::Stopped);
    assert_eq!(row_state(&other), forward::ForwardState::Active);
    assert_eq!(row_state(&independent), forward::ForwardState::Active);

    // 幂等：读循环收尾在 close_session 之后再次触发清扫时，行已删即空转。
    runtime.stop_session_forwards("session-dying").await;
    assert_eq!(runtime.forwards.rows().len(), 2);
}

/// 监听端口随清扫释放：dying 行挂一个真实 accept 任务（持有已绑定端口），
/// 清扫 abort 之后端口必须重新可绑——僵尸映射的「端口僵留」就是 #373 的核心
/// 症状（用户侧表现为本地 TCP 能连上但立即 EOF）。
#[tokio::test]
async fn session_sweep_releases_the_bound_listen_port() {
    let data_dir = std::env::temp_dir().join(format!("dbx-373-port-{}", Uuid::new_v4()));
    let runtime = SshRuntime::new(data_dir);
    let dying = mapping_row("fwd-dying", "session-dying", 0);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let accept_task = tokio::spawn(async move {
        // 模拟 accept_loop：挂起在 accept 上，abort 时随任务丢掉 listener。
        let _ = listener.accept().await;
    });
    *dying
        .listener_task
        .lock()
        .unwrap_or_else(|poison| poison.into_inner()) = Some(accept_task.abort_handle());
    runtime.forwards.insert(dying.clone());

    runtime.stop_session_forwards("session-dying").await;
    assert!(runtime.forwards.get("fwd-dying").is_none());

    // abort 落在任务的下一个 await 点上，端口释放允许落后一拍。
    let mut released = false;
    for _ in 0..20 {
        if tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .is_ok()
        {
            released = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        released,
        "listen port {port} stayed bound after session sweep"
    );
    assert_eq!(row_state(&dying), forward::ForwardState::Stopped);
}
