#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use chardetng::EncodingDetector;
use encoding_rs::{Encoding, GB18030, GBK, UTF_8};
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

static UPDATE_PAUSED: AtomicBool = AtomicBool::new(false);
static UPDATE_CANCELED: AtomicBool = AtomicBool::new(false);

#[derive(Serialize)]
struct FileReadResult {
    content: String,
    encoding: String,
}

#[derive(Serialize)]
struct UpdateInfo {
    has_update: bool,
    current_version: String,
    latest_version: String,
    download_url: String,
    file_size: u64,
    release_notes: String,
}

#[derive(Serialize, Clone)]
struct UpdateProgress {
    downloaded: u64,
    total: u64,
    percent: f64,
    speed_bps: u64,
    source: String,
    resumed: bool,
    state: String,
}

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
fn get_cli_files() -> Vec<String> {
    std::env::args_os()
        .skip(1)
        .filter_map(|arg| {
            let s = arg.to_string_lossy().into_owned();
            if s.starts_with('-') || s.is_empty() {
                None
            } else {
                Some(s)
            }
        })
        .collect()
}

#[tauri::command]
fn read_text_file(path: String) -> Result<FileReadResult, String> {
    let bytes = fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
    if bytes.is_empty() {
        return Ok(FileReadResult {
            content: String::new(),
            encoding: "UTF-8".to_string(),
        });
    }

    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let (text, _, _) = UTF_8.decode(&bytes[3..]);
        return Ok(FileReadResult {
            content: text.into_owned(),
            encoding: "UTF-8".to_string(),
        });
    }
    if let Ok(s) = std::str::from_utf8(&bytes) {
        return Ok(FileReadResult {
            content: s.to_string(),
            encoding: "UTF-8".to_string(),
        });
    }

    let mut detector = EncodingDetector::new();
    detector.feed(&bytes, true);
    let enc = detector.guess(None, true);
    let (text, _, _) = enc.decode(&bytes);
    Ok(FileReadResult {
        content: text.into_owned(),
        encoding: enc.name().to_string(),
    })
}

#[tauri::command]
fn write_text_file(path: String, content: String, encoding: String) -> Result<(), String> {
    let enc: &'static Encoding = match encoding.to_uppercase().as_str() {
        "GBK" => GBK,
        "GB18030" => GB18030,
        _ => UTF_8,
    };
    let (bytes, _, _) = enc.encode(&content);
    fs::write(&path, &bytes).map_err(|e| format!("保存文件失败: {e}"))
}

#[tauri::command]
fn read_text_file_with_encoding(path: String, encoding: String) -> Result<FileReadResult, String> {
    let bytes = fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
    let enc_upper = encoding.to_uppercase();
    let enc: &'static Encoding = match enc_upper.as_str() {
        "GBK" => GBK,
        "GB18030" => GB18030,
        _ => UTF_8,
    };
    let slice = if enc == UTF_8 && bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &bytes[3..]
    } else {
        &bytes[..]
    };
    let (text, _, _) = enc.decode(slice);
    Ok(FileReadResult {
        content: text.into_owned(),
        encoding: if enc == GBK {
            "GBK".to_string()
        } else if enc == GB18030 {
            "GB18030".to_string()
        } else {
            "UTF-8".to_string()
        },
    })
}

#[derive(Serialize)]
struct ImageReadResult {
    data_url: String,
    size_bytes: u64,
    mime: String,
}

fn image_mime_for_path(path: &std::path::Path) -> Option<&'static str> {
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

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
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
fn read_image_file(path: String) -> Result<ImageReadResult, String> {
    let p = std::path::Path::new(&path);
    let mime = image_mime_for_path(p).ok_or_else(|| "不支持的图片格式".to_string())?;
    let meta = fs::metadata(p).map_err(|e| format!("读取图片信息失败: {e}"))?;
    if meta.len() > 50 * 1024 * 1024 {
        return Err("图片超过 50MB 限制".to_string());
    }
    let bytes = fs::read(p).map_err(|e| format!("读取图片失败: {e}"))?;
    let b64 = encode_base64(&bytes);
    Ok(ImageReadResult {
        data_url: format!("data:{mime};base64,{b64}"),
        size_bytes: meta.len(),
        mime: mime.to_string(),
    })
}

