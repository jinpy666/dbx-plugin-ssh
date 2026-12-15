//! `ssh::exec_cancel` 的纯逻辑单测（W02）：升级状态机、signal 回收判定
//! 与总等待上限。异步的逐级等待 / 收尾无法脱离真 sshd 单测，由
//! `scripts/smoke_exec_cancel.py` 端到端覆盖。

use std::time::Duration;

use russh::{ChannelMsg, Sig};

use super::exec_cancel::*;

#[test]
fn ladder_escalates_from_hup_through_term_to_kill() {
    // HUP 先行（容器内 bash 忽略 SIGTERM 时仍能收敛），TERM 次之，
    // KILL 是无法被捕获的兜底。
    assert!(matches!(SIGNAL_LADDER, [Sig::HUP, Sig::TERM, Sig::KILL]));
}

#[test]
fn settle_expiry_escalates_to_the_next_level_and_stops_after_kill() {
    // 超时 → 升级到下一级。
    assert_eq!(advance(0, AwaitOutcome::SettleExpired), Some(1));
    assert_eq!(advance(1, AwaitOutcome::SettleExpired), Some(2));
    // 末级（KILL）之后没有下一级：状态机停在收尾（EOF + CLOSE）。
    assert_eq!(advance(2, AwaitOutcome::SettleExpired), None);
    // 越界等级不成立（防御性，正常循环不会到达）。
    assert_eq!(advance(3, AwaitOutcome::SettleExpired), None);
}

#[test]
fn peer_close_messages_are_classified_purely() {
    assert!(is_peer_close(&ChannelMsg::Eof));
    assert!(is_peer_close(&ChannelMsg::Close));
    assert!(is_peer_close(&ChannelMsg::ExitStatus { exit_status: 0 }));
    // 迟到数据/请求应答不算对端关闭，继续等 settle 或升级。
    assert!(!is_peer_close(&ChannelMsg::Success));
    assert!(!is_peer_close(&ChannelMsg::WindowAdjusted { new_size: 80 }));
}

#[test]
fn peer_close_stops_the_escalation_immediately() {
    // 收到对端关闭 → 停止升级，任何一级都直接进入收尾。
    assert_eq!(advance(0, AwaitOutcome::PeerClosed), None);
    assert_eq!(advance(1, AwaitOutcome::PeerClosed), None);
    assert_eq!(advance(2, AwaitOutcome::PeerClosed), None);
}

#[test]
fn total_wait_is_bounded_and_equals_the_between_level_windows() {
    // 总等待上限 = 级间 settle 之和；末级（KILL）之后不等待，直接收尾。
    assert_eq!(total_settle_budget(), Duration::from_millis(200));
    // 取消路径不得因等待 settle 卡住调用方（简报安全红线）：上限 250ms。
    assert!(total_settle_budget() <= Duration::from_millis(250));
}

#[test]
fn signal_reap_targets_non_pty_streams_that_may_outlive_the_channel() {
    // 跟随 / 长驻的非 PTY 流（docker logs -f、monitor while 循环、
    // ssh/exec 长命令）：通道关闭不通知远端进程，需要 signal 回收。
    assert!(needs_signal_reap(false, true));
    // PTY 会话：sshd 关闭时已对整个进程组发信号，客户端不再重复发。
    assert!(!needs_signal_reap(true, true));
    // 一次性短命令：随通道一起退出，无需 signal。
    assert!(!needs_signal_reap(false, false));
    assert!(!needs_signal_reap(true, false));
}
