use super::*;

pub(super) fn remote_transfer_paths(
    target: &str,
    task_id: &str,
) -> Result<(String, String), String> {
    let (raw_parent, _) = target
        .rsplit_once('/')
        .ok_or("Remote upload path has no parent")?;
    let raw_parent = if raw_parent.is_empty() {
        "/"
    } else {
        raw_parent
    };
    // Segment-level `..` convergence (same shape as `normalize_remote_path`):
    // the `.part`/`.backup` staging files must land in the *resolved* target
    // directory, or the same-directory atomic rename premise breaks for
    // traversal-shaped targets (`/data/a/../f.bin` must stage in `/data/`,
    // not `/data/a/../`). A `..` arriving at the root is dropped, never
    // escaped; a relative parent that collapses entirely has no anchor left
    // and is rejected like a bare name (relative staging would depend on the
    // remote CWD).
    let absolute = raw_parent.starts_with('/');
    let mut segments: Vec<&str> = Vec::new();
    for segment in raw_parent.split('/') {
        if segment == ".." {
            // Only a real name segment can be popped; the leading "" of an
            // absolute path is the root marker and `..` there is discarded.
            let poppable = !(segments.len() == 1 && segments[0].is_empty());
            if poppable {
                segments.pop();
            }
        } else {
            segments.push(segment);
        }
    }
    if !absolute && segments.is_empty() {
        return Err("Remote upload path has no parent".to_string());
    }
    let joined = segments.join("/");
    let parent: &str = if joined.is_empty() { "/" } else { &joined };
    Ok((
        format!(
            "{}/.dbx-upload-{task_id}.part",
            parent.trim_end_matches('/')
        ),
        format!(
            "{}/.dbx-upload-{task_id}.backup",
            parent.trim_end_matches('/')
        ),
    ))
}

/// Permission attributes carried over from an existing target to the staged
/// replacement file: the mode's permission bits (`0o7777`, so an executable
/// script keeps its `+x` across saves) and nothing else. Ownership (uid/gid)
/// is deliberately not preserved — SETSTAT on uid/gid needs elevated
/// privileges, so the replacement keeps the writing user's own ownership.
pub(super) fn preserved_target_permissions(
    target: &russh_sftp::protocol::FileAttributes,
) -> Option<russh_sftp::protocol::FileAttributes> {
    let permissions = target.permissions?;
    Some(russh_sftp::protocol::FileAttributes {
        permissions: Some(permissions & 0o7777),
        ..Default::default()
    })
}

/// Applies [`preserved_target_permissions`] to the staged file before the
/// rename. A SETSTAT failure aborts the commit with the original target
/// untouched instead of silently saving a permission-downgraded copy (issue
/// #37: an executable script must not lose its `+x` on every save).
pub(crate) async fn apply_preserved_permissions(
    sftp: &Arc<SharedSftp>,
    temporary: &str,
    target: Option<&russh_sftp::protocol::FileAttributes>,
) -> Result<(), String> {
    if let Some(attributes) = target.and_then(preserved_target_permissions) {
        let mode = attributes.permissions.unwrap_or_default();
        if let Err(error) = sftp
            .lock()
            .await
            .set_metadata(temporary.to_string(), attributes)
            .await
        {
            let _ = sftp.lock().await.remove_file(temporary.to_string()).await;
            return Err(format!(
                "SFTP save failed while preserving permissions {}: {error}; original file left unchanged",
                format_permissions(mode),
            ));
        }
    }
    Ok(())
}

/// SETSTAT decision of the commit sequence, derived from the target's
/// attributes alone (pure; unit-tested without a session). Whether the current
/// target needs to be renamed aside is not a static decision any more: the
/// speculative aside rename is always sent, and its result — not a STAT —
/// tells at commit time whether there was something to back up.
pub(super) struct CommitPlan {
    /// SETSTAT payload for the staged file. `None` means the server declared no
    /// permission bits, so no SETSTAT is sent at all (issue #37 only asks for
    /// the mode to survive; there is nothing to preserve without one).
    pub(super) permissions: Option<russh_sftp::protocol::FileAttributes>,
}

pub(super) fn commit_plan(target: Option<&russh_sftp::protocol::FileAttributes>) -> CommitPlan {
    CommitPlan {
        permissions: target.and_then(preserved_target_permissions),
    }
}

/// Renames a finished staging file onto its target, moving an existing target
/// aside first and restoring it when the commit fails.
///
/// Every call here is one SFTP round trip and the count is multiplied by the
/// file count, so the sequence is kept to the minimum that still preserves the
/// rollback contract: an overwrite used to cost five round trips per file
/// (STAT + SETSTAT + RENAME + RENAME + REMOVE) against two for a fresh upload
/// — hundreds of small files on a 100–200 ms public-cloud link is exactly the
/// "first upload under a minute, overwrite ten-plus minutes" gap of issue
/// #284. It now costs one (probed: pipelined SETSTAT/aside/final rename) or
/// two (unprobed: STAT ∥ speculative aside, then SETSTAT ∥ final rename),
/// with the backup REMOVE no longer awaited.
pub(super) async fn commit_remote_file(
    sftp: &Arc<SharedSftp>,
    temporary: &str,
    target: &str,
    backup: &str,
) -> Result<(), String> {
    commit_remote_file_probed(sftp, temporary, target, backup, None).await
}

