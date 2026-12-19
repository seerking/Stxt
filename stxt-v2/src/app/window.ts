// 窗口与关闭流程：未保存确认弹窗、远程保存冲突弹窗、关闭标签/窗口、置顶与原生窗口控制。
import { cancelDraftTimer, clearDraft, flushPortableStoreSync } from "../persistence";
import { sftpApi } from "../sftpClient";
import { formatError, showToast } from "../toast";
import type { AppContext } from "./context";
import { queryConfirmDom, queryPinDom, queryRemoteConflictDom } from "./dom";
import { readTextFileWithEncoding } from "../ipc/files";
import { inspectLargeFile, largeFilePolicy } from "../largeFile";
import type { PendingConfirmAction } from "./types";
import { isTauriRuntime, resolveEol } from "./utils";
import { pushClosedTab, toClosedEntry } from "../tabContext";
import type { TabItem } from "./types";
import { getCurrentWindow } from "@tauri-apps/api/window";

export function registerWindow(ctx: AppContext): void {
  function hasDirtyTextTabs(): boolean {
    return ctx.tabs.some((t) => t.kind === "text" && t.dirty);
  }

  function openConfirmModal(action: PendingConfirmAction, message: string, saveLabel: string, discardLabel: string) {
    ctx.pendingConfirmAction = action;
    ctx.confirmCloseText.textContent = message;
    ctx.btnConfirmSave.textContent = saveLabel;
    ctx.btnConfirmDiscard.textContent = discardLabel;
    ctx.confirmCloseModal.classList.remove("hidden");
  }

  async function clearAllActiveDrafts(): Promise<void> {
    for (const t of ctx.tabs) {
      if (t.kind === "text") {
        cancelDraftTimer(t.id);
        await clearDraft(t.draftId);
      }
    }
  }

  async function finalizeWindowClose(discardDrafts = false) {
    ctx.allowWindowClose = true;
    try {
      if (discardDrafts) {
        await ctx.clearAllActiveDrafts();
      }
      ctx.saveSession();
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
    const dirtyTabs = ctx.tabs.filter((t) => t.kind === "text" && t.dirty);
    if (dirtyTabs.length === 0) {
      void ctx.finalizeWindowClose(true);
      return;
    }
    const names = dirtyTabs
      .slice(0, 3)
      .map((t) => `“${t.title}”`)
      .join("、");
    const suffix = dirtyTabs.length > 3 ? ` 等 ${dirtyTabs.length} 个文档` : "";
    ctx.openConfirmModal(
      { kind: "window" },
      `${names}${suffix}有未保存的更改，退出前是否保存？`,
      "保存全部并退出",
      "放弃更改并退出"
    );
  }

  /** 移除单个标签的资源并入关闭栈（不处理激活切换/会话保存，由调用方收尾）。 */
  function detachTab(tab: TabItem) {
    ctx.clearTabTimers(tab.id);
    if (tab.kind === "text") {
      void clearDraft(tab.draftId);
    } else if (tab.kind === "pdf") {
      tab.pdfData?.dispose?.();
    } else if (tab.kind === "sftp" && tab.sftpState) {
      ctx.sftpController?.unregisterTabState(tab.sftpState.sessionId);
    }
    const entry = toClosedEntry(tab);
    if (entry) ctx.closedTabs = pushClosedTab(ctx.closedTabs, entry);
  }

  function forceCloseTab(id: number) {
    const idx = ctx.tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const [removed] = ctx.tabs.splice(idx, 1);
    detachTab(removed);
    if (ctx.tabs.length === 0) {
      ctx.createNewTabByType("txt");
      ctx.saveSession();
      return;
    }
    if (ctx.activeTabId === id) {
      const next = ctx.tabs[Math.min(idx, ctx.tabs.length - 1)];
      ctx.switchTab(next.id);
    } else {
      ctx.renderTabs();
    }
    ctx.saveSession();
  }

  /**
   * 批量关闭：未保存的文本标签保留（不弹逐个确认），其余关闭并入栈；
   * 返回保留的未保存数。激活标签被关时切到最近的剩余标签，全关则新建空标签。
   */
  function closeTabsBatch(ids: number[]): number {
    const idSet = new Set(ids);
    const keptDirty = ctx.tabs.filter(
      (t) => idSet.has(t.id) && t.kind === "text" && t.dirty
    ).length;
    const activeIdx = ctx.tabs.findIndex((t) => t.id === ctx.activeTabId);
    const removing = ctx.tabs.filter(
      (t) => idSet.has(t.id) && !(t.kind === "text" && t.dirty)
    );
    if (removing.length === 0) return keptDirty;
    const removingIds = new Set(removing.map((t) => t.id));
    ctx.tabs = ctx.tabs.filter((t) => !removingIds.has(t.id));
    for (const t of removing) detachTab(t);
    if (ctx.tabs.length === 0) {
      ctx.createNewTabByType("txt");
    } else if (ctx.activeTabId !== null && removingIds.has(ctx.activeTabId)) {
      const next = ctx.tabs[Math.min(Math.max(activeIdx, 0), ctx.tabs.length - 1)];
      ctx.switchTab(next.id);
    } else {
      ctx.renderTabs();
    }
    ctx.saveSession();
    return keptDirty;
  }

  function notifyKeptDirty(kept: number) {
    if (kept > 0) {
      showToast(`已保留 ${kept} 个未保存的标签（保存或单独关闭后再试）`, "warn", 3500);
    }
  }

  function closeTabsToRight(id: number) {
    const idx = ctx.tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    notifyKeptDirty(closeTabsBatch(ctx.tabs.slice(idx + 1).map((t) => t.id)));
  }

  function closeAllTabs() {
    notifyKeptDirty(closeTabsBatch(ctx.tabs.map((t) => t.id)));
  }

  /** 重开最近关闭的标签（Ctrl+Shift+T）：本地/远程从源重读，已打开则切换。 */
  async function reopenClosedTab() {
    const entry = ctx.closedTabs.pop();
    if (!entry) {
      showToast("没有可重开的已关闭标签", "info", 2000);
      return;
    }
    try {
      if (entry.kind === "sftp") {
        ctx.openSftpTab(true);
      } else if (entry.remote) {
        await ctx.openRemoteFile(
          entry.remote.sessionId,
          entry.remote.siteLabel,
          entry.remote.remotePath,
          entry.title
        );
      } else if (entry.path) {
        await ctx.openFileByPath(entry.path);
      }
    } catch (err) {
      showToast(`重开标签失败 (${entry.title})：${formatError(err)}`, "error");
    }
  }

  function closeTab(id: number) {
    const tab = ctx.tabs.find((t) => t.id === id);
    if (!tab) return;
    if (tab.kind === "text" && tab.dirty) {
      ctx.openConfirmModal(
        { kind: "tab", tabId: id },
        `“${tab.title}”有未保存的更改，关闭前是否保存？`,
        "保存并关闭",
        "不保存"
      );
      return;
    }
    ctx.forceCloseTab(id);
  }

  async function performReopenWithEncoding(tabId: number, enc: string) {
    const tab = ctx.tabs.find((t) => t.id === tabId);
    if (!tab || tab.kind !== "text" || (!tab.path && !tab.remote)) return;
    try {
      const res = tab.remote
        ? await sftpApi.readTextFile(tab.remote.sessionId, tab.remote.remotePath, enc)
        : await readTextFileWithEncoding(tab.path!, enc);
      tab.encoding = res.encoding;
      tab.eol = resolveEol(res.eol);
      tab.dirty = false;
      tab.diskMtimeMs = res.mtime_ms ?? null;
      tab.diskSizeBytes = res.size_bytes ?? null;
      tab.externalAlertedMtimeMs = null;
      tab.largeFile = inspectLargeFile(res.content, res.size_bytes);
      tab.state = ctx.createEditorState(res.content, tab.path, tab.fileType, tab.largeFile);
      if (largeFilePolicy(tab.largeFile.level).preview === "disabled") tab.viewMode = "edit";
      void clearDraft(tab.draftId);
      if (ctx.activeTabId === tab.id) {
        ctx.editorView.setState(tab.state);
        ctx.updateStatusBar();
        if (tab.viewMode !== "edit") ctx.updatePreview();
      }
      ctx.renderTabs();
      showToast(`已按 ${res.encoding} 重新读取`, "success", 2000);
    } catch (err) {
      console.error("按指定编码重读失败:", err);
      showToast(`按 ${enc} 重读失败：${formatError(err)}`, "error");
    }
  }

  const cancelConfirmClose = () => {
    ctx.confirmCloseModal.classList.add("hidden");
    ctx.pendingConfirmAction = null;
  };

  function closeRemoteSaveConflictModal() {
    ctx.remoteSaveConflictModal.classList.add("hidden");
    ctx.pendingRemoteConflictTabId = null;
  }

  function closeOtherTabs(keepId: number = ctx.activeTabId ?? -1) {
    if (!ctx.tabs.some((t) => t.id === keepId)) return;
    notifyKeptDirty(
      closeTabsBatch(ctx.tabs.filter((t) => t.id !== keepId).map((t) => t.id))
    );
  }

  async function toggleWindowPin() {
    ctx.isPinned = !ctx.isPinned;
    ctx.btnPin.classList.toggle("active", ctx.isPinned);
    ctx.btnPin.title = ctx.isPinned ? "窗口置顶：已开启（点击取消）" : "窗口置顶：未开启（点击切换）";
    ctx.checkPin.textContent = ctx.isPinned ? "✓" : "";
    try {
      await getCurrentWindow().setAlwaysOnTop(ctx.isPinned);
    } catch {
      // 非 Tauri 环境仅切换按钮状态
    }
  }

  ctx.hasDirtyTextTabs = hasDirtyTextTabs;
  ctx.openConfirmModal = openConfirmModal;
  ctx.clearAllActiveDrafts = clearAllActiveDrafts;
  ctx.finalizeWindowClose = finalizeWindowClose;
  ctx.requestWindowClose = requestWindowClose;
  ctx.forceCloseTab = forceCloseTab;
  ctx.closeTab = closeTab;
  ctx.performReopenWithEncoding = performReopenWithEncoding;
  ctx.cancelConfirmClose = cancelConfirmClose;
  ctx.closeRemoteSaveConflictModal = closeRemoteSaveConflictModal;
  ctx.closeOtherTabs = closeOtherTabs;
  ctx.closeTabsToRight = closeTabsToRight;
  ctx.closeAllTabs = closeAllTabs;
  ctx.reopenClosedTab = reopenClosedTab;
  ctx.toggleWindowPin = toggleWindowPin;
}

export function initConfirmDialogs(ctx: AppContext): void {
  Object.assign(ctx, queryConfirmDom());
  ctx.btnConfirmSave.onclick = async () => {
    const action = ctx.pendingConfirmAction;
    ctx.confirmCloseModal.classList.add("hidden");
    ctx.pendingConfirmAction = null;
    if (!action) return;

    if (action.kind === "tab") {
      if (ctx.activeTabId !== action.tabId) ctx.switchTab(action.tabId);
      const saved = await ctx.saveTabById(action.tabId, false);
      const tab = ctx.tabs.find((t) => t.id === action.tabId);
      if (saved && tab && !tab.dirty) {
        ctx.forceCloseTab(action.tabId);
      }
    } else if (action.kind === "window") {
      const allSaved = await ctx.saveAllTabs();
      if (allSaved && !ctx.hasDirtyTextTabs()) {
        await ctx.finalizeWindowClose(true);
      }
    } else if (action.kind === "reopen") {
      if (ctx.activeTabId !== action.tabId) ctx.switchTab(action.tabId);
      const saved = await ctx.saveTabById(action.tabId, false);
      if (saved) {
        await ctx.performReopenWithEncoding(action.tabId, action.encoding);
      }
    } else if (action.kind === "external-change") {
      const tab = ctx.tabs.find((t) => t.id === action.tabId);
      if (tab) {
        tab.diskMtimeMs = action.diskMtimeMs;
        tab.diskSizeBytes = action.diskSizeBytes;
        tab.externalAlertedMtimeMs = action.diskMtimeMs;
        if (action.saveOnOverwrite) {
          await ctx.saveTabById(action.tabId, false, true);
        }
      }
    }
  };
  ctx.btnConfirmDiscard.onclick = () => {
    const action = ctx.pendingConfirmAction;
    ctx.confirmCloseModal.classList.add("hidden");
    ctx.pendingConfirmAction = null;
    if (!action) return;
    if (action.kind === "tab") {
      ctx.forceCloseTab(action.tabId);
    } else if (action.kind === "window") {
      void ctx.finalizeWindowClose(true);
    } else if (action.kind === "reopen") {
      void ctx.performReopenWithEncoding(action.tabId, action.encoding);
    } else if (action.kind === "external-change") {
      void ctx.reloadTabFromDisk(action.tabId, false);
    }
  };
  document.getElementById("btn-confirm-cancel")!.onclick = ctx.cancelConfirmClose;
  document.getElementById("btn-confirm-cancel-x")!.onclick = ctx.cancelConfirmClose;
  ctx.confirmCloseModal.onclick = (e) => {
    if (e.target === ctx.confirmCloseModal) ctx.cancelConfirmClose();
  };
}

export function initRemoteConflictDialogs(ctx: AppContext): void {
  Object.assign(ctx, queryRemoteConflictDom());
  document.getElementById("btn-rsc-close")!.onclick = ctx.closeRemoteSaveConflictModal;
  document.getElementById("btn-rsc-cancel")!.onclick = ctx.closeRemoteSaveConflictModal;
  ctx.remoteSaveConflictModal.onclick = (e) => {
    if (e.target === ctx.remoteSaveConflictModal) ctx.closeRemoteSaveConflictModal();
  };
  document.getElementById("btn-rsc-overwrite")!.onclick = () => {
    const id = ctx.pendingRemoteConflictTabId;
    ctx.closeRemoteSaveConflictModal();
    if (id !== null) void ctx.saveTabById(id, false, true);
  };
  document.getElementById("btn-rsc-reload")!.onclick = () => {
    const id = ctx.pendingRemoteConflictTabId;
    ctx.closeRemoteSaveConflictModal();
    if (id !== null) void ctx.reloadTabFromDisk(id, false);
  };
  document.getElementById("btn-rsc-save-local")!.onclick = () => {
    const id = ctx.pendingRemoteConflictTabId;
    ctx.closeRemoteSaveConflictModal();
    if (id !== null) void ctx.saveTabById(id, true, true);
  };
}

export function initWindowControls(ctx: AppContext): void {
  try {
    const appWindow = getCurrentWindow();
    document.getElementById("win-min")!.onclick = () => appWindow.minimize();
    document.getElementById("win-max")!.onclick = () => appWindow.toggleMaximize();
    document.getElementById("win-close")!.onclick = () => {
      ctx.requestWindowClose();
    };
    void appWindow.onCloseRequested((event) => {
      if (!ctx.allowWindowClose && ctx.hasDirtyTextTabs()) {
        event.preventDefault();
        ctx.requestWindowClose();
        return;
      }
      ctx.saveSession();
    });
  } catch {
    // 纯浏览器预览环境忽略原生窗口控制
  }
}

export function initWindowPin(ctx: AppContext): void {
  Object.assign(ctx, queryPinDom());
  ctx.btnPin.onclick = () => {
    void ctx.toggleWindowPin();
  };
  ctx.bindMenuAction("menu-view-pin", ctx.toggleWindowPin);
}
