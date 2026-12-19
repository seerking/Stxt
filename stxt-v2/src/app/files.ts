// 文件：最近打开、图片加载、重读/外部修改检测、打开与保存、自动保存、拖放打开。
import { buildSaveFilters, detectFileTypeFromName } from "../fileTypes";
import { hasHighlights, migrateHighlightsPath, saveHighlightsForPath } from "../highlighter";
import { isImageFile } from "../imageViewer";
import { isPdfFile } from "../pdfFile";
import { cancelDraftTimer, clearDraft, schedulePortableStoreSync } from "../persistence";
import { sftpApi } from "../sftpClient";
import { isRemoteVirtualPath, makeRemoteVirtualPath } from "../sftpTypes";
import { formatError, showToast } from "../toast";
import type { AppContext } from "./context";
import { queryDropOverlayDom } from "./dom";
import { RECENT_STORAGE_KEY } from "./state";
import {
  listSiblingImages,
  readTextFile,
  resolveImageMedia,
  resolvePdfMedia,
  statFile,
  writeTextFile,
} from "../ipc/files";
import type { TabItem } from "./types";
import { isTauriRuntime, normalizePathKey, resolveEol } from "./utils";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { classifyLargeFile, formatBytes, inspectLargeFile, largeFilePolicy } from "../largeFile";

