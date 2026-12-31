//! Live harness catalog manager with background refresh, in-flight probe coalescing,
//! runtime slash-command isolation, and dynamic Custom ACP model merging.
//!
//! Mirrors `src/hub/harness_catalog.ts`.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::acp_config::{
    AcpConfigStatus, CustomAcpAgentConfig, format_custom_acp_model_id, try_read_acp_config_status,
};
use crate::discovery::capabilities::{
    CustomAcpAgentEffortDefaults, CustomAcpEffortOverride, ResolveCustomAcpModelEffortInput,
    classify_tier, resolve_custom_acp_model_effort,
};
use crate::discovery::{HarnessDiscovery, HarnessProbe, ProbeDependencies};
use crate::harness_slash_commands::{
    RawHarnessSlashCommand, are_harness_slash_commands_equal, builtin_slash_commands_for_harness,
    filter_harness_slash_commands, normalize_slash_command_name,
};
use crate::types::{
    DiscoveredModel, DiscoveredModelSource, HarnessId, HarnessInfo, HarnessSlashCommand,
    HarnessSlashCommandSource,
};

const CHECK_INTERVAL_MS: u64 = 15_000;
const REMOTE_CATALOG_TTL_MS: i64 = 30 * 60_000;

pub type HarnessProbeFuture = Pin<Box<dyn Future<Output = Vec<HarnessInfo>> + Send>>;
pub type HarnessProbeFn = Arc<dyn Fn() -> HarnessProbeFuture + Send + Sync>;
pub type IsHarnessDisabledFn = Arc<dyn Fn(HarnessId) -> bool + Send + Sync>;
pub type OnCatalogChangeFn = Arc<dyn Fn() + Send + Sync>;

pub struct HarnessCatalogOptions {
    pub initial_harnesses: Option<Vec<HarnessInfo>>,
    pub harness_probe: Option<HarnessProbeFn>,
    pub discovery_deps: Option<ProbeDependencies>,
    pub is_harness_disabled: Option<IsHarnessDisabledFn>,
    pub on_change: OnCatalogChangeFn,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredCustomAcpModel {
    pub id: String,
    pub label: Option<String>,
}

struct ProbeFlight {
    identity: String,
    done: Arc<Notify>,
}

struct CatalogState {
    items: Vec<HarnessInfo>,
    runtime_slash_commands: HashMap<String, Vec<HarnessSlashCommand>>,
    discovered_custom_acp_models: HashMap<String, Vec<DiscoveredCustomAcpModel>>,
    native_compact_support: HashMap<String, bool>,
    cancel: CancellationToken,
    pending: HashMap<HarnessId, Arc<ProbeFlight>>,
    manual_refresh_waiters: Option<Arc<Notify>>,
    timer_handle: Option<JoinHandle<()>>,
    started: bool,
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn needs_refresh(probe: &HarnessProbe, now: i64) -> bool {
    let Some(cached) = &probe.cached else {
        return true;
    };
    if let Some(retry_at) = cached.retry_at {
        return retry_at <= now;
    }
    probe.id != HarnessId::Agy && cached.harness.detected_at + REMOTE_CATALOG_TTL_MS <= now
}

struct HarnessCatalogInner {
    discovery: Option<HarnessDiscovery>,
    harness_probe: Option<HarnessProbeFn>,
    is_harness_disabled: Option<IsHarnessDisabledFn>,
    on_change: OnCatalogChangeFn,
    state: Mutex<CatalogState>,
}

#[derive(Clone)]
pub struct HarnessCatalog {
    inner: Arc<HarnessCatalogInner>,
}

impl HarnessCatalog {
    pub fn new(options: HarnessCatalogOptions) -> Self {
        let (discovery, initial_raw) =
            if options.initial_harnesses.is_some() || options.harness_probe.is_some() {
                (None, options.initial_harnesses.unwrap_or_default())
            } else {
                let disc = HarnessDiscovery::new(options.discovery_deps.unwrap_or_default());
                let raw = disc.observe().harnesses;
                (Some(disc), raw)
            };

        let inner = Arc::new(HarnessCatalogInner {
            discovery,
            harness_probe: options.harness_probe,
            is_harness_disabled: options.is_harness_disabled,
            on_change: options.on_change,
            state: Mutex::new(CatalogState {
                items: Vec::new(),
                runtime_slash_commands: HashMap::new(),
                discovered_custom_acp_models: HashMap::new(),
                native_compact_support: HashMap::new(),
                cancel: CancellationToken::new(),
                pending: HashMap::new(),
                manual_refresh_waiters: None,
                timer_handle: None,
                started: false,
            }),
        });

        let catalog = Self { inner };
        {
            let mut guard = catalog
                .inner
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let attached = catalog.attach_slash_commands_locked(&guard, initial_raw);
            guard.items = attached;
        }
        catalog
    }

