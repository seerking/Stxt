// PDF 只读查看器（懒加载 chunk，打开 PDF 标签时才 import）。
// 基于 pdf.js：连续滚动、按页懒渲染（IntersectionObserver，离屏取消）、
// 文本层选择复制、全文搜索高亮、文档大纲、加密密码提示。
// 安全：不渲染注释层（PDF 内 JS/表单/外链一律不执行不打开）、
// isEvalSupported=false，worker 为同源静态资源（CSP worker-src 'self'）。
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {
  clampPage,
  clampScale,
  findTextMatches,
  fitWidthScale,
  parsePageInput,
  PDF_ZOOM_STORAGE_KEY,
  stepZoom,
  type PdfTabData,
  type PdfTextMatch,
} from "./pdfFile";
import type { TabItem } from "./app/types";
import { formatError, showToast } from "./toast";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

interface PageTextItem {
  str: string;
  start: number;
  end: number;
  transform: number[];
  width: number;
  height: number;
}

interface DocEntry {
  task: pdfjs.PDFDocumentLoadingTask;
  doc: pdfjs.PDFDocumentProxy | null;
  pageDims: Map<number, { w: number; h: number }>;
  pageTexts: string[] | null;
  pageItems: Map<number, PageTextItem[]>;
  outline: OutlineNode[] | null;
  error: string | null;
  loading: boolean;
}

interface OutlineNode {
  title: string;
  dest: unknown;
  items: OutlineNode[];
}

interface RenderState {
  cancel: () => void;
  renderedScale: number;
}

export interface PdfViewerCallbacks {
  onStatusChange: () => void;
}

export class PdfViewerController {
  private callbacks: PdfViewerCallbacks;
  private pane: HTMLElement;
  private scrollEl: HTMLElement;
  private pagesEl: HTMLElement;
  private outlineEl: HTMLElement;
  private outlineList: HTMLElement;
  private pageInput: HTMLInputElement;
  private pageTotal: HTMLElement;
  private zoomSelect: HTMLSelectElement;
  private searchInput: HTMLInputElement;
  private searchCount: HTMLElement;
  private stateEl: HTMLElement;
  private passwordBox: HTMLElement;
  private passwordInput: HTMLInputElement;
  private btnOutline: HTMLButtonElement;

  private docs = new Map<number, DocEntry>();
  private tab: TabItem | null = null;
  private data: PdfTabData | null = null;
  private pageEls: HTMLElement[] = [];
  private renders = new Map<number, RenderState>();
  private observer: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private passwordCallback: ((password: string) => void) | null = null;
  private passwordIncorrect = false;
  private searchMatches: PdfTextMatch[] = [];
  private searchIndex = -1;
  private searchSeq = 0;
  private scrollRaf = 0;
  private suppressScrollSync = false;

  constructor(callbacks: PdfViewerCallbacks) {
    this.callbacks = callbacks;
    const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    this.pane = byId("pdf-pane");
    this.scrollEl = byId("pdf-scroll");
    this.pagesEl = byId("pdf-pages");
    this.outlineEl = byId("pdf-outline");
    this.outlineList = byId("pdf-outline-list");
    this.pageInput = byId<HTMLInputElement>("pdf-page-input");
    this.pageTotal = byId("pdf-page-total");
    this.zoomSelect = byId<HTMLSelectElement>("pdf-zoom-select");
    this.searchInput = byId<HTMLInputElement>("pdf-search-input");
    this.searchCount = byId("pdf-search-count");
    this.stateEl = byId("pdf-state");
    this.passwordBox = byId("pdf-password-box");
    this.passwordInput = byId<HTMLInputElement>("pdf-password-input");
    this.btnOutline = byId<HTMLButtonElement>("btn-pdf-outline");
    this.bindToolbar();
  }

  // ---------- 标签绑定与文档加载 ----------

