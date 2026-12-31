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
use std::time::Duration;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::resizable::{h_resizable, resizable_panel};
use gpui_kit::component::{ActiveTheme as _, Sizable as _, TitleBar, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_client::events::ClientEvent;
use mgs_client::registry::MobileExportStatus;

use crate::state::{
    ActiveView, DesktopAppController, DesktopUiSnapshot, SettingsSection, TaskFilter,
};
use crate::theme::ui_kit::{
    IconSize, brand_mark, current_tokens, dark_specular_shadows, floating_shadows,
    format_display_path, format_relative_time_zh, icon, native_icon_button, native_list_row,
    navigator_canvas_bg, paper_card_shadows, recessed_segment_item, recessed_segment_track,
    status_dot, status_pill,
};
use crate::theme::{DensityTokens, MangosteenThemeTokens, apply_mangosteen_theme};
use crate::views::chat::ChatStageView;
use crate::views::composer::ComposerDockView;
use crate::views::diff_delivery::RightInspectorPanel;
use crate::views::settings::{AutomationView, SettingsCanvas, SettingsShellRequest};

use super::dialogs::{
    AddDeviceDialog, AddDeviceEvent, EditDeviceDialog, EditDeviceEvent, GlobalSearchDialog,
    GlobalSearchEvent, MobileExportDialog, MobileExportEvent,
};
use super::viewmodel::{
    CenterStageRoute, GlobalQuickAction, OobFlowState, OobPhase, ShellLayoutCoordinator,
    ShellModalKind, SidebarMode, SidebarViewModel, StatusTone, build_sidebar_model,
    format_project_counters, resolve_center_stage,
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

    // Smooth 220ms sidebar expand/collapse transition state
    sidebar_anim_seq: u64,
    sidebar_animating: bool,
    sidebar_anim_from: f32,
    sidebar_anim_to: f32,
    _sidebar_anim_timer: Option<Task<()>>,

    // Smooth 220ms right inspector panel expand/collapse transition state
    right_panel_anim_seq: u64,
    right_panel_animating: bool,
    right_panel_anim_from: f32,
    right_panel_anim_to: f32,
    last_right_panel_visible: bool,
    _right_panel_anim_timer: Option<Task<()>>,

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
        // Match Tauri React: launch directly into the New Task composer canvas on the
        // default project (or 通用对话) instead of showing the legacy WorkspaceHome page.
        let initial_snap = controller.ui_snapshot();
        if initial_snap.navigation.active_view == ActiveView::WorkspaceHome
            && initial_snap.navigation.selected_task_id.is_none()
        {
            controller.open_new_task();
        }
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
                        } else if !this.snapshot.navigation.search_dialog_open
                            && this.layout.active_modal == ShellModalKind::GlobalSearch
                        {
                            this.layout.close_modal();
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

        let layout = ShellLayoutCoordinator::new();
        let initial_right_visible = layout.effective_right_panel_visible(&snapshot);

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
            layout,
            on_rebind_hotkey,
            notification_toast: None,
            sidebar_anim_seq: 0,
            sidebar_animating: false,
            sidebar_anim_from: 1.0,
            sidebar_anim_to: 1.0,
            _sidebar_anim_timer: None,
            right_panel_anim_seq: 0,
            right_panel_animating: false,
            right_panel_anim_from: if initial_right_visible { 1.0 } else { 0.0 },
            right_panel_anim_to: if initial_right_visible { 1.0 } else { 0.0 },
            last_right_panel_visible: initial_right_visible,
            _right_panel_anim_timer: None,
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
        let target_visible = self.layout.effective_right_panel_visible(&self.snapshot);
        if target_visible != self.last_right_panel_visible {
            self.last_right_panel_visible = target_visible;
            let duration_ms = current_tokens(cx).motion.panel_reveal_ms;
            if duration_ms > 0 {
                self.right_panel_anim_seq = self.right_panel_anim_seq.wrapping_add(1);
                let seq = self.right_panel_anim_seq;
                self.right_panel_anim_from = if target_visible { 0.0 } else { 1.0 };
                self.right_panel_anim_to = if target_visible { 1.0 } else { 0.0 };
                self.right_panel_animating = true;
                // Keep native WebView hidden during slide transition so it never lags behind GPU layers.
                self.right_panel
                    .update(cx, |panel, cx| panel.set_panel_visible(false, cx));
                self._right_panel_anim_timer = Some(cx.spawn(async move |this, cx| {
                    smol::Timer::after(Duration::from_millis(duration_ms + 24)).await;
                    let _ = this.update(cx, |this, cx| {
                        if this.right_panel_anim_seq == seq {
                            this.right_panel_animating = false;
                            let final_vis =
                                this.layout.effective_right_panel_visible(&this.snapshot);
                            this.right_panel.update(cx, |panel, cx| {
                                panel.set_panel_visible(final_vis, cx);
                            });
                            cx.notify();
                        }
                    });
                }));
                let _ = self
                    .layout
                    .next_right_panel_visibility_transition(&self.snapshot);
                return;
            } else {
                self.right_panel_animating = false;
                self._right_panel_anim_timer = None;
            }
        }
        if !self.right_panel_animating
            && let Some(visible) = self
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
                self.controller.open_new_task();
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
            GlobalQuickAction::OpenShortcuts => {
                self.layout.open_modal(ShellModalKind::ShortcutCheatSheet);
                self.sync_right_panel_visibility(cx);
                cx.notify();
            }
            GlobalQuickAction::ToggleTheme => self.toggle_theme(cx),
            GlobalQuickAction::ToggleSidebar => {
                let open = !self.snapshot.navigation.sidebar_open;
                self.set_sidebar_open_animated(open, cx);
            }
        }
    }

    fn set_sidebar_open_animated(&mut self, next_open: bool, cx: &mut Context<Self>) {
        if self.snapshot.navigation.sidebar_open == next_open {
            return;
        }
        let tokens = current_tokens(cx);
        let duration_ms = tokens.motion.panel_reveal_ms;
        self.controller.set_sidebar_open(next_open);
        if duration_ms == 0 {
            self.sidebar_animating = false;
            self._sidebar_anim_timer = None;
            self.refresh_snapshot_and_visibility(cx);
            return;
        }

        self.sidebar_anim_seq = self.sidebar_anim_seq.wrapping_add(1);
        let seq = self.sidebar_anim_seq;
        self.sidebar_anim_from = if next_open { 0.0 } else { 1.0 };
        self.sidebar_anim_to = if next_open { 1.0 } else { 0.0 };
        self.sidebar_animating = true;

        self._sidebar_anim_timer = Some(cx.spawn(async move |this, cx| {
            smol::Timer::after(Duration::from_millis(duration_ms + 24)).await;
            let _ = this.update(cx, |this, cx| {
                if this.sidebar_anim_seq == seq {
                    this.sidebar_animating = false;
                    cx.notify();
                }
            });
        }));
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
                    self.set_sidebar_open_animated(next, cx);
                }
                "." => {
                    let next = !self.snapshot.navigation.right_panel_open;
                    self.controller.set_right_panel_open(next);
                    self.refresh_snapshot_and_visibility(cx);
                }
                "/" => {
                    if self.layout.active_modal == ShellModalKind::ShortcutCheatSheet {
                        self.close_modal(cx);
                    } else {
                        self.layout.open_modal(ShellModalKind::ShortcutCheatSheet);
                        self.sync_right_panel_visibility(cx);
                        cx.notify();
                    }
                }
                "," => {
                    self.controller.open_settings(SettingsSection::General);
                    self.refresh_snapshot_and_visibility(cx);
                }
                "n" => {
                    self.controller.open_new_task();
                    self.refresh_snapshot_and_visibility(cx);
                }
                _ => {}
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
        let quickbar_hotkey = crate::platform::tray::format_shortcut_for_os(
            &self.controller.tray_menu_model().quick_bar_shortcut,
            is_macos,
        );

        let shortcuts: Vec<(&str, String)> = vec![
            ("全局搜索与快捷命令", format!("{mod_key}K")),
            ("切换侧边栏", format!("{mod_key}B")),
            ("切换右侧检查/变更面板", format!("{mod_key}.")),
            ("全局呼出 QuickBar", quickbar_hotkey),
            ("发送当前指令", format!("{mod_key}↵")),
            ("换行（输入框内）", "Shift+↵".to_string()),
            ("触发斜杠命令 / 技能", "/".to_string()),
            ("引用工作区文件", "@".to_string()),
            ("终端内搜索", format!("{mod_key}F")),
            ("审批卡快捷选项", "1 – 9".to_string()),
            ("打开 / 关闭快捷键速查", format!("{mod_key}/")),
            ("关闭当前弹窗", "Esc".to_string()),
        ];

        v_flex()
            .w(px(480.0))
            .max_w(px(540.0))
            .p_5()
            .gap_4()
            .rounded_xl()
            .bg(p.surface_raised.to_hsla())
            .border_1()
            .border_color(p.border.to_hsla())
            .shadow(floating_shadows(tokens.mode.is_dark()))
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        v_flex()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_base()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.text_primary.to_hsla())
                                    .child("键盘快捷键速查"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(p.text_tertiary.to_hsla())
                                    .child("随时按 Esc 关闭"),
                            ),
                    )
                    .child(
                        div()
                            .id("shortcut-sheet-close")
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(26.0))
                            .rounded_md()
                            .hover(move |s| s.bg(p.accent.to_hsla()))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.close_modal(cx);
                            }))
                            .child(icon(LucideIcon::X, IconSize::Sm, p.text_tertiary.to_hsla())),
                    ),
            )
            .child(
                v_flex()
                    .gap_1p5()
                    .children(shortcuts.into_iter().map(|(label, key)| {
                        h_flex()
                            .w_full()
                            .justify_between()
                            .items_center()
                            .px_2p5()
                            .py_1p5()
                            .rounded_md()
                            .bg(p.surface_sunken.to_hsla())
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(p.text_primary.to_hsla())
                                    .child(label),
                            )
                            .child(
                                div()
                                    .px_2()
                                    .py_0p5()
                                    .rounded_md()
                                    .bg(p.surface_raised.to_hsla())
                                    .border_1()
                                    .border_color(p.border.to_hsla())
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(p.brand_text.to_hsla())
                                    .child(key),
                            )
                    })),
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
        sidebar_vm: &SidebarViewModel,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = tokens.palette;
        let sidebar_open = self.snapshot.navigation.sidebar_open;
        let (conn_dot, _) = self.tone_dot_and_halo(sidebar_vm.connection_pill.tone, tokens);
        let conn_degraded = matches!(
            sidebar_vm.connection_pill.tone,
            StatusTone::Warning | StatusTone::Danger
        );
        let text_secondary = p.text_secondary.to_hsla();
        let surface_nav = navigator_canvas_bg(tokens);

        let is_macos = cfg!(target_os = "macos");
        let show_collapsed_controls = is_macos || !sidebar_open;
        let left_controls = h_flex()
            .gap_1()
            .items_center()
            .child(
                native_icon_button("tb-sidebar-toggle", 28.0, false, tokens)
                    .on_click(cx.listener(|this, _, _, cx| {
                        let next = !this.snapshot.navigation.sidebar_open;
                        this.set_sidebar_open_animated(next, cx);
                    }))
                    .child(icon(
                        if show_collapsed_controls {
                            LucideIcon::PanelLeft
                        } else {
                            LucideIcon::PanelLeftClose
                        },
                        IconSize::Md,
                        text_secondary,
                    )),
            )
            .when(show_collapsed_controls, |row| {
                row.child(
                    native_icon_button("tb-quick-new-task", 28.0, false, tokens)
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
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.open_global_search(window, cx);
                        }))
                        .child(icon(LucideIcon::Search, IconSize::Sm, text_secondary)),
                )
            })
            .when(conn_degraded, |row| {
                let (pill_bg, pill_fg) = if sidebar_vm.connection_pill.tone == StatusTone::Danger {
                    (p.danger.soft.to_hsla(), p.danger.text.to_hsla())
                } else {
                    (p.warning.soft.to_hsla(), p.warning.text.to_hsla())
                };
                row.child(
                    div()
                        .id("tb-connection-pill")
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.controller.open_settings(SettingsSection::Connections);
                            this.refresh_snapshot_and_visibility(cx);
                        }))
                        .child(status_pill(
                            sidebar_vm.connection_pill.label.clone(),
                            pill_bg,
                            pill_fg,
                            Some(conn_dot),
                        )),
                )
            });

        if cfg!(target_os = "macos") {
            // Exact 40px macOS bar matching traffic-light container (12 + 16 + 12 = 40px),
            // zero logo, pixel-aligned with traffic lights.
            h_flex()
                .h(px(40.0))
                .w_full()
                .pl(px(80.0))
                .pr_3()
                .bg(surface_nav)
                .items_center()
                .window_control_area(WindowControlArea::Drag)
                .child(left_controls)
                .child(div().flex_1().h_full())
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

    fn render_sidebar(
        &self,
        vm: &SidebarViewModel,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let p = tokens.palette;
        let is_dark = tokens.mode.is_dark();
        let sidebar_bg = navigator_canvas_bg(tokens);
        let text_primary = p.text_primary.to_hsla();
        let text_secondary = p.text_secondary.to_hsla();
        let text_tertiary = p.text_tertiary.to_hsla();
        let brand_soft = p.brand_soft.to_hsla();
        let brand_text = p.brand_text.to_hsla();
        let accent = p.accent.to_hsla();
        let active_tint = p.active_tint(is_dark).to_hsla();
        let row_h = DensityTokens::MANGOSTEEN.task_row_height;
        let active_view = self.snapshot.navigation.active_view;
        let is_new_task_canvas = active_view == ActiveView::TaskWorkspace
            && self.snapshot.navigation.selected_task_id.is_none();
        let is_closed_filter = vm.task_filter == TaskFilter::Closed;
        let (conn_dot, _) = self.tone_dot_and_halo(vm.connection_pill.tone, tokens);
        let conn_degraded = matches!(
            vm.connection_pill.tone,
            StatusTone::Warning | StatusTone::Danger
        );
        let show_macos_unified_top = cfg!(target_os = "macos");

        v_flex()
            .size_full()
            .min_w(px(tokens.layout.sidebar_min_width))
            .bg(sidebar_bg)
            // Apple HIG Unified Split Sidebar Top: exact 40px height matching macOS traffic-light
            // container (12 + 16 + 12 = 40px), zero logo, dead-center aligned utility icons.
            .when(show_macos_unified_top, |col| {
                col.child(
                    h_flex()
                        .h(px(40.0))
                        .w_full()
                        .pl(px(80.0))
                        .pr_2p5()
                        .items_center()
                        .justify_between()
                        .window_control_area(WindowControlArea::Drag)
                        .child(div().flex_1().h_full())
                        .child(
                            h_flex()
                                .gap_0p5()
                                .items_center()
                                .child(
                                    native_icon_button("sb-top-search", 28.0, false, tokens)
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.open_global_search(window, cx);
                                        }))
                                        .child(icon(
                                            LucideIcon::Search,
                                            IconSize::Sm,
                                            text_secondary,
                                        )),
                                )
                                .child(
                                    native_icon_button("sb-top-new-task", 28.0, false, tokens)
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.controller.open_new_task();
                                            this.refresh_snapshot_and_visibility(cx);
                                        }))
                                        .child(icon(
                                            LucideIcon::SquarePen,
                                            IconSize::Sm,
                                            text_secondary,
                                        )),
                                )
                                .child(
                                    native_icon_button("sb-top-collapse", 28.0, false, tokens)
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.set_sidebar_open_animated(false, cx);
                                        }))
                                        .child(icon(
                                            LucideIcon::PanelLeftClose,
                                            IconSize::Md,
                                            text_secondary,
                                        )),
                                ),
                        ),
                )
            })
            // Primary navigation stack (aligned 1:1 with Tauri React DesktopSidebar: 新建任务 + 自动化)
            .child(
                v_flex()
                    .px_2p5()
                    .pt_1()
                    .pb_3()
                    .gap_1()
                    .child(
                        native_list_row("sb-new-task", row_h, is_new_task_canvas, tokens)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.controller.open_new_task();
                                this.refresh_snapshot_and_visibility(cx);
                            }))
                            .child(icon(
                                LucideIcon::SquarePen,
                                IconSize::Sm,
                                if is_new_task_canvas {
                                    brand_text
                                } else {
                                    text_secondary
                                },
                            ))
                            .child(
                                div()
                                    .flex_1()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(text_primary)
                                    .child("新建任务"),
                            ),
                    )
                    .child(
                        native_list_row(
                            "sb-nav-automations",
                            row_h,
                            active_view == ActiveView::Automations,
                            tokens,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.controller.open_automations();
                            this.refresh_snapshot_and_visibility(cx);
                        }))
                        .child(icon(
                            LucideIcon::Clock,
                            IconSize::Sm,
                            if active_view == ActiveView::Automations {
                                brand_text
                            } else {
                                text_secondary
                            },
                        ))
                        .child(
                            div()
                                .flex_1()
                                .text_sm()
                                .font_weight(if active_view == ActiveView::Automations {
                                    FontWeight::MEDIUM
                                } else {
                                    FontWeight::NORMAL
                                })
                                .text_color(text_primary)
                                .child("自动化"),
                        )
                        .when(self.snapshot.badge_count > 0, |row| {
                            row.child(
                                div()
                                    .px_1p5()
                                    .py(px(1.0))
                                    .rounded_full()
                                    .bg(p.warning.soft.to_hsla())
                                    .text_size(px(11.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.warning.text.to_hsla())
                                    .child(format!("{}", self.snapshot.badge_count)),
                            )
                        }),
                    )
                    .when(is_closed_filter, |col| {
                        col.child(
                            h_flex()
                                .mt_1()
                                .px_2p5()
                                .py_1()
                                .rounded_lg()
                                .bg(brand_soft)
                                .justify_between()
                                .items_center()
                                .child(
                                    h_flex()
                                        .gap_1p5()
                                        .items_center()
                                        .child(icon(LucideIcon::Archive, IconSize::Xs, brand_text))
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(brand_text)
                                                .child("已关闭任务"),
                                        ),
                                )
                                .child(
                                    div()
                                        .id("sb-filter-return-open")
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(brand_text)
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.controller.set_task_filter(TaskFilter::Open);
                                            this.refresh_snapshot_and_visibility(cx);
                                        }))
                                        .child("返回活跃"),
                                ),
                        )
                    }),
            )
            // macOS Recessed Segmented Mode Bar (Projects / Timeline) + Add Device
            .child(
                h_flex()
                    .px_3()
                    .pt_2()
                    .pb_2()
                    .gap_2()
                    .justify_between()
                    .items_center()
                    .child(
                        recessed_segment_track(tokens)
                            .flex_1()
                            .child(
                                recessed_segment_item(
                                    "sb-mode-projects",
                                    "项目",
                                    self.sidebar_mode == SidebarMode::Projects,
                                    tokens,
                                )
                                .flex_1()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.sidebar_mode = SidebarMode::Projects;
                                    cx.notify();
                                })),
                            )
                            .child(
                                recessed_segment_item(
                                    "sb-mode-timeline",
                                    "时间线",
                                    self.sidebar_mode == SidebarMode::Timeline,
                                    tokens,
                                )
                                .flex_1()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.sidebar_mode = SidebarMode::Timeline;
                                    cx.notify();
                                })),
                            ),
                    )
                    .child(
                        native_icon_button("sb-add-device", 24.0, false, tokens)
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.open_add_device(window, cx);
                            }))
                            .child(icon(LucideIcon::Plus, IconSize::Sm, text_secondary)),
                    ),
            )
            // Scrollable Device -> Project -> Tasks tree OR Timeline list (One Content Edge, Zero vertical tree lines)
            .child(
                v_flex()
                    .id("desktop-sidebar-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .px_2()
                    .pb_3()
                    .gap_1()
                    .child(match self.sidebar_mode {
                        SidebarMode::Timeline => v_flex()
                            .gap_0p5()
                            .children(vm.timeline_tasks.iter().map(|row| {
                                let pid = row.profile_id.clone();
                                let proj = row.project_id.clone();
                                let tid = row.task_id.clone();
                                let (dot_color, halo_color) =
                                    self.tone_dot_and_halo(row.tone, tokens);
                                let rel_time = format_relative_time_zh(row.updated_at);
                                let is_urgent =
                                    row.needs_attention || row.waiting_elicitation_count > 0;
                                native_list_row(
                                    SharedString::from(format!(
                                        "sb-tl-{}-{}",
                                        row.profile_id, row.task_id
                                    )),
                                    row_h,
                                    row.selected,
                                    tokens,
                                )
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.controller.select_task(
                                        Some(pid.clone()),
                                        Some(proj.clone()),
                                        Some(tid.clone()),
                                    );
                                    this.refresh_snapshot_and_visibility(cx);
                                }))
                                .child(status_dot(dot_color, halo_color))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .text_sm()
                                        .font_weight(if is_urgent {
                                            FontWeight::SEMIBOLD
                                        } else if row.selected {
                                            FontWeight::MEDIUM
                                        } else {
                                            FontWeight::NORMAL
                                        })
                                        .text_color(if row.selected || is_urgent {
                                            text_primary
                                        } else {
                                            text_secondary
                                        })
                                        .truncate()
                                        .child(row.title.clone()),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.0))
                                        .text_color(text_tertiary)
                                        .flex_shrink_0()
                                        .child(if rel_time.is_empty() {
                                            row.project_name.clone()
                                        } else {
                                            rel_time
                                        }),
                                )
                            }))
                            .into_any_element(),
                        SidebarMode::Projects => v_flex()
                            .gap_3()
                            .children(vm.devices.iter().map(|dev| {
                                let dev_pid = dev.profile_id.clone();
                                let (dev_dot, _) =
                                    self.tone_dot_and_halo(dev.status_tone, tokens);
                                let is_local = dev.profile_id == self.controller.local_profile_id();
                                let multi_device = vm.devices.len() > 1;
                                v_flex()
                                    .gap_1()
                                    .when(multi_device || dev.attention_count > 0, |col| {
                                        col.child(
                                            h_flex()
                                                .id(SharedString::from(format!(
                                                    "sb-dev-{}",
                                                    dev.profile_id
                                                )))
                                                .h(px(24.0))
                                                .px_2p5()
                                                .rounded(px(6.0))
                                                .justify_between()
                                                .items_center()
                                                .hover(move |s| s.bg(accent))
                                                .active(move |s| s.bg(active_tint))
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    if !this.collapsed_devices.remove(&dev_pid) {
                                                        this.collapsed_devices
                                                            .insert(dev_pid.clone());
                                                    }
                                                    cx.notify();
                                                }))
                                                .child(
                                                    h_flex()
                                                        .gap_1p5()
                                                        .items_center()
                                                        .min_w_0()
                                                        .child(icon(
                                                            if dev.collapsed {
                                                                LucideIcon::ChevronRight
                                                            } else {
                                                                LucideIcon::ChevronDown
                                                            },
                                                            IconSize::Xs,
                                                            text_tertiary,
                                                        ))
                                                        .child(icon(
                                                            if is_local {
                                                                LucideIcon::Laptop
                                                            } else {
                                                                LucideIcon::Server
                                                            },
                                                            IconSize::Xs,
                                                            text_tertiary,
                                                        ))
                                                        .child(
                                                            div()
                                                                .text_size(px(11.0))
                                                                .font_weight(FontWeight::SEMIBOLD)
                                                                .text_color(text_tertiary)
                                                                .truncate()
                                                                .child(dev.name.clone()),
                                                        )
                                                        .child(
                                                            div()
                                                                .size(px(5.5))
                                                                .rounded_full()
                                                                .flex_shrink_0()
                                                                .bg(dev_dot),
                                                        ),
                                                )
                                                .when(dev.attention_count > 0, |hdr| {
                                                    hdr.child(status_pill(
                                                        format!("{}", dev.attention_count),
                                                        p.danger.soft.to_hsla(),
                                                        p.danger.text.to_hsla(),
                                                        None,
                                                    ))
                                                }),
                                        )
                                    })
                                    .when(!dev.collapsed, |col| {
                                        col.children(dev.projects.iter().map(|proj| {
                                            let p_key =
                                                (proj.profile_id.clone(), proj.project_id.clone());
                                            let p_new_prof = proj.profile_id.clone();
                                            let p_new_id = proj.project_id.clone();
                                            let is_gen = proj.project_id
                                                == mgs_protocol::project::GENERAL_WORKSPACE_ID;
                                            v_flex()
                                                .gap_0p5()
                                                .child(
                                                    h_flex()
                                                        .id(SharedString::from(format!(
                                                            "sb-proj-{}-{}",
                                                            proj.profile_id, proj.project_id
                                                        )))
                                                        .h(px(26.0))
                                                        .px_2p5()
                                                        .rounded(px(7.0))
                                                        .justify_between()
                                                        .items_center()
                                                        .bg(if proj.selected {
                                                            accent
                                                        } else {
                                                            gpui_kit::transparent_black()
                                                        })
                                                        .hover(move |s| s.bg(accent))
                                                        .active(move |s| s.bg(active_tint))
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
                                                            h_flex()
                                                                .gap_1p5()
                                                                .items_center()
                                                                .min_w_0()
                                                                .flex_1()
                                                                .child(icon(
                                                                    if proj.collapsed {
                                                                        LucideIcon::ChevronRight
                                                                    } else {
                                                                        LucideIcon::ChevronDown
                                                                    },
                                                                    IconSize::Xs,
                                                                    text_tertiary,
                                                                ))
                                                                .child(icon(
                                                                    if is_gen {
                                                                        LucideIcon::MessageSquare
                                                                    } else {
                                                                        LucideIcon::FolderGit2
                                                                    },
                                                                    IconSize::Xs,
                                                                    if is_gen {
                                                                        brand_text
                                                                    } else {
                                                                        text_tertiary
                                                                    },
                                                                ))
                                                                .child(
                                                                    div()
                                                                        .text_size(px(11.5))
                                                                        .font_weight(
                                                                            FontWeight::SEMIBOLD,
                                                                        )
                                                                        .text_color(text_tertiary)
                                                                        .truncate()
                                                                        .child(if is_gen {
                                                                            "通用对话".to_string()
                                                                        } else {
                                                                            proj.name.clone()
                                                                        }),
                                                                ),
                                                        )
                                                        .child(
                                                            native_icon_button(
                                                                SharedString::from(format!(
                                                                    "sb-proj-new-{}-{}",
                                                                    proj.profile_id,
                                                                    proj.project_id
                                                                )),
                                                                20.0,
                                                                false,
                                                                tokens,
                                                            )
                                                            .on_click(cx.listener(
                                                                move |this, _, _, cx| {
                                                                    cx.stop_propagation();
                                                                    this.controller.select_task(
                                                                        Some(p_new_prof.clone()),
                                                                        Some(p_new_id.clone()),
                                                                        None,
                                                                    );
                                                                    this.refresh_snapshot_and_visibility(cx);
                                                                },
                                                            ))
                                                            .child(icon(
                                                                LucideIcon::Plus,
                                                                IconSize::Xs,
                                                                text_tertiary,
                                                            )),
                                                        ),
                                                )
                                                .when(!proj.collapsed, |pcol| {
                                                    pcol.child(
                                                        v_flex().gap_0p5().children(
                                                            proj.tasks.iter().map(|row| {
                                                                let pid = row.profile_id.clone();
                                                                let proj_id =
                                                                    row.project_id.clone();
                                                                let tid = row.task_id.clone();
                                                                let (dot_color, halo_color) = self
                                                                    .tone_dot_and_halo(
                                                                        row.tone, tokens,
                                                                    );
                                                                let rel_time =
                                                                    format_relative_time_zh(
                                                                        row.updated_at,
                                                                    );
                                                                let is_urgent = row.needs_attention
                                                                    || row.waiting_elicitation_count
                                                                        > 0;
                                                                native_list_row(
                                                                    SharedString::from(format!(
                                                                        "sb-task-{}-{}",
                                                                        row.profile_id, row.task_id
                                                                    )),
                                                                    row_h,
                                                                    row.selected,
                                                                    tokens,
                                                                )
                                                                .on_click(cx.listener(
                                                                    move |this, _, _, cx| {
                                                                        this.controller
                                                                            .select_task(
                                                                                Some(pid.clone()),
                                                                                Some(
                                                                                    proj_id.clone(),
                                                                                ),
                                                                                Some(tid.clone()),
                                                                            );
                                                                        this.refresh_snapshot_and_visibility(cx);
                                                                    },
                                                                ))
                                                                .child(status_dot(
                                                                    dot_color, halo_color,
                                                                ))
                                                                .child(
                                                                    div()
                                                                        .flex_1()
                                                                        .min_w_0()
                                                                        .text_sm()
                                                                        .font_weight(if is_urgent {
                                                                            FontWeight::SEMIBOLD
                                                                        } else if row.selected {
                                                                            FontWeight::MEDIUM
                                                                        } else {
                                                                            FontWeight::NORMAL
                                                                        })
                                                                        .text_color(
                                                                            if row.selected
                                                                                || is_urgent
                                                                            {
                                                                                text_primary
                                                                            } else {
                                                                                text_secondary
                                                                            },
                                                                        )
                                                                        .truncate()
                                                                        .child(row.title.clone()),
                                                                )
                                                                .when(!rel_time.is_empty(), |r| {
                                                                    r.child(
                                                                        div()
                                                                            .text_size(px(11.0))
                                                                            .text_color(
                                                                                text_tertiary,
                                                                            )
                                                                            .flex_shrink_0()
                                                                            .child(rel_time),
                                                                    )
                                                                })
                                                            }),
                                                        ),
                                                    )
                                                })
                                        }))
                                    })
                            }))
                            .into_any_element(),
                    }),
            )
            // Quiet Native Sidebar Footer (proximity-grouped, zero horizontal divider)
            .child(
                h_flex()
                    .h(px(40.0))
                    .px_2p5()
                    .justify_between()
                    .items_center()
                    .child(
                        h_flex()
                            .gap_0p5()
                            .items_center()
                            .child(
                                native_icon_button(
                                    "sb-nav-settings",
                                    28.0,
                                    active_view == ActiveView::Settings,
                                    tokens,
                                )
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.controller.open_settings(SettingsSection::General);
                                    this.refresh_snapshot_and_visibility(cx);
                                }))
                                .child(icon(
                                    LucideIcon::Settings,
                                    IconSize::Sm,
                                    if active_view == ActiveView::Settings {
                                        brand_text
                                    } else {
                                        text_secondary
                                    },
                                )),
                            )
                            .child(
                                native_icon_button(
                                    "sb-filter-toggle",
                                    28.0,
                                    is_closed_filter,
                                    tokens,
                                )
                                .on_click(cx.listener(|this, _, _, cx| {
                                    let next = match this.snapshot.navigation.task_filter {
                                        TaskFilter::Open => TaskFilter::Closed,
                                        TaskFilter::Closed => TaskFilter::Open,
                                    };
                                    this.controller.set_task_filter(next);
                                    this.refresh_snapshot_and_visibility(cx);
                                }))
                                .child(icon(
                                    LucideIcon::Archive,
                                    IconSize::Sm,
                                    if is_closed_filter {
                                        brand_text
                                    } else {
                                        text_secondary
                                    },
                                )),
                            )
                            .child(
                                native_icon_button("sb-theme-toggle", 28.0, false, tokens)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.toggle_theme(cx);
                                    }))
                                    .child(icon(
                                        if is_dark {
                                            LucideIcon::Sun
                                        } else {
                                            LucideIcon::Moon
                                        },
                                        IconSize::Sm,
                                        text_secondary,
                                    )),
                            ),
                    )
                    .child(
                        h_flex()
                            .id("sb-footer-connections")
                            .h(px(26.0))
                            .px_2()
                            .gap_1p5()
                            .rounded(px(7.0))
                            .items_center()
                            .bg(if conn_degraded {
                                p.warning.soft.to_hsla()
                            } else {
                                gpui_kit::transparent_black()
                            })
                            .hover(move |s| s.bg(accent))
                            .active(move |s| s.bg(active_tint))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.controller.open_settings(SettingsSection::Connections);
                                this.refresh_snapshot_and_visibility(cx);
                            }))
                            .child(div().size(px(6.0)).rounded_full().bg(conn_dot))
                            .child(
                                div()
                                    .text_size(px(11.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(if conn_degraded {
                                        p.warning.text.to_hsla()
                                    } else {
                                        text_tertiary
                                    })
                                    .child(if conn_degraded {
                                        vm.connection_pill.label.clone()
                                    } else {
                                        "本机 Hub".to_string()
                                    }),
                            ),
                    ),
            )
    }

    fn render_workspace_home(
        &self,
        tokens: &MangosteenThemeTokens,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let p = tokens.palette;
        let is_dark = tokens.mode.is_dark();
        let border = p.border.to_hsla();
        let border_strong = p.border_strong.to_hsla();
        let text_primary = p.text_primary.to_hsla();
        let text_secondary = p.text_secondary.to_hsla();
        let text_tertiary = p.text_tertiary.to_hsla();
        let card_bg = if is_dark {
            p.surface_raised.to_hsla()
        } else {
            p.surface_paper.to_hsla()
        };
        let card_hover = if is_dark {
            p.surface_floating.to_hsla()
        } else {
            p.surface_sunken.to_hsla()
        };
        let icon_tile_bg = p.surface_sunken.to_hsla();
        let show_oob = self.oob_flow.should_show_onboarding(&self.snapshot);

        v_flex()
            .id("workspace-home-scroll")
            .size_full()
            .overflow_y_scroll()
            .child(
                v_flex()
                    .w_full()
                    .max_w(px(980.0))
                    .mx_auto()
                    .px_10()
                    .py_10()
                    .gap_8()
                    // Editorial Hero Header
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .gap_4()
                            .child(
                                h_flex()
                                    .gap_4()
                                    .items_center()
                                    .child(brand_mark(38.0, is_dark))
                                    .child(
                                        v_flex()
                                            .gap_1()
                                            .child(
                                                div()
                                                    .text_size(px(22.0))
                                                    .line_height(px(28.0))
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(text_primary)
                                                    .child("工作空间"),
                                            )
                                            .child(
                                                h_flex()
                                                    .gap_2()
                                                    .items_center()
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .text_color(text_secondary)
                                                            .child(format!(
                                                                "{} 台设备",
                                                                self.snapshot
                                                                    .workspace
                                                                    .sources
                                                                    .len()
                                                            )),
                                                    )
                                                    .when(
                                                        self.snapshot.workspace.running_count > 0,
                                                        |r| {
                                                            r.child(status_pill(
                                                                format!(
                                                                    "{} 运行中",
                                                                    self.snapshot
                                                                        .workspace
                                                                        .running_count
                                                                ),
                                                                p.info.soft.to_hsla(),
                                                                p.info.text.to_hsla(),
                                                                Some(p.info.raw.to_hsla()),
                                                            ))
                                                        },
                                                    )
                                                    .when(self.snapshot.badge_count > 0, |r| {
                                                        r.child(status_pill(
                                                            format!(
                                                                "{} 待处理",
                                                                self.snapshot.badge_count
                                                            ),
                                                            p.warning.soft.to_hsla(),
                                                            p.warning.text.to_hsla(),
                                                            Some(p.warning.raw.to_hsla()),
                                                        ))
                                                    }),
                                            ),
                                    ),
                            )
                            .child(
                                h_flex()
                                    .gap_2()
                                    .child(
                                        Button::new("home-add-device")
                                            .small()
                                            .outline()
                                            .label("连接设备")
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.open_add_device(window, cx);
                                            })),
                                    )
                                    .child(
                                        Button::new("home-open-settings")
                                            .small()
                                            .ghost()
                                            .label("设置")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.controller
                                                    .open_settings(SettingsSection::General);
                                                this.refresh_snapshot_and_visibility(cx);
                                            })),
                                    ),
                            ),
                    )
                    // Calm OOB Onboarding / Bootstrap Status Card
                    .when(show_oob, |col| {
                        let accent_bar = match self.oob_flow.phase {
                            OobPhase::Error => p.danger.raw.to_hsla(),
                            OobPhase::Bootstrapping => p.info.raw.to_hsla(),
                            _ => p.brand.to_hsla(),
                        };
                        col.child(
                            h_flex()
                                .rounded_xl()
                                .bg(card_bg)
                                .border_1()
                                .border_color(border)
                                .overflow_hidden()
                                .child(div().w(px(3.0)).h_full().bg(accent_bar))
                                .child(
                                    v_flex()
                                        .flex_1()
                                        .p_5()
                                        .gap_2p5()
                                        .child(
                                            div()
                                                .text_sm()
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(text_primary)
                                                .child(match self.oob_flow.phase {
                                                    OobPhase::Bootstrapping => {
                                                        "正在启动本机内嵌 Hub 服务…"
                                                    }
                                                    OobPhase::Error => "本机服务初始化异常",
                                                    OobPhase::Ready => {
                                                        "欢迎使用 Mangosteen 原生桌面端"
                                                    }
                                                    OobPhase::Idle => "准备初始化本机工作空间",
                                                }),
                                        )
                                        .child(
                                            div().text_xs().text_color(text_secondary).child(
                                                self.oob_flow.message.clone().unwrap_or_else(|| {
                                                    "从下方选择一个项目开启异步任务，或连接 WSL2 / SSH 远端开发机。"
                                                        .to_string()
                                                }),
                                            ),
                                        )
                                        .child(
                                            h_flex()
                                                .pt_1()
                                                .gap_2()
                                                .when(self.oob_flow.phase != OobPhase::Ready, |r| {
                                                    r.child(
                                                        Button::new("oob-retry-btn")
                                                            .small()
                                                            .primary()
                                                            .label("重新初始化本机服务")
                                                            .on_click(cx.listener(
                                                                |this, _, _, cx| {
                                                                    this.retry_local_oob(cx);
                                                                },
                                                            )),
                                                    )
                                                })
                                                .child(
                                                    Button::new("oob-dismiss-btn")
                                                        .small()
                                                        .ghost()
                                                        .label("知道了")
                                                        .on_click(cx.listener(|this, _, _, cx| {
                                                            this.oob_flow.dismiss_welcome();
                                                            cx.notify();
                                                        })),
                                                ),
                                        ),
                                ),
                        )
                    })
                    // Airy Device -> Project Card Grid
                    .children(self.snapshot.workspace.sources.iter().map(|source| {
                        let is_local = source.profile_id == self.controller.local_profile_id();
                        v_flex()
                            .gap_3()
                            .child(
                                h_flex()
                                    .gap_2()
                                    .items_center()
                                    .child(icon(
                                        if is_local {
                                            LucideIcon::Laptop
                                        } else {
                                            LucideIcon::Server
                                        },
                                        IconSize::Sm,
                                        text_tertiary,
                                    ))
                                    .child(
                                        div()
                                            .text_xs()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(text_secondary)
                                            .child(source.name.clone()),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(text_tertiary)
                                            .child(format!("{} 个项目", source.projects.len())),
                                    ),
                            )
                            .child(
                                h_flex()
                                    .flex_wrap()
                                    .gap_4()
                                    .children(source.projects.iter().map(|proj| {
                                        let pid = source.profile_id.clone();
                                        let proj_id = proj.id.clone();
                                        let has_activity = proj.open_count > 0
                                            || proj.running_count > 0
                                            || proj.attention_count > 0;
                                        v_flex()
                                            .id(SharedString::from(format!(
                                                "home-proj-{}-{}",
                                                source.profile_id, proj.id
                                            )))
                                            .w(px(296.0))
                                            .p_5()
                                            .rounded(px(14.0))
                                            .bg(card_bg)
                                            .border_1()
                                            .border_color(border)
                                            .shadow(dark_specular_shadows(is_dark))
                                            .hover(move |s| {
                                                s.bg(card_hover).border_color(border_strong)
                                            })
                                            .gap_3p5()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.controller.select_project(
                                                    Some(pid.clone()),
                                                    Some(proj_id.clone()),
                                                );
                                                this.refresh_snapshot_and_visibility(cx);
                                            }))
                                            .child(
                                                h_flex()
                                                    .gap_3()
                                                    .items_center()
                                                    .child(
                                                        div()
                                                            .flex()
                                                            .items_center()
                                                            .justify_center()
                                                            .size(px(36.0))
                                                            .rounded(px(10.0))
                                                            .bg(if proj.is_general {
                                                                p.brand_soft.to_hsla()
                                                            } else {
                                                                icon_tile_bg
                                                            })
                                                            .flex_shrink_0()
                                                            .child(icon(
                                                                if proj.is_general {
                                                                    LucideIcon::MessageSquare
                                                                } else {
                                                                    LucideIcon::FolderGit2
                                                                },
                                                                IconSize::Md,
                                                                if proj.is_general {
                                                                    p.brand_text.to_hsla()
                                                                } else {
                                                                    text_secondary
                                                                },
                                                            )),
                                                    )
                                                    .child(
                                                        v_flex()
                                                            .flex_1()
                                                            .min_w_0()
                                                            .gap_0p5()
                                                            .child(
                                                                div()
                                                                    .text_sm()
                                                                    .font_weight(
                                                                        FontWeight::SEMIBOLD,
                                                                    )
                                                                    .text_color(text_primary)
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
                                                                    .text_color(text_tertiary)
                                                                    .truncate()
                                                                    .child(if proj.is_general {
                                                                        "轻量多轮对话与草稿"
                                                                            .to_string()
                                                                    } else {
                                                                        format_display_path(
                                                                            &proj.root,
                                                                        )
                                                                    }),
                                                            ),
                                                    ),
                                            )
                                            .child(
                                                h_flex()
                                                    .pt_2()
                                                    .border_t_1()
                                                    .border_color(border)
                                                    .justify_between()
                                                    .items_center()
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .text_color(if has_activity {
                                                                text_secondary
                                                            } else {
                                                                text_tertiary
                                                            })
                                                            .child(if has_activity {
                                                                format_project_counters(proj)
                                                            } else {
                                                                "暂无活跃任务".to_string()
                                                            }),
                                                    )
                                                    .child(icon(
                                                        LucideIcon::ChevronRight,
                                                        IconSize::Xs,
                                                        text_tertiary,
                                                    )),
                                            )
                                    })),
                            )
                    })),
            )
    }
}

