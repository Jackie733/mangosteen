//! Root `MangosteenDesktopApp` GPUI view orchestrating:
//! - Frameless `TitleBar` (macOS traffic-light clearance + Windows/Linux chrome + connection
//!   status pill + Global Search `Cmd/Ctrl+K` + theme toggle + right-panel toggle)
//! - KISS `DesktopSidebar` (compact 32px rows grouped by Device -> Project -> Tasks + Timeline,
//!   unread/attention badges, quick new-task button, Automations & Settings nav)
//! - Center stage (`WorkspaceHome` / OOB onboarding, OR `ChatStageView` + `ComposerDockView`,
//!   OR `SettingsCanvas`, OR `AutomationView`)
//! - Collapsible `RightInspectorPanel` with strict `set_panel_visible(false, cx)` synchronization
//!   whenever collapsed, navigating away from `TaskWorkspace`, or opening any overlay dialog!

use std::sync::Arc;
use std::time::Duration;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::resizable::{h_resizable, resizable_panel};
use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::component::{ActiveTheme as _, TitleBar, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_client::events::ClientEvent;
use mgs_client::registry::MobileExportStatus;

use crate::state::{
    ActiveView, DesktopAppController, DesktopUiSnapshot, RightPanelTab, SettingsSection,
};
use crate::theme::ui_kit::{
    IconSize, InlineBannerTone, brand_mark_themed, current_tokens, empty_state, floating_shadows,
    icon, inline_banner, kbd_chip, modal_dialog_shell_with_header_action, native_icon_button,
    navigator_canvas_bg, paper_card_shadows, status_pill,
};
use crate::theme::{MangosteenThemeTokens, apply_mangosteen_theme};
use crate::views::chat::ChatStageView;
use crate::views::composer::ComposerDockView;
use crate::views::diff_delivery::RightInspectorPanel;
use crate::views::settings::{AutomationView, SettingsCanvas, SettingsShellRequest};

use super::dialogs::{
    AddDeviceDialog, AddDeviceEvent, EditDeviceDialog, EditDeviceEvent, GlobalSearchDialog,
    GlobalSearchEvent, MobileExportDialog, MobileExportEvent,
};
use super::sidebar::{SidebarEvent, SidebarView};
use super::viewmodel::{
    CenterStageRoute, ConnectionSummaryPill, GlobalQuickAction, OobFlowState, OobPhase,
    ShellLayoutCoordinator, ShellModalKind, StatusTone, compute_connection_pill,
    resolve_center_stage, resolve_narrow_panel_mode,
};

/// Callback invoked when the user updates the global QuickBar shortcut from Settings.
pub type HotkeyRebindCallback = Arc<dyn Fn(String) + Send + Sync>;

const TOAST_AUTO_DISMISS_SECS: u64 = 5;

fn deeplink_notice_title(kind: &str) -> String {
    match kind {
        "offline" => "目标设备离线".to_string(),
        "unknown_runtime" => "未找到目标运行节点".to_string(),
        "ambiguous" => "深链匹配到多个节点".to_string(),
        "identity_mismatch" => "节点身份不匹配".to_string(),
        _ => "深链跳转提示".to_string(),
    }
}

pub struct MangosteenDesktopApp {
    controller: Arc<DesktopAppController>,
    focus_handle: FocusHandle,

    // Independent domain-isolated child views
    sidebar_view: Entity<SidebarView>,
    chat_stage: Entity<ChatStageView>,
    composer_dock: Entity<ComposerDockView>,
    right_panel: Entity<RightInspectorPanel>,

    // Owned settings & automations views
    settings_canvas: Entity<SettingsCanvas>,
    automation_view: Entity<AutomationView>,

    // Overlay modal views
    global_search: Entity<GlobalSearchDialog>,
    add_device_dialog: Option<Entity<AddDeviceDialog>>,
    edit_device_dialog: Option<Entity<EditDeviceDialog>>,
    mobile_export_dialog: Option<Entity<MobileExportDialog>>,

    // Shell state & cached non-streaming projections
    snapshot: DesktopUiSnapshot,
    connection_pill: ConnectionSummaryPill,
    oob_flow: OobFlowState,
    layout: ShellLayoutCoordinator,
    on_rebind_hotkey: Option<HotkeyRebindCallback>,
    last_inspector_overlay_active: bool,
    toast_seq: u64,
    notification_toast: Option<(u64, String, String)>,
    _toast_dismiss_task: Option<Task<()>>,

    _modal_sub: Option<Subscription>,
    _subscriptions: Vec<Subscription>,
    _nav_watch_task: Task<()>,
    _ws_watch_task: Task<()>,
    _client_events_task: Task<()>,
    _settings_req_task: Task<()>,
}

impl MangosteenDesktopApp {
    pub fn new(
        controller: Arc<DesktopAppController>,
        on_rebind_hotkey: Option<HotkeyRebindCallback>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        // Match Tauri React: launch directly into the New Task composer canvas on the
        // default project (or 通用对话) instead of showing the legacy WorkspaceHome page.
        let initial_snap = controller.ui_snapshot();
        if initial_snap.navigation.active_view == ActiveView::WorkspaceHome
            && initial_snap.navigation.selected_task_id.is_none()
        {
            controller.open_new_task();
        }
        let snapshot = controller.ui_snapshot();
        let connection_pill = compute_connection_pill(&snapshot.workspace.sources);
        let oob_flow = OobFlowState::from_snapshot(&snapshot.oob_state);
        let focus_handle = cx.focus_handle();

        // Wire independent child views through their public contracts
        let sidebar_view = cx.new(|cx| SidebarView::new(Arc::clone(&controller), cx));
        let chat_stage = cx.new(|cx| ChatStageView::new(Arc::clone(&controller), window, cx));
        let composer_dock = cx.new(|cx| ComposerDockView::new(Arc::clone(&controller), window, cx));
        let right_panel =
            cx.new(|cx| RightInspectorPanel::new(Arc::clone(&controller), window, cx));

        // Wake the root shell only when RightInspectorPanel's root-level overlay state is
        // active or transitions off (keeps normal inspector refreshes zero-overhead).
        let sub_right_panel = cx.observe(&right_panel, |this, panel, cx| {
            let active = panel.read(cx).has_active_overlay();
            let was_active = this.last_inspector_overlay_active;
            this.last_inspector_overlay_active = active;
            if active || was_active {
                cx.notify();
            }
        });

        let sub_sidebar = cx.subscribe_in(
            &sidebar_view,
            window,
            |this, _entity, ev: &SidebarEvent, window, cx| match ev {
                SidebarEvent::OpenGlobalSearch => this.open_global_search(window, cx),
                SidebarEvent::OpenAddDevice => this.open_add_device(window, cx),
                SidebarEvent::CollapseSidebar => {
                    this.controller.set_sidebar_open(false);
                    this.refresh_snapshot_and_visibility(cx);
                }
                SidebarEvent::ToggleTheme => this.toggle_theme(cx),
                SidebarEvent::NavigationChanged => this.refresh_snapshot_and_visibility(cx),
            },
        );

        let (settings_req_tx, settings_req_rx) = smol::channel::unbounded::<SettingsShellRequest>();
        let settings_cb = Arc::new(move |req: SettingsShellRequest| {
            let _ = settings_req_tx.try_send(req);
        });
        let settings_canvas = cx
            .new(|cx| SettingsCanvas::new(Arc::clone(&controller), Some(settings_cb), window, cx));
        let automation_view = cx.new(|cx| AutomationView::new(Arc::clone(&controller), window, cx));
        let global_search =
            cx.new(|cx| GlobalSearchDialog::new(Arc::clone(&controller), window, cx));

        let sub_search = cx.subscribe_in(
            &global_search,
            window,
            |this, _entity, ev: &GlobalSearchEvent, window, cx| match ev {
                GlobalSearchEvent::Close => this.close_modal(cx),
                GlobalSearchEvent::SelectResult(hit) => {
                    this.close_modal(cx);
                    match hit.kind.as_str() {
                        "task" => {
                            this.controller.select_task(
                                Some(hit.profile_id.clone()),
                                hit.project_id.clone(),
                                hit.task_id.clone(),
                            );
                        }
                        "project" => {
                            this.controller.select_project(
                                Some(hit.profile_id.clone()),
                                hit.project_id.clone(),
                            );
                        }
                        _ => {
                            this.controller.select_profile(hit.profile_id.clone());
                            this.controller.return_to_workspace();
                        }
                    }
                    this.refresh_snapshot_and_visibility(cx);
                }
                GlobalSearchEvent::RunAction(act) => {
                    this.close_modal(cx);
                    this.run_quick_action(*act, window, cx);
                }
            },
        );

        // Hide any mounted native WebView cleanly BEFORE parent window closes.
        let right_panel_for_close = right_panel.clone();
        window.on_window_should_close(cx, move |_window, cx| {
            right_panel_for_close.update(cx, |panel, cx| panel.set_panel_visible(false, cx));
            true
        });

        // Domain-isolated subscriptions: NEVER wake MangosteenDesktopApp on 60Hz stream flushes!
        let mut nav_watch_rx = controller.subscribe_nav_changes();
        let nav_ctrl = Arc::clone(&controller);
        let nav_watch_task = cx.spawn(async move |this, cx| {
            while nav_watch_rx.changed().await.is_ok() {
                let next = nav_ctrl.ui_snapshot();
                let alive = this
                    .update(cx, |this, cx| {
                        this.apply_snapshot_update(next, cx);
                    })
                    .is_ok();
                if !alive {
                    break;
                }
            }
        });

        let mut ws_watch_rx = controller.subscribe_workspace_changes();
        let ws_ctrl = Arc::clone(&controller);
        let ws_watch_task = cx.spawn(async move |this, cx| {
            while ws_watch_rx.changed().await.is_ok() {
                let next = ws_ctrl.ui_snapshot();
                let alive = this
                    .update(cx, |this, cx| {
                        this.apply_snapshot_update(next, cx);
                    })
                    .is_ok();
                if !alive {
                    break;
                }
            }
        });

        let mut client_rx = controller.subscribe_client_events();
        let client_events_task = cx.spawn(async move |this, cx| {
            loop {
                match client_rx.recv().await {
                    Ok(ClientEvent::ProvisionLog(ev)) => {
                        let alive = this
                            .update(cx, |this, cx| {
                                if let Some(ref pid) = ev.profile_id {
                                    this.controller.append_device_op_log(
                                        pid,
                                        ev.line.clone(),
                                        &ev.stream,
                                    );
                                } else if let Some(dlg) = &this.add_device_dialog {
                                    dlg.update(cx, |d, cx| d.push_provision_log(ev, cx));
                                }
                            })
                            .is_ok();
                        if !alive {
                            break;
                        }
                    }
                    Ok(ClientEvent::OobStateChanged(oob)) => {
                        let alive = this
                            .update(cx, |this, cx| {
                                this.oob_flow.sync_from_snapshot(&oob);
                                cx.notify();
                            })
                            .is_ok();
                        if !alive {
                            break;
                        }
                    }
                    Ok(ClientEvent::Notification { title, body, .. }) => {
                        let alive = this
                            .update(cx, |this, cx| {
                                this.show_notification_toast(title, body, cx);
                            })
                            .is_ok();
                        if !alive {
                            break;
                        }
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        });

        let settings_req_task = cx.spawn_in(window, async move |this, cx| {
            while let Ok(req) = settings_req_rx.recv().await {
                let alive = this
                    .update_in(cx, |this, window, cx| {
                        this.handle_settings_request(req, window, cx);
                    })
                    .is_ok();
                if !alive {
                    break;
                }
            }
        });

        let layout = ShellLayoutCoordinator::new();

        let mut app = Self {
            controller,
            focus_handle,
            sidebar_view,
            chat_stage,
            composer_dock,
            right_panel,
            settings_canvas,
            automation_view,
            global_search,
            add_device_dialog: None,
            edit_device_dialog: None,
            mobile_export_dialog: None,
            snapshot,
            connection_pill,
            oob_flow,
            layout,
            on_rebind_hotkey,
            last_inspector_overlay_active: false,
            toast_seq: 0,
            notification_toast: None,
            _toast_dismiss_task: None,
            _modal_sub: None,
            _subscriptions: vec![sub_sidebar, sub_search, sub_right_panel],
            _nav_watch_task: nav_watch_task,
            _ws_watch_task: ws_watch_task,
            _client_events_task: client_events_task,
            _settings_req_task: settings_req_task,
        };
        if let Some(notice) = app.controller.take_deeplink_notice() {
            app.show_notification_toast(deeplink_notice_title(&notice.kind), notice.message, cx);
        }
        app.sync_right_panel_visibility(cx);
        app
    }

    fn show_notification_toast(&mut self, title: String, body: String, cx: &mut Context<Self>) {
        self.toast_seq = self.toast_seq.wrapping_add(1);
        let seq = self.toast_seq;
        self.notification_toast = Some((seq, title, body));
        self.sync_right_panel_visibility(cx);
        self._toast_dismiss_task = Some(cx.spawn(async move |this, cx| {
            smol::Timer::after(Duration::from_secs(TOAST_AUTO_DISMISS_SECS)).await;
            let _ = this.update(cx, |this, cx| {
                if this
                    .notification_toast
                    .as_ref()
                    .is_some_and(|(id, _, _)| *id == seq)
                {
                    this.dismiss_notification_toast(cx);
                }
            });
        }));
        cx.notify();
    }

    fn dismiss_notification_toast(&mut self, cx: &mut Context<Self>) {
        self.notification_toast = None;
        self._toast_dismiss_task = None;
        self.sync_right_panel_visibility(cx);
        cx.notify();
    }

    fn apply_snapshot_update(&mut self, next: DesktopUiSnapshot, cx: &mut Context<Self>) {
        self.connection_pill = compute_connection_pill(&next.workspace.sources);
        self.snapshot = next;
        self.oob_flow.sync_from_snapshot(&self.snapshot.oob_state);
        if self.snapshot.pending_deeplink_notice.is_some()
            && let Some(notice) = self.controller.take_deeplink_notice()
        {
            self.show_notification_toast(deeplink_notice_title(&notice.kind), notice.message, cx);
        }
        if self.snapshot.navigation.search_dialog_open
            && self.layout.active_modal == ShellModalKind::None
        {
            self.global_search
                .update(cx, |dlg, cx| dlg.refresh_entries(cx));
            self.layout.open_modal(ShellModalKind::GlobalSearch);
        } else if !self.snapshot.navigation.search_dialog_open
            && self.layout.active_modal == ShellModalKind::GlobalSearch
        {
            self.layout.close_modal();
        }
        if self.snapshot.navigation.active_view == ActiveView::Settings {
            self.settings_canvas.update(cx, |view, cx| {
                view.sync_section(self.snapshot.navigation.settings_section, cx);
            });
        }
        self.sync_right_panel_visibility(cx);
        cx.notify();
    }

    fn refresh_snapshot_and_visibility(&mut self, cx: &mut Context<Self>) {
        let next = self.controller.ui_snapshot();
        self.apply_snapshot_update(next, cx);
    }

    /// Strict native WebView z-order guard: consumes any queued Chat -> Inspector HTML artifact
    /// handoff and propagates visibility into `RightInspectorPanel` whenever collapsed,
    /// navigating away from `TaskWorkspace`, opening any overlay dialog, or showing a toast.
    fn sync_right_panel_visibility(&mut self, cx: &mut Context<Self>) {
        if let Some(req) = crate::views::chat::active_inspector_artifact() {
            crate::views::chat::clear_active_inspector_artifact();
            self.right_panel.update(cx, |panel, cx| {
                panel.set_sandbox_html_with_title(
                    req.card.code,
                    Some(req.card.title),
                    req.card.is_unclosed_streaming,
                    cx,
                );
            });
        }
        let toast_blocking = self.notification_toast.is_some();
        if let Some(visible) = self
            .layout
            .next_right_panel_visibility_transition_with_overlay(&self.snapshot, toast_blocking)
        {
            self.right_panel
                .update(cx, |panel, cx| panel.set_panel_visible(visible, cx));
        }
    }

    fn open_global_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.global_search
            .update(cx, |dlg, cx| dlg.reset_and_refresh(window, cx));
        self.layout.open_modal(ShellModalKind::GlobalSearch);
        self.controller.set_search_dialog_open(true);
        self.refresh_snapshot_and_visibility(cx);
    }

    fn open_add_device(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let dlg = cx.new(|cx| AddDeviceDialog::new(Arc::clone(&self.controller), window, cx));
        let sub = cx.subscribe(&dlg, |this, _, ev: &AddDeviceEvent, cx| match ev {
            AddDeviceEvent::Close => this.close_modal(cx),
            AddDeviceEvent::Completed => {
                let ctrl = Arc::clone(&this.controller);
                cx.spawn(async move |_, _| {
                    let _ = ctrl.refresh_workspace().await;
                })
                .detach();
            }
        });
        self._modal_sub = Some(sub);
        self.add_device_dialog = Some(dlg);
        self.edit_device_dialog = None;
        self.mobile_export_dialog = None;
        self.layout.open_modal(ShellModalKind::AddDevice);
        self.sync_right_panel_visibility(cx);
        cx.notify();
    }

    fn open_edit_device(
        &mut self,
        profile_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let profiles = self.controller.list_profiles();
        let Some(profile) = profiles.into_iter().find(|p| p.id == profile_id) else {
            return;
        };
        let dlg =
            cx.new(|cx| EditDeviceDialog::new(Arc::clone(&self.controller), &profile, window, cx));
        let sub = cx.subscribe(&dlg, |this, _, ev: &EditDeviceEvent, cx| match ev {
            EditDeviceEvent::Close => this.close_modal(cx),
            EditDeviceEvent::Saved => this.refresh_snapshot_and_visibility(cx),
        });
        self._modal_sub = Some(sub);
        self.add_device_dialog = None;
        self.edit_device_dialog = Some(dlg);
        self.mobile_export_dialog = None;
        self.layout
            .open_modal(ShellModalKind::EditDevice { profile_id });
        self.sync_right_panel_visibility(cx);
        cx.notify();
    }

    fn open_mobile_export(
        &mut self,
        profile_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let status = self
            .snapshot
            .workspace
            .sources
            .iter()
            .find(|s| s.profile_id == profile_id)
            .map(|s| s.mobile_export_status.clone())
            .unwrap_or_else(MobileExportStatus::default);
        let dlg = cx.new(|cx| {
            MobileExportDialog::new(
                Arc::clone(&self.controller),
                profile_id.clone(),
                &status,
                window,
                cx,
            )
        });
        let sub = cx.subscribe(&dlg, |this, _, ev: &MobileExportEvent, cx| match ev {
            MobileExportEvent::Close => this.close_modal(cx),
        });
        self._modal_sub = Some(sub);
        self.add_device_dialog = None;
        self.edit_device_dialog = None;
        self.mobile_export_dialog = Some(dlg);
        self.layout
            .open_modal(ShellModalKind::MobileExport { profile_id });
        self.sync_right_panel_visibility(cx);
        cx.notify();
    }

    fn close_modal(&mut self, cx: &mut Context<Self>) {
        self.layout.close_modal();
        self._modal_sub = None;
        self.add_device_dialog = None;
        self.edit_device_dialog = None;
        self.mobile_export_dialog = None;
        if self.snapshot.navigation.search_dialog_open {
            self.controller.set_search_dialog_open(false);
        }
        self.refresh_snapshot_and_visibility(cx);
    }

    fn is_add_device_running(&self, cx: &App) -> bool {
        matches!(self.layout.active_modal, ShellModalKind::AddDevice)
            && self
                .add_device_dialog
                .as_ref()
                .is_some_and(|dlg| dlg.read(cx).is_running())
    }

    fn handle_settings_request(
        &mut self,
        req: SettingsShellRequest,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match req {
            SettingsShellRequest::CloseSettings => {
                self.controller.return_to_workspace();
                self.refresh_snapshot_and_visibility(cx);
            }
            SettingsShellRequest::OpenAddDevice => self.open_add_device(window, cx),
            SettingsShellRequest::OpenEditDevice(pid) => self.open_edit_device(pid, window, cx),
            SettingsShellRequest::OpenMobileExport(pid) => self.open_mobile_export(pid, window, cx),
            SettingsShellRequest::RebindHotkey(shortcut) => {
                if let Some(cb) = &self.on_rebind_hotkey {
                    cb(shortcut);
                }
            }
        }
    }

    fn run_quick_action(
        &mut self,
        action: GlobalQuickAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match action {
            GlobalQuickAction::NewTask => {
                self.controller.open_new_task();
                self.refresh_snapshot_and_visibility(cx);
            }
            GlobalQuickAction::OpenWorkspaceHome => {
                self.controller.return_to_workspace();
                self.refresh_snapshot_and_visibility(cx);
            }
            GlobalQuickAction::OpenAddDevice => self.open_add_device(window, cx),
            GlobalQuickAction::OpenAutomations => {
                self.controller.open_automations();
                self.refresh_snapshot_and_visibility(cx);
            }
            GlobalQuickAction::OpenSettings => {
                self.controller.open_settings(SettingsSection::General);
                self.refresh_snapshot_and_visibility(cx);
            }
            GlobalQuickAction::OpenShortcuts => {
                self.layout.open_modal(ShellModalKind::ShortcutCheatSheet);
                self.sync_right_panel_visibility(cx);
                cx.notify();
            }
            GlobalQuickAction::ToggleTheme => self.toggle_theme(cx),
            GlobalQuickAction::ToggleSidebar => {
                let open = !self.snapshot.navigation.sidebar_open;
                self.set_sidebar_open_instant(open, cx);
            }
        }
    }

    /// 0ms instant sidebar toggle obeying `tokens.motion.instant_ms = 0` (zero frame-by-frame
    /// Markdown/Diff reflow thrashing during `⌘B`).
    fn set_sidebar_open_instant(&mut self, next_open: bool, cx: &mut Context<Self>) {
        if self.snapshot.navigation.sidebar_open == next_open {
            return;
        }
        self.controller.set_sidebar_open(next_open);
        self.refresh_snapshot_and_visibility(cx);
    }

    fn toggle_theme(&mut self, cx: &mut Context<Self>) {
        let next = self.snapshot.theme_mode.toggled(cx.theme().is_dark());
        self.controller.set_theme_mode(next);
        apply_mangosteen_theme(next, self.snapshot.motion_preference, cx);
        self.refresh_snapshot_and_visibility(cx);
    }

    fn retry_local_oob(&mut self, cx: &mut Context<Self>) {
        self.oob_flow.start_bootstrap();
        cx.notify();
        let ctrl = Arc::clone(&self.controller);
        cx.spawn(async move |this, cx| {
            let res = ctrl.bootstrap_local_oob().await;
            let _ = this.update(cx, |this, cx| {
                match res {
                    Ok(_) => this.oob_flow.mark_ready(),
                    Err(err) => this.oob_flow.mark_error(err),
                }
                this.refresh_snapshot_and_visibility(cx);
            });
        })
        .detach();
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let primary_mod = if cfg!(target_os = "macos") {
            ev.keystroke.modifiers.platform
        } else {
            ev.keystroke.modifiers.control
        };

        let shell_modal_open = self.layout.active_modal.is_open();
        let inspector_overlay_open = self.right_panel.read(cx).has_active_overlay();

        if ev.keystroke.key == "escape" {
            if shell_modal_open {
                if !self.is_add_device_running(cx) {
                    self.close_modal(cx);
                }
                cx.stop_propagation();
                return;
            }
            if inspector_overlay_open {
                self.right_panel
                    .update(cx, |panel, cx| panel.dismiss_active_overlay(cx));
                self.last_inspector_overlay_active = self.right_panel.read(cx).has_active_overlay();
                cx.stop_propagation();
                cx.notify();
                return;
            }
            let viewport_w: f32 = window.viewport_size().width.into();
            let show_right_panel = self.layout.effective_right_panel_visible(&self.snapshot);
            let disposition = resolve_narrow_panel_mode(
                viewport_w,
                self.snapshot.navigation.sidebar_open,
                show_right_panel,
            );
            if disposition.show_overlay_right_panel {
                self.controller.set_right_panel_open(false);
                self.refresh_snapshot_and_visibility(cx);
                cx.stop_propagation();
                return;
            }
        }

        if primary_mod && !ev.keystroke.modifiers.shift && !ev.keystroke.modifiers.alt {
            match ev.keystroke.key.as_str() {
                "k" => {
                    if self.layout.active_modal == ShellModalKind::GlobalSearch {
                        self.close_modal(cx);
                        cx.stop_propagation();
                    } else if !shell_modal_open && !inspector_overlay_open {
                        self.open_global_search(window, cx);
                        cx.stop_propagation();
                    }
                }
                _ if shell_modal_open || inspector_overlay_open => {}
                "b" => {
                    let next = !self.snapshot.navigation.sidebar_open;
                    self.set_sidebar_open_instant(next, cx);
                    cx.stop_propagation();
                }
                "." => {
                    let next = !self.snapshot.navigation.right_panel_open;
                    self.controller.set_right_panel_open(next);
                    self.refresh_snapshot_and_visibility(cx);
                    cx.stop_propagation();
                }
                "1" => {
                    self.controller.set_right_panel_open(true);
                    self.controller.set_right_panel_tab(RightPanelTab::Diff);
                    self.refresh_snapshot_and_visibility(cx);
                    cx.stop_propagation();
                }
                "2" => {
                    self.controller.set_right_panel_open(true);
                    self.controller.set_right_panel_tab(RightPanelTab::Checks);
                    self.refresh_snapshot_and_visibility(cx);
                    cx.stop_propagation();
                }
                "3" => {
                    self.controller.set_right_panel_open(true);
                    self.controller.set_right_panel_tab(RightPanelTab::Terminal);
                    self.refresh_snapshot_and_visibility(cx);
                    cx.stop_propagation();
                }
                "4" => {
                    self.controller.set_right_panel_open(true);
                    self.controller.set_right_panel_tab(RightPanelTab::Context);
                    self.refresh_snapshot_and_visibility(cx);
                    cx.stop_propagation();
                }
                "5" => {
                    self.controller.set_right_panel_open(true);
                    self.controller
                        .set_right_panel_tab(RightPanelTab::SandboxPreview);
                    self.refresh_snapshot_and_visibility(cx);
                    cx.stop_propagation();
                }
                "," => {
                    self.controller.open_settings(SettingsSection::General);
                    self.refresh_snapshot_and_visibility(cx);
                    cx.stop_propagation();
                }
                "n" => {
                    self.controller.open_new_task();
                    self.refresh_snapshot_and_visibility(cx);
                    cx.stop_propagation();
                }
                _ => {}
            }
        } else if primary_mod
            && ev.keystroke.modifiers.shift
            && !ev.keystroke.modifiers.alt
            && matches!(ev.keystroke.key.as_str(), "/" | "?")
        {
            if self.layout.active_modal == ShellModalKind::ShortcutCheatSheet {
                self.close_modal(cx);
                cx.stop_propagation();
            } else if !shell_modal_open && !inspector_overlay_open {
                self.layout.open_modal(ShellModalKind::ShortcutCheatSheet);
                self.sync_right_panel_visibility(cx);
                cx.stop_propagation();
                cx.notify();
            }
        }
    }

    fn render_shortcut_cheat_sheet(
        &self,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = tokens.palette;
        let is_macos = cfg!(target_os = "macos");
        let mod_key = if is_macos { "⌘" } else { "Ctrl+" };
        let shift_slash = if is_macos { "⌘⇧/" } else { "Ctrl+Shift+/" };
        let quickbar_hotkey = crate::platform::tray::format_shortcut_for_os(
            &self.controller.tray_menu_model().quick_bar_shortcut,
            is_macos,
        );

        let shortcuts: Vec<(&str, String)> = vec![
            ("全局搜索与快捷命令", format!("{mod_key}K")),
            ("新建任务", format!("{mod_key}N")),
            ("打开全局设置", format!("{mod_key},")),
            ("切换侧边栏", format!("{mod_key}B")),
            ("切换右侧检查器", format!("{mod_key}.")),
            (
                "切换检查器页签（变更/检查/终端/审计/预览）",
                format!("{mod_key}1 – 5"),
            ),
            ("键盘快捷键速查", shift_slash.to_string()),
            ("全局呼出 QuickBar", quickbar_hotkey),
            ("发送当前指令", format!("{mod_key}↵")),
            ("斜杠命令 / 引用文件", "/ · @".to_string()),
            ("审批卡快捷选项（非输入焦点）", "1 – 9".to_string()),
            ("关闭当前浮层", "Esc".to_string()),
        ];

        let body = v_flex()
            .w_full()
            .px_4()
            .py_3()
            .gap_1()
            .children(shortcuts.into_iter().map(|(label, key)| {
                h_flex()
                    .w_full()
                    .h(px(30.0))
                    .justify_between()
                    .items_center()
                    .child(
                        div()
                            .text_xs()
                            .text_color(p.text_primary.to_hsla())
                            .child(label),
                    )
                    .child(kbd_chip(key, tokens))
            }))
            .into_any_element();

        let header_close = native_icon_button("shortcut-sheet-close", 28.0, false, tokens)
            .tooltip(|window, cx| Tooltip::new("关闭 (Esc)").build(window, cx))
            .on_click(cx.listener(|this, _, _, cx| {
                this.close_modal(cx);
            }))
            .child(icon(LucideIcon::X, IconSize::Sm, p.text_tertiary.to_hsla()))
            .into_any_element();

        modal_dialog_shell_with_header_action(
            "mgs-shortcut-cheat-sheet",
            480.0,
            "键盘快捷键",
            None,
            Some(header_close),
            body,
            None,
            tokens,
        )
        .into_any_element()
    }

    fn tone_dot_and_halo(
        &self,
        tone: StatusTone,
        tokens: &MangosteenThemeTokens,
    ) -> (Hsla, Option<Hsla>) {
        let p = tokens.palette;
        match tone {
            StatusTone::Info => (p.info.raw.to_hsla(), Some(p.info.soft.to_hsla())),
            StatusTone::Success => (p.success.raw.to_hsla(), None),
            StatusTone::Warning => (p.warning.raw.to_hsla(), Some(p.warning.soft.to_hsla())),
            StatusTone::Danger => (p.danger.raw.to_hsla(), Some(p.danger.soft.to_hsla())),
            StatusTone::Neutral => (
                p.text_tertiary
                    .mix_srgb(p.surface_navigator, 45.0)
                    .to_hsla(),
                None,
            ),
        }
    }

    /// Unified `40px` frameless top bar used:
    /// - On macOS ONLY when the sidebar is collapsed: exact `40px` height matching the `40px`
    ///   traffic-light container (`12 + 16 + 12`), ZERO logo/wordmark (consistent with expanded
    ///   sidebar top), placing the expand/new-task/search buttons horizontally dead-center with
    ///   the traffic lights.
    /// - On Windows/Linux: calm `TitleBar` with native window controls on the right.
    fn render_collapsed_or_platform_titlebar(
        &self,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = tokens.palette;
        let sidebar_open = self.snapshot.navigation.sidebar_open;
        let (conn_dot, _) = self.tone_dot_and_halo(self.connection_pill.tone, tokens);
        let conn_degraded = matches!(
            self.connection_pill.tone,
            StatusTone::Warning | StatusTone::Danger
        );
        let text_secondary = p.text_secondary.to_hsla();
        let surface_nav = navigator_canvas_bg(tokens);

        let is_macos = cfg!(target_os = "macos");
        let mod_key = if is_macos { "⌘" } else { "Ctrl+" };
        let show_collapsed_controls = is_macos || !sidebar_open;
        let toggle_tip: SharedString = if sidebar_open {
            format!("折叠侧边栏 ({mod_key}B)").into()
        } else {
            format!("展开侧边栏 ({mod_key}B)").into()
        };
        let new_task_tip: SharedString = format!("新建任务 ({mod_key}N)").into();
        let search_tip: SharedString = format!("全局搜索 ({mod_key}K)").into();

        let left_controls = h_flex()
            .gap_1()
            .items_center()
            .child(
                native_icon_button("tb-sidebar-toggle", 28.0, false, tokens)
                    .tooltip(move |window, cx| Tooltip::new(toggle_tip.clone()).build(window, cx))
                    .on_click(cx.listener(|this, _, _, cx| {
                        let next = !this.snapshot.navigation.sidebar_open;
                        this.set_sidebar_open_instant(next, cx);
                    }))
                    .child(icon(
                        if show_collapsed_controls {
                            LucideIcon::PanelLeft
                        } else {
                            LucideIcon::PanelLeftClose
                        },
                        IconSize::Sm,
                        text_secondary,
                    )),
            )
            .when(show_collapsed_controls, |row| {
                row.child(
                    native_icon_button("tb-quick-new-task", 28.0, false, tokens)
                        .tooltip(move |window, cx| {
                            Tooltip::new(new_task_tip.clone()).build(window, cx)
                        })
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.controller.open_new_task();
                            this.refresh_snapshot_and_visibility(cx);
                        }))
                        .child(icon(LucideIcon::SquarePen, IconSize::Sm, text_secondary)),
                )
            })
            .when(!is_macos || show_collapsed_controls, |row| {
                row.child(
                    native_icon_button("tb-global-search", 28.0, false, tokens)
                        .tooltip(move |window, cx| {
                            Tooltip::new(search_tip.clone()).build(window, cx)
                        })
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.open_global_search(window, cx);
                        }))
                        .child(icon(LucideIcon::Search, IconSize::Sm, text_secondary)),
                )
            })
            .when(conn_degraded, |row| {
                let (pill_bg, pill_fg) = if self.connection_pill.tone == StatusTone::Danger {
                    (p.danger.soft.to_hsla(), p.danger.text.to_hsla())
                } else {
                    (p.warning.soft.to_hsla(), p.warning.text.to_hsla())
                };
                row.child(
                    div()
                        .id("tb-connection-pill")
                        .tooltip(|window, cx| Tooltip::new("查看设备连接状态").build(window, cx))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.controller.open_settings(SettingsSection::Connections);
                            this.refresh_snapshot_and_visibility(cx);
                        }))
                        .child(status_pill(
                            self.connection_pill.label.clone(),
                            pill_bg,
                            pill_fg,
                            Some(conn_dot),
                        )),
                )
            });

        if cfg!(target_os = "macos") {
            // Exact 40px macOS bar matching traffic-light container (12 + 16 + 12 = 40px),
            // zero logo, pixel-aligned with traffic lights. Isolate Drag to the empty spacer
            // so interactive buttons are never swallowed by window dragging.
            h_flex()
                .h(px(40.0))
                .w_full()
                .pl(px(80.0))
                .pr_3()
                .bg(surface_nav)
                .items_center()
                .child(left_controls)
                .child(
                    div()
                        .flex_1()
                        .h_full()
                        .window_control_area(WindowControlArea::Drag),
                )
                .into_any_element()
        } else {
            TitleBar::new()
                .bg(surface_nav)
                .border_b_0()
                .child(
                    h_flex()
                        .w_full()
                        .h_full()
                        .justify_between()
                        .items_center()
                        .pr_3()
                        .child(left_controls),
                )
                .into_any_element()
        }
    }

    /// Minimal OOB bootstrap recovery view shown ONLY when the embedded local Hub has not reached
    /// `Ready` (bootstrapping or startup failure). Normal navigation lands directly in TaskWorkspace.
    fn render_oob_recovery(
        &self,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if self.oob_flow.phase == OobPhase::Error {
            let err_msg = self
                .oob_flow
                .message
                .as_deref()
                .unwrap_or("本机 Hub 初始化异常，请检查端口占用或重试启动。");
            let action = v_flex()
                .w(px(420.0))
                .max_w_full()
                .gap_3()
                .items_center()
                .child(inline_banner(
                    InlineBannerTone::Danger,
                    err_msg.to_string(),
                    tokens,
                ))
                .child(
                    h_flex()
                        .gap_2()
                        .items_center()
                        .justify_center()
                        .child(
                            Button::new("oob-retry-btn")
                                .primary()
                                .label("重试启动本机 Hub")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.retry_local_oob(cx);
                                })),
                        )
                        .child(
                            Button::new("oob-connections-btn")
                                .ghost()
                                .label("管理连接设备")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.controller.open_settings(SettingsSection::Connections);
                                    this.refresh_snapshot_and_visibility(cx);
                                })),
                        ),
                )
                .into_any_element();
            return empty_state(
                brand_mark_themed(36.0, tokens),
                "本机 Hub 启动失败".to_string(),
                Some(action),
                tokens,
            );
        }

        let title = match self.oob_flow.phase {
            OobPhase::Bootstrapping => "正在启动本机 Hub 服务…",
            _ => "正在准备本机工作区…",
        };
        empty_state(
            brand_mark_themed(36.0, tokens),
            title.to_string(),
            None,
            tokens,
        )
    }
}

