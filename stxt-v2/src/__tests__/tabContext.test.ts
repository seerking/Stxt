import { describe, expect, it } from "vitest";
import {
  pushClosedTab,
  tabCopyPath,
  tabFileName,
  tabMenuAvailability,
  toClosedEntry,
} from "../tabContext";
import type { ClosedTabEntry } from "../tabContext";

const local = { kind: "text" as const, title: "a.md", path: "C:\\notes\\a.md" };
const remote = {
  kind: "text" as const,
  title: "b.txt",
  path: "sftp://srv/home/b.txt",
  remote: { sessionId: "s1", siteLabel: "srv", remotePath: "/home/b.txt" },
};

describe("toClosedEntry", () => {
  it("本地文件/远程/SFTP 入栈，无路径新文件不入栈", () => {
    expect(toClosedEntry(local)?.path).toBe("C:\\notes\\a.md");
    expect(toClosedEntry(remote)?.remote?.remotePath).toBe("/home/b.txt");
    expect(toClosedEntry({ kind: "sftp", title: "SFTP 管理器", path: null })?.kind).toBe("sftp");
    expect(toClosedEntry({ kind: "text", title: "未命名.txt", path: null })).toBeNull();
    expect(toClosedEntry({ kind: "image", title: "拖放.png", path: null })).toBeNull();
    expect(toClosedEntry({ kind: "pdf", title: "x.pdf", path: "C:\\x.pdf" })?.kind).toBe("pdf");
  });
});

describe("pushClosedTab", () => {
  it("同文件去重移到栈顶，超限丢最旧", () => {
    let stack: ClosedTabEntry[] = [];
    stack = pushClosedTab(stack, { kind: "text", title: "a", path: "C:\\a.txt" });
    stack = pushClosedTab(stack, { kind: "text", title: "b", path: "C:\\b.txt" });
    stack = pushClosedTab(stack, { kind: "text", title: "a", path: "c:/A.txt" });
    expect(stack.map((e) => e.title)).toEqual(["b", "a"]);
    for (let i = 0; i < 25; i++) {
      stack = pushClosedTab(stack, { kind: "text", title: `f${i}`, path: `C:\\f${i}.txt` });
    }
    expect(stack.length).toBe(20);
    expect(stack[stack.length - 1].title).toBe("f24");
  });
});

describe("tabMenuAvailability", () => {
  it("本地文件：定位/复制可用，右侧按位置", () => {
    const a = tabMenuAvailability({ tab: local, index: 0, total: 3, hasClosed: true });
    expect(a).toMatchObject({ closeOthers: true, closeRight: true, reveal: true, copyPath: true, reopenClosed: true });
    const last = tabMenuAvailability({ tab: local, index: 2, total: 3, hasClosed: false });
    expect(last.closeRight).toBe(false);
    expect(last.reopenClosed).toBe(false);
    const only = tabMenuAvailability({ tab: local, index: 0, total: 1, hasClosed: false });
    expect(only.closeOthers).toBe(false);
    expect(only.closeAll).toBe(false);
  });

  it("远程标签：不可定位，可复制远程路径；无路径新文件路径项禁用", () => {
    const r = tabMenuAvailability({ tab: remote, index: 0, total: 2, hasClosed: false });
    expect(r.reveal).toBe(false);
    expect(r.copyPath).toBe(true);
    expect(tabCopyPath(remote)).toBe("/home/b.txt");
    expect(tabFileName(remote)).toBe("b.txt");
    const untitled = { kind: "text" as const, title: "未命名.txt", path: null };
    const u = tabMenuAvailability({ tab: untitled, index: 0, total: 2, hasClosed: false });
    expect(u.reveal).toBe(false);
    expect(u.copyPath).toBe(false);
    expect(u.copyName).toBe(true);
    expect(tabFileName(untitled)).toBe("未命名.txt");
    const sftp = tabMenuAvailability({
      tab: { kind: "sftp", title: "SFTP 管理器", path: null },
      index: 0, total: 2, hasClosed: false,
    });
    expect(sftp.copyName).toBe(false);
    expect(sftp.copyPath).toBe(false);
  });
});
