use crate::document::PdfDoc;
use crate::error::Result;
use crate::types::PageRange;
use pdfium_render::prelude::*;
use std::path::Path;

/// PDFium 引擎入口（建议在独立后台工作线程中持有一个实例）
pub struct PdfEngine {
    pdfium: Pdfium,
}

impl PdfEngine {
    /// 自动从当前目录、可执行文件目录或系统路径动态加载 `pdfium.dll`
    pub fn new() -> Result<Self> {
        let bindings = Pdfium::bind_to_library(Pdfium::pdfium_platform_library_name_at_path("./"))
            .or_else(|_| {
                let exe_dir = std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(|d| d.to_path_buf()));
                if let Some(dir) = exe_dir {
                    Pdfium::bind_to_library(Pdfium::pdfium_platform_library_name_at_path(&dir))
                } else {
                    Err(PdfiumError::PdfiumLibraryInternalError(
                        PdfiumInternalError::Unknown,
                    ))
                }
            })
            .or_else(|_| Pdfium::bind_to_system_library())?;

        Ok(Self {
            pdfium: Pdfium::new(bindings),
        })
    }

    /// 从指定路径或目录加载 `pdfium.dll`
    pub fn from_library_path(path_or_dir: &Path) -> Result<Self> {
        let bindings = if path_or_dir.is_dir() {
            Pdfium::bind_to_library(Pdfium::pdfium_platform_library_name_at_path(path_or_dir))?
        } else {
            Pdfium::bind_to_library(path_or_dir)?
        };
        Ok(Self {
            pdfium: Pdfium::new(bindings),
        })
    }

    /// 使用静态链接的 PDFium 库初始化（需启用 `static` feature）
    #[cfg(feature = "static")]
    pub fn new_static() -> Result<Self> {
        let bindings = Pdfium::bind_to_statically_linked_library()?;
        Ok(Self {
            pdfium: Pdfium::new(bindings),
        })
    }

    /// 打开本地 PDF 文件（可选密码）
    pub fn open_file<'a>(&'a self, path: &'a Path, password: Option<&'a str>) -> Result<PdfDoc<'a>> {
        let doc = self.pdfium.load_pdf_from_file(path, password)?;
        Ok(PdfDoc::new(&self.pdfium, doc))
    }

    /// 从内存字节流打开 PDF（可选密码）
    pub fn open_bytes<'a>(&'a self, bytes: Vec<u8>, password: Option<&'a str>) -> Result<PdfDoc<'a>> {
        let doc = self.pdfium.load_pdf_from_byte_vec(bytes, password)?;
        Ok(PdfDoc::new(&self.pdfium, doc))
    }

    /// 创建一个新的空白 PDF 文档
    pub fn create_empty<'a>(&'a self) -> Result<PdfDoc<'a>> {
        let doc = self.pdfium.create_new_pdf()?;
        Ok(PdfDoc::new(&self.pdfium, doc))
    }

    /// 合并多个本地 PDF 文件并输出到目标路径
    pub fn merge_files(&self, input_paths: &[&Path], output_path: &Path) -> Result<()> {
        let mut merged = self.pdfium.create_new_pdf()?;
        let mut dest_index: u16 = 0;

        for path in input_paths {
            let src = self.pdfium.load_pdf_from_file(path, None)?;
            let count = src.pages().len();
            for src_idx in 0..count {
                merged
                    .pages_mut()
                    .copy_page_from_document(&src, src_idx, dest_index)?;
                dest_index += 1;
            }
        }

        merged.save_to_file(output_path)?;
        Ok(())
    }

    /// 合并多个内存 PDF 字节流，返回合并后的 PDF 字节流
    pub fn merge_bytes(&self, inputs: &[&[u8]]) -> Result<Vec<u8>> {
        let mut merged = self.pdfium.create_new_pdf()?;
        let mut dest_index: u16 = 0;

        for bytes in inputs {
            let src = self.pdfium.load_pdf_from_byte_slice(bytes, None)?;
            let count = src.pages().len();
            for src_idx in 0..count {
                merged
                    .pages_mut()
                    .copy_page_from_document(&src, src_idx, dest_index)?;
                dest_index += 1;
            }
        }

        Ok(merged.save_to_bytes()?)
    }

    /// 按 1-based 闭区间页码范围拆分本地 PDF 并保存为新文件
    pub fn split_file(
        &self,
        input_path: &Path,
        ranges: &[PageRange],
        output_path: &Path,
    ) -> Result<()> {
        let doc = self.open_file(input_path, None)?;
        let bytes = doc.extract_pages_to_bytes(ranges)?;
        std::fs::write(output_path, bytes)?;
        Ok(())
    }
}
