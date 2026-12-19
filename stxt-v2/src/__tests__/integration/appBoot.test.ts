// @vitest-environment jsdom
// 整应用集成测试：真实 index.html DOM + 真实 main.ts 组装 + mock Tauri IPC。
// 选型：Playwright 需下载 ~150MB 浏览器包且 CI 为 Windows 打包机，成本与
// 收益不成比例；jsdom（devDependency）跑在现有 `npm test`
// 门禁内，覆盖启动/打开/编辑/保存/预览/设置/大文件/SFTP 列表核心路径。
// 真实 WebView 渲染、Tauri 壳层与原生对话框不在覆盖范围（见 PR 说明）。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";

interface FakeFile {
  content: string;
  encoding: string;
  eol: "CRLF" | "LF";
  mtime_ms: number;
}

const fakeFs = new Map<string, FakeFile>();
const invokeCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
let dialogOpenResult: string | string[] | null = null;

function fakeInvoke(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
  invokeCalls.push({ cmd, args });
  switch (cmd) {
    case "load_app_store":
      return Promise.resolve(null);
    case "save_app_store":
    case "save_draft":
    case "delete_draft":
    case "sftp_set_max_concurrency":
      return Promise.resolve(undefined);
    case "list_drafts":
    case "list_custom_fonts":
    case "sftp_list_sites":
    case "sftp_list_transfers":
      return Promise.resolve([]);
    case "sftp_vault_status":
      return Promise.resolve({ initialized: false, unlocked: false, site_count: 0 });
    case "sftp_local_roots":
      return Promise.resolve([{ label: "C:", path: "C:\\" }]);
    case "sftp_local_list_dir": {
      // 万级条目：验证虚拟滚动下 DOM 行数有界
      const entries = Array.from({ length: 10_000 }, (_, i) => ({
        name: `file-${String(i).padStart(5, "0")}.txt`,
        path: `C:\\big\\file-${String(i).padStart(5, "0")}.txt`,
        is_dir: false,
        is_symlink: false,
        size_bytes: 128,
        mtime_ms: 1000,
        is_hidden: false,
        ext: "txt",
      }));
      return Promise.resolve({ cwd: "C:\\big", parent: "C:\\", entries });
    }
    case "get_cli_files":
      return Promise.resolve(["C:\\notes\\doc.pdf", "C:\\notes\\hello.md"]);
    case "stat_file": {
      const f = fakeFs.get(String(args.path));
      return Promise.resolve({
        exists: Boolean(f),
        mtime_ms: f?.mtime_ms ?? 0,
        size_bytes: f ? new TextEncoder().encode(f.content).length : 0,
      });
    }
    case "read_text_file": {
      const f = fakeFs.get(String(args.path));
      if (!f) return Promise.reject({ code: "not_found", message: "文件不存在" });
      return Promise.resolve({
        content: f.content,
        encoding: f.encoding,
        eol: f.eol,
        mtime_ms: f.mtime_ms,
        size_bytes: new TextEncoder().encode(f.content).length,
      });
    }
    case "write_text_file": {
      const path = String(args.path);
      const prev = fakeFs.get(path);
      fakeFs.set(path, {
        content: String(args.content),
        encoding: String(args.encoding),
        eol: (args.eol as "CRLF" | "LF") ?? prev?.eol ?? "LF",
        mtime_ms: (prev?.mtime_ms ?? 1000) + 1,
      });
      const f = fakeFs.get(path)!;
      return Promise.resolve({
        exists: true,
        mtime_ms: f.mtime_ms,
        size_bytes: new TextEncoder().encode(f.content).length,
      });
    }
    case "search_in_folder": {
      const req = args.request as { query: string; root: string };
      const files = [...fakeFs.entries()]
        .filter(([path, f]) => path.startsWith(req.root) && f.content.includes(req.query))
        .map(([path, f]) => {
          const lines = f.content.split("\n");
          const matches = lines.flatMap((line, i) => {
            const idx = line.indexOf(req.query);
            return idx < 0
              ? []
              : [
                  {
                    line: i + 1,
                    column: idx + 1,
                    end_column: idx + req.query.length + 1,
                    preview: line,
                    preview_match_start: idx,
                    preview_match_end: idx + req.query.length,
                  },
                ];
          });
          return {
            path,
            relative_path: path.slice(req.root.length + 1),
            matches,
          };
        })
        .filter((f) => f.matches.length > 0);
      return Promise.resolve({
        files,
        total_matches: files.reduce((n, f) => n + f.matches.length, 0),
        total_files: files.length,
        scanned_files: fakeFs.size,
        skipped_files: 0,
        truncated: false,
        cancelled: false,
        elapsed_ms: 1,
      });
    }
    case "resolve_pdf_media":
      return Promise.resolve({
        url: "http://stxt-local.localhost/media/pdf_1?t=test",
        size_bytes: 12345,
        mime: "application/pdf",
      });
    case "cancel_search":
      return Promise.resolve(undefined);
    default:
      return Promise.reject({ code: "internal", message: `未 mock 的命令: ${cmd}` });
  }
}

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => fakeInvoke(cmd, args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onDragDropEvent: vi.fn(async () => () => {}),
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    setAlwaysOnTop: vi.fn(async () => {}),
    startDragging: vi.fn(async () => {}),
  }),
}));
// pdf.js mock：2 页文档，文本含 needle，大纲一条
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "pdf.worker.js" }));
vi.mock("pdfjs-dist", () => {
  const pageTexts = ["Hello needle PDF page one", "Second page needle again"];
  const makePage = (n: number) => ({
    getViewport: ({ scale }: { scale: number }) => ({
      width: 595 * scale,
      height: 842 * scale,
      scale,
      convertToViewportRectangle: (r: number[]) => r.map((v) => v * scale),
    }),
    render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
    getTextContent: async () => ({
      items: [
        {
          str: pageTexts[n - 1],
          transform: [12, 0, 0, 12, 72, 720],
          width: 200,
          height: 12,
          hasEOL: true,
        },
      ],
    }),
  });
  const doc = {
    numPages: 2,
    getPage: async (n: number) => makePage(n),
    getMetadata: async () => ({ info: { Title: "Mock Doc" } }),
    getOutline: async () => [{ title: "第一章", dest: [0, { name: "XYZ" }], items: [] }],
    getDestination: async () => null,
    getPageIndex: async () => 0,
  };
  return {
    GlobalWorkerOptions: { workerSrc: "" },
    PasswordResponses: { NEED_PASSWORD: 1, INCORRECT_PASSWORD: 2 },
    getDocument: () => ({
      promise: Promise.resolve(doc),
      onPassword: null,
      destroy: async () => {},
    }),
    TextLayer: class {
      private container: HTMLElement;
      private source: { items: Array<{ str: string }> };
      constructor(opts: { container: HTMLElement; textContentSource: { items: Array<{ str: string }> } }) {
        this.container = opts.container;
        this.source = opts.textContentSource;
      }
      async render() {
        for (const item of this.source.items) {
          const span = document.createElement("span");
          span.textContent = item.str;
          this.container.appendChild(span);
        }
      }
    },
  };
});
const askMock = vi.fn(async () => true);
vi.mock("@tauri-apps/plugin-dialog", () => ({
  ask: (...a: unknown[]) => askMock(...(a as [])),
  open: vi.fn(async () => dialogOpenResult),
  save: vi.fn(async () => null),
}));

