use crate::encoding::{LineEnding, TextEncoding};
use crate::theme::ThemeMode;
use ropey::Rope;
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum SplitViewMode {
    EditOnly,
    #[default]
    Split,
    PreviewOnly,
    RichText,
}

impl SplitViewMode {
    pub fn label(self) -> &'static str {
        match self {
            SplitViewMode::EditOnly => "源码",
            SplitViewMode::Split => "双栏",
            SplitViewMode::PreviewOnly => "预览",
            SplitViewMode::RichText => "富文本",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    pub theme_mode: ThemeMode,
    pub font_family: String,
    pub custom_font_paths: Vec<PathBuf>,
    pub font_size: f32,
    pub auto_save_secs: u64,
    #[serde(default = "default_word_wrap")]
    pub word_wrap: bool,
}

fn default_word_wrap() -> bool {
    true
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            theme_mode: ThemeMode::System,
            font_family: "Microsoft YaHei".to_string(),
            custom_font_paths: Vec::new(),
            font_size: 15.0,
            auto_save_secs: 5,
            word_wrap: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TabSession {
    pub id: String,
    pub path: Option<PathBuf>,
    pub cursor_char: usize,
    pub scroll_line: usize,
    pub zoom: f32,
    pub view_mode: SplitViewMode,
    pub split_ratio: f32,
    pub pdf_page: usize,
    pub image_rotation: u16,
    pub encoding: Option<TextEncoding>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct WindowBoundsState {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SessionState {
    pub window_bounds: Option<WindowBoundsState>,
    pub tabs: Vec<TabSession>,
    pub active_tab: usize,
    #[serde(default)]
    pub recent_files: Vec<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DraftSnapshot {
    pub tab_id: String,
    pub original_path: Option<PathBuf>,
    pub text: String,
    pub encoding: TextEncoding,
    pub line_ending: LineEnding,
    pub cursor_char: usize,
    pub updated_at_unix_secs: u64,
}

pub fn app_data_dir() -> PathBuf {
    let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    let dir = base.join("Stxt");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn drafts_dir() -> PathBuf {
    let dir = app_data_dir().join("drafts");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn config_path() -> PathBuf {
    app_data_dir().join("config.json")
}

pub fn session_path() -> PathBuf {
    app_data_dir().join("session.json")
}

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
static SESSION_GEN: AtomicU64 = AtomicU64::new(0);
static CONFIG_GEN: AtomicU64 = AtomicU64::new(0);

fn atomic_write_bytes(target: &Path, data: &[u8]) {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let base_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("data.json");
    let tmp = target.with_file_name(format!("{}.{}.{}.tmp", base_name, std::process::id(), seq));
    if std::fs::write(&tmp, data).is_ok() {
        if std::fs::rename(&tmp, target).is_err() {
            let _ = std::fs::write(target, data);
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

pub struct PendingDraftWrite {
    pub tab_id: String,
    pub original_path: Option<PathBuf>,
    pub rope: Rope,
    pub encoding: TextEncoding,
    pub line_ending: LineEnding,
    pub cursor_char: usize,
    pub updated_at_unix_secs: u64,
}

enum PersistJob {
    Config(u64, AppConfig),
    Session(u64, SessionState),
    Drafts(Vec<PendingDraftWrite>),
    RemoveDraft {
        tab_id: String,
        path: Option<PathBuf>,
    },
}

fn persist_tx() -> &'static mpsc::Sender<PersistJob> {
    static TX: OnceLock<mpsc::Sender<PersistJob>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<PersistJob>();
        let _ = std::thread::Builder::new()
            .name("Stxt-persist-writer".to_string())
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    match job {
                        PersistJob::Config(gen, cfg) => {
                            if gen == CONFIG_GEN.load(Ordering::Acquire) {
                                save_config(&cfg);
                            }
                        }
                        PersistJob::Session(gen, session) => {
                            if gen == SESSION_GEN.load(Ordering::Acquire) {
                                save_session(&session);
                            }
                        }
                        PersistJob::Drafts(drafts) => {
                            for d in drafts {
                                let snap = DraftSnapshot {
                                    tab_id: d.tab_id,
                                    original_path: d.original_path,
                                    text: d.rope.to_string(),
                                    encoding: d.encoding,
                                    line_ending: d.line_ending,
                                    cursor_char: d.cursor_char,
                                    updated_at_unix_secs: d.updated_at_unix_secs,
                                };
                                write_draft_snapshot(&snap);
                            }
                        }
                        PersistJob::RemoveDraft { tab_id, path } => {
                            remove_draft_snapshot(&tab_id, path.as_deref());
                        }
                    }
                }
            });
        tx
    })
}

pub fn enqueue_save_config(cfg: AppConfig) {
    let gen = CONFIG_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    let _ = persist_tx().send(PersistJob::Config(gen, cfg));
}

pub fn enqueue_save_session(session: SessionState) {
    let gen = SESSION_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    let _ = persist_tx().send(PersistJob::Session(gen, session));
}

pub fn enqueue_write_drafts(drafts: Vec<PendingDraftWrite>) {
    if !drafts.is_empty() {
        let _ = persist_tx().send(PersistJob::Drafts(drafts));
    }
}

pub fn enqueue_remove_draft(tab_id: String, path: Option<PathBuf>) {
    let _ = persist_tx().send(PersistJob::RemoveDraft { tab_id, path });
}

pub fn load_config() -> AppConfig {
    let p = config_path();
    std::fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_config(cfg: &AppConfig) {
    let p = config_path();
    if let Ok(json) = serde_json::to_string_pretty(cfg) {
        atomic_write_bytes(&p, json.as_bytes());
    }
}

pub fn load_session() -> SessionState {
    let p = session_path();
    std::fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_session(session: &SessionState) {
    let p = session_path();
    if let Ok(json) = serde_json::to_string_pretty(session) {
        atomic_write_bytes(&p, json.as_bytes());
    }
}

pub fn draft_file_for_tab(tab_id: &str, path: Option<&Path>) -> PathBuf {
    let mut hasher = DefaultHasher::new();
    if let Some(p) = path {
        p.to_string_lossy().to_lowercase().hash(&mut hasher);
    } else {
        tab_id.hash(&mut hasher);
    }
    let key = hasher.finish();
    drafts_dir().join(format!("draft_{key:016x}.json"))
}

pub fn write_draft_snapshot(snapshot: &DraftSnapshot) {
    let file = draft_file_for_tab(&snapshot.tab_id, snapshot.original_path.as_deref());
    if let Ok(json) = serde_json::to_string(snapshot) {
        atomic_write_bytes(&file, json.as_bytes());
    }
}

pub fn load_draft_snapshot(tab_id: &str, path: Option<&Path>) -> Option<DraftSnapshot> {
    let file = draft_file_for_tab(tab_id, path);
    let content = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(&content).ok()
}

pub fn remove_draft_snapshot(tab_id: &str, path: Option<&Path>) {
    let file = draft_file_for_tab(tab_id, path);
    let _ = std::fs::remove_file(file);
}

pub fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_draft_crash_recovery_roundtrip() {
        let snap = DraftSnapshot {
            tab_id: "test_tab_crash_01".to_string(),
            original_path: None,
            text: "断电前未保存的中文内容".to_string(),
            encoding: TextEncoding::Utf8,
            line_ending: LineEnding::Crlf,
            cursor_char: 6,
            updated_at_unix_secs: unix_now_secs(),
        };
        write_draft_snapshot(&snap);
        let loaded = load_draft_snapshot("test_tab_crash_01", None).expect("draft should exist");
        assert_eq!(loaded.text, "断电前未保存的中文内容");
        assert_eq!(loaded.cursor_char, 6);
        remove_draft_snapshot("test_tab_crash_01", None);
        assert!(load_draft_snapshot("test_tab_crash_01", None).is_none());
    }
}