impl Focusable for MangosteenDesktopApp {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for MangosteenDesktopApp {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let is_dark = tokens.mode.is_dark();
        let canvas_bg = navigator_canvas_bg(&tokens);
        let paper_bg = p.surface_paper.to_hsla();
        let border = p.border.to_hsla();
        let backdrop = p.backdrop.to_hsla();
        let sidebar_open = self.snapshot.navigation.sidebar_open;
        let show_top_titlebar =
            !cfg!(target_os = "macos") || (!sidebar_open && !self.sidebar_animating);

        let sidebar_vm = build_sidebar_model(
            &self.snapshot,
            "",
            self.sidebar_mode,
            &self.collapsed_devices,
            &self.collapsed_projects,
        );
        let route = resolve_center_stage(&self.snapshot);
        let show_right_panel = self.layout.effective_right_panel_visible(&self.snapshot);

        let center_el: AnyElement = match route {
            CenterStageRoute::WorkspaceHome => {
                self.render_workspace_home(&tokens, cx).into_any_element()
            }
            CenterStageRoute::Settings => self.settings_canvas.clone().into_any_element(),
            CenterStageRoute::Automations => self.automation_view.clone().into_any_element(),
            CenterStageRoute::TaskWorkspace => v_flex()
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
        };

        // Joined Paper Card wrapping CenterStage + animated/draggable Split RightInspectorPanel
        let paper_card_body: AnyElement = if self.right_panel_animating {
            let from = self.right_panel_anim_from;
            let to = self.right_panel_anim_to;
            let target_w = 480.0_f32;
            let duration_ms = tokens.motion.panel_reveal_ms.max(1);
            let animated_inspector = div()
                .h_full()
                .overflow_hidden()
                .flex_shrink_0()
                .border_l_1()
                .border_color(border)
                .child(
                    div()
                        .w(px(target_w))
                        .h_full()
                        .child(self.right_panel.clone()),
                )
                .with_animation(
                    ("mgs-right-panel-reveal", self.right_panel_anim_seq),
                    Animation::new(Duration::from_millis(duration_ms))
                        .with_easing(ease_out_quint()),
                    move |el, delta| {
                        let t = (from + (to - from) * delta).clamp(0.0, 1.0);
                        el.w(px(target_w * t)).opacity(t)
                    },
                );
            h_flex()
                .size_full()
                .min_w_0()
                .child(div().flex_1().min_w_0().h_full().child(center_el))
                .child(animated_inspector)
                .into_any_element()
        } else if show_right_panel {
            h_resizable("mgs-paper-inspector-split")
                .child(
                    resizable_panel()
                        .size_range(px(tokens.layout.center_stage_min_width)..px(f32::INFINITY))
                        .child(div().size_full().min_w_0().child(center_el)),
                )
                .child(
                    resizable_panel()
                        .size(px(480.0))
                        .size_range(px(tokens.layout.right_panel_min_width)..px(880.0))
                        .child(div().size_full().min_w_0().child(self.right_panel.clone())),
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
            .rounded(px(tokens.layout.paper_card_radius))
            .border_1()
            .border_color(border)
            .shadow(paper_card_shadows(is_dark))
            .overflow_hidden()
            .child(paper_card_body);

        let paper_card_shell: AnyElement = if self.sidebar_animating {
            let from = self.sidebar_anim_from;
            let to = self.sidebar_anim_to;
            let duration_ms = tokens.motion.panel_reveal_ms.max(1);
            let is_macos = cfg!(target_os = "macos");
            div()
                .flex_1()
                .min_w_0()
                .h_full()
                .pr_2()
                .pb_2()
                .child(paper_card_inner)
                .with_animation(
                    ("mgs-paper-inset-reveal", self.sidebar_anim_seq),
                    Animation::new(Duration::from_millis(duration_ms))
                        .with_easing(ease_out_quint()),
                    move |el, delta| {
                        let t = (from + (to - from) * delta).clamp(0.0, 1.0);
                        let el = el.pl(px(8.0 * (1.0 - t)));
                        if is_macos { el.pt(px(8.0 * t)) } else { el }
                    },
                )
                .into_any_element()
        } else {
            div()
                .flex_1()
                .min_w_0()
                .h_full()
                .pr_2()
                .pb_2()
                .when(!show_top_titlebar, |d| d.pt_2())
                .when(!sidebar_open, |d| d.pl_2())
                .child(paper_card_inner)
                .into_any_element()
        };

        let main_body: AnyElement = if self.sidebar_animating {
            let from = self.sidebar_anim_from;
            let to = self.sidebar_anim_to;
            let target_w = self.snapshot.navigation.sidebar_width;
            let duration_ms = tokens.motion.panel_reveal_ms.max(1);
            let animated_sidebar = div()
                .h_full()
                .overflow_hidden()
                .flex_shrink_0()
                .child(div().w(px(target_w)).h_full().child(self.render_sidebar(
                    &sidebar_vm,
                    &tokens,
                    cx,
                )))
                .with_animation(
                    ("mgs-sidebar-reveal", self.sidebar_anim_seq),
                    Animation::new(Duration::from_millis(duration_ms))
                        .with_easing(ease_out_quint()),
                    move |el, delta| {
                        let t = (from + (to - from) * delta).clamp(0.0, 1.0);
                        el.w(px(target_w * t)).opacity(t)
                    },
                );
            h_flex()
                .size_full()
                .min_h_0()
                .child(animated_sidebar)
                .child(paper_card_shell)
                .into_any_element()
        } else if sidebar_open {
            h_resizable("mgs-shell-sidebar-split")
                .with_handle_appearance(std::rc::Rc::new(|_handle, _window, _cx| None))
                .child(
                    resizable_panel()
                        .size(px(self.snapshot.navigation.sidebar_width))
                        .size_range(
                            px(tokens.layout.sidebar_min_width)
                                ..px(tokens.layout.sidebar_max_width),
                        )
                        .child(self.render_sidebar(&sidebar_vm, &tokens, cx)),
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

        let animated_macos_top_bar: Option<AnyElement> =
            if cfg!(target_os = "macos") && self.sidebar_animating {
                let from = self.sidebar_anim_from;
                let to = self.sidebar_anim_to;
                let duration_ms = tokens.motion.panel_reveal_ms.max(1);
                Some(
                    div()
                        .w_full()
                        .overflow_hidden()
                        .flex_shrink_0()
                        .child(self.render_collapsed_or_platform_titlebar(&sidebar_vm, &tokens, cx))
                        .with_animation(
                            ("mgs-topbar-reveal", self.sidebar_anim_seq),
                            Animation::new(Duration::from_millis(duration_ms))
                                .with_easing(ease_out_quint()),
                            move |el, delta| {
                                let t = (from + (to - from) * delta).clamp(0.0, 1.0);
                                let inv = 1.0 - t;
                                el.h(px(40.0 * inv)).opacity(inv)
                            },
                        )
                        .into_any_element(),
                )
            } else {
                None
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
                    // Calm TitleBar shown on Windows/Linux or when macOS sidebar is collapsed
                    // (smoothly animated in lockstep during macOS sidebar expand/collapse)
                    .when_some(animated_macos_top_bar, |col, bar| col.child(bar))
                    .when(show_top_titlebar, |col| {
                        col.child(self.render_collapsed_or_platform_titlebar(
                            &sidebar_vm,
                            &tokens,
                            cx,
                        ))
                    })
                    .child(div().flex_1().min_h_0().w_full().child(main_body)),
            )
            // Floating toast overlay (top-right, non-disruptive, zero layout jump)
            .when_some(self.notification_toast.clone(), |root, (title, body)| {
                root.child(
                    h_flex()
                        .absolute()
                        .top(px(44.0))
                        .right(px(20.0))
                        .max_w(px(360.0))
                        .px_3p5()
                        .py_2p5()
                        .rounded_xl()
                        .bg(p.surface_floating.to_hsla())
                        .border_1()
                        .border_color(p.border_strong.to_hsla())
                        .shadow(crate::theme::ui_kit::floating_shadows(is_dark))
                        .items_center()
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
                                        .truncate()
                                        .child(body),
                                ),
                        )
                        .child(
                            div()
                                .id("dismiss-notif-toast")
                                .cursor_pointer()
                                .flex()
                                .items_center()
                                .justify_center()
                                .size(px(22.0))
                                .rounded_md()
                                .hover(move |s| s.bg(p.accent.to_hsla()))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.notification_toast = None;
                                    cx.notify();
                                }))
                                .child(icon(
                                    LucideIcon::X,
                                    IconSize::Xs,
                                    p.text_tertiary.to_hsla(),
                                )),
                        ),
                )
            })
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
