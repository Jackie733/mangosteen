//! Comprehensive integration parity test suite for `mgs-hub` Runtime & Management track
//! (all 20 modules vs TypeScript `src/hub/*.ts` and `tests/hub/*.test.ts`).

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use base64::Engine as _;
use mgs_core::engine::{
    CreateTaskInput, InitProjectInput, RecordTaskDeliveryOptions, UpdateTaskMetaOptions,
    UpdateTaskMetaPatch, create_task, create_task_worktree, ensure_general_task_scratch_dir,
    ensure_general_workspace_initialized_sync, init_project, read_task_state, record_task_delivery,
    serve_task_attachment, update_task_meta, upsert_task_run,
};
use mgs_core::github::{GhExecOptions, GhExecResult};
use mgs_core::task_worktree::CreateTaskWorktreeOptions;
use mgs_hub::acp_config::{
    AcpConfigFile, AcpConfigStatus, CustomAcpAgentConfig, TestCustomAcpAgentOptions,
    acp_config_path, delete_custom_acp_agent, format_custom_acp_model_id,
    parse_custom_acp_model_id, read_acp_config_file, sanitize_custom_acp_agent,
    test_custom_acp_agent, try_read_acp_config_status, upsert_custom_acp_agent,
    write_acp_config_file,
};
use mgs_hub::approval_policy::{
    ApprovalPolicyOptions, ApprovalProtocol, ApprovalRequestInput, RunPermissionPolicy,
    create_run_approval_policy,
};
use mgs_hub::diagnostics::{
    CollectDiagnosticsOptions, ScrubSecretsOptions, append_hub_lifecycle_event_in_hub,
    collect_diagnostics, lifecycle_payload, read_tail_lines, scrub_secrets,
    write_diagnostics_bundle,
};
use mgs_hub::discovery::capabilities::{
    CustomAcpEffortOverride, ResolveCustomAcpModelEffortInput, classify_tier,
    infer_vendor_model_effort_spec, normalize_agy_models, resolve_custom_acp_model_effort,
};
use mgs_hub::discovery::catalog::{
    detect_agy_billing_mode, detect_codex_billing_mode, parse_agy_cli_output, parse_codex_models,
};
use mgs_hub::discovery::{
    ProbeDependencies, discover_harnesses, discover_harnesses_quick, harnesses_snapshot_path,
};
use mgs_hub::elicitation_broker::{
    ElicitationBroker, ElicitationBrokerCallbacks, ElicitationLookupResult,
    ElicitationRequestInput, ElicitationResolveSource, ElicitationRunContext,
    ResolveElicitationInput, is_elicitation_hibernatable, parse_elicitation_schema,
};
use mgs_hub::harness_catalog::{DiscoveredCustomAcpModel, HarnessCatalog, HarnessCatalogOptions};
use mgs_hub::harness_cmd::{
    DEFAULT_ELICITATION_TTL_MS, RunTimeoutOverrides, is_session_expired_rpc_error,
    resolve_elicitation_ttl_ms, resolve_run_timeouts,
};
use mgs_hub::harness_slash_commands::{
    RawHarnessSlashCommand, agy_builtin_slash_commands, filter_harness_slash_commands,
    match_native_harness_slash_command,
};
#[cfg(unix)]
use mgs_hub::mcp_config::global_mcp_config_path;
use mgs_hub::mcp_config::{
    McpScope, McpServerConfig, McpServerUpsertInput, McpTransportType, TestMcpServerOptions,
    create_project_mcp_server, delete_global_mcp_server, delete_project_mcp_server,
    project_mcp_config_path, read_global_mcp_config, read_project_mcp_config,
    resolve_effective_mcp_servers, sanitize_mcp_server, test_mcp_server_config,
    upsert_global_mcp_server, upsert_project_mcp_server,
};
use mgs_hub::media_ingest::{
    CapturedGeneratedMedia, CapturedMediaOrigin, IngestRunMediaInput, TrustedMediaPathOverrides,
    collect_and_ingest_run_media, snapshot_trusted_run_images,
};
use mgs_hub::model_visibility::{
    ModelVisibilityStatus, are_model_visibility_configs_equal, collect_harness_sub_providers,
    count_visible_models, get_model_visibility_status, get_visible_models_for_harness,
    is_model_visible, normalize_model_visibility_config_value, pick_default_visible_model,
    resolve_model_sub_provider,
};
use mgs_hub::notifications::{
    AttentionNotificationEvent, AttentionNotificationKind, SendWebhookOptions,
    build_task_deep_link, format_webhook_payload, send_webhook_notification,
};
use mgs_hub::pr_watcher::{OwnedGitHubCommandDeps, PrWatcher, PrWatcherOptions};
use mgs_hub::pricing::{
    ModelPriceSource, ResolveQuotaPoolOptions, compute_run_cost, estimate_tokens,
    resolve_model_spec, resolve_quota_pool,
};
use mgs_hub::project_watchers::{
    ProjectWatchEventKind, create_project_watchers, extract_watched_task_id,
    is_ignored_mangosteen_watch_path,
};
use mgs_hub::registry::{
    RegisterHubProjectOptions, UpdateHubPreferencesPatch, UpdateHubProjectPatch, browse_directory,
    clear_active_project_for_node_in_hub, find_hub_project_by_root_in_hub,
    is_auto_registrable_project_root, list_filesystem_roots_with, read_daemon_info_in_hub,
    read_hub_config_in_hub, register_hub_project_in_hub, remove_daemon_info_in_hub,
    remove_hub_project_in_hub, set_active_general_workspace_in_hub, set_active_hub_project_in_hub,
    set_active_remote_project_in_hub, sync_hub_project_name_by_root_in_hub,
    update_hub_feishu_config_in_hub, update_hub_preferences_in_hub, update_hub_project_in_hub,
    write_daemon_info_in_hub, write_hub_config_in_hub,
};
use mgs_hub::routing::{
    PickEligibleTargetInput, ProviderSessionScope, RateLimitOrQuotaKind, clamp_effort_to_model,
    classify_rate_limit_or_quota_error, pick_eligible_target, provider_session_bucket_keys,
    recovery_hint, resolve_agy_variant, resolve_conversation_target, resolve_runtime_identity,
    resolve_session_runtime_bucket, resolve_target_variant, target_block_reason,
};
use mgs_hub::self_update::{
    CheckHubUpdateOptions, GitHubReleaseAsset, GitHubReleaseRecord, PerformHubUpgradeOptions,
    RestartStrategy, ScheduleHubRestartOptions, SelfUpdateRole, UpdateFetchFn, UpdateHttpResponse,
    build_service_restart_sub_args, build_unmanaged_restart_powershell_command,
    build_unmanaged_restart_shell_command, check_hub_update, cleanup_stale_upgrade_backup,
    compare_semver, get_hub_version_info, perform_hub_upgrade, replace_binary_atomic,
    schedule_hub_restart, select_latest_hub_release,
};
use mgs_hub::telemetry::{
    ModelRunOutcomeInput, clear_model_cooldown, record_model_run_outcome, summarize_telemetry,
};
use mgs_hub::types::{
    DaemonInfo, DiscoveredModel, DiscoveredModelSource, DiscoveredModelTier, HarnessId,
    HarnessInfo, HarnessSlashCommandSource, HarnessVisibilityRule, HubConfig, HubFeishuConfig,
    HubModelVisibilityConfig, HubNotificationsConfig, HubObservabilityConfig, HubProjectEntry,
    HubTerminalConfig, ModelPriceOverride, OutputLanguage, ReasoningEffort, RunBillingMode,
};
use mgs_protocol::{
    AgentAction, AgentRunRecord, ApprovalKind, CiStatus, ElicitationAction, ElicitationField,
    ElicitationFieldKind, ElicitationMode, ElicitationResponsePayload, ElicitationSource,
    ElicitationValue, GENERAL_WORKSPACE_ID, MAX_ATTACHMENTS_PER_ITEM, MangosteenErrorCode,
    ModelTarget, RunCostSource, RunStatus, RunTokenUsage, RuntimeBuildMetadata, TaskStatus,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

// Valid minimal 1x1 transparent PNG.
const VALID_PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
// Valid minimal JPEG header + EOI bytes.
const VALID_JPEG_BYTES: &[u8] = &[
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
];

fn valid_png_bytes() -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(VALID_PNG_BASE64)
        .unwrap()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

fn init_temp_git_repo() -> TempDir {
    let dir = TempDir::new().unwrap();
    let run_git = |args: &[&str]| {
        let st = Command::new("git")
            .args(args)
            .current_dir(dir.path())
            .output()
            .unwrap();
        assert!(
            st.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&st.stderr)
        );
    };
    run_git(&["init", "-b", "main"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test"]);
    fs::write(dir.path().join("README.md"), "# Test Repo\n").unwrap();
    run_git(&["add", "."]);
    run_git(&["commit", "-m", "init"]);
    dir
}

fn sample_harnesses() -> Vec<HarnessInfo> {
    vec![
        HarnessInfo {
            id: HarnessId::Codex,
            label: "Codex CLI".to_string(),
            subscription: "ChatGPT Plus".to_string(),
            installed: true,
            executable: Some("/usr/local/bin/codex".to_string()),
            default_model: Some("gpt-6.2-sol".to_string()),
            detected_at: 1,
            note: None,
            billing_mode: Some(RunBillingMode::Subscription),
            slash_commands: None,
            models: vec![
                DiscoveredModel {
                    id: "gpt-6.2-sol".to_string(),
                    label: None,
                    provider: Some("openai-codex".to_string()),
                    tier: DiscoveredModelTier::Sota,
                    source: DiscoveredModelSource::Detected,
                    supported_efforts: Some(vec![
                        ReasoningEffort::Low,
                        ReasoningEffort::Medium,
                        ReasoningEffort::High,
                    ]),
                    default_effort: Some(ReasoningEffort::Medium),
                    intelligence: None,
                    cost: None,
                    context_window: Some(400_000),
                    is_free: None,
                    is_legacy: None,
                    priority: Some(1),
                    effort_locked: None,
                    effort_variants: None,
                },
                DiscoveredModel {
                    id: "gpt-6.1-terra".to_string(),
                    label: None,
                    provider: Some("openai-codex".to_string()),
                    tier: DiscoveredModelTier::Balanced,
                    source: DiscoveredModelSource::Detected,
                    supported_efforts: None,
                    default_effort: None,
                    intelligence: None,
                    cost: None,
                    context_window: None,
                    is_free: None,
                    is_legacy: Some(true),
                    priority: Some(3),
                    effort_locked: None,
                    effort_variants: None,
                },
            ],
        },
        HarnessInfo {
            id: HarnessId::Agy,
            label: "Antigravity (agy)".to_string(),
            subscription: "Google AI Pro".to_string(),
            installed: true,
            executable: Some("/usr/local/bin/agy".to_string()),
            default_model: Some("gemini-4-argon".to_string()),
            detected_at: 1,
            note: None,
            billing_mode: Some(RunBillingMode::Subscription),
            slash_commands: None,
            models: vec![
                DiscoveredModel {
                    id: "gemini-4-argon".to_string(),
                    label: Some("Gemini 4 Argon".to_string()),
                    provider: Some("google-antigravity".to_string()),
                    tier: DiscoveredModelTier::Sota,
                    source: DiscoveredModelSource::Detected,
                    supported_efforts: Some(vec![
                        ReasoningEffort::Low,
                        ReasoningEffort::Medium,
                        ReasoningEffort::High,
                    ]),
                    default_effort: Some(ReasoningEffort::Medium),
                    intelligence: None,
                    cost: None,
                    context_window: None,
                    is_free: None,
                    is_legacy: None,
                    priority: None,
                    effort_locked: None,
                    effort_variants: Some(HashMap::from([
                        (ReasoningEffort::Low, "gemini-4-argon-low".to_string()),
                        (ReasoningEffort::Medium, "gemini-4-argon-medium".to_string()),
                        (ReasoningEffort::High, "gemini-4-argon-high".to_string()),
                    ])),
                },
                DiscoveredModel {
                    id: "claude-opus-5-5".to_string(),
                    label: None,
                    provider: Some("google-antigravity".to_string()),
                    tier: DiscoveredModelTier::Sota,
                    source: DiscoveredModelSource::Detected,
                    supported_efforts: None,
                    default_effort: None,
                    intelligence: None,
                    cost: None,
                    context_window: None,
                    is_free: None,
                    is_legacy: None,
                    priority: None,
                    effort_locked: None,
                    effort_variants: None,
                },
            ],
        },
        HarnessInfo {
            id: HarnessId::Acp,
            label: "Custom ACP".to_string(),
            subscription: "Custom ACP".to_string(),
            installed: true,
            executable: Some("/usr/local/bin/custom-acp".to_string()),
            default_model: Some("openai-codex/gpt-6.2-sol".to_string()),
            detected_at: 1,
            note: None,
            billing_mode: None,
            slash_commands: None,
            models: vec![
                DiscoveredModel {
                    id: "openai-codex/gpt-6.2-sol".to_string(),
                    label: None,
                    provider: Some("openai-codex".to_string()),
                    tier: DiscoveredModelTier::Sota,
                    source: DiscoveredModelSource::Detected,
                    supported_efforts: None,
                    default_effort: None,
                    intelligence: None,
                    cost: None,
                    context_window: None,
                    is_free: None,
                    is_legacy: None,
                    priority: None,
                    effort_locked: None,
                    effort_variants: None,
                },
                DiscoveredModel {
                    id: "anthropic/claude-opus-5-5".to_string(),
                    label: None,
                    provider: Some("anthropic".to_string()),
                    tier: DiscoveredModelTier::Sota,
                    source: DiscoveredModelSource::Detected,
                    supported_efforts: None,
                    default_effort: None,
                    intelligence: None,
                    cost: None,
                    context_window: None,
                    is_free: None,
                    is_legacy: None,
                    priority: None,
                    effort_locked: None,
                    effort_variants: None,
                },
                DiscoveredModel {
                    id: "deepseek/deepseek-v4-pro".to_string(),
                    label: None,
                    provider: Some("deepseek".to_string()),
                    tier: DiscoveredModelTier::Sota,
                    source: DiscoveredModelSource::Detected,
                    supported_efforts: None,
                    default_effort: None,
                    intelligence: None,
                    cost: None,
                    context_window: None,
                    is_free: None,
                    is_legacy: None,
                    priority: None,
                    effort_locked: None,
                    effort_variants: None,
                },
                DiscoveredModel {
                    id: "openrouter/auto".to_string(),
                    label: None,
                    provider: None,
                    tier: DiscoveredModelTier::Balanced,
                    source: DiscoveredModelSource::Detected,
                    supported_efforts: None,
                    default_effort: None,
                    intelligence: None,
                    cost: None,
                    context_window: None,
                    is_free: Some(true),
                    is_legacy: None,
                    priority: None,
                    effort_locked: None,
                    effort_variants: None,
                },
            ],
        },
    ]
}

// =============================================================================
// 1. Registry CRUD, Preferences, Daemon Info & Directory Browser
// =============================================================================

#[test]
fn registry_crud_preferences_daemon_and_browser_parity() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let proj_a = tmp.path().join("repo-alpha");
    let proj_b = tmp.path().join("repo-beta");
    let non_git = tmp.path().join("plain-dir");
    fs::create_dir_all(proj_a.join(".git")).unwrap();
    fs::create_dir_all(proj_b.join(".git")).unwrap();
    fs::create_dir_all(&non_git).unwrap();

    // Default hub config when missing
    let initial = read_hub_config_in_hub(&hub_dir);
    assert_eq!(initial.schema_version, 1);
    assert!(initial.projects.is_empty());
    assert_eq!(initial.active_project_id, None);

    // Register projects & infer name from .mangosteen/project.json
    fs::create_dir_all(proj_a.join(".mangosteen")).unwrap();
    fs::write(
        proj_a.join(".mangosteen/project.json"),
        r#"{"name":"Alpha Studio"}"#,
    )
    .unwrap();
    let reg_a =
        register_hub_project_in_hub(&hub_dir, &proj_a, RegisterHubProjectOptions::default())
            .unwrap();
    assert_eq!(reg_a.project.name, "Alpha Studio");
    assert_eq!(
        reg_a.config.active_project_id.as_deref(),
        Some(reg_a.project.id.as_str())
    );
    assert!(find_hub_project_by_root_in_hub(&hub_dir, &proj_a.to_string_lossy()).is_some());

    let reg_b = register_hub_project_in_hub(
        &hub_dir,
        &proj_b,
        RegisterHubProjectOptions {
            name: Some("Beta Repo".to_string()),
            activate: Some(false),
        },
    )
    .unwrap();
    assert_eq!(reg_b.config.projects.len(), 2);
    assert_eq!(
        reg_b.config.active_project_id.as_deref(),
        Some(reg_a.project.id.as_str())
    );

    // Reject registering general workspace as normal project
    let general_dir = hub_dir.join("general");
    fs::create_dir_all(&general_dir).unwrap();
    let err =
        register_hub_project_in_hub(&hub_dir, &general_dir, RegisterHubProjectOptions::default())
            .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::InvalidInput);

    // Update project name, pin, and duplicate-root rejection
    let updated = update_hub_project_in_hub(
        &hub_dir,
        &reg_b.project.id,
        UpdateHubProjectPatch {
            name: Some("Beta Renamed".to_string()),
            root: None,
            pinned: Some(true),
        },
    )
    .unwrap();
    assert_eq!(updated.project.name, "Beta Renamed");
    assert_eq!(updated.project.pinned, Some(true));

    let dup_err = update_hub_project_in_hub(
        &hub_dir,
        &reg_b.project.id,
        UpdateHubProjectPatch {
            name: None,
            root: Some(proj_a.to_string_lossy().into_owned()),
            pinned: None,
        },
    )
    .unwrap_err();
    assert_eq!(dup_err.code, MangosteenErrorCode::InvalidInput);
    assert_eq!(
        dup_err
            .details
            .as_ref()
            .and_then(|d| d.get("messageKey"))
            .and_then(Value::as_str),
        Some("projectManage.errDuplicatePath")
    );

    // Sync project name by root
    assert!(sync_hub_project_name_by_root_in_hub(
        &hub_dir,
        &proj_a,
        "Alpha Synced"
    ));
    assert!(!sync_hub_project_name_by_root_in_hub(
        &hub_dir,
        &proj_a,
        "Alpha Synced"
    ));

    // Active project switching: local, general, remote, clear node
    let switched = set_active_hub_project_in_hub(&hub_dir, &reg_b.project.id).unwrap();
    assert_eq!(
        switched.config.active_project_id.as_deref(),
        Some(reg_b.project.id.as_str())
    );
    let gen_cfg = set_active_general_workspace_in_hub(&hub_dir).unwrap();
    assert_eq!(
        gen_cfg.active_project_id.as_deref(),
        Some(GENERAL_WORKSPACE_ID)
    );
    let rem_cfg = set_active_remote_project_in_hub(&hub_dir, "node-1::proj-9").unwrap();
    assert_eq!(rem_cfg.active_project_id.as_deref(), Some("node-1::proj-9"));
    assert!(set_active_remote_project_in_hub(&hub_dir, "local::proj").is_err());
    let cleared = clear_active_project_for_node_in_hub(&hub_dir, "node-1").unwrap();
    assert_ne!(cleared.active_project_id.as_deref(), Some("node-1::proj-9"));

    // Preferences persistence (modelVisibility, notifications, terminal, outputLanguage)
    let mut vis_map = HashMap::new();
    vis_map.insert(
        HarnessId::Agy,
        HarnessVisibilityRule {
            disabled: Some(true),
            ..Default::default()
        },
    );
    let pref_cfg = update_hub_preferences_in_hub(
        &hub_dir,
        UpdateHubPreferencesPatch {
            output_language: Some(OutputLanguage::ZhCn),
            model_visibility: Some(Some(HubModelVisibilityConfig {
                harnesses: Some(vis_map),
            })),
            notifications: Some(Some(HubNotificationsConfig {
                webhook_enabled: Some(true),
                webhook_url: Some("https://example.com/hook".to_string()),
                public_base_url: Some("http://127.0.0.1:4318/".to_string()),
            })),
            terminal: Some(Some(HubTerminalConfig {
                allow_remote: Some(true),
            })),
        },
    )
    .unwrap();
    assert_eq!(pref_cfg.output_language, Some(OutputLanguage::ZhCn));
    assert_eq!(
        pref_cfg
            .notifications
            .as_ref()
            .and_then(|n| n.public_base_url.as_deref()),
        Some("http://127.0.0.1:4318")
    );
    assert_eq!(
        pref_cfg.terminal.as_ref().and_then(|t| t.allow_remote),
        Some(true)
    );
    assert!(pref_cfg.model_visibility.is_some());

    // Clearing modelVisibility
    let cleared_vis = update_hub_preferences_in_hub(
        &hub_dir,
        UpdateHubPreferencesPatch {
            model_visibility: Some(None),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(cleared_vis.model_visibility.is_none());

    // Feishu validation
    let bad_feishu = update_hub_feishu_config_in_hub(
        &hub_dir,
        &HubFeishuConfig {
            enabled: Some(true),
            app_id: Some("bad_id".to_string()),
            open_id: None,
            default_project_id: None,
        },
    );
    assert!(bad_feishu.is_err());
    let ok_feishu = update_hub_feishu_config_in_hub(
        &hub_dir,
        &HubFeishuConfig {
            enabled: Some(true),
            app_id: Some("cli_abc123456".to_string()),
            open_id: Some("ou_xyz987654".to_string()),
            default_project_id: Some(GENERAL_WORKSPACE_ID.to_string()),
        },
    )
    .unwrap();
    assert_eq!(
        ok_feishu.feishu.as_ref().and_then(|f| f.app_id.as_deref()),
        Some("cli_abc123456")
    );

    // Daemon info write/read/PID-guarded remove
    let daemon = DaemonInfo {
        pid: 424242,
        port: 4318,
        hostname: "127.0.0.1".to_string(),
        url: "http://127.0.0.1:4318".to_string(),
        started_at: now_ms(),
        version: "0.7.0".to_string(),
        managed_service: None,
    };
    write_daemon_info_in_hub(&hub_dir, &daemon).unwrap();
    assert_eq!(read_daemon_info_in_hub(&hub_dir), Some(daemon));
    remove_daemon_info_in_hub(&hub_dir, Some(111111));
    assert!(read_daemon_info_in_hub(&hub_dir).is_some());
    remove_daemon_info_in_hub(&hub_dir, Some(424242));
    assert!(read_daemon_info_in_hub(&hub_dir).is_none());

    // Remove project
    let after_rm = remove_hub_project_in_hub(&hub_dir, &reg_a.project.id).unwrap();
    assert_eq!(after_rm.projects.len(), 1);

    // Auto-registrable & browser
    assert!(is_auto_registrable_project_root(&proj_a).unwrap());
    assert!(!is_auto_registrable_project_root(&non_git).unwrap());
    assert_eq!(list_filesystem_roots_with("linux", |_| true), vec!["/"]);
    assert_eq!(
        list_filesystem_roots_with("win32", |p| p == "C:\\" || p == "D:\\"),
        vec!["C:\\", "D:\\"]
    );
    let browsed = browse_directory(Some(&tmp.path().to_string_lossy())).unwrap();
    // Git repos sort before plain directories
    let git_names: Vec<&str> = browsed
        .entries
        .iter()
        .filter(|e| e.is_git_repo)
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(git_names, vec!["repo-alpha", "repo-beta"]);
    assert!(browsed.entries[0].is_git_repo);
}

// =============================================================================
// 2. Pricing & Telemetry
// =============================================================================

#[test]
fn pricing_quota_pool_cost_and_telemetry_parity() {
    // Quota pool fail-closed to API unless positively verified
    let codex_api = resolve_quota_pool("codex", "gpt-6.2-sol", ResolveQuotaPoolOptions::default());
    assert_eq!(codex_api.quota_pool, "openai-codex");
    assert_eq!(codex_api.billing_mode, RunBillingMode::Api);

    let codex_sub = resolve_quota_pool(
        "codex",
        "gpt-6.2-sol",
        ResolveQuotaPoolOptions {
            detected_billing_mode: Some(RunBillingMode::Subscription),
            ..Default::default()
        },
    );
    assert_eq!(codex_sub.billing_mode, RunBillingMode::Subscription);

    let free_pool = resolve_quota_pool(
        "acp",
        "openrouter/llama-free",
        ResolveQuotaPoolOptions::default(),
    );
    assert_eq!(free_pool.quota_pool, "openrouter");
    assert_eq!(free_pool.billing_mode, RunBillingMode::Free);

    // Builtin model spec (e.g. gemini-4-neon)
    let neon = resolve_model_spec("agy", "gemini-4-neon", &[], None);
    assert_eq!(neon.source, ModelPriceSource::Builtin);
    assert!(neon.input > 0.0 && neon.output > 0.0);

    // Override takes precedence
    let mut overrides = BTreeMap::new();
    overrides.insert(
        "openai-codex::gpt-6.2-sol".to_string(),
        ModelPriceOverride {
            input: 10.0,
            output: 20.0,
            cache_read: Some(1.0),
            cache_write: None,
            context_window: Some(500_000),
        },
    );
    let obs = HubObservabilityConfig {
        billing_overrides: None,
        pricing_overrides: Some(overrides),
    };
    let custom_spec = resolve_model_spec("codex", "gpt-6.2-sol", &[], Some(&obs));
    assert_eq!(custom_spec.source, ModelPriceSource::Override);
    assert_eq!(custom_spec.input, 10.0);
    assert_eq!(custom_spec.cache_write, 12.5);

    // Cost computation (API vs Subscription vs Free)
    let usage = RunTokenUsage {
        input_tokens: 1_500_000,
        uncached_input_tokens: 1_000_000,
        cache_read_tokens: 500_000,
        cache_write_tokens: 0,
        output_tokens: 100_000,
        reasoning_tokens: 0,
        total_tokens: 1_600_000,
    };
    let api_cost = compute_run_cost(
        Some(&usage),
        &custom_spec,
        RunBillingMode::Api,
        "openai-codex",
        None,
    );
    assert_eq!(api_cost.cost_source, RunCostSource::Estimated);
    assert!((api_cost.api_cost_usd - 12.5).abs() < 1e-6);
    assert!((api_cost.equivalent_cost_usd - 12.5).abs() < 1e-6);

    let sub_cost = compute_run_cost(
        Some(&usage),
        &custom_spec,
        RunBillingMode::Subscription,
        "openai-codex",
        None,
    );
    assert_eq!(sub_cost.api_cost_usd, 0.0);
    assert!((sub_cost.equivalent_cost_usd - 12.5).abs() < 1e-6);

    let free_cost = compute_run_cost(
        Some(&usage),
        &custom_spec,
        RunBillingMode::Free,
        "openrouter",
        None,
    );
    assert_eq!(free_cost.cost_source, RunCostSource::Free);
    assert_eq!(free_cost.equivalent_cost_usd, 0.0);

    // CJK-aware token estimation
    assert_eq!(estimate_tokens(""), 0);
    assert!(estimate_tokens("你好世界测试") > estimate_tokens("hello!"));

    // Telemetry cooldown lifecycle
    clear_model_cooldown(None, None);
    let t0 = 1_700_000_000_000i64;
    let snap = record_model_run_outcome(&ModelRunOutcomeInput {
        harness: "codex".to_string(),
        model: "gpt-6.2-sol".to_string(),
        action: AgentAction::Turn,
        status: RunStatus::Failed,
        duration_ms: 500,
        quota_pool: None,
        rate_limited: true,
        timed_out: false,
        model_fallback: false,
        model_unavailable: false,
        cooldown_ms: Some(60_000),
        now: Some(t0),
        tokens: None,
        input_tokens: None,
        cache_read_tokens: None,
        api_cost_usd: None,
        equivalent_cost_usd: None,
        tool_calls: None,
    });
    assert_eq!(
        snap.cooldowns.get("codex::gpt-6.2-sol"),
        Some(&(t0 + 60_000))
    );
    assert_eq!(
        snap.pool_cooldowns.get("openai-codex"),
        Some(&(t0 + 60_000))
    );

    let active = summarize_telemetry(Some(t0 + 30_000));
    assert_eq!(active.active_cooldowns.len(), 1);
    assert!(active.pool_cooldowns.contains_key("openai-codex"));

    // Succeeded clears both model & pool cooldown
    record_model_run_outcome(&ModelRunOutcomeInput {
        harness: "codex".to_string(),
        model: "gpt-6.2-sol".to_string(),
        action: AgentAction::Turn,
        status: RunStatus::Succeeded,
        duration_ms: 400,
        quota_pool: None,
        rate_limited: false,
        timed_out: false,
        model_fallback: false,
        model_unavailable: false,
        cooldown_ms: None,
        now: Some(t0 + 35_000),
        tokens: None,
        input_tokens: None,
        cache_read_tokens: None,
        api_cost_usd: None,
        equivalent_cost_usd: None,
        tool_calls: None,
    });
    let cleared = summarize_telemetry(Some(t0 + 35_000));
    assert!(cleared.active_cooldowns.is_empty());
    assert!(cleared.pool_cooldowns.is_empty());
}

// =============================================================================
// 3. Model Visibility, Routing & Harness Cmd Helpers
// =============================================================================

#[test]
fn model_visibility_routing_and_harness_cmd_parity() {
    // Normalization strips no-op entries & keeps explicit empty allowlist
    assert!(normalize_model_visibility_config_value(&json!({})).is_none());
    assert!(
        normalize_model_visibility_config_value(&json!({
            "harnesses": {
                "codex": { "disabled": false, "mode": "all", "allowedModels": ["ignored"] },
                "unknown": { "disabled": true }
            }
        }))
        .is_none()
    );

    let norm = normalize_model_visibility_config_value(&json!({
        "harnesses": {
            "codex": { "mode": "allowlist", "allowedModels": [] },
            "acp": { "disabledProviders": ["deepseek", " deepseek ", ""], "mode": "allowlist", "allowedModels": ["anthropic/claude-opus-5-5"] },
            "agy": { "disabled": true }
        }
    }))
    .unwrap();
    let harnesses_map = norm.harnesses.as_ref().unwrap();
    assert_eq!(
        harnesses_map
            .get(&HarnessId::Codex)
            .unwrap()
            .allowed_models
            .as_deref(),
        Some(&[][..])
    );
    assert_eq!(
        harnesses_map
            .get(&HarnessId::Acp)
            .unwrap()
            .disabled_providers
            .as_deref(),
        Some(&["deepseek".to_string()][..])
    );

    // Order-insensitive equality
    let a = normalize_model_visibility_config_value(&json!({
        "harnesses": { "acp": { "mode": "allowlist", "allowedModels": ["b", "a"] } }
    }));
    let b = normalize_model_visibility_config_value(&json!({
        "harnesses": { "acp": { "mode": "allowlist", "allowedModels": ["a", "b"] } }
    }));
    assert!(are_model_visibility_configs_equal(a.as_ref(), b.as_ref()));

    // Sub-provider resolution
    assert_eq!(
        resolve_model_sub_provider("openai-codex/gpt-6.2-sol", Some("openai-codex:oauth")),
        Some("openai-codex".to_string())
    );
    assert_eq!(
        resolve_model_sub_provider("openrouter/auto", None),
        Some("openrouter".to_string())
    );
    assert_eq!(resolve_model_sub_provider("gpt-6.2-sol", None), None);

    let harnesses = sample_harnesses();
    assert_eq!(
        collect_harness_sub_providers(&harnesses[2].models, None),
        vec!["openai-codex", "anthropic", "deepseek", "openrouter"]
    );

    let visibility = normalize_model_visibility_config_value(&json!({
        "harnesses": {
            "codex": { "mode": "allowlist", "allowedModels": ["gpt-6.2-sol"] },
            "agy": { "disabled": true },
            "acp": { "disabledProviders": ["deepseek", "openrouter"] }
        }
    }))
    .unwrap();
    assert_eq!(
        get_model_visibility_status(Some(&visibility), HarnessId::Agy, "gemini-4-argon", None),
        ModelVisibilityStatus::HarnessDisabled
    );
    assert_eq!(
        get_model_visibility_status(
            Some(&visibility),
            HarnessId::Acp,
            "deepseek/deepseek-v4-pro",
            Some("deepseek")
        ),
        ModelVisibilityStatus::ProviderDisabled
    );
    assert_eq!(
        get_model_visibility_status(Some(&visibility), HarnessId::Codex, "gpt-6.1-terra", None),
        ModelVisibilityStatus::ModelHidden
    );
    assert!(is_model_visible(
        Some(&visibility),
        HarnessId::Codex,
        "gpt-6.2-sol",
        None
    ));
    assert_eq!(
        get_visible_models_for_harness(&harnesses[0], Some(&visibility)).len(),
        1
    );
    assert_eq!(
        get_visible_models_for_harness(&harnesses[1], Some(&visibility)).len(),
        0
    );
    assert_eq!(
        get_visible_models_for_harness(&harnesses[2], Some(&visibility)).len(),
        2
    );
    let counts = count_visible_models(&harnesses, Some(&visibility), true);
    assert_eq!(counts.visible, 3);
    assert_eq!(counts.total, 8);

    // Routing: AGY variant reverse-lookup, clamping, bucket keys, conversation target
    let resolved = resolve_target_variant(
        &ModelTarget {
            harness: HarnessId::Agy,
            model: "gemini-4-argon-low".to_string(),
            reasoning_effort: None,
        },
        &harnesses,
    );
    assert_eq!(resolved.model, "gemini-4-argon");
    assert_eq!(resolved.reasoning_effort, Some(ReasoningEffort::Low));

    let clamped =
        clamp_effort_to_model(Some(ReasoningEffort::Ultra), Some(&harnesses[0].models[0]));
    assert_eq!(clamped, Some(ReasoningEffort::High));

    let agy_var = resolve_agy_variant(
        "gemini-4-argon",
        Some(ReasoningEffort::High),
        Some(&harnesses[1].models[0]),
    );
    assert_eq!(agy_var.model, "gemini-4-argon-high");
    assert_eq!(agy_var.reasoning_effort, Some(ReasoningEffort::High));

    assert_eq!(
        resolve_runtime_identity("acp", "claude-code/sonnet"),
        "acp::claude-code"
    );
    assert_eq!(
        resolve_session_runtime_bucket("acp", "proxy/anthropic/claude-4"),
        "acp::proxy::anthropic"
    );
    let keys = provider_session_bucket_keys(
        ProviderSessionScope::Lead,
        &ModelTarget {
            harness: HarnessId::Agy,
            model: "gemini-4-argon".to_string(),
            reasoning_effort: Some(ReasoningEffort::High),
        },
        &harnesses,
    );
    assert_eq!(
        keys,
        vec![
            "lead::agy",
            "lead::agy::gemini-4-argon",
            "lead::agy::gemini-4-argon-high"
        ]
    );

    // Soft-disable: new task skips disabled harness, historical run still resolves to prior model
    let vis2 = normalize_model_visibility_config_value(&json!({
        "harnesses": {
            "codex": { "disabled": true },
            "agy": { "mode": "allowlist", "allowedModels": ["claude-opus-5-5"] }
        }
    }))
    .unwrap();
    assert_eq!(
        pick_default_visible_model(&harnesses[1], Some(&vis2)).as_deref(),
        Some("claude-opus-5-5")
    );
    let fresh_target = resolve_conversation_target(&harnesses, &[], Some(&vis2));
    assert_eq!(fresh_target.harness, HarnessId::Agy);
    assert_eq!(fresh_target.model, "claude-opus-5-5");

    let prior_run: AgentRunRecord = serde_json::from_value(json!({
        "id": "run-1",
        "taskId": "task-1",
        "action": "turn",
        "harness": "codex",
        "model": "gpt-6.2-sol",
        "status": "succeeded",
        "startedAt": 1,
        "endedAt": 2,
        "durationMs": 1,
        "exitCode": 0,
        "logPath": "runs/run-1.log"
    }))
    .unwrap();
    let resumed_target = resolve_conversation_target(&harnesses, &[prior_run], Some(&vis2));
    assert_eq!(resumed_target.harness, HarnessId::Codex);
    assert_eq!(resumed_target.model, "gpt-6.2-sol");

    // Pick eligible target & block reason
    let current = ModelTarget {
        harness: HarnessId::Codex,
        model: "gpt-6.2-sol".to_string(),
        reasoning_effort: None,
    };
    let fallback = pick_eligible_target(&PickEligibleTargetInput {
        current: Some(&current),
        harnesses: &harnesses,
        ..Default::default()
    })
    .unwrap();
    assert_eq!(fallback.harness, HarnessId::Agy);
    assert!(target_block_reason(&current, &harnesses, Some(&vis2), false).is_some());

    // Rate limit, quota & recovery hint
    assert_eq!(
        classify_rate_limit_or_quota_error("HTTP 429 Too Many Requests", Some(1)),
        Some(RateLimitOrQuotaKind::RateLimit)
    );
    assert_eq!(
        classify_rate_limit_or_quota_error("insufficient_quota", Some(1)),
        Some(RateLimitOrQuotaKind::QuotaExhausted)
    );
    assert_eq!(classify_rate_limit_or_quota_error("429", Some(0)), None);
    let hint = recovery_hint(
        "retry-after: 12s",
        Some(RateLimitOrQuotaKind::RateLimit),
        1000,
    )
    .unwrap();
    assert_eq!(hint.cooldown_ms, Some(12_000));
    let auth_hint = recovery_hint("HTTP 401 unauthorized", None, 1000).unwrap();
    assert!(auth_hint.message.contains("认证失败"));

    // harness_cmd timeouts, TTL & session expiry classification
    let t_plan = resolve_run_timeouts(AgentAction::Plan, RunTimeoutOverrides::default());
    assert_eq!(t_plan.idle_timeout_ms, 10 * 60_000);
    assert_eq!(t_plan.max_duration_ms, 60 * 60_000);
    let t_clamped = resolve_run_timeouts(
        AgentAction::Turn,
        RunTimeoutOverrides {
            timeout_ms: Some(5_000.0),
            idle_timeout_ms: Some(20_000.0),
        },
    );
    assert_eq!(t_clamped.idle_timeout_ms, 5_000);
    assert_eq!(t_clamped.max_duration_ms, 5_000);
    assert_eq!(resolve_elicitation_ttl_ms(Some("120")), 120);
    assert_eq!(
        resolve_elicitation_ttl_ms(Some("10")),
        DEFAULT_ELICITATION_TTL_MS
    );

    assert!(is_session_expired_rpc_error("thread not found", None));
    assert!(is_session_expired_rpc_error("anything", Some(-32601)));
    assert!(!is_session_expired_rpc_error(
        "request timed out",
        Some(-32601)
    ));
    assert!(!is_session_expired_rpc_error("rate_limit exceeded", None));
}

// =============================================================================
// 4. Slash Commands, Discovery, Capabilities & HarnessCatalog
// =============================================================================

#[tokio::test]
async fn slash_commands_discovery_and_catalog_parity() {
    // Slash command filtering & matching
    let raw_cmds = vec![
        RawHarnessSlashCommand {
            name: Some("/goal".into()),
            description: Some("Run until done".into()),
            ..Default::default()
        },
        RawHarnessSlashCommand {
            name: Some("GOAL".into()),
            description: Some("Dup".into()),
            ..Default::default()
        },
        RawHarnessSlashCommand {
            name: Some("plan".into()),
            description: Some("Core".into()),
            ..Default::default()
        },
        RawHarnessSlashCommand {
            name: Some("compact".into()),
            description: Some("Core".into()),
            ..Default::default()
        },
        RawHarnessSlashCommand {
            name: Some("review".into()),
            description: Some("Core".into()),
            ..Default::default()
        },
        RawHarnessSlashCommand {
            name: Some("check".into()),
            description: Some("Core".into()),
            ..Default::default()
        },
        RawHarnessSlashCommand {
            name: Some("swarm".into()),
            description: Some("Swarm".into()),
            ..Default::default()
        },
        RawHarnessSlashCommand {
            name: Some("schedule".into()),
            description: Some("Schedule".into()),
            ..Default::default()
        },
        RawHarnessSlashCommand {
            name: Some("usage".into()),
            description: Some("Usage".into()),
            ..Default::default()
        },
        RawHarnessSlashCommand {
            name: Some("grill-me".into()),
            description: Some("Ask".into()),
            input_hint: Some("<topic>".into()),
            ..Default::default()
        },
        RawHarnessSlashCommand {
            name: Some("invalid space".into()),
            description: Some("Bad".into()),
            ..Default::default()
        },
    ];
    let filtered = filter_harness_slash_commands(
        HarnessId::Agy,
        &raw_cmds,
        HarnessSlashCommandSource::Runtime,
    );
    let names: Vec<&str> = filtered.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["goal", "swarm", "schedule", "usage", "grill-me"]
    );
    assert_eq!(filtered[4].input_hint.as_deref(), Some("<topic>"));

    let builtins = agy_builtin_slash_commands();
    let m_goal = match_native_harness_slash_command("/goal ship it", Some(&builtins)).unwrap();
    assert_eq!(m_goal.command, "goal");
    assert!(!m_goal.is_no_arg_command);
    let m_usage = match_native_harness_slash_command("  /usage  ", Some(&builtins)).unwrap();
    assert!(m_usage.is_no_arg_command);
    assert!(match_native_harness_slash_command("/plan spec", Some(&builtins)).is_none());

    // Capabilities & vendor inference
    assert_eq!(
        classify_tier("codex-auto-review"),
        DiscoveredModelTier::Review
    );
    assert_eq!(classify_tier("gemini-3.8-flash"), DiscoveredModelTier::Fast);
    assert_eq!(classify_tier("claude-opus-5-5"), DiscoveredModelTier::Sota);
    assert_eq!(
        infer_vendor_model_effort_spec("claude-3-5-sonnet", None)
            .unwrap()
            .supported_efforts,
        Vec::<ReasoningEffort>::new()
    );
    assert_eq!(
        infer_vendor_model_effort_spec("claude-opus-4-6", None)
            .unwrap()
            .supported_efforts
            .len(),
        5
    );
    assert_eq!(
        infer_vendor_model_effort_spec("gemini-2.0-flash", None)
            .unwrap()
            .supported_efforts,
        Vec::<ReasoningEffort>::new()
    );
    assert!(
        !infer_vendor_model_effort_spec("gemini-2.0-flash-thinking-exp", None)
            .unwrap()
            .supported_efforts
            .is_empty()
    );
    assert_eq!(
        infer_vendor_model_effort_spec("deepseek-chat", None)
            .unwrap()
            .supported_efforts,
        Vec::<ReasoningEffort>::new()
    );
    assert!(
        !infer_vendor_model_effort_spec("deepseek-v3-reasoner", None)
            .unwrap()
            .supported_efforts
            .is_empty()
    );

    let custom_eff = resolve_custom_acp_model_effort(&ResolveCustomAcpModelEffortInput {
        bare_model: "fixed",
        agent_id: "my-acp",
        model_override: Some(CustomAcpEffortOverride {
            supported_efforts: None,
            default_effort: Some(ReasoningEffort::High),
            effort_locked: Some(true),
        }),
        agent_defaults: None,
        cap_index: None,
    });
    assert_eq!(custom_eff.effort_locked, Some(true));
    assert_eq!(custom_eff.supported_efforts, vec![ReasoningEffort::High]);

    // AGY output parsing & family normalization
    let agy_raw = parse_agy_cli_output(
        "\x1b[32mgemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n\
         gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n\
         gpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n",
    );
    let agy_norm = normalize_agy_models(agy_raw);
    assert_eq!(agy_norm.len(), 2);
    assert_eq!(agy_norm[0].id, "gemini-4-hydrogen");
    assert_eq!(agy_norm[0].default_effort, Some(ReasoningEffort::High));
    assert_eq!(agy_norm[1].effort_locked, Some(true));

    // Codex models_cache.json + billing mode detection (fail-closed)
    let tmp = TempDir::new().unwrap();
    let home = tmp.path().join("home");
    let hub = tmp.path().join("hub");
    let bin = tmp.path().join("bin");
    fs::create_dir_all(home.join(".codex")).unwrap();
    fs::create_dir_all(home.join(".gemini")).unwrap();
    fs::create_dir_all(&hub).unwrap();
    fs::create_dir_all(&bin).unwrap();

    fs::write(
        home.join(".codex/models_cache.json"),
        json!({
            "models": [
                {
                    "slug": "gpt-5.4",
                    "supported_reasoning_levels": [{"effort":"low"},{"effort":"high"}],
                    "default_reasoning_level": "high"
                },
                {
                    "slug": "gpt-4o-plain",
                    "supported_reasoning_levels": []
                }
            ]
        })
        .to_string(),
    )
    .unwrap();
    let parsed_codex = parse_codex_models(&home);
    assert!(parsed_codex.from_cache);
    assert_eq!(
        parsed_codex
            .models
            .iter()
            .find(|m| m.id == "gpt-4o-plain")
            .unwrap()
            .supported_efforts
            .as_deref(),
        Some(&[][..])
    );

    let clean_env = HashMap::from([("HOME".to_string(), home.to_string_lossy().into_owned())]);
    assert_eq!(
        detect_codex_billing_mode(&home, Some(&clean_env)),
        RunBillingMode::Api
    );
    assert_eq!(
        detect_agy_billing_mode(&home, Some(&clean_env)),
        RunBillingMode::Api
    );

    fs::write(
        home.join(".codex/auth.json"),
        r#"{"auth_mode":"chatgpt","OPENAI_API_KEY":null}"#,
    )
    .unwrap();
    assert_eq!(
        detect_codex_billing_mode(&home, Some(&clean_env)),
        RunBillingMode::Subscription
    );
    let mut env_with_key = clean_env.clone();
    env_with_key.insert("OPENAI_API_KEY".to_string(), "sk-test".to_string());
    assert_eq!(
        detect_codex_billing_mode(&home, Some(&env_with_key)),
        RunBillingMode::Api
    );

    fs::write(
        home.join(".gemini/settings.json"),
        r#"{"security":{"auth":{"selectedType":"oauth-personal"}}}"#,
    )
    .unwrap();
    assert_eq!(
        detect_agy_billing_mode(&home, Some(&clean_env)),
        RunBillingMode::Subscription
    );

    // Durable discovery snapshot & HarnessCatalog disabled-skip + check_now + runtime slash commands
    let fake_agy = bin.join("agy");
    fs::write(&fake_agy, "#!/bin/sh\nexit 0\n").unwrap();
    let fake_agy_str = fake_agy.to_string_lossy().into_owned();
    let probed_count = Arc::new(AtomicUsize::new(0));
    let probed_count_cb = Arc::clone(&probed_count);

    let deps = ProbeDependencies {
        home_dir: Some(home.clone()),
        hub_dir: Some(Some(hub.clone())),
        which: Some(Arc::new(move |id: &str| {
            (id == "agy").then(|| fake_agy_str.clone())
        })),
        run_cmd: Some(Arc::new(move |_cmd, _args, _timeout| {
            let c = Arc::clone(&probed_count_cb);
            Box::pin(async move {
                c.fetch_add(1, Ordering::SeqCst);
                (0, "gemini-fixture-cli\tFixture CLI Model\n".to_string())
            })
        })),
        cancel: None,
    };

    let discovered = discover_harnesses(deps.clone()).await;
    let agy_info = discovered.iter().find(|h| h.id == HarnessId::Agy).unwrap();
    assert_eq!(agy_info.models[0].id, "gemini-fixture-cli");
    assert_eq!(agy_info.models[0].source, DiscoveredModelSource::Detected);
    assert!(harnesses_snapshot_path(Some(&hub)).exists());

    // Quick discovery consumes the same durable snapshot
    let quick = discover_harnesses_quick(deps.clone());
    assert_eq!(
        quick
            .iter()
            .find(|h| h.id == HarnessId::Agy)
            .unwrap()
            .default_model
            .as_deref(),
        Some("gemini-fixture-cli")
    );

    // HarnessCatalog slash command updates & custom ACP dynamic model merge
    let changes = Arc::new(AtomicUsize::new(0));
    let changes_cb = Arc::clone(&changes);
    let catalog = HarnessCatalog::new(HarnessCatalogOptions {
        initial_harnesses: Some(sample_harnesses()),
        harness_probe: None,
        discovery_deps: None,
        is_harness_disabled: None,
        on_change: Arc::new(move || {
            changes_cb.fetch_add(1, Ordering::SeqCst);
        }),
    });
    // AGY gets builtin slash commands on cold start
    let snap0 = catalog.snapshot();
    assert!(
        snap0
            .iter()
            .find(|h| h.id == HarnessId::Agy)
            .unwrap()
            .slash_commands
            .as_ref()
            .unwrap()
            .iter()
            .any(|c| c.name == "goal")
    );
    assert!(catalog.supports_native_compact("agy", HarnessId::Agy));

    catalog.update_slash_commands(
        HarnessId::Agy,
        &[
            RawHarnessSlashCommand {
                name: Some("goal".into()),
                description: Some("Live goal".into()),
                ..Default::default()
            },
            RawHarnessSlashCommand {
                name: Some("compact".into()),
                description: Some("Core".into()),
                ..Default::default()
            },
        ],
        None,
    );
    assert_eq!(changes.load(Ordering::SeqCst), 1);
    // Identical update is idempotent
    catalog.update_slash_commands(
        HarnessId::Agy,
        &[RawHarnessSlashCommand {
            name: Some("goal".into()),
            description: Some("Live goal".into()),
            ..Default::default()
        }],
        None,
    );
    assert_eq!(changes.load(Ordering::SeqCst), 1);

    // Dynamic Custom ACP model merge
    catalog.update_discovered_custom_acp_models(
        "my-acp",
        &[DiscoveredCustomAcpModel {
            id: "claude-opus-4-6".to_string(),
            label: Some("Claude Opus 4.6".to_string()),
        }],
    );
    let acp_after = catalog
        .snapshot()
        .into_iter()
        .find(|h| h.id == HarnessId::Acp)
        .unwrap();
    assert!(
        acp_after
            .models
            .iter()
            .any(|m| m.id == "my-acp/claude-opus-4-6")
    );
    catalog.stop();
}

// =============================================================================
// 5. ACP Config & MCP Config (Persistence, Sanitization, Live Probes)
// =============================================================================

#[tokio::test]
async fn acp_config_validation_sanitization_and_live_probe_parity() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");

    let empty = read_acp_config_file(Some(&hub_dir)).unwrap();
    assert!(empty.agents.is_empty());

    let saved = upsert_custom_acp_agent(
        &json!({
            "id": "my-agent",
            "name": "My ACP Agent",
            "command": "sh",
            "args": ["-c", "echo hi"],
            "env": { "SECRET_API_KEY": "sk-never-expose-123" },
            "models": ["claude-4", "gpt-5"],
            "defaultModel": "claude-4",
            "supportedEfforts": ["low", "medium", "high"],
            "defaultEffort": "medium",
            "modelEfforts": {
                "claude-4": { "supportedEfforts": ["low", "high"], "defaultEffort": "high" }
            }
        }),
        Some(&hub_dir),
    )
    .unwrap();
    assert_eq!(saved.agents.len(), 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(acp_config_path(Some(&hub_dir)))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    let sanitized = sanitize_custom_acp_agent(&saved.agents[0]);
    assert_eq!(sanitized.env_keys, vec!["SECRET_API_KEY"]);
    assert!(
        !serde_json::to_string(&sanitized)
            .unwrap()
            .contains("sk-never-expose-123")
    );

    let del = delete_custom_acp_agent("my-agent", Some(&hub_dir)).unwrap();
    assert!(del.removed);
    assert!(
        read_acp_config_file(Some(&hub_dir))
            .unwrap()
            .agents
            .is_empty()
    );

    // Fail-closed corrupt JSON & duplicate IDs
    fs::write(acp_config_path(Some(&hub_dir)), "{not json").unwrap();
    assert_eq!(
        read_acp_config_file(Some(&hub_dir)).unwrap_err().code,
        MangosteenErrorCode::CorruptRecord
    );
    match try_read_acp_config_status(Some(&hub_dir)) {
        AcpConfigStatus::Err { message_key, .. } => assert_eq!(message_key, "acp.errConfigCorrupt"),
        AcpConfigStatus::Ok { .. } => panic!("expected corrupt status"),
    }

    let dup_err = write_acp_config_file(
        &AcpConfigFile {
            schema_version: 1,
            agents: vec![
                CustomAcpAgentConfig {
                    id: "dup".into(),
                    name: "A".into(),
                    command: "/bin/echo".into(),
                    args: None,
                    env: None,
                    models: None,
                    default_model: None,
                    supported_efforts: None,
                    default_effort: None,
                    model_efforts: None,
                    warm_pool: None,
                    enabled: true,
                },
                CustomAcpAgentConfig {
                    id: "dup".into(),
                    name: "B".into(),
                    command: "/bin/echo".into(),
                    args: None,
                    env: None,
                    models: None,
                    default_model: None,
                    supported_efforts: None,
                    default_effort: None,
                    model_efforts: None,
                    warm_pool: None,
                    enabled: true,
                },
            ],
        },
        Some(&hub_dir),
    )
    .unwrap_err();
    assert_eq!(dup_err.code, MangosteenErrorCode::CorruptRecord);

    // Format & parse <agentId>/<model>
    assert_eq!(
        format_custom_acp_model_id("claude-code", Some("sonnet")),
        "claude-code/sonnet"
    );
    assert_eq!(
        format_custom_acp_model_id("claude-code", None),
        "claude-code/default"
    );
    let parsed = parse_custom_acp_model_id("claude-code/sonnet").unwrap();
    assert_eq!(parsed.agent_id, "claude-code");
    assert_eq!(parsed.model.as_deref(), Some("sonnet"));
    let parsed_def = parse_custom_acp_model_id("claude-code/default").unwrap();
    assert_eq!(parsed_def.model, None);
    assert!(parse_custom_acp_model_id("INVALID/model").is_none());

    // Live stdio ACP initialize probe using POSIX sh
    let probe_res = test_custom_acp_agent(
        &CustomAcpAgentConfig {
            id: "mock-acp".into(),
            name: "Mock ACP".into(),
            command: "/bin/sh".into(),
            args: Some(vec![
                "-c".into(),
                r#"read line; printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"mock-acp","version":"1.0"}}}\n'"#.into(),
            ]),
            env: None,
            models: None,
            default_model: None,
            supported_efforts: None,
            default_effort: None,
            model_efforts: None,
            warm_pool: None,
            enabled: true,
        },
        TestCustomAcpAgentOptions {
            timeout_ms: Some(5_000),
            ..Default::default()
        },
    )
    .await;
    assert!(probe_res.ok, "probe error: {:?}", probe_res.error);
    assert_eq!(
        probe_res
            .server_info
            .as_ref()
            .and_then(|i| i.get("name"))
            .and_then(Value::as_str),
        Some("mock-acp")
    );
}

#[tokio::test]
async fn mcp_config_store_credentials_and_http_stdio_probes_parity() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let proj_dir = tmp.path().join("project");
    fs::create_dir_all(&proj_dir).unwrap();

    // Global stdio MCP with secret env
    upsert_global_mcp_server(
        &McpServerUpsertInput {
            id: "shared-tool".into(),
            name: "Shared Tool".into(),
            transport: McpTransportType::Stdio,
            enabled: None,
            command: Some("/bin/sh".into()),
            args: Some(vec!["-c".into(), "true".into()]),
            cwd: Some(None),
            env: Some(BTreeMap::from([(
                "API_SECRET".into(),
                "super-secret-global".into(),
            )])),
            remove_env_keys: None,
            url: None,
            headers: None,
            remove_header_keys: None,
        },
        Some(&hub_dir),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(global_mcp_config_path(Some(&hub_dir)))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Same command edit preserves secret
    let updated = upsert_global_mcp_server(
        &McpServerUpsertInput {
            id: "shared-tool".into(),
            name: "Shared Tool Renamed".into(),
            transport: McpTransportType::Stdio,
            enabled: None,
            command: Some("/bin/sh".into()),
            args: None,
            cwd: None,
            env: None,
            remove_env_keys: None,
            url: None,
            headers: None,
            remove_header_keys: None,
        },
        Some(&hub_dir),
    )
    .unwrap();
    assert_eq!(
        updated.servers[0]
            .env
            .as_ref()
            .and_then(|e| e.get("API_SECRET"))
            .map(String::as_str),
        Some("super-secret-global")
    );
    let sanitized = sanitize_mcp_server(&updated.servers[0], McpScope::Global);
    assert_eq!(sanitized.env_keys, vec!["API_SECRET"]);
    assert!(
        !serde_json::to_string(&sanitized)
            .unwrap()
            .contains("super-secret-global")
    );

    // Command change clears old env secrets (F-2)
    let changed_cmd = upsert_global_mcp_server(
        &McpServerUpsertInput {
            id: "shared-tool".into(),
            name: "Shared Tool B".into(),
            transport: McpTransportType::Stdio,
            enabled: None,
            command: Some("/bin/echo".into()),
            args: None,
            cwd: None,
            env: None,
            remove_env_keys: None,
            url: None,
            headers: None,
            remove_header_keys: None,
        },
        Some(&hub_dir),
    )
    .unwrap();
    assert!(changed_cmd.servers[0].env.is_none());

    // Project create rejects duplicate ID & HTTP origin change clears old headers
    create_project_mcp_server(
        &proj_dir,
        &McpServerUpsertInput {
            id: "api-mcp".into(),
            name: "API MCP".into(),
            transport: McpTransportType::Http,
            enabled: Some(true),
            command: None,
            args: None,
            cwd: None,
            env: None,
            remove_env_keys: None,
            url: Some("https://trusted.example.com/mcp".into()),
            headers: Some(BTreeMap::from([(
                "Authorization".into(),
                "Bearer tok-secret".into(),
            )])),
            remove_header_keys: None,
        },
        Some(&hub_dir),
    )
    .unwrap();
    let dup = create_project_mcp_server(
        &proj_dir,
        &McpServerUpsertInput {
            id: "api-mcp".into(),
            name: "Dup".into(),
            transport: McpTransportType::Http,
            enabled: Some(true),
            command: None,
            args: None,
            cwd: None,
            env: None,
            remove_env_keys: None,
            url: Some("https://other.example.net/mcp".into()),
            headers: None,
            remove_header_keys: None,
        },
        Some(&hub_dir),
    )
    .unwrap_err();
    assert_eq!(dup.code, MangosteenErrorCode::Conflict);

    // Different origin drops old headers
    let diff_origin = upsert_project_mcp_server(
        &proj_dir,
        &McpServerUpsertInput {
            id: "api-mcp".into(),
            name: "Other Host".into(),
            transport: McpTransportType::Http,
            enabled: Some(true),
            command: None,
            args: None,
            cwd: None,
            env: None,
            remove_env_keys: None,
            url: Some("https://other.example.org/mcp".into()),
            headers: None,
            remove_header_keys: None,
        },
        Some(&hub_dir),
    )
    .unwrap();
    assert!(diff_origin.servers[0].headers.is_none());

    // Project overrides global (can disable inherited server)
    upsert_project_mcp_server(
        &proj_dir,
        &McpServerUpsertInput {
            id: "shared-tool".into(),
            name: "Disabled".into(),
            transport: McpTransportType::Stdio,
            enabled: Some(false),
            command: Some("/bin/echo".into()),
            args: None,
            cwd: None,
            env: None,
            remove_env_keys: None,
            url: None,
            headers: None,
            remove_header_keys: None,
        },
        Some(&hub_dir),
    )
    .unwrap();
    let effective = resolve_effective_mcp_servers(Some(&proj_dir), Some(&hub_dir));
    assert_eq!(effective.servers.len(), 1);
    assert_eq!(effective.servers[0].id, "api-mcp");
    assert_eq!(effective.signature.len(), 24);

    // Tolerate legacy `secretRefs` and `enabled: null` on disk
    let legacy_path = project_mcp_config_path(&proj_dir, Some(&hub_dir)).unwrap();
    fs::write(
        &legacy_path,
        json!({
            "schemaVersion": 1,
            "servers": [
                {
                    "id": "legacy-mcp",
                    "name": "Legacy",
                    "transport": "stdio",
                    "enabled": true,
                    "command": "npx",
                    "env": { "TOKEN": "tok-1" },
                    "secretRefs": { "OLD": "ref" }
                },
                {
                    "id": "null-enabled",
                    "name": "NullEnabled",
                    "transport": "stdio",
                    "enabled": null,
                    "command": "npx"
                }
            ]
        })
        .to_string(),
    )
    .unwrap();
    let loaded_proj = read_project_mcp_config(&proj_dir, Some(&hub_dir)).unwrap();
    assert_eq!(loaded_proj.servers.len(), 2);
    assert!(loaded_proj.servers[0].enabled);
    assert!(!loaded_proj.servers[1].enabled);

    assert!(
        delete_project_mcp_server(&proj_dir, "legacy-mcp", Some(&hub_dir))
            .unwrap()
            .removed
    );
    assert!(
        delete_global_mcp_server("shared-tool", Some(&hub_dir))
            .unwrap()
            .removed
    );
    assert!(
        read_global_mcp_config(Some(&hub_dir))
            .unwrap()
            .servers
            .is_empty()
    );

    // Live HTTP MCP probe (JSON OK, SSE OK, HTML 200 reject, JSON-RPC error reject)
    let app = Router::new()
        .route(
            "/ok",
            post(|headers: HeaderMap| async move {
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                assert_eq!(auth, "Bearer secret-http-tok");
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": { "serverInfo": { "name": "remote-mcp", "version": "2.1.0" } }
                }))
            }),
        )
        .route(
            "/sse",
            post(|| async {
                "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"serverInfo\":{\"name\":\"sse-mcp\"}}}\n\n"
            }),
        )
        .route("/html", post(|| async { "<html><body>Login</body></html>" }))
        .route(
            "/rpc-err",
            post(|| async {
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "error": { "code": -32600, "message": "unauthorized" }
                }))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let http_ok = test_mcp_server_config(
        &McpServerConfig {
            id: "h-ok".into(),
            name: "HTTP OK".into(),
            transport: McpTransportType::Http,
            enabled: true,
            command: None,
            args: None,
            cwd: None,
            env: None,
            url: Some(format!("http://{addr}/ok")),
            headers: Some(BTreeMap::from([(
                "Authorization".into(),
                "Bearer secret-http-tok".into(),
            )])),
        },
        TestMcpServerOptions::default(),
    )
    .await;
    assert!(http_ok.ok, "http ok failed: {:?}", http_ok.error);
    assert_eq!(http_ok.server_name.as_deref(), Some("remote-mcp"));
    assert_eq!(http_ok.server_version.as_deref(), Some("2.1.0"));

    let sse_ok = test_mcp_server_config(
        &McpServerConfig {
            id: "h-sse".into(),
            name: "SSE OK".into(),
            transport: McpTransportType::Http,
            enabled: true,
            command: None,
            args: None,
            cwd: None,
            env: None,
            url: Some(format!("http://{addr}/sse")),
            headers: None,
        },
        TestMcpServerOptions::default(),
    )
    .await;
    assert!(sse_ok.ok);
    assert_eq!(sse_ok.server_name.as_deref(), Some("sse-mcp"));

    let html_bad = test_mcp_server_config(
        &McpServerConfig {
            id: "h-html".into(),
            name: "HTML".into(),
            transport: McpTransportType::Http,
            enabled: true,
            command: None,
            args: None,
            cwd: None,
            env: None,
            url: Some(format!("http://{addr}/html")),
            headers: None,
        },
        TestMcpServerOptions::default(),
    )
    .await;
    assert!(!html_bad.ok);

    let rpc_err = test_mcp_server_config(
        &McpServerConfig {
            id: "h-err".into(),
            name: "RpcErr".into(),
            transport: McpTransportType::Http,
            enabled: true,
            command: None,
            args: None,
            cwd: None,
            env: None,
            url: Some(format!("http://{addr}/rpc-err")),
            headers: None,
        },
        TestMcpServerOptions::default(),
    )
    .await;
    assert!(!rpc_err.ok);
    assert!(
        rpc_err
            .error
            .as_deref()
            .unwrap_or("")
            .contains("unauthorized")
    );

    server_handle.abort();

    // Live stdio MCP probe: initialize + tools/list
    let stdio_ok = test_mcp_server_config(
        &McpServerConfig {
            id: "s-ok".into(),
            name: "Stdio OK".into(),
            transport: McpTransportType::Stdio,
            enabled: true,
            command: Some("/bin/sh".into()),
            args: Some(vec![
                "-c".into(),
                r#"while IFS= read -r line; do
                  case "$line" in
                    *'"method":"initialize"'*)
                      printf '{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"mock-stdio","version":"1.0"}}}\n'
                      ;;
                    *'"method":"tools/list"'*)
                      printf '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"tool_a"},{"name":"tool_b"}]}}\n'
                      exit 0
                      ;;
                  esac
                done"#.into(),
            ]),
            cwd: None,
            env: None,
            url: None,
            headers: None,
        },
        TestMcpServerOptions {
            timeout_ms: Some(5_000),
            ..Default::default()
        },
    )
    .await;
    assert!(stdio_ok.ok, "stdio ok failed: {:?}", stdio_ok.error);
    assert_eq!(stdio_ok.server_name.as_deref(), Some("mock-stdio"));
    assert_eq!(
        stdio_ok.tools,
        Some(vec!["tool_a".to_string(), "tool_b".to_string()])
    );
}

