use super::state::EarlyPush;
use super::transfer_paths::{preserved_target_permissions, remote_transfer_paths, CommitProbe};
use super::*;
use russh_sftp::protocol::OpenFlags;
use tokio::io::SeekFrom;

/// Spool bytes handed to a lane at a time. A lane seeks once per segment,
/// which drains its write pipeline (one RTT), so segments are large relative
/// to the per-lane bandwidth-delay product.
const PARALLEL_SEGMENT: u64 = 8 * 1024 * 1024;
/// Lanes (SFTP channels) used for one push, the primary one included.
const UPLOAD_LANES: usize = 4;
/// Below this the extra channels cost more to open than they save.
const PARALLEL_MIN_SIZE: u64 = 4 * PARALLEL_SEGMENT;

impl SshRuntime {
    /// Opens one more SFTP subsystem channel on `session`'s SSH connection.
    /// Used for upload lanes only: every channel carries its own server-granted
    /// flow-control window (OpenSSH: 2 MiB), and that window — not our write
    /// pipeline — is what bounds a single channel's upload throughput at
    /// `window / RTT`. A channel that cannot be opened (`MaxSessions`, legacy
    /// servers) just means fewer lanes.
    async fn open_extra_sftp_on(
        session: &SessionEntry,
    ) -> Result<(SftpSession, channel_ledger::ChannelOpenGuard), String> {
        let (channel, ledger) = channel_ledger::open_session_guarded(&session.handle, "sftp/lane")
            .await
            .map_err(|error| format!("Failed to open SFTP channel: {error}"))?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|error| format!("Failed to start SFTP: {error}"))?;
        let sftp = SftpSession::new_with_config(channel.into_stream(), sftp_client_config(false))
            .await
            .map_err(sftp_error)?;
        Ok((sftp, ledger))
    }

    /// Pushes the complete local spool to `push_target`. Large files fan out
    /// over [`UPLOAD_LANES`] SFTP channels, each writing disjoint segments of
    /// the same remote file at explicit offsets; small files and compat-mode
    /// connections keep the single-channel sequential push.
    ///
    /// Any failure or cancel removes the partial remote file before
    /// returning, matching the single-channel behaviour callers relied on.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn push_spool(
        self: &Arc<Self>,
        sftp: &Arc<SharedSftp>,
        session_id: &str,
        task_id: &str,
        local_path: &Path,
        push_target: &str,
        expected_size: u64,
        compression: CompressionMode,
        transferred_bytes: &Arc<AtomicU64>,
        cancelled: &Arc<AtomicBool>,
        cancel_reason: &Arc<Mutex<Option<String>>>,
        emitter: &PluginEmitter,
        tail: Option<TailSource>,
        probe_target: Option<&str>,
    ) -> Result<Option<CommitProbe>, String> {
        // Early push: nothing to write until the first chunk lands, and an
        // upload abandoned before that must not touch the remote at all.
        if let Some(tail) = tail.as_ref() {
            wait_received(
                &mut tail.received.clone(),
                1.min(expected_size),
                cancelled,
                cancel_reason,
            )
            .await?;
        }
        let compat = crate::preferences::sftp_compat_mode(&self.data_dir);
        // Never in compat mode, which exists to keep requests from overlapping.
        // Otherwise: the commit needs the target's attributes anyway, and that
        // STAT does not depend on the create, so it rides the same round trip
        // instead of costing one of its own at commit time. A target that
        // appears or vanishes while the push runs is re-derived at commit time
        // from the speculative aside rename (see `commit_remote_file_probed`),
        // so a stale probe can never commit over unseen content.
        let (primary, target_probe) = match probe_target {
            Some(target) if !compat && tail.is_none() => {
                let guard = sftp.lock().await;
                let (created, attributes) = tokio::join!(
                    guard.create(push_target.to_string()),
                    guard.metadata(target.to_string())
                );
                (created.map_err(sftp_error)?, Some(attributes.ok()))
            }
            _ => (
                sftp.lock()
                    .await
                    .create(push_target.to_string())
                    .await
                    .map_err(sftp_error)?,
                None,
            ),
        };
        let mut lanes: Vec<(
            russh_sftp::client::fs::File,
            Option<super::leases::LanePermit>,
            Option<channel_ledger::ChannelOpenGuard>,
        )> = vec![(primary, None, None)];
        if !compat && expected_size >= PARALLEL_MIN_SIZE {
            let wanted = UPLOAD_LANES.min(expected_size.div_ceil(PARALLEL_SEGMENT) as usize);
            // Opened concurrently: each open is several RTTs (channel open,
            // subsystem request, INIT, file open), and doing them back to
            // back made mid-size files slower than the single-channel push.
            let openings: Vec<_> = (1..wanted)
                .map(|_| {
                    let this = self.clone();
                    let session_id = session_id.to_string();
                    let target = push_target.to_string();
                    tokio::spawn(async move {
                        let session = this.session(&session_id).await?;
                        // Each lane is one more channel on the transport. Take
                        // a permit first so concurrent transfers cannot use up
                        // the server's session allowance (see `lane_capacity`);
                        // none to spare just means one lane fewer.
                        let permit = session.transport_lease.try_take_lane();
                        let (extra, ledger) = Self::open_extra_sftp_on(&session).await?;
                        // The primary `create` already made the file, so extra
                        // lanes open it write-only: no truncate, no create race.
                        let file = extra
                            .open_with_flags(target, OpenFlags::WRITE)
                            .await
                            .map_err(sftp_error)?;
                        Ok::<_, String>((file, permit, Some(ledger)))
                    })
                })
                .collect();
            for opening in openings {
                match opening.await {
                    Ok(Ok(lane)) => lanes.push(lane),
                    Ok(Err(error)) => {
                        eprintln!("[sftp] upload {task_id} extra lane unavailable: {error}")
                    }
                    Err(join_error) => {
                        eprintln!("[sftp] upload {task_id} extra lane task failed: {join_error}")
                    }
                }
            }
        }
        eprintln!(
            "[sftp] upload {task_id} pushing over {} lane(s)",
            lanes.len()
        );

        let next_segment = Arc::new(AtomicU64::new(0));
        let failed = Arc::new(AtomicBool::new(false));
        let progress_throttle = Arc::new(Mutex::new(
            crate::progress_throttle::ProgressThrottle::default(),
        ));
        let mut workers = Vec::with_capacity(lanes.len());
        // A single lane finishes with one pipelined batch (FSYNC + FSTAT +
        // optional FSETSTAT) and an awaited CLOSE instead of flush + a separate
        // path STAT; see `finish_sole_lane`. Multi-lane pushes keep per-lane
        // flush and the path STAT below.
        let sole = lanes.len() == 1;
        let sole_permissions = target_probe
            .as_ref()
            .and_then(|attributes| attributes.as_ref())
            .and_then(preserved_target_permissions);
        let permissions_applied = sole && sole_permissions.is_some();
        for (target, permit, ledger) in lanes {
            let finish = sole.then(|| SoleFinish {
                expected_size,
                permissions: sole_permissions.clone(),
            });
            workers.push(tokio::spawn(push_lane(
                target,
                // Held until the lane ends: the channel stays open that long.
                permit,
                ledger,
                local_path.to_path_buf(),
                expected_size,
                next_segment.clone(),
                failed.clone(),
                cancelled.clone(),
                cancel_reason.clone(),
                transferred_bytes.clone(),
                progress_throttle.clone(),
                task_id.to_string(),
                session_id.to_string(),
                compression,
                emitter.clone(),
                tail.clone(),
                finish,
            )));
        }
        let mut outcome: Result<(), String> = Ok(());
        for worker in workers {
            let result = match worker.await {
                Ok(result) => result,
                Err(join_error) => Err(format!("SFTP upload lane failed: {join_error}")),
            };
            // Keep the first failure; later lanes usually just report the
            // abort that the first one triggered.
            if outcome.is_ok() {
                outcome = result;
            }
        }
        if outcome.is_ok() && !sole {
            // Every lane flushed, so the file must be complete. A size
            // mismatch means a server that dropped or reordered writes —
            // refuse to commit a truncated file over the user's target.
            let remote_size = sftp
                .lock()
                .await
                .metadata(push_target.to_string())
                .await
                .ok()
                .and_then(|attrs| attrs.size);
            if let Some(remote_size) = remote_size {
                if remote_size != expected_size {
                    outcome = Err(format!(
                        "SFTP upload size mismatch: expected {expected_size}, remote has {remote_size}"
                    ));
                }
            }
        }
        if outcome.is_err() {
            let _ = sftp.lock().await.remove_file(push_target.to_string()).await;
        }
        outcome.map(|()| {
            target_probe.map(|target| CommitProbe {
                target,
                permissions_applied,
            })
        })
    }
}

