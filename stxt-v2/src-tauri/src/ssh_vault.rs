use crate::error::AppError;
use crate::fs_ops::atomic_write_bytes;
use aes_gcm::{
    aead::{Aead, Generate, KeyInit},
    Aes256Gcm, Key, Nonce,
};
use argon2::Argon2;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use zeroize::Zeroizing;

const SSH_VAULT_FILE_NAME: &str = "ssh-vault.json";
const SSH_VAULT_VERSION: u32 = 1;
const MIN_MASTER_PASSWORD_LEN: usize = 4;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SshHostProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub group: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub private_key: String,
    #[serde(default)]
    pub passphrase: String,
    #[serde(default)]
    pub updated_at_ms: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SshHostSummary {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub group: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub has_password: bool,
    pub has_private_key: bool,
    pub has_passphrase: bool,
    pub updated_at_ms: u64,
}

impl From<&SshHostProfile> for SshHostSummary {
    fn from(s: &SshHostProfile) -> Self {
        Self {
            id: s.id.clone(),
            name: s.name.clone(),
            group: s.group.clone(),
            host: s.host.clone(),
            port: s.port,
            username: s.username.clone(),
            has_password: !s.password.is_empty(),
            has_private_key: !s.private_key.is_empty(),
            has_passphrase: !s.passphrase.is_empty(),
            updated_at_ms: s.updated_at_ms,
        }
    }
}

#[derive(Deserialize, Clone, Debug)]
pub struct SshHostSaveInput {
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub group: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    /// `None` 表示编辑时保留原密码；`Some("")` 表示清除；`Some(pw)` 表示更新
    pub password: Option<String>,
    /// `None` 表示编辑时保留原私钥；`Some("")` 表示清除；`Some(pk)` 表示更新
    #[serde(default)]
    pub private_key: Option<String>,
    /// `None` 表示编辑时保留原口令；`Some("")` 表示清除；`Some(pp)` 表示更新
    #[serde(default)]
    pub passphrase: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct SshVaultStatus {
    pub initialized: bool,
    pub unlocked: bool,
    pub host_count: usize,
}

#[derive(Serialize, Deserialize)]
struct SshVaultFile {
    version: u32,
    kdf: String,
    salt_b64: String,
    nonce_b64: String,
    ciphertext_b64: String,
}

#[derive(Serialize, Deserialize, Default)]
struct SshVaultPayload {
    hosts: Vec<SshHostProfile>,
}

struct UnlockedSshVault {
    key: Zeroizing<[u8; 32]>,
    salt: [u8; 16],
    hosts: Vec<SshHostProfile>,
}

#[derive(Default)]
pub struct SshVaultStore {
    unlocked: Option<UnlockedSshVault>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

type GcmNonce = Nonce<aes_gcm::aes::cipher::consts::U12>;

fn random_salt_16() -> [u8; 16] {
    let a = GcmNonce::generate();
    let b = GcmNonce::generate();
    let mut salt = [0u8; 16];
    salt[..12].copy_from_slice(a.as_slice());
    salt[12..16].copy_from_slice(&b.as_slice()[..4]);
    salt
}

fn derive_key(master_password: &str, salt: &[u8; 16]) -> Result<Zeroizing<[u8; 32]>, AppError> {
    let mut out = Zeroizing::new([0u8; 32]);
    Argon2::default()
        .hash_password_into(master_password.as_bytes(), salt, out.as_mut())
        .map_err(|e| AppError::from(format!("SSH 主密码密钥派生失败: {e}")))?;
    Ok(out)
}

fn encrypt_payload(
    key: &[u8; 32],
    salt: &[u8; 16],
    payload: &SshVaultPayload,
) -> Result<SshVaultFile, AppError> {
    let plain = Zeroizing::new(
        serde_json::to_vec(payload)
            .map_err(|e| AppError::from(format!("序列化 SSH 主机数据失败: {e}")))?,
    );
    let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(*key));
    let nonce = GcmNonce::generate();
    let ciphertext = cipher
        .encrypt(&nonce, plain.as_slice())
        .map_err(|e| AppError::from(format!("加密 SSH 主机数据失败: {e}")))?;
    Ok(SshVaultFile {
        version: SSH_VAULT_VERSION,
        kdf: "argon2id".to_string(),
        salt_b64: BASE64.encode(salt),
        nonce_b64: BASE64.encode(nonce.as_slice()),
        ciphertext_b64: BASE64.encode(ciphertext),
    })
}

fn decrypt_payload(key: &[u8; 32], file: &SshVaultFile) -> Result<SshVaultPayload, AppError> {
    let nonce_vec = BASE64
        .decode(&file.nonce_b64)
        .map_err(|_| AppError::from("SSH 主机库格式损坏（无效 nonce）".to_string()))?;
    let nonce_arr: [u8; 12] = nonce_vec
        .try_into()
        .map_err(|_| AppError::from("SSH 主机库格式损坏（nonce 长度错误）".to_string()))?;
    let ciphertext = BASE64
        .decode(&file.ciphertext_b64)
        .map_err(|_| AppError::from("SSH 主机库格式损坏（无效密文）".to_string()))?;

    let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(*key));
    let nonce = GcmNonce::from(nonce_arr);
    let plain = Zeroizing::new(
        cipher
            .decrypt(&nonce, ciphertext.as_slice())
            .map_err(|_| AppError::from("SSH 主密码错误或数据已被篡改".to_string()))?,
    );
    serde_json::from_slice::<SshVaultPayload>(plain.as_slice())
        .map_err(|e| AppError::from(format!("解析 SSH 主机数据失败: {e}")))
}

