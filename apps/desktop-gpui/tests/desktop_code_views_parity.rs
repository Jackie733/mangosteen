//! Headless parity tests for Phase 5 Wave 5B Right Inspector Panel, Diff Review,
//! Checks, Context, Delivery, Rewind, Handoff, and Promote viewmodels.
//!
//! Runs cleanly under `--no-default-features` with zero GUI/display requirement:
//! `cargo test -p mgs-desktop --no-default-features --test desktop_code_views_parity`

use mgs_desktop::state::{DiffReviewComment, RightPanelTab};
use mgs_desktop::views::diff_delivery::{
    CheckBadgeStatus, ChecksTabViewModel, CodeDialogKind, ContextTabViewModel, DeliveryActionMode,
    DeliveryDialogForm, DeliveryMergeStrategy, DiffLineCommentEntry, DiffLineKind, DiffScope,
    DiffViewMode, HandoffDialogForm, HandoffOriginMode, MAX_DIFF_COMMENT_SNIPPET_CHARS,
    PromoteDialogForm, PromoteProjectOption, RewindDialogForm, RightPanelVisibilityState,
    TaskDiffViewModel, bound_check_log, format_compact_tokens, format_diff_comments_prompt,
    format_review_comments_prompt,
};
use mgs_protocol::{
    CascadeSyncStatus, ReviewFinding, ReviewFindingDisposition, ReviewFindingSeverity,
    ReviewReport, ReviewVerdict, TaskRewindMode,
};
use serde_json::json;

#[test]
fn right_panel_webview_visibility_state_machine() {
    let mut vis = RightPanelVisibilityState::default();
    assert!(!vis.should_show_webview(), "closed panel must hide WebView");

    // Opening panel on Diff tab keeps WebView hidden.
    assert!(!vis.set_panel_visible(true));
    assert_eq!(vis.active_tab, RightPanelTab::Diff);

    // Switching to Terminal, Context, Checks keeps WebView hidden.
    assert!(!vis.set_active_tab(RightPanelTab::Terminal));
    assert!(!vis.set_active_tab(RightPanelTab::Context));
    assert!(!vis.set_active_tab(RightPanelTab::Checks));

    // Switching to SandboxPreview while panel is open shows WebView.
    assert!(vis.set_active_tab(RightPanelTab::SandboxPreview));
    assert!(vis.should_show_webview());

    // Entering fullscreen keeps WebView visible while on SandboxPreview.
    assert!(vis.set_sandbox_fullscreen(true));
    assert!(vis.sandbox_fullscreen);

    // Opening any local modal MUST immediately hide native WebView (Windows WebView2 z-order safety).
    assert!(!vis.open_dialog(CodeDialogKind::Delivery(DeliveryActionMode::Merge)));
    assert!(!vis.should_show_webview());
    assert!(vis.close_dialog());
    assert!(vis.should_show_webview());

    assert!(!vis.open_dialog(CodeDialogKind::Rewind {
        message_id: Some("msg-1".to_string()),
    }));
    assert!(!vis.should_show_webview());
    assert!(vis.close_dialog());

    assert!(!vis.open_dialog(CodeDialogKind::Handoff));
    assert!(!vis.should_show_webview());
    assert!(vis.close_dialog());

    assert!(!vis.open_dialog(CodeDialogKind::Promote));
    assert!(!vis.should_show_webview());
    assert!(vis.close_dialog());

    // Opening an external shell modal (GlobalSearch / QuickBar) MUST hide native WebView.
    assert!(!vis.set_external_modal_open(true));
    assert!(!vis.should_show_webview());
    assert!(vis.set_external_modal_open(false));
    assert!(vis.should_show_webview());

    // Collapsing the right panel MUST hide WebView and exit fullscreen.
    assert!(!vis.set_panel_visible(false));
    assert!(!vis.sandbox_fullscreen);
    assert!(!vis.should_show_webview());

    // Re-opening panel on SandboxPreview restores WebView visibility.
    assert!(vis.set_panel_visible(true));
    assert!(vis.should_show_webview());

    // Switching away from SandboxPreview hides WebView and exits fullscreen.
    assert!(vis.set_sandbox_fullscreen(true));
    assert!(!vis.set_active_tab(RightPanelTab::Diff));
    assert!(!vis.sandbox_fullscreen);
    assert!(!vis.should_show_webview());
}