async function flush(times = 10) {
  for (let i = 0; i < times; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

// 条件等待：CI（Windows）时序与本地不同，固定 flush 次数易 flaky，
// 一律等到条件成立或超时。
async function waitFor(cond: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor 超时");
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

function click(id: string) {
  const el = document.getElementById(id);
  expect(el, `#${id} 应存在`).not.toBeNull();
  el!.click();
}

beforeAll(async () => {
  fakeFs.set("C:\\notes\\hello.md", {
    content: "# 你好 Stxt\n\n正文 **加粗** 与 `code`。\n",
    encoding: "UTF-8",
    eol: "LF",
    mtime_ms: 1000,
  });
  // >2MB 触发大文件模式（行数少、体积大）
  fakeFs.set("C:\\notes\\big.log", {
    content: "x".repeat(2 * 1024 * 1024 + 1024),
    encoding: "UTF-8",
    eol: "LF",
    mtime_ms: 1000,
  });
  fakeFs.set("C:\\notes\\other.md", {
    content: "第一行\n这里有 needle 关键词\n第三行\n",
    encoding: "UTF-8",
    eol: "LF",
    mtime_ms: 1000,
  });
  const here = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(here, "../../../index.html"), "utf-8");
  const body = html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? "";
  document.body.innerHTML = body.replace(/<script[\s\S]*?<\/script>/gi, "");
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  // jsdom 缺少布局 API，CodeMirror 测量时会调用，给空实现避免未处理异常
  const emptyRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) });
  Range.prototype.getClientRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = emptyRect as () => DOMRect;
  Element.prototype.getClientRects = Range.prototype.getClientRects;
  // jsdom 无 IntersectionObserver/ResizeObserver/canvas 2d，给最小桩
  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (window as unknown as Record<string, unknown>).IntersectionObserver = FakeObserver;
  (window as unknown as Record<string, unknown>).ResizeObserver = FakeObserver;
  HTMLCanvasElement.prototype.getContext = (() => ({})) as never;
  Element.prototype.scrollTo = (() => {}) as never;
  await import("../../main");
  await waitFor(() =>
    (document.querySelector("#tabs-container")?.textContent ?? "").includes("hello.md")
  );
});

