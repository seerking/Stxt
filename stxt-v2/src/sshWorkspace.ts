import { sshApi, SshHostSummary, SshOpenParams, SshVaultStatus } from "./ipc/ssh";
import { resolveSshTheme } from "./sshTerminal";
import type { SshTerminalInstance, SshThemeId, SshThemePreference } from "./sshTerminal";
import { formatError, showToast } from "./toast";

interface SshTab {
  id: string;
  title: string;
  params: SshOpenParams;
  status: "connecting" | "connected" | "closed";
  container: HTMLElement;
  instance: SshTerminalInstance | null;
}

export interface SshWorkspaceController {
  refreshHosts: () => Promise<void>;
  openHostManager: (initialHostId?: string, defaultGroup?: string) => Promise<void>;
  openTerminal: (title: string, params: SshOpenParams) => Promise<void>;
}

const CLOSE_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
const THEME_STORAGE_KEY = "stxt.ssh.theme.v2";
const FONT_SIZE_STORAGE_KEY = "stxt.ssh.fontSize";

const THEME_OPTIONS: Array<{ id: SshThemePreference; label: string }> = [
  { id: "auto", label: "跟随界面" },
  { id: "tokyo-night", label: "Tokyo Night" },
  { id: "one-dark", label: "One Dark" },
  { id: "dracula", label: "Dracula" },
  { id: "solarized-light", label: "Solarized Light" },
];

function loadThemePreference(): SshThemePreference {
  try {
    const val = localStorage.getItem(THEME_STORAGE_KEY) as SshThemePreference | null;
    if (val && THEME_OPTIONS.some((t) => t.id === val)) return val;
  } catch {
    // ignore
  }
  return "auto";
}

function uiIsDark(): boolean {
  return document.documentElement.getAttribute("data-theme") === "dark";
}

