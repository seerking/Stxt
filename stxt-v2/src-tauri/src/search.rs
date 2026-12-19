//! 文件夹全局搜索与替换。
//!
//! 遍历策略：递归遍历根目录，跳过隐藏目录、常见忽略目录
//! （.git/node_modules/target/dist 等）、符号链接、二进制文件与
//! 超过 10MB 的文件；尊重 .gitignore 的基础规则（通配、目录限定、
//! 锚定、否定，不支持转义与字符类）。文件内容用与编辑器相同的
//! 编码自动检测解码（GBK/Big5/UTF-16 等可搜），替换后按原编码
//! 无损写回并走原子写。
//!
//! 取消：前端每次搜索带 request_id，模块级记录当前 id；新搜索或
//! cancel_search 使旧 id 失效，遍历中周期检查并尽快返回。

use crate::error::AppError;
use crate::fs_ops::{atomic_write_bytes, decode_bytes_auto, encode_text_lossless};
use regex::{NoExpand, Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

const MAX_SEARCH_FILE_BYTES: u64 = 10 * 1024 * 1024;
const DEFAULT_MAX_RESULTS: usize = 1000;
const MAX_RESULTS_CAP: usize = 10_000;
const MAX_MATCHES_PER_FILE: usize = 200;
const PREVIEW_MAX_CHARS: usize = 300;

static ACTIVE_REQUEST: AtomicU64 = AtomicU64::new(0);

const IGNORED_DIRS: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".cache",
    "__pycache__",
    ".venv",
    "venv",
    ".idea",
    ".vscode",
    ".vs",
    "bin",
    "obj",
    ".terraform",
    "vendor",
];

const BINARY_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "mp3", "mp4", "wav", "ogg", "flac",
    "mov", "avi", "mkv", "zip", "gz", "tar", "rar", "7z", "xz", "bz2", "exe", "dll", "so", "dylib",
    "bin", "dat", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "woff", "woff2", "ttf",
    "otf", "eot", "class", "jar", "wasm", "db", "sqlite", "pyc",
];

#[derive(Debug, Clone, Deserialize)]
pub struct SearchRequest {
    pub root: String,
    pub query: String,
    pub is_regex: bool,
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub max_results: Option<usize>,
    pub request_id: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReplaceRequest {
    pub root: String,
    pub query: String,
    pub replacement: String,
    pub is_regex: bool,
    pub case_sensitive: bool,
    pub whole_word: bool,
    /// 前端传入的、打开中且有未保存修改的文件路径：跳过不替换。
    pub exclude_paths: Vec<String>,
    pub request_id: u64,
}

#[derive(Debug, Serialize)]
pub struct SearchMatch {
    /// 1 起行号
    pub line: usize,
    /// 1 起字符列
    pub column: usize,
    /// 匹配结束字符列（不含）
    pub end_column: usize,
    /// 命中行预览（超长时截断窗口）
    pub preview: String,
    /// 匹配在 preview 中的字符偏移（0 起，不含结束）
    pub preview_match_start: usize,
    pub preview_match_end: usize,
}

#[derive(Debug, Serialize)]
pub struct SearchFileResult {
    pub path: String,
    pub relative_path: String,
    pub matches: Vec<SearchMatch>,
}

#[derive(Debug, Serialize)]
pub struct SearchResult {
    pub files: Vec<SearchFileResult>,
    pub total_matches: usize,
    pub total_files: usize,
    pub scanned_files: usize,
    pub skipped_files: usize,
    pub truncated: bool,
    pub cancelled: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Serialize)]
pub struct ReplaceResult {
    pub files_changed: usize,
    pub replacements: usize,
    pub changed_files: Vec<String>,
    pub skipped_excluded: usize,
    pub errors: Vec<String>,
    pub cancelled: bool,
}

/* ---------------- .gitignore 基础规则 ---------------- */

#[derive(Debug, Clone)]
struct IgnoreRule {
    /// 规则所在目录相对搜索根的 posix 路径（根为 ""）
    base: String,
    pattern: String,
    negated: bool,
    dir_only: bool,
    anchored: bool,
}

