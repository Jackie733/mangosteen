//! Shared `.mangosteen/` filesystem watcher with internal-write filtering and
//! task-scoped vs project-scoped debounced notifications.
//!
//! Mirrors `src/hub/project_watchers.ts`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::registry::canonicalize_clean;
use mgs_protocol::MANGOSTEEN_DIR;
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::runtime::Handle;
use tokio::task::JoinHandle;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ProjectWatchEventKind {
    #[serde(rename = "task.updated")]
    TaskUpdated,
    #[serde(rename = "project.updated")]
    ProjectUpdated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWatchEvent {
    #[serde(rename = "type")]
    pub kind: ProjectWatchEventKind,
    pub reason: String,
    pub root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub at: i64,
}

pub type ProjectWatchNotifyFn = Arc<dyn Fn(ProjectWatchEvent) + Send + Sync>;

static TASK_REL_PATH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^tasks/(task-[A-Za-z0-9_-]+)/").expect("valid task rel path regex")
});

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Returns `true` when a relative path inside `.mangosteen/` is a noisy internal write
/// that should be ignored (temp files, lock files, run logs/traces, handoff, checks, rewind backups).
pub fn is_ignored_mangosteen_watch_path(rel: &str) -> bool {
    if rel.is_empty() {
        return false;
    }
    rel.contains(".tmp-")
        || rel == ".lock"
        || rel.ends_with("/.lock")
        || rel.contains("/runs/")
        || rel.starts_with("runs/")
        || rel.ends_with("/handoff.md")
        || rel.contains("/checks/")
        || rel.contains("/rewind-backups/")
}

/// Extracts the task ID if a normalized relative path under `.mangosteen/` targets `tasks/task-*/...`.
pub fn extract_watched_task_id(rel: &str) -> Option<String> {
    TASK_REL_PATH_RE
        .captures(rel)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
}

struct PendingNotify {
    project_wide: bool,
    task_ids: HashSet<String>,
    timer: Option<JoinHandle<()>>,
}

struct WatchersState {
    watchers: HashMap<String, RecommendedWatcher>,
    debounces: HashMap<String, PendingNotify>,
}

/// Controller for per-project `.mangosteen/` filesystem watchers.
#[derive(Clone)]
pub struct ProjectWatchersController {
    on_notify: ProjectWatchNotifyFn,
    debounce_ms: u64,
    state: Arc<Mutex<WatchersState>>,
    runtime: Option<Handle>,
}

impl ProjectWatchersController {
    pub fn new(on_notify: ProjectWatchNotifyFn, debounce_ms: u64) -> Self {
        Self {
            on_notify,
            debounce_ms,
            state: Arc::new(Mutex::new(WatchersState {
                watchers: HashMap::new(),
                debounces: HashMap::new(),
            })),
            runtime: Handle::try_current().ok(),
        }
    }

    pub fn ensure_watcher_for(&self, project_root: &str) {
        {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if guard.watchers.contains_key(project_root) {
                return;
            }
        }

        let mgs_dir = Path::new(project_root).join(MANGOSTEEN_DIR);
        if !mgs_dir.exists() {
            return;
        }
        let mgs_dir_canon = canonicalize_clean(&mgs_dir).unwrap_or_else(|_| mgs_dir.clone());

        let state_cb = Arc::clone(&self.state);
        let on_notify_cb = Arc::clone(&self.on_notify);
        let debounce_ms = self.debounce_ms;
        let root_owned = project_root.to_string();
        let mgs_dir_orig = mgs_dir.clone();
        let runtime_cb = self.runtime.clone().or_else(|| Handle::try_current().ok());

        let watcher_res = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let Ok(event) = res else {
                return;
            };
            // Ignore read-access and metadata-only events (e.g. Linux INotifyWatcher
            // Access(Open/Close(Read))) so reading `.mangosteen/` during snapshot hydration
            // never triggers a self-sustaining refresh loop.
            if matches!(
                event.kind,
                notify::EventKind::Access(_) | notify::EventKind::Other
            ) {
                return;
            }
            let rels: Vec<String> = if event.paths.is_empty() {
                vec![String::new()]
            } else {
                event
                    .paths
                    .iter()
                    .map(|p| relative_to_mgs(p, &mgs_dir_orig, &mgs_dir_canon))
                    .collect()
            };

            let mut matched_any = false;
            let mut batch_project_wide = false;
            let mut batch_task_ids: Vec<String> = Vec::new();
            for rel in rels {
                if is_ignored_mangosteen_watch_path(&rel) {
                    continue;
                }
                matched_any = true;
                if let Some(tid) = extract_watched_task_id(&rel) {
                    batch_task_ids.push(tid);
                } else {
                    batch_project_wide = true;
                }
            }
            if !matched_any {
                return;
            }

            schedule_debounced_notify(
                &state_cb,
                &on_notify_cb,
                &root_owned,
                batch_project_wide,
                batch_task_ids,
                debounce_ms,
                runtime_cb.as_ref(),
            );
        });

        let Ok(mut watcher) = watcher_res else {
            return;
        };
        if watcher.watch(&mgs_dir, RecursiveMode::Recursive).is_err() {
            return;
        }

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.watchers.insert(project_root.to_string(), watcher);
    }

    pub fn close_watcher_for(&self, project_root: &str) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pending) = guard.debounces.remove(project_root)
            && let Some(timer) = pending.timer
        {
            timer.abort();
        }
        guard.watchers.remove(project_root);
    }

    pub fn close_all(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.watchers.clear();
        for (_, pending) in guard.debounces.drain() {
            if let Some(timer) = pending.timer {
                timer.abort();
            }
        }
    }

    /// Directly injects a simulated relative `.mangosteen/` path event (useful for deterministic tests).
    pub fn dispatch_relative_path_for_test(&self, project_root: &str, raw_rel: &str) {
        let rel = raw_rel.replace('\\', "/");
        if is_ignored_mangosteen_watch_path(&rel) {
            return;
        }
        let (project_wide, task_ids) = match extract_watched_task_id(&rel) {
            Some(tid) => (false, vec![tid]),
            None => (true, Vec::new()),
        };
        let rt = self.runtime.clone().or_else(|| Handle::try_current().ok());
        schedule_debounced_notify(
            &self.state,
            &self.on_notify,
            project_root,
            project_wide,
            task_ids,
            self.debounce_ms,
            rt.as_ref(),
        );
    }
}

