use crate::error::AppError;
use crate::sftp::known_hosts::{check_host_key, trust_host_key, HostKeyCheckResult};
use crate::ssh_vault::{SshHostSaveInput, SshHostSummary, SshVaultStatus, SshVaultStore};
use crate::storage::resolve_data_dir;
use russh::client::{self, Handle};
use russh::keys::{HashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, Disconnect};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{mpsc, oneshot, Mutex};

enum SshControlMsg {
    Write(Vec<u8>),
    Resize(u32, u32),
    Exec {
        command: String,
        reply: oneshot::Sender<Result<String, AppError>>,
    },
    Close,
}

pub struct SshState {
    pub vault: StdMutex<SshVaultStore>,
    sessions: Mutex<HashMap<String, mpsc::UnboundedSender<SshControlMsg>>>,
}

impl Default for SshState {
    fn default() -> Self {
        Self {
            vault: StdMutex::new(SshVaultStore::default()),
            sessions: Mutex::new(HashMap::new()),
        }
    }
}

#[derive(Deserialize)]
pub struct SshOpenParams {
    pub site_id: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub private_key: Option<String>,
    pub passphrase: Option<String>,
    pub cols: Option<u32>,
    pub rows: Option<u32>,
    pub initial_dir: Option<String>,
}

#[derive(Serialize, Clone)]
struct SshDataEvent {
    session_id: String,
    data: String,
}

#[derive(Serialize, Clone)]
struct SshClosedEvent {
    session_id: String,
    reason: String,
}

struct SshClientHandler {
    data_dir: PathBuf,
    host: String,
    port: u16,
    mismatch_slot: Arc<StdMutex<Option<String>>>,
}

impl client::Handler for SshClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let pubkey = server_public_key.public_key();
        let algorithm = pubkey.algorithm().as_str().to_string();
        let fingerprint = pubkey.fingerprint(HashAlg::Sha256).to_string();

        match check_host_key(&self.data_dir, &self.host, self.port, &algorithm, &fingerprint) {
            HostKeyCheckResult::Trusted => Ok(true),
            HostKeyCheckResult::Unknown { .. } => {
                let _ = trust_host_key(&self.data_dir, &self.host, self.port, &algorithm, &fingerprint);
                Ok(true)
            }
            HostKeyCheckResult::Changed {
                old_algorithm,
                old_fingerprint,
                new_algorithm,
                new_fingerprint,
            } => {
                if let Ok(mut slot) = self.mismatch_slot.lock() {
                    *slot = Some(format!(
                        "主机指纹发生变更，已阻止连接！\n主机: {}:{}\n原指纹 ({old_algorithm}): {old_fingerprint}\n新指纹 ({new_algorithm}): {new_fingerprint}\n请确认服务器是否重装，并在「设置 → 已知 SSH 主机」中移除旧指纹后重试。",
                        self.host, self.port
                    ));
                }
                Ok(false)
            }
        }
    }
}

// ---------- 独立 SSH 主机加密库命令 ----------

#[tauri::command]
pub async fn ssh_vault_status(
    app: AppHandle,
    state: State<'_, SshState>,
) -> Result<SshVaultStatus, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let guard = state
        .vault
        .lock()
        .map_err(|_| AppError::from("SSH 主机库锁异常".to_string()))?;
    Ok(guard.status(&dir))
}

#[tauri::command]
pub async fn ssh_vault_init(
    app: AppHandle,
    state: State<'_, SshState>,
    master_password: String,
) -> Result<SshVaultStatus, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| AppError::from("SSH 主机库锁异常".to_string()))?;
    guard.init(&dir, &master_password)
}

#[tauri::command]
pub async fn ssh_vault_unlock(
    app: AppHandle,
    state: State<'_, SshState>,
    master_password: String,
) -> Result<Vec<SshHostSummary>, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| AppError::from("SSH 主机库锁异常".to_string()))?;
    guard.unlock(&dir, &master_password)
}

#[tauri::command]
pub async fn ssh_vault_lock(state: State<'_, SshState>) -> Result<(), AppError> {
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| AppError::from("SSH 主机库锁异常".to_string()))?;
    guard.lock();
    Ok(())
}

#[tauri::command]
pub async fn ssh_list_hosts(state: State<'_, SshState>) -> Result<Vec<SshHostSummary>, AppError> {
    let guard = state
        .vault
        .lock()
        .map_err(|_| AppError::from("SSH 主机库锁异常".to_string()))?;
    guard.list_hosts()
}

#[tauri::command]
pub async fn ssh_save_host(
    app: AppHandle,
    state: State<'_, SshState>,
    host: SshHostSaveInput,
) -> Result<SshHostSummary, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| AppError::from("SSH 主机库锁异常".to_string()))?;
    guard.save_host(&dir, host)
}

#[tauri::command]
pub async fn ssh_delete_host(
    app: AppHandle,
    state: State<'_, SshState>,
    id: String,
) -> Result<(), AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| AppError::from("SSH 主机库锁异常".to_string()))?;
    guard.delete_host(&dir, &id)
}

