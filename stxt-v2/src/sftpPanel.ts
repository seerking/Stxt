import { formatFileSize, isImageFile } from "./imageViewer";
import { sftpApi } from "./sftpClient";
import {
  ConflictAction,
  ConflictPromptPayload,
  ConnectParams,
  HostKeyChallenge,
  LocalEntry,
  LocalRoot,
  RemoteEntry,
  SftpDoubleClickAction,
  SftpLogEvent,
  SftpTabState,
  SiteSummary,
  SortField,
  TransferTaskView,
  VaultStatus,
  filterAndSortEntries,
  formatDateTime,
  formatOctalMode,
  formatSpeed,
  isLikelyBinaryFile,
  joinLocalPath,
  joinRemotePath,
  modeToRwxString,
  normalizeRemotePath,
  parseOctalMode,
} from "./sftpTypes";
import { formatError, showToast } from "./toast";

export interface SftpPanelCallbacks {
  isTauriRuntime: () => boolean;
  getDoubleClickAction: () => SftpDoubleClickAction;
  getDefaultShowHidden: () => boolean;
  onOpenLocalFile: (localPath: string) => Promise<void>;
  onOpenRemoteFile: (sessionId: string, siteLabel: string, remotePath: string, name: string) => Promise<void>;
  onTabMetaChanged: (state: SftpTabState) => void;
  onStatusChanged: () => void;
}

const MAX_LOGS_PER_TAB = 200;

export function createInitialSftpTabState(sessionId: string, showHidden: boolean): SftpTabState {
  return {
    sessionId,
    siteId: null,
    siteLabel: "SFTP",
    host: "",
    port: 22,
    username: "",
    connected: false,
    connecting: false,
    localDir: "",
    localParent: null,
    localEntries: [],
    localSelected: new Set<string>(),
    localAnchor: null,
    localFilter: "",
    localSortField: "name",
    localSortDir: "asc",
    remoteDir: "/",
    remoteHomeDir: "/",
    remoteParent: null,
    remoteEntries: [],
    remoteSelected: new Set<string>(),
    remoteAnchor: null,
    remoteFilter: "",
    remoteSortField: "name",
    remoteSortDir: "asc",
    showHidden,
    syncBrowsing: false,
    logs: [],
  };
}

export class SftpWorkspaceController {
  private cb: SftpPanelCallbacks;
  private activeState: SftpTabState | null = null;
  private allStates = new Map<string, SftpTabState>();
  private localRoots: LocalRoot[] = [];
  private transfers = new Map<string, TransferTaskView>();
  private conflictQueue: ConflictPromptPayload[] = [];
  private activeConflict: ConflictPromptPayload | null = null;
  private drawerTab: "queue" | "logs" = "queue";
  private drawerCollapsed = false;

  // Vault & site manager modal state
  private vaultStatus: VaultStatus = { initialized: false, unlocked: false, site_count: 0 };
  private sites: SiteSummary[] = [];
  private editingSiteId: string | null = null;
  private pendingConnectParams: ConnectParams | null = null;
  private pendingHostKeyResolve: ((trustFingerprint: string | null) => void) | null = null;
  private vaultModalMode: "init" | "unlock" | "change" = "unlock";
  private vaultModalResolve: ((ok: boolean) => void) | null = null;
  private chmodTarget: { sessionId: string; path: string; isDir: boolean } | null = null;
  private inputModalResolve: ((val: string | null) => void) | null = null;
  private inputModalConfirmOnly = false;
  private dragPayload: { pane: "local" | "remote"; paths: string[] } | null = null;

  // DOM refs
  private connDot = document.getElementById("sftp-conn-dot")!;
  private connLabel = document.getElementById("sftp-conn-label")!;
  private btnSites = document.getElementById("btn-sftp-sites") as HTMLButtonElement;
  private btnReconnect = document.getElementById("btn-sftp-reconnect") as HTMLButtonElement;
  private btnDisconnect = document.getElementById("btn-sftp-disconnect") as HTMLButtonElement;
  private btnUpload = document.getElementById("btn-sftp-upload") as HTMLButtonElement;
  private btnDownload = document.getElementById("btn-sftp-download") as HTMLButtonElement;
  private chkSync = document.getElementById("chk-sftp-sync") as HTMLInputElement;
  private chkHidden = document.getElementById("chk-sftp-hidden") as HTMLInputElement;
  private btnToggleQueue = document.getElementById("btn-sftp-toggle-queue") as HTMLButtonElement;

  private localCol = document.getElementById("sftp-local-col")!;
  private remoteCol = document.getElementById("sftp-remote-col")!;
  private divider = document.getElementById("sftp-divider")!;
  private splitWrap = document.getElementById("sftp-split")!;

  private localRootsSel = document.getElementById("sftp-local-roots") as HTMLSelectElement;
  private localPathInput = document.getElementById("sftp-local-path") as HTMLInputElement;
  private localFilterInput = document.getElementById("sftp-local-filter") as HTMLInputElement;
  private localListEl = document.getElementById("sftp-local-list")!;
  private localFootEl = document.getElementById("sftp-local-foot")!;

  private remotePathInput = document.getElementById("sftp-remote-path") as HTMLInputElement;
  private remoteFilterInput = document.getElementById("sftp-remote-filter") as HTMLInputElement;
  private remoteListEl = document.getElementById("sftp-remote-list")!;
  private remoteFootEl = document.getElementById("sftp-remote-foot")!;

  private drawer = document.getElementById("sftp-drawer")!;
  private btnTabQueue = document.getElementById("btn-sftp-tab-queue") as HTMLButtonElement;
  private btnTabLogs = document.getElementById("btn-sftp-tab-logs") as HTMLButtonElement;
  private queueBadge = document.getElementById("sftp-queue-badge")!;
  private queueBody = document.getElementById("sftp-queue-body")!;
  private logsBody = document.getElementById("sftp-logs-body")!;
  private btnCollapseDrawer = document.getElementById("btn-sftp-collapse-drawer") as HTMLButtonElement;

  // Modals
  private connectModal = document.getElementById("sftp-connect-modal")!;
  private siteListEl = document.getElementById("sftp-site-list")!;
  private vaultBannerEl = document.getElementById("sftp-vault-lock-banner")!;
  private vaultBannerTextEl = document.getElementById("sftp-vault-banner-text")!;
  private btnBannerUnlock = document.getElementById("btn-sftp-banner-unlock") as HTMLButtonElement;
  private formModeTitle = document.getElementById("sftp-form-mode-title")!;
  private inName = document.getElementById("sftp-in-name") as HTMLInputElement;
  private inHost = document.getElementById("sftp-in-host") as HTMLInputElement;
  private inPort = document.getElementById("sftp-in-port") as HTMLInputElement;
  private inUser = document.getElementById("sftp-in-user") as HTMLInputElement;
  private inPass = document.getElementById("sftp-in-pass") as HTMLInputElement;
  private inPassLabel = document.getElementById("sftp-in-pass-label")!;
  private inLocalDir = document.getElementById("sftp-in-local-dir") as HTMLInputElement;
  private inRemoteDir = document.getElementById("sftp-in-remote-dir") as HTMLInputElement;
  private connectErrorEl = document.getElementById("sftp-connect-error")!;
  private btnDeleteSite = document.getElementById("btn-sftp-delete-site") as HTMLButtonElement;
  private btnConnectGo = document.getElementById("btn-sftp-connect-go") as HTMLButtonElement;

  private vaultModal = document.getElementById("sftp-vault-modal")!;
  private vaultModalTitle = document.getElementById("sftp-vault-modal-title")!;
  private vaultModalDesc = document.getElementById("sftp-vault-modal-desc")!;
  private vaultOldPass = document.getElementById("sftp-vault-old-pass") as HTMLInputElement;
  private vaultPass = document.getElementById("sftp-vault-pass") as HTMLInputElement;
  private vaultPass2 = document.getElementById("sftp-vault-pass2") as HTMLInputElement;
  private vaultErrorEl = document.getElementById("sftp-vault-error")!;

  private hostKeyModal = document.getElementById("sftp-hostkey-modal")!;
  private hostKeyTitle = document.getElementById("sftp-hostkey-title")!;
  private hostKeyDesc = document.getElementById("sftp-hostkey-desc")!;
  private hostKeyBox = document.getElementById("sftp-hostkey-box")!;
  private btnHostKeyTrust = document.getElementById("btn-sftp-hostkey-trust") as HTMLButtonElement;

  private chmodModal = document.getElementById("sftp-chmod-modal")!;
  private chmodTargetEl = document.getElementById("sftp-chmod-target")!;
  private chmodOctalInput = document.getElementById("sftp-chmod-octal") as HTMLInputElement;
  private chmodRwxEl = document.getElementById("sftp-chmod-rwx")!;
  private chmodRecWrap = document.getElementById("sftp-chmod-recursive-wrap")!;
  private chmodRecChk = document.getElementById("sftp-chmod-recursive") as HTMLInputElement;
  private chmodBoxes: HTMLInputElement[];

  private conflictModal = document.getElementById("sftp-conflict-modal")!;
  private conflictDesc = document.getElementById("sftp-conflict-desc")!;
  private conflictCompare = document.getElementById("sftp-conflict-compare")!;
  private conflictApplyAll = document.getElementById("sftp-conflict-apply-all") as HTMLInputElement;

  private inputModal = document.getElementById("sftp-input-modal")!;
  private inputTitle = document.getElementById("sftp-input-title")!;
  private inputDesc = document.getElementById("sftp-input-desc")!;
  private inputField = document.getElementById("sftp-input-field") as HTMLInputElement;
  private btnInputOk = document.getElementById("btn-sftp-input-ok") as HTMLButtonElement;

  private ctxMenu = document.getElementById("sftp-context-menu")!;

  // Settings panel elements
  private setVaultStatusEl = document.getElementById("set-sftp-vault-status")!;
  private btnSetVaultUnlock = document.getElementById("btn-set-sftp-vault-unlock") as HTMLButtonElement;
  private btnSetVaultLock = document.getElementById("btn-set-sftp-vault-lock") as HTMLButtonElement;
  private btnSetVaultChpwd = document.getElementById("btn-set-sftp-vault-chpwd") as HTMLButtonElement;
  private btnSetVaultReset = document.getElementById("btn-set-sftp-vault-reset") as HTMLButtonElement;
  private knownHostsListEl = document.getElementById("set-sftp-known-hosts")!;