// =============================================================================
// 6. Approval Policy & Elicitation Broker
// =============================================================================

#[tokio::test]
async fn approval_policy_and_elicitation_broker_parity() {
    let write_policy = create_run_approval_policy(
        RunPermissionPolicy::Write,
        false,
        ApprovalPolicyOptions::default(),
    );
    assert!(write_policy(&ApprovalRequestInput {
        protocol: ApprovalProtocol::Acp,
        kind: ApprovalKind::Command,
        command: Some("git push origin feat/x"),
        target_paths: None,
    }));
    assert!(write_policy(&ApprovalRequestInput {
        protocol: ApprovalProtocol::Acp,
        kind: ApprovalKind::FileWrite,
        command: None,
        target_paths: None,
    }));

    let plan_policy = create_run_approval_policy(
        RunPermissionPolicy::Plan,
        false,
        ApprovalPolicyOptions {
            allowed_write_paths: vec!["/repo/.mangosteen/tasks/t1/plan.md".to_string()],
        },
    );
    let plan_ok = vec!["/repo/.mangosteen/tasks/t1/plan.md".to_string()];
    let src_bad = vec!["/repo/src/app.ts".to_string()];
    assert!(plan_policy(&ApprovalRequestInput {
        protocol: ApprovalProtocol::Acp,
        kind: ApprovalKind::FileWrite,
        command: None,
        target_paths: Some(&plan_ok),
    }));
    assert!(!plan_policy(&ApprovalRequestInput {
        protocol: ApprovalProtocol::Acp,
        kind: ApprovalKind::FileWrite,
        command: None,
        target_paths: Some(&src_bad),
    }));
    assert!(!plan_policy(&ApprovalRequestInput {
        protocol: ApprovalProtocol::Codex,
        kind: ApprovalKind::Command,
        command: Some("git diff"),
        target_paths: None,
    }));
    for safe_cmd in [
        "git status",
        r#"rg "foo|bar" src/"#,
        r#"rg "=>" src/"#,
        r#"rg "<Button" src/"#,
        "git diff 2>&1",
        "find . -name '*.ts' 2>/dev/null",
        "bun test tests/core/task_engine.test.ts",
        "bun run typecheck",
        "git -C 'repo' status",
        r#"git -C "my repo" diff --stat"#,
        "tsc --noEmit",
    ] {
        assert!(
            plan_policy(&ApprovalRequestInput {
                protocol: ApprovalProtocol::Acp,
                kind: ApprovalKind::Command,
                command: Some(safe_cmd),
                target_paths: None,
            }),
            "expected safe read-only command: {safe_cmd}"
        );
    }
    for unsafe_cmd in [
        "rm -rf src",
        "bun run typecheck:fix",
        "bun test:mutate",
        "git -c 'core.fsmonitor=evil' status",
        "git -c core.fsmonitor=evil status",
        "git diff --output=leak.patch",
        "sed -i 's/a/b/' src/app.ts",
        "env rm -rf /tmp/x",
        "rg foo $(touch /tmp/pwn)",
    ] {
        assert!(
            !plan_policy(&ApprovalRequestInput {
                protocol: ApprovalProtocol::Acp,
                kind: ApprovalKind::Command,
                command: Some(unsafe_cmd),
                target_paths: None,
            }),
            "expected unsafe command to be rejected: {unsafe_cmd}"
        );
    }

    // Elicitation schema parsing (optional _custom folds; required select does NOT fold)
    let schema = json!({
        "type": "object",
        "properties": {
            "framework": {
                "type": "string",
                "title": "选择框架",
                "enum": ["react", "vue"],
                "enumNames": ["React (Recommended)", "Vue"]
            },
            "framework_custom": {
                "type": "string",
                "description": "自定义框架"
            },
            "apiKey": {
                "type": "string",
                "title": "API Key",
                "writeOnly": true
            }
        }
    })
    .as_object()
    .unwrap()
    .clone();
    let fields = parse_elicitation_schema(&schema);
    assert_eq!(fields.len(), 2);
    let fw = fields.iter().find(|f| f.key == "framework").unwrap();
    assert_eq!(fw.kind, ElicitationFieldKind::SingleSelect);
    assert_eq!(fw.custom_field_key.as_deref(), Some("framework_custom"));
    assert_eq!(fw.options.as_ref().unwrap()[0].recommended, Some(true));
    let api_key = fields.iter().find(|f| f.key == "apiKey").unwrap();
    assert_eq!(api_key.kind, ElicitationFieldKind::Text);
    assert_eq!(api_key.secret, Some(true));

    // Required parent select must NOT fold `_custom` companion
    let req_schema = json!({
        "type": "object",
        "required": ["env"],
        "properties": {
            "env": { "type": "string", "enum": ["dev", "prod"] },
            "env_custom": { "type": "string" }
        }
    })
    .as_object()
    .unwrap()
    .clone();
    let req_fields = parse_elicitation_schema(&req_schema);
    assert_eq!(req_fields.len(), 2);
    let env_field = req_fields.iter().find(|f| f.key == "env").unwrap();
    assert!(env_field.custom_field_key.is_none());

    // ElicitationBroker request/resolve/timeout/hibernation
    let tmp = TempDir::new().unwrap();
    let count_events = Arc::new(Mutex::new(Vec::<(usize, usize)>::new()));
    let count_events_cb = Arc::clone(&count_events);
    let broker = ElicitationBroker::new(ElicitationBrokerCallbacks {
        on_pending_count_changed: Some(Arc::new(move |_run_id, next, prev| {
            count_events_cb.lock().unwrap().push((prev, next));
        })),
        on_requested: None,
        on_resolved: None,
    });
    broker.register_run(ElicitationRunContext {
        run_id: "run-el-1".into(),
        root: tmp.path().to_string_lossy().into_owned(),
        task_id: "task-el-1".into(),
        action: AgentAction::Turn,
        harness: "agy".into(),
    });

    let created_id = Arc::new(Mutex::new(String::new()));
    let created_id_cb = Arc::clone(&created_id);
    let rx = broker.request(
        "run-el-1",
        ElicitationRequestInput {
            mode: Some(ElicitationMode::Form),
            source: Some(ElicitationSource::AcpToolQuestion),
            message: "请选择方案".into(),
            fields: Some(vec![ElicitationField {
                key: "choice".into(),
                kind: ElicitationFieldKind::Text,
                header: None,
                title: "方案".into(),
                description: None,
                required: true,
                secret: None,
                options: None,
                default_value: None,
                custom_field_key: None,
                custom_placeholder: None,
                custom_replaces_selection: None,
                format: None,
                min_length: Some(2),
                max_length: None,
                min_items: None,
                max_items: None,
                minimum: None,
                maximum: None,
                integer: None,
            }]),
            on_created: Some(Box::new(move |id| {
                *created_id_cb.lock().unwrap() = id.to_string();
            })),
            ..Default::default()
        },
    );

    let el_id = created_id.lock().unwrap().clone();
    assert!(el_id.starts_with("ELI-"));
    assert_eq!(broker.get_waiting_count("run-el-1"), 1);
    let pending = broker.list_pending_for_run("run-el-1");
    assert_eq!(pending.len(), 1);
    assert!(is_elicitation_hibernatable(&pending[0]));

    // Validation rejects too-short text
    let bad = broker.resolve(ResolveElicitationInput {
        run_id: "run-el-1".into(),
        elicitation_id: el_id.clone(),
        root: Some(tmp.path().to_string_lossy().into_owned()),
        response: ElicitationResponsePayload {
            action: ElicitationAction::Accept,
            content: Some(BTreeMap::from([(
                "choice".into(),
                ElicitationValue::String("a".into()),
            )])),
        },
        resolved_by: Some("web".into()),
    });
    assert_eq!(bad.unwrap_err().code, MangosteenErrorCode::InvalidInput);

    // Valid resolution delivers payload & moves item to recently-resolved
    let resolved = broker
        .resolve(ResolveElicitationInput {
            run_id: "run-el-1".into(),
            elicitation_id: el_id.clone(),
            root: Some(tmp.path().to_string_lossy().into_owned()),
            response: ElicitationResponsePayload {
                action: ElicitationAction::Accept,
                content: Some(BTreeMap::from([(
                    "choice".into(),
                    ElicitationValue::String("option-A".into()),
                )])),
            },
            resolved_by: Some("web".into()),
        })
        .unwrap();
    assert_eq!(resolved.waiting_count, 0);
    assert_eq!(resolved.source, ElicitationResolveSource::Human);

    let delivered = rx.await.unwrap();
    assert_eq!(delivered.action, ElicitationAction::Accept);
    match broker.get_status(&el_id) {
        ElicitationLookupResult::Resolved(rec) => {
            assert_eq!(rec.resolved_by.as_deref(), Some("web"));
        }
        other => panic!("expected resolved, got {other:?}"),
    }

    // Timeout cancellation via cancel_run_pending
    let rx2 = broker.request(
        "run-el-1",
        ElicitationRequestInput {
            mode: Some(ElicitationMode::Url),
            url: Some("https://auth.example.com/oauth".into()),
            server_name: Some("github-mcp".into()),
            message: "授权".into(),
            ..Default::default()
        },
    );
    let url_item = &broker.list_pending_for_run("run-el-1")[0];
    assert!(!is_elicitation_hibernatable(url_item));
    let cancelled = broker.cancel_run_pending("run-el-1", ElicitationResolveSource::Timeout);
    assert_eq!(cancelled.len(), 1);
    assert_eq!(rx2.await.unwrap().action, ElicitationAction::Cancel);
    broker.clear_all();
}

