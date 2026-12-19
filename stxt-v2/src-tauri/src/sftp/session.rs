use crate::error::AppError;
use crate::fs_ops::{
    atomic_write_bytes, decode_bytes_auto, decode_bytes_with_encoding, default_eol, detect_eol,
    detect_image_mime_from_bytes, detect_unsupported_image_format, encode_text_lossless,
    image_mime_for_path, normalize_eol, FileMeta, FileReadResult,
};
use crate::local_media::{is_pdf_bytes, ImageMediaResult, MediaRegistry};
use crate::sftp::known_hosts::{self, HostKeyCheckResult};
use russh::client::{self, Config, Handle, Handler};
use russh::keys::{HashAlg, PublicKeyOrCertificate};
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, FilePermissions, FileType, OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroizing;

const MAX_REMOTE_TEXT_BYTES: u64 = 100 * 1024 * 1024;
const MAX_REMOTE_IMAGE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_REMOTE_PDF_BYTES: u64 = 100 * 1024 * 1024;
const CONNECT_TIMEOUT_SECS: u64 = 15;
const KEEPALIVE_INTERVAL_SECS: u64 = 20;
const SFTP_OP_TIMEOUT_SECS: u64 = 30;

#[derive(Clone)]
pub struct SessionCredentials {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: Zeroizing<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct HostKeyChallenge {
    pub status: String, // "unknown" | "changed"
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    pub old_algorithm: Option<String>,
    pub old_fingerprint: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum ConnectOutcome {
    Connected {
        session_id: String,
        home_dir: String,
        host: String,
        port: u16,
        username: String,
    },
    HostKeyChallenge {
        challenge: HostKeyChallenge,
    },
}

#[derive(Deserialize, Clone, Debug)]
pub struct ConnectParams {
    pub session_id: String,
    pub site_id: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: Option<String>,
    pub trust_host_key: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct RemoteEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size_bytes: u64,
    pub mtime_ms: u64,
    pub permissions: u32,
    pub perm_string: String,
    pub owner: String,
    pub is_hidden: bool,
    pub ext: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct RemoteDirListing {
    pub cwd: String,
    pub parent: Option<String>,
    pub entries: Vec<RemoteEntry>,
}

#[derive(Serialize, Clone, Debug)]
pub struct RemoteFileMeta {
    pub exists: bool,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub mtime_ms: u64,
    pub permissions: u32,
}

struct SftpClientHandler {
    data_dir: PathBuf,
    host: String,
    port: u16,
    trust_fingerprint: Option<String>,
    challenge_slot: Arc<Mutex<Option<HostKeyChallenge>>>,
}

impl Handler for SftpClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let pubkey = server_public_key.public_key();
        let algorithm = pubkey.algorithm().as_str().to_string();
        let fingerprint = pubkey.fingerprint(HashAlg::Sha256).to_string();

        if let Some(ref approved) = self.trust_fingerprint {
            if approved == &fingerprint {
                let _ = known_hosts::trust_host_key(
                    &self.data_dir,
                    &self.host,
                    self.port,
                    &algorithm,
                    &fingerprint,
                );
                return Ok(true);
            }
        }