  public bindTab(tab: TabItem): void {
    // 若从另一加密 PDF 切走且密码框正打开，保留回调以便切回时继续提示
    if (this.tab && this.tab.id !== tab.id && this.passwordCallback) {
      this.pendingPasswords.set(this.tab.id, {
        callback: this.passwordCallback,
        incorrect: this.passwordIncorrect,
      });
    }
    this.observer?.disconnect();
    this.observer = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    for (const r of this.renders.values()) r.cancel();
    this.renders.clear();

    this.tab = tab;
    this.data = tab.pdfData ?? null;
    this.searchSeq++;
    this.searchMatches = [];
    this.searchIndex = -1;
    this.searchInput.value = "";
    this.searchCount.textContent = "";
    this.hidePassword();
    if (!this.data) return;
    let entry = this.docs.get(tab.id);
    if (!entry) {
      entry = this.startLoad(tab);
      this.docs.set(tab.id, entry);
      const tabId = tab.id;
      this.data.dispose = () => this.disposeDoc(tabId);
    }
    this.renderShell(entry);
    if (entry.doc) {
      this.buildPages(entry);
    } else if (!entry.error) {
      this.showState("正在加载 PDF…");
    }
    this.callbacks.onStatusChange();
  }

  private startLoad(tab: TabItem): DocEntry {
    const data = tab.pdfData!;
    const base = import.meta.env.BASE_URL || "/";
    const task = pdfjs.getDocument({
      ...(data.data ? { data: new Uint8Array(data.data.slice(0)) } : { url: data.url ?? "" }),
      cMapUrl: `${base}pdfjs/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${base}pdfjs/standard_fonts/`,
      isEvalSupported: false,
      enableXfa: false,
      useSystemFonts: true,
      // stxt-local 协议不支持 Range，整文件拉取后解析
      disableRange: true,
      disableStream: true,
    });
    const entry: DocEntry = {
      task,
      doc: null,
      pageDims: new Map(),
      pageTexts: null,
      pageItems: new Map(),
      outline: null,
      error: null,
      loading: true,
    };
    task.onPassword = (updatePassword: (password: string) => void, reason: number) => {
      const incorrect = reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD;
      if (this.tab?.id !== tab.id) {
        // 非激活标签的加密文档等切回时再问：先挂起回调
        this.pendingPasswords.set(tab.id, { callback: updatePassword, incorrect });
        return;
      }
      this.askPassword(updatePassword, incorrect);
    };
    task.promise
      .then(async (doc) => {
        entry.doc = doc;
        entry.loading = false;
        data.numPages = doc.numPages;
        data.page = clampPage(data.page, doc.numPages);
        try {
          const meta = await doc.getMetadata();
          const title = (meta.info as { Title?: string } | undefined)?.Title?.trim();
          if (title) data.docTitle = title;
        } catch {
          // 元数据缺失不影响查看
        }
        try {
          entry.outline = (await doc.getOutline()) as OutlineNode[] | null;
        } catch {
          entry.outline = null;
        }
        if (this.tab?.id === tab.id) {
          this.renderShell(entry);
          this.buildPages(entry);
          this.callbacks.onStatusChange();
        }
      })
      .catch((err: unknown) => {
        entry.loading = false;
        entry.error = this.friendlyError(err);
        if (this.tab?.id === tab.id) {
          this.renderShell(entry);
          this.callbacks.onStatusChange();
        }
      });
    return entry;
  }

  private pendingPasswords = new Map<
    number,
    { callback: (password: string) => void; incorrect: boolean }
  >();

  private friendlyError(err: unknown): string {
    const name = (err as { name?: string })?.name ?? "";
    if (name === "InvalidPDFException") return "这不是有效的 PDF 文件，或文件已损坏。";
    if (name === "MissingPDFException") return "PDF 文件不存在或已被移动。";
    if (name === "PasswordException") return "密码不正确或已取消输入，无法打开加密 PDF。";
    if (name === "UnexpectedResponseException") return "读取 PDF 失败，文件可能已被移动或权限不足。";
    return `打开 PDF 失败：${formatError(err)}`;
  }

