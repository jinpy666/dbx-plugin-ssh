//! Parallel folder download (autonomous trees on the plain pipeline).
//!
//! The serial tree pump (`tree_chunk.rs`) handles one file at a time and, per
//! chunk (TRANSFER_CHUNK_SIZE), re-opens the remote file and waits for each reply: three
//! round trips per chunk and no overlap between files. Folder downloads were
//! therefore bounded by `chunk / (3 x RTT)` (2.3 MB/s at 50 ms) for big files
//! and by `2-3 x RTT` per file for small ones.
//!
//! Here the sidecar owns the whole tree. It opens up to [`TREE_LANES`] extra
//! SFTP channels (each a concurrent raw client, so no shared session lock) and
//! runs [`TREE_TASKS_PER_LANE`] file workers per channel. A worker opens the
//! remote file, keeps a window of READs in flight, writes the pieces to the
//! `.part` sink in order and closes the handle without waiting. Files of
//! [`STRIPE_MIN_SIZE`] and up are read striped across every channel.
//!
//! Falls back to the serial pump (which stays the reference implementation)
//! when no lane permit or channel is available, for rate-limited downloads,
//! the latin-1 raw-name lane, and staged (compressed) trees.
use super::download_lanes::open_sftp_lane;
use super::download_stripe::{in_flight_depth, LANE_WINDOW};
use super::tree_fs::open_tree_sink;
use super::*;
use russh_sftp::client::RawSftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use tokio::task::{JoinHandle, JoinSet};

/// Extra SFTP channels a folder download may hold (lane permits permitting).
const TREE_LANES: usize = 4;
/// Files in flight per channel. Small files are round-trip bound (open, read,
/// and an unawaited close), so overlapping them is what restores throughput.
const TREE_TASKS_PER_LANE: usize = 4;
/// From this size up a file is read striped across all channels (below it the
/// extra opens would cost more than they save).
const STRIPE_MIN_SIZE: u64 = 8 * 1024 * 1024;
/// How often the supervisor checks pause/cancel and emits progress.
const SUPERVISOR_TICK: Duration = Duration::from_millis(150);

/// Outcome of [`SshRuntime::run_parallel_tree`] for the autonomous driver.
pub(super) enum ParallelTree {
    /// Preconditions not met: drive the tree with the serial pump instead.
    NotApplicable,
    /// The tree was transferred; the caller runs the usual completion.
    Completed,
    /// Cancelled, or already failed and reported: nothing left to do.
    Handled,
}

/// Channels a file of `size` bytes is read across.
pub(super) fn stripe_width(size: u64, lanes: usize) -> usize {
    if size >= STRIPE_MIN_SIZE {
        lanes.max(1)
    } else {
        1
    }
}

/// Requests a file keeps in flight: the single-lane depth per channel it
/// stripes over, bounded so the unconsumed window stays within
/// [`LANE_WINDOW`].
pub(super) fn read_depth(piece: u64, stripe: usize) -> usize {
    let piece = piece.max(1);
    let wanted = in_flight_depth(piece).saturating_mul(stripe.max(1));
    wanted.min((LANE_WINDOW / piece).max(1) as usize).max(1)
}

/// Requested `(offset, len)` of the piece starting at `offset`.
pub(super) fn next_piece(size: u64, offset: u64, piece: u64) -> Option<(u64, usize)> {
    if offset >= size {
        return None;
    }
    Some((offset, (size - offset).min(piece.max(1)) as usize))
}

enum FileError {
    /// Recorded in the failure summary; the walk continues.
    Failed(String),
    /// The channel itself is gone: abort the batch.
    Fatal(String),
}

