//! Comprehensive integration & unit parity tests for Wave 2 `mgs_hub::executor`
//! (`HubExecutor`, `RunSupervisor`, `PostRunPipeline`, `TurnDispatcher`, `ProtocolWorkerPool`,
//! `SessionCoordinator`, `AgentVerifiedCheckTracker`, `review_workspace`, `review_retry`,
//! `DeliverySummarizer`, and concrete `HandoffExecutorBridge` / `PromoteExecutorBridge` /
//! `AutomationAskExecutor` bridges).

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command as StdCommand;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mgs_core::engine::{
    AppendTaskMessageInput, CreateTaskInput, CreateTaskWorktreeInput,
    HUB_INTERRUPTED_ATTENTION_REASON, InitProjectInput, UpdateProjectConfigPatch,
    append_task_message, create_task, init_project, read_task_plan_markdown, read_task_state,
    task_handoff_path, update_project_config, upsert_task_run,
};
use mgs_core::task_engine::UpsertTaskRunOptions;
use mgs_hub::automations::ask::{LocalProjectResolver, query_automation_task};
use mgs_hub::automations::types::AutomationAction;
use mgs_hub::drivers::registry::RunDriverRegistry;
use mgs_hub::drivers::types::{
    DeltaChannel, DriverAttachOptions, DriverAuthoritativeTotals, DriverElicitationRequest,
    DriverResolveContext, DriverRunResult, DriverSpawn, HarnessRunDriver, RunDriverId,
    RunDriverSession, SteerInput, SteerResult,
};
use mgs_hub::executor::check_reuse::{
    AgentVerifiedCheckTracker, is_read_only_git_segment, is_read_only_inspection_bash_command,
    match_auto_check_commands, split_top_level_and_chain, unwrap_shell_command,
};
use mgs_hub::executor::delivery_summarizer::SummarizeDeliveryOptions;
use mgs_hub::executor::post_run_pipeline::{
    TransientAcpHandshakeCheck, is_transient_acp_handshake_failure, should_persist_plan_reply,
};
use mgs_hub::executor::review_retry::{
    ResolvedReviewRetry, parse_review_retry, resolve_review_retry,
};
use mgs_hub::executor::review_workspace::{
    PrepareReviewOptions, ReviewMode, materialize_review, prepare_review, visible_review_path,
};
use mgs_hub::executor::run_supervisor::{CancelTaskRunOptions, build_review_spawn_env};
use mgs_hub::executor::types::{
    DispatchMode, HubPreferences, parse_slash_command, read_process_identity,
};
use mgs_hub::executor::worker_pool::{
    AcquireWorkerRequest, ProtocolWorkerPool, ProtocolWorkerPoolOptions, WarmWorkerProtocol,
    WarmWorkerScope, WorkerLeaseKeyComponents, compute_env_signature, compute_worker_lease_key,
};
use mgs_hub::executor::{
    ConsultTaskInput, DispatchTurnInput, DispatchTurnKind, HubExecutor, HubExecutorOptions,
    ManualTaskChecksOptions, PreviewNextTurnContextOptions,
};
use mgs_hub::handoff::{
    CreateHandedOffTaskDeps, CreateHandedOffTaskInput, HandoffExecutorBridge,
    create_handed_off_task,
};
use mgs_hub::promote::{PromoteDispatchTurnInput, PromoteExecutorBridge};
use mgs_hub::types::{DiscoveredModel, DiscoveredModelSource, DiscoveredModelTier, HarnessInfo};
use mgs_protocol::{
    AgentAction, AgentRunRecord, DeliverySuggestSource, DriverCapabilities, DriverOsSandboxMode,
    ElicitationAction, ElicitationField, ElicitationFieldKind, ElicitationMode,
    ElicitationResponsePayload, ElicitationSource, ElicitationValue, HarnessId, MangosteenError,
    MangosteenErrorCode, MangosteenResult, ModelTarget, ProjectCheckCommand, ProjectChecksConfig,
    ReviewEvidenceCoverage, ReviewVerdict, RunBillingMode, RunDispatchReason, RunFailureCategory,
    RunHandoffMode, RunStatus, RunTokenUsage, RunToolCategory, RunTraceEventPayload, RunWorkerMode,
    SlashCommandKind, SteerMode, TaskDelegationKind, TaskInteractionMode, TaskMessageDelegation,
    TaskMessageRole, TaskStatus,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

// ============================================================================
// Shared Test Fixtures & Mock Driver
// ============================================================================

fn git(dir: &Path, args: &[&str]) -> String {
    let out = StdCommand::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Tester")
        .env("GIT_AUTHOR_EMAIL", "tester@example.com")
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "tester@example.com")
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

async fn setup_git_project(checks: Option<ProjectChecksConfig>) -> (TempDir, PathBuf) {
    let tmp = TempDir::new().expect("tempdir");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).expect("mkdir repo");
    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["config", "user.name", "Tester"]);
    git(&repo, &["config", "user.email", "tester@example.com"]);
    fs::write(repo.join("README.md"), "# Demo Repo\n").expect("write readme");
    fs::write(repo.join("app.txt"), "hello world\n").expect("write app");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "initial commit"]);

    let init = InitProjectInput {
        name: Some("Demo".to_string()),
        ..Default::default()
    };
    init_project(&repo, init).await.expect("init_project");

    if let Some(checks_cfg) = checks {
        update_project_config(
            &repo,
            UpdateProjectConfigPatch {
                checks: Some(checks_cfg),
                ..Default::default()
            },
        )
        .await
        .expect("update_project_config");
    }

    let canon = mgs_core::fs::canonical_root(&repo).expect("canonical_root repo");
    (tmp, canon)
}