fn parse_gitignore(content: &str, base: &str) -> Vec<IgnoreRule> {
    let mut rules = Vec::new();
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (negated, rest) = match line.strip_prefix('!') {
            Some(r) => (true, r),
            None => (false, line),
        };
        let dir_only = rest.ends_with('/');
        let trimmed = rest.trim_end_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        let anchored = trimmed.starts_with('/') || trimmed.contains('/');
        let pattern = trimmed.trim_start_matches('/').to_string();
        if pattern.is_empty() {
            continue;
        }
        rules.push(IgnoreRule {
            base: base.to_string(),
            pattern,
            negated,
            dir_only,
            anchored,
        });
    }
    rules
}

/// 单段通配匹配：* 匹配任意串（不跨段由调用方分段保证），? 匹配单字符。
fn segment_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    // 经典 DP
    let mut dp = vec![vec![false; t.len() + 1]; p.len() + 1];
    dp[0][0] = true;
    for i in 1..=p.len() {
        if p[i - 1] == '*' {
            dp[i][0] = dp[i - 1][0];
        }
    }
    for i in 1..=p.len() {
        for j in 1..=t.len() {
            dp[i][j] = match p[i - 1] {
                '*' => dp[i - 1][j] || dp[i][j - 1],
                '?' => dp[i - 1][j - 1],
                c => c == t[j - 1] && dp[i - 1][j - 1],
            };
        }
    }
    dp[p.len()][t.len()]
}

/// 路径通配匹配：段间 ** 匹配零或多段。
fn glob_match(pattern: &str, path: &str) -> bool {
    let p: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    let t: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    glob_match_parts(&p, &t)
}

fn glob_match_parts(pattern: &[&str], path: &[&str]) -> bool {
    if pattern.is_empty() {
        return path.is_empty();
    }
    if pattern[0] == "**" {
        // ** 匹配零段，或吃掉一段后继续
        if glob_match_parts(&pattern[1..], path) {
            return true;
        }
        return !path.is_empty() && glob_match_parts(pattern, &path[1..]);
    }
    if path.is_empty() {
        return false;
    }
    segment_match(pattern[0], path[0]) && glob_match_parts(&pattern[1..], &path[1..])
}

fn rule_matches(rule: &IgnoreRule, rel_posix: &str, is_dir: bool) -> bool {
    if rule.dir_only && !is_dir {
        return false;
    }
    // 候选路径须位于规则目录之下
    let sub: &str = if rule.base.is_empty() {
        rel_posix
    } else if let Some(rest) = rel_posix.strip_prefix(&format!("{}/", rule.base)) {
        rest
    } else {
        return false;
    };
    if rule.anchored {
        glob_match(&rule.pattern, sub) || glob_match(&format!("{}/**", rule.pattern), sub)
    } else {
        // 无斜杠模式匹配任意一段（目录名/文件名）
        sub.split('/').any(|seg| segment_match(&rule.pattern, seg))
    }
}

/// 后匹配的规则优先（与 git 语义一致的近似）。
fn is_ignored(rules: &[IgnoreRule], rel_posix: &str, is_dir: bool) -> bool {
    let mut ignored = false;
    for rule in rules {
        if rule_matches(rule, rel_posix, is_dir) {
            ignored = !rule.negated;
        }
    }
    ignored
}

/* ---------------- 遍历与匹配 ---------------- */

fn build_matcher(
    query: &str,
    is_regex: bool,
    case_sensitive: bool,
    whole_word: bool,
) -> Result<Regex, AppError> {
    if query.is_empty() {
        return Err(AppError::new("invalid_input", "搜索内容不能为空"));
    }
    let body = if is_regex {
        query.to_string()
    } else {
        regex::escape(query)
    };
    let pattern = if whole_word {
        format!(r"\b(?:{body})\b")
    } else {
        body
    };
    RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .size_limit(10 * 1024 * 1024)
        .build()
        .map_err(|e| AppError::new("invalid_input", format!("正则表达式无效: {e}")))
}

fn is_binary_bytes(bytes: &[u8]) -> bool {
    // UTF-16 LE / BE 文本天然包含大量 0x00，先按 BOM 放行，避免误判为二进制。
    // 注意：UTF-32 LE BOM (FF FE 00 00) 不属于 UTF-16，保持二进制过滤。
    if bytes.starts_with(&[0xFF, 0xFE]) && !bytes.starts_with(&[0xFF, 0xFE, 0x00, 0x00]) {
        return false;
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return false;
    }
    let sample = &bytes[..bytes.len().min(8192)];
    sample.contains(&0)
}

