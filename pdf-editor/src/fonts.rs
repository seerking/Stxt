use crate::error::{PdfEditorError, Result};
use crate::types::FontSource;
use std::path::{Path, PathBuf};

/// 将 FontSource 解析为 PDFium 可直接加载的单字体 TrueType/OpenType 字节流
pub fn resolve_font_bytes(source: &FontSource) -> Result<Vec<u8>> {
    match source {
        FontSource::Bytes(bytes) => normalize_to_single_sfnt(bytes, Path::new("<memory>")),
        FontSource::FilePath(path_str) => {
            let path = PathBuf::from(path_str);
            let raw = std::fs::read(&path)?;
            normalize_to_single_sfnt(&raw, &path)
        }
        FontSource::WindowsSystem(name) => {
            let path = find_windows_system_font(name)?;
            let raw = std::fs::read(&path)?;
            normalize_to_single_sfnt(&raw, &path)
        }
    }
}

/// 在 Windows 系统字体目录中按常见中文/西文字体名或文件名查找字体
pub fn find_windows_system_font(name: &str) -> Result<PathBuf> {
    let key = name.trim().to_lowercase();

    let candidates: Vec<&str> = match key.as_str() {
        "微软雅黑" | "microsoft yahei" | "yahei" | "msyh" => {
            vec!["msyh.ttc", "msyh.ttf", "msyhl.ttc", "simhei.ttf"]
        }
        "微软雅黑粗体" | "microsoft yahei bold" | "msyhbd" => {
            vec!["msyhbd.ttc", "msyhbd.ttf", "msyh.ttc"]
        }
        "宋体" | "simsun" | "songti" => vec!["simsun.ttc", "simsun.ttf", "simsunb.ttf"],
        "黑体" | "simhei" | "heiti" => vec!["simhei.ttf"],
        "楷体" | "kaiti" | "simkai" => vec!["simkai.ttf"],
        "仿宋" | "fangsong" | "simfang" => vec!["simfang.ttf"],
        "等线" | "dengxian" | "deng" => vec!["Deng.ttf", "deng.ttf"],
        "arial" => vec!["arial.ttf"],
        "times" | "times new roman" => vec!["times.ttf"],
        _ => vec![name],
    };

    let mut search_dirs = Vec::new();
    if let Ok(windir) = std::env::var("WINDIR") {
        search_dirs.push(PathBuf::from(windir).join("Fonts"));
    } else {
        search_dirs.push(PathBuf::from(r"C:\Windows\Fonts"));
    }

    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        search_dirs.push(
            PathBuf::from(local_app_data)
                .join("Microsoft")
                .join("Windows")
                .join("Fonts"),
        );
    }

    for dir in &search_dirs {
        for candidate in &candidates {
            let p = dir.join(candidate);
            if p.is_file() {
                return Ok(p);
            }
            for ext in ["ttf", "ttc", "otf"] {
                let with_ext = dir.join(format!("{candidate}.{ext}"));
                if with_ext.is_file() {
                    return Ok(with_ext);
                }
            }
        }
    }

    Err(PdfEditorError::FontNotFound(format!(
        "Cannot locate Windows font '{name}' in {search_dirs:?}"
    )))
}

/// 若输入为 .ttc (TrueType Collection)，提取第 0 个字体为独立 .ttf；否则原样返回
fn normalize_to_single_sfnt(data: &[u8], path: &Path) -> Result<Vec<u8>> {
    if data.len() < 12 {
        return Err(PdfEditorError::InvalidFont {
            path: path.to_path_buf(),
            reason: "Font buffer smaller than 12 bytes".into(),
        });
    }

    if &data[0..4] == b"ttcf" {
        extract_ttf_from_ttc(data, 0, path)
    } else {
        Ok(data.to_vec())
    }
}

