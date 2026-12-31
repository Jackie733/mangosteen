//! Scenario 4: 3,200+ line multi-file Git Diff Review with syntax highlighting,
//! hunk headers, collapsible files, Split/Unified toggle, and interactive inline review comments.

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::diff::{
    Diff, DiffAnnotation, DiffFile, DiffHoverHighlight, DiffHunkSeparator, DiffLinePosition,
    DiffMode, DiffSide, DiffState,
};
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::{ActiveTheme as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use gpui_poc::core::diff_gen::{GeneratedDiff, generate_large_unified_diff};

#[derive(Clone)]
struct ReviewComment {
    id: String,
    position: DiffLinePosition,
    author: &'static str,
    body: String,
    draft_input: Option<Entity<InputState>>,
}

pub struct DiffReviewScenario {
    generated: GeneratedDiff,
    diff_state: Entity<DiffState>,
    comments: Vec<ReviewComment>,
    next_comment_id: usize,
    parse_error: Option<String>,
}

impl DiffReviewScenario {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let generated = generate_large_unified_diff();
        let (files, parse_error) = match DiffFile::parse(&generated.unified_patch) {
            Ok(files) => (files, None),
            Err(err) => (Vec::new(), Some(format!("DiffFile::parse error: {err}"))),
        };

        let diff_state = cx.new(|cx| DiffState::new(files, cx).with_mode(DiffMode::Split));

        // Pre-seed two realistic inline review annotations (one submitted, one interactive draft)
        let mut comments = Vec::new();
        if let Some(first) = generated.files.first() {
            comments.push(ReviewComment {
                id: "comment-seed-1".to_string(),
                position: DiffLinePosition::new(
                    first.path.clone(),
                    DiffSide::Modified,
                    first.first_modified_line,
                ),
                author: "Reviewer (Seed)",
                body: "中文评审意见：这里的 120Hz 帧合批阈值建议保持可配置，便于不同显示器刷新率压测。".to_string(),
                draft_input: None,
            });
        }
        if let Some(second) = generated.files.get(1) {
            let draft_input = cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("输入行内 Diff Review 中文批注，点击 Save 提交...")
            });
            comments.push(ReviewComment {
                id: "comment-seed-2".to_string(),
                position: DiffLinePosition::new(
                    second.path.clone(),
                    DiffSide::Modified,
                    second.first_modified_line,
                ),
                author: "You (Draft)",
                body: String::new(),
                draft_input: Some(draft_input),
            });
        }

        Self {
            generated,
            diff_state,
            comments,
            next_comment_id: 3,
            parse_error,
        }
    }

    fn open_inline_comment(
        &mut self,
        position: DiffLinePosition,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let id = format!("comment-{}", self.next_comment_id);
        self.next_comment_id += 1;
        let input = cx.new(|cx| {
            InputState::new(window, cx).placeholder(format!(
                "Add inline review comment on {}:{}...",
                position.path(),
                position.line()
            ))
        });
        self.comments.push(ReviewComment {
            id,
            position,
            author: "You (Draft)",
            body: String::new(),
            draft_input: Some(input),
        });
        cx.notify();
    }

    fn submit_comment(&mut self, comment_id: &str, cx: &mut Context<Self>) {
        if let Some(comment) = self.comments.iter_mut().find(|c| c.id == comment_id)
            && let Some(input) = comment.draft_input.take()
        {
            let text = input.read(cx).value().trim().to_string();
            if text.is_empty() {
                comment.draft_input = Some(input);
                return;
            }
            comment.author = "You";
            comment.body = text;
        }
        cx.notify();
    }

    fn delete_comment(&mut self, comment_id: &str, cx: &mut Context<Self>) {
        self.comments.retain(|c| c.id != comment_id);
        cx.notify();
    }
}

impl Render for DiffReviewScenario {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = cx.theme();
        let border = theme.border;
        let card_bg = theme.secondary;
        let muted = theme.muted_foreground;
        let green = theme.green;
        let red = theme.red;

