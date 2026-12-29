//! 终端字符编码（#374）：连接级 `terminal_encoding`（manifest SSH 高级项，
//! 落 `external_config`）与会话内切换共用的取值白名单。转换发生在前端渲染
//! 边界——`ssh/terminal/out` 保持原始 PTY 字节（zmodem/trzsz 带内传输与后端
//! ZMODEM 哨兵检测依赖 8-bit 透明）——sidecar 只通过 `ssh/terminal/encodeText`
//! 提供输入方向的纯转换；本模块是该转换的取值域与编码器。

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;

/// 终端字符编码。`utf-8` 是缺省（与既有行为一致）；`gbk`/`gb18030` 服务
/// 中文传统 locale 服务器——解码统一按 GB18030 超集（与浏览器 `TextDecoder`
/// 行为一致），编码按各自编码器（不可映射字符落数字字符引用）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TerminalEncoding {
    Utf8,
    Gbk,
    Gb18030,
}

impl TerminalEncoding {
    /// 偏好串 → 编码（白名单外返回 None；连接解析按缺省 utf-8 回退）。
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "utf-8" | "utf8" => Some(Self::Utf8),
            "gbk" => Some(Self::Gbk),
            "gb18030" => Some(Self::Gb18030),
            _ => None,
        }
    }

    /// 文本 → 字节（`ssh/terminal/encodeText` 的核心）：utf-8 恒等（与前端
    /// `TextEncoder` 一致）；gbk/gb18030 按 encoding_rs 对应编码器。
    pub fn encode(self, text: &str) -> Vec<u8> {
        match self {
            Self::Utf8 => text.as_bytes().to_vec(),
            Self::Gbk => encoding_rs::GBK.encode(text).0.into_owned(),
            Self::Gb18030 => encoding_rs::GB18030.encode(text).0.into_owned(),
        }
    }
}

/// `ssh/terminal/encodeText` 的 text 体积上限（与 `ssh/terminal/batchInput`
/// 同限）：UTF-8 字节数。
pub const ENCODE_TEXT_MAX_BYTES: usize = 256 * 1024;