async fn create_demo_task(repo: &Path, title: &str) -> String {
    let created = create_task(
        repo,
        CreateTaskInput {
            title: Some(title.to_string()),
            mode: Some(TaskInteractionMode::Auto),
            worktree: Some(CreateTaskWorktreeInput {
                enabled: Some(true),
                base_branch: Some("main".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .expect("create_task");
    created.id
}

fn default_test_harnesses() -> Vec<HarnessInfo> {
    vec![
        HarnessInfo {
            id: HarnessId::Codex,
            label: "Codex".to_string(),
            subscription: "Plus".to_string(),
            installed: true,
            executable: Some("/bin/true".to_string()),
            models: vec![DiscoveredModel {
                id: "gpt-5.4".to_string(),
                label: Some("GPT-5.4".to_string()),
                provider: Some("openai".to_string()),
                tier: DiscoveredModelTier::Sota,
                source: DiscoveredModelSource::Builtin,
                supported_efforts: None,
                default_effort: None,
                intelligence: Some(95.0),
                cost: None,
                context_window: Some(200_000),
                is_free: Some(false),
                is_legacy: Some(false),
                priority: Some(100),
                effort_locked: None,
                effort_variants: None,
            }],
            default_model: Some("gpt-5.4".to_string()),
            detected_at: 1,
            note: None,
            billing_mode: Some(RunBillingMode::Subscription),
            slash_commands: None,
        },
        HarnessInfo {
            id: HarnessId::Agy,
            label: "Antigravity".to_string(),
            subscription: "Google".to_string(),
            installed: true,
            executable: Some("/bin/true".to_string()),
            models: vec![DiscoveredModel {
                id: "gemini-4-neon".to_string(),
                label: Some("Gemini 4 Neon".to_string()),
                provider: Some("google".to_string()),
                tier: DiscoveredModelTier::Sota,
                source: DiscoveredModelSource::Builtin,
                supported_efforts: None,
                default_effort: None,
                intelligence: Some(94.0),
                cost: None,
                context_window: Some(200_000),
                is_free: Some(false),
                is_legacy: Some(false),
                priority: Some(90),
                effort_locked: None,
                effort_variants: None,
            }],
            default_model: Some("gemini-4-neon".to_string()),
            detected_at: 1,
            note: None,
            billing_mode: Some(RunBillingMode::Subscription),
            slash_commands: None,
        },
    ]
}

type MockRunHandler = Arc<
    dyn Fn(
            DriverAttachOptions,
            Arc<AtomicBool>,
            Arc<Notify>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = DriverRunResult> + Send>>
        + Send
        + Sync,
>;

type MockSteerHandler = Arc<dyn Fn(SteerInput) -> SteerResult + Send + Sync>;

struct MockDriver {
    harnesses: Vec<HarnessId>,
    capabilities: DriverCapabilities,
    fail_resolve_spawn: Arc<AtomicBool>,
    handler: MockRunHandler,
    steer_handler: Option<MockSteerHandler>,
    invocations: Arc<Mutex<Vec<(HarnessId, String, String)>>>,
}

impl MockDriver {
    fn new(
        harnesses: Vec<HarnessId>,
        capabilities: DriverCapabilities,
        handler: MockRunHandler,
    ) -> Arc<Self> {
        Arc::new(Self {
            harnesses,
            capabilities,
            fail_resolve_spawn: Arc::new(AtomicBool::new(false)),
            handler,
            steer_handler: None,
            invocations: Arc::new(Mutex::new(Vec::new())),
        })
    }

    fn with_steer(mut self: Arc<Self>, steer: MockSteerHandler) -> Arc<Self> {
        Arc::get_mut(&mut self).unwrap().steer_handler = Some(steer);
        self
    }
}

impl HarnessRunDriver for MockDriver {
    fn id(&self) -> RunDriverId {
        RunDriverId::Mock
    }

    fn capabilities(&self, _ctx: &DriverResolveContext) -> DriverCapabilities {
        self.capabilities.clone()
    }

    fn can_handle(&self, ctx: &DriverResolveContext) -> bool {
        self.harnesses.contains(&ctx.target.harness)
    }

    fn resolve_spawn(&self, _ctx: &DriverResolveContext) -> MangosteenResult<DriverSpawn> {
        if self.fail_resolve_spawn.load(Ordering::Acquire) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "injected resolve_spawn fault",
            ));
        }
        Ok(DriverSpawn {
            command: "/bin/sh".to_string(),
            args: vec!["-c".to_string(), "exit 0".to_string()],
            display_command: "mock-driver".to_string(),
            stdio_pipe: false,
            env: None,
        })
    }

    fn attach(
        &self,
        mut child: tokio::process::Child,
        options: DriverAttachOptions,
    ) -> RunDriverSession {
        {
            let mut inv = self.invocations.lock().unwrap();
            inv.push((
                options.harness,
                options.model.clone(),
                options.prompt.clone(),
            ));
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancel_notify = Arc::new(Notify::new());
        let cancelled_c = Arc::clone(&cancelled);
        let cancel_notify_c = Arc::clone(&cancel_notify);

        let handler = Arc::clone(&self.handler);
        let done = Box::pin(async move {
            let _ = child.wait().await;
            handler(options, cancelled_c, cancel_notify_c).await
        });

        let cancelled_fn = Arc::clone(&cancelled);
        let notify_fn = Arc::clone(&cancel_notify);
        let cancel_fn: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            cancelled_fn.store(true, Ordering::Release);
            notify_fn.notify_waiters();
        });

        let steer_fn = self.steer_handler.clone().map(|sh| {
            Arc::new(move |input: SteerInput| {
                let sh = Arc::clone(&sh);
                Box::pin(async move { sh(input) })
                    as std::pin::Pin<Box<dyn std::future::Future<Output = SteerResult> + Send>>
            }) as mgs_hub::drivers::types::BoxSteerFn
        });

        RunDriverSession::new(
            RunDriverId::Mock,
            self.capabilities.clone(),
            done,
            cancel_fn,
            None,
            Arc::new(|| {}),
            Arc::new(String::new),
            steer_fn,
        )
    }
}

fn build_executor(
    driver: Arc<dyn HarnessRunDriver>,
    events_log: Arc<Mutex<Vec<Value>>>,
) -> HubExecutor {
    HubExecutor::new(HubExecutorOptions {
        get_hub_preferences: Some(Arc::new(HubPreferences::default)),
        initial_harnesses: Some(default_test_harnesses()),
        harness_probe: None,
        driver_registry: Some(RunDriverRegistry::new(vec![driver])),
        worker_pool_options: Some(ProtocolWorkerPoolOptions {
            registry_file_path: Some(None),
            ..Default::default()
        }),
        on_broadcast: Some(Arc::new(move |ev| {
            events_log.lock().unwrap().push(ev);
        })),
    })
}

// ============================================================================
// 1. Coding Turn, Streaming Deltas/Traces, State-Before-Event & Post-Run Pipeline
// ============================================================================

#[tokio::test]
async fn coding_turn_streams_deltas_commits_cursor_and_enforces_state_before_event() {
    let (_tmp, repo) = setup_git_project(None).await;
    let task_id = create_demo_task(&repo, "Coding Turn Test").await;
    let events = Arc::new(Mutex::new(Vec::<Value>::new()));

    let driver = MockDriver::new(
        vec![HarnessId::Codex],
        DriverCapabilities {
            steer_mode: SteerMode::NativeMidTurn,
            token_streaming: true,
            native_resume: true,
            os_sandbox: Some(DriverOsSandboxMode::Native),
        },
        Arc::new(|opts, _cancelled, _notify| {
            Box::pin(async move {
                (opts.on_session_id)("sess-codex-1");
                (opts.on_delta)(DeltaChannel::Thinking, "Analyzing codebase...");
                (opts.on_delta)(DeltaChannel::Text, "Updated app.txt successfully.");
                let file_path = Path::new(&opts.cwd).join("app.txt");
                fs::write(&file_path, "hello rust executor\n").expect("modify app.txt");
                (opts.on_trace_event)(RunTraceEventPayload::ToolStart {
                    turn_index: 1,
                    call_id: "c-write-1".to_string(),
                    parent_call_id: None,
                    tool_name: "write_file".to_string(),
                    category: RunToolCategory::Write,
                    summary: "write app.txt".to_string(),
                    input_text: Some("app.txt".to_string()),
                    input_truncated: None,
                    files_touched: Some(vec!["app.txt".to_string()]),
                    mgs_command: None,
                });
                (opts.on_trace_event)(RunTraceEventPayload::ToolEnd {
                    turn_index: 1,
                    call_id: "c-write-1".to_string(),
                    parent_call_id: None,
                    tool_name: "write_file".to_string(),
                    category: RunToolCategory::Write,
                    summary: "write app.txt".to_string(),
                    output: Some("ok".to_string()),
                    output_bytes: Some(2),
                    output_truncated: None,
                    is_error: Some(false),
                    exit_code: Some(0),
                    duration_ms: Some(15),
                    files_touched: Some(vec!["app.txt".to_string()]),
                    mgs_command: None,
                });
                (opts.on_authoritative_totals)(DriverAuthoritativeTotals {
                    usage: Some(RunTokenUsage {
                        input_tokens: 1200,
                        uncached_input_tokens: 1000,
                        output_tokens: 150,
                        cache_read_tokens: 200,
                        cache_write_tokens: 0,
                        reasoning_tokens: 0,
                        total_tokens: 1350,
                    }),
                    cost_usd: None,
                    turns_count: Some(1),
                });
                (opts.on_reply_text)("Updated app.txt successfully.");
                DriverRunResult {
                    exit_code: Some(0),
                    session_id: Some("sess-codex-1".to_string()),
                    reusable: Some(true),
                    ..Default::default()
                }
            })
        }),
    );

    let executor = build_executor(driver, Arc::clone(&events));

    // Verify State-Before-Event invariant directly inside a subscriber reacting to `run.ended`.
    let state_before_event_ok = Arc::new(AtomicBool::new(false));
    let exec_sub = executor.clone();
    let repo_sub = repo.clone();
    let tid_sub = task_id.clone();
    let sbe_flag = Arc::clone(&state_before_event_ok);
    let _unsub = executor.subscribe(Arc::new(move |ev| {
        if ev.get("type").and_then(Value::as_str) == Some("run.ended") {
            let busy = exec_sub.is_task_busy(&repo_sub, &tid_sub, false);
            let phase = exec_sub.get_pipeline_phase(&repo_sub, &tid_sub);
            let live = exec_sub.get_live_run_count();
            if !busy && phase.is_none() && live == 0 {
                sbe_flag.store(true, Ordering::Release);
            }
        }
    }));

    let res = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "Update app.txt".to_string(),
                ..Default::default()
            },
        )
        .await
        .expect("dispatch turn");
    assert_eq!(res.kind, DispatchTurnKind::Dispatched);
    let run_id = res.run_id.expect("run_id");

    assert!(executor.wait_for_task_settled(&repo, &task_id, 5_000).await);
    assert!(
        state_before_event_ok.load(Ordering::Acquire),
        "State-Before-Event violated: busy/phase/live was not cleared before run.ended"
    );

    // Run handle evicted from memory while disk artifacts remain readable.
    assert_eq!(executor.get_live_run_count(), 0);
    assert!(!executor.is_run_active(&run_id));
    assert!(!executor.read_run_log(&repo, &task_id, &run_id).is_empty());
    let (trace_events, has_trace) = executor.read_run_trace(&repo, &task_id, &run_id);
    assert!(has_trace);
    assert!(!trace_events.is_empty());
    let ctx_snap = executor
        .read_run_context(&repo, &task_id, &run_id)
        .expect("context.json persisted");
    assert_eq!(ctx_snap.run_id, run_id);
    assert_eq!(ctx_snap.handoff_mode, RunHandoffMode::FirstRun);

    // Persisted task state has succeeded run, WIP checkpoint, assistant reply, cursor, and handoff.md.
    let state = read_task_state(&repo, &task_id).expect("read task state");
    let run = state
        .runs
        .iter()
        .find(|r| r.id == run_id)
        .expect("run record");
    assert_eq!(run.status, RunStatus::Succeeded);
    assert_eq!(run.code_changed, Some(true));
    assert!(run.wip_commit_hash.is_some());
    assert_eq!(run.native_session_id.as_deref(), Some("sess-codex-1"));
    assert_eq!(run.usage.as_ref().map(|u| u.total_tokens), Some(1350));
    assert!(
        state
            .messages
            .iter()
            .any(|m| m.role == TaskMessageRole::Assistant && m.text.contains("Updated app.txt"))
    );
    assert!(
        state
            .provider_sessions
            .values()
            .any(|c| c.session_id == "sess-codex-1" && c.healthy && c.reuse_key.is_some())
    );
    let handoff_path = task_handoff_path(&repo, &task_id).unwrap();
    assert!(handoff_path.exists());

    // Next-turn preview should resolve `native_resume` with the committed cursor.
    let preview = executor
        .preview_next_turn_context(&repo, &task_id, PreviewNextTurnContextOptions::default())
        .await
        .expect("preview next turn");
    assert_eq!(preview.handoff_mode, RunHandoffMode::NativeResume);
    assert_eq!(preview.resumed_session_id.as_deref(), Some("sess-codex-1"));

    // Verify expected event types fired (`run.started`, `run.delta`, `pipeline.phase`, `run.ended`, `ready_to_deliver`).
    let evs = events.lock().unwrap();
    assert!(evs.iter().any(|e| e["type"] == "run.started"));
    assert!(
        evs.iter()
            .any(|e| e["type"] == "run.delta" && e["kind"] == "thinking")
    );
    assert!(
        evs.iter()
            .any(|e| e["type"] == "run.delta" && e["kind"] == "text")
    );
    assert!(
        evs.iter()
            .any(|e| e["type"] == "pipeline.phase" && e["phase"] == "wip")
    );
    assert!(
        evs.iter()
            .any(|e| e["type"] == "task.attention" && e["kind"] == "ready_to_deliver")
    );
}

