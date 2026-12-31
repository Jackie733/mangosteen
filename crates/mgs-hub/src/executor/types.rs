//! Shared executor types, slash-command parsing, process-group/orphan identity helpers,
//! and clean Wave 1 <-> Driver type bridges.
//!
//! Mirrors `src/hub/executor/types.ts`.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Command as StdCommand, Stdio};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::StreamExt;
use futures_util::stream::FuturesUnordered;
use mgs_core::fs::canonical_root;
#[cfg(windows)]
use mgs_core::fs::is_process_alive;
use mgs_core::process_tree::{
    KillProcessTreeOptions, is_process_group_alive as core_is_process_group_alive,
    kill_process_tree_by_pid,
};
use mgs_git::CodeRootLockLease;
use mgs_protocol::{
    AgentAction, AttachmentMeta, DriverCapabilities, ElicitationAction, HandoffSectionMetric,
    HarnessId, ModelTarget, OutputLanguage, RunDispatchReason, RunHandoffMode, RunReviewInput,
    RunReviewRetry, RunStatus, RunTraceEvent, SlashCommandKind, SteerMode, TaskFileMention,
    TaskInteractionMode, TaskPasteBlock, TaskPasteBlockHint,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::process::Command as TokioCommand;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use crate::acp_config::{AcpConfigStatus, try_read_acp_config_status};
use crate::approval_policy::{
    ApprovalProtocol, ApprovalRequestInput, RunPermissionPolicy as ApprovalRunPermissionPolicy,
};
use crate::context_brief::ExternalCodeChangeReport;
use crate::drivers::acp_driver::AcpHandle;
use crate::drivers::registry::RunDriverRegistry;
use crate::drivers::types::{
    BoxGracefulInterruptFn, BoxSteerFn, CapturedGeneratedMedia as DriverCapturedGeneratedMedia,
    CustomAcpAgentConfig as DriverCustomAcpAgentConfig, CustomAcpAgentLookup,
    CustomAcpModelEffortSpec as DriverCustomAcpModelEffortSpec, DiscoveredModel as DriverModel,
    DiscoveredModelCost as DriverModelCost, DiscoveredModelSource as DriverModelSource,
    DiscoveredModelTier as DriverModelTier, DriverApprovalProtocol, DriverApprovalRequest,
    DriverElicitationRequest, DriverElicitationResolveSource, DriverHarnessInfo, DriverRunResult,
    GeneratedMediaOrigin as DriverGeneratedMediaOrigin, HarnessSlashCommand as DriverSlashCommand,
    HarnessSlashCommandSource as DriverSlashCommandSource, RunDriverId, RunDriverSession,
    RunPermissionPolicy as DriverRunPermissionPolicy, SteerInput, SteerRejectReason, SteerResult,
};
use crate::elicitation_broker::{ElicitationRequestInput, ElicitationResolveSource};
use crate::harness_catalog::HarnessProbeFn;
use crate::harness_slash_commands::RawHarnessSlashCommand;
use crate::media_ingest::{
    CapturedGeneratedMedia as IngestCapturedGeneratedMedia, CapturedMediaOrigin,
};
use crate::pricing::{ModelPriceSource as PricingModelPriceSource, ResolvedModelPriceSpec};
use crate::trace_collector::{
    ModelPriceSource as TraceModelPriceSource, ModelPriceSpec as TraceModelPriceSpec,
    RunTraceCollector,
};
use crate::types::{
    DiscoveredModel, DiscoveredModelCost, DiscoveredModelSource, DiscoveredModelTier, HarnessInfo,
    HarnessSlashCommand, HarnessSlashCommandSource, HubModelVisibilityConfig,
    HubObservabilityConfig,
};

use super::worker_pool::ProtocolWorkerPoolOptions;

pub const DEFAULT_IDLE_TIMEOUT_MS: u64 = 10 * 60_000;
pub const IDLE_WORKTREE_SWEEP_MS: u64 = 15 * 60_000;
pub const DELIVERY_SUMMARY_TIMEOUT_MS: u64 = 60_000;
pub const DELIVERY_SUMMARY_CACHE_MAX: usize = 64;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PipelinePhaseName {
    Wip,
    Checks,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelinePhaseState {
    pub source_run_id: String,
    pub phase: PipelinePhaseName,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_name: Option<String>,
}

type BoxFlushFn = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;
type BoxReadReplyTailFn =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = String> + Send>> + Send + Sync>;

/// Session control handle stored inside [`LiveRunHandle`] without holding the `done` future.
#[derive(Clone)]
pub struct LiveSessionControl {
    pub driver_id: RunDriverId,
    pub capabilities: DriverCapabilities,
    cancel_fn: Arc<dyn Fn() + Send + Sync>,
    graceful_interrupt_fn: Option<BoxGracefulInterruptFn>,
    flush_fn: BoxFlushFn,
    read_reply_tail_fn: BoxReadReplyTailFn,
    steer_fn: Option<BoxSteerFn>,
}

/// Spawns a `!Send` task onto a single shared process-wide `tokio::task::LocalSet` thread.
/// Used solely to drive `!Sync` driver session control actors (`RunDriverSession`, `AcpHandle`)
/// without any `unsafe` or per-run OS threads.
fn spawn_on_shared_local_set(task: Box<dyn FnOnce() + Send + 'static>) {
    static LOCAL_TX: LazyLock<mpsc::UnboundedSender<Box<dyn FnOnce() + Send + 'static>>> =
        LazyLock::new(|| {
            let (tx, mut rx) = mpsc::unbounded_channel::<Box<dyn FnOnce() + Send + 'static>>();
            let _ = std::thread::Builder::new()
                .name("mgs-session-ctrl".to_string())
                .spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .expect("build session-ctrl runtime");
                    let local = tokio::task::LocalSet::new();
                    rt.block_on(local.run_until(async move {
                        while let Some(job) = rx.recv().await {
                            job();
                        }
                    }));
                });
            tx
        });
    let _ = LOCAL_TX.send(task);
}

