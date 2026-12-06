use serde::Serialize;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Serialize, Clone, Debug)]
pub struct LocalRoot {
    pub label: String,
    pub path: String,
    pub kind: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct LocalEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size_bytes: u64,
    pub mtime_ms: u64,
    pub is_hidden: bool,
    pub ext: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct LocalDirListing {
    pub cwd: String,
    pub parent: Option<String>,
    pub entries: Vec<LocalEntry>,
}

fn is_hidden_entry(name: &str, meta: &fs::Metadata) -> bool {
    if name.starts_with('.') {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        return (meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN) != 0;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = meta;
        false
    }
}

fn mtime_ms_from_meta(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn default_local_dir() -> String {
    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let desktop = PathBuf::from(&profile).join("Desktop");
            if desktop.is_dir() {
                return desktop.to_string_lossy().into_owned();
            }
            if Path::new(&profile).is_dir() {
                return profile;
            }
        }
        "C:\\".to_string()
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            if Path::new(&home).is_dir() {
                return home;
            }
        }
        "/".to_string()
    }
}

pub fn list_local_roots() -> Vec<LocalRoot> {
    let mut roots = Vec::new();

    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let p = PathBuf::from(&profile);
            if p.is_dir() {
                roots.push(LocalRoot {
                    label: "用户目录".to_string(),
                    path: p.to_string_lossy().into_owned(),
                    kind: "shortcut".to_string(),
                });
            }
            let desktop = p.join("Desktop");
            if desktop.is_dir() {
                roots.push(LocalRoot {
                    label: "桌面".to_string(),
                    path: desktop.to_string_lossy().into_owned(),
                    kind: "shortcut".to_string(),
                });
            }
            let docs = p.join("Documents");
            if docs.is_dir() {
                roots.push(LocalRoot {
                    label: "文档".to_string(),
                    path: docs.to_string_lossy().into_owned(),
                    kind: "shortcut".to_string(),
                });
            }
            let downloads = p.join("Downloads");
            if downloads.is_dir() {
                roots.push(LocalRoot {
                    label: "下载".to_string(),
                    path: downloads.to_string_lossy().into_owned(),
                    kind: "shortcut".to_string(),
                });
            }
        }
        for letter in b'A'..=b'Z' {
            let drive = format!("{}:\\", letter as char);
            if Path::new(&drive).exists() {
                roots.push(LocalRoot {
                    label: format!("本地磁盘 ({}:)", letter as char),
                    path: drive,
                    kind: "drive".to_string(),
                });
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let p = PathBuf::from(&home);
            if p.is_dir() {
                roots.push(LocalRoot {
                    label: "主目录".to_string(),
                    path: home,
                    kind: "shortcut".to_string(),
                });
            }
            for (sub, label) in [
                ("Desktop", "桌面"),
                ("Documents", "文档"),
                ("Downloads", "下载"),
            ] {
                let d = p.join(sub);
                if d.is_dir() {
                    roots.push(LocalRoot {
                        label: label.to_string(),
                        path: d.to_string_lossy().into_owned(),
                        kind: "shortcut".to_string(),
                    });
                }
            }
        }
        roots.push(LocalRoot {
            label: "根目录 (/)".to_string(),
            path: "/".to_string(),
            kind: "drive".to_string(),
        });
    }

    roots
}

