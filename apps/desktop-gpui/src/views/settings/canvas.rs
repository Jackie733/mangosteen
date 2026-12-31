//! GPUI `SettingsCanvas` view covering General (language, notifications, webhook test,
//! Plum Light/Dark/System theme, reduced motion, global shortcut), Connections, Models,
//! MCP CRUD + live probe, Nodes, native Rust in-process Feishu, Mobile Export, and About.

use std::collections::HashSet;
use std::sync::Arc;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputState, Textarea, TextareaState};
use gpui_kit::component::{ActiveTheme as _, Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_client::registry::ConnectionStatus;
use serde_json::json;

use crate::state::{DesktopAppController, SettingsSection};
use crate::theme::ui_kit::{current_tokens, lucide};
use crate::theme::{MangosteenThemeMode, MotionPreference, apply_mangosteen_theme};

use super::viewmodel::{
    FeishuSettingsForm, GeneralSettingsForm, McpProbeOutcome, McpServerFormState, McpTransportKind,
    OUTPUT_LANGUAGE_OPTIONS, SettingsCanvasState, SettingsTab,
};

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
    state: SettingsCanvasState,
    on_shell_action: Option<SettingsActionCallback>,

    // General inputs
    webhook_url_input: Entity<InputState>,
    public_base_url_input: Entity<InputState>,
    shortcut_input: Entity<InputState>,

    // MCP form inputs
    mcp_id_input: Entity<InputState>,
    mcp_name_input: Entity<InputState>,
    mcp_command_input: Entity<InputState>,
    mcp_args_input: Entity<InputState>,
    mcp_url_input: Entity<InputState>,
    mcp_kv_input: Entity<TextareaState>,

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

    // Expanded device operational drawers (by profile_id)
    expanded_devices: HashSet<String>,

    busy: bool,
}

impl SettingsCanvas {
    pub fn new(
        controller: Arc<DesktopAppController>,
        on_shell_action: Option<SettingsActionCallback>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let snap = controller.ui_snapshot();
        let prefs = controller.get_app_preferences();
        let tray_model = controller.tray_menu_model();
        let feishu_view = controller.get_feishu_settings();
        let mcp_list = controller.list_mcp_servers();

        let mut state = SettingsCanvasState {
            active_tab: SettingsTab::from_section(snap.navigation.settings_section),
            general: GeneralSettingsForm::from_preferences(
                &prefs,
                snap.theme_mode,
                snap.motion_preference,
                tray_model.quick_bar_shortcut,
            ),
            feishu: FeishuSettingsForm::from_view(&feishu_view),
            ..SettingsCanvasState::default()
        };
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
        let feishu_secret_input = cx
            .new(|cx| InputState::new(window, cx).placeholder("留空保持现有密钥不变（绝不回显）"));

        let mobile_bark_input = cx
            .new(|cx| InputState::new(window, cx).placeholder("https://api.day.app/<key> (可选)"));
        let mobile_invite_label_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("设备标签，例如 My iPhone"));

