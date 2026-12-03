import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, undo, redo } from "@codemirror/commands";
import { searchKeymap, openSearchPanel } from "@codemirror/search";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { javascript } from "@codemirror/lang-javascript";
import { oneDark } from "@codemirror/theme-one-dark";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { marked } from "marked";

interface FileReadResult {
  content: string;
  encoding: string;
}

interface TabItem {
  id: number;
  title: string;
  path: string | null;
  encoding: string;
  dirty: boolean;
  state: EditorState;
}

const themeCompartment = new Compartment();
const langCompartment = new Compartment();

let nextTabId = 1;
const tabs: TabItem[] = [];
let activeTabId: number | null = null;
let isDark = localStorage.getItem("stxt_theme") !== "light";
if (isDark) {
  document.documentElement.setAttribute("data-theme", "dark");
}
let showPreview = false;

const tabsContainer = document.getElementById("tabs-container")!;
const editorPane = document.getElementById("editor-pane")!;
const previewPane = document.getElementById("preview-pane")!;
const statusPath = document.getElementById("status-path")!;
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

function createEditorState(content: string, path: string | null): EditorState {
  return EditorState.create({
    doc: content,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
      langCompartment.of(langExtensionForPath(path)),
      themeCompartment.of(isDark ? oneDark : []),
      EditorView.updateListener.of((update) => {
        const tab = getActiveTab();
        if (!tab) return;
        if (update.docChanged) {
          tab.dirty = true;
          tab.state = update.state;
          renderTabs();
          if (showPreview) updatePreview();
        } else if (update.selectionSet) {
          tab.state = update.state;
        }
        updateStatusBar();
      }),
    ],
  });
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
    effects: themeCompartment.reconfigure(isDark ? oneDark : []),
  });
  renderTabs();
  updateStatusBar();
  if (showPreview) updatePreview();
  editorView.focus();
}

function createNewTab(title = "未命名", path: string | null = null, content = "", encoding = "UTF-8") {
  const id = nextTabId++;
  const state = createEditorState(content, path);
  tabs.push({ id, title, path, encoding, dirty: false, state });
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

// 绑定按钮事件
document.getElementById("btn-new-tab")!.onclick = () => createNewTab();
document.getElementById("btn-open")!.onclick = () => openFileDialog();
document.getElementById("btn-save")!.onclick = () => saveCurrentTab(false);
document.getElementById("btn-save-as")!.onclick = () => saveCurrentTab(true);
document.getElementById("btn-undo")!.onclick = () => {
  undo(editorView);
  editorView.focus();
};
document.getElementById("btn-redo")!.onclick = () => {
  redo(editorView);
  editorView.focus();
};
document.getElementById("btn-find")!.onclick = () => {
  openSearchPanel(editorView);
};
btnPreview.onclick = () => {
  showPreview = !showPreview;
  previewPane.classList.toggle("hidden", !showPreview);
  btnPreview.classList.toggle("active", showPreview);
  if (showPreview) updatePreview();
};
document.getElementById("btn-theme")!.onclick = () => {
  isDark = !isDark;
  localStorage.setItem("stxt_theme", isDark ? "dark" : "light");
  document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
  editorView.dispatch({
    effects: themeCompartment.reconfigure(isDark ? oneDark : []),
  });
};

// 全局快捷键
window.addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.key.toLowerCase() === "s") {
    e.preventDefault();
    saveCurrentTab(e.shiftKey);
  } else if (e.ctrlKey && e.key.toLowerCase() === "o") {
    e.preventDefault();
    openFileDialog();
  } else if (e.ctrlKey && e.key.toLowerCase() === "n") {
    e.preventDefault();
    createNewTab();
  } else if (e.ctrlKey && e.key.toLowerCase() === "w") {
    e.preventDefault();
    if (activeTabId !== null) closeTab(activeTabId);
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

const appWindow = getCurrentWindow();
document.getElementById("win-min")!.onclick = () => appWindow.minimize();
document.getElementById("win-max")!.onclick = () => appWindow.toggleMaximize();
document.getElementById("win-close")!.onclick = () => appWindow.close();

async function initStartup() {
  try {
    const cliFiles = await invoke<string[]>("get_cli_files");
    for (const p of cliFiles) {
      try {
        await openFileByPath(p);
      } catch (e) {
        console.error("打开启动文件失败:", p, e);
      }
    }
  } catch (e) {
    console.error("获取启动参数失败:", e);
  }
  if (tabs.length === 0) {
    createNewTab();
  }
}

initStartup();