#[tauri::command]
pub async fn ssh_vault_export_raw(
    app: AppHandle,
    state: State<'_, SshState>,
) -> Result<String, AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let guard = state
        .vault
        .lock()
        .map_err(|_| AppError::from("SSH 主机库锁异常".to_string()))?;
    guard.export_raw(&dir)
}

#[tauri::command]
pub async fn ssh_vault_import_raw(
    app: AppHandle,
    state: State<'_, SshState>,
    raw_json: String,
) -> Result<(), AppError> {
    let (dir, _) = resolve_data_dir(&app)?;
    let mut guard = state
        .vault
        .lock()
        .map_err(|_| AppError::from("SSH 主机库锁异常".to_string()))?;
    guard.import_raw(&dir, &raw_json)
}

// ---------- SSH PTY 会话命令 ----------

#[tauri::command]
pub async fn ssh_open(
    app: AppHandle,
    ssh_state: State<'_, SshState>,
    params: SshOpenParams,
) -> Result<String, AppError> {
    let (host, port, username, password, private_key, passphrase) =
        if let Some(ref host_id) = params.site_id {
            let vault = ssh_state
                .vault
                .lock()
                .map_err(|_| AppError::from("SSH 主机库锁定失败".to_string()))?;
            let profile = vault.get_host_full(host_id)?;
            (
                profile.host,
                profile.port,
                profile.username,
                if params.password.as_deref().unwrap_or("").is_empty() {
                    profile.password
                } else {
                    params.password.unwrap_or_default()
                },
                if params.private_key.as_deref().unwrap_or("").is_empty() {
                    profile.private_key
                } else {
                    params.private_key.unwrap_or_default()
                },
                if params.passphrase.as_deref().unwrap_or("").is_empty() {
                    profile.passphrase
                } else {
                    params.passphrase.unwrap_or_default()
                },
            )
        } else {
            (
                params
                    .host
                    .ok_or_else(|| AppError::from("缺少主机地址".to_string()))?,
                params.port.unwrap_or(22),
                params
                    .username
                    .ok_or_else(|| AppError::from("缺少用户名".to_string()))?,
                params.password.unwrap_or_default(),
                params.private_key.unwrap_or_default(),
                params.passphrase.unwrap_or_default(),
            )
        };

    let (data_dir, _) = resolve_data_dir(&app)?;
    let mismatch_slot = Arc::new(StdMutex::new(None));
    let handler = SshClientHandler {
        data_dir,
        host: host.clone(),
        port,
        mismatch_slot: mismatch_slot.clone(),
    };
    let config = Arc::new(client::Config::default());
    let mut handle: Handle<SshClientHandler> =
        client::connect(config, (host.as_str(), port), handler)
            .await
            .map_err(|e| {
                if let Ok(slot) = mismatch_slot.lock() {
                    if let Some(ref msg) = *slot {
                        return AppError::from(msg.clone());
                    }
                }
                AppError::from(format!("SSH 连接失败: {e}"))
            })?;

    let authed = if !private_key.trim().is_empty() {
        let pp = if passphrase.is_empty() {
            None
        } else {
            Some(passphrase.as_str())
        };
        let key_pair = russh::keys::decode_secret_key(&private_key, pp)
            .map_err(|e| AppError::from(format!("私钥解析失败: {e}")))?;
        handle
            .authenticate_publickey(
                &username,
                russh::keys::PrivateKeyWithHashAlg::new(Arc::new(key_pair), None),
            )
            .await
            .map_err(|e| AppError::from(format!("SSH 公钥认证失败: {e}")))?
    } else {
        handle
            .authenticate_password(&username, &password)
            .await
            .map_err(|e| AppError::from(format!("SSH 密码认证失败: {e}")))?
    };

    if !authed.success() {
        return Err(AppError::from("SSH 认证被服务器拒绝".to_string()));
    }

    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|e| AppError::from(format!("打开 SSH 会话通道失败: {e}")))?;

    let cols = params.cols.unwrap_or(80);
    let rows = params.rows.unwrap_or(24);
    channel
        .request_pty(true, "xterm-256color", cols, rows, 0, 0, &[])
        .await
        .map_err(|e| AppError::from(format!("请求 PTY 失败: {e}")))?;

    channel
        .request_shell(true)
        .await
        .map_err(|e| AppError::from(format!("启动 Shell 失败: {e}")))?;

    if let Some(dir) = params.initial_dir {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            let escaped = trimmed.replace('\'', "'\\''");
            let cmd = format!("cd '{escaped}'\n");
            let _ = channel.data(cmd.as_bytes()).await;
        }
    }

    let session_id = format!(
        "ssh_{}_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
        port
    );

    let (tx, mut rx) = mpsc::unbounded_channel::<SshControlMsg>();
    {
        let mut sessions = ssh_state.sessions.lock().await;
        sessions.insert(session_id.clone(), tx);
    }

    let sid = session_id.clone();
    tokio::spawn(async move {
        let mut close_reason = "会话已结束".to_string();
        loop {
            tokio::select! {
                msg = channel.wait() => {
                    match msg {
                        Some(ChannelMsg::Data { data }) => {
                            let text = String::from_utf8_lossy(&data).to_string();
                            let _ = app.emit("ssh://data", SshDataEvent {
                                session_id: sid.clone(),
                                data: text,
                            });
                        }
                        Some(ChannelMsg::ExtendedData { data, .. }) => {
                            let text = String::from_utf8_lossy(&data).to_string();
                            let _ = app.emit("ssh://data", SshDataEvent {
                                session_id: sid.clone(),
                                data: text,
                            });
                        }
                        Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                            break;
                        }
                        _ => {}
                    }
                }
                ctrl = rx.recv() => {
                    match ctrl {
                        Some(SshControlMsg::Write(bytes)) => {
                            if channel.data(&bytes[..]).await.is_err() {
                                close_reason = "发送数据失败".to_string();
                                break;
                            }
                        }
                        Some(SshControlMsg::Resize(c, r)) => {
                            let _ = channel.window_change(c, r, 0, 0).await;
                        }
                        Some(SshControlMsg::Exec { command, reply }) => {
                            let res = match handle.channel_open_session().await {
                                Ok(mut exec_ch) => {
                                    if let Err(e) = exec_ch.exec(true, command.as_bytes()).await {
                                        Err(AppError::from(format!("执行命令失败: {e}")))
                                    } else {
                                        let mut out = Vec::new();
                                        let read_res = tokio::time::timeout(
                                            std::time::Duration::from_secs(5),
                                            async {
                                                while let Some(em) = exec_ch.wait().await {
                                                    match em {
                                                        ChannelMsg::Data { data } => {
                                                            out.extend_from_slice(&data);
                                                            if out.len() > 131_072 {
                                                                break;
                                                            }
                                                        }
                                                        ChannelMsg::Eof | ChannelMsg::Close => break,
                                                        _ => {}
                                                    }
                                                }
                                            },
                                        )
                                        .await;
                                        let _ = exec_ch.eof().await;
                                        if read_res.is_err() && out.is_empty() {
                                            Err(AppError::from("执行命令超时".to_string()))
                                        } else {
                                            Ok(String::from_utf8_lossy(&out).to_string())
                                        }
                                    }
                                }
                                Err(e) => Err(AppError::from(format!("打开监控通道失败: {e}"))),
                            };
                            let _ = reply.send(res);
                        }
                        Some(SshControlMsg::Close) | None => {
                            let _ = channel.eof().await;
                            let _ = handle.disconnect(Disconnect::ByApplication, "", "en").await;
                            break;
                        }
                    }
                }
            }
        }
        let _ = app.emit(
            "ssh://closed",
            SshClosedEvent {
                session_id: sid,
                reason: close_reason,
            },
        );
    });

    Ok(session_id)
}

