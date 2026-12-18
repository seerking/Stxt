//! 轻量本地文件日志：应用数据目录 logs/stxt.log，单文件 1MB 轮转、保留 5 份。
//!
//! 隐私边界：只记录事件名与错误码等结构化信息，绝不记录文件内容、
//! 密码、凭证、私钥。detail 由调用方保证不含敏感信息，且在此截断、
//! 去换行。日志写入失败一律静默，绝不影响主功能。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: u64 = 1024 * 1024;
const KEEP_FILES: usize = 5;
const MAX_DETAIL_CHARS: usize = 500;

static LOG_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

/// 应用启动时调用一次：记录日志目录并写 app_start 事件。
pub fn init(data_dir: &Path) {
    let dir = data_dir.join("logs");
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    if let Ok(mut guard) = LOG_DIR.lock() {
        if guard.is_some() {
            return;
        }
        *guard = Some(dir);
    }
    log_event("info", "app_start", env!("CARGO_PKG_VERSION"));
}

fn log_dir() -> Option<PathBuf> {
    LOG_DIR.lock().ok().and_then(|g| g.clone())
}

/// 记录一行日志：`<unix_ms> <level> <event> <detail>`。
pub fn log_event(level: &str, event: &str, detail: &str) {
    let Some(dir) = log_dir() else { return };
    write_line(&dir, level, event, detail, MAX_LOG_BYTES);
}

fn sanitize(detail: &str) -> String {
    detail
        .chars()
        .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
        .take(MAX_DETAIL_CHARS)
        .collect()
}

fn write_line(dir: &Path, level: &str, event: &str, detail: &str, max_bytes: u64) {
    let _ = fs::create_dir_all(dir);
    rotate_if_needed(dir, max_bytes);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let line = format!("{now_ms} {level} {event} {}\n", sanitize(detail));
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("stxt.log"))
    {
        let _ = file.write_all(line.as_bytes());
    }
}

/// stxt.log 超过上限时轮转：stxt.log -> stxt.log.1 -> ... -> stxt.log.4（删除更旧）。
fn rotate_if_needed(dir: &Path, max_bytes: u64) {
    let current = dir.join("stxt.log");
    let size = fs::metadata(&current).map(|m| m.len()).unwrap_or(0);
    if size < max_bytes {
        return;
    }
    for i in (1..KEEP_FILES).rev() {
        let from = if i == 1 {
            current.clone()
        } else {
            dir.join(format!("stxt.log.{}", i - 1))
        };
        let to = dir.join(format!("stxt.log.{i}"));
        if from.exists() {
            let _ = fs::remove_file(&to);
            let _ = fs::rename(&from, &to);
        }
    }
}

/// 读取当前日志尾部（最多 max_bytes），供诊断导出。无日志时返回空串。
pub fn read_tail(max_bytes: usize) -> String {
    let Some(dir) = log_dir() else {
        return String::new();
    };
    let Ok(bytes) = fs::read(dir.join("stxt.log")) else {
        return String::new();
    };
    let start = bytes.len().saturating_sub(max_bytes);
    // 从字节中段切可能截断 UTF-8 字符，lossy 转换可接受。
    String::from_utf8_lossy(&bytes[start..]).into_owned()
}

/// 组装诊断文本：版本、平台、便携模式与日志尾部。不含文件内容与凭证。
pub fn diagnostics_text(portable: bool) -> String {
    format!(
        "Stxt diagnostics\nversion: {}\nos: {} {}\nportable: {}\n--- log tail ---\n{}",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
        portable,
        read_tail(64 * 1024)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("stxt-log-test-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn writes_and_sanitizes_lines() {
        let dir = temp_dir("write");
        write_line(&dir, "info", "app_start", "2.0.20\ninjected", MAX_LOG_BYTES);
        let text = fs::read_to_string(dir.join("stxt.log")).unwrap();
        assert!(text.contains("info app_start 2.0.20 injected"));
        assert_eq!(text.lines().count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotates_when_over_limit() {
        let dir = temp_dir("rotate");
        fs::write(dir.join("stxt.log"), "x".repeat(2048)).unwrap();
        write_line(&dir, "info", "app_start", "v", 1024);
        assert!(dir.join("stxt.log.1").exists());
        let text = fs::read_to_string(dir.join("stxt.log")).unwrap();
        assert!(text.contains("app_start"));
        let _ = fs::remove_dir_all(&dir);
    }
}
