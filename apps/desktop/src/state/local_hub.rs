//! Zero-hop in-process local Hub stack (`mgs-hub` + `mgs-core` + `mgs-server` wrapped in
//! `mgs_client::transport::LocalInProcessTransport`).
//!
//! Eliminates the legacy Bun seed binary and loopback `bridge.rs` completely for the local machine
//! while providing native in-process `FeishuChannelManager`, `AutomationService`,
//! `PreviewManager`, `TerminalManager`, and `ProjectWatchersController`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_client::transport::{LocalInProcessTransport, TransportError, TransportResult};
use mgs_core::fs::canonical_root;
use mgs_core::general_workspace::{
    ensure_general_workspace_initialized_sync_in_hub, is_general_workspace_path_in_hub,
};
use mgs_core::node_export::read_node_export_config;
use mgs_core::runtime_lease::{
    RuntimeCapabilitiesOptions, build_runtime_capabilities, ensure_runtime_id,
    read_runtime_lock_record,
};
use mgs_hub::automations::ask::{LocalProjectResolver, query_automation_task};
use mgs_hub::automations::gitee::{ReqwestGiteeClient, query_gitee};
use mgs_hub::automations::service::{
    AutomationQueryFn, AutomationQueryResult, AutomationService, AutomationUpdateFn,
};
use mgs_hub::automations::types::AutomationAction;
use mgs_hub::channels::{
    ChannelWorkspace, FeishuChannelManager, FeishuChannelManagerOptions, FeishuManagerChannelDeps,
    ProjectsResolver,
};
use mgs_hub::executor::types::HubPreferences;
use mgs_hub::executor::{HubExecutor, HubExecutorOptions};
use mgs_hub::nodes::{LOCAL_NODE_ID, NodeExportStatus};
use mgs_hub::pr_watcher::{PrWatcher, PrWatcherOptions};
use mgs_hub::preview::{PreviewManager, PreviewManagerOptions};
use mgs_hub::project_watchers::{ProjectWatchersController, create_project_watchers};
use mgs_hub::registry::{
    RegisterHubProjectOptions, find_hub_project_id_by_root_in_hub,
    is_auto_registrable_project_root, read_hub_config_in_hub, register_hub_project_in_hub,
    resolve_hub_dir,
};
use mgs_hub::terminal::TerminalManager;
use mgs_protocol::{GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME};
use mgs_server::event_bus::{RuntimeEventBus, RuntimeEventBusOptions, RuntimeEventSource};
use mgs_server::feishu_channel::{
    FeishuManagerServiceAdapter, HubChannelWorkspaceBackend, HubChannelWorkspaceBackendDeps,
};
use mgs_server::hub_api::{FeishuChannelService, HubApiDeps, HubApiHandler, RuntimeRole};
use mgs_server::mobile::{MobileSubsystem, MobileSubsystemDeps};
use mgs_server::project_api::{ProjectApiContext, ProjectApiDeps};
use serde_json::{Value, json};
use uuid::Uuid;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Configuration for booting the embedded zero-hop local Hub stack.
#[derive(Clone)]
pub struct LocalHubOptions {
    pub default_root: PathBuf,
    pub hub_dir: Option<PathBuf>,
    pub runtime_id: Option<String>,
    pub executor: Option<HubExecutor>,
    pub start_automations: bool,
}

impl LocalHubOptions {
    pub fn new(default_root: impl Into<PathBuf>) -> Self {
        Self {
            default_root: default_root.into(),
            hub_dir: None,
            runtime_id: None,
            executor: None,
            start_automations: true,
        }
    }
}

struct DesktopLocalProjectResolver {
    hub_dir: PathBuf,
}

impl LocalProjectResolver for DesktopLocalProjectResolver {
    fn resolve_local_project_root(&self, project_id: &str) -> Option<PathBuf> {
        let cfg = read_hub_config_in_hub(&self.hub_dir);
        cfg.projects
            .into_iter()
            .find(|p| p.id == project_id)
            .map(|p| PathBuf::from(p.root))
    }
}

struct LocalHubInner {
    hub_dir: PathBuf,
    transport: LocalInProcessTransport,
    feishu: FeishuChannelManager,
    automations: AutomationService,
    pr_watcher: Option<PrWatcher>,
    preview_manager: Arc<PreviewManager>,
    terminal_manager: Arc<TerminalManager>,
    watchers: Arc<ProjectWatchersController>,
    unsub_executor: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    hub_rt: Mutex<Option<tokio::runtime::Runtime>>,
    stopped: AtomicBool,
}

