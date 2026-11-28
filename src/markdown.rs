use pulldown_cmark::{html, Options, Parser};
use std::path::Path;

/// 仅将 Markdown 源码渲染为 HTML 正文片段（供富文本编辑器与完整预览复用）
pub fn render_markdown_body(markdown: &str) -> String {
    let mut opts = Options::empty();
    opts.insert(Options::ENABLE_TABLES);
    opts.insert(Options::ENABLE_FOOTNOTES);
    opts.insert(Options::ENABLE_STRIKETHROUGH);
    opts.insert(Options::ENABLE_TASKLISTS);
    opts.insert(Options::ENABLE_HEADING_ATTRIBUTES);

    let parser = Parser::new_ext(markdown, opts);
    let mut body = String::with_capacity(markdown.len() * 2);
    html::push_html(&mut body, parser);
    body
}

/// 将 Markdown 源码渲染为完整 HTML 文档（跟随明暗主题与自定义字体，支持 GFM 表格/任务列表/删除线）
pub fn render_markdown_to_html(
    markdown: &str,
    is_dark: bool,
    font_family: &str,
    base_dir: Option<&Path>,
) -> String {
    let body = render_markdown_body(markdown);

    let base_tag = base_dir
        .map(path_to_file_base_tag)
        .unwrap_or_default();

    let (bg, fg, muted, border, code_bg, link, quote_border) = if is_dark {
        (
            "#141417", "#edeff5", "#8e95a5", "#2a2d37", "#1b1d24", "#818cf8", "#6366f1",
        )
    } else {
        (
            "#faf9f6", "#1f2328", "#6e7681", "#e3e1d9", "#f1f0eb", "#4f46e5", "#6366f1",
        )
    };

    let safe_font = font_family.replace('"', "").replace('\'', "");

    format!(
        r#"<!DOCTYPE html>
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
    --border: {border};
    --code-bg: {code_bg};
    --link: {link};
    --quote: {quote_border};
  }}
  * {{ box-sizing: border-box; }}
  html, body {{
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: "{safe_font}", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
    font-size: 15px;
    line-height: 1.75;
    -webkit-font-smoothing: antialiased;
  }}
  main {{
    max-width: 860px;
    margin: 0 auto;
    padding: 24px 32px 64px;
    word-wrap: break-word;
  }}
  h1, h2, h3, h4, h5, h6 {{
    margin-top: 1.5em;
    margin-bottom: 0.6em;
    font-weight: 600;
    line-height: 1.35;
  }}
  h1 {{ font-size: 1.9em; padding-bottom: 0.3em; border-bottom: 1px solid var(--border); }}
  h2 {{ font-size: 1.45em; padding-bottom: 0.25em; border-bottom: 1px solid var(--border); }}
  h3 {{ font-size: 1.2em; }}
  p, ul, ol, blockquote, table, pre {{ margin: 0.85em 0; }}
  a {{ color: var(--link); text-decoration: none; }}
  a:hover {{ text-decoration: underline; }}
  code {{
    font-family: "Cascadia Code", "Consolas", monospace;
    background: var(--code-bg);
    padding: 0.15em 0.4em;
    border-radius: 4px;
    font-size: 0.9em;
  }}
  pre {{
    background: var(--code-bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 14px 16px;
    overflow-x: auto;
  }}
  pre code {{ background: transparent; padding: 0; font-size: 0.88em; }}
  blockquote {{
    margin-left: 0;
    padding: 6px 16px;
    border-left: 4px solid var(--quote);
    color: var(--muted);
    background: var(--code-bg);
    border-radius: 0 6px 6px 0;
  }}
  table {{
    border-collapse: collapse;
    width: 100%;
    overflow-x: auto;
    display: block;
  }}
  th, td {{
    border: 1px solid var(--border);
    padding: 8px 12px;
    text-align: left;
  }}
  th {{ background: var(--code-bg); font-weight: 600; }}
  img {{ max-width: 100%; height: auto; border-radius: 6px; }}
  hr {{ border: none; border-top: 1px solid var(--border); margin: 1.8em 0; }}
  input[type="checkbox"] {{ margin-right: 6px; }}
</style>
</head>
<body>
<main>{body}</main>
</body>
</html>"#,
        scheme = if is_dark { "dark" } else { "light" }
    )
}

/// 为本地 HTML 实时预览注入 <base href="file:///.../">（若原文未显式指定 <base>），
/// 确保相对路径 CSS / JS / 图片能够完整加载并执行。
pub fn prepare_html_preview(raw_html: &str, base_dir: Option<&Path>) -> String {
    let Some(dir) = base_dir else {
        return raw_html.to_string();
    };
    let lower = raw_html.to_ascii_lowercase();
    if lower.contains("<base ") || lower.contains("<base>") {
        return raw_html.to_string();
    }
    let base_tag = path_to_file_base_tag(dir);
    if let Some(pos) = lower.find("<head>") {
        let insert_at = pos + "<head>".len();
        let mut out = String::with_capacity(raw_html.len() + base_tag.len() + 2);
        out.push_str(&raw_html[..insert_at]);
        out.push('\n');
        out.push_str(&base_tag);
        out.push_str(&raw_html[insert_at..]);
        out
    } else if let Some(pos) = lower.find("<html") {
        if let Some(gt) = raw_html[pos..].find('>') {
            let insert_at = pos + gt + 1;
            let mut out = String::with_capacity(raw_html.len() + base_tag.len() + 16);
            out.push_str(&raw_html[..insert_at]);
            out.push_str("<head>");
            out.push_str(&base_tag);
            out.push_str("</head>");
            out.push_str(&raw_html[insert_at..]);
            return out;
        }
        format!("<head>{base_tag}</head>\n{raw_html}")
    } else {
        format!("<head><meta charset=\"utf-8\" />{base_tag}</head>\n{raw_html}")
    }
}

pub(crate) fn path_to_file_base_tag(dir: &Path) -> String {
    let mut s = dir.to_string_lossy().replace('\\', "/");
    if let Some(stripped) = s.strip_prefix("//?/") {
        s = stripped.to_string();
    }
    if !s.ends_with('/') {
        s.push('/');
    }
    // 对 URI 中的空格和 # 进行简单转义，保留中文 UTF-8（Chromium WebView2 原生支持）
    let escaped = s.replace('%', "%25").replace(' ', "%20").replace('#', "%23");
    format!(r#"<base href="file:///{escaped}" />"#)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_markdown_chinese_and_table_render() {
        let md = "# 细柳公园移交报告\n\n| 项目 | 合格率 |\n| --- | --- |\n| 绿化 | 100% |\n\n- [x] 已验收";
        let html = render_markdown_to_html(md, true, "Microsoft YaHei", None);
        assert!(html.contains("<h1>细柳公园移交报告</h1>"));
        assert!(html.contains("<table>"));
        assert!(html.contains("Microsoft YaHei"));
        assert!(html.contains("#141417"));
        assert!(html.contains("checked"));
    }

    #[test]
    fn test_html_base_injection() {
        let src = "<!DOCTYPE html><html><head><title>演示</title></head><body><script>console.log(1)</script></body></html>";
        let out = prepare_html_preview(src, Some(Path::new(r"C:\测试 目录")));
        assert!(out.contains(r#"<base href="file:///C:/测试%20目录/" />"#));
        assert!(out.contains("<script>console.log(1)</script>"));
    }
}
