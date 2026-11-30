use crate::theme::ThemePalette;
use gpui::{
    div, img, prelude::*, px, rgb, App, Context, ObjectFit, PathPromptOptions, RenderImage,
    ScrollDelta, ScrollHandle, ScrollWheelEvent, Window,
};
use stxt_pdf_editor::{PageRotation, PdfEngine};
use image::{Frame, RgbaImage};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use smallvec::SmallVec;
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{mpsc, Arc};
use stxt_pdf_editor::RenderOptions;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[derive(Serialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum WorkerReq<'a> {
    Open { path: &'a str },
    Render { page: usize, scale: f32 },
    Quit,
}

#[derive(Deserialize)]
struct OpenResp {
    ok: bool,
    pages: usize,
    engine: String,
    sizes: Vec<[f32; 2]>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct RenderResp {
    ok: bool,
    #[allow(dead_code)]
    page: usize,
    width: u32,
    height: u32,
    byte_len: usize,
    error: Option<String>,
}

struct PdfWorkerClient {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl PdfWorkerClient {
    fn spawn() -> anyhow::Result<Self> {
        let worker_exe = locate_worker_exe()?;
        let mut cmd = Command::new(worker_exe);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            // CREATE_NO_WINDOW = 0x08000000，独立子进程静默后台运行不弹黑框
            cmd.creation_flags(0x0800_0000);
        }
        let mut child = cmd.spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow::anyhow!("worker stdin unavailable"))?;
        let stdout = BufReader::new(
            child
                .stdout
                .take()
                .ok_or_else(|| anyhow::anyhow!("worker stdout unavailable"))?,
        );
        Ok(Self {
            child,
            stdin,
            stdout,
        })
    }

    fn open(&mut self, path: &PathBuf) -> anyhow::Result<OpenResp> {
        let req = WorkerReq::Open {
            path: &path.to_string_lossy(),
        };
        serde_json::to_writer(&mut self.stdin, &req)?;
        self.stdin.write_all(b"\n")?;
        self.stdin.flush()?;

        let mut line = String::new();
        self.stdout.read_line(&mut line)?;
        let resp: OpenResp = serde_json::from_str(line.trim())?;
        Ok(resp)
    }

    fn render_page(&mut self, page: usize, scale: f32) -> anyhow::Result<(u32, u32, Vec<u8>)> {
        let req = WorkerReq::Render { page, scale };
        serde_json::to_writer(&mut self.stdin, &req)?;
        self.stdin.write_all(b"\n")?;
        self.stdin.flush()?;

        let mut line = String::new();
        self.stdout.read_line(&mut line)?;
        let hdr: RenderResp = serde_json::from_str(line.trim())?;
        if !hdr.ok {
            return Err(anyhow::anyhow!(
                "{}",
                hdr.error.unwrap_or_else(|| "render failed".to_string())
            ));
        }
        let mut buf = vec![0u8; hdr.byte_len];
        self.stdout.read_exact(&mut buf)?;
        Ok((hdr.width, hdr.height, buf))
    }
}

impl Drop for PdfWorkerClient {
    fn drop(&mut self) {
        let _ = serde_json::to_writer(&mut self.stdin, &WorkerReq::Quit);
        let _ = self.stdin.write_all(b"\n");
        let _ = self.stdin.flush();
        let _ = self.child.kill();
    }
}

enum PdfiumCmd {
    Render {
        page: usize,
        scale: f32,
        reply: mpsc::Sender<anyhow::Result<(u32, u32, Vec<u8>)>>,
    },
    Quit,
}

struct PdfiumBackend {
    tx: mpsc::Sender<PdfiumCmd>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl PdfiumBackend {
    fn open(path: &PathBuf) -> anyhow::Result<(Self, OpenResp)> {
        let path_clone = path.clone();
        let (init_tx, init_rx) = mpsc::channel::<anyhow::Result<OpenResp>>();
        let (cmd_tx, cmd_rx) = mpsc::channel::<PdfiumCmd>();

        let handle = std::thread::Builder::new()
            .name("stxt-pdfium".to_string())
            .spawn(move || {
                let engine = match PdfEngine::new() {
                    Ok(e) => e,
                    Err(e) => {
                        let _ = init_tx.send(Err(anyhow::anyhow!("PDFium 初始化失败: {e}")));
                        return;
                    }
                };
                let doc = match engine.open_file(&path_clone, None) {
                    Ok(d) => d,
                    Err(e) => {
                        let _ = init_tx.send(Err(anyhow::anyhow!("PDFium 打开失败: {e}")));
                        return;
                    }
                };
                let pages = doc.page_count();
                let mut sizes = Vec::with_capacity(pages);
                for i in 0..pages {
                    if let Ok(sz) = doc.page_size(i) {
                        sizes.push([sz.width_pt, sz.height_pt]);
                    } else {
                        sizes.push([595.0, 842.0]);
                    }
                }
                let _ = init_tx.send(Ok(OpenResp {
                    ok: true,
                    pages,
                    engine: "PDFium".to_string(),
                    sizes,
                    error: None,
                }));

                while let Ok(cmd) = cmd_rx.recv() {
                    match cmd {
                        PdfiumCmd::Render { page, scale, reply } => {
                            let opts = RenderOptions {
                                dpi: 72.0,
                                scale,
                                render_form_data: true,
                                render_annotations: true,
                            };
                            let res = doc
                                .render_page_rgba8(page, opts)
                                .map(|mut rendered| {
                                    for px in rendered.rgba8.chunks_exact_mut(4) {
                                        px.swap(0, 2);
                                    }
                                    (rendered.width, rendered.height, rendered.rgba8)
                                })
                                .map_err(|e| anyhow::anyhow!("PDFium 渲染失败: {e}"));
                            let _ = reply.send(res);
                        }
                        PdfiumCmd::Quit => break,
                    }
                }
            })?;

        let resp = init_rx
            .recv()
            .map_err(|_| anyhow::anyhow!("PDFium 后台线程意外退出"))??;

        Ok((
            Self {
                tx: cmd_tx,
                handle: Some(handle),
            },
            resp,
        ))
    }

    fn render_page(&self, page: usize, scale: f32) -> anyhow::Result<(u32, u32, Vec<u8>)> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(PdfiumCmd::Render {
                page,
                scale,
                reply: reply_tx,
            })
            .map_err(|_| anyhow::anyhow!("PDFium 后台线程已关闭"))?;
        reply_rx
            .recv()
            .map_err(|_| anyhow::anyhow!("PDFium 渲染响应超时"))?
    }
}

impl Drop for PdfiumBackend {
    fn drop(&mut self) {
        let _ = self.tx.send(PdfiumCmd::Quit);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

enum PdfBackend {
    Pdfium(PdfiumBackend),
    Worker(PdfWorkerClient),
}

impl PdfBackend {
    fn open(path: &PathBuf) -> anyhow::Result<(Self, OpenResp)> {
        if let Ok((backend, resp)) = PdfiumBackend::open(path) {
            return Ok((Self::Pdfium(backend), resp));
        }
        let mut client = PdfWorkerClient::spawn()?;
        let resp = client.open(path)?;
        if !resp.ok {
            return Err(anyhow::anyhow!(
                "{}",
                resp.error.unwrap_or_else(|| "无法打开 PDF".to_string())
            ));
        }
        Ok((Self::Worker(client), resp))
    }

    fn render_page(&mut self, page: usize, scale: f32) -> anyhow::Result<(u32, u32, Vec<u8>)> {
        match self {
            Self::Pdfium(p) => p.render_page(page, scale),
            Self::Worker(w) => w.render_page(page, scale),
        }
    }
}

fn locate_worker_exe() -> anyhow::Result<PathBuf> {
    const WORKER_NAMES: [&str; 2] = ["Stxt-pdf-worker.exe", "Stxt-pdf-worker"];
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            dirs.push(dir.to_path_buf());
            dirs.push(dir.join("bin"));
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path_var));
    }

    for dir in dirs {
        for name in WORKER_NAMES {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    Err(anyhow::anyhow!(
        "未找到 PDF 子进程 Stxt-pdf-worker.exe。请下载完整 ZIP（需同时包含 Stxt.exe 和 Stxt-pdf-worker.exe），或把 worker 放到 Stxt.exe 同目录。"
    ))
}

#[derive(Clone, Copy, Debug)]
enum PdfEditOp {
    RotateLeft(usize),
    RotateRight(usize),
    DeletePage(usize),
    MoveUp(usize),
    MoveDown(usize),
    MergeFiles(Vec<PathBuf>),
}

fn ensure_pdf_backup(path: &Path) -> anyhow::Result<()> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "document.pdf".to_string());
    let backup = path.with_file_name(format!("{name}.stxt-bak"));
    if !backup.exists() {
        std::fs::copy(path, &backup)?;
    }
    Ok(())
}

fn write_pdf_atomic(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "document.pdf".to_string());
    let tmp = path.with_file_name(format!(".{name}.stxt-tmp"));
    std::fs::write(&tmp, bytes)?;
    if std::fs::rename(&tmp, path).is_err() {
        std::fs::write(path, bytes)?;
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(())
}

/// 在后台线程中打开 PDF、执行页面操作并返回 (原始字节, 新字节)。
/// 调用方负责原子写回；原始字节用于内存级撤销。
fn apply_pdf_edit(path: &Path, op: PdfEditOp) -> anyhow::Result<(Vec<u8>, Vec<u8>)> {
    ensure_pdf_backup(path)?;
    let original = std::fs::read(path)?;
    let engine = PdfEngine::new()?;
    let mut doc = engine.open_file(path, None)?;
    let total = doc.page_count();
    match op {
        PdfEditOp::RotateLeft(page) => {
            doc.rotate_page_clockwise(page, PageRotation::Degrees270)?;
        }
        PdfEditOp::RotateRight(page) => {
            doc.rotate_page_clockwise(page, PageRotation::Degrees90)?;
        }
        PdfEditOp::DeletePage(page) => {
            if total <= 1 {
                return Err(anyhow::anyhow!("PDF 至少需要保留一页"));
            }
            doc.delete_page(page)?;
        }
        PdfEditOp::MoveUp(page) => {
            if page > 0 {
                doc.move_page(page, page - 1)?;
            }
        }
        PdfEditOp::MoveDown(page) => {
            if page + 1 < total {
                doc.move_page(page, page + 1)?;
            }
        }
        PdfEditOp::MergeFiles(extra_paths) => {
            drop(doc);
            let mut inputs: Vec<&Path> = Vec::with_capacity(1 + extra_paths.len());
            inputs.push(path);
            for p in &extra_paths {
                inputs.push(p.as_path());
            }
            let tmp_out = path.with_file_name(".stxt-merge-tmp.pdf");
            engine.merge_files(&inputs, &tmp_out)?;
            let merged_bytes = std::fs::read(&tmp_out)?;
            let _ = std::fs::remove_file(&tmp_out);
            return Ok((original, merged_bytes));
        }
    }
    let new_bytes = doc.save_to_bytes()?;
    Ok((original, new_bytes))
}

/// 异步非阻塞 PDF 查看器：所有 PDF 解析与页面光栅化均在独立子进程 + 后台线程完成，UI 线程永不等待。
pub struct PdfViewer {
    pub path: PathBuf,
    pub palette: ThemePalette,
    pub current_page: usize,
    pub total_pages: usize,
    pub zoom: f32,
    pub engine_name: String,
    /// 每页的 PDF 点尺寸，用于连续滚动时计算占位高度
    page_sizes: Vec<[f32; 2]>,
    /// 连续滚动模式（默认开启）；关闭后恢复“一次一页”
    continuous: bool,
    scroll_handle: ScrollHandle,
    edit_mode: bool,
    edit_busy: bool,
    edit_status: Option<String>,
    edit_history: Vec<Vec<u8>>,
    edit_redo: Vec<Vec<u8>>,
    worker: Arc<Mutex<Option<PdfBackend>>>,
    /// LRU 渲染缓存：(page, scale_percent) -> (RenderImage, width, height)
    page_cache: HashMap<(usize, u32), (Arc<RenderImage>, u32, u32)>,
    cache_order: VecDeque<(usize, u32)>,
    in_flight: HashMap<(usize, u32), bool>,
    loading: bool,
    error: Option<String>,
    page_errors: HashMap<(usize, u32), String>,
    wheel_accum: f32,
}

impl PdfViewer {
    pub fn new(
        path: PathBuf,
        initial_page: usize,
        initial_zoom: f32,
        palette: ThemePalette,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut viewer = Self {
            path,
            palette,
            current_page: initial_page,
            total_pages: 0,
            zoom: initial_zoom.clamp(0.5, 3.0),
            engine_name: "启动独立进程...".to_string(),
            page_sizes: Vec::new(),
            continuous: true,
            scroll_handle: ScrollHandle::new(),
            edit_mode: false,
            edit_busy: false,
            edit_status: None,
            edit_history: Vec::new(),
            edit_redo: Vec::new(),
            worker: Arc::new(Mutex::new(None)),
            page_cache: HashMap::new(),
            cache_order: VecDeque::new(),
            in_flight: HashMap::new(),
            loading: true,
            error: None,
            page_errors: HashMap::new(),
            wheel_accum: 0.0,
        };
        viewer.open_async(cx);
        viewer
    }

    pub fn set_palette(&mut self, palette: ThemePalette) {
        self.palette = palette;
    }

    fn scale_key(&self) -> u32 {
        (self.zoom * 100.0).round() as u32
    }

    fn open_async(&mut self, cx: &mut Context<Self>) {
        let path = self.path.clone();
        let worker_arc = self.worker.clone();
        cx.spawn(async move |this, cx| {
            let res = cx
                .background_executor()
                .spawn(async move {
                    let (backend, resp) = PdfBackend::open(&path)?;
                    *worker_arc.lock() = Some(backend);
                    anyhow::Ok((resp.pages, resp.engine, resp.sizes))
                })
                .await;

            let _ = this.update(cx, |view, cx| {
                view.loading = false;
                match res {
                    Ok((pages, engine, sizes)) => {
                        view.total_pages = pages;
                        view.engine_name = engine;
                        view.page_sizes = sizes;
                        if pages > 0 {
                            view.current_page = view.current_page.min(pages - 1);
                            if view.continuous {
                                view.scroll_handle
                                    .scroll_to_top_of_item(view.current_page);
                            }
                            view.request_page_and_prefetch(cx);
                        }
                    }
                    Err(e) => {
                        view.error = Some(format!("PDF 打开失败：{e}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn request_page_and_prefetch(&mut self, cx: &mut Context<Self>) {
        if self.total_pages == 0 {
            return;
        }
        let cur = self.current_page;
        let radius = if self.continuous { 2 } else { 1 };
        let start = cur.saturating_sub(radius);
        let end = (cur + radius).min(self.total_pages - 1);
        for page in start..=end {
            self.request_render_page(page, cx);
        }
    }

    fn request_render_page(&mut self, page: usize, cx: &mut Context<Self>) {
        let key = (page, self.scale_key());
        if self.page_cache.contains_key(&key) {
            self.touch_cache_key(key);
            return;
        }
        if self.in_flight.contains_key(&key) {
            return;
        }
        self.page_errors.remove(&key);
        self.in_flight.insert(key, true);
        let worker_arc = self.worker.clone();
        // 按 1.5x 基础分辨率渲染保证高清清晰度
        let render_scale = (self.zoom * 1.4).clamp(0.6, 3.5);

        cx.spawn(async move |this, cx| {
            let res = cx
                .background_executor()
                .spawn(async move {
                    let mut guard = worker_arc.lock();
                    let client = guard
                        .as_mut()
                        .ok_or_else(|| anyhow::anyhow!("PDF worker 已退出"))?;
                    let (w, h, bgra) = client.render_page(page, render_scale)?;
                    let img = RgbaImage::from_raw(w, h, bgra)
                        .ok_or_else(|| anyhow::anyhow!("无效的像素尺寸"))?;
                    let render_img = Arc::new(RenderImage::new(SmallVec::from_elem(
                        Frame::new(img),
                        1,
                    )));
                    anyhow::Ok((render_img, w, h))
                })
                .await;

            let _ = this.update(cx, |view, cx| {
                view.in_flight.remove(&key);
                match res {
                    Ok((img_arc, w, h)) => {
                        view.page_errors.remove(&key);
                        // 用实际渲染尺寸回填页面大小，修正 mutool 分支的默认 A4 尺寸。
                        if view.page_sizes.len() <= page {
                            view.page_sizes.resize(page + 1, [595.0, 842.0]);
                        }
                        view.page_sizes[page] =
                            [w as f32 / render_scale, h as f32 / render_scale];
                        view.insert_cache(key, img_arc, w, h);
                    }
                    Err(e) => {
                        view.page_errors.insert(key, format!("{e}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn touch_cache_key(&mut self, key: (usize, u32)) {
        if let Some(pos) = self.cache_order.iter().position(|k| *k == key) {
            self.cache_order.remove(pos);
        }
        self.cache_order.push_back(key);
    }

    fn insert_cache(&mut self, key: (usize, u32), img: Arc<RenderImage>, w: u32, h: u32) {
        const MAX_CACHED_PAGES: usize = 24;
        self.touch_cache_key(key);
        self.page_cache.insert(key, (img, w, h));

        let active_key = (self.current_page, self.scale_key());
        let mut protected_skips = 0usize;
        while self.page_cache.len() > MAX_CACHED_PAGES {
            let Some(oldest) = self.cache_order.pop_front() else {
                break;
            };
            if oldest == active_key && protected_skips < self.cache_order.len() {
                self.cache_order.push_back(oldest);
                protected_skips += 1;
                continue;
            }
            self.page_cache.remove(&oldest);
        }
    }

    pub fn goto_page(&mut self, page: usize, cx: &mut Context<Self>) {
        if self.total_pages == 0 {
            return;
        }
        let target = page.min(self.total_pages - 1);
        if target != self.current_page {
            self.current_page = target;
            if self.continuous {
                self.scroll_handle.scroll_to_top_of_item(target);
            }
            self.request_page_and_prefetch(cx);
            cx.notify();
        }
    }

    fn set_zoom(&mut self, zoom: f32, cx: &mut Context<Self>) {
        let next = zoom.clamp(0.5, 3.0);
        if (next - self.zoom).abs() < 0.01 {
            return;
        }
        self.zoom = next;
        if self.continuous {
            self.scroll_handle
                .scroll_to_top_of_item(self.current_page);
        }
        self.request_page_and_prefetch(cx);
        cx.notify();
    }

    fn fit_width(&mut self, window: &Window, cx: &mut Context<Self>) {
        let Some([page_width, _]) = self.page_sizes.get(self.current_page) else {
            return;
        };
        if *page_width <= 0.0 {
            return;
        }
        let available = f32::from(window.viewport_size().width) - 96.0;
        if available > 120.0 {
            self.set_zoom(available / *page_width, cx);
        }
    }

    fn on_scroll_wheel(
        &mut self,
        event: &ScrollWheelEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let dy = match event.delta {
            ScrollDelta::Lines(pt) => pt.y,
            ScrollDelta::Pixels(pt) => f32::from(pt.y) / 40.0,
        };
        if event.modifiers.control {
            let factor = if dy > 0.0 { 1.15 } else { 1.0 / 1.15 };
            self.set_zoom(self.zoom * factor, cx);
            return;
        }
        if self.continuous {
            // 连续模式交给原生滚动，滚动结束后再同步当前页码并预取。
            cx.on_next_frame(window, |view, _, cx| {
                let top = view.scroll_handle.top_item();
                if view.total_pages > 0 && top < view.total_pages && top != view.current_page {
                    view.current_page = top;
                    view.request_page_and_prefetch(cx);
                    cx.notify();
                }
            });
            return;
        }
        self.wheel_accum += dy;
        if self.wheel_accum <= -1.0 {
            self.wheel_accum = 0.0;
            let next = (self.current_page + 1).min(self.total_pages.saturating_sub(1));
            self.goto_page(next, cx);
        } else if self.wheel_accum >= 1.0 {
            self.wheel_accum = 0.0;
            let prev = self.current_page.saturating_sub(1);
            self.goto_page(prev, cx);
        }
    }

    fn tool_btn(
        &self,
        id: &'static str,
        label: &str,
        on_click: impl Fn(&gpui::ClickEvent, &mut Window, &mut App) + 'static,
    ) -> impl IntoElement {
        let p = self.palette;
        div()
            .id(id)
            .px_2p5()
            .py_1()
            .rounded_md()
            .text_xs()
            .cursor_pointer()
            .bg(p.panel_bg)
            .text_color(p.fg)
            .border_1()
            .border_color(p.border)
            .hover(move |s| s.bg(p.tab_hover_bg))
            .on_click(on_click)
            .child(label.to_string())
    }

    pub fn reload_async(&mut self, cx: &mut Context<Self>) {
        *self.worker.lock() = None;
        self.loading = true;
        self.error = None;
        self.page_cache.clear();
        self.cache_order.clear();
        self.in_flight.clear();
        self.page_errors.clear();
        self.total_pages = 0;
        self.page_sizes.clear();
        self.engine_name = "重新加载...".to_string();
        self.scroll_handle = ScrollHandle::new();
        self.open_async(cx);
        cx.notify();
    }

    fn merge_files_dialog(&mut self, cx: &mut Context<Self>) {
        if self.edit_busy {
            return;
        }
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("选择要合并到当前 PDF 末尾的文件".into()),
        });
        cx.spawn(async move |this, cx| {
            let files = receiver.await.ok().and_then(|r| r.ok()).flatten();
            if let Some(paths) = files {
                let pdfs: Vec<PathBuf> = paths
                    .into_iter()
                    .filter(|p| {
                        p.extension()
                            .and_then(|e| e.to_str())
                            .map(|e| e.eq_ignore_ascii_case("pdf"))
                            .unwrap_or(false)
                    })
                    .collect();
                if !pdfs.is_empty() {
                    let _ = this.update(cx, |view, cx| {
                        view.start_edit(PdfEditOp::MergeFiles(pdfs), cx);
                    });
                }
            }
        })
        .detach();
    }

    fn split_current_page_dialog(&mut self, cx: &mut Context<Self>) {
        if self.edit_busy || self.total_pages == 0 {
            return;
        }
        let page = self.current_page;
        let src_path = self.path.clone();
        let initial_dir = src_path
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("."));
        let stem = src_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("document");
        let default_name = format!("{stem}_page_{}.pdf", page + 1);
        let receiver = cx.prompt_for_new_path(&initial_dir, Some(&default_name));

        cx.spawn(async move |this, cx| {
            let dest = receiver.await.ok().and_then(|r| r.ok()).flatten();
            let Some(dest_path) = dest else {
                return;
            };
            let res = cx
                .background_executor()
                .spawn(async move {
                    let engine = PdfEngine::new()?;
                    let doc = engine.open_file(&src_path, None)?;
                    let bytes = doc.extract_pages_to_bytes(&[stxt_pdf_editor::PageRange::new(page, page)])?;
                    std::fs::write(&dest_path, &bytes)?;
                    anyhow::Ok(dest_path)
                })
                .await;

            let _ = this.update(cx, |view, cx| {
                match res {
                    Ok(out) => {
                        view.edit_status = Some(format!(
                            "已导出第 {} 页到 {}",
                            page + 1,
                            out.file_name().unwrap_or_default().to_string_lossy()
                        ));
                    }
                    Err(e) => {
                        view.edit_status = Some(format!("拆分导出失败：{e}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn start_edit(&mut self, op: PdfEditOp, cx: &mut Context<Self>) {
        if self.edit_busy {
            return;
        }
        self.edit_busy = true;
        self.edit_status = Some("正在应用 PDF 修改...".to_string());
        cx.notify();
        let path = self.path.clone();
        cx.spawn(async move |this, cx| {
            let res = cx
                .background_executor()
                .spawn(async move {
                    let (old, new) = apply_pdf_edit(&path, op)?;
                    write_pdf_atomic(&path, &new)?;
                    anyhow::Ok(old)
                })
                .await;

            let _ = this.update(cx, |view, cx| {
                view.edit_busy = false;
                match res {
                    Ok(old) => {
                        view.edit_history.push(old);
                        if view.edit_history.len() > 10 {
                            view.edit_history.remove(0);
                        }
                        view.edit_redo.clear();
                        view.edit_status = Some(
                            "已保存修改（首次编辑前的原文件备份为 .stxt-bak）".to_string(),
                        );
                        view.reload_async(cx);
                    }
                    Err(e) => {
                        view.edit_status = Some(format!("PDF 编辑失败：{e}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn undo_edit(&mut self, cx: &mut Context<Self>) {
        if self.edit_busy {
            return;
        }
        let Some(prev) = self.edit_history.pop() else {
            return;
        };
        let path = self.path.clone();
        if let Ok(current) = std::fs::read(&path) {
            self.edit_redo.push(current);
        }
        match write_pdf_atomic(&path, &prev) {
            Ok(()) => {
                self.edit_status = Some("已撤销上一步 PDF 修改".to_string());
                self.reload_async(cx);
            }
            Err(e) => {
                self.edit_history.push(prev);
                self.edit_status = Some(format!("撤销失败：{e}"));
            }
        }
        cx.notify();
    }

    fn redo_edit(&mut self, cx: &mut Context<Self>) {
        if self.edit_busy {
            return;
        }
        let Some(next) = self.edit_redo.pop() else {
            return;
        };
        let path = self.path.clone();
        if let Ok(current) = std::fs::read(&path) {
            self.edit_history.push(current);
        }
        match write_pdf_atomic(&path, &next) {
            Ok(()) => {
                self.edit_status = Some("已重做 PDF 修改".to_string());
                self.reload_async(cx);
            }
            Err(e) => {
                self.edit_redo.push(next);
                self.edit_status = Some(format!("重做失败：{e}"));
            }
        }
        cx.notify();
    }

    fn edit_btn(
        &self,
        id: &'static str,
        label: &str,
        enabled: bool,
        on_click: impl Fn(&gpui::ClickEvent, &mut Window, &mut App) + 'static,
    ) -> impl IntoElement {
        let p = self.palette;
        let mut button = div()
            .id(id)
            .px_2p5()
            .py_1()
            .rounded_md()
            .text_xs()
            .bg(p.panel_bg)
            .text_color(if enabled { p.fg } else { p.muted })
            .border_1()
            .border_color(p.border)
            .child(label.to_string());
        if enabled {
            button = button
                .cursor_pointer()
                .hover(move |s| s.bg(p.tab_hover_bg))
                .on_click(on_click);
        }
        button
    }

    fn render_edit_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let page = self.current_page;
        let total = self.total_pages;
        let can_undo = !self.edit_history.is_empty() && !self.edit_busy;
        let can_redo = !self.edit_redo.is_empty() && !self.edit_busy;
        let can_delete = total > 1 && !self.edit_busy;
        let can_up = page > 0 && !self.edit_busy;
        let can_down = page + 1 < total && !self.edit_busy;

        div()
            .flex()
            .items_center()
            .gap_1p5()
            .px_3()
            .py_1()
            .bg(p.panel_bg)
            .border_b_1()
            .border_color(p.border)
            .child(self.edit_btn(
                "pdf-edit-undo",
                "撤销",
                can_undo,
                cx.listener(|this, _, _, cx| this.undo_edit(cx)),
            ))
            .child(self.edit_btn(
                "pdf-edit-redo",
                "重做",
                can_redo,
                cx.listener(|this, _, _, cx| this.redo_edit(cx)),
            ))
            .child(div().w(px(1.0)).h(px(16.0)).bg(p.border))
            .child(self.edit_btn(
                "pdf-edit-rotate-left",
                "左转",
                !self.edit_busy,
                cx.listener(move |this, _, _, cx| {
                    this.start_edit(PdfEditOp::RotateLeft(this.current_page), cx)
                }),
            ))
            .child(self.edit_btn(
                "pdf-edit-rotate-right",
                "右转",
                !self.edit_busy,
                cx.listener(move |this, _, _, cx| {
                    this.start_edit(PdfEditOp::RotateRight(this.current_page), cx)
                }),
            ))
            .child(self.edit_btn(
                "pdf-edit-merge",
                "合并",
                !self.edit_busy,
                cx.listener(|this, _, _, cx| this.merge_files_dialog(cx)),
            ))
            .child(self.edit_btn(
                "pdf-edit-split",
                "拆分当前页",
                !self.edit_busy && total > 0,
                cx.listener(|this, _, _, cx| this.split_current_page_dialog(cx)),
            ))
            .child(self.edit_btn(
                "pdf-edit-delete",
                "删除本页",
                can_delete,
                cx.listener(move |this, _, _, cx| {
                    this.start_edit(PdfEditOp::DeletePage(this.current_page), cx)
                }),
            ))
            .child(self.edit_btn(
                "pdf-edit-up",
                "上移",
                can_up,
                cx.listener(move |this, _, _, cx| {
                    this.start_edit(PdfEditOp::MoveUp(this.current_page), cx)
                }),
            ))
            .child(self.edit_btn(
                "pdf-edit-down",
                "下移",
                can_down,
                cx.listener(move |this, _, _, cx| {
                    this.start_edit(PdfEditOp::MoveDown(this.current_page), cx)
                }),
            ))
            .child(div().flex_1())
            .child(
                div()
                    .text_xs()
                    .text_color(if self.edit_busy { p.accent } else { p.muted })
                    .child(
                        self.edit_status
                            .clone()
                            .unwrap_or_else(|| "页面修改直接保存，原文件首次编辑前会备份为 .stxt-bak".to_string()),
                    ),
            )
    }

    fn render_continuous(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let mut pages = Vec::with_capacity(self.total_pages);
        for i in 0..self.total_pages {
            let [page_w, page_h] = self
                .page_sizes
                .get(i)
                .copied()
                .unwrap_or([595.0, 842.0]);
            let width = (page_w * self.zoom).max(80.0);
            let height = (page_h * self.zoom).max(100.0);
            let cached = self.page_cache.get(&(i, self.scale_key())).cloned();
            let content = match cached {
                Some((render_img, _, _)) => img(render_img)
                    .w_full()
                    .h_full()
                    .object_fit(ObjectFit::Contain)
                    .into_any_element(),
                None => div()
                    .text_xs()
                    .text_color(p.muted)
                    .child(format!("第 {} / {} 页", i + 1, self.total_pages))
                    .into_any_element(),
            };
            pages.push(
                div()
                    .id(("pdf-page", i))
                    .flex_shrink_0()
                    .w(px(width))
                    .h(px(height))
                    .bg(rgb(0xffffff))
                    .shadow_md()
                    .overflow_hidden()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(content),
            );
        }

        div()
            .id("pdf-continuous")
            .flex_1()
            .min_h_0()
            .w_full()
            .overflow_scroll()
            .track_scroll(&self.scroll_handle)
            .flex()
            .flex_col()
            .items_center()
            .gap_3()
            .py_4()
            .children(pages)
            .on_scroll_wheel(cx.listener(Self::on_scroll_wheel))
    }
}

impl Render for PdfViewer {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let key = (self.current_page, self.scale_key());
        let cached = self.page_cache.get(&key).cloned();
        let edit_bar = if self.edit_mode {
            Some(self.render_edit_bar(cx).into_any_element())
        } else {
            None
        };

        let body = if let Some(err) = &self.error {
            div()
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .text_sm()
                .text_color(p.danger)
                .child(err.clone())
                .into_any_element()
        } else if self.loading {
            div()
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .text_sm()
                .text_color(p.muted)
                .child("正在独立进程中解析 PDF（界面不阻塞）...")
                .into_any_element()
        } else if self.continuous {
            self.render_continuous(cx).into_any_element()
        } else if let Some((render_img, w, h)) = cached {
            let display_scale = (self.zoom * 1.4).clamp(0.6, 3.5);
            let display_w = (w as f32 / display_scale).max(120.0);
            let display_h = (h as f32 / display_scale).max(160.0);
            div()
                .id("pdf-stage")
                .flex_1()
                .min_h_0()
                .w_full()
                .overflow_hidden()
                .flex()
                .items_center()
                .justify_center()
                .p_4()
                .on_scroll_wheel(cx.listener(Self::on_scroll_wheel))
                .child(
                    div()
                        .bg(rgb(0xffffff))
                        .shadow_md()
                        .rounded_sm()
                        .overflow_hidden()
                        .max_w_full()
                        .max_h_full()
                        .child(
                            img(render_img)
                                .w(px(display_w))
                                .h(px(display_h))
                                .max_w_full()
                                .max_h_full()
                                .object_fit(ObjectFit::Contain),
                        ),
                )
                .into_any_element()
        } else if let Some(err) = self.page_errors.get(&key) {
            div()
                .id("pdf-render-error-page")
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .px_6()
                .text_sm()
                .text_color(rgb(0xef4444))
                .on_scroll_wheel(cx.listener(Self::on_scroll_wheel))
                .child(format!(
                    "第 {} 页渲染失败：{}",
                    self.current_page + 1,
                    err
                ))
                .into_any_element()
        } else {
            div()
                .id("pdf-loading-page")
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .text_sm()
                .text_color(p.muted)
                .on_scroll_wheel(cx.listener(Self::on_scroll_wheel))
                .child(format!(
                    "正在后台渲染第 {} / {} 页...",
                    self.current_page + 1,
                    self.total_pages.max(1)
                ))
                .into_any_element()
        };

        div()
            .flex()
            .flex_col()
            .size_full()
            .bg(p.bg)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .h(px(38.0))
                    .px_3()
                    .bg(p.chrome_bg)
                    .border_b_1()
                    .border_color(p.border)
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_1p5()
                            .child(self.tool_btn(
                                "pdf-first",
                                "首页",
                                cx.listener(|this, _, _, cx| this.goto_page(0, cx)),
                            ))
                            .child(self.tool_btn(
                                "pdf-prev",
                                "上一页",
                                cx.listener(|this, _, _, cx| {
                                    let p = this.current_page.saturating_sub(1);
                                    this.goto_page(p, cx);
                                }),
                            ))
                            .child(
                                div()
                                    .px_2()
                                    .text_xs()
                                    .text_color(p.fg)
                                    .child(format!(
                                        "第 {} / {} 页",
                                        if self.total_pages == 0 {
                                            0
                                        } else {
                                            self.current_page + 1
                                        },
                                        self.total_pages
                                    )),
                            )
                            .child(self.tool_btn(
                                "pdf-next",
                                "下一页",
                                cx.listener(|this, _, _, cx| {
                                    let p = (this.current_page + 1)
                                        .min(this.total_pages.saturating_sub(1));
                                    this.goto_page(p, cx);
                                }),
                            ))
                            .child(self.tool_btn(
                                "pdf-jump-10",
                                "+10页",
                                cx.listener(|this, _, _, cx| {
                                    let p = (this.current_page + 10)
                                        .min(this.total_pages.saturating_sub(1));
                                    this.goto_page(p, cx);
                                }),
                            ))
                            .child(self.tool_btn(
                                "pdf-last",
                                "末页",
                                cx.listener(|this, _, _, cx| {
                                    let p = this.total_pages.saturating_sub(1);
                                    this.goto_page(p, cx);
                                }),
                            ))
                            .child(div().w(px(12.0)))
                            .child(self.tool_btn(
                                "pdf-zout",
                                "−",
                                cx.listener(|this, _, _, cx| {
                                    let z = this.zoom;
                                    this.set_zoom(z - 0.2, cx);
                                }),
                            ))
                            .child(
                                div()
                                    .px_1()
                                    .text_xs()
                                    .text_color(p.fg)
                                    .child(format!("{}%", (self.zoom * 100.0).round() as i32)),
                            )
                            .child(self.tool_btn(
                                "pdf-zin",
                                "+",
                                cx.listener(|this, _, _, cx| {
                                    let z = this.zoom;
                                    this.set_zoom(z + 0.2, cx);
                                }),
                            ))
                            .child(self.tool_btn(
                                "pdf-fit-width",
                                "适宽",
                                cx.listener(|this, _, window, cx| {
                                    this.fit_width(window, cx);
                                }),
                            ))
                            .child(self.tool_btn(
                                "pdf-zoom-100",
                                "100%",
                                cx.listener(|this, _, _, cx| {
                                    this.set_zoom(1.0, cx);
                                }),
                            ))
                            .child(self.tool_btn(
                                "pdf-edit-toggle",
                                if self.edit_mode { "完成" } else { "编辑" },
                                cx.listener(|this, _, _, cx| {
                                    this.edit_mode = !this.edit_mode;
                                    if !this.edit_mode {
                                        this.edit_status = None;
                                    }
                                    cx.notify();
                                }),
                            ))
                            .child(self.tool_btn(
                                "pdf-mode",
                                if self.continuous { "单页" } else { "连续" },
                                cx.listener(|this, _, _, cx| {
                                    this.continuous = !this.continuous;
                                    this.wheel_accum = 0.0;
                                    if this.continuous {
                                        this.scroll_handle
                                            .scroll_to_top_of_item(this.current_page);
                                    }
                                    this.request_page_and_prefetch(cx);
                                    cx.notify();
                                }),
                            )),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(p.muted)
                            .child(format!(
                                "独立进程渲染：{}（{} / Ctrl+滚轮缩放 / Ctrl+G 跳页）",
                                self.engine_name,
                                if self.continuous {
                                    "连续滚动"
                                } else {
                                    "滚轮翻页"
                                }
                            )),
                    ),
            )
            .children(edit_bar)
            .child(body)
    }
}
