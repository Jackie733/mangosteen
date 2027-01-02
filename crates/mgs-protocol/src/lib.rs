//! Shared wire protocol types, error codes, event enums, schema versions, and pure helpers
//! for Mangosteen.
//!
//! Designed for 100% wire, schema, enum, error-code, and helper parity with Mangosteen's
//! TypeScript (`src/core/**`, `src/server/mobile/**`) and iOS Swift (`MangosteenProtocol`)
//! contracts.

pub mod errors;
pub mod git;
pub mod language;
pub mod mcp;
pub mod mobile;
pub mod project;
pub mod reply_segments;
pub mod review;
pub mod revision;
pub mod runs;
pub mod runtime_binary;
pub mod shared;
pub mod task;

// Ergonomic top-level re-exports mirroring `src/core/types.ts` and core protocol helpers.
pub use errors::{ErrorEnvelope, MangosteenError, MangosteenErrorCode, MangosteenResult};
pub use git::{
    BaselineSnapshot, BranchCheckedOutIn, BranchSource, CascadeSyncItemResult, CascadeSyncStatus,
    ChangedFile, CiStatus, CommitInfo, DeliverySuggestRequest, DeliverySuggestResponse,
    DeliverySuggestSource, DiffEvidenceStatus, DiffFilesScope, GitObservation, PrState,
    ProjectBranchItem, ProjectBranchesResponse, RemotePrLink, TaskDeliveryMode, TaskDeliveryState,
    TaskDiffStats, TaskPrLink,
};
pub use language::{
    DEFAULT_OUTPUT_LANGUAGE, ResolvedOutputLanguage, detect_language_from_text,
    normalize_output_language, resolve_configured_output_language,
};
pub use mcp::{
    MCP_TRANSPORT_TYPES, McpConfigFile, McpScope, McpServerConfig, McpServerTestResult,
    McpServerUpsertInput, McpTransportType, ResolvedMcpServer, ResolvedMcpServersResult,
    SanitizedMcpServer, SkippedMcpServer,
};
pub use mobile::{
    ElicitationRiskLevel, ElicitationStatusKind, ElicitationStatusResponse,
    GeneralWorkspaceSummary, HarnessInfo, HarnessModelOption, IdempotencyLookupResponse,
    LiveRunSnapshot, MAX_CHUNKED_REQ_BYTES, MAX_ENCRYPTED_JSON_BYTES, MOBILE_CLIENTS_FILENAME,
    MOBILE_CONFIG_FILENAME, MOBILE_IDENTITY_FILENAME, MOBILE_LOCK_FILENAME,
    MOBILE_PROTOCOL_VERSION, MOBILE_WIRE_CONTROL_ERR, MOBILE_WIRE_PAIR_HS, MOBILE_WIRE_SESSION_HS,
    MOBILE_WIRE_TRANSPORT, MergedCrossDeviceInbox, MobileBarkCategories, MobileBarkConfig,
    MobileClientInfo, MobileClientPolicy, MobileClientRecord, MobileClientsFile, MobileConfigFile,
    MobileControlError, MobileDeepLink, MobileIdentityFile, MobileInboxItem, MobileInboxSnapshot,
    MobileNotificationPrefsResponse, MobilePermissionKind, MobileProjectScope,
    MobileProjectSummary, MobileRpcRequest, MobileRpcResponse, MobileSnapshotResponse,
    MobileTaskSummary, MobileTransportMessage, MobileWireTag, PairingInvitePublicView,
    PairingInviteStatus, ParsedPairingUri, PipelinePhaseInfo, RecentlyResolvedElicitation,
    RoutePreference, RuntimeTaskKey, SandboxPreviewInfo, StreamResyncReason, UnifiedInboxEntry,
    UploadAttachmentsRequest, UploadAttachmentsResponse, UploadFileInput, build_pairing_uri,
    classify_elicitation_risk, is_forbidden_mobile_path, is_project_allowed_for_mobile_client,
    merge_cross_device_inbox, parse_pairing_uri,
};
pub use project::{
    GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME, GIT_REMOTE_PROVIDERS, GitRemoteProvider,
    HARNESS_IDS, HarnessId, ModelTarget, OUTPUT_LANGUAGES, OutputLanguage,
    PROJECT_SHELL_PREFERENCES, PrivacyMode, ProjectCheckCommand, ProjectChecksConfig,
    ProjectGitHubConfig, ProjectMetadata, ProjectShellPreference, ProjectWorktreeConfig,
    REASONING_EFFORTS, ReasoningEffort, WORKSPACE_KINDS, WorkspaceKind,
};
pub use reply_segments::{
    BRIEF_COMMENTARY_MAX_CHARS, PartitionedAssistantMessages, RenderedProsePrefixMatch,
    ReplySegmentTracker, find_next_tool_name_after, is_brief_pre_tool_commentary,
    is_fallback_commentary_reply, is_user_interaction_tool, match_rendered_prose_prefix,
    partition_trace_assistant_messages, strip_rendered_prose_prefix,
};
pub use review::{
    REVIEW_CHECK_STATUSES, REVIEW_FINDING_DISPOSITIONS, REVIEW_FINDING_SEVERITIES, REVIEW_VERDICTS,
    ReviewCheckStatus, ReviewEvidence, ReviewEvidenceCoverage, ReviewFinding,
    ReviewFindingDisposition, ReviewFindingSeverity, ReviewReport, ReviewVerdict,
    ReviewVerifiedCheck, resolve_effective_review_verdict,
};
pub use revision::{
    is_valid_git_revision, parse_source_revision_output, read_source_revision, short_revision,
};
pub use runs::{
    AGENT_ACTIONS, ActiveSteerMode, AgentAction, AgentRunRecord, ApprovalDecision, ApprovalKind,
    ApprovalResolutionSource, ApprovalResolutionStatus, ApprovalRiskLevel, AssistantMessagePhase,
    CompactionMode, DriverCapabilities, DriverOsSandboxMode, ElicitationAction, ElicitationField,
    ElicitationFieldKind, ElicitationMode, ElicitationOption, ElicitationResponsePayload,
    ElicitationSource, ElicitationValue, HandoffSectionMetric, PendingElicitationItem,
    ProviderSessionCursor, RUN_FAILURE_CATEGORIES, RawLineStream, ReviewSnapshotInput,
    RunBillingMode, RunContextSnapshot, RunCostSource, RunCostSummary, RunCurrency,
    RunDispatchReason, RunFailureCategory, RunHandoffMode, RunReviewInput, RunReviewRetry,
    RunRouteCandidate, RunStatus, RunTargetSnapshot, RunTerminalStatus, RunTokenUsage,
    RunToolCategory, RunTraceEvent, RunTraceEventPayload, RunUsageSource, RunWorkerMode, SteerMode,
};
pub use runtime_binary::{
    DEFAULT_GITHUB_REPO, HUB_PROTOCOL_VERSION, InstallMode, RuntimeBuildMetadata,
    current_release_target_name, resolve_release_target_name,
};
pub use shared::{
    AttachmentMeta, AttachmentSource, LARGE_PASTE_THRESHOLD_BYTES, LIVING_HANDOFF_MAX_BYTES,
    MANGOSTEEN_DIR, MAX_AGENT_RUNS, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_CAPTION_CHARS,
    MAX_ATTACHMENT_NAME_CHARS, MAX_ATTACHMENT_TOTAL_BYTES, MAX_ATTACHMENTS_PER_ITEM,
    MAX_CHECK_LOG_BYTES, MAX_HANDOFF_BYTES, MAX_PLAN_BYTES, MAX_QUEUED_TURNS, MAX_REASON_CHARS,
    MAX_RUN_LOG_BYTES, MAX_RUN_TRACE_BYTES, MAX_TASK_ATTACHMENTS, MAX_TASK_BYTES,
    MAX_TASK_MESSAGES, MAX_TITLE_CHARS, MAX_TOOL_INPUT_BYTES, MAX_TOOL_OUTPUT_BYTES,
    MAX_TRACE_TEXT_BYTES, MutexExt, RwLockExt, SCHEMA_VERSION, now_ms, now_ms_u64,
};
pub use task::{
    BRANCH_REF_SOURCES, BranchRefSource, CHECK_OUTCOMES, CheckOutcome, CheckpointKind,
    ConsultationRecommendation, DiscoveredSkill, MAX_PASTE_BLOCKS, PasteBlockKind, QueuedTurn,
    SLASH_COMMANDS, SkillSource, SlashCommandKind, TASK_BRANCH_MODES, TASK_DERIVED_STATUSES,
    TASK_HANDOFF_ORIGIN_MODES, TASK_INTERACTION_MODES, TASK_REWIND_MODES, TASK_STATUSES,
    TASK_TIERS, TASK_TITLE_SOURCES, TASK_WORKTREE_SETUP_STATUSES, TaskBranchMode, TaskCheckResult,
    TaskChecksSnapshot, TaskCompactedFileSet, TaskConsultationReport, TaskDelegationKind,
    TaskDerivedStatus, TaskDetail, TaskFileMention, TaskHandoffOrigin, TaskHandoffOriginMode,
    TaskHandoffTarget, TaskIndexEntry, TaskIndexFile, TaskInteractionMode, TaskMessage,
    TaskMessageBlock, TaskMessageCheckpoint, TaskMessageDelegation, TaskMessageRole,
    TaskMessageStepSummary, TaskPasteBlock, TaskPasteBlockHint, TaskPrSummary, TaskPromotionRecord,
    TaskRewindAffectedFile, TaskRewindMode, TaskRewindPreview, TaskRewindResult, TaskState,
    TaskStatus, TaskSummary, TaskTier, TaskTitleSource, TaskWorktreeSetupStatus, TaskWorktreeState,
};
