use crate::encoding::{decode_bytes, encode_text, LineEnding, TextEncoding};
use anyhow::Result;
use regex::{Regex, RegexBuilder};
use ropey::Rope;
use std::ops::Range;
use std::path::Path;
use std::time::{Duration, Instant};

pub const MAX_FIND_MATCHES: usize = 10_000;

#[derive(Debug, Clone)]
struct SingleEdit {
    /// 变更起始 char 偏移（应用该步时的绳索偏移）
    char_start: usize,
    removed: String,
    inserted: String,
}

#[derive(Debug, Clone)]
struct EditOp {
    /// 按应用顺序排列的编辑步骤（撤销时逆序回滚，重做时正序重放）
    edits: Vec<SingleEdit>,
    cursor_before: usize,
    anchor_before: usize,
    cursor_after: usize,
    anchor_after: usize,
    timestamp: Instant,
}

#[derive(Debug, Clone)]
struct ImeCompositionBase {
    char_start: usize,
    removed: String,
    cursor_before: usize,
    anchor_before: usize,
}

/// 基于 ropey::Rope 的轻量文本缓冲，支持大文本零拷贝、安全中文光标、撤销/重做与编码保留。
pub struct TextDocument {
    pub rope: Rope,
    pub cursor_char: usize,
    pub anchor_char: usize,
    pub marked_range: Option<Range<usize>>,
    ime_base: Option<ImeCompositionBase>,
    pub encoding: TextEncoding,
    pub line_ending: LineEnding,
    pub dirty: bool,
    pub revision: u64,
    undo_stack: Vec<EditOp>,
    redo_stack: Vec<EditOp>,
}

impl TextDocument {
    pub fn new_empty() -> Self {
        Self {
            rope: Rope::new(),
            cursor_char: 0,
            anchor_char: 0,
            marked_range: None,
            ime_base: None,
            encoding: TextEncoding::Utf8,
            line_ending: LineEnding::Crlf,
            dirty: false,
            revision: 0,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
        }
    }

    pub fn from_bytes(bytes: &[u8], forced_encoding: Option<TextEncoding>) -> Self {
        let decoded = decode_bytes(bytes, forced_encoding);
        Self {
            rope: Rope::from_str(&decoded.text),
            cursor_char: 0,
            anchor_char: 0,
            marked_range: None,
            ime_base: None,
            encoding: decoded.encoding,
            line_ending: decoded.line_ending,
            dirty: false,
            revision: 0,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
        }
    }

    pub fn from_text(text: &str, encoding: TextEncoding, line_ending: LineEnding, dirty: bool) -> Self {
        Self {
            rope: Rope::from_str(text),
            cursor_char: 0,
            anchor_char: 0,
            marked_range: None,
            ime_base: None,
            encoding,
            line_ending,
            dirty,
            revision: if dirty { 1 } else { 0 },
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
        }
    }

    pub fn len_chars(&self) -> usize {
        self.rope.len_chars()
    }

    pub fn len_lines(&self) -> usize {
        self.rope.len_lines().max(1)
    }

    pub fn full_text(&self) -> String {
        self.rope.to_string()
    }

    /// 由外部编辑器（如富文本视图）整体同步正文，内容无变化时返回 false。
    pub fn replace_full_text(&mut self, new_text: &str) -> bool {
        let old_text = self.full_text();
        let normalized = new_text.replace("\r\n", "\n").replace('\r', "\n");
        if old_text == normalized {
            return false;
        }
        let cursor_before = self.cursor_char;
        let anchor_before = self.anchor_char;
        self.rope = Rope::from_str(&normalized);
        let max_char = self.rope.len_chars();
        self.cursor_char = self.cursor_char.min(max_char);
        self.anchor_char = self.anchor_char.min(max_char);
        self.marked_range = None;
        self.ime_base = None;
        self.dirty = true;
        self.revision = self.revision.wrapping_add(1);
        self.redo_stack.clear();

        if old_text.len() + normalized.len() <= 8 * 1024 * 1024 {
            self.push_undo_op(EditOp {
                edits: vec![SingleEdit {
                    char_start: 0,
                    removed: old_text,
                    inserted: normalized,
                }],
                cursor_before,
                anchor_before,
                cursor_after: self.cursor_char,
                anchor_after: self.anchor_char,
                timestamp: Instant::now(),
            });
        } else {
            self.undo_stack.clear();
        }
        true
    }

    /// 查找全部匹配区间（返回字符偏移 Range<usize>，不区分大小写可选，支持中文）
    pub fn find_all_matches(&self, query: &str, case_sensitive: bool) -> Vec<Range<usize>> {
        find_all_matches_in_rope(&self.rope, query, case_sensitive, MAX_FIND_MATCHES)
    }

