//! Scenario 6: Built-in `HtmlSandboxPreview` using on-demand lazy `gpui-webview` + `wry`.
//!
//! - 0 WebView instances at startup (lazy Mount / Destroy lifecycle with slot counter)
//! - Custom protocol `mgs-sandbox` (Windows `http://mgs-sandbox.localhost/` vs macOS/Linux `mgs-sandbox://localhost/`)
//! - Strict CSP header
//! - Interactive HTML + Canvas Chart demo
//! - Bidirectional `window.ipc.postMessage` <-> `evaluate_script` log
//! - Desktop (980px) / Mobile (390px) viewport toggle
//! - GPUI Popover overlay z-order test button
//! - Clean Drop lifecycle before parent window closes

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::popover::Popover;
use gpui_kit::component::{ActiveTheme as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use gpui_poc::core::sandbox::{
    SANDBOX_SCHEME, SandboxSlotTracker, ViewportPreset, WidgetActionEvent, build_protocol_response,
    escape_js_single_quoted, sandbox_url,
};
use gpui_webview::WebView;
use wry::http::{Response, header::CONTENT_TYPE};

pub struct SandboxScenario {
    webview: Option<Entity<WebView>>,
    slots: SandboxSlotTracker,
    viewport: ViewportPreset,
    ipc_tx: smol::channel::Sender<String>,
    ipc_log: Vec<WidgetActionEvent>,
    status_message: String,
    _ipc_task: Task<()>,
    _quit_sub: Subscription,
}

impl Drop for SandboxScenario {
    fn drop(&mut self) {
        // Guarantee no WebViewHandle/Entity survives this view's Drop.
        self.webview = None;
    }
}

impl SandboxScenario {
    pub fn new(cx: &mut Context<Self>) -> Self {
        let (ipc_tx, ipc_rx) = smol::channel::unbounded::<String>();

        let ipc_task = cx.spawn(async move |this, cx| {
            while let Ok(raw) = ipc_rx.recv().await {
                let event = WidgetActionEvent::parse(&raw);
                let alive = this
                    .update(cx, |this, cx| {
                        let ack_text = format!("Received `{}` ({})", event.action, event.payload);
                        let escaped_ack = escape_js_single_quoted(&ack_text);
                        this.ipc_log.insert(0, event);
                        this.ipc_log.truncate(24);
                        if let Some(wv) = &this.webview {
                            let script = format!(
                                "window.__mgsHostAck && window.__mgsHostAck('{escaped_ack}');"
                            );
                            let _ = wv.read(cx).raw().evaluate_script(&script);
                        }
                        cx.notify();
                    })
                    .is_ok();
                if !alive {
                    break;
                }
            }
        });

        // Ensure native WebView tears down cleanly on app quit (Tray Quit, Shell Quit, Cmd+Q, Alt+F4).
        let quit_sub = cx.on_app_quit(|this, cx| {
            this.destroy_webview(cx);
            async {}
        });

        Self {
            webview: None,
            slots: SandboxSlotTracker::new(),
            viewport: ViewportPreset::Desktop,
            ipc_tx,
            ipc_log: Vec::new(),
            status_message: format!(
                "Idle — 0 WebView instances created at startup. Protocol URL: {}",
                sandbox_url("/index.html")
            ),
            _ipc_task: ipc_task,
            _quit_sub: quit_sub,
        }
    }

    /// Shows or hides the native child WebView when switching between workbench tabs so it
    /// never remains painted over non-sandbox scenarios.
    pub fn set_tab_active(&mut self, active: bool, cx: &mut Context<Self>) {
        if let Some(wv) = &self.webview {
            wv.update(cx, |view, _| {
                if active {
                    view.show();
                } else {
                    view.hide();
                }
            });
        }
    }

    pub fn mount_webview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.webview.is_some() {
            return;
        }

        let target_url = sandbox_url("/index.html");
        let ipc_tx = self.ipc_tx.clone();

        let builder = wry::WebViewBuilder::new()
            .with_custom_protocol(SANDBOX_SCHEME.to_string(), move |_webview_id, req| {
                let resp = build_protocol_response(&req.uri().to_string());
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
            Ok(native_wv) => {
                let entity = cx.new(|_| native_wv);
                self.webview = Some(entity);
                self.slots.record_mount();
                self.status_message = format!("Mounted lazily at {target_url}");
            }
            Err(err) => {
                self.status_message = format!(
                    "WebView::build failed (Linux requires X11/XWayland; Windows requires WebView2): {err}"
                );
            }
        }
        cx.notify();
    }

    /// Cleanly hides and drops the WebView entity (ensuring refcount hits 0 before window close).
    pub fn destroy_webview(&mut self, cx: &mut Context<Self>) {
        if let Some(wv) = self.webview.take() {
            wv.update(cx, |view, _| view.hide());
            drop(wv);
            self.slots.record_destroy();
            self.status_message =
                "Destroyed WebView cleanly (0 active slots; native surface released).".to_string();
            cx.notify();
        }
    }

    fn ping_webview(&mut self, cx: &mut Context<Self>) {
        if let Some(wv) = &self.webview {
            let _ = wv.read(cx).raw().evaluate_script(
                "window.__mgsHostAck && window.__mgsHostAck('Ping from GPUI Host');",
            );
            self.status_message = "Sent host -> WebView ping via evaluate_script()".to_string();
            cx.notify();
        }
    }
}

impl Render for SandboxScenario {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let card_bg = theme.secondary;
        let muted = theme.muted_foreground;
        let green = theme.green;
        let warning = theme.warning;
        let is_mounted = self.webview.is_some();

        v_flex()
            .size_full()
            .p_4()
            .gap_3()
            // Header & Lifecycle Controls
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .flex_wrap()
                    .gap_2()
                    .child(
                        v_flex()
                            .gap_1()
                            .child(
                                div()
                                    .text_base()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child("Scenario 6 — On-Demand `HtmlSandboxPreview` (`gpui-webview` + `wry`)"),
                            )
                            .child(
                                div().text_xs().text_color(muted).child(format!(
                                    "Active WebView Slots: {} / 1 (mounts: {}, destroys: {}) · Viewport: {}",
                                    self.slots.active_slots(),
                                    self.slots.total_mounts(),
                                    self.slots.total_destroys(),
                                    self.viewport.label()
                                )),
                            ),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .flex_wrap()
                            .child(
                                Button::new("sandbox-mount-toggle")
                                    .primary()
                                    .small()
                                    .label(if is_mounted {
                                        "Destroy WebView (0 slots)"
                                    } else {
                                        "Mount WebView Lazily"
                                    })
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        if this.webview.is_some() {
                                            this.destroy_webview(cx);
                                        } else {
                                            this.mount_webview(window, cx);
                                        }
                                    })),
                            )
                            .child(
                                Button::new("sandbox-viewport-toggle")
                                    .small()
                                    .outline()
                                    .label(match self.viewport {
                                        ViewportPreset::Desktop => "Switch to Mobile (390px)",
                                        ViewportPreset::Mobile => "Switch to Desktop (980px)",
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.viewport = match this.viewport {
                                            ViewportPreset::Desktop => ViewportPreset::Mobile,
                                            ViewportPreset::Mobile => ViewportPreset::Desktop,
                                        };
                                        cx.notify();
                                    })),
                            )
                            .when(is_mounted, |row| {
                                row.child(
                                    Button::new("sandbox-ping")
                                        .small()
                                        .outline()
                                        .label("Ping WebView (JS Ack)")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.ping_webview(cx);
                                        })),
                                )
                            })
                            // GPUI Overlay / Popover z-order test above WebView
                            .child(
                                Popover::new("sandbox-zorder-popover")
                                    .anchor(Anchor::TopRight)
                                    .trigger(
                                        Button::new("sandbox-zorder-btn")
                                            .small()
                                            .outline()
                                            .label("Test GPUI Overlay Z-Order"),
                                    )
                                    .content(|_, _, cx| {
                                        let theme = cx.theme();
                                        v_flex()
                                            .w(px(300.0))
                                            .p_3()
                                            .gap_2()
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .child("GPUI Popover Overlay Z-Order Check"),
                                            )
                                            .child(div().text_xs().text_color(theme.muted_foreground).child(
                                                "Expected with gpui-fast: renders ABOVE WebView on macOS and Linux (X11/XWayland). On Windows, WebView2 covers GPUI overlays inside its bounds (known upstream limitation).",
                                            ))
                                    }),
                            ),
                    ),
            )
            // Status & Security Info Strip
            .child(
                h_flex()
                    .px_3()
                    .py_2()
                    .rounded_md()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .justify_between()
                    .gap_3()
                    .text_xs()
                    .child(
                        div()
                            .text_color(if is_mounted { green } else { warning })
                            .child(self.status_message.clone()),
                    )
                    .child(
                        div()
                            .text_color(muted)
                            .child("CSP: default-src 'none' (external fetch blocked)"),
                    ),
            )
            // Main Split: Sandbox Viewport + Bidirectional IPC Log
            .child(
                h_flex()
                    .flex_1()
                    .min_h_0()
                    .gap_3()
                    // Left: Lazy WebView Host Container
                    .child(
                        v_flex()
                            .flex_1()
                            .h_full()
                            .items_center()
                            .justify_center()
                            .rounded_md()
                            .bg(card_bg)
                            .border_1()
                            .border_color(border)
                            .overflow_hidden()
                            .p_2()
                            .child(if let Some(webview) = &self.webview {
                                div()
                                    .w(px(self.viewport.width_px()))
                                    .max_w_full()
                                    .h_full()
                                    .rounded_sm()
                                    .border_1()
                                    .border_color(border)
                                    .overflow_hidden()
                                    .child(webview.clone())
                                    .into_any_element()
                            } else {
                                v_flex()
                                    .items_center()
                                    .justify_center()
                                    .gap_2()
                                    .p_6()
                                    .child(
                                        div()
                                            .text_sm()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .child("0 Active WebView Instances (Cold / Unmounted)"),
                                    )
                                    .child(div().text_xs().text_color(muted).child(
                                        "Zero WebKit/WebView2 memory is consumed at startup. Click 'Mount WebView Lazily' to spin up the custom-protocol sandbox.",
                                    ))
                                    .into_any_element()
                            }),
                    )
                    // Right: Bidirectional IPC Log
                    .child(
                        v_flex()
                            .w(px(300.0))
                            .h_full()
                            .rounded_md()
                            .bg(card_bg)
                            .border_1()
                            .border_color(border)
                            .p_3()
                            .gap_2()
                            .child(
                                h_flex()
                                    .justify_between()
                                    .child(
                                        div()
                                            .text_xs()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .child(format!(
                                                "IPC WidgetAction Log ({})",
                                                self.ipc_log.len()
                                            )),
                                    )
                                    .child(
                                        Button::new("sandbox-clear-ipc")
                                            .xsmall()
                                            .ghost()
                                            .label("Clear")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.ipc_log.clear();
                                                cx.notify();
                                            })),
                                    ),
                            )
                            .child(
                                v_flex()
                                    .id("sandbox-ipc-scroll")
                                    .flex_1()
                                    .overflow_y_scroll()
                                    .gap_2()
                                    .when(self.ipc_log.is_empty(), |col| {
                                        col.child(div().text_xs().text_color(muted).child(
                                            "Mount the sandbox and click any button inside the HTML preview to observe `window.ipc.postMessage` events here.",
                                        ))
                                    })
                                    .children(self.ipc_log.iter().map(|ev| {
                                        v_flex()
                                            .p_2()
                                            .rounded_sm()
                                            .border_1()
                                            .border_color(border)
                                            .gap_1()
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .child(ev.action.clone()),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(muted)
                                                    .child(ev.payload.clone()),
                                            )
                                    })),
                            ),
                    ),
            )
    }
}
