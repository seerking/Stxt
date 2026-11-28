use crate::markdown::path_to_file_base_tag;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RichEditMode {
    Html,
    Markdown,
}

/// 若原始 HTML 包含 `<body>...</body>`，提取其中内容供富文本编辑；否则原样返回。
pub fn extract_html_body(raw_html: &str) -> &str {
    let lower = raw_html.to_ascii_lowercase();
    if let Some(body_start) = lower.find("<body") {
        if let Some(gt_offset) = lower[body_start..].find('>') {
            let content_start = body_start + gt_offset + 1;
            if let Some(body_end) = lower[content_start..].rfind("</body>") {
                return &raw_html[content_start..content_start + body_end];
            }
            return &raw_html[content_start..];
        }
    }
    raw_html
}

/// 零依赖纯 Rust Base64 解码（用于将富文本中粘贴的图片落盘保存到本地 assets/ 目录）
pub fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut buf = Vec::with_capacity(input.len() * 3 / 4);
    let mut vals = [0u8; 4];
    let mut count = 0usize;

    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            vals[count] = 64;
            count += 1;
        } else {
            let v = match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a' + 26,
                b'0'..=b'9' => b - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => return None,
            };
            vals[count] = v;
            count += 1;
        }

        if count == 4 {
            if vals[0] == 64 || vals[1] == 64 {
                return None;
            }
            buf.push((vals[0] << 2) | (vals[1] >> 4));
            if vals[2] != 64 {
                buf.push((vals[1] << 4) | (vals[2] >> 2));
                if vals[3] != 64 {
                    buf.push((vals[2] << 6) | vals[3]);
                }
            }
            count = 0;
        }
    }
    if count != 0 {
        return None;
    }
    Some(buf)
}

/// 构建极简原生富文本编辑器 HTML（零外部 JS 依赖，支持中文 IME 防抖、图片粘贴与主题自适应）
pub fn build_rich_editor_html(
    tab_id: &str,
    initial_body_html: &str,
    is_dark: bool,
    font_family: &str,
    mode: RichEditMode,
    base_dir: Option<&Path>,
) -> String {
    let (bg, fg, muted, bar_bg, border, btn_hover, accent, code_bg) = if is_dark {
        (
            "#131417", "#edeff5", "#8e95a5", "#181a1f", "#2a2d37", "#23262e", "#6366f1", "#1b1d24",
        )
    } else {
        (
            "#faf9f6", "#1f2328", "#6e7681", "#f1f0eb", "#e3e1d9", "#e6e4dd", "#4f46e5", "#f1f0eb",
        )
    };
    let mode_str = match mode {
        RichEditMode::Html => "html",
        RichEditMode::Markdown => "markdown",
    };
    let safe_font = font_family.replace('"', "").replace('\'', "");
    let tab_id_json = serde_json::to_string(tab_id).unwrap_or_else(|_| "\"\"".to_string());
    let base_tag = base_dir.map(path_to_file_base_tag).unwrap_or_default();

    format!(
        r####"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
{base_tag}
<style>
  :root {{
    color-scheme: {scheme};
    --bg: {bg};
    --fg: {fg};
    --muted: {muted};
    --bar-bg: {bar_bg};
    --border: {border};
    --btn-hover: {btn_hover};
    --accent: {accent};
    --code-bg: {code_bg};
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: "{safe_font}", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }}
  #toolbar {{
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 3px;
    padding: 7px 14px;
    background: var(--bar-bg);
    border-bottom: 1px solid var(--border);
    user-select: none;
  }}
  #toolbar .sep {{
    width: 1px;
    height: 16px;
    background: var(--border);
    margin: 0 5px;
  }}
  #toolbar button {{
    background: transparent;
    color: var(--fg);
    border: 1px solid transparent;
    border-radius: 6px;
    padding: 4px 8px;
    font-size: 12.5px;
    line-height: 1.2;
    cursor: pointer;
    transition: background 0.12s ease;
  }}
  #toolbar button:hover {{
    background: var(--btn-hover);
  }}
  #toolbar .hint {{
    margin-left: auto;
    font-size: 11.5px;
    color: var(--muted);
  }}
  #scroll-wrap {{
    flex: 1;
    overflow-y: auto;
    padding: 28px 24px 80px;
  }}
  #editor {{
    max-width: 820px;
    min-height: calc(100vh - 160px);
    margin: 0 auto;
    outline: none;
    line-height: 1.8;
    font-size: 15.5px;
    word-wrap: break-word;
  }}
  #editor h1, #editor h2, #editor h3 {{
    margin-top: 1.4em;
    margin-bottom: 0.55em;
    font-weight: 600;
    line-height: 1.35;
  }}
  #editor h1 {{ font-size: 1.85em; padding-bottom: 0.25em; border-bottom: 1px solid var(--border); }}
  #editor h2 {{ font-size: 1.4em; padding-bottom: 0.2em; border-bottom: 1px solid var(--border); }}
  #editor h3 {{ font-size: 1.18em; }}
  #editor a {{ color: var(--accent); }}
  #editor blockquote {{
    border-left: 3px solid var(--accent);
    margin: 12px 0;
    padding: 6px 14px;
    background: var(--code-bg);
    color: var(--muted);
    border-radius: 0 6px 6px 0;
  }}
  #editor pre {{
    background: var(--code-bg);
    border: 1px solid var(--border);
    padding: 12px 14px;
    border-radius: 8px;
    overflow-x: auto;
    font-family: "Cascadia Code", "Consolas", monospace;
    font-size: 13.5px;
  }}
  #editor code {{
    background: var(--code-bg);
    padding: 0.15em 0.4em;
    border-radius: 4px;
    font-family: "Cascadia Code", "Consolas", monospace;
    font-size: 0.9em;
  }}
  #editor pre code {{ background: transparent; padding: 0; }}
  #editor img {{
    max-width: 100%;
    height: auto;
    border-radius: 6px;
    margin: 8px 0;
  }}
  #editor hr {{
    border: none;
    border-top: 1px solid var(--border);
    margin: 18px 0;
  }}
