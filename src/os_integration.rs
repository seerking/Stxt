use anyhow::Result;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::mpsc;

/// Stxt单实例通信地址（仅绑定本机回环 127.0.0.1，极速握手 < 2ms，不依赖额外 Win32 命名管道权限）
const SINGLE_INSTANCE_ADDR: &str = "127.0.0.1:47291";

/// 单实例原子抢占：
/// 先尝试 `TcpListener::bind`（未运行时耗时 < 0.05ms，彻底规避 Windows `connect()` 2.5s TCP SYN 重试延迟！）。
/// - 返回 `Some(rx)`：当前进程是首个实例，已在后台线程监听后续打开请求；
/// - 返回 `None`：已有实例运行，已将文件路径转发给它，当前进程应立即退出。
pub fn acquire_single_instance_or_forward(files: &[PathBuf]) -> Option<mpsc::Receiver<Vec<PathBuf>>> {
    if let Ok(listener) = TcpListener::bind(SINGLE_INSTANCE_ADDR) {
        let (tx, rx) = mpsc::channel::<Vec<PathBuf>>();
        std::thread::Builder::new()
            .name("Stxt-single-instance".to_string())
            .spawn(move || {
                for conn in listener.incoming().flatten() {
                    let mut reader = BufReader::new(conn);
                    let mut line = String::new();
                    if reader.read_line(&mut line).is_ok() {
                        let paths: Vec<PathBuf> = serde_json::from_str::<Vec<String>>(line.trim())
                            .unwrap_or_default()
                            .into_iter()
                            .map(PathBuf::from)
                            .collect();
                        let _ = tx.send(paths);
                    }
                }
            })
            .ok();
        return Some(rx);
    }

    // 端口已被已有实例占用：connect() 会立刻在 < 1ms 内连上，转发路径后退出
    if let Ok(mut stream) = TcpStream::connect(SINGLE_INSTANCE_ADDR) {
        let paths: Vec<String> = files
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        if let Ok(json) = serde_json::to_string(&paths) {
            let _ = stream.write_all(json.as_bytes());
            let _ = stream.write_all(b"\n");
            let _ = stream.flush();
        }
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
        let key = format!(r"HKCU\Software\Classes\{ext}\OpenWithProgids");
        let _ = Command::new("reg")
            .args(["add", &key, "/v", "Stxt.Document", "/t", "REG_SZ", "/d", "", "/f"])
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
