//! `sftp/deleteMany`：一次 RPC 完成整批删除（`{ deleted, failed }` 逐项归因）。
//!
//! 路径先归一/去重/祖先折叠（`crate::delete_plan`），再按 128 项分片、按
//! recursive 标志分两条 exec 车道（`rm -rf` / `rm -f`——`rm -f` 对目录非零
//! 退出，非空目录进回退后按 `sftp/delete` 语义归因为 failed，绝不连带递归
//! 删除）。某片 exec 建立失败或非零退出时逐项回退：先确认路径是否还在（批
//! 命令可能已部分删除，已不存在视为已删），仍在则走纯 SFTP 删除归因（不再
//! 重试已失败的 exec 快车道）。单项失败不中断其余项。latin-1 连接全程走裸
//! 包客户端字节保真，绝不进入 shell 快车道（exec 命令串是 UTF-8 String）。
//!
//! 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）。

use super::*;

use crate::delete_plan::{
    build_rm_f_command, build_rm_rf_command, chunk_delete_paths, normalize_delete_items,
    parse_delete_items, split_by_recursive,
};

/// 整批/递归删除的 exec 预算（`exec` 内部上限同为 300 秒）。
const DELETE_TIMEOUT_SECS: u64 = 300;

/// 工作台 `sftp/deleteMany` 分派臂入口：解包参数 + 连接级编码判定（模式照
/// `ssh/transfer_rpc.rs`——分派表保持每方法一行，参数解包住实现旁边）。
pub(crate) fn delete_many_rpc(
    ssh: &Arc<SshRuntime>,
    runtime: &tokio::runtime::Runtime,
    params: &Value,
) -> Result<Value, String> {
    let session_id = crate::required_string(params, "sessionId")?;
    let items = parse_delete_items(params)?;
    let encoding = encoding_for(ssh, runtime, session_id);
    runtime.block_on(ssh.sftp_delete_many(session_id, &items, encoding))
}

impl SshRuntime {
    /// 批量删除主体：规划（归一/去重/祖先折叠）→ 分片 exec → 逐项归因。
    pub(crate) async fn sftp_delete_many(
        &self,
        session_id: &str,
        items: &[(String, bool)],
        encoding: NameEncoding,
    ) -> Result<Value, String> {
        self.ensure_writable(session_id).await?;
        let items = normalize_delete_items(items)?;
        let mut deleted: Vec<String> = Vec::new();
        let mut failed: Vec<Value> = Vec::new();
        if encoding == NameEncoding::Latin1 {
            // latin-1：wire 路径整条还原为原始字节后走裸包逐项删除（判型/
            // 递归语义与单项 `sftp/delete` 一致，symlink 绝不跟随）；裸包
            // 客户端建立失败才回退高层路径。不做 shell 快车道。
            match self.raw_sftp_client(session_id).await {
                Ok(mut client) => {
                    for (path, recursive) in items {
                        let raw_path = crate::sftp_name::unescape_wire(&path);
                        let outcome = raw_delete_path(&mut client, &raw_path, recursive).await;
                        attribute_entry(&mut deleted, &mut failed, path, outcome);
                    }
                }
                Err(error) => {
                    eprintln!(
                        "[ssh-sftp-plugin] raw byte batch delete unavailable, falling back: {error}"
                    );
                    for (path, recursive) in items {
                        let outcome = self
                            .delete_path_via_sftp(session_id, &path, recursive, encoding)
                            .await;
                        attribute_entry(&mut deleted, &mut failed, path, outcome);
                    }
                }
            }
            return Ok(json!({ "deleted": deleted, "failed": failed }));
        }
        // 递归与非递归分两条 exec 车道：同车道内仍按 128 项一片，每片一次
        // exec（一次往返删完整批）。车道内每项的 recursive 标志与命令一致。
        let (recursive_paths, plain_paths) = split_by_recursive(&items);
        self.delete_lane(
            session_id,
            true,
            build_rm_rf_command,
            recursive_paths,
            &mut deleted,
            &mut failed,
            encoding,
        )
        .await?;
        self.delete_lane(
            session_id,
            false,
            build_rm_f_command,
            plain_paths,
            &mut deleted,
            &mut failed,
            encoding,
        )
        .await?;
        Ok(json!({ "deleted": deleted, "failed": failed }))
    }