        match known_hosts::check_host_key(
            &self.data_dir,
            &self.host,
            self.port,
            &algorithm,
            &fingerprint,
        ) {
            HostKeyCheckResult::Trusted => Ok(true),
            HostKeyCheckResult::Unknown {
                algorithm,
                fingerprint,
            } => {
                if let Ok(mut slot) = self.challenge_slot.lock() {
                    *slot = Some(HostKeyChallenge {
                        status: "unknown".to_string(),
                        host: self.host.clone(),
                        port: self.port,
                        algorithm,
                        fingerprint,
                        old_algorithm: None,
                        old_fingerprint: None,
                    });
                }
                Ok(false)
            }
            HostKeyCheckResult::Changed {
                old_algorithm,
                old_fingerprint,
                new_algorithm,
                new_fingerprint,
            } => {
                if let Ok(mut slot) = self.challenge_slot.lock() {
                    *slot = Some(HostKeyChallenge {
                        status: "changed".to_string(),
                        host: self.host.clone(),
                        port: self.port,
                        algorithm: new_algorithm,
                        fingerprint: new_fingerprint,
                        old_algorithm: Some(old_algorithm),
                        old_fingerprint: Some(old_fingerprint),
                    });
                }
                Ok(false)
            }
        }
    }
}

struct ActiveSession {
    creds: SessionCredentials,
    data_dir: PathBuf,
    _ssh: Handle<SftpClientHandler>,
    sftp: Arc<SftpSession>,
    home_dir: String,
    generation: u64,
}

#[derive(Default)]
pub struct SessionPool {
    sessions: AsyncMutex<HashMap<String, Arc<AsyncMutex<ActiveSession>>>>,
}

fn build_ssh_config() -> Arc<Config> {
    Arc::new(Config {
        keepalive_interval: Some(Duration::from_secs(KEEPALIVE_INTERVAL_SECS)),
        keepalive_max: 3,
        inactivity_timeout: None,
        nodelay: true,
        ..Default::default()
    })
}

async fn establish_connection(
    data_dir: PathBuf,
    creds: &SessionCredentials,
    trust_host_key: Option<String>,
) -> Result<Result<(Handle<SftpClientHandler>, Arc<SftpSession>, String), HostKeyChallenge>, AppError> {
    let challenge_slot = Arc::new(Mutex::new(None));
    let handler = SftpClientHandler {
        data_dir,
        host: creds.host.clone(),
        port: creds.port,
        trust_fingerprint: trust_host_key,
        challenge_slot: challenge_slot.clone(),
    };

    let addr = (creds.host.as_str(), creds.port);
    let connect_res = tokio::time::timeout(
        Duration::from_secs(CONNECT_TIMEOUT_SECS),
        client::connect(build_ssh_config(), addr, handler),
    )
    .await;

    let mut ssh = match connect_res {
        Ok(Ok(handle)) => handle,
        Ok(Err(e)) => {
            if let Ok(mut slot) = challenge_slot.lock() {
                if let Some(challenge) = slot.take() {
                    return Ok(Err(challenge));
                }
            }
            return Err(AppError::from(format!("连接服务器 {}:{} 失败: {e}", creds.host, creds.port)));
        }
        Err(_) => {
            return Err(AppError::from(format!(
                "连接服务器 {}:{} 超时（{CONNECT_TIMEOUT_SECS}s）",
                creds.host, creds.port
            )));
        }
    };

    let auth = tokio::time::timeout(
        Duration::from_secs(CONNECT_TIMEOUT_SECS),
        ssh.authenticate_password(creds.username.as_str(), creds.password.as_str()),
    )
    .await
    .map_err(|_| "SSH 密码认证超时".to_string())?
    .map_err(|e| format!("SSH 认证失败: {e}"))?;

    if !auth.success() {
        return Err(AppError::from("用户名或密码错误，服务器拒绝了认证".to_string()));
    }

    let channel = ssh
        .channel_open_session()
        .await
        .map_err(|e| format!("打开 SSH 会话通道失败: {e}"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| format!("启动 SFTP 子系统失败: {e}"))?;

    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|e| format!("初始化 SFTP 协议失败: {e}"))?;
    sftp.set_timeout(SFTP_OP_TIMEOUT_SECS);

    let home_dir = sftp
        .canonicalize(".")
        .await
        .map(|s| normalize_remote_path(&s))
        .unwrap_or_else(|_| "/".to_string());

    Ok(Ok((ssh, Arc::new(sftp), home_dir)))
}

fn is_reconnectable_error(err: &SftpError) -> bool {
    !matches!(err, SftpError::Status(_) | SftpError::UnexpectedBehavior(_))
}

pub fn normalize_remote_path(raw: &str) -> String {
    let replaced = raw.trim().replace('\\', "/");
    if replaced.is_empty() || replaced == "/" {
        return "/".to_string();
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in replaced.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    if parts.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", parts.join("/"))
    }
}

pub fn join_remote_path(base: &str, name: &str) -> String {
    let clean_name = name.trim_matches('/');
    let base_norm = normalize_remote_path(base);
    if clean_name.is_empty() {
        return base_norm;
    }
    if base_norm == "/" {
        format!("/{clean_name}")
    } else {
        format!("{base_norm}/{clean_name}")
    }
}

pub fn parent_remote_path(path: &str) -> Option<String> {
    let norm = normalize_remote_path(path);
    if norm == "/" {
        return None;
    }
    match norm.rfind('/') {
        Some(0) => Some("/".to_string()),
        Some(idx) => Some(norm[..idx].to_string()),
        None => None,
    }
}

fn mtime_ms_from_attrs(attrs: &FileAttributes) -> u64 {
    attrs.mtime.map(|s| u64::from(s) * 1000).unwrap_or(0)
}

fn owner_string(attrs: &FileAttributes) -> String {
    match (&attrs.user, &attrs.group, attrs.uid, attrs.gid) {
        (Some(u), Some(g), _, _) if !u.is_empty() || !g.is_empty() => format!("{u}:{g}"),
        (_, _, Some(u), Some(g)) => format!("{u}:{g}"),
        (Some(u), _, _, _) if !u.is_empty() => u.clone(),
        (_, _, Some(u), _) => u.to_string(),
        _ => String::new(),
    }
}

impl SessionPool {
    pub async fn connect(
        &self,
        session_id: String,
        data_dir: PathBuf,
        creds: SessionCredentials,
        trust_host_key: Option<String>,
    ) -> Result<ConnectOutcome, AppError> {
        match establish_connection(data_dir.clone(), &creds, trust_host_key).await? {
            Ok((ssh, sftp, home_dir)) => {
                let outcome = ConnectOutcome::Connected {
                    session_id: session_id.clone(),
                    home_dir: home_dir.clone(),
                    host: creds.host.clone(),
                    port: creds.port,
                    username: creds.username.clone(),
                };
                let active = Arc::new(AsyncMutex::new(ActiveSession {
                    creds,
                    data_dir,
                    _ssh: ssh,
                    sftp,
                    home_dir,
                    generation: 1,
                }));
                let mut map = self.sessions.lock().await;
                map.insert(session_id, active);
                Ok(outcome)
            }
            Err(challenge) => Ok(ConnectOutcome::HostKeyChallenge { challenge }),
        }
    }

