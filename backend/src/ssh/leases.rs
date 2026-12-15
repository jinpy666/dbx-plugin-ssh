use super::*;

/// Explicit users of one authenticated SSH transport: every registered
/// session owns one use, and a copied session reserves one before its first
/// await. That pending reservation closes the open/close race where the last
/// old session could otherwise tear down a jump chain while the new PTY was
/// still being created.
pub(super) struct TransportLeaseCounter(AtomicUsize);

/// `#[allow(deprecated)]`: the newest stable renamed `fetch_update` to
/// `try_update` (cosmetic; semantics unchanged). Calling the new name would
/// hard-break every older rustc (including the 1.88 floor), so keep the old
/// name until the toolchain floor moves past the renaming release.
#[allow(deprecated)]
impl TransportLeaseCounter {
    pub(super) fn new() -> Self {
        Self(AtomicUsize::new(1))
    }

    pub(super) fn retain(&self) {
        self.0
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |value| {
                value.checked_add(1)
            })
            .expect("SSH transport lease count overflow");
    }

    /// Returns true when the released use was the final one.
    pub(super) fn release(&self) -> bool {
        self.0
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |value| {
                value.checked_sub(1)
            })
            .expect("SSH transport lease released more than once")
            == 1
    }

    /// Sessions currently holding a use of the transport (a copied session
    /// reserves its use before its first await, so a half-opened workbench
    /// counts too).
    pub(super) fn count(&self) -> usize {
        self.0.load(Ordering::Acquire)
    }
}

pub(super) struct SharedTransportLease {
    pub(super) uses: TransportLeaseCounter,
    pub(super) jump_chain: Vec<Arc<Handle<SshClient>>>,
    pub(super) lanes: LaneBudget,
    /// Per-connection ledger key (main transport handle address).
    ledger_key: usize,
}

impl SharedTransportLease {
    pub(super) fn new(jump_chain: Vec<Arc<Handle<SshClient>>>, ledger_key: usize) -> Self {
        Self {
            uses: TransportLeaseCounter::new(),
            jump_chain,
            lanes: LaneBudget::default(),
            ledger_key,
        }
    }

    /// Lanes this transport may hold right now (see [`lane_capacity`]).
    pub(super) fn lane_capacity(&self) -> usize {
        lane_capacity(self.uses.count())
    }

    /// Takes a lane permit if the transport has one to spare. Upload lanes do
    /// not wait for one: a push held up by another transfer's lanes would
    /// stall behind it, so a busy transport just means a single-channel push.
    pub(super) fn try_take_lane(self: &Arc<Self>) -> Option<LanePermit> {
        match self.lanes.try_acquire(self.lane_capacity()) {
            Ok(()) => {
                channel_ledger::lane_acquired_key(self.ledger_key);
                Some(LanePermit {
                    lease: Arc::clone(self),
                })
            }
            Err(()) => {
                channel_ledger::refused_key(self.ledger_key, "sftp/lane", "budget");
                None
            }
        }
    }

    /// Wakes when a lane permit is given back.
    pub(super) fn lane_released(&self) -> impl Future<Output = ()> + '_ {
        self.lanes.released.notified()
    }

    fn give_back_lane(&self) {
        self.lanes.release();
    }

    pub(super) fn retain(&self) {
        self.uses.retain();
    }

    pub(super) async fn release(&self) {
        if !self.uses.release() {
            return;
        }
        for jump in &self.jump_chain {
            let _ = jump
                .disconnect(
                    Disconnect::ByApplication,
                    "DBX SSH session closed",
                    "English",
                )
                .await;
        }
    }
}

/// Channels a server allows per network connection (OpenSSH's default
/// `MaxSessions`). Every workbench's PTY and SFTP channel, every exec channel
/// and every transfer lane on the transport draws from this one allowance.
const SESSIONS_PER_CONNECTION: usize = 10;
/// Channels always left free on a transport: exec channels (owner names in
/// listings, command completion, file watch) are short-lived, and unrelated
/// features must not start failing with "Failed to open channel" merely
/// because a large transfer is running.
const EXEC_RESERVE: usize = 2;
/// Channels each workbench on the transport holds for itself: its PTY and its
/// primary SFTP channel.
const CHANNELS_PER_SESSION: usize = 2;
/// Upper bound on lanes for one transport however few workbenches share it.
const MAX_LANES: usize = 6;

/// Lanes a transport may hold with `sessions` workbenches on it.
pub(super) fn lane_capacity(sessions: usize) -> usize {
    SESSIONS_PER_CONNECTION
        .saturating_sub(EXEC_RESERVE)
        .saturating_sub(CHANNELS_PER_SESSION.saturating_mul(sessions))
        .min(MAX_LANES)
}

/// Per-transport lane accounting. One permit = one extra SFTP channel.
#[derive(Default)]
pub(super) struct LaneBudget {
    in_use: Mutex<usize>,
    released: tokio::sync::Notify,
}

impl LaneBudget {
    fn try_acquire(&self, capacity: usize) -> Result<(), ()> {
        let mut in_use = self.in_use.lock().map_err(|_| ())?;
        if *in_use >= capacity {
            return Err(());
        }
        *in_use += 1;
        Ok(())
    }

    fn release(&self) {
        if let Ok(mut in_use) = self.in_use.lock() {
            *in_use = in_use.saturating_sub(1);
        }
        self.released.notify_waiters();
    }
}

/// A held lane permit: the channel it belongs to may stay open until this is
/// dropped.
pub(super) struct LanePermit {
    lease: Arc<SharedTransportLease>,
}

impl Drop for LanePermit {
    fn drop(&mut self) {
        self.lease.give_back_lane();
        channel_ledger::lane_released_key(self.lease.ledger_key);
    }
}

#[cfg(test)]
mod lane_tests {
    use super::*;

    #[test]
    fn capacity_leaves_room_for_every_workbench_and_for_exec() {
        assert_eq!(lane_capacity(0), MAX_LANES);
        assert_eq!(lane_capacity(1), 6);
        assert_eq!(lane_capacity(2), 4);
        assert_eq!(lane_capacity(3), 2);
        // Many workbenches on one transport: no lanes, ordinary channels keep working.
        assert_eq!(lane_capacity(4), 0);
        assert_eq!(lane_capacity(50), 0);
    }

    #[test]
    fn permits_run_out_at_capacity_and_come_back_on_drop() {
        let budget = LaneBudget::default();
        assert!(budget.try_acquire(2).is_ok());
        assert!(budget.try_acquire(2).is_ok());
        assert!(budget.try_acquire(2).is_err());
        budget.release();
        assert!(budget.try_acquire(2).is_ok());
        // A capacity that shrank below what is already out grants nothing.
        assert!(budget.try_acquire(1).is_err());
    }
}
