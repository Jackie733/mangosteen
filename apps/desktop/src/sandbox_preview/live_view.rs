//! Native GPUI Live Dev Server Preview (`LivePreviewView`) backed by `PreviewManager`
//! and lazy `gpui-webview` (`wry`).
//!
//! Features:
//! - Full Dev Server lifecycle: Start / Stop / Restart, inline command override, save to
//!   `.mangosteen/project.json` (`worktree.previewCommand`), and zero-config detection
//! - Embedded browser chrome: Back / Forward / Reload, editable URL/path bar with SPA sync,
//!   Desktop / Tablet (768px) / Mobile (390px) viewport presets, Zoom cycle, External browser
//!   launch, and single-mount Fullscreen immersion
//! - In-page IPC bridge (`build_live_preview_init_script`): captures runtime `console.error` /
//!   `console.warn` / `unhandledrejection` / failed `fetch` requests AND powers the Plum-highlighted
//!   Visual Element Picker that attaches structured DOM/CSS context chips directly to Composer
//! - Collapsible Server Logs + Runtime Console diagnostics drawer with one-click "发给 Agent 修复"
//! - Strictly lazy (0 WebViews at startup), shares `SharedSandboxSlots` 4-slot LRU budget, and
//!   obeys `set_visible(false)` whenever collapsed, switching tabs/modes, or opening modals.

use std::sync::Arc;
use std::time::Duration;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::component::{ActiveTheme as _, Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use gpui_webview::WebView;
use mgs_protocol::GENERAL_WORKSPACE_ID;

use crate::state::{DesktopAppController, PreviewContextKind, TaskPreviewStatusSummary};
use crate::theme::RgbaColor;
use crate::theme::ui_kit::{
    IconSize, InlineBannerTone, checkbox_row, current_tokens, icon, inline_banner,
    native_icon_button, recessed_segment_item, recessed_segment_track, status_dot, status_pill,
};

use super::html_sandbox::create_sandbox_instance_token;
use super::live_model::{
    LiveConsoleLevel, LiveDrawerTab, LivePreviewIpcEvent, LivePreviewModel, LiveViewportPreset,
    build_live_preview_init_script, format_console_errors_chip, format_picked_element_chip,
    format_server_log_error_chip, normalize_preview_navigation_url, parse_live_preview_ipc,
};
use super::slots::SharedSandboxSlots;

/// Events emitted by `LivePreviewView` to its parent `RightInspectorPanel`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LivePreviewEvent {
    /// Requests entering or exiting full-window single-mount fullscreen overlay.
    SetFullscreen(bool),
}

type TaskKey = (String, String, String);

pub struct LivePreviewView {
    controller: Arc<DesktopAppController>,
    slot_id: String,
    ipc_token: String,
    slots: SharedSandboxSlots,
    bound_task: Option<TaskKey>,
    is_general_workspace: bool,
    model: LivePreviewModel,
    visible: bool,
    fullscreen: bool,
    editing_command: bool,
    persist_command: bool,
    copied_logs: bool,
    loaded_url: Option<String>,
    cmd_input: Entity<InputState>,
    url_input: Entity<InputState>,
    log_filter_input: Entity<InputState>,
    webview: Option<Entity<WebView>>,
    ipc_tx: smol::channel::Sender<String>,
    evict_tx: smol::channel::Sender<()>,
    _ipc_task: Task<()>,
    _evict_task: Task<()>,
    _poll_task: Option<Task<()>>,
    _op_task: Option<Task<()>>,
    _copy_reset_task: Option<Task<()>>,
    _subs: Vec<Subscription>,
}

impl EventEmitter<LivePreviewEvent> for LivePreviewView {}

impl Drop for LivePreviewView {
    fn drop(&mut self) {
        self.webview = None;
        self.slots.release(&self.slot_id);
    }
}

