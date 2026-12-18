import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  SETTINGS_SCHEMA_VERSION,
  SETTINGS_VERSION_KEY,
  loadSetting,
  loadSettings,
  persistSetting,
  persistSettings,
} from "../settings";

function stubLocalStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  });
  return store;
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("settings schema", () => {
  it("空存储时全部回退默认值并盖版本戳", () => {
    const store = stubLocalStorage();
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(store.get(SETTINGS_VERSION_KEY)).toBe(String(SETTINGS_SCHEMA_VERSION));
  });

  it("旧版逐 key 数据原样迁移读取，不重写设置 key", () => {
    const store = stubLocalStorage({
      stxt_theme: "dark",
      stxt_font_size: "18",
      stxt_word_wrap: "true",
      stxt_restore_session: "false",
      stxt_hl_color: "pink",
      stxt_sftp_concurrency: "5",
    });
    const s = loadSettings();
    expect(s.isDark).toBe(true);
    expect(s.fontSize).toBe(18);
    expect(s.wordWrap).toBe(true);
    expect(s.restoreSession).toBe(false);
    expect(s.sftpMaxConcurrency).toBe(5);
    // 迁移只加版本戳，旧 key 值保持不变
    expect(store.get("stxt_theme")).toBe("dark");
    expect(store.get(SETTINGS_VERSION_KEY)).toBe(String(SETTINGS_SCHEMA_VERSION));
  });

  it("损坏值逐项回退默认值，不影响其他设置", () => {
    stubLocalStorage({
      stxt_font_size: "not-a-number",
      stxt_line_height: "99",
      stxt_autosave_delay: "10",
      stxt_image_bg: "rainbow",
      stxt_hl_color: "ultraviolet",
      stxt_sftp_dblclick: "explode",
      stxt_theme: "dark",
    });
    const s = loadSettings();
    expect(s.fontSize).toBe(DEFAULT_SETTINGS.fontSize);
    expect(s.lineHeight).toBe(2.1); // clamp 上限
    expect(s.autoSaveDelayMs).toBe(800);
    expect(s.defaultImageBg).toBe("checker");
    expect(s.highlightColor).toBe("cyan");
    expect(s.sftpDoubleClickAction).toBe("open");
    expect(s.isDark).toBe(true);
  });

  it("历史字体迁移到默认字体", () => {
    stubLocalStorage({ stxt_font_family: '"Maple Mono CN", monospace' });
    expect(loadSetting("fontFamily")).toBe(DEFAULT_SETTINGS.fontFamily);
  });

  it("persistSetting 类型化单项写入并盖版本戳", () => {
    const store = stubLocalStorage();
    persistSetting("isDark", true);
    persistSetting("showToc", false);
    persistSetting("fontSize", 99);
    expect(store.get("stxt_theme")).toBe("dark");
    expect(store.get("stxt_show_toc")).toBe("false");
    expect(store.get("stxt_font_size")).toBe("28"); // clamp
    expect(store.get(SETTINGS_VERSION_KEY)).toBe(String(SETTINGS_SCHEMA_VERSION));
    expect(loadSetting("isDark")).toBe(true);
  });

  it("persistSettings 与 loadSettings 往返一致", () => {
    stubLocalStorage();
    const s = { ...DEFAULT_SETTINGS, isDark: true, fontSize: 16, wordWrap: true };
    persistSettings(s);
    expect(loadSettings()).toEqual(s);
  });
});
