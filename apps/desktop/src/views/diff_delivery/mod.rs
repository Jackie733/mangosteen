//! Right Inspector Panel, Diff Review, Checks, Context, Terminal, SandboxPreview,
//! and Delivery / Rewind / Handoff / Promote Action Modals.
//!
//! Pure-Rust viewmodels live in [`model`] so `--no-default-features` compiles and tests cleanly.
//! GPUI views are gated under `#[cfg(feature = "gui")]`.

pub mod model;

#[cfg(feature = "gui")]
pub mod checks_context;
#[cfg(feature = "gui")]
pub mod diff_view;
#[cfg(feature = "gui")]
pub mod modals;

pub use model::{
    CheckBadgeStatus, CheckItemRow, ChecksTabViewModel, CodeDialogKind, ConfiguredCheckCommand,
    ContextSectionItem, ContextTabViewModel, DeliveryActionMode, DeliveryDialogForm,
    DeliveryMergeStrategy, DiffLineCommentEntry, DiffLineKind, DiffScope, DiffViewMode,
    HandoffDialogForm, HandoffOriginMode, MAX_CHECK_LOG_VIEW_CHARS, MAX_DIFF_COMMENT_SNIPPET_CHARS,
    PromoteDialogForm, PromoteProjectOption, RewindCheckpointOption, RewindDialogForm,
    RightPanelVisibilityState, TaskDiffViewModel, TokenCostBreakdown, WorktreeOverlapItem,
    bound_check_log, format_compact_tokens, format_diff_comments_prompt,
    format_review_comments_prompt,
};

#[cfg(feature = "gui")]
pub use checks_context::{ChecksTabView, ContextTabView};
#[cfg(feature = "gui")]
pub use diff_view::TaskDiffView;
#[cfg(feature = "gui")]
pub use modals::{TaskDeliveryDialog, TaskHandoffDialog, TaskPromoteDialog, TaskRewindDialog};

#[cfg(feature = "gui")]
mod panel {
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::Arc;

    use gpui_kit::assets::IconName as LucideIcon;
    use gpui_kit::component::button::Button;
    use gpui_kit::component::{Sizable as _, h_flex, v_flex};
    use gpui_kit::prelude::FluentBuilder as _;
    use gpui_kit::*;
    use mgs_protocol::GENERAL_WORKSPACE_ID;

    use crate::sandbox_preview::{
        ComposerFillMode, LivePreviewEvent, LivePreviewView, SandboxDisplayMode,
        SandboxPreviewConfig, SandboxPreviewView, SandboxTheme, SandboxWidgetAction,
        load_local_chart_js, load_local_mermaid_js,
    };
    use crate::state::{ActiveView, DesktopAppController, PreviewSubMode, RightPanelTab};
    use crate::terminal::GpuTerminalView;
    use crate::theme::ui_kit::{
        IconSize, current_tokens, icon, inspector_tab_item, native_icon_button, quiet_header_bar,
        recessed_segment_item, recessed_segment_track, status_dot,
    };

    use super::checks_context::{ChecksTabView, ContextTabView};
    use super::diff_view::TaskDiffView;
    use super::modals::{
        ModalCloseCallback, TaskDeliveryDialog, TaskHandoffDialog, TaskPromoteDialog,
        TaskRewindDialog,
    };
    use super::model::{CodeDialogKind, DeliveryActionMode, RightPanelVisibilityState};

    type TaskBindingKey = (String, String, String);

    enum ActiveModalEntity {
        Delivery(Entity<TaskDeliveryDialog>),
        Rewind(Entity<TaskRewindDialog>),
        Handoff(Entity<TaskHandoffDialog>),
        Promote(Entity<TaskPromoteDialog>),
    }

    /// Right-hand Inspector Panel in `TaskWorkspace`.
    ///
    /// Owns the tab bar (`Diff` | `Checks` | `Terminal` | `Context` | `SandboxPreview`),
    /// persists `GpuTerminalView` instances per `(profile_id, project_id, task_id)`,
    /// coordinates lazy `SandboxPreviewView` native WebView visibility across panel collapse,
    /// tab switches, and modal dialogs, and exposes full-window overlays for Delivery/Rewind/
    /// Handoff/Promote modals and fullscreen Sandbox Preview.
    pub struct RightInspectorPanel {
        controller: Arc<DesktopAppController>,
        visibility: RightPanelVisibilityState,
        is_general_workspace: bool,
        active_task_key: Option<TaskBindingKey>,
        diff_view: Entity<TaskDiffView>,
        checks_view: Entity<ChecksTabView>,
        context_view: Entity<ContextTabView>,
        terminal_views: HashMap<TaskBindingKey, Entity<GpuTerminalView>>,
        active_terminal_key: Option<TaskBindingKey>,
        live_preview_view: Entity<LivePreviewView>,
        live_preview_fullscreen: bool,
        sandbox_view: Entity<SandboxPreviewView>,
        sandbox_has_code: bool,
        active_modal: Option<ActiveModalEntity>,
        pending_dialog: Option<CodeDialogKind>,
        _live_preview_sub: Subscription,
        _nav_sync_task: Task<()>,
        _ws_sync_task: Task<()>,
        _sandbox_action_task: Task<()>,
    }

