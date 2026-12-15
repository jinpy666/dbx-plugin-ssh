//! SSH channel ledger diagnostic log (`<plugin_data_dir>/channel-debug.log`).
//!
//! Field reports of "Failed to open channel" / MaxSessions exhaustion need to
//! answer one question after the fact: which channels are still counted for
//! this connection when the server starts refusing? This module keeps a
//! per-connection in-memory inventory of session channels (label, opened-at,
//! channel id), logs OPEN/CLOSE lines, and dumps the live set on a refusal
//! (remote channel-open failure or local lane-budget refusal).
//!
//! Privacy / robustness:
//! - Only label, timestamp, channel id, and counts are written. Payloads,
//!   command text, remote paths and server-supplied error descriptions are
//!   never logged; refusal reasons are static category tokens.
//! - Logging is best-effort: all IO errors are ignored so it can never block
//!   or fail an SSH operation.
//! - Hot paths only lock a small in-memory map and `try_send` a String on a
//!   bounded `std::sync::mpsc::sync_channel`; when the writer falls behind,
//!   excess lines are counted and dropped (surfaced as a `DROPPED count=…`
//!   line) instead of blocking or growing memory without bound. A dedicated
//!   writer thread does all file IO and 256 KiB rotation (`.1` retained).
//!   Every line is written directly (no userspace buffer), so there is nothing
//!   left to flush on normal process exit.
//!
//! 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）。

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(test)]
use std::sync::mpsc::Sender;
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use russh::client::{Handle, Msg};
use russh::{Channel, ChannelOpenFailure, Error as RusshError};

use super::SshClient;

pub(crate) const LOG_NAME: &str = "channel-debug.log";
pub(crate) const ROTATE_BYTES: u64 = 256 * 1024;
pub(super) const MAX_LABEL_CHARS: usize = 32;
/// Repeated refusals of the same (connection, label, reason) within this window
/// are coalesced, so a polling waiter (lane budget retry loop) cannot flood
/// the diagnostic file.
const REFUSAL_THROTTLE_MS: u64 = 5_000;
/// Bounded writer queue capacity: keeps memory bounded while leaving plenty of
/// room for bursty channel open/close traffic between writer wakeups.
const WRITER_QUEUE_CAPACITY: usize = 1024;

#[derive(Clone)]
struct LiveEntry {
    label: String,
    opened_at_ms: u64,
}

#[derive(Default)]
struct ConnectionState {
    live: BTreeMap<u32, LiveEntry>,
    lanes: usize,
}

/// Pure in-memory ledger half: per-connection live channels plus lane-budget
/// counters. Formatting lives here so unit tests can pin the line shape without
/// any filesystem or runtime.
#[derive(Default)]
pub(super) struct LiveState {
    connections: HashMap<usize, ConnectionState>,
}

impl LiveState {
    pub(super) fn open(&mut self, conn: usize, label: &str, id: u32, now: u64) -> String {
        let label = sanitize_label(label);
        let state = self.connections.entry(conn).or_default();
        state.live.insert(
            id,
            LiveEntry {
                label: label.clone(),
                opened_at_ms: now,
            },
        );
        format!(
            "OPEN id={id} label={label} t={now} live={}",
            state.live.len()
        )
    }

    pub(super) fn close(&mut self, conn: usize, id: u32, now: u64) -> String {
        let (label, live) = match self.connections.get_mut(&conn) {
            Some(state) => {
                let label = state
                    .live
                    .remove(&id)
                    .map(|entry| entry.label)
                    .unwrap_or_else(|| "unknown".to_string());
                let live = state.live.len();
                if live == 0 && state.lanes == 0 {
                    self.connections.remove(&conn);
                }
                (label, live)
            }
            None => ("unknown".to_string(), 0),
        };
        format!("CLOSE id={id} label={label} t={now} live={live}")
    }

