// 标签页：渲染、切换、新建（文本/图片/SFTP/远程）与文件类型切换。
import { buildUntitledTitle, cachedLangExtension, detectFileTypeFromName, replaceUntitledExtension } from "../fileTypes";
import type { FileTypeId } from "../fileTypes";
import { createDefaultImageData, isImageFile } from "../imageViewer";
import { createDefaultPdfData, isPdfFile, PDF_ZOOM_STORAGE_KEY } from "../pdfFile";
import type { PdfTabData } from "../pdfFile";
import type { ImageTabData } from "../imageViewer";
import { sftpApi } from "../sftpClient";
import { createInitialSftpTabState, makeRemoteVirtualPath } from "../sftpTypes";
import type { RemoteTabSource } from "../sftpTypes";
import { formatError, showToast } from "../toast";
import { classifyLargeFile, formatBytes, inspectLargeFile, isLargeFile, largeFileNotice, largeFilePolicy } from "../largeFile";
import { ask } from "@tauri-apps/plugin-dialog";
import type { AppContext } from "./context";
import type { EolMode, TabItem, ViewMode } from "./types";
import { defaultEolForPlatform, resolveEol } from "./utils";
import { editorThemeExtension } from "./editorTheme";
import { tabCopyPath, tabFileName, tabMenuAvailability } from "../tabContext";
import { EditorView } from "@codemirror/view";

