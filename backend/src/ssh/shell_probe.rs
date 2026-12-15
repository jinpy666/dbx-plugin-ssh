//! #326 会话建立流水线：把「shell 探测」与「终端 channel 打开」并发起步。
//!
//! 背景：`#287` 之后首个提示符要等「远端 shell 类型」才能装 per-prompt hook，
//! 而探测本身是一条独立的 exec channel（`channel_open_session` + `exec`，约 2 个
//! RTT）。旧流程在终端 channel 就绪、PTY/shell 请求发出**之后**才开始探测，于是
//! 探测结果总比提示符晚约 1 个 RTT 到达，首屏被它拖后。两者没有数据依赖——探测
//! 只需要已认证的 transport，不需要终端 channel——所以这里让两个 channel 的
//! `CHANNEL_OPEN` 背靠背发出：确认回来后终端发 PTY/shell、探测发 exec，探测结果
//! 与首个提示符在同一个 RTT 窗口内到达。
//!
//! 不改变的东西（语义不变）：
//! - 认证流程、拨号、host key 校验完全不经过本模块；它只在认证**之后**工作。
//! - 探测仍是同一条 `printf '%s' "$SHELL"` exec，超时仍是
//!   [`REMOTE_SHELL_DETECTION_TIMEOUT`]，失败仍降级为 [`RemoteShell::Other`]。
//! - 探测结果仍经终端命令队列（`InstallPromptHook`）进读循环，hook 仍只在提示符
//!   就绪后才写入 PTY（#287 的「不向未就绪 readline 键入」保护原样保留）。
//! - 只有交互 shell 会话才探测（spawn/remote_command 会话不探测，见
//!   `interactive_shell_session`）。
//!
//! 降级开关：环境变量 `DBX_SSH_SERIAL_SHELL_PROBE`（任意值）让探测恢复为旧流程的
//! 串行起步——终端 channel 确认之后才开探测 channel。遇到对「同时在途两个
//! CHANNEL_OPEN」有怪癖的堡垒机/网络设备时用它排查或临时规避。
//!
//! 通道打开顺序：终端 channel 的 `CHANNEL_OPEN` 总是先于探测 channel 入队。对
//! `MaxSessions=1` 这类只放行一个 session channel 的服务端，被拒的永远是探测
//! （降级为不装 hook），而不会变成终端打不开——与旧流程的结果一致。

use std::future::Future;
use std::task::Poll;

use super::*;

/// 在途的 shell 探测。被丢弃（终端打开失败、会话被撤销）时自动取消，不留后台任务。
pub(super) struct ShellProbe(Option<tokio::task::JoinHandle<RemoteShell>>);

impl ShellProbe {
    /// 起探测任务。完成时刻按 `shell_detect_done` 记入阶段时钟（并行事件）。
    fn spawn(handle: Arc<Handle<SshClient>>, clock: Arc<PhaseClock>) -> Self {
        Self(Some(tokio::spawn(async move {
            let shell = detect_remote_shell(&handle).await;
            clock.mark_at("shell_detect_done");
            shell
        })))
    }

    #[cfg(test)]
    pub(super) fn from_task(task: tokio::task::JoinHandle<RemoteShell>) -> Self {
        Self(Some(task))
    }

    /// 等探测结束。任务被取消/panic 一律按 [`RemoteShell::Other`] 降级（不装 hook），
    /// 与旧流程里探测失败的处理一致。
    pub(super) async fn finish(mut self) -> RemoteShell {
        match self.0.take() {
            Some(task) => task.await.unwrap_or(RemoteShell::Other),
            None => RemoteShell::Other,
        }
    }
}

impl Drop for ShellProbe {
    fn drop(&mut self) {
        if let Some(task) = self.0.take() {
            task.abort();
        }
    }
}

/// 是否要为这个会话探测远端 shell：仅「真正的交互式 shell 会话」且连接未勾选
/// 「禁用自动键入」。探测结果只用于装 prompt hook，禁用自动键入的连接（堡垒机
/// 等，#108）既不装 hook，也不应多发一个 exec 通道去探测。
pub(super) fn wants_shell_probe(
    spawn_exec: Option<&str>,
    remote_command: &str,
    disable_auto_input: bool,
) -> bool {
    !disable_auto_input && interactive_shell_session(spawn_exec, remote_command)
}

/// 打开终端 session channel；`probe` 为真时在终端 `CHANNEL_OPEN` 入队之后立刻起
/// shell 探测。返回终端 channel 的打开结果与在途探测。
///
/// 实现要点：先对终端的打开 future 轮询一次——`Handle::channel_open_session` 的第
/// 一次 poll 就会把 `CHANNEL_OPEN` 放进 transport 的发送队列（bounded mpsc，空闲时
/// 立即成功），之后再启动探测，队列 FIFO 保证终端的打开请求在线路上排在前面。
///
/// 打开失败时的错误文案（复用 transport 与否各一种）与改动前逐字一致。
pub(super) async fn open_terminal_channel_with_probe(
    handle: &Arc<Handle<SshClient>>,
    probe: bool,
    clock: &Arc<PhaseClock>,
    reused_transport: bool,
) -> (
    Result<
        (
            russh::Channel<client::Msg>,
            channel_ledger::ChannelOpenGuard,
        ),
        String,
    >,
    Option<ShellProbe>,
) {
    let serial = std::env::var_os(SERIAL_PROBE_ENV).is_some();
    let (opened, probe) = open_terminal_channel_ordered(handle, probe, clock, serial).await;
    let opened = opened.map_err(|error| {
        if reused_transport {
            format!("The authenticated SSH connection can no longer be reused; use New session to reconnect: {error}")
        } else {
            format!("Failed to open terminal channel: {error}")
        }
    });
    (opened, probe)
}

/// 降级开关的环境变量名，见模块注释。
pub(super) const SERIAL_PROBE_ENV: &str = "DBX_SSH_SERIAL_SHELL_PROBE";

/// [`open_terminal_channel_with_probe`] 的可测试内核：`serial` 为真时探测等终端
/// channel 确认之后才起步（旧流程）。
pub(super) async fn open_terminal_channel_ordered(
    handle: &Arc<Handle<SshClient>>,
    probe: bool,
    clock: &Arc<PhaseClock>,
    serial: bool,
) -> (
    Result<
        (
            russh::Channel<client::Msg>,
            channel_ledger::ChannelOpenGuard,
        ),
        russh::Error,
    >,
    Option<ShellProbe>,
) {
    if serial {
        let opened = channel_ledger::open_session_guarded(handle, "ssh/pty").await;
        let probe = probe.then(|| ShellProbe::spawn(Arc::clone(handle), Arc::clone(clock)));
        return (opened, probe);
    }
    let mut open = Box::pin(channel_ledger::open_session_guarded(handle, "ssh/pty"));
    let first = std::future::poll_fn(|cx| Poll::Ready(open.as_mut().poll(cx))).await;
    let probe = probe.then(|| ShellProbe::spawn(Arc::clone(handle), Arc::clone(clock)));
    let opened = match first {
        Poll::Ready(result) => result,
        Poll::Pending => open.await,
    };
    (opened, probe)
}
