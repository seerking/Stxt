// 文件夹全局搜索面板（Ctrl+Shift+F）：经 shortcuts.ts 动态 import 懒加载。
// 搜索/替换走 Rust search.rs（忽略规则、编码检测、上限与取消在后端）；
// 全部替换需二次确认，打开中且有未保存修改的文件跳过，替换后
// 已打开的干净标签自动重载。
import { ask, open } from "@tauri-apps/plugin-dialog";
import { cancelSearch, replaceInFolder, searchInFolder } from "../ipc/files";
import type { SearchFileResult, SearchMatch, SearchResult } from "../ipc/types";
import { formatError, showToast } from "../toast";
import type { AppContext } from "./context";
import { normalizePathKey } from "./utils";

/* ---------------- 纯函数（可测） ---------------- */

export function parentDirOf(path: string | null | undefined): string | null {
  if (!path) return null;
  const idx = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return idx > 0 ? path.slice(0, idx) : null;
}

export interface FlatMatch {
  file: SearchFileResult;
  match: SearchMatch;
}

export function flattenMatches(result: SearchResult | null): FlatMatch[] {
  if (!result) return [];
  const out: FlatMatch[] = [];
  for (const file of result.files) {
    for (const match of file.matches) out.push({ file, match });
  }
  return out;
}

/** 预览高亮分段：返回 [命中前, 命中, 命中后]（按字符偏移）。 */
export function previewSegments(match: SearchMatch): [string, string, string] {
  const chars = Array.from(match.preview);
  const start = Math.min(match.preview_match_start, chars.length);
  const end = Math.min(Math.max(match.preview_match_end, start), chars.length);
  return [
    chars.slice(0, start).join(""),
    chars.slice(start, end).join(""),
    chars.slice(end).join(""),
  ];
}

export function summarizeResult(result: SearchResult): string {
  const parts = [
    `${result.total_files} 个文件 · ${result.total_matches} 处匹配`,
    `扫描 ${result.scanned_files} 个文件`,
  ];
  if (result.skipped_files > 0) parts.push(`跳过 ${result.skipped_files}`);
  parts.push(`${result.elapsed_ms} ms`);
  if (result.truncated) parts.push("结果已截断，请缩小范围或细化查询");
  if (result.cancelled) parts.push("已取消");
  return parts.join(" · ");
}

/* ---------------- 面板 UI ---------------- */

let overlay: HTMLDivElement | null = null;
let queryInput: HTMLInputElement;
let replaceInput: HTMLInputElement;
let rootLabel: HTMLSpanElement;
let statusEl: HTMLDivElement;
let listEl: HTMLDivElement;
let replaceBtn: HTMLButtonElement;
let toggleCase: HTMLButtonElement;
let toggleWord: HTMLButtonElement;
let toggleRegex: HTMLButtonElement;

let ctxRef: AppContext | null = null;
let rootDir: string | null = null;
let caseSensitive = false;
let wholeWord = false;
let isRegex = false;
let lastResult: SearchResult | null = null;
let flat: FlatMatch[] = [];
let activeIdx = -1;
let selectionMoved = false;
let requestSeq = 0;
let searching = false;
let currentRequestId = 0;
let returnFocus: HTMLElement | null = null;

