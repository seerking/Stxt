// 阅读模式纯逻辑：版心/字号钳制、阅读进度、标题行映射（可单测）。
// 沉浸覆盖态的 DOM 编排在 app/reading.ts；此处不触碰 DOM 与设置存储。

export const READING_FONT_SIZE_MIN = 14;
export const READING_FONT_SIZE_MAX = 22;
export const READING_FONT_SIZE_DEFAULT = 16;
export const READING_WIDTH_MIN = 640;
export const READING_WIDTH_MAX = 960;
export const READING_WIDTH_DEFAULT = 760;

export function clampReadingFontSize(val: number): number {
  if (!Number.isFinite(val)) return READING_FONT_SIZE_DEFAULT;
  return Math.max(READING_FONT_SIZE_MIN, Math.min(READING_FONT_SIZE_MAX, Math.round(val)));
}

export function clampReadingWidth(val: number): number {
  if (!Number.isFinite(val)) return READING_WIDTH_DEFAULT;
  // 以 20px 为步进，与设置滑杆一致
  const stepped = Math.round(val / 20) * 20;
  return Math.max(READING_WIDTH_MIN, Math.min(READING_WIDTH_MAX, stepped));
}

/** 阅读进度 0..1：内容不足一屏时视为已读完（进度条满格）。 */
export function readingProgress(scrollTop: number, scrollHeight: number, clientHeight: number): number {
  const max = scrollHeight - clientHeight;
  if (!Number.isFinite(scrollTop) || max <= 0) return 1;
  return Math.max(0, Math.min(1, scrollTop / max));
}

export function scrollTopForRatio(ratio: number, scrollHeight: number, clientHeight: number): number {
  const max = Math.max(0, scrollHeight - clientHeight);
  const r = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  return Math.round(r * max);
}

/** 光标行在全文中的比例（进入阅读模式无标题可定位时的兜底）。 */
export function lineRatio(line: number, totalLines: number): number {
  if (totalLines <= 1) return 0;
  return Math.max(0, Math.min(1, (line - 1) / (totalLines - 1)));
}

export interface HeadingLine {
  /** 1-based 源码行号 */
  line: number;
  level: number;
  text: string;
}

/**
 * 提取 ATX 标题（# ~ ####，与预览大纲 h1-h4 对齐）的源码行号，
 * 跳过围栏代码块内的 # 行。顺序与预览 DOM 中 h1-h4 的顺序一致，
 * 供进入/退出阅读模式时在光标行与预览标题之间互相定位。
 */
export function extractHeadingLines(text: string): HeadingLine[] {
  const out: HeadingLine[] = [];
  const lines = text.split("\n");
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const fenceMatch = raw.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const m = raw.match(/^\s{0,3}(#{1,4})\s+(.+?)\s*#*\s*$/);
    if (m) {
      out.push({ line: i + 1, level: m[1].length, text: m[2].trim() });
    }
  }
  return out;
}

/** 光标行之前（含）最后一个标题的下标；无则 -1。 */
export function headingIndexForLine(headings: HeadingLine[], line: number): number {
  let idx = -1;
  for (let i = 0; i < headings.length; i++) {
    if (headings[i].line <= line) idx = i;
    else break;
  }
  return idx;
}

/**
 * 退出阅读模式时由预览滚动位置反推源码行：
 * 取顶部已越过的最后一个标题行；尚未越过任何标题时按滚动比例估算。
 */
export function lineForReadingExit(
  headings: HeadingLine[],
  headingOffsets: number[],
  scrollTop: number,
  ratio: number,
  totalLines: number
): number {
  let line = 0;
  for (let i = 0; i < headings.length && i < headingOffsets.length; i++) {
    // 标题进入视口顶部 80px 内即视为当前章节
    if (headingOffsets[i] <= scrollTop + 80) line = headings[i].line;
    else break;
  }
  if (line > 0) return Math.min(line, Math.max(1, totalLines));
  return Math.max(1, Math.min(totalLines, Math.round(ratio * Math.max(0, totalLines - 1)) + 1));
}
