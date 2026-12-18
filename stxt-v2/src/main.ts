import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, undo, redo, selectAll } from "@codemirror/commands";
import { searchKeymap, openSearchPanel, findNext, findPrevious } from "@codemirror/search";
import { oneDark } from "@codemirror/theme-one-dark";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  FileTypeId,
  buildSaveFilters,
  buildUntitledTitle,
  detectFileTypeFromName,
  getFileTypeDef,
  isFileTypeId,
  cachedLangExtension,
  loadLangExtension,
  renderFileTypeMenus,
  replaceUntitledExtension,
} from "./fileTypes";
import {
  HIGHLIGHT_COLORS,
  HighlightColor,
  clearAllHighlights,
  hasHighlights,
  highlightField,
  highlightSelectionOrLine,
  loadSavedHighlights,
  migrateHighlightsPath,
  saveHighlightsForPath,
  setHighlightsEffect,
  unhighlightSelectionOrAtCursor,
} from "./highlighter";
import {
  ImageLightbox,
  ImageTabData,
  ImageViewerController,
  createDefaultImageData,
  formatFileSize,
  isImageFile,
} from "./imageViewer";
import {
  DEFAULT_EDITOR_FONT,
  clampFontSize,
  clampLineHeight,
  loadSettings,
  persistSettings,
} from "./settings";
import {
  DraftEntry,
  cancelDraftTimer,
  clearDraft,
  flushPortableStoreSync,
  hydrateFromPortableStore,
  loadCrashDrafts,
  scheduleDraftSave,
  schedulePortableStoreSync,
} from "./persistence";
import { formatError, showToast } from "./toast";
import { sftpApi } from "./sftpClient";
import {
  RemoteTabSource,
  createInitialSftpTabState,
  SftpDoubleClickAction,
  SftpTabState,
  clampSftpConcurrency,
  isRemoteVirtualPath,
  makeRemoteVirtualPath,
} from "./sftpTypes";

type MarkdownPreviewController = import("./markdownPreview").MarkdownPreviewController;
type SftpWorkspaceController = import("./sftpPanel").SftpWorkspaceController;

type EolMode = "CRLF" | "LF";

interface FileMeta {
  exists: boolean;
  mtime_ms: number;
  size_bytes: number;
}

interface FileReadResult {
  content: string;
  encoding: string;
  eol?: EolMode;
  mtime_ms?: number;
  size_bytes?: number;
  detected_image_mime?: string;
}

interface ImageMediaResult {
  url: string;
  size_bytes: number;
  mime: string;
}

type ViewMode = "edit" | "md-read" | "md-split";

interface TabItem {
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

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

function defaultEolForPlatform(): EolMode {
  return navigator.platform.toLowerCase().includes("win") ? "CRLF" : "LF";
}

function resolveEol(raw: string | undefined): EolMode {
  return raw?.toUpperCase() === "LF" ? "LF" : raw?.toUpperCase() === "CRLF" ? "CRLF" : defaultEolForPlatform();
}

// 由 FILE_TYPES 单一数据源动态渲染三处文件类型菜单
renderFileTypeMenus();

const themeCompartment = new Compartment();
const langCompartment = new Compartment();
const wrapCompartment = new Compartment();

let nextTabId = 1;
const tabs: TabItem[] = [];
let activeTabId: number | null = null;

const initialSettings = loadSettings();
let isDark = initialSettings.isDark;
document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
let themeStyle = initialSettings.themeStyle;
document.documentElement.setAttribute("data-style", themeStyle);
let wordWrapEnabled = initialSettings.wordWrap;
let showToc = initialSettings.showToc;
let isPinned = false;

const tabsContainer = document.getElementById("tabs-container")!;
const tocPane = document.getElementById("toc-pane")!;
const tocList = document.getElementById("toc-list")!;
const editorPane = document.getElementById("editor-pane")!;
const previewPane = document.getElementById("preview-pane")!;
const imagePane = document.getElementById("image-pane")!;
const sftpPane = document.getElementById("sftp-pane")!;
const statusPath = document.getElementById("status-path")!;
const statusMode = document.getElementById("status-mode")!;
const statusCursor = document.getElementById("status-cursor")!;
const statusFileTypeWrap = document.getElementById("status-filetype-wrap")!;
const statusFileType = document.getElementById("status-filetype")!;
const filetypeMenu = document.getElementById("filetype-menu")!;
const newTabTypeMenu = document.getElementById("new-tab-type-menu")!;
const btnNewTab = document.getElementById("btn-new-tab")!;
const btnToolbarNew = document.getElementById("btn-toolbar-new")!;
const statusEncoding = document.getElementById("status-encoding")!;
const statusEol = document.getElementById("status-eol")!;
const statusLines = document.getElementById("status-lines")!;
const btnPreview = document.getElementById("btn-preview")!;
const btnToc = document.getElementById("btn-toc")!;
const btnPin = document.getElementById("btn-pin")!;
const fontSizeLabel = document.getElementById("font-size-label")!;

let editorFontSize = initialSettings.fontSize;
let editorFontFamily = initialSettings.fontFamily;
let editorLineHeight = initialSettings.lineHeight;
let restoreSessionEnabled = initialSettings.restoreSession;
let mdDefaultReader = initialSettings.mdDefaultReader;
let autoSaveEnabled = initialSettings.autoSave;
let autoSaveDelayMs = initialSettings.autoSaveDelayMs;
let defaultNewEncoding = initialSettings.defaultEncoding;
let defaultImageBg = initialSettings.defaultImageBg;
let updateRouteMode = initialSettings.updateRouteMode;
let activeHighlightColor: HighlightColor = initialSettings.highlightColor;
let sftpDoubleClickAction: SftpDoubleClickAction = initialSettings.sftpDoubleClickAction;
let sftpMaxConcurrency = initialSettings.sftpMaxConcurrency;
let sftpShowHidden = initialSettings.sftpShowHidden;

function saveAllSettings() {
  persistSettings({
    isDark,
    themeStyle,
    wordWrap: wordWrapEnabled,
    showToc,
    fontSize: editorFontSize,
    fontFamily: editorFontFamily,
    lineHeight: editorLineHeight,
    restoreSession: restoreSessionEnabled,
    mdDefaultReader,
    autoSave: autoSaveEnabled,
    autoSaveDelayMs,
    defaultEncoding: defaultNewEncoding,
    defaultImageBg,
    updateRouteMode,
    highlightColor: activeHighlightColor,
    sftpDoubleClickAction,
    sftpMaxConcurrency,
    sftpShowHidden,
  });
  schedulePortableStoreSync();
}

interface CustomFontInfo {
  name: string;
  file_name: string;
  ext: string;
}

let customFonts: CustomFontInfo[] = [];
const loadedCustomFontNames = new Set<string>();

function customFontCssValue(name: string): string {
  const safe = name.replace(/"/g, "");
  return `"${safe}", "Microsoft YaHei UI", monospace`;
}

async function ensureCustomFontLoaded(fontFamilyCss: string) {
  const hit = customFonts.find((f) => customFontCssValue(f.name) === fontFamilyCss);
  if (!hit || loadedCustomFontNames.has(hit.name)) return;
  try {
    const fontUrl = await invoke<string>("resolve_custom_font_url", {
      fileName: hit.file_name,
    });
    const face = new FontFace(hit.name, `url("${fontUrl}")`);
    const loaded = await face.load();
    document.fonts.add(loaded);
    loadedCustomFontNames.add(hit.name);
  } catch (e) {
    console.error("加载自定义字体失败:", hit.file_name, e);
    showToast(`加载自定义字体失败：${formatError(e)}`, "error");
  }
}

function applyFontSettings() {
  editorFontSize = clampFontSize(editorFontSize);
  editorLineHeight = clampLineHeight(editorLineHeight);
  void ensureCustomFontLoaded(editorFontFamily);
  document.documentElement.style.setProperty("--editor-size", `${editorFontSize}px`);
  document.documentElement.style.setProperty("--editor-font", editorFontFamily);
  document.documentElement.style.setProperty("--editor-line-height", String(editorLineHeight));
  fontSizeLabel.textContent = `${editorFontSize}px`;
  const setFontEl = document.getElementById("set-font-family") as HTMLSelectElement | null;
  if (setFontEl) setFontEl.value = editorFontFamily;
  saveAllSettings();
}
document.getElementById("btn-font-dec")!.onclick = () => {
  editorFontSize -= 1;
  applyFontSettings();
};
document.getElementById("btn-font-inc")!.onclick = () => {
  editorFontSize += 1;
  applyFontSettings();
};
applyFontSettings();

function isMarkdownFile(path: string | null, title?: string): boolean {
  return detectFileTypeFromName(path || title) === "md";
}

const highlightSaveTimers = new Map<number, number>();

function scheduleHighlightPersist(tabId: number, path: string | null, state: EditorState) {
  if (!path || !hasHighlights(state)) return;
  const prev = highlightSaveTimers.get(tabId);
  if (prev !== undefined) window.clearTimeout(prev);
  const timer = window.setTimeout(() => {
    highlightSaveTimers.delete(tabId);
    const tab = tabs.find((t) => t.id === tabId);
    if (tab && tab.kind === "text" && tab.path) {
      saveHighlightsForPath(tab.path, tab.id === activeTabId ? editorView.state : tab.state);
      schedulePortableStoreSync();
    }
  }, 500);
  highlightSaveTimers.set(tabId, timer);
}

function scheduleTabDraft(tabId: number) {
  scheduleDraftSave(tabId, () => {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab || tab.kind !== "text" || !tab.dirty) return null;
    const state = tab.id === activeTabId ? editorView.state : tab.state;
    return {
      id: tab.draftId,
      path: tab.path,
      title: tab.title,
      content: state.doc.toString(),
      encoding: tab.encoding,
      eol: tab.eol,
      file_type: tab.fileType,
      updated_at_ms: Date.now(),
    };
  });
}

function createEditorState(content: string, path: string | null, fileType: FileTypeId = detectFileTypeFromName(path)): EditorState {
  const baseState = EditorState.create({
    doc: content,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      highlightField,
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
      langCompartment.of(cachedLangExtension(fileType)),
      wrapCompartment.of(wordWrapEnabled ? EditorView.lineWrapping : []),
      themeCompartment.of(isDark ? oneDark : []),
      EditorView.updateListener.of((update) => {
        const tab = getActiveTab();
        if (!tab || tab.kind !== "text") return;
        if (update.docChanged) {
          const wasDirty = tab.dirty;
          tab.dirty = true;
          tab.state = update.state;
          if (!wasDirty) {
            renderTabs();
          }
          if (tab.viewMode !== "edit") {
            if (markdownPreview) {
              markdownPreview.scheduleUpdate();
            } else {
              updatePreview(true);
            }
          }
          scheduleAutoSave(tab.id);
          scheduleTabDraft(tab.id);
          scheduleHighlightPersist(tab.id, tab.path, update.state);
        } else if (update.selectionSet || update.transactions.some((tr) => tr.effects.length > 0)) {
          tab.state = update.state;
        }
        updateStatusBar();
      }),
    ],
  });

  const saved = loadSavedHighlights(path, baseState.doc.length);
  if (saved.length > 0) {
    return baseState.update({ effects: setHighlightsEffect.of(saved) }).state;
  }
  return baseState;
}

const editorView = new EditorView({
  state: createEditorState("", null, "txt"),
  parent: editorPane,
});

function getActiveTab(): TabItem | undefined {
  return tabs.find((t) => t.id === activeTabId);
}

function renderTabs() {
  tabsContainer.innerHTML = "";
  for (const tab of tabs) {
    const el = document.createElement("div");
    el.className = `tab-item${tab.id === activeTabId ? " active" : ""}${tab.kind === "sftp" ? " tab-sftp" : ""}${tab.remote ? " tab-remote" : ""}`;
    el.onclick = () => switchTab(tab.id);
    el.onmousedown = (e) => {
      if (e.button === 1) {
        e.preventDefault();
        closeTab(tab.id);
      }
    };

    if (tab.kind === "sftp") {
      const dot = document.createElement("span");
      dot.className = `sftp-tab-dot ${tab.sftpState?.connected ? "connected" : "disconnected"}`;
      el.appendChild(dot);
    } else if (tab.dirty) {
      const dot = document.createElement("span");
      dot.className = "tab-dirty";
      el.appendChild(dot);
    }

    if (tab.remote) {
      const badge = document.createElement("span");
      badge.className = "tab-remote-badge";
      badge.textContent = "SFTP";
      badge.title = `${tab.remote.siteLabel}:${tab.remote.remotePath}`;
      el.appendChild(badge);
    }

    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = tab.title;
    el.appendChild(title);

    const closeBtn = document.createElement("button");
    closeBtn.className = "tab-close";
    closeBtn.title = "关闭标签";
    closeBtn.innerHTML =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    };
    el.appendChild(closeBtn);

    tabsContainer.appendChild(el);
  }
}

const imageLightbox = new ImageLightbox();
const imageViewer = new ImageViewerController({
  onNavigateSibling: (dir) => {
    void navigateSiblingImage(dir);
  },
  onStatusChange: () => updateStatusBar(),
});
// Markdown 预览与 SFTP 面板按需动态加载，不进首屏 chunk。
// 两者都用单例 Promise 去重并发触发；加载完成后校验标签仍存在/仍激活，避免竞态。
let markdownPreview: MarkdownPreviewController | null = null;
let markdownPreviewPromise: Promise<MarkdownPreviewController> | null = null;

