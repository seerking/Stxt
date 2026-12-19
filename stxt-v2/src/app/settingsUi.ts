// 设置中心 UI：设置持久化、字体、设置弹窗绑定与更新器懒加载。
import { HIGHLIGHT_COLORS } from "../highlighter";
import type { HighlightColor } from "../highlighter";
import { schedulePortableStoreSync } from "../persistence";
import { DEFAULT_EDITOR_FONT, clampFontSize, clampLineHeight, normalizeThemeStyle, persistSetting, persistSettings } from "../settings";
import { sftpApi } from "../sftpClient";
import { clampSftpConcurrency } from "../sftpTypes";
import { formatError, showToast } from "../toast";
import type { AppContext } from "./context";
import { queryCustomFontsDom, querySettingsDom } from "./dom";
import { RECENT_STORAGE_KEY } from "./state";
import {
  deleteCustomFont,
  importCustomFont,
  listCustomFonts,
  resolveCustomFontUrl,
} from "../ipc/files";
import {
  exportDiagnostics,
  getAppVersion,
  installWindowsIntegration,
  uninstallWindowsIntegration,
} from "../ipc/system";
import type { CustomFontInfo } from "./types";
import { isTauriRuntime } from "./utils";
import { open } from "@tauri-apps/plugin-dialog";