impl Focusable for MangosteenDesktopApp {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for MangosteenDesktopApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let is_dark = tokens.mode.is_dark();
        let canvas_bg = navigator_canvas_bg(&tokens);
        let paper_bg = p.surface_paper.to_hsla();
        let border = p.border.to_hsla();
        let backdrop = p.backdrop.to_hsla();
        let sidebar_open = self.snapshot.navigation.sidebar_open;
        let show_right_panel = self.layout.effective_right_panel_visible(&self.snapshot);
        let viewport_w: f32 = window.viewport_size().width.into();
        let disposition = resolve_narrow_panel_mode(viewport_w, sidebar_open, show_right_panel);
        let show_top_titlebar = !cfg!(target_os = "macos") || !disposition.show_inline_sidebar;
        let route = resolve_center_stage(&self.snapshot);
        let inspector_overlay = self
            .right_panel
            .update(cx, |panel, cx| panel.render_root_overlay(window, cx));

        let center_el: AnyElement = if self.oob_flow.phase != OobPhase::Ready
            && !matches!(route, CenterStageRoute::Settings)
        {
            self.render_oob_recovery(&tokens, cx)
        } else {
            match route {
                CenterStageRoute::Settings => self.settings_canvas.clone().into_any_element(),
                CenterStageRoute::Automations => self.automation_view.clone().into_any_element(),
                CenterStageRoute::TaskWorkspace | CenterStageRoute::WorkspaceHome => v_flex()
                    .size_full()
                    .bg(paper_bg)
                    .child(
                        div()
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .child(self.chat_stage.clone()),
                    )
                    .child(div().w_full().child(self.composer_dock.clone()))
                    .into_any_element(),
            }
        };

