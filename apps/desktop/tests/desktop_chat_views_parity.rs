//! Headless parity test suite for Phase 5 Wave 5B Chat, Worklog, Elicitation & Composer Views.
//!
//! Runs with `--no-default-features` (zero GUI/windowing dependencies):
//! `cargo test -p mgs-desktop --no-default-features --test desktop_chat_views_parity`

use mgs_desktop::views::chat::{
    ApprovalRiskTone, ElicitationCardModel, HeaderQuickAction, ProcessTimelineNode,
    SECRET_MASK_DISPLAY, ScrollFollowState, SelectionIslandState, StatusPillTone, StepDetailModel,
    StepStatus, TaskHeaderModel, WorklogTimelineBlock, active_inspector_artifact,
    build_process_timeline, build_step_summary_line, build_worklog_blocks_from_message,
    clear_active_inspector_artifact, extract_html_artifacts_from_markdown, format_branch_badge,
    set_active_inspector_artifact,
};
use mgs_desktop::views::composer::{
    BranchSelectOutcome, BranchWorkspacePickerModel, ComposerAttachmentChip, ComposerDockModel,
    ModelEffortPickerState, ParsedSlashInvocation, ProjectBranchOption, SlashEntryKind,
    apply_at_mention, apply_slash_selection, collect_code_root_files, detect_at_mention_trigger,
    detect_paste_kind, detect_slash_trigger, filter_slash_commands, match_file_mentions,
    parse_submitted_slash_command,
};
use mgs_protocol::git::TaskDiffStats;
use mgs_protocol::runs::{
    AgentAction, ElicitationAction, ElicitationField, ElicitationFieldKind, ElicitationMode,
    ElicitationOption, ElicitationValue, PendingElicitationItem, RunToolCategory, RunTraceEvent,
    RunTraceEventPayload,
};
use mgs_protocol::task::{
    BranchRefSource, DiscoveredSkill, PasteBlockKind, SkillSource, SlashCommandKind,
    TaskBranchMode, TaskDerivedStatus, TaskDetail, TaskInteractionMode, TaskMessage,
    TaskMessageRole, TaskMessageStepSummary, TaskState, TaskStatus, TaskTier, TaskWorktreeState,
};
use serde_json::json;

fn sample_skills() -> Vec<DiscoveredSkill> {
    vec![
        DiscoveredSkill {
            name: "deploy-staging".to_string(),
            description: "Deploy current branch to staging cluster".to_string(),
            path: ".agents/skills/deploy-staging/SKILL.md".to_string(),
            source: SkillSource::Project,
        },
        DiscoveredSkill {
            name: "coss".to_string(),
            description: "Build accessible UI components".to_string(),
            path: "~/.agents/skills/coss/SKILL.md".to_string(),
            source: SkillSource::User,
        },
        // Duplicate of core command `/plan` must be deduplicated cleanly
        DiscoveredSkill {
            name: "plan".to_string(),
            description: "Duplicate skill should be ignored".to_string(),
            path: ".agents/skills/plan/SKILL.md".to_string(),
            source: SkillSource::Project,
        },
    ]
}

#[test]
fn slash_command_parsing_filtering_and_skill_application() {
    let skills = sample_skills();

    // 1. Trigger detection only at start of input, stops after whitespace
    let trig = detect_slash_trigger("/dep", 4).expect("should detect /dep");
    assert_eq!(trig.start_byte, 0);
    assert_eq!(trig.end_byte, 4);
    assert_eq!(trig.query, "dep");
    assert!(detect_slash_trigger("hello /plan", 11).is_none());
    assert!(detect_slash_trigger("/plan implement feature", 23).is_none());

    // 2. Project vs General filtering
    let project_all = filter_slash_commands(false, &skills, "");
    assert!(project_all.iter().any(|e| e.id == "review"));
    assert!(project_all.iter().any(|e| e.id == "check"));
    assert!(project_all.iter().any(|e| e.id == "clear"));
    assert!(
        project_all
            .iter()
            .any(|e| e.id == "deploy-staging" && e.kind == SlashEntryKind::Skill)
    );
    // Core `/plan` is not duplicated by the similarly-named skill
    assert_eq!(project_all.iter().filter(|e| e.id == "plan").count(), 1);

    let general_all = filter_slash_commands(true, &skills, "");
    assert!(!general_all.iter().any(|e| e.id == "review"));
    assert!(!general_all.iter().any(|e| e.id == "check"));
    assert!(general_all.iter().any(|e| e.id == "plan"));
    assert!(general_all.iter().any(|e| e.id == "clear"));

    // 3. Query filtering & ranking
    let filtered = filter_slash_commands(false, &skills, "dep");
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].id, "deploy-staging");

    let (next_text, skill_name) = apply_slash_selection("/dep", &trig, &filtered[0]);
    assert_eq!(next_text, "/deploy-staging ");
    assert_eq!(skill_name.as_deref(), Some("deploy-staging"));

    // 4. Submitted invocation parsing
    assert_eq!(
        parse_submitted_slash_command("/clear", false, &skills),
        ParsedSlashInvocation::ClearDraft
    );
    assert_eq!(
        parse_submitted_slash_command("/plan refine scroll pinning", false, &skills),
        ParsedSlashInvocation::Core {
            command: SlashCommandKind::Plan,
            remainder: "refine scroll pinning".to_string(),
        }
    );
    assert_eq!(
        parse_submitted_slash_command("/deploy-staging canary", false, &skills),
        ParsedSlashInvocation::Skill {
            skill_name: "deploy-staging".to_string(),
            remainder: "canary".to_string(),
        }
    );
    // `/review` is treated as plain text in General workspace
    assert_eq!(
        parse_submitted_slash_command("/review", true, &skills),
        ParsedSlashInvocation::PlainText("/review".to_string())
    );
}

