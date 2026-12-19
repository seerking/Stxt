// 懒加载控制器：Markdown 预览与 SFTP 面板按需动态加载，不进首屏 chunk；
// 两者都用单例 Promise 去重并发触发，加载完成后校验标签仍存在/仍激活，避免竞态。
import { cachedLangExtension, loadLangExtension } from "../fileTypes";
import { ImageLightbox, ImageViewerController } from "../imageViewer";
import type { AppContext } from "./context";
import type { MarkdownPreviewController, PdfViewerController, SftpWorkspaceController, TabItem } from "./types";
import { isTauriRuntime } from "./utils";
import { largeFilePolicy } from "../largeFile";

export function registerControllers(ctx: AppContext): void {
  function ensureMarkdownPreview(): Promise<MarkdownPreviewController> {
    if (ctx.markdownPreview) return Promise.resolve(ctx.markdownPreview);
    if (!ctx.markdownPreviewPromise) {
      ctx.markdownPreviewPromise = import("../markdownPreview")
        .then(({ MarkdownPreviewController }) => {
          ctx.markdownPreview = new MarkdownPreviewController({
            editorView: ctx.editorView,
            previewPane: ctx.previewPane,
            tocList: ctx.tocList,
            imageLightbox: ctx.imageLightbox,
            isTauriRuntime,
            getActiveTabContext: () => {
              const tab = ctx.getActiveTab();
              return {
                path: tab?.path ?? null,
                isSplit: Boolean(tab && tab.kind === "text" && tab.viewMode === "md-split"),
                isPreviewVisible: Boolean(tab && tab.kind === "text" && tab.viewMode !== "edit"),
              };
            },
          });
          return ctx.markdownPreview;
        })
        .catch((err) => {
          ctx.markdownPreviewPromise = null;
          throw err;
        });
    }
    return ctx.markdownPreviewPromise;
  }

  function ensureSftpController(): Promise<SftpWorkspaceController> {
    if (ctx.sftpController) return Promise.resolve(ctx.sftpController);
    if (!ctx.sftpControllerPromise) {
      ctx.sftpControllerPromise = import("../sftpPanel")
        .then(({ SftpWorkspaceController }) => {
          ctx.sftpController = new SftpWorkspaceController({
            isTauriRuntime,
            getDoubleClickAction: () => ctx.sftpDoubleClickAction,
            getDefaultShowHidden: () => ctx.sftpShowHidden,
            onOpenLocalFile: async (localPath) => {
              await ctx.openFileByPath(localPath);
              ctx.saveSession();
            },
            onOpenRemoteFile: async (sessionId, siteLabel, remotePath, name) => {
              await ctx.openRemoteFile(sessionId, siteLabel, remotePath, name);
            },
            onTabMetaChanged: (st) => {
              const tab = ctx.tabs.find((t) => t.kind === "sftp" && t.sftpState?.sessionId === st.sessionId);
              if (tab) {
                tab.title = st.connected ? `SFTP: ${st.siteLabel}` : st.host ? `SFTP (已断开)` : "SFTP 管理器";
                ctx.renderTabs();
                if (ctx.activeTabId === tab.id) ctx.updateStatusBar();
              }
            },
            onStatusChanged: () => ctx.updateStatusBar(),
          });
          // 加载期间已创建的 SFTP 标签一并登记（期间被关闭的标签不在 tabs 中，不会误登记）
          for (const tab of ctx.tabs) {
            if (tab.kind === "sftp" && tab.sftpState) {
              ctx.sftpController.registerTabState(tab.sftpState);
            }
          }
          return ctx.sftpController;
        })
        .catch((err) => {
          ctx.sftpControllerPromise = null;
          throw err;
        });
    }
    return ctx.sftpControllerPromise;
  }

  // 语言包异步补注入：已缓存则同步 reconfigure；未缓存时加载完成后校验
  // 标签仍存在且文件类型未变，再注入（激活标签走 dispatch，非激活标签更新其保存的 state）。
  function ensureLangForTab(tab: TabItem) {
    if (tab.kind !== "text" || tab.fileType === "txt") return;
    if (!largeFilePolicy(tab.largeFile?.level ?? "normal").syntaxHighlight) return;
    const typeId = tab.fileType;
    const apply = () => {
      if (!ctx.tabs.includes(tab) || tab.fileType !== typeId) return;
      const ext = cachedLangExtension(typeId);
      if (ctx.activeTabId === tab.id) {
        ctx.editorView.dispatch({ effects: ctx.langCompartment.reconfigure(ext) });
        tab.state = ctx.editorView.state;
      } else {
        tab.state = tab.state.update({ effects: ctx.langCompartment.reconfigure(ext) }).state;
      }
    };
    // cachedLangExtension 对 txt/未加载返回 []，用 load 的完成回调统一处理；
    // 已缓存时 Promise 立即 resolve，仍是微任务，不会闪烁一帧以上。
    void loadLangExtension(typeId).then(apply).catch(() => {});
  }

  function ensurePdfController(): Promise<PdfViewerController> {
    if (ctx.pdfController) return Promise.resolve(ctx.pdfController);
    if (!ctx.pdfControllerPromise) {
      ctx.pdfControllerPromise = import("../pdfViewer")
        .then(({ PdfViewerController }) => {
          ctx.pdfController = new PdfViewerController({
            onStatusChange: () => ctx.updateStatusBar(),
          });
          return ctx.pdfController;
        })
        .catch((err) => {
          ctx.pdfControllerPromise = null;
          throw err;
        });
    }
    return ctx.pdfControllerPromise;
  }

  ctx.ensurePdfController = ensurePdfController;
  ctx.ensureMarkdownPreview = ensureMarkdownPreview;
  ctx.ensureSftpController = ensureSftpController;
  ctx.ensureLangForTab = ensureLangForTab;
}

export function initImageControllers(ctx: AppContext): void {
  ctx.imageLightbox = new ImageLightbox();
  ctx.imageViewer = new ImageViewerController({
    onNavigateSibling: (dir) => {
      void ctx.navigateSiblingImage(dir);
    },
    onStatusChange: () => ctx.updateStatusBar(),
  });
}
