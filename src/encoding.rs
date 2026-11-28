use chardetng::EncodingDetector;
use encoding_rs::{Encoding, BIG5, GB18030, GBK, SHIFT_JIS, UTF_16BE, UTF_16LE, UTF_8, WINDOWS_1252};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum TextEncoding {
    #[default]
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    Gbk,
    Gb18030,
    Big5,
    ShiftJis,
    Windows1252,
}

impl TextEncoding {
    pub const ALL: &'static [TextEncoding] = &[
        TextEncoding::Utf8,
        TextEncoding::Utf8Bom,
        TextEncoding::Gbk,
        TextEncoding::Gb18030,
        TextEncoding::Utf16Le,
        TextEncoding::Utf16Be,
        TextEncoding::Big5,
        TextEncoding::ShiftJis,
        TextEncoding::Windows1252,
    ];

    pub fn label(self) -> &'static str {
        match self {
            TextEncoding::Utf8 => "UTF-8",
            TextEncoding::Utf8Bom => "UTF-8 BOM",
            TextEncoding::Utf16Le => "UTF-16 LE",
            TextEncoding::Utf16Be => "UTF-16 BE",
            TextEncoding::Gbk => "GBK",
            TextEncoding::Gb18030 => "GB18030",
            TextEncoding::Big5 => "Big5",
            TextEncoding::ShiftJis => "Shift_JIS",
            TextEncoding::Windows1252 => "Windows-1252",
        }
    }

    pub fn to_encoding_rs(self) -> &'static Encoding {
        match self {
            TextEncoding::Utf8 | TextEncoding::Utf8Bom => UTF_8,
            TextEncoding::Utf16Le => UTF_16LE,
            TextEncoding::Utf16Be => UTF_16BE,
            TextEncoding::Gbk => GBK,
            TextEncoding::Gb18030 => GB18030,
            TextEncoding::Big5 => BIG5,
            TextEncoding::ShiftJis => SHIFT_JIS,
            TextEncoding::Windows1252 => WINDOWS_1252,
        }
    }

    pub fn from_encoding_rs(enc: &'static Encoding) -> Self {
        if enc == UTF_8 {
            TextEncoding::Utf8
        } else if enc == GBK {
            TextEncoding::Gbk
        } else if enc == GB18030 {
            TextEncoding::Gb18030
        } else if enc == UTF_16LE {
            TextEncoding::Utf16Le
        } else if enc == UTF_16BE {
            TextEncoding::Utf16Be
        } else if enc == BIG5 {
            TextEncoding::Big5
        } else if enc == SHIFT_JIS {
            TextEncoding::ShiftJis
        } else {
            TextEncoding::Windows1252
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum LineEnding {
    #[default]
    Crlf,
    Lf,
}

impl LineEnding {
    pub fn label(self) -> &'static str {
        match self {
            LineEnding::Crlf => "CRLF",
            LineEnding::Lf => "LF",
        }
    }

    pub fn toggle(self) -> Self {
        match self {
            LineEnding::Crlf => LineEnding::Lf,
            LineEnding::Lf => LineEnding::Crlf,
        }
    }
}

pub struct DecodedText {
    pub text: String,
    pub encoding: TextEncoding,
    pub line_ending: LineEnding,
}

/// 自动检测文本编码（优先 BOM 与严格 UTF-8，否则使用 chardetng + 中文 GBK/GB18030 兜底）
pub fn detect_encoding(bytes: &[u8]) -> TextEncoding {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return TextEncoding::Utf8Bom;
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return TextEncoding::Utf16Le;
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return TextEncoding::Utf16Be;
    }
    if bytes.is_empty() {
        return TextEncoding::Utf8;
    }
    // 严格有效的 UTF-8 优先识别为 UTF-8（避免短中文或纯 ASCII 被误判）
    if std::str::from_utf8(bytes).is_ok() {
        return TextEncoding::Utf8;
    }
    // 无 BOM 的 UTF-16 启发式检测（大量 0 字节交替出现）
    if bytes.len() >= 4 && bytes.len() % 2 == 0 {
        let sample = &bytes[..bytes.len().min(512)];
        let even_zeros = sample.iter().step_by(2).filter(|&&b| b == 0).count();
        let odd_zeros = sample.iter().skip(1).step_by(2).filter(|&&b| b == 0).count();
        let half = sample.len() / 2;
        if odd_zeros > half / 3 && even_zeros < half / 10 {
            return TextEncoding::Utf16Le;
        }
        if even_zeros > half / 3 && odd_zeros < half / 10 {
            return TextEncoding::Utf16Be;
        }
    }

    // 使用 chardetng（Firefox 同款检测引擎）
    let mut detector = EncodingDetector::new();
    detector.feed(bytes, true);
    let detected = detector.guess(Some(b"cn"), true);
    let mapped = TextEncoding::from_encoding_rs(detected);

    // 针对微信/QQ 短文本：如果 chardetng 退化为 Windows-1252 但 GB18030 能无错误解码出中文字符，则优先 GBK
    if mapped == TextEncoding::Windows1252 {
        let (cow, _, had_errors) = GBK.decode(bytes);
        if !had_errors && cow.chars().any(is_cjk_char) {
            return TextEncoding::Gbk;
        }
    }
    mapped
}