#[test]
fn at_file_mention_matching_and_code_root_collection() {
    // 1. Trigger detection: works after CJK/whitespace, ignores email addresses
    let text = "请检查 @task_eng";
    let trig = detect_at_mention_trigger(text, text.len()).expect("should detect @task_eng");
    assert_eq!(trig.query, "task_eng");
    assert!(detect_at_mention_trigger("contact dev@example.com", 23).is_none());

    // 2. Ranking: exact basename > basename prefix > path substring > fuzzy subsequence
    let files = vec![
        "src/core/task_store.rs".to_string(),
        "src/core/task_engine.rs".to_string(),
        "apps/desktop-gpui/src/views/chat/timeline.rs".to_string(),
        "tests/core/task_engine_test.rs".to_string(),
    ];
    let ranked = match_file_mentions(&files, "task_engine.rs", 5);
    assert_eq!(ranked[0].path, "src/core/task_engine.rs");
    assert_eq!(ranked[0].score, 1000);

    let fuzzy = match_file_mentions(&files, "te.rs", 5);
    assert!(fuzzy.iter().any(|c| c.path == "src/core/task_engine.rs"));

    let (inserted, mention) = apply_at_mention(text, &trig, &ranked[0].path);
    assert_eq!(inserted, "请检查 @src/core/task_engine.rs ");
    assert_eq!(mention.path, "src/core/task_engine.rs");

    // 3. Bounded directory traversal skips .git and target
    let tmp = tempfile::tempdir().expect("tempdir");
    std::fs::create_dir_all(tmp.path().join(".git")).unwrap();
    std::fs::create_dir_all(tmp.path().join("target")).unwrap();
    std::fs::create_dir_all(tmp.path().join("src")).unwrap();
    std::fs::write(tmp.path().join(".git/HEAD"), "ref: refs/heads/main").unwrap();
    std::fs::write(tmp.path().join("target/out.bin"), "bin").unwrap();
    std::fs::write(tmp.path().join("src/main.rs"), "fn main() {}").unwrap();

    let collected = collect_code_root_files(tmp.path(), 50);
    assert_eq!(collected, vec!["src/main.rs".to_string()]);
}

