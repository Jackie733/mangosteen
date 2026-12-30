//! Commit/PR delivery text suggestion generator via one-shot read-only `summarize` runs
//! with fingerprint-keyed LRU caching and deterministic fallback.
//!
//! Mirrors `src/hub/executor/delivery_summarizer.ts`.

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mgs_core::engine::{
    DeliveryVerificationCheckSignal, DeliveryVerificationReviewSignal, DeliveryVerificationSignal,
    GetTaskDiffOptions, build_fallback_delivery_text, compose_pr_body, get_task_diff, make_run_id,
    read_task_state,
};
use mgs_core::fs::canonical_root;
use mgs_core::review_evidence::select_review;
use mgs_protocol::{
    AgentAction, DeliverySuggestResponse, DeliverySuggestSource, MangosteenResult, ModelTarget,
    RunDispatchReason,
};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::prompt::parse_delivery_suggestion_from_reply;
use crate::routing::{resolve_conversation_target, resolve_target_variant};
use crate::types::{HarnessInfo, HubModelVisibilityConfig};

use super::post_run_pipeline::{DrainNextQueuedTurnFn, StartRunFn};
use super::run_supervisor::RunSupervisor;
use super::types::{
    DELIVERY_SUMMARY_CACHE_MAX, DELIVERY_SUMMARY_TIMEOUT_MS, DeliverySuggestionCacheEntry,
    StartRunOptions, SummaryCompletion, make_task_key, now_ms,
};

pub type GetHarnessesSnapshotFn = Arc<dyn Fn() -> Vec<HarnessInfo> + Send + Sync>;
pub type GetModelVisibilityFn = Arc<dyn Fn() -> Option<HubModelVisibilityConfig> + Send + Sync>;

#[derive(Clone)]
pub struct DeliverySummarizerDeps {
    pub supervisor: RunSupervisor,
    pub get_harnesses_snapshot: GetHarnessesSnapshotFn,
    pub get_model_visibility: GetModelVisibilityFn,
    pub start_run: StartRunFn,
    pub drain_next_queued_turn: DrainNextQueuedTurnFn,
}

#[derive(Debug, Clone, Default)]
pub struct SummarizeDeliveryOptions {
    pub target: Option<ModelTarget>,
    pub force: bool,
    pub timeout_ms: Option<u64>,
}

struct SummarizerState {
    waiters: HashMap<String, oneshot::Sender<SummaryCompletion>>,
    run_ids: HashMap<String, String>,
    cache: HashMap<String, DeliverySuggestionCacheEntry>,
    cache_order: VecDeque<String>,
}

#[derive(Clone)]
pub struct DeliverySummarizer {
    deps: DeliverySummarizerDeps,
    state: Arc<Mutex<SummarizerState>>,
}

impl DeliverySummarizer {
    pub fn new(deps: DeliverySummarizerDeps) -> Self {
        Self {
            deps,
            state: Arc::new(Mutex::new(SummarizerState {
                waiters: HashMap::new(),
                run_ids: HashMap::new(),
                cache: HashMap::new(),
                cache_order: VecDeque::new(),
            })),
        }
    }

    pub fn track_summary_run(&self, token: Option<&str>, run_id: &str) {
        if let Some(tok) = token {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.run_ids.insert(tok.to_string(), run_id.to_string());
        }
    }

