use crate::error::AppError;
pub mod known_hosts;
pub mod local_fs;
pub mod session;
pub mod transfer;
pub mod vault;

use crate::fs_ops::{FileMeta, FileReadResult};
use crate::local_media::{ImageMediaResult, MediaRegistry};
use crate::storage::resolve_data_dir;
use known_hosts::KnownHostEntry;
use local_fs::{LocalDirListing, LocalRoot};
use session::{ConnectOutcome, ConnectParams, RemoteDirListing, RemoteFileMeta, SessionCredentials, SessionPool};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, State};
use transfer::{ConflictAction, TransferDirection, TransferManager, TransferTaskView};
use vault::{SiteSaveInput, SiteSummary, VaultStatus, VaultStore};
use zeroize::Zeroizing;

pub struct SftpState {
    pub vault: Mutex<VaultStore>,
    pub pool: Arc<SessionPool>,
    pub transfers: Arc<TransferManager>,
}

impl Default for SftpState {
    fn default() -> Self {
        Self {
            vault: Mutex::new(VaultStore::default()),
            pool: Arc::new(SessionPool::default()),
            transfers: Arc::new(TransferManager::default()),
        }
    }
}

// ---------- Vault & Site Bookmarks ----------

#[tauri::command]
pub async fn sftp_vault_status(
    app: AppHandle,
    state: State<'_, SftpState>,
) -> Result<VaultStatus, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let guard = state
        .vault
        .lock()
        .map_err(|_| "站点密码库锁异常".to_string())?;
    Ok(guard.status(&dir))
}

#[tauri::command]
pub async fn sftp_vault_init(
    app: AppHandle,
    state: State<'_, SftpState>,
    master_password: String,
) -> Result<VaultStatus, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| "站点密码库锁异常".to_string())?;
    guard.init(&dir, &master_password)
}

#[tauri::command]
pub async fn sftp_vault_unlock(
    app: AppHandle,
    state: State<'_, SftpState>,
    master_password: String,
) -> Result<Vec<SiteSummary>, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| "站点密码库锁异常".to_string())?;
    guard.unlock(&dir, &master_password)
}

#[tauri::command]
pub async fn sftp_vault_lock(state: State<'_, SftpState>) -> Result<(), AppError> {
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| "站点密码库锁异常".to_string())?;
    guard.lock();
    Ok(())
}

#[tauri::command]
pub async fn sftp_vault_change_password(
    app: AppHandle,
    state: State<'_, SftpState>,
    old_password: String,
    new_password: String,
) -> Result<(), AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| "站点密码库锁异常".to_string())?;
    guard.change_password(&dir, &old_password, &new_password)
}

#[tauri::command]
pub async fn sftp_vault_reset(
    app: AppHandle,
    state: State<'_, SftpState>,
) -> Result<(), AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| "站点密码库锁异常".to_string())?;
    guard.reset(&dir)
}

#[tauri::command]
pub async fn sftp_list_sites(state: State<'_, SftpState>) -> Result<Vec<SiteSummary>, AppError> {
    let guard = state
        .vault
        .lock()
        .map_err(|_| "站点密码库锁异常".to_string())?;
    guard.list_sites()
}

#[tauri::command]
pub async fn sftp_save_site(
    app: AppHandle,
    state: State<'_, SftpState>,
    site: SiteSaveInput,
) -> Result<SiteSummary, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| "站点密码库锁异常".to_string())?;
    guard.save_site(&dir, site)
}

#[tauri::command]
pub async fn sftp_delete_site(
    app: AppHandle,
    state: State<'_, SftpState>,
    id: String,
) -> Result<(), AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| "站点密码库锁异常".to_string())?;
    guard.delete_site(&dir, &id)
}

// ---------- Known Hosts (TOFU) ----------

#[tauri::command]
pub async fn sftp_list_known_hosts(app: AppHandle) -> Result<Vec<KnownHostEntry>, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    Ok(known_hosts::load_known_hosts(&dir))
}

