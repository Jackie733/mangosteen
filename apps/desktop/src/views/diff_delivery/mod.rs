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
    RightPanelVisibilityState, TaskDiffViewModel, TokenCostBreakdown, bound_check_log,
    format_compact_tokens, format_diff_comments_prompt, format_review_comments_prompt,
};

#[cfg(feature = "gui")]
pub use checks_context::{ChecksTabView, ContextTabView};
#[cfg(feature = "gui")]
pub use diff_view::TaskDiffView;
#[cfg(feature = "gui")]
pub use modals::{TaskDeliveryDialog, TaskHandoffDialog, TaskPromoteDialog, TaskRewindDialog};

#[cfg(feature = "gui")]
mod panel {
    use std::path::PathBuf;
    use std::sync::Arc;

    use gpui_kit::assets::IconName as LucideIcon;
    use gpui_kit::component::{ActiveTheme as _, h_flex, v_flex};
    use gpui_kit::prelude::FluentBuilder as _;
    use gpui_kit::*;
    use mgs_protocol::GENERAL_WORKSPACE_ID;

    use crate::sandbox_preview::{
        ComposerFillMode, SandboxDisplayMode, SandboxPreviewConfig, SandboxPreviewView,
        SandboxTheme, SandboxWidgetAction, load_local_chart_js, load_local_mermaid_js,
    };
    use crate::state::{ActiveView, DesktopAppController, RightPanelTab};
    use crate::terminal::GpuTerminalView;
    use crate::theme::ui_kit::{IconSize, current_tokens, icon, native_icon_button};

    use super::checks_context::{ChecksTabView, ContextTabView};
    use super::diff_view::TaskDiffView;
    use super::modals::{
        ModalCloseCallback, TaskDeliveryDialog, TaskHandoffDialog, TaskPromoteDialog,
        TaskRewindDialog,
    };
    use super::model::{CodeDialogKind, DeliveryActionMode, RightPanelVisibilityState};

    enum ActiveModalEntity {
        Delivery(Entity<TaskDeliveryDialog>),
        Rewind(Entity<TaskRewindDialog>),
        Handoff(Entity<TaskHandoffDialog>),
        Promote(Entity<TaskPromoteDialog>),
    }

    /// Right-hand Inspector Panel in `TaskWorkspace`.
    ///
    /// Owns the tab bar (`Diff` | `Terminal` | `SandboxPreview` | `Context` | `Checks`),
    /// coordinates lazy `SandboxPreviewView` native WebView visibility across panel collapse,
    /// tab switches, and modal dialogs, and hosts the Delivery/Rewind/Handoff/Promote modals.
    pub struct RightInspectorPanel {
        controller: Arc<DesktopAppController>,
        visibility: RightPanelVisibilityState,
        diff_view: Entity<TaskDiffView>,
        checks_view: Entity<ChecksTabView>,
        context_view: Entity<ContextTabView>,
        terminal_view: Option<Entity<GpuTerminalView>>,
        terminal_binding_key: Option<String>,
        sandbox_view: Entity<SandboxPreviewView>,
        sandbox_has_code: bool,
        active_modal: Option<ActiveModalEntity>,
        pending_dialog: Option<CodeDialogKind>,
        _ui_sync_task: Task<()>,
        _sandbox_action_task: Task<()>,
    }

