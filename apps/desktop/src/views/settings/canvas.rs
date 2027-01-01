//! GPUI `SettingsCanvas` view covering General (language, notifications, webhook test,
//! Plum Light/Dark/System theme, reduced motion, global shortcut, close-to-tray, preferred editor),
//! Connections, Models, MCP CRUD + live probe, Nodes, native Rust in-process Feishu,
//! Mobile Export, and About.

use std::collections::HashSet;
use std::sync::Arc;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputState, Textarea, TextareaState};
use gpui_kit::component::switch::Switch;
use gpui_kit::component::{Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_client::app_settings::SanitizedDesktopMcpServer;
use mgs_client::editors::DetectedEditor;
use mgs_client::profiles::HubProfileKind;
use mgs_client::registry::ConnectionStatus;
use serde_json::json;

use crate::state::{DesktopAppController, SettingsSection};
use crate::theme::ui_kit::{
    IconSize, InlineBannerTone, checkbox_row, current_tokens, dark_specular_shadows, empty_state,
    icon, inline_banner, native_list_row, recessed_segment_item, recessed_segment_track,
    settings_field_row, settings_group, settings_row, status_pill,
};
use crate::theme::{
    MangosteenThemeMode, MotionPreference, apply_mangosteen_theme, model_vendor_icon,
    resolve_model_vendor,
};

use super::viewmodel::{
    FeishuSettingsForm, GeneralSettingsForm, McpProbeOutcome, McpServerFormState, McpTransportKind,
    OUTPUT_LANGUAGE_OPTIONS, SettingsCanvasState, SettingsTab,
};

fn format_profile_kind(kind: &HubProfileKind, is_local: bool) -> &'static str {
    match kind {
        HubProfileKind::LocalMac => {
            if is_local && cfg!(target_os = "linux") {
                "本机 Linux"
            } else {
                "本机 Mac"
            }
        }
        HubProfileKind::LocalWindows => "本机 Windows",
        HubProfileKind::LocalWsl => "WSL",
        HubProfileKind::RemoteSsh => "SSH 远端",
        HubProfileKind::ManualUrl => "局域网 Hub",
    }
}

/// Callback invoked when the user opens a device modal from the Connections/MobileExport tab.
pub type SettingsActionCallback = Arc<dyn Fn(SettingsShellRequest) + Send + Sync>;

/// Requests bubbled from `SettingsCanvas` up to `MangosteenDesktopApp`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SettingsShellRequest {
    CloseSettings,
    OpenAddDevice,
    OpenEditDevice(String),
    OpenMobileExport(String),
    RebindHotkey(String),
}

pub struct SettingsCanvas {
    controller: Arc<DesktopAppController>,
    focus_handle: FocusHandle,
    state: SettingsCanvasState,
    on_shell_action: Option<SettingsActionCallback>,

    // Cached detected editors for General tab
    detected_editors: Vec<DetectedEditor>,

    // General inputs
    webhook_url_input: Entity<InputState>,
    public_base_url_input: Entity<InputState>,
    shortcut_input: Entity<InputState>,

    // MCP form inputs & transient UI state
    mcp_id_input: Entity<InputState>,
    mcp_name_input: Entity<InputState>,
    mcp_command_input: Entity<InputState>,
    mcp_args_input: Entity<InputState>,
    mcp_url_input: Entity<InputState>,
    mcp_kv_input: Entity<TextareaState>,
    probing_mcp_ids: HashSet<String>,
    mcp_sync_warning: Option<String>,

    // Nodes enrollment input
    node_name_input: Entity<InputState>,

    // Feishu inputs
    feishu_app_id_input: Entity<InputState>,
    feishu_open_id_input: Entity<InputState>,
    feishu_project_input: Entity<InputState>,
    feishu_secret_input: Entity<InputState>,

    // Mobile export Bark & invite label inputs
    mobile_bark_input: Entity<InputState>,
    mobile_invite_label_input: Entity<InputState>,
    last_hydrated_bark_url: String,
    pending_bark_input_hydration: Option<String>,

    // Expanded device operational drawers (by profile_id)
    expanded_devices: HashSet<String>,

    // Inline 2-step delete confirmations
    confirm_delete_device_id: Option<String>,
    confirm_delete_mcp_id: Option<String>,
    confirm_delete_node_id: Option<String>,

    busy: bool,
}

