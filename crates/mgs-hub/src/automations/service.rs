//! Automation persistence, scheduling, execution lifecycle, and recovery service.
//!
//! Mirrors `src/hub/automations.ts` with 100% functional, security, and behavioral parity:
//! - One owner per Hub runtime; synchronous state commits (`0o600` atomic JSON) before yielding
//! - Restart recovery marks interrupted `active` runs as failed without auto-retrying
//! - Strict no-replay / no-overlap scheduler (`tick(startup)` skips missed or overlapping ticks)
//! - Preview trials never mutate history or consume baseline snapshots (converting first-time
//!   `changes` previews to `digest`)
//! - Never leaks saved write-only Gitee tokens in `list()`, `history()`, or `AutomationUpdate`

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mgs_core::fs::{AtomicWriteOptions, atomic_write_json};
use mgs_core::validate::MAX_SAFE_INT;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tracing::error;
use uuid::Uuid;

use super::gitee::GiteeSnapshot;
use super::schedule::{next_automation_at, parse_automation};
use super::types::{
    AutomationAction, AutomationInput, AutomationNotice, AutomationReport, AutomationRule,
    AutomationRun, AutomationRunStatus, AutomationTrigger,
};

static UUID_FILE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-f0-9-]{36}\.json$").expect("valid regex"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActiveRun {
    at: i64,
    trigger: AutomationTrigger,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredRule {
    schema_version: u32,
    id: String,
    input: AutomationInput,
    next_at: Option<i64>,
    active: Option<ActiveRun>,
    history: Vec<AutomationRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    snapshot: Option<GiteeSnapshot>,
    attention: Option<String>,
    notice: Option<AutomationNotice>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutomationQueryResult {
    pub report: AutomationReport,
    pub snapshot: Option<GiteeSnapshot>,
    pub notify: bool,
}

pub type AutomationQueryFuture =
    Pin<Box<dyn Future<Output = MangosteenResult<AutomationQueryResult>> + Send>>;

pub type AutomationQueryFn = Arc<
    dyn Fn(AutomationInput, Option<GiteeSnapshot>, i64, CancellationToken) -> AutomationQueryFuture
        + Send
        + Sync,
>;

pub type AutomationUpdateFn = Arc<dyn Fn(AutomationUpdate) + Send + Sync>;
pub type AutomationClockFn = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationUpdate {
    pub attention_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

fn default_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn view(rule: &StoredRule) -> AutomationRule {
    let last_run = rule.history.first().map(|last| AutomationRun {
        at: last.at,
        status: last.status,
        trigger: last.trigger,
        summary: last.summary.clone(),
        items: None,
        text: None,
    });
    AutomationRule {
        id: rule.id.clone(),
        name: rule.input.name.clone(),
        schedule: rule.input.schedule.clone(),
        action: rule.input.action.clone(),
        enabled: rule.input.enabled,
        notify: rule.input.notify,
        next_at: rule.next_at,
        running: rule.active.is_some(),
        last_run,
        attention: rule.attention.clone(),
        notice: rule.notice.clone(),
    }
}

fn same_query(a: &AutomationInput, b: &AutomationInput) -> bool {
    a.token == b.token && a.action == b.action
}

fn history_with(rule: &StoredRule, run: AutomationRun) -> Vec<AutomationRun> {
    let mut out = Vec::with_capacity(rule.history.len().min(29) + 1);
    out.push(run);
    out.extend(rule.history.iter().take(29).cloned());
    out
}

fn failure_message(error: &MangosteenError) -> String {
    if !error.message.is_empty() {
        error.message.clone()
    } else {
        "查询失败，请检查连接与授权".to_string()
    }
}

struct ServiceState {
    rules: HashMap<String, StoredRule>,
    rule_order: Vec<String>,
    previews: HashSet<String>,
    started: bool,
    timer_handle: Option<JoinHandle<()>>,
}

struct ServiceInner {
    directory: PathBuf,
    query: AutomationQueryFn,
    on_update: AutomationUpdateFn,
    clock: AutomationClockFn,
    shutdown: CancellationToken,
    load_failures: AtomicUsize,
    state: Mutex<ServiceState>,
}

impl ServiceInner {
    fn now(&self) -> i64 {
        (self.clock)()
    }

    fn attention_count_locked(&self, st: &ServiceState) -> usize {
        let mut count = self.load_failures.load(Ordering::Relaxed);
        for rule in st.rules.values() {
            if rule.attention.is_some() {
                count += 1;
            }
        }
        count
    }

    fn commit_locked(
        &self,
        st: &mut ServiceState,
        rule: StoredRule,
        notify: bool,
    ) -> MangosteenResult<AutomationUpdate> {
        let file_path = self.directory.join(format!("{}.json", rule.id));
        atomic_write_json(&file_path, &rule, AtomicWriteOptions::with_mode(0o600))?;
        let id = rule.id.clone();
        let update_title = if notify {
            rule.notice.as_ref().map(|_| rule.input.name.clone())
        } else {
            None
        };
        let update_body = if notify {
            rule.notice.as_ref().map(|n| n.body.clone())
        } else {
            None
        };
        if !st.rules.contains_key(&id) {
            st.rule_order.push(id.clone());
        }
        st.rules.insert(id, rule);
        Ok(AutomationUpdate {
            attention_count: self.attention_count_locked(st),
            title: update_title,
            body: update_body,
        })
    }

    fn emit_update(&self, update: AutomationUpdate) {
        (self.on_update)(update);
    }

    fn launch_locked(
        self: &Arc<Self>,
        st: &mut ServiceState,
        mut rule: StoredRule,
        trigger: AutomationTrigger,
    ) -> MangosteenResult<(AutomationRule, AutomationUpdate)> {
        let active = ActiveRun {
            trigger,
            at: self.now(),
        };
        rule.active = Some(active.clone());
        let rule_for_task = rule.clone();
        let update = self.commit_locked(st, rule.clone(), false)?;
        let out_view = view(&rule);

        let inner = Arc::clone(self);
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                inner.finish(rule_for_task, active).await;
            });
        } else {
            error!(
                rule_id = %rule_for_task.id,
                "[mangosteen] 无法保存自动化运行结果：当前不在 Tokio 运行时中"
            );
        }
        Ok((out_view, update))
    }

    async fn finish(&self, rule: StoredRule, active: ActiveRun) {
        let input = rule.input.clone();
        let timeout_ms: u64 = if matches!(input.action, AutomationAction::Ask { .. }) {
            900_000
        } else {
            120_000
        };

        let run_cancel = self.shutdown.child_token();
        let fut = (self.query)(
            input.clone(),
            rule.snapshot.clone(),
            active.at,
            run_cancel.clone(),
        );
        let timed = tokio::time::timeout(Duration::from_millis(timeout_ms), fut).await;

        let (result, attention): (AutomationQueryResult, Option<String>) = match timed {
            Ok(Ok(res)) => (res, None),
            Ok(Err(err)) => {
                let msg = failure_message(&err);
                let notify = rule.attention.as_deref() != Some(msg.as_str());
                (
                    AutomationQueryResult {
                        report: AutomationReport {
                            summary: msg.clone(),
                            items: None,
                            text: None,
                        },
                        snapshot: rule.snapshot.clone(),
                        notify,
                    },
                    Some(msg),
                )
            }
            Err(_) => {
                run_cancel.cancel();
                let msg = "查询超时，请检查网络或模型状态".to_string();
                let notify = rule.attention.as_deref() != Some(msg.as_str());
                (
                    AutomationQueryResult {
                        report: AutomationReport {
                            summary: msg.clone(),
                            items: None,
                            text: None,
                        },
                        snapshot: rule.snapshot.clone(),
                        notify,
                    },
                    Some(msg),
                )
            }
        };

        if self.shutdown.is_cancelled() {
            return;
        }

        let update_res = {
            let mut st = self.state.lock().expect("automation service lock poisoned");
            let Some(current) = st.rules.get(&rule.id).cloned() else {
                return;
            };
            let run = AutomationRun {
                at: active.at,
                trigger: active.trigger,
                status: if attention.is_some() {
                    AutomationRunStatus::Failed
                } else {
                    AutomationRunStatus::Success
                },
                summary: result.report.summary.clone(),
                items: result.report.items,
                text: result.report.text,
            };
            let notify = input.notify && result.notify;
            let notice = if notify {
                Some(AutomationNotice {
                    at: self.now(),
                    body: run.summary.clone(),
                })
            } else {
                current.notice.clone()
            };
            let updated = StoredRule {
                history: history_with(&current, run),
                snapshot: result.snapshot,
                active: None,
                attention,
                notice,
                ..current
            };
            self.commit_locked(&mut st, updated, notify)
        };

        match update_res {
            Ok(update) => self.emit_update(update),
            Err(_) => {
                error!(
                    rule_id = %rule.id,
                    "[mangosteen] 无法保存自动化 {} 运行结果",
                    rule.id
                );
            }
        }
    }

    fn tick(self: &Arc<Self>, startup: bool) {
        let now = self.now();
        let mut updates = Vec::new();
        {
            let mut st = self.state.lock().expect("automation service lock poisoned");
            let ids: Vec<String> = st.rule_order.clone();
            for id in ids {
                let Some(rule) = st.rules.get(&id).cloned() else {
                    continue;
                };
                let Some(prev_next_at) = rule.next_at else {
                    continue;
                };
                if prev_next_at > now || !rule.input.enabled {
                    continue;
                }
                let Ok(next_at) = next_automation_at(&rule.input.schedule, now, Some(prev_next_at))
                else {
                    error!(rule_id = %rule.id, "[mangosteen] 无法调度自动化 {}", rule.id);
                    continue;
                };
                let missed = startup || now - prev_next_at >= 60_000;
                if missed || rule.active.is_some() || st.previews.contains(&rule.id) {
                    let run = AutomationRun {
                        at: prev_next_at,
                        trigger: AutomationTrigger::Scheduled,
                        status: AutomationRunStatus::Skipped,
                        summary: if missed {
                            "错过计划时间，已跳过，不补跑".to_string()
                        } else {
                            "上次运行尚未结束，已跳过".to_string()
                        },
                        items: None,
                        text: None,
                    };
                    let updated = StoredRule {
                        next_at,
                        history: history_with(&rule, run),
                        ..rule
                    };
                    if let Ok(update) = self.commit_locked(&mut st, updated, false) {
                        updates.push(update);
                    }
                } else {
                    let updated = StoredRule { next_at, ..rule };
                    if let Ok((_, update)) =
                        self.launch_locked(&mut st, updated, AutomationTrigger::Scheduled)
                    {
                        updates.push(update);
                    }
                }
            }
        }
        for update in updates {
            self.emit_update(update);
        }
    }
}

