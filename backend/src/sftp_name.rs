//! SFTP 文件名编码层（M14-B）：显示解码与传输路径的硬分离。
//!
//! 契约（硬要求）：
//! - **传输路径**永远使用「wire 形式」——服务器路径字节的忠实载体（合法
//!   UTF-8 字节按字符透传，非法字节转义为 `%XX`）。显示层解码结果绝不回灌
//!   到传输路径。
//! - **显示层**才做解码：`auto` 先按 UTF-8，失败按 latin-1（ISO-8859-1，
//!   字节→同码位字符，解码永不失败）固定降级；仍不可表达时用替换符。
//!
//! 已知边界：上游 `russh-sftp` 在反序列化层对文件名做 `from_utf8_lossy`，
//! crate 路径拿到的 String 中非法字节已变成 U+FFFD（不可逆）。原始字节只能
//! 由 `sftp_raw` 的裸包客户端取得；本模块对 `&[u8]` 工作的所有函数都是纯函数，
//! 两条路径共用同一套语义。

/// 文件名显示解码偏好。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NameEncoding {
    /// UTF-8 优先，无效字节按 latin-1 重试（默认）。
    Auto,
    /// 固定按 latin-1 解码（服务器端文件系统编码确知非 UTF-8 时选用）。
    Latin1,
    /// 固定按 GBK 解码（#374：中文传统 locale 服务器）。
    Gbk,
    /// 固定按 GB18030 解码（GBK 超集，四字节扩展覆盖增补平面字符）。
    Gb18030,
}

impl NameEncoding {
    /// 偏好串 → 编码（白名单外返回 None，由 preferences 层拒绝/回退）。
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "auto" => Some(Self::Auto),
            "latin-1" => Some(Self::Latin1),
            "gbk" => Some(Self::Gbk),
            "gb18030" => Some(Self::Gb18030),
            _ => None,
        }
    }

    /// 序列化回偏好串。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Latin1 => "latin-1",
            Self::Gbk => "gbk",
            Self::Gb18030 => "gb18030",
        }
    }

    /// 是否启用 wire 车道：非 auto 的固定编码（latin-1 / gbk / gb18030）
    /// 下列表与传输按原始字节走裸包车道；auto 一律高层客户端。
    pub fn is_wire(self) -> bool {
        self != Self::Auto
    }
}

/// 显示解码结果：`text` 只用于展示，`lossy` 标记展示文本无法忠实还原
/// 传输字节（例如 crate 路径早已把非法字节替换成 U+FFFD）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DisplayName {
    pub text: String,
    pub lossy: bool,
}

/// ISO-8859-1 解码：每个字节映射到同码位字符。全字节域可解码，永不失败。
fn latin1_decode(raw: &[u8]) -> String {
    raw.iter().map(|&byte| byte as char).collect()
}

/// GBK 家族编码 → encoding_rs 编码器（[`NameEncoding::Gbk`] 与
/// [`NameEncoding::Gb18030`] 各自独立：编码方向两者不等价）。
fn encoding_rs_encoding(encoding: NameEncoding) -> &'static encoding_rs::Encoding {
    match encoding {
        NameEncoding::Gbk => encoding_rs::GBK,
        _ => encoding_rs::GB18030,
    }
}

/// 按偏好解码原始文件名字节。`lossy` 在解码产生替换符（展示文本无法忠实
/// 还原传输字节）时为 true——latin-1 全字节域可解码永不 lossy；GBK 家族
/// 字节域有空洞（非法序列 → U+FFFD），`had_errors` 如实上报。
pub fn decode_display_name(raw: &[u8], encoding: NameEncoding) -> DisplayName {
    match encoding {
        NameEncoding::Auto => match std::str::from_utf8(raw) {
            Ok(text) => DisplayName {
                text: text.to_string(),
                lossy: false,
            },
            Err(_) => DisplayName {
                text: latin1_decode(raw),
                lossy: false,
            },
        },
        NameEncoding::Latin1 => DisplayName {
            text: latin1_decode(raw),
            lossy: false,
        },
        NameEncoding::Gbk | NameEncoding::Gb18030 => {
            let (text, _, had_errors) = encoding_rs_encoding(encoding).decode(raw);
            DisplayName {
                text: text.into_owned(),
                lossy: had_errors,
            }
        }
    }
}

