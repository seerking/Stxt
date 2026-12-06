use chardetng::EncodingDetector;
use encoding_rs::{Encoding, GB18030, GBK, UTF_16BE, UTF_16LE, UTF_8};
use serde::Serialize;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

const MAX_TEXT_FILE_BYTES: u64 = 100 * 1024 * 1024; // 100 MB 防护上限
const DETECT_SAMPLE_BYTES: usize = 128 * 1024; // 编码探测采样前 128KB
const MAX_IMAGE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_FONT_BYTES: u64 = 30 * 1024 * 1024;

#[derive(Serialize)]
pub struct FileMeta {
    pub exists: bool,
    pub mtime_ms: u64,
    pub size_bytes: u64,
}

#[derive(Serialize)]
pub struct FileReadResult {
    pub content: String,
    pub encoding: String,
    pub eol: String,
    pub mtime_ms: u64,
    pub size_bytes: u64,
}

#[derive(Serialize)]
pub struct ImageReadResult {
    pub data_url: String,
    pub size_bytes: u64,
    pub mime: String,
}

#[derive(Serialize)]
pub struct CustomFontInfo {
    pub name: String,
    pub file_name: String,
    pub ext: String,
}

pub fn default_eol() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "CRLF"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "LF"
    }
}

pub fn detect_eol(text: &str) -> &'static str {
    let bytes = text.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\n' {
            return if i > 0 && bytes[i - 1] == b'\r' {
                "CRLF"
            } else {
                "LF"
            };
        }
    }
    default_eol()
}

pub fn normalize_eol(content: &str, eol: Option<&str>) -> String {
    match eol.map(|s| s.to_ascii_uppercase()).as_deref() {
        Some("CRLF") => {
            let mut out = String::with_capacity(content.len() + content.len() / 20);
            let mut chars = content.chars().peekable();
            while let Some(ch) = chars.next() {
                if ch == '\r' {
                    if chars.peek() == Some(&'\n') {
                        chars.next();
                    }
                    out.push_str("\r\n");
                } else if ch == '\n' {
                    out.push_str("\r\n");
                } else {
                    out.push(ch);
                }
            }
            out
        }
        Some("LF") => content.replace("\r\n", "\n").replace('\r', "\n"),
        _ => content.to_string(),
    }
}

fn canonical_encoding_name(enc: &'static Encoding) -> String {
    if enc == UTF_8 {
        "UTF-8".to_string()
    } else if enc == GBK {
        "GBK".to_string()
    } else if enc == GB18030 {
        "GB18030".to_string()
    } else if enc == UTF_16LE {
        "UTF-16LE".to_string()
    } else if enc == UTF_16BE {
        "UTF-16BE".to_string()
    } else {
        enc.name().to_string()
    }
}

fn resolve_encoding(label: &str) -> (&'static Encoding, bool) {
    let upper = label.trim().to_ascii_uppercase();
    match upper.as_str() {
        "UTF-8 BOM" | "UTF-8-BOM" => (UTF_8, true),
        "UTF-8" | "UTF8" => (UTF_8, false),
        "GBK" => (GBK, false),
        "GB18030" => (GB18030, false),
        "UTF-16LE" => (UTF_16LE, true),
        "UTF-16BE" => (UTF_16BE, true),
        _ => {
            let enc = Encoding::for_label(label.trim().as_bytes()).unwrap_or(UTF_8);
            (enc, false)
        }
    }
}

pub fn decode_bytes_auto(bytes: &[u8]) -> (String, String) {
    if bytes.is_empty() {
        return (String::new(), "UTF-8".to_string());
    }
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let (text, _, _) = UTF_8.decode(&bytes[3..]);
        return (text.into_owned(), "UTF-8 BOM".to_string());
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (text, _, _) = UTF_16LE.decode(&bytes[2..]);
        return (text.into_owned(), "UTF-16LE".to_string());
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (text, _, _) = UTF_16BE.decode(&bytes[2..]);
        return (text.into_owned(), "UTF-16BE".to_string());
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return (s.to_string(), "UTF-8".to_string());
    }

    let sample_len = bytes.len().min(DETECT_SAMPLE_BYTES);
    let mut detector = EncodingDetector::new();
    detector.feed(&bytes[..sample_len], sample_len == bytes.len());
    let enc = detector.guess(None, true);
    let (text, _, _) = enc.decode(bytes);
    (text.into_owned(), canonical_encoding_name(enc))
}

