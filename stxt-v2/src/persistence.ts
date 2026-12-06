import { invoke } from "@tauri-apps/api/core";

export interface DraftEntry {
  id: string;
  path: string | null;
  title: string;
  content: string;
  encoding: string;
  eol: string;
  file_type: string;
  updated_at_ms: number;
}

const PORTABLE_KEYS = [
  "stxt_theme",
  "stxt_style",
  "stxt_word_wrap",
  "stxt_show_toc",
  "stxt_font_size",
  "stxt_font_family",
  "stxt_line_height",
  "stxt_restore_session",
  "stxt_md_reader",
  "stxt_autosave",
  "stxt_autosave_delay",
  "stxt_default_encoding",
  "stxt_image_bg",
  "stxt_update_route",
  "stxt_hl_color",
  "stxt_recent_files_v1",
  "stxt_highlights_v1",
  "stxt_session",
  "stxt_sftp_dblclick",
  "stxt_sftp_concurrency",
  "stxt_sftp_show_hidden",
] as const;

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function collectLocalStoreSnapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of PORTABLE_KEYS) {
    const v = localStorage.getItem(k);
    if (v !== null) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 启动时从后端便携存储文件（data/stxt-store.json 或 %APPDATA%）同步配置到 localStorage。
 * 若后端文件尚不存在但 localStorage 已有历史数据，则自动迁移落盘。
 * 返回 true 表示有从后端加载到配置（调用方应重新同步内存偏好）。
 */
export async function hydrateFromPortableStore(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    const remote = await invoke<Record<string, unknown> | null>("load_app_store");
    if (remote && typeof remote === "object") {
      let applied = false;
      for (const k of PORTABLE_KEYS) {
        const val = remote[k];
        if (typeof val === "string") {
          localStorage.setItem(k, val);
          applied = true;
        }
      }
      return applied;
    }
    // 首次启用便携后端存储：将现有 localStorage 自动迁移到 stxt-store.json
    const localSnap = collectLocalStoreSnapshot();
    if (Object.keys(localSnap).length > 0) {
      await invoke("save_app_store", { store: localSnap });
    }
  } catch (e) {
    console.warn("同步便携配置存储失败，降级使用 localStorage:", e);
  }
  return false;
}

let storeSyncTimer: number | null = null;

export function schedulePortableStoreSync(delayMs = 600): void {
  if (!isTauriRuntime()) return;
  if (storeSyncTimer !== null) {
    window.clearTimeout(storeSyncTimer);
  }
  storeSyncTimer = window.setTimeout(() => {
    storeSyncTimer = null;
    const snap = collectLocalStoreSnapshot();
    void invoke("save_app_store", { store: snap }).catch(() => {
      // ignore background store write failures
    });
  }, delayMs);
}

export function flushPortableStoreSync(): void {
  if (!isTauriRuntime()) return;
  if (storeSyncTimer !== null) {
    window.clearTimeout(storeSyncTimer);
    storeSyncTimer = null;
  }
  const snap = collectLocalStoreSnapshot();
  void invoke("save_app_store", { store: snap }).catch(() => {
    // ignore
  });
}

const draftTimers = new Map<number, number>();

export function scheduleDraftSave(tabId: number, buildDraft: () => DraftEntry | null, delayMs = 2500): void {
  if (!isTauriRuntime()) return;
  const prev = draftTimers.get(tabId);
  if (prev !== undefined) window.clearTimeout(prev);
  const timer = window.setTimeout(() => {
    draftTimers.delete(tabId);
    const entry = buildDraft();
    if (!entry) return;
    void invoke("save_draft", { draft: entry }).catch(() => {
      // ignore oversized or transient draft errors
    });
  }, delayMs);
  draftTimers.set(tabId, timer);
}

export function cancelDraftTimer(tabId: number): void {
  const prev = draftTimers.get(tabId);
  if (prev !== undefined) {
    window.clearTimeout(prev);
    draftTimers.delete(tabId);
  }
}

export async function clearDraft(draftId: string): Promise<void> {
  if (!isTauriRuntime() || !draftId) return;
  try {
    await invoke("delete_draft", { id: draftId });
  } catch {
    // ignore
  }
}

export async function loadCrashDrafts(): Promise<DraftEntry[]> {
  if (!isTauriRuntime()) return [];
  try {
    return await invoke<DraftEntry[]>("list_drafts");
  } catch {
    return [];
  }
}