/// How a sole lane closes out the push (see [`finish_sole_lane`]).
#[derive(Clone)]
struct SoleFinish {
    expected_size: u64,
    /// Mode bits to carry over from the replaced target, applied through the
    /// open handle (FSETSTAT) so the commit needs no SETSTAT of its own.
    permissions: Option<russh_sftp::protocol::FileAttributes>,
}

/// Verdict on the remote size reported by FSTAT. A server that reports no size
/// (or failed the FSTAT) is tolerated exactly like the former path STAT
/// (`.ok().and_then(size)`); a size that differs is a dropped or reordered
/// write and must never be committed over the user's target.
fn check_remote_size(expected_size: u64, remote_size: Option<u64>) -> Result<(), String> {
    match remote_size {
        Some(remote_size) if remote_size != expected_size => Err(format!(
            "SFTP upload size mismatch: expected {expected_size}, remote has {remote_size}"
        )),
        _ => Ok(()),
    }
}

/// Finishes a push that used a single lane in two round trips instead of four.
///
/// Before: `flush` (drain write acks, then FSYNC: 2 RTT), then a path STAT for
/// the size check (1 RTT), then a fire-and-forget CLOSE. Now FSYNC, FSTAT and
/// the optional FSETSTAT go out together right behind the writes (1 RTT; the
/// server executes a channel's requests in order, so the FSTAT sees every
/// write), and the CLOSE is awaited (1 RTT) — which also drains and checks
/// every write acknowledgement and the CLOSE status itself, both of which the
/// old fire-and-forget close silently discarded.
///
/// Nothing is weakened: every write ack, the FSYNC (durability) and the size
/// are still checked before the caller may commit. The size comes from FSTAT
/// on the very handle that was written rather than from a path STAT, which is
/// at least as strong (it cannot be fooled by a path that was swapped).
async fn finish_sole_lane(
    mut target: russh_sftp::client::fs::File,
    finish: SoleFinish,
) -> Result<(), String> {
    let SoleFinish {
        expected_size,
        permissions,
    } = finish;
    let mode = permissions
        .as_ref()
        .and_then(|attributes| attributes.permissions)
        .unwrap_or_default();
    let (synced, stat, preset) = {
        let handle = &target;
        tokio::join!(handle.sync_all(), handle.metadata(), async {
            match permissions {
                Some(attributes) => handle.set_metadata(attributes).await,
                None => Ok(()),
            }
        })
    };
    // Drains every outstanding write ack (errors surface here) and awaits CLOSE.
    target
        .shutdown()
        .await
        .map_err(|error| format!("SFTP upload failed: {error}"))?;
    synced.map_err(|error| format!("SFTP upload flush failed: {error}"))?;
    preset.map_err(|error| {
        format!(
            "SFTP save failed while preserving permissions {}: {error}; original file left unchanged",
            format_permissions(mode),
        )
    })?;
    check_remote_size(
        expected_size,
        stat.ok().and_then(|attributes| attributes.size),
    )
}

