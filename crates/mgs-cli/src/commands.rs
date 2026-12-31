//! CLI subcommand dispatch and runtime orchestration.
//!
//! Mirrors `src/cli/commands.ts` with 100% subcommand, flag, JSON output, and exit-code parity.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::http::{HeaderMap, HeaderValue, Method as AxumMethod};
use chrono::{DateTime, Local, Utc};
use mgs_core::engine::{
    InitProjectInput, ListTasksOptions, ListTasksScope, init_project, list_tasks,
};
use mgs_core::general_workspace::{
    ensure_general_workspace_initialized_sync_in_hub, is_general_workspace_path_in_hub,
};
use mgs_core::node_export::{
    NodeClientConfigLike, NodeExportConfig, NodeExportConfigInput, NodeExportValidationResult,
    is_insecure_non_loopback_url, read_node_export_config, remove_node_export_config,
    validate_node_export_against_client, write_node_export_config,
};
use mgs_core::runtime_lease::{
    RUNTIME_PROTOCOL_VERSION, RuntimeCapabilitiesOptions, RuntimeLeaseOptions,
    acquire_runtime_lease, build_runtime_capabilities, ensure_runtime_id, read_runtime_id,
};
use mgs_core::shell::default_hub_port;
use mgs_hub::diagnostics::{
    CollectDiagnosticsOptions, collect_diagnostics, write_diagnostics_bundle,
};
use mgs_hub::executor::{HubExecutor, HubExecutorOptions};
use mgs_hub::nodes::node_registry::{
    create_registered_node, list_registered_nodes, read_node_client_config, remove_registered_node,
    rotate_registered_node_token, write_node_client_config,
};
use mgs_hub::nodes::node_runtime::{
    AttachNodeTransportOptions, FnHttpDispatcher, attach_node_transport,
    should_export_outbound_node_event,
};
use mgs_hub::nodes::node_tunnel_client::NodeClientStatus;
use mgs_hub::nodes::{
    NodeLiveRunCapabilities, NodeLiveRunSnapshot, NodeLiveRunStatus, NodeLocalHttpDispatcher,
    NodeProjectSnapshot, NodeRuntimeSnapshot, TunnelHttpBody, TunnelHttpResponse,
};
use mgs_hub::pr_watcher::{PrWatcher, PrWatcherOptions};
use mgs_hub::preview::{PreviewManager, PreviewManagerOptions};
use mgs_hub::project_watchers::create_project_watchers;
use mgs_hub::registry::{
    RegisterHubProjectOptions, find_hub_project_id_by_root_in_hub,
    is_auto_registrable_project_root, read_daemon_info_in_hub, read_hub_config_in_hub,
    register_hub_project_in_hub,
};
use mgs_hub::self_update::default_runtime_build_metadata;
use mgs_hub::telemetry::summarize_telemetry;
use mgs_hub::terminal::TerminalManager;
use mgs_protocol::{
    AgentAction, GENERAL_WORKSPACE_ID, MangosteenError, MangosteenErrorCode, MangosteenResult,
    PrivacyMode, RunStatus, normalize_output_language,
};
use mgs_server::{
    HubApiDeps, HubApiHandler, HubServerConfig, HubServerDeps, ProjectApiContext, ProjectApiDeps,
    ProjectApiRequestContext, RuntimeEventBus, RuntimeEventBusOptions, RuntimeEventFilter,
    RuntimeEventSource, RuntimeRole, build_local_project_snapshot, ensure_auth_credentials,
    error_response, is_loopback_bind, reset_auth_password, start_hub_server,
};
use reqwest::Method as ReqwestMethod;
use serde_json::{Map, Value, json};
use url::Url;

use crate::args::{FlagValue, ParsedArgs, resolve_foreground_serve_port};
use crate::check::{DeploymentCheckOptions, run_deployment_check};
use crate::daemon::{
    StartDaemonOptions, get_daemon_status, get_daemon_status_with_health, is_daemon_healthy,
    lan_url_for, open_url_in_browser, start_daemon, stop_daemon,
};
use crate::helpers::{CliContext, parse_strict_port};
use crate::hub_http::request_local_hub_json;
use crate::linger::format_linger_status_lines;
use crate::mobile_commands::execute_mobile_command;
use crate::node_service::{
    NodeServiceAction, NodeServiceControlOptions, NodeServiceManager, NodeServiceOptions,
    NodeServiceStatus,
};
use crate::service::{
    DEFAULT_SERVICE_HOLD_INTERVAL_MS, InstallUserServiceOptions, MAX_SERVICE_HOLD_INTERVAL_MS,
    MIN_SERVICE_HOLD_INTERVAL_MS, ServiceAction, ServiceHoldOptions, ServiceInstallation,
    ServiceStatus, UserServiceManager, UserServiceOptions, run_service_hold,
    wait_os_shutdown_signal,
};

const MAX_NODE_HTTP_BODY_BYTES: usize = 64 * 1024 * 1024;

pub type BoxServiceFuture<'a, T> = Pin<Box<dyn Future<Output = MangosteenResult<T>> + Send + 'a>>;

/// Injectable service manager boundary mirroring `CliServices` in `src/cli/commands.ts`.
pub trait CliServices: Send + Sync {
    fn read_service_installation(&self) -> MangosteenResult<Option<ServiceInstallation>>;

    fn install_user_service(
        &self,
        options: InstallUserServiceOptions,
    ) -> BoxServiceFuture<'_, ServiceStatus>;

    fn control_user_service(&self, action: ServiceAction) -> BoxServiceFuture<'_, ServiceStatus>;

    fn control_node_service(
        &self,
        action: NodeServiceAction,
        options: NodeServiceControlOptions,
    ) -> BoxServiceFuture<'_, NodeServiceStatus>;
}

/// Default production [`CliServices`] backed by [`UserServiceManager`] and [`NodeServiceManager`].
pub struct DefaultCliServices {
    hub_dir: PathBuf,
}

impl DefaultCliServices {
    pub fn new(hub_dir: PathBuf) -> Self {
        Self { hub_dir }
    }

    fn user_service(&self) -> UserServiceManager {
        UserServiceManager::new(UserServiceOptions {
            hub_dir: Some(self.hub_dir.clone()),
            ..Default::default()
        })
    }

    fn node_service(&self) -> NodeServiceManager {
        NodeServiceManager::new(NodeServiceOptions {
            hub_dir: Some(self.hub_dir.clone()),
            ..Default::default()
        })
    }
}

impl CliServices for DefaultCliServices {
    fn read_service_installation(&self) -> MangosteenResult<Option<ServiceInstallation>> {
        self.user_service().read_service_installation()
    }

    fn install_user_service(
        &self,
        options: InstallUserServiceOptions,
    ) -> BoxServiceFuture<'_, ServiceStatus> {
        let mgr = self.user_service();
        Box::pin(async move { mgr.install_user_service(options).await })
    }

    fn control_user_service(&self, action: ServiceAction) -> BoxServiceFuture<'_, ServiceStatus> {
        let mgr = self.user_service();
        Box::pin(async move { mgr.control_user_service(action).await })
    }

    fn control_node_service(
        &self,
        action: NodeServiceAction,
        options: NodeServiceControlOptions,
    ) -> BoxServiceFuture<'_, NodeServiceStatus> {
        let mgr = self.node_service();
        Box::pin(async move { mgr.control(action, options).await })
    }
}

fn local_browser_url(url: &str) -> String {
    url.replace("://0.0.0.0:", "://127.0.0.1:")
        .replace("://[::]:", "://[::1]:")
}