pub fn decode_bytes(bytes: &[u8], forced: Option<TextEncoding>) -> DecodedText {
    let encoding = forced.unwrap_or_else(|| detect_encoding(bytes));
    let slice = match encoding {
        TextEncoding::Utf8Bom if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) => &bytes[3..],
        TextEncoding::Utf16Le if bytes.starts_with(&[0xFF, 0xFE]) => &bytes[2..],
        TextEncoding::Utf16Be if bytes.starts_with(&[0xFE, 0xFF]) => &bytes[2..],
        _ => bytes,
    };

    let raw = match encoding {
        TextEncoding::Utf8 | TextEncoding::Utf8Bom => String::from_utf8_lossy(slice).into_owned(),
        _ => {
            let (cow, _, _) = encoding.to_encoding_rs().decode(slice);
            cow.into_owned()
        }
    };

    let line_ending = detect_line_ending(&raw);
    // 内部统一规范化为 \n 方便编辑与光标计算，保存时再按 line_ending 输出
    let normalized = normalize_to_lf(&raw);
    DecodedText {
        text: normalized,
        encoding,
        line_ending,
    }
}

pub fn encode_text(
    text: &str,
    encoding: TextEncoding,
    line_ending: LineEnding,
) -> anyhow::Result<Vec<u8>> {
    let formatted = match line_ending {
        LineEnding::Lf => normalize_to_lf(text),
        LineEnding::Crlf => normalize_to_lf(text).replace('\n', "\r\n"),
    };

    match encoding {
        TextEncoding::Utf8 => Ok(formatted.into_bytes()),
        TextEncoding::Utf8Bom => {
            let mut out = Vec::with_capacity(formatted.len() + 3);
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            out.extend_from_slice(formatted.as_bytes());
            Ok(out)
        }
        TextEncoding::Utf16Le => {
            let mut out = Vec::with_capacity(formatted.len() * 2 + 2);
            out.extend_from_slice(&[0xFF, 0xFE]);
            for u in formatted.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
            Ok(out)
        }
        TextEncoding::Utf16Be => {
            let mut out = Vec::with_capacity(formatted.len() * 2 + 2);
            out.extend_from_slice(&[0xFE, 0xFF]);
            for u in formatted.encode_utf16() {
                out.extend_from_slice(&u.to_be_bytes());
            }
            Ok(out)
        }
        _ => {
            let (cow, _, had_errors) = encoding.to_encoding_rs().encode(&formatted);
            if had_errors {
                anyhow::bail!(
                    "当前文本包含 {} 编码无法表示的字符（如 Emoji 或生僻字），请改存为 UTF-8 或 GB18030",
                    encoding.label()
                );
            }
            Ok(cow.into_owned())
        }
    }
}

pub fn detect_line_ending(text: &str) -> LineEnding {
    let crlf_count = text.matches("\r\n").count();
    let total_lf = text.matches('\n').count();
    if total_lf == 0 {
        LineEnding::Crlf // Windows 默认 CRLF
    } else if crlf_count * 2 >= total_lf {
        LineEnding::Crlf
    } else {
        LineEnding::Lf
    }
}

