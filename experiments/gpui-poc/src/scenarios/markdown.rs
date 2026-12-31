//! Scenario 3: 60Hz Streaming Markdown with incremental `TextViewState::push_str`,
//! `MessageScroller` scroll-anchor pinning, syntax highlighting, and live FPS/chunk telemetry.

use std::time::{Duration, Instant};

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::message_scroller::{MessageScroller, MessageScrollerState};
use gpui_kit::component::text::{TextView, TextViewState};
use gpui_kit::component::{ActiveTheme as _, Sizable as _, h_flex, v_flex};
use gpui_kit::*;
use gpui_poc::core::stream::{MarkdownTokenSource, StreamCoalescer};

struct StreamMessage {
    id: usize,
    role: &'static str,
    md_state: Entity<TextViewState>,
}

pub struct MarkdownScenario {
    messages: Vec<StreamMessage>,
    scroller_state: Entity<MessageScrollerState>,
    token_source: MarkdownTokenSource,
    coalescer: StreamCoalescer,
    is_streaming: bool,
    stream_task: Option<Task<()>>,
    last_fps: f32,
}

impl MarkdownScenario {
    pub fn new(cx: &mut Context<Self>) -> Self {
        let intro = cx.new(|cx| {
            TextViewState::markdown(
                "### Welcome to Scenario 3 (60Hz Streaming Markdown)\n\nClick **Start 60Hz Stream** to stream bilingual Chinese + English technical Markdown with Rust & TypeScript code blocks.\n\n- Scroll **up** during streaming: auto-scroll stops immediately (`Pinned`).\n- Scroll back to the **bottom** (or click **Jump to latest**): tail-following resumes automatically.",
                cx,
            )
        });
        let stream_msg = cx.new(|cx| TextViewState::markdown("", cx));

        let messages = vec![
            StreamMessage {
                id: 1,
                role: "System",
                md_state: intro,
            },
            StreamMessage {
                id: 2,
                role: "Agent Stream",
                md_state: stream_msg,
            },
        ];

        let scroller_state = cx.new(|cx| MessageScrollerState::new(messages.len(), cx));

        Self {
            messages,
            scroller_state,
            token_source: MarkdownTokenSource::new(),
            coalescer: StreamCoalescer::new(60),
            is_streaming: false,
            stream_task: None,
            last_fps: 0.0,
        }
    }

    fn toggle_stream(&mut self, cx: &mut Context<Self>) {
        if self.is_streaming {
            self.stop_stream(cx);
        } else {
            self.start_stream(cx);
        }
    }

    fn start_stream(&mut self, cx: &mut Context<Self>) {
        if self.is_streaming {
            return;
        }
        self.is_streaming = true;

        let task = cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(16))
                    .await;

                let keep_going = this
                    .update(cx, |this, cx| {
                        if !this.is_streaming {
                            return false;
                        }
                        let now = Instant::now();
                        // Simulate 2 rapid sub-frame token arrivals coalesced into 1 60Hz frame
                        let c1 = this.token_source.next_chunk(4);
                        let c2 = this.token_source.next_chunk(4);
                        this.coalescer.push_chunk(&c1);
                        this.coalescer.push_chunk(&c2);

                        if let Some(batch) = this.coalescer.flush_if_ready(now, false)
                            && let Some(last_msg) = this.messages.last()
                        {
                            let last_ix = this.messages.len() - 1;
                            last_msg
                                .md_state
                                .update(cx, |state, cx| state.push_str(&batch, cx));
                            this.scroller_state.update(cx, |scroller, cx| {
                                scroller.remeasure_items(last_ix..last_ix + 1, cx);
                            });
                        }

                        this.last_fps = this.coalescer.rolling_fps(now);
                        cx.notify();
                        true
                    })
                    .unwrap_or(false);

