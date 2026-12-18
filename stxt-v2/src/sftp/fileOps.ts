// SFTP 工作区拆分模块：本地/远程新建、重命名、删除（经 input/confirm modal 确认）。
// 由 sftpPanel.ts 机械拆分而来（纯重构，逻辑原样）；跨模块调用经 ctx.actions 晚绑定。
import { sftpApi } from "../sftpClient";
import { formatError, showToast } from "../toast";
import { joinLocalPath, joinRemotePath } from "../sftpTypes";
import { SftpContext } from "./context";

export function createFileOps(ctx: SftpContext) {
  async function promptLocalCreateDir(): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.localDir) return;
    const name = await ctx.actions.promptInput("新建本地文件夹", "文件夹名称", "");
    if (!name) return;
    try {
      await sftpApi.localCreateDir(joinLocalPath(st.localDir, name));
      await ctx.actions.loadLocalDir(st, st.localDir);
    } catch (e) {
      showToast(`新建失败：${formatError(e)}`, "error");
    }
  }

  async function promptLocalCreateFile(): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.localDir) return;
    const name = await ctx.actions.promptInput("新建本地文件", "文件名（如 notes.txt）", "");
    if (!name) return;
    try {
      await sftpApi.localCreateFile(joinLocalPath(st.localDir, name));
      await ctx.actions.loadLocalDir(st, st.localDir);
    } catch (e) {
      showToast(`新建失败：${formatError(e)}`, "error");
    }
  }

  async function promptLocalRename(): Promise<void> {
    const st = ctx.activeState;
    if (!st || st.localSelected.size !== 1) return;
    const targetPath = Array.from(st.localSelected)[0];
    const entry = st.localEntries.find((e) => e.path === targetPath);
    if (!entry) return;
    const nextName = await ctx.actions.promptInput("重命名本地项目", "新名称", entry.name);
    if (!nextName || nextName === entry.name) return;
    try {
      await sftpApi.localRename(entry.path, joinLocalPath(st.localDir, nextName));
      await ctx.actions.loadLocalDir(st, st.localDir);
    } catch (e) {
      showToast(`重命名失败：${formatError(e)}`, "error");
    }
  }

  async function confirmLocalDelete(): Promise<void> {
    const st = ctx.activeState;
    if (!st || st.localSelected.size === 0) return;
    const targets = Array.from(st.localSelected);
    const hasDir = targets.some((p) => st.localEntries.find((e) => e.path === p)?.is_dir);
    const ok = await ctx.actions.confirmAction(
      "确认删除本地项目",
      `确定将选中的 ${targets.length} 个本地项目${hasDir ? "（包含文件夹及其全部子文件）" : ""}移到回收站？之后可在回收站中恢复。`,
      "确认删除"
    );
    if (!ok) return;
    try {
      await sftpApi.localDelete(targets);
      await ctx.actions.loadLocalDir(st, st.localDir);
    } catch (e) {
      showToast(`删除失败：${formatError(e)}`, "error");
    }
  }

  async function promptRemoteCreateDir(): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.connected) return;
    const name = await ctx.actions.promptInput("新建远程文件夹", "文件夹名称", "");
    if (!name) return;
    try {
      await sftpApi.createDir(st.sessionId, joinRemotePath(st.remoteDir, name));
      await ctx.actions.loadRemoteDir(st, st.remoteDir);
    } catch (e) {
      showToast(`新建远程文件夹失败：${formatError(e)}`, "error");
    }
  }

  async function promptRemoteCreateFile(): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.connected) return;
    const name = await ctx.actions.promptInput("新建远程文件", "文件名（如 config.yml）", "");
    if (!name) return;
    try {
      await sftpApi.createFile(st.sessionId, joinRemotePath(st.remoteDir, name));
      await ctx.actions.loadRemoteDir(st, st.remoteDir);
    } catch (e) {
      showToast(`新建远程文件失败：${formatError(e)}`, "error");
    }
  }

  async function promptRemoteRename(): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.connected || st.remoteSelected.size !== 1) return;
    const targetPath = Array.from(st.remoteSelected)[0];
    const entry = st.remoteEntries.find((e) => e.path === targetPath);
    if (!entry) return;
    const nextName = await ctx.actions.promptInput("重命名远程项目", "新名称", entry.name);
    if (!nextName || nextName === entry.name) return;
    try {
      await sftpApi.rename(st.sessionId, entry.path, joinRemotePath(st.remoteDir, nextName));
      await ctx.actions.loadRemoteDir(st, st.remoteDir);
    } catch (e) {
      showToast(`重命名失败：${formatError(e)}`, "error");
    }
  }

  async function confirmRemoteDelete(): Promise<void> {
    const st = ctx.activeState;
    if (!st || !st.connected || st.remoteSelected.size === 0) return;
    const targets = Array.from(st.remoteSelected);
    const hasDir = targets.some((p) => st.remoteEntries.find((e) => e.path === p)?.is_dir);
    const ok = await ctx.actions.confirmAction(
      "确认删除远程项目",
      `确定永久删除服务器上的 ${targets.length} 个项目${hasDir ? "（包含目录，将递归删除其全部内容）" : ""}？此操作不可撤销！`,
      "确认删除"
    );
    if (!ok) return;
    try {
      await sftpApi.deletePaths(st.sessionId, targets);
      await ctx.actions.loadRemoteDir(st, st.remoteDir);
      showToast(`已删除 ${targets.length} 个远程项目`, "info", 2000);
    } catch (e) {
      showToast(`删除失败：${formatError(e)}`, "error");
    }
  }

  return { promptLocalCreateDir, promptLocalCreateFile, promptLocalRename, confirmLocalDelete, promptRemoteCreateDir, promptRemoteCreateFile, promptRemoteRename, confirmRemoteDelete };
}
