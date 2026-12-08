//! SSH PTY output coalescing (issue #352).
//!
//! The SSH read loop publishes one binary frame per `ChannelMsg::Data`. Under a
//! `grep`/log flood sshd delivers tiny chunks (measured: 135k frames for 58 MB,
//! median 275 B), and every frame crosses the host bridge as its own event
//! (base64 + Tauri emit in DBX), saturating the host/UI thread long before the
//! terminal parser is the bottleneck. The workbench-side #302 coalescing only
//! merges frames *after* they crossed the bridge, so it cannot reduce that
//! event rate.
//!
//! This batcher sits in the read loop, before `publish_terminal`: consecutive
//! chunks of one stream are merged up to [`MAX_BATCH_BYTES`], and the first
//! chunk of a batch arms a short [`BATCH_DELAY`] deadline so sparse output and
//! interactive echo still reach the terminal within one animation frame.
//! Order is preserved, a fragment is never split, and a stream switch flushes
//! the previous stream first (stdout/stderr keep their tags). Control/state
//! frames are published outside the batcher; callers flush pending data before
//! them.
//!
//! The Docker log stream already batches for the same bridge-event-rate
//! reason (`docker::logs_batch`, 64 KiB / 100 ms). Terminal output keeps the
//! same byte budget with a frame-sized deadline instead of a log-tailing one.

use std::time::Duration;

use tokio::time::Instant;

use crate::model::TerminalStream;

/// Coalesce at most this many bytes into one wire frame. Exceeding it flushes
/// the pending batch; the fragment that crossed the line stays whole.
pub(super) const MAX_BATCH_BYTES: usize = 64 * 1024;

/// Maximum time a chunk waits for company. Kept below one 60 Hz frame so the
/// extra latency is invisible next to the workbench's rAF drain.
pub(super) const BATCH_DELAY: Duration = Duration::from_millis(8);

/// One wire-ready chunk: same shape `publish_terminal` takes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TerminalBatch {
    pub stream: TerminalStream,
    pub data: Vec<u8>,
}

/// Adjacent same-stream chunk coalescer. Time is injected so flush timing is
/// deterministic in tests.
#[derive(Debug)]
pub(super) struct TerminalOutputBatch {
    max_bytes: usize,
    max_delay: Duration,
    stream: Option<TerminalStream>,
    pending: Vec<u8>,
    started: Option<Instant>,
}

impl TerminalOutputBatch {
    pub(super) fn new(max_bytes: usize, max_delay: Duration) -> Self {
        Self {
            max_bytes: max_bytes.max(1),
            max_delay,
            stream: None,
            pending: Vec::new(),
            started: None,
        }
    }

    /// Append one read-loop chunk. Returns the batches that must be published
    /// now (0–2): a stream switch flushes the previous stream first, and the
    /// size cap flushes the new stream. A fragment is never split.
    pub(super) fn push(
        &mut self,
        stream: TerminalStream,
        data: Vec<u8>,
        now: Instant,
    ) -> Vec<TerminalBatch> {
        if data.is_empty() {
            return Vec::new();
        }
        let mut ready = Vec::new();
        if self.stream.is_some() && self.stream != Some(stream) {
            if let Some(batch) = self.flush() {
                ready.push(batch);
            }
        }
        if self.pending.is_empty() {
            self.started = Some(now);
            self.stream = Some(stream);
            // A single chunk already over the cap needs no merge: hand it
            // through untouched instead of buffering it for a later flush.
            if data.len() >= self.max_bytes {
                self.started = None;
                self.stream = None;
                ready.push(TerminalBatch { stream, data });
                return ready;
            }
            self.pending = data;
            return ready;
        }
        self.pending.extend_from_slice(&data);
        if self.pending.len() >= self.max_bytes {
            if let Some(batch) = self.flush() {
                ready.push(batch);
            }
        }
        ready
    }

    /// Deadline of the pending batch's first chunk, for the read-loop timer.
    pub(super) fn deadline(&self) -> Option<Instant> {
        self.started.map(|started| started + self.max_delay)
    }

    /// Time-driven flush: the pending batch has waited at least `max_delay`.
    pub(super) fn poll(&mut self, now: Instant) -> Option<TerminalBatch> {
        let started = self.started?;
        if now.saturating_duration_since(started) >= self.max_delay {
            return self.flush();
        }
        None
    }