/// What the push already learned about the target, so the commit does not
/// have to ask again (one STAT round trip per file).
pub(super) struct CommitProbe {
    /// The target's attributes as seen by a STAT issued *before* the push
    /// (`None` = absent). A target that appeared or vanished mid-push is
    /// re-derived at commit time from the speculative aside-rename's result,
    /// so a stale probe can only misplace a SETSTAT's mode bits, never commit
    /// over unseen content.
    pub(super) target: Option<russh_sftp::protocol::FileAttributes>,
    /// The permission bits were already applied to the staged file through its
    /// open handle (FSETSTAT, pipelined with the size check), so the commit
    /// must not spend a SETSTAT again.
    pub(super) permissions_applied: bool,
}

/// [`commit_remote_file`] with an optional pre-push probe. `None` re-STATs the
/// target at commit time (large or multi-lane pushes, where one overlapped
/// RTT does not matter).
///
/// Round trips per commit:
/// - probed: one — pipelined `SETSTAT temporary` (only when the push could not
///   apply it) ∥ speculative `RENAME target→backup` ∥ `RENAME temporary→target`;
/// - unprobed: two — `STAT target` ∥ speculative aside, then SETSTAT ∥ final.
///
/// The speculative aside is what keeps this as strong as the serial sequence
/// without paying a decision round trip in between:
/// - target absent → the aside fails NO_SUCH_FILE (harmless) and the final
///   rename commits plainly;
/// - target present → it is moved to `backup` *before* the final rename takes
///   its place (the server executes a channel's requests in order, and the
///   requests are queued in poll order), so the previous content is never
///   destroyed by an unconditional overwrite and a SETSTAT-before-rename
///   ordering is preserved on the shared staging path;
/// - SETSTAT or final rename fails → the aside is rolled back, the staged
///   file removed, the original left unchanged (issue #37's contract).
///
/// A probed-absent target that *appeared* mid-push therefore lands in
/// `backup` instead of being silently replaced; that backup is kept (not
/// cleaned up) because it holds someone else's file, not our dead weight.
pub(super) async fn commit_remote_file_probed(
    sftp: &Arc<SharedSftp>,
    temporary: &str,
    target: &str,
    backup: &str,
    probe: Option<CommitProbe>,
) -> Result<(), String> {
    // One guard covers the whole sequence: re-locking per call would not save a
    // round trip, and holding it for the sequence keeps the commit ordered
    // against other operations sharing the session.
    let session = sftp.lock().await;
    let probed = probe
        .as_ref()
        .map(|probe| (probe.target.clone(), probe.permissions_applied));
    // (target attributes, permissions already applied during the push, aside
    // rename result when it already went out)
    let (target_attributes, applied, early_aside) = match probed {
        Some((attributes, applied)) => (attributes, applied, None),
        None => {
            // STAT hits the target while the RENAME speculatively moves it
            // aside: different paths, no ordering dependency, so both go out as
            // one pipelined batch (russh-sftp multiplexes requests by id)
            // instead of paying a round trip each. The decision they feed is
            // only used after both replies are in.
            let (attributes, aside) = tokio::join!(
                session.metadata(target.to_string()),
                session.rename(target.to_string(), backup.to_string()),
            );
            (attributes.ok(), false, Some(aside))
        }
    };
    let preset_permissions = if applied {
        None
    } else {
        commit_plan(target_attributes.as_ref()).permissions
    };
    // SETSTAT hits the staging file while the RENAMEs move the current target
    // aside and take its place: the server executes a channel's requests in
    // order, so the mode lands before the commit rename on the same path and a
    // SETSTAT failure still compensates like the serial version (restore the
    // backup, drop the staging file, report "original file left unchanged").
    let (preset, aside, committed) = tokio::join!(
        async {
            match preset_permissions {
                Some(attributes) => {
                    let mode = attributes.permissions.unwrap_or_default();
                    session
                        .set_metadata(temporary.to_string(), attributes)
                        .await
                        .map_err(|error| {
                            format!(
                                "SFTP save failed while preserving permissions {}: {error}; original file left unchanged",
                                format_permissions(mode),
                            )
                        })
                }
                None => Ok(()),
            }
        },
        async {
            match early_aside {
                Some(aside) => aside,
                // Probed commits always send the speculative aside: when the
                // probe saw the target it is the real backup rename, and when
                // it did not a NO_SUCH_FILE failure costs nothing while a
                // mid-push appearance still gets moved aside instead of being
                // overwritten unconditionally.
                None => session.rename(target.to_string(), backup.to_string()).await,
            }
        },
        session.rename(temporary.to_string(), target.to_string()),
    );
    let moved_aside = aside.is_ok();
    if let Err(error) = preset {
        if moved_aside {
            let _ = session.rename(backup.to_string(), target.to_string()).await;
        }
        let _ = session.remove_file(temporary.to_string()).await;
        return Err(error);
    }
    if let Err(error) = committed {
        if moved_aside {
            let _ = session.rename(backup.to_string(), target.to_string()).await;
        }
        let _ = session.remove_file(temporary.to_string()).await;
        return Err(sftp_error(error));
    }
    drop(session);
    // The backup is dead weight once the target is in place, and awaiting its
    // REMOVE made every overwritten file pay one more round trip. A failed
    // cleanup only leaves an orphan `.dbx-upload-<task>.backup` beside the
    // target; each upload names its own task id, so a later upload never trips
    // over it. One case keeps the backup on purpose: a probed-absent target
    // that appeared while the push was running was just moved aside — that
    // file is not ours to delete, so it stays recoverable under `.backup`.
    let raced_appearance =
        moved_aside && probe.as_ref().is_some_and(|probe| probe.target.is_none());
    if moved_aside && !raced_appearance {
        let cleanup = Arc::clone(sftp);
        let backup = backup.to_string();
        tokio::spawn(async move {
            let _ = cleanup.lock().await.remove_file(backup).await;
        });
    }
    Ok(())
}