// ============================================================================
// 2. Plan Auto-Persistence & Clarifying Question Guard
// ============================================================================

#[tokio::test]
async fn plan_turn_auto_persists_structured_plan_and_guards_existing_plan() {
    assert!(should_persist_plan_reply(
        "## Implementation Plan\n1. Inspect executor module\n2. Implement parity tests\n3. Verify clippy and rustfmt cleanly",
        false
    ));
    assert!(!should_persist_plan_reply(
        "## Quick question\nWhich target branch should we use?",
        true
    ));

    let (_tmp, repo) = setup_git_project(None).await;
    let task_id = create_demo_task(&repo, "Plan Test").await;
    let events = Arc::new(Mutex::new(Vec::new()));

    let plan_body = "## Technical Plan\n\n### Goals\n1. Port HubExecutor cleanly\n2. Preserve single-flight and queue invariants\n3. Verify parity with integration tests\n";
    let plan_body_clone = plan_body.to_string();
    let driver = MockDriver::new(
        vec![HarnessId::Codex],
        DriverCapabilities {
            steer_mode: SteerMode::NativeMidTurn,
            token_streaming: true,
            native_resume: true,
            os_sandbox: Some(DriverOsSandboxMode::Native),
        },
        Arc::new(move |opts, _, _| {
            let body = plan_body_clone.clone();
            Box::pin(async move {
                (opts.on_reply_text)(&body);
                DriverRunResult {
                    exit_code: Some(0),
                    session_id: Some("sess-plan-1".to_string()),
                    ..Default::default()
                }
            })
        }),
    );

    let executor = build_executor(driver, events);
    let res = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "/plan design executor".to_string(),
                ..Default::default()
            },
        )
        .await
        .expect("dispatch /plan");
    assert_eq!(res.kind, DispatchTurnKind::Dispatched);
    assert!(executor.wait_for_task_settled(&repo, &task_id, 5_000).await);

    let saved_plan = read_task_plan_markdown(&repo, &task_id)
        .expect("read plan")
        .expect("plan.md auto-saved");
    assert!(saved_plan.contains("## Technical Plan"));
}

// ============================================================================
// 3. Turn Queueing, Mid-Turn Steering (Native + Mode-Mismatch Queue) & Drain
// ============================================================================

#[tokio::test]
async fn mid_turn_steer_and_persistent_queue_draining_with_compact_and_check() {
    let (_tmp, repo) = setup_git_project(Some(ProjectChecksConfig {
        commands: vec![ProjectCheckCommand {
            id: "chk-ok".to_string(),
            name: "Echo Check".to_string(),
            command: "echo ok".to_string(),
            match_paths: None,
        }],
        fail_fast: None,
    }))
    .await;
    let task_id = create_demo_task(&repo, "Steer & Queue Test").await;
    let events = Arc::new(Mutex::new(Vec::new()));

    let turn_counter = Arc::new(AtomicUsize::new(0));
    let release_first = Arc::new(Notify::new());
    let first_started = Arc::new(Notify::new());
    let steered_texts = Arc::new(Mutex::new(Vec::<String>::new()));

    let tc_c = Arc::clone(&turn_counter);
    let rf_c = Arc::clone(&release_first);
    let fs_c = Arc::clone(&first_started);
    let st_c = Arc::clone(&steered_texts);

    let driver = MockDriver::new(
        vec![HarnessId::Codex],
        DriverCapabilities {
            steer_mode: SteerMode::NativeMidTurn,
            token_streaming: true,
            native_resume: true,
            os_sandbox: Some(DriverOsSandboxMode::Native),
        },
        Arc::new(move |opts, _cancelled, _notify| {
            let idx = tc_c.fetch_add(1, Ordering::AcqRel);
            let rf = Arc::clone(&rf_c);
            let fs = Arc::clone(&fs_c);
            Box::pin(async move {
                if idx == 0 {
                    fs.notify_waiters();
                    rf.notified().await;
                }
                (opts.on_reply_text)(&format!("Completed turn #{idx}"));
                DriverRunResult {
                    exit_code: Some(0),
                    session_id: Some("sess-q-1".to_string()),
                    ..Default::default()
                }
            })
        }),
    )
    .with_steer(Arc::new(move |input| {
        st_c.lock().unwrap().push(input.text);
        SteerResult {
            accepted: true,
            mode: SteerMode::NativeMidTurn,
            turn_index: Some(1),
            reason: None,
            detail: None,
        }
    }));

    let executor = build_executor(driver, events);

    // Start Run 1 (blocks until `release_first` is notified).
    let r1 = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "First long turn".to_string(),
                ..Default::default()
            },
        )
        .await
        .expect("start turn 1");
    assert_eq!(r1.kind, DispatchTurnKind::Dispatched);
    first_started.notified().await;

    // 1. Mid-turn native steer in matching Auto mode succeeds!
    let steered = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "Please also add doc comments".to_string(),
                dispatch: Some(DispatchMode::Steer),
                ..Default::default()
            },
        )
        .await
        .expect("steer turn 1");
    assert_eq!(steered.kind, DispatchTurnKind::Steered);
    assert_eq!(steered.steer_mode, Some(SteerMode::NativeMidTurn));
    assert_eq!(steered_texts.lock().unwrap().len(), 1);

    // 2. A Plan steer during an Auto run must queue instead of steering across modes.
    let queued_plan = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "Plan next phase".to_string(),
                mode: Some(TaskInteractionMode::Plan),
                dispatch: Some(DispatchMode::Steer),
                ..Default::default()
            },
        )
        .await
        .expect("queue mismatched mode steer");
    assert_eq!(queued_plan.kind, DispatchTurnKind::Queued);

    // 3. Queue a `/check` and a `/compact` and another follow-up turn; verify all drain seamlessly.
    let q_chk = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "/check".to_string(),
                dispatch: Some(DispatchMode::Queue),
                ..Default::default()
            },
        )
        .await
        .expect("queue /check");
    assert_eq!(q_chk.kind, DispatchTurnKind::Queued);

    let q_cmp = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "/compact focus on tests".to_string(),
                dispatch: Some(DispatchMode::Queue),
                ..Default::default()
            },
        )
        .await
        .expect("queue /compact");
    assert_eq!(q_cmp.kind, DispatchTurnKind::Queued);

    let q_final = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "Final follow-up turn".to_string(),
                dispatch: Some(DispatchMode::Queue),
                ..Default::default()
            },
        )
        .await
        .expect("queue final");
    assert_eq!(q_final.kind, DispatchTurnKind::Queued);

    // Unblock Run 1 -> Run 2 (plan) -> /check -> /compact -> Run 3 (final) should all drain!
    release_first.notify_waiters();
    // Wait until all queued turns have drained and task is idle.
    let mut drained = false;
    for _ in 0..80 {
        let st = read_task_state(&repo, &task_id).unwrap();
        if st.queued_turns.is_empty() && !executor.is_task_busy(&repo, &task_id, false) {
            drained = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(drained, "queued turns failed to drain completely");

    let final_state = read_task_state(&repo, &task_id).unwrap();
    assert!(final_state.queued_turns.is_empty());
    assert_eq!(turn_counter.load(Ordering::Acquire), 3);
    assert!(
        final_state
            .latest_checks
            .as_ref()
            .is_some_and(|c| c.all_passed)
    );
    assert!(final_state.compacted_summary.is_some());
}

// ============================================================================
// 4. Cancellation, Launch Fault Rollback, and Exclusive/Drain Locks
// ============================================================================

#[tokio::test]
async fn cancellation_and_launch_fault_rollback_preserve_locks_and_clean_state() {
    let (_tmp, repo) = setup_git_project(None).await;
    let task_id = create_demo_task(&repo, "Cancel & Rollback Test").await;
    let events = Arc::new(Mutex::new(Vec::new()));

    let started = Arc::new(Notify::new());
    let started_c = Arc::clone(&started);
    let driver = MockDriver::new(
        vec![HarnessId::Codex],
        DriverCapabilities {
            steer_mode: SteerMode::NativeMidTurn,
            token_streaming: true,
            native_resume: true,
            os_sandbox: Some(DriverOsSandboxMode::Native),
        },
        Arc::new(move |_opts, cancelled, notify| {
            let s = Arc::clone(&started_c);
            Box::pin(async move {
                s.notify_waiters();
                if !cancelled.load(Ordering::Acquire) {
                    notify.notified().await;
                }
                DriverRunResult {
                    exit_code: Some(143),
                    ..Default::default()
                }
            })
        }),
    );

    let fail_flag = Arc::clone(&driver.fail_resolve_spawn);
    let executor = build_executor(driver, Arc::clone(&events));

    // A. Launch fault rolls back uncommitted user message & releases code-root lock.
    fail_flag.store(true, Ordering::Release);
    let err = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "Should fail before launch".to_string(),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::ExecutionFailed);
    assert!(!executor.is_task_busy(&repo, &task_id, false));
    assert_eq!(executor.get_live_run_count(), 0);
    let st_after_fault = read_task_state(&repo, &task_id).unwrap();
    assert!(
        st_after_fault.messages.is_empty(),
        "uncommitted user message must be rolled back on pre-launch fault"
    );

    // B. Active run cancellation sets status=Cancelled, skips wip phase, and settles cleanly.
    fail_flag.store(false, Ordering::Release);
    let r = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "Run to be cancelled".to_string(),
                ..Default::default()
            },
        )
        .await
        .expect("start run");
    let run_id = r.run_id.unwrap();
    started.notified().await;

    // Exclusive lock rejects while busy.
    let lock_err = executor
        .with_exclusive_task_lock(&repo, &task_id, "busy!", || async { Ok(()) })
        .await
        .unwrap_err();
    assert_eq!(lock_err.code, MangosteenErrorCode::AlreadyRunning);

    let cancelled = executor
        .cancel_task_run(
            &repo,
            &task_id,
            Some(&run_id),
            CancelTaskRunOptions {
                wait_for_settle_ms: Some(3_000),
                ..Default::default()
            },
        )
        .await
        .expect("cancel_task_run");
    assert!(cancelled);
    assert!(!executor.is_task_busy(&repo, &task_id, false));
    let st_cancelled = read_task_state(&repo, &task_id).unwrap();
    let rec = st_cancelled.runs.iter().find(|r| r.id == run_id).unwrap();
    assert_eq!(rec.status, RunStatus::Cancelled);
    assert!(
        !events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "pipeline.phase" && e["phase"] == "wip"),
        "cancelled run must not emit wip phase"
    );

    // C. Drain lock cancels a running task and executes cleanup body once settled.
    let r2 = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "Run to be drained".to_string(),
                ..Default::default()
            },
        )
        .await
        .expect("start run 2");
    let _ = r2.run_id.unwrap();
    started.notified().await;

    let drain_ran = executor
        .with_task_drain_lock(&repo, &task_id, true, Some(3_000), || async { Ok(42u32) })
        .await
        .expect("drain lock");
    assert_eq!(drain_ran, 42);
    assert!(!executor.is_task_busy(&repo, &task_id, false));
}

