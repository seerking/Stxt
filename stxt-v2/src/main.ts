import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, undo, redo, selectAll } from "@codemirror/commands";
import { searchKeymap, openSearchPanel, findNext, findPrevious } from "@codemirror/search";
import { oneDark } from "@codemirror/theme-one-dark";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { marked } from "marked";
import {
  FileTypeId,
  buildSaveFilters,
  buildUntitledTitle,
  detectFileTypeFromName,
  getFileTypeDef,
  isFileTypeId,
  langExtensionForFileType,
  replaceUntitledExtension,
} from "./fileTypes";
import {
  HIGHLIGHT_COLORS,
  HighlightColor,
  clearAllHighlights,
  highlightField,
  highlightSelectionOrLine,
  loadSavedHighlights,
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

interface FileReadResult {
  content: string;
  encoding: string;
}

interface ImageReadResult {
  data_url: string;
  size_bytes: number;
  mime: string;
}

type ViewMode = "edit" | "md-read" | "md-split";

interface TabItem {
  id: number;
  kind: "text" | "image";
  title: string;
  path: string | null;
  encoding: string;
  fileType: FileTypeId;
  dirty: boolean;
  viewMode: ViewMode;
  state: EditorState;
  imageData?: ImageTabData;
}

const themeCompartment = new Compartment();
const langCompartment = new Compartment();
const wrapCompartment = new Compartment();

let nextTabId = 1;
const tabs: TabItem[] = [];
let activeTabId: number | null = null;
let isDark = localStorage.getItem("stxt_theme") === "dark";
if (isDark) {
  document.documentElement.setAttribute("data-theme", "dark");
} else {
  document.documentElement.setAttribute("data-theme", "light");
}
let themeStyle = localStorage.getItem("stxt_style") || "cpui";
document.documentElement.setAttribute("data-style", themeStyle);
let wordWrapEnabled = localStorage.getItem("stxt_word_wrap") === "true";
let showToc = localStorage.getItem("stxt_show_toc") === "true";
let isPinned = false;

const tabsContainer = document.getElementById("tabs-container")!;
const tocPane = document.getElementById("toc-pane")!;
const tocList = document.getElementById("toc-list")!;
const editorPane = document.getElementById("editor-pane")!;
const previewPane = document.getElementById("preview-pane")!;
const imagePane = document.getElementById("image-pane")!;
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
const statusLines = document.getElementById("status-lines")!;
const btnPreview = document.getElementById("btn-preview")!;
const btnToc = document.getElementById("btn-toc")!;
const btnPin = document.getElementById("btn-pin")!;
const fontSizeLabel = document.getElementById("font-size-label")!;

const DEFAULT_EDITOR_FONT = '"Cascadia Code", "Microsoft YaHei UI", monospace';
let editorFontSize = Number(localStorage.getItem("stxt_font_size") || "14");
let editorFontFamily = localStorage.getItem("stxt_font_family") || DEFAULT_EDITOR_FONT;
if (editorFontFamily.includes("Maple Mono CN") || editorFontFamily.includes("OpenMono Nerd")) {
  editorFontFamily = DEFAULT_EDITOR_FONT;
}
let editorLineHeight = Number(localStorage.getItem("stxt_line_height") || "1.65");
let restoreSessionEnabled = localStorage.getItem("stxt_restore_session") !== "false";
let mdDefaultReader = localStorage.getItem("stxt_md_reader") !== "false";
let autoSaveDelayMs = Number(localStorage.getItem("stxt_autosave_delay") || "800");
let defaultNewEncoding = localStorage.getItem("stxt_default_encoding") || "UTF-8";
let defaultImageBg = (localStorage.getItem("stxt_image_bg") || "checker") as "checker" | "dark" | "light";
let updateRouteMode = localStorage.getItem("stxt_update_route") || "auto";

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
    const dataUrl = await invoke<string>("read_custom_font_data", {
      fileName: hit.file_name,
    });
    const face = new FontFace(hit.name, `url("${dataUrl}")`);
    const loaded = await face.load();
    document.fonts.add(loaded);
    loadedCustomFontNames.add(hit.name);
  } catch (e) {
    console.error("加载自定义字体失败:", hit.file_name, e);
  }
}

