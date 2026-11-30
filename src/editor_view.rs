use crate::document::TextDocument;
use crate::theme::ThemePalette;
use gpui::{
    actions, div, fill, point, prelude::*, px, relative, size, App, Bounds, ClipboardItem, Context,
    CursorStyle, Element, ElementId, ElementInputHandler, Entity, EntityInputHandler, EventEmitter,
    FocusHandle, Focusable, GlobalElementId, KeyBinding, LayoutId, MouseButton, MouseDownEvent,
    MouseMoveEvent, MouseUpEvent, PaintQuad, Pixels, Point, ScrollDelta, ScrollWheelEvent,
    ShapedLine, SharedString, Style, TextRun, UTF16Selection, UnderlineStyle, Window,
};
use std::ops::Range;

actions!(
    Stxt_editor,
    [
        EditorBackspace,
        EditorDelete,
        EditorEnter,
        EditorTab,
        EditorLeft,
        EditorRight,
        EditorUp,
        EditorDown,
        EditorSelectLeft,
        EditorSelectRight,
        EditorSelectUp,
        EditorSelectDown,
        EditorHome,
        EditorEnd,
        EditorSelectHome,
        EditorSelectEnd,
        EditorPageUp,
        EditorPageDown,
        EditorSelectAll,
        EditorCopy,
        EditorCut,
        EditorPaste,
        EditorUndo,
        EditorRedo,
        EditorShiftTab,
        EditorWordLeft,
        EditorWordRight,
        EditorSelectWordLeft,
        EditorSelectWordRight,
        EditorDocStart,
        EditorDocEnd,
        EditorSelectDocStart,
        EditorSelectDocEnd,
    ]
);

pub fn register_editor_keybindings(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("backspace", EditorBackspace, Some("StxtEditor")),
        KeyBinding::new("delete", EditorDelete, Some("StxtEditor")),
        KeyBinding::new("enter", EditorEnter, Some("StxtEditor")),
        KeyBinding::new("tab", EditorTab, Some("StxtEditor")),
        KeyBinding::new("left", EditorLeft, Some("StxtEditor")),
        KeyBinding::new("right", EditorRight, Some("StxtEditor")),
        KeyBinding::new("up", EditorUp, Some("StxtEditor")),
        KeyBinding::new("down", EditorDown, Some("StxtEditor")),
        KeyBinding::new("shift-left", EditorSelectLeft, Some("StxtEditor")),
        KeyBinding::new("shift-right", EditorSelectRight, Some("StxtEditor")),
        KeyBinding::new("shift-up", EditorSelectUp, Some("StxtEditor")),
        KeyBinding::new("shift-down", EditorSelectDown, Some("StxtEditor")),
        KeyBinding::new("home", EditorHome, Some("StxtEditor")),
        KeyBinding::new("end", EditorEnd, Some("StxtEditor")),
        KeyBinding::new("shift-home", EditorSelectHome, Some("StxtEditor")),
        KeyBinding::new("shift-end", EditorSelectEnd, Some("StxtEditor")),
        KeyBinding::new("pageup", EditorPageUp, Some("StxtEditor")),
        KeyBinding::new("pagedown", EditorPageDown, Some("StxtEditor")),
        KeyBinding::new("ctrl-a", EditorSelectAll, Some("StxtEditor")),
        KeyBinding::new("ctrl-c", EditorCopy, Some("StxtEditor")),
        KeyBinding::new("ctrl-x", EditorCut, Some("StxtEditor")),
        KeyBinding::new("ctrl-v", EditorPaste, Some("StxtEditor")),
        KeyBinding::new("ctrl-z", EditorUndo, Some("StxtEditor")),
        KeyBinding::new("ctrl-y", EditorRedo, Some("StxtEditor")),
        KeyBinding::new("ctrl-shift-z", EditorRedo, Some("StxtEditor")),
        KeyBinding::new("shift-tab", EditorShiftTab, Some("StxtEditor")),
        KeyBinding::new("ctrl-left", EditorWordLeft, Some("StxtEditor")),
        KeyBinding::new("ctrl-right", EditorWordRight, Some("StxtEditor")),
        KeyBinding::new("ctrl-shift-left", EditorSelectWordLeft, Some("StxtEditor")),
        KeyBinding::new("ctrl-shift-right", EditorSelectWordRight, Some("StxtEditor")),
        KeyBinding::new("ctrl-home", EditorDocStart, Some("StxtEditor")),
        KeyBinding::new("ctrl-end", EditorDocEnd, Some("StxtEditor")),
        KeyBinding::new("ctrl-shift-home", EditorSelectDocStart, Some("StxtEditor")),
        KeyBinding::new("ctrl-shift-end", EditorSelectDocEnd, Some("StxtEditor")),
    ]);
}

