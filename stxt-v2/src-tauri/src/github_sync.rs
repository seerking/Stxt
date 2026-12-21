use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

const GIST_FILENAME: &str = "stxt-vault-backup.json";
const GIST_DESCRIPTION: &str = "Stxt Encrypted Site Vault Backup (Argon2id + AES-256-GCM)";
const USER_AGENT: &str = "Stxt";
const DEVICE_CODE_URL: &str = "https://github.com/login/device/code";
const DEVICE_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
const DEVICE_GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// Public GitHub OAuth App Client ID (Device Flow enabled, no client_secret required).
/// Can be overridden at build time via `STXT_GITHUB_CLIENT_ID`.
const DEFAULT_GITHUB_CLIENT_ID: &str = "Ov23li2UpLZEueEDwI0i";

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
    #[serde(default)]
    pub deleted_count: usize,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct GitHubDeviceStartResult {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum GitHubDevicePollResult {
    Ok { access_token: String },
    Pending { interval: Option<u64> },
    SlowDown { interval: Option<u64> },
    Expired,
    Denied,
}

#[derive(Deserialize)]
struct DeviceTokenRawResponse {
    access_token: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
    interval: Option<u64>,
}

#[derive(Deserialize)]
struct GistListEntry {
    id: String,
    updated_at: Option<String>,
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

fn resolve_client_id(override_id: Option<&str>) -> Result<String, AppError> {
    if let Some(id) = override_id.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(id.to_string());
    }
    if let Some(id) = option_env!("STXT_GITHUB_CLIENT_ID")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(id.to_string());
    }
    let default_id = DEFAULT_GITHUB_CLIENT_ID.trim();
    if !default_id.is_empty() {
        return Ok(default_id.to_string());
    }
    Err(AppError::from(
        "当前版本尚未配置 GitHub OAuth Client ID，请先在下方使用已有令牌登录或配置 STXT_GITHUB_CLIENT_ID".to_string(),
    ))
}

fn parse_device_poll_response(raw: DeviceTokenRawResponse) -> Result<GitHubDevicePollResult, AppError> {
    if let Some(token) = raw.access_token.filter(|s| !s.trim().is_empty()) {
        return Ok(GitHubDevicePollResult::Ok {
            access_token: token,
        });
    }
    match raw.error.as_deref() {
        Some("authorization_pending") => Ok(GitHubDevicePollResult::Pending {
            interval: raw.interval,
        }),
        Some("slow_down") => Ok(GitHubDevicePollResult::SlowDown {
            interval: raw.interval,
        }),
        Some("expired_token") => Ok(GitHubDevicePollResult::Expired),
        Some("access_denied") => Ok(GitHubDevicePollResult::Denied),
        Some(code) => {
            let desc = raw.error_description.unwrap_or_default();
            let msg = if desc.is_empty() {
                format!("GitHub 授权失败 ({code})")
            } else {
                format!("GitHub 授权失败 ({code}): {desc}")
            };
            Err(AppError::from(msg))
        }
        None => Err(AppError::from("GitHub 返回了无法识别的授权响应".to_string())),
    }
}

fn map_ureq_err(prefix: &str, err: ureq::Error) -> AppError {
    match err {
        ureq::Error::Status(401, _) => {
            AppError::from("GitHub 令牌无效或已过期，请重新登录".to_string())
        }
        ureq::Error::Status(403, _) => {
            AppError::from("GitHub 令牌权限不足，请确认已勾选 gist 权限".to_string())
        }
        ureq::Error::Status(code, _) => AppError::from(format!("{prefix} (HTTP {code})")),
        ureq::Error::Transport(t) => AppError::from(format!("{prefix}：网络错误 ({t})")),
    }
}