function ensureMarkdownPreview(): Promise<MarkdownPreviewController> {
  if (markdownPreview) return Promise.resolve(markdownPreview);
  if (!markdownPreviewPromise) {
    markdownPreviewPromise = import("./markdownPreview")
      .then(({ MarkdownPreviewController }) => {
        markdownPreview = new MarkdownPreviewController({
          editorView,
          previewPane,
          tocList,
          imageLightbox,
          isTauriRuntime,
          getActiveTabContext: () => {
            const tab = getActiveTab();
            return {
              path: tab?.path ?? null,
              isSplit: Boolean(tab && tab.kind === "text" && tab.viewMode === "md-split"),
              isPreviewVisible: Boolean(tab && tab.kind === "text" && tab.viewMode !== "edit"),
            };
          },
        });
        return markdownPreview;
      })
      .catch((err) => {
        markdownPreviewPromise = null;
        throw err;
      });
  }
  return markdownPreviewPromise;
}

let sftpController: SftpWorkspaceController | null = null;
let sftpControllerPromise: Promise<SftpWorkspaceController> | null = null;

function ensureSftpController(): Promise<SftpWorkspaceController> {
  if (sftpController) return Promise.resolve(sftpController);
  if (!sftpControllerPromise) {
    sftpControllerPromise = import("./sftpPanel")
      .then(({ SftpWorkspaceController }) => {
        sftpController = new SftpWorkspaceController({
          isTauriRuntime,
          getDoubleClickAction: () => sftpDoubleClickAction,
          getDefaultShowHidden: () => sftpShowHidden,
          onOpenLocalFile: async (localPath) => {
            await openFileByPath(localPath);
            saveSession();
          },
          onOpenRemoteFile: async (sessionId, siteLabel, remotePath, name) => {
            await openRemoteFile(sessionId, siteLabel, remotePath, name);
          },
          onTabMetaChanged: (st) => {
            const tab = tabs.find((t) => t.kind === "sftp" && t.sftpState?.sessionId === st.sessionId);
            if (tab) {
              tab.title = st.connected ? `SFTP: ${st.siteLabel}` : st.host ? `SFTP (已断开)` : "SFTP 管理器";
              renderTabs();
              if (activeTabId === tab.id) updateStatusBar();
            }
          },
          onStatusChanged: () => updateStatusBar(),
        });
        // 加载期间已创建的 SFTP 标签一并登记（期间被关闭的标签不在 tabs 中，不会误登记）
        for (const tab of tabs) {
          if (tab.kind === "sftp" && tab.sftpState) {
            sftpController.registerTabState(tab.sftpState);
          }
        }
        return sftpController;
      })
      .catch((err) => {
        sftpControllerPromise = null;
        throw err;
      });
  }
  return sftpControllerPromise;
}

// 语言包异步补注入：已缓存则同步 reconfigure；未缓存时加载完成后校验
// 标签仍存在且文件类型未变，再注入（激活标签走 dispatch，非激活标签更新其保存的 state）。
function ensureLangForTab(tab: TabItem) {
  if (tab.kind !== "text" || tab.fileType === "txt") return;
  const typeId = tab.fileType;
  const apply = () => {
    if (!tabs.includes(tab) || tab.fileType !== typeId) return;
    const ext = cachedLangExtension(typeId);
    if (activeTabId === tab.id) {
      editorView.dispatch({ effects: langCompartment.reconfigure(ext) });
      tab.state = editorView.state;
    } else {
      tab.state = tab.state.update({ effects: langCompartment.reconfigure(ext) }).state;
    }
  };
  // cachedLangExtension 对 txt/未加载返回 []，用 load 的完成回调统一处理；
  // 已缓存时 Promise 立即 resolve，仍是微任务，不会闪烁一帧以上。
  void loadLangExtension(typeId).then(apply).catch(() => {});
}

// 最近打开历史（最多 10 条）
const RECENT_STORAGE_KEY = "stxt_recent_files_v1";
const recentSubmenu = document.getElementById("recent-submenu")!;

function getRecentFiles(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function recordRecentFile(filePath: string) {
  if (isRemoteVirtualPath(filePath)) return;
  const list = getRecentFiles().filter((p) => p !== filePath);
  list.unshift(filePath);
  localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(list.slice(0, 10)));
  renderRecentMenu();
}

function renderRecentMenu() {
  const list = getRecentFiles();
  recentSubmenu.innerHTML = "";
  if (list.length === 0) {
    const empty = document.createElement("div");
    empty.className = "recent-empty";
    empty.textContent = "暂无最近打开记录";
    recentSubmenu.appendChild(empty);
    return;
  }
  for (const p of list) {
    const btn = document.createElement("button");
    btn.className = "dropdown-item";
    btn.type = "button";
    btn.title = p;
    const span = document.createElement("span");
    span.className = "recent-item-path";
    span.textContent = p.split(/[\\/]/).pop() || p;
    btn.appendChild(span);
    btn.onclick = (e) => {
      e.stopPropagation();
      closeMenubar();
      void openFileByPath(p).catch((err) => {
        showToast(`打开文件失败：${formatError(err)}`, "error");
      });
    };
    recentSubmenu.appendChild(btn);
  }
  const sep = document.createElement("div");
  sep.className = "dropdown-sep";
  recentSubmenu.appendChild(sep);
  const clearBtn = document.createElement("button");
  clearBtn.className = "dropdown-item";
  clearBtn.type = "button";
  clearBtn.innerHTML = "<span>清空最近记录</span>";
  clearBtn.onclick = (e) => {
    e.stopPropagation();
    localStorage.removeItem(RECENT_STORAGE_KEY);
    renderRecentMenu();
  };
  recentSubmenu.appendChild(clearBtn);
}

function updateStatusBar() {
  const tab = getActiveTab();
  if (!tab) return;

  if (tab.kind === "sftp") {
    const st = tab.sftpState;
    statusPath.textContent = st?.connected
      ? `[SFTP: ${st.siteLabel}] ${st.remoteDir}`
      : "SFTP 双栏文件管理器（未连接）";
    statusMode.textContent = st?.connected ? "SFTP 已连接" : "SFTP";
    statusMode.classList.remove("hidden");
    statusFileTypeWrap.classList.add("hidden");
    statusEol.classList.add("hidden");
    statusCursor.textContent = st?.localDir ? `本地：${st.localDir}` : "";
    statusEncoding.textContent = "SFTP";
    statusLines.textContent = st?.connected ? `${st.username}@${st.host}:${st.port}` : "待连接";
    return;
  }

  statusPath.textContent = tab.remote
    ? `[SFTP: ${tab.remote.siteLabel}] ${tab.remote.remotePath}`
    : tab.path ?? tab.title;

  if (tab.kind === "image") {
    const img = tab.imageData;
    statusMode.textContent = tab.remote ? "远程看图" : "看图模式";
    statusMode.classList.remove("hidden");
    statusFileTypeWrap.classList.add("hidden");
    statusEol.classList.add("hidden");
    if (img && img.naturalWidth > 0) {
      statusCursor.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
    } else {
      statusCursor.textContent = "加载中...";
    }
    statusEncoding.textContent = img?.mime ? img.mime.replace("image/", "").toUpperCase() : "IMG";
    statusLines.textContent = img ? `${formatFileSize(img.sizeBytes)} · ${Math.round(img.scale * 100)}%` : "";
    return;
  }

  statusFileTypeWrap.classList.remove("hidden");
  statusEol.classList.remove("hidden");
  const typeDef = getFileTypeDef(tab.fileType);
  statusFileType.textContent = typeDef.label;
  statusEncoding.textContent = tab.encoding;
  statusEol.textContent = tab.eol;
  const state = editorView.state;
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  statusCursor.textContent = `行 ${line.number}, 列 ${pos - line.from + 1}`;
  statusLines.textContent = `共 ${state.doc.lines} 行`;
}

function updatePreview(preserveScroll = false) {
  if (markdownPreview) {
    markdownPreview.update(preserveScroll);
    return;
  }
  if (!previewPane.dataset.lazyLoading) {
    previewPane.dataset.lazyLoading = "1";
    previewPane.textContent = "正在加载 Markdown 预览…";
  }
  void ensureMarkdownPreview()
    .then((ctrl) => {
      delete previewPane.dataset.lazyLoading;
      const tab = getActiveTab();
      if (tab && tab.kind === "text" && tab.viewMode !== "edit") {
        ctrl.update(preserveScroll);
      }
    })
    .catch((err) => {
      delete previewPane.dataset.lazyLoading;
      showToast(`Markdown 预览加载失败：${formatError(err)}`, "error");
    });
}

function syncTocVisibility() {
  const tab = getActiveTab();
  const canShowToc = Boolean(tab && tab.kind === "text" && tab.viewMode !== "edit" && showToc);
  tocPane.classList.toggle("hidden", !canShowToc);
  btnToc.classList.toggle("active", canShowToc);
  const checkToc = document.getElementById("check-toc");
  if (checkToc) checkToc.textContent = showToc ? "✓" : "";
}

function applyViewMode(mode: ViewMode, focusEditor = false) {
  const tab = getActiveTab();
  if (tab && tab.kind === "sftp") {
    editorPane.classList.add("hidden");
    previewPane.classList.add("hidden");
    imagePane.classList.add("hidden");
    tocPane.classList.add("hidden");
    sftpPane.classList.remove("hidden");
    btnPreview.classList.remove("active");
    btnToc.classList.remove("active");
    syncViewMenuChecks(mode);
    updateStatusBar();
    return;
  }

  sftpPane.classList.add("hidden");
  if (tab && tab.kind === "image") {
    editorPane.classList.add("hidden");
    previewPane.classList.add("hidden");
    imagePane.classList.remove("hidden");
    tocPane.classList.add("hidden");
    btnPreview.classList.remove("active");
    btnToc.classList.remove("active");
    syncViewMenuChecks(mode);
    updateStatusBar();
    return;
  }

  imagePane.classList.add("hidden");
  if (tab) {
    tab.viewMode = mode;
  }

  const showEditor = mode !== "md-read";
  const showPreviewPane = mode !== "edit";
  editorPane.classList.toggle("hidden", !showEditor);
  previewPane.classList.toggle("hidden", !showPreviewPane);
  previewPane.classList.toggle("reader-only", mode === "md-read");

  btnPreview.classList.toggle("active", mode === "md-split");
  btnPreview.title =
    mode === "md-read"
      ? "当前为 Markdown 阅读模式，点击切换双栏编辑"
      : mode === "md-split"
        ? "当前为双栏编辑模式，点击退出双栏"
        : "点击开启双栏编辑与 Markdown 预览";

  if (mode === "md-read") {
    statusMode.textContent = tab?.remote ? "远程 · Markdown 阅读" : "Markdown 阅读";
    statusMode.classList.remove("hidden");
  } else if (mode === "md-split") {
    statusMode.textContent = tab?.remote ? "远程 · 双栏编辑" : "双栏编辑";
    statusMode.classList.remove("hidden");
  } else if (tab?.remote) {
    statusMode.textContent = "远程编辑";
    statusMode.classList.remove("hidden");
  } else {
    statusMode.classList.add("hidden");
  }

  if (showPreviewPane) {
    updatePreview();
  }
  syncTocVisibility();
  syncViewMenuChecks(mode);
  if (focusEditor && showEditor) {
    editorView.focus();
  }
}

function toggleSplitView() {
  const tab = getActiveTab();
  if (!tab || tab.kind !== "text") return;
  const isMd = tab.fileType === "md" || isMarkdownFile(tab.path, tab.title);
  if (tab.viewMode === "md-read") {
    applyViewMode("md-split", true);
  } else if (tab.viewMode === "md-split") {
    applyViewMode(isMd ? "md-read" : "edit", !isMd);
  } else {
    applyViewMode("md-split", true);
  }
}

async function ensureImageTabLoaded(tab: TabItem) {
  if (tab.kind !== "image" || !tab.imageData) return;
  if (tab.imageData.dataUrl || !tab.path) {
    imageViewer.bindTab(tab.imageData);
    updateStatusBar();
    return;
  }
  try {
    const res = tab.remote
      ? await sftpApi.readImageFile(tab.remote.sessionId, tab.remote.remotePath)
      : await invoke<ImageMediaResult>("resolve_image_media", { path: tab.path });
    tab.imageData.dataUrl = res.url;
    tab.imageData.sizeBytes = res.size_bytes;
    tab.imageData.mime = res.mime;
    try {
      const siblings = tab.remote
        ? await sftpApi.listSiblingImages(tab.remote.sessionId, tab.remote.remotePath)
        : await invoke<string[]>("list_sibling_images", { path: tab.path });
      tab.imageData.siblings = siblings;
      const needle = tab.remote ? tab.remote.remotePath : tab.path!;
      tab.imageData.siblingIndex = siblings.findIndex(
        (s) => normalizePathKey(s) === normalizePathKey(needle)
      );
    } catch {
      tab.imageData.siblings = [tab.remote ? tab.remote.remotePath : tab.path];
      tab.imageData.siblingIndex = 0;
    }
    if (activeTabId === tab.id) {
      imageViewer.bindTab(tab.imageData);
      updateStatusBar();
    }
  } catch (e) {
    console.error("加载图片失败:", tab.path, e);
    showToast(`加载图片失败：${formatError(e)}`, "error");
  }
}

