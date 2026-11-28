use anyhow::Result;

/// 获取当前本地日期时间字符串（用于 F5 快捷键插入，零外部依赖）
pub fn current_local_datetime_string() -> String {
    #[cfg(windows)]
    {
        #[repr(C)]
        struct SystemTimeWin {
            year: u16,
            month: u16,
            day_of_week: u16,
            day: u16,
            hour: u16,
            minute: u16,
            second: u16,
            milliseconds: u16,
        }
        extern "system" {
            fn GetLocalTime(lp_system_time: *mut SystemTimeWin);
        }
        let mut st = SystemTimeWin {
            year: 0,
            month: 0,
            day_of_week: 0,
            day: 0,
            hour: 0,
            minute: 0,
            second: 0,
            milliseconds: 0,
        };
        unsafe {
            GetLocalTime(&mut st);
        }
        format!(
            "{:04}-{:02}-{:02} {:02}:{:02}",
            st.year, st.month, st.day, st.hour, st.minute
        )
    }
    #[cfg(not(windows))]
    {
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        format!("unix:{secs}")
    }
}

/// 将 JSON 文本美化为缩进 2 空格的标准格式
pub fn format_json_pretty(input: &str) -> Result<String> {
    let val: serde_json::Value = serde_json::from_str(input)?;
    Ok(serde_json::to_string_pretty(&val)?)
}

/// 将 JSON 文本压缩为单行紧凑格式
pub fn minify_json(input: &str) -> Result<String> {
    let val: serde_json::Value = serde_json::from_str(input)?;
    Ok(serde_json::to_string(&val)?)
}

/// 轻量 RFC-4180 CSV/TSV 行解析（零外部依赖，完整支持引号与中文 UTF-8）
pub fn parse_delimited_rows(input: &str, delimiter: char, max_rows: usize) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = input.chars().peekable();

    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
        } else if c == '"' && field.is_empty() {
            in_quotes = true;
        } else if c == delimiter {
            row.push(std::mem::take(&mut field));
        } else if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            row.push(std::mem::take(&mut field));
            rows.push(std::mem::take(&mut row));
            if rows.len() >= max_rows {
                return rows;
            }
        } else if c == '\n' {
            row.push(std::mem::take(&mut field));
            rows.push(std::mem::take(&mut row));
            if rows.len() >= max_rows {
                return rows;
            }
        } else {
            field.push(c);
        }
    }

    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(c),
        }
    }
    out
}

/// 将 CSV / TSV 渲染为带吸顶表头与斑马纹的现代 HTML 表格预览（最多展示前 2000 行防卡顿）
pub fn render_csv_to_html(input: &str, is_tsv: bool, is_dark: bool, font_family: &str) -> String {
    let delim = if is_tsv { '\t' } else { ',' };
    let max_rows = 2000;
    let rows = parse_delimited_rows(input, delim, max_rows + 1);
    let truncated = rows.len() > max_rows;
    let display_rows = if truncated { &rows[..max_rows] } else { &rows[..] };

    let (bg, fg, muted, head_bg, stripe_bg, border) = if is_dark {
        ("#141417", "#edeff5", "#8e95a5", "#1b1d24", "#181a1f", "#2a2d37")
    } else {
        ("#faf9f6", "#1f2328", "#6e7681", "#f1f0eb", "#f5f4ef", "#e3e1d9")
    };
    let safe_font = font_family.replace('"', "").replace('\'', "");

    let mut table_html = String::new();
    if let Some((header, body)) = display_rows.split_first() {
        table_html.push_str("<thead><tr><th class='idx'>#</th>");
        for cell in header {
            table_html.push_str("<th>");
            table_html.push_str(&escape_html(cell));
            table_html.push_str("</th>");
        }
        table_html.push_str("</tr></thead><tbody>");
        for (i, r) in body.iter().enumerate() {
            table_html.push_str("<tr><td class='idx'>");
            table_html.push_str(&(i + 1).to_string());
            table_html.push_str("</td>");
            for cell in r {
                table_html.push_str("<td>");
                table_html.push_str(&escape_html(cell));
                table_html.push_str("</td>");
            }
            table_html.push_str("</tr>");
        }
        table_html.push_str("</tbody>");
    }

    let note = if truncated {
        format!("<div class='note'>文件较大，表格预览已截断展示前 {max_rows} 行。</div>")
    } else {
        String::new()
    };

    format!(
        r##"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0; padding: 14px 18px 40px;
    background: {bg}; color: {fg};
    font-family: "{safe_font}", "Microsoft YaHei", system-ui, sans-serif;
    font-size: 13.5px;
  }}
  .note {{
    margin-bottom: 10px; font-size: 12px; color: {muted};
  }}
  table {{
    border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums;
  }}
  th, td {{
    border: 1px solid {border}; padding: 6px 10px; text-align: left;
    white-space: pre-wrap; word-break: break-word;
  }}
  thead th {{
    position: sticky; top: 0; background: {head_bg}; font-weight: 600; z-index: 1;
  }}
  tbody tr:nth-child(even) {{ background: {stripe_bg}; }}
  .idx {{ color: {muted}; width: 48px; text-align: right; user-select: none; }}
</style>
</head>
<body>
  {note}
  <table>{table_html}</table>
</body>
</html>"##
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_json_format_and_minify() {
        let raw = r#"{"名称":"Stxt","版本":4}"#;
        let pretty = format_json_pretty(raw).unwrap();
        assert!(pretty.contains('\n'));
        assert!(pretty.contains("Stxt"));
        let mini = minify_json(&pretty).unwrap();
        assert!(!mini.contains('\n'));
    }

    #[test]
    fn test_csv_parse_and_render() {
        let csv = "姓名,备注\n张三,\"包含,逗号\"\n李四,正常";
        let rows = parse_delimited_rows(csv, ',', 100);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[1][1], "包含,逗号");
        let html = render_csv_to_html(csv, false, false, "Microsoft YaHei");
        assert!(html.contains("<table>"));
        assert!(html.contains("包含,逗号"));
    }
}
