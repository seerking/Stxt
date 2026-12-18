use crate::error::AppError;
use crate::fs_ops::atomic_write_bytes;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const KNOWN_HOSTS_FILE: &str = "sftp-known-hosts.json";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct KnownHostEntry {
    pub host_key_id: String,
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    pub first_seen_ms: u64,
    pub last_seen_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKeyCheckResult {
    Trusted,
    Unknown {
        algorithm: String,
        fingerprint: String,
    },
    Changed {
        old_algorithm: String,
        old_fingerprint: String,
        new_algorithm: String,
        new_fingerprint: String,
    },
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn make_host_key_id(host: &str, port: u16) -> String {
    format!("{}:{}", host.trim().to_ascii_lowercase(), port)
}

fn known_hosts_path(data_dir: &Path) -> PathBuf {
    data_dir.join(KNOWN_HOSTS_FILE)
}

pub fn load_known_hosts(data_dir: &Path) -> Vec<KnownHostEntry> {
    let p = known_hosts_path(data_dir);
    let Ok(bytes) = fs::read(&p) else {
        return Vec::new();
    };
    serde_json::from_slice::<Vec<KnownHostEntry>>(&bytes).unwrap_or_default()
}

fn save_known_hosts(data_dir: &Path, entries: &[KnownHostEntry]) -> Result<(), AppError> {
    let bytes =
        serde_json::to_vec_pretty(entries).map_err(|e| format!("序列化已知主机失败: {e}"))?;
    atomic_write_bytes(&known_hosts_path(data_dir), &bytes)
}

pub fn check_host_key(
    data_dir: &Path,
    host: &str,
    port: u16,
    algorithm: &str,
    fingerprint: &str,
) -> HostKeyCheckResult {
    let id = make_host_key_id(host, port);
    let mut entries = load_known_hosts(data_dir);
    if let Some(found) = entries.iter_mut().find(|e| e.host_key_id == id) {
        if found.fingerprint == fingerprint && found.algorithm == algorithm {
            found.last_seen_ms = now_ms();
            let _ = save_known_hosts(data_dir, &entries);
            HostKeyCheckResult::Trusted
        } else {
            HostKeyCheckResult::Changed {
                old_algorithm: found.algorithm.clone(),
                old_fingerprint: found.fingerprint.clone(),
                new_algorithm: algorithm.to_string(),
                new_fingerprint: fingerprint.to_string(),
            }
        }
    } else {
        HostKeyCheckResult::Unknown {
            algorithm: algorithm.to_string(),
            fingerprint: fingerprint.to_string(),
        }
    }
}

pub fn trust_host_key(
    data_dir: &Path,
    host: &str,
    port: u16,
    algorithm: &str,
    fingerprint: &str,
) -> Result<(), AppError> {
    let id = make_host_key_id(host, port);
    let mut entries = load_known_hosts(data_dir);
    let ts = now_ms();
    if let Some(existing) = entries.iter_mut().find(|e| e.host_key_id == id) {
        existing.algorithm = algorithm.to_string();
        existing.fingerprint = fingerprint.to_string();
        existing.last_seen_ms = ts;
    } else {
        entries.push(KnownHostEntry {
            host_key_id: id,
            host: host.trim().to_string(),
            port,
            algorithm: algorithm.to_string(),
            fingerprint: fingerprint.to_string(),
            first_seen_ms: ts,
            last_seen_ms: ts,
        });
    }
    entries.sort_by(|a, b| a.host_key_id.cmp(&b.host_key_id));
    save_known_hosts(data_dir, &entries)
}

pub fn remove_known_host(data_dir: &Path, host_key_id: &str) -> Result<(), AppError> {
    let mut entries = load_known_hosts(data_dir);
    entries.retain(|e| e.host_key_id != host_key_id);
    save_known_hosts(data_dir, &entries)
}

pub fn clear_known_hosts(data_dir: &Path) -> Result<(), AppError> {
    save_known_hosts(data_dir, &[])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_tofu_unknown_trust_and_changed() {
        let dir = std::env::temp_dir().join(format!(
            "stxt-known-hosts-test-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        assert!(matches!(
            check_host_key(&dir, "example.com", 22, "ssh-ed25519", "SHA256:aaa"),
            HostKeyCheckResult::Unknown { .. }
        ));

        trust_host_key(&dir, "example.com", 22, "ssh-ed25519", "SHA256:aaa").unwrap();
        assert_eq!(
            check_host_key(&dir, "EXAMPLE.COM", 22, "ssh-ed25519", "SHA256:aaa"),
            HostKeyCheckResult::Trusted
        );

        assert!(matches!(
            check_host_key(&dir, "example.com", 22, "ssh-ed25519", "SHA256:bbb"),
            HostKeyCheckResult::Changed {
                old_fingerprint,
                new_fingerprint,
                ..
            } if old_fingerprint == "SHA256:aaa" && new_fingerprint == "SHA256:bbb"
        ));

        // Update trust
        trust_host_key(&dir, "example.com", 22, "ssh-ed25519", "SHA256:bbb").unwrap();
        assert_eq!(
            check_host_key(&dir, "example.com", 22, "ssh-ed25519", "SHA256:bbb"),
            HostKeyCheckResult::Trusted
        );
        assert_eq!(load_known_hosts(&dir).len(), 1);

        remove_known_host(&dir, "example.com:22").unwrap();
        assert!(load_known_hosts(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }
}