function loadFontSize(): number {
  try {
    const raw = Number(localStorage.getItem(FONT_SIZE_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= 11 && raw <= 22) return raw;
  } catch {
    // ignore
  }
  return 13;
}

interface CtxMenuItem {
  label: string;
  danger?: boolean;
  onClick: () => void;
}

let activeCtxMenu: HTMLElement | null = null;
function closeCtxMenu() {
  if (activeCtxMenu) {
    activeCtxMenu.remove();
    activeCtxMenu = null;
  }
}

function showCtxMenu(x: number, y: number, items: Array<CtxMenuItem | "sep">) {
  closeCtxMenu();
  const menu = document.createElement("div");
  menu.className = "ssh-ctx-menu";
  for (const item of items) {
    if (item === "sep") {
      const sep = document.createElement("div");
      sep.className = "ssh-ctx-sep";
      menu.appendChild(sep);
      continue;
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `ssh-ctx-item${item.danger ? " danger" : ""}`;
    btn.textContent = item.label;
    btn.onclick = () => {
      closeCtxMenu();
      item.onClick();
    };
    menu.appendChild(btn);
  }
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  const clampedX = Math.min(x, window.innerWidth - rect.width - 8);
  const clampedY = Math.min(y, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.max(4, clampedX)}px`;
  menu.style.top = `${Math.max(4, clampedY)}px`;
  activeCtxMenu = menu;
}

document.addEventListener("click", () => closeCtxMenu());
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeCtxMenu();
});

export function initSshWorkspace(rootEl: HTMLElement): SshWorkspaceController {
  let themePreference: SshThemePreference = loadThemePreference();
  const currentTheme = (): SshThemeId => resolveSshTheme(themePreference, uiIsDark());
  let currentFontSize: number = loadFontSize();

  rootEl.innerHTML = `
    <aside class="ssh-ws-sidebar">
      <div class="ssh-ws-side-tabs" role="tablist">
        <button id="ssh-ws-side-hosts-tab" class="ssh-ws-side-tab active" type="button" role="tab">主机</button>
        <button id="ssh-ws-side-snips-tab" class="ssh-ws-side-tab" type="button" role="tab">命令片段</button>
      </div>
      <div id="ssh-ws-side-hosts-panel" class="ssh-ws-side-panel">
        <div class="ssh-ws-sidebar-head">
          <span class="ssh-ws-sidebar-title">SSH 主机</span>
          <div style="display:flex;gap:4px;">
            <button id="ssh-ws-new-btn" class="tool-btn primary" type="button" style="padding:3px 9px;font-size:12px;">+ 新建</button>
            <button id="ssh-ws-import-btn" class="tool-btn" type="button" style="padding:3px 8px;font-size:12px;" title="批量导入 SSH 主机（JSON / SSH Config / CSV / 文本）">导入</button>
            <button id="ssh-ws-manage-btn" class="tool-btn" type="button" style="padding:3px 8px;font-size:12px;">管理</button>
          </div>
        </div>
        <div class="ssh-ws-search-wrap">
          <input id="ssh-ws-search" class="ssh-ws-search" type="text" placeholder="搜索主机名称 / IP / 分组..." />
        </div>
        <div id="ssh-ws-tree" class="ssh-ws-tree"></div>
      </div>
      <div id="ssh-ws-side-snips-panel" class="ssh-ws-side-panel hidden"></div>
      <div style="border-top:1px solid var(--border);padding:8px 10px;background:var(--surface);">
        <button id="ssh-ws-sync-btn" type="button" style="width:100%;display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:var(--radius-sm);border:1px solid var(--border);background:var(--panel);color:var(--text);font-size:12px;cursor:pointer;text-align:left;"></button>
      </div>
    </aside>
    <div class="ssh-ws-main">
      <div id="ssh-ws-tabbar" class="ssh-ws-tabbar">
        <div id="ssh-ws-tabs-scroll" class="ssh-ws-tabs-scroll">
          <span id="ssh-ws-empty-hint" class="ssh-ws-empty-hint">双击左侧 SSH 主机，或点击「+ 新建」添加主机并连接</span>
        </div>
        <div class="ssh-ws-tabbar-tools">
          <button id="ssh-ws-split-btn" class="ssh-ws-tool-btn" type="button" title="左右分屏显示两个终端">分屏</button>
          <button id="ssh-ws-cmd-btn" class="ssh-ws-tool-btn" type="button" title="快捷命令面板">快捷命令</button>
          <button id="ssh-ws-mon-btn" class="ssh-ws-tool-btn" type="button" title="无 Agent 实时监控面板">监控</button>
          <button id="ssh-ws-reconnect-btn" class="ssh-ws-tool-btn hidden" type="button" title="重新连接当前终端">重连</button>
          <button id="ssh-ws-find-btn" class="ssh-ws-tool-btn" type="button" title="终端内查找 (Ctrl+Shift+F)">查找</button>
          <select id="ssh-ws-theme-sel" class="ssh-ws-tool-select" title="终端配色主题">
            ${THEME_OPTIONS.map((t) => `<option value="${t.id}"${t.id === themePreference ? " selected" : ""}>${t.label}</option>`).join("")}
          </select>
          <button id="ssh-ws-font-dec" class="ssh-ws-tool-btn" type="button" title="减小字号">A-</button>
          <span id="ssh-ws-font-label" class="ssh-ws-font-label">${currentFontSize}px</span>
          <button id="ssh-ws-font-inc" class="ssh-ws-tool-btn" type="button" title="增大字号">A+</button>
        </div>
      </div>
      <div id="ssh-ws-searchbar" class="ssh-ws-searchbar hidden">
        <input id="ssh-ws-term-search-input" type="text" placeholder="搜索终端输出..." />
        <button id="ssh-ws-find-prev" class="ssh-ws-tool-btn" type="button">上一个</button>
        <button id="ssh-ws-find-next" class="ssh-ws-tool-btn" type="button">下一个</button>
        <button id="ssh-ws-find-close" class="ssh-ws-tool-btn" type="button">关闭</button>
      </div>
      <div class="ssh-ws-body-row">
        <div id="ssh-ws-viewport" class="ssh-ws-viewport" style="flex:1;min-width:0;"></div>
        <aside id="ssh-ws-cmd-drawer" class="ssh-qc-drawer hidden"></aside>
        <aside id="ssh-ws-mon-drawer" class="ssh-mon-drawer hidden"></aside>
      </div>
    </div>
  `;

  const sideHostsTab = rootEl.querySelector("#ssh-ws-side-hosts-tab") as HTMLButtonElement;
  const sideSnipsTab = rootEl.querySelector("#ssh-ws-side-snips-tab") as HTMLButtonElement;
  const sideHostsPanel = rootEl.querySelector("#ssh-ws-side-hosts-panel") as HTMLElement;
  const sideSnipsPanel = rootEl.querySelector("#ssh-ws-side-snips-panel") as HTMLElement;
  const splitBtn = rootEl.querySelector("#ssh-ws-split-btn") as HTMLButtonElement;
  const cmdBtn = rootEl.querySelector("#ssh-ws-cmd-btn") as HTMLButtonElement;
  const cmdDrawer = rootEl.querySelector("#ssh-ws-cmd-drawer") as HTMLElement;
  const monBtn = rootEl.querySelector("#ssh-ws-mon-btn") as HTMLButtonElement;
  const monDrawer = rootEl.querySelector("#ssh-ws-mon-drawer") as HTMLElement;

  const treeEl = rootEl.querySelector("#ssh-ws-tree") as HTMLElement;
  const searchEl = rootEl.querySelector("#ssh-ws-search") as HTMLInputElement;
  const tabsScrollEl = rootEl.querySelector("#ssh-ws-tabs-scroll") as HTMLElement;
  const emptyHintEl = rootEl.querySelector("#ssh-ws-empty-hint") as HTMLElement;
  const viewportEl = rootEl.querySelector("#ssh-ws-viewport") as HTMLElement;
  const newBtn = rootEl.querySelector("#ssh-ws-new-btn") as HTMLButtonElement;
  const importBtn = rootEl.querySelector("#ssh-ws-import-btn") as HTMLButtonElement;
  const manageBtn = rootEl.querySelector("#ssh-ws-manage-btn") as HTMLButtonElement;
  const syncBtn = rootEl.querySelector("#ssh-ws-sync-btn") as HTMLButtonElement;
  const GH_ICON = `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" style="flex-shrink:0;"><path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.06 11.06 0 0 1 5.79 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.39-5.25 5.67.41.36.78 1.06.78 2.14 0 1.54-.01 2.79-.01 3.17 0 .31.21.67.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/></svg>`;
  const renderGithubFooter = () => {
    try {
      const token = localStorage.getItem("stxt.github.token");
      const rawUser = localStorage.getItem("stxt.github.user");
      const user = rawUser ? (JSON.parse(rawUser) as { login?: string; avatar_url?: string }) : null;
      syncBtn.innerHTML = "";
      if (token && user?.login) {
        if (user.avatar_url) {
          const img = document.createElement("img");
          img.src = user.avatar_url;
          img.alt = user.login;
          img.style.cssText = "width:18px;height:18px;border-radius:50%;flex-shrink:0;";
          syncBtn.appendChild(img);
        }
        const span = document.createElement("span");
        span.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;";
        span.textContent = `@${user.login} · 云同步`;
        syncBtn.appendChild(span);
      } else if (token) {
        syncBtn.innerHTML = `${GH_ICON}<span style="flex:1;">GitHub 已登录 · 云同步</span>`;
      } else {
        syncBtn.innerHTML = `${GH_ICON}<span style="flex:1;">登录 GitHub 账号（云同步）</span>`;
      }
    } catch {
      syncBtn.innerHTML = `${GH_ICON}<span style="flex:1;">登录 GitHub 账号（云同步）</span>`;
    }
  };
  renderGithubFooter();
  window.addEventListener("stxt:github-auth-changed", renderGithubFooter);
  syncBtn.onclick = () => {
    void import("./sshSyncModal").then(({ openSshSyncModal }) => {
      openSshSyncModal(() => void refreshHosts());
    });
  };
  const reconnectBtn = rootEl.querySelector("#ssh-ws-reconnect-btn") as HTMLButtonElement;
  const findBtn = rootEl.querySelector("#ssh-ws-find-btn") as HTMLButtonElement;
  const themeSel = rootEl.querySelector("#ssh-ws-theme-sel") as HTMLSelectElement;
  const fontDecBtn = rootEl.querySelector("#ssh-ws-font-dec") as HTMLButtonElement;
  const fontIncBtn = rootEl.querySelector("#ssh-ws-font-inc") as HTMLButtonElement;
  const fontLabel = rootEl.querySelector("#ssh-ws-font-label") as HTMLElement;
  const searchBar = rootEl.querySelector("#ssh-ws-searchbar") as HTMLElement;
  const termSearchInput = rootEl.querySelector("#ssh-ws-term-search-input") as HTMLInputElement;
  const findPrevBtn = rootEl.querySelector("#ssh-ws-find-prev") as HTMLButtonElement;
  const findNextBtn = rootEl.querySelector("#ssh-ws-find-next") as HTMLButtonElement;
  const findCloseBtn = rootEl.querySelector("#ssh-ws-find-close") as HTMLButtonElement;

  const tabs: SshTab[] = [];
  let activeTabId: string | null = null;
  let cachedHosts: SshHostSummary[] = [];
  let vaultStatus: SshVaultStatus = { initialized: false, unlocked: false, host_count: 0 };

  const getActiveTab = () => tabs.find((t) => t.id === activeTabId) ?? null;
  let splitEnabled = false;
  let snippetsMounted = false;
  let monitorOpen = false;
  let monitorController: import("./sshMonitor").MonitorPanelController | null = null;

  const syncMonitorSession = () => {
    if (!monitorOpen || !monitorController) return;
    const active = getActiveTab();
    const sid = active?.status === "connected" ? (active.instance?.getSessionId() ?? null) : null;
    monitorController.attachSession(sid, active?.title);
  };

  sideHostsTab.onclick = () => {
    sideHostsTab.classList.add("active");
    sideSnipsTab.classList.remove("active");
    sideHostsPanel.classList.remove("hidden");
    sideSnipsPanel.classList.add("hidden");
  };
  sideSnipsTab.onclick = () => {
    sideSnipsTab.classList.add("active");
    sideHostsTab.classList.remove("active");
    sideSnipsPanel.classList.remove("hidden");
    sideHostsPanel.classList.add("hidden");
    if (!snippetsMounted) {
      snippetsMounted = true;
      // 懒加载命令片段模块
      void import("./sshSnippets").then(({ mountSshSnippetsPanel }) => {
        mountSshSnippetsPanel(sideSnipsPanel, {
          onSendActive: (command) => {
            const active = getActiveTab();
            if (!active?.instance || active.status !== "connected") return false;
            active.instance.sendText(command);
            active.instance.focus();
            return true;
          },
          onBroadcastAll: (command) => {
            let count = 0;
            for (const t of tabs) {
              if (t.instance && t.status === "connected") {
                t.instance.sendText(command);
                count++;
              }
            }
            return count;
          },
        });
      });
    }
  };

  const applyViewportLayout = () => {
    const showSplit = splitEnabled && tabs.length >= 2;
    viewportEl.classList.toggle("split", showSplit);
    splitBtn.classList.toggle("active", splitEnabled);
    if (!showSplit) {
      for (const t of tabs) {
        const active = t.id === activeTabId;
        t.container.style.display = active ? "block" : "none";
        t.container.classList.remove("split-active");
        if (active && t.instance) t.instance.fit();
      }
      return;
    }
    const activeIdx = Math.max(0, tabs.findIndex((t) => t.id === activeTabId));
    const pairIdx = activeIdx === tabs.length - 1 ? activeIdx - 1 : activeIdx + 1;
    const shown = new Set([tabs[activeIdx]?.id, tabs[pairIdx]?.id]);
    for (const t of tabs) {
      const visible = shown.has(t.id);
      t.container.style.display = visible ? "block" : "none";
      t.container.classList.toggle("split-active", t.id === activeTabId);
      if (visible && t.instance) t.instance.fit();
    }
  };

  splitBtn.onclick = () => {
    splitEnabled = !splitEnabled;
    if (splitEnabled && tabs.length < 2) {
      showToast("请先打开至少 2 个 SSH 终端再使用分屏", "info", 2000);
    }
    applyViewportLayout();
  };

  monBtn.onclick = () => {
    monitorOpen = !monitorOpen;
    monBtn.classList.toggle("active", monitorOpen);
    monDrawer.classList.toggle("hidden", !monitorOpen);
    if (monitorOpen) {
      if (!monitorController) {
        // 懒加载无 Agent 监控面板模块
        void import("./sshMonitor").then(({ mountSshMonitorPanel }) => {
          monitorController = mountSshMonitorPanel(monDrawer);
          syncMonitorSession();
        });
      } else {
        syncMonitorSession();
      }
    } else {
      monitorController?.attachSession(null);
    }
    for (const t of tabs) {
      if (t.container.style.display !== "none") t.instance?.fit();
    }
  };

  let quickCmdController: import("./sshQuickCommands").QuickCommandsPanelController | null = null;
  let quickCmdOpen = false;
  const setQuickCmdOpen = (open: boolean, persist = true) => {
    quickCmdOpen = open;
    cmdBtn.classList.toggle("active", open);
    cmdDrawer.classList.toggle("hidden", !open);
    if (persist) {
      void import("./sshQuickCommands").then(({ saveQuickCommandsDrawerOpen }) => {
        saveQuickCommandsDrawerOpen(open);
      });
    }
    if (open) {
      if (!quickCmdController) {
        void import("./sshQuickCommands").then(({ mountSshQuickCommandsPanel }) => {
          quickCmdController = mountSshQuickCommandsPanel(cmdDrawer, {
            onSendActive: (payload) => {
              const active = getActiveTab();
              if (!active?.instance || active.status !== "connected") return false;
              active.instance.sendText(payload);
              active.instance.focus();
              return true;
            },
            onClose: () => setQuickCmdOpen(false),
            getActiveHostId: () => {
              const active = getActiveTab();
              const host = active?.params.host;
              if (!host) return "";
              const found = cachedHosts.find(
                (h) => h.host === host && h.port === (active?.params.port ?? 22),
              );
              return found?.id ?? `${host}:${active?.params.port ?? 22}`;
            },
            getHosts: () =>
              cachedHosts.map((h) => ({
                id: h.id,
                label: h.name || `${h.username}@${h.host}:${h.port}`,
              })),
          });
        });
      } else {
        quickCmdController.refresh();
      }
    }
    for (const t of tabs) {
      if (t.container.style.display !== "none") t.instance?.fit();
    }
  };

  cmdBtn.onclick = () => setQuickCmdOpen(!quickCmdOpen);
  try {
    if (localStorage.getItem("stxt.ssh.quickCommands.drawerOpen") === "1") {
      setQuickCmdOpen(true, false);
    }
  } catch {
    // ignore storage errors
  }

  const openSearchBar = () => {
    searchBar.classList.remove("hidden");
    termSearchInput.focus();
    termSearchInput.select();
  };

  const closeSearchBar = () => {
    searchBar.classList.add("hidden");
    getActiveTab()?.instance?.clearSearch();
    getActiveTab()?.instance?.focus();
  };

  function syncToolbarState() {
    const active = getActiveTab();
    if (!active) {
      reconnectBtn.classList.add("hidden");
      syncMonitorSession();
      return;
    }
    reconnectBtn.classList.remove("hidden");
    reconnectBtn.classList.toggle("warn", active.status === "closed");
    syncMonitorSession();
  }

  function renderTabs() {
    tabsScrollEl.innerHTML = "";
    if (tabs.length === 0) {
      tabsScrollEl.appendChild(emptyHintEl);
      syncToolbarState();
      return;
    }
    for (const t of tabs) {
      const btn = document.createElement("div");
      btn.className = `ssh-ws-tab${t.id === activeTabId ? " active" : ""}`;
      const dot = document.createElement("span");
      const dotColor =
        t.status === "connected" ? "#3fb950" : t.status === "connecting" ? "#d29922" : "#f85149";
      dot.style.cssText = `width:7px;height:7px;border-radius:50%;background:${dotColor};display:inline-block;flex-shrink:0;`;
      const label = document.createElement("span");
      label.textContent = t.title;
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "ssh-ws-tab-close";
      closeBtn.textContent = "×";
      closeBtn.title = "关闭终端";
      closeBtn.onclick = (e) => {
        e.stopPropagation();
        closeTab(t.id);
      };
      btn.onclick = () => activateTab(t.id);
      btn.append(dot, label, closeBtn);
      tabsScrollEl.appendChild(btn);
    }
    syncToolbarState();
  }

  function activateTab(id: string) {
    activeTabId = id;
    applyViewportLayout();
    getActiveTab()?.instance?.focus();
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
    } else {
      applyViewportLayout();
    }
    renderTabs();
  }

  async function connectTab(tab: SshTab): Promise<void> {
    tab.instance?.dispose();
    tab.instance = null;
    tab.status = "connecting";
    renderTabs();
    // 懒加载 xterm.js 与插件，仅在实际发起连接时拉取终端分包
    const { mountSshTerminal } = await import("./sshTerminal");
    const instance = await mountSshTerminal(tab.container, tab.params, {
      themeId: currentTheme(),
      fontSize: currentFontSize,
      onStatusChange: (status) => {
        tab.status = status;
        renderTabs();
      },
      onOpenSearch: openSearchBar,
      onReconnect: () => void connectTab(tab),
    });
    tab.container.style.background = instance.getBackground();
    tab.instance = instance;
    applyViewportLayout();
    if (activeTabId === tab.id) {
      instance.focus();
    }
    syncMonitorSession();
  }

  async function openTerminal(title: string, params: SshOpenParams): Promise<void> {
    const id = `sshtab_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const container = document.createElement("div");
    container.className = "ssh-term-slot";
    container.style.cssText = "position:absolute;inset:0;padding:8px;display:none;";
    container.onclick = () => {
      if (activeTabId !== id) activateTab(id);
    };
    container.oncontextmenu = (e) => {
      e.preventDefault();
      const tab = tabs.find((t) => t.id === id);
      if (!tab?.instance) return;
      showCtxMenu(e.clientX, e.clientY, [
        { label: "复制选中内容", onClick: () => void tab.instance?.copySelection() },
        { label: "粘贴", onClick: () => void tab.instance?.pasteClipboard() },
        { label: "全选", onClick: () => tab.instance?.selectAll() },
        "sep",
        { label: "查找 (Ctrl+Shift+F)", onClick: openSearchBar },
        { label: "清屏", onClick: () => tab.instance?.clear() },
        "sep",
        { label: "重新连接", onClick: () => void connectTab(tab) },
      ]);
    };
    viewportEl.appendChild(container);
    const tab: SshTab = { id, title, params, status: "connecting", container, instance: null };
    tabs.push(tab);
    activateTab(id);
    await connectTab(tab);
  }

  reconnectBtn.onclick = () => {
    const tab = getActiveTab();
    if (tab) void connectTab(tab);
  };
  findBtn.onclick = openSearchBar;
  findCloseBtn.onclick = closeSearchBar;
  findNextBtn.onclick = () => getActiveTab()?.instance?.findNext(termSearchInput.value);
  findPrevBtn.onclick = () => getActiveTab()?.instance?.findPrevious(termSearchInput.value);
  termSearchInput.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) {
        getActiveTab()?.instance?.findPrevious(termSearchInput.value);
      } else {
        getActiveTab()?.instance?.findNext(termSearchInput.value);
      }
    } else if (e.key === "Escape") {
      closeSearchBar();
    }
  };
  const applyThemeToTabs = () => {
    const resolved = currentTheme();
    for (const t of tabs) {
      t.instance?.setTheme(resolved);
      if (t.instance) t.container.style.background = t.instance.getBackground();
    }
  };
  themeSel.onchange = () => {
    themePreference = themeSel.value as SshThemePreference;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themePreference);
    } catch {
      // ignore
    }
    applyThemeToTabs();
  };
  // 主界面明暗切换时，已打开终端实时跟随（auto 偏好），不重连。
  new MutationObserver(() => {
    if (themePreference === "auto") applyThemeToTabs();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const applyFontSize = (next: number) => {
    currentFontSize = Math.min(22, Math.max(11, next));
    fontLabel.textContent = `${currentFontSize}px`;
    try {
      localStorage.setItem(FONT_SIZE_STORAGE_KEY, String(currentFontSize));
    } catch {
      // ignore
    }
    for (const t of tabs) {
      t.instance?.setFontSize(currentFontSize);
    }
  };
  fontDecBtn.onclick = () => applyFontSize(currentFontSize - 1);
  fontIncBtn.onclick = () => applyFontSize(currentFontSize + 1);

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

  async function renameGroup(oldName: string, items: SshHostSummary[]) {
    const next = window.prompt(`重命名分组「${oldName}」为：`, oldName)?.trim();
    if (!next || next === oldName) return;
    try {
      for (const h of items) {
        await sshApi.saveHost({
          id: h.id,
          name: h.name,
          group: next === "默认分组" ? "" : next,
          host: h.host,
          port: h.port,
          username: h.username,
          password: null,
          private_key: null,
          passphrase: null,
        });
      }
      await refreshHosts();
      showToast(`已重命名分组为「${next}」`, "success", 1800);
    } catch (e) {
      showToast(formatError(e), "error");
    }
  }

  async function deleteGroup(groupName: string, items: SshHostSummary[]) {
    if (!window.confirm(`确定删除分组「${groupName}」？该分组下的 ${items.length} 台主机将移回「默认分组」。`)) {
      return;
    }
    try {
      for (const h of items) {
        await sshApi.saveHost({
          id: h.id,
          name: h.name,
          group: "",
          host: h.host,
          port: h.port,
          username: h.username,
          password: null,
          private_key: null,
          passphrase: null,
        });
      }
      await refreshHosts();
      showToast(`已删除分组「${groupName}」`, "info", 1800);
    } catch (e) {
      showToast(formatError(e), "error");
    }
  }

  function renderTree() {
    treeEl.innerHTML = "";
    if (vaultStatus.initialized && !vaultStatus.unlocked) {
      const lockBox = document.createElement("div");
      lockBox.className = "sftp-vault-banner";
      const msg = document.createElement("div");
      msg.className = "sftp-vault-banner-text";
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
      empty.className = "sftp-muted-note";
      empty.style.cssText = "padding:18px 12px;text-align:center;";
      empty.textContent =
        cachedHosts.length === 0 ? "暂无 SSH 主机，点击右上角「+ 新建」添加" : "无匹配主机";
      treeEl.appendChild(empty);
      return;
    }

    for (const [gName, items] of groupHosts(filtered)) {
      const wrap = document.createElement("div");
      const header = document.createElement("button");
      header.type = "button";
      header.className = "ssh-ws-group-header";
      const listEl = document.createElement("div");
      let collapsed = false;
      header.textContent = `▾ ${gName} (${items.length})`;
      header.onclick = () => {
        collapsed = !collapsed;
        listEl.style.display = collapsed ? "none" : "block";
        header.textContent = `${collapsed ? "▸" : "▾"} ${gName} (${items.length})`;
      };
      header.oncontextmenu = (e) => {
        e.preventDefault();
        const menuItems: Array<CtxMenuItem | "sep"> = [
          {
            label: "新建主机到此分组",
            onClick: () => void openHostManager(undefined, gName === "默认分组" ? "" : gName),
          },
        ];
        if (gName !== "默认分组") {
          menuItems.push(
            "sep",
            { label: "重命名分组", onClick: () => void renameGroup(gName, items) },
            { label: "删除分组", danger: true, onClick: () => void deleteGroup(gName, items) },
          );
        }
        showCtxMenu(e.clientX, e.clientY, menuItems);
      };

      for (const s of items) {
        const row = document.createElement("div");
        row.className = "ssh-ws-host-row";

        const meta = document.createElement("div");
        meta.style.cssText = "min-width:0;flex:1;";
        const nameEl = document.createElement("div");
        nameEl.className = "ssh-ws-host-name";
        nameEl.textContent = s.name;
        if (s.has_private_key || s.has_password) {
          const badge = document.createElement("span");
          badge.className = "ssh-auth-badge";
          badge.textContent = s.has_private_key ? "密钥" : "密码";
          nameEl.appendChild(badge);
        }
        const subEl = document.createElement("div");
        subEl.className = "ssh-ws-host-sub";
        subEl.textContent = `${s.username}@${s.host}:${s.port}`;
        meta.append(nameEl, subEl);

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "ssh-ws-host-edit";
        editBtn.textContent = "编辑";
        editBtn.title = "编辑 SSH 主机";
        editBtn.onclick = (e) => {
          e.stopPropagation();
          void openHostManager(s.id);
        };

        row.ondblclick = () => void openTerminal(s.name, { site_id: s.id });
        row.oncontextmenu = (e) => {
          e.preventDefault();
          showCtxMenu(e.clientX, e.clientY, [
            { label: "连接终端", onClick: () => void openTerminal(s.name, { site_id: s.id }) },
            { label: "编辑主机", onClick: () => void openHostManager(s.id) },
            {
              label: "复制主机配置",
              onClick: () => {
                void sshApi
                  .saveHost({
                    id: null,
                    name: `${s.name} (副本)`,
                    group: s.group,
                    host: s.host,
                    port: s.port,
                    username: s.username,
                    password: "",
                    private_key: "",
                    passphrase: "",
                  })
                  .then(async () => {
                    await refreshHosts();
                    showToast("已复制主机配置（请补充密码或密钥）", "info", 2200);
                  })
                  .catch((err) => showToast(formatError(err), "error"));
              },
            },
            "sep",
            {
              label: "删除主机",
              danger: true,
              onClick: () => {
                if (!window.confirm(`确定删除 SSH 主机「${s.name}」？`)) return;
                void sshApi
                  .deleteHost(s.id)
                  .then(async () => {
                    await refreshHosts();
                    showToast("已删除 SSH 主机", "info", 1800);
                  })
                  .catch((err) => showToast(formatError(err), "error"));
              },
            },
          ]);
        };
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

  async function openHostManager(initialHostId?: string, defaultGroup?: string): Promise<void> {
    await refreshHosts();
    const existing = document.getElementById("ssh-host-manager-modal");
    if (existing) existing.remove();

    let editingId: string | null = initialHostId ?? null;
    let authMode: "password" | "key" = "password";

    const backdrop = document.createElement("div");
    backdrop.id = "ssh-host-manager-modal";
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal-card sftp-connect-card ssh-mgr-card">
        <div class="modal-header">
          <span>SSH 主机管理与连接</span>
          <button id="ssh-mgr-close" class="tab-close" type="button" title="关闭 (Esc)">${CLOSE_SVG}</button>
        </div>
        <div class="sftp-connect-layout">
          <aside class="sftp-site-sidebar">
            <div class="sftp-site-sidebar-head">
              <span>已保存 SSH 主机</span>
              <button id="ssh-mgr-new" class="sftp-mini-btn" type="button">+ 新建</button>
            </div>
            <div id="ssh-mgr-vault-banner" class="sftp-vault-banner hidden">
              <div id="ssh-mgr-vault-text" class="sftp-vault-banner-text"></div>
              <button id="ssh-mgr-vault-btn" class="tool-btn primary" type="button">解锁主机库</button>
            </div>
            <div id="ssh-mgr-list" class="sftp-site-list"></div>
          </aside>
          <section class="sftp-connect-form" style="overflow-y:auto;">
            <div class="sftp-form-head">
              <span id="ssh-mgr-form-title">新建 SSH 主机</span>
            </div>
            <div id="ssh-mgr-vault-inline" class="ssh-mgr-vault-inline hidden">
              <div id="ssh-mgr-vault-inline-msg" style="font-size:12px;color:var(--muted);"></div>
              <div class="ssh-mgr-vault-inline-row">
                <input id="ssh-mgr-master-pw" type="password" placeholder="输入 SSH 独立主密码（至少 4 位）" />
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
              <label class="sftp-field sftp-field-full">
                <span>用户名</span>
                <input id="ssh-in-user" type="text" placeholder="root / ubuntu" />
              </label>
            </div>

            <div style="margin-top:12px;">
              <div class="ssh-mgr-auth-tabs" role="tablist">
                <button id="ssh-auth-tab-pw" class="ssh-mgr-auth-tab active" type="button" role="tab">密码认证</button>
                <button id="ssh-auth-tab-key" class="ssh-mgr-auth-tab" type="button" role="tab">SSH 私钥认证</button>
              </div>
              <div id="ssh-auth-panel-pw" class="sftp-form-grid">
                <label class="sftp-field sftp-field-full">
                  <span id="ssh-in-pass-label">密码</span>
                  <input id="ssh-in-pass" type="password" placeholder="输入登录密码" />
                </label>
              </div>
              <div id="ssh-auth-panel-key" class="sftp-form-grid hidden">
                <div class="sftp-field sftp-field-full">
                  <div class="ssh-key-import-row">
                    <span id="ssh-in-key-label">SSH 私钥（PEM / OpenSSH）</span>
                    <button id="ssh-in-key-import" class="sftp-mini-btn" type="button">导入本地私钥文件...</button>
                    <input id="ssh-in-key-file" type="file" class="hidden" accept=".pem,.key,.ppk,*" />
                  </div>
                  <textarea id="ssh-in-key" class="ssh-mgr-key-area" rows="4" placeholder="粘贴私钥内容（-----BEGIN OPENSSH PRIVATE KEY-----）或点击右上角导入"></textarea>
                </div>
                <label class="sftp-field sftp-field-full">
                  <span id="ssh-in-pp-label">私钥口令（Passphrase，可选）</span>
                  <input id="ssh-in-pp" type="password" placeholder="若私钥已加密则填写口令" />
                </label>
              </div>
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

    const closeModal = () => {
      document.removeEventListener("keydown", onKeyDown);
      backdrop.remove();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeModal();
    };
    document.addEventListener("keydown", onKeyDown);
    backdrop.onclick = (e) => {
      if (e.target === backdrop) closeModal();
    };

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
    const inKeyImport = backdrop.querySelector("#ssh-in-key-import") as HTMLButtonElement;
    const inKeyFile = backdrop.querySelector("#ssh-in-key-file") as HTMLInputElement;
    const inPp = backdrop.querySelector("#ssh-in-pp") as HTMLInputElement;
    const inPpLabel = backdrop.querySelector("#ssh-in-pp-label") as HTMLElement;
    const authTabPw = backdrop.querySelector("#ssh-auth-tab-pw") as HTMLButtonElement;
    const authTabKey = backdrop.querySelector("#ssh-auth-tab-key") as HTMLButtonElement;
    const authPanelPw = backdrop.querySelector("#ssh-auth-panel-pw") as HTMLElement;
    const authPanelKey = backdrop.querySelector("#ssh-auth-panel-key") as HTMLElement;
    const errEl = backdrop.querySelector("#ssh-mgr-error") as HTMLElement;
    const btnDel = backdrop.querySelector("#ssh-mgr-del") as HTMLButtonElement;

    inKeyImport.onclick = () => inKeyFile.click();
    inKeyFile.onchange = async () => {
      const file = inKeyFile.files?.[0];
      if (!file) return;
      try {
        inKey.value = await file.text();
        showToast(`已读取私钥文件：${file.name}`, "info", 1800);
      } catch (e) {
        showErr(`读取私钥文件失败：${formatError(e)}`);
      }
      inKeyFile.value = "";
    };

    const setAuthMode = (mode: "password" | "key") => {
      authMode = mode;
      authTabPw.classList.toggle("active", mode === "password");
      authTabKey.classList.toggle("active", mode === "key");
      authPanelPw.classList.toggle("hidden", mode !== "password");
      authPanelKey.classList.toggle("hidden", mode !== "key");
    };
    authTabPw.onclick = () => setAuthMode("password");
    authTabKey.onclick = () => setAuthMode("key");

    const showErr = (msg: string) => {
      errEl.textContent = msg;
      errEl.classList.remove("hidden");
    };
    const clearErr = () => errEl.classList.add("hidden");

    const promptMasterPassword = (onDone?: () => void) => {
      vaultInline.classList.remove("hidden");
      vaultInlineMsg.textContent = vaultStatus.initialized
        ? "请输入 SSH 独立主密码以解锁主机库："
        : "首次使用 SSH 主机库，请创建独立主密码（与 SFTP 密码库完全隔离）：";
      masterPwInput.value = "";
      masterPwInput.focus();
      const submitMaster = async () => {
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
      masterGoBtn.onclick = () => void submitMaster();
      masterPwInput.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void submitMaster();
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
        : "粘贴私钥内容（-----BEGIN OPENSSH PRIVATE KEY-----）或点击右上角导入";
      inKeyLabel.textContent = h.has_private_key ? "SSH 私钥（已加密保存）" : "SSH 私钥（PEM / OpenSSH）";
      inPp.value = "";
      inPp.placeholder = h.has_passphrase ? "已加密保存（留空沿用原口令）" : "若私钥已加密则填写口令";
      inPpLabel.textContent = h.has_passphrase ? "私钥口令（已加密保存）" : "私钥口令（Passphrase，可选）";
      setAuthMode(h.has_private_key ? "key" : "password");
      btnDel.classList.remove("hidden");
      clearErr();
      renderModalList();
    };

    const resetForm = (presetGroup?: string) => {
      editingId = null;
      formTitle.textContent = "新建 SSH 主机";
      inName.value = "";
      inGroup.value = presetGroup ?? "";
      inHost.value = "";
      inPort.value = "22";
      inUser.value = "";
      inPass.value = "";
      inPass.placeholder = "输入登录密码";
      inPassLabel.textContent = "密码";
      inKey.value = "";
      inKey.placeholder = "粘贴私钥内容（-----BEGIN OPENSSH PRIVATE KEY-----）或点击右上角导入";
      inKeyLabel.textContent = "SSH 私钥（PEM / OpenSSH）";
      inPp.value = "";
      inPp.placeholder = "若私钥已加密则填写口令";
      inPpLabel.textContent = "私钥口令（Passphrase，可选）";
      setAuthMode("password");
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
        header.style.cssText = "padding:4px 8px;font-size:11px;font-weight:600;color:var(--muted);";
        header.textContent = `▾ ${gName} (${items.length})`;
        groupWrap.appendChild(header);
        for (const h of items) {
          const item = document.createElement("button");
          item.type = "button";
          item.className = `sftp-site-item${editingId === h.id ? " active" : ""}`;
          const title = document.createElement("div");
          title.className = "sftp-site-item-name";
          title.textContent = h.name;
          if (h.has_private_key || h.has_password) {
            const badge = document.createElement("span");
            badge.className = "ssh-auth-badge";
            badge.textContent = h.has_private_key ? "密钥" : "密码";
            title.appendChild(badge);
          }
          const sub = document.createElement("div");
          sub.className = "sftp-site-item-sub";
          sub.textContent = `${h.username}@${h.host}:${h.port}`;
          item.append(title, sub);
          item.onclick = () => selectHost(h);
          item.ondblclick = () => {
            closeModal();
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
          password:
            authMode === "password"
              ? editingId
                ? inPass.value.length > 0
                  ? inPass.value
                  : null
                : inPass.value
              : null,
          private_key:
            authMode === "key"
              ? editingId
                ? inKey.value.trim().length > 0
                  ? inKey.value.trim()
                  : null
                : inKey.value.trim()
              : null,
          passphrase:
            authMode === "key"
              ? editingId
                ? inPp.value.length > 0
                  ? inPp.value
                  : null
                : inPp.value
              : null,
        });
        await refreshHosts();
        selectHost(saved);
        showToast(`已保存 SSH 主机：${saved.name}`, "success", 2000);
      } catch (e) {
        showErr(formatError(e));
      }
    };

    const doConnect = () => {
      const host = inHost.value.trim();
      const username = inUser.value.trim();
      const port = Number(inPort.value) || 22;
      if (!editingId && (!host || !username)) {
        showErr("请先填写主机地址和用户名");
        return;
      }
      const title = inName.value.trim() || `${username}@${host}` || "SSH 终端";
      closeModal();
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

    (backdrop.querySelector("#ssh-mgr-close") as HTMLButtonElement).onclick = closeModal;
    (backdrop.querySelector("#ssh-mgr-cancel") as HTMLButtonElement).onclick = closeModal;
    (backdrop.querySelector("#ssh-mgr-new") as HTMLButtonElement).onclick = () => resetForm();
    (backdrop.querySelector("#ssh-mgr-save") as HTMLButtonElement).onclick = () => void doSave();
    (backdrop.querySelector("#ssh-mgr-connect") as HTMLButtonElement).onclick = doConnect;
    inPass.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        doConnect();
      }
    };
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

    renderModalList();
    if (initialHostId) {
      const found = cachedHosts.find((h) => h.id === initialHostId);
      if (found) selectHost(found);
    } else {
      if (defaultGroup !== undefined) inGroup.value = defaultGroup;
      if (!vaultStatus.unlocked && vaultStatus.initialized) {
        promptMasterPassword();
      } else {
        inHost.focus();
      }
    }
  }

  newBtn.onclick = () => void openHostManager();
  importBtn.onclick = () => {
    void import("./sshImportModal").then(({ openSshImportModal }) => {
      openSshImportModal(() => void refreshHosts());
    });
  };
  manageBtn.onclick = () => void openHostManager();
  searchEl.oninput = () => renderTree();

  void refreshHosts();

  return { refreshHosts, openHostManager, openTerminal };
}