#[test]
fn diff_comments_compilation_and_crud_lifecycle() {
    // 1. Prompt compilation matches `src/web/lib/diffComments.ts` exactly.
    let long_code = "x".repeat(250);
    let entries = vec![
        DiffLineCommentEntry {
            id: "c1".to_string(),
            file_path: "src/app.rs".to_string(),
            line: Some(42),
            old_line: None,
            kind: DiffLineKind::Add,
            code_snippet: long_code,
            body: "这里请加上边界检查".to_string(),
            created_at: 1,
        },
        DiffLineCommentEntry {
            id: "c2".to_string(),
            file_path: "src/old.rs".to_string(),
            line: None,
            old_line: Some(17),
            kind: DiffLineKind::Delete,
            code_snippet: "let unsafe_val = ptr.read();".to_string(),
            body: "删除前确认无调用方".to_string(),
            created_at: 2,
        },
        DiffLineCommentEntry {
            id: "c3-empty".to_string(),
            file_path: "src/ignored.rs".to_string(),
            line: Some(1),
            old_line: None,
            kind: DiffLineKind::Context,
            code_snippet: String::new(),
            body: "   ".to_string(),
            created_at: 3,
        },
    ];

    let prompt = format_diff_comments_prompt(&entries);
    assert!(prompt.starts_with("请根据以下 Diff 行内审查批注修改代码：\n\n"));
    assert!(prompt.contains("1. `src/app.rs:42`"));
    assert!(prompt.contains(&format!(
        "   > `+{}`",
        "x".repeat(MAX_DIFF_COMMENT_SNIPPET_CHARS)
    )));
    assert!(prompt.contains("   - 修改意见：这里请加上边界检查"));
    assert!(prompt.contains("2. `src/old.rs (旧行 17)`"));
    assert!(prompt.contains("   > `-let unsafe_val = ptr.read();`"));
    assert!(prompt.contains("   - 修改意见：删除前确认无调用方"));
    assert!(
        !prompt.contains("src/ignored.rs"),
        "blank comments must be filtered out"
    );

    // 2. Direct compilation from controller `DiffReviewComment` records.
    let controller_comments = vec![DiffReviewComment {
        id: "dc-1".to_string(),
        file_path: "crates/mgs-core/src/engine.rs".to_string(),
        line: 88,
        side: "new".to_string(),
        body: "避免持有互斥锁跨越 await".to_string(),
        created_at: 100,
    }];
    let prompt_from_ctrl = format_review_comments_prompt(&controller_comments);
    assert!(prompt_from_ctrl.contains("1. `crates/mgs-core/src/engine.rs:88`"));
    assert!(prompt_from_ctrl.contains("避免持有互斥锁跨越 await"));

    // 3. TaskDiffViewModel add/edit/delete, file filter, collapse/expand, scope & mode.
    let mut vm = TaskDiffViewModel::new();
    vm.apply_diff_response(&json!({
        "branch": "task/diff-ui",
        "baseBranch": "main",
        "isWorktree": true,
        "diffStats": { "additions": 12, "deletions": 4, "filesChanged": 2 },
        "observation": {
            "isGitRepo": true,
            "head": "abc1234",
            "dirty": true,
            "files": [
                { "path": "src/alpha.rs", "status": "M", "staged": false, "unstaged": true, "additions": 10, "deletions": 2 },
                { "path": "src/beta.ts", "status": "A", "staged": true, "unstaged": false, "additions": 2, "deletions": 2 }
            ],
            "filesScope": "baseline-relative",
            "diff": "diff --git a/src/alpha.rs b/src/alpha.rs\n",
            "diffBytes": 39,
            "diffTruncated": false,
            "diffStatus": "captured",
            "baselineAvailable": true,
            "commits": [
                { "hash": "abcdef123456", "shortHash": "abcdef1", "author": "dev", "at": 1, "subject": "feat: add alpha" }
            ],
            "capturedAt": 1000
        }
    }));

    assert_eq!(vm.files.len(), 2);
    assert_eq!(vm.selected_file.as_deref(), Some("src/alpha.rs"));
    assert_eq!(vm.view_mode, DiffViewMode::Split);
    assert_eq!(vm.toggle_view_mode(), DiffViewMode::Unified);

    vm.file_filter = "BETA".to_string();
    assert_eq!(vm.filtered_files().len(), 1);
    assert_eq!(vm.filtered_files()[0].path, "src/beta.ts");
    vm.file_filter.clear();

    vm.collapse_all();
    assert!(vm.is_file_collapsed("src/alpha.rs"));
    assert!(vm.is_file_collapsed("src/beta.ts"));
    assert!(!vm.toggle_file_collapsed("src/alpha.rs"));
    assert!(!vm.is_file_collapsed("src/alpha.rs"));
    vm.expand_all();
    assert!(!vm.is_file_collapsed("src/beta.ts"));

    vm.set_scope(DiffScope::WorkingTree);
    assert_eq!(vm.scope, DiffScope::WorkingTree);

    // Reject empty comment body
    assert!(
        vm.add_comment(
            None,
            "src/alpha.rs",
            Some(5),
            None,
            DiffLineKind::Add,
            "",
            "   ",
            10
        )
        .is_err()
    );

    let added = vm
        .add_comment(
            None,
            "src/alpha.rs",
            Some(5),
            None,
            DiffLineKind::Add,
            "let x = 1;",
            "初始意见",
            10,
        )
        .expect("valid comment");
    vm.edit_comment(&added.id, "更新后的修改意见")
        .expect("edit should succeed");
    assert_eq!(vm.comments[0].body, "更新后的修改意见");
    let compiled = vm.compile_comments_prompt().expect("non-empty prompt");
    assert!(compiled.contains("更新后的修改意见"));

    assert!(vm.delete_comment(&added.id));
    assert!(vm.compile_comments_prompt().is_none());
}

