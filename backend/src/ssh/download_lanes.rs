use super::download_stripe::{
    in_flight_depth, piece_len, StripeBoard, Take, DEFAULT_READ_PIECE, LANE_WINDOW, MAX_READ_PIECE,
};
use super::*;
use russh_sftp::client::RawSftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll, Waker};
use tokio::sync::Notify;

/// SFTP channels (the primary download handle excluded) reading in parallel.
/// Every channel has its own server-granted window, which is what caps a
/// single channel at `window / RTT`; the connection-wide window itself stays
/// small because a bigger one slows Ctrl-C on a flooded terminal.
const DOWNLOAD_LANES: usize = 4;
/// Below this a single channel finishes fast enough that opening extra ones
/// costs more than it saves.
pub(super) const LANES_MIN_SIZE: u64 = 32 * 1024 * 1024;
/// Per-request timeout of a lane. Requests wait behind whatever the other
/// lanes have in flight — several MiB, over a minute under 300 KB/s — so the
/// request timeout must not be what ends that wait; a server that really
/// stopped answering is caught by [`LANE_STALL_TIMEOUT`] instead.
const LANE_REQUEST_TIMEOUT_SECS: u64 = 600;
/// No piece from any lane for this long while the consumer is waiting for
/// data: the lanes give up and the download continues on the single handle,
/// whose own timeouts then surface a genuine server fault.
const LANE_STALL_TIMEOUT: Duration = Duration::from_secs(120);
/// How often a waiting consumer re-checks the stall clock (notifications
/// otherwise wake it on every piece).
const STALL_TICK: Duration = Duration::from_secs(1);
/// Whether a download should read through parallel lanes. Mirrors the lanes
/// the plain prefetch path already serves: no compression, no tree/sudo/
/// lzpack, no pacing, and not the latin-1 raw-wire-name lane.
pub(super) fn download_lanes_eligible(
    size: u64,
    compression: CompressionMode,
    throttle_enabled: bool,
    compat_mode: bool,
    raw_wire_name: bool,
) -> bool {
    size >= LANES_MIN_SIZE
        && compression == CompressionMode::None
        && !throttle_enabled
        && !compat_mode
        && !raw_wire_name
}

struct LaneShared {
    board: AsyncMutex<LaneBoard>,
    notify: Notify,
    stop: AtomicBool,
}

struct LaneBoard {
    stripes: StripeBoard,
    /// First lane failure: the consumer degrades to the single-handle read.
    failed: Option<String>,
    /// Lanes still running; if every lane dies before reading, nothing will
    /// ever fill the board.
    alive: usize,
    /// When the last piece of any lane landed (see [`LANE_STALL_TIMEOUT`]).
    last_progress: std::time::Instant,
}

/// Parallel read-ahead for one download. Held by `DownloadState` (behind an
/// `Arc`); when the last clone drops — finish, cancel, session close — the
/// lanes are told to stop.
pub(super) struct DownloadLanes {
    shared: Arc<LaneShared>,
}

impl Drop for DownloadLanes {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Release);
        self.shared.notify.notify_waiters();
    }
}

impl DownloadLanes {
    /// Starts the lanes. Each opens its own SFTP channel and file handle, so
    /// a lane that cannot (`MaxSessions`, permissions) just leaves fewer.
    pub(super) fn start(
        runtime: &Arc<SshRuntime>,
        session_id: &str,
        remote_path: &str,
        size: u64,
        start_offset: u64,
    ) -> Arc<Self> {
        let lane_count = DOWNLOAD_LANES
            .min(size.div_ceil(LANE_WINDOW).max(1) as usize)
            .max(1);
        let shared = Arc::new(LaneShared {
            board: AsyncMutex::new(LaneBoard {
                stripes: StripeBoard::new(size, start_offset),
                failed: None,
                alive: lane_count,
                last_progress: std::time::Instant::now(),
            }),
            notify: Notify::new(),
            stop: AtomicBool::new(false),
        });
        for _ in 0..lane_count {
            let runtime = runtime.clone();
            let shared = shared.clone();
            let session_id = session_id.to_string();
            let remote_path = remote_path.to_string();
            tokio::spawn(async move {
                run_lane(runtime, shared, session_id, remote_path).await;
            });
        }
        Arc::new(Self { shared })
    }