async function navigateSiblingImage(direction: -1 | 1) {
  const tab = getActiveTab();
  if (!tab || tab.kind !== "image" || !tab.imageData) return;
  const { siblings, siblingIndex } = tab.imageData;
  if (siblings.length <= 1 || siblingIndex < 0) return;
  const nextIdx = (siblingIndex + direction + siblings.length) % siblings.length;
  const nextPath = siblings[nextIdx];
  try {
    const res = tab.remote
      ? await sftpApi.readImageFile(tab.remote.sessionId, nextPath)
      : await invoke<ImageMediaResult>("resolve_image_media", { path: nextPath });
    if (tab.remote) {
      tab.remote = { ...tab.remote, remotePath: nextPath };
      tab.path = makeRemoteVirtualPath(tab.remote.siteLabel, nextPath);
    } else {
      tab.path = nextPath;
      recordRecentFile(nextPath);
      saveSession();
    }
    tab.title = nextPath.split(/[\\/]/).pop() || nextPath;
    tab.imageData.dataUrl = res.url;
    tab.imageData.sizeBytes = res.size_bytes;
    tab.imageData.mime = res.mime;
    tab.imageData.siblingIndex = nextIdx;
    tab.imageData.fitMode = true;
    tab.imageData.rotate = 0;
    tab.imageData.flipX = false;
    tab.imageData.offsetX = 0;
    tab.imageData.offsetY = 0;
    imageViewer.bindTab(tab.imageData);
    renderTabs();
    updateStatusBar();
  } catch (e) {
    console.error("切换图片失败:", e);
    showToast(`切换图片失败：${formatError(e)}`, "error");
  }
}

async function reloadTabFromDisk(tabId: number, silent = false) {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab || tab.kind !== "text" || (!tab.path && !tab.remote)) return;
  try {
    const res = tab.remote
      ? await sftpApi.readTextFile(tab.remote.sessionId, tab.remote.remotePath)
      : await invoke<FileReadResult>("read_text_file", { path: tab.path! });
    tab.encoding = res.encoding;
    tab.eol = resolveEol(res.eol);
    tab.dirty = false;
    tab.diskMtimeMs = res.mtime_ms ?? null;
    tab.diskSizeBytes = res.size_bytes ?? null;
    tab.externalAlertedMtimeMs = null;
    tab.state = createEditorState(res.content, tab.path, tab.fileType);
    void clearDraft(tab.draftId);
    if (activeTabId === tab.id) {
      editorView.setState(tab.state);
      updateStatusBar();
      if (tab.viewMode !== "edit") updatePreview(true);
    }
    renderTabs();
    if (!silent) {
      showToast(`已重新加载${tab.remote ? "远端" : "磁盘"}版本：${tab.title}`, "info", 2400);
    }
  } catch (err) {
    showToast(`重新加载失败：${formatError(err)}`, "error");
  }
}

async function checkExternalModification(tab: TabItem | undefined): Promise<void> {
  if (!tab || tab.kind !== "text" || !tab.path || tab.remote || !isTauriRuntime()) return;
  if (tab.diskMtimeMs === null) return;
  if (savingTabIds.has(tab.id)) return;
  try {
    const meta = await invoke<FileMeta>("stat_file", { path: tab.path });
    if (!meta.exists) return;
    const changed =
      meta.mtime_ms !== tab.diskMtimeMs ||
      (tab.diskSizeBytes !== null && meta.size_bytes !== tab.diskSizeBytes);
    if (!changed) return;

    if (!tab.dirty) {
      await reloadTabFromDisk(tab.id, true);
      showToast(`检测到外部修改，已自动重新加载：${tab.title}`, "info", 2600);
      return;
    }
    if (tab.externalAlertedMtimeMs === meta.mtime_ms) return;
    tab.externalAlertedMtimeMs = meta.mtime_ms;
    if (!confirmCloseModal.classList.contains("hidden")) return;
    openConfirmModal(
      { kind: "external-change", tabId: tab.id, saveOnOverwrite: false, diskMtimeMs: meta.mtime_ms, diskSizeBytes: meta.size_bytes },
      `“${tab.title}”已被外部程序修改，且当前有未保存编辑。是否加载磁盘最新版本？`,
      "保留本地编辑",
      "加载磁盘版本"
    );
  } catch {
    // ignore transient stat errors
  }
}

function switchTab(id: number) {
  const current = getActiveTab();
  if (current && current.kind === "text") {
    current.state = editorView.state;
  }
  const target = tabs.find((t) => t.id === id);
  if (!target) return;
  activeTabId = id;
  if (target.kind === "sftp") {
    renderTabs();
    applyViewMode("edit", false);
    if (target.sftpState) {
      const state = target.sftpState;
      void ensureSftpController()
        .then((ctrl) => {
          // 加载期间可能已切走或关闭该标签，只绑定仍激活的标签
          if (activeTabId === target.id && tabs.includes(target)) {
            return ctrl.bindTab(state);
          }
        })
        .catch((err) => showToast(`SFTP 面板加载失败：${formatError(err)}`, "error"));
    }
    return;
  }
  if (target.kind === "image") {
    renderTabs();
    applyViewMode("edit", false);
    if (target.imageData) {
      imageViewer.bindTab(target.imageData);
    }
    void ensureImageTabLoaded(target);
    return;
  }
  editorView.setState(target.state);
  editorView.dispatch({
    effects: [
      themeCompartment.reconfigure(isDark ? oneDark : []),
      wrapCompartment.reconfigure(wordWrapEnabled ? EditorView.lineWrapping : []),
    ],
  });
  renderTabs();
  updateStatusBar();
  ensureLangForTab(target);
  applyViewMode(target.viewMode, target.viewMode !== "md-read");
  void checkExternalModification(target);
}

function createNewTab(
  title?: string,
  path: string | null = null,
  content = "",
  encoding = defaultNewEncoding,
  fileType?: FileTypeId,
  initialViewMode?: ViewMode,
  eol: EolMode = defaultEolForPlatform(),
  diskMeta?: {
    mtimeMs?: number;
    sizeBytes?: number;
    draftId?: string;
    dirty?: boolean;
    remote?: RemoteTabSource;
  }
): TabItem {
  const id = nextTabId++;
  const resolvedType: FileTypeId = fileType ?? detectFileTypeFromName(path || title);
  const resolvedTitle = title ?? buildUntitledTitle(resolvedType, tabs.map((t) => t.title));
  const state = createEditorState(content, path, resolvedType);
  const viewMode: ViewMode =
    initialViewMode ??
    (resolvedType === "md" && path !== null && mdDefaultReader ? "md-read" : "edit");
  const tab: TabItem = {
    id,
    draftId: diskMeta?.draftId ?? `draft_${Date.now()}_${id}`,
    kind: "text",
    title: resolvedTitle,
    path,
    encoding,
    eol,
    fileType: resolvedType,
    dirty: Boolean(diskMeta?.dirty),
    viewMode,
    state,
    diskMtimeMs: diskMeta?.mtimeMs ?? null,
    diskSizeBytes: diskMeta?.sizeBytes ?? null,
    externalAlertedMtimeMs: null,
    remote: diskMeta?.remote,
  };
  tabs.push(tab);
  switchTab(id);
  return tab;
}

function createNewTabByType(typeId: FileTypeId) {
  const title = buildUntitledTitle(typeId, tabs.map((t) => t.title));
  const viewMode: ViewMode = typeId === "md" ? "md-split" : "edit";
  createNewTab(title, null, "", defaultNewEncoding, typeId, viewMode);
}

function setActiveTabFileType(typeId: FileTypeId) {
  const tab = getActiveTab();
  if (!tab || tab.kind !== "text") return;
  tab.fileType = typeId;
  if (!tab.path) {
    const otherTitles = tabs.filter((t) => t.id !== tab.id).map((t) => t.title);
    tab.title = replaceUntitledExtension(tab.title, typeId, otherTitles);
  }
  editorView.dispatch({
    effects: langCompartment.reconfigure(cachedLangExtension(typeId)),
  });
  tab.state = editorView.state;
  ensureLangForTab(tab);
  renderTabs();
  updateStatusBar();
  if (tab.viewMode !== "edit") {
    updatePreview();
  }
}

function createImageTab(
  title: string,
  path: string | null,
  initialData?: Partial<ImageTabData>,
  activate = true,
  remote?: RemoteTabSource
): TabItem {
  const id = nextTabId++;
  const imageData = { ...createDefaultImageData(), bgMode: defaultImageBg, ...initialData };
  const tab: TabItem = {
    id,
    draftId: `img_${id}`,
    kind: "image",
    title,
    path,
    encoding: "IMG",
    eol: defaultEolForPlatform(),
    fileType: "txt",
    dirty: false,
    viewMode: "edit",
    state: createEditorState("", null, "txt"),
    diskMtimeMs: null,
    diskSizeBytes: null,
    externalAlertedMtimeMs: null,
    imageData,
    remote,
  };
  tabs.push(tab);
  if (activate) {
    switchTab(id);
  } else {
    renderTabs();
  }
  return tab;
}

function openSftpTab(autoOpenConnect = true): TabItem {
  const id = nextTabId++;
  const sessionId = `sftp_${Date.now()}_${id}`;
  const sftpState = createInitialSftpTabState(sessionId, sftpShowHidden);
  sftpController?.registerTabState(sftpState);
  const tab: TabItem = {
    id,
    draftId: `sftp_${id}`,
    kind: "sftp",
    title: "SFTP 管理器",
    path: null,
    encoding: "UTF-8",
    eol: "LF",
    fileType: "txt",
    dirty: false,
    viewMode: "edit",
    state: createEditorState("", null, "txt"),
    diskMtimeMs: null,
    diskSizeBytes: null,
    externalAlertedMtimeMs: null,
    sftpState,
  };
  tabs.push(tab);
  switchTab(id);
  if (autoOpenConnect) {
    void ensureSftpController()
      .then((ctrl) => {
        if (tabs.includes(tab) && activeTabId === tab.id) {
          return ctrl.openConnectModal();
        }
      })
      .catch((err) => showToast(`SFTP 面板加载失败：${formatError(err)}`, "error"));
  }
  return tab;
}

async function openRemoteFile(
  sessionId: string,
  siteLabel: string,
  remotePath: string,
  name: string
) {
  const existing = tabs.find(
    (t) => t.remote?.sessionId === sessionId && t.remote?.remotePath === remotePath
  );
  if (existing) {
    switchTab(existing.id);
    return;
  }
  const virtualPath = makeRemoteVirtualPath(siteLabel, remotePath);
  const remote: RemoteTabSource = { sessionId, siteLabel, remotePath };
  if (isImageFile(remotePath, name)) {
    createImageTab(name, virtualPath, undefined, true, remote);
    return;
  }
  try {
    const res = await sftpApi.readTextFile(sessionId, remotePath);
    if (res.detected_image_mime) {
      createImageTab(name, virtualPath, undefined, true, remote);
      return;
    }
    createNewTab(
      name,
      virtualPath,
      res.content,
      res.encoding,
      detectFileTypeFromName(name),
      undefined,
      resolveEol(res.eol),
      {
        mtimeMs: res.mtime_ms,
        sizeBytes: res.size_bytes,
        remote,
      }
    );
  } catch (e) {
    showToast(`打开远程文件失败 (${name})：${formatError(e)}`, "error");
  }
}

// 未保存关闭 / 退出 / 重读 / 外部修改冲突确认弹窗
const confirmCloseModal = document.getElementById("confirm-close-modal")!;
const confirmCloseText = document.getElementById("confirm-close-text")!;
const btnConfirmSave = document.getElementById("btn-confirm-save") as HTMLButtonElement;
const btnConfirmDiscard = document.getElementById("btn-confirm-discard") as HTMLButtonElement;

type PendingConfirmAction =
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

let pendingConfirmAction: PendingConfirmAction | null = null;
let allowWindowClose = false;

function hasDirtyTextTabs(): boolean {
  return tabs.some((t) => t.kind === "text" && t.dirty);
}

function openConfirmModal(action: PendingConfirmAction, message: string, saveLabel: string, discardLabel: string) {
  pendingConfirmAction = action;
  confirmCloseText.textContent = message;
  btnConfirmSave.textContent = saveLabel;
  btnConfirmDiscard.textContent = discardLabel;
  confirmCloseModal.classList.remove("hidden");
}

async function clearAllActiveDrafts(): Promise<void> {
  for (const t of tabs) {
    if (t.kind === "text") {
      cancelDraftTimer(t.id);
      await clearDraft(t.draftId);
    }
  }
}

async function finalizeWindowClose(discardDrafts = false) {
  allowWindowClose = true;
  try {
    if (discardDrafts) {
      await clearAllActiveDrafts();
    }
    saveSession();
    flushPortableStoreSync();
  } catch (err) {
    console.warn("清理会话/草稿时出错，继续关闭窗口:", err);
  }
  if (isTauriRuntime()) {
    const win = getCurrentWindow();
    try {
      await win.close();
    } catch {
      try {
        await win.destroy();
      } catch {
        window.close();
      }
    }
  } else {
    window.close();
  }
}

function requestWindowClose() {
  const dirtyTabs = tabs.filter((t) => t.kind === "text" && t.dirty);
  if (dirtyTabs.length === 0) {
    void finalizeWindowClose(true);
    return;
  }
  const names = dirtyTabs
    .slice(0, 3)
    .map((t) => `“${t.title}”`)
    .join("、");
  const suffix = dirtyTabs.length > 3 ? ` 等 ${dirtyTabs.length} 个文档` : "";
  openConfirmModal(
    { kind: "window" },
    `${names}${suffix}有未保存的更改，退出前是否保存？`,
    "保存全部并退出",
    "放弃更改并退出"
  );
}

