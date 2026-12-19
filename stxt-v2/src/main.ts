// 入口组装：创建共享 ctx，先注册全部模块函数（仅定义、无副作用），
// 再按拆分前 main.ts 的顶层执行顺序依次执行各 init* 副作用，最后启动。
// Markdown 预览 / SFTP 面板 / 更新器仍为动态 import，不进首屏 chunk。
import { renderFileTypeMenus } from "./fileTypes";
import { loadSettings } from "./settings";
import type { AppContext } from "./app/context";
import { queryCoreDom, queryRecentDom } from "./app/dom";
import { createState } from "./app/state";
import { initImageControllers, registerControllers } from "./app/controllers";
import { initEditorView, initEmptyState, registerEditor } from "./app/editor";
import { initDropHandlers, registerFiles } from "./app/files";
import {
  initMenuActions,
  initMenubar,
  initNewTabMenuAndToolbar,
  initViewZoomActions,
  registerMenus,
} from "./app/menus";
import { initSessionListeners, registerSession } from "./app/session";
import { initFontControls, initSettingsUi, registerSettingsUi } from "./app/settingsUi";
import { initExtendedShortcuts, initKeyboardShortcuts, registerShortcuts } from "./app/shortcuts";
import { initStatusBarMenus, registerStatusBar } from "./app/statusBar";
import { registerTabs } from "./app/tabs";
import { initHighlightToolbar, initThemeToggle, registerToolbar } from "./app/toolbar";
import { registerViewMode } from "./app/viewMode";
import { initReading, registerReading } from "./app/reading";
import { initA11y } from "./app/a11y";
import {
  initConfirmDialogs,
  initRemoteConflictDialogs,
  initWindowControls,
  initWindowPin,
  registerWindow,
} from "./app/window";

// 由 FILE_TYPES 单一数据源动态渲染三处文件类型菜单
renderFileTypeMenus();

const initialSettings = loadSettings();
const ctx = createState(initialSettings) as unknown as AppContext;
document.documentElement.setAttribute("data-theme", ctx.isDark ? "dark" : "light");
document.documentElement.setAttribute("data-style", ctx.themeStyle);
Object.assign(ctx, queryCoreDom());

// 注册阶段：只把函数挂到 ctx 上，不执行任何副作用，顺序无关。
registerSettingsUi(ctx);
registerEditor(ctx);
registerTabs(ctx);
registerControllers(ctx);
registerFiles(ctx);
registerStatusBar(ctx);
registerViewMode(ctx);
registerReading(ctx);
registerWindow(ctx);
registerMenus(ctx);
registerToolbar(ctx);
registerShortcuts(ctx);
registerSession(ctx);

// 初始化阶段：与拆分前顶层语句的执行顺序保持一致。
initFontControls(ctx); // 字体按钮绑定 + applyFontSettings()
initEditorView(ctx); // 创建 editorView
initEmptyState(ctx); // 空状态引导卡片
initImageControllers(ctx); // 创建 imageLightbox / imageViewer
Object.assign(ctx, queryRecentDom());
initConfirmDialogs(ctx);
initRemoteConflictDialogs(ctx);
initNewTabMenuAndToolbar(ctx);
initHighlightToolbar(ctx); // 含 applyHighlightColorUI(activeHighlightColor)
initThemeToggle(ctx); // 含 syncThemeIcon()
initKeyboardShortcuts(ctx);
initSettingsUi(ctx); // 含更新器空闲懒加载调度
initWindowControls(ctx);
initSessionListeners(ctx);
initMenubar(ctx); // 含 syncWordWrapUI() / syncAutoSaveUI() 与跳转行弹窗绑定
initMenuActions(ctx);
initWindowPin(ctx);
initViewZoomActions(ctx);
initStatusBarMenus(ctx);
initDropHandlers(ctx);
initExtendedShortcuts(ctx);
initReading(ctx);
initA11y(); // 无障碍语义与键盘可达性（行为/视觉不变）

ctx.initStartup();
