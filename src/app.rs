use crate::document::{find_matches_in_rope, TextDocument, MAX_FIND_MATCHES};
use crate::editor_view::{EditorEvent, EditorView};
use crate::encoding::{fix_mojibake_filename, TextEncoding};
use crate::file_type::FileKind;
use crate::image_viewer::ImageViewer;
use crate::markdown::{render_markdown_body, render_markdown_to_html};
use crate::navigation::{NavHistory, NavPoint};
use crate::os_integration::{install_windows_integration, uninstall_windows_integration};
use crate::pdf_viewer::PdfViewer;
use crate::preview::{PreviewHost, PreviewIpcEvent};
use crate::rich_editor::{build_rich_editor_html, decode_base64, extract_html_body, RichEditMode};
use crate::session::{
    enqueue_remove_draft, enqueue_save_config, enqueue_save_session, enqueue_write_drafts,
    load_draft_snapshot, save_config, save_session, unix_now_secs, write_draft_snapshot,
    AppConfig, DraftSnapshot, PendingDraftWrite, SessionState, SplitViewMode, TabSession,
    WindowBoundsState,
};
use crate::theme::{ThemeMode, ThemePalette};
use crate::tools::{
    current_local_datetime_string, format_json_pretty, minify_json, render_csv_to_html,
};
use crate::updater::{
    check_latest_release, download_and_apply_update, is_newer_version, open_url_in_browser,
    ReleaseInfo, CURRENT_VERSION, RELEASES_PAGE_URL,
};
use gpui::{
    actions, div, prelude::*, px, relative, rgb, App, Bounds, ClipboardItem, Context, CursorStyle,
    Element, ElementId, Entity, ExternalPaths, FocusHandle, Focusable, FontWeight, GlobalElementId,
    KeyBinding, KeyDownEvent, LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent,
    NavigationDirection, PathPromptOptions, Pixels, Point, SharedString, Style, Subscription,
    Window,
};
use std::borrow::Cow;
use std::collections::HashSet;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, SystemTime};

actions!(
    Stxt_app,
    [
        AppNewTab,
        AppOpenFile,
        AppSaveFile,
        AppSaveFileAs,
        AppCloseTab,
        AppZoomIn,
        AppZoomOut,
        AppZoomReset,
        AppToggleTheme,
        AppFind,
        AppReplace,
        AppGotoLine,
        AppInsertDateTime,
        AppPrint,
        AppNavBack,
        AppNavForward,
        AppNextTab,
        AppPrevTab,
        AppPdfPrevPage,
        AppPdfNextPage,
    ]
);

pub fn register_app_keybindings(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("ctrl-n", AppNewTab, None),
        KeyBinding::new("ctrl-o", AppOpenFile, None),
        KeyBinding::new("ctrl-s", AppSaveFile, None),
        KeyBinding::new("ctrl-shift-s", AppSaveFileAs, None),
        KeyBinding::new("ctrl-w", AppCloseTab, None),
        KeyBinding::new("ctrl-=", AppZoomIn, None),
        KeyBinding::new("ctrl--", AppZoomOut, None),
        KeyBinding::new("ctrl-0", AppZoomReset, None),
        KeyBinding::new("ctrl-f", AppFind, None),
        KeyBinding::new("ctrl-h", AppReplace, None),
        KeyBinding::new("ctrl-g", AppGotoLine, None),
        KeyBinding::new("f5", AppInsertDateTime, None),
        KeyBinding::new("ctrl-p", AppPrint, None),
        KeyBinding::new("alt-left", AppNavBack, None),
        KeyBinding::new("alt-right", AppNavForward, None),
        KeyBinding::new("ctrl-tab", AppNextTab, None),
        KeyBinding::new("ctrl-shift-tab", AppPrevTab, None),
        KeyBinding::new("pageup", AppPdfPrevPage, None),
        KeyBinding::new("pagedown", AppPdfNextPage, None),
    ]);
}

const PRESET_FONTS: &[&str] = &[
    "Microsoft YaHei",
    "SimHei",
    "SimSun",
    "KaiTi",
    "FangSong",
    "Cascadia Code",
    "Consolas",
];

pub enum TabBody {
    Text(Entity<EditorView>),
    Image(Entity<ImageViewer>),
    Pdf(Entity<PdfViewer>),
}

pub struct TabItem {
    pub id: String,
    pub path: Option<PathBuf>,
    pub title: String,
    pub kind: FileKind,
    pub body: TabBody,
    pub view_mode: SplitViewMode,
    pub split_ratio: f32,
    pub mojibake_suggestion: Option<String>,
    pub recovered_from_draft: bool,
    pub last_modified: Option<SystemTime>,
    pub externally_modified: bool,
    pub last_autosaved_revision: u64,
    _sub: Option<Subscription>,
}

impl TabItem {
    pub fn display_title(&self, cx: &App) -> String {
        let dirty = match &self.body {
            TabBody::Text(ed) => ed.read(cx).doc.dirty,
            TabBody::Image(_) | TabBody::Pdf(_) => false,
        };
        if dirty {
            format!("● {}", self.title)
        } else {
            self.title.clone()
        }
    }

    pub fn should_show_preview(&self) -> bool {
        self.kind.supports_live_preview() && self.view_mode != SplitViewMode::EditOnly
    }
}

pub struct StxtApp {
    pub config: AppConfig,
    pub palette: ThemePalette,
    pub tabs: Vec<TabItem>,
    pub active_tab: usize,
    pub recent_files: Vec<PathBuf>,
    pub show_file_menu: bool,
    pub show_edit_menu: bool,
    pub show_encoding_menu: bool,
    pub show_settings_menu: bool,
    pub settings_tab: u8,
    pub pending_close_tab_idx: Option<usize>,
    pub pending_reload_confirm_tab_id: Option<String>,
    pub show_find_bar: bool,
    pub show_replace_row: bool,
    pub find_query: String,
    pub replace_query: String,
    pub find_case_sensitive: bool,
    pub find_whole_word: bool,
    pub find_regex: bool,
    pub find_error: Option<String>,
    pub find_active_field: u8,
    pub find_matches: Vec<Range<usize>>,
    pub find_match_idx: usize,
    find_debounce_gen: u64,
    find_focus_handle: FocusHandle,
    pub show_goto_line: bool,
    pub goto_line_input: String,
    goto_focus_handle: FocusHandle,
    pub editor_context_menu_pos: Option<Point<Pixels>>,
    pub tab_context_menu: Option<(usize, Point<Pixels>)>,
    pub update_checking: bool,
    pub update_installing: bool,
    pub available_update: Option<ReleaseInfo>,
    pub update_status_msg: Option<String>,
    pub status_notice: Option<String>,
    /// 编辑位置后退/前进历史（跨标签）
    pub nav_history: NavHistory,
    /// 懒加载的 WebView2 预览实例（启动时为 None，零启动开销）
    preview_host: Option<PreviewHost>,
    preview_ipc_tx: mpsc::Sender<PreviewIpcEvent>,
    preview_debounce_gen: u64,
    last_rendered_preview_key: Option<(String, u64, bool, String, SplitViewMode)>,
    is_dragging_divider: bool,
    last_workspace_bounds: Option<Bounds<Pixels>>,
    next_tab_seq: u64,
    focus_handle: FocusHandle,
    _subscriptions: Vec<Subscription>,
}

impl Focusable for StxtApp {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl StxtApp {
    pub fn new(
        config: AppConfig,
        initial_session: SessionState,
        cli_files: Vec<PathBuf>,
        single_instance_rx: Option<mpsc::Receiver<Vec<PathBuf>>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let palette = ThemePalette::for_mode(config.theme_mode, window.appearance());

        let mut subs = Vec::new();
        subs.push(
            cx.observe_window_appearance(window, |this, window, cx| {
                this.refresh_theme(window, cx);
            }),
        );
        subs.push(
            cx.observe_window_activation(window, |this, window, cx| {
                if !window.is_window_active() {
                    this.autosave_all_drafts_async(cx);
                    this.persist_session_async(window, cx);
                }
            }),
        );

        let (preview_ipc_tx, preview_ipc_rx) = mpsc::channel();

        let mut app = Self {
            config,
            palette,
            tabs: Vec::new(),
            active_tab: 0,
            recent_files: initial_session.recent_files.clone(),
            show_file_menu: false,
            show_edit_menu: false,
            show_encoding_menu: false,
            show_settings_menu: false,
            settings_tab: 0,
            pending_close_tab_idx: None,
            pending_reload_confirm_tab_id: None,
            show_find_bar: false,
            show_replace_row: false,
            find_query: String::new(),
            replace_query: String::new(),
            find_case_sensitive: false,
            find_whole_word: false,
            find_regex: false,
            find_error: None,
            find_active_field: 0,
            find_matches: Vec::new(),
            find_match_idx: 0,
            find_debounce_gen: 0,
            find_focus_handle: cx.focus_handle(),
            show_goto_line: false,
            goto_line_input: String::new(),
            goto_focus_handle: cx.focus_handle(),
            editor_context_menu_pos: None,
            tab_context_menu: None,
            update_checking: false,
            update_installing: false,
            available_update: None,
            update_status_msg: None,
            status_notice: None,
            nav_history: NavHistory::default(),
            preview_host: None,
            preview_ipc_tx,
            preview_debounce_gen: 0,
            last_rendered_preview_key: None,
            is_dragging_divider: false,
            last_workspace_bounds: None,
            next_tab_seq: 1,
            focus_handle: cx.focus_handle(),
            _subscriptions: subs,
        };

        // 恢复上次会话中的全部标签页
        for tab_sess in &initial_session.tabs {
            app.restore_tab_from_session(tab_sess, cx);
        }
        if !app.tabs.is_empty() {
            app.active_tab = initial_session.active_tab.min(app.tabs.len() - 1);
        }

        // 启动参数传入的文件优先打开并设为活动标签（小文本同步快速加载，大文件/图片/PDF 异步加载）
        for path in cli_files {
            app.open_cli_path_on_startup(path, window, cx);
        }

        if app.tabs.is_empty() {
            app.new_untitled_tab(window, cx);
        } else {
            app.focus_active_editor(window, cx);
        }

        app.start_autosave_loop(cx);
        app.start_preview_ipc_pump(preview_ipc_rx, window, cx);
        if let Some(rx) = single_instance_rx {
            app.start_single_instance_pump(rx, window, cx);
        }
        app.update_window_title(window, cx);
        app
    }

    fn alloc_tab_id(&mut self) -> String {
        let id = format!("tab_{}_{}", unix_now_secs(), self.next_tab_seq);
        self.next_tab_seq += 1;
        id
    }

    fn current_nav_point(&self, cx: &App) -> Option<NavPoint> {
        let tab = self.tabs.get(self.active_tab)?;
        Some(match &tab.body {
            TabBody::Text(ed) => {
                let ed = ed.read(cx);
                NavPoint::new(tab.id.clone(), ed.doc.cursor_char, ed.scroll_line)
            }
            TabBody::Image(_) | TabBody::Pdf(_) => NavPoint::new(tab.id.clone(), 0, 0),
        })
    }

    /// 空白的未命名标签不进入历史，避免“后退”回到一个已被替换掉的空标签。
    fn current_nav_point_is_recordable(&self, cx: &App) -> bool {
        let Some(tab) = self.tabs.get(self.active_tab) else {
            return false;
        };
        match &tab.body {
            TabBody::Text(ed) => {
                let ed = ed.read(cx);
                tab.path.is_some() || ed.doc.dirty || ed.doc.len_chars() > 0
            }
            TabBody::Image(_) | TabBody::Pdf(_) => true,
        }
    }

    /// 在离开当前位置之前记录导航点。
    fn record_nav_point(&mut self, cx: &App) {
        if !self.current_nav_point_is_recordable(cx) {
            return;
        }
        if let Some(point) = self.current_nav_point(cx) {
            self.nav_history.record(point);
        }
    }

    /// 切换到指定标签，但**不**修改导航历史（由调用方决定是否记录）。
    fn activate_tab(&mut self, idx: usize, window: &mut Window, cx: &mut Context<Self>) {
        if idx >= self.tabs.len() {
            return;
        }
        self.active_tab = idx;
        self.show_file_menu = false;
        self.show_edit_menu = false;
        self.show_encoding_menu = false;
        self.show_settings_menu = false;
        self.find_matches.clear();
        self.find_match_idx = 0;
        self.last_rendered_preview_key = None;
        self.focus_active_editor(window, cx);
        self.update_window_title(window, cx);
        self.schedule_preview_refresh(0, window, cx);
        if self.show_find_bar {
            self.recompute_find_matches(false, cx);
        }
        cx.notify();
    }

    fn switch_tab_relative(&mut self, delta: isize, window: &mut Window, cx: &mut Context<Self>) {
        if self.tabs.len() < 2 {
            return;
        }
        let len = self.tabs.len() as isize;
        let next = (self.active_tab as isize + delta).rem_euclid(len) as usize;
        if next == self.active_tab {
            return;
        }
        self.record_nav_point(cx);
        self.activate_tab(next, window, cx);
    }

    fn apply_nav_point(&mut self, point: NavPoint, window: &mut Window, cx: &mut Context<Self>) {
        let Some(idx) = self.tabs.iter().position(|t| t.id == point.tab_id) else {
            return;
        };
        if idx != self.active_tab {
            self.activate_tab(idx, window, cx);
        }
        if let Some(tab) = self.tabs.get(idx) {
            if let TabBody::Text(ed) = &tab.body {
                ed.update(cx, |ed, cx| {
                    ed.restore_position(point.cursor_char, point.scroll_line, cx);
                });
            }
        }
        self.focus_active_editor(window, cx);
        cx.notify();
    }

    fn nav_back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(current) = self.current_nav_point(cx) else {
            return;
        };
        let Some(target) = self.nav_history.go_back(current) else {
            return;
        };
        self.apply_nav_point(target, window, cx);
    }

    fn nav_forward(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(current) = self.current_nav_point(cx) else {
            return;
        };
        let Some(target) = self.nav_history.go_forward(current) else {
            return;
        };
        self.apply_nav_point(target, window, cx);
    }

    fn start_autosave_loop(&self, cx: &mut Context<Self>) {
        let interval = Duration::from_secs(self.config.auto_save_secs.max(3));
        cx.spawn(async move |this, cx| loop {
            cx.background_executor().timer(interval).await;
            let ok = this.update(cx, |app, cx| {
                app.autosave_all_drafts_async(cx);
                app.check_external_modifications_async(cx);
            });
            if ok.is_err() {
                break;
            }
        })
        .detach();
    }

