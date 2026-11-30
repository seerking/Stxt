use crate::error::{PdfEditorError, Result};
use crate::fonts::resolve_font_bytes;
use crate::types::{
    FontSource, PageRange, PageRotation, PageSize, PdfRectF, RenderOptions, RenderedPage,
    RgbaColor, TextBlock, TextInsertOptions, UndoState,
};
use crate::undo::UndoStack;
use pdfium_render::prelude::*;
use std::path::Path;

/// 已打开的 PDF 文档句柄（内置 UndoStack，支持页面与文字修改的撤销/重做）
pub struct PdfDoc<'a> {
    pdfium: &'a Pdfium,
    doc: PdfDocument<'a>,
    undo_stack: UndoStack,
}

impl<'a> PdfDoc<'a> {
    pub(crate) fn new(pdfium: &'a Pdfium, doc: PdfDocument<'a>) -> Self {
        Self {
            pdfium,
            doc,
            undo_stack: UndoStack::default(),
        }
    }

    // -------------------------------------------------------------------------
    // 0. 撤销 / 重做（UndoStack）
    // -------------------------------------------------------------------------

    /// 撤销上一次页面操作或文字修改；返回被撤销的操作标签，若栈空返回 `Ok(None)`
    pub fn undo(&mut self) -> Result<Option<String>> {
        if !self.undo_stack.can_undo() {
            return Ok(None);
        }
        let current = self.doc.save_to_bytes()?;
        if let Some(entry) = self.undo_stack.undo(current) {
            self.doc = self.pdfium.load_pdf_from_byte_vec(entry.snapshot, None)?;
            return Ok(Some(entry.label));
        }
        Ok(None)
    }

    /// 重做上一次被撤销的操作；返回被重做的操作标签，若栈空返回 `Ok(None)`
    pub fn redo(&mut self) -> Result<Option<String>> {
        if !self.undo_stack.can_redo() {
            return Ok(None);
        }
        let current = self.doc.save_to_bytes()?;
        if let Some(entry) = self.undo_stack.redo(current) {
            self.doc = self.pdfium.load_pdf_from_byte_vec(entry.snapshot, None)?;
            return Ok(Some(entry.label));
        }
        Ok(None)
    }

    /// 获取当前撤销/重做状态摘要（可序列化传给前端 UI）
    pub fn undo_state(&self) -> UndoState {
        self.undo_stack.state()
    }

    /// 获取内部 UndoStack 的只读引用
    pub fn undo_stack(&self) -> &UndoStack {
        &self.undo_stack
    }

    /// 设置最大撤销历史步数（默认 50，设为 0 可关闭历史记录以节省内存）
    pub fn set_max_undo_history(&mut self, max_history: usize) {
        self.undo_stack.set_max_history(max_history);
    }

    /// 清空撤销/重做历史
    pub fn clear_undo_history(&mut self) {
        self.undo_stack.clear();
    }

    fn record_undo_snapshot(&mut self, label: impl Into<String>) -> Result<()> {
        let snapshot = self.doc.save_to_bytes()?;
        self.undo_stack.push(label, snapshot);
        Ok(())
    }

    // -------------------------------------------------------------------------
    // 1. 文档信息与渲染
    // -------------------------------------------------------------------------

    /// 获取总页数
    pub fn page_count(&self) -> usize {
        self.doc.pages().len() as usize
    }

    /// 获取指定页（0-based）的尺寸（pt）
    pub fn page_size(&self, page_index: usize) -> Result<PageSize> {
        let page = self.get_page(page_index)?;
        Ok(PageSize {
            width_pt: page.width().value,
            height_pt: page.height().value,
        })
    }

    /// 获取所有页面的尺寸列表（pt）
    pub fn all_page_sizes(&self) -> Result<Vec<PageSize>> {
        let total = self.page_count();
        let mut sizes = Vec::with_capacity(total);
        for i in 0..total {
            sizes.push(self.page_size(i)?);
        }
        Ok(sizes)
    }

    /// 新增一个指定尺寸（pt）的空白页，返回新页面索引（0-based）
    pub fn add_blank_page(&mut self, width_pt: f32, height_pt: f32) -> Result<usize> {
        self.record_undo_snapshot("Add blank page")?;
        let idx = self.page_count();
        self.doc.pages_mut().create_page_at_end(PdfPagePaperSize::Custom(
            PdfPoints::new(width_pt),
            PdfPoints::new(height_pt),
        ))?;
        Ok(idx)
    }

