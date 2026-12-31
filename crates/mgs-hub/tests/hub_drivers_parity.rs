//! Comprehensive integration & parity tests for the Hub Drivers, Prompt & Context track.
//!
//! Covers:
//! - `stream_adapters` (tool classification, touched files, bounded inputs/outputs, CLI noise)
//! - `trace_collector` (JSONL persistence, ring buffer pagination, cost/usage, inferred compaction)
//! - `drivers::jsonrpc_process` (`LineFramer` UTF-8/oversized framing & `probe_jsonrpc_initialize`)
//! - `drivers::acp_profiles`, `drivers::types`, `drivers::registry`
//! - `codex_app_server` + `drivers::codex_driver` (live mock JSON-RPC child processes)
//! - `drivers::acp_driver` (AGY ACP & Custom ACP live mock JSON-RPC child processes)
//! - `context_brief` & `prompt` (watermarks, KV-cache ordering, noise folding, handoff/review/delivery)
//! - `handoff` & `promote` (real Git repos, dirty/untracked/binary state carry, general -> project promote)

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};
use std::sync::{Arc, Mutex};

use mgs_core::attachments::{
    StoreDirectAttachmentInput, store_direct_attachment, task_attachments_dir,
};
use mgs_core::engine::{
    AppendTaskMessageInput, CreateTaskInput, CreateTaskWorktreeOptions, InitProjectInput,
    RuntimeTaskSignals, append_task_message, create_task, create_task_worktree, init_project,
    read_task_plan_markdown, read_task_state, save_task_plan, task_handoff_path, task_runs_dir,
    upsert_task_run,
};
use mgs_core::general_workspace::ensure_general_workspace_initialized_sync_in_hub;
use mgs_core::process_tree::configure_tokio_process_group;
use mgs_core::task_engine::UpsertTaskRunOptions;
use mgs_hub::codex_app_server::{
    CodexAppServerOptions, FormatCodexTurnErrorOptions, drive_codex_app_server_process,
    format_codex_turn_error,
};
use mgs_hub::context_brief::{
    BuildHotBriefInput, BuildTaskHandoffBriefInput, TASK_HANDOFF_BRIEF_MAX_BYTES,
    UpstreamBaseDriftReport, WorkspaceSignalSummary, build_hot_brief_entries,
    build_task_handoff_brief, fold_noisy_infra_failures_for_digest,
};
use mgs_hub::drivers::acp_driver::{create_acp_driver, create_custom_acp_driver_with_lookup};
use mgs_hub::drivers::acp_profiles::{
    AcpConfigSelection, agy_acp_profile, is_protocol_only_harness, resolve_agy_acp_selection,
};
use mgs_hub::drivers::codex_driver::codex_app_server_driver;
use mgs_hub::drivers::jsonrpc_process::{
    JsonRpcProbeOptions, LineFramer, probe_jsonrpc_initialize,
};
use mgs_hub::drivers::registry::{RunDriverRegistry, default_run_drivers};
use mgs_hub::drivers::types::{
    ContextUsageUpdate, CustomAcpAgentConfig, DeltaChannel, DiscoveredModel, DiscoveredModelSource,
    DiscoveredModelTier, DriverAttachOptions, DriverAuthoritativeTotals, DriverHarnessInfo,
    DriverResolveContext, GeneratedMediaOrigin, HarnessSlashCommand, RunDriverId,
    RunPermissionPolicy, SteerInput, clamp_effort_to_model, compute_mcp_servers_signature,
    estimate_tokens, format_custom_acp_model_id, is_session_expired_rpc_error,
    parse_custom_acp_model_id,
};
use mgs_hub::handoff::{
    BoxHandoffFuture, CreateHandedOffTaskDeps, CreateHandedOffTaskInput, HandoffDispatchTurnInput,
    HandoffExecutorBridge, create_handed_off_task, preview_task_handoff,
};
use mgs_hub::promote::{
    BoxPromoteFuture, OrchestratePromoteGeneralTaskDeps, OrchestratePromoteGeneralTaskInput,
    PromoteDispatchTurnInput, PromoteExecutorBridge, PromoteLocalProjectTarget,
    orchestrate_promote_general_task, parse_scoped_project_id,
};
use mgs_hub::prompt::{
    ParseReviewReportInput, TurnPromptInput, build_turn_prompt_with_metrics,
    parse_delivery_suggestion_from_reply, parse_review_report_from_reply,
};
use mgs_hub::stream_adapters::{
    classify_tool_name, extract_touched_files, format_tool_input_bounded,
    format_tool_output_bounded, format_trace_text_bounded, strip_cli_noise, summarize_tool_input,
    to_safe_count,
};
use mgs_hub::trace_collector::{
    AuthoritativeTotalsInput, ContextUsageInput, FinalizeRunInput, ModelPriceSource,
    ModelPriceSpec, RunTraceCollector, TraceCollectorOptions, compute_run_cost,
};
use mgs_protocol::{
    AgentAction, AgentRunRecord, AttachmentSource, CompactionMode, ElicitationAction,
    ElicitationResponsePayload, ElicitationValue, HarnessId, MangosteenResult, McpScope,
    McpTransportType, ModelTarget, OutputLanguage, PrivacyMode, ProviderSessionCursor,
    ReasoningEffort, ResolvedMcpServer, ReviewVerdict, RunBillingMode, RunCostSource,
    RunFailureCategory, RunHandoffMode, RunStatus, RunTerminalStatus, RunTokenUsage,
    RunToolCategory, RunTraceEvent, RunTraceEventPayload, SteerMode, TaskBranchMode, TaskDiffStats,
    TaskFileMention, TaskHandoffOriginMode, TaskInteractionMode, WorkspaceKind,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::process::Command as TokioCommand;

// ============================================================================
// Shared Test Helpers
// ============================================================================

fn init_temp_git_repo() -> TempDir {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    let run = |args: &[&str]| {
        let st = StdCommand::new("git")
            .args(args)
            .current_dir(root)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("git");
        assert!(st.success(), "git {args:?} failed");
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.name", "Tester"]);
    run(&["config", "user.email", "tester@example.com"]);
    fs::write(root.join("README.md"), "# Demo Repo\n").unwrap();
    fs::write(root.join("keep.txt"), "original keep\n").unwrap();
    fs::write(root.join("remove-me.txt"), "will be deleted\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "initial commit"]);
    dir
}

fn make_msg_input(
    role: mgs_protocol::TaskMessageRole,
    text: &str,
    run_id: Option<&str>,
    attachments: Option<Vec<mgs_protocol::AttachmentMeta>>,
) -> AppendTaskMessageInput {
    AppendTaskMessageInput {
        id: None,
        at: None,
        role,
        text: text.to_string(),
        mode: None,
        run_id: run_id.map(ToString::to_string),
        harness: None,
        model: None,
        effective_model: None,
        model_fallback: None,
        attachments,
        mentions: None,
        paste_blocks: None,
        paste_block_hints: None,
        slash_command: None,
        skill_name: None,
        steps_summary: None,
        blocks: None,
        checkpoint: None,
        review_report: None,
        review_observation: None,
        consultation: None,
        checks_snapshot: None,
        questions: None,
        auto_title: None,
        preserve_updated_at: false,
    }
}

fn spawn_python_script(
    script_path: &Path,
    cwd: &Path,
    env: &[(&str, &str)],
) -> tokio::process::Child {
    let mut cmd = TokioCommand::new("python3");
    cmd.arg("-u")
        .arg(script_path)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in env {
        cmd.env(k, v);
    }
    configure_tokio_process_group(&mut cmd);
    cmd.spawn().expect("spawn python3 mock process")
}

struct NoopHandoffExecutor;

impl HandoffExecutorBridge for NoopHandoffExecutor {
    fn dispatch_task_turn<'a>(
        &'a self,
        _root: &'a Path,
        _task_id: &'a str,
        input: HandoffDispatchTurnInput,
    ) -> BoxHandoffFuture<'a, MangosteenResult<Value>> {
        Box::pin(async move { Ok(json!({ "dispatched": true, "text": input.text })) })
    }

    fn get_runtime_signals_for_root(&self, _root: &Path) -> HashMap<String, RuntimeTaskSignals> {
        HashMap::new()
    }
}

struct NoopPromoteExecutor {
    dispatched_texts: Mutex<Vec<String>>,
}

impl NoopPromoteExecutor {
    fn new() -> Self {
        Self {
            dispatched_texts: Mutex::new(Vec::new()),
        }
    }
}

impl PromoteExecutorBridge for NoopPromoteExecutor {
    fn dispatch_task_turn<'a>(
        &'a self,
        _root: &'a Path,
        _task_id: &'a str,
        input: PromoteDispatchTurnInput,
    ) -> BoxPromoteFuture<'a, MangosteenResult<Value>> {
        self.dispatched_texts
            .lock()
            .unwrap()
            .push(input.text.clone());
        Box::pin(async move { Ok(json!({ "ok": true, "text": input.text })) })
    }

    fn get_runtime_signals_for_root(&self, _root: &Path) -> HashMap<String, RuntimeTaskSignals> {
        HashMap::new()
    }
}

// ============================================================================
// 1. stream_adapters Parity
// ============================================================================