    fn check_external_modifications_async(&self, cx: &mut Context<Self>) {
        let tracked: Vec<(String, PathBuf, Option<SystemTime>)> = self
            .tabs
            .iter()
            .filter_map(|t| {
                if t.externally_modified {
                    return None;
                }
                // PDF 编辑会由查看器自身写回文件，避免把自身修改误判为外部修改。
                if matches!(&t.body, TabBody::Pdf(_)) {
                    return None;
                }
                let p = t.path.clone()?;
                Some((t.id.clone(), p, t.last_modified))
            })
            .collect();
        if tracked.is_empty() {
            return;
        }
        cx.spawn(async move |this, cx| {
            let changed_ids: Vec<String> = cx
                .background_executor()
                .spawn(async move {
                    let mut out = Vec::new();
                    for (id, path, recorded) in tracked {
                        if let Ok(meta) = std::fs::metadata(&path) {
                            if let Ok(mtime) = meta.modified() {
                                if let Some(prev) = recorded {
                                    if mtime > prev {
                                        out.push(id);
                                    }
                                }
                            }
                        }
                    }
                    out
                })
                .await;

            if changed_ids.is_empty() {
                return;
            }
            let _ = this.update(cx, |app, cx| {
                for id in changed_ids {
                    if let Some(tab) = app.tabs.iter_mut().find(|t| t.id == id) {
                        tab.externally_modified = true;
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn start_single_instance_pump(
        &self,
        rx: mpsc::Receiver<Vec<PathBuf>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        cx.spawn_in(window, async move |this, cx| loop {
            cx.background_executor()
                .timer(Duration::from_millis(80))
                .await;
            let mut batch = Vec::new();
            let mut disconnected = false;
            loop {
                match rx.try_recv() {
                    Ok(paths) => batch.extend(paths),
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        disconnected = true;
                        break;
                    }
                }
            }
            if !batch.is_empty() {
                let res = this.update_in(cx, |app, window, cx| {
                    window.activate_window();
                    cx.activate(true);
                    for p in batch {
                        app.open_path(p, None, window, cx);
                    }
                    cx.notify();
                });
                if res.is_err() {
                    break;
                }
            }
            if disconnected {
                break;
            }
        })
        .detach();
    }

    fn start_preview_ipc_pump(
        &self,
        rx: mpsc::Receiver<PreviewIpcEvent>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        cx.spawn_in(window, async move |this, cx| loop {
            cx.background_executor()
                .timer(Duration::from_millis(50))
                .await;
            let mut batch = Vec::new();
            let mut disconnected = false;
            loop {
                match rx.try_recv() {
                    Ok(ev) => batch.push(ev),
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        disconnected = true;
                        break;
                    }
                }
            }
            if batch.is_empty() {
                if disconnected {
                    break;
                }
                continue;
            }
            let res = this.update_in(cx, |app, window, cx| {
                for ev in batch {
                    match ev {
                        PreviewIpcEvent::ContentChanged { tab_id, content } => {
                            let mut changed = false;
                            if let Some(tab) = app.tabs.iter().find(|t| t.id == tab_id) {
                                if let TabBody::Text(ed) = &tab.body {
                                    ed.update(cx, |ed, cx| {
                                        if ed.doc.replace_full_text(&content) {
                                            changed = true;
                                            cx.notify();
                                        }
                                    });
                                }
                            }
                            if changed {
                                // 若当前处于富文本模式，同步刷新 key 避免反向重载 WebView 导致光标丢失
                                if let Some(active) = app.tabs.get(app.active_tab) {
                                    if active.id == tab_id
                                        && active.view_mode == SplitViewMode::RichText
                                    {
                                        app.last_rendered_preview_key =
                                            app.current_preview_key(cx);
                                    }
                                }
                                app.update_window_title(window, cx);
                                cx.notify();
                            }
                        }
                        PreviewIpcEvent::SaveRequested { tab_id } => {
                            if let Some(active) = app.tabs.get(app.active_tab) {
                                if active.id == tab_id {
                                    app.save_active_tab(false, window, cx);
                                }
                            }
                        }
                        PreviewIpcEvent::PasteImage {
                            tab_id,
                            mime,
                            base64_data,
                        } => {
                            app.handle_rich_paste_image(tab_id, mime, base64_data, window, cx);
                        }
                    }
                }
            });
            if res.is_err() {
                break;
            }
        })
        .detach();
    }

    fn handle_rich_paste_image(
        &mut self,
        tab_id: String,
        mime: String,
        base64_data: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let target_dir = self
            .tabs
            .iter()
            .find(|t| t.id == tab_id)
            .and_then(|t| t.path.as_deref())
            .and_then(|p| p.parent())
            .map(Path::to_path_buf);

        let ext = match mime.as_str() {
            "image/jpeg" | "image/jpg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            _ => "png",
        }
        .to_string();

        cx.spawn_in(window, async move |this, cx| {
            let img_src = cx
                .background_executor()
                .spawn(async move {
                    if let (Some(parent), Some(bytes)) = (target_dir, decode_base64(&base64_data))
                    {
                        let assets_dir = parent.join("assets");
                        if std::fs::create_dir_all(&assets_dir).is_ok() {
                            let filename = format!("img_{}.{}", unix_now_secs(), ext);
                            let full_path = assets_dir.join(&filename);
                            if std::fs::write(&full_path, &bytes).is_ok() {
                                return format!("assets/{filename}");
                            }
                        }
                    }
                    format!("data:{mime};base64,{base64_data}")
                })
                .await;

            let _ = this.update(cx, |app, _cx| {
                if let Some(active) = app.tabs.get(app.active_tab) {
                    if active.id == tab_id && active.view_mode == SplitViewMode::RichText {
                        if let Some(host) = &app.preview_host {
                            if let Ok(json_src) = serde_json::to_string(&img_src) {
                                host.eval_js(&format!("window.__stxtInsertImage({json_src});"));
                            }
                        }
                    }
                }
            });
        })
        .detach();
    }

    fn refresh_theme(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.palette = ThemePalette::for_mode(self.config.theme_mode, window.appearance());
        let font = SharedString::from(self.config.font_family.clone());
        let font_size = self.config.font_size;
        let palette = self.palette;
        for tab in &self.tabs {
            match &tab.body {
                TabBody::Text(ed) => {
                    ed.update(cx, |ed, cx| {
                        ed.set_appearance(font.clone(), font_size, palette);
                        cx.notify();
                    });
                }
                TabBody::Image(iv) => {
                    iv.update(cx, |iv, cx| {
                        iv.set_palette(palette);
                        cx.notify();
                    });
                }
                TabBody::Pdf(pv) => {
                    pv.update(cx, |pv, cx| {
                        pv.set_palette(palette);
                        cx.notify();
                    });
                }
            }
        }
        // 明暗或字体切换后立即联动刷新预览区背景与排版
        self.last_rendered_preview_key = None;
        self.schedule_preview_refresh(0, window, cx);
        cx.notify();
    }

    fn set_theme_mode(&mut self, mode: ThemeMode, window: &mut Window, cx: &mut Context<Self>) {
        self.config.theme_mode = mode;
        enqueue_save_config(self.config.clone());
        self.refresh_theme(window, cx);
        self.status_notice = Some(format!("主题已切换：{}", mode.label()));
        cx.notify();
    }

    fn cycle_theme(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let next = self.config.theme_mode.next();
        self.set_theme_mode(next, window, cx);
    }

    fn set_font_family(&mut self, family: String, window: &mut Window, cx: &mut Context<Self>) {
        self.config.font_family = family.clone();
        enqueue_save_config(self.config.clone());
        self.refresh_theme(window, cx);
        self.status_notice = Some(format!("界面与编辑字体已切换为：{family}"));
        cx.notify();
    }

    fn import_custom_font_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("选择要导入的字体文件 (.ttf / .otf / .ttc)".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            let Some(paths) = receiver.await.ok().and_then(|r| r.ok()).flatten() else {
                return;
            };
            let Some(font_path) = paths.into_iter().next() else {
                return;
            };
            let bytes = match cx
                .background_executor()
                .spawn({
                    let p = font_path.clone();
                    async move { std::fs::read(&p) }
                })
                .await
            {
                Ok(b) => b,
                Err(e) => {
                    let _ = this.update(cx, |app, cx| {
                        app.status_notice = Some(format!("读取字体文件失败：{e}"));
                        cx.notify();
                    });
                    return;
                }
            };

            let _ = this.update_in(cx, |app, window, cx| {
                let before: HashSet<String> =
                    cx.text_system().all_font_names().into_iter().collect();
                if let Err(e) = cx.text_system().add_fonts(vec![Cow::Owned(bytes)]) {
                    app.status_notice = Some(format!("加载字体失败：{e}"));
                    cx.notify();
                    return;
                }
                let after = cx.text_system().all_font_names();
                let added_family = after.into_iter().find(|name| !before.contains(name));

                if !app.config.custom_font_paths.contains(&font_path) {
                    app.config.custom_font_paths.push(font_path.clone());
                }
                if let Some(fam) = added_family {
                    app.set_font_family(fam, window, cx);
                } else {
                    enqueue_save_config(app.config.clone());
                    app.status_notice = Some(format!(
                        "已导入字体文件：{}",
                        font_path.file_name().unwrap_or_default().to_string_lossy()
                    ));
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn adjust_font_size(&mut self, delta: Option<f32>, window: &mut Window, cx: &mut Context<Self>) {
        self.config.font_size = match delta {
            Some(d) => (self.config.font_size + d).clamp(10.0, 36.0),
            None => 15.0,
        };
        enqueue_save_config(self.config.clone());
        self.refresh_theme(window, cx);
    }

    pub fn update_window_title(&self, window: &mut Window, cx: &App) {
        if let Some(tab) = self.tabs.get(self.active_tab) {
            window.set_window_title(&format!("{} — Stxt", tab.display_title(cx)));
        } else {
            window.set_window_title("Stxt");
        }
    }

    pub fn focus_active_editor(&self, window: &mut Window, cx: &App) {
        if let Some(tab) = self.tabs.get(self.active_tab) {
            if let TabBody::Text(ed) = &tab.body {
                if !matches!(
                    tab.view_mode,
                    SplitViewMode::PreviewOnly | SplitViewMode::RichText
                ) {
                    if let Some(host) = &self.preview_host {
                        host.restore_parent_focus();
                    }
                    window.focus(&ed.read(cx).focus_handle);
                    return;
                }
            }
        }
        if let Some(host) = &self.preview_host {
            if !self.active_wants_preview() {
                host.restore_parent_focus();
            }
        }
        window.focus(&self.focus_handle);
    }

    fn active_wants_preview(&self) -> bool {
        if self.show_file_menu
            || self.show_edit_menu
            || self.show_encoding_menu
            || self.show_settings_menu
            || self.show_find_bar
            || self.show_goto_line
            || self.pending_close_tab_idx.is_some()
            || self.editor_context_menu_pos.is_some()
            || self.tab_context_menu.is_some()
        {
            return false;
        }
        self.tabs
            .get(self.active_tab)
            .map(|t| t.should_show_preview())
            .unwrap_or(false)
    }

    pub fn sync_preview_slot(
        &mut self,
        slot_bounds: Option<Bounds<Pixels>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let should_show = self.active_wants_preview();
        match (should_show, slot_bounds) {
            (true, Some(bounds))
                if f32::from(bounds.size.width) >= 16.0 && f32::from(bounds.size.height) >= 16.0 =>
            {
                let mut just_created = false;
                if self.preview_host.is_none() {
                    match PreviewHost::new(window, bounds, self.preview_ipc_tx.clone()) {
                        Ok(host) => {
                            self.preview_host = Some(host);
                            just_created = true;
                        }
                        Err(e) => {
                            self.status_notice = Some(format!("WebView2 初始化失败：{e}"));
                            return;
                        }
                    }
                }
                if let Some(host) = &mut self.preview_host {
                    host.set_bounds(bounds);
                    host.set_visible(true);
                }
                if just_created || self.needs_preview_update(cx) {
                    self.schedule_preview_refresh(0, window, cx);
                }
            }
            _ => {
                if let Some(host) = &mut self.preview_host {
                    host.set_visible(false);
                }
            }
        }
    }

    fn current_preview_key(&self, cx: &App) -> Option<(String, u64, bool, String, SplitViewMode)> {
        let tab = self.tabs.get(self.active_tab)?;
        if !tab.should_show_preview() {
            return None;
        }
        let rev = match &tab.body {
            TabBody::Text(ed) => ed.read(cx).doc.revision,
            _ => return None,
        };
        Some((
            tab.id.clone(),
            rev,
            self.palette.is_dark,
            self.config.font_family.clone(),
            tab.view_mode,
        ))
    }

    fn needs_preview_update(&self, cx: &App) -> bool {
        let cur = self.current_preview_key(cx);
        cur.is_some() && cur != self.last_rendered_preview_key
    }

    fn schedule_preview_refresh(
        &mut self,
        debounce_ms: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.active_wants_preview() {
            return;
        }
        self.preview_debounce_gen = self.preview_debounce_gen.wrapping_add(1);
        let gen = self.preview_debounce_gen;

        cx.spawn_in(window, async move |this, cx| {
            if debounce_ms > 0 {
                cx.background_executor()
                    .timer(Duration::from_millis(debounce_ms))
                    .await;
            }

            let payload = this.update(cx, |app, cx| {
                if app.preview_debounce_gen != gen || !app.active_wants_preview() {
                    return None;
                }
                let key = app.current_preview_key(cx)?;
                if app.last_rendered_preview_key.as_ref() == Some(&key) {
                    return None;
                }
                let tab = app.tabs.get(app.active_tab)?;
                let TabBody::Text(ed) = &tab.body else {
                    return None;
                };
                Some((
                    key,
                    tab.id.clone(),
                    tab.kind,
                    tab.view_mode,
                    ed.read(cx).doc.full_text(),
                    tab.path.clone(),
                    app.palette.is_dark,
                    app.config.font_family.clone(),
                ))
            });

            let Ok(Some((key, tab_id, kind, view_mode, text, path, is_dark, font))) = payload
            else {
                return;
            };

            let rendered_payload = if view_mode == SplitViewMode::RichText {
                let base_dir = path
                    .as_deref()
                    .and_then(|p| p.parent())
                    .map(Path::to_path_buf);
                let rich_html = cx
                    .background_executor()
                    .spawn(async move {
                        match kind {
                            FileKind::Markdown => {
                                let body = render_markdown_body(&text);
                                build_rich_editor_html(
                                    &tab_id,
                                    &body,
                                    is_dark,
                                    &font,
                                    RichEditMode::Markdown,
                                    base_dir.as_deref(),
                                )
                            }
                            FileKind::Html => {
                                let body = extract_html_body(&text);
                                build_rich_editor_html(
                                    &tab_id,
                                    body,
                                    is_dark,
                                    &font,
                                    RichEditMode::Html,
                                    base_dir.as_deref(),
                                )
                            }
                            _ => String::new(),
                        }
                    })
                    .await;
                if rich_html.is_empty() {
                    return;
                }
                (false, rich_html)
            } else {
                match kind {
                    FileKind::Markdown => {
                        let base_dir = path
                            .as_deref()
                            .and_then(|p| p.parent())
                            .map(Path::to_path_buf);
                        let html = cx
                            .background_executor()
                            .spawn(async move {
                                render_markdown_to_html(&text, is_dark, &font, base_dir.as_deref())
                            })
                            .await;
                        (true, html)
                    }
                    FileKind::Html => (false, text),
                    FileKind::Csv => {
                        let is_tsv = path
                            .as_deref()
                            .and_then(|p| p.extension())
                            .and_then(|e| e.to_str())
                            .map(|e| e.eq_ignore_ascii_case("tsv"))
                            .unwrap_or(false);
                        let html = cx
                            .background_executor()
                            .spawn(async move { render_csv_to_html(&text, is_tsv, is_dark, &font) })
                            .await;
                        (true, html)
                    }
                    _ => return,
                }
            };

            let _ = this.update(cx, |app, _cx| {
                if app.preview_debounce_gen != gen {
                    return;
                }
                if let Some(host) = &app.preview_host {
                    let (use_direct_html, html_or_raw) = rendered_payload;
                    if use_direct_html {
                        host.load_html(&html_or_raw);
                    } else {
                        host.load_local_html(&html_or_raw, path.as_deref());
                    }
                    if view_mode == SplitViewMode::Split {
                        host.restore_parent_focus();
                        app.sync_split_preview_scroll(_cx);
                    }
                    app.last_rendered_preview_key = Some(key);
                }
            });
        })
        .detach();
    }

    fn sync_split_preview_scroll(&self, cx: &App) {
        let Some(tab) = self.tabs.get(self.active_tab) else {
            return;
        };
        if tab.view_mode != SplitViewMode::Split || !tab.kind.supports_live_preview() {
            return;
        }
        let TabBody::Text(ed) = &tab.body else {
            return;
        };
        let doc = &ed.read(cx).doc;
        let (ln, _) = doc.cursor_line_col();
        let total = doc.len_lines().max(1);
        let ratio = if total <= 1 {
            0.0
        } else {
            ((ln.saturating_sub(1)) as f32 / (total - 1) as f32).clamp(0.0, 1.0)
        };
        if let Some(host) = &self.preview_host {
            host.eval_js(&format!(
                "window.scrollTo({{top: Math.max(0, (document.documentElement.scrollHeight - window.innerHeight) * {ratio:.4}), behavior: 'auto'}});"
            ));
        }
    }

    fn set_active_view_mode(
        &mut self,
        mode: SplitViewMode,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(tab) = self.tabs.get_mut(self.active_tab) {
            tab.view_mode = mode;
        }
        if mode == SplitViewMode::EditOnly {
            if let Some(host) = &mut self.preview_host {
                host.set_visible(false);
            }
            self.focus_active_editor(window, cx);
        } else {
            self.last_rendered_preview_key = None;
            self.schedule_preview_refresh(0, window, cx);
        }
        self.persist_session_async(window, cx);
        cx.notify();
    }

    fn create_text_tab(
        &mut self,
        id: String,
        path: Option<PathBuf>,
        doc: TextDocument,
        scroll_line: usize,
        view_mode: SplitViewMode,
        split_ratio: f32,
        recovered: bool,
        cx: &mut Context<Self>,
    ) -> TabItem {
        let title = path
            .as_ref()
            .and_then(|p| p.file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "未命名.txt".to_string());
        let kind = path
            .as_deref()
            .map(FileKind::from_path)
            .unwrap_or(FileKind::PlainText);
        let mojibake_suggestion = path
            .as_ref()
            .and_then(|p| p.file_name())
            .and_then(|n| fix_mojibake_filename(&n.to_string_lossy()));

        let font = SharedString::from(self.config.font_family.clone());
        let font_size = self.config.font_size;
        let palette = self.palette;

        let editor = cx.new(|cx| {
            let mut view = EditorView::new(doc, font, font_size, palette, cx);
            view.scroll_line = scroll_line;
            view
        });
        let sub = cx.subscribe(&editor, |this, _ed, ev: &EditorEvent, cx| match ev {
            EditorEvent::ContentChanged => {
                this.status_notice = None;
                if this.active_wants_preview() {
                    this.preview_debounce_gen = this.preview_debounce_gen.wrapping_add(1);
                    let gen = this.preview_debounce_gen;
                    cx.spawn(async move |weak, cx| {
                        cx.background_executor()
                            .timer(Duration::from_millis(300))
                            .await;
                        let payload = weak.update(cx, |app, cx| {
                            if app.preview_debounce_gen != gen || !app.active_wants_preview() {
                                return None;
                            }
                            let key = app.current_preview_key(cx)?;
                            if app.last_rendered_preview_key.as_ref() == Some(&key) {
                                return None;
                            }
                            let tab = app.tabs.get(app.active_tab)?;
                            let TabBody::Text(ed) = &tab.body else {
                                return None;
                            };
                            Some((
                                key,
                                tab.kind,
                                ed.read(cx).doc.full_text(),
                                tab.path.clone(),
                                app.palette.is_dark,
                                app.config.font_family.clone(),
                            ))
                        });
                        let Ok(Some((key, kind, text, path, is_dark, font))) = payload else {
                            return;
                        };
                        let rendered_payload = match kind {
                            FileKind::Markdown => {
                                let base_dir = path
                                    .as_deref()
                                    .and_then(|p| p.parent())
                                    .map(Path::to_path_buf);
                                let html = cx
                                    .background_executor()
                                    .spawn(async move {
                                        render_markdown_to_html(
                                            &text,
                                            is_dark,
                                            &font,
                                            base_dir.as_deref(),
                                        )
                                    })
                                    .await;
                                (true, html)
                            }
                            FileKind::Html => (false, text),
                            _ => return,
                        };
                        let _ = weak.update(cx, |app, _| {
                            if app.preview_debounce_gen != gen {
                                return;
                            }
                            if let Some(host) = &app.preview_host {
                                let (is_md, html_or_raw) = rendered_payload;
                                if is_md {
                                    host.load_html(&html_or_raw);
                                } else {
                                    host.load_local_html(&html_or_raw, path.as_deref());
                                }
                                app.last_rendered_preview_key = Some(key);
                            }
                        });
                    })
                    .detach();
                }
                cx.notify();
            }
            EditorEvent::CursorChanged => {
                if let Some(host) = &this.preview_host {
                    host.restore_parent_focus();
                }
                this.sync_split_preview_scroll(cx);
                cx.notify();
            }
            EditorEvent::ContextMenu(pos) => {
                this.tab_context_menu = None;
                this.show_encoding_menu = false;
                this.show_settings_menu = false;
                this.editor_context_menu_pos = Some(*pos);
                if let Some(host) = &mut this.preview_host {
                    host.set_visible(false);
                }
                cx.notify();
            }
        });

        let last_modified = path
            .as_deref()
            .and_then(|p| std::fs::metadata(p).ok())
            .and_then(|m| m.modified().ok());

        TabItem {
            id,
            path,
            title,
            kind,
            body: TabBody::Text(editor),
            view_mode,
            split_ratio: split_ratio.clamp(0.2, 0.8),
            mojibake_suggestion,
            recovered_from_draft: recovered,
            last_modified,
            externally_modified: false,
            last_autosaved_revision: 0,
            _sub: Some(sub),
        }
    }

    fn create_image_tab(
        &mut self,
        id: String,
        path: PathBuf,
        rotation: u16,
        zoom: f32,
        cx: &mut Context<Self>,
    ) -> TabItem {
        let title = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "图片".to_string());
        let mojibake_suggestion = path
            .file_name()
            .and_then(|n| fix_mojibake_filename(&n.to_string_lossy()));
        let last_modified = std::fs::metadata(&path).ok().and_then(|m| m.modified().ok());
        let palette = self.palette;
        let viewer = cx.new(|cx| ImageViewer::new(path.clone(), rotation, zoom, palette, cx));
        TabItem {
            id,
            path: Some(path),
            title,
            kind: FileKind::Image,
            body: TabBody::Image(viewer),
            view_mode: SplitViewMode::PreviewOnly,
            split_ratio: 0.5,
            mojibake_suggestion,
            recovered_from_draft: false,
            last_modified,
            externally_modified: false,
            last_autosaved_revision: 0,
            _sub: None,
        }
    }

    fn create_pdf_tab(
        &mut self,
        id: String,
        path: PathBuf,
        initial_page: usize,
        zoom: f32,
        cx: &mut Context<Self>,
    ) -> TabItem {
        let title = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "文档.pdf".to_string());
        let mojibake_suggestion = path
            .file_name()
            .and_then(|n| fix_mojibake_filename(&n.to_string_lossy()));
        let last_modified = std::fs::metadata(&path).ok().and_then(|m| m.modified().ok());
        let palette = self.palette;
        let viewer = cx.new(|cx| PdfViewer::new(path.clone(), initial_page, zoom, palette, cx));
        TabItem {
            id,
            path: Some(path),
            title,
            kind: FileKind::Pdf,
            body: TabBody::Pdf(viewer),
            view_mode: SplitViewMode::PreviewOnly,
            split_ratio: 0.5,
            mojibake_suggestion,
            recovered_from_draft: false,
            last_modified,
            externally_modified: false,
            last_autosaved_revision: 0,
            _sub: None,
        }
    }

    pub fn new_untitled_tab(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.record_nav_point(cx);
        let id = self.alloc_tab_id();
        let tab = self.create_text_tab(
            id,
            None,
            TextDocument::new_empty(),
            0,
            SplitViewMode::EditOnly,
            0.5,
            false,
            cx,
        );
        self.tabs.push(tab);
        self.active_tab = self.tabs.len() - 1;
        if let Some(host) = &mut self.preview_host {
            host.set_visible(false);
        }
        self.focus_active_editor(window, cx);
        self.update_window_title(window, cx);
        cx.notify();
    }

    fn restore_tab_from_session(&mut self, sess: &TabSession, cx: &mut Context<Self>) {
        let draft = load_draft_snapshot(&sess.id, sess.path.as_deref());

        if let Some(path) = &sess.path {
            if !path.exists() && draft.is_none() {
                return;
            }
            let kind = FileKind::from_path(path);
            match kind {
                FileKind::OfficeUnsupported => return,
                FileKind::Image => {
                    let tab = self.create_image_tab(
                        sess.id.clone(),
                        path.clone(),
                        sess.image_rotation,
                        sess.zoom,
                        cx,
                    );
                    self.tabs.push(tab);
                    return;
                }
                FileKind::Pdf => {
                    let tab = self.create_pdf_tab(
                        sess.id.clone(),
                        path.clone(),
                        sess.pdf_page,
                        sess.zoom,
                        cx,
                    );
                    self.tabs.push(tab);
                    return;
                }
                _ => {}
            }

            let (mut doc, recovered) = if let Some(d) = draft {
                let disk_mtime = std::fs::metadata(path)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                if d.updated_at_unix_secs >= disk_mtime {
                    let mut doc = TextDocument::from_text(&d.text, d.encoding, d.line_ending, true);
                    doc.set_cursor(d.cursor_char, false);
                    (doc, true)
                } else {
                    match std::fs::read(path) {
                        Ok(bytes) => {
                            let mut doc = TextDocument::from_bytes(&bytes, sess.encoding);
                            doc.set_cursor(sess.cursor_char, false);
                            (doc, false)
                        }
                        Err(_) => return,
                    }
                }
            } else {
                match std::fs::read(path) {
                    Ok(bytes) => {
                        let mut doc = TextDocument::from_bytes(&bytes, sess.encoding);
                        doc.set_cursor(sess.cursor_char, false);
                        (doc, false)
                    }
                    Err(_) => return,
                }
            };
            if !recovered {
                doc.set_cursor(sess.cursor_char, false);
            }
            let tab = self.create_text_tab(
                sess.id.clone(),
                Some(path.clone()),
                doc,
                sess.scroll_line,
                sess.view_mode,
                sess.split_ratio,
                recovered,
                cx,
            );
            self.tabs.push(tab);
        } else if let Some(d) = draft {
            let mut doc = TextDocument::from_text(&d.text, d.encoding, d.line_ending, true);
            doc.set_cursor(d.cursor_char, false);
            let tab = self.create_text_tab(
                sess.id.clone(),
                None,
                doc,
                sess.scroll_line,
                sess.view_mode,
                sess.split_ratio,
                true,
                cx,
            );
            self.tabs.push(tab);
        }
    }

    /// 启动时通过命令行传入的文件：若已存在则切换；图片/PDF 直接建后台异步标签；小文本立即载入确保首帧直达目标文件
    fn open_cli_path_on_startup(
        &mut self,
        path: PathBuf,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let kind = FileKind::from_path(&path);
        if kind == FileKind::OfficeUnsupported {
            self.status_notice = Some(format!(
                "Office 文档（{}）交由 WPS 处理，Stxt不接管",
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
            return;
        }
        if let Some(idx) = self
            .tabs
            .iter()
            .position(|t| t.path.as_deref() == Some(path.as_path()))
        {
            self.active_tab = idx;
            return;
        }
        match kind {
            FileKind::Image => {
                let id = self.alloc_tab_id();
                let tab = self.create_image_tab(id, path, 0, 1.0, cx);
                self.tabs.push(tab);
                self.active_tab = self.tabs.len() - 1;
            }
            FileKind::Pdf => {
                let id = self.alloc_tab_id();
                let tab = self.create_pdf_tab(id, path, 0, 1.0, cx);
                self.tabs.push(tab);
                self.active_tab = self.tabs.len() - 1;
            }
            _ => {
                let meta_len = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(u64::MAX);
                if meta_len <= 2 * 1024 * 1024 {
                    if let Ok(bytes) = std::fs::read(&path) {
                        let id = self.alloc_tab_id();
                        let doc = TextDocument::from_bytes(&bytes, None);
                        let view_mode = if kind.supports_live_preview() {
                            SplitViewMode::Split
                        } else {
                            SplitViewMode::EditOnly
                        };
                        let tab =
                            self.create_text_tab(id, Some(path), doc, 0, view_mode, 0.5, false, cx);
                        self.tabs.push(tab);
                        self.active_tab = self.tabs.len() - 1;
                        return;
                    }
                }
                self.open_path(path, None, window, cx);
            }
        }
    }

    pub fn open_path(
        &mut self,
        path: PathBuf,
        forced_encoding: Option<TextEncoding>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let kind = FileKind::from_path(&path);
        if kind == FileKind::OfficeUnsupported {
            self.status_notice = Some(format!(
                "Office 文档（{}）交由 WPS 处理，Stxt不接管",
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
            cx.notify();
            return;
        }
        self.record_recent_file(&path);

        if forced_encoding.is_none() {
            if let Some(existing_idx) = self
                .tabs
                .iter()
                .position(|t| t.path.as_deref() == Some(path.as_path()))
            {
                if existing_idx != self.active_tab {
                    self.record_nav_point(cx);
                }
                self.active_tab = existing_idx;
                self.last_rendered_preview_key = None;
                self.focus_active_editor(window, cx);
                self.update_window_title(window, cx);
                self.schedule_preview_refresh(0, window, cx);
                cx.notify();
                return;
            }
        }

        // 即将打开/替换标签，先记录当前编辑位置（空白未命名标签会被忽略）。
        self.record_nav_point(cx);

        if kind == FileKind::Image {
            let id = self.alloc_tab_id();
            let tab = self.create_image_tab(id, path, 0, 1.0, cx);
            self.push_or_replace_empty_tab(tab, window, cx);
            return;
        }

        if kind == FileKind::Pdf {
            let id = self.alloc_tab_id();
            let tab = self.create_pdf_tab(id, path, 0, 1.0, cx);
            self.push_or_replace_empty_tab(tab, window, cx);
            return;
        }

        let id = self.alloc_tab_id();
        let path_clone = path.clone();
        cx.spawn_in(window, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    let bytes = std::fs::read(&path_clone)?;
                    let draft = if forced_encoding.is_none() {
                        load_draft_snapshot("", Some(&path_clone))
                    } else {
                        None
                    };
                    let disk_mtime = std::fs::metadata(&path_clone)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    let (doc, recovered) = match draft {
                        Some(d) if d.updated_at_unix_secs >= disk_mtime => {
                            let mut doc =
                                TextDocument::from_text(&d.text, d.encoding, d.line_ending, true);
                            doc.set_cursor(d.cursor_char, false);
                            (doc, true)
                        }
                        _ => (TextDocument::from_bytes(&bytes, forced_encoding), false),
                    };
                    anyhow::Ok((doc, recovered))
                })
                .await;

            let _ = this.update_in(cx, |app, window, cx| match result {
                Ok((doc, recovered)) => {
                    let view_mode = if kind.supports_live_preview() {
                        SplitViewMode::Split
                    } else {
                        SplitViewMode::EditOnly
                    };
                    let tab = app.create_text_tab(
                        id,
                        Some(path.clone()),
                        doc,
                        0,
                        view_mode,
                        0.5,
                        recovered,
                        cx,
                    );
                    if recovered {
                        app.status_notice = Some("已自动恢复上次未保存的崩溃草稿".to_string());
                    }
                    app.push_or_replace_empty_tab(tab, window, cx);
                }
                Err(e) => {
                    app.status_notice = Some(format!("打开失败：{e}"));
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn push_or_replace_empty_tab(
        &mut self,
        tab: TabItem,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let replace_empty = self.tabs.len() == 1
            && self.tabs[0].path.is_none()
            && matches!(&self.tabs[0].body, TabBody::Text(ed) if !ed.read(cx).doc.dirty && ed.read(cx).doc.len_chars() == 0);
        if replace_empty {
            self.tabs[0] = tab;
            self.active_tab = 0;
        } else {
            self.tabs.push(tab);
            self.active_tab = self.tabs.len() - 1;
        }
        self.last_rendered_preview_key = None;
        if !self.active_wants_preview() {
            if let Some(host) = &mut self.preview_host {
                host.set_visible(false);
            }
        }
        self.focus_active_editor(window, cx);
        self.update_window_title(window, cx);
        self.schedule_preview_refresh(0, window, cx);
        self.persist_session_async(window, cx);
        cx.notify();
    }

    fn reopen_active_with_encoding(
        &mut self,
        encoding: TextEncoding,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.show_encoding_menu = false;
        let Some(tab) = self.tabs.get(self.active_tab) else {
            return;
        };
        let Some(path) = tab.path.clone() else {
            if let TabBody::Text(ed) = &tab.body {
                ed.update(cx, |ed, cx| {
                    ed.doc.encoding = encoding;
                    cx.notify();
                });
            }
            self.status_notice = Some(format!("已将当前未命名文件编码设为 {}", encoding.label()));
            cx.notify();
            return;
        };

        let tab_id = tab.id.clone();
        cx.spawn_in(window, async move |this, cx| {
            let res = cx
                .background_executor()
                .spawn(async move {
                    let bytes = std::fs::read(&path)?;
                    let mtime = std::fs::metadata(&path).ok().and_then(|m| m.modified().ok());
                    anyhow::Ok((TextDocument::from_bytes(&bytes, Some(encoding)), mtime))
                })
                .await;

            let _ = this.update_in(cx, |app, window, cx| match res {
                Ok((new_doc, mtime)) => {
                    if let Some(tab) = app.tabs.iter_mut().find(|t| t.id == tab_id) {
                        let rev = new_doc.revision;
                        if let TabBody::Text(ed) = &tab.body {
                            ed.update(cx, |ed, cx| {
                                ed.doc = new_doc;
                                ed.scroll_line = 0;
                                cx.notify();
                            });
                        }
                        tab.externally_modified = false;
                        tab.recovered_from_draft = false;
                        tab.last_modified = mtime;
                        tab.last_autosaved_revision = rev;
                        app.status_notice =
                            Some(format!("已重新以 {} 编码打开", encoding.label()));
                        app.last_rendered_preview_key = None;
                        app.schedule_preview_refresh(0, window, cx);
                        app.update_window_title(window, cx);
                    }
                    cx.notify();
                }
                Err(e) => {
                    app.status_notice = Some(format!("重新编码打开失败：{e}"));
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn apply_mojibake_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.tabs.get_mut(self.active_tab) else {
            return;
        };
        let (Some(old_path), Some(new_name)) = (tab.path.clone(), tab.mojibake_suggestion.clone())
        else {
            return;
        };
        let new_path = old_path.with_file_name(&new_name);
        if new_path.exists() {
            self.status_notice = Some(format!("重命名跳过：目标文件已存在 ({new_name})"));
            cx.notify();
            return;
        }
        match std::fs::rename(&old_path, &new_path) {
            Ok(()) => {
                tab.path = Some(new_path);
                tab.title = new_name.clone();
                tab.mojibake_suggestion = None;
                self.status_notice = Some(format!("文件名乱码已修复为：{new_name}"));
                self.update_window_title(window, cx);
                self.persist_session_async(window, cx);
                cx.notify();
            }
            Err(e) => {
                self.status_notice = Some(format!("重命名失败：{e}"));
                cx.notify();
            }
        }
    }

    fn save_active_tab(&mut self, save_as: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.tabs.get(self.active_tab) else {
            return;
        };
        let TabBody::Text(editor) = &tab.body else {
            return;
        };

        let existing_path = if save_as { None } else { tab.path.clone() };
        let old_path = tab.path.clone();
        let tab_id = tab.id.clone();
        let editor = editor.clone();

        if let Some(path) = existing_path {
            let doc_ref = &editor.read(cx).doc;
            let text = doc_ref.full_text();
            let enc = doc_ref.encoding;
            let eol = doc_ref.line_ending;
            let saved_revision = doc_ref.revision;
            cx.spawn_in(window, async move |this, cx| {
                let res = cx
                    .background_executor()
                    .spawn(async move {
                        let mut doc = TextDocument::from_text(&text, enc, eol, true);
                        doc.save_to_path(&path)?;
                        anyhow::Ok(path)
                    })
                    .await;
                let _ = this.update_in(cx, |app, window, cx| match res {
                    Ok(saved_path) => {
                        let mut still_dirty = false;
                        let mut pending_draft = None;
                        editor.update(cx, |ed, cx| {
                            if ed.doc.revision == saved_revision {
                                ed.doc.dirty = false;
                            } else {
                                still_dirty = true;
                                pending_draft = Some(PendingDraftWrite {
                                    tab_id: tab_id.clone(),
                                    original_path: Some(saved_path.clone()),
                                    rope: ed.doc.rope.clone(),
                                    encoding: ed.doc.encoding,
                                    line_ending: ed.doc.line_ending,
                                    cursor_char: ed.doc.cursor_char,
                                    updated_at_unix_secs: unix_now_secs(),
                                });
                            }
                            cx.notify();
                        });
                        if still_dirty {
                            if let Some(draft) = pending_draft {
                                enqueue_write_drafts(vec![draft]);
                            }
                        } else {
                            enqueue_remove_draft(tab_id.clone(), Some(saved_path.clone()));
                        }
                        if let Some(t) = app.tabs.iter_mut().find(|t| t.id == tab_id) {
                            if !still_dirty {
                                t.recovered_from_draft = false;
                                t.last_autosaved_revision = saved_revision;
                            }
                            t.externally_modified = false;
                            t.last_modified = std::fs::metadata(&saved_path)
                                .ok()
                                .and_then(|m| m.modified().ok());
                        }
                        app.status_notice = Some(format!(
                            "已保存：{}",
                            saved_path.file_name().unwrap_or_default().to_string_lossy()
                        ));
                        app.update_window_title(window, cx);
                        cx.notify();
                    }
                    Err(e) => {
                        app.status_notice = Some(format!("保存失败：{e}"));
                        cx.notify();
                    }
                });
            })
            .detach();
        } else {
            let default_name = tab.title.clone();
            let initial_dir = tab
                .path
                .as_ref()
                .and_then(|p| p.parent().map(Path::to_path_buf))
                .or_else(dirs::desktop_dir)
                .unwrap_or_else(|| PathBuf::from("."));
            let receiver = cx.prompt_for_new_path(&initial_dir, Some(&default_name));
            cx.spawn_in(window, async move |this, cx| {
                let picked = receiver.await.ok().and_then(|r| r.ok()).flatten();
                if let Some(dest) = picked {
                    let snapshot = this.update(cx, |_app, cx| {
                        let doc_ref = &editor.read(cx).doc;
                        (
                            doc_ref.full_text(),
                            doc_ref.encoding,
                            doc_ref.line_ending,
                            doc_ref.revision,
                        )
                    });
                    let Ok((text, enc, eol, saved_revision)) = snapshot else {
                        return;
                    };
                    let dest_clone = dest.clone();
                    let save_res = cx
                        .background_executor()
                        .spawn(async move {
                            let mut doc = TextDocument::from_text(&text, enc, eol, true);
                            doc.save_to_path(&dest_clone)?;
                            anyhow::Ok(())
                        })
                        .await;
                    let _ = this.update_in(cx, |app, window, cx| match save_res {
                        Ok(()) => {
                            let mut still_dirty = false;
                            let mut pending_draft = None;
                            editor.update(cx, |ed, cx| {
                                if ed.doc.revision == saved_revision {
                                    ed.doc.dirty = false;
                                } else {
                                    still_dirty = true;
                                    pending_draft = Some(PendingDraftWrite {
                                        tab_id: tab_id.clone(),
                                        original_path: Some(dest.clone()),
                                        rope: ed.doc.rope.clone(),
                                        encoding: ed.doc.encoding,
                                        line_ending: ed.doc.line_ending,
                                        cursor_char: ed.doc.cursor_char,
                                        updated_at_unix_secs: unix_now_secs(),
                                    });
                                }
                                cx.notify();
                            });
                            // 清理旧路径与未命名草稿，防止另存为后旧草稿变孤儿
                            enqueue_remove_draft(tab_id.clone(), None);
                            if old_path.as_ref() != Some(&dest) {
                                enqueue_remove_draft(tab_id.clone(), old_path.clone());
                            }
                            if still_dirty {
                                if let Some(draft) = pending_draft {
                                    enqueue_write_drafts(vec![draft]);
                                }
                            } else {
                                enqueue_remove_draft(tab_id.clone(), Some(dest.clone()));
                            }
                            let saved_mtime = std::fs::metadata(&dest)
                                .ok()
                                .and_then(|m| m.modified().ok());
                            app.record_recent_file(&dest);
                            if let Some(t) = app.tabs.iter_mut().find(|t| t.id == tab_id) {
                                t.title = dest
                                    .file_name()
                                    .map(|n| n.to_string_lossy().into_owned())
                                    .unwrap_or_else(|| "已保存.txt".to_string());
                                t.kind = FileKind::from_path(&dest);
                                if t.kind.supports_live_preview()
                                    && t.view_mode == SplitViewMode::EditOnly
                                {
                                    t.view_mode = SplitViewMode::Split;
                                }
                                t.path = Some(dest);
                                if !still_dirty {
                                    t.recovered_from_draft = false;
                                    t.last_autosaved_revision = saved_revision;
                                }
                                t.externally_modified = false;
                                t.last_modified = saved_mtime;
                            }
                            app.status_notice = Some("已另存为新文件".to_string());
                            app.update_window_title(window, cx);
                            app.schedule_preview_refresh(0, window, cx);
                            app.persist_session_async(window, cx);
                            cx.notify();
                        }
                        Err(e) => {
                            app.status_notice = Some(format!("另存为失败：{e}"));
                            cx.notify();
                        }
                    });
                }
            })
            .detach();
        }
    }

    fn open_file_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("选择要打开的文件".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            let files = receiver.await.ok().and_then(|r| r.ok()).flatten();
            if let Some(paths) = files {
                let _ = this.update_in(cx, |app, window, cx| {
                    for p in paths {
                        app.open_path(p, None, window, cx);
                    }
                });
            }
        })
        .detach();
    }

    fn close_tab(&mut self, idx: usize, window: &mut Window, cx: &mut Context<Self>) {
        if idx >= self.tabs.len() {
            return;
        }
        let is_dirty = match &self.tabs[idx].body {
            TabBody::Text(ed) => ed.read(cx).doc.dirty,
            _ => false,
        };
        if is_dirty {
            self.active_tab = idx;
            self.pending_close_tab_idx = Some(idx);
            if let Some(host) = &mut self.preview_host {
                host.set_visible(false);
            }
            cx.notify();
            return;
        }
        self.force_close_tab(idx, window, cx);
    }

    fn force_close_tab(&mut self, idx: usize, window: &mut Window, cx: &mut Context<Self>) {
        if idx >= self.tabs.len() {
            return;
        }
        self.pending_close_tab_idx = None;
        let removed = self.tabs.remove(idx);
        let tab_id = removed.id;
        let tab_path = removed.path;
        self.nav_history.remove_tab(&tab_id);
        enqueue_remove_draft(tab_id, tab_path);

        if self.tabs.is_empty() {
            self.new_untitled_tab(window, cx);
        } else {
            if self.active_tab >= self.tabs.len() {
                self.active_tab = self.tabs.len() - 1;
            }
            self.last_rendered_preview_key = None;
            self.focus_active_editor(window, cx);
            self.update_window_title(window, cx);
            self.schedule_preview_refresh(0, window, cx);
            self.persist_session_async(window, cx);
            cx.notify();
        }
    }

    pub fn autosave_all_drafts_async(&mut self, cx: &App) {
        let mut drafts = Vec::new();
        let now = unix_now_secs();
        for tab in &mut self.tabs {
            if let TabBody::Text(ed) = &tab.body {
                let ed_ref = ed.read(cx);
                if ed_ref.doc.dirty && ed_ref.doc.revision != tab.last_autosaved_revision {
                    tab.last_autosaved_revision = ed_ref.doc.revision;
                    drafts.push(PendingDraftWrite {
                        tab_id: tab.id.clone(),
                        original_path: tab.path.clone(),
                        rope: ed_ref.doc.rope.clone(),
                        encoding: ed_ref.doc.encoding,
                        line_ending: ed_ref.doc.line_ending,
                        cursor_char: ed_ref.doc.cursor_char,
                        updated_at_unix_secs: now,
                    });
                }
            }
        }
        if !drafts.is_empty() {
            enqueue_write_drafts(drafts);
        }
    }

    pub fn build_session_state(&self, window: &Window, cx: &App) -> SessionState {
        let b = window.bounds();
        let window_bounds = Some(WindowBoundsState {
            x: f32::from(b.origin.x),
            y: f32::from(b.origin.y),
            width: f32::from(b.size.width),
            height: f32::from(b.size.height),
        });
        let tabs = self
            .tabs
            .iter()
            .map(|t| {
                let (cursor_char, scroll_line, zoom, pdf_page, image_rotation, encoding) =
                    match &t.body {
                        TabBody::Text(ed) => {
                            let e = ed.read(cx);
                            (e.doc.cursor_char, e.scroll_line, 1.0, 0, 0, Some(e.doc.encoding))
                        }
                        TabBody::Image(iv) => {
                            let v = iv.read(cx);
                            (0, 0, v.zoom, 0, v.rotation_deg, None)
                        }
                        TabBody::Pdf(pv) => {
                            let v = pv.read(cx);
                            (0, 0, v.zoom, v.current_page, 0, None)
                        }
                    };
                TabSession {
                    id: t.id.clone(),
                    path: t.path.clone(),
                    cursor_char,
                    scroll_line,
                    zoom,
                    view_mode: t.view_mode,
                    split_ratio: t.split_ratio,
                    pdf_page,
                    image_rotation,
                    encoding,
                }
            })
            .collect();

        SessionState {
            window_bounds,
            tabs,
            active_tab: self.active_tab,
            recent_files: self.recent_files.clone(),
        }
    }

    pub fn persist_session_async(&self, window: &Window, cx: &App) {
        enqueue_save_session(self.build_session_state(window, cx));
    }

    pub fn save_state_sync_on_exit(&self, window: &Window, cx: &App) {
        let now = unix_now_secs();
        for tab in &self.tabs {
            if let TabBody::Text(ed) = &tab.body {
                let ed_ref = ed.read(cx);
                if ed_ref.doc.dirty {
                    write_draft_snapshot(&DraftSnapshot {
                        tab_id: tab.id.clone(),
                        original_path: tab.path.clone(),
                        text: ed_ref.doc.full_text(),
                        encoding: ed_ref.doc.encoding,
                        line_ending: ed_ref.doc.line_ending,
                        cursor_char: ed_ref.doc.cursor_char,
                        updated_at_unix_secs: now,
                    });
                }
            }
        }
        save_session(&self.build_session_state(window, cx));
        save_config(&self.config);
    }

    fn on_drop_files(
        &mut self,
        paths: &ExternalPaths,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        for p in paths.paths() {
            self.open_path(p.clone(), None, window, cx);
        }
    }

    fn on_divider_mouse_down(
        &mut self,
        _: &MouseDownEvent,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.is_dragging_divider = true;
        cx.notify();
    }

    fn on_root_mouse_move(
        &mut self,
        event: &MouseMoveEvent,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_dragging_divider {
            return;
        }
        let Some(bounds) = self.last_workspace_bounds else {
            return;
        };
        let total_w = f32::from(bounds.size.width);
        if total_w > 100.0 {
            let rel_x = f32::from(event.position.x - bounds.origin.x);
            let ratio = (rel_x / total_w).clamp(0.2, 0.8);
            if let Some(tab) = self.tabs.get_mut(self.active_tab) {
                tab.split_ratio = ratio;
                cx.notify();
            }
        }
    }

    fn on_root_mouse_up(&mut self, _: &MouseUpEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_dragging_divider {
            self.is_dragging_divider = false;
            self.persist_session_async(window, cx);
            cx.notify();
        }
    }

    fn record_recent_file(&mut self, path: &Path) {
        self.recent_files.retain(|p| p != path);
        self.recent_files.insert(0, path.to_path_buf());
        if self.recent_files.len() > 15 {
            self.recent_files.truncate(15);
        }
    }

    fn format_active_json(&mut self, pretty: bool, cx: &mut Context<Self>) {
        let Some(tab) = self.tabs.get(self.active_tab) else {
            return;
        };
        let TabBody::Text(ed) = &tab.body else {
            return;
        };
        let raw = ed.read(cx).doc.full_text();
        let res = if pretty {
            format_json_pretty(&raw)
        } else {
            minify_json(&raw)
        };
        match res {
            Ok(out) => {
                ed.update(cx, |ed, cx| {
                    ed.doc.replace_full_text(&out);
                    cx.notify();
                });
                self.status_notice = Some(if pretty {
                    "JSON 已美化格式化".to_string()
                } else {
                    "JSON 已压缩为单行".to_string()
                });
            }
            Err(e) => {
                self.status_notice = Some(format!("JSON 格式无效：{e}"));
            }
        }
        cx.notify();
    }

    fn reload_active_from_disk(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.tabs.get(self.active_tab) else {
            return;
        };
        if tab.path.is_none() {
            return;
        }
        let tab_id = tab.id.clone();
        let (enc, dirty) = match &tab.body {
            TabBody::Text(ed) => {
                let d = &ed.read(cx).doc;
                (Some(d.encoding), d.dirty)
            }
            _ => (None, false),
        };
        if dirty && self.pending_reload_confirm_tab_id.as_deref() != Some(tab_id.as_str()) {
            self.pending_reload_confirm_tab_id = Some(tab_id);
            self.status_notice = Some("当前文件有未保存修改，再次点击「重新加载」将丢弃本地修改".to_string());
            cx.notify();
            return;
        }
        self.pending_reload_confirm_tab_id = None;
        if let Some(enc) = enc {
            self.reopen_active_with_encoding(enc, window, cx);
        }
        cx.notify();
    }

    fn open_find_bar(&mut self, with_replace: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.show_find_bar = true;
        self.show_replace_row = with_replace;
        self.show_settings_menu = false;
        self.show_encoding_menu = false;
        self.find_active_field = 0;
        if let Some(host) = &mut self.preview_host {
            host.set_visible(false);
        }
        window.focus(&self.find_focus_handle);
        self.recompute_find_matches(false, cx);
        cx.notify();
    }

    fn close_find_bar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.show_find_bar = false;
        self.focus_active_editor(window, cx);
        cx.notify();
    }

    fn recompute_find_matches(&mut self, jump: bool, cx: &mut Context<Self>) {
        self.schedule_find_matches(jump, 0, cx);
    }

    fn schedule_find_matches(&mut self, jump: bool, delay_ms: u64, cx: &mut Context<Self>) {
        self.find_debounce_gen = self.find_debounce_gen.wrapping_add(1);
        let gen = self.find_debounce_gen;
        self.find_matches.clear();
        self.find_match_idx = 0;
        if self.find_query.is_empty() {
            self.find_error = None;
            cx.notify();
            return;
        }
        let Some(tab) = self.tabs.get(self.active_tab) else {
            return;
        };
        let TabBody::Text(ed) = &tab.body else {
            return;
        };
        let tab_id = tab.id.clone();
        let ed = ed.clone();
        let query = self.find_query.clone();
        let case_sensitive = self.find_case_sensitive;
        let whole_word = self.find_whole_word;
        let use_regex = self.find_regex;

        cx.spawn(async move |this, cx| {
            if delay_ms > 0 {
                cx.background_executor()
                    .timer(Duration::from_millis(delay_ms))
                    .await;
            }
            let snapshot = this.update(cx, |app, cx| {
                if app.find_debounce_gen != gen || app.find_query != query {
                    return None;
                }
                let doc = &ed.read(cx).doc;
                Some((doc.rope.clone(), doc.revision))
            });
            let Ok(Some((rope, rev))) = snapshot else {
                return;
            };
            let matches = cx
                .background_executor()
                .spawn(async move {
                    find_matches_in_rope(
                        &rope,
                        &query,
                        case_sensitive,
                        whole_word,
                        use_regex,
                        MAX_FIND_MATCHES,
                    )
                })
                .await;

            let _ = this.update(cx, |app, cx| {
                if app.find_debounce_gen != gen {
                    return;
                }
                if app.tabs.get(app.active_tab).map(|t| t.id.as_str()) != Some(tab_id.as_str()) {
                    return;
                }
                if ed.read(cx).doc.revision != rev {
                    return;
                }
                match matches {
                    Ok(matches) => {
                        app.find_matches = matches;
                        app.find_error = None;
                        if jump && !app.find_matches.is_empty() {
                            let range = app.find_matches[0].clone();
                            ed.update(cx, |ed, cx| {
                                ed.doc.select_char_range(range);
                                ed.ensure_cursor_visible();
                                cx.notify();
                            });
                        }
                    }
                    Err(err) => {
                        app.find_matches.clear();
                        app.find_match_idx = 0;
                        app.find_error = Some(format!("正则表达式错误：{err}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn step_find_match(&mut self, delta: isize, cx: &mut Context<Self>) {
        if self.find_matches.is_empty() {
            self.recompute_find_matches(true, cx);
            return;
        }
        self.record_nav_point(cx);
        let len = self.find_matches.len() as isize;
        self.find_match_idx = ((self.find_match_idx as isize + delta).rem_euclid(len)) as usize;
        let range = self.find_matches[self.find_match_idx].clone();
        if let Some(tab) = self.tabs.get(self.active_tab) {
            if let TabBody::Text(ed) = &tab.body {
                ed.update(cx, |ed, cx| {
                    ed.doc.select_char_range(range);
                    ed.ensure_cursor_visible();
                    cx.notify();
                });
            }
        }
        cx.notify();
    }

    fn replace_current_match(&mut self, cx: &mut Context<Self>) {
        if self.find_query.is_empty() {
            return;
        }
        if self.find_matches.is_empty() {
            self.recompute_find_matches(true, cx);
            return;
        }
        let range = self.find_matches[self.find_match_idx].clone();
        let replacement = self.replace_query.clone();
        let query = self.find_query.clone();
        let case_sensitive = self.find_case_sensitive;
        let use_regex = self.find_regex;
        if let Some(tab) = self.tabs.get(self.active_tab) {
            if let TabBody::Text(ed) = &tab.body {
                if use_regex {
                    let result = ed.update(cx, |ed, _| {
                        ed.doc
                            .replace_regex_at(range.clone(), &query, &replacement, case_sensitive)
                    });
                    match result {
                        Ok(true) => {}
                        Ok(false) => {
                            self.status_notice =
                                Some("当前匹配无法用该正则替换，请检查表达式".to_string())
                        }
                        Err(e) => self.status_notice = Some(format!("替换失败：{e}")),
                    }
                } else {
                    ed.update(cx, |ed, cx| {
                        ed.doc.select_char_range(range);
                        ed.doc.insert_text(&replacement);
                        ed.ensure_cursor_visible();
                        cx.notify();
                    });
                }
            }
        }
        self.recompute_find_matches(true, cx);
    }

    fn replace_all_in_active(&mut self, cx: &mut Context<Self>) {
        if self.find_query.is_empty() {
            return;
        }
        let query = self.find_query.clone();
        let replacement = self.replace_query.clone();
        let case_sensitive = self.find_case_sensitive;
        let use_regex = self.find_regex;
        if let Some(tab) = self.tabs.get(self.active_tab) {
            if let TabBody::Text(ed) = &tab.body {
                if use_regex {
                    let result = ed.update(cx, |ed, _| {
                        ed.doc
                            .replace_all_regex(&query, &replacement, case_sensitive)
                    });
                    match result {
                        Ok(count) => {
                            self.status_notice = Some(format!("已替换 {count} 处匹配"))
                        }
                        Err(e) => self.status_notice = Some(format!("正则替换失败：{e}")),
                    }
                } else {
                    let count = ed.update(cx, |ed, cx| {
                        let count = ed
                            .doc
                            .replace_all_matches(&query, &replacement, case_sensitive);
                        cx.notify();
                        count
                    });
                    self.status_notice = Some(format!("已替换 {count} 处匹配"));
                }
            }
        }
        self.recompute_find_matches(false, cx);
    }

    fn on_find_key_down(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = event.keystroke.key.as_str();
        let ctrl = event.keystroke.modifiers.control;
        if key == "escape" {
            self.close_find_bar(window, cx);
            return;
        }
        if key == "tab" && self.show_replace_row {
            self.find_active_field = if self.find_active_field == 0 { 1 } else { 0 };
            cx.notify();
            return;
        }
        if key == "enter" {
            if self.find_active_field == 0 {
                let delta = if event.keystroke.modifiers.shift { -1 } else { 1 };
                self.step_find_match(delta, cx);
            } else {
                self.replace_current_match(cx);
            }
            return;
        }
        let target = if self.find_active_field == 0 {
            &mut self.find_query
        } else {
            &mut self.replace_query
        };
        if ctrl && key.eq_ignore_ascii_case("v") {
            if let Some(item) = cx.read_from_clipboard() {
                if let Some(text) = item.text() {
                    let clean = text.replace(['\r', '\n'], "");
                    target.push_str(&clean);
                    if self.find_active_field == 0 {
                        self.schedule_find_matches(true, 120, cx);
                    } else {
                        cx.notify();
                    }
                }
            }
            return;
        }
        if key == "backspace" {
            target.pop();
            if self.find_active_field == 0 {
                self.schedule_find_matches(true, 120, cx);
            } else {
                cx.notify();
            }
            return;
        }
        if !ctrl && !event.keystroke.modifiers.alt {
            if let Some(ch) = &event.keystroke.key_char {
                if !ch.chars().any(|c| c.is_control()) {
                    target.push_str(ch);
                    if self.find_active_field == 0 {
                        self.schedule_find_matches(true, 120, cx);
                    } else {
                        cx.notify();
                    }
                }
            }
        }
    }

    fn trigger_check_updates(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.update_checking {
            return;
        }
        self.update_checking = true;
        self.update_status_msg = Some("正在检查 GitHub 最新版本...".to_string());
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
            let res = cx
                .background_executor()
                .spawn(async move { check_latest_release() })
                .await;
            let _ = this.update(cx, |app, cx| {
                app.update_checking = false;
                match res {
                    Ok(info) => {
                        if is_newer_version(CURRENT_VERSION, &info.tag_name) {
                            app.update_status_msg =
                                Some(format!("发现新版本 {}（当前 v{CURRENT_VERSION}）", info.tag_name));
                            app.available_update = Some(info);
                        } else {
                            app.available_update = None;
                            app.update_status_msg =
                                Some(format!("当前已是最新版本（v{CURRENT_VERSION}）"));
                        }
                    }
                    Err(e) => {
                        app.update_status_msg = Some(format!("检查更新失败：{e}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn trigger_install_update(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.update_installing {
            return;
        }
        let Some(info) = self.available_update.clone() else {
            return;
        };
        let Some(zip_url) = info.zip_download_url.clone() else {
            open_url_in_browser(&info.html_url);
            return;
        };
        self.update_installing = true;
        self.update_status_msg = Some(format!("正在后台下载并准备升级到 {}...", info.tag_name));
        cx.notify();

        let tag = info.tag_name.clone();
        let sha256sums_url = info.sha256sums_url.clone();
        cx.spawn_in(window, async move |this, cx| {
            let res = cx
                .background_executor()
                .spawn(async move {
                    download_and_apply_update(&zip_url, sha256sums_url.as_deref(), &tag)
                })
                .await;
            let _ = this.update_in(cx, |app, window, cx| {
                app.update_installing = false;
                match res {
                    Ok(()) => {
                        app.save_state_sync_on_exit(window, cx);
                        cx.quit();
                    }
                    Err(e) => {
                        app.update_status_msg = Some(format!("在线升级失败：{e}"));
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn render_top_action_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let active_supports_preview = self
            .tabs
            .get(self.active_tab)
            .map(|t| t.kind.supports_live_preview())
            .unwrap_or(false);
        let active_supports_rich_edit = self
            .tabs
            .get(self.active_tab)
            .map(|t| t.kind.supports_rich_edit())
            .unwrap_or(false);
        let active_is_json = self
            .tabs
            .get(self.active_tab)
            .map(|t| t.kind == FileKind::Json)
            .unwrap_or(false);
        let active_is_text = self
            .tabs
            .get(self.active_tab)
            .map(|t| matches!(&t.body, TabBody::Text(_)))
            .unwrap_or(false);
        let active_mode = self
            .tabs
            .get(self.active_tab)
            .map(|t| t.view_mode)
            .unwrap_or(SplitViewMode::EditOnly);
        let view_modes: &[SplitViewMode] = if active_supports_rich_edit {
            &[
                SplitViewMode::EditOnly,
                SplitViewMode::Split,
                SplitViewMode::PreviewOnly,
                SplitViewMode::RichText,
            ]
        } else {
            &[
                SplitViewMode::EditOnly,
                SplitViewMode::Split,
                SplitViewMode::PreviewOnly,
            ]
        };

        div()
            .flex()
            .items_center()
            .justify_between()
            .h(px(36.0))
            .px_3()
            .bg(p.chrome_bg)
            .border_b_1()
            .border_color(p.border)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .child(self.toolbar_state_button(
                        "nav-back-btn",
                        "←",
                        self.nav_history.can_go_back(),
                        cx.listener(|this, _, window, cx| {
                            this.nav_back(window, cx);
                        }),
                    ))
                    .child(self.toolbar_state_button(
                        "nav-forward-btn",
                        "→",
                        self.nav_history.can_go_forward(),
                        cx.listener(|this, _, window, cx| {
                            this.nav_forward(window, cx);
                        }),
                    ))
                    .child(self.toolbar_state_button(
                        "save-btn",
                        "保存",
                        active_is_text,
                        cx.listener(|this, _, window, cx| {
                            this.save_active_tab(false, window, cx);
                        }),
                    ))
                    .child(div().w(px(1.0)).h(px(16.0)).bg(p.border))
                    .child(self.toolbar_button("file-menu-btn", "文件 ▾", cx.listener(
                        |this, _, _, cx| {
                            this.show_file_menu = !this.show_file_menu;
                            this.show_edit_menu = false;
                            this.show_encoding_menu = false;
                            this.show_settings_menu = false;
                            this.show_find_bar = false;
                            this.show_goto_line = false;
                            if this.show_file_menu {
                                if let Some(host) = &mut this.preview_host {
                                    host.set_visible(false);
                                }
                            }
                            cx.notify();
                        },
                    )))
                    .child(self.toolbar_button("edit-menu-btn", "编辑 ▾", cx.listener(
                        |this, _, _, cx| {
                            this.show_edit_menu = !this.show_edit_menu;
                            this.show_file_menu = false;
                            this.show_encoding_menu = false;
                            this.show_settings_menu = false;
                            this.show_find_bar = false;
                            this.show_goto_line = false;
                            if this.show_edit_menu {
                                if let Some(host) = &mut this.preview_host {
                                    host.set_visible(false);
                                }
                            }
                            cx.notify();
                        },
                    )))
                    .child(self.toolbar_button("find-btn", "查找", cx.listener(
                        |this, _, window, cx| {
                            if this.show_find_bar {
                                this.close_find_bar(window, cx);
                            } else {
                                this.open_find_bar(false, window, cx);
                            }
                        },
                    )))
                    .when(active_is_json, |row| {
                        row.child(self.toolbar_button("json-pretty-btn", "格式化", cx.listener(
                            |this, _, _, cx| {
                                this.format_active_json(true, cx);
                            },
                        )))
                        .child(self.toolbar_button("json-mini-btn", "压缩", cx.listener(
                            |this, _, _, cx| {
                                this.format_active_json(false, cx);
                            },
                        )))
                    }),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .flex_shrink_0()
                    .gap_1p5()
                    .when(active_supports_preview, |row| {
                        row.child(
                            div()
                                .flex()
                                .items_center()
                                .gap_0p5()
                                .p(px(2.0))
                                .rounded_lg()
                                .border_1()
                                .border_color(p.border)
                                .bg(p.panel_bg)
                                .children(view_modes.iter().copied().enumerate().map(|(i, mode)| {
                                    let selected = mode == active_mode;
                                    div()
                                        .id(("view-mode", i))
                                        .px_2p5()
                                        .py_1()
                                        .rounded_md()
                                        .text_xs()
                                        .cursor_pointer()
                                        .bg(if selected { p.accent } else { p.panel_bg })
                                        .text_color(if selected {
                                            rgb(0xffffff)
                                        } else {
                                            p.muted
                                        })
                                        .hover(move |s| {
                                            if selected {
                                                s
                                            } else {
                                                s.bg(p.tab_hover_bg).text_color(p.fg)
                                            }
                                        })
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.set_active_view_mode(mode, window, cx);
                                        }))
                                        .child(mode.label())
                                })),
                        )
                    })
                    .child(self.toolbar_button(
                        "theme-btn",
                        self.config.theme_mode.label(),
                        cx.listener(|this, _, window, cx| {
                            this.cycle_theme(window, cx);
                        }),
                    ))
                    .child(self.toolbar_button("settings-btn", "⚙ 设置", cx.listener(
                        |this, _, _, cx| {
                            this.show_settings_menu = !this.show_settings_menu;
                            this.show_encoding_menu = false;
                            this.show_find_bar = false;
                            if this.show_settings_menu {
                                if let Some(host) = &mut this.preview_host {
                                    host.set_visible(false);
                                }
                            }
                            cx.notify();
                        },
                    ))),
            )
    }

    fn render_tab_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;

        div()
            .flex()
            .items_center()
            .h(px(36.0))
            .px_3()
            .bg(p.chrome_bg)
            .border_b_1()
            .border_color(p.border)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .flex_1()
                    .min_w_0()
                    .overflow_hidden()
                    .children(self.tabs.iter().enumerate().map(|(idx, tab)| {
                        let active = idx == self.active_tab;
                        let title = tab.display_title(cx);
                        div()
                            .id(("tab", idx))
                            .flex()
                            .items_center()
                            .gap_2()
                            .h(px(28.0))
                            .px_3()
                            .rounded_md()
                            .text_sm()
                            .cursor_pointer()
                            .bg(if active {
                                p.tab_active_bg
                            } else {
                                p.chrome_bg
                            })
                            .text_color(if active { p.fg } else { p.muted })
                            .border_1()
                            .border_color(if active { p.border } else { p.chrome_bg })
                            .hover(move |s| {
                                if active {
                                    s
                                } else {
                                    s.bg(p.tab_hover_bg).text_color(p.fg)
                                }
                            })
                            .on_mouse_down(
                                MouseButton::Right,
                                cx.listener(move |this, ev: &MouseDownEvent, _, cx| {
                                    this.editor_context_menu_pos = None;
                                    this.show_encoding_menu = false;
                                    this.show_settings_menu = false;
                                    this.tab_context_menu = Some((idx, ev.position));
                                    if let Some(host) = &mut this.preview_host {
                                        host.set_visible(false);
                                    }
                                    cx.notify();
                                }),
                            )
                            .on_click(cx.listener(move |this, _, window, cx| {
                                if idx != this.active_tab {
                                    this.record_nav_point(cx);
                                }
                                this.activate_tab(idx, window, cx);
                            }))
                            .when(active, |el| {
                                el.child(
                                    div()
                                        .w(px(6.0))
                                        .h(px(6.0))
                                        .rounded(px(3.0))
                                        .bg(p.accent)
                                        .flex_shrink_0(),
                                )
                            })
                            .child(
                                div()
                                    .max_w(px(150.0))
                                    .overflow_hidden()
                                    .whitespace_nowrap()
                                    .child(title),
                            )
                            .child(
                                div()
                                    .id(("tab-close", idx))
                                    .px_1()
                                    .rounded_sm()
                                    .text_xs()
                                    .text_color(p.muted)
                                    .hover(move |s| s.bg(p.tab_hover_bg).text_color(p.fg))
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        cx.stop_propagation();
                                        this.close_tab(idx, window, cx);
                                    }))
                                    .child("×"),
                            )
                    }))
                    .child(
                        div()
                            .id("new-tab-btn")
                            .px_2()
                            .py_1()
                            .rounded_md()
                            .text_sm()
                            .text_color(p.muted)
                            .cursor_pointer()
                            .hover(move |s| s.bg(p.tab_hover_bg).text_color(p.fg))
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.new_untitled_tab(window, cx);
                            }))
                            .child("+"),
                    ),
            )
    }

    fn toolbar_button(
        &self,
        id: &'static str,
        label: impl Into<SharedString>,
        handler: impl Fn(&gpui::ClickEvent, &mut Window, &mut App) + 'static,
    ) -> impl IntoElement {
        let p = self.palette;
        div()
            .id(id)
            .px_2p5()
            .py_1()
            .rounded_md()
            .text_xs()
            .text_color(p.fg)
            .bg(p.chrome_bg)
            .cursor_pointer()
            .hover(move |s| s.bg(p.tab_hover_bg))
            .on_click(handler)
            .child(label.into())
    }

    fn toolbar_state_button(
        &self,
        id: &'static str,
        label: impl Into<SharedString>,
        enabled: bool,
        handler: impl Fn(&gpui::ClickEvent, &mut Window, &mut App) + 'static,
    ) -> impl IntoElement {
        let p = self.palette;
        let mut button = div()
            .id(id)
            .px_2p5()
            .py_1()
            .rounded_md()
            .text_xs()
            .text_color(if enabled { p.fg } else { p.muted })
            .bg(p.chrome_bg)
            .child(label.into());
        if enabled {
            button = button
                .cursor_pointer()
                .hover(move |s| s.bg(p.tab_hover_bg))
                .on_click(handler);
        }
        button
    }

    fn render_external_change_banner(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let tab = self.tabs.get(self.active_tab)?;
        if !tab.externally_modified {
            return None;
        }
        let p = self.palette;
        Some(
            div()
                .flex()
                .items_center()
                .justify_between()
                .px_3()
                .py_1p5()
                .bg(p.warning_bg)
                .border_b_1()
                .border_color(p.border)
                .text_xs()
                .text_color(p.warning_fg)
                .child("检测到该文件已在外部被修改，是否从磁盘重新加载？")
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_1p5()
                        .child(
                            div()
                                .id("ext-reload-btn")
                                .px_2()
                                .py_0p5()
                                .rounded_sm()
                                .bg(p.accent)
                                .text_color(rgb(0xffffff))
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.reload_active_from_disk(window, cx);
                                }))
                                .child("重新加载"),
                        )
                        .child(
                            div()
                                .id("ext-ignore-btn")
                                .px_2()
                                .py_0p5()
                                .rounded_sm()
                                .bg(p.panel_bg)
                                .text_color(p.fg)
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    if let Some(t) = this.tabs.get_mut(this.active_tab) {
                                        t.externally_modified = false;
                                        if let Some(path) = &t.path {
                                            t.last_modified = std::fs::metadata(path)
                                                .ok()
                                                .and_then(|m| m.modified().ok());
                                        }
                                    }
                                    cx.notify();
                                }))
                                .child("忽略"),
                        ),
                ),
        )
    }

    fn render_mojibake_banner(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let tab = self.tabs.get(self.active_tab)?;
        let suggestion = tab.mojibake_suggestion.as_ref()?;
        let p = self.palette;
        Some(
            div()
                .flex()
                .items_center()
                .justify_between()
                .px_4()
                .py_1p5()
                .bg(p.warning_bg)
                .border_b_1()
                .border_color(p.border)
                .text_xs()
                .text_color(p.warning_fg)
                .child(format!(
                    "检测到文件名可能存在编码乱码，建议修复为：「{suggestion}」"
                ))
                .child(
                    div()
                        .id("fix-mojibake-btn")
                        .px_3()
                        .py_1()
                        .rounded_md()
                        .bg(p.accent)
                        .text_color(rgb(0xffffff))
                        .font_weight(FontWeight::MEDIUM)
                        .cursor_pointer()
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.apply_mojibake_rename(window, cx);
                        }))
                        .child("一键修复文件名"),
                ),
        )
    }

    fn render_status_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let tab = self.tabs.get(self.active_tab);
        let (kind_label, pos_label, enc_label, eol_label, can_toggle_eol) = match tab {
            Some(t) => match &t.body {
                TabBody::Text(ed) => {
                    let doc = &ed.read(cx).doc;
                    let (ln, col) = doc.cursor_line_col();
                    (
                        t.kind.label().to_string(),
                        format!(
                            "行 {ln}, 列 {col} · {} 行 · {} 字",
                            doc.len_lines(),
                            doc.len_chars()
                        ),
                        doc.encoding.label().to_string(),
                        doc.line_ending.label().to_string(),
                        true,
                    )
                }
                TabBody::Image(iv) => {
                    let v = iv.read(cx);
                    (
                        "图片".to_string(),
                        format!(
                            "缩放 {}% · 旋转 {}°",
                            (v.zoom * 100.0).round() as i32,
                            v.rotation_deg
                        ),
                        "二进制".to_string(),
                        "-".to_string(),
                        false,
                    )
                }
                TabBody::Pdf(pv) => {
                    let v = pv.read(cx);
                    (
                        "PDF 文档".to_string(),
                        format!(
                            "第 {} / {} 页 · {}%",
                            if v.total_pages == 0 {
                                0
                            } else {
                                v.current_page + 1
                            },
                            v.total_pages,
                            (v.zoom * 100.0).round() as i32
                        ),
                        v.engine_name.clone(),
                        "-".to_string(),
                        false,
                    )
                }
            },
            None => (
                "-".to_string(),
                "-".to_string(),
                "-".to_string(),
                "-".to_string(),
                false,
            ),
        };

        let notice = self.status_notice.clone().unwrap_or_else(|| {
            tab.and_then(|t| t.path.as_ref())
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| "自动草稿保护已开启（断电不丢失）".to_string())
        });

        div()
            .flex()
            .items_center()
            .justify_between()
            .h(px(28.0))
            .px_3()
            .bg(p.status_bg)
            .border_t_1()
            .border_color(p.border)
            .text_xs()
            .text_color(p.muted)
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap_3()
                    .pr_3()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .child(
                        div()
                            .px_1p5()
                            .py_0p5()
                            .rounded_sm()
                            .bg(p.accent_soft)
                            .text_color(p.accent)
                            .flex_shrink_0()
                            .child(kind_label),
                    )
                    .child(div().overflow_hidden().whitespace_nowrap().child(notice)),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .child(pos_label)
                    .child(
                        div()
                            .id("status-eol")
                            .px_1p5()
                            .py_0p5()
                            .rounded_sm()
                            .cursor_pointer()
                            .hover(move |s| s.bg(p.tab_hover_bg).text_color(p.fg))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if !can_toggle_eol {
                                    return;
                                }
                                if let Some(tab) = this.tabs.get(this.active_tab) {
                                    if let TabBody::Text(ed) = &tab.body {
                                        ed.update(cx, |ed, cx| {
                                            ed.doc.line_ending = ed.doc.line_ending.toggle();
                                            ed.doc.dirty = true;
                                            cx.notify();
                                        });
                                    }
                                }
                                cx.notify();
                            }))
                            .child(eol_label),
                    )
                    .child(
                        div()
                            .id("status-encoding")
                            .px_1p5()
                            .py_0p5()
                            .rounded_sm()
                            .cursor_pointer()
                            .text_color(p.fg)
                            .bg(if self.show_encoding_menu {
                                p.accent_soft
                            } else {
                                p.status_bg
                            })
                            .hover(move |s| s.bg(p.tab_hover_bg))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.show_encoding_menu = !this.show_encoding_menu;
                                this.show_settings_menu = false;
                                if this.show_encoding_menu {
                                    if let Some(host) = &mut this.preview_host {
                                        host.set_visible(false);
                                    }
                                }
                                cx.notify();
                            }))
                            .child(format!("编码: {enc_label} ▾")),
                    )
                    .child(
                        div()
                            .id("status-zoom-reset")
                            .px_1p5()
                            .py_0p5()
                            .rounded_sm()
                            .cursor_pointer()
                            .hover(move |s| s.bg(p.tab_hover_bg).text_color(p.fg))
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.adjust_font_size(None, window, cx);
                            }))
                            .child(format!(
                                "{} · {}%",
                                self.config.font_family,
                                ((self.config.font_size / 15.0) * 100.0).round() as i32
                            )),
                    )
                    .child(
                        div()
                            .id("status-version-btn")
                            .px_1p5()
                            .py_0p5()
                            .rounded_sm()
                            .cursor_pointer()
                            .bg(if self.available_update.is_some() {
                                p.accent
                            } else {
                                p.status_bg
                            })
                            .text_color(if self.available_update.is_some() {
                                rgb(0xffffff)
                            } else {
                                p.muted
                            })
                            .hover(move |s| s.bg(p.tab_hover_bg).text_color(p.fg))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.show_settings_menu = true;
                                this.show_encoding_menu = false;
                                this.show_find_bar = false;
                                if let Some(host) = &mut this.preview_host {
                                    host.set_visible(false);
                                }
                                cx.notify();
                            }))
                            .child(match &self.available_update {
                                Some(u) => format!("v{CURRENT_VERSION} → {} 可升级", u.tag_name),
                                None => format!("v{CURRENT_VERSION}"),
                            }),
                    ),
            )
    }

    fn render_encoding_popover(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        if !self.show_encoding_menu {
            return None;
        }
        let p = self.palette;
        Some(
            div()
                .absolute()
                .right_3()
                .bottom(px(34.0))
                .w(px(190.0))
                .p_1p5()
                .rounded_md()
                .bg(p.panel_bg)
                .border_1()
                .border_color(p.border)
                .shadow_md()
                .flex()
                .flex_col()
                .gap_0p5()
                .child(
                    div()
                        .px_2()
                        .py_1()
                        .text_xs()
                        .text_color(p.muted)
                        .child("重新以编码打开"),
                )
                .children(TextEncoding::ALL.iter().copied().enumerate().map(|(i, enc)| {
                    div()
                        .id(("enc-opt", i))
                        .px_2()
                        .py_1()
                        .rounded_sm()
                        .text_xs()
                        .text_color(p.fg)
                        .cursor_pointer()
                        .hover(move |s| s.bg(p.tab_hover_bg))
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.reopen_active_with_encoding(enc, window, cx);
                        }))
                        .child(enc.label())
                })),
        )
    }

    fn render_settings_popover(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        if !self.show_settings_menu {
            return None;
        }
        let p = self.palette;
        let current_mode = self.config.theme_mode;
        let current_font = self.config.font_family.clone();
        let active_tab = self.settings_tab;
        let nav_items = [
            (0u8, "外观与字体"),
            (1u8, "系统集成"),
            (2u8, "最近文件"),
            (3u8, "版本与更新"),
        ];

        Some(
            div()
                .absolute()
                .inset_0()
                .flex()
                .items_center()
                .justify_center()
                .bg(gpui::rgba(0x00000055))
                .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                    this.show_settings_menu = false;
                    cx.notify();
                }))
                .child(
                    div()
                        .w(px(560.0))
                        .h(px(400.0))
                        .rounded_xl()
                        .bg(p.panel_bg)
                        .border_1()
                        .border_color(p.border)
                        .shadow_lg()
                        .overflow_hidden()
                        .on_mouse_down(MouseButton::Left, |_, _, cx| {
                            cx.stop_propagation();
                        })
                        .flex()
                        .flex_row()
                        .child(
                            div()
                                .w(px(148.0))
                                .h_full()
                                .bg(p.chrome_bg)
                                .border_r_1()
                                .border_color(p.border)
                                .p_3()
                                .flex()
                                .flex_col()
                                .gap_1()
                                .child(
                                    div()
                                        .px_2()
                                        .pb_2()
                                        .text_sm()
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(p.fg)
                                        .child("设置中心"),
                                )
                                .children(nav_items.into_iter().map(|(idx, label)| {
                                    let selected = idx == active_tab;
                                    div()
                                        .id(("settings-nav", idx as usize))
                                        .px_2p5()
                                        .py_1p5()
                                        .rounded_md()
                                        .text_xs()
                                        .cursor_pointer()
                                        .bg(if selected { p.accent_soft } else { p.chrome_bg })
                                        .text_color(if selected { p.accent } else { p.muted })
                                        .hover(move |s| {
                                            if selected {
                                                s
                                            } else {
                                                s.bg(p.tab_hover_bg).text_color(p.fg)
                                            }
                                        })
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.settings_tab = idx;
                                            cx.notify();
                                        }))
                                        .child(label)
                                })),
                        )
                        .child(
                            div()
                                .flex_1()
                                .h_full()
                                .flex()
                                .flex_col()
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .px_4()
                                        .py_3()
                                        .border_b_1()
                                        .border_color(p.border)
                                        .child(
                                            div()
                                                .text_sm()
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(p.fg)
                                                .child(match active_tab {
                                                    0 => "外观与字体",
                                                    1 => "Windows 系统集成",
                                                    2 => "最近打开的文件",
                                                    _ => "版本与在线更新",
                                                }),
                                        )
                                        .child(self.toolbar_button("close-settings", "×", cx.listener(
                                            |this, _, _, cx| {
                                                this.show_settings_menu = false;
                                                cx.notify();
                                            },
                                        ))),
                                )
                                .child(
                                    div()
                                        .flex_1()
                                        .p_4()
                                        .overflow_hidden()
                                        .flex()
                                        .flex_col()
                                        .gap_3()
                                        .when(active_tab == 0, |body| {
                                            body.child(
                                                div()
                                                    .p_3()
                                                    .rounded_lg()
                                                    .bg(p.chrome_bg)
                                                    .border_1()
                                                    .border_color(p.border)
                                                    .flex()
                                                    .flex_col()
                                                    .gap_2()
                                                    .child(div().text_xs().text_color(p.muted).child("外观主题"))
                                                    .child(div().flex().gap_1p5().children(
                                                        [ThemeMode::System, ThemeMode::Light, ThemeMode::Dark]
                                                            .into_iter()
                                                            .enumerate()
                                                            .map(|(i, mode)| {
                                                                let active = mode == current_mode;
                                                                div()
                                                                    .id(("theme-opt", i))
                                                                    .flex_1()
                                                                    .py_1()
                                                                    .rounded_md()
                                                                    .text_xs()
                                                                    .text_center()
                                                                    .cursor_pointer()
                                                                    .bg(if active { p.accent } else { p.panel_bg })
                                                                    .text_color(if active { rgb(0xffffff) } else { p.fg })
                                                                    .border_1()
                                                                    .border_color(p.border)
                                                                    .on_click(cx.listener(move |this, _, window, cx| {
                                                                        this.set_theme_mode(mode, window, cx);
                                                                    }))
                                                                    .child(mode.label())
                                                            }),
                                                    ))
                                                    .child(div().flex().gap_1p5().children(
                                                        [
                                                            ThemeMode::MacaronStrawberry,
                                                            ThemeMode::MacaronMatcha,
                                                            ThemeMode::MacaronBlueberry,
                                                            ThemeMode::MacaronTaroDark,
                                                        ]
                                                        .into_iter()
                                                        .enumerate()
                                                        .map(|(i, mode)| {
                                                            let active = mode == current_mode;
                                                            div()
                                                                .id(("theme-macaron-opt", i))
                                                                .flex_1()
                                                                .py_1()
                                                                .rounded_md()
                                                                .text_xs()
                                                                .text_center()
                                                                .cursor_pointer()
                                                                .bg(if active { p.accent } else { p.panel_bg })
                                                                .text_color(if active { rgb(0xffffff) } else { p.fg })
                                                                .border_1()
                                                                .border_color(p.border)
                                                                .on_click(cx.listener(move |this, _, window, cx| {
                                                                    this.set_theme_mode(mode, window, cx);
                                                                }))
                                                                .child(mode.label())
                                                        }),
                                                    )),
                                            )
                                            .child(
                                                div()
                                                    .p_3()
                                                    .rounded_lg()
                                                    .bg(p.chrome_bg)
                                                    .border_1()
                                                    .border_color(p.border)
                                                    .flex()
                                                    .flex_col()
                                                    .gap_2()
                                                    .child(
                                                        div()
                                                            .flex()
                                                            .items_center()
                                                            .justify_between()
                                                            .child(div().text_xs().text_color(p.muted).child("字体与字号"))
                                                            .child(
                                                                div()
                                                                    .flex()
                                                                    .items_center()
                                                                    .gap_1()
                                                                    .child(self.toolbar_button("font-dec", "A-", cx.listener(
                                                                        |this, _, window, cx| {
                                                                            this.adjust_font_size(Some(-1.0), window, cx);
                                                                        },
                                                                    )))
                                                                    .child(self.toolbar_button("font-inc", "A+", cx.listener(
                                                                        |this, _, window, cx| {
                                                                            this.adjust_font_size(Some(1.0), window, cx);
                                                                        },
                                                                    ))),
                                                            ),
                                                    )
                                                    .child(div().flex().flex_wrap().gap_1().children(
                                                        PRESET_FONTS.iter().enumerate().map(|(i, name)| {
                                                            let selected = *name == current_font;
                                                            let fam = (*name).to_string();
                                                            div()
                                                                .id(("font-preset", i))
                                                                .px_2()
                                                                .py_1()
                                                                .rounded_sm()
                                                                .text_xs()
                                                                .cursor_pointer()
                                                                .bg(if selected { p.accent } else { p.panel_bg })
                                                                .text_color(if selected { rgb(0xffffff) } else { p.fg })
                                                                .border_1()
                                                                .border_color(p.border)
                                                                .on_click(cx.listener(move |this, _, window, cx| {
                                                                    this.set_font_family(fam.clone(), window, cx);
                                                                }))
                                                                .child(*name)
                                                        }),
                                                    ))
                                                    .child(
                                                        div()
                                                            .id("import-font-btn")
                                                            .px_3()
                                                            .py_1p5()
                                                            .rounded_md()
                                                            .text_xs()
                                                            .text_center()
                                                            .bg(p.panel_bg)
                                                            .text_color(p.fg)
                                                            .border_1()
                                                            .border_color(p.border)
                                                            .cursor_pointer()
                                                            .hover(move |s| s.bg(p.tab_hover_bg))
                                                            .on_click(cx.listener(|this, _, window, cx| {
                                                                this.import_custom_font_dialog(window, cx);
                                                            }))
                                                            .child(format!(
                                                                "导入外部字体 (.ttf/.otf/.ttc) · 已载入 {} 个",
                                                                self.config.custom_font_paths.len()
                                                            )),
                                                    ),
                                            )
                                        })
                                        .when(active_tab == 1, |body| {
                                            body.child(
                                                div()
                                                    .p_3()
                                                    .rounded_lg()
                                                    .bg(p.chrome_bg)
                                                    .border_1()
                                                    .border_color(p.border)
                                                    .flex()
                                                    .flex_col()
                                                    .gap_2()
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .text_color(p.muted)
                                                            .child("注册当前用户右键菜单与轻量文本/图片/PDF 关联（不接管 Word/Excel/PPT）"),
                                                    )
                                                    .child(
                                                        div()
                                                            .flex()
                                                            .gap_2()
                                                            .child(
                                                                div()
                                                                    .id("reg-install-btn")
                                                                    .flex_1()
                                                                    .px_2()
                                                                    .py_1p5()
                                                                    .rounded_md()
                                                                    .text_xs()
                                                                    .text_center()
                                                                    .bg(p.accent)
                                                                    .text_color(rgb(0xffffff))
                                                                    .cursor_pointer()
                                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                                        match install_windows_integration() {
                                                                            Ok(msg) => this.status_notice = Some(msg),
                                                                            Err(e) => {
                                                                                this.status_notice = Some(format!("注册失败：{e}"))
                                                                            }
                                                                        }
                                                                        this.show_settings_menu = false;
                                                                        cx.notify();
                                                                    }))
                                                                    .child("安装右键菜单与关联"),
                                                            )
                                                            .child(
                                                                div()
                                                                    .id("reg-uninstall-btn")
                                                                    .px_3()
                                                                    .py_1p5()
                                                                    .rounded_md()
                                                                    .text_xs()
                                                                    .bg(p.panel_bg)
                                                                    .text_color(p.fg)
                                                                    .border_1()
                                                                    .border_color(p.border)
                                                                    .cursor_pointer()
                                                                    .hover(move |s| s.bg(p.tab_hover_bg))
                                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                                        match uninstall_windows_integration() {
                                                                            Ok(msg) => this.status_notice = Some(msg),
                                                                            Err(e) => {
                                                                                this.status_notice = Some(format!("移除失败：{e}"))
                                                                            }
                                                                        }
                                                                        this.show_settings_menu = false;
                                                                        cx.notify();
                                                                    }))
                                                                    .child("移除并还原图标"),
                                                            ),
                                                    ),
                                            )
                                        })
                                        .when(active_tab == 2, |body| {
                                            if self.recent_files.is_empty() {
                                                body.child(
                                                    div()
                                                        .p_4()
                                                        .text_xs()
                                                        .text_color(p.muted)
                                                        .child("暂无最近打开的文件记录"),
                                                )
                                            } else {
                                                let recent_items: Vec<PathBuf> =
                                                    self.recent_files.iter().take(10).cloned().collect();
                                                body.child(
                                                    div()
                                                        .flex()
                                                        .flex_col()
                                                        .gap_1()
                                                        .children(recent_items.into_iter().enumerate().map(|(i, path)| {
                                                            let name = path
                                                                .file_name()
                                                                .map(|n| n.to_string_lossy().into_owned())
                                                                .unwrap_or_else(|| path.to_string_lossy().into_owned());
                                                            div()
                                                                .id(("recent-file", i))
                                                                .px_3()
                                                                .py_1p5()
                                                                .rounded_md()
                                                                .bg(p.chrome_bg)
                                                                .border_1()
                                                                .border_color(p.border)
                                                                .text_xs()
                                                                .text_color(p.fg)
                                                                .overflow_hidden()
                                                                .whitespace_nowrap()
                                                                .cursor_pointer()
                                                                .hover(move |s| s.bg(p.tab_hover_bg))
                                                                .on_click(cx.listener(move |this, _, window, cx| {
                                                                    this.show_settings_menu = false;
                                                                    this.open_path(path.clone(), None, window, cx);
                                                                }))
                                                                .child(name)
                                                        })),
                                                )
                                            }
                                        })
                                        .when(active_tab == 3, |body| {
                                            body.child(
                                                div()
                                                    .p_3()
                                                    .rounded_lg()
                                                    .bg(p.chrome_bg)
                                                    .border_1()
                                                    .border_color(p.border)
                                                    .flex()
                                                    .flex_col()
                                                    .gap_2()
                                                    .child(
                                                        div()
                                                            .flex()
                                                            .items_center()
                                                            .justify_between()
                                                            .child(div().text_xs().text_color(p.muted).child(format!("当前版本：v{CURRENT_VERSION}")))
                                                            .child(
                                                                div()
                                                                    .id("open-releases-link")
                                                                    .text_xs()
                                                                    .text_color(p.accent)
                                                                    .cursor_pointer()
                                                                    .on_click(cx.listener(|this, _, _, _| {
                                                                        let url = this
                                                                            .available_update
                                                                            .as_ref()
                                                                            .map(|u| u.html_url.as_str())
                                                                            .unwrap_or(RELEASES_PAGE_URL);
                                                                        open_url_in_browser(url);
                                                                    }))
                                                                    .child("Releases ↗"),
                                                            ),
                                                    )
                                                    .children(self.update_status_msg.clone().map(|msg| {
                                                        div().text_xs().text_color(p.fg).child(msg)
                                                    }))
                                                    .child(
                                                        div()
                                                            .flex()
                                                            .gap_2()
                                                            .child(
                                                                div()
                                                                    .id("check-update-btn")
                                                                    .flex_1()
                                                                    .px_2()
                                                                    .py_1p5()
                                                                    .rounded_md()
                                                                    .text_xs()
                                                                    .text_center()
                                                                    .bg(p.panel_bg)
                                                                    .text_color(p.fg)
                                                                    .border_1()
                                                                    .border_color(p.border)
                                                                    .cursor_pointer()
                                                                    .hover(move |s| s.bg(p.tab_hover_bg))
                                                                    .on_click(cx.listener(|this, _, window, cx| {
                                                                        this.trigger_check_updates(window, cx);
                                                                    }))
                                                                    .child(if self.update_checking { "检查中..." } else { "检查新版本" }),
                                                            )
                                                            .when(self.available_update.is_some(), |row| {
                                                                let tag = self
                                                                    .available_update
                                                                    .as_ref()
                                                                    .map(|u| u.tag_name.clone())
                                                                    .unwrap_or_default();
                                                                row.child(
                                                                    div()
                                                                        .id("install-update-btn")
                                                                        .flex_1()
                                                                        .px_2()
                                                                        .py_1p5()
                                                                        .rounded_md()
                                                                        .text_xs()
                                                                        .text_center()
                                                                        .bg(p.accent)
                                                                        .text_color(rgb(0xffffff))
                                                                        .cursor_pointer()
                                                                        .on_click(cx.listener(|this, _, window, cx| {
                                                                            this.trigger_install_update(window, cx);
                                                                        }))
                                                                        .child(if self.update_installing {
                                                                            "正在升级...".to_string()
                                                                        } else {
                                                                            format!("一键升级 {tag}")
                                                                        }),
                                                                )
                                                            }),
                                                    ),
                                            )
                                        }),
                                ),
                        ),
                ),
        )
    }

    fn render_find_replace_bar(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        if !self.show_find_bar {
            return None;
        }
        let p = self.palette;
        let match_label = if self.find_query.is_empty() {
            "输入关键词".to_string()
        } else if self.find_matches.is_empty() {
            "0 / 0".to_string()
        } else {
            format!("{} / {}", self.find_match_idx + 1, self.find_matches.len())
        };
        let find_display = if self.find_query.is_empty() {
            "查找内容 (支持 Ctrl+V 粘贴中文)...".to_string()
        } else {
            self.find_query.clone()
        };
        let replace_display = if self.replace_query.is_empty() {
            "替换为...".to_string()
        } else {
            self.replace_query.clone()
        };

        Some(
            div()
                .id("find-replace-card")
                .track_focus(&self.find_focus_handle)
                .on_key_down(cx.listener(Self::on_find_key_down))
                .absolute()
                .right_3()
                .top(px(76.0))
                .w(px(440.0))
                .p(px(10.0))
                .rounded_lg()
                .bg(p.panel_bg)
                .border_1()
                .border_color(p.border)
                .shadow_lg()
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_1p5()
                        .child(
                            div()
                                .id("find-input-box")
                                .flex_1()
                                .px_2()
                                .py_1()
                                .rounded_md()
                                .bg(p.bg)
                                .border_1()
                                .border_color(if self.find_active_field == 0 {
                                    p.accent
                                } else {
                                    p.border
                                })
                                .text_xs()
                                .text_color(if self.find_query.is_empty() {
                                    p.muted
                                } else {
                                    p.fg
                                })
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.find_active_field = 0;
                                    window.focus(&this.find_focus_handle);
                                    cx.notify();
                                }))
                                .child(find_display),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(p.muted)
                                .flex_shrink_0()
                                .child(match_label),
                        )
                        .child(
                            div()
                                .id("find-case-btn")
                                .px_1p5()
                                .py_1()
                                .rounded_md()
                                .text_xs()
                                .cursor_pointer()
                                .bg(if self.find_case_sensitive {
                                    p.accent
                                } else {
                                    p.chrome_bg
                                })
                                .text_color(if self.find_case_sensitive {
                                    rgb(0xffffff)
                                } else {
                                    p.muted
                                })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.find_case_sensitive = !this.find_case_sensitive;
                                    this.recompute_find_matches(true, cx);
                                }))
                                .child("Aa"),
                        )
                        .child(
                            div()
                                .id("find-word-btn")
                                .px_1p5()
                                .py_1()
                                .rounded_md()
                                .text_xs()
                                .cursor_pointer()
                                .bg(if self.find_whole_word {
                                    p.accent
                                } else {
                                    p.chrome_bg
                                })
                                .text_color(if self.find_whole_word {
                                    rgb(0xffffff)
                                } else {
                                    p.muted
                                })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.find_whole_word = !this.find_whole_word;
                                    this.recompute_find_matches(true, cx);
                                }))
                                .child("全词"),
                        )
                        .child(
                            div()
                                .id("find-regex-btn")
                                .px_1p5()
                                .py_1()
                                .rounded_md()
                                .text_xs()
                                .cursor_pointer()
                                .bg(if self.find_regex { p.accent } else { p.chrome_bg })
                                .text_color(if self.find_regex {
                                    rgb(0xffffff)
                                } else {
                                    p.muted
                                })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.find_regex = !this.find_regex;
                                    this.recompute_find_matches(true, cx);
                                }))
                                .child(".*"),
                        )
                        .child(self.toolbar_button("find-prev-btn", "↑", cx.listener(
                            |this, _, _, cx| {
                                this.step_find_match(-1, cx);
                            },
                        )))
                        .child(self.toolbar_button("find-next-btn", "↓", cx.listener(
                            |this, _, _, cx| {
                                this.step_find_match(1, cx);
                            },
                        )))
                        .child(self.toolbar_button(
                            "find-toggle-replace",
                            if self.show_replace_row { "收起" } else { "替换" },
                            cx.listener(|this, _, _, cx| {
                                this.show_replace_row = !this.show_replace_row;
                                cx.notify();
                            }),
                        ))
                        .child(self.toolbar_button("find-close-btn", "×", cx.listener(
                            |this, _, window, cx| {
                                this.close_find_bar(window, cx);
                            },
                        ))),
                )
                .when(self.find_error.is_some(), |card| {
                    card.child(
                        div()
                            .text_xs()
                            .text_color(p.danger)
                            .child(self.find_error.clone().unwrap_or_default()),
                    )
                })
                .when(self.show_replace_row, |card| {
                    card.child(
                        div()
                            .flex()
                            .items_center()
                            .gap_1p5()
                            .child(
                                div()
                                    .id("replace-input-box")
                                    .flex_1()
                                    .px_2()
                                    .py_1()
                                    .rounded_md()
                                    .bg(p.bg)
                                    .border_1()
                                    .border_color(if self.find_active_field == 1 {
                                        p.accent
                                    } else {
                                        p.border
                                    })
                                    .text_xs()
                                    .text_color(if self.replace_query.is_empty() {
                                        p.muted
                                    } else {
                                        p.fg
                                    })
                                    .overflow_hidden()
                                    .whitespace_nowrap()
                                    .cursor_pointer()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.find_active_field = 1;
                                        window.focus(&this.find_focus_handle);
                                        cx.notify();
                                    }))
                                    .child(replace_display),
                            )
                            .child(self.toolbar_button("replace-one-btn", "替换", cx.listener(
                                |this, _, _, cx| {
                                    this.replace_current_match(cx);
                                },
                            )))
                            .child(self.toolbar_button("replace-all-btn", "全部", cx.listener(
                                |this, _, _, cx| {
                                    this.replace_all_in_active(cx);
                                },
                            ))),
                    )
                }),
        )
    }

    fn render_main_workspace(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let app_entity = cx.entity();

        let content = match self.tabs.get(self.active_tab) {
            Some(tab) => match &tab.body {
                TabBody::Text(ed) => {
                    if tab.kind.supports_live_preview() {
                        match tab.view_mode {
                            SplitViewMode::EditOnly => div()
                                .size_full()
                                .child(ed.clone())
                                .child(PreviewHideTrigger { app: app_entity })
                                .into_any_element(),
                            SplitViewMode::PreviewOnly | SplitViewMode::RichText => div()
                                .size_full()
                                .child(PreviewSlotElement { app: app_entity })
                                .into_any_element(),
                            SplitViewMode::Split => {
                                let ratio = tab.split_ratio.clamp(0.2, 0.8);
                                div()
                                    .relative()
                                    .flex()
                                    .flex_row()
                                    .size_full()
                                    .child(WorkspaceBoundsTracker {
                                        app: app_entity.clone(),
                                    })
                                    .child(
                                        div()
                                            .h_full()
                                            .w(relative(ratio))
                                            .min_w(px(160.0))
                                            .child(ed.clone()),
                                    )
                                    .child(
                                        div()
                                            .id("split-divider")
                                            .w(px(6.0))
                                            .h_full()
                                            .bg(p.chrome_bg)
                                            .border_l_1()
                                            .border_r_1()
                                            .border_color(p.border)
                                            .cursor(CursorStyle::ResizeLeftRight)
                                            .hover(move |s| s.bg(p.accent_soft))
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(Self::on_divider_mouse_down),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .flex_1()
                                            .h_full()
                                            .min_w(px(160.0))
                                            .child(PreviewSlotElement { app: app_entity }),
                                    )
                                    .into_any_element()
                            }
                        }
                    } else {
                        div()
                            .size_full()
                            .child(ed.clone())
                            .child(PreviewHideTrigger { app: app_entity })
                            .into_any_element()
                    }
                }
                TabBody::Image(iv) => div()
                    .size_full()
                    .child(iv.clone())
                    .child(PreviewHideTrigger { app: app_entity })
                    .into_any_element(),
                TabBody::Pdf(pv) => div()
                    .size_full()
                    .child(pv.clone())
                    .child(PreviewHideTrigger { app: app_entity })
                    .into_any_element(),
            },
            None => div()
                .size_full()
                .child(PreviewHideTrigger { app: app_entity })
                .into_any_element(),
        };

        div().flex_1().min_h_0().w_full().child(content)
    }
}