function applyFontSettings() {
  editorFontSize = Math.max(10, Math.min(28, editorFontSize));
  editorLineHeight = Math.max(1.35, Math.min(2.1, Number(editorLineHeight.toFixed(2))));
  void ensureCustomFontLoaded(editorFontFamily);
  document.documentElement.style.setProperty("--editor-size", `${editorFontSize}px`);
  document.documentElement.style.setProperty("--editor-font", editorFontFamily);
  document.documentElement.style.setProperty("--editor-line-height", String(editorLineHeight));
  fontSizeLabel.textContent = `${editorFontSize}px`;
  const setFontEl = document.getElementById("set-font-family") as HTMLSelectElement | null;
  if (setFontEl) setFontEl.value = editorFontFamily;
  localStorage.setItem("stxt_font_size", String(editorFontSize));
  localStorage.setItem("stxt_font_family", editorFontFamily);
  localStorage.setItem("stxt_line_height", String(editorLineHeight));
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
      langCompartment.of(langExtensionForFileType(fileType)),
      wrapCompartment.of(wordWrapEnabled ? EditorView.lineWrapping : []),
      themeCompartment.of(isDark ? oneDark : []),
      EditorView.updateListener.of((update) => {
        const tab = getActiveTab();
        if (!tab) return;
        if (update.docChanged) {
          tab.dirty = true;
          tab.state = update.state;
          renderTabs();
          if (tab.viewMode !== "edit") updatePreview();
          scheduleAutoSave();
          saveHighlightsForPath(tab.path, update.state);
        } else if (update.selectionSet || update.transactions.some((tr) => tr.effects.length > 0)) {
          tab.state = update.state;
        }
        updateStatusBar();
      }),
    ],
  });

  const saved = loadSavedHighlights(path, content.length);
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
    el.className = `tab-item${tab.id === activeTabId ? " active" : ""}`;
    el.onclick = () => switchTab(tab.id);

    if (tab.dirty) {
      const dot = document.createElement("span");
      dot.className = "tab-dirty";
      el.appendChild(dot);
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
      void openFileByPath(p).catch((err) => console.error("打开最近文件失败:", err));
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
  statusPath.textContent = tab.path ?? tab.title;

  if (tab.kind === "image") {
    const img = tab.imageData;
    statusMode.textContent = "看图模式";
    statusMode.classList.remove("hidden");
    statusFileTypeWrap.classList.add("hidden");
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
  const typeDef = getFileTypeDef(tab.fileType);
  statusFileType.textContent = typeDef.label;
  for (const item of Array.from(filetypeMenu.querySelectorAll<HTMLButtonElement>("[data-switch-filetype]"))) {
    item.classList.toggle("selected-type", item.dataset.switchFiletype === tab.fileType);
  }
  statusEncoding.textContent = tab.encoding;
  const state = editorView.state;
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  statusCursor.textContent = `行 ${line.number}, 列 ${pos - line.from + 1}`;
  statusLines.textContent = `共 ${state.doc.lines} 行`;
}

function resolveRelativePath(baseFilePath: string, relativeSrc: string): string {
  const sep = baseFilePath.includes("\\") ? "\\" : "/";
  const parts = baseFilePath.split(/[\\/]/);
  parts.pop();
  for (const seg of relativeSrc.split(/[\\/]/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join(sep);
}

function renderTocFromPreview() {
  tocList.innerHTML = "";
  const headings = Array.from(previewPane.querySelectorAll<HTMLElement>("h1, h2, h3, h4"));
  if (headings.length === 0) {
    const empty = document.createElement("div");
    empty.className = "toc-empty";
    empty.textContent = "当前文档暂无标题";
    tocList.appendChild(empty);
    return;
  }
  headings.forEach((h, idx) => {
    const level = Number(h.tagName.slice(1)) || 1;
    const btn = document.createElement("button");
    btn.className = `toc-item lvl-${level}`;
    btn.type = "button";
    btn.textContent = h.textContent?.trim() || `标题 ${idx + 1}`;
    btn.title = btn.textContent;
    btn.onclick = () => {
      h.scrollIntoView({ behavior: "smooth", block: "start" });
    };
    tocList.appendChild(btn);
  });
}

function updatePreview() {
  const tab = getActiveTab();
  const text = editorView.state.doc.toString();
  previewPane.innerHTML = marked.parse(text) as string;
  renderTocFromPreview();

  // 解析 Markdown 中的本地图片，并支持点击灯箱放大
  const imgs = Array.from(previewPane.querySelectorAll<HTMLImageElement>("img"));
  for (const imgEl of imgs) {
    const rawSrc = imgEl.getAttribute("src") || "";
    if (
      rawSrc &&
      tab?.path &&
      !/^(https?:|data:|blob:)/i.test(rawSrc)
    ) {
      const targetPath = /^[a-zA-Z]:[\\/]|^\//.test(rawSrc)
        ? rawSrc
        : resolveRelativePath(tab.path, decodeURIComponent(rawSrc));
      void invoke<ImageReadResult>("read_image_file", { path: targetPath })
        .then((res) => {
          imgEl.src = res.data_url;
        })
        .catch(() => {
          // 忽略找不到的相对图片
        });
    }
    imgEl.onclick = () => {
      if (imgEl.src) {
        imageLightbox.open(imgEl.src, imgEl.alt || imgEl.getAttribute("src") || "");
      }
    };
  }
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
    statusMode.textContent = "Markdown 阅读";
    statusMode.classList.remove("hidden");
  } else if (mode === "md-split") {
    statusMode.textContent = "双栏编辑";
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
  if (!tab || tab.kind === "image") return;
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
    const res = await invoke<ImageReadResult>("read_image_file", { path: tab.path });
    tab.imageData.dataUrl = res.data_url;
    tab.imageData.sizeBytes = res.size_bytes;
    tab.imageData.mime = res.mime;
    try {
      const siblings = await invoke<string[]>("list_sibling_images", { path: tab.path });
      tab.imageData.siblings = siblings;
      tab.imageData.siblingIndex = siblings.findIndex(
        (s) => s.toLowerCase() === tab.path!.toLowerCase()
      );
    } catch {
      tab.imageData.siblings = [tab.path];
      tab.imageData.siblingIndex = 0;
    }
    if (activeTabId === tab.id) {
      imageViewer.bindTab(tab.imageData);
      updateStatusBar();
    }
  } catch (e) {
    console.error("加载图片失败:", tab.path, e);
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
    const res = await invoke<ImageReadResult>("read_image_file", { path: nextPath });
    tab.path = nextPath;
    tab.title = nextPath.split(/[\\/]/).pop() || nextPath;
    tab.imageData.dataUrl = res.data_url;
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
    recordRecentFile(nextPath);
    saveSession();
  } catch (e) {
    console.error("切换图片失败:", e);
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
  applyViewMode(target.viewMode, target.viewMode !== "md-read");
}

function createNewTab(
  title?: string,
  path: string | null = null,
  content = "",
  encoding = defaultNewEncoding,
  fileType?: FileTypeId,
  initialViewMode?: ViewMode
) {
  const id = nextTabId++;
  const resolvedType: FileTypeId = fileType ?? detectFileTypeFromName(path || title);
  const resolvedTitle = title ?? buildUntitledTitle(resolvedType, tabs.map((t) => t.title));
  const state = createEditorState(content, path, resolvedType);
  const viewMode: ViewMode =
    initialViewMode ??
    (resolvedType === "md" && path !== null && mdDefaultReader ? "md-read" : "edit");
  tabs.push({
    id,
    kind: "text",
    title: resolvedTitle,
    path,
    encoding,
    fileType: resolvedType,
    dirty: false,
    viewMode,
    state,
  });
  switchTab(id);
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
    effects: langCompartment.reconfigure(langExtensionForFileType(typeId)),
  });
  tab.state = editorView.state;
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
  activate = true
): TabItem {
  const id = nextTabId++;
  const imageData = { ...createDefaultImageData(), bgMode: defaultImageBg, ...initialData };
  const tab: TabItem = {
    id,
    kind: "image",
    title,
    path,
    encoding: "IMG",
    fileType: "txt",
    dirty: false,
    viewMode: "edit",
    state: createEditorState("", null, "txt"),
    imageData,
  };
  tabs.push(tab);
  if (activate) {
    switchTab(id);
  } else {
    renderTabs();
  }
  return tab;
}

// 未保存关闭确认弹窗
const confirmCloseModal = document.getElementById("confirm-close-modal")!;
const confirmCloseText = document.getElementById("confirm-close-text")!;
let pendingCloseTabId: number | null = null;

function forceCloseTab(id: number) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx === -1) return;
  tabs.splice(idx, 1);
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
    pendingCloseTabId = id;
    confirmCloseText.textContent = `“${tab.title}”有未保存的更改，关闭前是否保存？`;
    confirmCloseModal.classList.remove("hidden");
    return;
  }
  forceCloseTab(id);
}