impl LiveSessionControl {
    pub fn split_session(
        session: RunDriverSession,
    ) -> (Self, Pin<Box<dyn Future<Output = DriverRunResult> + Send>>) {
        let driver_id = session.driver_id;
        let capabilities = session.capabilities.clone();
        let mut session = session;
        let done = std::mem::replace(&mut session.done, Box::pin(std::future::pending()));

        enum SessionCmd {
            Cancel,
            Flush(oneshot::Sender<()>),
            ReadReplyTail(oneshot::Sender<String>),
            GracefulInterrupt(
                Option<u64>,
                Option<Arc<dyn Fn() + Send + Sync>>,
                Option<Arc<dyn Fn() + Send + Sync>>,
                oneshot::Sender<bool>,
            ),
            Steer(SteerInput, oneshot::Sender<SteerResult>),
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<SessionCmd>();

        spawn_on_shared_local_set(Box::new(move || {
            tokio::task::spawn_local(async move {
                let mut in_flight: FuturesUnordered<Pin<Box<dyn Future<Output = ()> + '_>>> =
                    FuturesUnordered::new();
                loop {
                    tokio::select! {
                        biased;
                        cmd = rx.recv() => {
                            let Some(cmd) = cmd else { break };
                            match cmd {
                                SessionCmd::Cancel => {
                                    session.cancel();
                                }
                                SessionCmd::Flush(ack) => {
                                    session.flush();
                                    let _ = ack.send(());
                                }
                                SessionCmd::ReadReplyTail(resp) => {
                                    let _ = resp.send(session.read_reply_tail());
                                }
                                SessionCmd::GracefulInterrupt(grace_ms, before_int, before_hard, resp) => {
                                    let sess = &session;
                                    in_flight.push(Box::pin(async move {
                                        let ok = sess
                                            .graceful_interrupt(grace_ms, before_int, before_hard)
                                            .await;
                                        let _ = resp.send(ok);
                                    }));
                                }
                                SessionCmd::Steer(input, resp) => {
                                    let sess = &session;
                                    in_flight.push(Box::pin(async move {
                                        let res = sess.steer(input).await;
                                        let _ = resp.send(res);
                                    }));
                                }
                            }
                        }
                        Some(()) = in_flight.next(), if !in_flight.is_empty() => {}
                    }
                }
            });
        }));

        let tx_cancel = tx.clone();
        let cancel_fn: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let _ = tx_cancel.send(SessionCmd::Cancel);
        });

        let tx_flush = tx.clone();
        let flush_fn: BoxFlushFn = Arc::new(move || {
            let tx_inner = tx_flush.clone();
            Box::pin(async move {
                let (ack_tx, ack_rx) = oneshot::channel();
                if tx_inner.send(SessionCmd::Flush(ack_tx)).is_ok() {
                    let _ = ack_rx.await;
                }
            })
        });

        let tx_tail = tx.clone();
        let read_reply_tail_fn: BoxReadReplyTailFn = Arc::new(move || {
            let tx_inner = tx_tail.clone();
            Box::pin(async move {
                let (resp_tx, resp_rx) = oneshot::channel();
                if tx_inner.send(SessionCmd::ReadReplyTail(resp_tx)).is_err() {
                    return String::new();
                }
                resp_rx.await.unwrap_or_default()
            })
        });

        let tx_graceful = tx.clone();
        let graceful_interrupt_fn: BoxGracefulInterruptFn =
            Arc::new(move |grace_ms, before_int, before_hard| {
                let tx_inner = tx_graceful.clone();
                Box::pin(async move {
                    let (resp_tx, resp_rx) = oneshot::channel();
                    if tx_inner
                        .send(SessionCmd::GracefulInterrupt(
                            grace_ms,
                            before_int,
                            before_hard,
                            resp_tx,
                        ))
                        .is_err()
                    {
                        return false;
                    }
                    resp_rx.await.unwrap_or(false)
                })
            });

        let tx_steer = tx;
        let steer_fn: BoxSteerFn = Arc::new(move |input| {
            let tx_inner = tx_steer.clone();
            Box::pin(async move {
                let (resp_tx, resp_rx) = oneshot::channel();
                if tx_inner.send(SessionCmd::Steer(input, resp_tx)).is_err() {
                    return SteerResult {
                        accepted: false,
                        mode: SteerMode::None,
                        turn_index: None,
                        reason: Some(SteerRejectReason::NotRunning),
                        detail: None,
                    };
                }
                resp_rx.await.unwrap_or(SteerResult {
                    accepted: false,
                    mode: SteerMode::None,
                    turn_index: None,
                    reason: Some(SteerRejectReason::NotRunning),
                    detail: None,
                })
            })
        });