#[tauri::command]
pub async fn sftp_remove_known_host(
    app: AppHandle,
    host_key_id: String,
) -> Result<(), AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    known_hosts::remove_known_host(&dir, &host_key_id)
}

#[tauri::command]
pub async fn sftp_clear_known_hosts(app: AppHandle) -> Result<(), AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    known_hosts::clear_known_hosts(&dir)
}

// ---------- Local File Browser ----------

#[tauri::command]
pub async fn sftp_local_roots() -> Result<Vec<LocalRoot>, AppError> {
    tauri::async_runtime::spawn_blocking(local_fs::list_local_roots)
        .await
        .map_err(|e| format!("读取本地盘符失败: {e}")).map_err(AppError::from)
}

#[tauri::command]
pub async fn sftp_local_list_dir(
    path: String,
    show_hidden: bool,
) -> Result<LocalDirListing, AppError> {
    tauri::async_runtime::spawn_blocking(move || local_fs::list_local_dir(&path, show_hidden))
        .await
        .map_err(|e| format!("读取本地目录异常: {e}"))?
}

#[tauri::command]
pub async fn sftp_local_create_dir(path: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || local_fs::create_local_dir(&path))
        .await
        .map_err(|e| format!("创建本地文件夹异常: {e}"))?
}

#[tauri::command]
pub async fn sftp_local_create_file(path: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || local_fs::create_local_file(&path))
        .await
        .map_err(|e| format!("创建本地文件异常: {e}"))?
}

#[tauri::command]
pub async fn sftp_local_rename(from: String, to: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || local_fs::rename_local_path(&from, &to))
        .await
        .map_err(|e| format!("重命名本地文件异常: {e}"))?
}

#[tauri::command]
pub async fn sftp_local_delete(paths: Vec<String>) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || local_fs::delete_local_paths(&paths))
        .await
        .map_err(|e| format!("删除本地文件异常: {e}"))?
}

#[tauri::command]
pub async fn sftp_local_reveal(path: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || local_fs::reveal_local_path(&path))
        .await
        .map_err(|e| format!("打开系统文件管理器异常: {e}"))?
}

// ---------- Remote Session & File Ops ----------

#[tauri::command]
pub async fn sftp_connect(
    app: AppHandle,
    state: State<'_, SftpState>,
    params: ConnectParams,
) -> Result<ConnectOutcome, AppError> {
    let (data_dir, _) = resolve_data_dir(&app)?;
    let (host, port, username, password) = if let Some(ref site_id) = params.site_id {
        let profile = {
            let guard = state
                .vault
                .lock()
                .map_err(|_| "站点密码库锁异常".to_string())?;
            guard.get_site_full(site_id)?
        };
        let pw = match params.password {
            Some(ref p) if !p.is_empty() => p.clone(),
            _ => profile.password,
        };
        if pw.is_empty() {
            return Err(AppError::from("该站点未保存密码，请输入登录密码".to_string()));
        }
        (profile.host, profile.port, profile.username, pw)
    } else {
        let pw = params.password.unwrap_or_default();
        if params.host.trim().is_empty() || params.username.trim().is_empty() {
            return Err(AppError::from("主机地址和用户名不能为空".to_string()));
        }
        if pw.is_empty() {
            return Err(AppError::from("请输入登录密码".to_string()));
        }
        let port = if params.port == 0 { 22 } else { params.port };
        (
            params.host.trim().to_string(),
            port,
            params.username.trim().to_string(),
            pw,
        )
    };

    let creds = SessionCredentials {
        host: host.clone(),
        port,
        username: username.clone(),
        password: Zeroizing::new(password),
    };

    let res = state
        .pool
        .connect(
            params.session_id.clone(),
            data_dir,
            creds,
            params.trust_host_key,
        )
        .await;

    match &res {
        Ok(ConnectOutcome::Connected { .. }) => {
            transfer::emit_sftp_log(
                &app,
                &params.session_id,
                "success",
                format!("已连接到 {username}@{host}:{port}"),
            );
        }
        Err(e) => {
            transfer::emit_sftp_log(&app, &params.session_id, "error", format!("连接失败: {e}"));
        }
        Ok(ConnectOutcome::HostKeyChallenge { .. }) => {
            transfer::emit_sftp_log(
                &app,
                &params.session_id,
                "warn",
                format!("等待确认 {host}:{port} 的 SSH 主机指纹"),
            );
        }
    }

    res
}