function forceCloseTab(id: number) {
  clearTabTimers(id);
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx === -1) return;
  const [removed] = tabs.splice(idx, 1);
  if (removed.kind === "text") {
    void clearDraft(removed.draftId);
  } else if (removed.kind === "sftp" && removed.sftpState) {
    sftpController?.unregisterTabState(removed.sftpState.sessionId);
  }
  if (tabs.length === 0) {
    createNewTabByType("txt");
    return;
  }
  if (activeTabId === id) {
    const next = tabs[Math.min(idx, tabs.length - 1)];
    switchTab(next.id);
  } else {
    renderTabs();
  }
  saveSession();
}

function closeTab(id: number) {
  const tab = tabs.find((t) => t.id === id);
  if (!tab) return;
  if (tab.kind === "text" && tab.dirty) {
    openConfirmModal(
      { kind: "tab", tabId: id },
      `“${tab.title}”有未保存的更改，关闭前是否保存？`,
      "保存并关闭",
      "不保存"
    );
    return;
  }
  forceCloseTab(id);
}

async function performReopenWithEncoding(tabId: number, enc: string) {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab || tab.kind !== "text" || (!tab.path && !tab.remote)) return;
  try {
    const res = tab.remote
      ? await sftpApi.readTextFile(tab.remote.sessionId, tab.remote.remotePath, enc)
      : await invoke<FileReadResult>("read_text_file_with_encoding", {
          path: tab.path!,
          encoding: enc,
        });
    tab.encoding = res.encoding;
    tab.eol = resolveEol(res.eol);
    tab.dirty = false;
    tab.diskMtimeMs = res.mtime_ms ?? null;
    tab.diskSizeBytes = res.size_bytes ?? null;
    tab.externalAlertedMtimeMs = null;
    tab.state = createEditorState(res.content, tab.path, tab.fileType);
    void clearDraft(tab.draftId);
    if (activeTabId === tab.id) {
      editorView.setState(tab.state);
      updateStatusBar();
      if (tab.viewMode !== "edit") updatePreview();
    }
    renderTabs();
    showToast(`已按 ${res.encoding} 重新读取`, "success", 2000);
  } catch (err) {
    console.error("按指定编码重读失败:", err);
    showToast(`按 ${enc} 重读失败：${formatError(err)}`, "error");
  }
}

btnConfirmSave.onclick = async () => {
  const action = pendingConfirmAction;
  confirmCloseModal.classList.add("hidden");
  pendingConfirmAction = null;
  if (!action) return;

  if (action.kind === "tab") {
    if (activeTabId !== action.tabId) switchTab(action.tabId);
    const saved = await saveTabById(action.tabId, false);
    const tab = tabs.find((t) => t.id === action.tabId);
    if (saved && tab && !tab.dirty) {
      forceCloseTab(action.tabId);
    }
  } else if (action.kind === "window") {
    const allSaved = await saveAllTabs();
    if (allSaved && !hasDirtyTextTabs()) {
      await finalizeWindowClose(true);
    }
  } else if (action.kind === "reopen") {
    if (activeTabId !== action.tabId) switchTab(action.tabId);
    const saved = await saveTabById(action.tabId, false);
    if (saved) {
      await performReopenWithEncoding(action.tabId, action.encoding);
    }
  } else if (action.kind === "external-change") {
    const tab = tabs.find((t) => t.id === action.tabId);
    if (tab) {
      tab.diskMtimeMs = action.diskMtimeMs;
      tab.diskSizeBytes = action.diskSizeBytes;
      tab.externalAlertedMtimeMs = action.diskMtimeMs;
      if (action.saveOnOverwrite) {
        await saveTabById(action.tabId, false, true);
      }
    }
  }
};
btnConfirmDiscard.onclick = () => {
  const action = pendingConfirmAction;
  confirmCloseModal.classList.add("hidden");
  pendingConfirmAction = null;
  if (!action) return;
  if (action.kind === "tab") {
    forceCloseTab(action.tabId);
  } else if (action.kind === "window") {
    void finalizeWindowClose(true);
  } else if (action.kind === "reopen") {
    void performReopenWithEncoding(action.tabId, action.encoding);
  } else if (action.kind === "external-change") {
    void reloadTabFromDisk(action.tabId, false);
  }
};
const cancelConfirmClose = () => {
  confirmCloseModal.classList.add("hidden");
  pendingConfirmAction = null;
};
document.getElementById("btn-confirm-cancel")!.onclick = cancelConfirmClose;
document.getElementById("btn-confirm-cancel-x")!.onclick = cancelConfirmClose;
confirmCloseModal.onclick = (e) => {
  if (e.target === confirmCloseModal) cancelConfirmClose();
};

// 远程文件保存冲突三选一弹窗（强制覆盖 / 重新拉取 / 另存到本地）
const remoteSaveConflictModal = document.getElementById("sftp-remote-save-conflict-modal")!;
const remoteSaveConflictDesc = document.getElementById("sftp-rsc-desc")!;
let pendingRemoteConflictTabId: number | null = null;

function closeRemoteSaveConflictModal() {
  remoteSaveConflictModal.classList.add("hidden");
  pendingRemoteConflictTabId = null;
}

document.getElementById("btn-rsc-close")!.onclick = closeRemoteSaveConflictModal;
document.getElementById("btn-rsc-cancel")!.onclick = closeRemoteSaveConflictModal;
remoteSaveConflictModal.onclick = (e) => {
  if (e.target === remoteSaveConflictModal) closeRemoteSaveConflictModal();
};
document.getElementById("btn-rsc-overwrite")!.onclick = () => {
  const id = pendingRemoteConflictTabId;
  closeRemoteSaveConflictModal();
  if (id !== null) void saveTabById(id, false, true);
};
document.getElementById("btn-rsc-reload")!.onclick = () => {
  const id = pendingRemoteConflictTabId;
  closeRemoteSaveConflictModal();
  if (id !== null) void reloadTabFromDisk(id, false);
};
document.getElementById("btn-rsc-save-local")!.onclick = () => {
  const id = pendingRemoteConflictTabId;
  closeRemoteSaveConflictModal();
  if (id !== null) void saveTabById(id, true, true);
};

function closeOtherTabs() {
  if (activeTabId === null) return;
  for (let i = tabs.length - 1; i >= 0; i--) {
    if (tabs[i].id !== activeTabId && !tabs[i].dirty) {
      clearTabTimers(tabs[i].id);
      if (tabs[i].kind === "text") {
        void clearDraft(tabs[i].draftId);
      } else if (tabs[i].kind === "sftp" && tabs[i].sftpState) {
        sftpController?.unregisterTabState(tabs[i].sftpState!.sessionId);
      }
      tabs.splice(i, 1);
    }
  }
  renderTabs();
  saveSession();
}

async function openFileByPath(p: string, lazyIfImage = false) {
  const targetKey = normalizePathKey(p);
  const existing = tabs.find((t) => !t.remote && t.path !== null && normalizePathKey(t.path) === targetKey);
  if (existing) {
    switchTab(existing.id);
    return;
  }
  const name = p.split(/[\\/]/).pop() || p;
  if (isImageFile(p, name)) {
    if (lazyIfImage) {
      createImageTab(name, p, undefined, false);
    } else {
      createImageTab(name, p, undefined, true);
      recordRecentFile(p);
    }
    return;
  }
  const res = await invoke<FileReadResult>("read_text_file", { path: p });
  if (res.detected_image_mime) {
    if (lazyIfImage) {
      createImageTab(name, p, undefined, false);
    } else {
      createImageTab(name, p, undefined, true);
      recordRecentFile(p);
    }
    return;
  }
  createNewTab(name, p, res.content, res.encoding, undefined, undefined, resolveEol(res.eol), {
    mtimeMs: res.mtime_ms,
    sizeBytes: res.size_bytes,
  });
  recordRecentFile(p);
}

async function openFileDialog() {
  try {
    const selected = await open({
      multiple: true,
      filters: [
        {
          name: "文本 / Markdown / 图片",
          extensions: [
            "txt", "md", "markdown", "json", "js", "ts", "html", "css", "xml", "yml", "yaml", "ini", "log",
            "png", "apng", "jpg", "jpeg", "jfif", "jpe", "gif", "webp", "bmp", "dib", "svg", "ico", "cur", "avif",
          ],
        },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    for (const p of paths) {
      try {
        await openFileByPath(p);
      } catch (err) {
        showToast(`打开失败 (${p.split(/[\\/]/).pop() || p})：${formatError(err)}`, "error");
      }
    }
    saveSession();
  } catch (err) {
    showToast(`打开文件对话框失败：${formatError(err)}`, "error");
  }
}

const savingTabIds = new Set<number>();

async function saveTabById(tabId: number, forceSaveAs = false, skipExternalCheck = false): Promise<boolean> {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab || tab.kind !== "text") return false;
  if (savingTabIds.has(tabId)) return false;

  const isActive = activeTabId === tab.id;
  if (isActive) {
    tab.state = editorView.state;
  }

  // 远程 SFTP 文件直接回传保存（另存为则走本地保存对话框）
  if (tab.remote && !forceSaveAs) {
    if (!skipExternalCheck && tab.diskMtimeMs !== null && isTauriRuntime()) {
      try {
        const remoteMeta = await sftpApi.stat(tab.remote.sessionId, tab.remote.remotePath);
        if (
          remoteMeta.exists &&
          (remoteMeta.mtime_ms !== tab.diskMtimeMs ||
            (tab.diskSizeBytes !== null && remoteMeta.size_bytes !== tab.diskSizeBytes))
        ) {
          pendingRemoteConflictTabId = tab.id;
          remoteSaveConflictDesc.textContent = `服务器 [${tab.remote.siteLabel}] 上的 “${tab.remote.remotePath}” 自打开后已被他人修改，请选择操作：`;
          remoteSaveConflictModal.classList.remove("hidden");
          return false;
        }
      } catch {
        // stat 失败时继续尝试回传（触发自动重连或明确报错）
      }
    }

    const savedDoc = tab.state.doc;
    const content = savedDoc.toString();
    savingTabIds.add(tabId);
    try {
      const newMeta = await sftpApi.writeTextFile(
        tab.remote.sessionId,
        tab.remote.remotePath,
        content,
        tab.encoding,
        tab.eol
      );
      tab.diskMtimeMs = newMeta?.mtime_ms ?? tab.diskMtimeMs;
      tab.diskSizeBytes = newMeta?.size_bytes ?? tab.diskSizeBytes;
      tab.externalAlertedMtimeMs = null;

      const latestState = activeTabId === tab.id ? editorView.state : tab.state;
      if (latestState.doc === savedDoc) {
        tab.dirty = false;
        cancelDraftTimer(tab.id);
        void clearDraft(tab.draftId);
      }
      if (tab.path && hasHighlights(latestState)) {
        saveHighlightsForPath(tab.path, latestState);
        schedulePortableStoreSync();
      }
      if (activeTabId === tab.id) {
        updateStatusBar();
      }
      renderTabs();
      showToast(`已回传保存至 [${tab.remote.siteLabel}] ${tab.title}`, "success", 2000);
      return true;
    } catch (err) {
      console.error("保存远程文件失败:", tab.remote.remotePath, err);
      showToast(`保存远程文件失败：${formatError(err)}`, "error");
      return false;
    } finally {
      savingTabIds.delete(tabId);
    }
  }

  let targetPath = tab.remote ? null : tab.path;
  const isSameExistingTarget = Boolean(targetPath && !forceSaveAs);
  if (!targetPath || forceSaveAs) {
    try {
      const chosen = await save({
        defaultPath: tab.title,
        filters: buildSaveFilters(tab.fileType),
      });
      if (!chosen) return false;
      targetPath = chosen;
    } catch (err) {
      showToast(`打开保存对话框失败：${formatError(err)}`, "error");
      return false;
    }
  }

  // 保存前最后一道外部修改闸门：避免静默覆盖外部程序已保存的变更
  if (isSameExistingTarget && !skipExternalCheck && tab.diskMtimeMs !== null && isTauriRuntime()) {
    try {
      const diskMeta = await invoke<FileMeta>("stat_file", { path: targetPath });
      if (
        diskMeta.exists &&
        (diskMeta.mtime_ms !== tab.diskMtimeMs ||
          (tab.diskSizeBytes !== null && diskMeta.size_bytes !== tab.diskSizeBytes))
      ) {
        openConfirmModal(
          {
            kind: "external-change",
            tabId: tab.id,
            saveOnOverwrite: true,
            diskMtimeMs: diskMeta.mtime_ms,
            diskSizeBytes: diskMeta.size_bytes,
          },
          `磁盘上的“${tab.title}”已被外部程序修改，继续保存将覆盖外部更改。请选择操作：`,
          "覆盖保存本地版本",
          "放弃更改并重新加载"
        );
        return false;
      }
    } catch {
      // ignore stat check failure and proceed to save
    }
  }

  const oldPath = tab.path;
  const savedDoc = tab.state.doc;
  const content = savedDoc.toString();

  savingTabIds.add(tabId);
  try {
    const newMeta = await invoke<FileMeta>("write_text_file", {
      path: targetPath,
      content,
      encoding: tab.encoding,
      eol: tab.eol,
    });
    tab.remote = undefined;
    tab.path = targetPath;
    tab.title = targetPath.split(/[\\/]/).pop() || targetPath;
    tab.fileType = detectFileTypeFromName(targetPath);
    tab.diskMtimeMs = newMeta?.mtime_ms ?? tab.diskMtimeMs;
    tab.diskSizeBytes = newMeta?.size_bytes ?? tab.diskSizeBytes;
    tab.externalAlertedMtimeMs = null;

    // 若保存期间文档未再次被修改，才清除 dirty 标记与崩溃草稿
    const latestState = activeTabId === tab.id ? editorView.state : tab.state;
    if (latestState.doc === savedDoc) {
      tab.dirty = false;
      cancelDraftTimer(tab.id);
      void clearDraft(tab.draftId);
    }
    if (oldPath !== targetPath) {
      migrateHighlightsPath(oldPath, targetPath, latestState);
      schedulePortableStoreSync();
    } else if (hasHighlights(latestState)) {
      saveHighlightsForPath(targetPath, latestState);
      schedulePortableStoreSync();
    }
    if (activeTabId === tab.id) {
      ensureLangForTab(tab);
      updateStatusBar();
    }
    renderTabs();
    recordRecentFile(targetPath);
    saveSession();
    return true;
  } catch (err) {
    console.error("保存文件失败:", targetPath, err);
    showToast(`保存失败：${formatError(err)}`, "error");
    return false;
  } finally {
    savingTabIds.delete(tabId);
  }
}

async function saveCurrentTab(forceSaveAs = false): Promise<boolean> {
  const tab = getActiveTab();
  if (!tab || tab.kind !== "text") return false;
  return saveTabById(tab.id, forceSaveAs);
}

async function saveAllTabs(): Promise<boolean> {
  const current = getActiveTab();
  if (current && current.kind === "text") current.state = editorView.state;
  let allOk = true;
  for (const tab of [...tabs]) {
    if (tab.kind !== "text" || !tab.dirty) continue;
    if (!tab.path) {
      switchTab(tab.id);
    }
    const ok = await saveTabById(tab.id, false);
    if (!ok) allOk = false;
  }
  renderTabs();
  updateStatusBar();
  return allOk;
}

function ensureEditableModeForAction() {
  const tab = getActiveTab();
  if (tab && tab.viewMode === "md-read") {
    applyViewMode("md-split", true);
  }
}

// 新建标签文件类型选择浮层（+ / 工具栏新建 / Ctrl+N 共用）
const newTabTypeItems = Array.from(
  newTabTypeMenu.querySelectorAll<HTMLButtonElement>("[data-pick-filetype]")
);
let newTabMenuActiveIdx = 0;
let newTabMenuAnchor: HTMLElement | null = null;

function isNewTabTypeMenuOpen(): boolean {
  return !newTabTypeMenu.classList.contains("hidden");
}

function syncNewTabMenuHighlight() {
  newTabTypeItems.forEach((btn, idx) => {
    btn.classList.toggle("kbd-active", idx === newTabMenuActiveIdx);
  });
}

function closeNewTabTypeMenu() {
  newTabTypeMenu.classList.add("hidden");
  newTabMenuAnchor = null;
}

function openNewTabTypeMenu(anchorEl: HTMLElement = btnNewTab, allowToggle = false) {
  if (allowToggle && isNewTabTypeMenuOpen() && newTabMenuAnchor === anchorEl) {
    closeNewTabTypeMenu();
    return;
  }
  closeMenubar();
  hlPaletteMenu.classList.add("hidden");
  encodingMenu.classList.add("hidden");
  filetypeMenu.classList.add("hidden");

  newTabMenuAnchor = anchorEl;
  newTabMenuActiveIdx = 0;
  syncNewTabMenuHighlight();

  newTabTypeMenu.classList.remove("hidden");
  const rect = anchorEl.getBoundingClientRect();
  const menuWidth = newTabTypeMenu.offsetWidth || 224;
  const menuHeight = newTabTypeMenu.offsetHeight || 260;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8));
  const top = Math.min(rect.bottom + 5, window.innerHeight - menuHeight - 8);
  newTabTypeMenu.style.left = `${left}px`;
  newTabTypeMenu.style.top = `${Math.max(8, top)}px`;
}