impl Drop for LocalHubInner {
    fn drop(&mut self) {
        self.shutdown_sync();
        if let Some(rt) = self.hub_rt.lock().unwrap_or_else(|e| e.into_inner()).take() {
            rt.shutdown_background();
        }
    }
}

impl LocalHubInner {
    fn shutdown_sync(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(unsub) = self
            .unsub_executor
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            unsub();
        }
        self.feishu.stop();
        self.automations.stop();
        if let Some(pr) = &self.pr_watcher {
            pr.stop();
        }
        self.preview_manager.stop_all();
        self.terminal_manager.close_all();
        self.watchers.close_all();
        self.transport.shutdown();
    }
}

/// Self-contained in-process local Hub stack owned by [`super::DesktopAppController`].
#[derive(Clone)]
pub struct LocalHubStack {
    inner: Arc<LocalHubInner>,
}

impl LocalHubStack {
    /// Boots the complete local Mangosteen Hub stack in-process with zero network sockets.
    pub fn boot(options: LocalHubOptions) -> TransportResult<Self> {
        let default_root = canonical_root(&options.default_root)
            .map_err(|e| TransportError::Internal(format!("解析本机默认根目录失败: {e}")))?;
        let hub_dir = options.hub_dir.unwrap_or_else(resolve_hub_dir);
        let runtime_id = match options.runtime_id {
            Some(id) => id,
            None => ensure_runtime_id(Some(&hub_dir))
                .map_err(|e| TransportError::Internal(format!("初始化 runtimeId 失败: {e}")))?,
        };
        let instance_nonce = read_runtime_lock_record(Some(&hub_dir))
            .ok()
            .flatten()
            .map(|r| r.instance_nonce)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let capabilities = build_runtime_capabilities(Some(&RuntimeCapabilitiesOptions {
            scope_local: true,
            attached_runtime: Some(true),
            automations: true,
        }));

        let hub_dir_prefs = hub_dir.clone();
        let executor = options.executor.unwrap_or_else(|| {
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
        });

        if is_auto_registrable_project_root(&default_root).unwrap_or(false) {
            let _ = register_hub_project_in_hub(
                &hub_dir,
                &default_root,
                RegisterHubProjectOptions {
                    name: None,
                    activate: Some(true),
                },
            );
        }
        let general_root = ensure_general_workspace_initialized_sync_in_hub(&hub_dir)
            .map(|gw| gw.root)
            .unwrap_or_else(|_| hub_dir.join("general-workspace"));

        let hub_dir_bus_pid = hub_dir.clone();
        let hub_dir_bus_gen = hub_dir.clone();
        let event_bus = RuntimeEventBus::new(RuntimeEventBusOptions {
            resolve_project_id_by_root: Some(Arc::new(move |root| {
                find_hub_project_id_by_root_in_hub(&hub_dir_bus_pid, root)
            })),
            is_general_workspace_root: Some(Arc::new(move |root| {
                is_general_workspace_path_in_hub(&hub_dir_bus_gen, Path::new(root))
            })),
            ..Default::default()
        });

        let bus_for_broadcast = event_bus.clone();
        let broadcast_ui: Arc<dyn Fn(Value) + Send + Sync> = Arc::new(move |ev| {
            bus_for_broadcast.publish(ev, RuntimeEventSource::Local);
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

        // Native in-process FeishuChannelManager (replaces legacy external Feishu daemon).
        let hub_dir_proj = hub_dir.clone();
        let resolve_projects: ProjectsResolver = Arc::new(move || {
            read_hub_config_in_hub(&hub_dir_proj)
                .projects
                .into_iter()
                .filter(|p| Path::new(&p.root).is_dir())
                .map(|p| ChannelWorkspace {
                    id: p.id,
                    name: p.name,
                    root: p.root,
                    node_id: Some(LOCAL_NODE_ID.to_string()),
                    node_name: None,
                    online: Some(true),
                    is_general: None,
                })
                .collect()
        });
        let feishu_backend = Arc::new(HubChannelWorkspaceBackend::new(
            HubChannelWorkspaceBackendDeps {
                hub_dir: hub_dir.clone(),
                executor: executor.clone(),
                node_tunnel: None,
                preview_manager: Arc::clone(&preview_manager),
                terminal_manager: Arc::clone(&terminal_manager),
                event_bus: event_bus.clone(),
                ensure_watcher_for: Arc::clone(&ensure_watcher_for),
                broadcast_ui: Arc::clone(&broadcast_ui),
                resolve_projects: Arc::clone(&resolve_projects),
                github_deps: None,
            },
        ));
        let exec_harnesses = executor.clone();
        let watcher_feishu = Arc::clone(&ensure_watcher_for);
        let broadcast_feishu_task = Arc::clone(&broadcast_ui);
        let broadcast_feishu_status = Arc::clone(&broadcast_ui);
        let feishu = FeishuChannelManager::new(FeishuChannelManagerOptions {
            channel: FeishuManagerChannelDeps {
                general: ChannelWorkspace {
                    id: GENERAL_WORKSPACE_ID.to_string(),
                    name: GENERAL_WORKSPACE_NAME.to_string(),
                    root: general_root.to_string_lossy().to_string(),
                    node_id: Some(LOCAL_NODE_ID.to_string()),
                    node_name: None,
                    online: Some(true),
                    is_general: Some(true),
                },
                projects: resolve_projects,
                backend: feishu_backend,
                list_models: None,
                harnesses_snapshot: Some(Arc::new(move || exec_harnesses.get_harnesses_snapshot())),
                progress_throttle_ms: None,
                on_task_updated: Arc::new(move |ev| {
                    watcher_feishu(Path::new(&ev.root));
                    broadcast_feishu_task(json!({
                        "type": "task.updated",
                        "root": ev.root,
                        "taskId": ev.id,
                    }));
                    if ev.project_updated {
                        broadcast_feishu_task(json!({
                            "type": "project.updated",
                            "root": ev.root,
                        }));
                    }
                }),
            },
            on_status_change: Arc::new(move || {
                broadcast_feishu_status(json!({
                    "type": "channel.updated",
                    "channel": "feishu",
                    "at": now_ms(),
                }));
            }),
            hub_dir: Some(hub_dir.clone()),
            start_channel: None,
            store: None,
            read_env: None,
        });
        let feishu_service: Arc<dyn FeishuChannelService> =
            Arc::new(FeishuManagerServiceAdapter::new(feishu.clone()));

        // Native in-process AutomationService.
        let exec_auto = executor.clone();
        let resolver = Arc::new(DesktopLocalProjectResolver {
            hub_dir: hub_dir.clone(),
        });
        let gitee_client = Arc::new(ReqwestGiteeClient::new());
        let query_fn: AutomationQueryFn = Arc::new(move |input, previous, now, cancel| {
            let exec = exec_auto.clone();
            let res = Arc::clone(&resolver);
            let gc = Arc::clone(&gitee_client);
            Box::pin(async move {
                match input.action {
                    AutomationAction::Ask { .. } => {
                        let report =
                            query_automation_task(&exec, res.as_ref(), &input.action, cancel)
                                .await?;
                        Ok(AutomationQueryResult {
                            report,
                            snapshot: None,
                            notify: true,
                        })
                    }
                    AutomationAction::Digest { .. } | AutomationAction::Changes { .. } => {
                        let rt = tokio::runtime::Handle::current();
                        let action = input.action;
                        let token = input.token.unwrap_or_default();
                        let out = tokio::task::spawn_blocking(move || {
                            rt.block_on(query_gitee(
                                &action,
                                &token,
                                previous.as_ref(),
                                now,
                                cancel,
                                gc.as_ref(),
                            ))
                        })
                        .await
                        .map_err(|e| {
                            mgs_protocol::MangosteenError::new(
                                mgs_protocol::MangosteenErrorCode::ExecutionFailed,
                                format!("自动化查询任务异常: {e}"),
                            )
                        })??;
                        Ok(AutomationQueryResult {
                            report: out.report,
                            snapshot: Some(out.snapshot),
                            notify: out.notify,
                        })
                    }
                }
            })
        });
        let broadcast_auto = Arc::clone(&broadcast_ui);
        let on_auto_update: AutomationUpdateFn = Arc::new(move |ev| {
            broadcast_auto(json!({
                "type": "automation.updated",
                "attentionCount": ev.attention_count,
                "title": ev.title,
                "body": ev.body,
                "at": now_ms(),
            }));
        });
        let hub_rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("mgs-local-hub")
            .thread_stack_size(8 * 1024 * 1024)
            .enable_all()
            .build()
            .map_err(|e| TransportError::Internal(format!("创建本机 Hub 执行运行时失败: {e}")))?;

        let automations = AutomationService::new(hub_dir.clone(), query_fn, on_auto_update, None);
        if options.start_automations {
            let _enter = hub_rt.enter();
            automations.start();
        }

        let project_api_ctx = ProjectApiContext::new(ProjectApiDeps {
            hub_dir: hub_dir.clone(),
            executor: executor.clone(),
            preview_manager: Arc::clone(&preview_manager),
            terminal_manager: Some(Arc::clone(&terminal_manager)),
            broadcast_ui: Arc::clone(&broadcast_ui),
            ensure_watcher_for: Some(Arc::clone(&ensure_watcher_for)),
            github_deps: None,
        });

        let pm_stop = Arc::clone(&preview_manager);
        let tm_stop = Arc::clone(&terminal_manager);
        let hub_dir_export = hub_dir.clone();
        let get_node_export_status: Arc<dyn Fn() -> NodeExportStatus + Send + Sync> = Arc::new(
            move || match read_node_export_config(Some(&hub_dir_export)) {
                Ok(Some(cfg)) => NodeExportStatus {
                    enabled: true,
                    connected: false,
                    node_id: Some(cfg.node_id),
                    hub_url: Some(cfg.hub_url),
                    error: None,
                },
                Ok(None) => NodeExportStatus {
                    enabled: false,
                    connected: false,
                    node_id: None,
                    hub_url: None,
                    error: None,
                },
                Err(err) => NodeExportStatus {
                    enabled: false,
                    connected: false,
                    node_id: None,
                    hub_url: None,
                    error: Some(err.message),
                },
            },
        );
        let reload_status_fn = Arc::clone(&get_node_export_status);
        let reload_node_export: Arc<
            dyn Fn()
                    -> std::pin::Pin<Box<dyn std::future::Future<Output = NodeExportStatus> + Send>>
                + Send
                + Sync,
        > = Arc::new(move || {
            let status = reload_status_fn();
            Box::pin(async move { status })
        });

        let broadcast_mobile = Arc::clone(&broadcast_ui);
        let hub_api = HubApiHandler::new(HubApiDeps {
            default_root: default_root.clone(),
            hub_dir: hub_dir.clone(),
            hub_mode: true,
            runtime_role: RuntimeRole::Hub,
            attached_mode: true,
            runtime_id: Some(runtime_id.clone()),
            instance_nonce: Some(instance_nonce.clone()),
            capabilities: Some(capabilities),
            automations: Some(automations.clone()),
            feishu: Some(feishu_service),
            node_tunnel: None,
            remote_preview_proxy: None,
            get_node_export_status: Some(get_node_export_status),
            reload_node_export: Some(reload_node_export),
            get_bind_target: None,
            shutdown_self: None,
            executor: executor.clone(),
            project_api_ctx,
            broadcast_ui,
            ensure_watcher_for,
            close_watcher_for: Some(close_watcher_for),
            stop_project_previews: Some(Arc::new(move |root| {
                pm_stop.stop_project_previews(root);
                let _ = tm_stop.close_by_project(root);
            })),
            on_disable_remote_terminal: None,
        })
        .map_err(|e| TransportError::Internal(format!("初始化本地 HubApiHandler 失败: {e}")))?;

        let mobile = {
            let _enter = hub_rt.enter();
            MobileSubsystem::new(MobileSubsystemDeps {
                runtime_id,
                instance_nonce,
                hub_dir: hub_dir.clone(),
                hub_mode: true,
                default_root,
                executor: executor.clone(),
                event_bus: event_bus.clone(),
                hub_api: hub_api.clone(),
                get_lan_address_hint: Arc::new(|| None),
                broadcast_ui: broadcast_mobile,
                bark_fetch_impl: None,
            })
            .ok()
        };

        let pr_watcher = if options.start_automations {
            let _enter = hub_rt.enter();
            let hub_dir_pr = hub_dir.clone();
            let exec_pr_busy = executor.clone();
            let bus_pr = event_bus.clone();
            let watcher = PrWatcher::new(PrWatcherOptions {
                get_roots: Arc::new(move || {
                    read_hub_config_in_hub(&hub_dir_pr)
                        .projects
                        .into_iter()
                        .map(|p| PathBuf::from(p.root))
                        .collect()
                }),
                interval_ms: None,
                github_deps: None,
                is_task_busy: Some(Arc::new(move |root, tid, ignore_excl| {
                    exec_pr_busy.is_task_busy(Path::new(root), tid, ignore_excl)
                })),
                with_exclusive_task_lock: None,
                on_task_updated: Some(Arc::new(move |root, tid| {
                    bus_pr.publish(
                        json!({
                            "type": "task.updated",
                            "root": root,
                            "taskId": tid,
                        }),
                        RuntimeEventSource::Local,
                    );
                })),
                on_worktree_cleaned: None,
                on_attention: None,
            });
            watcher.start();
            Some(watcher)
        } else {
            None
        };

        let bus_exec = event_bus.clone();
        let unsub_executor = executor.subscribe(Arc::new(move |ev| {
            let mut enriched = ev;
            if enriched.get("type").and_then(Value::as_str) == Some("elicitation.pending")
                && enriched.get("root").is_none()
                && let Some(root_val) = enriched
                    .get("item")
                    .and_then(Value::as_object)
                    .and_then(|o| o.get("root"))
                    .cloned()
                && let Some(obj) = enriched.as_object_mut()
            {
                obj.insert("root".into(), root_val);
            }
            bus_exec.publish(enriched, RuntimeEventSource::Local);
        }));

        let transport =
            LocalInProcessTransport::from_parts_with_mobile(hub_api, event_bus, executor, mobile);

        Ok(Self {
            inner: Arc::new(LocalHubInner {
                hub_dir,
                transport,
                feishu,
                automations,
                pr_watcher,
                preview_manager,
                terminal_manager,
                watchers,
                unsub_executor: Mutex::new(Some(unsub_executor)),
                hub_rt: Mutex::new(Some(hub_rt)),
                stopped: AtomicBool::new(false),
            }),
        })
    }

    /// Returns a clone of the dedicated 8MB-stack Tokio runtime handle owned by the local Hub.
    #[must_use]
    pub fn hub_runtime_handle(&self) -> Option<tokio::runtime::Handle> {
        self.inner
            .hub_rt
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|rt| rt.handle().clone())
    }

    /// Spawns a background Tokio task onto the local Hub runtime (safe from non-Tokio / `smol` threads).
    pub fn spawn_on_hub<F>(&self, fut: F) -> bool
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        if let Some(handle) = self.hub_runtime_handle() {
            handle.spawn(fut);
            true
        } else {
            false
        }
    }