struct PreviewSlotElement {
    app: Entity<StxtApp>,
}

impl IntoElement for PreviewSlotElement {
    type Element = Self;
    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for PreviewSlotElement {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut style = Style::default();
        style.size.width = relative(1.0).into();
        style.size.height = relative(1.0).into();
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        _: &mut Window,
        _: &mut App,
    ) {
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        _: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let app = self.app.downgrade();
        window.defer(cx, move |window, cx| {
            let _ = app.update(cx, |app, cx| {
                app.sync_preview_slot(Some(bounds), window, cx);
            });
        });
    }
}

struct PreviewHideTrigger {
    app: Entity<StxtApp>,
}

impl IntoElement for PreviewHideTrigger {
    type Element = Self;
    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for PreviewHideTrigger {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut style = Style::default();
        style.size.width = px(0.0).into();
        style.size.height = px(0.0).into();
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        _: &mut Window,
        _: &mut App,
    ) {
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        _: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let app = self.app.downgrade();
        window.defer(cx, move |window, cx| {
            let _ = app.update(cx, |app, cx| {
                app.sync_preview_slot(None, window, cx);
            });
        });
    }
}

struct WorkspaceBoundsTracker {
    app: Entity<StxtApp>,
}

impl IntoElement for WorkspaceBoundsTracker {
    type Element = Self;
    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for WorkspaceBoundsTracker {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut style = Style::default();
        style.position = gpui::Position::Absolute;
        style.size.width = relative(1.0).into();
        style.size.height = relative(1.0).into();
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        _: &mut Window,
        _: &mut App,
    ) {
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        _: &mut Self::PrepaintState,
        _: &mut Window,
        cx: &mut App,
    ) {
        self.app.update(cx, |app, _| {
            app.last_workspace_bounds = Some(bounds);
        });
    }
}

