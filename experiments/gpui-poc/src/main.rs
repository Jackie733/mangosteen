//! Mangosteen Phase 0 GPUI PoC Workbench
//!
//! Covers all 6 Go/No-Go scenarios in a single tabbed/sidebar native desktop shell:
//! 1. Chinese IME (Single-line Input, Multi-line Composer Textarea, Inline Diff Comment)
//! 2. Desktop Shell (Frameless TitleBar, System Tray `ksni`, Global Hotkey, Light/Dark Theme)
//! 3. 60Hz Streaming Markdown (Frame coalescing, syntax highlighting, scroll-anchor pinning)
//! 4. 3,200+ Line Multi-File Diff Review (Split/Unified, collapsible files, inline comments)
//! 5. 120Hz GPU PTY Terminal (`portable-pty` + `alacritty_terminal` + custom GPUI canvas)
//! 6. Built-in `HtmlSandboxPreview` (On-demand lazy `gpui-webview`, custom protocol, CSP, IPC, z-order)

extern crate gpui_kit as gpui;

mod scenarios;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{
    ActiveTheme as _, Sizable as _, Theme, ThemeMode, TitleBar, h_flex, v_flex,
};
use gpui_kit::*;

use crate::scenarios::diff_review::DiffReviewScenario;
use crate::scenarios::ime::ImeScenario;
use crate::scenarios::markdown::MarkdownScenario;
use crate::scenarios::sandbox::SandboxScenario;
use crate::scenarios::shell::{
    DesktopShellHandles, DesktopShellStatus, ShellScenario, ShellSignal, init_desktop_shell,
};
use crate::scenarios::terminal::TerminalScenario;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScenarioTab {
    Ime,
    Shell,
    Markdown,
    DiffReview,
    Terminal,
    Sandbox,
}

impl ScenarioTab {
    const ALL: &'static [Self] = &[
        Self::Ime,
        Self::Shell,
        Self::Markdown,
        Self::DiffReview,
        Self::Terminal,
        Self::Sandbox,
    ];

    fn code(self) -> &'static str {
        match self {
            Self::Ime => "S1",
            Self::Shell => "S2",
            Self::Markdown => "S3",
            Self::DiffReview => "S4",
            Self::Terminal => "S5",
            Self::Sandbox => "S6",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Ime => "Chinese IME",
            Self::Shell => "Desktop Shell",
            Self::Markdown => "60Hz Markdown",
            Self::DiffReview => "3.2k Diff Review",
            Self::Terminal => "120Hz GPU PTY",
            Self::Sandbox => "HTML Sandbox",
        }
    }

    fn subtitle(self) -> &'static str {
        match self {
            Self::Ime => "Input · Textarea · Inline",
            Self::Shell => "TitleBar · Tray · Hotkey",
            Self::Markdown => "Stream · Highlight · Pin",
            Self::DiffReview => "Split · Fold · Comments",
            Self::Terminal => "PTY · ANSI · 10k Stress",
            Self::Sandbox => "Lazy WebView · CSP · IPC",
        }
    }
}

struct PocWorkbench {
    active_tab: ScenarioTab,
    ime: Entity<ImeScenario>,
    shell: Entity<ShellScenario>,
    markdown: Entity<MarkdownScenario>,
    diff_review: Entity<DiffReviewScenario>,
    terminal: Entity<TerminalScenario>,
    sandbox: Entity<SandboxScenario>,
    _shell_handles: DesktopShellHandles,
    _shell_task: Task<()>,
}

impl PocWorkbench {
    fn new(
        shell_handles: DesktopShellHandles,
        shell_rx: smol::channel::Receiver<ShellSignal>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let status: DesktopShellStatus = shell_handles.status.clone();
        let ime = cx.new(|cx| ImeScenario::new(window, cx));
        let shell = cx.new(|_| ShellScenario::new(status));
        let markdown = cx.new(MarkdownScenario::new);
        let diff_review = cx.new(|cx| DiffReviewScenario::new(window, cx));
        let terminal = cx.new(TerminalScenario::new);
        let sandbox = cx.new(SandboxScenario::new);

        // Ensure any mounted native WebView is cleanly destroyed BEFORE parent window closes.
        let sandbox_for_close = sandbox.clone();
        window.on_window_should_close(cx, move |_window, cx| {
            sandbox_for_close.update(cx, |s, cx| s.destroy_webview(cx));
            true
        });

        let shell_for_task = shell.clone();
        let shell_task = cx.spawn_in(window, async move |_this, cx| {
            while let Ok(signal) = shell_rx.recv().await {
                let keep = cx
                    .update(|window, cx| {
                        shell_for_task.update(cx, |s, cx| s.handle_signal(signal, window, cx));
                    })
                    .is_ok();
                if !keep {
                    break;
                }
            }
        });

        Self {
            active_tab: ScenarioTab::Ime,
            ime,
            shell,
            markdown,
            diff_review,
            terminal,
            sandbox,
            _shell_handles: shell_handles,
            _shell_task: shell_task,
        }
    }
}

impl Render for PocWorkbench {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let is_dark = theme.is_dark();
        let bg = theme.background;
        let sidebar_bg = theme.sidebar;
        let border = theme.border;
        let muted = theme.muted_foreground;
        let primary = theme.primary;
        let secondary = theme.secondary;