    pub async fn disconnect(&self, session_id: &str) {
        let removed = {
            let mut map = self.sessions.lock().await;
            map.remove(session_id)
        };
        if let Some(cell) = removed {
            let guard = cell.lock().await;
            let _ = guard.sftp.close().await;
        }
    }

    async fn get_session_cell(&self, session_id: &str) -> Result<Arc<AsyncMutex<ActiveSession>>, AppError> {
        let map = self.sessions.lock().await;
        map.get(session_id)
            .cloned()
            .ok_or_else(|| "SFTP 会话未连接或已断开，请重新连接".to_string()).map_err(AppError::from)
    }

    pub async fn get_sftp(&self, session_id: &str) -> Result<(Arc<SftpSession>, u64), AppError> {
        let cell = self.get_session_cell(session_id).await?;
        let guard = cell.lock().await;
        Ok((guard.sftp.clone(), guard.generation))
    }

    pub async fn reconnect_if_stale(
        &self,
        session_id: &str,
        failed_generation: u64,
    ) -> Result<Arc<SftpSession>, AppError> {
        let cell = self.get_session_cell(session_id).await?;
        let mut guard = cell.lock().await;
        if guard.generation > failed_generation {
            return Ok(guard.sftp.clone());
        }
        let creds = guard.creds.clone();
        let data_dir = guard.data_dir.clone();
        match establish_connection(data_dir, &creds, None).await? {
            Ok((ssh, sftp, home_dir)) => {
                guard._ssh = ssh;
                guard.sftp = sftp.clone();
                guard.home_dir = home_dir;
                guard.generation += 1;
                Ok(sftp)
            }
            Err(_) => Err(AppError::from("重连失败：服务器主机指纹已变更，请手动断开后重新连接确认".to_string())),
        }
    }

