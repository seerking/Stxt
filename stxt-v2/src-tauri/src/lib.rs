pub mod fs_ops;
pub mod local_media;
pub mod storage;
pub mod updater;
pub mod win_integration;

use std::path::{Path, PathBuf};

pub fn resolve_cli_path(arg: &str, base_dir: Option<&Path>) -> Option<String> {
    if arg.is_empty() || arg.starts_with('-') {
        return None;
    }
    let raw = Path::new(arg);
    let candidate: PathBuf = if raw.is_absolute() {
        raw.to_path_buf()
    } else if let Some(cwd) = base_dir {
        cwd.join(raw)
    } else {
        raw.to_path_buf()
    };
    if candidate.is_file() {
        Some(candidate.to_string_lossy().into_owned())
    } else {
        None
    }
}

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
fn get_cli_files() -> Vec<String> {
    let cwd = std::env::current_dir().ok();
    std::env::args_os()
        .skip(1)
        .filter_map(|arg| {
            let s = arg.to_string_lossy();
            resolve_cli_path(&s, cwd.as_deref())
        })
        .collect()
}

pub fn build_app() -> tauri::Builder<tauri::Wry> {
    use tauri::{Emitter, Manager};
    tauri::Builder::default()
        .manage(updater::UpdateState::default())
        .manage(local_media::MediaRegistry::new())
        .register_asynchronous_uri_scheme_protocol(
            "stxt-local",
            local_media::handle_local_media_protocol,
        )
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let cwd_path = PathBuf::from(cwd);
            let files: Vec<String> = argv
                .into_iter()
                .skip(1)
                .filter_map(|arg| resolve_cli_path(&arg, Some(cwd_path.as_path())))
                .collect();
            if !files.is_empty() {
                let _ = app.emit("single-instance-files", files);
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            get_app_version,
            get_cli_files,
            fs_ops::stat_file,
            fs_ops::read_text_file,
            fs_ops::read_text_file_with_encoding,
            fs_ops::write_text_file,
            fs_ops::read_image_file,
            fs_ops::list_sibling_images,
            fs_ops::import_custom_font,
            fs_ops::list_custom_fonts,
            fs_ops::read_custom_font_data,
            fs_ops::delete_custom_font,
            local_media::resolve_image_media,
            local_media::resolve_custom_font_url,
            storage::get_data_dir_info,
            storage::load_app_store,
            storage::save_app_store,
            storage::save_draft,
            storage::delete_draft,
            storage::list_drafts,
            updater::check_update,
            updater::get_pending_update_progress,
            updater::pause_update,
            updater::cancel_update,
            updater::install_update,
            win_integration::open_external_url,
            win_integration::install_windows_integration,
            win_integration::uninstall_windows_integration
        ])
}