impl Focusable for SettingsCanvas {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl SettingsCanvas {
    pub fn new(
        controller: Arc<DesktopAppController>,
        on_shell_action: Option<SettingsActionCallback>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus_handle = cx.focus_handle();
        let snap = controller.ui_snapshot();
        let prefs = controller.get_app_preferences();
        let tray_model = controller.tray_menu_model();
        let close_to_tray = controller.get_close_to_tray();
        let editor_info = controller.list_editors();
        let default_model_target = controller.get_default_model_target();
        let feishu_view = controller.get_feishu_settings();
        let mcp_list = controller.list_mcp_servers();

        let mut general = GeneralSettingsForm::from_preferences(
            &prefs,
            snap.theme_mode,
            snap.motion_preference,
            tray_model.quick_bar_shortcut,
        );
        general.close_to_tray = close_to_tray;
        general.preferred_editor = editor_info.preferred_editor;

        let mut state = SettingsCanvasState {
            active_tab: SettingsTab::from_section(snap.navigation.settings_section),
            general,
            feishu: FeishuSettingsForm::from_view(&feishu_view),
            ..SettingsCanvasState::default()
        };
        state.models.default_target = default_model_target;
        state.mcp.managed = mcp_list.managed;
        state.mcp.servers = mcp_list.servers;

        let webhook_val = state.general.webhook_url.clone();
        let public_val = state.general.public_base_url.clone();
        let shortcut_val = state.general.quick_bar_shortcut.clone();
        let feishu_app = state.feishu.app_id.clone();
        let feishu_open = state.feishu.open_id.clone();
        let feishu_proj = state.feishu.default_project_id.clone();

        let webhook_url_input = cx.new(|cx| {
            let mut st = InputState::new(window, cx).placeholder("https://example.com/webhook");
            if !webhook_val.is_empty() {
                st.set_value(webhook_val, window, cx);
            }
            st
        });
        let public_base_url_input = cx.new(|cx| {
            let mut st = InputState::new(window, cx).placeholder("https://hub.example.com (可选)");
            if !public_val.is_empty() {
                st.set_value(public_val, window, cx);
            }
            st
        });
        let shortcut_input = cx.new(|cx| {
            let mut st = InputState::new(window, cx).placeholder("CommandOrControl+Shift+M");
            if !shortcut_val.is_empty() {
                st.set_value(shortcut_val, window, cx);
            }
            st
        });

        let mcp_id_input = cx.new(|cx| InputState::new(window, cx).placeholder("例如 github-mcp"));
        let mcp_name_input = cx.new(|cx| InputState::new(window, cx).placeholder("显示名称"));
        let mcp_command_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("例如 npx 或 uvx"));
        let mcp_args_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("空格分隔参数，如 -y @modelcontextprotocol/...")
        });
        let mcp_url_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("https://mcp.example.com/sse"));
        let mcp_kv_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .rows(3)
                .placeholder("每行 KEY=VALUE（环境变量或 HTTP Header）")
        });

        let node_name_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("远端节点名称，如 dev-linux"));

        let feishu_app_id_input = cx.new(|cx| {
            let mut st = InputState::new(window, cx).placeholder("cli_xxxxxxxx");
            if !feishu_app.is_empty() {
                st.set_value(feishu_app, window, cx);
            }
            st
        });
        let feishu_open_id_input = cx.new(|cx| {
            let mut st = InputState::new(window, cx).placeholder("ou_xxxxxxxx");
            if !feishu_open.is_empty() {
                st.set_value(feishu_open, window, cx);
            }
            st
        });
        let feishu_project_input = cx.new(|cx| {
            let mut st = InputState::new(window, cx).placeholder("留空默认使用通用对话");
            if !feishu_proj.is_empty() {
                st.set_value(feishu_proj, window, cx);
            }
            st
        });
        let feishu_secret_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("留空保持现有密钥不变（绝不回显）")
                .masked(true)
        });

        let mobile_bark_input = cx
            .new(|cx| InputState::new(window, cx).placeholder("https://api.day.app/<key> (可选)"));
        let mobile_invite_label_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("设备标签，例如 My iPhone"));

        let mut this = Self {
            controller,
            focus_handle,
            state,
            on_shell_action,
            detected_editors: editor_info.editors,
            webhook_url_input,
            public_base_url_input,
            shortcut_input,
            mcp_id_input,
            mcp_name_input,
            mcp_command_input,
            mcp_args_input,
            mcp_url_input,
            mcp_kv_input,
            probing_mcp_ids: HashSet::new(),
            mcp_sync_warning: None,
            node_name_input,
            feishu_app_id_input,
            feishu_open_id_input,
            feishu_project_input,
            feishu_secret_input,
            mobile_bark_input,
            mobile_invite_label_input,
            last_hydrated_bark_url: String::new(),
            pending_bark_input_hydration: None,
            expanded_devices: HashSet::new(),
            confirm_delete_device_id: None,
            confirm_delete_mcp_id: None,
            confirm_delete_node_id: None,
            busy: false,
        };
        this.refresh_async_tabs(cx);
        this
    }

    pub fn sync_section(&mut self, section: SettingsSection, cx: &mut Context<Self>) {
        let snap = self.controller.ui_snapshot();
        self.state.general.theme_mode = snap.theme_mode;
        self.state.general.motion_preference = snap.motion_preference;
        if section != self.state.active_tab.to_section() {
            let next = SettingsTab::from_section(section);
            self.state.select_tab(next);
            self.clear_delete_confirmations();
            self.refresh_async_tabs(cx);
            cx.notify();
        }
    }

    fn clear_delete_confirmations(&mut self) {
        self.confirm_delete_device_id = None;
        self.confirm_delete_mcp_id = None;
        self.confirm_delete_node_id = None;
    }

    fn close_settings(&self) {
        if let Some(cb) = &self.on_shell_action {
            cb(SettingsShellRequest::CloseSettings);
        } else {
            self.controller.return_to_workspace();
        }
    }

    fn emit_shell(&self, req: SettingsShellRequest) {
        if let Some(cb) = &self.on_shell_action {
            cb(req);
        }
    }

    fn set_feedback(&mut self, msg: impl Into<String>, is_error: bool, cx: &mut Context<Self>) {
        self.state.feedback = Some((msg.into(), is_error));
        cx.notify();
    }

    fn copy_to_clipboard(&mut self, value: String, label: &str, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(value));
        self.set_feedback(format!("已复制{label}"), false, cx);
    }

    fn schedule_bark_input_hydration(&mut self, cx: &App) {
        let server_bark = self.state.mobile_export.bark_server_url.clone();
        let current_input = self.mobile_bark_input.read(cx).value().to_string();
        if current_input.trim().is_empty() || current_input == self.last_hydrated_bark_url {
            if current_input != server_bark {
                self.pending_bark_input_hydration = Some(server_bark.clone());
            }
            self.last_hydrated_bark_url = server_bark;
        }
    }

    fn refresh_async_tabs(&mut self, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.models.selected_profile_id.clone();

        // Reload synchronous local caches immediately without clobbering unsaved Feishu form edits.
        let mcp = controller.list_mcp_servers();
        self.state.mcp.managed = mcp.managed;
        self.state.mcp.servers = mcp.servers;
        let feishu_view = controller.get_feishu_settings();
        self.state.feishu.source = feishu_view.source;
        self.state.feishu.secret_set = feishu_view.secret_set;
        self.state.feishu.connection_state = feishu_view.state;
        self.state.feishu.last_error = feishu_view.error;
        self.state.feishu.focus = feishu_view.focus;

        cx.spawn(async move |this, cx| {
            let models_res = controller.list_models(profile_id.as_deref()).await;
            let nodes_res = controller.list_nodes(None).await;
            let export_res = controller.get_mobile_export_status(None).await;
            let mobile_res = controller.get_mobile_status(None).await;

            let _ = this.update(cx, |this, cx| {
                match models_res {
                    Ok(v) => this.state.models.hydrate_from_json(&v),
                    Err(err) => this.state.models.error = Some(err),
                }
                match nodes_res {
                    Ok(v) => this.state.nodes.hydrate_from_json(&v),
                    Err(err) => this.state.nodes.error = Some(err),
                }
                let mut mobile_err: Option<String> = None;
                match export_res {
                    Ok(v) => this.state.mobile_export.hydrate_export_status(&v),
                    Err(err) => mobile_err = Some(err),
                }
                match mobile_res {
                    Ok(v) => {
                        this.state.mobile_export.hydrate_mobile_status(&v);
                        this.schedule_bark_input_hydration(cx);
                    }
                    Err(err) => {
                        if mobile_err.is_none() {
                            mobile_err = Some(err);
                        }
                    }
                }
                this.state.mobile_export.error = mobile_err;
                cx.notify();
            });
        })
        .detach();
    }

    fn refresh_feishu_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let view = self.controller.get_feishu_settings();
        self.state.feishu = FeishuSettingsForm::from_view(&view);
        let app_id = self.state.feishu.app_id.clone();
        let open_id = self.state.feishu.open_id.clone();
        let proj = self.state.feishu.default_project_id.clone();
        self.feishu_app_id_input
            .update(cx, |s, cx| s.set_value(app_id, window, cx));
        self.feishu_open_id_input
            .update(cx, |s, cx| s.set_value(open_id, window, cx));
        self.feishu_project_input
            .update(cx, |s, cx| s.set_value(proj, window, cx));
        self.feishu_secret_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.set_feedback("已刷新飞书机器人配置与连接状态", false, cx);
    }

    fn save_general_settings(&mut self, cx: &mut Context<Self>) {
        self.state.general.webhook_url = self.webhook_url_input.read(cx).value().to_string();
        self.state.general.public_base_url =
            self.public_base_url_input.read(cx).value().to_string();
        self.state.general.quick_bar_shortcut = self.shortcut_input.read(cx).value().to_string();

        let input = match self.state.general.validate(cfg!(target_os = "macos")) {
            Ok(i) => i,
            Err(err) => {
                self.set_feedback(err, true, cx);
                return;
            }
        };

        let mode = self.state.general.theme_mode;
        let motion = self.state.general.motion_preference;
        let shortcut = self.state.general.quick_bar_shortcut.clone();

        let saved_shortcut = match self.controller.set_quick_bar_shortcut(&shortcut) {
            Ok(s) => s,
            Err(err) => {
                self.set_feedback(format!("保存全局快捷键失败：{err}"), true, cx);
                return;
            }
        };
        if let Err(err) = self
            .controller
            .set_close_to_tray(self.state.general.close_to_tray)
        {
            self.set_feedback(format!("保存托盘最小化设置失败：{err}"), true, cx);
            return;
        }
        if let Err(err) = self
            .controller
            .set_preferred_editor(self.state.general.preferred_editor.clone())
        {
            self.set_feedback(format!("保存首选编辑器失败：{err}"), true, cx);
            return;
        }

        self.state.general.quick_bar_shortcut = saved_shortcut.clone();
        self.controller.set_theme_mode(mode);
        self.controller.set_motion_preference(motion);
        apply_mangosteen_theme(mode, motion, cx);
        self.emit_shell(SettingsShellRequest::RebindHotkey(saved_shortcut));

        let controller = Arc::clone(&self.controller);
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller.update_app_preferences(input).await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(resp) => {
                        let msg = if resp.sync.failed_profiles.is_empty() {
                            "通用偏好与外观设置已保存".to_string()
                        } else {
                            format!(
                                "已保存本地设置（部分节点同步失败：{}）",
                                resp.sync.failed_profiles.join("；")
                            )
                        };
                        this.set_feedback(msg, false, cx);
                    }
                    Err(err) => this.set_feedback(err, true, cx),
                }
            });
        })
        .detach();
    }

    fn test_webhook(&mut self, cx: &mut Context<Self>) {
        let url = self.webhook_url_input.read(cx).value().trim().to_string();
        let pub_url = self
            .public_base_url_input
            .read(cx)
            .value()
            .trim()
            .to_string();
        if url.is_empty() {
            self.set_feedback("请先填写 Webhook 地址后再测试", true, cx);
            return;
        }
        let controller = Arc::clone(&self.controller);
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller
                .test_notification_webhook(
                    None,
                    &url,
                    if pub_url.is_empty() {
                        None
                    } else {
                        Some(pub_url.as_str())
                    },
                )
                .await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(_) => this.set_feedback("Webhook 测试消息发送成功", false, cx),
                    Err(err) => this.set_feedback(format!("Webhook 测试失败：{err}"), true, cx),
                }
            });
        })
        .detach();
    }

    fn save_models_visibility(&mut self, cx: &mut Context<Self>) {
        if let Err(err) = self
            .controller
            .set_default_model_target(self.state.models.default_target.clone())
        {
            self.set_feedback(format!("保存默认模型失败：{err}"), true, cx);
            return;
        }
        let payload = self.state.models.build_visibility_payload();
        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.models.selected_profile_id.clone();
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller
                .update_model_visibility(profile_id.as_deref(), payload)
                .await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        this.state.models.dirty = false;
                        this.state.models.error = None;
                        this.set_feedback("模型可见性与默认配置已保存", false, cx);
                    }
                    Err(err) => {
                        this.state.models.error = Some(err.clone());
                        this.set_feedback(err, true, cx);
                    }
                }
            });
        })
        .detach();
    }

    fn refresh_harnesses(&mut self, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.models.selected_profile_id.clone();
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let refresh_res = controller.refresh_harnesses(profile_id.as_deref()).await;
            let list_res = controller.list_models(profile_id.as_deref()).await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                if let Ok(v) = &list_res {
                    this.state.models.hydrate_from_json(v);
                }
                match (refresh_res, list_res) {
                    (Ok(_), Ok(_)) => {
                        this.set_feedback("已刷新本机 Harness 与可用模型列表", false, cx);
                    }
                    (Err(refresh_err), _) => {
                        let msg = format!("重新探测 Harness 失败：{refresh_err}");
                        this.state.models.error = Some(msg.clone());
                        this.set_feedback(msg, true, cx);
                    }
                    (Ok(_), Err(list_err)) => {
                        this.state.models.error = Some(list_err.clone());
                        this.set_feedback(list_err, true, cx);
                    }
                }
            });
        })
        .detach();
    }

    fn reset_mcp_form(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.state.mcp.form = McpServerFormState::default();
        self.mcp_id_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.mcp_name_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.mcp_command_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.mcp_args_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.mcp_url_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.mcp_kv_input
            .update(cx, |s, cx| s.set_value("", window, cx));
    }

    fn load_mcp_into_editor(
        &mut self,
        srv: &SanitizedDesktopMcpServer,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.state.mcp.form = McpServerFormState::from_existing(srv);
        self.state.mcp.form_open = true;
        self.confirm_delete_mcp_id = None;

        let id = self.state.mcp.form.id.clone();
        let name = self.state.mcp.form.name.clone();
        let cmd = self.state.mcp.form.command.clone();
        let args = self.state.mcp.form.args_line.clone();
        let url = self.state.mcp.form.url.clone();

        self.mcp_id_input
            .update(cx, |s, cx| s.set_value(id, window, cx));
        self.mcp_name_input
            .update(cx, |s, cx| s.set_value(name, window, cx));
        self.mcp_command_input
            .update(cx, |s, cx| s.set_value(cmd, window, cx));
        self.mcp_args_input
            .update(cx, |s, cx| s.set_value(args, window, cx));
        self.mcp_url_input
            .update(cx, |s, cx| s.set_value(url, window, cx));
        self.mcp_kv_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        cx.notify();
    }

    fn save_mcp_server(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.state.mcp.form.id = self.mcp_id_input.read(cx).value().to_string();
        self.state.mcp.form.name = self.mcp_name_input.read(cx).value().to_string();
        self.state.mcp.form.command = self.mcp_command_input.read(cx).value().to_string();
        self.state.mcp.form.args_line = self.mcp_args_input.read(cx).value().to_string();
        self.state.mcp.form.url = self.mcp_url_input.read(cx).value().to_string();
        let kv = self.mcp_kv_input.read(cx).value().to_string();
        match self.state.mcp.form.transport {
            McpTransportKind::Stdio => self.state.mcp.form.env_lines = kv,
            McpTransportKind::Http | McpTransportKind::Sse => {
                self.state.mcp.form.header_lines = kv;
            }
        }

        let input = match self.state.mcp.form.validate() {
            Ok(i) => i,
            Err(err) => {
                self.set_feedback(err, true, cx);
                return;
            }
        };

        let controller = Arc::clone(&self.controller);
        self.busy = true;
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let res = controller.upsert_mcp_server(input).await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                match res {
                    Ok(list) => {
                        this.state.mcp.managed = list.managed;
                        this.state.mcp.servers = list.servers;
                        this.state.mcp.form_open = false;
                        this.reset_mcp_form(window, cx);
                        let failed = list
                            .sync
                            .as_ref()
                            .map(|s| s.failed_profiles.as_slice())
                            .unwrap_or(&[]);
                        if failed.is_empty() {
                            this.mcp_sync_warning = None;
                            this.set_feedback("MCP 服务器配置已保存并同步", false, cx);
                        } else {
                            let warn = format!("部分设备同步失败：{}", failed.join("；"));
                            this.mcp_sync_warning = Some(warn.clone());
                            this.set_feedback(format!("MCP 服务器已保存（{warn}）"), false, cx);
                        }
                    }
                    Err(err) => this.set_feedback(err, true, cx),
                }
            });
        })
        .detach();
    }

    fn probe_mcp_server(&mut self, server_id: String, cx: &mut Context<Self>) {
        if !self.probing_mcp_ids.insert(server_id.clone()) {
            return;
        }
        cx.notify();
        let controller = Arc::clone(&self.controller);
        cx.spawn(async move |this, cx| {
            let res = controller.test_mcp_server(None, &server_id).await;
            let _ = this.update(cx, |this, cx| {
                this.probing_mcp_ids.remove(&server_id);
                let outcome = match res {
                    Ok(v) => McpProbeOutcome {
                        ok: v.get("ok").and_then(|x| x.as_bool()).unwrap_or(true),
                        message: v
                            .get("message")
                            .and_then(|x| x.as_str())
                            .unwrap_or("连通正常")
                            .to_string(),
                        tool_count: v.get("tools").and_then(|x| x.as_array()).map(Vec::len),
                    },
                    Err(err) => McpProbeOutcome {
                        ok: false,
                        message: err,
                        tool_count: None,
                    },
                };
                this.state.mcp.probe_results.insert(server_id, outcome);
                cx.notify();
            });
        })
        .detach();
    }

    fn delete_mcp_server(&mut self, server_id: String, cx: &mut Context<Self>) {
        self.confirm_delete_mcp_id = None;
        let controller = Arc::clone(&self.controller);
        cx.spawn(async move |this, cx| {
            let res = controller.delete_mcp_server(&server_id).await;
            let _ = this.update(cx, |this, cx| match res {
                Ok(list) => {
                    this.state.mcp.servers = list.servers;
                    let failed = list
                        .sync
                        .as_ref()
                        .map(|s| s.failed_profiles.as_slice())
                        .unwrap_or(&[]);
                    if failed.is_empty() {
                        this.mcp_sync_warning = None;
                        this.set_feedback("已移除 MCP 服务器", false, cx);
                    } else {
                        let warn = format!("部分设备同步失败：{}", failed.join("；"));
                        this.mcp_sync_warning = Some(warn.clone());
                        this.set_feedback(format!("已移除本地 MCP 服务器（{warn}）"), false, cx);
                    }
                }
                Err(err) => this.set_feedback(err, true, cx),
            });
        })
        .detach();
    }

    fn create_node_token(&mut self, cx: &mut Context<Self>) {
        let name = self.node_name_input.read(cx).value().trim().to_string();
        if name.is_empty() {
            self.set_feedback("请先填写新节点名称", true, cx);
            return;
        }
        let controller = Arc::clone(&self.controller);
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller
                .create_node_token(None, json!({ "name": name }))
                .await;
            let nodes_res = controller.list_nodes(None).await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match nodes_res {
                    Ok(v) => this.state.nodes.hydrate_from_json(&v),
                    Err(err) => this.state.nodes.error = Some(err),
                }
                match res {
                    Ok(val) => {
                        let tok = val
                            .get("token")
                            .or_else(|| val.get("enrollmentToken"))
                            .and_then(|v| v.as_str())
                            .map(ToString::to_string);
                        this.state.nodes.latest_enrollment_token = tok;
                        this.set_feedback("已生成远端节点接入令牌（请妥善保存）", false, cx);
                    }
                    Err(err) => this.set_feedback(err, true, cx),
                }
            });
        })
        .detach();
    }

    fn remove_node(&mut self, node_id: String, cx: &mut Context<Self>) {
        self.confirm_delete_node_id = None;
        let controller = Arc::clone(&self.controller);
        cx.spawn(async move |this, cx| {
            let res = controller.delete_node(None, &node_id).await;
            let nodes_res = controller.list_nodes(None).await;
            let _ = this.update(cx, |this, cx| {
                match nodes_res {
                    Ok(v) => this.state.nodes.hydrate_from_json(&v),
                    Err(err) => this.state.nodes.error = Some(err),
                }
                match res {
                    Ok(_) => this.set_feedback(format!("已移除节点 {node_id}"), false, cx),
                    Err(err) => this.set_feedback(err, true, cx),
                }
            });
        })
        .detach();
    }

    fn save_feishu(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.state.feishu.app_id = self.feishu_app_id_input.read(cx).value().to_string();
        self.state.feishu.open_id = self.feishu_open_id_input.read(cx).value().to_string();
        self.state.feishu.default_project_id =
            self.feishu_project_input.read(cx).value().to_string();
        self.state.feishu.app_secret_draft = self.feishu_secret_input.read(cx).value().to_string();

        let update = match self.state.feishu.validate_and_build_update() {
            Ok(u) => u,
            Err(err) => {
                self.set_feedback(err, true, cx);
                return;
            }
        };

        let controller = Arc::clone(&self.controller);
        self.busy = true;
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let res = controller.update_feishu_settings(update).await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.busy = false;
                match res {
                    Ok(view) => {
                        this.state.feishu = FeishuSettingsForm::from_view(&view);
                        this.feishu_secret_input
                            .update(cx, |s, cx| s.set_value("", window, cx));
                        this.set_feedback("飞书原生通道配置已保存", false, cx);
                    }
                    Err(err) => this.set_feedback(err, true, cx),
                }
            });
        })
        .detach();
    }

    fn test_feishu(&mut self, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller.test_feishu().await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(()) => this.set_feedback("飞书测试消息已发送", false, cx),
                    Err(err) => this.set_feedback(format!("飞书测试失败：{err}"), true, cx),
                }
            });
        })
        .detach();
    }

    fn create_mobile_invite(&mut self, cx: &mut Context<Self>) {
        let label = self
            .mobile_invite_label_input
            .read(cx)
            .value()
            .trim()
            .to_string();
        let controller = Arc::clone(&self.controller);
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let body = if label.is_empty() {
                json!({})
            } else {
                json!({ "label": label })
            };
            let res = controller.create_mobile_invite(None, body).await;
            let status_res = controller.get_mobile_status(None).await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                if let Ok(v) = status_res {
                    this.state.mobile_export.hydrate_mobile_status(&v);
                    this.schedule_bark_input_hydration(cx);
                }
                match res {
                    Ok(v) => {
                        if let Some(uri) = v
                            .get("invite")
                            .and_then(|i| i.get("uri"))
                            .or_else(|| v.get("pairingUri"))
                            .or_else(|| v.get("uri"))
                            .and_then(|x| x.as_str())
                        {
                            this.state.mobile_export.pairing.pairing_uri = Some(uri.to_string());
                        }
                        this.set_feedback("已生成一次性 iOS 配对链接", false, cx);
                    }
                    Err(err) => this.set_feedback(err, true, cx),
                }
            });
        })
        .detach();
    }

    fn save_mobile_bark_url(&mut self, cx: &mut Context<Self>) {
        let raw = self.mobile_bark_input.read(cx).value().trim().to_string();
        self.state.mobile_export.bark_server_url = raw.clone();
        if !raw.is_empty()
            && let Err(err) = self.state.mobile_export.validate_bark_url()
        {
            self.set_feedback(err, true, cx);
            return;
        }
        let body = if raw.is_empty() {
            json!({ "barkEnabled": false, "barkUrl": serde_json::Value::Null })
        } else {
            json!({ "barkEnabled": true, "barkUrl": raw })
        };
        let controller = Arc::clone(&self.controller);
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller.update_mobile_config(None, body).await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        this.last_hydrated_bark_url = raw;
                        this.set_feedback("Bark 推送配置已保存", false, cx);
                    }
                    Err(err) => this.set_feedback(format!("保存 Bark 失败：{err}"), true, cx),
                }
            });
        })
        .detach();
    }

    fn test_mobile_bark(&mut self, cx: &mut Context<Self>) {
        let raw = self.mobile_bark_input.read(cx).value().trim().to_string();
        let body = if raw.is_empty() {
            json!({})
        } else {
            json!({ "barkUrl": raw })
        };
        let controller = Arc::clone(&self.controller);
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller.test_mobile_bark(None, body).await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(_) => this.set_feedback("Bark 测试推送已发送", false, cx),
                    Err(err) => this.set_feedback(format!("Bark 测试失败：{err}"), true, cx),
                }
            });
        })
        .detach();
    }

    fn render_general_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let brand = p.brand.to_hsla();

        let theme_segmented = recessed_segment_track(&tokens)
            .children(
                [
                    (MangosteenThemeMode::Light, "浅色"),
                    (MangosteenThemeMode::Dark, "深色"),
                    (MangosteenThemeMode::System, "跟随系统"),
                ]
                .into_iter()
                .map(|(mode, label)| {
                    recessed_segment_item(
                        SharedString::from(format!("theme-{label}")),
                        label,
                        self.state.general.theme_mode == mode,
                        &tokens,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.state.general.theme_mode = mode;
                        this.controller.set_theme_mode(mode);
                        apply_mangosteen_theme(mode, this.state.general.motion_preference, cx);
                        cx.notify();
                    }))
                }),
            )
            .into_any_element();

        let reduced_motion = self.state.general.motion_preference == MotionPreference::Reduced;
        let motion_switch = Switch::new("motion-reduced-switch")
            .checked(reduced_motion)
            .color(brand)
            .on_change(cx.listener(|this, checked: &bool, _, cx| {
                let pref = if *checked {
                    MotionPreference::Reduced
                } else {
                    MotionPreference::Full
                };
                this.state.general.motion_preference = pref;
                this.controller.set_motion_preference(pref);
                apply_mangosteen_theme(this.state.general.theme_mode, pref, cx);
                cx.notify();
            }))
            .into_any_element();

        let lang_segmented = recessed_segment_track(&tokens)
            .children(OUTPUT_LANGUAGE_OPTIONS.iter().map(|&(code, label)| {
                recessed_segment_item(
                    SharedString::from(format!("lang-{code}")),
                    label,
                    self.state.general.output_language == code,
                    &tokens,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.state.general.output_language = code.to_string();
                    cx.notify();
                }))
            }))
            .into_any_element();

        let default_device_controls = h_flex()
            .gap_1()
            .flex_wrap()
            .child(
                recessed_segment_track(&tokens)
                    .child(
                        recessed_segment_item(
                            "default-gen-auto",
                            "自动（优先本机）",
                            self.state.general.default_general_profile_id.is_none(),
                            &tokens,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.state.general.default_general_profile_id = None;
                            cx.notify();
                        })),
                    )
                    .children(self.controller.list_profiles().into_iter().enumerate().map(
                        |(ix, prof)| {
                            let pid = prof.id.clone();
                            let selected = self.state.general.default_general_profile_id.as_deref()
                                == Some(pid.as_str());
                            recessed_segment_item(
                                ("default-gen-prof", ix),
                                prof.name,
                                selected,
                                &tokens,
                            )
                            .on_click(cx.listener(
                                move |this, _, _, cx| {
                                    this.state.general.default_general_profile_id =
                                        Some(pid.clone());
                                    cx.notify();
                                },
                            ))
                        },
                    )),
            )
            .into_any_element();

        let editor_controls = h_flex()
            .gap_1()
            .flex_wrap()
            .child(
                recessed_segment_track(&tokens)
                    .child(
                        recessed_segment_item(
                            "pref-editor-auto",
                            "自动检测",
                            self.state.general.preferred_editor.is_none(),
                            &tokens,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.state.general.preferred_editor = None;
                            cx.notify();
                        })),
                    )
                    .children(self.detected_editors.iter().enumerate().map(|(ix, ed)| {
                        let eid = ed.id.clone();
                        let selected =
                            self.state.general.preferred_editor.as_deref() == Some(eid.as_str());
                        recessed_segment_item(
                            ("pref-editor-item", ix),
                            ed.label.clone(),
                            selected,
                            &tokens,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.state.general.preferred_editor = Some(eid.clone());
                            cx.notify();
                        }))
                    })),
            )
            .into_any_element();

        let notif_switch = Switch::new("toggle-notifications")
            .checked(self.state.general.notifications_enabled)
            .color(brand)
            .on_change(cx.listener(|this, checked: &bool, _, cx| {
                this.state.general.notifications_enabled = *checked;
                cx.notify();
            }))
            .into_any_element();

        let close_to_tray_switch = Switch::new("toggle-close-to-tray")
            .checked(self.state.general.close_to_tray)
            .color(brand)
            .on_change(cx.listener(|this, checked: &bool, _, cx| {
                this.state.general.close_to_tray = *checked;
                cx.notify();
            }))
            .into_any_element();

        let webhook_switch = Switch::new("toggle-webhook")
            .checked(self.state.general.webhook_enabled)
            .color(brand)
            .on_change(cx.listener(|this, checked: &bool, _, cx| {
                this.state.general.webhook_enabled = *checked;
                cx.notify();
            }))
            .into_any_element();

        v_flex()
            .gap_5()
            // Group 1: Appearance & Motion (Apple macOS Inset Grouped Preferences)
            .child(settings_group(
                "外观与材质",
                &tokens,
                vec![
                    settings_row(
                        "主题模式",
                        Some("仅维护经 OKLab WCAG AA 校验的 Plum Light 与 Plum Dark".into()),
                        theme_segmented,
                        &tokens,
                    ),
                    settings_row(
                        "减弱动态效果",
                        Some("将面板与浮层过渡归零为 0ms，停止流式呼吸动画".into()),
                        motion_switch,
                        &tokens,
                    ),
                ],
            ))
            // Group 2: Language, Notifications, Tray, Editor & Global Shortcut
            .child(settings_group(
                "桌面交互与偏好",
                &tokens,
                vec![
                    settings_row(
                        "Agent 输出语言",
                        Some("作为默认偏好同步到所有已连接的本地与远端设备".into()),
                        lang_segmented,
                        &tokens,
                    ),
                    settings_row(
                        "默认通用对话设备",
                        Some("新建轻量通用对话时优先使用的 Hub 节点".into()),
                        default_device_controls,
                        &tokens,
                    ),
                    settings_row(
                        "首选外部编辑器",
                        Some("从任务工作区打开文件或仓库目录时默认使用的 IDE / 编辑器".into()),
                        editor_controls,
                        &tokens,
                    ),
                    settings_row(
                        "桌面通知",
                        Some("当任务等待审批、检查失败或交付完成时提醒".into()),
                        notif_switch,
                        &tokens,
                    ),
                    settings_row(
                        "关闭窗口时最小化到托盘",
                        Some("关闭主窗口后保持本地 Hub 与托盘驻留后台，不中断运行中的任务".into()),
                        close_to_tray_switch,
                        &tokens,
                    ),
                    settings_row(
                        "QuickBar 全局快捷键",
                        Some("例如 CommandOrControl+Shift+M，随时唤起快捷任务面板".into()),
                        div()
                            .w(px(260.0))
                            .child(Input::new(&self.shortcut_input))
                            .into_any_element(),
                        &tokens,
                    ),
                ],
            ))
            // Group 3: Webhook Notifications
            .child(settings_group(
                "事件 Webhook 通知",
                &tokens,
                vec![
                    settings_row(
                        "启用 Webhook 推送",
                        Some("向自定义 HTTP 接口发送任务完成与待确认事件".into()),
                        webhook_switch,
                        &tokens,
                    ),
                    settings_field_row(
                        "Webhook URL",
                        None,
                        Input::new(&self.webhook_url_input).into_any_element(),
                        &tokens,
                    ),
                    settings_field_row(
                        "对外访问基地址（Public Base URL）",
                        Some("可选，用于在通知卡片中构造直达任务的链接".into()),
                        Input::new(&self.public_base_url_input).into_any_element(),
                        &tokens,
                    ),
                ],
            ))
            // Calm right-aligned Action Footer
            .child(
                h_flex()
                    .justify_end()
                    .items_center()
                    .gap_2p5()
                    .child(
                        Button::new("test-webhook-btn")
                            .outline()
                            .disabled(self.busy)
                            .label("发送测试 Webhook")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.test_webhook(cx);
                            })),
                    )
                    .child(
                        Button::new("save-general-btn")
                            .primary()
                            .disabled(self.busy)
                            .label("保存更改")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.save_general_settings(cx);
                            })),
                    ),
            )
    }

    fn render_connections_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p_tok = tokens.palette;
        let r = tokens.radius;
        let is_dark = tokens.mode.is_dark();
        let border = p_tok.border.to_hsla();
        let fg = p_tok.text_primary.to_hsla();
        let muted = p_tok.text_tertiary.to_hsla();
        let card_bg = p_tok.surface_raised.to_hsla();
        let sunken = p_tok.surface_sunken.to_hsla();
        let profiles = self.controller.list_profiles();

        v_flex()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(fg)
                            .child(format!("已配置设备 ({})", profiles.len())),
                    )
                    .child(
                        Button::new("settings-add-device-btn")
                            .primary()
                            .label("+ 添加设备")
                            .on_click(cx.listener(|this, _, _, _| {
                                this.emit_shell(SettingsShellRequest::OpenAddDevice);
                            })),
                    ),
            )
            .children(profiles.into_iter().map(|p| {
                let pid_edit = p.id.clone();
                let pid_mobile = p.id.clone();
                let pid_join = p.id.clone();
                let pid_del = p.id.clone();
                let pid_confirm = p.id.clone();
                let pid_expand = p.id.clone();
                let pid_restart = p.id.clone();
                let pid_upgrade = p.id.clone();
                let pid_term_on = p.id.clone();
                let pid_term_off = p.id.clone();
                let pid_keepalive = p.id.clone();
                let is_local = p.is_in_process_local;
                let is_wsl =
                    matches!(p.kind, HubProfileKind::LocalWsl) || p.wsl_distro.is_some();
                let kind_label = format_profile_kind(&p.kind, is_local);
                let keepalive_on = p.wsl_keepalive_enabled;
                let joined = p.include_in_workspace;
                let expanded = self.expanded_devices.contains(&p.id);
                let confirming_del =
                    self.confirm_delete_device_id.as_deref() == Some(p.id.as_str());
                let op_state = self.controller.device_op_state(&p.id);
                let runtime_short = p
                    .runtime_id
                    .as_deref()
                    .or(p.observed_runtime_id.as_deref())
                    .map(|rid| rid.chars().take(8).collect::<String>())
                    .unwrap_or_else(|| "未识别".to_string());

                let (status_label, status_bg, status_fg, status_dot) = match p.connection_status {
                    ConnectionStatus::Online => (
                        "在线",
                        p_tok.success.soft.to_hsla(),
                        p_tok.success.text.to_hsla(),
                        Some(p_tok.success.raw.to_hsla()),
                    ),
                    ConnectionStatus::Connecting => (
                        "连接中",
                        p_tok.info.soft.to_hsla(),
                        p_tok.info.text.to_hsla(),
                        Some(p_tok.info.raw.to_hsla()),
                    ),
                    ConnectionStatus::AuthRequired => (
                        "需要认证",
                        p_tok.warning.soft.to_hsla(),
                        p_tok.warning.text.to_hsla(),
                        Some(p_tok.warning.raw.to_hsla()),
                    ),
                    ConnectionStatus::IdentityMismatch => (
                        "身份不匹配",
                        p_tok.danger.soft.to_hsla(),
                        p_tok.danger.text.to_hsla(),
                        Some(p_tok.danger.raw.to_hsla()),
                    ),
                    ConnectionStatus::UpgradeRequired => (
                        "需要升级",
                        p_tok.warning.soft.to_hsla(),
                        p_tok.warning.text.to_hsla(),
                        Some(p_tok.warning.raw.to_hsla()),
                    ),
                    ConnectionStatus::Offline => (
                        "离线",
                        sunken,
                        muted,
                        Some(p_tok.danger.raw.to_hsla()),
                    ),
                    ConnectionStatus::Idle => ("未连接", sunken, muted, None),
                };

                let last_error = p
                    .last_error
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);

                v_flex()
                    .p_4()
                    .rounded(px(r.panel))
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .shadow(dark_specular_shadows(is_dark))
                    .gap_2()
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .gap_2()
                            .child(
                                v_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .gap_0p5()
                                    .child(
                                        h_flex()
                                            .gap_2()
                                            .items_center()
                                            .flex_wrap()
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(fg)
                                                    .child(p.name.clone()),
                                            )
                                            .child(status_pill(
                                                status_label,
                                                status_bg,
                                                status_fg,
                                                status_dot,
                                            ))
                                            .child(status_pill(kind_label, sunken, muted, None))
                                            .when(is_local, |row| {
                                                row.child(div().text_xs().text_color(muted).child(
                                                    format!(
                                                        "v{} · 随桌面端同步",
                                                        env!("CARGO_PKG_VERSION")
                                                    ),
                                                ))
                                            })
                                            .when(is_wsl && keepalive_on, |row| {
                                                row.child(status_pill(
                                                    "保活已开",
                                                    p_tok.success.soft.to_hsla(),
                                                    p_tok.success.text.to_hsla(),
                                                    None,
                                                ))
                                            }),
                                    )
                                    .child(div().text_xs().text_color(muted).child(p.url.clone())),
                            )
                            .child(
                                h_flex()
                                    .gap_1()
                                    .items_center()
                                    .child(
                                        Button::new(SharedString::from(format!(
                                            "conn-expand-{}",
                                            p.id
                                        )))
                                        .small()
                                        .ghost()
                                        .label(if expanded {
                                            "收起详情"
                                        } else {
                                            "详情/运维"
                                        })
                                        .on_click(
                                            cx.listener(move |this, _, _, cx| {
                                                if !this.expanded_devices.remove(&pid_expand) {
                                                    this.expanded_devices
                                                        .insert(pid_expand.clone());
                                                }
                                                cx.notify();
                                            }),
                                        ),
                                    )
                                    .child(
                                        Button::new(SharedString::from(format!(
                                            "conn-edit-{}",
                                            p.id
                                        )))
                                        .small()
                                        .outline()
                                        .label("编辑")
                                        .on_click(
                                            cx.listener(move |this, _, _, _| {
                                                this.emit_shell(
                                                    SettingsShellRequest::OpenEditDevice(
                                                        pid_edit.clone(),
                                                    ),
                                                );
                                            }),
                                        ),
                                    )
                                    .child(
                                        Button::new(SharedString::from(format!(
                                            "conn-mobile-{}",
                                            p.id
                                        )))
                                        .small()
                                        .outline()
                                        .label("手机共享")
                                        .on_click(
                                            cx.listener(move |this, _, _, _| {
                                                this.emit_shell(
                                                    SettingsShellRequest::OpenMobileExport(
                                                        pid_mobile.clone(),
                                                    ),
                                                );
                                            }),
                                        ),
                                    )
                                    .when(!is_local, |row| {
                                        row.child(
                                            Button::new(SharedString::from(format!(
                                                "conn-join-{}",
                                                p.id
                                            )))
                                            .small()
                                            .ghost()
                                            .label(if joined {
                                                "退出空间"
                                            } else {
                                                "加入空间"
                                            })
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                let ctrl = Arc::clone(&this.controller);
                                                let pid = pid_join.clone();
                                                cx.spawn(async move |this, cx| {
                                                    let res = if joined {
                                                        ctrl.leave_workspace(&pid).await
                                                    } else {
                                                        ctrl.join_workspace(&pid).await
                                                    };
                                                    let _ = this.update(cx, |this, cx| {
                                                        if let Err(err) = res {
                                                            this.set_feedback(err, true, cx);
                                                        } else {
                                                            cx.notify();
                                                        }
                                                    });
                                                })
                                                .detach();
                                            })),
                                        )
                                        .when(!confirming_del, |r_del| {
                                            r_del.child(
                                                Button::new(SharedString::from(format!(
                                                    "conn-del-{}",
                                                    p.id
                                                )))
                                                .small()
                                                .ghost()
                                                .label("删除")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.confirm_delete_device_id =
                                                        Some(pid_confirm.clone());
                                                    cx.notify();
                                                })),
                                            )
                                        })
                                        .when(confirming_del, |r_del| {
                                            r_del
                                                .child(
                                                    Button::new(SharedString::from(format!(
                                                        "conn-del-ok-{}",
                                                        p.id
                                                    )))
                                                    .small()
                                                    .danger()
                                                    .label("确认删除？")
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        this.confirm_delete_device_id = None;
                                                        let ctrl = Arc::clone(&this.controller);
                                                        let pid = pid_del.clone();
                                                        cx.spawn(async move |this, cx| {
                                                            let res =
                                                                ctrl.delete_profile(&pid).await;
                                                            let _ = this.update(
                                                                cx,
                                                                |this, cx| match res {
                                                                    Ok(_) => this.set_feedback(
                                                                        "已删除设备配置",
                                                                        false,
                                                                        cx,
                                                                    ),
                                                                    Err(err) => this
                                                                        .set_feedback(err, true, cx),
                                                                },
                                                            );
                                                        })
                                                        .detach();
                                                    })),
                                                )
                                                .child(
                                                    Button::new(SharedString::from(format!(
                                                        "conn-del-cancel-{}",
                                                        p.id
                                                    )))
                                                    .small()
                                                    .ghost()
                                                    .label("取消")
                                                    .on_click(cx.listener(|this, _, _, cx| {
                                                        this.confirm_delete_device_id = None;
                                                        cx.notify();
                                                    })),
                                                )
                                        })
                                    }),
                            ),
                    )
                    .when_some(last_error, |card, err| {
                        card.child(inline_banner(InlineBannerTone::Danger, err, &tokens))
                    })
                    .when(expanded, |card| {
                        card.child(
                            v_flex()
                                .pt_2()
                                .border_t_1()
                                .border_color(border)
                                .gap_2()
                                .child(div().text_xs().text_color(muted).child(format!(
                                    "Runtime ID: {runtime_short} · 类型: {kind_label}"
                                )))
                                .child(
                                    h_flex()
                                        .gap_1()
                                        .flex_wrap()
                                        .child(
                                            Button::new(SharedString::from(format!(
                                                "conn-restart-{}",
                                                p.id
                                            )))
                                            .small()
                                            .outline()
                                            .disabled(op_state.busy)
                                            .label(if is_local {
                                                "刷新本机服务"
                                            } else {
                                                "重启服务"
                                            })
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                let ctrl = Arc::clone(&this.controller);
                                                let pid = pid_restart.clone();
                                                cx.spawn(async move |this, cx| {
                                                    let res = ctrl.restart_hub(&pid).await;
                                                    let _ = this.update(cx, |this, cx| match res {
                                                        Ok(_) => this.set_feedback(
                                                            "服务重启/刷新完成",
                                                            false,
                                                            cx,
                                                        ),
                                                        Err(err) => {
                                                            this.set_feedback(err, true, cx)
                                                        }
                                                    });
                                                })
                                                .detach();
                                            })),
                                        )
                                        .when(!is_local, |bar| {
                                            bar.child(
                                                Button::new(SharedString::from(format!(
                                                    "conn-upgrade-{}",
                                                    p.id
                                                )))
                                                .small()
                                                .primary()
                                                .disabled(op_state.busy)
                                                .label("升级服务")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    let ctrl = Arc::clone(&this.controller);
                                                    let pid = pid_upgrade.clone();
                                                    cx.spawn(async move |this, cx| {
                                                        let res =
                                                            ctrl.upgrade_device_runtime(&pid).await;
                                                        let _ =
                                                            this.update(cx, |this, cx| match res {
                                                                Ok(_) => this.set_feedback(
                                                                    "远端服务升级完成",
                                                                    false,
                                                                    cx,
                                                                ),
                                                                Err(err) => {
                                                                    this.set_feedback(err, true, cx)
                                                                }
                                                            });
                                                    })
                                                    .detach();
                                                })),
                                            )
                                        })
                                        .when(is_wsl, |bar| {
                                            bar.child(
                                                Button::new(SharedString::from(format!(
                                                    "conn-keepalive-{}",
                                                    p.id
                                                )))
                                                .small()
                                                .outline()
                                                .label(if keepalive_on {
                                                    "关闭 WSL 保活"
                                                } else {
                                                    "开启 WSL 保活"
                                                })
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    match this.controller.set_wsl_keepalive_enabled(
                                                        &pid_keepalive,
                                                        !keepalive_on,
                                                    ) {
                                                        Ok(()) => this.set_feedback(
                                                            "WSL 保活偏好已更新",
                                                            false,
                                                            cx,
                                                        ),
                                                        Err(err) => {
                                                            this.set_feedback(err, true, cx)
                                                        }
                                                    }
                                                })),
                                            )
                                        })
                                        .child(
                                            Button::new(SharedString::from(format!(
                                                "conn-rterm-on-{}",
                                                p.id
                                            )))
                                            .small()
                                            .ghost()
                                            .label("允许远程终端")
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                let ctrl = Arc::clone(&this.controller);
                                                let pid = pid_term_on.clone();
                                                cx.spawn(async move |this, cx| {
                                                    let res = ctrl
                                                        .set_remote_terminal_allowed(&pid, true)
                                                        .await;
                                                    let _ = this.update(cx, |this, cx| match res {
                                                        Ok(_) => this.set_feedback(
                                                            "已允许局域网远程终端访问",
                                                            false,
                                                            cx,
                                                        ),
                                                        Err(err) => {
                                                            this.set_feedback(err, true, cx)
                                                        }
                                                    });
                                                })
                                                .detach();
                                            })),
                                        )
                                        .child(
                                            Button::new(SharedString::from(format!(
                                                "conn-rterm-off-{}",
                                                p.id
                                            )))
                                            .small()
                                            .ghost()
                                            .label("关闭远程终端")
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                let ctrl = Arc::clone(&this.controller);
                                                let pid = pid_term_off.clone();
                                                cx.spawn(async move |this, cx| {
                                                    let res = ctrl
                                                        .set_remote_terminal_allowed(&pid, false)
                                                        .await;
                                                    let _ = this.update(cx, |this, cx| match res {
                                                        Ok(_) => this.set_feedback(
                                                            "已关闭局域网远程终端访问",
                                                            false,
                                                            cx,
                                                        ),
                                                        Err(err) => {
                                                            this.set_feedback(err, true, cx)
                                                        }
                                                    });
                                                })
                                                .detach();
                                            })),
                                        ),
                                )
                                .when_some(op_state.status.clone(), |d, st| {
                                    d.child(
                                        div()
                                            .text_xs()
                                            .text_color(p_tok.success.text.to_hsla())
                                            .child(st),
                                    )
                                })
                                .when_some(op_state.error.clone(), |d, err| {
                                    d.child(inline_banner(InlineBannerTone::Danger, err, &tokens))
                                })
                                .when(!op_state.logs.is_empty(), |d| {
                                    let tail = op_state
                                        .logs
                                        .iter()
                                        .rev()
                                        .take(12)
                                        .cloned()
                                        .collect::<Vec<_>>()
                                        .into_iter()
                                        .rev()
                                        .collect::<Vec<_>>()
                                        .join("\n");
                                    d.child(
                                        div()
                                            .p_2()
                                            .rounded(px(r.card))
                                            .bg(sunken)
                                            .border_1()
                                            .border_color(border)
                                            .text_xs()
                                            .text_color(muted)
                                            .child(tail),
                                    )
                                }),
                        )
                    })
            }))
    }

    fn render_models_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let is_dark = tokens.mode.is_dark();
        let border = p.border.to_hsla();
        let fg = p.text_primary.to_hsla();
        let muted = p.text_tertiary.to_hsla();
        let card_bg = p.surface_raised.to_hsla();
        let sunken = p.surface_sunken.to_hsla();

        v_flex()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(fg)
                            .child("Harness 发现与模型可见性"),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(
                                Button::new("models-refresh-btn")
                                    .outline()
                                    .disabled(self.busy)
                                    .label("重新探测 Harness")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.refresh_harnesses(cx);
                                    })),
                            )
                            .child(
                                Button::new("models-save-btn")
                                    .primary()
                                    .disabled(self.busy || !self.state.models.dirty)
                                    .label("保存模型设置")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.save_models_visibility(cx);
                                    })),
                            ),
                    ),
            )
            .when_some(self.state.models.error.clone(), |col, err| {
                col.child(inline_banner(InlineBannerTone::Danger, err, &tokens))
            })
            .when(
                self.state.models.harnesses.is_empty() && self.state.models.error.is_none(),
                |col| {
                    col.child(empty_state(
                        icon(LucideIcon::Cpu, IconSize::Md, muted).into_any_element(),
                        "暂未探测到可用 CLI Harness，点击上方「重新探测 Harness」刷新。",
                        None,
                        &tokens,
                    ))
                },
            )
            .children(self.state.models.harnesses.iter().map(|h| {
                let h_id = h.harness_id.clone();
                v_flex()
                    .p_4()
                    .rounded(px(r.panel))
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .shadow(dark_specular_shadows(is_dark))
                    .gap_2()
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(fg)
                                    .child(format!(
                                        "{} {}",
                                        h.display_name,
                                        h.version
                                            .as_deref()
                                            .map(|v| format!("({v})"))
                                            .unwrap_or_default()
                                    )),
                            )
                            .child(status_pill(
                                if h.available { "可用" } else { "未安装" },
                                if h.available {
                                    p.success.soft.to_hsla()
                                } else {
                                    sunken
                                },
                                if h.available {
                                    p.success.text.to_hsla()
                                } else {
                                    muted
                                },
                                if h.available {
                                    Some(p.success.raw.to_hsla())
                                } else {
                                    None
                                },
                            )),
                    )
                    .children(h.models.iter().map(|m| {
                        let hid = h_id.clone();
                        let mid = m.id.clone();
                        let hid_def = h_id.clone();
                        let mid_def = m.id.clone();
                        let is_default = self.state.models.is_default_model(&h_id, &m.id);
                        let vendor = resolve_model_vendor(Some(&h_id), &m.id, None);
                        h_flex()
                            .justify_between()
                            .items_center()
                            .py_1p5()
                            .border_t_1()
                            .border_color(border)
                            .child(
                                h_flex()
                                    .gap_2()
                                    .items_center()
                                    .child(model_vendor_icon(vendor, 15.0, is_dark, muted))
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(fg)
                                            .child(format!("{} ({})", m.label, m.id)),
                                    ),
                            )
                            .child(
                                h_flex()
                                    .gap_1()
                                    .child(
                                        Button::new(SharedString::from(format!(
                                            "model-def-{}-{}",
                                            h_id, m.id
                                        )))
                                        .small()
                                        .when(is_default, |b| b.primary())
                                        .when(!is_default, |b| b.ghost())
                                        .label(if is_default { "默认" } else { "设为默认" })
                                        .on_click(
                                            cx.listener(move |this, _, _, cx| {
                                                this.state.models.set_default_target(
                                                    hid_def.clone(),
                                                    mid_def.clone(),
                                                );
                                                cx.notify();
                                            }),
                                        ),
                                    )
                                    .child(
                                        Button::new(SharedString::from(format!(
                                            "model-vis-{}-{}",
                                            h_id, m.id
                                        )))
                                        .small()
                                        .when(m.visible, |b| b.outline())
                                        .when(!m.visible, |b| b.ghost())
                                        .label(if m.visible { "显示" } else { "已隐藏" })
                                        .on_click(
                                            cx.listener(move |this, _, _, cx| {
                                                this.state
                                                    .models
                                                    .toggle_model_visibility(&hid, &mid);
                                                cx.notify();
                                            }),
                                        ),
                                    ),
                            )
                    }))
            }))
    }

    fn render_mcp_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let is_dark = tokens.mode.is_dark();
        let border = p.border.to_hsla();
        let fg = p.text_primary.to_hsla();
        let muted = p.text_tertiary.to_hsla();
        let card_bg = p.surface_raised.to_hsla();
        let sunken = p.surface_sunken.to_hsla();
        let is_stdio = self.state.mcp.form.transport == McpTransportKind::Stdio;
        let is_editing = self.state.mcp.form.editing_id.is_some();

        v_flex()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(fg)
                            .child(format!("MCP 服务器 ({})", self.state.mcp.servers.len())),
                    )
                    .child(
                        Button::new("mcp-new-btn")
                            .primary()
                            .label(if self.state.mcp.form_open {
                                "收起表单"
                            } else {
                                "+ 新增 MCP 服务器"
                            })
                            .on_click(cx.listener(|this, _, window, cx| {
                                if this.state.mcp.form_open {
                                    this.state.mcp.form_open = false;
                                    this.reset_mcp_form(window, cx);
                                } else {
                                    this.reset_mcp_form(window, cx);
                                    this.state.mcp.form_open = true;
                                }
                                cx.notify();
                            })),
                    ),
            )
            .when_some(self.mcp_sync_warning.clone(), |col, warn| {
                col.child(inline_banner(InlineBannerTone::Warning, warn, &tokens))
            })
            .when(self.state.mcp.form_open, |col| {
                let transport_segment = recessed_segment_track(&tokens)
                    .children(
                        [
                            (McpTransportKind::Stdio, "stdio"),
                            (McpTransportKind::Http, "HTTP"),
                            (McpTransportKind::Sse, "SSE"),
                        ]
                        .into_iter()
                        .map(|(kind, label)| {
                            recessed_segment_item(
                                SharedString::from(format!("mcp-t-{label}")),
                                label,
                                self.state.mcp.form.transport == kind,
                                &tokens,
                            )
                            .on_click(cx.listener(
                                move |this, _, _, cx| {
                                    this.state.mcp.form.transport = kind;
                                    cx.notify();
                                },
                            ))
                        }),
                    )
                    .into_any_element();

                let mut form_rows: Vec<AnyElement> = vec![
                    settings_row(
                        "传输方式",
                        Some("本地子进程使用 stdio，远端服务使用 HTTP 或 SSE".into()),
                        transport_segment,
                        &tokens,
                    ),
                    settings_field_row(
                        "服务器 ID",
                        Some(if is_editing {
                            "编辑已有服务器时 ID 不可修改".into()
                        } else {
                            "仅支持字母、数字、-、_、.，例如 github-mcp".into()
                        }),
                        Input::new(&self.mcp_id_input)
                            .disabled(is_editing)
                            .into_any_element(),
                        &tokens,
                    ),
                    settings_field_row(
                        "显示名称",
                        None,
                        Input::new(&self.mcp_name_input).into_any_element(),
                        &tokens,
                    ),
                ];

                if is_stdio {
                    form_rows.push(settings_field_row(
                        "启动命令 (Command)",
                        Some("可执行程序名或绝对路径，如 npx、uvx、node".into()),
                        Input::new(&self.mcp_command_input).into_any_element(),
                        &tokens,
                    ));
                    form_rows.push(settings_field_row(
                        "命令参数 (Args)",
                        Some("空格分隔的参数列表".into()),
                        Input::new(&self.mcp_args_input).into_any_element(),
                        &tokens,
                    ));
                    form_rows.push(settings_field_row(
                        "环境变量 (KEY=VALUE)",
                        Some(if is_editing {
                            "每行一组 KEY=VALUE；留空保持已存环境变量不变（不回显敏感值）".into()
                        } else {
                            "每行一组 KEY=VALUE（可选）".into()
                        }),
                        Textarea::new(&self.mcp_kv_input).into_any_element(),
                        &tokens,
                    ));
                } else {
                    form_rows.push(settings_field_row(
                        "服务地址 (URL)",
                        Some("必须为有效的 http:// 或 https:// 地址".into()),
                        Input::new(&self.mcp_url_input).into_any_element(),
                        &tokens,
                    ));
                    form_rows.push(settings_field_row(
                        "请求头 (HTTP Headers)",
                        Some(if is_editing {
                            "每行一组 KEY=VALUE；留空保持已存 Header 不变（不回显敏感值）".into()
                        } else {
                            "每行一组 KEY=VALUE（可选，例如 Authorization=Bearer ...）".into()
                        }),
                        Textarea::new(&self.mcp_kv_input).into_any_element(),
                        &tokens,
                    ));
                }

                let group_title = if is_editing {
                    "编辑 MCP 服务器"
                } else {
                    "新增 MCP 服务器"
                };

                col.child(
                    v_flex()
                        .gap_3()
                        .child(settings_group(group_title, &tokens, form_rows))
                        .child(
                            h_flex()
                                .justify_end()
                                .gap_2()
                                .child(
                                    Button::new("mcp-cancel-btn")
                                        .ghost()
                                        .label("取消")
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.state.mcp.form_open = false;
                                            this.reset_mcp_form(window, cx);
                                            cx.notify();
                                        })),
                                )
                                .child(
                                    Button::new("mcp-save-btn")
                                        .primary()
                                        .disabled(self.busy)
                                        .label(if is_editing {
                                            "更新 MCP 服务器"
                                        } else {
                                            "保存 MCP 服务器"
                                        })
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.save_mcp_server(window, cx);
                                        })),
                                ),
                        ),
                )
            })
            .when(
                self.state.mcp.servers.is_empty() && !self.state.mcp.form_open,
                |col| {
                    col.child(empty_state(
                        icon(LucideIcon::Plug, IconSize::Md, muted).into_any_element(),
                        "暂未配置 MCP 服务器，点击上方「+ 新增 MCP 服务器」添加。",
                        None,
                        &tokens,
                    ))
                },
            )
            .children(self.state.mcp.servers.iter().map(|srv| {
                let srv_edit = srv.clone();
                let id_probe = srv.id.clone();
                let id_del = srv.id.clone();
                let id_confirm = srv.id.clone();
                let probe = self.state.mcp.probe_results.get(&srv.id);
                let is_probing = self.probing_mcp_ids.contains(&srv.id);
                let confirming_del = self.confirm_delete_mcp_id.as_deref() == Some(srv.id.as_str());

                h_flex()
                    .p_4()
                    .rounded(px(r.panel))
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .shadow(dark_specular_shadows(is_dark))
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .child(
                                h_flex()
                                    .gap_2()
                                    .items_center()
                                    .flex_wrap()
                                    .child(
                                        div()
                                            .text_sm()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(fg)
                                            .child(srv.name.clone()),
                                    )
                                    .child(status_pill(
                                        srv.transport.to_ascii_uppercase(),
                                        sunken,
                                        muted,
                                        None,
                                    ))
                                    .when(!srv.enabled, |row| {
                                        row.child(status_pill("已禁用", sunken, muted, None))
                                    }),
                            )
                            .child(
                                div().text_xs().text_color(muted).child(
                                    srv.command
                                        .clone()
                                        .or_else(|| srv.url.clone())
                                        .unwrap_or_else(|| srv.id.clone()),
                                ),
                            )
                            .when_some(probe, |col, outcome| {
                                col.child(
                                    div()
                                        .text_xs()
                                        .text_color(if outcome.ok {
                                            p.success.text.to_hsla()
                                        } else {
                                            p.danger.text.to_hsla()
                                        })
                                        .child(match outcome.tool_count {
                                            Some(n) => {
                                                format!("{} · {} 个工具", outcome.message, n)
                                            }
                                            None => outcome.message.clone(),
                                        }),
                                )
                            }),
                    )
                    .child(
                        h_flex()
                            .gap_1()
                            .items_center()
                            .child(
                                Button::new(SharedString::from(format!("mcp-edit-{}", srv.id)))
                                    .small()
                                    .ghost()
                                    .label("编辑")
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.load_mcp_into_editor(&srv_edit, window, cx);
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("mcp-probe-{}", srv.id)))
                                    .small()
                                    .outline()
                                    .disabled(is_probing)
                                    .label(if is_probing { "探测中…" } else { "探测" })
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.probe_mcp_server(id_probe.clone(), cx);
                                    })),
                            )
                            .when(!confirming_del, |row| {
                                row.child(
                                    Button::new(SharedString::from(format!("mcp-del-{}", srv.id)))
                                        .small()
                                        .ghost()
                                        .label("删除")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.confirm_delete_mcp_id = Some(id_confirm.clone());
                                            cx.notify();
                                        })),
                                )
                            })
                            .when(confirming_del, |row| {
                                row.child(
                                    Button::new(SharedString::from(format!(
                                        "mcp-del-ok-{}",
                                        srv.id
                                    )))
                                    .small()
                                    .danger()
                                    .label("确认删除？")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.delete_mcp_server(id_del.clone(), cx);
                                    })),
                                )
                                .child(
                                    Button::new(SharedString::from(format!(
                                        "mcp-del-cancel-{}",
                                        srv.id
                                    )))
                                    .small()
                                    .ghost()
                                    .label("取消")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.confirm_delete_mcp_id = None;
                                        cx.notify();
                                    })),
                                )
                            }),
                    )
            }))
    }

    fn render_nodes_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let is_dark = tokens.mode.is_dark();
        let border = p.border.to_hsla();
        let fg = p.text_primary.to_hsla();
        let muted = p.text_tertiary.to_hsla();
        let card_bg = p.surface_raised.to_hsla();
        let sunken = p.surface_sunken.to_hsla();

        let mut enroll_rows: Vec<AnyElement> = vec![settings_field_row(
            "新节点名称",
            Some("为待接入的远端设备签发一次性注册令牌".into()),
            h_flex()
                .gap_2()
                .items_center()
                .child(div().flex_1().child(Input::new(&self.node_name_input)))
                .child(
                    Button::new("node-create-token-btn")
                        .primary()
                        .disabled(self.busy)
                        .label("生成接入令牌")
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.create_node_token(cx);
                        })),
                )
                .into_any_element(),
            &tokens,
        )];

        if let Some(tok) = self.state.nodes.latest_enrollment_token.clone() {
            let tok_copy = tok.clone();
            enroll_rows.push(settings_field_row(
                "最新接入令牌",
                Some("令牌仅显示一次，请复制并在目标节点执行接入".into()),
                h_flex()
                    .w_full()
                    .px_3()
                    .py_2()
                    .gap_2()
                    .rounded(px(r.control))
                    .bg(sunken)
                    .border_1()
                    .border_color(border)
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_xs()
                            .text_color(fg)
                            .truncate()
                            .child(tok),
                    )
                    .child(
                        Button::new("node-copy-token-btn")
                            .small()
                            .outline()
                            .label("复制")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.copy_to_clipboard(tok_copy.clone(), "远端节点接入令牌", cx);
                            })),
                    )
                    .into_any_element(),
                &tokens,
            ));
        }

        v_flex()
            .gap_4()
            .when_some(self.state.nodes.error.clone(), |col, err| {
                col.child(inline_banner(InlineBannerTone::Danger, err, &tokens))
            })
            .child(settings_group("签发远端节点接入令牌", &tokens, enroll_rows))
            .when(
                self.state.nodes.nodes.is_empty() && self.state.nodes.error.is_none(),
                |col| {
                    col.child(empty_state(
                        icon(LucideIcon::Network, IconSize::Md, muted).into_any_element(),
                        "暂无已接入节点",
                        None,
                        &tokens,
                    ))
                },
            )
            .children(self.state.nodes.nodes.iter().map(|node| {
                let nid = node.node_id.clone();
                let nid_confirm = node.node_id.clone();
                let confirming_del =
                    self.confirm_delete_node_id.as_deref() == Some(node.node_id.as_str());

                h_flex()
                    .p_4()
                    .rounded(px(r.panel))
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .shadow(dark_specular_shadows(is_dark))
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .child(
                                h_flex()
                                    .gap_2()
                                    .items_center()
                                    .flex_wrap()
                                    .child(
                                        div()
                                            .text_sm()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(fg)
                                            .child(node.name.clone()),
                                    )
                                    .when(node.is_local, |row| {
                                        row.child(status_pill(
                                            "本机",
                                            p.brand_soft.to_hsla(),
                                            p.brand_text.to_hsla(),
                                            None,
                                        ))
                                    })
                                    .child(status_pill(
                                        if node.online { "在线" } else { "离线" },
                                        if node.online {
                                            p.success.soft.to_hsla()
                                        } else {
                                            sunken
                                        },
                                        if node.online {
                                            p.success.text.to_hsla()
                                        } else {
                                            muted
                                        },
                                        if node.online {
                                            Some(p.success.raw.to_hsla())
                                        } else {
                                            None
                                        },
                                    )),
                            )
                            .child(div().text_xs().text_color(muted).child(format!(
                                "ID: {} · {} 个项目",
                                node.node_id, node.project_count
                            ))),
                    )
                    .when(!node.is_local, |row| {
                        row.when(!confirming_del, |r_del| {
                            r_del.child(
                                Button::new(SharedString::from(format!(
                                    "node-del-{}",
                                    node.node_id
                                )))
                                .small()
                                .ghost()
                                .label("移除")
                                .on_click(cx.listener(
                                    move |this, _, _, cx| {
                                        this.confirm_delete_node_id = Some(nid_confirm.clone());
                                        cx.notify();
                                    },
                                )),
                            )
                        })
                        .when(confirming_del, |r_del| {
                            r_del.child(
                                h_flex()
                                    .gap_1()
                                    .child(
                                        Button::new(SharedString::from(format!(
                                            "node-del-ok-{}",
                                            node.node_id
                                        )))
                                        .small()
                                        .danger()
                                        .label("确认删除？")
                                        .on_click(
                                            cx.listener(move |this, _, _, cx| {
                                                this.remove_node(nid.clone(), cx);
                                            }),
                                        ),
                                    )
                                    .child(
                                        Button::new(SharedString::from(format!(
                                            "node-del-cancel-{}",
                                            node.node_id
                                        )))
                                        .small()
                                        .ghost()
                                        .label("取消")
                                        .on_click(
                                            cx.listener(|this, _, _, cx| {
                                                this.confirm_delete_node_id = None;
                                                cx.notify();
                                            }),
                                        ),
                                    ),
                            )
                        })
                    })
            }))
    }

    fn render_feishu_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let ro = self.state.feishu.is_read_only();

        let feishu_switch = Switch::new("feishu-toggle-enabled")
            .checked(self.state.feishu.enabled)
            .disabled(ro)
            .color(p.brand.to_hsla())
            .on_change(cx.listener(|this, checked: &bool, _, cx| {
                this.state.feishu.enabled = *checked;
                cx.notify();
            }))
            .into_any_element();

        let secret_field: AnyElement = v_flex()
            .gap_1p5()
            .child(
                Input::new(&self.feishu_secret_input)
                    .mask_toggle()
                    .disabled(ro),
            )
            .when(self.state.feishu.secret_set && !ro, |col| {
                col.child(
                    checkbox_row(
                        "feishu-clear-secret-cb",
                        self.state.feishu.clear_secret,
                        "清除已存密钥",
                        Some("勾选后点击保存将从系统钥匙串移除当前 App Secret".into()),
                        &tokens,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.state.feishu.clear_secret = !this.state.feishu.clear_secret;
                        cx.notify();
                    })),
                )
            })
            .into_any_element();

        let mut rows = vec![
            settings_row(
                "启用飞书长连接机器人",
                Some(SharedString::from(format!(
                    "当前状态：{}",
                    self.state.feishu.state_label()
                ))),
                feishu_switch,
                &tokens,
            ),
            settings_field_row(
                "App ID",
                None,
                Input::new(&self.feishu_app_id_input)
                    .disabled(ro)
                    .into_any_element(),
                &tokens,
            ),
            settings_field_row(
                "用户 Open ID",
                Some("格式如 ou_xxxxxxxx".into()),
                Input::new(&self.feishu_open_id_input)
                    .disabled(ro)
                    .into_any_element(),
                &tokens,
            ),
            settings_field_row(
                "App Secret",
                Some(if self.state.feishu.secret_set {
                    "已安全存储至系统钥匙串，留空保持不变（绝不回显）".into()
                } else {
                    "尚未配置".into()
                }),
                secret_field,
                &tokens,
            ),
            settings_field_row(
                "默认目标项目 ID",
                Some("留空默认路由至通用对话".into()),
                Input::new(&self.feishu_project_input)
                    .disabled(ro)
                    .into_any_element(),
                &tokens,
            ),
        ];

        if let Some(focus) = self.state.feishu.focus.clone() {
            rows.push(settings_row(
                "当前聚焦任务",
                Some(SharedString::from(format!(
                    "{} ({}/{})",
                    focus.title, focus.project_id, focus.task_id
                ))),
                Button::new("feishu-clear-focus")
                    .small()
                    .outline()
                    .label("清除聚焦")
                    .on_click(cx.listener(|this, _, _, cx| {
                        match this.controller.clear_feishu_focus(None) {
                            Ok(()) => {
                                this.state.feishu.focus = None;
                                this.set_feedback("已清除飞书任务聚焦", false, cx);
                            }
                            Err(err) => this.set_feedback(err, true, cx),
                        }
                    }))
                    .into_any_element(),
                &tokens,
            ));
        }

        v_flex()
            .gap_4()
            .when(ro, |col| {
                col.child(inline_banner(
                    InlineBannerTone::Warning,
                    "当前由环境变量接管飞书机器人配置，界面处于只读模式。",
                    &tokens,
                ))
            })
            .when_some(self.state.feishu.last_error.clone(), |col, err| {
                col.child(inline_banner(InlineBannerTone::Danger, err, &tokens))
            })
            .child(settings_group("飞书接入凭据", &tokens, rows))
            .child(
                h_flex()
                    .justify_end()
                    .gap_2p5()
                    .child(
                        Button::new("feishu-refresh-btn")
                            .ghost()
                            .disabled(self.busy)
                            .label("刷新状态")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.refresh_feishu_settings(window, cx);
                            })),
                    )
                    .child(
                        Button::new("feishu-test-btn")
                            .outline()
                            .disabled(self.busy)
                            .label("发送测试消息")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.test_feishu(cx);
                            })),
                    )
                    .child(
                        Button::new("feishu-save-btn")
                            .primary()
                            .disabled(self.busy || ro)
                            .label("保存飞书配置")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.save_feishu(window, cx);
                            })),
                    ),
            )
    }

    fn render_mobile_export_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let border = p.border.to_hsla();
        let fg = p.text_primary.to_hsla();
        let muted = p.text_tertiary.to_hsla();
        let sunken = p.surface_sunken.to_hsla();
        let me = &self.state.mobile_export;

        let (export_label, export_bg, export_fg, export_dot) = if me.export_connected {
            (
                "已连接",
                p.success.soft.to_hsla(),
                p.success.text.to_hsla(),
                Some(p.success.raw.to_hsla()),
            )
        } else if me.export_enabled {
            (
                "已启用",
                p.info.soft.to_hsla(),
                p.info.text.to_hsla(),
                Some(p.info.raw.to_hsla()),
            )
        } else {
            ("未启用", sunken, muted, None)
        };

        let mut pairing_rows: Vec<AnyElement> = vec![
            settings_row(
                "出站共享与配对状态",
                Some(SharedString::from(format!(
                    "已配对 iOS 设备：{} 台",
                    me.pairing.paired_devices.len()
                ))),
                status_pill(export_label, export_bg, export_fg, export_dot),
                &tokens,
            ),
            settings_field_row(
                "生成一次性 iOS 配对链接",
                Some("填写设备标签后生成端到端加密配对 URI".into()),
                h_flex()
                    .gap_2()
                    .items_center()
                    .child(
                        div()
                            .flex_1()
                            .child(Input::new(&self.mobile_invite_label_input)),
                    )
                    .child(
                        Button::new("mobile-create-invite-btn")
                            .primary()
                            .disabled(self.busy)
                            .label("生成配对 URI")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.create_mobile_invite(cx);
                            })),
                    )
                    .into_any_element(),
                &tokens,
            ),
        ];

        if let Some(uri) = me.pairing.pairing_uri.clone() {
            let uri_copy = uri.clone();
            pairing_rows.push(settings_field_row(
                "iOS 配对 URI",
                Some("在 iOS 客户端扫码或粘贴该链接以完成 Noise 加密配对".into()),
                h_flex()
                    .w_full()
                    .px_3()
                    .py_2()
                    .gap_2()
                    .rounded(px(r.control))
                    .bg(sunken)
                    .border_1()
                    .border_color(border)
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_xs()
                            .text_color(fg)
                            .truncate()
                            .child(uri),
                    )
                    .child(
                        Button::new("mobile-copy-uri-btn")
                            .small()
                            .outline()
                            .label("复制")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.copy_to_clipboard(uri_copy.clone(), "iOS 配对 URI", cx);
                            })),
                    )
                    .into_any_element(),
                &tokens,
            ));
        }

        pairing_rows.push(settings_row(
            "高级共享与 SAS 审批",
            Some("管理中继出站连接、已配对设备与待确认 SAS 验证码".into()),
            Button::new("mobile-open-dialog-btn")
                .outline()
                .label("打开共享窗口")
                .on_click(cx.listener(|this, _, _, _| {
                    let pid = this.controller.local_profile_id().to_string();
                    this.emit_shell(SettingsShellRequest::OpenMobileExport(pid));
                }))
                .into_any_element(),
            &tokens,
        ));

        let bark_group = settings_group(
            "Bark 推送通知",
            &tokens,
            vec![settings_field_row(
                "Bark 推送服务地址",
                Some("留空保存将关闭 Bark 推送；支持自建 Bark 服务".into()),
                h_flex()
                    .gap_2()
                    .items_center()
                    .child(div().flex_1().child(Input::new(&self.mobile_bark_input)))
                    .child(
                        Button::new("mobile-bark-save-btn")
                            .primary()
                            .disabled(self.busy)
                            .label("保存 Bark")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.save_mobile_bark_url(cx);
                            })),
                    )
                    .child(
                        Button::new("mobile-bark-test-btn")
                            .outline()
                            .disabled(self.busy)
                            .label("测试推送")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.test_mobile_bark(cx);
                            })),
                    )
                    .into_any_element(),
                &tokens,
            )],
        );

        v_flex()
            .gap_4()
            .when_some(me.error.clone(), |col, err| {
                col.child(inline_banner(InlineBannerTone::Danger, err, &tokens))
            })
            .child(settings_group("iOS 端到端加密配对", &tokens, pairing_rows))
            .child(bark_group)
    }

    fn render_about_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let runtime_id = self.controller.local_runtime_id().to_string();
        let runtime_id_copy = runtime_id.clone();

        settings_group(
            "关于 Mangosteen",
            &tokens,
            vec![
                settings_row(
                    "Mangosteen Desktop",
                    Some("原生 Rust GPUI 桌面工作台 · Apple Studio Paper 视觉体系".into()),
                    status_pill(
                        format!("v{}", env!("CARGO_PKG_VERSION")),
                        p.brand_soft.to_hsla(),
                        p.brand_text.to_hsla(),
                        None,
                    ),
                    &tokens,
                ),
                settings_row(
                    "本机 Hub 运行时标识",
                    Some("用于多设备工作区同步与移动端端到端配对".into()),
                    h_flex()
                        .gap_1p5()
                        .items_center()
                        .child(
                            div()
                                .px_2()
                                .py_0p5()
                                .rounded(px(r.sm))
                                .bg(p.surface_sunken.to_hsla())
                                .text_xs()
                                .text_color(p.text_secondary.to_hsla())
                                .child(runtime_id),
                        )
                        .child(
                            Button::new("about-copy-runtime-id-btn")
                                .small()
                                .outline()
                                .label("复制")
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.copy_to_clipboard(
                                        runtime_id_copy.clone(),
                                        "本机 Runtime ID",
                                        cx,
                                    );
                                })),
                        )
                        .into_any_element(),
                    &tokens,
                ),
                settings_row(
                    "渲染与架构特性",
                    Some("零网络跳内嵌 Hub · SQLite WAL 缓存 · GPU 终端 · 懒加载沙盒预览".into()),
                    status_pill(
                        "原生加速",
                        p.success.soft.to_hsla(),
                        p.success.text.to_hsla(),
                        None,
                    ),
                    &tokens,
                ),
            ],
        )
    }
}