newTabTypeItems.forEach((btn, idx) => {
  btn.addEventListener("mouseenter", () => {
    newTabMenuActiveIdx = idx;
    syncNewTabMenuHighlight();
  });
  btn.onclick = (e) => {
    e.stopPropagation();
    const typeId = btn.dataset.pickFiletype;
    closeNewTabTypeMenu();
    if (isFileTypeId(typeId)) {
      createNewTabByType(typeId);
    }
  };
});

document.addEventListener("click", (e) => {
  if (isNewTabTypeMenuOpen() && !newTabTypeMenu.contains(e.target as Node)) {
    closeNewTabTypeMenu();
  }
});

// 绑定按钮事件
btnNewTab.onclick = (e) => {
  e.stopPropagation();
  openNewTabTypeMenu(btnNewTab, true);
};
btnToolbarNew.onclick = (e) => {
  e.stopPropagation();
  openNewTabTypeMenu(btnToolbarNew, true);
};
document.getElementById("btn-toolbar-open")!.onclick = () => openFileDialog();
document.getElementById("btn-sftp")!.onclick = () => openSftpTab(true);
document.getElementById("btn-save")!.onclick = () => saveCurrentTab(false);
document.getElementById("btn-undo")!.onclick = () => {
  ensureEditableModeForAction();
  undo(editorView);
  editorView.focus();
};
document.getElementById("btn-redo")!.onclick = () => {
  ensureEditableModeForAction();
  redo(editorView);
  editorView.focus();
};
document.getElementById("btn-find")!.onclick = () => {
  ensureEditableModeForAction();
  openSearchPanel(editorView);
};
btnPreview.onclick = () => {
  toggleSplitView();
};

// 荧光高亮笔与取消高亮
const hlColorBar = document.getElementById("hl-color-bar")!;
const hlPaletteBtn = document.getElementById("btn-highlight-palette")!;
const hlPaletteMenu = document.getElementById("hl-palette-menu")!;
const hlSwatches = Array.from(document.querySelectorAll<HTMLButtonElement>(".hl-swatch"));

function applyHighlightColorUI(color: HighlightColor) {
  activeHighlightColor = color;
  saveAllSettings();
  hlColorBar.setAttribute("fill", HIGHLIGHT_COLORS[color].swatch);
  for (const sw of hlSwatches) {
    sw.classList.toggle("active", sw.dataset.hlColor === color);
  }
}
applyHighlightColorUI(activeHighlightColor);

function persistActiveTabHighlights() {
  const tab = getActiveTab();
  if (tab) {
    tab.state = editorView.state;
    saveHighlightsForPath(tab.path, editorView.state);
  }
}

document.getElementById("btn-highlight")!.onclick = () => {
  ensureEditableModeForAction();
  highlightSelectionOrLine(editorView, activeHighlightColor);
  persistActiveTabHighlights();
  editorView.focus();
};

document.getElementById("btn-unhighlight")!.onclick = () => {
  ensureEditableModeForAction();
  unhighlightSelectionOrAtCursor(editorView);
  persistActiveTabHighlights();
  editorView.focus();
};

hlPaletteBtn.onclick = (e) => {
  e.stopPropagation();
  closeMenubar();
  hlPaletteMenu.classList.toggle("hidden");
};

hlPaletteMenu.onclick = (e) => {
  e.stopPropagation();
};

for (const sw of hlSwatches) {
  sw.onclick = () => {
    const color = sw.dataset.hlColor as HighlightColor | undefined;
    if (color && color in HIGHLIGHT_COLORS) {
      applyHighlightColorUI(color);
      // 若当前有选中文本，选色后立即应用高亮，体验更顺手
      if (!editorView.state.selection.main.empty) {
        highlightSelectionOrLine(editorView, color);
        persistActiveTabHighlights();
      }
      hlPaletteMenu.classList.add("hidden");
      editorView.focus();
    }
  };
}

document.getElementById("btn-clear-all-highlights")!.onclick = () => {
  clearAllHighlights(editorView);
  persistActiveTabHighlights();
  hlPaletteMenu.classList.add("hidden");
  editorView.focus();
};

const iconThemeSun = document.getElementById("icon-theme-sun")!;
const iconThemeMoon = document.getElementById("icon-theme-moon")!;
function syncThemeIcon() {
  iconThemeSun.classList.toggle("hidden", isDark);
  iconThemeMoon.classList.toggle("hidden", !isDark);
}
syncThemeIcon();

document.getElementById("btn-theme")!.onclick = () => {
  isDark = !isDark;
  localStorage.setItem("stxt_theme", isDark ? "dark" : "light");
  document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
  syncThemeIcon();
  editorView.dispatch({
    effects: themeCompartment.reconfigure(isDark ? oneDark : []),
  });
};

// 新建标签类型菜单键盘导航（捕获阶段拦截，避免按键泄露到编辑器）
window.addEventListener(
  "keydown",
  (e) => {
    if (!isNewTabTypeMenuOpen()) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeNewTabTypeMenu();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      newTabMenuActiveIdx = (newTabMenuActiveIdx + 1) % newTabTypeItems.length;
      syncNewTabMenuHighlight();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      newTabMenuActiveIdx =
        (newTabMenuActiveIdx - 1 + newTabTypeItems.length) % newTabTypeItems.length;
      syncNewTabMenuHighlight();
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      const target = newTabTypeItems[newTabMenuActiveIdx];
      const typeId = target?.dataset.pickFiletype;
      closeNewTabTypeMenu();
      if (isFileTypeId(typeId)) {
        createNewTabByType(typeId);
      }
      return;
    }
    if (!e.ctrlKey && !e.altKey && !e.metaKey && /^[1-7]$/.test(e.key)) {
      const idx = Number(e.key) - 1;
      const target = newTabTypeItems[idx];
      const typeId = target?.dataset.pickFiletype;
      if (isFileTypeId(typeId)) {
        e.preventDefault();
        e.stopPropagation();
        closeNewTabTypeMenu();
        createNewTabByType(typeId);
      }
    }
  },
  true
);

