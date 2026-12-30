//! Task collection, lifecycle, turns, rewind, queue, plan, files, scratch, handoff, runs,
//! terminals, and attachments routes.
//!
//! Mirrors `src/server/project_api/task_routes.ts`.

use std::path::Path;
use std::sync::LazyLock;

use axum::http::{Method, StatusCode};
use axum::response::Response;
use mgs_core::engine::{
    CleanupTaskWorktreeOptions, CreateTaskInput, CreateTaskWorktreeInput,
    CreateTaskWorktreeOptions, EnsureTaskWorktreeMountedOptions, GetTaskOptions, InitProjectInput,
    InspectTaskWorktreeOptions, ListTasksOptions, ListTasksScope, ResolveTaskCodeRootOptions,
    RewindTaskToMessageInput, UpdateTaskMetaOptions, UpdateTaskMetaPatch, cleanup_task_worktree,
    clear_queued_turns, close_task, create_task, create_task_worktree, delete_task_attachment,
    delete_task_plan, ensure_task_worktree_mounted, get_task, init_project, inspect_task_worktree,
    is_general_workspace, is_project_initialized, list_code_root_files, list_tasks,
    preview_task_rewind, read_task_index, read_task_plan_markdown, read_task_repo_file_preview,
    read_task_state, remove_queued_turn, reopen_task, resolve_task_code_root,
    rewind_task_to_message, save_task_plan, serve_task_attachment, task_handoff_path,
    undo_task_rewind, update_queued_turn, update_review_finding_disposition, update_task_meta,
};
use mgs_core::fs::{AtomicWriteOptions, atomic_write_file};
use mgs_core::general_workspace::{
    ReadScratchFileOptions, list_general_task_scratch_files_in_hub,
    read_general_task_scratch_file_in_hub,
};
use mgs_core::task_engine::{
    UpdateReviewFindingDispositionInput, claim_task_attachments_in_hub, delete_task_in_hub,
};
use mgs_git::{
    CheckoutMainBranchInput, checkout_main_workspace_branch, read_current_git_branch,
    rev_parse_commit,
};
use mgs_hub::context_brief::{
    BuildLivingHandoffInput, WorkspaceSignalSummary, build_living_handoff_markdown,
};
use mgs_hub::executor::types::DispatchMode;
use mgs_hub::executor::{ConsultTaskInput, DispatchTurnInput, PreviewNextTurnContextOptions};
use mgs_hub::handoff::{
    CreateHandedOffTaskDeps, CreateHandedOffTaskInput, create_handed_off_task, preview_task_handoff,
};
use mgs_hub::preview::StopPreviewReason;
use mgs_hub::promote::{
    FinalizeSourceTaskPromotionInput, ImportPromotedTaskInput, PromotedAttachmentMetadataOverride,
    export_general_task_promote_bundle, finalize_source_task_promotion,
    import_promoted_task_into_project,
};
use mgs_hub::terminal::CreateTerminalOptions;
use mgs_protocol::{
    AgentAction, AttachmentSource, BranchRefSource, HarnessId, MangosteenError,
    MangosteenErrorCode, MangosteenResult, ModelTarget, PrivacyMode, ReviewFindingDisposition,
    RunStatus, TaskBranchMode, TaskFileMention, TaskHandoffOriginMode, TaskInteractionMode,
    TaskPasteBlockHint, TaskRewindMode, TaskStatus, TaskTier,
};
use regex::Regex;
use serde_json::{Value, json};
use url::Url;

use super::shared::{
    ProjectApiContext, bytes_response, json_response, parse_json_body, read_string_array,
};

static TASK_ITEM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/tasks/(task-[a-z0-9]{6,24})(?:/(.*))?$").expect("valid task item regex")
});
static QUEUE_ITEM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^queue/([A-Za-z0-9._-]+)(?:/(steer))?$").expect("valid queue item regex")
});
static RUN_ASSET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^runs/([A-Za-z0-9._-]+)/(log|trace|context)$").expect("valid run asset regex")
});
static TERM_ITEM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^terminals/(term-[a-z0-9]{6,24})$").expect("valid term item regex")
});
static ATT_ITEM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^attachments/([A-Za-z0-9._-]+)$").expect("valid attachment item regex")
});