        // Joined Paper Card wrapping CenterStage + Split RightInspectorPanel (or Overlay Drawer on
        // narrow windows 920-1199px to guarantee CenterStage >= 420px).
        let paper_card_body: AnyElement = if disposition.show_inline_right_panel {
            let right_resize_ctrl = Arc::clone(&self.controller);
            h_resizable("mgs-paper-inspector-split")
                .on_resize(move |state, _window, cx| {
                    if let Some(&width) = state.read(cx).sizes().get(1) {
                        right_resize_ctrl.set_right_panel_width(f32::from(width));
                    }
                })
                .child(
                    resizable_panel()
                        .size_range(px(tokens.layout.center_stage_min_width)..px(f32::INFINITY))
                        .child(div().size_full().min_w_0().child(center_el)),
                )
                .child(
                    resizable_panel()
                        .size(px(self.snapshot.navigation.right_panel_width))
                        .size_range(px(tokens.layout.right_panel_min_width)..px(880.0))
                        .child(div().size_full().min_w_0().child(self.right_panel.clone())),
                )
                .into_any_element()
        } else if disposition.show_overlay_right_panel {
            let available_w = if disposition.show_inline_sidebar {
                (viewport_w - self.snapshot.navigation.sidebar_width - 16.0).max(320.0)
            } else {
                (viewport_w - 16.0).max(320.0)
            };
            let min_w = tokens.layout.right_panel_min_width.min(available_w);
            let max_w = 520.0_f32.min(available_w).max(min_w);
            let drawer_w = (available_w - 36.0).clamp(min_w, max_w);
            div()
                .relative()
                .size_full()
                .min_w_0()
                .child(center_el)
                .child(
                    div()
                        .id("narrow-inspector-backdrop")
                        .absolute()
                        .inset_0()
                        .bg(backdrop)
                        .flex()
                        .justify_end()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| {
                                this.controller.set_right_panel_open(false);
                                this.refresh_snapshot_and_visibility(cx);
                            }),
                        )
                        .child(
                            div()
                                .w(px(drawer_w))
                                .h_full()
                                .bg(paper_bg)
                                .border_l_1()
                                .border_color(border)
                                .shadow(floating_shadows(is_dark))
                                .on_mouse_down(MouseButton::Left, |_, _, cx| {
                                    cx.stop_propagation();
                                })
                                .child(self.right_panel.clone()),
                        ),
                )
                .into_any_element()
        } else {
            div()
                .size_full()
                .min_w_0()
                .child(center_el)
                .into_any_element()
        };

        let paper_card_inner = div()
            .size_full()
            .bg(paper_bg)
            .rounded(px(r.panel))
            .border_1()
            .border_color(border)
            .shadow(paper_card_shadows(is_dark))
            .overflow_hidden()
            .child(paper_card_body);

        let paper_card_shell: AnyElement = div()
            .flex_1()
            .min_w_0()
            .h_full()
            .pr_2()
            .pb_2()
            .when(!show_top_titlebar, |d| d.pt_2())
            .when(!disposition.show_inline_sidebar, |d| d.pl_2())
            .child(paper_card_inner)
            .into_any_element();

        let main_body: AnyElement = if disposition.show_inline_sidebar {
            let sidebar_resize_ctrl = Arc::clone(&self.controller);
            h_resizable("mgs-shell-sidebar-split")
                .with_handle_appearance(std::rc::Rc::new(|_handle, _window, _cx| None))
                .on_resize(move |state, _window, cx| {
                    if let Some(&width) = state.read(cx).sizes().first() {
                        sidebar_resize_ctrl.set_sidebar_width(f32::from(width));
                    }
                })
                .child(
                    resizable_panel()
                        .size(px(self.snapshot.navigation.sidebar_width))
                        .size_range(
                            px(tokens.layout.sidebar_min_width)
                                ..px(tokens.layout.sidebar_max_width),
                        )
                        .child(self.sidebar_view.clone()),
                )
                .child(
                    resizable_panel()
                        .size_range(px(tokens.layout.center_stage_min_width)..px(f32::INFINITY))
                        .child(paper_card_shell),
                )
                .into_any_element()
        } else {
            paper_card_shell
        };

        div()
            .relative()
            .size_full()
            .bg(canvas_bg)
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .child(
                v_flex()
                    .size_full()
                    .when(show_top_titlebar, |col| {
                        col.child(self.render_collapsed_or_platform_titlebar(&tokens, cx))
                    })
                    .child(div().flex_1().min_h_0().w_full().child(main_body)),
            )
            // Inspector-owned full-window overlays (Delivery/Rewind/Handoff/Promote modals or
            // fullscreen Sandbox Preview), lifted above the split panel so they are never clipped.
            .when_some(inspector_overlay, |root, overlay| root.child(overlay))
            // Shell modal overlay layer (RightInspectorPanel WebView is already hidden via set_panel_visible(false))
            .when(self.layout.active_modal.is_open(), |root| {
                let modal_el: AnyElement = match &self.layout.active_modal {
                    ShellModalKind::GlobalSearch => self.global_search.clone().into_any_element(),
                    ShellModalKind::AddDevice => self
                        .add_device_dialog
                        .clone()
                        .map(IntoElement::into_any_element)
                        .unwrap_or_else(|| div().into_any_element()),
                    ShellModalKind::EditDevice { .. } => self
                        .edit_device_dialog
                        .clone()
                        .map(IntoElement::into_any_element)
                        .unwrap_or_else(|| div().into_any_element()),
                    ShellModalKind::MobileExport { .. } => self
                        .mobile_export_dialog
                        .clone()
                        .map(IntoElement::into_any_element)
                        .unwrap_or_else(|| div().into_any_element()),
                    ShellModalKind::ShortcutCheatSheet => {
                        self.render_shortcut_cheat_sheet(&tokens, cx)
                    }
                    ShellModalKind::None => div().into_any_element(),
                };
                root.child(
                    div()
                        .id("shell-modal-backdrop")
                        .absolute()
                        .inset_0()
                        .bg(backdrop)
                        .flex()
                        .items_center()
                        .justify_center()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| {
                                if !this.is_add_device_running(cx) {
                                    this.close_modal(cx);
                                }
                            }),
                        )
                        .child(
                            div()
                                .on_mouse_down(MouseButton::Left, |_, _, cx| {
                                    cx.stop_propagation();
                                })
                                .child(modal_el),
                        ),
                )
            })
            // Floating toast overlay rendered LAST so cross-task alerts and deeplink notices
            // always remain visible above open modals (z-order: modals < toast).
            .when_some(
                self.notification_toast.clone(),
                |root, (_seq, title, body)| {
                    root.child(
                        h_flex()
                            .absolute()
                            .top(px(44.0))
                            .right(px(20.0))
                            .max_w(px(380.0))
                            .px_3p5()
                            .py_2p5()
                            .rounded(px(r.panel))
                            .bg(p.surface_floating.to_hsla())
                            .border_1()
                            .border_color(border)
                            .shadow(floating_shadows(is_dark))
                            .items_start()
                            .gap_3()
                            .child(
                                v_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_xs()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(p.text_primary.to_hsla())
                                            .child(title),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(p.text_secondary.to_hsla())
                                            .child(body),
                                    ),
                            )
                            .child(
                                native_icon_button("dismiss-notif-toast", 24.0, false, &tokens)
                                    .tooltip(|window, cx| {
                                        Tooltip::new("关闭提示").build(window, cx)
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.dismiss_notification_toast(cx);
                                    }))
                                    .child(icon(
                                        LucideIcon::X,
                                        IconSize::Xs,
                                        p.text_tertiary.to_hsla(),
                                    )),
                            ),
                    )
                },
            )
    }
}