/// One upload lane: claims 8 MiB segments of the spool until none are left,
/// writing each at its absolute offset through this lane's own channel.
#[allow(clippy::too_many_arguments)]
async fn push_lane(
    mut target: russh_sftp::client::fs::File,
    permit: Option<super::leases::LanePermit>,
    ledger: Option<channel_ledger::ChannelOpenGuard>,
    local_path: PathBuf,
    expected_size: u64,
    next_segment: Arc<AtomicU64>,
    failed: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
    cancel_reason: Arc<Mutex<Option<String>>>,
    transferred_bytes: Arc<AtomicU64>,
    progress_throttle: Arc<Mutex<crate::progress_throttle::ProgressThrottle>>,
    task_id: String,
    session_id: String,
    compression: CompressionMode,
    emitter: PluginEmitter,
    tail: Option<TailSource>,
    finish: Option<SoleFinish>,
) -> Result<(), String> {
    // Dropped when the lane returns, which is when its channel closes.
    let _permit = permit;
    let _ledger = ledger;
    let mut received = tail.as_ref().map(|tail| tail.received.clone());
    let result: Result<(), String> = async {
        let mut source = tokio::fs::File::open(&local_path)
            .await
            .map_err(|error| format!("Failed to open upload spool file: {error}"))?;
        let mut buffer = vec![0_u8; TRANSFER_CHUNK_SIZE];
        loop {
            let start = next_segment.fetch_add(1, Ordering::AcqRel) * PARALLEL_SEGMENT;
            if start >= expected_size {
                break;
            }
            let end = (start + PARALLEL_SEGMENT).min(expected_size);
            // Early push: the spool is still growing, so a segment is only
            // readable once its last byte has been written.
            if let Some(received) = received.as_mut() {
                wait_received(received, end, &cancelled, &cancel_reason).await?;
            }
            source
                .seek(SeekFrom::Start(start))
                .await
                .map_err(|error| format!("Failed to seek upload spool file: {error}"))?;
            target
                .seek(SeekFrom::Start(start))
                .await
                .map_err(|error| format!("SFTP upload seek failed: {error}"))?;
            let mut position = start;
            while position < end {
                if cancelled.load(Ordering::Acquire) {
                    let reason = cancel_reason
                        .lock()
                        .map(|reason| reason.clone())
                        .unwrap_or_default();
                    let error = upload_cancel_error(reason.as_deref());
                    eprintln!("[sftp] upload {task_id} aborted by cancel ({error})");
                    return Err(error);
                }
                if failed.load(Ordering::Acquire) {
                    return Err("SFTP upload aborted: another lane failed".to_string());
                }
                let length = (end - position).min(TRANSFER_CHUNK_SIZE as u64) as usize;
                source
                    .read_exact(&mut buffer[..length])
                    .await
                    .map_err(|error| format!("Failed to read upload spool file: {error}"))?;
                target
                    .write_all(&buffer[..length])
                    .await
                    .map_err(|error| format!("SFTP upload failed: {error}"))?;
                position += length as u64;
                let transferred =
                    transferred_bytes.fetch_add(length as u64, Ordering::AcqRel) + length as u64;
                // 进度事件时间窗节流（progress_throttle）：多车道共享同一个
                // 节流器；终值事件由调用方 completed 照常无条件发射。
                let emit = progress_throttle
                    .lock()
                    .map(|mut throttle| throttle.should_emit(transferred >= expected_size))
                    .unwrap_or(false);
                let loud = tail
                    .as_ref()
                    .is_none_or(|tail| tail.loud.load(Ordering::Acquire));
                if emit && loud {
                    emitter
                        .event(
                            "sftp/transfer/progress",
                            upload_progress_payload(
                                &task_id,
                                &session_id,
                                None,
                                transferred,
                                expected_size,
                                UploadPhase::Uploading,
                                "running",
                                compression,
                            ),
                        )
                        .map_err(plugin_error)?;
                }
            }
        }
        match finish {
            Some(finish) => finish_sole_lane(target, finish).await,
            None => target
                .flush()
                .await
                .map_err(|error| format!("SFTP upload flush failed: {error}")),
        }
    }
    .await;
    if result.is_err() {
        failed.store(true, Ordering::Release);
    }
    result
}

