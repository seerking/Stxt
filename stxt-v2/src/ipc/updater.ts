// 自动更新 command 的类型化封装（updater.rs）。
import { invoke } from "@tauri-apps/api/core";
import type { UpdateInfo } from "./types";

export function checkUpdate(): Promise<UpdateInfo> {
  return invoke<UpdateInfo>("check_update");
}

export function getPendingUpdateProgress(downloadUrl: string): Promise<number> {
  return invoke<number>("get_pending_update_progress", { downloadUrl });
}

export function pauseUpdate(): Promise<void> {
  return invoke<void>("pause_update");
}

export function cancelUpdate(): Promise<void> {
  return invoke<void>("cancel_update");
}

/**
 * expectedSize/routeMode 为 Rust Option：调用方现传具体值（大小未知时传 0），
 * 保持原有传参语义不变。
 */
export function installUpdate(
  downloadUrl: string,
  expectedSize: number,
  routeMode: string
): Promise<string> {
  return invoke<string>("install_update", { downloadUrl, expectedSize, routeMode });
}
