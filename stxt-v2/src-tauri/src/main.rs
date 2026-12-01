#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use chardetng::EncodingDetector;
use encoding_rs::{Encoding, GB18030, GBK, UTF_8};
use serde::Serialize;
use std::fs;

#[derive(Serialize)]
struct FileReadResult {
    content: String,
    encoding: String,
}

#[tauri::command]
fn read_text_file(path: String) -> Result<FileReadResult, String> {
    let bytes = fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
    if bytes.is_empty() {
        return Ok(FileReadResult {
            content: String::new(),
            encoding: "UTF-8".to_string(),
        });
    }

    // 优先检测 UTF-8 BOM 或合法 UTF-8
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let (text, _, _) = UTF_8.decode(&bytes[3..]);
        return Ok(FileReadResult {
            content: text.into_owned(),
            encoding: "UTF-8".to_string(),
        });
    }
    if let Ok(s) = std::str::from_utf8(&bytes) {
        return Ok(FileReadResult {
            content: s.to_string(),
            encoding: "UTF-8".to_string(),
        });
    }

    let mut detector = EncodingDetector::new();
    detector.feed(&bytes, true);
    let enc = detector.guess(None, true);
    let (text, _, _) = enc.decode(&bytes);
    Ok(FileReadResult {
        content: text.into_owned(),
        encoding: enc.name().to_string(),
    })
}

#[tauri::command]
fn write_text_file(path: String, content: String, encoding: String) -> Result<(), String> {
    let enc: &'static Encoding = match encoding.to_uppercase().as_str() {
        "GBK" => GBK,
        "GB18030" => GB18030,
        _ => UTF_8,
    };
    let (bytes, _, _) = enc.encode(&content);
    fs::write(&path, &bytes).map_err(|e| format!("保存文件失败: {e}"))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![read_text_file, write_text_file])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
