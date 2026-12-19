// 命令面板（Ctrl+Shift+P）与快速打开（Ctrl+P）：共用浮层与模糊搜索。
// 本模块经 shortcuts.ts 动态 import 懒加载，不进首屏 chunk。
// 命令执行全部复用 ctx 既有动作 / 既有按钮点击，不复制业务逻辑。
import { redo, selectAll, undo } from "@codemirror/commands";
import { findNext, findPrevious, openSearchPanel } from "@codemirror/search";
import { FILE_TYPES } from "../fileTypes";
import { clearAllHighlights, highlightSelectionOrLine, unhighlightSelectionOrAtCursor } from "../highlighter";
import { persistSetting } from "../settings";
import type { AppContext } from "./context";

/* ---------------- 模糊搜索（纯函数，可测） ---------------- */

/**
 * 子序列模糊匹配评分：query 的每个字符须按序出现在 target 中。
 * 评分奖励：连续命中、词首命中（分隔符后/驼峰）、开头命中；
 * 惩罚：跨度大、target 过长。未匹配返回 null。空 query 返回 0。
 */
export function fuzzyScore(query: string, target: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = target.toLowerCase();
  // DP 求最优子序列匹配（贪心会错过词首命中，如 "all" in "save all"）
  const NEG = -Infinity;
  let prev = new Array<number>(t.length).fill(NEG);
  for (let qi = 0; qi < q.length; qi++) {
    const cur = new Array<number>(t.length).fill(NEG);
    let bestPrev = NEG; // prev[0..i-2] 的最大值（非连续衔接）
    for (let i = 0; i < t.length; i++) {
      if (i >= 2) bestPrev = Math.max(bestPrev, prev[i - 2]);
      if (t[i] !== q[qi]) continue;
      let base: number;
      if (qi === 0) {
        base = -Math.min(i, 10); // 开头前跳过字符惩罚（封顶）
        if (i === 0) base += 20; // 开头命中
        else if (/[\s\-_/\\.:]/.test(t[i - 1])) base += 18; // 词首命中
      } else {
        const consecutive = i > 0 && prev[i - 1] !== NEG ? prev[i - 1] + 15 : NEG;
        const skipped = bestPrev !== NEG ? bestPrev - 2 : NEG;
        base = Math.max(consecutive, skipped);
        if (base === NEG) continue;
      }
      cur[i] = base + 10;
    }
    prev = cur;
  }
  const best = Math.max(...prev);
  if (best === NEG) return null;
  return best - Math.floor(t.length / 16); // 长目标轻微惩罚
}

export interface RankedItem<T> {
  item: T;
  score: number;
}