fn encode_uri_component(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
struct NodeExportApiStatus {
    enabled: bool,
    connected: bool,
    node_id: Option<String>,
    hub_url: Option<String>,
    error: Option<String>,
}

fn sanitize_node_export_api_status(raw: &Value) -> NodeExportApiStatus {
    let obj = raw.as_object();
    let non_empty_str = |key: &str| -> Option<String> {
        obj.and_then(|m| m.get(key))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    };
    NodeExportApiStatus {
        enabled: obj
            .and_then(|m| m.get("enabled"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        connected: obj
            .and_then(|m| m.get("connected"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        node_id: non_empty_str("nodeId"),
        hub_url: non_empty_str("hubUrl"),
        error: non_empty_str("error"),
    }
}

enum LocalHubExportCallResult {
    Ok(NodeExportApiStatus),
    Error(String),
    Unreachable,
}

async fn call_local_hub_node_export(
    method: ReqwestMethod,
    pathname: &str,
    hub_dir: &Path,
) -> LocalHubExportCallResult {
    let Some(daemon) = read_daemon_info_in_hub(hub_dir) else {
        return LocalHubExportCallResult::Unreachable;
    };
    if !is_daemon_healthy(&daemon, hub_dir).await {
        return LocalHubExportCallResult::Unreachable;
    }
    let host = if !daemon.hostname.trim().is_empty() {
        daemon.hostname.clone()
    } else {
        Url::parse(&daemon.url)
            .ok()
            .and_then(|u| u.host_str().map(ToString::to_string))
            .unwrap_or_else(|| "127.0.0.1".to_string())
    };
    match request_local_hub_json(
        &host,
        daemon.port,
        method,
        pathname,
        hub_dir,
        None,
        Duration::from_secs(5),
    )
    .await
    {
        Ok(res) => LocalHubExportCallResult::Ok(sanitize_node_export_api_status(&res)),
        Err(err) if err.is_network_error => LocalHubExportCallResult::Unreachable,
        Err(err) => LocalHubExportCallResult::Error(err.message),
    }
}

fn format_service_status_lines(action: &str, result: &ServiceStatus) -> String {
    if !result.installed {
        return if action == "uninstall" {
            "Mangosteen 用户服务已卸载（项目与 Hub 数据均已保留）。".to_string()
        } else {
            "Mangosteen 用户服务未安装（运行 mgs service install 或 bun run deploy 安装）。"
                .to_string()
        };
    }
    let mut lines: Vec<String> = Vec::new();
    let state_label = if result.healthy {
        "运行中（健康）"
    } else if result.active {
        "已启动（未通过健康检查）"
    } else {
        "已停止"
    };
    let prefix = match action {
        "install" => "Mangosteen 用户服务已安装并启动".to_string(),
        "restart" => "Mangosteen 用户服务已重启".to_string(),
        "stop" => "Mangosteen 用户服务已停止".to_string(),
        "start" => "Mangosteen 用户服务已启动".to_string(),
        _ => format!("Mangosteen 用户服务状态：{state_label}"),
    };
    lines.push(if action == "status" {
        prefix
    } else {
        format!("{prefix}（{state_label}）")
    });
    if let (Some(manager), Some(id)) = (result.manager, result.id.as_deref()) {
        lines.push(format!("  服务标识：{id} ({})", manager.as_str()));
    }
    if let Some(ref url) = result.url {
        lines.push(format!("  本机地址：{}", local_browser_url(url)));
    }
    if let Some(ref lan_url) = result.lan_url {
        lines.push(format!("  局域网地址：{lan_url}"));
    }
    lines.extend(format_linger_status_lines(
        result.linger,
        result.linger_warning.as_deref(),
    ));
    if let Some(ref pw) = result.generated_password {
        lines.push(String::new());
        lines.push(format!("  已生成局域网访问密码：{pw}"));
        lines.push(
            "  请妥善保存；浏览器登录或使用 Authorization: Bearer 访问时输入此密码即可。"
                .to_string(),
        );
    }
    lines.join("\n")
}

/// Dispatches a parsed CLI command with full parity against `src/cli/commands.ts`.
pub async fn execute_cli_command(
    ctx: &CliContext,
    parsed: &ParsedArgs,
    root: &Path,
    as_json: bool,
    services: &dyn CliServices,
) -> MangosteenResult<i32> {
    let command = parsed.command.as_str();
    let positionals = &parsed.positionals;
    let flags = &parsed.flags;

    match command {
        "init" => {
            let name = parsed.flag_str("name").map(ToString::to_string);
            let privacy_mode = if parsed.flag_str("privacy") == Some("tracked") {
                PrivacyMode::Tracked
            } else {
                PrivacyMode::Local
            };
            let output_language = parsed.flag_str("lang").and_then(normalize_output_language);
            let project = init_project(
                root,
                InitProjectInput {
                    name,
                    privacy_mode: Some(privacy_mode),
                    output_language,
                    checks: None,
                    worktree: None,
                },
            )
            .await?;
            if as_json {
                ctx.print_json(&json!({ "project": project }));
            } else {
                ctx.write_stdout(&format!(
                    "已初始化 Mangosteen 项目：{} ({})\n",
                    project.name,
                    root.display()
                ));
            }
            Ok(0)
        }

        "tasks" | "list" => {
            let scope = match parsed.flag_str("scope") {
                Some("closed") => ListTasksScope::Closed,
                Some("all") => ListTasksScope::All,
                _ => ListTasksScope::Open,
            };
            let use_general = parsed.flag_bool("general");
            let target_root = if use_general {
                ensure_general_workspace_initialized_sync_in_hub(&ctx.hub_dir)?.root
            } else {
                root.to_path_buf()
            };
            let items = list_tasks(
                &target_root,
                &ListTasksOptions {
                    scope,
                    query: None,
                    runtime_by_task_id: None,
                },
            )?;
            if as_json {
                let mut payload = json!({ "items": items });
                if use_general && let Some(map) = payload.as_object_mut() {
                    map.insert("projectId".to_string(), json!(GENERAL_WORKSPACE_ID));
                }
                ctx.print_json(&payload);
            } else if items.is_empty() {
                ctx.write_stdout(if use_general {
                    "暂无通用会话。\n"
                } else {
                    "暂无任务。\n"
                });
            } else {
                for item in &items {
                    let diff = if !use_general && item.diff_stats.files_changed > 0 {
                        format!(
                            " (+{} -{})",
                            item.diff_stats.additions, item.diff_stats.deletions
                        )
                    } else {
                        String::new()
                    };
                    let status_str = serde_json::to_value(item.derived_status)
                        .ok()
                        .and_then(|v| v.as_str().map(ToString::to_string))
                        .unwrap_or_else(|| "unknown".to_string());
                    ctx.write_stdout(&format!(
                        "[{status_str}] {}  {}{diff}\n",
                        item.id, item.title
                    ));
                }
            }
            Ok(0)
        }

        "service" => {
            let action = positionals.first().map(String::as_str).unwrap_or("");
            let valid_action = matches!(
                action,
                "install"
                    | "uninstall"
                    | "start"
                    | "stop"
                    | "restart"
                    | "status"
                    | "password"
                    | "hold"
            );
            if !valid_action || positionals.len() != 1 {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "用法: mgs service install [--port <1..65535>] [--host <addr>] [--no-linger] [--clear-proxy] | start | stop | restart | status | password | hold [--interval <ms>] | uninstall",
                ));
            }
            for flag in flags.keys() {
                let allowed = flag == "json"
                    || flag == "root"
                    || flag == "hub-dir"
                    || (action == "install"
                        && matches!(flag.as_str(), "port" | "host" | "no-linger" | "clear-proxy"))
                    || (action == "hold" && flag == "interval");
                if !allowed {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("未知服务参数: --{flag}"),
                    ));
                }
            }

            if action == "hold" {
                let mut interval_ms = DEFAULT_SERVICE_HOLD_INTERVAL_MS;
                if let Some(iv) = flags.get("interval") {
                    let parsed_iv = iv
                        .as_str()
                        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
                        .and_then(|s| s.parse::<u64>().ok())
                        .filter(|&v| {
                            (MIN_SERVICE_HOLD_INTERVAL_MS..=MAX_SERVICE_HOLD_INTERVAL_MS)
                                .contains(&v)
                        });
                    match parsed_iv {
                        Some(v) => interval_ms = v,
                        None => {
                            return Err(MangosteenError::new(
                                MangosteenErrorCode::InvalidInput,
                                format!(
                                    "无效保活检查间隔 --interval: {}（需为 {}..{} 毫秒的整数）",
                                    iv.display_value(),
                                    MIN_SERVICE_HOLD_INTERVAL_MS,
                                    MAX_SERVICE_HOLD_INTERVAL_MS
                                ),
                            ));
                        }
                    }
                }
                let installation = services.read_service_installation().ok().flatten();
                let ctx_write = ctx.clone();
                let code = run_service_hold(ServiceHoldOptions {
                    interval_ms,
                    as_json,
                    hub_dir: ctx.hub_dir.clone(),
                    installation,
                    probe: None,
                    write: Arc::new(move |line: &str| ctx_write.write_stdout(line)),
                    shutdown_rx: None,
                })
                .await;
                return Ok(code);
            }

            if action == "password" {
                let password = reset_auth_password(Some(&ctx.hub_dir))?;
                if as_json {
                    ctx.print_json(&json!({ "password": password }));
                } else {
                    ctx.write_stdout(&format!(
                        "已生成新的局域网访问密码：\n\n  {password}\n\n请妥善保存；浏览器登录或使用 Authorization: Bearer 访问时输入此密码即可。\n"
                    ));
                }
                return Ok(0);
            }

            let port_opt = match flags.get("port") {
                None => None,
                Some(FlagValue::Str(s)) => Some(parse_strict_port(s)?),
                Some(other) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("无效端口号: {}", other.display_value()),
                    ));
                }
            };
            let host_opt = match flags.get("host") {
                None => None,
                Some(FlagValue::Str(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
                Some(other) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("无效监听地址: {}", other.display_value()),
                    ));
                }
            };
            let no_linger = match flags.get("no-linger") {
                None => false,
                Some(FlagValue::Bool(true)) => true,
                Some(_) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "--no-linger 不接受参数值",
                    ));
                }
            };
            let clear_proxy = match flags.get("clear-proxy") {
                None => false,
                Some(FlagValue::Bool(true)) => true,
                Some(_) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "--clear-proxy 不接受参数值",
                    ));
                }
            };

            let result = if action == "install" {
                services
                    .install_user_service(InstallUserServiceOptions {
                        port: port_opt,
                        host: host_opt,
                        no_linger,
                        clear_proxy,
                    })
                    .await?
            } else {
                let svc_action = match action {
                    "start" => ServiceAction::Start,
                    "stop" => ServiceAction::Stop,
                    "restart" => ServiceAction::Restart,
                    "status" => ServiceAction::Status,
                    "uninstall" => ServiceAction::Uninstall,
                    _ => unreachable!(),
                };
                services.control_user_service(svc_action).await?
            };

            if as_json {
                ctx.print_json(&result);
            } else {
                ctx.write_stdout(&format!(
                    "{}\n",
                    format_service_status_lines(action, &result)
                ));
            }
            Ok(0)
        }

        "start" => {
            let installation = services.read_service_installation()?;
            let port_flag = flags.get("port");
            let host_flag = flags.get("host");
            let expected_host = installation
                .as_ref()
                .and_then(|i| i.host.as_deref())
                .unwrap_or("127.0.0.1");
            let port = match port_flag {
                Some(FlagValue::Str(s)) => parse_strict_port(s)?,
                Some(other) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("无效端口号: {}", other.display_value()),
                    ));
                }
                None => installation
                    .as_ref()
                    .map(|i| i.port)
                    .unwrap_or_else(|| default_hub_port(None)),
            };
            let hostname = match host_flag {
                Some(FlagValue::Str(s)) => s.clone(),
                _ => expected_host.to_string(),
            };
            if let Some(ref inst) = installation
                && (port != inst.port
                    || hostname != expected_host
                    || matches!(host_flag, Some(FlagValue::Bool(true))))
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!(
                        "已托管的 Hub 固定监听 {expected_host}:{}；请使用 mgs service install --port <端口> --host <地址> 修改安装配置",
                        inst.port
                    ),
                ));
            }
            let maybe_git_or_mgs = is_auto_registrable_project_root(root).unwrap_or(false);
            if maybe_git_or_mgs {
                let _ = register_hub_project_in_hub(
                    &ctx.hub_dir,
                    root,
                    RegisterHubProjectOptions {
                        activate: Some(true),
                        name: None,
                    },
                );
            }
            if installation.is_some() {
                let service = services.control_user_service(ServiceAction::Start).await?;
                let daemon = get_daemon_status(&ctx.hub_dir).await;
                let mut payload = daemon
                    .info
                    .as_ref()
                    .and_then(|di| serde_json::to_value(di).ok())
                    .and_then(|v| v.as_object().cloned())
                    .unwrap_or_default();
                payload.insert("started".to_string(), json!(service.healthy));
                payload.insert(
                    "service".to_string(),
                    serde_json::to_value(&service).unwrap_or(Value::Null),
                );
                if as_json {
                    ctx.print_json(&Value::Object(payload));
                } else {
                    let url_disp = service
                        .url
                        .as_deref()
                        .map(local_browser_url)
                        .unwrap_or_default();
                    let id_disp = service.id.as_deref().unwrap_or("");
                    let mut lines = vec![format!("Mangosteen Hub 运行中（{id_disp}）：{url_disp}")];
                    if let Some(ref lan) = service.lan_url {
                        lines.push(format!("  局域网地址：{lan}"));
                    }
                    ctx.write_stdout(&format!("{}\n", lines.join("\n")));
                }
                return Ok(0);
            }

            let generated_pw = if !is_loopback_bind(&hostname) {
                ensure_auth_credentials(Some(&ctx.hub_dir))?.password
            } else {
                None
            };
            let res = start_daemon(StartDaemonOptions {
                port: Some(port),
                hostname: Some(hostname.clone()),
                register_root: maybe_git_or_mgs.then(|| root.to_path_buf()),
                hub_dir: ctx.hub_dir.clone(),
                exe_path: None,
            })
            .await?;
            let lan_url = lan_url_for(&hostname, res.info.port);
            let mut payload = serde_json::to_value(&res.info)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();
            payload.insert("started".to_string(), json!(res.started));
            if let Some(ref lan) = lan_url {
                payload.insert("lanUrl".to_string(), json!(lan));
            }
            if let Some(ref pw) = generated_pw {
                payload.insert("generatedPassword".to_string(), json!(pw));
            }
            if as_json {
                ctx.print_json(&Value::Object(payload));
            } else {
                let first = if res.started {
                    format!(
                        "Mangosteen Hub 已后台启动 (PID {})：{}",
                        res.info.pid,
                        local_browser_url(&res.info.url)
                    )
                } else {
                    format!(
                        "Mangosteen Hub 已在运行 (PID {})：{}",
                        res.info.pid,
                        local_browser_url(&res.info.url)
                    )
                };
                let mut lines = vec![first];
                if let Some(ref lan) = lan_url {
                    lines.push(format!("  局域网地址：{lan}"));
                }
                if let Some(ref pw) = generated_pw {
                    lines.push(format!("  已生成局域网访问密码：{pw}"));
                }
                ctx.write_stdout(&format!("{}\n", lines.join("\n")));
            }
            Ok(0)
        }

        "stop" => {
            if services.read_service_installation()?.is_some() {
                let result = services.control_user_service(ServiceAction::Stop).await?;
                if as_json {
                    ctx.print_json(&result);
                } else {
                    let label = result.id.as_deref().unwrap_or("用户服务");
                    ctx.write_stdout(&format!("Mangosteen Hub 已停止（{label}）。\n"));
                }
                return Ok(0);
            }
            let result = stop_daemon(&ctx.hub_dir).await;
            if as_json {
                ctx.print_json(&result);
            } else if result.stopped {
                ctx.write_stdout(&format!(
                    "Mangosteen Hub 已停止 (PID {})。\n",
                    result.pid.unwrap_or(0)
                ));
            } else {
                ctx.write_stdout("Mangosteen Hub 未在运行。\n");
            }
            Ok(0)
        }

        "restart" => {
            let installation = services.read_service_installation()?;
            let port_flag = flags.get("port");
            let host_flag = flags.get("host");
            let expected_host = installation
                .as_ref()
                .and_then(|i| i.host.as_deref())
                .unwrap_or("127.0.0.1");
            let port = match port_flag {
                Some(FlagValue::Str(s)) => parse_strict_port(s)?,
                Some(other) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("无效端口号: {}", other.display_value()),
                    ));
                }
                None => installation
                    .as_ref()
                    .map(|i| i.port)
                    .unwrap_or_else(|| default_hub_port(None)),
            };
            let hostname = match host_flag {
                Some(FlagValue::Str(s)) => s.clone(),
                _ => expected_host.to_string(),
            };
            if let Some(ref inst) = installation {
                if port != inst.port
                    || hostname != expected_host
                    || matches!(host_flag, Some(FlagValue::Bool(true)))
                {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!(
                            "已托管的 Hub 固定监听 {expected_host}:{}；请使用 mgs service install --port <端口> --host <地址> 修改安装配置",
                            inst.port
                        ),
                    ));
                }
                let service = services
                    .control_user_service(ServiceAction::Restart)
                    .await?;
                let daemon = get_daemon_status(&ctx.hub_dir).await;
                let mut payload = daemon
                    .info
                    .as_ref()
                    .and_then(|di| serde_json::to_value(di).ok())
                    .and_then(|v| v.as_object().cloned())
                    .unwrap_or_default();
                payload.insert("restarted".to_string(), json!(true));
                payload.insert(
                    "service".to_string(),
                    serde_json::to_value(&service).unwrap_or(Value::Null),
                );
                if as_json {
                    ctx.print_json(&Value::Object(payload));
                } else {
                    let url_disp = service
                        .url
                        .as_deref()
                        .map(local_browser_url)
                        .unwrap_or_default();
                    let id_disp = service.id.as_deref().unwrap_or("");
                    let mut lines = vec![format!("Mangosteen Hub 已重启（{id_disp}）：{url_disp}")];
                    if let Some(ref lan) = service.lan_url {
                        lines.push(format!("  局域网地址：{lan}"));
                    }
                    ctx.write_stdout(&format!("{}\n", lines.join("\n")));
                }
                return Ok(0);
            }

            let _ = stop_daemon(&ctx.hub_dir).await;
            let res = start_daemon(StartDaemonOptions {
                port: Some(port),
                hostname: Some(hostname.clone()),
                register_root: None,
                hub_dir: ctx.hub_dir.clone(),
                exe_path: None,
            })
            .await?;
            let lan_url = lan_url_for(&hostname, res.info.port);
            let mut payload = serde_json::to_value(&res.info)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();
            payload.insert("restarted".to_string(), json!(true));
            if let Some(ref lan) = lan_url {
                payload.insert("lanUrl".to_string(), json!(lan));
            }
            if as_json {
                ctx.print_json(&Value::Object(payload));
            } else {
                let mut lines = vec![format!(
                    "Mangosteen Hub 已重启 (PID {})：{}",
                    res.info.pid,
                    local_browser_url(&res.info.url)
                )];
                if let Some(ref lan) = lan_url {
                    lines.push(format!("  局域网地址：{lan}"));
                }
                ctx.write_stdout(&format!("{}\n", lines.join("\n")));
            }
            Ok(0)
        }

        "status" => {
            let hub_dir = &ctx.hub_dir;
            let service = if services.read_service_installation()?.is_some() {
                Some(services.control_user_service(ServiceAction::Status).await?)
            } else {
                None
            };
            let status = get_daemon_status_with_health(hub_dir).await;
            let (disk_runtime_id, disk_runtime_id_err) = match read_runtime_id(Some(hub_dir)) {
                Ok(id) => (id, None),
                Err(err) => (None, Some(err.message)),
            };
            let live_runtime_id = status.health.as_ref().and_then(|h| h.runtime_id.clone());
            let (runtime_id, runtime_id_error): (Option<String>, Option<String>) = if let Some(
                err,
            ) =
                disk_runtime_id_err
            {
                (None, Some(err))
            } else if let (Some(live), Some(disk)) =
                (live_runtime_id.as_ref(), disk_runtime_id.as_ref())
            {
                if live != disk {
                    (
                        Some(live.clone()),
                        Some(format!(
                            "运行中服务的 runtimeId ({live}) 与磁盘 runtime.json ({disk}) 不一致"
                        )),
                    )
                } else {
                    (Some(live.clone()), None)
                }
            } else if let Some(live) = live_runtime_id {
                (Some(live), None)
            } else if let Some(disk) = disk_runtime_id {
                (Some(disk), None)
            } else {
                (
                    None,
                    Some("Runtime 身份尚未初始化（尚未启动过 Mangosteen Runtime）".to_string()),
                )
            };

            let capabilities: Vec<String> = if status.running {
                status
                    .health
                    .as_ref()
                    .and_then(|h| h.capabilities.clone())
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            let url = status
                .info
                .as_ref()
                .map(|i| i.url.clone())
                .or_else(|| service.as_ref().and_then(|s| s.url.clone()));

            let mut payload = json!({
                "running": status.running,
                "info": status.info,
                "projectsCount": status.projects_count,
                "activeProjectId": status.active_project_id,
                "url": url,
                "runtimeId": runtime_id,
                "capabilities": capabilities,
                "service": service,
            });
            if let Some(ref err) = runtime_id_error
                && let Some(map) = payload.as_object_mut()
            {
                map.insert("runtimeIdError".to_string(), json!(err));
            }

            if as_json {
                ctx.print_json(&payload);
            } else {
                let mut lines: Vec<String> = Vec::new();
                if status.running
                    && let Some(ref info) = status.info
                {
                    lines.push(format!(
                        "Mangosteen Hub：运行中 (PID {}) · {}",
                        info.pid,
                        local_browser_url(&info.url)
                    ));
                } else {
                    lines.push("Mangosteen Hub：未运行".to_string());
                }
                if let Some(ref rid) = runtime_id {
                    lines.push(format!("Runtime ID：{rid}"));
                } else if let Some(ref err) = runtime_id_error {
                    lines.push(format!("Runtime ID：未可用（{err}）"));
                }
                if !capabilities.is_empty() {
                    lines.push(format!("能力声明：{}", capabilities.join(", ")));
                }
                if let Some(ref lan) = service.as_ref().and_then(|s| s.lan_url.clone()) {
                    lines.push(format!("局域网地址：{lan}"));
                } else if let Some(ref info) = status.info
                    && let Some(lan) = lan_url_for(&info.hostname, info.port)
                {
                    lines.push(format!("局域网地址：{lan}"));
                }
                if let Some(ref svc) = service
                    && svc.installed
                {
                    let linger_suffix = svc
                        .linger
                        .map(|l| format!(" · linger={}", l.as_str()))
                        .unwrap_or_default();
                    lines.push(format!(
                        "系统服务：{} ({}) · active={} · healthy={}{linger_suffix}",
                        svc.id.as_deref().unwrap_or(""),
                        svc.manager.map(|m| m.as_str()).unwrap_or(""),
                        svc.active,
                        svc.healthy
                    ));
                    if let Some(ref warn) = svc.linger_warning {
                        lines.push(format!("  提示：{warn}"));
                    }
                } else {
                    lines.push(
                        "系统服务：未安装（可运行 bun run deploy 或 mgs service install）"
                            .to_string(),
                    );
                }
                lines.push(format!("已注册项目：{} 个", status.projects_count));
                ctx.write_stdout(&format!("{}\n", lines.join("\n")));
            }
            Ok(0)
        }

        "open" => {
            let installation = services.read_service_installation()?;
            let port_flag = flags.get("port");
            let host_flag = flags.get("host");
            if let Some(ref inst) = installation {
                let expected_host = inst.host.as_deref().unwrap_or("127.0.0.1");
                let port_mismatch = port_flag.is_some_and(|pf| {
                    pf.as_str()
                        .and_then(|s| s.parse::<u16>().ok())
                        .is_none_or(|p| p != inst.port)
                });
                let host_mismatch = host_flag.is_some_and(|hf| hf.as_str() != Some(expected_host));
                if port_mismatch || host_mismatch {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!(
                            "已托管的 Hub 固定监听 {expected_host}:{}；请使用 mgs service install --port <端口> --host <地址> 修改安装配置",
                            inst.port
                        ),
                    ));
                }
            }
            let open_general = parsed.flag_bool("general");
            let with_general_route = |raw_url: String| -> String {
                if !open_general {
                    return raw_url;
                }
                if let Ok(mut parsed_url) = Url::parse(&raw_url) {
                    parsed_url
                        .query_pairs_mut()
                        .append_pair("project", GENERAL_WORKSPACE_ID);
                    return parsed_url.to_string();
                }
                raw_url
            };
            let maybe_git_or_mgs =
                !open_general && is_auto_registrable_project_root(root).unwrap_or(false);
            if maybe_git_or_mgs {
                let _ = register_hub_project_in_hub(
                    &ctx.hub_dir,
                    root,
                    RegisterHubProjectOptions {
                        activate: Some(true),
                        name: None,
                    },
                );
            }
            if installation.is_some() {
                let service = services.control_user_service(ServiceAction::Start).await?;
                let Some(ref svc_url) = service.url else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        "用户服务未通过健康检查，不能打开 Web",
                    ));
                };
                if !service.healthy {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        "用户服务未通过健康检查，不能打开 Web",
                    ));
                }
                let open_url = with_general_route(local_browser_url(svc_url));
                if !ctx.open_browser_disabled {
                    open_url_in_browser(&open_url);
                }
                if as_json {
                    ctx.print_json(&json!({ "url": open_url, "service": service }));
                } else {
                    let mut lines = vec![format!("已打开 Mangosteen：{open_url}")];
                    if let Some(ref lan) = service.lan_url {
                        lines.push(format!("  局域网地址：{lan}"));
                    }
                    ctx.write_stdout(&format!("{}\n", lines.join("\n")));
                }
                return Ok(0);
            }

            let port = match port_flag {
                None => None,
                Some(FlagValue::Str(s)) => Some(parse_strict_port(s)?),
                Some(other) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("无效端口号: {}", other.display_value()),
                    ));
                }
            };
            let hostname = match host_flag {
                None => None,
                Some(FlagValue::Str(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
                Some(other) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("无效监听地址: {}", other.display_value()),
                    ));
                }
            };
            let res = start_daemon(StartDaemonOptions {
                port,
                hostname,
                register_root: maybe_git_or_mgs.then(|| root.to_path_buf()),
                hub_dir: ctx.hub_dir.clone(),
                exe_path: None,
            })
            .await?;
            let open_url = with_general_route(local_browser_url(&res.info.url));
            if !ctx.open_browser_disabled {
                open_url_in_browser(&open_url);
            }
            if as_json {
                ctx.print_json(&json!({ "url": open_url, "pid": res.info.pid }));
            } else {
                ctx.write_stdout(&format!(
                    "已打开 Mangosteen：{open_url} (PID {})\n",
                    res.info.pid
                ));
            }
            Ok(0)
        }

        "check" => {
            for flag in flags.keys() {
                if !matches!(flag.as_str(), "json" | "url" | "root" | "hub-dir") {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("未知检查参数: --{flag}"),
                    ));
                }
            }
            let url_opt = match flags.get("url") {
                None => None,
                Some(FlagValue::Str(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
                Some(_) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "--url requires an HTTP(S) Hub origin.",
                    ));
                }
            };
            let root_opt = match flags.get("root") {
                None => None,
                Some(FlagValue::Str(s)) if !s.trim().is_empty() => Some(PathBuf::from(s.trim())),
                Some(_) => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        "--root requires an absolute path.",
                    ));
                }
            };
            let result = run_deployment_check(
                ctx,
                DeploymentCheckOptions {
                    url: url_opt,
                    root: root_opt,
                    silent: as_json,
                },
            )
            .await?;
            if as_json {
                ctx.print_json(&result);
            }
            Ok(if result.passed { 0 } else { 1 })
        }

        "serve" => {
            let hub_mode = !parsed.flag_bool("single");
            let host = parsed.flag_str("host").unwrap_or("127.0.0.1").to_string();
            let port = resolve_foreground_serve_port(flags.get("port"))?;
            let web_dist_dir = parsed
                .flag_str("web-dist-dir")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            let hub_dir = ctx.hub_dir.clone();

            let lease =
                acquire_runtime_lease(Some(&hub_dir), RuntimeLeaseOptions::default()).await?;
            let lease_record = lease.record();
            let res: MangosteenResult<()> = async {
                let runtime_id = ensure_runtime_id(Some(&hub_dir))?;
                let mut config = HubServerConfig::new(root);
                config.hub_dir = Some(hub_dir.clone());
                config.port = port;
                config.hostname = host;
                config.hub_mode = hub_mode;
                config.write_discovery = hub_mode;
                config.web_dist_dir = web_dist_dir;
                config.runtime_id = Some(runtime_id);
                config.instance_nonce = Some(lease_record.instance_nonce.clone());

                let handle = start_hub_server(config, HubServerDeps::default()).await?;
                if handle.port > 0 {
                    let _ = lease.update_port(handle.port);
                }
                ctx.write_stdout(&format!(
                    "Mangosteen {} listening at {}\n",
                    if hub_mode { "Hub" } else { "Server" },
                    handle.url
                ));
                let _sig = wait_os_shutdown_signal().await;
                handle.stop();
                handle.wait_for_shutdown().await;
                Ok(())
            }
            .await;

            lease.release();
            res?;
            Ok(0)
        }

        "diagnose" => {
            let mut days: u32 = 7;
            if let Some(d_flag) = flags.get("days") {
                let parsed_days = d_flag
                    .as_str()
                    .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
                    .and_then(|s| s.parse::<u32>().ok())
                    .filter(|&d| (1..=90).contains(&d));
                match parsed_days {
                    Some(d) => days = d,
                    None => {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            format!(
                                "无效天数参数 --days: {}（需为 1..90 的整数）",
                                d_flag.display_value()
                            ),
                        ));
                    }
                }
            }
            let task_id = parsed
                .flag_str("task")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let keep_home = parsed.flag_bool("keep-home");
            let bundle_flag = flags.get("bundle");
            let diag_root = if parsed.flag_str("root").is_some()
                || is_auto_registrable_project_root(root).unwrap_or(false)
            {
                Some(root.to_path_buf())
            } else {
                None
            };

            let collect_opts = CollectDiagnosticsOptions {
                hub_dir: Some(ctx.hub_dir.clone()),
                root: diag_root,
                days: Some(days),
                task_id,
                keep_home,
                ..Default::default()
            };

            if let Some(bf) = bundle_flag
                && *bf != FlagValue::Bool(false)
            {
                let out_path = bf.as_str().map(PathBuf::from);
                let written = write_diagnostics_bundle(collect_opts, out_path.as_deref()).await?;
                if as_json {
                    ctx.print_json(&json!({
                        "path": written.path.to_string_lossy(),
                        "bytes": written.bytes,
                        "truncated": written.bundle.truncated,
                        "failedRunsCount": written.bundle.failed_runs.len(),
                        "uncleanShutdownCount": written.bundle.unclean_shutdown_count,
                    }));
                } else {
                    ctx.write_stdout(&format!(
                        "已生成脱敏诊断包：{}（{:.1} KiB，失败运行 {} 条，异常退出记录 {} 次）\n",
                        written.path.display(),
                        (written.bytes as f64) / 1024.0,
                        written.bundle.failed_runs.len(),
                        written.bundle.unclean_shutdown_count
                    ));
                }
                return Ok(0);
            }

            let bundle = collect_diagnostics(collect_opts).await;
            if as_json {
                ctx.print_json(&bundle);
            } else {
                let installed_clis: Vec<String> = bundle
                    .harnesses
                    .iter()
                    .filter(|h| h.installed)
                    .map(|h| h.id.clone())
                    .filter(|s| !s.is_empty())
                    .collect();
                let cli_disp = if installed_clis.is_empty() {
                    "无".to_string()
                } else {
                    installed_clis.join(", ")
                };
                let daemon_disp = if bundle.daemon.alive {
                    if let Some(ref info) = bundle.daemon.info {
                        format!("运行中 (PID {}, {})", info.pid, info.url)
                    } else {
                        "运行中".to_string()
                    }
                } else if bundle.daemon.present {
                    "已停止（存在残余 daemon.json）".to_string()
                } else {
                    "未运行".to_string()
                };
                let mut lines = vec![
                    format!(
                        "Mangosteen v{} (Rust {}, {}/{})",
                        bundle.meta.mangosteen_version,
                        bundle.meta.bun_version,
                        bundle.meta.platform,
                        bundle.meta.arch
                    ),
                    format!("Hub Daemon: {daemon_disp}"),
                    format!(
                        "已注册项目: {} 个 · 已检测 CLI: {cli_disp}",
                        bundle.hub.project_count
                    ),
                    format!(
                        "异常退出记录: {} 次 · 近 {} 天失败运行样本: {} 条",
                        bundle.unclean_shutdown_count,
                        bundle.meta.days,
                        bundle.failed_runs.len()
                    ),
                ];
                for p in &bundle.hub.projects {
                    if let Some(ref legacy) = p.legacy_config_fields
                        && !legacy.is_empty()
                    {
                        lines.push(format!(
                            "配置提示: 项目 {} 的 .mangosteen/project.json 含已废弃字段 ({})，已忽略，保存配置后会自动清理。",
                            p.name,
                            legacy.join(", ")
                        ));
                    }
                }
                lines.push(
                    "提示：运行 mgs diagnose --bundle [路径] 可导出完整脱敏诊断包。".to_string(),
                );
                ctx.write_stdout(&format!("{}\n", lines.join("\n")));
            }
            Ok(0)
        }

        "nodes" => execute_nodes_command(ctx, parsed, as_json).await,

        "node" => execute_node_command(ctx, parsed, root, as_json, services).await,

        "desktop-feishu" => Err(MangosteenError::new(
            MangosteenErrorCode::CapabilityUnsupported,
            "desktop-feishu 独立守护模式尚未在 Rust CLI 中启用；请使用 mgs serve 运行内嵌 Feishu 通道",
        )),

        "mobile" => execute_mobile_command(ctx, parsed, as_json).await,

        _ => Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("未知命令: {command}（运行 mgs --help 查看可用命令）"),
        )),
    }
}