impl StxtApp {
    fn open_goto_line(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.show_goto_line = true;
        self.goto_line_input.clear();
        self.show_find_bar = false;
        self.show_settings_menu = false;
        self.show_encoding_menu = false;
        if let Some(host) = &mut self.preview_host {
            host.set_visible(false);
        }
        window.focus(&self.goto_focus_handle);
        cx.notify();
    }

    fn on_goto_key_down(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = event.keystroke.key.as_str();
        if key == "escape" {
            self.show_goto_line = false;
            self.focus_active_editor(window, cx);
            cx.notify();
            return;
        }
        if key == "enter" {
            if let Ok(line_num) = self.goto_line_input.trim().parse::<usize>() {
                if matches!(
                    self.tabs.get(self.active_tab).map(|t| &t.body),
                    Some(TabBody::Pdf(_))
                ) {
                    if let Some(TabBody::Pdf(pv)) =
                        self.tabs.get(self.active_tab).map(|t| &t.body)
                    {
                        let pv = pv.clone();
                        pv.update(cx, |pv, cx| {
                            pv.goto_page(line_num.saturating_sub(1), cx);
                        });
                    }
                } else {
                    self.record_nav_point(cx);
                    if let Some(tab) = self.tabs.get(self.active_tab) {
                        if let TabBody::Text(ed) = &tab.body {
                            ed.update(cx, |ed, cx| {
                                let target = line_num
                                    .saturating_sub(1)
                                    .min(ed.doc.len_lines().saturating_sub(1));
                                let ch = ed.doc.rope.line_to_char(target);
                                ed.doc.set_cursor(ch, false);
                                ed.ensure_cursor_visible();
                                cx.notify();
                            });
                        }
                    }
                }
            }
            self.show_goto_line = false;
            self.focus_active_editor(window, cx);
            cx.notify();
            return;
        }
        if key == "backspace" {
            self.goto_line_input.pop();
            cx.notify();
            return;
        }
        if let Some(ch) = &event.keystroke.key_char {
            for c in ch.chars() {
                if c.is_ascii_digit() {
                    self.goto_line_input.push(c);
                }
            }
            cx.notify();
        }
    }