  constructor(callbacks: SftpPanelCallbacks) {
    this.cb = callbacks;
    this.chmodBoxes = Array.from(
      this.chmodModal.querySelectorAll<HTMLInputElement>("[data-chmod-bit]")
    );
    this.bindEvents();
    this.initBackendListeners();
  }

  public registerTabState(state: SftpTabState): void {
    this.allStates.set(state.sessionId, state);
  }

  public unregisterTabState(sessionId: string): void {
    const st = this.allStates.get(sessionId);
    if (st?.connected && this.cb.isTauriRuntime()) {
      void sftpApi.disconnect(sessionId).catch(() => {});
    }
    this.allStates.delete(sessionId);
    if (this.activeState?.sessionId === sessionId) {
      this.activeState = null;
    }
  }

  public async bindTab(state: SftpTabState): Promise<void> {
    this.allStates.set(state.sessionId, state);
    this.activeState = state;
    this.chkSync.checked = state.syncBrowsing;
    this.chkHidden.checked = state.showHidden;
    this.localFilterInput.value = state.localFilter;
    this.remoteFilterInput.value = state.remoteFilter;

    this.renderHeader();
    this.renderLogs();
    this.renderQueue();

    if (this.cb.isTauriRuntime()) {
      if (this.localRoots.length === 0) {
        await this.loadLocalRoots();
      }
      if (!state.localDir) {
        await this.loadLocalDir(state, "");
      } else {
        this.renderLocalPane();
      }
      this.renderRemotePane();
    } else {
      this.renderLocalPane();
      this.renderRemotePane();
    }
  }

  public getActiveState(): SftpTabState | null {
    return this.activeState;
  }

  public isAnyModalOpen(): boolean {
    return (
      !this.connectModal.classList.contains("hidden") ||
      !this.vaultModal.classList.contains("hidden") ||
      !this.hostKeyModal.classList.contains("hidden") ||
      !this.chmodModal.classList.contains("hidden") ||
      !this.conflictModal.classList.contains("hidden") ||
      !this.inputModal.classList.contains("hidden")
    );
  }

  public closeTransientModals(): void {
    this.hideContextMenu();
    if (!this.inputModal.classList.contains("hidden")) {
      this.finishInputModal(null);
      return;
    }
    if (!this.chmodModal.classList.contains("hidden")) {
      this.chmodModal.classList.add("hidden");
      return;
    }
    if (!this.hostKeyModal.classList.contains("hidden")) {
      this.finishHostKeyModal(null);
      return;
    }
    if (!this.vaultModal.classList.contains("hidden")) {
      this.finishVaultModal(false);
      return;
    }
    if (!this.connectModal.classList.contains("hidden")) {
      this.connectModal.classList.add("hidden");
    }
  }

  public async openConnectModal(): Promise<void> {
    if (!this.cb.isTauriRuntime()) {
      showToast("SFTP 功能仅在桌面端应用中可用", "warn");
      return;
    }
    this.connectErrorEl.classList.add("hidden");
    await this.refreshVaultAndSites();
    this.renderSiteSidebar();
    if (!this.editingSiteId && this.activeState?.host) {
      this.inHost.value = this.activeState.host;
      this.inPort.value = String(this.activeState.port || 22);
      this.inUser.value = this.activeState.username;
    }
    this.connectModal.classList.remove("hidden");
    this.inHost.focus();
  }

  public async handleExternalDrop(paths: string[]): Promise<boolean> {
    const st = this.activeState;
    if (!st || !st.connected || paths.length === 0) return false;
    try {
      await sftpApi.enqueueTransfer(st.sessionId, "upload", paths, st.remoteDir);
      this.ensureDrawerVisible("queue");
      showToast(`已将 ${paths.length} 个拖入项目加入上传队列`, "info", 2200);
      return true;
    } catch (e) {
      showToast(`加入上传队列失败：${formatError(e)}`, "error");
      return false;
    }
  }

  public async refreshSettingsSection(): Promise<void> {
    if (!this.cb.isTauriRuntime()) {
      this.setVaultStatusEl.textContent = "仅桌面端可用";
      return;
    }
    await this.refreshVaultAndSites();
    if (!this.vaultStatus.initialized) {
      this.setVaultStatusEl.textContent = "尚未创建主密码库（可临时快速连接，保存站点时创建）";
      this.btnSetVaultUnlock.textContent = "创建主密码";
      this.btnSetVaultUnlock.classList.remove("hidden");
      this.btnSetVaultLock.classList.add("hidden");
      this.btnSetVaultChpwd.disabled = true;
      this.btnSetVaultReset.disabled = true;
    } else if (!this.vaultStatus.unlocked) {
      this.setVaultStatusEl.textContent = "已加密锁定（需输入主密码解锁）";
      this.btnSetVaultUnlock.textContent = "解锁密码库";
      this.btnSetVaultUnlock.classList.remove("hidden");
      this.btnSetVaultLock.classList.add("hidden");
      this.btnSetVaultChpwd.disabled = false;
      this.btnSetVaultReset.disabled = false;
    } else {
      this.setVaultStatusEl.textContent = `已解锁（共保存 ${this.vaultStatus.site_count} 个加密站点）`;
      this.btnSetVaultUnlock.classList.add("hidden");
      this.btnSetVaultLock.classList.remove("hidden");
      this.btnSetVaultChpwd.disabled = false;
      this.btnSetVaultReset.disabled = false;
    }

    await this.renderKnownHostsSettings();
  }

  private async renderKnownHostsSettings(): Promise<void> {
    this.knownHostsListEl.innerHTML = "";
    try {
      const hosts = await sftpApi.listKnownHosts();
      if (hosts.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sftp-muted-note";
        empty.textContent = "暂无已信任的 SSH 主机记录";
        this.knownHostsListEl.appendChild(empty);
        return;
      }
      for (const h of hosts) {
        const row = document.createElement("div");
        row.className = "sftp-known-host-item";
        const info = document.createElement("div");
        info.className = "sftp-known-host-meta";
        const hostLine = document.createElement("div");
        hostLine.className = "sftp-known-host-addr";
        hostLine.textContent = `${h.host}:${h.port} (${h.algorithm})`;
        const fpLine = document.createElement("div");
        fpLine.className = "sftp-known-host-fp";
        fpLine.textContent = h.fingerprint;
        info.append(hostLine, fpLine);

        const rmBtn = document.createElement("button");
        rmBtn.className = "tool-btn";
        rmBtn.type = "button";
        rmBtn.textContent = "移除";
        rmBtn.onclick = async () => {
          try {
            await sftpApi.removeKnownHost(h.host_key_id);
            await this.renderKnownHostsSettings();
            showToast(`已移除主机指纹：${h.host_key_id}`, "info", 2000);
          } catch (e) {
            showToast(`移除失败：${formatError(e)}`, "error");
          }
        };
        row.append(info, rmBtn);
        this.knownHostsListEl.appendChild(row);
      }
    } catch {
      // ignore
    }
  }

  private initBackendListeners(): void {
    if (!this.cb.isTauriRuntime()) return;

    void sftpApi.onTransferUpdate((task) => {
      const prev = this.transfers.get(task.id);
      this.transfers.set(task.id, task);
      this.renderQueue();

      // Auto-refresh destination pane when a transfer finishes
      if (task.status === "completed" && prev?.status !== "completed") {
        const st = this.allStates.get(task.session_id);
        if (st && st.sessionId === this.activeState?.sessionId) {
          if (task.direction === "upload") {
            void this.loadRemoteDir(st, st.remoteDir, true);
          } else {
            void this.loadLocalDir(st, st.localDir, true);
          }
        }
      }
    });

    void sftpApi.onTransferConflict((payload) => {
      this.conflictQueue.push(payload);
      if (!this.activeConflict) {
        this.showNextConflictModal();
      }
    });

    void sftpApi.onLog((ev) => {
      const st = this.allStates.get(ev.session_id);
      if (st) {
        st.logs.push(ev);
        if (st.logs.length > MAX_LOGS_PER_TAB) {
          st.logs.splice(0, st.logs.length - MAX_LOGS_PER_TAB);
        }
        if (this.activeState?.sessionId === ev.session_id) {
          this.renderLogs();
        }
      }
    });

    void sftpApi
      .listTransfers()
      .then((list) => {
        for (const t of list) this.transfers.set(t.id, t);
        this.renderQueue();
      })
      .catch(() => {});
  }