pub fn decode_bytes_with_encoding(bytes: &[u8], encoding: &str) -> (String, String) {
    let (enc, is_bom) = resolve_encoding(encoding);
    let slice = if enc == UTF_8 && bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &bytes[3..]
    } else if (enc == UTF_16LE && bytes.starts_with(&[0xFF, 0xFE]))
        || (enc == UTF_16BE && bytes.starts_with(&[0xFE, 0xFF]))
    {
        &bytes[2..]
    } else {
        bytes
    };
    let (text, _, _) = enc.decode(slice);
    let label = if enc == UTF_8 && is_bom {
        "UTF-8 BOM".to_string()
    } else {
        canonical_encoding_name(enc)
    };
    (text.into_owned(), label)
}

pub fn encode_text_lossless(content: &str, encoding: &str) -> Result<Vec<u8>, String> {
    let (enc, with_bom) = resolve_encoding(encoding);
    if enc == UTF_8 {
        let mut out = Vec::with_capacity(content.len() + if with_bom { 3 } else { 0 });
        if with_bom {
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        }
        out.extend_from_slice(content.as_bytes());
        return Ok(out);
    }
    if enc == UTF_16LE {
        let mut out = Vec::with_capacity(2 + content.len() * 2);
        out.extend_from_slice(&[0xFF, 0xFE]);
        for u in content.encode_utf16() {
            out.extend_from_slice(&u.to_le_bytes());
        }
        return Ok(out);
    }
    if enc == UTF_16BE {
        let mut out = Vec::with_capacity(2 + content.len() * 2);
        out.extend_from_slice(&[0xFE, 0xFF]);
        for u in content.encode_utf16() {
            out.extend_from_slice(&u.to_be_bytes());
        }
        return Ok(out);
    }

    let (bytes, _, had_unmappable) = enc.encode(content);
    if had_unmappable {
        return Err(format!(
            "当前编码 ({}) 无法无损保存文档中的部分字符，请切换为 UTF-8 或 GB18030 后再保存",
            canonical_encoding_name(enc)
        ));
    }
    Ok(bytes.into_owned())
}

pub fn atomic_write_bytes(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = parent.join(format!(".{file_name}.stxt-tmp-{pid}-{nanos}"));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.flush()?;
        f.sync_all()?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("写入临时文件失败: {e}"));
    }

    if let Err(e) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("替换目标文件失败: {e}"));
    }
    Ok(())
}

fn file_meta_from_metadata(meta: &fs::Metadata) -> FileMeta {
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    FileMeta {
        exists: true,
        mtime_ms,
        size_bytes: meta.len(),
    }
}

#[tauri::command]
pub async fn stat_file(path: String) -> Result<FileMeta, String> {
    tauri::async_runtime::spawn_blocking(move || match fs::metadata(&path) {
        Ok(meta) => Ok(file_meta_from_metadata(&meta)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(FileMeta {
            exists: false,
            mtime_ms: 0,
            size_bytes: 0,
        }),
        Err(e) => Err(format!("读取文件元信息失败: {e}")),
    })
    .await
    .map_err(|e| format!("查询文件信息任务异常: {e}"))?
}

#[tauri::command]
pub async fn read_text_file(path: String) -> Result<FileReadResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let meta = fs::metadata(&path).map_err(|e| format!("读取文件信息失败: {e}"))?;
        if meta.len() > MAX_TEXT_FILE_BYTES {
            return Err("文件超过 100MB 保护上限，暂不支持直接载入编辑".to_string());
        }
        let fm = file_meta_from_metadata(&meta);
        let bytes = fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
        let (content, encoding) = decode_bytes_auto(&bytes);
        let eol = detect_eol(&content).to_string();
        Ok(FileReadResult {
            content,
            encoding,
            eol,
            mtime_ms: fm.mtime_ms,
            size_bytes: fm.size_bytes,
        })
    })
    .await
    .map_err(|e| format!("读取任务异常: {e}"))?
}

#[tauri::command]
pub async fn read_text_file_with_encoding(
    path: String,
    encoding: String,
) -> Result<FileReadResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let meta = fs::metadata(&path).map_err(|e| format!("读取文件信息失败: {e}"))?;
        if meta.len() > MAX_TEXT_FILE_BYTES {
            return Err("文件超过 100MB 保护上限，暂不支持直接载入编辑".to_string());
        }
        let fm = file_meta_from_metadata(&meta);
        let bytes = fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
        let (content, label) = decode_bytes_with_encoding(&bytes, &encoding);
        let eol = detect_eol(&content).to_string();
        Ok(FileReadResult {
            content,
            encoding: label,
            eol,
            mtime_ms: fm.mtime_ms,
            size_bytes: fm.size_bytes,
        })
    })
    .await
    .map_err(|e| format!("读取任务异常: {e}"))?
}