    /// 将指定页面（0-based）按给定的 DPI 与缩放比例渲染为 RGBA8 像素数据
    pub fn render_page_rgba8(
        &self,
        page_index: usize,
        options: RenderOptions,
    ) -> Result<RenderedPage> {
        if options.dpi <= 0.0 || options.scale <= 0.0 {
            return Err(PdfEditorError::InvalidRenderParam(
                "dpi and scale must be greater than 0".into(),
            ));
        }

        let page = self.get_page(page_index)?;
        let effective_scale = (options.dpi / 72.0) * options.scale;
        let target_width = (page.width().value * effective_scale).round().max(1.0) as i32;
        let target_height = (page.height().value * effective_scale).round().max(1.0) as i32;

        let config = PdfRenderConfig::new()
            .set_target_width(target_width)
            .set_target_height(target_height)
            .render_form_data(options.render_form_data)
            .render_annotations(options.render_annotations);

        let bitmap = page.render_with_config(&config)?;
        let width = bitmap.width() as u32;
        let height = bitmap.height() as u32;
        let rgba8 = bitmap.as_rgba_bytes();

        Ok(RenderedPage {
            width,
            height,
            rgba8,
        })
    }

    // -------------------------------------------------------------------------
    // 2. 页面级操作（拆分、删除、旋转、移动/重排页序）
    // -------------------------------------------------------------------------

    /// 按 1-based 页码范围提取页面为新的 PDF 字节流
    pub fn extract_pages_to_bytes(&self, ranges: &[PageRange]) -> Result<Vec<u8>> {
        let total = self.page_count();
        if ranges.is_empty() {
            return Err(PdfEditorError::InvalidPageRange(
                "At least one page range is required".into(),
            ));
        }

        let mut out_doc = self.pdfium.create_new_pdf()?;
        let mut dest_idx: u16 = 0;

        for r in ranges {
            if r.start_page == 0 || r.end_page < r.start_page || r.end_page > total {
                return Err(PdfEditorError::InvalidPageRange(format!(
                    "{}..={} is invalid for document with {} pages",
                    r.start_page, r.end_page, total
                )));
            }
            for page_1based in r.start_page..=r.end_page {
                let src_idx = (page_1based - 1) as u16;
                out_doc
                    .pages_mut()
                    .copy_page_from_document(&self.doc, src_idx, dest_idx)?;
                dest_idx += 1;
            }
        }

        Ok(out_doc.save_to_bytes()?)
    }

    /// 删除指定页（0-based），支持撤销
    pub fn delete_page(&mut self, page_index: usize) -> Result<()> {
        self.ensure_page_exists(page_index)?;
        self.record_undo_snapshot(format!("Delete page {}", page_index + 1))?;
        let page = self.doc.pages().get(page_index as u16)?;
        page.delete()?;
        Ok(())
    }

    /// 设置页面绝对旋转角度（0° / 90° / 180° / 270°），支持撤销
    pub fn set_page_rotation(&mut self, page_index: usize, rotation: PageRotation) -> Result<()> {
        self.ensure_page_exists(page_index)?;
        self.record_undo_snapshot(format!("Rotate page {}", page_index + 1))?;
        let mut page = self.get_page(page_index)?;
        let pdf_rot = match rotation {
            PageRotation::Degrees0 => PdfPageRenderRotation::None,
            PageRotation::Degrees90 => PdfPageRenderRotation::Degrees90,
            PageRotation::Degrees180 => PdfPageRenderRotation::Degrees180,
            PageRotation::Degrees270 => PdfPageRenderRotation::Degrees270,
        };
        page.set_rotation(pdf_rot);
        Ok(())
    }

    /// 在当前旋转角度基础上顺时针增量旋转（90° / 180° / 270°），支持撤销
    pub fn rotate_page_clockwise(
        &mut self,
        page_index: usize,
        delta: PageRotation,
    ) -> Result<PageRotation> {
        self.ensure_page_exists(page_index)?;
        self.record_undo_snapshot(format!("Rotate page {} clockwise", page_index + 1))?;
        let mut page = self.get_page(page_index)?;
        let current_deg = match page.rotation()? {
            PdfPageRenderRotation::None => 0,
            PdfPageRenderRotation::Degrees90 => 90,
            PdfPageRenderRotation::Degrees180 => 180,
            PdfPageRenderRotation::Degrees270 => 270,
        };
        let add_deg = match delta {
            PageRotation::Degrees0 => 0,
            PageRotation::Degrees90 => 90,
            PageRotation::Degrees180 => 180,
            PageRotation::Degrees270 => 270,
        };
        let next = match (current_deg + add_deg) % 360 {
            90 => (PdfPageRenderRotation::Degrees90, PageRotation::Degrees90),
            180 => (PdfPageRenderRotation::Degrees180, PageRotation::Degrees180),
            270 => (PdfPageRenderRotation::Degrees270, PageRotation::Degrees270),
            _ => (PdfPageRenderRotation::None, PageRotation::Degrees0),
        };
        page.set_rotation(next.0);
        Ok(next.1)
    }