pub fn normalize_to_lf(text: &str) -> String {
    if !text.contains('\r') {
        return text.to_string();
    }
    text.replace("\r\n", "\n").replace('\r', "\n")
}

pub fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3000..=0x303F | 0xFF00..=0xFFEF
    )
}

/// 检测并修复微信/QQ/压缩包常见的乱码文件名。
/// 典型场景：
/// 1) UTF-8 字节被误按 GBK 解读（如 `缁嗘熀鍏鍥.txt` / `缁嗘熀鍏鍥.docx` -> `细柳公园.docx` 或类似双字节错位）
/// 2) UTF-8 字节被误按 Windows-1252/Latin-1 解读（如 `ç»†æŸ³.txt` -> `细柳.txt`）
/// 3) GBK 字节被误按 Latin-1 解读（如 `Ï¸Áø.txt` -> `细柳.txt`）
pub fn fix_mojibake_filename(filename: &str) -> Option<String> {
    if filename.is_ascii() {
        return None;
    }

    // 保留扩展名，只修复主干名（若扩展名也非 ASCII 则整体修复）
    let (stem, ext_with_dot) = match filename.rfind('.') {
        Some(idx) if idx > 0 && filename[idx..].is_ascii() => (&filename[..idx], &filename[idx..]),
        _ => (filename, ""),
    };

    if stem.is_ascii() {
        return None;
    }

    // 方案 1：UTF-8 被误当 GBK 解读 -> 逆向按 GBK 编码回字节，再按 UTF-8 解码
    if let Some(fixed) = try_reverse_gbk_to_utf8(stem) {
        if fixed != stem && looks_much_cleaner(stem, &fixed) {
            return Some(format!("{fixed}{ext_with_dot}"));
        }
    }

    // 方案 2：UTF-8 被误当 Latin-1 / Windows-1252 解读
    if let Some(fixed) = try_reverse_latin1(stem, UTF_8) {
        if fixed != stem && looks_much_cleaner(stem, &fixed) {
            return Some(format!("{fixed}{ext_with_dot}"));
        }
    }

    // 方案 3：GBK 被误当 Latin-1 / Windows-1252 解读
    if let Some(fixed) = try_reverse_latin1(stem, GBK) {
        if fixed != stem && looks_much_cleaner(stem, &fixed) {
            return Some(format!("{fixed}{ext_with_dot}"));
        }
    }

    None
}

fn try_reverse_gbk_to_utf8(s: &str) -> Option<String> {
    let (gbk_bytes, _, had_unmappable) = GBK.encode(s);
    if had_unmappable {
        return None;
    }
    if let Ok(utf8_str) = std::str::from_utf8(&gbk_bytes) {
        return Some(utf8_str.to_string());
    }
    // 奇数 UTF-8 字节被 GBK 截断导致尾部 1 字节损坏的容错修复
    let lossy = String::from_utf8_lossy(&gbk_bytes);
    let replacement_count = lossy.chars().filter(|&c| c == '\u{FFFD}').count();
    let cjk_count = lossy.chars().filter(|&c| is_cjk_char(c)).count();
    if cjk_count >= 2 && replacement_count * 4 <= cjk_count {
        return Some(lossy.replace('\u{FFFD}', ""));
    }
    None
}

fn try_reverse_latin1(s: &str, target: &'static Encoding) -> Option<String> {
    let mut bytes = Vec::with_capacity(s.len());
    for ch in s.chars() {
        let code = ch as u32;
        if code <= 0xFF {
            bytes.push(code as u8);
        } else {
            // 尝试 Windows-1252 编码单字符
            let mut buf = [0u8; 4];
            let ch_str = ch.encode_utf8(&mut buf);
            let (enc, _, had_err) = WINDOWS_1252.encode(ch_str);
            if had_err {
                return None;
            }
            bytes.extend_from_slice(&enc);
        }
    }
    let (decoded, _, had_errors) = target.decode(&bytes);
    if had_errors {
        return None;
    }
    Some(decoded.into_owned())
}