async fn execute_nodes_command(
    ctx: &CliContext,
    parsed: &ParsedArgs,
    as_json: bool,
) -> MangosteenResult<i32> {
    let positionals = &parsed.positionals;
    let action = positionals.first().map(String::as_str).unwrap_or("list");
    let hub_dir = &ctx.hub_dir;

    let resolve_display_hub_url = || -> (String, Option<String>) {
        if let Some(explicit) = parsed
            .flag_str("hub")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let cleaned = explicit.trim_end_matches('/').to_string();
            let warning = Url::parse(&cleaned)
                .ok()
                .and_then(|u| u.host_str().map(ToString::to_string))
                .filter(|h| is_loopback_bind(h))
                .map(|_| {
                    "注意：指定的 --hub 为本机回环地址，仅限同机测试；跨设备请提供局域网/Tailscale 可达地址。".to_string()
                });
            return (cleaned, warning);
        }
        if let Some(daemon) = read_daemon_info_in_hub(hub_dir) {
            if let Some(lan) = lan_url_for(&daemon.hostname, daemon.port) {
                return (lan, None);
            }
            if is_loopback_bind(&daemon.hostname) {
                let suggested = lan_url_for("0.0.0.0", daemon.port)
                    .unwrap_or_else(|| format!("http://<hub-lan-ip>:{}", daemon.port));
                return (
                    suggested,
                    Some(format!(
                        "注意：当前 Hub 仅监听本机回环地址 ({})，远端设备无法直连；请先运行 mgs service install --host 0.0.0.0（或 mgs serve --host 0.0.0.0）监听局域网，或通过 --hub <可达地址> 指定地址。",
                        daemon.url
                    )),
                );
            }
            return (daemon.url, None);
        }
        (
            "http://<hub-lan-ip>:4318".to_string(),
            Some("提示：尚未检测到运行中的局域网 Hub；请先在主控机运行 mgs service install --host 0.0.0.0，并将 <hub-lan-ip> 替换为实际局域网地址（或使用 --hub <url>）。".to_string()),
        )
    };

    let try_call_running_hub = |method: ReqwestMethod, pathname: String, body: Option<Value>| {
        let hub_dir = hub_dir.clone();
        async move {
            let Some(daemon) = read_daemon_info_in_hub(&hub_dir) else {
                return Ok::<Option<Value>, MangosteenError>(None);
            };
            if !is_daemon_healthy(&daemon, &hub_dir).await {
                return Ok(None);
            }
            let res = request_local_hub_json(
                &daemon.hostname,
                daemon.port,
                method,
                &pathname,
                &hub_dir,
                body.as_ref(),
                Duration::from_secs(5),
            )
            .await
            .map_err(|err| {
                MangosteenError::new(MangosteenErrorCode::ExecutionFailed, err.message)
            })?;
            Ok(Some(res))
        }
    };

    match action {
        "list" => {
            let nodes = list_registered_nodes(Some(hub_dir))?;
            if as_json {
                let items: Vec<Value> = nodes
                    .iter()
                    .map(|n| {
                        json!({
                            "id": n.id,
                            "name": n.name,
                            "createdAt": n.created_at,
                            "lastSeenAt": n.last_seen_at,
                            "lastMeta": n.last_meta,
                            "cachedProjectCount": n.cached_projects.as_ref().map(Vec::len).unwrap_or(0),
                        })
                    })
                    .collect();
                ctx.print_json(&json!({ "nodes": items }));
            } else if nodes.is_empty() {
                ctx.write_stdout(
                    "尚未注册远端执行节点（运行 mgs nodes add <id> [--name <显示名>] 创建）。\n",
                );
            } else {
                for n in &nodes {
                    let seen = match n.last_seen_at {
                        Some(ts) => DateTime::<Utc>::from_timestamp_millis(ts)
                            .map(|dt| dt.with_timezone(&Local).to_rfc3339())
                            .unwrap_or_else(|| ts.to_string()),
                        None => "从未连接".to_string(),
                    };
                    let host = n
                        .last_meta
                        .as_ref()
                        .and_then(|m| m.hostname.as_deref())
                        .map(|h| format!(" ({h})"))
                        .unwrap_or_default();
                    let cached = n.cached_projects.as_ref().map(Vec::len).unwrap_or(0);
                    ctx.write_stdout(&format!(
                        "- {}  {}{host}  项目缓存: {cached}  最后活跃: {seen}\n",
                        n.id, n.name
                    ));
                }
            }
            Ok(0)
        }

        "add" => {
            let Some(id) = positionals
                .get(1)
                .map(String::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "用法: mgs nodes add <id> [--name <显示名>] [--hub <url>]",
                ));
            };
            let name = parsed.flag_str("name");
            let live_res = try_call_running_hub(
                ReqwestMethod::POST,
                "/api/hub/nodes".to_string(),
                Some(json!({ "id": id, "name": name })),
            )
            .await?;

            let (node_id, node_name, created_at, token) = if let Some(ref lr) = live_res
                && let Some(node_obj) = lr.get("node").and_then(Value::as_object)
            {
                (
                    node_obj
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .to_string(),
                    node_obj
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .to_string(),
                    node_obj
                        .get("createdAt")
                        .and_then(Value::as_i64)
                        .unwrap_or_else(now_ms),
                    lr.get("token")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                )
            } else {
                let created = create_registered_node(id, name, Some(hub_dir))?;
                (
                    created.node.id,
                    created.node.name,
                    created.node.created_at,
                    created.token,
                )
            };

            let (hub_url, warning) = resolve_display_hub_url();
            let connect_cmd = format!("mgs node connect {hub_url} --id {node_id} --token {token}");
            if as_json {
                let mut payload = json!({
                    "node": { "id": node_id, "name": node_name, "createdAt": created_at },
                    "token": token,
                    "connectCommand": connect_cmd,
                });
                if let Some(ref w) = warning
                    && let Some(map) = payload.as_object_mut()
                {
                    map.insert("warning".to_string(), json!(w));
                }
                ctx.print_json(&payload);
            } else {
                let mut lines = vec![format!("已注册远端执行节点：{node_name} ({node_id})")];
                if let Some(ref w) = warning {
                    lines.push(String::new());
                    lines.push(w.clone());
                }
                lines.push(String::new());
                lines
                    .push("请在目标设备（如 Windows WSL）上执行以下命令接入主控 Hub：".to_string());
                lines.push(format!("  {connect_cmd}"));
                lines.push(String::new());
                lines.push("如需开机自启，可加 --save-only 保存配置后运行：".to_string());
                lines.push("  mgs node install".to_string());
                lines.push(String::new());
                lines.push(format!(
                    "提示：此令牌仅展示一次，如需重置请运行 mgs nodes rotate-token {node_id}"
                ));
                ctx.write_stdout(&format!("{}\n", lines.join("\n")));
            }
            Ok(0)
        }

        "rotate-token" => {
            let Some(id) = positionals
                .get(1)
                .map(String::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "用法: mgs nodes rotate-token <id> [--hub <url>]",
                ));
            };
            let live_res = try_call_running_hub(
                ReqwestMethod::POST,
                format!("/api/hub/nodes/{}/rotate-token", encode_uri_component(id)),
                None,
            )
            .await?;

            let revoked_live = live_res.is_some();
            let (node_id, node_name, token) = if let Some(ref lr) = live_res
                && let Some(node_obj) = lr.get("node").and_then(Value::as_object)
            {
                (
                    node_obj
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .to_string(),
                    node_obj
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .to_string(),
                    lr.get("token")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                )
            } else {
                let rotated = rotate_registered_node_token(id, Some(hub_dir))?;
                (rotated.node.id, rotated.node.name, rotated.token)
            };

            let (hub_url, warning) = resolve_display_hub_url();
            let connect_cmd = format!("mgs node connect {hub_url} --id {node_id} --token {token}");
            if as_json {
                let mut payload = json!({
                    "node": { "id": node_id, "name": node_name },
                    "token": token,
                    "connectCommand": connect_cmd,
                    "revokedLiveSession": revoked_live,
                });
                if let Some(ref w) = warning
                    && let Some(map) = payload.as_object_mut()
                {
                    map.insert("warning".to_string(), json!(w));
                }
                ctx.print_json(&payload);
            } else {
                let mut lines = vec![format!(
                    "已为节点 {node_name} ({node_id}) 轮换访问令牌{}：",
                    if revoked_live {
                        "并断开旧连接"
                    } else {
                        ""
                    }
                )];
                if let Some(ref w) = warning {
                    lines.push(String::new());
                    lines.push(w.clone());
                }
                lines.push(format!("  {connect_cmd}"));
                ctx.write_stdout(&format!("{}\n", lines.join("\n")));
            }
            Ok(0)
        }

        "remove" | "rm" => {
            let Some(id) = positionals
                .get(1)
                .map(String::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "用法: mgs nodes remove <id>",
                ));
            };
            let live_res = try_call_running_hub(
                ReqwestMethod::DELETE,
                format!("/api/hub/nodes/{}", encode_uri_component(id)),
                None,
            )
            .await?;
            let revoked_live = live_res.is_some();
            if !revoked_live {
                remove_registered_node(id, Some(hub_dir))?;
            }
            if as_json {
                ctx.print_json(&json!({
                    "ok": true,
                    "removed": id,
                    "revokedLiveSession": revoked_live,
                }));
            } else {
                ctx.write_stdout(&format!(
                    "已移除远端节点：{id}{}\n",
                    if revoked_live {
                        "（已断开在线会话）"
                    } else {
                        ""
                    }
                ));
            }
            Ok(0)
        }

        _ => Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "用法: mgs nodes list | add <id> [--name <显示名>] | rotate-token <id> | remove <id>",
        )),
    }
}