#[test]
fn worklog_timeline_grouping_subagents_explore_and_step_detail() {
    let events = vec![
        RunTraceEvent {
            seq: 1,
            ts: 1_000,
            payload: RunTraceEventPayload::Thinking {
                turn_index: 1,
                text: "Let me inspect the task engine and store first.".to_string(),
                duration_ms: Some(400),
                truncated: None,
            },
        },
        RunTraceEvent {
            seq: 2,
            ts: 1_100,
            payload: RunTraceEventPayload::ToolStart {
                turn_index: 1,
                call_id: "call-read-1".to_string(),
                parent_call_id: None,
                tool_name: "read_file".to_string(),
                category: RunToolCategory::Read,
                summary: "src/core/task_engine.rs".to_string(),
                input_text: Some("path=src/core/task_engine.rs".to_string()),
                input_truncated: None,
                files_touched: Some(vec!["src/core/task_engine.rs".to_string()]),
                mgs_command: None,
            },
        },
        RunTraceEvent {
            seq: 3,
            ts: 1_250,
            payload: RunTraceEventPayload::ToolEnd {
                turn_index: 1,
                call_id: "call-read-1".to_string(),
                parent_call_id: None,
                tool_name: "read_file".to_string(),
                category: RunToolCategory::Read,
                summary: "src/core/task_engine.rs".to_string(),
                output: Some("ok".to_string()),
                output_bytes: Some(2),
                output_truncated: None,
                is_error: Some(false),
                exit_code: Some(0),
                duration_ms: Some(150),
                files_touched: Some(vec!["src/core/task_engine.rs".to_string()]),
                mgs_command: None,
            },
        },
        RunTraceEvent {
            seq: 4,
            ts: 1_300,
            payload: RunTraceEventPayload::ToolStart {
                turn_index: 1,
                call_id: "call-search-1".to_string(),
                parent_call_id: None,
                tool_name: "grep".to_string(),
                category: RunToolCategory::Search,
                summary: "rg resolve_elicitation".to_string(),
                input_text: Some("rg resolve_elicitation".to_string()),
                input_truncated: None,
                files_touched: None,
                mgs_command: None,
            },
        },
        RunTraceEvent {
            seq: 5,
            ts: 1_450,
            payload: RunTraceEventPayload::ToolEnd {
                turn_index: 1,
                call_id: "call-search-1".to_string(),
                parent_call_id: None,
                tool_name: "grep".to_string(),
                category: RunToolCategory::Search,
                summary: "rg resolve_elicitation".to_string(),
                output: Some("3 matches".to_string()),
                output_bytes: Some(9),
                output_truncated: None,
                is_error: Some(false),
                exit_code: Some(0),
                duration_ms: Some(150),
                files_touched: None,
                mgs_command: None,
            },
        },
        // Subagent with a nested child tool call
        RunTraceEvent {
            seq: 6,
            ts: 1_500,
            payload: RunTraceEventPayload::ToolStart {
                turn_index: 1,
                call_id: "call-sub-1".to_string(),
                parent_call_id: None,
                tool_name: "spawn_agent".to_string(),
                category: RunToolCategory::Subagent,
                summary: "Audit elicitation schema".to_string(),
                input_text: Some("audit schema".to_string()),
                input_truncated: None,
                files_touched: None,
                mgs_command: None,
            },
        },
        RunTraceEvent {
            seq: 7,
            ts: 1_550,
            payload: RunTraceEventPayload::ToolStart {
                turn_index: 1,
                call_id: "call-child-1".to_string(),
                parent_call_id: Some("call-sub-1".to_string()),
                tool_name: "bash".to_string(),
                category: RunToolCategory::Bash,
                summary: "cargo test".to_string(),
                input_text: Some("cargo test".to_string()),
                input_truncated: None,
                files_touched: None,
                mgs_command: None,
            },
        },
        RunTraceEvent {
            seq: 8,
            ts: 1_750,
            payload: RunTraceEventPayload::ToolEnd {
                turn_index: 1,
                call_id: "call-child-1".to_string(),
                parent_call_id: Some("call-sub-1".to_string()),
                tool_name: "bash".to_string(),
                category: RunToolCategory::Bash,
                summary: "cargo test".to_string(),
                output: Some("test result: ok".to_string()),
                output_bytes: Some(15),
                output_truncated: None,
                is_error: Some(false),
                exit_code: Some(0),
                duration_ms: Some(200),
                files_touched: None,
                mgs_command: None,
            },
        },
        RunTraceEvent {
            seq: 9,
            ts: 1_800,
            payload: RunTraceEventPayload::ToolEnd {
                turn_index: 1,
                call_id: "call-sub-1".to_string(),
                parent_call_id: None,
                tool_name: "spawn_agent".to_string(),
                category: RunToolCategory::Subagent,
                summary: "Audit elicitation schema".to_string(),
                output: Some("clean".to_string()),
                output_bytes: Some(5),
                output_truncated: None,
                is_error: Some(false),
                exit_code: Some(0),
                duration_ms: Some(300),
                files_touched: None,
                mgs_command: None,
            },
        },
        // Failing command stays prominent (not folded)
        RunTraceEvent {
            seq: 10,
            ts: 1_900,
            payload: RunTraceEventPayload::ToolEnd {
                turn_index: 1,
                call_id: "call-cmd-fail".to_string(),
                parent_call_id: None,
                tool_name: "bash".to_string(),
                category: RunToolCategory::Bash,
                summary: "cargo clippy".to_string(),
                output: Some("warning: unused variable".to_string()),
                output_bytes: Some(24),
                output_truncated: Some(true),
                is_error: Some(true),
                exit_code: Some(101),
                duration_ms: Some(1_200),
                files_touched: None,
                mgs_command: None,
            },
        },
    ];

    let nodes = build_process_timeline(&events, None, None);
    // Thinking + read + search fold into a single ExploreGroup
    assert!(matches!(
        &nodes[0],
        ProcessTimelineNode::ExploreGroup {
            steps,
            thinking_count: 1,
            ..
        } if steps.len() == 2
    ));
    // Subagent nests child tool call
    assert!(matches!(
        &nodes[1],
        ProcessTimelineNode::Tool {
            id,
            children,
            ..
        } if id == "call-sub-1" && children.len() == 1 && children[0].id == "call-child-1"
    ));
    // Failing command remains top-level and inspects cleanly via StepDetailModel
    if let ProcessTimelineNode::Tool { step, children, .. } = &nodes[2] {
        assert_eq!(step.status, StepStatus::Error);
        let detail = StepDetailModel::from_step(step, children.len());
        assert_eq!(detail.category_label, "Command");
        assert_eq!(detail.exit_code, Some(101));
        assert!(detail.output_truncated);
        assert_eq!(detail.duration_label.as_deref(), Some("1.2s"));
    } else {
        panic!("expected top-level error Tool node at index 2");
    }

    // Build WorklogTimelineBlocks from TaskMessage + traces
    let msg = TaskMessage {
        delegation: None,
        id: "msg-1".to_string(),
        role: TaskMessageRole::Assistant,
        at: 2_000,
        text: "Finished auditing the schema and fixed the warning.".to_string(),
        mode: Some(TaskInteractionMode::Auto),
        run_id: Some("run-1".to_string()),
        harness: Some("codex".to_string()),
        model: Some("gpt-5.4".to_string()),
        effective_model: None,
        model_fallback: None,
        attachments: None,
        mentions: None,
        paste_blocks: None,
        slash_command: None,
        skill_name: None,
        steps_summary: Some(TaskMessageStepSummary {
            thinking_ms: Some(1_200),
            read_files: 2,
            edited_files: vec!["src/a/mod.rs".to_string(), "src/b/mod.rs".to_string()],
            edited_files_count: Some(2),
            commands_run: 2,
            commands_failed: 1,
            total_tools: 4,
        }),
        blocks: None,
        checkpoint: None,
        review_report: None,
        consultation: None,
        checks_snapshot: None,
        questions: None,
    };

    let summary_line = build_step_summary_line(msg.steps_summary.as_ref().unwrap());
    assert!(summary_line.contains("a/mod.rs, b/mod.rs"));
    assert!(summary_line.contains("1 failed"));

    let blocks = build_worklog_blocks_from_message(&msg, &events, None, None);
    assert_eq!(blocks.len(), 2);
    assert!(matches!(
        &blocks[0],
        WorklogTimelineBlock::Steps { error_count: 1, .. }
    ));
    assert!(matches!(
        &blocks[1],
        WorklogTimelineBlock::Prose { text, .. } if text.contains("Finished auditing")
    ));
}