#[tauri::command]
pub async fn sftp_disconnect(
    app: AppHandle,
    state: State<'_, SftpState>,
    session_id: String,
) -> Result<(), AppError> {
    state.pool.disconnect(&session_id).await;
    transfer::emit_sftp_log(&app, &session_id, "info", "已断开 SFTP 连接");
    Ok(())
}

#[tauri::command]
pub async fn sftp_list_dir(
    state: State<'_, SftpState>,
    session_id: String,
    path: String,
    show_hidden: bool,
) -> Result<RemoteDirListing, AppError> {
    state.pool.list_dir(&session_id, &path, show_hidden).await
}

#[tauri::command]
pub async fn sftp_stat(
    state: State<'_, SftpState>,
    session_id: String,
    path: String,
) -> Result<RemoteFileMeta, AppError> {
    state.pool.stat(&session_id, &path).await
}

#[tauri::command]
pub async fn sftp_create_dir(
    app: AppHandle,
    state: State<'_, SftpState>,
    session_id: String,
    path: String,
) -> Result<(), AppError> {
    state.pool.create_dir(&session_id, &path).await?;
    transfer::emit_sftp_log(&app, &session_id, "info", format!("新建远程目录: {path}"));
    Ok(())
}

#[tauri::command]
pub async fn sftp_create_file(
    app: AppHandle,
    state: State<'_, SftpState>,
    session_id: String,
    path: String,
) -> Result<(), AppError> {
    state.pool.create_file(&session_id, &path).await?;
    transfer::emit_sftp_log(&app, &session_id, "info", format!("新建远程文件: {path}"));
    Ok(())
}

#[tauri::command]
pub async fn sftp_rename(
    app: AppHandle,
    state: State<'_, SftpState>,
    session_id: String,
    from: String,
    to: String,
) -> Result<(), AppError> {
    state.pool.rename(&session_id, &from, &to).await?;
    transfer::emit_sftp_log(&app, &session_id, "info", format!("重命名: {from} -> {to}"));
    Ok(())
}

#[tauri::command]
pub async fn sftp_delete(
    app: AppHandle,
    state: State<'_, SftpState>,
    session_id: String,
    paths: Vec<String>,
) -> Result<(), AppError> {
    let count = paths.len();
    state.pool.delete_paths(&session_id, paths).await?;
    transfer::emit_sftp_log(
        &app,
        &session_id,
        "warn",
        format!("已删除 {count} 个远程项目"),
    );
    Ok(())
}

#[tauri::command]
pub async fn sftp_chmod(
    app: AppHandle,
    state: State<'_, SftpState>,
    session_id: String,
    path: String,
    mode: u32,
    recursive: bool,
) -> Result<(), AppError> {
    state.pool.chmod(&session_id, &path, mode, recursive).await?;
    transfer::emit_sftp_log(
        &app,
        &session_id,
        "info",
        format!(
            "修改权限 {:03o}{}：{}",
            mode & 0o7777,
            if recursive { "（递归）" } else { "" },
            path
        ),
    );
    Ok(())
}

#[tauri::command]
pub async fn sftp_read_text_file(
    state: State<'_, SftpState>,
    session_id: String,
    path: String,
    encoding: Option<String>,
) -> Result<FileReadResult, AppError> {
    state
        .pool
        .read_text_file(&session_id, &path, encoding)
        .await
}