export function registerFiles(ctx: AppContext): void {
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
    const list = ctx.getRecentFiles().filter((p) => p !== filePath);
    list.unshift(filePath);
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(list.slice(0, 10)));
    ctx.renderRecentMenu();
  }

  function renderRecentMenu() {
    const list = ctx.getRecentFiles();
    ctx.recentSubmenu.innerHTML = "";
    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "recent-empty";
      empty.textContent = "暂无最近打开记录";
      ctx.recentSubmenu.appendChild(empty);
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
        ctx.closeMenubar();
        void ctx.openFileByPath(p).catch((err) => {
          showToast(`打开文件失败：${formatError(err)}`, "error");
        });
      };
      ctx.recentSubmenu.appendChild(btn);
    }
    const sep = document.createElement("div");
    sep.className = "dropdown-sep";
    ctx.recentSubmenu.appendChild(sep);
    const clearBtn = document.createElement("button");
    clearBtn.className = "dropdown-item";
    clearBtn.type = "button";
    clearBtn.innerHTML = "<span>清空最近记录</span>";
    clearBtn.onclick = (e) => {
      e.stopPropagation();
      localStorage.removeItem(RECENT_STORAGE_KEY);
      ctx.renderRecentMenu();
    };
    ctx.recentSubmenu.appendChild(clearBtn);
  }

  async function ensureImageTabLoaded(tab: TabItem) {
    if (tab.kind !== "image" || !tab.imageData) return;
    if (tab.imageData.dataUrl || !tab.path) {
      ctx.imageViewer.bindTab(tab.imageData);
      ctx.updateStatusBar();
      return;
    }
    try {
      const res = tab.remote
        ? await sftpApi.readImageFile(tab.remote.sessionId, tab.remote.remotePath)
        : await resolveImageMedia(tab.path);
      tab.imageData.dataUrl = res.url;
      tab.imageData.sizeBytes = res.size_bytes;
      tab.imageData.mime = res.mime;
      try {
        const siblings = tab.remote
          ? await sftpApi.listSiblingImages(tab.remote.sessionId, tab.remote.remotePath)
          : await listSiblingImages(tab.path);
        tab.imageData.siblings = siblings;
        const needle = tab.remote ? tab.remote.remotePath : tab.path!;
        tab.imageData.siblingIndex = siblings.findIndex(
          (s) => normalizePathKey(s) === normalizePathKey(needle)
        );
      } catch {
        tab.imageData.siblings = [tab.remote ? tab.remote.remotePath : tab.path];
        tab.imageData.siblingIndex = 0;
      }
      if (ctx.activeTabId === tab.id) {
        ctx.imageViewer.bindTab(tab.imageData);
        ctx.updateStatusBar();
      }
    } catch (e) {
      console.error("加载图片失败:", tab.path, e);
      showToast(`加载图片失败：${formatError(e)}`, "error");
    }
  }

  async function ensurePdfTabLoaded(tab: TabItem) {
    if (tab.kind !== "pdf" || !tab.pdfData) return;
    try {
      if (!tab.pdfData.url && !tab.pdfData.data && tab.path) {
        const res = tab.remote
          ? await sftpApi.readPdfFile(tab.remote.sessionId, tab.remote.remotePath)
          : await resolvePdfMedia(tab.path);
        tab.pdfData.url = res.url;
        tab.pdfData.sizeBytes = res.size_bytes;
      }
      const ctrl = await ctx.ensurePdfController();
      if (ctx.activeTabId === tab.id && ctx.tabs.includes(tab)) {
        ctrl.bindTab(tab);
      }
    } catch (e) {
      console.error("加载 PDF 失败:", tab.path, e);
      showToast(`加载 PDF 失败：${formatError(e)}`, "error");
    }
  }

  async function navigateSiblingImage(direction: -1 | 1) {
    const tab = ctx.getActiveTab();
    if (!tab || tab.kind !== "image" || !tab.imageData) return;
    const { siblings, siblingIndex } = tab.imageData;
    if (siblings.length <= 1 || siblingIndex < 0) return;
    const nextIdx = (siblingIndex + direction + siblings.length) % siblings.length;
    const nextPath = siblings[nextIdx];
    try {
      const res = tab.remote
        ? await sftpApi.readImageFile(tab.remote.sessionId, nextPath)
        : await resolveImageMedia(nextPath);
      if (tab.remote) {
        tab.remote = { ...tab.remote, remotePath: nextPath };
        tab.path = makeRemoteVirtualPath(tab.remote.siteLabel, nextPath);
      } else {
        tab.path = nextPath;
        ctx.recordRecentFile(nextPath);
        ctx.saveSession();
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
      ctx.imageViewer.bindTab(tab.imageData);
      ctx.renderTabs();
      ctx.updateStatusBar();
    } catch (e) {
      console.error("切换图片失败:", e);
      showToast(`切换图片失败：${formatError(e)}`, "error");
    }
  }

  async function reloadTabFromDisk(tabId: number, silent = false) {
    const tab = ctx.tabs.find((t) => t.id === tabId);
    if (!tab || tab.kind !== "text" || (!tab.path && !tab.remote)) return;
    try {
      const res = tab.remote
        ? await sftpApi.readTextFile(tab.remote.sessionId, tab.remote.remotePath)
        : await readTextFile(tab.path!);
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
        if (tab.viewMode !== "edit") ctx.updatePreview(true);
      }
      ctx.renderTabs();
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
    if (ctx.savingTabIds.has(tab.id)) return;
    try {
      const meta = await statFile(tab.path);
      if (!meta.exists) return;
      const changed =
        meta.mtime_ms !== tab.diskMtimeMs ||
        (tab.diskSizeBytes !== null && meta.size_bytes !== tab.diskSizeBytes);
      if (!changed) return;

      if (!tab.dirty) {
        await ctx.reloadTabFromDisk(tab.id, true);
        showToast(`检测到外部修改，已自动重新加载：${tab.title}`, "info", 2600);
        return;
      }
      if (tab.externalAlertedMtimeMs === meta.mtime_ms) return;
      tab.externalAlertedMtimeMs = meta.mtime_ms;
      if (!ctx.confirmCloseModal.classList.contains("hidden")) return;
      ctx.openConfirmModal(
        { kind: "external-change", tabId: tab.id, saveOnOverwrite: false, diskMtimeMs: meta.mtime_ms, diskSizeBytes: meta.size_bytes },
        `“${tab.title}”已被外部程序修改，且当前有未保存编辑。是否加载磁盘最新版本？`,
        "保留本地编辑",
        "加载磁盘版本"
      );
    } catch {
      // ignore transient stat errors
    }
  }

  async function openFileByPath(p: string, lazyIfImage = false) {
    const targetKey = normalizePathKey(p);
    const existing = ctx.tabs.find((t) => !t.remote && t.path !== null && normalizePathKey(t.path) === targetKey);
    if (existing) {
      ctx.switchTab(existing.id);
      return;
    }
    const name = p.split(/[\\/]/).pop() || p;
    if (isPdfFile(p, name)) {
      if (lazyIfImage) {
        ctx.createPdfTab(name, p, undefined, false);
      } else {
        ctx.createPdfTab(name, p, undefined, true);
        ctx.recordRecentFile(p);
      }
      return;
    }
    if (isImageFile(p, name)) {
      if (lazyIfImage) {
        ctx.createImageTab(name, p, undefined, false);
      } else {
        ctx.createImageTab(name, p, undefined, true);
        ctx.recordRecentFile(p);
      }
      return;
    }
    // 超大文件打开前确认，避免误开卡死（stat 失败不阻断原流程）
    try {
      const meta = await statFile(p);
      if (meta.exists && classifyLargeFile(meta.size_bytes, 0) === "huge") {
        const ok = await ask(
          `“${name}”大小为 ${formatBytes(meta.size_bytes)}，打开可能较慢且将进入超大文件模式（禁用预览/高亮/自动保存）。是否继续打开？`,
          { title: "超大文件", kind: "warning", okLabel: "继续打开", cancelLabel: "取消" }
        );
        if (!ok) return;
      }
    } catch {
      // stat/确认失败时继续原打开流程
    }
    const res = await readTextFile(p);
    if (res.detected_image_mime) {
      if (lazyIfImage) {
        ctx.createImageTab(name, p, undefined, false);
      } else {
        ctx.createImageTab(name, p, undefined, true);
        ctx.recordRecentFile(p);
      }
      return;
    }
    ctx.createNewTab(name, p, res.content, res.encoding, undefined, undefined, resolveEol(res.eol), {
      mtimeMs: res.mtime_ms,
      sizeBytes: res.size_bytes,
    });
    ctx.recordRecentFile(p);
  }

  async function openFileDialog() {
    try {
      const selected = await open({
        multiple: true,
        filters: [
          {
            name: "文本 / Markdown / 图片 / PDF",
            extensions: [
              "txt", "md", "markdown", "json", "js", "ts", "html", "css", "xml", "yml", "yaml", "ini", "log",
              "png", "apng", "jpg", "jpeg", "jfif", "jpe", "gif", "webp", "bmp", "dib", "svg", "ico", "cur", "avif", "pdf",
            ],
          },
          { name: "所有文件", extensions: ["*"] },
        ],
      });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      for (const p of paths) {
        try {
          await ctx.openFileByPath(p);
        } catch (err) {
          showToast(`打开失败 (${p.split(/[\\/]/).pop() || p})：${formatError(err)}`, "error");
        }
      }
      ctx.saveSession();
    } catch (err) {
      showToast(`打开文件对话框失败：${formatError(err)}`, "error");
    }
  }

  async function saveTabById(tabId: number, forceSaveAs = false, skipExternalCheck = false): Promise<boolean> {
    const tab = ctx.tabs.find((t) => t.id === tabId);
    if (!tab || tab.kind !== "text") return false;
    if (ctx.savingTabIds.has(tabId)) return false;

    const isActive = ctx.activeTabId === tab.id;
    if (isActive) {
      tab.state = ctx.editorView.state;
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
            ctx.pendingRemoteConflictTabId = tab.id;
            ctx.remoteSaveConflictDesc.textContent = `服务器 [${tab.remote.siteLabel}] 上的 “${tab.remote.remotePath}” 自打开后已被他人修改，请选择操作：`;
            ctx.remoteSaveConflictModal.classList.remove("hidden");
            return false;
          }
        } catch {
          // stat 失败时继续尝试回传（触发自动重连或明确报错）
        }
      }

      const savedDoc = tab.state.doc;
      const content = savedDoc.toString();
      ctx.savingTabIds.add(tabId);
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

        const latestState = ctx.activeTabId === tab.id ? ctx.editorView.state : tab.state;
        if (latestState.doc === savedDoc) {
          tab.dirty = false;
          cancelDraftTimer(tab.id);
          void clearDraft(tab.draftId);
        }
        if (tab.path && hasHighlights(latestState)) {
          saveHighlightsForPath(tab.path, latestState);
          schedulePortableStoreSync();
        }
        if (ctx.activeTabId === tab.id) {
          ctx.updateStatusBar();
        }
        ctx.renderTabs();
        showToast(`已回传保存至 [${tab.remote.siteLabel}] ${tab.title}`, "success", 2000);
        return true;
      } catch (err) {
        console.error("保存远程文件失败:", tab.remote.remotePath, err);
        showToast(`保存远程文件失败：${formatError(err)}`, "error");
        return false;
      } finally {
        ctx.savingTabIds.delete(tabId);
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
        const diskMeta = await statFile(targetPath);
        if (
          diskMeta.exists &&
          (diskMeta.mtime_ms !== tab.diskMtimeMs ||
            (tab.diskSizeBytes !== null && diskMeta.size_bytes !== tab.diskSizeBytes))
        ) {
          ctx.openConfirmModal(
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

    ctx.savingTabIds.add(tabId);
    try {
      const newMeta = await writeTextFile(targetPath, content, tab.encoding, tab.eol);
      tab.remote = undefined;
      tab.path = targetPath;
      tab.title = targetPath.split(/[\\/]/).pop() || targetPath;
      tab.fileType = detectFileTypeFromName(targetPath);
      tab.diskMtimeMs = newMeta?.mtime_ms ?? tab.diskMtimeMs;
      tab.diskSizeBytes = newMeta?.size_bytes ?? tab.diskSizeBytes;
      tab.externalAlertedMtimeMs = null;

      // 若保存期间文档未再次被修改，才清除 dirty 标记与崩溃草稿
      const latestState = ctx.activeTabId === tab.id ? ctx.editorView.state : tab.state;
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
      if (ctx.activeTabId === tab.id) {
        ctx.ensureLangForTab(tab);
        ctx.updateStatusBar();
      }
      ctx.renderTabs();
      ctx.recordRecentFile(targetPath);
      ctx.saveSession();
      return true;
    } catch (err) {
      console.error("保存文件失败:", targetPath, err);
      showToast(`保存失败：${formatError(err)}`, "error");
      return false;
    } finally {
      ctx.savingTabIds.delete(tabId);
    }
  }

  async function saveCurrentTab(forceSaveAs = false): Promise<boolean> {
    const tab = ctx.getActiveTab();
    if (!tab || tab.kind !== "text") return false;
    return ctx.saveTabById(tab.id, forceSaveAs);
  }

  async function saveAllTabs(): Promise<boolean> {
    const current = ctx.getActiveTab();
    if (current && current.kind === "text") current.state = ctx.editorView.state;
    let allOk = true;
    for (const tab of [...ctx.tabs]) {
      if (tab.kind !== "text" || !tab.dirty) continue;
      if (!tab.path) {
        ctx.switchTab(tab.id);
      }
      const ok = await ctx.saveTabById(tab.id, false);
      if (!ok) allOk = false;
    }
    ctx.renderTabs();
    ctx.updateStatusBar();
    return allOk;
  }

  function clearTabTimers(tabId: number) {
    cancelDraftTimer(tabId);
    const autoTimer = ctx.autoSaveTimers.get(tabId);
    if (autoTimer !== undefined) {
      window.clearTimeout(autoTimer);
      ctx.autoSaveTimers.delete(tabId);
    }
    const hlTimer = ctx.highlightSaveTimers.get(tabId);
    if (hlTimer !== undefined) {
      window.clearTimeout(hlTimer);
      ctx.highlightSaveTimers.delete(tabId);
    }
  }

  function scheduleAutoSave(tabId: number) {
    if (!ctx.autoSaveEnabled) return;
    const tab = ctx.tabs.find((t) => t.id === tabId);
    // 远程 SFTP 文件默认关闭自动保存，需手动 Ctrl+S 回传以防误改线上文件
    if (!tab || tab.kind !== "text" || !tab.path || tab.remote) return;
    // 大文件关闭自动保存（全文写盘），手动 Ctrl+S 不受影响
    if (!largeFilePolicy(tab.largeFile?.level ?? "normal").autoSave) return;
    const prev = ctx.autoSaveTimers.get(tabId);
    if (prev !== undefined) window.clearTimeout(prev);
    const timer = window.setTimeout(() => {
      ctx.autoSaveTimers.delete(tabId);
      const target = ctx.tabs.find((t) => t.id === tabId);
      if (ctx.autoSaveEnabled && target?.kind === "text" && target.path && !target.remote && target.dirty) {
        void ctx.saveTabById(tabId, false);
      }
    }, ctx.autoSaveDelayMs);
    ctx.autoSaveTimers.set(tabId, timer);
  }

  ctx.getRecentFiles = getRecentFiles;
  ctx.recordRecentFile = recordRecentFile;
  ctx.renderRecentMenu = renderRecentMenu;
  ctx.ensureImageTabLoaded = ensureImageTabLoaded;
  ctx.ensurePdfTabLoaded = ensurePdfTabLoaded;
  ctx.navigateSiblingImage = navigateSiblingImage;
  ctx.reloadTabFromDisk = reloadTabFromDisk;
  ctx.checkExternalModification = checkExternalModification;
  ctx.openFileByPath = openFileByPath;
  ctx.openFileDialog = openFileDialog;
  ctx.saveTabById = saveTabById;
  ctx.saveCurrentTab = saveCurrentTab;
  ctx.saveAllTabs = saveAllTabs;
  ctx.clearTabTimers = clearTabTimers;
  ctx.scheduleAutoSave = scheduleAutoSave;
}

export function initDropHandlers(ctx: AppContext): void {
  Object.assign(ctx, queryDropOverlayDom());
  if (!isTauriRuntime()) {
    window.addEventListener("dragenter", (e) => {
      if (e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
        ctx.dragCounter++;
        ctx.dropOverlay.classList.remove("hidden");
      }
    });
    window.addEventListener("dragover", (e) => {
      if (e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
      }
    });
    window.addEventListener("dragleave", () => {
      if (ctx.dragCounter > 0) ctx.dragCounter--;
      if (ctx.dragCounter === 0) ctx.dropOverlay.classList.add("hidden");
    });
    window.addEventListener("drop", async (e) => {
      ctx.dragCounter = 0;
      ctx.dropOverlay.classList.add("hidden");
      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;
      e.preventDefault();
      for (const file of Array.from(files)) {
        if (isPdfFile(file.name) || file.type === "application/pdf") {
          const data = await file.arrayBuffer();
          ctx.createPdfTab(file.name, null, { data, sizeBytes: file.size });
        } else if (isImageFile(file.name) || file.type.startsWith("image/")) {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ""));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
          });
          ctx.createImageTab(file.name, null, {
            dataUrl,
            sizeBytes: file.size,
            mime: file.type || "image/png",
          });
        } else {
          if (
            classifyLargeFile(file.size, 0) === "huge" &&
            !window.confirm(
              `“${file.name}”大小为 ${formatBytes(file.size)}，打开可能较慢且将进入超大文件模式。是否继续打开？`
            )
          ) {
            continue;
          }
          const text = await file.text();
          ctx.createNewTab(file.name, null, text, "UTF-8", detectFileTypeFromName(file.name), undefined, undefined, {
            sizeBytes: file.size,
          });
        }
      }
    });
  }
}
