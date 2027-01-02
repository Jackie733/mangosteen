//! Shared bootstrap assembly for the core in-process Mangosteen Hub / Node stack.
//!
//! Eliminates duplicated wiring of `HubExecutor`, `RuntimeEventBus`, `ProjectWatchersController`,
//! `PreviewManager`, `TerminalManager`, and `ProjectApiContext` across `mgs-server`,
//! `mgs-client`, `mgs-cli`, and `apps/desktop`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use mgs_core::general_workspace::is_general_workspace_path_in_hub;
use mgs_hub::executor::types::HubPreferences;
use mgs_hub::executor::{HubExecutor, HubExecutorOptions};
use mgs_hub::pr_watcher::OwnedGitHubCommandDeps;
use mgs_hub::preview::{PreviewManager, PreviewManagerOptions};
use mgs_hub::project_watchers::{ProjectWatchersController, create_project_watchers};
use mgs_hub::registry::{find_hub_project_id_by_root_in_hub, read_hub_config_in_hub};
use mgs_hub::terminal::TerminalManager;
use mgs_protocol::now_ms;
use serde_json::{Value, json};

use crate::event_bus::{RuntimeEventBus, RuntimeEventBusOptions, RuntimeEventSource};
use crate::project_api::{ProjectApiContext, ProjectApiDeps};

/// Enriches `elicitation.pending` runtime events with top-level `root` from `item.root`
/// when absent so downstream event filters can route by workspace root.
pub fn enrich_elicitation_root(mut ev: Value) -> Value {
    if ev.get("type").and_then(Value::as_str) == Some("elicitation.pending")
        && ev.get("root").is_none()
        && let Some(root_val) = ev
            .get("item")
            .and_then(Value::as_object)
            .and_then(|o| o.get("root"))
            .cloned()
        && let Some(obj) = ev.as_object_mut()
    {
        obj.insert("root".into(), root_val);
    }
    ev
}

