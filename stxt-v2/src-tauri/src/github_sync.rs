use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

const GIST_FILENAME: &str = "stxt-vault-backup.json";
const GIST_DESCRIPTION: &str = "Stxt Encrypted Site Vault Backup (Argon2id + AES-256-GCM)";
const USER_AGENT: &str = "Stxt";

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct GitHubUserProfile {
    pub login: String,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct GitHubBackupResult {
    pub gist_id: String,
    pub updated_at: String,
}

#[derive(Deserialize)]
struct GistListEntry {
    id: String,
    files: Option<HashMap<String, serde_json::Value>>,
}

#[derive(Deserialize)]
struct GistFileDetail {
    content: Option<String>,
}

#[derive(Deserialize)]
struct GistDetail {
    id: String,
    updated_at: Option<String>,
    files: Option<HashMap<String, GistFileDetail>>,
}

fn make_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(20))
        .build()
}

fn map_ureq_err(prefix: &str, err: ureq::Error) -> AppError {
    match err {
        ureq::Error::Status(401, _) => {
            AppError::from("GitHub 令牌无效或已过期，请重新生成并粘贴".to_string())
        }
        ureq::Error::Status(403, _) => {
            AppError::from("GitHub 令牌权限不足，请确认已勾选 gist 权限".to_string())
        }
        ureq::Error::Status(code, _) => AppError::from(format!("{prefix} (HTTP {code})")),
        ureq::Error::Transport(t) => AppError::from(format!("{prefix}：网络错误 ({t})")),
    }
}

fn find_backup_gist_id(agent: &ureq::Agent, token: &str) -> Result<Option<String>, AppError> {
    let resp = agent
        .get("https://api.github.com/gists?per_page=50")
        .set("Authorization", &format!("Bearer {token}"))
        .set("Accept", "application/vnd.github+json")
        .set("User-Agent", USER_AGENT)
        .call()
        .map_err(|e| map_ureq_err("获取 Gist 列表失败", e))?;
    let gists: Vec<GistListEntry> = resp
        .into_json()
        .map_err(|e| AppError::from(format!("解析 Gist 列表失败: {e}")))?;
    Ok(gists
        .into_iter()
        .find(|g| {
            g.files
                .as_ref()
                .map(|f| f.contains_key(GIST_FILENAME))
                .unwrap_or(false)
        })
        .map(|g| g.id))
}

#[tauri::command]
pub async fn github_fetch_user(token: String) -> Result<GitHubUserProfile, AppError> {
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(AppError::from("GitHub 令牌不能为空".to_string()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let agent = make_agent();
        let resp = agent
            .get("https://api.github.com/user")
            .set("Authorization", &format!("Bearer {token}"))
            .set("Accept", "application/vnd.github+json")
            .set("User-Agent", USER_AGENT)
            .call()
            .map_err(|e| map_ureq_err("验证 GitHub 账号失败", e))?;
        let user: GitHubUserProfile = resp
            .into_json()
            .map_err(|e| AppError::from(format!("解析 GitHub 用户信息失败: {e}")))?;
        Ok(user)
    })
    .await
    .map_err(|e| AppError::from(format!("任务执行失败: {e}")))?
}

#[tauri::command]
pub async fn github_gist_backup(
    token: String,
    content: String,
) -> Result<GitHubBackupResult, AppError> {
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(AppError::from("请先登录 GitHub".to_string()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let agent = make_agent();
        let existing_id = find_backup_gist_id(&agent, &token)?;
        let body = serde_json::json!({
            "description": GIST_DESCRIPTION,
            "public": false,
            "files": {
                GIST_FILENAME: {
                    "content": content,
                }
            }
        });
        let req = if let Some(id) = existing_id {
            agent.patch(&format!("https://api.github.com/gists/{id}"))
        } else {
            agent.post("https://api.github.com/gists")
        };
        let resp = req
            .set("Authorization", &format!("Bearer {token}"))
            .set("Accept", "application/vnd.github+json")
            .set("User-Agent", USER_AGENT)
            .send_json(body)
            .map_err(|e| map_ureq_err("备份到 GitHub Gist 失败", e))?;
        let detail: GistDetail = resp
            .into_json()
            .map_err(|e| AppError::from(format!("解析 Gist 响应失败: {e}")))?;
        Ok(GitHubBackupResult {
            gist_id: detail.id,
            updated_at: detail.updated_at.unwrap_or_default(),
        })
    })
    .await
    .map_err(|e| AppError::from(format!("任务执行失败: {e}")))?
}

#[tauri::command]
pub async fn github_gist_restore(token: String) -> Result<String, AppError> {
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(AppError::from("请先登录 GitHub".to_string()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let agent = make_agent();
        let gist_id = find_backup_gist_id(&agent, &token)?
            .ok_or_else(|| AppError::from("未在当前 GitHub 账号下找到 Stxt 加密备份 Gist".to_string()))?;
        let resp = agent
            .get(&format!("https://api.github.com/gists/{gist_id}"))
            .set("Authorization", &format!("Bearer {token}"))
            .set("Accept", "application/vnd.github+json")
            .set("User-Agent", USER_AGENT)
            .call()
            .map_err(|e| map_ureq_err("拉取 GitHub Gist 备份失败", e))?;
        let detail: GistDetail = resp
            .into_json()
            .map_err(|e| AppError::from(format!("解析 Gist 备份内容失败: {e}")))?;
        let content = detail
            .files
            .and_then(|mut f| f.remove(GIST_FILENAME))
            .and_then(|file| file.content)
            .ok_or_else(|| AppError::from("备份 Gist 中缺少加密数据文件".to_string()))?;
        Ok(content)
    })
    .await
    .map_err(|e| AppError::from(format!("任务执行失败: {e}")))?
}
