use crate::types::UndoState;
use std::collections::VecDeque;

/// 单条历史快照记录
#[derive(Debug, Clone)]
pub struct HistoryEntry {
    /// 操作名称（如 "删除页面"、"替换文字"、"旋转页面"）
    pub label: String,
    /// 操作执行前（用于 undo）或撤销前（用于 redo）的完整 PDF 字节快照
    pub snapshot: Vec<u8>,
}

/// 通用文档撤销/重做栈（基于 PDF 字节快照，确保页面与文字修改均可精确回滚）
#[derive(Debug, Clone)]
pub struct UndoStack {
    undo_entries: VecDeque<HistoryEntry>,
    redo_entries: Vec<HistoryEntry>,
    max_history: usize,
}

impl Default for UndoStack {
    fn default() -> Self {
        Self::new(50)
    }
}

impl UndoStack {
    /// 创建指定最大历史容量的 UndoStack（`max_history == 0` 表示禁用历史记录）
    pub fn new(max_history: usize) -> Self {
        Self {
            undo_entries: VecDeque::with_capacity(max_history.min(64)),
            redo_entries: Vec::new(),
            max_history,
        }
    }

    /// 记录一次新操作前的快照；会清空 redo 栈
    pub fn push(&mut self, label: impl Into<String>, before_snapshot: Vec<u8>) {
        if self.max_history == 0 {
            return;
        }
        if self.undo_entries.len() >= self.max_history {
            self.undo_entries.pop_front();
        }
        self.undo_entries.push_back(HistoryEntry {
            label: label.into(),
            snapshot: before_snapshot,
        });
        self.redo_entries.clear();
    }

    /// 执行撤销：传入当前文档快照（写入 redo 栈），返回应恢复的历史条目
    pub fn undo(&mut self, current_snapshot: Vec<u8>) -> Option<HistoryEntry> {
        let prev = self.undo_entries.pop_back()?;
        self.redo_entries.push(HistoryEntry {
            label: prev.label.clone(),
            snapshot: current_snapshot,
        });
        Some(prev)
    }

    /// 执行重做：传入当前文档快照（写回 undo 栈），返回应恢复的重做条目
    pub fn redo(&mut self, current_snapshot: Vec<u8>) -> Option<HistoryEntry> {
        let next = self.redo_entries.pop()?;
        if self.max_history > 0 {
            if self.undo_entries.len() >= self.max_history {
                self.undo_entries.pop_front();
            }
            self.undo_entries.push_back(HistoryEntry {
                label: next.label.clone(),
                snapshot: current_snapshot,
            });
        }
        Some(next)
    }

    pub fn can_undo(&self) -> bool {
        !self.undo_entries.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo_entries.is_empty()
    }

    pub fn undo_count(&self) -> usize {
        self.undo_entries.len()
    }

    pub fn redo_count(&self) -> usize {
        self.redo_entries.len()
    }

    pub fn next_undo_label(&self) -> Option<&str> {
        self.undo_entries.back().map(|e| e.label.as_str())
    }

    pub fn next_redo_label(&self) -> Option<&str> {
        self.redo_entries.last().map(|e| e.label.as_str())
    }

    pub fn state(&self) -> UndoState {
        UndoState {
            can_undo: self.can_undo(),
            can_redo: self.can_redo(),
            undo_count: self.undo_count(),
            redo_count: self.redo_count(),
            next_undo_label: self.next_undo_label().map(ToOwned::to_owned),
            next_redo_label: self.next_redo_label().map(ToOwned::to_owned),
        }
    }

    /// 动态调整最大历史步数，超出部分自动裁剪最早的记录
    pub fn set_max_history(&mut self, max_history: usize) {
        self.max_history = max_history;
        while self.undo_entries.len() > max_history {
            self.undo_entries.pop_front();
        }
        if max_history == 0 {
            self.redo_entries.clear();
        }
    }

    /// 清空全部撤销与重做记录
    pub fn clear(&mut self) {
        self.undo_entries.clear();
        self.redo_entries.clear();
    }
}