// ============================================================================
// 5. Warm ProtocolWorkerPool Reuse, Fencing, Eviction, TTL & Registry Cleanup
// ============================================================================

#[tokio::test]
async fn warm_worker_pool_reuses_fences_and_evicts_real_child_processes() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path().join("proj");
    let code_root = root.join("wt");
    fs::create_dir_all(&code_root).unwrap();
    let reg_path = tmp.path().join("warm-workers.json");

    // Verify lease key fencing ignores MANGOSTEEN_RUN_ID/MANGOSTEEN_WORKER_ID
    // and separates different mcpSignature / reuseKey / cwd.
    let mut env1 = BTreeMap::new();
    env1.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
    env1.insert("MANGOSTEEN_RUN_ID".to_string(), "run-a".to_string());
    let mut env2 = BTreeMap::new();
    env2.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
    env2.insert("MANGOSTEEN_RUN_ID".to_string(), "run-b".to_string());
    env2.insert("MANGOSTEEN_WORKER_ID".to_string(), "wrk-z".to_string());
    assert_eq!(compute_env_signature(&env1), compute_env_signature(&env2));

    let k1 = compute_worker_lease_key(&WorkerLeaseKeyComponents {
        harness: HarnessId::Codex,
        runtime_identity: Some("codex"),
        scope: WarmWorkerScope::Lead,
        root: &root,
        task_id: "task-1",
        code_root: &code_root,
        command: "/bin/cat",
        args: &[],
        env_signature: &compute_env_signature(&env1),
        mcp_signature: Some("mcp-v1"),
        reuse_key: Some("rk-1"),
    });
    let k2 = compute_worker_lease_key(&WorkerLeaseKeyComponents {
        harness: HarnessId::Codex,
        runtime_identity: Some("codex"),
        scope: WarmWorkerScope::Lead,
        root: &root,
        task_id: "task-1",
        code_root: &code_root,
        command: "/bin/cat",
        args: &[],
        env_signature: &compute_env_signature(&env2),
        mcp_signature: Some("mcp-v2"),
        reuse_key: Some("rk-1"),
    });
    assert_ne!(
        k1, k2,
        "different mcpSignature must produce different leaseKey"
    );

    let pool = ProtocolWorkerPool::new(ProtocolWorkerPoolOptions {
        idle_ttl_ms: Some(300),
        max_idle_global: Some(2),
        registry_file_path: Some(Some(reg_path.clone())),
        ..Default::default()
    });

    let mock_script = tmp.path().join("mock_codex_rpc.sh");
    fs::write(
        &mock_script,
        r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"serverInfo":{"name":"mock-codex","version":"1.0"}}}\n' "$id"
      ;;
    *'"method":"thread/start"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"thread":{"id":"thr-warm-1"}}}\n' "$id"
      ;;
    *'"method":"turn/start"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"turn":{"id":"turn-1"}}}\n' "$id"
      printf '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"ok"}}\n'
      printf '{"jsonrpc":"2.0","method":"turn/completed","params":{"turn":{"id":"turn-1","status":"completed"}}}\n'
      ;;
  esac
done
"#,
    )
    .unwrap();

    let make_req = |task_id: &str, mcp_sig: &str| AcquireWorkerRequest {
        protocol: WarmWorkerProtocol::Codex,
        profile: None,
        transition_from_reuse_key: None,
        harness: HarnessId::Codex,
        runtime_identity: Some("codex".to_string()),
        scope: WarmWorkerScope::Lead,
        root: root.clone(),
        task_id: task_id.to_string(),
        code_root: code_root.clone(),
        command: "/bin/sh".to_string(),
        args: vec![mock_script.to_string_lossy().to_string()],
        env: env1.clone(),
        mcp_signature: Some(mcp_sig.to_string()),
        reuse_key: Some(format!("rk-{mcp_sig}")),
    };

    let run_mock_turn = |worker: &mgs_hub::executor::worker_pool::LeasedWarmWorker| {
        let cwd_str = code_root.to_string_lossy().to_string();
        let conn = match &worker.connection {
            mgs_hub::executor::worker_pool::WarmWorkerConnectionHandle::Codex(c) => c.clone(),
            _ => panic!("expected codex connection"),
        };
        async move {
            let h = conn.execute_turn(mgs_hub::codex_app_server::CodexAppServerOptions {
                cwd: cwd_str,
                prompt: "ping".to_string(),
                developer_instructions: None,
                prompt_without_role_prefix: None,
                fallback_fresh_prompt: None,
                input_images: Vec::new(),
                fallback_input_images: None,
                mcp_servers: Vec::new(),
                mcp_signature: None,
                model: Some("gpt-5.4".to_string()),
                reasoning_effort: None,
                resumed_session_id: None,
                permission_policy: mgs_hub::drivers::types::RunPermissionPolicy::Write,
                external_sandbox_active: false,
                on_activity: None,
                on_phase: None,
                on_protocol_setup_ms: None,
                on_session_id: None,
                on_session_title: None,
                on_delta: None,
                on_trace_event: None,
                on_context_usage: None,
                on_usage: None,
                on_reply_text: None,
                on_generated_media: None,
                on_display_text: None,
                on_warning: None,
                on_approval_request: Arc::new(|_| true),
                on_elicitation_request: None,
                on_cancel_elicitation: None,
                on_structured_questions: None,
            });
            let res = h.done.await;
            assert_eq!(res.exit_code, 0);
        }
    };

    // 1. Cold spawn -> run real JSON-RPC handshake+turn -> release healthy -> warm reuse with identical PID!
    let a1 = pool.acquire(make_req("task-1", "v1")).expect("acquire 1");
    assert_eq!(a1.worker_mode, RunWorkerMode::ColdSpawn);
    let pid1 = a1.worker.pid.expect("pid1");
    assert!(read_process_identity(pid1).is_some());
    assert!(reg_path.exists(), "warm-workers.json should be persisted");
    run_mock_turn(&a1.worker).await;

    pool.release(&a1.worker.id, true, Some("done"));
    assert_eq!(pool.snapshot_stats().idle, 1);

    let a2 = pool.acquire(make_req("task-1", "v1")).expect("acquire 2");
    assert_eq!(a2.worker_mode, RunWorkerMode::WarmReuse);
    assert_eq!(a2.worker.pid, Some(pid1));
    assert_eq!(a2.worker.id, a1.worker.id);
    run_mock_turn(&a2.worker).await;

    // 2. Different mcpSignature evicts the old idle slot for task-1 and cold-spawns a fresh worker.
    pool.release(&a2.worker.id, true, Some("done"));
    let a3 = pool.acquire(make_req("task-1", "v2")).expect("acquire 3");
    assert_eq!(a3.worker_mode, RunWorkerMode::ColdSpawn);
    assert_ne!(a3.worker.pid, Some(pid1));

    // 3. Unhealthy release disposes immediately (zero idle).
    pool.release(&a3.worker.id, false, Some("tainted"));
    assert_eq!(pool.snapshot_stats().total, 0);

    // 4. Idle TTL eviction cleans up idle worker automatically after 300ms.
    let a4 = pool.acquire(make_req("task-2", "v1")).expect("acquire 4");
    run_mock_turn(&a4.worker).await;
    pool.release(&a4.worker.id, true, Some("done"));
    assert_eq!(pool.snapshot_stats().idle, 1);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(pool.snapshot_stats().total, 0);

    pool.shutdown_all();
    pool.wait_for_disposed(1500).await;
    assert!(
        !reg_path.exists(),
        "warm-workers.json must be removed once all workers are disposed"
    );
}

