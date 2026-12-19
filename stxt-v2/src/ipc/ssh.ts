import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";

export interface SshVaultStatus {
  initialized: boolean;
  unlocked: boolean;
  host_count: number;
}

export interface SshHostSummary {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  has_password: boolean;
  has_private_key: boolean;
  has_passphrase: boolean;
  updated_at_ms: number;
}

export interface SshHostSaveInput {
  id?: string | null;
  name: string;
  group?: string;
  host: string;
  port: number;
  username: string;
  password?: string | null;
  private_key?: string | null;
  passphrase?: string | null;
}

export interface SshOpenParams {
  site_id?: string | null;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  private_key?: string;
  passphrase?: string;
  cols?: number;
  rows?: number;
  initial_dir?: string;
}

export interface SshDataEvent {
  session_id: string;
  data: string;
}

export interface SshClosedEvent {
  session_id: string;
  reason: string;
}

export const sshApi = {
  // 独立 SSH 主机加密库
  vaultStatus: () => invoke<SshVaultStatus>("ssh_vault_status"),
  vaultInit: (masterPassword: string) =>
    invoke<SshVaultStatus>("ssh_vault_init", { masterPassword }),
  vaultUnlock: (masterPassword: string) =>
    invoke<SshHostSummary[]>("ssh_vault_unlock", { masterPassword }),
  vaultLock: () => invoke<void>("ssh_vault_lock"),
  vaultExportRaw: () => invoke<string>("ssh_vault_export_raw"),
  vaultImportRaw: (rawJson: string) =>
    invoke<void>("ssh_vault_import_raw", { rawJson }),
  listHosts: () => invoke<SshHostSummary[]>("ssh_list_hosts"),
  saveHost: (host: SshHostSaveInput) =>
    invoke<SshHostSummary>("ssh_save_host", { host }),
  deleteHost: (id: string) => invoke<void>("ssh_delete_host", { id }),

  // SSH PTY 会话
  open: (params: SshOpenParams) => invoke<string>("ssh_open", { params }),
  write: (sessionId: string, data: string) =>
    invoke<void>("ssh_write", { sessionId, data }),
  resize: (sessionId: string, cols: number, rows: number) =>
    invoke<void>("ssh_resize", { sessionId, cols, rows }),
  execOnce: (sessionId: string, command: string) =>
    invoke<string>("ssh_exec_once", { sessionId, command }),
  close: (sessionId: string) => invoke<void>("ssh_close", { sessionId }),
  onData: (cb: (ev: SshDataEvent) => void): Promise<UnlistenFn> =>
    listen<SshDataEvent>("ssh://data", (e) => cb(e.payload)),
  onClosed: (cb: (ev: SshClosedEvent) => void): Promise<UnlistenFn> =>
    listen<SshClosedEvent>("ssh://closed", (e) => cb(e.payload)),
};
