//! Project metadata, branches, skills, worktree overlaps/recycle, and project-level MCP routes.
//!
//! Mirrors `src/server/project_api/project_routes.ts`.

use std::path::Path;
use std::sync::{Arc, LazyLock};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{Method, StatusCode};
use axum::response::Response;
use mgs_core::engine::{
    DetectWorktreeFileOverlapsOptions, InitProjectInput, ProjectWorktreePatch,
    RecycleIdleCleanWorktreesOptions, UpdateProjectConfigPatch, detect_worktree_file_overlaps,
    discover_project_skills, discover_user_skills, get_project_status, init_project,
    is_general_workspace, is_general_workspace_meta, is_project_initialized, read_task_index,
    recycle_idle_clean_worktrees, resolve_workspace_kind, update_project_config,
};
use mgs_git::{
    CheckoutMainBranchInput, CreateLocalBranchInput, ListProjectBranchesOptions,
    checkout_main_workspace_branch, create_local_branch_from_ref, fetch_project_branches,
    list_project_branches, read_current_git_branch, resolve_default_base_branch,
};
use mgs_hub::mcp_config::{
    TestMcpServerOptions, create_project_mcp_server, delete_project_mcp_server,
    read_global_mcp_config, read_project_mcp_config, sanitize_mcp_server, test_mcp_server_config,
    upsert_project_mcp_server,
};
use mgs_protocol::{
    BranchRefSource, MangosteenError, MangosteenErrorCode, MangosteenResult, McpScope,
    McpServerUpsertInput, PROJECT_SHELL_PREFERENCES, PrivacyMode, ProjectChecksConfig,
    ProjectGitHubConfig, ProjectShellPreference, normalize_output_language,
};
use regex::Regex;
use serde_json::{Value, json};
use url::Url;

use super::shared::{ProjectApiContext, ProjectApiRequestContext, json_response, parse_json_body};

const OVERLAP_CACHE_TTL_MS: i64 = 2_500;