document.getElementById("btn-confirm-save")!.onclick = async () => {
  const id = pendingCloseTabId;
  confirmCloseModal.classList.add("hidden");
  pendingCloseTabId = null;
  if (id === null) return;
  if (activeTabId !== id) switchTab(id);
  await saveCurrentTab(false);
  const tab = tabs.find((t) => t.id === id);
  if (tab && !tab.dirty) {
    forceCloseTab(id);
  }
};
document.getElementById("btn-confirm-discard")!.onclick = () => {
  const id = pendingCloseTabId;
  confirmCloseModal.classList.add("hidden");
  pendingCloseTabId = null;
  if (id !== null) forceCloseTab(id);
};
const cancelConfirmClose = () => {
  confirmCloseModal.classList.add("hidden");
  pendingCloseTabId = null;
};
document.getElementById("btn-confirm-cancel")!.onclick = cancelConfirmClose;
document.getElementById("btn-confirm-cancel-x")!.onclick = cancelConfirmClose;
confirmCloseModal.onclick = (e) => {
  if (e.target === confirmCloseModal) cancelConfirmClose();
};

function closeOtherTabs() {
  if (activeTabId === null) return;
  for (let i = tabs.length - 1; i >= 0; i--) {
    if (tabs[i].id !== activeTabId && !tabs[i].dirty) {
      tabs.splice(i, 1);
    }
  }
  renderTabs();
  saveSession();
}