    pub(super) fn refused(&mut self, conn: usize, label: &str, reason: &str, now: u64) -> String {
        let label = sanitize_label(label);
        let reason = sanitize_label(reason);
        let (live, lanes, dump) = match self.connections.get(&conn) {
            Some(state) => {
                let dump = state
                    .live
                    .iter()
                    .map(|(id, entry)| {
                        format!(
                            "{id}:{}:{}s",
                            entry.label,
                            now.saturating_sub(entry.opened_at_ms) / 1000
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(" ");
                (state.live.len(), state.lanes, dump)
            }
            None => (0, 0, String::new()),
        };
        format!("REFUSED label={label} reason={reason} t={now} live={live} lanes={lanes} [{dump}]")
    }

    pub(super) fn lane_acquired(&mut self, conn: usize) {
        let state = self.connections.entry(conn).or_default();
        state.lanes = state.lanes.saturating_add(1);
    }

    pub(super) fn lane_released(&mut self, conn: usize) {
        if let Some(state) = self.connections.get_mut(&conn) {
            state.lanes = state.lanes.saturating_sub(1);
            if state.live.is_empty() && state.lanes == 0 {
                self.connections.remove(&conn);
            }
        }
    }

    #[cfg(test)]
    pub(super) fn live_count(&self, conn: usize) -> usize {
        self.connections
            .get(&conn)
            .map(|state| state.live.len())
            .unwrap_or(0)
    }
}

/// Sanitizes a label/reason into a single token for one line: only
/// `[A-Za-z0-9/_.-]` survives, everything else becomes `_`, capped at
/// [`MAX_LABEL_CHARS`] characters. All call sites pass static labels, so this
/// is defense-in-depth against accidental payload/path/newline injection.
pub(super) fn sanitize_label(label: &str) -> String {
    let mut out = String::new();
    for ch in label.chars().take(MAX_LABEL_CHARS) {
        if ch.is_ascii_alphanumeric() || matches!(ch, '/' | '_' | '-' | '.') {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "unknown".to_string()
    } else {
        out
    }
}

/// Maps a russh channel-open error to a static category. Never echoes the
/// server-supplied reason text (`ChannelOpenFailure::Other { reason }`).
pub(crate) fn refusal_reason(error: &RusshError) -> &'static str {
    match error {
        RusshError::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
        | RusshError::ChannelOpenFailure(ChannelOpenFailure::ResourceShortage) => "max-sessions",
        RusshError::ChannelOpenFailure(_) => "channel-refused",
        _ => "open-failed",
    }
}

pub(super) fn rotated_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".1");
    PathBuf::from(name)
}

pub(super) enum WriterMsg {
    Line(String),
    #[cfg(test)]
    Flush(Sender<()>),
}

fn open_log_file(path: &Path) -> Option<File> {
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(path)
    };
    #[cfg(not(unix))]
    let file = OpenOptions::new().create(true).append(true).open(path);
    file.ok()
}

/// Append-only writer with one retained rotated generation. All failures are
/// deliberately swallowed: a broken/read-only data dir disables logging, it
/// must never affect channel opens.
pub(super) struct LogWriter {
    path: PathBuf,
    limit: u64,
    file: Option<File>,
}

impl LogWriter {
    pub(super) fn with_limit(path: PathBuf, limit: u64) -> Self {
        let mut writer = Self {
            path,
            limit,
            file: None,
        };
        writer.open();
        writer
    }

    fn open(&mut self) {
        self.file = open_log_file(&self.path);
    }

    pub(super) fn write_line(&mut self, line: &str) -> std::io::Result<()> {
        if let Ok(meta) = fs::metadata(&self.path) {
            if meta.len() >= self.limit {
                // Close our handle before rotating (Windows cannot rename an
                // open file); failures are ignored and writing continues on
                // the reopened active path.
                self.file = None;
                let rotated = rotated_path(&self.path);
                let _ = fs::remove_file(&rotated);
                let _ = fs::rename(&self.path, &rotated);
                self.open();
            }
        }
        if self.file.is_none() {
            self.open();
        }
        let Some(file) = self.file.as_mut() else {
            return Ok(());
        };
        let mut line = line.to_string();
        line.push('\n');
        file.write_all(line.as_bytes())?;
        file.flush()
    }

    #[cfg(test)]
    fn flush(&mut self) -> std::io::Result<()> {
        match self.file.as_mut() {
            Some(file) => file.flush(),
            None => Ok(()),
        }
    }
}

