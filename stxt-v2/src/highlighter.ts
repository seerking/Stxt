import { EditorState, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView } from "@codemirror/view";

export type HighlightColor = "cyan" | "yellow" | "green" | "pink" | "orange";

export interface HighlightRange {
  from: number;
  to: number;
  color: HighlightColor;
}

export const HIGHLIGHT_COLORS: Record<
  HighlightColor,
  { label: string; swatch: string; className: string }
> = {
  cyan: { label: "青色", swatch: "#7ef9ff", className: "cm-hl-cyan" },
  yellow: { label: "黄色", swatch: "#fff066", className: "cm-hl-yellow" },
  green: { label: "绿色", swatch: "#a6f77b", className: "cm-hl-green" },
  pink: { label: "粉色", swatch: "#ffb3d9", className: "cm-hl-pink" },
  orange: { label: "橙色", swatch: "#ffcc80", className: "cm-hl-orange" },
};

export const addHighlightEffect = StateEffect.define<HighlightRange>();
export const removeHighlightEffect = StateEffect.define<{ from: number; to: number }>();
export const clearAllHighlightsEffect = StateEffect.define<void>();
export const setHighlightsEffect = StateEffect.define<HighlightRange[]>();

function colorFromClass(cls: string | undefined): HighlightColor {
  switch (cls) {
    case "cm-hl-yellow":
      return "yellow";
    case "cm-hl-green":
      return "green";
    case "cm-hl-pink":
      return "pink";
    case "cm-hl-orange":
      return "orange";
    default:
      return "cyan";
  }
}

function collectRanges(deco: DecorationSet): HighlightRange[] {
  const ranges: HighlightRange[] = [];
  const iter = deco.iter();
  while (iter.value) {
    const spec = iter.value.spec as { class?: string };
    if (iter.from < iter.to) {
      ranges.push({
        from: iter.from,
        to: iter.to,
        color: colorFromClass(spec.class),
      });
    }
    iter.next();
  }
  return ranges;
}

function buildDecorationSet(ranges: HighlightRange[], docLength: number): DecorationSet {
  const valid = ranges
    .map((r) => ({
      from: Math.max(0, Math.min(docLength, r.from)),
      to: Math.max(0, Math.min(docLength, r.to)),
      color: r.color,
    }))
    .filter((r) => r.from < r.to)
    .sort((a, b) => a.from - b.from || a.to - b.to);

  // Merge adjacent/overlapping ranges of the same color
  const merged: HighlightRange[] = [];
  for (const r of valid) {
    const prev = merged[merged.length - 1];
    if (prev && prev.color === r.color && r.from <= prev.to) {
      prev.to = Math.max(prev.to, r.to);
    } else {
      merged.push({ ...r });
    }
  }

  const builder = new RangeSetBuilder<Decoration>();
  for (const r of merged) {
    builder.add(
      r.from,
      r.to,
      Decoration.mark({ class: HIGHLIGHT_COLORS[r.color].className })
    );
  }
  return builder.finish();
}

/**
 * Remove [cutFrom, cutTo] from existing ranges, splitting any range that spans across it.
 */
function subtractRange(
  ranges: HighlightRange[],
  cutFrom: number,
  cutTo: number
): HighlightRange[] {
  const result: HighlightRange[] = [];
  for (const r of ranges) {
    if (r.to <= cutFrom || r.from >= cutTo) {
      result.push(r);
    } else {
      if (r.from < cutFrom) {
        result.push({ from: r.from, to: cutFrom, color: r.color });
      }
      if (r.to > cutTo) {
        result.push({ from: cutTo, to: r.to, color: r.color });
      }
    }
  }
  return result;
}