/// `ssh/terminal/encodeText` 请求体（纯转换，无会话副作用）：校验编码白名单
/// 与体积上限，返回 `{ base64 }`。GBK 家族的不可映射字符按编码器策略落
/// `&#NNNN;` 数字字符引用（WHATWG 行为）。
pub fn encode_text_payload(params: &serde_json::Value) -> Result<serde_json::Value, String> {
    let encoding = TerminalEncoding::parse(
        params
            .get("encoding")
            .and_then(serde_json::Value::as_str)
            .ok_or("Missing encoding")?,
    )
    .ok_or("encoding must be utf-8, gbk or gb18030")?;
    let text = params
        .get("text")
        .and_then(serde_json::Value::as_str)
        .ok_or("Missing text")?;
    if text.len() > ENCODE_TEXT_MAX_BYTES {
        return Err(format!(
            "text exceeds the {} KiB encodeText limit",
            ENCODE_TEXT_MAX_BYTES / 1024
        ));
    }
    Ok(serde_json::json!({
        "base64": BASE64_STANDARD.encode(encoding.encode(text)),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_whitelist_and_roundtrip() {
        assert_eq!(
            TerminalEncoding::parse("utf-8"),
            Some(TerminalEncoding::Utf8)
        );
        assert_eq!(
            TerminalEncoding::parse(" UTF-8 "),
            Some(TerminalEncoding::Utf8)
        );
        assert_eq!(TerminalEncoding::parse("gbk"), Some(TerminalEncoding::Gbk));
        assert_eq!(TerminalEncoding::parse("GBK"), Some(TerminalEncoding::Gbk));
        assert_eq!(
            TerminalEncoding::parse("gb18030"),
            Some(TerminalEncoding::Gb18030)
        );
        assert_eq!(
            TerminalEncoding::parse("GB18030"),
            Some(TerminalEncoding::Gb18030)
        );
        // 白名单外（含 sftp_name_encoding 独有的 latin-1——终端没有该选项）。
        assert_eq!(TerminalEncoding::parse(""), None);
        assert_eq!(TerminalEncoding::parse("latin-1"), None);
        assert_eq!(TerminalEncoding::parse("big5"), None);
    }

    #[test]
    fn utf8_encode_matches_text_encoder() {
        // 恒等编码：与前端 TextEncoder 输出一致（ASCII 路径不经过 RPC）。
        assert_eq!(
            TerminalEncoding::Utf8.encode("生产"),
            "生产".as_bytes().to_vec()
        );
        assert_eq!(TerminalEncoding::Utf8.encode(""), Vec::<u8>::new());
    }

    #[test]
    fn gbk_family_encodes_double_byte_chinese() {
        // 「生产」的 GBK 字节（0xC9FA 0xB2FA）；gbk 与 gb18030 双字节域一致。
        assert_eq!(
            TerminalEncoding::Gbk.encode("生产"),
            vec![0xC9, 0xFA, 0xB2, 0xFA]
        );
        assert_eq!(
            TerminalEncoding::Gb18030.encode("生产"),
            vec![0xC9, 0xFA, 0xB2, 0xFA]
        );
        // ASCII 按字面量透传。
        assert_eq!(TerminalEncoding::Gbk.encode("ls\r"), b"ls\r".to_vec());
    }

    #[test]
    fn encode_round_trips_frontend_gb18030_decode() {
        // 与前端渲染边界（TextDecoder("gb18030")，WHATWG 把 gbk 标签也映射到
        // GB18030 解码）的闭环：sidecar 编码 → 前端解码显示同一文本。
        for encoding in [TerminalEncoding::Gbk, TerminalEncoding::Gb18030] {
            let text = "生产环境日志";
            let bytes = encoding.encode(text);
            let (decoded, _, _) = encoding_rs::GB18030.decode(&bytes);
            assert_eq!(decoded, text);
        }
    }

    #[test]
    fn encode_text_rpc_encodes_per_whitelist_and_caps_size() {
        use base64::engine::general_purpose::STANDARD as BASE64;
        use base64::Engine as _;

        let call = |params: serde_json::Value| encode_text_payload(&params);
        // 三编码各自编码（base64 载荷可解码回期望字节）。
        let utf8 = call(serde_json::json!({ "encoding": "utf-8", "text": "生" })).unwrap();
        assert_eq!(
            BASE64.decode(utf8["base64"].as_str().unwrap()).unwrap(),
            "生".as_bytes().to_vec()
        );
        let gbk = call(serde_json::json!({ "encoding": "gbk", "text": "生产" })).unwrap();
        assert_eq!(
            BASE64.decode(gbk["base64"].as_str().unwrap()).unwrap(),
            vec![0xC9, 0xFA, 0xB2, 0xFA]
        );
        let gb18030 = call(serde_json::json!({ "encoding": "gb18030", "text": "生" })).unwrap();
        assert_eq!(
            BASE64.decode(gb18030["base64"].as_str().unwrap()).unwrap(),
            vec![0xC9, 0xFA]
        );
        // 白名单外报错；缺参报错。
        assert!(call(serde_json::json!({ "encoding": "latin-1", "text": "x" })).is_err());
        assert!(call(serde_json::json!({ "encoding": "gbk" })).is_err());
        assert!(call(serde_json::json!({ "text": "x" })).is_err());
        // 体积上限 256 KiB（与 batchInput 同限）：恰好通过、超 1 字节报错。
        let exact = "x".repeat(256 * 1024);
        assert!(call(serde_json::json!({ "encoding": "gbk", "text": exact })).is_ok());
        let over = "x".repeat(256 * 1024 + 1);
        assert!(call(serde_json::json!({ "encoding": "gbk", "text": over })).is_err());
    }
}