impl Render for SettingsCanvas {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Hydrate mobile Bark URL into the text input once available without clobbering active edits.
        if let Some(bark_url) = self.pending_bark_input_hydration.take() {
            let is_editing_bark = self
                .mobile_bark_input
                .read(cx)
                .focus_handle(cx)
                .is_focused(window);
            if !is_editing_bark {
                self.mobile_bark_input
                    .update(cx, |s, cx| s.set_value(bark_url, window, cx));
            }
        }

        // Keep theme & motion state aligned with external toggles (e.g. Command Palette / Tray).
        let snap = self.controller.ui_snapshot();
        self.state.general.theme_mode = snap.theme_mode;
        self.state.general.motion_preference = snap.motion_preference;

        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let r = tokens.radius;
        let bg = p.surface_paper.to_hsla();
        let rail_bg = p.surface_sunken.to_hsla();
        let border = p.border.to_hsla();
        let text_primary = p.text_primary.to_hsla();
        let text_secondary = p.text_secondary.to_hsla();
        let text_tertiary = p.text_tertiary.to_hsla();
        let brand_text = p.brand_text.to_hsla();
        let accent = p.accent.to_hsla();

        let tab_icon = |tab: SettingsTab| -> LucideIcon {
            match tab {
                SettingsTab::General => LucideIcon::SlidersHorizontal,
                SettingsTab::Connections => LucideIcon::Server,
                SettingsTab::Models => LucideIcon::Cpu,
                SettingsTab::Mcp => LucideIcon::Plug,
                SettingsTab::Nodes => LucideIcon::Network,
                SettingsTab::Feishu => LucideIcon::MessageSquare,
                SettingsTab::MobileExport => LucideIcon::Smartphone,
                SettingsTab::About => LucideIcon::Info,
            }
        };

