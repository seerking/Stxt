// 状态栏：状态信息渲染与文件类型/换行符/编码切换菜单。
import { getFileTypeDef, isFileTypeId } from "../fileTypes";
import { formatFileSize } from "../imageViewer";
import type { AppContext } from "./context";
import { queryEncodingMenuDom } from "./dom";
import { formatBytes, isLargeFile, largeFileNotice } from "../largeFile";

export function registerStatusBar(ctx: AppContext): void {
  function updateStatusBar() {
    const tab = ctx.getActiveTab();
    ctx.syncEmptyState();
    if (!tab) return;

    if (tab.kind === "sftp") {
      const st = tab.sftpState;
      ctx.statusPath.textContent = st?.connected
        ? `[SFTP: ${st.siteLabel}] ${st.remoteDir}`
        : "SFTP 双栏文件管理器（未连接）";
      ctx.statusMode.textContent = st?.connected ? "SFTP 已连接" : "SFTP";
      ctx.statusMode.classList.remove("hidden");
      ctx.statusFileTypeWrap.classList.add("hidden");
      ctx.statusEol.classList.add("hidden");
      ctx.statusCursor.textContent = st?.localDir ? `本地：${st.localDir}` : "";
      ctx.statusEncoding.textContent = "SFTP";
      ctx.statusLines.textContent = st?.connected ? `${st.username}@${st.host}:${st.port}` : "待连接";
      return;
    }

    ctx.statusPath.textContent = tab.remote
      ? `[SFTP: ${tab.remote.siteLabel}] ${tab.remote.remotePath}`
      : tab.path ?? tab.title;

    if (tab.kind === "pdf") {
      const pdf = tab.pdfData;
      ctx.statusMode.textContent = tab.remote ? "远程 PDF" : "PDF 查看";
      ctx.statusMode.classList.remove("hidden");
      ctx.statusFileTypeWrap.classList.add("hidden");
      ctx.statusEol.classList.add("hidden");
      ctx.statusCursor.textContent =
        pdf && pdf.numPages > 0 ? `第 ${pdf.page} / ${pdf.numPages} 页` : "加载中...";
      ctx.statusEncoding.textContent = "PDF";
      ctx.statusLines.textContent = pdf
        ? `${formatFileSize(pdf.sizeBytes)} · ${pdf.fitWidth ? "适应宽度" : `${Math.round(pdf.scale * 100)}%`}${pdf.docTitle ? ` · ${pdf.docTitle}` : ""}`
        : "";
      return;
    }

    if (tab.kind === "image") {
      const img = tab.imageData;
      ctx.statusMode.textContent = tab.remote ? "远程看图" : "看图模式";
      ctx.statusMode.classList.remove("hidden");
      ctx.statusFileTypeWrap.classList.add("hidden");
      ctx.statusEol.classList.add("hidden");
      if (img && img.naturalWidth > 0) {
        ctx.statusCursor.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
      } else {
        ctx.statusCursor.textContent = "加载中...";
      }
      ctx.statusEncoding.textContent = img?.mime ? img.mime.replace("image/", "").toUpperCase() : "IMG";
      ctx.statusLines.textContent = img ? `${formatFileSize(img.sizeBytes)} · ${Math.round(img.scale * 100)}%` : "";
      return;
    }

    // 大文件模式状态提示（覆盖 viewMode 设置的模式文案，含降级说明 tooltip）
    if (isLargeFile(tab.largeFile)) {
      const label = tab.largeFile!.level === "huge" ? "超大文件模式" : "大文件模式";
      ctx.statusMode.textContent = `${label} · ${formatBytes(tab.largeFile!.sizeBytes)}`;
      ctx.statusMode.title = largeFileNotice(tab.largeFile!);
      ctx.statusMode.classList.remove("hidden");
    } else if (tab.viewMode === "edit" && !tab.remote) {
      ctx.statusMode.classList.add("hidden");
      ctx.statusMode.title = "";
    }
    ctx.statusFileTypeWrap.classList.remove("hidden");
    ctx.statusEol.classList.remove("hidden");
    const typeDef = getFileTypeDef(tab.fileType);
    ctx.statusFileType.textContent = typeDef.label;
    ctx.statusEncoding.textContent = tab.encoding;
    ctx.statusEol.textContent = tab.eol;
    const state = ctx.editorView.state;
    const pos = state.selection.main.head;
    const line = state.doc.lineAt(pos);
    ctx.statusCursor.textContent = `行 ${line.number}, 列 ${pos - line.from + 1}`;
    ctx.statusLines.textContent = `共 ${state.doc.lines} 行`;
  }

  ctx.updateStatusBar = updateStatusBar;
}