#[test]
fn stream_adapters_classification_touched_files_and_bounding() {
    assert_eq!(
        classify_tool_name("run_command", None),
        RunToolCategory::Bash
    );
    assert_eq!(
        classify_tool_name("command_execution", None),
        RunToolCategory::Bash
    );
    assert_eq!(classify_tool_name("read_file", None), RunToolCategory::Read);
    assert_eq!(
        classify_tool_name("grep_search", None),
        RunToolCategory::Search
    );
    assert_eq!(
        classify_tool_name("edit_file", None),
        RunToolCategory::Write
    );
    assert_eq!(
        classify_tool_name("apply_patch", None),
        RunToolCategory::Write
    );
    assert_eq!(classify_tool_name("web_search", None), RunToolCategory::Web);
    assert_eq!(
        classify_tool_name("mcp__github__list_prs", None),
        RunToolCategory::Mcp
    );
    let media_input = json!({ "TypeName": "image-generator" });
    assert_eq!(
        classify_tool_name("invoke_subagent", Some(&media_input)),
        RunToolCategory::Media
    );

    for subagent_tool in [
        "collab_agent",
        "wait_agent",
        "send_input",
        "close_agent",
        "spawn_agent",
        "invoke_subagent",
        "agent_task",
        "subagent",
    ] {
        assert_eq!(
            classify_tool_name(subagent_tool, None),
            RunToolCategory::Subagent,
            "tool={subagent_tool}"
        );
    }

    let edit_inp = json!({ "path": "src/app.ts" });
    let touched_write = extract_touched_files("edit_file", Some(&edit_inp));
    assert_eq!(touched_write.all, vec!["src/app.ts"]);
    assert_eq!(touched_write.written, vec!["src/app.ts"]);
    assert!(touched_write.read.is_empty());

    let read_inp = json!({ "files": ["a.ts", "b.ts", "a.ts"] });
    let touched_read = extract_touched_files("read_file", Some(&read_inp));
    assert_eq!(touched_read.all, vec!["a.ts", "b.ts"]);
    assert_eq!(touched_read.read, vec!["a.ts", "b.ts"]);
    assert!(touched_read.written.is_empty());

    assert_eq!(
        summarize_tool_input(Some(&json!({ "command": "bun test tests/core/" }))),
        "bun test tests/core/"
    );
    assert_eq!(
        summarize_tool_input(Some(&json!({ "prompt": "Inspect auth middleware" }))),
        "Inspect auth middleware"
    );
    assert_eq!(
        summarize_tool_input(Some(&json!({ "objective": "Trace lock lifecycle" }))),
        "Trace lock lifecycle"
    );

    let bounded_in = format_tool_input_bounded(Some(&json!({ "a": 1 })));
    assert!(
        bounded_in
            .text
            .as_deref()
            .unwrap_or("")
            .contains("\"a\": 1")
    );
    assert_eq!(bounded_in.truncated, None);

    let bounded_out = format_tool_output_bounded(Some(&json!([
        { "text": "line 1" },
        "line 2"
    ])));
    assert_eq!(bounded_out.output.as_deref(), Some("line 1\nline 2"));
    assert_eq!(bounded_out.output_bytes, Some(13));

    let bounded_trace = format_trace_text_bounded("short prose");
    assert_eq!(bounded_trace.text, "short prose");
    assert!(!bounded_trace.truncated);

    assert_eq!(
        strip_cli_noise(
            "Model \"foo\" is not available right now; using \"bar\" instead.\nreal line"
        ),
        "real line"
    );
    assert_eq!(to_safe_count(Some(&json!(42.9))), 42);
    assert_eq!(to_safe_count(Some(&json!(-5))), 0);
}

// ============================================================================
// 2. trace_collector Parity
// ============================================================================

#[test]
fn trace_collector_persists_jsonl_tracks_compaction_files_commands_and_cost() {
    let dir = TempDir::new().unwrap();
    let trace_path = dir.path().join("run-1.events.jsonl");

    let live_events = Arc::new(Mutex::new(Vec::<RunTraceEvent>::new()));
    let live_cb_ref = Arc::clone(&live_events);
    let tool_events = Arc::new(Mutex::new(0usize));
    let tool_cb_ref = Arc::clone(&tool_events);

    let mut collector = RunTraceCollector::new(TraceCollectorOptions {
        run_id: "run-1".to_string(),
        action: Some(AgentAction::Turn),
        workspace_kind: Some(WorkspaceKind::Project),
        trace_file_path: trace_path.clone(),
        started_at: 10_000,
        billing_mode: RunBillingMode::Api,
        quota_pool: "openai".to_string(),
        model_spec: ModelPriceSpec {
            input: 2.0,
            output: 10.0,
            cache_read: 0.2,
            cache_write: 2.5,
            context_window: Some(200_000),
            source: ModelPriceSource::Builtin,
        },
        on_event: Some(Arc::new(move |ev| {
            live_cb_ref.lock().unwrap().push(ev.clone());
        })),
        on_tool_lifecycle: Some(Arc::new(move |_| {
            *tool_cb_ref.lock().unwrap() += 1;
        })),
    });

    collector.append_at(RunTraceEventPayload::TurnStart { turn_index: 1 }, 10_100);
    collector.observe_thinking_delta(Some(10_150));
    collector.observe_text_delta(Some(10_450));
    collector.append_at(
        RunTraceEventPayload::Thinking {
            turn_index: 1,
            text: "analyzing...".to_string(),
            duration_ms: None,
            truncated: None,
        },
        10_500,
    );
    collector.append_at(
        RunTraceEventPayload::ToolStart {
            turn_index: 1,
            call_id: "c1".to_string(),
            parent_call_id: None,
            tool_name: "read_file".to_string(),
            category: RunToolCategory::Read,
            summary: "src/app.rs".to_string(),
            input_text: None,
            input_truncated: None,
            files_touched: Some(vec!["./src/app.rs".to_string(), ".git/HEAD".to_string()]),
            mgs_command: None,
        },
        10_600,
    );
    collector.append_at(
        RunTraceEventPayload::ToolEnd {
            turn_index: 1,
            call_id: "c1".to_string(),
            parent_call_id: None,
            tool_name: "read_file".to_string(),
            category: RunToolCategory::Read,
            summary: "src/app.rs".to_string(),
            output: Some("fn main() {}".to_string()),
            output_bytes: Some(12),
            output_truncated: None,
            is_error: None,
            exit_code: None,
            duration_ms: Some(40),
            files_touched: None,
            mgs_command: None,
        },
        10_700,
    );
    // Writing src/app.rs promotes it from read -> modified
    collector.append_at(
        RunTraceEventPayload::ToolStart {
            turn_index: 1,
            call_id: "c2".to_string(),
            parent_call_id: None,
            tool_name: "edit_file".to_string(),
            category: RunToolCategory::Write,
            summary: "src/app.rs".to_string(),
            input_text: None,
            input_truncated: None,
            files_touched: Some(vec!["src/app.rs".to_string()]),
            mgs_command: None,
        },
        10_750,
    );
    collector.append_at(
        RunTraceEventPayload::ToolEnd {
            turn_index: 1,
            call_id: "c2".to_string(),
            parent_call_id: None,
            tool_name: "edit_file".to_string(),
            category: RunToolCategory::Write,
            summary: "src/app.rs".to_string(),
            output: Some("ok".to_string()),
            output_bytes: Some(2),
            output_truncated: None,
            is_error: None,
            exit_code: None,
            duration_ms: Some(20),
            files_touched: None,
            mgs_command: None,
        },
        10_800,
    );
    // Failed bash command recorded in recent_commands with error tail
    collector.append_at(
        RunTraceEventPayload::ToolEnd {
            turn_index: 1,
            call_id: "c3".to_string(),
            parent_call_id: None,
            tool_name: "run_command".to_string(),
            category: RunToolCategory::Bash,
            summary: "cargo test".to_string(),
            output: Some("line1\nerror[E0425]: cannot find value\nfailed".to_string()),
            output_bytes: Some(45),
            output_truncated: None,
            is_error: Some(true),
            exit_code: Some(101),
            duration_ms: Some(80),
            files_touched: None,
            mgs_command: None,
        },
        10_900,
    );
    // Turn 1 end with 20_000 context tokens
    collector.append_at(
        RunTraceEventPayload::TurnEnd {
            turn_index: 1,
            duration_ms: Some(900),
            context_tokens: Some(20_000),
            usage: Some(RunTokenUsage {
                input_tokens: 20_000,
                uncached_input_tokens: 15_000,
                cache_read_tokens: 5_000,
                cache_write_tokens: 0,
                output_tokens: 1_000,
                reasoning_tokens: 500,
                total_tokens: 21_500,
            }),
            cost_usd: None,
        },
        11_000,
    );
    // Turn 2 end drops from 20_000 -> 5_000 (< 70%) -> inferred compaction emitted!
    collector.append_at(RunTraceEventPayload::TurnStart { turn_index: 2 }, 11_100);
    collector.append_at(
        RunTraceEventPayload::TurnEnd {
            turn_index: 2,
            duration_ms: Some(500),
            context_tokens: Some(5_000),
            usage: None,
            cost_usd: None,
        },
        11_600,
    );
    collector.observe_context_usage(ContextUsageInput {
        context_tokens: Some(24_000),
        context_window: Some(400_000),
        usage: None,
    });

    let finalized = collector.finalize_run(FinalizeRunInput {
        status: RunTerminalStatus::Succeeded,
        exit_code: Some(0),
        duration_ms: 2_000,
        code_changed: Some(true),
        error_summary: None,
    });

    assert_eq!(*tool_events.lock().unwrap(), 5);
    assert_eq!(finalized.turns_count, Some(2));
    assert_eq!(finalized.tool_calls_count, Some(3));
    assert_eq!(finalized.tool_error_count, Some(1));
    assert_eq!(finalized.compaction_count, Some(1));
    assert_eq!(finalized.peak_context_tokens, Some(24_000));
    assert_eq!(finalized.context_window, Some(400_000));
    assert_eq!(finalized.ttft_ms, Some(500));
    assert_eq!(finalized.touched_files.modified, vec!["src/app.rs"]);
    assert!(finalized.touched_files.read.is_empty());
    assert_eq!(finalized.recent_commands.len(), 1);
    assert!(finalized.recent_commands[0].failed);
    assert_eq!(finalized.recent_commands[0].exit_code, Some(101));
    assert!(
        finalized.recent_commands[0]
            .error_tail
            .as_deref()
            .unwrap_or("")
            .contains("E0425")
    );
    assert_eq!(finalized.cost.cost_source, RunCostSource::Estimated);
    // (15000*2 + 5000*0.2 + 1500*10) / 1_000_000 = (30000 + 1000 + 15000)/1e6 = 0.046
    assert!((finalized.cost.api_cost_usd - 0.046).abs() < 1e-6);

    // Verify inferred compaction event & JSONL file persistence
    let page = collector.get_events(0, 100);
    assert!(!page.has_more);
    assert!(page.events.iter().any(|ev| matches!(
        ev.payload,
        RunTraceEventPayload::ContextCompaction {
            mode: CompactionMode::Inferred,
            reclaimed_tokens: Some(15_000),
            ..
        }
    )));
    let raw_jsonl = fs::read_to_string(&trace_path).unwrap();
    assert_eq!(raw_jsonl.lines().count(), page.events.len());

    // Authoritative totals + free billing mode
    let free_cost = compute_run_cost(
        finalized.usage.as_ref(),
        &ModelPriceSpec::default(),
        RunBillingMode::Free,
        "free-pool",
        Some(1.23),
    );
    assert_eq!(free_cost.cost_source, RunCostSource::Free);
    assert_eq!(free_cost.api_cost_usd, 0.0);

    collector.set_authoritative_totals(AuthoritativeTotalsInput {
        usage: None,
        cost_usd: Some(0.123456),
        turns_count: Some(5),
    });
    let snap = collector.snapshot_metrics(Some(12_500));
    assert_eq!(snap.turns_count, Some(5));
    assert_eq!(snap.cost.cost_source, RunCostSource::Reported);
    assert!((snap.cost.api_cost_usd - 0.123456).abs() < 1e-6);
}