fn has_binary_ext(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| BINARY_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

struct WalkStats {
    scanned: usize,
    skipped: usize,
    cancelled: bool,
}

/// 递归收集候选文件（绝对路径, 相对 posix 路径）。cancelled 返回 true 时提前停止。
fn collect_files(
    root: &Path,
    cancelled: &dyn Fn() -> bool,
    stats: &mut WalkStats,
) -> Vec<(PathBuf, String)> {
    let mut out = Vec::new();
    let mut stack: Vec<(PathBuf, String, Vec<IgnoreRule>)> =
        vec![(root.to_path_buf(), String::new(), Vec::new())];
    while let Some((dir, rel, parent_rules)) = stack.pop() {
        if cancelled() {
            stats.cancelled = true;
            break;
        }
        // 读取本目录 .gitignore 并叠加规则
        let mut rules = parent_rules;
        if let Ok(content) = fs::read_to_string(dir.join(".gitignore")) {
            rules.extend(parse_gitignore(&content, &rel));
        }
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let mut items: Vec<(PathBuf, String, bool)> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let ft = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            if ft.is_symlink() {
                stats.skipped += 1;
                continue;
            }
            let child_rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            items.push((path, child_rel, ft.is_dir()));
        }
        // 排序保证结果确定性（目录与文件混合按相对路径）
        items.sort_by(|a, b| a.1.cmp(&b.1));
        // 逆序入栈使处理顺序与排序一致
        for (path, child_rel, is_dir) in items.into_iter().rev() {
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            if is_dir {
                if name.starts_with('.') || IGNORED_DIRS.contains(&name.as_str()) {
                    stats.skipped += 1;
                    continue;
                }
                if is_ignored(&rules, &child_rel, true) {
                    stats.skipped += 1;
                    continue;
                }
                stack.push((path, child_rel, rules.clone()));
            } else {
                if has_binary_ext(&path) || is_ignored(&rules, &child_rel, false) {
                    stats.skipped += 1;
                    continue;
                }
                out.push((path, child_rel));
            }
        }
    }
    out.sort_by(|a, b| a.1.cmp(&b.1));
    out
}

fn char_col(line: &str, byte_idx: usize) -> usize {
    line[..byte_idx].chars().count()
}

fn make_preview(
    line: &str,
    match_start_char: usize,
    match_end_char: usize,
) -> (String, usize, usize) {
    let chars: Vec<char> = line.chars().collect();
    if chars.len() <= PREVIEW_MAX_CHARS {
        return (line.to_string(), match_start_char, match_end_char);
    }
    let start = match_start_char.saturating_sub(80);
    let end = (start + PREVIEW_MAX_CHARS).min(chars.len());
    let preview: String = chars[start..end].iter().collect();
    (
        preview,
        match_start_char - start,
        match_end_char.min(end) - start,
    )
}

fn search_in_dir(
    root: &Path,
    matcher: &Regex,
    max_results: usize,
    cancelled: &dyn Fn() -> bool,
) -> SearchResult {
    let started = Instant::now();
    let mut stats = WalkStats {
        scanned: 0,
        skipped: 0,
        cancelled: false,
    };
    let candidates = collect_files(root, cancelled, &mut stats);
    let mut files: Vec<SearchFileResult> = Vec::new();
    let mut total_matches = 0usize;
    let mut truncated = false;

    for (path, rel) in candidates {
        if cancelled() {
            stats.cancelled = true;
            break;
        }
        if total_matches >= max_results {
            truncated = true;
            break;
        }
        let meta = match fs::metadata(&path) {
            Ok(m) => m,
            Err(_) => {
                stats.skipped += 1;
                continue;
            }
        };
        if meta.len() > MAX_SEARCH_FILE_BYTES {
            stats.skipped += 1;
            continue;
        }
        let bytes = match fs::read(&path) {
            Ok(b) => b,
            Err(_) => {
                stats.skipped += 1;
                continue;
            }
        };
        if is_binary_bytes(&bytes) {
            stats.skipped += 1;
            continue;
        }
        stats.scanned += 1;
        let (content, _encoding) = decode_bytes_auto(&bytes);
        let mut matches: Vec<SearchMatch> = Vec::new();
        for (idx, line) in content.lines().enumerate() {
            for m in matcher.find_iter(line) {
                if m.start() == m.end() {
                    continue; // 零宽匹配不计
                }
                let start_char = char_col(line, m.start());
                let end_char = char_col(line, m.end());
                let (preview, ps, pe) = make_preview(line, start_char, end_char);
                matches.push(SearchMatch {
                    line: idx + 1,
                    column: start_char + 1,
                    end_column: end_char + 1,
                    preview,
                    preview_match_start: ps,
                    preview_match_end: pe,
                });
                total_matches += 1;
                if matches.len() >= MAX_MATCHES_PER_FILE || total_matches >= max_results {
                    truncated = true;
                    break;
                }
            }
            if matches.len() >= MAX_MATCHES_PER_FILE || total_matches >= max_results {
                break;
            }
        }
        if !matches.is_empty() {
            files.push(SearchFileResult {
                path: path.to_string_lossy().into_owned(),
                relative_path: rel,
                matches,
            });
        }
    }

    SearchResult {
        total_files: files.len(),
        files,
        total_matches,
        scanned_files: stats.scanned,
        skipped_files: stats.skipped,
        truncated,
        cancelled: stats.cancelled,
        elapsed_ms: started.elapsed().as_millis() as u64,
    }
}