        h_flex()
            .size_full()
            .bg(bg)
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, _window, _cx| {
                if ev.keystroke.key == "escape" {
                    this.close_settings();
                }
            }))
            // Airy Settings Navigation Rail with Apple-style native list rows & 14px icons
            .child(
                v_flex()
                    .id("settings-nav-rail")
                    .w(px(224.0))
                    .h_full()
                    .bg(rail_bg)
                    .border_r_1()
                    .border_color(border)
                    .overflow_y_scroll()
                    .p_3()
                    .gap_0p5()
                    .child(
                        h_flex()
                            .h(px(36.0))
                            .px_2()
                            .mb_1()
                            .justify_between()
                            .items_center()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(text_primary)
                                    .child("设置"),
                            )
                            .child(
                                h_flex()
                                    .id("settings-close-btn")
                                    .h(px(26.0))
                                    .px_2()
                                    .gap_1()
                                    .rounded(px(r.sm))
                                    .items_center()
                                    .hover(move |s| s.bg(accent))
                                    .on_click(cx.listener(|this, _, _, _| {
                                        this.close_settings();
                                    }))
                                    .child(icon(
                                        LucideIcon::ArrowLeft,
                                        IconSize::Xs,
                                        text_secondary,
                                    ))
                                    .child(
                                        div().text_xs().text_color(text_secondary).child("返回"),
                                    ),
                            ),
                    )
                    .children(SettingsTab::ALL.iter().copied().map(|tab| {
                        let selected = self.state.active_tab == tab;
                        native_list_row(
                            SharedString::from(format!("settings-tab-{tab:?}")),
                            32.0,
                            selected,
                            &tokens,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.state.select_tab(tab);
                            this.controller.set_settings_section(tab.to_section());
                            this.clear_delete_confirmations();
                            this.refresh_async_tabs(cx);
                            cx.notify();
                        }))
                        .child(icon(
                            tab_icon(tab),
                            IconSize::Sm,
                            if selected { brand_text } else { text_tertiary },
                        ))
                        .child(
                            div()
                                .text_sm()
                                .font_weight(if selected {
                                    FontWeight::MEDIUM
                                } else {
                                    FontWeight::NORMAL
                                })
                                .text_color(if selected {
                                    text_primary
                                } else {
                                    text_secondary
                                })
                                .child(tab.label()),
                        )
                    })),
            )
            // Centered Editorial Settings Content Column
            .child(
                v_flex()
                    .id("settings-content-scroll")
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .overflow_y_scroll()
                    .child(
                        v_flex()
                            .w_full()
                            .max_w(px(740.0))
                            .mx_auto()
                            .px_8()
                            .py_7()
                            .gap_5()
                            .child(
                                v_flex()
                                    .gap_1()
                                    .child(
                                        div()
                                            .text_xl()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(text_primary)
                                            .child(self.state.active_tab.label()),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(text_tertiary)
                                            .child(self.state.active_tab.description()),
                                    ),
                            )
                            .when_some(self.state.feedback.clone(), |col, (msg, is_err)| {
                                col.child(inline_banner(
                                    if is_err {
                                        InlineBannerTone::Danger
                                    } else {
                                        InlineBannerTone::Success
                                    },
                                    msg,
                                    &tokens,
                                ))
                            })
                            .child(match self.state.active_tab {
                                SettingsTab::General => {
                                    self.render_general_tab(cx).into_any_element()
                                }
                                SettingsTab::Connections => {
                                    self.render_connections_tab(cx).into_any_element()
                                }
                                SettingsTab::Models => {
                                    self.render_models_tab(cx).into_any_element()
                                }
                                SettingsTab::Mcp => self.render_mcp_tab(cx).into_any_element(),
                                SettingsTab::Nodes => self.render_nodes_tab(cx).into_any_element(),
                                SettingsTab::Feishu => {
                                    self.render_feishu_tab(cx).into_any_element()
                                }
                                SettingsTab::MobileExport => {
                                    self.render_mobile_export_tab(cx).into_any_element()
                                }
                                SettingsTab::About => self.render_about_tab(cx).into_any_element(),
                            }),
                    ),
            )
    }
}