// ============================================================================
// 3. jsonrpc_process Parity (LineFramer + probe_jsonrpc_initialize)
// ============================================================================

#[tokio::test]
async fn line_framer_handles_split_utf8_crlf_oversized_and_probe_initialize() {
    let lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let lines_ref = Arc::clone(&lines);
    let activity = Arc::new(Mutex::new(0usize));
    let act_ref = Arc::clone(&activity);

    let mut framer = LineFramer::new(
        move |line| lines_ref.lock().unwrap().push(line.to_string()),
        Some(Arc::new(move || *act_ref.lock().unwrap() += 1)),
        Some(32),
    );

    // Split multi-byte UTF-8 "你好" across chunks with CRLF
    let bytes = "你好\r\n".as_bytes();
    framer.push(&bytes[..2]);
    framer.push(&bytes[2..]);
    // Oversized line (> 32 bytes) must be dropped without breaking sync for next line
    framer.push(b"0123456789012345678901234567890123456789\nok-after-oversize\ntrailing");
    framer.flush();

    assert_eq!(
        lines.lock().unwrap().as_slice(),
        &["你好", "ok-after-oversize", "trailing"]
    );
    assert!(*activity.lock().unwrap() >= 3);

    // Probe initialize against mock Python JSON-RPC server (ok, error, timeout)
    let dir = TempDir::new().unwrap();
    let probe_script = dir.path().join("mock_probe.py");
    fs::write(
        &probe_script,
        r#"
import json, os, sys, time
mode = os.environ.get("PROBE_MODE", "ok")
line = sys.stdin.readline()
if not line:
    sys.exit(0)
req = json.loads(line)
if mode == "ok":
    print("non-json banner line", flush=True)
    print(json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": {"protocolVersion": 1, "agentInfo": {"name": "mock-acp"}}}), flush=True)
    time.sleep(2)
elif mode == "error":
    print(json.dumps({"jsonrpc": "2.0", "id": req["id"], "error": {"code": -32600, "message": "bad init"}}), flush=True)
elif mode == "crash":
    sys.stderr.write("fatal boot failure\n")
    sys.stderr.flush()
    sys.exit(2)
elif mode == "hang":
    time.sleep(10)
"#,
    )
    .unwrap();

    let mut base_env = BTreeMap::new();
    if let Ok(path_env) = std::env::var("PATH") {
        base_env.insert("PATH".to_string(), path_env);
    }

    let mut ok_env = base_env.clone();
    ok_env.insert("PROBE_MODE".to_string(), "ok".to_string());
    let ok_res = probe_jsonrpc_initialize(JsonRpcProbeOptions {
        command: "python3".to_string(),
        args: vec![
            "-u".to_string(),
            probe_script.to_string_lossy().into_owned(),
        ],
        cwd: dir.path().to_string_lossy().into_owned(),
        env: ok_env,
        params: serde_json::Map::new(),
        timeout_ms: Some(3_000),
    })
    .await;
    assert!(ok_res.ok, "unexpected err: {:?}", ok_res.error);
    assert_eq!(
        ok_res
            .result
            .as_ref()
            .and_then(|r| r.get("agentInfo"))
            .and_then(|a| a.get("name"))
            .and_then(Value::as_str),
        Some("mock-acp")
    );

    let mut err_env = base_env.clone();
    err_env.insert("PROBE_MODE".to_string(), "error".to_string());
    let err_res = probe_jsonrpc_initialize(JsonRpcProbeOptions {
        command: "python3".to_string(),
        args: vec![
            "-u".to_string(),
            probe_script.to_string_lossy().into_owned(),
        ],
        cwd: dir.path().to_string_lossy().into_owned(),
        env: err_env,
        params: serde_json::Map::new(),
        timeout_ms: Some(3_000),
    })
    .await;
    assert!(!err_res.ok);
    assert!(err_res.error.as_deref().unwrap_or("").contains("bad init"));

    let mut crash_env = base_env.clone();
    crash_env.insert("PROBE_MODE".to_string(), "crash".to_string());
    let crash_res = probe_jsonrpc_initialize(JsonRpcProbeOptions {
        command: "python3".to_string(),
        args: vec![
            "-u".to_string(),
            probe_script.to_string_lossy().into_owned(),
        ],
        cwd: dir.path().to_string_lossy().into_owned(),
        env: crash_env,
        params: serde_json::Map::new(),
        timeout_ms: Some(3_000),
    })
    .await;
    assert!(!crash_res.ok);
    assert!(
        crash_res
            .error
            .as_deref()
            .unwrap_or("")
            .contains("fatal boot failure")
    );

    let mut hang_env = base_env;
    hang_env.insert("PROBE_MODE".to_string(), "hang".to_string());
    let hang_res = probe_jsonrpc_initialize(JsonRpcProbeOptions {
        command: "python3".to_string(),
        args: vec![
            "-u".to_string(),
            probe_script.to_string_lossy().into_owned(),
        ],
        cwd: dir.path().to_string_lossy().into_owned(),
        env: hang_env,
        params: serde_json::Map::new(),
        timeout_ms: Some(250),
    })
    .await;
    assert!(!hang_res.ok);
    assert!(hang_res.error.as_deref().unwrap_or("").contains("超时"));
}

// ============================================================================
// 4. acp_profiles, drivers::types & registry Parity
// ============================================================================

#[test]
fn profiles_helpers_and_driver_registry_resolution() {
    assert!(is_protocol_only_harness(HarnessId::Agy));
    assert!(is_protocol_only_harness(HarnessId::Acp));
    assert!(!is_protocol_only_harness(HarnessId::Codex));

    let neon_model = DiscoveredModel {
        id: "gemini-4-neon".to_string(),
        label: Some("Gemini 4 Neon".to_string()),
        provider: None,
        tier: DiscoveredModelTier::Sota,
        source: DiscoveredModelSource::Detected,
        supported_efforts: Some(vec![
            ReasoningEffort::Low,
            ReasoningEffort::Medium,
            ReasoningEffort::High,
        ]),
        default_effort: Some(ReasoningEffort::High),
        intelligence: None,
        cost: None,
        context_window: Some(1_000_000),
        is_free: None,
        is_legacy: None,
        priority: None,
        effort_locked: None,
        effort_variants: None,
    };

    assert_eq!(
        clamp_effort_to_model(Some(ReasoningEffort::Max), Some(&neon_model)),
        Some(ReasoningEffort::High)
    );
    assert_eq!(
        resolve_agy_acp_selection(
            "gemini-4-neon",
            Some(ReasoningEffort::Max),
            Some(&neon_model)
        ),
        AcpConfigSelection {
            model: Some("gemini-4-neon".to_string()),
            reasoning_effort: Some("high".to_string()),
        }
    );
    assert_eq!(
        resolve_agy_acp_selection("gemini-4-hydrogen-low", None, None),
        AcpConfigSelection {
            model: Some("gemini-4-hydrogen".to_string()),
            reasoning_effort: Some("low".to_string()),
        }
    );

    assert!(is_session_expired_rpc_error("Session not found", None));
    assert!(is_session_expired_rpc_error("unknown error", Some(-32002)));
    assert!(!is_session_expired_rpc_error(
        "rate_limit exceeded: session not found",
        Some(-32002)
    ));
    assert!(!is_session_expired_rpc_error("request timed out", None));

    assert!(estimate_tokens("hello world") >= 3);
    assert!(estimate_tokens("你好世界，测试估算") >= 6);

    let mcp_sig = compute_mcp_servers_signature(&[ResolvedMcpServer {
        id: "gh".to_string(),
        name: "GitHub".to_string(),
        transport: McpTransportType::Stdio,
        scope: McpScope::Project,
        command: Some("npx".to_string()),
        args: Some(vec!["@mcp/github".to_string()]),
        cwd: None,
        env: None,
        url: None,
        headers: None,
    }]);
    assert_eq!(mcp_sig.len(), 24);
    assert_eq!(compute_mcp_servers_signature(&[]), "");

    assert_eq!(
        format_custom_acp_model_id("demo-acp", Some("pro")),
        "demo-acp/pro"
    );
    let parsed_custom = parse_custom_acp_model_id("demo-acp/pro").unwrap();
    assert_eq!(parsed_custom.agent_id, "demo-acp");
    assert_eq!(parsed_custom.model.as_deref(), Some("pro"));

    // Registry resolution across Codex, AGY (with existing --add-dir), and Custom ACP
    let extra_dir = TempDir::new().unwrap();
    let registry = RunDriverRegistry::new(default_run_drivers());

    let codex_plan = registry
        .resolve(&DriverResolveContext {
            target: ModelTarget {
                harness: HarnessId::Codex,
                model: "gpt-5.4".to_string(),
                reasoning_effort: Some(ReasoningEffort::High),
            },
            action: AgentAction::Turn,
            target_harness_info: Some(DriverHarnessInfo {
                id: HarnessId::Codex,
                label: "Codex".to_string(),
                subscription: "Plus".to_string(),
                installed: true,
                executable: Some("/usr/local/bin/codex".to_string()),
                models: vec![],
                default_model: Some("gpt-5.4".to_string()),
                detected_at: 0,
                note: None,
                billing_mode: Some(RunBillingMode::Subscription),
                slash_commands: None,
            }),
            resumed_session_id: Some("thread-1".to_string()),
            extra_dirs: vec![],
            custom_acp_lookup: None,
        })
        .unwrap();
    assert_eq!(codex_plan.driver.id(), RunDriverId::CodexAppServer);
    assert_eq!(codex_plan.capabilities.steer_mode, SteerMode::NativeMidTurn);
    assert_eq!(codex_plan.spawn.command, "/usr/local/bin/codex");
    assert_eq!(codex_plan.spawn.args, vec!["app-server", "--stdio"]);

    let agy_plan = registry
        .resolve(&DriverResolveContext {
            target: ModelTarget {
                harness: HarnessId::Agy,
                model: "gemini-4-neon".to_string(),
                reasoning_effort: Some(ReasoningEffort::High),
            },
            action: AgentAction::Plan,
            target_harness_info: None,
            resumed_session_id: None,
            extra_dirs: vec![extra_dir.path().to_string_lossy().into_owned()],
            custom_acp_lookup: None,
        })
        .unwrap();
    assert_eq!(agy_plan.driver.id(), RunDriverId::Acp);
    assert!(agy_plan.spawn.args.contains(&"--add-dir".to_string()));

    let mut env_map = BTreeMap::new();
    env_map.insert("CUSTOM_KEY".to_string(), "secret-42".to_string());
    let custom_agent = CustomAcpAgentConfig {
        id: "demo-acp".to_string(),
        name: "Demo ACP".to_string(),
        command: "/opt/demo-acp".to_string(),
        args: vec!["--acp".to_string()].into(),
        env: Some(env_map),
        models: Some(vec!["custom-pro".to_string()]),
        default_model: Some("custom-pro".to_string()),
        supported_efforts: None,
        default_effort: None,
        model_efforts: None,
        warm_pool: Some(true),
        enabled: Some(true),
    };
    let lookup_agent = custom_agent.clone();
    let custom_plan = registry
        .resolve(&DriverResolveContext {
            target: ModelTarget {
                harness: HarnessId::Acp,
                model: "demo-acp/custom-pro".to_string(),
                reasoning_effort: None,
            },
            action: AgentAction::Turn,
            target_harness_info: None,
            resumed_session_id: None,
            extra_dirs: vec![],
            custom_acp_lookup: Some(Arc::new(move |id| {
                (id == "demo-acp").then(|| lookup_agent.clone())
            })),
        })
        .unwrap();
    assert_eq!(custom_plan.driver.id(), RunDriverId::Acp);
    assert_eq!(custom_plan.spawn.command, "/opt/demo-acp");
    assert_eq!(
        custom_plan
            .spawn
            .env
            .as_ref()
            .and_then(|e| e.get("CUSTOM_KEY"))
            .map(String::as_str),
        Some("secret-42")
    );
}

// ============================================================================
// 5. Codex App-Server + Driver End-to-End Parity
// ============================================================================

#[tokio::test]
async fn codex_error_diagnostics_and_driver_end_to_end_protocol() {
    // A) format_codex_turn_error enrichment parity
    let with_stderr = format_codex_turn_error(
        "workspace routing discovery failed",
        FormatCodexTurnErrorOptions {
            additional_details: None,
            saw_backend_connection_error: true,
        },
    );
    assert!(with_stderr.contains("workspace routing discovery failed"));
    assert!(with_stderr.contains("chatgpt.com"));
    assert!(with_stderr.contains("代理出口节点"));

    let non_net =
        format_codex_turn_error("Model not found", FormatCodexTurnErrorOptions::default());
    assert_eq!(non_net, "Model not found");

    // B) Live mock Codex server: stderr connection correlation + failure diagnostics
    let dir = TempDir::new().unwrap();
    let fail_script = dir.path().join("mock_codex_fail.py");
    fs::write(
        &fail_script,
        r#"
import json, sys, time
def send(obj):
    print(json.dumps(obj), flush=True)
for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    m = msg.get("method")
    if m == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"userAgent": "mock-codex"}})
    elif m == "thread/start":
        sys.stderr.write("ERROR codex_models_manager: Connection failed: error sending request\n")
        sys.stderr.flush()
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"thread": {"id": "thread-net-fail-1"}}})
    elif m == "turn/start":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"turn": {"id": "turn-net-fail-1"}}})
        time.sleep(0.03)
        send({"jsonrpc": "2.0", "method": "error", "params": {"willRetry": False, "error": {"message": "workspace routing discovery failed"}}})
        send({"jsonrpc": "2.0", "method": "turn/completed", "params": {"turn": {"id": "turn-net-fail-1", "status": "failed", "error": {"message": "workspace routing discovery failed"}}}})
