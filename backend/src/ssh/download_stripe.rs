//! Parallel-download read-ahead bookkeeping: which piece a lane fetches
//! next, which arrived bytes the consumer may take. Pure logic — no I/O — so
//! the ordering and bounds rules are unit-testable; the lanes that fill the
//! board live in `download_lanes.rs`.
use std::collections::VecDeque;

/// Outstanding bytes (requested but not yet handed to the consumer): the
/// memory bound of the read-ahead.
pub(super) const LANE_WINDOW: u64 = 16 * 1024 * 1024;
/// Bytes one lane keeps requested at once. Sized for a long fat pipe: the
/// reply pipeline never has to wait for a "segment" to finish.
pub(super) const LANE_IN_FLIGHT: usize = 4 * 1024 * 1024;
/// Request length at the start of a file. Each lane is its own `sftp-server`
/// process sharing the link with the others, so the first chunk would
/// otherwise wait for a full-size piece from each of them — a fifth of the
/// single-stream time to first byte on a slow link. Pieces then grow with
/// the distance read (`offset / PIECE_RAMP`), so only the first couple of
/// MiB pay for the small size.
pub(super) const MIN_READ_PIECE: u64 = 32 * 1024;
pub(super) const PIECE_RAMP: u64 = 8;
/// Per-request read length when the server does not advertise a limit, and
/// the ceiling whatever it allows.
pub(super) const DEFAULT_READ_PIECE: u64 = 32 * 1024;
pub(super) const MAX_READ_PIECE: u64 = 255 * 1024;
/// Floor on requests one lane keeps in flight when its pieces are small.
pub(super) const MIN_IN_FLIGHT_REQUESTS: usize = 16;

/// Requested length for a piece at `offset` (relative to the start of what
/// is being read).
pub(super) fn piece_len(distance: u64, max_len: u64) -> u64 {
    distance
        .div_ceil(PIECE_RAMP)
        .clamp(MIN_READ_PIECE, MAX_READ_PIECE)
        .min(max_len)
}

/// Requests one lane keeps in flight for pieces of `piece` bytes.
pub(super) fn in_flight_depth(piece: u64) -> usize {
    (LANE_IN_FLIGHT / piece as usize).clamp(MIN_IN_FLIGHT_REQUESTS, 128)
}

/// Read-ahead bookkeeping, kept free of I/O so the ordering/bounds rules are
/// unit-testable. Pieces are handed to whichever lane asks first, strictly in
/// file order and never further than [`LANE_WINDOW`] past what the consumer
/// has taken; lanes post pieces as they land, in any order.
#[derive(Debug)]
pub(super) struct StripeBoard {
    size: u64,
    /// Offset the next claimed piece starts at.
    issued: u64,
    /// Offset up to which the consumer has taken every byte.
    consumed: u64,
    /// Arrived bytes not yet consumed: sorted by offset, disjoint, and
    /// merged when adjacent — so a hole always shows up as a range boundary.
    arrived: VecDeque<(u64, Vec<u8>)>,
}

/// Outcome of asking the board for bytes.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Take {
    /// Exactly the requested bytes (short only at the end of the file).
    Ready(Vec<u8>),
    /// Not all there yet; ask again after a piece arrives.
    Waiting,
    /// Behind what the consumer already took: the lanes cannot serve it.
    Gone,
}

impl StripeBoard {
    pub(super) fn new(size: u64, start_offset: u64) -> Self {
        Self {
            size,
            issued: start_offset,
            consumed: start_offset,
            arrived: VecDeque::new(),
        }
    }

    pub(super) fn all_claimed(&self) -> bool {
        self.issued >= self.size
    }

    /// How far ahead of the consumer the next claim sits: what sizes its piece.
    pub(super) fn distance(&self) -> u64 {
        self.issued - self.consumed
    }