#[derive(Clone)]
pub struct AutomationService {
    inner: Arc<ServiceInner>,
}

impl AutomationService {
    pub fn new(
        hub_dir: impl Into<PathBuf>,
        query: AutomationQueryFn,
        on_update: AutomationUpdateFn,
        clock: Option<AutomationClockFn>,
    ) -> Self {
        let directory = hub_dir.into().join("automations");
        Self {
            inner: Arc::new(ServiceInner {
                directory,
                query,
                on_update,
                clock: clock.unwrap_or_else(|| Arc::new(default_now_ms)),
                shutdown: CancellationToken::new(),
                load_failures: AtomicUsize::new(0),
                state: Mutex::new(ServiceState {
                    rules: HashMap::new(),
                    rule_order: Vec::new(),
                    previews: HashSet::new(),
                    started: false,
                    timer_handle: None,
                }),
            }),
        }
    }

    pub fn load_failures(&self) -> usize {
        self.inner.load_failures.load(Ordering::Relaxed)
    }

    pub fn attention_count(&self) -> usize {
        let st = self
            .inner
            .state
            .lock()
            .expect("automation service lock poisoned");
        self.inner.attention_count_locked(&st)
    }

    pub fn start(&self) {
        let mut updates = Vec::new();
        {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("automation service lock poisoned");
            if st.started {
                return;
            }
            st.started = true;

            if self.inner.directory.exists()
                && let Ok(entries) = std::fs::read_dir(&self.inner.directory)
            {
                let mut files: Vec<(String, PathBuf)> = entries
                    .flatten()
                    .filter_map(|e| {
                        let ft = e.file_type().ok()?;
                        if !ft.is_file() {
                            return None;
                        }
                        let name = e.file_name().to_str()?.to_string();
                        if !UUID_FILE_RE.is_match(&name) {
                            return None;
                        }
                        Some((name, e.path()))
                    })
                    .collect();
                files.sort_by(|a, b| a.0.cmp(&b.0));

                for (file_name, file_path) in files {
                    match load_and_validate_rule(&file_path, &file_name) {
                        Ok(mut rule) => {
                            if let Some(active) = rule.active.take() {
                                let summary = "上次运行因 Hub 退出中断，未自动重试".to_string();
                                let failed_run = AutomationRun {
                                    at: active.at,
                                    trigger: active.trigger,
                                    status: AutomationRunStatus::Failed,
                                    summary: summary.clone(),
                                    items: None,
                                    text: None,
                                };
                                rule.history = history_with(&rule, failed_run);
                                rule.attention = Some(summary);
                                if let Ok(update) = self.inner.commit_locked(&mut st, rule, false) {
                                    updates.push(update);
                                }
                            } else {
                                let id = rule.id.clone();
                                if !st.rules.contains_key(&id) {
                                    st.rule_order.push(id.clone());
                                }
                                st.rules.insert(id, rule);
                            }
                        }
                        Err(_) => {
                            self.inner.load_failures.fetch_add(1, Ordering::Relaxed);
                            error!(
                                file = %file_name,
                                "[mangosteen] 无法加载自动化 {}，已保留原文件",
                                file_name
                            );
                        }
                    }
                }
            }
        }

        for update in updates {
            self.inner.emit_update(update);
        }

        self.inner.tick(true);

        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            let inner = Arc::clone(&self.inner);
            let cancel = self.inner.shutdown.clone();
            let handle = rt.spawn(async move {
                let mut interval = tokio::time::interval(Duration::from_secs(15));
                interval.tick().await; // consume immediate first tick
                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = interval.tick() => {
                            inner.tick(false);
                        }
                    }
                }
            });
            let mut st = self
                .inner
                .state
                .lock()
                .expect("automation service lock poisoned");
            st.timer_handle = Some(handle);
        }
    }

    pub fn stop(&self) {
        self.inner.shutdown.cancel();
        let mut st = self
            .inner
            .state
            .lock()
            .expect("automation service lock poisoned");
        if let Some(handle) = st.timer_handle.take() {
            handle.abort();
        }
    }

    pub fn list(&self) -> Vec<AutomationRule> {
        let st = self
            .inner
            .state
            .lock()
            .expect("automation service lock poisoned");
        st.rule_order
            .iter()
            .filter_map(|id| st.rules.get(id))
            .map(view)
            .collect()
    }

    pub fn history(&self, id: &str) -> MangosteenResult<Vec<AutomationRun>> {
        let st = self
            .inner
            .state
            .lock()
            .expect("automation service lock poisoned");
        let rule = st
            .rules
            .get(id)
            .ok_or_else(|| MangosteenError::new(MangosteenErrorCode::NotFound, "自动化不存在"))?;
        Ok(rule.history.clone())
    }

    pub fn save(&self, body: &Value, id: Option<&str>) -> MangosteenResult<AutomationRule> {
        let obj = body.as_object().ok_or_else(|| {
            MangosteenError::new(MangosteenErrorCode::InvalidInput, "自动化配置格式不正确")
        })?;
        let (rule_view, update) = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("automation service lock poisoned");
            let old = match id {
                Some(rule_id) => Some(require_idle(&st, rule_id)?.clone()),
                None => None,
            };

            let toggle = old.is_some() && obj.len() == 1 && obj.contains_key("enabled");
            let input = if toggle {
                let old_ref = old.as_ref().expect("toggle implies old");
                let mut merged = serde_json::to_value(&old_ref.input).map_err(|_| {
                    MangosteenError::new(MangosteenErrorCode::InvalidInput, "自动化配置格式不正确")
                })?;
                if let Some(m) = merged.as_object_mut() {
                    m.insert("enabled".to_string(), obj["enabled"].clone());
                }
                parse_automation(&merged, old_ref.input.token.as_deref())?
            } else {
                parse_automation(body, old.as_ref().and_then(|o| o.input.token.as_deref()))?
            };

            let unchanged = old.as_ref().is_some_and(|o| same_query(&o.input, &input));
            let keep_time = old
                .as_ref()
                .is_some_and(|o| o.input.enabled && o.input.schedule == input.schedule);
            let next_at = if !input.enabled {
                None
            } else if keep_time {
                old.as_ref().and_then(|o| o.next_at)
            } else {
                let now = self.inner.now();
                next_automation_at(&input.schedule, now, Some(now))?
            };

            let rule = StoredRule {
                schema_version: 1,
                id: old
                    .as_ref()
                    .map(|o| o.id.clone())
                    .unwrap_or_else(|| Uuid::new_v4().to_string()),
                history: old.as_ref().map(|o| o.history.clone()).unwrap_or_default(),
                snapshot: if unchanged {
                    old.as_ref().and_then(|o| o.snapshot.clone())
                } else {
                    None
                },
                notice: if unchanged && input.notify {
                    old.as_ref().and_then(|o| o.notice.clone())
                } else {
                    None
                },
                attention: if unchanged {
                    old.as_ref().and_then(|o| o.attention.clone())
                } else {
                    None
                },
                input,
                next_at,
                active: None,
            };
            let rv = view(&rule);
            let update = self.inner.commit_locked(&mut st, rule, false)?;
            (rv, update)
        };
        self.inner.emit_update(update);
        Ok(rule_view)
    }

    pub fn remove(&self, id: &str) -> MangosteenResult<()> {
        let update = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("automation service lock poisoned");
            require_idle(&st, id)?;
            let file_path = self.inner.directory.join(format!("{id}.json"));
            std::fs::remove_file(&file_path).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("删除自动化失败: {err}"),
                )
            })?;
            st.rules.remove(id);
            st.rule_order.retain(|item| item != id);
            AutomationUpdate {
                attention_count: self.inner.attention_count_locked(&st),
                title: None,
                body: None,
            }
        };
        self.inner.emit_update(update);
        Ok(())
    }

    pub async fn preview(
        &self,
        body: &Value,
        signal: CancellationToken,
    ) -> MangosteenResult<AutomationReport> {
        let obj = body.as_object().ok_or_else(|| {
            MangosteenError::new(MangosteenErrorCode::InvalidInput, "自动化配置格式不正确")
        })?;
        let preview_id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(ToString::to_string);

        let (input, previous, guard) = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("automation service lock poisoned");
            let old = match preview_id.as_deref() {
                Some(rule_id) => Some(require_idle(&st, rule_id)?.clone()),
                None => None,
            };
            let input =
                parse_automation(body, old.as_ref().and_then(|o| o.input.token.as_deref()))?;
            let guard = if let Some(ref o) = old {
                st.previews.insert(o.id.clone());
                Some(PreviewGuard {
                    inner: Arc::clone(&self.inner),
                    id: o.id.clone(),
                })
            } else {
                None
            };
            let previous = old.and_then(|o| {
                if same_query(&o.input, &input) {
                    o.snapshot
                } else {
                    None
                }
            });
            (input, previous, guard)
        };
        let _guard = guard;

        // A trial before the first successful poll is a full preview, not a saved baseline.
        let trial = match (&input.action, &previous) {
            (AutomationAction::Changes { repos }, None) => AutomationInput {
                action: AutomationAction::Digest {
                    repos: repos.clone(),
                },
                ..input
            },
            _ => input,
        };

        let combined = CancellationToken::new();
        let combined_sig = combined.clone();
        let shutdown = self.inner.shutdown.clone();
        let bridge = tokio::spawn(async move {
            tokio::select! {
                _ = signal.cancelled() => combined_sig.cancel(),
                _ = shutdown.cancelled() => combined_sig.cancel(),
                _ = combined_sig.cancelled() => {}
            }
        });

        let fut = (self.inner.query)(trial, previous, self.inner.now(), combined.clone());
        let timed = tokio::time::timeout(Duration::from_millis(120_000), fut).await;
        combined.cancel();
        bridge.abort();

        match timed {
            Ok(Ok(res)) => Ok(res.report),
            Ok(Err(err)) => Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                failure_message(&err),
            )),
            Err(_) => Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "查询超时，请检查网络或模型状态",
            )),
        }
    }

    pub fn run(&self, id: &str) -> MangosteenResult<AutomationRule> {
        let (rule_view, update) = {
            let mut st = self
                .inner
                .state
                .lock()
                .expect("automation service lock poisoned");
            let rule = require_idle(&st, id)?.clone();
            self.inner
                .launch_locked(&mut st, rule, AutomationTrigger::Manual)?
        };
        self.inner.emit_update(update);
        Ok(rule_view)
    }

    pub fn tick(&self, startup: bool) {
        self.inner.tick(startup);
    }
}

