//! Task diff, checks, delivery (suggest/merge/commit/push/pr/sync-pr), worktree operations,
//! and sandbox preview routes.
//!
//! Mirrors `src/server/project_api/task_delivery_routes.ts`.

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, LazyLock};

use axum::http::{Method, StatusCode};
use axum::response::Response;
use mgs_core::engine::{
    CleanupTaskWorktreeOptions, CommitTaskAttachedBranchOptions, CreateTaskPrOptions,
    GetTaskDiffOptions, GetTaskOptions, InspectTaskWorktreeOptions, MergeTaskToMainOptions,
    PushTaskDeliveryOptions, ResolveTaskCodeRootOptions, ServeTaskDiffImageOptions,
    SyncTaskPrStatusOptions, cleanup_task_worktree, commit_task_attached_branch, create_task_pr,
    get_task, get_task_diff, inspect_task_worktree, is_general_workspace, merge_task_to_main,
    push_task_delivery_to_remote, read_project_meta, read_task_index, read_task_state,
    resolve_task_code_root, rollback_task_to_wip_checkpoint, serve_task_diff_image,
    sync_task_pr_status, sync_task_worktree_with_main, task_checks_dir,
};
use mgs_core::fs::read_bounded_text;
use mgs_core::github::GitHubCommandDeps;
use mgs_core::validate::validate_model_target;
use mgs_hub::executor::{DeliverySummarizeOptions, ManualTaskChecksOptions};
use mgs_hub::preview::{
    SandboxPreviewState, StartPreviewInput, StopPreviewReason, detect_default_preview_command,
};
use mgs_protocol::{MAX_CHECK_LOG_BYTES, MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde_json::{Value, json};
use url::Url;

use super::shared::{
    ProjectApiContext, bytes_response, json_response, parse_json_body, read_string_array,
};

static TASK_SUB_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/tasks/(task-[a-z0-9]{6,24})/(.*)$").expect("valid task sub regex")
});

static CHECK_LOG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^checks/([A-Za-z0-9._-]+)/log$").expect("valid check log regex"));