#[test]
fn checks_tab_viewmodel_logs_badges_and_fix_prompt() {
    let mut vm = ChecksTabViewModel::new();
    vm.apply_project_config(&json!({
        "project": {
            "checks": {
                "commands": [
                    { "id": "chk-typecheck", "name": "Typecheck", "command": "cargo check" },
                    { "id": "chk-test", "name": "Unit Tests", "command": "cargo test" },
                    { "id": "chk-lint", "name": "Clippy", "command": "cargo clippy" }
                ]
            }
        }
    }));
    vm.apply_task_detail(&json!({
        "detail": {
            "checksStale": true,
            "checksBaseDrifted": false,
            "state": {
                "status": "open",
                "latestChecks": {
                    "id": "snap-1",
                    "ranAt": 123456,
                    "allPassed": false,
                    "results": [
                        {
                            "id": "res-1",
                            "checkId": "chk-typecheck",
                            "name": "Typecheck",
                            "command": "cargo check",
                            "passed": true,
                            "exitCode": 0,
                            "timedOut": false,
                            "durationMs": 1200,
                            "outputPreview": "Finished dev profile",
                            "logPath": ".mangosteen/checks/res-1.log",
                            "ranAt": 123456
                        },
                        {
                            "id": "res-2",
                            "checkId": "chk-test",
                            "name": "Unit Tests",
                            "command": "cargo test",
                            "passed": false,
                            "exitCode": 101,
                            "timedOut": false,
                            "durationMs": 3400,
                            "outputPreview": "assertion failed: left == right",
                            "logPath": ".mangosteen/checks/res-2.log",
                            "ranAt": 123456
                        }
                    ]
                }
            }
        }
    }));

    let rows = vm.rows();
    assert_eq!(rows.len(), 3, "2 ran results + 1 unrun configured check");
    assert_eq!(rows[0].status, CheckBadgeStatus::Passed);
    assert_eq!(rows[1].status, CheckBadgeStatus::Failed);
    assert_eq!(rows[2].status, CheckBadgeStatus::Idle);
    assert_eq!(vm.summary_counts(), (1, 1, 3));

    // Bounded log truncation keeps the tail (most recent failure output).
    let huge = format!("{}\nTAIL_ERROR_LINE", "A".repeat(20_000));
    let (bounded, truncated) = bound_check_log(&huge, 500);
    assert!(truncated);
    assert!(bounded.contains("TAIL_ERROR_LINE"));

    // Fix prompt uses `mgs_core::prompts::format_check_fix_prompt`.
    let fix_prompt = vm
        .build_check_fix_prompt(None)
        .expect("should build fix prompt for failed check");
    assert!(fix_prompt.contains("请修复检查失败项："));
    assert!(fix_prompt.contains("Unit Tests"));
    assert!(fix_prompt.contains("cargo test"));
    assert!(fix_prompt.contains("assertion failed: left == right"));
}

