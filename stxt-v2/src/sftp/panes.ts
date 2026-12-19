// SFTP 工作区拆分模块：双栏渲染、目录加载、选择、双击导航与同步浏览、分隔条与栏间拖拽。
// 由 sftpPanel.ts 机械拆分而来（纯重构，逻辑原样）；跨模块调用经 ctx.actions 晚绑定。
import { formatFileSize, isImageFile } from "../imageViewer";
import { sftpApi } from "../sftpClient";
import { formatError, showToast } from "../toast";
import { LocalEntry, RemoteEntry, SftpTabState, filterAndSortEntries, formatDateTime, formatOctalMode, isLikelyBinaryFile, joinLocalPath, joinRemotePath } from "../sftpTypes";
import { SftpContext } from "./context";
import {
  SFTP_ROW_HEIGHT,
  computeWindow,
  keyboardSelection,
  moveIndex,
  pageSize,
  scrollTopForIndex,
} from "./virtualList";

// 双栏虚拟滚动视图状态：rows 为过滤+排序后的全量数据（仅数据，不建 DOM），
// DOM 只渲染可视窗口内的行（见 virtualList.ts）。hasUp 表示首行是「..」上级目录行，
// 虚拟行索引 = 条目索引 + (hasUp ? 1 : 0)。key 变化（换目录/筛选/排序）时滚动回顶部，
// 同 key 重渲染（刷新、传输完成等）保留滚动位置与焦点行。
interface PaneView<E> {
  rows: E[];
  paths: string[];
  hasUp: boolean;
  key: string;
  focusIndex: number;
  anchorIndex: number;
  winStart: number;
  winEnd: number;
}

// 线性单色文件图标（内联 SVG，currentColor 描边；文件夹用强调色点缀）。
// 替代彩色 emoji，与工具栏线性图标体系一致；三枚图标共约 0.6kB，gzip 增量可忽略。
const SFTP_ICONS = {
  dir: '<svg class="sftp-file-icon is-dir" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>',
  image: '<svg class="sftp-file-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>',
  file: '<svg class="sftp-file-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>',
} as const;

function sftpEntryIcon(entry: { is_dir: boolean; name: string }): string {
  return entry.is_dir ? SFTP_ICONS.dir : isImageFile(entry.name) ? SFTP_ICONS.image : SFTP_ICONS.file;
}

function fillSftpNameCell(nameEl: HTMLElement, entry: { is_dir: boolean; name: string; is_symlink?: boolean }): void {
  nameEl.innerHTML = sftpEntryIcon(entry);
  const label = document.createElement("span");
  label.className = "sftp-cell-name-text";
  label.textContent = `${entry.name}${entry.is_symlink ? " ↪" : ""}`;
  nameEl.appendChild(label);
}