function ensureOverlay(): void {
  if (overlay) return;
  overlay = document.createElement("div");
  overlay.className = "gsearch-backdrop hidden";
  overlay.innerHTML = `
    <div class="gsearch-card" role="dialog" aria-modal="true" aria-label="文件夹全局搜索">
      <div class="gsearch-head">
        <input class="gsearch-query" type="text" placeholder="在文件夹中搜索…（Enter 搜索）"
          aria-label="搜索内容" autocomplete="off" spellcheck="false" />
        <button type="button" class="gsearch-toggle" data-toggle="case" aria-pressed="false" title="区分大小写">Aa</button>
        <button type="button" class="gsearch-toggle" data-toggle="word" aria-pressed="false" title="全词匹配">\\b</button>
        <button type="button" class="gsearch-toggle" data-toggle="regex" aria-pressed="false" title="正则表达式">.*</button>
        <button type="button" class="gsearch-close" aria-label="关闭全局搜索" title="关闭 (Esc)">✕</button>
      </div>
      <div class="gsearch-replace-row">
        <input class="gsearch-replace" type="text" placeholder="替换为…（正则模式支持 $1 捕获组）"
          aria-label="替换内容" autocomplete="off" spellcheck="false" />
        <button type="button" class="gsearch-replace-btn" disabled>全部替换</button>
      </div>
      <div class="gsearch-root-row">
        <span class="gsearch-root-label">范围：</span>
        <span class="gsearch-root" title=""></span>
        <button type="button" class="gsearch-root-pick">选择文件夹…</button>
        <button type="button" class="gsearch-root-current">当前文件目录</button>
      </div>
      <div class="gsearch-status" role="status" aria-live="polite"></div>
      <div class="gsearch-list" role="listbox" aria-label="搜索结果"></div>
      <div class="gsearch-footer"><span>Enter 搜索</span><span>↑↓ 选择结果</span><span>Enter 打开定位</span><span>Esc 关闭</span></div>
    </div>`;
  document.body.appendChild(overlay);
  queryInput = overlay.querySelector(".gsearch-query")!;
  replaceInput = overlay.querySelector(".gsearch-replace")!;
  rootLabel = overlay.querySelector(".gsearch-root")!;
  statusEl = overlay.querySelector(".gsearch-status")!;
  listEl = overlay.querySelector(".gsearch-list")!;
  replaceBtn = overlay.querySelector(".gsearch-replace-btn")!;
  toggleCase = overlay.querySelector('[data-toggle="case"]')!;
  toggleWord = overlay.querySelector('[data-toggle="word"]')!;
  toggleRegex = overlay.querySelector('[data-toggle="regex"]')!;

  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeGlobalSearch();
  });
  overlay.querySelector(".gsearch-close")!.addEventListener("click", () => closeGlobalSearch());
  overlay.querySelector(".gsearch-root-pick")!.addEventListener("click", () => void pickRoot());
  overlay.querySelector(".gsearch-root-current")!.addEventListener("click", () => {
    const dir = currentFileDir();
    if (dir) {
      rootDir = dir;
      syncRootLabel();
      void runSearch();
    } else {
      showToast("当前文件没有本地目录，请选择文件夹", "warn");
    }
  });
  const bindToggle = (btn: HTMLButtonElement, get: () => boolean, set: (v: boolean) => void) => {
    btn.addEventListener("click", () => {
      set(!get());
      btn.classList.toggle("active", get());
      btn.setAttribute("aria-pressed", get() ? "true" : "false");
      if (queryInput.value.trim()) void runSearch();
      queryInput.focus();
    });
  };
  bindToggle(toggleCase, () => caseSensitive, (v) => (caseSensitive = v));
  bindToggle(toggleWord, () => wholeWord, (v) => (wholeWord = v));
  bindToggle(toggleRegex, () => isRegex, (v) => (isRegex = v));
  replaceBtn.addEventListener("click", () => void runReplaceAll());

  queryInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (selectionMoved && activeIdx >= 0 && flat[activeIdx]) {
        void openMatch(flat[activeIdx]);
      } else {
        void runSearch();
      }
    } else if (e.key === "ArrowDown") {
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
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeGlobalSearch();
    }
  });
  replaceInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeGlobalSearch();
    }
  });
}

function currentFileDir(): string | null {
  const tab = ctxRef?.getActiveTab();
  if (tab?.path && !tab.remote) return parentDirOf(tab.path);
  const recent = ctxRef?.getRecentFiles() ?? [];
  return recent.length > 0 ? parentDirOf(recent[0]) : null;
}

function syncRootLabel(): void {
  rootLabel.textContent = rootDir ?? "（未选择）";
  rootLabel.title = rootDir ?? "";
}

async function pickRoot(): Promise<void> {
  try {
    const selected = await open({ directory: true, multiple: false, title: "选择搜索文件夹" });
    if (typeof selected === "string" && selected) {
      rootDir = selected;
      syncRootLabel();
      if (queryInput.value.trim()) void runSearch();
    }
  } catch (err) {
    showToast(`选择文件夹失败：${formatError(err)}`, "error");
  }
  queryInput.focus();
}

function setStatus(text: string): void {
  statusEl.textContent = text;
}

