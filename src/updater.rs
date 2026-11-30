use anyhow::{anyhow, Context, Result};
use serde::Deserialize;
use std::path::Path;
use std::process::Command;

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const RELEASES_API_URL: &str = "https://api.github.com/repos/seerking/Stxt/releases/latest";
pub const RELEASES_PAGE_URL: &str = "https://github.com/seerking/Stxt/releases";

#[derive(Debug, Clone)]
pub struct ReleaseInfo {
    pub tag_name: String,
    pub html_url: String,
    pub zip_download_url: Option<String>,
    pub sha256sums_url: Option<String>,
    pub notes: String,
}

#[derive(Deserialize)]
struct GhReleasePayload {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    assets: Vec<GhAssetPayload>,
}

#[derive(Deserialize)]
struct GhAssetPayload {
    name: String,
    browser_download_url: String,
}

/// 语义化版本号比较：当 latest > current 时返回 true（兼容带前缀 v 的标签）
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    let parse = |s: &str| -> (u64, u64, u64) {
        let cleaned = s.trim().trim_start_matches(['v', 'V']);
        let mut parts = cleaned
            .split('-')
            .next()
            .unwrap_or("")
            .split('.')
            .map(|p| p.parse::<u64>().unwrap_or(0));
        (
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
        )
    };
    parse(latest) > parse(current)
}

pub fn parse_sha256_for_asset(sums_text: &str, asset_name: &str) -> Option<String> {
    let target_name = asset_name.trim();
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(name) = parts.next() else {
            continue;
        };
        let clean_name = name.trim_start_matches('*');
        if clean_name.eq_ignore_ascii_case(target_name)
            && hash.len() == 64
            && hash.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// Release tag 只允许字母、数字、`.`、`-`、`_`、`+`，且长度受限。
///
/// tag 会被拼进临时目录名、镜像下载 URL 和更新脚本，必须在进入这些路径前校验，
/// 避免 `../`、空格、引号等字符造成路径穿越或命令拼接问题。
pub fn is_safe_release_tag(tag: &str) -> bool {
    const MAX_TAG_LEN: usize = 64;
    !tag.is_empty()
        && tag.len() <= MAX_TAG_LEN
        && !tag.starts_with('.')
        && tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
}

/// 把路径写入 `.cmd` 脚本前转义 `%`，否则 cmd.exe 会把它当成环境变量展开。
#[cfg_attr(not(windows), allow(dead_code))]
fn escape_batch_path(path: &Path) -> String {
    path.to_string_lossy().replace('%', "%%")
}

/// 在后台线程中检查 GitHub 最新 Release（零额外 HTTP 库，复用 Windows 内置 curl.exe）
pub fn check_latest_release() -> Result<ReleaseInfo> {
    let mut cmd = Command::new(if cfg!(windows) { "curl.exe" } else { "curl" });
    cmd.args([
        "-fsSL",
        "--max-time",
        "12",
        "-H",
        "Accept: application/vnd.github+json",
        "-H",
        "User-Agent: Stxt-Updater",
        RELEASES_API_URL,
    ]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let output = cmd.output().context("无法调用系统 curl 检查更新")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!("网络请求失败：{}", stderr.trim()));
    }

    let payload: GhReleasePayload =
        serde_json::from_slice(&output.stdout).context("解析 GitHub Release JSON 失败")?;
    let zip_download_url = payload
        .assets
        .iter()
        .find(|a| a.name.to_ascii_lowercase().ends_with(".zip"))
        .map(|a| a.browser_download_url.clone());
    let sha256sums_url = payload
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
        .map(|a| a.browser_download_url.clone());

    Ok(ReleaseInfo {
        tag_name: payload.tag_name,
        html_url: payload.html_url,
        zip_download_url,
        sha256sums_url,
        notes: payload.body,
    })
}