fn vault_path(data_dir: &Path) -> PathBuf {
    data_dir.join(SSH_VAULT_FILE_NAME)
}

fn write_vault_file(data_dir: &Path, vf: &SshVaultFile) -> Result<(), AppError> {
    let bytes = serde_json::to_vec_pretty(vf)
        .map_err(|e| AppError::from(format!("序列化 SSH 加密库失败: {e}")))?;
    atomic_write_bytes(&vault_path(data_dir), &bytes)
        .map_err(|e| AppError::from(format!("写入 SSH 加密库失败: {e}")))
}

fn read_vault_file(data_dir: &Path) -> Result<(SshVaultFile, [u8; 16]), AppError> {
    let raw = fs::read_to_string(vault_path(data_dir))
        .map_err(|e| AppError::from(format!("读取 SSH 加密库失败: {e}")))?;
    let vf: SshVaultFile = serde_json::from_str(&raw)
        .map_err(|e| AppError::from(format!("解析 SSH 加密库文件失败: {e}")))?;
    let salt_vec = BASE64
        .decode(&vf.salt_b64)
        .map_err(|_| AppError::from("SSH 加密库格式损坏（无效 salt）".to_string()))?;
    let salt: [u8; 16] = salt_vec
        .try_into()
        .map_err(|_| AppError::from("SSH 加密库格式损坏（salt 长度错误）".to_string()))?;
    Ok((vf, salt))
}

impl SshVaultStore {
    pub fn status(&self, data_dir: &Path) -> SshVaultStatus {
        let initialized = vault_path(data_dir).is_file();
        let (unlocked, host_count) = match &self.unlocked {
            Some(u) => (true, u.hosts.len()),
            None => (false, 0),
        };
        SshVaultStatus {
            initialized,
            unlocked,
            host_count,
        }
    }

    pub fn init(
        &mut self,
        data_dir: &Path,
        master_password: &str,
    ) -> Result<SshVaultStatus, AppError> {
        if master_password.chars().count() < MIN_MASTER_PASSWORD_LEN {
            return Err(AppError::from(format!(
                "主密码长度至少需要 {MIN_MASTER_PASSWORD_LEN} 位"
            )));
        }
        let salt = random_salt_16();
        let key = derive_key(master_password, &salt)?;
        let payload = SshVaultPayload::default();
        let vf = encrypt_payload(&key, &salt, &payload)?;
        write_vault_file(data_dir, &vf)?;
        self.unlocked = Some(UnlockedSshVault {
            key,
            salt,
            hosts: Vec::new(),
        });
        Ok(self.status(data_dir))
    }

    pub fn unlock(
        &mut self,
        data_dir: &Path,
        master_password: &str,
    ) -> Result<Vec<SshHostSummary>, AppError> {
        let (vf, salt) = read_vault_file(data_dir)?;
        let key = derive_key(master_password, &salt)?;
        let payload = decrypt_payload(&key, &vf)?;
        let summaries = payload.hosts.iter().map(SshHostSummary::from).collect();
        self.unlocked = Some(UnlockedSshVault {
            key,
            salt,
            hosts: payload.hosts,
        });
        Ok(summaries)
    }

    pub fn lock(&mut self) {
        self.unlocked = None;
    }

    pub fn list_hosts(&self) -> Result<Vec<SshHostSummary>, AppError> {
        let u = self
            .unlocked
            .as_ref()
            .ok_or_else(|| AppError::from("SSH 主机库已锁定".to_string()))?;
        Ok(u.hosts.iter().map(SshHostSummary::from).collect())
    }

    pub fn get_host_full(&self, id: &str) -> Result<SshHostProfile, AppError> {
        let u = self
            .unlocked
            .as_ref()
            .ok_or_else(|| AppError::from("SSH 主机库已锁定，请先解锁".to_string()))?;
        u.hosts
            .iter()
            .find(|s| s.id == id)
            .cloned()
            .ok_or_else(|| AppError::from("未找到指定的 SSH 主机配置".to_string()))
    }