async function openFileByPath(p: string, lazyIfImage = false) {
  const existing = tabs.find((t) => t.path === p);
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
  createNewTab(name, p, res.content, res.encoding);
  recordRecentFile(p);
}

async function openFileDialog() {
  const selected = await open({
    multiple: true,
    filters: [
      {
        name: "文本 / Markdown / 图片",
        extensions: [
          "txt", "md", "markdown", "json", "js", "ts", "html", "css", "xml", "yml", "yaml", "ini", "log",
          "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif",
        ],
      },
      { name: "所有文件", extensions: ["*"] },
    ],
  });
  if (!selected) return;
  const paths = Array.isArray(selected) ? selected : [selected];
  for (const p of paths) {
    await openFileByPath(p);
  }
}

async function saveCurrentTab(forceSaveAs = false) {
  const tab = getActiveTab();
  if (!tab || tab.kind === "image") return;
  let targetPath = tab.path;
  if (!targetPath || forceSaveAs) {
    const chosen = await save({
      defaultPath: tab.title,
      filters: buildSaveFilters(tab.fileType),
    });
    if (!chosen) return;
    targetPath = chosen;
  }
  const content = editorView.state.doc.toString();
  await invoke("write_text_file", {
    path: targetPath,
    content,
    encoding: tab.encoding,
  });
  tab.path = targetPath;
  tab.title = targetPath.split(/[\\/]/).pop() || targetPath;
  tab.fileType = detectFileTypeFromName(targetPath);
  tab.dirty = false;
  editorView.dispatch({
    effects: langCompartment.reconfigure(langExtensionForFileType(tab.fileType)),
  });
  renderTabs();
  updateStatusBar();
}