// ============================================================================
// 6. Elicitation Pause/Resume Lifecycle
// ============================================================================

#[tokio::test]
async fn elicitation_pauses_run_updates_waiting_count_and_resumes_on_resolve() {
    let (_tmp, repo) = setup_git_project(None).await;
    let task_id = create_demo_task(&repo, "Elicitation Test").await;
    let events = Arc::new(Mutex::new(Vec::new()));
    let elicited_notify = Arc::new(Notify::new());
    let elicited_c = Arc::clone(&elicited_notify);

    let driver = MockDriver::new(
        vec![HarnessId::Codex],
        DriverCapabilities {
            steer_mode: SteerMode::NativeMidTurn,
            token_streaming: true,
            native_resume: true,
            os_sandbox: Some(DriverOsSandboxMode::Native),
        },
        Arc::new(move |opts, _, _| {
            let n = Arc::clone(&elicited_c);
            Box::pin(async move {
                let req_fn = opts.on_elicitation_request.expect("elicitation callback");
                let notify_created = Arc::clone(&n);
                let resp = req_fn(DriverElicitationRequest {
                    tool_call_id: Some("call-elicit-1".to_string()),
                    mode: Some(ElicitationMode::Form),
                    source: Some(ElicitationSource::CodexUserInput),
                    url: None,
                    server_name: None,
                    message: "Choose deployment target".to_string(),
                    fields: Some(vec![ElicitationField {
                        key: "env".to_string(),
                        kind: ElicitationFieldKind::Text,
                        header: None,
                        title: "Environment".to_string(),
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
                    }]),
                    requested_schema: None,
                    on_created: Some(Arc::new(move |_| notify_created.notify_waiters())),
                })
                .await;
                let answer = resp
                    .content
                    .as_ref()
                    .and_then(|c| c.get("env"))
                    .map(|v| format!("{v:?}"))
                    .unwrap_or_default();
                (opts.on_reply_text)(&format!("Deployed with answer: {answer}"));
                DriverRunResult {
                    exit_code: Some(0),
                    ..Default::default()
                }
            })
        }),
    );

    let executor = build_executor(driver, Arc::clone(&events));
    let pending_ev_seen = Arc::new(AtomicBool::new(false));
    let pending_ev_notify = Arc::new(Notify::new());
    let pes = Arc::clone(&pending_ev_seen);
    let pen = Arc::clone(&pending_ev_notify);
    let _unsub = executor.subscribe(Arc::new(move |ev| {
        if ev.get("type").and_then(Value::as_str) == Some("elicitation.pending") {
            pes.store(true, Ordering::Release);
            pen.notify_waiters();
        }
    }));

    let res = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "Deploy app".to_string(),
                ..Default::default()
            },
        )
        .await
        .expect("dispatch");
    let run_id = res.run_id.unwrap();

    if !pending_ev_seen.load(Ordering::Acquire) {
        pending_ev_notify.notified().await;
    }
    let _ = elicited_notify;
    let pending = executor.list_pending_elicitations(Some(&repo));
    assert_eq!(pending.len(), 1);
    let item = &pending[0];
    assert_eq!(item.run_id, run_id);

    let signals = executor.get_runtime_signals_for_root(&repo);
    assert_eq!(signals[&task_id].waiting_elicitation_count, 1);

    let mut content = BTreeMap::new();
    content.insert(
        "env".to_string(),
        ElicitationValue::String("staging".to_string()),
    );
    executor
        .resolve_elicitation(
            &run_id,
            &item.elicitation_id,
            ElicitationResponsePayload {
                action: ElicitationAction::Accept,
                content: Some(content),
            },
            Some("user-1".to_string()),
        )
        .expect("resolve elicitation");

    assert!(executor.wait_for_task_settled(&repo, &task_id, 5_000).await);
    let state = read_task_state(&repo, &task_id).unwrap();
    assert!(
        state
            .messages
            .iter()
            .any(|m| m.role == TaskMessageRole::Assistant && m.text.contains("staging"))
    );
    let evs = events.lock().unwrap();
    assert!(evs.iter().any(|e| e["type"] == "elicitation.pending"));
    assert!(evs.iter().any(|e| e["type"] == "elicitation.resolved"));
    assert!(
        evs.iter()
            .any(|e| e["type"] == "task.attention" && e["kind"] == "elicitation")
    );
}

// ============================================================================
// 7. Review Workspace (Direct & Pinned), Retry Idempotency, and Review Block Attention
// ============================================================================

