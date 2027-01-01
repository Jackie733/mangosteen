//! GPUI modal overlay dialogs:
//! - `GlobalSearchDialog` (`Cmd/Ctrl+K` across devices, projects, tasks & quick actions)
//! - `AddDeviceDialog` (Local / WSL2 / SSH / Direct HTTP + live streaming `ProvisionLog`)
//! - `EditDeviceDialog` (edit profile name/URL/password/workspace inclusion)
//! - `MobileExportDialog` (iOS Pairing URI + SAS approval + paired devices list/revoke + Outbound Relay)

use std::sync::Arc;

use gpui_kit::assets::IconName as LucideIcon;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{ActiveTheme as _, Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use mgs_client::events::ProvisionLogEvent;
use mgs_client::registry::MobileExportStatus;
use serde_json::json;

use crate::state::{DesktopAppController, HubProfileView, SearchResultItem};
use crate::theme::ui_kit::{
    IconSize, current_tokens, floating_shadows, icon, kbd_chip, native_list_row,
    recessed_segment_item, recessed_segment_track,
};

use super::viewmodel::{
    AddDeviceFormState, AddDeviceTab, EditDeviceFormState, GlobalQuickAction, GlobalSearchEntry,
    GlobalSearchState, MobileExportTab, MobilePairingState, OutboundRelayFormState,
    ProvisionLogBuffer, ValidatedAddDeviceAction, parse_mobile_status_json,
    validate_add_device_form,
};

// =============================================================================
// GlobalSearchDialog (`Cmd/Ctrl+K`)
// =============================================================================

#[derive(Debug, Clone)]
pub enum GlobalSearchEvent {
    Close,
    SelectResult(Box<SearchResultItem>),
    RunAction(GlobalQuickAction),
}

pub struct GlobalSearchDialog {
    controller: Arc<DesktopAppController>,
    query_input: Entity<InputState>,
    state: GlobalSearchState,
    _sub: Subscription,
}

impl EventEmitter<GlobalSearchEvent> for GlobalSearchDialog {}

impl GlobalSearchDialog {
    pub fn new(
        controller: Arc<DesktopAppController>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let query_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("搜索设备、项目、任务或输入快捷命令… (Esc 关闭)")
        });
        let sub = cx.subscribe_in(
            &query_input,
            window,
            |this, state, ev: &InputEvent, _window, cx| match ev {
                InputEvent::Change => {
                    let q = state.read(cx).value().to_string();
                    let hits = this.controller.search_global(&q);
                    this.state.update_query(q, hits);
                    cx.notify();
                }
                InputEvent::PressEnter { .. } => {
                    this.activate_selected(cx);
                }
                _ => {}
            },
        );

        let mut st = GlobalSearchState::default();
        let initial_hits = controller.search_global("");
        st.update_query("", initial_hits);

        Self {
            controller,
            query_input,
            state: st,
            _sub: sub,
        }
    }

    pub fn reset_and_refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.query_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        let hits = self.controller.search_global("");
        self.state.update_query("", hits);
        self.state.selected_index = 0;
        cx.notify();
    }

    fn activate_selected(&mut self, cx: &mut Context<Self>) {
        let Some(entry) = self.state.selected().cloned() else {
            return;
        };
        match entry {
            GlobalSearchEntry::Result(item) => cx.emit(GlobalSearchEvent::SelectResult(item)),
            GlobalSearchEntry::Action(act) => cx.emit(GlobalSearchEvent::RunAction(act)),
        }
    }
}

impl Render for GlobalSearchDialog {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = current_tokens(cx);
        let p = tokens.palette;
        let is_dark = tokens.mode.is_dark();
        let surface = p.surface_floating.to_hsla();
        let border = p.border.to_hsla();
        let border_strong = p.border_strong.to_hsla();
        let text_tertiary = p.text_tertiary.to_hsla();