"#,
    )
    .unwrap();

    let trace_errors = Arc::new(Mutex::new(Vec::<String>::new()));
    let trace_errors_cb = Arc::clone(&trace_errors);
    let display_lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let display_cb = Arc::clone(&display_lines);

    let child = spawn_python_script(&fail_script, dir.path(), &[]);
    let handle = drive_codex_app_server_process(
        child,
        CodexAppServerOptions {
            cwd: dir.path().to_string_lossy().into_owned(),
            prompt: "review this diff".to_string(),
            developer_instructions: None,
            prompt_without_role_prefix: None,
            fallback_fresh_prompt: None,
            input_images: vec![],
            fallback_input_images: None,
            mcp_servers: vec![],
            mcp_signature: None,
            model: Some("gpt-6.2-sol".to_string()),
            reasoning_effort: None,
            resumed_session_id: None,
            permission_policy: RunPermissionPolicy::ActiveReview,
            external_sandbox_active: false,
            on_activity: None,
            on_phase: None,
            on_protocol_setup_ms: None,
            on_session_id: None,
            on_session_title: None,
            on_delta: None,
            on_trace_event: Some(Arc::new(move |ev| {
                if let RunTraceEventPayload::RunError { message, .. } = ev {
                    trace_errors_cb.lock().unwrap().push(message);
                }
            })),
            on_context_usage: None,
            on_usage: None,
            on_reply_text: None,
            on_generated_media: None,
            on_display_text: Some(Arc::new(move |text| {
                display_cb.lock().unwrap().push(text.to_string());
            })),
            on_warning: None,
            on_approval_request: Arc::new(|_| false),
            on_elicitation_request: None,
            on_cancel_elicitation: None,
            on_structured_questions: None,
        },
    );
    let res = handle.done.await;
    assert_eq!(res.exit_code, 1);
    let err_msg = res.error_message.as_deref().unwrap_or("");
    assert!(err_msg.contains("workspace routing discovery failed"));
    assert!(err_msg.contains("chatgpt.com"));
    assert!(err_msg.contains("代理出口节点"));
    assert_eq!(
        trace_errors.lock().unwrap().as_slice(),
        &[err_msg.to_string()]
    );
    assert!(
        display_lines
            .lock()
            .unwrap()
            .iter()
            .any(|l| l.contains("代理出口节点"))
    );

    // C) Full happy path through codex_app_server_driver().attach(...):
    // expired resume fallback, thread title adoption, approval, requestUserInput, collab subagent,
    // imageGeneration media capture, token usage, and native mid-turn steer!
    let full_script = dir.path().join("mock_codex_full.py");
    fs::write(
        &full_script,
        r#"
import json, sys, time
def send(obj):
    print(json.dumps(obj), flush=True)

next_id = 500
pending_req = {}
turn_active = False

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    if "id" in msg and "method" not in msg:
        cb = pending_req.pop(msg["id"], None)
        if cb == "user_input":
            ans = msg.get("result", {}).get("answers", {})
            chosen = ans.get("placement", {}).get("answers", ["?"])[0]
            send({"jsonrpc": "2.0", "method": "item/started", "params": {"item": {"type": "collabAgentToolCall", "id": "sub-1", "tool": "spawn_agent", "prompt": "Audit auth"}}})
            send({"jsonrpc": "2.0", "method": "item/completed", "params": {"item": {"type": "collabAgentToolCall", "id": "sub-1", "tool": "spawn_agent", "status": "completed"}}})
            send({"jsonrpc": "2.0", "method": "item/completed", "params": {"item": {"type": "imageGeneration", "id": "img-1", "result": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=", "revisedPrompt": "diagram"}}})
            send({"jsonrpc": "2.0", "method": "thread/tokenUsage/updated", "params": {"threadId": "thread-fresh-9", "tokenUsage": {"total": {"inputTokens": 1200, "cachedInputTokens": 200, "outputTokens": 300, "reasoningOutputTokens": 50}, "last": {"inputTokens": 1200, "cachedInputTokens": 200, "outputTokens": 300, "reasoningOutputTokens": 50}, "modelContextWindow": 400000}}})
            send({"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {"itemId": "m-1", "delta": f"ANSWER={chosen} "}})
            send({"jsonrpc": "2.0", "method": "item/completed", "params": {"item": {"type": "agentMessage", "id": "m-1", "text": f"ANSWER={chosen} DONE"}}})
            send({"jsonrpc": "2.0", "method": "turn/completed", "params": {"turn": {"id": "turn-1", "status": "completed"}}})
        continue

    m = msg.get("method")
    p = msg.get("params") or {}
    if m == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"userAgent": "mock-codex/0.178.0"}})
    elif m == "thread/resume":
        send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32002, "message": "thread not found"}})
    elif m == "thread/start":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"thread": {"id": "thread-fresh-9"}}})
        send({"jsonrpc": "2.0", "method": "thread/name/updated", "params": {"threadId": "thread-fresh-9", "threadName": "Codex 自动会话标题"}})
    elif m == "turn/start":
        prompt_text = (p.get("input") or [{}])[0].get("text", "")
        assert "FRESH_FALLBACK_PROMPT" in prompt_text, f"expected fallback prompt, got {prompt_text}"
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"turn": {"id": "turn-1"}}})
        send({"jsonrpc": "2.0", "method": "turn/started", "params": {"threadId": "thread-fresh-9", "turn": {"id": "turn-1"}}})
        # Ask for user input (elicitation)
        req_id = next_id
        next_id += 1
        pending_req[req_id] = "user_input"
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "item/tool/requestUserInput",
            "params": {
                "threadId": "thread-fresh-9",
                "turnId": "turn-1",
                "itemId": "ui-1",
                "questions": [{
                    "id": "placement",
                    "header": "归档入口",
                    "question": "放哪里？",
                    "isOther": True,
                    "isSecret": False,
                    "options": [{"label": "(Recommended) 顶部按钮旁", "description": "简洁"}],
                }],
            },
        })
    elif m == "turn/steer":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"turnId": "turn-1"}})