/// wire 字符串是否携带不可还原字节（上游 lossy 解码留下的 U+FFFD）。
pub fn is_lossy_wire(wire: &str) -> bool {
    wire.contains('\u{FFFD}')
}

/// 原始路径字节 → wire 字符串（传输形式）：合法 UTF-8 序列按字符透传（`%`
/// 自转义为 `%25`，保证含字面 `%XX` 的名字往返不变），非法字节逐字节转义为
/// `%XX`（大写十六进制）。与 [`unescape_wire`] 构成闭环。
pub fn escape_wire(raw: &[u8]) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    loop {
        match std::str::from_utf8(rest) {
            Ok(text) => {
                // '%' 自转义：unescape 端把 %XX 解回字节，字面 % 不转义会被吞。
                for ch in text.chars() {
                    if ch == '%' {
                        out.push_str("%25");
                    } else {
                        out.push(ch);
                    }
                }
                break;
            }
            Err(error) => {
                let valid = error.valid_up_to();
                let invalid_len = error.error_len().unwrap_or(rest.len() - valid);
                // from_utf8 保证 [..valid] 是合法 UTF-8。
                if let Ok(head) = std::str::from_utf8(&rest[..valid]) {
                    out.push_str(head);
                }
                for &byte in &rest[valid..valid + invalid_len] {
                    out.push_str(&format!("%{byte:02X}"));
                }
                rest = &rest[valid + invalid_len..];
                if rest.is_empty() {
                    break;
                }
            }
        }
    }
    out
}

/// wire 字符串是否携带 `%XX` 转义（决定传输是否需要走 raw 字节路径）。
pub fn has_wire_escapes(wire: &str) -> bool {
    let bytes = wire.as_bytes();
    bytes
        .iter()
        .enumerate()
        .any(|(index, &byte)| byte == b'%' && is_hex_pair(&bytes[index + 1..]))
}

/// 单文件传输判车道（M28-B）：固定编码（latin-1 / gbk / gb18030）生效且
/// wire 含 `%XX` 转义时走裸包 raw 车道（转义名按原始字节打开），否则走
/// 高层客户端。auto 编码一律 `false`——auto 列表 uri 由高层 `sftp_uri`
/// 产出、字面 `%` 未经 `%25` 自转义（D-7），wire 字符串里的 `%XX` 是文件
/// 名字面量而非转义，整条 `unescape_wire` 会还原成错误字节路径命中不了
/// 远端文件；auto 以字面量语义与列表一致（列表回传什么名就按什么名打开）。
/// 固定编码列表 uri 由裸包 readdir + [`escape_wire`] 产出（`%` 已自转义），
/// `%XX` 的唯一解读是转义。状态取自下载登记表的生效编码，不受编码判定
/// 时机影响。
pub fn has_wire_lane(remote_path: &str, encoding: NameEncoding) -> bool {
    encoding.is_wire() && has_wire_escapes(remote_path)
}