    pub fn select_char_range(&mut self, range: Range<usize>) {
        let max_char = self.len_chars();
        self.anchor_char = range.start.min(max_char);
        self.cursor_char = range.end.min(max_char);
        self.marked_range = None;
        self.ime_base = None;
    }

    pub fn replace_all_matches(
        &mut self,
        query: &str,
        replacement: &str,
        case_sensitive: bool,
    ) -> usize {
        let matches = find_all_matches_in_rope(&self.rope, query, case_sensitive, usize::MAX);
        let count = matches.len();
        if count == 0 {
            return 0;
        }
        let normalized_rep = replacement.replace("\r\n", "\n").replace('\r', "\n");
        let cursor_before = self.cursor_char;
        let anchor_before = self.anchor_char;
        let mut edits = Vec::with_capacity(count);
        for r in matches.into_iter().rev() {
            let removed = self.rope.slice(r.clone()).to_string();
            self.rope.remove(r.clone());
            self.rope.insert(r.start, &normalized_rep);
            edits.push(SingleEdit {
                char_start: r.start,
                removed,
                inserted: normalized_rep.clone(),
            });
        }
        let max_char = self.len_chars();
        self.cursor_char = self.cursor_char.min(max_char);
        self.anchor_char = self.cursor_char;
        self.marked_range = None;
        self.ime_base = None;
        self.dirty = true;
        self.revision = self.revision.wrapping_add(1);
        self.redo_stack.clear();
        self.push_undo_op(EditOp {
            edits,
            cursor_before,
            anchor_before,
            cursor_after: self.cursor_char,
            anchor_after: self.anchor_char,
            timestamp: Instant::now(),
        });
        count
    }

    /// 正则替换全部匹配，支持 `$1` / `${name}` 捕获组展开；所有替换合并为一条撤销记录。
    pub fn replace_all_regex(
        &mut self,
        pattern: &str,
        replacement: &str,
        case_sensitive: bool,
    ) -> Result<usize> {
        let re = build_find_regex(pattern, case_sensitive).map_err(anyhow::Error::msg)?;
        let text = self.full_text();
        let mut replacements: Vec<(Range<usize>, String)> = Vec::new();
        for m in re.find_iter(&text) {
            let Some(caps) = re.captures_at(&text, m.start()) else {
                continue;
            };
            let Some(whole) = caps.get(0) else {
                continue;
            };
            if whole.start() != m.start() || whole.end() != m.end() {
                continue;
            }
            let mut expanded = String::new();
            caps.expand(replacement, &mut expanded);
            replacements.push((
                self.rope.byte_to_char(m.start())..self.rope.byte_to_char(m.end()),
                expanded,
            ));
        }
        if replacements.is_empty() {
            return Ok(0);
        }

        let count = replacements.len();
        let cursor_before = self.cursor_char;
        let anchor_before = self.anchor_char;
        let mut edits = Vec::with_capacity(count);
        for (range, rep) in replacements.into_iter().rev() {
            let removed = self.rope.slice(range.clone()).to_string();
            self.rope.remove(range.clone());
            self.rope.insert(range.start, &rep);
            edits.push(SingleEdit {
                char_start: range.start,
                removed,
                inserted: rep,
            });
        }
        self.cursor_char = self.cursor_char.min(self.len_chars());
        self.anchor_char = self.cursor_char;
        self.marked_range = None;
        self.ime_base = None;
        self.dirty = true;
        self.revision = self.revision.wrapping_add(1);
        self.redo_stack.clear();
        let cursor_after = self.cursor_char;
        let anchor_after = self.anchor_char;
        self.push_undo_op(EditOp {
            edits,
            cursor_before,
            anchor_before,
            cursor_after,
            anchor_after,
            timestamp: Instant::now(),
        });
        Ok(count)
    }

    /// 用正则替换当前匹配（保留捕获组展开）。
    pub fn replace_regex_at(
        &mut self,
        range: Range<usize>,
        pattern: &str,
        replacement: &str,
        case_sensitive: bool,
    ) -> Result<bool> {
        let re = build_find_regex(pattern, case_sensitive).map_err(anyhow::Error::msg)?;
        let text = self.full_text();
        let start = range.start.min(self.len_chars());
        let end = range.end.min(self.len_chars()).max(start);
        let start_byte = self.rope.char_to_byte(start);
        let Some(caps) = re.captures_at(&text, start_byte) else {
            return Ok(false);
        };
        let Some(whole) = caps.get(0) else {
            return Ok(false);
        };
        if whole.start() != start_byte || self.rope.byte_to_char(whole.end()) != end {
            return Ok(false);
        }
        let mut expanded = String::new();
        caps.expand(replacement, &mut expanded);
        self.replace_char_range(start..end, &expanded, true);
        Ok(true)
    }

