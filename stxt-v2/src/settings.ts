// 统一设置层：带版本号的 schema、集中默认值、类型化读写与旧值迁移。
// 存储仍沿用历史的逐 key 形式（stxt_*），与便携存储文件 stxt-store.json 的
// 镜像同步（persistence.ts PORTABLE_KEYS）保持兼容，老用户升级设置不丢。
// 会话（stxt_session）、最近文件、荧光高亮缓存不属于设置，不在此层管理。
import { HIGHLIGHT_COLORS, HighlightColor } from "./highlighter";
import { ImageBgMode } from "./imageViewer";
import { SftpDoubleClickAction, clampSftpConcurrency } from "./sftpTypes";
import {
  READING_FONT_SIZE_DEFAULT,
  READING_WIDTH_DEFAULT,
  clampReadingFontSize,
  clampReadingWidth,
} from "./readingMode";

export const DEFAULT_EDITOR_FONT = '"Cascadia Code", "Microsoft YaHei UI", monospace';

/** 当前设置 schema 版本。新增/变更字段语义时递增并在 migrateSettings 中处理。 */
export const SETTINGS_SCHEMA_VERSION = 2;
export const SETTINGS_VERSION_KEY = "stxt_settings_schema_version";

/** 界面风格（收敛后仅两套）：cpui=极简专业（默认），editorial=纸墨（可选）。
 *  历史 fluent/geek 已下线，老用户存量值在 parse 时映射到 cpui，不报错不丢其他设置。 */
export type ThemeStyle = "cpui" | "editorial";

export function normalizeThemeStyle(raw: string | null | undefined): ThemeStyle {
  return raw === "editorial" ? "editorial" : "cpui";
}

export interface AppSettings {
  isDark: boolean;
  themeStyle: ThemeStyle;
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
  /** 阅读模式正文字号（px） */
  readingFontSize: number;
  /** 阅读模式版心宽度（px） */
  readingWidth: number;
  /** 进入阅读模式时是否同时窗口全屏 */
  readingFullscreen: boolean;
}

export type SettingKey = keyof AppSettings;

interface SettingField<T> {
  /** localStorage / 便携存储中的历史 key，保持不变以兼容旧数据。 */
  storageKey: string;
  defaultValue: T;
  /** 原始字符串 -> 类型化值；缺失或损坏时回退默认值。 */
  parse: (raw: string | null) => T;
  serialize: (value: T) => string;
}

export function clampFontSize(val: number): number {
  return Math.max(10, Math.min(28, Number.isFinite(val) ? Math.round(val) : 14));
}

export function clampLineHeight(val: number): number {
  const n = Number.isFinite(val) ? val : 1.65;
  return Math.max(1.35, Math.min(2.1, Number(n.toFixed(2))));
}

const boolField = (
  storageKey: string,
  defaultValue: boolean
): SettingField<boolean> => ({
  storageKey,
  defaultValue,
  // 历史语义：默认 true 的项仅 "false" 为假；默认 false 的项仅 "true" 为真。
  parse: (raw) => (defaultValue ? raw !== "false" : raw === "true"),
  serialize: (v) => String(v),
});

const stringField = (
  storageKey: string,
  defaultValue: string
): SettingField<string> => ({
  storageKey,
  defaultValue,
  parse: (raw) => raw || defaultValue,
  serialize: (v) => v,
});

function parseFontFamily(raw: string | null): string {
  const fontFamily = raw || DEFAULT_EDITOR_FONT;
  // 历史迁移：已移除的内置字体回退到默认字体。
  if (fontFamily.includes("Maple Mono CN") || fontFamily.includes("OpenMono Nerd")) {
    return DEFAULT_EDITOR_FONT;
  }
  return fontFamily;
}