        v_flex()
            .w(px(600.0))
            .max_h(px(480.0))
            .bg(surface)
            .border_1()
            .border_color(border_strong)
            .rounded(px(16.0))
            .shadow(floating_shadows(is_dark))
            .overflow_hidden()
            // Spotlight-grade borderless search header (zero nested input box)
            .child(
                h_flex()
                    .h(px(48.0))
                    .px_4()
                    .gap_2p5()
                    .items_center()
                    .border_b_1()
                    .border_color(border)
                    .child(icon(LucideIcon::Search, IconSize::Md, text_tertiary))
                    .child(
                        div().flex_1().min_w_0().child(
                            Input::new(&self.query_input)
                                .appearance(false)
                                .bordered(false),
                        ),
                    )
                    .child(
                        div()
                            .id("global-search-close")
                            .on_click(cx.listener(|_, _, _, cx| {
                                cx.emit(GlobalSearchEvent::Close);
                            }))
                            .child(kbd_chip("Esc", &tokens)),
                    ),
            )
            .child(
                div().flex_1().min_h_0().w_full().p_2().child(
                    uniform_list(
                        "global-search-results",
                        self.state.entries.len(),
                        cx.processor(move |this, range: std::ops::Range<usize>, _window, cx| {
                            let tokens = current_tokens(cx);
                            let p = tokens.palette;
                            let text_primary = p.text_primary.to_hsla();
                            let text_tertiary = p.text_tertiary.to_hsla();
                            let brand_text = p.brand_text.to_hsla();
                            let mut rows = Vec::with_capacity(range.len());
                            for idx in range {
                                let Some(entry) = this.state.entries.get(idx) else {
                                    continue;
                                };
                                let selected = idx == this.state.selected_index;
                                let entry_clone = entry.clone();
                                let (icon_name, title, subtitle) = match entry {
                                    GlobalSearchEntry::Result(item) => {
                                        let icon_kind = match item.kind.as_str() {
                                            "device" => LucideIcon::Server,
                                            "project" => LucideIcon::FolderGit2,
                                            _ => LucideIcon::MessageSquare,
                                        };
                                        (icon_kind, item.title.clone(), item.subtitle.clone())
                                    }
                                    GlobalSearchEntry::Action(act) => (
                                        LucideIcon::Zap,
                                        act.label().to_string(),
                                        "快捷操作".to_string(),
                                    ),
                                };
                                rows.push(
                                    native_list_row(
                                        SharedString::from(format!("gsearch-row-{idx}")),
                                        36.0,
                                        selected,
                                        &tokens,
                                    )
                                    .justify_between()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.state.selected_index = idx;
                                        match entry_clone.clone() {
                                            GlobalSearchEntry::Result(item) => {
                                                cx.emit(GlobalSearchEvent::SelectResult(item))
                                            }
                                            GlobalSearchEntry::Action(act) => {
                                                cx.emit(GlobalSearchEvent::RunAction(act))
                                            }
                                        }
                                    }))
                                    .child(
                                        h_flex()
                                            .gap_2()
                                            .items_center()
                                            .min_w_0()
                                            .flex_1()
                                            .child(icon(
                                                icon_name,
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
                                                    .text_color(text_primary)
                                                    .truncate()
                                                    .child(title),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .max_w(px(230.0))
                                            .flex_shrink_0()
                                            .text_xs()
                                            .text_color(text_tertiary)
                                            .truncate()
                                            .child(subtitle),
                                    )
                                    .into_any_element(),
                                );
                            }
                            rows
                        }),
                    )
                    .size_full(),
                ),
            )
            // Quiet keyboard navigation footer
            .child(
                h_flex()
                    .h(px(34.0))
                    .px_4()
                    .bg(p.surface_sunken.to_hsla())
                    .border_t_1()
                    .border_color(border)
                    .justify_between()
                    .items_center()
                    .child(
                        h_flex()
                            .gap_3()
                            .items_center()
                            .child(div().text_xs().text_color(text_tertiary).child("↵ 打开"))
                            .child(div().text_xs().text_color(text_tertiary).child("Esc 关闭")),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(text_tertiary)
                            .child("Mangosteen"),
                    ),
            )
    }
}

// =============================================================================
// AddDeviceDialog (Local / WSL / SSH / Direct HTTP + Live Streaming ProvisionLog)
// =============================================================================

#[derive(Debug, Clone)]
pub enum AddDeviceEvent {
    Close,
    Completed,
}

pub struct AddDeviceDialog {
    controller: Arc<DesktopAppController>,
    form: AddDeviceFormState,
    logs: ProvisionLogBuffer,
    error: Option<String>,
    local_port_input: Entity<InputState>,
    wsl_distro_input: Entity<InputState>,
    wsl_port_input: Entity<InputState>,
    ssh_target_input: Entity<InputState>,
    ssh_name_input: Entity<InputState>,
    ssh_port_input: Entity<InputState>,
    manual_name_input: Entity<InputState>,
    manual_url_input: Entity<InputState>,
    manual_password_input: Entity<InputState>,
}

impl EventEmitter<AddDeviceEvent> for AddDeviceDialog {}

