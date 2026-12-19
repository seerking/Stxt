use crate::error::AppError;
use crate::fs_ops::{detect_image_mime_for_path, font_mime_for_ext, resolve_custom_fonts_dir};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{http, Manager, UriSchemeContext, UriSchemeResponder};

const MAX_IMAGE_BYTES: u64 = 50 * 1024 * 1024;
pub const MAX_PDF_BYTES: u64 = 200 * 1024 * 1024;
const MAX_FONT_BYTES: u64 = 30 * 1024 * 1024;
const MAX_REGISTRY_ENTRIES: usize = 512;

#[derive(Clone)]
struct MediaEntry {
    path: PathBuf,
    mime: &'static str,
    max_bytes: u64,
    key: String,
}

#[derive(Default)]
struct RegistryInner {
    by_id: HashMap<String, MediaEntry>,
    id_by_key: HashMap<String, String>,
    order: VecDeque<String>,
}

pub struct MediaRegistry {
    token: String,
    next_id: AtomicU64,
    inner: Mutex<RegistryInner>,
}

impl Default for MediaRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl MediaRegistry {
    pub fn new() -> Self {
        let mut hasher = Sha256::new();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        hasher.update(nanos.to_le_bytes());
        hasher.update(std::process::id().to_le_bytes());
        let stack_marker = 0usize;
        hasher.update((&stack_marker as *const usize as usize).to_le_bytes());
        let inst = Instant::now();
        hasher.update(format!("{inst:?}").as_bytes());
        let digest = hasher.finalize();
        let mut token = String::with_capacity(32);
        for b in &digest[..16] {
            use std::fmt::Write as _;
            let _ = write!(&mut token, "{b:02x}");
        }
        Self {
            token,
            next_id: AtomicU64::new(1),
            inner: Mutex::new(RegistryInner::default()),
        }
    }

    fn normalize_key(path: &Path) -> String {
        path.to_string_lossy()
            .replace('\\', "/")
            .to_ascii_lowercase()
    }

    pub fn register(&self, prefix: &str, path: PathBuf, mime: &'static str, max_bytes: u64) -> String {
        let key = format!("{prefix}:{}", Self::normalize_key(&path));
        if let Ok(mut inner) = self.inner.lock() {
            if let Some(existing_id) = inner.id_by_key.get(&key) {
                return existing_id.clone();
            }
            let id = format!("{prefix}_{}", self.next_id.fetch_add(1, Ordering::Relaxed));
            while inner.by_id.len() >= MAX_REGISTRY_ENTRIES {
                if let Some(oldest_id) = inner.order.pop_front() {
                    if let Some(removed) = inner.by_id.remove(&oldest_id) {
                        inner.id_by_key.remove(&removed.key);
                    }
                } else {
                    break;
                }
            }
            inner.by_id.insert(
                id.clone(),
                MediaEntry {
                    path,
                    mime,
                    max_bytes,
                    key: key.clone(),
                },
            );
            inner.id_by_key.insert(key, id.clone());
            inner.order.push_back(id.clone());
            return id;
        }
        format!("{prefix}_{}", self.next_id.fetch_add(1, Ordering::Relaxed))
    }

    pub fn lookup(&self, id: &str, token: &str) -> Option<(PathBuf, &'static str, u64)> {
        if token != self.token {
            return None;
        }
        let guard = self.inner.lock().ok()?;
        guard
            .by_id
            .get(id)
            .map(|e| (e.path.clone(), e.mime, e.max_bytes))
    }

    pub fn build_url(&self, id: &str, version_tag: u64) -> String {
        #[cfg(target_os = "windows")]
        {
            format!(
                "http://stxt-local.localhost/media/{id}?t={}&v={version_tag}",
                self.token
            )
        }
        #[cfg(not(target_os = "windows"))]
        {
            format!(
                "stxt-local://localhost/media/{id}?t={}&v={version_tag}",
                self.token
            )
        }
    }
}

#[derive(Serialize)]
pub struct ImageMediaResult {
    pub url: String,
    pub size_bytes: u64,
    pub mime: String,
}

