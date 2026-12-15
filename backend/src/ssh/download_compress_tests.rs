//! issue #366 的回归用例：压缩下载 prep 回退与面板回填。
//!
//! 默认压缩策略（auto、≥64 MiB、扩展名不在黑名单）下，大文件先在远端整
//! 文件 gzip 再传输。prep 回退普通管线时（压缩比不划算 / exec 300s 超时 /
//! 远端 gzip 失败），压缩任务没有 sink：分块泵把字节读出来直接丢弃，终态
//! 去改名不存在的解压暂存件而失败，下载目录一个文件都没有（5.87 GiB 备份
//! 包实测：盲阶段 141s → 回退 → 进度涨到 100% → failed）。

use super::state::DownloadPrep;
use super::tests::idle_download_state;
use super::*;

/// start_download 刚登记的「压缩 + 本机落盘」下载：无 sink，落盘目标单独
/// 记在 final_dir（M33：解压直写 staged_plain）。
fn local_save_gzip_download(root: &Path, size: u64) -> DownloadState {
    let mut download =
        idle_download_state("/backups/gitlab_backup.tar", "gitlab_backup.tar", size, 0);
    download.compression = CompressionMode::Gzip;
    download.final_dir = Some(root.join("downloads"));
    download.staged_plain = Some(root.join("transfers/downloads/download-t-gz.plain"));
    download.gz_staging = Some(root.join("transfers/downloads/download-t-gz.part.gz"));
    download.remote_temp = Some("/backups/.dbx-download-t-gz.gz".to_string());
    download.autonomous = true;
    download
}