    pub async fn run_with_reconnect<F, Fut, T>(
        &self,
        session_id: &str,
        op: F,
    ) -> Result<T, AppError>
    where
        F: Fn(Arc<SftpSession>) -> Fut,
        Fut: std::future::Future<Output = Result<T, SftpError>>,
    {
        let (sftp, gen) = self.get_sftp(session_id).await?;
        match op(sftp).await {
            Ok(v) => Ok(v),
            Err(e) if is_reconnectable_error(&e) => {
                let fresh = self.reconnect_if_stale(session_id, gen).await?;
                op(fresh).await.map_err(|e2| format_sftp_error(&e2)).map_err(AppError::from)
            }
            Err(e) => Err(AppError::from(format_sftp_error(&e))),
        }
    }

    pub async fn list_dir(
        &self,
        session_id: &str,
        path: &str,
        show_hidden: bool,
    ) -> Result<RemoteDirListing, AppError> {
        let req_path = path.trim().to_string();
        self.run_with_reconnect(session_id, move |sftp| {
            let req = req_path.clone();
            async move {
                let cwd = if req.is_empty() || req == "~" {
                    sftp.canonicalize(".")
                        .await
                        .map(|s| normalize_remote_path(&s))
                        .unwrap_or_else(|_| "/".to_string())
                } else {
                    let norm = normalize_remote_path(&req);
                    sftp.canonicalize(norm.clone())
                        .await
                        .map(|s| normalize_remote_path(&s))
                        .unwrap_or(norm)
                };

                let rd = sftp.read_dir(cwd.clone()).await?;
                let mut entries = Vec::new();
                for entry in rd {
                    let name = entry.file_name();
                    if name == "." || name == ".." {
                        continue;
                    }
                    let is_hidden = name.starts_with('.');
                    if !show_hidden && is_hidden {
                        continue;
                    }
                    let full_path = join_remote_path(&cwd, &name);
                    let meta = entry.metadata();
                    let ft = entry.file_type();
                    let is_symlink = ft.is_symlink();
                    let (is_dir, resolved_meta) = if is_symlink {
                        match sftp.metadata(full_path.clone()).await {
                            Ok(target_meta) => (target_meta.file_type().is_dir(), target_meta),
                            Err(_) => (false, meta.clone()),
                        }
                    } else {
                        (ft.is_dir(), meta.clone())
                    };
                    let perm_bits = resolved_meta.permissions.unwrap_or(0) & 0o7777;
                    let perm_string = FilePermissions::from(perm_bits).to_string();
                    let ext = if is_dir {
                        String::new()
                    } else {
                        Path::new(&name)
                            .extension()
                            .and_then(|e| e.to_str())
                            .map(|s| s.to_ascii_lowercase())
                            .unwrap_or_default()
                    };
                    entries.push(RemoteEntry {
                        name,
                        path: full_path,
                        is_dir,
                        is_symlink,
                        size_bytes: if is_dir {
                            0
                        } else {
                            resolved_meta.size.unwrap_or(0)
                        },
                        mtime_ms: mtime_ms_from_attrs(&resolved_meta),
                        permissions: perm_bits,
                        perm_string,
                        owner: owner_string(&resolved_meta),
                        is_hidden,
                        ext,
                    });
                }

                entries.sort_by(|a, b| {
                    b.is_dir
                        .cmp(&a.is_dir)
                        .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                });

                let parent = parent_remote_path(&cwd);
                Ok(RemoteDirListing {
                    cwd,
                    parent,
                    entries,
                })
            }
        })
        .await
    }

    pub async fn stat(&self, session_id: &str, path: &str) -> Result<RemoteFileMeta, AppError> {
        let norm = normalize_remote_path(path);
        self.run_with_reconnect(session_id, move |sftp| {
            let p = norm.clone();
            async move {
                match sftp.metadata(p).await {
                    Ok(meta) => Ok(RemoteFileMeta {
                        exists: true,
                        is_dir: meta.file_type().is_dir(),
                        size_bytes: meta.size.unwrap_or(0),
                        mtime_ms: mtime_ms_from_attrs(&meta),
                        permissions: meta.permissions.unwrap_or(0) & 0o7777,
                    }),
                    Err(SftpError::Status(st)) if st.status_code == StatusCode::NoSuchFile => {
                        Ok(RemoteFileMeta {
                            exists: false,
                            is_dir: false,
                            size_bytes: 0,
                            mtime_ms: 0,
                            permissions: 0,
                        })
                    }
                    Err(e) => Err(e),
                }
            }
        })
        .await
    }