    fn insert_datetime_at_cursor(&mut self, cx: &mut Context<Self>) {
        let dt = current_local_datetime_string();
        if let Some(tab) = self.tabs.get(self.active_tab) {
            if let TabBody::Text(ed) = &tab.body {
                ed.update(cx, |ed, cx| {
                    ed.doc.insert_text(&dt);
                    ed.ensure_cursor_visible();
                    cx.notify();
                });
            }
        }
        cx.notify();
    }

    fn trigger_print_active(&mut self, cx: &mut Context<Self>) {
        if let Some(tab) = self.tabs.get(self.active_tab) {
            if tab.should_show_preview() {
                if let Some(host) = &self.preview_host {
                    host.eval_js("window.print();");
                    return;
                }
            }
            if let TabBody::Text(ed) = &tab.body {
                let text = ed.read(cx).doc.full_text();
                let font = self.config.font_family.clone();
                let title = tab.title.clone();
                let kind = tab.kind;
                let print_dir = crate::session::app_data_dir().join("preview");
                let _ = std::fs::create_dir_all(&print_dir);
                let print_file = print_dir.join("print_preview.html");
                let body_html = if kind == FileKind::Markdown {
                    crate::markdown::render_markdown_body(&text)
                } else if kind == FileKind::Html {
                    crate::rich_editor::extract_html_body(&text).to_string()
                } else {
                    let escaped = text
                        .replace('&', "&amp;")
                        .replace('<', "&lt;")
                        .replace('>', "&gt;");
                    format!("<pre style=\"white-space:pre-wrap;word-wrap:break-word;font-family:inherit;line-height:1.6;\">{escaped}</pre>")
                };
                let html = format!(
                    r#"<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" /><title>{title}</title>
<style>body{{margin:28px 36px;font-family:"{font}","Microsoft YaHei",sans-serif;color:#111;background:#fff;line-height:1.7;}}@media print{{body{{margin:0;}}}}</style>
</head><body>{body_html}<script>window.onload=function(){{setTimeout(function(){{window.print();}},150);}};</script></body></html>"#
                );
                if std::fs::write(&print_file, html.as_bytes()).is_ok() {
                    let url_path = print_file.to_string_lossy().replace('\\', "/");
                    let url = format!("file:///{}", url_path.trim_start_matches("//?/"));
                    open_url_in_browser(&url);
                    self.status_notice = Some("已在浏览器中打开打印 / 导出 PDF 视图".to_string());
                    cx.notify();
                    return;
                }
            }
        }
        self.status_notice = Some("当前标签页不支持打印".to_string());
        cx.notify();
    }

    fn close_other_tabs(&mut self, keep_idx: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.tab_context_menu = None;
        if keep_idx >= self.tabs.len() {
            return;
        }
        let mut to_close: Vec<usize> = (0..self.tabs.len()).filter(|&i| i != keep_idx).collect();
        to_close.reverse();
        for idx in to_close {
            let is_dirty = matches!(&self.tabs[idx].body, TabBody::Text(ed) if ed.read(cx).doc.dirty);
            if !is_dirty {
                self.force_close_tab(idx, window, cx);
            }
        }
        cx.notify();
    }

    fn close_tabs_to_right(&mut self, from_idx: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.tab_context_menu = None;
        let mut idx = self.tabs.len();
        while idx > from_idx + 1 {
            idx -= 1;
            let is_dirty = matches!(&self.tabs[idx].body, TabBody::Text(ed) if ed.read(cx).doc.dirty);
            if !is_dirty {
                self.force_close_tab(idx, window, cx);
            }
        }
        cx.notify();
    }

    fn reveal_tab_in_explorer(&mut self, idx: usize, cx: &mut Context<Self>) {
        self.tab_context_menu = None;
        if let Some(path) = self.tabs.get(idx).and_then(|t| t.path.as_ref()) {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                let _ = std::process::Command::new("explorer.exe")
                    .arg(format!("/select,{}", path.to_string_lossy()))
                    .creation_flags(0x08000000)
                    .spawn();
            }
            #[cfg(not(windows))]
            {
                let _ = path;
            }
        }
        cx.notify();
    }

    fn render_goto_line_modal(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        if !self.show_goto_line {
            return None;
        }
        let p = self.palette;
        let is_pdf = matches!(
            self.tabs.get(self.active_tab).map(|t| &t.body),
            Some(TabBody::Pdf(_))
        );
        let display = if self.goto_line_input.is_empty() {
            if is_pdf {
                "输入页码后按 Enter 跳转...".to_string()
            } else {
                "输入行号后按 Enter 跳转...".to_string()
            }
        } else {
            self.goto_line_input.clone()
        };
        Some(
            div()
                .id("goto-line-modal")
                .track_focus(&self.goto_focus_handle)
                .on_key_down(cx.listener(Self::on_goto_key_down))
                .absolute()
                .right_3()
                .top(px(48.0))
                .w(px(260.0))
                .p(px(10.0))
                .rounded_lg()
                .bg(p.panel_bg)
                .border_1()
                .border_color(p.border)
                .shadow_lg()
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(div().text_xs().text_color(p.muted).child(if is_pdf {
                            "跳转到指定页 (Ctrl+G)"
                        } else {
                            "跳转到指定行 (Ctrl+G)"
                        }))
                        .child(self.toolbar_button("goto-close-btn", "×", cx.listener(
                            |this, _, window, cx| {
                                this.show_goto_line = false;
                                this.focus_active_editor(window, cx);
                                cx.notify();
                            },
                        ))),
                )
                .child(
                    div()
                        .px_2()
                        .py_1()
                        .rounded_md()
                        .bg(p.bg)
                        .border_1()
                        .border_color(p.accent)
                        .text_xs()
                        .text_color(if self.goto_line_input.is_empty() {
                            p.muted
                        } else {
                            p.fg
                        })
                        .child(display),
                ),
        )
    }

