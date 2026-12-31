//! Background GitHub/Gitee PR status poller with bounded concurrency, safe post-merge
//! worktree cleanup, and retain-reason attention reporting.
//!
//! Mirrors `src/hub/pr_watcher.ts`.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mgs_core::engine::{
    BoxCleanupFuture, CheckTaskBusyFn, ListTasksOptions, ListTasksScope, PrWorktreeRetainReason,
    SyncTaskPrStatusOptions, UpdateTaskMetaOptions, UpdateTaskMetaPatch, WithCleanupLockFn,
    list_tasks, read_task_state, sync_task_pr_status, update_task_meta,
};
use mgs_core::fs::canonical_root;
use mgs_core::github::{GhExecOptions, GitHubCommandDeps, RunGhFuture};
use mgs_protocol::PrState;
use serde::{Deserialize, Serialize};
use tokio::task::JoinHandle;

pub const DEFAULT_PR_WATCH_INTERVAL_MS: u64 = 3 * 60_000;
const MAX_PR_SYNC_CONCURRENCY: usize = 2;

pub type OwnedWhichGhFn = Arc<dyn Fn() -> Option<String> + Send + Sync>;
pub type OwnedRunGhFn = Arc<dyn Fn(&str, Vec<String>, GhExecOptions) -> RunGhFuture + Send + Sync>;

/// Owned version of `mgs_core::github::GitHubCommandDeps` suitable for `'static` background watchers.
#[derive(Clone, Default)]
pub struct OwnedGitHubCommandDeps {
    pub which_gh: Option<OwnedWhichGhFn>,
    pub run_gh: Option<OwnedRunGhFn>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrAttentionKind {
    Failed,
    Ready,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrAttentionEvent {
    pub root: String,
    pub task_id: String,
    pub kind: PrAttentionKind,
    pub title: String,
    pub body: String,
}

pub type GetRootsFn = Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>;
pub type IsTaskBusyFn = Arc<dyn Fn(&str, &str, bool) -> bool + Send + Sync>;
pub type WithExclusiveTaskLockFn =
    Arc<dyn Fn(String, String, String, BoxCleanupFuture) -> BoxCleanupFuture + Send + Sync>;
pub type OnTaskUpdatedFn = Arc<dyn Fn(&str, &str) + Send + Sync>;
pub type OnWorktreeCleanedFn = Arc<dyn Fn(&str, &str) + Send + Sync>;
pub type OnPrAttentionFn = Arc<dyn Fn(PrAttentionEvent) + Send + Sync>;

pub struct PrWatcherOptions {
    pub get_roots: GetRootsFn,
    pub interval_ms: Option<u64>,
    pub github_deps: Option<OwnedGitHubCommandDeps>,
    pub is_task_busy: Option<IsTaskBusyFn>,
    pub with_exclusive_task_lock: Option<WithExclusiveTaskLockFn>,
    pub on_task_updated: Option<OnTaskUpdatedFn>,
    pub on_worktree_cleaned: Option<OnWorktreeCleanedFn>,
    pub on_attention: Option<OnPrAttentionFn>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrWatchPollSummary {
    pub checked: usize,
    pub merged: usize,
    pub ci_failures_notified: usize,
    pub errors: usize,
}

struct PrWatcherInner {
    opts: PrWatcherOptions,
    polling: AtomicBool,
    timer_handle: Mutex<Option<JoinHandle<()>>>,
}

#[derive(Clone)]
pub struct PrWatcher {
    inner: Arc<PrWatcherInner>,
}

impl PrWatcher {
    pub fn new(opts: PrWatcherOptions) -> Self {
        Self {
            inner: Arc::new(PrWatcherInner {
                opts,
                polling: AtomicBool::new(false),
                timer_handle: Mutex::new(None),
            }),
        }
    }

    pub fn start(&self) {
        let mut guard = self
            .inner
            .timer_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.is_some() {
            return;
        }
        let interval_ms = self
            .inner
            .opts
            .interval_ms
            .unwrap_or(DEFAULT_PR_WATCH_INTERVAL_MS);
        let watcher = self.clone();
        let handle = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(interval_ms));
            // Skip immediate tick to match JS `setInterval` semantics.
            interval.tick().await;
            loop {
                interval.tick().await;
                let _ = watcher.poll_once().await;
            }
        });
        *guard = Some(handle);
    }