/** 按 query 对 items 模糊过滤并排序；空 query 保持原序。 */
export function fuzzyFilter<T>(query: string, items: readonly T[], text: (item: T) => string): T[] {
  if (!query.trim()) return [...items];
  const ranked: RankedItem<T>[] = [];
  for (const item of items) {
    const score = fuzzyScore(query, text(item));
    if (score !== null) ranked.push({ item, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.map((r) => r.item);
}

/* ---------------- 命令注册表 ---------------- */

export interface PaletteCommand {
  id: string;
  title: string;
  category: string;
  shortcut?: string;
  keywords?: string;
  /** 返回 false 时在面板中置灰且不可执行（与菜单启用逻辑对齐的近似） */
  enabled?: () => boolean;
  run: () => void | Promise<void>;
}

function clickById(id: string): void {
  document.getElementById(id)?.click();
}

export function buildCommands(ctx: AppContext): PaletteCommand[] {
  const hasTab = () => ctx.tabs.length > 0;
  const isText = () => ctx.getActiveTab()?.kind === "text";
  const isMd = () => {
    const tab = ctx.getActiveTab();
    return !!tab && tab.kind === "text" && (tab.fileType === "md" || ctx.isMarkdownFile(tab.path, tab.title));
  };
  const edit = (fn: () => void) => () => {
    ctx.ensureEditableModeForAction();
    fn();
    ctx.editorView.focus();
  };

  const commands: PaletteCommand[] = [
    // 文件
    { id: "file.new", title: "新建标签", category: "文件", shortcut: "Ctrl+N", keywords: "new tab", run: () => ctx.openNewTabTypeMenu(ctx.btnToolbarNew, false) },
    ...FILE_TYPES.map((def) => ({
      id: `file.new.${def.id}`,
      title: `新建 ${def.label} 文件`,
      category: "文件",
      keywords: `new ${def.id}`,
      run: () => ctx.createNewTabByType(def.id),
    })),
    { id: "file.open", title: "打开文件 / 图片 / PDF...", category: "文件", shortcut: "Ctrl+O", keywords: "open pdf", run: () => ctx.openFileDialog() },
    { id: "file.quickOpen", title: "快速打开文件...", category: "文件", shortcut: "Ctrl+P", keywords: "quick open", run: () => openPalette(ctx, "files") },
    { id: "file.sftp", title: "连接 SFTP 管理器...", category: "文件", shortcut: "Ctrl+Shift+U", keywords: "sftp remote", run: () => ctx.openSftpTab(true) },
    { id: "file.save", title: "保存", category: "文件", shortcut: "Ctrl+S", keywords: "save", enabled: hasTab, run: () => ctx.saveCurrentTab(false) },
    { id: "file.saveAs", title: "另存为...", category: "文件", shortcut: "Ctrl+Shift+S", keywords: "save as", enabled: hasTab, run: () => ctx.saveCurrentTab(true) },
    { id: "file.saveAll", title: "全部保存", category: "文件", keywords: "save all", enabled: hasTab, run: () => ctx.saveAllTabs() },
    { id: "file.autosave", title: "切换自动保存", category: "文件", keywords: "autosave", run: () => ctx.toggleAutoSave() },
    { id: "file.closeTab", title: "关闭当前标签", category: "文件", shortcut: "Ctrl+W", keywords: "close tab", enabled: hasTab, run: () => { if (ctx.activeTabId !== null) ctx.closeTab(ctx.activeTabId); } },
    { id: "file.closeOthers", title: "关闭其他标签", category: "文件", keywords: "close others", enabled: () => ctx.tabs.length > 1, run: () => ctx.closeOtherTabs() },
    { id: "file.exit", title: "退出", category: "文件", shortcut: "Alt+F4", keywords: "exit quit", run: () => ctx.requestWindowClose() },
    // 编辑
    { id: "edit.undo", title: "撤销", category: "编辑", shortcut: "Ctrl+Z", keywords: "undo", enabled: isText, run: edit(() => undo(ctx.editorView)) },
    { id: "edit.redo", title: "重做", category: "编辑", shortcut: "Ctrl+Y", keywords: "redo", enabled: isText, run: edit(() => redo(ctx.editorView)) },
    { id: "edit.cut", title: "剪切", category: "编辑", shortcut: "Ctrl+X", keywords: "cut", enabled: isText, run: () => clickById("menu-edit-cut") },
    { id: "edit.copy", title: "复制", category: "编辑", shortcut: "Ctrl+C", keywords: "copy", enabled: hasTab, run: () => clickById("menu-edit-copy") },
    { id: "edit.paste", title: "粘贴", category: "编辑", shortcut: "Ctrl+V", keywords: "paste", enabled: isText, run: () => clickById("menu-edit-paste") },
    { id: "edit.selectAll", title: "全选", category: "编辑", shortcut: "Ctrl+A", keywords: "select all", enabled: hasTab, run: () => clickById("menu-edit-select-all") },
    { id: "edit.highlight", title: "荧光高亮选中/当前行", category: "编辑", shortcut: "Ctrl+Shift+H", keywords: "highlight", enabled: isText, run: edit(() => { highlightSelectionOrLine(ctx.editorView, ctx.activeHighlightColor); ctx.persistActiveTabHighlights(); }) },
    { id: "edit.unhighlight", title: "取消选中/光标处高亮", category: "编辑", shortcut: "Ctrl+Alt+H", keywords: "unhighlight", enabled: isText, run: edit(() => { unhighlightSelectionOrAtCursor(ctx.editorView); ctx.persistActiveTabHighlights(); }) },
    { id: "edit.clearHighlight", title: "清除当前文档全部高亮", category: "编辑", keywords: "clear highlight", enabled: isText, run: edit(() => { clearAllHighlights(ctx.editorView); ctx.persistActiveTabHighlights(); }) },
    // 查找
    { id: "search.find", title: "查找...", category: "查找", shortcut: "Ctrl+F", keywords: "find search", enabled: isText, run: edit(() => openSearchPanel(ctx.editorView)) },
    { id: "search.replace", title: "替换...", category: "查找", shortcut: "Ctrl+H", keywords: "replace", enabled: isText, run: () => clickById("menu-search-replace") },
    { id: "search.next", title: "查找下一个", category: "查找", shortcut: "F3", keywords: "find next", enabled: isText, run: edit(() => findNext(ctx.editorView)) },
    { id: "search.prev", title: "查找上一个", category: "查找", shortcut: "Shift+F3", keywords: "find previous", enabled: isText, run: edit(() => findPrevious(ctx.editorView)) },
    { id: "search.goto", title: "跳转到指定行...", category: "查找", shortcut: "Ctrl+G", keywords: "goto line", enabled: isText, run: () => ctx.openGotoModal() },
    { id: "search.global", title: "文件夹全局搜索...", category: "查找", shortcut: "Ctrl+Shift+F", keywords: "global search folder grep", run: () => import("./globalSearch").then((m) => m.openGlobalSearch(ctx)) },
    // 视图
    { id: "view.mdRead", title: "Markdown 纯阅读模式", category: "视图", keywords: "markdown read preview", enabled: isMd, run: () => ctx.applyViewMode("md-read", false) },
    { id: "view.mdSplit", title: "双栏编辑与预览", category: "视图", keywords: "markdown split preview", enabled: isMd, run: () => ctx.applyViewMode("md-split", true) },
    { id: "view.edit", title: "纯文本编辑模式", category: "视图", keywords: "edit mode", enabled: isText, run: () => ctx.applyViewMode("edit", true) },
    { id: "view.toggleSplit", title: "切换双栏预览", category: "视图", keywords: "toggle preview", enabled: isText, run: () => ctx.toggleSplitView() },
    { id: "view.toc", title: "切换 Markdown 大纲目录", category: "视图", keywords: "toc outline", enabled: isMd, run: () => ctx.toggleToc() },
    { id: "view.reading", title: "阅读模式（沉浸）", category: "视图", shortcut: "Ctrl+Shift+R", keywords: "reading mode focus zen immersive", enabled: () => ctx.isReadingModeAvailable(), run: () => ctx.toggleReadingMode() },
    { id: "view.wrap", title: "切换自动换行", category: "视图", keywords: "word wrap", run: () => { ctx.wordWrapEnabled = !ctx.wordWrapEnabled; persistSetting("wordWrap", ctx.wordWrapEnabled); ctx.syncWordWrapUI(); } },
    { id: "view.pin", title: "切换窗口置顶", category: "视图", keywords: "pin always on top", run: () => ctx.toggleWindowPin() },
    { id: "view.zoomIn", title: "放大字号", category: "视图", shortcut: "Ctrl+=", keywords: "zoom in font", run: () => { ctx.editorFontSize += 1; ctx.applyFontSettings(); } },
    { id: "view.zoomOut", title: "缩小字号", category: "视图", shortcut: "Ctrl+-", keywords: "zoom out font", run: () => { ctx.editorFontSize -= 1; ctx.applyFontSettings(); } },
    { id: "view.zoomReset", title: "重置字号 (14px)", category: "视图", shortcut: "Ctrl+0", keywords: "zoom reset font", run: () => { ctx.editorFontSize = 14; ctx.applyFontSettings(); } },
    { id: "view.theme", title: "切换明暗主题", category: "视图", keywords: "theme dark light", run: () => clickById("btn-theme") },
    // 标签页
    { id: "tabs.next", title: "切换到下一个标签", category: "标签页", shortcut: "Ctrl+Tab", keywords: "next tab", enabled: () => ctx.tabs.length > 1, run: () => switchTabByOffset(ctx, 1) },
    { id: "tabs.prev", title: "切换到上一个标签", category: "标签页", shortcut: "Ctrl+Shift+Tab", keywords: "previous tab", enabled: () => ctx.tabs.length > 1, run: () => switchTabByOffset(ctx, -1) },
    { id: "tabs.reopenClosed", title: "重开已关闭标签", category: "标签页", shortcut: "Ctrl+Shift+T", keywords: "reopen closed tab restore", enabled: () => ctx.closedTabs.length > 0, run: () => ctx.reopenClosedTab() },
    { id: "tabs.closeRight", title: "关闭右侧标签", category: "标签页", keywords: "close tabs to right", enabled: () => ctx.tabs.findIndex((t) => t.id === ctx.activeTabId) < ctx.tabs.length - 1, run: () => { if (ctx.activeTabId !== null) ctx.closeTabsToRight(ctx.activeTabId); } },
    { id: "tabs.closeAll", title: "关闭全部标签", category: "标签页", keywords: "close all tabs", enabled: () => ctx.tabs.length > 1, run: () => ctx.closeAllTabs() },
    // 设置
    { id: "settings.open", title: "设置与更新...", category: "设置", keywords: "settings preferences", run: () => clickById("btn-settings") },
    ...([
      ["general", "通用"],
      ["editor", "编辑器"],
      ["system", "系统"],
      ["sftp", "SFTP"],
      ["update", "更新"],
    ] as const).map(([tab, label]) => ({
      id: `settings.${tab}`,
      title: `打开设置：${label}`,
      category: "设置",
      keywords: `settings ${tab}`,
      run: () => {
        clickById("btn-settings");
        document.querySelector<HTMLButtonElement>(`.settings-nav-btn[data-settings-tab="${tab}"]`)?.click();
      },
    })),
  ];
  return commands;
}

function switchTabByOffset(ctx: AppContext, offset: 1 | -1): void {
  if (ctx.tabs.length < 2) return;
  const idx = ctx.tabs.findIndex((t) => t.id === ctx.activeTabId);
  const next = ctx.tabs[(idx + offset + ctx.tabs.length) % ctx.tabs.length];
  ctx.switchTab(next.id);
}

/* ---------------- 快速打开数据源 ---------------- */

export interface QuickOpenItem {
  id: string;
  title: string;
  detail: string;
  badge: string;
  run: () => void | Promise<void>;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function parentDir(path: string): string | null {
  const idx = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return idx > 0 ? path.slice(0, idx) : null;
}

export function buildQuickOpenItems(ctx: AppContext): QuickOpenItem[] {
  const items: QuickOpenItem[] = [];
  const openPaths = new Set<string>();
  for (const tab of ctx.tabs) {
    if (tab.path) openPaths.add(tab.path.toLowerCase());
    items.push({
      id: `tab:${tab.id}`,
      title: tab.title,
      detail: tab.path ?? (tab.kind === "sftp" ? "SFTP 管理器" : "未命名"),
      badge: tab.id === ctx.activeTabId ? "当前标签" : "已打开",
      run: () => ctx.switchTab(tab.id),
    });
  }
  for (const path of ctx.getRecentFiles()) {
    if (openPaths.has(path.toLowerCase())) continue;
    items.push({
      id: `recent:${path}`,
      title: baseName(path),
      detail: path,
      badge: "最近",
      run: () => ctx.openFileByPath(path),
    });
  }
  return items;
}

/**
 * 当前文件目录下的同级文件（复用 SFTP 本地列目录 IPC，低成本枚举一层）。
 * 失败/无本地路径时静默返回空，不影响标签页与最近文件。
 */
export async function loadSiblingFiles(ctx: AppContext): Promise<QuickOpenItem[]> {
  const tab = ctx.getActiveTab();
  if (!tab?.path || tab.remote) return [];
  const dir = parentDir(tab.path);
  if (!dir) return [];
  try {
    const { sftpApi } = await import("../ipc/sftp");
    const listing = await sftpApi.localListDir(dir, false);
    const known = new Set<string>();
    for (const t of ctx.tabs) if (t.path) known.add(t.path.toLowerCase());
    for (const p of ctx.getRecentFiles()) known.add(p.toLowerCase());
    return listing.entries
      .filter((e) => !e.is_dir && !known.has(e.path.toLowerCase()))
      .slice(0, 500)
      .map((e) => ({
        id: `sibling:${e.path}`,
        title: e.name,
        detail: e.path,
        badge: "同目录",
        run: () => ctx.openFileByPath(e.path),
      }));
  } catch {
    return [];
  }
}

/* ---------------- 浮层 UI ---------------- */

type PaletteMode = "commands" | "files";

interface PaletteRow {
  id: string;
  title: string;
  detail: string;
  badge: string;
  search: string;
  enabled: boolean;
  run: () => void | Promise<void>;
}

let overlay: HTMLDivElement | null = null;
let inputEl: HTMLInputElement | null = null;
let listEl: HTMLDivElement | null = null;
let mode: PaletteMode = "commands";
let rows: PaletteRow[] = [];
let filtered: PaletteRow[] = [];
let activeIdx = 0;
let returnFocus: HTMLElement | null = null;
let currentCtx: AppContext | null = null;

function ensureOverlay(): void {
  if (overlay) return;
  overlay = document.createElement("div");
  overlay.className = "palette-backdrop hidden";
  overlay.innerHTML = `
    <div class="palette-card" role="dialog" aria-modal="true" aria-label="命令面板">
      <input class="palette-input" type="text" role="combobox" aria-expanded="true"
        aria-controls="palette-list" aria-autocomplete="list" autocomplete="off" spellcheck="false" />
      <div class="palette-list" id="palette-list" role="listbox"></div>
      <div class="palette-footer"><span>↑↓ 选择</span><span>Enter 执行</span><span>Esc 关闭</span></div>
    </div>`;
  document.body.appendChild(overlay);
  inputEl = overlay.querySelector<HTMLInputElement>(".palette-input")!;
  listEl = overlay.querySelector<HTMLDivElement>(".palette-list")!;

  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closePalette();
  });
  inputEl.addEventListener("input", () => {
    activeIdx = 0;
    renderRows();
  });
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveActive(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveActive(-1);
    } else if (e.key === "PageDown") {
      e.preventDefault();
      moveActive(10);
    } else if (e.key === "PageUp") {
      e.preventDefault();
      moveActive(-10);
    } else if (e.key === "Enter") {
      e.preventDefault();
      void runActive();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closePalette();
    } else if (e.key === "Tab") {
      e.preventDefault(); // 焦点陷阱：焦点始终留在输入框
    }
  });
}