    impl RightInspectorPanel {
        pub fn new(
            controller: Arc<DesktopAppController>,
            window: &mut Window,
            cx: &mut Context<Self>,
        ) -> Self {
            let initial_nav = controller.navigation_snapshot();
            let initial_is_general = initial_nav
                .selected_project_id
                .as_deref()
                .is_some_and(|pid| pid == GENERAL_WORKSPACE_ID);
            let initial_task_key = Self::task_key_from_nav(
                initial_nav.selected_profile_id.as_deref(),
                initial_nav.selected_project_id.as_deref(),
                initial_nav.selected_task_id.as_deref(),
            );
            let mut visibility = RightPanelVisibilityState {
                panel_visible: initial_nav.right_panel_open,
                active_tab: initial_nav.right_panel_tab,
                active_dialog: None,
                external_modal_open: initial_nav.search_dialog_open
                    || initial_nav.quickbar_open
                    || initial_nav.active_view != ActiveView::TaskWorkspace,
                sandbox_fullscreen: false,
            };

            let diff_view = cx.new(|cx| TaskDiffView::new(Arc::clone(&controller), window, cx));
            let checks_view = cx.new(|cx| ChecksTabView::new(Arc::clone(&controller), cx));
            let context_view = cx.new(|cx| ContextTabView::new(Arc::clone(&controller), cx));
            let live_preview_view =
                cx.new(|cx| LivePreviewView::new(Arc::clone(&controller), window, cx));
            let live_preview_sub = cx.subscribe(
                &live_preview_view,
                |this, _entity, ev: &LivePreviewEvent, cx| match *ev {
                    LivePreviewEvent::SetFullscreen(fs) => {
                        this.live_preview_fullscreen = fs;
                        this.apply_webview_visibility(cx);
                        cx.notify();
                    }
                },
            );

            let (sandbox_tx, sandbox_rx) = smol::channel::unbounded::<SandboxWidgetAction>();
            let on_sandbox_action = Arc::new(move |action: SandboxWidgetAction| {
                let _ = sandbox_tx.try_send(action);
            });

            let chart_roots = vec![
                std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
                controller.config_dir().to_path_buf(),
            ];
            let sandbox_view = cx.new(|cx| {
                let mut view = SandboxPreviewView::new(
                    SandboxPreviewConfig {
                        code: String::new(),
                        title: None,
                        file_path: None,
                        streaming: false,
                        max_preview_height: 760,
                        vendor_chart_js: load_local_chart_js(&chart_roots),
                        vendor_mermaid_js: load_local_mermaid_js(&chart_roots),
                        display_mode: SandboxDisplayMode::Inspector,
                    },
                    Some(on_sandbox_action),
                    cx,
                );
                view.set_visible(false, cx);
                view
            });

            // Forward `SandboxWidgetAction` from the WebView IPC bridge to `DesktopAppController`.
            let controller_for_sandbox = Arc::clone(&controller);
            let sandbox_action_task = cx.spawn(async move |this, cx| {
                while let Ok(action) = sandbox_rx.recv().await {
                    let alive = this
                        .update(cx, |this, cx| {
                            this.handle_sandbox_widget_action(&controller_for_sandbox, action, cx);
                        })
                        .is_ok();
                    if !alive {
                        break;
                    }
                }
            });

            // Domain-isolated subscriptions: NEVER wake RightInspectorPanel on 60Hz stream flushes!
            let mut nav_watch = controller.subscribe_nav_changes();
            let nav_sync_task = cx.spawn(async move |this, cx| {
                while nav_watch.changed().await.is_ok() {
                    let alive = this
                        .update(cx, |this, cx| {
                            this.sync_from_controller(cx);
                        })
                        .is_ok();
                    if !alive {
                        break;
                    }
                }
            });

            let mut ws_watch = controller.subscribe_workspace_changes();
            let ws_sync_task = cx.spawn(async move |this, cx| {
                while ws_watch.changed().await.is_ok() {
                    let alive = this
                        .update(cx, |this, cx| {
                            this.sync_from_controller(cx);
                        })
                        .is_ok();
                    if !alive {
                        break;
                    }
                }
            });

            visibility.set_panel_visible(initial_nav.right_panel_open);

            let panel = Self {
                controller,
                visibility,
                is_general_workspace: initial_is_general,
                active_task_key: initial_task_key,
                diff_view,
                checks_view,
                context_view,
                terminal_views: HashMap::new(),
                active_terminal_key: None,
                live_preview_view,
                live_preview_fullscreen: false,
                sandbox_view,
                sandbox_has_code: false,
                active_modal: None,
                pending_dialog: None,
                _live_preview_sub: live_preview_sub,
                _nav_sync_task: nav_sync_task,
                _ws_sync_task: ws_sync_task,
                _sandbox_action_task: sandbox_action_task,
            };
            panel.apply_webview_visibility(cx);
            panel
        }

