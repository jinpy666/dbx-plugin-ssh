//! 跨主机互传的目标目录创建（`sftp/relay/*`）。
//!
//! 根目录创建失败属于任务级错误（没有落点，整个任务失败）；子目录创建失败
//! 只汇总该路径并继续兄弟目录，避免一个权限/同名文件问题让整棵树停下。
//! 失败行沿用 relay 的 `failed[]` 形状，最终与扫描/复制失败一起计入任务。

use std::sync::Arc;

use tokio::sync::Mutex as AsyncMutex;

use super::*;
use crate::host_transfer::RelayFailure;

async fn ensure_dir(sftp: &Arc<AsyncMutex<SftpSession>>, path: &str) -> Result<(), String> {
    let exists = sftp.lock().await.metadata(path.to_string()).await.is_ok();
    if exists {
        return Ok(());
    }
    sftp.lock()
        .await
        .create_dir(path.to_string())
        .await
        .map_err(|error| format!("Failed to create target folder {path}: {error}"))
}

/// 创建目标根与所有镜像子目录；根失败返回 `Err`，子目录失败逐条返回。
pub(super) async fn ensure_relay_dirs(
    sftp: &Arc<AsyncMutex<SftpSession>>,
    target_root: &str,
    dirs: &[String],
) -> Result<Vec<RelayFailure>, String> {
    ensure_dir(sftp, target_root).await?;
    let mut failures = Vec::new();
    for path in dirs {
        if let Err(error) = ensure_dir(sftp, path).await {
            failures.push(RelayFailure {
                path: path.clone(),
                error,
            });
        }
    }
    Ok(failures)
}