    /// 单条 exec 车道：按 128 项分片逐片 `rm`，失败片逐项回退归因。
    /// `recursive` 与 `build_command` 产出的命令形态一致（-rf / -f）。
    #[allow(clippy::too_many_arguments)]
    async fn delete_lane(
        &self,
        session_id: &str,
        recursive: bool,
        build_command: fn(&[String]) -> String,
        paths: Vec<String>,
        deleted: &mut Vec<String>,
        failed: &mut Vec<Value>,
        encoding: NameEncoding,
    ) -> Result<(), String> {
        for chunk in chunk_delete_paths(&paths) {
            let command = build_command(&chunk);
            let outcome = self
                .exec(session_id, None, &command, false, Some(DELETE_TIMEOUT_SECS))
                .await;
            let batch_ok = matches!(
                &outcome,
                Ok(response)
                    if response
                        .get("exitCode")
                        .and_then(Value::as_i64)
                        .unwrap_or(1)
                        == 0
            );
            if batch_ok {
                deleted.extend(chunk);
                continue;
            }
            // 诊断（不改控制流）：慢删报告里要能区分「无 shell」与「rm
            // 真的慢/失败」；每条失败分片只打一行。
            match &outcome {
                Ok(response) => {
                    let detail: String = response
                        .get("output")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .trim()
                        .replace('\n', " ")
                        .chars()
                        .take(200)
                        .collect();
                    eprintln!(
                        "[ssh-sftp-plugin] batch delete rm exited nonzero for {} item(s): {}",
                        chunk.len(),
                        detail
                    );
                }
                Err(error) => eprintln!(
                    "[ssh-sftp-plugin] batch delete exec failed for {} item(s): {error}; falling back to SFTP",
                    chunk.len()
                ),
            }
            for path in chunk {
                let outcome = self
                    .delete_fallback_entry(session_id, &path, recursive, encoding)
                    .await;
                attribute_entry(deleted, failed, path, outcome);
            }
        }
        Ok(())
    }

    /// 批命令失败后的单项回退：先确认路径是否还在——批命令可能已部分删除，
    /// 已不存在视为已删（避免把「其实已删掉」报成失败），仍在才走纯 SFTP。
    async fn delete_fallback_entry(
        &self,
        session_id: &str,
        path: &str,
        recursive: bool,
        encoding: NameEncoding,
    ) -> Result<(), String> {
        let probe = crate::sftp_ext::exists(self, session_id, path, encoding, false).await;
        match classify_fallback_probe(probe)? {
            FallbackStep::AlreadyDeleted => Ok(()),
            FallbackStep::DeleteViaSftp => {
                self.delete_path_via_sftp(session_id, path, recursive, encoding)
                    .await
            }
        }
    }

    /// 纯 SFTP 删除：latin-1 裸包字节保真 + 高层 LSTAT/REMOVE/RMDIR/树删，
    /// 判型/递归/symlink 语义与单项 `sftp/delete`（ssh/sftp_ops.rs）一致。
    /// 刻意不走 [`SshRuntime::exec`]：批量场景下列级 exec 已确认失败，逐项
    /// 重试只会把同一个超时/无 shell 失败再等 N 次。调用方已完成
    /// `ensure_writable` 与路径归一。
    async fn delete_path_via_sftp(
        &self,
        session_id: &str,
        path: &str,
        recursive: bool,
        encoding: NameEncoding,
    ) -> Result<(), String> {
        if encoding == NameEncoding::Latin1 {
            match self.raw_sftp_client(session_id).await {
                Ok(mut client) => {
                    let raw_path = crate::sftp_name::unescape_wire(path);
                    return raw_delete_path(&mut client, &raw_path, recursive).await;
                }
                Err(error) => {
                    eprintln!(
                        "[ssh-sftp-plugin] raw byte delete unavailable, falling back: {error}"
                    );
                }
            }
        }
        let sftp = self.sftp(session_id).await?;
        let metadata = sftp
            .lock()
            .await
            .symlink_metadata(path.to_string())
            .await
            .map_err(sftp_error)?;
        if metadata.is_symlink() {
            sftp.lock()
                .await
                .remove_file(path.to_string())
                .await
                .map_err(sftp_error)
        } else if metadata.is_dir() {
            if !recursive {
                return sftp
                    .lock()
                    .await
                    .remove_dir(path.to_string())
                    .await
                    .map_err(sftp_error);
            }
            delete_directory_tree(&sftp, path.to_string()).await
        } else {
            sftp.lock()
                .await
                .remove_file(path.to_string())
                .await
                .map_err(sftp_error)
        }
    }
}

