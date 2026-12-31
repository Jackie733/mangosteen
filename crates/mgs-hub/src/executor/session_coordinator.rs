//! Provider session lookup, persisted monotonic dispatch sequencing, cursor watermark commits,
//! and unhealthy-session invalidation.
//!
//! Mirrors `src/hub/executor/session_coordinator.ts`.

use std::path::Path;

use mgs_core::engine::{
    allocate_task_dispatch_seq, mark_task_provider_session_unhealthy, read_task_plan_markdown,
    update_task_provider_session,
};
use mgs_protocol::{
    AgentAction, MangosteenResult, ModelTarget, OutputLanguage, ProviderSessionCursor,
    RunHandoffMode, TaskInteractionMode, TaskState,
};

use crate::context_brief::compute_plan_hash;
use crate::routing::{
    ProviderSessionScope, provider_session_bucket_keys, resolve_session_runtime_bucket,
};
use crate::types::HarnessInfo;

#[derive(Debug, Clone)]
pub struct ResolvedSessionContext {
    pub session_scope: ProviderSessionScope,
    pub bucket_key: String,
    /// Actual persisted key matched in `task.provider_sessions` (may be a legacy pre-isolation key).
    pub matched_bucket_key: Option<String>,
    pub existing_cursor: Option<ProviderSessionCursor>,
    pub can_resume: bool,
    /// True when `can_resume` was authorized solely by a one-shot live ACP Auto -> Plan transition.
    pub warm_switch_resume: bool,
    pub handoff_mode: RunHandoffMode,
    pub handoff_reason: String,
}

pub struct ResolveSessionInput<'a> {
    pub task: &'a TaskState,
    pub action: AgentAction,
    pub target: &'a ModelTarget,
    pub harnesses: &'a [HarnessInfo],
    pub force_fresh_handoff: bool,
    pub reuse_key: Option<&'a str>,
    pub warm_switch_from_reuse_key: Option<&'a str>,
}

pub struct CommitCursorOnSuccessInput<'a> {
    pub root: &'a Path,
    pub task_id: &'a str,
    pub bucket_key: &'a str,
    pub target: &'a ModelTarget,
    pub session_id: &'a str,
    pub latest_message_id: Option<&'a str>,
    pub run_id: &'a str,
    pub ended_at: i64,
    pub dispatch_seq: u64,
    pub after_code_tree_hash: Option<&'a str>,
    pub after_head: Option<&'a str>,
    pub after_base_branch_head: Option<Option<&'a str>>,
    pub action: AgentAction,
    pub output_language: Option<OutputLanguage>,
    pub mcp_signature: Option<&'a str>,
    pub reuse_key: Option<&'a str>,
}

/// Coordinates provider session lookup, persisted task-level monotonic
/// dispatch sequencing (surviving Hub restarts), cursor watermarks, and
/// unhealthy-session invalidation.
#[derive(Debug, Default, Clone, Copy)]
pub struct SessionCoordinator;

impl SessionCoordinator {
    pub fn new() -> Self {
        Self
    }

    pub async fn allocate_dispatch_seq(&self, root: &Path, task_id: &str) -> MangosteenResult<u64> {
        allocate_task_dispatch_seq(root, task_id).await
    }