struct ProgressSink(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for ProgressSink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn progress_emitter() -> (PluginEmitter, Arc<Mutex<Vec<u8>>>) {
    let sink = Arc::new(Mutex::new(Vec::new()));
    (
        PluginEmitter::for_tests(
            Arc::new(Mutex::new(Box::new(ProgressSink(sink.clone())))),
            dbx_plugin_sdk::PluginTransport::JsonLines,
        ),
        sink,
    )
}

fn progress_events(sink: &Arc<Mutex<Vec<u8>>>) -> Vec<Value> {
    String::from_utf8(sink.lock().unwrap().clone())
        .expect("utf-8 events")
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

#[tokio::test]
async fn download_prep_fallback_re_arms_the_local_sink_and_lands_the_file() {
    use tokio::io::AsyncWriteExt;
    let data_dir = tempfile::tempdir().expect("tempdir");
    let runtime = SshRuntime::new(data_dir.path().to_path_buf());
    runtime.downloads.lock().unwrap().insert(
        "t-gz".to_string(),
        local_save_gzip_download(data_dir.path(), 11),
    );
    let (emitter, sink) = progress_emitter();

    runtime.settle_download_fallback("t-gz", &emitter).await;

    // registry 还原成普通下载的形状：远端 .gz 与本地压缩流 prep 已清，
    // 槽位一并摘掉，终态不再对已删除的临时件做第二次注定失败的清理。
    {
        let downloads = runtime.downloads.lock().unwrap();
        let current = downloads.get("t-gz").expect("still registered");
        assert!(current.gz_staging.is_none(), "gz staging slot dropped");
        assert!(current.remote_temp.is_none(), "remote temp slot dropped");
        assert!(current.staged_plain.is_none(), "staged plain slot dropped");
    }
    // 分块泵写的就是这个 sink（download_chunk 的 `sink.file.write_all`）。
    let handle = runtime
        .downloads
        .lock()
        .unwrap()
        .get("t-gz")
        .and_then(|current| current.sink.clone())
        .expect("fallback re-armed the local sink");
    let chunk = b"plain bytes";
    handle
        .file
        .lock()
        .await
        .write_all(chunk)
        .await
        .expect("write chunk");
    runtime
        .downloads
        .lock()
        .unwrap()
        .get_mut("t-gz")
        .unwrap()
        .next_offset = chunk.len() as u64;
    assert!(
        progress_events(&sink).is_empty(),
        "a settled fallback emits no event itself"
    );
    // 与回退事件（ready + compression:"none"）同口径：面板重开按 status/list 回填，
    // 不得给一个直读远端的任务复活 gzip 徽标。
    let status = runtime.transfer_status("t-gz").expect("status");
    assert_eq!(status["ready"], true);
    assert_eq!(status["compression"], "none");
    assert!(status.get("phase").is_none());

    // 回退后的完成必须走 sink.part → 落点目录，而不是去改名不存在的解压暂存件。
    let finished = runtime
        .complete_download("t-gz", &emitter)
        .await
        .expect("fallback download finishes through the sink");
    let landed = Path::new(finished["localPath"].as_str().expect("localPath"));
    assert_eq!(
        landed,
        data_dir.path().join("downloads").join("gitlab_backup.tar")
    );
    assert_eq!(std::fs::read(landed).expect("landed file"), chunk);
}

#[tokio::test]
async fn download_prep_fallback_without_local_save_keeps_serving_plain_chunks() {
    let data_dir = tempfile::tempdir().expect("tempdir");
    let runtime = SshRuntime::new(data_dir.path().to_path_buf());
    let mut download = local_save_gzip_download(data_dir.path(), 11);
    // 浏览器模式：字节经分块帧回传前端，没有本机落点。
    download.final_dir = None;
    download.autonomous = false;
    runtime
        .downloads
        .lock()
        .unwrap()
        .insert("t-gz".to_string(), download);
    let (emitter, sink) = progress_emitter();

    runtime.settle_download_fallback("t-gz", &emitter).await;

    let current = runtime
        .downloads
        .lock()
        .unwrap()
        .get("t-gz")
        .cloned()
        .expect("still registered");
    assert!(
        current.sink.is_none(),
        "no local file for a browser-mode download"
    );
    assert!(current.serving_plain, "chunks come from the remote again");
    assert!(current.gz_staging.is_none(), "gz staging slot dropped");
    assert!(current.remote_temp.is_none(), "remote temp slot dropped");
    let status = runtime.transfer_status("t-gz").expect("status");
    assert_eq!(status["ready"], true);
    assert_eq!(status["compression"], "none");
    assert!(progress_events(&sink).is_empty());
}

#[tokio::test]
async fn download_prep_fallback_fails_the_task_when_the_sink_cannot_be_created() {
    let data_dir = tempfile::tempdir().expect("tempdir");
    let runtime = SshRuntime::new(data_dir.path().to_path_buf());
    // 落点目录被一个普通文件占住：建 sink 时的 create_dir_all 必败。
    let blocker = data_dir.path().join("blocker");
    std::fs::write(&blocker, b"x").expect("blocker");
    let mut download = local_save_gzip_download(data_dir.path(), 11);
    download.final_dir = Some(blocker.join("downloads"));
    runtime
        .downloads
        .lock()
        .unwrap()
        .insert("t-gz".to_string(), download);
    let (emitter, sink) = progress_emitter();

    runtime.settle_download_fallback("t-gz", &emitter).await;

    // 自主下载没有工作台收尾：失败必须在这里终态化，否则任务永远停在 0 B。
    assert!(
        runtime.downloads.lock().unwrap().get("t-gz").is_none(),
        "failed task leaves the registry"
    );
    let terminal = progress_events(&sink)
        .into_iter()
        .find(|event| {
            event["method"] == "sftp/transfer/progress" && event["params"]["status"] == "failed"
        })
        .expect("failed terminal event");
    assert_eq!(terminal["params"]["taskId"], "t-gz");
    assert_eq!(terminal["params"]["transferred"], 0);
    assert!(
        terminal["params"]["error"]
            .as_str()
            .unwrap()
            .contains("downloads"),
        "{}",
        terminal["params"]["error"]
    );
}

#[tokio::test]
async fn download_prep_fallback_ignores_a_task_cancelled_meanwhile() {
    let data_dir = tempfile::tempdir().expect("tempdir");
    let runtime = SshRuntime::new(data_dir.path().to_path_buf());
    let (emitter, sink) = progress_emitter();

    // 取消 RPC 已把任务摘除：回退不得重建任务，也不得再发事件。
    runtime.settle_download_fallback("t-gz", &emitter).await;

    assert!(runtime.downloads.lock().unwrap().is_empty());
    assert!(progress_events(&sink).is_empty());
}

#[tokio::test]
async fn download_prep_fallback_drops_the_fresh_part_when_cancelled_midway() {
    let data_dir = tempfile::tempdir().expect("tempdir");
    let runtime = SshRuntime::new(data_dir.path().to_path_buf());
    // 建 sink 与落位之间任务被取消 RPC 摘除（擦肩窗口）：落位这一步拿不到
    // 任务，刚建的 .part 不能留在暂存目录。
    let dir = data_dir.path().join("downloads");
    let sink = runtime
        .build_download_sink("t-gz", Some(&dir.to_string_lossy()), None)
        .await
        .expect("sink result")
        .expect("sink built");
    assert!(
        sink.part_path.exists(),
        "building the sink creates the .part"
    );

    assert!(!runtime.install_fallback_sink("t-gone", sink.clone()));

    assert!(!sink.part_path.exists(), "orphan .part removed");
    assert!(runtime.downloads.lock().unwrap().is_empty());
}

#[test]
fn transfer_list_keeps_a_compressing_download_prep_phase() {
    let data_dir = tempfile::tempdir().expect("tempdir");
    let runtime = SshRuntime::new(data_dir.path().to_path_buf());
    let mut download = idle_download_state(
        "/backups/gitlab_backup.tar",
        "gitlab_backup.tar",
        6_303_264_314,
        0,
    );
    download.compression = CompressionMode::Gzip;
    runtime
        .downloads
        .lock()
        .unwrap()
        .insert("t-gz".to_string(), download);
    runtime.download_preps.lock().unwrap().insert(
        "t-gz".to_string(),
        DownloadPrep {
            session_id: "s1".to_string(),
            cancelled: Arc::new(AtomicBool::new(false)),
            cancel_reason: Arc::new(Mutex::new(None)),
            phase: Arc::new(Mutex::new("compressing")),
            remote_temp: Some("/backups/.dbx-download-t-gz.gz".to_string()),
            gz_staging: data_dir
                .path()
                .join("transfers/downloads/download-t-gz.part.gz"),
        },
    );
    runtime.downloads.lock().unwrap().insert(
        "t-plain".to_string(),
        idle_download_state("/plain.bin", "plain.bin", 9, 0),
    );

    let listed = runtime.transfer_list("s1").expect("list");
    let row = |task_id: &str| {
        listed["tasks"]
            .as_array()
            .expect("rows")
            .iter()
            .find(|task| task["taskId"] == task_id)
            .cloned()
            .expect("row")
    };
    // 面板重开时按 list 回填任务行：压缩中的任务必须带着阶段与 ready，
    // 否则回填行没有 phase，显示成「传输中 0 B · 0%」（issue #366 截图）。
    let compressing = row("t-gz");
    assert_eq!(compressing["phase"], "compressing");
    assert_eq!(compressing["compression"], "gzip");
    assert_eq!(compressing["ready"], false);
    // 与 status 轮询同一口径。
    let status = runtime.transfer_status("t-gz").expect("status");
    for key in [
        "taskId",
        "sessionId",
        "direction",
        "fileName",
        "size",
        "transferred",
        "status",
        "compression",
        "ready",
        "phase",
    ] {
        assert_eq!(compressing[key], status[key], "{key}");
    }
    // 普通下载行不带阶段（既有形状不变）。
    let plain = row("t-plain");
    assert!(plain.get("phase").is_none());
    assert!(plain.get("ready").is_none());
}