impl AddDeviceDialog {
    pub fn new(
        controller: Arc<DesktopAppController>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let default_port = mgs_client::profiles::default_local_hub_port().to_string();
        let form = AddDeviceFormState {
            local_port: default_port.clone(),
            ..AddDeviceFormState::default()
        };
        let local_port_input = cx.new(|cx| {
            let mut s = InputState::new(window, cx).placeholder("4318");
            s.set_value(default_port, window, cx);
            s
        });
        let wsl_distro_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("例如 Ubuntu-24.04"));
        let wsl_port_input = cx.new(|cx| {
            let mut s = InputState::new(window, cx).placeholder("4318");
            s.set_value("4318", window, cx);
            s
        });
        let ssh_target_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("例如 ubuntu-dev 或 user@host"));
        let ssh_name_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("设备显示名称（可选）"));
        let ssh_port_input = cx.new(|cx| {
            let mut s = InputState::new(window, cx).placeholder("4318");
            s.set_value("4318", window, cx);
            s
        });
        let manual_name_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("例如 办公室主机"));
        let manual_url_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("http://192.168.1.10:4318"));
        let manual_password_input = cx
            .new(|cx| InputState::new(window, cx).placeholder("访问密码（可选，存入系统钥匙串）"));

        Self {
            controller,
            form,
            logs: ProvisionLogBuffer::default(),
            error: None,
            local_port_input,
            wsl_distro_input,
            wsl_port_input,
            ssh_target_input,
            ssh_name_input,
            ssh_port_input,
            manual_name_input,
            manual_url_input,
            manual_password_input,
        }
    }

    /// Streams incoming `ClientEvent::ProvisionLog` entries live into the dialog console.
    pub fn push_provision_log(&mut self, event: ProvisionLogEvent, cx: &mut Context<Self>) {
        self.logs.push(event);
        cx.notify();
    }

    fn sync_inputs(&mut self, cx: &App) {
        self.form.local_port = self.local_port_input.read(cx).value().to_string();
        self.form.wsl_distro = self.wsl_distro_input.read(cx).value().to_string();
        self.form.wsl_port = self.wsl_port_input.read(cx).value().to_string();
        self.form.ssh_target = self.ssh_target_input.read(cx).value().to_string();
        self.form.ssh_name = self.ssh_name_input.read(cx).value().to_string();
        self.form.ssh_remote_port = self.ssh_port_input.read(cx).value().to_string();
        self.form.manual_name = self.manual_name_input.read(cx).value().to_string();
        self.form.manual_url = self.manual_url_input.read(cx).value().to_string();
        self.form.manual_password = self.manual_password_input.read(cx).value().to_string();
    }

    fn submit(&mut self, cx: &mut Context<Self>) {
        if self.logs.running {
            return;
        }
        self.sync_inputs(cx);
        let action = match validate_add_device_form(&self.form) {
            Ok(a) => a,
            Err(err) => {
                self.error = Some(err);
                cx.notify();
                return;
            }
        };

        self.error = None;
        let controller = Arc::clone(&self.controller);

        match action {
            ValidatedAddDeviceAction::ProvisionLocal { port, .. } => {
                self.logs
                    .start(format!("正在准备本机 Mangosteen 服务 (:{port})…"));
                cx.notify();
                cx.spawn(async move |this, cx| {
                    let res = controller.provision_local_hub(Some(port)).await;
                    let _ = this.update(cx, |this, cx| match res {
                        Ok(r) => {
                            this.logs.finish_ok(format!("本机服务已就绪：{}", r.url));
                            cx.emit(AddDeviceEvent::Completed);
                            cx.notify();
                        }
                        Err(err) => {
                            this.logs.finish_err(&err);
                            this.error = Some(err);
                            cx.notify();
                        }
                    });
                })
                .detach();
            }
            ValidatedAddDeviceAction::ProvisionWsl {
                distro,
                port,
                allow_download,
                ..
            } => {
                self.logs.start(format!("正在配置 WSL2 ({distro}:{port})…"));
                cx.notify();
                cx.spawn(async move |this, cx| {
                    let res = controller
                        .provision_wsl_hub(&distro, Some(port), allow_download)
                        .await;
                    let _ = this.update(cx, |this, cx| match res {
                        Ok(r) => {
                            this.logs.finish_ok(format!("WSL2 服务已就绪：{}", r.url));
                            cx.emit(AddDeviceEvent::Completed);
                            cx.notify();
                        }
                        Err(err) => {
                            this.logs.finish_err(&err);
                            this.error = Some(err);
                            cx.notify();
                        }
                    });
                })
                .detach();
            }
            ValidatedAddDeviceAction::ProvisionSsh {
                ssh_target,
                remote_port,
                use_tunnel,
                ..
            } => {
                self.logs
                    .start(format!("正在配置 SSH 远端 ({ssh_target}:{remote_port})…"));
                cx.notify();
                cx.spawn(async move |this, cx| {
                    let res = controller
                        .provision_ssh_hub(&ssh_target, Some(remote_port), use_tunnel)
                        .await;
                    let _ = this.update(cx, |this, cx| match res {
                        Ok(r) => {
                            this.logs
                                .finish_ok(format!("SSH 远端服务已就绪：{}", r.url));
                            cx.emit(AddDeviceEvent::Completed);
                            cx.notify();
                        }
                        Err(err) => {
                            this.logs.finish_err(&err);
                            this.error = Some(err);
                            cx.notify();
                        }
                    });
                })
                .detach();
            }
            ValidatedAddDeviceAction::SaveManual(input) => {
                self.logs.start("正在保存直连 HTTP 设备配置…");
                cx.notify();
                cx.spawn(async move |this, cx| {
                    let res = controller.save_profile(input).await;
                    let _ = this.update(cx, |this, cx| match res {
                        Ok(profile) => {
                            this.logs
                                .finish_ok(format!("已添加设备「{}」", profile.name));
                            cx.emit(AddDeviceEvent::Completed);
                            cx.emit(AddDeviceEvent::Close);
                        }
                        Err(err) => {
                            this.logs.finish_err(&err);
                            this.error = Some(err);
                            cx.notify();
                        }
                    });
                })
                .detach();
            }
        }
    }
}