        fn task_key_from_nav(
            profile_id: Option<&str>,
            project_id: Option<&str>,
            task_id: Option<&str>,
        ) -> Option<TaskBindingKey> {
            let project_id = project_id?;
            let task_id = task_id?;
            Some((
                profile_id.unwrap_or("local").to_string(),
                project_id.to_string(),
                task_id.to_string(),
            ))
        }

        /// Returns `true` when an inspector-owned full-window modal or fullscreen preview overlay
        /// is currently active (or queued to materialize on the next frame).
        #[must_use]
        pub fn has_active_overlay(&self) -> bool {
            self.active_modal.is_some()
                || self.pending_dialog.is_some()
                || self.visibility.sandbox_fullscreen
                || self.live_preview_fullscreen
        }

        /// Dismisses the currently active modal dialog or exits fullscreen preview
        /// (restoring `SandboxDisplayMode::Inspector`, never `Inline`), synchronizes native
        /// WebView visibility, and returns `true` if an overlay was dismissed.
        pub fn dismiss_active_overlay(&mut self, cx: &mut Context<Self>) -> bool {
            if self.active_modal.is_some() || self.pending_dialog.is_some() {
                self.close_dialog(cx);
                return true;
            }
            if self.live_preview_fullscreen {
                self.live_preview_fullscreen = false;
                self.live_preview_view
                    .update(cx, |view, cx| view.set_fullscreen(false, cx));
                self.apply_webview_visibility(cx);
                cx.notify();
                return true;
            }
            if self.visibility.sandbox_fullscreen {
                self.visibility.set_sandbox_fullscreen(false);
                self.sandbox_view.update(cx, |view, cx| {
                    view.set_display_mode(SandboxDisplayMode::Inspector, cx);
                });
                self.apply_webview_visibility(cx);
                cx.notify();
                return true;
            }
            false
        }

        /// Renders full-window modal dialogs (Delivery / Rewind / Handoff / Promote) or the
        /// fullscreen Preview overlay at the application root so overlays are never
        /// constrained by the side inspector's width and native WebViews are never double-mounted.
        pub fn render_root_overlay(
            &self,
            window: &mut Window,
            cx: &mut Context<Self>,
        ) -> Option<AnyElement> {
            if self.active_modal.is_none() && self.pending_dialog.is_some() {
                cx.defer_in(window, |this, window, cx| {
                    this.materialize_pending_modal(window, cx);
                    cx.notify();
                });
                return None;
            }

            let tokens = current_tokens(cx);
            let p = tokens.palette;
            let backdrop = p.backdrop.to_hsla();
            let bg = p.surface_paper.to_hsla();

            if let Some(modal) = self.active_modal.as_ref() {
                let modal_el = match modal {
                    ActiveModalEntity::Delivery(e) => e.clone().into_any_element(),
                    ActiveModalEntity::Rewind(e) => e.clone().into_any_element(),
                    ActiveModalEntity::Handoff(e) => e.clone().into_any_element(),
                    ActiveModalEntity::Promote(e) => e.clone().into_any_element(),
                };
                return Some(
                    div()
                        .id("mgs-inspector-modal-backdrop")
                        .absolute()
                        .inset_0()
                        .bg(backdrop)
                        .flex()
                        .items_center()
                        .justify_center()
                        .p_6()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| {
                                this.dismiss_active_overlay(cx);
                            }),
                        )
                        .child(
                            div()
                                .on_mouse_down(MouseButton::Left, |_, _, cx| {
                                    cx.stop_propagation();
                                })
                                .child(modal_el),
                        )
                        .into_any_element(),
                );
            }

            if self.live_preview_fullscreen {
                return Some(
                    v_flex()
                        .id("mgs-live-preview-fullscreen-overlay")
                        .absolute()
                        .inset_0()
                        .bg(bg)
                        .on_mouse_down(MouseButton::Left, |_, _, cx| {
                            cx.stop_propagation();
                        })
                        .child(self.live_preview_view.clone())
                        .into_any_element(),
                );
            }

            if self.visibility.sandbox_fullscreen {
                return Some(
                    v_flex()
                        .id("mgs-sandbox-fullscreen-overlay")
                        .absolute()
                        .inset_0()
                        .bg(bg)
                        .p_3()
                        .on_mouse_down(MouseButton::Left, |_, _, cx| {
                            cx.stop_propagation();
                        })
                        .child(self.sandbox_view.clone())
                        .into_any_element(),
                );
            }