    /// 将页面从 `from_index`（0-based）移动到 `to_index`（0-based），支持撤销
    pub fn move_page(&mut self, from_index: usize, to_index: usize) -> Result<()> {
        let total = self.page_count();
        if from_index >= total {
            return Err(PdfEditorError::PageOutOfBounds {
                index: from_index,
                total,
            });
        }
        if to_index >= total {
            return Err(PdfEditorError::PageOutOfBounds {
                index: to_index,
                total,
            });
        }
        if from_index == to_index {
            return Ok(());
        }

        let mut order: Vec<usize> = (0..total).collect();
        let moved = order.remove(from_index);
        order.insert(to_index, moved);
        self.reorder_pages(&order)
    }

    /// 按全新页序重排整个文档（`new_order` 必须为 `0..page_count` 的排列），支持撤销
    pub fn reorder_pages(&mut self, new_order: &[usize]) -> Result<()> {
        let total = self.page_count();
        if new_order.len() != total {
            return Err(PdfEditorError::InvalidPageOrder {
                expected: total,
                actual: new_order.to_vec(),
            });
        }
        let mut seen = vec![false; total];
        for &idx in new_order {
            if idx >= total || seen[idx] {
                return Err(PdfEditorError::InvalidPageOrder {
                    expected: total,
                    actual: new_order.to_vec(),
                });
            }
            seen[idx] = true;
        }

        self.record_undo_snapshot("Reorder pages")?;

        let mut reordered = self.pdfium.create_new_pdf()?;
        for (dest_idx, &src_idx) in new_order.iter().enumerate() {
            reordered
                .pages_mut()
                .copy_page_from_document(&self.doc, src_idx as u16, dest_idx as u16)?;
        }
        self.doc = reordered;
        Ok(())
    }

    // -------------------------------------------------------------------------
    // 3. 文字读取与内容编辑（含中文 CID 字体子集嵌入）
    // -------------------------------------------------------------------------

    /// 提取指定页面的所有文字块（内容、边界框、字号、字体名、颜色）
    pub fn extract_text_blocks(&self, page_index: usize) -> Result<Vec<TextBlock>> {
        let page = self.get_page(page_index)?;
        let mut blocks = Vec::new();

        for (object_index, object) in page.objects().iter().enumerate() {
            if let Some(text_obj) = object.as_text_object() {
                let bounds = text_obj.bounds()?;
                let font = text_obj.font();
                let color = text_obj
                    .fill_color()
                    .map(|c| RgbaColor {
                        r: c.red(),
                        g: c.green(),
                        b: c.blue(),
                        a: c.alpha(),
                    })
                    .unwrap_or_default();

                blocks.push(TextBlock {
                    object_index,
                    text: text_obj.text(),
                    bounds: PdfRectF {
                        left: bounds.left.value,
                        bottom: bounds.bottom.value,
                        right: bounds.right.value,
                        top: bounds.top.value,
                    },
                    font_size: text_obj.scaled_font_size().value,
                    font_name: font.name(),
                    is_font_embedded: font.is_embedded()?,
                    color,
                });
            }
        }

        Ok(blocks)
    }

    /// 在指定页面插入新的文本框（支持中文字体子集自动嵌入），返回新对象索引，支持撤销
    pub fn insert_text(
        &mut self,
        page_index: usize,
        text: &str,
        options: &TextInsertOptions,
    ) -> Result<usize> {
        self.ensure_page_exists(page_index)?;
        // 先校验并加载字体，避免字体不存在时污染 undo 栈
        let font_bytes = resolve_font_bytes(&options.font)?;
        self.record_undo_snapshot(format!("Insert text on page {}", page_index + 1))?;
        self.insert_text_unchecked(page_index, text, options, &font_bytes)
    }