/// 工作台 RPC 的连接级编码判定（连接覆盖 > 全局偏好 > auto，M16）——
/// 与 `ssh/transfer_rpc.rs` 的同名助手同源，此处独立小份避免跨 Lane 依赖。
fn encoding_for(
    ssh: &Arc<SshRuntime>,
    runtime: &tokio::runtime::Runtime,
    session_id: &str,
) -> NameEncoding {
    let connection_id = runtime.block_on(ssh.connection_id_for_session(session_id));
    crate::preferences::sftp_name_encoding_for(&ssh.data_dir, connection_id.as_deref())
}

/// 批命令失败后单项的去向（由存在性探测分流）。
#[derive(Debug, PartialEq, Eq)]
enum FallbackStep {
    /// 探测不存在：批命令已删掉它，直接视为成功。
    AlreadyDeleted,
    /// 仍存在：继续走纯 SFTP 删除归因。
    DeleteViaSftp,
}

/// 回退单项的探测分流（纯）：不存在 → 已删（绝不把「其实已删掉」报成失
/// 败）；探测失败 → 原样报错（权限错误绝不误报已删，`sftp/exists` 的
/// M23 契约同源）；存在 → 交纯 SFTP 删除。
fn classify_fallback_probe(exists: Result<bool, String>) -> Result<FallbackStep, String> {
    match exists {
        Ok(false) => Ok(FallbackStep::AlreadyDeleted),
        Ok(true) => Ok(FallbackStep::DeleteViaSftp),
        Err(error) => Err(error),
    }
}

/// 单项归因（纯）：Ok → deleted；Err → failed（`{ path, error }`）。
/// 逐项独立，一项失败不影响其余项。
fn attribute_entry(
    deleted: &mut Vec<String>,
    failed: &mut Vec<Value>,
    path: String,
    result: Result<(), String>,
) {
    match result {
        Ok(()) => deleted.push(path),
        Err(error) => failed.push(json!({ "path": path, "error": error })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_fallback_probe_outcomes() {
        // exec 失败但批命令已部分删除 → 已不存在视为已删（不报失败）。
        assert_eq!(
            classify_fallback_probe(Ok(false)).unwrap(),
            FallbackStep::AlreadyDeleted
        );
        // 仍在 → 走纯 SFTP 删除归因。
        assert_eq!(
            classify_fallback_probe(Ok(true)).unwrap(),
            FallbackStep::DeleteViaSftp
        );
        // 探测失败（如权限拒绝）→ 原样报错，绝不误报已删。
        assert_eq!(
            classify_fallback_probe(Err("Permission denied".to_string())).unwrap_err(),
            "Permission denied"
        );
    }

    #[test]
    fn attributes_entries_independently() {
        let mut deleted = Vec::new();
        let mut failed = Vec::new();
        attribute_entry(&mut deleted, &mut failed, "/a".to_string(), Ok(()));
        attribute_entry(
            &mut deleted,
            &mut failed,
            "/b".to_string(),
            Err("Permission denied".to_string()),
        );
        attribute_entry(&mut deleted, &mut failed, "/c".to_string(), Ok(()));
        // 部分失败：成功项与失败项各自归位，顺序保持，失败项带 { path, error }。
        assert_eq!(deleted, vec!["/a".to_string(), "/c".to_string()]);
        assert_eq!(
            failed,
            vec![json!({ "path": "/b", "error": "Permission denied" })]
        );
    }

    #[test]
    fn successful_entry_leaves_failed_empty() {
        let mut deleted = Vec::new();
        let mut failed = Vec::new();
        attribute_entry(&mut deleted, &mut failed, "/x".to_string(), Ok(()));
        assert_eq!(deleted, vec!["/x".to_string()]);
        assert!(failed.is_empty());
    }
}