// 全局快捷键
window.addEventListener("keydown", (e) => {
  const key = e.key.toLowerCase();
  if (e.ctrlKey && !e.altKey && e.key === "Tab") {
    if (tabs.length > 1) {
      e.preventDefault();
      const idx = tabs.findIndex((t) => t.id === activeTabId);
      const nextIdx =
        idx === -1
          ? 0
          : (idx + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length;
      switchTab(tabs[nextIdx].id);
    }
    return;
  }
  if (e.ctrlKey && !e.altKey && key === "s") {
    e.preventDefault();
    void saveCurrentTab(e.shiftKey);
  } else if (e.ctrlKey && !e.altKey && key === "o") {
    e.preventDefault();
    void openFileDialog();
  } else if (e.ctrlKey && e.shiftKey && !e.altKey && key === "u") {
    e.preventDefault();
    openSftpTab(true);
  } else if (e.ctrlKey && !e.altKey && key === "n") {
    e.preventDefault();
    openNewTabTypeMenu(btnNewTab, false);
  } else if (e.ctrlKey && !e.altKey && key === "w") {
    e.preventDefault();
    if (activeTabId !== null) closeTab(activeTabId);
  } else if (e.ctrlKey && !e.altKey && !e.shiftKey && key === "f") {
    const tab = getActiveTab();
    if (tab && tab.kind === "text") {
      e.preventDefault();
      ensureEditableModeForAction();
      openSearchPanel(editorView);
    }
  } else if (e.ctrlKey && !e.altKey && !e.shiftKey && key === "h") {
    const tab = getActiveTab();
    if (tab && tab.kind === "text") {
      e.preventDefault();
      ensureEditableModeForAction();
      openSearchPanel(editorView);
      const replaceInput = editorPane.querySelector<HTMLInputElement>('input[name="replace"]');
      replaceInput?.focus();
    }
  } else if (e.ctrlKey && e.shiftKey && !e.altKey && key === "h") {
    const tab = getActiveTab();
    if (tab && tab.kind === "text") {
      e.preventDefault();
      ensureEditableModeForAction();
      highlightSelectionOrLine(editorView, activeHighlightColor);
      persistActiveTabHighlights();
    }
  } else if (e.ctrlKey && e.altKey && key === "h") {
    const tab = getActiveTab();
    if (tab && tab.kind === "text") {
      e.preventDefault();
      ensureEditableModeForAction();
      unhighlightSelectionOrAtCursor(editorView);
      persistActiveTabHighlights();
    }
  }
});

// ==========================================================================
// 现代五分区设置中心 + 断点续传实时进度更新器
// ==========================================================================

const settingsModal = document.getElementById("settings-modal")!;
const appVersionEl = document.getElementById("app-version")!;
const sysActionStatus = document.getElementById("sys-action-status")!;

const setThemeStyle = document.getElementById("set-theme-style") as HTMLSelectElement;
const setDarkMode = document.getElementById("set-dark-mode") as HTMLInputElement;
const setRestoreSession = document.getElementById("set-restore-session") as HTMLInputElement;
const setMdReader = document.getElementById("set-md-reader") as HTMLInputElement;
const setShowToc = document.getElementById("set-show-toc") as HTMLInputElement;
const setFontFamily = document.getElementById("set-font-family") as HTMLSelectElement;
const setFontSize = document.getElementById("set-font-size") as HTMLInputElement;
const setFontSizeVal = document.getElementById("set-font-size-val")!;
const setLineHeight = document.getElementById("set-line-height") as HTMLInputElement;
const setLineHeightVal = document.getElementById("set-line-height-val")!;
const setWordWrap = document.getElementById("set-word-wrap") as HTMLInputElement;
const setAutosave = document.getElementById("set-autosave") as HTMLInputElement;
const setAutosaveDelay = document.getElementById("set-autosave-delay") as HTMLSelectElement;
const setDefaultEncoding = document.getElementById("set-default-encoding") as HTMLSelectElement;
const setImageBg = document.getElementById("set-image-bg") as HTMLSelectElement;
const setUpdateRoute = document.getElementById("set-update-route") as HTMLSelectElement;
const setSftpDblClick = document.getElementById("set-sftp-dblclick") as HTMLSelectElement;
const setSftpConcurrency = document.getElementById("set-sftp-concurrency") as HTMLSelectElement;
const setSftpShowHidden = document.getElementById("set-sftp-show-hidden") as HTMLInputElement;
const setHlSwatches = Array.from(document.querySelectorAll<HTMLButtonElement>(".set-hl-swatch"));

const settingsNavBtns = Array.from(document.querySelectorAll<HTMLButtonElement>(".settings-nav-btn"));
const settingsPanels = Array.from(document.querySelectorAll<HTMLElement>(".settings-panel"));

for (const btn of settingsNavBtns) {
  btn.onclick = () => {
    const target = btn.dataset.settingsTab;
    for (const b of settingsNavBtns) {
      b.classList.toggle("active", b === btn);
    }
    for (const p of settingsPanels) {
      p.classList.toggle("hidden", p.dataset.settingsPanel !== target);
    }
    if (target === "sftp") {
      void ensureSftpController().then((c) => c.refreshSettingsSection()).catch(() => {});
    }
  };
}

function syncSettingsPanelValues() {
  setThemeStyle.value = themeStyle;
  setDarkMode.checked = isDark;
  setRestoreSession.checked = restoreSessionEnabled;
  setMdReader.checked = mdDefaultReader;
  setShowToc.checked = showToc;
  setFontFamily.value = editorFontFamily;
  setFontSize.value = String(editorFontSize);
  setFontSizeVal.textContent = `${editorFontSize}px`;
  setLineHeight.value = String(editorLineHeight);
  setLineHeightVal.textContent = editorLineHeight.toFixed(2);
  setWordWrap.checked = wordWrapEnabled;
  setAutosave.checked = autoSaveEnabled;
  setAutosaveDelay.value = String(autoSaveDelayMs);
  setDefaultEncoding.value = defaultNewEncoding;
  setImageBg.value = defaultImageBg;
  setUpdateRoute.value = updateRouteMode;
  setSftpDblClick.value = sftpDoubleClickAction;
  setSftpConcurrency.value = String(sftpMaxConcurrency);
  setSftpShowHidden.checked = sftpShowHidden;
  for (const sw of setHlSwatches) {
    sw.classList.toggle("active", sw.dataset.setHl === activeHighlightColor);
  }
}

setSftpDblClick.onchange = () => {
  sftpDoubleClickAction = setSftpDblClick.value === "transfer" ? "transfer" : "open";
  saveAllSettings();
};
setSftpConcurrency.onchange = () => {
  sftpMaxConcurrency = clampSftpConcurrency(Number(setSftpConcurrency.value));
  saveAllSettings();
  if (isTauriRuntime()) {
    void sftpApi.setMaxConcurrency(sftpMaxConcurrency).catch(() => {});
  }
};
setSftpShowHidden.onchange = () => {
  sftpShowHidden = setSftpShowHidden.checked;
  saveAllSettings();
};

setThemeStyle.onchange = () => {
  themeStyle = setThemeStyle.value;
  localStorage.setItem("stxt_style", themeStyle);
  document.documentElement.setAttribute("data-style", themeStyle);
};
setDarkMode.onchange = () => {
  if (setDarkMode.checked !== isDark) {
    document.getElementById("btn-theme")!.click();
  }
};
setRestoreSession.onchange = () => {
  restoreSessionEnabled = setRestoreSession.checked;
  localStorage.setItem("stxt_restore_session", String(restoreSessionEnabled));
};
setMdReader.onchange = () => {
  mdDefaultReader = setMdReader.checked;
  localStorage.setItem("stxt_md_reader", String(mdDefaultReader));
};
setShowToc.onchange = () => {
  showToc = setShowToc.checked;
  localStorage.setItem("stxt_show_toc", String(showToc));
  syncTocVisibility();
};
setFontFamily.onchange = () => {
  editorFontFamily = setFontFamily.value;
  applyFontSettings();
};

const fontImportStatus = document.getElementById("font-import-status")!;
const customFontsListEl = document.getElementById("custom-fonts-list")!;

function syncCustomFontOptions() {
  const selects = [setFontFamily];
  for (const sel of selects) {
    sel.querySelector('optgroup[data-custom-fonts="1"]')?.remove();
    if (customFonts.length > 0) {
      const group = document.createElement("optgroup");
      group.label = "已导入字体";
      group.dataset.customFonts = "1";
      for (const f of customFonts) {
        const opt = document.createElement("option");
        opt.value = customFontCssValue(f.name);
        opt.textContent = f.name;
        group.appendChild(opt);
      }
      sel.appendChild(group);
    }
    sel.value = editorFontFamily;
  }
}

function renderCustomFontsList() {
  customFontsListEl.innerHTML = "";
  if (customFonts.length === 0) {
    customFontsListEl.classList.add("hidden");
    return;
  }
  customFontsListEl.classList.remove("hidden");
  for (const f of customFonts) {
    const row = document.createElement("div");
    row.className = "custom-font-item";

    const meta = document.createElement("div");
    meta.className = "custom-font-meta";
    const nameEl = document.createElement("span");
    nameEl.className = "custom-font-name";
    nameEl.textContent = f.name;
    nameEl.title = f.file_name;
    const extEl = document.createElement("span");
    extEl.className = "custom-font-ext";
    extEl.textContent = f.ext;
    meta.append(nameEl, extEl);

    const actions = document.createElement("div");
    actions.className = "custom-font-actions";

    const useBtn = document.createElement("button");
    useBtn.className = "tool-btn primary";
    useBtn.type = "button";
    const cssVal = customFontCssValue(f.name);
    useBtn.textContent = editorFontFamily === cssVal ? "使用中" : "使用";
    useBtn.onclick = () => {
      editorFontFamily = cssVal;
      applyFontSettings();
      renderCustomFontsList();
    };

    const delBtn = document.createElement("button");
    delBtn.className = "tool-btn";
    delBtn.type = "button";
    delBtn.textContent = "删除";
    delBtn.onclick = async () => {
      try {
        await invoke("delete_custom_font", { fileName: f.file_name });
        loadedCustomFontNames.delete(f.name);
        if (editorFontFamily === cssVal) {
          editorFontFamily = DEFAULT_EDITOR_FONT;
          applyFontSettings();
        }
        await refreshCustomFonts();
        fontImportStatus.textContent = `已删除字体：${f.name}`;
        fontImportStatus.classList.remove("hidden");
      } catch (e) {
        fontImportStatus.textContent = `删除失败: ${e}`;
        fontImportStatus.classList.remove("hidden");
      }
    };

    actions.append(useBtn, delBtn);
    row.append(meta, actions);
    customFontsListEl.appendChild(row);
  }
}

async function refreshCustomFonts() {
  try {
    customFonts = await invoke<CustomFontInfo[]>("list_custom_fonts");
  } catch {
    customFonts = [];
  }
  syncCustomFontOptions();
  renderCustomFontsList();
  await ensureCustomFontLoaded(editorFontFamily);
}

document.getElementById("btn-import-font")!.onclick = async () => {
  try {
    const selected = await open({
      multiple: true,
      filters: [{ name: "字体文件", extensions: ["ttf", "otf", "woff2", "woff"] }],
    });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    let lastImported: CustomFontInfo | null = null;
    for (const p of paths) {
      lastImported = await invoke<CustomFontInfo>("import_custom_font", { sourcePath: p });
    }
    await refreshCustomFonts();
    if (lastImported) {
      editorFontFamily = customFontCssValue(lastImported.name);
      applyFontSettings();
      renderCustomFontsList();
      fontImportStatus.textContent = `已导入并应用字体：${lastImported.name}`;
      fontImportStatus.classList.remove("hidden");
    }
  } catch (e) {
    fontImportStatus.textContent = `导入字体失败: ${e}`;
    fontImportStatus.classList.remove("hidden");
  }
};
setFontSize.oninput = () => {
  editorFontSize = Number(setFontSize.value);
  setFontSizeVal.textContent = `${editorFontSize}px`;
  applyFontSettings();
};
setLineHeight.oninput = () => {
  editorLineHeight = Number(setLineHeight.value);
  setLineHeightVal.textContent = editorLineHeight.toFixed(2);
  applyFontSettings();
};
setWordWrap.onchange = () => {
  wordWrapEnabled = setWordWrap.checked;
  saveAllSettings();
  syncWordWrapUI();
};
setAutosave.onchange = () => {
  autoSaveEnabled = setAutosave.checked;
  saveAllSettings();
  syncAutoSaveUI();
};
setAutosaveDelay.onchange = () => {
  autoSaveDelayMs = Number(setAutosaveDelay.value) || 800;
  saveAllSettings();
};
setDefaultEncoding.onchange = () => {
  defaultNewEncoding = setDefaultEncoding.value;
  saveAllSettings();
};
setImageBg.onchange = () => {
  defaultImageBg = setImageBg.value as "checker" | "dark" | "light";
  saveAllSettings();
  const tab = getActiveTab();
  if (tab?.kind === "image" && tab.imageData) {
    tab.imageData.bgMode = defaultImageBg;
    imageViewer.render();
  }
};
setUpdateRoute.onchange = () => {
  updateRouteMode = setUpdateRoute.value;
  saveAllSettings();
};
for (const sw of setHlSwatches) {
  sw.onclick = () => {
    const color = sw.dataset.setHl as HighlightColor | undefined;
    if (color && color in HIGHLIGHT_COLORS) {
      applyHighlightColorUI(color);
      syncSettingsPanelValues();
    }
  };
}

document.getElementById("btn-clear-recent")!.onclick = () => {
  localStorage.removeItem(RECENT_STORAGE_KEY);
  renderRecentMenu();
  sysActionStatus.textContent = "已清空最近打开历史记录";
};
document.getElementById("btn-clear-hl-cache")!.onclick = () => {
  localStorage.removeItem("stxt_highlights_v1");
  sysActionStatus.textContent = "已清理本地荧光高亮缓存（不影响原文件）";
};

// 更新器 UI 不阻塞首屏：空闲时再动态加载并初始化
const loadUpdaterUi = () => {
  void import("./updaterUi")
    .then(({ initUpdaterUi }) =>
      initUpdaterUi({
        getRouteMode: () => updateRouteMode,
        hasDirtyTextTabs,
      })
    )
    .catch(() => {});
};
if (typeof window.requestIdleCallback === "function") {
  window.requestIdleCallback(loadUpdaterUi, { timeout: 3000 });
} else {
  window.setTimeout(loadUpdaterUi, 1500);
}

document.getElementById("btn-settings")!.onclick = async () => {
  syncSettingsPanelValues();
  sysActionStatus.textContent = "";
  settingsModal.classList.remove("hidden");
  void ensureSftpController().then((c) => c.refreshSettingsSection()).catch(() => {});
  try {
    const ver = await invoke<string>("get_app_version");
    appVersionEl.textContent = `v${ver}`;
  } catch {
    // ignore
  }
};

document.getElementById("btn-settings-close")!.onclick = () => {
  settingsModal.classList.add("hidden");
};

settingsModal.onclick = (e) => {
  if (e.target === settingsModal) settingsModal.classList.add("hidden");
};

document.getElementById("btn-win-assoc")!.onclick = async () => {
  try {
    const msg = await invoke<string>("install_windows_integration");
    sysActionStatus.textContent = msg;
  } catch (e) {
    sysActionStatus.textContent = `注册失败: ${e}`;
  }
};

document.getElementById("btn-win-unassoc")!.onclick = async () => {
  try {
    const msg = await invoke<string>("uninstall_windows_integration");
    sysActionStatus.textContent = msg;
  } catch (e) {
    sysActionStatus.textContent = `移除失败: ${e}`;
  }
};

try {
  const appWindow = getCurrentWindow();
  document.getElementById("win-min")!.onclick = () => appWindow.minimize();
  document.getElementById("win-max")!.onclick = () => appWindow.toggleMaximize();
  document.getElementById("win-close")!.onclick = () => {
    requestWindowClose();
  };
  void appWindow.onCloseRequested((event) => {
    if (!allowWindowClose && hasDirtyTextTabs()) {
      event.preventDefault();
      requestWindowClose();
      return;
    }
    saveSession();
  });
} catch {
  // 纯浏览器预览环境忽略原生窗口控制
}

function saveSession() {
  const files = tabs
    .filter((t) => t.kind !== "sftp" && !t.remote && !isRemoteVirtualPath(t.path))
    .map((t) => t.path)
    .filter((p): p is string => Boolean(p));
  const activeTab = tabs.find((t) => t.id === activeTabId);
  const activeLocalPath =
    activeTab && activeTab.kind !== "sftp" && !activeTab.remote && !isRemoteVirtualPath(activeTab.path)
      ? activeTab.path
      : null;
  localStorage.setItem(
    "stxt_session",
    JSON.stringify({
      files,
      activePath: activeLocalPath,
    })
  );
  schedulePortableStoreSync();
}

window.addEventListener("beforeunload", () => {
  saveSession();
  flushPortableStoreSync();
});

window.addEventListener("focus", () => {
  void checkExternalModification(getActiveTab());
});

function reloadMemorySettingsFromStorage() {
  const s = loadSettings();
  isDark = s.isDark;
  document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
  syncThemeIcon();
  themeStyle = s.themeStyle;
  document.documentElement.setAttribute("data-style", themeStyle);
  wordWrapEnabled = s.wordWrap;
  showToc = s.showToc;
  editorFontSize = s.fontSize;
  editorFontFamily = s.fontFamily;
  editorLineHeight = s.lineHeight;
  restoreSessionEnabled = s.restoreSession;
  mdDefaultReader = s.mdDefaultReader;
  autoSaveEnabled = s.autoSave;
  autoSaveDelayMs = s.autoSaveDelayMs;
  defaultNewEncoding = s.defaultEncoding;
  defaultImageBg = s.defaultImageBg;
  updateRouteMode = s.updateRouteMode;
  activeHighlightColor = s.highlightColor;
  sftpDoubleClickAction = s.sftpDoubleClickAction;
  sftpMaxConcurrency = s.sftpMaxConcurrency;
  sftpShowHidden = s.sftpShowHidden;
  applyHighlightColorUI(activeHighlightColor);
  applyFontSettings();
  syncWordWrapUI();
  syncAutoSaveUI();
  syncTocVisibility();
  editorView.dispatch({
    effects: themeCompartment.reconfigure(isDark ? oneDark : []),
  });
}

function restoreCrashDraft(draft: DraftEntry) {
  const fileType: FileTypeId = isFileTypeId(draft.file_type)
    ? draft.file_type
    : detectFileTypeFromName(draft.path || draft.title);
  // 远程 SFTP 文件异常退出遗留草稿：以未保存本地草稿恢复，提示用户另存到本地
  if (isRemoteVirtualPath(draft.path)) {
    const recoveredTitle = draft.title
      ? `[远端草稿] ${draft.title}`
      : `[远端草稿].${fileType}`;
    createNewTab(
      recoveredTitle,
      null,
      draft.content,
      draft.encoding || defaultNewEncoding,
      fileType,
      fileType === "md" ? "md-split" : "edit",
      resolveEol(draft.eol),
      { draftId: draft.id, dirty: true }
    );
    return;
  }
  if (draft.path) {
    const key = normalizePathKey(draft.path);
    const existing = tabs.find((t) => t.kind === "text" && t.path !== null && normalizePathKey(t.path) === key);
    if (existing) {
      existing.draftId = draft.id;
      existing.encoding = draft.encoding || existing.encoding;
      existing.eol = resolveEol(draft.eol);
      existing.fileType = fileType;
      existing.dirty = true;
      existing.state = createEditorState(draft.content, existing.path, fileType);
      if (activeTabId === existing.id) {
        editorView.setState(existing.state);
        updateStatusBar();
      }
      renderTabs();
      return;
    }
  }
  createNewTab(
    draft.title || undefined,
    draft.path,
    draft.content,
    draft.encoding || defaultNewEncoding,
    fileType,
    fileType === "md" ? "md-split" : "edit",
    resolveEol(draft.eol),
    { draftId: draft.id, dirty: true }
  );
}

async function initStartup() {
  // 0. 从后端便携存储（data/stxt-store.json 或 %APPDATA%）恢复配置、会话与高亮
  const hydrated = await hydrateFromPortableStore();
  if (hydrated) {
    reloadMemorySettingsFromStorage();
  }
  if (isTauriRuntime()) {
    void sftpApi.setMaxConcurrency(sftpMaxConcurrency).catch(() => {});
  }

  renderRecentMenu();
  void refreshCustomFonts();
  try {
    await listen<string[]>("single-instance-files", async (event) => {
      for (const p of event.payload) {
        try {
          await openFileByPath(p);
        } catch (e) {
          console.error("单实例打开文件失败:", p, e);
          showToast(`打开文件失败：${formatError(e)}`, "error");
        }
      }
      saveSession();
    });
    // Tauri v2 原生文件拖放支持（若当前在已连接的 SFTP 标签页，则直接上传到远程目录）
    const dropCard = dropOverlay.querySelector(".drop-overlay-card");
    await getCurrentWindow().onDragDropEvent(async (event) => {
      const curTab = getActiveTab();
      const isSftpDrop = Boolean(curTab?.kind === "sftp" && curTab.sftpState?.connected);
      if (event.payload.type === "enter" || event.payload.type === "over") {
        if (dropCard) {
          dropCard.textContent = isSftpDrop
            ? `松开鼠标即可上传到远程目录：${curTab!.sftpState!.remoteDir}`
            : "松开鼠标即可在 Stxt 中打开文本、Markdown 或图片";
        }
        dropOverlay.classList.remove("hidden");
      } else if (event.payload.type === "leave") {
        dropOverlay.classList.add("hidden");
      } else if (event.payload.type === "drop") {
        dropOverlay.classList.add("hidden");
        if (isSftpDrop) {
          await sftpController?.handleExternalDrop(event.payload.paths);
          return;
        }
        for (const p of event.payload.paths) {
          try {
            await openFileByPath(p);
          } catch (e) {
            console.error("拖放打开文件失败:", p, e);
            showToast(`拖放打开失败：${formatError(e)}`, "error");
          }
        }
        saveSession();
      }
    });
  } catch {
    // 非 Tauri 环境跳过原生事件监听
  }

  // 1. 恢复上次会话打开的文件（后台图片标签页懒加载，确保秒开）
  let restoredActivePath: string | null = null;
  if (restoreSessionEnabled) {
    try {
      const raw = localStorage.getItem("stxt_session");
      if (raw) {
        const session = JSON.parse(raw) as { files?: string[]; activePath?: string | null };
        restoredActivePath = session.activePath ?? null;
        for (const p of session.files ?? []) {
          try {
            const isLazy =
              restoredActivePath !== null &&
              normalizePathKey(p) !== normalizePathKey(restoredActivePath);
            await openFileByPath(p, isLazy);
          } catch (e) {
            console.warn("恢复上次文件失败（可能已被移动或删除）:", p, e);
          }
        }
      }
    } catch (e) {
      console.error("读取会话失败:", e);
    }
  }

  // 2. 打开命令行传入的文件（如双击关联文件）
  let hasCliFiles = false;
  try {
    const cliFiles = await invoke<string[]>("get_cli_files");
    for (const p of cliFiles) {
      hasCliFiles = true;
      try {
        await openFileByPath(p);
      } catch (e) {
        console.error("打开启动文件失败:", p, e);
        showToast(`打开启动文件失败：${formatError(e)}`, "error");
      }
    }
  } catch (e) {
    console.error("获取启动参数失败:", e);
  }

  // 3. 恢复上次异常退出遗留的未保存草稿
  const crashDrafts = await loadCrashDrafts();
  if (crashDrafts.length > 0) {
    for (const draft of crashDrafts) {
      restoreCrashDraft(draft);
    }
    showToast(`已从上次异常退出中恢复 ${crashDrafts.length} 份未保存草稿`, "warn", 5000);
  }

  // 若无新 CLI 文件且无崩溃草稿，则恢复上次激活的标签页
  if (!hasCliFiles && crashDrafts.length === 0 && restoredActivePath) {
    const targetKey = normalizePathKey(restoredActivePath);
    const target = tabs.find((t) => t.path !== null && normalizePathKey(t.path) === targetKey);
    if (target) switchTab(target.id);
  }

  if (tabs.length === 0) {
    createNewTabByType("txt");
  }
  saveSession();
}

// ==========================================================================
// 顶部菜单栏：文件(F) / 编辑(E) / 查找(S) / 视图(V)
// ==========================================================================

const menubarItems = Array.from(document.querySelectorAll<HTMLElement>(".menubar-item"));
let openMenuName: string | null = null;

function closeMenubar() {
  openMenuName = null;
  for (const item of menubarItems) {
    item.classList.remove("open");
    item.querySelector(".menubar-dropdown")?.classList.add("hidden");
  }
}

function openMenubarByName(name: string) {
  hlPaletteMenu.classList.add("hidden");
  closeNewTabTypeMenu();
  filetypeMenu.classList.add("hidden");
  encodingMenu.classList.add("hidden");
  openMenuName = name;
  for (const item of menubarItems) {
    const isTarget = item.dataset.menu === name;
    item.classList.toggle("open", isTarget);
    item.querySelector(".menubar-dropdown")?.classList.toggle("hidden", !isTarget);
  }
}

for (const item of menubarItems) {
  const trigger = item.querySelector<HTMLButtonElement>(".menubar-trigger")!;
  const menuName = item.dataset.menu!;
  trigger.onclick = (e) => {
    e.stopPropagation();
    if (openMenuName === menuName) {
      closeMenubar();
    } else {
      openMenubarByName(menuName);
    }
  };
  item.onmouseenter = () => {
    if (openMenuName && openMenuName !== menuName) {
      openMenubarByName(menuName);
    }
  };
}

document.addEventListener("click", () => {
  closeMenubar();
  hlPaletteMenu.classList.add("hidden");
});

function bindMenuAction(id: string, action: () => void | Promise<void>) {
  document.getElementById(id)!.onclick = (e) => {
    e.stopPropagation();
    closeMenubar();
    void action();
  };
}

// 同步视图与自动保存勾选状态
const checkAutoSave = document.getElementById("check-autosave")!;
const checkViewRead = document.getElementById("check-view-read")!;
const checkViewSplit = document.getElementById("check-view-split")!;
const checkViewEdit = document.getElementById("check-view-edit")!;
const checkWordWrap = document.getElementById("check-word-wrap")!;

function syncViewMenuChecks(mode: ViewMode) {
  checkViewRead.textContent = mode === "md-read" ? "✓" : "";
  checkViewSplit.textContent = mode === "md-split" ? "✓" : "";
  checkViewEdit.textContent = mode === "edit" ? "✓" : "";
}

function syncWordWrapUI() {
  checkWordWrap.textContent = wordWrapEnabled ? "✓" : "";
  editorView.dispatch({
    effects: wrapCompartment.reconfigure(wordWrapEnabled ? EditorView.lineWrapping : []),
  });
}
syncWordWrapUI();

const btnAutoSave = document.getElementById("btn-auto-save")!;
function syncAutoSaveUI() {
  btnAutoSave.classList.toggle("active", autoSaveEnabled);
  btnAutoSave.title = autoSaveEnabled
    ? "自动保存：已开启（编辑后自动保存已命名文件）"
    : "自动保存：已关闭（点击切换）";
  checkAutoSave.textContent = autoSaveEnabled ? "✓" : "";
}
syncAutoSaveUI();
function toggleAutoSave() {
  autoSaveEnabled = !autoSaveEnabled;
  saveAllSettings();
  syncAutoSaveUI();
}
btnAutoSave.onclick = toggleAutoSave;

// 跳转到指定行弹窗
const gotoModal = document.getElementById("goto-modal")!;
const gotoLineInput = document.getElementById("goto-line-input") as HTMLInputElement;

function openGotoModal() {
  ensureEditableModeForAction();
  const totalLines = editorView.state.doc.lines;
  const curLine = editorView.state.doc.lineAt(editorView.state.selection.main.head).number;
  gotoLineInput.max = String(totalLines);
  gotoLineInput.value = String(curLine);
  gotoLineInput.placeholder = `1 ~ ${totalLines}`;
  gotoModal.classList.remove("hidden");
  gotoLineInput.focus();
  gotoLineInput.select();
}

function confirmGotoLine() {
  const num = Number(gotoLineInput.value);
  if (Number.isFinite(num) && num >= 1) {
    const clamped = Math.min(Math.floor(num), editorView.state.doc.lines);
    const line = editorView.state.doc.line(clamped);
    editorView.dispatch({
      selection: { anchor: line.from },
      scrollIntoView: true,
    });
  }
  gotoModal.classList.add("hidden");
  editorView.focus();
}

document.getElementById("btn-goto-close")!.onclick = () => gotoModal.classList.add("hidden");
document.getElementById("btn-goto-confirm")!.onclick = confirmGotoLine;
gotoModal.onclick = (e) => {
  if (e.target === gotoModal) gotoModal.classList.add("hidden");
};
gotoLineInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    confirmGotoLine();
  } else if (e.key === "Escape") {
    gotoModal.classList.add("hidden");
  }
});