describe("app boot integration (mock IPC)", () => {
  it("启动后打开 CLI 传入的 Markdown 文件并渲染标签与编辑器内容", () => {
    const tabs = document.querySelector("#tabs-container")?.textContent ?? "";
    expect(tabs).toContain("hello.md");
    const editorText = document.querySelector(".cm-content")?.textContent ?? "";
    expect(editorText).toContain("你好 Stxt");
    expect(invokeCalls.map((c) => c.cmd)).toContain("read_text_file");
  });

  it("Markdown 预览渲染标题与加粗，切换按钮可关闭预览", async () => {
    const pane = document.getElementById("preview-pane")!;
    // md 文件默认阅读预览（控制器为动态 import，等待其就绪）
    await waitFor(() => pane.querySelector("h1") !== null);
    expect(pane.querySelector("h1")?.textContent).toContain("你好 Stxt");
    expect(pane.querySelector("strong")?.textContent).toBe("加粗");
    expect(pane.classList.contains("hidden")).toBe(false);
    // 阅读模式 -> 双栏（预览仍可见）-> 纯编辑（预览隐藏）
    click("btn-preview");
    await flush();
    expect(pane.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("status-mode")?.textContent).toContain("双栏");
    click("menu-view-edit");
    await flush();
    expect(pane.classList.contains("hidden")).toBe(true);
    click("btn-preview");
    await flush();
    expect(pane.classList.contains("hidden")).toBe(false);
  });

  it("编辑产生 dirty 标记，Ctrl+S 以正确参数保存并清除 dirty", async () => {
    const content = document.querySelector<HTMLElement>(".cm-content")!;
    content.focus();
    // 模拟 contenteditable 输入：先变更 DOM 文本，再派发 input，
    // CodeMirror 的 DOMObserver 会把变更同步进 EditorState。
    const line = content.querySelector(".cm-line")!;
    line.appendChild(document.createTextNode("新增一行"));
    content.dispatchEvent(
      new window.InputEvent("input", { bubbles: true, inputType: "insertText", data: "新增一行" })
    );
    await waitFor(() => document.querySelector(".tab-dirty") !== null);

    invokeCalls.length = 0;
    window.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true })
    );
    await waitFor(() => invokeCalls.some((c) => c.cmd === "write_text_file"));
    const write = invokeCalls.find((c) => c.cmd === "write_text_file");
    expect(write).toBeDefined();
    expect(write!.args.path).toBe("C:\\notes\\hello.md");
    expect(String(write!.args.content)).toContain("新增一行");
    expect(write!.args.encoding).toBe("UTF-8");
    expect(document.querySelector(".tab-dirty")).toBeNull();
    expect(fakeFs.get("C:\\notes\\hello.md")!.content).toContain("新增一行");
  });

  it("字号按钮修改设置并持久化到 localStorage", async () => {
    const before = Number(localStorage.getItem("stxt_font_size") ?? "14");
    click("btn-font-inc");
    await flush();
    const after = Number(localStorage.getItem("stxt_font_size"));
    expect(after).toBeGreaterThan(before);
    expect(document.getElementById("font-size-label")?.textContent).toContain(String(after));
  });

  it("打开大文件进入大文件模式并在状态栏提示降级", async () => {
    dialogOpenResult = "C:\\notes\\big.log";
    click("menu-file-open");
    await waitFor(() =>
      (document.querySelector("#tabs-container")?.textContent ?? "").includes("big.log")
    );
    const tabs = document.querySelector("#tabs-container")?.textContent ?? "";
    expect(tabs).toContain("big.log");
    expect(document.getElementById("status-mode")?.textContent).toContain("大文件模式");
    // 大文件预览不可用：预览面板应隐藏
    expect(document.getElementById("preview-pane")!.classList.contains("hidden")).toBe(true);
  });

  it("SFTP 面板打开后万级本地目录虚拟滚动 DOM 行数有界", async () => {
    click("menu-tools-sftp");
    await waitFor(() =>
      (document.querySelector("#tabs-container")?.textContent ?? "").includes("SFTP")
    );
    expect(document.querySelector("#tabs-container")?.textContent).toContain("SFTP");
    expect(document.getElementById("sftp-pane")!.classList.contains("hidden")).toBe(false);
    // 关闭可能弹出的连接弹窗，再刷新本地目录（mock 返回 10000 条）
    click("btn-sftp-connect-cancel");
    await flush();
    click("btn-sftp-local-refresh");
    const list = document.getElementById("sftp-local-list")!;
    await waitFor(() => (list.textContent ?? "").includes("file-00000.txt"));
    const rows = list.querySelectorAll("[role='option'], .sftp-row, [data-path]");
    expect(list.textContent).toContain("file-00000.txt");
    // 虚拟滚动：渲染行数远小于 10000（可视区 + overscan 量级）
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(200);
    expect(document.getElementById("sftp-local-foot")?.textContent ?? "").toContain("10000");
  });

  it("Ctrl+Shift+P 打开命令面板，过滤后 Enter 执行命令，Esc 关闭", async () => {
    window.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "P", ctrlKey: true, shiftKey: true, bubbles: true })
    );
    await waitFor(() => document.querySelector(".palette-backdrop:not(.hidden)") !== null);
    const input = document.querySelector<HTMLInputElement>(".palette-input")!;
    expect(document.activeElement).toBe(input);
    // 输入过滤：只剩设置相关命令
    input.value = "设置与更新";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    await flush();
    const rows = document.querySelectorAll(".palette-row");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].textContent).toContain("设置与更新");
    expect(input.getAttribute("aria-activedescendant")).toBe("palette-row-0");
    // Enter 执行：打开设置弹窗，面板关闭
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor(() => !document.getElementById("settings-modal")!.classList.contains("hidden"));
    expect(document.querySelector(".palette-backdrop:not(.hidden)")).toBeNull();
    click("btn-settings-close");
    await flush();

    // Esc 关闭并恢复焦点
    const focusTarget = document.getElementById("btn-toolbar-open")!;
    focusTarget.focus();
    window.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "P", ctrlKey: true, shiftKey: true, bubbles: true })
    );
    await waitFor(() => document.querySelector(".palette-backdrop:not(.hidden)") !== null);
    const input2 = document.querySelector<HTMLInputElement>(".palette-input")!;
    input2.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(document.querySelector(".palette-backdrop:not(.hidden)")).toBeNull();
    expect(document.activeElement).toBe(focusTarget);
  });

  it("Ctrl+P 快速打开列出已打开标签，Enter 切换标签", async () => {
    window.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "p", ctrlKey: true, bubbles: true })
    );
    await waitFor(() => document.querySelector(".palette-backdrop:not(.hidden)") !== null);
    const input = document.querySelector<HTMLInputElement>(".palette-input")!;
    input.value = "hello";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    await flush();
    const rows = document.querySelectorAll(".palette-row");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].textContent).toContain("hello.md");
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    expect(document.querySelector(".palette-backdrop:not(.hidden)")).toBeNull();
    // 切回 hello.md 标签：编辑器内容可见
    await waitFor(() =>
      (document.querySelector(".cm-content")?.textContent ?? "").includes("你好 Stxt")
    );
  });

  it("Ctrl+Shift+F 全局搜索渲染分组结果，点击定位打开文件", async () => {
    window.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "F", ctrlKey: true, shiftKey: true, bubbles: true })
    );
    await waitFor(() => document.querySelector(".gsearch-backdrop:not(.hidden)") !== null);
    const input = document.querySelector<HTMLInputElement>(".gsearch-query")!;
    expect(document.activeElement).toBe(input);
    // 范围默认为当前文件目录
    expect(document.querySelector(".gsearch-root")?.textContent).toContain("C:\\notes");
    input.value = "needle";
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor(() => document.querySelectorAll(".gsearch-row").length > 0);
    expect(document.querySelector(".gsearch-file-name")?.textContent).toContain("other.md");
    expect(document.querySelector(".gsearch-row mark")?.textContent).toBe("needle");
    expect(document.querySelector(".gsearch-status")?.textContent).toContain("1 处匹配");
    const searchCall = invokeCalls.find((c) => c.cmd === "search_in_folder");
    expect(searchCall).toBeDefined();
    expect((searchCall!.args.request as { query: string }).query).toBe("needle");
    // 点击结果：面板关闭、打开 other.md 并定位
    document
      .querySelector<HTMLElement>(".gsearch-row")!
      .dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
    await waitFor(() =>
      (document.querySelector("#tabs-container")?.textContent ?? "").includes("other.md")
    );
    expect(document.querySelector(".gsearch-backdrop:not(.hidden)")).toBeNull();
    await waitFor(() =>
      (document.querySelector(".cm-content")?.textContent ?? "").includes("needle")
    );
  });
  it("PDF 标签只读查看：打开、页数、搜索高亮与翻页", async () => {
    const pdfTab = Array.from(document.querySelectorAll<HTMLElement>(".tab-item")).find((el) =>
      el.textContent?.includes("doc.pdf")
    );
    expect(pdfTab).toBeDefined();
    pdfTab!.click();
    await waitFor(() => document.querySelectorAll(".pdf-page").length === 2);
    expect(document.getElementById("pdf-pane")?.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("pdf-page-total")?.textContent).toContain("2");
    expect(document.getElementById("status-mode")?.textContent).toContain("PDF");
    // 大纲可用
    expect(
      (document.getElementById("btn-pdf-outline") as HTMLButtonElement).disabled
    ).toBe(false);
    // 搜索 needle：两页各一处
    const search = document.getElementById("pdf-search-input") as HTMLInputElement;
    search.value = "needle";
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
    await waitFor(
      () => document.getElementById("pdf-search-count")?.textContent === "1 / 2",
      8000
    );
    // 下一页按钮更新页码
    click("btn-pdf-next");
    await flush();
    expect((document.getElementById("pdf-page-input") as HTMLInputElement).value).toBe("2");
    expect(document.getElementById("status-cursor")?.textContent).toContain("第 2 / 2 页");
  });

  it("标签页右键菜单：打开/Esc 恢复焦点，关闭后 Ctrl+Shift+T 重开", async () => {
    const findTab = (name: string) =>
      Array.from(document.querySelectorAll<HTMLElement>(".tab-item")).find((el) =>
        el.textContent?.includes(name)
      );
    const helloTab = findTab("hello.md")!;
    helloTab.dispatchEvent(
      new window.MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 20 })
    );
    await flush();
    const menu = document.querySelector<HTMLElement>(".tab-context-menu");
    expect(menu).not.toBeNull();
    expect(menu!.getAttribute("role")).toBe("menu");
    const labels = Array.from(menu!.querySelectorAll(".dropdown-item")).map(
      (el) => el.textContent ?? ""
    );
    expect(labels.some((t) => t.includes("关闭其他标签"))).toBe(true);
    expect(labels.some((t) => t.includes("在资源管理器中定位"))).toBe(true);
    expect(labels.some((t) => t.includes("复制文件路径"))).toBe(true);
    // Esc 关闭并恢复焦点到标签
    document.activeElement!.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    await flush();
    expect(document.querySelector(".tab-context-menu")).toBeNull();
    expect((document.activeElement as HTMLElement)?.dataset.tabId).toBe(
      helloTab.dataset.tabId
    );
    // 右键关闭 other.md，再 Ctrl+Shift+T 重开
    findTab("other.md")!.dispatchEvent(
      new window.MouseEvent("contextmenu", { bubbles: true, clientX: 60, clientY: 20 })
    );
    await flush();
    const closeItem = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".tab-context-menu .dropdown-item")
    ).find((el) => el.textContent?.includes("关闭标签"));
    closeItem!.click();
    await flush();
    expect(findTab("other.md")).toBeUndefined();
    window.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "T", ctrlKey: true, shiftKey: true, bubbles: true })
    );
    await waitFor(() => findTab("other.md") !== undefined);
  });

  it("阅读模式：Ctrl+Shift+R 进入沉浸、迷你工具条与进度条、Esc 退出恢复", async () => {
    const findTab = (name: string) =>
      Array.from(document.querySelectorAll<HTMLElement>(".tab-item")).find((el) =>
        el.textContent?.includes(name)
      );
    findTab("hello.md")!.click();
    await flush();
    window.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "R", ctrlKey: true, shiftKey: true, bubbles: true })
    );
    await waitFor(() => document.body.classList.contains("reading-mode"));
    const pane = document.getElementById("preview-pane")!;
    expect(pane.classList.contains("reading")).toBe(true);
    expect(pane.classList.contains("hidden")).toBe(false);
    expect(pane.querySelector("h1")?.textContent).toContain("你好 Stxt");
    expect(document.getElementById("reading-progress")!.classList.contains("hidden")).toBe(false);
    const bar = document.getElementById("reading-toolbar")!;
    expect(bar.classList.contains("hidden")).toBe(false);
    expect(bar.classList.contains("visible")).toBe(true);
    expect(document.getElementById("reading-live")?.textContent).toContain("已进入阅读模式");
    // 大纲按钮可呼出悬浮大纲
    click("btn-reading-toc");
    await flush();
    expect(document.getElementById("toc-pane")!.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("toc-pane")!.classList.contains("reading-toc")).toBe(true);
    click("btn-reading-toc");
    await flush();
    // Esc 退出并恢复 chrome（前序用例遗留的 SFTP 弹窗会先被 Esc 关闭，故按两次）
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitFor(() => !document.body.classList.contains("reading-mode"));
    expect(pane.classList.contains("reading")).toBe(false);
    expect(document.getElementById("reading-toolbar")!.classList.contains("hidden")).toBe(true);
    expect(document.getElementById("reading-live")?.textContent).toContain("已退出阅读模式");
  });
});