#[tokio::test]
async fn review_workflow_block_attention_pinned_materialization_and_idempotent_retry() {
    assert!(visible_review_path("src/main.rs"));
    assert!(!visible_review_path(".env"));
    assert!(!visible_review_path("secrets/id_rsa"));
    assert!(!visible_review_path("foo/../bar.rs"));
    assert!(!visible_review_path(".git/config"));
    assert!(!visible_review_path("certs/prod.pem"));

    let mut fake_host_env = BTreeMap::new();
    fake_host_env.insert("PATH".to_string(), "/usr/bin".to_string());
    fake_host_env.insert("AWS_SECRET_ACCESS_KEY".to_string(), "topsecret".to_string());
    fake_host_env.insert("MANGOSTEEN_AUTH_TOKEN".to_string(), "hubsecret".to_string());
    let review_env = build_review_spawn_env(Some(&fake_host_env), None, Some("linux"));
    assert!(review_env.contains_key("PATH"));
    assert_eq!(review_env.get("LANG").map(String::as_str), Some("C.UTF-8"));
    assert!(!review_env.contains_key("AWS_SECRET_ACCESS_KEY"));
    assert!(!review_env.contains_key("MANGOSTEEN_AUTH_TOKEN"));

    let (_tmp, repo) = setup_git_project(None).await;
    let task_id = create_demo_task(&repo, "Review Test").await;
    let events = Arc::new(Mutex::new(Vec::new()));

    // First review fails so we can test `retry_review` idempotency; second succeeds with `block`.
    let attempt = Arc::new(AtomicUsize::new(0));
    let att_c = Arc::clone(&attempt);
    let driver = MockDriver::new(
        vec![HarnessId::Codex, HarnessId::Agy],
        DriverCapabilities {
            steer_mode: SteerMode::NativeMidTurn,
            token_streaming: true,
            native_resume: true,
            os_sandbox: Some(DriverOsSandboxMode::Native),
        },
        Arc::new(move |opts, _, _| {
            let n = att_c.fetch_add(1, Ordering::AcqRel);
            Box::pin(async move {
                if n == 0 {
                    // First attempt: coding edit so worktree has a real diff.
                    fs::write(Path::new(&opts.cwd).join("app.txt"), "mutated\n").unwrap();
                    (opts.on_reply_text)("Edited app.txt");
                    return DriverRunResult {
                        exit_code: Some(0),
                        ..Default::default()
                    };
                }
                if n == 1 {
                    // Second attempt: `/review` fails.
                    return DriverRunResult {
                        exit_code: Some(1),
                        error_message: Some("reviewer crashed".to_string()),
                        ..Default::default()
                    };
                }
                // Third attempt: retried `/review` succeeds with `block`.
                let reply = "```mangosteen-review\n{\"verdict\":\"block\",\"summary\":\"Missing bounds check\",\"findings\":[{\"id\":\"F-1\",\"severity\":\"high\",\"title\":\"Bounds check\",\"files\":[\"app.txt\"]}]}\n```";
                (opts.on_reply_text)(reply);
                DriverRunResult {
                    exit_code: Some(0),
                    ..Default::default()
                }
            })
        }),
    );

    let executor = build_executor(driver, Arc::clone(&events));

    // Edit code first.
    executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "Edit app.txt".to_string(),
                ..Default::default()
            },
        )
        .await
        .expect("edit turn");
    assert!(executor.wait_for_task_settled(&repo, &task_id, 5_000).await);

    // Pinned-copy `prepare_review` + `materialize_review` integrity check.
    let task_snap = read_task_state(&repo, &task_id).unwrap();
    let wt_path = PathBuf::from(task_snap.worktree.path.as_ref().unwrap());
    let prepared = prepare_review(
        &repo,
        &wt_path,
        &task_snap,
        "run-pinned-check",
        "msg-placeholder",
        &PrepareReviewOptions {
            pinned_copy: Some(true),
            ..Default::default()
        },
        None,
    )
    .await
    .expect("prepare pinned review");
    assert_eq!(prepared.mode, ReviewMode::Pinned);
    let mat = materialize_review(&wt_path, &task_id, &prepared)
        .await
        .expect("materialize review");
    assert!(mat.intact());
    // Tampering with a file breaks `intact()`.
    fs::write(mat.cwd.join("extra.txt"), "tamper").unwrap();
    assert!(!mat.intact());
    mat.dispose();
    assert!(!mat.cwd.exists());

    // Run unfocused `/review` -> fails on attempt #1 so retry can verify task-wide `latest_review` + `review_block`.
    let rev_res = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "/review".to_string(),
                runner_override: Some(ModelTarget {
                    harness: HarnessId::Agy,
                    model: "gemini-4-neon".to_string(),
                    reasoning_effort: None,
                }),
                ..Default::default()
            },
        )
        .await
        .expect("dispatch /review");
    let failed_rev_run_id = rev_res.run_id.unwrap();
    assert!(executor.wait_for_task_settled(&repo, &task_id, 5_000).await);

    let state_failed = read_task_state(&repo, &task_id).unwrap();
    let failed_rec = state_failed
        .runs
        .iter()
        .find(|r| r.id == failed_rev_run_id)
        .unwrap();
    assert_eq!(failed_rec.status, RunStatus::Failed);
    assert!(failed_rec.review_input.is_some());

    // Retry review via `retry_review`!
    let retry_body = json!({
        "runId": failed_rev_run_id,
        "revision": state_failed.revision,
        "idempotencyKey": "retry-key-1",
    });
    let parsed_retry = parse_review_retry(&retry_body).expect("parse retry");
    assert!(matches!(
        resolve_review_retry(&repo, &state_failed, &parsed_retry).unwrap(),
        ResolvedReviewRetry::Launch(_)
    ));

    let retried_run_id = executor
        .retry_review(&repo, &task_id, &retry_body)
        .await
        .expect("retry_review");
    assert!(executor.wait_for_task_settled(&repo, &task_id, 5_000).await);

    // Repeating exact same idempotencyKey returns the accepted run_id idempotently!
    let dup_run_id = executor
        .retry_review(&repo, &task_id, &retry_body)
        .await
        .expect("idempotent retry_review");
    assert_eq!(dup_run_id, retried_run_id);

    // Same idempotencyKey with different target fails with Conflict.
    let bad_dup = json!({
        "runId": failed_rev_run_id,
        "revision": state_failed.revision,
        "idempotencyKey": "retry-key-1",
        "target": { "harness": "codex", "model": "gpt-5.4" },
    });
    let dup_err = executor
        .retry_review(&repo, &task_id, &bad_dup)
        .await
        .unwrap_err();
    assert_eq!(dup_err.code, MangosteenErrorCode::Conflict);

    // Verify review report persisted with Full coverage and `review_block` attention fired!
    let state_reviewed = read_task_state(&repo, &task_id).unwrap();
    let latest_rev = state_reviewed
        .latest_review
        .as_ref()
        .expect("latest_review");
    assert_eq!(latest_rev.verdict, ReviewVerdict::Block);
    assert_eq!(
        latest_rev.evidence.as_ref().map(|e| e.coverage),
        Some(ReviewEvidenceCoverage::Full)
    );
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "task.attention" && e["kind"] == "review_block")
    );
}

// ============================================================================
// 8. Passive Check Reuse (Unit + End-to-End PostRunPipeline Claiming)
// ============================================================================