#[tauri::command]
pub async fn sftp_write_text_file(
    app: AppHandle,
    state: State<'_, SftpState>,
    session_id: String,
    path: String,
    content: String,
    encoding: String,
    eol: Option<String>,
) -> Result<FileMeta, AppError> {
    let meta = state
        .pool
        .write_text_file(&session_id, &path, content, encoding, eol)
        .await?;
    transfer::emit_sftp_log(&app, &session_id, "success", format!("已保存远程文件: {path}"));
    Ok(meta)
}

#[tauri::command]
pub async fn sftp_read_image_file(
    state: State<'_, SftpState>,
    media: State<'_, MediaRegistry>,
    session_id: String,
    path: String,
) -> Result<ImageMediaResult, AppError> {
    state
        .pool
        .read_image_file(&media, &session_id, &path)
        .await
}

#[tauri::command]
pub async fn sftp_read_pdf_file(
    state: State<'_, SftpState>,
    media: State<'_, MediaRegistry>,
    session_id: String,
    path: String,
) -> Result<ImageMediaResult, AppError> {
    state
        .pool
        .read_pdf_file(&media, &session_id, &path)
        .await
}

#[tauri::command]
pub async fn sftp_list_sibling_images(
    state: State<'_, SftpState>,
    session_id: String,
    path: String,
) -> Result<Vec<String>, AppError> {
    state.pool.list_sibling_images(&session_id, &path).await
}

// ---------- Transfer Queue ----------

#[tauri::command]
pub async fn sftp_enqueue_transfer(
    app: AppHandle,
    state: State<'_, SftpState>,
    session_id: String,
    direction: TransferDirection,
    source_paths: Vec<String>,
    dest_dir: String,
) -> Result<Vec<TransferTaskView>, AppError> {
    state
        .transfers
        .enqueue_batch(app, state.pool.clone(), session_id, direction, source_paths, dest_dir)
        .await
}

#[tauri::command]
pub async fn sftp_pause_transfer(
    app: AppHandle,
    state: State<'_, SftpState>,
    task_id: String,
) -> Result<(), AppError> {
    state.transfers.pause_task(&app, &task_id).await
}

#[tauri::command]
pub async fn sftp_resume_transfer(
    app: AppHandle,
    state: State<'_, SftpState>,
    task_id: String,
) -> Result<(), AppError> {
    state
        .transfers
        .resume_task(app, state.pool.clone(), &task_id)
        .await
}

#[tauri::command]
pub async fn sftp_cancel_transfer(
    app: AppHandle,
    state: State<'_, SftpState>,
    task_id: String,
) -> Result<(), AppError> {
    state.transfers.cancel_task(&app, &task_id).await
}

#[tauri::command]
pub async fn sftp_retry_transfer(
    app: AppHandle,
    state: State<'_, SftpState>,
    task_id: String,
) -> Result<(), AppError> {
    state
        .transfers
        .retry_task(app, state.pool.clone(), &task_id)
        .await
}

#[tauri::command]
pub async fn sftp_clear_finished_transfers(
    state: State<'_, SftpState>,
) -> Result<Vec<TransferTaskView>, AppError> {
    Ok(state.transfers.clear_finished().await)
}

#[tauri::command]
pub async fn sftp_resolve_conflict(
    state: State<'_, SftpState>,
    task_id: String,
    action: ConflictAction,
    apply_to_all: bool,
) -> Result<(), AppError> {
    state
        .transfers
        .resolve_conflict(&task_id, action, apply_to_all)
        .await
}

#[tauri::command]
pub async fn sftp_set_max_concurrency(
    state: State<'_, SftpState>,
    max: usize,
) -> Result<usize, AppError> {
    Ok(state.transfers.set_max_concurrency(max).await)
}

#[tauri::command]
pub async fn sftp_list_transfers(
    state: State<'_, SftpState>,
) -> Result<Vec<TransferTaskView>, AppError> {
    Ok(state.transfers.list_tasks().await)
}
