//! 传输参数回归守卫：刻意保持 russh 默认 2 MiB 接收窗口与 crate 默认读流水线。
//!
//! 「为什么保持 2 MiB」（见 `docs/PERF_SFTP_TRANSFER.zh-CN.md` §2「两处撤回」）：
//! russh 0.62 没有按通道设窗口的接口，`client::Config::window_size` 是连接级
//! 回填目标——放大它同时放大终端通道。本仓库第一版把窗口调到 8 MiB
//! （50 ms RTT 下载 18 → 67 MB/s），但限速 1 MB/s 链路上 `yes` 洪泛后按
//! Ctrl-C，下一条输出从 1.95 s 推迟到 9.8 s——正是 issue #302 的症状，因此
//! 撤回 2 MiB；吞吐改由并行下载车道提供（每条 SFTP 通道有独立窗口）。
//! 读流水线 32 在 2 MiB 窗口下是窗口受限的：不带来吞吐，只加长请求队列、
//! 更接近 60 s 每请求超时（#206）。参考：RemoteX
//! （apolloqi123/dbx-plugin-remotex，MIT，commit 2e39043c）把窗口开到
//! 16 MiB，40 ms RTT 单文件下载实测 17 → 43–83 MB/s（10 ms RTT 83 →
//! 125–172 MB/s）——其收益以终端 Ctrl-C 响应性为代价，且在本仓库车道架构里吞吐
//! 收益冗余。本守卫防止将来再次被「对齐对方」改大。

use super::*;

#[test]
fn ssh_client_config_keeps_the_default_receive_window() {
    // 终端通道与传输通道共享连接级窗口：2 MiB 是 Ctrl-C 排空实测后的取舍
    // （见模块注释与 PERF_SFTP_TRANSFER §2）。
    let connection = StoredConnection::from_lifecycle_params(&json!({
        "connection": {
            "id": "window",
            "host": "example.com",
            "port": 22,
            "username": "user",
            "password": "secret"
        }
    }))
    .expect("connection");
    assert_eq!(ssh_client_config(&connection).window_size, 2 * 1024 * 1024);
}

#[test]
fn sftp_client_config_non_compat_keeps_crate_read_pipeline_and_deep_write_pipeline() {
    // 非 compat：读侧保持 crate 默认并发（2 MiB 窗口下读流水线窗口受限，
    // 加深无吞吐收益）；写侧 64 路在途（#237）。
    let config = sftp_client_config(false);
    // 字面量锚：上游默认值真变了要显式审（否则「跟随默认」会静默漂移）。
    assert_eq!(SftpConfig::default().max_concurrent_reads, 16);
    assert_eq!(
        config.max_concurrent_reads,
        SftpConfig::default().max_concurrent_reads
    );
    assert_eq!(config.max_concurrent_writes, 64);
}

#[test]
fn sftp_client_config_compat_keeps_pipelines_serialized() {
    // compat（M14-B）：请求/响应不做流水线并发（读写各 1 路）。
    let config = sftp_client_config(true);
    assert_eq!(config.max_concurrent_reads, 1);
    assert_eq!(config.max_concurrent_writes, 1);
}