function moveActive(delta: number): void {
  if (filtered.length === 0) return;
  activeIdx = Math.min(Math.max(activeIdx + delta, 0), filtered.length - 1);
  syncActive();
}

function syncActive(): void {
  if (!listEl || !inputEl) return;
  const children = Array.from(listEl.children) as HTMLElement[];
  children.forEach((el, i) => {
    el.classList.toggle("active", i === activeIdx);
    el.setAttribute("aria-selected", i === activeIdx ? "true" : "false");
  });
  const active = children[activeIdx];
  if (active) {
    inputEl.setAttribute("aria-activedescendant", active.id);
    active.scrollIntoView?.({ block: "nearest" });
  } else {
    inputEl.removeAttribute("aria-activedescendant");
  }
}

function renderRows(): void {
  if (!listEl || !inputEl) return;
  const query = inputEl.value;
  filtered = fuzzyFilter(query, rows, (r) => r.search);
  if (activeIdx >= filtered.length) activeIdx = Math.max(filtered.length - 1, 0);
  listEl.innerHTML = "";
  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "palette-empty";
    empty.textContent = mode === "commands" ? "没有匹配的命令" : "没有匹配的文件";
    listEl.appendChild(empty);
    inputEl.removeAttribute("aria-activedescendant");
    return;
  }
  filtered.forEach((row, i) => {
    const el = document.createElement("div");
    el.className = "palette-row" + (row.enabled ? "" : " disabled");
    el.id = `palette-row-${i}`;
    el.setAttribute("role", "option");
    el.setAttribute("aria-selected", i === activeIdx ? "true" : "false");
    if (!row.enabled) el.setAttribute("aria-disabled", "true");

    const title = document.createElement("span");
    title.className = "palette-row-title";
    title.textContent = row.title;
    const detail = document.createElement("span");
    detail.className = "palette-row-detail";
    detail.textContent = row.detail;
    const badge = document.createElement("span");
    badge.className = "palette-row-badge";
    badge.textContent = row.badge;
    el.append(title, detail, badge);

    el.addEventListener("mouseenter", () => {
      activeIdx = i;
      syncActive();
    });
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      if (!row.enabled) return;
      activeIdx = i;
      void runActive();
    });
    listEl!.appendChild(el);
  });
  syncActive();
}

