// 类型化 IPC 的载荷类型：与 Rust 侧 serde 结构体逐字段对齐（snake_case 原样保留）。
// 对应 src-tauri/src/fs_ops.rs、local_media.rs、storage.rs、updater.rs。
// 注意 Tauri command 的顶层参数名走 camelCase 转换（见各 ipc/*.ts 封装），
// 但结构体字段不转换，保持 Rust 字段名。

export type EolMode = "CRLF" | "LF";

/** fs_ops::FileMeta */
export interface FileMeta {
  exists: boolean;
  mtime_ms: number;
  size_bytes: number;
}

/**
 * fs_ops::FileReadResult（本地与 SFTP 远程读取共用同一结构体）。
 * eol/mtime_ms/size_bytes 在 Rust 侧为必填；detected_image_mime 有
 * skip_serializing_if，缺失时字段不存在。
 */
export interface FileReadResult {
  content: string;
  encoding: string;
  eol: EolMode;
  mtime_ms: number;
  size_bytes: number;
  detected_image_mime?: string;
}

/** fs_ops::ImageReadResult（read_image_file，当前前端未调用） */
export interface ImageReadResult {
  data_url: string;
  size_bytes: number;
  mime: string;
}

/** local_media::ImageMediaResult（本地与 SFTP 图片/PDF 共用） */
export type PdfMediaResult = ImageMediaResult;
export interface ImageMediaResult {
  url: string;
  size_bytes: number;
  mime: string;
}

/** fs_ops::CustomFontInfo */
export interface CustomFontInfo {
  name: string;
  file_name: string;
  ext: string;
}

/** storage::DraftEntry */
export interface DraftEntry {
  id: string;
  path: string | null;
  title: string;
  content: string;
  encoding: string;
  eol: string;
  file_type: string;
  updated_at_ms: number;
}

/** storage::DataDirInfo（get_data_dir_info，当前前端未调用） */
export interface DataDirInfo {
  path: string;
  portable: boolean;
}

/** search::SearchRequest */
export interface SearchRequest {
  root: string;
  query: string;
  is_regex: boolean;
  case_sensitive: boolean;
  whole_word: boolean;
  max_results: number | null;
  request_id: number;
}

/** search::SearchMatch */
export interface SearchMatch {
  line: number;
  column: number;
  end_column: number;
  preview: string;
  preview_match_start: number;
  preview_match_end: number;
}

/** search::SearchFileResult */
export interface SearchFileResult {
  path: string;
  relative_path: string;
  matches: SearchMatch[];
}

/** search::SearchResult */
export interface SearchResult {
  files: SearchFileResult[];
  total_matches: number;
  total_files: number;
  scanned_files: number;
  skipped_files: number;
  truncated: boolean;
  cancelled: boolean;
  elapsed_ms: number;
}

/** search::ReplaceRequest */
export interface ReplaceRequest {
  root: string;
  query: string;
  replacement: string;
  is_regex: boolean;
  case_sensitive: boolean;
  whole_word: boolean;
  exclude_paths: string[];
  request_id: number;
}

/** search::ReplaceResult */
export interface ReplaceResult {
  files_changed: number;
  replacements: number;
  changed_files: string[];
  skipped_excluded: number;
  errors: string[];
  cancelled: boolean;
}

/** updater::UpdateInfo */
export interface UpdateInfo {
  has_update: boolean;
  current_version: string;
  latest_version: string;
  download_url: string;
  file_size: number;
  release_notes: string;
  sha256_available: boolean;
}