    pub async fn create_dir(&self, session_id: &str, path: &str) -> Result<(), AppError> {
        let norm = normalize_remote_path(path);
        self.run_with_reconnect(session_id, move |sftp| {
            let p = norm.clone();
            async move { sftp.create_dir(p).await }
        })
        .await
    }

    pub async fn create_file(&self, session_id: &str, path: &str) -> Result<(), AppError> {
        let norm = normalize_remote_path(path);
        self.run_with_reconnect(session_id, move |sftp| {
            let p = norm.clone();
            async move {
                if sftp.try_exists(p.clone()).await? {
                    return Err(SftpError::UnexpectedBehavior(
                        "同名远程文件已存在".to_string(),
                    ));
                }
                let f = sftp
                    .open_with_flags(p, OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE)
                    .await?;
                f.close().await?;
                Ok(())
            }
        })
        .await
    }

    pub async fn rename(&self, session_id: &str, from: &str, to: &str) -> Result<(), AppError> {
        let from_norm = normalize_remote_path(from);
        let to_norm = normalize_remote_path(to);
        self.run_with_reconnect(session_id, move |sftp| {
            let f = from_norm.clone();
            let t = to_norm.clone();
            async move {
                if sftp.try_exists(t.clone()).await? {
                    return Err(SftpError::UnexpectedBehavior(
                        "目标名称已存在".to_string(),
                    ));
                }
                sftp.rename(f, t).await
            }
        })
        .await
    }

    pub async fn delete_paths(&self, session_id: &str, paths: Vec<String>) -> Result<(), AppError> {
        let norm_paths: Vec<String> = paths.iter().map(|p| normalize_remote_path(p)).collect();
        for p in &norm_paths {
            if p == "/" {
                return Err(AppError::from("出于安全保护，禁止删除根目录 /".to_string()));
            }
        }
        self.run_with_reconnect(session_id, move |sftp| {
            let list = norm_paths.clone();
            async move {
                for target in list {
                    remove_remote_recursive(&sftp, &target).await?;
                }
                Ok(())
            }
        })
        .await
    }

    pub async fn chmod(
        &self,
        session_id: &str,
        path: &str,
        mode: u32,
        recursive: bool,
    ) -> Result<(), AppError> {
        let norm = normalize_remote_path(path);
        let safe_mode = mode & 0o7777;
        self.run_with_reconnect(session_id, move |sftp| {
            let p = norm.clone();
            async move { chmod_remote_recursive(&sftp, &p, safe_mode, recursive).await }
        })
        .await
    }

    pub async fn read_text_file(
        &self,
        session_id: &str,
        path: &str,
        encoding: Option<String>,
    ) -> Result<FileReadResult, AppError> {
        let norm = normalize_remote_path(path);
        self.run_with_reconnect(session_id, move |sftp| {
            let p = norm.clone();
            let enc = encoding.clone();
            async move {
                let meta = sftp.metadata(p.clone()).await?;
                let size = meta.size.unwrap_or(0);
                if size > MAX_REMOTE_TEXT_BYTES {
                    return Err(SftpError::UnexpectedBehavior(
                        "远程文件超过 100MB 保护上限，请先下载到本地查看".to_string(),
                    ));
                }
                let bytes = sftp.read(p).await?;
                if enc.is_none() {
                    if let Some(mime) = detect_image_mime_from_bytes(&bytes) {
                        return Ok(FileReadResult {
                            content: String::new(),
                            encoding: "IMG".to_string(),
                            eol: default_eol().to_string(),
                            mtime_ms: mtime_ms_from_attrs(&meta),
                            size_bytes: bytes.len() as u64,
                            detected_image_mime: Some(mime.to_string()),
                        });
                    }
                    if let Some(fmt) = detect_unsupported_image_format(&bytes) {
                        return Err(SftpError::UnexpectedBehavior(format!(
                            "检测到 {fmt} 图片格式，当前版本暂不支持直接预览，请下载后使用系统图片查看器打开"
                        )));
                    }
                }
                let (content, detected_enc) = match enc {
                    Some(ref label) => decode_bytes_with_encoding(&bytes, label),
                    None => decode_bytes_auto(&bytes),
                };
                let eol = detect_eol(&content).to_string();
                Ok(FileReadResult {
                    content,
                    encoding: detected_enc,
                    eol,
                    mtime_ms: mtime_ms_from_attrs(&meta),
                    size_bytes: bytes.len() as u64,
                    detected_image_mime: None,
                })
            }
        })
        .await
    }