pub fn list_local_dir(path: &str, show_hidden: bool) -> Result<LocalDirListing, String> {
    let target = if path.trim().is_empty() {
        PathBuf::from(default_local_dir())
    } else {
        PathBuf::from(path.trim())
    };
    if !target.exists() {
        return Err(format!("本地目录不存在: {}", target.display()));
    }
    if !target.is_dir() {
        return Err(format!("目标不是目录: {}", target.display()));
    }

    let read = fs::read_dir(&target).map_err(|e| format!("读取本地目录失败: {e}"))?;
    let mut entries = Vec::new();

    for item in read.flatten() {
        let ep = item.path();
        let name = item.file_name().to_string_lossy().into_owned();
        let sym_meta = match fs::symlink_metadata(&ep) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_symlink = sym_meta.file_type().is_symlink();
        let meta = if is_symlink {
            fs::metadata(&ep).unwrap_or(sym_meta)
        } else {
            sym_meta
        };
        let is_hidden = is_hidden_entry(&name, &meta);
        if !show_hidden && is_hidden {
            continue;
        }
        let is_dir = meta.is_dir();
        let ext = if is_dir {
            String::new()
        } else {
            ep.extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default()
        };
        entries.push(LocalEntry {
            name,
            path: ep.to_string_lossy().into_owned(),
            is_dir,
            is_symlink,
            size_bytes: if is_dir { 0 } else { meta.len() },
            mtime_ms: mtime_ms_from_meta(&meta),
            is_hidden,
            ext,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty() && *p != target.as_path())
        .map(|p| p.to_string_lossy().into_owned());

    Ok(LocalDirListing {
        cwd: target.to_string_lossy().into_owned(),
        parent,
        entries,
    })
}

pub fn create_local_dir(path: &str) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|e| format!("创建本地文件夹失败: {e}"))
}

pub fn create_local_file(path: &str) -> Result<(), String> {
    let p = Path::new(path);
    if p.exists() {
        return Err("同名本地文件已存在".to_string());
    }
    File::create(p).map_err(|e| format!("新建本地文件失败: {e}"))?;
    Ok(())
}

pub fn rename_local_path(from: &str, to: &str) -> Result<(), String> {
    if Path::new(to).exists() {
        return Err("目标名称已存在".to_string());
    }
    fs::rename(from, to).map_err(|e| format!("重命名失败: {e}"))
}

pub fn delete_local_paths(paths: &[String]) -> Result<(), String> {
    for raw in paths {
        let p = Path::new(raw);
        if !p.exists() && fs::symlink_metadata(p).is_err() {
            continue;
        }
        let meta = fs::symlink_metadata(p).map_err(|e| format!("检查删除目标失败: {e}"))?;
        if meta.is_dir() && !meta.file_type().is_symlink() {
            fs::remove_dir_all(p).map_err(|e| format!("删除本地文件夹失败: {e}"))?;
        } else {
            fs::remove_file(p).map_err(|e| format!("删除本地文件失败: {e}"))?;
        }
    }
    Ok(())
}

pub fn reveal_local_path(path: &str) -> Result<(), String> {
    let p = Path::new(path);
    if !p.exists() {
        return Err("目标路径不存在".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let arg = if p.is_dir() {
            path.to_string()
        } else {
            format!("/select,{path}")
        };
        std::process::Command::new("explorer.exe")
            .arg(arg)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("打开资源管理器失败: {e}"))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R", path])
            .spawn()
            .map_err(|e| format!("打开访达失败: {e}"))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = if p.is_dir() {
            p
        } else {
            p.parent().unwrap_or(p)
        };
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("打开文件管理器失败: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_local_dir_crud_and_hidden_filter() {
        let dir = std::env::temp_dir().join(format!("stxt-localfs-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        create_local_dir(dir.to_str().unwrap()).unwrap();
        create_local_dir(dir.join("sub").to_str().unwrap()).unwrap();
        create_local_file(dir.join("hello.txt").to_str().unwrap()).unwrap();
        create_local_file(dir.join(".secret").to_str().unwrap()).unwrap();

        let visible = list_local_dir(dir.to_str().unwrap(), false).unwrap();
        assert_eq!(visible.entries.len(), 2);
        assert!(visible.entries[0].is_dir);
        assert_eq!(visible.entries[0].name, "sub");
        assert_eq!(visible.entries[1].name, "hello.txt");

        let all = list_local_dir(dir.to_str().unwrap(), true).unwrap();
        assert_eq!(all.entries.len(), 3);

        rename_local_path(
            dir.join("hello.txt").to_str().unwrap(),
            dir.join("world.md").to_str().unwrap(),
        )
        .unwrap();
        assert!(dir.join("world.md").is_file());

        delete_local_paths(&[dir.to_string_lossy().into_owned()]).unwrap();
        assert!(!dir.exists());
    }
}