    pub fn save_to_path(&mut self, path: &Path) -> Result<()> {
        let text = self.full_text();
        let bytes = encode_text(&text, self.encoding, self.line_ending)?;
        // 原子写入（先写临时文件再替换），降低断电损坏风险
        let tmp_path = path.with_extension("Stxt_tmp");
        if std::fs::write(&tmp_path, &bytes).is_ok() {
            if std::fs::rename(&tmp_path, path).is_err() {
                std::fs::write(path, &bytes)?;
                let _ = std::fs::remove_file(&tmp_path);
            }
        } else {
            std::fs::write(path, &bytes)?;
        }
        self.dirty = false;
        Ok(())
    }

    pub fn selection_range(&self) -> Range<usize> {
        let a = self.anchor_char.min(self.len_chars());
        let b = self.cursor_char.min(self.len_chars());
        if a <= b { a..b } else { b..a }
    }

    pub fn has_selection(&self) -> bool {
        self.anchor_char != self.cursor_char
    }

    pub fn selected_text(&self) -> String {
        let r = self.selection_range();
        if r.is_empty() {
            String::new()
        } else {
            self.rope.slice(r).to_string()
        }
    }

    /// 返回 (1-based 行号, 1-based 列号)
    pub fn cursor_line_col(&self) -> (usize, usize) {
        let c = self.cursor_char.min(self.len_chars());
        let line = self.rope.char_to_line(c);
        let line_start = self.rope.line_to_char(line);
        (line + 1, c - line_start + 1)
    }

    /// 获取某一行的纯文本（不含末尾 \n）
    pub fn line_text(&self, line_idx: usize) -> String {
        if line_idx >= self.rope.len_lines() {
            return String::new();
        }
        let mut s = self.rope.line(line_idx).to_string();
        if s.ends_with('\n') {
            s.pop();
        }
        if s.ends_with('\r') {
            s.pop();
        }
        s
    }

    /// 获取某一行不含换行符的字符数
    pub fn line_len_chars(&self, line_idx: usize) -> usize {
        if line_idx >= self.rope.len_lines() {
            return 0;
        }
        let slice = self.rope.line(line_idx);
        let mut len = slice.len_chars();
        if len > 0 && slice.char(len - 1) == '\n' {
            len -= 1;
        }
        if len > 0 && slice.char(len - 1) == '\r' {
            len -= 1;
        }
        len
    }

    pub fn set_cursor(&mut self, char_idx: usize, keep_anchor: bool) {
        let clamped = char_idx.min(self.len_chars());
        self.cursor_char = clamped;
        if !keep_anchor {
            self.anchor_char = clamped;
        }
        self.marked_range = None;
    }

    pub fn select_all(&mut self) {
        self.anchor_char = 0;
        self.cursor_char = self.len_chars();
        self.marked_range = None;
    }

    pub fn move_left(&mut self, select: bool) {
        if !select && self.has_selection() {
            let start = self.selection_range().start;
            self.set_cursor(start, false);
            return;
        }
        let next = self.cursor_char.saturating_sub(1);
        self.set_cursor(next, select);
    }

    pub fn move_right(&mut self, select: bool) {
        if !select && self.has_selection() {
            let end = self.selection_range().end;
            self.set_cursor(end, false);
            return;
        }
        let next = (self.cursor_char + 1).min(self.len_chars());
        self.set_cursor(next, select);
    }

    pub fn move_up(&mut self, select: bool) {
        let line = self.rope.char_to_line(self.cursor_char.min(self.len_chars()));
        if line == 0 {
            self.set_cursor(0, select);
            return;
        }
        let col = self.cursor_char - self.rope.line_to_char(line);
        let target_line = line - 1;
        let target_col = col.min(self.line_len_chars(target_line));
        let target = self.rope.line_to_char(target_line) + target_col;
        self.set_cursor(target, select);
    }

    pub fn move_down(&mut self, select: bool) {
        let line = self.rope.char_to_line(self.cursor_char.min(self.len_chars()));
        if line + 1 >= self.len_lines() {
            self.set_cursor(self.len_chars(), select);
            return;
        }
        let col = self.cursor_char - self.rope.line_to_char(line);
        let target_line = line + 1;
        let target_col = col.min(self.line_len_chars(target_line));
        let target = self.rope.line_to_char(target_line) + target_col;
        self.set_cursor(target, select);
    }

    pub fn move_home(&mut self, select: bool) {
        let line = self.rope.char_to_line(self.cursor_char.min(self.len_chars()));
        let start = self.rope.line_to_char(line);
        self.set_cursor(start, select);
    }

    pub fn move_end(&mut self, select: bool) {
        let line = self.rope.char_to_line(self.cursor_char.min(self.len_chars()));
        let end = self.rope.line_to_char(line) + self.line_len_chars(line);
        self.set_cursor(end, select);
    }