    /// Next piece for a lane: `(offset, len)`, at most `max_len` bytes and
    /// within the read-ahead window. None when the window is full or the file
    /// is exhausted.
    pub(super) fn claim(&mut self, max_len: u64) -> Option<(u64, usize)> {
        let limit = self.size.min(self.consumed.saturating_add(LANE_WINDOW));
        if self.issued >= limit {
            return None;
        }
        let len = piece_len(self.issued - self.consumed, max_len).min(limit - self.issued);
        let offset = self.issued;
        self.issued += len;
        Some((offset, len as usize))
    }

    /// A lane posts arrived bytes. Anything the consumer is already past is
    /// dropped; adjacent ranges are merged.
    pub(super) fn post(&mut self, mut offset: u64, mut bytes: Vec<u8>) {
        if bytes.is_empty() || offset < self.consumed {
            return;
        }
        let next = self
            .arrived
            .iter()
            .position(|(start, _)| *start > offset)
            .unwrap_or(self.arrived.len());
        // A repost of bytes that are already here (overlapping a range that
        // ends after this offset): only the new tail counts.
        if next > 0 {
            let (prev_start, prev) = &self.arrived[next - 1];
            let prev_end = prev_start + prev.len() as u64;
            if offset < prev_end {
                let skip = (prev_end - offset) as usize;
                if skip >= bytes.len() {
                    return;
                }
                offset = prev_end;
                bytes.drain(..skip);
            }
        }
        let index = if next > 0
            && self.arrived[next - 1].0 + self.arrived[next - 1].1.len() as u64 == offset
        {
            self.arrived[next - 1].1.extend_from_slice(&bytes);
            next - 1
        } else {
            self.arrived.insert(next, (offset, bytes));
            next
        };
        // Absorb the ranges that this one now touches.
        let mut end = self.arrived[index].0 + self.arrived[index].1.len() as u64;
        while self
            .arrived
            .get(index + 1)
            .is_some_and(|(start, _)| *start <= end)
        {
            let (start, mut tail) = self.arrived.remove(index + 1).expect("checked above");
            if start < end {
                tail.drain(..(end - start) as usize);
            }
            end += tail.len() as u64;
            self.arrived[index].1.extend_from_slice(&tail);
        }
    }

    pub(super) fn take(&mut self, offset: u64, len: usize) -> Take {
        if offset < self.consumed {
            return Take::Gone;
        }
        let want = len.min((self.size - offset) as usize);
        if want == 0 {
            return Take::Gone;
        }
        // Served only once the whole request is there: chunks keep their
        // size instead of trickling out piece by piece. Consumption is
        // sequential, so only the first range can be partly consumed.
        let Some((start, data)) = self.arrived.front() else {
            return Take::Waiting;
        };
        if *start > offset {
            return Take::Waiting;
        }
        let within = (offset - start) as usize;
        if within + want > data.len() {
            return Take::Waiting;
        }
        let chunk = data[within..within + want].to_vec();
        self.consumed += want as u64;
        if within + want == data.len() {
            self.arrived.pop_front();
        }
        Take::Ready(chunk)
    }

    #[cfg(test)]
    /// Bytes arrived and not yet taken (the consumed prefix of the first
    /// range stays in memory until the range is finished).
    fn arrived_bytes(&self) -> usize {
        self.arrived
            .iter()
            .map(|(start, data)| (start + data.len() as u64).saturating_sub(self.consumed) as usize)
            .sum()
    }
}

#[cfg(test)]
mod tests {

    use super::*;

    const K: usize = 1024;
    const MIB: u64 = 1024 * 1024;
    const SMALL: usize = MIN_READ_PIECE as usize;

    fn board(size: u64) -> StripeBoard {
        StripeBoard::new(size, 0)
    }

    fn data(byte: u8, len: usize) -> Vec<u8> {
        vec![byte; len]
    }

    #[test]
    fn pieces_start_small_and_grow_to_the_server_limit() {
        let max = MAX_READ_PIECE;
        assert_eq!(piece_len(0, max), MIN_READ_PIECE);
        // 1 MiB in: 128 KiB; 2 MiB in: the ceiling.
        assert_eq!(piece_len(MIB, max), 128 * K as u64);
        assert_eq!(piece_len(2 * MIB, max), MAX_READ_PIECE);
        // Never above what the server allows.
        assert_eq!(piece_len(9 * MIB, 64 * K as u64), 64 * K as u64);
        // In-flight depth follows the piece size within its bounds.
        assert_eq!(in_flight_depth(MAX_READ_PIECE), MIN_IN_FLIGHT_REQUESTS);
        assert_eq!(in_flight_depth(32 * 1024), 128);
    }

