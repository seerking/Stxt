// SFTP 工作区共享上下文：状态 + DOM refs + callbacks + 跨模块 actions 注册表。
// 由 sftpPanel.ts 机械拆分而来（纯重构，逻辑原样）。各功能模块只依赖本文件，
// 跨模块调用经 ctx.actions 晚绑定（控制器构造时装配），避免循环依赖。
import {
  ConnectParams,
  ConflictAction,
  ConflictPromptPayload,
  HostKeyChallenge,
  LocalEntry,
  LocalRoot,
  RemoteEntry,
  SftpDoubleClickAction,
  SftpTabState,
  SiteSummary,
  TransferTaskView,
  VaultStatus,
} from "../sftpTypes";

export interface SftpPanelCallbacks {
  isTauriRuntime: () => boolean;
  getDoubleClickAction: () => SftpDoubleClickAction;
  getDefaultShowHidden: () => boolean;
  onOpenLocalFile: (localPath: string) => Promise<void>;
  onOpenRemoteFile: (sessionId: string, siteLabel: string, remotePath: string, name: string) => Promise<void>;
  onTabMetaChanged: (state: SftpTabState) => void;
  onStatusChanged: () => void;
}

export const MAX_LOGS_PER_TAB = 200;

// 跨模块函数表：由各模块工厂返回的对象装配而成（见 sftpPanel.ts 构造器）。
// 模块内部调用同模块函数时直接调用，跨模块时走 ctx.actions.*。
export interface SftpActions {
  bindDividerResize(): void;
  bindDragDrop(col: HTMLElement, targetPane: "local" | "remote"): void;
  renderHeader(): void;
  loadLocalRoots(): Promise<void>;
  loadLocalDir(st: SftpTabState, path: string, preserveSelection?: boolean): Promise<void>;
  loadRemoteDir(st: SftpTabState, path: string, preserveSelection?: boolean): Promise<void>;
  renderLocalPane(): void;
  buildLocalRow(st: SftpTabState, entry: LocalEntry, visibleRows: LocalEntry[]): HTMLElement;
  renderRemotePane(): void;
  buildRemoteRow(st: SftpTabState, entry: RemoteEntry, visibleRows: RemoteEntry[]): HTMLElement;
  applySelection( selected: Set<string>, orderedPaths: string[], clickedPath: string, e: MouseEvent, setAnchor: (p: string) => void, currentAnchor: string | null ): void;
  handleLocalDoubleClick(st: SftpTabState, entry: LocalEntry): Promise<void>;
  handleRemoteDoubleClick(st: SftpTabState, entry: RemoteEntry): Promise<void>;
  navigateLocalUp(): Promise<void>;
  navigateRemoteUp(): Promise<void>;
  trySyncRemoteSubdir(st: SftpTabState, dirName: string): Promise<void>;
  trySyncLocalSubdir(st: SftpTabState, dirName: string): Promise<void>;
  hideContextMenu(): void;
  openContextMenu(x: number, y: number, items: Array<{ label: string; danger?: boolean; sep?: boolean; onClick?: () => void }>): void;
  showLocalContextMenu(x: number, y: number, entry: LocalEntry | null): void;
  showRemoteContextMenu(x: number, y: number, entry: RemoteEntry | null): void;
  promptLocalCreateDir(): Promise<void>;
  promptLocalCreateFile(): Promise<void>;
  promptLocalRename(): Promise<void>;
  confirmLocalDelete(): Promise<void>;
  promptRemoteCreateDir(): Promise<void>;
  promptRemoteCreateFile(): Promise<void>;
  promptRemoteRename(): Promise<void>;
  confirmRemoteDelete(): Promise<void>;
  initBackendListeners(): void;
  uploadSelected(): Promise<void>;
  downloadSelected(): Promise<void>;
  startUpload(localPaths: string[]): Promise<void>;
  startDownload(remotePaths: string[]): Promise<void>;
  setDrawerTab(tab: "queue" | "logs"): void;
  ensureDrawerVisible(tab: "queue" | "logs"): void;
  renderQueue(): void;
  renderLogs(): void;
  showNextConflictModal(): void;
  resolveCurrentConflict(action: ConflictAction): Promise<void>;
  refreshSettingsSection(): Promise<void>;
  renderKnownHostsSettings(): Promise<void>;
  refreshVaultAndSites(): Promise<void>;
  renderSiteSidebar(): void;
  selectSiteIntoForm(site: SiteSummary): void;
  resetSiteForm(quickMode: boolean): void;
  ensureVaultUnlockedForSave(): Promise<boolean>;
  handleSaveSite(): Promise<void>;
  handleDeleteSite(): Promise<void>;
  openConnectModal(): Promise<void>;
  handleConnectFromModal(): Promise<void>;
  reconnectActive(): Promise<void>;
  disconnectActive(): Promise<void>;
  executeConnect( st: SftpTabState, params: ConnectParams, siteLabel: string, defaultLocal: string, defaultRemote: string ): Promise<void>;
  showConnectError(msg: string): void;
  isAnyModalOpen(): boolean;
  closeTransientModals(): void;
  openVaultModal(mode: "init" | "unlock" | "change"): Promise<boolean>;
  submitVaultModal(): Promise<void>;
  finishVaultModal(ok: boolean): void;
  openHostKeyModal(challenge: HostKeyChallenge): Promise<string | null>;
  finishHostKeyModal(fp: string | null): void;
  openChmodModal(st: SftpTabState, entry: RemoteEntry): void;
  syncChmodFromBoxes(): void;
  syncChmodFromOctal(): void;
  applyChmod(): Promise<void>;
  promptInput(title: string, placeholder: string, initial: string): Promise<string | null>;
  confirmAction(title: string, message: string, okLabel: string): Promise<boolean>;
  finishInputModal(val: string | null): void;
  bindEvents(): void;
}