#[tokio::test]
async fn passive_check_reuse_parsing_and_end_to_end_claiming() {
    let (_tmp, repo) = setup_git_project(Some(ProjectChecksConfig {
        commands: vec![
            ProjectCheckCommand {
                id: "tc".to_string(),
                name: "Typecheck".to_string(),
                command: "bun run typecheck".to_string(),
                match_paths: None,
            },
            ProjectCheckCommand {
                id: "tf".to_string(),
                name: "Fast Tests".to_string(),
                command: "bun run test:fast".to_string(),
                match_paths: None,
            },
        ],
        fail_fast: None,
    }))
    .await;

    // Unit checks for check_reuse parsers & safety guards.
    assert_eq!(
        unwrap_shell_command("sh -lc 'bun run typecheck && bun run test:fast'"),
        "bun run typecheck && bun run test:fast"
    );
    assert!(split_top_level_and_chain("bun run typecheck; rm -rf /").is_none());
    assert!(split_top_level_and_chain("bun run typecheck | cat").is_none());
    assert!(is_read_only_git_segment("git status -sb", &repo));
    assert!(!is_read_only_git_segment(
        "git -c core.pager=cat status",
        &repo
    ));
    assert!(is_read_only_inspection_bash_command(
        "git status -sb && git diff --stat",
        &repo
    ));

    let cmds = vec![
        ProjectCheckCommand {
            id: "tc".to_string(),
            name: "Typecheck".to_string(),
            command: "bun run typecheck".to_string(),
            match_paths: None,
        },
        ProjectCheckCommand {
            id: "tf".to_string(),
            name: "Fast Tests".to_string(),
            command: "bun run test:fast".to_string(),
            match_paths: None,
        },
    ];
    let m_both = match_auto_check_commands(
        "sh -lc 'bun run typecheck && bun run test:fast && git status'",
        &repo,
        &cmds,
    );
    assert_eq!(m_both.len(), 2);
    // Trailing mutator invalidates earlier check in `&&` chain!
    let m_mut = match_auto_check_commands("bun run typecheck && touch dirty.txt", &repo, &cmds);
    assert!(m_mut.is_empty());

    // Tracker race-free verification with injectable snapshot & sync token.
    let tracker = AgentVerifiedCheckTracker::new(
        repo.clone(),
        cmds.clone(),
        Some(Arc::new(|_| {
            Box::pin(async { Some("hash-final".to_string()) })
        })),
        Some(Arc::new(|_| Some("tok-1".to_string()))),
        None,
    );
    tracker.observe_event(&RunTraceEventPayload::ToolStart {
        turn_index: 1,
        call_id: "c1".to_string(),
        parent_call_id: None,
        tool_name: "bash".to_string(),
        category: RunToolCategory::Bash,
        summary: "bun run typecheck".to_string(),
        input_text: Some(r#"{"command":"bun run typecheck"}"#.to_string()),
        input_truncated: Some(false),
        files_touched: None,
        mgs_command: None,
    });
    tracker.observe_event(&RunTraceEventPayload::ToolEnd {
        turn_index: 1,
        call_id: "c1".to_string(),
        parent_call_id: None,
        tool_name: "bash".to_string(),
        category: RunToolCategory::Bash,
        summary: "bun run typecheck".to_string(),
        output: Some("ok".to_string()),
        output_bytes: Some(2),
        output_truncated: None,
        is_error: Some(false),
        exit_code: Some(0),
        duration_ms: Some(120),
        files_touched: None,
        mgs_command: None,
    });
    // Subsequent read-only inspection bash does NOT invalidate the verified check!
    tracker.observe_event(&RunTraceEventPayload::ToolStart {
        turn_index: 1,
        call_id: "c2".to_string(),
        parent_call_id: None,
        tool_name: "bash".to_string(),
        category: RunToolCategory::Bash,
        summary: "git status".to_string(),
        input_text: Some(r#"{"command":"git status -sb"}"#.to_string()),
        input_truncated: Some(false),
        files_touched: None,
        mgs_command: None,
    });
    tracker.observe_event(&RunTraceEventPayload::ToolEnd {
        turn_index: 1,
        call_id: "c2".to_string(),
        parent_call_id: None,
        tool_name: "bash".to_string(),
        category: RunToolCategory::Bash,
        summary: "git status".to_string(),
        output: Some("".to_string()),
        output_bytes: Some(0),
        output_truncated: None,
        is_error: Some(false),
        exit_code: Some(0),
        duration_ms: Some(5),
        files_touched: None,
        mgs_command: None,
    });
    let claimed = tracker.resolve_reusable_for_hash(Some("hash-final")).await;
    assert!(claimed.contains_key("tc"));

    // End-to-end passive claiming inside a real coding turn!
    let task_id = create_demo_task(&repo, "Passive Claim E2E").await;
    let events = Arc::new(Mutex::new(Vec::new()));
    let driver = MockDriver::new(
        vec![HarnessId::Codex],
        DriverCapabilities {
            steer_mode: SteerMode::NativeMidTurn,
            token_streaming: true,
            native_resume: true,
            os_sandbox: Some(DriverOsSandboxMode::Native),
        },
        Arc::new(|opts, _, _| {
            Box::pin(async move {
                fs::write(Path::new(&opts.cwd).join("app.txt"), "checked edit\n").unwrap();
                (opts.on_trace_event)(RunTraceEventPayload::ToolStart {
                    turn_index: 1,
                    call_id: "chk-call".to_string(),
                    parent_call_id: None,
                    tool_name: "bash".to_string(),
                    category: RunToolCategory::Bash,
                    summary: "bun run typecheck".to_string(),
                    input_text: Some(r#"{"command":"bun run typecheck"}"#.to_string()),
                    input_truncated: Some(false),
                    files_touched: None,
                    mgs_command: None,
                });
                (opts.on_trace_event)(RunTraceEventPayload::ToolEnd {
                    turn_index: 1,
                    call_id: "chk-call".to_string(),
                    parent_call_id: None,
                    tool_name: "bash".to_string(),
                    category: RunToolCategory::Bash,
                    summary: "bun run typecheck".to_string(),
                    output: Some("0 errors".to_string()),
                    output_bytes: Some(8),
                    output_truncated: None,
                    is_error: Some(false),
                    exit_code: Some(0),
                    duration_ms: Some(42),
                    files_touched: None,
                    mgs_command: None,
                });
                // Give the background snapshot capture a tiny moment inside the run before returning.
                tokio::time::sleep(Duration::from_millis(80)).await;
                (opts.on_reply_text)("Edited and verified typecheck");
                DriverRunResult {
                    exit_code: Some(0),
                    ..Default::default()
                }
            })
        }),
    );

    let executor = build_executor(driver, events);
    executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "Edit and typecheck".to_string(),
                ..Default::default()
            },
        )
        .await
        .expect("dispatch");
    assert!(executor.wait_for_task_settled(&repo, &task_id, 5_000).await);

    let st = read_task_state(&repo, &task_id).unwrap();
    let latest_checks = st.latest_checks.expect("passive check claimed");
    assert!(latest_checks.all_passed);
    assert_eq!(latest_checks.partial, Some(true));
    assert!(
        latest_checks
            .results
            .iter()
            .any(|r| r.check_id == "tc" && r.reused_from_run == Some(true))
    );
}

// ============================================================================
// 9. Manual Checks, Delivery Summarizer (Caching & Fallback), and Transient Handshake Helpers
// ============================================================================

#[tokio::test]
async fn manual_checks_and_delivery_summarizer_cache_and_fallback() {
    assert_eq!(
        parse_slash_command("/ask how does caching work?").command,
        Some(SlashCommandKind::Ask)
    );
    assert!(is_transient_acp_handshake_failure(
        &TransientAcpHandshakeCheck {
            driver_id: RunDriverId::Acp,
            handshake_failed: Some(true),
            cancelled: false,
            timed_out: false,
            rate_limited: false,
            spawn_error_msg: None,
            exit_code: Some(1),
            code_changed: false,
            retried_transient_handshake: false,
            action: AgentAction::Turn,
            error_summary: Some("ECONNRESET during initialize"),
        }
    ));

    let (_tmp, repo) = setup_git_project(Some(ProjectChecksConfig {
        commands: vec![ProjectCheckCommand {
            id: "c-pass".to_string(),
            name: "Lint".to_string(),
            command: "echo lint-ok".to_string(),
            match_paths: None,
        }],
        fail_fast: None,
    }))
    .await;
    let task_id = create_demo_task(&repo, "Checks & Summary Test").await;
    let events = Arc::new(Mutex::new(Vec::new()));
    let summary_calls = Arc::new(AtomicUsize::new(0));
    let sc_c = Arc::clone(&summary_calls);

    let driver = MockDriver::new(
        vec![HarnessId::Codex],
        DriverCapabilities {
            steer_mode: SteerMode::NativeMidTurn,
            token_streaming: true,
            native_resume: true,
            os_sandbox: Some(DriverOsSandboxMode::Native),
        },
        Arc::new(move |opts, _, _| {
            let sc = Arc::clone(&sc_c);
            Box::pin(async move {
                if opts.prompt.contains("commit")
                    || opts.prompt.contains("提交")
                    || opts.prompt.contains("subject")
                {
                    sc.fetch_add(1, Ordering::AcqRel);
                    (opts.on_reply_text)(
                        "```json\n{\"subject\":\"feat: update app greeting\",\"body\":\"- Update app.txt greeting\"}\n```",
                    );
                } else {
                    fs::write(Path::new(&opts.cwd).join("app.txt"), "greeting v2\n").unwrap();
                    (opts.on_reply_text)("Updated greeting");
                }
                DriverRunResult {
                    exit_code: Some(0),
                    ..Default::default()
                }
            })
        }),
    );

    let executor = build_executor(driver, Arc::clone(&events));
    executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "Update greeting".to_string(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(executor.wait_for_task_settled(&repo, &task_id, 5_000).await);

    // Run manual checks & confirm pipeline phases broadcast and clear cleanly.
    let snap = executor
        .run_manual_task_checks(&repo, &task_id, ManualTaskChecksOptions::default())
        .await
        .expect("run_manual_task_checks");
    assert!(snap.all_passed);
    assert!(executor.get_pipeline_phase(&repo, &task_id).is_none());
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "pipeline.phase"
                && e["phase"] == "checks"
                && e["checkName"] == "Lint")
    );

    // Summarize delivery -> model path + cache hit on 2nd call!
    let s1 = executor
        .summarize_delivery(&repo, &task_id, SummarizeDeliveryOptions::default())
        .await
        .expect("summarize_delivery 1");
    assert_eq!(s1.source, DeliverySuggestSource::Model);
    assert_eq!(s1.subject, "feat: update app greeting");
    assert!(s1.pr_body.contains("Lint：通过"));
    assert_eq!(summary_calls.load(Ordering::Acquire), 1);

    let s2 = executor
        .summarize_delivery(&repo, &task_id, SummarizeDeliveryOptions::default())
        .await
        .expect("summarize_delivery 2 (cached)");
    assert_eq!(s2.subject, s1.subject);
    assert_eq!(
        summary_calls.load(Ordering::Acquire),
        1,
        "second call with identical fingerprint must hit cache"
    );
}

// ============================================================================
// 10. Oracle `/ask` Consultation & Wave 2 Bridges (Handoff, Promote, Automations)
// ============================================================================

struct TestLocalProjectResolver {
    project_id: String,
    root: PathBuf,
}

impl LocalProjectResolver for TestLocalProjectResolver {
    fn resolve_local_project_root(&self, project_id: &str) -> Option<PathBuf> {
        (project_id == self.project_id).then(|| self.root.clone())
    }
}