// =============================================================================
// 7. Notifications, Project Watchers & PR Watcher
// =============================================================================

#[tokio::test]
async fn notifications_project_watchers_and_pr_watcher_parity() {
    // Deep links
    assert_eq!(
        build_task_deep_link(
            Some("http://192.168.1.10:4318/"),
            Some("proj-1"),
            "task-abc"
        ),
        Some("http://192.168.1.10:4318/?project=proj-1&task=task-abc".to_string())
    );
    assert_eq!(
        build_task_deep_link(Some("mangosteen://open/"), Some("proj-1"), "task-abc"),
        Some("mangosteen://open?project=proj-1&task=task-abc".to_string())
    );
    assert_eq!(
        build_task_deep_link(Some("javascript:alert(1)"), Some("p"), "t"),
        None
    );

    let event = AttentionNotificationEvent {
        kind: AttentionNotificationKind::ReviewBlock,
        project_id: Some("proj-1".into()),
        project_name: Some("mangosteen".into()),
        task_id: "task-abc".into(),
        task_title: "优化并发检查队列".into(),
        title: "Mangosteen · 异构审查发现阻塞项".into(),
        body: "发现 2 条高优建议".into(),
        at: 1_700_000_000_000,
    };
    let deep = "http://192.168.1.10:4318/?project=proj-1&task=task-abc";
    let feishu = format_webhook_payload(
        "https://open.feishu.cn/open-apis/bot/v2/hook/xxx",
        &event,
        Some(deep),
    );
    assert_eq!(feishu["msg_type"], "text");
    assert!(feishu["content"]["text"].as_str().unwrap().contains(deep));

    let ding = format_webhook_payload(
        "https://oapi.dingtalk.com/robot/send?access_token=abc",
        &event,
        Some(deep),
    );
    assert_eq!(ding["msgtype"], "text");
    let wecom = format_webhook_payload(
        "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k",
        &event,
        Some(deep),
    );
    assert_eq!(wecom["msgtype"], "text");
    let generic = format_webhook_payload("https://example.com/hook", &event, Some(deep));
    assert_eq!(generic["event"]["kind"], "review_block");

    // Live webhook POST via local axum server
    let received_bodies = Arc::new(Mutex::new(Vec::<Value>::new()));
    let state_bodies = Arc::clone(&received_bodies);
    let app = Router::new()
        .route(
            "/hook",
            post(
                |State(store): State<Arc<Mutex<Vec<Value>>>>, Json(body): Json<Value>| async move {
                    store.lock().unwrap().push(body);
                    StatusCode::OK
                },
            ),
        )
        .with_state(state_bodies);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    // Disabled config -> does not send
    let disabled_res = send_webhook_notification(
        Some(&HubNotificationsConfig {
            webhook_enabled: Some(false),
            webhook_url: Some(format!("http://{addr}/hook")),
            public_base_url: None,
        }),
        &event,
        SendWebhookOptions::default(),
    )
    .await
    .unwrap();
    assert!(!disabled_res.sent);
    assert!(received_bodies.lock().unwrap().is_empty());

    // Enabled config -> sends successfully
    let enabled_res = send_webhook_notification(
        Some(&HubNotificationsConfig {
            webhook_enabled: Some(true),
            webhook_url: Some(format!("http://{addr}/hook")),
            public_base_url: Some("http://127.0.0.1:4318".into()),
        }),
        &event,
        SendWebhookOptions::default(),
    )
    .await
    .unwrap();
    assert!(enabled_res.sent);
    assert_eq!(enabled_res.status, Some(200));
    assert_eq!(received_bodies.lock().unwrap().len(), 1);
    srv.abort();

    // Project watchers filtering & debounced dispatch
    assert!(is_ignored_mangosteen_watch_path("tasks/task-1/runs/r1.log"));
    assert!(is_ignored_mangosteen_watch_path("tasks/task-1/handoff.md"));
    assert!(is_ignored_mangosteen_watch_path("tasks/task-1/.tmp-abc"));
    assert!(is_ignored_mangosteen_watch_path(".lock"));
    assert!(!is_ignored_mangosteen_watch_path("tasks/task-1/task.json"));
    assert_eq!(
        extract_watched_task_id("tasks/task-abc123/task.json").as_deref(),
        Some("task-abc123")
    );
    assert_eq!(extract_watched_task_id("project.json"), None);

    let watch_events = Arc::new(Mutex::new(Vec::new()));
    let watch_events_cb = Arc::clone(&watch_events);
    let controller = create_project_watchers(
        Arc::new(move |ev| {
            watch_events_cb.lock().unwrap().push(ev);
        }),
        Some(20),
    );
    controller.dispatch_relative_path_for_test("/tmp/proj", "tasks/task-1/runs/r1.log");
    controller.dispatch_relative_path_for_test("/tmp/proj", "tasks/task-1/task.json");
    controller.dispatch_relative_path_for_test("/tmp/proj", "project.json");
    tokio::time::sleep(Duration::from_millis(60)).await;
    {
        let evs = watch_events.lock().unwrap();
        assert_eq!(evs.len(), 2);
        assert_eq!(evs[0].kind, ProjectWatchEventKind::ProjectUpdated);
        assert_eq!(evs[1].kind, ProjectWatchEventKind::TaskUpdated);
        assert_eq!(evs[1].task_id.as_deref(), Some("task-1"));
    }
    controller.close_all();

    // PrWatcher: CI sync (preserving updatedAt & clearing legacy CI attention),
    // dirty worktree retention on merge, and clean worktree auto-cleanup on merge
    let repo = init_temp_git_repo();
    init_project(repo.path(), InitProjectInput::default())
        .await
        .unwrap();
    let task_ci = create_task(
        repo.path(),
        CreateTaskInput {
            title: Some("CI watch task".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    create_task_worktree(
        repo.path(),
        &task_ci.id,
        CreateTaskWorktreeOptions::default(),
    )
    .await
    .unwrap();

    let delivery_state: mgs_protocol::TaskDeliveryState = serde_json::from_value(json!({
        "deliveredAt": now_ms() - 10_000,
        "mode": "pr",
        "pr": {
            "provider": "github",
            "repo": "acme/demo",
            "number": 101,
            "url": "https://github.com/acme/demo/pull/101",
            "title": "CI watch task",
            "headBranch": format!("task/{}", task_ci.id),
            "baseBranch": "main",
            "state": "open",
            "lastSyncedAt": now_ms() - 10_000
        }
    }))
    .unwrap();
    record_task_delivery(
        repo.path(),
        &task_ci.id,
        delivery_state,
        RecordTaskDeliveryOptions::default(),
    )
    .await
    .unwrap();
    update_task_meta(
        repo.path(),
        &task_ci.id,
        UpdateTaskMetaPatch {
            attention_reason: Some(Some("PR #101 远端 CI 失败：unit-tests".into())),
            ..Default::default()
        },
        UpdateTaskMetaOptions::default(),
    )
    .await
    .unwrap();
    let updated_before = read_task_state(repo.path(), &task_ci.id)
        .unwrap()
        .updated_at;

    let head_sha = "a".repeat(40);
    let task_ci_id = task_ci.id.clone();
    let updated_ids = Arc::new(Mutex::new(Vec::<String>::new()));
    let updated_ids_cb = Arc::clone(&updated_ids);
    let repo_path = repo.path().to_path_buf();

    let watcher = PrWatcher::new(PrWatcherOptions {
        get_roots: Arc::new(move || vec![repo_path.clone()]),
        interval_ms: None,
        github_deps: Some(OwnedGitHubCommandDeps {
            which_gh: Some(Arc::new(|| Some("/usr/bin/gh".to_string()))),
            run_gh: Some(Arc::new(move |_bin, _args, _opts: GhExecOptions| {
                let sha = head_sha.clone();
                let tid = task_ci_id.clone();
                Box::pin(async move {
                    Ok(GhExecResult {
                        code: 0,
                        stderr: String::new(),
                        stdout: json!({
                            "number": 101,
                            "url": "https://github.com/acme/demo/pull/101",
                            "title": "CI watch task",
                            "state": "OPEN",
                            "mergedAt": null,
                            "mergeCommit": null,
                            "baseRefName": "main",
                            "headRefName": format!("task/{tid}"),
                            "headRefOid": sha,
                            "statusCheckRollup": [
                                { "name": "typecheck", "status": "COMPLETED", "conclusion": "SUCCESS" },
                                { "name": "unit-tests", "status": "COMPLETED", "conclusion": "FAILURE" }
                            ]
                        })
                        .to_string(),
                    })
                })
            })),
        }),
        is_task_busy: None,
        with_exclusive_task_lock: None,
        on_task_updated: Some(Arc::new(move |_root, tid| {
            updated_ids_cb.lock().unwrap().push(tid.to_string());
        })),
        on_worktree_cleaned: None,
        on_attention: None,
    });

    tokio::time::sleep(Duration::from_millis(15)).await;
    let poll1 = watcher.poll_once().await;
    assert_eq!(poll1.checked, 1);
    assert_eq!(poll1.errors, 0);
    assert_eq!(*updated_ids.lock().unwrap(), vec![task_ci.id.clone()]);

    let after_ci = read_task_state(repo.path(), &task_ci.id).unwrap();
    assert_eq!(
        after_ci
            .delivery
            .as_ref()
            .and_then(|d| d.pr.as_ref())
            .and_then(|p| p.ci_status),
        Some(CiStatus::Failure)
    );
    assert_eq!(after_ci.attention_reason, None);
    assert_eq!(after_ci.updated_at, updated_before);

    // Dirty merged PR retains worktree and emits attention
    let wt_path = PathBuf::from(after_ci.worktree.path.as_ref().unwrap());
    fs::write(wt_path.join("dirty.txt"), "keep me\n").unwrap();
    let tid_merge = task_ci.id.clone();
    let attentions = Arc::new(Mutex::new(Vec::<String>::new()));
    let attentions_cb = Arc::clone(&attentions);
    let repo_path2 = repo.path().to_path_buf();
    let merge_watcher = PrWatcher::new(PrWatcherOptions {
        get_roots: Arc::new(move || vec![repo_path2.clone()]),
        interval_ms: None,
        github_deps: Some(OwnedGitHubCommandDeps {
            which_gh: Some(Arc::new(|| Some("/usr/bin/gh".to_string()))),
            run_gh: Some(Arc::new(move |_bin, _args, _opts| {
                let tid = tid_merge.clone();
                Box::pin(async move {
                    Ok(GhExecResult {
                        code: 0,
                        stderr: String::new(),
                        stdout: json!({
                            "number": 101,
                            "url": "https://github.com/acme/demo/pull/101",
                            "title": "CI watch task",
                            "state": "MERGED",
                            "mergedAt": "2026-12-30T00:00:00Z",
                            "mergeCommit": { "oid": "c".repeat(40) },
                            "baseRefName": "main",
                            "headRefName": format!("task/{tid}")
                        })
                        .to_string(),
                    })
                })
            })),
        }),
        is_task_busy: None,
        with_exclusive_task_lock: None,
        on_task_updated: None,
        on_worktree_cleaned: None,
        on_attention: Some(Arc::new(move |ev| {
            attentions_cb.lock().unwrap().push(ev.title);
        })),
    });

    let poll2 = merge_watcher.poll_once().await;
    assert_eq!(poll2.merged, 1);
    assert!(wt_path.join("dirty.txt").exists());
    assert_eq!(
        read_task_state(repo.path(), &task_ci.id).unwrap().status,
        TaskStatus::Open
    );
    assert!(
        attentions
            .lock()
            .unwrap()
            .iter()
            .any(|t| t.contains("保留本地 Worktree"))
    );
}

// =============================================================================
// 8. Diagnostics, Media Ingest & Self-Update
// =============================================================================

#[tokio::test]
async fn diagnostics_scrubbing_size_cap_and_gzip_parity() {
    let fake_home = "/Users/alice";
    let sample = [
        "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig123456789",
        "OPENAI_API_KEY=sk-proj-abc1234567890xyz999",
        "gh token ghp_1234567890abcdef1234567890abcdef",
        "url https://admin:supersecret@git.example.com/org/repo.git",
        "hook https://hooks.slack.com/services/T000/B000/SECRET12345",
        r#"{"passwordHash":"abcdef123456","salt":"somesalt","webhookUrl":"https://example.com/hook?token=abc999"}"#,
        &format!("cwd={fake_home}/code/my-app"),
    ]
    .join("\n");

    let scrubbed = scrub_secrets(
        &sample,
        &ScrubSecretsOptions {
            keep_home: false,
            home_dir: Some(fake_home.to_string()),
        },
    );
    for secret in [
        "eyJhbGciOiJIUzI1NiJ9",
        "sk-proj-abc1234567890xyz999",
        "ghp_1234567890abcdef1234567890abcdef",
        "supersecret",
        "SECRET12345",
        "abcdef123456",
        "somesalt",
        "abc999",
        fake_home,
    ] {
        assert!(!scrubbed.contains(secret), "secret leaked: {secret}");
    }
    assert!(scrubbed.contains("cwd=~/code/my-app"));

    let kept = scrub_secrets(
        &format!("cwd={fake_home}/code/my-app"),
        &ScrubSecretsOptions {
            keep_home: true,
            home_dir: Some(fake_home.to_string()),
        },
    );
    assert!(kept.contains(&format!("{fake_home}/code/my-app")));

    // Full offline diagnostics collection + scrubbing + size cap + .json & .json.gz output
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let repo_dir = tmp.path().join("repo");
    fs::create_dir_all(&hub_dir).unwrap();
    fs::create_dir_all(&repo_dir).unwrap();

    init_project(
        &repo_dir,
        InitProjectInput {
            name: Some("DiagRepo".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let task = create_task(
        &repo_dir,
        CreateTaskInput {
            title: Some("Broken run".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let run_id = "run-diag001";
    let diag_run: AgentRunRecord = serde_json::from_value(json!({
        "id": run_id,
        "taskId": task.id,
        "action": "turn",
        "harness": "codex",
        "model": "gpt-5",
        "status": "failed",
        "startedAt": now_ms() - 5000,
        "endedAt": now_ms() - 1000,
        "durationMs": 4000,
        "exitCode": 1,
        "logPath": format!("runs/{run_id}.log"),
        "errorSummary": "Failed with Bearer secret_token_1234567890"
    }))
    .unwrap();
    upsert_task_run(&repo_dir, &task.id, diag_run, Default::default())
        .await
        .unwrap();

    let runs_dir = repo_dir
        .join(".mangosteen/tasks")
        .join(&task.id)
        .join("runs");
    fs::create_dir_all(&runs_dir).unwrap();
    fs::write(
        runs_dir.join(format!("{run_id}.log")),
        "Calling API with sk-proj-supersecretkey123456\nFatal error\n",
    )
    .unwrap();
    fs::write(
        runs_dir.join(format!("{run_id}.events.jsonl")),
        r#"{"seq":1,"type":"run.init","token":"secret_trace_val"}"#,
    )
    .unwrap();

    fs::write(
        hub_dir.join("auth.json"),
        r#"{"passwordHash":"HASH_NEVER_EXPORT","salt":"SALT_NEVER_EXPORT"}"#,
    )
    .unwrap();
    write_hub_config_in_hub(
        &hub_dir,
        &HubConfig {
            schema_version: 1,
            active_project_id: Some("p1".into()),
            projects: vec![HubProjectEntry {
                id: "p1".into(),
                name: "DiagRepo".into(),
                root: fs::canonicalize(&repo_dir)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
                added_at: now_ms(),
                last_opened_at: now_ms(),
                pinned: None,
            }],
            output_language: Some(OutputLanguage::ZhCn),
            model_visibility: None,
            notifications: Some(HubNotificationsConfig {
                webhook_enabled: Some(true),
                webhook_url: Some("https://hooks.slack.com/services/T1/B2/NEVER_LEAK".into()),
                public_base_url: None,
            }),
            terminal: None,
            feishu: None,
            observability: None,
        },
    )
    .unwrap();
    append_hub_lifecycle_event_in_hub(
        &hub_dir,
        "unclean_shutdown",
        lifecycle_payload(&[("stalePid", json!(999999))]),
    );
    write_daemon_info_in_hub(
        &hub_dir,
        &DaemonInfo {
            pid: 999999,
            port: 4318,
            hostname: "127.0.0.1".into(),
            url: "http://127.0.0.1:4318".into(),
            started_at: now_ms() - 60_000,
            version: "0.7.0".into(),
            managed_service: None,
        },
    )
    .unwrap();

    let bundle = collect_diagnostics(CollectDiagnosticsOptions {
        hub_dir: Some(hub_dir.clone()),
        harnesses: Some(Vec::new()),
        ..Default::default()
    })
    .await;
    let serialized = serde_json::to_string(&bundle).unwrap();
    assert!(bundle.daemon.present);
    assert!(!bundle.daemon.alive);
    assert!(bundle.hub.auth_configured);
    assert!(bundle.hub.webhook_configured);
    assert_eq!(bundle.unclean_shutdown_count, 1);
    assert_eq!(bundle.failed_runs.len(), 1);
    for secret in [
        "HASH_NEVER_EXPORT",
        "SALT_NEVER_EXPORT",
        "NEVER_LEAK",
        "secret_token_1234567890",
        "sk-proj-supersecretkey123456",
        "secret_trace_val",
    ] {
        assert!(!serialized.contains(secret), "leaked secret: {secret}");
    }

    // Tail read & strict size budget
    fs::write(hub_dir.join("hub.log"), "x".repeat(40_000) + "\n").unwrap();
    let tail = read_tail_lines(&hub_dir.join("hub.log"), 10, 4096);
    assert!(tail.truncated);
    let capped = collect_diagnostics(CollectDiagnosticsOptions {
        hub_dir: Some(hub_dir.clone()),
        harnesses: Some(Vec::new()),
        max_bytes: Some(8_192),
        ..Default::default()
    })
    .await;
    assert!(capped.truncated);
    assert!(serde_json::to_string_pretty(&capped).unwrap().len() <= 8_192);

    // Write .json and .json.gz
    let out_json = hub_dir.join("diag.json");
    let written_json = write_diagnostics_bundle(
        CollectDiagnosticsOptions {
            hub_dir: Some(hub_dir.clone()),
            harnesses: Some(Vec::new()),
            ..Default::default()
        },
        Some(&out_json),
    )
    .await
    .unwrap();
    assert!(written_json.path.exists());

    let out_gz = hub_dir.join("diag.json.gz");
    let written_gz = write_diagnostics_bundle(
        CollectDiagnosticsOptions {
            hub_dir: Some(hub_dir.clone()),
            harnesses: Some(Vec::new()),
            ..Default::default()
        },
        Some(&out_gz),
    )
    .await
    .unwrap();
    let gz_bytes = fs::read(&written_gz.path).unwrap();
    assert!(gz_bytes.len() > 18);
    assert_eq!(&gz_bytes[..3], &[0x1f, 0x8b, 0x08]);
}

#[tokio::test]
async fn media_ingest_containment_markdown_rewriting_and_cap_parity() {
    let tmp = TempDir::new().unwrap();
    let hub_dir = tmp.path().join("hub");
    let agy_brain = tmp.path().join("agy-brain");
    let codex_home = tmp.path().join("codex-home");
    fs::create_dir_all(&hub_dir).unwrap();

    // Use isolated hub via general workspace helpers directly in hub_dir
    let general_ws =
        mgs_core::general_workspace::ensure_general_workspace_initialized_sync_in_hub(&hub_dir)
            .unwrap();
    let task = create_task(
        &general_ws.root,
        CreateTaskInput {
            initial_prompt: Some("生成图片".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let scratch_dir =
        mgs_core::general_workspace::ensure_general_task_scratch_dir_in_hub(&hub_dir, &task.id)
            .unwrap();

    // 1. Codex generated_images + scratch mirror
    let thread_id = "01a2738a-bf1b-7a60-be6e-4a7ffbd92f48";
    let gen_dir = codex_home.join("generated_images").join(thread_id);
    fs::create_dir_all(&gen_dir).unwrap();
    let saved_moon = gen_dir.join("moon.png");
    fs::write(&saved_moon, valid_png_bytes()).unwrap();

    let codex_res = collect_and_ingest_run_media(IngestRunMediaInput {
        project_root: general_ws.root.clone(),
        task_id: task.id.clone(),
        code_root: scratch_dir.clone(),
        is_general: true,
        harness: HarnessId::Codex,
        session_id: Some(thread_id.into()),
        started_at: now_ms() - 100,
        reply_text: "生成好了 🌕".into(),
        captured_media: vec![CapturedGeneratedMedia {
            saved_path: Some(saved_moon.to_string_lossy().into_owned()),
            base64_data: Some(VALID_PNG_BASE64.into()),
            mime_type: Some("image/png".into()),
            file_name: None,
            caption: Some("写实满月".into()),
            origin: CapturedMediaOrigin::CodexImageGen,
        }],
        pre_run_snapshot: None,
        overrides: Some(TrustedMediaPathOverrides {
            codex_home: Some(codex_home.clone()),
            agy_brain_base: None,
        }),
    })
    .await
    .unwrap();
    assert_eq!(codex_res.attachments.len(), 1);
    assert_eq!(codex_res.attachments[0].mime_type, "image/png");
    assert!(scratch_dir.join("moon.png").exists());
    let served =
        serve_task_attachment(&general_ws.root, &task.id, &codex_res.attachments[0].id).unwrap();
    assert_eq!(served.bytes, valid_png_bytes());

    // 2. AGY brain image + Markdown rewrite + code block / inline code skipping + symlink/escape blocking
    let conv_id = "6ca7fba5-f87b-4553-a200-9958f5d62d61";
    let conv_dir = agy_brain.join(conv_id);
    let other_dir = agy_brain.join("other-session-secret");
    fs::create_dir_all(&conv_dir).unwrap();
    fs::create_dir_all(&other_dir).unwrap();

    let sun_img = conv_dir.join("sun_123.jpg");
    fs::write(&sun_img, VALID_JPEG_BYTES).unwrap();
    let secret_img = other_dir.join("secret.png");
    fs::write(&secret_img, valid_png_bytes()).unwrap();
    let fake_png = conv_dir.join("fake.png");
    fs::write(&fake_png, "not actually a png").unwrap();
    #[cfg(unix)]
    let escape_link = {
        let p = conv_dir.join("escape.png");
        std::os::unix::fs::symlink(&secret_img, &p).unwrap();
        p
    };
    #[cfg(not(unix))]
    let escape_link = secret_img.clone();

    let pre_snap = snapshot_trusted_run_images(
        HarnessId::Agy,
        &scratch_dir,
        true,
        None,
        Some(&TrustedMediaPathOverrides {
            codex_home: None,
            agy_brain_base: Some(agy_brain.clone()),
        }),
    );

    let sun_s = sun_img.to_string_lossy();
    let sec_s = secret_img.to_string_lossy();
    let esc_s = escape_link.to_string_lossy();
    let fake_s = fake_png.to_string_lossy();

    let raw_reply = [
        "太阳图片生成好了！",
        "",
        &format!("![太阳]({sun_s})"),
        &format!("路径：[sun_123.jpg](file://{sun_s})"),
        &format!("嵌套：[![嵌套]({sun_s})](file://{sun_s})"),
        &format!("越权：![越权]({sec_s})"),
        &format!("软链：![软链]({esc_s})"),
        &format!("伪造：![伪造]({fake_s})"),
        "",
        "```markdown",
        &format!("![围栏代码]({sun_s})"),
        "```",
        "",
        &format!("    ![缩进代码]({sun_s})"),
        "",
        &format!("Inline: `` `![多反引号]({sun_s})` ``"),
    ]
    .join("\n");

    let agy_res = collect_and_ingest_run_media(IngestRunMediaInput {
        project_root: general_ws.root.clone(),
        task_id: task.id.clone(),
        code_root: scratch_dir.clone(),
        is_general: true,
        harness: HarnessId::Agy,
        session_id: Some(conv_id.into()),
        started_at: now_ms() - 500,
        reply_text: raw_reply,
        captured_media: Vec::new(),
        pre_run_snapshot: Some(pre_snap),
        overrides: Some(TrustedMediaPathOverrides {
            codex_home: None,
            agy_brain_base: Some(agy_brain.clone()),
        }),
    })
    .await
    .unwrap();

    assert_eq!(agy_res.attachments.len(), 1);
    let att_id = &agy_res.attachments[0].id;
    assert_eq!(agy_res.attachments[0].mime_type, "image/jpeg");
    assert!(
        agy_res
            .rewritten_reply_text
            .contains(&format!("![太阳](mgs-attachment://{att_id})"))
    );
    assert!(
        agy_res
            .rewritten_reply_text
            .contains(&format!("[sun_123.jpg](mgs-attachment://{att_id})"))
    );
    assert!(agy_res.rewritten_reply_text.contains(&format!(
        "[![嵌套](mgs-attachment://{att_id})](mgs-attachment://{att_id})"
    )));
    // Code blocks & inline code untouched
    assert!(
        agy_res
            .rewritten_reply_text
            .contains(&format!("![围栏代码]({sun_s})"))
    );
    assert!(
        agy_res
            .rewritten_reply_text
            .contains(&format!("    ![缩进代码]({sun_s})"))
    );
    assert!(
        agy_res
            .rewritten_reply_text
            .contains(&format!("`` `![多反引号]({sun_s})` ``"))
    );
    // Untrusted targets untouched
    assert!(
        agy_res
            .rewritten_reply_text
            .contains(&format!("![越权]({sec_s})"))
    );
    assert!(
        agy_res
            .rewritten_reply_text
            .contains(&format!("![软链]({esc_s})"))
    );
    assert!(
        agy_res
            .rewritten_reply_text
            .contains(&format!("![伪造]({fake_s})"))
    );

    // 3. Step 3 scan gallery cap (MAX_ATTACHMENTS_PER_ITEM)
    let cap_task = create_task(
        &general_ws.root,
        CreateTaskInput {
            initial_prompt: Some("批量生图上限".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let cap_scratch =
        mgs_core::general_workspace::ensure_general_task_scratch_dir_in_hub(&hub_dir, &cap_task.id)
            .unwrap();
    let base_png = valid_png_bytes();
    for i in 0..(MAX_ATTACHMENTS_PER_ITEM + 3) {
        let mut payload = base_png.clone();
        payload.extend_from_slice(format!("batch-{i}").as_bytes());
        fs::write(cap_scratch.join(format!("batch-{i:02}.png")), payload).unwrap();
    }
    let cap_res = collect_and_ingest_run_media(IngestRunMediaInput {
        project_root: general_ws.root.clone(),
        task_id: cap_task.id.clone(),
        code_root: cap_scratch,
        is_general: true,
        harness: HarnessId::Codex,
        session_id: None,
        started_at: now_ms() - 1000,
        reply_text: "done".into(),
        captured_media: Vec::new(),
        pre_run_snapshot: None,
        overrides: None,
    })
    .await
    .unwrap();
    assert_eq!(cap_res.attachments.len(), MAX_ATTACHMENTS_PER_ITEM);

    // Silence unused imports if helper not called directly
    let _ = (
        ensure_general_task_scratch_dir,
        ensure_general_workspace_initialized_sync,
    );
}

#[tokio::test]
async fn self_update_manifest_checksum_atomic_replace_and_restart_parity() {
    // Semver comparisons
    assert_eq!(compare_semver("7.1.0", "7.0.0"), 1);
    assert_eq!(compare_semver("v7.0.0", "7.0.0"), 0);
    assert_eq!(compare_semver("hub-v7.2.0", "7.0.0"), 1);
    assert_eq!(compare_semver("6.9.9", "7.0.0"), -1);
    assert_eq!(compare_semver("7.0.1-beta.1", "7.0.0"), 1);

    // Release filtering (ignores desktop-v* and drafts)
    let selected = select_latest_hub_release(&[
        GitHubReleaseRecord {
            draft: Some(false),
            prerelease: Some(false),
            tag_name: Some("desktop-v0.4.0".into()),
            assets: Some(vec![GitHubReleaseAsset {
                name: Some("Mangosteen.msi".into()),
                browser_download_url: Some("https://example.com/desktop.msi".into()),
            }]),
        },
        GitHubReleaseRecord {
            draft: Some(true),
            prerelease: Some(false),
            tag_name: Some("hub-v7.5.0".into()),
            assets: Some(vec![GitHubReleaseAsset {
                name: Some("manifest.json".into()),
                browser_download_url: Some("https://example.com/draft/manifest.json".into()),
            }]),
        },
        GitHubReleaseRecord {
            draft: Some(false),
            prerelease: Some(false),
            tag_name: Some("hub-v7.3.0".into()),
            assets: Some(vec![GitHubReleaseAsset {
                name: Some("manifest.json".into()),
                browser_download_url: Some("https://example.com/hub-v7.3.0/manifest.json".into()),
            }]),
        },
    ])
    .unwrap();
    assert_eq!(selected.tag_name, "hub-v7.3.0");

    // check_hub_update with mock fetch (release discovery + manifest)
    let target_name = "mgs-linux-x64";
    let key = "linux-x64";
    let new_binary = b"#!/bin/sh\necho upgraded\n".to_vec();
    let valid_sha = hex::encode(Sha256::digest(&new_binary));

    let valid_sha_clone = valid_sha.clone();
    let new_binary_clone = new_binary.clone();
    let mock_fetch: UpdateFetchFn = Arc::new(
        move |url: String, _headers: BTreeMap<String, String>| {
            let sha = valid_sha_clone.clone();
            let bin = new_binary_clone.clone();
            Box::pin(async move {
                if url.contains("/releases?per_page=") {
                    return Ok(UpdateHttpResponse {
                    status: 200,
                    body: json!([
                        {
                            "draft": false,
                            "tag_name": "desktop-v0.5.0",
                            "assets": [{ "name": "Mangosteen.dmg", "browser_download_url": "https://example.com/d.dmg" }]
                        },
                        {
                            "draft": false,
                            "tag_name": "hub-v99.0.0",
                            "assets": [{ "name": "manifest.json", "browser_download_url": "https://example.com/hub-v99/manifest.json" }]
                        }
                    ])
                    .to_string()
                    .into_bytes(),
                });
                }
                if url.ends_with("manifest.json") {
                    return Ok(UpdateHttpResponse {
                        status: 200,
                        body: json!({
                            "schemaVersion": 1,
                            "version": "99.0.0",
                            "commit": "deadbeef1234",
                            "protocolVersion": 1,
                            "binaries": {
                                key: {
                                    "file": target_name,
                                    "sha256": sha,
                                    "size": bin.len()
                                }
                            }
                        })
                        .to_string()
                        .into_bytes(),
                    });
                }
                Ok(UpdateHttpResponse {
                    status: 200,
                    body: bin,
                })
            })
        },
    );

    let check = check_hub_update(CheckHubUpdateOptions {
        repo: Some("tsien-dev/mangosteen".into()),
        fetch_fn: Some(mock_fetch.clone()),
        metadata_override: Some(RuntimeBuildMetadata {
            version: "7.5.0".into(),
            commit: "abcdef012345".into(),
            build_time: "2026-12-16T00:00:00Z".into(),
            install_mode: mgs_protocol::InstallMode::Binary,
            protocol_version: 1,
        }),
        target_name_override: Some(target_name.into()),
        ..Default::default()
    })
    .await;
    assert!(check.error.is_none());
    assert!(check.update_available);
    assert_eq!(check.latest_version.as_deref(), Some("99.0.0"));
    assert_eq!(
        check.download_url.as_deref(),
        Some("https://github.com/tsien-dev/mangosteen/releases/download/hub-v99.0.0/mgs-linux-x64")
    );

    // Downgrade rejected with Conflict, zero download calls
    let dl_calls = Arc::new(AtomicUsize::new(0));
    let dl_calls_cb = Arc::clone(&dl_calls);
    let downgrade_fetch: UpdateFetchFn = Arc::new(
        move |url: String, _h: BTreeMap<String, String>| {
            let dl = Arc::clone(&dl_calls_cb);
            Box::pin(async move {
                if url.ends_with("manifest.json") {
                    return Ok(UpdateHttpResponse {
                    status: 200,
                    body: json!({
                        "schemaVersion": 1,
                        "version": "7.4.0",
                        "commit": "111111111111",
                        "binaries": {
                            key: { "file": target_name, "sha256": "0".repeat(64), "size": 10, "url": "https://example.com/bin" }
                        }
                    })
                    .to_string()
                    .into_bytes(),
                });
                }
                dl.fetch_add(1, Ordering::SeqCst);
                Ok(UpdateHttpResponse {
                    status: 200,
                    body: b"bin".to_vec(),
                })
            })
        },
    );
    let downgrade_err = perform_hub_upgrade(PerformHubUpgradeOptions {
        manifest_url: Some("https://example.com/manifest.json".into()),
        fetch_fn: Some(downgrade_fetch),
        skip_restart: true,
        metadata_override: Some(RuntimeBuildMetadata {
            version: "7.5.0".into(),
            commit: "abcdef012345".into(),
            build_time: String::new(),
            install_mode: mgs_protocol::InstallMode::Binary,
            protocol_version: 1,
        }),
        target_name_override: Some(target_name.into()),
        ..Default::default()
    })
    .await
    .unwrap_err();
    assert_eq!(downgrade_err.code, MangosteenErrorCode::Conflict);
    assert!(downgrade_err.message.contains("拒绝降级"));
    assert_eq!(dl_calls.load(Ordering::SeqCst), 0);

    // SHA-256 mismatch aborts upgrade before touching target binary
    let tmp = TempDir::new().unwrap();
    let fake_bin = tmp.path().join("mgs");
    fs::write(&fake_bin, b"old-binary").unwrap();
    let bad_sha_fetch: UpdateFetchFn = Arc::new(
        move |url: String, _h: BTreeMap<String, String>| {
            Box::pin(async move {
                if url.ends_with("manifest.json") {
                    return Ok(UpdateHttpResponse {
                    status: 200,
                    body: json!({
                        "schemaVersion": 1,
                        "version": "9.0.0",
                        "binaries": {
                            key: { "file": target_name, "sha256": "f".repeat(64), "size": 10, "url": "https://example.com/bin" }
                        }
                    })
                    .to_string()
                    .into_bytes(),
                });
                }
                Ok(UpdateHttpResponse {
                    status: 200,
                    body: b"tampered-bytes".to_vec(),
                })
            })
        },
    );
    let sha_err = perform_hub_upgrade(PerformHubUpgradeOptions {
        manifest_url: Some("https://example.com/manifest.json".into()),
        fetch_fn: Some(bad_sha_fetch),
        skip_restart: true,
        metadata_override: Some(RuntimeBuildMetadata {
            version: "7.5.0".into(),
            commit: String::new(),
            build_time: String::new(),
            install_mode: mgs_protocol::InstallMode::Binary,
            protocol_version: 1,
        }),
        target_name_override: Some(target_name.into()),
        exec_path_override: Some(fake_bin.clone()),
        ..Default::default()
    })
    .await
    .unwrap_err();
    assert!(sha_err.message.contains("SHA256"));
    assert_eq!(fs::read(&fake_bin).unwrap(), b"old-binary");

    // Valid SHA-256 performs atomic binary replacement
    let upgraded = perform_hub_upgrade(PerformHubUpgradeOptions {
        repo: Some("tsien-dev/mangosteen".into()),
        fetch_fn: Some(mock_fetch),
        skip_restart: true,
        metadata_override: Some(RuntimeBuildMetadata {
            version: "7.5.0".into(),
            commit: "abcdef012345".into(),
            build_time: String::new(),
            install_mode: mgs_protocol::InstallMode::Binary,
            protocol_version: 1,
        }),
        target_name_override: Some(target_name.into()),
        exec_path_override: Some(fake_bin.clone()),
        ..Default::default()
    })
    .await
    .unwrap();
    assert!(upgraded.ok);
    assert!(!upgraded.restarting);
    assert_eq!(fs::read(&fake_bin).unwrap(), new_binary);

    // Windows rename-aside atomic replacement & cleanup
    let win_bin = tmp.path().join("mgs.exe");
    fs::write(&win_bin, b"win-v1").unwrap();
    let rep = replace_binary_atomic(&win_bin, b"win-v2", Some("win32"), Some(1234)).unwrap();
    assert_eq!(fs::read(&win_bin).unwrap(), b"win-v2");
    let backup = rep.backup_path.unwrap();
    assert!(backup.exists());
    cleanup_stale_upgrade_backup(Some(&win_bin));
    assert!(!backup.exists());

    // Shell / PowerShell handoff & service restart sub-args
    let sh_cmd = build_unmanaged_restart_shell_command(
        42424,
        "/home/user/.local/bin/mgs",
        &[
            "serve".into(),
            "--hub".into(),
            "--host".into(),
            "0.0.0.0".into(),
            "--port".into(),
            "4399".into(),
        ],
        Some("/home/user/.mangosteen-hub/daemon.log"),
    );
    assert!(sh_cmd.contains("kill -0 42424"));
    assert!(sh_cmd.contains("unset MANGOSTEEN_HUB_PID INVOCATION_ID XPC_SERVICE_NAME"));
    assert!(sh_cmd.contains("exec '/home/user/.local/bin/mgs' 'serve' '--hub'"));

    let ps_cmd = build_unmanaged_restart_powershell_command(
        42424,
        r"C:\mgs.exe",
        &["serve".into(), "--hub".into()],
        None,
    );
    assert!(ps_cmd.contains("Get-Process -Id 42424"));
    assert!(ps_cmd.contains("Start-Process"));

    assert_eq!(
        build_service_restart_sub_args(SelfUpdateRole::Hub),
        vec!["service", "restart"]
    );
    assert_eq!(
        build_service_restart_sub_args(SelfUpdateRole::Node),
        vec!["node", "restart"]
    );

    // Node service restart detection & mock spawn
    let svc_hub = tmp.path().join("svc-hub");
    fs::create_dir_all(&svc_hub).unwrap();
    fs::write(svc_hub.join("node_service.json"), r#"{"schemaVersion":1}"#).unwrap();
    assert!(get_hub_version_info(Some(&svc_hub), SelfUpdateRole::Node, None).service_managed);
    assert!(!get_hub_version_info(Some(&svc_hub), SelfUpdateRole::Hub, None).service_managed);

    let spawn_calls = Arc::new(Mutex::new(
        Vec::<(String, Vec<String>, Option<String>)>::new(),
    ));
    let spawn_calls_cb = Arc::clone(&spawn_calls);
    let sched = schedule_hub_restart(ScheduleHubRestartOptions {
        hub_dir: Some(svc_hub.clone()),
        delay_ms: Some(5),
        role: SelfUpdateRole::Node,
        spawn_fn: Some(Arc::new(move |cmd, args, env| {
            spawn_calls_cb.lock().unwrap().push((
                cmd.to_string(),
                args.to_vec(),
                env.get("MANGOSTEEN_HUB_DIR").cloned(),
            ));
            Ok(())
        })),
        ..Default::default()
    });
    assert!(sched.scheduled);
    assert_eq!(sched.strategy, RestartStrategy::Service);
    tokio::time::sleep(Duration::from_millis(40)).await;
    let calls = spawn_calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].1, vec!["node", "restart"]);
    assert_eq!(
        calls[0].2.as_deref(),
        Some(svc_hub.to_string_lossy().as_ref())
    );
}

#[tokio::test]
async fn harness_catalog_skips_disabled_probes_until_reenabled_or_forced() {
    let tmp = TempDir::new().unwrap();
    let home = tmp.path().join("home");
    let hub = tmp.path().join("hub");
    let bin = tmp.path().join("bin");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&hub).unwrap();
    fs::create_dir_all(&bin).unwrap();
    let fake_agy = bin.join("agy");
    fs::write(&fake_agy, "#!/bin/sh\nexit 0\n").unwrap();
    let fake_agy_str = fake_agy.to_string_lossy().into_owned();

    let probed = Arc::new(AtomicUsize::new(0));
    let probed_cb = Arc::clone(&probed);
    let agy_disabled = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let agy_disabled_cb = Arc::clone(&agy_disabled);

    let catalog = HarnessCatalog::new(HarnessCatalogOptions {
        initial_harnesses: None,
        harness_probe: None,
        discovery_deps: Some(ProbeDependencies {
            home_dir: Some(home),
            hub_dir: Some(Some(hub)),
            which: Some(Arc::new(move |id: &str| {
                (id == "agy").then(|| fake_agy_str.clone())
            })),
            run_cmd: Some(Arc::new(move |_cmd, _args, _timeout| {
                let p = Arc::clone(&probed_cb);
                Box::pin(async move {
                    p.fetch_add(1, Ordering::SeqCst);
                    (
                        0,
                        "gemini-4-argon-high\tGemini 4 Argon (High)\n".to_string(),
                    )
                })
            })),
            cancel: None,
        }),
        is_harness_disabled: Some(Arc::new(move |id| {
            id == HarnessId::Agy && agy_disabled_cb.load(Ordering::SeqCst)
        })),
        on_change: Arc::new(|| {}),
    });

    catalog.start();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(probed.load(Ordering::SeqCst), 0);

    // Re-enabling triggers background probe on check_now()
    agy_disabled.store(false, Ordering::SeqCst);
    catalog.check_now();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(probed.load(Ordering::SeqCst), 1);

    // Manual forced refresh probes even when disabled again
    agy_disabled.store(true, Ordering::SeqCst);
    let _ = catalog.refresh().await;
    assert_eq!(probed.load(Ordering::SeqCst), 2);
    catalog.stop();
}

#[tokio::test]
async fn pr_watcher_auto_cleans_clean_matching_worktree_on_merge() {
    let repo = init_temp_git_repo();
    init_project(repo.path(), InitProjectInput::default())
        .await
        .unwrap();
    let task = create_task(
        repo.path(),
        CreateTaskInput {
            title: Some("Clean merged PR".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    create_task_worktree(repo.path(), &task.id, CreateTaskWorktreeOptions::default())
        .await
        .unwrap();

    let state = read_task_state(repo.path(), &task.id).unwrap();
    let wt_path = PathBuf::from(state.worktree.path.as_ref().unwrap());
    let head = String::from_utf8(
        Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(&wt_path)
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap()
    .trim()
    .to_string();

    let delivery_state: mgs_protocol::TaskDeliveryState = serde_json::from_value(json!({
        "deliveredAt": now_ms(),
        "mode": "pr",
        "commitHash": head,
        "pr": {
            "provider": "github",
            "repo": "acme/demo",
            "number": 203,
            "url": "https://github.com/acme/demo/pull/203",
            "title": "Clean merged PR",
            "headBranch": format!("task/{}", task.id),
            "baseBranch": "main",
            "state": "open",
            "lastSyncedAt": now_ms()
        }
    }))
    .unwrap();
    record_task_delivery(
        repo.path(),
        &task.id,
        delivery_state,
        RecordTaskDeliveryOptions::default(),
    )
    .await
    .unwrap();

    let tid_cb = task.id.clone();
    let cleaned_ids = Arc::new(Mutex::new(Vec::<String>::new()));
    let cleaned_ids_cb = Arc::clone(&cleaned_ids);
    let repo_path = repo.path().to_path_buf();

    let watcher = PrWatcher::new(PrWatcherOptions {
        get_roots: Arc::new(move || vec![repo_path.clone()]),
        interval_ms: None,
        github_deps: Some(OwnedGitHubCommandDeps {
            which_gh: Some(Arc::new(|| Some("/usr/bin/gh".to_string()))),
            run_gh: Some(Arc::new(move |_bin, _args, _opts| {
                let tid = tid_cb.clone();
                Box::pin(async move {
                    Ok(GhExecResult {
                        code: 0,
                        stderr: String::new(),
                        stdout: json!({
                            "number": 203,
                            "url": "https://github.com/acme/demo/pull/203",
                            "title": "Clean merged PR",
                            "state": "MERGED",
                            "mergedAt": "2026-12-30T00:00:00Z",
                            "mergeCommit": { "oid": "d".repeat(40) },
                            "baseRefName": "main",
                            "headRefName": format!("task/{tid}")
                        })
                        .to_string(),
                    })
                })
            })),
        }),
        is_task_busy: None,
        with_exclusive_task_lock: None,
        on_task_updated: None,
        on_worktree_cleaned: Some(Arc::new(move |_root, tid| {
            cleaned_ids_cb.lock().unwrap().push(tid.to_string());
        })),
        on_attention: None,
    });

    let summary = watcher.poll_once().await;
    assert_eq!(summary.merged, 1);
    assert_eq!(*cleaned_ids.lock().unwrap(), vec![task.id.clone()]);
    assert!(!wt_path.exists());
    assert_eq!(
        read_task_state(repo.path(), &task.id).unwrap().status,
        TaskStatus::Closed
    );
}