            None
        }

        /// Propagates right-panel visibility into both `LivePreviewView` and `SandboxPreviewView`
        /// so native OS WebViews NEVER float over hidden panels, other tabs, or modal dialogs.
        pub fn set_panel_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
            self.visibility.set_panel_visible(visible);
            self.apply_webview_visibility(cx);
            cx.notify();
        }

        /// Opens a Delivery, Rewind, Handoff, or Promote modal dialog and immediately hides any
        /// mounted native WebView while the modal is open.
        pub fn open_dialog(&mut self, dialog: CodeDialogKind, cx: &mut Context<Self>) {
            self.visibility.open_dialog(dialog.clone());
            self.apply_webview_visibility(cx);
            self.active_modal = None;
            self.pending_dialog = Some(dialog);
            cx.notify();
        }

        /// Closes the active code modal dialog and restores WebView visibility if applicable.
        pub fn close_dialog(&mut self, cx: &mut Context<Self>) {
            self.active_modal = None;
            self.pending_dialog = None;
            self.visibility.close_dialog();
            self.apply_webview_visibility(cx);
            cx.notify();
        }

        /// Switches the active inspector tab and updates native WebView visibility.
        pub fn set_active_tab(&mut self, tab: RightPanelTab, cx: &mut Context<Self>) {
            self.controller.set_right_panel_tab(tab);
            self.visibility.set_active_tab(tab);
            if tab == RightPanelTab::Terminal {
                self.ensure_terminal_bound(cx);
            }
            self.apply_webview_visibility(cx);
            cx.notify();
        }

        /// Loads HTML/Mermaid source into the Inspector's lazy `SandboxPreviewView` and switches to it.
        pub fn set_sandbox_html(&mut self, code: String, streaming: bool, cx: &mut Context<Self>) {
            self.set_sandbox_html_with_title(code, None, streaming, cx);
        }

        /// Loads HTML/Mermaid source and an explicit artifact title into the Inspector's lazy
        /// `SandboxPreviewView` and switches to the `Artifact` preview sub-mode.
        pub fn set_sandbox_html_with_title(
            &mut self,
            code: String,
            title: Option<String>,
            streaming: bool,
            cx: &mut Context<Self>,
        ) {
            self.sandbox_has_code = !code.trim().is_empty();
            self.controller
                .set_preview_sub_mode(PreviewSubMode::Artifact);
            self.sandbox_view.update(cx, |view, cx| {
                view.set_title(title, cx);
                view.set_code(code, streaming, cx);
            });
            self.set_active_tab(RightPanelTab::SandboxPreview, cx);
        }

        #[must_use]
        pub fn visibility_state(&self) -> &RightPanelVisibilityState {
            &self.visibility
        }

        #[must_use]
        pub fn is_webview_visible(&self) -> bool {
            self.visibility.should_show_webview() || self.live_preview_fullscreen
        }

        fn apply_webview_visibility(&self, cx: &mut Context<Self>) {
            let blocked_by_modal =
                self.visibility.active_dialog.is_some() || self.visibility.external_modal_open;
            let show_base = self.visibility.should_show_webview();
            let sub_mode = if self.is_general_workspace {
                PreviewSubMode::Artifact
            } else {
                self.controller.preview_sub_mode()
            };
            let show_live = !blocked_by_modal
                && ((show_base && sub_mode == PreviewSubMode::LiveApp)
                    || self.live_preview_fullscreen);
            let show_artifact = !blocked_by_modal
                && ((show_base && sub_mode == PreviewSubMode::Artifact)
                    || self.visibility.sandbox_fullscreen);

            self.live_preview_view.update(cx, |view, cx| {
                view.set_visible(show_live, cx);
            });
            self.sandbox_view.update(cx, |view, cx| {
                view.set_visible(show_artifact, cx);
            });
        }

        fn active_terminal_entity(&self) -> Option<&Entity<GpuTerminalView>> {
            self.active_terminal_key
                .as_ref()
                .and_then(|key| self.terminal_views.get(key))
        }

        fn reset_sandbox_for_task_switch(&mut self, cx: &mut Context<Self>) {
            self.sandbox_has_code = false;
            self.live_preview_fullscreen = false;
            self.visibility.set_sandbox_fullscreen(false);
            self.live_preview_view
                .update(cx, |view, cx| view.set_fullscreen(false, cx));
            self.sandbox_view.update(cx, |view, cx| {
                view.reset(cx);
            });
            if self.visibility.active_tab == RightPanelTab::SandboxPreview {
                if self.is_general_workspace {
                    self.controller.set_right_panel_tab(RightPanelTab::Context);
                    self.visibility.set_active_tab(RightPanelTab::Context);
                } else if self.controller.preview_sub_mode() == PreviewSubMode::Artifact {
                    self.controller
                        .set_preview_sub_mode(PreviewSubMode::LiveApp);
                }
            }
        }

        fn sync_from_controller(&mut self, cx: &mut Context<Self>) {
            let nav = self.controller.navigation_snapshot();
            self.is_general_workspace = nav
                .selected_project_id
                .as_deref()
                .is_some_and(|pid| pid == GENERAL_WORKSPACE_ID);
            let next_task_key = Self::task_key_from_nav(
                nav.selected_profile_id.as_deref(),
                nav.selected_project_id.as_deref(),
                nav.selected_task_id.as_deref(),
            );
            let task_changed = next_task_key != self.active_task_key;
            if task_changed {
                self.active_task_key = next_task_key.clone();
                self.active_terminal_key = next_task_key
                    .as_ref()
                    .filter(|k| self.terminal_views.contains_key(*k))
                    .cloned();
                self.reset_sandbox_for_task_switch(cx);
            }

            if !task_changed
                || !self.is_general_workspace
                || nav.right_panel_tab != RightPanelTab::SandboxPreview
            {
                self.visibility.set_active_tab(nav.right_panel_tab);
            }
            self.visibility.set_external_modal_open(
                nav.search_dialog_open
                    || nav.quickbar_open
                    || nav.active_view != ActiveView::TaskWorkspace,
            );
            if let Some(req) = self.controller.take_pending_code_dialog() {
                let kind = match req.as_str() {
                    "deliver" => Some(CodeDialogKind::Delivery(DeliveryActionMode::Merge)),
                    "promote" => Some(CodeDialogKind::Promote),
                    "handoff" => Some(CodeDialogKind::Handoff),
                    "rewind" => Some(CodeDialogKind::Rewind { message_id: None }),
                    _ => None,
                };
                if let Some(dialog_kind) = kind {
                    self.open_dialog(dialog_kind, cx);
                    return;
                }
            }
            self.apply_webview_visibility(cx);

            let sandbox_theme = if current_tokens(cx).mode.is_dark() {
                SandboxTheme::Dark
            } else {
                SandboxTheme::Light
            };
            self.sandbox_view.read(cx).sync_theme(sandbox_theme, cx);

            // Only notify/refresh sub-tabs when panel is visible (hibernates hidden tabs).
            if self.visibility.panel_visible {
                self.diff_view
                    .update(cx, |v, cx| v.sync_from_navigation(cx));
                self.checks_view
                    .update(cx, |v, cx| v.sync_from_navigation(cx));
                self.context_view
                    .update(cx, |v, cx| v.sync_from_navigation(cx));
            }

            let is_general = self.is_general_workspace;
            if is_general
                && matches!(
                    self.visibility.active_tab,
                    RightPanelTab::Diff | RightPanelTab::Checks | RightPanelTab::Terminal
                )
            {
                self.visibility.set_active_tab(RightPanelTab::Context);
            }
            if !is_general && self.visibility.active_tab == RightPanelTab::Terminal {
                self.ensure_terminal_bound(cx);
            }
            cx.notify();
        }

        fn ensure_terminal_bound(&mut self, cx: &mut Context<Self>) {
            let snap = self.controller.ui_snapshot();
            let Some(project_id) = snap.navigation.selected_project_id.clone() else {
                self.active_terminal_key = None;
                return;
            };
            let Some(task_id) = snap.navigation.selected_task_id.clone() else {
                self.active_terminal_key = None;
                return;
            };
            let profile_key = snap
                .navigation
                .selected_profile_id
                .clone()
                .unwrap_or_else(|| "local".to_string());
            let key: TaskBindingKey = (profile_key.clone(), project_id.clone(), task_id.clone());

            if self.terminal_views.contains_key(&key) {
                self.active_terminal_key = Some(key);
                return;
            }

            let selected_profile = snap.navigation.selected_profile_id.clone();
            let view = if self
                .controller
                .is_local_profile_id(selected_profile.as_deref())
            {
                // Resolve a valid, existing project root directory (never pass an empty string `""`
                // from generalWorkspace to `canonical_root`, which triggers "项目路径无效").
                let project_root = snap
                    .workspace
                    .sources
                    .iter()
                    .flat_map(|s| s.projects.iter())
                    .find(|p| p.id == project_id)
                    .map(|p| PathBuf::from(p.root.trim()))
                    .filter(|p| !p.as_os_str().is_empty() && p.is_dir())
                    .or_else(|| {
                        if project_id == GENERAL_WORKSPACE_ID {
                            let gw = self
                                .controller
                                .local_hub()
                                .hub_dir()
                                .join("general-workspace");
                            let _ = std::fs::create_dir_all(&gw);
                            gw.is_dir().then_some(gw)
                        } else {
                            None
                        }
                    })
                    .unwrap_or_else(|| {
                        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
                    });

                let worktree_cwd = snap
                    .workspace
                    .tasks
                    .iter()
                    .find(|t| t.project_id == project_id && t.task_id == task_id)
                    .and_then(|t| {
                        t.task
                            .get("worktree")
                            .and_then(|w| w.get("path"))
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(PathBuf::from)
                    })
                    .filter(|p| p.is_dir())
                    .unwrap_or_else(|| project_root.clone());

                let hub_terminal_mgr = Arc::clone(self.controller.local_hub().terminal_manager());
                cx.new(|cx| {
                    GpuTerminalView::with_hub_manager(
                        hub_terminal_mgr,
                        project_root,
                        task_id,
                        worktree_cwd,
                        cx,
                    )
                })
            } else {
                let remote_pid = selected_profile.unwrap_or(profile_key);
                let ctrl = Arc::clone(&self.controller);
                cx.new(|cx| {
                    GpuTerminalView::with_remote_device(ctrl, remote_pid, project_id, task_id, cx)
                })
            };
            self.terminal_views.insert(key.clone(), view);
            self.active_terminal_key = Some(key);
        }

        fn handle_sandbox_widget_action(
            &mut self,
            controller: &Arc<DesktopAppController>,
            action: SandboxWidgetAction,
            cx: &mut Context<Self>,
        ) {
            match action {
                SandboxWidgetAction::FillComposer { text, mode, .. } => {
                    let snap = controller.ui_snapshot();
                    if let (Some(project_id), Some(task_id)) = (
                        snap.navigation.selected_project_id.as_deref(),
                        snap.navigation.selected_task_id.as_deref(),
                    ) {
                        let pid = snap.navigation.selected_profile_id.as_deref();
                        if let Ok(mut draft) = controller.load_draft(pid, project_id, task_id) {
                            draft.text = match mode {
                                ComposerFillMode::Replace => text,
                                ComposerFillMode::Append => {
                                    if draft.text.trim().is_empty() {
                                        text
                                    } else {
                                        format!("{}\n\n{text}", draft.text.trim_end())
                                    }
                                }
                            };
                            let _ = controller.save_draft(pid, project_id, task_id, &draft);
                        }
                    }
                }
                SandboxWidgetAction::OpenInInspector => {
                    self.set_active_tab(RightPanelTab::SandboxPreview, cx);
                }
                SandboxWidgetAction::ToggleFullscreen(fs) => {
                    self.visibility.set_sandbox_fullscreen(fs);
                    self.apply_webview_visibility(cx);
                    cx.notify();
                }
                SandboxWidgetAction::Resize { .. }
                | SandboxWidgetAction::RuntimeError { .. }
                | SandboxWidgetAction::CopyHtml { .. } => {}
            }
        }

        fn materialize_pending_modal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
            let Some(kind) = self.pending_dialog.take() else {
                return;
            };
            let snap = self.controller.ui_snapshot();
            let profile_id = snap.navigation.selected_profile_id.clone();
            let project_id = snap
                .navigation
                .selected_project_id
                .clone()
                .unwrap_or_else(|| GENERAL_WORKSPACE_ID.to_string());
            let task_id = match snap.navigation.selected_task_id.clone() {
                Some(id) => id,
                None => {
                    self.visibility.close_dialog();
                    self.apply_webview_visibility(cx);
                    return;
                }
            };
            let source_title = snap
                .workspace
                .tasks
                .iter()
                .find(|t| t.task_id == task_id)
                .map(|t| t.title.clone())
                .unwrap_or_else(|| task_id.clone());

            let panel_entity = cx.entity().clone();
            let on_close: ModalCloseCallback = Arc::new(move |_window, app| {
                panel_entity.update(app, |this, cx| {
                    this.close_dialog(cx);
                });
            });

            let controller = Arc::clone(&self.controller);
            let modal = match kind {
                CodeDialogKind::Delivery(mode) => ActiveModalEntity::Delivery(cx.new(|cx| {
                    TaskDeliveryDialog::new(
                        controller,
                        profile_id,
                        project_id,
                        task_id,
                        mode,
                        Some(on_close),
                        window,
                        cx,
                    )
                })),
                CodeDialogKind::Rewind { message_id } => ActiveModalEntity::Rewind(cx.new(|cx| {
                    TaskRewindDialog::new(
                        controller,
                        profile_id,
                        project_id,
                        task_id,
                        message_id,
                        Some(on_close),
                        window,
                        cx,
                    )
                })),
                CodeDialogKind::Handoff => ActiveModalEntity::Handoff(cx.new(|cx| {
                    TaskHandoffDialog::new(
                        controller,
                        profile_id,
                        project_id,
                        task_id,
                        source_title,
                        Some(on_close),
                        window,
                        cx,
                    )
                })),
                CodeDialogKind::Promote => ActiveModalEntity::Promote(cx.new(|cx| {
                    TaskPromoteDialog::new(
                        controller,
                        profile_id,
                        task_id,
                        source_title,
                        Some(on_close),
                        window,
                        cx,
                    )
                })),
            };
            self.active_modal = Some(modal);
        }
    }

    impl Render for RightInspectorPanel {
        fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            self.materialize_pending_modal(window, cx);

            let nav = self.controller.navigation_snapshot();
            self.live_preview_view.update(cx, |v, cx| {
                v.bind_task(
                    nav.selected_profile_id.clone(),
                    nav.selected_project_id.clone(),
                    nav.selected_task_id.clone(),
                    window,
                    cx,
                );
            });

            // Uses cached `is_general_workspace` — ZERO `controller.ui_snapshot()` inside `render()`!
            let is_general = self.is_general_workspace;

            let active_tab = if is_general
                && matches!(
                    self.visibility.active_tab,
                    RightPanelTab::Diff | RightPanelTab::Checks | RightPanelTab::Terminal
                ) {
                RightPanelTab::Context
            } else {
                self.visibility.active_tab
            };
            if active_tab == RightPanelTab::Terminal && self.active_terminal_entity().is_none() {
                self.ensure_terminal_bound(cx);
            }

            let tokens = current_tokens(cx);
            let p = tokens.palette;
            let bg = p.surface_paper.to_hsla();
            let text_secondary = p.text_secondary.to_hsla();
            let text_tertiary = p.text_tertiary.to_hsla();
            let border = p.border.to_hsla();

            let diff_model = self.diff_view.read(cx).model();
            let diff_file_count = diff_model.files.len();
            let diff_has_overlaps = !diff_model.overlaps.is_empty();

            let checks_model = self.checks_view.read(cx).model();
            let (checks_passed, checks_failed, checks_total) = checks_model.summary_counts();
            let checks_running = checks_model.is_running;

            let terminal_count = self
                .active_terminal_entity()
                .map(|t| t.read(cx).tab_count())
                .unwrap_or(0);

            let review_stale = self.context_view.read(cx).model().review_stale;

            let (preview_status_str, preview_error_count) = {
                let lm = self.live_preview_view.read(cx).model();
                (lm.status.state.clone(), lm.error_count())
            };
            let preview_sub_mode = if is_general {
                PreviewSubMode::Artifact
            } else {
                self.controller.preview_sub_mode()
            };

            let mut tabs: Vec<(RightPanelTab, &'static str, LucideIcon)> = Vec::new();
            if !is_general {
                tabs.push((RightPanelTab::Diff, "变更", LucideIcon::FileDiff));
                tabs.push((RightPanelTab::Checks, "检查", LucideIcon::CircleCheck));
                tabs.push((RightPanelTab::Terminal, "终端", LucideIcon::Terminal));
            }
            tabs.push((RightPanelTab::Context, "审计", LucideIcon::ClipboardList));
            if !is_general || self.sandbox_has_code || active_tab == RightPanelTab::SandboxPreview {
                tabs.push((RightPanelTab::SandboxPreview, "预览", LucideIcon::Globe));
            }

            let compact_tabs = tabs.len() >= 5;

            div()
                .relative()
                .size_full()
                .bg(bg)
                .child(
                    v_flex()
                        .size_full()
                        .min_h_0()
                        // Aligned 48px Quiet Inspector Header resilient at 360px min width
                        .child(
                            quiet_header_bar(&tokens)
                                .px_2()
                                .gap_1()
                                .child(
                                    h_flex()
                                        .flex_1()
                                        .min_w_0()
                                        .overflow_x_hidden()
                                        .gap_0p5()
                                        .items_center()
                                        .children(tabs.into_iter().enumerate().map(
                                            |(ix, (tab, label, icon_name))| {
                                                let active = active_tab == tab;
                                                let indicator: Option<AnyElement> = match tab {
                                                    RightPanelTab::Diff => {
                                                        if diff_has_overlaps {
                                                            Some(status_dot(
                                                                p.warning.raw.to_hsla(),
                                                                None,
                                                            ))
                                                        } else if diff_file_count > 0 {
                                                            Some(
                                                                div()
                                                                    .text_xs()
                                                                    .text_color(text_tertiary)
                                                                    .child(
                                                                        diff_file_count.to_string(),
                                                                    )
                                                                    .into_any_element(),
                                                            )
                                                        } else {
                                                            None
                                                        }
                                                    }
                                                    RightPanelTab::Checks => {
                                                        if checks_running {
                                                            Some(status_dot(
                                                                p.info.raw.to_hsla(),
                                                                None,
                                                            ))
                                                        } else if checks_failed > 0 {
                                                            Some(status_dot(
                                                                p.danger.raw.to_hsla(),
                                                                None,
                                                            ))
                                                        } else if checks_total > 0
                                                            && checks_passed == checks_total
                                                        {
                                                            Some(status_dot(
                                                                p.success.raw.to_hsla(),
                                                                None,
                                                            ))
                                                        } else {
                                                            None
                                                        }
                                                    }
                                                    RightPanelTab::Terminal => {
                                                        if terminal_count > 0 {
                                                            Some(
                                                                div()
                                                                    .text_xs()
                                                                    .text_color(text_tertiary)
                                                                    .child(
                                                                        terminal_count.to_string(),
                                                                    )
                                                                    .into_any_element(),
                                                            )
                                                        } else {
                                                            None
                                                        }
                                                    }
                                                    RightPanelTab::Context => {
                                                        if review_stale {
                                                            Some(status_dot(
                                                                p.warning.raw.to_hsla(),
                                                                None,
                                                            ))
                                                        } else {
                                                            None
                                                        }
                                                    }
                                                    RightPanelTab::SandboxPreview => {
                                                        if preview_status_str == "failed"
                                                            || preview_error_count > 0
                                                        {
                                                            Some(status_dot(
                                                                p.danger.raw.to_hsla(),
                                                                None,
                                                            ))
                                                        } else if preview_status_str == "running" {
                                                            Some(status_dot(
                                                                p.success.raw.to_hsla(),
                                                                None,
                                                            ))
                                                        } else if preview_status_str == "starting" {
                                                            Some(status_dot(
                                                                p.warning.raw.to_hsla(),
                                                                None,
                                                            ))
                                                        } else {
                                                            None
                                                        }
                                                    }
                                                };

                                                inspector_tab_item(
                                                    ("mgs-inspector-tab", ix),
                                                    icon_name,
                                                    label,
                                                    active,
                                                    &tokens,
                                                )
                                                .when(compact_tabs, |t| t.px_1p5().gap_1())
                                                .when(!compact_tabs, |t| t.px_2())
                                                .when_some(indicator, |t, ind| t.child(ind))
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.set_active_tab(tab, cx);
                                                }))
                                            },
                                        )),
                                )
                                .child(
                                    native_icon_button("mgs-close-inspector", 28.0, false, &tokens)
                                        .flex_shrink_0()
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.controller.set_right_panel_open(false);
                                            this.set_panel_visible(false, cx);
                                        }))
                                        .child(icon(LucideIcon::X, IconSize::Sm, text_secondary)),
                                ),
                        )
                        // Active Tab Body
                        .child(div().flex_1().min_h_0().w_full().child(match active_tab {
                            RightPanelTab::Diff => self.diff_view.clone().into_any_element(),
                            RightPanelTab::Terminal => {
                                if let Some(term) = self.active_terminal_entity().cloned() {
                                    div().size_full().p_2().child(term).into_any_element()
                                } else {
                                    v_flex()
                                        .size_full()
                                        .items_center()
                                        .justify_center()
                                        .gap_2()
                                        .child(icon(
                                            LucideIcon::Terminal,
                                            IconSize::Md,
                                            text_tertiary,
                                        ))
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(text_tertiary)
                                                .child("选择一个任务以启动工作区终端"),
                                        )
                                        .into_any_element()
                                }
                            }
                            RightPanelTab::SandboxPreview => {
                                if self.live_preview_fullscreen || self.visibility.sandbox_fullscreen
                                {
                                    // Never double-mount the native `wry::WebView` while the
                                    // root fullscreen overlay is rendering it.
                                    v_flex()
                                        .size_full()
                                        .items_center()
                                        .justify_center()
                                        .gap_3()
                                        .child(icon(LucideIcon::Globe, IconSize::Md, text_tertiary))
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(text_tertiary)
                                                .child("全屏预览中"),
                                        )
                                        .child(
                                            Button::new("mgs-exit-sandbox-fullscreen")
                                                .small()
                                                .outline()
                                                .label("退出全屏")
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.dismiss_active_overlay(cx);
                                                })),
                                        )
                                        .into_any_element()
                                } else {
                                    v_flex()
                                        .size_full()
                                        .min_h_0()
                                        .when(!is_general, |col| {
                                            col.child(
                                                h_flex()
                                                    .w_full()
                                                    .h(px(36.0))
                                                    .px_2()
                                                    .items_center()
                                                    .justify_between()
                                                    .border_b_1()
                                                    .border_color(border)
                                                    .child(
                                                        recessed_segment_track(&tokens)
                                                            .child(
                                                                recessed_segment_item(
                                                                    "mgs-preview-mode-live",
                                                                    "应用预览",
                                                                    preview_sub_mode
                                                                        == PreviewSubMode::LiveApp,
                                                                    &tokens,
                                                                )
                                                                .gap_1()
                                                                .px_2()
                                                                .on_click(cx.listener(
                                                                    |this, _, _, cx| {
                                                                        this.controller
                                                                            .set_preview_sub_mode(
                                                                                PreviewSubMode::LiveApp,
                                                                            );
                                                                        this.apply_webview_visibility(
                                                                            cx,
                                                                        );
                                                                        cx.notify();
                                                                    },
                                                                )),
                                                            )
                                                            .child(
                                                                recessed_segment_item(
                                                                    "mgs-preview-mode-artifact",
                                                                    "产物预览",
                                                                    preview_sub_mode
                                                                        == PreviewSubMode::Artifact,
                                                                    &tokens,
                                                                )
                                                                .gap_1()
                                                                .px_2()
                                                                .when(self.sandbox_has_code, |btn| {
                                                                    btn.child(status_dot(
                                                                        p.brand.to_hsla(),
                                                                        None,
                                                                    ))
                                                                })
                                                                .on_click(cx.listener(
                                                                    |this, _, _, cx| {
                                                                        this.controller
                                                                            .set_preview_sub_mode(
                                                                                PreviewSubMode::Artifact,
                                                                            );
                                                                        this.apply_webview_visibility(
                                                                            cx,
                                                                        );
                                                                        cx.notify();
                                                                    },
                                                                )),
                                                            ),
                                                    )
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .text_color(text_tertiary)
                                                            .child(
                                                                if preview_sub_mode
                                                                    == PreviewSubMode::LiveApp
                                                                {
                                                                    "Dev Server"
                                                                } else {
                                                                    "HTML / Mermaid"
                                                                },
                                                            ),
                                                    ),
                                            )
                                        })
                                        .child(div().flex_1().min_h_0().w_full().child(
                                            match preview_sub_mode {
                                                PreviewSubMode::LiveApp => {
                                                    self.live_preview_view.clone().into_any_element()
                                                }
                                                PreviewSubMode::Artifact => div()
                                                    .size_full()
                                                    .p_2()
                                                    .child(self.sandbox_view.clone())
                                                    .into_any_element(),
                                            },
                                        ))
                                        .into_any_element()
                                }
                            }
                            RightPanelTab::Context => self.context_view.clone().into_any_element(),
                            RightPanelTab::Checks => self.checks_view.clone().into_any_element(),
                        })),
                )
                .into_any_element()
        }
    }
}

#[cfg(feature = "gui")]
pub use panel::RightInspectorPanel;