    /// 替换已有文字对象：记录原位置/字号/颜色 -> 删除旧对象 -> 在原位置写入新文字（作为单次撤销记录）
    pub fn replace_text_block(
        &mut self,
        page_index: usize,
        object_index: usize,
        new_text: &str,
        font: &FontSource,
        override_font_size: Option<f32>,
        override_color: Option<RgbaColor>,
    ) -> Result<usize> {
        // 1. 先读取旧文字块信息并预解析字体，校验全部通过后再写入一次 undo 快照
        let (x_pt, y_pt, orig_size, orig_color) = {
            let page = self.get_page(page_index)?;
            let obj = page.objects().get(object_index).map_err(|_| {
                PdfEditorError::TextObjectNotFound {
                    page: page_index,
                    index: object_index,
                }
            })?;
            let text_obj = obj
                .as_text_object()
                .ok_or(PdfEditorError::TextObjectNotFound {
                    page: page_index,
                    index: object_index,
                })?;

            let bounds = text_obj.bounds()?;
            let size = text_obj.scaled_font_size().value;
            let color = text_obj
                .fill_color()
                .map(|c| RgbaColor {
                    r: c.red(),
                    g: c.green(),
                    b: c.blue(),
                    a: c.alpha(),
                })
                .unwrap_or_default();

            (bounds.left.value, bounds.bottom.value, size, color)
        };
        let font_bytes = resolve_font_bytes(font)?;

        self.record_undo_snapshot(format!("Replace text on page {}", page_index + 1))?;

        // 2. 删除旧文字对象
        {
            let mut page = self.doc.pages().get(page_index as u16)?;
            page.objects_mut().remove_object_at_index(object_index)?;
            page.regenerate_content()?;
        }

        // 3. 在原位置写入新文字
        let insert_opts = TextInsertOptions {
            x_pt,
            y_pt,
            font_size: override_font_size.unwrap_or(orig_size),
            color: override_color.unwrap_or(orig_color),
            font: font.clone(),
        };
        self.insert_text_unchecked(page_index, new_text, &insert_opts, &font_bytes)
    }

    /// 删除指定文字对象，支持撤销
    pub fn remove_text_block(&mut self, page_index: usize, object_index: usize) -> Result<()> {
        {
            let page = self.get_page(page_index)?;
            let is_text = page
                .objects()
                .get(object_index)
                .ok()
                .and_then(|o| o.as_text_object().map(|_| ()))
                .is_some();

            if !is_text {
                return Err(PdfEditorError::TextObjectNotFound {
                    page: page_index,
                    index: object_index,
                });
            }
        }

        self.record_undo_snapshot(format!("Remove text on page {}", page_index + 1))?;
        let mut page = self.doc.pages().get(page_index as u16)?;
        page.objects_mut().remove_object_at_index(object_index)?;
        page.regenerate_content()?;
        Ok(())
    }

    /// 内部无快照文字插入（由 `insert_text` 和 `replace_text_block` 复用）
    fn insert_text_unchecked(
        &mut self,
        page_index: usize,
        text: &str,
        options: &TextInsertOptions,
        font_bytes: &[u8],
    ) -> Result<usize> {
        let font_token = self
            .doc
            .fonts_mut()
            .load_true_type_from_bytes(font_bytes, true)?;

        let mut text_obj = PdfPageTextObject::new(
            &self.doc,
            text,
            font_token,
            PdfPoints::new(options.font_size),
        )?;
        text_obj.set_fill_color(PdfColor::new(
            options.color.r,
            options.color.g,
            options.color.b,
            options.color.a,
        ))?;
        text_obj.translate(PdfPoints::new(options.x_pt), PdfPoints::new(options.y_pt))?;

        let mut page = self.doc.pages().get(page_index as u16)?;
        page.objects_mut().add_text_object(text_obj)?;
        page.regenerate_content()?;

        let new_index = page.objects().len().saturating_sub(1);
        Ok(new_index)
    }

    // -------------------------------------------------------------------------
    // 4. 保存
    // -------------------------------------------------------------------------

    /// 保存为本地标准 PDF 文件
    pub fn save_to_file(&self, path: &Path) -> Result<()> {
        self.doc.save_to_file(path)?;
        Ok(())
    }

    /// 导出为内存 PDF 字节流
    pub fn save_to_bytes(&self) -> Result<Vec<u8>> {
        Ok(self.doc.save_to_bytes()?)
    }

    // -------------------------------------------------------------------------
    // 内部辅助方法
    // -------------------------------------------------------------------------

    fn ensure_page_exists(&self, page_index: usize) -> Result<()> {
        let total = self.page_count();
        if page_index >= total {
            return Err(PdfEditorError::PageOutOfBounds {
                index: page_index,
                total,
            });
        }
        Ok(())
    }

    fn get_page(&self, page_index: usize) -> Result<PdfPage<'_>> {
        self.ensure_page_exists(page_index)?;
        Ok(self.doc.pages().get(page_index as u16)?)
    }
}