    pub async fn write_text_file(
        &self,
        session_id: &str,
        path: &str,
        content: String,
        encoding: String,
        eol: Option<String>,
    ) -> Result<FileMeta, AppError> {
        let normalized = normalize_eol(&content, eol.as_deref());
        let bytes = encode_text_lossless(&normalized, &encoding)?;
        let norm = normalize_remote_path(path);

        self.run_with_reconnect(session_id, move |sftp| {
            let p = norm.clone();
            let payload = bytes.clone();
            async move {
                // 优先尝试临时文件 + posix_rename 原子替换；若不支持或目录无写权限则回退直接覆盖写
                let existing_perms = sftp
                    .metadata(p.clone())
                    .await
                    .ok()
                    .and_then(|m| m.permissions);
                let mut wrote_atomically = false;

                if let Some(parent) = parent_remote_path(&p) {
                    let fname = p.rsplit('/').next().unwrap_or("file");
                    let nanos = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_nanos())
                        .unwrap_or(0);
                    let tmp_path = join_remote_path(&parent, &format!(".{fname}.stxt-tmp-{nanos}"));
                    if sftp.write(tmp_path.clone(), &payload).await.is_ok() {
                        if let Some(perms) = existing_perms {
                            let attrs = FileAttributes {
                                permissions: Some(perms & 0o7777),
                                ..Default::default()
                            };
                            let _ = sftp.set_metadata(tmp_path.clone(), attrs).await;
                        }
                        match sftp.posix_rename(tmp_path.clone(), p.clone()).await {
                            Ok(true) => {
                                wrote_atomically = true;
                            }
                            _ => {
                                let _ = sftp.remove_file(tmp_path).await;
                            }
                        }
                    }
                }

                if !wrote_atomically {
                    sftp.write(p.clone(), &payload).await?;
                }

                match sftp.metadata(p).await {
                    Ok(meta) => Ok(FileMeta {
                        exists: true,
                        mtime_ms: mtime_ms_from_attrs(&meta),
                        size_bytes: meta.size.unwrap_or(payload.len() as u64),
                    }),
                    Err(_) => Ok(FileMeta {
                        exists: true,
                        mtime_ms: 0,
                        size_bytes: payload.len() as u64,
                    }),
                }
            }
        })
        .await
    }