    pub fn snapshot(&self) -> Vec<HarnessInfo> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .items
            .clone()
    }

    pub async fn installed_ids(&self) -> HashSet<HarnessId> {
        if let Some(ref disc) = self.inner.discovery {
            return disc.installed_ids();
        }
        let items = if self.inner.harness_probe.is_some() {
            self.refresh().await
        } else {
            self.snapshot()
        };
        items
            .into_iter()
            .filter(|h| h.installed)
            .map(|h| h.id)
            .collect()
    }

    pub fn start(&self) {
        let token = {
            let mut guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if guard.started {
                return;
            }
            guard.started = true;
            if guard.cancel.is_cancelled() {
                guard.cancel = CancellationToken::new();
            }
            guard.cancel.clone()
        };

        if self.inner.discovery.is_some() {
            let catalog_bg = self.clone();
            let token_bg = token.clone();
            let handle = tokio::spawn(async move {
                let mut interval = tokio::time::interval(Duration::from_millis(CHECK_INTERVAL_MS));
                // First tick fires immediately (matches `void this.update(false, ...)`).
                loop {
                    tokio::select! {
                        _ = token_bg.cancelled() => break,
                        _ = interval.tick() => {
                            catalog_bg.update(false, token_bg.clone()).await;
                        }
                    }
                }
            });
            self.inner
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .timer_handle = Some(handle);
        } else if self.inner.harness_probe.is_some() {
            let catalog_bg = self.clone();
            tokio::spawn(async move {
                let _ = catalog_bg.refresh().await;
            });
        }
    }

    pub async fn refresh(&self) -> Vec<HarnessInfo> {
        let (token, existing_waiter) = {
            let mut guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if guard.cancel.is_cancelled() {
                return guard.items.clone();
            }
            if let Some(waiter) = guard.manual_refresh_waiters.clone() {
                (guard.cancel.clone(), Some(waiter))
            } else {
                let notify = Arc::new(Notify::new());
                guard.manual_refresh_waiters = Some(notify);
                (guard.cancel.clone(), None)
            }
        };

        if let Some(waiter) = existing_waiter {
            waiter.notified().await;
            return self.snapshot();
        }

        if !token.is_cancelled() {
            if self.inner.discovery.is_some() {
                self.update(true, token.clone()).await;
            } else if let Some(ref probe_fn) = self.inner.harness_probe {
                let items = probe_fn().await;
                if !token.is_cancelled() {
                    self.publish(items);
                }
            }
        }

        let waiter = {
            let mut guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.manual_refresh_waiters.take()
        };
        if let Some(notify) = waiter {
            notify.notify_waiters();
        }

        self.snapshot()
    }

    /// Trigger a non-forced refresh (e.g. after re-enabling a previously disabled CLI).
    pub fn check_now(&self) {
        let token = {
            let guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if !guard.started || self.inner.discovery.is_none() || guard.cancel.is_cancelled() {
                return;
            }
            guard.cancel.clone()
        };
        let catalog = self.clone();
        tokio::spawn(async move {
            catalog.update(false, token).await;
        });
    }

    pub fn stop(&self) {
        let (handle, pending_notifies, refresh_notify) = {
            let mut guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.started = false;
            guard.cancel.cancel();
            let handle = guard.timer_handle.take();
            let pending: Vec<Arc<Notify>> =
                guard.pending.drain().map(|(_, f)| f.done.clone()).collect();
            let refresh = guard.manual_refresh_waiters.take();
            (handle, pending, refresh)
        };
        if let Some(h) = handle {
            h.abort();
        }
        for n in pending_notifies {
            n.notify_waiters();
        }
        if let Some(n) = refresh_notify {
            n.notify_waiters();
        }
    }