"#,
    )
    .unwrap();

    let driver = codex_app_server_driver();
    let child = spawn_python_script(&full_script, dir.path(), &[]);

    let titles = Arc::new(Mutex::new(Vec::<String>::new()));
    let titles_cb = Arc::clone(&titles);
    let replies = Arc::new(Mutex::new(Vec::<String>::new()));
    let replies_cb = Arc::clone(&replies);
    let media = Arc::new(Mutex::new(Vec::<GeneratedMediaOrigin>::new()));
    let media_cb = Arc::clone(&media);
    let totals = Arc::new(Mutex::new(Vec::<DriverAuthoritativeTotals>::new()));
    let totals_cb = Arc::clone(&totals);
    let trace_tools = Arc::new(Mutex::new(Vec::<RunToolCategory>::new()));
    let trace_tools_cb = Arc::clone(&trace_tools);

    let session = driver.attach(
        child,
        DriverAttachOptions {
            harness: HarnessId::Codex,
            cwd: dir.path().to_string_lossy().into_owned(),
            prompt: "stale resume prompt".to_string(),
            developer_instructions: None,
            prompt_without_role_prefix: None,
            stdin_prompt: None,
            fallback_fresh_prompt: Some(Arc::new(|| "FRESH_FALLBACK_PROMPT".to_string())),
            native_slash_prompt: None,
            fallback_native_slash_prompt: None,
            input_attachments: vec![],
            fallback_input_attachments: vec![],
            extra_dirs: vec![],
            mcp_servers: vec![],
            mcp_signature: None,
            model: "gpt-5.4".to_string(),
            reasoning_effort: Some(ReasoningEffort::High),
            resumed_session_id: Some("thread-expired-1".to_string()),
            permission_policy: RunPermissionPolicy::Write,
            os_sandbox_active: false,
            target_model_info: None,
            structured_json_enabled: true,
            collect_session_title: true,
            custom_acp_lookup: None,
            on_activity: Arc::new(|| {}),
            on_phase: None,
            on_protocol_setup_ms: None,
            on_session_id: Arc::new(|_| {}),
            on_session_title: Some(Arc::new(move |t| {
                titles_cb.lock().unwrap().push(t.to_string());
            })),
            on_delta: Arc::new(|_, _| {}),
            on_trace_event: Arc::new(move |ev| {
                if let RunTraceEventPayload::ToolEnd { category, .. } = ev {
                    trace_tools_cb.lock().unwrap().push(category);
                }
            }),
            on_context_usage: None,
            on_authoritative_totals: Arc::new(move |t| {
                totals_cb.lock().unwrap().push(t);
            }),
            on_reply_text: Arc::new(move |text| {
                replies_cb.lock().unwrap().push(text.to_string());
            }),
            on_replace_reply_text: None,
            on_generated_media: Some(Arc::new(move |m| {
                media_cb.lock().unwrap().push(m.origin);
            })),
            on_display_text: Arc::new(|_| {}),
            on_warning: Arc::new(|_| {}),
            on_effective_model: None,
            on_available_commands: None,
            on_discovered_models: None,
            on_approval_request: Arc::new(|_| true),
            on_elicitation_request: Some(Arc::new(|req| {
                assert_eq!(req.fields.as_ref().map(Vec::len), Some(1));
                let opt = &req.fields.as_ref().unwrap()[0].options.as_ref().unwrap()[0];
                assert_eq!(opt.recommended, Some(true));
                let raw_val = opt.value.clone();
                Box::pin(async move {
                    let mut content = BTreeMap::new();
                    content.insert("placement".to_string(), ElicitationValue::String(raw_val));
                    ElicitationResponsePayload {
                        action: ElicitationAction::Accept,
                        content: Some(content),
                    }
                })
            })),
            on_cancel_elicitation: None,
            on_structured_questions: None,
        },
    );

    let result = session.done.await;
    assert_eq!(result.exit_code, Some(0));
    assert_eq!(result.session_id.as_deref(), Some("thread-fresh-9"));
    assert_eq!(result.resumed, Some(false));
    assert_eq!(titles.lock().unwrap().as_slice(), &["Codex 自动会话标题"]);
    assert!(
        replies
            .lock()
            .unwrap()
            .iter()
            .any(|r| r.contains("(Recommended) 顶部按钮旁") && r.contains("DONE"))
    );
    assert_eq!(
        media.lock().unwrap().as_slice(),
        &[GeneratedMediaOrigin::CodexImageGen]
    );
    assert_eq!(
        trace_tools.lock().unwrap().as_slice(),
        &[
            RunToolCategory::Other,
            RunToolCategory::Subagent,
            RunToolCategory::Media,
        ]
    );
    assert!(
        totals
            .lock()
            .unwrap()
            .iter()
            .any(|t| t.usage.as_ref().is_some_and(|u| u.input_tokens == 1200))
    );
}

// ============================================================================
// 6. ACP Driver (AGY ACP & Custom ACP) End-to-End Parity
// ============================================================================