export function initStatusBarMenus(ctx: AppContext): void {
  ctx.statusFileType.onclick = (e) => {
    e.stopPropagation();
    const tab = ctx.getActiveTab();
    if (!tab || tab.kind !== "text") return;
    ctx.closeMenubar();
    ctx.closeNewTabTypeMenu();
    ctx.hlPaletteMenu.classList.add("hidden");
    ctx.encodingMenu.classList.add("hidden");
    for (const item of Array.from(ctx.filetypeMenu.querySelectorAll<HTMLButtonElement>("[data-switch-filetype]"))) {
      item.classList.toggle("selected-type", item.dataset.switchFiletype === tab.fileType);
    }
    ctx.filetypeMenu.classList.toggle("hidden");
  };

  for (const btn of Array.from(ctx.filetypeMenu.querySelectorAll<HTMLButtonElement>("[data-switch-filetype]"))) {
    btn.onclick = (e) => {
      e.stopPropagation();
      ctx.filetypeMenu.classList.add("hidden");
      const typeId = btn.dataset.switchFiletype;
      if (isFileTypeId(typeId)) {
        ctx.setActiveTabFileType(typeId);
      }
    };
  }

  // 状态栏换行符切换（CRLF / LF）
  ctx.statusEol.onclick = (e) => {
    e.stopPropagation();
    const tab = ctx.getActiveTab();
    if (!tab || tab.kind !== "text") return;
    tab.eol = tab.eol === "CRLF" ? "LF" : "CRLF";
    tab.dirty = true;
    ctx.renderTabs();
    ctx.updateStatusBar();
  };
  Object.assign(ctx, queryEncodingMenuDom());
  ctx.statusEncoding.onclick = (e) => {
    e.stopPropagation();
    const tab = ctx.getActiveTab();
    if (!tab || tab.kind !== "text") return;
    ctx.closeMenubar();
    ctx.closeNewTabTypeMenu();
    ctx.hlPaletteMenu.classList.add("hidden");
    ctx.filetypeMenu.classList.add("hidden");
    ctx.encodingMenu.classList.toggle("hidden");
  };
  document.addEventListener("click", () => {
    ctx.encodingMenu.classList.add("hidden");
    ctx.filetypeMenu.classList.add("hidden");
  });

  for (const btn of Array.from(ctx.encodingMenu.querySelectorAll<HTMLButtonElement>("[data-enc-reopen]"))) {
    btn.onclick = async (e) => {
      e.stopPropagation();
      ctx.encodingMenu.classList.add("hidden");
      const enc = btn.dataset.encReopen!;
      const tab = ctx.getActiveTab();
      if (!tab || tab.kind !== "text" || (!tab.path && !tab.remote)) return;
      if (tab.dirty) {
        ctx.openConfirmModal(
          { kind: "reopen", tabId: tab.id, encoding: enc },
          `“${tab.title}”有未保存的更改，按 ${enc} 重新读取前是否先保存？`,
          "保存后重读",
          "放弃更改并重读"
        );
        return;
      }
      await ctx.performReopenWithEncoding(tab.id, enc);
    };
  }

  for (const btn of Array.from(ctx.encodingMenu.querySelectorAll<HTMLButtonElement>("[data-enc-convert]"))) {
    btn.onclick = (e) => {
      e.stopPropagation();
      ctx.encodingMenu.classList.add("hidden");
      const enc = btn.dataset.encConvert!;
      const tab = ctx.getActiveTab();
      if (!tab || tab.kind !== "text") return;
      tab.encoding = enc;
      tab.dirty = true;
      ctx.renderTabs();
      ctx.updateStatusBar();
    };
  }
}
