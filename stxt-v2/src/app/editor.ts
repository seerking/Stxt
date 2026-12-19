// 编辑器核心：EditorState 创建、草稿/高亮持久化调度。
import { cachedLangExtension, detectFileTypeFromName } from "../fileTypes";
import type { FileTypeId } from "../fileTypes";
import { hasHighlights, highlightField, loadSavedHighlights, saveHighlightsForPath, setHighlightsEffect } from "../highlighter";
import { scheduleDraftSave, schedulePortableStoreSync } from "../persistence";
import { inspectLargeFile, isLargeFile, largeFilePolicy } from "../largeFile";
import type { LargeFileInfo } from "../largeFile";
import type { AppContext } from "./context";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { searchKeymap } from "@codemirror/search";
import { EditorState } from "@codemirror/state";
import { editorThemeExtension } from "./editorTheme";
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";

export function registerEditor(ctx: AppContext): void {
  function isMarkdownFile(path: string | null, title?: string): boolean {
    return detectFileTypeFromName(path || title) === "md";
  }

  function scheduleHighlightPersist(tabId: number, path: string | null, state: EditorState) {
    if (!path || !hasHighlights(state)) return;
    const prev = ctx.highlightSaveTimers.get(tabId);
    if (prev !== undefined) window.clearTimeout(prev);
    const timer = window.setTimeout(() => {
      ctx.highlightSaveTimers.delete(tabId);
      const tab = ctx.tabs.find((t) => t.id === tabId);
      if (tab && tab.kind === "text" && tab.path) {
        saveHighlightsForPath(tab.path, tab.id === ctx.activeTabId ? ctx.editorView.state : tab.state);
        schedulePortableStoreSync();
      }
    }, 500);
    ctx.highlightSaveTimers.set(tabId, timer);
  }

  function scheduleTabDraft(tabId: number) {
    // 大文件不做草稿全文持久化（避免每 2.5s 全文序列化落盘）；
    // 未保存修改仍由 dirty 标记 + 关闭确认保护，不静默丢数据。
    const gateTab = ctx.tabs.find((t) => t.id === tabId);
    if (gateTab && !largeFilePolicy(gateTab.largeFile?.level ?? "normal").draftPersist) return;
    scheduleDraftSave(tabId, () => {
      const tab = ctx.tabs.find((t) => t.id === tabId);
      if (!tab || tab.kind !== "text" || !tab.dirty) return null;
      const state = tab.id === ctx.activeTabId ? ctx.editorView.state : tab.state;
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

  function createEditorState(
    content: string,
    path: string | null,
    fileType: FileTypeId = detectFileTypeFromName(path),
    largeFile: LargeFileInfo = inspectLargeFile(content)
  ): EditorState {
    const policy = largeFilePolicy(largeFile.level);
    const baseState = EditorState.create({
      doc: content,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        highlightField,
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        ctx.langCompartment.of(policy.syntaxHighlight ? cachedLangExtension(fileType) : []),
        ctx.wrapCompartment.of(policy.wordWrap && ctx.wordWrapEnabled ? EditorView.lineWrapping : []),
        ctx.themeCompartment.of(editorThemeExtension(ctx.isDark)),
        EditorView.updateListener.of((update) => {
          const tab = ctx.getActiveTab();
          if (!tab || tab.kind !== "text") return;
          if (update.docChanged) {
            const wasDirty = tab.dirty;
            tab.dirty = true;
            tab.state = update.state;
            if (!wasDirty) {
              ctx.renderTabs();
            }
            if (
              tab.viewMode !== "edit" &&
              largeFilePolicy(tab.largeFile?.level ?? "normal").preview === "auto"
            ) {
              if (ctx.markdownPreview) {
                ctx.markdownPreview.scheduleUpdate();
              } else {
                ctx.updatePreview(true);
              }
            }
            ctx.scheduleAutoSave(tab.id);
            ctx.scheduleTabDraft(tab.id);
            if (largeFilePolicy(tab.largeFile?.level ?? "normal").highlightPersist) {
              ctx.scheduleHighlightPersist(tab.id, tab.path, update.state);
            }
          } else if (update.selectionSet || update.transactions.some((tr) => tr.effects.length > 0)) {
            tab.state = update.state;
          }
          ctx.updateStatusBar();
        }),
      ],
    });

    const saved = isLargeFile(largeFile) ? [] : loadSavedHighlights(path, baseState.doc.length);
    if (saved.length > 0) {
      return baseState.update({ effects: setHighlightsEffect.of(saved) }).state;
    }
    return baseState;
  }

  function ensureEditableModeForAction() {
    // 阅读模式中触发编辑类动作：先退出沉浸态再切双栏
    if (ctx.readingModeActive) {
      void ctx.exitReadingMode();
    }
    const tab = ctx.getActiveTab();
    if (tab && tab.viewMode === "md-read") {
      ctx.applyViewMode("md-split", true);
    }
  }

  // 空状态引导：未命名且内容为空的文本标签显示居中卡片（打开/新建/最近/快捷键）。
  // 卡片仅占中心区域、不遮挡编辑；点击卡片空白处聚焦编辑器，输入即自动隐藏
  // （docChanged -> updateStatusBar -> syncEmptyState）。
  let emptyRecentSignature = "";
  function syncEmptyState() {
    const el = document.getElementById("editor-empty-state");
    if (!el) return;
    const tab = ctx.getActiveTab();
    const show =
      !!tab &&
      tab.kind === "text" &&
      !tab.path &&
      !tab.remote &&
      tab.viewMode !== "md-read" &&
      ctx.editorView.state.doc.length === 0;
    el.classList.toggle("hidden", !show);
    if (!show) return;
    const recent = ctx.getRecentFiles().slice(0, 5);
    const signature = recent.join("\n");
    if (signature === emptyRecentSignature) return;
    emptyRecentSignature = signature;
    const list = document.getElementById("empty-recent-list");
    if (!list) return;
    list.innerHTML = "";
    if (recent.length === 0) return;
    const label = document.createElement("div");
    label.className = "empty-recent-label";
    label.textContent = "最近打开";
    list.appendChild(label);
    for (const path of recent) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "empty-recent-item";
      btn.title = path;
      const name = document.createElement("span");
      name.className = "empty-recent-name";
      name.textContent = path.split(/[\\/]/).pop() || path;
      const dir = document.createElement("span");
      dir.className = "empty-recent-path";
      dir.textContent = path;
      btn.append(name, dir);
      btn.onclick = (e) => {
        e.stopPropagation();
        void ctx.openFileByPath(path).catch(() => {});
      };
      list.appendChild(btn);
    }
  }

  ctx.syncEmptyState = syncEmptyState;
  ctx.isMarkdownFile = isMarkdownFile;
  ctx.scheduleHighlightPersist = scheduleHighlightPersist;
  ctx.scheduleTabDraft = scheduleTabDraft;
  ctx.createEditorState = createEditorState;
  ctx.ensureEditableModeForAction = ensureEditableModeForAction;
}

export function initEditorView(ctx: AppContext): void {
  ctx.editorView = new EditorView({
    state: ctx.createEditorState("", null, "txt"),
    parent: ctx.editorPane,
  });
}

export function initEmptyState(ctx: AppContext): void {
  const el = document.getElementById("editor-empty-state");
  if (!el) return;
  el.addEventListener("click", () => ctx.editorView.focus());
  document.getElementById("btn-empty-open")!.onclick = (e) => {
    e.stopPropagation();
    void ctx.openFileDialog();
  };
  document.getElementById("btn-empty-new")!.onclick = (e) => {
    e.stopPropagation();
    ctx.createNewTabByType("md");
    ctx.editorView.focus();
  };
  ctx.syncEmptyState();
}