#[test]
fn elicitation_form_validation_recommended_apply_secret_masking_and_url_mode() {
    let form_item = PendingElicitationItem {
        elicitation_id: "elicit-1".to_string(),
        run_id: "run-99".to_string(),
        root: "/repo".to_string(),
        project_id: Some("proj-1".to_string()),
        task_id: "task-1".to_string(),
        action: AgentAction::Turn,
        harness: "codex".to_string(),
        tool_call_id: Some("tc-1".to_string()),
        mode: Some(ElicitationMode::Form),
        source: None,
        url: None,
        server_name: Some("deploy-mcp".to_string()),
        message: "Choose deployment strategy and optional API token.".to_string(),
        fields: vec![
            ElicitationField {
                key: "strategy".to_string(),
                kind: ElicitationFieldKind::SingleSelect,
                header: Some("Strategy".to_string()),
                title: "Deployment strategy".to_string(),
                description: None,
                required: true,
                options: Some(vec![
                    ElicitationOption {
                        value: "canary".to_string(),
                        label: "Canary rollout".to_string(),
                        description: Some("Low risk staged rollout".to_string()),
                        recommended: Some(true),
                    },
                    ElicitationOption {
                        value: "all_at_once".to_string(),
                        label: "All at once".to_string(),
                        description: None,
                        recommended: None,
                    },
                ]),
                default_value: None,
                custom_field_key: None,
                custom_placeholder: None,
                custom_replaces_selection: None,
                secret: None,
                format: None,
                min_length: None,
                max_length: None,
                min_items: None,
                max_items: None,
                minimum: None,
                maximum: None,
                integer: None,
            },
            ElicitationField {
                key: "api_token".to_string(),
                kind: ElicitationFieldKind::Text,
                header: Some("Token".to_string()),
                title: "API Token".to_string(),
                description: None,
                required: false,
                options: None,
                default_value: None,
                custom_field_key: None,
                custom_placeholder: None,
                custom_replaces_selection: None,
                secret: Some(true),
                format: None,
                min_length: Some(4),
                max_length: None,
                min_items: None,
                max_items: None,
                minimum: None,
                maximum: None,
                integer: None,
            },
        ],
        requested_at: 1000,
    };

    let mut card = ElicitationCardModel::new(form_item);
    assert_eq!(card.risk_tone, ApprovalRiskTone::Danger); // secret field -> elevated risk
    assert!(card.can_apply_recommended());

    // Before filling required field, validation fails and `to_answer_request` returns Err
    assert!(!card.validate().ok);
    assert!(
        card.to_answer_request(None, ElicitationAction::Accept)
            .is_err()
    );

    // Secret field masking (`••••••`) + reveal toggle + minLength validation
    card.set_text("api_token", "ab");
    assert_eq!(
        card.display_text_for_field("api_token"),
        SECRET_MASK_DISPLAY
    );
    card.toggle_secret_reveal("api_token");
    assert_eq!(card.display_text_for_field("api_token"), "ab");
    card.toggle_secret_reveal("api_token");
    assert_eq!(
        card.display_text_for_field("api_token"),
        SECRET_MASK_DISPLAY
    );

    // Applying recommended fills required `strategy = "canary"`
    let rec = card.apply_all_recommended();
    assert_eq!(
        rec.get("strategy"),
        Some(&ElicitationValue::String("canary".to_string()))
    );
    // Still fails minLength on api_token ("ab" < 4) until fixed
    assert!(!card.validate().ok);

    card.set_text("api_token", "tok_live_9876");
    assert!(card.validate().ok);
    let req = card
        .to_answer_request(Some("local".to_string()), ElicitationAction::Accept)
        .expect("valid request");
    assert_eq!(req.run_id, "run-99");
    assert_eq!(req.elicitation_id, "elicit-1");
    assert_eq!(req.action, "accept");
    assert_eq!(
        req.content.as_ref().and_then(|v| v.get("strategy")),
        Some(&json!("canary"))
    );

    // URL mode blocks unsafe javascript: URLs and permits https:
    let mut url_item = card.item.clone();
    url_item.mode = Some(ElicitationMode::Url);
    url_item.fields.clear();
    url_item.url = Some("javascript:alert(1)".to_string());
    let unsafe_url_card = ElicitationCardModel::new(url_item.clone());
    assert!(unsafe_url_card.safe_url().is_none());

    url_item.url = Some("https://auth.example.com/oauth?code=1".to_string());
    let safe_url_card = ElicitationCardModel::new(url_item);
    assert_eq!(
        safe_url_card.url_host().as_deref(),
        Some("auth.example.com")
    );
}

