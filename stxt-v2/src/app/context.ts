// 共享上下文接口：状态（state.ts）+ DOM 引用（dom.ts）+ 各模块注册的函数槽位。
// 模块之间只通过 ctx 互相调用，不直接 import 对方，避免循环依赖；
// register* 阶段仅定义函数并挂到 ctx，init* 阶段才执行绑定等副作用。
import type { EditorState } from "@codemirror/state";
import type { FileTypeId } from "../fileTypes";
import type { HighlightColor } from "../highlighter";
import type { ImageTabData } from "../imageViewer";
import type { PdfTabData } from "../pdfFile";
import type { DraftEntry } from "../persistence";
import type { RemoteTabSource } from "../sftpTypes";
import type {
  queryAutoSaveButtonDom,
  queryConfirmDom,
  queryCoreDom,
  queryCustomFontsDom,
  queryDropOverlayDom,
  queryEncodingMenuDom,
  queryGotoDom,
  queryHighlightDom,
  queryMenuChecksDom,
  queryMenubarDom,
  queryNewTabMenuDom,
  queryPinDom,
  queryRecentDom,
  queryRemoteConflictDom,
  querySettingsDom,
  queryThemeIconDom,
} from "./dom";
import type { createState } from "./state";
import type {
  EolMode,
  MarkdownPreviewController,
  PdfViewerController,
  PendingConfirmAction,
  SftpWorkspaceController,
  TabItem,
  ViewMode,
} from "./types";

export type AppDom = ReturnType<typeof queryCoreDom> &
  ReturnType<typeof queryRecentDom> &
  ReturnType<typeof queryConfirmDom> &
  ReturnType<typeof queryRemoteConflictDom> &
  ReturnType<typeof queryNewTabMenuDom> &
  ReturnType<typeof queryHighlightDom> &
  ReturnType<typeof queryThemeIconDom> &
  ReturnType<typeof querySettingsDom> &
  ReturnType<typeof queryCustomFontsDom> &
  ReturnType<typeof queryMenubarDom> &
  ReturnType<typeof queryMenuChecksDom> &
  ReturnType<typeof queryAutoSaveButtonDom> &
  ReturnType<typeof queryGotoDom> &
  ReturnType<typeof queryPinDom> &
  ReturnType<typeof queryEncodingMenuDom> &
  ReturnType<typeof queryDropOverlayDom>;