        let current_mode = self.diff_state.read(cx).mode();
        let entity = cx.entity().clone();

        let annotations: Vec<DiffAnnotation> = self
            .comments
            .iter()
            .map(|c| {
                DiffAnnotation::line(SharedString::from(c.id.clone()), c.position.clone())
                    .full_width()
            })
            .collect();

        let comments_for_render = self.comments.clone();
        let entity_for_render = entity.clone();
        let entity_for_add = entity.clone();

        v_flex()
            .size_full()
            .p_4()
            .gap_3()
            // Header + Mode & Collapse controls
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
                                    .child("Scenario 4 — 3,200+ Line Multi-File Diff Review"),
                            )
                            .child(
                                h_flex()
                                    .gap_2()
                                    .text_xs()
                                    .text_color(muted)
                                    .child(format!(
                                        "{} lines · {} files · {} hunks",
                                        self.generated.total_lines,
                                        self.generated.files.len(),
                                        self.generated.total_hunks
                                    ))
                                    .child(
                                        div()
                                            .text_color(green)
                                            .child(format!("+{}", self.generated.total_additions)),
                                    )
                                    .child(
                                        div()
                                            .text_color(red)
                                            .child(format!("-{}", self.generated.total_deletions)),
                                    )
                                    .child(format!("· {} inline comments", self.comments.len())),
                            ),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(
                                Button::new("diff-mode-toggle")
                                    .primary()
                                    .small()
                                    .label(match current_mode {
                                        DiffMode::Split => "Switch to Unified",
                                        _ => "Switch to Split",
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let next = match this.diff_state.read(cx).mode() {
                                            DiffMode::Split => DiffMode::Unified,
                                            _ => DiffMode::Split,
                                        };
                                        this.diff_state
                                            .update(cx, |state, cx| state.set_mode(next, cx));
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("diff-collapse-all")
                                    .small()
                                    .outline()
                                    .label("Collapse All")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.diff_state.update(cx, |state, cx| {
                                            state.set_all_files_collapsed(true, cx);
                                        });
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("diff-expand-all")
                                    .small()
                                    .outline()
                                    .label("Expand All")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.diff_state.update(cx, |state, cx| {
                                            state.set_all_files_collapsed(false, cx);
                                        });
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("diff-add-top-comment")
                                    .small()
                                    .outline()
                                    .label("+ Comment Top Visible Line")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        let pos = this
                                            .diff_state
                                            .read(cx)
                                            .top_visible_line(DiffSide::Modified)
                                            .or_else(|| {
                                                this.generated.files.first().map(|f| {
                                                    DiffLinePosition::new(
                                                        f.path.clone(),
                                                        DiffSide::Modified,
                                                        f.first_modified_line,
                                                    )
                                                })
                                            });
                                        if let Some(pos) = pos {
                                            this.open_inline_comment(pos, window, cx);
                                        }
                                    })),
                            ),
                    ),
            )
            // File quick-jump & collapse strip
            .child(h_flex().gap_2().flex_wrap().children(
                self.generated.files.iter().enumerate().map(|(ix, file)| {
                    let path_jump = file.path.clone();
                    let path_toggle = file.path.clone();
                    let collapsed = self.diff_state.read(cx).is_file_collapsed(&file.path);
                    let short_name = file
                        .path
                        .rsplit('/')
                        .next()
                        .unwrap_or(file.path.as_str())
                        .to_string();

                    h_flex()
                        .gap_1()
                        .px_2()
                        .py_1()
                        .rounded_sm()
                        .bg(card_bg)
                        .border_1()
                        .border_color(border)
                        .text_xs()
                        .child(
                            Button::new(("diff-jump", ix))
                                .xsmall()
                                .ghost()
                                .label(format!(
                                    "{} (+{}/-{})",
                                    short_name, file.additions, file.deletions
                                ))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.diff_state.update(cx, |s, cx| {
                                        s.set_file_collapsed(&path_jump, false, cx);
                                        s.scroll_to_file(&path_jump, cx);
                                    });
                                    cx.notify();
                                })),
                        )
                        .child(
                            Button::new(("diff-fold", ix))
                                .xsmall()
                                .ghost()
                                .label(if collapsed { "Expand" } else { "Fold" })
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    let next =
                                        !this.diff_state.read(cx).is_file_collapsed(&path_toggle);
                                    this.diff_state.update(cx, |s, cx| {
                                        s.set_file_collapsed(&path_toggle, next, cx);
                                    });
                                    cx.notify();
                                })),
                        )
                }),
            ))
            // Parse error banner (if any)
            .when_some(self.parse_error.clone(), |this, err| {
                this.child(
                    div()
                        .p_2()
                        .rounded_md()
                        .bg(card_bg)
                        .text_xs()
                        .text_color(red)
                        .child(err),
                )
            })
            // Virtualized Diff Surface
            .child(
                div()
                    .flex_1()
                    .min_h_0()
                    .rounded_md()
                    .border_1()
                    .border_color(border)
                    .overflow_hidden()
                    .child(
                        Diff::new(&self.diff_state)
                            .size_full()
                            .line_number(true)
                            .syntax_highlight(true)
                            .sticky_header(true)
                            .hover_highlight(DiffHoverHighlight::Both)
                            .hunk_separator(DiffHunkSeparator::Metadata)
                            .annotations(annotations)
                            .on_add_annotation(move |range, window, cx| {
                                let pos = DiffLinePosition::new(
                                    range.path().clone(),
                                    range.end_side(),
                                    range.end(),
                                );
                                entity_for_add.update(cx, |this, cx| {
                                    this.open_inline_comment(pos, window, cx);
                                });
                            })
                            .render_annotation(move |annotation, _window, cx| {
                                let theme = cx.theme();
                                let ann_id = annotation.id();
                                let matched = comments_for_render
                                    .iter()
                                    .find(|c| {
                                        ann_id == &ElementId::Name(SharedString::from(c.id.clone()))
                                    })
                                    .cloned();

                                let Some(comment) = matched else {
                                    return div().into_any_element();
                                };

                                let id_save = comment.id.clone();
                                let id_delete = comment.id.clone();
                                let entity_save = entity_for_render.clone();
                                let entity_delete = entity_for_render.clone();

                                v_flex()
                                    .w_full()
                                    .p_2()
                                    .gap_2()
                                    .bg(theme.secondary)
                                    .border_t_1()
                                    .border_b_1()
                                    .border_color(theme.border)
                                    .child(
                                        h_flex()
                                            .justify_between()
                                            .items_center()
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .child(format!(
                                                        "{} · {}:{} ({:?})",
                                                        comment.author,
                                                        comment.position.path(),
                                                        comment.position.line(),
                                                        comment.position.side()
                                                    )),
                                            )
                                            .child(
                                                Button::new(SharedString::from(format!(
                                                    "del-{}",
                                                    comment.id
                                                )))
                                                .xsmall()
                                                .ghost()
                                                .label("Delete")
                                                .on_click(move |_, _, cx| {
                                                    entity_delete.update(cx, |this, cx| {
                                                        this.delete_comment(&id_delete, cx);
                                                    });
                                                }),
                                            ),
                                    )
                                    .child(if let Some(input) = comment.draft_input {
                                        h_flex()
                                            .gap_2()
                                            .child(div().flex_1().child(Input::new(&input)))
                                            .child(
                                                Button::new(SharedString::from(format!(
                                                    "save-{}",
                                                    comment.id
                                                )))
                                                .primary()
                                                .xsmall()
                                                .label("Save")
                                                .on_click(move |_, _, cx| {
                                                    entity_save.update(cx, |this, cx| {
                                                        this.submit_comment(&id_save, cx);
                                                    });
                                                }),
                                            )
                                            .into_any_element()
                                    } else {
                                        div()
                                            .text_xs()
                                            .text_color(theme.foreground)
                                            .child(comment.body)
                                            .into_any_element()
                                    })
                                    .into_any_element()
                            }),
                    ),
            )
    }
}
