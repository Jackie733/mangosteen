//! On-demand lazy `SandboxPreviewView` powered by `gpui-webview` (`wry`).
//!
//! - Renders a lightweight pure-GPUI preview card when inactive (0 WebViews in memory)
//! - Mounts `gpui_webview::WebView` lazily on demand via `wry::WebViewBuilder`
//!   with custom protocol `mgs-sandbox`, strict CSP, optional `/vendor/chart.umd.min.js`,
//!   and token-authenticated `with_ipc_handler` parsing [`SandboxWidgetAction`]
//! - Coordinates global 4-slot LRU budget via [`SharedSandboxSlots`] with pin protection
//! - Supports Desktop/Mobile viewport toggle, Inline/Inspector/Fullscreen display modes,
//!   Preview/Source view toggle, reload, copy HTML, and live theme sync
//! - Explicit [`SandboxPreviewView::set_visible`] calls `view.show()` / `view.hide()` so native
//!   WebView never floats over hidden tabs or Windows modal overlays
//! - Clean teardown on `destroy_webview`, `Drop`, and `cx.on_app_quit`

use std::sync::{Arc, Mutex};

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{ActiveTheme as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use gpui_webview::WebView;
use wry::http::{Response, header::CONTENT_TYPE};

use super::html_sandbox::{
    ComposerFillMode, SANDBOX_DEFAULT_HEIGHT, SANDBOX_MAX_HEIGHT, SANDBOX_MIN_HEIGHT,
    SANDBOX_SCHEME, SandboxBridgeMessage, SandboxDisplayMode, SandboxDocOptions, SandboxTheme,
    SandboxViewMode, SandboxViewportPreset, SandboxWidgetAction, build_protocol_response,
    build_sandboxed_shell_doc, create_sandbox_instance_token, detect_sandbox_vendor_needs,
    escape_js_single_quoted, extract_html_document_title, parse_sandbox_bridge_message,
    sandbox_url,
};
use super::slots::SharedSandboxSlots;

pub type SandboxActionHandler = Arc<dyn Fn(SandboxWidgetAction) + Send + Sync>;

#[derive(Debug, Clone)]
pub struct SandboxPreviewConfig {
    pub code: String,
    pub title: Option<String>,
    pub file_path: Option<String>,
    pub streaming: bool,
    pub max_preview_height: u32,
    pub vendor_chart_js: Option<String>,
    pub vendor_mermaid_js: Option<String>,
    pub display_mode: SandboxDisplayMode,
}

impl Default for SandboxPreviewConfig {
    fn default() -> Self {
        Self {
            code: String::new(),
            title: None,
            file_path: None,
            streaming: false,
            max_preview_height: 520,
            vendor_chart_js: None,
            vendor_mermaid_js: None,
            display_mode: SandboxDisplayMode::Inline,
        }
    }
}

struct ProtocolDocumentState {
    shell_html: String,
    vendor_chart_js: Option<String>,
}

pub struct SandboxPreviewView {
    slot_id: String,
    instance_token: String,
    slots: SharedSandboxSlots,
    code: String,
    title: Option<String>,
    file_path: Option<String>,
    streaming: bool,
    max_preview_height: u32,
    preview_height: u32,
    vendor_chart_js: Option<String>,
    vendor_mermaid_js: Option<String>,
    display_mode: SandboxDisplayMode,
    view_mode: SandboxViewMode,
    viewport: SandboxViewportPreset,
    visible: bool,
    pinned: bool,
    reload_seq: u64,
    runtime_error: Option<(String, Option<u32>)>,
    suggested_draft: Option<(String, Option<String>)>,
    status_message: Option<String>,
    protocol_state: Arc<Mutex<ProtocolDocumentState>>,
    webview: Option<Entity<WebView>>,
    ipc_tx: smol::channel::Sender<String>,
    evict_tx: smol::channel::Sender<()>,
    on_action: Option<SandboxActionHandler>,
    _ipc_task: Task<()>,
    _evict_task: Task<()>,
    _quit_sub: Subscription,
}

impl Drop for SandboxPreviewView {
    fn drop(&mut self) {
        self.webview = None;
        self.slots.release(&self.slot_id);
    }
}

impl SandboxPreviewView {
    pub fn new(
        config: SandboxPreviewConfig,
        on_action: Option<SandboxActionHandler>,
        cx: &mut Context<Self>,
    ) -> Self {
        Self::with_slots(config, SharedSandboxSlots::global().clone(), on_action, cx)
    }

    pub fn with_slots(
        config: SandboxPreviewConfig,
        slots: SharedSandboxSlots,
        on_action: Option<SandboxActionHandler>,
        cx: &mut Context<Self>,
    ) -> Self {
        let instance_token = create_sandbox_instance_token();
        let slot_id = format!("sandbox-{}", instance_token);
        let initial_theme = if cx.theme().is_dark() {
            SandboxTheme::Dark
        } else {
            SandboxTheme::Light
        };

        let needs = detect_sandbox_vendor_needs(&config.code);
        let shell_html = build_sandboxed_shell_doc(
            &config.code,
            SandboxDocOptions {
                token: &instance_token,
                theme: initial_theme,
                vendor_chart_js: needs
                    .needs_chart_js
                    .then_some(config.vendor_chart_js.as_deref())
                    .flatten(),
                vendor_mermaid_js: needs
                    .needs_mermaid_js
                    .then_some(config.vendor_mermaid_js.as_deref())
                    .flatten(),
            },
        );
        let protocol_state = Arc::new(Mutex::new(ProtocolDocumentState {
            shell_html,
            vendor_chart_js: config.vendor_chart_js.clone(),
        }));

        let (ipc_tx, ipc_rx) = smol::channel::unbounded::<String>();
        let (evict_tx, evict_rx) = smol::channel::bounded::<()>(1);

        let token_for_ipc = instance_token.clone();
        let ipc_task = cx.spawn(async move |this, cx| {
            while let Ok(raw) = ipc_rx.recv().await {
                let Some(parsed) = parse_sandbox_bridge_message(&raw, &token_for_ipc) else {
                    continue;
                };
                let alive = this
                    .update(cx, |this, cx| {
                        this.handle_bridge_message(parsed, cx);
                    })
                    .is_ok();
                if !alive {
                    break;
                }
            }
        });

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

        // Guarantee native WebView teardown before app quit (Cmd+Q, Tray Quit, Alt+F4).
        let quit_sub = cx.on_app_quit(|this, cx| {
            this.destroy_webview(cx);
            async {}
        });

        let pinned = config.display_mode == SandboxDisplayMode::Fullscreen;

        Self {
            slot_id,
            instance_token,
            slots,
            code: config.code,
            title: config.title,
            file_path: config.file_path,
            streaming: config.streaming,
            max_preview_height: config.max_preview_height.max(SANDBOX_MIN_HEIGHT),
            preview_height: SANDBOX_DEFAULT_HEIGHT,
            vendor_chart_js: config.vendor_chart_js,
            vendor_mermaid_js: config.vendor_mermaid_js,
            display_mode: config.display_mode,
            view_mode: SandboxViewMode::Preview,
            viewport: SandboxViewportPreset::Desktop,
            visible: true,
            pinned,
            reload_seq: 0,
            runtime_error: None,
            suggested_draft: None,
            status_message: None,
            protocol_state,
            webview: None,
            ipc_tx,
            evict_tx,
            on_action,
            _ipc_task: ipc_task,
            _evict_task: evict_task,
            _quit_sub: quit_sub,
        }
    }

    pub fn slot_id(&self) -> &str {
        &self.slot_id
    }

    pub fn instance_token(&self) -> &str {
        &self.instance_token
    }

    pub fn is_mounted(&self) -> bool {
        self.webview.is_some()
    }

    pub fn display_mode(&self) -> SandboxDisplayMode {
        self.display_mode
    }

    pub fn viewport(&self) -> SandboxViewportPreset {
        self.viewport
    }

    /// Explicitly shows or hides the underlying native `gpui_webview::WebView` surface so it
    /// NEVER floats over hidden workbench tabs or Windows modal overlays.
    pub fn set_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
        self.visible = visible;
        let should_show = visible && self.view_mode == SandboxViewMode::Preview;
        if let Some(wv) = &self.webview {
            wv.update(cx, |view, _| {
                if should_show {
                    view.show();
                } else {
                    view.hide();
                }
            });
        }
        cx.notify();
    }

    /// Updates preview source HTML and streaming state (rebuilds shell doc when not streaming).
    pub fn set_code(&mut self, code: String, streaming: bool, cx: &mut Context<Self>) {
        self.code = code;
        self.streaming = streaming;
        self.runtime_error = None;
        self.suggested_draft = None;
        if !streaming {
            self.refresh_protocol_doc(cx);
            if let Some(wv) = &self.webview {
                let target_url = format!("{}?r={}", sandbox_url("/index.html"), self.reload_seq);
                wv.update(cx, |view, _| view.load_url(&target_url));
            }
        }
        cx.notify();
    }

    /// Pushes a live light/dark theme change into a mounted WebView without reloading state.
    pub fn sync_theme(&self, theme: SandboxTheme, cx: &App) {
        if let Some(wv) = &self.webview {
            let escaped = escape_js_single_quoted(theme.as_str());
            let script = format!("window.__mgsSetTheme && window.__mgsSetTheme('{escaped}');");
            let _ = wv.read(cx).raw().evaluate_script(&script);
        }
    }

    pub fn set_display_mode(&mut self, mode: SandboxDisplayMode, cx: &mut Context<Self>) {
        let was_fullscreen = self.display_mode == SandboxDisplayMode::Fullscreen;
        self.display_mode = mode;
        let is_fullscreen = mode == SandboxDisplayMode::Fullscreen;
        self.pinned = is_fullscreen;
        if self.webview.is_some() {
            self.slots.set_pinned(&self.slot_id, self.pinned);
        }
        if was_fullscreen != is_fullscreen {
            self.emit_action(SandboxWidgetAction::ToggleFullscreen(is_fullscreen));
        }
        cx.notify();
    }

    /// Lazily mounts the native `gpui_webview::WebView` on demand, claiming one of the 4 LRU slots.
    pub fn mount_webview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.streaming || self.webview.is_some() {
            return;
        }

        self.refresh_protocol_doc(cx);
        let evict_tx = self.evict_tx.clone();
        self.slots.claim(
            self.slot_id.clone(),
            self.pinned,
            Some(Arc::new(move || {
                let _ = evict_tx.try_send(());
            })),
        );

        let target_url = format!("{}?r={}", sandbox_url("/index.html"), self.reload_seq);
        let protocol_state = Arc::clone(&self.protocol_state);
        let ipc_tx = self.ipc_tx.clone();

        let builder = wry::WebViewBuilder::new()
            .with_custom_protocol(SANDBOX_SCHEME.to_string(), move |_webview_id, req| {
                let (shell_html, chart_js) = protocol_state
                    .lock()
                    .map(|st| (st.shell_html.clone(), st.vendor_chart_js.clone()))
                    .unwrap_or_else(|_| (String::new(), None));
                let resp = build_protocol_response(
                    &req.uri().to_string(),
                    &shell_html,
                    chart_js.as_deref(),
                );
                Response::builder()
                    .status(resp.status)
                    .header(CONTENT_TYPE, resp.content_type)
                    .header("Content-Security-Policy", resp.csp)
                    .body(resp.body)
                    .expect("valid custom protocol HTTP response")
            })
            .with_ipc_handler(move |req: wry::http::Request<String>| {
                let _ = ipc_tx.try_send(req.into_body());
            })
            .with_url(&target_url);

        #[cfg(debug_assertions)]
        let builder = builder.with_devtools(true);

        match WebView::build(builder, window, cx) {
            Ok(mut native_wv) => {
                if !self.visible || self.view_mode != SandboxViewMode::Preview {
                    native_wv.hide();
                }
                let entity = cx.new(|_| native_wv);
                self.webview = Some(entity);
                self.status_message = None;
            }
            Err(err) => {
                self.slots.release(&self.slot_id);
                self.status_message = Some(format!(
                    "WebView mount failed (Linux requires X11/XWayland; Windows requires WebView2): {err}"
                ));
            }
        }
        cx.notify();
    }

    /// Cleanly hides, drops the WebView entity, and releases its LRU slot.
    pub fn destroy_webview(&mut self, cx: &mut Context<Self>) {
        if let Some(wv) = self.webview.take() {
            wv.update(cx, |view, _| view.hide());
            drop(wv);
        }
        self.slots.release(&self.slot_id);
        cx.notify();
    }

    fn evict_webview(&mut self, cx: &mut Context<Self>) {
        if let Some(wv) = self.webview.take() {
            wv.update(cx, |view, _| view.hide());
            drop(wv);
            self.status_message = Some("Preview sleeping (LRU slot evicted)".to_string());
            cx.notify();
        }
    }

    pub fn reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.reload_seq = self.reload_seq.saturating_add(1);
        self.runtime_error = None;
        self.suggested_draft = None;
        self.refresh_protocol_doc(cx);

        if let Some(wv) = &self.webview {
            let target_url = format!("{}?r={}", sandbox_url("/index.html"), self.reload_seq);
            wv.update(cx, |view, _| view.load_url(&target_url));
            cx.notify();
        } else {
            self.mount_webview(window, cx);
        }
    }

    fn refresh_protocol_doc(&self, cx: &App) {
        let theme = if cx.theme().is_dark() {
            SandboxTheme::Dark
        } else {
            SandboxTheme::Light
        };
        let needs = detect_sandbox_vendor_needs(&self.code);
        let chart_opt = if needs.needs_chart_js {
            self.vendor_chart_js.as_deref()
        } else {
            None
        };
        let mermaid_opt = if needs.needs_mermaid_js {
            self.vendor_mermaid_js.as_deref()
        } else {
            None
        };
        let shell_html = build_sandboxed_shell_doc(
            &self.code,
            SandboxDocOptions {
                token: &self.instance_token,
                theme,
                vendor_chart_js: chart_opt,
                vendor_mermaid_js: mermaid_opt,
            },
        );
        if let Ok(mut st) = self.protocol_state.lock() {
            st.shell_html = shell_html;
            st.vendor_chart_js = self.vendor_chart_js.clone();
        }
    }

    fn handle_bridge_message(&mut self, msg: SandboxBridgeMessage, cx: &mut Context<Self>) {
        match &msg {
            SandboxBridgeMessage::Resize { height } => {
                if self.display_mode == SandboxDisplayMode::Inline {
                    self.preview_height = (*height).clamp(SANDBOX_MIN_HEIGHT, SANDBOX_MAX_HEIGHT);
                }
            }
            SandboxBridgeMessage::Error { message, line } => {
                self.runtime_error = Some((message.clone(), *line));
            }
            SandboxBridgeMessage::SuggestDraft { text, label } => {
                self.suggested_draft = Some((text.clone(), label.clone()));
            }
        }
        self.emit_action(msg.into_widget_action());
        cx.notify();
    }

    fn emit_action(&self, action: SandboxWidgetAction) {
        if let Some(cb) = &self.on_action {
            cb(action);
        }
    }

    fn display_title(&self) -> String {
        if let Some(t) = &self.title
            && !t.trim().is_empty()
        {
            return t.clone();
        }
        if let Some(extracted) = extract_html_document_title(&self.code) {
            return extracted;
        }
        if let Some(path) = &self.file_path
            && let Some(file_name) = path.rsplit('/').next()
            && !file_name.is_empty()
        {
            return file_name.to_string();
        }
        "HTML Prototype".to_string()
    }

    fn copy_html(&mut self, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(self.code.clone()));
        self.emit_action(SandboxWidgetAction::CopyHtml {
            code: self.code.clone(),
        });
        self.status_message = Some("Copied HTML source".to_string());
        cx.notify();
    }
}

