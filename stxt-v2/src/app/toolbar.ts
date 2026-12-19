// 工具栏：荧光高亮笔与主题切换。
import { HIGHLIGHT_COLORS, clearAllHighlights, highlightSelectionOrLine, saveHighlightsForPath, unhighlightSelectionOrAtCursor } from "../highlighter";
import type { HighlightColor } from "../highlighter";
import { persistSetting } from "../settings";
import type { AppContext } from "./context";
import { queryHighlightDom, queryThemeIconDom } from "./dom";
import { editorThemeExtension } from "./editorTheme";

export function registerToolbar(ctx: AppContext): void {
  function applyHighlightColorUI(color: HighlightColor, opts?: { persist?: boolean }) {
    ctx.activeHighlightColor = color;
    if (opts?.persist !== false) ctx.saveAllSettings();
    ctx.hlColorBar.setAttribute("fill", HIGHLIGHT_COLORS[color].swatch);
    for (const sw of ctx.hlSwatches) {
      sw.classList.toggle("active", sw.dataset.hlColor === color);
    }
  }

  function persistActiveTabHighlights() {
    const tab = ctx.getActiveTab();
    if (tab) {
      tab.state = ctx.editorView.state;
      saveHighlightsForPath(tab.path, ctx.editorView.state);
    }
  }

  function syncThemeIcon() {
    ctx.iconThemeSun.classList.toggle("hidden", ctx.isDark);
    ctx.iconThemeMoon.classList.toggle("hidden", !ctx.isDark);
  }

  ctx.applyHighlightColorUI = applyHighlightColorUI;
  ctx.persistActiveTabHighlights = persistActiveTabHighlights;
  ctx.syncThemeIcon = syncThemeIcon;
}

export function initHighlightToolbar(ctx: AppContext): void {
  Object.assign(ctx, queryHighlightDom());
  ctx.applyHighlightColorUI(ctx.activeHighlightColor, { persist: false });
  document.getElementById("btn-highlight")!.onclick = () => {
    ctx.ensureEditableModeForAction();
    highlightSelectionOrLine(ctx.editorView, ctx.activeHighlightColor);
    ctx.persistActiveTabHighlights();
    ctx.editorView.focus();
  };

  document.getElementById("btn-unhighlight")!.onclick = () => {
    ctx.ensureEditableModeForAction();
    unhighlightSelectionOrAtCursor(ctx.editorView);
    ctx.persistActiveTabHighlights();
    ctx.editorView.focus();
  };

  ctx.hlPaletteBtn.onclick = (e) => {
    e.stopPropagation();
    ctx.closeMenubar();
    ctx.hlPaletteMenu.classList.toggle("hidden");
  };

  ctx.hlPaletteMenu.onclick = (e) => {
    e.stopPropagation();
  };

  for (const sw of ctx.hlSwatches) {
    sw.onclick = () => {
      const color = sw.dataset.hlColor as HighlightColor | undefined;
      if (color && color in HIGHLIGHT_COLORS) {
        ctx.applyHighlightColorUI(color);
        // 若当前有选中文本，选色后立即应用高亮，体验更顺手
        if (!ctx.editorView.state.selection.main.empty) {
          highlightSelectionOrLine(ctx.editorView, color);
          ctx.persistActiveTabHighlights();
        }
        ctx.hlPaletteMenu.classList.add("hidden");
        ctx.editorView.focus();
      }
    };
  }

  document.getElementById("btn-clear-all-highlights")!.onclick = () => {
    clearAllHighlights(ctx.editorView);
    ctx.persistActiveTabHighlights();
    ctx.hlPaletteMenu.classList.add("hidden");
    ctx.editorView.focus();
  };
}

export function initThemeToggle(ctx: AppContext): void {
  Object.assign(ctx, queryThemeIconDom());
  ctx.syncThemeIcon();

  document.getElementById("btn-theme")!.onclick = () => {
    ctx.isDark = !ctx.isDark;
    persistSetting("isDark", ctx.isDark);
    document.documentElement.setAttribute("data-theme", ctx.isDark ? "dark" : "light");
    ctx.syncThemeIcon();
    ctx.editorView.dispatch({
      effects: ctx.themeCompartment.reconfigure(editorThemeExtension(ctx.isDark)),
    });
  };
}
