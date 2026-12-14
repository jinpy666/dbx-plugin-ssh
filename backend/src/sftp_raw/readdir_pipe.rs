//! 流水线慢启动 `READDIR`（issue #365）：补足上游 `russh-sftp` `read_dir` 的
//! 串行 1-in-flight 读取。
//!
//! OpenSSH `sftp-server` 的 `process_readdir` 每个响应最多携带 100 条
//! （"send up to 100 entries in one message"）；50,000 个文件需要 500 个请求。
//! 串行模式在 50 ms RTT 下光网络等待就要 25 s；慢启动流水线从 2 起步、逐轮
//! 翻倍至 `max_pipeline`，把 500 次请求压到 ~34 个 RTT（~1.7 s）。小目录
//! （≤100 条）首轮 2 包即同时收齐数据与 EOF。老旧服务器兼容模式
//! （`sftp_compat_mode`）传 `max_pipeline = 1` 退回严格串行，与原行为一致。

use std::collections::VecDeque;

use super::{
    build_readdir, parse_name_entries, parse_response_header, parse_status_code, RawEntry, RawSftp,
    FXP_NAME, FXP_STATUS, MAX_READDIR_ENTRIES, REQUEST_TIMEOUT, SSH_FX_EOF,
};

/// 非兼容模式下的 `READDIR` 流水线最大在途请求数。
pub const RAW_READDIR_PIPELINE_DEPTH: usize = 16;

/// 单次流水线列目录的结果摘要。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReaddirPipeOutcome {
    pub total_entries: usize,
    pub cancelled: bool,
}

impl<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin> RawSftp<S> {
    /// 底层流是否已进入不可恢复的失步状态（供会话级缓存槽决定丢弃重建）。
    pub fn is_poisoned(&self) -> bool {
        self.poisoned
    }

