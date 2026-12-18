use crate::error::AppError;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const RELEASE_URL_PREFIX: &str = "https://github.com/seerking/Stxt/releases/download/";
const GITHUB_LATEST_API: &str = "https://api.github.com/repos/seerking/Stxt/releases/latest";

#[derive(Clone, Debug)]
pub struct VerifiedRelease {
    pub version: String,
    pub download_url: String,
    pub sha256_url: Option<String>,
    pub expected_sha256: Option<String>,
    pub file_size: u64,
}

pub struct UpdateState {
    pub paused: AtomicBool,
    pub canceled: AtomicBool,
    pub running: AtomicBool,
    pub verified: Mutex<Option<VerifiedRelease>>,
}

impl Default for UpdateState {
    fn default() -> Self {
        Self {
            paused: AtomicBool::new(false),
            canceled: AtomicBool::new(false),
            running: AtomicBool::new(false),
            verified: Mutex::new(None),
        }
    }
}

struct RunningGuard<'a>(&'a AtomicBool);
impl Drop for RunningGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(Serialize)]
pub struct UpdateInfo {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: String,
    pub download_url: String,
    pub file_size: u64,
    pub release_notes: String,
    pub sha256_available: bool,
}

#[derive(Serialize, Clone)]
pub struct UpdateProgress {
    pub downloaded: u64,
    pub total: u64,
    pub percent: f64,
    pub speed_bps: u64,
    pub source: String,
    pub resumed: bool,
    pub state: String,
}

pub fn is_allowed_release_url(url: &str, expected_filename: &str) -> bool {
    let trimmed = url.trim();
    if !trimmed.starts_with(RELEASE_URL_PREFIX) {
        return false;
    }
    if trimmed.contains("..")
        || trimmed.contains('\\')
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"' || c == '\'')
    {
        return false;
    }
    let rest = &trimmed[RELEASE_URL_PREFIX.len()..];
    let mut parts = rest.split('/');
    let tag = match parts.next() {
        Some(t) if !t.is_empty() => t,
        _ => return false,
    };
    let file = match parts.next() {
        Some(f) => f,
        None => return false,
    };
    if parts.next().is_some() {
        return false;
    }
    tag.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        && file == expected_filename
}

fn parse_semver(ver: &str) -> Option<(u64, u64, u64, Option<String>)> {
    let clean = ver.trim().trim_start_matches('v').trim_start_matches('V');
    let (core, pre) = match clean.split_once('-') {
        Some((c, p)) => (c, Some(p.to_string())),
        None => (clean, None),
    };
    let mut nums = core.split('.');
    let major = nums.next()?.parse::<u64>().ok()?;
    let minor = nums.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = nums.next().unwrap_or("0").parse::<u64>().ok()?;
    if nums.next().is_some() {
        return None;
    }
    Some((major, minor, patch, pre))
}

pub fn is_newer_version(latest: &str, current: &str) -> bool {
    let (l, c) = match (parse_semver(latest), parse_semver(current)) {
        (Some(l), Some(c)) => (l, c),
        _ => return false,
    };
    match (l.0, l.1, l.2).cmp(&(c.0, c.1, c.2)) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Equal => match (&l.3, &c.3) {
            (None, Some(_)) => true,       // 正式版 > 预发布版
            (Some(_), None) => false,      // 预发布版 < 正式版
            (Some(lp), Some(cp)) => lp > cp,
            (None, None) => false,
        },
    }
}

pub fn parse_sha256_for_asset(sums_text: &str, asset_name: &str) -> Option<String> {
    for line in sums_text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let hash = match parts.next() {
            Some(h) => h.to_ascii_lowercase(),
            None => continue,
        };
        let name = match parts.next() {
            Some(n) => n.trim_start_matches('*'),
            None => continue,
        };
        if hash.len() == 64
            && hash.chars().all(|c| c.is_ascii_hexdigit())
            && name.eq_ignore_ascii_case(asset_name)
        {
            return Some(hash);
        }
    }
    None
}