// 1) 文件(F) 菜单项
bindMenuAction("menu-file-new", () => openNewTabTypeMenu(btnToolbarNew, false));
for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("#new-tab-submenu [data-new-filetype]"))) {
  btn.onclick = (e) => {
    e.stopPropagation();
    closeMenubar();
    const typeId = btn.dataset.newFiletype;
    if (isFileTypeId(typeId)) {
      createNewTabByType(typeId);
    }
  };
}
bindMenuAction("menu-file-open", () => openFileDialog());
bindMenuAction("menu-file-sftp", () => {
  openSftpTab(true);
});
bindMenuAction("menu-file-save", async () => {
  await saveCurrentTab(false);
});
bindMenuAction("menu-file-save-as", async () => {
  await saveCurrentTab(true);
});
bindMenuAction("menu-file-save-all", async () => {
  await saveAllTabs();
});
bindMenuAction("menu-file-autosave", () => toggleAutoSave());
bindMenuAction("menu-file-close", () => {
  if (activeTabId !== null) closeTab(activeTabId);
});
bindMenuAction("menu-file-close-others", () => closeOtherTabs());
bindMenuAction("menu-file-exit", () => {
  requestWindowClose();
});

// 2) 编辑(E) 菜单项
bindMenuAction("menu-edit-undo", () => {
  ensureEditableModeForAction();
  undo(editorView);
  editorView.focus();
});
bindMenuAction("menu-edit-redo", () => {
  ensureEditableModeForAction();
  redo(editorView);
  editorView.focus();
});
bindMenuAction("menu-edit-cut", async () => {
  ensureEditableModeForAction();
  const sel = editorView.state.selection.main;
  if (!sel.empty) {
    const text = editorView.state.sliceDoc(sel.from, sel.to);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      document.execCommand("copy");
    }
    editorView.dispatch({ changes: { from: sel.from, to: sel.to, insert: "" } });
  }
  editorView.focus();
});
bindMenuAction("menu-edit-copy", async () => {
  const tab = getActiveTab();
  if (tab?.viewMode === "md-read") {
    const domSel = window.getSelection()?.toString() || "";
    if (domSel) {
      await navigator.clipboard.writeText(domSel).catch(() => document.execCommand("copy"));
    }
    return;
  }
  const sel = editorView.state.selection.main;
  if (!sel.empty) {
    const text = editorView.state.sliceDoc(sel.from, sel.to);
    await navigator.clipboard.writeText(text).catch(() => document.execCommand("copy"));
  }
  editorView.focus();
});
bindMenuAction("menu-edit-paste", async () => {
  ensureEditableModeForAction();
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      const sel = editorView.state.selection.main;
      editorView.dispatch({
        changes: { from: sel.from, to: sel.to, insert: text },
        selection: { anchor: sel.from + text.length },
      });
    }
  } catch {
    document.execCommand("paste");
  }
  editorView.focus();
});
bindMenuAction("menu-edit-select-all", () => {
  const tab = getActiveTab();
  if (tab?.viewMode === "md-read") {
    const range = document.createRange();
    range.selectNodeContents(previewPane);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    return;
  }
  selectAll(editorView);
  editorView.focus();
});
bindMenuAction("menu-edit-hl", () => {
  ensureEditableModeForAction();
  highlightSelectionOrLine(editorView, activeHighlightColor);
  persistActiveTabHighlights();
  editorView.focus();
});
bindMenuAction("menu-edit-unhl", () => {
  ensureEditableModeForAction();
  unhighlightSelectionOrAtCursor(editorView);
  persistActiveTabHighlights();
  editorView.focus();
});
bindMenuAction("menu-edit-clear-hl", () => {
  clearAllHighlights(editorView);
  persistActiveTabHighlights();
  editorView.focus();
});

