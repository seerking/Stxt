// 菜单：新建标签类型浮层、顶部菜单栏、菜单动作、跳转行弹窗。
import { isFileTypeId } from "../fileTypes";
import { clearAllHighlights, highlightSelectionOrLine, unhighlightSelectionOrAtCursor } from "../highlighter";
import { persistSetting } from "../settings";
import { largeFilePolicy } from "../largeFile";
import type { AppContext } from "./context";
import { queryAutoSaveButtonDom, queryGotoDom, queryMenuChecksDom, queryMenubarDom, queryNewTabMenuDom } from "./dom";
import type { ViewMode } from "./types";
import { redo, selectAll, undo } from "@codemirror/commands";
import { findNext, findPrevious, openSearchPanel } from "@codemirror/search";
import { EditorView } from "@codemirror/view";

export function registerMenus(ctx: AppContext): void {
  function isNewTabTypeMenuOpen(): boolean {
    return !ctx.newTabTypeMenu.classList.contains("hidden");
  }

  function syncNewTabMenuHighlight() {
    ctx.newTabTypeItems.forEach((btn, idx) => {
      btn.classList.toggle("kbd-active", idx === ctx.newTabMenuActiveIdx);
    });
  }

  function closeNewTabTypeMenu() {
    ctx.newTabTypeMenu.classList.add("hidden");
    ctx.newTabMenuAnchor = null;
  }

  function openNewTabTypeMenu(anchorEl: HTMLElement = ctx.btnNewTab, allowToggle = false) {
    if (allowToggle && ctx.isNewTabTypeMenuOpen() && ctx.newTabMenuAnchor === anchorEl) {
      ctx.closeNewTabTypeMenu();
      return;
    }
    ctx.closeMenubar();
    ctx.hlPaletteMenu.classList.add("hidden");
    ctx.encodingMenu.classList.add("hidden");
    ctx.filetypeMenu.classList.add("hidden");

    ctx.newTabMenuAnchor = anchorEl;
    ctx.newTabMenuActiveIdx = 0;
    ctx.syncNewTabMenuHighlight();

    ctx.newTabTypeMenu.classList.remove("hidden");
    const rect = anchorEl.getBoundingClientRect();
    const menuWidth = ctx.newTabTypeMenu.offsetWidth || 224;
    const menuHeight = ctx.newTabTypeMenu.offsetHeight || 260;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8));
    const top = Math.min(rect.bottom + 5, window.innerHeight - menuHeight - 8);
    ctx.newTabTypeMenu.style.left = `${left}px`;
    ctx.newTabTypeMenu.style.top = `${Math.max(8, top)}px`;
  }

  function closeMenubar() {
    ctx.openMenuName = null;
    for (const item of ctx.menubarItems) {
      item.classList.remove("open");
      item.querySelector(".menubar-dropdown")?.classList.add("hidden");
    }
  }

  function openMenubarByName(name: string) {
    ctx.hlPaletteMenu.classList.add("hidden");
    ctx.closeNewTabTypeMenu();
    ctx.filetypeMenu.classList.add("hidden");
    ctx.encodingMenu.classList.add("hidden");
    ctx.openMenuName = name;
    for (const item of ctx.menubarItems) {
      const isTarget = item.dataset.menu === name;
      item.classList.toggle("open", isTarget);
      item.querySelector(".menubar-dropdown")?.classList.toggle("hidden", !isTarget);
    }
  }

  function bindMenuAction(id: string, action: () => void | Promise<void>) {
    document.getElementById(id)!.onclick = (e) => {
      e.stopPropagation();
      ctx.closeMenubar();
      void action();
    };
  }

  function syncViewMenuChecks(mode: ViewMode) {
    ctx.checkViewRead.textContent = mode === "md-read" ? "✓" : "";
    ctx.checkViewSplit.textContent = mode === "md-split" ? "✓" : "";
    ctx.checkViewEdit.textContent = mode === "edit" ? "✓" : "";
  }

  function syncWordWrapUI() {
    ctx.checkWordWrap.textContent = ctx.wordWrapEnabled ? "✓" : "";
    const tab = ctx.getActiveTab();
    const wrapAllowed =
      tab?.kind !== "text" || largeFilePolicy(tab.largeFile?.level ?? "normal").wordWrap;
    ctx.editorView.dispatch({
      effects: ctx.wrapCompartment.reconfigure(
        wrapAllowed && ctx.wordWrapEnabled ? EditorView.lineWrapping : []
      ),
    });
  }

  function syncAutoSaveUI() {
    ctx.btnAutoSave.classList.toggle("active", ctx.autoSaveEnabled);
    ctx.btnAutoSave.title = ctx.autoSaveEnabled
      ? "自动保存：已开启（编辑后自动保存已命名文件）"
      : "自动保存：已关闭（点击切换）";
    ctx.checkAutoSave.textContent = ctx.autoSaveEnabled ? "✓" : "";
  }

  function toggleAutoSave() {
    ctx.autoSaveEnabled = !ctx.autoSaveEnabled;
    ctx.saveAllSettings();
    ctx.syncAutoSaveUI();
  }

  function openGotoModal() {
    ctx.ensureEditableModeForAction();
    const totalLines = ctx.editorView.state.doc.lines;
    const curLine = ctx.editorView.state.doc.lineAt(ctx.editorView.state.selection.main.head).number;
    ctx.gotoLineInput.max = String(totalLines);
    ctx.gotoLineInput.value = String(curLine);
    ctx.gotoLineInput.placeholder = `1 ~ ${totalLines}`;
    ctx.gotoModal.classList.remove("hidden");
    ctx.gotoLineInput.focus();
    ctx.gotoLineInput.select();
  }

  function confirmGotoLine() {
    const num = Number(ctx.gotoLineInput.value);
    if (Number.isFinite(num) && num >= 1) {
      const clamped = Math.min(Math.floor(num), ctx.editorView.state.doc.lines);
      const line = ctx.editorView.state.doc.line(clamped);
      ctx.editorView.dispatch({
        selection: { anchor: line.from },
        scrollIntoView: true,
      });
    }
    ctx.gotoModal.classList.add("hidden");
    ctx.editorView.focus();
  }

  function toggleToc() {
    ctx.showToc = !ctx.showToc;
    persistSetting("showToc", ctx.showToc);
    const tab = ctx.getActiveTab();
    if (ctx.showToc && tab && tab.kind === "text" && tab.viewMode === "edit") {
      ctx.applyViewMode("md-read", false);
    } else {
      ctx.syncTocVisibility();
    }
  }

  ctx.isNewTabTypeMenuOpen = isNewTabTypeMenuOpen;
  ctx.syncNewTabMenuHighlight = syncNewTabMenuHighlight;
  ctx.closeNewTabTypeMenu = closeNewTabTypeMenu;
  ctx.openNewTabTypeMenu = openNewTabTypeMenu;
  ctx.closeMenubar = closeMenubar;
  ctx.openMenubarByName = openMenubarByName;
  ctx.bindMenuAction = bindMenuAction;
  ctx.syncViewMenuChecks = syncViewMenuChecks;
  ctx.syncWordWrapUI = syncWordWrapUI;
  ctx.syncAutoSaveUI = syncAutoSaveUI;
  ctx.toggleAutoSave = toggleAutoSave;
  ctx.openGotoModal = openGotoModal;
  ctx.confirmGotoLine = confirmGotoLine;
  ctx.toggleToc = toggleToc;
}

