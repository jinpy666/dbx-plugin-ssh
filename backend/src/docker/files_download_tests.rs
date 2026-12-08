//! 容器文件分块下载：固定脚本/argv、offset 解析与 NUL 标记 payload 单测。

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::json;

use super::files_download::*;
use super::EngineConfig;

fn output(total: u64, data: &[u8]) -> String {
    format!(
        "DBXDOCKER_DOWNLOAD_SIZE\0{total}\0DBXDOCKER_DOWNLOAD_BEGIN\0{data}\0DBXDOCKER_DOWNLOAD_END\0",
        data = STANDARD.encode(data)
    )
}

#[test]
fn parses_offset_defaults_and_bounds() {
    assert_eq!(parse_offset(&json!({})).unwrap(), 0);
    assert_eq!(parse_offset(&json!({ "offset": 4096 })).unwrap(), 4096);
    assert!(parse_offset(&json!({ "offset": -1 })).is_err());
    assert_eq!(
        parse_download_max_bytes(&json!({})).unwrap(),
        FILES_DOWNLOAD_DEFAULT_BYTES
    );
    assert!(parse_download_max_bytes(&json!({ "maxBytes": 0 })).is_err());
    assert!(
        parse_download_max_bytes(&json!({ "maxBytes": FILES_DOWNLOAD_MAX_BYTES + 1 })).is_err()
    );
}

#[test]
fn script_and_args_keep_path_and_offset_positional() {
    let engine = EngineConfig::default();
    let script = download_script(&engine, "0123456789ab", "/tmp/a b.txt", 8, 1024).unwrap();
    assert!(script.contains("sh -c"));
    assert!(script.contains("'0123456789ab'"));
    assert!(script.contains("8 1024"));
    let args = download_args("0123456789ab", "/tmp/a b.txt", 8, 1024).unwrap();
    assert_eq!(
        args,
        vec![
            "exec".to_string(),
            "0123456789ab".to_string(),
            "sh".to_string(),
            "-c".to_string(),
            DOWNLOAD_INNER.to_string(),
            "sh".to_string(),
            "/tmp/a b.txt".to_string(),
            "8".to_string(),
            "1024".to_string()
        ]
    );
}

#[test]
fn payload_reports_eof_and_next_offset() {
    let full = download_payload(&output(11, b"hello world"), "/a", 0, 1024).unwrap();
    assert_eq!(full["dataBase64"], STANDARD.encode(b"hello world"));
    assert_eq!(full["nextOffset"], 11);
    assert_eq!(full["eof"], true);

    let chunk = download_payload(&output(11, b"world"), "/a", 6, 5).unwrap();
    assert_eq!(chunk["offset"], 6);
    assert_eq!(chunk["nextOffset"], 11);
    assert_eq!(chunk["eof"], true);
    assert_eq!(chunk["size"], 11);

    let beyond = download_payload(&output(11, b""), "/a", 99, 5).unwrap();
    assert_eq!(beyond["eof"], true);
    assert_eq!(beyond["nextOffset"], 99);
}

#[test]
fn payload_rejects_length_mismatch_and_errors() {
    let mismatch = download_payload(&output(11, b"abc"), "/a", 0, 5);
    assert!(mismatch.is_err());
    let error = download_payload("DBXDOCKER_DOWNLOAD_ERROR\0not a regular file\0", "/a", 0, 5);
    assert!(error.unwrap_err().contains("not a regular file"));
    assert!(download_payload("garbage", "/a", 0, 5).is_err());
}

#[test]
fn path_gates_reject_relative_and_parent_segments() {
    let engine = EngineConfig::default();
    assert!(download_script(&engine, "0123456789ab", "relative", 0, 10).is_err());
    assert!(download_script(&engine, "0123456789ab", "/a/../b", 0, 10).is_err());
    assert!(download_args("0123456789ab", "/a/../b", 0, 10).is_err());
}
