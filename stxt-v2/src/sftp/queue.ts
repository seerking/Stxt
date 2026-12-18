// SFTP 工作区拆分模块：上传/下载发起、传输队列与日志抽屉、冲突 modal、后端事件监听。
// 由 sftpPanel.ts 机械拆分而来（纯重构，逻辑原样）；跨模块调用经 ctx.actions 晚绑定。
import { formatFileSize } from "../imageViewer";
import { sftpApi } from "../sftpClient";
import { formatError, showToast } from "../toast";
import { ConflictAction, formatDateTime, formatSpeed } from "../sftpTypes";
import { SftpContext, MAX_LOGS_PER_TAB } from "./context";

export function createQueue(ctx: SftpContext) {
  function initBackendListeners(): void {
    if (!ctx.cb.isTauriRuntime()) return;

    void sftpApi.onTransferUpdate((task) => {
      const prev = ctx.transfers.get(task.id);
      ctx.transfers.set(task.id, task);
      renderQueue();

      // Auto-refresh destination pane when a transfer finishes
      if (task.status === "completed" && prev?.status !== "completed") {
        const st = ctx.allStates.get(task.session_id);
        if (st && st.sessionId === ctx.activeState?.sessionId) {
          if (task.direction === "upload") {
            void ctx.actions.loadRemoteDir(st, st.remoteDir, true);
          } else {
            void ctx.actions.loadLocalDir(st, st.localDir, true);
          }
        }
      }
    });

    void sftpApi.onTransferConflict((payload) => {
      ctx.conflictQueue.push(payload);
      if (!ctx.activeConflict) {
        showNextConflictModal();
      }
    });

    void sftpApi.onLog((ev) => {
      const st = ctx.allStates.get(ev.session_id);
      if (st) {
        st.logs.push(ev);
        if (st.logs.length > MAX_LOGS_PER_TAB) {
          st.logs.splice(0, st.logs.length - MAX_LOGS_PER_TAB);
        }
        if (ctx.activeState?.sessionId === ev.session_id) {
          renderLogs();
        }
      }
    });

    void sftpApi
      .listTransfers()
      .then((list) => {
        for (const t of list) ctx.transfers.set(t.id, t);
        renderQueue();
      })
      .catch(() => {});
  }

  async function uploadSelected(): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.connected) {
      showToast("请先连接远程服务器", "warn");
      return;
    }
    const paths = Array.from(st.localSelected);
    if (paths.length === 0) {
      showToast("请先在左侧选择要上传的文件或文件夹", "info");
      return;
    }
    await startUpload(paths);
  }

  async function downloadSelected(): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.connected) {
      showToast("请先连接远程服务器", "warn");
      return;
    }
    const paths = Array.from(st.remoteSelected);
    if (paths.length === 0) {
      showToast("请先在右侧选择要下载的文件或文件夹", "info");
      return;
    }
    await startDownload(paths);
  }

  async function startUpload(localPaths: string[]): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.connected || localPaths.length === 0) return;
    try {
      const tasks = await sftpApi.enqueueTransfer(st.sessionId, "upload", localPaths, st.remoteDir);
      for (const t of tasks) ctx.transfers.set(t.id, t);
      renderQueue();
      ensureDrawerVisible("queue");
      if (tasks.length === 0) {
        await ctx.actions.loadRemoteDir(st, st.remoteDir, true);
      }
    } catch (e) {
      showToast(`发起上传失败：${formatError(e)}`, "error");
    }
  }

  async function startDownload(remotePaths: string[]): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.connected || !st.localDir || remotePaths.length === 0) return;
    try {
      const tasks = await sftpApi.enqueueTransfer(st.sessionId, "download", remotePaths, st.localDir);
      for (const t of tasks) ctx.transfers.set(t.id, t);
      renderQueue();
      ensureDrawerVisible("queue");
      if (tasks.length === 0) {
        await ctx.actions.loadLocalDir(st, st.localDir, true);
      }
    } catch (e) {
      showToast(`发起下载失败：${formatError(e)}`, "error");
    }
  }

  function setDrawerTab(tab: "queue" | "logs"): void {
    ctx.drawerTab = tab;
    ctx.btnTabQueue.classList.toggle("active", tab === "queue");
    ctx.btnTabLogs.classList.toggle("active", tab === "logs");
    ctx.queueBody.classList.toggle("hidden", tab !== "queue");
    ctx.logsBody.classList.toggle("hidden", tab !== "logs");
  }

  function ensureDrawerVisible(tab: "queue" | "logs"): void {
    ctx.drawerCollapsed = false;
    ctx.drawer.classList.remove("collapsed");
    ctx.btnCollapseDrawer.textContent = "▾";
    setDrawerTab(tab);
  }

  function renderQueue(): void {
    const all = Array.from(ctx.transfers.values()).sort((a, b) => b.created_at_ms - a.created_at_ms);
    const activeCount = all.filter((t) =>
      t.status === "queued" || t.status === "running" || t.status === "paused" || t.status === "waiting_conflict"
    ).length;
    ctx.queueBadge.textContent = String(activeCount);
    ctx.queueBody.innerHTML = "";

    if (all.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-empty-state";
      empty.textContent = "暂无传输任务（可在双栏间拖拽或右键上传/下载，支持批量文件夹与断点续传）";
      ctx.queueBody.appendChild(empty);
      return;
    }

    for (const task of all) {
      const row = document.createElement("div");
      row.className = `sftp-tx-row status-${task.status}`;

      const dirBadge = document.createElement("span");
      dirBadge.className = `sftp-tx-dir ${task.direction}`;
      dirBadge.textContent = task.direction === "upload" ? "↑ 上传" : "↓ 下载";

      const nameWrap = document.createElement("div");
      nameWrap.className = "sftp-tx-name";
      nameWrap.textContent = task.file_name;
      nameWrap.title = `${task.local_path} ↔ ${task.remote_path}${task.error ? `\n${task.error}` : ""}`;

      const pct = task.total_bytes > 0
        ? Math.min(100, Math.round((task.transferred_bytes / task.total_bytes) * 100))
        : task.status === "completed" ? 100 : 0;

      const progWrap = document.createElement("div");
      progWrap.className = "sftp-tx-prog-wrap";
      const track = document.createElement("div");
      track.className = "sftp-tx-track";
      const fill = document.createElement("div");
      fill.className = "sftp-tx-fill";
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      progWrap.appendChild(track);

      const meta = document.createElement("span");
      meta.className = "sftp-tx-meta";
      if (task.status === "running") {
        meta.textContent = `${pct}% · ${formatSpeed(task.speed_bps)} (${formatFileSize(task.transferred_bytes)}/${formatFileSize(task.total_bytes)})`;
      } else if (task.status === "completed") {
        meta.textContent = task.error ? task.error : `已完成 · ${formatFileSize(task.total_bytes)}`;
      } else if (task.status === "paused") {
        meta.textContent = `已暂停 (${pct}%)`;
      } else if (task.status === "waiting_conflict") {
        meta.textContent = "等待冲突确认...";
      } else if (task.status === "failed") {
        meta.textContent = `失败：${task.error || "未知错误"}`;
      } else if (task.status === "cancelled") {
        meta.textContent = "已取消";
      } else {
        meta.textContent = `排队中 · ${formatFileSize(task.total_bytes)}`;
      }

      const actions = document.createElement("div");
      actions.className = "sftp-tx-actions";
      if (task.status === "running" || task.status === "queued") {
        const pauseBtn = document.createElement("button");
        pauseBtn.className = "sftp-mini-btn";
        pauseBtn.type = "button";
        pauseBtn.textContent = "暂停";
        pauseBtn.onclick = () => void sftpApi.pauseTransfer(task.id).catch((e) => showToast(formatError(e), "error"));
        actions.appendChild(pauseBtn);
      }
      if (task.status === "paused") {
        const resumeBtn = document.createElement("button");
        resumeBtn.className = "sftp-mini-btn";
        resumeBtn.type = "button";
        resumeBtn.textContent = "续传";
        resumeBtn.onclick = () => void sftpApi.resumeTransfer(task.id).catch((e) => showToast(formatError(e), "error"));
        actions.appendChild(resumeBtn);
      }
      if (task.status === "failed" || task.status === "cancelled") {
        const retryBtn = document.createElement("button");
        retryBtn.className = "sftp-mini-btn";
        retryBtn.type = "button";
        retryBtn.textContent = "重试";
        retryBtn.onclick = () => void sftpApi.retryTransfer(task.id).catch((e) => showToast(formatError(e), "error"));
        actions.appendChild(retryBtn);
      }
      if (task.status === "running" || task.status === "queued" || task.status === "paused" || task.status === "waiting_conflict") {
        const cancelBtn = document.createElement("button");
        cancelBtn.className = "sftp-mini-btn danger";
        cancelBtn.type = "button";
        cancelBtn.textContent = "取消";
        cancelBtn.onclick = () => void sftpApi.cancelTransfer(task.id).catch((e) => showToast(formatError(e), "error"));
        actions.appendChild(cancelBtn);
      }

      row.append(dirBadge, nameWrap, progWrap, meta, actions);
      ctx.queueBody.appendChild(row);
    }
  }

  function renderLogs(): void {
    const st = ctx.activeState;
    ctx.logsBody.innerHTML = "";
    if (!st || st.logs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-empty-state";
      empty.textContent = "暂无连接或传输日志";
      ctx.logsBody.appendChild(empty);
      return;
    }
    for (let i = st.logs.length - 1; i >= 0; i--) {
      const log = st.logs[i];
      const line = document.createElement("div");
      line.className = `sftp-log-line level-${log.level}`;
      const time = new Date(log.ts_ms).toLocaleTimeString();
      line.textContent = `[${time}] ${log.message}`;
      ctx.logsBody.appendChild(line);
    }
  }

  function showNextConflictModal(): void {
    const next = ctx.conflictQueue.shift();
    if (!next) {
      ctx.activeConflict = null;
      ctx.conflictModal.classList.add("hidden");
      return;
    }
    ctx.activeConflict = next;
    ctx.conflictApplyAll.checked = false;
    const actionLabel = next.direction === "upload" ? "上传到远端" : "下载到本地";
    ctx.conflictDesc.textContent = `${actionLabel}时，目标目录已存在同名文件 “${next.file_name}”，请选择处理方式：`;
    ctx.conflictCompare.textContent =
      `源文件：${formatFileSize(next.source_size)}  ·  修改时间：${formatDateTime(next.source_mtime_ms)}\n` +
      `已存在：${formatFileSize(next.target_size)}  ·  修改时间：${formatDateTime(next.target_mtime_ms)}`;
    ctx.conflictModal.classList.remove("hidden");
  }

  async function resolveCurrentConflict(action: ConflictAction): Promise<void> {
    const cur = ctx.activeConflict;
    if (!cur) return;
    const applyAll = ctx.conflictApplyAll.checked;
    ctx.conflictModal.classList.add("hidden");
    ctx.activeConflict = null;
    try {
      await sftpApi.resolveConflict(cur.task_id, action, applyAll);
    } catch (e) {
      showToast(`冲突处理失败：${formatError(e)}`, "error");
    }
    showNextConflictModal();
  }

  return { initBackendListeners, uploadSelected, downloadSelected, startUpload, startDownload, setDrawerTab, ensureDrawerVisible, renderQueue, renderLogs, showNextConflictModal, resolveCurrentConflict };
}
