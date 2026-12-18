use crate::error::AppError;
pub fn is_safe_external_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.len() > 4096
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '"' || c == '\'')
    {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), AppError> {
    if !is_safe_external_url(&url) {
        return Err(AppError::from("仅允许在系统浏览器打开 http / https / mailto 链接".to_string()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            std::process::Command::new("rundll32")
                .args(["url.dll,FileProtocolHandler", url.trim()])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| format!("打开外部链接失败: {e}"))?;
            Ok(())
        }
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg(url.trim())
                .spawn()
                .map_err(|e| format!("打开外部链接失败: {e}"))?;
            Ok(())
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            std::process::Command::new("xdg-open")
                .arg(url.trim())
                .spawn()
                .map_err(|e| format!("打开外部链接失败: {e}"))?;
            Ok(())
        }
    })
    .await
    .map_err(|e| format!("打开链接任务异常: {e}"))?
}

#[tauri::command]
pub async fn install_windows_integration() -> Result<String, AppError> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            use std::process::Command;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;

            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let exe_str = exe.to_string_lossy().to_string();
            let open_cmd = format!("\"{exe_str}\" \"%1\"");

            let steps: [(&[&str], &str); 3] = [
                (
                    &[
                        "add",
                        r"HKCU\Software\Classes\*\shell\OpenWithStxt",
                        "/ve",
                        "/d",
                        "用 Stxt 打开",
                        "/f",
                    ],
                    "写入右键菜单项",
                ),
                (
                    &[
                        "add",
                        r"HKCU\Software\Classes\*\shell\OpenWithStxt",
                        "/v",
                        "Icon",
                        "/d",
                        exe_str.as_str(),
                        "/f",
                    ],
                    "写入菜单图标",
                ),
                (
                    &[
                        "add",
                        r"HKCU\Software\Classes\*\shell\OpenWithStxt\command",
                        "/ve",
                        "/d",
                        open_cmd.as_str(),
                        "/f",
                    ],
                    "写入启动命令",
                ),
            ];

            for (args, label) in steps {
                let out = Command::new("reg")
                    .args(args)
                    .creation_flags(CREATE_NO_WINDOW)
                    .output()
                    .map_err(|e| format!("{label}失败: {e}"))?;
                if !out.status.success() {
                    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return Err(AppError::from(format!("{label}失败: {stderr}")));
                }
            }
            Ok("已注册系统右键菜单（用 Stxt 打开）".to_string())
        }
        #[cfg(not(target_os = "windows"))]
        Ok("仅支持 Windows".to_string())
    })
    .await
    .map_err(|e| format!("注册右键菜单异常: {e}"))?
}

#[tauri::command]
pub async fn uninstall_windows_integration() -> Result<String, AppError> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            use std::process::Command;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;

            let out = Command::new("reg")
                .args(["delete", r"HKCU\Software\Classes\*\shell\OpenWithStxt", "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("移除右键菜单失败: {e}"))?;
            if !out.status.success() {
                let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                if stderr.contains("找不到") || stderr.to_ascii_lowercase().contains("unable to find") {
                    return Ok("系统右键菜单未注册或已移除".to_string());
                }
                return Err(AppError::from(format!("移除右键菜单失败: {stderr}")));
            }
            Ok("已移除系统右键菜单（用 Stxt 打开）".to_string())
        }
        #[cfg(not(target_os = "windows"))]
        Ok("仅支持 Windows".to_string())
    })
    .await
    .map_err(|e| format!("移除右键菜单异常: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_external_url_validation() {
        assert!(is_safe_external_url("https://github.com/seerking/Stxt"));
        assert!(is_safe_external_url("http://example.com/a?b=1&c=2"));
        assert!(is_safe_external_url("mailto:test@example.com"));
        assert!(!is_safe_external_url("javascript:alert(1)"));
        assert!(!is_safe_external_url("file:///C:/Windows/System32/cmd.exe"));
        assert!(!is_safe_external_url("https://example.com\" && calc.exe"));
    }
}
