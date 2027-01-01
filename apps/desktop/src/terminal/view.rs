//! GPUI 120Hz GPU Terminal View (`GpuTerminalView`).
//!
//! Renders a `TerminalTabManager` onto a custom GPUI `canvas` with:
//! - Background quads, search-match highlights, selection highlights, coalesced `TextRun`s
//!   preserving color, bold, italic, underline, and strikethrough, plus block cursor
//! - Mouse drag selection + Cmd/Ctrl+C copy + Cmd/Ctrl+V paste (with bracketed paste support)
//! - Mouse wheel & Shift+PageUp/PageDown scrollback navigation
//! - Inline search bar (Cmd/Ctrl+F, incremental match highlighting, Prev/Next)
//! - Tab strip (`+`, close, clear, restart) capped at `MAX_TERMINALS_PER_TASK = 4`
//! - Zero-leak teardown on `Drop`

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_hub::terminal::{CreateTerminalOptions, TerminalManager};

use crate::state::DesktopAppController;
use crate::theme::MangosteenColorPalette;
use crate::theme::ui_kit::{IconSize, current_tokens, empty_state, icon, native_icon_button};

use super::remote::{WsRemoteTerminalSink, format_remote_terminal_error};
use super::session::{MAX_TERMINALS_PER_TASK, TerminalTabManager, TerminalTabStatus};
use super::vt::{
    DEFAULT_BG, DEFAULT_COLS, DEFAULT_FG, DEFAULT_ROWS, GridPoint, Rgb8, SearchMatch,
    SelectionRange, TerminalSnapshot, TerminalVt, encode_key_input, encode_paste,
};

const CELL_WIDTH_PX: f32 = 8.4;
const CELL_HEIGHT_PX: f32 = 18.0;
const FONT_SIZE_PX: f32 = 13.0;
const PADDING_PX: f32 = 10.0;

#[derive(Clone)]
struct HubSpawnContext {
    manager: Arc<TerminalManager>,
    project_root: PathBuf,
    task_id: String,
    cwd: PathBuf,
    shell: Option<String>,
}

#[derive(Clone)]
struct RemoteSpawnContext {
    controller: Arc<DesktopAppController>,
    profile_id: String,
    project_id: String,
    task_id: String,
}

#[derive(Clone, Copy)]
struct TerminalThemeColors {
    base_bg: Hsla,
    base_fg: Hsla,
    selection_bg: Hsla,
    match_bg: Hsla,
    active_match_bg: Hsla,
    cursor_color: Hsla,
}

struct TerminalPaintData {
    snapshot: TerminalSnapshot,
    selection: Option<SelectionRange>,
    search_matches: Vec<SearchMatch>,
    active_match_index: Option<usize>,
    colors: TerminalThemeColors,
}

pub struct GpuTerminalView {
    tabs: Arc<Mutex<TerminalTabManager>>,
    hub_ctx: Option<HubSpawnContext>,
    remote_ctx: Option<RemoteSpawnContext>,
    fallback_cwd: Option<PathBuf>,
    focus_handle: FocusHandle,
    canvas_bounds: Arc<Mutex<Option<Bounds<Pixels>>>>,
    selection: Option<SelectionRange>,
    dragging_selection: bool,
    scroll_accumulator_px: f32,
    search_open: bool,
    search_query: String,
    search_matches: Vec<SearchMatch>,
    active_match_index: Option<usize>,
    status_notice: Option<String>,
    _wakeup_task: Task<()>,
}

impl Drop for GpuTerminalView {
    fn drop(&mut self) {
        if let Ok(mut mgr) = self.tabs.lock() {
            mgr.close_all();
        }
    }
}

impl GpuTerminalView {
    /// Creates a standalone GPU terminal view backed by local `portable-pty` shells
    /// (falling back to an in-memory virtual VT if PTY creation is unavailable).
    pub fn new(cwd: Option<PathBuf>, cx: &mut Context<Self>) -> Self {
        let (wake_tx, wake_rx) = smol::channel::bounded::<()>(1);
        let notifier: super::session::DirtyNotifier = Arc::new(move || {
            let _ = wake_tx.try_send(());
        });
        let mut manager = TerminalTabManager::with_dirty_notifier(notifier);
        let status_notice =
            match manager.spawn_local_pty(cwd.clone(), None, DEFAULT_COLS, DEFAULT_ROWS) {
                Ok(_) => None,
                Err(err) => {
                    let _ = manager.create_virtual_tab(
                        "终端 1".to_string(),
                        DEFAULT_COLS,
                        DEFAULT_ROWS,
                    );
                    if let Some(id) = manager.active_tab_id().map(str::to_string) {
                        manager.feed_bytes(
                            &id,
                            format!("\x1b[1;33m[内置兼容终端]\x1b[0m 本机 PTY 不可用：{err}\r\n")
                                .as_bytes(),
                        );
                    }
                    Some(format!("内置兼容终端（{err}）"))
                }
            };

        Self::build_internal(manager, wake_rx, None, None, cwd, status_notice, cx)
    }