/// wire 字符串 → 原始路径字节：`%XX` 还原为字节，其余字符按 UTF-8 编码。
/// 非转义位置的 `%`（后跟不足两个十六进制位）保持字面量。
pub fn unescape_wire(wire: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(wire.len());
    let bytes = wire.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && is_hex_pair(&bytes[index + 1..]) {
            let high = hex_digit(bytes[index + 1]);
            let low = hex_digit(bytes[index + 2]);
            out.push(high * 16 + low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    out
}

fn is_hex_pair(rest: &[u8]) -> bool {
    rest.len() >= 2 && rest[0].is_ascii_hexdigit() && rest[1].is_ascii_hexdigit()
}

fn hex_digit(byte: u8) -> u8 {
    match byte {
        b'0'..=b'9' => byte - b'0',
        b'a'..=b'f' => byte - b'a' + 10,
        _ => byte - b'A' + 10,
    }
}

/// 目录 + wire 文件名 → 传输路径字符串（与 sftp_ext::join_remote_name 同语义）。
pub fn join_wire_name(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// 目录 + 原始文件名字节 → 服务器路径字节（wire 树扫描/裸包删除的路径组装）。
pub fn join_raw_path(dir: &[u8], name: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(dir.len() + 1 + name.len());
    out.extend_from_slice(dir);
    if dir.last() != Some(&b'/') {
        out.push(b'/');
    }
    out.extend_from_slice(name);
    out
}

/// 显示文本 → 原始字节（按生效编码）：latin-1 沿用 [`latin1_encode_display`]；
/// gbk / gb18030 按 encoding_rs 对应编码器编码（不可映射字符落 `&#NNNN;`
/// 数字字符引用，WHATWG 行为）；auto 车道不存在显示→字节变换，按 UTF-8
/// 兜底。用户新输入的名字（rename 目标、mkdir 名）在固定编码模式下由此
/// 还原成服务器字节。
pub fn encode_display(text: &str, encoding: NameEncoding) -> Vec<u8> {
    match encoding {
        NameEncoding::Latin1 => latin1_encode_display(text),
        NameEncoding::Gbk | NameEncoding::Gb18030 => {
            let (bytes, _, _) = encoding_rs_encoding(encoding).encode(text);
            bytes.into_owned()
        }
        NameEncoding::Auto => text.as_bytes().to_vec(),
    }
}

/// latin-1 显示文本 → 原始字节：U+0000..=U+00FF 的字符映射回同值字节
/// （[`decode_display_name`] latin-1 语义的逆变换），>U+00FF 的字符按 UTF-8
/// 编码兜底（服务器名带混合编码时尽力而为）。
pub fn latin1_encode_display(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len());
    for ch in text.chars() {
        let code = ch as u32;
        if code <= 0xFF {
            out.push(code as u8);
        } else {
            let mut buffer = [0_u8; 4];
            out.extend_from_slice(ch.encode_utf8(&mut buffer).as_bytes());
        }
    }
    out
}

/// 固定编码模式（latin-1 / gbk / gb18030）写操作（rename 目标 / mkdir）的
/// 路径字节组装：路径里除最后一段外都来自列表回传的 wire 形式（按
/// [`unescape_wire`] 还原字节），最后一段是用户新输入的显示文本（按
/// [`encode_display`] 编码）。显示名绝不回灌传输路径的契约不受影响——
/// 这里只处理用户新输入，不重新编码任何服务器回传的名字。
pub fn write_path_bytes(path: &str, encoding: NameEncoding) -> Vec<u8> {
    match path.rsplit_once('/') {
        Some((dir, name)) => {
            let mut out = unescape_wire(dir);
            out.push(b'/');
            out.extend(encode_display(name, encoding));
            out
        }
        None => encode_display(path, encoding),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoding_parse_and_roundtrip() {
        assert_eq!(NameEncoding::parse("auto"), Some(NameEncoding::Auto));
        assert_eq!(NameEncoding::parse(" latin-1 "), Some(NameEncoding::Latin1));
        assert_eq!(NameEncoding::parse("LATIN-1"), Some(NameEncoding::Latin1));
        // #374：GBK / GB18030 白名单（大小写不敏感，同 latin-1）。
        assert_eq!(NameEncoding::parse("gbk"), Some(NameEncoding::Gbk));
        assert_eq!(NameEncoding::parse(" GBK "), Some(NameEncoding::Gbk));
        assert_eq!(NameEncoding::parse("gb18030"), Some(NameEncoding::Gb18030));
        assert_eq!(NameEncoding::parse("GB18030"), Some(NameEncoding::Gb18030));
        assert_eq!(NameEncoding::parse("big5"), None);
        assert_eq!(NameEncoding::parse(""), None);
        assert_eq!(NameEncoding::Auto.as_str(), "auto");
        assert_eq!(NameEncoding::Latin1.as_str(), "latin-1");
        assert_eq!(NameEncoding::Gbk.as_str(), "gbk");
        assert_eq!(NameEncoding::Gb18030.as_str(), "gb18030");
    }

    #[test]
    fn decode_auto_passes_valid_utf8_through() {
        let decoded = decode_display_name("café.txt".as_bytes(), NameEncoding::Auto);
        assert_eq!(decoded.text, "café.txt");
        assert!(!decoded.lossy);
        // 多字节中文同样透传（合法 UTF-8 不触发降级）。
        let decoded = decode_display_name("生产环境.tar.gz".as_bytes(), NameEncoding::Auto);
        assert_eq!(decoded.text, "生产环境.tar.gz");
        assert!(!decoded.lossy);
    }

    #[test]
    fn decode_auto_falls_back_to_latin1() {
        // latin-1 编码的 "café"：0xE9 不是合法 UTF-8 起始 → 逐字节 latin-1。
        let raw = b"caf\xe9.txt";
        let decoded = decode_display_name(raw, NameEncoding::Auto);
        assert_eq!(decoded.text, "caf\u{e9}.txt");
        assert!(!decoded.lossy);
        // 强制 latin-1 结果一致。
        assert_eq!(decode_display_name(raw, NameEncoding::Latin1), decoded);
    }

    #[test]
    fn decode_latin1_forces_even_valid_utf8() {
        // latin-1 强制模式下合法 UTF-8 字节也按字节解码（服务器确知非 UTF-8）。
        let decoded = decode_display_name("café".as_bytes(), NameEncoding::Latin1);
        assert_eq!(decoded.text, "caf\u{c3}\u{a9}");
    }

    #[test]
    fn decode_gbk_decodes_chinese_names() {
        // #374：GBK 双字节「生产」（0xC9FA 0xB2FA）解码。
        let decoded = decode_display_name(&[0xC9, 0xFA, 0xB2, 0xFA], NameEncoding::Gbk);
        assert_eq!(decoded.text, "生产");
        assert!(!decoded.lossy);
        // 双字节域共用：gb18030 解同一组字节结果一致。
        assert_eq!(
            decode_display_name(&[0xC9, 0xFA, 0xB2, 0xFA], NameEncoding::Gb18030).text,
            "生产"
        );
    }

    #[test]
    fn decode_gbk_marks_unmappable_lossy() {
        // 0xFF 不在 GBK 首字节域（0x81..=0xFE）→ 替换符 + lossy 标记。
        let decoded = decode_display_name(b"\xFF.txt", NameEncoding::Gbk);
        assert!(decoded.text.contains('\u{FFFD}'));
        assert!(decoded.lossy);
    }

    #[test]
    fn decode_gbk_forces_even_valid_utf8() {
        // 强制模式同 latin-1：合法 UTF-8 中文也按 GBK 解（服务器确知 GBK）。
        let decoded = decode_display_name("生产".as_bytes(), NameEncoding::Gbk);
        assert_ne!(decoded.text, "生产");
        assert!(!decoded.lossy);
    }

    #[test]
    fn decode_empty_and_ascii() {
        let decoded = decode_display_name(b"", NameEncoding::Auto);
        assert_eq!(decoded.text, "");
        assert!(!decoded.lossy);
        let decoded = decode_display_name(b"plain.txt", NameEncoding::Latin1);
        assert_eq!(decoded.text, "plain.txt");
    }

    #[test]
    fn wire_lossy_marks_replacement_chars() {
        assert!(is_lossy_wire("caf\u{FFFD}.txt"));
        assert!(is_lossy_wire("a\u{FFFD}b"));
        assert!(!is_lossy_wire("café.txt"));
        assert!(!is_lossy_wire("clean"));
    }

    #[test]
    fn escape_wire_passes_clean_names_through() {
        assert_eq!(escape_wire(b"a.txt"), "a.txt");
        assert_eq!(escape_wire("café.txt".as_bytes()), "café.txt");
        assert_eq!(escape_wire("生产/环境".as_bytes()), "生产/环境");
        assert_eq!(escape_wire(b""), "");
    }

    #[test]
    fn escape_wire_percent_escapes_invalid_bytes() {
        // 单个非法字节。
        assert_eq!(escape_wire(b"caf\xe9.txt"), "caf%E9.txt");
        // '%' 自转义：字面 %XX 不被 unescape 吞掉，往返闭环。
        assert_eq!(escape_wire(b"a%41b"), "a%2541b");
        assert_eq!(unescape_wire(&escape_wire(b"a%41b")), b"a%41b");
        assert_eq!(unescape_wire(&escape_wire(b"caf\xe9.txt")), b"caf\xe9.txt");
        // 连续非法字节逐字节转义。
        assert_eq!(escape_wire(b"\xff\xfe"), "%FF%FE");
        // 混合合法与非法字节。
        assert_eq!(
            escape_wire(&b"caf\xc3\xa9_\xe9.bin"[..]),
            "caf\u{e9}_%E9.bin"
        );
        // 截断的 UTF-8 序列尾部按非法字节转义（不静默丢字节）。
        assert_eq!(escape_wire(&[0x61, 0xC3]), "a%C3");
    }

    #[test]
    fn unescape_wire_round_trips_escape_wire() {
        for raw in [
            &b"a.txt"[..],
            b"caf\xe9.txt",
            b"\xff\xfe\x80",
            "café/生产".as_bytes(),
            b"caf\xe9_\xc3\xa9.bin",
        ] {
            assert_eq!(unescape_wire(&escape_wire(raw)), raw);
        }
    }

    #[test]
    fn unescape_wire_keeps_literals_and_percent() {
        // 非转义位置的字面量与 % 原样保留。
        assert_eq!(unescape_wire("100%.txt"), b"100%.txt".to_vec());
        assert_eq!(unescape_wire("%2G"), b"%2G".to_vec());
        assert_eq!(unescape_wire("%2"), b"%2".to_vec());
        // 真实转义还原为字节。
        assert_eq!(unescape_wire("caf%E9.txt"), b"caf\xe9.txt".to_vec());
        // 转义不区分大小写。
        assert_eq!(unescape_wire("caf%e9.txt"), b"caf\xe9.txt".to_vec());
        assert_eq!(unescape_wire(""), Vec::<u8>::new());
    }

    #[test]
    fn has_wire_escapes_detects_only_real_escapes() {
        assert!(has_wire_escapes("caf%E9.txt"));
        assert!(has_wire_escapes("a%ff"));
        assert!(!has_wire_escapes("café.txt"));
        assert!(!has_wire_escapes("100%.txt"));
        assert!(!has_wire_escapes("%2G"));
        assert!(!has_wire_escapes("%2"));
        assert!(!has_wire_escapes(""));
    }

    /// M28-B 回归（D-7）：单文件传输车道按生效编码判定——latin-1 的
    /// wire 域字面 `%` 已自转义，`%XX` 唯一解读是转义；auto 列表 uri 字面
    /// `%` 未自转义，wire 串里的 `%XX` 是文件名字面量，绝不能还原。
    #[test]
    fn has_wire_lane_branches_on_effective_encoding() {
        // latin-1：转义名走裸包 raw 车道（现状保持）。
        assert!(has_wire_lane("caf%E9.txt", NameEncoding::Latin1));
        assert!(has_wire_lane("/tmp/a%ff.bin", NameEncoding::Latin1));
        // latin-1：无转义名保持高层车道。
        assert!(!has_wire_lane("café.txt", NameEncoding::Latin1));
        // #374：gbk / gb18030 wire 语义与 latin-1 相同——raw 列表 uri 同为
        // `%25` 自转义的 wire 形式，转义名走裸包车道、干净名走高层。
        assert!(has_wire_lane("caf%E9.txt", NameEncoding::Gbk));
        assert!(!has_wire_lane("café.txt", NameEncoding::Gbk));
        assert!(has_wire_lane("/tmp/a%FFb.bin", NameEncoding::Gb18030));
        assert!(!has_wire_lane("生产.txt", NameEncoding::Gb18030));
        // auto：含字面 %XX 的合法 UTF-8 名（auto 列表原样透传）一律走
        // 高层客户端——修复前会被误判转义并还原成错误字节路径。
        assert!(!has_wire_lane("caf%E9.txt", NameEncoding::Auto));
        assert!(!has_wire_lane("100%.txt", NameEncoding::Auto));
        assert!(!has_wire_lane("café.txt", NameEncoding::Auto));
    }

    #[test]
    fn join_wire_name_handles_root() {
        assert_eq!(join_wire_name("/", "a.txt"), "/a.txt");
        assert_eq!(join_wire_name("/tmp/up", "a.txt"), "/tmp/up/a.txt");
    }

    #[test]
    fn join_raw_path_inserts_single_separator() {
        assert_eq!(join_raw_path(b"/tmp", b"a\xe9"), b"/tmp/a\xe9".to_vec());
        // 根目录已有 '/'，不重复插分隔符。
        assert_eq!(join_raw_path(b"/", b"a"), b"/a".to_vec());
        assert_eq!(join_raw_path(b"", b"a"), b"/a".to_vec());
    }

    #[test]
    fn latin1_encode_display_inverts_the_decode() {
        // latin-1 解码的逆：U+00A0..=U+00FF 回字节。
        assert_eq!(
            latin1_encode_display("caf\u{e9}.txt"),
            b"caf\xe9.txt".to_vec()
        );
        assert_eq!(latin1_encode_display("100%.txt"), b"100%.txt".to_vec());
        assert_eq!(latin1_encode_display(""), Vec::<u8>::new());
        // >U+00FF 的字符按 UTF-8 兜底。
        assert_eq!(latin1_encode_display("生"), "生".as_bytes().to_vec());
        // 解码→编码在 latin-1 域内闭环。
        for raw in [&b"caf\xe9.txt"[..], b"\xff\xfe\x80"] {
            let decoded = decode_display_name(raw, NameEncoding::Latin1);
            assert_eq!(latin1_encode_display(&decoded.text), raw.to_vec());
        }
    }

    #[test]
    fn encode_display_round_trips_gbk_and_gb18030() {
        // #374：gbk / gb18030 显示文本 ↔ 原始字节闭环。
        for encoding in [NameEncoding::Gbk, NameEncoding::Gb18030] {
            let text = "生产环境/报表.txt";
            let bytes = encode_display(text, encoding);
            let decoded = decode_display_name(&bytes, encoding);
            assert_eq!(decoded.text, text);
            assert!(!decoded.lossy);
        }
        // ASCII 在所有编码下按字面量透传。
        assert_eq!(
            encode_display("100%.txt", NameEncoding::Gbk),
            b"100%.txt".to_vec()
        );
        // auto 车道不存在显示→字节变换，按 UTF-8 兜底。
        assert_eq!(
            encode_display("生产", NameEncoding::Auto),
            "生产".as_bytes().to_vec()
        );
    }

    #[test]
    fn gb18030_covers_chars_gbk_cannot_map() {
        // GB18030 四字节扩展（增补平面字符）：GBK 编不出 → 落数字字符引用
        // （WHATWG 行为）；GB18030 忠实往返。
        let text = "\u{20BB7}";
        let gbk = String::from_utf8(encode_display(text, NameEncoding::Gbk)).unwrap();
        assert!(
            gbk.contains("&#"),
            "gbk should fall back to numeric refs: {gbk}"
        );
        let raw = encode_display(text, NameEncoding::Gb18030);
        assert_eq!(raw.len(), 4);
        assert_eq!(decode_display_name(&raw, NameEncoding::Gb18030).text, text);
    }

    #[test]
    fn write_path_bytes_splits_wire_prefix_and_typed_name() {
        // 目录前缀来自列表回传的 wire 形式（%E9 → 0xE9），最后一段是用户新
        // 输入的显示文本（é → 0xE9）。
        assert_eq!(
            write_path_bytes("/tmp/caf%E9/naïve", NameEncoding::Latin1),
            b"/tmp/caf\xe9/na\xefve".to_vec()
        );
        // 最后一段是用户新输入的显示文本：字面 `%XX` 序列保持 ASCII 字面量，
        // 不被转义还原（wire 整条还原走 unescape_wire，是另一条路径）。
        assert_eq!(
            write_path_bytes("/tmp/caf%E9.txt", NameEncoding::Latin1),
            b"/tmp/caf%E9.txt".to_vec()
        );
        // 用户新输入里的字面 %XX 不被再次转义（ASCII 按字面量保留）。
        assert_eq!(
            write_path_bytes("/tmp/100%.txt", NameEncoding::Latin1),
            b"/tmp/100%.txt".to_vec()
        );
        // 根目录下的新名字。
        assert_eq!(
            write_path_bytes("/caf\u{e9}", NameEncoding::Latin1),
            b"/caf\xe9".to_vec()
        );
        // #374：GBK 模式末段按 GBK 编码（生产 = C9 FA B2 FA）。
        assert_eq!(
            write_path_bytes("/tmp/生产", NameEncoding::Gbk),
            [b"/tmp/".to_vec(), vec![0xC9, 0xFA, 0xB2, 0xFA]].concat()
        );
    }
}
