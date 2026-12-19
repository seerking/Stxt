// 阅读模式（沉浸）：隐藏标签栏/工具栏/状态栏，预览居中版心阅读。
// 覆盖态而非新 ViewMode：进入时切到 md-read 渲染，退出恢复进入前模式，
// 不进会话恢复。Markdown 走既有预览渲染；纯文本原样排版（不解析 Markdown）。
// PDF/图片/SFTP 标签不可用；超大文件（预览禁用）不可用。
import { getCurrentWindow } from "@tauri-apps/api/window";
import { largeFilePolicy } from "../largeFile";
import {
  extractHeadingLines,
  headingIndexForLine,
  lineForReadingExit,
  lineRatio,
  readingProgress,
  scrollTopForRatio,
} from "../readingMode";
import { showToast } from "../toast";
import type { AppContext } from "./context";
import type { ViewMode } from "./types";
import { isTauriRuntime } from "./utils";

interface ReadingInternals {
  updateProgress: () => void;
  showToolbar: (autoHide?: boolean) => void;
  hideToolbar: () => void;
  toggleTocInReading: () => void;
}
let internals: ReadingInternals | null = null;

export function registerReading(ctx: AppContext): void {
  let prevViewMode: ViewMode = "edit";
  let readingTabId: number | null = null;
  let tocVisibleInReading = false;
  let fullscreenSetByReading = false;
  let toolbarHideTimer: number | null = null;

  const progressEl = () => document.getElementById("reading-progress");
  const progressFillEl = () => document.getElementById("reading-progress-fill");
  const toolbarEl = () => document.getElementById("reading-toolbar");
  const liveEl = () => document.getElementById("reading-live");

  function announce(message: string) {
    const el = liveEl();
    if (el) el.textContent = message;
  }

  function isReadingModeAvailable(): boolean {
    const tab = ctx.getActiveTab();
    if (!tab || tab.kind !== "text") return false;
    return largeFilePolicy(tab.largeFile?.level ?? "normal").preview !== "disabled";
  }

  function applyReadingSettings() {
    ctx.previewPane.style.setProperty("--reading-font-size", `${ctx.readingFontSize}px`);
    ctx.previewPane.style.setProperty("--reading-width", `${ctx.readingWidth}px`);
  }

  function updateProgress() {
    const fill = progressFillEl();
    if (!fill) return;
    const ratio = readingProgress(
      ctx.previewPane.scrollTop,
      ctx.previewPane.scrollHeight,
      ctx.previewPane.clientHeight
    );
    fill.style.width = `${Math.round(ratio * 1000) / 10}%`;
  }

  function showToolbar(autoHide = false) {
    const bar = toolbarEl();
    if (!bar) return;
    bar.classList.add("visible");
    if (toolbarHideTimer !== null) window.clearTimeout(toolbarHideTimer);
    toolbarHideTimer = null;
    if (autoHide) {
      toolbarHideTimer = window.setTimeout(() => {
        if (!bar.contains(document.activeElement)) bar.classList.remove("visible");
      }, 1800);
    }
  }

  function hideToolbar() {
    if (toolbarHideTimer !== null) window.clearTimeout(toolbarHideTimer);
    toolbarHideTimer = null;
    toolbarEl()?.classList.remove("visible");
  }

  function syncReadingToc() {
    const tab = ctx.getActiveTab();
    const isMd = !!tab && (tab.fileType === "md" || ctx.isMarkdownFile(tab.path, tab.title));
    const show = ctx.readingModeActive && tocVisibleInReading && isMd;
    ctx.tocPane.classList.toggle("hidden", !show);
    ctx.tocPane.classList.toggle("reading-toc", ctx.readingModeActive);
    const btn = document.getElementById("btn-reading-toc");
    btn?.setAttribute("aria-pressed", String(show));
    btn?.classList.toggle("active", show);
  }

  function headingElements(): HTMLElement[] {
    return Array.from(ctx.previewPane.querySelectorAll<HTMLElement>("h1, h2, h3, h4"));
  }

  function headingOffset(el: HTMLElement): number {
    const paneRect = ctx.previewPane.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    return rect.top - paneRect.top + ctx.previewPane.scrollTop;
  }

  async function enterReadingMode(): Promise<void> {
    if (ctx.readingModeActive) return;
    const tab = ctx.getActiveTab();
    if (!tab || tab.kind !== "text") {
      showToast("阅读模式仅适用于文本 / Markdown 标签", "warn", 2600);
      return;
    }
    if (!isReadingModeAvailable()) {
      showToast("超大文件模式：预览已禁用，无法进入阅读模式", "warn", 3000);
      return;
    }
    const isMd = tab.fileType === "md" || ctx.isMarkdownFile(tab.path, tab.title);
    const cursorLine = ctx.editorView.state.doc.lineAt(
      ctx.editorView.state.selection.main.head
    ).number;
    const totalLines = ctx.editorView.state.doc.lines;
    const sourceText = ctx.editorView.state.doc.toString();

    prevViewMode = tab.viewMode;
    readingTabId = tab.id;
    tocVisibleInReading = ctx.showToc && isMd;
    ctx.readingModeActive = true;
    document.body.classList.add("reading-mode");
    ctx.previewPane.classList.add("reading");
    applyReadingSettings();
    ctx.applyViewMode("md-read", false);
    progressEl()?.classList.remove("hidden");
    toolbarEl()?.classList.remove("hidden");

    if (isMd) {
      try {
        const ctrl = await ctx.ensureMarkdownPreview();
        if (!ctx.readingModeActive || ctx.activeTabId !== tab.id) return;
        ctrl.update(false);
      } catch {
        // 预览加载失败已由 updatePreview 路径提示；仍保留沉浸外壳可 Esc 退出
      }
      // 定位到光标所在章节；无标题时按行比例
      const headings = extractHeadingLines(sourceText);
      const idx = headingIndexForLine(headings, cursorLine);
      const els = headingElements();
      if (idx >= 0 && els[idx]) {
        ctx.previewPane.scrollTop = Math.max(0, headingOffset(els[idx]) - 24);
      } else {
        ctx.previewPane.scrollTop = scrollTopForRatio(
          lineRatio(cursorLine, totalLines),
          ctx.previewPane.scrollHeight,
          ctx.previewPane.clientHeight
        );
      }
    } else {
      // 纯文本：原样排版，不解析 Markdown 语法
      ctx.previewPane.innerHTML = "";
      const plain = document.createElement("div");
      plain.className = "reading-plain";
      plain.textContent = sourceText;
      ctx.previewPane.appendChild(plain);
      ctx.tocList.innerHTML = "";
      ctx.previewPane.scrollTop = scrollTopForRatio(
        lineRatio(cursorLine, totalLines),
        ctx.previewPane.scrollHeight,
        ctx.previewPane.clientHeight
      );
    }
    syncReadingToc();
    updateProgress();
    showToolbar(true);
    ctx.previewPane.focus({ preventScroll: true });
    announce(`已进入阅读模式：${tab.title}。按 Esc 退出。`);

    if (ctx.readingFullscreen && isTauriRuntime()) {
      try {
        const win = getCurrentWindow();
        if (!(await win.isFullscreen())) {
          await win.setFullscreen(true);
          fullscreenSetByReading = true;
        }
      } catch {
        showToast("窗口全屏失败，已在普通窗口中阅读", "warn", 3000);
      }
    }
  }

  async function exitReadingMode(restoreFocus = true): Promise<void> {
    if (!ctx.readingModeActive) return;
    const tab = ctx.getActiveTab();
    const sameTab = !!tab && tab.id === readingTabId && tab.kind === "text";
    const isMd =
      sameTab && (tab!.fileType === "md" || ctx.isMarkdownFile(tab!.path, tab!.title));
    const ratio = readingProgress(
      ctx.previewPane.scrollTop,
      ctx.previewPane.scrollHeight,
      ctx.previewPane.clientHeight
    );
    let exitLine = 1;
    if (sameTab) {
      const totalLines = ctx.editorView.state.doc.lines;
      if (isMd) {
        const headings = extractHeadingLines(ctx.editorView.state.doc.toString());
        const offsets = headingElements().map(headingOffset);
        exitLine = lineForReadingExit(
          headings,
          offsets,
          ctx.previewPane.scrollTop,
          ratio,
          totalLines
        );
      } else {
        exitLine = lineForReadingExit([], [], 0, ratio, totalLines);
      }
    }

    // 同步拆除外壳（切标签路径依赖此顺序），全屏恢复异步随后
    ctx.readingModeActive = false;
    readingTabId = null;
    document.body.classList.remove("reading-mode");
    ctx.previewPane.classList.remove("reading");
    ctx.tocPane.classList.remove("reading-toc");
    progressEl()?.classList.add("hidden");
    toolbarEl()?.classList.add("hidden");
    hideToolbar();

    if (sameTab) {
      ctx.applyViewMode(prevViewMode, false);
      if (prevViewMode !== "md-read") {
        const line = ctx.editorView.state.doc.line(
          Math.max(1, Math.min(exitLine, ctx.editorView.state.doc.lines))
        );
        ctx.editorView.dispatch({
          selection: { anchor: line.from },
          scrollIntoView: true,
        });
        if (restoreFocus) ctx.editorView.focus();
      } else {
        ctx.previewPane.scrollTop = scrollTopForRatio(
          ratio,
          ctx.previewPane.scrollHeight,
          ctx.previewPane.clientHeight
        );
        if (restoreFocus) document.getElementById("btn-reading")?.focus();
      }
    }
    announce("已退出阅读模式。");

    if (fullscreenSetByReading && isTauriRuntime()) {
      fullscreenSetByReading = false;
      try {
        await getCurrentWindow().setFullscreen(false);
      } catch {
        // 恢复失败不阻塞退出；用户可手动还原窗口
      }
    }
  }

  async function toggleReadingMode(): Promise<void> {
    if (ctx.readingModeActive) await exitReadingMode();
    else await enterReadingMode();
  }

  ctx.enterReadingMode = enterReadingMode;
  ctx.exitReadingMode = exitReadingMode;
  ctx.toggleReadingMode = toggleReadingMode;
  ctx.isReadingModeAvailable = isReadingModeAvailable;
  ctx.applyReadingSettings = applyReadingSettings;

  internals = {
    updateProgress,
    showToolbar,
    hideToolbar,
    toggleTocInReading: () => {
      tocVisibleInReading = !tocVisibleInReading;
      syncReadingToc();
    },
  };
}

