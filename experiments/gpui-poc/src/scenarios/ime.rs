//! Scenario 1: Chinese IME verification across single-line Input, multi-line Textarea,
//! and an inline Diff comment box.

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::{ActiveTheme as _, Sizable as _, h_flex, v_flex};
use gpui_kit::*;

const SAMPLE_CHINESE_TEXT: &str =
    "Mangosteen 原生 GPUI 桌面端：验证中文拼音/五笔候选框跟随、选词上屏、撤销与换行行为。";

pub struct ImeScenario {
    single_input: Entity<InputState>,
    composer_input: Entity<TextareaState>,
    inline_comment_input: Entity<InputState>,
    submitted_comments: Vec<String>,
    event_log: Vec<String>,
    _subscriptions: Vec<Subscription>,
}

impl ImeScenario {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let single_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("单行中文 IME 测试（任务标题 / 搜索框，按 Enter 记录）...")
        });
        let composer_input = cx.new(|cx| {
            TextareaState::new(window, cx).rows(5).placeholder(
                "多行 Composer 中文输入测试（支持 Shift+Enter / 换行、选区、候选词上屏）...",
            )
        });
        let inline_comment_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("在 +42 行添加行内 Diff Review 中文批注，按 Enter 提交...")
        });

        let sub_single = cx.subscribe_in(
            &single_input,
            window,
            |this, state, ev: &InputEvent, _window, cx| {
                let text = state.read(cx).value().to_string();
                this.record_event("SingleInput", ev, &text);
                cx.notify();
            },
        );
        let sub_composer = cx.subscribe_in(
            &composer_input,
            window,
            |this, state, ev: &InputEvent, _window, cx| {
                let text = state.read(cx).value().to_string();
                this.record_event("Composer", ev, &text);
                cx.notify();
            },
        );
        let sub_inline = cx.subscribe_in(
            &inline_comment_input,
            window,
            |this, state, ev: &InputEvent, window, cx| {
                let text = state.read(cx).value().to_string();
                this.record_event("InlineDiffComment", ev, &text);
                if matches!(ev, InputEvent::PressEnter { .. }) && !text.trim().is_empty() {
                    this.submitted_comments.push(text.trim().to_string());
                    state.update(cx, |s, cx| s.set_value("", window, cx));
                }
                cx.notify();
            },
        );

        Self {
            single_input,
            composer_input,
            inline_comment_input,
            submitted_comments: vec![
                "已有批注：这里建议增加中文 IME preedit 取消时的状态回滚检查。".to_string(),
            ],
            event_log: vec!["Ready — switch to Pinyin / Wubi / Rime and type below.".to_string()],
            _subscriptions: vec![sub_single, sub_composer, sub_inline],
        }
    }

    fn record_event(&mut self, source: &str, ev: &InputEvent, text: &str) {
        let label = match ev {
            InputEvent::Change => format!(
                "[{source}] Change -> {} chars ({} CJK, {} bytes)",
                text.chars().count(),
                count_cjk(text),
                text.len()
            ),
            InputEvent::PressEnter { secondary, shift } => {
                format!("[{source}] PressEnter (secondary={secondary}, shift={shift})")
            }
            InputEvent::Focus => format!("[{source}] Focus"),
            InputEvent::Blur => format!("[{source}] Blur"),
        };
        self.event_log.insert(0, label);
        self.event_log.truncate(12);
    }

    fn insert_sample(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.single_input.update(cx, |s, cx| {
            s.set_value("Phase 0 中文 IME 验收任务", window, cx);
        });
        self.composer_input.update(cx, |s, cx| {
            s.set_value(
                format!("{SAMPLE_CHINESE_TEXT}\n第二行：测试中英混排 Rust + TypeScript 光标定位。"),
                window,
                cx,
            );
        });
        cx.notify();
    }

    fn clear_all(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.single_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.composer_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        self.inline_comment_input
            .update(cx, |s, cx| s.set_value("", window, cx));
        cx.notify();
    }
}

fn count_cjk(text: &str) -> usize {
    text.chars()
        .filter(|&c| matches!(c as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3000..=0x303F))
        .count()
}

fn format_metrics(text: &str) -> String {
    format!(
        "Chars: {} | CJK: {} | Bytes: {} | Lines: {}",
        text.chars().count(),
        count_cjk(text),
        text.len(),
        text.lines().count().max(usize::from(!text.is_empty()))
    )
}

impl Render for ImeScenario {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let muted = theme.muted_foreground;
        let card_bg = theme.secondary;
        let green = theme.green;
        let red = theme.red;

        let single_val = self.single_input.read(cx).value().to_string();
        let composer_val = self.composer_input.read(cx).value().to_string();
        let inline_val = self.inline_comment_input.read(cx).value().to_string();