    pub fn resolve_waiter(&self, token: Option<&str>, completion: SummaryCompletion) {
        let Some(tok) = token else { return };
        let tx = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.waiters.remove(tok)
        };
        if let Some(tx) = tx {
            let _ = tx.send(completion);
        }
    }

    pub async fn summarize_delivery(
        &self,
        root: &Path,
        task_id: &str,
        opts: SummarizeDeliveryOptions,
    ) -> MangosteenResult<DeliverySuggestResponse> {
        let base = canonical_root(root)?;
        let diff_res = get_task_diff(&base, task_id, GetTaskDiffOptions::default()).await?;
        let fingerprint = diff_res.observation.fingerprint.clone();
        let state = read_task_state(&base, task_id)?;
        let current_base_branch_head = diff_res
            .current_base_branch_head
            .as_ref()
            .and_then(|opt| opt.as_deref());

        let checks_base_drifted = current_base_branch_head.is_some_and(|cur| {
            state
                .latest_checks
                .as_ref()
                .and_then(|c| c.base_branch_head.as_deref())
                .is_some_and(|bh| bh != cur)
        });
        let review = select_review(
            &state,
            fingerprint.as_deref(),
            current_base_branch_head,
            Some(diff_res.base_head.as_deref()),
        );
        let review_base_drifted = current_base_branch_head.is_some_and(|cur| {
            review
                .and_then(|r| r.reviewed_base_branch_head.as_deref())
                .is_some_and(|bh| bh != cur)
        });

        let checks_signal = if let Some(fp) = fingerprint.as_deref()
            && !checks_base_drifted
            && let Some(ref latest) = state.latest_checks
            && latest.code_tree_hash.as_deref() == Some(fp)
        {
            Some(
                latest
                    .results
                    .iter()
                    .map(|r| DeliveryVerificationCheckSignal {
                        name: r.name.clone(),
                        passed: r.passed,
                        skipped: r.skipped,
                        skip_reason: r.skip_reason.clone(),
                        timed_out: r.timed_out.then_some(true),
                        cancelled: r.cancelled,
                    })
                    .collect(),
            )
        } else {
            None
        };

        let review_signal = if let Some(fp) = fingerprint.as_deref()
            && !review_base_drifted
            && let Some(rev) = review
            && rev.reviewed_code_tree_hash.as_deref() == Some(fp)
        {
            Some(DeliveryVerificationReviewSignal {
                verdict: format!("{:?}", rev.verdict).to_ascii_lowercase(),
                summary: (!rev.summary.is_empty()).then(|| rev.summary.clone()),
            })
        } else {
            None
        };

        let verification = DeliveryVerificationSignal {
            checks: checks_signal,
            review: review_signal,
        };

        let fallback = build_fallback_delivery_text(
            &diff_res.suggested_commit_message,
            &diff_res.observation.files,
            diff_res.diff_stats,
            Some(&verification),
        );
        let fallback_response =
            |resolved_target: Option<ModelTarget>, reason: Option<&str>| DeliverySuggestResponse {
                subject: fallback.subject.clone(),
                body: fallback.body.clone(),
                pr_body: fallback.pr_body.clone(),
                source: DeliverySuggestSource::Fallback,
                model: None,
                resolved_target,
                fingerprint: fingerprint.clone(),
                reason: reason.map(ToString::to_string),
            };

        let harnesses = (self.deps.get_harnesses_snapshot)();
        let visibility = (self.deps.get_model_visibility)();
        let requested_target = opts.target.unwrap_or_else(|| {
            resolve_conversation_target(&harnesses, &state.runs, visibility.as_ref())
        });
        let resolved_target = resolve_target_variant(&requested_target, &harnesses);
        let effort_str = resolved_target
            .reasoning_effort
            .map(|e| format!("{e:?}").to_ascii_lowercase())
            .unwrap_or_default();
        let target_key = format!(
            "{}::{}::{}::{}",
            review.map(|r| r.id.as_str()).unwrap_or(""),
            resolved_target.harness.as_str(),
            resolved_target.model,
            effort_str,
        );
        let cache_key = format!("{}::{task_id}", base.to_string_lossy());

        if !opts.force
            && let Some(ref fp) = fingerprint
        {
            let cached = {
                let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                st.cache.get(&cache_key).cloned()
            };
            if let Some(c) = cached
                && c.fingerprint == *fp
                && c.target_key == target_key
            {
                return Ok(DeliverySuggestResponse {
                    subject: c.subject,
                    body: c.body.clone(),
                    pr_body: compose_pr_body(&c.body, Some(&verification)),
                    source: c.source,
                    model: c.model,
                    resolved_target: c.resolved_target.or(Some(resolved_target)),
                    fingerprint: fingerprint.clone(),
                    reason: None,
                });
            }
        }

        let task_key = make_task_key(&base, task_id);
        if self.deps.supervisor.is_task_busy(&base, task_id, false) {
            return Ok(fallback_response(Some(resolved_target), Some("task_busy")));
        }

        let has_usable_harness = harnesses
            .iter()
            .any(|h| h.installed && (h.default_model.is_some() || !h.models.is_empty()));
        let harness_usable = harnesses.iter().any(|h| {
            h.id == resolved_target.harness
                && h.installed
                && (h.default_model.is_some() || !h.models.is_empty())
        });
        if !has_usable_harness || !harness_usable {
            return Ok(fallback_response(
                Some(resolved_target),
                Some("no_usable_harness"),
            ));
        }

        self.deps.supervisor.add_pending_start(&task_key);

        let token = make_run_id();
        let (waiter_tx, waiter_rx) = oneshot::channel::<SummaryCompletion>();
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.waiters.insert(token.clone(), waiter_tx);
        }

        let summary_signal = CancellationToken::new();
        let timeout_ms = opts.timeout_ms.unwrap_or(DELIVERY_SUMMARY_TIMEOUT_MS);
        let startup_timeout_ms = timeout_ms.max(15_000);

        let start_fut = (self.deps.start_run)(StartRunOptions {
            root: base.clone(),
            task_id: task_id.to_string(),
            action: AgentAction::Summarize,
            dispatch_reason: RunDispatchReason::DeliverySuggest,
            user_text: String::new(),
            consultation_question: None,
            automation: false,
            mode: None,
            attachments: None,
            mentions: None,
            skill_name: None,
            runner_override: Some(resolved_target.clone()),
            user_message_id: None,
            retry: None,
            force_fresh_handoff: false,
            force_native_compact: false,
            retried_transient_handshake: false,
            parent_run_id: None,
            summarize_token: Some(token.clone()),
            summary_signal: Some(summary_signal.clone()),
            consume_queued_turn_id: None,
        });

        let start_outcome =
            tokio::time::timeout(Duration::from_millis(startup_timeout_ms), start_fut).await;

        let run_id = match start_outcome {
            Ok(Ok(rid)) => {
                {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.run_ids.insert(token.clone(), rid.clone());
                }
                self.deps.supervisor.remove_pending_start(&task_key);
                if summary_signal.is_cancelled() {
                    self.deps.supervisor.abort_running_handle(&rid);
                }
                rid
            }
            Err(_) => {
                summary_signal.cancel();
                let failed_run_id = {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.waiters.remove(&token);
                    st.run_ids.remove(&token)
                };
                if let Some(ref rid) = failed_run_id {
                    self.deps.supervisor.abort_running_handle(rid);
                    self.deps
                        .supervisor
                        .force_cleanup_partial_run(rid, &task_key);
                }
                self.deps.supervisor.remove_pending_start(&task_key);
                (self.deps.drain_next_queued_turn)(base.clone(), task_id.to_string()).await;
                return Ok(fallback_response(Some(resolved_target), Some("timeout")));
            }
            Ok(Err(_)) => {
                let failed_run_id = {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.waiters.remove(&token);
                    st.run_ids.remove(&token)
                };
                if let Some(ref rid) = failed_run_id {
                    self.deps
                        .supervisor
                        .force_cleanup_partial_run(rid, &task_key);
                }
                self.deps.supervisor.remove_pending_start(&task_key);
                (self.deps.drain_next_queued_turn)(base.clone(), task_id.to_string()).await;
                return Ok(fallback_response(
                    Some(resolved_target),
                    Some("run_start_failed"),
                ));
            }
        };

        let completion =
            match tokio::time::timeout(Duration::from_millis(timeout_ms), waiter_rx).await {
                Ok(Ok(comp)) => comp,
                Ok(Err(_)) => SummaryCompletion {
                    succeeded: false,
                    reply_text: String::new(),
                    timed_out: false,
                    reason: Some("run_failed".to_string()),
                },
                Err(_) => {
                    summary_signal.cancel();
                    self.deps.supervisor.abort_running_handle(&run_id);
                    SummaryCompletion {
                        succeeded: false,
                        reply_text: String::new(),
                        timed_out: true,
                        reason: Some("timeout".to_string()),
                    }
                }
            };

        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.waiters.remove(&token);
            st.run_ids.remove(&token);
        }

        if !completion.succeeded {
            return Ok(fallback_response(
                Some(resolved_target),
                completion.reason.as_deref().or(Some("run_failed")),
            ));
        }

        let parsed =
            parse_delivery_suggestion_from_reply(&completion.reply_text, Some(&fallback.subject));
        let Some(parsed) = parsed.filter(|p| !p.subject.is_empty()) else {
            return Ok(fallback_response(
                Some(resolved_target),
                Some("unparseable_reply"),
            ));
        };

        let suggestion = DeliverySuggestResponse {
            subject: parsed.subject.clone(),
            body: parsed.body.clone(),
            pr_body: compose_pr_body(&parsed.body, Some(&verification)),
            source: DeliverySuggestSource::Model,
            model: Some(resolved_target.model.clone()),
            resolved_target: Some(resolved_target.clone()),
            fingerprint: fingerprint.clone(),
            reason: None,
        };

        if let Some(ref fp) = fingerprint {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.cache_order.retain(|k| k != &cache_key);
            st.cache.insert(
                cache_key.clone(),
                DeliverySuggestionCacheEntry {
                    fingerprint: fp.clone(),
                    target_key,
                    subject: suggestion.subject.clone(),
                    body: suggestion.body.clone(),
                    source: suggestion.source,
                    model: suggestion.model.clone(),
                    resolved_target: suggestion.resolved_target.clone(),
                    created_at: now_ms(),
                },
            );
            st.cache_order.push_back(cache_key);
            while st.cache.len() > DELIVERY_SUMMARY_CACHE_MAX {
                if let Some(oldest) = st.cache_order.pop_front() {
                    st.cache.remove(&oldest);
                } else {
                    break;
                }
            }
        }

        Ok(suggestion)
    }
}
