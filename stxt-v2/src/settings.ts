import { HIGHLIGHT_COLORS, HighlightColor } from "./highlighter";
import { ImageBgMode } from "./imageViewer";
import { SftpDoubleClickAction, clampSftpConcurrency } from "./sftpTypes";

export const DEFAULT_EDITOR_FONT = '"Cascadia Code", "Microsoft YaHei UI", monospace';

export interface AppSettings {
  isDark: boolean;
  themeStyle: string;
  wordWrap: boolean;
  showToc: boolean;
  fontSize: number;
  fontFamily: string;
  lineHeight: number;
  restoreSession: boolean;
  mdDefaultReader: boolean;
  autoSave: boolean;
  autoSaveDelayMs: number;
  defaultEncoding: string;
  defaultImageBg: ImageBgMode;
  updateRouteMode: string;
  highlightColor: HighlightColor;
  sftpDoubleClickAction: SftpDoubleClickAction;
  sftpMaxConcurrency: number;
  sftpShowHidden: boolean;
}

const STORAGE_KEYS = {
  theme: "stxt_theme",
  style: "stxt_style",
  wordWrap: "stxt_word_wrap",
  showToc: "stxt_show_toc",
  fontSize: "stxt_font_size",
  fontFamily: "stxt_font_family",
  lineHeight: "stxt_line_height",
  restoreSession: "stxt_restore_session",
  mdReader: "stxt_md_reader",
  autoSave: "stxt_autosave",
  autoSaveDelay: "stxt_autosave_delay",
  defaultEncoding: "stxt_default_encoding",
  imageBg: "stxt_image_bg",
  updateRoute: "stxt_update_route",
  hlColor: "stxt_hl_color",
  sftpDoubleClick: "stxt_sftp_dblclick",
  sftpConcurrency: "stxt_sftp_concurrency",
  sftpShowHidden: "stxt_sftp_show_hidden",
} as const;

export function clampFontSize(val: number): number {
  return Math.max(10, Math.min(28, Number.isFinite(val) ? Math.round(val) : 14));
}

export function clampLineHeight(val: number): number {
  const n = Number.isFinite(val) ? val : 1.65;
  return Math.max(1.35, Math.min(2.1, Number(n.toFixed(2))));
}

export function loadSettings(): AppSettings {
  let fontFamily = localStorage.getItem(STORAGE_KEYS.fontFamily) || DEFAULT_EDITOR_FONT;
  if (fontFamily.includes("Maple Mono CN") || fontFamily.includes("OpenMono Nerd")) {
    fontFamily = DEFAULT_EDITOR_FONT;
  }

  const rawBg = localStorage.getItem(STORAGE_KEYS.imageBg);
  const defaultImageBg: ImageBgMode =
    rawBg === "dark" || rawBg === "light" || rawBg === "checker" ? rawBg : "checker";

  const rawHl = localStorage.getItem(STORAGE_KEYS.hlColor) as HighlightColor | null;
  const highlightColor: HighlightColor =
    rawHl && rawHl in HIGHLIGHT_COLORS ? rawHl : "cyan";

  const rawDelay = Number(localStorage.getItem(STORAGE_KEYS.autoSaveDelay) || "800");
  const autoSaveDelayMs = Number.isFinite(rawDelay) && rawDelay >= 300 ? rawDelay : 800;

  const rawSftpDbl = localStorage.getItem(STORAGE_KEYS.sftpDoubleClick);
  const sftpDoubleClickAction: SftpDoubleClickAction =
    rawSftpDbl === "transfer" ? "transfer" : "open";
  const sftpMaxConcurrency = clampSftpConcurrency(
    Number(localStorage.getItem(STORAGE_KEYS.sftpConcurrency) || "3")
  );
  const sftpShowHidden = localStorage.getItem(STORAGE_KEYS.sftpShowHidden) === "true";

  return {
    isDark: localStorage.getItem(STORAGE_KEYS.theme) === "dark",
    themeStyle: localStorage.getItem(STORAGE_KEYS.style) || "cpui",
    wordWrap: localStorage.getItem(STORAGE_KEYS.wordWrap) === "true",
    showToc: localStorage.getItem(STORAGE_KEYS.showToc) === "true",
    fontSize: clampFontSize(Number(localStorage.getItem(STORAGE_KEYS.fontSize) || "14")),
    fontFamily,
    lineHeight: clampLineHeight(Number(localStorage.getItem(STORAGE_KEYS.lineHeight) || "1.65")),
    restoreSession: localStorage.getItem(STORAGE_KEYS.restoreSession) !== "false",
    mdDefaultReader: localStorage.getItem(STORAGE_KEYS.mdReader) !== "false",
    autoSave: localStorage.getItem(STORAGE_KEYS.autoSave) === "true",
    autoSaveDelayMs,
    defaultEncoding: localStorage.getItem(STORAGE_KEYS.defaultEncoding) || "UTF-8",
    defaultImageBg,
    updateRouteMode: localStorage.getItem(STORAGE_KEYS.updateRoute) || "auto",
    highlightColor,
    sftpDoubleClickAction,
    sftpMaxConcurrency,
    sftpShowHidden,
  };
}

export function persistSettings(s: AppSettings): void {
  try {
    localStorage.setItem(STORAGE_KEYS.theme, s.isDark ? "dark" : "light");
    localStorage.setItem(STORAGE_KEYS.style, s.themeStyle);
    localStorage.setItem(STORAGE_KEYS.wordWrap, String(s.wordWrap));
    localStorage.setItem(STORAGE_KEYS.showToc, String(s.showToc));
    localStorage.setItem(STORAGE_KEYS.fontSize, String(s.fontSize));
    localStorage.setItem(STORAGE_KEYS.fontFamily, s.fontFamily);
    localStorage.setItem(STORAGE_KEYS.lineHeight, String(s.lineHeight));
    localStorage.setItem(STORAGE_KEYS.restoreSession, String(s.restoreSession));
    localStorage.setItem(STORAGE_KEYS.mdReader, String(s.mdDefaultReader));
    localStorage.setItem(STORAGE_KEYS.autoSave, String(s.autoSave));
    localStorage.setItem(STORAGE_KEYS.autoSaveDelay, String(s.autoSaveDelayMs));
    localStorage.setItem(STORAGE_KEYS.defaultEncoding, s.defaultEncoding);
    localStorage.setItem(STORAGE_KEYS.imageBg, s.defaultImageBg);
    localStorage.setItem(STORAGE_KEYS.updateRoute, s.updateRouteMode);
    localStorage.setItem(STORAGE_KEYS.hlColor, s.highlightColor);
    localStorage.setItem(STORAGE_KEYS.sftpDoubleClick, s.sftpDoubleClickAction);
    localStorage.setItem(STORAGE_KEYS.sftpConcurrency, String(clampSftpConcurrency(s.sftpMaxConcurrency)));
    localStorage.setItem(STORAGE_KEYS.sftpShowHidden, String(s.sftpShowHidden));
  } catch {
    // ignore storage quota errors
  }
}