fn normalize_key(path: &str) -> String {
    path.replace('\\', "/").to_ascii_lowercase()
}

fn replace_in_dir(
    root: &Path,
    matcher: &Regex,
    replacement: &str,
    is_regex: bool,
    exclude: &[String],
    cancelled: &dyn Fn() -> bool,
) -> ReplaceResult {
    let mut stats = WalkStats {
        scanned: 0,
        skipped: 0,
        cancelled: false,
    };
    let candidates = collect_files(root, cancelled, &mut stats);
    let exclude_set: Vec<String> = exclude.iter().map(|p| normalize_key(p)).collect();
    let mut result = ReplaceResult {
        files_changed: 0,
        replacements: 0,
        changed_files: Vec::new(),
        skipped_excluded: 0,
        errors: Vec::new(),
        cancelled: false,
    };

    for (path, _rel) in candidates {
        if cancelled() {
            result.cancelled = true;
            break;
        }
        let path_str = path.to_string_lossy().into_owned();
        if exclude_set.contains(&normalize_key(&path_str)) {
            result.skipped_excluded += 1;
            continue;
        }
        let meta = match fs::metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.len() > MAX_SEARCH_FILE_BYTES {
            continue;
        }
        let bytes = match fs::read(&path) {
            Ok(b) => b,
            Err(_) => continue,
        };
        if is_binary_bytes(&bytes) {
            continue;
        }
        let (content, encoding) = decode_bytes_auto(&bytes);
        let mut count = 0usize;
        let mut replaced = String::with_capacity(content.len());
        for segment in content.split_inclusive('\n') {
            let (without_lf, has_lf) = match segment.strip_suffix('\n') {
                Some(s) => (s, true),
                None => (segment, false),
            };
            let (line_body, ending) = match (without_lf.strip_suffix('\r'), has_lf) {
                (Some(s), true) => (s, "\r\n"),
                (None, true) => (without_lf, "\n"),
                (_, false) => (without_lf, ""),
            };
            let line_hits = matcher
                .find_iter(line_body)
                .filter(|m| m.start() != m.end())
                .count();
            if line_hits == 0 {
                replaced.push_str(segment);
            } else {
                count += line_hits;
                let new_line = if is_regex {
                    matcher.replace_all(line_body, replacement)
                } else {
                    matcher.replace_all(line_body, NoExpand(replacement))
                };
                replaced.push_str(&new_line);
                replaced.push_str(ending);
            }
        }
        if count == 0 {
            continue;
        }
        // 写回前复核文件未被外部修改（大小/修改时间变化则跳过）
        let meta2 = fs::metadata(&path).ok();
        let unchanged = meta2
            .as_ref()
            .map(|m| m.len() == meta.len() && m.modified().ok() == meta.modified().ok())
            .unwrap_or(false);
        if !unchanged {
            if result.errors.len() < 20 {
                result
                    .errors
                    .push(format!("{path_str}: 文件在替换期间被外部修改，已跳过"));
            }
            continue;
        }
        match encode_text_lossless(&replaced, &encoding)
            .and_then(|out| atomic_write_bytes(&path, &out))
        {
            Ok(()) => {
                result.files_changed += 1;
                result.replacements += count;
                result.changed_files.push(path_str);
            }
            Err(e) => {
                if result.errors.len() < 20 {
                    result.errors.push(format!("{path_str}: {}", e.message));
                }
            }
        }
    }
    result
}

