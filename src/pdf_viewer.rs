use crate::theme::ThemePalette;
use gpui::{
    div, img, prelude::*, px, rgb, App, Context, ObjectFit, RenderImage, ScrollDelta,
    ScrollHandle, ScrollWheelEvent, Window,
};
use image::{Frame, RgbaImage};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use smallvec::SmallVec;
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::Arc;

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
    worker: Arc<Mutex<Option<PdfWorkerClient>>>,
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
                    let mut client = PdfWorkerClient::spawn()?;
                    let resp = client.open(&path)?;
                    if !resp.ok {
                        return Err(anyhow::anyhow!(
                            "{}",
                            resp.error.unwrap_or_else(|| "无法打开 PDF".to_string())
                        ));
                    }
                    *worker_arc.lock() = Some(client);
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
            .child(body)
    }
}