#[tauri::command]
pub async fn write_text_file(
    path: String,
    content: String,
    encoding: String,
    eol: Option<String>,
) -> Result<FileMeta, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let normalized = normalize_eol(&content, eol.as_deref());
        let bytes = encode_text_lossless(&normalized, &encoding)?;
        atomic_write_bytes(Path::new(&path), &bytes).map_err(|e| format!("保存文件失败: {e}"))?;
        match fs::metadata(&path) {
            Ok(meta) => Ok(file_meta_from_metadata(&meta)),
            Err(_) => Ok(FileMeta {
                exists: true,
                mtime_ms: 0,
                size_bytes: bytes.len() as u64,
            }),
        }
    })
    .await
    .map_err(|e| format!("保存任务异常: {e}"))?
}

pub fn image_mime_for_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[tauri::command]
pub async fn read_image_file(path: String) -> Result<ImageReadResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        let mime = image_mime_for_path(p).ok_or_else(|| "不支持的图片格式".to_string())?;
        let meta = fs::metadata(p).map_err(|e| format!("读取图片信息失败: {e}"))?;
        if meta.len() > MAX_IMAGE_BYTES {
            return Err("图片超过 50MB 限制".to_string());
        }
        let bytes = fs::read(p).map_err(|e| format!("读取图片失败: {e}"))?;
        let b64 = encode_base64(&bytes);
        Ok(ImageReadResult {
            data_url: format!("data:{mime};base64,{b64}"),
            size_bytes: meta.len(),
            mime: mime.to_string(),
        })
    })
    .await
    .map_err(|e| format!("读取图片任务异常: {e}"))?
}

#[tauri::command]
pub async fn list_sibling_images(path: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        let parent = match p.parent() {
            Some(dir) if !dir.as_os_str().is_empty() => dir,
            _ => return Ok(vec![path]),
        };
        let mut items: Vec<String> = Vec::new();
        let entries = fs::read_dir(parent).map_err(|e| format!("扫描目录失败: {e}"))?;
        for entry in entries.flatten() {
            let ep = entry.path();
            if ep.is_file() && image_mime_for_path(&ep).is_some() {
                items.push(ep.to_string_lossy().into_owned());
            }
        }
        items.sort_by_key(|a| a.to_lowercase());
        Ok(items)
    })
    .await
    .map_err(|e| format!("扫描目录任务异常: {e}"))?
}

pub(crate) fn font_mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "ttf" => Some("font/ttf"),
        "otf" => Some("font/otf"),
        "woff2" => Some("font/woff2"),
        "woff" => Some("font/woff"),
        _ => None,
    }
}

fn is_dir_writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".stxt-probe-{}", std::process::id()));
    match File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

pub(crate) fn resolve_custom_fonts_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let portable_dir = exe_dir.join("fonts");
            if is_dir_writable(&portable_dir) {
                return Ok(portable_dir);
            }
        }
    }
    let app_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位应用数据目录: {e}"))?
        .join("fonts");
    fs::create_dir_all(&app_dir).map_err(|e| format!("创建字体目录失败: {e}"))?;
    Ok(app_dir)
}

#[tauri::command]
pub async fn import_custom_font(
    app: tauri::AppHandle,
    source_path: String,
) -> Result<CustomFontInfo, String> {
    let dir = resolve_custom_fonts_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let src = Path::new(&source_path);
        let ext = src
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .ok_or_else(|| "不支持的字体文件格式".to_string())?;
        if font_mime_for_ext(&ext).is_none() {
            return Err("仅支持 .ttf / .otf / .woff2 / .woff 字体文件".to_string());
        }
        let meta = fs::metadata(src).map_err(|e| format!("读取字体信息失败: {e}"))?;
        if meta.len() > MAX_FONT_BYTES {
            return Err("单个字体文件不能超过 30MB".to_string());
        }
        let file_name = src
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| "无效的字体文件名".to_string())?
            .to_string();
        let stem = src
            .file_stem()
            .and_then(|n| n.to_str())
            .unwrap_or(&file_name)
            .to_string();
        let dest = dir.join(&file_name);
        if dest != src {
            fs::copy(src, &dest).map_err(|e| format!("导入字体失败: {e}"))?;
        }
        Ok(CustomFontInfo {
            name: stem,
            file_name,
            ext,
        })
    })
    .await
    .map_err(|e| format!("导入字体任务异常: {e}"))?
}