    /// The next `len` bytes at `offset`, waiting for the lanes if needed.
    /// `None` = the lanes cannot serve this (failed, stalled, or the offset
    /// is behind what was already taken): the caller reads it through the
    /// single-handle path.
    pub(super) async fn take(&self, offset: u64, len: usize) -> Option<Vec<u8>> {
        loop {
            // Registered before the check so a wake-up in between is not lost.
            let notified = self.shared.notify.notified();
            let stalled = {
                let mut board = self.shared.board.lock().await;
                match board.stripes.take(offset, len) {
                    Take::Ready(chunk) => {
                        drop(board);
                        // Taking bytes moved the read-ahead window: lanes
                        // parked at its edge may claim again.
                        self.shared.notify.notify_waiters();
                        return Some(chunk);
                    }
                    Take::Gone => return None,
                    Take::Waiting => {}
                }
                if board.failed.is_some() {
                    return None;
                }
                board.last_progress.elapsed() > LANE_STALL_TIMEOUT
            };
            if stalled {
                self.shared
                    .board
                    .lock()
                    .await
                    .failed
                    .get_or_insert_with(|| "download lanes stalled".to_string());
                eprintln!(
                    "[sftp] download lanes made no progress for {}s, degrading to single-stream",
                    LANE_STALL_TIMEOUT.as_secs()
                );
                self.shared.notify.notify_waiters();
                return None;
            }
            if self.shared.stop.load(Ordering::Acquire) {
                return None;
            }
            tokio::select! {
                _ = notified => {}
                _ = tokio::time::sleep(STALL_TICK) => {}
            }
        }
    }
}

/// Waits for the transport to grant a lane permit. Polls as well as listens
/// so a stop that races a wake-up is noticed within one tick at most.
async fn wait_for_lane(
    lease: &Arc<super::leases::SharedTransportLease>,
    shared: &LaneShared,
) -> Option<super::leases::LanePermit> {
    loop {
        if let Some(permit) = lease.try_take_lane() {
            return Some(permit);
        }
        if shared.stop.load(Ordering::Acquire) {
            return None;
        }
        tokio::select! {
            _ = lease.lane_released() => {}
            _ = tokio::time::sleep(Duration::from_millis(200)) => {}
            _ = shared.notify.notified() => {}
        }
        if shared.stop.load(Ordering::Acquire) {
            return None;
        }
    }
}

async fn open_lane(
    session: &SessionEntry,
    remote_path: &str,
) -> Result<
    (
        Arc<RawSftpSession>,
        String,
        u64,
        channel_ledger::ChannelOpenGuard,
    ),
    String,
> {
    let (raw, max_piece, ledger) = open_sftp_lane(session).await?;
    let handle = raw
        .open(
            remote_path.to_string(),
            OpenFlags::READ,
            FileAttributes::empty(),
        )
        .await
        .map_err(sftp_error)?
        .handle;
    Ok((raw, handle, max_piece, ledger))
}

