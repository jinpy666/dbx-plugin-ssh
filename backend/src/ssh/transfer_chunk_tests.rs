//! IPC 传输分块 1 MiB 的契约用例（W07）。
//!
//! 传输分片大小是 sidecar ↔ 宿主桥 ↔ 前端三方协议的一部分：sidecar 在
//! start 响应里通告 `chunkSize`（`TRANSFER_CHUNK_SIZE`），前端按该值切分
//! 上传分片、按该值读下载块，sidecar 在 `append_upload` 处按同一常量拒收
//! 超限分片。这里钉住四件事：
//!
//! 1. `TRANSFER_CHUNK_SIZE == 1 MiB`（与 RX 一致；256 KiB 时代的 4 倍）；
//! 2. `append_upload` 的接收边界恰好落在 1 MiB：恰满通过、+1 字节拒收且
//!    不落盘、不改 `received`；
//! 3. 进度时间窗节流在 1 MiB 块下刷新率不劣化：50 MB/s 链路上 1 MiB 块
//!    每 20 ms 到达（未节流 50 条/秒），100 ms 时间窗与 256 KiB 时代一样
//!    压到 10 条/秒——UI 进度刷新节奏不变；
//! 4. 所有 `"chunkSize"` 通告点都引用同一个常量（字面量漂移会让前端按错误
//!    块长分片，或 sidecar 拒收合法分片）。

use super::state::UploadState;
use super::*;

#[test]
fn transfer_chunk_size_is_one_mebibyte() {
    assert_eq!(TRANSFER_CHUNK_SIZE, 1024 * 1024);
    assert_eq!(TRANSFER_CHUNK_SIZE, 1_048_576);
}

#[test]
fn append_upload_accepts_one_full_chunk_and_rejects_one_byte_more() {
    let data_dir = tempfile::tempdir().expect("tempdir");
    let spool = data_dir.path().join("upload-spool.part");
    let file = std::fs::File::create(&spool).expect("spool file");
    let runtime = SshRuntime::new(data_dir.path().to_path_buf());
    runtime.uploads.lock().unwrap().insert(
        "task-1".to_string(),
        UploadState {
            session_id: "session-1".to_string(),
            remote_path: "/remote/file.bin".to_string(),
            expected_size: 4 * TRANSFER_CHUNK_SIZE as u64,
            received: 0,
            local_path: spool.clone(),
            file,
            progress_throttle: crate::progress_throttle::ProgressThrottle::new(),
            compression: CompressionMode::None,
            sudo_lane: false,
            lzpack_explicit: false,
            early: None,
        },
    );
    let output: Arc<Mutex<Box<dyn std::io::Write + Send>>> =
        Arc::new(Mutex::new(Box::new(Vec::<u8>::new())));
    let emitter = PluginEmitter::for_tests(output, dbx_plugin_sdk::PluginTransport::JsonLines);

    // 恰好 1 MiB 的分片：通过并落 spool。
    let mut full = vec![7_u8; 8 + TRANSFER_CHUNK_SIZE];
    full[..8].copy_from_slice(&0_u64.to_be_bytes());
    runtime
        .append_upload("task-1", &full, &emitter)
        .expect("a chunk of exactly 1 MiB must be accepted");

    // 1 MiB + 1 字节（offset=1 MiB）：在碰 spool / 注册表状态之前拒收。
    let mut too_big = vec![0_u8; 8 + TRANSFER_CHUNK_SIZE + 1];
    too_big[..8].copy_from_slice(&(TRANSFER_CHUNK_SIZE as u64).to_be_bytes());
    let error = runtime
        .append_upload("task-1", &too_big, &emitter)
        .expect_err("a chunk one byte over the negotiated size must be rejected");
    assert!(
        error.contains("exceeds the negotiated chunk size"),
        "unexpected rejection error: {error}"
    );

    // 拒收不落盘、不推进 received。
    {
        let state = runtime.uploads.lock().unwrap();
        let upload = state.get("task-1").expect("upload state");
        assert_eq!(upload.received, TRANSFER_CHUNK_SIZE as u64);
        assert_eq!(
            std::fs::metadata(&spool).expect("spool metadata").len(),
            TRANSFER_CHUNK_SIZE as u64
        );
    }

    // 拒收之后，紧随其后的合法分片（offset=1 MiB）仍被接受，received 与
    // spool 长度推进到 2 MiB。
    let mut next = vec![9_u8; 8 + TRANSFER_CHUNK_SIZE];
    next[..8].copy_from_slice(&(TRANSFER_CHUNK_SIZE as u64).to_be_bytes());
    runtime
        .append_upload("task-1", &next, &emitter)
        .expect("the next valid chunk must still be accepted after a rejection");
    let state = runtime.uploads.lock().unwrap();
    let upload = state.get("task-1").expect("upload state");
    assert_eq!(upload.received, 2 * TRANSFER_CHUNK_SIZE as u64);
    assert_eq!(
        std::fs::metadata(&spool).expect("spool metadata").len(),
        2 * TRANSFER_CHUNK_SIZE as u64
    );
}

#[test]
fn progress_emission_caps_at_ten_per_second_for_both_chunk_eras() {
    use crate::progress_throttle::ProgressThrottle;
    use std::time::{Duration, Instant};

    fn emissions_per_second(bytes_per_chunk: u64, bytes_per_second: u64) -> usize {
        let mut throttle = ProgressThrottle::new();
        let start = Instant::now();
        let chunk_ms = bytes_per_chunk * 1000 / bytes_per_second;
        let mut emitted = 0;
        let mut elapsed = 0_u64;
        while elapsed < 1000 {
            if throttle.should_emit_at(start + Duration::from_millis(elapsed), false) {
                emitted += 1;
            }
            elapsed += chunk_ms;
        }
        emitted
    }

    // 1 MiB @ 50 MB/s：每 20 ms 一块（未节流 50 条/秒）；时间窗 100 ms 把
    // 快于此的节奏统一压到 10 条/秒——与 256 KiB 块时代的刷新率完全一致。
    assert_eq!(emissions_per_second(1024 * 1024, 50 * 1024 * 1024), 10);
    assert_eq!(emissions_per_second(256 * 1024, 50 * 1024 * 1024), 10);
}

#[test]
fn chunk_size_announcements_use_the_shared_constant() {
    // 通告面（JSON 面只带数字）与拒收面必须引用同一个常量。
    let sources = [
        include_str!("upload.rs"),
        include_str!("download_start.rs"),
        include_str!("download_lzpack.rs"),
        include_str!("download_sudo.rs"),
        include_str!("tree_download.rs"),
        include_str!("terminal.rs"),
        include_str!("open_session.rs"),
    ];
    let needle = "\"chunkSize\":";
    for source in sources {
        let mut seen = 0;
        for (index, _) in source.match_indices(needle) {
            seen += 1;
            let rest = source[index + needle.len()..].trim_start();
            assert!(
                rest.starts_with("TRANSFER_CHUNK_SIZE"),
                "chunkSize announcement must use TRANSFER_CHUNK_SIZE, found: {}",
                &rest[..rest.len().min(40)]
            );
        }
        assert!(seen > 0, "expected at least one chunkSize announcement");
    }
    assert!(include_str!("upload.rs").contains("chunk.len() > TRANSFER_CHUNK_SIZE"));
}