fn relative_to_mgs(path: &Path, orig: &Path, canon: &Path) -> String {
    let rel: PathBuf = path
        .strip_prefix(orig)
        .or_else(|_| path.strip_prefix(canon))
        .map(Path::to_path_buf)
        .unwrap_or_else(|_| {
            // Fallback when symlinked parent differs: find `.mangosteen/` segment.
            let s = path.to_string_lossy().replace('\\', "/");
            let needle = format!("/{MANGOSTEEN_DIR}/");
            if let Some(idx) = s.rfind(&needle) {
                PathBuf::from(&s[idx + needle.len()..])
            } else {
                PathBuf::new()
            }
        });
    rel.to_string_lossy().replace('\\', "/")
}

fn schedule_debounced_notify(
    state: &Arc<Mutex<WatchersState>>,
    on_notify: &ProjectWatchNotifyFn,
    project_root: &str,
    project_wide: bool,
    task_ids: Vec<String>,
    debounce_ms: u64,
    runtime: Option<&Handle>,
) {
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
    let entry = guard
        .debounces
        .entry(project_root.to_string())
        .or_insert_with(|| PendingNotify {
            project_wide: false,
            task_ids: HashSet::new(),
            timer: None,
        });
    if let Some(prev_timer) = entry.timer.take() {
        prev_timer.abort();
    }
    if project_wide {
        entry.project_wide = true;
    }
    for tid in task_ids {
        entry.task_ids.insert(tid);
    }

    let state_fire = Arc::clone(state);
    let on_notify_fire = Arc::clone(on_notify);
    let root_fire = project_root.to_string();

    if let Some(handle) = runtime {
        let timer = handle.spawn(async move {
            tokio::time::sleep(Duration::from_millis(debounce_ms)).await;
            flush_pending(&state_fire, &on_notify_fire, &root_fire);
        });
        entry.timer = Some(timer);
    } else {
        drop(guard);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(debounce_ms));
            flush_pending(&state_fire, &on_notify_fire, &root_fire);
        });
    }
}

fn flush_pending(
    state: &Arc<Mutex<WatchersState>>,
    on_notify: &ProjectWatchNotifyFn,
    project_root: &str,
) {
    let pending = {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        guard.debounces.remove(project_root)
    };
    let Some(pending) = pending else {
        return;
    };
    let now = now_millis();
    if pending.project_wide {
        on_notify(ProjectWatchEvent {
            kind: ProjectWatchEventKind::ProjectUpdated,
            reason: "fs".to_string(),
            root: project_root.to_string(),
            task_id: None,
            at: now,
        });
    }
    let mut sorted_tasks: Vec<String> = pending.task_ids.into_iter().collect();
    sorted_tasks.sort();
    for tid in sorted_tasks {
        on_notify(ProjectWatchEvent {
            kind: ProjectWatchEventKind::TaskUpdated,
            reason: "fs".to_string(),
            root: project_root.to_string(),
            task_id: Some(tid),
            at: now,
        });
    }
}

pub fn create_project_watchers(
    on_notify: ProjectWatchNotifyFn,
    debounce_ms: Option<u64>,
) -> ProjectWatchersController {
    ProjectWatchersController::new(on_notify, debounce_ms.unwrap_or(80))
}