    pub async fn read_image_file(
        &self,
        registry: &MediaRegistry,
        session_id: &str,
        path: &str,
    ) -> Result<ImageMediaResult, AppError> {
        let norm = normalize_remote_path(path);
        let norm_for_read = norm.clone();

        let (bytes, mtime_ms) = self
            .run_with_reconnect(session_id, move |sftp| {
                let p = norm_for_read.clone();
                async move {
                    let meta = sftp.metadata(p.clone()).await?;
                    if meta.size.unwrap_or(0) > MAX_REMOTE_IMAGE_BYTES {
                        return Err(SftpError::UnexpectedBehavior(
                            "远程图片超过 50MB 限制".to_string(),
                        ));
                    }
                    let data = sftp.read(p).await?;
                    Ok((data, mtime_ms_from_attrs(&meta)))
                }
            })
            .await?;

        let mime = detect_image_mime_from_bytes(&bytes)
            .or_else(|| image_mime_for_path(Path::new(&norm)))
            .ok_or_else(|| "不支持的图片格式".to_string())?;
        let ext = Path::new(&norm)
            .extension()
            .and_then(|e| e.to_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_else(|| match mime {
                "image/png" => "png".to_string(),
                "image/jpeg" => "jpg".to_string(),
                "image/gif" => "gif".to_string(),
                "image/webp" => "webp".to_string(),
                "image/bmp" => "bmp".to_string(),
                "image/svg+xml" => "svg".to_string(),
                "image/x-icon" => "ico".to_string(),
                "image/avif" => "avif".to_string(),
                _ => "bin".to_string(),
            });

        let size_bytes = bytes.len() as u64;
        let cache_dir = std::env::temp_dir().join("stxt-sftp-img-cache");
        std::fs::create_dir_all(&cache_dir).map_err(|e| format!("创建远程图片缓存目录失败: {e}"))?;

        let mut hasher = Sha256::new();
        hasher.update(session_id.as_bytes());
        hasher.update(b":");
        hasher.update(path.as_bytes());
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(24);
        for b in &digest[..12] {
            use std::fmt::Write as _;
            let _ = write!(&mut hex, "{b:02x}");
        }
        let cache_file = cache_dir.join(format!("{hex}.{ext}"));
        atomic_write_bytes(&cache_file, &bytes)?;

        let id = registry.register("sftp_img", cache_file, mime, MAX_REMOTE_IMAGE_BYTES);
        let url = registry.build_url(&id, mtime_ms / 1000);
        Ok(ImageMediaResult {
            url,
            size_bytes,
            mime: mime.to_string(),
        })
    }

    pub async fn read_pdf_file(
        &self,
        registry: &MediaRegistry,
        session_id: &str,
        path: &str,
    ) -> Result<ImageMediaResult, AppError> {
        let norm = normalize_remote_path(path);
        let norm_for_read = norm.clone();

        let (bytes, mtime_ms) = self
            .run_with_reconnect(session_id, move |sftp| {
                let p = norm_for_read.clone();
                async move {
                    let meta = sftp.metadata(p.clone()).await?;
                    if meta.size.unwrap_or(0) > MAX_REMOTE_PDF_BYTES {
                        return Err(SftpError::UnexpectedBehavior(
                            "远程 PDF 超过 100MB 限制".to_string(),
                        ));
                    }
                    let data = sftp.read(p).await?;
                    Ok((data, mtime_ms_from_attrs(&meta)))
                }
            })
            .await?;

        if bytes.len() as u64 > MAX_REMOTE_PDF_BYTES {
            return Err(AppError::from("远程 PDF 超过 100MB 限制".to_string()));
        }
        if !is_pdf_bytes(&bytes) {
            return Err(AppError::from(
                "这不是有效的 PDF 文件，或文件已损坏".to_string(),
            ));
        }

        let size_bytes = bytes.len() as u64;
        let cache_dir = std::env::temp_dir().join("stxt-sftp-pdf-cache");
        std::fs::create_dir_all(&cache_dir)
            .map_err(|e| format!("创建远程 PDF 缓存目录失败: {e}"))?;
        prune_remote_pdf_cache(&cache_dir, 16, Duration::from_secs(24 * 3600));

        let mut hasher = Sha256::new();
        hasher.update(session_id.as_bytes());
        hasher.update(b":");
        hasher.update(norm.as_bytes());
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(24);
        for b in &digest[..12] {
            use std::fmt::Write as _;
            let _ = write!(&mut hex, "{b:02x}");
        }
        let cache_file = cache_dir.join(format!("{hex}.pdf"));
        atomic_write_bytes(&cache_file, &bytes)?;

        let id = registry.register("sftp_pdf", cache_file, "application/pdf", MAX_REMOTE_PDF_BYTES);
        let url = registry.build_url(&id, mtime_ms / 1000);
        Ok(ImageMediaResult {
            url,
            size_bytes,
            mime: "application/pdf".to_string(),
        })
    }

    pub async fn list_sibling_images(
        &self,
        session_id: &str,
        path: &str,
    ) -> Result<Vec<String>, AppError> {
        let norm = normalize_remote_path(path);
        let Some(parent) = parent_remote_path(&norm) else {
            return Ok(vec![norm]);
        };
        let listing = self.list_dir(session_id, &parent, true).await?;
        let mut items: Vec<String> = listing
            .entries
            .into_iter()
            .filter(|e| !e.is_dir && image_mime_for_path(Path::new(&e.name)).is_some())
            .map(|e| e.path)
            .collect();
        items.sort_by_key(|a| a.to_lowercase());
        if items.is_empty() {
            items.push(norm);
        }
        Ok(items)
    }
}

async fn remove_remote_recursive(sftp: &SftpSession, path: &str) -> Result<(), SftpError> {
    let meta = sftp.symlink_metadata(path).await?;
    if meta.file_type() == FileType::Dir {
        let mut stack = vec![(path.to_string(), false)];
        while let Some((cur, expanded)) = stack.pop() {
            if expanded {
                sftp.remove_dir(cur).await?;
            } else {
                stack.push((cur.clone(), true));
                let rd = sftp.read_dir(cur.clone()).await?;
                for entry in rd {
                    let name = entry.file_name();
                    if name == "." || name == ".." {
                        continue;
                    }
                    let child = join_remote_path(&cur, &name);
                    if entry.file_type() == FileType::Dir {
                        stack.push((child, false));
                    } else {
                        sftp.remove_file(child).await?;
                    }
                }
            }
        }
    } else {
        sftp.remove_file(path).await?;
    }
    Ok(())
}

async fn chmod_remote_recursive(
    sftp: &SftpSession,
    path: &str,
    mode: u32,
    recursive: bool,
) -> Result<(), SftpError> {
    let attrs = FileAttributes {
        permissions: Some(mode),
        ..Default::default()
    };
    sftp.set_metadata(path, attrs.clone()).await?;
    if !recursive {
        return Ok(());
    }
    let meta = sftp.symlink_metadata(path).await?;
    if meta.file_type() != FileType::Dir {
        return Ok(());
    }
    let mut stack = vec![path.to_string()];
    while let Some(dir) = stack.pop() {
        let rd = sftp.read_dir(dir.clone()).await?;
        for entry in rd {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            if entry.file_type() == FileType::Symlink {
                continue;
            }
            let child = join_remote_path(&dir, &name);
            sftp.set_metadata(child.clone(), attrs.clone()).await?;
            if entry.file_type() == FileType::Dir {
                stack.push(child);
            }
        }
    }
    Ok(())
}

pub fn format_sftp_error(err: &SftpError) -> String {
    match err {
        SftpError::Status(st) => match st.status_code {
            StatusCode::NoSuchFile => "远程文件或目录不存在".to_string(),
            StatusCode::PermissionDenied => "权限不足，服务器拒绝执行该操作".to_string(),
            StatusCode::Failure => {
                if st.error_message.is_empty() {
                    "服务器操作失败".to_string()
                } else {
                    format!("服务器操作失败: {}", st.error_message)
                }
            }
            _ => format!("SFTP 错误 ({:?}): {}", st.status_code, st.error_message),
        },
        SftpError::Timeout => "SFTP 操作超时，请检查网络连接".to_string(),
        SftpError::UnexpectedBehavior(msg) => msg.clone(),
        other => format!("SFTP 通信异常: {other}"),
    }
}

fn prune_remote_pdf_cache(dir: &Path, max_files: usize, max_age: Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    let mut kept: Vec<(PathBuf, SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let modified = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .unwrap_or(UNIX_EPOCH);
        let expired = now
            .duration_since(modified)
            .map(|age| age > max_age)
            .unwrap_or(false);
        if expired {
            let _ = std::fs::remove_file(&path);
        } else {
            kept.push((path, modified));
        }
    }
    if kept.len() > max_files {
        kept.sort_by_key(|(_, modified)| *modified);
        let remove_count = kept.len() - max_files;
        for (path, _) in kept.into_iter().take(remove_count) {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_remote_path_helpers() {
        assert_eq!(normalize_remote_path(""), "/");
        assert_eq!(normalize_remote_path("/"), "/");
        assert_eq!(normalize_remote_path("/var/www//html/"), "/var/www/html");
        assert_eq!(normalize_remote_path("/var/www/../log/./nginx"), "/var/log/nginx");
        assert_eq!(normalize_remote_path("\\etc\\nginx\\"), "/etc/nginx");

        assert_eq!(join_remote_path("/", "etc"), "/etc");
        assert_eq!(join_remote_path("/etc/nginx", "nginx.conf"), "/etc/nginx/nginx.conf");
        assert_eq!(parent_remote_path("/"), None);
        assert_eq!(parent_remote_path("/etc"), Some("/".to_string()));
        assert_eq!(
            parent_remote_path("/etc/nginx/nginx.conf"),
            Some("/etc/nginx".to_string())
        );
    }
}