async fn execute_node_command(
    ctx: &CliContext,
    parsed: &ParsedArgs,
    root: &Path,
    as_json: bool,
    services: &dyn CliServices,
) -> MangosteenResult<i32> {
    let positionals = &parsed.positionals;
    let flags = &parsed.flags;
    let node_usage = "用法: mgs node connect <hubUrl> --id <id> --token <token> [--save-only] | run | export enable [--allow-insecure-lan] | disable | status | status | install [--no-linger] | start | stop | restart | uninstall";
    let Some(action) = positionals.first().map(String::as_str) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            node_usage,
        ));
    };

    if action == "connect" {
        let hub_url = positionals.get(1).map(String::as_str).unwrap_or("");
        let node_id = parsed.flag_str("id").unwrap_or("");
        let token = parsed.flag_str("token").unwrap_or("");
        if hub_url.is_empty() || node_id.is_empty() || token.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "用法: mgs node connect <hubUrl> --id <id> --token <token> [--save-only]",
            ));
        }
        if parsed.flag_bool("save-only") {
            let saved = write_node_client_config(hub_url, node_id, token, Some(&ctx.hub_dir))?;
            if as_json {
                ctx.print_json(&json!({
                    "saved": true,
                    "hubUrl": saved.hub_url,
                    "nodeId": saved.node_id,
                }));
            } else {
                ctx.write_stdout(&format!(
                    "已保存节点配置 ({} → {})；运行 mgs node run、mgs node install 或 mgs node export enable 启动。\n",
                    saved.node_id, saved.hub_url
                ));
            }
            return Ok(0);
        }

        let hub_dir = ctx.hub_dir.clone();
        let lease = acquire_runtime_lease(Some(&hub_dir), RuntimeLeaseOptions::default()).await?;
        let run_res = async {
            let runtime_id = ensure_runtime_id(Some(&hub_dir))?;
            let saved = write_node_client_config(hub_url, node_id, token, Some(&hub_dir))?;
            run_standalone_node_runtime(
                ctx,
                &hub_dir,
                root,
                &runtime_id,
                &saved.hub_url,
                &saved.node_id,
                &saved.token,
                as_json,
            )
            .await
        }
        .await;
        lease.release();
        run_res?;
        return Ok(0);
    }

    if action == "run" {
        let hub_dir = ctx.hub_dir.clone();
        let lease = acquire_runtime_lease(Some(&hub_dir), RuntimeLeaseOptions::default()).await?;
        let run_res = async {
            let Some(saved) = read_node_client_config(Some(&hub_dir))? else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NotInitialized,
                    "尚未配置节点连接信息；请先运行 mgs node connect <hubUrl> --id <id> --token <token>",
                ));
            };
            let runtime_id = ensure_runtime_id(Some(&hub_dir))?;
            run_standalone_node_runtime(
                ctx,
                &hub_dir,
                root,
                &runtime_id,
                &saved.hub_url,
                &saved.node_id,
                &saved.token,
                as_json,
            )
            .await
        }
        .await;
        lease.release();
        run_res?;
        return Ok(0);
    }

    if action == "export" {
        let export_usage =
            "用法: mgs node export enable [--allow-insecure-lan] | disable | status [--json]";
        let sub_action = positionals.get(1).map(String::as_str).unwrap_or("");
        if !matches!(sub_action, "enable" | "disable" | "status") || positionals.len() != 2 {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                export_usage,
            ));
        }
        for flag in flags.keys() {
            let allowed = flag == "json"
                || flag == "root"
                || flag == "hub-dir"
                || (sub_action == "enable" && flag == "allow-insecure-lan");
            if !allowed {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("未知节点共享参数: --{flag}"),
                ));
            }
        }
        let allow_insecure = match flags.get("allow-insecure-lan") {
            None => false,
            Some(FlagValue::Bool(true)) => true,
            Some(_) => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "--allow-insecure-lan 不接受参数值",
                ));
            }
        };

        let hub_dir = &ctx.hub_dir;

        if sub_action == "enable" {
            let Some(client) = read_node_client_config(Some(hub_dir))? else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::NotInitialized,
                    "尚未配置节点连接信息 (node_client.json)；请先运行 mgs node connect <hubUrl> --id <id> --token <token> --save-only",
                ));
            };
            let export_candidate = NodeExportConfig {
                schema_version: 1,
                hub_url: client.hub_url.clone(),
                node_id: client.node_id.clone(),
            };
            let client_like = NodeClientConfigLike {
                hub_url: client.hub_url.clone(),
                node_id: client.node_id.clone(),
                token: Some(client.token.clone()),
            };
            if let NodeExportValidationResult::Err { message, .. } =
                validate_node_export_against_client(&export_candidate, Some(&client_like))
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    message,
                ));
            }

            let mut warning: Option<String> = None;
            if is_insecure_non_loopback_url(&client.hub_url) {
                let warn_msg = format!(
                    "警告：共享目标 {} 使用明文 HTTP/WS 指向非回环地址，Bearer 令牌和任务数据可能暴露在局域网中。建议改用 SSH 本地端口转发（例如 ssh -N -L 127.0.0.1:14318:<目标>:4318 <host> 后配置 http://127.0.0.1:14318）或 WireGuard/HTTPS。",
                    client.hub_url
                );
                if !allow_insecure {
                    let mut details = Map::new();
                    details.insert("insecureUrl".to_string(), json!(true));
                    details.insert("hubUrl".to_string(), json!(client.hub_url));
                    return Err(MangosteenError::with_details(
                        MangosteenErrorCode::InvalidInput,
                        format!(
                            "{warn_msg} 如确认网络已受信任且仍需继续，请显式传入 --allow-insecure-lan。"
                        ),
                        details,
                    ));
                }
                warning = Some(warn_msg);
            }

            let saved = write_node_export_config(
                &NodeExportConfigInput {
                    hub_url: client.hub_url.clone(),
                    node_id: client.node_id.clone(),
                },
                Some(hub_dir),
            )
            .await?;

            let reload = call_local_hub_node_export(
                ReqwestMethod::POST,
                "/api/hub/node-export/reload",
                hub_dir,
            )
            .await;

            match reload {
                LocalHubExportCallResult::Ok(st) => {
                    let node_id = st.node_id.unwrap_or(saved.node_id);
                    let hub_url = st.hub_url.unwrap_or(saved.hub_url);
                    let mut payload = json!({
                        "enabled": st.enabled,
                        "connected": st.connected,
                        "nodeId": node_id,
                        "hubUrl": hub_url,
                        "error": st.error,
                        "reloaded": true,
                        "serviceReachable": true,
                    });
                    if let Some(ref w) = warning
                        && let Some(map) = payload.as_object_mut()
                    {
                        map.insert("warning".to_string(), json!(w));
                    }
                    if as_json {
                        ctx.print_json(&payload);
                    } else {
                        let mut lines = Vec::new();
                        if let Some(ref w) = warning {
                            lines.push(w.clone());
                        }
                        lines.push(format!("已启用出站节点共享：{node_id} → {hub_url}"));
                        if st.connected {
                            lines.push("  状态：已通知本机服务重新加载并连接上游 Hub".to_string());
                        } else if let Some(ref err) = st.error {
                            lines.push(format!(
                                "  状态：已通知本机服务重新加载（当前未连接：{err}）"
                            ));
                        } else {
                            lines.push(
                                "  状态：已通知本机服务重新加载（等待连接上游 Hub）".to_string(),
                            );
                        }
                        ctx.write_stdout(&format!("{}\n", lines.join("\n")));
                    }
                }
                LocalHubExportCallResult::Error(err) => {
                    let note = "配置已写入，但通知运行中的本机服务重新加载失败，将在本机服务下次启动或重启后生效";
                    let mut payload = json!({
                        "enabled": true,
                        "connected": false,
                        "nodeId": saved.node_id,
                        "hubUrl": saved.hub_url,
                        "error": err,
                        "reloaded": false,
                        "serviceReachable": true,
                        "note": note,
                    });
                    if let Some(ref w) = warning
                        && let Some(map) = payload.as_object_mut()
                    {
                        map.insert("warning".to_string(), json!(w));
                    }
                    if as_json {
                        ctx.print_json(&payload);
                    } else {
                        let mut lines = Vec::new();
                        if let Some(ref w) = warning {
                            lines.push(w.clone());
                        }
                        lines.push(format!(
                            "已启用出站节点共享：{} → {}",
                            saved.node_id, saved.hub_url
                        ));
                        lines.push(format!("  {note}（{err}）"));
                        ctx.write_stdout(&format!("{}\n", lines.join("\n")));
                    }
                }
                LocalHubExportCallResult::Unreachable => {
                    let note = "配置已写入，将在本机服务下次启动时生效";
                    let mut payload = json!({
                        "enabled": true,
                        "connected": false,
                        "nodeId": saved.node_id,
                        "hubUrl": saved.hub_url,
                        "error": null,
                        "reloaded": false,
                        "serviceReachable": false,
                        "note": note,
                    });
                    if let Some(ref w) = warning
                        && let Some(map) = payload.as_object_mut()
                    {
                        map.insert("warning".to_string(), json!(w));
                    }
                    if as_json {
                        ctx.print_json(&payload);
                    } else {
                        let mut lines = Vec::new();
                        if let Some(ref w) = warning {
                            lines.push(w.clone());
                        }
                        lines.push(format!(
                            "已启用出站节点共享：{} → {}",
                            saved.node_id, saved.hub_url
                        ));
                        lines.push(format!("  {note}"));
                        ctx.write_stdout(&format!("{}\n", lines.join("\n")));
                    }
                }
            }
            return Ok(0);
        }

        if sub_action == "disable" {
            let removed = remove_node_export_config(Some(hub_dir)).await?.removed;
            let reload = call_local_hub_node_export(
                ReqwestMethod::POST,
                "/api/hub/node-export/reload",
                hub_dir,
            )
            .await;

            match reload {
                LocalHubExportCallResult::Ok(st) => {
                    if as_json {
                        ctx.print_json(&json!({
                            "enabled": st.enabled,
                            "connected": st.connected,
                            "nodeId": st.node_id,
                            "hubUrl": st.hub_url,
                            "error": st.error,
                            "removed": removed,
                            "reloaded": true,
                            "serviceReachable": true,
                        }));
                    } else if removed {
                        ctx.write_stdout("已停用出站节点共享并通知本机服务断开上游连接。\n");
                    } else {
                        ctx.write_stdout("出站节点共享本就未启用（已通知本机服务确认断开）。\n");
                    }
                }
                LocalHubExportCallResult::Error(err) => {
                    let note =
                        "授权配置已移除，但通知运行中的本机服务重新加载失败；请重启本机服务以生效";
                    if as_json {
                        ctx.print_json(&json!({
                            "enabled": false,
                            "connected": false,
                            "nodeId": null,
                            "hubUrl": null,
                            "error": err,
                            "removed": removed,
                            "reloaded": false,
                            "serviceReachable": true,
                            "note": note,
                        }));
                    } else {
                        ctx.write_stdout(&format!("已停用出站节点共享（{note}：{err}）。\n"));
                    }
                }
                LocalHubExportCallResult::Unreachable => {
                    let note = "本机服务不可达，已离线停用；将在本机服务下次启动时生效";
                    if as_json {
                        ctx.print_json(&json!({
                            "enabled": false,
                            "connected": false,
                            "nodeId": null,
                            "hubUrl": null,
                            "error": null,
                            "removed": removed,
                            "reloaded": false,
                            "serviceReachable": false,
                            "note": note,
                        }));
                    } else {
                        ctx.write_stdout(&format!(
                            "已停用出站节点共享（{}）。\n  {note}\n",
                            if removed {
                                "已移除授权配置"
                            } else {
                                "授权配置原本不存在"
                            }
                        ));
                    }
                }
            }
            return Ok(0);
        }

        // sub_action == "status"
        let live =
            call_local_hub_node_export(ReqwestMethod::GET, "/api/hub/node-export", hub_dir).await;
        if let LocalHubExportCallResult::Ok(st) = live {
            if as_json {
                ctx.print_json(&json!({
                    "enabled": st.enabled,
                    "connected": st.connected,
                    "nodeId": st.node_id,
                    "hubUrl": st.hub_url,
                    "error": st.error,
                    "serviceReachable": true,
                }));
            } else {
                let state_label = if !st.enabled {
                    "未启用"
                } else if st.connected {
                    "已连接"
                } else {
                    "已启用（未连接）"
                };
                let mut lines = vec![format!("出站节点共享状态：{state_label}")];
                if st.node_id.is_some() || st.hub_url.is_some() {
                    lines.push(format!(
                        "  共享目标：{} → {}",
                        st.node_id.as_deref().unwrap_or("-"),
                        st.hub_url.as_deref().unwrap_or("-")
                    ));
                }
                if let Some(ref err) = st.error {
                    lines.push(format!("  错误：{err}"));
                }
                ctx.write_stdout(&format!("{}\n", lines.join("\n")));
            }
            return Ok(0);
        }

        let (cfg, corrupt_err) = match read_node_export_config(Some(hub_dir)) {
            Ok(c) => (c, None),
            Err(err) => (None, Some(err.message)),
        };
        let (service_reachable, offline_error) = match live {
            LocalHubExportCallResult::Error(err) => (true, err),
            _ => (
                false,
                match corrupt_err {
                    Some(c) => format!("服务不可达；{c}"),
                    None => "服务不可达".to_string(),
                },
            ),
        };
        let enabled = cfg.is_some();
        let node_id = cfg.as_ref().map(|c| c.node_id.clone());
        let hub_url = cfg.as_ref().map(|c| c.hub_url.clone());

        if as_json {
            ctx.print_json(&json!({
                "enabled": enabled,
                "connected": false,
                "nodeId": node_id,
                "hubUrl": hub_url,
                "error": offline_error,
                "serviceReachable": service_reachable,
            }));
        } else {
            let mut lines = vec![if service_reachable {
                "出站节点共享状态：查询失败（未确认连接）".to_string()
            } else {
                "出站节点共享状态：服务不可达（未连接）".to_string()
            }];
            if enabled && let (Some(nid), Some(hurl)) = (node_id.as_deref(), hub_url.as_deref()) {
                lines.push(format!(
                    "  已配置目标：{nid} → {hurl}（服务未运行，未建立连接）"
                ));
            } else {
                lines.push("  授权配置：未启用".to_string());
            }
            lines.push(format!("  错误：{offline_error}"));
            ctx.write_stdout(&format!("{}\n", lines.join("\n")));
        }
        return Ok(0);
    }

    if let Some(svc_action) = NodeServiceAction::parse(action) {
        if positionals.len() != 1 {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                node_usage,
            ));
        }
        for flag in flags.keys() {
            let allowed = flag == "json"
                || flag == "root"
                || flag == "hub-dir"
                || (svc_action == NodeServiceAction::Install
                    && matches!(flag.as_str(), "no-linger" | "clear-proxy"));
            if !allowed {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("未知节点服务参数: --{flag}"),
                ));
            }
        }
        let no_linger = match flags.get("no-linger") {
            None => false,
            Some(FlagValue::Bool(true)) => true,
            Some(_) => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "--no-linger 不接受参数值",
                ));
            }
        };
        let clear_proxy = match flags.get("clear-proxy") {
            None => false,
            Some(FlagValue::Bool(true)) => true,
            Some(_) => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "--clear-proxy 不接受参数值",
                ));
            }
        };
        let ctrl_opts = if svc_action == NodeServiceAction::Install {
            NodeServiceControlOptions {
                no_linger,
                clear_proxy,
            }
        } else {
            NodeServiceControlOptions::default()
        };
        let res = services.control_node_service(svc_action, ctrl_opts).await?;
        if as_json {
            ctx.print_json(&res);
        } else if !res.installed {
            if svc_action == NodeServiceAction::Uninstall {
                ctx.write_stdout("Mangosteen 节点用户服务已卸载。\n");
            } else {
                let suffix = match (res.node_id.as_deref(), res.hub_url.as_deref()) {
                    (Some(nid), Some(hurl)) => {
                        format!("（已保存配置: {nid} → {hurl}，运行 mgs node install 安装自启）")
                    }
                    _ => "（请先运行 mgs node connect）".to_string(),
                };
                ctx.write_stdout(&format!("Mangosteen 节点用户服务未安装{suffix}。\n"));
            }
        } else {
            let mut lines = vec![format!(
                "Mangosteen 节点服务状态：{} ({}, {})",
                if res.active { "运行中" } else { "已停止" },
                res.id.as_deref().unwrap_or(""),
                res.manager.map(|m| m.as_str()).unwrap_or("")
            )];
            if let (Some(nid), Some(hurl)) = (res.node_id.as_deref(), res.hub_url.as_deref()) {
                lines.push(format!("  节点标识：{nid} → {hurl}"));
            }
            lines.extend(format_linger_status_lines(
                res.linger,
                res.linger_warning.as_deref(),
            ));
            ctx.write_stdout(&format!("{}\n", lines.join("\n")));
        }
        return Ok(0);
    }

    Err(MangosteenError::new(
        MangosteenErrorCode::InvalidInput,
        node_usage,
    ))
}