fn validate_root(root: &str) -> Result<PathBuf, AppError> {
    let path = PathBuf::from(root);
    if !path.is_dir() {
        return Err(AppError::new(
            "not_found",
            format!("搜索目录不存在或不是文件夹: {root}"),
        ));
    }
    Ok(path)
}

#[tauri::command]
pub async fn search_in_folder(request: SearchRequest) -> Result<SearchResult, AppError> {
    ACTIVE_REQUEST.store(request.request_id, Ordering::SeqCst);
    let id = request.request_id;
    tauri::async_runtime::spawn_blocking(move || {
        let root = validate_root(&request.root)?;
        let matcher = build_matcher(
            &request.query,
            request.is_regex,
            request.case_sensitive,
            request.whole_word,
        )?;
        let max_results = request
            .max_results
            .unwrap_or(DEFAULT_MAX_RESULTS)
            .clamp(1, MAX_RESULTS_CAP);
        Ok(search_in_dir(&root, &matcher, max_results, &|| {
            ACTIVE_REQUEST.load(Ordering::SeqCst) != id
        }))
    })
    .await
    .map_err(|e| AppError::new("internal", format!("搜索任务异常: {e}")))?
}

#[tauri::command]
pub fn cancel_search(request_id: u64) {
    // 仅当取消的是当前请求时失效，避免误杀后续搜索
    let _ = ACTIVE_REQUEST.compare_exchange(request_id, 0, Ordering::SeqCst, Ordering::SeqCst);
}

