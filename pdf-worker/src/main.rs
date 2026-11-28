use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{render, PixmapSettings, RenderCache, RenderSettings};
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum Request {
    Open { path: String },
    Render { page: usize, scale: f32 },
    Quit,
}

#[derive(Serialize)]
struct OpenResponse {
    ok: bool,
    pages: usize,
    engine: String,
    sizes: Vec<[f32; 2]>,
    error: Option<String>,
}

#[derive(Serialize)]
struct RenderHeader {
    ok: bool,
    page: usize,
    width: u32,
    height: u32,
    byte_len: usize,
    error: Option<String>,
}

enum LoadedDoc {
    MuPdfCli {
        mutool_path: PathBuf,
        pdf_path: PathBuf,
        pages: usize,
    },
    Hayro {
        pdf: Pdf,
    },
}

fn find_mutool() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let local = dir.join("mutool.exe");
            if local.exists() {
                return Some(local);
            }
        }
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join("mutool.exe");
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

fn open_with_mutool(mutool: &Path, pdf_path: &Path) -> Option<(usize, Vec<[f32; 2]>)> {
    let out = Command::new(mutool)
        .args(["info", "-M"])
        .arg(pdf_path)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut pages = 0usize;
    for line in text.lines() {
        if let Some(rest) = line.trim().strip_prefix("Pages:") {
            if let Ok(n) = rest.trim().parse::<usize>() {
                pages = n;
                break;
            }
        }
    }
    if pages == 0 {
        return None;
    }
    let sizes = vec![[595.0, 842.0]; pages];
    Some((pages, sizes))
}

fn render_with_mutool(mutool: &Path, pdf_path: &Path, page: usize, scale: f32) -> Result<(u32, u32, Vec<u8>), String> {
    let dpi = (72.0 * scale.clamp(0.4, 4.0)).round() as u32;
    let page_1based = (page + 1).to_string();
    let out = Command::new(mutool)
        .args([
            "draw",
            "-q",
            "-F",
            "png",
            "-r",
            &dpi.to_string(),
            "-o",
            "-",
        ])
        .arg(pdf_path)
        .arg(&page_1based)
        .output()
        .map_err(|e| format!("mutool exec failed: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "mutool failed: {}",
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    let img = image::load_from_memory_with_format(&out.stdout, image::ImageFormat::Png)
        .map_err(|e| format!("png decode failed: {e}"))?
        .into_rgba8();
    let w = img.width();
    let h = img.height();
    let mut bgra = img.into_raw();
    for px in bgra.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
    Ok((w, h, bgra))
}

fn render_with_hayro(pdf: &Pdf, page_idx: usize, scale: f32) -> Result<(u32, u32, Vec<u8>), String> {
    let pages = pdf.pages();
    let page = pages
        .get(page_idx)
        .ok_or_else(|| format!("page {page_idx} out of range"))?;
    let clamped_scale = scale.clamp(0.4, 4.0);
    let cache = RenderCache::new();
    let interpreter_settings = InterpreterSettings::default();
    let render_settings = RenderSettings::default();
    let pixmap_settings = PixmapSettings {
        x_scale: clamped_scale,
        y_scale: clamped_scale,
        bg_color: WHITE,
    };
    let pixmap = render(
        page,
        &cache,
        &interpreter_settings,
        &render_settings,
        &pixmap_settings,
    );
    let w = pixmap.width() as u32;
    let h = pixmap.height() as u32;
    let mut bgra = Vec::with_capacity((w * h * 4) as usize);
    for px in pixmap.data() {
        bgra.push(px.b);
        bgra.push(px.g);
        bgra.push(px.r);
        bgra.push(px.a);
    }
    Ok((w, h, bgra))
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut out = io::BufWriter::new(stdout.lock());
    let mut doc: Option<LoadedDoc> = None;

    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Request = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                let resp = OpenResponse {
                    ok: false,
                    pages: 0,
                    engine: "none".to_string(),
                    sizes: vec![],
                    error: Some(format!("invalid request: {e}")),
                };
                let _ = serde_json::to_writer(&mut out, &resp);
                let _ = out.write_all(b"\n");
                let _ = out.flush();
                continue;
            }
        };

        match req {
            Request::Quit => break,
            Request::Open { path } => {
                let p = PathBuf::from(&path);
                let resp = if let Some(mutool) = find_mutool() {
                    if let Some((pages, sizes)) = open_with_mutool(&mutool, &p) {
                        doc = Some(LoadedDoc::MuPdfCli {
                            mutool_path: mutool,
                            pdf_path: p,
                            pages,
                        });
                        OpenResponse {
                            ok: true,
                            pages,
                            engine: "MuPDF".to_string(),
                            sizes,
                            error: None,
                        }
                    } else {
                        open_hayro(&p, &mut doc)
                    }
                } else {
                    open_hayro(&p, &mut doc)
                };
                let _ = serde_json::to_writer(&mut out, &resp);
                let _ = out.write_all(b"\n");
                let _ = out.flush();
            }
            Request::Render { page, scale } => {
                let result = match &doc {
                    Some(LoadedDoc::MuPdfCli {
                        mutool_path,
                        pdf_path,
                        pages,
                    }) => {
                        if page >= *pages {
                            Err(format!("page {page} >= {pages}"))
                        } else {
                            render_with_mutool(mutool_path, pdf_path, page, scale)
                        }
                    }
                    Some(LoadedDoc::Hayro { pdf }) => render_with_hayro(pdf, page, scale),
                    None => Err("no document opened".to_string()),
                };

                match result {
                    Ok((w, h, bgra)) => {
                        let hdr = RenderHeader {
                            ok: true,
                            page,
                            width: w,
                            height: h,
                            byte_len: bgra.len(),
                            error: None,
                        };
                        let _ = serde_json::to_writer(&mut out, &hdr);
                        let _ = out.write_all(b"\n");
                        let _ = out.write_all(&bgra);
                        let _ = out.flush();
                    }
                    Err(e) => {
                        let hdr = RenderHeader {
                            ok: false,
                            page,
                            width: 0,
                            height: 0,
                            byte_len: 0,
                            error: Some(e),
                        };
                        let _ = serde_json::to_writer(&mut out, &hdr);
                        let _ = out.write_all(b"\n");
                        let _ = out.flush();
                    }
                }
            }
        }
    }
}

fn open_hayro(path: &Path, doc: &mut Option<LoadedDoc>) -> OpenResponse {
    match std::fs::read(path) {
        Ok(bytes) => {
            let data = Arc::new(bytes);
            match Pdf::new(data) {
                Ok(pdf) => {
                    let sizes: Vec<[f32; 2]> = pdf
                        .pages()
                        .iter()
                        .map(|p| {
                            let (w, h) = p.render_dimensions();
                            [w, h]
                        })
                        .collect();
                    let pages = sizes.len();
                    *doc = Some(LoadedDoc::Hayro { pdf });
                    OpenResponse {
                        ok: true,
                        pages,
                        engine: "PDF Worker (Hayro)".to_string(),
                        sizes,
                        error: None,
                    }
                }
                Err(e) => OpenResponse {
                    ok: false,
                    pages: 0,
                    engine: "none".to_string(),
                    sizes: vec![],
                    error: Some(format!("PDF 解析失败：{e:?}")),
                },
            }
        }
        Err(e) => OpenResponse {
            ok: false,
            pages: 0,
            engine: "none".to_string(),
            sizes: vec![],
            error: Some(format!("读取 PDF 失败：{e}")),
        },
    }
}