    pub fn move_lines(&mut self, delta: isize, select: bool) {
        let line = self.rope.char_to_line(self.cursor_char.min(self.len_chars()));
        let col = self.cursor_char - self.rope.line_to_char(line);
        let max_line = self.len_lines().saturating_sub(1);
        let target_line = if delta < 0 {
            line.saturating_sub(delta.unsigned_abs())
        } else {
            (line + delta as usize).min(max_line)
        };
        let target_col = col.min(self.line_len_chars(target_line));
        let target = self.rope.line_to_char(target_line) + target_col;
        self.set_cursor(target, select);
    }

    fn is_word_char(c: char) -> bool {
        c.is_alphanumeric() || c == '_'
    }

    /// 按词向左移动；空白先跳过，再跳过一整段词字符。
    pub fn move_word_left(&mut self, select: bool) {
        let mut i = self.cursor_char.min(self.len_chars());
        if i == 0 {
            self.set_cursor(0, select);
            return;
        }
        while i > 0 && self.rope.char(i - 1).is_whitespace() {
            i -= 1;
        }
        if i > 0 {
            if Self::is_word_char(self.rope.char(i - 1)) {
                while i > 0 && Self::is_word_char(self.rope.char(i - 1)) {
                    i -= 1;
                }
            } else {
                i -= 1;
            }
        }
        self.set_cursor(i, select);
    }

    /// 按词向右移动。
    pub fn move_word_right(&mut self, select: bool) {
        let len = self.len_chars();
        let mut i = self.cursor_char.min(len);
        while i < len && self.rope.char(i).is_whitespace() {
            i += 1;
        }
        if i < len {
            if Self::is_word_char(self.rope.char(i)) {
                while i < len && Self::is_word_char(self.rope.char(i)) {
                    i += 1;
                }
            } else {
                i += 1;
            }
        }
        self.set_cursor(i, select);
    }

    pub fn move_doc_start(&mut self, select: bool) {
        self.set_cursor(0, select);
    }

    pub fn move_doc_end(&mut self, select: bool) {
        let end = self.len_chars();
        self.set_cursor(end, select);
    }

    /// 对当前行或选区覆盖的行做缩进/反缩进，所有行的修改合并为一条撤销记录。
    pub fn indent_selection(&mut self, outdent: bool) -> bool {
        let len = self.len_chars();
        let sel = self.selection_range();
        let start_line = self.rope.char_to_line(sel.start.min(len));
        let mut end_line = self.rope.char_to_line(sel.end.min(len));
        if sel.end > sel.start
            && end_line > start_line
            && sel.end == self.rope.line_to_char(end_line)
        {
            end_line -= 1;
        }

        let cursor_before = self.cursor_char;
        let anchor_before = self.anchor_char;
        let cursor_line = self.rope.char_to_line(cursor_before.min(len));
        let anchor_line = self.rope.char_to_line(anchor_before.min(len));
        let cursor_col = cursor_before.saturating_sub(self.rope.line_to_char(cursor_line));
        let anchor_col = anchor_before.saturating_sub(self.rope.line_to_char(anchor_line));

        let mut edits: Vec<SingleEdit> = Vec::new();
        let mut deltas: Vec<(usize, isize)> = Vec::new();

        for line in (start_line..=end_line).rev() {
            let line_start = self.rope.line_to_char(line);
            if outdent {
                let text = self.line_text(line);
                let remove_chars = if text.starts_with('\t') {
                    1
                } else {
                    text.chars().take_while(|c| *c == ' ').take(4).count()
                };
                if remove_chars > 0 {
                    let removed = self
                        .rope
                        .slice(line_start..line_start + remove_chars)
                        .to_string();
                    self.rope.remove(line_start..line_start + remove_chars);
                    edits.push(SingleEdit {
                        char_start: line_start,
                        removed,
                        inserted: String::new(),
                    });
                    deltas.push((line, -(remove_chars as isize)));
                }
            } else {
                const INDENT: &str = "    ";
                self.rope.insert(line_start, INDENT);
                edits.push(SingleEdit {
                    char_start: line_start,
                    removed: String::new(),
                    inserted: INDENT.to_string(),
                });
                deltas.push((line, INDENT.chars().count() as isize));
            }
        }

        if edits.is_empty() {
            return false;
        }

        let adjust_col = |line: usize, col: usize| -> usize {
            let delta = deltas
                .iter()
                .find(|(l, _)| *l == line)
                .map(|(_, d)| *d)
                .unwrap_or(0);
            (col as isize + delta).max(0) as usize
        };

        self.cursor_char = self.rope.line_to_char(cursor_line) + adjust_col(cursor_line, cursor_col);
        self.anchor_char = self.rope.line_to_char(anchor_line) + adjust_col(anchor_line, anchor_col);
        self.cursor_char = self.cursor_char.min(self.len_chars());
        self.anchor_char = self.anchor_char.min(self.len_chars());
        self.marked_range = None;
        self.ime_base = None;
        self.dirty = true;
        self.revision = self.revision.wrapping_add(1);
        self.redo_stack.clear();
        let cursor_after = self.cursor_char;
        let anchor_after = self.anchor_char;
        self.push_undo_op(EditOp {
            edits,
            cursor_before,
            anchor_before,
            cursor_after,
            anchor_after,
            timestamp: Instant::now(),
        });
        true
    }

