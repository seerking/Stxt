import {
  backupVaultToGist,
  checkGistBackup,
  deleteGistBackup,
  fetchGitHubUser,
  getSavedGitHubToken,
  getSavedGitHubUser,
  pollGitHubDeviceFlow,
  restoreVaultFromGist,
  saveGitHubToken,
  startGitHubDeviceFlow,
} from "./githubBackup";
import { sshApi } from "./ipc/ssh";
import { openExternalUrl } from "./ipc/system";
import { formatError, showToast } from "./toast";

const LAST_SYNC_KEY = "stxt.ssh.lastSyncAt";
// Do NOT hardcode a fixed `description=` parameter: GitHub rejects duplicate PAT notes.
const CREATE_TOKEN_URL = "https://github.com/settings/tokens/new?scopes=gist";
const CLOSE_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
const GH_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.06 11.06 0 0 1 5.79 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.39-5.25 5.67.41.36.78 1.06.78 2.14 0 1.54-.01 2.79-.01 3.17 0 .31.21.67.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/></svg>`;

function getLastSync(): string {
  try {
    return localStorage.getItem(LAST_SYNC_KEY) ?? "";
  } catch {
    return "";
  }
}

function setLastSync(iso: string): void {
  try {
    localStorage.setItem(LAST_SYNC_KEY, iso);
  } catch {
    // ignore
  }
}

function notifyAuthChanged(): void {
  window.dispatchEvent(new CustomEvent("stxt:github-auth-changed"));
}

function openExternal(url: string): void {
  openExternalUrl(url).catch(() => {
    window.open(url, "_blank", "noopener,noreferrer");
  });
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback ignored
  }
  return false;
}

export function openSshSyncModal(onRestored?: () => void): void {
  const existing = document.getElementById("ssh-sync-modal");
  if (existing) existing.remove();

  const backdrop = document.createElement("div");
  backdrop.id = "ssh-sync-modal";
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `
    <div class="modal-card modal-card-md">
      <div class="modal-header">
        <span style="display:inline-flex;align-items:center;gap:8px;">${GH_SVG}<span>GitHub 账号与加密云同步</span></span>
        <button id="ssh-sync-close" class="tab-close" type="button" title="关闭 (Esc)">${CLOSE_SVG}</button>
      </div>
      <div class="modal-body" style="gap:12px;">
        <div style="font-size:12px;color:var(--muted);line-height:1.5;">
          登录同一个 GitHub 账号即可在任意电脑直接拉取或备份你的私有加密 Gist（密码与私钥本地加密后再上传，云端看不到明文）。
        </div>

        <div id="ssh-sync-auth-status" style="padding:10px 12px;border-radius:var(--radius);border:1px solid var(--border);background:var(--panel);font-size:12px;display:flex;align-items:center;gap:10px;"></div>

        <div id="ssh-sync-remote-banner" class="hidden" style="padding:10px 12px;border-radius:var(--radius);border:1px solid var(--accent);background:var(--panel);font-size:12px;display:flex;align-items:center;justify-content:space-between;gap:10px;">
          <span id="ssh-sync-remote-text" style="line-height:1.4;"></span>
          <button id="ssh-sync-remote-pull-btn" class="tool-btn primary" type="button" style="flex-shrink:0;">立即拉取</button>
        </div>

        <div id="ssh-sync-login-box" style="display:flex;flex-direction:column;gap:10px;">
          <button id="ssh-sync-device-btn" class="tool-btn primary" type="button" style="display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:9px 14px;font-size:13px;">
            ${GH_SVG}<span>使用 GitHub 账号登录（免密钥）</span>
          </button>

          <div id="ssh-sync-device-panel" class="hidden" style="padding:12px;border-radius:var(--radius);border:1px solid var(--border);background:var(--panel);display:flex;flex-direction:column;gap:8px;font-size:12px;">
            <div style="color:var(--muted);line-height:1.5;">
              已在浏览器打开 GitHub 授权页面，请输入以下一次性验证码并确认授权（登录完成后将自动检测并拉取云端备份）：
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <code id="ssh-sync-device-code" style="font-size:18px;font-weight:700;letter-spacing:2px;padding:4px 10px;border-radius:6px;background:var(--bg);border:1px solid var(--border);user-select:all;"></code>
              <button id="ssh-sync-device-copy" class="tool-btn" type="button">复制验证码</button>
              <button id="ssh-sync-device-open" class="tool-btn" type="button">重新打开授权页</button>
              <button id="ssh-sync-device-cancel" class="tool-btn" type="button">取消</button>
            </div>
            <div id="ssh-sync-device-hint" style="color:var(--muted);">等待你在浏览器完成授权...</div>
          </div>

          <details id="ssh-sync-pat-details" style="font-size:12px;color:var(--muted);border-top:1px solid var(--border);padding-top:8px;">
            <summary style="cursor:pointer;user-select:none;font-weight:500;">高级：使用已有令牌（PAT）登录</summary>
            <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
              <div style="line-height:1.5;">
                同一个 <code>ghp_...</code> 令牌可直接粘贴登录所有电脑。如需新建，<a id="ssh-sync-token-link" href="${CREATE_TOKEN_URL}" style="color:var(--accent);font-weight:500;">打开 GitHub 创建令牌</a>（已去掉固定名称，避免重名报错）。
              </div>
              <div style="display:flex;gap:6px;">
                <input id="ssh-sync-pat-in" type="password" placeholder="粘贴 ghp_... 令牌" style="flex:1;" />
                <button id="ssh-sync-pat-save" class="tool-btn" type="button">令牌登录</button>
              </div>
            </div>
          </details>
        </div>

        <div id="ssh-sync-actions" style="display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center;">
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button id="ssh-sync-backup-btn" class="tool-btn primary" type="button">立即加密备份</button>
            <button id="ssh-sync-restore-btn" class="tool-btn" type="button">从云端恢复</button>
            <button id="ssh-sync-delete-btn" class="tool-btn danger hidden" type="button">删除云端存档</button>
          </div>
          <button id="ssh-sync-logout-btn" class="tool-btn danger hidden" type="button">退出登录</button>
        </div>

        <div id="ssh-sync-error" class="sftp-connect-error hidden"></div>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const authStatusEl = backdrop.querySelector("#ssh-sync-auth-status") as HTMLElement;
  const remoteBanner = backdrop.querySelector("#ssh-sync-remote-banner") as HTMLElement;
  const remoteText = backdrop.querySelector("#ssh-sync-remote-text") as HTMLElement;
  const remotePullBtn = backdrop.querySelector("#ssh-sync-remote-pull-btn") as HTMLButtonElement;
  const loginBox = backdrop.querySelector("#ssh-sync-login-box") as HTMLElement;
  const deviceBtn = backdrop.querySelector("#ssh-sync-device-btn") as HTMLButtonElement;
  const devicePanel = backdrop.querySelector("#ssh-sync-device-panel") as HTMLElement;
  const deviceCodeEl = backdrop.querySelector("#ssh-sync-device-code") as HTMLElement;
  const deviceCopyBtn = backdrop.querySelector("#ssh-sync-device-copy") as HTMLButtonElement;
  const deviceOpenBtn = backdrop.querySelector("#ssh-sync-device-open") as HTMLButtonElement;
  const deviceCancelBtn = backdrop.querySelector("#ssh-sync-device-cancel") as HTMLButtonElement;
  const deviceHintEl = backdrop.querySelector("#ssh-sync-device-hint") as HTMLElement;
  const patDetails = backdrop.querySelector("#ssh-sync-pat-details") as HTMLDetailsElement;
  const patIn = backdrop.querySelector("#ssh-sync-pat-in") as HTMLInputElement;
  const patSaveBtn = backdrop.querySelector("#ssh-sync-pat-save") as HTMLButtonElement;
  const backupBtn = backdrop.querySelector("#ssh-sync-backup-btn") as HTMLButtonElement;
  const restoreBtn = backdrop.querySelector("#ssh-sync-restore-btn") as HTMLButtonElement;
  const deleteBtn = backdrop.querySelector("#ssh-sync-delete-btn") as HTMLButtonElement;
  const logoutBtn = backdrop.querySelector("#ssh-sync-logout-btn") as HTMLButtonElement;
  const errEl = backdrop.querySelector("#ssh-sync-error") as HTMLElement;

  let pollTimer: number | null = null;
  let closed = false;
  let hasRemoteBackup = false;
  let currentVerificationUri = "https://github.com/login/device";
  let currentUserCode = "";

  const stopPolling = () => {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
    devicePanel.classList.add("hidden");
    deviceBtn.disabled = false;
    deviceBtn.innerHTML = `${GH_SVG}<span>使用 GitHub 账号登录（免密钥）</span>`;
  };

  const showErr = (msg: string) => {
    errEl.textContent = msg;
    errEl.classList.remove("hidden");
  };
  const clearErr = () => errEl.classList.add("hidden");

  const closeModal = () => {
    closed = true;
    stopPolling();
    document.removeEventListener("keydown", onKey);
    backdrop.remove();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") closeModal();
  };
  document.addEventListener("keydown", onKey);
  backdrop.onclick = (e) => {
    if (e.target === backdrop) closeModal();
  };
  (backdrop.querySelector("#ssh-sync-close") as HTMLButtonElement).onclick = closeModal;

  const tokenLink = backdrop.querySelector("#ssh-sync-token-link") as HTMLAnchorElement | null;
  if (tokenLink) {
    tokenLink.onclick = (e) => {
      e.preventDefault();
      openExternal(CREATE_TOKEN_URL);
    };
  }

  const syncUi = () => {
    const token = getSavedGitHubToken();
    const user = getSavedGitHubUser();
    const last = getLastSync();
    const lastText = last ? `上次同步：${new Date(last).toLocaleString()}` : "尚未同步";
    authStatusEl.innerHTML = "";
    if (token) {
      if (user?.avatar_url) {
        const img = document.createElement("img");
        img.src = user.avatar_url;
        img.alt = user.login;
        img.style.cssText = "width:28px;height:28px;border-radius:50%;flex-shrink:0;";
        authStatusEl.appendChild(img);
      }
      const meta = document.createElement("div");
      const nameLine = document.createElement("div");
      nameLine.style.fontWeight = "600";
      nameLine.style.color = "var(--accent)";
      nameLine.textContent = user
        ? `${user.name ? `${user.name} (@${user.login})` : `@${user.login}`}`
        : "已登录 GitHub";
      const subLine = document.createElement("div");
      subLine.style.color = "var(--muted)";
      subLine.textContent = lastText;
      meta.append(nameLine, subLine);
      authStatusEl.appendChild(meta);
      loginBox.classList.add("hidden");
      backupBtn.disabled = false;
      backupBtn.textContent = hasRemoteBackup ? "覆盖云端存档" : "立即加密备份";
      restoreBtn.disabled = false;
      deleteBtn.classList.toggle("hidden", !hasRemoteBackup);
      logoutBtn.classList.remove("hidden");
    } else {
      const text = document.createElement("div");
      text.textContent = `未登录 GitHub · ${lastText}`;
      authStatusEl.appendChild(text);
      loginBox.classList.remove("hidden");
      remoteBanner.classList.add("hidden");
      hasRemoteBackup = false;
      backupBtn.disabled = true;
      backupBtn.textContent = "立即加密备份";
      restoreBtn.disabled = true;
      deleteBtn.classList.add("hidden");
      logoutBtn.classList.add("hidden");
    }
  };

  const inspectCloudBackup = async (token: string) => {
    try {
      const found = await checkGistBackup(token);
      if (closed) return;
      if (!found) {
        hasRemoteBackup = false;
        remoteBanner.classList.add("hidden");
        syncUi();
        return;
      }
      hasRemoteBackup = true;
      const ts = found.updatedAt ? new Date(found.updatedAt).toLocaleString() : "未知时间";
      remoteText.textContent = `检测到云端已有加密备份（更新于 ${ts}），可直接拉取到本机，或点击“覆盖云端存档”替换为当前主机库。`;
      remoteBanner.classList.remove("hidden");
      syncUi();
    } catch {
      // silent best-effort check
    }
  };

  const completeLogin = async (token: string) => {
    const user = await fetchGitHubUser(token);
    saveGitHubToken(token);
    patIn.value = "";
    stopPolling();
    syncUi();
    notifyAuthChanged();
    showToast(`已登录 GitHub：@${user.login}`, "success", 2000);
    await inspectCloudBackup(token);
  };

  const performRestore = async () => {
    clearErr();
    const token = getSavedGitHubToken();
    if (!token) return;
    if (!window.confirm("从云端恢复将覆盖本地 SSH 加密主机库（恢复后需输入主密码解锁），确定继续？")) {
      return;
    }
    restoreBtn.disabled = true;
    remotePullBtn.disabled = true;
    restoreBtn.textContent = "恢复中...";
    remotePullBtn.textContent = "拉取中...";
    try {
      const rawJson = await restoreVaultFromGist(token);
      let vaultJson = rawJson;
      try {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.quick_commands)) {
          const { saveQuickCommands } = await import("./sshQuickCommands");
          saveQuickCommands(parsed.quick_commands as import("./sshQuickCommands").SshQuickCommand[]);
          const { quick_commands: _qc, ...rest } = parsed;
          vaultJson = JSON.stringify(rest);
        }
      } catch {
        // keep original rawJson if parsing fails
      }
      await sshApi.vaultImportRaw(vaultJson);
      setLastSync(new Date().toISOString());
      syncUi();
      onRestored?.();
      showToast("已从私有 Gist 恢复密文与快捷命令，请输入主密码解锁", "success", 2600);
      closeModal();
    } catch (e) {
      showErr(formatError(e));
    } finally {
      restoreBtn.disabled = false;
      remotePullBtn.disabled = false;
      restoreBtn.textContent = "从云端恢复";
      remotePullBtn.textContent = "立即拉取";
    }
  };

  const startDeviceLogin = async () => {
    clearErr();
    deviceBtn.disabled = true;
    deviceBtn.textContent = "正在获取授权码...";
    try {
      const started = await startGitHubDeviceFlow();
      if (closed) return;
      currentUserCode = started.user_code;
      currentVerificationUri = started.verification_uri || "https://github.com/login/device";
      deviceCodeEl.textContent = currentUserCode;
      deviceHintEl.textContent = "等待你在浏览器完成授权...";
      devicePanel.classList.remove("hidden");
      deviceBtn.textContent = "等待授权中...";

      const copied = await copyText(currentUserCode);
      if (copied) {
        showToast(`验证码 ${currentUserCode} 已复制到剪贴板`, "info", 2400);
      }
      openExternal(currentVerificationUri);

      let intervalSec = Math.max(started.interval || 5, 5);
      const expiresAt = Date.now() + Math.max(started.expires_in || 900, 60) * 1000;

      const schedulePoll = (delaySec: number) => {
        if (closed) return;
        pollTimer = window.setTimeout(async () => {
          pollTimer = null;
          if (closed) return;
          if (Date.now() > expiresAt) {
            stopPolling();
            showErr("授权码已过期，请重新点击登录");
            return;
          }
          try {
            const res = await pollGitHubDeviceFlow(started.device_code);
            if (closed) return;
            if (res.status === "ok") {
              deviceHintEl.textContent = "授权成功，正在登录并检查云端备份...";
              await completeLogin(res.access_token);
            } else if (res.status === "pending") {
              if (res.interval && res.interval > intervalSec) {
                intervalSec = res.interval;
              }
              schedulePoll(intervalSec);
            } else if (res.status === "slow_down") {
              intervalSec = Math.max(res.interval ?? intervalSec + 5, intervalSec + 5);
              schedulePoll(intervalSec);
            } else if (res.status === "expired") {
              stopPolling();
              showErr("授权码已过期，请重新点击登录");
            } else if (res.status === "denied") {
              stopPolling();
              showErr("已取消 GitHub 授权");
            }
          } catch (e) {
            stopPolling();
            showErr(formatError(e));
          }
        }, delaySec * 1000);
      };

      schedulePoll(intervalSec);
    } catch (e) {
      stopPolling();
      const msg = formatError(e);
      showErr(msg);
      if (msg.includes("Client ID")) {
        patDetails.open = true;
      }
    }
  };

  deviceBtn.onclick = () => void startDeviceLogin();
  deviceCopyBtn.onclick = () => {
    void copyText(currentUserCode).then((ok) => {
      if (ok) showToast("验证码已复制", "success", 1500);
    });
  };
  deviceOpenBtn.onclick = () => openExternal(currentVerificationUri);
  deviceCancelBtn.onclick = () => {
    stopPolling();
    clearErr();
  };

  const submitPatLogin = async () => {
    clearErr();
    const token = patIn.value.trim();
    if (!token) {
      showErr("请先粘贴 GitHub 授权令牌");
      return;
    }
    patSaveBtn.disabled = true;
    patSaveBtn.textContent = "登录中...";
    try {
      await completeLogin(token);
    } catch (e) {
      showErr(formatError(e));
    } finally {
      patSaveBtn.disabled = false;
      patSaveBtn.textContent = "令牌登录";
    }
  };
  patSaveBtn.onclick = () => void submitPatLogin();
  patIn.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submitPatLogin();
    }
  };

  logoutBtn.onclick = () => {
    stopPolling();
    saveGitHubToken(null);
    syncUi();
    notifyAuthChanged();
    showToast("已退出 GitHub 登录", "info", 1600);
  };

  backupBtn.onclick = async () => {
    clearErr();
    const token = getSavedGitHubToken();
    if (!token) return;
    if (
      hasRemoteBackup &&
      !window.confirm(
        "云端已存在旧备份，本次上传将创建新存档并彻底删除旧存档（含历史版本），确定覆盖？",
      )
    ) {
      return;
    }
    backupBtn.disabled = true;
    deleteBtn.disabled = true;
    backupBtn.textContent = hasRemoteBackup ? "覆盖备份中..." : "备份中...";
    try {
      const rawJson = await sshApi.vaultExportRaw();
      let payload = rawJson;
      try {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        const { loadQuickCommands } = await import("./sshQuickCommands");
        parsed.quick_commands = loadQuickCommands();
        payload = JSON.stringify(parsed);
      } catch {
        // fallback to raw vault JSON
      }
      const res = await backupVaultToGist(token, payload);
      setLastSync(res.updatedAt || new Date().toISOString());
      hasRemoteBackup = true;
      syncUi();
      remoteBanner.classList.add("hidden");
      const msg =
        res.deletedCount > 0
          ? `已覆盖备份到私有 Gist（已删除 ${res.deletedCount} 个旧存档）`
          : "已加密备份 SSH 主机库到私有 Gist";
      showToast(msg, "success", 2400);
    } catch (e) {
      showErr(formatError(e));
    } finally {
      backupBtn.disabled = false;
      deleteBtn.disabled = false;
      syncUi();
    }
  };

  deleteBtn.onclick = async () => {
    clearErr();
    const token = getSavedGitHubToken();
    if (!token) return;
    if (
      !window.confirm(
        "确定彻底删除 GitHub 云端的所有 Stxt 加密存档（含历史版本）？不会影响本机数据。",
      )
    ) {
      return;
    }
    deleteBtn.disabled = true;
    backupBtn.disabled = true;
    deleteBtn.textContent = "删除中...";
    try {
      const deletedCount = await deleteGistBackup(token);
      hasRemoteBackup = false;
      remoteBanner.classList.add("hidden");
      syncUi();
      showToast(
        deletedCount > 0
          ? `已删除云端 ${deletedCount} 个加密存档`
          : "云端没有找到可删除的存档",
        "info",
        2200,
      );
    } catch (e) {
      showErr(formatError(e));
    } finally {
      deleteBtn.disabled = false;
      backupBtn.disabled = false;
      deleteBtn.textContent = "删除云端存档";
    }
  };

  restoreBtn.onclick = () => void performRestore();
  remotePullBtn.onclick = () => void performRestore();

  syncUi();
  const savedToken = getSavedGitHubToken();
  if (savedToken) {
    void inspectCloudBackup(savedToken);
  }
}