export const SETTINGS_SCHEMA: { [K in SettingKey]: SettingField<AppSettings[K]> } = {
  isDark: {
    storageKey: "stxt_theme",
    defaultValue: false,
    parse: (raw) => raw === "dark",
    serialize: (v) => (v ? "dark" : "light"),
  },
  themeStyle: {
    storageKey: "stxt_style",
    defaultValue: "cpui",
    // fluent/geek/未知值 -> cpui（极简专业）；editorial 保留
    parse: (raw) => normalizeThemeStyle(raw),
    serialize: (v) => normalizeThemeStyle(v),
  },
  wordWrap: boolField("stxt_word_wrap", false),
  showToc: boolField("stxt_show_toc", false),
  fontSize: {
    storageKey: "stxt_font_size",
    defaultValue: 14,
    parse: (raw) => clampFontSize(Number(raw || "14")),
    serialize: (v) => String(clampFontSize(v)),
  },
  fontFamily: {
    storageKey: "stxt_font_family",
    defaultValue: DEFAULT_EDITOR_FONT,
    parse: parseFontFamily,
    serialize: (v) => v,
  },
  lineHeight: {
    storageKey: "stxt_line_height",
    defaultValue: 1.65,
    parse: (raw) => clampLineHeight(Number(raw || "1.65")),
    serialize: (v) => String(clampLineHeight(v)),
  },
  restoreSession: boolField("stxt_restore_session", true),
  mdDefaultReader: boolField("stxt_md_reader", true),
  autoSave: boolField("stxt_autosave", false),
  autoSaveDelayMs: {
    storageKey: "stxt_autosave_delay",
    defaultValue: 800,
    parse: (raw) => {
      const n = Number(raw || "800");
      return Number.isFinite(n) && n >= 300 ? n : 800;
    },
    serialize: (v) => String(v),
  },
  defaultEncoding: stringField("stxt_default_encoding", "UTF-8"),
  defaultImageBg: {
    storageKey: "stxt_image_bg",
    defaultValue: "checker",
    parse: (raw) =>
      raw === "dark" || raw === "light" || raw === "checker" ? raw : "checker",
    serialize: (v) => v,
  },
  updateRouteMode: stringField("stxt_update_route", "auto"),
  highlightColor: {
    storageKey: "stxt_hl_color",
    defaultValue: "cyan",
    parse: (raw) =>
      raw && raw in HIGHLIGHT_COLORS ? (raw as HighlightColor) : "cyan",
    serialize: (v) => v,
  },
  sftpDoubleClickAction: {
    storageKey: "stxt_sftp_dblclick",
    defaultValue: "open",
    parse: (raw) => (raw === "transfer" ? "transfer" : "open"),
    serialize: (v) => v,
  },
  sftpMaxConcurrency: {
    storageKey: "stxt_sftp_concurrency",
    defaultValue: 3,
    parse: (raw) => clampSftpConcurrency(Number(raw || "3")),
    serialize: (v) => String(clampSftpConcurrency(v)),
  },
  sftpShowHidden: boolField("stxt_sftp_show_hidden", false),
  // schema v2 新增：阅读模式三项。旧数据缺失时 parse 回退默认值，不迁移不丢设置。
  readingFontSize: {
    storageKey: "stxt_reading_font_size",
    defaultValue: READING_FONT_SIZE_DEFAULT,
    parse: (raw) => clampReadingFontSize(raw === null ? NaN : Number(raw)),
    serialize: (v) => String(clampReadingFontSize(v)),
  },
  readingWidth: {
    storageKey: "stxt_reading_width",
    defaultValue: READING_WIDTH_DEFAULT,
    parse: (raw) => clampReadingWidth(raw === null ? NaN : Number(raw)),
    serialize: (v) => String(clampReadingWidth(v)),
  },
  readingFullscreen: boolField("stxt_reading_fullscreen", false),
};

export const DEFAULT_SETTINGS: AppSettings = Object.fromEntries(
  (Object.keys(SETTINGS_SCHEMA) as SettingKey[]).map((k) => [
    k,
    SETTINGS_SCHEMA[k].defaultValue,
  ])
) as unknown as AppSettings;

/** 设置层管理的全部存储 key（含版本 key），供便携存储同步使用。 */
export const SETTINGS_STORAGE_KEYS: readonly string[] = [
  ...Object.values(SETTINGS_SCHEMA).map((f) => f.storageKey),
  SETTINGS_VERSION_KEY,
];

function readRaw(storageKey: string): string | null {
  try {
    return localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

/**
 * 一次性迁移：无版本标记（旧版数据）时只盖版本戳，不重写各设置 key，
 * 避免启动早期（便携存储 hydrate 之前）覆盖已有数据；各字段的归一化
 * 由 parse 在读取时完成。未来版本变更在此按 fromVersion 分支处理。
 */
export function migrateSettings(): void {
  const raw = readRaw(SETTINGS_VERSION_KEY);
  const fromVersion = raw === null ? 0 : Number(raw);
  if (fromVersion === SETTINGS_SCHEMA_VERSION) return;
  try {
    localStorage.setItem(SETTINGS_VERSION_KEY, String(SETTINGS_SCHEMA_VERSION));
  } catch {
    // ignore storage quota errors
  }
}

export function loadSetting<K extends SettingKey>(key: K): AppSettings[K] {
  const field = SETTINGS_SCHEMA[key];
  return field.parse(readRaw(field.storageKey));
}

export function loadSettings(): AppSettings {
  migrateSettings();
  const out = {} as AppSettings;
  for (const key of Object.keys(SETTINGS_SCHEMA) as SettingKey[]) {
    // 逐字段 parse，损坏值各自回退默认值，不影响其他设置。
    (out as unknown as Record<string, unknown>)[key] = loadSetting(key);
  }
  return out;
}

/** 类型化单项写入；替代散落的 localStorage.setItem("stxt_*", ...)。 */
export function persistSetting<K extends SettingKey>(key: K, value: AppSettings[K]): void {
  const field = SETTINGS_SCHEMA[key];
  try {
    localStorage.setItem(field.storageKey, field.serialize(value));
    localStorage.setItem(SETTINGS_VERSION_KEY, String(SETTINGS_SCHEMA_VERSION));
  } catch {
    // ignore storage quota errors
  }
}

export function persistSettings(s: AppSettings): void {
  try {
    for (const key of Object.keys(SETTINGS_SCHEMA) as SettingKey[]) {
      const field = SETTINGS_SCHEMA[key];
      localStorage.setItem(field.storageKey, field.serialize(s[key] as never));
    }
    localStorage.setItem(SETTINGS_VERSION_KEY, String(SETTINGS_SCHEMA_VERSION));
  } catch {
    // ignore storage quota errors
  }
}
