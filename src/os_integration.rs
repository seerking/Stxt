use crate::session::app_data_dir;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Serialize, Deserialize)]
struct InstanceLockInfo {
    port: u16,
    token: String,
}

#[derive(Serialize, Deserialize)]
struct InstanceForwardMsg {
    token: String,
    paths: Vec<String>,
}

fn generate_handshake_token() -> String {
    let mut hasher = DefaultHasher::new();
    std::process::id().hash(&mut hasher);
    if let Ok(d) = SystemTime::now().duration_since(UNIX_EPOCH) {
        d.as_nanos().hash(&mut hasher);
    }
    format!("{:016x}", hasher.finish())
}

#[cfg(target_os = "windows")]
fn try_acquire_named_mutex() -> Option<usize> {
    extern "system" {
        fn CreateMutexW(
            lp_mutex_attributes: *const std::ffi::c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> usize;
        fn GetLastError() -> u32;
        fn CloseHandle(h_object: usize) -> i32;
    }
    const ERROR_ALREADY_EXISTS: u32 = 183;
    let name: Vec<u16> = "Local\\Stxt_SingleInstance_Mutex\0"
        .encode_utf16()
        .collect();
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 1, name.as_ptr());
        if handle == 0 {
            return None;
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            CloseHandle(handle);
            return None;
        }
        Some(handle)
    }
}

#[cfg(not(target_os = "windows"))]
fn try_acquire_named_mutex() -> Option<usize> {
    Some(1)
}