impl LivePreviewView {
    pub fn new(
        controller: Arc<DesktopAppController>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let ipc_token = create_sandbox_instance_token();
        let slot_id = format!("live-preview-{ipc_token}");
        let slots = SharedSandboxSlots::global().clone();

        let cmd_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("开发服务启动命令，例如 pnpm run dev / npm run dev")
        });
        let url_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("输入路径或 URL，例如 /dashboard (Enter 跳转)")
        });
        let log_filter_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("筛选日志关键字…"));

        let sub_cmd = cx.subscribe_in(
            &cmd_input,
            window,
            |this, _state, ev: &InputEvent, window, cx| {
                if matches!(ev, InputEvent::PressEnter { .. }) {
                    this.start_preview(window, cx);
                }
            },
        );
        let sub_url = cx.subscribe_in(
            &url_input,
            window,
            |this, state, ev: &InputEvent, window, cx| {
                if matches!(ev, InputEvent::PressEnter { .. }) {
                    let raw = state.read(cx).value().to_string();
                    this.navigate_to_input(&raw, window, cx);
                }
            },
        );
        let sub_filter = cx.subscribe(&log_filter_input, |this, state, ev: &InputEvent, cx| {
            if matches!(ev, InputEvent::Change) {
                this.model.log_filter = state.read(cx).value().to_string();
                cx.notify();
            }
        });

        let (ipc_tx, ipc_rx) = smol::channel::unbounded::<String>();
        let token_for_ipc = ipc_token.clone();
        let ipc_task = cx.spawn_in(window, async move |this, cx| {
            while let Ok(raw) = ipc_rx.recv().await {
                if let Some(event) = parse_live_preview_ipc(&raw, &token_for_ipc) {
                    let alive = this
                        .update_in(cx, |this, window, cx| {
                            this.handle_ipc_event(event, window, cx);
                        })
                        .is_ok();
                    if !alive {
                        break;
                    }
                }
            }
        });

        let (evict_tx, evict_rx) = smol::channel::unbounded::<()>();
        let evict_task = cx.spawn(async move |this, cx| {
            while evict_rx.recv().await.is_ok() {
                let alive = this
                    .update(cx, |this, cx| {
                        this.evict_webview(cx);
                    })
                    .is_ok();
                if !alive {
                    break;
                }
            }
        });

        let quit_sub = cx.on_app_quit(|this, cx| {
            this.destroy_webview(cx);
            async {}
        });

        Self {
            controller,
            slot_id,
            ipc_token,
            slots,
            bound_task: None,
            is_general_workspace: false,
            model: LivePreviewModel::default(),
            visible: false,
            fullscreen: false,
            editing_command: false,
            persist_command: false,
            copied_logs: false,
            loaded_url: None,
            cmd_input,
            url_input,
            log_filter_input,
            webview: None,
            ipc_tx,
            evict_tx,
            _ipc_task: ipc_task,
            _evict_task: evict_task,
            _poll_task: None,
            _op_task: None,
            _copy_reset_task: None,
            _subs: vec![sub_cmd, sub_url, sub_filter, quit_sub],
        }
    }

    #[must_use]
    pub fn is_fullscreen(&self) -> bool {
        self.fullscreen
    }

    #[must_use]
    pub fn model(&self) -> &LivePreviewModel {
        &self.model
    }

    pub fn set_fullscreen(&mut self, fullscreen: bool, cx: &mut Context<Self>) {
        if self.fullscreen == fullscreen {
            return;
        }
        self.fullscreen = fullscreen;
        cx.notify();
    }

    /// Strictly propagates native OS WebView visibility (`show`/`hide`).
    pub fn set_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
        self.visible = visible;
        if let Some(wv) = &self.webview {
            wv.update(cx, |view, _| {
                if visible && self.model.is_running() {
                    view.show();
                } else {
                    view.hide();
                }
            });
        }
        cx.notify();
    }

    /// Binds to the active task; destroys any previous task's mounted WebView and refreshes status.
    pub fn bind_task(
        &mut self,
        profile_id: Option<String>,
        project_id: Option<String>,
        task_id: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let is_general = project_id
            .as_deref()
            .is_some_and(|pid| pid == GENERAL_WORKSPACE_ID);
        let next_key = match (project_id, task_id) {
            (Some(pid), Some(tid)) if !is_general => {
                Some((profile_id.unwrap_or_else(|| "local".to_string()), pid, tid))
            }
            _ => None,
        };
        if self.bound_task == next_key && self.is_general_workspace == is_general {
            if let Some((ref prof, ref proj, ref tid)) = self.bound_task
                && let Some(cached) = self.controller.cached_task_preview(Some(prof), proj, tid)
                && cached != self.model.status
            {
                self.apply_preview_status(cached, window, cx);
            }
            return;
        }

        self.bound_task = next_key.clone();
        self.is_general_workspace = is_general;
        self._poll_task = None;
        self._op_task = None;
        self.editing_command = false;
        self.persist_command = false;
        self.destroy_webview(cx);
        self.loaded_url = None;
        self.model.reset_for_task_switch();
        self.url_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.cmd_input
            .update(cx, |s, cx| s.set_value("", window, cx));

        if let Some((ref prof, ref proj, ref tid)) = next_key {
            if let Some(cached) = self.controller.cached_task_preview(Some(prof), proj, tid) {
                self.apply_preview_status(cached, window, cx);
            }
            self.refresh_status(window, cx);
        }
        cx.notify();
    }

    /// Refreshes the bound task's Dev Server status & log tail from the Hub.
    pub fn refresh_status(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((prof, proj, tid)) = self.bound_task.clone() else {
            return;
        };
        let ctrl = Arc::clone(&self.controller);
        let expected_key = (prof.clone(), proj.clone(), tid.clone());
        cx.spawn_in(window, async move |this, cx| {
            let res = ctrl.get_task_preview(Some(&prof), &proj, &tid).await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.bound_task.as_ref() != Some(&expected_key) {
                    return;
                }
                match res {
                    Ok(summary) => {
                        this.model.action_error = None;
                        this.apply_preview_status(summary, window, cx);
                    }
                    Err(err) => {
                        this.model.action_error = Some(err);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn apply_preview_status(
        &mut self,
        summary: TaskPreviewStatusSummary,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let cmd_text = summary.command.clone();
        let next_url = summary.url.clone();
        let was_running = self.model.is_running();
        self.model.apply_status(summary);

        if !cmd_text.is_empty() && !self.editing_command {
            let cur_val = self.cmd_input.read(cx).value().to_string();
            if cur_val.trim().is_empty() || cur_val != cmd_text {
                self.cmd_input
                    .update(cx, |s, cx| s.set_value(cmd_text, window, cx));
            }
        }

        if self.model.is_running() {
            self._poll_task = None;
            if let Some(url) = next_url {
                if !was_running || self.url_input.read(cx).value().trim().is_empty() {
                    self.url_input
                        .update(cx, |s, cx| s.set_value(url.clone(), window, cx));
                }
                if self.visible {
                    self.ensure_webview_loaded(&url, window, cx);
                }
            }
        } else {
            if self.webview.is_some() {
                self.destroy_webview(cx);
                self.loaded_url = None;
            }
            if self.model.is_starting() {
                self.model.drawer_open = true;
                self.model.drawer_tab = LiveDrawerTab::ServerLogs;
                self.ensure_starting_poll(window, cx);
            } else {
                self._poll_task = None;
            }
        }
    }

    fn ensure_starting_poll(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self._poll_task.is_some() {
            return;
        }
        let Some((prof, proj, tid)) = self.bound_task.clone() else {
            return;
        };
        let ctrl = Arc::clone(&self.controller);
        let expected_key = (prof.clone(), proj.clone(), tid.clone());
        self._poll_task = Some(cx.spawn_in(window, async move |this, cx| {
            for _ in 0..40 {
                smol::Timer::after(Duration::from_millis(1200)).await;
                let res = ctrl.get_task_preview(Some(&prof), &proj, &tid).await;
                let keep_polling = this
                    .update_in(cx, |this, window, cx| {
                        if this.bound_task.as_ref() != Some(&expected_key) {
                            return false;
                        }
                        if let Ok(summary) = res {
                            let still_starting = summary.state == "starting";
                            this.apply_preview_status(summary, window, cx);
                            cx.notify();
                            still_starting
                        } else {
                            false
                        }
                    })
                    .unwrap_or(false);
                if !keep_polling {
                    break;
                }
            }
        }));
    }

    pub fn start_preview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((prof, proj, tid)) = self.bound_task.clone() else {
            return;
        };
        let typed_cmd = self.cmd_input.read(cx).value().trim().to_string();
        let command_override = (!typed_cmd.is_empty()).then_some(typed_cmd);
        let persist = self.persist_command;

        self.model.busy = true;
        self.model.action_error = None;
        self.model.status_notice = None;
        self.model.status.state = "starting".to_string();
        self.model.drawer_open = true;
        self.model.drawer_tab = LiveDrawerTab::ServerLogs;
        self.editing_command = false;
        self.ensure_starting_poll(window, cx);
        cx.notify();

        let ctrl = Arc::clone(&self.controller);
        let expected_key = (prof.clone(), proj.clone(), tid.clone());
        self._op_task = Some(cx.spawn_in(window, async move |this, cx| {
            let res = ctrl
                .start_task_preview(Some(&prof), &proj, &tid, command_override, persist)
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.bound_task.as_ref() != Some(&expected_key) {
                    return;
                }
                this.model.busy = false;
                this._poll_task = None;
                match res {
                    Ok(summary) => {
                        this.model.action_error = None;
                        if persist {
                            this.model.status_notice =
                                Some("已启动预览并将命令保存为项目默认".to_string());
                        }
                        this.apply_preview_status(summary, window, cx);
                    }
                    Err(err) => {
                        this.model.action_error = Some(err);
                        if let Some(cached) =
                            this.controller
                                .cached_task_preview(Some(&prof), &proj, &tid)
                        {
                            this.apply_preview_status(cached, window, cx);
                        }
                    }
                }
                cx.notify();
            });
        }));
    }

    pub fn stop_preview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((prof, proj, tid)) = self.bound_task.clone() else {
            return;
        };
        self.model.busy = true;
        self.model.action_error = None;
        self._poll_task = None;
        self.destroy_webview(cx);
        self.loaded_url = None;
        cx.notify();

        let ctrl = Arc::clone(&self.controller);
        let expected_key = (prof.clone(), proj.clone(), tid.clone());
        self._op_task = Some(cx.spawn_in(window, async move |this, cx| {
            let res = ctrl.stop_task_preview(Some(&prof), &proj, &tid).await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.bound_task.as_ref() != Some(&expected_key) {
                    return;
                }
                this.model.busy = false;
                match res {
                    Ok(summary) => this.apply_preview_status(summary, window, cx),
                    Err(err) => this.model.action_error = Some(err),
                }
                cx.notify();
            });
        }));
    }

    pub fn restart_preview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((prof, proj, tid)) = self.bound_task.clone() else {
            return;
        };
        let typed_cmd = self.cmd_input.read(cx).value().trim().to_string();
        let command_override = (!typed_cmd.is_empty()).then_some(typed_cmd);
        let persist = self.persist_command;

        self.model.busy = true;
        self.model.action_error = None;
        self.model.clear_console();
        self.destroy_webview(cx);
        self.loaded_url = None;
        self.model.status.state = "starting".to_string();
        self.model.drawer_open = true;
        self.model.drawer_tab = LiveDrawerTab::ServerLogs;
        self.ensure_starting_poll(window, cx);
        cx.notify();

        let ctrl = Arc::clone(&self.controller);
        let expected_key = (prof.clone(), proj.clone(), tid.clone());
        self._op_task = Some(cx.spawn_in(window, async move |this, cx| {
            let _ = ctrl.stop_task_preview(Some(&prof), &proj, &tid).await;
            let res = ctrl
                .start_task_preview(Some(&prof), &proj, &tid, command_override, persist)
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.bound_task.as_ref() != Some(&expected_key) {
                    return;
                }
                this.model.busy = false;
                this._poll_task = None;
                match res {
                    Ok(summary) => this.apply_preview_status(summary, window, cx),
                    Err(err) => {
                        this.model.action_error = Some(err);
                        if let Some(cached) =
                            this.controller
                                .cached_task_preview(Some(&prof), &proj, &tid)
                        {
                            this.apply_preview_status(cached, window, cx);
                        }
                    }
                }
                cx.notify();
            });
        }));
    }

    fn save_command_only(&mut self, cx: &mut Context<Self>) {
        let Some((prof, proj, _tid)) = self.bound_task.clone() else {
            return;
        };
        let cmd = self.cmd_input.read(cx).value().trim().to_string();
        let ctrl = Arc::clone(&self.controller);
        cx.spawn(async move |this, cx| {
            let res = ctrl
                .save_project_preview_command(Some(&prof), &proj, (!cmd.is_empty()).then_some(cmd))
                .await;
            let _ = this.update(cx, |this, cx| {
                match res {
                    Ok(()) => {
                        this.model.action_error = None;
                        this.model.status_notice =
                            Some("已将预览命令保存到 .mangosteen/project.json".to_string());
                    }
                    Err(err) => this.model.action_error = Some(err),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn ensure_webview_loaded(&mut self, url: &str, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(wv) = &self.webview {
            if self.loaded_url.as_deref() != Some(url) {
                let target = url.to_string();
                wv.update(cx, |view, _| view.load_url(&target));
                self.loaded_url = Some(target);
            }
            wv.update(cx, |view, _| {
                if self.visible {
                    view.show();
                } else {
                    view.hide();
                }
            });
            return;
        }
        self.mount_webview(url, window, cx);
    }

    fn mount_webview(&mut self, url: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.webview.is_some() {
            return;
        }
        let evict_tx = self.evict_tx.clone();
        self.slots.claim(
            self.slot_id.clone(),
            false,
            Some(Arc::new(move || {
                let _ = evict_tx.try_send(());
            })),
        );

        let init_script = build_live_preview_init_script(&self.ipc_token);
        let ipc_tx = self.ipc_tx.clone();
        let builder = wry::WebViewBuilder::new()
            .with_initialization_script(&init_script)
            .with_ipc_handler(move |req: wry::http::Request<String>| {
                let _ = ipc_tx.try_send(req.into_body());
            })
            .with_url(url);

        #[cfg(debug_assertions)]
        let builder = builder.with_devtools(true);

        match WebView::build(builder, window, cx) {
            Ok(mut native_wv) => {
                let _ = native_wv.set_zoom(self.model.zoom.factor());
                if !self.visible {
                    native_wv.hide();
                }
                let entity = cx.new(|_| native_wv);
                self.webview = Some(entity);
                self.loaded_url = Some(url.to_string());
                self.model.action_error = None;
            }
            Err(err) => {
                self.slots.release(&self.slot_id);
                self.model.action_error = Some(format!(
                    "内嵌 WebView 挂载失败（可点击外置浏览器按钮打开）: {err}"
                ));
            }
        }
        cx.notify();
    }

    pub fn destroy_webview(&mut self, cx: &mut Context<Self>) {
        if let Some(wv) = self.webview.take() {
            wv.update(cx, |view, _| view.hide());
            drop(wv);
        }
        self.slots.release(&self.slot_id);
        self.model.picker_active = false;
    }

    fn evict_webview(&mut self, cx: &mut Context<Self>) {
        if let Some(wv) = self.webview.take() {
            wv.update(cx, |view, _| view.hide());
            drop(wv);
            self.model.picker_active = false;
            self.model.status_notice = Some("预览页面已休眠（超出 4 槽位上限）".to_string());
            cx.notify();
        }
    }

    fn navigate_to_input(&mut self, raw: &str, window: &mut Window, cx: &mut Context<Self>) {
        let base = self
            .model
            .status
            .url
            .as_deref()
            .unwrap_or(&self.model.current_url);
        match normalize_preview_navigation_url(base, raw) {
            Ok(target) => {
                self.model.action_error = None;
                self.model.current_url = target.clone();
                self.url_input
                    .update(cx, |s, cx| s.set_value(target.clone(), window, cx));
                self.ensure_webview_loaded(&target, window, cx);
                cx.notify();
            }
            Err(err) => {
                self.model.action_error = Some(err);
                cx.notify();
            }
        }
    }

    fn reload_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let target = if !self.model.current_url.trim().is_empty() {
            self.model.current_url.clone()
        } else if let Some(u) = self.model.status.url.clone() {
            u
        } else {
            return;
        };
        if let Some(wv) = &self.webview {
            wv.update(cx, |view, _| view.load_url(&target));
            self.loaded_url = Some(target);
        } else {
            self.mount_webview(&target, window, cx);
        }
        cx.notify();
    }

    fn go_back(&mut self, cx: &mut Context<Self>) {
        if let Some(wv) = &self.webview {
            wv.update(cx, |view, _| {
                let _ = view.back();
            });
        }
    }

    fn go_forward(&mut self, cx: &mut Context<Self>) {
        if let Some(wv) = &self.webview {
            wv.update(cx, |view, _| {
                let _ = view.forward();
            });
        }
    }

    fn cycle_zoom(&mut self, cx: &mut Context<Self>) {
        self.model.zoom = self.model.zoom.next();
        let factor = self.model.zoom.factor();
        if let Some(wv) = &self.webview {
            wv.update(cx, |view, _| {
                let _ = view.set_zoom(factor);
            });
        }
        cx.notify();
    }

    fn toggle_element_picker(&mut self, cx: &mut Context<Self>) {
        if self.webview.is_none() {
            return;
        }
        let next = !self.model.picker_active;
        self.model.picker_active = next;
        let js = format!("window.__mgsSetPickerActive && window.__mgsSetPickerActive({next});");
        if let Some(wv) = &self.webview {
            wv.update(cx, |view, _| {
                let _ = view.raw().evaluate_script(&js);
            });
        }
        cx.notify();
    }

    fn handle_ipc_event(
        &mut self,
        event: LivePreviewIpcEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match event {
            LivePreviewIpcEvent::Location { url, title } => {
                self.model.current_url = url.clone();
                self.model.page_title = title;
                self.loaded_url = Some(url.clone());
                let focused = self.url_input.read(cx).focus_handle(cx).is_focused(window);
                if !focused {
                    self.url_input
                        .update(cx, |s, cx| s.set_value(url, window, cx));
                }
            }
            LivePreviewIpcEvent::Console {
                level,
                message,
                source,
                stack,
                page_url,
            } => {
                self.model
                    .push_console_entry(level, message, source, stack, page_url);
            }
            LivePreviewIpcEvent::ElementPicked(el) => {
                self.model.picker_active = false;
                let (label, detail) = format_picked_element_chip(&el);
                if let Some((ref prof, ref proj, ref tid)) = self.bound_task {
                    self.controller.add_preview_context(
                        Some(prof),
                        proj,
                        tid,
                        PreviewContextKind::Element,
                        label.clone(),
                        detail,
                        (!el.page_url.is_empty()).then_some(el.page_url),
                    );
                    self.model.status_notice = Some(format!("已将页面元素「{label}」附加到输入栏"));
                }
            }
            LivePreviewIpcEvent::PickerCancelled => {
                self.model.picker_active = false;
            }
        }
        cx.notify();
    }

    fn send_console_errors_to_composer(&mut self, cx: &mut Context<Self>) {
        let Some((ref prof, ref proj, ref tid)) = self.bound_task else {
            return;
        };
        if self.model.console_entries.is_empty() {
            return;
        }
        let (label, detail) = format_console_errors_chip(&self.model.console_entries);
        let url =
            (!self.model.current_url.trim().is_empty()).then(|| self.model.current_url.clone());
        self.controller.add_preview_context(
            Some(prof),
            proj,
            tid,
            PreviewContextKind::ConsoleError,
            label,
            detail,
            url,
        );
        self.model.status_notice =
            Some("已将页面报错堆栈附加到输入栏，可直接发送让 Agent 修复".to_string());
        cx.notify();
    }

    fn send_server_logs_to_composer(&mut self, cx: &mut Context<Self>) {
        let Some((ref prof, ref proj, ref tid)) = self.bound_task else {
            return;
        };
        let log_tail = self.model.status.log_tail.as_deref().unwrap_or("");
        let (label, detail) = format_server_log_error_chip(
            &self.model.status.command,
            self.model.status.error.as_deref(),
            log_tail,
        );
        let url = self.model.status.url.clone();
        self.controller.add_preview_context(
            Some(prof),
            proj,
            tid,
            PreviewContextKind::ServerLog,
            label,
            detail,
            url,
        );
        self.model.status_notice = Some("已将 Dev Server 报错日志附加到输入栏".to_string());
        cx.notify();
    }

    fn copy_logs(&mut self, cx: &mut Context<Self>) {
        let text = self.model.status.log_tail.clone().unwrap_or_default();
        if text.trim().is_empty() {
            return;
        }
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        self.copied_logs = true;
        self._copy_reset_task = Some(cx.spawn(async move |this, cx| {
            smol::Timer::after(Duration::from_secs(2)).await;
            let _ = this.update(cx, |this, cx| {
                this.copied_logs = false;
                cx.notify();
            });
        }));
        cx.notify();
    }
}

impl Render for LivePreviewView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let border = p.border.to_hsla();
        let text_primary = p.text_primary.to_hsla();
        let text_secondary = p.text_secondary.to_hsla();
        let text_tertiary = p.text_tertiary.to_hsla();
        let surface_paper = p.surface_paper.to_hsla();
        let surface_sunken = p.surface_sunken.to_hsla();
        let surface_raised = p.surface_raised.to_hsla();
        let mono_font = cx.theme().mono_font_family.clone();

        // Mount WebView lazily when visible and running.
        if self.visible
            && self.model.is_running()
            && self.webview.is_none()
            && self.model.action_error.is_none()
            && self.model.status_notice.as_deref() != Some("预览页面已休眠（超出 4 槽位上限）")
            && let Some(url) = self.model.status.url.clone()
        {
            self.mount_webview(&url, window, cx);
        }

        if self.is_general_workspace || self.bound_task.is_none() {
            return v_flex()
                .size_full()
                .items_center()
                .justify_center()
                .p_6()
                .gap_2()
                .child(icon(LucideIcon::Globe, IconSize::Md, text_tertiary))
                .child(
                    div()
                        .text_sm()
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(text_primary)
                        .child("当前会话未绑定代码仓库"),
                )
                .child(
                    div()
                        .text_xs()
                        .text_color(text_tertiary)
                        .child("切换到代码项目任务后，可一键在独立 Worktree 中启动实时应用预览。"),
                )
                .into_any_element();
        }

        let state = self.model.status.state.as_str();
        let (pill_label, pill_bg, pill_fg, dot_color) = match state {
            "running" => (
                self.model
                    .status
                    .port
                    .map(|pt| format!("运行中 :{pt}"))
                    .unwrap_or_else(|| "运行中".to_string()),
                p.success.soft.to_hsla(),
                p.success.text.to_hsla(),
                p.success.raw.to_hsla(),
            ),
            "starting" => (
                "启动中…".to_string(),
                p.warning.soft.to_hsla(),
                p.warning.text.to_hsla(),
                p.warning.raw.to_hsla(),
            ),
            "failed" => (
                "启动失败".to_string(),
                p.danger.soft.to_hsla(),
                p.danger.text.to_hsla(),
                p.danger.raw.to_hsla(),
            ),
            "stopped" => (
                "已停止".to_string(),
                surface_sunken,
                text_secondary,
                text_tertiary,
            ),
            _ => (
                "未启动".to_string(),
                surface_sunken,
                text_secondary,
                text_tertiary,
            ),
        };

        let is_running = self.model.is_running();
        let is_starting = self.model.is_starting();
        let is_active = is_running || is_starting;
        let error_count = self.model.error_count();
        let has_fixable_failure = error_count > 0 || state == "failed";
        let current_url_for_ext = if !self.model.current_url.is_empty() {
            Some(self.model.current_url.clone())
        } else {
            self.model.status.url.clone()
        };

        // Row 1: Lifecycle & Dev Server command toolbar
        let lifecycle_bar = h_flex()
            .w_full()
            .min_h(px(40.0))
            .px_3()
            .py_1p5()
            .gap_2()
            .items_center()
            .justify_between()
            .border_b_1()
            .border_color(border)
            .bg(surface_paper)
            .child(
                h_flex()
                    .gap_2()
                    .items_center()
                    .min_w_0()
                    .child(status_pill(pill_label, pill_bg, pill_fg, Some(dot_color)))
                    .when(!self.model.status.command.is_empty(), |row| {
                        row.child(
                            div()
                                .text_xs()
                                .font_family(mono_font.clone())
                                .text_color(text_tertiary)
                                .truncate()
                                .max_w(px(180.0))
                                .child(self.model.status.command.clone()),
                        )
                    }),
            )
            .child(
                h_flex()
                    .gap_1()
                    .items_center()
                    .flex_shrink_0()
                    .when(!is_active, |row| {
                        row.child(
                            Button::new("live-preview-start-btn")
                                .primary()
                                .small()
                                .disabled(self.model.busy)
                                .label("启动")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.start_preview(window, cx);
                                })),
                        )
                    })
                    .when(is_active, |row| {
                        row.child(
                            native_icon_button("live-preview-restart-btn", 26.0, false, &tokens)
                                .tooltip(|window, cx| {
                                    Tooltip::new("重启开发服务").build(window, cx)
                                })
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.restart_preview(window, cx);
                                }))
                                .child(icon(LucideIcon::RotateCw, IconSize::Xs, text_secondary)),
                        )
                        .child(
                            Button::new("live-preview-stop-btn")
                                .danger()
                                .ghost()
                                .small()
                                .disabled(self.model.busy)
                                .label("停止")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.stop_preview(window, cx);
                                })),
                        )
                    })
                    .child(
                        native_icon_button(
                            "live-preview-edit-cmd-btn",
                            26.0,
                            self.editing_command,
                            &tokens,
                        )
                        .tooltip(|window, cx| Tooltip::new("配置启动命令").build(window, cx))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.editing_command = !this.editing_command;
                            cx.notify();
                        }))
                        .child(icon(
                            LucideIcon::Settings2,
                            IconSize::Xs,
                            text_secondary,
                        )),
                    )
                    .child(
                        native_icon_button(
                            "live-preview-fullscreen-btn",
                            26.0,
                            self.fullscreen,
                            &tokens,
                        )
                        .tooltip({
                            let tip: SharedString = if self.fullscreen {
                                "退出全屏 (Esc)".into()
                            } else {
                                "全屏预览".into()
                            };
                            move |window, cx| Tooltip::new(tip.clone()).build(window, cx)
                        })
                        .on_click(cx.listener(|this, _, _, cx| {
                            let next = !this.fullscreen;
                            this.fullscreen = next;
                            cx.emit(LivePreviewEvent::SetFullscreen(next));
                            cx.notify();
                        }))
                        .child(icon(
                            if self.fullscreen {
                                LucideIcon::Minimize2
                            } else {
                                LucideIcon::Maximize2
                            },
                            IconSize::Xs,
                            text_secondary,
                        )),
                    ),
            );

        // Optional inline command editor strip
        let command_editor_strip = self.editing_command.then(|| {
            v_flex()
                .w_full()
                .px_3()
                .py_2()
                .gap_2()
                .bg(surface_sunken)
                .border_b_1()
                .border_color(border)
                .child(
                    h_flex()
                        .w_full()
                        .gap_1p5()
                        .items_center()
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .child(Input::new(&self.cmd_input).small()),
                        )
                        .child(
                            Button::new("live-cmd-save-btn")
                                .ghost()
                                .small()
                                .label("保存默认")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.save_command_only(cx);
                                })),
                        )
                        .child(
                            Button::new("live-cmd-run-btn")
                                .primary()
                                .small()
                                .label("启动")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.start_preview(window, cx);
                                })),
                        ),
                )
                .child(
                    checkbox_row(
                        "live-cmd-persist-check",
                        self.persist_command,
                        "启动时同步保存为项目默认命令（.mangosteen/project.json）",
                        None,
                        &tokens,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.persist_command = !this.persist_command;
                        cx.notify();
                    })),
                )
        });

        // Row 2: Browser Chrome strip (only when Dev Server is running)
        let browser_bar = is_running.then(|| {
            let picker_active = self.model.picker_active;
            let picker_bg = if picker_active {
                p.brand_soft.to_hsla()
            } else {
                RgbaColor::TRANSPARENT.to_hsla()
            };
            let picker_fg = if picker_active {
                p.brand_text.to_hsla()
            } else {
                text_secondary
            };

            h_flex()
                .w_full()
                .px_3()
                .py_1p5()
                .gap_1p5()
                .items_center()
                .border_b_1()
                .border_color(border)
                .bg(surface_paper)
                .child(
                    native_icon_button("live-nav-back", 24.0, false, &tokens)
                        .tooltip(|window, cx| Tooltip::new("后退").build(window, cx))
                        .on_click(cx.listener(|this, _, _, cx| this.go_back(cx)))
                        .child(icon(LucideIcon::ArrowLeft, IconSize::Xs, text_secondary)),
                )
                .child(
                    native_icon_button("live-nav-forward", 24.0, false, &tokens)
                        .tooltip(|window, cx| Tooltip::new("前进").build(window, cx))
                        .on_click(cx.listener(|this, _, _, cx| this.go_forward(cx)))
                        .child(icon(LucideIcon::ArrowRight, IconSize::Xs, text_secondary)),
                )
                .child(
                    native_icon_button("live-nav-reload", 24.0, false, &tokens)
                        .tooltip(|window, cx| Tooltip::new("刷新页面").build(window, cx))
                        .on_click(cx.listener(|this, _, window, cx| this.reload_page(window, cx)))
                        .child(icon(LucideIcon::RefreshCw, IconSize::Xs, text_secondary)),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w(px(100.0))
                        .child(Input::new(&self.url_input).small()),
                )
                .child(
                    h_flex()
                        .id("live-element-picker-btn")
                        .h(px(24.0))
                        .px_2()
                        .gap_1()
                        .rounded(px(r.sm))
                        .bg(picker_bg)
                        .border_1()
                        .border_color(if picker_active {
                            p.brand.to_hsla()
                        } else {
                            border
                        })
                        .items_center()
                        .tooltip(|window, cx| {
                            Tooltip::new("点选页面元素并附加上下文到输入栏").build(window, cx)
                        })
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.toggle_element_picker(cx);
                        }))
                        .child(icon(LucideIcon::Crosshair, IconSize::Xs, picker_fg))
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(picker_fg)
                                .child(if picker_active {
                                    "点选中…"
                                } else {
                                    "点选"
                                }),
                        ),
                )
                .child(
                    recessed_segment_track(&tokens)
                        .child(
                            recessed_segment_item(
                                "live-vp-desktop",
                                "",
                                self.model.viewport == LiveViewportPreset::Desktop,
                                &tokens,
                            )
                            .px_1p5()
                            .tooltip(|window, cx| {
                                Tooltip::new("桌面视口（自适应）").build(window, cx)
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.model.viewport = LiveViewportPreset::Desktop;
                                cx.notify();
                            }))
                            .child(icon(
                                LucideIcon::Monitor,
                                IconSize::Xs,
                                text_secondary,
                            )),
                        )
                        .child(
                            recessed_segment_item(
                                "live-vp-tablet",
                                "",
                                self.model.viewport == LiveViewportPreset::Tablet,
                                &tokens,
                            )
                            .px_1p5()
                            .tooltip(|window, cx| {
                                Tooltip::new("平板视口 (768px)").build(window, cx)
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.model.viewport = LiveViewportPreset::Tablet;
                                cx.notify();
                            }))
                            .child(icon(
                                LucideIcon::Tablet,
                                IconSize::Xs,
                                text_secondary,
                            )),
                        )
                        .child(
                            recessed_segment_item(
                                "live-vp-mobile",
                                "",
                                self.model.viewport == LiveViewportPreset::Mobile,
                                &tokens,
                            )
                            .px_1p5()
                            .tooltip(|window, cx| {
                                Tooltip::new("手机视口 (390px)").build(window, cx)
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.model.viewport = LiveViewportPreset::Mobile;
                                cx.notify();
                            }))
                            .child(icon(
                                LucideIcon::Smartphone,
                                IconSize::Xs,
                                text_secondary,
                            )),
                        ),
                )
                .child(
                    div()
                        .id("live-zoom-btn")
                        .h(px(24.0))
                        .px_1p5()
                        .rounded(px(r.sm))
                        .bg(surface_sunken)
                        .flex()
                        .items_center()
                        .tooltip(|window, cx| Tooltip::new("切换缩放比例").build(window, cx))
                        .on_click(cx.listener(|this, _, _, cx| this.cycle_zoom(cx)))
                        .child(
                            div()
                                .text_xs()
                                .text_color(text_secondary)
                                .child(self.model.zoom.label()),
                        ),
                )
                .when_some(current_url_for_ext.clone(), |row, url| {
                    row.child(
                        native_icon_button("live-open-external", 24.0, false, &tokens)
                            .tooltip(|window, cx| {
                                Tooltip::new("在外部浏览器中打开").build(window, cx)
                            })
                            .on_click(cx.listener(move |_this, _, _, cx| {
                                cx.open_url(&url);
                            }))
                            .child(icon(LucideIcon::ExternalLink, IconSize::Xs, text_secondary)),
                    )
                })
        });

        // Main stage content
        let stage_el: AnyElement = if is_running {
            let vp_width = self.model.viewport.width_px();
            let webview_area: AnyElement = if let Some(wv) = &self.webview {
                div()
                    .size_full()
                    .flex()
                    .justify_center()
                    .bg(if vp_width.is_some() {
                        surface_sunken
                    } else {
                        surface_paper
                    })
                    .child(
                        div()
                            .h_full()
                            .when_some(vp_width, |d, w| {
                                d.w(px(w))
                                    .max_w_full()
                                    .border_x_1()
                                    .border_color(border)
                                    .bg(surface_paper)
                            })
                            .when(vp_width.is_none(), |d| d.w_full())
                            .child(wv.clone()),
                    )
                    .into_any_element()
            } else {
                v_flex()
                    .size_full()
                    .items_center()
                    .justify_center()
                    .gap_3()
                    .p_6()
                    .child(icon(LucideIcon::Globe, IconSize::Md, text_tertiary))
                    .child(
                        div()
                            .text_xs()
                            .text_color(text_secondary)
                            .child("开发服务正在运行，可挂载内嵌预览或在外部浏览器打开。"),
                    )
                    .when_some(self.model.action_error.clone(), |col, err| {
                        col.child(div().max_w(px(420.0)).child(inline_banner(
                            InlineBannerTone::Warning,
                            err,
                            &tokens,
                        )))
                    })
                    .child(
                        h_flex()
                            .gap_2()
                            .child(
                                Button::new("live-wake-webview")
                                    .primary()
                                    .small()
                                    .label("加载内嵌预览")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.model.status_notice = None;
                                        this.model.action_error = None;
                                        if let Some(u) = this.model.status.url.clone() {
                                            this.mount_webview(&u, window, cx);
                                        }
                                    })),
                            )
                            .when_some(current_url_for_ext.clone(), |row, url| {
                                row.child(
                                    Button::new("live-ext-fallback")
                                        .ghost()
                                        .small()
                                        .label("外部浏览器打开")
                                        .on_click(cx.listener(move |_, _, _, cx| {
                                            cx.open_url(&url);
                                        })),
                                )
                            }),
                    )
                    .into_any_element()
            };

            v_flex()
                .flex_1()
                .min_h_0()
                .w_full()
                .when_some(self.model.status.remote_loopback_warning.clone(), |col, warn| {
                    col.child(
                        div()
                            .px_3()
                            .pt_2()
                            .child(inline_banner(InlineBannerTone::Warning, warn, &tokens)),
                    )
                })
                .when(self.model.picker_active, |col| {
                    col.child(
                        div().px_3().pt_2().child(inline_banner(
                            InlineBannerTone::Info,
                            "元素点选模式已开启：在下方页面点击任意组件，自动抓取选择器与样式到输入栏（按 Esc 取消）",
                            &tokens,
                        )),
                    )
                })
                .child(div().flex_1().min_h_0().w_full().child(webview_area))
                .into_any_element()
        } else if is_starting {
            v_flex()
                .flex_1()
                .min_h_0()
                .w_full()
                .items_center()
                .justify_center()
                .p_6()
                .gap_3()
                .child(status_dot(
                    p.warning.raw.to_hsla(),
                    Some(p.warning.soft.to_hsla()),
                ))
                .child(
                    div()
                        .text_sm()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(text_primary)
                        .child("正在启动 Worktree 开发服务并探测监听端口…"),
                )
                .when(!self.model.status.command.is_empty(), |col| {
                    col.child(
                        div()
                            .px_2p5()
                            .py_1()
                            .rounded(px(r.sm))
                            .bg(surface_sunken)
                            .text_xs()
                            .font_family(mono_font.clone())
                            .text_color(text_secondary)
                            .child(self.model.status.command.clone()),
                    )
                })
                .into_any_element()
        } else {
            // Idle / Stopped / Failed launch card
            let err_msg = self
                .model
                .action_error
                .clone()
                .or_else(|| self.model.status.error.clone());
            v_flex()
                .flex_1()
                .min_h_0()
                .w_full()
                .items_center()
                .justify_center()
                .p_6()
                .child(
                    v_flex()
                        .w_full()
                        .max_w(px(440.0))
                        .p_4()
                        .gap_3()
                        .rounded(px(r.panel))
                        .bg(surface_raised)
                        .border_1()
                        .border_color(border)
                        .child(
                            h_flex()
                                .gap_2()
                                .items_center()
                                .child(icon(LucideIcon::Globe, IconSize::Md, p.brand_text.to_hsla()))
                                .child(
                                    v_flex()
                                        .gap_0p5()
                                        .child(
                                            div()
                                                .text_sm()
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(text_primary)
                                                .child("启动 Worktree 实时应用预览"),
                                        )
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(text_tertiary)
                                                .child("在当前任务隔离目录独立运行开发服务，自动嗅探端口并支持元素点选与报错捕获。"),
                                        ),
                                ),
                        )
                        .when_some(err_msg, |card, msg| {
                            card.child(inline_banner(InlineBannerTone::Danger, msg, &tokens))
                        })
                        .child(
                            v_flex()
                                .gap_1p5()
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(text_secondary)
                                        .child("启动命令"),
                                )
                                .child(Input::new(&self.cmd_input).small())
                                .child(
                                    checkbox_row(
                                        "live-launch-persist-check",
                                        self.persist_command,
                                        "保存为该项目默认预览命令",
                                        None,
                                        &tokens,
                                    )
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.persist_command = !this.persist_command;
                                        cx.notify();
                                    })),
                                ),
                        )
                        .child(
                            h_flex()
                                .w_full()
                                .justify_end()
                                .gap_2()
                                .when(state == "failed", |row| {
                                    row.child(
                                        Button::new("live-fail-send-agent")
                                            .ghost()
                                            .small()
                                            .label("发给 Agent 修复")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.send_server_logs_to_composer(cx);
                                            })),
                                    )
                                })
                                .child(
                                    Button::new("live-launch-start-btn")
                                        .primary()
                                        .small()
                                        .disabled(self.model.busy)
                                        .label("启动预览服务")
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.start_preview(window, cx);
                                        })),
                                ),
                        ),
                )
                .into_any_element()
        };

        // Notice banner (e.g. element picked confirmation)
        let notice_strip = self.model.status_notice.clone().map(|msg| {
            h_flex()
                .w_full()
                .px_3()
                .py_1()
                .bg(p.brand_soft.to_hsla())
                .border_t_1()
                .border_color(border)
                .justify_between()
                .items_center()
                .gap_2()
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_xs()
                        .text_color(p.brand_text.to_hsla())
                        .truncate()
                        .child(msg),
                )
                .child(
                    native_icon_button("live-notice-dismiss", 20.0, false, &tokens)
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.model.status_notice = None;
                            cx.notify();
                        }))
                        .child(icon(LucideIcon::X, IconSize::Xs, p.brand_text.to_hsla())),
                )
        });

        // Bottom Diagnostics Drawer Bar (Server Logs | Console Errors)
        let drawer_header = h_flex()
            .w_full()
            .h(px(32.0))
            .px_3()
            .gap_2()
            .items_center()
            .justify_between()
            .border_t_1()
            .border_color(border)
            .bg(surface_paper)
            .child(
                h_flex().gap_1p5().items_center().child(
                    recessed_segment_track(&tokens)
                        .child(
                            recessed_segment_item(
                                "live-drawer-tab-logs",
                                "服务日志",
                                self.model.drawer_open
                                    && self.model.drawer_tab == LiveDrawerTab::ServerLogs,
                                &tokens,
                            )
                            .px_2()
                            .on_click(cx.listener(|this, _, _, cx| {
                                if this.model.drawer_open
                                    && this.model.drawer_tab == LiveDrawerTab::ServerLogs
                                {
                                    this.model.drawer_open = false;
                                } else {
                                    this.model.drawer_open = true;
                                    this.model.drawer_tab = LiveDrawerTab::ServerLogs;
                                }
                                cx.notify();
                            })),
                        )
                        .child(
                            recessed_segment_item(
                                "live-drawer-tab-console",
                                "控制台",
                                self.model.drawer_open
                                    && self.model.drawer_tab == LiveDrawerTab::Console,
                                &tokens,
                            )
                            .px_2()
                            .gap_1()
                            .on_click(cx.listener(|this, _, _, cx| {
                                if this.model.drawer_open
                                    && this.model.drawer_tab == LiveDrawerTab::Console
                                {
                                    this.model.drawer_open = false;
                                } else {
                                    this.model.drawer_open = true;
                                    this.model.drawer_tab = LiveDrawerTab::Console;
                                }
                                cx.notify();
                            }))
                            .when(error_count > 0, |row| {
                                row.child(
                                    div()
                                        .px_1()
                                        .rounded(px(r.pill))
                                        .bg(p.danger.soft.to_hsla())
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(p.danger.text.to_hsla())
                                        .child(error_count.to_string()),
                                )
                            }),
                        ),
                ),
            )
            .child(
                h_flex()
                    .gap_1p5()
                    .items_center()
                    .when(has_fixable_failure, |row| {
                        row.child(
                            Button::new("live-quick-fix-agent")
                                .ghost()
                                .small()
                                .label("发给 Agent 修复")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    if this.model.error_count() > 0 {
                                        this.send_console_errors_to_composer(cx);
                                    } else {
                                        this.send_server_logs_to_composer(cx);
                                    }
                                })),
                        )
                    })
                    .child(
                        native_icon_button("live-drawer-toggle", 24.0, false, &tokens)
                            .tooltip(|window, cx| {
                                Tooltip::new("展开 / 收起诊断抽屉").build(window, cx)
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.model.drawer_open = !this.model.drawer_open;
                                cx.notify();
                            }))
                            .child(icon(
                                if self.model.drawer_open {
                                    LucideIcon::ChevronDown
                                } else {
                                    LucideIcon::ChevronUp
                                },
                                IconSize::Xs,
                                text_tertiary,
                            )),
                    ),
            );

        let drawer_body = self.model.drawer_open.then(|| match self.model.drawer_tab {
            LiveDrawerTab::ServerLogs => {
                let lines: Vec<String> = self
                    .model
                    .filtered_log_lines()
                    .into_iter()
                    .map(ToString::to_string)
                    .collect();
                v_flex()
                    .w_full()
                    .h(px(190.0))
                    .bg(surface_sunken)
                    .border_t_1()
                    .border_color(border)
                    .child(
                        h_flex()
                            .w_full()
                            .px_3()
                            .py_1()
                            .gap_1p5()
                            .items_center()
                            .border_b_1()
                            .border_color(border)
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .child(Input::new(&self.log_filter_input).small()),
                            )
                            .child(
                                Button::new("live-logs-refresh")
                                    .ghost()
                                    .small()
                                    .label("刷新")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.refresh_status(window, cx);
                                    })),
                            )
                            .child(
                                Button::new("live-logs-copy")
                                    .ghost()
                                    .small()
                                    .label(if self.copied_logs {
                                        "已复制"
                                    } else {
                                        "复制"
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.copy_logs(cx);
                                    })),
                            )
                            .child(
                                Button::new("live-logs-send-agent")
                                    .ghost()
                                    .small()
                                    .label("发送修复")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.send_server_logs_to_composer(cx);
                                    })),
                            ),
                    )
                    .child(
                        div()
                            .id("live-server-logs-scroll")
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .overflow_y_scroll()
                            .px_3()
                            .py_2()
                            .font_family(mono_font.clone())
                            .text_xs()
                            .text_color(text_secondary)
                            .child(if lines.is_empty() {
                                div()
                                    .text_color(text_tertiary)
                                    .child("暂无服务输出日志")
                                    .into_any_element()
                            } else {
                                v_flex()
                                    .gap_0p5()
                                    .children(
                                        lines.into_iter().map(|line| div().w_full().child(line)),
                                    )
                                    .into_any_element()
                            }),
                    )
            }
            LiveDrawerTab::Console => {
                let entries = self.model.console_entries.clone();
                v_flex()
                    .w_full()
                    .h(px(190.0))
                    .bg(surface_sunken)
                    .border_t_1()
                    .border_color(border)
                    .child(
                        h_flex()
                            .w_full()
                            .px_3()
                            .py_1()
                            .justify_between()
                            .items_center()
                            .border_b_1()
                            .border_color(border)
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(text_tertiary)
                                    .child(format!("已捕获 {} 条运行时事件", entries.len())),
                            )
                            .child(
                                h_flex()
                                    .gap_1()
                                    .child(
                                        Button::new("live-console-clear")
                                            .ghost()
                                            .small()
                                            .label("清空")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.model.clear_console();
                                                cx.notify();
                                            })),
                                    )
                                    .child(
                                        Button::new("live-console-fix")
                                            .primary()
                                            .small()
                                            .disabled(entries.is_empty())
                                            .label("发给 Agent 修复")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.send_console_errors_to_composer(cx);
                                            })),
                                    ),
                            ),
                    )
                    .child(
                        div()
                            .id("live-console-scroll")
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .overflow_y_scroll()
                            .px_3()
                            .py_2()
                            .child(if entries.is_empty() {
                                div()
                                    .text_xs()
                                    .text_color(text_tertiary)
                                    .child("页面暂无运行错误或失败请求。")
                                    .into_any_element()
                            } else {
                                v_flex()
                                    .gap_1p5()
                                    .children(entries.into_iter().rev().map(|entry| {
                                        let (bg, fg) = match entry.level {
                                            LiveConsoleLevel::Error => {
                                                (p.danger.soft.to_hsla(), p.danger.text.to_hsla())
                                            }
                                            LiveConsoleLevel::Network => {
                                                (p.danger.soft.to_hsla(), p.danger.text.to_hsla())
                                            }
                                            LiveConsoleLevel::Warn => {
                                                (p.warning.soft.to_hsla(), p.warning.text.to_hsla())
                                            }
                                        };
                                        v_flex()
                                            .w_full()
                                            .p_2()
                                            .gap_1()
                                            .rounded(px(r.sm))
                                            .bg(surface_paper)
                                            .border_1()
                                            .border_color(border)
                                            .child(
                                                h_flex()
                                                    .gap_1p5()
                                                    .items_center()
                                                    .child(status_pill(
                                                        entry.level.badge_label(),
                                                        bg,
                                                        fg,
                                                        None,
                                                    ))
                                                    .when_some(entry.source, |row, src| {
                                                        row.child(
                                                            div()
                                                                .text_xs()
                                                                .font_family(mono_font.clone())
                                                                .text_color(text_tertiary)
                                                                .truncate()
                                                                .child(src),
                                                        )
                                                    }),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_family(mono_font.clone())
                                                    .text_color(text_primary)
                                                    .child(entry.message),
                                            )
                                    }))
                                    .into_any_element()
                            }),
                    )
            }
        });

        v_flex()
            .size_full()
            .min_h_0()
            .bg(surface_paper)
            .child(lifecycle_bar)
            .when_some(command_editor_strip, |col, strip| col.child(strip))
            .when_some(browser_bar, |col, bar| col.child(bar))
            .child(stage_el)
            .when_some(notice_strip, |col, strip| col.child(strip))
            .child(drawer_header)
            .when_some(drawer_body, |col, body| col.child(body))
            .into_any_element()
    }
}