async function runActive(): Promise<void> {
  const row = filtered[activeIdx];
  if (!row || !row.enabled) return;
  closePalette(false);
  await row.run();
}

export function isPaletteOpen(): boolean {
  return !!overlay && !overlay.classList.contains("hidden");
}

export function closePalette(restoreFocus = true): void {
  if (!overlay) return;
  overlay.classList.add("hidden");
  if (restoreFocus && returnFocus && document.contains(returnFocus)) {
    returnFocus.focus();
  } else if (restoreFocus) {
    currentCtx?.editorView?.focus();
  }
  returnFocus = null;
}

export function openPalette(ctx: AppContext, nextMode: PaletteMode): void {
  ensureOverlay();
  currentCtx = ctx;
  mode = nextMode;
  returnFocus = document.activeElement as HTMLElement | null;
  ctx.closeMenubar();
  ctx.closeNewTabTypeMenu();

  if (mode === "commands") {
    rows = buildCommands(ctx).map((cmd) => ({
      id: cmd.id,
      title: cmd.title,
      detail: cmd.category,
      search: `${cmd.title} ${cmd.category} ${cmd.keywords ?? ""}`,
      badge: cmd.shortcut ?? "",
      enabled: cmd.enabled ? cmd.enabled() : true,
      run: cmd.run,
    }));
    inputEl!.placeholder = "输入命令名称…";
    overlay!.querySelector(".palette-card")!.setAttribute("aria-label", "命令面板");
  } else {
    rows = buildQuickOpenItems(ctx).map((item) => ({ ...item, search: `${item.title} ${item.detail}`, enabled: true }));
    inputEl!.placeholder = "按文件名搜索已打开标签、最近文件与同目录文件…";
    overlay!.querySelector(".palette-card")!.setAttribute("aria-label", "快速打开");
    // 同级文件异步补入，不阻塞面板打开
    void loadSiblingFiles(ctx).then((siblings) => {
      if (mode !== "files" || !isPaletteOpen() || siblings.length === 0) return;
      rows = [...rows, ...siblings.map((item) => ({ ...item, search: `${item.title} ${item.detail}`, enabled: true }))];
      renderRows();
    });
  }

  activeIdx = 0;
  inputEl!.value = "";
  overlay!.classList.remove("hidden");
  renderRows();
  inputEl!.focus();
}
