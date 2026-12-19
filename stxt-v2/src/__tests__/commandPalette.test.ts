import { describe, expect, it } from "vitest";
import { fuzzyFilter, fuzzyScore } from "../app/commandPalette";

describe("fuzzyScore", () => {
  it("空 query 返回 0，未匹配返回 null", () => {
    expect(fuzzyScore("", "保存")).toBe(0);
    expect(fuzzyScore("  ", "保存")).toBe(0);
    expect(fuzzyScore("xyz", "保存文件")).toBeNull();
    expect(fuzzyScore("存保", "保存")).toBeNull(); // 顺序不可逆
  });

  it("子序列匹配：中文与英文均可跨字命中", () => {
    expect(fuzzyScore("保文", "保存文件")).not.toBeNull();
    expect(fuzzyScore("sva", "save all")).not.toBeNull();
    expect(fuzzyScore("SAVE", "save all")).not.toBeNull(); // 大小写不敏感
  });

  it("连续命中与开头命中得分更高", () => {
    const exact = fuzzyScore("save", "save")!;
    const scattered = fuzzyScore("save", "s a v e")!;
    const late = fuzzyScore("save", "xxsave")!;
    expect(exact).toBeGreaterThan(scattered);
    expect(exact).toBeGreaterThan(late);
  });

  it("词首命中优于词中命中", () => {
    const wordStart = fuzzyScore("all", "save all")!;
    const midWord = fuzzyScore("all", "small")!;
    expect(wordStart).toBeGreaterThan(midWord);
  });
});

describe("fuzzyFilter", () => {
  const commands = [
    { title: "保存", search: "保存 文件 save" },
    { title: "全部保存", search: "全部保存 文件 save all" },
    { title: "打开文件", search: "打开文件 文件 open" },
    { title: "切换自动保存", search: "切换自动保存 文件 autosave" },
  ];

  it("空 query 保持原序", () => {
    expect(fuzzyFilter("", commands, (c) => c.search)).toEqual(commands);
  });

  it("按相关度排序：精确标题优先", () => {
    const result = fuzzyFilter("保存", commands, (c) => c.search);
    expect(result[0].title).toBe("保存");
    expect(result.map((c) => c.title)).not.toContain("打开文件");
  });

  it("英文关键词可命中中文命令", () => {
    const result = fuzzyFilter("autosave", commands, (c) => c.search);
    expect(result.map((c) => c.title)).toEqual(["切换自动保存"]);
  });
});