impl Render for AddDeviceDialog {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let surface = theme.popover;
        let card_bg = theme.secondary;
        let border = theme.border;
        let muted = theme.muted_foreground;

        v_flex()
            .w(px(560.0))
            .max_h(px(640.0))
            .bg(surface)
            .border_1()
            .border_color(border)
            .rounded_2xl()
            .shadow(floating_shadows(theme.is_dark()))
            .p_5()
            .gap_3p5()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        div()
                            .text_base()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("添加设备 / 连接远程 Hub"),
                    )
                    .child(
                        Button::new("add-device-close")
                            .small()
                            .ghost()
                            .disabled(self.logs.running)
                            .label("关闭")
                            .on_click(cx.listener(|_, _, _, cx| {
                                cx.emit(AddDeviceEvent::Close);
                            })),
                    ),
            )
            .child({
                let tokens = current_tokens(cx);
                recessed_segment_track(&tokens).children(AddDeviceTab::ALL.iter().copied().map(
                    |tab| {
                        recessed_segment_item(
                            SharedString::from(format!("add-dev-tab-{tab:?}")),
                            tab.label(),
                            self.form.tab == tab,
                            &tokens,
                        )
                        .flex_1()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.form.tab = tab;
                            this.error = None;
                            cx.notify();
                        }))
                    },
                ))
            })
            .when_some(self.error.clone(), |col, err| {
                col.child(
                    div()
                        .p_2()
                        .rounded_md()
                        .border_1()
                        .border_color(theme.danger)
                        .text_xs()
                        .text_color(theme.danger)
                        .child(err),
                )
            })
            .child(match self.form.tab {
                AddDeviceTab::Local => v_flex()
                    .gap_2()
                    .child(div().text_xs().text_color(muted).child("本机服务监听端口"))
                    .child(Input::new(&self.local_port_input))
                    .into_any_element(),
                AddDeviceTab::Wsl => v_flex()
                    .gap_2()
                    .child(div().text_xs().text_color(muted).child("WSL2 发行版名称"))
                    .child(Input::new(&self.wsl_distro_input))
                    .child(div().text_xs().text_color(muted).child("WSL 服务端口"))
                    .child(Input::new(&self.wsl_port_input))
                    .into_any_element(),
                AddDeviceTab::Ssh => v_flex()
                    .gap_2()
                    .child(div().text_xs().text_color(muted).child("SSH 目标主机"))
                    .child(Input::new(&self.ssh_target_input))
                    .child(div().text_xs().text_color(muted).child("显示名称（可选）"))
                    .child(Input::new(&self.ssh_name_input))
                    .child(div().text_xs().text_color(muted).child("远端 Hub 端口"))
                    .child(Input::new(&self.ssh_port_input))
                    .into_any_element(),
                AddDeviceTab::Manual => v_flex()
                    .gap_2()
                    .child(div().text_xs().text_color(muted).child("设备显示名称"))
                    .child(Input::new(&self.manual_name_input))
                    .child(
                        div()
                            .text_xs()
                            .text_color(muted)
                            .child("服务地址 (http:// 或 https://)"),
                    )
                    .child(Input::new(&self.manual_url_input))
                    .child(div().text_xs().text_color(muted).child("访问密码（可选）"))
                    .child(Input::new(&self.manual_password_input))
                    .into_any_element(),
            })
            .when(
                self.logs.running
                    || !self.logs.lines.is_empty()
                    || self.logs.status_message.is_some(),
                |col| {
                    col.child(
                        v_flex()
                            .id("provision-log-console")
                            .max_h(px(180.0))
                            .overflow_y_scroll()
                            .p_2()
                            .rounded_md()
                            .bg(card_bg)
                            .border_1()
                            .border_color(border)
                            .gap_0p5()
                            .when_some(self.logs.status_message.clone(), |c, status| {
                                c.child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(if self.logs.is_error {
                                            theme.danger
                                        } else {
                                            theme.info
                                        })
                                        .child(status),
                                )
                            })
                            .children(self.logs.lines.iter().map(|entry| {
                                let is_err = entry.stream == "stderr";
                                div()
                                    .text_xs()
                                    .text_color(if is_err { theme.danger } else { muted })
                                    .child(entry.line.clone())
                            })),
                    )
                },
            )
            .child(
                h_flex()
                    .justify_end()
                    .gap_2()
                    .child(
                        Button::new("add-device-cancel")
                            .ghost()
                            .disabled(self.logs.running)
                            .label("取消")
                            .on_click(cx.listener(|_, _, _, cx| {
                                cx.emit(AddDeviceEvent::Close);
                            })),
                    )
                    .child(
                        Button::new("add-device-submit")
                            .primary()
                            .disabled(self.logs.running)
                            .label(if self.logs.running {
                                "执行中…"
                            } else {
                                "连接并保存"
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.submit(cx);
                            })),
                    ),
            )
    }
}