  private disposeDoc(tabId: number): void {
    const entry = this.docs.get(tabId);
    if (!entry) return;
    this.docs.delete(tabId);
    this.pendingPasswords.delete(tabId);
    void entry.task.destroy().catch(() => {});
    if (this.tab?.id === tabId) {
      this.tab = null;
      this.data = null;
    }
  }

  // ---------- 页面骨架与懒渲染 ----------

  private renderShell(entry: DocEntry): void {
    const data = this.data!;
    this.pageTotal.textContent = data.numPages > 0 ? `/ ${data.numPages}` : "";
    this.pageInput.value = String(data.page);
    this.syncZoomSelect();
    const hasOutline = Boolean(entry.outline && entry.outline.length > 0);
    this.btnOutline.disabled = !hasOutline;
    this.btnOutline.classList.toggle("active", hasOutline && data.outlineOpen);
    this.outlineEl.classList.toggle("hidden", !(hasOutline && data.outlineOpen));
    if (hasOutline) this.renderOutline(entry.outline!);
    if (entry.error) {
      this.pagesEl.innerHTML = "";
      this.pageEls = [];
      this.showState(entry.error, true);
    } else if (!entry.doc) {
      const pending = this.pendingPasswords.get(this.tab!.id);
      if (pending) {
        this.pendingPasswords.delete(this.tab!.id);
        this.askPassword(pending.callback, pending.incorrect);
      } else {
        this.showState("正在加载 PDF…");
      }
    } else {
      this.hideState();
    }
  }

  private showState(text: string, isError = false): void {
    this.stateEl.textContent = text;
    this.stateEl.classList.toggle("pdf-state-error", isError);
    this.stateEl.classList.remove("hidden");
  }

  private hideState(): void {
    this.stateEl.classList.add("hidden");
  }

  private async buildPages(entry: DocEntry): Promise<void> {
    const data = this.data!;
    const doc = entry.doc!;
    // 先取第一页尺寸作为占位基准，其余页渲染时校正
    if (!entry.pageDims.has(1)) {
      try {
        const first = await doc.getPage(1);
        const vp = first.getViewport({ scale: 1 });
        entry.pageDims.set(1, { w: vp.width, h: vp.height });
      } catch {
        entry.pageDims.set(1, { w: 595, h: 842 });
      }
    }
    if (this.tab === null || this.docs.get(this.tab.id) !== entry) return;
    if (data.fitWidth) {
      data.scale = fitWidthScale(this.scrollEl.clientWidth, entry.pageDims.get(1)!.w);
    }
    this.observer?.disconnect();
    this.renders.clear();
    this.pagesEl.innerHTML = "";
    this.pageEls = [];
    const fallback = entry.pageDims.get(1)!;
    for (let i = 1; i <= doc.numPages; i++) {
      const dims = entry.pageDims.get(i) ?? fallback;
      const el = document.createElement("div");
      el.className = "pdf-page";
      el.dataset.page = String(i);
      el.setAttribute("role", "document");
      el.setAttribute("aria-label", `第 ${i} 页，共 ${doc.numPages} 页`);
      el.style.width = `${Math.round(dims.w * data.scale)}px`;
      el.style.height = `${Math.round(dims.h * data.scale)}px`;
      const badge = document.createElement("div");
      badge.className = "pdf-page-badge";
      badge.textContent = String(i);
      el.appendChild(badge);
      this.pagesEl.appendChild(el);
      this.pageEls.push(el);
    }
    this.observer = new IntersectionObserver(
      (records) => {
        for (const rec of records) {
          const page = Number((rec.target as HTMLElement).dataset.page);
          if (rec.isIntersecting) {
            void this.renderPage(entry, page);
          } else {
            this.renders.get(page)?.cancel();
          }
        }
      },
      { root: this.scrollEl, rootMargin: "900px 0px" }
    );
    for (const el of this.pageEls) this.observer.observe(el);
    this.resizeObserver?.disconnect();
    this.resizeObserver = new ResizeObserver(() => {
      if (this.data?.fitWidth && entry.doc && this.pane.offsetParent !== null) {
        const dims = entry.pageDims.get(1);
        if (!dims) return;
        const next = fitWidthScale(this.scrollEl.clientWidth, dims.w);
        if (Math.abs(next - this.data.scale) > 0.01) {
          this.applyScale(next, true);
        }
      }
    });
    this.resizeObserver.observe(this.scrollEl);
    this.syncZoomSelect();
    this.pageInput.value = String(data.page);
    // 恢复到上次页码（首次为第 1 页）
    this.suppressScrollSync = true;
    this.scrollToPage(data.page, false);
    requestAnimationFrame(() => {
      this.suppressScrollSync = false;
    });
  }