#[derive(Debug, Clone)]
pub enum EditorEvent {
    ContentChanged,
    CursorChanged,
    ContextMenu(Point<Pixels>),
}

struct CachedVisibleLine {
    line_start_char: usize,
    text: String,
    shaped: ShapedLine,
    top_y: Pixels,
}

pub struct EditorView {
    pub doc: TextDocument,
    pub focus_handle: FocusHandle,
    pub scroll_line: usize,
    pub font_family: SharedString,
    pub font_size: f32,
    pub palette: ThemePalette,
    is_selecting: bool,
    visible_lines_capacity: usize,
    last_bounds: Option<Bounds<Pixels>>,
    last_gutter_width: Pixels,
    last_line_height: Pixels,
    last_visible: Vec<CachedVisibleLine>,
}

impl EventEmitter<EditorEvent> for EditorView {}

impl Focusable for EditorView {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl EditorView {
    pub fn new(
        doc: TextDocument,
        font_family: SharedString,
        font_size: f32,
        palette: ThemePalette,
        cx: &mut Context<Self>,
    ) -> Self {
        Self {
            doc,
            focus_handle: cx.focus_handle(),
            scroll_line: 0,
            font_family,
            font_size,
            palette,
            is_selecting: false,
            visible_lines_capacity: 30,
            last_bounds: None,
            last_gutter_width: px(52.0),
            last_line_height: px((font_size * 1.65).round()),
            last_visible: Vec::new(),
        }
    }

    pub fn set_appearance(&mut self, font_family: SharedString, font_size: f32, palette: ThemePalette) {
        self.font_family = font_family;
        self.font_size = font_size;
        self.palette = palette;
    }

    pub fn ensure_cursor_visible(&mut self) {
        let (line_1based, _) = self.doc.cursor_line_col();
        let line_idx = line_1based.saturating_sub(1);
        let cap = self.visible_lines_capacity.max(5);
        if line_idx < self.scroll_line {
            self.scroll_line = line_idx;
        } else if line_idx >= self.scroll_line + cap {
            self.scroll_line = line_idx + 1 - cap;
        }
        let max_scroll = self.doc.len_lines().saturating_sub(1);
        self.scroll_line = self.scroll_line.min(max_scroll);
    }

    /// 恢复导航历史中的光标与滚动位置，并触发一次 CursorChanged 事件，
    /// 让分屏预览、状态栏等订阅者同步刷新。
    pub fn restore_position(
        &mut self,
        cursor_char: usize,
        scroll_line: usize,
        cx: &mut Context<Self>,
    ) {
        let cursor_char = cursor_char.min(self.doc.len_chars());
        self.doc.set_cursor(cursor_char, false);
        self.scroll_line = scroll_line.min(self.doc.len_lines().saturating_sub(1));
        self.ensure_cursor_visible();
        cx.emit(EditorEvent::CursorChanged);
        cx.notify();
    }

    fn emit_content_changed(&mut self, cx: &mut Context<Self>) {
        self.ensure_cursor_visible();
        cx.emit(EditorEvent::ContentChanged);
        cx.notify();
    }

    fn emit_cursor_changed(&mut self, cx: &mut Context<Self>) {
        self.ensure_cursor_visible();
        cx.emit(EditorEvent::CursorChanged);
        cx.notify();
    }

    fn pair_close(ch: char) -> Option<char> {
        match ch {
            '(' => Some(')'),
            '[' => Some(']'),
            '{' => Some('}'),
            '"' => Some('"'),
            _ => None,
        }
    }

    fn is_matching_pair(open: char, close: char) -> bool {
        Self::pair_close(open) == Some(close)
    }

    fn on_backspace(&mut self, _: &EditorBackspace, _: &mut Window, cx: &mut Context<Self>) {
        if !self.doc.has_selection() {
            let c = self.doc.cursor_char.min(self.doc.len_chars());
            if c > 0 && c < self.doc.len_chars() {
                let prev = self.doc.rope.char(c - 1);
                let next = self.doc.rope.char(c);
                if Self::is_matching_pair(prev, next) {
                    self.doc.replace_char_range(c - 1..c + 1, "", true);
                    self.emit_content_changed(cx);
                    return;
                }
            }
        }
        self.doc.backspace();
        self.emit_content_changed(cx);
    }

    fn on_delete(&mut self, _: &EditorDelete, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.delete_forward();
        self.emit_content_changed(cx);
    }