    fn render_editor_context_menu(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let pos = self.editor_context_menu_pos?;
        let p = self.palette;
        let item = |id: &'static str,
                    label: &'static str,
                    handler: Box<dyn Fn(&mut Self, &mut Window, &mut Context<Self>)>| {
            div()
                .id(id)
                .px_3()
                .py_1()
                .rounded_sm()
                .text_xs()
                .text_color(p.fg)
                .cursor_pointer()
                .hover(move |s| s.bg(p.tab_hover_bg))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.editor_context_menu_pos = None;
                    handler(this, window, cx);
                    cx.notify();
                }))
                .child(label)
        };
        Some(
            div()
                .absolute()
                .left(pos.x)
                .top(pos.y)
                .w(px(150.0))
                .p_1()
                .rounded_md()
                .bg(p.panel_bg)
                .border_1()
                .border_color(p.border)
                .shadow_lg()
                .flex()
                .flex_col()
                .child(item("ctx-cut", "剪切  Ctrl+X", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_cut(cx));
                    }
                })))
                .child(item("ctx-copy", "复制  Ctrl+C", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_copy(cx));
                    }
                })))
                .child(item("ctx-paste", "粘贴  Ctrl+V", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_paste(cx));
                    }
                })))
                .child(item("ctx-select-all", "全选  Ctrl+A", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_select_all(cx));
                    }
                })))
                .child(item("ctx-undo", "撤销  Ctrl+Z", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_undo(cx));
                    }
                })))
                .child(item("ctx-redo", "重做  Ctrl+Y", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_redo(cx));
                    }
                })))
                .child(item("ctx-datetime", "插入时间  F5", Box::new(|this, _, cx| {
                    this.insert_datetime_at_cursor(cx);
                }))),
        )
    }

    fn render_tab_context_menu(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let (idx, pos) = self.tab_context_menu?;
        let p = self.palette;
        let has_path = self.tabs.get(idx).and_then(|t| t.path.as_ref()).is_some();
        let item = |id: &'static str,
                    label: &'static str,
                    handler: Box<dyn Fn(&mut Self, &mut Window, &mut Context<Self>)>| {
            div()
                .id(id)
                .px_3()
                .py_1()
                .rounded_sm()
                .text_xs()
                .text_color(p.fg)
                .cursor_pointer()
                .hover(move |s| s.bg(p.tab_hover_bg))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.tab_context_menu = None;
                    handler(this, window, cx);
                    cx.notify();
                }))
                .child(label)
        };
        Some(
            div()
                .absolute()
                .left(pos.x)
                .top(pos.y)
                .w(px(170.0))
                .p_1()
                .rounded_md()
                .bg(p.panel_bg)
                .border_1()
                .border_color(p.border)
                .shadow_lg()
                .on_mouse_down(MouseButton::Left, |_, _, cx| {
                    cx.stop_propagation();
                })
                .flex()
                .flex_col()
                .child(item("tab-ctx-close", "关闭当前标签", Box::new(move |this, w, cx| {
                    this.close_tab(idx, w, cx);
                })))
                .child(item("tab-ctx-others", "关闭其他标签", Box::new(move |this, w, cx| {
                    this.close_other_tabs(idx, w, cx);
                })))
                .child(item("tab-ctx-right", "关闭右侧标签", Box::new(move |this, w, cx| {
                    this.close_tabs_to_right(idx, w, cx);
                })))
                .when(has_path, |menu| {
                    menu.child(item("tab-ctx-copypath", "复制文件路径", Box::new(move |this, _, cx| {
                        if let Some(path) = this.tabs.get(idx).and_then(|t| t.path.as_ref()) {
                            cx.write_to_clipboard(ClipboardItem::new_string(
                                path.to_string_lossy().into_owned(),
                            ));
                            this.status_notice = Some("已复制文件路径".to_string());
                        }
                    })))
                    .child(item("tab-ctx-reveal", "打开所在文件夹", Box::new(move |this, _, cx| {
                        this.reveal_tab_in_explorer(idx, cx);
                    })))
                }),
        )
    }

    fn render_file_menu_popover(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        if !self.show_file_menu {
            return None;
        }
        let p = self.palette;
        let item = |id: &'static str,
                    label: &'static str,
                    shortcut: &'static str,
                    handler: Box<dyn Fn(&mut Self, &mut Window, &mut Context<Self>)>| {
            div()
                .id(id)
                .flex()
                .items_center()
                .justify_between()
                .px_3()
                .py_1p5()
                .rounded_sm()
                .text_xs()
                .text_color(p.fg)
                .cursor_pointer()
                .hover(move |s| s.bg(p.tab_hover_bg))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.show_file_menu = false;
                    handler(this, window, cx);
                    cx.notify();
                }))
                .child(label)
                .child(div().text_color(p.muted).child(shortcut))
        };

        Some(
            div()
                .absolute()
                .left_3()
                .top(px(72.0))
                .w(px(220.0))
                .p_1()
                .rounded_lg()
                .bg(p.panel_bg)
                .border_1()
                .border_color(p.border)
                .shadow_lg()
                .on_mouse_down(MouseButton::Left, |_, _, cx| {
                    cx.stop_propagation();
                })
                .flex()
                .flex_col()
                .child(item("file-new", "新建标签页", "Ctrl+N", Box::new(|this, w, cx| {
                    this.new_untitled_tab(w, cx);
                })))
                .child(item("file-open", "打开...", "Ctrl+O", Box::new(|this, w, cx| {
                    this.open_file_dialog(w, cx);
                })))
                .child(item("file-save", "保存", "Ctrl+S", Box::new(|this, w, cx| {
                    this.save_active_tab(false, w, cx);
                })))
                .child(item("file-save-as", "另存为...", "Ctrl+Shift+S", Box::new(|this, w, cx| {
                    this.save_active_tab(true, w, cx);
                })))
                .child(div().h(px(1.0)).my_1().bg(p.border))
                .child(item("file-print", "打印 / 导出 PDF...", "Ctrl+P", Box::new(|this, _, cx| {
                    this.trigger_print_active(cx);
                })))
                .child(item("file-close-tab", "关闭标签页", "Ctrl+W", Box::new(|this, w, cx| {
                    let idx = this.active_tab;
                    this.close_tab(idx, w, cx);
                })))
                .child(item("file-exit", "退出", "Alt+F4", Box::new(|this, w, cx| {
                    this.save_state_sync_on_exit(w, cx);
                    cx.quit();
                }))),
        )
    }

    fn render_edit_menu_popover(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        if !self.show_edit_menu {
            return None;
        }
        let p = self.palette;
        let item = |id: &'static str,
                    label: &'static str,
                    shortcut: &'static str,
                    handler: Box<dyn Fn(&mut Self, &mut Window, &mut Context<Self>)>| {
            div()
                .id(id)
                .flex()
                .items_center()
                .justify_between()
                .px_3()
                .py_1p5()
                .rounded_sm()
                .text_xs()
                .text_color(p.fg)
                .cursor_pointer()
                .hover(move |s| s.bg(p.tab_hover_bg))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.show_edit_menu = false;
                    handler(this, window, cx);
                    cx.notify();
                }))
                .child(label)
                .child(div().text_color(p.muted).child(shortcut))
        };

        Some(
            div()
                .absolute()
                .left(px(72.0))
                .top(px(72.0))
                .w(px(210.0))
                .p_1()
                .rounded_lg()
                .bg(p.panel_bg)
                .border_1()
                .border_color(p.border)
                .shadow_lg()
                .on_mouse_down(MouseButton::Left, |_, _, cx| {
                    cx.stop_propagation();
                })
                .flex()
                .flex_col()
                .child(item("edit-nav-back", "后退", "Alt+←", Box::new(|this, w, cx| {
                    this.nav_back(w, cx);
                })))
                .child(item("edit-nav-forward", "前进", "Alt+→", Box::new(|this, w, cx| {
                    this.nav_forward(w, cx);
                })))
                .child(div().h(px(1.0)).my_1().bg(p.border))
                .child(item("edit-undo", "撤销", "Ctrl+Z", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_undo(cx));
                    }
                })))
                .child(item("edit-redo", "重做", "Ctrl+Y", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_redo(cx));
                    }
                })))
                .child(div().h(px(1.0)).my_1().bg(p.border))
                .child(item("edit-cut", "剪切", "Ctrl+X", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_cut(cx));
                    }
                })))
                .child(item("edit-copy", "复制", "Ctrl+C", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_copy(cx));
                    }
                })))
                .child(item("edit-paste", "粘贴", "Ctrl+V", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_paste(cx));
                    }
                })))
                .child(div().h(px(1.0)).my_1().bg(p.border))
                .child(item("edit-find", "查找...", "Ctrl+F", Box::new(|this, w, cx| {
                    this.open_find_bar(false, w, cx);
                })))
                .child(item("edit-replace", "替换...", "Ctrl+H", Box::new(|this, w, cx| {
                    this.open_find_bar(true, w, cx);
                })))
                .child(item("edit-goto", "转到...", "Ctrl+G", Box::new(|this, w, cx| {
                    this.open_goto_line(w, cx);
                })))
                .child(div().h(px(1.0)).my_1().bg(p.border))
                .child(item("edit-select-all", "全选", "Ctrl+A", Box::new(|this, _, cx| {
                    if let Some(TabBody::Text(ed)) = this.tabs.get(this.active_tab).map(|t| &t.body) {
                        ed.update(cx, |ed, cx| ed.action_select_all(cx));
                    }
                })))
                .child(item("edit-datetime", "时间/日期", "F5", Box::new(|this, _, cx| {
                    this.insert_datetime_at_cursor(cx);
                }))),
        )
    }

    fn render_close_confirm_modal(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let idx = self.pending_close_tab_idx?;
        let tab = self.tabs.get(idx)?;
        let p = self.palette;
        let title = tab.title.clone();

        Some(
            div()
                .absolute()
                .inset_0()
                .flex()
                .items_center()
                .justify_center()
                .bg(gpui::rgba(0x00000066))
                .child(
                    div()
                        .w(px(360.0))
                        .p_4()
                        .rounded_lg()
                        .bg(p.panel_bg)
                        .border_1()
                        .border_color(p.border)
                        .shadow_lg()
                        .flex()
                        .flex_col()
                        .gap_3()
                        .child(
                            div()
                                .text_sm()
                                .font_weight(FontWeight::BOLD)
                                .text_color(p.fg)
                                .child("保存更改？"),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(p.muted)
                                .child(format!("文件“{title}”有未保存的修改，关闭前是否保存？")),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_end()
                                .gap_2()
                                .child(self.toolbar_button("close-cancel-btn", "取消", cx.listener(
                                    |this, _, _, cx| {
                                        this.pending_close_tab_idx = None;
                                        cx.notify();
                                    },
                                )))
                                .child(self.toolbar_button("close-discard-btn", "放弃更改", cx.listener(
                                    move |this, _, window, cx| {
                                        this.force_close_tab(idx, window, cx);
                                    },
                                )))
                                .child(
                                    div()
                                        .id("close-save-btn")
                                        .px_3()
                                        .py_1()
                                        .rounded_md()
                                        .text_xs()
                                        .bg(p.accent)
                                        .text_color(rgb(0xffffff))
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.active_tab = idx;
                                            this.save_active_tab(false, window, cx);
                                            this.force_close_tab(idx, window, cx);
                                        }))
                                        .child("保存并关闭"),
                                ),
                        ),
                ),
        )
    }
}

