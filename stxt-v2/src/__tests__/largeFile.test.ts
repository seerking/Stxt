import { describe, expect, it } from "vitest";
import {
  HUGE_FILE_BYTES,
  HUGE_FILE_LINES,
  LARGE_FILE_BYTES,
  LARGE_FILE_LINES,
  classifyLargeFile,
  countLines,
  formatBytes,
  inspectLargeFile,
  isLargeFile,
  largeFileNotice,
  largeFilePolicy,
} from "../largeFile";

describe("largeFile classify", () => {
  it("normal below both thresholds (boundary inclusive)", () => {
    expect(classifyLargeFile(0, 1)).toBe("normal");
    expect(classifyLargeFile(LARGE_FILE_BYTES, LARGE_FILE_LINES)).toBe("normal");
  });

  it("large by bytes or by lines", () => {
    expect(classifyLargeFile(LARGE_FILE_BYTES + 1, 10)).toBe("large");
    expect(classifyLargeFile(1024, LARGE_FILE_LINES + 1)).toBe("large");
    expect(classifyLargeFile(HUGE_FILE_BYTES, HUGE_FILE_LINES)).toBe("large");
  });

  it("huge by bytes or by lines", () => {
    expect(classifyLargeFile(HUGE_FILE_BYTES + 1, 10)).toBe("huge");
    expect(classifyLargeFile(1024, HUGE_FILE_LINES + 1)).toBe("huge");
  });
});

describe("largeFile policy", () => {
  it("normal keeps everything enabled", () => {
    const p = largeFilePolicy("normal");
    expect(p.preview).toBe("auto");
    expect(p.syntaxHighlight && p.wordWrap && p.draftPersist && p.autoSave).toBe(true);
    expect(p.confirmOpen).toBe(false);
  });

  it("large degrades preview to manual and disables full-text persistence", () => {
    const p = largeFilePolicy("large");
    expect(p.preview).toBe("manual");
    expect(p.syntaxHighlight).toBe(false);
    expect(p.wordWrap).toBe(false);
    expect(p.draftPersist).toBe(false);
    expect(p.autoSave).toBe(false);
    expect(p.highlightPersist).toBe(false);
    expect(p.confirmOpen).toBe(false);
  });

  it("huge disables preview and requires open confirmation", () => {
    const p = largeFilePolicy("huge");
    expect(p.preview).toBe("disabled");
    expect(p.confirmOpen).toBe(true);
    expect(p.draftPersist).toBe(false);
  });
});

describe("largeFile inspect/countLines", () => {
  it("counts lines without trailing-newline inflation", () => {
    expect(countLines("")).toBe(1);
    expect(countLines("a")).toBe(1);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("a\nb\n")).toBe(2);
    expect(countLines("a\r\nb\r\nc")).toBe(3);
  });

  it("uses max of disk size and content length", () => {
    const info = inspectLargeFile("hello", LARGE_FILE_BYTES + 5);
    expect(info.level).toBe("large");
    expect(info.sizeBytes).toBe(LARGE_FILE_BYTES + 5);
    expect(isLargeFile(info)).toBe(true);
    expect(isLargeFile(inspectLargeFile("hi", 2))).toBe(false);
    expect(isLargeFile(undefined)).toBe(false);
  });

  it("many short lines trigger large by line count", () => {
    const content = "x\n".repeat(LARGE_FILE_LINES + 1);
    expect(inspectLargeFile(content).level).toBe("large");
  });
});

describe("largeFile format/notice", () => {
  it("formats bytes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });

  it("notice names degraded features and manual save", () => {
    const large = largeFileNotice({ level: "large", sizeBytes: 3 * 1024 * 1024, lineCount: 60000 });
    expect(large).toContain("大文件模式");
    expect(large).toContain("手动保存");
    const huge = largeFileNotice({ level: "huge", sizeBytes: 50 * 1024 * 1024, lineCount: 900000 });
    expect(huge).toContain("超大文件模式");
    expect(huge).toContain("禁用 Markdown 预览");
  });
});
