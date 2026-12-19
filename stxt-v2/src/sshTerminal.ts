import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { sshApi, SshOpenParams } from "./ipc/ssh";
import { formatError } from "./toast";

export interface SshTerminalInstance {
  dispose: () => void;
  fit: () => void;
  focus: () => void;
}

export async function mountSshTerminal(
  container: HTMLElement,
  params: SshOpenParams,
  onStatusChange?: (status: "connecting" | "connected" | "closed", detail?: string) => void,
): Promise<SshTerminalInstance> {
  container.innerHTML = "";
  const term = new Terminal({
    cursorBlink: true,
    fontSize: 13,
    fontFamily: "Consolas, 'Cascadia Mono', 'JetBrains Mono', monospace",
    theme: {
      background: "#111318",
      foreground: "#e4e7ef",
      cursor: "#6ea8fe",
    },
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.open(container);
  fitAddon.fit();

  let sessionId: string | null = null;
  let disposed = false;

  const unlistenData = await sshApi.onData((ev) => {
    if (!disposed && sessionId && ev.session_id === sessionId) {
      term.write(ev.data);
    }
  });

  const unlistenClosed = await sshApi.onClosed((ev) => {
    if (!disposed && sessionId && ev.session_id === sessionId) {
      term.writeln(`\r\n\x1b[33m[连接已断开: ${ev.reason}]\x1b[0m`);
      onStatusChange?.("closed", ev.reason);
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

  onStatusChange?.("connecting");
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
      onStatusChange?.("connected");
      term.focus();
    }
  } catch (e) {
    const msg = formatError(e);
    term.writeln(`\r\n\x1b[31m[连接失败: ${msg}]\x1b[0m`);
    onStatusChange?.("closed", msg);
  }

  return {
    fit: onResize,
    focus: () => term.focus(),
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
