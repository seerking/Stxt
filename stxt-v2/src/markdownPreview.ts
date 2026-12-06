import { EditorView } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";
import { Marked } from "marked";
import DOMPurify from "dompurify";
import { ImageLightbox } from "./imageViewer";
import { formatError, showToast } from "./toast";

interface ImageMediaResult {
  url: string;
  size_bytes: number;
  mime: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const KEYWORD_SETS: Record<string, Set<string>> = {
  js: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue", "default",
    "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "from",
    "function", "if", "implements", "import", "in", "instanceof", "interface", "let", "new",
    "null", "of", "private", "protected", "public", "readonly", "return", "static", "super",
    "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void",
    "while", "yield",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
    "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move",
    "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait",
    "true", "type", "unsafe", "use", "where", "while", "Some", "None", "Ok", "Err", "Result",
    "Option", "String", "Vec",
  ]),
  py: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
    "elif", "else", "except", "False", "finally", "for", "from", "global", "if", "import",
    "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return", "True",
    "try", "while", "with", "yield",
  ]),
  sh: new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "case", "esac",
    "function", "return", "export", "local", "echo", "exit", "set", "unset", "cd", "sudo",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE",
    "TABLE", "DROP", "ALTER", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "ON", "AS", "ORDER",
    "BY", "GROUP", "HAVING", "LIMIT", "AND", "OR", "NOT", "NULL", "PRIMARY", "KEY", "INDEX",
    "select", "from", "where", "insert", "into", "values", "update", "set", "delete", "create",
    "table", "drop", "alter", "join", "left", "right", "inner", "outer", "on", "as", "order",
    "by", "group", "having", "limit", "and", "or", "not", "null", "primary", "key", "index",
  ]),
  c: new Set([
    "auto", "bool", "break", "case", "char", "class", "const", "continue", "default", "do",
    "double", "else", "enum", "extern", "false", "float", "for", "goto", "if", "inline", "int",
    "long", "namespace", "new", "nullptr", "private", "protected", "public", "return", "short",
    "signed", "sizeof", "static", "struct", "switch", "template", "this", "true", "typedef",
    "typename", "union", "unsigned", "using", "virtual", "void", "volatile", "while",
  ]),
  go: new Set([
    "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
    "false", "for", "func", "go", "goto", "if", "import", "interface", "map", "nil", "package",
    "range", "return", "select", "struct", "switch", "true", "type", "var",
  ]),
};

function resolveLangFamily(langRaw: string): string {
  const l = langRaw.trim().toLowerCase();
  if (["js", "jsx", "ts", "tsx", "javascript", "typescript", "mjs", "cjs"].includes(l)) return "js";
  if (["rs", "rust"].includes(l)) return "rust";
  if (["py", "python"].includes(l)) return "py";
  if (["sh", "bash", "zsh", "shell", "powershell", "ps1", "pwsh"].includes(l)) return "sh";
  if (["sql", "sqlite", "mysql", "postgres", "postgresql"].includes(l)) return "sql";
  if (["c", "h", "cpp", "cxx", "cc", "hpp", "java", "cs", "csharp"].includes(l)) return "c";
  if (["go", "golang"].includes(l)) return "go";
  if (["json", "jsonc"].includes(l)) return "json";
  if (["html", "htm", "xml", "svg"].includes(l)) return "html";
  if (["css", "scss", "less"].includes(l)) return "css";
  if (["yaml", "yml", "toml", "ini"].includes(l)) return "yaml";
  return "";
}

/**
 * 轻量零外部依赖代码块高亮器：先对原文本严格 HTML 转义，再按词法正则着色。
 */