export function initNewTabMenuAndToolbar(ctx: AppContext): void {
  Object.assign(ctx, queryNewTabMenuDom(ctx.newTabTypeMenu));
  ctx.newTabTypeItems.forEach((btn, idx) => {
    btn.addEventListener("mouseenter", () => {
      ctx.newTabMenuActiveIdx = idx;
      ctx.syncNewTabMenuHighlight();
    });
    btn.onclick = (e) => {
      e.stopPropagation();
      const typeId = btn.dataset.pickFiletype;
      ctx.closeNewTabTypeMenu();
      if (isFileTypeId(typeId)) {
        ctx.createNewTabByType(typeId);
      }
    };
  });

  document.addEventListener("click", (e) => {
    if (ctx.isNewTabTypeMenuOpen() && !ctx.newTabTypeMenu.contains(e.target as Node)) {
      ctx.closeNewTabTypeMenu();
    }
  });

  // 绑定按钮事件
  ctx.btnNewTab.onclick = (e) => {
    e.stopPropagation();
    ctx.openNewTabTypeMenu(ctx.btnNewTab, true);
  };
  ctx.btnToolbarNew.onclick = (e) => {
    e.stopPropagation();
    ctx.openNewTabTypeMenu(ctx.btnToolbarNew, true);
  };
  document.getElementById("btn-toolbar-open")!.onclick = () => ctx.openFileDialog();
  document.getElementById("btn-sftp")!.onclick = () => ctx.openSftpTab(true);
  document.getElementById("btn-save")!.onclick = () => ctx.saveCurrentTab(false);
  document.getElementById("btn-undo")!.onclick = () => {
    ctx.ensureEditableModeForAction();
    undo(ctx.editorView);
    ctx.editorView.focus();
  };
  document.getElementById("btn-redo")!.onclick = () => {
    ctx.ensureEditableModeForAction();
    redo(ctx.editorView);
    ctx.editorView.focus();
  };
  document.getElementById("btn-find")!.onclick = () => {
    ctx.ensureEditableModeForAction();
    openSearchPanel(ctx.editorView);
  };
  ctx.btnPreview.onclick = () => {
    ctx.toggleSplitView();
  };
}

