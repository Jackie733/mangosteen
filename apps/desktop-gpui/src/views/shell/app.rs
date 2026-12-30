//! Root `MangosteenDesktopApp` GPUI view orchestrating:
//! - Frameless `TitleBar` (macOS traffic-light clearance + Windows/Linux chrome + connection
//!   status pill + Global Search `Cmd/Ctrl+K` + theme toggle + right-panel toggle)
//! - KISS `DesktopSidebar` (compact 32px rows grouped by Device -> Project -> Tasks + Timeline,
//!   unread/attention badges, quick new-task button, Automations & Settings nav)
//! - Center stage (`WorkspaceHome` / OOB onboarding, OR `ChatStageView` + `ComposerDockView`,
//!   OR `SettingsCanvas`, OR `AutomationView`)
//! - Collapsible `RightInspectorPanel` with strict `set_panel_visible(false, cx)` synchronization
//!   whenever collapsed, navigating away from `TaskWorkspace`, or opening any overlay dialog!

use std::collections::HashSet;
use std::sync::Arc;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{ActiveTheme as _, Sizable as _, TitleBar, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_client::events::ClientEvent;
use mgs_client::registry::MobileExportStatus;

use crate::state::{
    ActiveView, DesktopAppController, DesktopUiSnapshot, SettingsSection, TaskFilter,
};
use crate::theme::{DensityTokens, apply_mangosteen_theme};
use crate::views::chat::ChatStageView;
use crate::views::composer::ComposerDockView;
use crate::views::diff_delivery::RightInspectorPanel;
use crate::views::settings::{AutomationView, SettingsCanvas, SettingsShellRequest};

use super::dialogs::{
    AddDeviceDialog, AddDeviceEvent, EditDeviceDialog, EditDeviceEvent, GlobalSearchDialog,
    GlobalSearchEvent, MobileExportDialog, MobileExportEvent,
};
use super::viewmodel::{
    CenterStageRoute, GlobalQuickAction, GlobalSearchState, OobFlowState, OobPhase,
    ShellLayoutCoordinator, ShellModalKind, SidebarMode, SidebarViewModel, StatusTone,
    build_sidebar_model, format_project_counters, resolve_center_stage,
};

/// Callback invoked when the user updates the global QuickBar shortcut from Settings.
pub type HotkeyRebindCallback = Arc<dyn Fn(String) + Send + Sync>;

pub struct MangosteenDesktopApp {
    controller: Arc<DesktopAppController>,
    focus_handle: FocusHandle,

    // Peer Wave 5B views wired via exact public contracts
    chat_stage: Entity<ChatStageView>,
    composer_dock: Entity<ComposerDockView>,
    right_panel: Entity<RightInspectorPanel>,

    // Owned Wave 5B settings & automations views
    settings_canvas: Entity<SettingsCanvas>,
    automation_view: Entity<AutomationView>,

    // Overlay modal views
    global_search: Entity<GlobalSearchDialog>,
    add_device_dialog: Option<Entity<AddDeviceDialog>>,
    edit_device_dialog: Option<Entity<EditDeviceDialog>>,
    mobile_export_dialog: Option<Entity<MobileExportDialog>>,

    // Shell state & coordinators
    snapshot: DesktopUiSnapshot,
    sidebar_mode: SidebarMode,
    collapsed_devices: HashSet<String>,
    collapsed_projects: HashSet<(String, String)>,
    oob_flow: OobFlowState,
    layout: ShellLayoutCoordinator,
    on_rebind_hotkey: Option<HotkeyRebindCallback>,
    notification_toast: Option<(String, String)>,

    _subscriptions: Vec<Subscription>,
    _ui_watch_task: Task<()>,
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
        let snapshot = controller.ui_snapshot();
        let oob_flow = OobFlowState::from_snapshot(&snapshot.oob_state);
        let focus_handle = cx.focus_handle();

        // Wire Wave 5B peer views through their exact public contracts
        let chat_stage = cx.new(|cx| ChatStageView::new(Arc::clone(&controller), window, cx));
        let composer_dock = cx.new(|cx| ComposerDockView::new(Arc::clone(&controller), window, cx));
        let right_panel =
            cx.new(|cx| RightInspectorPanel::new(Arc::clone(&controller), window, cx));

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
                            this.controller.open_workspace_home();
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

        let mut ui_watch_rx = controller.subscribe_ui_changes();
        let watch_ctrl = Arc::clone(&controller);
        let ui_watch_task = cx.spawn(async move |this, cx| {
            while ui_watch_rx.changed().await.is_ok() {
                let next = watch_ctrl.ui_snapshot();
                let alive = this
                    .update(cx, |this, cx| {
                        this.snapshot = next;
                        this.oob_flow.sync_from_snapshot(&this.snapshot.oob_state);
                        if this.snapshot.navigation.search_dialog_open
                            && this.layout.active_modal == ShellModalKind::None
                        {
                            this.layout.open_modal(ShellModalKind::GlobalSearch);
                        }
                        this.settings_canvas.update(cx, |view, cx| {
                            view.sync_section(this.snapshot.navigation.settings_section, cx);
                        });
                        this.sync_right_panel_visibility(cx);
                        cx.notify();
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
                                this.notification_toast = Some((title, body));
                                cx.notify();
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

        let mut app = Self {
            controller,
            focus_handle,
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
            sidebar_mode: SidebarMode::Projects,
            collapsed_devices: HashSet::new(),
            collapsed_projects: HashSet::new(),
            oob_flow,
            layout: ShellLayoutCoordinator::new(),
            on_rebind_hotkey,
            notification_toast: None,
            _subscriptions: vec![sub_search],
            _ui_watch_task: ui_watch_task,
            _client_events_task: client_events_task,
            _settings_req_task: settings_req_task,
        };
        app.sync_right_panel_visibility(cx);
        app
    }

    fn refresh_snapshot_and_visibility(&mut self, cx: &mut Context<Self>) {
        self.snapshot = self.controller.ui_snapshot();
        self.oob_flow.sync_from_snapshot(&self.snapshot.oob_state);
        self.sync_right_panel_visibility(cx);
        cx.notify();
    }

    /// Strict native WebView z-order guard: consumes any queued Chat -> Inspector HTML artifact
    /// handoff and propagates visibility into `RightInspectorPanel` whenever collapsed,
    /// navigating away from `TaskWorkspace`, or opening any overlay dialog.
    fn sync_right_panel_visibility(&mut self, cx: &mut Context<Self>) {
        if let Some(req) = crate::views::chat::active_inspector_artifact() {
            crate::views::chat::clear_active_inspector_artifact();
            self.right_panel.update(cx, |panel, cx| {
                panel.set_sandbox_html(req.card.code, req.card.is_unclosed_streaming, cx);
            });
        }
        if let Some(visible) = self
            .layout
            .next_right_panel_visibility_transition(&self.snapshot)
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
        self._subscriptions.push(sub);
        self.add_device_dialog = Some(dlg);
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
        self._subscriptions.push(sub);
        self.edit_device_dialog = Some(dlg);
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
        self._subscriptions.push(sub);
        self.mobile_export_dialog = Some(dlg);
        self.layout
            .open_modal(ShellModalKind::MobileExport { profile_id });
        self.sync_right_panel_visibility(cx);
        cx.notify();
    }

    fn close_modal(&mut self, cx: &mut Context<Self>) {
        self.layout.close_modal();
        self.add_device_dialog = None;
        self.edit_device_dialog = None;
        self.mobile_export_dialog = None;
        if self.snapshot.navigation.search_dialog_open {
            self.controller.set_search_dialog_open(false);
        }
        self.refresh_snapshot_and_visibility(cx);
    }

    fn handle_settings_request(
        &mut self,
        req: SettingsShellRequest,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match req {
            SettingsShellRequest::CloseSettings => {
                self.controller.open_workspace_home();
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
                self.controller.select_task(None, None, None);
                self.refresh_snapshot_and_visibility(cx);
            }
            GlobalQuickAction::OpenWorkspaceHome => {
                self.controller.open_workspace_home();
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
            GlobalQuickAction::ToggleTheme => self.toggle_theme(cx),
            GlobalQuickAction::ToggleSidebar => {
                let open = !self.snapshot.navigation.sidebar_open;
                self.controller.set_sidebar_open(open);
                self.refresh_snapshot_and_visibility(cx);
            }
        }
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

        if ev.keystroke.key == "escape" && self.layout.active_modal.is_open() {
            self.close_modal(cx);
            return;
        }
        if primary_mod && !ev.keystroke.modifiers.shift && !ev.keystroke.modifiers.alt {
            match ev.keystroke.key.as_str() {
                "k" => {
                    if self.layout.active_modal == ShellModalKind::GlobalSearch {
                        self.close_modal(cx);
                    } else {
                        self.open_global_search(window, cx);
                    }
                }
                "b" => {
                    let next = !self.snapshot.navigation.sidebar_open;
                    self.controller.set_sidebar_open(next);
                    self.refresh_snapshot_and_visibility(cx);
                }
                "." => {
                    let next = !self.snapshot.navigation.right_panel_open;
                    self.controller.set_right_panel_open(next);
                    self.refresh_snapshot_and_visibility(cx);
                }
                _ => {}
            }
        }
    }

    fn tone_color(&self, tone: StatusTone, cx: &App) -> Hsla {
        let theme = cx.theme();
        match tone {
            StatusTone::Info => theme.info,
            StatusTone::Success => theme.success,
            StatusTone::Warning => theme.warning,
            StatusTone::Danger => theme.danger,
            StatusTone::Neutral => theme.muted_foreground,
        }
    }

    fn render_titlebar(
        &self,
        sidebar_vm: &SidebarViewModel,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let theme = cx.theme();
        let muted = theme.muted_foreground;
        let is_dark = theme.is_dark();
        let sidebar_open = self.snapshot.navigation.sidebar_open;
        let right_open = self.snapshot.navigation.right_panel_open;
        let in_task = self.snapshot.navigation.active_view == ActiveView::TaskWorkspace
            && self.snapshot.navigation.selected_task_id.is_some();
        let conn_color = self.tone_color(sidebar_vm.connection_pill.tone, cx);
        let search_hint = GlobalSearchState::shortcut_hint(cfg!(target_os = "macos"));

        TitleBar::new().child(
            h_flex()
                .w_full()
                .justify_between()
                .items_center()
                .pr_2()
                .child(
                    h_flex()
                        .gap_1()
                        .items_center()
                        .child(
                            Button::new("tb-brand")
                                .xsmall()
                                .ghost()
                                .label("Mangosteen")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.controller.open_workspace_home();
                                    this.refresh_snapshot_and_visibility(cx);
                                })),
                        )
                        .child(
                            Button::new("tb-sidebar-toggle")
                                .xsmall()
                                .ghost()
                                .label(if sidebar_open {
                                    "收起侧栏"
                                } else {
                                    "展开侧栏"
                                })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    let next = !this.snapshot.navigation.sidebar_open;
                                    this.controller.set_sidebar_open(next);
                                    this.refresh_snapshot_and_visibility(cx);
                                })),
                        )
                        .child(
                            div()
                                .id("tb-connection-pill")
                                .cursor_pointer()
                                .px_2()
                                .py_0p5()
                                .rounded_full()
                                .bg(theme.secondary)
                                .border_1()
                                .border_color(theme.border)
                                .text_xs()
                                .text_color(conn_color)
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.controller.open_settings(SettingsSection::Connections);
                                    this.refresh_snapshot_and_visibility(cx);
                                }))
                                .child(sidebar_vm.connection_pill.label.clone()),
                        ),
                )
                .child(
                    h_flex()
                        .gap_1()
                        .items_center()
                        .child(
                            Button::new("tb-global-search")
                                .xsmall()
                                .outline()
                                .label(format!("搜索 {search_hint}"))
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.open_global_search(window, cx);
                                })),
                        )
                        .child(
                            Button::new("tb-theme-toggle")
                                .xsmall()
                                .ghost()
                                .label(if is_dark { "浅色" } else { "深色" })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.toggle_theme(cx);
                                })),
                        )
                        .when(in_task, |row| {
                            row.child(
                                Button::new("tb-right-panel-toggle")
                                    .xsmall()
                                    .when(right_open, |b| b.primary())
                                    .when(!right_open, |b| b.outline())
                                    .label(if right_open {
                                        "隐藏检查器"
                                    } else {
                                        "检查器"
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let next = !this.snapshot.navigation.right_panel_open;
                                        this.controller.set_right_panel_open(next);
                                        this.refresh_snapshot_and_visibility(cx);
                                    })),
                            )
                        })
                        .when(self.snapshot.badge_count > 0, |row| {
                            row.child(
                                div()
                                    .px_1p5()
                                    .py_0p5()
                                    .rounded_full()
                                    .bg(theme.warning)
                                    .text_xs()
                                    .text_color(theme.warning_foreground)
                                    .child(format!("{}", self.snapshot.badge_count)),
                            )
                        })
                        .when(self.snapshot.badge_count == 0, |row| {
                            row.child(div().text_xs().text_color(muted).child(""))
                        }),
                ),
        )
    }

    fn render_sidebar(&self, vm: &SidebarViewModel, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let sidebar_bg = theme.sidebar;
        let border = theme.border;
        let muted = theme.muted_foreground;
        let primary = theme.primary;
        let accent = theme.accent;
        let row_h = px(DensityTokens::MANGOSTEEN.task_row_height);
        let width = px(self.snapshot.navigation.sidebar_width);
        let active_view = self.snapshot.navigation.active_view;

        v_flex()
            .w(width)
            .h_full()
            .bg(sidebar_bg)
            .border_r_1()
            .border_color(border)
            .child(
                // Top quick actions: New Task + Mode switcher
                v_flex()
                    .p_2()
                    .gap_2()
                    .border_b_1()
                    .border_color(border)
                    .child(
                        h_flex()
                            .gap_1()
                            .child(
                                div().flex_1().child(
                                    Button::new("sb-new-task")
                                        .small()
                                        .primary()
                                        .label("+ 新建任务")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.controller.select_task(None, None, None);
                                            this.refresh_snapshot_and_visibility(cx);
                                        })),
                                ),
                            )
                            .child(
                                Button::new("sb-add-device")
                                    .small()
                                    .outline()
                                    .label("+ 设备")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.open_add_device(window, cx);
                                    })),
                            ),
                    )
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .child(
                                h_flex()
                                    .gap_1()
                                    .child(
                                        Button::new("sb-mode-projects")
                                            .xsmall()
                                            .when(self.sidebar_mode == SidebarMode::Projects, |b| {
                                                b.primary()
                                            })
                                            .when(self.sidebar_mode != SidebarMode::Projects, |b| {
                                                b.ghost()
                                            })
                                            .label("设备/项目")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.sidebar_mode = SidebarMode::Projects;
                                                cx.notify();
                                            })),
                                    )
                                    .child(
                                        Button::new("sb-mode-timeline")
                                            .xsmall()
                                            .when(self.sidebar_mode == SidebarMode::Timeline, |b| {
                                                b.primary()
                                            })
                                            .when(self.sidebar_mode != SidebarMode::Timeline, |b| {
                                                b.ghost()
                                            })
                                            .label("时间线")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.sidebar_mode = SidebarMode::Timeline;
                                                cx.notify();
                                            })),
                                    ),
                            )
                            .child(
                                Button::new("sb-filter-toggle")
                                    .xsmall()
                                    .ghost()
                                    .label(match vm.task_filter {
                                        TaskFilter::Open => "进行中",
                                        TaskFilter::Closed => "已关闭",
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let next = match this.snapshot.navigation.task_filter {
                                            TaskFilter::Open => TaskFilter::Closed,
                                            TaskFilter::Closed => TaskFilter::Open,
                                        };
                                        this.controller.set_task_filter(next);
                                        this.refresh_snapshot_and_visibility(cx);
                                    })),
                            ),
                    ),
            )
            // Scrollable Device -> Project -> Tasks tree OR Timeline list
            .child(
                v_flex()
                    .id("desktop-sidebar-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .p_2()
                    .gap_1()
                    .child(match self.sidebar_mode {
                        SidebarMode::Timeline => v_flex()
                            .gap_0p5()
                            .children(vm.timeline_tasks.iter().map(|row| {
                                let pid = row.profile_id.clone();
                                let proj = row.project_id.clone();
                                let tid = row.task_id.clone();
                                let dot_color = self.tone_color(row.tone, cx);
                                h_flex()
                                    .id(SharedString::from(format!(
                                        "sb-tl-{}-{}",
                                        row.profile_id, row.task_id
                                    )))
                                    .cursor_pointer()
                                    .h(row_h)
                                    .px_2()
                                    .rounded_md()
                                    .items_center()
                                    .gap_2()
                                    .bg(if row.selected {
                                        accent
                                    } else {
                                        gpui_kit::transparent_black()
                                    })
                                    .border_l_2()
                                    .border_color(if row.selected {
                                        primary
                                    } else {
                                        gpui_kit::transparent_black()
                                    })
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.controller.select_task(
                                            Some(pid.clone()),
                                            Some(proj.clone()),
                                            Some(tid.clone()),
                                        );
                                        this.refresh_snapshot_and_visibility(cx);
                                    }))
                                    .child(div().size(px(7.0)).rounded_full().bg(dot_color))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .text_sm()
                                            .truncate()
                                            .child(row.title.clone()),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(muted)
                                            .truncate()
                                            .child(row.project_name.clone()),
                                    )
                            }))
                            .into_any_element(),
                        SidebarMode::Projects => v_flex()
                            .gap_2()
                            .children(vm.devices.iter().map(|dev| {
                                let dev_pid = dev.profile_id.clone();
                                let dev_color = self.tone_color(dev.status_tone, cx);
                                v_flex()
                                    .gap_0p5()
                                    .child(
                                        h_flex()
                                            .id(SharedString::from(format!(
                                                "sb-dev-{}",
                                                dev.profile_id
                                            )))
                                            .cursor_pointer()
                                            .h(px(28.0))
                                            .px_2()
                                            .rounded_md()
                                            .justify_between()
                                            .items_center()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                if !this.collapsed_devices.remove(&dev_pid) {
                                                    this.collapsed_devices.insert(dev_pid.clone());
                                                }
                                                cx.notify();
                                            }))
                                            .child(
                                                h_flex()
                                                    .gap_1p5()
                                                    .items_center()
                                                    .child(
                                                        div()
                                                            .size(px(6.0))
                                                            .rounded_full()
                                                            .bg(dev_color),
                                                    )
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .font_weight(FontWeight::SEMIBOLD)
                                                            .text_color(muted)
                                                            .child(dev.name.clone()),
                                                    ),
                                            )
                                            .when(dev.attention_count > 0, |hdr| {
                                                hdr.child(
                                                    div()
                                                        .px_1p5()
                                                        .rounded_full()
                                                        .bg(theme.warning)
                                                        .text_xs()
                                                        .text_color(theme.warning_foreground)
                                                        .child(format!("{}", dev.attention_count)),
                                                )
                                            }),
                                    )
                                    .when(!dev.collapsed, |col| {
                                        col.children(dev.projects.iter().map(|proj| {
                                            let p_key =
                                                (proj.profile_id.clone(), proj.project_id.clone());
                                            let p_new_prof = proj.profile_id.clone();
                                            let p_new_id = proj.project_id.clone();
                                            v_flex()
                                                .gap_0p5()
                                                .child(
                                                    h_flex()
                                                        .id(SharedString::from(format!(
                                                            "sb-proj-{}-{}",
                                                            proj.profile_id, proj.project_id
                                                        )))
                                                        .cursor_pointer()
                                                        .h(px(28.0))
                                                        .pl_3()
                                                        .pr_1()
                                                        .rounded_md()
                                                        .justify_between()
                                                        .items_center()
                                                        .bg(if proj.selected {
                                                            accent
                                                        } else {
                                                            gpui_kit::transparent_black()
                                                        })
                                                        .on_click(cx.listener(
                                                            move |this, _, _, cx| {
                                                                if !this
                                                                    .collapsed_projects
                                                                    .remove(&p_key)
                                                                {
                                                                    this.collapsed_projects
                                                                        .insert(p_key.clone());
                                                                }
                                                                cx.notify();
                                                            },
                                                        ))
                                                        .child(
                                                            div()
                                                                .text_xs()
                                                                .font_weight(FontWeight::MEDIUM)
                                                                .truncate()
                                                                .child(proj.name.clone()),
                                                        )
                                                        .child(
                                                            Button::new(SharedString::from(
                                                                format!(
                                                                    "sb-proj-new-{}-{}",
                                                                    proj.profile_id,
                                                                    proj.project_id
                                                                ),
                                                            ))
                                                            .xsmall()
                                                            .ghost()
                                                            .label("+")
                                                            .on_click(cx.listener(
                                                                move |this, _, _, cx| {
                                                                    this.controller.select_task(
                                                                        Some(p_new_prof.clone()),
                                                                        Some(p_new_id.clone()),
                                                                        None,
                                                                    );
                                                                    this.refresh_snapshot_and_visibility(cx);
                                                                },
                                                            )),
                                                        ),
                                                )
                                                .when(!proj.collapsed, |pcol| {
                                                    pcol.children(proj.tasks.iter().map(|row| {
                                                        let pid = row.profile_id.clone();
                                                        let proj_id = row.project_id.clone();
                                                        let tid = row.task_id.clone();
                                                        let dot_color =
                                                            self.tone_color(row.tone, cx);
                                                        h_flex()
                                                            .id(SharedString::from(format!(
                                                                "sb-task-{}-{}",
                                                                row.profile_id, row.task_id
                                                            )))
                                                            .cursor_pointer()
                                                            .h(row_h)
                                                            .pl_5()
                                                            .pr_2()
                                                            .rounded_md()
                                                            .items_center()
                                                            .gap_2()
                                                            .bg(if row.selected {
                                                                accent
                                                            } else {
                                                                gpui_kit::transparent_black()
                                                            })
                                                            .border_l_2()
                                                            .border_color(if row.selected {
                                                                primary
                                                            } else {
                                                                gpui_kit::transparent_black()
                                                            })
                                                            .on_click(cx.listener(
                                                                move |this, _, _, cx| {
                                                                    this.controller.select_task(
                                                                        Some(pid.clone()),
                                                                        Some(proj_id.clone()),
                                                                        Some(tid.clone()),
                                                                    );
                                                                    this.refresh_snapshot_and_visibility(cx);
                                                                },
                                                            ))
                                                            .child(
                                                                div()
                                                                    .size(px(6.5))
                                                                    .rounded_full()
                                                                    .bg(dot_color),
                                                            )
                                                            .child(
                                                                div()
                                                                    .flex_1()
                                                                    .min_w_0()
                                                                    .text_sm()
                                                                    .truncate()
                                                                    .child(row.title.clone()),
                                                            )
                                                    }))
                                                })
                                        }))
                                    })
                            }))
                            .into_any_element(),
                    }),
            )
            // Bottom navigation footer: Automations + Settings
            .child(
                v_flex()
                    .p_2()
                    .gap_1()
                    .border_t_1()
                    .border_color(border)
                    .child(
                        Button::new("sb-nav-automations")
                            .small()
                            .when(active_view == ActiveView::Automations, |b| b.primary())
                            .when(active_view != ActiveView::Automations, |b| b.ghost())
                            .label("定时任务 Automations")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.controller.open_automations();
                                this.refresh_snapshot_and_visibility(cx);
                            })),
                    )
                    .child(
                        Button::new("sb-nav-settings")
                            .small()
                            .when(active_view == ActiveView::Settings, |b| b.primary())
                            .when(active_view != ActiveView::Settings, |b| b.ghost())
                            .label("设置 Settings")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.controller.open_settings(SettingsSection::General);
                                this.refresh_snapshot_and_visibility(cx);
                            })),
                    ),
            )
    }

    fn render_workspace_home(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let muted = theme.muted_foreground;
        let card_bg = theme.secondary;
        let show_oob = self.oob_flow.should_show_onboarding(&self.snapshot);

        v_flex()
            .id("workspace-home-scroll")
            .size_full()
            .overflow_y_scroll()
            .p_6()
            .gap_6()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        v_flex()
                            .gap_1()
                            .child(
                                div()
                                    .text_xl()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child("Mangosteen 工作空间总览"),
                            )
                            .child(div().text_xs().text_color(muted).child(format!(
                                "已连接 {} 台设备 · {} 项待处理 · {} 个任务运行中",
                                self.snapshot.workspace.sources.len(),
                                self.snapshot.badge_count,
                                self.snapshot.workspace.running_count
                            ))),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(
                                Button::new("home-add-device")
                                    .small()
                                    .outline()
                                    .label("+ 连接远程设备")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.open_add_device(window, cx);
                                    })),
                            )
                            .child(
                                Button::new("home-open-settings")
                                    .small()
                                    .ghost()
                                    .label("全局设置")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.controller.open_settings(SettingsSection::General);
                                        this.refresh_snapshot_and_visibility(cx);
                                    })),
                            ),
                    ),
            )
            // OOB Onboarding / Bootstrap Status Card
            .when(show_oob, |col| {
                col.child(
                    v_flex()
                        .p_4()
                        .rounded_xl()
                        .bg(card_bg)
                        .border_1()
                        .border_color(match self.oob_flow.phase {
                            OobPhase::Error => theme.danger,
                            OobPhase::Bootstrapping => theme.info,
                            _ => border,
                        })
                        .gap_2()
                        .child(
                            div()
                                .text_sm()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(match self.oob_flow.phase {
                                    OobPhase::Bootstrapping => "正在启动本机内嵌 Hub 服务…",
                                    OobPhase::Error => "本机服务初始化异常",
                                    OobPhase::Ready => "欢迎使用 Mangosteen 原生桌面端",
                                    OobPhase::Idle => "准备初始化本机工作空间",
                                }),
                        )
                        .child(div().text_xs().text_color(muted).child(
                            self.oob_flow.message.clone().unwrap_or_else(|| {
                                "在左侧选择一个项目开始新任务，或点击下方连接 WSL2 / SSH 远端开发机。"
                                    .to_string()
                            }),
                        ))
                        .child(
                            h_flex()
                                .gap_2()
                                .when(self.oob_flow.phase != OobPhase::Ready, |r| {
                                    r.child(
                                        Button::new("oob-retry-btn")
                                            .xsmall()
                                            .primary()
                                            .label("重新初始化本机服务")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.retry_local_oob(cx);
                                            })),
                                    )
                                })
                                .child(
                                    Button::new("oob-dismiss-btn")
                                        .xsmall()
                                        .ghost()
                                        .label("知道了")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.oob_flow.dismiss_welcome();
                                            cx.notify();
                                        })),
                                ),
                        ),
                )
            })
            // Projects overview grouped by device
            .children(self.snapshot.workspace.sources.iter().map(|source| {
                v_flex()
                    .gap_2()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(format!("{} ({})", source.name, source.projects.len())),
                    )
                    .child(
                        h_flex()
                            .flex_wrap()
                            .gap_3()
                            .children(source.projects.iter().map(|proj| {
                                let pid = source.profile_id.clone();
                                let proj_id = proj.id.clone();
                                v_flex()
                                    .id(SharedString::from(format!(
                                        "home-proj-{}-{}",
                                        source.profile_id, proj.id
                                    )))
                                    .cursor_pointer()
                                    .w(px(260.0))
                                    .p_3()
                                    .rounded_lg()
                                    .bg(card_bg)
                                    .border_1()
                                    .border_color(border)
                                    .gap_1()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.controller
                                            .select_project(Some(pid.clone()), Some(proj_id.clone()));
                                        this.refresh_snapshot_and_visibility(cx);
                                    }))
                                    .child(
                                        div()
                                            .text_sm()
                                            .font_weight(FontWeight::MEDIUM)
                                            .truncate()
                                            .child(if proj.is_general {
                                                "通用对话".to_string()
                                            } else {
                                                proj.name.clone()
                                            }),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(muted)
                                            .truncate()
                                            .child(proj.root.clone()),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(muted)
                                            .child(format_project_counters(proj)),
                                    )
                            })),
                    )
            }))
    }
}

