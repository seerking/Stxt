// DOM 引用查询：按原 main.ts 顶层获取时机分组，init 阶段在对应顺序点调用并合并进 ctx。
// 脚本位于 body 末尾，元素均为静态 HTML 或 renderFileTypeMenus() 已渲染的菜单。

export function queryCoreDom() {
  return {
    tabsContainer: document.getElementById("tabs-container")!,
    tocPane: document.getElementById("toc-pane")!,
    tocList: document.getElementById("toc-list")!,
    editorPane: document.getElementById("editor-pane")!,
    previewPane: document.getElementById("preview-pane")!,
    imagePane: document.getElementById("image-pane")!,
    pdfPane: document.getElementById("pdf-pane")!,
    sftpPane: document.getElementById("sftp-pane")!,
    sshPane: document.getElementById("ssh-pane")!,
    statusPath: document.getElementById("status-path")!,
    statusMode: document.getElementById("status-mode")!,
    statusCursor: document.getElementById("status-cursor")!,
    statusFileTypeWrap: document.getElementById("status-filetype-wrap")!,
    statusFileType: document.getElementById("status-filetype")!,
    filetypeMenu: document.getElementById("filetype-menu")!,
    newTabTypeMenu: document.getElementById("new-tab-type-menu")!,
    btnNewTab: document.getElementById("btn-new-tab")!,
    btnToolbarNew: document.getElementById("btn-toolbar-new")!,
    statusEncoding: document.getElementById("status-encoding")!,
    statusEol: document.getElementById("status-eol")!,
    statusLines: document.getElementById("status-lines")!,
    btnPreview: document.getElementById("btn-preview")!,
    btnToc: document.getElementById("btn-toc")!,
    btnPin: document.getElementById("btn-pin")!,
    fontSizeLabel: document.getElementById("font-size-label")!,
  };
}

export function queryRecentDom() {
  return {
    recentSubmenu: document.getElementById("recent-submenu")!,
  };
}

export function queryConfirmDom() {
  return {
    confirmCloseModal: document.getElementById("confirm-close-modal")!,
    confirmCloseText: document.getElementById("confirm-close-text")!,
    btnConfirmSave: document.getElementById("btn-confirm-save") as HTMLButtonElement,
    btnConfirmDiscard: document.getElementById("btn-confirm-discard") as HTMLButtonElement,
  };
}

export function queryRemoteConflictDom() {
  return {
    remoteSaveConflictModal: document.getElementById("sftp-remote-save-conflict-modal")!,
    remoteSaveConflictDesc: document.getElementById("sftp-rsc-desc")!,
  };
}

export function queryHighlightDom() {
  return {
    hlColorBar: document.getElementById("hl-color-bar")!,
    hlPaletteBtn: document.getElementById("btn-highlight-palette")!,
    hlPaletteMenu: document.getElementById("hl-palette-menu")!,
    hlSwatches: Array.from(document.querySelectorAll<HTMLButtonElement>(".hl-swatch")),
  };
}

export function queryThemeIconDom() {
  return {
    iconThemeSun: document.getElementById("icon-theme-sun")!,
    iconThemeMoon: document.getElementById("icon-theme-moon")!,
  };
}

export function querySettingsDom() {
  return {
    settingsModal: document.getElementById("settings-modal")!,
    appVersionEl: document.getElementById("app-version")!,
    sysActionStatus: document.getElementById("sys-action-status")!,
    setThemeStyle: document.getElementById("set-theme-style") as HTMLSelectElement,
    setDarkMode: document.getElementById("set-dark-mode") as HTMLInputElement,
    setRestoreSession: document.getElementById("set-restore-session") as HTMLInputElement,
    setMdReader: document.getElementById("set-md-reader") as HTMLInputElement,
    setShowToc: document.getElementById("set-show-toc") as HTMLInputElement,
    setReadingFontSize: document.getElementById("set-reading-font-size") as HTMLInputElement,
    setReadingFontSizeVal: document.getElementById("set-reading-font-size-val")!,
    setReadingWidth: document.getElementById("set-reading-width") as HTMLInputElement,
    setReadingWidthVal: document.getElementById("set-reading-width-val")!,
    setReadingFullscreen: document.getElementById("set-reading-fullscreen") as HTMLInputElement,
    setFontFamily: document.getElementById("set-font-family") as HTMLSelectElement,
    setFontSize: document.getElementById("set-font-size") as HTMLInputElement,
    setFontSizeVal: document.getElementById("set-font-size-val")!,
    setLineHeight: document.getElementById("set-line-height") as HTMLInputElement,
    setLineHeightVal: document.getElementById("set-line-height-val")!,
    setWordWrap: document.getElementById("set-word-wrap") as HTMLInputElement,
    setAutosave: document.getElementById("set-autosave") as HTMLInputElement,
    setAutosaveDelay: document.getElementById("set-autosave-delay") as HTMLSelectElement,
    setDefaultEncoding: document.getElementById("set-default-encoding") as HTMLSelectElement,
    setImageBg: document.getElementById("set-image-bg") as HTMLSelectElement,
    setUpdateRoute: document.getElementById("set-update-route") as HTMLSelectElement,
    setSftpDblClick: document.getElementById("set-sftp-dblclick") as HTMLSelectElement,
    setSftpConcurrency: document.getElementById("set-sftp-concurrency") as HTMLSelectElement,
    setSftpShowHidden: document.getElementById("set-sftp-show-hidden") as HTMLInputElement,
    setHlSwatches: Array.from(document.querySelectorAll<HTMLButtonElement>(".set-hl-swatch")),
    settingsNavBtns: Array.from(document.querySelectorAll<HTMLButtonElement>(".settings-nav-btn")),
    settingsPanels: Array.from(document.querySelectorAll<HTMLElement>(".settings-panel")),
  };
}

export function queryCustomFontsDom() {
  return {
    fontImportStatus: document.getElementById("font-import-status")!,
    customFontsListEl: document.getElementById("custom-fonts-list")!,
  };
}

export function queryMenubarDom() {
  return {
    menubarItems: Array.from(document.querySelectorAll<HTMLElement>(".menubar-item")),
  };
}

export function queryMenuChecksDom() {
  return {
    checkAutoSave: document.getElementById("check-autosave")!,
    checkViewRead: document.getElementById("check-view-read")!,
    checkViewSplit: document.getElementById("check-view-split")!,
    checkViewEdit: document.getElementById("check-view-edit")!,
    checkWordWrap: document.getElementById("check-word-wrap")!,
  };
}

export function queryAutoSaveButtonDom() {
  return {
    btnAutoSave: document.getElementById("btn-auto-save")!,
  };
}

export function queryGotoDom() {
  return {
    gotoModal: document.getElementById("goto-modal")!,
    gotoLineInput: document.getElementById("goto-line-input") as HTMLInputElement,
  };
}

export function queryPinDom() {
  return {
    checkPin: document.getElementById("check-pin")!,
  };
}

export function queryEncodingMenuDom() {
  return {
    encodingMenu: document.getElementById("encoding-menu")!,
  };
}

export function queryDropOverlayDom() {
  return {
    dropOverlay: document.getElementById("drop-overlay")!,
  };
}

export function queryNewTabMenuDom(newTabTypeMenu: HTMLElement) {
  return {
    newTabTypeItems: Array.from(
      newTabTypeMenu.querySelectorAll<HTMLButtonElement>("[data-pick-filetype]")
    ),
  };
}