#[test]
fn scroll_follow_state_pinning_and_jump_to_latest() {
    let mut scroll = ScrollFollowState::new();
    assert!(scroll.is_following_tail());
    assert_eq!(scroll.jump_pill_label(), None);
    assert!(scroll.on_stream_append());

    // User scrolls up: freezes auto-scroll and records unread updates
    scroll.on_user_scroll_up(Some(4));
    assert!(scroll.is_pinned());
    assert_eq!(scroll.pinned_anchor_index(), Some(4));
    assert_eq!(scroll.jump_pill_label().as_deref(), Some("Jump to latest"));

    assert!(!scroll.on_stream_append());
    assert!(!scroll.on_stream_append());
    assert_eq!(scroll.unread_updates(), 2);
    assert_eq!(
        scroll.jump_pill_label().as_deref(),
        Some("Jump to latest (2)")
    );

    // Clicking "Jump to latest" resumes tail-following & clears unread badge
    scroll.jump_to_latest();
    assert!(scroll.is_following_tail());
    assert_eq!(scroll.unread_updates(), 0);
    assert_eq!(scroll.jump_pill_label(), None);
    assert!(scroll.on_stream_append());

    // Switching tasks resets even if pinned
    scroll.on_user_scroll_up(Some(1));
    scroll.on_task_switch();
    assert!(scroll.is_following_tail());
}

