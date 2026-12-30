//! Frame reading for the persistent privileged shell: the text between a
//! command's `__DBX_ACK__ <tag>` and `__DBX_DONE__ <tag> <rc>` lines is that
//! command's output, whatever else the stream carries.

use super::*;

pub(super) const ACK_PREFIX: &str = "__DBX_ACK__ ";
pub(super) const DONE_PREFIX: &str = "__DBX_DONE__ ";

/// One step of the frame reader.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Frame {
    Pending,
    Acknowledged,
    Done { output: Vec<u8>, exit_code: i32 },
}

/// Reads one command's frame out of the shell's stdout stream. Everything
/// ahead of the ACK line is noise (an echoed command line on a host without
/// `stty`, stray output of a background job) and is dropped.
#[derive(Debug)]
pub(super) struct FrameReader {
    ack: Vec<u8>,
    done: Vec<u8>,
    acked: bool,
    buf: Vec<u8>,
    /// How far `buf` has been searched, so a long-lived partial frame is not
    /// rescanned on every chunk.
    scanned: usize,
}

impl FrameReader {
    pub(super) fn new(tag: &str) -> Self {
        Self {
            ack: format!("{ACK_PREFIX}{tag}").into_bytes(),
            done: format!("{DONE_PREFIX}{tag} ").into_bytes(),
            acked: false,
            buf: Vec::new(),
            scanned: 0,
        }
    }

    pub(super) fn is_acked(&self) -> bool {
        self.acked
    }

    pub(super) fn push(&mut self, data: &[u8]) -> Frame {
        self.buf.extend_from_slice(data);
        if !self.acked {
            match line_containing(&self.buf, &self.ack, self.scanned) {
                Some((_, end)) => {
                    self.acked = true;
                    self.buf.drain(..=end);
                    self.scanned = 0;
                }
                None => {
                    self.scanned = self.buf.len();
                    self.trim_overflow();
                    return Frame::Pending;
                }
            }
        }
        // Text that merely looks like the frame end (no exit status behind
        // it) is skipped and the search continues: the real end may already
        // sit in the same buffer.
        while let Some((start, end)) = line_containing(&self.buf, &self.done, self.scanned) {
            let code = String::from_utf8_lossy(&self.buf[start + self.done.len()..end])
                .trim_end_matches('\r')
                .to_string();
            match code.parse::<i32>() {
                Ok(exit_code) => {
                    let mut output = self.buf[..start].to_vec();
                    while output.last() == Some(&b'\n') {
                        output.pop();
                    }
                    return Frame::Done { output, exit_code };
                }
                Err(_) => self.scanned = end + 1,
            }
        }
        self.scanned = self.buf.len();
        self.trim_overflow();
        Frame::Acknowledged
    }

    /// Keeps the buffer bounded like `run_to_completion` does: an
    /// over-productive command loses the head of its output, never the frame
    /// end that follows it.
    fn trim_overflow(&mut self) {
        if self.buf.len() > MAX_EXEC_OUTPUT_BYTES {
            let excess = self.buf.len() - MAX_EXEC_OUTPUT_BYTES;
            self.buf.drain(..excess);
            self.scanned = self.scanned.saturating_sub(excess);
        }
    }
}

/// Offset of `needle` in `buf` searched from `from` (minus the needle's
/// length, so a needle split across chunks is still found), together with
/// the offset of the `\n` that ends its line — `None` while that line is
/// still incomplete.
fn line_containing(buf: &[u8], needle: &[u8], from: usize) -> Option<(usize, usize)> {
    let mut search = from.saturating_sub(needle.len());
    while let Some(offset) = find_from(buf, needle, search) {
        let start = search + offset;
        if let Some(end) = buf[start..].iter().position(|&b| b == b'\n') {
            return Some((start, start + end));
        }
        search = start + 1;
    }
    None
}

