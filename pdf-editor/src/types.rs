use serde::{Deserialize, Serialize};

/// PDF 页面尺寸（单位：pt，1 pt = 1/72 inch）
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct PageSize {
    pub width_pt: f32,
    pub height_pt: f32,
}

/// PDF 坐标系下的矩形边界框（原点在页面左下角，单位：pt）
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct PdfRectF {
    pub left: f32,
    pub bottom: f32,
    pub right: f32,
    pub top: f32,
}

impl PdfRectF {
    pub fn width(&self) -> f32 {
        (self.right - self.left).max(0.0)
    }

    pub fn height(&self) -> f32 {
        (self.top - self.bottom).max(0.0)
    }
}

/// RGBA 颜色（0-255）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RgbaColor {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

impl Default for RgbaColor {
    fn default() -> Self {
        Self {
            r: 0,
            g: 0,
            b: 0,
            a: 255,
        }
    }
}

/// 渲染参数配置
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct RenderOptions {
    /// 目标 DPI（标准 PDF 为 72.0，屏幕高清预览常用 144.0 或 150.0）
    pub dpi: f32,
    /// 额外缩放比例（1.0 为原始比例）
    pub scale: f32,
    /// 是否渲染表单字段
    pub render_form_data: bool,
    /// 是否渲染批注
    pub render_annotations: bool,
}

impl Default for RenderOptions {
    fn default() -> Self {
        Self {
            dpi: 150.0,
            scale: 1.0,
            render_form_data: true,
            render_annotations: true,
        }
    }
}

/// 渲染后的页面像素数据（RGBA8，行优先，每像素 4 字节）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenderedPage {
    pub width: u32,
    pub height: u32,
    pub rgba8: Vec<u8>,
}

/// 页面顺时针旋转角度
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PageRotation {
    Degrees0,
    Degrees90,
    Degrees180,
    Degrees270,
}

/// 1-based 闭区间页码范围（用于拆分），例如 1..=3 表示第 1 到第 3 页
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageRange {
    pub start_page: usize,
    pub end_page: usize,
}

impl PageRange {
    pub fn new(start_page: usize, end_page: usize) -> Self {
        Self {
            start_page,
            end_page,
        }
    }
}

/// 从页面中提取的文字块信息
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TextBlock {
    /// 对象在当前页面对象列表中的索引（用于定位替换或删除）
    pub object_index: usize,
    /// 文字内容
    pub text: String,
    /// PDF 坐标系边界框（pt，左下角为原点）
    pub bounds: PdfRectF,
    /// 实际渲染字号（pt）
    pub font_size: f32,
    /// 字体名称
    pub font_name: String,
    /// 该字体是否已嵌入 PDF
    pub is_font_embedded: bool,
    /// 填充颜色
    pub color: RgbaColor,
}

/// 字体来源指定方式
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum FontSource {
    /// 自动按名称查找 Windows 系统字体（如 "微软雅黑" / "msyh" / "宋体" / "simsun" / "黑体"）
    WindowsSystem(String),
    /// 指定本地字体文件路径（支持 .ttf / .otf / .ttc）
    FilePath(String),
    /// 直接传入字体文件字节流（支持 .ttf / .otf / .ttc）
    Bytes(Vec<u8>),
}

/// 新增文本框或替换文字时的样式配置
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TextInsertOptions {
    /// 左下角 X 坐标（PDF 坐标系，pt）
    pub x_pt: f32,
    /// 基线 Y 坐标（PDF 坐标系，pt）
    pub y_pt: f32,
    /// 字号（pt）
    pub font_size: f32,
    /// 文字颜色
    pub color: RgbaColor,
    /// 字体来源
    pub font: FontSource,
}

/// 撤销/重做栈的状态摘要（便于桌面端 UI 刷新按钮状态与提示文本）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UndoState {
    pub can_undo: bool,
    pub can_redo: bool,
    pub undo_count: usize,
    pub redo_count: usize,
    pub next_undo_label: Option<String>,
    pub next_redo_label: Option<String>,
}
