//! Deterministic scroll-anchor pinning state machine for `MessageFeed`.
//!
//! - Starts in tail-following mode (`following_tail = true`).
//! - Scrolling up immediately freezes auto-scroll (`following_tail = false`) and preserves the
//!   reader's anchor so streaming tokens never yank the viewport.
//! - Incoming stream updates while pinned increment `unread_updates_while_pinned` to power the
//!   floating "Jump to latest" pill.
//! - Scrolling back to bottom or clicking "Jump to latest" resumes tail-following cleanly.

/// Pure-Rust scroll-follow & pinning state synchronized with `MessageScrollerState`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScrollFollowState {
    following_tail: bool,
    unread_updates_while_pinned: u64,
    pinned_anchor_index: Option<usize>,
}

impl Default for ScrollFollowState {
    fn default() -> Self {
        Self::new()
    }
}

impl ScrollFollowState {
    #[must_use]
    pub const fn new() -> Self {
        Self {
            following_tail: true,
            unread_updates_while_pinned: 0,
            pinned_anchor_index: None,
        }
    }

    #[must_use]
    pub const fn is_following_tail(&self) -> bool {
        self.following_tail
    }

    #[must_use]
    pub const fn is_pinned(&self) -> bool {
        !self.following_tail
    }

    #[must_use]
    pub const fn unread_updates(&self) -> u64 {
        self.unread_updates_while_pinned
    }

    #[must_use]
    pub const fn pinned_anchor_index(&self) -> Option<usize> {
        self.pinned_anchor_index
    }

    /// Called when the user scrolls away from the bottom tail.
    pub fn on_user_scroll_up(&mut self, anchor_index: Option<usize>) {
        self.following_tail = false;
        self.pinned_anchor_index = anchor_index;
    }

    /// Called when the user scrolls back to the bottom of the feed.
    pub fn on_user_scroll_to_bottom(&mut self) {
        self.following_tail = true;
        self.unread_updates_while_pinned = 0;
        self.pinned_anchor_index = None;
    }

    /// Synchronizes state from a scroller's `is_following_tail` observation.
    pub fn sync_from_scroller(&mut self, scroller_following_tail: bool, top_index: Option<usize>) {
        if scroller_following_tail {
            self.on_user_scroll_to_bottom();
        } else if self.following_tail {
            self.on_user_scroll_up(top_index);
        } else if top_index.is_some() {
            self.pinned_anchor_index = top_index;
        }
    }

    /// Called when the user clicks the "Jump to latest" pill.
    pub fn jump_to_latest(&mut self) {
        self.on_user_scroll_to_bottom();
    }

    /// Called on a new message or streaming token flush.
    /// Returns `true` when the view should auto-scroll to the bottom, or `false` when pinned.
    pub fn on_stream_append(&mut self) -> bool {
        if self.following_tail {
            true
        } else {
            self.unread_updates_while_pinned = self.unread_updates_while_pinned.saturating_add(1);
            false
        }
    }

    /// Resets scroll pinning when switching to another task.
    pub fn on_task_switch(&mut self) {
        self.following_tail = true;
        self.unread_updates_while_pinned = 0;
        self.pinned_anchor_index = None;
    }

    /// Label for the floating "Jump to latest" pill (`None` while already following tail).
    #[must_use]
    pub fn jump_pill_label(&self) -> Option<String> {
        if self.following_tail {
            return None;
        }
        if self.unread_updates_while_pinned > 0 {
            Some(format!(
                "Jump to latest ({})",
                self.unread_updates_while_pinned
            ))
        } else {
            Some("Jump to latest".to_string())
        }
    }

    /// Chinese label for the floating Jump-to-Latest pill (`None` while already following tail).
    #[must_use]
    pub fn jump_pill_label_zh(&self) -> Option<String> {
        if self.following_tail {
            return None;
        }
        if self.unread_updates_while_pinned > 0 {
            Some(format!(
                "回到底部 · {} 条更新",
                self.unread_updates_while_pinned
            ))
        } else {
            Some("回到底部".to_string())
        }
    }
}