/// Opens one more SFTP subsystem channel on the session and runs a
/// concurrent raw client on it (many requests in flight, no shared lock).
/// Returns the client and the largest READ the server accepts.
pub(super) async fn open_sftp_lane(
    session: &SessionEntry,
) -> Result<(Arc<RawSftpSession>, u64, channel_ledger::ChannelOpenGuard), String> {
    let (channel, ledger) = channel_ledger::open_session_guarded(&session.handle, "sftp/lane")
        .await
        .map_err(|error| format!("Failed to open SFTP channel: {error}"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|error| format!("Failed to start SFTP: {error}"))?;
    let raw = RawSftpSession::new_with_config(
        channel.into_stream(),
        SftpConfig {
            request_timeout_secs: LANE_REQUEST_TIMEOUT_SECS,
            ..SftpConfig::default()
        },
    );
    let version = raw.init().await.map_err(sftp_error)?;
    let mut max_piece = DEFAULT_READ_PIECE;
    if version
        .extensions
        .get(russh_sftp::extensions::LIMITS)
        .is_some_and(|value| value == "1")
    {
        if let Ok(limits) = raw.limits().await {
            if limits.max_read_len > 0 {
                max_piece = limits.max_read_len.min(MAX_READ_PIECE);
            }
        }
    }
    Ok((Arc::new(raw), max_piece, ledger))
}

/// Puts one READ on the wire and leaves the request pending. russh-sftp
/// performs the send inside the first poll of the request future, so polling
/// it once with a waker that does nothing sends without waiting; the reply is
/// awaited afterwards on a real task, which polls again and registers its
/// own waker.
fn send_now<F: Future>(request: Pin<&mut F>) {
    let mut context = Context::from_waker(Waker::noop());
    let _ = request.poll(&mut context);
}

type ReadReply = Result<russh_sftp::protocol::Data, russh_sftp::client::error::Error>;
type PendingRead<'a> = Pin<Box<dyn Future<Output = ReadReply> + Send + 'a>>;

/// A READ on the wire whose reply is still being awaited.
struct PendingPiece<'a> {
    offset: u64,
    len: usize,
    reply: PendingRead<'a>,
}

/// Waits until at least one in-flight request has been answered and returns
/// every answered one. Completed requests leave the list so they are never
/// polled again.
async fn answered<'a>(pending: &mut Vec<PendingPiece<'a>>) -> Vec<(u64, usize, ReadReply)> {
    let mut done = Vec::new();
    std::future::poll_fn(|context| {
        for index in (0..pending.len()).rev() {
            if let Poll::Ready(reply) = pending[index].reply.as_mut().poll(context) {
                let piece = pending.swap_remove(index);
                done.push((piece.offset, piece.len, reply));
            }
        }
        if done.is_empty() {
            Poll::Pending
        } else {
            Poll::Ready(())
        }
    })
    .await;
    done
}