fn query_param(url: &Url, key: &str) -> Option<String> {
    url.query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

fn parse_branch_mode(raw: Option<&str>) -> Option<TaskBranchMode> {
    match raw {
        Some("spawn") => Some(TaskBranchMode::Spawn),
        Some("attach") => Some(TaskBranchMode::Attach),
        Some("main_dir") => Some(TaskBranchMode::MainDir),
        _ => None,
    }
}

fn parse_branch_source(raw: Option<&str>) -> Option<BranchRefSource> {
    match raw {
        Some("remote") => Some(BranchRefSource::Remote),
        Some("local") => Some(BranchRefSource::Local),
        _ => None,
    }
}

pub async fn handle_task_routes(
    method: &Method,
    url: &Url,
    pathname: &str,
    raw_body: &[u8],
    base: &Path,
    ctx: &ProjectApiContext,
) -> MangosteenResult<Option<Response>> {
    if let Some(res) = Box::pin(handle_task_collection_routes(
        method, url, pathname, raw_body, base, ctx,
    ))
    .await?
    {
        return Ok(Some(res));
    }

    // Item routes: /api/tasks/:id[/...]
    let Some(caps) = TASK_ITEM_RE.captures(pathname) else {
        return Ok(None);
    };
    let task_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
    let sub = caps.get(2).map(|m| m.as_str()).unwrap_or("");

    if let Some(res) = Box::pin(handle_task_turn_and_rewind_routes(
        method, url, task_id, sub, raw_body, base, ctx,
    ))
    .await?
    {
        return Ok(Some(res));
    }
    if let Some(res) = Box::pin(handle_task_lifecycle_and_queue_routes(
        method, url, task_id, sub, raw_body, base, ctx,
    ))
    .await?
    {
        return Ok(Some(res));
    }
    Box::pin(handle_task_workspace_and_asset_routes(
        method, url, task_id, sub, raw_body, base, ctx,
    ))
    .await
}

async fn handle_task_collection_routes(
    method: &Method,
    url: &Url,
    pathname: &str,
    raw_body: &[u8],
    base: &Path,
    ctx: &ProjectApiContext,
) -> MangosteenResult<Option<Response>> {
    // Collection: GET /api/tasks
    if *method == Method::GET && pathname == "/api/tasks" {
        let scope = match query_param(url, "scope").as_deref() {
            Some("closed") => ListTasksScope::Closed,
            Some("all") => ListTasksScope::All,
            _ => ListTasksScope::Open,
        };
        let query = query_param(url, "q");
        let runtime = ctx.executor.get_runtime_signals_for_root(base);
        let items = list_tasks(
            base,
            &ListTasksOptions {
                scope,
                query: query.as_deref(),
                runtime_by_task_id: Some(&runtime),
            },
        )?;
        return Ok(Some(json_response(
            json!({ "items": items }),
            StatusCode::OK,
        )));
    }

    // Collection: POST /api/tasks
    if *method == Method::POST && pathname == "/api/tasks" {
        let body = parse_json_body(raw_body)?;

        if !is_project_initialized(base) {
            init_project(
                base,
                InitProjectInput {
                    privacy_mode: Some(PrivacyMode::Local),
                    ..Default::default()
                },
            )
            .await?;
            ctx.ensure_watcher(base);
            ctx.broadcast(json!({
                "type": "project.updated",
                "root": base.to_string_lossy(),
            }));
        }

        let is_general = is_general_workspace(base);
        let requested_branch_mode =
            parse_branch_mode(body.get("branchMode").and_then(Value::as_str));
        let resolved_branch_mode = if is_general {
            TaskBranchMode::MainDir
        } else if let Some(bm) = requested_branch_mode {
            bm
        } else if body.get("useWorktree").and_then(Value::as_bool) == Some(false) {
            TaskBranchMode::MainDir
        } else {
            TaskBranchMode::Spawn
        };
        let use_worktree = !is_general && resolved_branch_mode != TaskBranchMode::MainDir;
        let explicit_branch = body
            .get("branch")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let explicit_base_branch = body
            .get("baseBranch")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let branch_source = parse_branch_source(body.get("branchSource").and_then(Value::as_str));

        let title = body
            .get("title")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let initial_prompt = body
            .get("initialPrompt")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let mode: Option<TaskInteractionMode> = body
            .get("mode")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let tier: Option<TaskTier> = body
            .get("tier")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let mentions: Option<Vec<TaskFileMention>> = body
            .get("mentions")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let paste_block_hints: Option<Vec<TaskPasteBlockHint>> = body
            .get("pasteBlockHints")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let runner_override: Option<ModelTarget> = body
            .get("runnerOverride")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let skill_name = body
            .get("skillName")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let attachment_ids = read_string_array(body.get("stagedAttachmentIds"), 12);

        let _main_dir_guard = if !is_general && resolved_branch_mode == TaskBranchMode::MainDir {
            let lock = ctx.main_dir_lock(base);
            Some(lock.lock_owned().await)
        } else {
            None
        };

        let mut main_dir_branch: Option<String> = None;
        let mut main_dir_head: Option<String> = None;
        if !is_general && resolved_branch_mode == TaskBranchMode::MainDir {
            if let Some(branch_name) = explicit_branch.clone() {
                let active_ids = ctx.executor.get_active_task_ids_for_root(base);
                let has_active_main_dir_task = !active_ids.is_empty()
                    && read_task_index(base).ok().is_some_and(|idx| {
                        idx.tasks
                            .iter()
                            .any(|t| active_ids.contains(&t.id) && t.worktree_path.is_none())
                    });
                let switched = checkout_main_workspace_branch(
                    base,
                    CheckoutMainBranchInput {
                        branch: branch_name,
                        source: Some(branch_source.unwrap_or(BranchRefSource::Local)),
                        remote: None,
                        has_active_main_dir_task,
                    },
                )
                .await?;
                main_dir_branch = Some(switched.branch);
                main_dir_head = switched.head;
                if switched.switched {
                    ctx.broadcast(json!({
                        "type": "project.updated",
                        "root": base.to_string_lossy(),
                    }));
                }
            } else {
                main_dir_branch = read_current_git_branch(base).await.ok().flatten();
                main_dir_head = rev_parse_commit(base, "HEAD").await;
            }
        }

        let created = create_task(
            base,
            CreateTaskInput {
                title,
                initial_prompt: initial_prompt.clone(),
                mentions: mentions.clone(),
                paste_block_hints: paste_block_hints.clone(),
                mode,
                tier,
                worktree: Some(if use_worktree {
                    CreateTaskWorktreeInput {
                        enabled: Some(true),
                        branch_mode: Some(resolved_branch_mode),
                        branch_owned: Some(resolved_branch_mode == TaskBranchMode::Spawn),
                        ..Default::default()
                    }
                } else {
                    CreateTaskWorktreeInput {
                        enabled: Some(false),
                        branch_mode: Some(TaskBranchMode::MainDir),
                        branch_owned: Some(false),
                        branch: main_dir_branch,
                        base_branch: None,
                        base_head: main_dir_head,
                        ..Default::default()
                    }
                }),
            },
        )
        .await?;

        if use_worktree {
            let strict_error = explicit_branch.is_some()
                || explicit_base_branch.is_some()
                || requested_branch_mode == Some(TaskBranchMode::Attach);
            let wt_res = create_task_worktree(
                base,
                &created.id,
                CreateTaskWorktreeOptions {
                    branch_mode: Some(if resolved_branch_mode == TaskBranchMode::Attach {
                        TaskBranchMode::Attach
                    } else {
                        TaskBranchMode::Spawn
                    }),
                    branch: explicit_branch,
                    branch_source,
                    base_branch: explicit_base_branch,
                    hub_dir: Some(ctx.hub_dir.clone()),
                    ..Default::default()
                },
            )
            .await;
            if let Err(err) = wt_res
                && strict_error
            {
                let _ = delete_task_in_hub(&ctx.hub_dir, base, &created.id).await;
                return Err(err);
            }
        }

        let claimed = if !attachment_ids.is_empty() {
            claim_task_attachments_in_hub(&ctx.hub_dir, base, &created.id, &attachment_ids).await?
        } else {
            Vec::new()
        };

        let dispatch_result = if let Some(prompt) = initial_prompt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(
                ctx.executor
                    .dispatch_task_turn(
                        base,
                        &created.id,
                        DispatchTurnInput {
                            text: prompt.to_string(),
                            mode,
                            attachments: Some(claimed),
                            mentions,
                            paste_blocks: None,
                            paste_block_hints,
                            runner_override,
                            skill_name,
                            dispatch: Some(DispatchMode::Send),
                        },
                    )
                    .await?,
            )
        } else {
            None
        };

        let runtime = ctx
            .executor
            .get_runtime_signals_for_root(base)
            .remove(&created.id)
            .unwrap_or_default();
        let detail = get_task(
            base,
            &created.id,
            &GetTaskOptions {
                runtime,
                ..Default::default()
            },
        )?;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": created.id,
        }));
        return Ok(Some(json_response(
            json!({ "detail": detail, "dispatch": dispatch_result }),
            StatusCode::CREATED,
        )));
    }

    // POST /api/tasks/import-promoted
    if *method == Method::POST && pathname == "/api/tasks/import-promoted" {
        let body = parse_json_body(raw_body)?;
        let title = body
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("转入任务")
            .to_string();
        let attachment_metadata: Option<Vec<PromotedAttachmentMetadataOverride>> = body
            .get("attachmentMetadata")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let obj = item.as_object()?;
                        let staged_id = obj.get("stagedId")?.as_str()?.to_string();
                        let source = match obj.get("source").and_then(Value::as_str) {
                            Some("assistant") => Some(AttachmentSource::Assistant),
                            Some("user") => Some(AttachmentSource::User),
                            _ => None,
                        };
                        let caption = obj
                            .get("caption")
                            .and_then(Value::as_str)
                            .map(ToString::to_string);
                        Some(PromotedAttachmentMetadataOverride {
                            staged_id,
                            source,
                            caption,
                        })
                    })
                    .collect()
            });

        let promoted = import_promoted_task_into_project(ImportPromotedTaskInput {
            target_root: base.to_path_buf(),
            title,
            use_worktree: body.get("useWorktree").and_then(Value::as_bool),
            branch_mode: parse_branch_mode(body.get("branchMode").and_then(Value::as_str)),
            branch: body
                .get("branch")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            branch_source: parse_branch_source(body.get("branchSource").and_then(Value::as_str)),
            base_branch: body
                .get("baseBranch")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            plan_markdown: body
                .get("planMarkdown")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            compacted_summary: body
                .get("compactedSummary")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            handoff_markdown: body
                .get("handoffMarkdown")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            staged_attachment_ids: Some(read_string_array(body.get("stagedAttachmentIds"), 12)),
            attachment_metadata,
            system_notice: body
                .get("systemNotice")
                .and_then(Value::as_str)
                .map(ToString::to_string),
        })
        .await?;
        ctx.ensure_watcher(base);

        let mut dispatch_result = None;
        let mut dispatch_error: Option<String> = None;
        if let Some(prompt) = body
            .get("initialPrompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let runner_override: Option<ModelTarget> = body
                .get("runnerOverride")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            match ctx
                .executor
                .dispatch_task_turn(
                    base,
                    &promoted.task.id,
                    DispatchTurnInput {
                        text: prompt.to_string(),
                        mode: Some(TaskInteractionMode::Auto),
                        attachments: None,
                        mentions: None,
                        paste_blocks: None,
                        paste_block_hints: None,
                        runner_override,
                        skill_name: None,
                        dispatch: Some(DispatchMode::Send),
                    },
                )
                .await
            {
                Ok(res) => dispatch_result = Some(res),
                Err(err) => dispatch_error = Some(err.message),
            }
        }

        let runtime = ctx
            .executor
            .get_runtime_signals_for_root(base)
            .remove(&promoted.task.id)
            .unwrap_or_default();
        let detail = get_task(
            base,
            &promoted.task.id,
            &GetTaskOptions {
                runtime,
                ..Default::default()
            },
        )?;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": promoted.task.id,
        }));
        ctx.broadcast(json!({
            "type": "project.updated",
            "root": base.to_string_lossy(),
        }));
        let mut out = json!({
            "detail": detail,
            "copiedPlan": promoted.copied_plan,
            "copiedAttachmentsCount": promoted.copied_attachments_count,
            "hasSummary": promoted.has_summary,
            "dispatch": dispatch_result,
        });
        if let Some(err) = dispatch_error
            && let Some(obj) = out.as_object_mut()
        {
            obj.insert("dispatchError".into(), Value::String(err));
        }
        return Ok(Some(json_response(out, StatusCode::CREATED)));
    }

    Ok(None)
}