                if !keep_going {
                    break;
                }
            }
        });

        self.stream_task = Some(task);
        cx.notify();
    }

    fn stop_stream(&mut self, cx: &mut Context<Self>) {
        self.is_streaming = false;
        self.stream_task = None;
        self.last_fps = 0.0;
        cx.notify();
    }

    fn append_new_turn(&mut self, cx: &mut Context<Self>) {
        let next_id = self.messages.len() + 1;
        let md_state =
            cx.new(|cx| TextViewState::markdown(&format!("#### Agent Turn #{next_id}\n\n"), cx));
        self.messages.push(StreamMessage {
            id: next_id,
            role: "Agent Stream",
            md_state,
        });
        self.scroller_state.update(cx, |s, cx| {
            s.append(1, cx);
        });
        cx.notify();
    }

    fn reset(&mut self, cx: &mut Context<Self>) {
        self.stop_stream(cx);
        self.token_source.reset();
        self.coalescer.reset();
        if let Some(last) = self.messages.get(1) {
            last.md_state.update(cx, |s, cx| s.set_text("", cx));
        }
        self.messages.truncate(2);
        self.scroller_state.update(cx, |s, cx| {
            s.reset(self.messages.len(), cx);
        });
        cx.notify();
    }
}

impl Render for MarkdownScenario {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let card_bg = theme.secondary;
        let muted = theme.muted_foreground;
        let green = theme.green;
        let warning = theme.warning;

        let following_tail = self.scroller_state.read(cx).is_following_tail();
        let messages_snapshot: Vec<(usize, &'static str, Entity<TextViewState>)> = self
            .messages
            .iter()
            .map(|m| (m.id, m.role, m.md_state.clone()))
            .collect();

        v_flex()
            .size_full()
            .p_4()
            .gap_3()
            // Header & Controls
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
                                    .child("Scenario 3 — 60Hz Streaming Markdown & Scroll-Anchor Pinning"),
                            )
                            .child(
                                div().text_xs().text_color(muted).child(
                                    "Incremental `TextViewState::push_str` + `MessageScroller` + live syntax highlighting.",
                                ),
                            ),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(
                                Button::new("md-toggle-stream")
                                    .primary()
                                    .small()
                                    .label(if self.is_streaming {
                                        "Stop Stream"
                                    } else {
                                        "Start 60Hz Stream"
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.toggle_stream(cx);
                                    })),
                            )
                            .child(
                                Button::new("md-new-turn")
                                    .small()
                                    .outline()
                                    .label("+ New Message")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.append_new_turn(cx);
                                    })),
                            )
                            .child(
                                Button::new("md-jump-bottom")
                                    .small()
                                    .outline()
                                    .label("Jump to Bottom")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.scroller_state.update(cx, |s, cx| s.scroll_to_end(cx));
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("md-reset")
                                    .small()
                                    .ghost()
                                    .label("Reset")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.reset(cx);
                                    })),
                            ),
                    ),
            )
            // Live Telemetry Strip
            .child(
                h_flex()
                    .px_3()
                    .py_2()
                    .rounded_md()
                    .bg(card_bg)
                    .border_1()
                    .border_color(border)
                    .justify_between()
                    .flex_wrap()
                    .gap_3()
                    .text_xs()
                    .child(format!(
                        "Flush Rate: {:.1} Hz | Chunks: {} | Flushes: {} | Bytes: {} | Cycle: #{}",
                        self.last_fps,
                        self.coalescer.total_chunks_ingested,
                        self.coalescer.total_flushes,
                        self.coalescer.total_bytes_flushed,
                        self.token_source.cycle()
                    ))
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if following_tail { green } else { warning })
                            .child(if following_tail {
                                "Scroll Anchor: Following Tail (Auto-Scroll ON)"
                            } else {
                                "Scroll Anchor: Pinned by User (Auto-Scroll PAUSED)"
                            }),
                    ),
            )
            // Virtualized MessageScroller
            .child(
                div()
                    .flex_1()
                    .min_h_0()
                    .rounded_md()
                    .border_1()
                    .border_color(border)
                    .overflow_hidden()
                    .child(
                        MessageScroller::new(
                            "poc-markdown-feed",
                            self.scroller_state.clone(),
                            move |ix, _window, cx| {
                                let Some((id, role, md_state)) = messages_snapshot.get(ix) else {
                                    return div().into_any_element();
                                };
                                let theme = cx.theme();
                                v_flex()
                                    .w_full()
                                    .p_3()
                                    .gap_2()
                                    .border_b_1()
                                    .border_color(theme.border)
                                    .child(
                                        h_flex()
                                            .justify_between()
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(theme.muted_foreground)
                                                    .child(format!("#{id} · {role}")),
                                            ),
                                    )
                                    .child(
                                        TextView::new(md_state)
                                            .selectable(true)
                                            .stream_fade(true),
                                    )
                                    .into_any_element()
                            },
                        )
                        .scrollbar(true)
                        .jump_button(true),
                    ),
            )
    }
}
