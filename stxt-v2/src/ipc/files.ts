// 本地文件 / 图片 / 自定义字体 command 的类型化封装（fs_ops.rs、local_media.rs）。
// 参数名按 Tauri 约定 camelCase 传递，Rust 侧自动映射回 snake_case。
import { invoke } from "./errors";
import type {
  CustomFontInfo,
  EolMode,
  FileMeta,
  FileReadResult,
  ImageMediaResult,
  ImageReadResult,
  PdfMediaResult,
  ReplaceRequest,
  ReplaceResult,
  SearchRequest,
  SearchResult,
} from "./types";

export function statFile(path: string): Promise<FileMeta> {
  return invoke<FileMeta>("stat_file", { path });
}

export function readTextFile(path: string): Promise<FileReadResult> {
  return invoke<FileReadResult>("read_text_file", { path });
}

export function readTextFileWithEncoding(
  path: string,
  encoding: string
): Promise<FileReadResult> {
  return invoke<FileReadResult>("read_text_file_with_encoding", { path, encoding });
}

/** eol 为 Rust Option<String>：传 null 表示后端按平台默认处理。 */
export function writeTextFile(
  path: string,
  content: string,
  encoding: string,
  eol: EolMode | null
): Promise<FileMeta> {
  return invoke<FileMeta>("write_text_file", { path, content, encoding, eol });
}

/** 当前前端未调用，保留封装与 Rust command 对齐。 */
export function readImageFile(path: string): Promise<ImageReadResult> {
  return invoke<ImageReadResult>("read_image_file", { path });
}

export function listSiblingImages(path: string): Promise<string[]> {
  return invoke<string[]>("list_sibling_images", { path });
}

export function resolveImageMedia(path: string): Promise<ImageMediaResult> {
  return invoke<ImageMediaResult>("resolve_image_media", { path });
}

export function resolvePdfMedia(path: string): Promise<PdfMediaResult> {
  return invoke<PdfMediaResult>("resolve_pdf_media", { path });
}

export function importCustomFont(sourcePath: string): Promise<CustomFontInfo> {
  return invoke<CustomFontInfo>("import_custom_font", { sourcePath });
}

export function listCustomFonts(): Promise<CustomFontInfo[]> {
  return invoke<CustomFontInfo[]>("list_custom_fonts");
}

/** 当前前端未调用，保留封装与 Rust command 对齐。 */
export function readCustomFontData(fileName: string): Promise<string> {
  return invoke<string>("read_custom_font_data", { fileName });
}

export function deleteCustomFont(fileName: string): Promise<void> {
  return invoke<void>("delete_custom_font", { fileName });
}

export function resolveCustomFontUrl(fileName: string): Promise<string> {
  return invoke<string>("resolve_custom_font_url", { fileName });
}

/** 文件夹全局搜索（search.rs）：结果按文件分组，带上限/截断/取消。 */
export function searchInFolder(request: SearchRequest): Promise<SearchResult> {
  return invoke<SearchResult>("search_in_folder", { request });
}

export function cancelSearch(requestId: number): Promise<void> {
  return invoke<void>("cancel_search", { requestId });
}

/** 文件夹全部替换：后端原子写 + 编码保持，exclude_paths 中的文件跳过。 */
export function replaceInFolder(request: ReplaceRequest): Promise<ReplaceResult> {
  return invoke<ReplaceResult>("replace_in_folder", { request });
}