export type AppContext = ReturnType<typeof createState> &
  AppDom & {
  saveAllSettings(): void;
  customFontCssValue(name: string): string;
  ensureCustomFontLoaded(fontFamilyCss: string): Promise<void>;
  applyFontSettings(): void;
  isMarkdownFile(path: string | null, title?: string): boolean;
  scheduleHighlightPersist(tabId: number, path: string | null, state: EditorState): void;
  scheduleTabDraft(tabId: number): void;
  createEditorState(content: string, path: string | null, fileType?: FileTypeId, largeFile?: import("../largeFile").LargeFileInfo): EditorState;
  getActiveTab(): TabItem | undefined;
  renderTabs(): void;
  ensureMarkdownPreview(): Promise<MarkdownPreviewController>;
  ensureSftpController(): Promise<SftpWorkspaceController>;
  ensurePdfController(): Promise<PdfViewerController>;
  ensureLangForTab(tab: TabItem): void;
  getRecentFiles(): string[];
  recordRecentFile(filePath: string): void;
  renderRecentMenu(): void;
  updateStatusBar(): void;
  updatePreview(preserveScroll?: boolean): void;
  syncTocVisibility(): void;
  applyViewMode(mode: ViewMode, focusEditor?: boolean): void;
  toggleSplitView(): void;
  enterReadingMode(): Promise<void>;
  exitReadingMode(restoreFocus?: boolean): Promise<void>;
  toggleReadingMode(): Promise<void>;
  isReadingModeAvailable(): boolean;
  applyReadingSettings(): void;
  ensureImageTabLoaded(tab: TabItem): Promise<void>;
  navigateSiblingImage(direction: -1 | 1): Promise<void>;
  ensurePdfTabLoaded(tab: TabItem): Promise<void>;
  reloadTabFromDisk(tabId: number, silent?: boolean): Promise<void>;
  checkExternalModification(tab: TabItem | undefined): Promise<void>;
  switchTab(id: number): void;
  createNewTab(title?: string, path?: string | null, content?: string, encoding?: string, fileType?: FileTypeId, initialViewMode?: ViewMode, eol?: EolMode, diskMeta?: { mtimeMs?: number; sizeBytes?: number; draftId?: string; dirty?: boolean; remote?: RemoteTabSource; }): TabItem;
  createNewTabByType(typeId: FileTypeId): void;
  setActiveTabFileType(typeId: FileTypeId): void;
  createImageTab(title: string, path: string | null, initialData?: Partial<ImageTabData>, activate?: boolean, remote?: RemoteTabSource): TabItem;
  createPdfTab(title: string, path: string | null, initialData?: Partial<PdfTabData>, activate?: boolean, remote?: RemoteTabSource): TabItem;
  openSftpTab(autoOpenConnect?: boolean): TabItem;
  openRemoteFile(sessionId: string, siteLabel: string, remotePath: string, name: string): Promise<void>;
  hasDirtyTextTabs(): boolean;
  openConfirmModal(action: PendingConfirmAction, message: string, saveLabel: string, discardLabel: string): void;
  clearAllActiveDrafts(): Promise<void>;
  finalizeWindowClose(discardDrafts?: boolean): Promise<void>;
  requestWindowClose(): void;
  forceCloseTab(id: number): void;
  closeTab(id: number): void;
  performReopenWithEncoding(tabId: number, enc: string): Promise<void>;
  closeRemoteSaveConflictModal(): void;
  closeOtherTabs(keepId?: number): void;
  closeTabsToRight(id: number): void;
  closeAllTabs(): void;
  reopenClosedTab(): Promise<void>;
  openTabContextMenu(tabId: number, x: number, y: number): void;
  closeTabContextMenu(restoreFocus?: boolean): void;
  openFileByPath(p: string, lazyIfImage?: boolean): Promise<void>;
  openFileDialog(): Promise<void>;
  saveTabById(tabId: number, forceSaveAs?: boolean, skipExternalCheck?: boolean): Promise<boolean>;
  saveCurrentTab(forceSaveAs?: boolean): Promise<boolean>;
  saveAllTabs(): Promise<boolean>;
  ensureEditableModeForAction(): void;
  syncEmptyState(): void;
  isNewTabTypeMenuOpen(): boolean;
  syncNewTabMenuHighlight(): void;
  closeNewTabTypeMenu(): void;
  openNewTabTypeMenu(anchorEl?: HTMLElement, allowToggle?: boolean): void;
  applyHighlightColorUI(color: HighlightColor, opts?: { persist?: boolean }): void;
  persistActiveTabHighlights(): void;
  syncThemeIcon(): void;
  syncSettingsPanelValues(): void;
  syncCustomFontOptions(): void;
  renderCustomFontsList(): void;
  refreshCustomFonts(): Promise<void>;
  saveSession(): void;
  reloadMemorySettingsFromStorage(): void;
  restoreCrashDraft(draft: DraftEntry): void;
  initStartup(): Promise<void>;
  closeMenubar(): void;
  openMenubarByName(name: string): void;
  bindMenuAction(id: string, action: () => void | Promise<void>): void;
  syncViewMenuChecks(mode: ViewMode): void;
  syncWordWrapUI(): void;
  syncAutoSaveUI(): void;
  toggleAutoSave(): void;
  openGotoModal(): void;
  confirmGotoLine(): void;
  toggleToc(): void;
  toggleWindowPin(): Promise<void>;
  isAnyModalOpen(): boolean;
  isFormElementFocused(): boolean;
  clearTabTimers(tabId: number): void;
  scheduleAutoSave(tabId: number): void;
  cancelConfirmClose(): void;
  };
