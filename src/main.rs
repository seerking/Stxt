#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod document;
mod editor_view;
pub use stxt_core::encoding;
pub use stxt_core::file_type;
mod image_viewer;
mod markdown;
mod navigation;
mod os_integration;
mod preview;
mod rich_editor;
mod session;
mod theme;
mod tools;
mod updater;

use app::{register_app_keybindings, StxtApp};
use editor_view::register_editor_keybindings;
use gpui::{point, px, size, App, AppContext, Application, Bounds, WindowBounds, WindowOptions};
use session::{load_config, load_session};
use std::borrow::Cow;
use std::path::PathBuf;

fn main() {
    let cli_files: Vec<PathBuf> = std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .filter(|p| !p.to_string_lossy().starts_with('-'))
        .collect();

    // 第 5 步：单实例运行 —— 先 bind 抢占（< 0.05ms）；若已有实例运行则转发路径后立即退出
    let Some(single_instance_rx) = os_integration::acquire_single_instance_or_forward(&cli_files)
    else {
        return;
    };

    // GPUI 0.2.2 在 Windows 上默认用 DirectComposition (topmost=true) 会遮挡嵌套的 WebView2 子窗口，
    // 关闭 DirectComposition 后走标准 DX11 SwapChain，依然 GPU 加速且 WebView2 子窗口正常合成显示。
    #[cfg(target_os = "windows")]
    unsafe {
        std::env::set_var("GPUI_DISABLE_DIRECT_COMPOSITION", "1");
    }

    let single_instance_rx = Some(single_instance_rx);
    let config = load_config();
    let initial_session = load_session();

    Application::new().run(move |cx: &mut App| {
        // 第 6 步：启动时加载用户导入的外部字体文件
        let mut custom_font_bytes = Vec::new();
        for font_path in &config.custom_font_paths {
            if let Ok(bytes) = std::fs::read(font_path) {
                custom_font_bytes.push(Cow::Owned(bytes));
            }
        }
        if !custom_font_bytes.is_empty() {
            let _ = cx.text_system().add_fonts(custom_font_bytes);
        }

        register_app_keybindings(cx);
        register_editor_keybindings(cx);

        let bounds = if let Some(wb) = &initial_session.window_bounds {
            if wb.width >= 400.0 && wb.height >= 300.0 {
                Bounds::new(point(px(wb.x), px(wb.y)), size(px(wb.width), px(wb.height)))
            } else {
                Bounds::centered(None, size(px(1160.0), px(740.0)), cx)
            }
        } else {
            Bounds::centered(None, size(px(1160.0), px(740.0)), cx)
        };

        let window = cx
            .open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(bounds)),
                    ..Default::default()
                },
                |window, cx| {
                    cx.new(|cx| {
                        StxtApp::new(
                            config.clone(),
                            initial_session.clone(),
                            cli_files.clone(),
                            single_instance_rx,
                            window,
                            cx,
                        )
                    })
                },
            )
            .expect("failed to open Stxt window");

        let app_entity = window.update(cx, |_, _, cx| cx.entity()).unwrap();
        let _ = window.update(cx, |_, window, cx| {
            let app_weak = app_entity.downgrade();
            window.on_window_should_close(cx, move |window, cx| {
                let _ = app_weak.update(cx, |app, cx| {
                    app.save_state_sync_on_exit(window, cx);
                });
                true
            });
        });

        cx.activate(true);
        cx.on_window_closed(|cx| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
    });
}