    /// Runs an in-process Hub async operation on the dedicated 8MB-stack local Hub runtime,
    /// isolating GPUI (`smol`) and small-stack caller threads from deep debug async frames.
    pub async fn run_on_hub<F, T>(&self, fut: F) -> Result<T, String>
    where
        F: std::future::Future<Output = T> + Send + 'static,
        T: Send + 'static,
    {
        let handle = self
            .hub_runtime_handle()
            .ok_or_else(|| "本机内嵌 Hub 运行时已停止".to_string())?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        handle.spawn(async move {
            let res = fut.await;
            let _ = tx.send(res);
        });
        rx.await.map_err(|_| "本机内嵌 Hub 任务已取消".to_string())
    }

    #[must_use]
    pub fn hub_dir(&self) -> &Path {
        &self.inner.hub_dir
    }

    #[must_use]
    pub fn transport(&self) -> &LocalInProcessTransport {
        &self.inner.transport
    }

    #[must_use]
    pub fn runtime_id(&self) -> &str {
        self.inner.transport.runtime_id()
    }

    #[must_use]
    pub fn feishu(&self) -> &FeishuChannelManager {
        &self.inner.feishu
    }

    #[must_use]
    pub fn automations(&self) -> &AutomationService {
        &self.inner.automations
    }

    #[must_use]
    pub fn preview_manager(&self) -> &Arc<PreviewManager> {
        &self.inner.preview_manager
    }

    #[must_use]
    pub fn terminal_manager(&self) -> &Arc<TerminalManager> {
        &self.inner.terminal_manager
    }

    pub async fn shutdown(&self) {
        self.inner.shutdown_sync();
        let transport = self.inner.transport.clone();
        let _ = self
            .run_on_hub(async move {
                transport.shutdown_async().await;
            })
            .await;
        if let Some(rt) = self
            .inner
            .hub_rt
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            rt.shutdown_background();
        }
    }
}