fn find_all_backup_gists(
    agent: &ureq::Agent,
    token: &str,
) -> Result<Vec<GitHubBackupResult>, AppError> {
    let resp = agent
        .get("https://api.github.com/gists?per_page=100")
        .set("Authorization", &format!("Bearer {token}"))
        .set("Accept", "application/vnd.github+json")
        .set("User-Agent", USER_AGENT)
        .call()
        .map_err(|e| map_ureq_err("获取 Gist 列表失败", e))?;
    let gists: Vec<GistListEntry> = resp
        .into_json()
        .map_err(|e| AppError::from(format!("解析 Gist 列表失败: {e}")))?;
    let mut matches: Vec<GitHubBackupResult> = gists
        .into_iter()
        .filter(|g| {
            g.files
                .as_ref()
                .map(|f| f.contains_key(GIST_FILENAME))
                .unwrap_or(false)
        })
        .map(|g| GitHubBackupResult {
            gist_id: g.id,
            updated_at: g.updated_at.unwrap_or_default(),
            deleted_count: 0,
        })
        .collect();
    matches.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(matches)
}

fn find_backup_gist(agent: &ureq::Agent, token: &str) -> Result<Option<GitHubBackupResult>, AppError> {
    Ok(find_all_backup_gists(agent, token)?.into_iter().next())
}