export function highlightCodeBlock(code: string, langRaw: string): string {
  const family = resolveLangFamily(langRaw);
  const escaped = escapeHtml(code);
  if (!family) return escaped;

  if (family === "html") {
    return escaped.replace(
      /(&lt;!--[\s\S]*?--&gt;)|(&lt;\/?)([a-zA-Z][\w:-]*)([\s\S]*?)(\/?&gt;)/g,
      (_m, comment: string, open: string, tag: string, attrs: string, close: string) => {
        if (comment) return `<span class="md-tok-comment">${comment}</span>`;
        const styledAttrs = attrs.replace(
          /([\w:-]+)(=)(&quot;[^&]*?&quot;|'[^']*?')/g,
          '<span class="md-tok-attr">$1</span>$2<span class="md-tok-string">$3</span>'
        );
        return `${open}<span class="md-tok-tag">${tag}</span>${styledAttrs}${close}`;
      }
    );
  }

  if (family === "json") {
    return escaped.replace(
      /(&quot;(?:\\.|[^&\\]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|\b(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g,
      (m, str: string, colon: string, lit: string, num: string) => {
        if (str) {
          return colon
            ? `<span class="md-tok-key">${str}</span>${colon}`
            : `<span class="md-tok-string">${str}</span>`;
        }
        if (lit) return `<span class="md-tok-keyword">${lit}</span>`;
        if (num) return `<span class="md-tok-number">${num}</span>`;
        return m;
      }
    );
  }

  if (family === "yaml") {
    return escaped.replace(
      /(#[^\n]*)|(^[\t ]*[\w.-]+)(?=\s*:)|(&quot;(?:\\.|[^&\\]|&(?!quot;))*?&quot;|'(?:\\.|[^'\\])*')|\b(true|false|null)\b|\b(\d+(?:\.\d+)?)\b/gm,
      (m, comment: string, key: string, str: string, lit: string, num: string) => {
        if (comment) return `<span class="md-tok-comment">${comment}</span>`;
        if (key) return `<span class="md-tok-key">${key}</span>`;
        if (str) return `<span class="md-tok-string">${str}</span>`;
        if (lit) return `<span class="md-tok-keyword">${lit}</span>`;
        if (num) return `<span class="md-tok-number">${num}</span>`;
        return m;
      }
    );
  }

  if (family === "css") {
    return escaped.replace(
      /(\/\*[\s\S]*?\*\/)|(&quot;[^&]*?&quot;|'[^']*?')|([\w-]+)(?=\s*:)|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|s|ms|deg)?\b)/g,
      (m, comment: string, str: string, prop: string, val: string) => {
        if (comment) return `<span class="md-tok-comment">${comment}</span>`;
        if (str) return `<span class="md-tok-string">${str}</span>`;
        if (prop) return `<span class="md-tok-key">${prop}</span>`;
        if (val) return `<span class="md-tok-number">${val}</span>`;
        return m;
      }
    );
  }

  const keywords = KEYWORD_SETS[family];
  const hashComments = family === "py" || family === "sh";
  const sqlComments = family === "sql";
  const tokenRe = hashComments
    ? /(#[^\n]*)|(&quot;(?:\\.|[^&\\]|&(?!quot;))*?&quot;|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)\b/g
    : sqlComments
      ? /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:''|[^'])*'|&quot;[^&]*?&quot;)|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)\b/g
      : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(&quot;(?:\\.|[^&\\]|&(?!quot;))*?&quot;|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)\b/g;

  return escaped.replace(tokenRe, (m, comment: string, str: string, num: string, ident: string) => {
    if (comment) return `<span class="md-tok-comment">${comment}</span>`;
    if (str) return `<span class="md-tok-string">${str}</span>`;
    if (num) return `<span class="md-tok-number">${num}</span>`;
    if (ident && keywords?.has(ident)) return `<span class="md-tok-keyword">${ident}</span>`;
    return m;
  });
}

function resolveRelativePath(baseFilePath: string, relativeSrc: string): string {
  const sep = baseFilePath.includes("\\") ? "\\" : "/";
  const parts = baseFilePath.split(/[\\/]/);
  parts.pop();
  for (const seg of relativeSrc.split(/[\\/]/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join(sep);
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

export interface MarkdownPreviewDeps {
  editorView: EditorView;
  previewPane: HTMLElement;
  tocList: HTMLElement;
  imageLightbox: ImageLightbox;
  isTauriRuntime: () => boolean;
  getActiveTabContext: () => { path: string | null; isSplit: boolean; isPreviewVisible: boolean };
}

export class MarkdownPreviewController {
  private deps: MarkdownPreviewDeps;
  private markedInstance: Marked;
  private imageUrlCache = new Map<string, string>();
  private debounceTimer: number | null = null;
  private syncLock: "editor" | "preview" | null = null;
  private syncLockTimer: number | null = null;
  private rafEditor: number | null = null;
  private rafPreview: number | null = null;

  constructor(deps: MarkdownPreviewDeps) {
    this.deps = deps;
    this.markedInstance = new Marked({
      renderer: {
        code({ text, lang }) {
          const cleanLang = (lang || "").trim().split(/\s+/)[0] || "";
          const highlighted = highlightCodeBlock(text, cleanLang);
          const langAttr = cleanLang ? ` data-lang="${escapeHtml(cleanLang)}"` : "";
          const clsAttr = cleanLang ? ` class="language-${escapeHtml(cleanLang)}"` : "";
          return `<pre${langAttr}><code${clsAttr}>${highlighted}</code></pre>\n`;
        },
      },
    });

    this.bindScrollSync();
  }

  private lockSync(source: "editor" | "preview") {
    this.syncLock = source;
    if (this.syncLockTimer !== null) {
      window.clearTimeout(this.syncLockTimer);
    }
    this.syncLockTimer = window.setTimeout(() => {
      this.syncLock = null;
      this.syncLockTimer = null;
    }, 90);
  }

  private bindScrollSync() {
    const editorScroller = this.deps.editorView.scrollDOM;
    const previewScroller = this.deps.previewPane;

    editorScroller.addEventListener(
      "scroll",
      () => {
        if (this.syncLock === "preview") return;
        if (!this.deps.getActiveTabContext().isSplit) return;
        if (this.rafEditor !== null) return;
        this.rafEditor = window.requestAnimationFrame(() => {
          this.rafEditor = null;
          const maxEd = editorScroller.scrollHeight - editorScroller.clientHeight;
          const maxPv = previewScroller.scrollHeight - previewScroller.clientHeight;
          if (maxEd <= 0 || maxPv <= 0) return;
          const ratio = editorScroller.scrollTop / maxEd;
          this.lockSync("editor");
          previewScroller.scrollTop = Math.round(ratio * maxPv);
        });
      },
      { passive: true }
    );

    previewScroller.addEventListener(
      "scroll",
      () => {
        if (this.syncLock === "editor") return;
        if (!this.deps.getActiveTabContext().isSplit) return;
        if (this.rafPreview !== null) return;
        this.rafPreview = window.requestAnimationFrame(() => {
          this.rafPreview = null;
          const maxPv = previewScroller.scrollHeight - previewScroller.clientHeight;
          const maxEd = editorScroller.scrollHeight - editorScroller.clientHeight;
          if (maxPv <= 0 || maxEd <= 0) return;
          const ratio = previewScroller.scrollTop / maxPv;
          this.lockSync("preview");
          editorScroller.scrollTop = Math.round(ratio * maxEd);
        });
      },
      { passive: true }
    );
  }

  public scheduleUpdate(delayMs = 180) {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      if (this.deps.getActiveTabContext().isPreviewVisible) {
        this.update(true);
      }
    }, delayMs);
  }

  private cacheImageUrl(key: string, url: string) {
    if (this.imageUrlCache.size >= 128) {
      const oldest = this.imageUrlCache.keys().next().value;
      if (oldest !== undefined) this.imageUrlCache.delete(oldest);
    }
    this.imageUrlCache.set(key, url);
  }

  private renderToc() {
    const { previewPane, tocList } = this.deps;
    tocList.innerHTML = "";
    const headings = Array.from(previewPane.querySelectorAll<HTMLElement>("h1, h2, h3, h4"));
    if (headings.length === 0) {
      const empty = document.createElement("div");
      empty.className = "toc-empty";
      empty.textContent = "当前文档暂无标题";
      tocList.appendChild(empty);
      return;
    }
    headings.forEach((h, idx) => {
      const level = Number(h.tagName.slice(1)) || 1;
      const btn = document.createElement("button");
      btn.className = `toc-item lvl-${level}`;
      btn.type = "button";
      btn.textContent = h.textContent?.trim() || `标题 ${idx + 1}`;
      btn.title = btn.textContent;
      btn.onclick = () => {
        h.scrollIntoView({ behavior: "smooth", block: "start" });
      };
      tocList.appendChild(btn);
    });
  }

  public update(preserveScroll = false) {
    const { editorView, previewPane, imageLightbox, isTauriRuntime, getActiveTabContext } = this.deps;
    const ctx = getActiveTabContext();
    const prevScrollTop = preserveScroll ? previewPane.scrollTop : 0;

    const text = editorView.state.doc.toString();
    const rawHtml = this.markedInstance.parse(text) as string;
    previewPane.innerHTML = DOMPurify.sanitize(rawHtml, {
      USE_PROFILES: { html: true },
      ADD_ATTR: ["data-lang"],
      FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form", "base", "meta"],
      FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover", "onfocus", "onmouseenter"],
    });
    this.renderToc();

    if (preserveScroll) {
      this.lockSync("editor");
      previewPane.scrollTop = prevScrollTop;
    }

    // 拦截 Markdown 链接点击：外部链接走系统浏览器，防止 WebView 被导航跳走
    const links = Array.from(previewPane.querySelectorAll<HTMLAnchorElement>("a[href]"));
    for (const aEl of links) {
      const href = (aEl.getAttribute("href") || "").trim();
      aEl.onclick = (e) => {
        e.preventDefault();
        if (!href) return;
        if (href.startsWith("#")) {
          const targetId = safeDecodeURIComponent(href.slice(1));
          const targetEl = targetId ? document.getElementById(targetId) : null;
          if (targetEl && previewPane.contains(targetEl)) {
            targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
          }
          return;
        }
        if (/^(https?:|mailto:)/i.test(href)) {
          if (isTauriRuntime()) {
            void invoke("open_external_url", { url: href }).catch((err) => {
              showToast(`打开链接失败：${formatError(err)}`, "error");
            });
          } else {
            window.open(href, "_blank", "noopener,noreferrer");
          }
        }
      };
    }

    // 解析 Markdown 中的本地图片（走 stxt-local 协议零 Base64 传输）并支持灯箱放大
    const imgs = Array.from(previewPane.querySelectorAll<HTMLImageElement>("img"));
    for (const imgEl of imgs) {
      const rawSrc = imgEl.getAttribute("src") || "";
      if (rawSrc && ctx.path && !/^(https?:|data:|blob:|stxt-local:)/i.test(rawSrc)) {
        const decoded = safeDecodeURIComponent(rawSrc);
        const targetPath = /^[a-zA-Z]:[\\/]|^\//.test(decoded)
          ? decoded
          : resolveRelativePath(ctx.path, decoded);
        const cacheKey = normalizePathKey(targetPath);
        const cached = this.imageUrlCache.get(cacheKey);
        if (cached) {
          imgEl.src = cached;
        } else {
          void invoke<ImageMediaResult>("resolve_image_media", { path: targetPath })
            .then((res) => {
              this.cacheImageUrl(cacheKey, res.url);
              if (imgEl.isConnected) {
                imgEl.src = res.url;
              }
            })
            .catch(() => {
              // 忽略找不到的相对图片
            });
        }
      }
      imgEl.onclick = () => {
        if (imgEl.src) {
          imageLightbox.open(imgEl.src, imgEl.alt || imgEl.getAttribute("src") || "");
        }
      };
    }
  }
}