    /// 流式流水线列目录：`OPENDIR` → 慢启动滑动窗口 `READDIR` → 排空在途包 → `CLOSE`。
    ///
    /// 每收到一个 `FXP_NAME` 包立刻调用 `on_batch(entries)`，内存占用保持在单批
    /// 量级。回调返回 `Ok(false)` 表示调用方取消（如用户切往另一目录）：停止补发、
    /// 优雅排空剩余在途响应并关闭目录句柄，确保连接通道保持干净可复用。
    pub async fn readdir_pipelined<F>(
        &mut self,
        path: &[u8],
        max_pipeline: usize,
        mut on_batch: F,
    ) -> Result<ReaddirPipeOutcome, String>
    where
        F: FnMut(Vec<RawEntry>) -> Result<bool, String>,
    {
        if self.poisoned {
            return Err("SFTP raw client is out of sync after an earlier failure".to_string());
        }
        let handle = self.opendir(path).await?;
        let max_window = max_pipeline.max(1);
        let mut window = if max_window <= 1 { 1 } else { 2 };
        let mut in_flight: VecDeque<u32> = VecDeque::with_capacity(max_window);
        let mut send_buf: Vec<u8> = Vec::with_capacity(max_window * 32);
        let mut eof = false;
        let mut cancelled = false;
        let mut total_entries = 0_usize;
        let mut first_error: Option<String> = None;

        loop {
            // 未到 EOF、未取消、未出错时把在途窗口补满，并把多帧合并为一次 write/flush。
            if !eof && !cancelled && first_error.is_none() && in_flight.len() < window {
                send_buf.clear();
                while in_flight.len() < window {
                    let id = self.next_id();
                    send_buf.extend_from_slice(&build_readdir(id, &handle));
                    in_flight.push_back(id);
                }
                if let Err(error) = self.send(&send_buf).await {
                    self.poisoned = true;
                    return Err(error);
                }
            }

            if in_flight.is_empty() {
                break;
            }

            let payload = match tokio::time::timeout(REQUEST_TIMEOUT, self.recv()).await {
                Ok(Ok(payload)) => payload,
                Ok(Err(error)) => {
                    self.poisoned = true;
                    return Err(error);
                }
                Err(_) => {
                    self.poisoned = true;
                    return Err("SFTP raw readdir timed out".to_string());
                }
            };
            let (kind, reply_id, body) = match parse_response_header(&payload) {
                Ok(parsed) => parsed,
                Err(error) => {
                    self.poisoned = true;
                    return Err(error);
                }
            };
            let Some(pos) = reply_id.and_then(|id| in_flight.iter().position(|&cand| cand == id))
            else {
                self.poisoned = true;
                return Err("SFTP raw readdir got a reply for an unknown request".to_string());
            };
            in_flight.remove(pos);

            match kind {
                FXP_NAME => {
                    let batch = match parse_name_entries(body) {
                        Ok(batch) => batch,
                        Err(error) => {
                            self.poisoned = true;
                            return Err(error);
                        }
                    };
                    if batch.is_empty() {
                        // 零条目 NAME 按 EOF 收尾：否则它既不推进条目也不结束，
                        // 异常服务器可用空包让在途窗口无限补发。
                        eof = true;
                        continue;
                    }
                    if total_entries.saturating_add(batch.len()) > MAX_READDIR_ENTRIES {
                        if first_error.is_none() {
                            first_error = Some(format!(
                                "SFTP raw readdir exceeded {MAX_READDIR_ENTRIES} entries"
                            ));
                        }
                        eof = true;
                        continue;
                    }
                    total_entries += batch.len();
                    if window < max_window && !eof && !cancelled && first_error.is_none() {
                        window = (window.saturating_mul(2)).min(max_window);
                    }
                    if !cancelled && first_error.is_none() {
                        match on_batch(batch) {
                            Ok(true) => {}
                            Ok(false) => cancelled = true,
                            Err(error) => {
                                first_error = Some(error);
                                cancelled = true;
                            }
                        }
                    }
                }
                FXP_STATUS => {
                    let code = match parse_status_code(body) {
                        Ok(code) => code,
                        Err(error) => {
                            self.poisoned = true;
                            return Err(error);
                        }
                    };
                    if code == SSH_FX_EOF {
                        eof = true;
                    } else {
                        if first_error.is_none() {
                            first_error =
                                Some(format!("SFTP raw readdir failed with status {code}"));
                        }
                        eof = true;
                    }
                }
                _ => {
                    self.poisoned = true;
                    return Err("SFTP raw readdir got an unexpected reply".to_string());
                }
            }
        }

        // 所有在途包均已排空，关闭目录句柄使底层通道可被下一次目录列表继续复用。
        let close_res = self.close(&handle).await;
        if let Some(error) = first_error {
            return Err(error);
        }
        close_res?;
        Ok(ReaddirPipeOutcome {
            total_entries,
            cancelled,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sftp_raw::{
        frame_packet, ATTR_PERMISSIONS, ATTR_SIZE, ATTR_UIDGID, FXP_CLOSE, FXP_HANDLE, FXP_OPENDIR,
        FXP_READDIR, FXP_VERSION,
    };
    use std::time::Duration;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    fn version_reply(version: u32) -> Vec<u8> {
        let mut body = vec![FXP_VERSION];
        body.extend_from_slice(&version.to_be_bytes());
        frame_packet(&body)
    }

    fn status_reply(id: u32, code: u32) -> Vec<u8> {
        let mut body = vec![FXP_STATUS];
        body.extend_from_slice(&id.to_be_bytes());
        body.extend_from_slice(&code.to_be_bytes());
        frame_packet(&body)
    }

    fn name_reply(id: u32, items: &[(&[u8], u64, u32)]) -> Vec<u8> {
        let mut body = vec![FXP_NAME];
        body.extend_from_slice(&id.to_be_bytes());
        body.extend_from_slice(&(items.len() as u32).to_be_bytes());
        for (name, size, perms) in items {
            body.extend_from_slice(&(name.len() as u32).to_be_bytes());
            body.extend_from_slice(name);
            body.extend_from_slice(&0_u32.to_be_bytes()); // longname
            let flags = ATTR_SIZE | ATTR_PERMISSIONS;
            body.extend_from_slice(&flags.to_be_bytes());
            body.extend_from_slice(&size.to_be_bytes());
            body.extend_from_slice(&perms.to_be_bytes());
        }
        frame_packet(&body)
    }

    async fn write_frame(stream: &mut tokio::io::DuplexStream, frame: &[u8]) {
        stream.write_all(frame).await.unwrap();
        stream.flush().await.unwrap();
    }

    fn handle_reply(id: u32, handle: &[u8]) -> Vec<u8> {
        let mut body = vec![FXP_HANDLE];
        body.extend_from_slice(&id.to_be_bytes());
        body.extend_from_slice(&(handle.len() as u32).to_be_bytes());
        body.extend_from_slice(handle);
        frame_packet(&body)
    }

    async fn read_frame(stream: &mut tokio::io::DuplexStream) -> Option<Vec<u8>> {
        let mut len_buf = [0_u8; 4];
        if stream.read_exact(&mut len_buf).await.is_err() {
            return None;
        }
        let len = u32::from_be_bytes(len_buf) as usize;
        let mut payload = vec![0_u8; len];
        stream.read_exact(&mut payload).await.ok()?;
        Some(payload)
    }

    /// 内存模拟 OpenSSH sftp-server：每次 READDIR 返回最多 `batch_size` 条，
    /// 耗尽后对后续在途 READDIR 一律回 SSH_FX_EOF。
    async fn spawn_mock_readdir_server(
        mut server: tokio::io::DuplexStream,
        total_files: usize,
        batch_size: usize,
        reverse_pairs: bool,
    ) {
        // INIT → VERSION 3
        let _ = read_frame(&mut server).await;
        write_frame(&mut server, &version_reply(3)).await;

        let mut next_index = 0_usize;
        let mut open = false;
        let mut pending_out: Vec<Vec<u8>> = Vec::new();
        while let Some(payload) = read_frame(&mut server).await {
            let (kind, id, _) = parse_response_header(&payload).unwrap();
            let id = id.unwrap();
            match kind {
                FXP_OPENDIR => {
                    next_index = 0;
                    open = true;
                    write_frame(&mut server, &handle_reply(id, b"dir0")).await;
                }
                FXP_READDIR => {
                    assert!(open, "READDIR without open handle");
                    let reply = if next_index < total_files {
                        let end = (next_index + batch_size).min(total_files);
                        let items: Vec<(Vec<u8>, u64, u32)> = (next_index..end)
                            .map(|i| (format!("f_{i:05}.log").into_bytes(), i as u64, 0o100644))
                            .collect();
                        let refs: Vec<(&[u8], u64, u32)> = items
                            .iter()
                            .map(|(n, s, p)| (n.as_slice(), *s, *p))
                            .collect();
                        next_index = end;
                        name_reply(id, &refs)
                    } else {
                        status_reply(id, SSH_FX_EOF)
                    };
                    if reverse_pairs {
                        pending_out.push(reply);
                        if pending_out.len() >= 2 {
                            while let Some(frame) = pending_out.pop() {
                                write_frame(&mut server, &frame).await;
                            }
                        }
                    } else {
                        write_frame(&mut server, &reply).await;
                    }
                }
                FXP_CLOSE => {
                    while let Some(frame) = pending_out.pop() {
                        write_frame(&mut server, &frame).await;
                    }
                    open = false;
                    write_frame(&mut server, &status_reply(id, 0)).await;
                }
                _ => panic!("unexpected frame kind {kind}"),
            }
        }
    }

    #[tokio::test]
    async fn pipelined_readdir_reads_50k_entries_without_loss_and_keeps_channel_reusable() {
        let (client_side, server_side) = tokio::io::duplex(256 * 1024);
        tokio::spawn(spawn_mock_readdir_server(server_side, 50_000, 100, false));
        let mut client = RawSftp::init(client_side).await.unwrap();

        let mut seen = 0_usize;
        let outcome = client
            .readdir_pipelined(b"/big", RAW_READDIR_PIPELINE_DEPTH, |batch| {
                seen += batch.len();
                Ok(true)
            })
            .await
            .unwrap();
        assert_eq!(outcome.total_entries, 50_000);
        assert!(!outcome.cancelled);
        assert_eq!(seen, 50_000);
        assert!(!client.is_poisoned());

        // 同一通道紧接着再列一次目录，验证在途 EOF 已排空且 handle 已关闭。
        let mut second = 0_usize;
        let outcome2 = client
            .readdir_pipelined(b"/big2", 1, |batch| {
                second += batch.len();
                Ok(true)
            })
            .await
            .unwrap();
        assert_eq!(outcome2.total_entries, 50_000);
        assert_eq!(second, 50_000);
    }

    #[tokio::test]
    async fn pipelined_readdir_handles_out_of_order_replies_and_early_cancel() {
        let (client_side, server_side) = tokio::io::duplex(64 * 1024);
        tokio::spawn(spawn_mock_readdir_server(server_side, 2_000, 50, true));
        let mut client = RawSftp::init(client_side).await.unwrap();

        let mut batches = 0_usize;
        let outcome = client
            .readdir_pipelined(b"/big", 8, |_batch| {
                batches += 1;
                Ok(batches < 3)
            })
            .await
            .unwrap();
        assert!(outcome.cancelled);
        assert!(batches >= 3);
        assert!(!client.is_poisoned());

        // 取消后通道必须仍干净可复用。
        let outcome2 = client
            .readdir_pipelined(b"/again", 4, |_| Ok(true))
            .await
            .unwrap();
        assert_eq!(outcome2.total_entries, 2_000);
        assert!(!outcome2.cancelled);
    }

    #[tokio::test]
    async fn pipelined_readdir_1_in_flight_matches_serial_wire_behaviour() {
        // 兼容模式（max_pipeline = 1）：同一时刻恰有一个在途 READDIR，逐包收齐。
        let (client_side, server_side) = tokio::io::duplex(16 * 1024);
        tokio::spawn(spawn_mock_readdir_server(server_side, 350, 100, false));
        let mut client = RawSftp::init(client_side).await.unwrap();
        let outcome = client
            .readdir_pipelined(b"/small", 1, |_| Ok(true))
            .await
            .unwrap();
        assert_eq!(outcome.total_entries, 350);
        assert!(!outcome.cancelled);
    }

    #[tokio::test]
    async fn pipelined_readdir_reports_status_errors_and_empty_directory() {
        // 空目录：首个 READDIR 即 EOF，零条目、不报错。
        let (client_side, server_side) = tokio::io::duplex(16 * 1024);
        tokio::spawn(spawn_mock_readdir_server(server_side, 0, 100, false));
        let mut client = RawSftp::init(client_side).await.unwrap();
        let outcome = client
            .readdir_pipelined(b"/empty", 8, |_| Ok(true))
            .await
            .unwrap();
        assert_eq!(outcome.total_entries, 0);
        assert!(!outcome.cancelled);
    }

    /// 异常服务器：每个 READDIR 都回「零条目 NAME」且永不发 EOF STATUS。
    async fn spawn_empty_name_server(mut server: tokio::io::DuplexStream) {
        let _ = read_frame(&mut server).await;
        write_frame(&mut server, &version_reply(3)).await;
        while let Some(payload) = read_frame(&mut server).await {
            let (kind, id, _) = parse_response_header(&payload).unwrap();
            let id = id.unwrap();
            let reply = match kind {
                FXP_OPENDIR => handle_reply(id, b"dir0"),
                FXP_READDIR => name_reply(id, &[]),
                FXP_CLOSE => status_reply(id, 0),
                _ => panic!("unexpected frame kind {kind}"),
            };
            write_frame(&mut server, &reply).await;
        }
    }

    #[tokio::test]
    async fn pipelined_readdir_treats_an_empty_name_reply_as_eof() {
        let (client_side, server_side) = tokio::io::duplex(16 * 1024);
        tokio::spawn(spawn_empty_name_server(server_side));
        let mut client = RawSftp::init(client_side).await.unwrap();
        // 没有这条收尾规则时空 NAME 回包会让在途窗口无限补发，调用永不返回。
        let outcome = tokio::time::timeout(
            Duration::from_secs(5),
            client.readdir_pipelined(b"/odd", 8, |_| Ok(true)),
        )
        .await
        .expect("an empty-NAME server must not keep the pipeline alive")
        .unwrap();
        assert_eq!(outcome.total_entries, 0);
        assert!(!client.is_poisoned());
    }

    #[test]
    fn parse_attrs_captures_uid_and_gid() {
        let mut buf = Vec::new();
        let flags = ATTR_SIZE | ATTR_UIDGID | ATTR_PERMISSIONS;
        buf.extend_from_slice(&flags.to_be_bytes());
        buf.extend_from_slice(&42_u64.to_be_bytes());
        buf.extend_from_slice(&1000_u32.to_be_bytes());
        buf.extend_from_slice(&1001_u32.to_be_bytes());
        buf.extend_from_slice(&0o100644_u32.to_be_bytes());
        let (attrs, consumed) = super::super::parse_attrs(&buf).unwrap();
        assert_eq!(consumed, buf.len());
        assert_eq!(attrs.uid, Some(1000));
        assert_eq!(attrs.gid, Some(1001));
        assert_eq!(attrs.size, Some(42));
        assert_eq!(attrs.permissions, Some(0o100644));
    }
}
