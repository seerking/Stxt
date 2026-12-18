// SFTP 工作区拆分模块：右键菜单的构建与展示（本地/远程）。
// 由 sftpPanel.ts 机械拆分而来（纯重构，逻辑原样）；跨模块调用经 ctx.actions 晚绑定。
import { sftpApi } from "../sftpClient";
import { formatError, showToast } from "../toast";
import { LocalEntry, RemoteEntry } from "../sftpTypes";
import { SftpContext } from "./context";

export function createContextMenu(ctx: SftpContext) {
  function hideContextMenu(): void {
    ctx.ctxMenu.classList.add("hidden");
  }

  function openContextMenu(x: number, y: number, items: Array<{ label: string; danger?: boolean; sep?: boolean; onClick?: () => void }>): void {
    ctx.ctxMenu.innerHTML = "";
    for (const item of items) {
      if (item.sep) {
        const sep = document.createElement("div");
        sep.className = "dropdown-sep";
        ctx.ctxMenu.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.className = `dropdown-item${item.danger ? " danger" : ""}`;
      btn.type = "button";
      const sp = document.createElement("span");
      sp.textContent = item.label;
      btn.appendChild(sp);
      btn.onclick = (e) => {
        e.stopPropagation();
        hideContextMenu();
        item.onClick?.();
      };
      ctx.ctxMenu.appendChild(btn);
    }
    ctx.ctxMenu.classList.remove("hidden");
    const mw = ctx.ctxMenu.offsetWidth || 180;
    const mh = ctx.ctxMenu.offsetHeight || 220;
    ctx.ctxMenu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - mw - 6))}px`;
    ctx.ctxMenu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - mh - 6))}px`;
  }

  function showLocalContextMenu(x: number, y: number, entry: LocalEntry | null): void {
    const st = ctx.activeState;
    if (!st) return;
    const items: Array<{ label: string; danger?: boolean; sep?: boolean; onClick?: () => void }> = [];
    if (entry && !entry.is_dir) {
      items.push({ label: "用 Stxt 打开", onClick: () => void ctx.cb.onOpenLocalFile(entry.path) });
    }
    if (entry && st.connected) {
      items.push({ label: `上传到远程 (${st.localSelected.size} 项)`, onClick: () => void ctx.actions.uploadSelected() });
    }
    if (items.length > 0) items.push({ label: "", sep: true });
    items.push({ label: "新建本地文件...", onClick: () => void ctx.actions.promptLocalCreateFile() });
    items.push({ label: "新建本地文件夹...", onClick: () => void ctx.actions.promptLocalCreateDir() });
    if (entry) {
      items.push({ label: "重命名...", onClick: () => void ctx.actions.promptLocalRename() });
      items.push({
        label: "在系统文件管理器中显示",
        onClick: () => void sftpApi.localReveal(entry.path).catch((e) => showToast(formatError(e), "error")),
      });
      items.push({ label: "", sep: true });
      items.push({ label: `删除 (${st.localSelected.size} 项)`, danger: true, onClick: () => void ctx.actions.confirmLocalDelete() });
    }
    items.push({ label: "", sep: true });
    items.push({ label: "刷新目录", onClick: () => void ctx.actions.loadLocalDir(st, st.localDir) });
    openContextMenu(x, y, items);
  }

  function showRemoteContextMenu(x: number, y: number, entry: RemoteEntry | null): void {
    const st = ctx.activeState;
    if (!st || !st.connected) return;
    const items: Array<{ label: string; danger?: boolean; sep?: boolean; onClick?: () => void }> = [];
    if (entry && !entry.is_dir) {
      items.push({
        label: "用 Stxt 打开 / 编辑",
        onClick: () => void ctx.cb.onOpenRemoteFile(st.sessionId, st.siteLabel, entry.path, entry.name),
      });
    }
    if (entry) {
      items.push({ label: `下载到本地 (${st.remoteSelected.size} 项)`, onClick: () => void ctx.actions.downloadSelected() });
      items.push({ label: "", sep: true });
    }
    items.push({ label: "新建远程文件...", onClick: () => void ctx.actions.promptRemoteCreateFile() });
    items.push({ label: "新建远程文件夹...", onClick: () => void ctx.actions.promptRemoteCreateDir() });
    if (entry) {
      items.push({ label: "重命名...", onClick: () => void ctx.actions.promptRemoteRename() });
      items.push({ label: "修改权限 (chmod)...", onClick: () => ctx.actions.openChmodModal(st, entry) });
      items.push({
        label: "复制远程路径",
        onClick: () => {
          void navigator.clipboard.writeText(entry.path).then(() => {
            showToast(`已复制路径：${entry.path}`, "info", 1800);
          });
        },
      });
      items.push({ label: "", sep: true });
      items.push({ label: `删除 (${st.remoteSelected.size} 项)`, danger: true, onClick: () => void ctx.actions.confirmRemoteDelete() });
    }
    items.push({ label: "", sep: true });
    items.push({ label: "刷新远程目录", onClick: () => void ctx.actions.loadRemoteDir(st, st.remoteDir) });
    openContextMenu(x, y, items);
  }

  return { hideContextMenu, openContextMenu, showLocalContextMenu, showRemoteContextMenu };
}
