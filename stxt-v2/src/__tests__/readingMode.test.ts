import { describe, expect, it, vi } from "vitest";
import {
  clampReadingFontSize,
  clampReadingWidth,
  extractHeadingLines,
  headingIndexForLine,
  lineForReadingExit,
  lineRatio,
  readingProgress,
  scrollTopForRatio,
} from "../readingMode";
import { loadSettings } from "../settings";

describe("reading mode pure logic", () => {
  it("字号/版心钳制与损坏值回退默认", () => {
    expect(clampReadingFontSize(16)).toBe(16);
    expect(clampReadingFontSize(10)).toBe(14);
    expect(clampReadingFontSize(30)).toBe(22);
    expect(clampReadingFontSize(NaN)).toBe(16);
    expect(clampReadingWidth(760)).toBe(760);
    expect(clampReadingWidth(763)).toBe(760);
    expect(clampReadingWidth(400)).toBe(640);
    expect(clampReadingWidth(2000)).toBe(960);
    expect(clampReadingWidth(NaN)).toBe(760);
  });

  it("阅读进度与比例滚动互逆、不足一屏视为读完", () => {
    expect(readingProgress(0, 1000, 500)).toBe(0);
    expect(readingProgress(250, 1000, 500)).toBe(0.5);
    expect(readingProgress(9999, 1000, 500)).toBe(1);
    expect(readingProgress(0, 400, 500)).toBe(1);
    expect(scrollTopForRatio(0.5, 1000, 500)).toBe(250);
    expect(scrollTopForRatio(2, 1000, 500)).toBe(500);
    expect(lineRatio(1, 101)).toBe(0);
    expect(lineRatio(51, 101)).toBe(0.5);
    expect(lineRatio(101, 101)).toBe(1);
  });

  it("标题行提取跳过围栏代码块，h5+ 不计入大纲", () => {
    const text = [
      "# 标题一",
      "正文",
      "```md",
      "# 代码里的井号",
      "```",
      "## 标题二 ##",
      "##### 五级标题",
      "### 标题三",
    ].join("\n");
    const headings = extractHeadingLines(text);
    expect(headings.map((h) => [h.line, h.level, h.text])).toEqual([
      [1, 1, "标题一"],
      [6, 2, "标题二"],
      [8, 3, "标题三"],
    ]);
    expect(headingIndexForLine(headings, 1)).toBe(0);
    expect(headingIndexForLine(headings, 5)).toBe(0);
    expect(headingIndexForLine(headings, 7)).toBe(1);
    expect(headingIndexForLine([], 10)).toBe(-1);
  });

  it("退出定位：越过标题取标题行，未越过按比例估算", () => {
    const headings = extractHeadingLines("# A\n\n## B\n\n## C");
    // 标题偏移 0/400/900，滚动到 500 已越过 B
    expect(lineForReadingExit(headings, [0, 400, 900], 500, 0.4, 5)).toBe(3);
    // 无标题时按比例
    expect(lineForReadingExit([], [], 0, 0.5, 101)).toBe(51);
    expect(lineForReadingExit([], [], 0, 1, 101)).toBe(101);
  });

  it("设置 schema v2：旧数据无阅读三项时回退默认，存量值钳制读取", () => {
    const store = new Map<string, string>([["stxt_theme", "dark"]]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
    });
    const s = loadSettings();
    expect(s.readingFontSize).toBe(16);
    expect(s.readingWidth).toBe(760);
    expect(s.readingFullscreen).toBe(false);
    expect(s.isDark).toBe(true);

    store.set("stxt_reading_font_size", "99");
    store.set("stxt_reading_width", "wide");
    store.set("stxt_reading_fullscreen", "true");
    const s2 = loadSettings();
    expect(s2.readingFontSize).toBe(22);
    expect(s2.readingWidth).toBe(760);
    expect(s2.readingFullscreen).toBe(true);
    vi.unstubAllGlobals();
  });
});