    async fn update(&self, force: bool, token: CancellationToken) {
        let Some(ref discovery) = self.inner.discovery else {
            return;
        };
        if token.is_cancelled() {
            return;
        }
        let observed = discovery.observe();
        self.publish(observed.harnesses);
        let now = now_millis();
        let mut futs = Vec::new();
        for probe in observed.probes {
            if !force
                && self
                    .inner
                    .is_harness_disabled
                    .as_ref()
                    .is_some_and(|f| f(probe.id))
            {
                continue;
            }
            if force || needs_refresh(&probe, now) {
                let catalog = self.clone();
                let tok = token.clone();
                futs.push(async move {
                    catalog.run_probe(probe, tok).await;
                });
            }
        }
        futures_util::future::join_all(futs).await;
    }

    async fn run_probe(&self, probe: HarnessProbe, token: CancellationToken) {
        loop {
            if token.is_cancelled() {
                return;
            }
            let existing = {
                let mut guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(flight) = guard.pending.get(&probe.id).cloned() {
                    Some((flight.identity == probe.identity, flight.done.clone()))
                } else {
                    let flight = Arc::new(ProbeFlight {
                        identity: probe.identity.clone(),
                        done: Arc::new(Notify::new()),
                    });
                    guard.pending.insert(probe.id, flight);
                    None
                }
            };

            if let Some((same_identity, done)) = existing {
                done.notified().await;
                if same_identity {
                    return;
                }
                // Identity changed while waiting; re-run probe with the new identity.
                continue;
            }

            let probe_id = probe.id;
            let result = probe.run(Some(token.clone())).await;
            if let Some(updated) = result
                && !token.is_cancelled()
            {
                let current_items = self.snapshot();
                let replaced: Vec<HarnessInfo> = current_items
                    .into_iter()
                    .map(|h| {
                        if h.id == updated.id {
                            updated.clone()
                        } else {
                            h
                        }
                    })
                    .collect();
                self.publish(replaced);
            }

            let removed = {
                let mut guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                guard.pending.remove(&probe_id)
            };
            if let Some(flight) = removed {
                flight.done.notify_waiters();
            }
            return;
        }
    }

    /// Updates live protocol-reported slash commands in memory and broadcasts on change.
    pub fn update_slash_commands(
        &self,
        harness_id: HarnessId,
        raw_commands: &[RawHarnessSlashCommand],
        runtime_identity: Option<&str>,
    ) {
        let runtime_key = runtime_identity
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| harness_id.as_str())
            .to_string();
        let advertises_compact = raw_commands.iter().any(|cmd| {
            cmd.name
                .as_deref()
                .and_then(normalize_slash_command_name)
                .is_some_and(|n| n.eq_ignore_ascii_case("compact"))
        });

        let changed = {
            let mut guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .native_compact_support
                .insert(runtime_key.clone(), advertises_compact);
            let filtered = filter_harness_slash_commands(
                harness_id,
                raw_commands,
                HarnessSlashCommandSource::Runtime,
            );
            if let Some(prev) = guard.runtime_slash_commands.get(&runtime_key)
                && are_harness_slash_commands_equal(Some(prev), Some(&filtered))
            {
                return;
            }
            guard
                .runtime_slash_commands
                .insert(runtime_key, filtered.clone());

            let harness_view = if harness_id == HarnessId::Acp {
                let all_raw: Vec<RawHarnessSlashCommand> = guard
                    .runtime_slash_commands
                    .iter()
                    .filter(|(k, _)| k.as_str() == "acp" || k.starts_with("acp::"))
                    .flat_map(|(_, cmds)| cmds.iter().map(RawHarnessSlashCommand::from))
                    .collect();
                filter_harness_slash_commands(
                    HarnessId::Acp,
                    &all_raw,
                    HarnessSlashCommandSource::Runtime,
                )
            } else {
                filtered
            };

            let mut any_changed = false;
            for item in &mut guard.items {
                if item.id != harness_id {
                    continue;
                }
                if are_harness_slash_commands_equal(
                    item.slash_commands.as_deref(),
                    Some(&harness_view),
                ) {
                    continue;
                }
                any_changed = true;
                item.slash_commands = Some(harness_view.clone());
            }
            any_changed
        };

        if changed {
            (self.inner.on_change)();
        }
    }