#[tauri::command]
fn list_sibling_images(path: String) -> Result<Vec<String>, String> {
    let p = std::path::Path::new(&path);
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
    items.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
    Ok(items)
}

#[derive(Serialize)]
struct CustomFontInfo {
    name: String,
    file_name: String,
    ext: String,
}

fn font_mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "ttf" => Some("font/ttf"),
        "otf" => Some("font/otf"),
        "woff2" => Some("font/woff2"),
        "woff" => Some("font/woff"),
        _ => None,
    }
}

fn custom_fonts_dir() -> Result<std::path::PathBuf, String> {
    let exe_dir = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .parent()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| "无法定位程序目录".to_string())?;
    let dir = exe_dir.join("fonts");
    fs::create_dir_all(&dir).map_err(|e| format!("创建字体目录失败: {e}"))?;
    Ok(dir)
}

#[tauri::command]
fn import_custom_font(source_path: String) -> Result<CustomFontInfo, String> {
    let src = std::path::Path::new(&source_path);
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .ok_or_else(|| "不支持的字体文件格式".to_string())?;
    if font_mime_for_ext(&ext).is_none() {
        return Err("仅支持 .ttf / .otf / .woff2 / .woff 字体文件".to_string());
    }
    let meta = fs::metadata(src).map_err(|e| format!("读取字体信息失败: {e}"))?;
    if meta.len() > 30 * 1024 * 1024 {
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
    let dir = custom_fonts_dir()?;
    let dest = dir.join(&file_name);
    if dest != src {
        fs::copy(src, &dest).map_err(|e| format!("导入字体失败: {e}"))?;
    }
    Ok(CustomFontInfo {
        name: stem,
        file_name,
        ext,
    })
}

#[tauri::command]
fn list_custom_fonts() -> Result<Vec<CustomFontInfo>, String> {
    let dir = match custom_fonts_dir() {
        Ok(d) => d,
        Err(_) => return Ok(Vec::new()),
    };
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
    list.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(list)
}

#[tauri::command]
fn read_custom_font_data(file_name: String) -> Result<String, String> {
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("非法字体文件名".to_string());
    }
    let dir = custom_fonts_dir()?;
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
}