struct TreeRun {
    runtime: Arc<SshRuntime>,
    lanes: Vec<Arc<RawSftpSession>>,
    _lane_ledgers: Vec<channel_ledger::ChannelOpenGuard>,
    piece: u64,
    root_local: PathBuf,
    files: std::sync::Mutex<VecDeque<sftp_tree::TreeFile>>,
    done_bytes: AtomicU64,
    files_done: AtomicU64,
    failures: std::sync::Mutex<Vec<Value>>,
    current: std::sync::Mutex<Option<String>>,
    fatal: std::sync::Mutex<Option<String>>,
    stop: AtomicBool,
    paused: AtomicBool,
}

type ReadTask = JoinHandle<Result<russh_sftp::protocol::Data, russh_sftp::client::error::Error>>;

impl TreeRun {
    fn flag_stop(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }

    async fn worker(self: Arc<Self>, home: usize) {
        loop {
            while self.paused.load(Ordering::Acquire) && !self.flag_stop() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            if self.flag_stop() {
                return;
            }
            let Some(file) = self.files.lock().ok().and_then(|mut q| q.pop_front()) else {
                return;
            };
            if let Ok(mut current) = self.current.lock() {
                *current = Some(file.relative.clone());
            }
            match self.transfer_file(&file, home).await {
                Ok(()) => {
                    self.files_done.fetch_add(1, Ordering::AcqRel);
                }
                Err(FileError::Failed(error)) => {
                    if let Ok(mut failures) = self.failures.lock() {
                        failures.push(json!({ "path": file.relative, "error": error }));
                    }
                }
                Err(FileError::Fatal(error)) => {
                    if let Ok(mut failures) = self.failures.lock() {
                        failures.push(json!({ "path": file.relative, "error": error }));
                    }
                    if let Ok(mut fatal) = self.fatal.lock() {
                        fatal.get_or_insert(error);
                    }
                    self.stop.store(true, Ordering::Release);
                    return;
                }
            }
        }
    }

    async fn transfer_file(
        &self,
        file: &sftp_tree::TreeFile,
        home: usize,
    ) -> Result<(), FileError> {
        let sink = open_tree_sink(&self.root_local, &file.relative)
            .await
            .map_err(FileError::Failed)?;
        let outcome = if file.size == 0 {
            Ok(())
        } else {
            self.stream_file(&sink, file, home).await
        };
        if let Err(error) = outcome {
            let _ = std::fs::remove_file(&sink.part_path);
            return Err(error);
        }
        let name = file.relative.rsplit('/').next().unwrap_or(&file.relative);
        if let Err(error) = self.runtime.finalize_download_sink(&sink, name).await {
            let _ = std::fs::remove_file(&sink.part_path);
            return Err(FileError::Failed(error));
        }
        Ok(())
    }

    fn classify(error: &russh_sftp::client::error::Error) -> FileError {
        if matches!(
            error,
            russh_sftp::client::error::Error::Status(status) if status.status_code == StatusCode::Eof
        ) {
            return FileError::Failed("file shrank below the scanned size".to_string());
        }
        let message = sftp_error(error);
        if is_channel_level_sftp_error(&message) {
            FileError::Fatal(format!(
                "SFTP channel died during folder download; reconnect and retry the remaining files ({message})"
            ))
        } else {
            FileError::Failed(message)
        }
    }

    async fn stream_file(
        &self,
        sink: &DownloadSink,
        file: &sftp_tree::TreeFile,
        home: usize,
    ) -> Result<(), FileError> {
        let stripe = stripe_width(file.size, self.lanes.len());
        let lane_ids: Vec<usize> = (0..stripe).map(|i| (home + i) % self.lanes.len()).collect();
        let mut opens = Vec::with_capacity(stripe);
        for lane in &lane_ids {
            let raw = self.lanes[*lane].clone();
            let path = file.remote_path.clone();
            opens.push(tokio::spawn(async move {
                raw.open(path, OpenFlags::READ, FileAttributes::empty())
                    .await
                    .map(|handle| handle.handle)
            }));
        }
        let mut handles: Vec<String> = Vec::with_capacity(stripe);
        let mut open_error = None;
        for open in opens {
            match open.await {
                Ok(Ok(handle)) => handles.push(handle),
                Ok(Err(error)) => open_error = open_error.or(Some(Self::classify(&error))),
                Err(error) => {
                    open_error = open_error.or(Some(FileError::Failed(error.to_string())))
                }
            }
        }
        let result = match open_error {
            Some(error) => Err(error),
            None => self.pump_file(sink, file, &lane_ids, &handles).await,
        };
        // Close without waiting: a reply is not needed and each round trip
        // saved here is paid by every file.
        for (lane, handle) in lane_ids.iter().zip(handles) {
            let raw = self.lanes[*lane].clone();
            tokio::spawn(async move {
                let _ = raw.close(handle).await;
            });
        }
        result
    }