export interface SftpContext {
  cb: SftpPanelCallbacks;
  activeState: SftpTabState | null;
  allStates: Map<string, SftpTabState>;
  localRoots: LocalRoot[];
  transfers: Map<string, TransferTaskView>;
  conflictQueue: ConflictPromptPayload[];
  activeConflict: ConflictPromptPayload | null;
  drawerTab: "queue" | "logs";
  drawerCollapsed: boolean;
  vaultStatus: VaultStatus;
  sites: SiteSummary[];
  editingSiteId: string | null;
  pendingConnectParams: ConnectParams | null;
  pendingHostKeyResolve: ((trustFingerprint: string | null) => void) | null;
  vaultModalMode: "init" | "unlock" | "change";
  vaultModalResolve: ((ok: boolean) => void) | null;
  chmodTarget: { sessionId: string; path: string; isDir: boolean } | null;
  inputModalResolve: ((val: string | null) => void) | null;
  inputModalConfirmOnly: boolean;
  dragPayload: { pane: "local" | "remote"; paths: string[] } | null;
  connDot: HTMLElement;
  connLabel: HTMLElement;
  btnSites: HTMLButtonElement;
  btnReconnect: HTMLButtonElement;
  btnDisconnect: HTMLButtonElement;
  btnUpload: HTMLButtonElement;
  btnDownload: HTMLButtonElement;
  chkSync: HTMLInputElement;
  chkHidden: HTMLInputElement;
  btnToggleQueue: HTMLButtonElement;
  localCol: HTMLElement;
  remoteCol: HTMLElement;
  divider: HTMLElement;
  splitWrap: HTMLElement;
  localRootsSel: HTMLSelectElement;
  localPathInput: HTMLInputElement;
  localFilterInput: HTMLInputElement;
  localListEl: HTMLElement;
  localFootEl: HTMLElement;
  remotePathInput: HTMLInputElement;
  remoteFilterInput: HTMLInputElement;
  remoteListEl: HTMLElement;
  remoteFootEl: HTMLElement;
  drawer: HTMLElement;
  btnTabQueue: HTMLButtonElement;
  btnTabLogs: HTMLButtonElement;
  queueBadge: HTMLElement;
  queueBody: HTMLElement;
  logsBody: HTMLElement;
  btnCollapseDrawer: HTMLButtonElement;
  connectModal: HTMLElement;
  siteListEl: HTMLElement;
  vaultBannerEl: HTMLElement;
  vaultBannerTextEl: HTMLElement;
  btnBannerUnlock: HTMLButtonElement;
  formModeTitle: HTMLElement;
  inName: HTMLInputElement;
  inGroup: HTMLInputElement;
  groupDatalist: HTMLDataListElement;
  inHost: HTMLInputElement;
  inPort: HTMLInputElement;
  inUser: HTMLInputElement;
  inPass: HTMLInputElement;
  inPassLabel: HTMLElement;
  inKey: HTMLTextAreaElement;
  inKeyLabel: HTMLElement;
  inPassphrase: HTMLInputElement;
  inPassphraseLabel: HTMLElement;
  inLocalDir: HTMLInputElement;
  inRemoteDir: HTMLInputElement;
  connectErrorEl: HTMLElement;
  btnDeleteSite: HTMLButtonElement;
  btnConnectGo: HTMLButtonElement;
  vaultModal: HTMLElement;
  vaultModalTitle: HTMLElement;
  vaultModalDesc: HTMLElement;
  vaultOldPass: HTMLInputElement;
  vaultPass: HTMLInputElement;
  vaultPass2: HTMLInputElement;
  vaultErrorEl: HTMLElement;
  hostKeyModal: HTMLElement;
  hostKeyTitle: HTMLElement;
  hostKeyDesc: HTMLElement;
  hostKeyBox: HTMLElement;
  btnHostKeyTrust: HTMLButtonElement;
  chmodModal: HTMLElement;
  chmodTargetEl: HTMLElement;
  chmodOctalInput: HTMLInputElement;
  chmodRwxEl: HTMLElement;
  chmodRecWrap: HTMLElement;
  chmodRecChk: HTMLInputElement;
  chmodBoxes: HTMLInputElement[];
  conflictModal: HTMLElement;
  conflictDesc: HTMLElement;
  conflictCompare: HTMLElement;
  conflictApplyAll: HTMLInputElement;
  inputModal: HTMLElement;
  inputTitle: HTMLElement;
  inputDesc: HTMLElement;
  inputField: HTMLInputElement;
  btnInputOk: HTMLButtonElement;
  ctxMenu: HTMLElement;
  setVaultStatusEl: HTMLElement;
  btnSetVaultUnlock: HTMLButtonElement;
  btnSetVaultLock: HTMLButtonElement;
  btnSetVaultChpwd: HTMLButtonElement;
  btnSetVaultReset: HTMLButtonElement;
  knownHostsListEl: HTMLElement;
  actions: SftpActions;
}