async fn run_lane(
    runtime: Arc<SshRuntime>,
    shared: Arc<LaneShared>,
    session_id: String,
    remote_path: String,
) {
    // A lane that gives up before reading only costs parallelism; the board
    // fails only when no lane is left to fill it.
    macro_rules! bail {
        ($error:expr) => {{
            let mut board = shared.board.lock().await;
            board.alive = board.alive.saturating_sub(1);
            if board.alive == 0 && !board.stripes.all_claimed() {
                board.failed.get_or_insert_with(|| $error);
            }
            drop(board);
            shared.notify.notify_waiters();
            return;
        }};
    }
    let session = match runtime.session(&session_id).await {
        Ok(session) => session,
        Err(error) => bail!(format!("no download lane could open: {error}")),
    };
    // One lane is one more channel on the transport: wait for a permit so
    // concurrent transfers leave the server's session allowance to ordinary
    // channels (see `lane_capacity`). Returns None once the lanes are stopped.
    let Some(permit) = wait_for_lane(&session.transport_lease, &shared).await else {
        bail!(String::new());
    };
    let _permit = permit;
    let (raw, handle, max_piece, _ledger) = match open_lane(&session, &remote_path).await {
        Ok(opened) => opened,
        Err(error) => bail!(format!("no download lane could open: {error}")),
    };
    let mut pending: Vec<PendingPiece<'_>> = Vec::new();
    let mut lane_error: Option<String> = None;
    'lane: loop {
        if shared.stop.load(Ordering::Acquire) || lane_error.is_some() {
            break;
        }
        // Top up: claim pieces in file order while the read-ahead window and
        // this lane's request depth allow, each request sent at once.
        loop {
            let mut board = shared.board.lock().await;
            if board.failed.is_some() {
                break 'lane;
            }
            let distance = board.stripes.distance();
            if pending.len() >= in_flight_depth(piece_len(distance, max_piece)) {
                break;
            }
            let Some((offset, len)) = board.stripes.claim(max_piece) else {
                break;
            };
            drop(board);
            let mut reply = Box::pin(raw.read(handle.clone(), offset, len as u32));
            send_now(reply.as_mut());
            pending.push(PendingPiece { offset, len, reply });
        }
        if pending.is_empty() {
            let all_claimed = shared.board.lock().await.stripes.all_claimed();
            if all_claimed {
                break;
            }
            // Window full with nothing outstanding: wait for the consumer to
            // take bytes (a stop or a failure wakes the lane as well).
            shared.notify.notified().await;
            continue;
        }
        for (offset, len, reply) in answered(&mut pending).await {
            let mut data = match reply {
                Ok(data) => data.data,
                Err(error) => {
                    lane_error = Some(read_error(error));
                    break;
                }
            };
            let mut filled = 0_usize;
            loop {
                let got = data.len();
                {
                    let mut board = shared.board.lock().await;
                    board
                        .stripes
                        .post(offset + filled as u64, std::mem::take(&mut data));
                    board.last_progress = std::time::Instant::now();
                }
                filled += got;
                if filled >= len {
                    break;
                }
                if got == 0 {
                    lane_error = Some(format!(
                        "SFTP read ended early at offset {}",
                        offset + filled as u64
                    ));
                    break;
                }
                // Short reply (server clamps reads): fetch the gap directly.
                data = match raw
                    .read(
                        handle.clone(),
                        offset + filled as u64,
                        (len - filled) as u32,
                    )
                    .await
                    .map_err(read_error)
                {
                    Ok(reply) => reply.data,
                    Err(error) => {
                        lane_error = Some(error);
                        break;
                    }
                };
            }
            if lane_error.is_some() {
                break;
            }
        }
        if lane_error.is_some() {
            break;
        }
        shared.notify.notify_waiters();
    }
    drop(pending);
    if let Some(error) = lane_error {
        lane_failed(&shared, &error).await;
    }
    let _ = raw.close(handle).await;
}

async fn lane_failed(shared: &LaneShared, error: &str) {
    eprintln!("[sftp] download lane failed, degrading to single-stream: {error}");
    shared
        .board
        .lock()
        .await
        .failed
        .get_or_insert(error.to_string());
    shared.notify.notify_waiters();
}

fn read_error(error: russh_sftp::client::error::Error) -> String {
    match &error {
        russh_sftp::client::error::Error::Status(status)
            if status.status_code == StatusCode::Eof =>
        {
            "SFTP read hit end of file before the declared size".to_string()
        }
        _ => sftp_error(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eligibility_mirrors_the_plain_prefetch_lane() {
        let ok = |size, c, throttle, compat, raw| {
            download_lanes_eligible(size, c, throttle, compat, raw)
        };
        assert!(ok(
            LANES_MIN_SIZE,
            CompressionMode::None,
            false,
            false,
            false
        ));
        assert!(!ok(
            LANES_MIN_SIZE - 1,
            CompressionMode::None,
            false,
            false,
            false
        ));
        assert!(!ok(
            LANES_MIN_SIZE,
            CompressionMode::Gzip,
            false,
            false,
            false
        ));
        assert!(!ok(
            LANES_MIN_SIZE,
            CompressionMode::None,
            true,
            false,
            false
        ));
        assert!(!ok(
            LANES_MIN_SIZE,
            CompressionMode::None,
            false,
            true,
            false
        ));
        assert!(!ok(
            LANES_MIN_SIZE,
            CompressionMode::None,
            false,
            false,
            true
        ));
    }
}
