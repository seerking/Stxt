import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { formatFileSize } from "./imageViewer";
import { formatError, showToast } from "./toast";

interface UpdateProgressPayload {
  downloaded: number;
  total: number;
  percent: number;
  speed_bps: number;
  source: string;
  resumed: boolean;
  state: string;
}

interface UpdateInfoPayload {
  has_update: boolean;
  current_version: string;
  latest_version: string;
  download_url: string;
  file_size: number;
  release_notes: string;
  sha256_available?: boolean;
}

export interface UpdaterUiDeps {
  getRouteMode: () => string;
  hasDirtyTextTabs: () => boolean;
}

export function initUpdaterUi(deps: UpdaterUiDeps): void {
  const updateStatusEl = document.getElementById("update-status")!;
  const updateNotesEl = document.getElementById("update-notes")!;
  const updateProgressBox = document.getElementById("update-progress-box")!;
  const updateProgressPct = document.getElementById("update-progress-pct")!;
  const updateProgressMeta = document.getElementById("update-progress-meta")!;
  const updateProgressFill = document.getElementById("update-progress-fill")!;
  const updateProgressSource = document.getElementById("update-progress-source")!;
  const updateProgressSpeed = document.getElementById("update-progress-speed")!;
  const btnDoUpdate = document.getElementById("btn-do-update")!;
  const btnPauseUpdate = document.getElementById("btn-pause-update")!;
  const btnCancelUpdate = document.getElementById("btn-cancel-update")!;
  const btnCheckUpdate = document.getElementById("btn-check-update")!;

  let pendingDownloadUrl = "";
  let pendingExpectedSize = 0;
  let isUpdating = false;

  function renderUpdateProgress(p: UpdateProgressPayload) {
    updateProgressBox.classList.remove("hidden");
    const pct = Math.max(0, Math.min(100, p.percent));
    updateProgressPct.textContent = `${pct.toFixed(1)}%`;
    updateProgressFill.style.width = `${pct.toFixed(1)}%`;

    const dlStr = formatFileSize(p.downloaded);
    const totalStr = p.total > 0 ? formatFileSize(p.total) : "计算中";
    const resumeTag = p.resumed ? " · 已断点续传" : "";
    updateProgressMeta.textContent = `${dlStr} / ${totalStr}${resumeTag}`;
    updateProgressSource.textContent = `线路：${p.source || "自动"}`;
    updateProgressSpeed.textContent =
      p.state === "downloading"
        ? `${formatFileSize(p.speed_bps)}/s`
        : p.state === "paused"
          ? "已暂停"
          : "";

    if (p.state === "downloading") {
      isUpdating = true;
      btnDoUpdate.classList.add("hidden");
      btnPauseUpdate.classList.remove("hidden");
      btnCancelUpdate.classList.remove("hidden");
      updateStatusEl.textContent = p.resumed
        ? "正在从断点续传新版本..."
        : "正在下载新版本安装包...";
    } else if (p.state === "paused") {
      isUpdating = false;
      btnDoUpdate.textContent = "继续下载（断点续传）";
      btnDoUpdate.classList.remove("hidden");
      btnPauseUpdate.classList.add("hidden");
      btnCancelUpdate.classList.remove("hidden");
      updateStatusEl.textContent = `下载已暂停，已保存 ${dlStr}，下次可从断点继续`;
    } else if (p.state === "canceled") {
      isUpdating = false;
      updateProgressBox.classList.add("hidden");
      btnDoUpdate.textContent = "开始下载并更新";
      btnDoUpdate.classList.toggle("hidden", !pendingDownloadUrl);
      btnPauseUpdate.classList.add("hidden");
      btnCancelUpdate.classList.add("hidden");
      updateStatusEl.textContent = "已取消下载并清理临时文件";
    } else if (p.state === "installing") {
      isUpdating = false;
      btnPauseUpdate.classList.add("hidden");
      btnCancelUpdate.classList.add("hidden");
      updateStatusEl.textContent = "下载完成，正在进行 SHA-256 校验并重启替换安装...";
    }
  }

  void listen<UpdateProgressPayload>("update-progress", (event) => {
    renderUpdateProgress(event.payload);
  }).catch(() => {
    // 非 Tauri 环境忽略
  });

  btnCheckUpdate.onclick = async () => {
    updateStatusEl.textContent = "正在检查 GitHub Releases 更新...";
    updateNotesEl.classList.add("hidden");
    if (!isUpdating) {
      btnDoUpdate.classList.add("hidden");
    }
    try {
      const info = await invoke<UpdateInfoPayload>("check_update");
      if (info.has_update) {
        pendingDownloadUrl = info.download_url;
        pendingExpectedSize = info.file_size || 0;
        const sizeText =
          pendingExpectedSize > 0 ? `，大小 ${formatFileSize(pendingExpectedSize)}` : "";
        updateStatusEl.textContent = `发现新版本 v${info.latest_version}（当前 v${info.current_version}${sizeText}）`;
        if (info.release_notes) {
          updateNotesEl.textContent = info.release_notes;
          updateNotesEl.classList.remove("hidden");
        }
        let existing = 0;
        try {
          existing = await invoke<number>("get_pending_update_progress", {
            downloadUrl: pendingDownloadUrl,
          });
        } catch {
          existing = 0;
        }
        if (existing > 0 && pendingExpectedSize > 0 && existing < pendingExpectedSize) {
          const pct = (existing / pendingExpectedSize) * 100;
          renderUpdateProgress({
            downloaded: existing,
            total: pendingExpectedSize,
            percent: pct,
            speed_bps: 0,
            source: "本地断点",
            resumed: true,
            state: "paused",
          });
        } else {
          btnDoUpdate.textContent = "开始下载并更新";
          btnDoUpdate.classList.remove("hidden");
        }
      } else {
        updateStatusEl.textContent = `当前已是最新版本 v${info.current_version}`;
      }
    } catch (e) {
      updateStatusEl.textContent = `检查更新失败: ${e}`;
    }
  };

  btnDoUpdate.onclick = async () => {
    if (!pendingDownloadUrl || isUpdating) return;
    if (deps.hasDirtyTextTabs()) {
      showToast("请先保存所有未保存的文档后再安装更新（避免重启覆盖导致修改丢失）", "warn", 4500);
      updateStatusEl.textContent = "存在未保存文档，请先保存后再点击更新";
      return;
    }
    isUpdating = true;
    btnDoUpdate.classList.add("hidden");
    btnPauseUpdate.classList.remove("hidden");
    btnCancelUpdate.classList.remove("hidden");
    updateProgressBox.classList.remove("hidden");
    updateStatusEl.textContent = "正在连接下载线路（支持断点续传与 SHA-256 校验）...";
    try {
      await invoke("install_update", {
        downloadUrl: pendingDownloadUrl,
        expectedSize: pendingExpectedSize,
        routeMode: deps.getRouteMode(),
      });
    } catch (e) {
      isUpdating = false;
      btnDoUpdate.textContent = "重试继续下载（断点续传）";
      btnDoUpdate.classList.remove("hidden");
      btnPauseUpdate.classList.add("hidden");
      btnCancelUpdate.classList.remove("hidden");
      updateStatusEl.textContent = `更新失败: ${e}`;
      showToast(`更新失败：${formatError(e)}`, "error", 6000);
    }
  };

  btnPauseUpdate.onclick = async () => {
    try {
      await invoke("pause_update");
    } catch {
      // ignore
    }
  };

  btnCancelUpdate.onclick = async () => {
    try {
      await invoke("cancel_update");
      renderUpdateProgress({
        downloaded: 0,
        total: pendingExpectedSize,
        percent: 0,
        speed_bps: 0,
        source: "",
        resumed: false,
        state: "canceled",
      });
    } catch {
      // ignore
    }
  };
}
