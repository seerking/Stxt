// 便携存储 / 崩溃草稿 command 的类型化封装（storage.rs）。
import { invoke } from "@tauri-apps/api/core";
import type { DataDirInfo, DraftEntry } from "./types";

/** 当前前端未调用，保留封装与 Rust command 对齐。 */
export function getDataDirInfo(): Promise<DataDirInfo> {
  return invoke<DataDirInfo>("get_data_dir_info");
}

/** Rust 返回 Option<serde_json::Value>：无存储文件时为 null。 */
export function loadAppStore(): Promise<Record<string, unknown> | null> {
  return invoke<Record<string, unknown> | null>("load_app_store");
}

export function saveAppStore(store: Record<string, string>): Promise<void> {
  return invoke<void>("save_app_store", { store });
}

export function saveDraft(draft: DraftEntry): Promise<void> {
  return invoke<void>("save_draft", { draft });
}

export function deleteDraft(id: string): Promise<void> {
  return invoke<void>("delete_draft", { id });
}

export function listDrafts(): Promise<DraftEntry[]> {
  return invoke<DraftEntry[]>("list_drafts");
}
