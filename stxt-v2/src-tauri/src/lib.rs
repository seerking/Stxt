pub mod error;
pub mod fs_ops;
pub mod github_sync;
#[cfg(test)]
mod integration_tests;
pub mod logging;
pub mod local_media;
pub mod search;
pub mod sftp;
pub mod ssh;
pub mod ssh_vault;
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

/// 导出诊断文本（版本/平台/日志尾部），前端复制到剪贴板。
/// 日志只含事件与错误码，不含文件内容与凭证。
#[tauri::command]
fn export_diagnostics(app: tauri::AppHandle) -> Result<String, error::AppError> {
    let (dir, portable) = storage::resolve_data_dir(&app)?;
    logging::init(&dir);
    logging::log_event("info", "diagnostics_export", "");
    Ok(logging::diagnostics_text(portable))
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
        .setup(|app| {
            if let Ok((dir, _)) = storage::resolve_data_dir(app.handle()) {
                logging::init(&dir);
            }
            Ok(())
        })
        .manage(updater::UpdateState::default())
        .manage(local_media::MediaRegistry::new())
        .manage(sftp::SftpState::default())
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
        .manage(ssh::SshState::default())
        .invoke_handler(tauri::generate_handler![
            get_app_version,
            get_cli_files,
            export_diagnostics,
            ssh::ssh_vault_status,
            ssh::ssh_vault_init,
            ssh::ssh_vault_unlock,
            ssh::ssh_vault_lock,
            ssh::ssh_vault_export_raw,
            ssh::ssh_vault_import_raw,
            github_sync::github_device_start,
            github_sync::github_device_poll,
            github_sync::github_fetch_user,
            github_sync::github_gist_check,
            github_sync::github_gist_backup,
            github_sync::github_gist_restore,
            github_sync::github_gist_delete,
            ssh::ssh_list_hosts,
            ssh::ssh_save_host,
            ssh::ssh_delete_host,
            ssh::ssh_open,
            ssh::ssh_write,
            ssh::ssh_resize,
            ssh::ssh_exec_once,
            ssh::ssh_close,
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
            search::search_in_folder,
            search::cancel_search,
            search::replace_in_folder,
            local_media::resolve_image_media,
            local_media::resolve_pdf_media,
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
            win_integration::uninstall_windows_integration,
            sftp::sftp_vault_status,
            sftp::sftp_vault_init,
            sftp::sftp_vault_unlock,
            sftp::sftp_vault_lock,
            sftp::sftp_vault_change_password,
            sftp::sftp_vault_reset,
            sftp::sftp_list_sites,
            sftp::sftp_save_site,
            sftp::sftp_delete_site,
            sftp::sftp_list_known_hosts,
            sftp::sftp_remove_known_host,
            sftp::sftp_clear_known_hosts,
            sftp::sftp_local_roots,
            sftp::sftp_local_list_dir,
            sftp::sftp_local_create_dir,
            sftp::sftp_local_create_file,
            sftp::sftp_local_rename,
            sftp::sftp_local_delete,
            sftp::sftp_local_reveal,
            sftp::sftp_connect,
            sftp::sftp_disconnect,
            sftp::sftp_list_dir,
            sftp::sftp_stat,
            sftp::sftp_create_dir,
            sftp::sftp_create_file,
            sftp::sftp_rename,
            sftp::sftp_delete,
            sftp::sftp_chmod,
            sftp::sftp_read_text_file,
            sftp::sftp_write_text_file,
            sftp::sftp_read_image_file,
            sftp::sftp_read_pdf_file,
            sftp::sftp_list_sibling_images,
            sftp::sftp_enqueue_transfer,
            sftp::sftp_pause_transfer,
            sftp::sftp_resume_transfer,
            sftp::sftp_cancel_transfer,
            sftp::sftp_retry_transfer,
            sftp::sftp_clear_finished_transfers,
            sftp::sftp_resolve_conflict,
            sftp::sftp_set_max_concurrency,
            sftp::sftp_list_transfers
        ])
}