async function saveAllTabs() {
  const current = getActiveTab();
  if (current) current.state = editorView.state;
  for (const tab of tabs) {
    if (!tab.dirty) continue;
    if (tab.path) {
      await invoke("write_text_file", {
        path: tab.path,
        content: tab.state.doc.toString(),
        encoding: tab.encoding,
      });
      tab.dirty = false;
    } else {
      switchTab(tab.id);
      await saveCurrentTab(false);
    }
  }
  renderTabs();
  updateStatusBar();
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

const savedHlColor = localStorage.getItem("stxt_hl_color") as HighlightColor | null;
let activeHighlightColor: HighlightColor =
  savedHlColor && savedHlColor in HIGHLIGHT_COLORS ? savedHlColor : "cyan";

function applyHighlightColorUI(color: HighlightColor) {
  activeHighlightColor = color;
  localStorage.setItem("stxt_hl_color", color);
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
  if (e.ctrlKey && !e.altKey && key === "s") {
    e.preventDefault();
    saveCurrentTab(e.shiftKey);
  } else if (e.ctrlKey && !e.altKey && key === "o") {
    e.preventDefault();
    openFileDialog();
  } else if (e.ctrlKey && !e.altKey && key === "n") {
    e.preventDefault();
    openNewTabTypeMenu(btnNewTab, false);
  } else if (e.ctrlKey && !e.altKey && key === "w") {
    e.preventDefault();
    if (activeTabId !== null) closeTab(activeTabId);
  } else if (e.ctrlKey && e.shiftKey && !e.altKey && key === "h") {
    e.preventDefault();
    highlightSelectionOrLine(editorView, activeHighlightColor);
    persistActiveTabHighlights();
  } else if (e.ctrlKey && e.altKey && key === "h") {
    e.preventDefault();
    unhighlightSelectionOrAtCursor(editorView);
    persistActiveTabHighlights();
  }
});

// ==========================================================================
// 现代四分区设置中心 + 断点续传实时进度更新器
// ==========================================================================

