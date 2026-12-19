// 会话与启动：会话保存、设置重载、崩溃草稿恢复与启动流程。
import { detectFileTypeFromName, isFileTypeId } from "../fileTypes";
import type { FileTypeId } from "../fileTypes";
import { flushPortableStoreSync, hydrateFromPortableStore, loadCrashDrafts, schedulePortableStoreSync } from "../persistence";
import type { DraftEntry } from "../persistence";
import { loadSettings } from "../settings";
import { sftpApi } from "../sftpClient";
import { isRemoteVirtualPath } from "../sftpTypes";
import { getCliFiles } from "../ipc/system";
import { inspectLargeFile, largeFilePolicy } from "../largeFile";
import { formatError, showToast } from "../toast";
import type { AppContext } from "./context";
import { isTauriRuntime, normalizePathKey, resolveEol } from "./utils";
import { editorThemeExtension } from "./editorTheme";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

export function registerSession(ctx: AppContext): void {
  function saveSession() {
    const files = ctx.tabs
      .filter((t) => t.kind !== "sftp" && !t.remote && !isRemoteVirtualPath(t.path))
      .map((t) => t.path)
      .filter((p): p is string => Boolean(p));
    const activeTab = ctx.tabs.find((t) => t.id === ctx.activeTabId);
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

  function reloadMemorySettingsFromStorage() {
    const s = loadSettings();
    ctx.isDark = s.isDark;
    document.documentElement.setAttribute("data-theme", ctx.isDark ? "dark" : "light");
    ctx.syncThemeIcon();
    ctx.themeStyle = s.themeStyle;
    document.documentElement.setAttribute("data-style", ctx.themeStyle);
    ctx.wordWrapEnabled = s.wordWrap;
    ctx.showToc = s.showToc;
    ctx.editorFontSize = s.fontSize;
    ctx.editorFontFamily = s.fontFamily;
    ctx.editorLineHeight = s.lineHeight;
    ctx.restoreSessionEnabled = s.restoreSession;
    ctx.mdDefaultReader = s.mdDefaultReader;
    ctx.autoSaveEnabled = s.autoSave;
    ctx.autoSaveDelayMs = s.autoSaveDelayMs;
    ctx.defaultNewEncoding = s.defaultEncoding;
    ctx.defaultImageBg = s.defaultImageBg;
    ctx.updateRouteMode = s.updateRouteMode;
    ctx.activeHighlightColor = s.highlightColor;
    ctx.sftpDoubleClickAction = s.sftpDoubleClickAction;
    ctx.sftpMaxConcurrency = s.sftpMaxConcurrency;
    ctx.sftpShowHidden = s.sftpShowHidden;
    ctx.readingFontSize = s.readingFontSize;
    ctx.readingWidth = s.readingWidth;
    ctx.readingFullscreen = s.readingFullscreen;
    ctx.applyReadingSettings();
    ctx.applyHighlightColorUI(ctx.activeHighlightColor, { persist: false });
    ctx.applyFontSettings();
    ctx.syncWordWrapUI();
    ctx.syncAutoSaveUI();
    ctx.syncTocVisibility();
    ctx.editorView.dispatch({
      effects: ctx.themeCompartment.reconfigure(editorThemeExtension(ctx.isDark)),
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
      ctx.createNewTab(
        recoveredTitle,
        null,
        draft.content,
        draft.encoding || ctx.defaultNewEncoding,
        fileType,
        fileType === "md" ? "md-split" : "edit",
        resolveEol(draft.eol),
        { draftId: draft.id, dirty: true }
      );
      return;
    }
    if (draft.path) {
      const key = normalizePathKey(draft.path);
      const existing = ctx.tabs.find((t) => t.kind === "text" && t.path !== null && normalizePathKey(t.path) === key);
      if (existing) {
        existing.draftId = draft.id;
        existing.encoding = draft.encoding || existing.encoding;
        existing.eol = resolveEol(draft.eol);
        existing.fileType = fileType;
        existing.dirty = true;
        existing.largeFile = inspectLargeFile(draft.content);
        existing.state = ctx.createEditorState(draft.content, existing.path, fileType, existing.largeFile);
        if (largeFilePolicy(existing.largeFile.level).preview === "disabled") existing.viewMode = "edit";
        if (ctx.activeTabId === existing.id) {
          ctx.editorView.setState(existing.state);
          ctx.updateStatusBar();
        }
        ctx.renderTabs();
        return;
      }
    }
    ctx.createNewTab(
      draft.title || undefined,
      draft.path,
      draft.content,
      draft.encoding || ctx.defaultNewEncoding,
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
      ctx.reloadMemorySettingsFromStorage();
    }
    if (isTauriRuntime()) {
      void sftpApi.setMaxConcurrency(ctx.sftpMaxConcurrency).catch(() => {});
    }

    ctx.renderRecentMenu();
    void ctx.refreshCustomFonts();
    try {
      await listen<string[]>("single-instance-files", async (event) => {
        for (const p of event.payload) {
          try {
            await ctx.openFileByPath(p);
          } catch (e) {
            console.error("单实例打开文件失败:", p, e);
            showToast(`打开文件失败：${formatError(e)}`, "error");
          }
        }
        ctx.saveSession();
      });
      // Tauri v2 原生文件拖放支持（若当前在已连接的 SFTP 标签页，则直接上传到远程目录）
      const dropCard = ctx.dropOverlay.querySelector(".drop-overlay-card");
      await getCurrentWindow().onDragDropEvent(async (event) => {
        const curTab = ctx.getActiveTab();
        const isSftpDrop = Boolean(curTab?.kind === "sftp" && curTab.sftpState?.connected);
        if (event.payload.type === "enter" || event.payload.type === "over") {
          if (dropCard) {
            dropCard.textContent = isSftpDrop
              ? `松开鼠标即可上传到远程目录：${curTab!.sftpState!.remoteDir}`
              : "松开鼠标即可在 Stxt 中打开文本、Markdown、图片或 PDF";
          }
          ctx.dropOverlay.classList.remove("hidden");
        } else if (event.payload.type === "leave") {
          ctx.dropOverlay.classList.add("hidden");
        } else if (event.payload.type === "drop") {
          ctx.dropOverlay.classList.add("hidden");
          if (isSftpDrop) {
            await ctx.sftpController?.handleExternalDrop(event.payload.paths);
            return;
          }
          for (const p of event.payload.paths) {
            try {
              await ctx.openFileByPath(p);
            } catch (e) {
              console.error("拖放打开文件失败:", p, e);
              showToast(`拖放打开失败：${formatError(e)}`, "error");
            }
          }
          ctx.saveSession();
        }
      });
    } catch {
      // 非 Tauri 环境跳过原生事件监听
    }

    // 1. 恢复上次会话打开的文件（后台图片标签页懒加载，确保秒开）
    let restoredActivePath: string | null = null;
    if (ctx.restoreSessionEnabled) {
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
              await ctx.openFileByPath(p, isLazy);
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
      const cliFiles = await getCliFiles();
      for (const p of cliFiles) {
        hasCliFiles = true;
        try {
          await ctx.openFileByPath(p);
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
        ctx.restoreCrashDraft(draft);
      }
      showToast(`已从上次异常退出中恢复 ${crashDrafts.length} 份未保存草稿`, "warn", 5000);
    }

    // 若无新 CLI 文件且无崩溃草稿，则恢复上次激活的标签页
    if (!hasCliFiles && crashDrafts.length === 0 && restoredActivePath) {
      const targetKey = normalizePathKey(restoredActivePath);
      const target = ctx.tabs.find((t) => t.path !== null && normalizePathKey(t.path) === targetKey);
      if (target) ctx.switchTab(target.id);
    }

    if (ctx.tabs.length === 0) {
      ctx.createNewTabByType("txt");
    }
    ctx.saveSession();
  }

  ctx.saveSession = saveSession;
  ctx.reloadMemorySettingsFromStorage = reloadMemorySettingsFromStorage;
  ctx.restoreCrashDraft = restoreCrashDraft;
  ctx.initStartup = initStartup;
}

export function initSessionListeners(ctx: AppContext): void {
  window.addEventListener("beforeunload", () => {
    ctx.saveSession();
    flushPortableStoreSync();
  });

  window.addEventListener("focus", () => {
    void ctx.checkExternalModification(ctx.getActiveTab());
  });
}