/// Early-push view of a spool that is still being written: the received-byte
/// watch the lanes wait on, plus the gate that keeps progress events quiet
/// until `finish` adopts the push (staging events carry progress until then).
#[derive(Clone)]
pub(super) struct TailSource {
    pub(super) received: tokio::sync::watch::Receiver<u64>,
    pub(super) loud: Arc<AtomicBool>,
}

/// Waits until at least `needed` spool bytes have landed. Cancel (flag set, or
/// the sender dropped before enough arrived — the upload was abandoned)
/// ends the wait with an error instead of blocking a lane forever.
async fn wait_received(
    received: &mut tokio::sync::watch::Receiver<u64>,
    needed: u64,
    cancelled: &AtomicBool,
    cancel_reason: &Mutex<Option<String>>,
) -> Result<(), String> {
    loop {
        if *received.borrow() >= needed {
            return Ok(());
        }
        if cancelled.load(Ordering::Acquire) {
            let reason = cancel_reason
                .lock()
                .map(|reason| reason.clone())
                .unwrap_or_default();
            return Err(upload_cancel_error(reason.as_deref()));
        }
        if received.changed().await.is_err() {
            // Sender gone: fine if the data is all there, otherwise the
            // upload was dropped mid-stream.
            return if *received.borrow() >= needed {
                Ok(())
            } else {
                Err(upload_cancel_error(None))
            };
        }
    }
}

