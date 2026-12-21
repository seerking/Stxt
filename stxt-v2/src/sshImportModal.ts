import { sshApi, SshHostSummary } from "./ipc/ssh";
import {
  describeAuthMethod,
  hostDedupKey,
  ParsedSshHost,
  parseSshImportText,
  SshImportFormat,
} from "./sshImport";
import { formatError, showToast } from "./toast";

type DedupMode = "skip" | "overwrite" | "create";

const CLOSE_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;

const FORMAT_LABELS: Record<SshImportFormat, string> = {
  json: "JSON",
  ssh_config: "OpenSSH Config",
  csv: "CSV / TSV",
  lines: "逐行文本",
  empty: "未识别",
};

const EXAMPLE_JSON = JSON.stringify(
  [
    {
      name: "内网节点-01",
      group: "内网",
      host: "192.168.1.10",
      port: 22,
      username: "root",
      password: "your-password",
    },
    {
      name: "应用服务器",
      group: "生产",
      host: "100.64.0.10",
      port: 22,
      username: "ubuntu",
      private_key: "-----BEGIN OPENSSH PRIVATE KEY-----\\n...\\n-----END OPENSSH PRIVATE KEY-----",
      passphrase: "",
    },
  ],
  null,
  2,
);

export function openSshImportModal(onImported?: () => void): void {
  const existing = document.getElementById("ssh-import-modal");
  if (existing) existing.remove();

  const backdrop = document.createElement("div");
  backdrop.id = "ssh-import-modal";
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `
    <div class="modal-card modal-card-md" style="width:min(760px, 94vw);max-height:90vh;display:flex;flex-direction:column;">
      <div class="modal-header">
        <span>批量导入 SSH 主机（支持密码 / 私钥 / 口令）</span>
        <button id="ssh-imp-close" class="tab-close" type="button" title="关闭 (Esc)">${CLOSE_SVG}</button>
      </div>
      <div class="modal-body" style="gap:10px;overflow-y:auto;">
        <div style="font-size:12px;color:var(--muted);line-height:1.5;">
          支持 <b>JSON</b>（含 <code>private_key</code> / <code>private_key_b64</code> / <code>password</code> / <code>passphrase</code>）、<b>OpenSSH Config</b>、<b>CSV/TSV</b>、或逐行文本（<code>user@ip:port 密码</code>）。导入后将直接使用 Argon2id + AES-256-GCM 加密写入本地 SSH 主机库。
        </div>

        <div id="ssh-imp-vault-box" class="hidden" style="padding:10px 12px;border-radius:var(--radius);border:1px solid var(--accent);background:var(--panel);display:flex;flex-direction:column;gap:8px;font-size:12px;">
          <div id="ssh-imp-vault-msg" style="color:var(--fg);"></div>
          <div style="display:flex;gap:6px;">
            <input id="ssh-imp-vault-pw" type="password" placeholder="输入 SSH 主密码（至少 4 位）" style="flex:1;" />
            <button id="ssh-imp-vault-go" class="tool-btn primary" type="button">确认解锁</button>
          </div>
        </div>

        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;">
          <div style="display:flex;gap:6px;align-items:center;">
            <button id="ssh-imp-file-btn" class="tool-btn" type="button">选择导入文件...</button>
            <input id="ssh-imp-file-in" type="file" class="hidden" accept=".json,.csv,.tsv,.txt,.conf,*" />
            <button id="ssh-imp-sample-btn" class="tool-btn" type="button">填入 JSON 示例</button>
          </div>
          <span id="ssh-imp-format-badge" style="font-size:12px;color:var(--muted);">等待输入内容</span>
        </div>

        <textarea id="ssh-imp-text" class="ssh-mgr-key-area" rows="6" placeholder="粘贴 JSON、SSH Config、CSV，或每行一个：root@192.168.1.10:22 密码"></textarea>

        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;">
          <label class="sftp-field" style="flex:1;min-width:160px;">
            <span>默认分组（条目无分组时使用）</span>
            <input id="ssh-imp-group" type="text" placeholder="可选，例如：内网 / 生产" />
          </label>
          <label class="sftp-field" style="flex:1;min-width:180px;">
            <span>重复主机处理（按 用户名@地址:端口）</span>
            <select id="ssh-imp-dedup" style="padding:6px 8px;border-radius:var(--radius);border:1px solid var(--border);background:var(--bg);color:var(--fg);font-size:12px;">
              <option value="skip">跳过已存在（推荐）</option>
              <option value="overwrite">覆盖更新已存在</option>
              <option value="create">全部作为新建导入</option>
            </select>
          </label>
        </div>

        <details id="ssh-imp-shared-key-details" style="font-size:12px;color:var(--muted);border:1px solid var(--border);border-radius:var(--radius);padding:8px 10px;">
          <summary style="cursor:pointer;user-select:none;font-weight:500;color:var(--fg);">可选：统一附带 SSH 私钥（用于批量主机共用同一把密钥）</summary>
          <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span>当导入条目本身未填写私钥时，将自动套用此处私钥：</span>
              <button id="ssh-imp-key-file-btn" class="sftp-mini-btn" type="button">导入本地私钥文件...</button>
              <input id="ssh-imp-key-file-in" type="file" class="hidden" accept=".pem,.key,.ppk,*" />
            </div>
            <textarea id="ssh-imp-shared-key" class="ssh-mgr-key-area" rows="3" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea>
            <input id="ssh-imp-shared-pp" type="password" placeholder="私钥口令（Passphrase，可选）" />
          </div>
        </details>

        <div id="ssh-imp-warnings" class="hidden" style="font-size:12px;color:#b45309;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.35);border-radius:var(--radius);padding:8px 10px;line-height:1.5;"></div>

        <div id="ssh-imp-preview-wrap" class="hidden" style="border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;">
          <div style="display:flex;align-items:center;justify-content:space-between;padding:6px 10px;background:var(--panel);border-bottom:1px solid var(--border);font-size:12px;">
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
              <input id="ssh-imp-select-all" type="checkbox" checked />
              <span id="ssh-imp-preview-summary"></span>
            </label>
          </div>
          <div id="ssh-imp-preview-list" style="max-height:200px;overflow-y:auto;font-size:12px;"></div>
        </div>

        <div id="ssh-imp-error" class="sftp-connect-error hidden"></div>

        <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:4px;">
          <button id="ssh-imp-cancel" class="tool-btn" type="button">取消</button>
          <button id="ssh-imp-submit" class="tool-btn primary" type="button" disabled>导入选中主机</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const vaultBox = backdrop.querySelector("#ssh-imp-vault-box") as HTMLElement;
  const vaultMsg = backdrop.querySelector("#ssh-imp-vault-msg") as HTMLElement;
  const vaultPw = backdrop.querySelector("#ssh-imp-vault-pw") as HTMLInputElement;
  const vaultGoBtn = backdrop.querySelector("#ssh-imp-vault-go") as HTMLButtonElement;
  const fileBtn = backdrop.querySelector("#ssh-imp-file-btn") as HTMLButtonElement;
  const fileIn = backdrop.querySelector("#ssh-imp-file-in") as HTMLInputElement;
  const sampleBtn = backdrop.querySelector("#ssh-imp-sample-btn") as HTMLButtonElement;
  const formatBadge = backdrop.querySelector("#ssh-imp-format-badge") as HTMLElement;
  const textIn = backdrop.querySelector("#ssh-imp-text") as HTMLTextAreaElement;
  const groupIn = backdrop.querySelector("#ssh-imp-group") as HTMLInputElement;
  const dedupSel = backdrop.querySelector("#ssh-imp-dedup") as HTMLSelectElement;
  const sharedKeyBtn = backdrop.querySelector("#ssh-imp-key-file-btn") as HTMLButtonElement;
  const sharedKeyFileIn = backdrop.querySelector("#ssh-imp-key-file-in") as HTMLInputElement;
  const sharedKeyIn = backdrop.querySelector("#ssh-imp-shared-key") as HTMLTextAreaElement;
  const sharedPpIn = backdrop.querySelector("#ssh-imp-shared-pp") as HTMLInputElement;
  const warningsEl = backdrop.querySelector("#ssh-imp-warnings") as HTMLElement;
  const previewWrap = backdrop.querySelector("#ssh-imp-preview-wrap") as HTMLElement;
  const selectAllCb = backdrop.querySelector("#ssh-imp-select-all") as HTMLInputElement;
  const previewSummary = backdrop.querySelector("#ssh-imp-preview-summary") as HTMLElement;
  const previewList = backdrop.querySelector("#ssh-imp-preview-list") as HTMLElement;
  const errEl = backdrop.querySelector("#ssh-imp-error") as HTMLElement;
  const cancelBtn = backdrop.querySelector("#ssh-imp-cancel") as HTMLButtonElement;
  const submitBtn = backdrop.querySelector("#ssh-imp-submit") as HTMLButtonElement;

  let existingHosts: SshHostSummary[] = [];
  let vaultInitialized = false;
  let vaultUnlocked = false;
  let parsedHosts: ParsedSshHost[] = [];
  let selectedIndices = new Set<number>();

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
  (backdrop.querySelector("#ssh-imp-close") as HTMLButtonElement).onclick = closeModal;
  cancelBtn.onclick = closeModal;

  const refreshVaultState = async () => {
    try {
      const status = await sshApi.vaultStatus();
      vaultInitialized = status.initialized;
      vaultUnlocked = status.unlocked;
      existingHosts = status.unlocked ? await sshApi.listHosts() : [];
      if (!status.unlocked) {
        vaultMsg.textContent = status.initialized
          ? "SSH 加密主机库当前已锁定，请先输入主密码解锁后再导入。"
          : "尚未初始化 SSH 加密主机库，请先设置一个主密码（至少 4 位）后再导入。";
        vaultGoBtn.textContent = status.initialized ? "解锁主机库" : "初始化主机库";
        vaultBox.classList.remove("hidden");
      } else {
        vaultBox.classList.add("hidden");
      }
    } catch (e) {
      showErr(formatError(e));
    }
    renderPreview();
  };

  const unlockVault = async () => {
    clearErr();
    const pw = vaultPw.value;
    if (!pw || pw.length < 4) {
      showErr("主密码至少需要 4 位");
      return;
    }
    vaultGoBtn.disabled = true;
    try {
      if (vaultInitialized) {
        await sshApi.vaultUnlock(pw);
      } else {
        await sshApi.vaultInit(pw);
      }
      vaultPw.value = "";
      showToast("SSH 主机库已就绪", "success", 1600);
      await refreshVaultState();
    } catch (e) {
      showErr(formatError(e));
    } finally {
      vaultGoBtn.disabled = false;
    }
  };
  vaultGoBtn.onclick = () => void unlockVault();
  vaultPw.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void unlockVault();
    }
  };

  const effectiveHost = (h: ParsedSshHost): ParsedSshHost => {
    const sharedKey = sharedKeyIn.value.trim();
    const sharedPp = sharedPpIn.value;
    const defaultGroup = groupIn.value.trim();
    return {
      ...h,
      group: h.group || defaultGroup,
      private_key: h.private_key || sharedKey,
      passphrase: h.passphrase || (h.private_key ? "" : sharedPp),
    };
  };

  const existingByKey = () => {
    const map = new Map<string, SshHostSummary>();
    for (const h of existingHosts) {
      map.set(hostDedupKey(h), h);
    }
    return map;
  };

  const updateSubmitBtn = () => {
    const count = selectedIndices.size;
    submitBtn.disabled = count === 0;
    submitBtn.textContent = count > 0 ? `导入选中主机 (${count})` : "导入选中主机";
  };

  const renderPreview = () => {
    const dedupMap = existingByKey();
    if (parsedHosts.length === 0) {
      previewWrap.classList.add("hidden");
      updateSubmitBtn();
      return;
    }
    previewWrap.classList.remove("hidden");
    previewList.innerHTML = "";
    let dupCount = 0;

    parsedHosts.forEach((rawHost, idx) => {
      const h = effectiveHost(rawHost);
      const isDup = dedupMap.has(hostDedupKey(h));
      if (isDup) dupCount++;

      const row = document.createElement("label");
      row.style.cssText =
        "display:grid;grid-template-columns:22px minmax(110px,1.2fr) minmax(130px,1.4fr) 90px auto;gap:8px;align-items:center;padding:6px 10px;border-bottom:1px solid var(--border);cursor:pointer;";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = selectedIndices.has(idx);
      cb.onchange = () => {
        if (cb.checked) selectedIndices.add(idx);
        else selectedIndices.delete(idx);
        selectAllCb.checked = selectedIndices.size === parsedHosts.length;
        updateSubmitBtn();
      };

      const nameEl = document.createElement("span");
      nameEl.style.cssText = "font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      nameEl.textContent = h.group ? `[${h.group}] ${h.name}` : h.name;

      const addrEl = document.createElement("span");
      addrEl.style.cssText = "color:var(--muted);font-family:var(--font-mono,monospace);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      addrEl.textContent = `${h.username}@${h.host}:${h.port}`;

      const authEl = document.createElement("span");
      authEl.style.cssText = "color:var(--muted);white-space:nowrap;";
      authEl.textContent = describeAuthMethod(h);

      const badge = document.createElement("span");
      badge.style.cssText = isDup
        ? "font-size:11px;padding:1px 6px;border-radius:4px;background:rgba(245,158,11,0.16);color:#b45309;white-space:nowrap;"
        : "font-size:11px;padding:1px 6px;border-radius:4px;background:rgba(16,185,129,0.14);color:#047857;white-space:nowrap;";
      badge.textContent = isDup ? "已存在" : "新建";

      row.append(cb, nameEl, addrEl, authEl, badge);
      previewList.appendChild(row);
    });

    previewSummary.textContent = `共解析 ${parsedHosts.length} 台主机（已选 ${selectedIndices.size} 台${dupCount > 0 ? `，其中 ${dupCount} 台与现有重复` : ""}）`;
    selectAllCb.checked = selectedIndices.size === parsedHosts.length;
    updateSubmitBtn();
  };

  const reparse = () => {
    clearErr();
    const res = parseSshImportText(textIn.value);
    formatBadge.textContent =
      res.format === "empty" ? "等待输入内容" : `已识别格式：${FORMAT_LABELS[res.format]}`;
    parsedHosts = res.hosts;
    selectedIndices = new Set(parsedHosts.map((_, idx) => idx));

    if (res.warnings.length > 0) {
      warningsEl.textContent = res.warnings.join("\n");
      warningsEl.style.whiteSpace = "pre-line";
      warningsEl.classList.remove("hidden");
    } else {
      warningsEl.classList.add("hidden");
    }
    renderPreview();
  };

  selectAllCb.onchange = () => {
    if (selectAllCb.checked) {
      selectedIndices = new Set(parsedHosts.map((_, idx) => idx));
    } else {
      selectedIndices.clear();
    }
    renderPreview();
  };

  textIn.oninput = reparse;
  groupIn.oninput = renderPreview;
  sharedKeyIn.oninput = renderPreview;
  sharedPpIn.oninput = renderPreview;

  fileBtn.onclick = () => fileIn.click();
  fileIn.onchange = async () => {
    const file = fileIn.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      textIn.value = content;
      reparse();
      showToast(`已读取文件：${file.name}`, "info", 1600);
    } catch (e) {
      showErr(formatError(e));
    } finally {
      fileIn.value = "";
    }
  };

  sharedKeyBtn.onclick = () => sharedKeyFileIn.click();
  sharedKeyFileIn.onchange = async () => {
    const file = sharedKeyFileIn.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      sharedKeyIn.value = content.trim();
      renderPreview();
      showToast(`已载入统一私钥：${file.name}`, "success", 1800);
    } catch (e) {
      showErr(formatError(e));
    } finally {
      sharedKeyFileIn.value = "";
    }
  };

  sampleBtn.onclick = () => {
    textIn.value = EXAMPLE_JSON;
    reparse();
  };

  submitBtn.onclick = async () => {
    clearErr();
    if (!vaultUnlocked) {
      showErr("请先在上方解锁或初始化 SSH 加密主机库");
      vaultPw.focus();
      return;
    }
    if (selectedIndices.size === 0) return;

    const dedupMode = dedupSel.value as DedupMode;
    const dedupMap = existingByKey();
    let created = 0;
    let updated = 0;
    let skipped = 0;

    submitBtn.disabled = true;
    submitBtn.textContent = "正在加密导入...";
    try {
      for (const idx of Array.from(selectedIndices).sort((a, b) => a - b)) {
        const rawHost = parsedHosts[idx];
        if (!rawHost) continue;
        const h = effectiveHost(rawHost);
        const existingHost = dedupMap.get(hostDedupKey(h));

        if (existingHost && dedupMode === "skip") {
          skipped++;
          continue;
        }

        const targetId = existingHost && dedupMode === "overwrite" ? existingHost.id : null;
        await sshApi.saveHost({
          id: targetId,
          name: h.name,
          group: h.group,
          host: h.host,
          port: h.port,
          username: h.username,
          password: h.password ? h.password : targetId ? null : "",
          private_key: h.private_key ? h.private_key : targetId ? null : "",
          passphrase: h.passphrase ? h.passphrase : targetId ? null : "",
        });

        if (targetId) updated++;
        else created++;
      }

      const parts: string[] = [];
      if (created > 0) parts.push(`新增 ${created} 台`);
      if (updated > 0) parts.push(`更新 ${updated} 台`);
      if (skipped > 0) parts.push(`跳过 ${skipped} 台重复`);
      showToast(`SSH 主机导入完成：${parts.join("，") || "无变更"}`, "success", 2600);
      onImported?.();
      closeModal();
    } catch (e) {
      showErr(formatError(e));
      updateSubmitBtn();
    }
  };

  void refreshVaultState();
}
