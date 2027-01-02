//! Shared project API context, JSON/error response helpers, and local project snapshot builder.
//!
//! Mirrors `src/server/project_api/shared.ts`.

use mgs_protocol::MutexExt;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use mgs_core::engine::{
    ListTasksOptions, ListTasksScope, WorktreeFileOverlap, get_project_status, list_tasks,
};
use mgs_core::fs::canonical_root;
use mgs_hub::executor::HubExecutor;
use mgs_hub::pr_watcher::OwnedGitHubCommandDeps;
use mgs_hub::preview::PreviewManager;
use mgs_hub::terminal::TerminalManager;
use mgs_protocol::{
    ErrorEnvelope, MangosteenError, MangosteenResult, TaskDerivedStatus, TaskSummary,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex as AsyncMutex;

pub type BroadcastUiFn = Arc<dyn Fn(Value) + Send + Sync>;
pub type EnsureWatcherFn = Arc<dyn Fn(&Path) + Send + Sync>;

#[derive(Debug, Clone, Copy, Default)]
pub struct ProjectApiRequestContext {
    pub is_local: bool,
}

#[derive(Clone)]
pub struct ProjectApiDeps {
    pub hub_dir: PathBuf,
    pub executor: HubExecutor,
    pub preview_manager: Arc<PreviewManager>,
    pub terminal_manager: Option<Arc<TerminalManager>>,
    pub broadcast_ui: BroadcastUiFn,
    pub ensure_watcher_for: Option<EnsureWatcherFn>,
    pub github_deps: Option<OwnedGitHubCommandDeps>,
}

type OverlapCacheMap = HashMap<PathBuf, (i64, BTreeMap<String, Vec<WorktreeFileOverlap>>)>;

#[derive(Clone)]
pub struct ProjectApiContext {
    pub hub_dir: PathBuf,
    pub executor: HubExecutor,
    pub preview_manager: Arc<PreviewManager>,
    pub terminal_manager: Option<Arc<TerminalManager>>,
    pub broadcast_ui: BroadcastUiFn,
    pub ensure_watcher_for: Option<EnsureWatcherFn>,
    pub github_deps: Option<OwnedGitHubCommandDeps>,
    pub(crate) overlap_cache: Arc<Mutex<OverlapCacheMap>>,
    pub(crate) main_dir_create_locks: Arc<Mutex<HashMap<PathBuf, Arc<AsyncMutex<()>>>>>,
}

impl ProjectApiContext {
    pub fn new(deps: ProjectApiDeps) -> Self {
        Self {
            hub_dir: deps.hub_dir,
            executor: deps.executor,
            preview_manager: deps.preview_manager,
            terminal_manager: deps.terminal_manager,
            broadcast_ui: deps.broadcast_ui,
            ensure_watcher_for: deps.ensure_watcher_for,
            github_deps: deps.github_deps,
            overlap_cache: Arc::new(Mutex::new(HashMap::new())),
            main_dir_create_locks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn broadcast(&self, event: Value) {
        (self.broadcast_ui)(event);
    }

    pub fn ensure_watcher(&self, root: &Path) {
        if let Some(cb) = &self.ensure_watcher_for {
            cb(root);
        }
    }

    pub(crate) fn main_dir_lock(&self, base: &Path) -> Arc<AsyncMutex<()>> {
        let mut guard = self.main_dir_create_locks.lock_or_recover();
        Arc::clone(
            guard
                .entry(base.to_path_buf())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    pub(crate) fn broadcast_task_updated(&self, base: &Path, task_id: &str) {
        self.broadcast(serde_json::json!({
            "type": "task.updated",
            "root": base.to_string_lossy(),
            "taskId": task_id,
        }));
    }

    pub(crate) fn broadcast_project_updated(&self, base: &Path) {
        self.broadcast(serde_json::json!({
            "type": "project.updated",
            "root": base.to_string_lossy(),
        }));
    }

    pub(crate) fn evict_and_stop_task(&self, base: &Path, task_id: &str, reason: &str) {
        self.executor
            .evict_task_workers(base, task_id, Some(reason));
        let _ = self.preview_manager.stop_preview(
            base,
            task_id,
            mgs_hub::preview::StopPreviewReason::Cleanup,
        );
        if let Some(tm) = &self.terminal_manager {
            let _ = tm.close_by_task(base, task_id);
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProjectSnapshot {
    pub initialized: bool,
    pub open_count: usize,
    pub attention_count: usize,
    pub running_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open_tasks: Option<Vec<TaskSummary>>,
}

pub fn build_local_project_snapshot(
    root: &Path,
    executor: &HubExecutor,
) -> MangosteenResult<LocalProjectSnapshot> {
    let base = canonical_root(root)?;
    let status = get_project_status(&base)?;
    if !status.initialized {
        return Ok(LocalProjectSnapshot {
            initialized: false,
            open_count: 0,
            attention_count: 0,
            running_count: executor.get_active_task_ids_for_root(&base).len(),
            open_tasks: Some(Vec::new()),
        });
    }
    let runtime = executor.get_runtime_signals_for_root(&base);
    let open_tasks = list_tasks(
        &base,
        &ListTasksOptions {
            scope: ListTasksScope::Open,
            query: None,
            runtime_by_task_id: Some(&runtime),
        },
    )?;
    let attention_count = open_tasks
        .iter()
        .filter(|t| {
            matches!(
                t.derived_status,
                TaskDerivedStatus::NeedsAttention
                    | TaskDerivedStatus::ChecksFailed
                    | TaskDerivedStatus::ReviewConcern
            )
        })
        .count();
    Ok(LocalProjectSnapshot {
        initialized: true,
        open_count: open_tasks.len(),
        attention_count,
        running_count: executor.get_active_task_ids_for_root(&base).len(),
        open_tasks: Some(open_tasks),
    })
}

pub fn json_response(data: impl Serialize, status: StatusCode) -> Response {
    let body = serde_json::to_vec(&data).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json; charset=utf-8")
        .header(CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .expect("valid json response")
}

pub fn ok_json(data: impl Serialize) -> Response {
    json_response(data, StatusCode::OK)
}

pub fn bytes_response(
    bytes: Vec<u8>,
    status: StatusCode,
    headers: &std::collections::BTreeMap<String, String>,
) -> Response {
    let mut header_map = HeaderMap::new();
    for (k, v) in headers {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            header_map.insert(name, val);
        }
    }
    let mut res = Response::builder()
        .status(status)
        .body(Body::from(bytes))
        .expect("valid bytes response");
    *res.headers_mut() = header_map;
    res
}

pub fn http_status_for_error(error: &MangosteenError) -> StatusCode {
    StatusCode::from_u16(error.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}

pub fn error_response(error: &MangosteenError) -> Response {
    json_response(
        ErrorEnvelope::from(error.clone()),
        http_status_for_error(error),
    )
}

pub fn parse_json_body(raw: &[u8]) -> MangosteenResult<Value> {
    if raw.is_empty() || raw.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(json!({}));
    }
    serde_json::from_slice(raw).map_err(|_| MangosteenError::invalid_input("请求体不是合法的 JSON"))
}

pub fn read_string_array(raw: Option<&Value>, max: usize) -> Vec<String> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .take(max)
        .map(ToString::to_string)
        .collect()
}