#[test]
fn context_tab_viewmodel_plan_handoff_review_disposition_and_tokens() {
    let mut vm = ContextTabViewModel::new();
    vm.apply_task_detail(&json!({
        "detail": {
            "planMarkdown": "# Architecture Plan\n\n- Step 1",
            "reviewStale": false,
            "state": {
                "runs": [
                    {
                        "id": "run-1",
                        "usage": {
                            "inputTokens": 12000,
                            "outputTokens": 3000,
                            "cachedInputTokens": 4000,
                            "totalTokens": 15000,
                            "costUsd": 0.042,
                            "contextWindow": 100000
                        }
                    }
                ]
            }
        }
    }));
    vm.apply_context_preview(&json!({
        "preview": {
            "handoffMode": "native_resume",
            "handoffReason": "复用原生会话",
            "handoffMarkdown": "## Living Handoff\n\nCurrent state clean.",
            "promptBytes": 4096,
            "promptEstTokens": 1100,
            "selectedTarget": { "harness": "codex", "model": "o3" },
            "sections": [
                { "key": "plan", "label": "plan.md", "priority": 1, "rawBytes": 512, "finalBytes": 512, "estTokens": 150, "truncated": false }
            ]
        }
    }));

    assert_eq!(
        vm.plan_markdown.as_deref(),
        Some("# Architecture Plan\n\n- Step 1")
    );
    assert_eq!(
        vm.handoff_markdown.as_deref(),
        Some("## Living Handoff\n\nCurrent state clean.")
    );
    assert_eq!(vm.token_cost.input_tokens, 12_000);
    assert_eq!(vm.token_cost.output_tokens, 3_000);
    assert_eq!(vm.token_cost.cached_tokens, 4_000);
    assert_eq!(vm.token_cost.context_percent(), Some(16));
    assert_eq!(format_compact_tokens(15_000), "15.0k");

    // Review report & finding disposition toggles + review fix prompt compilation.
    let report = ReviewReport {
        evidence: None,
        id: "rev-1".to_string(),
        reviewer_harness: "codex".to_string(),
        reviewer_model: "o3".to_string(),
        verdict: ReviewVerdict::Block,
        summary: "发现 2 个问题需要确认".to_string(),
        markdown: "## Review".to_string(),
        verification_note: None,
        findings: Some(vec![
            ReviewFinding {
                id: "F-1".to_string(),
                severity: ReviewFindingSeverity::High,
                title: "缺少 WebView 隐藏保护".to_string(),
                detail: Some("弹窗打开时未隐藏原生 WebView".to_string()),
                files: Some(vec![
                    "apps/desktop-gpui/src/views/diff_delivery/mod.rs".to_string(),
                ]),
                suggestion: Some("在 open_dialog 时调用 set_visible(false)".to_string()),
                disposition: None,
                waived_reason: None,
                waived_at: None,
            },
            ReviewFinding {
                id: "F-2".to_string(),
                severity: ReviewFindingSeverity::Low,
                title: "建议补充注释".to_string(),
                detail: None,
                files: None,
                suggestion: None,
                disposition: None,
                waived_reason: None,
                waived_at: None,
            },
        ]),
        verified_checks: None,
        reviewed_code_tree_hash: None,
        reviewed_base_branch_head: None,
        reviewed_commit: None,
        reviewer_session_id: None,
        reviewed_at: 1000,
    };

    vm.set_review_report(Some(report));
    assert_eq!(vm.effective_review_verdict(), Some(ReviewVerdict::Block));
    // High severity finding auto-selected by default.
    assert!(vm.selected_finding_ids.contains("F-1"));
    assert!(!vm.selected_finding_ids.contains("F-2"));

    let review_prompt = vm
        .build_review_fix_prompt(None)
        .expect("should compile review fix prompt");
    assert!(review_prompt.contains("[F-1]"));
    assert!(review_prompt.contains("缺少 WebView 隐藏保护"));

    // Waiving all findings flips effective verdict to `Pass` and removes them from selection.
    assert_eq!(
        vm.toggle_finding_disposition("F-1"),
        Some(ReviewFindingDisposition::Waived)
    );
    assert!(!vm.selected_finding_ids.contains("F-1"));
    assert_eq!(
        vm.toggle_finding_disposition("F-2"),
        Some(ReviewFindingDisposition::Waived)
    );
    assert_eq!(vm.effective_review_verdict(), Some(ReviewVerdict::Pass));
    assert!(vm.build_review_fix_prompt(None).is_none());

    // Restoring F-1 restores Block verdict.
    assert_eq!(
        vm.toggle_finding_disposition("F-1"),
        Some(ReviewFindingDisposition::Open)
    );
    assert_eq!(vm.effective_review_verdict(), Some(ReviewVerdict::Block));
}

