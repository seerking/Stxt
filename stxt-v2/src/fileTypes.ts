import { Extension } from "@codemirror/state";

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

// CodeMirror 语言包按文件类型动态加载，避免首屏解析全部语言高亮。
// 已加载的扩展缓存后可同步取用（切换标签时不闪烁）；未加载时先返回空扩展，
// 由调用方在 loadLangExtension 完成后经 Compartment 补注入。
const langExtensionCache = new Map<FileTypeId, Extension>();
const langExtensionPending = new Map<FileTypeId, Promise<Extension>>();

export function cachedLangExtension(id: FileTypeId): Extension {
  return langExtensionCache.get(id) ?? [];
}

export function loadLangExtension(id: FileTypeId): Promise<Extension> {
  const cached = langExtensionCache.get(id);
  if (cached) return Promise.resolve(cached);
  const pending = langExtensionPending.get(id);
  if (pending) return pending;
  const task = (async (): Promise<Extension> => {
    let ext: Extension;
    switch (id) {
      case "md":
        ext = (await import("@codemirror/lang-markdown")).markdown();
        break;
      case "json":
        ext = (await import("@codemirror/lang-json")).json();
        break;
      case "html":
        ext = (await import("@codemirror/lang-html")).html();
        break;
      case "css":
        ext = (await import("@codemirror/lang-css")).css();
        break;
      case "js":
        ext = (await import("@codemirror/lang-javascript")).javascript({ jsx: true });
        break;
      case "ts":
        ext = (await import("@codemirror/lang-javascript")).javascript({
          typescript: true,
          jsx: true,
        });
        break;
      default:
        ext = [];
    }
    langExtensionCache.set(id, ext);
    langExtensionPending.delete(id);
    return ext;
  })();
  langExtensionPending.set(id, task);
  return task;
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

export function renderFileTypeMenus(): void {
  const newTabSubmenu = document.getElementById("new-tab-submenu");
  if (newTabSubmenu) {
    newTabSubmenu.innerHTML = "";
    for (const def of FILE_TYPES) {
      const btn = document.createElement("button");
      btn.className = "dropdown-item";
      btn.dataset.newFiletype = def.id;
      btn.type = "button";
      const label = document.createElement("span");
      label.textContent = def.label;
      const kbd = document.createElement("kbd");
      kbd.textContent = `.${def.ext}`;
      btn.append(label, kbd);
      newTabSubmenu.appendChild(btn);
    }
  }

  const filetypeMenu = document.getElementById("filetype-menu");
  if (filetypeMenu) {
    filetypeMenu.innerHTML = '<div class="hl-palette-title">切换文件类型</div>';
    for (const def of FILE_TYPES) {
      const btn = document.createElement("button");
      btn.className = "dropdown-item";
      btn.dataset.switchFiletype = def.id;
      btn.type = "button";
      const main = document.createElement("span");
      main.className = "filetype-item-main";
      const badge = document.createElement("span");
      badge.className = "filetype-ext-badge";
      badge.textContent = `.${def.ext}`;
      const label = document.createElement("span");
      label.textContent = def.label;
      main.append(badge, label);
      btn.appendChild(main);
      filetypeMenu.appendChild(btn);
    }
  }

  const newTabTypeMenu = document.getElementById("new-tab-type-menu");
  if (newTabTypeMenu) {
    newTabTypeMenu.innerHTML = '<div class="hl-palette-title">新建文件类型</div>';
    FILE_TYPES.forEach((def, idx) => {
      const btn = document.createElement("button");
      btn.className = "dropdown-item";
      btn.dataset.pickFiletype = def.id;
      btn.type = "button";
      const main = document.createElement("span");
      main.className = "filetype-item-main";
      const badge = document.createElement("span");
      badge.className = "filetype-ext-badge";
      badge.textContent = `.${def.ext}`;
      const label = document.createElement("span");
      label.textContent = def.label;
      main.append(badge, label);
      const kbd = document.createElement("kbd");
      kbd.textContent = String(idx + 1);
      btn.append(main, kbd);
      newTabTypeMenu.appendChild(btn);
    });
  }
}