        v_flex()
            .id("scenario-ime")
            .size_full()
            .overflow_y_scroll()
            .p_4()
            .gap_4()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        v_flex()
                            .gap_1()
                            .child(
                                div()
                                    .text_base()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child("Scenario 1 — Chinese IME Input Verification"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .child("Verify candidate window tracking, preedit underline, Esc cancel, and multi-line CJK commit on macOS / Windows / Linux."),
                            ),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(
                                Button::new("ime-insert-sample")
                                    .small()
                                    .outline()
                                    .label("Insert Sample")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.insert_sample(window, cx);
                                    })),
                            )
                            .child(
                                Button::new("ime-clear")
                                    .small()
                                    .ghost()
                                    .label("Clear All")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.clear_all(window, cx);
                                    })),
                            ),
                    ),
            )
            // IME QA Hints Card
            .child(
                v_flex()
                    .p_3()
                    .rounded_md()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .gap_1()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("IME Manual Test Hints"),
                    )
                    .child(
                        div().text_xs().text_color(muted).child(
                            "1) Confirm IME candidate popup stays anchored to the caret in all 3 boxes (including inside the scrolled diff card).",
                        ),
                    )
                    .child(
                        div().text_xs().text_color(muted).child(
                            "2) Type Pinyin (e.g. `zhongwen`), press Backspace / Esc mid-composition, then commit with Space / Enter / digit keys.",
                        ),
                    )
                    .child(
                        div().text_xs().text_color(muted).child(
                            "3) Verify zero duplicate commits and accurate UTF-8 / CJK counts below.",
                        ),
                    ),
            )
            // 1. Single-line Input
            .child(
                v_flex()
                    .p_3()
                    .rounded_md()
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
                                    .child("1. Single-Line Input (Input + InputState)"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .child(format_metrics(&single_val)),
                            ),
                    )
                    .child(Input::new(&self.single_input))
                    .child(
                        div()
                            .text_xs()
                            .text_color(muted)
                            .child(format!("Committed: {:?}", single_val)),
                    ),
            )
            // 2. Multi-line Composer Textarea
            .child(
                v_flex()
                    .p_3()
                    .rounded_md()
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
                                    .child("2. Multi-Line Composer (Textarea + TextareaState)"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .child(format_metrics(&composer_val)),
                            ),
                    )
                    .child(Textarea::new(&self.composer_input))
                    .child(
                        div()
                            .text_xs()
                            .text_color(muted)
                            .child(format!("Committed preview: {:?}", composer_val)),
                    ),
            )
            // 3. Inline Diff Comment Box
            .child(
                v_flex()
                    .p_3()
                    .rounded_md()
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
                                    .child("3. Inline Diff Comment Box (Hunk Anchor Context)"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(muted)
                                    .child(format_metrics(&inline_val)),
                            ),
                    )
                    .child(
                        v_flex()
                            .rounded_sm()
                            .bg(card_bg)
                            .p_2()
                            .gap_1()
                            .font_family("monospace")
                            .text_xs()
                            .child(
                                div()
                                    .text_color(muted)
                                    .child("@@ -40,3 +40,4 @@ src/core/task_engine.rs"),
                            )
                            .child(
                                div()
                                    .text_color(red)
                                    .child("- 41 | let legacy = sync_commit(draft);"),
                            )
                            .child(
                                div()
                                    .text_color(green)
                                    .child("+ 42 | let committed = ime_buffer.commit_utf8(draft)?;"),
                            ),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(div().flex_1().child(Input::new(&self.inline_comment_input)))
                            .child(
                                Button::new("ime-submit-inline")
                                    .primary()
                                    .small()
                                    .label("Post Comment")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        let text =
                                            this.inline_comment_input.read(cx).value().to_string();
                                        if !text.trim().is_empty() {
                                            this.submitted_comments.push(text.trim().to_string());
                                            this.inline_comment_input.update(cx, |s, cx| {
                                                s.set_value("", window, cx);
                                            });
                                            cx.notify();
                                        }
                                    })),
                            ),
                    )
                    .children(self.submitted_comments.iter().enumerate().map(|(i, c)| {
                        div()
                            .px_2()
                            .py_1()
                            .rounded_sm()
                            .bg(card_bg)
                            .text_xs()
                            .child(format!("#{} {}", i + 1, c))
                    })),
            )
            // Recent InputEvent log
            .child(
                v_flex()
                    .p_3()
                    .rounded_md()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .gap_1()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("Recent InputEvent Log"),
                    )
                    .children(
                        self.event_log
                            .iter()
                            .map(|entry| div().text_xs().text_color(muted).child(entry.clone())),
                    ),
            )
    }
}