impl Render for StxtApp {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let font_family = SharedString::from(self.config.font_family.clone());

        div()
            .id("Stxt-root")
            .relative()
            .flex()
            .flex_col()
            .size_full()
            .bg(p.bg)
            .text_color(p.fg)
            .font_family(font_family)
            .on_drop(cx.listener(Self::on_drop_files))
            .on_mouse_move(cx.listener(Self::on_root_mouse_move))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::on_root_mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::on_root_mouse_up))
            .on_action(cx.listener(|this, _: &AppNewTab, window, cx| {
                this.new_untitled_tab(window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppOpenFile, window, cx| {
                this.open_file_dialog(window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppSaveFile, window, cx| {
                this.save_active_tab(false, window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppSaveFileAs, window, cx| {
                this.save_active_tab(true, window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppCloseTab, window, cx| {
                let idx = this.active_tab;
                this.close_tab(idx, window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppNavBack, window, cx| {
                this.nav_back(window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppNavForward, window, cx| {
                this.nav_forward(window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppNextTab, window, cx| {
                this.switch_tab_relative(1, window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppPrevTab, window, cx| {
                this.switch_tab_relative(-1, window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppPdfPrevPage, _, cx| {
                if let Some(TabBody::Pdf(pv)) =
                    this.tabs.get(this.active_tab).map(|t| &t.body)
                {
                    let pv = pv.clone();
                    let page = pv.read(cx).current_page.saturating_sub(1);
                    pv.update(cx, |pv, cx| pv.goto_page(page, cx));
                }
            }))
            .on_action(cx.listener(|this, _: &AppPdfNextPage, _, cx| {
                if let Some(TabBody::Pdf(pv)) =
                    this.tabs.get(this.active_tab).map(|t| &t.body)
                {
                    let pv = pv.clone();
                    let page = pv.read(cx).current_page.saturating_add(1);
                    pv.update(cx, |pv, cx| pv.goto_page(page, cx));
                }
            }))
            .on_action(cx.listener(|this, _: &AppZoomIn, window, cx| {
                this.adjust_font_size(Some(1.5), window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppZoomOut, window, cx| {
                this.adjust_font_size(Some(-1.5), window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppZoomReset, window, cx| {
                this.adjust_font_size(None, window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppToggleTheme, window, cx| {
                this.cycle_theme(window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppFind, window, cx| {
                this.open_find_bar(false, window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppReplace, window, cx| {
                this.open_find_bar(true, window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppGotoLine, window, cx| {
                this.open_goto_line(window, cx);
            }))
            .on_action(cx.listener(|this, _: &AppInsertDateTime, _, cx| {
                this.insert_datetime_at_cursor(cx);
            }))
            .on_action(cx.listener(|this, _: &AppPrint, _, cx| {
                this.trigger_print_active(cx);
            }))
            .on_mouse_down(
                MouseButton::Navigate(NavigationDirection::Back),
                cx.listener(|this, _, window, cx| {
                    this.nav_back(window, cx);
                }),
            )
            .on_mouse_down(
                MouseButton::Navigate(NavigationDirection::Forward),
                cx.listener(|this, _, window, cx| {
                    this.nav_forward(window, cx);
                }),
            )
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                if this.editor_context_menu_pos.is_some()
                    || this.tab_context_menu.is_some()
                    || this.show_file_menu
                    || this.show_edit_menu
                    || this.show_settings_menu
                    || this.show_encoding_menu
                {
                    this.editor_context_menu_pos = None;
                    this.tab_context_menu = None;
                    this.show_file_menu = false;
                    this.show_edit_menu = false;
                    this.show_settings_menu = false;
                    this.show_encoding_menu = false;
                    cx.notify();
                }
            }))
            .child(self.render_tab_bar(cx))
            .child(self.render_top_action_bar(cx))
            .children(self.render_external_change_banner(cx))
            .children(self.render_mojibake_banner(cx))
            .child(self.render_main_workspace(cx))
            .child(self.render_status_bar(cx))
            .children(self.render_file_menu_popover(cx))
            .children(self.render_edit_menu_popover(cx))
            .children(self.render_encoding_popover(cx))
            .children(self.render_settings_popover(cx))
            .children(self.render_find_replace_bar(cx))
            .children(self.render_goto_line_modal(cx))
            .children(self.render_editor_context_menu(cx))
            .children(self.render_tab_context_menu(cx))
            .children(self.render_close_confirm_modal(cx))
    }
}