// =============================================================================
// EditDeviceDialog
// =============================================================================

#[derive(Debug, Clone)]
pub enum EditDeviceEvent {
    Close,
    Saved,
}

pub struct EditDeviceDialog {
    controller: Arc<DesktopAppController>,
    form: EditDeviceFormState,
    name_input: Entity<InputState>,
    url_input: Entity<InputState>,
    password_input: Entity<InputState>,
    busy: bool,
    error: Option<String>,
}

impl EventEmitter<EditDeviceEvent> for EditDeviceDialog {}

impl EditDeviceDialog {
    pub fn new(
        controller: Arc<DesktopAppController>,
        profile: &HubProfileView,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let form = EditDeviceFormState::from_profile(profile);
        let name_val = form.name.clone();
        let url_val = form.url.clone();
        let name_input = cx.new(|cx| {
            let mut s = InputState::new(window, cx).placeholder("设备名称");
            s.set_value(name_val, window, cx);
            s
        });
        let url_input = cx.new(|cx| {
            let mut s = InputState::new(window, cx).placeholder("http://127.0.0.1:4318");
            s.set_value(url_val, window, cx);
            s
        });
        let password_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder(if form.had_password {
                "留空保持原密码不变"
            } else {
                "访问密码（可选）"
            })
        });

        Self {
            controller,
            form,
            name_input,
            url_input,
            password_input,
            busy: false,
            error: None,
        }
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        self.form.name = self.name_input.read(cx).value().to_string();
        self.form.url = self.url_input.read(cx).value().to_string();
        self.form.password = self.password_input.read(cx).value().to_string();

        let input = match self.form.validate() {
            Ok(i) => i,
            Err(err) => {
                self.error = Some(err);
                cx.notify();
                return;
            }
        };

        let controller = Arc::clone(&self.controller);
        self.busy = true;
        self.error = None;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller.save_profile(input).await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        cx.emit(EditDeviceEvent::Saved);
                        cx.emit(EditDeviceEvent::Close);
                    }
                    Err(err) => {
                        this.error = Some(err);
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }
}

impl Render for EditDeviceDialog {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let surface = theme.popover;
        let border = theme.border;
        let muted = theme.muted_foreground;