  private async renderPage(entry: DocEntry, pageNum: number): Promise<void> {
    const data = this.data;
    const el = this.pageEls[pageNum - 1];
    if (!data || !el || !entry.doc) return;
    const existing = this.renders.get(pageNum);
    if (existing && Math.abs(existing.renderedScale - data.scale) < 0.001 && el.querySelector("canvas")) {
      return;
    }
    existing?.cancel();
    let cancelled = false;
    const state: RenderState = {
      cancel: () => {
        cancelled = true;
      },
      renderedScale: data.scale,
    };
    this.renders.set(pageNum, state);
    try {
      const page = await entry.doc.getPage(pageNum);
      if (cancelled || this.data !== data) return;
      const viewport = page.getViewport({ scale: data.scale });
      entry.pageDims.set(pageNum, {
        w: viewport.width / data.scale,
        h: viewport.height / data.scale,
      });
      el.style.width = `${Math.round(viewport.width)}px`;
      el.style.height = `${Math.round(viewport.height)}px`;

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const canvas = document.createElement("canvas");
      canvas.className = "pdf-page-canvas";
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${Math.round(viewport.width)}px`;
      canvas.style.height = `${Math.round(viewport.height)}px`;
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) return;
      const renderTask = page.render({
        canvasContext: ctx2d,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      });
      state.cancel = () => {
        cancelled = true;
        renderTask.cancel();
      };
      await renderTask.promise;
      if (cancelled || this.data !== data) return;

      const textLayerEl = document.createElement("div");
      textLayerEl.className = "pdf-text-layer";
      textLayerEl.style.setProperty("--scale-factor", String(data.scale));
      const textContent = await page.getTextContent();
      if (cancelled || this.data !== data) return;
      this.cachePageText(entry, pageNum, textContent.items as Array<Record<string, unknown>>);
      const textLayer = new pdfjs.TextLayer({
        textContentSource: textContent,
        container: textLayerEl,
        viewport,
      });
      await textLayer.render();
      if (cancelled || this.data !== data) return;

      const badge = el.querySelector(".pdf-page-badge");
      el.replaceChildren(canvas, textLayerEl);
      if (badge) el.appendChild(badge);
      this.drawHighlights(entry, pageNum);
    } catch (err) {
      const name = (err as { name?: string })?.name ?? "";
      if (name !== "RenderingCancelledException" && !cancelled) {
        console.warn(`PDF 第 ${pageNum} 页渲染失败`, err);
      }
    }
  }

  private cachePageText(
    entry: DocEntry,
    pageNum: number,
    items: Array<Record<string, unknown>>
  ): void {
    if (entry.pageItems.has(pageNum)) return;
    const parsed: PageTextItem[] = [];
    let text = "";
    for (const item of items) {
      const str = typeof item.str === "string" ? item.str : "";
      if (!str) continue;
      const start = text.length;
      text += str;
      parsed.push({
        str,
        start,
        end: text.length,
        transform: (item.transform as number[]) ?? [1, 0, 0, 1, 0, 0],
        width: Number(item.width ?? 0),
        height: Number(item.height ?? 0),
      });
      if (item.hasEOL) text += "\n";
      else text += " ";
    }
    entry.pageItems.set(pageNum, parsed);
    if (entry.pageTexts) entry.pageTexts[pageNum - 1] = text;
  }

  // ---------- 导航 / 缩放 ----------

  public goToPage(page: number): void {
    if (!this.data) return;
    const target = clampPage(page, this.data.numPages);
    this.data.page = target;
    this.pageInput.value = String(target);
    this.scrollToPage(target, true);
    this.callbacks.onStatusChange();
  }

  private scrollToPage(page: number, smooth: boolean): void {
    const el = this.pageEls[page - 1];
    if (!el) return;
    this.scrollEl.scrollTo({
      top: Math.max(0, el.offsetTop - 12),
      behavior: smooth ? "smooth" : "auto",
    });
  }

  private currentPageFromScroll(): number {
    const probe = this.scrollEl.scrollTop + this.scrollEl.clientHeight * 0.35;
    let current = 1;
    for (let i = 0; i < this.pageEls.length; i++) {
      if (this.pageEls[i].offsetTop <= probe) current = i + 1;
      else break;
    }
    return current;
  }

  private applyScale(scale: number, keepFitWidth: boolean): void {
    const data = this.data;
    const entry = this.tab ? this.docs.get(this.tab.id) : undefined;
    if (!data || !entry?.doc) return;
    const anchorPage = this.currentPageFromScroll();
    data.scale = clampScale(scale);
    data.fitWidth = keepFitWidth;
    this.persistZoom();
    const fallback = entry.pageDims.get(1) ?? { w: 595, h: 842 };
    this.pageEls.forEach((el, idx) => {
      const dims = entry.pageDims.get(idx + 1) ?? fallback;
      el.style.width = `${Math.round(dims.w * data.scale)}px`;
      el.style.height = `${Math.round(dims.h * data.scale)}px`;
      // 缩放后旧画布/文本层失效，清空等待观察器重渲染
      el.querySelectorAll("canvas, .pdf-text-layer, .pdf-highlight-layer").forEach((n) => n.remove());
    });
    this.renders.clear();
    this.syncZoomSelect();
    this.suppressScrollSync = true;
    this.scrollToPage(anchorPage, false);
    requestAnimationFrame(() => {
      this.suppressScrollSync = false;
      // 观察器对已在视口内的页不会再触发，手动补渲染当前页附近
      for (let p = Math.max(1, anchorPage - 1); p <= Math.min(data.numPages, anchorPage + 1); p++) {
        void this.renderPage(entry, p);
      }
    });
    this.callbacks.onStatusChange();
  }

  private persistZoom(): void {
    if (!this.data) return;
    try {
      localStorage.setItem(
        PDF_ZOOM_STORAGE_KEY,
        JSON.stringify({ fitWidth: this.data.fitWidth, scale: this.data.scale })
      );
    } catch {
      // 忽略存储失败
    }
  }

  private syncZoomSelect(): void {
    if (!this.data) return;
    this.zoomSelect.value = this.data.fitWidth ? "fit" : String(this.data.scale);
    if (this.zoomSelect.value === "") {
      // 非预设倍率（如 Ctrl+滚轮）：临时插入选项展示当前百分比
      let custom = this.zoomSelect.querySelector<HTMLOptionElement>("option[data-custom]");
      if (!custom) {
        custom = document.createElement("option");
        custom.dataset.custom = "1";
        this.zoomSelect.appendChild(custom);
      }
      custom.value = String(this.data.scale);
      custom.textContent = `${Math.round(this.data.scale * 100)}%`;
      this.zoomSelect.value = custom.value;
    }
  }

  // ---------- 搜索 ----------

  public focusSearch(): void {
    this.searchInput.focus();
    this.searchInput.select();
  }

  private async runSearch(query: string): Promise<void> {
    const entry = this.tab ? this.docs.get(this.tab.id) : undefined;
    const data = this.data;
    if (!entry?.doc || !data) return;
    const seq = ++this.searchSeq;
    if (!query.trim()) {
      this.searchMatches = [];
      this.searchIndex = -1;
      this.searchCount.textContent = "";
      this.clearHighlights();
      return;
    }
    if (!entry.pageTexts) {
      entry.pageTexts = new Array<string>(entry.doc.numPages).fill("");
      for (let p = 1; p <= entry.doc.numPages; p++) {
        if (seq !== this.searchSeq) return;
        if (!entry.pageItems.has(p)) {
          try {
            const page = await entry.doc.getPage(p);
            const tc = await page.getTextContent();
            this.cachePageText(entry, p, tc.items as Array<Record<string, unknown>>);
          } catch {
            // 单页文本提取失败跳过
          }
        } else if (!entry.pageTexts[p - 1]) {
          // 已渲染页的文本在 cachePageText 时未回填（pageTexts 当时为 null）
          const items = entry.pageItems.get(p)!;
          entry.pageTexts[p - 1] = items.map((i) => i.str).join(" ");
        }
      }
    }
    if (seq !== this.searchSeq) return;
    this.searchMatches = findTextMatches(entry.pageTexts, query);
    this.searchIndex = this.searchMatches.length > 0 ? 0 : -1;
    this.updateSearchCount();
    this.clearHighlights();
    if (this.searchIndex >= 0) {
      this.jumpToMatch(entry);
    } else {
      showToast("未找到匹配文本", "info", 2000);
    }
  }

  private updateSearchCount(): void {
    this.searchCount.textContent =
      this.searchMatches.length > 0
        ? `${this.searchIndex + 1} / ${this.searchMatches.length}`
        : this.searchInput.value.trim()
          ? "0 / 0"
          : "";
  }

  private stepMatch(direction: -1 | 1): void {
    const entry = this.tab ? this.docs.get(this.tab.id) : undefined;
    if (!entry || this.searchMatches.length === 0) return;
    this.searchIndex =
      (this.searchIndex + direction + this.searchMatches.length) % this.searchMatches.length;
    this.updateSearchCount();
    this.clearHighlights();
    this.jumpToMatch(entry);
  }

  private jumpToMatch(entry: DocEntry): void {
    const match = this.searchMatches[this.searchIndex];
    if (!match) return;
    this.goToPage(match.page);
    void this.renderPage(entry, match.page).then(() => this.drawHighlights(entry, match.page));
  }

  private clearHighlights(): void {
    this.pagesEl.querySelectorAll(".pdf-highlight-layer").forEach((n) => n.remove());
  }

  private drawHighlights(entry: DocEntry, pageNum: number): void {
    const data = this.data;
    const el = this.pageEls[pageNum - 1];
    if (!data || !el || this.searchMatches.length === 0) return;
    el.querySelector(".pdf-highlight-layer")?.remove();
    const items = entry.pageItems.get(pageNum);
    if (!items) return;
    const pageMatches = this.searchMatches
      .map((m, idx) => ({ m, idx }))
      .filter(({ m }) => m.page === pageNum);
    if (pageMatches.length === 0) return;
    const seq = this.searchSeq;
    void entry.doc?.getPage(pageNum).then((page) => {
      if (this.data !== data || seq !== this.searchSeq || this.searchMatches.length === 0) return;
      el.querySelector(".pdf-highlight-layer")?.remove();
      const viewport = page.getViewport({ scale: data.scale });
      const layer = document.createElement("div");
      layer.className = "pdf-highlight-layer";
      for (const { m, idx } of pageMatches) {
        for (const item of items) {
          if (item.end <= m.start || item.start >= m.end) continue;
          const [, , , , tx, ty] = item.transform;
          const rect = viewport.convertToViewportRectangle([
            tx,
            ty,
            tx + item.width,
            ty + item.height,
          ]);
          const div = document.createElement("div");
          div.className = `pdf-highlight${idx === this.searchIndex ? " current" : ""}`;
          div.style.left = `${Math.min(rect[0], rect[2])}px`;
          div.style.top = `${Math.min(rect[1], rect[3])}px`;
          div.style.width = `${Math.abs(rect[2] - rect[0])}px`;
          div.style.height = `${Math.abs(rect[3] - rect[1])}px`;
          layer.appendChild(div);
        }
      }
      el.appendChild(layer);
    });
  }

  // ---------- 大纲 ----------

  private renderOutline(nodes: OutlineNode[]): void {
    this.outlineList.innerHTML = "";
    const build = (list: OutlineNode[], depth: number, parent: HTMLElement) => {
      for (const node of list) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pdf-outline-item";
        btn.style.paddingLeft = `${10 + depth * 14}px`;
        btn.textContent = node.title || "（无标题）";
        btn.title = node.title;
        btn.onclick = () => void this.goToDest(node.dest);
        parent.appendChild(btn);
        if (node.items?.length) build(node.items, depth + 1, parent);
      }
    };
    build(nodes, 0, this.outlineList);
  }

  private async goToDest(dest: unknown): Promise<void> {
    const entry = this.tab ? this.docs.get(this.tab.id) : undefined;
    if (!entry?.doc || dest == null) return;
    try {
      const resolved =
        typeof dest === "string" ? await entry.doc.getDestination(dest) : (dest as unknown[]);
      if (!resolved || resolved.length === 0) return;
      const ref = resolved[0];
      const pageIndex =
        typeof ref === "number" ? ref : await entry.doc.getPageIndex(ref as never);
      this.goToPage(pageIndex + 1);
    } catch {
      showToast("无法跳转到该大纲位置", "warn", 2000);
    }
  }

  // ---------- 密码 ----------

  private askPassword(callback: (password: string) => void, incorrect: boolean): void {
    this.passwordCallback = callback;
    this.passwordIncorrect = incorrect;
    this.hideState();
    this.passwordBox.classList.remove("hidden");
    const label = this.passwordBox.querySelector(".pdf-password-label");
    if (label) {
      label.textContent = incorrect
        ? "密码不正确，请重新输入："
        : "此 PDF 已加密，请输入打开密码：";
    }
    this.passwordInput.value = "";
    this.passwordInput.focus();
  }

  private hidePassword(): void {
    this.passwordBox.classList.add("hidden");
    this.passwordCallback = null;
    this.passwordIncorrect = false;
  }

  // ---------- 工具栏与键盘 ----------

  private bindToolbar(): void {
    const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    byId<HTMLButtonElement>("btn-pdf-prev").onclick = () => {
      if (this.data) this.goToPage(this.data.page - 1);
    };
    byId<HTMLButtonElement>("btn-pdf-next").onclick = () => {
      if (this.data) this.goToPage(this.data.page + 1);
    };
    byId<HTMLButtonElement>("btn-pdf-zoom-in").onclick = () => {
      if (this.data) this.applyScale(stepZoom(this.data.scale, 1), false);
    };
    byId<HTMLButtonElement>("btn-pdf-zoom-out").onclick = () => {
      if (this.data) this.applyScale(stepZoom(this.data.scale, -1), false);
    };
    this.zoomSelect.onchange = () => {
      const entry = this.tab ? this.docs.get(this.tab.id) : undefined;
      if (this.zoomSelect.value === "fit") {
        const dims = entry?.pageDims.get(1);
        if (dims) this.applyScale(fitWidthScale(this.scrollEl.clientWidth, dims.w), true);
      } else {
        this.applyScale(Number(this.zoomSelect.value), false);
      }
    };
    this.pageInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && this.data) {
        const page = parsePageInput(this.pageInput.value, this.data.numPages);
        if (page !== null) this.goToPage(page);
        else this.pageInput.value = String(this.data.page);
        this.pageInput.blur();
      }
    });
    this.btnOutline.onclick = () => {
      if (!this.data) return;
      this.data.outlineOpen = !this.data.outlineOpen;
      this.outlineEl.classList.toggle("hidden", !this.data.outlineOpen);
      this.btnOutline.classList.toggle("active", this.data.outlineOpen);
      if (this.data.fitWidth) {
        const entry = this.tab ? this.docs.get(this.tab.id) : undefined;
        const dims = entry?.pageDims.get(1);
        if (dims) {
          requestAnimationFrame(() =>
            this.applyScale(fitWidthScale(this.scrollEl.clientWidth, dims.w), true)
          );
        }
      }
    };
    let searchTimer = 0;
    this.searchInput.addEventListener("input", () => {
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => void this.runSearch(this.searchInput.value), 300);
    });
    this.searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (this.searchMatches.length > 0) this.stepMatch(e.shiftKey ? -1 : 1);
        else void this.runSearch(this.searchInput.value);
      } else if (e.key === "Escape") {
        this.searchInput.value = "";
        void this.runSearch("");
        this.searchInput.blur();
      }
    });
    byId<HTMLButtonElement>("btn-pdf-search-prev").onclick = () => this.stepMatch(-1);
    byId<HTMLButtonElement>("btn-pdf-search-next").onclick = () => this.stepMatch(1);

    const submitPassword = () => {
      const cb = this.passwordCallback;
      const password = this.passwordInput.value;
      this.hidePassword();
      if (cb) {
        this.showState("正在加载 PDF…");
        cb(password);
      }
    };
    byId<HTMLButtonElement>("btn-pdf-password-ok").onclick = submitPassword;
    this.passwordInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submitPassword();
    });
    byId<HTMLButtonElement>("btn-pdf-password-cancel").onclick = () => {
      const tabId = this.tab?.id;
      this.hidePassword();
      if (tabId !== undefined) {
        // 取消即放弃该文档，销毁任务并展示错误态
        const entry = this.docs.get(tabId);
        if (entry) {
          entry.error = "已取消密码输入，无法打开加密 PDF。关闭标签后重新打开可再次尝试。";
          void entry.task.destroy().catch(() => {});
          this.renderShell(entry);
        }
      }
    };

    this.scrollEl.addEventListener(
      "wheel",
      (e) => {
        if (!e.ctrlKey || !this.data) return;
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
        this.applyScale(this.data.scale * factor, false);
      },
      { passive: false }
    );
    this.scrollEl.addEventListener("scroll", () => {
      if (this.suppressScrollSync || !this.data) return;
      cancelAnimationFrame(this.scrollRaf);
      this.scrollRaf = requestAnimationFrame(() => {
        if (!this.data) return;
        const page = this.currentPageFromScroll();
        if (page !== this.data.page) {
          this.data.page = page;
          if (document.activeElement !== this.pageInput) {
            this.pageInput.value = String(page);
          }
          this.callbacks.onStatusChange();
        }
      });
    });
  }

  /** PDF 标签激活时的键盘处理；返回 true 表示已消费。 */
  public handleKey(e: KeyboardEvent): boolean {
    if (!this.data || this.data.numPages === 0) return false;
    switch (e.key) {
      case "PageDown":
        e.preventDefault();
        this.goToPage(this.data.page + 1);
        return true;
      case "PageUp":
        e.preventDefault();
        this.goToPage(this.data.page - 1);
        return true;
      case "Home":
        e.preventDefault();
        this.goToPage(1);
        return true;
      case "End":
        e.preventDefault();
        this.goToPage(this.data.numPages);
        return true;
      case "+":
      case "=":
        if (!e.ctrlKey) {
          this.applyScale(stepZoom(this.data.scale, 1), false);
          return true;
        }
        return false;
      case "-":
        if (!e.ctrlKey) {
          this.applyScale(stepZoom(this.data.scale, -1), false);
          return true;
        }
        return false;
      case "0":
        if (!e.ctrlKey) {
          const entry = this.tab ? this.docs.get(this.tab.id) : undefined;
          const dims = entry?.pageDims.get(1);
          if (dims) this.applyScale(fitWidthScale(this.scrollEl.clientWidth, dims.w), true);
          return true;
        }
        return false;
      default:
        return false;
    }
  }
}