/// 下载新版便携 ZIP 并拉起独立更新脚本（等待当前进程退出 -> 覆盖替换 -> 自动重启）
#[cfg(windows)]
pub fn download_and_apply_update(
    zip_url: &str,
    sha256sums_url: Option<&str>,
    tag: &str,
) -> Result<()> {
    use std::os::windows::process::CommandExt;

    if !is_safe_release_tag(tag) {
        return Err(anyhow!("版本号 {tag:?} 含非法字符，已取消自动更新"));
    }

    let sums_url = sha256sums_url.ok_or_else(|| {
        anyhow!("该版本未提供 SHA256SUMS.txt 校验文件，已取消自动更新，请前往 Releases 页面手动下载")
    })?;

    let current_exe = std::env::current_exe().context("无法获取当前程序路径")?;
    let install_dir = current_exe
        .parent()
        .ok_or_else(|| anyhow!("无法确定程序所在目录"))?;

    let temp_root = std::env::temp_dir().join(format!("Stxt_update_{}", tag.replace('/', "_")));
    let _ = std::fs::remove_dir_all(&temp_root);
    std::fs::create_dir_all(&temp_root)?;

    let sums_output = Command::new("curl.exe")
        .args(["-fsSL", "--max-time", "15", sums_url])
        .creation_flags(0x08000000)
        .output()
        .context("下载 SHA256SUMS.txt 校验文件失败")?;
    if !sums_output.status.success() {
        let _ = std::fs::remove_dir_all(&temp_root);
        return Err(anyhow!("下载 SHA256SUMS.txt 校验文件失败"));
    }
    let sums_text = String::from_utf8_lossy(&sums_output.stdout);
    let expected_asset_name = zip_url
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("update.zip");
    let fallback_asset_name = format!("Stxt-win64-{tag}.zip");
    let expected_sha256 = parse_sha256_for_asset(&sums_text, expected_asset_name)
        .or_else(|| parse_sha256_for_asset(&sums_text, &fallback_asset_name))
        .ok_or_else(|| {
            let _ = std::fs::remove_dir_all(&temp_root);
            anyhow!("SHA256SUMS.txt 中未找到 {expected_asset_name} 的校验值")
        })?;

    let zip_path = temp_root.join("update.zip");
    let extract_dir = temp_root.join("extracted");

    // 优先使用 GitHub Release 官方源，失败时回退到同版本镜像
    let mirror_url = format!("https://seerking.com/downloads/stxt/Stxt-win64-{tag}.zip");
    let mut downloaded = false;
    for candidate_url in [zip_url, mirror_url.as_str()] {
        let status = Command::new("curl.exe")
            .args([
                "-fSL",
                "--max-time",
                "60",
                "-o",
                &zip_path.to_string_lossy(),
                candidate_url,
            ])
            .creation_flags(0x08000000)
            .status();
        if matches!(status, Ok(s) if s.success()) {
            downloaded = true;
            break;
        }
    }
    if !downloaded {
        let _ = std::fs::remove_dir_all(&temp_root);
        return Err(anyhow!("下载更新包失败，请尝试手动前往 Releases 页面下载"));
    }

    // 校验下载包的 SHA-256 哈希，不匹配立即中止并清理
    let hash_cmd = format!(
        "(Get-FileHash -LiteralPath '{}' -Algorithm SHA256).Hash",
        zip_path.to_string_lossy().replace('\'', "''")
    );
    let hash_out = Command::new("powershell.exe")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &hash_cmd])
        .creation_flags(0x08000000)
        .output()
        .context("计算更新包 SHA-256 失败")?;
    if !hash_out.status.success() {
        let _ = std::fs::remove_dir_all(&temp_root);
        return Err(anyhow!("计算更新包 SHA-256 失败"));
    }
    let actual_sha256 = String::from_utf8_lossy(&hash_out.stdout)
        .trim()
        .to_ascii_lowercase();
    if actual_sha256 != expected_sha256 {
        let _ = std::fs::remove_dir_all(&temp_root);
        return Err(anyhow!(
            "更新包 SHA-256 校验失败（期望 {expected_sha256}，实际 {actual_sha256}），已中止更新"
        ));
    }

    let expand_cmd = format!(
        "Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
        zip_path.to_string_lossy().replace('\'', "''"),
        extract_dir.to_string_lossy().replace('\'', "''")
    );
    let expand_status = Command::new("powershell.exe")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &expand_cmd])
        .creation_flags(0x08000000)
        .status()
        .context("解压更新包失败")?;
    if !expand_status.success() {
        let _ = std::fs::remove_dir_all(&temp_root);
        return Err(anyhow!("解压更新包失败"));
    }

    let script_path = temp_root.join("apply_update.cmd");
    let pid = std::process::id();
    let src_dir = escape_batch_path(&extract_dir);
    let dst_dir = escape_batch_path(install_dir);
    let tmp_dir = escape_batch_path(&temp_root);
    let script = format!(
        "@echo off\r\n\
         chcp 65001 >nul\r\n\
         :wait\r\n\
         tasklist /FI \"PID eq {pid}\" 2>nul | find \"{pid}\" >nul\r\n\
         if not errorlevel 1 (\r\n\
           timeout /t 1 /nobreak >nul\r\n\
           goto wait\r\n\
         )\r\n\
         copy /Y \"{src}\\Stxt.exe\" \"{dst}\\Stxt.exe\" >nul\r\n\
         if exist \"{src}\\Stxt-pdf-worker.exe\" copy /Y \"{src}\\Stxt-pdf-worker.exe\" \"{dst}\\Stxt-pdf-worker.exe\" >nul\r\n\
         start \"\" \"{dst}\\Stxt.exe\"\r\n\
         rmdir /S /Q \"{tmp}\" >nul 2>&1\r\n",
        pid = pid,
        src = src_dir,
        dst = dst_dir,
        tmp = tmp_dir,
    );
    std::fs::write(&script_path, script.as_bytes())?;

    Command::new("cmd.exe")
        .args(["/C", "start", "", "/B", &script_path.to_string_lossy()])
        .creation_flags(0x08000000)
        .spawn()
        .context("启动更新脚本失败")?;

    Ok(())
}