        v_flex()
            .w(px(480.0))
            .bg(surface)
            .border_1()
            .border_color(border)
            .rounded_2xl()
            .shadow(floating_shadows(theme.is_dark()))
            .p_5()
            .gap_3p5()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        div()
                            .text_base()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(format!("编辑设备「{}」", self.form.name)),
                    )
                    .child(
                        Button::new("edit-dev-close")
                            .small()
                            .ghost()
                            .label("关闭")
                            .on_click(cx.listener(|_, _, _, cx| {
                                cx.emit(EditDeviceEvent::Close);
                            })),
                    ),
            )
            .when_some(self.error.clone(), |col, err| {
                col.child(
                    div()
                        .p_2()
                        .rounded_md()
                        .border_1()
                        .border_color(theme.danger)
                        .text_xs()
                        .text_color(theme.danger)
                        .child(err),
                )
            })
            .child(
                v_flex()
                    .gap_1p5()
                    .child(div().text_xs().text_color(muted).child("设备名称"))
                    .child(Input::new(&self.name_input)),
            )
            .child(
                v_flex()
                    .gap_1p5()
                    .child(div().text_xs().text_color(muted).child("服务地址"))
                    .child(Input::new(&self.url_input)),
            )
            .child(
                v_flex()
                    .gap_1p5()
                    .child(div().text_xs().text_color(muted).child("访问密码"))
                    .child(Input::new(&self.password_input)),
            )
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        Button::new("edit-dev-join-toggle")
                            .small()
                            .when(self.form.include_in_workspace, |b| b.primary())
                            .when(!self.form.include_in_workspace, |b| b.outline())
                            .label(if self.form.include_in_workspace {
                                "已加入工作空间"
                            } else {
                                "未加入工作空间"
                            })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.form.include_in_workspace = !this.form.include_in_workspace;
                                cx.notify();
                            })),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(
                                Button::new("edit-dev-cancel")
                                    .ghost()
                                    .label("取消")
                                    .on_click(cx.listener(|_, _, _, cx| {
                                        cx.emit(EditDeviceEvent::Close);
                                    })),
                            )
                            .child(
                                Button::new("edit-dev-save")
                                    .primary()
                                    .disabled(self.busy)
                                    .label("保存更改")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.save(cx);
                                    })),
                            ),
                    ),
            )
    }
}

// =============================================================================
// MobileExportDialog (Pairing URI + SAS Approval + Paired Devices + Outbound Relay)
// =============================================================================

#[derive(Debug, Clone)]
pub enum MobileExportEvent {
    Close,
}

pub struct MobileExportDialog {
    controller: Arc<DesktopAppController>,
    profile_id: String,
    tab: MobileExportTab,
    pairing: MobilePairingState,
    relay_form: OutboundRelayFormState,
    invite_label_input: Entity<InputState>,
    relay_hub_url_input: Entity<InputState>,
    relay_node_id_input: Entity<InputState>,
    relay_token_input: Entity<InputState>,
    busy: bool,
    feedback: Option<(String, bool)>,
}

impl EventEmitter<MobileExportEvent> for MobileExportDialog {}

impl MobileExportDialog {
    pub fn new(
        controller: Arc<DesktopAppController>,
        profile_id: String,
        status: &MobileExportStatus,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let relay_form = OutboundRelayFormState::from_status(&profile_id, status);
        let hub_url_init = relay_form.hub_url.clone();
        let node_id_init = relay_form.node_id.clone();

        let invite_label_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("设备标签，例如 My iPhone"));
        let relay_hub_url_input = cx.new(|cx| {
            let mut s = InputState::new(window, cx).placeholder("https://hub.example.com");
            if !hub_url_init.is_empty() {
                s.set_value(hub_url_init, window, cx);
            }
            s
        });
        let relay_node_id_input = cx.new(|cx| {
            let mut s = InputState::new(window, cx).placeholder("节点 ID，例如 wsl-dev");
            if !node_id_init.is_empty() {
                s.set_value(node_id_init, window, cx);
            }
            s
        });
        let relay_token_input = cx
            .new(|cx| InputState::new(window, cx).placeholder("节点令牌（仅用于写入，绝不回显）"));