    /// 核心编辑入口：替换指定 char 范围并压入撤销栈
    pub fn replace_char_range(&mut self, range: Range<usize>, text: &str, record_undo: bool) {
        let len = self.len_chars();
        let start = range.start.min(len);
        let end = range.end.min(len).max(start);
        let normalized = text.replace("\r\n", "\n").replace('\r', "\n");

        let removed = if start < end {
            self.rope.slice(start..end).to_string()
        } else {
            String::new()
        };

        if removed.is_empty() && normalized.is_empty() {
            return;
        }

        let cursor_before = self.cursor_char;
        let anchor_before = self.anchor_char;

        if start < end {
            self.rope.remove(start..end);
        }
        if !normalized.is_empty() {
            self.rope.insert(start, &normalized);
        }

        let inserted_chars = normalized.chars().count();
        let new_cursor = start + inserted_chars;
        self.cursor_char = new_cursor;
        self.anchor_char = new_cursor;
        self.dirty = true;
        self.revision = self.revision.wrapping_add(1);

        if record_undo {
            let now = Instant::now();
            self.redo_stack.clear();

            // 合并 400ms 内的连续单字符输入，使 Ctrl+Z 体验自然
            let merged = if let Some(last) = self.undo_stack.last_mut() {
                let within_window = now.duration_since(last.timestamp) < Duration::from_millis(400);
                if within_window && last.edits.len() == 1 {
                    let single = &mut last.edits[0];
                    if single.removed.is_empty()
                        && removed.is_empty()
                        && !normalized.contains('\n')
                        && !single.inserted.contains('\n')
                        && last.cursor_after == start
                        && inserted_chars <= 4
                    {
                        single.inserted.push_str(&normalized);
                        last.cursor_after = new_cursor;
                        last.anchor_after = new_cursor;
                        last.timestamp = now;
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            } else {
                false
            };

            if !merged {
                self.push_undo_op(EditOp {
                    edits: vec![SingleEdit {
                        char_start: start,
                        removed,
                        inserted: normalized,
                    }],
                    cursor_before,
                    anchor_before,
                    cursor_after: new_cursor,
                    anchor_after: new_cursor,
                    timestamp: now,
                });
            }
        }
    }

    fn push_undo_op(&mut self, op: EditOp) {
        self.undo_stack.push(op);
        if self.undo_stack.len() > 2000 {
            self.undo_stack.remove(0);
        }
    }

    /// IME 组合输入过程（preedit）：首步记录原始选区与被覆盖文本，后续中间态不入撤销栈。
    pub fn update_ime_preedit(&mut self, range: Range<usize>, new_text: &str) {
        let len = self.len_chars();
        let start = range.start.min(len);
        let end = range.end.min(len).max(start);
        if self.ime_base.is_none() {
            let removed = if start < end {
                self.rope.slice(start..end).to_string()
            } else {
                String::new()
            };
            self.ime_base = Some(ImeCompositionBase {
                char_start: start,
                removed,
                cursor_before: self.cursor_char,
                anchor_before: self.anchor_char,
            });
        }
        self.replace_char_range(start..end, new_text, false);
        let new_chars = new_text.replace("\r\n", "\n").replace('\r', "\n").chars().count();
        self.marked_range = if new_chars > 0 {
            Some(start..start + new_chars)
        } else {
            None
        };
    }

    /// IME 确认上屏（或非 IME 直接替换）：将整个组合事务合并为单条撤销记录。
    pub fn commit_ime_text(&mut self, range: Range<usize>, new_text: &str) {
        self.marked_range = None;
        if let Some(base) = self.ime_base.take() {
            self.replace_char_range(range.clone(), new_text, false);
            let normalized = new_text.replace("\r\n", "\n").replace('\r', "\n");
            if base.removed != normalized && range.start == base.char_start {
                self.redo_stack.clear();
                self.push_undo_op(EditOp {
                    edits: vec![SingleEdit {
                        char_start: base.char_start,
                        removed: base.removed,
                        inserted: normalized,
                    }],
                    cursor_before: base.cursor_before,
                    anchor_before: base.anchor_before,
                    cursor_after: self.cursor_char,
                    anchor_after: self.anchor_char,
                    timestamp: Instant::now(),
                });
            }
        } else {
            self.replace_char_range(range, new_text, true);
        }
    }

    pub fn insert_text(&mut self, text: &str) {
        self.ime_base = None;
        let range = self
            .marked_range
            .take()
            .unwrap_or_else(|| self.selection_range());
        self.replace_char_range(range, text, true);
    }

    pub fn backspace(&mut self) {
        self.ime_base = None;
        if self.has_selection() {
            let r = self.selection_range();
            self.replace_char_range(r, "", true);
        } else if self.cursor_char > 0 {
            let start = self.cursor_char - 1;
            let end = self.cursor_char;
            self.replace_char_range(start..end, "", true);
        }
    }

    pub fn delete_forward(&mut self) {
        self.ime_base = None;
        if self.has_selection() {
            let r = self.selection_range();
            self.replace_char_range(r, "", true);
        } else if self.cursor_char < self.len_chars() {
            let start = self.cursor_char;
            let end = self.cursor_char + 1;
            self.replace_char_range(start..end, "", true);
        }
    }

    pub fn undo(&mut self) -> bool {
        let Some(op) = self.undo_stack.pop() else {
            return false;
        };
        self.marked_range = None;
        self.ime_base = None;
        for step in op.edits.iter().rev() {
            let inserted_chars = step.inserted.chars().count();
            let end = (step.char_start + inserted_chars).min(self.len_chars());
            if step.char_start < end {
                self.rope.remove(step.char_start..end);
            }
            if !step.removed.is_empty() {
                self.rope.insert(step.char_start, &step.removed);
            }
        }
        self.cursor_char = op.cursor_before.min(self.len_chars());
        self.anchor_char = op.anchor_before.min(self.len_chars());
        self.dirty = true;
        self.revision = self.revision.wrapping_add(1);
        self.redo_stack.push(op);
        true
    }

    pub fn redo(&mut self) -> bool {
        let Some(op) = self.redo_stack.pop() else {
            return false;
        };
        self.marked_range = None;
        self.ime_base = None;
        for step in &op.edits {
            let removed_chars = step.removed.chars().count();
            let end = (step.char_start + removed_chars).min(self.len_chars());
            if step.char_start < end {
                self.rope.remove(step.char_start..end);
            }
            if !step.inserted.is_empty() {
                self.rope.insert(step.char_start, &step.inserted);
            }
        }
        self.cursor_char = op.cursor_after.min(self.len_chars());
        self.anchor_char = op.anchor_after.min(self.len_chars());
        self.dirty = true;
        self.revision = self.revision.wrapping_add(1);
        self.undo_stack.push(op);
        true
    }

    /// 轻量文本查找（从当前光标之后循环查找，命中后自动选中）
    #[allow(dead_code)]
    pub fn find_next(&mut self, query: &str) -> bool {
        if query.is_empty() {
            return false;
        }
        let full = self.full_text();
        let query_lower = query.to_lowercase();
        let full_lower = full.to_lowercase();
        let cur_byte = self.rope.char_to_byte(self.cursor_char.min(self.len_chars()));

        // 注意：to_lowercase 可能改变字节长度，这里按字符安全方式定位（简单可靠）
        if let Some(byte_pos) = full[cur_byte..].find(query) {
            let abs_byte = cur_byte + byte_pos;
            let start_char = self.rope.byte_to_char(abs_byte);
            let end_char = self.rope.byte_to_char(abs_byte + query.len());
            self.anchor_char = start_char;
            self.cursor_char = end_char;
            return true;
        }
        if let Some(byte_pos) = full.find(query) {
            let start_char = self.rope.byte_to_char(byte_pos);
            let end_char = self.rope.byte_to_char(byte_pos + query.len());
            self.anchor_char = start_char;
            self.cursor_char = end_char;
            return true;
        }
        // 大小写不敏感兜底
        if full_lower.len() == full.len() {
            if let Some(byte_pos) = full_lower[cur_byte..].find(&query_lower) {
                let abs_byte = cur_byte + byte_pos;
                let start_char = self.rope.byte_to_char(abs_byte);
                let end_char = self.rope.byte_to_char(abs_byte + query_lower.len());
                self.anchor_char = start_char;
                self.cursor_char = end_char;
                return true;
            }
            if let Some(byte_pos) = full_lower.find(&query_lower) {
                let start_char = self.rope.byte_to_char(byte_pos);
                let end_char = self.rope.byte_to_char(byte_pos + query_lower.len());
                self.anchor_char = start_char;
                self.cursor_char = end_char;
                return true;
            }
        }
        false
    }

    #[allow(dead_code)]
    pub fn can_undo(&self) -> bool {
        !self.undo_stack.is_empty()
    }

    #[allow(dead_code)]
    pub fn can_redo(&self) -> bool {
        !self.redo_stack.is_empty()
    }
}

fn is_ascii_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn build_find_regex(pattern: &str, case_sensitive: bool) -> std::result::Result<Regex, String> {
    RegexBuilder::new(pattern)
        .case_insensitive(!case_sensitive)
        .multi_line(true)
        .build()
        .map_err(|e| e.to_string())
}

/// 支持全词/正则的查找入口；正则语法错误以 Err 返回给 UI 显示。
pub fn find_matches_in_rope(
    rope: &Rope,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    use_regex: bool,
    max_matches: usize,
) -> std::result::Result<Vec<Range<usize>>, String> {
    if query.is_empty() || max_matches == 0 {
        return Ok(Vec::new());
    }
    if use_regex {
        let re = build_find_regex(query, case_sensitive)?;
        let text = rope.to_string();
        let mut results = Vec::new();
        for m in re.find_iter(&text) {
            if results.len() >= max_matches {
                break;
            }
            results.push(rope.byte_to_char(m.start())..rope.byte_to_char(m.end()));
        }
        return Ok(results);
    }

    let matches = find_all_matches_in_rope(rope, query, case_sensitive, max_matches);
    if !whole_word {
        return Ok(matches);
    }

    let check_start = query.chars().next().map(is_ascii_word_char).unwrap_or(false);
    let check_end = query.chars().last().map(is_ascii_word_char).unwrap_or(false);
    let len = rope.len_chars();
    Ok(matches
        .into_iter()
        .filter(|r| {
            let start_ok = !check_start || r.start == 0 || !is_ascii_word_char(rope.char(r.start - 1));
            let end_ok = !check_end || r.end >= len || !is_ascii_word_char(rope.char(r.end));
            start_ok && end_ok
        })
        .collect())
}

/// 在 Rope 上查找全部匹配区间（支持结果上限，供前台与后台线程复用）
pub fn find_all_matches_in_rope(
    rope: &Rope,
    query: &str,
    case_sensitive: bool,
    max_matches: usize,
) -> Vec<Range<usize>> {
    if query.is_empty() || max_matches == 0 {
        return Vec::new();
    }
    let text = rope.to_string();
    let mut results = Vec::new();
    if case_sensitive {
        let mut byte_pos = 0usize;
        while results.len() < max_matches {
            let Some(rel) = text[byte_pos..].find(query) else {
                break;
            };
            let start_byte = byte_pos + rel;
            let end_byte = start_byte + query.len();
            let start_char = rope.byte_to_char(start_byte);
            let end_char = rope.byte_to_char(end_byte);
            results.push(start_char..end_char);
            byte_pos = end_byte;
        }
    } else if query.is_ascii() {
        let hay = text.as_bytes();
        let needle = query.as_bytes();
        let mut i = 0usize;
        while i + needle.len() <= hay.len() && results.len() < max_matches {
            if hay[i..i + needle.len()].eq_ignore_ascii_case(needle) {
                let start_char = rope.byte_to_char(i);
                let end_char = rope.byte_to_char(i + needle.len());
                results.push(start_char..end_char);
                i += needle.len();
            } else {
                i += 1;
            }
        }
    } else {
        let needle: Vec<char> = query
            .chars()
            .map(|c| c.to_lowercase().next().unwrap_or(c))
            .collect();
        if needle.is_empty() {
            return results;
        }
        let hay_lower: Vec<char> = text
            .chars()
            .map(|c| c.to_lowercase().next().unwrap_or(c))
            .collect();
        let mut i = 0usize;
        while i + needle.len() <= hay_lower.len() && results.len() < max_matches {
            if hay_lower[i..i + needle.len()] == needle[..] {
                results.push(i..i + needle.len());
                i += needle.len();
            } else {
                i += 1;
            }
        }
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_edit_undo_redo_chinese() {
        let mut doc = TextDocument::new_empty();
        doc.insert_text("细柳公园");
        // 强制断开合并窗口，用换行测试独立撤销步
        doc.insert_text("\n移交报告");
        assert_eq!(doc.full_text(), "细柳公园\n移交报告");
        assert_eq!(doc.cursor_line_col(), (2, 5));

        assert!(doc.undo());
        assert_eq!(doc.full_text(), "细柳公园");
        assert!(doc.redo());
        assert_eq!(doc.full_text(), "细柳公园\n移交报告");

        doc.backspace();
        assert_eq!(doc.full_text(), "细柳公园\n移交报");
        assert!(doc.undo());
        assert_eq!(doc.full_text(), "细柳公园\n移交报告");
    }

    #[test]
    fn test_ime_composition_single_undo_preserves_selection() {
        let mut doc = TextDocument::from_text("hello world", TextEncoding::Utf8, LineEnding::Lf, false);
        doc.select_char_range(0..5);
        doc.update_ime_preedit(0..5, "ni");
        doc.update_ime_preedit(0..2, "nihao");
        doc.commit_ime_text(0..5, "你好");
        assert_eq!(doc.full_text(), "你好 world");

        assert!(doc.undo());
        assert_eq!(doc.full_text(), "hello world");
        assert!(doc.redo());
        assert_eq!(doc.full_text(), "你好 world");
    }

    #[test]
    fn test_replace_all_and_replace_full_text_undo_redo() {
        let mut doc = TextDocument::from_text("foo bar foo baz foo", TextEncoding::Utf8, LineEnding::Lf, false);
        let count = doc.replace_all_matches("foo", "quux", true);
        assert_eq!(count, 3);
        assert_eq!(doc.full_text(), "quux bar quux baz quux");

        assert!(doc.undo());
        assert_eq!(doc.full_text(), "foo bar foo baz foo");
        assert!(doc.redo());
        assert_eq!(doc.full_text(), "quux bar quux baz quux");

        assert!(doc.replace_full_text("completely new"));
        assert_eq!(doc.full_text(), "completely new");
        assert!(doc.undo());
        assert_eq!(doc.full_text(), "quux bar quux baz quux");
    }

    #[test]
    fn test_save_and_reopen_utf8_and_gbk() {
        let tmp = std::env::temp_dir().join("Stxt_test_doc_gbk.txt");
        let mut doc = TextDocument::from_text(
            "第一行：细柳公园\n第二行：验收合格",
            TextEncoding::Gbk,
            LineEnding::Crlf,
            true,
        );
        doc.save_to_path(&tmp).unwrap();
        assert!(!doc.dirty);

        let bytes = std::fs::read(&tmp).unwrap();
        let reopened = TextDocument::from_bytes(&bytes, None);
        assert!(matches!(
            reopened.encoding,
            TextEncoding::Gbk | TextEncoding::Gb18030
        ));
        assert_eq!(reopened.line_ending, LineEnding::Crlf);
        assert_eq!(reopened.full_text(), "第一行：细柳公园\n第二行：验收合格");
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn test_word_navigation() {
        let mut doc = TextDocument::from_text(
            "hello world_1 中文",
            TextEncoding::Utf8,
            LineEnding::Lf,
            false,
        );
        doc.set_cursor(doc.len_chars(), false);
        doc.move_word_left(false);
        assert_eq!(doc.cursor_char, 14);
        doc.move_word_left(false);
        assert_eq!(doc.cursor_char, 6);
        doc.move_word_left(false);
        assert_eq!(doc.cursor_char, 0);

        doc.move_word_right(false);
        assert_eq!(doc.cursor_char, 5);
        doc.move_word_right(false);
        assert_eq!(doc.cursor_char, 13);
        doc.move_word_right(false);
        assert_eq!(doc.cursor_char, 16);
    }

    #[test]
    fn test_indent_selection_and_undo() {
        let mut doc =
            TextDocument::from_text("alpha\nbeta\ngamma", TextEncoding::Utf8, LineEnding::Lf, false);
        doc.select_char_range(0..10);
        assert!(doc.indent_selection(false));
        assert_eq!(doc.full_text(), "    alpha\n    beta\ngamma");
        assert!(doc.undo());
        assert_eq!(doc.full_text(), "alpha\nbeta\ngamma");

        doc.select_char_range(0..10);
        assert!(doc.indent_selection(false));
        doc.select_char_range(0..doc.len_chars());
        assert!(doc.indent_selection(true));
        assert_eq!(doc.full_text(), "alpha\nbeta\ngamma");
        assert!(doc.undo());
        assert_eq!(doc.full_text(), "    alpha\n    beta\ngamma");
    }

    #[test]
    fn test_find_whole_word_and_regex() {
        let rope = Rope::from_str("foo foobar foo_bar foo");
        let matches = find_matches_in_rope(&rope, "foo", true, true, false, 100).unwrap();
        assert_eq!(matches.len(), 2);
        assert_eq!(rope.slice(matches[0].clone()).to_string(), "foo");

        let matches = find_matches_in_rope(&rope, r"f(o+)", true, false, true, 100).unwrap();
        assert_eq!(matches.len(), 4);
        assert_eq!(rope.slice(matches[3].clone()).to_string(), "foo");

        assert!(find_matches_in_rope(&rope, "(", true, false, true, 100).is_err());
    }

    #[test]
    fn test_regex_replace_and_undo() {
        let mut doc = TextDocument::from_text(
            "john-doe jane-roe",
            TextEncoding::Utf8,
            LineEnding::Lf,
            false,
        );
        let count = doc
            .replace_all_regex(r"(\w+)-(\w+)", "$2 $1", true)
            .unwrap();
        assert_eq!(count, 2);
        assert_eq!(doc.full_text(), "doe john roe jane");
        assert!(doc.undo());
        assert_eq!(doc.full_text(), "john-doe jane-roe");

        let range = 0..8;
        assert!(doc
            .replace_regex_at(range, r"(\w+)-(\w+)", "$2 $1", true)
            .unwrap());
        assert_eq!(doc.full_text(), "doe john jane-roe");
    }
}