    /// Creates a GPU terminal view bound directly (zero-hop) to an in-process
    /// `mgs_hub::terminal::TerminalManager` for a specific project task.
    pub fn with_hub_manager(
        hub_manager: Arc<TerminalManager>,
        project_root: PathBuf,
        task_id: String,
        cwd: PathBuf,
        cx: &mut Context<Self>,
    ) -> Self {
        let (wake_tx, wake_rx) = smol::channel::bounded::<()>(1);
        let notifier: super::session::DirtyNotifier = Arc::new(move || {
            let _ = wake_tx.try_send(());
        });
        let mut manager = TerminalTabManager::with_dirty_notifier(notifier);

        let hub_ctx = HubSpawnContext {
            manager: Arc::clone(&hub_manager),
            project_root: project_root.clone(),
            task_id: task_id.clone(),
            cwd: cwd.clone(),
            shell: None,
        };

        let status_notice = match manager.attach_hub_session(
            hub_manager,
            CreateTerminalOptions {
                project_root,
                task_id,
                cwd: cwd.clone(),
                cols: Some(DEFAULT_COLS as i64),
                rows: Some(DEFAULT_ROWS as i64),
                reuse_existing: true,
                shell: None,
            },
        ) {
            Ok(_) => None,
            Err(err) => Some(format!("挂载本机终端失败: {err}")),
        };

        Self::build_internal(
            manager,
            wake_rx,
            Some(hub_ctx),
            None,
            Some(cwd),
            status_notice,
            cx,
        )
    }

    /// Creates a GPU terminal view backed by a remote Hub device's `/ws/terminal` PTY stream.
    pub fn with_remote_device(
        controller: Arc<DesktopAppController>,
        profile_id: String,
        project_id: String,
        task_id: String,
        cx: &mut Context<Self>,
    ) -> Self {
        let (wake_tx, wake_rx) = smol::channel::bounded::<()>(1);
        let notifier: super::session::DirtyNotifier = Arc::new(move || {
            let _ = wake_tx.try_send(());
        });
        let manager = TerminalTabManager::with_dirty_notifier(notifier);
        let remote_ctx = RemoteSpawnContext {
            controller,
            profile_id,
            project_id,
            task_id,
        };
        let mut view = Self::build_internal(
            manager,
            wake_rx,
            None,
            Some(remote_ctx),
            None,
            Some("正在连接远端设备终端…".to_string()),
            cx,
        );
        view.spawn_remote_tab(true, cx);
        view
    }

    /// Wraps a caller-configured `TerminalTabManager` (e.g., remote WS sessions) with a
    /// dirty-notification receiver.
    pub fn with_tab_manager(
        manager: TerminalTabManager,
        wake_rx: smol::channel::Receiver<()>,
        cx: &mut Context<Self>,
    ) -> Self {
        Self::build_internal(manager, wake_rx, None, None, None, None, cx)
    }

    fn build_internal(
        manager: TerminalTabManager,
        wake_rx: smol::channel::Receiver<()>,
        hub_ctx: Option<HubSpawnContext>,
        remote_ctx: Option<RemoteSpawnContext>,
        fallback_cwd: Option<PathBuf>,
        status_notice: Option<String>,
        cx: &mut Context<Self>,
    ) -> Self {
        let wakeup_task = cx.spawn(async move |this, cx| {
            while wake_rx.recv().await.is_ok() {
                let alive = this
                    .update(cx, |_this, cx| {
                        cx.notify();
                    })
                    .is_ok();
                if !alive {
                    break;
                }
            }
        });

        Self {
            tabs: Arc::new(Mutex::new(manager)),
            hub_ctx,
            remote_ctx,
            fallback_cwd,
            focus_handle: cx.focus_handle(),
            canvas_bounds: Arc::new(Mutex::new(None)),
            selection: None,
            dragging_selection: false,
            scroll_accumulator_px: 0.0,
            search_open: false,
            search_query: String::new(),
            search_matches: Vec::new(),
            active_match_index: None,
            status_notice,
            _wakeup_task: wakeup_task,
        }
    }

    pub fn tab_manager(&self) -> Arc<Mutex<TerminalTabManager>> {
        Arc::clone(&self.tabs)
    }

    #[must_use]
    pub fn tab_count(&self) -> usize {
        self.tabs.lock().map(|mgr| mgr.tab_count()).unwrap_or(0)
    }