    #[test]
    fn claims_follow_file_order_and_stop_at_the_window() {
        let mut stripes = board(64 * MIB);
        let mut next = 0;
        let mut count = 0;
        while let Some((offset, len)) = stripes.claim(MAX_READ_PIECE) {
            assert_eq!(offset, next, "pieces are contiguous and in order");
            next += len as u64;
            count += 1;
        }
        assert_eq!(next, LANE_WINDOW, "no more than a window is outstanding");
        assert!(!stripes.all_claimed());
        // 8 x 32 KiB, then the ramp, then 255 KiB pieces: ~82 for 16 MiB.
        assert!(
            (60..=96).contains(&count),
            "{count} requests for one window"
        );
        // The first piece is a small one; taking it opens that much window.
        stripes.post(0, data(1, SMALL));
        assert_eq!(stripes.take(0, SMALL), Take::Ready(data(1, SMALL)));
        let (offset, _) = stripes.claim(MAX_READ_PIECE).expect("window moved");
        assert_eq!(offset, next);
    }

    #[test]
    fn the_tail_of_the_file_is_reached_once_the_window_moves() {
        let mut stripes = board(LANE_WINDOW + 5);
        // A window's worth can be claimed before anything is consumed; the
        // last 5 bytes wait for the consumer.
        let mut last = None;
        while let Some(piece) = stripes.claim(MAX_READ_PIECE) {
            last = Some(piece);
        }
        assert_eq!(
            last.map(|(offset, len)| offset + len as u64),
            Some(LANE_WINDOW)
        );
        assert!(!stripes.all_claimed());
        stripes.post(0, data(1, SMALL));
        assert_eq!(stripes.take(0, SMALL), Take::Ready(data(1, SMALL)));
        // Taking the first piece moved the window past the end of the file:
        // the final piece holds exactly the remaining 5 bytes.
        let mut last = None;
        while let Some(piece) = stripes.claim(MAX_READ_PIECE) {
            last = Some(piece);
        }
        assert_eq!(last, Some((LANE_WINDOW, 5)));
        assert!(stripes.all_claimed());
        assert_eq!(stripes.claim(MAX_READ_PIECE), None);
        stripes.post(LANE_WINDOW, data(3, 5));
        assert_eq!(stripes.take(LANE_WINDOW, 256 * K), Take::Ready(data(3, 5)));
        assert_eq!(stripes.take(LANE_WINDOW + 5, 256 * K), Take::Gone);
    }

    #[test]
    fn pieces_out_of_order_wait_for_the_gap_and_merge_when_it_closes() {
        let mut stripes = board(4 * MIB);
        let (first, first_len) = stripes.claim(MAX_READ_PIECE).unwrap();
        let (second, second_len) = stripes.claim(MAX_READ_PIECE).unwrap();
        assert_eq!(first, 0);
        assert_eq!(second, first_len as u64);
        // The second piece lands first: nothing to serve yet.
        stripes.post(second, data(2, second_len));
        assert_eq!(stripes.take(0, first_len), Take::Waiting);
        // First piece lands: both are now one contiguous range.
        stripes.post(first, data(1, first_len));
        let chunk = match stripes.take(0, first_len + second_len) {
            Take::Ready(chunk) => chunk,
            other => panic!("expected a ready chunk, got {other:?}"),
        };
        assert_eq!(chunk.len(), first_len + second_len);
        assert_eq!(chunk[first_len - 1], 1, "first piece fills the head");
        assert_eq!(chunk[first_len], 2, "second piece continues it");
        assert_eq!(
            stripes.arrived_bytes(),
            0,
            "the merged range was consumed whole"
        );
    }

