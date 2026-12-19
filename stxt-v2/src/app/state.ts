// 全局可变状态：原 main.ts 的顶层 let/const 集中为单个共享对象，
// 各模块通过 ctx 读写，避免循环依赖。DOM 引用与函数槽位在组装阶段合并进同一对象。
import { Compartment } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { HighlightColor } from "../highlighter";
import type { ImageLightbox, ImageViewerController } from "../imageViewer";
import type { AppSettings } from "../settings";
import type { SftpDoubleClickAction } from "../sftpTypes";
import type { ClosedTabEntry } from "../tabContext";
import type {
  CustomFontInfo,
  MarkdownPreviewController,
  PdfViewerController,
  PendingConfirmAction,
  SftpWorkspaceController,
  TabItem,
} from "./types";

export const RECENT_STORAGE_KEY = "stxt_recent_files_v1";

export function createState(initialSettings: AppSettings) {
  return {
    themeCompartment: new Compartment(),
    langCompartment: new Compartment(),
    wrapCompartment: new Compartment(),

    nextTabId: 1,
    tabs: [] as TabItem[],
    activeTabId: null as number | null,
    /** 已关闭标签栈（Ctrl+Shift+T 重开），仅内存不持久化 */
    closedTabs: [] as ClosedTabEntry[],

    isDark: initialSettings.isDark,
    themeStyle: initialSettings.themeStyle,
    wordWrapEnabled: initialSettings.wordWrap,
    showToc: initialSettings.showToc,
    isPinned: false,

    editorFontSize: initialSettings.fontSize,
    editorFontFamily: initialSettings.fontFamily,
    editorLineHeight: initialSettings.lineHeight,
    restoreSessionEnabled: initialSettings.restoreSession,
    mdDefaultReader: initialSettings.mdDefaultReader,
    autoSaveEnabled: initialSettings.autoSave,
    autoSaveDelayMs: initialSettings.autoSaveDelayMs,
    defaultNewEncoding: initialSettings.defaultEncoding,
    defaultImageBg: initialSettings.defaultImageBg,
    updateRouteMode: initialSettings.updateRouteMode,
    activeHighlightColor: initialSettings.highlightColor as HighlightColor,
    sftpDoubleClickAction: initialSettings.sftpDoubleClickAction as SftpDoubleClickAction,
    sftpMaxConcurrency: initialSettings.sftpMaxConcurrency,
    sftpShowHidden: initialSettings.sftpShowHidden,
    readingFontSize: initialSettings.readingFontSize,
    readingWidth: initialSettings.readingWidth,
    readingFullscreen: initialSettings.readingFullscreen,
    /** 阅读模式沉浸覆盖态（仅内存，不进会话恢复） */
    readingModeActive: false,

    customFonts: [] as CustomFontInfo[],
    loadedCustomFontNames: new Set<string>(),
    highlightSaveTimers: new Map<number, number>(),
    savingTabIds: new Set<number>(),
    autoSaveTimers: new Map<number, number>(),

    // 以下三者在组装序列的 initEditorView / initImageControllers 中赋值，
    // 赋值前没有任何代码路径会读取它们（与原顶层 const 的创建时机一致）。
    editorView: undefined as unknown as EditorView,
    imageLightbox: undefined as unknown as ImageLightbox,
    imageViewer: undefined as unknown as ImageViewerController,

    markdownPreview: null as MarkdownPreviewController | null,
    markdownPreviewPromise: null as Promise<MarkdownPreviewController> | null,
    sftpController: null as SftpWorkspaceController | null,
    sftpControllerPromise: null as Promise<SftpWorkspaceController> | null,
    pdfController: null as PdfViewerController | null,
    pdfControllerPromise: null as Promise<PdfViewerController> | null,

    pendingConfirmAction: null as PendingConfirmAction | null,
    allowWindowClose: false,
    pendingRemoteConflictTabId: null as number | null,

    newTabMenuActiveIdx: 0,
    newTabMenuAnchor: null as HTMLElement | null,
    openMenuName: null as string | null,
    dragCounter: 0,
  };
}
