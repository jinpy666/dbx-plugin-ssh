//! Shared high-level SFTP client.
//!
//! Every method of `russh_sftp::client::SftpSession` takes `&self` and the
//! library multiplexes requests by id, so the old `Arc<Mutex<SftpSession>>`
//! only served to make unrelated operations wait for each other's round
//! trips: with a 50 ms RTT, N concurrent small-file uploads (each does create,
//! stat and rename under the guard) and a directory listing queued behind one
//! another at ~1 round trip per guard acquisition. `SharedSftp` hands out
//! `&SftpSession` without exclusion.
//!
//! Legacy-server compatibility mode (`sftp_compat_mode`) exists for servers
//! that cannot cope with pipelined requests; there the gate is kept and
//! `lock()` serialises exactly like the mutex did.
use russh_sftp::client::SftpSession;
use std::ops::Deref;
use tokio::sync::{Mutex as AsyncMutex, MutexGuard};

pub struct SharedSftp {
    session: SftpSession,
    gate: Option<AsyncMutex<()>>,
}

pub struct SftpGuard<'a> {
    session: &'a SftpSession,
    _gate: Option<MutexGuard<'a, ()>>,
}

impl SharedSftp {
    /// `serialize` keeps the legacy one-operation-at-a-time behaviour.
    pub fn new(session: SftpSession, serialize: bool) -> Self {
        Self {
            session,
            gate: serialize.then(|| AsyncMutex::new(())),
        }
    }

    pub async fn lock(&self) -> SftpGuard<'_> {
        let gate = match self.gate.as_ref() {
            Some(gate) => Some(gate.lock().await),
            None => None,
        };
        SftpGuard {
            session: &self.session,
            _gate: gate,
        }
    }
}

impl Deref for SftpGuard<'_> {
    type Target = SftpSession;

    fn deref(&self) -> &SftpSession {
        self.session
    }
}