        v_flex()
            .size_full()
            .bg(bg)
            // Frameless custom TitleBar (macOS traffic light spacing + Windows/Linux drag & controls)
            .child(
                TitleBar::new().child(
                    h_flex()
                        .w_full()
                        .justify_between()
                        .items_center()
                        .pr_2()
                        .child(
                            h_flex()
                                .gap_2()
                                .items_center()
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child("Mangosteen — Phase 0 GPUI PoC"),
                                )
                                .child(div().text_xs().text_color(muted).child(format!(
                                    "[{} · {}]",
                                    self.active_tab.code(),
                                    self.active_tab.label()
                                ))),
                        )
                        .child(
                            Button::new("titlebar-theme-toggle")
                                .xsmall()
                                .ghost()
                                .label(if is_dark { "Light" } else { "Dark" })
                                .on_click(|_, window, cx| {
                                    let next = if cx.theme().is_dark() {
                                        ThemeMode::Light
                                    } else {
                                        ThemeMode::Dark
                                    };
                                    Theme::change(next, Some(window), cx);
                                }),
                        ),
                ),
            )
            // Workspace Body: Sidebar + Active Scenario View
            .child(
                h_flex()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    // Left Scenario Navigation Sidebar
                    .child(
                        v_flex()
                            .w(px(212.0))
                            .h_full()
                            .bg(sidebar_bg)
                            .border_r_1()
                            .border_color(border)
                            .p_2()
                            .gap_1()
                            .child(
                                div()
                                    .px_2()
                                    .py_1()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(muted)
                                    .child("GO / NO-GO SCENARIOS"),
                            )
                            .children(ScenarioTab::ALL.iter().copied().map(|tab| {
                                let selected = self.active_tab == tab;
                                div()
                                    .id(SharedString::from(format!("nav-{}", tab.code())))
                                    .cursor_pointer()
                                    .px_2()
                                    .py_2()
                                    .rounded_md()
                                    .border_1()
                                    .border_color(if selected {
                                        primary
                                    } else {
                                        gpui::transparent_black()
                                    })
                                    .bg(if selected {
                                        secondary
                                    } else {
                                        gpui::transparent_black()
                                    })
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.active_tab = tab;
                                        this.sandbox.update(cx, |s, cx| {
                                            s.set_tab_active(tab == ScenarioTab::Sandbox, cx);
                                        });
                                        cx.notify();
                                    }))
                                    .child(
                                        v_flex()
                                            .gap_0p5()
                                            .child(
                                                h_flex()
                                                    .gap_1p5()
                                                    .items_center()
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(primary)
                                                            .child(tab.code()),
                                                    )
                                                    .child(
                                                        div()
                                                            .text_sm()
                                                            .font_weight(if selected {
                                                                FontWeight::SEMIBOLD
                                                            } else {
                                                                FontWeight::MEDIUM
                                                            })
                                                            .child(tab.label()),
                                                    ),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(muted)
                                                    .child(tab.subtitle()),
                                            ),
                                    )
                            })),
                    )
                    // Right Active Scenario Panel
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .h_full()
                            .child(match self.active_tab {
                                ScenarioTab::Ime => self.ime.clone().into_any_element(),
                                ScenarioTab::Shell => self.shell.clone().into_any_element(),
                                ScenarioTab::Markdown => self.markdown.clone().into_any_element(),
                                ScenarioTab::DiffReview => {
                                    self.diff_review.clone().into_any_element()
                                }
                                ScenarioTab::Terminal => self.terminal.clone().into_any_element(),
                                ScenarioTab::Sandbox => self.sandbox.clone().into_any_element(),
                            }),
                    ),
            )
    }
}

fn main() {
    // REQUIRED on Windows for WebView2 rendering inside a GPUI window.
    #[cfg(target_os = "windows")]
    unsafe {
        std::env::set_var("GPUI_DISABLE_DIRECT_COMPOSITION", "true");
    }

    // REQUIRED on Linux for `gpui-webview`: WebKitGTK embeds only into X11 / XWayland windows.
    #[cfg(target_os = "linux")]
    let app = gpui_kit::platform::linux(WindowingModes::X11);
    #[cfg(not(target_os = "linux"))]
    let app = gpui_kit::application();

    app.with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        Theme::change(ThemeMode::Dark, None, cx);

        // Initialize Tray + Global Hotkey on the main thread AFTER platform event loop init (macOS requirement).
        let (shell_handles, shell_rx) = init_desktop_shell();

        let options = WindowOptions {
            window_bounds: Some(WindowBounds::centered(
                None,
                size(px(1400.0), px(900.0)),
                cx,
            )),
            window_min_size: Some(size(px(960.0), px(640.0))),
            ..TitleBar::window_options()
        };

        // `gpui_kit::open_window` automatically wraps our view in `gpui_kit::base::Root`.
        gpui_kit::open_window(options, cx, |window, cx| {
            cx.new(|cx| PocWorkbench::new(shell_handles, shell_rx, window, cx))
        })
        .detach_and_log_err(cx);

        cx.activate(true);
    });
}