#[tauri::command]
pub async fn replace_in_folder(request: ReplaceRequest) -> Result<ReplaceResult, AppError> {
    ACTIVE_REQUEST.store(request.request_id, Ordering::SeqCst);
    let id = request.request_id;
    tauri::async_runtime::spawn_blocking(move || {
        let root = validate_root(&request.root)?;
        let matcher = build_matcher(
            &request.query,
            request.is_regex,
            request.case_sensitive,
            request.whole_word,
        )?;
        Ok(replace_in_dir(
            &root,
            &matcher,
            &request.replacement,
            request.is_regex,
            &request.exclude_paths,
            &|| ACTIVE_REQUEST.load(Ordering::SeqCst) != id,
        ))
    })
    .await
    .map_err(|e| AppError::new("internal", format!("替换任务异常: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn temp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "stxt-search-test-{}-{}-{}",
            std::process::id(),
            tag,
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(dir: &Path, rel: &str, content: &[u8]) {
        let path = dir.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    #[test]
    fn glob_and_gitignore_rules() {
        assert!(glob_match("*.log", "a.log"));
        assert!(!glob_match("*.log", "sub/a.log"));
        assert!(glob_match("**/*.log", "sub/a.log"));
        assert!(glob_match("build/**", "build/x/y.txt"));
        assert!(segment_match("file-?.txt", "file-1.txt"));

        let rules = parse_gitignore("*.log\n/build/\n!important.log\ndocs/*.tmp\n", "");
        assert!(is_ignored(&rules, "a.log", false));
        assert!(is_ignored(&rules, "sub/a.log", false));
        assert!(!is_ignored(&rules, "important.log", false));
        assert!(is_ignored(&rules, "build", true));
        assert!(!is_ignored(&rules, "build", false));
        assert!(is_ignored(&rules, "docs/x.tmp", false));
        assert!(!is_ignored(&rules, "other/x.tmp", false));
    }

    #[test]
    fn search_respects_ignores_binary_and_encoding() {
        let dir = temp_dir("basic");
        write(&dir, "a.txt", "hello world\nHello again\n".as_bytes());
        write(&dir, "sub/b.md", "say hello\n".as_bytes());
        write(&dir, "skip.log", "hello\n".as_bytes());
        write(&dir, ".gitignore", "*.log\n".as_bytes());
        write(&dir, "node_modules/c.txt", "hello\n".as_bytes());
        write(&dir, ".hidden/d.txt", "hello\n".as_bytes());
        write(&dir, "bin.dat", b"hello\x00world");
        // GBK 编码文件：中文内容可搜
        let gbk = encode_text_lossless("你好世界 hello\n", "GBK").unwrap();
        write(&dir, "gbk.txt", &gbk);

        let matcher = build_matcher("hello", false, false, false).unwrap();
        let result = search_in_dir(&dir, &matcher, 1000, &|| false);
        let rels: Vec<&str> = result
            .files
            .iter()
            .map(|f| f.relative_path.as_str())
            .collect();
        assert_eq!(rels, vec!["a.txt", "gbk.txt", "sub/b.md"]);
        assert_eq!(result.total_matches, 4);
        let a = &result.files[0];
        assert_eq!(a.matches[0].line, 1);
        assert_eq!(a.matches[0].column, 1);
        assert_eq!(a.matches[1].line, 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_regex_whole_word_and_cap() {
        let dir = temp_dir("regex");
        write(&dir, "a.txt", "cat cats scatter\ncat\n".as_bytes());
        let matcher = build_matcher("cat", false, true, true).unwrap();
        let result = search_in_dir(&dir, &matcher, 1000, &|| false);
        assert_eq!(result.total_matches, 2);

        let matcher = build_matcher(r"c.t", true, true, false).unwrap();
        let result = search_in_dir(&dir, &matcher, 1, &|| false);
        assert_eq!(result.total_matches, 1);
        assert!(result.truncated);

        assert!(build_matcher("(", true, true, false).is_err());
        assert!(build_matcher("", false, true, false).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_cancellation() {
        let dir = temp_dir("cancel");
        write(&dir, "a.txt", "hello\n".as_bytes());
        let matcher = build_matcher("hello", false, true, false).unwrap();
        let result = search_in_dir(&dir, &matcher, 1000, &|| true);
        assert!(result.cancelled);
        assert_eq!(result.total_matches, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replace_preserves_encoding_and_excludes() {
        let dir = temp_dir("replace");
        let gbk = encode_text_lossless("你好 hello hello\n", "GBK").unwrap();
        write(&dir, "gbk.txt", &gbk);
        write(&dir, "keep.txt", "hello\n".as_bytes());
        let matcher = build_matcher("hello", false, true, false).unwrap();
        let exclude = vec![dir.join("keep.txt").to_string_lossy().into_owned()];
        let result = replace_in_dir(&dir, &matcher, "world", false, &exclude, &|| false);
        assert_eq!(result.files_changed, 1);
        assert_eq!(result.replacements, 2);
        assert_eq!(result.skipped_excluded, 1);
        // 短样本编码探测可能误判，故直接断言写回字节为 GBK 编码结果
        let bytes = fs::read(dir.join("gbk.txt")).unwrap();
        assert_eq!(
            bytes,
            encode_text_lossless("你好 world world\n", "GBK").unwrap()
        );
        assert_eq!(fs::read_to_string(dir.join("keep.txt")).unwrap(), "hello\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replace_regex_capture_groups() {
        let dir = temp_dir("replace-re");
        write(&dir, "a.txt", "version 1.2\n".as_bytes());
        let matcher = build_matcher(r"(\d+)\.(\d+)", true, true, false).unwrap();
        let result = replace_in_dir(&dir, &matcher, "$2.$1", true, &[], &|| false);
        assert_eq!(result.replacements, 1);
        assert_eq!(
            fs::read_to_string(dir.join("a.txt")).unwrap(),
            "version 2.1\n"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_and_replace_utf16_bom() {
        let dir = temp_dir("utf16");
        let mut utf16_le = vec![0xFFu8, 0xFEu8];
        for unit in "hello world\n".encode_utf16() {
            utf16_le.extend_from_slice(&unit.to_le_bytes());
        }
        assert!(!is_binary_bytes(&utf16_le));
        assert!(is_binary_bytes(&[0xFF, 0xFE, 0x00, 0x00, b'a', 0, 0, 0]));
        write(&dir, "u16.txt", &utf16_le);

        let matcher = build_matcher("hello", false, true, false).unwrap();
        let res = search_in_dir(&dir, &matcher, 100, &|| false);
        assert_eq!(res.total_matches, 1);
        assert_eq!(res.files[0].relative_path, "u16.txt");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replace_matches_line_by_line_like_search() {
        let dir = temp_dir("line-replace");
        write(&dir, "a.txt", "foo\r\nbar\r\nfoo bar\r\n".as_bytes());
        let matcher = build_matcher(r"foo\s+bar", true, true, false).unwrap();
        let found = search_in_dir(&dir, &matcher, 100, &|| false);
        assert_eq!(found.total_matches, 1);

        let replaced = replace_in_dir(&dir, &matcher, "X", false, &[], &|| false);
        assert_eq!(replaced.replacements, 1);
        assert_eq!(
            fs::read_to_string(dir.join("a.txt")).unwrap(),
            "foo\r\nbar\r\nX\r\n"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
