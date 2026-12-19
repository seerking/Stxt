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
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use zeroize::Zeroizing;

const VAULT_FILE_NAME: &str = "sftp-vault.json";
const VAULT_VERSION: u32 = 1;
const MIN_MASTER_PASSWORD_LEN: usize = 4;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SiteProfile {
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
    pub default_local_dir: String,
    #[serde(default)]
    pub default_remote_dir: String,
    #[serde(default)]
    pub updated_at_ms: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SiteSummary {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub group: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub has_password: bool,
    #[serde(default)]
    pub has_private_key: bool,
    #[serde(default)]
    pub has_passphrase: bool,
    pub default_local_dir: String,
    pub default_remote_dir: String,
    pub updated_at_ms: u64,
}

impl From<&SiteProfile> for SiteSummary {
    fn from(s: &SiteProfile) -> Self {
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
            default_local_dir: s.default_local_dir.clone(),
            default_remote_dir: s.default_remote_dir.clone(),
            updated_at_ms: s.updated_at_ms,
        }
    }
}

#[derive(Deserialize, Clone, Debug)]
pub struct SiteSaveInput {
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub group: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    /// `None` 表示编辑时保留原有密码；`Some("")` 表示清除密码；`Some(pw)` 表示更新密码
    pub password: Option<String>,
    /// `None` 表示保留原有私钥；`Some("")` 表示清除私钥；`Some(key)` 表示更新私钥
    #[serde(default)]
    pub private_key: Option<String>,
    /// `None` 表示保留原有口令；`Some("")` 表示清除口令；`Some(pp)` 表示更新口令
    #[serde(default)]
    pub passphrase: Option<String>,
    #[serde(default)]
    pub default_local_dir: String,
    #[serde(default)]
    pub default_remote_dir: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct VaultStatus {
    pub initialized: bool,
    pub unlocked: bool,
    pub site_count: usize,
}

#[derive(Serialize, Deserialize)]
struct VaultFile {
    version: u32,
    kdf: String,
    salt_b64: String,
    nonce_b64: String,
    ciphertext_b64: String,
}

#[derive(Serialize, Deserialize, Default)]
struct VaultPayload {
    sites: Vec<SiteProfile>,
}

struct UnlockedVault {
    key: Zeroizing<[u8; 32]>,
    salt: [u8; 16],
    sites: Vec<SiteProfile>,
}

#[derive(Default)]
pub struct VaultStore {
    unlocked: Option<UnlockedVault>,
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
        .map_err(|e| format!("主密码密钥派生失败: {e}"))?;
    Ok(out)
}

fn encrypt_payload(
    key: &[u8; 32],
    salt: &[u8; 16],
    payload: &VaultPayload,
) -> Result<VaultFile, AppError> {
    let plain = Zeroizing::new(
        serde_json::to_vec(payload).map_err(|e| format!("序列化站点数据失败: {e}"))?,
    );
    let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(*key));
    let nonce = GcmNonce::generate();
    let ciphertext = cipher
        .encrypt(&nonce, plain.as_slice())
        .map_err(|e| format!("加密站点数据失败: {e}"))?;
    Ok(VaultFile {
        version: VAULT_VERSION,
        kdf: "argon2id".to_string(),
        salt_b64: BASE64.encode(salt),
        nonce_b64: BASE64.encode(nonce.as_slice()),
        ciphertext_b64: BASE64.encode(ciphertext),
    })
}