#[tauri::command]
pub async fn list_custom_fonts(app: tauri::AppHandle) -> Result<Vec<CustomFontInfo>, String> {
    let dir = match resolve_custom_fonts_dir(&app) {
        Ok(d) => d,
        Err(_) => return Ok(Vec::new()),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut list = Vec::new();
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_file() {
                    continue;
                }
                let ext = match p.extension().and_then(|e| e.to_str()) {
                    Some(e) => e.to_ascii_lowercase(),
                    None => continue,
                };
                if font_mime_for_ext(&ext).is_none() {
                    continue;
                }
                if let Some(file_name) = p.file_name().and_then(|n| n.to_str()) {
                    let name = p
                        .file_stem()
                        .and_then(|n| n.to_str())
                        .unwrap_or(file_name)
                        .to_string();
                    list.push(CustomFontInfo {
                        name,
                        file_name: file_name.to_string(),
                        ext,
                    });
                }
            }
        }
        list.sort_by_key(|a| a.name.to_lowercase());
        Ok(list)
    })
    .await
    .map_err(|e| format!("读取字体列表异常: {e}"))?
}

#[tauri::command]
pub async fn read_custom_font_data(
    app: tauri::AppHandle,
    file_name: String,
) -> Result<String, String> {
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("非法字体文件名".to_string());
    }
    let dir = resolve_custom_fonts_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = dir.join(&file_name);
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .ok_or_else(|| "不支持的字体格式".to_string())?;
        let mime = font_mime_for_ext(&ext).ok_or_else(|| "不支持的字体格式".to_string())?;
        let bytes = fs::read(&p).map_err(|e| format!("读取字体失败: {e}"))?;
        let b64 = encode_base64(&bytes);
        Ok(format!("data:{mime};base64,{b64}"))
    })
    .await
    .map_err(|e| format!("读取字体任务异常: {e}"))?
}

#[tauri::command]
pub async fn delete_custom_font(app: tauri::AppHandle, file_name: String) -> Result<(), String> {
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("非法字体文件名".to_string());
    }
    let dir = resolve_custom_fonts_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = dir.join(&file_name);
        if p.exists() {
            fs::remove_file(&p).map_err(|e| format!("删除字体失败: {e}"))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("删除字体任务异常: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_eol_detection_and_normalization() {
        assert_eq!(detect_eol("a\r\nb\r\n"), "CRLF");
        assert_eq!(detect_eol("a\nb\n"), "LF");
        assert_eq!(normalize_eol("a\nb\rc\r\nd", Some("CRLF")), "a\r\nb\r\nc\r\nd");
        assert_eq!(normalize_eol("a\r\nb\rc\nd", Some("LF")), "a\nb\nc\nd");
    }

    #[test]
    fn test_utf8_bom_and_utf16_roundtrip() {
        let bom_bytes = encode_text_lossless("你好 Stxt", "UTF-8 BOM").unwrap();
        assert!(bom_bytes.starts_with(&[0xEF, 0xBB, 0xBF]));
        let (decoded, enc) = decode_bytes_auto(&bom_bytes);
        assert_eq!(decoded, "你好 Stxt");
        assert_eq!(enc, "UTF-8 BOM");

        let utf16_bytes = encode_text_lossless("中文😀", "UTF-16LE").unwrap();
        assert!(utf16_bytes.starts_with(&[0xFF, 0xFE]));
        let (decoded16, enc16) = decode_bytes_auto(&utf16_bytes);
        assert_eq!(decoded16, "中文😀");
        assert_eq!(enc16, "UTF-16LE");
    }

    #[test]
    fn test_gbk_lossy_encoding_rejected() {
        assert!(encode_text_lossless("你好世界", "GBK").is_ok());
        // Emoji cannot be represented in GBK; must fail instead of silently emitting HTML entities
        assert!(encode_text_lossless("你好😀", "GBK").is_err());
        // GB18030 supports full Unicode
        assert!(encode_text_lossless("你好😀", "GB18030").is_ok());
    }

    #[test]
    fn test_atomic_write_replaces_file() {
        let dir = std::env::temp_dir().join(format!("stxt-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("sample.txt");
        atomic_write_bytes(&target, b"first").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"first");
        atomic_write_bytes(&target, b"second").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"second");
        let _ = fs::remove_dir_all(&dir);
    }
}
