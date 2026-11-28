use crate::markdown::prepare_html_preview;
use crate::session::app_data_dir;
use anyhow::Result;
use gpui::{Bounds, Pixels, Window};
use std::path::Path;
use wry::dpi::{LogicalPosition, LogicalSize};
use wry::{Rect, WebContext, WebView, WebViewBuilder};

/// 懒加载、全应用复用的单实例 WebView2 预览宿主。
/// 绝不在启动时创建；仅在用户打开 MD/HTML 预览时创建一次，并在所有标签页间复用。
pub struct PreviewHost {
    _web_context: WebContext,
    webview: WebView,
    visible: bool,
    last_bounds: Option<Bounds<Pixels>>,
}

impl PreviewHost {
    pub fn new(window: &Window, initial_bounds: Bounds<Pixels>) -> Result<Self> {
        let data_dir = app_data_dir().join("webview2_data");
        let _ = std::fs::create_dir_all(&data_dir);
        let mut web_context = WebContext::new(Some(data_dir));
        let rect = gpui_bounds_to_wry_rect(initial_bounds);

        let webview = WebViewBuilder::new_with_web_context(&mut web_context)
            .with_bounds(rect)
            .with_visible(true)
            .with_focused(false)
            .with_html("<!DOCTYPE html><html><body style='margin:0;background:transparent;'></body></html>")
            .build_as_child(window)?;

        Ok(Self {
            _web_context: web_context,
            webview,
            visible: true,
            last_bounds: Some(initial_bounds),
        })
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
        let _ = self.webview.set_visible(visible);
        self.visible = visible;
    }

    pub fn load_html(&self, html: &str) {
        let _ = self.webview.load_html(html);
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
                let nonce = crate::session::unix_now_secs();
                let url = format!("file:///{url_escaped}?v={nonce}");
                let _ = self.webview.load_url(&url);
                return;
            }
        }
        let _ = self.webview.load_html(&prepared);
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