#[tokio::test]
async fn oracle_consult_and_handoff_promote_automation_bridges() {
    let (_tmp, repo) = setup_git_project(None).await;
    let task_id = create_demo_task(&repo, "Bridge & Oracle Test").await;
    let events = Arc::new(Mutex::new(Vec::new()));

    let plan_started = Arc::new(Notify::new());
    let plan_release = Arc::new(Notify::new());
    let held_plan_once = Arc::new(AtomicBool::new(false));
    let ps_c = Arc::clone(&plan_started);
    let pr_c = Arc::clone(&plan_release);
    let hpo_c = Arc::clone(&held_plan_once);

    let driver = MockDriver::new(
        vec![HarnessId::Codex, HarnessId::Agy],
        DriverCapabilities {
            steer_mode: SteerMode::NativeMidTurn,
            token_streaming: true,
            native_resume: true,
            os_sandbox: Some(DriverOsSandboxMode::Native),
        },
        Arc::new(move |opts, _cancelled, _notify| {
            let ps = Arc::clone(&ps_c);
            let pr = Arc::clone(&pr_c);
            let hpo = Arc::clone(&hpo_c);
            Box::pin(async move {
                if opts.harness == HarnessId::Agy {
                    let reply = "```mangosteen-consultation\n{\"summary\":\"Architecture looks sound\",\"recommendations\":[{\"id\":\"C-1\",\"title\":\"Keep locks granular\"}]}\n```";
                    (opts.on_reply_text)(reply);
                    return DriverRunResult {
                        exit_code: Some(0),
                        ..Default::default()
                    };
                }
                if opts.prompt.contains("HOLD_PLAN") && !hpo.swap(true, Ordering::AcqRel) {
                    ps.notify_waiters();
                    pr.notified().await;
                }
                (opts.on_reply_text)("Bridge turn completed.");
                DriverRunResult {
                    exit_code: Some(0),
                    session_id: Some("sess-bridge-1".to_string()),
                    ..Default::default()
                }
            })
        }),
    );

    let executor = build_executor(driver, events);

    // 1. Start a read-only Plan run on Codex, then run a concurrent automated `/ask` on AGY!
    let plan_res = executor
        .dispatch_task_turn(
            &repo,
            &task_id,
            DispatchTurnInput {
                text: "/plan HOLD_PLAN".to_string(),
                runner_override: Some(ModelTarget {
                    harness: HarnessId::Codex,
                    model: "gpt-5.4".to_string(),
                    reasoning_effort: None,
                }),
                ..Default::default()
            },
        )
        .await
        .expect("start plan");
    assert_eq!(plan_res.kind, DispatchTurnKind::Dispatched);
    plan_started.notified().await;

    // `AutomationAskExecutor` bridge runs `query_automation_task` concurrently with read-only Plan!
    let resolver = TestLocalProjectResolver {
        project_id: "proj-1".to_string(),
        root: repo.clone(),
    };
    let auto_report = query_automation_task(
        &executor,
        &resolver,
        &AutomationAction::Ask {
            project_id: "proj-1".to_string(),
            task_id: task_id.clone(),
            question: "Review the architecture?".to_string(),
        },
        CancellationToken::new(),
    )
    .await
    .expect("query_automation_task");
    assert_eq!(auto_report.summary, "Architecture looks sound");

    // Release Plan run and wait for settlement.
    plan_release.notify_waiters();
    assert!(executor.wait_for_task_settled(&repo, &task_id, 5_000).await);

    // Verify consultation report persisted without corrupting lead providerSessions.
    let st = read_task_state(&repo, &task_id).unwrap();
    assert!(st.messages.iter().any(|m| m.consultation.is_some()));

    // 2. `HandoffExecutorBridge`: create handed-off task with initial_prompt dispatched via HubExecutor!
    let handoff_res = create_handed_off_task(
        CreateHandedOffTaskInput {
            project_root: repo.clone(),
            source_task_id: task_id.clone(),
            title: Some("Handed Off Task".to_string()),
            goal: Some("Continue cleanly".to_string()),
            brief_markdown: None,
            origin_mode: None,
            copy_plan: Some(false),
            close_source: Some(false),
            initial_prompt: Some("Start Turn 1 on handed off task".to_string()),
            runner_override: Some(ModelTarget {
                harness: HarnessId::Codex,
                model: "gpt-5.4".to_string(),
                reasoning_effort: None,
            }),
        },
        CreateHandedOffTaskDeps {
            executor: &executor,
            on_source_updated: None,
            on_target_created: None,
        },
    )
    .await
    .expect("create_handed_off_task");
    let target_tid = handoff_res.detail.state.id.clone();
    assert!(
        handoff_res
            .dispatch
            .as_ref()
            .and_then(|v| v.get("runId"))
            .is_some()
    );
    assert!(
        executor
            .wait_for_task_settled(&repo, &target_tid, 5_000)
            .await
    );

    // 3. `PromoteExecutorBridge`: dispatch turn & exclusive lock directly through trait!
    let promote_bridge: &dyn PromoteExecutorBridge = &executor;
    assert!(promote_bridge.supports_exclusive_task_lock());
    let dispatched_val = promote_bridge
        .dispatch_task_turn(
            &repo,
            &target_tid,
            PromoteDispatchTurnInput {
                text: "Promoted follow-up".to_string(),
                mode: TaskInteractionMode::Auto,
                runner_override: None,
                dispatch: "send".to_string(),
            },
        )
        .await
        .expect("promote bridge dispatch");
    assert_eq!(dispatched_val["kind"], "dispatched");
    assert!(
        executor
            .wait_for_task_settled(&repo, &target_tid, 5_000)
            .await
    );

    // Also verify `HandoffExecutorBridge::supports_exclusive_task_lock`.
    let handoff_bridge: &dyn HandoffExecutorBridge = &executor;
    assert!(handoff_bridge.supports_exclusive_task_lock());

    // Direct `consult_task` smoke check.
    let c_res = executor
        .consult_task(
            &repo,
            &task_id,
            ConsultTaskInput {
                question: "Second opinion?".to_string(),
                ..Default::default()
            },
        )
        .await
        .expect("consult_task");
    assert_eq!(c_res.target.harness, HarnessId::Agy);
    assert!(executor.wait_for_task_settled(&repo, &task_id, 5_000).await);
}

// ============================================================================
// 11. Startup Orphan-Run & Legacy Delegation Interruption Recovery
// ============================================================================

#[tokio::test]
async fn recover_orphaned_runs_marks_dead_hub_runs_and_delegations_failed() {
    let (_tmp, repo) = setup_git_project(None).await;
    let task_id = create_demo_task(&repo, "Orphan Recovery Test").await;

    // Persist a running run with a guaranteed-dead Hub PID + a running legacy delegation message.
    let orphan_run = AgentRunRecord {
        review_input: None,
        review_retry: None,
        id: "run-orphan-1".to_string(),
        task_id: task_id.clone(),
        action: AgentAction::Turn,
        harness: "codex".to_string(),
        model: "gpt-5.4".to_string(),
        effective_model: None,
        model_fallback: None,
        reasoning_effort: None,
        native_session_id: None,
        hub_pid: Some(999_999_999),
        child_pid: None,
        child_identity: None,
        status: RunStatus::Running,
        started_at: 1_700_000_000_000,
        ended_at: None,
        exit_code: None,
        duration_ms: 0,
        rate_limited: None,
        handshake_failed: None,
        failure_category: None,
        error_summary: None,
        log_path: "runs/run-orphan-1.log".to_string(),
        quota_pool: None,
        billing_mode: None,
        dispatch_reason: Some(RunDispatchReason::User),
        handoff_mode: Some(RunHandoffMode::FirstRun),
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
    };
    upsert_task_run(&repo, &task_id, orphan_run, UpsertTaskRunOptions::default())
        .await
        .expect("persist orphan run");

    let mut msg_in = AppendTaskMessageInput::new(TaskMessageRole::System, "delegating...");
    msg_in.id = Some("msg-del-1".to_string());
    msg_in.run_id = Some("run-del-1".to_string());
    let _ = append_task_message(&repo, &task_id, msg_in, None)
        .await
        .unwrap();
    // Attach legacy running delegation directly via mutate_task.
    mgs_core::engine::mutate_task(&repo, &task_id, None, |mut cur, _| async move {
        if let Some(m) = cur.messages.iter_mut().find(|m| m.id == "msg-del-1") {
            m.delegation = Some(TaskMessageDelegation {
                kind: TaskDelegationKind::Research,
                status: RunStatus::Running,
                delegated_by_run_id: "run-orphan-1".to_string(),
                source_message_id: "msg-0".to_string(),
                dispatch_seq: 1,
                commit: "1111111111111111111111111111111111111111".to_string(),
                tree: "2222222222222222222222222222222222222222222222222222222222222222"
                    .to_string(),
                baseline: "3333333333333333333333333333333333333333".to_string(),
                tip: "4444444444444444444444444444444444444444".to_string(),
                files: vec!["app.txt".to_string()],
                objective: "check".to_string(),
                evidence: None,
                decision: None,
                delivered_to_run_id: None,
                delivery_attempt_run_id: None,
                hub_pid: Some(999_999_999),
                hub_boot_id: None,
                needs_verification: None,
            });
        }
        Ok(mgs_core::engine::TaskMutationOutput::state_only(cur))
    })
    .await
    .unwrap();

    let executor = HubExecutor::new(HubExecutorOptions {
        worker_pool_options: Some(ProtocolWorkerPoolOptions {
            registry_file_path: Some(None),
            ..Default::default()
        }),
        ..Default::default()
    });
    executor
        .recover_orphaned_runs(std::slice::from_ref(&repo))
        .await;

    let recovered = read_task_state(&repo, &task_id).unwrap();
    let run = recovered
        .runs
        .iter()
        .find(|r| r.id == "run-orphan-1")
        .unwrap();
    assert_eq!(run.status, RunStatus::Failed);
    assert_eq!(
        run.failure_category,
        Some(RunFailureCategory::HubInterrupted)
    );
    assert_eq!(
        recovered.attention_reason.as_deref(),
        Some(HUB_INTERRUPTED_ATTENTION_REASON)
    );
    let del_msg = recovered
        .messages
        .iter()
        .find(|m| m.id == "msg-del-1")
        .unwrap();
    assert_eq!(
        del_msg.delegation.as_ref().map(|d| d.status),
        Some(RunStatus::Failed)
    );
    assert_eq!(
        del_msg
            .delegation
            .as_ref()
            .and_then(|d| d.needs_verification),
        Some(true)
    );
    assert_eq!(recovered.status, TaskStatus::Open);

    executor.shutdown_all().await;
}
