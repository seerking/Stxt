#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    stxt_v2::build_app()
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
