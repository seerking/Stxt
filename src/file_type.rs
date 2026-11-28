use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    PlainText,
    Markdown,
    Html,
    Csv,
    Json,
    Log,
    Image,
    Pdf,
    OfficeUnsupported,
}

impl FileKind {
    pub fn from_path(path: &Path) -> Self {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();

        match ext.as_str() {
            "md" | "markdown" | "mdown" => FileKind::Markdown,
            "html" | "htm" => FileKind::Html,
            "csv" | "tsv" => FileKind::Csv,
            "json" | "jsonl" => FileKind::Json,
            "log" => FileKind::Log,
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" => FileKind::Image,
            "pdf" => FileKind::Pdf,
            "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "wps" | "et" | "dps" => {
                FileKind::OfficeUnsupported
            }
            _ => FileKind::PlainText,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            FileKind::PlainText => "纯文本",
            FileKind::Markdown => "Markdown",
            FileKind::Html => "HTML",
            FileKind::Csv => "CSV 表格",
            FileKind::Json => "JSON",
            FileKind::Log => "日志",
            FileKind::Image => "图片",
            FileKind::Pdf => "PDF 文档",
            FileKind::OfficeUnsupported => "Office 文档",
        }
    }

    #[allow(dead_code)]
    pub fn is_text_editable(self) -> bool {
        matches!(
            self,
            FileKind::PlainText
                | FileKind::Markdown
                | FileKind::Html
                | FileKind::Csv
                | FileKind::Json
                | FileKind::Log
        )
    }

    pub fn supports_live_preview(self) -> bool {
        matches!(self, FileKind::Markdown | FileKind::Html | FileKind::Csv)
    }

    pub fn supports_rich_edit(self) -> bool {
        matches!(self, FileKind::Markdown | FileKind::Html)
    }
}
