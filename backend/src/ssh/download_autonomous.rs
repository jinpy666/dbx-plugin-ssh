use super::*;

/// How often the driver re-checks pause, cancellation and (for compressed
/// tasks) prep readiness. Short enough that the pause button feels immediate.
const AUTONOMOUS_TICK: Duration = Duration::from_millis(150);

impl SshRuntime {
    /// Starts the sidecar-owned chunk loop of a download (`autonomous: true`
    /// on the start RPC). The workbench used to drive `sftp/download/next`
    /// once per chunk (TRANSFER_CHUNK_SIZE) even when the sidecar was already writing the
    /// bytes to the user's disk: every byte made a useless trip through the
    /// plugin bridge and back, each chunk cost a round trip, and a slow link
    /// could trip the workbench's per-chunk deadline (#329) on a download
    /// that was progressing fine. Here the loop runs where the bytes already
    /// are; the workbench only watches progress events.
    pub(super) fn spawn_autonomous_download(
        self: &Arc<Self>,
        task_id: &str,
        emitter: &PluginEmitter,
    ) {
        let this = self.clone();
        let task_id = task_id.to_string();
        let emitter = emitter.clone();
        tokio::spawn(async move {
            this.run_autonomous_download(&task_id, &emitter).await;
        });
    }

    async fn run_autonomous_download(self: &Arc<Self>, task_id: &str, emitter: &PluginEmitter) {
        // Compressed tasks have nothing to serve until prep finishes (or
        // falls back to the plain pipeline, which also flips `ready`).
        let waits_for_prep = self
            .downloads
            .lock()
            .ok()
            .and_then(|downloads| {
                downloads.get(task_id).map(|download| {
                    download.compression == CompressionMode::Gzip || download.expand_lzpack
                })
            })
            .unwrap_or(false);
        loop {
            match self.autonomous_gate(task_id) {
                // Cancelled or the session closed while waiting.
                None => return,
                Some((ready, _)) if ready || !waits_for_prep => break,
                Some(_) => tokio::time::sleep(AUTONOMOUS_TICK).await,
            }
        }
        // Folder downloads: the sidecar can overlap files over extra SFTP
        // channels instead of pumping one file chunk by chunk.
        let parallel_done = match self.run_parallel_tree(task_id, emitter).await {
            super::tree_parallel::ParallelTree::NotApplicable => false,
            super::tree_parallel::ParallelTree::Completed => true,
            super::tree_parallel::ParallelTree::Handled => return,
        };
        let mut offset = self
            .downloads
            .lock()
            .ok()
            .and_then(|downloads| downloads.get(task_id).map(|download| download.next_offset))
            .unwrap_or(0);
        loop {
            // The parallel runner already moved every byte: go finish.
            if parallel_done {
                break;
            }
            match self.autonomous_gate(task_id) {
                None => return,
                Some((_, true)) => {
                    tokio::time::sleep(AUTONOMOUS_TICK).await;
                    continue;
                }
                Some((_, false)) => {}
            }
            match self.download_chunk(task_id, offset, emitter).await {
                Ok(result) => {
                    let length = result.get("length").and_then(Value::as_u64).unwrap_or(0);
                    let eof = result.get("eof").and_then(Value::as_bool).unwrap_or(false);
                    if eof {
                        break;
                    }
                    // Without a workbench driving it, an empty non-final chunk
                    // would silently spin: the plain lanes already error, the
                    // staged (decompressed) lane could return one.
                    if length == 0 {
                        self.fail_autonomous_download(
                            task_id,
                            "Download stalled: no data at offset {offset}",
                            emitter,
                        )
                        .await;
                        return;
                    }
                    offset += length;
                }
                Err(error) => {
                    self.fail_autonomous_download(task_id, &error, emitter)
                        .await;
                    return;
                }
            }
        }
        // Same finish the workbench used to call: validates, moves the file
        // into place, records the ledger and emits the completed event.
        let snapshot = self
            .downloads
            .lock()
            .ok()
            .and_then(|downloads| downloads.get(task_id).cloned());
        if let Err(error) = self.complete_download(task_id, emitter).await {
            // `complete_download` already recorded the failure; it only
            // emits on success, so the terminal event is sent from here.
            if let Some(download) = snapshot {
                let _ = emitter.event(
                    "sftp/transfer/progress",
                    download_terminal_payload(task_id, &download, "failed", Some(&error)),
                );
            }
        }
    }

    /// `(ready, paused)` of a registered download, `None` once it is gone
    /// from the registry (cancelled, or its session closed).
    pub(super) fn autonomous_gate(&self, task_id: &str) -> Option<(bool, bool)> {
        self.downloads
            .lock()
            .ok()?
            .get(task_id)
            .map(|download| (download.ready, download.paused.load(Ordering::Acquire)))
    }

    /// Ends an autonomous download that failed mid-stream. Without a
    /// workbench to call `sftp/transfer/cancel`, the cleanup that cancel
    /// performs (temp files, sudo staging) happens here — recorded as a
    /// failure with its cause rather than as a cancellation.
    pub(super) async fn fail_autonomous_download(
        &self,
        task_id: &str,
        error: &str,
        emitter: &PluginEmitter,
    ) {
        let download = self
            .downloads
            .lock()
            .ok()
            .and_then(|mut downloads| downloads.remove(task_id));
        let Some(download) = download else {
            return;
        };
        self.cleanup_download_assets(&download.session_id, &download)
            .await;
        let task = download_terminal_payload(task_id, &download, "failed", Some(error));
        self.record_transfer(task.clone());
        let _ = emitter.event("sftp/transfer/progress", task);
    }

    /// `sftp/transfer/pause`. The workbench's pause button used to act by
    /// simply not requesting the next chunk; an autonomous download keeps
    /// going on its own, so the pause has to reach the sidecar.
    pub fn pause_download(&self, task_id: &str, paused: bool) -> Result<(), String> {
        let downloads = self
            .downloads
            .lock()
            .map_err(|_| "Download registry is poisoned".to_string())?;
        let download = downloads
            .get(task_id)
            .ok_or("Download task was not found")?;
        download.paused.store(paused, Ordering::Release);
        Ok(())
    }
}

/// Terminal progress event of a download: the shape `complete_download`
/// emits on success (`localPath`, folder counts) is produced there; this is
/// the failure shape the workbench's completion waiter settles on.
fn download_terminal_payload(
    task_id: &str,
    download: &DownloadState,
    status: &str,
    error: Option<&str>,
) -> Value {
    let mut task = json!({
        "taskId": task_id,
        "sessionId": download.session_id,
        "direction": "download",
        "fileName": download.file_name,
        "size": download.size,
        "transferred": download.next_offset,
        "status": status,
    });
    if let Some(error) = error {
        task["error"] = json!(error);
    }
    task
}