    fn on_enter(&mut self, _: &EditorEnter, _: &mut Window, cx: &mut Context<Self>) {
        let cursor = self.doc.cursor_char.min(self.doc.len_chars());
        let line = self.doc.rope.char_to_line(cursor);
        let line_start = self.doc.rope.line_to_char(line);
        let indent: String = self
            .doc
            .line_text(line)
            .chars()
            .take_while(|c| *c == ' ' || *c == '\t')
            .collect();
        let before_cursor = self.doc.rope.slice(line_start..cursor).to_string();
        let trimmed = before_cursor.trim_end();
        let extra = if trimmed.ends_with('{')
            || trimmed.ends_with('[')
            || trimmed.ends_with('(')
            || trimmed.ends_with(':')
        {
            "    "
        } else {
            ""
        };
        self.doc.insert_text(&format!("\n{indent}{extra}"));
        self.emit_content_changed(cx);
    }

    fn on_tab(&mut self, _: &EditorTab, _: &mut Window, cx: &mut Context<Self>) {
        if self.doc.has_selection() {
            if self.doc.indent_selection(false) {
                self.emit_content_changed(cx);
            }
            return;
        }
        self.doc.insert_text("    ");
        self.emit_content_changed(cx);
    }

    fn on_shift_tab(&mut self, _: &EditorShiftTab, _: &mut Window, cx: &mut Context<Self>) {
        if self.doc.indent_selection(true) {
            self.emit_content_changed(cx);
        }
    }

    fn on_word_left(&mut self, _: &EditorWordLeft, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_word_left(false);
        self.emit_cursor_changed(cx);
    }

    fn on_word_right(&mut self, _: &EditorWordRight, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_word_right(false);
        self.emit_cursor_changed(cx);
    }

    fn on_select_word_left(
        &mut self,
        _: &EditorSelectWordLeft,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.doc.move_word_left(true);
        self.emit_cursor_changed(cx);
    }

    fn on_select_word_right(
        &mut self,
        _: &EditorSelectWordRight,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.doc.move_word_right(true);
        self.emit_cursor_changed(cx);
    }

    fn on_doc_start(&mut self, _: &EditorDocStart, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_doc_start(false);
        self.emit_cursor_changed(cx);
    }

    fn on_doc_end(&mut self, _: &EditorDocEnd, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_doc_end(false);
        self.emit_cursor_changed(cx);
    }

    fn on_select_doc_start(
        &mut self,
        _: &EditorSelectDocStart,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.doc.move_doc_start(true);
        self.emit_cursor_changed(cx);
    }

    fn on_select_doc_end(
        &mut self,
        _: &EditorSelectDocEnd,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.doc.move_doc_end(true);
        self.emit_cursor_changed(cx);
    }

    fn on_left(&mut self, _: &EditorLeft, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_left(false);
        self.emit_cursor_changed(cx);
    }

    fn on_right(&mut self, _: &EditorRight, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_right(false);
        self.emit_cursor_changed(cx);
    }

    fn on_up(&mut self, _: &EditorUp, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_up(false);
        self.emit_cursor_changed(cx);
    }

    fn on_down(&mut self, _: &EditorDown, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_down(false);
        self.emit_cursor_changed(cx);
    }

    fn on_select_left(&mut self, _: &EditorSelectLeft, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_left(true);
        self.emit_cursor_changed(cx);
    }

    fn on_select_right(&mut self, _: &EditorSelectRight, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_right(true);
        self.emit_cursor_changed(cx);
    }

    fn on_select_up(&mut self, _: &EditorSelectUp, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_up(true);
        self.emit_cursor_changed(cx);
    }

    fn on_select_down(&mut self, _: &EditorSelectDown, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_down(true);
        self.emit_cursor_changed(cx);
    }

    fn on_home(&mut self, _: &EditorHome, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_home(false);
        self.emit_cursor_changed(cx);
    }

    fn on_end(&mut self, _: &EditorEnd, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_end(false);
        self.emit_cursor_changed(cx);
    }

    fn on_select_home(&mut self, _: &EditorSelectHome, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_home(true);
        self.emit_cursor_changed(cx);
    }

    fn on_select_end(&mut self, _: &EditorSelectEnd, _: &mut Window, cx: &mut Context<Self>) {
        self.doc.move_end(true);
        self.emit_cursor_changed(cx);
    }

    fn on_page_up(&mut self, _: &EditorPageUp, _: &mut Window, cx: &mut Context<Self>) {
        let step = self.visible_lines_capacity.max(10) as isize;
        self.doc.move_lines(-step, false);
        self.emit_cursor_changed(cx);
    }

