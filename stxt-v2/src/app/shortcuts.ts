// 全局快捷键：新建菜单键盘导航、编辑快捷键、扩展菜单与看图模式快捷键。
import { isFileTypeId } from "../fileTypes";
import { highlightSelectionOrLine, unhighlightSelectionOrAtCursor } from "../highlighter";
import type { AppContext } from "./context";
import { openSearchPanel } from "@codemirror/search";

export function registerShortcuts(ctx: AppContext): void {
  function isAnyModalOpen(): boolean {
    return (
      ctx.imageLightbox.isOpen() ||
      !ctx.settingsModal.classList.contains("hidden") ||
      !ctx.gotoModal.classList.contains("hidden") ||
      !ctx.confirmCloseModal.classList.contains("hidden") ||
      !ctx.remoteSaveConflictModal.classList.contains("hidden") ||
      document.querySelector(".palette-backdrop:not(.hidden)") !== null ||
      document.querySelector(".gsearch-backdrop:not(.hidden)") !== null ||
      (ctx.sftpController?.isAnyModalOpen() ?? false)
    );
  }

  function isFormElementFocused(): boolean {
    const el = document.activeElement;
    if (!el) return false;
    const tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  ctx.isAnyModalOpen = isAnyModalOpen;
  ctx.isFormElementFocused = isFormElementFocused;
}

export function initKeyboardShortcuts(ctx: AppContext): void {
  window.addEventListener(
    "keydown",
    (e) => {
      if (!ctx.isNewTabTypeMenuOpen()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        ctx.closeNewTabTypeMenu();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        ctx.newTabMenuActiveIdx = (ctx.newTabMenuActiveIdx + 1) % ctx.newTabTypeItems.length;
        ctx.syncNewTabMenuHighlight();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        ctx.newTabMenuActiveIdx =
          (ctx.newTabMenuActiveIdx - 1 + ctx.newTabTypeItems.length) % ctx.newTabTypeItems.length;
        ctx.syncNewTabMenuHighlight();
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        const target = ctx.newTabTypeItems[ctx.newTabMenuActiveIdx];
        const typeId = target?.dataset.pickFiletype;
        ctx.closeNewTabTypeMenu();
        if (isFileTypeId(typeId)) {
          ctx.createNewTabByType(typeId);
        }
        return;
      }
      if (!e.ctrlKey && !e.altKey && !e.metaKey && /^[1-7]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        const target = ctx.newTabTypeItems[idx];
        const typeId = target?.dataset.pickFiletype;
        if (isFileTypeId(typeId)) {
          e.preventDefault();
          e.stopPropagation();
          ctx.closeNewTabTypeMenu();
          ctx.createNewTabByType(typeId);
        }
      }
    },
    true
  );

  // 全局快捷键
  window.addEventListener("keydown", (e) => {
    const key = e.key.toLowerCase();
    // 命令面板 / 快速打开（懒加载面板模块，不进首屏 chunk）
    // 文件夹全局搜索（懒加载面板模块，不进首屏 chunk）
    if (e.ctrlKey && e.shiftKey && !e.altKey && key === "r") {
      e.preventDefault();
      void ctx.toggleReadingMode();
      return;
    }
    if (e.ctrlKey && e.shiftKey && !e.altKey && key === "f") {
      e.preventDefault();
      void import("./globalSearch").then((m) => m.openGlobalSearch(ctx));
      return;
    }
    if (e.ctrlKey && !e.altKey && key === "p") {
      e.preventDefault();
      const mode = e.shiftKey ? "commands" : "files";
      void import("./commandPalette").then((m) => m.openPalette(ctx, mode));
      return;
    }
    if (e.ctrlKey && !e.altKey && e.key === "Tab") {
      if (ctx.tabs.length > 1) {
        e.preventDefault();
        const idx = ctx.tabs.findIndex((t) => t.id === ctx.activeTabId);
        const nextIdx =
          idx === -1
            ? 0
            : (idx + (e.shiftKey ? -1 : 1) + ctx.tabs.length) % ctx.tabs.length;
        ctx.switchTab(ctx.tabs[nextIdx].id);
      }
      return;
    }
    if (e.ctrlKey && !e.altKey && key === "s") {
      e.preventDefault();
      void ctx.saveCurrentTab(e.shiftKey);
    } else if (e.ctrlKey && !e.altKey && key === "o") {
      e.preventDefault();
      void ctx.openFileDialog();
    } else if (e.ctrlKey && e.shiftKey && !e.altKey && key === "u") {
      e.preventDefault();
      ctx.openSftpTab(true);
    } else if (e.ctrlKey && !e.altKey && key === "n") {
      e.preventDefault();
      ctx.openNewTabTypeMenu(ctx.btnNewTab, false);
    } else if (e.ctrlKey && e.shiftKey && !e.altKey && key === "t") {
      e.preventDefault();
      void ctx.reopenClosedTab();
    } else if (e.ctrlKey && !e.altKey && key === "w") {
      e.preventDefault();
      if (ctx.activeTabId !== null) ctx.closeTab(ctx.activeTabId);
    } else if (e.ctrlKey && !e.altKey && !e.shiftKey && key === "f") {
      const tab = ctx.getActiveTab();
      if (tab && tab.kind === "pdf") {
        e.preventDefault();
        ctx.pdfController?.focusSearch();
      } else if (tab && tab.kind === "text") {
        e.preventDefault();
        ctx.ensureEditableModeForAction();
        openSearchPanel(ctx.editorView);
      }
    } else if (e.ctrlKey && !e.altKey && !e.shiftKey && key === "h") {
      const tab = ctx.getActiveTab();
      if (tab && tab.kind === "text") {
        e.preventDefault();
        ctx.ensureEditableModeForAction();
        openSearchPanel(ctx.editorView);
        const replaceInput = ctx.editorPane.querySelector<HTMLInputElement>('input[name="replace"]');
        replaceInput?.focus();
      }
    } else if (e.ctrlKey && e.shiftKey && !e.altKey && key === "h") {
      const tab = ctx.getActiveTab();
      if (tab && tab.kind === "text") {
        e.preventDefault();
        ctx.ensureEditableModeForAction();
        highlightSelectionOrLine(ctx.editorView, ctx.activeHighlightColor);
        ctx.persistActiveTabHighlights();
      }
    } else if (e.ctrlKey && e.altKey && key === "h") {
      const tab = ctx.getActiveTab();
      if (tab && tab.kind === "text") {
        e.preventDefault();
        ctx.ensureEditableModeForAction();
        unhighlightSelectionOrAtCursor(ctx.editorView);
        ctx.persistActiveTabHighlights();
      }
    }
  });
}

export function initExtendedShortcuts(ctx: AppContext): void {
  window.addEventListener("keydown", (e) => {
    const key = e.key.toLowerCase();
    if (e.key === "Escape") {
      if (ctx.imageLightbox.isOpen()) {
        ctx.imageLightbox.close();
        return;
      }
      if (!ctx.remoteSaveConflictModal.classList.contains("hidden")) {
        ctx.closeRemoteSaveConflictModal();
        return;
      }
      if (ctx.readingModeActive && !ctx.isAnyModalOpen()) {
        void ctx.exitReadingMode();
        return;
      }
      if (ctx.sftpController?.isAnyModalOpen() ?? false) {
        ctx.sftpController?.closeTransientModals();
        return;
      }
      // 无 SFTP 弹窗时仅收起右键菜单（closeTransientModals 的其余分支均为无弹窗时空转）
      ctx.sftpController?.closeTransientModals();
      ctx.closeMenubar();
      ctx.closeTabContextMenu(true);
      ctx.closeNewTabTypeMenu();
      ctx.hlPaletteMenu.classList.add("hidden");
      ctx.encodingMenu.classList.add("hidden");
      ctx.filetypeMenu.classList.add("hidden");
      ctx.gotoModal.classList.add("hidden");
      ctx.settingsModal.classList.add("hidden");
      ctx.cancelConfirmClose();
      return;
    }

    // PDF 查看专属快捷键（翻页/缩放）
    const pdfTab = ctx.getActiveTab();
    if (
      pdfTab?.kind === "pdf" &&
      !e.altKey &&
      !ctx.isAnyModalOpen() &&
      !ctx.isFormElementFocused()
    ) {
      if (ctx.pdfController?.handleKey(e)) return;
    }

    // 看图模式专属快捷键（弹窗打开或表单控件聚焦时不拦截）
    const activeTab = ctx.getActiveTab();
    if (
      activeTab?.kind === "image" &&
      !e.ctrlKey &&
      !e.altKey &&
      !ctx.isAnyModalOpen() &&
      !ctx.isFormElementFocused()
    ) {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        void ctx.navigateSiblingImage(-1);
        return;
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        void ctx.navigateSiblingImage(1);
        return;
      } else if (key === "r") {
        e.preventDefault();
        ctx.imageViewer.rotateBy(90);
        return;
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        ctx.imageViewer.zoomBy(1.2);
        return;
      } else if (e.key === "-") {
        e.preventDefault();
        ctx.imageViewer.zoomBy(0.8);
        return;
      } else if (e.key === "0") {
        e.preventDefault();
        ctx.imageViewer.fitToWindow();
        return;
      }
    }

    if (e.altKey && !e.ctrlKey && !e.shiftKey) {
      if (key === "f") {
        e.preventDefault();
        ctx.openMenubarByName("file");
      } else if (key === "e") {
        e.preventDefault();
        ctx.openMenubarByName("edit");
      } else if (key === "s") {
        e.preventDefault();
        ctx.openMenubarByName("search");
      } else if (key === "v") {
        e.preventDefault();
        ctx.openMenubarByName("view");
      }
    } else if (e.ctrlKey && !e.altKey && !e.shiftKey) {
      if (key === "g") {
        e.preventDefault();
        ctx.openGotoModal();
      } else if (key === "=" || key === "+") {
        e.preventDefault();
        ctx.editorFontSize += 1;
        ctx.applyFontSettings();
      } else if (key === "-") {
        e.preventDefault();
        ctx.editorFontSize -= 1;
        ctx.applyFontSettings();
      } else if (key === "0") {
        e.preventDefault();
        ctx.editorFontSize = 14;
        ctx.applyFontSettings();
      }
    }
  });
}
