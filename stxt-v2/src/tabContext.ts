// 标签页右键菜单的纯逻辑：关闭栈与菜单项可用性（可单测，不依赖 DOM/ctx）。
import type { RemoteTabSource } from "./sftpTypes";

export type TabKind = "text" | "image" | "sftp" | "pdf" | "ssh";

/** 已关闭标签的恢复记录：只存定位信息，不存内容（重开即从磁盘/远程重读）。 */
export interface ClosedTabEntry {
  kind: TabKind;
  title: string;
  /** 本地路径；远程标签为虚拟路径（仅展示），无路径新文件不入栈。 */
  path: string | null;
  remote?: RemoteTabSource;
}

export const CLOSED_TAB_STACK_MAX = 20;

interface TabLike {
  kind: TabKind;
  title: string;
  path: string | null;
  remote?: RemoteTabSource;
}

/**
 * 标签关闭时生成恢复记录。无路径的文本/图片/PDF（未保存新文件、内存拖放）
 * 内容无法恢复，不入栈；SFTP 管理器标签可重开（新建连接面板）。
 */
export function toClosedEntry(tab: TabLike): ClosedTabEntry | null {
  if (tab.kind === "sftp") return { kind: "sftp", title: tab.title, path: null };
  if (tab.remote) {
    return { kind: tab.kind, title: tab.title, path: tab.path, remote: tab.remote };
  }
  if (tab.path) return { kind: tab.kind, title: tab.title, path: tab.path };
  return null;
}

function entryKey(e: ClosedTabEntry): string {
  if (e.remote) return `remote:${e.remote.sessionId}:${e.remote.remotePath}`;
  if (e.kind === "sftp") return "sftp";
  return `local:${(e.path ?? "").replace(/\\/g, "/").toLowerCase()}`;
}

/** 入栈：同文件去重（移到栈顶），超出上限丢弃最旧。返回新数组。 */
export function pushClosedTab(
  stack: ClosedTabEntry[],
  entry: ClosedTabEntry,
  max = CLOSED_TAB_STACK_MAX
): ClosedTabEntry[] {
  const key = entryKey(entry);
  const next = stack.filter((e) => entryKey(e) !== key);
  next.push(entry);
  return next.slice(-max);
}

export interface TabMenuAvailability {
  close: boolean;
  closeOthers: boolean;
  closeRight: boolean;
  closeAll: boolean;
  reopenClosed: boolean;
  reveal: boolean;
  copyPath: boolean;
  copyName: boolean;
}

export function tabMenuAvailability(args: {
  tab: TabLike;
  index: number;
  total: number;
  hasClosed: boolean;
}): TabMenuAvailability {
  const { tab, index, total, hasClosed } = args;
  const isLocalFile = tab.kind !== "sftp" && !tab.remote && Boolean(tab.path);
  const hasPath = Boolean(tab.remote?.remotePath || tab.path);
  return {
    close: true,
    closeOthers: total > 1,
    closeRight: index >= 0 && index < total - 1,
    closeAll: total > 1,
    reopenClosed: hasClosed,
    // 资源管理器定位仅本地文件；远程标签复制远程路径代替
    reveal: isLocalFile,
    copyPath: hasPath,
    copyName: tab.kind !== "sftp",
  };
}

/** 复制路径文案：远程显示远程路径，本地显示本地路径。 */
export function tabCopyPath(tab: TabLike): string | null {
  if (tab.remote) return tab.remote.remotePath;
  return tab.path;
}

export function tabFileName(tab: TabLike): string {
  const p = tabCopyPath(tab);
  if (p) {
    const name = p.split(/[\\/]/).filter(Boolean).pop();
    if (name) return name;
  }
  return tab.title;
}
