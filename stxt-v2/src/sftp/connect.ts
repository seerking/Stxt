// SFTP 工作区拆分模块：连接 modal 打开、连接/重连/断开与 host key 挑战流程。
// 由 sftpPanel.ts 机械拆分而来（纯重构，逻辑原样）；跨模块调用经 ctx.actions 晚绑定。
import { sftpApi } from "../sftpClient";
import { formatError, showToast } from "../toast";
import { ConnectParams, SftpTabState, normalizeRemotePath } from "../sftpTypes";
import { SftpContext } from "./context";

export function createConnect(ctx: SftpContext) {
  async function openConnectModal(): Promise<void> {
    if (!ctx.cb.isTauriRuntime()) {
      showToast("SFTP 功能仅在桌面端应用中可用", "warn");
      return;
    }
    ctx.connectErrorEl.classList.add("hidden");
    await ctx.actions.refreshVaultAndSites();
    ctx.actions.renderSiteSidebar();
    if (!ctx.editingSiteId && ctx.activeState?.host) {
      ctx.inHost.value = ctx.activeState.host;
      ctx.inPort.value = String(ctx.activeState.port || 22);
      ctx.inUser.value = ctx.activeState.username;
    }
    ctx.connectModal.classList.remove("hidden");
    ctx.inHost.focus();
  }

  async function handleConnectFromModal(): Promise<void> {
    const st = ctx.activeState;
    if (!st) return;
    ctx.connectErrorEl.classList.add("hidden");

    const host = ctx.inHost.value.trim();
    const port = Number(ctx.inPort.value) || 22;
    const username = ctx.inUser.value.trim();
    const password = ctx.inPass.value;
    const siteId = ctx.editingSiteId;
    const siteLabel = ctx.inName.value.trim() || `${username}@${host}`;
    const defaultLocal = ctx.inLocalDir.value.trim();
    const defaultRemote = ctx.inRemoteDir.value.trim();

    if (!host || !username) {
      showConnectError("请填写主机地址与用户名");
      return;
    }
    const existingSite = siteId ? ctx.sites.find((s) => s.id === siteId) : null;
    if (!password && !(existingSite && existingSite.has_password)) {
      showConnectError("请输入登录密码");
      return;
    }

    const params: ConnectParams = {
      session_id: st.sessionId,
      site_id: siteId,
      host,
      port,
      username,
      password: password || null,
      trust_host_key: null,
    };
    ctx.pendingConnectParams = params;
    await executeConnect(st, params, siteLabel, defaultLocal, defaultRemote);
  }

  async function reconnectActive(): Promise<void> {
    const st = ctx.activeState;
    if (!st) return;
    if (st.siteId && ctx.vaultStatus.unlocked) {
      const params: ConnectParams = {
        session_id: st.sessionId,
        site_id: st.siteId,
        host: st.host,
        port: st.port,
        username: st.username,
        password: null,
        trust_host_key: null,
      };
      await executeConnect(st, params, st.siteLabel, "", st.remoteDir);
      return;
    }
    await openConnectModal();
  }

  async function disconnectActive(): Promise<void> {
    const st = ctx.activeState;
    if (!st) return;
    try {
      await sftpApi.disconnect(st.sessionId);
    } catch {
      // ignore
    }
    st.connected = false;
    st.connecting = false;
    st.remoteEntries = [];
    st.remoteSelected.clear();
    ctx.actions.renderHeader();
    ctx.actions.renderRemotePane();
    ctx.cb.onTabMetaChanged(st);
  }

  async function executeConnect(
    st: SftpTabState,
    params: ConnectParams,
    siteLabel: string,
    defaultLocal: string,
    defaultRemote: string
  ): Promise<void> {
    st.connecting = true;
    st.host = params.host;
    st.port = params.port;
    st.username = params.username;
    st.siteId = params.site_id ?? null;
    st.siteLabel = siteLabel;
    ctx.btnConnectGo.disabled = true;
    ctx.btnConnectGo.textContent = "连接中...";
    ctx.actions.renderHeader();
    ctx.actions.renderRemotePane();

    try {
      let currentParams = { ...params };
      while (true) {
        const res = await sftpApi.connect(currentParams);
        if (res.outcome === "host_key_challenge") {
          const trustedFp = await ctx.actions.openHostKeyModal(res.challenge);
          if (!trustedFp) {
            st.connecting = false;
            ctx.actions.renderHeader();
            ctx.actions.renderRemotePane();
            return;
          }
          currentParams = { ...currentParams, trust_host_key: trustedFp };
          continue;
        }

        // Connected!
        st.connected = true;
        st.connecting = false;
        st.remoteHomeDir = res.home_dir || "/";
        st.remoteDir = defaultRemote ? normalizeRemotePath(defaultRemote) : st.remoteHomeDir;
        ctx.connectModal.classList.add("hidden");
        ctx.actions.renderHeader();
        ctx.cb.onTabMetaChanged(st);
        if (defaultLocal) {
          await ctx.actions.loadLocalDir(st, defaultLocal);
        }
        await ctx.actions.loadRemoteDir(st, st.remoteDir);
        showToast(`已连接到 ${siteLabel}`, "success", 2200);
        return;
      }
    } catch (e) {
      st.connecting = false;
      st.connected = false;
      const msg = formatError(e);
      if (!ctx.connectModal.classList.contains("hidden")) {
        showConnectError(msg);
      } else {
        showToast(`连接失败：${msg}`, "error");
      }
      ctx.actions.renderHeader();
      ctx.actions.renderRemotePane();
    } finally {
      ctx.btnConnectGo.disabled = false;
      ctx.btnConnectGo.textContent = "立即连接";
      ctx.pendingConnectParams = null;
    }
  }

  function showConnectError(msg: string): void {
    ctx.connectErrorEl.textContent = msg;
    ctx.connectErrorEl.classList.remove("hidden");
  }

  return { openConnectModal, handleConnectFromModal, reconnectActive, disconnectActive, executeConnect, showConnectError };
}
