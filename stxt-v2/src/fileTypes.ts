import { Extension } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { javascript } from "@codemirror/lang-javascript";

export type FileTypeId = "txt" | "md" | "json" | "html" | "css" | "js" | "ts";

export interface FileTypeDef {
  id: FileTypeId;
  label: string;
  ext: string;
  extensions: string[];
  filterName: string;
}

export const FILE_TYPES: readonly FileTypeDef[] = [
  {
    id: "txt",
    label: "纯文本",
    ext: "txt",
    extensions: ["txt", "log", "ini", "cfg", "conf", "csv"],
    filterName: "纯文本文件",
  },
  {
    id: "md",
    label: "Markdown",
    ext: "md",
    extensions: ["md", "markdown"],
    filterName: "Markdown 文件",
  },
  {
    id: "json",
    label: "JSON",
    ext: "json",
    extensions: ["json", "jsonl"],
    filterName: "JSON 文件",
  },
  {
    id: "html",
    label: "HTML",
    ext: "html",
    extensions: ["html", "htm"],
    filterName: "HTML 文件",
  },
  {
    id: "css",
    label: "CSS",
    ext: "css",
    extensions: ["css"],
    filterName: "CSS 文件",
  },
  {
    id: "js",
    label: "JavaScript",
    ext: "js",
    extensions: ["js", "mjs", "cjs", "jsx"],
    filterName: "JavaScript 文件",
  },
  {
    id: "ts",
    label: "TypeScript",
    ext: "ts",
    extensions: ["ts", "mts", "tsx"],
    filterName: "TypeScript 文件",
  },
];

export function isFileTypeId(value: string | undefined | null): value is FileTypeId {
  return FILE_TYPES.some((t) => t.id === value);
}

export function getFileTypeDef(id: FileTypeId): FileTypeDef {
  return FILE_TYPES.find((t) => t.id === id) ?? FILE_TYPES[0];
}

export function detectFileTypeFromName(pathOrTitle: string | null | undefined): FileTypeId {
  if (!pathOrTitle) return "txt";
  const base = pathOrTitle.split(/[\\/]/).pop() ?? pathOrTitle;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "txt";
  const ext = base.slice(dot + 1).toLowerCase();
  for (const def of FILE_TYPES) {
    if (def.extensions.includes(ext)) {
      return def.id;
    }
  }
  return "txt";
}

export function langExtensionForFileType(id: FileTypeId): Extension {
  switch (id) {
    case "md":
      return markdown();
    case "json":
      return json();
    case "html":
      return html();
    case "css":
      return css();
    case "js":
      return javascript({ jsx: true });
    case "ts":
      return javascript({ typescript: true, jsx: true });
    default:
      return [];
  }
}

export function buildUntitledTitle(id: FileTypeId, existingTitles: readonly string[]): string {
  const { ext } = getFileTypeDef(id);
  const existing = new Set(existingTitles.map((t) => t.toLowerCase()));
  const first = `未命名.${ext}`;
  if (!existing.has(first.toLowerCase())) {
    return first;
  }
  for (let i = 2; i < 1000; i++) {
    const candidate = `未命名-${i}.${ext}`;
    if (!existing.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `未命名-${Date.now()}.${ext}`;
}

export function replaceUntitledExtension(
  currentTitle: string,
  nextId: FileTypeId,
  otherTitles: readonly string[]
): string {
  const { ext } = getFileTypeDef(nextId);
  const match = currentTitle.match(/^(未命名(?:-\d+)?)(?:\.[^.]+)?$/);
  if (!match) return currentTitle;
  const stem = match[1];
  const candidate = `${stem}.${ext}`;
  const others = new Set(otherTitles.map((t) => t.toLowerCase()));
  if (!others.has(candidate.toLowerCase())) {
    return candidate;
  }
  return buildUntitledTitle(nextId, otherTitles);
}

export function buildSaveFilters(activeId: FileTypeId): Array<{ name: string; extensions: string[] }> {
  const active = getFileTypeDef(activeId);
  const rest = FILE_TYPES.filter((t) => t.id !== active.id);
  return [
    { name: active.filterName, extensions: [...active.extensions] },
    ...rest.map((t) => ({ name: t.filterName, extensions: [...t.extensions] })),
    { name: "所有文件", extensions: ["*"] },
  ];
}