fn decrypt_payload(key: &[u8; 32], file: &VaultFile) -> Result<VaultPayload, AppError> {
    let nonce_vec = BASE64
        .decode(&file.nonce_b64)
        .map_err(|_| "站点加密库格式损坏（无效 nonce）".to_string())?;
    let nonce_arr: [u8; 12] = nonce_vec
        .try_into()
        .map_err(|_| "站点加密库格式损坏（nonce 长度错误）".to_string())?;
    let ciphertext = BASE64
        .decode(&file.ciphertext_b64)
        .map_err(|_| "站点加密库格式损坏（无效密文）".to_string())?;

    let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(*key));
    let nonce = GcmNonce::from(nonce_arr);
    let plain = Zeroizing::new(
        cipher
            .decrypt(&nonce, ciphertext.as_slice())
            .map_err(|_| "主密码错误或站点库数据已被篡改".to_string())?,
    );
    serde_json::from_slice::<VaultPayload>(plain.as_slice())
        .map_err(|e| format!("解析站点数据失败: {e}")).map_err(AppError::from)
}

fn vault_path(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join(VAULT_FILE_NAME)
}

fn write_vault_file(data_dir: &Path, vf: &VaultFile) -> Result<(), AppError> {
    let bytes = serde_json::to_vec_pretty(vf).map_err(|e| format!("序列化加密库失败: {e}"))?;
    atomic_write_bytes(&vault_path(data_dir), &bytes)
}

fn read_vault_file(data_dir: &Path) -> Result<VaultFile, AppError> {
    let p = vault_path(data_dir);
    let bytes = fs::read(&p).map_err(|e| format!("读取站点加密库失败: {e}"))?;
    serde_json::from_slice::<VaultFile>(&bytes)
        .map_err(|e| format!("解析站点加密库文件失败: {e}")).map_err(AppError::from)
}

fn validate_master_password(pw: &str) -> Result<(), AppError> {
    if pw.chars().count() < MIN_MASTER_PASSWORD_LEN {
        return Err(AppError::from(format!("主密码长度至少为 {MIN_MASTER_PASSWORD_LEN} 位")));
    }
    Ok(())
}

impl VaultStore {
    pub fn status(&self, data_dir: &Path) -> VaultStatus {
        let initialized = vault_path(data_dir).is_file();
        match &self.unlocked {
            Some(u) if initialized => VaultStatus {
                initialized: true,
                unlocked: true,
                site_count: u.sites.len(),
            },
            _ => VaultStatus {
                initialized,
                unlocked: false,
                site_count: 0,
            },
        }
    }

    pub fn init(&mut self, data_dir: &Path, master_password: &str) -> Result<VaultStatus, AppError> {
        validate_master_password(master_password)?;
        if vault_path(data_dir).is_file() {
            return Err(AppError::from("主密码库已存在，请先解锁或选择重置".to_string()));
        }
        let salt = random_salt_16();
        let key = derive_key(master_password, &salt)?;
        let payload = VaultPayload { sites: Vec::new() };
        let vf = encrypt_payload(&key, &salt, &payload)?;
        write_vault_file(data_dir, &vf)?;
        self.unlocked = Some(UnlockedVault {
            key,
            salt,
            sites: Vec::new(),
        });
        Ok(self.status(data_dir))
    }

    pub fn unlock(
        &mut self,
        data_dir: &Path,
        master_password: &str,
    ) -> Result<Vec<SiteSummary>, AppError> {
        let vf = read_vault_file(data_dir)?;
        if vf.version != VAULT_VERSION {
            return Err(AppError::from(format!("不支持的站点库版本: {}", vf.version)));
        }
        let salt_vec = BASE64
            .decode(&vf.salt_b64)
            .map_err(|_| "站点加密库格式损坏（无效 salt）".to_string())?;
        let salt: [u8; 16] = salt_vec
            .try_into()
            .map_err(|_| "站点加密库格式损坏（salt 长度错误）".to_string())?;
        let key = derive_key(master_password, &salt)?;
        let payload = decrypt_payload(&key, &vf)?;
        let summaries = payload.sites.iter().map(SiteSummary::from).collect();
        self.unlocked = Some(UnlockedVault {
            key,
            salt,
            sites: payload.sites,
        });
        Ok(summaries)
    }

    pub fn lock(&mut self) {
        self.unlocked = None;
    }