        let control = Self {
            driver_id,
            capabilities,
            cancel_fn,
            graceful_interrupt_fn: Some(graceful_interrupt_fn),
            flush_fn,
            read_reply_tail_fn,
            steer_fn: Some(steer_fn),
        };
        (control, done)
    }

    pub fn cancel(&self) {
        (self.cancel_fn)();
    }

    pub async fn flush(&self) {
        (self.flush_fn)().await;
    }

    pub async fn read_reply_tail(&self) -> String {
        (self.read_reply_tail_fn)().await
    }

    pub fn supports_graceful_interrupt(&self) -> bool {
        self.graceful_interrupt_fn.is_some()
    }

    pub async fn graceful_interrupt(
        &self,
        grace_ms: Option<u64>,
        on_before_interrupt: Option<Arc<dyn Fn() + Send + Sync>>,
        on_before_hard_cancel: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> bool {
        if let Some(f) = &self.graceful_interrupt_fn {
            f(grace_ms, on_before_interrupt, on_before_hard_cancel).await
        } else {
            if let Some(cb) = on_before_hard_cancel {
                cb();
            }
            self.cancel();
            false
        }
    }

    pub async fn steer(&self, input: SteerInput) -> SteerResult {
        if let Some(f) = &self.steer_fn {
            f(input).await
        } else {
            SteerResult {
                accepted: false,
                mode: SteerMode::None,
                turn_index: None,
                reason: Some(SteerRejectReason::Unsupported),
                detail: None,
            }
        }
    }
}

/// Converts an `AcpHandle` into a `RunDriverSession` safely without requiring `AcpHandle: Sync`.
pub fn acp_handle_to_driver_session(
    mut handle: AcpHandle,
    capabilities: DriverCapabilities,
    downgraded_warm_switch: bool,
) -> RunDriverSession {
    let raw_done = std::mem::replace(&mut handle.done, Box::pin(std::future::pending()));
    let done: Pin<Box<dyn Future<Output = DriverRunResult> + Send>> = if downgraded_warm_switch {
        Box::pin(async move {
            let mut res = raw_done.await;
            res.resumed = Some(false);
            res
        })
    } else {
        raw_done
    };

    enum AcpCmd {
        Cancel,
        Graceful(
            Option<u64>,
            Option<Arc<dyn Fn() + Send + Sync>>,
            Option<Arc<dyn Fn() + Send + Sync>>,
            oneshot::Sender<bool>,
        ),
        Steer(SteerInput, oneshot::Sender<SteerResult>),
    }

    let (tx, mut rx) = mpsc::unbounded_channel::<AcpCmd>();
    spawn_on_shared_local_set(Box::new(move || {
        tokio::task::spawn_local(async move {
            let mut in_flight: FuturesUnordered<Pin<Box<dyn Future<Output = ()> + '_>>> =
                FuturesUnordered::new();
            loop {
                tokio::select! {
                    biased;
                    cmd = rx.recv() => {
                        let Some(cmd) = cmd else { break };
                        match cmd {
                            AcpCmd::Cancel => handle.cancel(),
                            AcpCmd::Graceful(grace_ms, before_int, before_hard, resp) => {
                                let h = &handle;
                                in_flight.push(Box::pin(async move {
                                    let ok = h
                                        .graceful_interrupt(grace_ms, before_int, before_hard)
                                        .await;
                                    let _ = resp.send(ok);
                                }));
                            }
                            AcpCmd::Steer(input, resp) => {
                                let h = &handle;
                                in_flight.push(Box::pin(async move {
                                    let res = h.steer(input).await;
                                    let _ = resp.send(res);
                                }));
                            }
                        }
                    }
                    Some(()) = in_flight.next(), if !in_flight.is_empty() => {}
                }
            }
        });
    }));

    let tx_cancel = tx.clone();
    let cancel_fn: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        let _ = tx_cancel.send(AcpCmd::Cancel);
    });

    let tx_graceful = tx.clone();
    let graceful_interrupt_fn: BoxGracefulInterruptFn =
        Arc::new(move |grace_ms, before_int, before_hard| {
            let tx_inner = tx_graceful.clone();
            Box::pin(async move {
                let (resp_tx, resp_rx) = oneshot::channel();
                if tx_inner
                    .send(AcpCmd::Graceful(grace_ms, before_int, before_hard, resp_tx))
                    .is_err()
                {
                    return false;
                }
                resp_rx.await.unwrap_or(false)
            })
        });

    let tx_steer = tx;
    let steer_fn: BoxSteerFn = Arc::new(move |input| {
        let tx_inner = tx_steer.clone();
        Box::pin(async move {
            let (resp_tx, resp_rx) = oneshot::channel();
            if tx_inner.send(AcpCmd::Steer(input, resp_tx)).is_err() {
                return SteerResult {
                    accepted: false,
                    mode: SteerMode::None,
                    turn_index: None,
                    reason: Some(SteerRejectReason::NotRunning),
                    detail: None,
                };
            }
            resp_rx.await.unwrap_or(SteerResult {
                accepted: false,
                mode: SteerMode::None,
                turn_index: None,
                reason: Some(SteerRejectReason::NotRunning),
                detail: None,
            })
        })
    });

    RunDriverSession::new(
        RunDriverId::Acp,
        capabilities,
        done,
        cancel_fn,
        Some(graceful_interrupt_fn),
        Arc::new(|| {}),
        Arc::new(String::new),
        Some(steer_fn),
    )
}

