// 大文件模式：阈值分级与降级策略（纯逻辑，可单测）。
//
// 背景：文件整文件读入内存（Rust 上限 100MB），Markdown 预览每次编辑
// 180ms 防抖后全文渲染，崩溃草稿每 2.5s 全文落盘，自动保存全文写盘。
// 文件变大后这些全文操作是主要卡点，因此按大小/行数分级降级；
// 普通文件行为完全不变，编辑与手动保存始终可用。

export const LARGE_FILE_BYTES = 2 * 1024 * 1024; // 2MB
export const LARGE_FILE_LINES = 50_000;
export const HUGE_FILE_BYTES = 20 * 1024 * 1024; // 20MB
export const HUGE_FILE_LINES = 500_000;

export type LargeFileLevel = "normal" | "large" | "huge";

export interface LargeFileInfo {
  level: LargeFileLevel;
  /** 磁盘字节数（未知时以内容字符数近似） */
  sizeBytes: number;
  lineCount: number;
}

export interface LargeFilePolicy {
  /** Markdown 预览：auto=实时渲染，manual=仅进入预览/手动触发时渲染，disabled=禁用 */
  preview: "auto" | "manual" | "disabled";
  /** 语法高亮语言包 */
  syntaxHighlight: boolean;
  /** 自动折行（大文件强制关，避免长行重排版） */
  wordWrap: boolean;
  /** 崩溃草稿全文持久化（关闭时未保存修改仍有关闭确认，不静默丢数据） */
  draftPersist: boolean;
  /** 自动保存（关闭后仍可手动 Ctrl+S） */
  autoSave: boolean;
  /** 高亮标注持久化 */
  highlightPersist: boolean;
  /** 打开前确认 */
  confirmOpen: boolean;
}

const POLICIES: Record<LargeFileLevel, LargeFilePolicy> = {
  normal: {
    preview: "auto",
    syntaxHighlight: true,
    wordWrap: true,
    draftPersist: true,
    autoSave: true,
    highlightPersist: true,
    confirmOpen: false,
  },
  large: {
    preview: "manual",
    syntaxHighlight: false,
    wordWrap: false,
    draftPersist: false,
    autoSave: false,
    highlightPersist: false,
    confirmOpen: false,
  },
  huge: {
    preview: "disabled",
    syntaxHighlight: false,
    wordWrap: false,
    draftPersist: false,
    autoSave: false,
    highlightPersist: false,
    confirmOpen: true,
  },
};

export function largeFilePolicy(level: LargeFileLevel): LargeFilePolicy {
  return POLICIES[level];
}

export function classifyLargeFile(sizeBytes: number, lineCount: number): LargeFileLevel {
  if (sizeBytes > HUGE_FILE_BYTES || lineCount > HUGE_FILE_LINES) return "huge";
  if (sizeBytes > LARGE_FILE_BYTES || lineCount > LARGE_FILE_LINES) return "large";
  return "normal";
}

/** 统计行数（不分配数组；空内容为 1 行，与 CodeMirror doc.lines 一致）。 */
export function countLines(content: string): number {
  if (content.length === 0) return 1;
  let lines = 1;
  let idx = content.indexOf("\n");
  while (idx !== -1) {
    lines += 1;
    idx = content.indexOf("\n", idx + 1);
  }
  // 末尾换行不额外产生空行计数差异可接受：与 doc.lines 相差至多 1，不影响阈值判定
  return content.endsWith("\n") ? lines - 1 : lines;
}

export function inspectLargeFile(content: string, sizeBytes?: number | null): LargeFileInfo {
  const bytes = Math.max(sizeBytes ?? 0, content.length);
  const lineCount = countLines(content);
  return { level: classifyLargeFile(bytes, lineCount), sizeBytes: bytes, lineCount };
}

export function isLargeFile(info: LargeFileInfo | undefined): boolean {
  return info !== undefined && info.level !== "normal";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 状态栏/提示文案：列明已降级项。 */
export function largeFileNotice(info: LargeFileInfo): string {
  const size = formatBytes(info.sizeBytes);
  if (info.level === "huge") {
    return `超大文件模式（${size}，${info.lineCount} 行）：已禁用 Markdown 预览、语法高亮、自动折行、自动保存与草稿恢复，编辑后请手动保存`;
  }
  return `大文件模式（${size}，${info.lineCount} 行）：预览改为手动刷新，已关闭语法高亮、自动折行、自动保存与草稿恢复，编辑后请手动保存`;
}
