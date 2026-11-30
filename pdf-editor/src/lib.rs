//! # stxt-pdf-editor
//!
//! 独立的无界面（headless）Windows x64 PDF 编辑引擎，基于 PDFium 提供纯 Rust API：
//! - 文档打开（文件/字节流）、页面尺寸查询、RGBA8 渲染
//! - 页面级操作：合并、拆分、删除、旋转、移动/重排
//! - 文字块提取与内容编辑，内置 Windows `.ttc` 字体提取与 CID 中文字体子集嵌入
//! - 内置 `UndoStack`，支持对页面操作与文字修改执行 `undo()` / `redo()`

pub mod document;
pub mod engine;
pub mod error;
pub mod fonts;
pub mod types;
pub mod undo;

pub use document::PdfDoc;
pub use engine::PdfEngine;
pub use error::{PdfEditorError, Result};
pub use types::{
    FontSource, PageRange, PageRotation, PageSize, PdfRectF, RenderOptions, RenderedPage,
    RgbaColor, TextBlock, TextInsertOptions, UndoState,
};
pub use undo::{HistoryEntry, UndoStack};
