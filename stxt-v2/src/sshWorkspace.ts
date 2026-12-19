import { sftpApi } from "./sftpClient";
import { SiteSummary } from "./sftpTypes";
import { mountSshTerminal, SshTerminalInstance } from "./sshTerminal";
import { SshOpenParams } from "./ipc/ssh";

interface SshTab {
  id: string;
  title: string;
  status: "connecting" | "connected" | "closed";
  container: HTMLElement;
  instance: SshTerminalInstance | null;
}

export interface SshWorkspaceController {
  refreshSites: () => Promise<void>;
  openTerminal: (title: string, params: SshOpenParams) => Promise<void>;
}

export function initSshWorkspace(
  rootEl: HTMLElement,
  callbacks: { onOpenSiteManager: () => void },
): SshWorkspaceController {
  rootEl.innerHTML = `
    <aside class="ssh-sidebar" style="width:240px;min-width:200px;border-right:1px solid var(--border-color,#2a2f3a);display:flex;flex-direction:column;background:var(--bg-sidebar,rgba(0,0,0,0.12));">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid var(--border-color,#2a2f3a);">
        <span style="font-size:12px;font-weight:600;">SSH 主机</span>
        <div style="display:flex;gap:4px;">
          <button id="ssh-ws-manage-btn" class="tool-btn" type="button" style="padding:2px 6px;font-size:11px;">管理站点</button>
        </div>
      </div>
      <div style="padding:6px 8px;border-bottom:1px solid var(--border-color,#2a2f3a);">
        <input id="ssh-ws-search" type="text" placeholder="搜索主机 / 分组..." style="width:100%;box-sizing:border-box;padding:4px 8px;font-size:12px;border-radius:4px;border:1px solid var(--border-color,#2a2f3a);background:var(--bg-input,transparent);color:inherit;" />
      </div>
      <div id="ssh-ws-tree" style="flex:1;overflow-y:auto;padding:4px 0;"></div>
    </aside>
    <div class="ssh-main" style="flex:1;min-width:0;display:flex;flex-direction:column;background:#111318;">
      <div id="ssh-ws-tabbar" style="display:flex;align-items:center;gap:2px;padding:4px 8px;background:var(--bg-toolbar,rgba(0,0,0,0.2));border-bottom:1px solid var(--border-color,#2a2f3a);overflow-x:auto;min-height:32px;">
        <span id="ssh-ws-empty-hint" style="font-size:12px;opacity:0.6;">双击左侧主机即可新建 SSH 终端标签页</span>
      </div>
      <div id="ssh-ws-viewport" style="flex:1;min-height:0;position:relative;"></div>
    </div>
  `;

  const treeEl = rootEl.querySelector("#ssh-ws-tree") as HTMLElement;
  const searchEl = rootEl.querySelector("#ssh-ws-search") as HTMLInputElement;
  const tabbarEl = rootEl.querySelector("#ssh-ws-tabbar") as HTMLElement;
  const emptyHintEl = rootEl.querySelector("#ssh-ws-empty-hint") as HTMLElement;
  const viewportEl = rootEl.querySelector("#ssh-ws-viewport") as HTMLElement;
  const manageBtn = rootEl.querySelector("#ssh-ws-manage-btn") as HTMLButtonElement;

  manageBtn.onclick = () => callbacks.onOpenSiteManager();

  const tabs: SshTab[] = [];
  let activeTabId: string | null = null;
  let cachedSites: SiteSummary[] = [];
  let vaultInitialized = false;
  let vaultUnlocked = false;

  function renderTabs() {
    tabbarEl.innerHTML = "";
    if (tabs.length === 0) {
      tabbarEl.appendChild(emptyHintEl);
      return;
    }
    for (const t of tabs) {
      const btn = document.createElement("div");
      const isActive = t.id === activeTabId;
      btn.style.cssText = `display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:4px;font-size:12px;cursor:pointer;user-select:none;background:${isActive ? "rgba(110,168,254,0.18)" : "transparent"};color:${isActive ? "#fff" : "rgba(255,255,255,0.7)"};border:1px solid ${isActive ? "rgba(110,168,254,0.4)" : "transparent"};`;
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
        "background:transparent;border:none;color:inherit;cursor:pointer;font-size:14px;line-height:1;padding:0 2px;opacity:0.7;";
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

  function renderTree() {
    treeEl.innerHTML = "";
    if (vaultInitialized && !vaultUnlocked) {
      const lockBox = document.createElement("div");
      lockBox.style.cssText =
        "padding:16px 12px;text-align:center;display:flex;flex-direction:column;gap:8px;align-items:center;";
      const msg = document.createElement("div");
      msg.style.cssText = "font-size:12px;opacity:0.7;";
      msg.textContent = "站点密码库已加密锁定";
      const unlockBtn = document.createElement("button");
      unlockBtn.type = "button";
      unlockBtn.className = "tool-btn primary";
      unlockBtn.textContent = "解锁站点库";
      unlockBtn.onclick = () => callbacks.onOpenSiteManager();
      lockBox.append(msg, unlockBtn);
      treeEl.appendChild(lockBox);
      return;
    }
    const q = searchEl.value.trim().toLowerCase();
    const filtered = cachedSites.filter(
      (s) =>
        !q ||
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        (s.group || "").toLowerCase().includes(q),
    );
    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.style.cssText = "padding:12px;font-size:12px;opacity:0.6;text-align:center;";
      empty.textContent = cachedSites.length === 0 ? "暂无已保存站点，点击右上角「管理站点」添加" : "无匹配主机";
      treeEl.appendChild(empty);
      return;
    }

    const grouped = new Map<string, SiteSummary[]>();
    for (const s of filtered) {
      const g = (s.group || "").trim() || "默认分组";
      const list = grouped.get(g) ?? [];
      list.push(s);
      grouped.set(g, list);
    }
    const groupNames = Array.from(grouped.keys()).sort((a, b) => {
      if (a === "默认分组") return 1;
      if (b === "默认分组") return -1;
      return a.localeCompare(b);
    });

    for (const gName of groupNames) {
      const wrap = document.createElement("div");
      const header = document.createElement("button");
      header.type = "button";
      header.style.cssText =
        "width:100%;padding:5px 10px;font-size:11px;font-weight:600;opacity:0.75;background:transparent;border:none;color:inherit;cursor:pointer;text-align:left;";
      const listEl = document.createElement("div");
      const items = grouped.get(gName) || [];
      let collapsed = false;
      header.textContent = `▾ ${gName} (${items.length})`;
      header.onclick = () => {
        collapsed = !collapsed;
        listEl.style.display = collapsed ? "none" : "block";
        header.textContent = `${collapsed ? "▸" : "▾"} ${gName} (${items.length})`;
      };

      for (const s of items) {
        const row = document.createElement("button");
        row.type = "button";
        row.style.cssText =
          "width:100%;padding:6px 12px 6px 20px;background:transparent;border:none;color:inherit;cursor:pointer;text-align:left;display:flex;flex-direction:column;gap:2px;";
        row.onmouseenter = () => (row.style.background = "rgba(255,255,255,0.06)");
        row.onmouseleave = () => (row.style.background = "transparent");
        const nameEl = document.createElement("div");
        nameEl.style.cssText = "font-size:12px;font-weight:500;";
        nameEl.textContent = s.name;
        const subEl = document.createElement("div");
        subEl.style.cssText = "font-size:11px;opacity:0.6;";
        const badge = s.has_private_key ? " [密钥]" : s.has_password ? " [密码]" : "";
        subEl.textContent = `${s.username}@${s.host}:${s.port}${badge}`;
        row.append(nameEl, subEl);
        row.ondblclick = () => void openTerminal(s.name, { site_id: s.id });
        listEl.appendChild(row);
      }
      wrap.append(header, listEl);
      treeEl.appendChild(wrap);
    }
  }

  searchEl.oninput = () => renderTree();

  async function refreshSites(): Promise<void> {
    try {
      const status = await sftpApi.vaultStatus();
      vaultInitialized = status.initialized;
      vaultUnlocked = status.unlocked;
      cachedSites = status.unlocked ? await sftpApi.listSites() : [];
    } catch {
      vaultInitialized = false;
      vaultUnlocked = false;
      cachedSites = [];
    }
    renderTree();
  }

  window.addEventListener("stxt:sites-updated", () => {
    void refreshSites();
  });

  void refreshSites();

  return { refreshSites, openTerminal };
}