/// 启发式判断修复后的字符串是否比原串更像正常中文文件名
fn looks_much_cleaner(original: &str, candidate: &str) -> bool {
    if candidate.is_empty() || candidate.chars().any(|c| c.is_control()) {
        return false;
    }
    let cand_cjk = candidate.chars().filter(|&c| is_cjk_char(c)).count();
    if cand_cjk == 0 {
        return false;
    }
    // UTF-8 误作 GBK 解码的典型特征：字符数会膨胀约 1.5 倍，且充斥生僻字（GBK 扩展区 / 繁体 / 罕见字）
    // 或者原串包含大量 Latin-1 扩展字符（0x80..=0xFF）
    let orig_latin_ext = original
        .chars()
        .filter(|&c| (0x0080..=0x024F).contains(&(c as u32)))
        .count();
    if orig_latin_ext >= 2 {
        return true;
    }
    // 如果逆向 GBK -> UTF-8 完全无损成功，UTF-8 对多字节序列有严格校验，
    // 任意正常 GBK 中文串几乎不可能凑巧组成合法的 3 字节 UTF-8 汉字序列！
    let orig_chars = original.chars().count();
    let cand_chars = candidate.chars().count();
    cand_chars < orig_chars && cand_cjk >= 1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_gbk_detection_and_roundtrip() {
        let sample = "细柳公园移交报告：监理日志 2026年11月，验收合格率100%。\r\n第二行测试内容。";
        let encoded = encode_text(sample, TextEncoding::Gbk, LineEnding::Crlf).unwrap();
        assert!(std::str::from_utf8(&encoded).is_err());

        let decoded = decode_bytes(&encoded, None);
        assert!(
            matches!(decoded.encoding, TextEncoding::Gbk | TextEncoding::Gb18030),
            "expected GBK/GB18030, got {:?}",
            decoded.encoding
        );
        assert_eq!(decoded.line_ending, LineEnding::Crlf);
        assert_eq!(decoded.text, normalize_to_lf(sample));
    }

    #[test]
    fn test_utf8_and_utf16_detection() {
        let sample = "你好，世界！\nHello Stxt";
        let utf8 = encode_text(sample, TextEncoding::Utf8, LineEnding::Lf).unwrap();
        let d8 = decode_bytes(&utf8, None);
        assert_eq!(d8.encoding, TextEncoding::Utf8);
        assert_eq!(d8.line_ending, LineEnding::Lf);
        assert_eq!(d8.text, sample);

        let utf16 = encode_text(sample, TextEncoding::Utf16Le, LineEnding::Crlf).unwrap();
        let d16 = decode_bytes(&utf16, None);
        assert_eq!(d16.encoding, TextEncoding::Utf16Le);
        assert_eq!(d16.text, sample);
    }

    #[test]
    fn test_non_utf8_encoding_rejects_unmappable_chars() {
        let sample = "包含 Emoji 🚀 的文本";
        assert!(encode_text(sample, TextEncoding::Gbk, LineEnding::Lf).is_err());
        assert!(encode_text(sample, TextEncoding::ShiftJis, LineEnding::Lf).is_err());
        assert!(encode_text(sample, TextEncoding::Gb18030, LineEnding::Lf).is_ok());
        assert!(encode_text(sample, TextEncoding::Utf8, LineEnding::Lf).is_ok());
    }

    #[test]
    fn test_mojibake_filename_repair_utf8_as_gbk() {
        // 模拟真实场景："细柳公园移交报告" 的 UTF-8 字节被误按 GBK 解码
        let real_name = "细柳公园移交报告";
        let (garbled_cow, _, _) = GBK.decode(real_name.as_bytes());
        let garbled_filename = format!("{garbled_cow}.txt");
        let fixed = fix_mojibake_filename(&garbled_filename);
        assert_eq!(fixed.as_deref(), Some("细柳公园移交报告.txt"));
    }

    #[test]
    fn test_mojibake_filename_does_not_corrupt_normal_chinese() {
        assert_eq!(fix_mojibake_filename("细柳公园移交报告.txt"), None);
        assert_eq!(fix_mojibake_filename("监理日志_2026年11月.md"), None);
        assert_eq!(fix_mojibake_filename("README.md"), None);
    }
}
