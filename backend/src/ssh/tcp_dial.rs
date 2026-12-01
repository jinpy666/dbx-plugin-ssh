//! 直连 TCP 拨号（#326）：解析与连接分段计时，并在多地址主机名上做
//! Happy Eyeballs（RFC 8305）式错峰竞速。
//!
//! 之前 `russh::client::connect(host, port)` 走 tokio 的 `TcpStream::connect`，
//! 对解析出的多个地址**串行**尝试、每个地址吃满系统连接超时。主机名同时有
//! AAAA/A 记录而 IPv6 路径不通（黑洞）时，会先卡在 IPv6 上几十秒再回退到
//! IPv4——表现为「所有连接都慢」。这里改为：按地址族交错排序，首个地址
//! 失败或 250ms 内仍未连上就并发启动下一个，先成功者胜出，其余丢弃。
//! 单地址（含 IP 字面量）行为与原先一致。
//!
//! 只负责「得到一条已连通的 TcpStream」，SSH 握手/认证仍由调用方走
//! `client::connect_stream`，认证语义不受影响。

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::time::Duration;

use tokio::net::TcpStream;
use tokio::task::JoinSet;

/// RFC 8305 推荐的「连接尝试延迟」：上一个地址 250ms 内没有结果就并发启动下一个。
pub(super) const CONNECTION_ATTEMPT_DELAY: Duration = Duration::from_millis(250);

/// 按地址族交错排序：先取首个地址的族，随后 IPv6/IPv4 轮流（保持各族内部原序）。
pub(super) fn interleave_families(addrs: Vec<SocketAddr>) -> Vec<SocketAddr> {
    let Some(first) = addrs.first().copied() else {
        return addrs;
    };
    let (mut same, mut other): (Vec<_>, Vec<_>) = addrs
        .into_iter()
        .partition(|addr| addr.is_ipv6() == first.is_ipv6());
    same.reverse();
    other.reverse();
    let mut ordered = Vec::with_capacity(same.len() + other.len());
    loop {
        match (same.pop(), other.pop()) {
            (None, None) => break,
            (a, b) => {
                ordered.extend(a);
                ordered.extend(b);
            }
        }
    }
    ordered
}

/// 错峰竞速：依次启动 `connect(addr)`，上一个失败或超过 `stagger` 仍未完成就
/// 启动下一个；返回最先成功的结果。全部失败时返回最后一个错误。
pub(super) async fn staggered_connect<T, F, Fut>(
    addrs: Vec<SocketAddr>,
    stagger: Duration,
    connect: F,
) -> io::Result<T>
where
    T: Send + 'static,
    F: Fn(SocketAddr) -> Fut,
    Fut: Future<Output = io::Result<T>> + Send + 'static,
{
    let mut pending = addrs.into_iter();
    let mut attempts: JoinSet<io::Result<T>> = JoinSet::new();
    let mut last_error: Option<io::Error> = None;
    match pending.next() {
        Some(addr) => {
            attempts.spawn(connect(addr));
        }
        None => {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "no addresses resolved for host",
            ))
        }
    }
    loop {
        let next_start = tokio::time::sleep(stagger);
        tokio::pin!(next_start);
        tokio::select! {
            joined = attempts.join_next(), if !attempts.is_empty() => {
                match joined {
                    Some(Ok(Ok(stream))) => return Ok(stream),
                    Some(Ok(Err(error))) => last_error = Some(error),
                    Some(Err(join_error)) => {
                        last_error = Some(io::Error::other(join_error.to_string()));
                    }
                    None => {}
                }
                // 上一个失败：立刻启动下一个，不必干等错峰间隔。
                match pending.next() {
                    Some(addr) => { attempts.spawn(connect(addr)); }
                    None if attempts.is_empty() => {
                        return Err(last_error.unwrap_or_else(|| {
                            io::Error::new(io::ErrorKind::NotConnected, "connection failed")
                        }));
                    }
                    None => {}
                }
            }
            _ = &mut next_start => {
                if let Some(addr) = pending.next() {
                    attempts.spawn(connect(addr));
                }
            }
        }
    }
}

