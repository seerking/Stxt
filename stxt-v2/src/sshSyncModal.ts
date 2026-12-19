import {
  backupVaultToGist,
  fetchGitHubUser,
  getSavedGitHubToken,
  getSavedGitHubUser,
  restoreVaultFromGist,
  saveGitHubToken,
} from "./githubBackup";
import { sshApi } from "./ipc/ssh";
import { openExternalUrl } from "./ipc/system";
import { formatError, showToast } from "./toast";

const LAST_SYNC_KEY = "stxt.ssh.lastSyncAt";
const CREATE_TOKEN_URL =
  "https://github.com/settings/tokens/new?scopes=gist&description=Stxt+SSH+Sync";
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
          登录 GitHub 后，可将 SSH 主机库加密备份到你的私有 Gist（密码与私钥本地加密后再上传，云端看不到明文）。
        </div>

        <div id="ssh-sync-auth-status" style="padding:10px 12px;border-radius:var(--radius);border:1px solid var(--border);background:var(--panel);font-size:12px;display:flex;align-items:center;gap:10px;"></div>

        <div id="ssh-sync-login-box" style="display:flex;flex-direction:column;gap:8px;">
          <div style="font-size:12px;color:var(--muted);line-height:1.5;">
            第 1 步：<a id="ssh-sync-token-link" href="${CREATE_TOKEN_URL}" style="color:var(--accent);font-weight:500;">点击打开 GitHub 获取授权令牌</a>（已自动勾选所需权限，点页面底部绿色按钮生成后复制）。
          </div>
          <label class="sftp-field">
            <span>第 2 步：粘贴 GitHub 授权令牌并登录</span>
            <div style="display:flex;gap:6px;">
              <input id="ssh-sync-pat-in" type="password" placeholder="粘贴 ghp_... 令牌" style="flex:1;" />
              <button id="ssh-sync-pat-save" class="tool-btn primary" type="button" style="display:inline-flex;align-items:center;gap:6px;">${GH_SVG}<span>登录 GitHub</span></button>
            </div>
          </label>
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
      openExternalUrl(CREATE_TOKEN_URL).catch(() => {
        window.open(CREATE_TOKEN_URL, "_blank", "noopener,noreferrer");
      });
    };
  }

  const syncUi = () => {
    const token = getSavedGitHubToken();
    const user = getSavedGitHubUser();
    const last = getLastSync();
    const lastText = last ? `上次备份：${new Date(last).toLocaleString()}` : "尚未备份";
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
      restoreBtn.disabled = false;
      logoutBtn.classList.remove("hidden");
    } else {
      const text = document.createElement("div");
      text.textContent = `未登录 GitHub · ${lastText}`;
      authStatusEl.appendChild(text);
      loginBox.classList.remove("hidden");
      backupBtn.disabled = true;
      restoreBtn.disabled = true;
      logoutBtn.classList.add("hidden");
    }
  };

  const submitLogin = async () => {
    clearErr();
    const token = patIn.value.trim();
    if (!token) {
      showErr("请先粘贴 GitHub 授权令牌");
      return;
    }
    patSaveBtn.disabled = true;
    patSaveBtn.textContent = "登录中...";
    try {
      const user = await fetchGitHubUser(token);
      saveGitHubToken(token);
      patIn.value = "";
      syncUi();
      notifyAuthChanged();
      showToast(`已登录 GitHub：@${user.login}`, "success", 2000);
    } catch (e) {
      showErr(formatError(e));
    } finally {
      patSaveBtn.disabled = false;
      patSaveBtn.innerHTML = `${GH_SVG}<span>登录 GitHub</span>`;
    }
  };
  patSaveBtn.onclick = () => void submitLogin();
  patIn.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submitLogin();
    }
  };

  logoutBtn.onclick = () => {
    saveGitHubToken(null);
    syncUi();
    notifyAuthChanged();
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
