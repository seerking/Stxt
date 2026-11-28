use crate::theme::ThemePalette;
use gpui::{
    div, img, prelude::*, px, rgb, App, Context, ObjectFit, RenderImage, ScrollDelta,
    ScrollWheelEvent, Window,
};
use image::{DynamicImage, Frame};
use smallvec::SmallVec;
use std::path::PathBuf;
use std::sync::Arc;

pub struct ImageViewer {
    pub path: PathBuf,
    pub palette: ThemePalette,
    pub fit_window: bool,
    pub zoom: f32,
    pub rotation_deg: u16,
    raw_image: Option<Arc<DynamicImage>>,
    render_image: Option<Arc<RenderImage>>,
    dims: Option<(u32, u32)>,
    loading: bool,
    error: Option<String>,
}

impl ImageViewer {
    pub fn new(
        path: PathBuf,
        initial_rotation: u16,
        initial_zoom: f32,
        palette: ThemePalette,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut viewer = Self {
            path: path.clone(),
            palette,
            fit_window: (initial_zoom - 1.0).abs() < 0.01,
            zoom: initial_zoom.clamp(0.1, 6.0),
            rotation_deg: initial_rotation % 360,
            raw_image: None,
            render_image: None,
            dims: None,
            loading: true,
            error: None,
        };
        viewer.load_async(cx);
        viewer
    }

    pub fn set_palette(&mut self, palette: ThemePalette) {
        self.palette = palette;
    }