impl Render for SandboxPreviewView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let card_bg = theme.secondary;
        let muted = theme.muted_foreground;
        let warning = theme.warning;
        let is_mounted = self.webview.is_some();
        let title = self.display_title();
        let line_count = if self.code.is_empty() {
            0
        } else {
            self.code.lines().count()
        };
        let clamped_height = self.preview_height.clamp(
            SANDBOX_MIN_HEIGHT,
            self.max_preview_height.min(SANDBOX_MAX_HEIGHT),
        );

        v_flex()
            .w_full()
            .rounded_md()
            .border_1()
            .border_color(border)
            .overflow_hidden()
            // Header bar
            .child(
                h_flex()
                    .w_full()
                    .px_3()
                    .py_1p5()
                    .bg(card_bg)
                    .border_b_1()
                    .border_color(border)
                    .justify_between()
                    .items_center()
                    .flex_wrap()
                    .gap_2()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child(div().text_xs().font_weight(FontWeight::SEMIBOLD).child(title))
                            .when_some(self.file_path.clone(), |row, fp| {
                                row.child(div().text_xs().text_color(muted).child(fp))
                            })
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .child(format!("{line_count} lines")),
                            ),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap_1()
                            .flex_wrap()
                            .when(self.view_mode == SandboxViewMode::Preview, |row| {
                                row.child(
                                    Button::new(SharedString::from(format!(
                                        "{}-viewport",
                                        self.slot_id
                                    )))
                                    .small()
                                    .ghost()
                                    .label(match self.viewport {
                                        SandboxViewportPreset::Desktop => "Desktop",
                                        SandboxViewportPreset::Mobile => "Mobile 390px",
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.viewport = match this.viewport {
                                            SandboxViewportPreset::Desktop => {
                                                SandboxViewportPreset::Mobile
                                            }
                                            SandboxViewportPreset::Mobile => {
                                                SandboxViewportPreset::Desktop
                                            }
                                        };
                                        cx.notify();
                                    })),
                                )
                                .child(
                                    Button::new(SharedString::from(format!(
                                        "{}-reload",
                                        self.slot_id
                                    )))
                                    .small()
                                    .ghost()
                                    .label("Reload")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.reload(window, cx);
                                    })),
                                )
                            })
                            .child(
                                Button::new(SharedString::from(format!(
                                    "{}-mode",
                                    self.slot_id
                                )))
                                .small()
                                .ghost()
                                .label(match self.view_mode {
                                    SandboxViewMode::Preview => "Source",
                                    SandboxViewMode::Source => "Preview",
                                })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.view_mode = match this.view_mode {
                                        SandboxViewMode::Preview => SandboxViewMode::Source,
                                        SandboxViewMode::Source => SandboxViewMode::Preview,
                                    };
                                    let show = this.visible
                                        && this.view_mode == SandboxViewMode::Preview;
                                    if let Some(wv) = &this.webview {
                                        wv.update(cx, |view, _| {
                                            if show {
                                                view.show();
                                            } else {
                                                view.hide();
                                            }
                                        });
                                    }
                                    cx.notify();
                                })),
                            )
                            .child(
                                Button::new(SharedString::from(format!(
                                    "{}-inspector",
                                    self.slot_id
                                )))
                                .small()
                                .ghost()
                                .label("Inspector")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.set_display_mode(SandboxDisplayMode::Inspector, cx);
                                    this.emit_action(SandboxWidgetAction::OpenInInspector);
                                })),
                            )
                            .child(
                                Button::new(SharedString::from(format!(
                                    "{}-fullscreen",
                                    self.slot_id
                                )))
                                .small()
                                .ghost()
                                .label(if self.display_mode == SandboxDisplayMode::Fullscreen {
                                    "Exit Fullscreen"
                                } else {
                                    "Fullscreen"
                                })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    let next =
                                        if this.display_mode == SandboxDisplayMode::Fullscreen {
                                            SandboxDisplayMode::Inline
                                        } else {
                                            SandboxDisplayMode::Fullscreen
                                        };
                                    this.set_display_mode(next, cx);
                                })),
                            )
                            .child(
                                Button::new(SharedString::from(format!(
                                    "{}-copy",
                                    self.slot_id
                                )))
                                .small()
                                .ghost()
                                .label("Copy HTML")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.copy_html(cx);
                                })),
                            )
                            .when(is_mounted, |row| {
                                row.child(
                                    Button::new(SharedString::from(format!(
                                        "{}-destroy",
                                        self.slot_id
                                    )))
                                    .small()
                                    .ghost()
                                    .label("Sleep")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.destroy_webview(cx);
                                    })),
                                )
                            }),
                    ),
            )
            // Runtime error banner
            .when_some(self.runtime_error.clone(), |col, (msg, line)| {
                let err_for_fix = (msg.clone(), line);
                col.child(
                    h_flex()
                        .w_full()
                        .px_3()
                        .py_1p5()
                        .bg(card_bg)
                        .border_b_1()
                        .border_color(border)
                        .justify_between()
                        .items_center()
                        .gap_2()
                        .child(div().text_xs().text_color(warning).child(format!(
                            "Sandbox error{}: {msg}",
                            line.map(|l| format!(" (L{l})")).unwrap_or_default()
                        )))
                        .child(
                            Button::new(SharedString::from(format!(
                                "{}-fix-err",
                                self.slot_id
                            )))
                            .small()
                            .outline()
                            .label("Fill Fix Prompt")
                            .on_click(cx.listener(move |this, _, _, _| {
                                let line_note = err_for_fix
                                    .1
                                    .map(|l| format!(" (line {l})"))
                                    .unwrap_or_default();
                                this.emit_action(SandboxWidgetAction::FillComposer {
                                    text: format!(
                                        "Please fix the HTML sandbox runtime error{line_note}: `{}`",
                                        err_for_fix.0
                                    ),
                                    label: Some("Fix Sandbox Error".to_string()),
                                    mode: ComposerFillMode::Append,
                                });
                            })),
                        ),
                )
            })
            // Body: Streaming skeleton / Lazy card / Mounted WebView / Source view
            .child(if self.streaming {
                v_flex()
                    .w_full()
                    .h(px(200.0))
                    .items_center()
                    .justify_center()
                    .gap_2()
                    .p_4()
                    .child(div().text_sm().child("Generating HTML prototype…"))
                    .child(
                        div()
                            .text_xs()
                            .text_color(muted)
                            .child("Preview will be ready to mount once streaming finishes."),
                    )
                    .into_any_element()
            } else if self.view_mode == SandboxViewMode::Source {
                div()
                    .id(SharedString::from(format!("{}-source", self.slot_id)))
                    .w_full()
                    .max_h(px(clamped_height as f32))
                    .overflow_y_scroll()
                    .p_3()
                    .text_xs()
                    .child(self.code.clone())
                    .into_any_element()
            } else if let Some(wv) = &self.webview {
                let frame = match self.viewport.width_px() {
                    Some(w) => div().w(px(w)).max_w_full(),
                    None => div().w_full(),
                };
                v_flex()
                    .w_full()
                    .items_center()
                    .justify_center()
                    .child(
                        frame
                            .h(px(clamped_height as f32))
                            .overflow_hidden()
                            .child(wv.clone()),
                    )
                    .into_any_element()
            } else {
                v_flex()
                    .w_full()
                    .min_h(px(180.0))
                    .items_center()
                    .justify_center()
                    .gap_2()
                    .p_6()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("Sandboxed HTML Preview (Idle — 0 WebViews Mounted)"),
                    )
                    .when_some(self.status_message.clone(), |col, msg| {
                        col.child(div().text_xs().text_color(muted).child(msg))
                    })
                    .child(
                        Button::new(SharedString::from(format!("{}-mount", self.slot_id)))
                            .primary()
                            .small()
                            .label("Activate Preview")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.mount_webview(window, cx);
                            })),
                    )
                    .into_any_element()
            })
            // Suggested prompt draft bar from `window.mgs.suggestPrompt(...)`
            .when_some(self.suggested_draft.clone(), |col, (text, label)| {
                let draft_text = text.clone();
                let draft_label = label.clone();
                col.child(
                    h_flex()
                        .w_full()
                        .px_3()
                        .py_1p5()
                        .bg(card_bg)
                        .border_t_1()
                        .border_color(border)
                        .justify_between()
                        .items_center()
                        .gap_2()
                        .child(div().text_xs().text_color(muted).child(format!(
                            "{}: {text}",
                            label.as_deref().unwrap_or("Suggested prompt")
                        )))
                        .child(
                            h_flex()
                                .gap_1()
                                .child(
                                    Button::new(SharedString::from(format!(
                                        "{}-apply-draft",
                                        self.slot_id
                                    )))
                                    .small()
                                    .outline()
                                    .label("Fill Composer")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.emit_action(SandboxWidgetAction::FillComposer {
                                            text: draft_text.clone(),
                                            label: draft_label.clone(),
                                            mode: ComposerFillMode::Append,
                                        });
                                        this.suggested_draft = None;
                                        cx.notify();
                                    })),
                                )
                                .child(
                                    Button::new(SharedString::from(format!(
                                        "{}-dismiss-draft",
                                        self.slot_id
                                    )))
                                    .small()
                                    .ghost()
                                    .label("×")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.suggested_draft = None;
                                        cx.notify();
                                    })),
                                ),
                        ),
                )
            })
    }
}
