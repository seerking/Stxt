// 应用共享类型。Markdown 预览与 SFTP 面板保持 type-only 引用，不进首屏 chunk。
import type { EditorState } from "@codemirror/state";
import type { FileTypeId } from "../fileTypes";
import type { ImageTabData } from "../imageViewer";
import type { RemoteTabSource, SftpTabState } from "../sftpTypes";

export type MarkdownPreviewController = import("../markdownPreview").MarkdownPreviewController;
export type SftpWorkspaceController = import("../sftpPanel").SftpWorkspaceController;

export type EolMode = "CRLF" | "LF";

export interface FileMeta {
  exists: boolean;
  mtime_ms: number;
  size_bytes: number;
}

export interface FileReadResult {
  content: string;
  encoding: string;
  eol?: EolMode;
  mtime_ms?: number;
  size_bytes?: number;
  detected_image_mime?: string;
}

export interface ImageMediaResult {
  url: string;
  size_bytes: number;
  mime: string;
}

export type ViewMode = "edit" | "md-read" | "md-split";

export interface TabItem {
  id: number;
  draftId: string;
  kind: "text" | "image" | "sftp";
  title: string;
  path: string | null;
  encoding: string;
  eol: EolMode;
  fileType: FileTypeId;
  dirty: boolean;
  viewMode: ViewMode;
  state: EditorState;
  diskMtimeMs: number | null;
  diskSizeBytes: number | null;
  externalAlertedMtimeMs: number | null;
  imageData?: ImageTabData;
  remote?: RemoteTabSource;
  sftpState?: SftpTabState;
}

export interface CustomFontInfo {
  name: string;
  file_name: string;
  ext: string;
}

export type PendingConfirmAction =
  | { kind: "tab"; tabId: number }
  | { kind: "window" }
  | { kind: "reopen"; tabId: number; encoding: string }
  | {
      kind: "external-change";
      tabId: number;
      saveOnOverwrite: boolean;
      diskMtimeMs: number;
      diskSizeBytes: number;
    };
