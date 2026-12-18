// 无状态小工具，各模块直接 import。
import type { EolMode } from "./types";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function normalizePathKey(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

export function defaultEolForPlatform(): EolMode {
  return navigator.platform.toLowerCase().includes("win") ? "CRLF" : "LF";
}

export function resolveEol(raw: string | undefined): EolMode {
  return raw?.toUpperCase() === "LF" ? "LF" : raw?.toUpperCase() === "CRLF" ? "CRLF" : defaultEolForPlatform();
}