    async fn pump_file(
        &self,
        sink: &DownloadSink,
        file: &sftp_tree::TreeFile,
        lane_ids: &[usize],
        handles: &[String],
    ) -> Result<(), FileError> {
        let stripe = lane_ids.len();
        let depth = read_depth(self.piece, stripe);
        let mut queue: VecDeque<(u64, usize, usize, ReadTask)> = VecDeque::new();
        let mut next_offset = 0_u64;
        let mut index = 0_usize;
        let outcome = async {
            loop {
                while queue.len() < depth {
                    let Some((offset, len)) = next_piece(file.size, next_offset, self.piece) else {
                        break;
                    };
                    let slot = index % stripe;
                    index += 1;
                    next_offset = offset + len as u64;
                    let raw = self.lanes[lane_ids[slot]].clone();
                    let handle = handles[slot].clone();
                    queue.push_back((
                        offset,
                        len,
                        slot,
                        tokio::spawn(async move { raw.read(handle, offset, len as u32).await }),
                    ));
                }
                let Some((offset, len, slot, task)) = queue.pop_front() else {
                    return Ok(());
                };
                if self.flag_stop() {
                    return Err(FileError::Failed("cancelled".to_string()));
                }
                let mut data = match task.await {
                    Ok(Ok(data)) => data.data,
                    Ok(Err(error)) => return Err(Self::classify(&error)),
                    Err(error) => return Err(FileError::Failed(error.to_string())),
                };
                // A server may answer with less than asked: top the piece up
                // before the next one is written so the file stays contiguous.
                while data.len() < len {
                    let raw = self.lanes[lane_ids[slot]].clone();
                    let more = raw
                        .read(
                            handles[slot].clone(),
                            offset + data.len() as u64,
                            (len - data.len()) as u32,
                        )
                        .await
                        .map_err(|error| Self::classify(&error))?;
                    if more.data.is_empty() {
                        return Err(FileError::Failed(
                            "file shrank below the scanned size".to_string(),
                        ));
                    }
                    data.extend_from_slice(&more.data);
                }
                data.truncate(len);
                sink.file
                    .lock()
                    .await
                    .write_all(&data)
                    .await
                    .map_err(|error| {
                        FileError::Failed(format!("Failed to write local download file: {error}"))
                    })?;
                self.done_bytes.fetch_add(len as u64, Ordering::AcqRel);
                while self.paused.load(Ordering::Acquire) && !self.flag_stop() {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
        .await;
        for (_, _, _, task) in queue {
            task.abort();
        }
        outcome
    }
}

impl SshRuntime {
    /// Runs an autonomous plain folder download over parallel SFTP channels.
    /// See the module docs; `NotApplicable` leaves the task untouched.
    pub(super) async fn run_parallel_tree(
        self: &Arc<Self>,
        task_id: &str,
        emitter: &PluginEmitter,
    ) -> ParallelTree {
        let Some(download) = self
            .downloads
            .lock()
            .ok()
            .and_then(|downloads| downloads.get(task_id).cloned())
        else {
            return ParallelTree::Handled;
        };
        let Some(tree) = download.tree.as_ref() else {
            return ParallelTree::NotApplicable;
        };
        let staged = download.compression == CompressionMode::Gzip && !download.serving_plain;
        if !download.autonomous
            || tree.wire_lane
            || staged
            || download.throttle.enabled()
            || tree.current.is_some()
            || tree.files.is_empty()
        {
            return ParallelTree::NotApplicable;
        }
        let Ok(session) = self.session(&download.session_id).await else {
            return ParallelTree::NotApplicable;
        };
        // One lane is one more channel on the transport: take what the lane
        // budget allows (other transfers and exec channels keep their share).
        let mut permits = Vec::new();
        while permits.len() < TREE_LANES {
            match session.transport_lease.try_take_lane() {
                Some(permit) => permits.push(permit),
                None => break,
            }
        }
        if permits.is_empty() {
            return ParallelTree::NotApplicable;
        }
        let mut opening = JoinSet::new();
        for _ in 0..permits.len() {
            let session = session.clone();
            opening.spawn(async move { open_sftp_lane(&session).await });
        }
        let mut lanes = Vec::new();
        let mut _lane_ledgers = Vec::new();
        let mut piece = u64::MAX;
        while let Some(joined) = opening.join_next().await {
            match joined {
                Ok(Ok((raw, max_piece, ledger))) => {
                    piece = piece.min(max_piece);
                    lanes.push(raw);
                    _lane_ledgers.push(ledger);
                }
                Ok(Err(error)) => eprintln!("[sftp] tree lane could not open: {error}"),
                Err(error) => eprintln!("[sftp] tree lane task failed: {error}"),
            }
        }
        if lanes.is_empty() {
            return ParallelTree::NotApplicable;
        }
        let queue = {
            let Ok(mut downloads) = self.downloads.lock() else {
                return ParallelTree::Handled;
            };
            let Some(current) = downloads.get_mut(task_id) else {
                return ParallelTree::Handled;
            };
            match current.tree.as_mut() {
                Some(tree) => std::mem::take(&mut tree.files),
                None => return ParallelTree::NotApplicable,
            }
        };
        eprintln!(
            "[sftp] folder download {task_id}: {} file(s) over {} lane(s)",
            queue.len(),
            lanes.len()
        );
        let run = Arc::new(TreeRun {
            runtime: self.clone(),
            lanes,
            _lane_ledgers,
            piece,
            root_local: tree.root_local.clone(),
            files: std::sync::Mutex::new(queue),
            done_bytes: AtomicU64::new(0),
            files_done: AtomicU64::new(0),
            failures: std::sync::Mutex::new(Vec::new()),
            current: std::sync::Mutex::new(None),
            fatal: std::sync::Mutex::new(None),
            stop: AtomicBool::new(false),
            paused: AtomicBool::new(false),
        });
        let mut workers = JoinSet::new();
        for home in 0..run.lanes.len() {
            for _ in 0..TREE_TASKS_PER_LANE {
                workers.spawn(run.clone().worker(home));
            }
        }
        let mut cancelled = false;
        loop {
            tokio::select! {
                joined = workers.join_next() => {
                    if joined.is_none() {
                        break;
                    }
                }
                _ = tokio::time::sleep(SUPERVISOR_TICK) => {
                    match self.autonomous_gate(task_id) {
                        None => {
                            cancelled = true;
                            run.stop.store(true, Ordering::Release);
                        }
                        Some((_, paused)) => run.paused.store(paused, Ordering::Release),
                    }
                    if !cancelled {
                        self.emit_tree_progress(task_id, &download, &run, emitter, false);
                    }
                }
            }
        }
        drop(permits);
        if cancelled {
            // The cancel path already removes the root; a worker that was
            // mid-file may have recreated entries after it.
            let _ = std::fs::remove_dir_all(&run.root_local);
            return ParallelTree::Handled;
        }
        let done_bytes = run.done_bytes.load(Ordering::Acquire);
        let failures = run
            .failures
            .lock()
            .map(|failures| failures.clone())
            .unwrap_or_default();
        {
            let Ok(mut downloads) = self.downloads.lock() else {
                return ParallelTree::Handled;
            };
            let Some(current) = downloads.get_mut(task_id) else {
                return ParallelTree::Handled;
            };
            current.next_offset = done_bytes;
            if let Some(tree) = current.tree.as_mut() {
                tree.files_done = run.files_done.load(Ordering::Acquire);
                tree.failures = failures;
                tree.current = None;
                tree.current_offset = 0;
                tree.sink = None;
            }
        }
        if let Some(error) = run.fatal.lock().ok().and_then(|fatal| fatal.clone()) {
            self.fail_autonomous_download(task_id, &error, emitter)
                .await;
            return ParallelTree::Handled;
        }
        self.emit_tree_progress(task_id, &download, &run, emitter, true);
        ParallelTree::Completed
    }

    fn emit_tree_progress(
        &self,
        task_id: &str,
        download: &DownloadState,
        run: &TreeRun,
        emitter: &PluginEmitter,
        force: bool,
    ) {
        let transferred = run.done_bytes.load(Ordering::Acquire);
        let emit = {
            let Ok(mut downloads) = self.downloads.lock() else {
                return;
            };
            let Some(current) = downloads.get_mut(task_id) else {
                return;
            };
            current.next_offset = transferred;
            current
                .progress_throttle
                .should_emit(force || (download.size > 0 && transferred >= download.size))
        };
        if !emit {
            return;
        }
        let files_done = run.files_done.load(Ordering::Acquire);
        let current_file = run.current.lock().ok().and_then(|current| current.clone());
        let file_count = download
            .tree
            .as_ref()
            .map(|tree| tree.file_count)
            .unwrap_or(0);
        let _ = emitter.event(
            "sftp/transfer/progress",
            json!({ "taskId": task_id, "sessionId": download.session_id, "direction": "download", "transferred": transferred, "size": download.size, "status": "running", "fileCount": file_count, "fileIndex": (files_done + 1).min(file_count), "currentFile": current_file }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_files_stay_on_one_lane_and_big_ones_stripe() {
        assert_eq!(stripe_width(0, 4), 1);
        assert_eq!(stripe_width(STRIPE_MIN_SIZE - 1, 4), 1);
        assert_eq!(stripe_width(STRIPE_MIN_SIZE, 4), 4);
        assert_eq!(stripe_width(STRIPE_MIN_SIZE, 1), 1);
        assert_eq!(stripe_width(STRIPE_MIN_SIZE, 0), 1);
    }

    #[test]
    fn read_depth_scales_with_stripe_but_stays_inside_the_window() {
        for piece in [1_u64, 4096, 32 * 1024, 255 * 1024] {
            for stripe in 1..=4 {
                let depth = read_depth(piece, stripe) as u64;
                assert!(depth >= 1);
                assert!(
                    depth == 1 || depth * piece <= LANE_WINDOW,
                    "piece={piece} stripe={stripe} depth={depth}"
                );
            }
        }
        assert!(read_depth(255 * 1024, 4) > read_depth(255 * 1024, 1));
    }

    #[test]
    fn pieces_cover_the_file_exactly_once() {
        for (size, piece) in [
            (1_u64, 32_u64),
            (100, 32),
            (96, 32),
            (1_000_003, 255 * 1024),
        ] {
            let mut offset = 0;
            let mut covered = 0_u64;
            while let Some((start, len)) = next_piece(size, offset, piece) {
                assert_eq!(start, offset);
                assert!(len as u64 <= piece && len > 0);
                covered += len as u64;
                offset = start + len as u64;
            }
            assert_eq!(covered, size);
        }
        assert!(next_piece(0, 0, 32).is_none());
        assert!(next_piece(10, 10, 32).is_none());
    }
}