/// Live in-memory run handle supervised by [`super::run_supervisor::RunSupervisor`].
pub struct LiveRunHandle {
    pub run_id: String,
    pub task_id: String,
    pub root: String,
    pub code_root: String,
    pub action: AgentAction,
    pub harness: HarnessId,
    pub model: String,
    pub effective_model: Option<String>,
    pub model_fallback: Option<bool>,
    pub reasoning_effort: Option<String>,
    pub status: RunStatus,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub consultation_question: Option<String>,
    pub capabilities: Option<DriverCapabilities>,
    pub child_pid: Option<u32>,
    pub session: Option<LiveSessionControl>,
    pub lock_lease: Option<CodeRootLockLease>,
    pub raw_log: String,
    pub trace_events: Vec<RunTraceEvent>,
    pub trace_collector: Option<Arc<Mutex<RunTraceCollector>>>,
    pub cancelled: bool,
    /// When true (e.g. task delete or discard-close), post-run settlement skips WIP inspection/checkpointing.
    pub skip_post_run_worktree: bool,
    pub waiting_elicitation_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRunSummary {
    pub id: String,
    pub task_id: String,
    pub root: String,
    pub action: AgentAction,
    pub harness: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_fallback: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub status: RunStatus,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consultation_question: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<DriverCapabilities>,
    pub waiting_elicitation_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchMode {
    Send,
    Steer,
    Queue,
}

#[derive(Debug, Clone, Default)]
pub struct DispatchTurnInput {
    pub text: String,
    pub mode: Option<TaskInteractionMode>,
    pub attachments: Option<Vec<AttachmentMeta>>,
    pub mentions: Option<Vec<TaskFileMention>>,
    pub paste_blocks: Option<Vec<TaskPasteBlock>>,
    pub paste_block_hints: Option<Vec<TaskPasteBlockHint>>,
    pub runner_override: Option<ModelTarget>,
    pub skill_name: Option<String>,
    pub dispatch: Option<DispatchMode>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchTurnKind {
    Dispatched,
    Steered,
    Queued,
    Checks,
    Compacted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchTurnResult {
    pub kind: DispatchTurnKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steer_mode: Option<SteerMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks_all_passed: Option<bool>,
}

#[derive(Debug, Clone, Default)]
pub struct HubPreferences {
    pub output_language: Option<OutputLanguage>,
    pub model_visibility: Option<HubModelVisibilityConfig>,
    pub observability: Option<HubObservabilityConfig>,
}

pub type GetHubPreferencesFn = Arc<dyn Fn() -> HubPreferences + Send + Sync>;
pub type ExecutorEventEmitter = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Default)]
pub struct HubExecutorOptions {
    pub get_hub_preferences: Option<GetHubPreferencesFn>,
    pub initial_harnesses: Option<Vec<HarnessInfo>>,
    pub harness_probe: Option<HarnessProbeFn>,
    pub driver_registry: Option<RunDriverRegistry>,
    pub worker_pool_options: Option<ProtocolWorkerPoolOptions>,
    pub on_broadcast: Option<ExecutorEventEmitter>,
}

#[derive(Debug, Clone, Default)]
pub struct ConsultTaskInput {
    pub question: String,
    pub automation: bool,
    pub target: Option<ModelTarget>,
    pub mentions: Option<Vec<TaskFileMention>>,
    pub attachments: Option<Vec<AttachmentMeta>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsultTaskResult {
    pub run_id: String,
    pub target: ModelTarget,
}

#[derive(Debug, Clone)]
pub struct ReviewRetryLaunch {
    pub input: RunReviewInput,
    pub receipt: RunReviewRetry,
    pub revision: u64,
}

#[derive(Debug, Clone)]
pub struct StartRunOptions {
    pub root: PathBuf,
    pub task_id: String,
    pub action: AgentAction,
    pub dispatch_reason: RunDispatchReason,
    pub user_text: String,
    pub consultation_question: Option<String>,
    pub automation: bool,
    pub mode: Option<TaskInteractionMode>,
    pub attachments: Option<Vec<AttachmentMeta>>,
    pub mentions: Option<Vec<TaskFileMention>>,
    pub skill_name: Option<String>,
    pub runner_override: Option<ModelTarget>,
    pub user_message_id: Option<String>,
    pub retry: Option<ReviewRetryLaunch>,
    pub force_fresh_handoff: bool,
    pub force_native_compact: bool,
    pub retried_transient_handshake: bool,
    pub parent_run_id: Option<String>,
    pub summarize_token: Option<String>,
    pub summary_signal: Option<CancellationToken>,
    pub consume_queued_turn_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SummaryCompletion {
    pub succeeded: bool,
    pub reply_text: String,
    pub timed_out: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DeliverySuggestionCacheEntry {
    pub fingerprint: String,
    pub target_key: String,
    pub subject: String,
    pub body: String,
    pub source: mgs_protocol::DeliverySuggestSource,
    pub model: Option<String>,
    pub resolved_target: Option<ModelTarget>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSessionSummary {
    pub bucket_key: String,
    pub harness: String,
    pub model: String,
    pub session_id: String,
    pub healthy: bool,
    pub last_synced_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_mode: Option<TaskInteractionMode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalCodeChangeSummary {
    pub changed: bool,
    pub files: Vec<String>,
}

impl From<ExternalCodeChangeReport> for ExternalCodeChangeSummary {
    fn from(r: ExternalCodeChangeReport) -> Self {
        Self {
            changed: r.changed,
            files: r.files,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskContextPreview {
    pub task_id: String,
    pub mode: TaskInteractionMode,
    pub selected_target: ModelTarget,
    pub handoff_mode: RunHandoffMode,
    pub handoff_reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resumed_session_id: Option<String>,
    pub code_tree_hash: Option<String>,
    pub prompt_bytes: usize,
    pub prompt_est_tokens: usize,
    pub sections: Vec<HandoffSectionMetric>,
    pub truncated_sections: Vec<String>,
    pub prompt_text: String,
    pub handoff_markdown: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_code_changes: Option<ExternalCodeChangeSummary>,
    pub provider_sessions: Vec<ProviderSessionSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSlashCommand {
    pub command: Option<SlashCommandKind>,
    pub rest: String,
}

static SLASH_COMMAND_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^/(plan|review|check|compact|ask)(?:\s+([\s\S]*))?$")
        .expect("valid slash command regex")
});

pub fn parse_slash_command(raw_text: &str) -> ParsedSlashCommand {
    let trimmed = raw_text.trim();
    let Some(caps) = SLASH_COMMAND_RE.captures(trimmed) else {
        return ParsedSlashCommand {
            command: None,
            rest: trimmed.to_string(),
        };
    };
    let cmd = match caps[1].to_ascii_lowercase().as_str() {
        "plan" => SlashCommandKind::Plan,
        "review" => SlashCommandKind::Review,
        "check" => SlashCommandKind::Check,
        "compact" => SlashCommandKind::Compact,
        "ask" => SlashCommandKind::Ask,
        _ => {
            return ParsedSlashCommand {
                command: None,
                rest: trimmed.to_string(),
            };
        }
    };
    let rest = caps
        .get(2)
        .map(|m| m.as_str().trim().to_string())
        .unwrap_or_default();
    ParsedSlashCommand {
        command: Some(cmd),
        rest,
    }
}

pub fn canonical_or_self(root: &Path) -> PathBuf {
    canonical_root(root).unwrap_or_else(|_| root.to_path_buf())
}

pub fn canonical_or_self_str(root: &Path) -> String {
    canonical_or_self(root).to_string_lossy().to_string()
}

pub fn make_task_key(root: &Path, task_id: &str) -> String {
    format!("{}::{task_id}", canonical_or_self_str(root))
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Applies `CREATE_NO_WINDOW` on Windows (parity with TS `windowsHide: true`).
pub fn hide_tokio_command_window(cmd: &mut TokioCommand) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// Applies `CREATE_NO_WINDOW` on Windows for synchronous `std::process::Command`.
pub fn hide_std_command_window(cmd: &mut StdCommand) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// Protect shared and per-worktree Git metadata. Hub owns checkpoint commits.
pub fn resolve_git_common_dirs(code_root: &Path) -> Vec<String> {
    let mut cmd = StdCommand::new("git");
    cmd.args([
        "-C",
        &code_root.to_string_lossy(),
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--git-dir",
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    hide_std_command_window(&mut cmd);
    let Ok(output) = cmd.output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut out = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

pub fn is_process_group_alive(pgid: u32) -> bool {
    if pgid <= 1 || pgid == std::process::id() {
        return false;
    }
    core_is_process_group_alive(pgid)
}

pub fn kill_process_group_by_pid(pid: Option<u32>) {
    let Some(pid) = pid else { return };
    if pid <= 1 || pid == std::process::id() {
        return;
    }
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            kill_process_tree_by_pid(pid, KillProcessTreeOptions::default()).await;
        });
    } else {
        #[cfg(unix)]
        {
            // Safety: sending SIGTERM to a detached process group `-pid` when no tokio runtime is active.
            unsafe {
                let _ = libc::kill(-(pid as libc::pid_t), libc::SIGTERM);
            }
        }
        #[cfg(windows)]
        {
            mgs_core::process_tree::terminate_windows_process_tree(pid, false, None);
        }
    }
}

#[cfg(unix)]
static SUBREAPER_COMM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:systemd|init|launchd|tini|dumb-init|s6-svscan|docker-init|catatonit|runit|supervisord)$",
    )
    .expect("valid subreaper regex")
});

#[cfg(unix)]
fn is_orphan_subreaper_ppid(ppid: u32) -> bool {
    if ppid == 1 {
        return true;
    }
    if ppid == 0 || ppid == std::process::id() {
        return false;
    }
    let Ok(output) = StdCommand::new("ps")
        .args(["-o", "comm=", "-p", &ppid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
    else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if raw.is_empty() {
        return false;
    }
    let stripped = raw.strip_prefix('-').unwrap_or(&raw);
    let base = stripped.rsplit('/').next().unwrap_or(stripped);
    SUBREAPER_COMM_RE.is_match(base)
}

#[derive(Debug, Clone, Default)]
pub struct OrphanProcessIdentityExpectation {
    pub identity: Option<String>,
    pub env_marker: Option<(String, String)>,
}

/// Captures a stable OS-level start-time identity for a live process so subsequent orphan
/// recovery can distinguish the original Mangosteen child from an unrelated process that
/// later reused the same PID.
pub fn read_process_identity(pid: u32) -> Option<String> {
    if pid <= 1 {
        return None;
    }
    #[cfg(windows)]
    {
        mgs_core::process_tree::read_windows_process_start_ticks(pid, None)
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat"))
            && let Some(close_paren) = stat.rfind(')')
        {
            let fields: Vec<&str> = stat[close_paren + 1..].split_whitespace().collect();
            // Field 22 (1-indexed) is `starttime` in clock ticks since boot; index 19 after `) `.
            if let Some(starttime) = fields.get(19)
                && !starttime.is_empty()
                && starttime.bytes().all(|b| b.is_ascii_digit())
            {
                return Some(format!("linux:{starttime}"));
            }
        }
    }
    #[cfg(unix)]
    {
        let output = StdCommand::new("ps")
            .args(["-o", "lstart=", "-p", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let collapsed = String::from_utf8_lossy(&output.stdout)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        (!collapsed.is_empty()).then(|| format!("lstart:{collapsed}"))
    }
}

#[cfg(unix)]
fn has_process_env_marker(pid: u32, key: &str, value: &str) -> Option<bool> {
    if pid <= 1 {
        return None;
    }
    let expected_entry = format!("{key}={value}");
    #[cfg(target_os = "linux")]
    {
        let raw = std::fs::read_to_string(format!("/proc/{pid}/environ")).ok()?;
        Some(raw.split('\0').any(|entry| entry == expected_entry))
    }
    #[cfg(target_os = "macos")]
    {
        let output = StdCommand::new("ps")
            .args(["-Eww", "-o", "command=", "-p", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let raw = String::from_utf8_lossy(&output.stdout);
        if raw.trim().is_empty() {
            return None;
        }
        Some(raw.split_whitespace().any(|tok| tok == expected_entry))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = expected_entry;
        None
    }
}

#[cfg(unix)]
fn is_verified_orphan_process_group(
    child_pid: u32,
    expected: Option<&OrphanProcessIdentityExpectation>,
) -> bool {
    let Some(expected) = expected else {
        return false;
    };
    if expected.identity.is_none() && expected.env_marker.is_none() {
        return false;
    }

    let mut verified_orphan = false;
    if let Ok(output) = StdCommand::new("ps")
        .args(["-o", "pgid=,ppid=", "-p", &child_pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        && output.status.success()
    {
        let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let parts: Vec<&str> = raw.split_whitespace().collect();
        if parts.len() >= 2
            && let (Ok(pgid), Ok(ppid)) = (parts[0].parse::<u32>(), parts[1].parse::<u32>())
            && pgid == child_pid
            && is_orphan_subreaper_ppid(ppid)
        {
            let id_match = expected
                .identity
                .as_deref()
                .map(|want| read_process_identity(child_pid).as_deref() == Some(want));
            let env_match = expected
                .env_marker
                .as_ref()
                .and_then(|(k, v)| has_process_env_marker(child_pid, k, v));
            if id_match == Some(false) {
                return false;
            }
            if id_match == Some(true) || env_match == Some(true) {
                verified_orphan = true;
            }
        }
    }

    if !verified_orphan
        && is_process_group_alive(child_pid)
        && let Some((ref key, ref val)) = expected.env_marker
        && let Ok(output) = StdCommand::new("ps")
            .args(["-o", "pid=,ppid=", "-g", &child_pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
        && output.status.success()
    {
        let raw_group = String::from_utf8_lossy(&output.stdout);
        let mut members: Vec<(u32, u32)> = Vec::new();
        for line in raw_group.lines() {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() >= 2
                && let (Ok(pid), Ok(ppid)) = (parts[0].parse::<u32>(), parts[1].parse::<u32>())
            {
                members.push((pid, ppid));
            }
        }
        let member_pids: std::collections::HashSet<u32> =
            members.iter().map(|(pid, _)| *pid).collect();
        let leader_alive = member_pids.contains(&child_pid);
        let root_members: Vec<(u32, u32)> = members
            .iter()
            .copied()
            .filter(|(_, ppid)| !member_pids.contains(ppid))
            .collect();
        if !leader_alive
            && !root_members.is_empty()
            && root_members
                .iter()
                .all(|(_, ppid)| is_orphan_subreaper_ppid(*ppid))
        {
            let mut matched_any = false;
            let mut contradicted = false;
            for (pid, _) in root_members {
                match has_process_env_marker(pid, key, val) {
                    Some(true) => matched_any = true,
                    Some(false) => contradicted = true,
                    None => {}
                }
            }
            if matched_any && !contradicted {
                verified_orphan = true;
            }
        }
    }

    verified_orphan
}

/// Safely verifies whether a persisted detached child PID is still an orphaned Mangosteen
/// process-group leader (or has surviving orphaned Mangosteen descendants) before attempting
/// SIGTERM -> SIGKILL termination.
pub fn terminate_orphaned_process_group(
    child_pid: u32,
    expected: Option<&OrphanProcessIdentityExpectation>,
) -> bool {
    if child_pid <= 1 || child_pid == std::process::id() {
        return false;
    }
    #[cfg(windows)]
    {
        let Some(identity) = expected.and_then(|e| e.identity.as_deref()) else {
            return false;
        };
        if !is_process_alive(child_pid) {
            return false;
        }
        if mgs_core::process_tree::read_windows_process_start_ticks(child_pid, None).as_deref()
            != Some(identity)
        {
            return false;
        }
        mgs_core::process_tree::terminate_windows_process_tree(child_pid, false, None);
        let expected_id = identity.to_string();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                if !is_process_alive(child_pid) {
                    return;
                }
                if mgs_core::process_tree::read_windows_process_start_ticks(child_pid, None)
                    .as_deref()
                    != Some(expected_id.as_str())
                {
                    return;
                }
                mgs_core::process_tree::terminate_windows_process_tree(child_pid, true, None);
            });
        }
        true
    }
    #[cfg(unix)]
    {
        if !is_verified_orphan_process_group(child_pid, expected) {
            return false;
        }
        let term_ok = unsafe { libc::kill(-(child_pid as libc::pid_t), libc::SIGTERM) == 0 };
        if !term_ok {
            return false;
        }
        let expected_owned = expected.cloned();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                if !is_process_group_alive(child_pid) {
                    return;
                }
                if !is_verified_orphan_process_group(child_pid, expected_owned.as_ref()) {
                    return;
                }
                unsafe {
                    let _ = libc::kill(-(child_pid as libc::pid_t), libc::SIGKILL);
                }
            });
        }
        true
    }
}

// ============================================================================
// Wave 1 <-> Driver Type Bridges
// ============================================================================

pub fn to_driver_discovered_model(m: &DiscoveredModel) -> DriverModel {
    DriverModel {
        id: m.id.clone(),
        label: m.label.clone(),
        provider: m.provider.clone(),
        tier: match m.tier {
            DiscoveredModelTier::Sota => DriverModelTier::Sota,
            DiscoveredModelTier::Balanced => DriverModelTier::Balanced,
            DiscoveredModelTier::Fast => DriverModelTier::Fast,
            DiscoveredModelTier::Review => DriverModelTier::Review,
        },
        source: match m.source {
            DiscoveredModelSource::Detected => DriverModelSource::Detected,
            DiscoveredModelSource::Builtin => DriverModelSource::Builtin,
        },
        supported_efforts: m.supported_efforts.clone(),
        default_effort: m.default_effort,
        intelligence: m.intelligence,
        cost: m
            .cost
            .as_ref()
            .map(|c: &DiscoveredModelCost| DriverModelCost {
                input: c.input,
                output: c.output,
                cache_read: c.cache_read,
                cache_write: c.cache_write,
            }),
        context_window: m.context_window,
        is_free: m.is_free,
        is_legacy: m.is_legacy,
        priority: m.priority,
        effort_locked: m.effort_locked,
        effort_variants: m.effort_variants.as_ref().map(|v| {
            v.iter()
                .map(|(k, val)| (*k, val.clone()))
                .collect::<HashMap<_, _>>()
        }),
    }
}

pub fn to_driver_slash_command(c: &HarnessSlashCommand) -> DriverSlashCommand {
    DriverSlashCommand {
        name: c.name.clone(),
        description: c.description.clone(),
        input_hint: c.input_hint.clone(),
        source: c.source.map(|s| match s {
            HarnessSlashCommandSource::Runtime => DriverSlashCommandSource::Runtime,
            HarnessSlashCommandSource::Builtin => DriverSlashCommandSource::Builtin,
        }),
    }
}

pub fn from_driver_slash_commands(cmds: Vec<DriverSlashCommand>) -> Vec<RawHarnessSlashCommand> {
    cmds.into_iter()
        .map(|c| RawHarnessSlashCommand {
            name: Some(c.name),
            description: Some(c.description),
            input_hint: c.input_hint,
            source: c.source.map(|s| match s {
                DriverSlashCommandSource::Runtime => HarnessSlashCommandSource::Runtime,
                DriverSlashCommandSource::Builtin => HarnessSlashCommandSource::Builtin,
            }),
        })
        .collect()
}

pub fn to_driver_harness_info(info: &HarnessInfo) -> DriverHarnessInfo {
    DriverHarnessInfo {
        id: info.id,
        label: info.label.clone(),
        subscription: info.subscription.clone(),
        installed: info.installed,
        executable: info.executable.clone(),
        models: info.models.iter().map(to_driver_discovered_model).collect(),
        default_model: info.default_model.clone(),
        detected_at: info.detected_at,
        note: info.note.clone(),
        billing_mode: info.billing_mode,
        slash_commands: info
            .slash_commands
            .as_ref()
            .map(|list| list.iter().map(to_driver_slash_command).collect()),
    }
}

pub fn to_driver_acp_config(
    cfg: &crate::acp_config::CustomAcpAgentConfig,
) -> DriverCustomAcpAgentConfig {
    DriverCustomAcpAgentConfig {
        id: cfg.id.clone(),
        name: cfg.name.clone(),
        command: cfg.command.clone(),
        args: cfg.args.clone(),
        env: cfg.env.clone(),
        models: cfg.models.clone(),
        default_model: cfg.default_model.clone(),
        supported_efforts: cfg.supported_efforts.clone(),
        default_effort: cfg.default_effort,
        model_efforts: cfg.model_efforts.as_ref().map(|map| {
            map.iter()
                .map(|(k, v)| {
                    (
                        k.clone(),
                        DriverCustomAcpModelEffortSpec {
                            supported_efforts: v.supported_efforts.clone(),
                            default_effort: v.default_effort,
                            effort_locked: v.effort_locked,
                        },
                    )
                })
                .collect::<BTreeMap<_, _>>()
        }),
        warm_pool: cfg.warm_pool,
        enabled: Some(cfg.enabled),
    }
}

/// Builds a live custom ACP agent lookup reading `~/.mangosteen-hub/acp.json`.
pub fn make_custom_acp_lookup() -> CustomAcpAgentLookup {
    Arc::new(|agent_id: &str| match try_read_acp_config_status(None) {
        AcpConfigStatus::Ok { config, .. } => config
            .agents
            .iter()
            .find(|a| a.id == agent_id)
            .map(to_driver_acp_config),
        _ => None,
    })
}

pub fn to_approval_permission_policy(
    policy: DriverRunPermissionPolicy,
) -> ApprovalRunPermissionPolicy {
    match policy {
        DriverRunPermissionPolicy::Write => ApprovalRunPermissionPolicy::Write,
        DriverRunPermissionPolicy::Plan => ApprovalRunPermissionPolicy::Plan,
        DriverRunPermissionPolicy::ActiveReview => ApprovalRunPermissionPolicy::ActiveReview,
    }
}

pub fn to_approval_request<'a>(req: &'a DriverApprovalRequest) -> ApprovalRequestInput<'a> {
    ApprovalRequestInput {
        protocol: match req.protocol {
            DriverApprovalProtocol::Acp => ApprovalProtocol::Acp,
            DriverApprovalProtocol::Codex => ApprovalProtocol::Codex,
        },
        kind: req.kind,
        command: req.command.as_deref(),
        target_paths: req.target_paths.as_deref(),
    }
}

pub fn from_driver_elicitation_resolve_source(
    src: DriverElicitationResolveSource,
) -> ElicitationResolveSource {
    match src {
        DriverElicitationResolveSource::Human => ElicitationResolveSource::Human,
        DriverElicitationResolveSource::RunCleanup => ElicitationResolveSource::RunCleanup,
        DriverElicitationResolveSource::ServerResolved => ElicitationResolveSource::ServerResolved,
        DriverElicitationResolveSource::SupersededBySteer => {
            ElicitationResolveSource::SupersededBySteer
        }
        DriverElicitationResolveSource::Timeout => ElicitationResolveSource::Timeout,
    }
}

pub fn to_elicitation_request_input(req: DriverElicitationRequest) -> ElicitationRequestInput {
    ElicitationRequestInput {
        tool_call_id: req.tool_call_id,
        mode: req.mode,
        source: req.source,
        url: req.url,
        server_name: req.server_name,
        message: req.message,
        fields: req.fields,
        requested_schema: req.requested_schema,
        on_created: req.on_created.map(|cb| {
            Box::new(move |id: &str| cb(id)) as crate::elicitation_broker::OnElicitationCreatedFn
        }),
    }
}

pub fn cancel_elicitation_payload() -> mgs_protocol::ElicitationResponsePayload {
    mgs_protocol::ElicitationResponsePayload {
        action: ElicitationAction::Cancel,
        content: None,
    }
}

pub fn from_driver_media(m: DriverCapturedGeneratedMedia) -> IngestCapturedGeneratedMedia {
    IngestCapturedGeneratedMedia {
        saved_path: m.saved_path,
        base64_data: m.base64_data,
        mime_type: m.mime_type,
        file_name: m.file_name,
        caption: m.caption,
        origin: match m.origin {
            DriverGeneratedMediaOrigin::CodexImageGen => CapturedMediaOrigin::CodexImageGen,
            DriverGeneratedMediaOrigin::AcpContent => CapturedMediaOrigin::AcpContent,
            DriverGeneratedMediaOrigin::MarkdownRef => CapturedMediaOrigin::MarkdownRef,
            DriverGeneratedMediaOrigin::TrustedDirScan => CapturedMediaOrigin::TrustedDirScan,
        },
    }
}

pub fn to_trace_price_spec(spec: &ResolvedModelPriceSpec) -> TraceModelPriceSpec {
    TraceModelPriceSpec {
        input: spec.input,
        output: spec.output,
        cache_read: spec.cache_read,
        cache_write: spec.cache_write,
        context_window: spec.context_window,
        source: match spec.source {
            PricingModelPriceSource::Override => TraceModelPriceSource::Override,
            PricingModelPriceSource::Catalog => TraceModelPriceSource::Catalog,
            PricingModelPriceSource::Builtin => TraceModelPriceSource::Builtin,
            PricingModelPriceSource::Fallback => TraceModelPriceSource::Fallback,
        },
    }
}