#[tauri::command]
fn delete_custom_font(file_name: String) -> Result<(), String> {
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("非法字体文件名".to_string());
    }
    let dir = custom_fonts_dir()?;
    let p = dir.join(&file_name);
    if p.exists() {
        fs::remove_file(&p).map_err(|e| format!("删除字体失败: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn check_update() -> Result<UpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(20))
        .build();
    let resp = agent
        .get("https://api.github.com/repos/seerking/Stxt/releases/latest")
        .set("User-Agent", "Stxt-Updater")
        .call()
        .map_err(|e| format!("检查更新失败: {e}"))?;
    let json: serde_json::Value = resp
        .into_json()
        .map_err(|e| format!("解析更新信息失败: {e}"))?;

    let tag = json["tag_name"]
        .as_str()
        .unwrap_or("")
        .trim_start_matches('v')
        .to_string();
    let release_notes = json["body"].as_str().unwrap_or("").trim().to_string();
    let mut download_url = String::new();
    let mut file_size: u64 = 0;
    if let Some(assets) = json["assets"].as_array() {
        for a in assets {
            if a["name"].as_str() == Some("Stxt.exe") {
                if let Some(u) = a["browser_download_url"].as_str() {
                    download_url = u.to_string();
                    file_size = a["size"].as_u64().unwrap_or(0);
                    break;
                }
            }
        }
    }

    let has_update = !tag.is_empty() && tag != current && !download_url.is_empty();
    Ok(UpdateInfo {
        has_update,
        current_version: current,
        latest_version: if tag.is_empty() { "unknown".into() } else { tag },
        download_url,
        file_size,
        release_notes,
    })
}

fn update_part_paths() -> Result<(std::path::PathBuf, std::path::PathBuf, std::path::PathBuf, std::path::PathBuf), String> {
    let exe_path = std::env::current_exe().map_err(|e| e.to_string())?;
    let part_path = exe_path.with_extension("exe.part");
    let meta_path = exe_path.with_extension("exe.part.meta");
    let new_path = exe_path.with_extension("exe.new");
    Ok((exe_path, part_path, meta_path, new_path))
}

#[tauri::command]
fn get_pending_update_progress(download_url: String) -> Result<u64, String> {
    let (_, part_path, meta_path, _) = update_part_paths()?;
    if let Ok(saved_url) = fs::read_to_string(&meta_path) {
        if saved_url.trim() == download_url.trim() {
            if let Ok(meta) = fs::metadata(&part_path) {
                return Ok(meta.len());
            }
        }
    }
    Ok(0)
}

#[tauri::command]
fn pause_update() -> Result<(), String> {
    UPDATE_PAUSED.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
fn cancel_update() -> Result<(), String> {
    UPDATE_CANCELED.store(true, Ordering::SeqCst);
    if let Ok((_, part_path, meta_path, new_path)) = update_part_paths() {
        let _ = fs::remove_file(part_path);
        let _ = fs::remove_file(meta_path);
        let _ = fs::remove_file(new_path);
    }
    Ok(())
}

#[tauri::command]
async fn install_update(
    app: tauri::AppHandle,
    download_url: String,
    expected_size: Option<u64>,
    route_mode: Option<String>,
) -> Result<String, String> {
    use tauri::Emitter;

    UPDATE_PAUSED.store(false, Ordering::SeqCst);
    UPDATE_CANCELED.store(false, Ordering::SeqCst);

    let mode = route_mode.unwrap_or_else(|| "auto".to_string());
    let expected = expected_size.unwrap_or(0);

    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let (exe_path, part_path, meta_path, tmp_exe) = update_part_paths()?;

        // 若目标下载链接变化，清理旧断点文件
        let mut existing_len: u64 = 0;
        if let Ok(saved_url) = fs::read_to_string(&meta_path) {
            if saved_url.trim() == download_url.trim() {
                if let Ok(meta) = fs::metadata(&part_path) {
                    existing_len = meta.len();
                }
            } else {
                let _ = fs::remove_file(&part_path);
            }
        } else {
            let _ = fs::remove_file(&part_path);
        }
        let _ = fs::write(&meta_path, download_url.trim());

        let candidates: Vec<(String, String)> = match mode.as_str() {
            "mirror" => vec![
                ("ghfast.top".into(), format!("https://ghfast.top/{download_url}")),
                ("ghproxy.net".into(), format!("https://ghproxy.net/{download_url}")),
            ],
            "direct" => vec![("GitHub 直连".into(), download_url.clone())],
            _ => vec![
                ("ghfast.top".into(), format!("https://ghfast.top/{download_url}")),
                ("ghproxy.net".into(), format!("https://ghproxy.net/{download_url}")),
                ("GitHub 直连".into(), download_url.clone()),
            ],
        };

        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(12))
            .timeout_read(Duration::from_secs(30))
            .build();

        let mut downloaded_total = existing_len;
        let mut total_size = expected;
        let mut last_err = String::new();
        let mut completed = expected > 0 && downloaded_total == expected;

        if !completed {
            for (source_name, url) in candidates {
                if UPDATE_CANCELED.load(Ordering::SeqCst) {
                    let _ = fs::remove_file(&part_path);
                    let _ = fs::remove_file(&meta_path);
                    let _ = app.emit(
                        "update-progress",
                        UpdateProgress {
                            downloaded: 0,
                            total: total_size,
                            percent: 0.0,
                            speed_bps: 0,
                            source: source_name,
                            resumed: false,
                            state: "canceled".into(),
                        },
                    );
                    return Ok("canceled".into());
                }

                let mut req = agent.get(&url).set("User-Agent", "Stxt-Updater");
                let wants_resume = downloaded_total > 0;
                if wants_resume {
                    req = req.set("Range", &format!("bytes={downloaded_total}-"));
                }

                let resp = match req.call() {
                    Ok(r) => r,
                    Err(e) => {
                        last_err = format!("{source_name}: {e}");
                        continue;
                    }
                };

                let status = resp.status();
                let is_partial = status == 206 && wants_resume;
                if !is_partial {
                    // 服务端不支持 Range 或首次下载，从头写入
                    downloaded_total = 0;
                }

                if let Some(cl) = resp.header("Content-Length").and_then(|v| v.parse::<u64>().ok()) {
                    if is_partial {
                        total_size = downloaded_total + cl;
                    } else if cl > 0 {
                        total_size = cl;
                    }
                }

                let mut file = if is_partial {
                    OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&part_path)
                        .map_err(|e| format!("打开断点文件失败: {e}"))?
                } else {
                    OpenOptions::new()
                        .create(true)
                        .write(true)
                        .truncate(true)
                        .open(&part_path)
                        .map_err(|e| format!("创建临时文件失败: {e}"))?
                };

                let mut reader = resp.into_reader();
                let mut chunk = [0u8; 65536];
                let mut last_emit = Instant::now();
                let mut bytes_since_emit: u64 = 0;

                // 立即推送一次起始状态
                let init_pct = if total_size > 0 {
                    (downloaded_total as f64 / total_size as f64) * 100.0
                } else {
                    0.0
                };
                let _ = app.emit(
                    "update-progress",
                    UpdateProgress {
                        downloaded: downloaded_total,
                        total: total_size,
                        percent: init_pct.min(100.0),
                        speed_bps: 0,
                        source: source_name.clone(),
                        resumed: is_partial,
                        state: "downloading".into(),
                    },
                );

                let mut stream_ok = true;
                loop {
                    if UPDATE_CANCELED.load(Ordering::SeqCst) {
                        drop(file);
                        let _ = fs::remove_file(&part_path);
                        let _ = fs::remove_file(&meta_path);
                        let _ = app.emit(
                            "update-progress",
                            UpdateProgress {
                                downloaded: 0,
                                total: total_size,
                                percent: 0.0,
                                speed_bps: 0,
                                source: source_name.clone(),
                                resumed: false,
                                state: "canceled".into(),
                            },
                        );
                        return Ok("canceled".into());
                    }

                    if UPDATE_PAUSED.load(Ordering::SeqCst) {
                        let _ = file.flush();
                        let pct = if total_size > 0 {
                            (downloaded_total as f64 / total_size as f64) * 100.0
                        } else {
                            0.0
                        };
                        let _ = app.emit(
                            "update-progress",
                            UpdateProgress {
                                downloaded: downloaded_total,
                                total: total_size,
                                percent: pct.min(100.0),
                                speed_bps: 0,
                                source: source_name.clone(),
                                resumed: is_partial,
                                state: "paused".into(),
                            },
                        );
                        return Ok("paused".into());
                    }

                    match reader.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            file.write_all(&chunk[..n])
                                .map_err(|e| format!("写入更新文件失败: {e}"))?;
                            downloaded_total += n as u64;
                            bytes_since_emit += n as u64;

                            let elapsed = last_emit.elapsed();
                            if elapsed >= Duration::from_millis(100) {
                                let secs = elapsed.as_secs_f64().max(0.001);
                                let speed_bps = (bytes_since_emit as f64 / secs) as u64;
                                let pct = if total_size > 0 {
                                    (downloaded_total as f64 / total_size as f64) * 100.0
                                } else {
                                    0.0
                                };
                                let _ = app.emit(
                                    "update-progress",
                                    UpdateProgress {
                                        downloaded: downloaded_total,
                                        total: total_size,
                                        percent: pct.min(100.0),
                                        speed_bps,
                                        source: source_name.clone(),
                                        resumed: is_partial,
                                        state: "downloading".into(),
                                    },
                                );
                                last_emit = Instant::now();
                                bytes_since_emit = 0;
                            }
                        }
                        Err(e) => {
                            let _ = file.flush();
                            last_err = format!("{source_name} 中断: {e}");
                            stream_ok = false;
                            break;
                        }
                    }
                }

                let _ = file.flush();

                if stream_ok {
                    let size_valid = if total_size > 0 {
                        downloaded_total >= total_size
                    } else {
                        downloaded_total > 1_000_000
                    };
                    if size_valid {
                        completed = true;
                        let _ = app.emit(
                            "update-progress",
                            UpdateProgress {
                                downloaded: downloaded_total,
                                total: total_size.max(downloaded_total),
                                percent: 100.0,
                                speed_bps: 0,
                                source: source_name,
                                resumed: is_partial,
                                state: "installing".into(),
                            },
                        );
                        break;
                    } else {
                        last_err = format!(
                            "{source_name} 下载不完整（{} / {} 字节），尝试切换线路续传",
                            downloaded_total, total_size
                        );
                    }
                }
            }
        }

        if !completed {
            return Err(format!("下载更新失败（已保留断点，可重试续传）: {last_err}"));
        }

        let _ = fs::remove_file(&meta_path);
        fs::rename(&part_path, &tmp_exe).map_err(|e| format!("准备安装文件失败: {e}"))?;

        #[cfg(target_os = "windows")]
        {
            let bat_path = exe_path.with_extension("update.bat");
            let exe_s = exe_path.to_string_lossy();
            let tmp_s = tmp_exe.to_string_lossy();
            let bat = format!(
                "@echo off\r\ntimeout /t 1 /nobreak >nul\r\nmove /y \"{tmp_s}\" \"{exe_s}\" >nul\r\nstart \"\" \"{exe_s}\"\r\ndel \"%~f0\"\r\n"
            );
            fs::write(&bat_path, bat).map_err(|e| e.to_string())?;
            std::process::Command::new("cmd")
                .args(["/C", &bat_path.to_string_lossy()])
                .spawn()
                .map_err(|e| e.to_string())?;
            std::process::exit(0);
        }

        #[cfg(not(target_os = "windows"))]
        Ok("completed".to_string())
    })
    .await
    .map_err(|e| format!("更新任务异常: {e}"))?
}

