//! Comprehensive parity & bidirectional TS-vs-Rust interop tests for `mgs_core::task_engine`
//! (covering `src/core/task_engine.ts` and `src/hub/env_sanitizer.ts`).

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use mgs_core::attachments::{StageUploadInput, stage_upload_in_hub};
use mgs_core::general_workspace::{
    ensure_general_task_scratch_dir_in_hub, ensure_general_workspace_initialized_sync_in_hub,
    general_task_scratch_dir_path_in_hub,
};
use mgs_core::review_evidence::review_keys;
use mgs_core::task_engine::{
    AppendTaskMessageInput, AppendTaskMessagePrecondition, ClearAttentionRule,
    ClearProviderSessionsOptions, CreateTaskInput, CreateTaskWorktreeInput, DeriveTaskStatusInput,
    EnqueueTurnInput, EnvSanitizePurpose, FinalizeRunStartCommitOptions, GeneratedAttachmentInput,
    GetTaskOptions, HUB_INTERRUPTED_ATTENTION_REASON, InitProjectInput, ListTasksOptions,
    ListTasksScope, ProjectWorktreePatch, RecordTaskDeliveryOptions, RecordTaskHandoffLinkInput,
    RecordTaskPromotionInput, ReviewObservation, RuntimeTaskSignals, SanitizeEnvOptions,
    TaskPromotionCloseSkippedReason, TaskWorktreePatch, UpdateProjectConfigPatch,
    UpdateReviewFindingDispositionInput, UpdateTaskMetaOptions, UpdateTaskMetaPatch,
    UpsertTaskRunOptions, allocate_task_dispatch_seq, append_task_message,
    apply_harness_task_title, auto_detect_project_checks, build_local_no_proxy_env,
    build_sanitized_child_env, claim_task_attachments_in_hub, clear_queued_turns,
    clear_task_provider_sessions, close_task, compare_task_summaries, create_task, delete_task,
    delete_task_attachment, delete_task_in_hub, delete_task_plan, derive_task_status, enqueue_turn,
    ensure_project_initialized, finalize_run_start_commit, get_project_meta, get_project_status,
    get_task, get_task_detail, ingest_task_generated_attachments, init_project,
    is_internal_hub_secret_key, is_task_auto_title_eligible, list_code_root_files, list_tasks,
    make_run_id, mark_task_provider_session_unhealthy, peek_queued_turn,
    record_native_compaction_cursor, record_task_checks, record_task_delivery,
    record_task_handoff_link, record_task_promotion, record_task_review, remove_queued_turn,
    remove_task_message, reopen_task, resolve_paste_blocks_from_hints, save_task_plan,
    serve_task_attachment, trim_task_messages, update_project_config, update_queued_turn,
    update_review_finding_disposition, update_task_meta, update_task_provider_session,
    upsert_task_run,
};
use mgs_core::task_store::{
    read_task_index, read_task_state, task_attachments_dir_path, task_json_path,
};
use mgs_protocol::{
    AgentAction, AgentRunRecord, ElicitationField, ElicitationFieldKind, GitRemoteProvider,
    HarnessId, MAX_AGENT_RUNS, MAX_ATTACHMENTS_PER_ITEM, MAX_PASTE_BLOCKS, MAX_QUEUED_TURNS,
    MAX_TASK_ATTACHMENTS, MAX_TASK_BYTES, MAX_TASK_MESSAGES, MangosteenError, MangosteenErrorCode,
    OutputLanguage, PasteBlockKind, PrState, PrivacyMode, ProjectCheckCommand, ProjectChecksConfig,
    ProjectGitHubConfig, ProjectShellPreference, ProviderSessionCursor, ReviewEvidence,
    ReviewEvidenceCoverage, ReviewFinding, ReviewFindingDisposition, ReviewFindingSeverity,
    ReviewReport, ReviewVerdict, RunFailureCategory, RunReviewInput, RunReviewRetry, RunStatus,
    SCHEMA_VERSION, SlashCommandKind, TaskBranchMode, TaskChecksSnapshot, TaskCompactedFileSet,
    TaskDeliveryMode, TaskDeliveryState, TaskDerivedStatus, TaskDiffStats, TaskFileMention,
    TaskInteractionMode, TaskMessage, TaskMessageRole, TaskPasteBlockHint, TaskPrLink, TaskStatus,
    TaskTier, TaskTitleSource,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

#[cfg(unix)]
use std::os::unix::fs::symlink;

fn sha256_hex(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    hex::encode(h.finalize())
}

fn make_git_repo() -> (TempDir, PathBuf) {
    let tmp = TempDir::new().expect("tempdir");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    let run_git = |args: &[&str]| {
        let st = Command::new("git")
            .args(args)
            .current_dir(&repo)
            .status()
            .expect("spawn git");
        assert!(st.success(), "git {args:?} failed");
    };
    run_git(&["init", "-b", "main"]);
    run_git(&["config", "user.name", "Tester"]);
    run_git(&["config", "user.email", "tester@example.com"]);
    fs::write(repo.join("README.md"), "# Demo\n").unwrap();
    fs::write(repo.join("src.ts"), "export const value = 1;\n").unwrap();
    run_git(&["add", "."]);
    run_git(&["commit", "-m", "initial commit"]);
    (tmp, repo)
}

fn git_head(repo: &Path) -> String {
    let out = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(repo)
        .output()
        .expect("git rev-parse");
    assert!(out.status.success());
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn git_ref_exists(repo: &Path, ref_name: &str) -> bool {
    Command::new("git")
        .args(["show-ref", "--verify", "--quiet", ref_name])
        .current_dir(repo)
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn make_png(seed: u8) -> Vec<u8> {
    vec![
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, seed, 0x49, 0x48, 0x44,
        0x52,
    ]
}

fn make_run(task_id: &str, id: &str, status: RunStatus) -> AgentRunRecord {
    AgentRunRecord {
        review_input: None,
        review_retry: None,
        id: id.to_string(),
        task_id: task_id.to_string(),
        action: AgentAction::Turn,
        harness: "codex".to_string(),
        model: "gpt-5.4".to_string(),
        effective_model: None,
        model_fallback: None,
        reasoning_effort: None,
        native_session_id: None,
        hub_pid: None,
        child_pid: None,
        child_identity: None,
        status,
        started_at: 1_700_000_000_000,
        ended_at: (status != RunStatus::Running).then_some(1_700_000_001_000),
        exit_code: (status == RunStatus::Succeeded).then_some(0),
        duration_ms: 1000,
        rate_limited: None,
        handshake_failed: None,
        failure_category: None,
        error_summary: None,
        log_path: format!("runs/{id}.log"),
        quota_pool: None,
        billing_mode: None,
        dispatch_reason: None,
        handoff_mode: None,
        parent_run_id: None,
        usage: None,
        usage_source: None,
        cost: None,
        turns_count: None,
        tool_calls_count: None,
        tool_error_count: None,
        compaction_count: None,
        peak_context_tokens: None,
        context_window: None,
        llm_duration_ms: None,
        tool_duration_ms: None,
        ttft_ms: None,
        code_changed: None,
        wip_commit_hash: None,
        trace_path: None,
        context_path: None,
        trace_truncated: None,
        rewound: None,
        health_warnings: None,
    }
}

fn make_cursor(session_id: &str, dispatch_seq: Option<u64>) -> ProviderSessionCursor {
    ProviderSessionCursor {
        harness: "codex".to_string(),
        model: "gpt-5.4".to_string(),
        session_id: session_id.to_string(),
        last_synced_message_id: None,
        last_synced_run_id: None,
        last_synced_at: 1_700_000_000_000,
        last_dispatch_id: "run-1".to_string(),
        dispatch_seq,
        healthy: true,
        last_synced_plan_hash: None,
        last_synced_code_tree_hash: None,
        last_synced_head: None,
        last_synced_base_branch_head: None,
        last_synced_mode: None,
        last_synced_output_language: None,
        last_synced_mcp_signature: None,
        reuse_key: None,
    }
}

fn make_review(
    id: &str,
    verdict: ReviewVerdict,
    findings: Option<Vec<ReviewFinding>>,
) -> ReviewReport {
    ReviewReport {
        evidence: None,
        id: id.to_string(),
        reviewer_harness: "codex".to_string(),
        reviewer_model: "gpt-5.4".to_string(),
        verdict,
        summary: "Review summary".to_string(),
        markdown: "Review markdown details".to_string(),
        verification_note: None,
        findings,
        verified_checks: None,
        reviewed_code_tree_hash: Some("tree-a".to_string()),
        reviewed_base_branch_head: None,
        reviewed_commit: None,
        reviewer_session_id: None,
        reviewed_at: 1_700_000_000_000,
    }
}

// ---------------------------------------------------------------------------
// 1. env_sanitizer parity
// ---------------------------------------------------------------------------

#[test]
fn env_sanitizer_strips_hub_secrets_preserves_dev_env_and_handles_win32_case() {
    assert!(is_internal_hub_secret_key("MANGOSTEEN_AUTH_TOKEN"));
    assert!(is_internal_hub_secret_key("mangosteen_webhook_secret"));
    assert!(is_internal_hub_secret_key("MANGOSTEEN_HUB_SECRET_CUSTOM"));
    assert!(!is_internal_hub_secret_key("MANGOSTEEN_TASK_ID"));
    assert!(!is_internal_hub_secret_key("GH_TOKEN"));

    let mut base = BTreeMap::new();
    for (k, v) in [
        ("PATH", "/usr/local/bin:/usr/bin"),
        ("HOME", "/home/dev"),
        ("SSH_AUTH_SOCK", "/tmp/ssh-agent.sock"),
        ("HTTP_PROXY", "http://user:pass@corp-proxy:8080"),
        ("GH_TOKEN", "ghp_real_dev_token"),
        ("NPM_TOKEN", "npm_real_dev_token"),
        ("DATABASE_URL", "postgres://localhost/app"),
        ("CUSTOM_MCP_API_KEY", "mcp_key_123"),
        ("MANGOSTEEN_AUTH_TOKEN", "secret_auth"),
        ("MANGOSTEEN_AUTH_PASSWORD", "secret_password"),
        ("MANGOSTEEN_SESSION_SECRET", "secret_session"),
        ("MANGOSTEEN_NODE_TOKEN", "secret_node"),
        ("MANGOSTEEN_FEISHU_APP_SECRET", "secret_feishu"),
        ("MANGOSTEEN_FEISHU_ENCRYPT_KEY", "secret_enc"),
        ("MANGOSTEEN_FEISHU_VERIFICATION_TOKEN", "secret_verify"),
        ("MANGOSTEEN_WEBHOOK_SECRET", "secret_webhook"),
        ("MANGOSTEEN_HUB_SECRET_CUSTOM", "secret_custom"),
    ] {
        base.insert(k.to_string(), v.to_string());
    }

    let mut overrides = BTreeMap::new();
    overrides.insert("MANGOSTEEN_TASK_ID".to_string(), Some("task-1".to_string()));
    overrides.insert("PATH".to_string(), Some("/custom/bin".to_string()));
    overrides.insert("DATABASE_URL".to_string(), None);

    let mut opts = SanitizeEnvOptions::new(EnvSanitizePurpose::Agent);
    opts.harness = Some(HarnessId::Codex);
    opts.base_env = Some(base);
    opts.overrides = Some(overrides);
    opts.platform = Some("linux".to_string());

    let out = build_sanitized_child_env(&opts);
    assert_eq!(out.get("PATH").map(String::as_str), Some("/custom/bin"));
    assert_eq!(out.get("HOME").map(String::as_str), Some("/home/dev"));
    assert_eq!(
        out.get("GH_TOKEN").map(String::as_str),
        Some("ghp_real_dev_token")
    );
    assert_eq!(
        out.get("MANGOSTEEN_TASK_ID").map(String::as_str),
        Some("task-1")
    );
    assert!(!out.contains_key("DATABASE_URL"));
    for secret in [
        "MANGOSTEEN_AUTH_TOKEN",
        "MANGOSTEEN_AUTH_PASSWORD",
        "MANGOSTEEN_SESSION_SECRET",
        "MANGOSTEEN_NODE_TOKEN",
        "MANGOSTEEN_FEISHU_APP_SECRET",
        "MANGOSTEEN_FEISHU_ENCRYPT_KEY",
        "MANGOSTEEN_FEISHU_VERIFICATION_TOKEN",
        "MANGOSTEEN_WEBHOOK_SECRET",
        "MANGOSTEEN_HUB_SECRET_CUSTOM",
    ] {
        assert!(!out.contains_key(secret), "secret {secret} leaked");
    }

    // Windows case-insensitive merge & secret stripping
    let mut win_base = BTreeMap::new();
    win_base.insert("Path".to_string(), r"C:\Windows\System32".to_string());
    win_base.insert("SystemRoot".to_string(), r"C:\Windows".to_string());
    win_base.insert("Temp".to_string(), r"C:\Temp".to_string());
    win_base.insert(
        "mangosteen_auth_token".to_string(),
        "secret-123".to_string(),
    );

    let mut win_overrides = BTreeMap::new();
    win_overrides.insert(
        "PATH".to_string(),
        Some(r"C:\Users\dev\.bun\bin;C:\Windows\System32".to_string()),
    );
    win_overrides.insert("TEMP".to_string(), None);

    let win_out = build_sanitized_child_env(&SanitizeEnvOptions {
        purpose: EnvSanitizePurpose::Agent,
        harness: None,
        base_env: Some(win_base),
        overrides: Some(win_overrides),
        platform: Some("win32".to_string()),
    });
    assert!(!win_out.contains_key("Path"));
    assert_eq!(
        win_out.get("PATH").map(String::as_str),
        Some(r"C:\Users\dev\.bun\bin;C:\Windows\System32")
    );
    assert_eq!(
        win_out.get("SystemRoot").map(String::as_str),
        Some(r"C:\Windows")
    );
    assert!(!win_out.contains_key("Temp"));
    assert!(!win_out.contains_key("TEMP"));
    assert!(!win_out.contains_key("mangosteen_auth_token"));

    // build_local_no_proxy_env
    let mut np_base = BTreeMap::new();
    np_base.insert(
        "NO_PROXY".to_string(),
        "corp.internal, localhost ".to_string(),
    );
    let np = build_local_no_proxy_env(Some(&np_base));
    assert_eq!(
        np.get("NO_PROXY").map(String::as_str),
        Some("corp.internal,localhost,127.0.0.1,::1")
    );
    assert_eq!(np.get("no_proxy"), np.get("NO_PROXY"));
}

// ---------------------------------------------------------------------------
// 2. Project lifecycle & auto-detected checks
// ---------------------------------------------------------------------------

#[tokio::test]
async fn project_lifecycle_init_detect_checks_and_update_config() {
    let (_tmp, repo) = make_git_repo();
    fs::write(
        repo.join("package.json"),
        r#"{"scripts":{"typecheck":"tsc --noEmit","test":"bun test","lint":"eslint ."}}"#,
    )
    .unwrap();
    fs::write(repo.join("bun.lock"), "").unwrap();

    let detected = auto_detect_project_checks(&repo).unwrap();
    assert_eq!(detected.len(), 3);
    assert_eq!(detected[0].command, "bun run typecheck");
    assert_eq!(detected[1].command, "bun run test");
    assert_eq!(detected[2].command, "bun run lint");

    let before = get_project_status(&repo).unwrap();
    assert!(!before.initialized);
    assert!(before.project.is_none());

    let initialized = init_project(
        &repo,
        InitProjectInput {
            name: Some("Demo Project".to_string()),
            output_language: Some(OutputLanguage::ZhCn),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(initialized.schema_version, SCHEMA_VERSION);
    assert!(initialized.project_id.starts_with("proj-"));
    assert_eq!(initialized.name, "Demo Project");
    assert_eq!(initialized.privacy_mode, PrivacyMode::Local);
    assert_eq!(initialized.output_language, Some(OutputLanguage::ZhCn));
    assert_eq!(initialized.checks.as_ref().unwrap().commands.len(), 3);
    assert_eq!(initialized.worktree.as_ref().unwrap().enabled, Some(true));
    assert_eq!(
        initialized
            .worktree
            .as_ref()
            .unwrap()
            .auto_cleanup_idle_hours,
        Some(24)
    );

    // Local privacy mode injects .mangosteen/ into .git/info/exclude
    let exclude = fs::read_to_string(repo.join(".git/info/exclude")).unwrap();
    assert!(exclude.contains("/.mangosteen/"));

    // Idempotent second init returns same projectId
    let again = ensure_project_initialized(&repo).await.unwrap();
    assert_eq!(again.project_id, initialized.project_id);
    assert_eq!(
        get_project_meta(&repo).unwrap().project_id,
        initialized.project_id
    );

    // Update config: set and then tri-state clear nullable fields
    let updated = update_project_config(
        &repo,
        UpdateProjectConfigPatch {
            name: Some("Renamed Project".to_string()),
            output_language: Some(Some(OutputLanguage::En)),
            shell: Some(Some(ProjectShellPreference::GitBash)),
            github: Some(Some(ProjectGitHubConfig {
                repo: Some("acme/mangosteen".to_string()),
                default_base_branch: Some("main".to_string()),
            })),
            checks: Some(ProjectChecksConfig {
                commands: vec![ProjectCheckCommand {
                    id: "tc".to_string(),
                    name: "TC".to_string(),
                    command: "bun run typecheck".to_string(),
                    match_paths: None,
                }],
                fail_fast: Some(true),
            }),
            worktree: Some(ProjectWorktreePatch {
                auto_cleanup_idle_hours: Some(Some(12)),
                setup_script: Some(Some("bun install".to_string())),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(updated.name, "Renamed Project");
    assert_eq!(updated.output_language, Some(OutputLanguage::En));
    assert_eq!(updated.shell, Some(ProjectShellPreference::GitBash));
    assert_eq!(
        updated.github.as_ref().and_then(|g| g.repo.as_deref()),
        Some("acme/mangosteen")
    );
    assert_eq!(
        updated
            .worktree
            .as_ref()
            .and_then(|w| w.auto_cleanup_idle_hours),
        Some(12)
    );
    assert_eq!(
        updated
            .worktree
            .as_ref()
            .and_then(|w| w.setup_script.as_deref()),
        Some("bun install")
    );

    let cleared = update_project_config(
        &repo,
        UpdateProjectConfigPatch {
            output_language: Some(None),
            shell: Some(None),
            github: Some(None),
            worktree: Some(ProjectWorktreePatch {
                setup_script: Some(None),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(cleared.output_language, None);
    assert_eq!(cleared.shell, None);
    assert_eq!(cleared.github, None);
    assert_eq!(
        cleared
            .worktree
            .as_ref()
            .and_then(|w| w.setup_script.as_deref()),
        None
    );
    assert_eq!(
        cleared
            .worktree
            .as_ref()
            .and_then(|w| w.auto_cleanup_idle_hours),
        Some(12)
    );
}

// ---------------------------------------------------------------------------
// 3. Task CRUD, OCC revision_conflict, title adoption, status derivation & sorting
// ---------------------------------------------------------------------------

#[tokio::test]
async fn task_crud_occ_titles_pin_sorting_and_status_derivation() {
    let (_tmp, repo) = make_git_repo();

    // create_task auto-initializes project and pre-creates attachments dir
    let t_default = create_task(&repo, CreateTaskInput::default())
        .await
        .unwrap();
    assert_eq!(t_default.schema_version, SCHEMA_VERSION);
    assert_eq!(t_default.title, "新任务");
    assert_eq!(t_default.title_source, Some(TaskTitleSource::Default));
    assert_eq!(t_default.revision, 1);
    assert!(
        task_attachments_dir_path(&repo, &t_default.id)
            .unwrap()
            .exists()
    );
    assert!(is_task_auto_title_eligible(
        &t_default.title,
        t_default.title_source
    ));

    // Derived title from initialPrompt with mentions
    let t_derived = create_task(
        &repo,
        CreateTaskInput {
            initial_prompt: Some("请帮我重构登录重试逻辑".to_string()),
            mentions: Some(vec![TaskFileMention {
                path: "src/auth.ts".to_string(),
                start_line: None,
                end_line: None,
            }]),
            mode: Some(TaskInteractionMode::Plan),
            tier: Some(TaskTier::Sota),
            worktree: Some(CreateTaskWorktreeInput {
                enabled: Some(false),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(t_derived.title, "重构登录重试逻辑");
    assert_eq!(t_derived.title_source, Some(TaskTitleSource::Derived));
    assert_eq!(t_derived.mode, TaskInteractionMode::Plan);
    assert_eq!(t_derived.tier, TaskTier::Sota);
    assert!(!t_derived.worktree.enabled);
    assert_eq!(
        t_derived.worktree.branch_mode,
        Some(TaskBranchMode::MainDir)
    );
    assert_eq!(t_derived.worktree.branch_owned, Some(false));

    // OCC revision_conflict
    let conflict = update_task_meta(
        &repo,
        &t_derived.id,
        UpdateTaskMetaPatch {
            mode: Some(TaskInteractionMode::Auto),
            ..Default::default()
        },
        UpdateTaskMetaOptions {
            expected_revision: Some(99),
            preserve_updated_at: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(conflict.code, MangosteenErrorCode::RevisionConflict);

    // Harness title adoption: ignores placeholder / system wrapper, upgrades derived preserving updatedAt
    let ignored = apply_harness_task_title(&repo, &t_derived.id, "New session - 2026")
        .await
        .unwrap();
    assert!(!ignored.updated);
    assert!(ignored.state.is_none());

    let adopted = apply_harness_task_title(&repo, &t_derived.id, "登录重试逻辑重构方案")
        .await
        .unwrap();
    assert!(adopted.updated);
    let adopted_state = adopted.state.unwrap();
    assert_eq!(adopted_state.title, "登录重试逻辑重构方案");
    assert_eq!(adopted_state.title_source, Some(TaskTitleSource::Harness));
    assert_eq!(adopted_state.updated_at, t_derived.updated_at);

    // Already harness-titled -> not eligible for overwrite
    let second_adopt = apply_harness_task_title(&repo, &t_derived.id, "另一个标题")
        .await
        .unwrap();
    assert!(!second_adopt.updated);
    assert_eq!(second_adopt.state.unwrap().title, "登录重试逻辑重构方案");

    // User-edited title sets title_source = User; worktree patch sets & clears fields cleanly
    let user_renamed = update_task_meta(
        &repo,
        &t_default.id,
        UpdateTaskMetaPatch {
            title: Some("用户手写标题".to_string()),
            worktree: Some(TaskWorktreePatch {
                branch: Some(Some("task/demo".to_string())),
                ..Default::default()
            }),
            ..Default::default()
        },
        UpdateTaskMetaOptions {
            expected_revision: Some(t_default.revision),
            preserve_updated_at: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(user_renamed.title_source, Some(TaskTitleSource::User));
    assert_eq!(user_renamed.worktree.branch.as_deref(), Some("task/demo"));
    assert!(!is_task_auto_title_eligible(
        &user_renamed.title,
        user_renamed.title_source
    ));
    let cleared_branch = update_task_meta(
        &repo,
        &t_default.id,
        UpdateTaskMetaPatch {
            worktree: Some(TaskWorktreePatch {
                branch: Some(None),
                ..Default::default()
            }),
            ..Default::default()
        },
        UpdateTaskMetaOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(cleared_branch.worktree.branch, None);

    // Pinned toggle preserves updatedAt and sorts pinned first, then running, then updatedAt desc
    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    let t_newer = create_task(
        &repo,
        CreateTaskInput {
            title: Some("Newer idle".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let pinned = update_task_meta(
        &repo,
        &t_derived.id,
        UpdateTaskMetaPatch {
            pinned: Some(true),
            ..Default::default()
        },
        UpdateTaskMetaOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(pinned.pinned, Some(true));
    assert_eq!(pinned.updated_at, t_derived.updated_at);

    let mut runtime = HashMap::new();
    runtime.insert(
        t_default.id.clone(),
        RuntimeTaskSignals {
            is_running: true,
            waiting_elicitation_count: 0,
        },
    );
    let ordered = list_tasks(
        &repo,
        &ListTasksOptions {
            scope: ListTasksScope::Open,
            query: None,
            runtime_by_task_id: Some(&runtime),
        },
    )
    .unwrap();
    assert_eq!(
        ordered.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
        vec![
            t_derived.id.as_str(),
            t_default.id.as_str(),
            t_newer.id.as_str()
        ]
    );
    assert_eq!(
        compare_task_summaries(&ordered[0], &ordered[1]),
        std::cmp::Ordering::Less
    );

    // Query filtering
    let queried = list_tasks(
        &repo,
        &ListTasksOptions {
            scope: ListTasksScope::Open,
            query: Some("手写"),
            runtime_by_task_id: None,
        },
    )
    .unwrap();
    assert_eq!(queried.len(), 1);
    assert_eq!(queried[0].id, t_default.id);

    // Status derivation priority ladder
    assert_eq!(
        derive_task_status(
            &DeriveTaskStatusInput {
                status: TaskStatus::Closed,
                attention_reason: Some("err"),
                has_pending_questions: true,
                checks_all_passed: Some(false),
                review_verdict: Some(ReviewVerdict::Block),
                has_code_changes: true,
                has_open_pr: false,
                has_undelivered_changes: false,
            },
            RuntimeTaskSignals {
                is_running: true,
                waiting_elicitation_count: 2,
            }
        ),
        TaskDerivedStatus::Closed
    );
    assert_eq!(
        derive_task_status(
            &DeriveTaskStatusInput {
                status: TaskStatus::Open,
                attention_reason: None,
                has_pending_questions: true,
                checks_all_passed: None,
                review_verdict: None,
                has_code_changes: false,
                has_open_pr: false,
                has_undelivered_changes: false,
            },
            RuntimeTaskSignals {
                is_running: true,
                waiting_elicitation_count: 0,
            }
        ),
        TaskDerivedStatus::Running
    );
    assert_eq!(
        derive_task_status(
            &DeriveTaskStatusInput {
                status: TaskStatus::Open,
                attention_reason: None,
                has_pending_questions: true,
                checks_all_passed: None,
                review_verdict: None,
                has_code_changes: false,
                has_open_pr: false,
                has_undelivered_changes: false,
            },
            RuntimeTaskSignals::default()
        ),
        TaskDerivedStatus::NeedsAttention
    );
    assert_eq!(
        derive_task_status(
            &DeriveTaskStatusInput {
                status: TaskStatus::Open,
                attention_reason: None,
                has_pending_questions: false,
                checks_all_passed: Some(true),
                review_verdict: Some(ReviewVerdict::Pass),
                has_code_changes: true,
                has_open_pr: true,
                has_undelivered_changes: false,
            },
            RuntimeTaskSignals::default()
        ),
        TaskDerivedStatus::Idle
    );
    assert_eq!(
        derive_task_status(
            &DeriveTaskStatusInput {
                status: TaskStatus::Open,
                attention_reason: None,
                has_pending_questions: false,
                checks_all_passed: Some(true),
                review_verdict: Some(ReviewVerdict::Pass),
                has_code_changes: true,
                has_open_pr: true,
                has_undelivered_changes: true,
            },
            RuntimeTaskSignals::default()
        ),
        TaskDerivedStatus::ReadyToDeliver
    );
}

// ---------------------------------------------------------------------------
// 4. Messages, UTF-16 paste blocks, trimming, elicitation questions, preconditions
// ---------------------------------------------------------------------------

#[tokio::test]
async fn messages_paste_blocks_utf16_trimming_questions_and_preconditions() {
    let (_tmp, repo) = make_git_repo();
    let task = create_task(&repo, CreateTaskInput::default())
        .await
        .unwrap();

    // UTF-16 emoji + CJK paste block resolution (duplicate snippets + invalid SHA skipped)
    let snippet = "中文日志报错：连接超时 🚀\n第二行\n第三行\n第四行";
    let snippet_u16_len = snippet.encode_utf16().count();
    let prefix: String = snippet.chars().take(10).collect();
    let hint = TaskPasteBlockHint {
        length: snippet_u16_len,
        prefix,
        sha256: sha256_hex(snippet),
        line_count: 4,
        kind: Some(PasteBlockKind::Code),
    };
    let bad_hint = TaskPasteBlockHint {
        sha256: "0".repeat(64),
        ..hint.clone()
    };
    let upper_hint = TaskPasteBlockHint {
        sha256: hint.sha256.to_ascii_uppercase(),
        ..hint.clone()
    };
    let full_text = format!("前缀 🚀 说明\n\n{snippet}\n\n重复：\n\n{snippet}");
    let resolved =
        resolve_paste_blocks_from_hints(&full_text, Some(&[bad_hint, upper_hint, hint.clone()]));
    assert_eq!(resolved.len(), 2);
    assert!(resolved[0].end < resolved[1].start);
    assert_eq!(resolved[0].end - resolved[0].start, snippet_u16_len);

    // Verify UTF-16 slice round-trips cleanly
    let full_u16: Vec<u16> = full_text.encode_utf16().collect();
    assert_eq!(
        String::from_utf16(&full_u16[resolved[0].start..resolved[0].end]).unwrap(),
        snippet
    );
    assert_eq!(
        String::from_utf16(&full_u16[resolved[1].start..resolved[1].end]).unwrap(),
        snippet
    );

    // Cap at MAX_PASTE_BLOCKS
    let many_hints = vec![hint.clone(); MAX_PASTE_BLOCKS + 5];
    let many_text = (0..MAX_PASTE_BLOCKS + 5)
        .map(|_| snippet)
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(
        resolve_paste_blocks_from_hints(&many_text, Some(&many_hints)).len(),
        MAX_PASTE_BLOCKS
    );

    // Precondition failure prevents write
    let mut pre_input = AppendTaskMessageInput::new(TaskMessageRole::User, "should fail");
    pre_input.auto_title = Some(false);
    let err = append_task_message(
        &repo,
        &task.id,
        pre_input,
        Some(AppendTaskMessagePrecondition {
            revision: task.revision,
            check: Box::new(|| {
                Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    "blocked",
                ))
            }),
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::Conflict);
    assert!(
        read_task_state(&repo, &task.id)
            .unwrap()
            .messages
            .is_empty()
    );

    // First user message with paste block hints auto-titles task and persists UTF-16 paste blocks
    let mut first_msg = AppendTaskMessageInput::new(TaskMessageRole::User, full_text.clone());
    first_msg.paste_block_hints = Some(vec![hint]);
    let res = append_task_message(&repo, &task.id, first_msg, None)
        .await
        .unwrap();
    assert_eq!(res.state.title_source, Some(TaskTitleSource::Derived));
    assert_eq!(res.message.paste_blocks.as_ref().unwrap().len(), 1);
    let reloaded = read_task_state(&repo, &task.id).unwrap();
    assert_eq!(reloaded.messages[0].paste_blocks, res.message.paste_blocks);

    // Assistant message with persisted questions triggers needs_attention
    let mut q_msg = AppendTaskMessageInput::new(TaskMessageRole::Assistant, "请选择方案");
    q_msg.questions = Some(vec![ElicitationField {
        key: "__proto__".to_string(),
        kind: ElicitationFieldKind::Text,
        header: None,
        title: "目标目录".to_string(),
        description: None,
        required: true,
        options: None,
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
    }]);
    let q_res = append_task_message(&repo, &task.id, q_msg, None)
        .await
        .unwrap();
    assert_eq!(q_res.message.questions.as_ref().unwrap()[0].key, "q_1");
    assert_eq!(
        get_task_detail(&repo, &task.id, &GetTaskOptions::default())
            .unwrap()
            .derived_status,
        TaskDerivedStatus::NeedsAttention
    );

    // Remove message
    let after_rm = remove_task_message(&repo, &task.id, &q_res.message.id)
        .await
        .unwrap();
    assert_eq!(after_rm.messages.len(), 1);

    // trim_task_messages preserves original user prompt (non-slash / /plan), drops index 1
    let mut msgs: Vec<TaskMessage> = (0..MAX_TASK_MESSAGES + 5)
        .map(|i| TaskMessage {
            delegation: None,
            id: format!("msg-{i:04}"),
            role: TaskMessageRole::User,
            at: 1000 + i as i64,
            text: format!("message {i}"),
            mode: None,
            run_id: None,
            harness: None,
            model: None,
            effective_model: None,
            model_fallback: None,
            attachments: None,
            mentions: None,
            paste_blocks: None,
            slash_command: None,
            skill_name: None,
            steps_summary: None,
            blocks: None,
            checkpoint: None,
            review_report: None,
            consultation: None,
            checks_snapshot: None,
            questions: None,
        })
        .collect();
    let trimmed = trim_task_messages(msgs.clone());
    assert_eq!(trimmed.len(), MAX_TASK_MESSAGES);
    assert_eq!(trimmed[0].id, "msg-0000");
    assert_eq!(trimmed[1].id, "msg-0006");

    // When oldest is a /check command, index 0 is evicted and msg-0001 (user) becomes preserved index 0
    msgs[0].slash_command = Some(SlashCommandKind::Check);
    let trimmed_check = trim_task_messages(msgs.clone());
    assert_eq!(trimmed_check.len(), MAX_TASK_MESSAGES);
    assert_eq!(trimmed_check[0].id, "msg-0001");
    assert_eq!(trimmed_check[1].id, "msg-0006");

    // When all messages are assistant messages, eviction strictly drops from index 0
    for m in &mut msgs {
        m.role = TaskMessageRole::Assistant;
    }
    let trimmed_assistant = trim_task_messages(msgs);
    assert_eq!(trimmed_assistant.len(), MAX_TASK_MESSAGES);
    assert_eq!(trimmed_assistant[0].id, "msg-0005");
}

// ---------------------------------------------------------------------------
// 5. Queued turns & plans
// ---------------------------------------------------------------------------

#[tokio::test]
async fn queued_turns_and_plans_lifecycle() {
    let (_tmp, repo) = make_git_repo();
    let task = create_task(&repo, CreateTaskInput::default())
        .await
        .unwrap();

    let mut q_ids = Vec::new();
    for i in 0..MAX_QUEUED_TURNS {
        let res = enqueue_turn(
            &repo,
            &task.id,
            EnqueueTurnInput::new(format!("turn {i}"), TaskInteractionMode::Auto),
        )
        .await
        .unwrap();
        q_ids.push(res.queued.id);
    }

    let overflow = enqueue_turn(
        &repo,
        &task.id,
        EnqueueTurnInput::new("overflow", TaskInteractionMode::Auto),
    )
    .await
    .unwrap_err();
    assert_eq!(overflow.code, MangosteenErrorCode::InvalidInput);
    assert!(overflow.message.contains("排队消息已达上限"));

    let peek = peek_queued_turn(&repo, &task.id).unwrap();
    assert_eq!(peek.turn.as_ref().unwrap().text, "turn 0");

    let updated = update_queued_turn(&repo, &task.id, &q_ids[0], "edited turn 0")
        .await
        .unwrap();
    assert_eq!(updated.queued_turns[0].text, "edited turn 0");

    let after_rm = remove_queued_turn(&repo, &task.id, &q_ids[0])
        .await
        .unwrap();
    assert_eq!(after_rm.queued_turns.len(), MAX_QUEUED_TURNS - 1);

    let cleared = clear_queued_turns(&repo, &task.id).await.unwrap();
    assert!(cleared.queued_turns.is_empty());
    assert!(peek_queued_turn(&repo, &task.id).unwrap().turn.is_none());

    // Plans
    save_task_plan(&repo, &task.id, "# Plan\n- Step 1\n")
        .await
        .unwrap();
    let d1 = get_task(&repo, &task.id, &GetTaskOptions::default()).unwrap();
    assert_eq!(d1.plan_markdown.as_deref(), Some("# Plan\n- Step 1\n"));
    assert!(list_tasks(&repo, &ListTasksOptions::default()).unwrap()[0].has_plan);

    delete_task_plan(&repo, &task.id).await.unwrap();
    let d2 = get_task(&repo, &task.id, &GetTaskOptions::default()).unwrap();
    assert_eq!(d2.plan_markdown, None);
    assert!(!list_tasks(&repo, &ListTasksOptions::default()).unwrap()[0].has_plan);
}

// ---------------------------------------------------------------------------
// 6. Runs, dispatch seq fencing, provider sessions, retry attention clearing
// ---------------------------------------------------------------------------

#[tokio::test]
async fn runs_dispatch_seq_provider_sessions_and_retry_attention() {
    let (_tmp, repo) = make_git_repo();
    let task = create_task(&repo, CreateTaskInput::default())
        .await
        .unwrap();

    let rid = make_run_id();
    assert!(rid.starts_with("run-"));
    assert_eq!(rid.split('-').count(), 3);

    // Enqueue a turn and consume it via upsert_task_run + allocate_dispatch_seq
    let queued = enqueue_turn(
        &repo,
        &task.id,
        EnqueueTurnInput::new("follow up", TaskInteractionMode::Auto),
    )
    .await
    .unwrap();

    let review_input = RunReviewInput {
        source_message_id: "msg-src1".to_string(),
        code_tree_hash: "a".repeat(64),
        baseline_head: "b".repeat(40),
        base_branch_head: "c".repeat(40),
        native_read_only: true,
        snapshot: None,
    };

    let mut run1 = make_run(&task.id, "run-interrupted", RunStatus::Failed);
    run1.action = AgentAction::Review;
    run1.failure_category = Some(RunFailureCategory::HubInterrupted);
    run1.error_summary = Some("Hub 重启后检测到中断的孤儿运行".to_string());
    run1.review_input = Some(review_input.clone());
    let s1 = upsert_task_run(
        &repo,
        &task.id,
        run1,
        UpsertTaskRunOptions {
            consume_queued_turn_id: Some(queued.queued.id),
            allocate_dispatch_seq: true,
            expected_revision: None,
        },
    )
    .await
    .unwrap();
    assert!(s1.queued_turns.is_empty());
    assert_eq!(s1.next_dispatch_seq, Some(1));

    // Set HUB_INTERRUPTED_ATTENTION_REASON then accept durable review retry -> clears attention
    update_task_meta(
        &repo,
        &task.id,
        UpdateTaskMetaPatch {
            attention_reason: Some(Some(HUB_INTERRUPTED_ATTENTION_REASON.to_string())),
            ..Default::default()
        },
        UpdateTaskMetaOptions::default(),
    )
    .await
    .unwrap();

    let mut retry_run = make_run(&task.id, "run-retry-1", RunStatus::Running);
    retry_run.action = AgentAction::Review;
    retry_run.review_input = Some(review_input.clone());
    retry_run.review_retry = Some(RunReviewRetry {
        retry_of_run_id: "run-interrupted".to_string(),
        idempotency_key: "k-1".to_string(),
        request_hash: "e".repeat(64),
    });
    let s_retry = upsert_task_run(&repo, &task.id, retry_run, UpsertTaskRunOptions::default())
        .await
        .unwrap();
    assert_eq!(s_retry.attention_reason, None);

    // Unrelated PR/CI attention is preserved when retrying a failed review
    let mut failed_retry = make_run(&task.id, "run-retry-1", RunStatus::Failed);
    failed_retry.action = AgentAction::Review;
    failed_retry.error_summary = Some("触发模型限流（429）".to_string());
    failed_retry.review_input = Some(review_input.clone());
    upsert_task_run(
        &repo,
        &task.id,
        failed_retry,
        UpsertTaskRunOptions::default(),
    )
    .await
    .unwrap();
    let pr_attention = "PR #42 远端 CI 失败：unit-tests";
    update_task_meta(
        &repo,
        &task.id,
        UpdateTaskMetaPatch {
            attention_reason: Some(Some(pr_attention.to_string())),
            ..Default::default()
        },
        UpdateTaskMetaOptions::default(),
    )
    .await
    .unwrap();
    let mut retry_run_2 = make_run(&task.id, "run-retry-2", RunStatus::Running);
    retry_run_2.action = AgentAction::Review;
    retry_run_2.review_input = Some(review_input);
    retry_run_2.review_retry = Some(RunReviewRetry {
        retry_of_run_id: "run-retry-1".to_string(),
        idempotency_key: "k-2".to_string(),
        request_hash: "f".repeat(64),
    });
    let s_retry_2 = upsert_task_run(
        &repo,
        &task.id,
        retry_run_2,
        UpsertTaskRunOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(s_retry_2.attention_reason.as_deref(), Some(pr_attention));

    // finalize_run_start_commit sets child_pid & child_identity without bumping updated_at
    let before_ts = s_retry_2.updated_at;
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    finalize_run_start_commit(
        &repo,
        &task.id,
        "run-retry-2",
        FinalizeRunStartCommitOptions {
            child_pid: Some(4242),
            child_identity: Some("linux:12345".to_string()),
            consume_queued_turn_id: None,
        },
    )
    .await
    .unwrap();
    let after_fin = read_task_state(&repo, &task.id).unwrap();
    assert_eq!(after_fin.updated_at, before_ts);
    let r_fin = after_fin
        .runs
        .iter()
        .find(|r| r.id == "run-retry-2")
        .unwrap();
    assert_eq!(r_fin.child_pid, Some(4242));
    assert_eq!(r_fin.child_identity.as_deref(), Some("linux:12345"));

    // Provider session monotonic dispatch_seq fencing & allocate_task_dispatch_seq
    update_task_provider_session(
        &repo,
        &task.id,
        "codex:gpt-5.4",
        make_cursor("sess-5", Some(5)),
    )
    .await
    .unwrap();
    // Stale cursor (seq 3 < 5) is ignored
    let fenced = update_task_provider_session(
        &repo,
        &task.id,
        "codex:gpt-5.4",
        make_cursor("sess-3-stale", Some(3)),
    )
    .await
    .unwrap();
    assert_eq!(
        fenced.provider_sessions["codex:gpt-5.4"].session_id,
        "sess-5"
    );

    // allocate_task_dispatch_seq advances past max providerSessions seq (5 -> 6)
    let next_seq = allocate_task_dispatch_seq(&repo, &task.id).await.unwrap();
    assert_eq!(next_seq, 6);

    // Mark unhealthy & record native compaction cursor (drops other buckets)
    update_task_provider_session(
        &repo,
        &task.id,
        "agy:neon",
        make_cursor("sess-agy", Some(6)),
    )
    .await
    .unwrap();
    let unhealthy = mark_task_provider_session_unhealthy(&repo, &task.id, "agy:neon")
        .await
        .unwrap();
    assert!(!unhealthy.provider_sessions["agy:neon"].healthy);

    let compacted = record_native_compaction_cursor(
        &repo,
        &task.id,
        "codex:gpt-5.4",
        make_cursor("sess-5", Some(7)),
    )
    .await
    .unwrap();
    assert_eq!(compacted.provider_sessions.len(), 1);
    assert!(compacted.provider_sessions.contains_key("codex:gpt-5.4"));

    // clear_task_provider_sessions clears all cursors and stores summary/files
    let cleared = clear_task_provider_sessions(
        &repo,
        &task.id,
        "Compacted summary text",
        ClearProviderSessionsOptions {
            compacted_up_to_message_id: Some(Some("msg-001".to_string())),
            compacted_files: Some(Some(TaskCompactedFileSet {
                modified: vec!["src.ts".to_string()],
                read: vec!["README.md".to_string()],
            })),
        },
    )
    .await
    .unwrap();
    assert!(cleared.provider_sessions.is_empty());
    assert_eq!(
        cleared.compacted_summary.as_deref(),
        Some("Compacted summary text")
    );
    assert_eq!(
        cleared.compacted_up_to_message_id.as_deref(),
        Some("msg-001")
    );

    // MAX_AGENT_RUNS cap
    for i in 0..MAX_AGENT_RUNS + 5 {
        upsert_task_run(
            &repo,
            &task.id,
            make_run(&task.id, &format!("run-cap-{i:03}"), RunStatus::Succeeded),
            UpsertTaskRunOptions::default(),
        )
        .await
        .unwrap();
    }
    let final_runs = read_task_state(&repo, &task.id).unwrap().runs;
    assert_eq!(final_runs.len(), MAX_AGENT_RUNS);
    assert_eq!(
        final_runs.last().unwrap().id,
        format!("run-cap-{:03}", MAX_AGENT_RUNS + 4)
    );
}

// ---------------------------------------------------------------------------
// 7. Checks, reviews (evidence + legacy), finding waivers, cached observation lookup
// ---------------------------------------------------------------------------

#[tokio::test]
async fn checks_reviews_evidence_selection_and_finding_dispositions() {
    let (_tmp, repo) = make_git_repo();
    let head = git_head(&repo);
    let task = create_task(
        &repo,
        CreateTaskInput {
            title: Some("Review & Checks".to_string()),
            worktree: Some(CreateTaskWorktreeInput {
                base_branch: Some("main".to_string()),
                base_head: Some(head.clone()),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Partial passing checks snapshot -> checks_all_passed stays None in index
    record_task_checks(
        &repo,
        &task.id,
        TaskChecksSnapshot {
            id: "chk-partial".to_string(),
            ran_at: 1_700_000_000_000,
            code_tree_hash: Some("tree-a".to_string()),
            base_branch_head: Some(head.clone()),
            all_passed: true,
            partial: Some(true),
            applicable_count: Some(2),
            results: vec![],
        },
        Some(TaskDiffStats {
            additions: 3,
            deletions: 1,
            files_changed: 1,
        }),
    )
    .await
    .unwrap();
    let idx = read_task_index(&repo).unwrap();
    assert_eq!(idx.tasks[0].checks_all_passed, None);
    assert_eq!(
        idx.tasks[0].observed_code_tree_hash.as_deref(),
        Some("tree-a")
    );

    // Legacy review (no evidence) with finding -> review_concern -> waive -> idle -> reopen -> review_concern
    let finding = ReviewFinding {
        id: "f-1".to_string(),
        severity: ReviewFindingSeverity::Medium,
        title: "Check null case".to_string(),
        detail: None,
        files: None,
        suggestion: None,
        disposition: None,
        waived_reason: None,
        waived_at: None,
    };
    record_task_review(
        &repo,
        &task.id,
        make_review(
            "rev-legacy",
            ReviewVerdict::Concern,
            Some(vec![finding.clone()]),
        ),
    )
    .await
    .unwrap();
    assert_eq!(
        get_task(
            &repo,
            &task.id,
            &GetTaskOptions {
                current_code_tree_hash: Some(Some("tree-a")),
                ..Default::default()
            }
        )
        .unwrap()
        .derived_status,
        TaskDerivedStatus::ReviewConcern
    );

    // Waive finding with secret in reason -> sanitized + clears review_concern
    let waived = update_review_finding_disposition(
        &repo,
        &task.id,
        UpdateReviewFindingDispositionInput {
            message_id: None,
            review_id: Some("rev-legacy".to_string()),
            finding_id: "f-1".to_string(),
            finding_index: Some(0),
            disposition: ReviewFindingDisposition::Waived,
            reason: Some("Handled by token=sk-supersecret12345678".to_string()),
        },
    )
    .await
    .unwrap();
    let wf = &waived
        .latest_review
        .as_ref()
        .unwrap()
        .findings
        .as_ref()
        .unwrap()[0];
    assert_eq!(wf.disposition, Some(ReviewFindingDisposition::Waived));
    assert!(wf.waived_reason.as_deref().unwrap().contains("[REDACTED]"));
    assert_eq!(
        get_task(
            &repo,
            &task.id,
            &GetTaskOptions {
                current_code_tree_hash: Some(Some("tree-a")),
                ..Default::default()
            }
        )
        .unwrap()
        .derived_status,
        TaskDerivedStatus::Idle
    );

    // Evidenced review appended via append_task_message with observation -> selected by get_task via cached index
    let current_state = read_task_state(&repo, &task.id).unwrap();
    let keys = review_keys(&current_state, "");
    let mut ev_report = make_review("rev-ev-1", ReviewVerdict::Pass, None);
    ev_report.reviewed_code_tree_hash = Some("tree-ev".to_string());
    ev_report.reviewed_base_branch_head = Some(head.clone());
    ev_report.evidence = Some(ReviewEvidence {
        dispatch_seq: 2,
        baseline_head: head.clone(),
        requirements: keys.requirements,
        scope: keys.scope,
        coverage: ReviewEvidenceCoverage::Full,
    });
    let mut ev_msg = AppendTaskMessageInput::new(TaskMessageRole::Reviewer, "Looks great");
    ev_msg.review_report = Some(ev_report);
    ev_msg.review_observation = Some(ReviewObservation {
        code_tree_hash: Some("tree-ev".to_string()),
        current_base_branch_head: Some(head.clone()),
        base_head: Some(head.clone()),
    });
    let after_ev = append_task_message(&repo, &task.id, ev_msg, None)
        .await
        .unwrap();
    assert_eq!(
        after_ev.state.latest_review.as_ref().map(|r| r.id.as_str()),
        Some("rev-ev-1")
    );

    // get_task with omitted observation opts falls back to cached index hashes and selects rev-ev-1
    let detail_cached = get_task(&repo, &task.id, &GetTaskOptions::default()).unwrap();
    assert_eq!(
        detail_cached
            .state
            .latest_review
            .as_ref()
            .map(|r| r.id.as_str()),
        Some("rev-ev-1")
    );
    assert!(!detail_cached.review_stale);

    // Validation errors on disposition updates
    assert_eq!(
        update_review_finding_disposition(
            &repo,
            &task.id,
            UpdateReviewFindingDispositionInput {
                message_id: None,
                review_id: None,
                finding_id: "   ".to_string(),
                finding_index: None,
                disposition: ReviewFindingDisposition::Waived,
                reason: None,
            },
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        update_review_finding_disposition(
            &repo,
            &task.id,
            UpdateReviewFindingDispositionInput {
                message_id: Some("msg-nonexistent".to_string()),
                review_id: None,
                finding_id: "f-1".to_string(),
                finding_index: None,
                disposition: ReviewFindingDisposition::Waived,
                reason: None,
            },
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::NotFound
    );
}

// ---------------------------------------------------------------------------
// 8. Delivery, close, reopen, delete & Git ref cleanup
// ---------------------------------------------------------------------------

#[tokio::test]
async fn delivery_close_reopen_delete_and_git_ref_cleanup() {
    let (_tmp, repo) = make_git_repo();
    let head = git_head(&repo);
    let task = create_task(
        &repo,
        CreateTaskInput {
            title: Some("Git Ref Cleanup".to_string()),
            worktree: Some(CreateTaskWorktreeInput {
                enabled: Some(true),
                branch_mode: Some(TaskBranchMode::Attach),
                branch_owned: Some(false),
                path: Some("/tmp/fake-wt".to_string()),
                branch: Some("feat/attached".to_string()),
                base_branch: Some("main".to_string()),
                base_head: Some(head.clone()),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Seed all 4 Mangosteen git ref namespaces for this task
    let ref_checkpoint = format!("refs/mangosteen/checkpoints/{}/1", task.id);
    let ref_run_cp = format!("refs/mangosteen/run-checkpoints/{}/1", task.id);
    let ref_review = format!("refs/mangosteen/reviews/{}/1", task.id);
    let ref_rewind = format!("refs/mangosteen/rewind-backups/{}/1", task.id);
    for r in [&ref_checkpoint, &ref_run_cp, &ref_review, &ref_rewind] {
        let st = Command::new("git")
            .args(["update-ref", r, &head])
            .current_dir(&repo)
            .status()
            .unwrap();
        assert!(st.success());
    }

    // Open PR delivery with conditional attention clearing + worktree clear (preserving attached branch)
    update_task_meta(
        &repo,
        &task.id,
        UpdateTaskMetaPatch {
            attention_reason: Some(Some("PR CI failed".to_string())),
            ..Default::default()
        },
        UpdateTaskMetaOptions::default(),
    )
    .await
    .unwrap();

    let delivered = record_task_delivery(
        &repo,
        &task.id,
        TaskDeliveryState {
            delivered_at: 1_700_000_010_000,
            mode: TaskDeliveryMode::Pr,
            commit_hash: Some(head.clone()),
            short_hash: Some(head[..8].to_string()),
            commit_message: Some("feat: pr".to_string()),
            target_branch: Some("main".to_string()),
            files_count: Some(1),
            code_tree_hash: Some("tree-pr".to_string()),
            pushed_to_remote: Some(true),
            push_remote: Some("origin".to_string()),
            pushed_at: Some(1_700_000_010_000),
            push_error: None,
            pr: Some(TaskPrLink {
                provider: GitRemoteProvider::Github,
                repo: "acme/demo".to_string(),
                number: 77,
                provider_id: None,
                url: "https://github.com/acme/demo/pull/77".to_string(),
                title: "PR 77".to_string(),
                head_branch: "feat/attached".to_string(),
                base_branch: "main".to_string(),
                state: PrState::Open,
                merged_at: None,
                merge_commit: None,
                head_ref_oid: Some(head.clone()),
                ci_status: None,
                ci_failed_names: None,
                last_synced_at: 1_700_000_010_000,
            }),
        },
        RecordTaskDeliveryOptions {
            close_task: false,
            clear_worktree: true,
            clear_attention: ClearAttentionRule::when(|r| r.is_some_and(|s| s.contains("PR CI"))),
            preserve_branch: None,
            preserve_updated_at: false,
            advance_base_head: None,
            diff_stats: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(delivered.attention_reason, None);
    assert_eq!(delivered.worktree.path, None);
    // Attached branch preserved automatically
    assert_eq!(delivered.worktree.branch.as_deref(), Some("feat/attached"));

    // close_task deletes run-checkpoints & reviews, preserves checkpoints & rewind-backups
    enqueue_turn(
        &repo,
        &task.id,
        EnqueueTurnInput::new("pending", TaskInteractionMode::Auto),
    )
    .await
    .unwrap();
    let closed = close_task(&repo, &task.id).await.unwrap();
    assert_eq!(closed.status, TaskStatus::Closed);
    assert!(closed.closed_at.is_some());
    assert!(closed.queued_turns.is_empty());
    assert!(!git_ref_exists(&repo, &ref_run_cp));
    assert!(!git_ref_exists(&repo, &ref_review));
    assert!(git_ref_exists(&repo, &ref_checkpoint));
    assert!(git_ref_exists(&repo, &ref_rewind));

    // reopen_task restores open state
    let reopened = reopen_task(&repo, &task.id).await.unwrap();
    assert_eq!(reopened.status, TaskStatus::Open);
    assert_eq!(reopened.closed_at, None);

    // delete_task deletes ALL 4 ref namespaces and task record
    delete_task(&repo, &task.id).await.unwrap();
    assert!(!git_ref_exists(&repo, &ref_checkpoint));
    assert!(!git_ref_exists(&repo, &ref_rewind));
    assert!(
        list_tasks(
            &repo,
            &ListTasksOptions {
                scope: ListTasksScope::All,
                ..Default::default()
            }
        )
        .unwrap()
        .is_empty()
    );

    // General workspace delete_task_in_hub cleans per-task scratch dir
    let hub_tmp = TempDir::new().unwrap();
    let gw = ensure_general_workspace_initialized_sync_in_hub(hub_tmp.path()).unwrap();
    let g_task = create_task(&gw.root, CreateTaskInput::default())
        .await
        .unwrap();
    assert_eq!(g_task.title, "新对话");
    assert!(!g_task.worktree.enabled);
    let scratch = ensure_general_task_scratch_dir_in_hub(hub_tmp.path(), &g_task.id).unwrap();
    fs::write(scratch.join("out.txt"), "hello").unwrap();
    delete_task_in_hub(hub_tmp.path(), &gw.root, &g_task.id)
        .await
        .unwrap();
    assert!(
        !general_task_scratch_dir_path_in_hub(hub_tmp.path(), &g_task.id)
            .unwrap()
            .exists()
    );
}

// ---------------------------------------------------------------------------
// 9. Promotions & handoff links (including queued-turn guard & PayloadTooLarge fallback)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn promotions_and_handoff_links_with_fallbacks() {
    let (_tmp, repo) = make_git_repo();
    let source = create_task(
        &repo,
        CreateTaskInput {
            title: Some("Source".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let target = create_task(
        &repo,
        CreateTaskInput {
            title: Some("Target".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // Queued turn blocks auto-close on promotion
    let q = enqueue_turn(
        &repo,
        &source.id,
        EnqueueTurnInput::new("still queued", TaskInteractionMode::Auto),
    )
    .await
    .unwrap();
    let promo1 = record_task_promotion(
        &repo,
        &source.id,
        RecordTaskPromotionInput {
            project_id: "proj-1".to_string(),
            project_name: "Demo\x07  Project".to_string(),
            target_task_id: target.id.clone(),
            target_task_title: "  ".to_string(),
            close_source: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!promo1.closed_now);
    assert_eq!(
        promo1.close_skipped_reason,
        Some(TaskPromotionCloseSkippedReason::QueuedTurns)
    );
    assert_eq!(promo1.record.project_name, "Demo Project");
    assert_eq!(promo1.record.task_title, "转入任务");
    assert!(
        promo1
            .state
            .messages
            .last()
            .unwrap()
            .text
            .contains("原会话保持打开")
    );

    // Clear queue -> handoff link closes source
    remove_queued_turn(&repo, &source.id, &q.queued.id)
        .await
        .unwrap();
    let handoff = record_task_handoff_link(
        &repo,
        &source.id,
        RecordTaskHandoffLinkInput {
            task_id: target.id.clone(),
            task_title: "Handoff Target".to_string(),
            handed_off_at: Some(1_700_000_000_500),
            close_source: true,
        },
    )
    .await
    .unwrap();
    assert!(handoff.closed_now);
    assert_eq!(handoff.state.status, TaskStatus::Closed);
    assert_eq!(handoff.state.handed_off_to.as_ref().unwrap().len(), 1);
    assert!(
        handoff
            .state
            .messages
            .last()
            .unwrap()
            .text
            .contains("当前任务已关闭归档")
    );

    // PayloadTooLarge fallback when task.json is right at MAX_TASK_BYTES
    let huge = create_task(
        &repo,
        CreateTaskInput {
            title: Some("Huge".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let chunk = "a".repeat(250 * 1024);
    for i in 0..8 {
        let mut m = AppendTaskMessageInput::new(TaskMessageRole::Assistant, format!("{i}:{chunk}"));
        m.auto_title = Some(false);
        let _ = append_task_message(&repo, &huge.id, m, None).await;
    }
    // Pad task.json directly right below MAX_TASK_BYTES so adding any promotedTo overflows
    let task_file = task_json_path(&repo, &huge.id).unwrap();
    let mut state = read_task_state(&repo, &huge.id).unwrap();
    let current_len = serde_json::to_string(&state).unwrap().len();
    let remaining = MAX_TASK_BYTES
        .saturating_sub(current_len)
        .saturating_sub(20);
    if remaining > 100 && !state.messages.is_empty() {
        let pad_len = remaining.min(100 * 1024);
        state.messages[0].text.push_str(&"z".repeat(pad_len));
        let compact = format!("{}\n", serde_json::to_string(&state).unwrap());
        if compact.len() <= MAX_TASK_BYTES {
            fs::write(&task_file, compact).unwrap();
        }
    }
    let promo_fallback = record_task_promotion(
        &repo,
        &huge.id,
        RecordTaskPromotionInput {
            project_id: "proj-big".to_string(),
            project_name: "Big".to_string(),
            target_task_id: target.id.clone(),
            target_task_title: "Overflow Target".to_string(),
            close_source: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    // Original task.json remains readable regardless of whether fallback stripped notice or returned SizeLimit
    assert!(read_task_state(&repo, &huge.id).is_ok());
    assert!(
        promo_fallback.closed_now
            || promo_fallback.close_skipped_reason
                == Some(TaskPromotionCloseSkippedReason::SizeLimit)
    );
}

// ---------------------------------------------------------------------------
// 10. Attachments (claim, ingest, serve, delete) & list_code_root_files
// ---------------------------------------------------------------------------

#[tokio::test]
async fn attachments_and_list_code_root_files_parity() {
    let (_tmp, repo) = make_git_repo();
    let hub = TempDir::new().unwrap();
    let task = create_task(&repo, CreateTaskInput::default())
        .await
        .unwrap();

    // Stage -> claim -> serve -> delete (referenced by message keeps file, unreferenced removes file)
    let staged = stage_upload_in_hub(
        hub.path(),
        &[
            StageUploadInput {
                name: "diagram.png".to_string(),
                bytes: make_png(1),
            },
            StageUploadInput {
                name: "notes.txt".to_string(),
                bytes: b"hello attachment".to_vec(),
            },
        ],
    )
    .unwrap();
    let staged_ids: Vec<String> = staged.iter().map(|m| m.id.clone()).collect();
    let claimed = claim_task_attachments_in_hub(hub.path(), &repo, &task.id, &staged_ids)
        .await
        .unwrap();
    assert_eq!(claimed.len(), 2);

    // Attach first file to a message so delete_task_attachment keeps its file on disk
    let mut msg_in = AppendTaskMessageInput::new(TaskMessageRole::User, "see diagram");
    msg_in.attachments = Some(vec![claimed[0].clone()]);
    append_task_message(&repo, &task.id, msg_in, None)
        .await
        .unwrap();

    let served = serve_task_attachment(&repo, &task.id, &claimed[0].id).unwrap();
    assert_eq!(served.mime_type, "image/png");
    assert_eq!(served.bytes, make_png(1));
    assert_eq!(
        served
            .headers
            .get("X-Content-Type-Options")
            .map(String::as_str),
        Some("nosniff")
    );

    // Delete referenced attachment -> removed from task.attachments, still servable via message attachment!
    let after_del_ref = delete_task_attachment(&repo, &task.id, &claimed[0].id)
        .await
        .unwrap();
    assert_eq!(after_del_ref.attachments.len(), 1);
    assert!(serve_task_attachment(&repo, &task.id, &claimed[0].id).is_ok());

    // Delete unreferenced attachment -> file removed from disk too
    let after_del_unref = delete_task_attachment(&repo, &task.id, &claimed[1].id)
        .await
        .unwrap();
    assert!(after_del_unref.attachments.is_empty());
    assert_eq!(
        serve_task_attachment(&repo, &task.id, &claimed[1].id)
            .unwrap_err()
            .code,
        MangosteenErrorCode::NotFound
    );

    // ingest_task_generated_attachments: dedup, caption backfill, invalid skipped, batch & task caps
    let img_a = make_png(10);
    let ingested1 = ingest_task_generated_attachments(
        &repo,
        &task.id,
        &[
            GeneratedAttachmentInput {
                name: "invalid.png".to_string(),
                bytes: b"not a png at all".to_vec(),
                caption: None,
            },
            GeneratedAttachmentInput {
                name: "chart.png".to_string(),
                bytes: img_a.clone(),
                caption: None,
            },
        ],
    )
    .await
    .unwrap();
    assert_eq!(ingested1.len(), 1);
    assert_eq!(ingested1[0].caption, None);

    // Re-ingest same bytes with caption -> deduped & caption backfilled
    let ingested2 = ingest_task_generated_attachments(
        &repo,
        &task.id,
        &[GeneratedAttachmentInput {
            name: "chart-copy.png".to_string(),
            bytes: img_a,
            caption: Some("Chart caption".to_string()),
        }],
    )
    .await
    .unwrap();
    assert_eq!(ingested2.len(), 1);
    assert_eq!(ingested2[0].id, ingested1[0].id);
    assert_eq!(ingested2[0].caption.as_deref(), Some("Chart caption"));

    // Per-call MAX_ATTACHMENTS_PER_ITEM cap & task-level MAX_TASK_ATTACHMENTS cap
    let batch: Vec<GeneratedAttachmentInput> = (20u8..(20 + MAX_ATTACHMENTS_PER_ITEM as u8 + 4))
        .map(|seed| GeneratedAttachmentInput {
            name: format!("img-{seed}.png"),
            bytes: make_png(seed),
            caption: None,
        })
        .collect();
    let capped_batch = ingest_task_generated_attachments(&repo, &task.id, &batch)
        .await
        .unwrap();
    assert_eq!(capped_batch.len(), MAX_ATTACHMENTS_PER_ITEM);

    // Fill up past MAX_TASK_ATTACHMENTS across multiple calls
    let mut seed_cursor = 50u8;
    for _ in 0..11 {
        let next_batch: Vec<GeneratedAttachmentInput> = (0..MAX_ATTACHMENTS_PER_ITEM)
            .map(|_| {
                let s = seed_cursor;
                seed_cursor = seed_cursor.wrapping_add(1);
                GeneratedAttachmentInput {
                    name: format!("fill-{s}.png"),
                    bytes: make_png(s),
                    caption: None,
                }
            })
            .collect();
        let _ = ingest_task_generated_attachments(&repo, &task.id, &next_batch)
            .await
            .unwrap();
    }
    assert_eq!(
        read_task_state(&repo, &task.id).unwrap().attachments.len(),
        MAX_TASK_ATTACHMENTS
    );

    // list_code_root_files: Git fast path (.gitignore, ignored dirs, ranking)
    fs::write(repo.join(".gitignore"), "ignored.log\n").unwrap();
    fs::write(repo.join("ignored.log"), "secret").unwrap();
    fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
    fs::write(repo.join("node_modules/pkg/index.js"), "x").unwrap();
    fs::create_dir_all(repo.join("src/nested")).unwrap();
    fs::write(repo.join("src/nested/foo_helper.ts"), "1").unwrap();
    fs::write(repo.join("src/my_foo.ts"), "2").unwrap();
    fs::write(repo.join("foo_root.ts"), "3").unwrap();

    let git_files = list_code_root_files(&repo, "foo", 40).unwrap();
    assert_eq!(
        git_files,
        vec![
            "foo_root.ts".to_string(),
            "src/nested/foo_helper.ts".to_string(),
            "src/my_foo.ts".to_string(),
        ]
    );
    let all_git = list_code_root_files(&repo, "", 40).unwrap();
    assert!(!all_git.iter().any(|p| p.contains("ignored.log")));
    assert!(!all_git.iter().any(|p| p.contains("node_modules")));

    // Non-git fallback walk skips symlinks and ignored dirs
    let non_git = TempDir::new().unwrap();
    fs::create_dir_all(non_git.path().join("dist")).unwrap();
    fs::write(non_git.path().join("dist/bundle.js"), "x").unwrap();
    fs::write(non_git.path().join("app.rs"), "fn main() {}").unwrap();
    #[cfg(unix)]
    {
        symlink(
            non_git.path().join("app.rs"),
            non_git.path().join("link.rs"),
        )
        .unwrap();
    }
    let walked = list_code_root_files(non_git.path(), "", 40).unwrap();
    assert_eq!(walked, vec!["app.rs".to_string()]);
}

// ---------------------------------------------------------------------------
// 11. Live bidirectional TS <-> Rust interop via `bun`
// ---------------------------------------------------------------------------

#[tokio::test]
async fn live_bun_ts_vs_rust_task_engine_and_env_sanitizer_interop() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    if !repo_root.join("src/core/engine.ts").exists() {
        return;
    }
    let bun_ok = Command::new("bun")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success());
    if !bun_ok {
        return;
    }

    let (_tmp, proj_dir) = make_git_repo();
    let head = git_head(&proj_dir);

    // Phase 1: Rust initializes project and mutates a full task
    let proj = init_project(
        &proj_dir,
        InitProjectInput {
            name: Some("Interop Project".to_string()),
            output_language: Some(OutputLanguage::ZhCn),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let rust_task = create_task(
        &proj_dir,
        CreateTaskInput {
            worktree: Some(CreateTaskWorktreeInput {
                enabled: Some(false),
                base_branch: Some("main".to_string()),
                base_head: Some(head.clone()),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let snippet = "const x = '🚀';\nline2\nline3\nline4";
    let hint = TaskPasteBlockHint {
        length: snippet.encode_utf16().count(),
        prefix: snippet.chars().take(8).collect(),
        sha256: sha256_hex(snippet),
        line_count: 4,
        kind: Some(PasteBlockKind::Code),
    };
    let mut msg_in = AppendTaskMessageInput::new(
        TaskMessageRole::User,
        format!("请修复互操作测试\n\n{snippet}"),
    );
    msg_in.paste_block_hints = Some(vec![hint]);
    append_task_message(&proj_dir, &rust_task.id, msg_in, None)
        .await
        .unwrap();

    enqueue_turn(
        &proj_dir,
        &rust_task.id,
        EnqueueTurnInput::new("rust queued turn", TaskInteractionMode::Auto),
    )
    .await
    .unwrap();
    save_task_plan(
        &proj_dir,
        &rust_task.id,
        "# Interop Plan\n- Verify parity\n",
    )
    .await
    .unwrap();
    record_task_checks(
        &proj_dir,
        &rust_task.id,
        TaskChecksSnapshot {
            id: "chk-interop".to_string(),
            ran_at: 1_700_000_000_000,
            code_tree_hash: Some("tree-interop".to_string()),
            base_branch_head: Some(head.clone()),
            all_passed: true,
            partial: None,
            applicable_count: None,
            results: vec![],
        },
        None,
    )
    .await
    .unwrap();
    record_task_review(
        &proj_dir,
        &rust_task.id,
        make_review(
            "rev-interop",
            ReviewVerdict::Concern,
            Some(vec![ReviewFinding {
                id: "F-1".to_string(),
                severity: ReviewFindingSeverity::Low,
                title: "Minor naming".to_string(),
                detail: None,
                files: None,
                suggestion: None,
                disposition: None,
                waived_reason: None,
                waived_at: None,
            }]),
        ),
    )
    .await
    .unwrap();
    update_review_finding_disposition(
        &proj_dir,
        &rust_task.id,
        UpdateReviewFindingDispositionInput {
            message_id: None,
            review_id: Some("rev-interop".to_string()),
            finding_id: "F-1".to_string(),
            finding_index: Some(0),
            disposition: ReviewFindingDisposition::Waived,
            reason: Some("Accepted".to_string()),
        },
    )
    .await
    .unwrap();

    // Phase 2: TS reads Rust-written state, verifies invariants, creates & mutates tasks,
    // and cross-checks env_sanitizer output.
    let ts_script = r##"
import {
  getProjectStatus,
  listTasks,
  getTask,
  peekQueuedTurn,
  createTask,
  appendTaskMessage,
  updateTaskMeta,
  saveTaskPlan,
  recordTaskHandoffLink,
} from "./src/core/task_engine.ts";
import { buildLocalNoProxyEnv, buildSanitizedChildEnv } from "./src/hub/env_sanitizer.ts";

const projDir = process.env.INTEROP_PROJ_DIR!;
const rustTaskId = process.env.INTEROP_RUST_TASK_ID!;

const status = getProjectStatus(projDir);
if (!status.initialized || status.project?.schemaVersion !== 7) {
  throw new Error("TS failed to read Rust-initialized project");
}

const listed = listTasks(projDir, { scope: "open" });
if (listed.length !== 1 || listed[0]!.id !== rustTaskId || !listed[0]!.hasPlan) {
  throw new Error("TS listTasks mismatch: " + JSON.stringify(listed));
}

const detail = getTask(projDir, rustTaskId, { currentCodeTreeHash: "tree-interop" });
if (detail.state.title !== "修复互操作测试") {
  throw new Error("Unexpected derived title: " + detail.state.title);
}
if (detail.state.messages[0]?.pasteBlocks?.length !== 1) {
  throw new Error("Missing pasteBlocks in Rust message");
}
const b = detail.state.messages[0]!.pasteBlocks![0]!;
const sliced = detail.state.messages[0]!.text.slice(b.start, b.end);
if (!sliced.startsWith("const x = '🚀';")) {
  throw new Error("UTF-16 paste block slice mismatch: " + JSON.stringify(sliced));
}
if (detail.derivedStatus !== "idle") {
  throw new Error("Expected idle after waiving finding, got " + detail.derivedStatus);
}
const peek = await peekQueuedTurn(projDir, rustTaskId);
if (peek.turn?.text !== "rust queued turn") {
  throw new Error("Queued turn mismatch");
}

// TS creates a second task and mutates both
const tsTask = await createTask(projDir, {
  title: "TS Created Task",
  worktree: { enabled: false },
});
await appendTaskMessage(projDir, tsTask.id, {
  role: "user",
  text: "Hello from TypeScript 🚀",
});
await updateTaskMeta(projDir, tsTask.id, { pinned: true });
await saveTaskPlan(projDir, tsTask.id, "# TS Plan\n");
await recordTaskHandoffLink(projDir, rustTaskId, {
  taskId: tsTask.id,
  taskTitle: tsTask.title,
  closeSource: false,
});

// Env sanitizer cross-check
const sanitizedWin = buildSanitizedChildEnv({
  purpose: "agent",
  platform: "win32",
  baseEnv: {
    Path: "C:\\Windows\\System32",
    MANGOSTEEN_AUTH_TOKEN: "secret",
    MANGOSTEEN_HUB_SECRET_X: "secret2",
    KEEP_ME: "ok",
  },
  overrides: {
    PATH: "C:\\Custom",
    MANGOSTEEN_TASK_ID: "task-interop",
  },
});
const noProxy = buildLocalNoProxyEnv({ NO_PROXY: "corp.local,localhost" });

console.log(JSON.stringify({
  projectId: status.project.projectId,
  tsTaskId: tsTask.id,
  sanitizedWin,
  noProxy,
}));
"##;

    let output = Command::new("bun")
        .args(["-e", ts_script])
        .env("INTEROP_PROJ_DIR", proj_dir.to_str().unwrap())
        .env("INTEROP_RUST_TASK_ID", &rust_task.id)
        .current_dir(&repo_root)
        .output()
        .expect("run bun interop");
    assert!(
        output.status.success(),
        "bun interop failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );

    let ts_out: Value = serde_json::from_slice(&output.stdout).expect("parse bun JSON output");
    assert_eq!(ts_out["projectId"].as_str(), Some(proj.project_id.as_str()));
    let ts_task_id = ts_out["tsTaskId"].as_str().unwrap().to_string();

    // Phase 3: Rust reads TS-created & TS-mutated state cleanly
    let rust_listed = list_tasks(&proj_dir, &ListTasksOptions::default()).unwrap();
    assert_eq!(rust_listed.len(), 2);
    // TS-pinned task sorts first
    assert_eq!(rust_listed[0].id, ts_task_id);
    assert_eq!(rust_listed[0].pinned, Some(true));
    assert!(rust_listed[0].has_plan);

    let ts_detail = get_task(&proj_dir, &ts_task_id, &GetTaskOptions::default()).unwrap();
    assert_eq!(ts_detail.state.title, "TS Created Task");
    assert_eq!(ts_detail.state.messages[0].text, "Hello from TypeScript 🚀");
    assert_eq!(ts_detail.plan_markdown.as_deref(), Some("# TS Plan\n"));

    let rust_reloaded = read_task_state(&proj_dir, &rust_task.id).unwrap();
    assert_eq!(
        rust_reloaded.handed_off_to.as_ref().unwrap()[0].task_id,
        ts_task_id
    );

    // Cross-check Rust env_sanitizer matches TS byte-for-byte
    let mut win_base = BTreeMap::new();
    win_base.insert("Path".to_string(), r"C:\Windows\System32".to_string());
    win_base.insert("MANGOSTEEN_AUTH_TOKEN".to_string(), "secret".to_string());
    win_base.insert("MANGOSTEEN_HUB_SECRET_X".to_string(), "secret2".to_string());
    win_base.insert("KEEP_ME".to_string(), "ok".to_string());
    let mut win_overrides = BTreeMap::new();
    win_overrides.insert("PATH".to_string(), Some(r"C:\Custom".to_string()));
    win_overrides.insert(
        "MANGOSTEEN_TASK_ID".to_string(),
        Some("task-interop".to_string()),
    );
    let rust_sanitized = build_sanitized_child_env(&SanitizeEnvOptions {
        purpose: EnvSanitizePurpose::Agent,
        harness: None,
        base_env: Some(win_base),
        overrides: Some(win_overrides),
        platform: Some("win32".to_string()),
    });
    assert_eq!(
        serde_json::to_value(&rust_sanitized).unwrap(),
        ts_out["sanitizedWin"]
    );

    let mut np_base = BTreeMap::new();
    np_base.insert("NO_PROXY".to_string(), "corp.local,localhost".to_string());
    let rust_np = build_local_no_proxy_env(Some(&np_base));
    assert_eq!(serde_json::to_value(&rust_np).unwrap(), ts_out["noProxy"]);
}
