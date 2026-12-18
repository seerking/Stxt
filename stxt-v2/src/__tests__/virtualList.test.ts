import { describe, expect, it } from "vitest";
import {
  SFTP_OVERSCAN,
  SFTP_ROW_HEIGHT,
  computeWindow,
  keyboardSelection,
  moveIndex,
  pageSize,
  scrollTopForIndex,
} from "../sftp/virtualList";

describe("computeWindow", () => {
  it("renders only viewport + overscan rows for a huge list", () => {
    const win = computeWindow({ scrollTop: 0, viewportHeight: 270, total: 10000 });
    expect(win.start).toBe(0);
    // 270/27 = 10 visible rows + overscan below
    expect(win.end).toBe(10 + SFTP_OVERSCAN);
    expect(win.offsetY).toBe(0);
    expect(win.totalHeight).toBe(10000 * SFTP_ROW_HEIGHT);
  });

  it("centers the window on the scrolled position", () => {
    const win = computeWindow({ scrollTop: 27 * 5000, viewportHeight: 270, total: 10000 });
    expect(win.start).toBe(5000 - SFTP_OVERSCAN);
    expect(win.end).toBe(5010 + SFTP_OVERSCAN);
    expect(win.offsetY).toBe(win.start * SFTP_ROW_HEIGHT);
  });

  it("clamps at the end and for out-of-range scrollTop", () => {
    const total = 100;
    const win = computeWindow({ scrollTop: 999999, viewportHeight: 270, total });
    expect(win.end).toBe(total);
    expect(win.start).toBeLessThan(total);
    expect(win.start).toBeGreaterThanOrEqual(0);
  });

  it("handles empty, small and unlaid-out (viewport 0) lists", () => {
    expect(computeWindow({ scrollTop: 0, viewportHeight: 270, total: 0 })).toEqual({
      start: 0,
      end: 0,
      offsetY: 0,
      totalHeight: 0,
    });
    const small = computeWindow({ scrollTop: 0, viewportHeight: 270, total: 5 });
    expect(small).toEqual({ start: 0, end: 5, offsetY: 0, totalHeight: 5 * SFTP_ROW_HEIGHT });
    const hidden = computeWindow({ scrollTop: 0, viewportHeight: 0, total: 10000 });
    expect(hidden.start).toBe(0);
    expect(hidden.end).toBeGreaterThan(0);
    expect(hidden.end).toBeLessThan(100);
  });

  it("keeps DOM row count bounded regardless of total", () => {
    for (const total of [100, 10000, 100000]) {
      const win = computeWindow({ scrollTop: total * 13, viewportHeight: 540, total });
      expect(win.end - win.start).toBeLessThanOrEqual(20 + 2 * SFTP_OVERSCAN + 1);
    }
  });
});

describe("scrollTopForIndex / pageSize / moveIndex", () => {
  it("scrolls minimally to reveal rows above and below", () => {
    const base = { scrollTop: 2700, viewportHeight: 270, total: 1000 };
    // row 105 fully visible (2700..2970 covers rows 100..109): no scroll
    expect(scrollTopForIndex({ ...base, index: 105 })).toBe(2700);
    // row above viewport: align to its top
    expect(scrollTopForIndex({ ...base, index: 50 })).toBe(50 * SFTP_ROW_HEIGHT);
    // row below viewport: align to its bottom
    expect(scrollTopForIndex({ ...base, index: 200 })).toBe(201 * SFTP_ROW_HEIGHT - 270);
  });

  it("clamps index and scroll range at both ends", () => {
    expect(scrollTopForIndex({ index: -5, scrollTop: 500, viewportHeight: 270, total: 100 })).toBe(0);
    const max = 100 * SFTP_ROW_HEIGHT - 270;
    expect(scrollTopForIndex({ index: 9999, scrollTop: 0, viewportHeight: 270, total: 100 })).toBe(max);
    expect(scrollTopForIndex({ index: 0, scrollTop: 0, viewportHeight: 270, total: 0 })).toBe(0);
  });

  it("computes page size and clamped movement", () => {
    expect(pageSize(270)).toBe(10);
    expect(pageSize(0)).toBe(30);
    expect(pageSize(10)).toBe(1);
    expect(moveIndex(-1, 1, 100)).toBe(0);
    expect(moveIndex(-1, -1, 100)).toBe(99);
    expect(moveIndex(0, -1, 100)).toBe(0);
    expect(moveIndex(99, 10, 100)).toBe(99);
    expect(moveIndex(5, 1, 0)).toBe(-1);
  });
});

describe("keyboardSelection", () => {
  const paths = Array.from({ length: 10 }, (_, i) => `/f${i}`);

  it("plain move single-selects and moves the anchor", () => {
    const r = keyboardSelection(paths, 2, 2, 5, false);
    expect(r.focusIndex).toBe(5);
    expect(r.anchorIndex).toBe(5);
    expect([...r.selected]).toEqual(["/f5"]);
  });

  it("shift move extends and shrinks around a fixed anchor", () => {
    const ext = keyboardSelection(paths, 2, 2, 5, true);
    expect(ext.anchorIndex).toBe(2);
    expect([...ext.selected]).toEqual(["/f2", "/f3", "/f4", "/f5"]);
    const shrink = keyboardSelection(paths, 5, 2, 3, true);
    expect([...shrink.selected]).toEqual(["/f2", "/f3"]);
    const upward = keyboardSelection(paths, 5, 5, 1, true);
    expect([...upward.selected]).toEqual(["/f1", "/f2", "/f3", "/f4", "/f5"]);
  });

  it("falls back to current focus as anchor and clamps target", () => {
    const r = keyboardSelection(paths, 4, -1, 99, true);
    expect(r.focusIndex).toBe(9);
    expect(r.anchorIndex).toBe(4);
    expect(r.selected.size).toBe(6);
    expect(keyboardSelection([], -1, -1, 0, false)).toEqual({
      focusIndex: -1,
      selected: new Set(),
      anchorIndex: -1,
    });
  });
});