    fn on_page_down(&mut self, _: &EditorPageDown, _: &mut Window, cx: &mut Context<Self>) {
        let step = self.visible_lines_capacity.max(10) as isize;
        self.doc.move_lines(step, false);
        self.emit_cursor_changed(cx);
    }

    pub fn action_select_all(&mut self, cx: &mut Context<Self>) {
        self.doc.select_all();
        self.emit_cursor_changed(cx);
    }

    pub fn action_copy(&mut self, cx: &mut Context<Self>) {
        let selected = self.doc.selected_text();
        if !selected.is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(selected));
        }
    }

    pub fn action_cut(&mut self, cx: &mut Context<Self>) {
        let selected = self.doc.selected_text();
        if !selected.is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(selected));
            self.doc.insert_text("");
            self.emit_content_changed(cx);
        }
    }

    pub fn action_paste(&mut self, cx: &mut Context<Self>) {
        if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
            self.doc.insert_text(&text);
            self.emit_content_changed(cx);
        }
    }

    pub fn action_undo(&mut self, cx: &mut Context<Self>) {
        if self.doc.undo() {
            self.emit_content_changed(cx);
        }
    }

    pub fn action_redo(&mut self, cx: &mut Context<Self>) {
        if self.doc.redo() {
            self.emit_content_changed(cx);
        }
    }

    fn on_select_all(&mut self, _: &EditorSelectAll, _: &mut Window, cx: &mut Context<Self>) {
        self.action_select_all(cx);
    }

    fn on_copy(&mut self, _: &EditorCopy, _: &mut Window, cx: &mut Context<Self>) {
        self.action_copy(cx);
    }

    fn on_cut(&mut self, _: &EditorCut, _: &mut Window, cx: &mut Context<Self>) {
        self.action_cut(cx);
    }

    fn on_paste(&mut self, _: &EditorPaste, _: &mut Window, cx: &mut Context<Self>) {
        self.action_paste(cx);
    }

    fn on_undo(&mut self, _: &EditorUndo, _: &mut Window, cx: &mut Context<Self>) {
        self.action_undo(cx);
    }

    fn on_redo(&mut self, _: &EditorRedo, _: &mut Window, cx: &mut Context<Self>) {
        self.action_redo(cx);
    }

    fn char_index_for_mouse_position(&self, pos: Point<Pixels>) -> usize {
        let Some(bounds) = self.last_bounds else {
            return self.doc.cursor_char;
        };
        if self.last_visible.is_empty() {
            return 0;
        }
        let text_left = bounds.left() + self.last_gutter_width + px(12.0);
        let rel_x = (pos.x - text_left).max(px(0.0));

        if pos.y < bounds.top() {
            return self.last_visible[0].line_start_char;
        }
        for line in &self.last_visible {
            if pos.y >= line.top_y && pos.y < line.top_y + self.last_line_height {
                let byte_idx = line.shaped.closest_index_for_x(rel_x).min(line.text.len());
                let char_in_line = line.text[..byte_idx].chars().count();
                return (line.line_start_char + char_in_line).min(self.doc.len_chars());
            }
        }
        let last = self.last_visible.last().unwrap();
        let byte_idx = last.shaped.closest_index_for_x(rel_x).min(last.text.len());
        let char_in_line = last.text[..byte_idx].chars().count();
        (last.line_start_char + char_in_line).min(self.doc.len_chars())
    }

    fn on_mouse_down(
        &mut self,
        event: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        window.focus(&self.focus_handle);
        self.is_selecting = true;
        let idx = self.char_index_for_mouse_position(event.position);
        self.doc.set_cursor(idx, event.modifiers.shift);
        self.emit_cursor_changed(cx);
    }

    fn on_right_mouse_down(
        &mut self,
        event: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        window.focus(&self.focus_handle);
        if !self.doc.has_selection() {
            let idx = self.char_index_for_mouse_position(event.position);
            self.doc.set_cursor(idx, false);
        }
        cx.emit(EditorEvent::ContextMenu(event.position));
        cx.notify();
    }

    fn on_mouse_up(&mut self, _: &MouseUpEvent, _: &mut Window, _: &mut Context<Self>) {
        self.is_selecting = false;
    }

    fn on_mouse_move(&mut self, event: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        if self.is_selecting {
            let idx = self.char_index_for_mouse_position(event.position);
            self.doc.set_cursor(idx, true);
            cx.emit(EditorEvent::CursorChanged);
            cx.notify();
        }
    }

    fn on_scroll_wheel(
        &mut self,
        event: &ScrollWheelEvent,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let delta_lines: isize = match event.delta {
            ScrollDelta::Lines(pt) => (-pt.y * 3.0).round() as isize,
            ScrollDelta::Pixels(pt) => {
                let lh = f32::from(self.last_line_height).max(16.0);
                (-f32::from(pt.y) / lh).round() as isize
            }
        };
        if delta_lines == 0 {
            return;
        }
        let max_scroll = self.doc.len_lines().saturating_sub(1);
        if delta_lines < 0 {
            self.scroll_line = self.scroll_line.saturating_sub(delta_lines.unsigned_abs());
        } else {
            self.scroll_line = (self.scroll_line + delta_lines as usize).min(max_scroll);
        }
        cx.notify();
    }

    /// O(log N) UTF-16 <-> char 偏移转换（直接复用 ropey 内部索引，大文件依然零卡顿）
    fn utf16_to_char(&self, utf16_offset: usize) -> usize {
        let max_utf16 = self.doc.rope.len_utf16_cu();
        self.doc.rope.utf16_cu_to_char(utf16_offset.min(max_utf16))
    }

    fn char_to_utf16(&self, char_offset: usize) -> usize {
        self.doc
            .rope
            .char_to_utf16_cu(char_offset.min(self.doc.len_chars()))
    }

    fn range_from_utf16(&self, r: &Range<usize>) -> Range<usize> {
        self.utf16_to_char(r.start)..self.utf16_to_char(r.end)
    }

    fn range_to_utf16(&self, r: &Range<usize>) -> Range<usize> {
        self.char_to_utf16(r.start)..self.char_to_utf16(r.end)
    }
}