    /// Merges live models reported by a Custom ACP agent during `session/new` into `"acp"`.
    pub fn update_discovered_custom_acp_models(
        &self,
        agent_id: &str,
        discovered: &[DiscoveredCustomAcpModel],
    ) {
        let clean_agent_id = agent_id.trim();
        if clean_agent_id.is_empty() || discovered.is_empty() {
            return;
        }
        let changed = {
            let mut guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut by_id: HashMap<String, DiscoveredCustomAcpModel> = guard
                .discovered_custom_acp_models
                .get(clean_agent_id)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|m| (m.id.clone(), m))
                .collect();
            let mut order: Vec<String> = guard
                .discovered_custom_acp_models
                .get(clean_agent_id)
                .map(|list| list.iter().map(|m| m.id.clone()).collect())
                .unwrap_or_default();

            let mut map_changed = false;
            for m in discovered {
                let bare = m.id.trim();
                if bare.is_empty() || bare.eq_ignore_ascii_case("default") {
                    continue;
                }
                let label = m
                    .label
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                match by_id.get(bare) {
                    None => {
                        order.push(bare.to_string());
                        by_id.insert(
                            bare.to_string(),
                            DiscoveredCustomAcpModel {
                                id: bare.to_string(),
                                label,
                            },
                        );
                        map_changed = true;
                    }
                    Some(prev) if label.is_some() && prev.label != label => {
                        by_id.insert(
                            bare.to_string(),
                            DiscoveredCustomAcpModel {
                                id: bare.to_string(),
                                label,
                            },
                        );
                        map_changed = true;
                    }
                    _ => {}
                }
            }
            if !map_changed {
                return;
            }
            let merged_list: Vec<DiscoveredCustomAcpModel> = order
                .into_iter()
                .filter_map(|id| by_id.remove(&id))
                .collect();
            guard
                .discovered_custom_acp_models
                .insert(clean_agent_id.to_string(), merged_list);

            let current_items = guard.items.clone();
            let next = self.attach_discovered_custom_acp_models_locked(&guard, current_items);
            if next == guard.items {
                false
            } else {
                guard.items = next;
                true
            }
        };

