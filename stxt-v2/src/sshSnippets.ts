import { showToast } from "./toast";

export interface SshSnippet {
  id: string;
  name: string;
  command: string;
  group: string;
  appendNewline: boolean;
}

const STORAGE_KEY = "stxt.ssh.snippets";

function loadSnippets(): SshSnippet[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveSnippets(list: SshSnippet[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage errors
  }
}

export interface SnippetsPanelCallbacks {
  onSendActive: (command: string) => boolean;
  onBroadcastAll: (command: string) => number;
}

export function mountSshSnippetsPanel(
  container: HTMLElement,
  callbacks: SnippetsPanelCallbacks,
): void {
  let snippets: SshSnippet[] = loadSnippets();

  container.innerHTML = `
    <div class="ssh-snip-head">
      <button id="ssh-snip-add" class="tool-btn primary" type="button" style="width:100%;font-size:12px;padding:4px 8px;">+ 新建命令片段</button>
    </div>
    <div id="ssh-snip-editor" class="ssh-snip-editor hidden">
      <input id="ssh-snip-name" type="text" placeholder="片段名称（如：查看日志）" />
      <input id="ssh-snip-group" type="text" placeholder="分组（可选）" />
      <textarea id="ssh-snip-cmd" rows="3" placeholder="输入 Shell 命令..."></textarea>
      <label class="ssh-snip-check">
        <input id="ssh-snip-nl" type="checkbox" checked />
        <span>发送后自动回车执行</span>
      </label>
      <div class="ssh-snip-editor-actions">
        <button id="ssh-snip-cancel" class="tool-btn" type="button">取消</button>
        <button id="ssh-snip-save" class="tool-btn primary" type="button">保存</button>
      </div>
    </div>
    <div id="ssh-snip-list" class="ssh-snip-list"></div>
  `;

  const addBtn = container.querySelector("#ssh-snip-add") as HTMLButtonElement;
  const editorEl = container.querySelector("#ssh-snip-editor") as HTMLElement;
  const nameIn = container.querySelector("#ssh-snip-name") as HTMLInputElement;
  const groupIn = container.querySelector("#ssh-snip-group") as HTMLInputElement;
  const cmdIn = container.querySelector("#ssh-snip-cmd") as HTMLTextAreaElement;
  const nlIn = container.querySelector("#ssh-snip-nl") as HTMLInputElement;
  const cancelBtn = container.querySelector("#ssh-snip-cancel") as HTMLButtonElement;
  const saveBtn = container.querySelector("#ssh-snip-save") as HTMLButtonElement;
  const listEl = container.querySelector("#ssh-snip-list") as HTMLElement;

  let editingId: string | null = null;

  const openEditor = (snip?: SshSnippet) => {
    editingId = snip?.id ?? null;
    nameIn.value = snip?.name ?? "";
    groupIn.value = snip?.group ?? "";
    cmdIn.value = snip?.command ?? "";
    nlIn.checked = snip?.appendNewline ?? true;
    editorEl.classList.remove("hidden");
    nameIn.focus();
  };

  const closeEditor = () => {
    editingId = null;
    editorEl.classList.add("hidden");
  };

  const renderList = () => {
    listEl.innerHTML = "";
    if (snippets.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-muted-note";
      empty.style.cssText = "padding:16px 10px;text-align:center;";
      empty.textContent = "暂无命令片段，点击上方按钮添加常用命令";
      listEl.appendChild(empty);
      return;
    }

    for (const s of snippets) {
      const card = document.createElement("div");
      card.className = "ssh-snip-card";

      const titleRow = document.createElement("div");
      titleRow.className = "ssh-snip-title-row";
      const nameEl = document.createElement("span");
      nameEl.className = "ssh-snip-name";
      nameEl.textContent = s.name;
      titleRow.appendChild(nameEl);
      if (s.group.trim()) {
        const tag = document.createElement("span");
        tag.className = "ssh-auth-badge";
        tag.textContent = s.group.trim();
        titleRow.appendChild(tag);
      }

      const cmdEl = document.createElement("code");
      cmdEl.className = "ssh-snip-code";
      cmdEl.textContent = s.command;

      const actions = document.createElement("div");
      actions.className = "ssh-snip-actions";

      const sendBtn = document.createElement("button");
      sendBtn.type = "button";
      sendBtn.className = "sftp-mini-btn";
      sendBtn.textContent = "发送";
      sendBtn.onclick = () => {
        const payload = s.appendNewline ? `${s.command}\n` : s.command;
        if (!callbacks.onSendActive(payload)) {
          showToast("当前没有已连接的 SSH 终端", "info", 1800);
        }
      };

      const bcBtn = document.createElement("button");
      bcBtn.type = "button";
      bcBtn.className = "sftp-mini-btn";
      bcBtn.textContent = "广播";
      bcBtn.title = "发送到所有已连接的终端";
      bcBtn.onclick = () => {
        const payload = s.appendNewline ? `${s.command}\n` : s.command;
        const count = callbacks.onBroadcastAll(payload);
        if (count === 0) {
          showToast("没有已连接的 SSH 终端可广播", "info", 1800);
        } else {
          showToast(`已广播至 ${count} 个终端`, "success", 1600);
        }
      };

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "sftp-mini-btn";
      editBtn.textContent = "编辑";
      editBtn.onclick = () => openEditor(s);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "sftp-mini-btn";
      delBtn.style.color = "var(--danger)";
      delBtn.textContent = "删";
      delBtn.onclick = () => {
        snippets = snippets.filter((item) => item.id !== s.id);
        saveSnippets(snippets);
        renderList();
      };

      actions.append(sendBtn, bcBtn, editBtn, delBtn);
      card.append(titleRow, cmdEl, actions);
      listEl.appendChild(card);
    }
  };

  addBtn.onclick = () => openEditor();
  cancelBtn.onclick = closeEditor;
  saveBtn.onclick = () => {
    const name = nameIn.value.trim();
    const command = cmdIn.value;
    if (!name || !command.trim()) {
      showToast("请填写片段名称和命令内容", "error", 1800);
      return;
    }
    if (editingId) {
      snippets = snippets.map((s) =>
        s.id === editingId
          ? { ...s, name, group: groupIn.value.trim(), command, appendNewline: nlIn.checked }
          : s,
      );
    } else {
      snippets.unshift({
        id: `snip_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        group: groupIn.value.trim(),
        command,
        appendNewline: nlIn.checked,
      });
    }
    saveSnippets(snippets);
    closeEditor();
    renderList();
  };

  renderList();
}