fn mtime_tag(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[tauri::command]
pub async fn resolve_image_media(
    state: tauri::State<'_, MediaRegistry>,
    path: String,
) -> Result<ImageMediaResult, AppError> {
    let p = PathBuf::from(&path);
    let p_check = p.clone();
    let (size_bytes, vtag, mime) =
        tauri::async_runtime::spawn_blocking(move || -> Result<(u64, u64, &'static str), AppError> {
            let meta = fs::metadata(&p_check).map_err(|e| format!("读取图片信息失败: {e}"))?;
            if !meta.is_file() {
                return Err(AppError::from("目标不是有效图片文件".to_string()));
            }
            if meta.len() > MAX_IMAGE_BYTES {
                return Err(AppError::from("图片超过 50MB 限制".to_string()));
            }
            let mime = detect_image_mime_for_path(&p_check)
                .ok_or_else(|| "不支持的图片格式".to_string())?;
            Ok((meta.len(), mtime_tag(&meta), mime))
        })
        .await
        .map_err(|e| format!("检查图片任务异常: {e}"))??;

    let id = state.register("img", p, mime, MAX_IMAGE_BYTES);
    let url = state.build_url(&id, vtag);
    Ok(ImageMediaResult {
        url,
        size_bytes,
        mime: mime.to_string(),
    })
}

/// PDF 头校验：%PDF- 应出现在文件前 1024 字节内（规范允许前导垃圾）。
pub fn is_pdf_bytes(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(1024)];
    head.windows(5).any(|w| w == b"%PDF-")
}

#[tauri::command]
pub async fn resolve_pdf_media(
    state: tauri::State<'_, MediaRegistry>,
    path: String,
) -> Result<ImageMediaResult, AppError> {
    let p = PathBuf::from(&path);
    let p_check = p.clone();
    let (size_bytes, vtag) =
        tauri::async_runtime::spawn_blocking(move || -> Result<(u64, u64), AppError> {
            let meta = fs::metadata(&p_check).map_err(|e| format!("读取 PDF 信息失败: {e}"))?;
            if !meta.is_file() {
                return Err(AppError::from("目标不是有效 PDF 文件".to_string()));
            }
            if meta.len() > MAX_PDF_BYTES {
                return Err(AppError::from("PDF 超过 200MB 限制".to_string()));
            }
            use std::io::Read as _;
            let mut head = [0u8; 1024];
            let mut file =
                fs::File::open(&p_check).map_err(|e| format!("打开 PDF 失败: {e}"))?;
            let n = file
                .read(&mut head)
                .map_err(|e| format!("读取 PDF 失败: {e}"))?;
            if !is_pdf_bytes(&head[..n]) {
                return Err(AppError::from(
                    "这不是有效的 PDF 文件，或文件已损坏".to_string(),
                ));
            }
            Ok((meta.len(), mtime_tag(&meta)))
        })
        .await
        .map_err(|e| format!("检查 PDF 任务异常: {e}"))??;

    let id = state.register("pdf", p, "application/pdf", MAX_PDF_BYTES);
    let url = state.build_url(&id, vtag);
    Ok(ImageMediaResult {
        url,
        size_bytes,
        mime: "application/pdf".to_string(),
    })
}

#[tauri::command]
pub async fn resolve_custom_font_url(
    app: tauri::AppHandle,
    state: tauri::State<'_, MediaRegistry>,
    file_name: String,
) -> Result<String, AppError> {
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err(AppError::from("非法字体文件名".to_string()));
    }
    let dir = resolve_custom_fonts_dir(&app)?;
    let p = dir.join(&file_name);
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .ok_or_else(|| "不支持的字体格式".to_string())?;
    let mime = font_mime_for_ext(&ext).ok_or_else(|| "不支持的字体格式".to_string())?;

    let p_check = p.clone();
    let vtag = tauri::async_runtime::spawn_blocking(move || -> Result<u64, AppError> {
        let meta = fs::metadata(&p_check).map_err(|e| format!("读取字体信息失败: {e}"))?;
        if meta.len() > MAX_FONT_BYTES {
            return Err(AppError::from("字体文件超过 30MB 限制".to_string()));
        }
        Ok(mtime_tag(&meta))
    })
    .await
    .map_err(|e| format!("检查字体任务异常: {e}"))??;

    let id = state.register("font", p, mime, MAX_FONT_BYTES);
    Ok(state.build_url(&id, vtag))
}

