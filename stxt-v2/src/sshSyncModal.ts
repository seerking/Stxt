import {
  backupVaultToGist,
  getSavedGitHubToken,
  pollGitHubDeviceToken,
  restoreVaultFromGist,
  saveGitHubToken,
  startGitHubDeviceFlow,
} from "./githubBackup";
import { sshApi } from "./ipc/ssh";
import { formatError, showToast } from "./toast";

const CLIENT_ID_KEY = "stxt.github.clientId";
const LAST_SYNC_KEY = "stxt.ssh.lastSyncAt";
const CLOSE_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;

function getClientId(): string {
  try {
    return localStorage.getItem(CLIENT_ID_KEY) ?? "";
  } catch {
    return "";
  }
}

function setClientId(id: string): void {
  try {
    localStorage.setItem(CLIENT_ID_KEY, id.trim());
  } catch {
    // ignore
  }
}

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

export function openSshSyncModal(onRestored?: () => void): void {
  const existing = document.getElementById("ssh-sync-modal");
  if (existing) existing.remove();

  let abortCtrl: AbortController | null = null;

  const backdrop = document.createElement("div");
  backdrop.id = "ssh-sync-modal";
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `
    <div class="modal-card modal-card-md">
      <div class="modal-header">
        <span>SSH 加密云同步（GitHub Private Gist）</span>
        <button id="ssh-sync-close" class="tab-close" type="button" title="关闭 (Esc)">${CLOSE_SVG}</button>
      </div>
      <div class="modal-body" style="gap:12px;">
        <div style="font-size:12px;color:var(--muted);line-height:1.5;">
          零知识端到端加密：仅上传本地 <code>ssh-vault.json</code> 密文（Argon2id + AES-256-GCM），密码与私钥永不以明文离开本机。
        </div>

        <div id="ssh-sync-auth-status" style="padding:10px 12px;border-radius:var(--radius);border:1px solid var(--border);background:var(--panel);font-size:12px;"></div>

        <div id="ssh-sync-login-box" style="display:flex;flex-direction:column;gap:8px;">
          <label class="sftp-field">
            <span>方式一：GitHub Personal Access Token（需勾选 gist 权限）</span>
            <div style="display:flex;gap:6px;">
              <input id="ssh-sync-pat-in" type="password" placeholder="ghp_xxxxxxxxxxxx" style="flex:1;" />
              <button id="ssh-sync-pat-save" class="tool-btn primary" type="button">保存登录</button>
            </div>
          </label>
          <div style="height:1px;background:var(--border);margin:2px 0;"></div>
          <label class="sftp-field">
            <span>方式二：GitHub OAuth Device Flow（填写 OAuth App Client ID）</span>
            <div style="display:flex;gap:6px;">
              <input id="ssh-sync-cid-in" type="text" placeholder="Ov23li..." value="${getClientId()}" style="flex:1;" />
              <button id="ssh-sync-dev-btn" class="tool-btn" type="button">授权登录</button>
            </div>
          </label>
          <div id="ssh-sync-dev-info" class="hidden" style="padding:8px 10px;border-radius:var(--radius-sm);border:1px solid var(--border);background:var(--panel);font-size:12px;display:flex;flex-direction:column;gap:4px;"></div>
        </div>

        <div id="ssh-sync-actions" style="display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center;">
          <div style="display:flex;gap:8px;">
            <button id="ssh-sync-backup-btn" class="tool-btn primary" type="button">立即加密备份</button>
            <button id="ssh-sync-restore-btn" class="tool-btn" type="button">从云端恢复</button>
          </div>
          <button id="ssh-sync-logout-btn" class="tool-btn danger hidden" type="button">退出登录</button>
        </div>

        <div id="ssh-sync-error" class="sftp-connect-error hidden"></div>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const authStatusEl = backdrop.querySelector("#ssh-sync-auth-status") as HTMLElement;
  const loginBox = backdrop.querySelector("#ssh-sync-login-box") as HTMLElement;
  const patIn = backdrop.querySelector("#ssh-sync-pat-in") as HTMLInputElement;
  const patSaveBtn = backdrop.querySelector("#ssh-sync-pat-save") as HTMLButtonElement;
  const cidIn = backdrop.querySelector("#ssh-sync-cid-in") as HTMLInputElement;
  const devBtn = backdrop.querySelector("#ssh-sync-dev-btn") as HTMLButtonElement;
  const devInfo = backdrop.querySelector("#ssh-sync-dev-info") as HTMLElement;
  const backupBtn = backdrop.querySelector("#ssh-sync-backup-btn") as HTMLButtonElement;
  const restoreBtn = backdrop.querySelector("#ssh-sync-restore-btn") as HTMLButtonElement;
  const logoutBtn = backdrop.querySelector("#ssh-sync-logout-btn") as HTMLButtonElement;
  const errEl = backdrop.querySelector("#ssh-sync-error") as HTMLElement;

  const showErr = (msg: string) => {
    errEl.textContent = msg;
    errEl.classList.remove("hidden");
  };
  const clearErr = () => errEl.classList.add("hidden");

  const closeModal = () => {
    abortCtrl?.abort();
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

  const syncUi = () => {
    const token = getSavedGitHubToken();
    const last = getLastSync();
    const lastText = last ? `上次备份：${new Date(last).toLocaleString()}` : "尚未备份";
    if (token) {
      authStatusEl.innerHTML = `<strong style="color:var(--accent);">已连接 GitHub</strong> · ${lastText}`;
      loginBox.classList.add("hidden");
      backupBtn.disabled = false;
      restoreBtn.disabled = false;
      logoutBtn.classList.remove("hidden");
    } else {
      authStatusEl.textContent = `未登录 GitHub · ${lastText}`;
      loginBox.classList.remove("hidden");
      backupBtn.disabled = true;
      restoreBtn.disabled = true;
      logoutBtn.classList.add("hidden");
    }
  };

  patSaveBtn.onclick = () => {
    clearErr();
    const token = patIn.value.trim();
    if (!token) {
      showErr("请输入有效的 GitHub Access Token");
      return;
    }
    saveGitHubToken(token);
    patIn.value = "";
    syncUi();
    showToast("已保存 GitHub 登录凭据", "success", 1800);
  };

  devBtn.onclick = async () => {
    clearErr();
    const clientId = cidIn.value.trim();
    if (!clientId) {
      showErr("请先填写 GitHub OAuth App 的 Client ID");
      return;
    }
    setClientId(clientId);
    abortCtrl?.abort();
    abortCtrl = new AbortController();
    try {
      const code = await startGitHubDeviceFlow(clientId);
      devInfo.classList.remove("hidden");
      devInfo.innerHTML = `
        <div>请打开 <a href="${code.verification_uri}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">${code.verification_uri}</a> 并输入设备码：</div>
        <div style="font-family:monospace;font-size:15px;font-weight:700;letter-spacing:2px;user-select:all;">${code.user_code}</div>
        <div style="color:var(--muted);">正在等待浏览器授权...</div>
      `;
      await pollGitHubDeviceToken(clientId, code.device_code, code.interval, abortCtrl.signal);
      devInfo.classList.add("hidden");
      syncUi();
      showToast("GitHub 授权登录成功", "success", 2000);
    } catch (e) {
      showErr(formatError(e));
    }
  };

  logoutBtn.onclick = () => {
    saveGitHubToken(null);
    syncUi();
    showToast("已退出 GitHub 登录", "info", 1600);
  };

  backupBtn.onclick = async () => {
    clearErr();
    const token = getSavedGitHubToken();
    if (!token) return;
    backupBtn.disabled = true;
    backupBtn.textContent = "备份中...";
    try {
      const rawJson = await sshApi.vaultExportRaw();
      const res = await backupVaultToGist(token, rawJson);
      setLastSync(res.updatedAt || new Date().toISOString());
      syncUi();
      showToast("已加密备份 SSH 主机库到私有 Gist", "success", 2200);
    } catch (e) {
      showErr(formatError(e));
    } finally {
      backupBtn.disabled = false;
      backupBtn.textContent = "立即加密备份";
    }
  };

  restoreBtn.onclick = async () => {
    clearErr();
    const token = getSavedGitHubToken();
    if (!token) return;
    if (!window.confirm("从云端恢复将覆盖本地 SSH 加密主机库（恢复后需输入主密码解锁），确定继续？")) {
      return;
    }
    restoreBtn.disabled = true;
    restoreBtn.textContent = "恢复中...";
    try {
      const rawJson = await restoreVaultFromGist(token);
      await sshApi.vaultImportRaw(rawJson);
      setLastSync(new Date().toISOString());
      syncUi();
      onRestored?.();
      showToast("已从私有 Gist 恢复密文，请输入主密码解锁", "success", 2600);
      closeModal();
    } catch (e) {
      showErr(formatError(e));
    } finally {
      restoreBtn.disabled = false;
      restoreBtn.textContent = "从云端恢复";
    }
  };

  syncUi();
}
