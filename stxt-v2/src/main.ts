import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, undo, redo, selectAll } from "@codemirror/commands";
import { searchKeymap, openSearchPanel, findNext, findPrevious } from "@codemirror/search";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { javascript } from "@codemirror/lang-javascript";
import { oneDark } from "@codemirror/theme-one-dark";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { marked } from "marked";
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

interface FileReadResult {
  content: string;
  encoding: string;
}

type ViewMode = "edit" | "md-read" | "md-split";

interface TabItem {
  id: number;
  title: string;
  path: string | null;
  encoding: string;
  dirty: boolean;
  viewMode: ViewMode;
  state: EditorState;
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
let themeStyle = localStorage.getItem("stxt_style") || "fluent";
document.documentElement.setAttribute("data-style", themeStyle);
let wordWrapEnabled = localStorage.getItem("stxt_word_wrap") === "true";

const tabsContainer = document.getElementById("tabs-container")!;
const editorPane = document.getElementById("editor-pane")!;
const previewPane = document.getElementById("preview-pane")!;
const statusPath = document.getElementById("status-path")!;
const statusMode = document.getElementById("status-mode")!;
const statusCursor = document.getElementById("status-cursor")!;
const statusEncoding = document.getElementById("status-encoding")!;
const statusLines = document.getElementById("status-lines")!;
const btnPreview = document.getElementById("btn-preview")!;
const fontFamilySelect = document.getElementById("font-family") as HTMLSelectElement;
const fontSizeLabel = document.getElementById("font-size-label")!;

let editorFontSize = Number(localStorage.getItem("stxt_font_size") || "14");
let editorFontFamily = localStorage.getItem("stxt_font_family") || fontFamilySelect.value;

function applyFontSettings() {
  editorFontSize = Math.max(10, Math.min(28, editorFontSize));
  document.documentElement.style.setProperty("--editor-size", `${editorFontSize}px`);
  document.documentElement.style.setProperty("--editor-font", editorFontFamily);
  fontSizeLabel.textContent = `${editorFontSize}px`;
  fontFamilySelect.value = editorFontFamily;
  localStorage.setItem("stxt_font_size", String(editorFontSize));
  localStorage.setItem("stxt_font_family", editorFontFamily);
}

fontFamilySelect.onchange = () => {
  editorFontFamily = fontFamilySelect.value;
  applyFontSettings();
};
document.getElementById("btn-font-dec")!.onclick = () => {
  editorFontSize -= 1;
  applyFontSettings();
};
document.getElementById("btn-font-inc")!.onclick = () => {
  editorFontSize += 1;
  applyFontSettings();
};
applyFontSettings();

function langExtensionForPath(path: string | null) {
  if (!path) return [];
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "md":
    case "markdown":
      return markdown();
    case "json":
    case "jsonl":
      return json();
    case "html":
    case "htm":
      return html();
    case "css":
      return css();
    case "js":
    case "ts":
    case "jsx":
    case "tsx":
      return javascript({ typescript: ext.startsWith("t") });
    default:
      return [];
  }
}

function isMarkdownFile(path: string | null, title?: string): boolean {
  const name = (path || title || "").toLowerCase();
  return name.endsWith(".md") || name.endsWith(".markdown");
}

function createEditorState(content: string, path: string | null): EditorState {
  const baseState = EditorState.create({
    doc: content,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      highlightField,
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
      langCompartment.of(langExtensionForPath(path)),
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
  state: createEditorState("", null),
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
    title.textContent = tab.title;
    el.appendChild(title);

    const closeBtn = document.createElement("button");
    closeBtn.className = "tab-close";
    closeBtn.textContent = "×";
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    };
    el.appendChild(closeBtn);

    tabsContainer.appendChild(el);
  }
}

function updateStatusBar() {
  const tab = getActiveTab();
  if (!tab) return;
  statusPath.textContent = tab.path ?? "未命名";
  statusEncoding.textContent = tab.encoding;

  const state = editorView.state;
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  statusCursor.textContent = `行 ${line.number}, 列 ${pos - line.from + 1}`;
  statusLines.textContent = `共 ${state.doc.lines} 行`;
}

function updatePreview() {
  const text = editorView.state.doc.toString();
  previewPane.innerHTML = marked.parse(text) as string;
}

function applyViewMode(mode: ViewMode, focusEditor = false) {
  const tab = getActiveTab();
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
  syncViewMenuChecks(mode);
  if (focusEditor && showEditor) {
    editorView.focus();
  }
}

function toggleSplitView() {
  const tab = getActiveTab();
  if (!tab) return;
  if (tab.viewMode === "md-read") {
    applyViewMode("md-split", true);
  } else if (tab.viewMode === "md-split") {
    applyViewMode(isMarkdownFile(tab.path, tab.title) ? "md-read" : "edit", !isMarkdownFile(tab.path, tab.title));
  } else {
    applyViewMode("md-split", true);
  }
}

function switchTab(id: number) {
  const current = getActiveTab();
  if (current) {
    current.state = editorView.state;
  }
  const target = tabs.find((t) => t.id === id);
  if (!target) return;
  activeTabId = id;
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

function createNewTab(title = "未命名", path: string | null = null, content = "", encoding = "UTF-8") {
  const id = nextTabId++;
  const state = createEditorState(content, path);
  const viewMode: ViewMode = isMarkdownFile(path, title) ? "md-read" : "edit";
  tabs.push({ id, title, path, encoding, dirty: false, viewMode, state });
  switchTab(id);
}

function closeTab(id: number) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx === -1) return;
  tabs.splice(idx, 1);
  if (tabs.length === 0) {
    createNewTab();
    return;
  }
  if (activeTabId === id) {
    const next = tabs[Math.min(idx, tabs.length - 1)];
    switchTab(next.id);
  } else {
    renderTabs();
  }
}