fn parse_media_request(uri: &http::Uri) -> Option<(String, String)> {
    let path = uri.path();
    let id = path.strip_prefix("/media/")?;
    if id.is_empty() || id.contains('/') || id.contains("..") {
        return None;
    }
    let query = uri.query()?;
    let mut token: Option<&str> = None;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "t" {
                token = Some(v);
                break;
            }
        }
    }
    Some((id.to_string(), token?.to_string()))
}

fn error_response(status: u16, msg: &str) -> http::Response<Vec<u8>> {
    http::Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Access-Control-Allow-Origin", "*")
        .body(msg.as_bytes().to_vec())
        .unwrap_or_else(|_| http::Response::new(Vec::new()))
}

pub fn handle_local_media_protocol<R: tauri::Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: http::Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let Some((id, token)) = parse_media_request(request.uri()) else {
        responder.respond(error_response(400, "invalid media request"));
        return;
    };

    let registry = ctx.app_handle().state::<MediaRegistry>();
    let Some((path, mime, max_bytes)) = registry.lookup(&id, &token) else {
        responder.respond(error_response(403, "forbidden"));
        return;
    };

    tauri::async_runtime::spawn_blocking(move || {
        let resp = match fs::metadata(&path) {
            Ok(meta) if meta.len() <= max_bytes => match fs::read(&path) {
                Ok(bytes) => http::Response::builder()
                    .status(200)
                    .header("Content-Type", mime)
                    .header("Cache-Control", "private, max-age=3600")
                    .header("Access-Control-Allow-Origin", "*")
                    .body(bytes)
                    .unwrap_or_else(|_| error_response(500, "response build error")),
                Err(_) => error_response(404, "file read error"),
            },
            Ok(_) => error_response(413, "file too large"),
            Err(_) => error_response(404, "not found"),
        };
        responder.respond(resp);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_media_registry_token_and_lookup() {
        let reg = MediaRegistry::new();
        let id1 = reg.register("img", PathBuf::from("/tmp/a.png"), "image/png", MAX_IMAGE_BYTES);
        let id2 = reg.register("img", PathBuf::from("/tmp/A.PNG"), "image/png", MAX_IMAGE_BYTES);
        assert_eq!(id1, id2);

        // Wrong token must be rejected
        assert!(reg.lookup(&id1, "wrong-token").is_none());

        // Built URL must parse back to matching id & valid token
        let url = reg.build_url(&id1, 12345);
        let uri: http::Uri = url.parse().unwrap();
        let (parsed_id, parsed_token) = parse_media_request(&uri).unwrap();
        assert_eq!(parsed_id, id1);
        let found = reg.lookup(&parsed_id, &parsed_token).unwrap();
        assert_eq!(found.1, "image/png");
    }

    #[test]
    fn test_is_pdf_bytes() {
        assert!(is_pdf_bytes(b"%PDF-1.7\nrest"));
        assert!(is_pdf_bytes(b"junk%PDF-1.4"));
        assert!(!is_pdf_bytes(b"not a pdf"));
        assert!(!is_pdf_bytes(b""));
    }

    #[test]
    fn test_parse_media_request_rejects_traversal() {
        let bad: http::Uri = "http://stxt-local.localhost/media/../etc/passwd?t=abc"
            .parse()
            .unwrap();
        assert!(parse_media_request(&bad).is_none());
    }

    #[test]
    fn test_media_registry_fifo_eviction() {
        let reg = MediaRegistry::new();
        let mut ids = Vec::new();
        for i in 0..=MAX_REGISTRY_ENTRIES {
            ids.push(reg.register(
                "img",
                PathBuf::from(format!("/tmp/file_{i}.png")),
                "image/png",
                MAX_IMAGE_BYTES,
            ));
        }
        let url_first = reg.build_url(&ids[0], 1);
        let uri_first: http::Uri = url_first.parse().unwrap();
        let (first_id, tok) = parse_media_request(&uri_first).unwrap();
        assert!(reg.lookup(&first_id, &tok).is_none());

        let url_last = reg.build_url(ids.last().unwrap(), 1);
        let uri_last: http::Uri = url_last.parse().unwrap();
        let (last_id, tok2) = parse_media_request(&uri_last).unwrap();
        assert!(reg.lookup(&last_id, &tok2).is_some());
    }
}