#[test]
fn html_artifact_card_extraction_and_inspector_handoff() {
    let md = r#"
Here is the interactive dashboard prototype:

```html title="Revenue Dashboard"
<!DOCTYPE html>
<html>
<head><title>Ignored Fallback Title</title></head>
<body class="p-4 flex flex-col gap-3">
  <canvas id="revChart"></canvas>
  <script>new Chart(document.getElementById('revChart'), { type: 'bar' });</script>
</body>
</html>
```

And a regular Rust snippet that must NOT become an HTML card:

```rust
fn main() { println!("hello"); }
```

And an unclosed streaming HTML fence:

~~~html
<!DOCTYPE html><html><head><title>Live Prototype</title></head><body><h1>Streaming
"#;

    let closed_only = extract_html_artifacts_from_markdown(md, false);
    assert_eq!(closed_only.len(), 1);
    assert_eq!(closed_only[0].title, "Revenue Dashboard");
    assert!(closed_only[0].auto_previewable);
    assert!(closed_only[0].needs_chart_js);
    assert!(closed_only[0].needs_utility_css);
    assert!(!closed_only[0].is_unclosed_streaming);

    let with_streaming = extract_html_artifacts_from_markdown(md, true);
    assert_eq!(with_streaming.len(), 2);
    assert_eq!(with_streaming[1].title, "Live Prototype");
    assert!(with_streaming[1].is_unclosed_streaming);

    // Verify inspector handoff slot (0 WebViews inline -> opens in RightInspectorPanel)
    clear_active_inspector_artifact();
    set_active_inspector_artifact(Some("task-42".to_string()), closed_only[0].clone());
    let queued = active_inspector_artifact().expect("artifact should be queued");
    assert_eq!(queued.task_id.as_deref(), Some("task-42"));
    assert_eq!(queued.card.title, "Revenue Dashboard");
    clear_active_inspector_artifact();
}