impl EntityInputHandler for EditorView {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        actual_range: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        let r = self.range_from_utf16(&range_utf16);
        actual_range.replace(self.range_to_utf16(&r));
        Some(self.doc.rope.slice(r).to_string())
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        let sel = self.doc.selection_range();
        Some(UTF16Selection {
            range: self.range_to_utf16(&sel),
            reversed: self.doc.cursor_char < self.doc.anchor_char,
        })
    }

    fn marked_text_range(
        &self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        self.doc
            .marked_range
            .as_ref()
            .map(|r| self.range_to_utf16(r))
    }

    fn unmark_text(&mut self, _window: &mut Window, _cx: &mut Context<Self>) {
        self.doc.marked_range = None;
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range_utf16
            .as_ref()
            .map(|r| self.range_from_utf16(r))
            .or_else(|| self.doc.marked_range.clone())
            .unwrap_or_else(|| self.doc.selection_range());

        // 英文输入时的括号/引号自动配对；输入法组合过程中不做处理。
        let mut chars = new_text.chars();
        let single = chars.next();
        if self.doc.marked_range.is_none()
            && range.is_empty()
            && single.is_some()
            && chars.next().is_none()
        {
            let ch = single.unwrap();
            let cursor = self.doc.cursor_char.min(self.doc.len_chars());
            if matches!(ch, ')' | ']' | '}' | '"')
                && cursor < self.doc.len_chars()
                && self.doc.rope.char(cursor) == ch
            {
                self.doc.set_cursor(cursor + 1, false);
                self.emit_cursor_changed(cx);
                return;
            }
            if let Some(close) = Self::pair_close(ch) {
                self.doc
                    .replace_char_range(range.clone(), &format!("{ch}{close}"), true);
                self.doc.set_cursor(range.start + 1, false);
                self.emit_content_changed(cx);
                return;
            }
        }

        self.doc.commit_ime_text(range, new_text);
        self.emit_content_changed(cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range_utf16
            .as_ref()
            .map(|r| self.range_from_utf16(r))
            .or_else(|| self.doc.marked_range.clone())
            .unwrap_or_else(|| self.doc.selection_range());

        // IME 组合过程通过事务记录原始选区，确认上屏时合并为单条撤销
        self.doc.update_ime_preedit(range.clone(), new_text);
        if let Some(sel_u16) = new_selected_range_utf16 {
            let start_base_u16 = self.char_to_utf16(range.start);
            let s = self.utf16_to_char(start_base_u16 + sel_u16.start);
            let e = self.utf16_to_char(start_base_u16 + sel_u16.end);
            self.doc.anchor_char = s;
            self.doc.cursor_char = e;
        }
        self.ensure_cursor_visible();
        cx.notify();
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        bounds: Bounds<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let char_pos = self.utf16_to_char(range_utf16.start);
        let text_left = bounds.left() + self.last_gutter_width + px(12.0);
        for line in &self.last_visible {
            let line_end_char = line.line_start_char + line.text.chars().count();
            if char_pos >= line.line_start_char && char_pos <= line_end_char {
                let col_chars = char_pos - line.line_start_char;
                let byte_col = char_to_byte_in_str(&line.text, col_chars);
                let x = text_left + line.shaped.x_for_index(byte_col);
                return Some(Bounds::new(
                    point(x, line.top_y),
                    size(px(2.0), self.last_line_height),
                ));
            }
        }
        Some(Bounds::new(
            point(text_left, bounds.top()),
            size(px(2.0), self.last_line_height),
        ))
    }

    fn character_index_for_point(
        &mut self,
        point: Point<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        let char_idx = self.char_index_for_mouse_position(point);
        Some(self.char_to_utf16(char_idx))
    }
}

