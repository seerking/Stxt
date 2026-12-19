import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";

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
  open: (params: SshOpenParams) => invoke<string>("ssh_open", { params }),
  write: (sessionId: string, data: string) =>
    invoke<void>("ssh_write", { sessionId, data }),
  resize: (sessionId: string, cols: number, rows: number) =>
    invoke<void>("ssh_resize", { sessionId, cols, rows }),
  close: (sessionId: string) => invoke<void>("ssh_close", { sessionId }),
  onData: (cb: (ev: SshDataEvent) => void): Promise<UnlistenFn> =>
    listen<SshDataEvent>("ssh://data", (e) => cb(e.payload)),
  onClosed: (cb: (ev: SshClosedEvent) => void): Promise<UnlistenFn> =>
    listen<SshClosedEvent>("ssh://closed", (e) => cb(e.payload)),
};