#[cfg(not(windows))]
pub fn download_and_apply_update(
    _zip_url: &str,
    _sha256sums_url: Option<&str>,
    tag: &str,
) -> Result<()> {
    if !is_safe_release_tag(tag) {
        return Err(anyhow!("版本号 {tag:?} 含非法字符，已取消自动更新"));
    }
    Err(anyhow!("在线原地替换升级仅支持 Windows 平台"))
}

pub fn open_url_in_browser(url: &str) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("cmd.exe")
            .args(["/C", "start", "", url])
            .creation_flags(0x08000000)
            .spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_newer_version() {
        assert!(is_newer_version("0.2.0", "v0.4.0"));
        assert!(is_newer_version("0.4.0", "0.4.1"));
        assert!(is_newer_version("0.4.0", "1.0.0"));
        assert!(!is_newer_version("0.4.0", "v0.4.0"));
        assert!(!is_newer_version("0.4.1", "v0.4.0"));
    }

    #[test]
    fn test_parse_sha256_for_asset() {
        let sums = "\
e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  Stxt-win64-v0.6.3.zip
0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  Stxt.exe
";
        assert_eq!(
            parse_sha256_for_asset(sums, "Stxt-win64-v0.6.3.zip").as_deref(),
            Some("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        );
        assert_eq!(parse_sha256_for_asset(sums, "missing.zip"), None);
    }

    #[test]
    fn test_is_safe_release_tag() {
        assert!(is_safe_release_tag("v0.6.4"));
        assert!(is_safe_release_tag("0.6.4-rc.1"));
        assert!(is_safe_release_tag("v0.6.4+build_1"));

        assert!(!is_safe_release_tag(""));
        assert!(!is_safe_release_tag(".hidden"));
        assert!(!is_safe_release_tag("v0.6.4/../../etc"));
        assert!(!is_safe_release_tag("v0.6.4 beta"));
        assert!(!is_safe_release_tag("v0.6.4;rm -rf"));
        assert!(!is_safe_release_tag(&"a".repeat(65)));
    }

    #[test]
    fn test_escape_batch_path_escapes_percent() {
        assert_eq!(
            escape_batch_path(Path::new(r"C:\100%\Stxt")),
            r"C:\100%%\Stxt"
        );
        assert_eq!(
            escape_batch_path(Path::new(r"C:\Stxt")),
            r"C:\Stxt"
        );
    }
}
