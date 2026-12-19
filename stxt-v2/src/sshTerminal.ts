import { Terminal, ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { sshApi, SshOpenParams } from "./ipc/ssh";
import { openExternalUrl } from "./ipc/system";
import { formatError } from "./toast";

export type SshThemeId = "tokyo-night" | "one-dark" | "dracula" | "solarized-light";
/** 终端主题偏好：auto = 跟随主界面明暗，具体 id = 手动固定。 */
export type SshThemePreference = "auto" | SshThemeId;

/** auto 时按主界面明暗解析：浅色 Solarized Light，深色 Tokyo Night。 */
export function resolveSshTheme(pref: SshThemePreference, uiDark: boolean): SshThemeId {
  if (pref !== "auto") return pref;
  return uiDark ? "tokyo-night" : "solarized-light";
}

export const SSH_THEMES: Record<SshThemeId, { label: string; theme: ITheme }> = {
  "tokyo-night": {
    label: "Tokyo Night",
    theme: {
      background: "#0f1117",
      foreground: "#c0caf5",
      cursor: "#7aa2f7",
      selectionBackground: "rgba(122,162,247,0.32)",
      black: "#15161e",
      red: "#f7768e",
      green: "#9ece6a",
      yellow: "#e0af68",
      blue: "#7aa2f7",
      magenta: "#bb9af7",
      cyan: "#7dcfff",
      white: "#a9b1d6",
    },
  },
  "one-dark": {
    label: "One Dark",
    theme: {
      background: "#1e2127",
      foreground: "#abb2bf",
      cursor: "#528bff",
      selectionBackground: "rgba(82,139,255,0.28)",
      black: "#282c34",
      red: "#e06c75",
      green: "#98c379",
      yellow: "#e5c07b",
      blue: "#61afef",
      magenta: "#c678dd",
      cyan: "#56b6c2",
      white: "#dcdfe4",
    },
  },
  dracula: {
    label: "Dracula",
    theme: {
      background: "#1e1f29",
      foreground: "#f8f8f2",
      cursor: "#ff79c6",
      selectionBackground: "rgba(189,147,249,0.32)",
      black: "#21222c",
      red: "#ff5555",
      green: "#50fa7b",
      yellow: "#f1fa8c",
      blue: "#bd93f9",
      magenta: "#ff79c6",
      cyan: "#8be9fd",
      white: "#f8f8f2",
    },
  },
  "solarized-light": {
    label: "Solarized Light",
    theme: {
      background: "#fdf6e3",
      foreground: "#586e75",
      cursor: "#268bd2",
      cursorAccent: "#fdf6e3",
      selectionBackground: "rgba(38,139,210,0.28)",
      selectionInactiveBackground: "rgba(38,139,210,0.16)",
      black: "#073642",
      red: "#dc322f",
      green: "#859900",
      yellow: "#b58900",
      blue: "#268bd2",
      magenta: "#d33682",
      cyan: "#2aa198",
      white: "#93a1a1",
      brightBlack: "#586e75",
      brightRed: "#cb4b16",
      brightGreen: "#859900",
      brightYellow: "#b58900",
      brightBlue: "#268bd2",
      brightMagenta: "#d33682",
      brightCyan: "#2aa198",
      brightWhite: "#fdf6e3",
    },
  },
};

export interface SshTerminalOptions {
  themeId?: SshThemeId;
  fontSize?: number;
  onStatusChange?: (status: "connecting" | "connected" | "closed", detail?: string) => void;
  onOpenSearch?: () => void;
  onReconnect?: () => void;
}

export interface SshTerminalInstance {
  dispose: () => void;
  fit: () => void;
  focus: () => void;
  clear: () => void;
  copySelection: () => Promise<void>;
  pasteClipboard: () => Promise<void>;
  selectAll: () => void;
  findNext: (query: string) => boolean;
  findPrevious: (query: string) => boolean;
  clearSearch: () => void;
  setTheme: (themeId: SshThemeId) => void;
  setFontSize: (fontSize: number) => void;
  getBackground: () => string;
  getSessionId: () => string | null;
  sendText: (text: string) => void;
}

export async function mountSshTerminal(
  container: HTMLElement,
  params: SshOpenParams,
  options: SshTerminalOptions = {},
): Promise<SshTerminalInstance> {
  container.innerHTML = "";
  const themeEntry = SSH_THEMES[options.themeId ?? "tokyo-night"] ?? SSH_THEMES["tokyo-night"];
  const fontSize = Math.min(22, Math.max(11, options.fontSize ?? 13));

  const term = new Terminal({
    cursorBlink: true,
    fontSize,
    fontFamily: "Consolas, 'Cascadia Mono', 'JetBrains Mono', monospace",
    theme: themeEntry.theme,
  });
  const fitAddon = new FitAddon();
  const searchAddon = new SearchAddon();
  const webLinksAddon = new WebLinksAddon((_event, uri) => {
    openExternalUrl(uri).catch(() => {
      window.open(uri, "_blank", "noopener,noreferrer");
    });
  });
  term.loadAddon(fitAddon);
  term.loadAddon(searchAddon);
  term.loadAddon(webLinksAddon);
  term.open(container);
  fitAddon.fit();

  let sessionId: string | null = null;
  let disposed = false;

  const copySelection = async () => {
    const sel = term.getSelection();
    if (!sel) return;
    try {
      await navigator.clipboard.writeText(sel);
    } catch {
      // ignore clipboard errors
    }
  };

  const pasteClipboard = async () => {
    if (!sessionId || disposed) return;
    try {
      const text = await navigator.clipboard.readText();
      if (text) void sshApi.write(sessionId, text);
    } catch {
      // ignore clipboard errors
    }
  };

  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== "keydown") return true;
    const mod = ev.ctrlKey || ev.metaKey;
    if (mod && ev.shiftKey && ev.key.toLowerCase() === "c") {
      void copySelection();
      return false;
    }
    if (mod && ev.shiftKey && ev.key.toLowerCase() === "v") {
      void pasteClipboard();
      return false;
    }
    if (mod && ev.shiftKey && ev.key.toLowerCase() === "f") {
      options.onOpenSearch?.();
      return false;
    }
    return true;
  });

  const unlistenData = await sshApi.onData((ev) => {
    if (!disposed && sessionId && ev.session_id === sessionId) {
      term.write(ev.data);
    }
  });

  const unlistenClosed = await sshApi.onClosed((ev) => {
    if (!disposed && sessionId && ev.session_id === sessionId) {
      term.writeln(`\r\n\x1b[33m[连接已断开: ${ev.reason}]\x1b[0m`);
      options.onStatusChange?.("closed", ev.reason);
    }
  });

  const onResize = () => {
    if (disposed) return;
    fitAddon.fit();
    if (sessionId) {
      void sshApi.resize(sessionId, term.cols, term.rows);
    }
  };
  window.addEventListener("resize", onResize);

  const dataDisposable = term.onData((data) => {
    if (sessionId && !disposed) {
      void sshApi.write(sessionId, data);
    }
  });

  options.onStatusChange?.("connecting");
  term.writeln("\x1b[90m正在连接 SSH 服务器...\x1b[0m");

  try {
    sessionId = await sshApi.open({
      ...params,
      cols: term.cols,
      rows: term.rows,
    });
    if (disposed) {
      void sshApi.close(sessionId);
    } else {
      options.onStatusChange?.("connected");
      term.focus();
    }
  } catch (e) {
    const msg = formatError(e);
    term.writeln(`\r\n\x1b[31m[连接失败: ${msg}]\x1b[0m`);
    options.onStatusChange?.("closed", msg);
  }

  return {
    fit: onResize,
    focus: () => term.focus(),
    clear: () => term.clear(),
    copySelection,
    pasteClipboard,
    selectAll: () => term.selectAll(),
    findNext: (query) => (query ? searchAddon.findNext(query) : false),
    findPrevious: (query) => (query ? searchAddon.findPrevious(query) : false),
    clearSearch: () => searchAddon.clearDecorations(),
    setTheme: (nextId) => {
      const next = SSH_THEMES[nextId] ?? SSH_THEMES["tokyo-night"];
      term.options.theme = next.theme;
      container.style.background = next.theme.background ?? "#0f1117";
    },
    setFontSize: (size) => {
      term.options.fontSize = Math.min(22, Math.max(11, size));
      onResize();
    },
    getBackground: () => term.options.theme?.background ?? "#0f1117",
    getSessionId: () => sessionId,
    sendText: (text: string) => {
      if (sessionId && !disposed && text) {
        void sshApi.write(sessionId, text);
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      window.removeEventListener("resize", onResize);
      dataDisposable.dispose();
      unlistenData();
      unlistenClosed();
      if (sessionId) {
        void sshApi.close(sessionId);
      }
      term.dispose();
    },
  };
}