#[tokio::test]
async fn acp_driver_agy_and_custom_end_to_end_protocol() {
    let dir = TempDir::new().unwrap();
    let acp_script = dir.path().join("mock_acp_full.py");
    fs::write(
        &acp_script,
        r#"
import json, os, sys
def send(obj):
    print(json.dumps(obj), flush=True)

selected_model = "gemini-4-neon"
selected_effort = "high"
selected_mode = "default"
next_id = 900
pending_perm = {}

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    if "id" in msg and "method" not in msg:
        prompt_id = pending_perm.pop(msg["id"], None)
        if prompt_id is not None:
            outcome = msg.get("result", {}).get("outcome", {}).get("outcome", "unknown")
            send({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": "sess-acp-1",
                "update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "thinking step"}}
            }})
            send({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": "sess-acp-1",
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"ACP_OK model={selected_model} effort={selected_effort} perm={outcome} env={os.environ.get('ACP_CUSTOM_ENV', '')}"}}
            }})
            send({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": "sess-acp-1",
                "update": {"sessionUpdate": "usage_update", "used": 4096, "size": 1000000, "usage": {"inputTokens": 4000, "outputTokens": 96}}
            }})
            send({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": "sess-acp-1",
                "update": {"sessionUpdate": "session_info_update", "title": "ACP 推送会话标题"}
            }})
            send({"jsonrpc": "2.0", "id": prompt_id, "result": {"stopReason": "end_turn"}})
        continue

    m = msg.get("method")
    p = msg.get("params") or {}
    if m == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {
            "protocolVersion": 1,
            "agentCapabilities": {"loadSession": True, "sessionCapabilities": {"list": {}, "resume": {}}},
        }})
    elif m in ("session/load", "session/resume"):
        send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32002, "message": "session not found"}})
    elif m == "session/new":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {
            "sessionId": "sess-acp-1",
            "configOptions": [
                {
                    "id": "model",
                    "category": "model",
                    "type": "select",
                    "currentValue": selected_model,
                    "options": [
                        {"group": "Gemini", "options": [{"value": "gemini-4-neon", "name": "Gemini 4 Neon"}, {"value": "gemini-4-carbon", "name": "Gemini 4 Carbon"}]}
                    ],
                },
                {
                    "id": "thought_level",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": selected_effort,
                    "options": [{"value": "low"}, {"value": "medium"}, {"value": "high"}],
                },
                {
                    "id": "mode",
                    "category": "mode",
                    "type": "select",
                    "currentValue": selected_mode,
                    "options": [{"value": "default"}, {"value": "accept-edits"}, {"value": "plan"}],
                },
            ],
        }})
        send({"jsonrpc": "2.0", "method": "session/update", "params": {
            "sessionId": "sess-acp-1",
            "update": {"sessionUpdate": "available_commands_update", "availableCommands": [{"name": "goal", "description": "Set goal"}]}
        }})
    elif m == "session/set_config_option":
        cid = p.get("configId")
        val = p.get("value")
        if cid == "model":
            selected_model = val
        elif cid == "thought_level":
            selected_effort = val
        elif cid == "mode":
            selected_mode = val
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {
            "configOptions": [
                {
                    "id": "model",
                    "category": "model",
                    "type": "select",
                    "currentValue": selected_model,
                    "options": [
                        {"group": "Gemini", "options": [{"value": "gemini-4-neon", "name": "Gemini 4 Neon"}, {"value": "gemini-4-carbon", "name": "Gemini 4 Carbon"}]}
                    ],
                },
                {
                    "id": "thought_level",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": selected_effort,
                    "options": [{"value": "low"}, {"value": "medium"}, {"value": "high"}],
                },
                {
                    "id": "mode",
                    "category": "mode",
                    "type": "select",
                    "currentValue": selected_mode,
                    "options": [{"value": "default"}, {"value": "accept-edits"}, {"value": "plan"}],
                },
            ]
        }})
    elif m == "session/prompt":
        req_id = next_id
        next_id += 1
        pending_perm[req_id] = msg["id"]
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "session/request_permission",
            "params": {
                "sessionId": "sess-acp-1",
                "toolCall": {"toolCallId": "tc-1", "kind": "execute", "title": "run_command", "rawInput": {"CommandLine": "git status"}},
                "options": [
                    {"optionId": "allow_once", "kind": "allow_once", "name": "Allow"},
                    {"optionId": "reject_once", "kind": "reject_once", "name": "Reject"},
                ],
            },
        })
    elif "id" in msg:
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
"#,
    )
    .unwrap();

    // A) AGY ACP driver with expired session/load fallback, grouped configOptions, permission, title, commands, usage
    let agy_driver = create_acp_driver(agy_acp_profile());
    let child = spawn_python_script(&acp_script, dir.path(), &[]);

    let replies = Arc::new(Mutex::new(Vec::<String>::new()));
    let replies_cb = Arc::clone(&replies);
    let titles = Arc::new(Mutex::new(Vec::<String>::new()));
    let titles_cb = Arc::clone(&titles);
    let cmds = Arc::new(Mutex::new(Vec::<HarnessSlashCommand>::new()));
    let cmds_cb = Arc::clone(&cmds);
    let ctx_updates = Arc::new(Mutex::new(Vec::<ContextUsageUpdate>::new()));
    let ctx_cb = Arc::clone(&ctx_updates);
    let thinking_deltas = Arc::new(Mutex::new(String::new()));
    let thinking_cb = Arc::clone(&thinking_deltas);

    let session = agy_driver.attach(
        child,
        DriverAttachOptions {
            harness: HarnessId::Agy,
            cwd: dir.path().to_string_lossy().into_owned(),
            prompt: "resume prompt".to_string(),
            developer_instructions: None,
            prompt_without_role_prefix: None,
            stdin_prompt: None,
            fallback_fresh_prompt: Some(Arc::new(|| "fresh fallback prompt".to_string())),
            native_slash_prompt: None,
            fallback_native_slash_prompt: None,
            input_attachments: vec![],
            fallback_input_attachments: vec![],
            extra_dirs: vec![],
            mcp_servers: vec![],
            mcp_signature: None,
            model: "gemini-4-carbon".to_string(),
            reasoning_effort: Some(ReasoningEffort::Medium),
            resumed_session_id: Some("sess-expired-99".to_string()),
            permission_policy: RunPermissionPolicy::Write,
            os_sandbox_active: false,
            target_model_info: None,
            structured_json_enabled: true,
            collect_session_title: true,
            custom_acp_lookup: None,
            on_activity: Arc::new(|| {}),
            on_phase: None,
            on_protocol_setup_ms: None,
            on_session_id: Arc::new(|_| {}),
            on_session_title: Some(Arc::new(move |t| {
                titles_cb.lock().unwrap().push(t.to_string());
            })),
            on_delta: Arc::new(move |ch, delta| {
                if ch == DeltaChannel::Thinking {
                    thinking_cb.lock().unwrap().push_str(delta);
                }
            }),
            on_trace_event: Arc::new(|_| {}),
            on_context_usage: Some(Arc::new(move |u| {
                ctx_cb.lock().unwrap().push(u);
            })),
            on_authoritative_totals: Arc::new(|_| {}),
            on_reply_text: Arc::new(move |text| {
                replies_cb.lock().unwrap().push(text.to_string());
            }),
            on_replace_reply_text: None,
            on_generated_media: None,
            on_display_text: Arc::new(|_| {}),
            on_warning: Arc::new(|_| {}),
            on_effective_model: None,
            on_available_commands: Some(Arc::new(move |list| {
                cmds_cb.lock().unwrap().extend(list);
            })),
            on_discovered_models: None,
            on_approval_request: Arc::new(|_| true),
            on_elicitation_request: None,
            on_cancel_elicitation: None,
            on_structured_questions: None,
        },
    );

    let res = session.done.await;
    assert_eq!(res.exit_code, Some(0));
    assert_eq!(res.session_id.as_deref(), Some("sess-acp-1"));
    assert_eq!(res.resumed, Some(false));
    assert_eq!(titles.lock().unwrap().as_slice(), &["ACP 推送会话标题"]);
    assert_eq!(thinking_deltas.lock().unwrap().as_str(), "thinking step");
    assert!(cmds.lock().unwrap().iter().any(|c| c.name == "goal"));
    assert!(
        ctx_updates
            .lock()
            .unwrap()
            .iter()
            .any(|u| u.context_tokens == Some(4096) && u.context_window == Some(1_000_000))
    );
    assert!(replies.lock().unwrap().iter().any(|r| {
        r.contains("model=gemini-4-carbon")
            && r.contains("effort=medium")
            && r.contains("perm=selected")
    }));

    // B) Custom ACP driver via create_custom_acp_driver_with_lookup
    let custom_cfg = CustomAcpAgentConfig {
        id: "demo-acp".to_string(),
        name: "Demo ACP".to_string(),
        command: "python3".to_string(),
        args: Some(vec![
            "-u".to_string(),
            acp_script.to_string_lossy().into_owned(),
        ]),
        env: Some(BTreeMap::from([(
            "ACP_CUSTOM_ENV".to_string(),
            "custom-marker-77".to_string(),
        )])),
        models: Some(vec!["gemini-4-neon".to_string()]),
        default_model: Some("gemini-4-neon".to_string()),
        supported_efforts: None,
        default_effort: None,
        model_efforts: None,
        warm_pool: Some(true),
        enabled: Some(true),
    };
    let custom_cfg_lookup = custom_cfg.clone();
    let custom_driver = create_custom_acp_driver_with_lookup(Arc::new(move |id| {
        (id == "demo-acp").then(|| custom_cfg_lookup.clone())
    }));
    let child2 = spawn_python_script(
        &acp_script,
        dir.path(),
        &[("ACP_CUSTOM_ENV", "custom-marker-77")],
    );
    let custom_replies = Arc::new(Mutex::new(Vec::<String>::new()));
    let custom_replies_cb = Arc::clone(&custom_replies);
    let mut custom_session = custom_driver.attach(
        child2,
        DriverAttachOptions {
            harness: HarnessId::Acp,
            cwd: dir.path().to_string_lossy().into_owned(),
            prompt: "hello custom".to_string(),
            developer_instructions: None,
            prompt_without_role_prefix: None,
            stdin_prompt: None,
            fallback_fresh_prompt: None,
            native_slash_prompt: None,
            fallback_native_slash_prompt: None,
            input_attachments: vec![],
            fallback_input_attachments: vec![],
            extra_dirs: vec![],
            mcp_servers: vec![],
            mcp_signature: None,
            model: "demo-acp/gemini-4-neon".to_string(),
            reasoning_effort: None,
            resumed_session_id: None,
            permission_policy: RunPermissionPolicy::Write,
            os_sandbox_active: false,
            target_model_info: None,
            structured_json_enabled: true,
            collect_session_title: false,
            custom_acp_lookup: None,
            on_activity: Arc::new(|| {}),
            on_phase: None,
            on_protocol_setup_ms: None,
            on_session_id: Arc::new(|_| {}),
            on_session_title: None,
            on_delta: Arc::new(|_, _| {}),
            on_trace_event: Arc::new(|_| {}),
            on_context_usage: None,
            on_authoritative_totals: Arc::new(|_| {}),
            on_reply_text: Arc::new(move |text| {
                custom_replies_cb.lock().unwrap().push(text.to_string());
            }),
            on_replace_reply_text: None,
            on_generated_media: None,
            on_display_text: Arc::new(|_| {}),
            on_warning: Arc::new(|_| {}),
            on_effective_model: None,
            on_available_commands: None,
            on_discovered_models: None,
            on_approval_request: Arc::new(|_| true),
            on_elicitation_request: None,
            on_cancel_elicitation: None,
            on_structured_questions: None,
        },
    );
    // Verify steer returns a structured result when invoked after done
    let custom_res = (&mut custom_session.done).await;
    assert_eq!(custom_res.exit_code, Some(0));
    assert!(
        custom_replies
            .lock()
            .unwrap()
            .iter()
            .any(|r| r.contains("env=custom-marker-77"))
    );
    let steer_res = custom_session
        .steer(SteerInput {
            text: "late steer".to_string(),
            steer_id: "s-1".to_string(),
        })
        .await;
    assert!(!steer_res.accepted);
}

// ============================================================================
// 7. context_brief & prompt Parity
// ============================================================================