        let mut this = Self {
            controller,
            state,
            on_shell_action,
            webhook_url_input,
            public_base_url_input,
            shortcut_input,
            mcp_id_input,
            mcp_name_input,
            mcp_command_input,
            mcp_args_input,
            mcp_url_input,
            mcp_kv_input,
            node_name_input,
            feishu_app_id_input,
            feishu_open_id_input,
            feishu_project_input,
            feishu_secret_input,
            mobile_bark_input,
            mobile_invite_label_input,
            expanded_devices: HashSet::new(),
            busy: false,
        };
        this.refresh_async_tabs(cx);
        this
    }

    pub fn sync_section(&mut self, section: SettingsSection, cx: &mut Context<Self>) {
        let next = SettingsTab::from_section(section);
        if self.state.active_tab != next {
            self.state.select_tab(next);
            self.refresh_async_tabs(cx);
            cx.notify();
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

    fn refresh_async_tabs(&mut self, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let profile_id = self.state.models.selected_profile_id.clone();

        // Reload synchronous local caches immediately
        let mcp = controller.list_mcp_servers();
        self.state.mcp.managed = mcp.managed;
        self.state.mcp.servers = mcp.servers;
        self.state.feishu = FeishuSettingsForm::from_view(&controller.get_feishu_settings());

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
                if let Ok(v) = export_res {
                    this.state.mobile_export.hydrate_export_status(&v);
                }
                if let Ok(v) = mobile_res {
                    this.state.mobile_export.hydrate_mobile_status(&v);
                }
                cx.notify();
            });
        })
        .detach();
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

        self.controller.set_theme_mode(mode);
        self.controller.set_motion_preference(motion);
        apply_mangosteen_theme(mode, motion, cx);
        self.emit_shell(SettingsShellRequest::RebindHotkey(shortcut));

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
                        this.set_feedback("模型可见性与默认配置已保存", false, cx);
                    }
                    Err(err) => this.set_feedback(err, true, cx),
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
            let _ = controller.refresh_harnesses(profile_id.as_deref()).await;
            let list_res = controller.list_models(profile_id.as_deref()).await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match list_res {
                    Ok(v) => {
                        this.state.models.hydrate_from_json(&v);
                        this.set_feedback("已刷新本机 Harness 与可用模型列表", false, cx);
                    }
                    Err(err) => this.set_feedback(err, true, cx),
                }
            });
        })
        .detach();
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
                        this.state.mcp.form = McpServerFormState::default();
                        this.state.mcp.form_open = false;
                        this.mcp_id_input
                            .update(cx, |s, cx| s.set_value("", window, cx));
                        this.mcp_name_input
                            .update(cx, |s, cx| s.set_value("", window, cx));
                        this.mcp_command_input
                            .update(cx, |s, cx| s.set_value("", window, cx));
                        this.mcp_args_input
                            .update(cx, |s, cx| s.set_value("", window, cx));
                        this.mcp_url_input
                            .update(cx, |s, cx| s.set_value("", window, cx));
                        this.mcp_kv_input
                            .update(cx, |s, cx| s.set_value("", window, cx));
                        this.set_feedback("MCP 服务器配置已保存并同步", false, cx);
                    }
                    Err(err) => this.set_feedback(err, true, cx),
                }
            });
        })
        .detach();
    }

    fn probe_mcp_server(&mut self, server_id: String, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        cx.spawn(async move |this, cx| {
            let res = controller.test_mcp_server(None, &server_id).await;
            let _ = this.update(cx, |this, cx| {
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
        let controller = Arc::clone(&self.controller);
        cx.spawn(async move |this, cx| {
            let res = controller.delete_mcp_server(&server_id).await;
            let _ = this.update(cx, |this, cx| match res {
                Ok(list) => {
                    this.state.mcp.servers = list.servers;
                    this.set_feedback("已移除 MCP 服务器", false, cx);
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
                if let Ok(v) = nodes_res {
                    this.state.nodes.hydrate_from_json(&v);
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
        let controller = Arc::clone(&self.controller);
        cx.spawn(async move |this, cx| {
            let res = controller.delete_node(None, &node_id).await;
            let nodes_res = controller.list_nodes(None).await;
            let _ = this.update(cx, |this, cx| {
                if let Ok(v) = nodes_res {
                    this.state.nodes.hydrate_from_json(&v);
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
                    Ok(_) => this.set_feedback("Bark 推送配置已保存", false, cx),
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
        let theme = cx.theme();
        let border = theme.border;
        let muted = theme.muted_foreground;
        let card_bg = theme.secondary;

        v_flex()
            .gap_4()
            .child(
                v_flex()
                    .p_4()
                    .rounded_lg()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .gap_3()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("外观与减弱动效"),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .items_center()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .w(px(110.0))
                                    .child("主题外观"),
                            )
                            .children(
                                [
                                    (MangosteenThemeMode::Light, "Plum Light"),
                                    (MangosteenThemeMode::Dark, "Plum Dark"),
                                    (MangosteenThemeMode::System, "跟随系统"),
                                ]
                                .into_iter()
                                .map(|(mode, label)| {
                                    let selected = self.state.general.theme_mode == mode;
                                    Button::new(SharedString::from(format!("theme-{label}")))
                                        .xsmall()
                                        .when(selected, |b| b.primary())
                                        .when(!selected, |b| b.outline())
                                        .label(label)
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.state.general.theme_mode = mode;
                                            this.controller.set_theme_mode(mode);
                                            apply_mangosteen_theme(
                                                mode,
                                                this.state.general.motion_preference,
                                                cx,
                                            );
                                            cx.notify();
                                        }))
                                }),
                            ),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .items_center()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .w(px(110.0))
                                    .child("动效偏好"),
                            )
                            .children(
                                [
                                    (MotionPreference::Full, "完整动效"),
                                    (MotionPreference::Reduced, "减弱动效 (0ms)"),
                                ]
                                .into_iter()
                                .map(|(pref, label)| {
                                    let selected = self.state.general.motion_preference == pref;
                                    Button::new(SharedString::from(format!("motion-{label}")))
                                        .xsmall()
                                        .when(selected, |b| b.primary())
                                        .when(!selected, |b| b.outline())
                                        .label(label)
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.state.general.motion_preference = pref;
                                            this.controller.set_motion_preference(pref);
                                            apply_mangosteen_theme(
                                                this.state.general.theme_mode,
                                                pref,
                                                cx,
                                            );
                                            cx.notify();
                                        }))
                                }),
                            ),
                    ),
            )
            .child(
                v_flex()
                    .p_4()
                    .rounded_lg()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .gap_3()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("语言、通知与全局快捷键"),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .items_center()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .w(px(110.0))
                                    .child("输出语言"),
                            )
                            .children(OUTPUT_LANGUAGE_OPTIONS.iter().map(|&(code, label)| {
                                let selected = self.state.general.output_language == code;
                                Button::new(SharedString::from(format!("lang-{code}")))
                                    .xsmall()
                                    .when(selected, |b| b.primary())
                                    .when(!selected, |b| b.outline())
                                    .label(label)
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.state.general.output_language = code.to_string();
                                        cx.notify();
                                    }))
                            })),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .items_center()
                            .flex_wrap()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .w(px(110.0))
                                    .child("默认通用对话设备"),
                            )
                            .child({
                                let selected =
                                    self.state.general.default_general_profile_id.is_none();
                                Button::new("default-gen-auto")
                                    .xsmall()
                                    .when(selected, |b| b.primary())
                                    .when(!selected, |b| b.outline())
                                    .label("自动（优先本机）")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.state.general.default_general_profile_id = None;
                                        cx.notify();
                                    }))
                            })
                            .children(self.controller.list_profiles().into_iter().enumerate().map(
                                |(ix, prof)| {
                                    let pid = prof.id.clone();
                                    let selected =
                                        self.state.general.default_general_profile_id.as_deref()
                                            == Some(pid.as_str());
                                    Button::new(("default-gen-prof", ix))
                                        .xsmall()
                                        .when(selected, |b| b.primary())
                                        .when(!selected, |b| b.outline())
                                        .label(prof.name)
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.state.general.default_general_profile_id =
                                                Some(pid.clone());
                                            cx.notify();
                                        }))
                                },
                            )),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .items_center()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .w(px(110.0))
                                    .child("桌面通知"),
                            )
                            .child(
                                Button::new("toggle-notifications")
                                    .xsmall()
                                    .when(self.state.general.notifications_enabled, |b| b.primary())
                                    .when(!self.state.general.notifications_enabled, |b| {
                                        b.outline()
                                    })
                                    .label(if self.state.general.notifications_enabled {
                                        "已开启桌面通知"
                                    } else {
                                        "已静音"
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.state.general.notifications_enabled =
                                            !this.state.general.notifications_enabled;
                                        cx.notify();
                                    })),
                            ),
                    )
                    .child(
                        v_flex()
                            .gap_1()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .child("QuickBar 全局快捷键 (例如 CommandOrControl+Shift+M)"),
                            )
                            .child(Input::new(&self.shortcut_input).small()),
                    ),
            )
            .child(
                v_flex()
                    .p_4()
                    .rounded_lg()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .gap_3()
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child("事件 Webhook 通知"),
                            )
                            .child(
                                Button::new("toggle-webhook")
                                    .xsmall()
                                    .when(self.state.general.webhook_enabled, |b| b.primary())
                                    .when(!self.state.general.webhook_enabled, |b| b.outline())
                                    .label(if self.state.general.webhook_enabled {
                                        "已启用"
                                    } else {
                                        "未启用"
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.state.general.webhook_enabled =
                                            !this.state.general.webhook_enabled;
                                        cx.notify();
                                    })),
                            ),
                    )
                    .child(
                        v_flex()
                            .gap_1()
                            .child(div().text_xs().text_color(muted).child("Webhook URL"))
                            .child(Input::new(&self.webhook_url_input).small()),
                    )
                    .child(
                        v_flex()
                            .gap_1()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .child("对外访问基地址 Public Base URL（用于构造直达链接）"),
                            )
                            .child(Input::new(&self.public_base_url_input).small()),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(
                                Button::new("test-webhook-btn")
                                    .small()
                                    .outline()
                                    .disabled(self.busy)
                                    .label("发送测试 Webhook")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.test_webhook(cx);
                                    })),
                            )
                            .child(
                                Button::new("save-general-btn")
                                    .small()
                                    .primary()
                                    .disabled(self.busy)
                                    .label("保存通用设置")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.save_general_settings(cx);
                                    })),
                            ),
                    ),
            )
    }

    fn render_connections_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let muted = theme.muted_foreground;
        let card_bg = theme.secondary;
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
                            .child(format!("已配置设备 ({})", profiles.len())),
                    )
                    .child(
                        Button::new("settings-add-device-btn")
                            .small()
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
                let pid_expand = p.id.clone();
                let pid_restart = p.id.clone();
                let pid_upgrade = p.id.clone();
                let pid_term_on = p.id.clone();
                let pid_term_off = p.id.clone();
                let pid_keepalive = p.id.clone();
                let is_local = p.is_in_process_local;
                let is_wsl = matches!(p.kind, mgs_client::profiles::HubProfileKind::LocalWsl)
                    || p.wsl_distro.is_some();
                let keepalive_on = p.wsl_keepalive_enabled;
                let joined = p.include_in_workspace;
                let online = p.connection_status == ConnectionStatus::Online;
                let expanded = self.expanded_devices.contains(&p.id);
                let op_state = self.controller.device_op_state(&p.id);
                let runtime_short = p
                    .runtime_id
                    .as_deref()
                    .or(p.observed_runtime_id.as_deref())
                    .map(|rid| rid.chars().take(8).collect::<String>())
                    .unwrap_or_else(|| "未识别".to_string());

                v_flex()
                    .p_3()
                    .rounded_lg()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .gap_2()
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .gap_2()
                            .child(
                                v_flex()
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
                                                    .child(p.name.clone()),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(if online {
                                                        theme.success
                                                    } else {
                                                        muted
                                                    })
                                                    .child(if online {
                                                        "在线"
                                                    } else {
                                                        "离线"
                                                    }),
                                            )
                                            .when(is_local, |r| {
                                                r.child(div().text_xs().text_color(muted).child(
                                                    format!(
                                                        "v{} · 随桌面端同步",
                                                        env!("CARGO_PKG_VERSION")
                                                    ),
                                                ))
                                            })
                                            .when(is_wsl && keepalive_on, |r| {
                                                r.child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(theme.success)
                                                        .child("保活已开"),
                                                )
                                            }),
                                    )
                                    .child(div().text_xs().text_color(muted).child(p.url.clone())),
                            )
                            .child(
                                h_flex()
                                    .gap_1()
                                    .child(
                                        Button::new(SharedString::from(format!(
                                            "conn-expand-{}",
                                            p.id
                                        )))
                                        .xsmall()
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
                                        .xsmall()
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
                                        .xsmall()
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
                                            .xsmall()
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
                                        .child(
                                            Button::new(SharedString::from(format!(
                                                "conn-del-{}",
                                                p.id
                                            )))
                                            .xsmall()
                                            .ghost()
                                            .label("删除")
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                let ctrl = Arc::clone(&this.controller);
                                                let pid = pid_del.clone();
                                                cx.spawn(async move |this, cx| {
                                                    let res = ctrl.delete_profile(&pid).await;
                                                    let _ = this.update(cx, |this, cx| match res {
                                                        Ok(_) => this.set_feedback(
                                                            "已删除设备配置",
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
                                    }),
                            ),
                    )
                    .when(expanded, |card| {
                        card.child(
                            v_flex()
                                .pt_2()
                                .border_t_1()
                                .border_color(border)
                                .gap_2()
                                .child(div().text_xs().text_color(muted).child(format!(
                                    "Runtime ID: {} · 类型: {:?}",
                                    runtime_short, p.kind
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
                                            .xsmall()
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
                                                .xsmall()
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
                                                .xsmall()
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
                                            .xsmall()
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
                                            .xsmall()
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
                                    d.child(div().text_xs().text_color(theme.success).child(st))
                                })
                                .when_some(op_state.error.clone(), |d, err| {
                                    d.child(div().text_xs().text_color(theme.danger).child(err))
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
                                            .rounded_md()
                                            .bg(theme.background)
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
        let theme = cx.theme();
        let border = theme.border;
        let muted = theme.muted_foreground;
        let card_bg = theme.secondary;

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
                            .child("Harness 发现与模型可见性"),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(
                                Button::new("models-refresh-btn")
                                    .small()
                                    .outline()
                                    .disabled(self.busy)
                                    .label("重新探测 Harness")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.refresh_harnesses(cx);
                                    })),
                            )
                            .child(
                                Button::new("models-save-btn")
                                    .small()
                                    .primary()
                                    .disabled(self.busy || !self.state.models.dirty)
                                    .label("保存模型设置")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.save_models_visibility(cx);
                                    })),
                            ),
                    ),
            )
            .when(self.state.models.harnesses.is_empty(), |col| {
                col.child(
                    div()
                        .p_4()
                        .rounded_lg()
                        .border_1()
                        .border_color(border)
                        .text_xs()
                        .text_color(muted)
                        .child("暂未探测到可用 CLI Harness，点击上方「重新探测 Harness」刷新。"),
                )
            })
            .children(self.state.models.harnesses.iter().map(|h| {
                let h_id = h.harness_id.clone();
                v_flex()
                    .p_3()
                    .rounded_lg()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .gap_2()
                    .child(
                        h_flex()
                            .justify_between()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(format!(
                                        "{} {}",
                                        h.display_name,
                                        h.version
                                            .as_deref()
                                            .map(|v| format!("({v})"))
                                            .unwrap_or_default()
                                    )),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(if h.available { theme.success } else { muted })
                                    .child(if h.available { "可用" } else { "未安装" }),
                            ),
                    )
                    .children(h.models.iter().map(|m| {
                        let hid = h_id.clone();
                        let mid = m.id.clone();
                        let hid_def = h_id.clone();
                        let mid_def = m.id.clone();
                        let is_default = h.default_model.as_deref() == Some(m.id.as_str());
                        h_flex()
                            .justify_between()
                            .items_center()
                            .py_1()
                            .border_t_1()
                            .border_color(border)
                            .child(div().text_xs().child(format!("{} ({})", m.label, m.id)))
                            .child(
                                h_flex()
                                    .gap_1()
                                    .child(
                                        Button::new(SharedString::from(format!(
                                            "model-def-{}-{}",
                                            h_id, m.id
                                        )))
                                        .xsmall()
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
                                        .xsmall()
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
        let theme = cx.theme();
        let border = theme.border;
        let muted = theme.muted_foreground;
        let card_bg = theme.secondary;
        let is_stdio = self.state.mcp.form.transport == McpTransportKind::Stdio;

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
                            .child(format!("MCP 服务器 ({})", self.state.mcp.servers.len())),
                    )
                    .child(
                        Button::new("mcp-new-btn")
                            .small()
                            .primary()
                            .label(if self.state.mcp.form_open {
                                "收起表单"
                            } else {
                                "+ 新增 MCP 服务器"
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.mcp.form_open = !this.state.mcp.form_open;
                                cx.notify();
                            })),
                    ),
            )
            .when(self.state.mcp.form_open, |col| {
                col.child(
                    v_flex()
                        .p_4()
                        .rounded_lg()
                        .bg(card_bg)
                        .border_1()
                        .border_color(border)
                        .gap_2()
                        .child(
                            h_flex().gap_2().children(
                                [
                                    (McpTransportKind::Stdio, "stdio"),
                                    (McpTransportKind::Http, "HTTP"),
                                    (McpTransportKind::Sse, "SSE"),
                                ]
                                .into_iter()
                                .map(|(kind, label)| {
                                    let active = self.state.mcp.form.transport == kind;
                                    Button::new(SharedString::from(format!("mcp-t-{label}")))
                                        .xsmall()
                                        .when(active, |b| b.primary())
                                        .when(!active, |b| b.outline())
                                        .label(label)
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.state.mcp.form.transport = kind;
                                            cx.notify();
                                        }))
                                }),
                            ),
                        )
                        .child(Input::new(&self.mcp_id_input).small())
                        .child(Input::new(&self.mcp_name_input).small())
                        .when(is_stdio, |f| {
                            f.child(Input::new(&self.mcp_command_input).small())
                                .child(Input::new(&self.mcp_args_input).small())
                        })
                        .when(!is_stdio, |f| {
                            f.child(Input::new(&self.mcp_url_input).small())
                        })
                        .child(Textarea::new(&self.mcp_kv_input))
                        .child(
                            h_flex().justify_end().gap_2().child(
                                Button::new("mcp-save-btn")
                                    .small()
                                    .primary()
                                    .disabled(self.busy)
                                    .label("保存 MCP 服务器")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.save_mcp_server(window, cx);
                                    })),
                            ),
                        ),
                )
            })
            .children(self.state.mcp.servers.iter().map(|srv| {
                let id_probe = srv.id.clone();
                let id_del = srv.id.clone();
                let probe = self.state.mcp.probe_results.get(&srv.id);

                h_flex()
                    .p_3()
                    .rounded_lg()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .justify_between()
                    .items_center()
                    .child(
                        v_flex()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(format!("{} ({})", srv.name, srv.transport)),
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
                                            theme.success
                                        } else {
                                            theme.danger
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
                            .child(
                                Button::new(SharedString::from(format!("mcp-probe-{}", srv.id)))
                                    .xsmall()
                                    .outline()
                                    .label("探测")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.probe_mcp_server(id_probe.clone(), cx);
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("mcp-del-{}", srv.id)))
                                    .xsmall()
                                    .ghost()
                                    .label("删除")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.delete_mcp_server(id_del.clone(), cx);
                                    })),
                            ),
                    )
            }))
    }

    fn render_nodes_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let muted = theme.muted_foreground;
        let card_bg = theme.secondary;

        v_flex()
            .gap_3()
            .child(
                v_flex()
                    .p_4()
                    .rounded_lg()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .gap_2()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("签发远端节点接入令牌"),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(
                                div()
                                    .flex_1()
                                    .child(Input::new(&self.node_name_input).small()),
                            )
                            .child(
                                Button::new("node-create-token-btn")
                                    .small()
                                    .primary()
                                    .disabled(self.busy)
                                    .label("生成接入令牌")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.create_node_token(cx);
                                    })),
                            ),
                    )
                    .when_some(
                        self.state.nodes.latest_enrollment_token.clone(),
                        |col, tok| {
                            col.child(
                                div()
                                    .p_2()
                                    .rounded_md()
                                    .border_1()
                                    .border_color(border)
                                    .text_xs()
                                    .child(format!("最新令牌：{tok}")),
                            )
                        },
                    ),
            )
            .children(self.state.nodes.nodes.iter().map(|node| {
                let nid = node.node_id.clone();
                h_flex()
                    .p_3()
                    .rounded_lg()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .justify_between()
                    .items_center()
                    .child(
                        v_flex()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(format!(
                                        "{} {}",
                                        node.name,
                                        if node.is_local { "(本机)" } else { "" }
                                    )),
                            )
                            .child(div().text_xs().text_color(muted).child(format!(
                                "ID: {} · {} · {} 个项目",
                                node.node_id,
                                if node.online { "在线" } else { "离线" },
                                node.project_count
                            ))),
                    )
                    .when(!node.is_local, |row| {
                        row.child(
                            Button::new(SharedString::from(format!("node-del-{}", node.node_id)))
                                .xsmall()
                                .ghost()
                                .label("移除")
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.remove_node(nid.clone(), cx);
                                })),
                        )
                    })
            }))
    }

    fn render_feishu_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let muted = theme.muted_foreground;
        let card_bg = theme.secondary;
        let ro = self.state.feishu.is_read_only();

        v_flex().gap_3().child(
            v_flex()
                .p_4()
                .rounded_lg()
                .bg(card_bg)
                .border_1()
                .border_color(border)
                .gap_3()
                .child(
                    h_flex()
                        .justify_between()
                        .items_center()
                        .child(
                            div()
                                .text_sm()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(format!(
                                    "飞书长连接机器人 · {}",
                                    self.state.feishu.state_label()
                                )),
                        )
                        .child(
                            Button::new("feishu-toggle-enabled")
                                .xsmall()
                                .disabled(ro)
                                .when(self.state.feishu.enabled, |b| b.primary())
                                .when(!self.state.feishu.enabled, |b| b.outline())
                                .label(if self.state.feishu.enabled {
                                    "已启用"
                                } else {
                                    "未启用"
                                })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.state.feishu.enabled = !this.state.feishu.enabled;
                                    cx.notify();
                                })),
                        ),
                )
                .when(ro, |col| {
                    col.child(
                        div()
                            .text_xs()
                            .text_color(theme.warning)
                            .child("当前由 MANGOSTEEN_FEISHU_* 环境变量接管，配置处于只读模式。"),
                    )
                })
                .when_some(self.state.feishu.last_error.clone(), |col, err| {
                    col.child(div().text_xs().text_color(theme.danger).child(err))
                })
                .child(
                    v_flex()
                        .gap_1()
                        .child(div().text_xs().text_color(muted).child("App ID"))
                        .child(Input::new(&self.feishu_app_id_input).small()),
                )
                .child(
                    v_flex()
                        .gap_1()
                        .child(
                            div()
                                .text_xs()
                                .text_color(muted)
                                .child("用户 Open ID (ou_...)"),
                        )
                        .child(Input::new(&self.feishu_open_id_input).small()),
                )
                .child(
                    v_flex()
                        .gap_1()
                        .child(div().text_xs().text_color(muted).child(
                            if self.state.feishu.secret_set {
                                "App Secret（已保存至系统钥匙串 / 0o600 文件，留空不修改）"
                            } else {
                                "App Secret（尚未配置）"
                            },
                        ))
                        .child(Input::new(&self.feishu_secret_input).small()),
                )
                .child(
                    v_flex()
                        .gap_1()
                        .child(div().text_xs().text_color(muted).child("默认目标项目 ID"))
                        .child(Input::new(&self.feishu_project_input).small()),
                )
                .when_some(self.state.feishu.focus.clone(), |col, focus| {
                    col.child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .p_2()
                            .rounded_md()
                            .border_1()
                            .border_color(border)
                            .child(div().text_xs().child(format!(
                                "当前聚焦任务：{} ({}/{})",
                                focus.title, focus.project_id, focus.task_id
                            )))
                            .child(
                                Button::new("feishu-clear-focus")
                                    .xsmall()
                                    .ghost()
                                    .label("清除聚焦")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        match this.controller.clear_feishu_focus(None) {
                                            Ok(()) => {
                                                this.state.feishu.focus = None;
                                                this.set_feedback("已清除飞书任务聚焦", false, cx);
                                            }
                                            Err(err) => this.set_feedback(err, true, cx),
                                        }
                                    })),
                            ),
                    )
                })
                .child(
                    h_flex()
                        .gap_2()
                        .child(
                            Button::new("feishu-test-btn")
                                .small()
                                .outline()
                                .disabled(self.busy)
                                .label("发送测试消息")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.test_feishu(cx);
                                })),
                        )
                        .child(
                            Button::new("feishu-save-btn")
                                .small()
                                .primary()
                                .disabled(self.busy || ro)
                                .label("保存飞书配置")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.save_feishu(window, cx);
                                })),
                        ),
                ),
        )
    }

    fn render_mobile_export_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let muted = theme.muted_foreground;
        let card_bg = theme.secondary;
        let me = &self.state.mobile_export;

        v_flex().gap_3().child(
            v_flex()
                .p_4()
                .rounded_lg()
                .bg(card_bg)
                .border_1()
                .border_color(border)
                .gap_2()
                .child(
                    div()
                        .text_sm()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child("iOS 端到端加密配对与 Bark 推送"),
                )
                .child(div().text_xs().text_color(muted).child(format!(
                    "出站共享状态：{} · 已配对 iOS 设备：{} 台",
                    if me.export_connected {
                        "已连接"
                    } else if me.export_enabled {
                        "已启用"
                    } else {
                        "未启用"
                    },
                    me.pairing.paired_devices.len()
                )))
                .child(
                    h_flex()
                        .gap_2()
                        .child(
                            div()
                                .flex_1()
                                .child(Input::new(&self.mobile_invite_label_input).small()),
                        )
                        .child(
                            Button::new("mobile-create-invite-btn")
                                .small()
                                .primary()
                                .disabled(self.busy)
                                .label("生成配对 URI")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.create_mobile_invite(cx);
                                })),
                        ),
                )
                .when_some(me.pairing.pairing_uri.clone(), |col, uri| {
                    col.child(
                        div()
                            .p_2()
                            .rounded_md()
                            .border_1()
                            .border_color(border)
                            .text_xs()
                            .child(format!("配对 URI：{uri}")),
                    )
                })
                .child(
                    v_flex()
                        .gap_1()
                        .child(div().text_xs().text_color(muted).child("Bark 推送服务地址"))
                        .child(
                            h_flex()
                                .gap_2()
                                .child(
                                    div()
                                        .flex_1()
                                        .child(Input::new(&self.mobile_bark_input).small()),
                                )
                                .child(
                                    Button::new("mobile-bark-save-btn")
                                        .small()
                                        .primary()
                                        .disabled(self.busy)
                                        .label("保存 Bark")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.save_mobile_bark_url(cx);
                                        })),
                                )
                                .child(
                                    Button::new("mobile-bark-test-btn")
                                        .small()
                                        .outline()
                                        .disabled(self.busy)
                                        .label("测试推送")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.test_mobile_bark(cx);
                                        })),
                                ),
                        ),
                )
                .child(
                    h_flex().gap_2().child(
                        Button::new("mobile-open-dialog-btn")
                            .small()
                            .outline()
                            .label("打开高级共享与 SAS 审批窗口")
                            .on_click(cx.listener(|this, _, _, _| {
                                let pid = this.controller.local_profile_id().to_string();
                                this.emit_shell(SettingsShellRequest::OpenMobileExport(pid));
                            })),
                    ),
                ),
        )
    }

    fn render_about_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let muted = theme.muted_foreground;
        let card_bg = theme.secondary;

        v_flex()
            .p_4()
            .rounded_lg()
            .bg(card_bg)
            .border_1()
            .border_color(border)
            .gap_2()
            .child(
                div()
                    .text_base()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("Mangosteen Desktop (Native GPUI)"),
            )
            .child(
                div()
                    .text_xs()
                    .text_color(muted)
                    .child(format!("版本：v{}", env!("CARGO_PKG_VERSION"))),
            )
            .child(div().text_xs().text_color(muted).child(format!(
                "本机内嵌 Hub Runtime ID：{}",
                self.controller.local_runtime_id()
            )))
            .child(div().text_xs().text_color(muted).child(
                "纯 Rust 零网络跳内嵌 Hub + SQLite WAL 缓存 + 120Hz GPU Terminal + 懒加载 HtmlSandboxPreview。",
            ))
    }
}