// 3) 查找(S) 菜单项
bindMenuAction("menu-search-find", () => {
  ensureEditableModeForAction();
  openSearchPanel(editorView);
});
bindMenuAction("menu-search-replace", () => {
  ensureEditableModeForAction();
  openSearchPanel(editorView);
  const replaceInput = editorPane.querySelector<HTMLInputElement>('input[name="replace"]');
  replaceInput?.focus();
});
bindMenuAction("menu-search-next", () => {
  ensureEditableModeForAction();
  findNext(editorView);
  editorView.focus();
});
bindMenuAction("menu-search-prev", () => {
  ensureEditableModeForAction();
  findPrevious(editorView);
  editorView.focus();
});
bindMenuAction("menu-search-goto", () => openGotoModal());

// 4) 视图(V) 菜单项
bindMenuAction("menu-view-md-read", () => applyViewMode("md-read", false));
bindMenuAction("menu-view-md-split", () => applyViewMode("md-split", true));
bindMenuAction("menu-view-edit", () => applyViewMode("edit", true));

function toggleToc() {
  showToc = !showToc;
  localStorage.setItem("stxt_show_toc", String(showToc));
  const tab = getActiveTab();
  if (showToc && tab && tab.kind === "text" && tab.viewMode === "edit") {
    applyViewMode("md-read", false);
  } else {
    syncTocVisibility();
  }
}
btnToc.onclick = toggleToc;
document.getElementById("btn-toc-close")!.onclick = () => {
  showToc = false;
  localStorage.setItem("stxt_show_toc", "false");
  syncTocVisibility();
};
bindMenuAction("menu-view-toc", toggleToc);

bindMenuAction("menu-view-wrap", () => {
  wordWrapEnabled = !wordWrapEnabled;
  localStorage.setItem("stxt_word_wrap", String(wordWrapEnabled));
  syncWordWrapUI();
});

const checkPin = document.getElementById("check-pin")!;
async function toggleWindowPin() {
  isPinned = !isPinned;
  btnPin.classList.toggle("active", isPinned);
  btnPin.title = isPinned ? "窗口置顶：已开启（点击取消）" : "窗口置顶：未开启（点击切换）";
  checkPin.textContent = isPinned ? "✓" : "";
  try {
    await getCurrentWindow().setAlwaysOnTop(isPinned);
  } catch {
    // 非 Tauri 环境仅切换按钮状态
  }
}
btnPin.onclick = () => {
  void toggleWindowPin();
};
bindMenuAction("menu-view-pin", toggleWindowPin);

bindMenuAction("menu-view-zoom-in", () => {
  editorFontSize += 1;
  applyFontSettings();
});
bindMenuAction("menu-view-zoom-out", () => {
  editorFontSize -= 1;
  applyFontSettings();
});
bindMenuAction("menu-view-zoom-reset", () => {
  editorFontSize = 14;
  applyFontSettings();
});
bindMenuAction("menu-view-theme", () => {
  document.getElementById("btn-theme")!.click();
});
bindMenuAction("menu-view-settings", () => {
  document.getElementById("btn-settings")!.click();
});

// 状态栏文件类型切换菜单
statusFileType.onclick = (e) => {
  e.stopPropagation();
  const tab = getActiveTab();
  if (!tab || tab.kind !== "text") return;
  closeMenubar();
  closeNewTabTypeMenu();
  hlPaletteMenu.classList.add("hidden");
  encodingMenu.classList.add("hidden");
  for (const item of Array.from(filetypeMenu.querySelectorAll<HTMLButtonElement>("[data-switch-filetype]"))) {
    item.classList.toggle("selected-type", item.dataset.switchFiletype === tab.fileType);
  }
  filetypeMenu.classList.toggle("hidden");
};

for (const btn of Array.from(filetypeMenu.querySelectorAll<HTMLButtonElement>("[data-switch-filetype]"))) {
  btn.onclick = (e) => {
    e.stopPropagation();
    filetypeMenu.classList.add("hidden");
    const typeId = btn.dataset.switchFiletype;
    if (isFileTypeId(typeId)) {
      setActiveTabFileType(typeId);
    }
  };
}

// 状态栏换行符切换（CRLF / LF）
statusEol.onclick = (e) => {
  e.stopPropagation();
  const tab = getActiveTab();
  if (!tab || tab.kind !== "text") return;
  tab.eol = tab.eol === "CRLF" ? "LF" : "CRLF";
  tab.dirty = true;
  renderTabs();
  updateStatusBar();
};

// 状态栏编码切换菜单（重读 / 转换保存编码）
const encodingMenu = document.getElementById("encoding-menu")!;
statusEncoding.onclick = (e) => {
  e.stopPropagation();
  const tab = getActiveTab();
  if (!tab || tab.kind !== "text") return;
  closeMenubar();
  closeNewTabTypeMenu();
  hlPaletteMenu.classList.add("hidden");
  filetypeMenu.classList.add("hidden");
  encodingMenu.classList.toggle("hidden");
};
document.addEventListener("click", () => {
  encodingMenu.classList.add("hidden");
  filetypeMenu.classList.add("hidden");
});

for (const btn of Array.from(encodingMenu.querySelectorAll<HTMLButtonElement>("[data-enc-reopen]"))) {
  btn.onclick = async (e) => {
    e.stopPropagation();
    encodingMenu.classList.add("hidden");
    const enc = btn.dataset.encReopen!;
    const tab = getActiveTab();
    if (!tab || tab.kind !== "text" || (!tab.path && !tab.remote)) return;
    if (tab.dirty) {
      openConfirmModal(
        { kind: "reopen", tabId: tab.id, encoding: enc },
        `“${tab.title}”有未保存的更改，按 ${enc} 重新读取前是否先保存？`,
        "保存后重读",
        "放弃更改并重读"
      );
      return;
    }
    await performReopenWithEncoding(tab.id, enc);
  };
}

for (const btn of Array.from(encodingMenu.querySelectorAll<HTMLButtonElement>("[data-enc-convert]"))) {
  btn.onclick = (e) => {
    e.stopPropagation();
    encodingMenu.classList.add("hidden");
    const enc = btn.dataset.encConvert!;
    const tab = getActiveTab();
    if (!tab || tab.kind !== "text") return;
    tab.encoding = enc;
    tab.dirty = true;
    renderTabs();
    updateStatusBar();
  };
}

// 浏览器端拖放打开文件/图片（仅在非 Tauri 纯 Web 预览环境启用，避免与原生 onDragDropEvent 冲突）
const dropOverlay = document.getElementById("drop-overlay")!;
let dragCounter = 0;

if (!isTauriRuntime()) {
  window.addEventListener("dragenter", (e) => {
    if (e.dataTransfer?.types.includes("Files")) {
      e.preventDefault();
      dragCounter++;
      dropOverlay.classList.remove("hidden");
    }
  });
  window.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types.includes("Files")) {
      e.preventDefault();
    }
  });
  window.addEventListener("dragleave", () => {
    if (dragCounter > 0) dragCounter--;
    if (dragCounter === 0) dropOverlay.classList.add("hidden");
  });
  window.addEventListener("drop", async (e) => {
    dragCounter = 0;
    dropOverlay.classList.add("hidden");
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    e.preventDefault();
    for (const file of Array.from(files)) {
      if (isImageFile(file.name) || file.type.startsWith("image/")) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ""));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        createImageTab(file.name, null, {
          dataUrl,
          sizeBytes: file.size,
          mime: file.type || "image/png",
        });
      } else {
        const text = await file.text();
        createNewTab(file.name, null, text, "UTF-8", detectFileTypeFromName(file.name));
      }
    }
  });
}

function isAnyModalOpen(): boolean {
  return (
    imageLightbox.isOpen() ||
    !settingsModal.classList.contains("hidden") ||
    !gotoModal.classList.contains("hidden") ||
    !confirmCloseModal.classList.contains("hidden") ||
    !remoteSaveConflictModal.classList.contains("hidden") ||
    (sftpController?.isAnyModalOpen() ?? false)
  );
}

function isFormElementFocused(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

// 扩展菜单与看图模式快捷键
window.addEventListener("keydown", (e) => {
  const key = e.key.toLowerCase();
  if (e.key === "Escape") {
    if (imageLightbox.isOpen()) {
      imageLightbox.close();
      return;
    }
    if (!remoteSaveConflictModal.classList.contains("hidden")) {
      closeRemoteSaveConflictModal();
      return;
    }
    if ((sftpController?.isAnyModalOpen() ?? false)) {
      sftpController?.closeTransientModals();
      return;
    }
    sftpController?.closeTransientModals();
    closeMenubar();
    closeNewTabTypeMenu();
    hlPaletteMenu.classList.add("hidden");
    encodingMenu.classList.add("hidden");
    filetypeMenu.classList.add("hidden");
    gotoModal.classList.add("hidden");
    settingsModal.classList.add("hidden");
    cancelConfirmClose();
    return;
  }

  // 看图模式专属快捷键（弹窗打开或表单控件聚焦时不拦截）
  const activeTab = getActiveTab();
  if (
    activeTab?.kind === "image" &&
    !e.ctrlKey &&
    !e.altKey &&
    !isAnyModalOpen() &&
    !isFormElementFocused()
  ) {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      void navigateSiblingImage(-1);
      return;
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      void navigateSiblingImage(1);
      return;
    } else if (key === "r") {
      e.preventDefault();
      imageViewer.rotateBy(90);
      return;
    } else if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      imageViewer.zoomBy(1.2);
      return;
    } else if (e.key === "-") {
      e.preventDefault();
      imageViewer.zoomBy(0.8);
      return;
    } else if (e.key === "0") {
      e.preventDefault();
      imageViewer.fitToWindow();
      return;
    }
  }

  if (e.altKey && !e.ctrlKey && !e.shiftKey) {
    if (key === "f") {
      e.preventDefault();
      openMenubarByName("file");
    } else if (key === "e") {
      e.preventDefault();
      openMenubarByName("edit");
    } else if (key === "s") {
      e.preventDefault();
      openMenubarByName("search");
    } else if (key === "v") {
      e.preventDefault();
      openMenubarByName("view");
    }
  } else if (e.ctrlKey && !e.altKey && !e.shiftKey) {
    if (key === "g") {
      e.preventDefault();
      openGotoModal();
    } else if (key === "=" || key === "+") {
      e.preventDefault();
      editorFontSize += 1;
      applyFontSettings();
    } else if (key === "-") {
      e.preventDefault();
      editorFontSize -= 1;
      applyFontSettings();
    } else if (key === "0") {
      e.preventDefault();
      editorFontSize = 14;
      applyFontSettings();
    }
  }
});

const autoSaveTimers = new Map<number, number>();

function clearTabTimers(tabId: number) {
  cancelDraftTimer(tabId);
  const autoTimer = autoSaveTimers.get(tabId);
  if (autoTimer !== undefined) {
    window.clearTimeout(autoTimer);
    autoSaveTimers.delete(tabId);
  }
  const hlTimer = highlightSaveTimers.get(tabId);
  if (hlTimer !== undefined) {
    window.clearTimeout(hlTimer);
    highlightSaveTimers.delete(tabId);
  }
}

function scheduleAutoSave(tabId: number) {
  if (!autoSaveEnabled) return;
  const tab = tabs.find((t) => t.id === tabId);
  // 远程 SFTP 文件默认关闭自动保存，需手动 Ctrl+S 回传以防误改线上文件
  if (!tab || tab.kind !== "text" || !tab.path || tab.remote) return;
  const prev = autoSaveTimers.get(tabId);
  if (prev !== undefined) window.clearTimeout(prev);
  const timer = window.setTimeout(() => {
    autoSaveTimers.delete(tabId);
    const target = tabs.find((t) => t.id === tabId);
    if (autoSaveEnabled && target?.kind === "text" && target.path && !target.remote && target.dirty) {
      void saveTabById(tabId, false);
    }
  }, autoSaveDelayMs);
  autoSaveTimers.set(tabId, timer);
}

initStartup();
