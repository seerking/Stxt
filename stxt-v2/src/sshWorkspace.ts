import { sshApi, SshHostSummary, SshOpenParams, SshVaultStatus } from "./ipc/ssh";
import { mountSshTerminal, SshTerminalInstance } from "./sshTerminal";
import { formatError, showToast } from "./toast";

interface SshTab {
  id: string;
  title: string;
  status: "connecting" | "connected" | "closed";
  container: HTMLElement;
  instance: SshTerminalInstance | null;
}

export interface SshWorkspaceController {
  refreshHosts: () => Promise<void>;
  openHostManager: () => Promise<void>;
  openTerminal: (title: string, params: SshOpenParams) => Promise<void>;
}

export function initSshWorkspace(rootEl: HTMLElement): SshWorkspaceController {
  rootEl.innerHTML = `
    <aside class="ssh-sidebar" style="width:248px;min-width:200px;border-right:1px solid var(--border-color,#2a2f3a);display:flex;flex-direction:column;background:var(--bg-sidebar,rgba(0,0,0,0.12));">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid var(--border-color,#2a2f3a);gap:6px;">
        <span style="font-size:12px;font-weight:600;">SSH 主机</span>
        <div style="display:flex;gap:4px;">
          <button id="ssh-ws-new-btn" class="tool-btn primary" type="button" style="padding:2px 8px;font-size:11px;">+ 新建</button>
          <button id="ssh-ws-manage-btn" class="tool-btn" type="button" style="padding:2px 6px;font-size:11px;">管理</button>
        </div>
      </div>
      <div style="padding:6px 8px;border-bottom:1px solid var(--border-color,#2a2f3a);">
        <input id="ssh-ws-search" type="text" placeholder="搜索主机 / 分组..." style="width:100%;box-sizing:border-box;padding:4px 8px;font-size:12px;border-radius:4px;border:1px solid var(--border-color,#2a2f3a);background:var(--bg-input,transparent);color:inherit;" />
      </div>
      <div id="ssh-ws-tree" style="flex:1;overflow-y:auto;padding:4px 0;"></div>
    </aside>
    <div class="ssh-main" style="flex:1;min-width:0;display:flex;flex-direction:column;background:#111318;">
      <div id="ssh-ws-tabbar" style="display:flex;align-items:center;gap:4px;padding:4px 8px;background:var(--bg-toolbar,rgba(0,0,0,0.2));border-bottom:1px solid var(--border-color,#2a2f3a);overflow-x:auto;min-height:34px;">
        <span id="ssh-ws-empty-hint" style="font-size:12px;opacity:0.65;">双击左侧 SSH 主机，或点击「+ 新建」添加主机并连接</span>
      </div>
      <div id="ssh-ws-viewport" style="flex:1;min-height:0;position:relative;"></div>
    </div>
  `;

  const treeEl = rootEl.querySelector("#ssh-ws-tree") as HTMLElement;
  const searchEl = rootEl.querySelector("#ssh-ws-search") as HTMLInputElement;
  const tabbarEl = rootEl.querySelector("#ssh-ws-tabbar") as HTMLElement;
  const emptyHintEl = rootEl.querySelector("#ssh-ws-empty-hint") as HTMLElement;
  const viewportEl = rootEl.querySelector("#ssh-ws-viewport") as HTMLElement;
  const newBtn = rootEl.querySelector("#ssh-ws-new-btn") as HTMLButtonElement;
  const manageBtn = rootEl.querySelector("#ssh-ws-manage-btn") as HTMLButtonElement;

  const tabs: SshTab[] = [];
  let activeTabId: string | null = null;
  let cachedHosts: SshHostSummary[] = [];
  let vaultStatus: SshVaultStatus = { initialized: false, unlocked: false, host_count: 0 };

  function renderTabs() {
    tabbarEl.innerHTML = "";
    if (tabs.length === 0) {
      tabbarEl.appendChild(emptyHintEl);
      return;
    }
    for (const t of tabs) {
      const btn = document.createElement("div");
      const isActive = t.id === activeTabId;
      btn.style.cssText = `display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:4px;font-size:12px;cursor:pointer;user-select:none;background:${isActive ? "rgba(110,168,254,0.18)" : "transparent"};color:${isActive ? "#fff" : "rgba(255,255,255,0.72)"};border:1px solid ${isActive ? "rgba(110,168,254,0.42)" : "transparent"};`;
      const dot = document.createElement("span");
      const dotColor =
        t.status === "connected" ? "#3fb950" : t.status === "connecting" ? "#d29922" : "#f85149";
      dot.style.cssText = `width:7px;height:7px;border-radius:50%;background:${dotColor};display:inline-block;`;
      const label = document.createElement("span");
      label.textContent = t.title;
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.textContent = "×";
      closeBtn.style.cssText =
        "background:transparent;border:none;color:inherit;cursor:pointer;font-size:14px;line-height:1;padding:0 2px;opacity:0.75;";
      closeBtn.onclick = (e) => {
        e.stopPropagation();
        closeTab(t.id);
      };
      btn.onclick = () => activateTab(t.id);
      btn.append(dot, label, closeBtn);
      tabbarEl.appendChild(btn);
    }
  }

  function activateTab(id: string) {
    activeTabId = id;
    for (const t of tabs) {
      const active = t.id === id;
      t.container.style.display = active ? "block" : "none";
      if (active && t.instance) {
        t.instance.fit();
        t.instance.focus();
      }
    }
    renderTabs();
  }

  function closeTab(id: string) {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const [removed] = tabs.splice(idx, 1);
    removed.instance?.dispose();
    removed.container.remove();
    if (activeTabId === id) {
      const next = tabs[Math.min(idx, tabs.length - 1)];
      activeTabId = next ? next.id : null;
      if (next) activateTab(next.id);
    }
    renderTabs();
  }

  async function openTerminal(title: string, params: SshOpenParams): Promise<void> {
    const id = `sshtab_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const container = document.createElement("div");
    container.style.cssText = "position:absolute;inset:0;padding:6px;display:none;";
    viewportEl.appendChild(container);
    const tab: SshTab = { id, title, status: "connecting", container, instance: null };
    tabs.push(tab);
    activateTab(id);
    const instance = await mountSshTerminal(container, params, (status) => {
      tab.status = status;
      renderTabs();
    });
    tab.instance = instance;
    if (activeTabId === id) {
      instance.fit();
      instance.focus();
    }
  }

  function groupHosts(hosts: SshHostSummary[]): Array<[string, SshHostSummary[]]> {
    const grouped = new Map<string, SshHostSummary[]>();
    for (const s of hosts) {
      const g = (s.group || "").trim() || "默认分组";
      const list = grouped.get(g) ?? [];
      list.push(s);
      grouped.set(g, list);
    }
    return Array.from(grouped.keys())
      .sort((a, b) => {
        if (a === "默认分组") return 1;
        if (b === "默认分组") return -1;
        return a.localeCompare(b);
      })
      .map((name) => [name, grouped.get(name) || []]);
  }

  function renderTree() {
    treeEl.innerHTML = "";
    if (vaultStatus.initialized && !vaultStatus.unlocked) {
      const lockBox = document.createElement("div");
      lockBox.style.cssText =
        "padding:16px 12px;text-align:center;display:flex;flex-direction:column;gap:8px;align-items:center;";
      const msg = document.createElement("div");
      msg.style.cssText = "font-size:12px;opacity:0.75;";
      msg.textContent = "SSH 主机密码库已加密锁定";
      const unlockBtn = document.createElement("button");
      unlockBtn.type = "button";
      unlockBtn.className = "tool-btn primary";
      unlockBtn.textContent = "解锁 SSH 主机库";
      unlockBtn.onclick = () => void openHostManager();
      lockBox.append(msg, unlockBtn);
      treeEl.appendChild(lockBox);
      return;
    }

    const q = searchEl.value.trim().toLowerCase();
    const filtered = cachedHosts.filter(
      (s) =>
        !q ||
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        (s.group || "").toLowerCase().includes(q),
    );
    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.style.cssText = "padding:14px 12px;font-size:12px;opacity:0.65;text-align:center;";
      empty.textContent =
        cachedHosts.length === 0 ? "暂无 SSH 主机，点击右上角「+ 新建」添加" : "无匹配主机";
      treeEl.appendChild(empty);
      return;
    }

    for (const [gName, items] of groupHosts(filtered)) {
      const wrap = document.createElement("div");
      const header = document.createElement("button");
      header.type = "button";
      header.style.cssText =
        "width:100%;padding:5px 10px;font-size:11px;font-weight:600;opacity:0.75;background:transparent;border:none;color:inherit;cursor:pointer;text-align:left;";
      const listEl = document.createElement("div");
      let collapsed = false;
      header.textContent = `▾ ${gName} (${items.length})`;
      header.onclick = () => {
        collapsed = !collapsed;
        listEl.style.display = collapsed ? "none" : "block";
        header.textContent = `${collapsed ? "▸" : "▾"} ${gName} (${items.length})`;
      };

      for (const s of items) {
        const row = document.createElement("div");
        row.style.cssText =
          "padding:6px 10px 6px 18px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:6px;";
        row.onmouseenter = () => (row.style.background = "rgba(255,255,255,0.06)");
        row.onmouseleave = () => (row.style.background = "transparent");

        const meta = document.createElement("div");
        meta.style.cssText = "min-width:0;flex:1;";
        const nameEl = document.createElement("div");
        nameEl.style.cssText = "font-size:12px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
        nameEl.textContent = s.name;
        const subEl = document.createElement("div");
        subEl.style.cssText = "font-size:11px;opacity:0.6;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
        const badge = s.has_private_key ? " [密钥]" : s.has_password ? " [密码]" : "";
        subEl.textContent = `${s.username}@${s.host}:${s.port}${badge}`;
        meta.append(nameEl, subEl);

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.textContent = "编辑";
        editBtn.title = "编辑 SSH 主机";
        editBtn.style.cssText =
          "background:transparent;border:1px solid var(--border-color,#2a2f3a);border-radius:3px;color:inherit;font-size:10px;padding:1px 5px;cursor:pointer;opacity:0.7;";
        editBtn.onclick = (e) => {
          e.stopPropagation();
          void openHostManager(s.id);
        };

        row.ondblclick = () => void openTerminal(s.name, { site_id: s.id });
        row.append(meta, editBtn);
        listEl.appendChild(row);
      }
      wrap.append(header, listEl);
      treeEl.appendChild(wrap);
    }
  }

  async function refreshHosts(): Promise<void> {
    try {
      vaultStatus = await sshApi.vaultStatus();
      cachedHosts = vaultStatus.unlocked ? await sshApi.listHosts() : [];
    } catch {
      vaultStatus = { initialized: false, unlocked: false, host_count: 0 };
      cachedHosts = [];
    }
    renderTree();
  }

  async function openHostManager(initialHostId?: string): Promise<void> {
    await refreshHosts();
    const existing = document.getElementById("ssh-host-manager-modal");
    if (existing) existing.remove();

    let editingId: string | null = initialHostId ?? null;

    const backdrop = document.createElement("div");
    backdrop.id = "ssh-host-manager-modal";
    backdrop.className = "modal-backdrop";
    backdrop.style.zIndex = "9998";
    backdrop.innerHTML = `
      <div class="sftp-connect-dialog" style="width:820px;max-width:94vw;max-height:88vh;display:flex;flex-direction:column;">
        <div class="modal-header">
          <h3>SSH 主机管理与连接</h3>
          <button id="ssh-mgr-close" class="modal-close" type="button" aria-label="关闭">×</button>
        </div>
        <div class="sftp-connect-body" style="flex:1;min-height:0;overflow:hidden;">
          <aside class="sftp-site-sidebar">
            <div class="sftp-site-sidebar-head">
              <span>已保存 SSH 主机</span>
              <button id="ssh-mgr-new" class="sftp-mini-btn" type="button">+ 新建</button>
            </div>
            <div id="ssh-mgr-vault-banner" class="sftp-vault-banner hidden">
              <div id="ssh-mgr-vault-text"></div>
              <button id="ssh-mgr-vault-btn" class="tool-btn primary" type="button">解锁主机库</button>
            </div>
            <div id="ssh-mgr-list" class="sftp-site-list"></div>
          </aside>
          <section class="sftp-connect-form" style="overflow-y:auto;">
            <div class="sftp-form-head">
              <span id="ssh-mgr-form-title">新建 SSH 主机</span>
            </div>
            <div id="ssh-mgr-vault-inline" class="hidden" style="margin-bottom:10px;padding:10px;border-radius:6px;border:1px solid var(--border-color,#d0d7de);background:rgba(110,168,254,0.08);display:flex;flex-direction:column;gap:8px;">
              <div id="ssh-mgr-vault-inline-msg" style="font-size:12px;"></div>
              <div style="display:flex;gap:8px;">
                <input id="ssh-mgr-master-pw" type="password" placeholder="输入 SSH 主密码（至少 4 位）" style="flex:1;" />
                <button id="ssh-mgr-master-go" class="tool-btn primary" type="button">确认</button>
              </div>
            </div>
            <div class="sftp-form-grid">
              <label class="sftp-field">
                <span>主机备注名称</span>
                <input id="ssh-in-name" type="text" placeholder="例如：生产服务器 / 跳板机" />
              </label>
              <label class="sftp-field">
                <span>分组（可选）</span>
                <input id="ssh-in-group" type="text" list="ssh-group-datalist" placeholder="默认分组" />
                <datalist id="ssh-group-datalist"></datalist>
              </label>
              <label class="sftp-field sftp-field-host">
                <span>主机地址 (Host / IP)</span>
                <input id="ssh-in-host" type="text" placeholder="192.168.1.10 或 example.com" />
              </label>
              <label class="sftp-field sftp-field-port">
                <span>端口</span>
                <input id="ssh-in-port" type="number" min="1" max="65535" value="22" />
              </label>
              <label class="sftp-field">
                <span>用户名</span>
                <input id="ssh-in-user" type="text" placeholder="root / ubuntu" />
              </label>
              <label class="sftp-field">
                <span id="ssh-in-pass-label">密码</span>
                <input id="ssh-in-pass" type="password" placeholder="输入登录密码" />
              </label>
              <label class="sftp-field sftp-field-full">
                <span id="ssh-in-key-label">SSH 私钥（可选，PEM / OpenSSH）</span>
                <textarea id="ssh-in-key" rows="3" placeholder="粘贴私钥内容（-----BEGIN OPENSSH PRIVATE KEY-----）" style="font-family:monospace;font-size:12px;resize:vertical;"></textarea>
              </label>
              <label class="sftp-field sftp-field-full">
                <span id="ssh-in-pp-label">私钥口令（Passphrase，可选）</span>
                <input id="ssh-in-pp" type="password" placeholder="若私钥已加密则填写口令" />
              </label>
            </div>
            <div id="ssh-mgr-error" class="sftp-connect-error hidden"></div>
            <div class="sftp-form-actions">
              <div class="sftp-form-actions-left">
                <button id="ssh-mgr-save" class="tool-btn" type="button">保存到 SSH 主机库</button>
                <button id="ssh-mgr-del" class="tool-btn danger hidden" type="button">删除</button>
              </div>
              <div class="sftp-form-actions-right">
                <button id="ssh-mgr-cancel" class="tool-btn" type="button">取消</button>
                <button id="ssh-mgr-connect" class="tool-btn primary" type="button">连接 SSH</button>
              </div>
            </div>
          </section>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const listEl = backdrop.querySelector("#ssh-mgr-list") as HTMLElement;
    const bannerEl = backdrop.querySelector("#ssh-mgr-vault-banner") as HTMLElement;
    const bannerText = backdrop.querySelector("#ssh-mgr-vault-text") as HTMLElement;
    const bannerBtn = backdrop.querySelector("#ssh-mgr-vault-btn") as HTMLButtonElement;
    const vaultInline = backdrop.querySelector("#ssh-mgr-vault-inline") as HTMLElement;
    const vaultInlineMsg = backdrop.querySelector("#ssh-mgr-vault-inline-msg") as HTMLElement;
    const masterPwInput = backdrop.querySelector("#ssh-mgr-master-pw") as HTMLInputElement;
    const masterGoBtn = backdrop.querySelector("#ssh-mgr-master-go") as HTMLButtonElement;
    const formTitle = backdrop.querySelector("#ssh-mgr-form-title") as HTMLElement;
    const datalistEl = backdrop.querySelector("#ssh-group-datalist") as HTMLDataListElement;
    const inName = backdrop.querySelector("#ssh-in-name") as HTMLInputElement;
    const inGroup = backdrop.querySelector("#ssh-in-group") as HTMLInputElement;
    const inHost = backdrop.querySelector("#ssh-in-host") as HTMLInputElement;
    const inPort = backdrop.querySelector("#ssh-in-port") as HTMLInputElement;
    const inUser = backdrop.querySelector("#ssh-in-user") as HTMLInputElement;
    const inPass = backdrop.querySelector("#ssh-in-pass") as HTMLInputElement;
    const inPassLabel = backdrop.querySelector("#ssh-in-pass-label") as HTMLElement;
    const inKey = backdrop.querySelector("#ssh-in-key") as HTMLTextAreaElement;
    const inKeyLabel = backdrop.querySelector("#ssh-in-key-label") as HTMLElement;
    const inPp = backdrop.querySelector("#ssh-in-pp") as HTMLInputElement;
    const inPpLabel = backdrop.querySelector("#ssh-in-pp-label") as HTMLElement;
    const errEl = backdrop.querySelector("#ssh-mgr-error") as HTMLElement;
    const btnDel = backdrop.querySelector("#ssh-mgr-del") as HTMLButtonElement;

    const showErr = (msg: string) => {
      errEl.textContent = msg;
      errEl.classList.remove("hidden");
    };
    const clearErr = () => errEl.classList.add("hidden");

    const promptMasterPassword = (onDone?: () => void) => {
      vaultInline.classList.remove("hidden");
      vaultInlineMsg.textContent = vaultStatus.initialized
        ? "请输入 SSH 独立主密码以解锁主机库："
        : "首次使用 SSH 主机库，请创建独立主密码（与 SFTP 密码库互不影响）：";
      masterPwInput.value = "";
      masterPwInput.focus();
      masterGoBtn.onclick = async () => {
        const pw = masterPwInput.value;
        if (pw.length < 4) {
          showErr("主密码长度至少需要 4 位");
          return;
        }
        clearErr();
        try {
          if (vaultStatus.initialized) {
            await sshApi.vaultUnlock(pw);
          } else {
            await sshApi.vaultInit(pw);
          }
          vaultInline.classList.add("hidden");
          await refreshHosts();
          renderModalList();
          showToast("SSH 主机库已解锁", "success", 1800);
          onDone?.();
        } catch (e) {
          showErr(formatError(e));
        }
      };
    };

    const selectHost = (h: SshHostSummary) => {
      editingId = h.id;
      formTitle.textContent = `已选主机：${h.name}`;
      inName.value = h.name;
      inGroup.value = h.group || "";
      inHost.value = h.host;
      inPort.value = String(h.port);
      inUser.value = h.username;
      inPass.value = "";
      inPass.placeholder = h.has_password ? "已加密保存（留空沿用原密码）" : "未保存密码";
      inPassLabel.textContent = h.has_password ? "密码（已加密保存）" : "密码";
      inKey.value = "";
      inKey.placeholder = h.has_private_key
        ? "已加密保存私钥（留空沿用原私钥）"
        : "粘贴私钥内容（-----BEGIN OPENSSH PRIVATE KEY-----）";
      inKeyLabel.textContent = h.has_private_key ? "SSH 私钥（已加密保存）" : "SSH 私钥（可选，PEM / OpenSSH）";
      inPp.value = "";
      inPp.placeholder = h.has_passphrase ? "已加密保存（留空沿用原口令）" : "若私钥已加密则填写口令";
      inPpLabel.textContent = h.has_passphrase ? "私钥口令（已加密保存）" : "私钥口令（Passphrase，可选）";
      btnDel.classList.remove("hidden");
      clearErr();
      renderModalList();
    };

    const resetForm = () => {
      editingId = null;
      formTitle.textContent = "新建 SSH 主机";
      inName.value = "";
      inGroup.value = "";
      inHost.value = "";
      inPort.value = "22";
      inUser.value = "";
      inPass.value = "";
      inPass.placeholder = "输入登录密码";
      inPassLabel.textContent = "密码";
      inKey.value = "";
      inKey.placeholder = "粘贴私钥内容（-----BEGIN OPENSSH PRIVATE KEY-----）";
      inKeyLabel.textContent = "SSH 私钥（可选，PEM / OpenSSH）";
      inPp.value = "";
      inPp.placeholder = "若私钥已加密则填写口令";
      inPpLabel.textContent = "私钥口令（Passphrase，可选）";
      btnDel.classList.add("hidden");
      clearErr();
      renderModalList();
      inHost.focus();
    };

    const renderModalList = () => {
      listEl.innerHTML = "";
      datalistEl.innerHTML = "";
      const groups = new Set<string>();
      for (const h of cachedHosts) {
        if (h.group?.trim()) groups.add(h.group.trim());
      }
      for (const g of Array.from(groups).sort()) {
        const opt = document.createElement("option");
        opt.value = g;
        datalistEl.appendChild(opt);
      }

      if (!vaultStatus.initialized) {
        bannerEl.classList.remove("hidden");
        bannerText.textContent = "尚未创建 SSH 独立主密码库";
        bannerBtn.textContent = "创建 SSH 密码库";
        bannerBtn.onclick = () => promptMasterPassword();
        return;
      }
      if (!vaultStatus.unlocked) {
        bannerEl.classList.remove("hidden");
        bannerText.textContent = "SSH 主机库已加密锁定";
        bannerBtn.textContent = "解锁查看主机";
        bannerBtn.onclick = () => promptMasterPassword();
        return;
      }
      bannerEl.classList.add("hidden");

      if (cachedHosts.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sftp-muted-note";
        empty.textContent = "尚未保存 SSH 主机，填写右侧信息后点击「保存到 SSH 主机库」";
        listEl.appendChild(empty);
        return;
      }

      for (const [gName, items] of groupHosts(cachedHosts)) {
        const groupWrap = document.createElement("div");
        const header = document.createElement("div");
        header.style.cssText = "padding:4px 8px;font-size:11px;font-weight:600;opacity:0.75;";
        header.textContent = `▾ ${gName} (${items.length})`;
        groupWrap.appendChild(header);
        for (const h of items) {
          const item = document.createElement("button");
          item.type = "button";
          item.className = `sftp-site-item${editingId === h.id ? " active" : ""}`;
          const title = document.createElement("div");
          title.className = "sftp-site-item-name";
          title.textContent = h.name;
          const sub = document.createElement("div");
          sub.className = "sftp-site-item-sub";
          const badge = h.has_private_key ? " [密钥]" : h.has_password ? " [密码]" : "";
          sub.textContent = `${h.username}@${h.host}:${h.port}${badge}`;
          item.append(title, sub);
          item.onclick = () => selectHost(h);
          item.ondblclick = () => {
            backdrop.remove();
            void openTerminal(h.name, { site_id: h.id });
          };
          groupWrap.appendChild(item);
        }
        listEl.appendChild(groupWrap);
      }
    };

    const doSave = async () => {
      clearErr();
      const host = inHost.value.trim();
      const username = inUser.value.trim();
      const port = Number(inPort.value) || 22;
      if (!host || !username) {
        showErr("请先填写主机地址和用户名");
        return;
      }
      if (!vaultStatus.unlocked) {
        promptMasterPassword(() => void doSave());
        return;
      }
      try {
        const saved = await sshApi.saveHost({
          id: editingId,
          name: inName.value.trim() || `${username}@${host}`,
          group: inGroup.value.trim(),
          host,
          port,
          username,
          password: editingId ? (inPass.value.length > 0 ? inPass.value : null) : inPass.value,
          private_key: editingId
            ? (inKey.value.trim().length > 0 ? inKey.value.trim() : null)
            : inKey.value.trim(),
          passphrase: editingId ? (inPp.value.length > 0 ? inPp.value : null) : inPp.value,
        });
        await refreshHosts();
        selectHost(saved);
        showToast(`已保存 SSH 主机：${saved.name}`, "success", 2000);
      } catch (e) {
        showErr(formatError(e));
      }
    };

    (backdrop.querySelector("#ssh-mgr-close") as HTMLButtonElement).onclick = () => backdrop.remove();
    (backdrop.querySelector("#ssh-mgr-cancel") as HTMLButtonElement).onclick = () => backdrop.remove();
    (backdrop.querySelector("#ssh-mgr-new") as HTMLButtonElement).onclick = () => resetForm();
    (backdrop.querySelector("#ssh-mgr-save") as HTMLButtonElement).onclick = () => void doSave();
    btnDel.onclick = async () => {
      if (!editingId) return;
      try {
        await sshApi.deleteHost(editingId);
        await refreshHosts();
        resetForm();
        showToast("已删除 SSH 主机", "info", 1800);
      } catch (e) {
        showErr(formatError(e));
      }
    };
    (backdrop.querySelector("#ssh-mgr-connect") as HTMLButtonElement).onclick = () => {
      const host = inHost.value.trim();
      const username = inUser.value.trim();
      const port = Number(inPort.value) || 22;
      if (!editingId && (!host || !username)) {
        showErr("请先填写主机地址和用户名");
        return;
      }
      const title = inName.value.trim() || `${username}@${host}` || "SSH 终端";
      backdrop.remove();
      void openTerminal(title, {
        site_id: editingId,
        host: host || undefined,
        port,
        username: username || undefined,
        password: inPass.value || undefined,
        private_key: inKey.value.trim() || undefined,
        passphrase: inPp.value || undefined,
      });
    };

    renderModalList();
    if (initialHostId) {
      const found = cachedHosts.find((h) => h.id === initialHostId);
      if (found) selectHost(found);
    } else if (!vaultStatus.unlocked && vaultStatus.initialized) {
      promptMasterPassword();
    }
  }

  newBtn.onclick = () => void openHostManager();
  manageBtn.onclick = () => void openHostManager();
  searchEl.oninput = () => renderTree();

  void refreshHosts();

  return { refreshHosts, openHostManager, openTerminal };
}