fn query_param(url: &Url, key: &str) -> Option<String> {
    url.query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

pub async fn handle_task_delivery_routes(
    method: &Method,
    url: &Url,
    pathname: &str,
    raw_body: &[u8],
    base: &Path,
    ctx: &ProjectApiContext,
) -> MangosteenResult<Option<Response>> {
    let Some(caps) = TASK_SUB_RE.captures(pathname) else {
        return Ok(None);
    };
    let task_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
    let sub = caps.get(2).map(|m| m.as_str()).unwrap_or("");

    if *method == Method::GET && sub == "diff" {
        let scope = query_param(url, "scope");
        let commit = query_param(url, "commit");
        let diff = get_task_diff(
            base,
            task_id,
            GetTaskDiffOptions {
                sync_index: true,
                scope,
                commit,
            },
        )
        .await?;
        return Ok(Some(json_response(diff, StatusCode::OK)));
    }

    if *method == Method::GET && sub == "diff/file" {
        let rel_path = query_param(url, "path").unwrap_or_default();
        let download = query_param(url, "download").as_deref() == Some("1");
        let served = serve_task_diff_image(
            base,
            task_id,
            &rel_path,
            ServeTaskDiffImageOptions { download },
        )
        .await?;
        return Ok(Some(bytes_response(
            served.bytes,
            StatusCode::OK,
            &served.headers,
        )));
    }

    if *method == Method::POST && sub == "checks" {
        let body = parse_json_body(raw_body)?;
        let check_ids = body.get("checkIds").map(|v| read_string_array(Some(v), 64));
        let post_system_message =
            body.get("postSystemMessage").and_then(Value::as_bool) == Some(true);
        let force_fresh = body.get("forceFresh").and_then(Value::as_bool) == Some(true);
        let snapshot = ctx
            .executor
            .run_manual_task_checks(
                base,
                task_id,
                ManualTaskChecksOptions {
                    check_ids,
                    post_system_message,
                    force_fresh,
                },
            )
            .await?;
        let inspection = inspect_task_worktree(
            base,
            task_id,
            InspectTaskWorktreeOptions {
                sync_index: false,
                fresh: false,
            },
        )
        .await
        .ok();
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        let detail = get_task(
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
                ..Default::default()
            },
        )?;
        return Ok(Some(json_response(
            json!({ "snapshot": snapshot, "detail": detail }),
            StatusCode::OK,
        )));
    }

    if *method == Method::GET
        && let Some(log_caps) = CHECK_LOG_RE.captures(sub)
    {
        let result_id = log_caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let file_path = task_checks_dir(base, task_id)?.join(format!("{result_id}.log"));
        if !file_path.exists() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                "未找到该检查项的原始日志",
            ));
        }
        let log = read_bounded_text(&file_path, MAX_CHECK_LOG_BYTES)?;
        return Ok(Some(json_response(json!({ "log": log }), StatusCode::OK)));
    }

    if *method == Method::POST && sub == "deliver/suggest" {
        if is_general_workspace(base) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "通用会话未绑定代码项目，不支持生成交付文本",
            ));
        }
        let body = parse_json_body(raw_body)?;
        let target = match body.get("target") {
            Some(v) if !v.is_null() => Some(validate_model_target(v, "deliver.suggest.target")?),
            Some(_) => Some(validate_model_target(
                &Value::Null,
                "deliver.suggest.target",
            )?),
            None => None,
        };
        let force = body.get("force").and_then(Value::as_bool) == Some(true);
        let res = ctx
            .executor
            .summarize_delivery(
                base,
                task_id,
                DeliverySummarizeOptions {
                    target,
                    force,
                    timeout_ms: None,
                },
            )
            .await?;
        return Ok(Some(json_response(res, StatusCode::OK)));
    }

    if *method == Method::POST && sub == "deliver/merge" {
        let body = parse_json_body(raw_body)?;
        let commit_message = body
            .get("commitMessage")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let target_branch = body
            .get("targetBranch")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let delete_source_branch =
            body.get("deleteSourceBranch").and_then(Value::as_bool) == Some(true);
        let push = body.get("push").and_then(Value::as_bool) == Some(true);
        let remote = body
            .get("remote")
            .and_then(Value::as_str)
            .map(ToString::to_string);

        let base_owned = base.to_path_buf();
        let tid = task_id.to_string();
        let ctx_clone = ctx.clone();

        let (res, active_ids) = ctx
            .executor
            .with_exclusive_task_lock(
                base,
                task_id,
                "任务正在运行中，请等待当前运行完成或停止后再合入分支",
                move || async move {
                    ctx_clone
                        .executor
                        .evict_task_workers(&base_owned, &tid, Some("deliver_merge"));
                    let _ = ctx_clone.preview_manager.stop_preview(
                        &base_owned,
                        &tid,
                        StopPreviewReason::Cleanup,
                    );
                    if let Some(tm) = &ctx_clone.terminal_manager {
                        let _ = tm.close_by_task(&base_owned, &tid);
                    }
                    let mut ids = ctx_clone.executor.get_active_task_ids_for_root(&base_owned);
                    ids.remove(&tid);
                    let merged = merge_task_to_main(
                        &base_owned,
                        &tid,
                        MergeTaskToMainOptions {
                            commit_message,
                            target_branch,
                            delete_source_branch,
                            push,
                            remote,
                            active_task_ids: Some(ids.clone()),
                        },
                    )
                    .await?;
                    Ok((merged, ids))
                },
            )
            .await?;

        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        let mut sibling_ids = HashSet::new();
        for item in &res.cascade_results {
            if item.task_id != task_id {
                sibling_ids.insert(item.task_id.clone());
            }
        }
        for active_id in active_ids {
            if active_id != task_id {
                sibling_ids.insert(active_id);
            }
        }
        for sibling_id in sibling_ids {
            ctx.broadcast(json!({
                "type": "task.updated",
                "root": base.to_string_lossy(),
                "taskId": sibling_id,
            }));
        }
        ctx.broadcast(json!({
            "type": "project.updated",
            "root": base.to_string_lossy(),
        }));
        let detail = get_task(base, task_id, &GetTaskOptions::default())?;
        return Ok(Some(json_response(
            json!({
                "delivery": res.delivery,
                "cascadeResults": res.cascade_results,
                "detail": detail,
            }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "deliver/commit" {
        let body = parse_json_body(raw_body)?;
        let commit_message = body
            .get("commitMessage")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let push = body.get("push").and_then(Value::as_bool) == Some(true);
        let remote = body
            .get("remote")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let release = body
            .get("releaseLocalWorktree")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        let base_owned = base.to_path_buf();
        let tid = task_id.to_string();
        let ctx_clone = ctx.clone();

        let res = ctx
            .executor
            .with_exclusive_task_lock(
                base,
                task_id,
                "任务正在运行中，请等待当前运行完成或停止后再整理提交",
                move || async move {
                    if release {
                        ctx_clone.executor.evict_task_workers(
                            &base_owned,
                            &tid,
                            Some("deliver_commit"),
                        );
                        let _ = ctx_clone.preview_manager.stop_preview(
                            &base_owned,
                            &tid,
                            StopPreviewReason::Cleanup,
                        );
                        if let Some(tm) = &ctx_clone.terminal_manager {
                            let _ = tm.close_by_task(&base_owned, &tid);
                        }
                    }
                    commit_task_attached_branch(
                        &base_owned,
                        &tid,
                        CommitTaskAttachedBranchOptions {
                            commit_message,
                            push,
                            remote,
                            release_local_worktree: Some(release),
                        },
                    )
                    .await
                },
            )
            .await?;

        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        ctx.broadcast(json!({
            "type": "project.updated",
            "root": base.to_string_lossy(),
        }));
        let diff_stats = read_task_index(base)
            .ok()
            .and_then(|idx| idx.tasks.into_iter().find(|t| t.id == task_id))
            .map(|t| t.diff_stats);
        let detail = get_task(
            base,
            task_id,
            &GetTaskOptions {
                diff_stats,
                ..Default::default()
            },
        )?;
        return Ok(Some(json_response(
            json!({
                "delivery": res.delivery,
                "detail": detail,
            }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "deliver/push" {
        let body = parse_json_body(raw_body)?;
        let remote = body
            .get("remote")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let expected_commit_hash = body
            .get("expectedCommitHash")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let res = push_task_delivery_to_remote(
            base,
            task_id,
            PushTaskDeliveryOptions {
                remote,
                expected_commit_hash,
            },
        )
        .await?;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        ctx.broadcast(json!({
            "type": "project.updated",
            "root": base.to_string_lossy(),
        }));
        let detail = get_task(base, task_id, &GetTaskOptions::default())?;
        return Ok(Some(json_response(
            json!({
                "delivery": res.delivery,
                "detail": detail,
            }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "deliver/pr" {
        let body = parse_json_body(raw_body)?;
        let commit_message = body
            .get("commitMessage")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let pr_title = body
            .get("prTitle")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let pr_body = body
            .get("prBody")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let base_branch = body
            .get("baseBranch")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let release_local_worktree =
            body.get("releaseLocalWorktree").and_then(Value::as_bool) == Some(true);

        let base_owned = base.to_path_buf();
        let tid = task_id.to_string();
        let ctx_clone = ctx.clone();

        let res = ctx
            .executor
            .with_exclusive_task_lock(
                base,
                task_id,
                "任务正在运行中，请等待当前运行完成或停止后再创建或更新 PR",
                move || async move {
                    if release_local_worktree {
                        ctx_clone.executor.evict_task_workers(
                            &base_owned,
                            &tid,
                            Some("deliver_pr"),
                        );
                        let _ = ctx_clone.preview_manager.stop_preview(
                            &base_owned,
                            &tid,
                            StopPreviewReason::Cleanup,
                        );
                        if let Some(tm) = &ctx_clone.terminal_manager {
                            let _ = tm.close_by_task(&base_owned, &tid);
                        }
                    }
                    let borrowed_gh = ctx_clone.github_deps.as_ref().map(borrow_gh_deps);
                    create_task_pr(
                        &base_owned,
                        &tid,
                        CreateTaskPrOptions {
                            commit_message,
                            pr_title,
                            pr_body,
                            base_branch,
                            release_local_worktree,
                            github_deps: borrowed_gh.as_ref(),
                        },
                    )
                    .await
                },
            )
            .await?;

        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        let diff_stats = read_task_index(base)
            .ok()
            .and_then(|idx| idx.tasks.into_iter().find(|t| t.id == task_id))
            .map(|t| t.diff_stats);
        let detail = get_task(
            base,
            task_id,
            &GetTaskOptions {
                diff_stats,
                ..Default::default()
            },
        )?;
        return Ok(Some(json_response(
            json!({
                "delivery": res.delivery,
                "pr": res.pr,
                "detail": detail,
            }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "deliver/sync-pr" {
        let body = parse_json_body(raw_body)?;
        let force_discard_worktree =
            body.get("forceDiscardWorktree").and_then(Value::as_bool) == Some(true);

        let exec_busy = ctx.executor.clone();
        let base_busy = base.to_path_buf();
        let tid_busy = task_id.to_string();

        let exec_lock = ctx.executor.clone();
        let base_lock = base.to_path_buf();
        let tid_lock = task_id.to_string();

        let borrowed_gh = ctx.github_deps.as_ref().map(borrow_gh_deps);
        let res = sync_task_pr_status(
            base,
            task_id,
            SyncTaskPrStatusOptions {
                github_deps: borrowed_gh.as_ref(),
                safe_auto_cleanup: None,
                force_discard_worktree,
                is_task_busy: ctx.executor.is_task_busy(base, task_id, true),
                check_task_busy: Some(Arc::new(move || {
                    exec_busy.is_task_busy(&base_busy, &tid_busy, true)
                })),
                with_cleanup_lock: Some(Arc::new(move |op| {
                    let exec = exec_lock.clone();
                    let root = base_lock.clone();
                    let tid = tid_lock.clone();
                    Box::pin(async move {
                        exec.with_exclusive_task_lock(
                            &root,
                            &tid,
                            "当前任务正在运行，无法清理 Worktree",
                            move || op,
                        )
                        .await
                    })
                })),
            },
        )
        .await?;

        if res.cleaned_worktree {
            ctx.executor
                .evict_task_workers(base, task_id, Some("sync_pr_cleanup"));
            let _ = ctx
                .preview_manager
                .stop_preview(base, task_id, StopPreviewReason::Cleanup);
            if let Some(tm) = &ctx.terminal_manager {
                let _ = tm.close_by_task(base, task_id);
            }
        }
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        let diff_stats = read_task_index(base)
            .ok()
            .and_then(|idx| idx.tasks.into_iter().find(|t| t.id == task_id))
            .map(|t| t.diff_stats);
        let detail = get_task(
            base,
            task_id,
            &GetTaskOptions {
                diff_stats,
                ..Default::default()
            },
        )?;
        let mut out = serde_json::to_value(&res).unwrap_or_else(|_| json!({}));
        if let Some(obj) = out.as_object_mut() {
            obj.insert("detail".into(), json!(detail));
        }
        return Ok(Some(json_response(out, StatusCode::OK)));
    }

    if *method == Method::POST && sub == "worktree/sync" {
        let base_owned = base.to_path_buf();
        let tid = task_id.to_string();
        let exec = ctx.executor.clone();
        let res = ctx
            .executor
            .with_exclusive_task_lock(
                base,
                task_id,
                "任务正在运行中，请等待当前运行完成或停止后再同步主干",
                move || async move {
                    exec.evict_task_workers(&base_owned, &tid, Some("worktree_sync"));
                    sync_task_worktree_with_main(&base_owned, &tid).await
                },
            )
            .await?;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        return Ok(Some(json_response(
            json!({
                "synced": res.synced,
                "conflict": res.conflict,
                "head": res.head,
                "message": res.message,
            }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "worktree/rollback" {
        let body = parse_json_body(raw_body)?;
        let commit_hash = body
            .get("commitHash")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "缺少目标检查点 commitHash",
                )
            })?
            .to_string();
        let base_owned = base.to_path_buf();
        let tid = task_id.to_string();
        let exec = ctx.executor.clone();
        let res = ctx
            .executor
            .with_exclusive_task_lock(
                base,
                task_id,
                "任务正在运行中，请等待当前运行完成或停止后再回滚检查点",
                move || async move {
                    exec.evict_task_workers(&base_owned, &tid, Some("worktree_rollback"));
                    rollback_task_to_wip_checkpoint(&base_owned, &tid, &commit_hash).await
                },
            )
            .await?;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        return Ok(Some(json_response(
            json!({
                "head": res.head,
                "diffStats": res.diff_stats,
            }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && sub == "worktree/cleanup" {
        let body = parse_json_body(raw_body)?;
        let force = body.get("force").and_then(Value::as_bool) == Some(true);
        let base_owned = base.to_path_buf();
        let tid = task_id.to_string();
        let ctx_clone = ctx.clone();
        let res = ctx
            .executor
            .with_exclusive_task_lock(
                base,
                task_id,
                "任务正在运行中，请先停止当前运行后再清理沙箱",
                move || async move {
                    ctx_clone.executor.evict_task_workers(
                        &base_owned,
                        &tid,
                        Some("worktree_cleanup"),
                    );
                    let _ = ctx_clone.preview_manager.stop_preview(
                        &base_owned,
                        &tid,
                        StopPreviewReason::Cleanup,
                    );
                    if let Some(tm) = &ctx_clone.terminal_manager {
                        let _ = tm.close_by_task(&base_owned, &tid);
                    }
                    cleanup_task_worktree(
                        &base_owned,
                        &tid,
                        CleanupTaskWorktreeOptions {
                            force,
                            delete_branch: true,
                            ..Default::default()
                        },
                    )
                    .await
                },
            )
            .await?;
        ctx.broadcast(json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
        return Ok(Some(json_response(
            json!({
                "cleaned": res.cleaned,
                "hadUnsavedWork": res.had_unsaved_work,
                "contentAlreadyLanded": res.content_already_landed,
                "reason": res.reason,
            }),
            StatusCode::OK,
        )));
    }

    if sub == "preview" {
        let project_meta = read_project_meta(base)?;
        let configured_command = project_meta
            .worktree
            .as_ref()
            .and_then(|w| w.preview_command.as_deref())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if *method == Method::GET {
            let mut current =
                ctx.preview_manager
                    .get_preview(base, task_id, &configured_command)?;
            if current.state == SandboxPreviewState::Running {
                let touched = ctx.preview_manager.touch_preview(base, task_id)?;
                return Ok(Some(json_response(
                    json!({ "preview": touched.preview }),
                    StatusCode::OK,
                )));
            }
            if configured_command.is_empty()
                && !is_general_workspace(base)
                && let Ok(state) = read_task_state(base, task_id)
                && let Ok(code_root) = resolve_task_code_root(
                    base,
                    &state.worktree,
                    Some(task_id),
                    ResolveTaskCodeRootOptions {
                        create_scratch: false,
                        hub_dir: Some(ctx.hub_dir.clone()),
                    },
                )
                && let Some(detected) = detect_default_preview_command(&code_root)
            {
                current.command = detected;
            }
            return Ok(Some(json_response(
                json!({ "preview": current }),
                StatusCode::OK,
            )));
        }
        if *method == Method::POST {
            if is_general_workspace(base) {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "通用会话未绑定代码项目，不支持沙箱预览",
                ));
            }
            let body = if raw_body.is_empty() {
                Value::Null
            } else {
                parse_json_body(raw_body)?
            };
            let override_cmd = body
                .get("command")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let persist_cmd = body
                .get("persist")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if persist_cmd && let Some(ref cmd) = override_cmd {
                let patch = mgs_core::engine::UpdateProjectConfigPatch {
                    worktree: Some(mgs_core::engine::ProjectWorktreePatch {
                        preview_command: Some(Some(cmd.clone())),
                        ..Default::default()
                    }),
                    ..Default::default()
                };
                let _ = mgs_core::engine::update_project_config(base, patch).await?;
                ctx.broadcast(json!({
                    "type": "project.updated",
                    "root": base.to_string_lossy(),
                }));
            }
            let effective_command = override_cmd.unwrap_or(configured_command);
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
            let preview = ctx
                .preview_manager
                .start_preview(StartPreviewInput {
                    project_root: base.to_path_buf(),
                    task_id: task_id.to_string(),
                    code_root,
                    command: effective_command,
                    expected_worktree_path: if state.worktree.enabled {
                        state.worktree.path.clone().map(std::path::PathBuf::from)
                    } else {
                        None
                    },
                    expected_branch: if state.worktree.enabled {
                        state.worktree.branch.clone()
                    } else {
                        None
                    },
                    idle_timeout_ms: None,
                    ready_timeout_ms: None,
                })
                .await?;
            return Ok(Some(json_response(
                json!({ "preview": preview }),
                StatusCode::OK,
            )));
        }
        if *method == Method::DELETE {
            let res = ctx
                .preview_manager
                .stop_preview(base, task_id, StopPreviewReason::Manual)?;
            return Ok(Some(json_response(
                json!({ "preview": res.preview }),
                StatusCode::OK,
            )));
        }
    }

    Ok(None)
}

fn borrow_gh_deps(owned: &mgs_hub::pr_watcher::OwnedGitHubCommandDeps) -> GitHubCommandDeps<'_> {
    GitHubCommandDeps {
        which_gh: owned
            .which_gh
            .as_ref()
            .map(|f| f.as_ref() as &(dyn Fn() -> Option<String> + Send + Sync)),
        run_gh: owned.run_gh.as_ref().map(|f| {
            f.as_ref()
                as &(
                     dyn Fn(
                    &str,
                    Vec<String>,
                    mgs_core::github::GhExecOptions,
                ) -> mgs_core::github::RunGhFuture
                         + Send
                         + Sync
                 )
        }),
    }
}