export function createSftpContext(cb: SftpPanelCallbacks): SftpContext {
  const ctx: SftpContext = {
    cb,
    activeState: null,
    allStates: new Map<string, SftpTabState>(),
    localRoots: [],
    transfers: new Map<string, TransferTaskView>(),
    conflictQueue: [],
    activeConflict: null,
    drawerTab: "queue",
    drawerCollapsed: false,
    vaultStatus: { initialized: false, unlocked: false, site_count: 0 },
    sites: [],
    editingSiteId: null,
    pendingConnectParams: null,
    pendingHostKeyResolve: null,
    vaultModalMode: "unlock",
    vaultModalResolve: null,
    chmodTarget: null,
    inputModalResolve: null,
    inputModalConfirmOnly: false,
    dragPayload: null,
    connDot: document.getElementById("sftp-conn-dot")!,
    connLabel: document.getElementById("sftp-conn-label")!,
    btnSites: document.getElementById("btn-sftp-sites") as HTMLButtonElement,
    btnReconnect: document.getElementById("btn-sftp-reconnect") as HTMLButtonElement,
    btnDisconnect: document.getElementById("btn-sftp-disconnect") as HTMLButtonElement,
    btnUpload: document.getElementById("btn-sftp-upload") as HTMLButtonElement,
    btnDownload: document.getElementById("btn-sftp-download") as HTMLButtonElement,
    chkSync: document.getElementById("chk-sftp-sync") as HTMLInputElement,
    chkHidden: document.getElementById("chk-sftp-hidden") as HTMLInputElement,
    btnToggleQueue: document.getElementById("btn-sftp-toggle-queue") as HTMLButtonElement,
    localCol: document.getElementById("sftp-local-col")!,
    remoteCol: document.getElementById("sftp-remote-col")!,
    divider: document.getElementById("sftp-divider")!,
    splitWrap: document.getElementById("sftp-split")!,
    localRootsSel: document.getElementById("sftp-local-roots") as HTMLSelectElement,
    localPathInput: document.getElementById("sftp-local-path") as HTMLInputElement,
    localFilterInput: document.getElementById("sftp-local-filter") as HTMLInputElement,
    localListEl: document.getElementById("sftp-local-list")!,
    localFootEl: document.getElementById("sftp-local-foot")!,
    remotePathInput: document.getElementById("sftp-remote-path") as HTMLInputElement,
    remoteFilterInput: document.getElementById("sftp-remote-filter") as HTMLInputElement,
    remoteListEl: document.getElementById("sftp-remote-list")!,
    remoteFootEl: document.getElementById("sftp-remote-foot")!,
    drawer: document.getElementById("sftp-drawer")!,
    btnTabQueue: document.getElementById("btn-sftp-tab-queue") as HTMLButtonElement,
    btnTabLogs: document.getElementById("btn-sftp-tab-logs") as HTMLButtonElement,
    queueBadge: document.getElementById("sftp-queue-badge")!,
    queueBody: document.getElementById("sftp-queue-body")!,
    logsBody: document.getElementById("sftp-logs-body")!,
    btnCollapseDrawer: document.getElementById("btn-sftp-collapse-drawer") as HTMLButtonElement,
    connectModal: document.getElementById("sftp-connect-modal")!,
    siteListEl: document.getElementById("sftp-site-list")!,
    vaultBannerEl: document.getElementById("sftp-vault-lock-banner")!,
    vaultBannerTextEl: document.getElementById("sftp-vault-banner-text")!,
    btnBannerUnlock: document.getElementById("btn-sftp-banner-unlock") as HTMLButtonElement,
    formModeTitle: document.getElementById("sftp-form-mode-title")!,
    inName: document.getElementById("sftp-in-name") as HTMLInputElement,
    inGroup: document.getElementById("sftp-in-group") as HTMLInputElement,
    groupDatalist: document.getElementById("sftp-group-datalist") as HTMLDataListElement,
    inHost: document.getElementById("sftp-in-host") as HTMLInputElement,
    inPort: document.getElementById("sftp-in-port") as HTMLInputElement,
    inUser: document.getElementById("sftp-in-user") as HTMLInputElement,
    inPass: document.getElementById("sftp-in-pass") as HTMLInputElement,
    inPassLabel: document.getElementById("sftp-in-pass-label")!,
    inKey: document.getElementById("sftp-in-key") as HTMLTextAreaElement,
    inKeyLabel: document.getElementById("sftp-in-key-label")!,
    inPassphrase: document.getElementById("sftp-in-passphrase") as HTMLInputElement,
    inPassphraseLabel: document.getElementById("sftp-in-passphrase-label")!,
    inLocalDir: document.getElementById("sftp-in-local-dir") as HTMLInputElement,
    inRemoteDir: document.getElementById("sftp-in-remote-dir") as HTMLInputElement,
    connectErrorEl: document.getElementById("sftp-connect-error")!,
    btnDeleteSite: document.getElementById("btn-sftp-delete-site") as HTMLButtonElement,
    btnConnectGo: document.getElementById("btn-sftp-connect-go") as HTMLButtonElement,
    vaultModal: document.getElementById("sftp-vault-modal")!,
    vaultModalTitle: document.getElementById("sftp-vault-modal-title")!,
    vaultModalDesc: document.getElementById("sftp-vault-modal-desc")!,
    vaultOldPass: document.getElementById("sftp-vault-old-pass") as HTMLInputElement,
    vaultPass: document.getElementById("sftp-vault-pass") as HTMLInputElement,
    vaultPass2: document.getElementById("sftp-vault-pass2") as HTMLInputElement,
    vaultErrorEl: document.getElementById("sftp-vault-error")!,
    hostKeyModal: document.getElementById("sftp-hostkey-modal")!,
    hostKeyTitle: document.getElementById("sftp-hostkey-title")!,
    hostKeyDesc: document.getElementById("sftp-hostkey-desc")!,
    hostKeyBox: document.getElementById("sftp-hostkey-box")!,
    btnHostKeyTrust: document.getElementById("btn-sftp-hostkey-trust") as HTMLButtonElement,
    chmodModal: document.getElementById("sftp-chmod-modal")!,
    chmodTargetEl: document.getElementById("sftp-chmod-target")!,
    chmodOctalInput: document.getElementById("sftp-chmod-octal") as HTMLInputElement,
    chmodRwxEl: document.getElementById("sftp-chmod-rwx")!,
    chmodRecWrap: document.getElementById("sftp-chmod-recursive-wrap")!,
    chmodRecChk: document.getElementById("sftp-chmod-recursive") as HTMLInputElement,
    conflictModal: document.getElementById("sftp-conflict-modal")!,
    conflictDesc: document.getElementById("sftp-conflict-desc")!,
    conflictCompare: document.getElementById("sftp-conflict-compare")!,
    conflictApplyAll: document.getElementById("sftp-conflict-apply-all") as HTMLInputElement,
    inputModal: document.getElementById("sftp-input-modal")!,
    inputTitle: document.getElementById("sftp-input-title")!,
    inputDesc: document.getElementById("sftp-input-desc")!,
    inputField: document.getElementById("sftp-input-field") as HTMLInputElement,
    btnInputOk: document.getElementById("btn-sftp-input-ok") as HTMLButtonElement,
    ctxMenu: document.getElementById("sftp-context-menu")!,
    setVaultStatusEl: document.getElementById("set-sftp-vault-status")!,
    btnSetVaultUnlock: document.getElementById("btn-set-sftp-vault-unlock") as HTMLButtonElement,
    btnSetVaultLock: document.getElementById("btn-set-sftp-vault-lock") as HTMLButtonElement,
    btnSetVaultChpwd: document.getElementById("btn-set-sftp-vault-chpwd") as HTMLButtonElement,
    btnSetVaultReset: document.getElementById("btn-set-sftp-vault-reset") as HTMLButtonElement,
    knownHostsListEl: document.getElementById("set-sftp-known-hosts")!,
    chmodBoxes: [],
    // 构造器中由各模块工厂装配，装配完成前不会被调用。
    actions: {} as SftpActions,
  };
  ctx.chmodBoxes = Array.from(
    ctx.chmodModal.querySelectorAll<HTMLInputElement>("[data-chmod-bit]")
  );
  return ctx;
}