async function runSearch(): Promise<void> {
  const query = queryInput.value;
  if (!query) {
    setStatus("输入搜索内容后按 Enter");
    return;
  }
  if (!rootDir) {
    setStatus("请先选择搜索文件夹");
    return;
  }
  const requestId = Date.now() * 1000 + (requestSeq++ % 1000);
  currentRequestId = requestId;
  searching = true;
  selectionMoved = false;
  activeIdx = -1;
  setStatus("搜索中…");
  replaceBtn.disabled = true;
  try {
    const result = await searchInFolder({
      root: rootDir,
      query,
      is_regex: isRegex,
      case_sensitive: caseSensitive,
      whole_word: wholeWord,
      max_results: 1000,
      request_id: requestId,
    });
    lastResult = result;
    flat = flattenMatches(result);
    activeIdx = flat.length > 0 ? 0 : -1;
    renderResults();
    setStatus(summarizeResult(result));
    replaceBtn.disabled = result.total_matches === 0;
  } catch (err) {
    lastResult = null;
    flat = [];
    renderResults();
    setStatus(`搜索失败：${formatError(err)}`);
  } finally {
    searching = false;
  }
}

function renderResults(): void {
  listEl.innerHTML = "";
  if (!lastResult || lastResult.files.length === 0) {
    const empty = document.createElement("div");
    empty.className = "gsearch-empty";
    empty.textContent = lastResult ? "没有找到匹配" : "结果将显示在这里";
    listEl.appendChild(empty);
    return;
  }
  let flatIdx = 0;
  for (const file of lastResult.files) {
    const head = document.createElement("div");
    head.className = "gsearch-file-head";
    const name = document.createElement("span");
    name.className = "gsearch-file-name";
    name.textContent = file.relative_path;
    name.title = file.path;
    const count = document.createElement("span");
    count.className = "gsearch-file-count";
    count.textContent = `${file.matches.length} 处`;
    head.append(name, count);
    listEl.appendChild(head);

    for (const match of file.matches) {
      const idx = flatIdx++;
      const row = document.createElement("div");
      row.className = "gsearch-row" + (idx === activeIdx ? " active" : "");
      row.id = `gsearch-row-${idx}`;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", idx === activeIdx ? "true" : "false");
      const loc = document.createElement("span");
      loc.className = "gsearch-loc";
      loc.textContent = `${match.line}:${match.column}`;
      const preview = document.createElement("span");
      preview.className = "gsearch-preview";
      const [before, hit, after] = previewSegments(match);
      preview.append(document.createTextNode(before));
      const mark = document.createElement("mark");
      mark.textContent = hit;
      preview.append(mark, document.createTextNode(after));
      row.append(loc, preview);
      row.addEventListener("mouseenter", () => {
        activeIdx = idx;
        selectionMoved = true;
        syncActive();
      });
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        activeIdx = idx;
        void openMatch(flat[idx]);
      });
      listEl.appendChild(row);
    }
  }
}

function syncActive(): void {
  const rows = listEl.querySelectorAll<HTMLElement>(".gsearch-row");
  rows.forEach((el, i) => {
    el.classList.toggle("active", i === activeIdx);
    el.setAttribute("aria-selected", i === activeIdx ? "true" : "false");
  });
  rows[activeIdx]?.scrollIntoView?.({ block: "nearest" });
}

function moveActive(delta: number): void {
  if (flat.length === 0) return;
  activeIdx = Math.min(Math.max(activeIdx + delta, 0), flat.length - 1);
  selectionMoved = true;
  syncActive();
}

async function openMatch(item: FlatMatch): Promise<void> {
  if (!ctxRef) return;
  const ctx = ctxRef;
  closeGlobalSearch(false);
  try {
    await ctx.openFileByPath(item.file.path);
    const tab = ctx.tabs.find(
      (t) => !t.remote && t.path !== null && normalizePathKey(t.path) === normalizePathKey(item.file.path)
    );
    if (!tab || tab.kind !== "text") return;
    if (ctx.activeTabId !== tab.id) ctx.switchTab(tab.id);
    ctx.ensureEditableModeForAction();
    const doc = ctx.editorView.state.doc;
    const lineNo = Math.min(Math.max(item.match.line, 1), doc.lines);
    const line = doc.line(lineNo);
    const anchor = Math.min(line.from + item.match.column - 1, line.to);
    const head = Math.min(line.from + item.match.end_column - 1, line.to);
    ctx.editorView.dispatch({
      selection: { anchor, head: Math.max(head, anchor) },
      scrollIntoView: true,
    });
    ctx.editorView.focus();
  } catch (err) {
    showToast(`打开文件失败：${formatError(err)}`, "error");
  }
}