    pub fn stop(&self) {
        let mut guard = self
            .inner
            .timer_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.take() {
            handle.abort();
        }
    }

    pub async fn poll_once(&self) -> PrWatchPollSummary {
        if self
            .inner
            .polling
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return PrWatchPollSummary::default();
        }

        struct PollingReset<'a>(&'a AtomicBool);
        impl Drop for PollingReset<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _reset = PollingReset(&self.inner.polling);

        #[derive(Clone)]
        struct Target {
            root: PathBuf,
            root_str: String,
            task_id: String,
        }

        let mut targets: Vec<Target> = Vec::new();
        for raw_root in (self.inner.opts.get_roots)() {
            let Ok(base) = canonical_root(&raw_root) else {
                continue;
            };
            let Ok(open_tasks) = list_tasks(
                &base,
                &ListTasksOptions {
                    scope: ListTasksScope::Open,
                    query: None,
                    runtime_by_task_id: None,
                },
            ) else {
                continue;
            };
            let base_str = base.to_string_lossy().into_owned();
            for item in open_tasks {
                if !item.has_delivery {
                    continue;
                }
                let Ok(state) = read_task_state(&base, &item.id) else {
                    continue;
                };
                if let Some(pr) = state.delivery.as_ref().and_then(|d| d.pr.as_ref())
                    && pr.state == PrState::Open
                {
                    targets.push(Target {
                        root: base.clone(),
                        root_str: base_str.clone(),
                        task_id: item.id.clone(),
                    });
                }
            }
        }

        if targets.is_empty() {
            return PrWatchPollSummary::default();
        }

        let targets = Arc::new(targets);
        let cursor = Arc::new(AtomicUsize::new(0));
        let checked = Arc::new(AtomicUsize::new(0));
        let merged = Arc::new(AtomicUsize::new(0));
        let errors = Arc::new(AtomicUsize::new(0));

        let worker_count = MAX_PR_SYNC_CONCURRENCY.min(targets.len());
        let mut workers = Vec::with_capacity(worker_count);

        for _ in 0..worker_count {
            let inner = Arc::clone(&self.inner);
            let targets = Arc::clone(&targets);
            let cursor = Arc::clone(&cursor);
            let checked = Arc::clone(&checked);
            let merged = Arc::clone(&merged);
            let errors = Arc::clone(&errors);

            workers.push(tokio::spawn(async move {
                loop {
                    let idx = cursor.fetch_add(1, Ordering::SeqCst);
                    if idx >= targets.len() {
                        break;
                    }
                    let target = &targets[idx];
                    checked.fetch_add(1, Ordering::SeqCst);

                    let check_busy: Option<CheckTaskBusyFn> =
                        inner.opts.is_task_busy.as_ref().map(|f| {
                            let f = Arc::clone(f);
                            let root_s = target.root_str.clone();
                            let tid_s = target.task_id.clone();
                            Arc::new(move || f(&root_s, &tid_s, true)) as CheckTaskBusyFn
                        });

                    let with_lock: Option<WithCleanupLockFn> =
                        inner.opts.with_exclusive_task_lock.as_ref().map(|f| {
                            let f = Arc::clone(f);
                            let root_s = target.root_str.clone();
                            let tid_s = target.task_id.clone();
                            Arc::new(move |fut: BoxCleanupFuture| {
                                f(
                                    root_s.clone(),
                                    tid_s.clone(),
                                    "任务正在运行中".to_string(),
                                    fut,
                                )
                            }) as WithCleanupLockFn
                        });

                    let which_holder;
                    let run_holder;
                    let gh_deps = if let Some(ref owned) = inner.opts.github_deps {
                        which_holder = owned.which_gh.clone();
                        run_holder = owned.run_gh.clone();
                        Some(GitHubCommandDeps {
                            which_gh: which_holder
                                .as_deref()
                                .map(|f| f as &mgs_core::github::WhichGhFn<'_>),
                            run_gh: run_holder
                                .as_deref()
                                .map(|f| f as &mgs_core::github::RunGhFn<'_>),
                        })
                    } else {
                        None
                    };

                    let res = sync_task_pr_status(
                        &target.root,
                        &target.task_id,
                        SyncTaskPrStatusOptions {
                            github_deps: gh_deps.as_ref(),
                            safe_auto_cleanup: Some(true),
                            force_discard_worktree: false,
                            is_task_busy: false,
                            check_task_busy: check_busy,
                            with_cleanup_lock: with_lock,
                        },
                    )
                    .await;

                    match res {
                        Ok(res) => {
                            if res.merged {
                                merged.fetch_add(1, Ordering::SeqCst);
                                if res.cleaned_worktree
                                    && let Some(ref cb) = inner.opts.on_worktree_cleaned
                                {
                                    cb(&target.root_str, &target.task_id);
                                }
                                if res.retained_worktree == Some(true) {
                                    let reason_text = match res.retain_reason {
                                        Some(
                                            PrWorktreeRetainReason::TaskBusy
                                            | PrWorktreeRetainReason::WorktreeLocked,
                                        ) => format!(
                                            "远端 PR #{} 已合并，但当前任务或 Worktree 正在执行中，已保留工作区",
                                            res.pr.number
                                        ),
                                        Some(PrWorktreeRetainReason::GitUnreadable) => format!(
                                            "远端 PR #{} 已合并，但未能读取本地 Git 状态，已保留工作区",
                                            res.pr.number
                                        ),
                                        _ => format!(
                                            "远端 PR #{} 已合并，但本地 Worktree 仍有未提交改动或新提交，已保留工作区",
                                            res.pr.number
                                        ),
                                    };
                                    let _ = update_task_meta(
                                        &target.root,
                                        &target.task_id,
                                        UpdateTaskMetaPatch {
                                            attention_reason: Some(Some(reason_text.clone())),
                                            ..Default::default()
                                        },
                                        UpdateTaskMetaOptions {
                                            expected_revision: None,
                                            preserve_updated_at: Some(true),
                                        },
                                    )
                                    .await;
                                    if let Some(ref cb) = inner.opts.on_attention {
                                        cb(PrAttentionEvent {
                                            root: target.root_str.clone(),
                                            task_id: target.task_id.clone(),
                                            kind: PrAttentionKind::Ready,
                                            title: format!(
                                                "Mangosteen · PR #{} 已合并（保留本地 Worktree）",
                                                res.pr.number
                                            ),
                                            body: reason_text,
                                        });
                                    }
                                }
                                if let Some(ref cb) = inner.opts.on_task_updated {
                                    cb(&target.root_str, &target.task_id);
                                }
                            } else if (res.pr_changed || res.attention_cleared == Some(true))
                                && let Some(ref cb) = inner.opts.on_task_updated
                            {
                                cb(&target.root_str, &target.task_id);
                            }
                        }
                        Err(_) => {
                            errors.fetch_add(1, Ordering::SeqCst);
                        }
                    }
                }
            }));
        }

        for w in workers {
            let _ = w.await;
        }

        PrWatchPollSummary {
            checked: checked.load(Ordering::SeqCst),
            merged: merged.load(Ordering::SeqCst),
            ci_failures_notified: 0,
            errors: errors.load(Ordering::SeqCst),
        }
    }
}