fn char_to_byte_in_str(s: &str, char_idx: usize) -> usize {
    s.char_indices()
        .nth(char_idx)
        .map(|(b, _)| b)
        .unwrap_or(s.len())
}

struct EditorCanvasElement {
    editor: Entity<EditorView>,
}

struct PaintedLine {
    gutter_shaped: ShapedLine,
    text_shaped: ShapedLine,
    top_y: Pixels,
    is_active_line: bool,
    selection_quad: Option<PaintQuad>,
    cursor_quad: Option<PaintQuad>,
    line_start_char: usize,
    raw_text: String,
}

struct CanvasPrepaint {
    gutter_width: Pixels,
    line_height: Pixels,
    visible_capacity: usize,
    lines: Vec<PaintedLine>,
    palette: ThemePalette,
}

impl IntoElement for EditorCanvasElement {
    type Element = Self;
    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for EditorCanvasElement {
    type RequestLayoutState = ();
    type PrepaintState = CanvasPrepaint;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&gpui::InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut style = Style::default();
        style.size.width = relative(1.0).into();
        style.size.height = relative(1.0).into();
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        _req: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        let editor = self.editor.read(cx);
        let palette = editor.palette;
        let font_size = px(editor.font_size);
        let line_height = px((editor.font_size * 1.65).round().max(20.0));
        let total_lines = editor.doc.len_lines();
        let digits = total_lines.to_string().len().max(3);
        let gutter_width = px((digits as f32 * editor.font_size * 0.62 + 22.0).max(48.0));

        let visible_capacity = ((f32::from(bounds.size.height) - 16.0) / f32::from(line_height))
            .floor()
            .max(1.0) as usize;
        let start_line = editor.scroll_line.min(total_lines.saturating_sub(1));
        let end_line = (start_line + visible_capacity + 1).min(total_lines);

        let mut text_style = window.text_style();
        text_style.font_family = editor.font_family.clone();
        text_style.font_size = font_size.into();
        let base_font = text_style.font();

        let (cursor_line_1based, _) = editor.doc.cursor_line_col();
        let active_line_idx = cursor_line_1based.saturating_sub(1);
        let sel = editor.doc.selection_range();
        let cursor_char = editor.doc.cursor_char;
        let marked = editor.doc.marked_range.clone();
        let text_left = bounds.left() + gutter_width + px(12.0);
        let top_padding = px(8.0);

        let mut lines = Vec::with_capacity(end_line.saturating_sub(start_line));
        for line_idx in start_line..end_line {
            let line_start_char = if line_idx < editor.doc.rope.len_lines() {
                editor.doc.rope.line_to_char(line_idx)
            } else {
                editor.doc.len_chars()
            };
            let raw_text = editor.doc.line_text(line_idx);
            let line_char_len = raw_text.chars().count();
            let line_end_char = line_start_char + line_char_len;
            let top_y = bounds.top() + top_padding + line_height * (line_idx - start_line) as f32;

            // 构建带 IME 下划线的 TextRun
            let runs = build_line_runs(
                &raw_text,
                line_start_char,
                marked.as_ref(),
                base_font.clone(),
                palette.fg.into(),
            );

            let text_shaped = window.text_system().shape_line(
                SharedString::from(raw_text.clone()),
                font_size,
                &runs,
                None,
            );

            let gutter_str = SharedString::from(format!("{}", line_idx + 1));
            let gutter_run = TextRun {
                len: gutter_str.len(),
                font: base_font.clone(),
                color: if line_idx == active_line_idx {
                    palette.fg.into()
                } else {
                    palette.gutter_fg.into()
                },
                background_color: None,
                underline: None,
                strikethrough: None,
            };
            let gutter_shaped = window.text_system().shape_line(
                gutter_str,
                px((editor.font_size * 0.85).max(11.0)),
                &[gutter_run],
                None,
            );

            // 选区高亮
            let selection_quad = if !sel.is_empty()
                && sel.end > line_start_char
                && sel.start <= line_end_char
            {
                let s_col = sel.start.saturating_sub(line_start_char).min(line_char_len);
                let e_col = sel.end.saturating_sub(line_start_char).min(line_char_len);
                let x1 = text_left + text_shaped.x_for_index(char_to_byte_in_str(&raw_text, s_col));
                let mut x2 =
                    text_left + text_shaped.x_for_index(char_to_byte_in_str(&raw_text, e_col));
                if sel.end > line_end_char {
                    x2 += px(8.0);
                }
                if x2 > x1 {
                    Some(fill(
                        Bounds::from_corners(point(x1, top_y), point(x2, top_y + line_height)),
                        palette.selection_bg,
                    ))
                } else {
                    None
                }
            } else {
                None
            };

            // 光标位置
            let cursor_quad = if line_idx == active_line_idx {
                let col = cursor_char
                    .saturating_sub(line_start_char)
                    .min(line_char_len);
                let cx_pos =
                    text_left + text_shaped.x_for_index(char_to_byte_in_str(&raw_text, col));
                Some(fill(
                    Bounds::new(point(cx_pos, top_y + px(2.0)), size(px(2.0), line_height - px(4.0))),
                    palette.cursor,
                ))
            } else {
                None
            };

            lines.push(PaintedLine {
                gutter_shaped,
                text_shaped,
                top_y,
                is_active_line: line_idx == active_line_idx,
                selection_quad,
                cursor_quad,
                line_start_char,
                raw_text,
            });
        }

        CanvasPrepaint {
            gutter_width,
            line_height,
            visible_capacity,
            lines,
            palette,
        }
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&gpui::InspectorElementId>,
        bounds: Bounds<Pixels>,
        _req: &mut Self::RequestLayoutState,
        prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let focus_handle = self.editor.read(cx).focus_handle.clone();
        let is_focused = focus_handle.is_focused(window);
        window.handle_input(
            &focus_handle,
            ElementInputHandler::new(bounds, self.editor.clone()),
            cx,
        );

        let palette = prepaint.palette;
        let gutter_width = prepaint.gutter_width;
        let line_height = prepaint.line_height;
        let text_left = bounds.left() + gutter_width + px(12.0);

        // 1. 背景与行号栏背景
        window.paint_quad(fill(bounds, palette.bg));
        window.paint_quad(fill(
            Bounds::new(bounds.origin, size(gutter_width, bounds.size.height)),
            palette.gutter_bg,
        ));
        window.paint_quad(fill(
            Bounds::new(
                point(bounds.left() + gutter_width, bounds.top()),
                size(px(1.0), bounds.size.height),
            ),
            palette.border,
        ));

        let mut cached = Vec::with_capacity(prepaint.lines.len());
        for line in prepaint.lines.drain(..) {
            if line.is_active_line {
                window.paint_quad(fill(
                    Bounds::new(
                        point(bounds.left() + gutter_width + px(1.0), line.top_y),
                        size(bounds.size.width - gutter_width - px(1.0), line_height),
                    ),
                    palette.active_line_bg,
                ));
            }
            if let Some(sel_quad) = line.selection_quad {
                window.paint_quad(sel_quad);
            }

            // 右对齐行号
            let gutter_x = bounds.left() + gutter_width - line.gutter_shaped.width - px(10.0);
            let _ = line
                .gutter_shaped
                .paint(point(gutter_x, line.top_y), line_height, window, cx);

            let _ = line
                .text_shaped
                .paint(point(text_left, line.top_y), line_height, window, cx);

            if is_focused {
                if let Some(cursor) = line.cursor_quad {
                    window.paint_quad(cursor);
                }
            }

            cached.push(CachedVisibleLine {
                line_start_char: line.line_start_char,
                text: line.raw_text,
                shaped: line.text_shaped,
                top_y: line.top_y,
            });
        }

        // 轻量右侧滚动条指示器
        let total_lines = self.editor.read(cx).doc.len_lines().max(1);
        let scroll_line = self.editor.read(cx).scroll_line;
        if total_lines > prepaint.visible_capacity {
            let track_h = f32::from(bounds.size.height).max(20.0);
            let thumb_h = ((prepaint.visible_capacity as f32 / total_lines as f32) * track_h)
                .clamp(24.0, track_h);
            let ratio = scroll_line as f32 / (total_lines.saturating_sub(1).max(1)) as f32;
            let thumb_y = f32::from(bounds.top()) + ratio * (track_h - thumb_h);
            window.paint_quad(fill(
                Bounds::new(
                    point(bounds.right() - px(8.0), px(thumb_y)),
                    size(px(6.0), px(thumb_h)),
                ),
                palette.border,
            ));
        }

        self.editor.update(cx, |ed, _| {
            ed.last_bounds = Some(bounds);
            ed.last_gutter_width = gutter_width;
            ed.last_line_height = line_height;
            ed.visible_lines_capacity = prepaint.visible_capacity;
            ed.last_visible = cached;
        });
    }
}

