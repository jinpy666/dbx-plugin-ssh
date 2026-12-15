//! 取消 / 停止时先发 SSH `signal` 再 EOF+CLOSE 的通道回收（W02）。
//!
//! 非 PTY 的 exec 通道被关闭时，sshd 不会给远端子进程发信号：`docker
//! logs -f`、`tail -f` 这类跟随命令在 EOF+CLOSE 之后继续运行，长期占住
//! sshd 的 `MaxSessions` 槽（每条被取消的流漏一个），积累后新通道全部
//! 被拒。取消路径改为逐级发 SSH signal（RFC 4254 §6.10），每级之间等
//! 待「对端关闭 / EOF」或 settle 窗口耗尽——收到关闭即停止升级；最后
//! 仍 EOF + CLOSE 收尾。
//!
//! 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
//! （sessions/ssh/exec/run.rs 的 `signal_and_close` 与其 settle 取值）。

use std::time::Duration;

use russh::{ChannelMsg, Sig};

/// 每级信号之间等待「对端关闭 / EOF」的 settle 窗口。取值沿用 RX 的
/// `STREAM_SIGNAL_SETTLE`（RX sessions/ssh/exec/run.rs:273，同为 100ms）：
/// 他们的理由是给远端 HUP/TERM trap（POSIX supervisor 类收尾脚本）一个
/// 短运行窗，让可捕获信号有机会先收尾整个进程组，再落不可捕获的 KILL；
/// 太短则 trap 来不及跑，太长则取消延迟无谓变大，100ms 是他们真机回归
/// 后的取值，直接沿用。
pub(crate) const SIGNAL_SETTLE: Duration = Duration::from_millis(100);

/// 信号升级阶梯。HUP 先行：部分远端 shell（容器内 bash 最典型）忽略
/// SIGTERM，只发 TERM 可能杀不掉远端客户端；TERM 次之；KILL 是无法被
/// 捕获的兜底，留给装了自己的 HUP/TERM handler 的包装脚本。出处同上
/// （RX run.rs `signal_and_close` 的注释）。
pub(crate) const SIGNAL_LADDER: [Sig; 3] = [Sig::HUP, Sig::TERM, Sig::KILL];

/// 「该流是否需要 signal 回收」判定（简报 W02 的抽出纯函数）：
/// PTY 会话由 sshd 在通道关闭时向整个进程组发信号，客户端无需再发；
/// 非 PTY 且远端命令可能比通道活得久（跟随 / 长驻 / 会 spawn 子进程）
/// 的流才需要。一次性短命令随通道一起退出，同样不需要。
pub(crate) fn needs_signal_reap(use_pty: bool, may_outlive_channel: bool) -> bool {
    !use_pty && may_outlive_channel
}

/// 单级等待的结论。
pub(crate) enum AwaitOutcome {
    /// 对端已关闭（EOF / CLOSE / 通道结束 / 已报退出码）：命令已结束。
    PeerClosed,
    /// settle 窗口耗尽仍未关闭。
    SettleExpired,
}

/// 升级状态机推进（纯函数）：收到关闭 → 停止升级（None，进入收尾）；
/// 超时 → 下一级；末级（KILL）之后无级可升 → None。
pub(crate) fn advance(level: usize, outcome: AwaitOutcome) -> Option<usize> {
    match outcome {
        AwaitOutcome::PeerClosed => None,
        AwaitOutcome::SettleExpired if level + 1 < SIGNAL_LADDER.len() => Some(level + 1),
        AwaitOutcome::SettleExpired => None,
    }
}

/// 取消路径的总等待上限（纯函数，测试锁值用）：只在「级与级之间」各等
/// 一个 settle 窗口，末级（KILL）之后直接 EOF + CLOSE，不额外等待。
/// 生产路径由 [`signal_and_close`] 的循环结构保证这一上限。
#[cfg(test)]
pub(crate) fn total_settle_budget() -> Duration {
    SIGNAL_SETTLE * (SIGNAL_LADDER.len() as u32 - 1)
}

/// 取消收尾：逐级 signal，等待对端关闭；总等待上限 = 级间 settle 之和
/// （200ms，超时即升级，绝不卡住调用方）。最后总是 EOF + CLOSE。signal
/// 经 SSH_MSG_CHANNEL_REQUEST 只发给本通道的接收方，不影响同连接其它
/// 通道。
pub(crate) async fn signal_and_close(channel: &mut russh::Channel<russh::client::Msg>) {
    let mut level = 0;
    while level < SIGNAL_LADDER.len() {
        // 对端不支持 signal / 无子进程时返回 Err：回收意图不变，忽略。
        // Sig 未实现 Copy，按级 clone（枚举单元变体，无堆分配）。
        let _ = channel.signal(SIGNAL_LADDER[level].clone()).await;
        // 末级之后不再等待：KILL 无法被捕获，紧接着 EOF + CLOSE 收尾。
        if level + 1 == SIGNAL_LADDER.len() {
            break;
        }
        match advance(level, wait_peer_close(channel, SIGNAL_SETTLE).await) {
            Some(next) => level = next,
            None => break,
        }
    }
    let _ = channel.eof().await;
    let _ = channel.close().await;
}

/// 在 settle 窗口内等对端关闭：EOF / CLOSE / 通道结束（None）或已报
/// 退出码都算「命令已结束」；其余消息（迟到的数据、请求应答）不结算，
/// 继续等到窗口耗尽。
pub(crate) fn is_peer_close(msg: &ChannelMsg) -> bool {
    matches!(
        msg,
        ChannelMsg::Eof | ChannelMsg::Close | ChannelMsg::ExitStatus { .. }
    )
}

async fn wait_peer_close(
    channel: &mut russh::Channel<russh::client::Msg>,
    settle: Duration,
) -> AwaitOutcome {
    let deadline = tokio::time::Instant::now() + settle;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return AwaitOutcome::SettleExpired;
        }
        match tokio::time::timeout(remaining, channel.wait()).await {
            // 窗口内没有任何消息：未关闭，升级。
            Err(_elapsed) => return AwaitOutcome::SettleExpired,
            // 通道循环已结束（对端关闭 / 传输死亡）：无需升级。
            Ok(None) => return AwaitOutcome::PeerClosed,
            Ok(Some(msg)) => {
                if is_peer_close(&msg) {
                    return AwaitOutcome::PeerClosed;
                }
            }
        }
    }
}