export function initReading(ctx: AppContext): void {
  if (!internals) return;
  const api = internals;
  ctx.previewPane.tabIndex = -1;
  ctx.previewPane.setAttribute("aria-label", "文档预览");
  ctx.applyReadingSettings();

  document.getElementById("btn-reading")?.addEventListener("click", () => {
    void ctx.toggleReadingMode();
  });
  document.getElementById("btn-reading-exit")?.addEventListener("click", () => {
    void ctx.exitReadingMode();
  });
  document.getElementById("btn-reading-toc")?.addEventListener("click", () => {
    api.toggleTocInReading();
  });
  document.getElementById("btn-reading-theme")?.addEventListener("click", () => {
    document.getElementById("btn-theme")?.click();
  });

  ctx.previewPane.addEventListener(
    "scroll",
    () => {
      if (ctx.readingModeActive) api.updateProgress();
    },
    { passive: true }
  );

  // 鼠标移到顶部边缘淡入迷你工具条，离开顶部区域淡出（焦点在条内时保持）
  document.addEventListener("mousemove", (e) => {
    if (!ctx.readingModeActive) return;
    const bar = document.getElementById("reading-toolbar");
    if (e.clientY <= 56) {
      api.showToolbar(false);
    } else if (bar && !bar.contains(document.activeElement) && e.clientY > 96) {
      api.hideToolbar();
    }
  });
  const bar = document.getElementById("reading-toolbar");
  bar?.addEventListener("focusin", () => api.showToolbar(false));
  bar?.addEventListener("focusout", () => {
    window.setTimeout(() => {
      if (bar && !bar.contains(document.activeElement)) api.hideToolbar();
    }, 0);
  });
}
