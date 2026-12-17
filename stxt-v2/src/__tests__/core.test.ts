import { describe, expect, it } from "vitest";
import {
  buildSaveFilters,
  buildUntitledTitle,
  detectFileTypeFromName,
  isFileTypeId,
  replaceUntitledExtension,
} from "../fileTypes";
import { formatFileSize, isImageFile } from "../imageViewer";
import { highlightCodeBlock } from "../markdownPreview";
import { clampFontSize, clampLineHeight } from "../settings";

describe("fileTypes", () => {
  it("detects file types from filenames and paths", () => {
    expect(detectFileTypeFromName("README.md")).toBe("md");
    expect(detectFileTypeFromName("C:\\src\\app.tsx")).toBe("ts");
    expect(detectFileTypeFromName("/tmp/config.jsonl")).toBe("json");
    expect(detectFileTypeFromName("notes.log")).toBe("txt");
    expect(detectFileTypeFromName("Makefile")).toBe("txt");
    expect(detectFileTypeFromName(null)).toBe("txt");
    expect(isFileTypeId("md")).toBe(true);
    expect(isFileTypeId("exe")).toBe(false);
  });

  it("generates deduplicated untitled tab names and switches extensions", () => {
    expect(buildUntitledTitle("md", [])).toBe("未命名.md");
    expect(buildUntitledTitle("md", ["未命名.md"])).toBe("未命名-2.md");
    expect(buildUntitledTitle("md", ["未命名.md", "未命名-2.md"])).toBe("未命名-3.md");

    expect(replaceUntitledExtension("未命名.txt", "json", [])).toBe("未命名.json");
    expect(replaceUntitledExtension("未命名.txt", "json", ["未命名.json"])).toBe("未命名-2.json");
    expect(replaceUntitledExtension("custom.txt", "md", [])).toBe("custom.txt");
  });

  it("places active filetype first in save filters", () => {
    const filters = buildSaveFilters("ts");
    expect(filters[0].extensions).toContain("ts");
    expect(filters[filters.length - 1].extensions).toEqual(["*"]);
  });
});

describe("markdownPreview highlightCodeBlock", () => {
  it("strictly escapes raw HTML/XSS before syntax highlighting", () => {
    const out = highlightCodeBlock('<img src=x onerror="alert(1)">', "html");
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<script");
    expect(out).toContain("&lt;");
    expect(out).toContain("md-tok-tag");
  });

  it("highlights JS, Rust, JSON, and SQL tokens", () => {
    expect(highlightCodeBlock('const n = 42; // ok', "ts")).toContain("md-tok-keyword");
    expect(highlightCodeBlock('pub fn main() -> Result<(), String>', "rust")).toContain("md-tok-keyword");
    expect(highlightCodeBlock('{"key": true, "num": 12}', "json")).toContain("md-tok-key");
    expect(highlightCodeBlock("SELECT * FROM users -- all", "sql")).toContain("md-tok-comment");
  });
});

describe("settings & imageViewer helpers", () => {
  it("clamps font size and line height to safe ranges", () => {
    expect(clampFontSize(4)).toBe(10);
    expect(clampFontSize(99)).toBe(28);
    expect(clampFontSize(Number.NaN)).toBe(14);
    expect(clampLineHeight(0.5)).toBe(1.35);
    expect(clampLineHeight(5)).toBe(2.1);
    expect(clampLineHeight(1.654)).toBe(1.65);
  });

  it("detects supported image extensions and formats sizes", () => {
    expect(isImageFile("C:\\pics\\photo.WEBP")).toBe(true);
    expect(isImageFile("C:\\pics\\photo.jfif")).toBe(true);
    expect(isImageFile("/tmp/anim.APNG ")).toBe(true);
    expect(isImageFile("/tmp/folder.png/readme")).toBe(false);
    expect(isImageFile("notes.md")).toBe(false);
    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(2048)).toBe("2.0 KB");
    expect(formatFileSize(5 * 1024 * 1024)).toBe("5.00 MB");
  });
});