export function registerSettingsUi(ctx: AppContext): void {
  function saveAllSettings() {
    persistSettings({
      isDark: ctx.isDark,
      themeStyle: ctx.themeStyle,
      wordWrap: ctx.wordWrapEnabled,
      showToc: ctx.showToc,
      fontSize: ctx.editorFontSize,
      fontFamily: ctx.editorFontFamily,
      lineHeight: ctx.editorLineHeight,
      restoreSession: ctx.restoreSessionEnabled,
      mdDefaultReader: ctx.mdDefaultReader,
      autoSave: ctx.autoSaveEnabled,
      autoSaveDelayMs: ctx.autoSaveDelayMs,
      defaultEncoding: ctx.defaultNewEncoding,
      defaultImageBg: ctx.defaultImageBg,
      updateRouteMode: ctx.updateRouteMode,
      highlightColor: ctx.activeHighlightColor,
      sftpDoubleClickAction: ctx.sftpDoubleClickAction,
      sftpMaxConcurrency: ctx.sftpMaxConcurrency,
      sftpShowHidden: ctx.sftpShowHidden,
      readingFontSize: ctx.readingFontSize,
      readingWidth: ctx.readingWidth,
      readingFullscreen: ctx.readingFullscreen,
    });
    schedulePortableStoreSync();
  }

  function customFontCssValue(name: string): string {
    const safe = name.replace(/"/g, "");
    return `"${safe}", "Microsoft YaHei UI", monospace`;
  }

  async function ensureCustomFontLoaded(fontFamilyCss: string) {
    const hit = ctx.customFonts.find((f) => ctx.customFontCssValue(f.name) === fontFamilyCss);
    if (!hit || ctx.loadedCustomFontNames.has(hit.name)) return;
    try {
      const fontUrl = await resolveCustomFontUrl(hit.file_name);
      const face = new FontFace(hit.name, `url("${fontUrl}")`);
      const loaded = await face.load();
      document.fonts.add(loaded);
      ctx.loadedCustomFontNames.add(hit.name);
    } catch (e) {
      console.error("加载自定义字体失败:", hit.file_name, e);
      showToast(`加载自定义字体失败：${formatError(e)}`, "error");
    }
  }

  function applyFontSettings() {
    ctx.editorFontSize = clampFontSize(ctx.editorFontSize);
    ctx.editorLineHeight = clampLineHeight(ctx.editorLineHeight);
    void ctx.ensureCustomFontLoaded(ctx.editorFontFamily);
    document.documentElement.style.setProperty("--editor-size", `${ctx.editorFontSize}px`);
    document.documentElement.style.setProperty("--editor-font", ctx.editorFontFamily);
    document.documentElement.style.setProperty("--editor-line-height", String(ctx.editorLineHeight));
    ctx.fontSizeLabel.textContent = `${ctx.editorFontSize}px`;
    const setFontEl = document.getElementById("set-font-family") as HTMLSelectElement | null;
    if (setFontEl) setFontEl.value = ctx.editorFontFamily;
    ctx.saveAllSettings();
  }

  function syncSettingsPanelValues() {
    ctx.setThemeStyle.value = ctx.themeStyle;
    ctx.setDarkMode.checked = ctx.isDark;
    ctx.setRestoreSession.checked = ctx.restoreSessionEnabled;
    ctx.setMdReader.checked = ctx.mdDefaultReader;
    ctx.setShowToc.checked = ctx.showToc;
    ctx.setReadingFontSize.value = String(ctx.readingFontSize);
    ctx.setReadingFontSizeVal.textContent = `${ctx.readingFontSize}px`;
    ctx.setReadingWidth.value = String(ctx.readingWidth);
    ctx.setReadingWidthVal.textContent = `${ctx.readingWidth}px`;
    ctx.setReadingFullscreen.checked = ctx.readingFullscreen;
    ctx.setFontFamily.value = ctx.editorFontFamily;
    ctx.setFontSize.value = String(ctx.editorFontSize);
    ctx.setFontSizeVal.textContent = `${ctx.editorFontSize}px`;
    ctx.setLineHeight.value = String(ctx.editorLineHeight);
    ctx.setLineHeightVal.textContent = ctx.editorLineHeight.toFixed(2);
    ctx.setWordWrap.checked = ctx.wordWrapEnabled;
    ctx.setAutosave.checked = ctx.autoSaveEnabled;
    ctx.setAutosaveDelay.value = String(ctx.autoSaveDelayMs);
    ctx.setDefaultEncoding.value = ctx.defaultNewEncoding;
    ctx.setImageBg.value = ctx.defaultImageBg;
    ctx.setUpdateRoute.value = ctx.updateRouteMode;
    ctx.setSftpDblClick.value = ctx.sftpDoubleClickAction;
    ctx.setSftpConcurrency.value = String(ctx.sftpMaxConcurrency);
    ctx.setSftpShowHidden.checked = ctx.sftpShowHidden;
    for (const sw of ctx.setHlSwatches) {
      sw.classList.toggle("active", sw.dataset.setHl === ctx.activeHighlightColor);
    }
  }

  function syncCustomFontOptions() {
    const selects = [ctx.setFontFamily];
    for (const sel of selects) {
      sel.querySelector('optgroup[data-custom-fonts="1"]')?.remove();
      if (ctx.customFonts.length > 0) {
        const group = document.createElement("optgroup");
        group.label = "已导入字体";
        group.dataset.customFonts = "1";
        for (const f of ctx.customFonts) {
          const opt = document.createElement("option");
          opt.value = ctx.customFontCssValue(f.name);
          opt.textContent = f.name;
          group.appendChild(opt);
        }
        sel.appendChild(group);
      }
      sel.value = ctx.editorFontFamily;
    }
  }

  function renderCustomFontsList() {
    ctx.customFontsListEl.innerHTML = "";
    if (ctx.customFonts.length === 0) {
      ctx.customFontsListEl.classList.add("hidden");
      return;
    }
    ctx.customFontsListEl.classList.remove("hidden");
    for (const f of ctx.customFonts) {
      const row = document.createElement("div");
      row.className = "custom-font-item";

      const meta = document.createElement("div");
      meta.className = "custom-font-meta";
      const nameEl = document.createElement("span");
      nameEl.className = "custom-font-name";
      nameEl.textContent = f.name;
      nameEl.title = f.file_name;
      const extEl = document.createElement("span");
      extEl.className = "custom-font-ext";
      extEl.textContent = f.ext;
      meta.append(nameEl, extEl);

      const actions = document.createElement("div");
      actions.className = "custom-font-actions";

      const useBtn = document.createElement("button");
      useBtn.className = "tool-btn primary";
      useBtn.type = "button";
      const cssVal = ctx.customFontCssValue(f.name);
      useBtn.textContent = ctx.editorFontFamily === cssVal ? "使用中" : "使用";
      useBtn.onclick = () => {
        ctx.editorFontFamily = cssVal;
        ctx.applyFontSettings();
        ctx.renderCustomFontsList();
      };

      const delBtn = document.createElement("button");
      delBtn.className = "tool-btn";
      delBtn.type = "button";
      delBtn.textContent = "删除";
      delBtn.onclick = async () => {
        try {
          await deleteCustomFont(f.file_name);
          ctx.loadedCustomFontNames.delete(f.name);
          if (ctx.editorFontFamily === cssVal) {
            ctx.editorFontFamily = DEFAULT_EDITOR_FONT;
            ctx.applyFontSettings();
          }
          await ctx.refreshCustomFonts();
          ctx.fontImportStatus.textContent = `已删除字体：${f.name}`;
          ctx.fontImportStatus.classList.remove("hidden");
        } catch (e) {
          ctx.fontImportStatus.textContent = `删除失败: ${formatError(e)}`;
          ctx.fontImportStatus.classList.remove("hidden");
        }
      };

      actions.append(useBtn, delBtn);
      row.append(meta, actions);
      ctx.customFontsListEl.appendChild(row);
    }
  }

  async function refreshCustomFonts() {
    try {
      ctx.customFonts = await listCustomFonts();
    } catch {
      ctx.customFonts = [];
    }
    ctx.syncCustomFontOptions();
    ctx.renderCustomFontsList();
    await ctx.ensureCustomFontLoaded(ctx.editorFontFamily);
  }

  ctx.saveAllSettings = saveAllSettings;
  ctx.customFontCssValue = customFontCssValue;
  ctx.ensureCustomFontLoaded = ensureCustomFontLoaded;
  ctx.applyFontSettings = applyFontSettings;
  ctx.syncSettingsPanelValues = syncSettingsPanelValues;
  ctx.syncCustomFontOptions = syncCustomFontOptions;
  ctx.renderCustomFontsList = renderCustomFontsList;
  ctx.refreshCustomFonts = refreshCustomFonts;
}

export function initFontControls(ctx: AppContext): void {
  document.getElementById("btn-font-dec")!.onclick = () => {
    ctx.editorFontSize -= 1;
    ctx.applyFontSettings();
  };
  document.getElementById("btn-font-inc")!.onclick = () => {
    ctx.editorFontSize += 1;
    ctx.applyFontSettings();
  };
  ctx.applyFontSettings();
}

export function initSettingsUi(ctx: AppContext): void {
  Object.assign(ctx, querySettingsDom());
  for (const btn of ctx.settingsNavBtns) {
    btn.onclick = () => {
      const target = btn.dataset.settingsTab;
      for (const b of ctx.settingsNavBtns) {
        b.classList.toggle("active", b === btn);
      }
      for (const p of ctx.settingsPanels) {
        p.classList.toggle("hidden", p.dataset.settingsPanel !== target);
      }
      if (target === "sftp") {
        void ctx.ensureSftpController().then((c) => c.refreshSettingsSection()).catch(() => {});
      }
    };
  }
  ctx.setSftpDblClick.onchange = () => {
    ctx.sftpDoubleClickAction = ctx.setSftpDblClick.value === "transfer" ? "transfer" : "open";
    ctx.saveAllSettings();
  };
  ctx.setSftpConcurrency.onchange = () => {
    ctx.sftpMaxConcurrency = clampSftpConcurrency(Number(ctx.setSftpConcurrency.value));
    ctx.saveAllSettings();
    if (isTauriRuntime()) {
      void sftpApi.setMaxConcurrency(ctx.sftpMaxConcurrency).catch(() => {});
    }
  };
  ctx.setSftpShowHidden.onchange = () => {
    ctx.sftpShowHidden = ctx.setSftpShowHidden.checked;
    ctx.saveAllSettings();
  };

  ctx.setThemeStyle.onchange = () => {
    ctx.themeStyle = normalizeThemeStyle(ctx.setThemeStyle.value);
    persistSetting("themeStyle", ctx.themeStyle);
    document.documentElement.setAttribute("data-style", ctx.themeStyle);
  };
  ctx.setDarkMode.onchange = () => {
    if (ctx.setDarkMode.checked !== ctx.isDark) {
      document.getElementById("btn-theme")!.click();
    }
  };
  ctx.setRestoreSession.onchange = () => {
    ctx.restoreSessionEnabled = ctx.setRestoreSession.checked;
    persistSetting("restoreSession", ctx.restoreSessionEnabled);
  };
  ctx.setMdReader.onchange = () => {
    ctx.mdDefaultReader = ctx.setMdReader.checked;
    persistSetting("mdDefaultReader", ctx.mdDefaultReader);
  };
  ctx.setShowToc.onchange = () => {
    ctx.showToc = ctx.setShowToc.checked;
    persistSetting("showToc", ctx.showToc);
    ctx.syncTocVisibility();
  };
  ctx.setReadingFontSize.oninput = () => {
    ctx.readingFontSize = Number(ctx.setReadingFontSize.value);
    ctx.setReadingFontSizeVal.textContent = `${ctx.readingFontSize}px`;
    persistSetting("readingFontSize", ctx.readingFontSize);
    ctx.applyReadingSettings();
  };
  ctx.setReadingWidth.oninput = () => {
    ctx.readingWidth = Number(ctx.setReadingWidth.value);
    ctx.setReadingWidthVal.textContent = `${ctx.readingWidth}px`;
    persistSetting("readingWidth", ctx.readingWidth);
    ctx.applyReadingSettings();
  };
  ctx.setReadingFullscreen.onchange = () => {
    ctx.readingFullscreen = ctx.setReadingFullscreen.checked;
    persistSetting("readingFullscreen", ctx.readingFullscreen);
  };
  ctx.setFontFamily.onchange = () => {
    ctx.editorFontFamily = ctx.setFontFamily.value;
    ctx.applyFontSettings();
  };
  Object.assign(ctx, queryCustomFontsDom());
  document.getElementById("btn-import-font")!.onclick = async () => {
    try {
      const selected = await open({
        multiple: true,
        filters: [{ name: "字体文件", extensions: ["ttf", "otf", "woff2", "woff"] }],
      });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      let lastImported: CustomFontInfo | null = null;
      for (const p of paths) {
        lastImported = await importCustomFont(p);
      }
      await ctx.refreshCustomFonts();
      if (lastImported) {
        ctx.editorFontFamily = ctx.customFontCssValue(lastImported.name);
        ctx.applyFontSettings();
        ctx.renderCustomFontsList();
        ctx.fontImportStatus.textContent = `已导入并应用字体：${lastImported.name}`;
        ctx.fontImportStatus.classList.remove("hidden");
      }
    } catch (e) {
      ctx.fontImportStatus.textContent = `导入字体失败: ${formatError(e)}`;
      ctx.fontImportStatus.classList.remove("hidden");
    }
  };
  ctx.setFontSize.oninput = () => {
    ctx.editorFontSize = Number(ctx.setFontSize.value);
    ctx.setFontSizeVal.textContent = `${ctx.editorFontSize}px`;
    ctx.applyFontSettings();
  };
  ctx.setLineHeight.oninput = () => {
    ctx.editorLineHeight = Number(ctx.setLineHeight.value);
    ctx.setLineHeightVal.textContent = ctx.editorLineHeight.toFixed(2);
    ctx.applyFontSettings();
  };
  ctx.setWordWrap.onchange = () => {
    ctx.wordWrapEnabled = ctx.setWordWrap.checked;
    ctx.saveAllSettings();
    ctx.syncWordWrapUI();
  };
  ctx.setAutosave.onchange = () => {
    ctx.autoSaveEnabled = ctx.setAutosave.checked;
    ctx.saveAllSettings();
    ctx.syncAutoSaveUI();
  };
  ctx.setAutosaveDelay.onchange = () => {
    ctx.autoSaveDelayMs = Number(ctx.setAutosaveDelay.value) || 800;
    ctx.saveAllSettings();
  };
  ctx.setDefaultEncoding.onchange = () => {
    ctx.defaultNewEncoding = ctx.setDefaultEncoding.value;
    ctx.saveAllSettings();
  };
  ctx.setImageBg.onchange = () => {
    ctx.defaultImageBg = ctx.setImageBg.value as "checker" | "dark" | "light";
    ctx.saveAllSettings();
    const tab = ctx.getActiveTab();
    if (tab?.kind === "image" && tab.imageData) {
      tab.imageData.bgMode = ctx.defaultImageBg;
      ctx.imageViewer.render();
    }
  };
  ctx.setUpdateRoute.onchange = () => {
    ctx.updateRouteMode = ctx.setUpdateRoute.value;
    ctx.saveAllSettings();
  };
  for (const sw of ctx.setHlSwatches) {
    sw.onclick = () => {
      const color = sw.dataset.setHl as HighlightColor | undefined;
      if (color && color in HIGHLIGHT_COLORS) {
        ctx.applyHighlightColorUI(color);
        ctx.syncSettingsPanelValues();
      }
    };
  }

  document.getElementById("btn-clear-recent")!.onclick = () => {
    localStorage.removeItem(RECENT_STORAGE_KEY);
    ctx.renderRecentMenu();
    ctx.sysActionStatus.textContent = "已清空最近打开历史记录";
  };
  document.getElementById("btn-export-diagnostics")!.onclick = async () => {
    try {
      const text = await exportDiagnostics();
      await navigator.clipboard.writeText(text);
      ctx.sysActionStatus.textContent = "诊断信息已复制到剪贴板";
    } catch (e) {
      ctx.sysActionStatus.textContent = `复制诊断失败: ${formatError(e)}`;
    }
  };
  document.getElementById("btn-clear-hl-cache")!.onclick = () => {
    localStorage.removeItem("stxt_highlights_v1");
    ctx.sysActionStatus.textContent = "已清理本地荧光高亮缓存（不影响原文件）";
  };

  // 更新器 UI 不阻塞首屏：空闲时再动态加载并初始化
  const loadUpdaterUi = () => {
    void import("../updaterUi")
      .then(({ initUpdaterUi }) =>
        initUpdaterUi({
          getRouteMode: () => ctx.updateRouteMode,
          hasDirtyTextTabs: ctx.hasDirtyTextTabs,
        })
      )
      .catch(() => {});
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(loadUpdaterUi, { timeout: 3000 });
  } else {
    window.setTimeout(loadUpdaterUi, 1500);
  }

  document.getElementById("btn-settings")!.onclick = async () => {
    ctx.syncSettingsPanelValues();
    ctx.sysActionStatus.textContent = "";
    ctx.settingsModal.classList.remove("hidden");
    void ctx.ensureSftpController().then((c) => c.refreshSettingsSection()).catch(() => {});
    try {
      const ver = await getAppVersion();
      ctx.appVersionEl.textContent = `v${ver}`;
    } catch {
      // ignore
    }
  };

  document.getElementById("btn-settings-close")!.onclick = () => {
    ctx.settingsModal.classList.add("hidden");
  };

  ctx.settingsModal.onclick = (e) => {
    if (e.target === ctx.settingsModal) ctx.settingsModal.classList.add("hidden");
  };

  document.getElementById("btn-win-assoc")!.onclick = async () => {
    try {
      const msg = await installWindowsIntegration();
      ctx.sysActionStatus.textContent = msg;
    } catch (e) {
      ctx.sysActionStatus.textContent = `注册失败: ${formatError(e)}`;
    }
  };

  document.getElementById("btn-win-unassoc")!.onclick = async () => {
    try {
      const msg = await uninstallWindowsIntegration();
      ctx.sysActionStatus.textContent = msg;
    } catch (e) {
      ctx.sysActionStatus.textContent = `移除失败: ${formatError(e)}`;
    }
  };
}