fn build_line_runs(
    raw_text: &str,
    line_start_char: usize,
    marked: Option<&Range<usize>>,
    font: gpui::Font,
    color: gpui::Hsla,
) -> Vec<TextRun> {
    if raw_text.is_empty() {
        return Vec::new();
    }
    let base = TextRun {
        len: raw_text.len(),
        font,
        color,
        background_color: None,
        underline: None,
        strikethrough: None,
    };

    let Some(m) = marked else {
        return vec![base];
    };
    let line_chars = raw_text.chars().count();
    let line_end_char = line_start_char + line_chars;
    if m.end <= line_start_char || m.start >= line_end_char {
        return vec![base];
    }

    let s_col = m.start.saturating_sub(line_start_char).min(line_chars);
    let e_col = m.end.saturating_sub(line_start_char).min(line_chars);
    let s_byte = char_to_byte_in_str(raw_text, s_col);
    let e_byte = char_to_byte_in_str(raw_text, e_col);

    let mut runs = Vec::new();
    if s_byte > 0 {
        runs.push(TextRun {
            len: s_byte,
            ..base.clone()
        });
    }
    if e_byte > s_byte {
        runs.push(TextRun {
            len: e_byte - s_byte,
            underline: Some(UnderlineStyle {
                color: Some(color),
                thickness: px(1.5),
                wavy: false,
            }),
            ..base.clone()
        });
    }
    if e_byte < raw_text.len() {
        runs.push(TextRun {
            len: raw_text.len() - e_byte,
            ..base
        });
    }
    runs
}

