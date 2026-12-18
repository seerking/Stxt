// SFTP 工作区入口：main.ts 经动态 import 加载本文件，SFTP 实现拆分在 ./sftp/ 下
// （context 共享状态/DOM/callbacks/actions 注册表，panes/contextMenu/fileOps/
// queue/sites/connect/modals/events 各功能模块），只经本入口进入懒加载 chunk。
import { sftpApi } from "./sftpClient";
import { SftpTabState, createInitialSftpTabState } from "./sftpTypes";
import { formatError, showToast } from "./toast";
import { SftpActions, SftpContext, SftpPanelCallbacks, createSftpContext } from "./sftp/context";
import { createPanes } from "./sftp/panes";
import { createContextMenu } from "./sftp/contextMenu";
import { createFileOps } from "./sftp/fileOps";
import { createQueue } from "./sftp/queue";
import { createSites } from "./sftp/sites";
import { createConnect } from "./sftp/connect";
import { createModals } from "./sftp/modals";
import { createEvents } from "./sftp/events";

export { createInitialSftpTabState };
export type { SftpPanelCallbacks };

export class SftpWorkspaceController {
  private ctx: SftpContext;

  constructor(callbacks: SftpPanelCallbacks) {
    const ctx = createSftpContext(callbacks);
    this.ctx = ctx;
    // 带类型标注装配：任一模块漏返回函数都会在此编译报错。
    const actions: SftpActions = {
      ...createPanes(ctx),
      ...createContextMenu(ctx),
      ...createFileOps(ctx),
      ...createQueue(ctx),
      ...createSites(ctx),
      ...createConnect(ctx),
      ...createModals(ctx),
      ...createEvents(ctx),
    };
    ctx.actions = actions;
    ctx.actions.bindEvents();
    ctx.actions.initBackendListeners();
  }

  public registerTabState(state: SftpTabState): void {
    const ctx = this.ctx;
    ctx.allStates.set(state.sessionId, state);
  }

  public unregisterTabState(sessionId: string): void {
    const ctx = this.ctx;
    const st = ctx.allStates.get(sessionId);
    if (st?.connected && ctx.cb.isTauriRuntime()) {
      void sftpApi.disconnect(sessionId).catch(() => {});
    }
    ctx.allStates.delete(sessionId);
    if (ctx.activeState?.sessionId === sessionId) {
      ctx.activeState = null;
    }
  }

  public async bindTab(state: SftpTabState): Promise<void> {
    const ctx = this.ctx;
    ctx.allStates.set(state.sessionId, state);
    ctx.activeState = state;
    ctx.chkSync.checked = state.syncBrowsing;
    ctx.chkHidden.checked = state.showHidden;
    ctx.localFilterInput.value = state.localFilter;
    ctx.remoteFilterInput.value = state.remoteFilter;

    ctx.actions.renderHeader();
    ctx.actions.renderLogs();
    ctx.actions.renderQueue();

    if (ctx.cb.isTauriRuntime()) {
      if (ctx.localRoots.length === 0) {
        await ctx.actions.loadLocalRoots();
      }
      if (!state.localDir) {
        await ctx.actions.loadLocalDir(state, "");
      } else {
        ctx.actions.renderLocalPane();
      }
      ctx.actions.renderRemotePane();
    } else {
      ctx.actions.renderLocalPane();
      ctx.actions.renderRemotePane();
    }
  }

  public getActiveState(): SftpTabState | null {
    const ctx = this.ctx;
    return ctx.activeState;
  }

  public isAnyModalOpen(): boolean {
    return this.ctx.actions.isAnyModalOpen();
  }

  public closeTransientModals(): void {
    this.ctx.actions.closeTransientModals();
  }

  public async openConnectModal(): Promise<void> {
    await this.ctx.actions.openConnectModal();
  }

  public async handleExternalDrop(paths: string[]): Promise<boolean> {
    const ctx = this.ctx;
    const st = ctx.activeState;
    if (!st || !st.connected || paths.length === 0) return false;
    try {
      await sftpApi.enqueueTransfer(st.sessionId, "upload", paths, st.remoteDir);
      ctx.actions.ensureDrawerVisible("queue");
      showToast(`已将 ${paths.length} 个拖入项目加入上传队列`, "info", 2200);
      return true;
    } catch (e) {
      showToast(`加入上传队列失败：${formatError(e)}`, "error");
      return false;
    }
  }

  public async refreshSettingsSection(): Promise<void> {
    await this.ctx.actions.refreshSettingsSection();
  }
}