/// Whether an upload may push while it is still being received. Every other
/// lane needs the complete spool before it can start (compression and lzpack
/// pre-pack it, sudo stages through a `mv`, latin-1 uses the raw client,
/// resume re-registers an existing prefix), so they keep the finish-time push.
/// Small files gain nothing from the extra moving parts.
pub(super) fn early_push_eligible(
    size: u64,
    compression: CompressionMode,
    sudo_lane: bool,
    lzpack_explicit: bool,
    wire_lane: bool,
    resumed: bool,
) -> bool {
    size >= PARALLEL_MIN_SIZE
        && compression == CompressionMode::None
        && !sudo_lane
        && !lzpack_explicit
        && !wire_lane
        && !resumed
}

impl SshRuntime {
    /// Starts the background push of a freshly registered upload. It parks
    /// until the first chunk arrives, then follows the spool as it grows.
    pub(super) fn spawn_early_push(
        self: &Arc<Self>,
        session_id: &str,
        remote_path: &str,
        task_id: &str,
        local_path: &Path,
        size: u64,
        emitter: &PluginEmitter,
    ) -> Result<EarlyPush, String> {
        // Same temp-name derivation `finish` uses, so its commit finds the file.
        let (temporary, _backup) = remote_transfer_paths(remote_path, task_id)?;
        let (received_tx, received_rx) = tokio::sync::watch::channel(0_u64);
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancel_reason = Arc::new(Mutex::new(None::<String>));
        let transferred = Arc::new(AtomicU64::new(0));
        let loud = Arc::new(AtomicBool::new(false));
        let failure = Arc::new(Mutex::new(None::<String>));
        let handle = {
            let this = self.clone();
            let session_id = session_id.to_string();
            let task_id = task_id.to_string();
            let local_path = local_path.to_path_buf();
            let emitter = emitter.clone();
            let cancelled = cancelled.clone();
            let cancel_reason = cancel_reason.clone();
            let transferred = transferred.clone();
            let failure = failure.clone();
            let tail = TailSource {
                received: received_rx,
                loud: loud.clone(),
            };
            tokio::spawn(async move {
                let result = async {
                    let sftp = this.sftp(&session_id).await?;
                    this.push_spool(
                        &sftp,
                        &session_id,
                        &task_id,
                        &local_path,
                        &temporary,
                        size,
                        CompressionMode::None,
                        &transferred,
                        &cancelled,
                        &cancel_reason,
                        &emitter,
                        Some(tail),
                        None,
                    )
                    .await
                    .map(|_| ())
                }
                .await;
                if let Err(error) = &result {
                    if let Ok(mut slot) = failure.lock() {
                        slot.get_or_insert_with(|| error.clone());
                    }
                }
                result
            })
        };
        Ok(EarlyPush::new(
            received_tx,
            cancelled,
            cancel_reason,
            transferred,
            loud,
            failure,
            handle,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BIG: u64 = PARALLEL_MIN_SIZE;

    fn eligible(
        size: u64,
        compression: CompressionMode,
        sudo: bool,
        lzpack: bool,
        wire_lane: bool,
        resumed: bool,
    ) -> bool {
        early_push_eligible(size, compression, sudo, lzpack, wire_lane, resumed)
    }

    #[test]
    fn early_push_only_for_plain_large_fresh_uploads() {
        assert!(eligible(
            BIG,
            CompressionMode::None,
            false,
            false,
            false,
            false
        ));
        // Below the parallel threshold the extra moving parts buy nothing.
        assert!(!eligible(
            BIG - 1,
            CompressionMode::None,
            false,
            false,
            false,
            false
        ));
        // Every lane that needs the complete spool keeps the finish-time push.
        assert!(!eligible(
            BIG,
            CompressionMode::Gzip,
            false,
            false,
            false,
            false
        ));
        assert!(!eligible(
            BIG,
            CompressionMode::None,
            true,
            false,
            false,
            false
        ));
        assert!(!eligible(
            BIG,
            CompressionMode::None,
            false,
            true,
            false,
            false
        ));
        assert!(!eligible(
            BIG,
            CompressionMode::None,
            false,
            false,
            true,
            false
        ));
        assert!(!eligible(
            BIG,
            CompressionMode::None,
            false,
            false,
            false,
            true
        ));
    }

    fn no_reason() -> Mutex<Option<String>> {
        Mutex::new(None)
    }

    #[tokio::test]
    async fn wait_received_returns_once_enough_bytes_landed() {
        let (tx, mut rx) = tokio::sync::watch::channel(0_u64);
        let cancelled = AtomicBool::new(false);
        let reason = no_reason();
        let waiter = wait_received(&mut rx, 100, &cancelled, &reason);
        tokio::pin!(waiter);
        // Not enough yet: still pending after a partial update.
        tx.send_replace(40);
        assert!(tokio::time::timeout(Duration::from_millis(20), &mut waiter)
            .await
            .is_err());
        tx.send_replace(100);
        assert!(waiter.await.is_ok());
    }

    #[tokio::test]
    async fn wait_received_is_immediate_when_already_covered() {
        let (_tx, mut rx) = tokio::sync::watch::channel(500_u64);
        let result = wait_received(&mut rx, 500, &AtomicBool::new(false), &no_reason()).await;
        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn wait_received_fails_when_the_sender_drops_short() {
        // The upload was abandoned (registry entry dropped) before the
        // segment arrived: the lane must exit, not block forever.
        let (tx, mut rx) = tokio::sync::watch::channel(10_u64);
        drop(tx);
        let result = wait_received(&mut rx, 100, &AtomicBool::new(false), &no_reason()).await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn wait_received_accepts_a_dropped_sender_when_data_is_complete() {
        // finish adopts the push and drops the sender with every byte in.
        let (tx, mut rx) = tokio::sync::watch::channel(100_u64);
        drop(tx);
        let result = wait_received(&mut rx, 100, &AtomicBool::new(false), &no_reason()).await;
        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn wait_received_reports_cancel_with_its_reason() {
        let (_tx, mut rx) = tokio::sync::watch::channel(0_u64);
        let cancelled = AtomicBool::new(true);
        let reason = Mutex::new(Some("user".to_string()));
        let result = wait_received(&mut rx, 100, &cancelled, &reason).await;
        assert_eq!(result, Err(upload_cancel_error(Some("user"))));
    }
}