export const highlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    let deco = decorations.map(tr.changes);
    let mutated = false;
    let ranges: HighlightRange[] | null = null;

    const ensureRanges = () => {
      if (ranges === null) {
        ranges = collectRanges(deco);
      }
      return ranges;
    };

    for (const effect of tr.effects) {
      if (effect.is(clearAllHighlightsEffect)) {
        ranges = [];
        mutated = true;
      } else if (effect.is(setHighlightsEffect)) {
        ranges = effect.value.slice();
        mutated = true;
      } else if (effect.is(addHighlightEffect)) {
        const { from, to, color } = effect.value;
        if (from < to) {
          const current = subtractRange(ensureRanges(), from, to);
          current.push({ from, to, color });
          ranges = current;
          mutated = true;
        }
      } else if (effect.is(removeHighlightEffect)) {
        const { from, to } = effect.value;
        if (from < to) {
          ranges = subtractRange(ensureRanges(), from, to);
          mutated = true;
        }
      }
    }

    if (mutated && ranges !== null) {
      deco = buildDecorationSet(ranges, tr.state.doc.length);
    }
    return deco;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function highlightSelectionOrLine(view: EditorView, color: HighlightColor): boolean {
  const { state } = view;
  const effects: StateEffect<HighlightRange>[] = [];
  let hasSelection = false;

  for (const range of state.selection.ranges) {
    if (!range.empty) {
      hasSelection = true;
      effects.push(addHighlightEffect.of({ from: range.from, to: range.to, color }));
    }
  }

  if (!hasSelection) {
    const line = state.doc.lineAt(state.selection.main.head);
    if (line.from < line.to) {
      effects.push(addHighlightEffect.of({ from: line.from, to: line.to, color }));
    }
  }

  if (effects.length === 0) return false;
  view.dispatch({ effects });
  return true;
}

export function unhighlightSelectionOrAtCursor(view: EditorView): boolean {
  const { state } = view;
  const effects: StateEffect<{ from: number; to: number }>[] = [];
  let hasSelection = false;

  for (const range of state.selection.ranges) {
    if (!range.empty) {
      hasSelection = true;
      effects.push(removeHighlightEffect.of({ from: range.from, to: range.to }));
    }
  }

  if (!hasSelection) {
    const pos = state.selection.main.head;
    const deco = state.field(highlightField, false);
    if (deco) {
      const ranges = collectRanges(deco);
      const hit = ranges.find((r) => pos >= r.from && pos <= r.to);
      if (hit) {
        effects.push(removeHighlightEffect.of({ from: hit.from, to: hit.to }));
      }
    }
  }

  if (effects.length === 0) return false;
  view.dispatch({ effects });
  return true;
}

export function clearAllHighlights(view: EditorView): void {
  view.dispatch({ effects: clearAllHighlightsEffect.of(undefined) });
}

export function exportHighlights(state: EditorState): HighlightRange[] {
  const deco = state.field(highlightField, false);
  if (!deco) return [];
  return collectRanges(deco);
}

const STORAGE_KEY = "stxt_highlights_v1";

type HighlightStore = Record<string, { len: number; ranges: HighlightRange[] }>;

function readStore(): HighlightStore {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as HighlightStore;
  } catch {
    return {};
  }
}

export function hasHighlights(state: EditorState): boolean {
  const deco = state.field(highlightField, false);
  if (!deco) return false;
  return deco.iter().value !== null;
}

export function saveHighlightsForPath(path: string | null, state: EditorState): void {
  if (!path) return;
  try {
    const store = readStore();
    const ranges = exportHighlights(state);
    if (ranges.length === 0) {
      if (!(path in store)) return;
      delete store[path];
    } else {
      store[path] = { len: state.doc.length, ranges };
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota errors
  }
}

export function migrateHighlightsPath(
  oldPath: string | null,
  newPath: string,
  state: EditorState
): void {
  if (!newPath || oldPath === newPath) return;
  try {
    const store = readStore();
    const ranges = exportHighlights(state);
    if (oldPath && oldPath in store) {
      delete store[oldPath];
    }
    if (ranges.length > 0) {
      store[newPath] = { len: state.doc.length, ranges };
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota errors
  }
}

export function loadSavedHighlights(path: string | null, docLength: number): HighlightRange[] {
  if (!path) return [];
  const store = readStore();
  const entry = store[path];
  if (!entry || !Array.isArray(entry.ranges)) return [];
  // 若文件长度已变化（如外部编辑导致），避免将错位偏移强行套用到新文本
  if (typeof entry.len === "number" && entry.len !== docLength) {
    return [];
  }
  return entry.ranges.filter(
    (r) =>
      typeof r.from === "number" &&
      typeof r.to === "number" &&
      r.from >= 0 &&
      r.to <= docLength &&
      r.from < r.to &&
      r.color in HIGHLIGHT_COLORS
  );
}