#[tauri::command]
fn install_windows_integration() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let exe_str = exe.to_string_lossy().to_string();
        let open_cmd = format!("\"{exe_str}\" \"%1\"");

        let _ = Command::new("reg")
            .args(["add", r"HKCU\Software\Classes\*\shell\OpenWithStxt", "/ve", "/d", "用 Stxt 打开", "/f"])
            .output();
        let _ = Command::new("reg")
            .args(["add", r"HKCU\Software\Classes\*\shell\OpenWithStxt", "/v", "Icon", "/d", &exe_str, "/f"])
            .output();
        let _ = Command::new("reg")
            .args(["add", r"HKCU\Software\Classes\*\shell\OpenWithStxt\command", "/ve", "/d", &open_cmd, "/f"])
            .output();
        return Ok("已注册系统右键菜单（用 Stxt 打开）".to_string());
    }
    #[cfg(not(target_os = "windows"))]
    Ok("仅支持 Windows".to_string())
}

#[tauri::command]
fn uninstall_windows_integration() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        let _ = Command::new("reg")
            .args(["delete", r"HKCU\Software\Classes\*\shell\OpenWithStxt", "/f"])
            .output();
        return Ok("已移除系统右键菜单（用 Stxt 打开）".to_string());
    }
    #[cfg(not(target_os = "windows"))]
    Ok("仅支持 Windows".to_string())
}

fn main() {
    use tauri::{Emitter, Manager};
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let files: Vec<String> = argv
                .into_iter()
                .skip(1)
                .filter(|arg| !arg.starts_with('-') && std::path::Path::new(arg).is_file())
                .collect();
            if !files.is_empty() {
                let _ = app.emit("single-instance-files", files);
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            get_app_version,
            get_cli_files,
            read_text_file,
            read_text_file_with_encoding,
            write_text_file,
            read_image_file,
            list_sibling_images,
            import_custom_font,
            list_custom_fonts,
            read_custom_font_data,
            delete_custom_font,
            check_update,
            get_pending_update_progress,
            pause_update,
            cancel_update,
            install_update,
            install_windows_integration,
            uninstall_windows_integration
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