impl Render for EditorView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .id("editor-viewport")
            .key_context("StxtEditor")
            .track_focus(&self.focus_handle(cx))
            .cursor(CursorStyle::IBeam)
            .size_full()
            .overflow_hidden()
            .on_action(cx.listener(Self::on_backspace))
            .on_action(cx.listener(Self::on_delete))
            .on_action(cx.listener(Self::on_enter))
            .on_action(cx.listener(Self::on_tab))
            .on_action(cx.listener(Self::on_left))
            .on_action(cx.listener(Self::on_right))
            .on_action(cx.listener(Self::on_up))
            .on_action(cx.listener(Self::on_down))
            .on_action(cx.listener(Self::on_select_left))
            .on_action(cx.listener(Self::on_select_right))
            .on_action(cx.listener(Self::on_select_up))
            .on_action(cx.listener(Self::on_select_down))
            .on_action(cx.listener(Self::on_home))
            .on_action(cx.listener(Self::on_end))
            .on_action(cx.listener(Self::on_select_home))
            .on_action(cx.listener(Self::on_select_end))
            .on_action(cx.listener(Self::on_page_up))
            .on_action(cx.listener(Self::on_page_down))
            .on_action(cx.listener(Self::on_select_all))
            .on_action(cx.listener(Self::on_copy))
            .on_action(cx.listener(Self::on_cut))
            .on_action(cx.listener(Self::on_paste))
            .on_action(cx.listener(Self::on_undo))
            .on_action(cx.listener(Self::on_redo))
            .on_action(cx.listener(Self::on_shift_tab))
            .on_action(cx.listener(Self::on_word_left))
            .on_action(cx.listener(Self::on_word_right))
            .on_action(cx.listener(Self::on_select_word_left))
            .on_action(cx.listener(Self::on_select_word_right))
            .on_action(cx.listener(Self::on_doc_start))
            .on_action(cx.listener(Self::on_doc_end))
            .on_action(cx.listener(Self::on_select_doc_start))
            .on_action(cx.listener(Self::on_select_doc_end))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::on_mouse_down))
            .on_mouse_down(MouseButton::Right, cx.listener(Self::on_right_mouse_down))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::on_mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::on_mouse_up))
            .on_mouse_move(cx.listener(Self::on_mouse_move))
            .on_scroll_wheel(cx.listener(Self::on_scroll_wheel))
            .child(EditorCanvasElement {
                editor: cx.entity(),
            })
    }
}
