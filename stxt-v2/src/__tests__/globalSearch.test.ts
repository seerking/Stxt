import { describe, expect, it } from "vitest";
import {
  flattenMatches,
  parentDirOf,
  previewSegments,
  summarizeResult,
} from "../app/globalSearch";
import type { SearchResult } from "../ipc/types";

const result: SearchResult = {
  files: [
    {
      path: "C:\\notes\\a.md",
      relative_path: "a.md",
      matches: [
        {
          line: 3,
          column: 5,
          end_column: 10,
          preview: "say hello world",
          preview_match_start: 4,
          preview_match_end: 9,
        },
      ],
    },
    {
      path: "C:\\notes\\sub\\b.txt",
      relative_path: "sub/b.txt",
      matches: [
        {
          line: 1,
          column: 1,
          end_column: 6,
          preview: "hello",
          preview_match_start: 0,
          preview_match_end: 5,
        },
        {
          line: 2,
          column: 2,
          end_column: 7,
          preview: "xhello",
          preview_match_start: 1,
          preview_match_end: 6,
        },
      ],
    },
  ],
  total_matches: 3,
  total_files: 2,
  scanned_files: 10,
  skipped_files: 2,
  truncated: false,
  cancelled: false,
  elapsed_ms: 12,
};

describe("globalSearch pure helpers", () => {
  it("parentDirOf 处理 Windows 与 posix 路径", () => {
    expect(parentDirOf("C:\\notes\\a.md")).toBe("C:\\notes");
    expect(parentDirOf("/home/u/a.md")).toBe("/home/u");
    expect(parentDirOf("a.md")).toBeNull();
    expect(parentDirOf(null)).toBeNull();
    expect(parentDirOf(undefined)).toBeNull();
  });

  it("flattenMatches 按文件顺序展平", () => {
    const flat = flattenMatches(result);
    expect(flat).toHaveLength(3);
    expect(flat[0].file.relative_path).toBe("a.md");
    expect(flat[2].match.line).toBe(2);
    expect(flattenMatches(null)).toEqual([]);
  });

  it("previewSegments 按字符偏移切分（含中文）", () => {
    expect(previewSegments(result.files[0].matches[0])).toEqual([
      "say ",
      "hello",
      " world",
    ]);
    expect(
      previewSegments({
        line: 1,
        column: 3,
        end_column: 5,
        preview: "你好世界呀",
        preview_match_start: 2,
        preview_match_end: 4,
      })
    ).toEqual(["你好", "世界", "呀"]);
  });

  it("summarizeResult 汇总计数与截断提示", () => {
    expect(summarizeResult(result)).toContain("2 个文件 · 3 处匹配");
    expect(summarizeResult(result)).toContain("跳过 2");
    expect(summarizeResult({ ...result, truncated: true })).toContain("已截断");
    expect(summarizeResult({ ...result, cancelled: true })).toContain("已取消");
  });
});
