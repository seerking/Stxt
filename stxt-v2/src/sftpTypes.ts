export type SftpDoubleClickAction = "open" | "transfer";
export type TransferDirection = "upload" | "download";
export type TransferStatus =
  | "queued"
  | "running"
  | "paused"
  | "waiting_conflict"
  | "completed"
  | "failed"
  | "cancelled";
export type ConflictAction = "overwrite" | "skip" | "rename";
export type SortField = "name" | "size" | "mtime";
export type SortDir = "asc" | "desc";

export interface VaultStatus {
  initialized: boolean;
  unlocked: boolean;
  site_count: number;
}

export interface SiteSummary {
  id: string;
  name: string;
  group?: string;
  host: string;
  port: number;
  username: string;
  has_password: boolean;
  has_private_key?: boolean;
  has_passphrase?: boolean;
  default_local_dir: string;
  default_remote_dir: string;
  updated_at_ms: number;
}

export interface SiteSaveInput {
  id?: string | null;
  name: string;
  group?: string;
  host: string;
  port: number;
  username: string;
  password?: string | null;
  private_key?: string | null;
  passphrase?: string | null;
  default_local_dir: string;
  default_remote_dir: string;
}

export interface KnownHostEntry {
  host_key_id: string;
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  first_seen_ms: number;
  last_seen_ms: number;
}

export interface HostKeyChallenge {
  status: "unknown" | "changed";
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  old_algorithm?: string | null;
  old_fingerprint?: string | null;
}

export type ConnectOutcome =
  | {
      outcome: "connected";
      session_id: string;
      home_dir: string;
      host: string;
      port: number;
      username: string;
    }
  | {
      outcome: "host_key_challenge";
      challenge: HostKeyChallenge;
    };

export interface ConnectParams {
  session_id: string;
  site_id?: string | null;
  host: string;
  port: number;
  username: string;
  password?: string | null;
  trust_host_key?: string | null;
}

export interface LocalRoot {
  label: string;
  path: string;
  kind: "drive" | "shortcut";
}

export interface LocalEntry {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink: boolean;
  size_bytes: number;
  mtime_ms: number;
  is_hidden: boolean;
  ext: string;
}

export interface LocalDirListing {
  cwd: string;
  parent: string | null;
  entries: LocalEntry[];
}

export interface RemoteEntry {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink: boolean;
  size_bytes: number;
  mtime_ms: number;
  permissions: number;
  perm_string: string;
  owner: string;
  is_hidden: boolean;
  ext: string;
}

export interface RemoteDirListing {
  cwd: string;
  parent: string | null;
  entries: RemoteEntry[];
}

export interface RemoteFileMeta {
  exists: boolean;
  is_dir: boolean;
  size_bytes: number;
  mtime_ms: number;
  permissions: number;
}

export interface TransferTaskView {
  id: string;
  batch_id: string;
  session_id: string;
  direction: TransferDirection;
  local_path: string;
  remote_path: string;
  file_name: string;
  total_bytes: number;
  transferred_bytes: number;
  speed_bps: number;
  status: TransferStatus;
  error?: string | null;
  created_at_ms: number;
}

export interface ConflictPromptPayload {
  task_id: string;
  batch_id: string;
  direction: TransferDirection;
  file_name: string;
  source_size: number;
  source_mtime_ms: number;
  target_size: number;
  target_mtime_ms: number;
}

export interface SftpLogEvent {
  session_id: string;
  level: "info" | "success" | "warn" | "error";
  message: string;
  ts_ms: number;
}

export interface RemoteTabSource {
  sessionId: string;
  siteLabel: string;
  remotePath: string;
}

export interface SftpTabState {
  sessionId: string;
  siteId: string | null;
  siteLabel: string;
  host: string;
  port: number;
  username: string;
  connected: boolean;
  connecting: boolean;
  localDir: string;
  localParent: string | null;
  localEntries: LocalEntry[];
  localSelected: Set<string>;
  localAnchor: string | null;
  localFilter: string;
  localSortField: SortField;
  localSortDir: SortDir;
  remoteDir: string;
  remoteHomeDir: string;
  remoteParent: string | null;
  remoteEntries: RemoteEntry[];
  remoteSelected: Set<string>;
  remoteAnchor: string | null;
  remoteFilter: string;
  remoteSortField: SortField;
  remoteSortDir: SortDir;
  showHidden: boolean;
  syncBrowsing: boolean;
  logs: SftpLogEvent[];
}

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

