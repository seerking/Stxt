//! 编辑位置导航历史（类似 IDE 的 Navigate Back / Forward）。
//!
//! 历史点是“标签 + 光标 + 滚动位置”，只在用户发生导航动作（打开文件、切换标签、
//! 查找跳转、跳转行等）时记录；普通打字和方向键移动不会进入历史。

const DEFAULT_MAX_ENTRIES: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NavPoint {
    pub tab_id: String,
    pub cursor_char: usize,
    pub scroll_line: usize,
}

impl NavPoint {
    pub fn new(tab_id: impl Into<String>, cursor_char: usize, scroll_line: usize) -> Self {
        Self {
            tab_id: tab_id.into(),
            cursor_char,
            scroll_line,
        }
    }
}

#[derive(Debug)]
pub struct NavHistory {
    back: Vec<NavPoint>,
    forward: Vec<NavPoint>,
    max_entries: usize,
}

impl Default for NavHistory {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_ENTRIES)
    }
}

impl NavHistory {
    pub fn new(max_entries: usize) -> Self {
        Self {
            back: Vec::new(),
            forward: Vec::new(),
            max_entries: max_entries.max(1),
        }
    }

    pub fn can_go_back(&self) -> bool {
        !self.back.is_empty()
    }

    pub fn can_go_forward(&self) -> bool {
        !self.forward.is_empty()
    }

    #[cfg(test)]
    pub fn back_len(&self) -> usize {
        self.back.len()
    }

    /// 在离开当前位置之前调用，把当前位置压入后退栈。
    ///
    /// 任何新的导航都会清空前进栈；连续重复的位置会被去重。
    pub fn record(&mut self, point: NavPoint) {
        self.forward.clear();
        if self.back.last() == Some(&point) {
            return;
        }
        self.back.push(point);
        self.trim_back();
    }

    /// 后退：返回目标位置，并把当前位置压入前进栈。
    pub fn go_back(&mut self, current: NavPoint) -> Option<NavPoint> {
        let target = self.back.pop()?;
        self.forward.push(current);
        self.trim_forward();
        Some(target)
    }

    /// 前进：返回目标位置，并把当前位置压入后退栈。
    pub fn go_forward(&mut self, current: NavPoint) -> Option<NavPoint> {
        let target = self.forward.pop()?;
        self.back.push(current);
        self.trim_back();
        Some(target)
    }

    /// 标签关闭时丢弃它的历史点，避免回退到已不存在的标签。
    pub fn remove_tab(&mut self, tab_id: &str) {
        self.back.retain(|p| p.tab_id != tab_id);
        self.forward.retain(|p| p.tab_id != tab_id);
    }

    fn trim_back(&mut self) {
        if self.back.len() > self.max_entries {
            let excess = self.back.len() - self.max_entries;
            self.back.drain(0..excess);
        }
    }

    fn trim_forward(&mut self) {
        if self.forward.len() > self.max_entries {
            let excess = self.forward.len() - self.max_entries;
            self.forward.drain(0..excess);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(tab: &str, cursor: usize, scroll: usize) -> NavPoint {
        NavPoint::new(tab, cursor, scroll)
    }

    #[test]
    fn back_and_forward_roundtrip() {
        let mut h = NavHistory::new(10);
        assert!(!h.can_go_back());
        assert!(!h.can_go_forward());

        h.record(p("a", 10, 1));
        h.record(p("b", 20, 2));
        assert!(h.can_go_back());

        // 当前在 c，后退到 b
        assert_eq!(h.go_back(p("c", 30, 3)), Some(p("b", 20, 2)));
        assert_eq!(h.go_back(p("b", 20, 2)), Some(p("a", 10, 1)));
        assert!(!h.can_go_back());
        assert!(h.can_go_forward());

        // 再前进回 b
        assert_eq!(h.go_forward(p("a", 10, 1)), Some(p("b", 20, 2)));
        assert_eq!(h.go_forward(p("b", 20, 2)), Some(p("c", 30, 3)));
        assert!(!h.can_go_forward());
    }

    #[test]
    fn new_navigation_clears_forward() {
        let mut h = NavHistory::new(10);
        h.record(p("a", 0, 0));
        h.record(p("b", 0, 0));
        let _ = h.go_back(p("c", 0, 0));
        assert!(h.can_go_forward());

        h.record(p("a", 1, 0));
        assert!(!h.can_go_forward());
    }

    #[test]
    fn consecutive_duplicates_are_ignored() {
        let mut h = NavHistory::new(10);
        h.record(p("a", 0, 0));
        h.record(p("a", 0, 0));
        assert_eq!(h.back_len(), 1);
    }

    #[test]
    fn history_is_capped() {
        let mut h = NavHistory::new(3);
        for i in 0..10 {
            h.record(p("tab", i, 0));
        }
        assert_eq!(h.back_len(), 3);
        assert_eq!(h.go_back(p("current", 0, 0)), Some(p("tab", 9, 0)));
    }

    #[test]
    fn removing_tab_drops_its_points() {
        let mut h = NavHistory::new(10);
        h.record(p("a", 0, 0));
        h.record(p("b", 0, 0));
        h.remove_tab("b");
        assert_eq!(h.back_len(), 1);
        assert_eq!(h.go_back(p("current", 0, 0)), Some(p("a", 0, 0)));

        // 前进栈里的标签关闭后同样要清理
        let mut h = NavHistory::new(10);
        h.record(p("a", 0, 0));
        h.record(p("b", 0, 0));
        let _ = h.go_back(p("c", 0, 0));
        assert!(h.can_go_forward());
        h.remove_tab("c");
        assert!(!h.can_go_forward());
    }

    #[test]
    fn empty_back_returns_none() {
        let mut h = NavHistory::new(10);
        assert_eq!(h.go_back(p("a", 0, 0)), None);
        assert_eq!(h.go_forward(p("a", 0, 0)), None);
    }
}
