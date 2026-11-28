#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RichEditMode {
    Html,
    Markdown,
}

/// 构建极简原生富文本编辑器 HTML（零外部 JS 依赖，支持中文 IME 防抖与主题自适应）
pub fn build_rich_editor_html(
    initial_body_html: &str,
    is_dark: bool,
    font_family: &str,
    mode: RichEditMode,
) -> String {
    let (bg, fg, bar_bg, border, btn_hover) = if is_dark {
        ("#141417", "#f4f4f5", "#1c1c22", "#2e2e36", "#2a2a33")
    } else {
        ("#fdfdfd", "#18181b", "#f4f4f5", "#e4e4e7", "#e4e4e7")
    };
    let mode_str = match mode {
        RichEditMode::Html => "html",
        RichEditMode::Markdown => "markdown",
    };
    let safe_font = font_family.replace('"', "").replace('\'', "");

    format!(
        r#"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0; background: {bg}; color: {fg};
    font-family: "{safe_font}", "Microsoft YaHei", sans-serif;
    display: flex; flex-direction: column; height: 100vh; overflow: hidden;
  }}
  #toolbar {{
    display: flex; flex-wrap: wrap; gap: 4px; padding: 6px 10px;
    background: {bar_bg}; border-bottom: 1px solid {border}; user-select: none;
  }}
  #toolbar button {{
    background: transparent; color: {fg}; border: 1px solid transparent;
    border-radius: 4px; padding: 3px 8px; font-size: 13px; cursor: pointer;
  }}
  #toolbar button:hover {{ background: {btn_hover}; }}
  #editor {{
    flex: 1; padding: 18px 24px; overflow-y: auto; outline: none;
    line-height: 1.7; font-size: 15px;
  }}
  #editor blockquote {{
    border-left: 3px solid #6366f1; margin: 8px 0; padding-left: 12px; opacity: 0.85;
  }}
  #editor pre {{
    background: {bar_bg}; padding: 10px; border-radius: 6px; overflow-x: auto;
  }}
</style>
</head>
<body>
  <div id="toolbar">
    <button onclick="cmd('bold')" title="加粗"><b>B</b></button>
    <button onclick="cmd('italic')" title="斜体"><i>I</i></button>
    <button onclick="cmd('underline')" title="下划线"><u>U</u></button>
    <button onclick="cmd('strikeThrough')" title="删除线"><s>S</s></button>
    <button onclick="fmt('H1')">H1</button>
    <button onclick="fmt('H2')">H2</button>
    <button onclick="fmt('H3')">H3</button>
    <button onclick="cmd('insertUnorderedList')">• 列表</button>
    <button onclick="cmd('insertOrderedList')">1. 列表</button>
    <button onclick="fmt('BLOCKQUOTE')">引用</button>
    <button onclick="fmt('PRE')">代码块</button>
    <button onclick="addLink()">链接</button>
    <button onclick="cmd('removeFormat')">清除格式</button>
  </div>
  <div id="editor" contenteditable="true">{initial_body_html}</div>
  <script>
    const MODE = "{mode_str}";
    const ed = document.getElementById("editor");
    let composing = false, timer = null;

    function cmd(c, v = null) {{ document.execCommand(c, false, v); ed.focus(); scheduleSync(); }}
    function fmt(tag) {{ document.execCommand("formatBlock", false, tag); ed.focus(); scheduleSync(); }}
    function addLink() {{
      const url = prompt("输入链接地址:", "https://");
      if (url) cmd("createLink", url);
    }}

    function domToMd(node) {{
      if (node.nodeType === 3) return node.nodeValue;
      if (node.nodeType !== 1) return "";
      const tag = node.tagName;
      const inner = Array.from(node.childNodes).map(domToMd).join("");
      switch (tag) {{
        case "H1": return "# " + inner.trim() + "\n\n";
        case "H2": return "## " + inner.trim() + "\n\n";
        case "H3": return "### " + inner.trim() + "\n\n";
        case "B": case "STRONG": return "**" + inner + "**";
        case "I": case "EM": return "*" + inner + "*";
        case "S": case "DEL": case "STRIKE": return "~~" + inner + "~~";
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
      const out = MODE === "markdown" ? domToMd(ed).replace(/\n{{3,}}/g, "\n\n").trim() : ed.innerHTML;
      window.ipc.postMessage("change:" + out);
    }}
    function scheduleSync() {{
      clearTimeout(timer);
      timer = setTimeout(syncNow, 300);
    }}

    ed.addEventListener("compositionstart", () => composing = true);
    ed.addEventListener("compositionend", () => {{ composing = false; scheduleSync(); }});
    ed.addEventListener("input", scheduleSync);
    window.addEventListener("keydown", (e) => {{
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {{
        e.preventDefault();
        syncNow();
        window.ipc.postMessage("save");
      }}
    }});
  </script>
</body>
</html>"#
    )
}