pub(super) fn writer_loop(path: PathBuf, rx: Receiver<WriterMsg>, dropped: Arc<AtomicU64>) {
    let mut writer = LogWriter::with_limit(path, ROTATE_BYTES);
    let _ = writer.write_line(&format!(
        "START version={} t={}",
        env!("CARGO_PKG_VERSION"),
        now_ms()
    ));
    let flush_dropped = |writer: &mut LogWriter| {
        let count = dropped.swap(0, Ordering::Relaxed);
        if count > 0 {
            let _ = writer.write_line(&format!("DROPPED count={count} t={}", now_ms()));
        }
    };
    for message in rx {
        flush_dropped(&mut writer);
        match message {
            WriterMsg::Line(line) => {
                let _ = writer.write_line(&line);
            }
            #[cfg(test)]
            WriterMsg::Flush(done) => {
                let _ = writer.flush();
                let _ = done.send(());
            }
        }
    }
    flush_dropped(&mut writer);
}

/// Non-blocking enqueue on the bounded writer channel; counts and drops excess
/// lines when full so hot paths never wait on file IO and memory stays bounded.
pub(super) fn enqueue_line(
    sink: &SyncSender<WriterMsg>,
    line: String,
    dropped: &AtomicU64,
) -> bool {
    match sink.try_send(WriterMsg::Line(line)) {
        Ok(()) => true,
        Err(TrySendError::Full(_)) => {
            dropped.fetch_add(1, Ordering::Relaxed);
            false
        }
        Err(TrySendError::Disconnected(_)) => false,
    }
}

struct WriterSink {
    tx: SyncSender<WriterMsg>,
    dropped: Arc<AtomicU64>,
}

impl WriterSink {
    fn enqueue(&self, line: String) {
        let _ = enqueue_line(&self.tx, line, &self.dropped);
    }
}

struct RuntimeState {
    live: LiveState,
    sink: Option<WriterSink>,
    path: Option<PathBuf>,
    last_refusal: HashMap<(usize, &'static str, &'static str), u64>,
}

fn runtime() -> &'static Mutex<RuntimeState> {
    static RUNTIME: OnceLock<Mutex<RuntimeState>> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        Mutex::new(RuntimeState {
            live: LiveState::default(),
            sink: None,
            path: None,
            last_refusal: HashMap::new(),
        })
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn update_state(build: impl FnOnce(&mut LiveState, u64) -> Option<String>) {
    let mut state = runtime()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let now = now_ms();
    let line = build(&mut state.live, now);
    if let (Some(line), Some(sink)) = (line, state.sink.as_ref()) {
        sink.enqueue(line);
    }
}

/// Initializes the process-wide ledger writer under `data_dir`. Repeated calls
/// with the same directory are no-ops; a different directory replaces the
/// writer (used by tests/isolated runtimes). Failure to start the writer
/// thread disables file logging without affecting callers.
pub(crate) fn init(data_dir: &Path) {
    let path = data_dir.join(LOG_NAME);
    let mut state = runtime()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    if state.path.as_deref() == Some(path.as_path()) {
        return;
    }
    // Create the file synchronously at startup so callers/tests inspecting the
    // data directory right after `SshRuntime::new` see a stable file set; the
    // writer thread only appends and rotates it afterwards.
    let _ = open_log_file(&path);
    let dropped = Arc::new(AtomicU64::new(0));
    let (tx, rx) = mpsc::sync_channel::<WriterMsg>(WRITER_QUEUE_CAPACITY);
    let writer_path = path.clone();
    let writer_dropped = Arc::clone(&dropped);
    let spawned = std::thread::Builder::new()
        .name("channel-ledger-writer".to_string())
        .spawn(move || writer_loop(writer_path, rx, writer_dropped))
        .is_ok();
    state.sink = spawned.then_some(WriterSink { tx, dropped });
    state.path = Some(path);
}

/// Stable per-transport key used to partition the per-connection ledgers; the
/// address is internal only and never written to the log.
pub(crate) fn connection_key(handle: &Handle<SshClient>) -> usize {
    handle as *const Handle<SshClient> as usize
}

fn opened_key(key: usize, label: &'static str, id: u32) {
    update_state(|state, now| Some(state.open(key, label, id, now)));
}

