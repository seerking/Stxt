// SFTP 工作区拆分模块：双栏渲染、目录加载、选择、双击导航与同步浏览、分隔条与栏间拖拽。
// 由 sftpPanel.ts 机械拆分而来（纯重构，逻辑原样）；跨模块调用经 ctx.actions 晚绑定。
import { formatFileSize, isImageFile } from "../imageViewer";
import { sftpApi } from "../sftpClient";
import { formatError, showToast } from "../toast";
import { LocalEntry, RemoteEntry, SftpTabState, filterAndSortEntries, formatDateTime, formatOctalMode, isLikelyBinaryFile, joinLocalPath, joinRemotePath } from "../sftpTypes";
import { SftpContext } from "./context";

export function createPanes(ctx: SftpContext) {
  function bindDividerResize(): void {
    let dragging = false;
    ctx.divider.addEventListener("mousedown", (e) => {
      e.preventDefault();
      dragging = true;
      document.body.style.cursor = "col-resize";
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const rect = ctx.splitWrap.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = Math.max(22, Math.min(78, ((e.clientX - rect.left) / rect.width) * 100));
      ctx.localCol.style.flex = `0 0 ${pct}%`;
      ctx.remoteCol.style.flex = "1 1 0%";
    });
    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      document.body.style.cursor = "";
    });
  }

  function bindDragDrop(col: HTMLElement, targetPane: "local" | "remote"): void {
    col.addEventListener("dragover", (e) => {
      if (!ctx.dragPayload || ctx.dragPayload.pane === targetPane) return;
      if (targetPane === "remote" && !ctx.activeState?.connected) return;
      e.preventDefault();
      col.classList.add("sftp-drop-target");
    });
    col.addEventListener("dragleave", (e) => {
      if (!col.contains(e.relatedTarget as Node | null)) {
        col.classList.remove("sftp-drop-target");
      }
    });
    col.addEventListener("drop", (e) => {
      col.classList.remove("sftp-drop-target");
      const payload = ctx.dragPayload;
      ctx.dragPayload = null;
      if (!payload || payload.pane === targetPane || !ctx.activeState) return;
      e.preventDefault();
      if (payload.pane === "local" && targetPane === "remote") {
        void ctx.actions.startUpload(payload.paths);
      } else if (payload.pane === "remote" && targetPane === "local") {
        void ctx.actions.startDownload(payload.paths);
      }
    });
  }

  function renderHeader(): void {
    const st = ctx.activeState;
    if (!st) return;
    ctx.connDot.className = `sftp-status-dot ${
      st.connecting ? "connecting" : st.connected ? "connected" : "disconnected"
    }`;
    if (st.connecting) {
      ctx.connLabel.textContent = `正在连接 ${st.username}@${st.host}:${st.port}...`;
    } else if (st.connected) {
      ctx.connLabel.textContent = `${st.siteLabel} (${st.username}@${st.host}:${st.port})`;
    } else if (st.host) {
      ctx.connLabel.textContent = `已断开 · ${st.siteLabel} (${st.host}:${st.port})`;
    } else {
      ctx.connLabel.textContent = "未连接服务器";
    }
    ctx.btnDisconnect.classList.toggle("hidden", !st.connected);
    ctx.btnReconnect.classList.toggle("hidden", st.connected || !st.host || st.connecting);
    ctx.btnUpload.disabled = !st.connected;
    ctx.btnDownload.disabled = !st.connected;
    ctx.cb.onStatusChanged();
  }

  async function loadLocalRoots(): Promise<void> {
    try {
      ctx.localRoots = await sftpApi.localRoots();
      ctx.localRootsSel.innerHTML = "";
      for (const r of ctx.localRoots) {
        const opt = document.createElement("option");
        opt.value = r.path;
        opt.textContent = r.label;
        ctx.localRootsSel.appendChild(opt);
      }
    } catch {
      ctx.localRoots = [];
    }
  }

  async function loadLocalDir(st: SftpTabState, path: string, preserveSelection = false): Promise<void> {
    try {
      const listing = await sftpApi.localListDir(path, st.showHidden);
      st.localDir = listing.cwd;
      st.localParent = listing.parent;
      st.localEntries = listing.entries;
      if (!preserveSelection) {
        st.localSelected.clear();
        st.localAnchor = null;
      }
      if (ctx.activeState?.sessionId === st.sessionId) {
        renderLocalPane();
      }
    } catch (e) {
      showToast(`读取本地目录失败：${formatError(e)}`, "error");
    }
  }

  async function loadRemoteDir(st: SftpTabState, path: string, preserveSelection = false): Promise<void> {
    if (!st.connected) return;
    try {
      const listing = await sftpApi.listDir(st.sessionId, path, st.showHidden);
      st.remoteDir = listing.cwd;
      st.remoteParent = listing.parent;
      st.remoteEntries = listing.entries;
      if (!preserveSelection) {
        st.remoteSelected.clear();
        st.remoteAnchor = null;
      }
      if (ctx.activeState?.sessionId === st.sessionId) {
        renderRemotePane();
      }
    } catch (e) {
      showToast(`读取远程目录失败：${formatError(e)}`, "error");
    }
  }

  function renderLocalPane(): void {
    const st = ctx.activeState;
    if (!st) return;
    ctx.localPathInput.value = st.localDir;
    const rows = filterAndSortEntries(
      st.localEntries,
      st.localFilter,
      st.localSortField,
      st.localSortDir
    );
    ctx.localListEl.innerHTML = "";

    if (st.localParent) {
      const upRow = document.createElement("div");
      upRow.className = "sftp-row sftp-row-up";
      upRow.innerHTML = `<span class="sftp-cell-name">📁 ..</span><span class="sftp-cell-size"></span><span class="sftp-cell-mtime">上级目录</span>`;
      upRow.ondblclick = () => void navigateLocalUp();
      ctx.localListEl.appendChild(upRow);
    }

    if (rows.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-empty-state";
      empty.textContent = st.localFilter ? "没有匹配的本地文件" : "空目录";
      ctx.localListEl.appendChild(empty);
    } else {
      for (const entry of rows) {
        const el = buildLocalRow(st, entry, rows);
        ctx.localListEl.appendChild(el);
      }
    }
    ctx.localFootEl.textContent = `共 ${rows.length} 项${st.localSelected.size > 0 ? ` · 已选 ${st.localSelected.size} 项` : ""}`;
  }

  function buildLocalRow(st: SftpTabState, entry: LocalEntry, visibleRows: LocalEntry[]): HTMLElement {
    const row = document.createElement("div");
    row.className = `sftp-row${st.localSelected.has(entry.path) ? " selected" : ""}${entry.is_hidden ? " hidden-entry" : ""}`;
    row.draggable = true;

    const icon = entry.is_dir ? "📁" : isImageFile(entry.name) ? "🖼️" : "📄";
    const nameEl = document.createElement("span");
    nameEl.className = "sftp-cell-name";
    nameEl.title = entry.path;
    nameEl.textContent = `${icon} ${entry.name}${entry.is_symlink ? " ↪" : ""}`;

    const sizeEl = document.createElement("span");
    sizeEl.className = "sftp-cell-size";
    sizeEl.textContent = entry.is_dir ? "—" : formatFileSize(entry.size_bytes);

    const timeEl = document.createElement("span");
    timeEl.className = "sftp-cell-mtime";
    timeEl.textContent = formatDateTime(entry.mtime_ms);

    row.append(nameEl, sizeEl, timeEl);

    row.onclick = (e) => {
      applySelection(st.localSelected, visibleRows.map((r) => r.path), entry.path, e, (a) => {
        st.localAnchor = a;
      }, st.localAnchor);
      renderLocalPane();
    };

    row.ondblclick = () => void handleLocalDoubleClick(st, entry);

    row.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!st.localSelected.has(entry.path)) {
        st.localSelected.clear();
        st.localSelected.add(entry.path);
        st.localAnchor = entry.path;
        renderLocalPane();
      }
      ctx.actions.showLocalContextMenu(e.clientX, e.clientY, entry);
    };

    row.ondragstart = (e) => {
      if (!st.localSelected.has(entry.path)) {
        st.localSelected.clear();
        st.localSelected.add(entry.path);
        renderLocalPane();
      }
      ctx.dragPayload = { pane: "local", paths: Array.from(st.localSelected) };
      e.dataTransfer?.setData("text/plain", entry.path);
    };
    row.ondragend = () => {
      ctx.dragPayload = null;
      ctx.localCol.classList.remove("sftp-drop-target");
      ctx.remoteCol.classList.remove("sftp-drop-target");
    };

    return row;
  }

  function renderRemotePane(): void {
    const st = ctx.activeState;
    if (!st) return;
    ctx.remotePathInput.value = st.connected ? st.remoteDir : "";
    ctx.remoteListEl.innerHTML = "";

    if (!st.connected) {
      const box = document.createElement("div");
      box.className = "sftp-empty-connect";
      const msg = document.createElement("p");
      msg.textContent = st.connecting ? "正在建立 SFTP 安全连接..." : "尚未连接到远程服务器";
      box.appendChild(msg);
      if (!st.connecting) {
        const btn = document.createElement("button");
        btn.className = "tool-btn primary";
        btn.type = "button";
        btn.textContent = "打开站点管理器 / 快速连接";
        btn.onclick = () => void ctx.actions.openConnectModal();
        box.appendChild(btn);
      }
      ctx.remoteListEl.appendChild(box);
      ctx.remoteFootEl.textContent = st.connecting ? "连接中..." : "未连接";
      return;
    }

    const rows = filterAndSortEntries(
      st.remoteEntries,
      st.remoteFilter,
      st.remoteSortField,
      st.remoteSortDir
    );

    if (st.remoteParent) {
      const upRow = document.createElement("div");
      upRow.className = "sftp-row sftp-row-remote sftp-row-up";
      upRow.innerHTML = `<span class="sftp-cell-name">📁 ..</span><span class="sftp-cell-size"></span><span class="sftp-cell-mtime">上级目录</span><span class="sftp-cell-perm"></span>`;
      upRow.ondblclick = () => void navigateRemoteUp();
      ctx.remoteListEl.appendChild(upRow);
    }

    if (rows.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-empty-state";
      empty.textContent = st.remoteFilter ? "没有匹配的远程文件" : "空目录";
      ctx.remoteListEl.appendChild(empty);
    } else {
      for (const entry of rows) {
        ctx.remoteListEl.appendChild(buildRemoteRow(st, entry, rows));
      }
    }
    ctx.remoteFootEl.textContent = `共 ${rows.length} 项${st.remoteSelected.size > 0 ? ` · 已选 ${st.remoteSelected.size} 项` : ""}`;
  }

  function buildRemoteRow(st: SftpTabState, entry: RemoteEntry, visibleRows: RemoteEntry[]): HTMLElement {
    const row = document.createElement("div");
    row.className = `sftp-row sftp-row-remote${st.remoteSelected.has(entry.path) ? " selected" : ""}${entry.is_hidden ? " hidden-entry" : ""}`;
    row.draggable = true;

    const icon = entry.is_dir ? "📁" : isImageFile(entry.name) ? "🖼️" : "📄";
    const nameEl = document.createElement("span");
    nameEl.className = "sftp-cell-name";
    nameEl.title = `${entry.path}${entry.owner ? ` (${entry.owner})` : ""}`;
    nameEl.textContent = `${icon} ${entry.name}${entry.is_symlink ? " ↪" : ""}`;

    const sizeEl = document.createElement("span");
    sizeEl.className = "sftp-cell-size";
    sizeEl.textContent = entry.is_dir ? "—" : formatFileSize(entry.size_bytes);

    const timeEl = document.createElement("span");
    timeEl.className = "sftp-cell-mtime";
    timeEl.textContent = formatDateTime(entry.mtime_ms);

    const permEl = document.createElement("span");
    permEl.className = "sftp-cell-perm";
    permEl.title = `${entry.perm_string} (${formatOctalMode(entry.permissions)})`;
    permEl.textContent = `${formatOctalMode(entry.permissions)} ${entry.perm_string}`;

    row.append(nameEl, sizeEl, timeEl, permEl);

    row.onclick = (e) => {
      applySelection(st.remoteSelected, visibleRows.map((r) => r.path), entry.path, e, (a) => {
        st.remoteAnchor = a;
      }, st.remoteAnchor);
      renderRemotePane();
    };

    row.ondblclick = () => void handleRemoteDoubleClick(st, entry);

    row.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!st.remoteSelected.has(entry.path)) {
        st.remoteSelected.clear();
        st.remoteSelected.add(entry.path);
        st.remoteAnchor = entry.path;
        renderRemotePane();
      }
      ctx.actions.showRemoteContextMenu(e.clientX, e.clientY, entry);
    };

    row.ondragstart = (e) => {
      if (!st.remoteSelected.has(entry.path)) {
        st.remoteSelected.clear();
        st.remoteSelected.add(entry.path);
        renderRemotePane();
      }
      ctx.dragPayload = { pane: "remote", paths: Array.from(st.remoteSelected) };
      e.dataTransfer?.setData("text/plain", entry.path);
    };
    row.ondragend = () => {
      ctx.dragPayload = null;
      ctx.localCol.classList.remove("sftp-drop-target");
      ctx.remoteCol.classList.remove("sftp-drop-target");
    };

    return row;
  }

  function applySelection(
    selected: Set<string>,
    orderedPaths: string[],
    clickedPath: string,
    e: MouseEvent,
    setAnchor: (p: string) => void,
    currentAnchor: string | null
  ): void {
    if (e.shiftKey && currentAnchor) {
      const a = orderedPaths.indexOf(currentAnchor);
      const b = orderedPaths.indexOf(clickedPath);
      if (a !== -1 && b !== -1) {
        const [start, end] = a < b ? [a, b] : [b, a];
        if (!e.ctrlKey && !e.metaKey) selected.clear();
        for (let i = start; i <= end; i++) selected.add(orderedPaths[i]);
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      if (selected.has(clickedPath)) {
        selected.delete(clickedPath);
      } else {
        selected.add(clickedPath);
        setAnchor(clickedPath);
      }
      return;
    }
    selected.clear();
    selected.add(clickedPath);
    setAnchor(clickedPath);
  }

  async function handleLocalDoubleClick(st: SftpTabState, entry: LocalEntry): Promise<void> {
    if (entry.is_dir) {
      await loadLocalDir(st, entry.path);
      if (st.syncBrowsing && st.connected) {
        await trySyncRemoteSubdir(st, entry.name);
      }
      return;
    }
    if (ctx.cb.getDoubleClickAction() === "transfer") {
      if (!st.connected) {
        showToast("请先连接远程服务器后再上传", "warn");
        return;
      }
      await ctx.actions.startUpload([entry.path]);
    } else {
      await ctx.cb.onOpenLocalFile(entry.path);
    }
  }

  async function handleRemoteDoubleClick(st: SftpTabState, entry: RemoteEntry): Promise<void> {
    if (entry.is_dir) {
      await loadRemoteDir(st, entry.path);
      if (st.syncBrowsing && st.localDir) {
        await trySyncLocalSubdir(st, entry.name);
      }
      return;
    }
    if (ctx.cb.getDoubleClickAction() === "transfer") {
      await ctx.actions.startDownload([entry.path]);
      return;
    }
    if (isLikelyBinaryFile(entry.name)) {
      const ok = await ctx.actions.confirmAction(
        "下载二进制文件",
        `“${entry.name}”不是常见的文本或图片文件，是否直接下载到当前本地目录？`,
        "下载到本地"
      );
      if (ok) {
        await ctx.actions.startDownload([entry.path]);
      }
      return;
    }
    await ctx.cb.onOpenRemoteFile(st.sessionId, st.siteLabel, entry.path, entry.name);
  }

  async function navigateLocalUp(): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.localParent) return;
    await loadLocalDir(st, st.localParent);
    if (st.syncBrowsing && st.connected && st.remoteParent) {
      await loadRemoteDir(st, st.remoteParent);
    }
  }

  async function navigateRemoteUp(): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.connected || !st.remoteParent) return;
    await loadRemoteDir(st, st.remoteParent);
    if (st.syncBrowsing && st.localParent) {
      await loadLocalDir(st, st.localParent);
    }
  }

  async function trySyncRemoteSubdir(st: SftpTabState, dirName: string): Promise<void> {
    const target = joinRemotePath(st.remoteDir, dirName);
    try {
      const meta = await sftpApi.stat(st.sessionId, target);
      if (meta.exists && meta.is_dir) {
        await loadRemoteDir(st, target);
      } else {
        showToast(`同步浏览：远端不存在同名目录 “${dirName}”`, "warn", 2200);
      }
    } catch {
      showToast(`同步浏览：无法访问远端目录 “${dirName}”`, "warn", 2200);
    }
  }

  async function trySyncLocalSubdir(st: SftpTabState, dirName: string): Promise<void> {
    const target = joinLocalPath(st.localDir, dirName);
    try {
      await loadLocalDir(st, target);
    } catch {
      showToast(`同步浏览：本地不存在同名目录 “${dirName}”`, "warn", 2200);
    }
  }

  return { bindDividerResize, bindDragDrop, renderHeader, loadLocalRoots, loadLocalDir, loadRemoteDir, renderLocalPane, buildLocalRow, renderRemotePane, buildRemoteRow, applySelection, handleLocalDoubleClick, handleRemoteDoubleClick, navigateLocalUp, navigateRemoteUp, trySyncRemoteSubdir, trySyncLocalSubdir };
}