        if changed {
            (self.inner.on_change)();
        }
    }

    pub fn get_slash_commands_for_runtime(
        &self,
        runtime_identity: &str,
        harness_id: HarnessId,
    ) -> Option<Vec<HarnessSlashCommand>> {
        let guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(exact) = guard.runtime_slash_commands.get(runtime_identity) {
            return Some(exact.clone());
        }
        if runtime_identity != harness_id.as_str()
            && let Some(fallback) = guard.runtime_slash_commands.get(harness_id.as_str())
        {
            return Some(fallback.clone());
        }
        guard
            .items
            .iter()
            .find(|h| h.id == harness_id)
            .and_then(|h| h.slash_commands.clone())
    }

    pub fn supports_native_compact(&self, runtime_identity: &str, harness_id: HarnessId) -> bool {
        let guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(&v) = guard.native_compact_support.get(runtime_identity) {
            return v;
        }
        if runtime_identity != harness_id.as_str()
            && let Some(&v) = guard.native_compact_support.get(harness_id.as_str())
        {
            return v;
        }
        harness_id == HarnessId::Agy
    }

    fn attach_slash_commands_locked(
        &self,
        guard: &CatalogState,
        items: Vec<HarnessInfo>,
    ) -> Vec<HarnessInfo> {
        items
            .into_iter()
            .map(|mut item| {
                let runtime = if item.id == HarnessId::Acp {
                    let all_acp: Vec<RawHarnessSlashCommand> = guard
                        .runtime_slash_commands
                        .iter()
                        .filter(|(k, _)| k.as_str() == "acp" || k.starts_with("acp::"))
                        .flat_map(|(_, cmds)| cmds.iter().map(RawHarnessSlashCommand::from))
                        .collect();
                    if all_acp.is_empty() {
                        None
                    } else {
                        Some(filter_harness_slash_commands(
                            HarnessId::Acp,
                            &all_acp,
                            HarnessSlashCommandSource::Runtime,
                        ))
                    }
                } else {
                    guard.runtime_slash_commands.get(item.id.as_str()).cloned()
                };

                if let Some(rt) = runtime {
                    if !are_harness_slash_commands_equal(item.slash_commands.as_deref(), Some(&rt))
                    {
                        item.slash_commands = Some(rt);
                    }
                    return item;
                }
                if item.slash_commands.is_none() {
                    item.slash_commands = builtin_slash_commands_for_harness(item.id);
                }
                item
            })
            .collect()
    }

    fn attach_discovered_custom_acp_models_locked(
        &self,
        guard: &CatalogState,
        items: Vec<HarnessInfo>,
    ) -> Vec<HarnessInfo> {
        if guard.discovered_custom_acp_models.is_empty() {
            return items;
        }
        let ctx = self
            .inner
            .discovery
            .as_ref()
            .map(|d| d.get_acp_enrichment_context());
        let acp_status =
            try_read_acp_config_status(ctx.as_ref().and_then(|c| c.hub_dir.as_deref()));
        let mut configured_by_id: HashMap<String, CustomAcpAgentConfig> = HashMap::new();
        if let AcpConfigStatus::Ok { config, .. } = acp_status {
            for agent in config.agents {
                if agent.enabled {
                    configured_by_id.insert(agent.id.clone(), agent);
                }
            }
        }

        items
            .into_iter()
            .map(|mut item| {
                if item.id != HarnessId::Acp {
                    return item;
                }
                let mut existing_ids: HashSet<String> =
                    item.models.iter().map(|m| m.id.clone()).collect();
                let mut added: Vec<DiscoveredModel> = Vec::new();
                for (agent_id, discovered) in &guard.discovered_custom_acp_models {
                    let agent = configured_by_id.get(agent_id);
                    let agent_sample = item
                        .models
                        .iter()
                        .find(|m| m.provider.as_deref() == Some(agent_id.as_str()));
                    let agent_label_prefix = agent
                        .map(|a| a.name.clone())
                        .or_else(|| {
                            agent_sample
                                .and_then(|s| s.label.as_deref())
                                .and_then(|l| l.split(" · ").next())
                                .map(ToString::to_string)
                        })
                        .unwrap_or_else(|| agent_id.clone());

                    for m in discovered {
                        let bare = m.id.trim();
                        if bare.is_empty() || bare.eq_ignore_ascii_case("default") {
                            continue;
                        }
                        let full_id = format_custom_acp_model_id(agent_id, Some(bare));
                        if !existing_ids.insert(full_id.clone()) {
                            continue;
                        }
                        let model_override = agent
                            .and_then(|a| a.model_efforts.as_ref())
                            .and_then(|me| me.get(bare))
                            .map(|ov| CustomAcpEffortOverride {
                                supported_efforts: ov.supported_efforts.as_deref(),
                                default_effort: ov.default_effort,
                                effort_locked: ov.effort_locked,
                            });
                        let agent_defaults = agent.map(|a| CustomAcpAgentEffortDefaults {
                            supported_efforts: a.supported_efforts.as_deref(),
                            default_effort: a.default_effort,
                        });
                        let effort_spec =
                            resolve_custom_acp_model_effort(&ResolveCustomAcpModelEffortInput {
                                bare_model: bare,
                                agent_id,
                                model_override,
                                agent_defaults,
                                cap_index: ctx.as_ref().and_then(|c| c.cap_index.as_ref()),
                            });
                        let label_tail = m
                            .label
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(bare);
                        added.push(DiscoveredModel {
                            id: full_id,
                            label: Some(format!("{agent_label_prefix} · {label_tail}")),
                            provider: Some(agent_id.clone()),
                            tier: classify_tier(bare),
                            source: DiscoveredModelSource::Detected,
                            supported_efforts: Some(effort_spec.supported_efforts),
                            default_effort: effort_spec.default_effort,
                            intelligence: None,
                            cost: None,
                            context_window: None,
                            is_free: None,
                            is_legacy: None,
                            priority: None,
                            effort_locked: effort_spec.effort_locked,
                            effort_variants: None,
                        });
                    }
                }
                if !added.is_empty() {
                    item.models.extend(added);
                }
                item
            })
            .collect()
    }

    fn publish(&self, items: Vec<HarnessInfo>) {
        let changed = {
            let mut guard = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let with_slash = self.attach_slash_commands_locked(&guard, items);
            let enriched = self.attach_discovered_custom_acp_models_locked(&guard, with_slash);
            if enriched == guard.items {
                false
            } else {
                guard.items = enriched;
                true
            }
        };
        if changed {
            (self.inner.on_change)();
        }
    }
}