export function registerTabs(ctx: AppContext): void {
  function getActiveTab(): TabItem | undefined {
    return ctx.tabs.find((t) => t.id === ctx.activeTabId);
  }

  function renderTabs() {
    ctx.tabsContainer.innerHTML = "";
    for (const tab of ctx.tabs) {
      const el = document.createElement("div");
      el.className = `tab-item${tab.id === ctx.activeTabId ? " active" : ""}${tab.kind === "sftp" ? " tab-sftp" : ""}${tab.remote ? " tab-remote" : ""}`;
      el.setAttribute("role", "tab");
      el.setAttribute("aria-selected", tab.id === ctx.activeTabId ? "true" : "false");
      el.setAttribute("aria-label", tab.dirty ? `${tab.title}（未保存）` : tab.title);
      el.setAttribute("aria-haspopup", "menu");
      el.dataset.tabId = String(tab.id);
      el.title = tab.remote
        ? `${tab.remote.siteLabel}:${tab.remote.remotePath}`
        : tab.path ?? tab.title;
      el.tabIndex = tab.id === ctx.activeTabId ? 0 : -1;
      el.onclick = () => ctx.switchTab(tab.id);
      el.onkeydown = (e) => {
        if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
          e.preventDefault();
          const rect = el.getBoundingClientRect();
          ctx.openTabContextMenu(tab.id, rect.left, rect.bottom + 4);
        } else if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          ctx.switchTab(tab.id);
        } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
          e.preventDefault();
          const idx = ctx.tabs.findIndex((t) => t.id === tab.id);
          const next =
            e.key === "Home" ? 0
            : e.key === "End" ? ctx.tabs.length - 1
            : (idx + (e.key === "ArrowRight" ? 1 : -1) + ctx.tabs.length) % ctx.tabs.length;
          ctx.switchTab(ctx.tabs[next].id);
          ctx.tabsContainer.querySelector<HTMLElement>(".tab-item.active")?.focus();
        }
      };
      el.onmousedown = (e) => {
        if (e.button === 1) {
          e.preventDefault();
          ctx.closeTab(tab.id);
        }
      };
      el.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        ctx.openTabContextMenu(tab.id, e.clientX, e.clientY);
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
      closeBtn.setAttribute("aria-label", `关闭标签 ${tab.title}`);
      closeBtn.innerHTML =
        '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
      closeBtn.onclick = (e) => {
        e.stopPropagation();
        ctx.closeTab(tab.id);
      };
      el.appendChild(closeBtn);

      ctx.tabsContainer.appendChild(el);
    }
  }

  function switchTab(id: number) {
    // 阅读模式中切走标签：先退出沉浸态（同步拆除外壳）再切换
    if (ctx.readingModeActive && id !== ctx.activeTabId) {
      void ctx.exitReadingMode(false);
    }
    const current = ctx.getActiveTab();
    if (current && current.kind === "text") {
      current.state = ctx.editorView.state;
    }
    const target = ctx.tabs.find((t) => t.id === id);
    if (!target) return;
    ctx.activeTabId = id;
    if (target.kind === "sftp") {
      ctx.renderTabs();
      ctx.applyViewMode("edit", false);
      if (target.sftpState) {
        const state = target.sftpState;
        void ctx.ensureSftpController()
          .then((ctrl) => {
            // 加载期间可能已切走或关闭该标签，只绑定仍激活的标签
            if (ctx.activeTabId === target.id && ctx.tabs.includes(target)) {
              return ctrl.bindTab(state);
            }
          })
          .catch((err) => showToast(`SFTP 面板加载失败：${formatError(err)}`, "error"));
      }
      return;
    }
    if (target.kind === "pdf") {
      ctx.renderTabs();
      ctx.applyViewMode("edit", false);
      void ctx.ensurePdfTabLoaded(target);
      return;
    }
    if (target.kind === "image") {
      ctx.renderTabs();
      ctx.applyViewMode("edit", false);
      if (target.imageData) {
        ctx.imageViewer.bindTab(target.imageData);
      }
      void ctx.ensureImageTabLoaded(target);
      return;
    }
    ctx.editorView.setState(target.state);
    ctx.editorView.dispatch({
      effects: [
        ctx.themeCompartment.reconfigure(editorThemeExtension(ctx.isDark)),
        ctx.wrapCompartment.reconfigure(
          largeFilePolicy(target.largeFile?.level ?? "normal").wordWrap && ctx.wordWrapEnabled
            ? EditorView.lineWrapping
            : []
        ),
      ],
    });
    ctx.renderTabs();
    ctx.updateStatusBar();
    ctx.ensureLangForTab(target);
    ctx.applyViewMode(target.viewMode, target.viewMode !== "md-read");
    void ctx.checkExternalModification(target);
  }

  function createNewTab(
    title?: string,
    path: string | null = null,
    content = "",
    encoding = ctx.defaultNewEncoding,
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
    const id = ctx.nextTabId++;
    const resolvedType: FileTypeId = fileType ?? detectFileTypeFromName(path || title);
    const resolvedTitle = title ?? buildUntitledTitle(resolvedType, ctx.tabs.map((t) => t.title));
    const largeFile = inspectLargeFile(content, diskMeta?.sizeBytes);
    const state = ctx.createEditorState(content, path, resolvedType, largeFile);
    let viewMode: ViewMode =
      initialViewMode ??
      (resolvedType === "md" && path !== null && ctx.mdDefaultReader ? "md-read" : "edit");
    // 超大文件禁用预览渲染，强制编辑模式；大文件预览改手动刷新（见 editor/viewMode）
    if (largeFilePolicy(largeFile.level).preview === "disabled") viewMode = "edit";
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
      largeFile,
      remote: diskMeta?.remote,
    };
    ctx.tabs.push(tab);
    ctx.switchTab(id);
    if (isLargeFile(largeFile)) {
      showToast(largeFileNotice(largeFile), "warn", 6000);
    }
    return tab;
  }

  function createNewTabByType(typeId: FileTypeId) {
    const title = buildUntitledTitle(typeId, ctx.tabs.map((t) => t.title));
    const viewMode: ViewMode = typeId === "md" ? "md-split" : "edit";
    ctx.createNewTab(title, null, "", ctx.defaultNewEncoding, typeId, viewMode);
  }

  function setActiveTabFileType(typeId: FileTypeId) {
    const tab = ctx.getActiveTab();
    if (!tab || tab.kind !== "text") return;
    tab.fileType = typeId;
    if (!tab.path) {
      const otherTitles = ctx.tabs.filter((t) => t.id !== tab.id).map((t) => t.title);
      tab.title = replaceUntitledExtension(tab.title, typeId, otherTitles);
    }
    ctx.editorView.dispatch({
      effects: ctx.langCompartment.reconfigure(
        largeFilePolicy(tab.largeFile?.level ?? "normal").syntaxHighlight
          ? cachedLangExtension(typeId)
          : []
      ),
    });
    tab.state = ctx.editorView.state;
    ctx.ensureLangForTab(tab);
    ctx.renderTabs();
    ctx.updateStatusBar();
    if (tab.viewMode !== "edit") {
      ctx.updatePreview();
    }
  }

  function createImageTab(
    title: string,
    path: string | null,
    initialData?: Partial<ImageTabData>,
    activate = true,
    remote?: RemoteTabSource
  ): TabItem {
    const id = ctx.nextTabId++;
    const imageData = { ...createDefaultImageData(), bgMode: ctx.defaultImageBg, ...initialData };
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
      state: ctx.createEditorState("", null, "txt"),
      diskMtimeMs: null,
      diskSizeBytes: null,
      externalAlertedMtimeMs: null,
      imageData,
      remote,
    };
    ctx.tabs.push(tab);
    if (activate) {
      ctx.switchTab(id);
    } else {
      ctx.renderTabs();
    }
    return tab;
  }

  function createPdfTab(
    title: string,
    path: string | null,
    initialData?: Partial<PdfTabData>,
    activate = true,
    remote?: RemoteTabSource
  ): TabItem {
    const id = ctx.nextTabId++;
    // 沿用上次的缩放偏好（适应宽度/百分比），无记录默认适应宽度
    let zoomPref: Partial<PdfTabData> = {};
    try {
      const raw = localStorage.getItem(PDF_ZOOM_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { fitWidth?: boolean; scale?: number };
        if (typeof parsed.fitWidth === "boolean") zoomPref.fitWidth = parsed.fitWidth;
        if (typeof parsed.scale === "number" && parsed.scale > 0) zoomPref.scale = parsed.scale;
      }
    } catch {
      // 偏好损坏时用默认值
    }
    const pdfData = { ...createDefaultPdfData(), ...zoomPref, ...initialData };
    const tab: TabItem = {
      id,
      draftId: `pdf_${id}`,
      kind: "pdf",
      title,
      path,
      encoding: "PDF",
      eol: defaultEolForPlatform(),
      fileType: "txt",
      dirty: false,
      viewMode: "edit",
      state: ctx.createEditorState("", null, "txt"),
      diskMtimeMs: null,
      diskSizeBytes: null,
      externalAlertedMtimeMs: null,
      pdfData,
      remote,
    };
    ctx.tabs.push(tab);
    if (activate) {
      ctx.switchTab(id);
    } else {
      ctx.renderTabs();
    }
    return tab;
  }

  function openSftpTab(autoOpenConnect = true): TabItem {
    const id = ctx.nextTabId++;
    const sessionId = `sftp_${Date.now()}_${id}`;
    const sftpState = createInitialSftpTabState(sessionId, ctx.sftpShowHidden);
    ctx.sftpController?.registerTabState(sftpState);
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
      state: ctx.createEditorState("", null, "txt"),
      diskMtimeMs: null,
      diskSizeBytes: null,
      externalAlertedMtimeMs: null,
      sftpState,
    };
    ctx.tabs.push(tab);
    ctx.switchTab(id);
    if (autoOpenConnect) {
      void ctx.ensureSftpController()
        .then((ctrl) => {
          if (ctx.tabs.includes(tab) && ctx.activeTabId === tab.id) {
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
    const existing = ctx.tabs.find(
      (t) => t.remote?.sessionId === sessionId && t.remote?.remotePath === remotePath
    );
    if (existing) {
      ctx.switchTab(existing.id);
      return;
    }
    const virtualPath = makeRemoteVirtualPath(siteLabel, remotePath);
    const remote: RemoteTabSource = { sessionId, siteLabel, remotePath };
    if (isPdfFile(remotePath, name)) {
      ctx.createPdfTab(name, virtualPath, undefined, true, remote);
      return;
    }
    if (isImageFile(remotePath, name)) {
      ctx.createImageTab(name, virtualPath, undefined, true, remote);
      return;
    }
    try {
      // 超大远程文件打开前确认（stat 失败不阻断，读取后仍会分级降级）
      try {
        const meta = await sftpApi.stat(sessionId, remotePath);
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
      const res = await sftpApi.readTextFile(sessionId, remotePath);
      if (res.detected_image_mime) {
        ctx.createImageTab(name, virtualPath, undefined, true, remote);
        return;
      }
      ctx.createNewTab(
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


  /* ---------------- 标签页右键菜单 ---------------- */
  let tabMenuEl: HTMLElement | null = null;
  let tabMenuReturnFocusId: number | null = null;

  function closeTabContextMenu(restoreFocus = false) {
    if (!tabMenuEl) return;
    tabMenuEl.remove();
    tabMenuEl = null;
    document.removeEventListener("mousedown", onTabMenuOutside, true);
    window.removeEventListener("resize", onTabMenuDismiss);
    window.removeEventListener("blur", onTabMenuDismiss);
    if (restoreFocus && tabMenuReturnFocusId !== null) {
      ctx.tabsContainer
        .querySelector<HTMLElement>(`[data-tab-id="${tabMenuReturnFocusId}"]`)
        ?.focus();
    }
    tabMenuReturnFocusId = null;
  }

  function onTabMenuOutside(e: MouseEvent) {
    if (tabMenuEl && !tabMenuEl.contains(e.target as Node)) {
      closeTabContextMenu(false);
    }
  }
  function onTabMenuDismiss() {
    closeTabContextMenu(false);
  }

  async function copyTabText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已复制${label}：${text}`, "info", 2000);
    } catch {
      showToast(`复制${label}失败`, "error");
    }
  }

  function openTabContextMenu(tabId: number, x: number, y: number) {
    closeTabContextMenu(false);
    ctx.closeMenubar();
    ctx.closeNewTabTypeMenu();
    const idx = ctx.tabs.findIndex((t) => t.id === tabId);
    const tab = ctx.tabs[idx];
    if (!tab) return;
    const avail = tabMenuAvailability({
      tab,
      index: idx,
      total: ctx.tabs.length,
      hasClosed: ctx.closedTabs.length > 0,
    });
    const lastClosed = ctx.closedTabs[ctx.closedTabs.length - 1];

    interface Item {
      label: string;
      shortcut?: string;
      enabled: boolean;
      danger?: boolean;
      sep?: boolean;
      run?: () => void;
    }
    const items: Item[] = [
      { label: "关闭标签", shortcut: "Ctrl+W", enabled: avail.close, run: () => ctx.closeTab(tab.id) },
      { label: "关闭其他标签", enabled: avail.closeOthers, run: () => ctx.closeOtherTabs(tab.id) },
      { label: "关闭右侧标签", enabled: avail.closeRight, run: () => ctx.closeTabsToRight(tab.id) },
      { label: "关闭全部标签", enabled: avail.closeAll, run: () => ctx.closeAllTabs() },
      { label: "", enabled: false, sep: true },
      {
        label: lastClosed ? `重开已关闭标签（${lastClosed.title}）` : "重开已关闭标签",
        shortcut: "Ctrl+Shift+T",
        enabled: avail.reopenClosed,
        run: () => void ctx.reopenClosedTab(),
      },
      { label: "", enabled: false, sep: true },
      {
        label: "在资源管理器中定位",
        enabled: avail.reveal,
        run: () => {
          if (tab.path) {
            void sftpApi
              .localReveal(tab.path)
              .catch((e) => showToast(`定位失败：${formatError(e)}`, "error"));
          }
        },
      },
      {
        label: tab.remote ? "复制远程路径" : "复制文件路径",
        enabled: avail.copyPath,
        run: () => {
          const p = tabCopyPath(tab);
          if (p) void copyTabText(p, tab.remote ? "远程路径" : "路径");
        },
      },
      {
        label: "复制文件名",
        enabled: avail.copyName,
        run: () => void copyTabText(tabFileName(tab), "文件名"),
      },
    ];

    const menu = document.createElement("div");
    menu.className = "dropdown-menu tab-context-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", `标签页菜单：${tab.title}`);
    for (const item of items) {
      if (item.sep) {
        const sep = document.createElement("div");
        sep.className = "dropdown-sep";
        sep.setAttribute("role", "separator");
        menu.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `dropdown-item${item.danger ? " danger" : ""}`;
      btn.setAttribute("role", "menuitem");
      btn.disabled = !item.enabled;
      if (!item.enabled) btn.setAttribute("aria-disabled", "true");
      const label = document.createElement("span");
      label.textContent = item.label;
      btn.appendChild(label);
      if (item.shortcut) {
        const kbd = document.createElement("kbd");
        kbd.textContent = item.shortcut;
        btn.appendChild(kbd);
      }
      btn.onclick = (e) => {
        e.stopPropagation();
        closeTabContextMenu(false);
        item.run?.();
      };
      menu.appendChild(btn);
    }
    menu.addEventListener("keydown", (e) => {
      const btns = Array.from(
        menu.querySelectorAll<HTMLButtonElement>(".dropdown-item:not(:disabled)")
      );
      const cur = btns.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeTabContextMenu(true);
      } else if (e.key === "Tab") {
        closeTabContextMenu(true);
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        const next =
          e.key === "Home" ? 0
          : e.key === "End" ? btns.length - 1
          : (cur + (e.key === "ArrowDown" ? 1 : -1) + btns.length) % btns.length;
        btns[next]?.focus();
      }
    });
    document.body.appendChild(menu);
    tabMenuEl = menu;
    tabMenuReturnFocusId = tabId;
    const mw = menu.offsetWidth || 240;
    const mh = menu.offsetHeight || 320;
    menu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - mw - 6))}px`;
    menu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - mh - 6))}px`;
    document.addEventListener("mousedown", onTabMenuOutside, true);
    window.addEventListener("resize", onTabMenuDismiss);
    window.addEventListener("blur", onTabMenuDismiss);
    menu.querySelector<HTMLButtonElement>(".dropdown-item:not(:disabled)")?.focus();
  }

  ctx.getActiveTab = getActiveTab;
  ctx.renderTabs = renderTabs;
  ctx.switchTab = switchTab;
  ctx.createNewTab = createNewTab;
  ctx.createNewTabByType = createNewTabByType;
  ctx.setActiveTabFileType = setActiveTabFileType;
  ctx.createImageTab = createImageTab;
  ctx.createPdfTab = createPdfTab;
  ctx.openSftpTab = openSftpTab;
  ctx.openRemoteFile = openRemoteFile;
  ctx.openTabContextMenu = openTabContextMenu;
  ctx.closeTabContextMenu = closeTabContextMenu;

  let sshWsController: import("../sshWorkspace").SshWorkspaceController | null = null;
  const btnSshToolbar = document.getElementById("btn-ssh-terminal");
  if (btnSshToolbar) {
    btnSshToolbar.onclick = () => {
      const existing = ctx.tabs.find((t) => t.kind === "ssh");
      if (existing) {
        ctx.switchTab(existing.id);
        void sshWsController?.refreshSites();
        return;
      }
      const id = ctx.nextTabId++;
      const tab: TabItem = {
        id,
        draftId: `ssh_${id}`,
        kind: "ssh",
        title: "SSH 终端",
        path: null,
        encoding: "UTF-8",
        eol: "LF",
        fileType: "txt",
        dirty: false,
        viewMode: "edit",
        state: ctx.createEditorState("", null, "txt"),
        diskMtimeMs: null,
        diskSizeBytes: null,
        externalAlertedMtimeMs: null,
      };
      ctx.tabs.push(tab);
      ctx.switchTab(id);
      if (!sshWsController) {
        void import("../sshWorkspace").then(({ initSshWorkspace }) => {
          sshWsController = initSshWorkspace(ctx.sshPane, {
            onOpenSiteManager: () => {
              void ctx.ensureSftpController().then((ctrl) => ctrl.openConnectModal());
            },
          });
        });
      } else {
        void sshWsController.refreshSites();
      }
    };
  }
  const menuToolsSsh = document.getElementById("menu-tools-ssh");
  if (menuToolsSsh && btnSshToolbar) {
    menuToolsSsh.onclick = () => btnSshToolbar.click();
  }
  const menuToolsSftp = document.getElementById("menu-tools-sftp");
  if (menuToolsSftp) {
    menuToolsSftp.onclick = () => ctx.openSftpTab(true);
  }
}