fn find_from(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack[from..]
        .windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "00000000000000000000000000000001";
    const TAG: &str = "00000000000000000000000000000002";
    #[test]
    fn frame_reader_returns_output_between_ack_and_done() {
        // 一块里带完整一帧：ACK 之前的噪音（无 stty 主机上的命令回显）丢弃。
        let mut reader = FrameReader::new(TAG);
        let noise = format!("{KEY} {TAG} echo hi\n__DBX_ACK__ {TAG}\n");
        let chunk = format!("{noise}hi\r\n__DBX_DONE__ {TAG} 0\r\n");
        assert_eq!(
            reader.push(chunk.as_bytes()),
            Frame::Done {
                output: b"hi\r".to_vec(),
                exit_code: 0
            }
        );
        // 帧跨块到达：ACK 行没写完之前不算确认。
        let mut reader = FrameReader::new(TAG);
        assert_eq!(
            reader.push(format!("__DBX_ACK__ {TAG}").as_bytes()),
            Frame::Pending
        );
        assert!(!reader.is_acked());
        assert_eq!(reader.push(b"\n"), Frame::Acknowledged);
        assert!(reader.is_acked());
        assert_eq!(reader.push(b"partial out"), Frame::Acknowledged);
        assert_eq!(
            reader.push(format!("put\n__DBX_DONE__ {TAG} 3\n").as_bytes()),
            Frame::Done {
                output: b"partial output".to_vec(),
                exit_code: 3
            }
        );
    }

    #[test]
    fn frame_reader_ignores_lookalikes_and_other_tags() {
        let mut reader = FrameReader::new(TAG);
        let other = "ffffffffffffffffffffffffffffffff";
        let chunk = format!(
        "__DBX_ACK__ {TAG}\n__DBX_DONE__ {other} 0\n__DBX_DONE__ {TAG} not-a-number\nok\n__DBX_DONE__ {TAG} 127\n"
    );
        assert_eq!(
            reader.push(chunk.as_bytes()),
            Frame::Done {
                output: format!("__DBX_DONE__ {other} 0\n__DBX_DONE__ {TAG} not-a-number\nok")
                    .into_bytes(),
                exit_code: 127
            }
        );
    }

    #[test]
    fn frame_reader_tolerates_a_done_marker_right_after_output() {
        // 命令输出没有结尾换行时，DONE 行紧贴在输出后面。
        let mut reader = FrameReader::new(TAG);
        let chunk = format!("__DBX_ACK__ {TAG}\nabc__DBX_DONE__ {TAG} 0\n");
        assert_eq!(
            reader.push(chunk.as_bytes()),
            Frame::Done {
                output: b"abc".to_vec(),
                exit_code: 0
            }
        );
        // 空输出。
        let mut reader = FrameReader::new(TAG);
        let chunk = format!("__DBX_ACK__ {TAG}\r\n__DBX_DONE__ {TAG} 2\r\n");
        assert_eq!(
            reader.push(chunk.as_bytes()),
            Frame::Done {
                output: Vec::new(),
                exit_code: 2
            }
        );
    }

    #[test]
    fn frame_reader_keeps_the_tail_when_output_overflows() {
        let mut reader = FrameReader::new(TAG);
        reader.push(format!("__DBX_ACK__ {TAG}\n").as_bytes());
        let noise = vec![b'x'; 1024 * 1024];
        for _ in 0..20 {
            let _ = reader.push(&noise);
        }
        assert!(reader.buf.len() <= MAX_EXEC_OUTPUT_BYTES + 1024 * 1024);
        let end = format!("\n__DBX_DONE__ {TAG} 0\n");
        match reader.push(end.as_bytes()) {
            Frame::Done { output, exit_code } => {
                assert_eq!(exit_code, 0);
                assert!(output.len() < 17 * 1024 * 1024, "{}", output.len());
            }
            other => panic!("expected the frame end after overflow, got {other:?}"),
        }
    }
}