    pub fn change_password(
        &mut self,
        data_dir: &Path,
        old_password: &str,
        new_password: &str,
    ) -> Result<(), AppError> {
        validate_master_password(new_password)?;
        // Verify old password against file on disk
        let vf = read_vault_file(data_dir)?;
        let old_salt_vec = BASE64
            .decode(&vf.salt_b64)
            .map_err(|_| "站点加密库格式损坏".to_string())?;
        let old_salt: [u8; 16] = old_salt_vec
            .try_into()
            .map_err(|_| "站点加密库格式损坏".to_string())?;
        let old_key = derive_key(old_password, &old_salt)?;
        let payload = decrypt_payload(&old_key, &vf)?;

        let new_salt = random_salt_16();
        let new_key = derive_key(new_password, &new_salt)?;
        let new_vf = encrypt_payload(&new_key, &new_salt, &payload)?;
        write_vault_file(data_dir, &new_vf)?;
        self.unlocked = Some(UnlockedVault {
            key: new_key,
            salt: new_salt,
            sites: payload.sites,
        });
        Ok(())
    }

    pub fn reset(&mut self, data_dir: &Path) -> Result<(), AppError> {
        self.unlocked = None;
        let p = vault_path(data_dir);
        if p.exists() {
            fs::remove_file(&p).map_err(|e| format!("重置站点库失败: {e}"))?;
        }
        Ok(())
    }

    pub fn list_sites(&self) -> Result<Vec<SiteSummary>, AppError> {
        let u = self
            .unlocked
            .as_ref()
            .ok_or_else(|| "站点密码库尚未解锁".to_string())?;
        Ok(u.sites.iter().map(SiteSummary::from).collect())
    }

    pub fn get_site_full(&self, id: &str) -> Result<SiteProfile, AppError> {
        let u = self
            .unlocked
            .as_ref()
            .ok_or_else(|| "站点密码库尚未解锁".to_string())?;
        u.sites
            .iter()
            .find(|s| s.id == id)
            .cloned()
            .ok_or_else(|| "未找到指定 SFTP 站点".to_string()).map_err(AppError::from)
    }

    pub fn save_site(
        &mut self,
        data_dir: &Path,
        input: SiteSaveInput,
    ) -> Result<SiteSummary, AppError> {
        let u = self
            .unlocked
            .as_mut()
            .ok_or_else(|| "请先解锁主密码库再保存站点".to_string())?;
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
            if let Some(existing) = u.sites.iter_mut().find(|s| &s.id == edit_id) {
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
                existing.default_local_dir = input.default_local_dir.trim().to_string();
                existing.default_remote_dir = input.default_remote_dir.trim().to_string();
                existing.updated_at_ms = ts;
                SiteSummary::from(&*existing)
            } else {
                let profile = SiteProfile {
                    id: edit_id.clone(),
                    name,
                    group,
                    host,
                    port,
                    username,
                    password: input.password.unwrap_or_default(),
                    private_key: input.private_key.unwrap_or_default(),
                    passphrase: input.passphrase.unwrap_or_default(),
                    default_local_dir: input.default_local_dir.trim().to_string(),
                    default_remote_dir: input.default_remote_dir.trim().to_string(),
                    updated_at_ms: ts,
                };
                let summary = SiteSummary::from(&profile);
                u.sites.push(profile);
                summary
            }
        } else {
            let new_id = format!("site_{}_{}", ts, u.sites.len() + 1);
            let profile = SiteProfile {
                id: new_id,
                name,
                group,
                host,
                port,
                username,
                password: input.password.unwrap_or_default(),
                private_key: input.private_key.unwrap_or_default(),
                passphrase: input.passphrase.unwrap_or_default(),
                default_local_dir: input.default_local_dir.trim().to_string(),
                default_remote_dir: input.default_remote_dir.trim().to_string(),
                updated_at_ms: ts,
            };
            let summary = SiteSummary::from(&profile);
            u.sites.push(profile);
            summary
        };

