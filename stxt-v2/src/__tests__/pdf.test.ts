import { describe, expect, it } from "vitest";
import {
  clampPage,
  clampScale,
  createDefaultPdfData,
  findTextMatches,
  fitWidthScale,
  isPdfFile,
  parsePageInput,
  stepZoom,
} from "../pdfFile";

describe("isPdfFile", () => {
  it("按扩展名识别（大小写不敏感）", () => {
    expect(isPdfFile("C:\\docs\\a.pdf")).toBe(true);
    expect(isPdfFile("/home/u/B.PDF")).toBe(true);
    expect(isPdfFile("a.pdf.txt")).toBe(false);
    expect(isPdfFile("pdf")).toBe(false);
    expect(isPdfFile(null, "x.pdf")).toBe(true);
    expect(isPdfFile(null)).toBe(false);
  });
});

describe("页码与缩放纯逻辑", () => {
  it("clampPage 夹在 [1, numPages]", () => {
    expect(clampPage(0, 10)).toBe(1);
    expect(clampPage(99, 10)).toBe(10);
    expect(clampPage(3.7, 10)).toBe(3);
    expect(clampPage(NaN, 10)).toBe(1);
  });
  it("parsePageInput 只接受纯数字", () => {
    expect(parsePageInput(" 5 ", 10)).toBe(5);
    expect(parsePageInput("50", 10)).toBe(10);
    expect(parsePageInput("a", 10)).toBeNull();
    expect(parsePageInput("", 10)).toBeNull();
    expect(parsePageInput("-1", 10)).toBeNull();
  });
  it("stepZoom 按预设档位步进", () => {
    expect(stepZoom(1, 1)).toBe(1.25);
    expect(stepZoom(1, -1)).toBe(0.75);
    expect(stepZoom(1.1, 1)).toBe(1.25);
    expect(stepZoom(3, 1)).toBe(4);
    expect(stepZoom(0.5, -1)).toBe(0.25);
  });
  it("clampScale 与 fitWidthScale", () => {
    expect(clampScale(10)).toBe(4);
    expect(clampScale(0)).toBe(1);
    expect(fitWidthScale(643, 595)).toBeCloseTo(1, 5);
    expect(fitWidthScale(100, 595)).toBe(0.25);
    expect(fitWidthScale(0, 595)).toBe(1);
  });
  it("默认标签数据为适应宽度第 1 页", () => {
    const d = createDefaultPdfData();
    expect(d.fitWidth).toBe(true);
    expect(d.page).toBe(1);
    expect(d.numPages).toBe(0);
  });
});

describe("findTextMatches", () => {
  const pages = ["Hello world, hello PDF", "第二页 hello 世界\nHello again"];
  it("大小写不敏感、跨页计数", () => {
    const m = findTextMatches(pages, "hello");
    expect(m).toHaveLength(4);
    expect(m[0]).toEqual({ page: 1, start: 0, end: 5 });
    expect(m[3].page).toBe(2);
  });
  it("中文匹配", () => {
    expect(findTextMatches(pages, "世界")).toHaveLength(1);
  });
  it("查询空白匹配任意连续空白", () => {
    expect(findTextMatches(["a  b\nc"], "a b")).toHaveLength(1);
  });
  it("正则元字符按字面处理，空查询无结果", () => {
    expect(findTextMatches(["a.b axb"], "a.b")).toHaveLength(1);
    expect(findTextMatches(pages, "  ")).toHaveLength(0);
    expect(findTextMatches(pages, "不存在")).toHaveLength(0);
  });
});