#[tauri::command]
pub async fn ssh_write(
    ssh_state: State<'_, SshState>,
    session_id: String,
    data: String,
) -> Result<(), AppError> {
    let sessions = ssh_state.sessions.lock().await;
    let tx = sessions
        .get(&session_id)
        .ok_or_else(|| AppError::from("SSH 会话不存在或已关闭".to_string()))?;
    tx.send(SshControlMsg::Write(data.into_bytes()))
        .map_err(|_| AppError::from("SSH 会话已断开".to_string()))?;
    Ok(())
}

#[tauri::command]
pub async fn ssh_resize(
    ssh_state: State<'_, SshState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), AppError> {
    let sessions = ssh_state.sessions.lock().await;
    if let Some(tx) = sessions.get(&session_id) {
        let _ = tx.send(SshControlMsg::Resize(cols, rows));
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_exec_once(
    ssh_state: State<'_, SshState>,
    session_id: String,
    command: String,
) -> Result<String, AppError> {
    let (reply_tx, reply_rx) = oneshot::channel();
    {
        let sessions = ssh_state.sessions.lock().await;
        let tx = sessions
            .get(&session_id)
            .ok_or_else(|| AppError::from("SSH 会话不存在或已关闭".to_string()))?;
        tx.send(SshControlMsg::Exec {
            command,
            reply: reply_tx,
        })
        .map_err(|_| AppError::from("SSH 会话已断开".to_string()))?;
    }
    reply_rx
        .await
        .map_err(|_| AppError::from("SSH 会话已关闭，无法获取命令输出".to_string()))?
}

#[tauri::command]
pub async fn ssh_close(
    ssh_state: State<'_, SshState>,
    session_id: String,
) -> Result<(), AppError> {
    let mut sessions = ssh_state.sessions.lock().await;
    if let Some(tx) = sessions.remove(&session_id) {
        let _ = tx.send(SshControlMsg::Close);
    }
    Ok(())
}