    pub fn save_host(
        &mut self,
        data_dir: &Path,
        input: SshHostSaveInput,
    ) -> Result<SshHostSummary, AppError> {
        let u = self
            .unlocked
            .as_mut()
            .ok_or_else(|| AppError::from("请先解锁 SSH 主机库再保存主机".to_string()))?;
        let host = input.host.trim().to_string();
        let username = input.username.trim().to_string();
        if host.is_empty() {
            return Err(AppError::from("服务器主机地址不能为空".to_string()));
        }
        if username.is_empty() {
            return Err(AppError::from("登录用户名不能为空".to_string()));
        }
        let port = if input.port == 0 { 22 } else { input.port };
        let name = if input.name.trim().is_empty() {
            format!("{username}@{host}")
        } else {
            input.name.trim().to_string()
        };
        let group = input.group.trim().to_string();
        let ts = now_ms();

        let saved_summary = if let Some(ref edit_id) = input.id {
            if let Some(existing) = u.hosts.iter_mut().find(|s| &s.id == edit_id) {
                existing.name = name;
                existing.group = group;
                existing.host = host;
                existing.port = port;
                existing.username = username;
                if let Some(pw) = input.password {
                    existing.password = pw;
                }
                if let Some(pk) = input.private_key {
                    existing.private_key = pk;
                }
                if let Some(pp) = input.passphrase {
                    existing.passphrase = pp;
                }
                existing.updated_at_ms = ts;
                SshHostSummary::from(&*existing)
            } else {
                let profile = SshHostProfile {
                    id: edit_id.clone(),
                    name,
                    group,
                    host,
                    port,
                    username,
                    password: input.password.unwrap_or_default(),
                    private_key: input.private_key.unwrap_or_default(),
                    passphrase: input.passphrase.unwrap_or_default(),
                    updated_at_ms: ts,
                };
                let summary = SshHostSummary::from(&profile);
                u.hosts.push(profile);
                summary
            }
        } else {
            let new_id = format!("ssh_host_{}_{}", ts, u.hosts.len() + 1);
            let profile = SshHostProfile {
                id: new_id,
                name,
                group,
                host,
                port,
                username,
                password: input.password.unwrap_or_default(),
                private_key: input.private_key.unwrap_or_default(),
                passphrase: input.passphrase.unwrap_or_default(),
                updated_at_ms: ts,
            };
            let summary = SshHostSummary::from(&profile);
            u.hosts.push(profile);
            summary
        };

        let vf = encrypt_payload(
            &u.key,
            &u.salt,
            &SshVaultPayload {
                hosts: u.hosts.clone(),
            },
        )?;
        write_vault_file(data_dir, &vf)?;
        Ok(saved_summary)
    }

    pub fn delete_host(&mut self, data_dir: &Path, id: &str) -> Result<(), AppError> {
        let u = self
            .unlocked
            .as_mut()
            .ok_or_else(|| AppError::from("SSH 主机库已锁定".to_string()))?;
        let before = u.hosts.len();
        u.hosts.retain(|s| s.id != id);
        if u.hosts.len() == before {
            return Err(AppError::from("未找到要删除的 SSH 主机".to_string()));
        }
        let vf = encrypt_payload(
            &u.key,
            &u.salt,
            &SshVaultPayload {
                hosts: u.hosts.clone(),
            },
        )?;
        write_vault_file(data_dir, &vf)
    }

    /// 导出磁盘上的原始密文 JSON（零知识：绝不包含任何明文密码或私钥）
    pub fn export_raw(&self, data_dir: &Path) -> Result<String, AppError> {
        let p = vault_path(data_dir);
        if !p.is_file() {
            return Err(AppError::from("尚未创建 SSH 主机加密库，请先添加并保存至少一台主机".to_string()));
        }
        fs::read_to_string(&p)
            .map_err(|e| AppError::from(format!("读取 SSH 加密库失败: {e}")))
    }

    /// 校验并导入原始密文 JSON 到本地，导入后自动锁定等待主密码解锁验证
    pub fn import_raw(&mut self, data_dir: &Path, raw_json: &str) -> Result<(), AppError> {
        let vf: SshVaultFile = serde_json::from_str(raw_json)
            .map_err(|e| AppError::from(format!("备份文件不是有效的 SSH 加密库 JSON: {e}")))?;
        let salt_vec = BASE64
            .decode(&vf.salt_b64)
            .map_err(|_| AppError::from("备份文件格式损坏（无效 salt）".to_string()))?;
        if salt_vec.len() != 16 {
            return Err(AppError::from("备份文件格式损坏（salt 长度错误）".to_string()));
        }
        let nonce_vec = BASE64
            .decode(&vf.nonce_b64)
            .map_err(|_| AppError::from("备份文件格式损坏（无效 nonce）".to_string()))?;
        if nonce_vec.len() != 12 {
            return Err(AppError::from("备份文件格式损坏（nonce 长度错误）".to_string()));
        }
        BASE64
            .decode(&vf.ciphertext_b64)
            .map_err(|_| AppError::from("备份文件格式损坏（无效密文）".to_string()))?;
        write_vault_file(data_dir, &vf)?;
        self.unlocked = None;
        Ok(())
    }
}