struct PreviewGuard {
    inner: Arc<ServiceInner>,
    id: String,
}

impl Drop for PreviewGuard {
    fn drop(&mut self) {
        if let Ok(mut st) = self.inner.state.lock() {
            st.previews.remove(&self.id);
        }
    }
}

fn require_idle<'a>(st: &'a ServiceState, id: &str) -> MangosteenResult<&'a StoredRule> {
    let rule = st
        .rules
        .get(id)
        .ok_or_else(|| MangosteenError::new(MangosteenErrorCode::NotFound, "自动化不存在"))?;
    if rule.active.is_some() || st.previews.contains(id) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::AlreadyRunning,
            "该自动化正在运行，请等待完成",
        ));
    }
    Ok(rule)
}

fn load_and_validate_rule(file_path: &PathBuf, file_name: &str) -> MangosteenResult<StoredRule> {
    let raw_str = std::fs::read_to_string(file_path).map_err(|_| {
        MangosteenError::new(MangosteenErrorCode::CorruptRecord, "Invalid automation")
    })?;
    let raw_val: Value = serde_json::from_str(&raw_str).map_err(|_| {
        MangosteenError::new(MangosteenErrorCode::CorruptRecord, "Invalid automation")
    })?;
    let mut rule: StoredRule = serde_json::from_value(raw_val.clone()).map_err(|_| {
        MangosteenError::new(MangosteenErrorCode::CorruptRecord, "Invalid automation")
    })?;
    if rule.schema_version != 1
        || format!("{}.json", rule.id) != file_name
        || rule
            .next_at
            .is_some_and(|n| !(-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&n))
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "Invalid automation",
        ));
    }
    let input_val = raw_val.get("input").ok_or_else(|| {
        MangosteenError::new(MangosteenErrorCode::CorruptRecord, "Invalid automation")
    })?;
    rule.input = parse_automation(input_val, None)?;
    Ok(rule)
}