#[test]
fn delivery_dialog_form_validation_ai_suggest_and_cascade_results() {
    let mut form = DeliveryDialogForm::new(DeliveryActionMode::Merge);
    form.has_origin_remote = true;
    form.target_branch = Some("main".to_string());
    form.source_branch = Some("mgs/task-1".to_string());

    // Empty subject rejected
    assert!(form.validate().is_err());

    // AI suggestion populates subject, body, pr_body
    form.apply_suggestion(&json!({
        "subject": "feat(desktop): add GPUI diff & delivery inspector",
        "body": "- Implement RightInspectorPanel\n- Add inline comments",
        "prBody": "## Summary\nFull parity right panel",
        "source": "model"
    }));
    assert!(form.suggest_done);
    assert!(form.validate().is_ok());

    // Dirty target worktree blocks direct merge
    form.target_worktree_dirty = true;
    assert!(form.validate().is_err());
    form.target_worktree_dirty = false;

    // Merge payload respects strategy & pushAfterMerge
    form.strategy = DeliveryMergeStrategy::Squash;
    form.push_after_merge = true;
    let payload = form.build_payload();
    assert_eq!(payload["strategy"], "squash");
    assert_eq!(payload["pushAfterMerge"], true);
    assert!(
        payload["commitMessage"]
            .as_str()
            .unwrap()
            .contains("feat(desktop): add GPUI diff & delivery inspector")
    );

    // Cascade fast-forward results parsed cleanly
    form.apply_delivery_response(&json!({
        "cascadeSync": [
            { "taskId": "task-2", "status": "synced", "behindCount": 0 },
            { "taskId": "task-3", "status": "conflict", "behindCount": 2, "error": "merge conflict" }
        ]
    }));
    assert_eq!(form.cascade_results.len(), 2);
    assert_eq!(form.cascade_results[0].status, CascadeSyncStatus::Synced);
    assert_eq!(form.cascade_results[1].status, CascadeSyncStatus::Conflict);

    // Commit payload preserves commitMessage, pushAfterCommit, and releaseWorktree
    form.mode = DeliveryActionMode::Commit;
    form.push_after_merge = true;
    form.release_after_commit = false;
    assert!(form.validate().is_ok());
    let commit_payload = form.build_payload();
    assert_eq!(commit_payload["pushAfterCommit"], true);
    assert_eq!(commit_payload["releaseWorktree"], false);
    assert!(
        commit_payload["commitMessage"]
            .as_str()
            .unwrap()
            .contains("feat(desktop): add GPUI diff & delivery inspector")
    );

    // Push requires origin remote; SyncPr requires linked PR
    form.mode = DeliveryActionMode::Push;
    form.has_origin_remote = false;
    assert!(form.validate().is_err());
    form.has_origin_remote = true;
    assert!(form.validate().is_ok());

    form.mode = DeliveryActionMode::SyncPr;
    assert!(form.validate().is_err());
    form.pr_number = Some(42);
    assert!(form.validate().is_ok());
}