/// Runs a headless standalone Mangosteen Node runtime (`mgs node connect` / `mgs node run`),
/// wiring `HubExecutor`, `PreviewManager`, `TerminalManager`, `HubApiHandler(RuntimeRole::Node)`,
/// `ProjectWatchers`, `PrWatcher`, and `attach_node_transport` until `SIGINT`/`SIGTERM`.
#[allow(clippy::too_many_arguments)]
async fn run_standalone_node_runtime(
    ctx: &CliContext,
    hub_dir: &Path,
    default_root: &Path,
    runtime_id: &str,
    hub_url: &str,
    node_id: &str,
    token: &str,
    as_json: bool,
) -> MangosteenResult<()> {
    let hub_dir_buf = hub_dir.to_path_buf();
    let default_root_buf = default_root.to_path_buf();

    let executor = HubExecutor::new(HubExecutorOptions::default());
    let hub_dir_roots = hub_dir_buf.clone();
    let get_managed_roots: Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync> = Arc::new(move || {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for p in read_hub_config_in_hub(&hub_dir_roots).projects {
            let pb = PathBuf::from(p.root);
            if seen.insert(pb.clone()) {
                out.push(pb);
            }
        }
        out
    });

    let hub_dir_bus = hub_dir_buf.clone();
    let hub_dir_gen = hub_dir_buf.clone();
    let event_bus = RuntimeEventBus::new(RuntimeEventBusOptions {
        resolve_project_id_by_root: Some(Arc::new(move |r: &str| {
            find_hub_project_id_by_root_in_hub(&hub_dir_bus, r)
        })),
        is_general_workspace_root: Some(Arc::new(move |r: &str| {
            is_general_workspace_path_in_hub(&hub_dir_gen, Path::new(r))
        })),
        ..Default::default()
    });

    let bus_pub = event_bus.clone();
    let publish_local_event: Arc<dyn Fn(Value) + Send + Sync> = Arc::new(move |mut ev: Value| {
        if ev.get("type").and_then(Value::as_str) == Some("elicitation.pending")
            && ev.get("root").is_none()
            && let Some(item_root) = ev
                .get("item")
                .and_then(|i| i.get("root"))
                .and_then(Value::as_str)
                .map(ToString::to_string)
            && let Some(obj) = ev.as_object_mut()
        {
            obj.insert("root".to_string(), json!(item_root));
        }
        bus_pub.publish(ev, RuntimeEventSource::Local);
    });

    let managed_roots = get_managed_roots();
    executor.recover_orphaned_runs(&managed_roots).await;
    executor.start_background_sweep(Arc::clone(&get_managed_roots));

    let pub_exec = Arc::clone(&publish_local_event);
    let unsub_executor = executor.subscribe(Arc::new(move |ev| {
        pub_exec(ev.clone());
    }));

    let pub_watch = Arc::clone(&publish_local_event);
    let watchers = Arc::new(create_project_watchers(
        Arc::new(move |ev| {
            if let Ok(val) = serde_json::to_value(&ev) {
                pub_watch(val);
            }
        }),
        None,
    ));
    for r in &managed_roots {
        watchers.ensure_watcher_for(&r.to_string_lossy());
    }

    let pub_prev = Arc::clone(&publish_local_event);
    let preview_manager = Arc::new(PreviewManager::new(PreviewManagerOptions {
        on_change: Some(Arc::new(move |info| {
            pub_prev(json!({
                "type": "task.updated",
                "reason": "preview.updated",
                "root": info.project_root,
                "taskId": info.task_id,
                "previewState": info.state,
                "previewPort": info.port,
                "at": now_ms(),
            }));
        })),
        ..Default::default()
    }));

    let terminal_manager = Arc::new(TerminalManager::new());

    let watchers_ens = Arc::clone(&watchers);
    let ensure_watcher_for: Arc<dyn Fn(&Path) + Send + Sync> = Arc::new(move |p: &Path| {
        watchers_ens.ensure_watcher_for(&p.to_string_lossy());
    });
    let watchers_cls = Arc::clone(&watchers);
    let close_watcher_for: Arc<dyn Fn(&Path) + Send + Sync> = Arc::new(move |p: &Path| {
        watchers_cls.close_watcher_for(&p.to_string_lossy());
    });
    let prev_stop = Arc::clone(&preview_manager);
    let term_stop = Arc::clone(&terminal_manager);
    let stop_project_previews: Arc<dyn Fn(&Path) + Send + Sync> = Arc::new(move |p: &Path| {
        prev_stop.stop_project_previews(p);
        let _ = term_stop.close_by_project(p);
    });

    let project_api_ctx = ProjectApiContext::new(ProjectApiDeps {
        executor: executor.clone(),
        preview_manager: Arc::clone(&preview_manager),
        terminal_manager: Some(Arc::clone(&terminal_manager)),
        broadcast_ui: Arc::clone(&publish_local_event),
        ensure_watcher_for: Some(Arc::clone(&ensure_watcher_for)),
        github_deps: None,
        hub_dir: hub_dir_buf.clone(),
    });

    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let shutdown_tx_slot = Arc::new(std::sync::Mutex::new(Some(shutdown_tx)));
    let shutdown_tx_api = Arc::clone(&shutdown_tx_slot);

    let capabilities = build_runtime_capabilities(Some(&RuntimeCapabilitiesOptions {
        scope_local: true,
        attached_runtime: Some(false),
        automations: false,
    }));

    let node_api = HubApiHandler::new(HubApiDeps {
        default_root: default_root_buf,
        hub_dir: hub_dir_buf.clone(),
        hub_mode: true,
        runtime_role: RuntimeRole::Node,
        attached_mode: false,
        runtime_id: Some(runtime_id.to_string()),
        instance_nonce: None,
        capabilities: Some(capabilities.clone()),
        automations: None,
        feishu: None,
        node_tunnel: None,
        remote_preview_proxy: None,
        get_node_export_status: None,
        reload_node_export: None,
        get_bind_target: None,
        shutdown_self: Some(Arc::new(move || {
            if let Some(tx) = shutdown_tx_api
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = tx.send(());
            }
        })),
        executor: executor.clone(),
        project_api_ctx,
        broadcast_ui: Arc::clone(&publish_local_event),
        ensure_watcher_for,
        close_watcher_for: Some(close_watcher_for),
        stop_project_previews: Some(stop_project_previews),
        on_disable_remote_terminal: None,
    })?;

    let http_dispatcher: Arc<dyn NodeLocalHttpDispatcher> =
        FnHttpDispatcher::new(move |req, req_ctx| {
            let api = node_api.clone();
            Box::pin(async move {
                let method =
                    AxumMethod::from_bytes(req.method.as_bytes()).unwrap_or(AxumMethod::GET);
                let url = Url::parse(&format!("http://127.0.0.1{}", req.path))
                    .unwrap_or_else(|_| Url::parse("http://127.0.0.1/").expect("valid url"));
                let mut hmap = HeaderMap::new();
                for (k, v) in &req.headers {
                    if let (Ok(name), Ok(val)) = (
                        axum::http::HeaderName::from_bytes(k.as_bytes()),
                        HeaderValue::from_str(v),
                    ) {
                        hmap.append(name, val);
                    }
                }
                let body_bytes = match req.body {
                    TunnelHttpBody::Empty => Vec::new(),
                    TunnelHttpBody::Bytes(b) => b,
                    TunnelHttpBody::Stream(mut rx) => {
                        let mut out = Vec::new();
                        while let Some(chunk) = rx.recv().await {
                            if let Ok(c) = chunk {
                                out.extend_from_slice(&c);
                            }
                        }
                        out
                    }
                };
                let resp = match api
                    .handle(
                        &method,
                        &url,
                        &hmap,
                        &body_bytes,
                        ProjectApiRequestContext {
                            is_local: req_ctx.is_local,
                        },
                    )
                    .await
                {
                    Ok(r) => r,
                    Err(err) => error_response(&err),
                };
                let status = resp.status().as_u16();
                let resp_headers: Vec<(String, String)> = resp
                    .headers()
                    .iter()
                    .filter_map(|(k, v)| {
                        v.to_str()
                            .ok()
                            .map(|val| (k.as_str().to_string(), val.to_string()))
                    })
                    .collect();
                let resp_body = axum::body::to_bytes(resp.into_body(), MAX_NODE_HTTP_BODY_BYTES)
                    .await
                    .map(|b| b.to_vec())
                    .unwrap_or_default();
                Ok(TunnelHttpResponse::from_bytes(
                    status,
                    resp_headers,
                    resp_body,
                ))
            })
        });

    let hub_dir_snap = hub_dir_buf.clone();
    let exec_snap = executor.clone();
    let runtime_id_snap = runtime_id.to_string();
    let caps_snap = capabilities.clone();
    let get_snapshot = Arc::new(move || {
        let cfg = read_hub_config_in_hub(&hub_dir_snap);
        let registered_project_id_by_root: HashMap<String, String> = cfg
            .projects
            .iter()
            .map(|p| (p.root.clone(), p.id.clone()))
            .collect();
        let raw_active_runs = exec_snap.list_active_runs(None);
        let mut run_count_by_root: HashMap<String, u64> = HashMap::new();
        for run in &raw_active_runs {
            *run_count_by_root.entry(run.root.clone()).or_insert(0) += 1;
        }
        let telemetry = summarize_telemetry(None);
        let mut projects = Vec::new();
        for entry in &cfg.projects {
            let root_path = PathBuf::from(&entry.root);
            let snap = build_local_project_snapshot(&root_path, &exec_snap).ok();
            projects.push(NodeProjectSnapshot {
                id: entry.id.clone(),
                name: entry.name.clone(),
                root: entry.root.clone(),
                pinned: entry.pinned,
                initialized: snap.as_ref().is_some_and(|s| s.initialized),
                is_git_repo: root_path.join(".git").exists(),
                open_count: snap.as_ref().map(|s| s.open_count as u64).unwrap_or(0),
                attention_count: snap.as_ref().map(|s| s.attention_count as u64).unwrap_or(0),
                running_count: run_count_by_root.get(&entry.root).copied().unwrap_or(0),
                open_tasks: snap.and_then(|s| s.open_tasks),
            });
        }
        let active_runs: Vec<NodeLiveRunSnapshot> = raw_active_runs
            .into_iter()
            .filter_map(|run| {
                let project_id = registered_project_id_by_root.get(&run.root)?.clone();
                if is_general_workspace_path_in_hub(&hub_dir_snap, Path::new(&run.root)) {
                    return None;
                }
                let action = match run.action {
                    AgentAction::Turn => "turn",
                    AgentAction::Plan => "plan",
                    AgentAction::Heal => "heal",
                    AgentAction::Review => "review",
                    AgentAction::Ask => "ask",
                    AgentAction::Summarize => "summarize",
                }
                .to_string();
                let status = match run.status {
                    RunStatus::Running => NodeLiveRunStatus::Running,
                    RunStatus::Succeeded => NodeLiveRunStatus::Succeeded,
                    RunStatus::Failed => NodeLiveRunStatus::Failed,
                    RunStatus::Cancelled => NodeLiveRunStatus::Cancelled,
                };
                let capabilities = run.capabilities.map(|c| NodeLiveRunCapabilities {
                    steer_mode: c.steer_mode,
                    token_streaming: c.token_streaming,
                    native_resume: c.native_resume,
                });
                Some(NodeLiveRunSnapshot {
                    id: run.id,
                    task_id: run.task_id,
                    root: run.root,
                    project_id: Some(project_id),
                    action,
                    harness: run.harness,
                    model: run.model,
                    effective_model: run.effective_model,
                    model_fallback: run.model_fallback,
                    reasoning_effort: run.reasoning_effort,
                    status,
                    started_at: run.started_at,
                    ended_at: run.ended_at,
                    exit_code: run.exit_code,
                    duration_ms: run.duration_ms,
                    capabilities,
                    waiting_elicitation_count: run.waiting_elicitation_count as u64,
                })
            })
            .collect();
        let pending_elicitations = exec_snap
            .list_pending_elicitations(None)
            .into_iter()
            .filter_map(|mut item| {
                let project_id = registered_project_id_by_root.get(&item.root)?.clone();
                if is_general_workspace_path_in_hub(&hub_dir_snap, Path::new(&item.root)) {
                    return None;
                }
                item.project_id = Some(project_id);
                Some(item)
            })
            .collect();

        NodeRuntimeSnapshot {
            runtime_id: Some(runtime_id_snap.clone()),
            protocol_version: Some(RUNTIME_PROTOCOL_VERSION),
            capabilities: Some(caps_snap.clone()),
            projects,
            harnesses: exec_snap.get_harnesses_snapshot(),
            active_runs,
            pending_elicitations,
            active_cooldowns: telemetry.active_cooldowns,
            pool_cooldowns: telemetry.pool_cooldowns,
            model_visibility: cfg.model_visibility,
            terminal: cfg.terminal,
        }
    });

    let bus_sub = event_bus.clone();
    let hub_dir_sub = hub_dir_buf.clone();
    let subscribe_events: mgs_hub::nodes::SubscribeEventsFn = Arc::new(move |handler| {
        let hub_dir_filter = hub_dir_sub.clone();
        let filter = RuntimeEventFilter {
            source: Some(RuntimeEventSource::Local),
            predicate: Some(Arc::new(move |ev, src| {
                should_export_outbound_node_event(ev, src == RuntimeEventSource::Node, |r| {
                    is_general_workspace_path_in_hub(&hub_dir_filter, Path::new(r))
                })
            })),
            ..Default::default()
        };
        let sub = bus_sub.subscribe(
            Some(filter),
            Arc::new(move |ev, _src| {
                handler(ev.clone());
            }),
        );
        Box::new(move || sub.unsubscribe())
    });

    let ctx_cb = ctx.clone();
    let node_id_cb = node_id.to_string();
    let on_status_change = Arc::new(move |status: NodeClientStatus, detail: Option<String>| {
        if !as_json {
            let st_str = match status {
                NodeClientStatus::Connecting => "connecting",
                NodeClientStatus::Connected => "connected",
                NodeClientStatus::Reconnecting => "reconnecting",
                NodeClientStatus::AuthFailed => "auth_failed",
                NodeClientStatus::Stopped => "stopped",
            };
            let suffix = detail
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|d| format!(" — {d}"))
                .unwrap_or_default();
            ctx_cb.write_stdout(&format!(
                "[mangosteen-node:{node_id_cb}] {st_str}{suffix}\n"
            ));
        }
    });

    let meta = default_runtime_build_metadata();
    let transport = attach_node_transport(AttachNodeTransportOptions {
        hub_url: hub_url.to_string(),
        node_id: node_id.to_string(),
        token: token.to_string(),
        runtime_id: runtime_id.to_string(),
        hub_dir: Some(hub_dir_buf.clone()),
        attached_mode: false,
        preview_manager: Arc::clone(&preview_manager),
        terminal_manager: Arc::clone(&terminal_manager),
        http_dispatcher,
        get_snapshot,
        subscribe_events: Some(subscribe_events),
        version: meta.version,
        commit: if meta.commit.is_empty() {
            None
        } else {
            Some(meta.commit)
        },
        protocol_version: Some(RUNTIME_PROTOCOL_VERSION),
        capabilities: Some(capabilities),
        base_reconnect_ms: None,
        max_reconnect_ms: None,
        on_status_change: Some(on_status_change),
    });

    let pub_pr_upd = Arc::clone(&publish_local_event);
    let pub_pr_att = Arc::clone(&publish_local_event);
    let exec_pr = executor.clone();
    let prev_pr = Arc::clone(&preview_manager);
    let term_pr = Arc::clone(&terminal_manager);
    let pr_watcher = PrWatcher::new(PrWatcherOptions {
        get_roots: Arc::clone(&get_managed_roots),
        interval_ms: None,
        github_deps: None,
        is_task_busy: Some({
            let ex = executor.clone();
            Arc::new(move |r, t, opts| ex.is_task_busy(Path::new(r), t, opts))
        }),
        with_exclusive_task_lock: Some({
            let ex = executor.clone();
            Arc::new(move |r, t, msg, op| {
                let ex2 = ex.clone();
                Box::pin(async move {
                    ex2.with_exclusive_task_lock(Path::new(&r), &t, &msg, move || op)
                        .await
                })
            })
        }),
        on_task_updated: Some(Arc::new(move |r, t| {
            pub_pr_upd(json!({ "type": "task.updated", "root": r, "taskId": t }));
        })),
        on_worktree_cleaned: Some(Arc::new(move |r, t| {
            let rp = Path::new(r);
            exec_pr.evict_task_workers(rp, t, Some("pr_cleanup"));
            let _ = prev_pr.stop_preview(rp, t, mgs_hub::preview::StopPreviewReason::Cleanup);
            let _ = term_pr.close_by_task(rp, t);
        })),
        on_attention: Some(Arc::new(move |ev| {
            pub_pr_att(json!({
                "type": "task.attention",
                "root": ev.root,
                "taskId": ev.task_id,
                "kind": format!("{:?}", ev.kind),
                "title": ev.title,
                "body": ev.body,
                "at": now_ms(),
            }));
        })),
    });
    pr_watcher.start();
    executor.start_harness_discovery();

    tokio::select! {
        _ = wait_os_shutdown_signal() => {}
        _ = shutdown_rx => {}
    }

    transport.stop();
    pr_watcher.stop();
    unsub_executor();
    watchers.close_all();
    preview_manager.stop_all();
    terminal_manager.close_all();
    executor.shutdown_all().await;
    Ok(())
}