async fn handle_task_turn_and_rewind_routes(
    method: &Method,
    url: &Url,
    task_id: &str,
    sub: &str,
    raw_body: &[u8],
    base: &Path,
    ctx: &ProjectApiContext,
) -> MangosteenResult<Option<Response>> {
    if *method == Method::GET && sub.is_empty() {
        let inspection = inspect_task_worktree(
            base,
            task_id,
            InspectTaskWorktreeOptions {
                sync_index: true,
                fresh: false,
            },
        )
        .await
        .ok();
        let runtime = ctx
            .executor
            .get_runtime_signals_for_root(base)
            .remove(task_id)
            .unwrap_or_default();
        let mut detail = get_task(
            base,
            task_id,
            &GetTaskOptions {
                diff_stats: inspection.as_ref().map(|i| i.diff_stats),
                current_code_tree_hash: Some(
                    inspection
                        .as_ref()
                        .and_then(|i| i.code_tree_hash.as_deref()),
                ),
                behind_commits: Some(inspection.as_ref().map(|i| i.behind_commits).unwrap_or(0)),
                current_base_branch_head: Some(
                    inspection
                        .as_ref()
                        .and_then(|i| i.current_base_branch_head.as_deref()),
                ),
                current_baseline_head: Some(
                    inspection.as_ref().and_then(|i| i.base_head.as_deref()),
                ),
                runtime,
            },
        )?;
        let latest = detail
            .state
            .runs
            .iter()
            .rfind(|r| {
                r.rewound != Some(true)
                    && r.action != AgentAction::Summarize
                    && r.action != AgentAction::Ask
            })
            .cloned();
        if let Some(latest_run) = latest
            && latest_run.status == RunStatus::Failed
        {
            detail.recovery_target = ctx
                .executor
                .recovery_target(&latest_run, &detail.state.runs);
            if latest_run
                .review_input
                .as_ref()
                .is_some_and(|ri| ri.native_read_only)
            {
                detail.native_review_targets = Some(ctx.executor.native_review_targets());
            }
        }
        let task_active_runs: Vec<_> = ctx
            .executor
            .list_active_runs(Some(base))
            .into_iter()
            .filter(|r| r.task_id == task_id)
            .collect();
        let active_run = task_active_runs
            .iter()
            .find(|r| r.action != AgentAction::Ask)
            .cloned();
        let active_oracle_run = task_active_runs
            .iter()
            .find(|r| r.action == AgentAction::Ask)
            .cloned();
        let pipeline_phase = ctx.executor.get_pipeline_phase(base, task_id);
        let preview = ctx.preview_manager.get_preview(base, task_id, "").ok();
        return Ok(Some(json_response(
            json!({
                "detail": detail,
                "activeRun": active_run,
                "activeOracleRun": active_oracle_run,
                "pipelinePhase": pipeline_phase,
                "preview": preview,
            }),
            StatusCode::OK,
        )));
    }

    if *method == Method::PATCH && sub.is_empty() {
        let body = parse_json_body(raw_body)?;
        if let Some(pinned_val) = body.get("pinned")
            && !pinned_val.is_boolean()
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "pinned 必须是布尔值",
            ));
        }
        let patch = UpdateTaskMetaPatch {
            title: body
                .get("title")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            pinned: body.get("pinned").and_then(Value::as_bool),
            mode: body
                .get("mode")
                .and_then(|v| serde_json::from_value(v.clone()).ok()),
            tier: body
                .get("tier")
                .and_then(|v| serde_json::from_value(v.clone()).ok()),
            ..Default::default()
        };
        let expected_revision = body.get("expectedRevision").and_then(Value::as_u64);
        update_task_meta(
            base,
            task_id,
            patch,
            UpdateTaskMetaOptions {
                expected_revision,
                preserve_updated_at: None,
            },
        )
        .await?;
        let runtime = ctx
            .executor
            .get_runtime_signals_for_root(base)
            .remove(task_id)
            .unwrap_or_default();
        let detail = get_task(
            base,
            task_id,
            &GetTaskOptions {
                runtime,
                ..Default::default()
            },
        )?;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        return Ok(Some(json_response(
            json!({ "detail": detail }),
            StatusCode::OK,
        )));
    }

    if *method == Method::PATCH && sub == "review-findings" {
        let body = parse_json_body(raw_body)?;
        let finding_id = body
            .get("findingId")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if finding_id.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "缺少审查问题 ID",
            ));
        }
        let disposition = match body.get("disposition").and_then(Value::as_str) {
            Some("open") => ReviewFindingDisposition::Open,
            Some("waived") => ReviewFindingDisposition::Waived,
            _ => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "disposition 必须是 open 或 waived",
                ));
            }
        };
        update_review_finding_disposition(
            base,
            task_id,
            UpdateReviewFindingDispositionInput {
                message_id: body
                    .get("messageId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string),
                review_id: body
                    .get("reviewId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string),
                finding_id: finding_id.to_string(),
                finding_index: body
                    .get("findingIndex")
                    .and_then(Value::as_u64)
                    .map(|n| n as usize),
                disposition,
                reason: body
                    .get("reason")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
            },
        )
        .await?;
        let runtime = ctx
            .executor
            .get_runtime_signals_for_root(base)
            .remove(task_id)
            .unwrap_or_default();
        let detail = get_task(
            base,
            task_id,
            &GetTaskOptions {
                runtime,
                ..Default::default()
            },
        )?;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        return Ok(Some(json_response(
            json!({ "detail": detail }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "promote-bundle" {
        if !is_general_workspace(base) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "仅支持从通用会话导出转入数据",
            ));
        }
        let body = parse_json_body(raw_body)?;
        let title = body.get("title").and_then(Value::as_str);
        let bundle = export_general_task_promote_bundle(base, task_id, title)?;
        return Ok(Some(json_response(bundle, StatusCode::OK)));
    }

    if *method == Method::POST && sub == "record-promotion" {
        if !is_general_workspace(base) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "仅支持在通用会话上记录转入结果",
            ));
        }
        let body = parse_json_body(raw_body)?;
        let target_project_id = body
            .get("projectId")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let target_task_id = body
            .get("targetTaskId")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if target_project_id.is_empty() || target_task_id.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "缺少目标项目或任务标识",
            ));
        }
        let project_name = body
            .get("projectName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&target_project_id)
            .to_string();
        let target_task_title = body
            .get("targetTaskTitle")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&target_task_id)
            .to_string();
        let close_source = body.get("closeSource").and_then(Value::as_bool);
        let profile_id = body
            .get("profileId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let expected_source_revision = body.get("expectedSourceRevision").and_then(Value::as_u64);
        let on_source_updated = |src_root: &Path, src_tid: &str| {
            ctx.broadcast(json!({
                "type": "task.updated",
                "root": src_root.to_string_lossy(),
                "taskId": src_tid,
            }));
            ctx.broadcast(json!({
                "type": "project.updated",
                "root": src_root.to_string_lossy(),
            }));
        };
        let result = finalize_source_task_promotion(
            FinalizeSourceTaskPromotionInput {
                source_root: base.to_path_buf(),
                source_task_id: task_id.to_string(),
                project_id: target_project_id,
                project_name,
                target_task_id,
                target_task_title,
                close_source,
                profile_id,
                expected_source_revision,
            },
            &ctx.executor,
            Some(&on_source_updated),
        )
        .await?;
        return Ok(Some(json_response(result, StatusCode::OK)));
    }

    if *method == Method::POST && sub == "consult" {
        let body = parse_json_body(raw_body)?;
        let question = body
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if question.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "会诊问题不能为空",
            ));
        }
        let attachment_ids = read_string_array(body.get("stagedAttachmentIds"), 12);
        let claimed = if !attachment_ids.is_empty() {
            claim_task_attachments_in_hub(&ctx.hub_dir, base, task_id, &attachment_ids).await?
        } else {
            Vec::new()
        };
        let target: Option<ModelTarget> = body
            .get("target")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let mentions: Option<Vec<TaskFileMention>> = body
            .get("mentions")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let result = ctx
            .executor
            .consult_task(
                base,
                task_id,
                ConsultTaskInput {
                    question: question.to_string(),
                    automation: false,
                    target,
                    mentions,
                    attachments: Some(claimed),
                },
            )
            .await?;
        let runtime = ctx
            .executor
            .get_runtime_signals_for_root(base)
            .remove(task_id)
            .unwrap_or_default();
        let detail = get_task(
            base,
            task_id,
            &GetTaskOptions {
                runtime,
                ..Default::default()
            },
        )?;
        return Ok(Some(json_response(
            json!({
                "runId": result.run_id,
                "target": result.target,
                "detail": detail,
            }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "retry" {
        let body = parse_json_body(raw_body)?;
        let run_id = ctx.executor.retry_review(base, task_id, &body).await?;
        return Ok(Some(json_response(
            json!({ "runId": run_id }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "turns" {
        let body = parse_json_body(raw_body)?;
        let text = body
            .get("text")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if text.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "消息内容不能为空",
            ));
        }
        let attachment_ids = read_string_array(body.get("stagedAttachmentIds"), 12);
        let claimed = if !attachment_ids.is_empty() {
            claim_task_attachments_in_hub(&ctx.hub_dir, base, task_id, &attachment_ids).await?
        } else {
            Vec::new()
        };
        let mode: Option<TaskInteractionMode> = body
            .get("mode")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let mentions: Option<Vec<TaskFileMention>> = body
            .get("mentions")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let paste_block_hints: Option<Vec<TaskPasteBlockHint>> = body
            .get("pasteBlockHints")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let runner_override: Option<ModelTarget> = body
            .get("runnerOverride")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let skill_name = body
            .get("skillName")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let dispatch = match body.get("dispatch").and_then(Value::as_str) {
            Some("steer") => DispatchMode::Steer,
            Some("queue") => DispatchMode::Queue,
            _ => DispatchMode::Send,
        };
        let result = ctx
            .executor
            .dispatch_task_turn(
                base,
                task_id,
                DispatchTurnInput {
                    text: text.to_string(),
                    mode,
                    attachments: Some(claimed),
                    mentions,
                    paste_blocks: None,
                    paste_block_hints,
                    runner_override,
                    skill_name,
                    dispatch: Some(dispatch),
                },
            )
            .await?;
        let runtime = ctx
            .executor
            .get_runtime_signals_for_root(base)
            .remove(task_id)
            .unwrap_or_default();
        let detail = get_task(
            base,
            task_id,
            &GetTaskOptions {
                runtime,
                ..Default::default()
            },
        )?;
        return Ok(Some(json_response(
            json!({ "result": result, "detail": detail }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "stop" {
        let body = parse_json_body(raw_body)?;
        let run_id = body.get("runId").and_then(Value::as_str);
        let cancelled = ctx
            .executor
            .cancel_task_run(base, task_id, run_id, Default::default())
            .await;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        return Ok(Some(json_response(
            json!({ "cancelled": cancelled }),
            StatusCode::OK,
        )));
    }

    if *method == Method::GET && sub == "rewind/preview" {
        let message_id = query_param(url, "messageId")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if message_id.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "缺少目标消息 ID",
            ));
        }
        let preview = preview_task_rewind(base, task_id, &message_id).await?;
        return Ok(Some(json_response(
            json!({ "preview": preview }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "rewind" {
        let body = parse_json_body(raw_body)?;
        let message_id = body
            .get("messageId")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if message_id.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "缺少目标消息 ID",
            ));
        }
        let mode = match body.get("mode").and_then(Value::as_str) {
            Some("conversation_only") => TaskRewindMode::ConversationOnly,
            Some("code_only") => TaskRewindMode::CodeOnly,
            _ => TaskRewindMode::ConversationAndCode,
        };
        let base_owned = base.to_path_buf();
        let tid = task_id.to_string();
        let ctx_clone = ctx.clone();

        let (result, detail) = ctx
            .executor
            .with_exclusive_task_lock(
                base,
                task_id,
                "任务正在运行或执行回退中，请先停止或等待完成后再操作",
                move || async move {
                    ctx_clone
                        .executor
                        .evict_task_workers(&base_owned, &tid, Some("rewind"));
                    let result = rewind_task_to_message(
                        &base_owned,
                        &tid,
                        RewindTaskToMessageInput { message_id, mode },
                    )
                    .await?;
                    let latest_state = read_task_state(&base_owned, &tid)?;
                    let insp = inspect_task_worktree(
                        &base_owned,
                        &tid,
                        InspectTaskWorktreeOptions {
                            sync_index: true,
                            fresh: false,
                        },
                    )
                    .await
                    .ok();
                    if let Ok(handoff_path) = task_handoff_path(&base_owned, &tid) {
                        let ws = insp.as_ref().map(|i| WorkspaceSignalSummary {
                            branch: i.branch.clone(),
                            base_branch: latest_state.worktree.base_branch.clone(),
                            diff_stats: Some(i.diff_stats),
                            changed_files: i.changed_files.clone(),
                            code_tree_hash: i.code_tree_hash.clone(),
                            behind_commits: Some(i.behind_commits),
                            current_base_branch_head: i.current_base_branch_head.clone(),
                            upstream_changed_files: None,
                            dirty: None,
                        });
                        let md = build_living_handoff_markdown(&BuildLivingHandoffInput {
                            project_root: &base_owned,
                            task: &latest_state,
                            workspace: ws.as_ref(),
                            recent_commit_subjects: None,
                            recent_commands: None,
                        });
                        let _ =
                            atomic_write_file(&handoff_path, &md, AtomicWriteOptions::default());
                    }
                    ctx_clone.broadcast(json!({
                        "type": "task.updated",
                        "root": base_owned.to_string_lossy(),
                        "taskId": tid,
                    }));
                    let runtime = ctx_clone
                        .executor
                        .get_runtime_signals_for_root(&base_owned)
                        .remove(&tid)
                        .unwrap_or_default();
                    let detail = get_task(
                        &base_owned,
                        &tid,
                        &GetTaskOptions {
                            diff_stats: Some(
                                insp.as_ref()
                                    .map(|i| i.diff_stats)
                                    .unwrap_or(result.diff_stats),
                            ),
                            current_code_tree_hash: Some(
                                insp.as_ref().and_then(|i| i.code_tree_hash.as_deref()),
                            ),
                            runtime,
                            ..Default::default()
                        },
                    )?;
                    Ok((result, detail))
                },
            )
            .await?;
        return Ok(Some(json_response(
            json!({ "result": result, "detail": detail }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "rewind/undo" {
        let body = parse_json_body(raw_body)?;
        let backup_id = body
            .get("backupId")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if backup_id.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "缺少回退备份 ID",
            ));
        }
        let base_owned = base.to_path_buf();
        let tid = task_id.to_string();
        let ctx_clone = ctx.clone();

        let resp_json = ctx
            .executor
            .with_exclusive_task_lock(
                base,
                task_id,
                "任务正在运行或执行回退中，请先停止或等待完成后再撤销回退",
                move || async move {
                    ctx_clone
                        .executor
                        .evict_task_workers(&base_owned, &tid, Some("rewind_undo"));
                    let undone = undo_task_rewind(&base_owned, &tid, &backup_id).await?;
                    let insp = inspect_task_worktree(
                        &base_owned,
                        &tid,
                        InspectTaskWorktreeOptions {
                            sync_index: true,
                            fresh: false,
                        },
                    )
                    .await
                    .ok();
                    if let Ok(handoff_path) = task_handoff_path(&base_owned, &tid) {
                        let ws = insp.as_ref().map(|i| WorkspaceSignalSummary {
                            branch: i.branch.clone(),
                            base_branch: undone.state.worktree.base_branch.clone(),
                            diff_stats: Some(i.diff_stats),
                            changed_files: i.changed_files.clone(),
                            code_tree_hash: i.code_tree_hash.clone(),
                            behind_commits: Some(i.behind_commits),
                            current_base_branch_head: i.current_base_branch_head.clone(),
                            upstream_changed_files: None,
                            dirty: None,
                        });
                        let md = build_living_handoff_markdown(&BuildLivingHandoffInput {
                            project_root: &base_owned,
                            task: &undone.state,
                            workspace: ws.as_ref(),
                            recent_commit_subjects: None,
                            recent_commands: None,
                        });
                        let _ =
                            atomic_write_file(&handoff_path, &md, AtomicWriteOptions::default());
                    }
                    ctx_clone.broadcast(json!({
                        "type": "task.updated",
                        "root": base_owned.to_string_lossy(),
                        "taskId": tid,
                    }));
                    let runtime = ctx_clone
                        .executor
                        .get_runtime_signals_for_root(&base_owned)
                        .remove(&tid)
                        .unwrap_or_default();
                    let detail = get_task(
                        &base_owned,
                        &tid,
                        &GetTaskOptions {
                            diff_stats: Some(
                                insp.as_ref()
                                    .map(|i| i.diff_stats)
                                    .unwrap_or(undone.diff_stats),
                            ),
                            current_code_tree_hash: Some(
                                insp.as_ref().and_then(|i| i.code_tree_hash.as_deref()),
                            ),
                            runtime,
                            ..Default::default()
                        },
                    )?;
                    Ok(json!({
                        "restoredCode": undone.restored_code,
                        "restoredPlan": undone.restored_plan,
                        "diffStats": undone.diff_stats,
                        "detail": detail,
                    }))
                },
            )
            .await?;
        return Ok(Some(json_response(resp_json, StatusCode::OK)));
    }

    Ok(None)
}

async fn handle_task_lifecycle_and_queue_routes(
    method: &Method,
    url: &Url,
    task_id: &str,
    sub: &str,
    raw_body: &[u8],
    base: &Path,
    ctx: &ProjectApiContext,
) -> MangosteenResult<Option<Response>> {
    if *method == Method::POST && sub == "attention/dismiss" {
        update_task_meta(
            base,
            task_id,
            UpdateTaskMetaPatch {
                attention_reason: Some(None),
                ..Default::default()
            },
            UpdateTaskMetaOptions::default(),
        )
        .await?;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        let runtime = ctx
            .executor
            .get_runtime_signals_for_root(base)
            .remove(task_id)
            .unwrap_or_default();
        let detail = get_task(
            base,
            task_id,
            &GetTaskOptions {
                runtime,
                ..Default::default()
            },
        )?;
        return Ok(Some(json_response(
            json!({ "detail": detail }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "queue/drain" {
        update_task_meta(
            base,
            task_id,
            UpdateTaskMetaPatch {
                attention_reason: Some(None),
                ..Default::default()
            },
            UpdateTaskMetaOptions::default(),
        )
        .await?;
        ctx.executor.resume_queued_turns(base, task_id).await;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        let runtime = ctx
            .executor
            .get_runtime_signals_for_root(base)
            .remove(task_id)
            .unwrap_or_default();
        let detail = get_task(
            base,
            task_id,
            &GetTaskOptions {
                runtime,
                ..Default::default()
            },
        )?;
        return Ok(Some(json_response(
            json!({ "detail": detail }),
            StatusCode::OK,
        )));
    }

    if *method == Method::DELETE && sub == "queue" {
        clear_queued_turns(base, task_id).await?;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        let runtime = ctx
            .executor
            .get_runtime_signals_for_root(base)
            .remove(task_id)
            .unwrap_or_default();
        let detail = get_task(
            base,
            task_id,
            &GetTaskOptions {
                runtime,
                ..Default::default()
            },
        )?;
        return Ok(Some(json_response(
            json!({ "detail": detail }),
            StatusCode::OK,
        )));
    }

    if let Some(q_caps) = QUEUE_ITEM_RE.captures(sub) {
        let queued_id = q_caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let action = q_caps.get(2).map(|m| m.as_str());
        if *method == Method::DELETE && action.is_none() {
            remove_queued_turn(base, task_id, queued_id).await?;
            ctx.broadcast(json!({
                "type": "task.updated",
                "root": base.to_string_lossy(),
                "taskId": task_id,
            }));
            let runtime = ctx
                .executor
                .get_runtime_signals_for_root(base)
                .remove(task_id)
                .unwrap_or_default();
            let detail = get_task(
                base,
                task_id,
                &GetTaskOptions {
                    runtime,
                    ..Default::default()
                },
            )?;
            return Ok(Some(json_response(
                json!({ "detail": detail }),
                StatusCode::OK,
            )));
        }
        if *method == Method::PATCH && action.is_none() {
            let body = parse_json_body(raw_body)?;
            let text = body
                .get("text")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if text.is_empty() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "消息内容不能为空",
                ));
            }
            update_queued_turn(base, task_id, queued_id, text).await?;
            ctx.broadcast(json!({
                "type": "task.updated",
                "root": base.to_string_lossy(),
                "taskId": task_id,
            }));
            let runtime = ctx
                .executor
                .get_runtime_signals_for_root(base)
                .remove(task_id)
                .unwrap_or_default();
            let detail = get_task(
                base,
                task_id,
                &GetTaskOptions {
                    runtime,
                    ..Default::default()
                },
            )?;
            return Ok(Some(json_response(
                json!({ "detail": detail }),
                StatusCode::OK,
            )));
        }
        if *method == Method::POST && action == Some("steer") {
            let state = read_task_state(base, task_id)?;
            let item = state
                .queued_turns
                .into_iter()
                .find(|q| q.id == queued_id)
                .ok_or_else(|| {
                    MangosteenError::new(MangosteenErrorCode::NotFound, "排队消息不存在")
                })?;
            remove_queued_turn(base, task_id, queued_id).await?;
            let result = ctx
                .executor
                .dispatch_task_turn(
                    base,
                    task_id,
                    DispatchTurnInput {
                        text: item.text,
                        mode: Some(item.mode),
                        attachments: item.attachments,
                        mentions: item.mentions,
                        paste_blocks: None,
                        paste_block_hints: None,
                        runner_override: item.runner_override,
                        skill_name: item.skill_name,
                        dispatch: Some(DispatchMode::Steer),
                    },
                )
                .await?;
            ctx.broadcast(json!({
                "type": "task.updated",
                "root": base.to_string_lossy(),
                "taskId": task_id,
            }));
            let runtime = ctx
                .executor
                .get_runtime_signals_for_root(base)
                .remove(task_id)
                .unwrap_or_default();
            let detail = get_task(
                base,
                task_id,
                &GetTaskOptions {
                    runtime,
                    ..Default::default()
                },
            )?;
            return Ok(Some(json_response(
                json!({ "result": result, "detail": detail }),
                StatusCode::OK,
            )));
        }
    }

    if *method == Method::POST && sub == "close" {
        let body = parse_json_body(raw_body)?;
        let discard_worktree = body.get("discardWorktree").and_then(Value::as_bool);
        if discard_worktree.is_none() {
            let check = cleanup_task_worktree(
                base,
                task_id,
                CleanupTaskWorktreeOptions {
                    dry_run: true,
                    ..Default::default()
                },
            )
            .await?;
            if check.had_unsaved_work {
                return Ok(Some(json_response(
                    json!({
                        "needsWorktreeDecision": true,
                        "message": "此任务沙箱中存在未合并代码改动，请选择保留 Worktree 仅关闭，或丢弃改动并清理磁盘",
                    }),
                    StatusCode::CONFLICT,
                )));
            }
        }
        let base_owned = base.to_path_buf();
        let tid = task_id.to_string();
        let ctx_clone = ctx.clone();
        let res = ctx
            .executor
            .with_task_drain_lock(
                base,
                task_id,
                discard_worktree == Some(true),
                Some(5_000),
                move || async move {
                    ctx_clone
                        .executor
                        .evict_task_workers(&base_owned, &tid, Some("task_close"));
                    let _ = ctx_clone.preview_manager.stop_preview(
                        &base_owned,
                        &tid,
                        StopPreviewReason::Cleanup,
                    );
                    let cleanup = cleanup_task_worktree(
                        &base_owned,
                        &tid,
                        CleanupTaskWorktreeOptions {
                            force: discard_worktree == Some(true),
                            delete_branch: true,
                            ..Default::default()
                        },
                    )
                    .await?;
                    if cleanup.cleaned
                        && let Some(tm) = &ctx_clone.terminal_manager
                    {
                        let _ = tm.close_by_task(&base_owned, &tid);
                    }
                    if cleanup.had_unsaved_work && discard_worktree.is_none() {
                        return Ok(json_response(
                            json!({
                                "needsWorktreeDecision": true,
                                "message": "此任务沙箱中存在未合并代码改动，请选择保留 Worktree 仅关闭，或丢弃改动并清理磁盘",
                            }),
                            StatusCode::CONFLICT,
                        ));
                    }
                    close_task(&base_owned, &tid).await?;
                    ctx_clone.broadcast(json!({
                        "type": "task.updated",
                        "root": base_owned.to_string_lossy(),
                        "taskId": tid,
                    }));
                    let detail = get_task(&base_owned, &tid, &GetTaskOptions::default())?;
                    Ok(json_response(
                        json!({
                            "detail": detail,
                            "worktreeCleaned": cleanup.cleaned,
                        }),
                        StatusCode::OK,
                    ))
                },
            )
            .await?;
        return Ok(Some(res));
    }

    if *method == Method::POST && sub == "reopen" {
        reopen_task(base, task_id).await?;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        let detail = get_task(base, task_id, &GetTaskOptions::default())?;
        return Ok(Some(json_response(
            json!({ "detail": detail }),
            StatusCode::OK,
        )));
    }

    if *method == Method::DELETE && sub.is_empty() {
        let force = query_param(url, "force").as_deref() == Some("1");
        let base_owned = base.to_path_buf();
        let tid = task_id.to_string();
        let ctx_clone = ctx.clone();
        let res = ctx
            .executor
            .with_task_drain_lock(base, task_id, force, Some(5_000), move || async move {
                ctx_clone
                    .executor
                    .evict_task_workers(&base_owned, &tid, Some("task_delete"));
                let _ = ctx_clone.preview_manager.stop_preview(
                    &base_owned,
                    &tid,
                    StopPreviewReason::Cleanup,
                );
                if let Some(tm) = &ctx_clone.terminal_manager {
                    let _ = tm.close_by_task(&base_owned, &tid);
                }
                let cleanup = cleanup_task_worktree(
                    &base_owned,
                    &tid,
                    CleanupTaskWorktreeOptions {
                        force,
                        delete_branch: true,
                        ..Default::default()
                    },
                )
                .await?;
                if cleanup.had_unsaved_work && !force {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::Conflict,
                        "沙箱内存在未合并代码改动，请确认后再强制删除任务",
                    ));
                }
                delete_task_in_hub(&ctx_clone.hub_dir, &base_owned, &tid).await?;
                ctx_clone.broadcast(json!({
                    "type": "task.deleted",
                    "root": base_owned.to_string_lossy(),
                    "taskId": tid,
                }));
                Ok(json_response(json!({ "deleted": true }), StatusCode::OK))
            })
            .await?;
        return Ok(Some(res));
    }

    Ok(None)
}

async fn handle_task_workspace_and_asset_routes(
    method: &Method,
    url: &Url,
    task_id: &str,
    sub: &str,
    raw_body: &[u8],
    base: &Path,
    ctx: &ProjectApiContext,
) -> MangosteenResult<Option<Response>> {
    if sub == "plan" {
        if *method == Method::GET {
            let md = read_task_plan_markdown(base, task_id)?;
            return Ok(Some(json_response(
                json!({ "planMarkdown": md }),
                StatusCode::OK,
            )));
        }
        if *method == Method::PUT {
            let body = parse_json_body(raw_body)?;
            let md = body.get("markdown").and_then(Value::as_str).unwrap_or("");
            save_task_plan(base, task_id, md).await?;
            ctx.broadcast(json!({
                "type": "task.updated",
                "root": base.to_string_lossy(),
                "taskId": task_id,
            }));
            let saved = read_task_plan_markdown(base, task_id)?;
            return Ok(Some(json_response(
                json!({ "planMarkdown": saved }),
                StatusCode::OK,
            )));
        }
        if *method == Method::DELETE {
            delete_task_plan(base, task_id).await?;
            ctx.broadcast(json!({
                "type": "task.updated",
                "root": base.to_string_lossy(),
                "taskId": task_id,
            }));
            return Ok(Some(json_response(
                json!({ "planMarkdown": Value::Null }),
                StatusCode::OK,
            )));
        }
    }

    if *method == Method::GET && sub == "files" {
        let q = query_param(url, "q").unwrap_or_default();
        let state = read_task_state(base, task_id)?;
        let code_root = resolve_task_code_root(
            base,
            &state.worktree,
            Some(task_id),
            ResolveTaskCodeRootOptions {
                create_scratch: false,
                hub_dir: Some(ctx.hub_dir.clone()),
            },
        )?;
        if !code_root.exists() {
            return Ok(Some(json_response(json!({ "files": [] }), StatusCode::OK)));
        }
        let files = list_code_root_files(&code_root, &q, 40)?;
        return Ok(Some(json_response(
            json!({ "files": files }),
            StatusCode::OK,
        )));
    }

    if *method == Method::GET && sub == "repo-file" {
        let raw_rel = query_param(url, "path").unwrap_or_default();
        let preview = read_task_repo_file_preview(base, task_id, &raw_rel).await?;
        return Ok(Some(json_response(preview, StatusCode::OK)));
    }

    if *method == Method::GET && sub == "scratch-files" {
        if !is_general_workspace(base) {
            return Ok(Some(json_response(json!({ "files": [] }), StatusCode::OK)));
        }
        read_task_state(base, task_id)?;
        let files = list_general_task_scratch_files_in_hub(&ctx.hub_dir, task_id, 200)?;
        return Ok(Some(json_response(
            json!({ "files": files }),
            StatusCode::OK,
        )));
    }

    if *method == Method::GET && sub == "scratch-files/content" {
        if !is_general_workspace(base) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "仅通用会话支持临时文件浏览",
            ));
        }
        read_task_state(base, task_id)?;
        let rel_path = query_param(url, "path").unwrap_or_default();
        let download = query_param(url, "download").as_deref() == Some("1");
        let raw = query_param(url, "raw").as_deref() == Some("1");
        let file = read_general_task_scratch_file_in_hub(
            &ctx.hub_dir,
            task_id,
            &rel_path,
            ReadScratchFileOptions { download, raw },
        )?;
        if download || raw {
            return Ok(Some(bytes_response(
                file.bytes,
                StatusCode::OK,
                &file.headers,
            )));
        }
        return Ok(Some(json_response(
            json!({
                "file": file.entry,
                "content": file.text,
                "truncated": file.truncated,
            }),
            StatusCode::OK,
        )));
    }

    if *method == Method::GET && sub == "context/preview" {
        let harness_param = query_param(url, "harness").map(|s| s.trim().to_string());
        let model_param = query_param(url, "model").map(|s| s.trim().to_string());
        let mode_param = query_param(url, "mode").map(|s| s.trim().to_string());
        let target = match (harness_param, model_param) {
            (Some(h), Some(m)) if !h.is_empty() && !m.is_empty() => {
                serde_json::from_value::<HarnessId>(Value::String(h))
                    .ok()
                    .map(|harness| ModelTarget {
                        harness,
                        model: m,
                        reasoning_effort: None,
                    })
            }
            _ => None,
        };
        let mode = match mode_param.as_deref() {
            Some("plan") => Some(TaskInteractionMode::Plan),
            Some("auto") => Some(TaskInteractionMode::Auto),
            _ => None,
        };
        let preview = ctx
            .executor
            .preview_next_turn_context(
                base,
                task_id,
                PreviewNextTurnContextOptions {
                    target,
                    mode,
                    user_text: None,
                },
            )
            .await?;
        return Ok(Some(json_response(
            json!({ "preview": preview }),
            StatusCode::OK,
        )));
    }

    if *method == Method::GET && sub == "handoff/preview" {
        let goal = query_param(url, "goal");
        let preview = preview_task_handoff(base, task_id, goal.as_deref()).await?;
        return Ok(Some(json_response(
            json!({ "preview": preview }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "handoff" {
        let body = parse_json_body(raw_body)?;
        let origin_mode: Option<TaskHandoffOriginMode> = body
            .get("originMode")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        let runner_override: Option<ModelTarget> = body
            .get("runnerOverride")
            .and_then(|v| serde_json::from_value(v.clone()).ok());

        let on_source = |root: &Path, src_id: &str| {
            ctx.broadcast(json!({
                "type": "task.updated",
                "root": root.to_string_lossy(),
                "taskId": src_id,
            }));
        };
        let on_target = |root: &Path, new_task_id: &str| {
            ctx.broadcast(json!({
                "type": "task.updated",
                "root": root.to_string_lossy(),
                "taskId": new_task_id,
            }));
            ctx.broadcast(json!({
                "type": "project.updated",
                "root": root.to_string_lossy(),
            }));
        };
        let result = create_handed_off_task(
            CreateHandedOffTaskInput {
                project_root: base.to_path_buf(),
                source_task_id: task_id.to_string(),
                title: body
                    .get("title")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                goal: body
                    .get("goal")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                brief_markdown: body
                    .get("briefMarkdown")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                origin_mode,
                copy_plan: body.get("copyPlan").and_then(Value::as_bool),
                close_source: body.get("closeSource").and_then(Value::as_bool),
                initial_prompt: body
                    .get("initialPrompt")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                runner_override,
            },
            CreateHandedOffTaskDeps {
                executor: &ctx.executor,
                on_source_updated: Some(&on_source),
                on_target_created: Some(&on_target),
            },
        )
        .await?;
        return Ok(Some(json_response(result, StatusCode::CREATED)));
    }

    if *method == Method::GET
        && let Some(r_caps) = RUN_ASSET_RE.captures(sub)
    {
        let run_id = r_caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let kind = r_caps.get(2).map(|m| m.as_str()).unwrap_or("");
        if kind == "log" {
            let log = ctx.executor.read_run_log(base, task_id, run_id);
            return Ok(Some(json_response(json!({ "log": log }), StatusCode::OK)));
        }
        if kind == "context" {
            let context = ctx.executor.read_run_context(base, task_id, run_id);
            return Ok(Some(json_response(
                json!({ "context": context, "hasContext": context.is_some() }),
                StatusCode::OK,
            )));
        }
        let (events, truncated) = ctx.executor.read_run_trace(base, task_id, run_id);
        return Ok(Some(json_response(
            json!({ "events": events, "truncated": truncated }),
            StatusCode::OK,
        )));
    }

    if sub == "terminals"
        && let Some(tm) = &ctx.terminal_manager
    {
        if *method == Method::GET {
            let terminals = tm.list_by_task(base, task_id)?;
            return Ok(Some(json_response(
                json!({ "terminals": terminals }),
                StatusCode::OK,
            )));
        }
        if *method == Method::POST {
            let body = parse_json_body(raw_body)?;
            let state = read_task_state(base, task_id)?;
            if state.status == TaskStatus::Closed {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidTransition,
                    "任务已关闭，请先重新打开后再打开工作区终端",
                ));
            }
            let cwd = if !is_general_workspace(base) {
                ensure_task_worktree_mounted(
                    base,
                    task_id,
                    EnsureTaskWorktreeMountedOptions {
                        active_task_ids: Some(ctx.executor.get_active_task_ids_for_root(base)),
                        hub_dir: Some(ctx.hub_dir.clone()),
                        ..Default::default()
                    },
                )
                .await?
                .code_root
            } else {
                resolve_task_code_root(
                    base,
                    &state.worktree,
                    Some(task_id),
                    ResolveTaskCodeRootOptions {
                        create_scratch: true,
                        hub_dir: Some(ctx.hub_dir.clone()),
                    },
                )?
            };
            let terminal = tm.create_or_get(CreateTerminalOptions {
                project_root: base.to_path_buf(),
                task_id: task_id.to_string(),
                cwd,
                cols: body.get("cols").and_then(Value::as_i64),
                rows: body.get("rows").and_then(Value::as_i64),
                reuse_existing: body
                    .get("reuseExisting")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
                shell: None,
            })?;
            return Ok(Some(json_response(
                json!({ "terminal": terminal }),
                StatusCode::CREATED,
            )));
        }
    }

    if *method == Method::DELETE
        && let Some(t_caps) = TERM_ITEM_RE.captures(sub)
        && let Some(tm) = &ctx.terminal_manager
    {
        let term_id = t_caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let info = tm.get_info(term_id);
        let base_str = base.to_string_lossy();
        match info {
            Some(i) if i.task_id == task_id && i.project_root == base_str => {
                return Ok(Some(json_response(
                    json!({ "closed": tm.close(term_id) }),
                    StatusCode::OK,
                )));
            }
            _ => {
                return Ok(Some(json_response(
                    json!({ "closed": false }),
                    StatusCode::NOT_FOUND,
                )));
            }
        }
    }

    if let Some(a_caps) = ATT_ITEM_RE.captures(sub) {
        let att_id = a_caps.get(1).map(|m| m.as_str()).unwrap_or("");
        if *method == Method::GET {
            let served = serve_task_attachment(base, task_id, att_id)?;
            return Ok(Some(bytes_response(
                served.bytes,
                StatusCode::OK,
                &served.headers,
            )));
        }
        if *method == Method::DELETE {
            delete_task_attachment(base, task_id, att_id).await?;
            ctx.broadcast(json!({
                "type": "task.updated",
                "root": base.to_string_lossy(),
                "taskId": task_id,
            }));
            return Ok(Some(json_response(
                json!({ "deleted": true }),
                StatusCode::OK,
            )));
        }
    }

    Ok(None)
}