    #[test]
    fn a_hole_inside_the_request_keeps_it_waiting() {
        let mut stripes = board(8 * MIB);
        let pieces: Vec<(u64, usize)> = (0..3)
            .filter_map(|_| stripes.claim(MAX_READ_PIECE))
            .collect();
        let hole = pieces[1].0;
        stripes.post(pieces[2].0, data(4, pieces[2].1));
        stripes.post(pieces[0].0, data(5, pieces[0].1));
        // Pieces 0 and 2 with piece 1 missing: only piece 0 is servable.
        assert_eq!(stripes.take(0, pieces[0].1 + 1), Take::Waiting);
        assert_eq!(
            stripes.take(0, pieces[0].1),
            Take::Ready(data(5, pieces[0].1))
        );
        assert_eq!(stripes.take(pieces[0].1 as u64, 1), Take::Waiting);
        stripes.post(hole, data(6, pieces[1].1));
        // The gap closed and the ranges merged into one.
        assert_eq!(stripes.arrived.len(), 1);
        assert_eq!(stripes.take(pieces[0].1 as u64, 1), Take::Ready(data(6, 1)));
    }

    #[test]
    fn taking_bytes_moves_the_window_and_frees_consumed_ranges() {
        let mut stripes = board(8 * MIB);
        let (offset, len) = stripes.claim(MAX_READ_PIECE).unwrap();
        stripes.post(offset, data(7, len));
        // Asked for in 8 KiB pieces: every take is exact, the range drains.
        let mut taken = 0;
        while let Take::Ready(chunk) = stripes.take(offset + taken, 8 * K) {
            assert_eq!(chunk, data(7, 8 * K));
            taken += chunk.len() as u64;
        }
        assert_eq!(taken, len as u64);
        assert_eq!(
            stripes.arrived_bytes(),
            0,
            "a fully consumed range is dropped"
        );
        assert_eq!(
            stripes.take(offset + taken, 8 * K),
            Take::Waiting,
            "nothing past the arrived range"
        );
        assert_eq!(stripes.take(0, 8 * K), Take::Gone);
    }

    #[test]
    fn consumed_bytes_are_never_served_twice() {
        let mut stripes = board(8 * MIB);
        let (offset, len) = stripes.claim(MAX_READ_PIECE).unwrap();
        stripes.post(offset, data(8, len));
        let half = len / 2;
        assert_eq!(stripes.take(0, half), Take::Ready(data(8, half)));
        assert_eq!(stripes.take(0, half), Take::Gone);
        // A late post for bytes the consumer is already past is dropped.
        stripes.post(0, data(9, half));
        assert_eq!(stripes.arrived_bytes(), len - half);
        // The rest is still there, exactly once, and asking for more than the
        // range holds keeps the request waiting.
        assert_eq!(stripes.take(half as u64, len), Take::Waiting);
        assert_eq!(
            stripes.take(half as u64, len - half),
            Take::Ready(data(8, len - half))
        );
        assert_eq!(stripes.arrived_bytes(), 0);
    }

    #[test]
    fn a_repost_only_adds_its_new_tail() {
        let mut stripes = board(8 * MIB);
        stripes.post(0, data(1, 100));
        stripes.post(60, data(2, 100));
        assert_eq!(stripes.arrived_bytes(), 160);
        let chunk = match stripes.take(0, 160) {
            Take::Ready(chunk) => chunk,
            other => panic!("expected a ready chunk, got {other:?}"),
        };
        assert_eq!(chunk[..100], data(1, 100)[..]);
        assert_eq!(chunk[100..], data(2, 60)[..]);
    }

    #[test]
    fn resume_starts_the_stripe_at_the_resume_offset() {
        let start = 3 * MIB + 123;
        let mut stripes = StripeBoard::new(10 * MIB, start);
        // Pieces count their distance from the resume point, not from zero.
        assert_eq!(stripes.claim(MAX_READ_PIECE), Some((start, SMALL)));
        stripes.post(start, data(5, SMALL));
        assert_eq!(stripes.take(start, SMALL), Take::Ready(data(5, SMALL)));
        assert_eq!(
            stripes.take(0, 64 * K),
            Take::Gone,
            "bytes before the offset are gone"
        );
    }
}