function closeOtherTabs() {
  if (activeTabId === null) return;
  for (let i = tabs.length - 1; i >= 0; i--) {
    if (tabs[i].id !== activeTabId) {
      tabs.splice(i, 1);
    }
  }
  renderTabs();
  saveSession();
}

async function openFileByPath(p: string) {
  const existing = tabs.find((t) => t.path === p);
  if (existing) {
    switchTab(existing.id);
    return;
  }
  const res = await invoke<FileReadResult>("read_text_file", { path: p });
  const name = p.split(/[\\/]/).pop() || p;
  createNewTab(name, p, res.content, res.encoding);
}

async function openFileDialog() {
  const selected = await open({ multiple: true });
  if (!selected) return;
  const paths = Array.isArray(selected) ? selected : [selected];
  for (const p of paths) {
    await openFileByPath(p);
  }
}

async function saveCurrentTab(forceSaveAs = false) {
  const tab = getActiveTab();
  if (!tab) return;
  let targetPath = tab.path;
  if (!targetPath || forceSaveAs) {
    const chosen = await save({ defaultPath: tab.title });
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
  tab.dirty = false;
  editorView.dispatch({
    effects: langCompartment.reconfigure(langExtensionForPath(targetPath)),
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

// 绑定按钮事件
document.getElementById("btn-new-tab")!.onclick = () => createNewTab();
document.getElementById("btn-toolbar-new")!.onclick = () => createNewTab();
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

const themeStyleSelect = document.getElementById("theme-style") as HTMLSelectElement;
themeStyleSelect.value = themeStyle;
themeStyleSelect.onchange = () => {
  themeStyle = themeStyleSelect.value;
  localStorage.setItem("stxt_style", themeStyle);
  document.documentElement.setAttribute("data-style", themeStyle);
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
    createNewTab();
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

// 设置与更新弹窗
const settingsModal = document.getElementById("settings-modal")!;
const appVersionEl = document.getElementById("app-version")!;
const updateStatusEl = document.getElementById("update-status")!;
const btnDoUpdate = document.getElementById("btn-do-update")!;
let pendingDownloadUrl = "";

document.getElementById("btn-settings")!.onclick = async () => {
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
    updateStatusEl.textContent = msg;
  } catch (e) {
    updateStatusEl.textContent = `注册失败: ${e}`;
  }
};

document.getElementById("btn-check-update")!.onclick = async () => {
  updateStatusEl.textContent = "正在检查 GitHub Releases 更新...";
  btnDoUpdate.classList.add("hidden");
  try {
    const info = await invoke<{
      has_update: boolean;
      current_version: string;
      latest_version: string;
      download_url: string;
    }>("check_update");
    if (info.has_update) {
      pendingDownloadUrl = info.download_url;
      updateStatusEl.textContent = `发现新版本 v${info.latest_version}（当前 v${info.current_version}）`;
      btnDoUpdate.classList.remove("hidden");
    } else {
      updateStatusEl.textContent = `当前已是最新版本 v${info.current_version}`;
    }
  } catch (e) {
    updateStatusEl.textContent = `检查更新失败: ${e}`;
  }
};

btnDoUpdate.onclick = async () => {
  if (!pendingDownloadUrl) return;
  updateStatusEl.textContent = "正在下载新版本并准备重启...";
  try {
    await invoke("install_update", { downloadUrl: pendingDownloadUrl });
  } catch (e) {
    updateStatusEl.textContent = `更新失败: ${e}`;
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
  } catch {
    // 非 Tauri 环境跳过事件监听
  }

  // 1. 恢复上次会话打开的文件
  let restoredActivePath: string | null = null;
  try {
    const raw = localStorage.getItem("stxt_session");
    if (raw) {
      const session = JSON.parse(raw) as { files?: string[]; activePath?: string | null };
      restoredActivePath = session.activePath ?? null;
      for (const p of session.files ?? []) {
        try {
          await openFileByPath(p);
        } catch (e) {
          console.warn("恢复上次文件失败（可能已被移动或删除）:", p, e);
        }
      }
    }
  } catch (e) {
    console.error("读取会话失败:", e);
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
    createNewTab();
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
bindMenuAction("menu-file-new", () => createNewTab());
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
bindMenuAction("menu-view-wrap", () => {
  wordWrapEnabled = !wordWrapEnabled;
  localStorage.setItem("stxt_word_wrap", String(wordWrapEnabled));
  syncWordWrapUI();
});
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

// 扩展菜单快捷键（Alt+F/E/S/V、Ctrl+G、Ctrl+=/Ctrl+-/Ctrl+0、Esc）
window.addEventListener("keydown", (e) => {
  const key = e.key.toLowerCase();
  if (e.key === "Escape") {
    closeMenubar();
    hlPaletteMenu.classList.add("hidden");
    gotoModal.classList.add("hidden");
  } else if (e.altKey && !e.ctrlKey && !e.shiftKey) {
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
  if (!tab || !tab.path) return;
  if (autoSaveTimer) window.clearTimeout(autoSaveTimer);
  autoSaveTimer = window.setTimeout(() => {
    const current = getActiveTab();
    if (autoSaveEnabled && current?.path && current.dirty) {
      saveCurrentTab(false);
    }
  }, 800);
}

initStartup();