    fn load_async(&mut self, cx: &mut Context<Self>) {
        let path = self.path.clone();
        let rot = self.rotation_deg;
        self.loading = true;
        cx.spawn(async move |this, cx| {
            let res = cx
                .background_executor()
                .spawn(async move {
                    let bytes = std::fs::read(&path)?;
                    let dyn_img = image::load_from_memory(&bytes)?;
                    let raw = Arc::new(dyn_img);
                    let (rendered, dims) = build_render_image(&raw, rot);
                    anyhow::Ok((raw, rendered, dims))
                })
                .await;

            let _ = this.update(cx, |view, cx| {
                view.loading = false;
                match res {
                    Ok((raw, rendered, dims)) => {
                        view.raw_image = Some(raw);
                        view.render_image = Some(rendered);
                        view.dims = Some(dims);
                        view.error = None;
                    }
                    Err(e) => {
                        view.error = Some(format!("图片加载失败：{e}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn rotate(&mut self, delta_deg: i32, cx: &mut Context<Self>) {
        let next = ((self.rotation_deg as i32 + delta_deg).rem_euclid(360)) as u16;
        self.rotation_deg = next;
        let Some(raw) = self.raw_image.clone() else {
            return;
        };
        cx.spawn(async move |this, cx| {
            let (rendered, dims) = cx
                .background_executor()
                .spawn(async move { build_render_image(&raw, next) })
                .await;
            let _ = this.update(cx, |view, cx| {
                if view.rotation_deg == next {
                    view.render_image = Some(rendered);
                    view.dims = Some(dims);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn set_zoom(&mut self, zoom: f32, cx: &mut Context<Self>) {
        self.fit_window = false;
        self.zoom = zoom.clamp(0.1, 6.0);
        cx.notify();
    }

    fn on_scroll_wheel(
        &mut self,
        event: &ScrollWheelEvent,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let dy = match event.delta {
            ScrollDelta::Lines(pt) => pt.y,
            ScrollDelta::Pixels(pt) => f32::from(pt.y) / 40.0,
        };
        if dy.abs() < 0.01 {
            return;
        }
        let factor = if dy > 0.0 { 1.15 } else { 1.0 / 1.15 };
        self.set_zoom(self.zoom * factor, cx);
    }

    fn tool_btn(
        &self,
        id: &'static str,
        label: &str,
        active: bool,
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
            .bg(if active { p.accent } else { p.panel_bg })
            .text_color(if active { rgb(0xffffff) } else { p.fg })
            .border_1()
            .border_color(p.border)
            .hover(move |s| if active { s } else { s.bg(p.tab_hover_bg) })
            .on_click(on_click)
            .child(label.to_string())
    }
}

fn build_render_image(raw: &DynamicImage, rotation_deg: u16) -> (Arc<RenderImage>, (u32, u32)) {
    let transformed = match rotation_deg % 360 {
        90 => raw.rotate90(),
        180 => raw.rotate180(),
        270 => raw.rotate270(),
        _ => raw.clone(),
    };
    let mut rgba = transformed.into_rgba8();
    let dims = (rgba.width(), rgba.height());
    // GPUI RenderImage 使用 BGRA 字节序
    for pixel in rgba.chunks_exact_mut(4) {
        pixel.swap(0, 2);
    }
    let render = Arc::new(RenderImage::new(SmallVec::from_elem(Frame::new(rgba), 1)));
    (render, dims)
}

impl Render for ImageViewer {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let dim_text = self
            .dims
            .map(|(w, h)| format!("{w} × {h} px"))
            .unwrap_or_else(|| "加载中...".to_string());
        let zoom_pct = if self.fit_window {
            "适应窗口".to_string()
        } else {
            format!("{}%", (self.zoom * 100.0).round() as i32)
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
                .child("正在后台解码图片...")
                .into_any_element()
        } else if let Some(render_img) = self.render_image.clone() {
            let (w, h) = self.dims.unwrap_or((800, 600));
            let image_el = if self.fit_window {
                img(render_img)
                    .size_full()
                    .object_fit(ObjectFit::Contain)
                    .into_any_element()
            } else {
                img(render_img)
                    .w(px(w as f32 * self.zoom))
                    .h(px(h as f32 * self.zoom))
                    .object_fit(ObjectFit::Contain)
                    .into_any_element()
            };
            div()
                .id("image-stage")
                .flex_1()
                .min_h_0()
                .w_full()
                .overflow_hidden()
                .flex()
                .items_center()
                .justify_center()
                .p_4()
                .on_scroll_wheel(cx.listener(Self::on_scroll_wheel))
                .child(image_el)
                .into_any_element()
        } else {
            div().flex_1().into_any_element()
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
                                "img-fit",
                                "适应窗口",
                                self.fit_window,
                                cx.listener(|this, _, _, cx| {
                                    this.fit_window = true;
                                    this.zoom = 1.0;
                                    cx.notify();
                                }),
                            ))
                            .child(self.tool_btn(
                                "img-100",
                                "1:1",
                                !self.fit_window && (self.zoom - 1.0).abs() < 0.01,
                                cx.listener(|this, _, _, cx| {
                                    this.set_zoom(1.0, cx);
                                }),
                            ))
                            .child(self.tool_btn(
                                "img-zoom-out",
                                "−",
                                false,
                                cx.listener(|this, _, _, cx| {
                                    let z = this.zoom;
                                    this.set_zoom(z / 1.25, cx);
                                }),
                            ))
                            .child(div().px_1().text_xs().text_color(p.fg).child(zoom_pct))
                            .child(self.tool_btn(
                                "img-zoom-in",
                                "+",
                                false,
                                cx.listener(|this, _, _, cx| {
                                    let z = this.zoom;
                                    this.set_zoom(z * 1.25, cx);
                                }),
                            ))
                            .child(self.tool_btn(
                                "img-rot-l",
                                "↺ 左旋90°",
                                false,
                                cx.listener(|this, _, _, cx| {
                                    this.rotate(-90, cx);
                                }),
                            ))
                            .child(self.tool_btn(
                                "img-rot-r",
                                "↻ 右旋90°",
                                false,
                                cx.listener(|this, _, _, cx| {
                                    this.rotate(90, cx);
                                }),
                            )),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_3()
                            .text_xs()
                            .text_color(p.muted)
                            .child(dim_text)
                            .child(format!("旋转 {}°", self.rotation_deg)),
                    ),
            )
            .child(body)
    }
}