fn sha256_file_hex(path: &Path) -> Result<String, AppError> {
    let mut f = File::open(path).map_err(|e| format!("打开待校验文件失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("读取待校验文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn fetch_sha256_from_github(agent: &ureq::Agent, sha256_url: &str) -> Result<String, AppError> {
    if !is_allowed_release_url(sha256_url, "SHA256SUMS.txt") {
        return Err(AppError::from("非法的校验和下载地址".to_string()));
    }
    let resp = agent
        .get(sha256_url)
        .set("User-Agent", "Stxt-Updater")
        .call()
        .map_err(|e| format!("获取官方 SHA256SUMS.txt 失败: {e}"))?;
    let text = resp
        .into_string()
        .map_err(|e| format!("读取 SHA256SUMS.txt 失败: {e}"))?;
    parse_sha256_for_asset(&text, "Stxt.exe")
        .ok_or_else(|| "SHA256SUMS.txt 中未找到 Stxt.exe 的有效校验值".to_string()).map_err(AppError::from)
}

fn update_part_paths() -> Result<(PathBuf, PathBuf, PathBuf, PathBuf), AppError> {
    let exe_path = std::env::current_exe().map_err(|e| e.to_string())?;
    let part_path = exe_path.with_extension("exe.part");
    let meta_path = exe_path.with_extension("exe.part.meta");
    let new_path = exe_path.with_extension("exe.new");
    Ok((exe_path, part_path, meta_path, new_path))
}

fn check_exe_dir_writable(exe_path: &Path) -> Result<(), AppError> {
    let dir = exe_path
        .parent()
        .ok_or_else(|| "无法定位程序所在目录".to_string())?;
    let probe = dir.join(format!(".stxt-upd-probe-{}", std::process::id()));
    match File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            Ok(())
        }
        Err(_) => Err(AppError::from(
            "当前程序目录无写入权限（例如 Program Files），请以管理员运行或前往 GitHub Releases 手动更新"
                .to_string(),
        )),
    }
}

#[tauri::command]
pub async fn check_update(state: tauri::State<'_, UpdateState>) -> Result<UpdateInfo, AppError> {
    let info_and_rel = tauri::async_runtime::spawn_blocking(move || -> Result<(UpdateInfo, Option<VerifiedRelease>), AppError> {
        let current = env!("CARGO_PKG_VERSION").to_string();
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(Duration::from_secs(20))
            .build();
        let resp = agent
            .get(GITHUB_LATEST_API)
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
        let mut sha256_url: Option<String> = None;
        let mut file_size: u64 = 0;

        if let Some(assets) = json["assets"].as_array() {
            for a in assets {
                let name = a["name"].as_str().unwrap_or("");
                if name == "Stxt.exe" {
                    if let Some(u) = a["browser_download_url"].as_str() {
                        if is_allowed_release_url(u, "Stxt.exe") {
                            download_url = u.to_string();
                            file_size = a["size"].as_u64().unwrap_or(0);
                        }
                    }
                } else if name.eq_ignore_ascii_case("SHA256SUMS.txt") {
                    if let Some(u) = a["browser_download_url"].as_str() {
                        if is_allowed_release_url(u, "SHA256SUMS.txt") {
                            sha256_url = Some(u.to_string());
                        }
                    }
                }
            }
        }

        let has_update =
            !tag.is_empty() && is_newer_version(&tag, &current) && !download_url.is_empty();

        let expected_sha256 = if has_update {
            sha256_url
                .as_deref()
                .and_then(|u| fetch_sha256_from_github(&agent, u).ok())
        } else {
            None
        };

        let verified = if has_update {
            Some(VerifiedRelease {
                version: tag.clone(),
                download_url: download_url.clone(),
                sha256_url: sha256_url.clone(),
                expected_sha256: expected_sha256.clone(),
                file_size,
            })
        } else {
            None
        };

        Ok((
            UpdateInfo {
                has_update,
                current_version: current,
                latest_version: if tag.is_empty() { "unknown".into() } else { tag },
                download_url,
                file_size,
                release_notes,
                sha256_available: expected_sha256.is_some() || sha256_url.is_some(),
            },
            verified,
        ))
    })
    .await
    .map_err(|e| format!("检查更新任务异常: {e}"))??;

    if let Ok(mut slot) = state.verified.lock() {
        *slot = info_and_rel.1;
    }
    Ok(info_and_rel.0)
}

#[tauri::command]
pub fn get_pending_update_progress(download_url: String) -> Result<u64, AppError> {
    if !is_allowed_release_url(&download_url, "Stxt.exe") {
        return Ok(0);
    }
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
pub fn pause_update(state: tauri::State<'_, UpdateState>) -> Result<(), AppError> {
    state.paused.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub fn cancel_update(state: tauri::State<'_, UpdateState>) -> Result<(), AppError> {
    state.canceled.store(true, Ordering::SeqCst);
    // 仅在下载线程未运行时直接删文件，避免 Windows 上共享句柄锁导致删除失败；
    // 若正在下载，下载循环会立即 drop 文件句柄并负责清理。
    if !state.running.load(Ordering::SeqCst) {
        if let Ok((_, part_path, meta_path, new_path)) = update_part_paths() {
            let _ = fs::remove_file(part_path);
            let _ = fs::remove_file(meta_path);
            let _ = fs::remove_file(new_path);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn install_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, UpdateState>,
    download_url: String,
    expected_size: Option<u64>,
    route_mode: Option<String>,
) -> Result<String, AppError> {
    use tauri::Emitter;

    if !is_allowed_release_url(&download_url, "Stxt.exe") {
        return Err(AppError::from("拒绝下载：非官方 GitHub Release 更新地址".to_string()));
    }

    if state
        .running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(AppError::from("更新下载任务已在运行中".to_string()));
    }

    state.paused.store(false, Ordering::SeqCst);
    state.canceled.store(false, Ordering::SeqCst);

    let cached_release = state.verified.lock().ok().and_then(|g| g.clone());
    let mode = route_mode.unwrap_or_else(|| "auto".to_string());
    let expected = expected_size.unwrap_or(0);

    let app_handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<String, AppError> {
        use tauri::Manager;
        let upd_state = app_handle.state::<UpdateState>();
        let _guard = RunningGuard(&upd_state.running);

        let (exe_path, part_path, meta_path, tmp_exe) = update_part_paths()?;
        check_exe_dir_writable(&exe_path)?;

        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(12))
            .timeout_read(Duration::from_secs(30))
            .build();

        // 强制从 GitHub 官方获取 SHA256（绝不信任第三方镜像提供的哈希）
        let expected_sha256 = if let Some(rel) = cached_release
            .as_ref()
            .filter(|r| r.download_url == download_url.trim())
        {
            match &rel.expected_sha256 {
                Some(h) => h.clone(),
                None => {
                    let sums_url = rel
                        .sha256_url
                        .clone()
                        .unwrap_or_else(|| download_url.trim().replace("/Stxt.exe", "/SHA256SUMS.txt"));
                    fetch_sha256_from_github(&agent, &sums_url)?
                }
            }
        } else {
            let sums_url = download_url.trim().replace("/Stxt.exe", "/SHA256SUMS.txt");
            fetch_sha256_from_github(&agent, &sums_url)?
        };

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

        let mut downloaded_total = existing_len;
        let mut total_size = expected;
        let mut last_err = String::new();
        let mut completed = expected > 0 && downloaded_total == expected;

        if !completed {
            for (source_name, url) in candidates {
                if upd_state.canceled.load(Ordering::SeqCst) {
                    let _ = fs::remove_file(&part_path);
                    let _ = fs::remove_file(&meta_path);
                    let _ = app_handle.emit(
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
                    downloaded_total = 0;
                }

                if let Some(cl) = resp
                    .header("Content-Length")
                    .and_then(|v| v.parse::<u64>().ok())
                {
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

                let init_pct = if total_size > 0 {
                    (downloaded_total as f64 / total_size as f64) * 100.0
                } else {
                    0.0
                };
                let _ = app_handle.emit(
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
                    if upd_state.canceled.load(Ordering::SeqCst) {
                        drop(file);
                        let _ = fs::remove_file(&part_path);
                        let _ = fs::remove_file(&meta_path);
                        let _ = app_handle.emit(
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

                    if upd_state.paused.load(Ordering::SeqCst) {
                        let _ = file.flush();
                        let pct = if total_size > 0 {
                            (downloaded_total as f64 / total_size as f64) * 100.0
                        } else {
                            0.0
                        };
                        let _ = app_handle.emit(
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
                                let _ = app_handle.emit(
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
                drop(file);

                if stream_ok {
                    let size_valid = if total_size > 0 {
                        downloaded_total >= total_size
                    } else {
                        downloaded_total > 1_000_000
                    };
                    if size_valid {
                        completed = true;
                        let _ = app_handle.emit(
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
            return Err(AppError::from(format!("下载更新失败（已保留断点，可重试续传）: {last_err}")));
        }

        // 强制 SHA-256 完整性校验，阻断篡改包与损坏包
        let actual_sha256 = sha256_file_hex(&part_path)?;
        if actual_sha256 != expected_sha256 {
            let _ = fs::remove_file(&part_path);
            let _ = fs::remove_file(&meta_path);
            return Err(AppError::from(format!(
                "安装包 SHA-256 校验失败，已拒绝安装并清理文件（期望 {}...，实际 {}...）",
                &expected_sha256[..12],
                &actual_sha256[..12]
            )));
        }

        let _ = fs::remove_file(&meta_path);
        fs::rename(&part_path, &tmp_exe).map_err(|e| format!("准备安装文件失败: {e}"))?;

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;

            let bat_path = exe_path.with_extension("update.bat");
            let exe_s = exe_path.to_string_lossy().replace('%', "%%");
            let tmp_s = tmp_exe.to_string_lossy().replace('%', "%%");
            let bat = format!(
                "@echo off\r\nchcp 65001 >nul\r\nset RETRIES=20\r\n:retry\r\ntimeout /t 1 /nobreak >nul\r\nmove /y \"{tmp_s}\" \"{exe_s}\" >nul 2>&1\r\nif not errorlevel 1 goto done\r\nset /a RETRIES-=1\r\nif %RETRIES% GTR 0 goto retry\r\nexit /b 1\r\n:done\r\nstart \"\" \"{exe_s}\"\r\ndel \"%~f0\"\r\n"
            );
            fs::write(&bat_path, bat).map_err(|e| e.to_string())?;
            std::process::Command::new("cmd")
                .arg("/C")
                .arg(&bat_path)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| e.to_string())?;
            std::process::exit(0)
        }

        #[cfg(not(target_os = "windows"))]
        Ok("completed".to_string())
    })
    .await
    .map_err(|e| format!("更新任务异常: {e}"))?;

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_release_url_allowlist() {
        assert!(is_allowed_release_url(
            "https://github.com/seerking/Stxt/releases/download/v2.0.15/Stxt.exe",
            "Stxt.exe"
        ));
        assert!(is_allowed_release_url(
            "https://github.com/seerking/Stxt/releases/download/v2.0.15/SHA256SUMS.txt",
            "SHA256SUMS.txt"
        ));
        assert!(!is_allowed_release_url(
            "https://evil.example.com/Stxt.exe",
            "Stxt.exe"
        ));
        assert!(!is_allowed_release_url(
            "https://github.com/seerking/Stxt/releases/download/../other/Stxt.exe",
            "Stxt.exe"
        ));
        assert!(!is_allowed_release_url(
            "https://github.com/seerking/Stxt/releases/download/v2.0.15/evil.exe",
            "Stxt.exe"
        ));
    }

    #[test]
    fn test_semver_comparison() {
        assert!(is_newer_version("2.0.16", "2.0.15"));
        assert!(is_newer_version("v2.1.0", "2.0.15"));
        assert!(is_newer_version("2.0.15", "2.0.15-beta.1"));
        assert!(!is_newer_version("2.0.15", "2.0.15"));
        assert!(!is_newer_version("2.0.14", "2.0.15"));
        assert!(!is_newer_version("2.0.15-rc.1", "2.0.15"));
    }

    #[test]
    fn test_parse_sha256_sums() {
        let sample = "\
0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  Stxt-win64-v2.0.15.zip
fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210  Stxt.exe
";
        assert_eq!(
            parse_sha256_for_asset(sample, "Stxt.exe").as_deref(),
            Some("fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210")
        );
        assert!(parse_sha256_for_asset("short_hash  Stxt.exe", "Stxt.exe").is_none());
    }
}