        let mut this = Self {
            controller,
            profile_id,
            tab: MobileExportTab::Pairing,
            pairing: MobilePairingState::default(),
            relay_form,
            invite_label_input,
            relay_hub_url_input,
            relay_node_id_input,
            relay_token_input,
            busy: false,
            feedback: None,
        };
        this.refresh(cx);
        this
    }

    fn refresh(&mut self, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        cx.spawn(async move |this, cx| {
            let res = controller.get_mobile_status(Some(&pid)).await;
            let _ = this.update(cx, |this, cx| {
                if let Ok(val) = res {
                    this.pairing = parse_mobile_status_json(&val);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn create_invite(&mut self, cx: &mut Context<Self>) {
        let label = self.invite_label_input.read(cx).value().trim().to_string();
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let body = if label.is_empty() {
                json!({})
            } else {
                json!({ "label": label })
            };
            let res = controller.create_mobile_invite(Some(&pid), body).await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(v) => {
                        if let Some(uri) = v
                            .get("invite")
                            .and_then(|i| i.get("uri"))
                            .or_else(|| v.get("pairingUri"))
                            .or_else(|| v.get("uri"))
                            .and_then(|x| x.as_str())
                        {
                            this.pairing.pairing_uri = Some(uri.to_string());
                        }
                        this.feedback = Some(("已生成一次性配对 URI".to_string(), false));
                    }
                    Err(err) => {
                        this.feedback = Some((err, true));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn approve_invite(&mut self, invite_id: String, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller
                .approve_mobile_invite(Some(&pid), &invite_id, json!({}))
                .await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        this.feedback = Some(("已批准该 iOS 设备配对请求".to_string(), false));
                        this.refresh(cx);
                    }
                    Err(err) => {
                        this.feedback = Some((err, true));
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn reject_invite(&mut self, invite_id: String, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller
                .reject_mobile_invite(Some(&pid), &invite_id)
                .await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        this.feedback = Some(("已拒绝配对请求".to_string(), false));
                        this.refresh(cx);
                    }
                    Err(err) => {
                        this.feedback = Some((err, true));
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn revoke_client(&mut self, client_id: String, cx: &mut Context<Self>) {
        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller
                .revoke_mobile_client(Some(&pid), &client_id)
                .await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        this.feedback = Some(("已吊销设备授权".to_string(), false));
                        this.refresh(cx);
                    }
                    Err(err) => {
                        this.feedback = Some((err, true));
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn reload_outbound_export(&mut self, cx: &mut Context<Self>) {
        self.relay_form.hub_url = self.relay_hub_url_input.read(cx).value().to_string();
        self.relay_form.node_id = self.relay_node_id_input.read(cx).value().to_string();
        self.relay_form.token = self.relay_token_input.read(cx).value().to_string();

        if let Err(err) = self.relay_form.validate() {
            self.feedback = Some((err, true));
            cx.notify();
            return;
        }
        let hub_url = self.relay_form.hub_url.trim().to_string();
        let node_id = self.relay_form.node_id.trim().to_string();
        let token = self.relay_form.token.trim().to_string();
        self.relay_form.clear_sensitive();

        let controller = Arc::clone(&self.controller);
        let pid = self.profile_id.clone();
        self.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = controller
                .save_and_reload_node_export(Some(&pid), &hub_url, &node_id, &token)
                .await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        this.feedback = Some(("出站共享配置已保存并重新加载".to_string(), false));
                    }
                    Err(err) => {
                        this.feedback = Some((err, true));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }
}

impl Render for MobileExportDialog {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let surface = theme.popover;
        let card_bg = theme.secondary;
        let border = theme.border;
        let muted = theme.muted_foreground;

        v_flex()
            .w(px(540.0))
            .max_h(px(620.0))
            .bg(surface)
            .border_1()
            .border_color(border)
            .rounded_2xl()
            .shadow(floating_shadows(theme.is_dark()))
            .p_5()
            .gap_3p5()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        div()
                            .text_base()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("移动端共享与 iOS 加密配对"),
                    )
                    .child(
                        Button::new("mobile-dlg-close")
                            .small()
                            .ghost()
                            .label("关闭")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.relay_form.clear_sensitive();
                                cx.emit(MobileExportEvent::Close);
                            })),
                    ),
            )
            .child({
                let tokens = current_tokens(cx);
                recessed_segment_track(&tokens)
                    .child(
                        recessed_segment_item(
                            "mobile-tab-pairing",
                            "iOS 配对 & SAS 审批",
                            self.tab == MobileExportTab::Pairing,
                            &tokens,
                        )
                        .flex_1()
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.tab = MobileExportTab::Pairing;
                            cx.notify();
                        })),
                    )
                    .child(
                        recessed_segment_item(
                            "mobile-tab-relay",
                            "出站共享 / Relay",
                            self.tab == MobileExportTab::OutboundRelay,
                            &tokens,
                        )
                        .flex_1()
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.tab = MobileExportTab::OutboundRelay;
                            cx.notify();
                        })),
                    )
            })
            .when_some(self.feedback.clone(), |col, (msg, is_err)| {
                col.child(
                    div()
                        .p_2()
                        .rounded_md()
                        .border_1()
                        .border_color(if is_err { theme.danger } else { theme.success })
                        .text_xs()
                        .text_color(if is_err { theme.danger } else { theme.success })
                        .child(msg),
                )
            })
            .child(match self.tab {
                MobileExportTab::Pairing => v_flex()
                    .gap_3()
                    .child(
                        h_flex()
                            .gap_2()
                            .child(div().flex_1().child(Input::new(&self.invite_label_input)))
                            .child(
                                Button::new("mobile-dlg-invite-btn")
                                    .primary()
                                    .disabled(self.busy)
                                    .label("生成配对 URI")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.create_invite(cx);
                                    })),
                            ),
                    )
                    .when_some(self.pairing.pairing_uri.clone(), |col, uri| {
                        col.child(
                            div()
                                .p_2()
                                .rounded_md()
                                .bg(card_bg)
                                .border_1()
                                .border_color(border)
                                .text_xs()
                                .child(format!("Pairing URI: {uri}")),
                        )
                    })
                    .when(!self.pairing.pending_sas.is_empty(), |col| {
                        col.child(
                            v_flex()
                                .gap_1()
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child("待确认 SAS 配对请求"),
                                )
                                .children(self.pairing.pending_sas.iter().enumerate().map(
                                    |(ix, sas)| {
                                        let approve_id = sas.session_id.clone();
                                        let reject_id = sas.session_id.clone();
                                        h_flex()
                                            .p_2()
                                            .rounded_md()
                                            .bg(card_bg)
                                            .border_1()
                                            .border_color(theme.warning)
                                            .justify_between()
                                            .items_center()
                                            .gap_2()
                                            .child(div().text_xs().child(format!(
                                                "{} · SAS: {}",
                                                sas.device_name, sas.sas_code
                                            )))
                                            .child(
                                                h_flex()
                                                    .gap_1()
                                                    .child(
                                                        Button::new(("sas-approve", ix))
                                                            .small()
                                                            .primary()
                                                            .disabled(self.busy)
                                                            .label("批准")
                                                            .on_click(cx.listener(
                                                                move |this, _, _, cx| {
                                                                    this.approve_invite(
                                                                        approve_id.clone(),
                                                                        cx,
                                                                    );
                                                                },
                                                            )),
                                                    )
                                                    .child(
                                                        Button::new(("sas-reject", ix))
                                                            .small()
                                                            .danger()
                                                            .disabled(self.busy)
                                                            .label("拒绝")
                                                            .on_click(cx.listener(
                                                                move |this, _, _, cx| {
                                                                    this.reject_invite(
                                                                        reject_id.clone(),
                                                                        cx,
                                                                    );
                                                                },
                                                            )),
                                                    ),
                                            )
                                    },
                                )),
                        )
                    })
                    .child(
                        v_flex()
                            .gap_1()
                            .child(div().text_xs().font_weight(FontWeight::SEMIBOLD).child(
                                format!("已配对 iOS 设备 ({})", self.pairing.paired_devices.len()),
                            ))
                            .when(self.pairing.paired_devices.is_empty(), |c| {
                                c.child(
                                    div()
                                        .text_xs()
                                        .text_color(muted)
                                        .child("暂无已配对移动设备。"),
                                )
                            })
                            .children(self.pairing.paired_devices.iter().enumerate().map(
                                |(ix, dev)| {
                                    let revoke_id = dev.device_id.clone();
                                    h_flex()
                                        .p_2()
                                        .rounded_md()
                                        .bg(card_bg)
                                        .border_1()
                                        .border_color(border)
                                        .justify_between()
                                        .items_center()
                                        .gap_2()
                                        .child(
                                            div()
                                                .text_xs()
                                                .child(format!("{} ({})", dev.name, dev.platform)),
                                        )
                                        .child(
                                            h_flex()
                                                .gap_2()
                                                .items_center()
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(if dev.online {
                                                            theme.success
                                                        } else {
                                                            muted
                                                        })
                                                        .child(if dev.online {
                                                            "在线"
                                                        } else {
                                                            "离线"
                                                        }),
                                                )
                                                .child(
                                                    Button::new(("mobile-revoke", ix))
                                                        .small()
                                                        .danger()
                                                        .disabled(self.busy)
                                                        .label("吊销")
                                                        .on_click(cx.listener(
                                                            move |this, _, _, cx| {
                                                                this.revoke_client(
                                                                    revoke_id.clone(),
                                                                    cx,
                                                                );
                                                            },
                                                        )),
                                                ),
                                        )
                                },
                            )),
                    )
                    .into_any_element(),
                MobileExportTab::OutboundRelay => v_flex()
                    .gap_2()
                    .child(div().text_xs().text_color(muted).child("入口 Hub 地址"))
                    .child(Input::new(&self.relay_hub_url_input))
                    .child(div().text_xs().text_color(muted).child("节点 ID"))
                    .child(Input::new(&self.relay_node_id_input))
                    .child(
                        div()
                            .text_xs()
                            .text_color(muted)
                            .child("节点令牌（绝不回显）"),
                    )
                    .child(Input::new(&self.relay_token_input))
                    .child(
                        h_flex().justify_end().gap_2().child(
                            Button::new("mobile-dlg-reload-btn")
                                .primary()
                                .disabled(self.busy)
                                .label("校验并重载出站通道")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.reload_outbound_export(cx);
                                })),
                        ),
                    )
                    .into_any_element(),
            })
    }
}