fn closed_key(key: usize, id: u32) {
    update_state(|state, now| Some(state.close(key, id, now)));
}

pub(crate) fn refused(handle: &Handle<SshClient>, label: &'static str, reason: &'static str) {
    refused_key(connection_key(handle), label, reason);
}

pub(super) fn should_log_refusal(
    map: &mut HashMap<(usize, &'static str, &'static str), u64>,
    key: (usize, &'static str, &'static str),
    now: u64,
) -> bool {
    map.retain(|_, last| now.saturating_sub(*last) < REFUSAL_THROTTLE_MS);
    if let Some(last) = map.get(&key) {
        if now.saturating_sub(*last) < REFUSAL_THROTTLE_MS {
            return false;
        }
    }
    map.insert(key, now);
    true
}

pub(crate) fn refused_key(key: usize, label: &'static str, reason: &'static str) {
    let now = now_ms();
    let mut state = runtime()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    if !should_log_refusal(&mut state.last_refusal, (key, label, reason), now) {
        return;
    }
    let line = state.live.refused(key, label, reason, now);
    if let Some(sink) = state.sink.as_ref() {
        sink.enqueue(line);
    }
}

pub(crate) fn lane_acquired_key(key: usize) {
    update_state(|state, _now| {
        state.lane_acquired(key);
        None
    });
}

pub(crate) fn lane_released_key(key: usize) {
    update_state(|state, _now| {
        state.lane_released(key);
        None
    });
}

/// RAII close record for a tracked channel: logs CLOSE when the guard drops,
/// covering every return/break/cancel path of the owner (including early
/// failures after the channel was opened).
#[derive(Debug)]
pub(crate) struct ChannelOpenGuard {
    key: usize,
    id: u32,
}

impl ChannelOpenGuard {
    /// Logs OPEN for a channel the caller opened directly (`channel_open_session`
    /// or `channel_open_direct_tcpip`) and returns its close guard.
    pub(crate) fn track(handle: &Handle<SshClient>, label: &'static str, id: u32) -> Self {
        let key = connection_key(handle);
        opened_key(key, label, id);
        Self { key, id }
    }
}

impl Drop for ChannelOpenGuard {
    fn drop(&mut self) {
        closed_key(self.key, self.id);
    }
}

/// Test-only inspection of one connection's live inventory (channel id, label).
#[cfg(test)]
pub(super) fn snapshot(handle: &Handle<SshClient>) -> Vec<(u32, String)> {
    let key = connection_key(handle);
    let state = runtime()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    state
        .live
        .connections
        .get(&key)
        .map(|connection| {
            connection
                .live
                .iter()
                .map(|(id, entry)| (*id, entry.label.clone()))
                .collect()
        })
        .unwrap_or_default()
}

/// Opens a session channel and records it in the ledger. On failure dumps the
/// connection's live inventory under a static refusal reason.
pub(crate) async fn open_session_guarded(
    handle: &Handle<SshClient>,
    label: &'static str,
) -> Result<(Channel<Msg>, ChannelOpenGuard), RusshError> {
    match handle.channel_open_session().await {
        Ok(channel) => {
            let guard = ChannelOpenGuard::track(handle, label, channel.id().number());
            Ok((channel, guard))
        }
        Err(error) => {
            refused(handle, label, refusal_reason(&error));
            Err(error)
        }
    }
}

/// Same ledger contract for forwarded `direct-tcpip` channels (port mapping).
pub(crate) async fn open_direct_tcpip_guarded(
    handle: &Handle<SshClient>,
    label: &'static str,
    host: String,
    port: u32,
    originator_host: String,
    originator_port: u32,
) -> Result<(russh::ChannelStream<Msg>, ChannelOpenGuard), RusshError> {
    match handle
        .channel_open_direct_tcpip(host, port, originator_host, originator_port)
        .await
    {
        Ok(channel) => {
            let guard = ChannelOpenGuard::track(handle, label, channel.id().number());
            Ok((channel.into_stream(), guard))
        }
        Err(error) => {
            refused(handle, label, refusal_reason(&error));
            Err(error)
        }
    }
}
