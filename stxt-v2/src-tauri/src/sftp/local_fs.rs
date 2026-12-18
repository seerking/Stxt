use crate::error::AppError;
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

pub fn list_local_dir(path: &str, show_hidden: bool) -> Result<LocalDirListing, AppError> {
    let target = if path.trim().is_empty() {
        PathBuf::from(default_local_dir())
    } else {
        PathBuf::from(path.trim())
    };
    if !target.exists() {
        return Err(AppError::from(format!("本地目录不存在: {}", target.display())));
    }
    if !target.is_dir() {
        return Err(AppError::from(format!("目标不是目录: {}", target.display())));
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

pub fn create_local_dir(path: &str) -> Result<(), AppError> {
    fs::create_dir_all(path).map_err(|e| format!("创建本地文件夹失败: {e}")).map_err(AppError::from)
}

pub fn create_local_file(path: &str) -> Result<(), AppError> {
    let p = Path::new(path);
    if p.exists() {
        return Err(AppError::from("同名本地文件已存在".to_string()));
    }
    File::create(p).map_err(|e| format!("新建本地文件失败: {e}"))?;
    Ok(())
}

pub fn rename_local_path(from: &str, to: &str) -> Result<(), AppError> {
    if Path::new(to).exists() {
        return Err(AppError::from("目标名称已存在".to_string()));
    }
    fs::rename(from, to).map_err(|e| format!("重命名失败: {e}")).map_err(AppError::from)
}

/// 删除保护：把路径与受保护位置做规范化比较（Windows 不区分大小写、统一斜杠）。
fn normalize_path_key(path: &Path) -> String {
    // Windows canonicalize 会带 \\?\ 前缀，比较前先剥掉
    let raw = path
        .to_string_lossy()
        .replace('\\', "/")
        .trim_start_matches("//?/")
        .to_string();
    let trimmed = raw.trim_end_matches('/');
    let key = if trimmed.is_empty() { "/" } else { trimmed };
    #[cfg(target_os = "windows")]
    {
        key.to_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        key.to_string()
    }
}

/// 纯函数：判断 canonicalize 后的路径是否属于禁止删除的位置。
/// 包括文件系统/盘符根目录、用户主目录本身、系统目录及其子路径。
/// `system_roots` 由调用方从环境变量（SystemRoot / ProgramFiles 等）收集，
/// 便于单元测试注入固定值。
pub fn is_protected_delete_path(
    path: &Path,
    home: Option<&Path>,
    system_roots: &[PathBuf],
) -> bool {
    // 根目录没有父级（如 "/" 或 "C:\\"）
    if path.parent().is_none() {
        return true;
    }
    let key = normalize_path_key(path);
    if key == "/" || (key.len() == 2 && key.ends_with(':')) {
        return true;
    }
    if let Some(home_dir) = home {
        if key == normalize_path_key(home_dir) {
            return true;
        }
    }
    // 常见系统目录：本身及其子路径都禁止删除
    const SYSTEM_DIRS: &[&str] = &[
        "c:/windows",
        "c:/program files",
        "c:/program files (x86)",
        "c:/programdata",
        "/system",
        "/library",
        "/usr",
        "/etc",
        "/bin",
        "/sbin",
    ];
    for dir in SYSTEM_DIRS {
        if key == *dir || key.starts_with(&format!("{dir}/")) {
            return true;
        }
    }
    // 用户目录的父级本身（如 C:/Users、/Users、/home）禁止删除，但其下子路径允许
    if matches!(key.as_str(), "c:/users" | "/users" | "/home") {
        return true;
    }
    for root in system_roots {
        let root_key = normalize_path_key(root);
        if !root_key.is_empty() && (key == root_key || key.starts_with(&format!("{root_key}/"))) {
            return true;
        }
    }
    false
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("USERPROFILE").map(PathBuf::from)
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

fn system_roots_from_env() -> Vec<PathBuf> {
    ["SystemRoot", "WINDIR", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]
        .iter()
        .filter_map(|name| std::env::var_os(name).map(PathBuf::from))
        .collect()
}

/// 本地删除统一走回收站（可恢复），并在后端做路径保护：
/// 先校验全部目标，任一受保护则整体拒绝，避免删一半才报错。
/// 符号链接只删链接本身，不跟随到目标。
pub fn delete_local_paths(paths: &[String]) -> Result<(), AppError> {
    let home = home_dir();
    let system_roots = system_roots_from_env();
    let mut targets: Vec<PathBuf> = Vec::new();
    for raw in paths {
        let p = Path::new(raw);
        let meta = match fs::symlink_metadata(p) {
            Ok(m) => m,
            Err(_) => continue, // 不存在的路径跳过，与旧行为一致
        };
        if meta.file_type().is_symlink() {
            // 只删链接本身：按链接所在位置校验（父目录 canonicalize + 文件名），
            // 不解析链接目标，避免误删/误拦。
            let parent = p.parent().filter(|v| !v.as_os_str().is_empty());
            let link_path = match (parent, p.file_name()) {
                (Some(dir), Some(name)) => fs::canonicalize(dir)
                    .map(|d| d.join(name))
                    .unwrap_or_else(|_| p.to_path_buf()),
                _ => p.to_path_buf(),
            };
            if is_protected_delete_path(&link_path, home.as_deref(), &system_roots) {
                return Err(AppError::from(format!("已拒绝删除受保护位置: {}", p.display())));
            }
            targets.push(p.to_path_buf());
        } else {
            let canonical = fs::canonicalize(p)
                .map_err(|e| format!("检查删除目标失败: {}: {e}", p.display()))?;
            if is_protected_delete_path(&canonical, home.as_deref(), &system_roots) {
                return Err(AppError::from(format!("已拒绝删除受保护位置: {}", p.display())));
            }
            targets.push(p.to_path_buf());
        }
    }
    for target in &targets {
        trash::delete(target)
            .map_err(|e| format!("移到回收站失败: {}: {e}", target.display()))?;
    }
    Ok(())
}

pub fn reveal_local_path(path: &str) -> Result<(), AppError> {
    let p = Path::new(path);
    if !p.exists() {
        return Err(AppError::from("目标路径不存在".to_string()));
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

    #[test]
    fn test_protected_delete_paths() {
        let home = Path::new("/home/tester");
        let roots: Vec<PathBuf> = Vec::new();
        // 根目录与主目录本身拒绝
        assert!(is_protected_delete_path(Path::new("/"), Some(home), &roots));
        assert!(is_protected_delete_path(home, Some(home), &roots));
        assert!(is_protected_delete_path(Path::new("/home"), Some(home), &roots));
        assert!(is_protected_delete_path(Path::new("/usr/bin"), Some(home), &roots));
        // 主目录下的普通子路径允许
        assert!(!is_protected_delete_path(
            Path::new("/home/tester/Documents/a.txt"),
            Some(home),
            &roots
        ));
        assert!(!is_protected_delete_path(
            Path::new("/tmp/stxt-localfs-test/sub"),
            Some(home),
            &roots
        ));
        // 注入的系统根目录及其子路径拒绝
        let injected = vec![PathBuf::from("/opt/system")];
        assert!(is_protected_delete_path(Path::new("/opt/system"), Some(home), &injected));
        assert!(is_protected_delete_path(
            Path::new("/opt/system/lib/x.so"),
            Some(home),
            &injected
        ));
        assert!(!is_protected_delete_path(
            Path::new("/opt/user-data/x.txt"),
            Some(home),
            &injected
        ));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_protected_delete_paths_windows() {
        let home = Path::new("C:\\Users\\tester");
        let roots: Vec<PathBuf> = Vec::new();
        assert!(is_protected_delete_path(Path::new("C:\\"), Some(home), &roots));
        assert!(is_protected_delete_path(Path::new("D:\\"), Some(home), &roots));
        assert!(is_protected_delete_path(home, Some(home), &roots));
        assert!(is_protected_delete_path(Path::new("C:\\Users"), Some(home), &roots));
        assert!(is_protected_delete_path(
            Path::new("C:\\Windows\\System32"),
            Some(home),
            &roots
        ));
        assert!(is_protected_delete_path(
            Path::new("c:\\program files\\SomeApp"),
            Some(home),
            &roots
        ));
        assert!(!is_protected_delete_path(
            Path::new("C:\\Users\\tester\\Documents\\a.txt"),
            Some(home),
            &roots
        ));
        assert!(!is_protected_delete_path(
            Path::new("D:\\data\\file.txt"),
            Some(home),
            &roots
        ));
    }
}