fn delete_gist(agent: &ureq::Agent, token: &str, gist_id: &str) -> Result<(), AppError> {
    agent
        .delete(&format!("https://api.github.com/gists/{gist_id}"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("Accept", "application/vnd.github+json")
        .set("User-Agent", USER_AGENT)
        .call()
        .map_err(|e| map_ureq_err("删除旧 Gist 存档失败", e))?;
    Ok(())
}

#[tauri::command]
pub async fn github_device_start(
    client_id: Option<String>,
) -> Result<GitHubDeviceStartResult, AppError> {
    let resolved_id = resolve_client_id(client_id.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        let agent = make_agent();
        let body = serde_json::json!({
            "client_id": resolved_id,
            "scope": "gist",
        });
        let resp = agent
            .post(DEVICE_CODE_URL)
            .set("Accept", "application/json")
            .set("User-Agent", USER_AGENT)
            .send_json(body)
            .map_err(|e| map_ureq_err("发起 GitHub 设备授权失败", e))?;
        let started: GitHubDeviceStartResult = resp
            .into_json()
            .map_err(|e| AppError::from(format!("解析 GitHub 授权码失败: {e}")))?;
        Ok(started)
    })
    .await
    .map_err(|e| AppError::from(format!("任务执行失败: {e}")))?
}

#[tauri::command]
pub async fn github_device_poll(
    device_code: String,
    client_id: Option<String>,
) -> Result<GitHubDevicePollResult, AppError> {
    let device_code = device_code.trim().to_string();
    if device_code.is_empty() {
        return Err(AppError::from("device_code 不能为空".to_string()));
    }
    let resolved_id = resolve_client_id(client_id.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        let agent = make_agent();
        let body = serde_json::json!({
            "client_id": resolved_id,
            "device_code": device_code,
            "grant_type": DEVICE_GRANT_TYPE,
        });
        let resp = agent
            .post(DEVICE_TOKEN_URL)
            .set("Accept", "application/json")
            .set("User-Agent", USER_AGENT)
            .send_json(body)
            .map_err(|e| map_ureq_err("轮询 GitHub 授权状态失败", e))?;
        let raw: DeviceTokenRawResponse = resp
            .into_json()
            .map_err(|e| AppError::from(format!("解析 GitHub 授权结果失败: {e}")))?;
        parse_device_poll_response(raw)
    })
    .await
    .map_err(|e| AppError::from(format!("任务执行失败: {e}")))?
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
pub async fn github_gist_check(token: String) -> Result<Option<GitHubBackupResult>, AppError> {
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(AppError::from("请先登录 GitHub".to_string()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let agent = make_agent();
        find_backup_gist(&agent, &token)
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
        let old_ids: Vec<String> = find_all_backup_gists(&agent, &token)?
            .into_iter()
            .map(|g| g.gist_id)
            .collect();
        let body = serde_json::json!({
            "description": GIST_DESCRIPTION,
            "public": false,
            "files": {
                GIST_FILENAME: {
                    "content": content,
                }
            }
        });
        // Upload the new private Gist first so existing backups are never lost if upload fails.
        let resp = agent
            .post("https://api.github.com/gists")
            .set("Authorization", &format!("Bearer {token}"))
            .set("Accept", "application/vnd.github+json")
            .set("User-Agent", USER_AGENT)
            .send_json(body)
            .map_err(|e| map_ureq_err("备份到 GitHub Gist 失败", e))?;
        let detail: GistDetail = resp
            .into_json()
            .map_err(|e| AppError::from(format!("解析 Gist 响应失败: {e}")))?;

        let mut deleted_count = 0usize;
        for old_id in old_ids {
            if old_id == detail.id {
                continue;
            }
            delete_gist(&agent, &token, &old_id)?;
            deleted_count += 1;
        }

        Ok(GitHubBackupResult {
            gist_id: detail.id,
            updated_at: detail.updated_at.unwrap_or_default(),
            deleted_count,
        })
    })
    .await
    .map_err(|e| AppError::from(format!("任务执行失败: {e}")))?
}

#[tauri::command]
pub async fn github_gist_delete(token: String) -> Result<usize, AppError> {
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(AppError::from("请先登录 GitHub".to_string()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let agent = make_agent();
        let old_ids: Vec<String> = find_all_backup_gists(&agent, &token)?
            .into_iter()
            .map(|g| g.gist_id)
            .collect();
        let mut deleted_count = 0usize;
        for old_id in old_ids {
            delete_gist(&agent, &token, &old_id)?;
            deleted_count += 1;
        }
        Ok(deleted_count)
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
        let gist_id = find_backup_gist(&agent, &token)?
            .map(|g| g.gist_id)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_resolve_client_id_override() {
        let id = resolve_client_id(Some("  Ov23liTestId  ")).unwrap();
        assert_eq!(id, "Ov23liTestId");
    }

    #[test]
    fn test_parse_device_poll_ok() {
        let res = parse_device_poll_response(DeviceTokenRawResponse {
            access_token: Some("gho_abc123".to_string()),
            error: None,
            error_description: None,
            interval: None,
        })
        .unwrap();
        assert_eq!(
            res,
            GitHubDevicePollResult::Ok {
                access_token: "gho_abc123".to_string()
            }
        );
    }

    #[test]
    fn test_parse_device_poll_states() {
        let pending = parse_device_poll_response(DeviceTokenRawResponse {
            access_token: None,
            error: Some("authorization_pending".to_string()),
            error_description: None,
            interval: Some(5),
        })
        .unwrap();
        assert_eq!(pending, GitHubDevicePollResult::Pending { interval: Some(5) });

        let slow = parse_device_poll_response(DeviceTokenRawResponse {
            access_token: None,
            error: Some("slow_down".to_string()),
            error_description: None,
            interval: Some(10),
        })
        .unwrap();
        assert_eq!(slow, GitHubDevicePollResult::SlowDown { interval: Some(10) });

        let expired = parse_device_poll_response(DeviceTokenRawResponse {
            access_token: None,
            error: Some("expired_token".to_string()),
            error_description: None,
            interval: None,
        })
        .unwrap();
        assert_eq!(expired, GitHubDevicePollResult::Expired);

        let denied = parse_device_poll_response(DeviceTokenRawResponse {
            access_token: None,
            error: Some("access_denied".to_string()),
            error_description: None,
            interval: None,
        })
        .unwrap();
        assert_eq!(denied, GitHubDevicePollResult::Denied);
    }

    #[test]
    fn test_parse_device_poll_error() {
        let err = parse_device_poll_response(DeviceTokenRawResponse {
            access_token: None,
            error: Some("incorrect_client_credentials".to_string()),
            error_description: Some("bad client id".to_string()),
            interval: None,
        })
        .unwrap_err();
        assert!(err.to_string().contains("incorrect_client_credentials"));
        assert!(err.to_string().contains("bad client id"));
    }
}