/// 纯 Rust SFNT 解析：从 .ttc 中提取指定索引的独立 .ttf 字节流
fn extract_ttf_from_ttc(ttc: &[u8], face_index: usize, path: &Path) -> Result<Vec<u8>> {
    let read_u16 = |offset: usize| -> Result<u16> {
        let slice = ttc
            .get(offset..offset + 2)
            .ok_or_else(|| PdfEditorError::InvalidFont {
                path: path.to_path_buf(),
                reason: "Unexpected EOF reading u16".into(),
            })?;
        Ok(u16::from_be_bytes([slice[0], slice[1]]))
    };
    let read_u32 = |offset: usize| -> Result<u32> {
        let slice = ttc
            .get(offset..offset + 4)
            .ok_or_else(|| PdfEditorError::InvalidFont {
                path: path.to_path_buf(),
                reason: "Unexpected EOF reading u32".into(),
            })?;
        Ok(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
    };

    let num_fonts = read_u32(8)? as usize;
    if face_index >= num_fonts {
        return Err(PdfEditorError::InvalidFont {
            path: path.to_path_buf(),
            reason: format!("TTC face index {face_index} out of bounds (total: {num_fonts})"),
        });
    }

    let font_offset = read_u32(12 + face_index * 4)? as usize;
    let sfnt_version = read_u32(font_offset)?;
    let num_tables = read_u16(font_offset + 4)? as usize;
    let search_range = read_u16(font_offset + 6)?;
    let entry_selector = read_u16(font_offset + 8)?;
    let range_shift = read_u16(font_offset + 10)?;

    struct TableRecord {
        tag: [u8; 4],
        checksum: u32,
        old_offset: usize,
        length: usize,
    }

    let mut records = Vec::with_capacity(num_tables);
    let table_dir_start = font_offset + 12;
    for i in 0..num_tables {
        let rec_off = table_dir_start + i * 16;
        let tag_slice = ttc
            .get(rec_off..rec_off + 4)
            .ok_or_else(|| PdfEditorError::InvalidFont {
                path: path.to_path_buf(),
                reason: "Unexpected EOF reading table tag".into(),
            })?;
        let tag = [tag_slice[0], tag_slice[1], tag_slice[2], tag_slice[3]];
        let checksum = read_u32(rec_off + 4)?;
        let old_offset = read_u32(rec_off + 8)? as usize;
        let length = read_u32(rec_off + 12)? as usize;
        records.push(TableRecord {
            tag,
            checksum,
            old_offset,
            length,
        });
    }

    let header_size = 12 + num_tables * 16;
    let total_tables_len: usize = records.iter().map(|r| (r.length + 3) & !3).sum();
    let mut out = Vec::with_capacity(header_size + total_tables_len);

    out.extend_from_slice(&sfnt_version.to_be_bytes());
    out.extend_from_slice(&(num_tables as u16).to_be_bytes());
    out.extend_from_slice(&search_range.to_be_bytes());
    out.extend_from_slice(&entry_selector.to_be_bytes());
    out.extend_from_slice(&range_shift.to_be_bytes());

    let mut current_data_offset = header_size;
    for rec in &records {
        out.extend_from_slice(&rec.tag);
        out.extend_from_slice(&rec.checksum.to_be_bytes());
        out.extend_from_slice(&(current_data_offset as u32).to_be_bytes());
        out.extend_from_slice(&(rec.length as u32).to_be_bytes());
        current_data_offset += (rec.length + 3) & !3;
    }

    for rec in &records {
        let end = rec
            .old_offset
            .checked_add(rec.length)
            .ok_or_else(|| PdfEditorError::InvalidFont {
                path: path.to_path_buf(),
                reason: "Table offset overflow".into(),
            })?;
        let table_data = ttc
            .get(rec.old_offset..end)
            .ok_or_else(|| PdfEditorError::InvalidFont {
                path: path.to_path_buf(),
                reason: "Table data out of bounds".into(),
            })?;
        out.extend_from_slice(table_data);
        let pad = (4 - (rec.length % 4)) % 4;
        out.resize(out.len() + pad, 0);
    }

    Ok(out)
}