    pub fn resolve_session(&self, input: ResolveSessionInput<'_>) -> ResolvedSessionContext {
        let session_scope = match input.action {
            AgentAction::Review | AgentAction::Ask => ProviderSessionScope::Review,
            _ => ProviderSessionScope::Lead,
        };
        let scope_prefix = match session_scope {
            ProviderSessionScope::Lead => "lead",
            ProviderSessionScope::Review => "review",
        };
        let runtime_bucket =
            resolve_session_runtime_bucket(input.target.harness.as_str(), &input.target.model);
        let bucket_key = format!("{scope_prefix}::{runtime_bucket}");

        let mut matched_bucket_key = None;
        let mut matched_cursor = None;
        for key in provider_session_bucket_keys(session_scope, input.target, input.harnesses) {
            if let Some(cursor) = input.task.provider_sessions.get(&key) {
                matched_bucket_key = Some(key);
                matched_cursor = Some(cursor.clone());
                break;
            }
        }

        let direct_compatible = input.reuse_key.is_some_and(|rk| {
            matched_cursor.as_ref().and_then(|c| c.reuse_key.as_deref()) == Some(rk)
        });
        let warm_switch_compatible = !direct_compatible
            && input.reuse_key.is_some()
            && input.warm_switch_from_reuse_key.is_some_and(|wkey| {
                matched_cursor.as_ref().and_then(|c| c.reuse_key.as_deref()) == Some(wkey)
            })
            && matched_cursor.as_ref().and_then(|c| c.last_synced_mode)
                == Some(TaskInteractionMode::Auto);
        let compatible = direct_compatible || warm_switch_compatible;

        let existing_cursor = if !input.force_fresh_handoff && compatible {
            matched_cursor.clone()
        } else {
            None
        };

        let can_resume = existing_cursor
            .as_ref()
            .is_some_and(|c| c.healthy && !c.session_id.is_empty())
            && !matches!(
                input.action,
                AgentAction::Review | AgentAction::Ask | AgentAction::Summarize
            );
        let warm_switch_resume = can_resume && warm_switch_compatible;

        let has_compacted_summary = input
            .task
            .compacted_summary
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        let has_promoted_summary =
            has_compacted_summary && input.task.compacted_up_to_message_id.is_none();
        let active_runs: Vec<_> = input
            .task
            .runs
            .iter()
            .filter(|r| r.rewound != Some(true))
            .collect();

        let handoff_mode = if can_resume {
            RunHandoffMode::NativeResume
        } else if active_runs.is_empty() && !has_compacted_summary {
            RunHandoffMode::FirstRun
        } else {
            RunHandoffMode::FreshHandoff
        };

        let handoff_reason = if input.action == AgentAction::Review {
            "独立代码审查：每次均以干净只读会话执行".to_string()
        } else if input.action == AgentAction::Ask {
            "跨模型只读会诊：独立一次性只读会话".to_string()
        } else if input.action == AgentAction::Summarize {
            "交付摘要提取：一次性只读会话".to_string()
        } else if can_resume {
            "原生续聊：命中已有健康会话游标，按四水印增量注入".to_string()
        } else if handoff_mode == RunHandoffMode::FirstRun {
            "首次运行：新建会话并注入基础工作区上下文".to_string()
        } else if input.force_fresh_handoff {
            "新建会话：强制触发 Fresh Handoff（二次自愈或过期降级）".to_string()
        } else if matched_cursor.is_some() && !compatible {
            "新建会话：运行环境、目录、工具或权限已变化，或旧会话缺少兼容性记录".to_string()
        } else if matched_cursor.as_ref().is_some_and(|c| !c.healthy) {
            "新建会话：原生会话已失效，降级为 Hot Brief + handoff.md 交接".to_string()
        } else if active_runs.is_empty() && has_promoted_summary {
            "新建会话：已继承通用会话讨论摘要，基于 Hot Brief + handoff.md 启动".to_string()
        } else if has_compacted_summary && input.task.provider_sessions.is_empty() {
            "新建会话：已执行 /compact 压缩，基于紧凑摘要重建上下文".to_string()
        } else if let Some(prev_lead) = active_runs
            .iter()
            .rev()
            .find(|r| matches!(r.action, AgentAction::Turn | AgentAction::Plan))
            && resolve_session_runtime_bucket(&prev_lead.harness, &prev_lead.model)
                != runtime_bucket
        {
            format!(
                "新建会话：跨引擎切换（{}/{} → {}/{}），注入 Hot Brief + handoff.md",
                prev_lead.harness,
                prev_lead.model,
                input.target.harness.as_str(),
                input.target.model,
            )
        } else {
            "新建会话：当前运行时尚无健康原生游标，注入 Hot Brief + handoff.md 交接".to_string()
        };

        ResolvedSessionContext {
            session_scope,
            bucket_key,
            matched_bucket_key,
            existing_cursor,
            can_resume,
            warm_switch_resume,
            handoff_mode,
            handoff_reason,
        }
    }

    pub async fn commit_cursor_on_success(
        &self,
        input: CommitCursorOnSuccessInput<'_>,
    ) -> MangosteenResult<()> {
        let plan_md = read_task_plan_markdown(input.root, input.task_id)
            .ok()
            .flatten();
        let final_plan_hash = compute_plan_hash(plan_md.as_deref());
        let cursor = ProviderSessionCursor {
            harness: input.target.harness.as_str().to_string(),
            model: input.target.model.clone(),
            session_id: input.session_id.to_string(),
            last_synced_message_id: input.latest_message_id.map(ToString::to_string),
            last_synced_run_id: Some(input.run_id.to_string()),
            last_synced_at: input.ended_at,
            last_dispatch_id: input.run_id.to_string(),
            dispatch_seq: Some(input.dispatch_seq),
            healthy: true,
            last_synced_plan_hash: final_plan_hash,
            last_synced_code_tree_hash: input.after_code_tree_hash.map(ToString::to_string),
            last_synced_head: input.after_head.map(ToString::to_string),
            last_synced_base_branch_head: input
                .after_base_branch_head
                .flatten()
                .map(ToString::to_string),
            last_synced_mode: Some(if input.action == AgentAction::Plan {
                TaskInteractionMode::Plan
            } else {
                TaskInteractionMode::Auto
            }),
            last_synced_output_language: input.output_language,
            last_synced_mcp_signature: input
                .mcp_signature
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            reuse_key: input.reuse_key.map(ToString::to_string),
        };
        update_task_provider_session(input.root, input.task_id, input.bucket_key, cursor).await?;
        Ok(())
    }

    pub async fn invalidate_session(
        &self,
        root: &Path,
        task_id: &str,
        bucket_key: &str,
        matched_bucket_key: Option<&str>,
    ) -> MangosteenResult<()> {
        mark_task_provider_session_unhealthy(root, task_id, bucket_key).await?;
        if let Some(matched) = matched_bucket_key
            && matched != bucket_key
        {
            mark_task_provider_session_unhealthy(root, task_id, matched).await?;
        }
        Ok(())
    }
}