/// Resolves the local machine hostname for Hub/Mobile identity metadata.
pub fn system_hostname() -> String {
    #[cfg(unix)]
    {
        if let Ok(h) = std::fs::read_to_string("/etc/hostname") {
            let trimmed = h.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "mangosteen-host".to_string())
}

/// Configuration for building [`CoreHubComponents`].
pub struct CoreHubComponentsOptions {
    pub hub_dir: PathBuf,
    pub hub_mode: bool,
    pub executor: Option<HubExecutor>,
    /// When true (Hub mode), wires `get_hub_preferences` to read `config.json` from `hub_dir`.
    pub wire_hub_preferences: bool,
    pub preview_excluded_ports: Option<Arc<dyn Fn() -> HashSet<u16> + Send + Sync>>,
    pub github_deps: Option<OwnedGitHubCommandDeps>,
}

/// Shared runtime building blocks assembled identically by standalone Hub, attached Node,
/// `LocalInProcessTransport`, and the embedded Desktop Hub stack.
pub struct CoreHubComponents {
    pub executor: HubExecutor,
    pub event_bus: RuntimeEventBus,
    pub broadcast_ui: Arc<dyn Fn(Value) + Send + Sync>,
    pub watchers: Arc<ProjectWatchersController>,
    pub ensure_watcher_for: Arc<dyn Fn(&Path) + Send + Sync>,
    pub close_watcher_for: Arc<dyn Fn(&Path) + Send + Sync>,
    pub preview_manager: Arc<PreviewManager>,
    pub terminal_manager: Arc<TerminalManager>,
    pub stop_project_previews: Arc<dyn Fn(&Path) + Send + Sync>,
    pub project_api_ctx: ProjectApiContext,
}

impl CoreHubComponents {
    /// Builds the shared core stack with consistent event routing and watcher/preview hooks.
    pub fn build(opts: CoreHubComponentsOptions) -> Self {
        let hub_dir = opts.hub_dir;
        let hub_mode = opts.hub_mode;

        let executor = opts.executor.unwrap_or_else(|| {
            if opts.wire_hub_preferences {
                let hub_dir_prefs = hub_dir.clone();
                HubExecutor::new(HubExecutorOptions {
                    get_hub_preferences: Some(Arc::new(move || {
                        let cfg = read_hub_config_in_hub(&hub_dir_prefs);
                        HubPreferences {
                            output_language: cfg.output_language,
                            model_visibility: cfg.model_visibility,
                            observability: cfg.observability,
                        }
                    })),
                    ..Default::default()
                })
            } else {
                HubExecutor::new(HubExecutorOptions::default())
            }
        });

        let hub_dir_bus_pid = hub_dir.clone();
        let hub_dir_bus_gen = hub_dir.clone();
        let event_bus = RuntimeEventBus::new(RuntimeEventBusOptions {
            resolve_project_id_by_root: Some(Arc::new(move |root| {
                if hub_mode {
                    find_hub_project_id_by_root_in_hub(&hub_dir_bus_pid, root)
                } else {
                    None
                }
            })),
            is_general_workspace_root: Some(Arc::new(move |root| {
                hub_mode && is_general_workspace_path_in_hub(&hub_dir_bus_gen, Path::new(root))
            })),
            ..Default::default()
        });

        let bus_for_broadcast = event_bus.clone();
        let broadcast_ui: Arc<dyn Fn(Value) + Send + Sync> = Arc::new(move |ev| {
            bus_for_broadcast.publish(enrich_elicitation_root(ev), RuntimeEventSource::Local);
        });

        let bus_for_watchers = event_bus.clone();
        let watchers = Arc::new(create_project_watchers(
            Arc::new(move |ev| {
                if let Ok(val) = serde_json::to_value(&ev) {
                    bus_for_watchers.publish(val, RuntimeEventSource::Local);
                }
            }),
            None,
        ));
        let watchers_ensure = Arc::clone(&watchers);
        let ensure_watcher_for: Arc<dyn Fn(&Path) + Send + Sync> = Arc::new(move |root| {
            watchers_ensure.ensure_watcher_for(&root.to_string_lossy());
        });
        let watchers_close = Arc::clone(&watchers);
        let close_watcher_for: Arc<dyn Fn(&Path) + Send + Sync> = Arc::new(move |root| {
            watchers_close.close_watcher_for(&root.to_string_lossy());
        });

        let bus_for_preview = event_bus.clone();
        let preview_manager = Arc::new(PreviewManager::new(PreviewManagerOptions {
            get_excluded_ports: opts.preview_excluded_ports,
            on_change: Some(Arc::new(move |info| {
                bus_for_preview.publish(
                    json!({
                        "type": "task.updated",
                        "reason": "preview.updated",
                        "root": info.project_root,
                        "taskId": info.task_id,
                        "previewState": info.state,
                        "previewPort": info.port,
                        "at": now_ms(),
                    }),
                    RuntimeEventSource::Local,
                );
            })),
            ..Default::default()
        }));
        let terminal_manager = Arc::new(TerminalManager::new());

        let pm_stop = Arc::clone(&preview_manager);
        let tm_stop = Arc::clone(&terminal_manager);
        let stop_project_previews: Arc<dyn Fn(&Path) + Send + Sync> = Arc::new(move |root| {
            pm_stop.stop_project_previews(root);
            let _ = tm_stop.close_by_project(root);
        });

        let project_api_ctx = ProjectApiContext::new(ProjectApiDeps {
            hub_dir,
            executor: executor.clone(),
            preview_manager: Arc::clone(&preview_manager),
            terminal_manager: Some(Arc::clone(&terminal_manager)),
            broadcast_ui: Arc::clone(&broadcast_ui),
            ensure_watcher_for: Some(Arc::clone(&ensure_watcher_for)),
            github_deps: opts.github_deps,
        });

        Self {
            executor,
            event_bus,
            broadcast_ui,
            watchers,
            ensure_watcher_for,
            close_watcher_for,
            preview_manager,
            terminal_manager,
            stop_project_previews,
            project_api_ctx,
        }
    }

    /// Subscribes `executor` events directly onto `event_bus` (with elicitation root enrichment).
    pub fn subscribe_executor_to_bus(&self) -> Box<dyn FnOnce() + Send> {
        let bus = self.event_bus.clone();
        self.executor.subscribe(Arc::new(move |ev| {
            bus.publish(enrich_elicitation_root(ev), RuntimeEventSource::Local);
        }))
    }
}