/// 解析 `host:port` 并连接；`nodelay` 与 `russh::client::connect` 的行为一致。
/// 解析与连接分别打点（`dns_resolve` / `tcp_connect`）。
pub(super) async fn connect_tcp(host: &str, port: u16, nodelay: bool) -> io::Result<TcpStream> {
    let resolved: Vec<SocketAddr> = tokio::net::lookup_host((host, port)).await?.collect();
    mark_current("dns_resolve");
    let ordered = interleave_families(resolved);
    let stream = staggered_connect(ordered, CONNECTION_ATTEMPT_DELAY, |addr| {
        TcpStream::connect(addr)
    })
    .await?;
    mark_current("tcp_connect");
    if nodelay {
        if let Err(error) = stream.set_nodelay(true) {
            eprintln!("[ssh-trace] set_nodelay failed: {error}");
        }
    }
    Ok(stream)
}

use super::mark_current;

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Instant;

    fn v4(last: u8) -> SocketAddr {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, last)), 22)
    }
    fn v6(last: u16) -> SocketAddr {
        SocketAddr::new(
            IpAddr::V6(Ipv6Addr::new(0xfd00, 0, 0, 0, 0, 0, 0, last)),
            22,
        )
    }

    #[test]
    fn interleave_alternates_families_starting_with_the_first_address() {
        let ordered = interleave_families(vec![v6(1), v6(2), v4(1), v4(2), v4(3)]);
        assert_eq!(ordered, vec![v6(1), v4(1), v6(2), v4(2), v4(3)]);
        let ordered = interleave_families(vec![v4(1), v6(1)]);
        assert_eq!(ordered, vec![v4(1), v6(1)]);
        assert!(interleave_families(Vec::new()).is_empty());
        assert_eq!(interleave_families(vec![v4(9)]), vec![v4(9)]);
    }

    #[tokio::test]
    async fn blackholed_first_address_no_longer_blocks_the_fallback() {
        // 模拟 IPv6 黑洞：首个地址永远不返回，第二个立即成功。
        let started = Instant::now();
        let winner = staggered_connect(
            vec![v6(1), v4(1)],
            Duration::from_millis(60),
            |addr| async move {
                if addr.is_ipv6() {
                    std::future::pending::<io::Result<SocketAddr>>().await
                } else {
                    Ok(addr)
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(winner, v4(1));
        // 串行语义下这里会无限期卡住；竞速下 ≈ 一个错峰间隔。
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "{:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn failed_attempt_starts_the_next_immediately_without_waiting_for_the_stagger() {
        let started = Instant::now();
        let winner = staggered_connect(
            vec![v6(1), v4(1)],
            Duration::from_secs(30),
            |addr| async move {
                if addr.is_ipv6() {
                    Err(io::Error::new(io::ErrorKind::ConnectionRefused, "refused"))
                } else {
                    Ok(addr)
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(winner, v4(1));
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn all_failures_surface_the_last_error() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let error = staggered_connect(
            vec![v4(1), v4(2), v4(3)],
            Duration::from_millis(10),
            move |_| {
                let counter = counter.clone();
                async move {
                    let n = counter.fetch_add(1, Ordering::SeqCst);
                    Err::<(), _>(io::Error::new(
                        io::ErrorKind::ConnectionRefused,
                        format!("refused #{n}"),
                    ))
                }
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::ConnectionRefused);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn single_address_keeps_the_original_semantics() {
        let winner = staggered_connect(vec![v4(5)], Duration::from_millis(10), |addr| async move {
            tokio::time::sleep(Duration::from_millis(40)).await;
            Ok(addr)
        })
        .await
        .unwrap();
        assert_eq!(winner, v4(5));
    }

    #[tokio::test]
    async fn empty_resolution_is_a_clear_error() {
        let error = staggered_connect(Vec::new(), Duration::from_millis(10), |addr| async move {
            Ok::<_, io::Error>(addr)
        })
        .await
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }

    #[tokio::test]
    async fn connect_tcp_reaches_a_local_listener_by_ip_literal() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accept = tokio::spawn(async move { listener.accept().await.map(|_| ()) });
        let stream = connect_tcp("127.0.0.1", port, true).await.unwrap();
        assert!(stream.nodelay().unwrap());
        accept.await.unwrap().unwrap();
    }
}