export function normalizeRemotePath(raw: string): string {
  const replaced = raw.trim().replace(/\\/g, "/");
  if (!replaced || replaced === "/") return "/";
  const parts: string[] = [];
  for (const seg of replaced.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

export function joinRemotePath(base: string, name: string): string {
  const cleanName = name.replace(/^\/+|\/+$/g, "");
  const normBase = normalizeRemotePath(base);
  if (!cleanName) return normBase;
  return normBase === "/" ? `/${cleanName}` : `${normBase}/${cleanName}`;
}

export function parentRemotePath(path: string): string | null {
  const norm = normalizeRemotePath(path);
  if (norm === "/") return null;
  const idx = norm.lastIndexOf("/");
  return idx <= 0 ? "/" : norm.slice(0, idx);
}

export function joinLocalPath(base: string, name: string): string {
  const sep = base.includes("\\") ? "\\" : "/";
  const trimmed = base.replace(/[\\/]+$/, "");
  if (!trimmed) return `${sep}${name}`;
  return `${trimmed}${sep}${name}`;
}

export function makeRemoteVirtualPath(siteLabel: string, remotePath: string): string {
  const cleanLabel = siteLabel.trim() || "sftp";
  return `sftp://${cleanLabel}${normalizeRemotePath(remotePath)}`;
}

export function isRemoteVirtualPath(path: string | null): boolean {
  return Boolean(path && path.startsWith("sftp://"));
}

export function clampSftpConcurrency(val: number): number {
  return Math.max(1, Math.min(8, Number.isFinite(val) ? Math.round(val) : 3));
}

export function parseOctalMode(raw: string): number | null {
  const trimmed = raw.trim().replace(/^0o/i, "");
  if (!/^[0-7]{3,4}$/.test(trimmed)) return null;
  return parseInt(trimmed, 8) & 0o7777;
}

export function formatOctalMode(mode: number): string {
  const masked = mode & 0o777;
  return masked.toString(8).padStart(3, "0");
}

export function modeToRwxString(mode: number): string {
  const bits = [
    0o400, 0o200, 0o100,
    0o040, 0o020, 0o010,
    0o004, 0o002, 0o001,
  ];
  const chars = "rwxrwxrwx";
  let out = "";
  for (let i = 0; i < 9; i++) {
    out += (mode & bits[i]) !== 0 ? chars[i] : "-";
  }
  return out;
}

export function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "0 B/s";
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

export function formatDateTime(ms: number): string {
  if (!ms) return "—";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function filterAndSortEntries<T extends { name: string; is_dir: boolean; size_bytes: number; mtime_ms: number }>(
  entries: T[],
  filter: string,
  field: SortField,
  dir: SortDir
): T[] {
  const q = filter.trim().toLowerCase();
  const filtered = q
    ? entries.filter((e) => e.name.toLowerCase().includes(q))
    : [...entries];
  const factor = dir === "asc" ? 1 : -1;
  filtered.sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    if (field === "size") {
      if (a.size_bytes !== b.size_bytes) return (a.size_bytes - b.size_bytes) * factor;
    } else if (field === "mtime") {
      if (a.mtime_ms !== b.mtime_ms) return (a.mtime_ms - b.mtime_ms) * factor;
    }
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase()) * factor;
  });
  return filtered;
}

const KNOWN_BINARY_EXTS = new Set([
  "zip", "rar", "7z", "tar", "gz", "bz2", "xz", "tgz", "zst",
  "exe", "dll", "msi", "so", "dylib", "bin", "dat", "iso", "img", "dmg",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "epub",
  "mp3", "wav", "flac", "ogg", "mp4", "mkv", "avi", "mov", "webm",
  "ttf", "otf", "woff", "woff2", "eot",
  "class", "jar", "war", "pyc", "wasm", "db", "sqlite", "sqlite3",
]);

export function isLikelyBinaryFile(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (!ext || ext === name.toLowerCase()) return false;
  return KNOWN_BINARY_EXTS.has(ext);
}