  private bindEvents(): void {
    document.addEventListener("click", () => this.hideContextMenu());

    this.btnSites.onclick = () => void this.openConnectModal();
    this.btnReconnect.onclick = () => void this.reconnectActive();
    this.btnDisconnect.onclick = () => void this.disconnectActive();
    this.btnUpload.onclick = () => void this.uploadSelected();
    this.btnDownload.onclick = () => void this.downloadSelected();

    this.chkSync.onchange = () => {
      if (!this.activeState) return;
      this.activeState.syncBrowsing = this.chkSync.checked;
      showToast(
        this.activeState.syncBrowsing ? "已开启左右同步浏览" : "已关闭同步浏览",
        "info",
        1800
      );
    };

    this.chkHidden.onchange = () => {
      const st = this.activeState;
      if (!st) return;
      st.showHidden = this.chkHidden.checked;
      void this.loadLocalDir(st, st.localDir, true);
      if (st.connected) {
        void this.loadRemoteDir(st, st.remoteDir, true);
      }
    };

    this.btnToggleQueue.onclick = () => {
      this.drawerCollapsed = !this.drawerCollapsed;
      this.drawer.classList.toggle("collapsed", this.drawerCollapsed);
      this.btnCollapseDrawer.textContent = this.drawerCollapsed ? "▴" : "▾";
    };
    this.btnCollapseDrawer.onclick = () => this.btnToggleQueue.click();

    this.btnTabQueue.onclick = () => this.setDrawerTab("queue");
    this.btnTabLogs.onclick = () => this.setDrawerTab("logs");

    document.getElementById("btn-sftp-clear-finished")!.onclick = async () => {
      try {
        const remaining = await sftpApi.clearFinishedTransfers();
        this.transfers.clear();
        for (const t of remaining) this.transfers.set(t.id, t);
        this.renderQueue();
      } catch (e) {
        showToast(`清理队列失败：${formatError(e)}`, "error");
      }
    };

    // Local pane controls
    this.localRootsSel.onchange = () => {
      const st = this.activeState;
      if (st && this.localRootsSel.value) {
        void this.loadLocalDir(st, this.localRootsSel.value);
      }
    };
    document.getElementById("btn-sftp-local-up")!.onclick = () => void this.navigateLocalUp();
    document.getElementById("btn-sftp-local-refresh")!.onclick = () => {
      if (this.activeState) void this.loadLocalDir(this.activeState, this.activeState.localDir);
    };
    document.getElementById("btn-sftp-local-mkdir")!.onclick = () => void this.promptLocalCreateDir();
    this.localPathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && this.activeState) {
        e.preventDefault();
        void this.loadLocalDir(this.activeState, this.localPathInput.value.trim());
      }
    });
    this.localFilterInput.oninput = () => {
      if (!this.activeState) return;
      this.activeState.localFilter = this.localFilterInput.value;
      this.renderLocalPane();
    };

    // Remote pane controls
    document.getElementById("btn-sftp-remote-home")!.onclick = () => {
      const st = this.activeState;
      if (st?.connected) void this.loadRemoteDir(st, st.remoteHomeDir || "/");
    };
    document.getElementById("btn-sftp-remote-up")!.onclick = () => void this.navigateRemoteUp();
    document.getElementById("btn-sftp-remote-refresh")!.onclick = () => {
      const st = this.activeState;
      if (st?.connected) void this.loadRemoteDir(st, st.remoteDir);
    };
    document.getElementById("btn-sftp-remote-newfile")!.onclick = () => void this.promptRemoteCreateFile();
    document.getElementById("btn-sftp-remote-mkdir")!.onclick = () => void this.promptRemoteCreateDir();
    this.remotePathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && this.activeState?.connected) {
        e.preventDefault();
        void this.loadRemoteDir(this.activeState, this.remotePathInput.value.trim());
      }
    });
    this.remoteFilterInput.oninput = () => {
      if (!this.activeState) return;
      this.activeState.remoteFilter = this.remoteFilterInput.value;
      this.renderRemotePane();
    };

    // Column sorting
    for (const th of Array.from(document.querySelectorAll<HTMLButtonElement>(".sftp-th[data-sort-pane]"))) {
      th.onclick = () => {
        const st = this.activeState;
        if (!st) return;
        const pane = th.dataset.sortPane as "local" | "remote";
        const field = th.dataset.sortField as SortField;
        if (pane === "local") {
          if (st.localSortField === field) {
            st.localSortDir = st.localSortDir === "asc" ? "desc" : "asc";
          } else {
            st.localSortField = field;
            st.localSortDir = "asc";
          }
          this.renderLocalPane();
        } else {
          if (st.remoteSortField === field) {
            st.remoteSortDir = st.remoteSortDir === "asc" ? "desc" : "asc";
          } else {
            st.remoteSortField = field;
            st.remoteSortDir = "asc";
          }
          this.renderRemotePane();
        }
      };
    }

    // Internal drag-and-drop between Local <-> Remote columns
    this.bindDragDrop(this.localCol, "local");
    this.bindDragDrop(this.remoteCol, "remote");

    // Empty-area context menu
    this.localListEl.addEventListener("contextmenu", (e) => {
      if (e.target === this.localListEl) {
        e.preventDefault();
        this.showLocalContextMenu(e.clientX, e.clientY, null);
      }
    });
    this.remoteListEl.addEventListener("contextmenu", (e) => {
      if (e.target === this.remoteListEl) {
        e.preventDefault();
        this.showRemoteContextMenu(e.clientX, e.clientY, null);
      }
    });

    // Keyboard shortcuts inside lists (Delete / F2 / F5)
    this.localListEl.addEventListener("keydown", (e) => {
      if (e.key === "F5" && this.activeState) {
        e.preventDefault();
        void this.loadLocalDir(this.activeState, this.activeState.localDir);
      } else if (e.key === "Delete") {
        e.preventDefault();
        void this.confirmLocalDelete();
      } else if (e.key === "F2") {
        e.preventDefault();
        void this.promptLocalRename();
      }
    });
    this.remoteListEl.addEventListener("keydown", (e) => {
      if (e.key === "F5" && this.activeState?.connected) {
        e.preventDefault();
        void this.loadRemoteDir(this.activeState, this.activeState.remoteDir);
      } else if (e.key === "Delete") {
        e.preventDefault();
        void this.confirmRemoteDelete();
      } else if (e.key === "F2") {
        e.preventDefault();
        void this.promptRemoteRename();
      }
    });

    // Resizable vertical divider
    this.bindDividerResize();

    // Connect modal buttons
    document.getElementById("btn-sftp-connect-close")!.onclick = () =>
      this.connectModal.classList.add("hidden");
    document.getElementById("btn-sftp-connect-cancel")!.onclick = () =>
      this.connectModal.classList.add("hidden");
    this.connectModal.onclick = (e) => {
      if (e.target === this.connectModal) this.connectModal.classList.add("hidden");
    };
    document.getElementById("btn-sftp-new-site")!.onclick = () => this.resetSiteForm(false);
    document.getElementById("btn-sftp-quick-mode")!.onclick = () => this.resetSiteForm(true);
    this.btnBannerUnlock.onclick = async () => {
      const ok = await this.openVaultModal(this.vaultStatus.initialized ? "unlock" : "init");
      if (ok) {
        await this.refreshVaultAndSites();
        this.renderSiteSidebar();
      }
    };
    document.getElementById("btn-sftp-save-site")!.onclick = () => void this.handleSaveSite();
    this.btnDeleteSite.onclick = () => void this.handleDeleteSite();
    this.btnConnectGo.onclick = () => void this.handleConnectFromModal();
    this.inPass.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void this.handleConnectFromModal();
      }
    });

    // Vault modal
    document.getElementById("btn-sftp-vault-close")!.onclick = () => this.finishVaultModal(false);
    document.getElementById("btn-sftp-vault-cancel")!.onclick = () => this.finishVaultModal(false);
    document.getElementById("btn-sftp-vault-confirm")!.onclick = () => void this.submitVaultModal();
    this.vaultModal.onclick = (e) => {
      if (e.target === this.vaultModal) this.finishVaultModal(false);
    };
    const onVaultEnter = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void this.submitVaultModal();
      }
    };
    this.vaultPass.addEventListener("keydown", onVaultEnter);
    this.vaultPass2.addEventListener("keydown", onVaultEnter);

    // Host key TOFU modal
    document.getElementById("btn-sftp-hostkey-close")!.onclick = () => this.finishHostKeyModal(null);
    document.getElementById("btn-sftp-hostkey-reject")!.onclick = () => this.finishHostKeyModal(null);
    this.btnHostKeyTrust.onclick = () => {
      const fp = this.btnHostKeyTrust.dataset.fp || null;
      this.finishHostKeyModal(fp);
    };

    // Chmod modal
    document.getElementById("btn-sftp-chmod-close")!.onclick = () =>
      this.chmodModal.classList.add("hidden");
    document.getElementById("btn-sftp-chmod-cancel")!.onclick = () =>
      this.chmodModal.classList.add("hidden");
    this.chmodModal.onclick = (e) => {
      if (e.target === this.chmodModal) this.chmodModal.classList.add("hidden");
    };
    for (const box of this.chmodBoxes) {
      box.onchange = () => this.syncChmodFromBoxes();
    }
    this.chmodOctalInput.oninput = () => this.syncChmodFromOctal();
    document.getElementById("btn-sftp-chmod-apply")!.onclick = () => void this.applyChmod();

    // Transfer conflict modal
    document.getElementById("btn-sftp-conflict-skip")!.onclick = () =>
      void this.resolveCurrentConflict("skip");
    document.getElementById("btn-sftp-conflict-rename")!.onclick = () =>
      void this.resolveCurrentConflict("rename");
    document.getElementById("btn-sftp-conflict-overwrite")!.onclick = () =>
      void this.resolveCurrentConflict("overwrite");

    // Input / Confirm modal
    document.getElementById("btn-sftp-input-close")!.onclick = () => this.finishInputModal(null);
    document.getElementById("btn-sftp-input-cancel")!.onclick = () => this.finishInputModal(null);
    this.btnInputOk.onclick = () =>
      this.finishInputModal(this.inputModalConfirmOnly ? "OK" : this.inputField.value.trim());
    this.inputField.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.finishInputModal(this.inputField.value.trim());
      }
    });
    this.inputModal.onclick = (e) => {
      if (e.target === this.inputModal) this.finishInputModal(null);
    };

    // Settings panel SFTP security buttons
    this.btnSetVaultUnlock.onclick = async () => {
      const ok = await this.openVaultModal(this.vaultStatus.initialized ? "unlock" : "init");
      if (ok) {
        await this.refreshSettingsSection();
      }
    };
    this.btnSetVaultLock.onclick = async () => {
      await sftpApi.vaultLock();
      this.sites = [];
      await this.refreshSettingsSection();
      showToast("已锁定 SFTP 站点密码库", "info", 2000);
    };
    this.btnSetVaultChpwd.onclick = async () => {
      const ok = await this.openVaultModal("change");
      if (ok) {
        await this.refreshSettingsSection();
      }
    };
    this.btnSetVaultReset.onclick = async () => {
      const ok = await this.confirmAction(
        "重置站点密码库",
        "重置将永久清空 data/sftp-vault.json 中已保存的全部 SFTP 站点和密码，是否继续？",
        "确认重置"
      );
      if (!ok) return;
      try {
        await sftpApi.vaultReset();
        this.sites = [];
        await this.refreshSettingsSection();
        showToast("已重置 SFTP 站点密码库", "warn", 2600);
      } catch (e) {
        showToast(`重置失败：${formatError(e)}`, "error");
      }
    };
    document.getElementById("btn-set-sftp-clear-hosts")!.onclick = async () => {
      const ok = await this.confirmAction(
        "清空已信任主机指纹",
        "清空后，下次连接服务器时需要重新确认 SSH 主机指纹，确定继续？",
        "清空"
      );
      if (!ok) return;
      try {
        await sftpApi.clearKnownHosts();
        await this.renderKnownHostsSettings();
        showToast("已清空已知 SSH 主机指纹", "info", 2000);
      } catch (e) {
        showToast(`清空失败：${formatError(e)}`, "error");
      }
    };
  }

  private bindDividerResize(): void {
    let dragging = false;
    this.divider.addEventListener("mousedown", (e) => {
      e.preventDefault();
      dragging = true;
      document.body.style.cursor = "col-resize";
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const rect = this.splitWrap.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = Math.max(22, Math.min(78, ((e.clientX - rect.left) / rect.width) * 100));
      this.localCol.style.flex = `0 0 ${pct}%`;
      this.remoteCol.style.flex = "1 1 0%";
    });
    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      document.body.style.cursor = "";
    });
  }

  private bindDragDrop(col: HTMLElement, targetPane: "local" | "remote"): void {
    col.addEventListener("dragover", (e) => {
      if (!this.dragPayload || this.dragPayload.pane === targetPane) return;
      if (targetPane === "remote" && !this.activeState?.connected) return;
      e.preventDefault();
      col.classList.add("sftp-drop-target");
    });
    col.addEventListener("dragleave", (e) => {
      if (!col.contains(e.relatedTarget as Node | null)) {
        col.classList.remove("sftp-drop-target");
      }
    });
    col.addEventListener("drop", (e) => {
      col.classList.remove("sftp-drop-target");
      const payload = this.dragPayload;
      this.dragPayload = null;
      if (!payload || payload.pane === targetPane || !this.activeState) return;
      e.preventDefault();
      if (payload.pane === "local" && targetPane === "remote") {
        void this.startUpload(payload.paths);
      } else if (payload.pane === "remote" && targetPane === "local") {
        void this.startDownload(payload.paths);
      }
    });
  }

  // ---------- Header, Local & Remote Rendering ----------

  private renderHeader(): void {
    const st = this.activeState;
    if (!st) return;
    this.connDot.className = `sftp-status-dot ${
      st.connecting ? "connecting" : st.connected ? "connected" : "disconnected"
    }`;
    if (st.connecting) {
      this.connLabel.textContent = `正在连接 ${st.username}@${st.host}:${st.port}...`;
    } else if (st.connected) {
      this.connLabel.textContent = `${st.siteLabel} (${st.username}@${st.host}:${st.port})`;
    } else if (st.host) {
      this.connLabel.textContent = `已断开 · ${st.siteLabel} (${st.host}:${st.port})`;
    } else {
      this.connLabel.textContent = "未连接服务器";
    }
    this.btnDisconnect.classList.toggle("hidden", !st.connected);
    this.btnReconnect.classList.toggle("hidden", st.connected || !st.host || st.connecting);
    this.btnUpload.disabled = !st.connected;
    this.btnDownload.disabled = !st.connected;
    this.cb.onStatusChanged();
  }

  private async loadLocalRoots(): Promise<void> {
    try {
      this.localRoots = await sftpApi.localRoots();
      this.localRootsSel.innerHTML = "";
      for (const r of this.localRoots) {
        const opt = document.createElement("option");
        opt.value = r.path;
        opt.textContent = r.label;
        this.localRootsSel.appendChild(opt);
      }
    } catch {
      this.localRoots = [];
    }
  }

  private async loadLocalDir(st: SftpTabState, path: string, preserveSelection = false): Promise<void> {
    try {
      const listing = await sftpApi.localListDir(path, st.showHidden);
      st.localDir = listing.cwd;
      st.localParent = listing.parent;
      st.localEntries = listing.entries;
      if (!preserveSelection) {
        st.localSelected.clear();
        st.localAnchor = null;
      }
      if (this.activeState?.sessionId === st.sessionId) {
        this.renderLocalPane();
      }
    } catch (e) {
      showToast(`读取本地目录失败：${formatError(e)}`, "error");
    }
  }

  private async loadRemoteDir(st: SftpTabState, path: string, preserveSelection = false): Promise<void> {
    if (!st.connected) return;
    try {
      const listing = await sftpApi.listDir(st.sessionId, path, st.showHidden);
      st.remoteDir = listing.cwd;
      st.remoteParent = listing.parent;
      st.remoteEntries = listing.entries;
      if (!preserveSelection) {
        st.remoteSelected.clear();
        st.remoteAnchor = null;
      }
      if (this.activeState?.sessionId === st.sessionId) {
        this.renderRemotePane();
      }
    } catch (e) {
      showToast(`读取远程目录失败：${formatError(e)}`, "error");
    }
  }

  private renderLocalPane(): void {
    const st = this.activeState;
    if (!st) return;
    this.localPathInput.value = st.localDir;
    const rows = filterAndSortEntries(
      st.localEntries,
      st.localFilter,
      st.localSortField,
      st.localSortDir
    );
    this.localListEl.innerHTML = "";

    if (st.localParent) {
      const upRow = document.createElement("div");
      upRow.className = "sftp-row sftp-row-up";
      upRow.innerHTML = `<span class="sftp-cell-name">📁 ..</span><span class="sftp-cell-size"></span><span class="sftp-cell-mtime">上级目录</span>`;
      upRow.ondblclick = () => void this.navigateLocalUp();
      this.localListEl.appendChild(upRow);
    }

    if (rows.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-empty-state";
      empty.textContent = st.localFilter ? "没有匹配的本地文件" : "空目录";
      this.localListEl.appendChild(empty);
    } else {
      for (const entry of rows) {
        const el = this.buildLocalRow(st, entry, rows);
        this.localListEl.appendChild(el);
      }
    }
    this.localFootEl.textContent = `共 ${rows.length} 项${st.localSelected.size > 0 ? ` · 已选 ${st.localSelected.size} 项` : ""}`;
  }

  private buildLocalRow(st: SftpTabState, entry: LocalEntry, visibleRows: LocalEntry[]): HTMLElement {
    const row = document.createElement("div");
    row.className = `sftp-row${st.localSelected.has(entry.path) ? " selected" : ""}${entry.is_hidden ? " hidden-entry" : ""}`;
    row.draggable = true;

    const icon = entry.is_dir ? "📁" : isImageFile(entry.name) ? "🖼️" : "📄";
    const nameEl = document.createElement("span");
    nameEl.className = "sftp-cell-name";
    nameEl.title = entry.path;
    nameEl.textContent = `${icon} ${entry.name}${entry.is_symlink ? " ↪" : ""}`;

    const sizeEl = document.createElement("span");
    sizeEl.className = "sftp-cell-size";
    sizeEl.textContent = entry.is_dir ? "—" : formatFileSize(entry.size_bytes);

    const timeEl = document.createElement("span");
    timeEl.className = "sftp-cell-mtime";
    timeEl.textContent = formatDateTime(entry.mtime_ms);

    row.append(nameEl, sizeEl, timeEl);

    row.onclick = (e) => {
      this.applySelection(st.localSelected, visibleRows.map((r) => r.path), entry.path, e, (a) => {
        st.localAnchor = a;
      }, st.localAnchor);
      this.renderLocalPane();
    };

    row.ondblclick = () => void this.handleLocalDoubleClick(st, entry);

    row.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!st.localSelected.has(entry.path)) {
        st.localSelected.clear();
        st.localSelected.add(entry.path);
        st.localAnchor = entry.path;
        this.renderLocalPane();
      }
      this.showLocalContextMenu(e.clientX, e.clientY, entry);
    };

    row.ondragstart = (e) => {
      if (!st.localSelected.has(entry.path)) {
        st.localSelected.clear();
        st.localSelected.add(entry.path);
        this.renderLocalPane();
      }
      this.dragPayload = { pane: "local", paths: Array.from(st.localSelected) };
      e.dataTransfer?.setData("text/plain", entry.path);
    };
    row.ondragend = () => {
      this.dragPayload = null;
      this.localCol.classList.remove("sftp-drop-target");
      this.remoteCol.classList.remove("sftp-drop-target");
    };

    return row;
  }

  private renderRemotePane(): void {
    const st = this.activeState;
    if (!st) return;
    this.remotePathInput.value = st.connected ? st.remoteDir : "";
    this.remoteListEl.innerHTML = "";

    if (!st.connected) {
      const box = document.createElement("div");
      box.className = "sftp-empty-connect";
      const msg = document.createElement("p");
      msg.textContent = st.connecting ? "正在建立 SFTP 安全连接..." : "尚未连接到远程服务器";
      box.appendChild(msg);
      if (!st.connecting) {
        const btn = document.createElement("button");
        btn.className = "tool-btn primary";
        btn.type = "button";
        btn.textContent = "打开站点管理器 / 快速连接";
        btn.onclick = () => void this.openConnectModal();
        box.appendChild(btn);
      }
      this.remoteListEl.appendChild(box);
      this.remoteFootEl.textContent = st.connecting ? "连接中..." : "未连接";
      return;
    }

    const rows = filterAndSortEntries(
      st.remoteEntries,
      st.remoteFilter,
      st.remoteSortField,
      st.remoteSortDir
    );

    if (st.remoteParent) {
      const upRow = document.createElement("div");
      upRow.className = "sftp-row sftp-row-remote sftp-row-up";
      upRow.innerHTML = `<span class="sftp-cell-name">📁 ..</span><span class="sftp-cell-size"></span><span class="sftp-cell-mtime">上级目录</span><span class="sftp-cell-perm"></span>`;
      upRow.ondblclick = () => void this.navigateRemoteUp();
      this.remoteListEl.appendChild(upRow);
    }

    if (rows.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-empty-state";
      empty.textContent = st.remoteFilter ? "没有匹配的远程文件" : "空目录";
      this.remoteListEl.appendChild(empty);
    } else {
      for (const entry of rows) {
        this.remoteListEl.appendChild(this.buildRemoteRow(st, entry, rows));
      }
    }
    this.remoteFootEl.textContent = `共 ${rows.length} 项${st.remoteSelected.size > 0 ? ` · 已选 ${st.remoteSelected.size} 项` : ""}`;
  }

  private buildRemoteRow(st: SftpTabState, entry: RemoteEntry, visibleRows: RemoteEntry[]): HTMLElement {
    const row = document.createElement("div");
    row.className = `sftp-row sftp-row-remote${st.remoteSelected.has(entry.path) ? " selected" : ""}${entry.is_hidden ? " hidden-entry" : ""}`;
    row.draggable = true;

    const icon = entry.is_dir ? "📁" : isImageFile(entry.name) ? "🖼️" : "📄";
    const nameEl = document.createElement("span");
    nameEl.className = "sftp-cell-name";
    nameEl.title = `${entry.path}${entry.owner ? ` (${entry.owner})` : ""}`;
    nameEl.textContent = `${icon} ${entry.name}${entry.is_symlink ? " ↪" : ""}`;

    const sizeEl = document.createElement("span");
    sizeEl.className = "sftp-cell-size";
    sizeEl.textContent = entry.is_dir ? "—" : formatFileSize(entry.size_bytes);

    const timeEl = document.createElement("span");
    timeEl.className = "sftp-cell-mtime";
    timeEl.textContent = formatDateTime(entry.mtime_ms);

    const permEl = document.createElement("span");
    permEl.className = "sftp-cell-perm";
    permEl.title = `${entry.perm_string} (${formatOctalMode(entry.permissions)})`;
    permEl.textContent = `${formatOctalMode(entry.permissions)} ${entry.perm_string}`;

    row.append(nameEl, sizeEl, timeEl, permEl);

    row.onclick = (e) => {
      this.applySelection(st.remoteSelected, visibleRows.map((r) => r.path), entry.path, e, (a) => {
        st.remoteAnchor = a;
      }, st.remoteAnchor);
      this.renderRemotePane();
    };

    row.ondblclick = () => void this.handleRemoteDoubleClick(st, entry);

    row.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!st.remoteSelected.has(entry.path)) {
        st.remoteSelected.clear();
        st.remoteSelected.add(entry.path);
        st.remoteAnchor = entry.path;
        this.renderRemotePane();
      }
      this.showRemoteContextMenu(e.clientX, e.clientY, entry);
    };

    row.ondragstart = (e) => {
      if (!st.remoteSelected.has(entry.path)) {
        st.remoteSelected.clear();
        st.remoteSelected.add(entry.path);
        this.renderRemotePane();
      }
      this.dragPayload = { pane: "remote", paths: Array.from(st.remoteSelected) };
      e.dataTransfer?.setData("text/plain", entry.path);
    };
    row.ondragend = () => {
      this.dragPayload = null;
      this.localCol.classList.remove("sftp-drop-target");
      this.remoteCol.classList.remove("sftp-drop-target");
    };

    return row;
  }

  private applySelection(
    selected: Set<string>,
    orderedPaths: string[],
    clickedPath: string,
    e: MouseEvent,
    setAnchor: (p: string) => void,
    currentAnchor: string | null
  ): void {
    if (e.shiftKey && currentAnchor) {
      const a = orderedPaths.indexOf(currentAnchor);
      const b = orderedPaths.indexOf(clickedPath);
      if (a !== -1 && b !== -1) {
        const [start, end] = a < b ? [a, b] : [b, a];
        if (!e.ctrlKey && !e.metaKey) selected.clear();
        for (let i = start; i <= end; i++) selected.add(orderedPaths[i]);
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      if (selected.has(clickedPath)) {
        selected.delete(clickedPath);
      } else {
        selected.add(clickedPath);
        setAnchor(clickedPath);
      }
      return;
    }
    selected.clear();
    selected.add(clickedPath);
    setAnchor(clickedPath);
  }

  // ---------- Navigation & Sync Browsing ----------

  private async handleLocalDoubleClick(st: SftpTabState, entry: LocalEntry): Promise<void> {
    if (entry.is_dir) {
      await this.loadLocalDir(st, entry.path);
      if (st.syncBrowsing && st.connected) {
        await this.trySyncRemoteSubdir(st, entry.name);
      }
      return;
    }
    if (this.cb.getDoubleClickAction() === "transfer") {
      if (!st.connected) {
        showToast("请先连接远程服务器后再上传", "warn");
        return;
      }
      await this.startUpload([entry.path]);
    } else {
      await this.cb.onOpenLocalFile(entry.path);
    }
  }

  private async handleRemoteDoubleClick(st: SftpTabState, entry: RemoteEntry): Promise<void> {
    if (entry.is_dir) {
      await this.loadRemoteDir(st, entry.path);
      if (st.syncBrowsing && st.localDir) {
        await this.trySyncLocalSubdir(st, entry.name);
      }
      return;
    }
    if (this.cb.getDoubleClickAction() === "transfer") {
      await this.startDownload([entry.path]);
      return;
    }
    if (isLikelyBinaryFile(entry.name)) {
      const ok = await this.confirmAction(
        "下载二进制文件",
        `“${entry.name}”不是常见的文本或图片文件，是否直接下载到当前本地目录？`,
        "下载到本地"
      );
      if (ok) {
        await this.startDownload([entry.path]);
      }
      return;
    }
    await this.cb.onOpenRemoteFile(st.sessionId, st.siteLabel, entry.path, entry.name);
  }

  private async navigateLocalUp(): Promise<void> {
    const st = this.activeState;
    if (!st || !st.localParent) return;
    await this.loadLocalDir(st, st.localParent);
    if (st.syncBrowsing && st.connected && st.remoteParent) {
      await this.loadRemoteDir(st, st.remoteParent);
    }
  }

  private async navigateRemoteUp(): Promise<void> {
    const st = this.activeState;
    if (!st || !st.connected || !st.remoteParent) return;
    await this.loadRemoteDir(st, st.remoteParent);
    if (st.syncBrowsing && st.localParent) {
      await this.loadLocalDir(st, st.localParent);
    }
  }

  private async trySyncRemoteSubdir(st: SftpTabState, dirName: string): Promise<void> {
    const target = joinRemotePath(st.remoteDir, dirName);
    try {
      const meta = await sftpApi.stat(st.sessionId, target);
      if (meta.exists && meta.is_dir) {
        await this.loadRemoteDir(st, target);
      } else {
        showToast(`同步浏览：远端不存在同名目录 “${dirName}”`, "warn", 2200);
      }
    } catch {
      showToast(`同步浏览：无法访问远端目录 “${dirName}”`, "warn", 2200);
    }
  }

  private async trySyncLocalSubdir(st: SftpTabState, dirName: string): Promise<void> {
    const target = joinLocalPath(st.localDir, dirName);
    try {
      await this.loadLocalDir(st, target);
    } catch {
      showToast(`同步浏览：本地不存在同名目录 “${dirName}”`, "warn", 2200);
    }
  }

  // ---------- Context Menus & CRUD ----------

  private hideContextMenu(): void {
    this.ctxMenu.classList.add("hidden");
  }

  private openContextMenu(x: number, y: number, items: Array<{ label: string; danger?: boolean; sep?: boolean; onClick?: () => void }>): void {
    this.ctxMenu.innerHTML = "";
    for (const item of items) {
      if (item.sep) {
        const sep = document.createElement("div");
        sep.className = "dropdown-sep";
        this.ctxMenu.appendChild(sep);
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
        this.hideContextMenu();
        item.onClick?.();
      };
      this.ctxMenu.appendChild(btn);
    }
    this.ctxMenu.classList.remove("hidden");
    const mw = this.ctxMenu.offsetWidth || 180;
    const mh = this.ctxMenu.offsetHeight || 220;
    this.ctxMenu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - mw - 6))}px`;
    this.ctxMenu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - mh - 6))}px`;
  }

  private showLocalContextMenu(x: number, y: number, entry: LocalEntry | null): void {
    const st = this.activeState;
    if (!st) return;
    const items: Array<{ label: string; danger?: boolean; sep?: boolean; onClick?: () => void }> = [];
    if (entry && !entry.is_dir) {
      items.push({ label: "用 Stxt 打开", onClick: () => void this.cb.onOpenLocalFile(entry.path) });
    }
    if (entry && st.connected) {
      items.push({ label: `上传到远程 (${st.localSelected.size} 项)`, onClick: () => void this.uploadSelected() });
    }
    if (items.length > 0) items.push({ label: "", sep: true });
    items.push({ label: "新建本地文件...", onClick: () => void this.promptLocalCreateFile() });
    items.push({ label: "新建本地文件夹...", onClick: () => void this.promptLocalCreateDir() });
    if (entry) {
      items.push({ label: "重命名...", onClick: () => void this.promptLocalRename() });
      items.push({
        label: "在系统文件管理器中显示",
        onClick: () => void sftpApi.localReveal(entry.path).catch((e) => showToast(formatError(e), "error")),
      });
      items.push({ label: "", sep: true });
      items.push({ label: `删除 (${st.localSelected.size} 项)`, danger: true, onClick: () => void this.confirmLocalDelete() });
    }
    items.push({ label: "", sep: true });
    items.push({ label: "刷新目录", onClick: () => void this.loadLocalDir(st, st.localDir) });
    this.openContextMenu(x, y, items);
  }

  private showRemoteContextMenu(x: number, y: number, entry: RemoteEntry | null): void {
    const st = this.activeState;
    if (!st || !st.connected) return;
    const items: Array<{ label: string; danger?: boolean; sep?: boolean; onClick?: () => void }> = [];
    if (entry && !entry.is_dir) {
      items.push({
        label: "用 Stxt 打开 / 编辑",
        onClick: () => void this.cb.onOpenRemoteFile(st.sessionId, st.siteLabel, entry.path, entry.name),
      });
    }
    if (entry) {
      items.push({ label: `下载到本地 (${st.remoteSelected.size} 项)`, onClick: () => void this.downloadSelected() });
      items.push({ label: "", sep: true });
    }
    items.push({ label: "新建远程文件...", onClick: () => void this.promptRemoteCreateFile() });
    items.push({ label: "新建远程文件夹...", onClick: () => void this.promptRemoteCreateDir() });
    if (entry) {
      items.push({ label: "重命名...", onClick: () => void this.promptRemoteRename() });
      items.push({ label: "修改权限 (chmod)...", onClick: () => this.openChmodModal(st, entry) });
      items.push({
        label: "复制远程路径",
        onClick: () => {
          void navigator.clipboard.writeText(entry.path).then(() => {
            showToast(`已复制路径：${entry.path}`, "info", 1800);
          });
        },
      });
      items.push({ label: "", sep: true });
      items.push({ label: `删除 (${st.remoteSelected.size} 项)`, danger: true, onClick: () => void this.confirmRemoteDelete() });
    }
    items.push({ label: "", sep: true });
    items.push({ label: "刷新远程目录", onClick: () => void this.loadRemoteDir(st, st.remoteDir) });
    this.openContextMenu(x, y, items);
  }

  private async promptLocalCreateDir(): Promise<void> {
    const st = this.activeState;
    if (!st || !st.localDir) return;
    const name = await this.promptInput("新建本地文件夹", "文件夹名称", "");
    if (!name) return;
    try {
      await sftpApi.localCreateDir(joinLocalPath(st.localDir, name));
      await this.loadLocalDir(st, st.localDir);
    } catch (e) {
      showToast(`新建失败：${formatError(e)}`, "error");
    }
  }

  private async promptLocalCreateFile(): Promise<void> {
    const st = this.activeState;
    if (!st || !st.localDir) return;
    const name = await this.promptInput("新建本地文件", "文件名（如 notes.txt）", "");
    if (!name) return;
    try {
      await sftpApi.localCreateFile(joinLocalPath(st.localDir, name));
      await this.loadLocalDir(st, st.localDir);
    } catch (e) {
      showToast(`新建失败：${formatError(e)}`, "error");
    }
  }

  private async promptLocalRename(): Promise<void> {
    const st = this.activeState;
    if (!st || st.localSelected.size !== 1) return;
    const targetPath = Array.from(st.localSelected)[0];
    const entry = st.localEntries.find((e) => e.path === targetPath);
    if (!entry) return;
    const nextName = await this.promptInput("重命名本地项目", "新名称", entry.name);
    if (!nextName || nextName === entry.name) return;
    try {
      await sftpApi.localRename(entry.path, joinLocalPath(st.localDir, nextName));
      await this.loadLocalDir(st, st.localDir);
    } catch (e) {
      showToast(`重命名失败：${formatError(e)}`, "error");
    }
  }

  private async confirmLocalDelete(): Promise<void> {
    const st = this.activeState;
    if (!st || st.localSelected.size === 0) return;
    const targets = Array.from(st.localSelected);
    const hasDir = targets.some((p) => st.localEntries.find((e) => e.path === p)?.is_dir);
    const ok = await this.confirmAction(
      "确认删除本地项目",
      `确定永久删除选中的 ${targets.length} 个本地项目${hasDir ? "（包含文件夹及其全部子文件）" : ""}？此操作不可撤销。`,
      "确认删除"
    );
    if (!ok) return;
    try {
      await sftpApi.localDelete(targets);
      await this.loadLocalDir(st, st.localDir);
    } catch (e) {
      showToast(`删除失败：${formatError(e)}`, "error");
    }
  }

  private async promptRemoteCreateDir(): Promise<void> {
    const st = this.activeState;
    if (!st || !st.connected) return;
    const name = await this.promptInput("新建远程文件夹", "文件夹名称", "");
    if (!name) return;
    try {
      await sftpApi.createDir(st.sessionId, joinRemotePath(st.remoteDir, name));
      await this.loadRemoteDir(st, st.remoteDir);
    } catch (e) {
      showToast(`新建远程文件夹失败：${formatError(e)}`, "error");
    }
  }

  private async promptRemoteCreateFile(): Promise<void> {
    const st = this.activeState;
    if (!st || !st.connected) return;
    const name = await this.promptInput("新建远程文件", "文件名（如 config.yml）", "");
    if (!name) return;
    try {
      await sftpApi.createFile(st.sessionId, joinRemotePath(st.remoteDir, name));
      await this.loadRemoteDir(st, st.remoteDir);
    } catch (e) {
      showToast(`新建远程文件失败：${formatError(e)}`, "error");
    }
  }

  private async promptRemoteRename(): Promise<void> {
    const st = this.activeState;
    if (!st || !st.connected || st.remoteSelected.size !== 1) return;
    const targetPath = Array.from(st.remoteSelected)[0];
    const entry = st.remoteEntries.find((e) => e.path === targetPath);
    if (!entry) return;
    const nextName = await this.promptInput("重命名远程项目", "新名称", entry.name);
    if (!nextName || nextName === entry.name) return;
    try {
      await sftpApi.rename(st.sessionId, entry.path, joinRemotePath(st.remoteDir, nextName));
      await this.loadRemoteDir(st, st.remoteDir);
    } catch (e) {
      showToast(`重命名失败：${formatError(e)}`, "error");
    }
  }

  private async confirmRemoteDelete(): Promise<void> {
    const st = this.activeState;
    if (!st || !st.connected || st.remoteSelected.size === 0) return;
    const targets = Array.from(st.remoteSelected);
    const hasDir = targets.some((p) => st.remoteEntries.find((e) => e.path === p)?.is_dir);
    const ok = await this.confirmAction(
      "确认删除远程项目",
      `确定永久删除服务器上的 ${targets.length} 个项目${hasDir ? "（包含目录，将递归删除其全部内容）" : ""}？此操作不可撤销！`,
      "确认删除"
    );
    if (!ok) return;
    try {
      await sftpApi.deletePaths(st.sessionId, targets);
      await this.loadRemoteDir(st, st.remoteDir);
      showToast(`已删除 ${targets.length} 个远程项目`, "info", 2000);
    } catch (e) {
      showToast(`删除失败：${formatError(e)}`, "error");
    }
  }

  // ---------- Upload / Download & Queue ----------

  private async uploadSelected(): Promise<void> {
    const st = this.activeState;
    if (!st || !st.connected) {
      showToast("请先连接远程服务器", "warn");
      return;
    }
    const paths = Array.from(st.localSelected);
    if (paths.length === 0) {
      showToast("请先在左侧选择要上传的文件或文件夹", "info");
      return;
    }
    await this.startUpload(paths);
  }

  private async downloadSelected(): Promise<void> {
    const st = this.activeState;
    if (!st || !st.connected) {
      showToast("请先连接远程服务器", "warn");
      return;
    }
    const paths = Array.from(st.remoteSelected);
    if (paths.length === 0) {
      showToast("请先在右侧选择要下载的文件或文件夹", "info");
      return;
    }
    await this.startDownload(paths);
  }

  private async startUpload(localPaths: string[]): Promise<void> {
    const st = this.activeState;
    if (!st || !st.connected || localPaths.length === 0) return;
    try {
      const tasks = await sftpApi.enqueueTransfer(st.sessionId, "upload", localPaths, st.remoteDir);
      for (const t of tasks) this.transfers.set(t.id, t);
      this.renderQueue();
      this.ensureDrawerVisible("queue");
      if (tasks.length === 0) {
        await this.loadRemoteDir(st, st.remoteDir, true);
      }
    } catch (e) {
      showToast(`发起上传失败：${formatError(e)}`, "error");
    }
  }

  private async startDownload(remotePaths: string[]): Promise<void> {
    const st = this.activeState;
    if (!st || !st.connected || !st.localDir || remotePaths.length === 0) return;
    try {
      const tasks = await sftpApi.enqueueTransfer(st.sessionId, "download", remotePaths, st.localDir);
      for (const t of tasks) this.transfers.set(t.id, t);
      this.renderQueue();
      this.ensureDrawerVisible("queue");
      if (tasks.length === 0) {
        await this.loadLocalDir(st, st.localDir, true);
      }
    } catch (e) {
      showToast(`发起下载失败：${formatError(e)}`, "error");
    }
  }

  private setDrawerTab(tab: "queue" | "logs"): void {
    this.drawerTab = tab;
    this.btnTabQueue.classList.toggle("active", tab === "queue");
    this.btnTabLogs.classList.toggle("active", tab === "logs");
    this.queueBody.classList.toggle("hidden", tab !== "queue");
    this.logsBody.classList.toggle("hidden", tab !== "logs");
  }

  private ensureDrawerVisible(tab: "queue" | "logs"): void {
    this.drawerCollapsed = false;
    this.drawer.classList.remove("collapsed");
    this.btnCollapseDrawer.textContent = "▾";
    this.setDrawerTab(tab);
  }

  private renderQueue(): void {
    const all = Array.from(this.transfers.values()).sort((a, b) => b.created_at_ms - a.created_at_ms);
    const activeCount = all.filter((t) =>
      t.status === "queued" || t.status === "running" || t.status === "paused" || t.status === "waiting_conflict"
    ).length;
    this.queueBadge.textContent = String(activeCount);
    this.queueBody.innerHTML = "";

    if (all.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-empty-state";
      empty.textContent = "暂无传输任务（可在双栏间拖拽或右键上传/下载，支持批量文件夹与断点续传）";
      this.queueBody.appendChild(empty);
      return;
    }

    for (const task of all) {
      const row = document.createElement("div");
      row.className = `sftp-tx-row status-${task.status}`;

      const dirBadge = document.createElement("span");
      dirBadge.className = `sftp-tx-dir ${task.direction}`;
      dirBadge.textContent = task.direction === "upload" ? "↑ 上传" : "↓ 下载";

      const nameWrap = document.createElement("div");
      nameWrap.className = "sftp-tx-name";
      nameWrap.textContent = task.file_name;
      nameWrap.title = `${task.local_path} ↔ ${task.remote_path}${task.error ? `\n${task.error}` : ""}`;

      const pct = task.total_bytes > 0
        ? Math.min(100, Math.round((task.transferred_bytes / task.total_bytes) * 100))
        : task.status === "completed" ? 100 : 0;

      const progWrap = document.createElement("div");
      progWrap.className = "sftp-tx-prog-wrap";
      const track = document.createElement("div");
      track.className = "sftp-tx-track";
      const fill = document.createElement("div");
      fill.className = "sftp-tx-fill";
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      progWrap.appendChild(track);

      const meta = document.createElement("span");
      meta.className = "sftp-tx-meta";
      if (task.status === "running") {
        meta.textContent = `${pct}% · ${formatSpeed(task.speed_bps)} (${formatFileSize(task.transferred_bytes)}/${formatFileSize(task.total_bytes)})`;
      } else if (task.status === "completed") {
        meta.textContent = task.error ? task.error : `已完成 · ${formatFileSize(task.total_bytes)}`;
      } else if (task.status === "paused") {
        meta.textContent = `已暂停 (${pct}%)`;
      } else if (task.status === "waiting_conflict") {
        meta.textContent = "等待冲突确认...";
      } else if (task.status === "failed") {
        meta.textContent = `失败：${task.error || "未知错误"}`;
      } else if (task.status === "cancelled") {
        meta.textContent = "已取消";
      } else {
        meta.textContent = `排队中 · ${formatFileSize(task.total_bytes)}`;
      }

      const actions = document.createElement("div");
      actions.className = "sftp-tx-actions";
      if (task.status === "running" || task.status === "queued") {
        const pauseBtn = document.createElement("button");
        pauseBtn.className = "sftp-mini-btn";
        pauseBtn.type = "button";
        pauseBtn.textContent = "暂停";
        pauseBtn.onclick = () => void sftpApi.pauseTransfer(task.id).catch((e) => showToast(formatError(e), "error"));
        actions.appendChild(pauseBtn);
      }
      if (task.status === "paused") {
        const resumeBtn = document.createElement("button");
        resumeBtn.className = "sftp-mini-btn";
        resumeBtn.type = "button";
        resumeBtn.textContent = "续传";
        resumeBtn.onclick = () => void sftpApi.resumeTransfer(task.id).catch((e) => showToast(formatError(e), "error"));
        actions.appendChild(resumeBtn);
      }
      if (task.status === "failed" || task.status === "cancelled") {
        const retryBtn = document.createElement("button");
        retryBtn.className = "sftp-mini-btn";
        retryBtn.type = "button";
        retryBtn.textContent = "重试";
        retryBtn.onclick = () => void sftpApi.retryTransfer(task.id).catch((e) => showToast(formatError(e), "error"));
        actions.appendChild(retryBtn);
      }
      if (task.status === "running" || task.status === "queued" || task.status === "paused" || task.status === "waiting_conflict") {
        const cancelBtn = document.createElement("button");
        cancelBtn.className = "sftp-mini-btn danger";
        cancelBtn.type = "button";
        cancelBtn.textContent = "取消";
        cancelBtn.onclick = () => void sftpApi.cancelTransfer(task.id).catch((e) => showToast(formatError(e), "error"));
        actions.appendChild(cancelBtn);
      }

      row.append(dirBadge, nameWrap, progWrap, meta, actions);
      this.queueBody.appendChild(row);
    }
  }

  private renderLogs(): void {
    const st = this.activeState;
    this.logsBody.innerHTML = "";
    if (!st || st.logs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-empty-state";
      empty.textContent = "暂无连接或传输日志";
      this.logsBody.appendChild(empty);
      return;
    }
    for (let i = st.logs.length - 1; i >= 0; i--) {
      const log = st.logs[i];
      const line = document.createElement("div");
      line.className = `sftp-log-line level-${log.level}`;
      const time = new Date(log.ts_ms).toLocaleTimeString();
      line.textContent = `[${time}] ${log.message}`;
      this.logsBody.appendChild(line);
    }
  }

  // ---------- Transfer Conflict Modal ----------

  private showNextConflictModal(): void {
    const next = this.conflictQueue.shift();
    if (!next) {
      this.activeConflict = null;
      this.conflictModal.classList.add("hidden");
      return;
    }
    this.activeConflict = next;
    this.conflictApplyAll.checked = false;
    const actionLabel = next.direction === "upload" ? "上传到远端" : "下载到本地";
    this.conflictDesc.textContent = `${actionLabel}时，目标目录已存在同名文件 “${next.file_name}”，请选择处理方式：`;
    this.conflictCompare.textContent =
      `源文件：${formatFileSize(next.source_size)}  ·  修改时间：${formatDateTime(next.source_mtime_ms)}\n` +
      `已存在：${formatFileSize(next.target_size)}  ·  修改时间：${formatDateTime(next.target_mtime_ms)}`;
    this.conflictModal.classList.remove("hidden");
  }

  private async resolveCurrentConflict(action: ConflictAction): Promise<void> {
    const cur = this.activeConflict;
    if (!cur) return;
    const applyAll = this.conflictApplyAll.checked;
    this.conflictModal.classList.add("hidden");
    this.activeConflict = null;
    try {
      await sftpApi.resolveConflict(cur.task_id, action, applyAll);
    } catch (e) {
      showToast(`冲突处理失败：${formatError(e)}`, "error");
    }
    this.showNextConflictModal();
  }

  // ---------- Site Manager, Vault & Connection Flow ----------

  private async refreshVaultAndSites(): Promise<void> {
    try {
      this.vaultStatus = await sftpApi.vaultStatus();
      if (this.vaultStatus.unlocked) {
        this.sites = await sftpApi.listSites();
      } else {
        this.sites = [];
      }
    } catch {
      this.vaultStatus = { initialized: false, unlocked: false, site_count: 0 };
      this.sites = [];
    }
  }

  private renderSiteSidebar(): void {
    this.siteListEl.innerHTML = "";
    if (!this.vaultStatus.initialized) {
      this.vaultBannerEl.classList.remove("hidden");
      this.vaultBannerTextEl.textContent = "未设置主密码（右侧可直接快速连接）";
      this.btnBannerUnlock.textContent = "创建站点加密库";
      return;
    }
    if (!this.vaultStatus.unlocked) {
      this.vaultBannerEl.classList.remove("hidden");
      this.vaultBannerTextEl.textContent = "站点密码库已加密锁定";
      this.btnBannerUnlock.textContent = "解锁查看站点";
      return;
    }
    this.vaultBannerEl.classList.add("hidden");

    if (this.sites.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sftp-muted-note";
      empty.textContent = "尚未保存站点，填写右侧信息后点击「保存到站点库」";
      this.siteListEl.appendChild(empty);
      return;
    }

    for (const s of this.sites) {
      const item = document.createElement("button");
      item.className = `sftp-site-item${this.editingSiteId === s.id ? " active" : ""}`;
      item.type = "button";
      const title = document.createElement("div");
      title.className = "sftp-site-item-name";
      title.textContent = s.name;
      const sub = document.createElement("div");
      sub.className = "sftp-site-item-sub";
      sub.textContent = `${s.username}@${s.host}:${s.port}`;
      item.append(title, sub);
      item.onclick = () => this.selectSiteIntoForm(s);
      item.ondblclick = () => {
        this.selectSiteIntoForm(s);
        void this.handleConnectFromModal();
      };
      this.siteListEl.appendChild(item);
    }
  }

  private selectSiteIntoForm(site: SiteSummary): void {
    this.editingSiteId = site.id;
    this.formModeTitle.textContent = `已选站点：${site.name}`;
    this.inName.value = site.name;
    this.inHost.value = site.host;
    this.inPort.value = String(site.port);
    this.inUser.value = site.username;
    this.inPass.value = "";
    this.inPass.placeholder = site.has_password ? "已加密保存（留空沿用原密码）" : "未保存密码，连接时输入";
    this.inPassLabel.textContent = site.has_password ? "密码（已加密保存）" : "密码";
    this.inLocalDir.value = site.default_local_dir;
    this.inRemoteDir.value = site.default_remote_dir;
    this.btnDeleteSite.classList.remove("hidden");
    this.connectErrorEl.classList.add("hidden");
    this.renderSiteSidebar();
  }

  private resetSiteForm(quickMode: boolean): void {
    this.editingSiteId = null;
    this.formModeTitle.textContent = quickMode ? "快速连接（无需主密码）" : "新建 SFTP 站点";
    this.inName.value = "";
    this.inHost.value = "";
    this.inPort.value = "22";
    this.inUser.value = "";
    this.inPass.value = "";
    this.inPass.placeholder = "输入登录密码";
    this.inPassLabel.textContent = "密码";
    this.inLocalDir.value = "";
    this.inRemoteDir.value = "";
    this.btnDeleteSite.classList.add("hidden");
    this.connectErrorEl.classList.add("hidden");
    this.renderSiteSidebar();
    this.inHost.focus();
  }

  private async ensureVaultUnlockedForSave(): Promise<boolean> {
    await this.refreshVaultAndSites();
    if (this.vaultStatus.unlocked) return true;
    const mode = this.vaultStatus.initialized ? "unlock" : "init";
    const ok = await this.openVaultModal(mode);
    if (ok) {
      await this.refreshVaultAndSites();
      this.renderSiteSidebar();
    }
    return ok;
  }

  private async handleSaveSite(): Promise<void> {
    this.connectErrorEl.classList.add("hidden");
    const host = this.inHost.value.trim();
    const username = this.inUser.value.trim();
    const port = Number(this.inPort.value) || 22;
    if (!host || !username) {
      this.showConnectError("请先填写主机地址和用户名");
      return;
    }
    const unlocked = await this.ensureVaultUnlockedForSave();
    if (!unlocked) return;

    const rawPass = this.inPass.value;
    const passwordPayload = this.editingSiteId
      ? rawPass.length > 0 ? rawPass : null
      : rawPass;

    try {
      const saved = await sftpApi.saveSite({
        id: this.editingSiteId,
        name: this.inName.value.trim() || `${username}@${host}`,
        host,
        port,
        username,
        password: passwordPayload,
        default_local_dir: this.inLocalDir.value.trim(),
        default_remote_dir: this.inRemoteDir.value.trim(),
      });
      await this.refreshVaultAndSites();
      this.selectSiteIntoForm(saved);
      showToast(`已加密保存站点：${saved.name}`, "success", 2200);
    } catch (e) {
      this.showConnectError(formatError(e));
    }
  }

  private async handleDeleteSite(): Promise<void> {
    if (!this.editingSiteId) return;
    const ok = await this.confirmAction("删除站点", "确定从站点密码库中删除该服务器配置？", "删除");
    if (!ok) return;
    try {
      await sftpApi.deleteSite(this.editingSiteId);
      await this.refreshVaultAndSites();
      this.resetSiteForm(false);
      showToast("已删除站点", "info", 1800);
    } catch (e) {
      this.showConnectError(formatError(e));
    }
  }

  private async handleConnectFromModal(): Promise<void> {
    const st = this.activeState;
    if (!st) return;
    this.connectErrorEl.classList.add("hidden");

    const host = this.inHost.value.trim();
    const port = Number(this.inPort.value) || 22;
    const username = this.inUser.value.trim();
    const password = this.inPass.value;
    const siteId = this.editingSiteId;
    const siteLabel = this.inName.value.trim() || `${username}@${host}`;
    const defaultLocal = this.inLocalDir.value.trim();
    const defaultRemote = this.inRemoteDir.value.trim();

    if (!host || !username) {
      this.showConnectError("请填写主机地址与用户名");
      return;
    }
    const existingSite = siteId ? this.sites.find((s) => s.id === siteId) : null;
    if (!password && !(existingSite && existingSite.has_password)) {
      this.showConnectError("请输入登录密码");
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
    this.pendingConnectParams = params;
    await this.executeConnect(st, params, siteLabel, defaultLocal, defaultRemote);
  }

  private async reconnectActive(): Promise<void> {
    const st = this.activeState;
    if (!st) return;
    if (st.siteId && this.vaultStatus.unlocked) {
      const params: ConnectParams = {
        session_id: st.sessionId,
        site_id: st.siteId,
        host: st.host,
        port: st.port,
        username: st.username,
        password: null,
        trust_host_key: null,
      };
      await this.executeConnect(st, params, st.siteLabel, "", st.remoteDir);
      return;
    }
    await this.openConnectModal();
  }

  private async disconnectActive(): Promise<void> {
    const st = this.activeState;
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
    this.renderHeader();
    this.renderRemotePane();
    this.cb.onTabMetaChanged(st);
  }

  private async executeConnect(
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
    this.btnConnectGo.disabled = true;
    this.btnConnectGo.textContent = "连接中...";
    this.renderHeader();
    this.renderRemotePane();

    try {
      let currentParams = { ...params };
      while (true) {
        const res = await sftpApi.connect(currentParams);
        if (res.outcome === "host_key_challenge") {
          const trustedFp = await this.openHostKeyModal(res.challenge);
          if (!trustedFp) {
            st.connecting = false;
            this.renderHeader();
            this.renderRemotePane();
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
        this.connectModal.classList.add("hidden");
        this.renderHeader();
        this.cb.onTabMetaChanged(st);
        if (defaultLocal) {
          await this.loadLocalDir(st, defaultLocal);
        }
        await this.loadRemoteDir(st, st.remoteDir);
        showToast(`已连接到 ${siteLabel}`, "success", 2200);
        return;
      }
    } catch (e) {
      st.connecting = false;
      st.connected = false;
      const msg = formatError(e);
      if (!this.connectModal.classList.contains("hidden")) {
        this.showConnectError(msg);
      } else {
        showToast(`连接失败：${msg}`, "error");
      }
      this.renderHeader();
      this.renderRemotePane();
    } finally {
      this.btnConnectGo.disabled = false;
      this.btnConnectGo.textContent = "立即连接";
      this.pendingConnectParams = null;
    }
  }

  private showConnectError(msg: string): void {
    this.connectErrorEl.textContent = msg;
    this.connectErrorEl.classList.remove("hidden");
  }

  // ---------- Vault Master Password Modal ----------

  private openVaultModal(mode: "init" | "unlock" | "change"): Promise<boolean> {
    this.vaultModalMode = mode;
    this.vaultOldPass.value = "";
    this.vaultPass.value = "";
    this.vaultPass2.value = "";
    this.vaultErrorEl.classList.add("hidden");

    if (mode === "init") {
      this.vaultModalTitle.textContent = "创建便携主密码";
      this.vaultModalDesc.textContent =
        "主密码将用于加密 data/sftp-vault.json 中的所有 SFTP 站点和密码，拷贝便携目录到其他电脑后输入同一主密码即可解锁。";
      this.vaultOldPass.classList.add("hidden");
      this.vaultPass.placeholder = "设置主密码（至少 4 位）...";
      this.vaultPass2.classList.remove("hidden");
    } else if (mode === "unlock") {
      this.vaultModalTitle.textContent = "解锁 SFTP 站点密码库";
      this.vaultModalDesc.textContent = "请输入主密码以解密便携目录中的站点配置。";
      this.vaultOldPass.classList.add("hidden");
      this.vaultPass.placeholder = "输入主密码...";
      this.vaultPass2.classList.add("hidden");
    } else {
      this.vaultModalTitle.textContent = "修改 SFTP 主密码";
      this.vaultModalDesc.textContent = "验证当前主密码后，将使用新主密码重新加密全部已保存站点。";
      this.vaultOldPass.classList.remove("hidden");
      this.vaultPass.placeholder = "输入新主密码（至少 4 位）...";
      this.vaultPass2.classList.remove("hidden");
    }

    this.vaultModal.classList.remove("hidden");
    (mode === "change" ? this.vaultOldPass : this.vaultPass).focus();

    return new Promise((resolve) => {
      this.vaultModalResolve = resolve;
    });
  }

  private async submitVaultModal(): Promise<void> {
    this.vaultErrorEl.classList.add("hidden");
    const pw = this.vaultPass.value;
    const pw2 = this.vaultPass2.value;
    const oldPw = this.vaultOldPass.value;

    try {
      if (this.vaultModalMode === "init") {
        if (pw.length < 4) throw new Error("主密码长度至少为 4 位");
        if (pw !== pw2) throw new Error("两次输入的主密码不一致");
        await sftpApi.vaultInit(pw);
        showToast("已创建并解锁主密码库", "success", 2000);
      } else if (this.vaultModalMode === "unlock") {
        if (!pw) throw new Error("请输入主密码");
        await sftpApi.vaultUnlock(pw);
        showToast("站点密码库已解锁", "success", 1800);
      } else {
        if (!oldPw) throw new Error("请输入当前主密码");
        if (pw.length < 4) throw new Error("新主密码长度至少为 4 位");
        if (pw !== pw2) throw new Error("两次输入的新主密码不一致");
        await sftpApi.vaultChangePassword(oldPw, pw);
        showToast("主密码已更新并重新加密站点库", "success", 2400);
      }
      this.finishVaultModal(true);
    } catch (e) {
      this.vaultErrorEl.textContent = formatError(e);
      this.vaultErrorEl.classList.remove("hidden");
    }
  }

  private finishVaultModal(ok: boolean): void {
    this.vaultModal.classList.add("hidden");
    const fn = this.vaultModalResolve;
    this.vaultModalResolve = null;
    fn?.(ok);
  }

  // ---------- TOFU Host Key Modal ----------

  private openHostKeyModal(challenge: HostKeyChallenge): Promise<string | null> {
    const isChanged = challenge.status === "changed";
    this.hostKeyTitle.textContent = isChanged
      ? "⚠ 安全警告：SSH 主机指纹已变更！"
      : "首次连接：确认 SSH 主机指纹";
    this.hostKeyDesc.textContent = isChanged
      ? `服务器 ${challenge.host}:${challenge.port} 返回的主机密钥与之前信任的记录不一致！这可能是服务器重装系统，也可能是中间人攻击。请仔细核对后再决定是否更新信任：`
      : `首次连接到 ${challenge.host}:${challenge.port}，请核对服务器公钥指纹。确认后将保存到 data/sftp-known-hosts.json：`;

    let details = `主机：${challenge.host}:${challenge.port}\n算法：${challenge.algorithm}\n指纹：${challenge.fingerprint}`;
    if (isChanged && challenge.old_fingerprint) {
      details =
        `主机：${challenge.host}:${challenge.port}\n` +
        `原记录 (${challenge.old_algorithm || "unknown"})：\n  ${challenge.old_fingerprint}\n` +
        `新指纹 (${challenge.algorithm})：\n  ${challenge.fingerprint}`;
    }
    this.hostKeyBox.textContent = details;
    this.hostKeyBox.classList.toggle("danger", isChanged);
    this.btnHostKeyTrust.textContent = isChanged ? "确认风险并更新指纹" : "信任并继续连接";
    this.btnHostKeyTrust.classList.toggle("danger", isChanged);
    this.btnHostKeyTrust.classList.toggle("primary", !isChanged);
    this.btnHostKeyTrust.dataset.fp = challenge.fingerprint;

    this.hostKeyModal.classList.remove("hidden");
    return new Promise((resolve) => {
      this.pendingHostKeyResolve = resolve;
    });
  }

  private finishHostKeyModal(fp: string | null): void {
    this.hostKeyModal.classList.add("hidden");
    const fn = this.pendingHostKeyResolve;
    this.pendingHostKeyResolve = null;
    fn?.(fp);
  }

  // ---------- Chmod Modal ----------

  private openChmodModal(st: SftpTabState, entry: RemoteEntry): void {
    this.chmodTarget = { sessionId: st.sessionId, path: entry.path, isDir: entry.is_dir };
    this.chmodTargetEl.textContent = `${entry.is_dir ? "目录" : "文件"}：${entry.path}`;
    const mode = entry.permissions & 0o777;
    this.chmodOctalInput.value = formatOctalMode(mode);
    this.chmodRwxEl.textContent = modeToRwxString(mode);
    for (const box of this.chmodBoxes) {
      const bit = Number(box.dataset.chmodBit);
      box.checked = (mode & bit) !== 0;
    }
    this.chmodRecChk.checked = false;
    this.chmodRecWrap.classList.toggle("hidden", !entry.is_dir);
    this.chmodModal.classList.remove("hidden");
  }

  private syncChmodFromBoxes(): void {
    let mode = 0;
    for (const box of this.chmodBoxes) {
      if (box.checked) mode |= Number(box.dataset.chmodBit);
    }
    this.chmodOctalInput.value = formatOctalMode(mode);
    this.chmodRwxEl.textContent = modeToRwxString(mode);
  }

  private syncChmodFromOctal(): void {
    const parsed = parseOctalMode(this.chmodOctalInput.value);
    if (parsed === null) return;
    for (const box of this.chmodBoxes) {
      box.checked = (parsed & Number(box.dataset.chmodBit)) !== 0;
    }
    this.chmodRwxEl.textContent = modeToRwxString(parsed);
  }

  private async applyChmod(): Promise<void> {
    if (!this.chmodTarget) return;
    const mode = parseOctalMode(this.chmodOctalInput.value);
    if (mode === null) {
      showToast("请输入合法的 3~4 位八进制权限值（如 755 或 644）", "warn");
      return;
    }
    const { sessionId, path, isDir } = this.chmodTarget;
    const recursive = isDir && this.chmodRecChk.checked;
    this.chmodModal.classList.add("hidden");
    try {
      await sftpApi.chmod(sessionId, path, mode, recursive);
      const st = this.allStates.get(sessionId);
      if (st) await this.loadRemoteDir(st, st.remoteDir, true);
      showToast(`已更新权限为 ${formatOctalMode(mode)}${recursive ? "（含子项）" : ""}`, "success", 2000);
    } catch (e) {
      showToast(`修改权限失败：${formatError(e)}`, "error");
    }
  }

  // ---------- Generic Input & Confirm Modal ----------

  private promptInput(title: string, placeholder: string, initial: string): Promise<string | null> {
    this.inputModalConfirmOnly = false;
    this.inputTitle.textContent = title;
    this.inputDesc.classList.add("hidden");
    this.inputField.classList.remove("hidden");
    this.inputField.placeholder = placeholder;
    this.inputField.value = initial;
    this.btnInputOk.textContent = "确定";
    this.btnInputOk.classList.remove("danger");
    this.btnInputOk.classList.add("primary");
    this.inputModal.classList.remove("hidden");
    this.inputField.focus();
    this.inputField.select();
    return new Promise((resolve) => {
      this.inputModalResolve = resolve;
    });
  }

  private confirmAction(title: string, message: string, okLabel: string): Promise<boolean> {
    this.inputModalConfirmOnly = true;
    this.inputTitle.textContent = title;
    this.inputDesc.textContent = message;
    this.inputDesc.classList.remove("hidden");
    this.inputField.classList.add("hidden");
    this.btnInputOk.textContent = okLabel;
    this.btnInputOk.classList.add("danger");
    this.btnInputOk.classList.remove("primary");
    this.inputModal.classList.remove("hidden");
    return new Promise((resolve) => {
      this.inputModalResolve = (val) => resolve(val !== null);
    });
  }

  private finishInputModal(val: string | null): void {
    this.inputModal.classList.add("hidden");
    const fn = this.inputModalResolve;
    this.inputModalResolve = null;
    fn?.(val);
  }
}