/// 单实例原子抢占：
/// Windows 下使用命名互斥体 (`Local\Stxt_SingleInstance_Mutex`) 判定首个实例，
/// 并通过随机本地回环端口 + 握手令牌转发文件路径，避免固定端口被其它程序占用时误发数据。
pub fn acquire_single_instance_or_forward(files: &[PathBuf]) -> Option<mpsc::Receiver<Vec<PathBuf>>> {
    let lock_path = app_data_dir().join("instance.lock");

    if let Some(_mutex_handle) = try_acquire_named_mutex() {
        if let Ok(listener) = TcpListener::bind("127.0.0.1:0") {
            let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
            let token = generate_handshake_token();
            if port != 0 {
                let info = InstanceLockInfo {
                    port,
                    token: token.clone(),
                };
                if let Ok(json) = serde_json::to_string(&info) {
                    let _ = std::fs::write(&lock_path, json);
                }
            }
            let (tx, rx) = mpsc::channel::<Vec<PathBuf>>();
            std::thread::Builder::new()
                .name("Stxt-single-instance".to_string())
                .spawn(move || {
                    // 保持 _mutex_handle 在进程生命周期内有效，避免其它实例重复抢占
                    let _keep_mutex = _mutex_handle;
                    for conn in listener.incoming().flatten() {
                        let mut reader = BufReader::new(conn);
                        let mut line = String::new();
                        if reader.read_line(&mut line).is_ok() {
                            if let Ok(msg) = serde_json::from_str::<InstanceForwardMsg>(line.trim()) {
                                if msg.token == token {
                                    let paths: Vec<PathBuf> =
                                        msg.paths.into_iter().map(PathBuf::from).collect();
                                    let _ = tx.send(paths);
                                }
                            }
                        }
                    }
                })
                .ok();
            return Some(rx);
        }
        return None;
    }

    // 已有实例运行：等待锁文件就绪并校验握手令牌后转发路径
    for _ in 0..10 {
        if let Ok(content) = std::fs::read_to_string(&lock_path) {
            if let Ok(info) = serde_json::from_str::<InstanceLockInfo>(&content) {
                let addr = format!("127.0.0.1:{}", info.port);
                if let Ok(mut stream) = TcpStream::connect(&addr) {
                    let msg = InstanceForwardMsg {
                        token: info.token,
                        paths: files
                            .iter()
                            .map(|p| p.to_string_lossy().into_owned())
                            .collect(),
                    };
                    if let Ok(json) = serde_json::to_string(&msg) {
                        let _ = stream.write_all(json.as_bytes());
                        let _ = stream.write_all(b"\n");
                        let _ = stream.flush();
                    }
                    break;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    None
}

/// Stxt明确关联的轻量格式清单。
/// 严禁包含 .doc/.docx/.xls/.xlsx/.ppt/.pptx，Office 文档一律保留给 WPS 处理！
pub const ASSOCIATED_EXTENSIONS: &[&str] = &[
    ".txt", ".md", ".markdown", ".html", ".htm", ".csv", ".json", ".log", ".pdf", ".png", ".jpg",
    ".jpeg", ".gif", ".webp", ".bmp",
];

/// 在当前用户注册表 (HKCU\Software\Classes) 安装右键菜单「用Stxt 打开」与轻量格式文件关联。
/// 无需管理员权限，且绝不触碰任何 Office 格式 (.docx/.xlsx/.pptx)。
#[cfg(target_os = "windows")]
fn icon_index_for_ext(ext: &str) -> usize {
    match ext.to_ascii_lowercase().as_str() {
        ".txt" => 1,
        ".md" | ".markdown" | ".mdown" => 2,
        ".pdf" => 3,
        ".json" | ".jsonl" => 4,
        ".html" | ".htm" => 5,
        ".css" => 6,
        ".js" => 7,
        ".ts" => 8,
        ".py" => 9,
        ".php" => 10,
        ".sql" => 11,
        ".xml" => 12,
        ".yaml" | ".yml" => 13,
        ".ini" | ".conf" | ".cfg" | ".toml" => 14,
        ".csv" | ".tsv" => 15,
        ".log" => 16,
        ".png" => 17,
        ".jpg" | ".jpeg" | ".bmp" | ".gif" | ".webp" => 18,
        ".svg" => 19,
        ".rtf" => 20,
        ".epub" => 21,
        _ => 22,
    }
}

#[cfg(target_os = "windows")]
pub fn install_windows_integration() -> Result<String> {
    use std::process::Command;

    let exe = std::env::current_exe()?;
    let exe_str = exe.to_string_lossy().to_string();
    let open_cmd = format!("\"{exe_str}\" \"%1\"");

    // 1. 注册右键菜单：任意文件右键 -> 用Stxt 打开
    reg_add(
        r"HKCU\Software\Classes\*\shell\OpenWithStxt",
        None,
        "用Stxt 打开",
    )?;
    reg_add(
        r"HKCU\Software\Classes\*\shell\OpenWithStxt",
        Some("Icon"),
        &exe_str,
    )?;
    reg_add(
        r"HKCU\Software\Classes\*\shell\OpenWithStxt\command",
        None,
        &open_cmd,
    )?;

    // 2. 注册 ProgID: Stxt.Document
    reg_add(
        r"HKCU\Software\Classes\Stxt.Document",
        None,
        "Stxt 文档",
    )?;
    reg_add(
        r"HKCU\Software\Classes\Stxt.Document\shell\open\command",
        None,
        &open_cmd,
    )?;

    // 3. 在 OpenWithProgids 中注册轻量格式（温和关联，不暴力劫持系统默认值，且严禁关联 docx/xlsx/pptx）
    for ext in ASSOCIATED_EXTENSIONS {
        let ext_clean = ext.trim_start_matches('.');
        let prog_id = format!("Stxt.Doc.{ext_clean}");
        let prog_key = format!(r"HKCU\Software\Classes\{prog_id}");
        let icon_idx = icon_index_for_ext(ext);
        let icon_val = format!("{exe_str},{icon_idx}");
        let _ = reg_add(&prog_key, None, &format!("Stxt {ext_clean} 文档"));
        let _ = reg_add(&format!(r"{prog_key}\DefaultIcon"), None, &icon_val);
        let _ = reg_add(&format!(r"{prog_key}\shell\open\command"), None, &open_cmd);

        let key = format!(r"HKCU\Software\Classes\{ext}\OpenWithProgids");
        let _ = Command::new("reg")
            .args(["add", &key, "/v", &prog_id, "/t", "REG_SZ", "/d", "", "/f"])
            .output();
    }

    notify_shell_assoc_changed();

    Ok(format!(
        "已注册右键菜单与 {} 种轻量格式关联（已跳过 Office 文档，保留给 WPS）",
        ASSOCIATED_EXTENSIONS.len()
    ))
}

#[cfg(target_os = "windows")]
pub fn uninstall_windows_integration() -> Result<String> {
    use std::process::Command;
    let _ = Command::new("reg")
        .args(["delete", r"HKCU\Software\Classes\*\shell\OpenWithStxt", "/f"])
        .output();
    let _ = Command::new("reg")
        .args(["delete", r"HKCU\Software\Classes\Stxt.Document", "/f"])
        .output();
    for ext in ASSOCIATED_EXTENSIONS {
        let key = format!(r"HKCU\Software\Classes\{ext}\OpenWithProgids");
        let _ = Command::new("reg")
            .args(["delete", &key, "/v", "Stxt.Document", "/f"])
            .output();
    }
    notify_shell_assoc_changed();
    Ok("已移除Stxt右键菜单与文件关联，并已通知系统刷新还原原文件图标".to_string())
}

#[cfg(target_os = "windows")]
fn notify_shell_assoc_changed() {
    extern "system" {
        fn SHChangeNotify(wEventId: i32, uFlags: u32, dwItem1: usize, dwItem2: usize);
    }
    const SHCNE_ASSOCCHANGED: i32 = 0x08000000;
    const SHCNF_IDLIST: u32 = 0x0000;
    unsafe {
        SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, 0, 0);
    }
}

#[cfg(target_os = "windows")]
fn reg_add(key: &str, value_name: Option<&str>, data: &str) -> Result<()> {
    use std::process::Command;
    let mut cmd = Command::new("reg");
    cmd.arg("add").arg(key);
    match value_name {
        Some(name) => {
            cmd.arg("/v").arg(name);
        }
        None => {
            cmd.arg("/ve");
        }
    }
    cmd.args(["/t", "REG_SZ", "/d", data, "/f"]);
    let out = cmd.output()?;
    if !out.status.success() {
        return Err(anyhow::anyhow!(
            "reg add failed: {}",
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub fn install_windows_integration() -> Result<String> {
    Ok("仅 Windows 支持注册表集成".to_string())
}

#[cfg(not(target_os = "windows"))]
pub fn uninstall_windows_integration() -> Result<String> {
    Ok("仅 Windows 支持注册表集成".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_never_associates_office_extensions() {
        for forbidden in [".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".wps"] {
            assert!(
                !ASSOCIATED_EXTENSIONS.contains(&forbidden),
                "Office extension {forbidden} must never be associated!"
            );
        }
        assert!(ASSOCIATED_EXTENSIONS.contains(&".txt"));
        assert!(ASSOCIATED_EXTENSIONS.contains(&".md"));
        assert!(ASSOCIATED_EXTENSIONS.contains(&".html"));
        assert!(ASSOCIATED_EXTENSIONS.contains(&".pdf"));
        assert!(ASSOCIATED_EXTENSIONS.contains(&".png"));
    }
}