    pub(super) fn flush(&mut self) -> Option<TerminalBatch> {
        if self.pending.is_empty() {
            self.started = None;
            self.stream = None;
            return None;
        }
        let stream = self.stream.take()?;
        self.started = None;
        Some(TerminalBatch {
            stream,
            data: std::mem::take(&mut self.pending),
        })
    }

    #[cfg(test)]
    fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes(text: &[u8]) -> Vec<u8> {
        text.to_vec()
    }

    #[test]
    fn merges_contiguous_same_stream_chunks_in_order() {
        let t0 = Instant::now();
        let mut batch = TerminalOutputBatch::new(8, BATCH_DELAY);
        assert!(batch
            .push(TerminalStream::Stdout, bytes(b"abc"), t0)
            .is_empty());
        assert!(batch
            .push(
                TerminalStream::Stdout,
                bytes(b"de"),
                t0 + Duration::from_millis(1)
            )
            .is_empty());
        let ready = batch.push(
            TerminalStream::Stdout,
            bytes(b"fghi"),
            t0 + Duration::from_millis(2),
        );
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].stream, TerminalStream::Stdout);
        assert_eq!(ready[0].data, b"abcdefghi");
        assert!(batch.is_empty());
    }

    #[test]
    fn stream_switch_flushes_the_previous_stream_before_queuing_the_next() {
        let t0 = Instant::now();
        let mut batch = TerminalOutputBatch::new(1024, BATCH_DELAY);
        assert!(batch
            .push(TerminalStream::Stdout, bytes(b"out"), t0)
            .is_empty());
        let ready = batch.push(
            TerminalStream::Stderr,
            bytes(b"err"),
            t0 + Duration::from_millis(1),
        );
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].stream, TerminalStream::Stdout);
        assert_eq!(ready[0].data, b"out");
        assert_eq!(
            batch.flush().expect("pending stderr batch"),
            TerminalBatch {
                stream: TerminalStream::Stderr,
                data: b"err".to_vec(),
            }
        );
    }

    #[test]
    fn crossing_the_cap_flushes_without_splitting_the_last_fragment() {
        let t0 = Instant::now();
        let mut batch = TerminalOutputBatch::new(8, BATCH_DELAY);
        assert!(batch
            .push(TerminalStream::Stdout, bytes(b"abc"), t0)
            .is_empty());
        let ready = batch.push(
            TerminalStream::Stdout,
            bytes(b"defghij"),
            t0 + Duration::from_millis(1),
        );
        assert_eq!(ready.len(), 1);
        // 3 + 7 = 10 bytes: the cap decides *between* fragments, never inside.
        assert_eq!(ready[0].data, b"abcdefghij");
    }

    #[test]
    fn oversized_first_chunk_passes_through_untouched() {
        let t0 = Instant::now();
        let mut batch = TerminalOutputBatch::new(4, BATCH_DELAY);
        let ready = batch.push(TerminalStream::Stdout, bytes(b"abcdef"), t0);
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].data, b"abcdef");
        assert!(batch.is_empty());
        assert_eq!(batch.deadline(), None);
    }

    #[test]
    fn poll_flushes_only_after_the_first_chunks_delay() {
        let t0 = Instant::now();
        let mut batch = TerminalOutputBatch::new(1024, Duration::from_millis(8));
        assert!(batch
            .push(TerminalStream::Stdout, bytes(b"a"), t0)
            .is_empty());
        assert!(batch
            .push(
                TerminalStream::Stdout,
                bytes(b"b"),
                t0 + Duration::from_millis(5)
            )
            .is_empty());
        assert_eq!(batch.deadline(), Some(t0 + Duration::from_millis(8)));
        assert_eq!(batch.poll(t0 + Duration::from_millis(7)), None);
        let ready = batch
            .poll(t0 + Duration::from_millis(8))
            .expect("due batch");
        assert_eq!(ready.data, b"ab");
        assert!(batch.is_empty());
    }

    #[test]
    fn empty_input_and_empty_flush_are_noops() {
        let t0 = Instant::now();
        let mut batch = TerminalOutputBatch::new(8, BATCH_DELAY);
        assert!(batch
            .push(TerminalStream::Stdout, Vec::new(), t0)
            .is_empty());
        assert!(batch.flush().is_none());
        assert_eq!(batch.deadline(), None);
        assert_eq!(batch.poll(t0 + Duration::from_secs(1)), None);
    }
}
