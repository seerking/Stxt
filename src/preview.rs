use crate::markdown::prepare_html_preview;
use crate::session::app_data_dir;
use anyhow::Result;
use gpui::{Bounds, Pixels, Window};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use serde::Deserialize;
use std::path::Path;
use std::sync::mpsc;
use wry::dpi::{LogicalPosition, LogicalSize};
use wry::{Rect, WebContext, WebView, WebViewBuilder};

#[cfg(windows)]
extern "system" {
    fn GetFocus() -> isize;
    fn SetFocus(hwnd: isize) -> isize;
}

/// WebView2 富文本编辑器通过 `window.ipc.postMessage` 发回主应用的事件
#[derive(Debug, Clone)]
pub enum PreviewIpcEvent {
    ContentChanged {
        tab_id: String,
        content: String,
    },
    SaveRequested {
        tab_id: String,
    },
    PasteImage {
        tab_id: String,
        mime: String,
        base64_data: String,
    },
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum RawIpcMessage {
    Change {
        tab_id: String,
        content: String,
    },
    Save {
        tab_id: String,
    },
    PasteImage {
        tab_id: String,
        mime: String,
        base64_data: String,
    },
}

/// 懒加载、全应用复用的单实例 WebView2 预览与富文本宿主。
/// 绝不在启动时创建；仅在用户打开 MD/HTML/CSV 预览或富文本时创建一次，并在所有标签页间复用。
pub struct PreviewHost {
    webview: WebView,
    _web_context: WebContext,
    parent_hwnd: Option<isize>,
    visible: bool,
    last_bounds: Option<Bounds<Pixels>>,
}

impl PreviewHost {
    pub fn new(
        window: &Window,
        initial_bounds: Bounds<Pixels>,
        ipc_tx: mpsc::Sender<PreviewIpcEvent>,
    ) -> Result<Self> {
        let parent_hwnd = extract_win32_hwnd(window);
        let data_dir = app_data_dir().join("webview2_data");
        let _ = std::fs::create_dir_all(&data_dir);
        let mut web_context = WebContext::new(Some(data_dir));
        let rect = gpui_bounds_to_wry_rect(initial_bounds);

        let webview = WebViewBuilder::new_with_web_context(&mut web_context)
            .with_bounds(rect)
            .with_visible(true)
            .with_focused(false)
            .with_ipc_handler(move |req| {
                if let Ok(msg) = serde_json::from_str::<RawIpcMessage>(req.body()) {
                    let ev = match msg {
                        RawIpcMessage::Change { tab_id, content } => {
                            PreviewIpcEvent::ContentChanged { tab_id, content }
                        }
                        RawIpcMessage::Save { tab_id } => PreviewIpcEvent::SaveRequested { tab_id },
                        RawIpcMessage::PasteImage {
                            tab_id,
                            mime,
                            base64_data,
                        } => PreviewIpcEvent::PasteImage {
                            tab_id,
                            mime,
                            base64_data,
                        },
                    };
                    let _ = ipc_tx.send(ev);
                }
            })
            .with_html(
                "<!DOCTYPE html><html><body style='margin:0;background:transparent;'></body></html>",
            )
            .build_as_child(window)?;

        let host = Self {
            _web_context: web_context,
            webview,
            parent_hwnd,
            visible: true,
            last_bounds: Some(initial_bounds),
        };
        // 防止 WebView2 创建瞬间抢占父窗口 Win32 键盘焦点
        host.restore_parent_focus();
        Ok(host)
    }

    /// 将 Win32 原生键盘与中文 IME 焦点归还给 GPUI 主窗口（解决双栏预览或切换标签后无法输入的问题）
    pub fn restore_parent_focus(&self) {
        #[cfg(windows)]
        if let Some(hwnd) = self.parent_hwnd {
            unsafe {
                if GetFocus() != hwnd {
                    SetFocus(hwnd);
                }
            }
        }
    }

    pub fn set_bounds(&mut self, bounds: Bounds<Pixels>) {
        if self.last_bounds == Some(bounds) {
            return;
        }
        let rect = gpui_bounds_to_wry_rect(bounds);
        let _ = self.webview.set_bounds(rect);
        self.last_bounds = Some(bounds);
    }

    pub fn set_visible(&mut self, visible: bool) {
        if self.visible == visible {
            return;
        }
        if !visible {
            // 隐藏 WebView2 子窗口前先归还 Win32 焦点，避免焦点落空导致所有标签页均无法键入
            self.restore_parent_focus();
        }
        let _ = self.webview.set_visible(visible);
        self.visible = visible;
        if !visible {
            self.restore_parent_focus();
        }
    }

    pub fn load_html(&self, html: &str) {
        let _ = self.webview.load_html(html);
    }

    pub fn eval_js(&self, script: &str) {
        let _ = self.webview.evaluate_script(script);
    }

    /// 加载 HTML 文档：若关联了本地文件，写入带 <base href="file:///.../"> 的预览文件并以 file:/// 加载，
    /// 从而完整支持相对路径 CSS/JS/图片与脚本执行。
    pub fn load_local_html(&self, raw_html: &str, source_path: Option<&Path>) {
        let base_dir = source_path.and_then(|p| p.parent());
        let prepared = prepare_html_preview(raw_html, base_dir);

        if base_dir.is_some() {
            let preview_dir = app_data_dir().join("preview");
            let _ = std::fs::create_dir_all(&preview_dir);
            let preview_file = preview_dir.join("live_preview.html");
            if std::fs::write(&preview_file, prepared.as_bytes()).is_ok() {
                let mut url_path = preview_file.to_string_lossy().replace('\\', "/");
                if let Some(stripped) = url_path.strip_prefix("//?/") {
                    url_path = stripped.to_string();
                }
                let url_escaped = url_path
                    .replace('%', "%25")
                    .replace(' ', "%20")
                    .replace('#', "%23");
                static NONCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
                let nonce = NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let url = format!("file:///{url_escaped}?v={nonce}");
                let _ = self.webview.load_url(&url);
                return;
            }
        }
        let _ = self.webview.load_html(&prepared);
    }
}

fn extract_win32_hwnd(window: &Window) -> Option<isize> {
    let handle = HasWindowHandle::window_handle(window).ok()?;
    match handle.as_raw() {
        RawWindowHandle::Win32(h) => Some(h.hwnd.get()),
        _ => None,
    }
}

fn gpui_bounds_to_wry_rect(bounds: Bounds<Pixels>) -> Rect {
    let x = f32::from(bounds.origin.x).max(0.0) as f64;
    let y = f32::from(bounds.origin.y).max(0.0) as f64;
    let w = f32::from(bounds.size.width).max(1.0) as f64;
    let h = f32::from(bounds.size.height).max(1.0) as f64;
    Rect {
        position: LogicalPosition::new(x, y).into(),
        size: LogicalSize::new(w, h).into(),
    }
}
