// 视图模式：Markdown 预览更新、目录显隐、编辑/阅读/双栏切换。
import { formatError, showToast } from "../toast";
import { largeFileNotice, largeFilePolicy } from "../largeFile";
import type { AppContext } from "./context";
import type { ViewMode } from "./types";

export function registerViewMode(ctx: AppContext): void {
  function updatePreview(preserveScroll = false) {
    const activeTab = ctx.getActiveTab();
    if (
      activeTab?.kind === "text" &&
      largeFilePolicy(activeTab.largeFile?.level ?? "normal").preview === "disabled"
    ) {
      ctx.previewPane.textContent = activeTab.largeFile
        ? largeFileNotice(activeTab.largeFile)
        : "超大文件模式：Markdown 预览已禁用";
      return;
    }
    if (ctx.markdownPreview) {
      ctx.markdownPreview.update(preserveScroll);
      return;
    }
    if (!ctx.previewPane.dataset.lazyLoading) {
      ctx.previewPane.dataset.lazyLoading = "1";
      ctx.previewPane.textContent = "正在加载 Markdown 预览…";
    }
    void ctx.ensureMarkdownPreview()
      .then((ctrl) => {
        delete ctx.previewPane.dataset.lazyLoading;
        const tab = ctx.getActiveTab();
        if (tab && tab.kind === "text" && tab.viewMode !== "edit") {
          ctrl.update(preserveScroll);
        }
      })
      .catch((err) => {
        delete ctx.previewPane.dataset.lazyLoading;
        showToast(`Markdown 预览加载失败：${formatError(err)}`, "error");
      });
  }

  function syncTocVisibility() {
    const tab = ctx.getActiveTab();
    const canShowToc = Boolean(tab && tab.kind === "text" && tab.viewMode !== "edit" && ctx.showToc);
    ctx.tocPane.classList.toggle("hidden", !canShowToc);
    ctx.btnToc.classList.toggle("active", canShowToc);
    const checkToc = document.getElementById("check-toc");
    if (checkToc) checkToc.textContent = ctx.showToc ? "✓" : "";
  }

  function applyViewMode(mode: ViewMode, focusEditor = false) {
    const tab = ctx.getActiveTab();
    if (tab && tab.kind === "ssh") {
      ctx.editorPane.classList.add("hidden");
      ctx.previewPane.classList.add("hidden");
      ctx.imagePane.classList.add("hidden");
      ctx.pdfPane.classList.add("hidden");
      ctx.tocPane.classList.add("hidden");
      ctx.sftpPane.classList.add("hidden");
      ctx.sshPane.classList.remove("hidden");
      ctx.btnPreview.classList.remove("active");
      ctx.btnToc.classList.remove("active");
      ctx.syncViewMenuChecks(mode);
      ctx.updateStatusBar();
      return;
    }

    ctx.sshPane.classList.add("hidden");
    if (tab && tab.kind === "sftp") {
      ctx.editorPane.classList.add("hidden");
      ctx.previewPane.classList.add("hidden");
      ctx.imagePane.classList.add("hidden");
      ctx.pdfPane.classList.add("hidden");
      ctx.tocPane.classList.add("hidden");
      ctx.sftpPane.classList.remove("hidden");
      ctx.btnPreview.classList.remove("active");
      ctx.btnToc.classList.remove("active");
      ctx.syncViewMenuChecks(mode);
      ctx.updateStatusBar();
      return;
    }

    ctx.sftpPane.classList.add("hidden");
    if (tab && tab.kind === "pdf") {
      ctx.editorPane.classList.add("hidden");
      ctx.previewPane.classList.add("hidden");
      ctx.imagePane.classList.add("hidden");
      ctx.pdfPane.classList.remove("hidden");
      ctx.tocPane.classList.add("hidden");
      ctx.btnPreview.classList.remove("active");
      ctx.btnToc.classList.remove("active");
      ctx.syncViewMenuChecks(mode);
      ctx.updateStatusBar();
      return;
    }
    ctx.pdfPane.classList.add("hidden");
    if (tab && tab.kind === "image") {
      ctx.editorPane.classList.add("hidden");
      ctx.previewPane.classList.add("hidden");
      ctx.imagePane.classList.remove("hidden");
      ctx.tocPane.classList.add("hidden");
      ctx.btnPreview.classList.remove("active");
      ctx.btnToc.classList.remove("active");
      ctx.syncViewMenuChecks(mode);
      ctx.updateStatusBar();
      return;
    }

    ctx.imagePane.classList.add("hidden");
    // 超大文件禁用预览：强制编辑模式并提示
    if (
      tab?.kind === "text" &&
      mode !== "edit" &&
      largeFilePolicy(tab.largeFile?.level ?? "normal").preview === "disabled"
    ) {
      mode = "edit";
      showToast("超大文件模式：Markdown 预览已禁用", "warn", 3000);
    }
    if (tab) {
      tab.viewMode = mode;
    }

    const showEditor = mode !== "md-read";
    const showPreviewPane = mode !== "edit";
    ctx.editorPane.classList.toggle("hidden", !showEditor);
    ctx.previewPane.classList.toggle("hidden", !showPreviewPane);
    ctx.previewPane.classList.toggle("reader-only", mode === "md-read");

    ctx.btnPreview.classList.toggle("active", mode === "md-split");
    ctx.btnPreview.title =
      mode === "md-read"
        ? "当前为 Markdown 阅读模式，点击切换双栏编辑"
        : mode === "md-split"
          ? "当前为双栏编辑模式，点击退出双栏"
          : "点击开启双栏编辑与 Markdown 预览";

    if (mode === "md-read") {
      ctx.statusMode.textContent = tab?.remote ? "远程 · Markdown 阅读" : "Markdown 阅读";
      ctx.statusMode.classList.remove("hidden");
    } else if (mode === "md-split") {
      ctx.statusMode.textContent = tab?.remote ? "远程 · 双栏编辑" : "双栏编辑";
      ctx.statusMode.classList.remove("hidden");
    } else if (tab?.remote) {
      ctx.statusMode.textContent = "远程编辑";
      ctx.statusMode.classList.remove("hidden");
    } else {
      ctx.statusMode.classList.add("hidden");
    }

    if (showPreviewPane) {
      ctx.updatePreview();
    }
    ctx.syncTocVisibility();
    ctx.syncViewMenuChecks(mode);
    if (focusEditor && showEditor) {
      ctx.editorView.focus();
    }
  }

  function toggleSplitView() {
    const tab = ctx.getActiveTab();
    if (!tab || tab.kind !== "text") return;
    const isMd = tab.fileType === "md" || ctx.isMarkdownFile(tab.path, tab.title);
    if (tab.viewMode === "md-read") {
      ctx.applyViewMode("md-split", true);
    } else if (tab.viewMode === "md-split") {
      ctx.applyViewMode(isMd ? "md-read" : "edit", !isMd);
    } else {
      ctx.applyViewMode("md-split", true);
    }
  }

  ctx.updatePreview = updatePreview;
  ctx.syncTocVisibility = syncTocVisibility;
  ctx.applyViewMode = applyViewMode;
  ctx.toggleSplitView = toggleSplitView;
}