#[test]
fn rewind_handoff_and_promote_forms_validation() {
    // 1. RewindDialogForm
    let mut rewind = RewindDialogForm::for_message("msg-9", "Refactor diff view");
    rewind
        .apply_preview_json(&json!({
            "preview": {
                "messageId": "msg-9",
                "messageText": "Refactor diff view",
                "messagesToRemove": 3,
                "canRestoreCode": true,
                "codeChangesDetected": true,
                "planChangesDetected": false,
                "affectedFiles": [
                    { "path": "src/a.rs", "status": "M", "additions": 4, "deletions": 1 }
                ],
                "diffStats": { "additions": 4, "deletions": 1, "filesChanged": 1 },
                "hasDelivery": false,
                "hasOpenPr": false,
                "isGeneral": false,
                "checkpointKind": "exact"
            }
        }))
        .expect("preview JSON should parse");
    assert_eq!(rewind.mode, TaskRewindMode::ConversationAndCode);
    assert!(rewind.can_restore_code_or_plan());
    assert!(!rewind.can_undo());

    rewind.is_task_busy = true;
    assert!(rewind.validate_execute().is_err());
    rewind.is_task_busy = false;

    let exec_req = rewind.validate_execute().expect("valid rewind request");
    assert_eq!(exec_req.message_id, "msg-9");
    assert_eq!(exec_req.mode, "conversation_and_code");

    rewind.record_rewind_result(&json!({ "result": { "backupId": "bkp-123" } }));
    assert!(rewind.can_undo());
    rewind.record_undo_complete();
    assert!(!rewind.can_undo());

    // 1b. RewindDialogForm opened with message_id: None loads user checkpoints and defaults to latest
    let mut rewind_picker = RewindDialogForm::default();
    assert!(!rewind_picker.has_target_message());
    assert!(rewind_picker.validate_execute().is_err());

    // Empty message list leaves target unset (confirm stays disabled)
    rewind_picker.apply_task_messages_json(&json!({
        "detail": {
            "isRunning": false,
            "state": { "messages": [] }
        }
    }));
    assert!(rewind_picker.checkpoints.is_empty());
    assert!(!rewind_picker.has_target_message());

    // Populating user + assistant messages filters to user checkpoints newest-first and defaults to latest
    rewind_picker.apply_task_messages_json(&json!({
        "detail": {
            "isRunning": false,
            "state": {
                "messages": [
                    { "id": "m-1", "role": "user", "at": 100, "text": "First prompt", "checkpoint": { "gitCommit": "111aaa" } },
                    { "id": "m-2", "role": "assistant", "at": 110, "text": "Assistant reply" },
                    { "id": "m-3", "role": "user", "at": 200, "text": "Second prompt" }
                ]
            }
        }
    }));
    assert_eq!(rewind_picker.checkpoints.len(), 2);
    assert_eq!(rewind_picker.checkpoints[0].message_id, "m-3");
    assert!(!rewind_picker.checkpoints[0].has_git_checkpoint);
    assert_eq!(rewind_picker.checkpoints[1].message_id, "m-1");
    assert!(rewind_picker.checkpoints[1].has_git_checkpoint);
    assert_eq!(rewind_picker.message_id, "m-3");
    assert!(rewind_picker.has_target_message());

    // Switching checkpoint updates selected message_id and clears stale preview
    assert!(rewind_picker.select_checkpoint("m-1"));
    assert_eq!(rewind_picker.message_id, "m-1");
    assert_eq!(rewind_picker.message_snippet, "First prompt");
    let picked_req = rewind_picker
        .validate_execute()
        .expect("selected checkpoint should be executable");
    assert_eq!(picked_req.message_id, "m-1");

    // 2. HandoffDialogForm
    let mut handoff = HandoffDialogForm::for_task("task-1", "Phase 5 Views");
    handoff.apply_preview_json(&json!({
        "preview": {
            "suggestedTitle": "Phase 5 Views（续）",
            "briefMarkdown": "## Summary\nContinue parity",
            "isGitRepo": true,
            "hasPlan": true,
            "canCarryCurrentBranch": true,
            "canCarryCurrentState": false,
            "baseBranch": "main",
            "sourceBranch": "mgs/task-1"
        }
    }));
    assert!(
        handoff
            .set_origin_mode(HandoffOriginMode::CurrentState)
            .is_err()
    );
    assert!(
        handoff
            .set_origin_mode(HandoffOriginMode::CurrentBranch)
            .is_ok()
    );
    handoff.run_immediately = true;
    let handoff_payload = handoff
        .validate_and_build_payload()
        .expect("valid handoff payload");
    assert_eq!(handoff_payload["originMode"], "current_branch");
    assert_eq!(handoff_payload["copyPlan"], true);
    assert_eq!(
        handoff_payload["initialPrompt"],
        HandoffDialogForm::DEFAULT_IMMEDIATE_PROMPT
    );

    handoff.title = "   ".to_string();
    assert!(handoff.validate_and_build_payload().is_err());

    // 3. PromoteDialogForm
    let mut promote = PromoteDialogForm::for_task(
        "gen-task-1",
        "Brainstorm Rust GUI",
        vec![
            PromoteProjectOption {
                id: "proj-offline".to_string(),
                name: "Remote Offline".to_string(),
                root: "/remote/offline".to_string(),
                is_git_repo: true,
                node_id: Some("node-1".to_string()),
                node_name: Some("Lab".to_string()),
                online: false,
            },
            PromoteProjectOption {
                id: "proj-local".to_string(),
                name: "Workbench".to_string(),
                root: "/home/dev/workbench".to_string(),
                is_git_repo: true,
                node_id: None,
                node_name: None,
                online: true,
            },
        ],
    );
    // Defaults to first online project
    assert_eq!(promote.target_project_id.as_deref(), Some("proj-local"));
    assert!(promote.use_worktree);

    // Running source blocks closeSource
    promote.source_running = true;
    assert!(!promote.effective_close_source());
    let promote_payload = promote
        .validate_and_build_payload()
        .expect("valid promote payload");
    assert_eq!(promote_payload["targetProjectId"], "proj-local");
    assert_eq!(promote_payload["useWorktree"], true);
    assert_eq!(promote_payload["closeSource"], false);

    // Selecting offline project rejects submission
    promote.select_project("proj-offline");
    assert!(promote.validate_and_build_payload().is_err());
}