#[tokio::test]
async fn context_brief_and_prompt_watermarks_kv_order_noise_folding_and_parsers() {
    let repo_dir = init_temp_git_repo();
    let repo = repo_dir.path();
    init_project(
        repo,
        InitProjectInput {
            privacy_mode: Some(PrivacyMode::Local),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // A) 5th watermark lastSyncedBaseBranchHead + Language delta on native_resume
    let created = create_task(
        repo,
        CreateTaskInput {
            title: Some("Watermark test".to_string()),
            mode: Some(TaskInteractionMode::Auto),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let task = read_task_state(repo, &created.id).unwrap();

    let base_cursor = ProviderSessionCursor {
        harness: "agy".to_string(),
        model: "gemini-4-neon".to_string(),
        session_id: "sess-1".to_string(),
        last_synced_message_id: None,
        last_synced_run_id: None,
        last_synced_at: 1_700_000_000_000,
        last_dispatch_id: "run-0".to_string(),
        dispatch_seq: None,
        healthy: true,
        last_synced_plan_hash: None,
        last_synced_code_tree_hash: None,
        last_synced_head: None,
        last_synced_base_branch_head: None,
        last_synced_mode: Some(TaskInteractionMode::Auto),
        last_synced_output_language: Some(OutputLanguage::ZhCn),
        last_synced_mcp_signature: None,
        reuse_key: None,
    };

    let drift = UpstreamBaseDriftReport {
        base_branch: "main".to_string(),
        behind_commits: 2,
        changed_files: vec!["src/core/engine.ts".to_string()],
        current_base_branch_head: Some("sha-11111111".to_string()),
    };

    let turn1 = build_turn_prompt_with_metrics(&TurnPromptInput {
        budget_bytes: None,
        project_root: repo,
        code_root: repo,
        task: &task,
        user_text: "继续",
        mode: TaskInteractionMode::Auto,
        workspace_kind: Some(WorkspaceKind::Project),
        handoff_mode: RunHandoffMode::NativeResume,
        last_synced_message_id: None,
        cursor: Some(&base_cursor),
        cursor_tracks_plan_hash: Some(true),
        workspace: None,
        external_code_changes: None,
        upstream_drift: Some(&drift),
        mentions: None,
        attachments: None,
        skill_name: None,
        output_language: Some(OutputLanguage::ZhCn),
        checks: None,
        mcp_servers: None,
        mcp_signature: None,
        exclude_message_id: None,
    });
    assert!(turn1.prompt.contains("[Upstream Base Advanced]"));
    assert!(!turn1.prompt.contains("[Language]"));

    let synced_cursor = ProviderSessionCursor {
        last_synced_base_branch_head: Some("sha-11111111".to_string()),
        ..base_cursor.clone()
    };
    let turn2 = build_turn_prompt_with_metrics(&TurnPromptInput {
        budget_bytes: None,
        project_root: repo,
        code_root: repo,
        task: &task,
        user_text: "继续",
        mode: TaskInteractionMode::Auto,
        workspace_kind: Some(WorkspaceKind::Project),
        handoff_mode: RunHandoffMode::NativeResume,
        last_synced_message_id: None,
        cursor: Some(&synced_cursor),
        cursor_tracks_plan_hash: Some(true),
        workspace: None,
        external_code_changes: None,
        upstream_drift: Some(&drift),
        mentions: None,
        attachments: None,
        skill_name: None,
        output_language: Some(OutputLanguage::ZhCn),
        checks: None,
        mcp_servers: None,
        mcp_signature: None,
        exclude_message_id: None,
    });
    assert_eq!(turn2.prompt, "继续");

    let mentions = vec![TaskFileMention {
        path: "README.md".to_string(),
        start_line: None,
        end_line: None,
    }];
    let turn_lang_changed = build_turn_prompt_with_metrics(&TurnPromptInput {
        budget_bytes: None,
        project_root: repo,
        code_root: repo,
        task: &task,
        user_text: "check README",
        mode: TaskInteractionMode::Auto,
        workspace_kind: Some(WorkspaceKind::Project),
        handoff_mode: RunHandoffMode::NativeResume,
        last_synced_message_id: None,
        cursor: Some(&synced_cursor),
        cursor_tracks_plan_hash: Some(true),
        workspace: None,
        external_code_changes: None,
        upstream_drift: None,
        mentions: Some(&mentions),
        attachments: None,
        skill_name: None,
        output_language: Some(OutputLanguage::En),
        checks: None,
        mcp_servers: None,
        mcp_signature: None,
        exclude_message_id: None,
    });
    assert!(turn_lang_changed.prompt.contains("### Referenced Files"));
    assert!(turn_lang_changed.prompt.contains("[Language Updated]"));

    // B) KV-cache ordering + working set from .events.jsonl + noise folding + handoff brief
    let kv_task = create_task(
        repo,
        CreateTaskInput {
            title: Some("KV Cache prefix test".to_string()),
            mode: Some(TaskInteractionMode::Plan),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    save_task_plan(repo, &kv_task.id, "# Plan\n- Inspect src/hub/executor.ts\n")
        .await
        .unwrap();
    append_task_message(
        repo,
        &kv_task.id,
        make_msg_input(
            mgs_protocol::TaskMessageRole::User,
            "请先调研 executor 架构",
            None,
            None,
        ),
        None,
    )
    .await
    .unwrap();
    let run_id = "run-plan-explore";
    upsert_task_run(
        repo,
        &kv_task.id,
        AgentRunRecord {
            review_input: None,
            review_retry: None,
            id: run_id.to_string(),
            task_id: kv_task.id.clone(),
            action: AgentAction::Plan,
            harness: "agy".to_string(),
            model: "gemini-4-neon".to_string(),
            effective_model: None,
            model_fallback: None,
            reasoning_effort: None,
            native_session_id: None,
            hub_pid: None,
            child_pid: None,
            child_identity: None,
            status: RunStatus::Succeeded,
            started_at: 1_000,
            ended_at: Some(2_000),
            exit_code: Some(0),
            duration_ms: 1_000,
            rate_limited: None,
            handshake_failed: None,
            failure_category: None,
            error_summary: None,
            log_path: format!("runs/{run_id}.log"),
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
            trace_path: Some(format!("runs/{run_id}.events.jsonl")),
            context_path: None,
            trace_truncated: None,
            rewound: None,
            health_warnings: None,
        },
        UpsertTaskRunOptions::default(),
    )
    .await
    .unwrap();

    let runs_dir = task_runs_dir(repo, &kv_task.id).unwrap();
    fs::create_dir_all(&runs_dir).unwrap();
    let ev = RunTraceEvent {
        seq: 1,
        ts: 1_500,
        payload: RunTraceEventPayload::ToolStart {
            turn_index: 1,
            call_id: "c1".to_string(),
            parent_call_id: None,
            tool_name: "read_file".to_string(),
            category: RunToolCategory::Read,
            summary: "src/hub/executor.ts".to_string(),
            input_text: None,
            input_truncated: None,
            files_touched: Some(vec![
                "src/hub/executor.ts".to_string(),
                "src/hub/prompt.ts".to_string(),
            ]),
            mgs_command: None,
        },
    };
    fs::write(
        runs_dir.join(format!("{run_id}.events.jsonl")),
        format!("{}\n", serde_json::to_string(&ev).unwrap()),
    )
    .unwrap();
    append_task_message(
        repo,
        &kv_task.id,
        make_msg_input(
            mgs_protocol::TaskMessageRole::Assistant,
            "已完成架构分析，关键入口在 src/hub/executor.ts。",
            Some(run_id),
            None,
        ),
        None,
    )
    .await
    .unwrap();

    let kv_state = read_task_state(repo, &kv_task.id).unwrap();
    let ws = WorkspaceSignalSummary {
        branch: Some("task/test".to_string()),
        base_branch: Some("main".to_string()),
        changed_files: Some(vec![]),
        ..Default::default()
    };
    let entries = build_hot_brief_entries(&BuildHotBriefInput {
        project_root: repo,
        task: &kv_state,
        handoff_mode: RunHandoffMode::FreshHandoff,
        exclude_message_id: None,
        workspace: Some(&ws),
    });
    let idx = |k: &str| entries.iter().position(|e| e.key == k).unwrap();
    assert!(idx("original_request") < idx("plan"));
    assert!(idx("plan") < idx("compacted_and_working_set"));
    assert!(idx("compacted_and_working_set") < idx("workspace_status"));
    assert!(idx("workspace_status") < idx("prior_context"));
    let ws_entry = entries
        .iter()
        .find(|e| e.key == "compacted_and_working_set")
        .unwrap();
    assert!(ws_entry.text.contains("src/hub/executor.ts"));
    assert!(ws_entry.text.len() <= 640);

    // Noisy infra failure folding
    let mut noisy_state = kv_state.clone();
    noisy_state.runs.push(AgentRunRecord {
        id: "run-fail-1".to_string(),
        status: RunStatus::Failed,
        failure_category: Some(RunFailureCategory::RateLimit),
        ..kv_state.runs[0].clone()
    });
    let mut fail_msg = noisy_state.messages[1].clone();
    fail_msg.id = "msg-fail-1".to_string();
    fail_msg.run_id = Some("run-fail-1".to_string());
    fail_msg.text = "429 Too Many Requests".to_string();
    noisy_state.messages.push(fail_msg);
    let folded = fold_noisy_infra_failures_for_digest(&noisy_state.messages, &noisy_state.runs);
    assert_eq!(folded.folded_count, 1);
    assert_eq!(folded.filtered.len(), 2);

    // 4-section task handoff brief cap
    let brief = build_task_handoff_brief(&BuildTaskHandoffBriefInput {
        project_root: repo,
        task: &kv_state,
        goal: Some("补齐 OAuth 回调与 E2E 测试"),
        workspace: Some(&WorkspaceSignalSummary {
            branch: Some("task/abc".to_string()),
            base_branch: Some("main".to_string()),
            diff_stats: Some(TaskDiffStats {
                files_changed: 2,
                additions: 50,
                deletions: 10,
            }),
            changed_files: Some(vec![
                "src/auth.ts".to_string(),
                "src/session.ts".to_string(),
            ]),
            dirty: Some(true),
            ..Default::default()
        }),
    });
    assert!(brief.contains("## 1. Goal & Next Step"));
    assert!(brief.contains("## 2. Current State & Modified Files"));
    assert!(brief.contains("## 3. Key Decisions & Recent Turns"));
    assert!(brief.contains("## 4. Source Provenance & Pointers"));
    assert!(brief.len() <= TASK_HANDOFF_BRIEF_MAX_BYTES + 64);

    // Review & Delivery parsers
    let parsed_review = parse_review_report_from_reply(&ParseReviewReportInput {
        reply_text: "```mangosteen-review\n{\"verdict\":\"concern\",\"summary\":\"One issue\",\"findings\":[{\"id\":\"R1\",\"severity\":\"high\",\"title\":\"Null check\",\"files\":[\"src/a.rs\"]}]}\n```\nLooks mostly solid.",
        reviewer_harness: "codex",
        reviewer_model: "gpt-5.4",
        reviewed_code_tree_hash: None,
        reviewed_base_branch_head: None,
        reviewed_commit: None,
        reviewer_session_id: None,
    });
    assert_eq!(parsed_review.verdict, ReviewVerdict::Concern);
    assert_eq!(parsed_review.findings.as_ref().map(Vec::len), Some(1));

    let parsed_delivery = parse_delivery_suggestion_from_reply(
        "```mangosteen-delivery\n{\"subject\":\"feat: add rust drivers\",\"body\":\"Summary of driver port\"}\n```",
        Some("fallback"),
    )
    .expect("parsed delivery suggestion");
    assert_eq!(parsed_delivery.subject, "feat: add rust drivers");
    assert!(parsed_delivery.body.contains("Summary of driver port"));
}

// ============================================================================
// 8. handoff & promote End-to-End Parity
// ============================================================================

#[tokio::test]
async fn handoff_base_branch_and_dirty_state_plus_general_promote() {
    let repo_dir = init_temp_git_repo();
    let repo = repo_dir.path();
    let hub_dir = TempDir::new().unwrap();

    init_project(
        repo,
        InitProjectInput {
            privacy_mode: Some(PrivacyMode::Local),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let source = create_task(
        repo,
        CreateTaskInput {
            title: Some("Core Feature Task".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let source_wt = create_task_worktree(
        repo,
        &source.id,
        CreateTaskWorktreeOptions {
            branch_mode: Some(TaskBranchMode::Spawn),
            base_branch: Some("main".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let src_wt_path = PathBuf::from(source_wt.path.as_deref().unwrap());

    save_task_plan(repo, &source.id, "# Feature Plan\n- Implement core API\n")
        .await
        .unwrap();
    append_task_message(
        repo,
        &source.id,
        make_msg_input(
            mgs_protocol::TaskMessageRole::User,
            "实现核心模块",
            None,
            None,
        ),
        None,
    )
    .await
    .unwrap();

    // Commit a file on source branch
    fs::write(
        src_wt_path.join("committed.ts"),
        "export const committed = 1;\n",
    )
    .unwrap();
    let git_in_wt = |args: &[&str]| {
        let st = StdCommand::new("git")
            .args(args)
            .current_dir(&src_wt_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(st.success());
    };
    git_in_wt(&["add", "committed.ts"]);
    git_in_wt(&["commit", "-m", "feat: add committed file"]);

    // Clean preview
    let clean_preview = preview_task_handoff(repo, &source.id, Some("继续完善 UI"))
        .await
        .unwrap();
    assert!(clean_preview.is_git_repo);
    assert!(!clean_preview.is_dirty);
    assert!(clean_preview.can_carry_current_branch);
    assert!(!clean_preview.can_carry_current_state);
    assert!(clean_preview.has_plan);

    // Dirty edits: modified tracked, deleted tracked, untracked text, untracked binary
    fs::write(src_wt_path.join("keep.txt"), "modified in source\n").unwrap();
    fs::remove_file(src_wt_path.join("remove-me.txt")).unwrap();
    fs::write(src_wt_path.join("untracked-note.md"), "# Draft note\n").unwrap();
    let binary_payload: Vec<u8> = vec![0x00, 0x01, 0x02, 0x7f, 0x80, 0xfe, 0xff];
    fs::write(src_wt_path.join("asset.bin"), &binary_payload).unwrap();

    let dirty_preview = preview_task_handoff(repo, &source.id, None).await.unwrap();
    assert!(dirty_preview.is_dirty);
    assert!(dirty_preview.can_carry_current_state);

    let executor = NoopHandoffExecutor;

    // A) origin_mode: Base (clean from main, copy_plan: false)
    let base_res = create_handed_off_task(
        CreateHandedOffTaskInput {
            project_root: repo.to_path_buf(),
            source_task_id: source.id.clone(),
            title: Some("Clean Base Fork".to_string()),
            goal: None,
            brief_markdown: None,
            origin_mode: Some(TaskHandoffOriginMode::Base),
            copy_plan: Some(false),
            close_source: Some(false),
            initial_prompt: None,
            runner_override: None,
        },
        CreateHandedOffTaskDeps {
            executor: &executor,
            on_source_updated: None,
            on_target_created: None,
        },
    )
    .await
    .unwrap();
    assert!(!base_res.copied_plan);
    let base_wt = PathBuf::from(base_res.detail.state.worktree.path.as_deref().unwrap());
    assert!(!base_wt.join("committed.ts").exists());
    assert!(base_wt.join("remove-me.txt").exists());
    assert!(
        task_handoff_path(repo, &base_res.detail.state.id)
            .unwrap()
            .exists()
    );

    // B) origin_mode: CurrentState (carries committed + dirty + deleted + untracked text & binary, copy_plan: true)
    let state_res = create_handed_off_task(
        CreateHandedOffTaskInput {
            project_root: repo.to_path_buf(),
            source_task_id: source.id.clone(),
            title: Some("Dirty State Fork".to_string()),
            goal: Some("Finish UI".to_string()),
            brief_markdown: None,
            origin_mode: Some(TaskHandoffOriginMode::CurrentState),
            copy_plan: Some(true),
            close_source: Some(false),
            initial_prompt: Some("Continue from handed-off state".to_string()),
            runner_override: None,
        },
        CreateHandedOffTaskDeps {
            executor: &executor,
            on_source_updated: None,
            on_target_created: None,
        },
    )
    .await
    .unwrap();
    assert!(state_res.copied_plan);
    assert!(state_res.dispatch.is_some());
    let child_wt = PathBuf::from(state_res.detail.state.worktree.path.as_deref().unwrap());
    assert!(child_wt.join("committed.ts").exists());
    assert_eq!(
        fs::read_to_string(child_wt.join("keep.txt")).unwrap(),
        "modified in source\n"
    );
    assert!(!child_wt.join("remove-me.txt").exists());
    assert_eq!(
        fs::read_to_string(child_wt.join("untracked-note.md")).unwrap(),
        "# Draft note\n"
    );
    assert_eq!(
        fs::read(child_wt.join("asset.bin")).unwrap(),
        binary_payload
    );
    // Source worktree untouched
    assert_eq!(
        fs::read_to_string(src_wt_path.join("keep.txt")).unwrap(),
        "modified in source\n"
    );
    // Reverse provenance link written on source task
    let updated_source = read_task_state(repo, &source.id).unwrap();
    assert!(
        updated_source
            .handed_off_to
            .as_ref()
            .unwrap()
            .iter()
            .any(|t| t.task_id == state_res.detail.state.id)
    );

    // C) General Workspace -> Project Promotion
    assert_eq!(parse_scoped_project_id("proj-1").node_id, "local");
    let remote_ref = parse_scoped_project_id("nodeA::proj-2");
    assert_eq!(remote_ref.node_id, "nodeA");
    assert_eq!(remote_ref.local_project_id, "proj-2");
    assert!(remote_ref.is_remote);

    let general_ws = ensure_general_workspace_initialized_sync_in_hub(hub_dir.path()).unwrap();
    let general_root = general_ws.root;
    let gen_task = create_task(
        &general_root,
        CreateTaskInput {
            title: Some("General Brainstorm".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    save_task_plan(&general_root, &gen_task.id, "# Brainstorm Plan\n- Step 1\n")
        .await
        .unwrap();
    append_task_message(
        &general_root,
        &gen_task.id,
        make_msg_input(
            mgs_protocol::TaskMessageRole::User,
            "梳理新模块架构",
            None,
            None,
        ),
        None,
    )
    .await
    .unwrap();
    let att_dir = task_attachments_dir(&general_root, &gen_task.id).unwrap();
    let stored_att = store_direct_attachment(
        &att_dir,
        StoreDirectAttachmentInput {
            name: "spec.txt",
            bytes: b"spec content 123",
            source: Some(AttachmentSource::User),
            caption: None,
            existing: &[],
            require_raster_image: false,
            allow_create: true,
        },
    )
    .unwrap();
    // Register attachment on task state via message
    append_task_message(
        &general_root,
        &gen_task.id,
        make_msg_input(
            mgs_protocol::TaskMessageRole::User,
            "附上设计文档",
            None,
            Some(vec![stored_att.meta]),
        ),
        None,
    )
    .await
    .unwrap();

    let promote_exec = NoopPromoteExecutor::new();
    let repo_buf = repo.to_path_buf();
    let resolve_local = move |pid: &str| {
        (pid == "proj-demo").then(|| PromoteLocalProjectTarget {
            id: "proj-demo".to_string(),
            name: "Demo Project".to_string(),
            root: repo_buf.clone(),
        })
    };

    let promote_res = orchestrate_promote_general_task(
        OrchestratePromoteGeneralTaskInput {
            source_root: general_root.clone(),
            source_task_id: gen_task.id.clone(),
            target_project_id: "proj-demo".to_string(),
            title: Some("Promoted Module Task".to_string()),
            use_worktree: Some(true),
            branch_mode: Some(TaskBranchMode::Spawn),
            branch: None,
            branch_source: None,
            base_branch: Some("main".to_string()),
            close_source: Some(true),
            initial_prompt: Some("Start implementing the promoted spec".to_string()),
            runner_override: None,
        },
        OrchestratePromoteGeneralTaskDeps {
            executor: &promote_exec,
            node_tunnel: None,
            resolve_local_project: &resolve_local,
            on_source_updated: None,
            on_target_created: None,
        },
    )
    .await
    .unwrap();

    assert!(promote_res.copied_plan);
    assert_eq!(promote_res.copied_attachments_count, 1);
    assert!(promote_res.has_summary);
    assert!(promote_res.source_closed);
    assert!(promote_res.dispatch.is_some());
    assert_eq!(
        promote_exec.dispatched_texts.lock().unwrap().as_slice(),
        &["Start implementing the promoted spec"]
    );
    let promoted_plan = read_task_plan_markdown(repo, &promote_res.task_id)
        .unwrap()
        .unwrap();
    assert!(promoted_plan.contains("Brainstorm Plan"));
    assert!(
        task_handoff_path(repo, &promote_res.task_id)
            .unwrap()
            .exists()
    );
    let updated_gen = read_task_state(&general_root, &gen_task.id).unwrap();
    assert!(
        updated_gen
            .promoted_to
            .as_ref()
            .unwrap()
            .iter()
            .any(|p| p.task_id == promote_res.task_id)
    );
}
