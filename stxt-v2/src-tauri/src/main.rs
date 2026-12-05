#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use chardetng::EncodingDetector;
use encoding_rs::{Encoding, GB18030, GBK, UTF_8};
use serde::Serialize;
use std::fs;
use std::io::Read;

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
fn check_update() -> Result<UpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let resp = ureq::get("https://api.github.com/repos/seerking/Stxt/releases/latest")
        .set("User-Agent", "Stxt-Updater")
        .call()
        .map_err(|e| format!("检查更新失败: {e}"))?;
    let json: serde_json::Value = resp
        .into_json()
        .map_err(|e| format!("解析更新信息失败: {e}"))?;

    let tag = json["tag_name"].as_str().unwrap_or("").trim_start_matches('v').to_string();
    let mut download_url = String::new();
    if let Some(assets) = json["assets"].as_array() {
        for a in assets {
            if a["name"].as_str() == Some("Stxt.exe") {
                if let Some(u) = a["browser_download_url"].as_str() {
                    download_url = u.to_string();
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
    })
}

#[tauri::command]
fn install_update(download_url: String) -> Result<String, String> {
    let exe_path = std::env::current_exe().map_err(|e| e.to_string())?;
    let tmp_exe = exe_path.with_extension("exe.new");

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(60))
        .build();

    let candidates = vec![
        format!("https://ghfast.top/{download_url}"),
        format!("https://ghproxy.net/{download_url}"),
        download_url.clone(),
    ];

    let mut buf = Vec::new();
    let mut last_err = String::new();
    let mut downloaded = false;

    for url in candidates {
        match agent.get(&url).set("User-Agent", "Stxt-Updater").call() {
            Ok(resp) => {
                buf.clear();
                match resp.into_reader().read_to_end(&mut buf) {
                    Ok(_) if buf.len() > 1_000_000 => {
                        downloaded = true;
                        break;
                    }
                    Ok(_) => {
                        last_err = format!("下载内容异常（大小仅 {} 字节）", buf.len());
                    }
                    Err(e) => {
                        last_err = format!("读取更新包失败: {e}");
                    }
                }
            }
            Err(e) => {
                last_err = format!("{e}");
            }
        }
    }

    if !downloaded {
        return Err(format!("下载更新失败（已尝试加速镜像与直连）: {last_err}"));
    }

    fs::write(&tmp_exe, &buf).map_err(|e| format!("写入临时文件失败: {e}"))?;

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
    Ok("已下载更新".to_string())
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
            write_text_file,
            check_update,
            install_update,
            install_windows_integration
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