impl Focusable for MangosteenDesktopApp {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for MangosteenDesktopApp {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let bg = theme.background;
        let secondary = theme.secondary;
        let muted_fg = theme.muted_foreground;
        let border = theme.border;
        let backdrop = theme.overlay;

        let sidebar_vm = build_sidebar_model(
            &self.snapshot,
            "",
            self.sidebar_mode,
            &self.collapsed_devices,
            &self.collapsed_projects,
        );
        let route = resolve_center_stage(&self.snapshot);
        let show_right_panel = self.layout.effective_right_panel_visible(&self.snapshot);

        div()
            .relative()
            .size_full()
            .bg(bg)
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .child(
                v_flex()
                    .size_full()
                    .child(self.render_titlebar(&sidebar_vm, cx))
                    .when_some(self.notification_toast.clone(), |col, (title, body)| {
                        col.child(
                            h_flex()
                                .w_full()
                                .px_3()
                                .py_1p5()
                                .bg(secondary)
                                .border_b_1()
                                .border_color(border)
                                .justify_between()
                                .items_center()
                                .gap_2()
                                .child(
                                    h_flex()
                                        .gap_2()
                                        .items_center()
                                        .min_w_0()
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .child(title),
                                        )
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(muted_fg)
                                                .truncate()
                                                .child(body),
                                        ),
                                )
                                .child(
                                    Button::new("dismiss-notif-toast")
                                        .xsmall()
                                        .ghost()
                                        .label("关闭")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.notification_toast = None;
                                            cx.notify();
                                        })),
                                ),
                        )
                    })
                    .child(
                        h_flex()
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .when(self.snapshot.navigation.sidebar_open, |row| {
                                row.child(self.render_sidebar(&sidebar_vm, cx))
                            })
                            // Center Stage
                            .child(
                                div().flex_1().min_w_0().h_full().child(match route {
                                    CenterStageRoute::WorkspaceHome => {
                                        self.render_workspace_home(cx).into_any_element()
                                    }
                                    CenterStageRoute::Settings => {
                                        self.settings_canvas.clone().into_any_element()
                                    }
                                    CenterStageRoute::Automations => {
                                        self.automation_view.clone().into_any_element()
                                    }
                                    CenterStageRoute::TaskWorkspace => v_flex()
                                        .size_full()
                                        .child(
                                            div()
                                                .flex_1()
                                                .min_h_0()
                                                .w_full()
                                                .child(self.chat_stage.clone()),
                                        )
                                        .child(
                                            div()
                                                .w_full()
                                                .border_t_1()
                                                .border_color(border)
                                                .child(self.composer_dock.clone()),
                                        )
                                        .into_any_element(),
                                }),
                            )
                            // Collapsible RightInspectorPanel (strictly gated by effective visibility)
                            .when(show_right_panel, |row| {
                                row.child(
                                    div()
                                        .w(px(440.0))
                                        .h_full()
                                        .border_l_1()
                                        .border_color(border)
                                        .child(self.right_panel.clone()),
                                )
                            }),
                    ),
            )
            // Modal overlay layer (RightInspectorPanel WebView is already hidden via set_panel_visible(false))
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
                                if !matches!(this.layout.active_modal, ShellModalKind::AddDevice) {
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
    }
}