    fn spawn_remote_tab(&mut self, reuse_existing: bool, cx: &mut Context<Self>) {
        let Some(rctx) = self.remote_ctx.clone() else {
            return;
        };
        let (cols, rows) = self.current_grid_dims();
        let tabs = Arc::clone(&self.tabs);
        if let Ok(mgr) = tabs.lock()
            && mgr.is_full()
        {
            self.status_notice = Some(format!(
                "每个任务最多同时打开 {MAX_TERMINALS_PER_TASK} 个终端标签"
            ));
            cx.notify();
            return;
        }
        self.status_notice = Some("正在连接远端设备终端…".to_string());
        cx.notify();

        cx.spawn(async move |this, cx| {
            let ctrl = Arc::clone(&rctx.controller);
            let pid = rctx.profile_id.clone();
            let proj = rctx.project_id.clone();
            let tid = rctx.task_id.clone();
            let created = ctrl
                .create_remote_terminal(&pid, &proj, &tid, cols, rows, reuse_existing)
                .await;

            let _ = this.update(cx, |this, cx| match created {
                Ok(payload) => {
                    let term_obj = payload.get("terminal").unwrap_or(&payload);
                    let Some(term_id) = term_obj
                        .get("id")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string)
                    else {
                        this.status_notice = Some("远端设备未返回有效的终端会话 ID".to_string());
                        cx.notify();
                        return;
                    };
                    let endpoint = match rctx
                        .controller
                        .resolve_remote_terminal_endpoint(&rctx.profile_id)
                    {
                        Ok(ep) => ep,
                        Err(err) => {
                            this.status_notice = Some(format_remote_terminal_error(&err));
                            cx.notify();
                            return;
                        }
                    };
                    let Some(rt_handle) = rctx.controller.local_hub().hub_runtime_handle() else {
                        this.status_notice =
                            Some("本机运行时未就绪，无法建立远端终端连接".to_string());
                        cx.notify();
                        return;
                    };

                    let tab_id = term_id.clone();
                    let tab_index = this.tabs.lock().map(|m| m.tab_count() + 1).unwrap_or(1);
                    let title = format!("远端终端 {tab_index}");

                    let close_ctrl = Arc::clone(&rctx.controller);
                    let close_pid = rctx.profile_id.clone();
                    let close_proj = rctx.project_id.clone();
                    let close_tid = rctx.task_id.clone();
                    let close_term = term_id.clone();
                    let on_close: Box<dyn FnOnce() + Send> = Box::new(move || {
                        let hub = close_ctrl.local_hub().clone();
                        hub.spawn_on_hub(async move {
                            let _ = close_ctrl
                                .close_remote_terminal(
                                    &close_pid,
                                    &close_proj,
                                    &close_tid,
                                    &close_term,
                                )
                                .await;
                        });
                    });

                    match WsRemoteTerminalSink::connect(
                        &rt_handle,
                        endpoint,
                        term_id,
                        None,
                        cols as u16,
                        rows as u16,
                        Arc::clone(&this.tabs),
                        tab_id.clone(),
                        Some(on_close),
                    ) {
                        Ok(sink) => {
                            if let Ok(mut mgr) = this.tabs.lock() {
                                if let Err(err) =
                                    mgr.attach_remote_stream(Some(tab_id), title, cols, rows, sink)
                                {
                                    this.status_notice = Some(format!("挂载远端终端失败: {err}"));
                                } else {
                                    this.status_notice = None;
                                }
                            }
                        }
                        Err(err) => {
                            this.status_notice =
                                Some(format_remote_terminal_error(&err.to_string()));
                        }
                    }
                    this.selection = None;
                    this.refresh_search();
                    cx.notify();
                }
                Err(err) => {
                    this.status_notice = Some(format_remote_terminal_error(&err));
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn open_new_tab(&mut self, cx: &mut Context<Self>) {
        if self.remote_ctx.is_some() {
            self.spawn_remote_tab(false, cx);
            return;
        }
        let (cols, rows) = self.current_grid_dims();
        let res = if let Ok(mut mgr) = self.tabs.lock() {
            if mgr.is_full() {
                Err(format!(
                    "每个任务最多同时打开 {MAX_TERMINALS_PER_TASK} 个终端标签"
                ))
            } else if let Some(ctx) = &self.hub_ctx {
                mgr.attach_hub_session(
                    Arc::clone(&ctx.manager),
                    CreateTerminalOptions {
                        project_root: ctx.project_root.clone(),
                        task_id: ctx.task_id.clone(),
                        cwd: ctx.cwd.clone(),
                        cols: Some(cols as i64),
                        rows: Some(rows as i64),
                        reuse_existing: false,
                        shell: ctx.shell.clone(),
                    },
                )
                .map(|_| ())
                .map_err(|e| e.to_string())
            } else {
                mgr.spawn_local_pty(self.fallback_cwd.clone(), None, cols, rows)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            }
        } else {
            Err("终端管理器锁不可用".to_string())
        };

        self.status_notice = res.err();
        self.selection = None;
        self.refresh_search();
        cx.notify();
    }

    pub fn close_tab(&mut self, tab_id: &str, cx: &mut Context<Self>) {
        if let Ok(mut mgr) = self.tabs.lock() {
            mgr.close_tab(tab_id);
        }
        self.selection = None;
        self.refresh_search();
        cx.notify();
    }

    pub fn select_tab(&mut self, tab_id: &str, cx: &mut Context<Self>) {
        if let Ok(mut mgr) = self.tabs.lock() {
            mgr.set_active_tab(tab_id);
        }
        self.selection = None;
        self.refresh_search();
        cx.notify();
    }

    pub fn clear_active(&mut self, cx: &mut Context<Self>) {
        if let Ok(mgr) = self.tabs.lock() {
            mgr.clear_active();
        }
        self.selection = None;
        self.refresh_search();
        cx.notify();
    }

    pub fn restart_active(&mut self, cx: &mut Context<Self>) {
        let active_id = self
            .tabs
            .lock()
            .ok()
            .and_then(|mgr| mgr.active_tab_id().map(str::to_string));
        if let Some(tab_id) = active_id {
            if self.remote_ctx.is_some() {
                if let Ok(mut mgr) = self.tabs.lock() {
                    mgr.close_tab(&tab_id);
                }
                self.spawn_remote_tab(false, cx);
                return;
            }
            if let Ok(mut mgr) = self.tabs.lock() {
                if let Err(err) = mgr.restart_tab(&tab_id) {
                    self.status_notice = Some(format!("重启终端失败: {err}"));
                } else {
                    self.status_notice = None;
                }
            }
            self.selection = None;
            self.refresh_search();
            cx.notify();
        } else if self.remote_ctx.is_some() {
            self.spawn_remote_tab(true, cx);
        }
    }

    fn reconnect_remote(&mut self, cx: &mut Context<Self>) {
        if self.remote_ctx.is_none() {
            return;
        }
        let active_id = self
            .tabs
            .lock()
            .ok()
            .and_then(|mgr| mgr.active_tab_id().map(str::to_string));
        if let Some(tab_id) = active_id
            && let Ok(mut mgr) = self.tabs.lock()
        {
            mgr.close_tab(&tab_id);
        }
        self.spawn_remote_tab(true, cx);
    }

    fn current_grid_dims(&self) -> (usize, usize) {
        self.tabs
            .lock()
            .ok()
            .and_then(|mgr| mgr.active_tab_info().map(|info| (info.cols, info.rows)))
            .unwrap_or((DEFAULT_COLS, DEFAULT_ROWS))
    }

    fn pixel_to_grid(&self, pos: Point<Pixels>) -> Option<GridPoint> {
        let bounds = self.canvas_bounds.lock().ok().and_then(|b| *b)?;
        let (cols, rows) = self.current_grid_dims();
        let rel_x = (f32::from(pos.x) - f32::from(bounds.origin.x) - PADDING_PX).max(0.0);
        let rel_y = (f32::from(pos.y) - f32::from(bounds.origin.y) - PADDING_PX).max(0.0);
        let col = ((rel_x / CELL_WIDTH_PX).floor() as usize).min(cols.saturating_sub(1));
        let row = ((rel_y / CELL_HEIGHT_PX).floor() as usize).min(rows.saturating_sub(1));
        Some(GridPoint::new(row, col))
    }

    fn copy_selection(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(sel) = self.selection else {
            return false;
        };
        let extracted = self
            .tabs
            .lock()
            .ok()
            .and_then(|mgr| mgr.extract_active_selection(sel))
            .unwrap_or_default();
        if extracted.is_empty() {
            return false;
        }
        cx.write_to_clipboard(ClipboardItem::new_string(extracted));
        self.selection = None;
        cx.notify();
        true
    }

    fn paste_from_clipboard(&mut self, cx: &mut Context<Self>) {
        let Some(item) = cx.read_from_clipboard() else {
            return;
        };
        let Some(text) = item.text() else {
            return;
        };
        if text.is_empty() {
            return;
        }
        if let Ok(mgr) = self.tabs.lock() {
            let bracketed = mgr.is_active_bracketed_paste();
            let bytes = encode_paste(&text, bracketed);
            let _ = mgr.write_active(&bytes);
        }
        self.selection = None;
        cx.notify();
    }

    fn refresh_search(&mut self) {
        if !self.search_open || self.search_query.is_empty() {
            self.search_matches.clear();
            self.active_match_index = None;
            return;
        }
        let matches = self
            .tabs
            .lock()
            .ok()
            .map(|mgr| mgr.search_active(&self.search_query, false))
            .unwrap_or_default();
        self.active_match_index = if matches.is_empty() {
            None
        } else {
            Some(matches.len() - 1)
        };
        self.search_matches = matches;
        self.scroll_to_active_match();
    }

    fn step_search(&mut self, forward: bool, cx: &mut Context<Self>) {
        if self.search_matches.is_empty() {
            return;
        }
        let len = self.search_matches.len();
        let next = match self.active_match_index {
            Some(idx) if forward => (idx + 1) % len,
            Some(idx) => (idx + len - 1) % len,
            None => 0,
        };
        self.active_match_index = Some(next);
        self.scroll_to_active_match();
        cx.notify();
    }

    fn scroll_to_active_match(&self) {
        let Some(idx) = self.active_match_index else {
            return;
        };
        let Some(target) = self.search_matches.get(idx) else {
            return;
        };
        if let Ok(mgr) = self.tabs.lock()
            && let Some(tab_id) = mgr.active_tab_id().map(str::to_string)
        {
            mgr.scroll_to_match(&tab_id, target);
        }
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, cx: &mut Context<Self>) {
        let ks = &ev.keystroke;
        let cmd_or_ctrl = ks.modifiers.platform || ks.modifiers.control;
        let lower_key = ks.key.to_ascii_lowercase();

        // Toggle search bar (Cmd/Ctrl+F)
        if cmd_or_ctrl && lower_key == "f" {
            self.search_open = !self.search_open;
            if self.search_open {
                self.refresh_search();
            } else {
                self.search_matches.clear();
                self.active_match_index = None;
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }

        // Route typing and clipboard paste to inline search bar when open
        if self.search_open {
            if lower_key == "escape" {
                self.search_open = false;
                self.search_matches.clear();
                self.active_match_index = None;
                cx.stop_propagation();
                cx.notify();
                return;
            }
            if lower_key == "enter" {
                self.step_search(!ks.modifiers.shift, cx);
                cx.stop_propagation();
                return;
            }
            if lower_key == "backspace" {
                self.search_query.pop();
                self.refresh_search();
                cx.stop_propagation();
                cx.notify();
                return;
            }
            if cmd_or_ctrl && lower_key == "v" {
                if let Some(item) = cx.read_from_clipboard()
                    && let Some(text) = item.text()
                {
                    let cleaned = text.replace(['\r', '\n'], " ");
                    if !cleaned.is_empty() {
                        self.search_query.push_str(&cleaned);
                        self.refresh_search();
                        cx.notify();
                    }
                }
                cx.stop_propagation();
                return;
            }
            if !cmd_or_ctrl
                && let Some(ch) = ks.key_char.as_deref()
                && !ch.is_empty()
            {
                self.search_query.push_str(ch);
                self.refresh_search();
                cx.stop_propagation();
                cx.notify();
                return;
            }
            // Never fall through to the live PTY while search bar is open.
            if !ks.modifiers.platform {
                cx.stop_propagation();
            }
            return;
        }

        // Clipboard Copy: Cmd+C, Ctrl+Shift+C, or Ctrl+C when selection is active
        if ks.modifiers.platform && lower_key == "c" {
            if self.copy_selection(cx) {
                cx.stop_propagation();
            }
            return;
        }
        if ks.modifiers.control && ks.modifiers.shift && lower_key == "c" {
            self.copy_selection(cx);
            cx.stop_propagation();
            return;
        }
        if ks.modifiers.control
            && lower_key == "c"
            && self.selection.is_some()
            && self.copy_selection(cx)
        {
            cx.stop_propagation();
            return;
        }

        // Clipboard Paste: Cmd+V, Ctrl+V, or Ctrl+Shift+V
        let is_paste_shortcut = (ks.modifiers.platform && lower_key == "v")
            || (ks.modifiers.control && lower_key == "v");
        if is_paste_shortcut {
            self.paste_from_clipboard(cx);
            cx.stop_propagation();
            return;
        }

        // Never forward macOS Cmd+<key> (platform modifier) into the PTY so app shortcuts
        // (Cmd+K, Cmd+B, Cmd+N, Cmd+Q, etc.) remain untouched and never leak raw letters.
        if ks.modifiers.platform {
            return;
        }

        // Shift+PageUp / Shift+PageDown scrollback
        if ks.modifiers.shift && lower_key == "pageup" {
            if let Ok(mgr) = self.tabs.lock() {
                let (_, rows) = self.current_grid_dims();
                mgr.scroll_active_lines(rows.max(1) as i32);
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }
        if ks.modifiers.shift && lower_key == "pagedown" {
            if let Ok(mgr) = self.tabs.lock() {
                let (_, rows) = self.current_grid_dims();
                mgr.scroll_active_lines(-(rows.max(1) as i32));
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }

        // Normal VT key encoding (including Ctrl+K / Ctrl+B / Ctrl+N / Ctrl+C / etc.)
        if let Some(bytes) = encode_key_input(
            &lower_key,
            ks.modifiers.control,
            ks.modifiers.alt,
            ks.modifiers.shift,
            ks.key_char.as_deref(),
        ) {
            if let Ok(mgr) = self.tabs.lock() {
                let _ = mgr.write_active(&bytes);
            }
            self.selection = None;
            cx.stop_propagation();
            cx.notify();
        }
    }
}

fn rgb_to_hsla(c: Rgb8) -> Hsla {
    rgb(c.to_hex_u32()).into()
}

fn paint_terminal(
    bounds: Bounds<Pixels>,
    data: &TerminalPaintData,
    window: &mut Window,
    cx: &mut App,
) {
    let snapshot = &data.snapshot;
    let colors = data.colors;
    window.paint_quad(fill(bounds, colors.base_bg));

    let origin_x = f32::from(bounds.origin.x) + PADDING_PX;
    let origin_y = f32::from(bounds.origin.y) + PADDING_PX;
    let max_y = f32::from(bounds.origin.y) + f32::from(bounds.size.height);

    let mono_regular = font("monospace");
    let font_size = px(FONT_SIZE_PX);
    let line_height = px(CELL_HEIGHT_PX);

    for (row_idx, row) in snapshot.grid.iter().enumerate() {
        let y = origin_y + (row_idx as f32) * CELL_HEIGHT_PX;
        if y + CELL_HEIGHT_PX > max_y {
            break;
        }

        // 1. Paint non-default cell backgrounds & selection highlights
        for (col_idx, cell) in row.iter().enumerate() {
            let x = origin_x + (col_idx as f32) * CELL_WIDTH_PX;
            let cell_rect = Bounds::new(point(px(x), px(y)), size(px(CELL_WIDTH_PX), line_height));

            if cell.bg != DEFAULT_BG {
                window.paint_quad(fill(cell_rect, rgb_to_hsla(cell.bg)));
            }
            if data
                .selection
                .is_some_and(|sel| sel.contains(row_idx, col_idx))
            {
                window.paint_quad(fill(cell_rect, colors.selection_bg));
            }
        }

        // 2. Paint search match highlights visible on this row
        for (idx, m) in data.search_matches.iter().enumerate() {
            if m.viewport_row(snapshot.display_offset, snapshot.rows) == Some(row_idx) {
                let start_col = m.start_col.min(snapshot.cols);
                let end_col = m.end_col.min(snapshot.cols);
                if end_col > start_col {
                    let x = origin_x + (start_col as f32) * CELL_WIDTH_PX;
                    let w = ((end_col - start_col) as f32) * CELL_WIDTH_PX;
                    let rect = Bounds::new(point(px(x), px(y)), size(px(w), line_height));
                    let fill_color = if data.active_match_index == Some(idx) {
                        colors.active_match_bg
                    } else {
                        colors.match_bg
                    };
                    window.paint_quad(fill(rect, fill_color));
                }
            }
        }

        // 3. Build coalesced TextRuns preserving color, bold, italic, underline, AND strikethrough
        let mut row_text = String::with_capacity(row.len());
        let mut runs: Vec<TextRun> = Vec::new();

        for cell in row {
            let start_len = row_text.len();
            row_text.push(cell.c);
            let char_bytes = row_text.len() - start_len;
            let color = if cell.fg == DEFAULT_FG {
                colors.base_fg
            } else {
                rgb_to_hsla(cell.fg)
            };
            let want_weight = if cell.bold {
                FontWeight::BOLD
            } else {
                FontWeight::NORMAL
            };
            let want_style = if cell.italic {
                FontStyle::Italic
            } else {
                FontStyle::Normal
            };

            if let Some(last) = runs.last_mut()
                && last.color == color
                && last.font.weight == want_weight
                && last.font.style == want_style
                && last.underline.is_some() == cell.underline
                && last.strikethrough.is_some() == cell.strikethrough
            {
                last.len += char_bytes;
                continue;
            }

            let mut run_font = mono_regular.clone();
            run_font.weight = want_weight;
            run_font.style = want_style;

            runs.push(TextRun {
                len: char_bytes,
                font: run_font,
                color,
                background_color: None,
                underline: if cell.underline {
                    Some(UnderlineStyle {
                        thickness: px(1.0),
                        color: Some(color),
                        wavy: false,
                    })
                } else {
                    None
                },
                strikethrough: if cell.strikethrough {
                    Some(StrikethroughStyle {
                        thickness: px(1.0),
                        color: Some(color),
                    })
                } else {
                    None
                },
            });
        }

        if row_text.bytes().any(|b| b != b' ') {
            let shaped = window.text_system().shape_line(
                SharedString::from(row_text),
                font_size,
                &runs,
                Some(px(CELL_WIDTH_PX)),
            );
            let _ = shaped.paint(
                point(px(origin_x), px(y)),
                line_height,
                TextAlign::Left,
                None,
                window,
                cx,
            );
        }
    }

    // 4. Paint block cursor
    if snapshot.cursor_visible {
        let cx_px = origin_x + (snapshot.cursor_col as f32) * CELL_WIDTH_PX;
        let cy_px = origin_y + (snapshot.cursor_row as f32) * CELL_HEIGHT_PX;
        let cursor_rect = Bounds::new(
            point(px(cx_px), px(cy_px)),
            size(px(CELL_WIDTH_PX), line_height),
        );
        window.paint_quad(fill(cursor_rect, colors.cursor_color));
    }
}

impl Focusable for GpuTerminalView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for GpuTerminalView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let dark_palette = MangosteenColorPalette::plum_dark();
        let border = p.border.to_hsla();
        let bar_bg = p.surface_sunken.to_hsla();
        let fg = p.text_primary.to_hsla();
        let muted = p.text_secondary.to_hsla();
        let tertiary = p.text_tertiary.to_hsla();
        let brand = p.brand.to_hsla();
        let green = p.success.raw.to_hsla();
        let is_focused = self.focus_handle.is_focused(window);

        let paint_colors = TerminalThemeColors {
            base_bg: if tokens.mode.is_dark() {
                p.surface_navigator.to_hsla()
            } else {
                dark_palette.surface_paper.to_hsla()
            },
            base_fg: dark_palette.text_primary.to_hsla(),
            selection_bg: p.brand.with_alpha(0.32).to_hsla(),
            match_bg: p.warning.raw.with_alpha(0.28).to_hsla(),
            active_match_bg: p.warning.raw.with_alpha(0.58).to_hsla(),
            cursor_color: dark_palette.brand.with_alpha(0.75).to_hsla(),
        };

        let (tabs, active_id, is_full) = self
            .tabs
            .lock()
            .map(|mgr| {
                (
                    mgr.tabs(),
                    mgr.active_tab_id().map(str::to_string),
                    mgr.is_full(),
                )
            })
            .unwrap_or_else(|_| (Vec::new(), None, false));

        let active_disconnected = active_id.as_deref().is_some_and(|aid| {
            tabs.iter()
                .find(|t| t.id == aid)
                .is_some_and(|t| !matches!(t.status, TerminalTabStatus::Running))
        });
        let show_remote_reconnect =
            self.remote_ctx.is_some() && (active_disconnected || tabs.is_empty());

        let tabs_for_canvas = Arc::clone(&self.tabs);
        let bounds_for_canvas = Arc::clone(&self.canvas_bounds);
        let selection_for_canvas = self.selection;
        let matches_for_canvas = self.search_matches.clone();
        let active_match_for_canvas = self.active_match_index;

        v_flex()
            .size_full()
            .rounded(px(tokens.radius.panel))
            .border_1()
            .border_color(if is_focused { brand } else { border })
            .overflow_hidden()
            // Tab strip & controls
            .child(
                h_flex()
                    .w_full()
                    .px_2()
                    .py_1()
                    .bg(bar_bg)
                    .border_b_1()
                    .border_color(border)
                    .justify_between()
                    .items_center()
                    .flex_wrap()
                    .gap_2()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_1()
                            .flex_wrap()
                            .children(tabs.iter().map(|tab| {
                                let is_active = active_id.as_deref() == Some(tab.id.as_str());
                                let tab_id_select = tab.id.clone();
                                let tab_id_close = tab.id.clone();
                                let dot_color = match tab.status {
                                    TerminalTabStatus::Running => green,
                                    TerminalTabStatus::Exited(_) | TerminalTabStatus::Detached => {
                                        tertiary
                                    }
                                };

                                h_flex()
                                    .id(SharedString::from(format!("mgs-term-tab-{}", tab.id)))
                                    .items_center()
                                    .gap_1p5()
                                    .px_2()
                                    .py_0p5()
                                    .rounded(px(tokens.radius.sm))
                                    .bg(if is_active {
                                        p.surface_paper.to_hsla()
                                    } else {
                                        transparent_black()
                                    })
                                    .border_1()
                                    .border_color(if is_active { brand } else { border })
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.select_tab(&tab_id_select, cx);
                                        window.focus(&this.focus_handle, cx);
                                    }))
                                    .child(div().size(px(6.0)).rounded_full().bg(dot_color))
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(if is_active { fg } else { muted })
                                            .child(tab.title.clone()),
                                    )
                                    .child(
                                        native_icon_button(
                                            SharedString::from(format!(
                                                "mgs-term-close-{}",
                                                tab.id
                                            )),
                                            20.0,
                                            false,
                                            &tokens,
                                        )
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.close_tab(&tab_id_close, cx);
                                        }))
                                        .child(icon(
                                            LucideIcon::X,
                                            IconSize::Xs,
                                            tertiary,
                                        )),
                                    )
                            }))
                            .when(!is_full, |row| {
                                row.child(
                                    native_icon_button("mgs-term-new-tab", 24.0, false, &tokens)
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.open_new_tab(cx);
                                            window.focus(&this.focus_handle, cx);
                                        }))
                                        .child(icon(LucideIcon::Plus, IconSize::Xs, muted)),
                                )
                            })
                            .when(!tabs.is_empty(), |row| {
                                row.child(
                                    div()
                                        .px_1p5()
                                        .py_0p5()
                                        .rounded(px(tokens.radius.xs))
                                        .text_xs()
                                        .text_color(if is_full {
                                            p.warning.text.to_hsla()
                                        } else {
                                            tertiary
                                        })
                                        .child(format!(
                                            "{}/{}",
                                            tabs.len(),
                                            MAX_TERMINALS_PER_TASK
                                        )),
                                )
                            }),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap_1()
                            .flex_wrap()
                            .when_some(self.status_notice.clone(), |row, msg| {
                                row.child(div().text_xs().text_color(muted).truncate().child(msg))
                            })
                            .when(show_remote_reconnect, |row| {
                                row.child(
                                    Button::new("mgs-term-reconnect")
                                        .small()
                                        .outline()
                                        .label("重连")
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.reconnect_remote(cx);
                                            window.focus(&this.focus_handle, cx);
                                        })),
                                )
                            })
                            .child(
                                Button::new("mgs-term-search-toggle")
                                    .small()
                                    .ghost()
                                    .label("查找")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.search_open = !this.search_open;
                                        if this.search_open {
                                            this.refresh_search();
                                        }
                                        window.focus(&this.focus_handle, cx);
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("mgs-term-clear")
                                    .small()
                                    .ghost()
                                    .label("清屏")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.clear_active(cx);
                                    })),
                            )
                            .child(
                                Button::new("mgs-term-restart")
                                    .small()
                                    .ghost()
                                    .label("重启")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.restart_active(cx);
                                    })),
                            ),
                    ),
            )
            // Optional incremental search bar
            .when(self.search_open, |col| {
                let match_summary = if self.search_matches.is_empty() {
                    "0 项匹配".to_string()
                } else {
                    format!(
                        "{}/{}",
                        self.active_match_index.map(|i| i + 1).unwrap_or(0),
                        self.search_matches.len()
                    )
                };
                col.child(
                    h_flex()
                        .w_full()
                        .px_2()
                        .py_1()
                        .bg(bar_bg)
                        .border_b_1()
                        .border_color(border)
                        .justify_between()
                        .items_center()
                        .gap_2()
                        .child(div().text_xs().text_color(fg).truncate().child(format!(
                            "查找：{} ({match_summary})",
                            if self.search_query.is_empty() {
                                "直接键入或粘贴关键词…"
                            } else {
                                self.search_query.as_str()
                            }
                        )))
                        .child(
                            h_flex()
                                .gap_1()
                                .flex_shrink_0()
                                .child(
                                    Button::new("mgs-term-search-prev")
                                        .small()
                                        .ghost()
                                        .label("上一处")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.step_search(false, cx);
                                        })),
                                )
                                .child(
                                    Button::new("mgs-term-search-next")
                                        .small()
                                        .ghost()
                                        .label("下一处")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.step_search(true, cx);
                                        })),
                                )
                                .child(
                                    native_icon_button(
                                        "mgs-term-search-close",
                                        24.0,
                                        false,
                                        &tokens,
                                    )
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.search_open = false;
                                        this.search_matches.clear();
                                        this.active_match_index = None;
                                        cx.notify();
                                    }))
                                    .child(icon(
                                        LucideIcon::X,
                                        IconSize::Xs,
                                        muted,
                                    )),
                                ),
                        ),
                )
            })
            // GPU Terminal Canvas OR Empty-State CTA when all tabs are closed
            .child(if tabs.is_empty() {
                div()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .bg(p.surface_paper.to_hsla())
                    .child(empty_state(
                        icon(LucideIcon::Terminal, IconSize::Md, tertiary).into_any_element(),
                        self.status_notice
                            .clone()
                            .unwrap_or_else(|| "暂无打开的终端标签".to_string()),
                        Some(
                            Button::new("mgs-term-empty-new")
                                .primary()
                                .small()
                                .label(if self.remote_ctx.is_some() {
                                    "连接远端终端"
                                } else {
                                    "新建终端"
                                })
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.open_new_tab(cx);
                                    window.focus(&this.focus_handle, cx);
                                }))
                                .into_any_element(),
                        ),
                        &tokens,
                    ))
                    .into_any_element()
            } else {
                div()
                    .id("mgs-gpu-terminal-canvas")
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .overflow_hidden()
                    .track_focus(&self.focus_handle)
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                            window.focus(&this.focus_handle, cx);
                            if let Some(pt) = this.pixel_to_grid(ev.position) {
                                this.selection = Some(SelectionRange::new(pt, pt));
                                this.dragging_selection = true;
                            }
                            cx.notify();
                        }),
                    )
                    .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, _window, cx| {
                        if !this.dragging_selection {
                            return;
                        }
                        if let Some(pt) = this.pixel_to_grid(ev.position) {
                            if let Some(sel) = &mut this.selection {
                                sel.head = pt;
                            } else {
                                this.selection = Some(SelectionRange::new(pt, pt));
                            }
                            cx.notify();
                        }
                    }))
                    .on_mouse_up(
                        MouseButton::Left,
                        cx.listener(|this, _ev: &MouseUpEvent, _window, cx| {
                            if this.dragging_selection {
                                this.dragging_selection = false;
                                // Clear zero-cell click selection so cursor typing stays clean.
                                if let Some(sel) = this.selection
                                    && sel.anchor == sel.head
                                {
                                    this.selection = None;
                                }
                                cx.notify();
                            }
                        }),
                    )
                    .on_scroll(cx.listener(|this, ev: &ScrollEvent, _window, cx| {
                        let delta_y = f32::from(ev.delta.pixel_delta(px(CELL_HEIGHT_PX)).y);
                        this.scroll_accumulator_px += delta_y;
                        let lines = (this.scroll_accumulator_px / CELL_HEIGHT_PX).trunc() as i32;
                        if lines != 0 {
                            this.scroll_accumulator_px -= (lines as f32) * CELL_HEIGHT_PX;
                            if let Ok(mgr) = this.tabs.lock() {
                                mgr.scroll_active_lines(lines);
                                cx.notify();
                            }
                        }
                    }))
                    .on_key_down(cx.listener(|this, ev: &KeyDownEvent, _window, cx| {
                        this.handle_key_down(ev, cx);
                    }))
                    .child(
                        canvas(
                            move |bounds, _window, _cx| {
                                if let Ok(mut slot) = bounds_for_canvas.lock() {
                                    *slot = Some(bounds);
                                }
                                let usable_w = (f32::from(bounds.size.width) - PADDING_PX * 2.0)
                                    .max(CELL_WIDTH_PX * 10.0);
                                let usable_h = (f32::from(bounds.size.height) - PADDING_PX * 2.0)
                                    .max(CELL_HEIGHT_PX * 4.0);
                                let target_cols = (usable_w / CELL_WIDTH_PX).floor() as usize;
                                let target_rows = (usable_h / CELL_HEIGHT_PX).floor() as usize;

                                let snapshot = if let Ok(mgr) = tabs_for_canvas.lock() {
                                    let _ = mgr.resize_active(target_cols, target_rows);
                                    mgr.active_snapshot().unwrap_or_else(|| {
                                        TerminalVt::new(target_cols, target_rows).snapshot()
                                    })
                                } else {
                                    TerminalVt::new(DEFAULT_COLS, DEFAULT_ROWS).snapshot()
                                };

                                TerminalPaintData {
                                    snapshot,
                                    selection: selection_for_canvas,
                                    search_matches: matches_for_canvas.clone(),
                                    active_match_index: active_match_for_canvas,
                                    colors: paint_colors,
                                }
                            },
                            move |bounds, paint_data, window, cx| {
                                paint_terminal(bounds, &paint_data, window, cx);
                            },
                        )
                        .size_full(),
                    )
                    .into_any_element()
            })
    }
}