async function runReplaceAll(): Promise<void> {
  if (!ctxRef || !rootDir || !lastResult || lastResult.total_matches === 0) return;
  const ctx = ctxRef;
  const query = queryInput.value;
  const replacement = replaceInput.value;
  const dirtyPaths = ctx.tabs
    .filter((t) => t.kind === "text" && t.path && !t.remote && t.dirty)
    .map((t) => t.path as string);
  const ok = await ask(
    `将在「${rootDir}」中把 ${lastResult.total_matches} 处匹配（${lastResult.total_files} 个文件）` +
      `全部替换为「${replacement}」。` +
      (dirtyPaths.length > 0
        ? `\n打开中且有未保存修改的 ${dirtyPaths.length} 个文件将被跳过。`
        : "") +
      `\n此操作直接写盘且不可撤销，是否继续？`,
    { title: "全部替换", kind: "warning", okLabel: "全部替换", cancelLabel: "取消" }
  );
  if (!ok) return;
  replaceBtn.disabled = true;
  setStatus("替换中…");
  try {
    const result = await replaceInFolder({
      root: rootDir,
      query,
      replacement,
      is_regex: isRegex,
      case_sensitive: caseSensitive,
      whole_word: wholeWord,
      exclude_paths: dirtyPaths,
      request_id: Date.now() * 1000 + (requestSeq++ % 1000),
    });
    // 已打开的干净标签若被替换，自动重载磁盘版本
    const changed = new Set(result.changed_files.map(normalizePathKey));
    for (const tab of ctx.tabs) {
      if (
        tab.kind === "text" &&
        tab.path &&
        !tab.remote &&
        !tab.dirty &&
        changed.has(normalizePathKey(tab.path))
      ) {
        await ctx.reloadTabFromDisk(tab.id, true);
      }
    }
    showToast(
      `已替换 ${result.replacements} 处，改动 ${result.files_changed} 个文件` +
        (result.skipped_excluded > 0 ? `，跳过 ${result.skipped_excluded} 个未保存文件` : ""),
      result.errors.length > 0 ? "warn" : "success",
      4000
    );
    if (result.errors.length > 0) {
      setStatus(`部分文件跳过：${result.errors[0]}`);
    }
    await runSearch();
  } catch (err) {
    showToast(`替换失败：${formatError(err)}`, "error");
    replaceBtn.disabled = false;
  }
}

export function isGlobalSearchOpen(): boolean {
  return !!overlay && !overlay.classList.contains("hidden");
}

export function closeGlobalSearch(restoreFocus = true): void {
  if (!overlay) return;
  overlay.classList.add("hidden");
  if (searching) {
    // 失效当前请求，后端遍历尽快停止
    void cancelSearch(currentRequestId).catch(() => {});
    searching = false;
  }
  if (restoreFocus && returnFocus && document.contains(returnFocus)) {
    returnFocus.focus();
  } else if (restoreFocus) {
    ctxRef?.editorView?.focus();
  }
  returnFocus = null;
}

export function openGlobalSearch(ctx: AppContext): void {
  ensureOverlay();
  ctxRef = ctx;
  returnFocus = document.activeElement as HTMLElement | null;
  ctx.closeMenubar();
  ctx.closeNewTabTypeMenu();
  if (!rootDir) rootDir = currentFileDir();
  syncRootLabel();
  // 预填编辑器选中文本（单行、短文本）
  const sel = ctx.editorView.state.selection.main;
  if (!sel.empty) {
    const text = ctx.editorView.state.sliceDoc(sel.from, sel.to);
    if (text.length <= 100 && !text.includes("\n")) {
      queryInput.value = text;
    }
  }
  overlay!.classList.remove("hidden");
  queryInput.focus();
  queryInput.select();
  if (queryInput.value.trim() && rootDir) void runSearch();
}
