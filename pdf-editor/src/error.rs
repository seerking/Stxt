use std::path::PathBuf;
use thiserror::Error;

pub type Result<T> = std::result::Result<T, PdfEditorError>;

#[derive(Debug, Error)]
pub enum PdfEditorError {
    #[error("PDFium library error: {0}")]
    Pdfium(#[from] pdfium_render::prelude::PdfiumError),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("Page index {index} out of bounds (total pages: {total})")]
    PageOutOfBounds { index: usize, total: usize },

    #[error("Invalid page range: {0}")]
    InvalidPageRange(String),

    #[error("Invalid page order: expected permutation of 0..{expected}, got {actual:?}")]
    InvalidPageOrder { expected: usize, actual: Vec<usize> },

    #[error("Text object index {index} not found on page {page}")]
    TextObjectNotFound { page: usize, index: usize },

    #[error("Font not found: {0}")]
    FontNotFound(String),

    #[error("Invalid font file ({path}): {reason}")]
    InvalidFont { path: PathBuf, reason: String },

    #[error("Invalid render parameter: {0}")]
    InvalidRenderParam(String),
}