impl Render for SettingsCanvas {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let bg = p.surface_paper.to_hsla();
        let rail_bg = p.surface_sunken.to_hsla();
        let border = p.border.to_hsla();
        let text_primary = p.text_primary.to_hsla();
        let text_secondary = p.text_secondary.to_hsla();
        let text_tertiary = p.text_tertiary.to_hsla();
        let brand = p.brand.to_hsla();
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
            // Airy Settings Navigation Rail with Lucide icons
            .child(
                v_flex()
                    .w(px(220.0))
                    .h_full()
                    .bg(rail_bg)
                    .border_r_1()
                    .border_color(border)
                    .p_3()
                    .gap_1()
                    .child(
                        h_flex()
                            .h(px(36.0))
                            .px_1p5()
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
                                    .cursor_pointer()
                                    .h(px(24.0))
                                    .px_2()
                                    .gap_1()
                                    .rounded_md()
                                    .items_center()
                                    .hover(move |s| s.bg(accent))
                                    .on_click(cx.listener(|this, _, _, _| {
                                        this.emit_shell(SettingsShellRequest::CloseSettings);
                                    }))
                                    .child(lucide(LucideIcon::ArrowLeft, 12.5, text_secondary))
                                    .child(
                                        div().text_xs().text_color(text_secondary).child("返回"),
                                    ),
                            ),
                    )
                    .children(SettingsTab::ALL.iter().copied().map(|tab| {
                        let selected = self.state.active_tab == tab;
                        h_flex()
                            .id(SharedString::from(format!("settings-tab-{tab:?}")))
                            .cursor_pointer()
                            .h(px(32.0))
                            .px_2()
                            .gap_2()
                            .rounded_lg()
                            .items_center()
                            .bg(if selected {
                                accent
                            } else {
                                gpui_kit::transparent_black()
                            })
                            .hover(move |s| s.bg(accent))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.state.select_tab(tab);
                                this.refresh_async_tabs(cx);
                                cx.notify();
                            }))
                            .child(
                                div()
                                    .w(px(2.5))
                                    .h(px(14.0))
                                    .rounded_full()
                                    .flex_shrink_0()
                                    .bg(if selected {
                                        brand
                                    } else {
                                        gpui_kit::transparent_black()
                                    }),
                            )
                            .child(lucide(
                                tab_icon(tab),
                                14.0,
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
                                col.child(
                                    div()
                                        .px_3p5()
                                        .py_2()
                                        .rounded_xl()
                                        .bg(if is_err {
                                            p.danger.soft.to_hsla()
                                        } else {
                                            p.success.soft.to_hsla()
                                        })
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(if is_err {
                                            p.danger.text.to_hsla()
                                        } else {
                                            p.success.text.to_hsla()
                                        })
                                        .child(msg),
                                )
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