</style>
</head>
<body>
  <div id="toolbar">
    <button onclick="cmd('bold')" title="加粗 (Ctrl+B)"><b>B</b></button>
    <button onclick="cmd('italic')" title="斜体 (Ctrl+I)"><i>I</i></button>
    <button onclick="cmd('underline')" title="下划线 (Ctrl+U)"><u>U</u></button>
    <button onclick="cmd('strikeThrough')" title="删除线"><s>S</s></button>
    <span class="sep"></span>
    <button onclick="fmt('H1')" title="一级标题">H1</button>
    <button onclick="fmt('H2')" title="二级标题">H2</button>
    <button onclick="fmt('H3')" title="三级标题">H3</button>
    <button onclick="fmt('P')" title="正文段落">正文</button>
    <span class="sep"></span>
    <button onclick="cmd('insertUnorderedList')" title="无序列表">• 列表</button>
    <button onclick="cmd('insertOrderedList')" title="有序列表">1. 列表</button>
    <button onclick="fmt('BLOCKQUOTE')" title="引用">引用</button>
    <button onclick="fmt('PRE')" title="代码块">代码块</button>
    <span class="sep"></span>
    <button onclick="addLink()" title="插入链接">链接</button>
    <button onclick="cmd('insertHorizontalRule')" title="分割线">分割线</button>
    <button onclick="cmd('removeFormat')" title="清除格式">清除</button>
    <span class="hint">Ctrl+S 保存 · 支持粘贴图片</span>
  </div>
  <div id="scroll-wrap">
    <div id="editor" contenteditable="true" spellcheck="false">{initial_body_html}</div>
  </div>
  <script>
    const TAB_ID = {tab_id_json};
    const MODE = "{mode_str}";
    const ed = document.getElementById("editor");
    let composing = false, timer = null;

    function postIpc(payload) {{
      if (window.ipc && typeof window.ipc.postMessage === "function") {{
        window.ipc.postMessage(JSON.stringify(payload));
      }}
    }}

    function cmd(c, v = null) {{
      document.execCommand(c, false, v);
      ed.focus();
      scheduleSync();
    }}
    function fmt(tag) {{
      document.execCommand("formatBlock", false, tag);
      ed.focus();
      scheduleSync();
    }}
    function addLink() {{
      const url = prompt("输入链接地址:", "https://");
      if (url) cmd("createLink", url);
    }}

    window.__stxtInsertImage = function(src) {{
      ed.focus();
      document.execCommand("insertImage", false, src);
      syncNow();
    }};

    function domToMd(node) {{
      if (node.nodeType === 3) return node.nodeValue;
      if (node.nodeType !== 1) return "";
      const tag = node.tagName;
      if (tag === "IMG") {{
        const src = node.getAttribute("src") || "";
        const alt = node.getAttribute("alt") || "image";
        return "![" + alt + "](" + src + ")\n\n";
      }}
      if (tag === "HR") return "\n---\n\n";
      const inner = Array.from(node.childNodes).map(domToMd).join("");
      switch (tag) {{
        case "H1": return "# " + inner.trim() + "\n\n";
        case "H2": return "## " + inner.trim() + "\n\n";
        case "H3": return "### " + inner.trim() + "\n\n";
        case "B": case "STRONG": return inner ? "**" + inner + "**" : "";
        case "I": case "EM": return inner ? "*" + inner + "*" : "";
        case "S": case "DEL": case "STRIKE": return inner ? "~~" + inner + "~~" : "";
        case "CODE": return node.parentElement?.tagName === "PRE" ? inner : "`" + inner + "`";
        case "PRE": return "```\n" + inner.trim() + "\n```\n\n";
        case "BLOCKQUOTE": return inner.trim().split("\n").map(l => "> " + l).join("\n") + "\n\n";
        case "LI": {{
          const ordered = node.parentElement?.tagName === "OL";
          return (ordered ? "1. " : "- ") + inner.trim() + "\n";
        }}
        case "UL": case "OL": return inner + "\n";
        case "A": return "[" + inner + "](" + (node.getAttribute("href") || "") + ")";
        case "BR": return "\n";
        case "P": case "DIV": return inner.trim() ? inner.trim() + "\n\n" : "\n";
        default: return inner;
      }}
    }}

    function syncNow() {{
      if (composing) return;
      const out = MODE === "markdown"
        ? domToMd(ed).replace(/\n{{3,}}/g, "\n\n").trim()
        : ed.innerHTML;
      postIpc({{ type: "change", tab_id: TAB_ID, content: out }});
    }}

    function scheduleSync() {{
      clearTimeout(timer);
      timer = setTimeout(syncNow, 150);
    }}

    ed.addEventListener("compositionstart", () => composing = true);
    ed.addEventListener("compositionend", () => {{ composing = false; scheduleSync(); }});
    ed.addEventListener("input", scheduleSync);
    ed.addEventListener("blur", syncNow);

    ed.addEventListener("paste", (e) => {{
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {{
        if (item.type && item.type.startsWith("image/")) {{
          e.preventDefault();
          const file = item.getAsFile();
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () => {{
            const dataUrl = String(reader.result || "");
            const comma = dataUrl.indexOf(",");
            if (comma > 0) {{
              postIpc({{
                type: "paste_image",
                tab_id: TAB_ID,
                mime: item.type,
                base64_data: dataUrl.slice(comma + 1),
              }});
            }}
          }};
          reader.readAsDataURL(file);
          return;
        }}
      }}
    }});

    ed.addEventListener("click", (e) => {{
      const anchor = e.target && e.target.closest ? e.target.closest("a") : null;
      if (anchor) {{
        e.preventDefault();
      }}
    }});
    window.addEventListener("dragover", (e) => e.preventDefault());
    window.addEventListener("drop", (e) => e.preventDefault());

    window.addEventListener("keydown", (e) => {{
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {{
        e.preventDefault();
        syncNow();
        postIpc({{ type: "save", tab_id: TAB_ID }});
      }}
    }});
  </script>
</body>
</html>"####,
        scheme = if is_dark { "dark" } else { "light" },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_html_body() {
        let full = "<!DOCTYPE html><html><head><title>测试</title></head><body class='a'><p>你好世界</p></body></html>";
        assert_eq!(extract_html_body(full), "<p>你好世界</p>");
        let frag = "<h1>片段</h1><p>内容</p>";
        assert_eq!(extract_html_body(frag), frag);
    }

    #[test]
    fn test_decode_base64() {
        assert_eq!(decode_base64("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(decode_base64("5L2g5aW9").unwrap(), "你好".as_bytes());
    }

    #[test]
    fn test_build_rich_editor_html() {
        let html = build_rich_editor_html(
            "tab_1",
            "<p>中文正文</p>",
            false,
            "Microsoft YaHei",
            RichEditMode::Markdown,
            None,
        );
        assert!(html.contains("contenteditable=\"true\""));
        assert!(html.contains("<p>中文正文</p>"));
        assert!(html.contains("MODE = \"markdown\""));
    }
}