export function initMenubar(ctx: AppContext): void {
  Object.assign(ctx, queryMenubarDom());
  for (const item of ctx.menubarItems) {
    const trigger = item.querySelector<HTMLButtonElement>(".menubar-trigger")!;
    const menuName = item.dataset.menu!;
    trigger.onclick = (e) => {
      e.stopPropagation();
      if (ctx.openMenuName === menuName) {
        ctx.closeMenubar();
      } else {
        ctx.openMenubarByName(menuName);
      }
    };
    item.onmouseenter = () => {
      if (ctx.openMenuName && ctx.openMenuName !== menuName) {
        ctx.openMenubarByName(menuName);
      }
    };
  }

  document.addEventListener("click", () => {
    ctx.closeMenubar();
    ctx.hlPaletteMenu.classList.add("hidden");
  });
  Object.assign(ctx, queryMenuChecksDom());
  ctx.syncWordWrapUI();
  Object.assign(ctx, queryAutoSaveButtonDom());
  ctx.syncAutoSaveUI();
  function toggleAutoSave() {
    ctx.autoSaveEnabled = !ctx.autoSaveEnabled;
    ctx.saveAllSettings();
    ctx.syncAutoSaveUI();
  }
  ctx.btnAutoSave.onclick = ctx.toggleAutoSave;
  Object.assign(ctx, queryGotoDom());
  document.getElementById("btn-goto-close")!.onclick = () => ctx.gotoModal.classList.add("hidden");
  document.getElementById("btn-goto-confirm")!.onclick = ctx.confirmGotoLine;
  ctx.gotoModal.onclick = (e) => {
    if (e.target === ctx.gotoModal) ctx.gotoModal.classList.add("hidden");
  };
  ctx.gotoLineInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      ctx.confirmGotoLine();
    } else if (e.key === "Escape") {
      ctx.gotoModal.classList.add("hidden");
    }
  });
}

