use crate::error::AppError;
use crate::fs_ops::atomic_write_bytes;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use tauri::Manager;

const MAX_DRAFT_BYTES: usize = 20 * 1024 * 1024; // 单草稿 20MB 防护上限

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DraftEntry {
    pub id: String,
    pub path: Option<String>,
    pub title: String,
    pub content: String,
    pub encoding: String,
    pub eol: String,
    pub file_type: String,
    pub updated_at_ms: u64,
}

#[derive(Serialize)]
pub struct DataDirInfo {
    pub path: String,
    pub portable: bool,
}

pub(crate) fn is_dir_writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".stxt-data-probe-{}", std::process::id()));
    match File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

pub fn resolve_data_dir(app: &tauri::AppHandle) -> Result<(PathBuf, bool), AppError> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let portable_dir = exe_dir.join("data");
            if is_dir_writable(&portable_dir) {
                return Ok((portable_dir, true));
            }
        }
    }
    let app_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位应用数据目录: {e}"))?;
    fs::create_dir_all(&app_dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    Ok((app_dir, false))
}

pub fn sanitize_draft_id(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 80 {
        return Err(AppError::from("非法草稿 ID".to_string()));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
    {
        return Err(AppError::from("非法草稿 ID 字符".to_string()));
    }
    Ok(trimmed.to_string())
}

fn save_draft_in_dir(drafts_dir: &Path, entry: &DraftEntry) -> Result<(), AppError> {
    let safe_id = sanitize_draft_id(&entry.id)?;
    if entry.content.len() > MAX_DRAFT_BYTES {
        return Err(AppError::from("草稿超过 20MB 限制，已跳过写入".to_string()));
    }
    fs::create_dir_all(drafts_dir).map_err(|e| format!("创建草稿目录失败: {e}"))?;
    let target = drafts_dir.join(format!("{safe_id}.json"));
    let json = serde_json::to_vec(entry).map_err(|e| format!("序列化草稿失败: {e}"))?;
    atomic_write_bytes(&target, &json)
}

fn list_drafts_in_dir(drafts_dir: &Path) -> Vec<DraftEntry> {
    let mut out = Vec::new();
    let entries = match fs::read_dir(drafts_dir) {
        Ok(e) => e,
        Err(_) => return out,
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        if p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Ok(bytes) = fs::read(&p) {
            if let Ok(draft) = serde_json::from_slice::<DraftEntry>(&bytes) {
                out.push(draft);
            }
        }
    }
    out.sort_by_key(|d| d.updated_at_ms);
    out
}

fn delete_draft_in_dir(drafts_dir: &Path, id: &str) -> Result<(), AppError> {
    let safe_id = sanitize_draft_id(id)?;
    let target = drafts_dir.join(format!("{safe_id}.json"));
    if target.exists() {
        fs::remove_file(&target).map_err(|e| format!("删除草稿失败: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn get_data_dir_info(app: tauri::AppHandle) -> Result<DataDirInfo, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let (dir, portable) = resolve_data_dir(&app)?;
        Ok(DataDirInfo {
            path: dir.to_string_lossy().into_owned(),
            portable,
        })
    })
    .await
    .map_err(|e| format!("查询数据目录异常: {e}"))?
}

#[tauri::command]
pub async fn load_app_store(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = dir.join("stxt-store.json");
        if !p.exists() {
            return Ok(None);
        }
        let bytes = fs::read(&p).map_err(|e| format!("读取配置文件失败: {e}"))?;
        let val: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|e| format!("解析配置文件失败: {e}"))?;
        Ok(Some(val))
    })
    .await
    .map_err(|e| format!("读取配置任务异常: {e}"))?
}

#[tauri::command]
pub async fn save_app_store(
    app: tauri::AppHandle,
    store: serde_json::Value,
) -> Result<(), AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = dir.join("stxt-store.json");
        let bytes =
            serde_json::to_vec_pretty(&store).map_err(|e| format!("序列化配置失败: {e}"))?;
        atomic_write_bytes(&p, &bytes)
    })
    .await
    .map_err(|e| format!("保存配置任务异常: {e}"))?
}

#[tauri::command]
pub async fn save_draft(app: tauri::AppHandle, draft: DraftEntry) -> Result<(), AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || save_draft_in_dir(&dir.join("drafts"), &draft))
        .await
        .map_err(|e| format!("保存草稿任务异常: {e}"))?
}

#[tauri::command]
pub async fn delete_draft(app: tauri::AppHandle, id: String) -> Result<(), AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || delete_draft_in_dir(&dir.join("drafts"), &id))
        .await
        .map_err(|e| format!("删除草稿任务异常: {e}"))?
}

#[tauri::command]
pub async fn list_drafts(app: tauri::AppHandle) -> Result<Vec<DraftEntry>, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || Ok(list_drafts_in_dir(&dir.join("drafts"))))
        .await
        .map_err(|e| format!("读取草稿列表异常: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_draft_id() {
        assert!(sanitize_draft_id("draft_123-abc").is_ok());
        assert!(sanitize_draft_id("../evil").is_err());
        assert!(sanitize_draft_id("a/b").is_err());
        assert!(sanitize_draft_id("").is_err());
    }

    #[test]
    fn test_draft_save_list_delete_roundtrip() {
        let dir = std::env::temp_dir().join(format!("stxt-drafts-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let entry = DraftEntry {
            id: "tab_1_999".into(),
            path: Some("C:\\demo\\notes.md".into()),
            title: "notes.md".into(),
            content: "# Hello Crash Recovery".into(),
            encoding: "UTF-8".into(),
            eol: "CRLF".into(),
            file_type: "md".into(),
            updated_at_ms: 1700000000000,
        };
        save_draft_in_dir(&dir, &entry).unwrap();
        let listed = list_drafts_in_dir(&dir);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].content, "# Hello Crash Recovery");

        delete_draft_in_dir(&dir, "tab_1_999").unwrap();
        assert!(list_drafts_in_dir(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
