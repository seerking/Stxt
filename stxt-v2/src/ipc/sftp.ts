// SFTP command 的类型化封装（src-tauri/src/sftp/mod.rs，共 40 个 command）
// 与事件监听。参数名按 Tauri 约定 camelCase 传递。
import { invoke } from "./errors";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import type {
  ConflictAction,
  ConflictPromptPayload,
  ConnectOutcome,
  ConnectParams,
  KnownHostEntry,
  LocalDirListing,
  LocalRoot,
  RemoteDirListing,
  RemoteFileMeta,
  SftpLogEvent,
  SiteSaveInput,
  SiteSummary,
  TransferDirection,
  TransferTaskView,
  VaultStatus,
} from "../sftpTypes";
import type { FileMeta, FileReadResult, ImageMediaResult, PdfMediaResult } from "./types";

/** 远程读取与本地读取共用 Rust FileReadResult 结构体。 */
export type RemoteFileReadResult = FileReadResult;
/** 远程写入与本地写入共用 Rust FileMeta 结构体。 */
export type RemoteFileWriteMeta = FileMeta;
/** 远程图片与本地图片共用 Rust ImageMediaResult 结构体。 */
export type RemoteImageMediaResult = ImageMediaResult;

export const sftpApi = {
  // Vault & Site Bookmarks
  vaultStatus: () => invoke<VaultStatus>("sftp_vault_status"),
  vaultInit: (masterPassword: string) =>
    invoke<VaultStatus>("sftp_vault_init", { masterPassword }),
  vaultUnlock: (masterPassword: string) =>
    invoke<SiteSummary[]>("sftp_vault_unlock", { masterPassword }),
  vaultLock: () => invoke<void>("sftp_vault_lock"),
  vaultChangePassword: (oldPassword: string, newPassword: string) =>
    invoke<void>("sftp_vault_change_password", { oldPassword, newPassword }),
  vaultReset: () => invoke<void>("sftp_vault_reset"),
  listSites: () => invoke<SiteSummary[]>("sftp_list_sites"),
  saveSite: (site: SiteSaveInput) => invoke<SiteSummary>("sftp_save_site", { site }),
  deleteSite: (id: string) => invoke<void>("sftp_delete_site", { id }),

  // Known Hosts
  listKnownHosts: () => invoke<KnownHostEntry[]>("sftp_list_known_hosts"),
  removeKnownHost: (hostKeyId: string) =>
    invoke<void>("sftp_remove_known_host", { hostKeyId }),
  clearKnownHosts: () => invoke<void>("sftp_clear_known_hosts"),

  // Local FS
  localRoots: () => invoke<LocalRoot[]>("sftp_local_roots"),
  localListDir: (path: string, showHidden: boolean) =>
    invoke<LocalDirListing>("sftp_local_list_dir", { path, showHidden }),
  localCreateDir: (path: string) => invoke<void>("sftp_local_create_dir", { path }),
  localCreateFile: (path: string) => invoke<void>("sftp_local_create_file", { path }),
  localRename: (from: string, to: string) => invoke<void>("sftp_local_rename", { from, to }),
  localDelete: (paths: string[]) => invoke<void>("sftp_local_delete", { paths }),
  localReveal: (path: string) => invoke<void>("sftp_local_reveal", { path }),

  // Remote Session & FS
  connect: (params: ConnectParams) => invoke<ConnectOutcome>("sftp_connect", { params }),
  disconnect: (sessionId: string) => invoke<void>("sftp_disconnect", { sessionId }),
  listDir: (sessionId: string, path: string, showHidden: boolean) =>
    invoke<RemoteDirListing>("sftp_list_dir", { sessionId, path, showHidden }),
  stat: (sessionId: string, path: string) =>
    invoke<RemoteFileMeta>("sftp_stat", { sessionId, path }),
  createDir: (sessionId: string, path: string) =>
    invoke<void>("sftp_create_dir", { sessionId, path }),
  createFile: (sessionId: string, path: string) =>
    invoke<void>("sftp_create_file", { sessionId, path }),
  rename: (sessionId: string, from: string, to: string) =>
    invoke<void>("sftp_rename", { sessionId, from, to }),
  deletePaths: (sessionId: string, paths: string[]) =>
    invoke<void>("sftp_delete", { sessionId, paths }),
  chmod: (sessionId: string, path: string, mode: number, recursive: boolean) =>
    invoke<void>("sftp_chmod", { sessionId, path, mode, recursive }),

  // Remote Editor & Image Viewer
  readTextFile: (sessionId: string, path: string, encoding?: string | null) =>
    invoke<RemoteFileReadResult>("sftp_read_text_file", {
      sessionId,
      path,
      encoding: encoding ?? null,
    }),
  writeTextFile: (
    sessionId: string,
    path: string,
    content: string,
    encoding: string,
    eol?: string | null
  ) =>
    invoke<RemoteFileWriteMeta>("sftp_write_text_file", {
      sessionId,
      path,
      content,
      encoding,
      eol: eol ?? null,
    }),
  readImageFile: (sessionId: string, path: string) =>
    invoke<RemoteImageMediaResult>("sftp_read_image_file", { sessionId, path }),
  readPdfFile: (sessionId: string, path: string) =>
    invoke<PdfMediaResult>("sftp_read_pdf_file", { sessionId, path }),
  listSiblingImages: (sessionId: string, path: string) =>
    invoke<string[]>("sftp_list_sibling_images", { sessionId, path }),

  // Transfer Queue
  enqueueTransfer: (
    sessionId: string,
    direction: TransferDirection,
    sourcePaths: string[],
    destDir: string
  ) =>
    invoke<TransferTaskView[]>("sftp_enqueue_transfer", {
      sessionId,
      direction,
      sourcePaths,
      destDir,
    }),
  pauseTransfer: (taskId: string) => invoke<void>("sftp_pause_transfer", { taskId }),
  resumeTransfer: (taskId: string) => invoke<void>("sftp_resume_transfer", { taskId }),
  cancelTransfer: (taskId: string) => invoke<void>("sftp_cancel_transfer", { taskId }),
  retryTransfer: (taskId: string) => invoke<void>("sftp_retry_transfer", { taskId }),
  clearFinishedTransfers: () => invoke<TransferTaskView[]>("sftp_clear_finished_transfers"),
  resolveConflict: (taskId: string, action: ConflictAction, applyToAll: boolean) =>
    invoke<void>("sftp_resolve_conflict", { taskId, action, applyToAll }),
  setMaxConcurrency: (max: number) => invoke<number>("sftp_set_max_concurrency", { max }),
  listTransfers: () => invoke<TransferTaskView[]>("sftp_list_transfers"),

  // Event Listeners
  onTransferUpdate: (cb: (task: TransferTaskView) => void): Promise<UnlistenFn> =>
    listen<TransferTaskView>("sftp-transfer-update", (e) => cb(e.payload)),
  onTransferConflict: (cb: (payload: ConflictPromptPayload) => void): Promise<UnlistenFn> =>
    listen<ConflictPromptPayload>("sftp-transfer-conflict", (e) => cb(e.payload)),
  onLog: (cb: (event: SftpLogEvent) => void): Promise<UnlistenFn> =>
    listen<SftpLogEvent>("sftp-log", (e) => cb(e.payload)),
};