        let vf = encrypt_payload(
            &u.key,
            &u.salt,
            &VaultPayload {
                sites: u.sites.clone(),
            },
        )?;
        write_vault_file(data_dir, &vf)?;
        Ok(saved_summary)
    }

    pub fn delete_site(&mut self, data_dir: &Path, id: &str) -> Result<(), AppError> {
        let u = self
            .unlocked
            .as_mut()
            .ok_or_else(|| "请先解锁主密码库".to_string())?;
        let before = u.sites.len();
        u.sites.retain(|s| s.id != id);
        if u.sites.len() != before {
            let vf = encrypt_payload(
                &u.key,
                &u.salt,
                &VaultPayload {
                    sites: u.sites.clone(),
                },
            )?;
            write_vault_file(data_dir, &vf)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "stxt-sftp-vault-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_vault_lifecycle_encrypt_unlock_and_change_password() {
        let dir = temp_test_dir("lifecycle");
        let mut store = VaultStore::default();
        assert!(!store.status(&dir).initialized);

        // Short password rejected
        assert!(store.init(&dir, "123").is_err());

        // Initialize vault
        let st = store.init(&dir, "master-pass-2026").unwrap();
        assert!(st.initialized && st.unlocked && st.site_count == 0);

        // Save a site
        let saved = store
            .save_site(
                &dir,
                SiteSaveInput {
                    id: None,
                    name: "Prod Server".into(),
                    group: String::new(),
                    host: "10.0.0.8".into(),
                    port: 2222,
                    username: "deploy".into(),
                    password: Some("s3cr3t!".into()),
                    private_key: None,
                    passphrase: None,
                    default_local_dir: "C:\\work".into(),
                    default_remote_dir: "/srv/app".into(),
                },
            )
            .unwrap();
        assert!(saved.has_password);

        // Verify raw file on disk does NOT contain plaintext password or host
        let raw_json = fs::read_to_string(vault_path(&dir)).unwrap();
        assert!(!raw_json.contains("s3cr3t!"));
        assert!(!raw_json.contains("10.0.0.8"));

        // Lock and unlock with wrong password must fail
        store.lock();
        assert!(!store.status(&dir).unlocked);
        assert!(store.unlock(&dir, "wrong-password").is_err());

        // Unlock with correct password succeeds and preserves secret
        let list = store.unlock(&dir, "master-pass-2026").unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].host, "10.0.0.8");
        let full = store.get_site_full(&saved.id).unwrap();
        assert_eq!(full.password, "s3cr3t!");

        // Editing with password=None keeps old password
        store
            .save_site(
                &dir,
                SiteSaveInput {
                    id: Some(saved.id.clone()),
                    name: "Prod Renamed".into(),
                    group: String::new(),
                    host: "10.0.0.8".into(),
                    port: 2222,
                    username: "deploy".into(),
                    password: None,
                    private_key: None,
                    passphrase: None,
                    default_local_dir: "".into(),
                    default_remote_dir: "/srv/app".into(),
                },
            )
            .unwrap();
        assert_eq!(store.get_site_full(&saved.id).unwrap().password, "s3cr3t!");

        // Change master password
        store
            .change_password(&dir, "master-pass-2026", "new-strong-pass")
            .unwrap();
        store.lock();
        assert!(store.unlock(&dir, "master-pass-2026").is_err());
        let list2 = store.unlock(&dir, "new-strong-pass").unwrap();
        assert_eq!(list2.len(), 1);
        assert_eq!(list2[0].name, "Prod Renamed");

        // Delete & Reset
        store.delete_site(&dir, &saved.id).unwrap();
        assert!(store.list_sites().unwrap().is_empty());
        store.reset(&dir).unwrap();
        assert!(!store.status(&dir).initialized);

        let _ = fs::remove_dir_all(&dir);
    }
}