const settingsModal = document.getElementById("settings-modal")!;
const appVersionEl = document.getElementById("app-version")!;
const sysActionStatus = document.getElementById("sys-action-status")!;
const updateStatusEl = document.getElementById("update-status")!;
const updateNotesEl = document.getElementById("update-notes")!;
const updateProgressBox = document.getElementById("update-progress-box")!;
const updateProgressPct = document.getElementById("update-progress-pct")!;
const updateProgressMeta = document.getElementById("update-progress-meta")!;
const updateProgressFill = document.getElementById("update-progress-fill")!;
const updateProgressSource = document.getElementById("update-progress-source")!;
const updateProgressSpeed = document.getElementById("update-progress-speed")!;
const btnDoUpdate = document.getElementById("btn-do-update")!;
const btnPauseUpdate = document.getElementById("btn-pause-update")!;
const btnCancelUpdate = document.getElementById("btn-cancel-update")!;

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
  for (const sw of setHlSwatches) {
    sw.classList.toggle("active", sw.dataset.setHl === activeHighlightColor);
  }
}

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
          editorFontFamily = '"Cascadia Code", "Microsoft YaHei UI", monospace';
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
  localStorage.setItem("stxt_word_wrap", String(wordWrapEnabled));
  syncWordWrapUI();
};
setAutosave.onchange = () => {
  autoSaveEnabled = setAutosave.checked;
  localStorage.setItem("stxt_autosave", String(autoSaveEnabled));
  syncAutoSaveUI();
};
setAutosaveDelay.onchange = () => {
  autoSaveDelayMs = Number(setAutosaveDelay.value) || 800;
  localStorage.setItem("stxt_autosave_delay", String(autoSaveDelayMs));
};
setDefaultEncoding.onchange = () => {
  defaultNewEncoding = setDefaultEncoding.value;
  localStorage.setItem("stxt_default_encoding", defaultNewEncoding);
};
setImageBg.onchange = () => {
  defaultImageBg = setImageBg.value as "checker" | "dark" | "light";
  localStorage.setItem("stxt_image_bg", defaultImageBg);
  const tab = getActiveTab();
  if (tab?.kind === "image" && tab.imageData) {
    tab.imageData.bgMode = defaultImageBg;
    imageViewer.render();
  }
};
setUpdateRoute.onchange = () => {
  updateRouteMode = setUpdateRoute.value;
  localStorage.setItem("stxt_update_route", updateRouteMode);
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

let pendingDownloadUrl = "";
let pendingExpectedSize = 0;
let isUpdating = false;

interface UpdateProgressPayload {
  downloaded: number;
  total: number;
  percent: number;
  speed_bps: number;
  source: string;
  resumed: boolean;
  state: string;
}

function renderUpdateProgress(p: UpdateProgressPayload) {
  updateProgressBox.classList.remove("hidden");
  const pct = Math.max(0, Math.min(100, p.percent));
  updateProgressPct.textContent = `${pct.toFixed(1)}%`;
  updateProgressFill.style.width = `${pct.toFixed(1)}%`;

  const dlStr = formatFileSize(p.downloaded);
  const totalStr = p.total > 0 ? formatFileSize(p.total) : "计算中";
  const resumeTag = p.resumed ? " · 已断点续传" : "";
  updateProgressMeta.textContent = `${dlStr} / ${totalStr}${resumeTag}`;
  updateProgressSource.textContent = `线路：${p.source || "自动"}`;
  updateProgressSpeed.textContent =
    p.state === "downloading" ? `${formatFileSize(p.speed_bps)}/s` : p.state === "paused" ? "已暂停" : "";

  if (p.state === "downloading") {
    isUpdating = true;
    btnDoUpdate.classList.add("hidden");
    btnPauseUpdate.classList.remove("hidden");
    btnCancelUpdate.classList.remove("hidden");
    updateStatusEl.textContent = p.resumed
      ? "正在从断点续传新版本..."
      : "正在下载新版本安装包...";
  } else if (p.state === "paused") {
    isUpdating = false;
    btnDoUpdate.textContent = "继续下载（断点续传）";
    btnDoUpdate.classList.remove("hidden");
    btnPauseUpdate.classList.add("hidden");
    btnCancelUpdate.classList.remove("hidden");
    updateStatusEl.textContent = `下载已暂停，已保存 ${dlStr}，下次可从断点继续`;
  } else if (p.state === "canceled") {
    isUpdating = false;
    updateProgressBox.classList.add("hidden");
    btnDoUpdate.textContent = "开始下载并更新";
    btnDoUpdate.classList.toggle("hidden", !pendingDownloadUrl);
    btnPauseUpdate.classList.add("hidden");
    btnCancelUpdate.classList.add("hidden");
    updateStatusEl.textContent = "已取消下载并清理临时文件";
  } else if (p.state === "installing") {
    isUpdating = false;
    btnPauseUpdate.classList.add("hidden");
    btnCancelUpdate.classList.add("hidden");
    updateStatusEl.textContent = "下载完成，正在校验并重启替换安装...";
  }
}

void listen<UpdateProgressPayload>("update-progress", (event) => {
  renderUpdateProgress(event.payload);
}).catch(() => {
  // 非 Tauri 环境忽略
});

document.getElementById("btn-settings")!.onclick = async () => {
  syncSettingsPanelValues();
  sysActionStatus.textContent = "";
  settingsModal.classList.remove("hidden");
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

document.getElementById("btn-check-update")!.onclick = async () => {
  updateStatusEl.textContent = "正在检查 GitHub Releases 更新...";
  updateNotesEl.classList.add("hidden");
  if (!isUpdating) {
    btnDoUpdate.classList.add("hidden");
  }
  try {
    const info = await invoke<{
      has_update: boolean;
      current_version: string;
      latest_version: string;
      download_url: string;
      file_size: number;
      release_notes: string;
    }>("check_update");
    if (info.has_update) {
      pendingDownloadUrl = info.download_url;
      pendingExpectedSize = info.file_size || 0;
      const sizeText = pendingExpectedSize > 0 ? `，大小 ${formatFileSize(pendingExpectedSize)}` : "";
      updateStatusEl.textContent = `发现新版本 v${info.latest_version}（当前 v${info.current_version}${sizeText}）`;
      if (info.release_notes) {
        updateNotesEl.textContent = info.release_notes;
        updateNotesEl.classList.remove("hidden");
      }
      // 检测本地是否已有上次暂停/中断的断点文件
      let existing = 0;
      try {
        existing = await invoke<number>("get_pending_update_progress", {
          downloadUrl: pendingDownloadUrl,
        });
      } catch {
        existing = 0;
      }
      if (existing > 0 && pendingExpectedSize > 0 && existing < pendingExpectedSize) {
        const pct = (existing / pendingExpectedSize) * 100;
        renderUpdateProgress({
          downloaded: existing,
          total: pendingExpectedSize,
          percent: pct,
          speed_bps: 0,
          source: "本地断点",
          resumed: true,
          state: "paused",
        });
      } else {
        btnDoUpdate.textContent = "开始下载并更新";
        btnDoUpdate.classList.remove("hidden");
      }
    } else {
      updateStatusEl.textContent = `当前已是最新版本 v${info.current_version}`;
    }
  } catch (e) {
    updateStatusEl.textContent = `检查更新失败: ${e}`;
  }
};

btnDoUpdate.onclick = async () => {
  if (!pendingDownloadUrl || isUpdating) return;
  isUpdating = true;
  btnDoUpdate.classList.add("hidden");
  btnPauseUpdate.classList.remove("hidden");
  btnCancelUpdate.classList.remove("hidden");
  updateProgressBox.classList.remove("hidden");
  updateStatusEl.textContent = "正在连接下载线路（支持断点续传）...";
  try {
    await invoke("install_update", {
      downloadUrl: pendingDownloadUrl,
      expectedSize: pendingExpectedSize,
      routeMode: updateRouteMode,
    });
  } catch (e) {
    isUpdating = false;
    btnDoUpdate.textContent = "重试继续下载（断点续传）";
    btnDoUpdate.classList.remove("hidden");
    btnPauseUpdate.classList.add("hidden");
    btnCancelUpdate.classList.remove("hidden");
    updateStatusEl.textContent = `更新失败: ${e}`;
  }
};

btnPauseUpdate.onclick = async () => {
  try {
    await invoke("pause_update");
  } catch {
    // ignore
  }
};

btnCancelUpdate.onclick = async () => {
  try {
    await invoke("cancel_update");
    renderUpdateProgress({
      downloaded: 0,
      total: pendingExpectedSize,
      percent: 0,
      speed_bps: 0,
      source: "",
      resumed: false,
      state: "canceled",
    });
  } catch {
    // ignore
  }
};

try {
  const appWindow = getCurrentWindow();
  document.getElementById("win-min")!.onclick = () => appWindow.minimize();
  document.getElementById("win-max")!.onclick = () => appWindow.toggleMaximize();
  document.getElementById("win-close")!.onclick = () => {
    saveSession();
    appWindow.close();
  };
} catch {
  // 纯浏览器预览环境忽略原生窗口控制
}

function saveSession() {
  const files = tabs.map((t) => t.path).filter((p): p is string => Boolean(p));
  const activeTab = tabs.find((t) => t.id === activeTabId);
  localStorage.setItem(
    "stxt_session",
    JSON.stringify({
      files,
      activePath: activeTab?.path ?? null,
    })
  );
}

window.addEventListener("beforeunload", saveSession);

async function initStartup() {
  renderRecentMenu();
  void refreshCustomFonts();
  try {
    await listen<string[]>("single-instance-files", async (event) => {
      for (const p of event.payload) {
        try {
          await openFileByPath(p);
        } catch (e) {
          console.error("单实例打开文件失败:", p, e);
        }
      }
      saveSession();
    });
    // Tauri v2 原生文件拖放支持
    await getCurrentWindow().onDragDropEvent(async (event) => {
      if (event.payload.type === "enter" || event.payload.type === "over") {
        dropOverlay.classList.remove("hidden");
      } else if (event.payload.type === "leave") {
        dropOverlay.classList.add("hidden");
      } else if (event.payload.type === "drop") {
        dropOverlay.classList.add("hidden");
        for (const p of event.payload.paths) {
          try {
            await openFileByPath(p);
          } catch (e) {
            console.error("拖放打开文件失败:", p, e);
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
            const isLazy = p !== restoredActivePath;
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
      }
    }
  } catch (e) {
    console.error("获取启动参数失败:", e);
  }

  // 若无新 CLI 文件，则恢复上次激活的标签页
  if (!hasCliFiles && restoredActivePath) {
    const target = tabs.find((t) => t.path === restoredActivePath);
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

let autoSaveEnabled = localStorage.getItem("stxt_autosave") === "true";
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
  localStorage.setItem("stxt_autosave", String(autoSaveEnabled));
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
bindMenuAction("menu-file-save", () => saveCurrentTab(false));
bindMenuAction("menu-file-save-as", () => saveCurrentTab(true));
bindMenuAction("menu-file-save-all", () => saveAllTabs());
bindMenuAction("menu-file-autosave", () => toggleAutoSave());
bindMenuAction("menu-file-close", () => {
  if (activeTabId !== null) closeTab(activeTabId);
});
bindMenuAction("menu-file-close-others", () => closeOtherTabs());
bindMenuAction("menu-file-exit", () => {
  saveSession();
  try {
    getCurrentWindow().close();
  } catch {
    window.close();
  }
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
  if (!tab || tab.kind === "image") return;
  closeMenubar();
  closeNewTabTypeMenu();
  hlPaletteMenu.classList.add("hidden");
  encodingMenu.classList.add("hidden");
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

// 状态栏编码切换菜单（重读 / 转换保存编码）
const encodingMenu = document.getElementById("encoding-menu")!;
statusEncoding.onclick = (e) => {
  e.stopPropagation();
  const tab = getActiveTab();
  if (!tab || tab.kind === "image") return;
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
    if (!tab || tab.kind !== "text" || !tab.path) return;
    try {
      const res = await invoke<FileReadResult>("read_text_file_with_encoding", {
        path: tab.path,
        encoding: enc,
      });
      tab.encoding = res.encoding;
      tab.dirty = false;
      tab.state = createEditorState(res.content, tab.path, tab.fileType);
      editorView.setState(tab.state);
      renderTabs();
      updateStatusBar();
      if (tab.viewMode !== "edit") updatePreview();
    } catch (err) {
      console.error("按指定编码重读失败:", err);
    }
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

// 浏览器端拖放打开文件/图片（兼容纯 Web 预览与浏览器拖入）
const dropOverlay = document.getElementById("drop-overlay")!;
let dragCounter = 0;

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
    if (isImageFile(file.name)) {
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

// 扩展菜单与看图模式快捷键
window.addEventListener("keydown", (e) => {
  const key = e.key.toLowerCase();
  if (e.key === "Escape") {
    if (imageLightbox.isOpen()) {
      imageLightbox.close();
      return;
    }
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

  // 看图模式专属快捷键
  const activeTab = getActiveTab();
  if (activeTab?.kind === "image" && !e.ctrlKey && !e.altKey) {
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

let autoSaveTimer: number | null = null;
function scheduleAutoSave() {
  if (!autoSaveEnabled) return;
  const tab = getActiveTab();
  if (!tab || tab.kind !== "text" || !tab.path) return;
  if (autoSaveTimer) window.clearTimeout(autoSaveTimer);
  autoSaveTimer = window.setTimeout(() => {
    const current = getActiveTab();
    if (autoSaveEnabled && current?.kind === "text" && current.path && current.dirty) {
      saveCurrentTab(false);
    }
  }, autoSaveDelayMs);
}

initStartup();
