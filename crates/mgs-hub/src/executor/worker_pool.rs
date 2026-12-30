//! Bounded, task-isolated, sandbox-checked warm ACP & Codex worker pool.
//!
//! Mirrors `src/hub/executor/worker_pool.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mgs_core::fs::{AtomicWriteOptions, atomic_write_json, is_process_alive, read_json_strict};
use mgs_core::process_tree::configure_tokio_process_group;
use mgs_core::shell::{ShellResolveDeps, resolve_command_spawn};
use mgs_protocol::{
    HarnessId, MangosteenError, MangosteenErrorCode, MangosteenResult, RunWorkerMode,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::process::Command as TokioCommand;
use tokio::sync::Notify;
use tokio::task::JoinHandle;

use crate::codex_app_server::{CodexClientConnection, create_codex_client_connection};
use crate::drivers::acp_driver::{AcpClientConnection, create_acp_client_connection};
use crate::drivers::acp_profiles::{AcpHarnessProfile, acp_profiles};
use crate::registry::resolve_hub_dir;

use super::types::{
    OrphanProcessIdentityExpectation, canonical_or_self_str, hide_tokio_command_window,
    is_process_group_alive, now_ms, read_process_identity, terminate_orphaned_process_group,
};

pub const DEFAULT_MAX_IDLE_GLOBAL: usize = 6;
pub const DEFAULT_IDLE_TTL_MS: u64 = 20 * 60_000;
pub const DEFAULT_MAX_TURNS_PER_WORKER: usize = 32;
pub const DEFAULT_MAX_WORKER_AGE_MS: u64 = 60 * 60_000;

pub fn default_warm_worker_harnesses() -> HashSet<HarnessId> {
    [HarnessId::Agy, HarnessId::Codex, HarnessId::Acp]
        .into_iter()
        .collect()
}

pub fn default_max_idle_per_harness() -> HashMap<HarnessId, usize> {
    [
        (HarnessId::Agy, 2),
        (HarnessId::Codex, 2),
        (HarnessId::Acp, 2),
    ]
    .into_iter()
    .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WarmWorkerScope {
    Lead,
    Readonly,
}

impl WarmWorkerScope {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Lead => "lead",
            Self::Readonly => "readonly",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WarmWorkerProtocol {
    Acp,
    Codex,
}

#[derive(Debug, Clone)]
pub struct WorkerLeaseKeyComponents<'a> {
    pub harness: HarnessId,
    pub runtime_identity: Option<&'a str>,
    pub scope: WarmWorkerScope,
    pub root: &'a Path,
    pub task_id: &'a str,
    pub code_root: &'a Path,
    pub command: &'a str,
    pub args: &'a [String],
    pub env_signature: &'a str,
    pub mcp_signature: Option<&'a str>,
    pub reuse_key: Option<&'a str>,
}

#[derive(Clone)]
pub struct AcquireWorkerRequest {
    pub protocol: WarmWorkerProtocol,
    pub profile: Option<AcpHarnessProfile>,
    pub transition_from_reuse_key: Option<String>,
    pub harness: HarnessId,
    pub runtime_identity: Option<String>,
    pub scope: WarmWorkerScope,
    pub root: PathBuf,
    pub task_id: String,
    pub code_root: PathBuf,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub mcp_signature: Option<String>,
    pub reuse_key: Option<String>,
}

#[derive(Clone)]
pub enum WarmWorkerConnectionHandle {
    Acp(AcpClientConnection),
    Codex(CodexClientConnection),
}

impl WarmWorkerConnectionHandle {
    pub fn protocol(&self) -> WarmWorkerProtocol {
        match self {
            Self::Acp(_) => WarmWorkerProtocol::Acp,
            Self::Codex(_) => WarmWorkerProtocol::Codex,
        }
    }

    pub fn pid(&self) -> Option<u32> {
        match self {
            Self::Acp(c) => c.pid(),
            Self::Codex(c) => c.pid(),
        }
    }

    pub fn is_reusable(&self) -> bool {
        match self {
            Self::Acp(c) => c.is_reusable(),
            Self::Codex(c) => c.is_reusable(),
        }
    }

    pub fn mark_tainted(&self) {
        match self {
            Self::Acp(c) => c.mark_tainted(),
            Self::Codex(c) => c.mark_tainted(),
        }
    }

    pub fn supports_plan_switch(&self) -> bool {
        match self {
            Self::Acp(c) => c.supports_plan_switch(),
            Self::Codex(_) => false,
        }
    }

    pub fn active_codex_thread_id(&self) -> Option<String> {
        match self {
            Self::Codex(c) => c.active_thread_id(),
            Self::Acp(_) => None,
        }
    }

    pub fn dispose_async(&self, grace_ms: u64, on_settled: Option<Arc<dyn Fn() + Send + Sync>>) {
        match self {
            Self::Acp(c) => {
                let cb = on_settled.map(|f| Box::new(move || f()) as Box<dyn FnOnce() + Send>);
                c.dispose_async(Some(grace_ms), cb);
            }
            Self::Codex(c) => {
                c.dispose_async(Some(grace_ms), on_settled);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WorkerState {
    Leased,
    Idle,
    Disposed,
}

struct WarmWorkerSlot {
    id: String,
    lease_key: String,
    reuse_key: Option<String>,
    runtime_identity: String,
    protocol: WarmWorkerProtocol,
    scope: WarmWorkerScope,
    root: String,
    task_id: String,
    harness: HarnessId,
    pid: Option<u32>,
    worker_identity: Option<String>,
    connection: WarmWorkerConnectionHandle,
    state: WorkerState,
    created_at: i64,
    last_used_at: i64,
    turns_served: usize,
    evict_after_turn: bool,
    idle_timer: Option<JoinHandle<()>>,
}

#[derive(Clone)]
pub struct LeasedWarmWorker {
    pub id: String,
    pub protocol: WarmWorkerProtocol,
    pub pid: Option<u32>,
    pub worker_identity: Option<String>,
    pub connection: WarmWorkerConnectionHandle,
}

pub struct AcquireWorkerResult {
    pub worker: LeasedWarmWorker,
    pub worker_mode: RunWorkerMode,
}

#[derive(Debug, Clone, Default)]
pub struct ProtocolWorkerPoolOptions {
    pub enabled_harnesses: Option<HashSet<HarnessId>>,
    pub max_idle_per_harness: Option<HashMap<HarnessId, usize>>,
    pub max_idle_global: Option<usize>,
    pub idle_ttl_ms: Option<u64>,
    pub max_turns_per_worker: Option<usize>,
    pub max_worker_age_ms: Option<u64>,
    /// `Some(None)` disables disk persistence (e.g. unit tests); `None` uses default hub path.
    pub registry_file_path: Option<Option<PathBuf>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessPoolCounts {
    pub leased: usize,
    pub idle: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerPoolStats {
    pub total: usize,
    pub leased: usize,
    pub idle: usize,
    pub by_harness: BTreeMap<String, HarnessPoolCounts>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedWarmWorkerRecord {
    worker_id: String,
    worker_pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    worker_identity: Option<String>,
    hub_pid: u32,
    root: String,
    task_id: String,
    harness: HarnessId,
    created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedWarmWorkerRegistry {
    schema_version: u32,
    entries: Vec<PersistedWarmWorkerRecord>,
}

const EXCLUDED_ENV_KEYS: &[&str] = &["MANGOSTEEN_RUN_ID", "MANGOSTEEN_WORKER_ID"];

pub fn resolve_acp_profile_for_harness(harness: HarnessId) -> Option<AcpHarnessProfile> {
    acp_profiles().into_iter().find(|p| p.harness == harness)
}

pub fn resolve_enabled_warm_harnesses_from_env(raw: Option<&str>) -> HashSet<HarnessId> {
    let env_val;
    let val = match raw {
        Some(v) => Some(v),
        None => {
            env_val = std::env::var("MANGOSTEEN_WARM_WORKER_HARNESSES").ok();
            env_val.as_deref()
        }
    };
    let Some(val) = val else {
        return default_warm_worker_harnesses();
    };
    let trimmed = val.trim().to_ascii_lowercase();
    if trimmed.is_empty() || matches!(trimmed.as_str(), "none" | "0" | "false" | "off") {
        return HashSet::new();
    }
    let mut allowed = HashSet::new();
    for part in trimmed.split(',') {
        match part.trim() {
            "agy" => {
                allowed.insert(HarnessId::Agy);
            }
            "codex" => {
                allowed.insert(HarnessId::Codex);
            }
            "acp" => {
                allowed.insert(HarnessId::Acp);
            }
            _ => {}
        }
    }
    allowed
}

pub fn resolve_idle_ttl_ms_from_env(raw: Option<&str>) -> u64 {
    let env_val;
    let val = match raw {
        Some(v) => Some(v),
        None => {
            env_val = std::env::var("MANGOSTEEN_WARM_WORKER_IDLE_TTL_MS").ok();
            env_val.as_deref()
        }
    };
    if let Some(text) = val {
        let trimmed = text.trim();
        if !trimmed.is_empty()
            && let Ok(parsed) = trimmed.parse::<f64>()
            && parsed.is_finite()
            && parsed >= 100.0
        {
            return parsed.floor() as u64;
        }
    }
    DEFAULT_IDLE_TTL_MS
}

pub fn compute_env_signature(env: &BTreeMap<String, String>) -> String {
    let mut hasher = Sha256::new();
    for (key, val) in env {
        if EXCLUDED_ENV_KEYS.contains(&key.as_str()) {
            continue;
        }
        hasher.update(key.as_bytes());
        hasher.update(b"=");
        hasher.update(val.as_bytes());
        hasher.update([0u8]);
    }
    hex::encode(hasher.finalize())
}

pub fn compute_worker_lease_key(components: &WorkerLeaseKeyComponents<'_>) -> String {
    let mut obj = serde_json::Map::new();
    obj.insert("harness".into(), json!(components.harness));
    obj.insert(
        "runtimeIdentity".into(),
        json!(
            components
                .runtime_identity
                .unwrap_or_else(|| components.harness.as_str())
        ),
    );
    obj.insert("scope".into(), json!(components.scope.as_str()));
    obj.insert("root".into(), json!(canonical_or_self_str(components.root)));
    obj.insert("taskId".into(), json!(components.task_id));
    obj.insert(
        "codeRoot".into(),
        json!(canonical_or_self_str(components.code_root)),
    );
    obj.insert("command".into(), json!(components.command));
    obj.insert("args".into(), json!(components.args));
    obj.insert("envSignature".into(), json!(components.env_signature));
    obj.insert(
        "mcpSignature".into(),
        json!(components.mcp_signature.unwrap_or("")),
    );
    if let Some(rk) = components.reuse_key {
        obj.insert("reuseKey".into(), json!(rk));
    }
    let serialized = serde_json::Value::Object(obj).to_string();
    hex::encode(Sha256::digest(serialized.as_bytes()))
}

struct DisposingWorkerRecord {
    record: PersistedWarmWorkerRecord,
    connection: WarmWorkerConnectionHandle,
}

struct PoolState {
    workers: HashMap<String, WarmWorkerSlot>,
    disposing: HashMap<String, DisposingWorkerRecord>,
}

struct PoolInner {
    state: Mutex<PoolState>,
    disposed_notify: Notify,
    enabled_harnesses: HashSet<HarnessId>,
    max_idle_per_harness: HashMap<HarnessId, usize>,
    max_idle_global: usize,
    idle_ttl_ms: u64,
    max_turns_per_worker: usize,
    max_worker_age_ms: u64,
    registry_file_path: Option<PathBuf>,
}

#[derive(Clone)]
pub struct ProtocolWorkerPool {
    inner: Arc<PoolInner>,
}

impl Default for ProtocolWorkerPool {
    fn default() -> Self {
        Self::new(ProtocolWorkerPoolOptions::default())
    }
}

impl ProtocolWorkerPool {
    pub fn new(options: ProtocolWorkerPoolOptions) -> Self {
        let enabled_harnesses = options
            .enabled_harnesses
            .unwrap_or_else(|| resolve_enabled_warm_harnesses_from_env(None));
        let mut max_idle_per_harness = default_max_idle_per_harness();
        if let Some(overrides) = options.max_idle_per_harness {
            for (k, v) in overrides {
                max_idle_per_harness.insert(k, v);
            }
        }
        let max_idle_global = options.max_idle_global.unwrap_or(DEFAULT_MAX_IDLE_GLOBAL);
        let idle_ttl_ms = options
            .idle_ttl_ms
            .unwrap_or_else(|| resolve_idle_ttl_ms_from_env(None))
            .max(100);
        let max_turns_per_worker = options
            .max_turns_per_worker
            .unwrap_or(DEFAULT_MAX_TURNS_PER_WORKER)
            .max(1);
        let max_worker_age_ms = options
            .max_worker_age_ms
            .unwrap_or(DEFAULT_MAX_WORKER_AGE_MS)
            .max(1_000);
        let registry_file_path = match options.registry_file_path {
            Some(opt) => opt,
            None => Some(resolve_hub_dir().join("warm-workers.json")),
        };

        Self {
            inner: Arc::new(PoolInner {
                state: Mutex::new(PoolState {
                    workers: HashMap::new(),
                    disposing: HashMap::new(),
                }),
                disposed_notify: Notify::new(),
                enabled_harnesses,
                max_idle_per_harness,
                max_idle_global,
                idle_ttl_ms,
                max_turns_per_worker,
                max_worker_age_ms,
                registry_file_path,
            }),
        }
    }

    pub fn is_harness_enabled(&self, harness: HarnessId) -> bool {
        self.inner.enabled_harnesses.contains(&harness)
    }

    pub fn acquire(&self, req: AcquireWorkerRequest) -> MangosteenResult<AcquireWorkerResult> {
        let base_root = canonical_or_self_str(&req.root);
        let code_root_str = canonical_or_self_str(&req.code_root);
        let code_root_path = PathBuf::from(&code_root_str);
        let runtime_identity = req
            .runtime_identity
            .clone()
            .unwrap_or_else(|| req.harness.as_str().to_string());
        let env_signature = compute_env_signature(&req.env);
        let lease_key = compute_worker_lease_key(&WorkerLeaseKeyComponents {
            harness: req.harness,
            runtime_identity: Some(&runtime_identity),
            scope: req.scope,
            root: Path::new(&base_root),
            task_id: &req.task_id,
            code_root: &code_root_path,
            command: &req.command,
            args: &req.args,
            env_signature: &env_signature,
            mcp_signature: req.mcp_signature.as_deref(),
            reuse_key: req.reuse_key.as_deref(),
        });

        let now = now_ms();
        let mut to_dispose: Vec<(WarmWorkerSlot, u64)> = Vec::new();
        let mut reused: Option<AcquireWorkerResult> = None;

        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());

            // 1. Check for a healthy idle worker with exact matching lease_key.
            let candidate_ids: Vec<String> = st
                .workers
                .values()
                .filter(|e| {
                    e.lease_key == lease_key
                        && e.state == WorkerState::Idle
                        && e.protocol == req.protocol
                })
                .map(|e| e.id.clone())
                .collect();

            for id in candidate_ids {
                let within_limits = st.workers.get(&id).is_some_and(|entry| {
                    !entry.evict_after_turn
                        && entry.turns_served < self.inner.max_turns_per_worker
                        && ((now - entry.created_at).max(0) as u64) < self.inner.max_worker_age_ms
                        && entry.connection.is_reusable()
                        && code_root_path.exists()
                });
                if within_limits {
                    let entry = st.workers.get_mut(&id).unwrap();
                    if let Some(timer) = entry.idle_timer.take() {
                        timer.abort();
                    }
                    entry.state = WorkerState::Leased;
                    entry.last_used_at = now;
                    entry.turns_served += 1;
                    reused = Some(AcquireWorkerResult {
                        worker: LeasedWarmWorker {
                            id: entry.id.clone(),
                            protocol: entry.protocol,
                            pid: entry.pid,
                            worker_identity: entry.worker_identity.clone(),
                            connection: entry.connection.clone(),
                        },
                        worker_mode: RunWorkerMode::WarmReuse,
                    });
                    break;
                } else if let Some(slot) = st.workers.remove(&id) {
                    to_dispose.push((slot, 100));
                }
            }

            // 1b. Explicit one-shot live ACP Auto -> Plan transition.
            if reused.is_none()
                && req.protocol == WarmWorkerProtocol::Acp
                && let Some(ref from_reuse_key) = req.transition_from_reuse_key
            {
                let from_lease_key = compute_worker_lease_key(&WorkerLeaseKeyComponents {
                    harness: req.harness,
                    runtime_identity: Some(&runtime_identity),
                    scope: req.scope,
                    root: Path::new(&base_root),
                    task_id: &req.task_id,
                    code_root: &code_root_path,
                    command: &req.command,
                    args: &req.args,
                    env_signature: &env_signature,
                    mcp_signature: req.mcp_signature.as_deref(),
                    reuse_key: Some(from_reuse_key.as_str()),
                });
                let transition_id = st
                    .workers
                    .values()
                    .find(|entry| {
                        entry.protocol == WarmWorkerProtocol::Acp
                            && entry.lease_key == from_lease_key
                            && entry.state == WorkerState::Idle
                            && !entry.evict_after_turn
                            && entry.turns_served < self.inner.max_turns_per_worker
                            && ((now - entry.created_at).max(0) as u64)
                                < self.inner.max_worker_age_ms
                            && entry.connection.is_reusable()
                            && entry.connection.supports_plan_switch()
                            && code_root_path.exists()
                    })
                    .map(|e| e.id.clone());
                if let Some(id) = transition_id {
                    let entry = st.workers.get_mut(&id).unwrap();
                    if let Some(timer) = entry.idle_timer.take() {
                        timer.abort();
                    }
                    entry.lease_key = lease_key.clone();
                    entry.reuse_key = req.reuse_key.clone();
                    entry.state = WorkerState::Leased;
                    entry.last_used_at = now;
                    entry.turns_served += 1;
                    reused = Some(AcquireWorkerResult {
                        worker: LeasedWarmWorker {
                            id: entry.id.clone(),
                            protocol: entry.protocol,
                            pid: entry.pid,
                            worker_identity: entry.worker_identity.clone(),
                            connection: entry.connection.clone(),
                        },
                        worker_mode: RunWorkerMode::WarmReuse,
                    });
                }
            }

            // 2. Single-slot-per-(task, runtimeIdentity, scope) replacement.
            if reused.is_none() {
                let matching_ids: Vec<(String, WorkerState)> = st
                    .workers
                    .values()
                    .filter(|e| {
                        e.root == base_root
                            && e.task_id == req.task_id
                            && e.runtime_identity == runtime_identity
                            && e.scope == req.scope
                    })
                    .map(|e| (e.id.clone(), e.state))
                    .collect();
                for (id, state) in matching_ids {
                    if state == WorkerState::Idle {
                        if let Some(slot) = st.workers.remove(&id) {
                            to_dispose.push((slot, 100));
                        }
                    } else if state == WorkerState::Leased
                        && let Some(slot) = st.workers.get_mut(&id)
                    {
                        slot.evict_after_turn = true;
                    }
                }
            }
        }

        for (slot, grace_ms) in to_dispose {
            self.finish_dispose_slot(slot, grace_ms);
        }
        if let Some(hit) = reused {
            return Ok(hit);
        }

        // 3. Cold spawn detached child process with stable worker environment (no MANGOSTEEN_RUN_ID).
        let worker_id = format!("wrk-{}", hex::encode(rand::random::<[u8; 6]>()));
        let mut spawn_env = req.env.clone();
        spawn_env.remove("MANGOSTEEN_RUN_ID");
        spawn_env.insert("MANGOSTEEN_WORKER_ID".to_string(), worker_id.clone());

        let resolved_spawn =
            resolve_command_spawn(&req.command, &req.args, &ShellResolveDeps::default())?;
        let mut cmd = TokioCommand::new(&resolved_spawn.command);
        cmd.args(&resolved_spawn.args)
            .current_dir(&code_root_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env_clear()
            .envs(&spawn_env);
        configure_tokio_process_group(&mut cmd);
        hide_tokio_command_window(&mut cmd);

        let child = cmd.spawn().map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("启动热进程失败（{}）：{err}", resolved_spawn.command),
            )
        })?;
        let pid = child.id();
        let worker_identity = pid.and_then(read_process_identity);

        let connection = match req.protocol {
            WarmWorkerProtocol::Codex => {
                WarmWorkerConnectionHandle::Codex(create_codex_client_connection(child))
            }
            WarmWorkerProtocol::Acp => {
                let profile = req.profile.ok_or_else(|| {
                    MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "ACP 热进程池缺少驱动配置",
                    )
                })?;
                WarmWorkerConnectionHandle::Acp(create_acp_client_connection(child, profile))
            }
        };

        let leased = LeasedWarmWorker {
            id: worker_id.clone(),
            protocol: req.protocol,
            pid,
            worker_identity: worker_identity.clone(),
            connection: connection.clone(),
        };
        let slot = WarmWorkerSlot {
            id: worker_id.clone(),
            lease_key,
            reuse_key: req.reuse_key,
            runtime_identity,
            protocol: req.protocol,
            scope: req.scope,
            root: base_root,
            task_id: req.task_id,
            harness: req.harness,
            pid,
            worker_identity,
            connection,
            state: WorkerState::Leased,
            created_at: now,
            last_used_at: now,
            turns_served: 1,
            evict_after_turn: false,
            idle_timer: None,
        };

        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.workers.insert(worker_id, slot);
        }
        self.persist_registry_safe();

        Ok(AcquireWorkerResult {
            worker: leased,
            worker_mode: RunWorkerMode::ColdSpawn,
        })
    }

    pub fn release(&self, worker_id: &str, healthy: bool, _reason: Option<&str>) {
        let now = now_ms();
        let mut to_dispose: Vec<(WarmWorkerSlot, u64)> = Vec::new();
        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(entry) = st.workers.get(worker_id) else {
                return;
            };
            if entry.state == WorkerState::Disposed {
                return;
            }
            let max_idle_for_harness = self.get_max_idle_for_harness(entry.harness);
            let should_dispose = !healthy
                || entry.evict_after_turn
                || !entry.connection.is_reusable()
                || entry.turns_served >= self.inner.max_turns_per_worker
                || (now - entry.created_at).max(0) as u64 >= self.inner.max_worker_age_ms
                || self.inner.max_idle_global == 0
                || max_idle_for_harness == 0;

            if should_dispose {
                if let Some(slot) = st.workers.remove(worker_id) {
                    to_dispose.push((slot, if healthy { 150 } else { 0 }));
                }
            } else {
                let harness = entry.harness;
                let runtime_identity = entry.runtime_identity.clone();
                let entry_mut = st.workers.get_mut(worker_id).unwrap();
                entry_mut.state = WorkerState::Idle;
                entry_mut.last_used_at = now;
                if let Some(old_timer) = entry_mut.idle_timer.take() {
                    old_timer.abort();
                }
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    let pool_clone = self.clone();
                    let wid = worker_id.to_string();
                    let ttl = Duration::from_millis(self.inner.idle_ttl_ms);
                    entry_mut.idle_timer = Some(rt.spawn(async move {
                        tokio::time::sleep(ttl).await;
                        pool_clone.dispose_if_idle(&wid, 150);
                    }));
                }

                // Enforce per-runtime and global idle LRU caps.
                let mut same_runtime_idle: Vec<(String, i64)> = st
                    .workers
                    .values()
                    .filter(|e| {
                        e.state == WorkerState::Idle && e.runtime_identity == runtime_identity
                    })
                    .map(|e| (e.id.clone(), e.last_used_at))
                    .collect();
                same_runtime_idle.sort_by_key(|(_, ts)| *ts);
                let runtime_limit = self.get_max_idle_for_harness(harness);
                while same_runtime_idle.len() > runtime_limit {
                    let (oldest_id, _) = same_runtime_idle.remove(0);
                    if let Some(slot) = st.workers.remove(&oldest_id) {
                        to_dispose.push((slot, 150));
                    }
                }

                let mut all_idle: Vec<(String, i64)> = st
                    .workers
                    .values()
                    .filter(|e| e.state == WorkerState::Idle)
                    .map(|e| (e.id.clone(), e.last_used_at))
                    .collect();
                all_idle.sort_by_key(|(_, ts)| *ts);
                while all_idle.len() > self.inner.max_idle_global {
                    let (oldest_id, _) = all_idle.remove(0);
                    if let Some(slot) = st.workers.remove(&oldest_id) {
                        to_dispose.push((slot, 150));
                    }
                }
            }
        }

        for (slot, grace_ms) in to_dispose {
            self.finish_dispose_slot(slot, grace_ms);
        }
    }

    fn dispose_if_idle(&self, worker_id: &str, grace_ms: u64) {
        let removed = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st
                .workers
                .get(worker_id)
                .is_some_and(|e| e.state == WorkerState::Idle)
            {
                st.workers.remove(worker_id)
            } else {
                None
            }
        };
        if let Some(slot) = removed {
            self.finish_dispose_slot(slot, grace_ms);
        }
    }

    pub fn can_switch_to_plan(&self, reuse_key: &str) -> bool {
        let now = now_ms();
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.workers.values().any(|w| {
            w.protocol == WarmWorkerProtocol::Acp
                && w.state == WorkerState::Idle
                && w.reuse_key.as_deref() == Some(reuse_key)
                && !w.evict_after_turn
                && w.connection.is_reusable()
                && w.connection.supports_plan_switch()
                && w.turns_served < self.inner.max_turns_per_worker
                && (now - w.created_at).max(0) as u64 <= self.inner.max_worker_age_ms
        })
    }

    /// Leases an existing healthy idle lead Codex warm worker for a task so native
    /// `thread/compact/start` can run in-place without cold-spawning a second app-server.
    pub fn lease_idle_codex_worker(
        &self,
        root: &Path,
        task_id: &str,
        reuse_key: &str,
        thread_id: &str,
    ) -> Option<LeasedWarmWorker> {
        let base_root = canonical_or_self_str(root);
        let now = now_ms();
        let mut to_dispose = Vec::new();
        let mut leased = None;

        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let candidates: Vec<String> = st
                .workers
                .values()
                .filter(|e| {
                    e.protocol == WarmWorkerProtocol::Codex
                        && e.scope == WarmWorkerScope::Lead
                        && e.reuse_key.as_deref() == Some(reuse_key)
                        && e.connection.active_codex_thread_id().as_deref() == Some(thread_id)
                        && e.root == base_root
                        && e.task_id == task_id
                        && e.state == WorkerState::Idle
                })
                .map(|e| e.id.clone())
                .collect();

            for id in candidates {
                let stale = st.workers.get(&id).is_some_and(|e| {
                    e.evict_after_turn
                        || e.turns_served >= self.inner.max_turns_per_worker
                        || (now - e.created_at).max(0) as u64 >= self.inner.max_worker_age_ms
                        || !e.connection.is_reusable()
                });
                if stale {
                    if let Some(slot) = st.workers.remove(&id) {
                        to_dispose.push(slot);
                    }
                    continue;
                }
                if let Some(entry) = st.workers.get_mut(&id) {
                    if let Some(timer) = entry.idle_timer.take() {
                        timer.abort();
                    }
                    entry.state = WorkerState::Leased;
                    entry.last_used_at = now;
                    leased = Some(LeasedWarmWorker {
                        id: entry.id.clone(),
                        protocol: entry.protocol,
                        pid: entry.pid,
                        worker_identity: entry.worker_identity.clone(),
                        connection: entry.connection.clone(),
                    });
                    break;
                }
            }
        }

        for slot in to_dispose {
            self.finish_dispose_slot(slot, 100);
        }
        leased
    }

    pub fn evict_runtime(&self, runtime_identity: &str, _reason: Option<&str>) -> usize {
        self.evict_matching(|e| e.runtime_identity == runtime_identity)
    }

    pub fn evict_task(&self, root: &Path, task_id: &str, _reason: Option<&str>) -> usize {
        let base_root = canonical_or_self_str(root);
        self.evict_matching(|e| e.root == base_root && e.task_id == task_id)
    }

    pub fn evict_project(&self, root: &Path, _reason: Option<&str>) -> usize {
        let base_root = canonical_or_self_str(root);
        self.evict_matching(|e| e.root == base_root)
    }

    pub fn evict_all(&self, _reason: Option<&str>) -> usize {
        self.evict_matching(|_| true)
    }

    fn evict_matching<F>(&self, pred: F) -> usize
    where
        F: Fn(&WarmWorkerSlot) -> bool,
    {
        let mut affected = 0usize;
        let mut to_dispose = Vec::new();
        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let ids: Vec<String> = st
                .workers
                .values()
                .filter(|e| pred(e))
                .map(|e| e.id.clone())
                .collect();
            for id in ids {
                affected += 1;
                let state = st.workers.get(&id).map(|e| e.state);
                if state == Some(WorkerState::Idle) {
                    if let Some(slot) = st.workers.remove(&id) {
                        to_dispose.push(slot);
                    }
                } else if state == Some(WorkerState::Leased)
                    && let Some(slot) = st.workers.get_mut(&id)
                {
                    slot.evict_after_turn = true;
                    slot.connection.mark_tainted();
                }
            }
        }
        for slot in to_dispose {
            self.finish_dispose_slot(slot, 100);
        }
        affected
    }

    pub fn shutdown_all(&self) {
        let (slots, disposing_conns): (Vec<WarmWorkerSlot>, Vec<WarmWorkerConnectionHandle>) = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let slots: Vec<WarmWorkerSlot> = st.workers.drain().map(|(_, v)| v).collect();
            let disposing_conns: Vec<WarmWorkerConnectionHandle> = st
                .disposing
                .values()
                .map(|d| d.connection.clone())
                .collect();
            (slots, disposing_conns)
        };
        for slot in slots {
            self.finish_dispose_slot(slot, 0);
        }
        for conn in disposing_conns {
            conn.dispose_async(0, None);
        }
        self.persist_registry_safe();
    }

    pub async fn wait_for_disposed(&self, timeout_ms: u64) {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let notified = self.inner.disposed_notify.notified();
            {
                let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.disposing.is_empty() {
                    return;
                }
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return;
            }
        }
    }

    /// Cleans up warm worker process groups left behind if a previous Hub process died via SIGKILL.
    pub fn recover_orphaned_workers(&self) -> usize {
        let Some(ref path) = self.inner.registry_file_path else {
            return 0;
        };
        if !path.exists() {
            return 0;
        }
        let Ok(registry) = read_json_strict::<PersistedWarmWorkerRegistry>(path, 512 * 1024) else {
            return 0;
        };
        let my_pid = std::process::id();
        let mut surviving = Vec::new();
        let mut recovered = 0usize;

        let (live_ids, disposing_ids): (HashSet<String>, HashSet<String>) = {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            (
                st.workers.keys().cloned().collect(),
                st.disposing.keys().cloned().collect(),
            )
        };

        for rec in registry.entries {
            if rec.hub_pid == my_pid {
                if live_ids.contains(&rec.worker_id) || disposing_ids.contains(&rec.worker_id) {
                    surviving.push(rec);
                }
                continue;
            }
            if is_process_alive(rec.hub_pid) {
                surviving.push(rec);
                continue;
            }
            if is_process_alive(rec.worker_pid) || is_process_group_alive(rec.worker_pid) {
                let expect = OrphanProcessIdentityExpectation {
                    identity: rec.worker_identity.clone(),
                    env_marker: Some(("MANGOSTEEN_WORKER_ID".to_string(), rec.worker_id.clone())),
                };
                if terminate_orphaned_process_group(rec.worker_pid, Some(&expect)) {
                    recovered += 1;
                }
            }
        }

        if surviving.is_empty() {
            let _ = fs::remove_file(path);
        } else {
            let _ = atomic_write_json(
                path,
                &PersistedWarmWorkerRegistry {
                    schema_version: 1,
                    entries: surviving,
                },
                AtomicWriteOptions::default(),
            );
        }
        recovered
    }

    pub fn snapshot_stats(&self) -> WorkerPoolStats {
        let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut leased = 0usize;
        let mut idle = 0usize;
        let mut by_harness: BTreeMap<String, HarnessPoolCounts> = BTreeMap::new();
        for entry in st.workers.values() {
            if entry.state == WorkerState::Disposed {
                continue;
            }
            let bucket = by_harness
                .entry(entry.harness.as_str().to_string())
                .or_default();
            if entry.state == WorkerState::Leased {
                leased += 1;
                bucket.leased += 1;
            } else {
                idle += 1;
                bucket.idle += 1;
            }
        }
        WorkerPoolStats {
            total: leased + idle,
            leased,
            idle,
            by_harness,
        }
    }

    fn get_max_idle_for_harness(&self, harness: HarnessId) -> usize {
        self.inner
            .max_idle_per_harness
            .get(&harness)
            .copied()
            .unwrap_or(2)
    }

    fn finish_dispose_slot(&self, mut slot: WarmWorkerSlot, grace_ms: u64) {
        if slot.state == WorkerState::Disposed {
            return;
        }
        slot.state = WorkerState::Disposed;
        if let Some(timer) = slot.idle_timer.take() {
            timer.abort();
        }
        let wid = slot.id.clone();
        if let Some(pid) = slot.pid.filter(|&p| p > 0) {
            let rec = PersistedWarmWorkerRecord {
                worker_id: wid.clone(),
                worker_pid: pid,
                worker_identity: slot.worker_identity.clone(),
                hub_pid: std::process::id(),
                root: slot.root.clone(),
                task_id: slot.task_id.clone(),
                harness: slot.harness,
                created_at: slot.created_at,
            };
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.disposing.insert(
                wid.clone(),
                DisposingWorkerRecord {
                    record: rec,
                    connection: slot.connection.clone(),
                },
            );
        }
        let pool_cb = self.clone();
        let on_settled: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let removed = {
                let mut st = pool_cb
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let r = st.disposing.remove(&wid).is_some();
                let empty = st.disposing.is_empty();
                (r, empty)
            };
            if removed.0 {
                pool_cb.persist_registry_safe();
                if removed.1 {
                    pool_cb.inner.disposed_notify.notify_waiters();
                }
            }
        });
        slot.connection.dispose_async(grace_ms, Some(on_settled));
        self.persist_registry_safe();
    }

    fn persist_registry_safe(&self) {
        let Some(ref path) = self.inner.registry_file_path else {
            return;
        };
        let my_pid = std::process::id();
        let mut existing_entries = Vec::new();
        if path.exists()
            && let Ok(prev) = read_json_strict::<PersistedWarmWorkerRegistry>(path, 512 * 1024)
        {
            for item in prev.entries {
                if item.hub_pid != my_pid && is_process_alive(item.hub_pid) {
                    existing_entries.push(item);
                }
            }
        }

        let mut seen_ids = HashSet::new();
        {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            for entry in st.workers.values() {
                if entry.state == WorkerState::Disposed {
                    continue;
                }
                let Some(pid) = entry.pid.filter(|&p| p > 0) else {
                    continue;
                };
                seen_ids.insert(entry.id.clone());
                existing_entries.push(PersistedWarmWorkerRecord {
                    worker_id: entry.id.clone(),
                    worker_pid: pid,
                    worker_identity: entry.worker_identity.clone(),
                    hub_pid: my_pid,
                    root: entry.root.clone(),
                    task_id: entry.task_id.clone(),
                    harness: entry.harness,
                    created_at: entry.created_at,
                });
            }
            for disp in st.disposing.values() {
                if seen_ids.insert(disp.record.worker_id.clone()) {
                    existing_entries.push(disp.record.clone());
                }
            }
        }

        if existing_entries.is_empty() {
            let _ = fs::remove_file(path);
        } else {
            let _ = atomic_write_json(
                path,
                &PersistedWarmWorkerRegistry {
                    schema_version: 1,
                    entries: existing_entries,
                },
                AtomicWriteOptions::default(),
            );
        }
    }
}
