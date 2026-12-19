// @vitest-environment jsdom
// UI 优化 A+B+C 单测：风格收敛迁移、浅色语法主题挂载、菜单并入工具栏后 a11y 不退化。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { highlightingFor } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { loadSetting, loadSettings, normalizeThemeStyle, persistSetting } from "../settings";
import { editorThemeExtension, lightHighlightStyle } from "../app/editorTheme";
import { initA11y } from "../app/a11y";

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
  document.body.innerHTML = "";
});

describe("风格收敛与老用户迁移", () => {
  it("fluent/geek/未知值映射到极简专业 cpui，editorial 保留", () => {
    expect(normalizeThemeStyle("fluent")).toBe("cpui");
    expect(normalizeThemeStyle("geek")).toBe("cpui");
    expect(normalizeThemeStyle("rainbow")).toBe("cpui");
    expect(normalizeThemeStyle(null)).toBe("cpui");
    expect(normalizeThemeStyle("cpui")).toBe("cpui");
    expect(normalizeThemeStyle("editorial")).toBe("editorial");
  });

  it("存量 fluent/geek 设置读取不报错且不影响其他设置", () => {
    for (const legacy of ["fluent", "geek"]) {
      stubLocalStorage({ stxt_style: legacy, stxt_theme: "dark", stxt_font_size: "16" });
      const s = loadSettings();
      expect(s.themeStyle).toBe("cpui");
      expect(s.isDark).toBe(true);
      expect(s.fontSize).toBe(16);
      expect(loadSetting("themeStyle")).toBe("cpui");
    }
  });

  it("editorial 存量保留；写入时归一化", () => {
    const store = stubLocalStorage({ stxt_style: "editorial" });
    expect(loadSetting("themeStyle")).toBe("editorial");
    persistSetting("themeStyle", "editorial");
    expect(store.get("stxt_style")).toBe("editorial");
    // 即使调用方传入已下线风格，落盘也被归一化为 cpui
    persistSetting("themeStyle", "fluent" as never);
    expect(store.get("stxt_style")).toBe("cpui");
  });
});

describe("浅色语法主题挂载", () => {
  it("浅色扩展为标题/链接/代码等 tag 提供高亮类（不再单色）", () => {
    const state = EditorState.create({
      doc: "# 标题\n[链接](https://example.com) `code`",
      extensions: [editorThemeExtension(false)],
    });
    for (const tag of [tags.heading, tags.link, tags.monospace, tags.keyword, tags.string]) {
      expect(highlightingFor(state, [tag])).toBeTruthy();
    }
    expect(lightHighlightStyle.style([tags.heading])).toBeTruthy();
  });

  it("深色扩展仍提供高亮（oneDark + 中性黑 chrome）", () => {
    const state = EditorState.create({
      doc: "# 标题",
      extensions: [editorThemeExtension(true)],
    });
    expect(highlightingFor(state, [tags.heading])).toBeTruthy();
  });
});

describe("菜单并入工具栏后 a11y 不退化", () => {
  it("menubar 语义、aria-haspopup/expanded 与方向键导航保持", () => {
    document.body.innerHTML = `
      <nav id="toolbar" class="toolbar" aria-label="工具栏">
        <div id="menu-bar" class="menu-bar" role="menubar" aria-label="主菜单">
          <div class="menubar-item" data-menu="file">
            <button class="menubar-trigger" type="button">文件(<u>F</u>)</button>
            <div class="dropdown-menu menubar-dropdown hidden" role="menu">
              <button class="dropdown-item" id="i1" type="button"><span>打开</span><kbd>Ctrl+O</kbd></button>
              <button class="dropdown-item" id="i2" type="button"><span>保存</span><kbd>Ctrl+S</kbd></button>
            </div>
          </div>
        </div>
        <button id="btn-save" title="保存 (Ctrl+S)"><svg></svg></button>
      </nav>`;
    initA11y();
    const trigger = document.querySelector(".menubar-trigger")!;
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById("i1")!.getAttribute("role")).toBe("menuitem");
    expect(document.getElementById("btn-save")!.getAttribute("aria-label")).toBe("保存 (Ctrl+S)");
    const menu = document.querySelector(".menubar-dropdown")!;
    menu.classList.remove("hidden");
    document.getElementById("i1")!.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement?.id).toBe("i2");
  });
});
