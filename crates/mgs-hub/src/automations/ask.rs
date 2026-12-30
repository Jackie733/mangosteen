//! Read-only task consultation (`ask`) runner for automations.
//!
//! Mirrors `src/hub/automation_ask.ts` using clean trait abstractions (`AutomationAskExecutor`,
//! `LocalProjectResolver`) so `automations` stays decoupled from Wave 2 `HubExecutor` and registry
//! concrete implementations.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;

use mgs_core::engine::read_task_state;
use mgs_core::fs::canonical_root;
use mgs_core::general_workspace::{general_workspace_root, is_general_workspace};
use mgs_core::validate::assert_task_id;
use mgs_protocol::{
    GENERAL_WORKSPACE_ID, MangosteenError, MangosteenErrorCode, MangosteenResult, RunStatus,
};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use super::types::{AutomationAction, AutomationReport};

/// Event emitted by the executor while a consultation run is executing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutomationConsultEventKind {
    RunEnded,
    TaskUpdated,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutomationConsultEvent {
    pub kind: AutomationConsultEventKind,
    pub root: PathBuf,
    pub task_id: String,
}

/// Resolves a local project ID to its canonical root path.
pub trait LocalProjectResolver: Send + Sync {
    fn resolve_local_project_root(&self, project_id: &str) -> Option<PathBuf>;

    fn general_workspace_root(&self) -> PathBuf {
        general_workspace_root()
    }
}

/// Executor hooks required by `query_automation_task`.
pub trait AutomationAskExecutor: Send + Sync {
    fn consult_task<'a>(
        &'a self,
        root: &'a Path,
        task_id: &'a str,
        question: &'a str,
        automation: bool,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<String>> + Send + 'a>>;

    fn is_run_active(&self, run_id: &str) -> bool;

    fn subscribe_events(&self) -> broadcast::Receiver<AutomationConsultEvent>;

    fn cancel_task_run<'a>(
        &'a self,
        root: &'a Path,
        task_id: &'a str,
        run_id: &'a str,
        exact: bool,
    ) -> Pin<Box<dyn Future<Output = MangosteenResult<()>> + Send + 'a>>;
}

/// Checks whether a scoped project ID references a remote node (`<nodeId>::<localProjectId>`).
/// Mirrors `parseScopedProjectId(projectId).isRemote` in `src/hub/nodes/types.ts`.
pub fn is_remote_scoped_project_id(scoped_id: &str) -> bool {
    let Some((node_id, local_id)) = scoped_id.split_once("::") else {
        return false;
    };
    !node_id.is_empty() && node_id != "local" && !local_id.is_empty()
}

pub fn resolve_local_root(
    project_id: &str,
    resolver: &dyn LocalProjectResolver,
) -> MangosteenResult<PathBuf> {
    if project_id == GENERAL_WORKSPACE_ID {
        let root = resolver.general_workspace_root();
        if !is_general_workspace(&root) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                "未找到通用对话工作区",
            ));
        }
        return canonical_root(&root);
    }
    if is_remote_scoped_project_id(project_id) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::Forbidden,
            "自动化只能查询当前设备上的任务",
        ));
    }
    resolver
        .resolve_local_project_root(project_id)
        .ok_or_else(|| {
            MangosteenError::new(MangosteenErrorCode::NotFound, "未找到自动化关联的本地项目")
        })
}

pub async fn query_automation_task(
    executor: &dyn AutomationAskExecutor,
    resolver: &dyn LocalProjectResolver,
    action: &AutomationAction,
    cancel: CancellationToken,
) -> MangosteenResult<AutomationReport> {
    let (project_id, raw_task_id, question) = match action {
        AutomationAction::Ask {
            project_id,
            task_id,
            question,
        } => (project_id.as_str(), task_id.as_str(), question.as_str()),
        _ => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "未知的自动化操作",
            ));
        }
    };

    if cancel.is_cancelled() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "只读会诊已取消",
        ));
    }

    let task_id = assert_task_id(raw_task_id)?;
    let root = resolve_local_root(project_id, resolver)?;

    // Subscribe BEFORE starting consult_task to avoid missing fast completion events.
    let mut rx = executor.subscribe_events();
    let run_id = executor
        .consult_task(&root, task_id, question, true)
        .await?;

    // A fast driver may already have finished. A concurrent lead must not delay this answer.
    while !cancel.is_cancelled() && executor.is_run_active(&run_id) {
        tokio::select! {
            _ = cancel.cancelled() => break,
            recv = rx.recv() => {
                match recv {
                    Ok(ev) => {
                        if matches!(
                            ev.kind,
                            AutomationConsultEventKind::RunEnded
                                | AutomationConsultEventKind::TaskUpdated
                        ) && ev.root == root
                            && ev.task_id == task_id
                            && !executor.is_run_active(&run_id)
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Re-check loop condition immediately.
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }

    if cancel.is_cancelled() {
        let _ = executor
            .cancel_task_run(&root, task_id, &run_id, true)
            .await;
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "只读会诊已取消",
        ));
    }

    let state = read_task_state(&root, task_id)?;
    let run = state.runs.iter().find(|entry| entry.id == run_id);
    if run.map(|r| r.status) != Some(RunStatus::Succeeded) {
        let reason = if run.map(|r| r.status) == Some(RunStatus::Cancelled) {
            "只读会诊已取消"
        } else {
            "只读会诊执行失败"
        };
        let msg = run
            .and_then(|r| r.error_summary.as_deref())
            .filter(|s| !s.is_empty())
            .unwrap_or(reason);
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            msg,
        ));
    }

    let report = state
        .messages
        .iter()
        .find_map(|msg| {
            if msg.run_id.as_deref() == Some(run_id.as_str()) {
                msg.consultation.as_ref()
            } else {
                None
            }
        })
        .ok_or_else(|| {
            MangosteenError::new(MangosteenErrorCode::ExecutionFailed, "只读会诊未返回结果")
        })?;

    Ok(AutomationReport {
        summary: report.summary.clone(),
        items: None,
        text: Some(report.markdown.clone()),
    })
}
