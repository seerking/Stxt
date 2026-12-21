import { showToast } from "./toast";

export type QuickCommandScope = "global" | "host";

export interface SshQuickCommand {
  id: string;
  name: string;
  group: string;
  command: string;
  auto_enter: boolean;
  confirm: boolean;
  scope: QuickCommandScope;
  host_id: string;
  pinned: boolean;
  sort: number;
}

export const QUICK_COMMANDS_STORAGE_KEY = "stxt.ssh.quickCommands.v1";
export const QUICK_COMMANDS_DRAWER_KEY = "stxt.ssh.quickCommands.drawerOpen";

export const DEFAULT_GROUPS = [
  "管理进程",
  "文件与目录操作",
  "查看文件与内容处理",
  "系统与网络状态",
  "自定义",
] as const;

const HIGH_RISK_PATTERNS: RegExp[] = [
  /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)\b/i,
  /\breboot\b/i,
  /\bshutdown\b/i,
  /\bmkfs(\.[a-z0-9]+)?\b/i,
  /\bkill\s+-9\b/i,
];

export function isHighRiskCommand(cmd: SshQuickCommand): boolean {
  if (cmd.confirm) return true;
  return HIGH_RISK_PATTERNS.some((re) => re.test(cmd.command));
}

export const PRESET_QUICK_COMMANDS: SshQuickCommand[] = [
  { id: "cmd_ps_ef",       name: "查看所有进程",         group: "管理进程",         command: "ps -ef",              auto_enter: true,  confirm: false, scope: "global", host_id: "", pinned: false, sort: 10 },
  { id: "cmd_ps_grep_ef",  name: "按关键字查进程 (ef)",  group: "管理进程",         command: "ps -ef | grep ",      auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 20 },
  { id: "cmd_ps_grep_aux", name: "按关键字查进程 (aux)", group: "管理进程",         command: "ps -aux | grep ",     auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 30 },
  { id: "cmd_top",         name: "实时系统与进程监控",   group: "管理进程",         command: "top",                 auto_enter: true,  confirm: false, scope: "global", host_id: "", pinned: true,  sort: 40 },

  { id: "cmd_pwd",         name: "显示当前路径",         group: "文件与目录操作",   command: "pwd",                 auto_enter: true,  confirm: false, scope: "global", host_id: "", pinned: false, sort: 110 },
  { id: "cmd_ls_l",        name: "详细列表",             group: "文件与目录操作",   command: "ls -l",               auto_enter: true,  confirm: false, scope: "global", host_id: "", pinned: true,  sort: 120 },
  { id: "cmd_ls_la",       name: "显示隐藏文件",         group: "文件与目录操作",   command: "ls -la",              auto_enter: true,  confirm: false, scope: "global", host_id: "", pinned: false, sort: 130 },
  { id: "cmd_cd",          name: "切换目录",             group: "文件与目录操作",   command: "cd ",                 auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 140 },
  { id: "cmd_mkdir",       name: "创建目录",             group: "文件与目录操作",   command: "mkdir -p ",           auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 150 },
  { id: "cmd_touch",       name: "创建空文件",           group: "文件与目录操作",   command: "touch ",              auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 160 },
  { id: "cmd_cp",          name: "复制文件/目录",        group: "文件与目录操作",   command: "cp -r ",              auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 170 },
  { id: "cmd_mv",          name: "移动/重命名",          group: "文件与目录操作",   command: "mv ",                 auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 180 },
  { id: "cmd_rmdir",       name: "删除空目录",           group: "文件与目录操作",   command: "rmdir ",              auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 190 },
  { id: "cmd_rm",          name: "删除文件/目录",        group: "文件与目录操作",   command: "rm -i ",              auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 200 },

  { id: "cmd_cat",         name: "查看全文",             group: "查看文件与内容处理", command: "cat ",              auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 210 },
  { id: "cmd_less",        name: "分页查看",             group: "查看文件与内容处理", command: "less ",             auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 220 },
  { id: "cmd_head",        name: "查看开头 50 行",       group: "查看文件与内容处理", command: "head -n 50 ",       auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 230 },
  { id: "cmd_tail",        name: "查看末尾 50 行",       group: "查看文件与内容处理", command: "tail -n 50 ",       auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 240 },
  { id: "cmd_tail_f",      name: "实时追踪日志",         group: "查看文件与内容处理", command: "tail -f ",          auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: true,  sort: 250 },
  { id: "cmd_grep",        name: "搜索文本内容",         group: "查看文件与内容处理", command: "grep -rn ",         auto_enter: false, confirm: false, scope: "global", host_id: "", pinned: false, sort: 260 },

  { id: "cmd_df",          name: "磁盘空间使用",         group: "系统与网络状态",   command: "df -h",               auto_enter: true,  confirm: false, scope: "global", host_id: "", pinned: true,  sort: 310 },
  { id: "cmd_du",          name: "目录大小统计",         group: "系统与网络状态",   command: "du -sh ./*",          auto_enter: true,  confirm: false, scope: "global", host_id: "", pinned: false, sort: 320 },
  { id: "cmd_free",        name: "内存与 Swap",          group: "系统与网络状态",   command: "free -h",             auto_enter: true,  confirm: false, scope: "global", host_id: "", pinned: true,  sort: 330 },
  { id: "cmd_ss",          name: "端口与网络连接",       group: "系统与网络状态",   command: "ss -tulpn",           auto_enter: true,  confirm: false, scope: "global", host_id: "", pinned: false, sort: 340 },
  { id: "cmd_netstat",     name: "旧版端口查看",         group: "系统与网络状态",   command: "netstat -tulpn",      auto_enter: true,  confirm: false, scope: "global", host_id: "", pinned: false, sort: 350 },
  { id: "cmd_uptime",      name: "运行时间与负载",       group: "系统与网络状态",   command: "uptime",              auto_enter: true,  confirm: false, scope: "global", host_id: "", pinned: false, sort: 360 },
  { id: "cmd_reboot",      name: "重启服务器",           group: "系统与网络状态",   command: "reboot",              auto_enter: false, confirm: true,  scope: "global", host_id: "", pinned: false, sort: 399 },
];

