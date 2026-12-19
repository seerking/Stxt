// PDF 只读查看的轻量纯逻辑与标签数据（不 import pdf.js，可进首屏）。
// 重型渲染器在 pdfViewer.ts，打开 PDF 标签时才动态加载。

export function isPdfFile(path: string | null, title?: string): boolean {
  const raw = (path || title || "").trim();
  if (!raw) return false;
  const base = raw.split(/[\\/]/).pop() || raw;
  return /\.pdf$/i.test(base);
}

export interface PdfTabData {
  /** 本地/SFTP 经 stxt-local 协议解析出的 URL；未解析为 null */
  url: string | null;
  /** 浏览器拖放等无路径来源的原始字节 */
  data: ArrayBuffer | null;
  sizeBytes: number;
  numPages: number;
  /** 当前页（1 起） */
  page: number;
  /** 缩放倍率（1 = 100%）；fitWidth 时由容器宽度推导并回写 */
  scale: number;
  fitWidth: boolean;
  /** 文档标题元数据（有则状态栏展示） */
  docTitle: string;
  outlineOpen: boolean;
  /** 关闭标签时由渲染器注入的资源释放回调 */
  dispose?: () => void;
}

export function createDefaultPdfData(): PdfTabData {
  return {
    url: null,
    data: null,
    sizeBytes: 0,
    numPages: 0,
    page: 1,
    scale: 1,
    fitWidth: true,
    docTitle: "",
    outlineOpen: false,
  };
}

export const PDF_ZOOM_STORAGE_KEY = "stxt_pdf_zoom";
export const PDF_MIN_SCALE = 0.25;
export const PDF_MAX_SCALE = 4;
export const PDF_ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

export function clampScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  return Math.min(PDF_MAX_SCALE, Math.max(PDF_MIN_SCALE, scale));
}

/** 按预设档位步进缩放；不在档位上时先吸附到相邻档。 */
export function stepZoom(scale: number, direction: -1 | 1): number {
  const cur = clampScale(scale);
  if (direction > 0) {
    const next = PDF_ZOOM_PRESETS.find((p) => p > cur + 1e-6);
    return next ?? PDF_MAX_SCALE;
  }
  const prev = [...PDF_ZOOM_PRESETS].reverse().find((p) => p < cur - 1e-6);
  return prev ?? PDF_MIN_SCALE;
}

export function clampPage(page: number, numPages: number): number {
  if (!Number.isFinite(page)) return 1;
  const max = Math.max(1, Math.floor(numPages) || 1);
  return Math.min(max, Math.max(1, Math.floor(page)));
}

/** 解析页码输入框：接受纯数字，非法返回 null。 */
export function parsePageInput(raw: string, numPages: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return clampPage(Number(trimmed), numPages);
}

export interface PdfTextMatch {
  /** 页码（1 起） */
  page: number;
  /** 在该页拼接文本中的起始偏移 */
  start: number;
  end: number;
}

/**
 * 在逐页拼接文本中查找全部匹配（大小写不敏感，空白归一：
 * 查询中的连续空白匹配文本中任意连续空白，适配 PDF 文本项拼接）。
 */
export function findTextMatches(pageTexts: readonly string[], query: string): PdfTextMatch[] {
  const q = query.trim();
  if (!q) return [];
  const pattern = q
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  const re = new RegExp(pattern, "gi");
  const matches: PdfTextMatch[] = [];
  pageTexts.forEach((text, idx) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      matches.push({ page: idx + 1, start: m.index, end: m.index + m[0].length });
      if (m[0].length === 0) re.lastIndex++;
      if (matches.length >= 2000) return;
    }
  });
  return matches;
}

/** 适应宽度缩放：页面 CSS 宽度 = 容器可用宽度（留边距），并夹在缩放范围内。 */
export function fitWidthScale(containerWidth: number, pageWidthPt: number, padding = 48): number {
  if (containerWidth <= padding || pageWidthPt <= 0) return 1;
  return clampScale((containerWidth - padding) / pageWidthPt);
}