#[test]
fn header_selection_branch_picker_model_picker_and_composer_draft_parity() {
    // 1. TaskHeaderModel inline edit & branch formatting
    let detail = TaskDetail {
        recovery_target: None,
        native_review_targets: None,
        state: TaskState {
            schema_version: 7,
            id: "task-7".to_string(),
            title: "Original Task".to_string(),
            title_source: None,
            status: TaskStatus::Open,
            pinned: Some(false),
            revision: 1,
            mode: TaskInteractionMode::Auto,
            tier: TaskTier::Standard,
            worktree: TaskWorktreeState {
                enabled: true,
                branch_mode: Some(TaskBranchMode::Spawn),
                branch_owned: Some(true),
                path: Some("/tmp/wt-7".to_string()),
                branch: Some("task/task-7".to_string()),
                base_branch: Some("main".to_string()),
                base_ref: None,
                base_head: None,
                setup_status: None,
                setup_error: None,
                copied_files: None,
                recycled_at: None,
            },
            messages: Vec::new(),
            queued_turns: Vec::new(),
            runs: Vec::new(),
            provider_sessions: Default::default(),
            next_dispatch_seq: None,
            latest_checks: None,
            latest_review: None,
            delivery: None,
            attachments: Vec::new(),
            attention_reason: None,
            compacted_summary: None,
            compacted_up_to_message_id: None,
            compacted_files: None,
            promoted_to: None,
            handed_off_from: None,
            handed_off_to: None,
            created_at: 1,
            updated_at: 2,
            closed_at: None,
        },
        derived_status: TaskDerivedStatus::ReadyToDeliver,
        plan_markdown: None,
        diff_stats: TaskDiffStats {
            additions: 42,
            deletions: 7,
            files_changed: 3,
        },
        checks_stale: false,
        review_stale: false,
        checks_base_drifted: None,
        review_base_drifted: None,
        behind_commits: None,
        current_base_branch_head: None,
        current_code_tree_hash: None,
        is_running: false,
        waiting_elicitation_count: 0,
    };

    let mut header = TaskHeaderModel::from_task_detail(
        Some("proj-1".into()),
        Some("workbench".into()),
        &detail,
        false,
        false,
    );
    assert_eq!(header.status_tone, StatusPillTone::Success);
    assert_eq!(header.branch_badge.as_deref(), Some("task/task-7 → main"));
    assert!(
        header
            .available_quick_actions()
            .contains(&HeaderQuickAction::Deliver)
    );
    assert!(
        header
            .available_quick_actions()
            .contains(&HeaderQuickAction::OpenInEditor)
    );

    header.begin_edit_title();
    assert_eq!(
        header.commit_edit_title("  Renamed Task  ").as_deref(),
        Some("Renamed Task")
    );
    assert_eq!(header.title, "Renamed Task");

    let (attach_badge, _) = format_branch_badge(
        Some(TaskBranchMode::Attach),
        true,
        Some("feat/ui"),
        Some("main"),
    );
    assert_eq!(attach_badge.as_deref(), Some("feat/ui (attach)"));

    // 2. SelectionIsland quote-to-composer
    let mut island = SelectionIslandState::new("proj-1:task-7");
    assert!(island.capture("proj-1:task-7", "Line one\n\n\n\nLine two"));
    island.enter_ask_mode();
    island.question_draft = "Why is this needed?".to_string();
    let quote = island.build_quote_draft().expect("quote draft");
    assert_eq!(quote.text, "Line one\n\nLine two");
    let formatted = island.format_composer_insertion().unwrap();
    assert!(formatted.contains("> Line one"));
    assert!(formatted.contains("Why is this needed?"));

    // 3. BranchWorkspacePicker mode switching & worktree occupancy guard
    let mut bp = BranchWorkspacePickerModel::new();
    bp.load_from_json(
        &json!({
            "currentBranch": "main",
            "defaultBranch": "main",
            "local": [
                { "name": "main", "isCurrent": true, "isDefault": true, "checkedOutIn": "main", "subject": "init" },
                { "name": "feat/occupied", "isCurrent": false, "isDefault": false, "checkedOutIn": "worktree", "checkedOutTaskTitle": "Other Task", "subject": "wip" },
                { "name": "feat/free", "isCurrent": false, "isDefault": false, "checkedOutIn": null, "subject": "ready" }
            ],
            "remote": []
        }),
        None,
    );
    assert_eq!(bp.trigger_label(), "Worktree · main");
    bp.active_mode = TaskBranchMode::Attach;
    let occupied = bp.local[1].clone();
    assert!(matches!(
        bp.select_branch(&occupied),
        BranchSelectOutcome::Blocked { .. }
    ));
    let main_branch = ProjectBranchOption {
        name: "main".to_string(),
        source: BranchRefSource::Local,
        remote_name: None,
        is_current: true,
        is_default: true,
        checked_out_in: Some("main".to_string()),
        checked_out_task_id: None,
        checked_out_task_title: None,
        remote_only: false,
        same_as_local: false,
        subject: "init".to_string(),
    };
    assert!(matches!(
        bp.select_branch(&main_branch),
        BranchSelectOutcome::Selected { selection, notice: Some(_) }
            if selection.branch_mode == TaskBranchMode::MainDir
    ));

    // 4. ModelEffortPickerState & ComposerDockModel paste folding + draft round-trip
    let mut mp = ModelEffortPickerState::new();
    mp.load_from_json(
        &json!({
            "harnesses": [{
                "id": "codex",
                "available": true,
                "models": [{ "id": "gpt-5.4", "reasoningEfforts": ["low", "medium", "high"] }]
            }]
        }),
        None,
    );
    assert_eq!(mp.effort_button_label().as_deref(), Some("medium"));
    mp.cycle_effort();
    assert_eq!(mp.effort_button_label().as_deref(), Some("high"));
    assert_eq!(mp.toggle_interaction_mode(), TaskInteractionMode::Plan);

    let mut dock = ComposerDockModel::new();
    dock.text = "Inspect this".to_string();
    dock.add_attachment(ComposerAttachmentChip {
        id: "att-1".to_string(),
        name: "trace.log".to_string(),
        mime_type: Some("text/plain".to_string()),
        size_bytes: Some(512),
        path: None,
    });
    let big_code = (0..15)
        .map(|i| format!("pub fn helper_{i}() -> usize {{ return {i}; }}"))
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(detect_paste_kind(&big_code), PasteBlockKind::Code);
    let chip = dock
        .maybe_fold_paste(&big_code)
        .expect("large paste should fold into chip");
    assert_eq!(chip.kind, PasteBlockKind::Code);
    let (assembled, blocks) = dock.assemble_submission_text();
    assert_eq!(blocks.len(), 1);
    assert!(assembled.contains("pub fn helper_0"));

    let persisted = dock.to_persisted_draft();
    let mut restored = ComposerDockModel::new();
    restored.apply_persisted_draft(&persisted);
    assert_eq!(restored.attachments.len(), 1);
    assert!(restored.text.contains("Inspect this"));

    // 5. `apply_text_edit` folds large pasted delta exclusively into `paste_chips` without duplication
    let mut edit_dock = ComposerDockModel::new();
    edit_dock.text = "请查看：".to_string();
    let pasted_full = format!("请查看：{big_code}");
    let restored_textarea = edit_dock
        .apply_text_edit(pasted_full)
        .expect("large paste delta should fold and return pre-paste textarea text");
    assert_eq!(restored_textarea, "请查看：");
    assert_eq!(edit_dock.text, "请查看：");
    assert_eq!(edit_dock.paste_chips.len(), 1);
    let (final_submission, final_blocks) = edit_dock.assemble_submission_text();
    assert_eq!(final_blocks.len(), 1);
    assert_eq!(final_submission.matches("pub fn helper_0").count(), 1);

    // 6. Model vendor resolution, grouped searchable picker & Antigravity effort controls
    use mgs_desktop::theme::{ModelVendorId, resolve_model_vendor};
    use mgs_desktop::views::composer::{effort_description_zh, effort_label_zh, is_high_effort};

    assert_eq!(
        resolve_model_vendor(Some("codex"), "gpt-5.2-codex", Some("openai")),
        ModelVendorId::OpenAi
    );
    assert_eq!(
        resolve_model_vendor(Some("codex"), "claude-sonnet-4", Some("anthropic")),
        ModelVendorId::Anthropic
    );
    assert_eq!(
        resolve_model_vendor(Some("agy"), "gemini-2.5-pro", Some("google-antigravity")),
        ModelVendorId::Google
    );
    assert_eq!(
        resolve_model_vendor(None, "deepseek-r1", None),
        ModelVendorId::DeepSeek
    );
    assert_eq!(
        resolve_model_vendor(None, "apac.anthropic.claude-3-7-sonnet", None),
        ModelVendorId::Anthropic
    );
    assert_eq!(
        resolve_model_vendor(None, "qwen3-coder", None),
        ModelVendorId::Qwen
    );
    assert_eq!(effort_label_zh("high"), "高");
    assert_eq!(effort_description_zh("xhigh"), "复杂重构");
    assert!(is_high_effort("high"));
    assert!(!is_high_effort("medium"));

    let mut mp2 = ModelEffortPickerState::new();
    mp2.load_from_json(
        &json!({
            "harnesses": [
                {
                    "id": "codex",
                    "label": "Codex",
                    "available": true,
                    "models": [
                        { "id": "gpt-5.2-codex", "label": "GPT-5.2 Codex", "provider": "openai", "supportedEfforts": ["low", "medium", "high", "xhigh"], "defaultEffort": "high" },
                        { "id": "claude-sonnet-4", "label": "Claude Sonnet 4", "provider": "anthropic", "supportedEfforts": ["low", "medium", "high"], "defaultEffort": "medium" }
                    ]
                },
                {
                    "id": "agy",
                    "label": "Antigravity",
                    "available": true,
                    "models": [
                        { "id": "gemini-2.5-pro", "label": "Gemini 2.5 Pro", "provider": "google", "supportedEfforts": ["low", "medium", "high"], "defaultEffort": "medium" }
                    ]
                }
            ]
        }),
        None,
    );
    assert_eq!(mp2.selected_vendor(), ModelVendorId::OpenAi);
    assert_eq!(mp2.selected_display_name(), "GPT-5.2 Codex");
    assert_eq!(mp2.grouped_filtered_options("").len(), 2);
    let filtered_google = mp2.grouped_filtered_options("gemini");
    assert_eq!(filtered_google.len(), 1);
    assert_eq!(filtered_google[0].2[0].vendor(), ModelVendorId::Google);
    let chosen_eff = mp2
        .select_effort(Some("xhigh".to_string()))
        .expect("effort updated");
    assert_eq!(chosen_eff.reasoning_effort.as_deref(), Some("xhigh"));
}

#[test]
fn mermaid_fenced_blocks_extract_as_previewable_sandbox_artifacts() {
    let md = "架构流转：\n```mermaid title=\"任务状态机\"\ngraph LR\n  Open --> Running --> Delivered\n```\n";
    let cards = extract_html_artifacts_from_markdown(md, false);
    assert_eq!(cards.len(), 1);
    assert!(cards[0].is_mermaid());
    assert_eq!(cards[0].title, "任务状态机");
    assert!(cards[0].auto_previewable);
    assert!(cards[0].code.contains("data-mgs-mermaid=\"1\""));
    assert!(cards[0].code.contains("Open --> Running --> Delivered"));
}