function normalizeCommand(item: unknown, fallbackSort: number): SshQuickCommand | null {
  if (!item || typeof item !== "object") return null;
  const o = item as Record<string, unknown>;
  const name = typeof o.name === "string" ? o.name.trim() : "";
  const command = typeof o.command === "string" ? o.command : "";
  if (!name || !command.trim()) return null;
  const id =
    typeof o.id === "string" && o.id.trim()
      ? o.id.trim()
      : `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const group = typeof o.group === "string" && o.group.trim() ? o.group.trim() : "自定义";
  const scope: QuickCommandScope = o.scope === "host" ? "host" : "global";
  const host_id = scope === "host" && typeof o.host_id === "string" ? o.host_id.trim() : "";
  const sort = typeof o.sort === "number" && Number.isFinite(o.sort) ? o.sort : fallbackSort;
  return {
    id,
    name,
    group,
    command,
    auto_enter: Boolean(o.auto_enter),
    confirm: Boolean(o.confirm),
    scope,
    host_id,
    pinned: Boolean(o.pinned),
    sort,
  };
}

export function loadQuickCommands(): SshQuickCommand[] {
  try {
    const raw = localStorage.getItem(QUICK_COMMANDS_STORAGE_KEY);
    if (!raw) {
      const seeded = PRESET_QUICK_COMMANDS.map((c) => ({ ...c }));
      saveQuickCommands(seeded);
      return seeded;
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return PRESET_QUICK_COMMANDS.map((c) => ({ ...c }));
    const list: SshQuickCommand[] = [];
    parsed.forEach((item, idx) => {
      const norm = normalizeCommand(item, (idx + 1) * 10);
      if (norm) list.push(norm);
    });
    return list;
  } catch {
    return PRESET_QUICK_COMMANDS.map((c) => ({ ...c }));
  }
}

export function saveQuickCommands(list: SshQuickCommand[]): void {
  try {
    localStorage.setItem(QUICK_COMMANDS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage errors
  }
}

export function loadQuickCommandsDrawerOpen(): boolean {
  try {
    return localStorage.getItem(QUICK_COMMANDS_DRAWER_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveQuickCommandsDrawerOpen(open: boolean): void {
  try {
    localStorage.setItem(QUICK_COMMANDS_DRAWER_KEY, open ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

export interface QuickCommandsHostOption {
  id: string;
  label: string;
}

export interface QuickCommandsPanelCallbacks {
  onSendActive: (payload: string) => boolean;
  onClose?: () => void;
  getActiveHostId?: () => string;
  getHosts?: () => QuickCommandsHostOption[];
}

export interface QuickCommandsPanelController {
  refresh: () => void;
}

export function mountSshQuickCommandsPanel(
  container: HTMLElement,
  callbacks: QuickCommandsPanelCallbacks,
): QuickCommandsPanelController {
  let commands: SshQuickCommand[] = loadQuickCommands();
  let searchQuery = "";
  let activeGroup = "全部";
  let editingId: string | null = null;

  container.innerHTML = `
    <div class="ssh-qc-head">
      <span class="ssh-qc-title">快捷命令</span>
      <div class="ssh-qc-head-actions">
        <button id="ssh-qc-add-btn" class="tool-btn primary" type="button" style="padding:2px 8px;font-size:12px;">+ 新建</button>
        <button id="ssh-qc-import-btn" class="sftp-mini-btn" type="button" title="导入 JSON">导入</button>
        <button id="ssh-qc-export-btn" class="sftp-mini-btn" type="button" title="导出 JSON">导出</button>
        <button id="ssh-qc-close-btn" class="sftp-mini-btn" type="button" title="收起面板">×</button>
      </div>
    </div>
    <div class="ssh-qc-search-wrap">
      <input id="ssh-qc-search" class="ssh-ws-search" type="text" placeholder="搜索命令名称或内容..." />
    </div>
    <div id="ssh-qc-groups" class="ssh-qc-groups"></div>
    <div id="ssh-qc-list" class="ssh-qc-list"></div>
    <input id="ssh-qc-file-input" type="file" accept=".json,application/json" style="display:none;" />
  `;

  const addBtn = container.querySelector("#ssh-qc-add-btn") as HTMLButtonElement;
  const importBtn = container.querySelector("#ssh-qc-import-btn") as HTMLButtonElement;
  const exportBtn = container.querySelector("#ssh-qc-export-btn") as HTMLButtonElement;
  const closeBtn = container.querySelector("#ssh-qc-close-btn") as HTMLButtonElement;
  const searchIn = container.querySelector("#ssh-qc-search") as HTMLInputElement;
  const groupsEl = container.querySelector("#ssh-qc-groups") as HTMLElement;
  const listEl = container.querySelector("#ssh-qc-list") as HTMLElement;
  const fileIn = container.querySelector("#ssh-qc-file-input") as HTMLInputElement;

  const getAllGroups = (): string[] => {
    const set = new Set<string>(DEFAULT_GROUPS);
    for (const c of commands) {
      if (c.group.trim()) set.add(c.group.trim());
    }
    return ["全部", "置顶", ...Array.from(set)];
  };

  const renderGroups = () => {
    groupsEl.innerHTML = "";
    for (const g of getAllGroups()) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `ssh-qc-chip${activeGroup === g ? " active" : ""}`;
      chip.textContent = g;
      chip.onclick = () => {
        activeGroup = g;
        renderGroups();
        renderList();
      };
      groupsEl.appendChild(chip);
    }
  };

  const openConfirmModal = (cmd: SshQuickCommand, onConfirm: () => void) => {
    const overlay = document.createElement("div");
    overlay.className = "ssh-qc-modal-overlay";
    overlay.innerHTML = `
      <div class="ssh-qc-modal">
        <div class="ssh-qc-modal-title">⚠️ 高危命令确认</div>
        <div class="ssh-qc-modal-body">
          <div style="margin-bottom:6px;color:var(--text);">即将发送：<strong>${escapeHtml(cmd.name)}</strong></div>
          <code class="ssh-qc-modal-code">${escapeHtml(cmd.command)}</code>
          <div style="margin-top:8px;font-size:12px;color:var(--muted);">
            ${cmd.auto_enter ? "确认后将立即执行（自动回车）" : "确认后将填入终端（不自动回车）"}
          </div>
        </div>
        <div class="ssh-qc-modal-actions">
          <button type="button" class="tool-btn" data-act="cancel">取消</button>
          <button type="button" class="tool-btn primary" style="background:var(--danger);border-color:var(--danger);" data-act="ok">确认发送</button>
        </div>
      </div>
    `;
    const close = () => overlay.remove();
    overlay.querySelector('[data-act="cancel"]')?.addEventListener("click", close);
    overlay.querySelector('[data-act="ok"]')?.addEventListener("click", () => {
      close();
      onConfirm();
    });
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    document.body.appendChild(overlay);
  };

  const sendCommand = (cmd: SshQuickCommand) => {
    const doSend = () => {
      const payload = cmd.auto_enter ? `${cmd.command}\n` : cmd.command;
      if (!callbacks.onSendActive(payload)) {
        showToast("当前没有已连接的 SSH 终端", "info", 1800);
      }
    };
    if (isHighRiskCommand(cmd)) {
      openConfirmModal(cmd, doSend);
    } else {
      doSend();
    }
  };

  const openEditorModal = (existing?: SshQuickCommand) => {
    editingId = existing?.id ?? null;
    const hosts = callbacks.getHosts?.() ?? [];
    const activeHostId = callbacks.getActiveHostId?.() ?? "";
    const groupSet = new Set<string>(DEFAULT_GROUPS);
    for (const c of commands) if (c.group.trim()) groupSet.add(c.group.trim());

    const overlay = document.createElement("div");
    overlay.className = "ssh-qc-modal-overlay";
    overlay.innerHTML = `
      <div class="ssh-qc-modal ssh-qc-editor-modal">
        <div class="ssh-qc-modal-title">${existing ? "编辑快捷命令" : "新建快捷命令"}</div>
        <div class="ssh-qc-form">
          <label class="ssh-qc-field">
            <span>名称 *</span>
            <input id="qc-f-name" type="text" placeholder="如：查看 Nginx 状态" value="${escapeAttr(existing?.name ?? "")}" />
          </label>
          <label class="ssh-qc-field">
            <span>命令内容 *（支持多行）</span>
            <textarea id="qc-f-cmd" rows="3" placeholder="输入 Shell 命令...">${escapeHtml(existing?.command ?? "")}</textarea>
          </label>
          <label class="ssh-qc-field">
            <span>分组（下拉选择或输入新分组）</span>
            <input id="qc-f-group" list="qc-group-list" type="text" placeholder="如：自定义" value="${escapeAttr(existing?.group ?? "自定义")}" />
            <datalist id="qc-group-list">
              ${Array.from(groupSet).map((g) => `<option value="${escapeAttr(g)}"></option>`).join("")}
            </datalist>
          </label>
          <div class="ssh-qc-row">
            <label class="ssh-qc-field" style="flex:1;">
              <span>执行方式</span>
              <select id="qc-f-exec">
                <option value="enter"${(existing?.auto_enter ?? true) ? " selected" : ""}>直接执行（自动回车）</option>
                <option value="fill"${existing && !existing.auto_enter ? " selected" : ""}>仅填入不回车</option>
              </select>
            </label>
            <label class="ssh-qc-field" style="flex:1;">
              <span>适用范围</span>
              <select id="qc-f-scope">
                <option value="global"${(existing?.scope ?? "global") === "global" ? " selected" : ""}>全部主机</option>
                <option value="host"${existing?.scope === "host" ? " selected" : ""}>指定主机</option>
              </select>
            </label>
          </div>
          <label id="qc-f-host-wrap" class="ssh-qc-field${existing?.scope === "host" ? "" : " hidden"}">
            <span>绑定主机</span>
            <select id="qc-f-host">
              ${hosts.length > 0
                ? hosts.map((h) => `<option value="${escapeAttr(h.id)}"${(existing?.host_id || activeHostId) === h.id ? " selected" : ""}>${escapeHtml(h.label)}</option>`).join("")
                : `<option value="${escapeAttr(existing?.host_id || activeHostId)}">${escapeHtml(existing?.host_id || activeHostId || "当前主机")}</option>`
              }
            </select>
          </label>
          <label class="ssh-snip-check">
            <input id="qc-f-confirm" type="checkbox"${existing?.confirm ? " checked" : ""} />
            <span>安全确认（点击前弹出二次确认）</span>
          </label>
        </div>
        <div class="ssh-qc-modal-actions">
          <button type="button" class="tool-btn" data-act="cancel">取消</button>
          <button type="button" class="tool-btn primary" data-act="save">保存</button>
        </div>
      </div>
    `;

    const scopeSel = overlay.querySelector("#qc-f-scope") as HTMLSelectElement;
    const hostWrap = overlay.querySelector("#qc-f-host-wrap") as HTMLElement;
    scopeSel.onchange = () => hostWrap.classList.toggle("hidden", scopeSel.value !== "host");

    const close = () => {
      editingId = null;
      overlay.remove();
    };
    overlay.querySelector('[data-act="cancel"]')?.addEventListener("click", close);
    overlay.querySelector('[data-act="save"]')?.addEventListener("click", () => {
      const name = (overlay.querySelector("#qc-f-name") as HTMLInputElement).value.trim();
      const command = (overlay.querySelector("#qc-f-cmd") as HTMLTextAreaElement).value;
      const group = (overlay.querySelector("#qc-f-group") as HTMLInputElement).value.trim() || "自定义";
      const auto_enter = (overlay.querySelector("#qc-f-exec") as HTMLSelectElement).value === "enter";
      const scope: QuickCommandScope = scopeSel.value === "host" ? "host" : "global";
      const host_id = scope === "host" ? (overlay.querySelector("#qc-f-host") as HTMLSelectElement).value : "";
      const confirm = (overlay.querySelector("#qc-f-confirm") as HTMLInputElement).checked;
      if (!name || !command.trim()) {
        showToast("请填写命令名称和命令内容", "error", 1800);
        return;
      }
      if (editingId) {
        commands = commands.map((c) =>
          c.id === editingId ? { ...c, name, command, group, auto_enter, confirm, scope, host_id } : c,
        );
      } else {
        const maxSort = commands.reduce((m, c) => Math.max(m, c.sort), 0);
        commands.push({
          id: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name,
          command,
          group,
          auto_enter,
          confirm,
          scope,
          host_id,
          pinned: false,
          sort: maxSort + 10,
        });
      }
      saveQuickCommands(commands);
      close();
      renderGroups();
      renderList();
      showToast(existing ? "已更新快捷命令" : "已新建快捷命令", "success", 1400);
    });
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    document.body.appendChild(overlay);
    (overlay.querySelector("#qc-f-name") as HTMLInputElement).focus();
  };

  const renderList = () => {
    listEl.innerHTML = "";
    const q = searchQuery.trim().toLowerCase();
    const activeHostId = callbacks.getActiveHostId?.() ?? "";

    const filtered = commands
      .filter((c) => {
        if (c.scope === "host" && c.host_id && activeHostId && c.host_id !== activeHostId) {
          return false;
        }
        if (activeGroup === "置顶" && !c.pinned) return false;
        if (activeGroup !== "全部" && activeGroup !== "置顶" && c.group !== activeGroup) return false;
        if (!q) return true;
        return (
          c.name.toLowerCase().includes(q) ||
          c.command.toLowerCase().includes(q) ||
          c.group.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return a.sort - b.sort;
      });

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-muted-note";
      empty.style.cssText = "padding:20px 12px;text-align:center;";
      empty.textContent = "没有匹配的快捷命令";
      listEl.appendChild(empty);
      return;
    }

    for (const c of filtered) {
      const item = document.createElement("div");
      item.className = `ssh-qc-item${c.pinned ? " pinned" : ""}`;
      item.title = c.auto_enter ? "点击直接执行" : "点击填入终端（不回车）";
      item.onclick = () => sendCommand(c);

      const topRow = document.createElement("div");
      topRow.className = "ssh-qc-item-top";

      const title = document.createElement("span");
      title.className = "ssh-qc-item-name";
      title.textContent = `${c.pinned ? "★ " : ""}${c.name}`;
      topRow.appendChild(title);

      const badge = document.createElement("span");
      badge.className = `ssh-qc-badge${isHighRiskCommand(c) ? " danger" : ""}`;
      badge.textContent = isHighRiskCommand(c) ? "高危" : c.auto_enter ? "执行" : "填入";
      topRow.appendChild(badge);

      const code = document.createElement("code");
      code.className = "ssh-qc-item-cmd";
      code.textContent = c.command;

      const hoverActs = document.createElement("div");
      hoverActs.className = "ssh-qc-hover-actions";
      hoverActs.onclick = (e) => e.stopPropagation();

      const mkBtn = (label: string, titleTxt: string, cls: string, onClick: () => void) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `sftp-mini-btn${cls ? ` ${cls}` : ""}`;
        b.textContent = label;
        b.title = titleTxt;
        b.onclick = onClick;
        return b;
      };

      hoverActs.append(
        mkBtn("编辑", "编辑命令", "", () => openEditorModal(c)),
        mkBtn("复制", "复制命令到剪贴板", "", () => {
          void navigator.clipboard?.writeText(c.command).then(
            () => showToast("已复制命令", "success", 1200),
            () => showToast("复制失败", "error", 1400),
          );
        }),
        mkBtn(c.pinned ? "取消置顶" : "置顶", c.pinned ? "取消置顶" : "置顶显示", "", () => {
          commands = commands.map((it) => (it.id === c.id ? { ...it, pinned: !it.pinned } : it));
          saveQuickCommands(commands);
          renderList();
        }),
        mkBtn("删除", "删除命令", "ssh-qc-del-btn", () => {
          commands = commands.filter((it) => it.id !== c.id);
          saveQuickCommands(commands);
          renderGroups();
          renderList();
        }),
      );

      item.append(topRow, code, hoverActs);
      listEl.appendChild(item);
    }
  };

  addBtn.onclick = () => openEditorModal();
  closeBtn.onclick = () => callbacks.onClose?.();
  searchIn.oninput = () => {
    searchQuery = searchIn.value;
    renderList();
  };

  exportBtn.onclick = () => {
    const blob = new Blob([JSON.stringify(commands, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "stxt-ssh-commands.json";
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出 ${commands.length} 条快捷命令`, "success", 1600);
  };

  importBtn.onclick = () => {
    fileIn.value = "";
    fileIn.click();
  };

  fileIn.onchange = async () => {
    const file = fileIn.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) {
        showToast("JSON 格式错误：顶层应为数组", "error", 2000);
        return;
      }
      const existingMap = new Map(commands.map((c) => [c.id, c]));
      let count = 0;
      parsed.forEach((raw, idx) => {
        const norm = normalizeCommand(raw, (idx + 1) * 10);
        if (norm) {
          existingMap.set(norm.id, norm);
          count++;
        }
      });
      commands = Array.from(existingMap.values());
      saveQuickCommands(commands);
      renderGroups();
      renderList();
      showToast(`已导入 ${count} 条快捷命令`, "success", 1800);
    } catch {
      showToast("导入失败：无法解析 JSON 文件", "error", 2000);
    }
  };

  renderGroups();
  renderList();

  return {
    refresh: () => {
      commands = loadQuickCommands();
      renderGroups();
      renderList();
    },
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/'/g, "&#39;");
}
