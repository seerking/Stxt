// 应用共享类型。Markdown 预览与 SFTP 面板保持 type-only 引用，不进首屏 chunk。
import type { EditorState } from "@codemirror/state";
import type { FileTypeId } from "../fileTypes";
import type { ImageTabData } from "../imageViewer";
import type { PdfTabData } from "../pdfFile";
import type { RemoteTabSource, SftpTabState } from "../sftpTypes";
import type { LargeFileInfo } from "../largeFile";

export type MarkdownPreviewController = import("../markdownPreview").MarkdownPreviewController;
export type SftpWorkspaceController = import("../sftpPanel").SftpWorkspaceController;
export type PdfViewerController = import("../pdfViewer").PdfViewerController;

// IPC 载荷类型统一定义在 ipc/types.ts（与 Rust serde 结构体对齐），此处 re-export 保持现有 import 不变。
export type { CustomFontInfo, EolMode, FileMeta, FileReadResult, ImageMediaResult } from "../ipc/types";
import type { EolMode } from "../ipc/types";

export type ViewMode = "edit" | "md-read" | "md-split";

export interface TabItem {
  id: number;
  draftId: string;
  kind: "text" | "image" | "sftp" | "pdf" | "ssh";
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
  /** 大文件分级（normal 时仍记录，便于状态栏与降级判定） */
  largeFile?: LargeFileInfo;
  imageData?: ImageTabData;
  pdfData?: PdfTabData;
  remote?: RemoteTabSource;
  sftpState?: SftpTabState;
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