export function createPanes(ctx: SftpContext) {
  let localView: PaneView<LocalEntry> | null = null;
  let remoteView: PaneView<RemoteEntry> | null = null;
  // 按视图 key 缓存滚动位置：切标签/返回上级目录时恢复，换目录/筛选/排序的新 key 从顶部开始。
  const localScrollCache = new Map<string, number>();
  const remoteScrollCache = new Map<string, number>();
  let scrollRaf = 0;

  function scheduleWindowRender(): void {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      renderLocalWindow();
      renderRemoteWindow();
    });
  }
  ctx.localListEl.addEventListener("scroll", scheduleWindowRender, { passive: true });
  ctx.remoteListEl.addEventListener("scroll", scheduleWindowRender, { passive: true });
  window.addEventListener("resize", scheduleWindowRender);
  ctx.localListEl.addEventListener("keydown", (e) => onListKeydown("local", e));
  ctx.remoteListEl.addEventListener("keydown", (e) => onListKeydown("remote", e));

  function buildUpRow(pane: "local" | "remote"): HTMLElement {
    const upRow = document.createElement("div");
    upRow.className = pane === "remote" ? "sftp-row sftp-row-remote sftp-row-up" : "sftp-row sftp-row-up";
    upRow.setAttribute("role", "option");
    upRow.setAttribute("aria-selected", "false");
    upRow.innerHTML =
      pane === "remote"
        ? `<span class="sftp-cell-name">${SFTP_ICONS.dir}<span class="sftp-cell-name-text">..</span></span><span class="sftp-cell-size"></span><span class="sftp-cell-mtime">上级目录</span><span class="sftp-cell-perm"></span>`
        : `<span class="sftp-cell-name">${SFTP_ICONS.dir}<span class="sftp-cell-name-text">..</span></span><span class="sftp-cell-size"></span><span class="sftp-cell-mtime">上级目录</span>`;
    upRow.ondblclick = () => void (pane === "local" ? navigateLocalUp() : navigateRemoteUp());
    return upRow;
  }

  // 把窗口行渲染进滚动容器：spacer 撑出总高度，window 以 translateY 定位到窗口起点。
  function renderWindowInto<E>(
    listEl: HTMLElement,
    view: PaneView<E>,
    buildRow: (entry: E, index: number) => HTMLElement,
    pane: "local" | "remote"
  ): void {
    const offset = view.hasUp ? 1 : 0;
    const total = view.rows.length + offset;
    const win = computeWindow({
      scrollTop: listEl.scrollTop,
      viewportHeight: listEl.clientHeight,
      total,
    });
    view.winStart = win.start;
    view.winEnd = win.end;
    const spacer = document.createElement("div");
    spacer.className = "sftp-virtual-spacer";
    spacer.style.height = `${win.totalHeight}px`;
    const winEl = document.createElement("div");
    winEl.className = "sftp-virtual-window";
    winEl.style.transform = `translateY(${win.offsetY}px)`;
    for (let vi = win.start; vi < win.end; vi++) {
      if (view.hasUp && vi === 0) {
        winEl.appendChild(buildUpRow(pane));
      } else {
        winEl.appendChild(buildRow(view.rows[vi - offset], vi - offset));
      }
    }
    spacer.appendChild(winEl);
    listEl.replaceChildren(spacer);
  }

  function renderLocalWindow(): void {
    const st = ctx.activeState;
    if (!st || !localView || localView.rows.length === 0) return;
    // 窗口未变化时不重建 DOM，避免滚动中无谓重绘与拖拽源被移除。
    const win = computeWindow({
      scrollTop: ctx.localListEl.scrollTop,
      viewportHeight: ctx.localListEl.clientHeight,
      total: localView.rows.length + (localView.hasUp ? 1 : 0),
    });
    if (win.start === localView.winStart && win.end === localView.winEnd && ctx.localListEl.firstChild) return;
    renderWindowInto(ctx.localListEl, localView, (entry, i) => buildLocalRow(st, entry, localView!.rows, i), "local");
  }

  function renderRemoteWindow(): void {
    const st = ctx.activeState;
    if (!st || !st.connected || !remoteView || remoteView.rows.length === 0) return;
    const win = computeWindow({
      scrollTop: ctx.remoteListEl.scrollTop,
      viewportHeight: ctx.remoteListEl.clientHeight,
      total: remoteView.rows.length + (remoteView.hasUp ? 1 : 0),
    });
    if (win.start === remoteView.winStart && win.end === remoteView.winEnd && ctx.remoteListEl.firstChild) return;
    renderWindowInto(ctx.remoteListEl, remoteView, (entry, i) => buildRemoteRow(st, entry, remoteView!.rows, i), "remote");
  }

  // 选择变化只更新已渲染行的 class 与页脚，不重建列表（保留滚动位置与拖拽源元素）。
  function refreshSelection(pane: "local" | "remote"): void {
    const st = ctx.activeState;
    if (!st) return;
    const listEl = pane === "local" ? ctx.localListEl : ctx.remoteListEl;
    const selected = pane === "local" ? st.localSelected : st.remoteSelected;
    for (const el of Array.from(listEl.querySelectorAll<HTMLElement>(".sftp-row[data-path]"))) {
      const isSel = selected.has(el.dataset.path ?? "");
      el.classList.toggle("selected", isSel);
      el.setAttribute("aria-selected", String(isSel));
    }
    updateFoot(pane);
  }

  function updateFoot(pane: "local" | "remote"): void {
    const st = ctx.activeState;
    if (!st) return;
    if (pane === "local") {
      const n = localView?.rows.length ?? 0;
      ctx.localFootEl.textContent = `共 ${n} 项${st.localSelected.size > 0 ? ` · 已选 ${st.localSelected.size} 项` : ""}`;
    } else if (st.connected) {
      const n = remoteView?.rows.length ?? 0;
      ctx.remoteFootEl.textContent = `共 ${n} 项${st.remoteSelected.size > 0 ? ` · 已选 ${st.remoteSelected.size} 项` : ""}`;
    }
  }

  function onListKeydown(pane: "local" | "remote", e: KeyboardEvent): void {
    const st = ctx.activeState;
    if (!st) return;
    if (pane === "remote" && !st.connected) return;
    const view = pane === "local" ? localView : remoteView;
    const listEl = pane === "local" ? ctx.localListEl : ctx.remoteListEl;
    if (!view || view.rows.length === 0) return;
    const total = view.rows.length;
    const page = pageSize(listEl.clientHeight);
    let target: number | null = null;
    switch (e.key) {
      case "ArrowDown":
        target = moveIndex(view.focusIndex, 1, total);
        break;
      case "ArrowUp":
        target = moveIndex(view.focusIndex, -1, total);
        break;
      case "PageDown":
        target = moveIndex(view.focusIndex, page, total);
        break;
      case "PageUp":
        target = moveIndex(view.focusIndex, -page, total);
        break;
      case "Home":
        target = 0;
        break;
      case "End":
        target = total - 1;
        break;
      case "Enter": {
        if (view.focusIndex >= 0 && view.focusIndex < total) {
          e.preventDefault();
          const entry = view.rows[view.focusIndex];
          void (pane === "local"
            ? handleLocalDoubleClick(st, entry as LocalEntry)
            : handleRemoteDoubleClick(st, entry as RemoteEntry));
        }
        return;
      }
      case "a":
      case "A": {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          const selected = pane === "local" ? st.localSelected : st.remoteSelected;
          selected.clear();
          for (const p of view.paths) selected.add(p);
          refreshSelection(pane);
        }
        return;
      }
      default:
        return;
    }
    if (target === null || target < 0) return;
    e.preventDefault();
    const result = keyboardSelection(view.paths, view.focusIndex, view.anchorIndex, target, e.shiftKey);
    view.focusIndex = result.focusIndex;
    view.anchorIndex = result.anchorIndex;
    const selected = pane === "local" ? st.localSelected : st.remoteSelected;
    selected.clear();
    for (const p of result.selected) selected.add(p);
    const anchorPath = view.paths[result.anchorIndex] ?? null;
    if (pane === "local") st.localAnchor = anchorPath;
    else st.remoteAnchor = anchorPath;
    // 先滚动使焦点行可见（触发窗口重渲染），再刷新已渲染行的选中态。
    listEl.scrollTop = scrollTopForIndex({
      index: result.focusIndex + (view.hasUp ? 1 : 0),
      scrollTop: listEl.scrollTop,
      viewportHeight: listEl.clientHeight,
      total: total + (view.hasUp ? 1 : 0),
      rowHeight: SFTP_ROW_HEIGHT,
    });
    if (pane === "local") renderLocalWindow();
    else renderRemoteWindow();
    refreshSelection(pane);
  }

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
    const key = [st.sessionId, st.localDir, st.localFilter, st.localSortField, st.localSortDir].join("\0");
    const reset = !localView || localView.key !== key;
    if (reset && localView) {
      if (localScrollCache.size > 50) localScrollCache.clear();
      localScrollCache.set(localView.key, ctx.localListEl.scrollTop);
    }
    const paths = rows.map((r) => r.path);
    const anchorIdx = st.localAnchor ? paths.indexOf(st.localAnchor) : -1;
    localView = {
      rows,
      paths,
      hasUp: Boolean(st.localParent),
      key,
      focusIndex: reset ? anchorIdx : Math.min(localView!.focusIndex, rows.length - 1),
      anchorIndex: reset ? anchorIdx : localView!.anchorIndex,
      winStart: -1,
      winEnd: -1,
    };
    if (reset) ctx.localListEl.scrollTop = localScrollCache.get(key) ?? 0;

    if (rows.length === 0) {
      ctx.localListEl.replaceChildren();
      if (st.localParent) ctx.localListEl.appendChild(buildUpRow("local"));
      const empty = document.createElement("div");
      empty.className = "sftp-empty-state";
      empty.textContent = st.localFilter ? "没有匹配的本地文件" : "空目录";
      ctx.localListEl.appendChild(empty);
    } else {
      renderLocalWindow();
    }
    updateFoot("local");
  }

  function buildLocalRow(st: SftpTabState, entry: LocalEntry, visibleRows: LocalEntry[], index = -1): HTMLElement {
    const row = document.createElement("div");
    row.className = `sftp-row${st.localSelected.has(entry.path) ? " selected" : ""}${entry.is_hidden ? " hidden-entry" : ""}`;
    row.draggable = true;
    row.dataset.path = entry.path;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(st.localSelected.has(entry.path)));
    if (index >= 0) {
      row.setAttribute("aria-posinset", String(index + 1));
      row.setAttribute("aria-setsize", String(visibleRows.length));
    }

    const nameEl = document.createElement("span");
    nameEl.className = "sftp-cell-name";
    nameEl.title = entry.path;
    fillSftpNameCell(nameEl, entry);

    const sizeEl = document.createElement("span");
    sizeEl.className = "sftp-cell-size";
    sizeEl.textContent = entry.is_dir ? "—" : formatFileSize(entry.size_bytes);

    const timeEl = document.createElement("span");
    timeEl.className = "sftp-cell-mtime";
    timeEl.textContent = formatDateTime(entry.mtime_ms);

    row.append(nameEl, sizeEl, timeEl);

    row.onclick = (e) => {
      applySelection(st.localSelected, localView?.paths ?? visibleRows.map((r) => r.path), entry.path, e, (a) => {
        st.localAnchor = a;
        if (localView) localView.anchorIndex = localView.paths.indexOf(a);
      }, st.localAnchor);
      if (localView && index >= 0) localView.focusIndex = index;
      refreshSelection("local");
    };

    row.ondblclick = () => void handleLocalDoubleClick(st, entry);

    row.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!st.localSelected.has(entry.path)) {
        st.localSelected.clear();
        st.localSelected.add(entry.path);
        st.localAnchor = entry.path;
        if (localView) {
          localView.focusIndex = index;
          localView.anchorIndex = index;
        }
        refreshSelection("local");
      }
      ctx.actions.showLocalContextMenu(e.clientX, e.clientY, entry);
    };

    row.ondragstart = (e) => {
      if (!st.localSelected.has(entry.path)) {
        st.localSelected.clear();
        st.localSelected.add(entry.path);
        if (localView) {
          localView.focusIndex = index;
          localView.anchorIndex = index;
        }
        refreshSelection("local");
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

    if (!st.connected) {
      remoteView = null;
      ctx.remoteListEl.replaceChildren();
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
    const key = [st.sessionId, st.remoteDir, st.remoteFilter, st.remoteSortField, st.remoteSortDir].join("\0");
    const reset = !remoteView || remoteView.key !== key;
    if (reset && remoteView) {
      if (remoteScrollCache.size > 50) remoteScrollCache.clear();
      remoteScrollCache.set(remoteView.key, ctx.remoteListEl.scrollTop);
    }
    const paths = rows.map((r) => r.path);
    const anchorIdx = st.remoteAnchor ? paths.indexOf(st.remoteAnchor) : -1;
    remoteView = {
      rows,
      paths,
      hasUp: Boolean(st.remoteParent),
      key,
      focusIndex: reset ? anchorIdx : Math.min(remoteView!.focusIndex, rows.length - 1),
      anchorIndex: reset ? anchorIdx : remoteView!.anchorIndex,
      winStart: -1,
      winEnd: -1,
    };
    if (reset) ctx.remoteListEl.scrollTop = remoteScrollCache.get(key) ?? 0;

    if (rows.length === 0) {
      ctx.remoteListEl.replaceChildren();
      if (st.remoteParent) ctx.remoteListEl.appendChild(buildUpRow("remote"));
      const empty = document.createElement("div");
      empty.className = "sftp-empty-state";
      empty.textContent = st.remoteFilter ? "没有匹配的远程文件" : "空目录";
      ctx.remoteListEl.appendChild(empty);
    } else {
      renderRemoteWindow();
    }
    updateFoot("remote");
  }

  function buildRemoteRow(st: SftpTabState, entry: RemoteEntry, visibleRows: RemoteEntry[], index = -1): HTMLElement {
    const row = document.createElement("div");
    row.className = `sftp-row sftp-row-remote${st.remoteSelected.has(entry.path) ? " selected" : ""}${entry.is_hidden ? " hidden-entry" : ""}`;
    row.draggable = true;
    row.dataset.path = entry.path;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(st.remoteSelected.has(entry.path)));
    if (index >= 0) {
      row.setAttribute("aria-posinset", String(index + 1));
      row.setAttribute("aria-setsize", String(visibleRows.length));
    }

    const nameEl = document.createElement("span");
    nameEl.className = "sftp-cell-name";
    nameEl.title = `${entry.path}${entry.owner ? ` (${entry.owner})` : ""}`;
    fillSftpNameCell(nameEl, entry);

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
      applySelection(st.remoteSelected, remoteView?.paths ?? visibleRows.map((r) => r.path), entry.path, e, (a) => {
        st.remoteAnchor = a;
        if (remoteView) remoteView.anchorIndex = remoteView.paths.indexOf(a);
      }, st.remoteAnchor);
      if (remoteView && index >= 0) remoteView.focusIndex = index;
      refreshSelection("remote");
    };

    row.ondblclick = () => void handleRemoteDoubleClick(st, entry);

    row.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!st.remoteSelected.has(entry.path)) {
        st.remoteSelected.clear();
        st.remoteSelected.add(entry.path);
        st.remoteAnchor = entry.path;
        if (remoteView) {
          remoteView.focusIndex = index;
          remoteView.anchorIndex = index;
        }
        refreshSelection("remote");
      }
      ctx.actions.showRemoteContextMenu(e.clientX, e.clientY, entry);
    };

    row.ondragstart = (e) => {
      if (!st.remoteSelected.has(entry.path)) {
        st.remoteSelected.clear();
        st.remoteSelected.add(entry.path);
        if (remoteView) {
          remoteView.focusIndex = index;
          remoteView.anchorIndex = index;
        }
        refreshSelection("remote");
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