    impl RightInspectorPanel {
        pub fn new(
            controller: Arc<DesktopAppController>,
            window: &mut Window,
            cx: &mut Context<Self>,
        ) -> Self {
            let initial_snap = controller.ui_snapshot();
            let mut visibility = RightPanelVisibilityState {
                panel_visible: initial_snap.navigation.right_panel_open,
                active_tab: initial_snap.navigation.right_panel_tab,
                active_dialog: None,
                external_modal_open: initial_snap.navigation.search_dialog_open
                    || initial_snap.navigation.quickbar_open
                    || initial_snap.navigation.active_view != ActiveView::TaskWorkspace,
                sandbox_fullscreen: false,
            };

            let diff_view = cx.new(|cx| TaskDiffView::new(Arc::clone(&controller), window, cx));
            let checks_view = cx.new(|cx| ChecksTabView::new(Arc::clone(&controller), cx));
            let context_view = cx.new(|cx| ContextTabView::new(Arc::clone(&controller), cx));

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
                        title: Some("HTML Sandbox Preview".to_string()),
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
                view.set_visible(visibility.should_show_webview(), cx);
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

            // Subscribe to `DesktopAppController` UI revisions for reactive tab, task, and modal sync.
            let mut ui_watch = controller.subscribe_ui_changes();
            let ui_sync_task = cx.spawn(async move |this, cx| {
                loop {
                    // Bridge tokio::sync::watch::Receiver::changed on the Hub runtime so GPUI's
                    // smol executor polls cleanly without requiring a Tokio reactor on UI thread.
                    let changed = ui_watch.changed().await.is_ok();
                    if !changed {
                        break;
                    }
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

            visibility.set_panel_visible(initial_snap.navigation.right_panel_open);

            Self {
                controller,
                visibility,
                diff_view,
                checks_view,
                context_view,
                terminal_view: None,
                terminal_binding_key: None,
                sandbox_view,
                sandbox_has_code: false,
                active_modal: None,
                pending_dialog: None,
                _ui_sync_task: ui_sync_task,
                _sandbox_action_task: sandbox_action_task,
            }
        }

        /// Propagates right-panel visibility into `SandboxPreviewView::set_visible(...)` so
        /// native OS WebView NEVER floats over hidden panels, other tabs, or modal dialogs.
        pub fn set_panel_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
            self.visibility.set_panel_visible(visible);
            self.apply_webview_visibility(cx);
            cx.notify();
        }

        /// Opens a Delivery, Rewind, Handoff, or Promote modal dialog and immediately hides any
        /// mounted native `SandboxPreviewView` WebView while the modal is open.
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

        /// Loads HTML source into the Inspector's lazy `SandboxPreviewView` and switches to it.
        pub fn set_sandbox_html(&mut self, code: String, streaming: bool, cx: &mut Context<Self>) {
            self.sandbox_has_code = !code.trim().is_empty();
            self.sandbox_view.update(cx, |view, cx| {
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
            self.visibility.should_show_webview()
        }

        fn apply_webview_visibility(&self, cx: &mut Context<Self>) {
            let show = self.visibility.should_show_webview();
            self.sandbox_view.update(cx, |view, cx| {
                view.set_visible(show, cx);
            });
        }

        fn sync_from_controller(&mut self, cx: &mut Context<Self>) {
            let snap = self.controller.ui_snapshot();
            self.visibility
                .set_active_tab(snap.navigation.right_panel_tab);
            self.visibility.set_external_modal_open(
                snap.navigation.search_dialog_open
                    || snap.navigation.quickbar_open
                    || snap.navigation.active_view != ActiveView::TaskWorkspace,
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

            let sandbox_theme = if cx.theme().is_dark() {
                SandboxTheme::Dark
            } else {
                SandboxTheme::Light
            };
            self.sandbox_view.read(cx).sync_theme(sandbox_theme, cx);

            self.diff_view
                .update(cx, |v, cx| v.sync_from_navigation(cx));
            self.checks_view
                .update(cx, |v, cx| v.sync_from_navigation(cx));
            self.context_view
                .update(cx, |v, cx| v.sync_from_navigation(cx));

            let is_general = snap
                .navigation
                .selected_project_id
                .as_deref()
                .is_some_and(|pid| pid == GENERAL_WORKSPACE_ID);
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
                return;
            };
            let Some(task_id) = snap.navigation.selected_task_id.clone() else {
                return;
            };
            let key = format!(
                "{}::{project_id}::{task_id}",
                snap.navigation
                    .selected_profile_id
                    .as_deref()
                    .unwrap_or("local")
            );
            if self.terminal_binding_key.as_deref() == Some(key.as_str())
                && self.terminal_view.is_some()
            {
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
                let remote_pid = selected_profile.unwrap_or_else(|| "local".to_string());
                let ctrl = Arc::clone(&self.controller);
                cx.new(|cx| {
                    GpuTerminalView::with_remote_device(ctrl, remote_pid, project_id, task_id, cx)
                })
            };
            self.terminal_view = Some(view);
            self.terminal_binding_key = Some(key);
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

            let snap = self.controller.ui_snapshot();
            let is_general = snap
                .navigation
                .selected_project_id
                .as_deref()
                .is_some_and(|pid| pid == GENERAL_WORKSPACE_ID);

            let active_tab = if is_general
                && matches!(
                    self.visibility.active_tab,
                    RightPanelTab::Diff | RightPanelTab::Checks | RightPanelTab::Terminal
                ) {
                RightPanelTab::Context
            } else {
                self.visibility.active_tab
            };
            if active_tab == RightPanelTab::Terminal && self.terminal_view.is_none() {
                self.ensure_terminal_bound(cx);
            }

            let tokens = current_tokens(cx);
            let p = tokens.palette;
            let is_dark = tokens.mode.is_dark();
            let border = p.border.to_hsla();
            let bg = p.surface_paper.to_hsla();
            let accent = p.accent.to_hsla();
            let active_tint = p.active_tint(is_dark).to_hsla();
            let text_primary = p.text_primary.to_hsla();
            let text_secondary = p.text_secondary.to_hsla();
            let text_tertiary = p.text_tertiary.to_hsla();
            let backdrop = p.backdrop.to_hsla();

            // Match React `RightPanel.tsx` 1:1:
            // - Code projects: 变更 -> 检查 -> 终端 -> 审计 (+ 预览 only when HTML artifact loaded)
            // - General workspace (通用对话): 审计 (+ 预览 only when HTML artifact loaded)
            let mut tabs: Vec<(RightPanelTab, &'static str, LucideIcon)> = Vec::new();
            if !is_general {
                tabs.push((RightPanelTab::Diff, "变更", LucideIcon::FileDiff));
                tabs.push((RightPanelTab::Checks, "检查", LucideIcon::CircleCheck));
                tabs.push((RightPanelTab::Terminal, "终端", LucideIcon::Terminal));
            }
            tabs.push((RightPanelTab::Context, "审计", LucideIcon::ClipboardList));
            if self.sandbox_has_code || active_tab == RightPanelTab::SandboxPreview {
                tabs.push((RightPanelTab::SandboxPreview, "预览", LucideIcon::Eye));
            }

            div()
                .relative()
                .size_full()
                .bg(bg)
                .child(
                    v_flex()
                        .size_full()
                        .min_h_0()
                        // Aligned 48px Quiet Inspector Header matching TaskHeader horizon
                        // (clean borderless Apple-style tabs — zero double-bordered segmented box)
                        .child(
                            h_flex()
                                .h(px(tokens.layout.quiet_header_height))
                                .w_full()
                                .px_3()
                                .bg(bg)
                                .border_b_1()
                                .border_color(border)
                                .justify_between()
                                .items_center()
                                .gap_2()
                                .child(h_flex().gap_0p5().items_center().children(
                                    tabs.into_iter().enumerate().map(
                                        |(ix, (tab, label, icon_name))| {
                                            let active = active_tab == tab;
                                            h_flex()
                                                .id(("mgs-inspector-tab", ix))
                                                .h(px(28.0))
                                                .px_2p5()
                                                .gap_1p5()
                                                .rounded(px(7.0))
                                                .items_center()
                                                .bg(if active {
                                                    accent
                                                } else {
                                                    gpui_kit::transparent_black()
                                                })
                                                .hover(move |s| s.bg(accent))
                                                .active(move |s| s.bg(active_tint))
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.set_active_tab(tab, cx);
                                                }))
                                                .child(icon(
                                                    icon_name,
                                                    IconSize::Xs,
                                                    if active {
                                                        p.brand_text.to_hsla()
                                                    } else {
                                                        text_tertiary
                                                    },
                                                ))
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(if active {
                                                            FontWeight::MEDIUM
                                                        } else {
                                                            FontWeight::NORMAL
                                                        })
                                                        .text_color(if active {
                                                            text_primary
                                                        } else {
                                                            text_secondary
                                                        })
                                                        .child(label),
                                                )
                                        },
                                    ),
                                ))
                                .child(
                                    native_icon_button("mgs-close-inspector", 28.0, false, &tokens)
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.controller.set_right_panel_open(false);
                                            this.set_panel_visible(false, cx);
                                        }))
                                        .child(icon(LucideIcon::X, IconSize::Sm, text_secondary)),
                                ),
                        )
                        // Active Tab Body
                        .child(
                            div().flex_1().min_h_0().w_full().child(match active_tab {
                                RightPanelTab::Diff => self.diff_view.clone().into_any_element(),
                                RightPanelTab::Terminal => {
                                    if let Some(term) = &self.terminal_view {
                                        div()
                                            .size_full()
                                            .p_2()
                                            .child(term.clone())
                                            .into_any_element()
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
                                RightPanelTab::SandboxPreview => div()
                                    .size_full()
                                    .p_2()
                                    .child(self.sandbox_view.clone())
                                    .into_any_element(),
                                RightPanelTab::Context => {
                                    self.context_view.clone().into_any_element()
                                }
                                RightPanelTab::Checks => {
                                    self.checks_view.clone().into_any_element()
                                }
                            }),
                        ),
                )
                // Fullscreen Sandbox Overlay (when active and no modal dialog covers it)
                .when(
                    self.visibility.sandbox_fullscreen && self.active_modal.is_none(),
                    |root| {
                        root.child(
                            v_flex()
                                .absolute()
                                .inset_0()
                                .bg(bg)
                                .p_3()
                                .child(self.sandbox_view.clone()),
                        )
                    },
                )
                // Action Modal Overlay (Delivery / Rewind / Handoff / Promote)
                .when_some(self.active_modal.as_ref(), |root, modal| {
                    let modal_el = match modal {
                        ActiveModalEntity::Delivery(e) => e.clone().into_any_element(),
                        ActiveModalEntity::Rewind(e) => e.clone().into_any_element(),
                        ActiveModalEntity::Handoff(e) => e.clone().into_any_element(),
                        ActiveModalEntity::Promote(e) => e.clone().into_any_element(),
                    };
                    root.child(
                        div()
                            .absolute()
                            .inset_0()
                            .bg(backdrop)
                            .flex()
                            .items_center()
                            .justify_center()
                            .p_4()
                            .child(modal_el),
                    )
                })
                .into_any_element()
        }
    }
}

#[cfg(feature = "gui")]
pub use panel::RightInspectorPanel;