static PROJECT_MCP_ITEM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/project/mcp/([a-z0-9][a-z0-9_-]{0,47})(?:/(test))?$")
        .expect("valid project mcp regex")
});

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub async fn handle_project_routes(
    method: &Method,
    _url: &Url,
    pathname: &str,
    raw_body: &[u8],
    base: &Path,
    ctx: &ProjectApiContext,
    _req_ctx: ProjectApiRequestContext,
) -> MangosteenResult<Option<Response>> {
    if *method == Method::GET && pathname == "/api/project" {
        let status = get_project_status(base)?;
        let workspace_kind = resolve_workspace_kind(status.project.as_ref());
        let is_general = is_general_workspace_meta(status.project.as_ref());
        let skills = if is_general {
            discover_user_skills()
        } else if status.initialized {
            discover_project_skills(base, None).unwrap_or_default()
        } else {
            Vec::new()
        };
        let current_branch = if is_general {
            None
        } else {
            read_current_git_branch(base).await.ok().flatten()
        };
        let configured_default_branch = if is_general {
            None
        } else {
            status
                .project
                .as_ref()
                .and_then(|p| p.github.as_ref())
                .and_then(|g| g.default_base_branch.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        };
        let default_branch = if is_general {
            None
        } else if configured_default_branch.is_some() {
            configured_default_branch
        } else {
            resolve_default_base_branch(base, "origin", false)
                .await
                .ok()
                .flatten()
                .or_else(|| current_branch.clone())
        };

        let payload = json!({
            "initialized": status.initialized,
            "root": status.root.to_string_lossy(),
            "project": status.project,
            "workspaceKind": workspace_kind,
            "currentBranch": current_branch,
            "defaultBranch": default_branch,
            "skills": skills,
            "activeRuns": ctx.executor.list_active_runs(Some(base)),
            "pendingElicitations": ctx.executor.list_pending_elicitations(Some(base)),
        });
        return Ok(Some(json_response(payload, StatusCode::OK)));
    }

    if *method == Method::POST && pathname == "/api/project/init" {
        if is_general_workspace(base) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "内置通用会话空间无需手动初始化",
            ));
        }
        let body = parse_json_body(raw_body)?;
        let name = body
            .get("name")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let privacy_mode = match body.get("privacyMode").and_then(Value::as_str) {
            Some("tracked") => PrivacyMode::Tracked,
            _ => PrivacyMode::Local,
        };
        let output_language = body
            .get("outputLanguage")
            .and_then(Value::as_str)
            .and_then(normalize_output_language);
        let project = init_project(
            base,
            InitProjectInput {
                name,
                privacy_mode: Some(privacy_mode),
                output_language,
                ..Default::default()
            },
        )
        .await?;
        ctx.ensure_watcher(base);
        ctx.broadcast(json!({
            "type": "project.updated",
            "root": base.to_string_lossy(),
        }));
        return Ok(Some(json_response(
            json!({ "project": project }),
            StatusCode::CREATED,
        )));
    }

    if *method == Method::PATCH && pathname == "/api/project" {
        if is_general_workspace(base) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "内置通用会话空间不支持修改项目配置",
            ));
        }
        let body = parse_json_body(raw_body)?;
        let obj = body.as_object();
        let mut patch = UpdateProjectConfigPatch::default();
        if let Some(map) = obj {
            if let Some(v) = map.get("name")
                && let Some(s) = v.as_str()
            {
                patch.name = Some(s.to_string());
            }
            if let Some(v) = map.get("privacyMode")
                && let Some(s) = v.as_str()
            {
                patch.privacy_mode = Some(if s == "tracked" {
                    PrivacyMode::Tracked
                } else {
                    PrivacyMode::Local
                });
            }
            if let Some(v) = map.get("outputLanguage") {
                if v.is_null() {
                    patch.output_language = Some(None);
                } else if let Some(s) = v.as_str() {
                    patch.output_language = Some(normalize_output_language(s));
                }
            }
            if let Some(v) = map.get("shell") {
                if v.is_null() {
                    patch.shell = Some(None);
                } else {
                    let trimmed = v.as_str().map(str::trim).unwrap_or("");
                    let parsed: ProjectShellPreference = serde_json::from_value(Value::String(
                        trimmed.to_string(),
                    ))
                    .map_err(|_| {
                        MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            format!("不支持的项目 Shell 类型: {trimmed}"),
                        )
                    })?;
                    if !PROJECT_SHELL_PREFERENCES.contains(&parsed) {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            format!("不支持的项目 Shell 类型: {trimmed}"),
                        ));
                    }
                    patch.shell = Some(Some(parsed));
                }
            }
            if let Some(v) = map.get("checks") {
                let checks: ProjectChecksConfig =
                    serde_json::from_value(v.clone()).map_err(|e| {
                        MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            format!("无效的检查项配置: {e}"),
                        )
                    })?;
                patch.checks = Some(checks);
            }
            if let Some(v) = map.get("github") {
                if v.is_null() {
                    patch.github = Some(None);
                } else {
                    let github: ProjectGitHubConfig =
                        serde_json::from_value(v.clone()).map_err(|e| {
                            MangosteenError::new(
                                MangosteenErrorCode::InvalidInput,
                                format!("无效的 GitHub 配置: {e}"),
                            )
                        })?;
                    patch.github = Some(Some(github));
                }
            }
            if let Some(v) = map.get("worktree")
                && let Some(wt_obj) = v.as_object()
            {
                let mut wt_patch = ProjectWorktreePatch::default();
                if let Some(e) = wt_obj.get("enabled") {
                    wt_patch.enabled = Some(e.as_bool());
                }
                if let Some(c) = wt_obj.get("copyFiles") {
                    wt_patch.copy_files = Some(serde_json::from_value(c.clone()).ok());
                }
                if let Some(s) = wt_obj.get("setupScript") {
                    wt_patch.setup_script = Some(s.as_str().map(ToString::to_string));
                }
                if let Some(p) = wt_obj.get("previewCommand") {
                    wt_patch.preview_command = Some(p.as_str().map(ToString::to_string));
                }
                if let Some(h) = wt_obj.get("autoCleanupIdleHours") {
                    wt_patch.auto_cleanup_idle_hours = Some(h.as_u64());
                }
                patch.worktree = Some(wt_patch);
            }
        }
        let project = update_project_config(base, patch).await?;
        ctx.broadcast(json!({
            "type": "project.updated",
            "root": base.to_string_lossy(),
        }));
        return Ok(Some(json_response(
            json!({ "project": project }),
            StatusCode::OK,
        )));
    }

    if *method == Method::GET && pathname == "/api/skills" {
        let skills = discover_project_skills(base, None)?;
        return Ok(Some(json_response(
            json!({ "skills": skills }),
            StatusCode::OK,
        )));
    }

    if *method == Method::GET && pathname == "/api/project/branches" {
        let branches = list_project_branches(base, ListProjectBranchesOptions::default()).await?;
        return Ok(Some(json_response(branches, StatusCode::OK)));
    }

    if *method == Method::POST && pathname == "/api/project/branches/fetch" {
        let body = parse_json_body(raw_body)?;
        let remote = body
            .get("remote")
            .and_then(Value::as_str)
            .unwrap_or("origin");
        let branches = fetch_project_branches(base, remote).await?;
        ctx.broadcast(json!({
            "type": "project.updated",
            "root": base.to_string_lossy(),
        }));
        return Ok(Some(json_response(branches, StatusCode::OK)));
    }

    if *method == Method::POST && pathname == "/api/project/branches/create" {
        let body = parse_json_body(raw_body)?;
        let new_branch = body
            .get("newBranch")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let from_branch = body
            .get("fromBranch")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if new_branch.is_empty() || from_branch.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "请提供新分支名与起点分支",
            ));
        }
        let from_source = match body.get("fromSource").and_then(Value::as_str) {
            Some("remote") => BranchRefSource::Remote,
            _ => BranchRefSource::Local,
        };
        let remote = body
            .get("remote")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let created = create_local_branch_from_ref(
            base,
            CreateLocalBranchInput {
                new_branch: new_branch.to_string(),
                from_branch: from_branch.to_string(),
                from_source: Some(from_source),
                remote,
            },
        )
        .await?;
        ctx.broadcast(json!({
            "type": "project.updated",
            "root": base.to_string_lossy(),
        }));
        return Ok(Some(json_response(
            json!({
                "branch": created.branch,
                "branches": created.branches,
            }),
            StatusCode::CREATED,
        )));
    }

    if *method == Method::POST && pathname == "/api/project/branches/checkout" {
        let body = parse_json_body(raw_body)?;
        let branch = body
            .get("branch")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if branch.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "请提供要切换的目标分支名",
            ));
        }
        let source = match body.get("source").and_then(Value::as_str) {
            Some("remote") => BranchRefSource::Remote,
            _ => BranchRefSource::Local,
        };
        let remote = body
            .get("remote")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let active_ids = ctx.executor.get_active_task_ids_for_root(base);
        let has_active_main_dir_task = !active_ids.is_empty()
            && is_project_initialized(base)
            && read_task_index(base).ok().is_some_and(|idx| {
                idx.tasks
                    .iter()
                    .any(|t| active_ids.contains(&t.id) && t.worktree_path.is_none())
            });
        let switched = checkout_main_workspace_branch(
            base,
            CheckoutMainBranchInput {
                branch: branch.to_string(),
                source: Some(source),
                remote,
                has_active_main_dir_task,
            },
        )
        .await?;
        ctx.broadcast(json!({
            "type": "project.updated",
            "root": base.to_string_lossy(),
        }));
        return Ok(Some(json_response(
            json!({
                "branch": switched.branch,
                "head": switched.head,
                "switched": switched.switched,
                "branches": switched.branches,
            }),
            StatusCode::OK,
        )));
    }

    if *method == Method::GET && pathname == "/api/worktrees/overlaps" {
        if is_general_workspace(base) {
            return Ok(Some(json_response(
                json!({ "overlaps": {} }),
                StatusCode::OK,
            )));
        }
        let now = now_ms();
        {
            let guard = ctx.overlap_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((at, overlaps)) = guard.get(base)
                && now - *at < OVERLAP_CACHE_TTL_MS
            {
                return Ok(Some(json_response(
                    json!({ "overlaps": overlaps }),
                    StatusCode::OK,
                )));
            }
        }
        let overlaps =
            detect_worktree_file_overlaps(base, DetectWorktreeFileOverlapsOptions::default())
                .await?;
        {
            let mut guard = ctx.overlap_cache.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(base.to_path_buf(), (now, overlaps.clone()));
        }
        return Ok(Some(json_response(
            json!({ "overlaps": overlaps }),
            StatusCode::OK,
        )));
    }

    if *method == Method::POST && pathname == "/api/worktrees/recycle" {
        if is_general_workspace(base) {
            return Ok(Some(json_response(
                json!({ "recycled": [] }),
                StatusCode::OK,
            )));
        }
        let body = parse_json_body(raw_body)?;
        let active_ids = ctx.executor.get_active_task_ids_for_root(base);
        let override_idle_hours = body.get("idleHours").and_then(Value::as_f64).unwrap_or(0.0);

        let exec_busy = ctx.executor.clone();
        let base_busy = base.to_path_buf();
        let exec_lock = ctx.executor.clone();
        let base_lock = base.to_path_buf();
        let exec_evict = ctx.executor.clone();
        let base_evict = base.to_path_buf();

        let recycled = recycle_idle_clean_worktrees(
            base,
            RecycleIdleCleanWorktreesOptions {
                active_task_ids: Some(active_ids),
                is_task_active: Some(Arc::new(move |task_id: &str| {
                    exec_busy.is_task_busy(&base_busy, task_id, true)
                })),
                with_task_lock: Some(Arc::new(move |task_id: String, op| {
                    let exec = exec_lock.clone();
                    let root = base_lock.clone();
                    Box::pin(async move {
                        exec.with_exclusive_task_lock(
                            &root,
                            &task_id,
                            "任务正在运行，跳过空闲工作区回收",
                            move || op,
                        )
                        .await
                    })
                })),
                on_before_recycle_task: Some(Arc::new(move |task_id: &str| {
                    exec_evict.evict_task_workers(&base_evict, task_id, Some("idle_recycle"));
                })),
                override_idle_hours: Some(override_idle_hours),
                now: None,
            },
        )
        .await?;
        ctx.broadcast(json!({
            "type": "project.updated",
            "root": base.to_string_lossy(),
        }));
        return Ok(Some(json_response(
            json!({ "recycled": recycled }),
            StatusCode::OK,
        )));
    }

    if pathname == "/api/project/mcp" {
        if is_general_workspace(base) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "内置通用会话空间不支持项目级 MCP 配置，请在全局设置中配置",
            ));
        }
        if *method == Method::GET {
            let project_cfg = read_project_mcp_config(base, Some(&ctx.hub_dir))?;
            let global_cfg = read_global_mcp_config(Some(&ctx.hub_dir))?;
            let servers: Vec<_> = project_cfg
                .servers
                .iter()
                .map(|s| sanitize_mcp_server(s, McpScope::Project))
                .collect();
            let global_servers: Vec<_> = global_cfg
                .servers
                .iter()
                .map(|s| sanitize_mcp_server(s, McpScope::Global))
                .collect();
            return Ok(Some(json_response(
                json!({
                    "ok": true,
                    "servers": servers,
                    "globalServers": global_servers,
                }),
                StatusCode::OK,
            )));
        }
        if *method == Method::POST {
            let body: McpServerUpsertInput = serde_json::from_value(parse_json_body(raw_body)?)
                .map_err(|e| {
                    MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("无效的 MCP Server 配置: {e}"),
                    )
                })?;
            let created = create_project_mcp_server(base, &body, Some(&ctx.hub_dir))?;
            ctx.executor
                .evict_project_workers(base, Some("project_mcp_created"));
            ctx.broadcast(json!({
                "type": "project.updated",
                "root": base.to_string_lossy(),
            }));
            let servers: Vec<_> = created
                .servers
                .iter()
                .map(|s| sanitize_mcp_server(s, McpScope::Project))
                .collect();
            return Ok(Some(json_response(
                json!({ "ok": true, "servers": servers }),
                StatusCode::CREATED,
            )));
        }
        if *method == Method::PUT {
            let body: McpServerUpsertInput = serde_json::from_value(parse_json_body(raw_body)?)
                .map_err(|e| {
                    MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("无效的 MCP Server 配置: {e}"),
                    )
                })?;
            let updated = upsert_project_mcp_server(base, &body, Some(&ctx.hub_dir))?;
            ctx.executor
                .evict_project_workers(base, Some("project_mcp_updated"));
            ctx.broadcast(json!({
                "type": "project.updated",
                "root": base.to_string_lossy(),
            }));
            let servers: Vec<_> = updated
                .servers
                .iter()
                .map(|s| sanitize_mcp_server(s, McpScope::Project))
                .collect();
            return Ok(Some(json_response(
                json!({ "ok": true, "servers": servers }),
                StatusCode::OK,
            )));
        }
    }

    if let Some(caps) = PROJECT_MCP_ITEM_RE.captures(pathname) {
        if is_general_workspace(base) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "内置通用会话空间不支持项目级 MCP 配置",
            ));
        }
        let server_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let sub_action = caps.get(2).map(|m| m.as_str());
        if *method == Method::DELETE && sub_action.is_none() {
            let res = delete_project_mcp_server(base, server_id, Some(&ctx.hub_dir))?;
            if !res.removed {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NotFound,
                    format!("未找到项目级 MCP Server: {server_id}"),
                ));
            }
            ctx.executor
                .evict_project_workers(base, Some("project_mcp_deleted"));
            ctx.broadcast(json!({
                "type": "project.updated",
                "root": base.to_string_lossy(),
            }));
            let servers: Vec<_> = res
                .config
                .servers
                .iter()
                .map(|s| sanitize_mcp_server(s, McpScope::Project))
                .collect();
            return Ok(Some(json_response(
                json!({
                    "ok": true,
                    "removed": true,
                    "servers": servers,
                }),
                StatusCode::OK,
            )));
        }
        if *method == Method::POST && sub_action == Some("test") {
            let project_cfg = read_project_mcp_config(base, Some(&ctx.hub_dir))?;
            let project_server = project_cfg.servers.into_iter().find(|s| s.id == server_id);
            let (target, scope) = if let Some(s) = project_server {
                (s, McpScope::Project)
            } else {
                let global_cfg = read_global_mcp_config(Some(&ctx.hub_dir))?;
                let Some(s) = global_cfg.servers.into_iter().find(|s| s.id == server_id) else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::NotFound,
                        format!("未找到 MCP Server: {server_id}"),
                    ));
                };
                (s, McpScope::Global)
            };
            let result = test_mcp_server_config(
                &target,
                TestMcpServerOptions {
                    scope: Some(scope),
                    project_root: Some(base.to_path_buf()),
                    timeout_ms: None,
                    client_version: None,
                },
            )
            .await;
            return Ok(Some(json_response(result, StatusCode::OK)));
        }
    }

    Ok(None)
}
