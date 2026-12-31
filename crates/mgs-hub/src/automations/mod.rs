//! Scheduled automations, DST-safe calendar scheduling, Gitee issue polling, and read-only ask runners.
//!
//! Mirrors `src/hub/automation_types.ts`, `src/hub/automation_schedule.ts`,
//! `src/hub/automation_gitee.ts`, `src/hub/automation_ask.ts`, and `src/hub/automations.ts`.

pub mod ask;
pub mod gitee;
pub mod schedule;
pub mod service;
pub mod types;

pub use ask::{
    AutomationAskExecutor, AutomationConsultEvent, AutomationConsultEventKind,
    LocalProjectResolver, is_remote_scoped_project_id, query_automation_task, resolve_local_root,
};
pub use gitee::{
    GiteeHttpClient, GiteeHttpFuture, GiteeHttpRequest, GiteeHttpResponse, GiteeIssue,
    GiteeQueryOutput, GiteeSnapshot, ReqwestGiteeClient, is_gitee_repo, make_gitee_report,
    query_gitee,
};
pub use schedule::{next_automation_at, parse_automation};
pub use service::{
    AutomationClockFn, AutomationQueryFn, AutomationQueryFuture, AutomationQueryResult,
    AutomationService, AutomationUpdate, AutomationUpdateFn,
};
pub use types::{
    AutomationAction, AutomationInput, AutomationItem, AutomationItemGroup, AutomationNotice,
    AutomationReport, AutomationRule, AutomationRun, AutomationRunStatus, AutomationSchedule,
    AutomationSeed, AutomationTrigger,
};
