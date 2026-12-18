// SFTP 双栏列表虚拟滚动的纯逻辑：固定行高窗口化计算、滚动定位与键盘选择模型。
// 与 DOM 解耦以便单测；panes.ts 负责把窗口结果渲染为 spacer + translateY 窗口。
// 行高必须与 style.css 中 .sftp-row 的 height 保持一致。

export const SFTP_ROW_HEIGHT = 27;
export const SFTP_OVERSCAN = 8;

export interface VirtualWindow {
  /** 窗口内第一行在全部行中的索引（含 overscan）。 */
  start: number;
  /** 窗口内最后一行之后一位（不含）。 */
  end: number;
  /** 窗口容器 translateY 偏移（px）。 */
  offsetY: number;
  /** 撑高容器的总高度（px），决定滚动条长度。 */
  totalHeight: number;
}

export interface WindowInput {
  scrollTop: number;
  viewportHeight: number;
  total: number;
  rowHeight?: number;
  overscan?: number;
}

/**
 * 计算当前滚动位置下需要渲染的行窗口。
 * viewportHeight 为 0（面板隐藏/未布局）时按一屏保守值渲染，避免空白。
 */
export function computeWindow(input: WindowInput): VirtualWindow {
  const rowHeight = input.rowHeight ?? SFTP_ROW_HEIGHT;
  const overscan = input.overscan ?? SFTP_OVERSCAN;
  const total = Math.max(0, Math.floor(input.total));
  const totalHeight = total * rowHeight;
  if (total === 0) return { start: 0, end: 0, offsetY: 0, totalHeight: 0 };
  const viewport = input.viewportHeight > 0 ? input.viewportHeight : rowHeight * 30;
  const maxScroll = Math.max(0, totalHeight - viewport);
  const scrollTop = Math.min(Math.max(0, input.scrollTop), maxScroll);
  const firstVisible = Math.floor(scrollTop / rowHeight);
  const lastVisible = Math.ceil((scrollTop + viewport) / rowHeight);
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(total, lastVisible + overscan);
  return { start, end, offsetY: start * rowHeight, totalHeight };
}

export interface ScrollToInput {
  index: number;
  scrollTop: number;
  viewportHeight: number;
  total: number;
  rowHeight?: number;
}

/**
 * 返回使 index 行完整可见所需的 scrollTop；已可见则原样返回（最小滚动）。
 * index 越界时钳制到首尾行。
 */
export function scrollTopForIndex(input: ScrollToInput): number {
  const rowHeight = input.rowHeight ?? SFTP_ROW_HEIGHT;
  const total = Math.max(0, Math.floor(input.total));
  if (total === 0) return 0;
  const index = Math.min(Math.max(0, Math.floor(input.index)), total - 1);
  const viewport = input.viewportHeight > 0 ? input.viewportHeight : rowHeight * 30;
  const rowTop = index * rowHeight;
  const rowBottom = rowTop + rowHeight;
  let next = input.scrollTop;
  if (rowTop < next) {
    next = rowTop;
  } else if (rowBottom > next + viewport) {
    next = rowBottom - viewport;
  }
  const maxScroll = Math.max(0, total * rowHeight - viewport);
  return Math.min(Math.max(0, next), maxScroll);
}

/** 一页可容纳的整行数（PageUp/PageDown 步长，至少 1）。 */
export function pageSize(viewportHeight: number, rowHeight = SFTP_ROW_HEIGHT): number {
  if (viewportHeight <= 0) return 30;
  return Math.max(1, Math.floor(viewportHeight / rowHeight));
}

/** 键盘移动后的焦点索引：钳制在 [0, total-1]，空列表返回 -1。 */
export function moveIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return -1;
  const base = current < 0 ? (delta >= 0 ? -1 : total) : current;
  return Math.min(Math.max(0, base + delta), total - 1);
}

export interface KeyboardSelectionResult {
  focusIndex: number;
  selected: Set<string>;
  anchorIndex: number;
}

/**
 * 键盘导航的选择模型（纯函数，不改入参集合）：
 * - 普通移动：单选焦点行，锚点跟随焦点；
 * - Shift+移动：以锚点为起点扩展/收缩区间选择，锚点不动；
 *   无锚点时以移动前焦点（或目标行）为锚点。
 */
export function keyboardSelection(
  orderedPaths: string[],
  currentFocus: number,
  anchorIndex: number,
  targetIndex: number,
  extend: boolean
): KeyboardSelectionResult {
  const total = orderedPaths.length;
  if (total === 0 || targetIndex < 0) {
    return { focusIndex: -1, selected: new Set(), anchorIndex: -1 };
  }
  const focus = Math.min(Math.max(0, targetIndex), total - 1);
  if (!extend) {
    return { focusIndex: focus, selected: new Set([orderedPaths[focus]]), anchorIndex: focus };
  }
  const anchor =
    anchorIndex >= 0 && anchorIndex < total
      ? anchorIndex
      : currentFocus >= 0 && currentFocus < total
        ? currentFocus
        : focus;
  const [lo, hi] = anchor <= focus ? [anchor, focus] : [focus, anchor];
  const selected = new Set<string>();
  for (let i = lo; i <= hi; i++) selected.add(orderedPaths[i]);
  return { focusIndex: focus, selected, anchorIndex: anchor };
}