export function initMenuActions(ctx: AppContext): void {
  ctx.bindMenuAction("menu-file-new", () => ctx.openNewTabTypeMenu(ctx.btnToolbarNew, false));
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("#new-tab-submenu [data-new-filetype]"))) {
    btn.onclick = (e) => {
      e.stopPropagation();
      ctx.closeMenubar();
      const typeId = btn.dataset.newFiletype;
      if (isFileTypeId(typeId)) {
        ctx.createNewTabByType(typeId);
      }
    };
  }
  ctx.bindMenuAction("menu-file-open", () => ctx.openFileDialog());
  ctx.bindMenuAction("menu-file-sftp", () => {
    ctx.openSftpTab(true);
  });
  ctx.bindMenuAction("menu-file-save", async () => {
    await ctx.saveCurrentTab(false);
  });
  ctx.bindMenuAction("menu-file-save-as", async () => {
    await ctx.saveCurrentTab(true);
  });
  ctx.bindMenuAction("menu-file-save-all", async () => {
    await ctx.saveAllTabs();
  });
  ctx.bindMenuAction("menu-file-autosave", () => ctx.toggleAutoSave());
  ctx.bindMenuAction("menu-file-close", () => {
    if (ctx.activeTabId !== null) ctx.closeTab(ctx.activeTabId);
  });
  ctx.bindMenuAction("menu-file-close-others", () => ctx.closeOtherTabs());
  ctx.bindMenuAction("menu-file-exit", () => {
    ctx.requestWindowClose();
  });

  // 2) 编辑(E) 菜单项
  ctx.bindMenuAction("menu-edit-undo", () => {
    ctx.ensureEditableModeForAction();
    undo(ctx.editorView);
    ctx.editorView.focus();
  });
  ctx.bindMenuAction("menu-edit-redo", () => {
    ctx.ensureEditableModeForAction();
    redo(ctx.editorView);
    ctx.editorView.focus();
  });
  ctx.bindMenuAction("menu-edit-cut", async () => {
    ctx.ensureEditableModeForAction();
    const sel = ctx.editorView.state.selection.main;
    if (!sel.empty) {
      const text = ctx.editorView.state.sliceDoc(sel.from, sel.to);
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        document.execCommand("copy");
      }
      ctx.editorView.dispatch({ changes: { from: sel.from, to: sel.to, insert: "" } });
    }
    ctx.editorView.focus();
  });
  ctx.bindMenuAction("menu-edit-copy", async () => {
    const tab = ctx.getActiveTab();
    if (tab?.viewMode === "md-read") {
      const domSel = window.getSelection()?.toString() || "";
      if (domSel) {
        await navigator.clipboard.writeText(domSel).catch(() => document.execCommand("copy"));
      }
      return;
    }
    const sel = ctx.editorView.state.selection.main;
    if (!sel.empty) {
      const text = ctx.editorView.state.sliceDoc(sel.from, sel.to);
      await navigator.clipboard.writeText(text).catch(() => document.execCommand("copy"));
    }
    ctx.editorView.focus();
  });
  ctx.bindMenuAction("menu-edit-paste", async () => {
    ctx.ensureEditableModeForAction();
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        const sel = ctx.editorView.state.selection.main;
        ctx.editorView.dispatch({
          changes: { from: sel.from, to: sel.to, insert: text },
          selection: { anchor: sel.from + text.length },
        });
      }
    } catch {
      document.execCommand("paste");
    }
    ctx.editorView.focus();
  });
  ctx.bindMenuAction("menu-edit-select-all", () => {
    const tab = ctx.getActiveTab();
    if (tab?.viewMode === "md-read") {
      const range = document.createRange();
      range.selectNodeContents(ctx.previewPane);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      return;
    }
    selectAll(ctx.editorView);
    ctx.editorView.focus();
  });
  ctx.bindMenuAction("menu-edit-hl", () => {
    ctx.ensureEditableModeForAction();
    highlightSelectionOrLine(ctx.editorView, ctx.activeHighlightColor);
    ctx.persistActiveTabHighlights();
    ctx.editorView.focus();
  });
  ctx.bindMenuAction("menu-edit-unhl", () => {
    ctx.ensureEditableModeForAction();
    unhighlightSelectionOrAtCursor(ctx.editorView);
    ctx.persistActiveTabHighlights();
    ctx.editorView.focus();
  });
  ctx.bindMenuAction("menu-edit-clear-hl", () => {
    clearAllHighlights(ctx.editorView);
    ctx.persistActiveTabHighlights();
    ctx.editorView.focus();
  });

  // 3) 查找(S) 菜单项
  ctx.bindMenuAction("menu-search-find", () => {
    ctx.ensureEditableModeForAction();
    openSearchPanel(ctx.editorView);
  });
  ctx.bindMenuAction("menu-search-replace", () => {
    ctx.ensureEditableModeForAction();
    openSearchPanel(ctx.editorView);
    const replaceInput = ctx.editorPane.querySelector<HTMLInputElement>('input[name="replace"]');
    replaceInput?.focus();
  });
  ctx.bindMenuAction("menu-search-next", () => {
    ctx.ensureEditableModeForAction();
    findNext(ctx.editorView);
    ctx.editorView.focus();
  });
  ctx.bindMenuAction("menu-search-prev", () => {
    ctx.ensureEditableModeForAction();
    findPrevious(ctx.editorView);
    ctx.editorView.focus();
  });
  ctx.bindMenuAction("menu-search-goto", () => ctx.openGotoModal());
  ctx.bindMenuAction("menu-search-global", () => {
    void import("./globalSearch").then((m) => m.openGlobalSearch(ctx));
  });

  // 4) 视图(V) 菜单项
  ctx.bindMenuAction("menu-view-md-read", () => ctx.applyViewMode("md-read", false));
  ctx.bindMenuAction("menu-view-md-split", () => ctx.applyViewMode("md-split", true));
  ctx.bindMenuAction("menu-view-edit", () => ctx.applyViewMode("edit", true));
  ctx.btnToc.onclick = ctx.toggleToc;
  document.getElementById("btn-toc-close")!.onclick = () => {
    ctx.showToc = false;
    persistSetting("showToc", false);
    ctx.syncTocVisibility();
  };
  ctx.bindMenuAction("menu-view-reading", () => ctx.toggleReadingMode());
  ctx.bindMenuAction("menu-view-toc", ctx.toggleToc);

  ctx.bindMenuAction("menu-view-wrap", () => {
    ctx.wordWrapEnabled = !ctx.wordWrapEnabled;
    persistSetting("wordWrap", ctx.wordWrapEnabled);
    ctx.syncWordWrapUI();
  });
}

export function initViewZoomActions(ctx: AppContext): void {
  ctx.bindMenuAction("menu-view-zoom-in", () => {
    ctx.editorFontSize += 1;
    ctx.applyFontSettings();
  });
  ctx.bindMenuAction("menu-view-zoom-out", () => {
    ctx.editorFontSize -= 1;
    ctx.applyFontSettings();
  });
  ctx.bindMenuAction("menu-view-zoom-reset", () => {
    ctx.editorFontSize = 14;
    ctx.applyFontSettings();
  });
  ctx.bindMenuAction("menu-view-theme", () => {
    document.getElementById("btn-theme")!.click();
  });
  ctx.bindMenuAction("menu-view-settings", () => {
    document.getElementById("btn-settings")!.click();
  });
}
