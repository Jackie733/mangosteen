//! User-level remote execution node service management (`mgs node install|start|stop|restart|status|uninstall`).
//!
//! Supports macOS `launchd` and Linux `systemd --user` + `loginctl` linger.
//! Mirrors `src/cli/node_service.ts` with 100% parity.

use std::collections::BTreeMap;
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use mgs_core::fs::{
    AtomicWriteOptions, atomic_write_file, atomic_write_json, create_dir_all_with_mode,
};
use mgs_core::runtime_lease::RUNTIME_CONFLICT_EXIT_CODE;
use mgs_hub::nodes::node_registry::read_node_client_config;
use mgs_hub::registry::resolve_hub_dir;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::helpers::canonical_path_lossy;
use crate::linger::{
    LingerCommandResult, LingerCommandRunner, LingerProbeOptions, LingerResult, LingerStatus,
    current_process_uid, ensure_user_linger, probe_user_linger,
};
use crate::user_service_core::{
    ServiceManagerKind, current_env_map, escape_systemd_value, escape_xml,
    resolve_service_proxy_env, validate_proxy_env_map, validate_service_text,
};

pub use crate::user_service_core::escape_systemd_value as escape_node_systemd_value;

const NODE_TEXT_ERR: &str = "服务配置包含不允许的控制字符或换行符";

static LAUNCHCTL_RUNNING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"state\s*=\s*running").expect("valid regex"));
static SYSTEMCTL_ENABLED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^enabled\b").expect("valid regex"));

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeServiceAction {
    Install,
    Start,
    Stop,
    Restart,
    Status,
    Uninstall,
}

impl NodeServiceAction {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "install" => Some(Self::Install),
            "start" => Some(Self::Start),
            "stop" => Some(Self::Stop),
            "restart" => Some(Self::Restart),
            "status" => Some(Self::Status),
            "uninstall" => Some(Self::Uninstall),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeServiceInstallation {
    pub schema_version: u32,
    pub manager: ServiceManagerKind,
    pub id: String,
    pub definition_path: String,
    pub bun_path: String,
    pub cli_path: String,
    pub working_directory: String,
    pub hub_dir: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_env: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeServiceStatus {
    pub installed: bool,
    pub manager: Option<ServiceManagerKind>,
    pub id: Option<String>,
    pub active: bool,
    pub definition_path: Option<String>,
    pub hub_url: Option<String>,
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linger: Option<LingerStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linger_warning: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct NodeServiceControlOptions {
    pub no_linger: bool,
    pub clear_proxy: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeServiceCommandResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub type NodeServiceCommandFuture =
    Pin<Box<dyn Future<Output = Result<NodeServiceCommandResult, String>> + Send>>;

pub type NodeServiceCommandRunner =
    Arc<dyn Fn(String, Vec<String>) -> NodeServiceCommandFuture + Send + Sync>;

#[derive(Clone, Default)]
pub struct NodeServiceOptions {
    pub hub_dir: Option<PathBuf>,
    pub home: Option<PathBuf>,
    pub platform: Option<String>,
    pub cli_path: Option<PathBuf>,
    pub exec_path: Option<PathBuf>,
    pub uid: Option<u32>,
    pub username: Option<String>,
    pub env: Option<BTreeMap<String, String>>,
    pub run_command: Option<NodeServiceCommandRunner>,
}

fn fail<T>(message: impl Into<String>) -> MangosteenResult<T> {
    Err(MangosteenError::new(
        MangosteenErrorCode::ExecutionFailed,
        message,
    ))
}

/// Only bound auxiliary `loginctl` probes/enable calls; lifecycle `systemctl`/`launchctl`
/// operations respect the service manager's own stop timeout.
pub fn node_command_timeout_ms(cmd: &str) -> Option<u64> {
    if cmd == "loginctl" { Some(5_000) } else { None }
}

async fn exec_node_command(
    cmd: String,
    args: Vec<String>,
    env: BTreeMap<String, String>,
) -> Result<NodeServiceCommandResult, String> {
    let mut command = tokio::process::Command::new(&cmd);
    command.args(&args).env_clear().envs(&env);
    if cmd == "loginctl" {
        command.env("LC_ALL", "C");
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let timeout = node_command_timeout_ms(&cmd);
    let fut = command.output();
    let output_res = match timeout {
        Some(ms) => match tokio::time::timeout(Duration::from_millis(ms), fut).await {
            Ok(res) => res,
            Err(_) => {
                return Ok(NodeServiceCommandResult {
                    exit_code: 1,
                    stdout: String::new(),
                    stderr: format!("Command timed out after {ms}ms: {cmd}"),
                });
            }
        },
        None => fut.await,
    };
    match output_res {
        Ok(out) => Ok(NodeServiceCommandResult {
            exit_code: out.status.code().unwrap_or(1),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        }),
        Err(err) => Ok(NodeServiceCommandResult {
            exit_code: 1,
            stdout: String::new(),
            stderr: err.to_string(),
        }),
    }
}

pub fn render_node_service_definition(
    s: &NodeServiceInstallation,
    home: &str,
) -> MangosteenResult<String> {
    let log_path = Path::new(&s.hub_dir)
        .join("node_service.log")
        .to_string_lossy()
        .into_owned();
    // Fixed keys come last so a tampered record can never override HOME/PATH/MANGOSTEEN_HUB_DIR.
    let mut env_entries: Vec<(String, String)> = Vec::new();
    if let Some(ref proxy) = s.proxy_env {
        for (k, v) in proxy {
            if k != "HOME" && k != "PATH" && k != "MANGOSTEEN_HUB_DIR" {
                env_entries.push((k.clone(), v.clone()));
            }
        }
    }
    env_entries.push(("HOME".to_string(), home.to_string()));
    env_entries.push(("PATH".to_string(), s.path.clone()));
    env_entries.push(("MANGOSTEEN_HUB_DIR".to_string(), s.hub_dir.clone()));

    let node_args: Vec<String> = if s.cli_path == s.bun_path {
        vec![s.bun_path.clone(), "node".to_string(), "run".to_string()]
    } else {
        vec![
            s.bun_path.clone(),
            "run".to_string(),
            s.cli_path.clone(),
            "node".to_string(),
            "run".to_string(),
        ]
    };

    if s.manager == ServiceManagerKind::Launchd {
        let mut lines = vec![
            r#"<?xml version="1.0" encoding="UTF-8"?>"#.to_string(),
            r#"<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">"#.to_string(),
            r#"<plist version="1.0"><dict>"#.to_string(),
            format!("  <key>Label</key><string>{}</string>", escape_xml(&s.id)?),
            "  <key>ProgramArguments</key><array>".to_string(),
        ];
        for arg in &node_args {
            lines.push(format!("    <string>{}</string>", escape_xml(arg)?));
        }
        lines.push("  </array>".to_string());
        lines.push(format!(
            "  <key>WorkingDirectory</key><string>{}</string>",
            escape_xml(&s.working_directory)?
        ));
        lines.push("  <key>EnvironmentVariables</key><dict>".to_string());
        for (k, v) in &env_entries {
            lines.push(format!(
                "    <key>{}</key><string>{}</string>",
                escape_xml(k)?,
                escape_xml(v)?
            ));
        }
        lines.push("  </dict>".to_string());
        lines.push("  <key>RunAtLoad</key><true/>".to_string());
        lines.push("  <key>KeepAlive</key><true/>".to_string());
        lines.push(format!(
            "  <key>StandardOutPath</key><string>{}</string>",
            escape_xml(&log_path)?
        ));
        lines.push(format!(
            "  <key>StandardErrorPath</key><string>{}</string>",
            escape_xml(&log_path)?
        ));
        lines.push("</dict></plist>\n".to_string());
        return Ok(lines.join("\n"));
    }

    let mut lines = vec![
        "[Unit]".to_string(),
        "Description=Mangosteen Remote Execution Node".to_string(),
        "After=network-online.target".to_string(),
        String::new(),
        "[Service]".to_string(),
        "Type=simple".to_string(),
        format!(
            "WorkingDirectory={}",
            validate_service_text(&s.working_directory, NODE_TEXT_ERR)?.replace('%', "%%")
        ),
    ];
    for (k, v) in &env_entries {
        lines.push(format!(
            "Environment={}",
            escape_systemd_value(&format!("{k}={v}"), false)?
        ));
    }
    let mut exec_parts = Vec::with_capacity(node_args.len());
    for arg in &node_args {
        exec_parts.push(escape_systemd_value(arg, true)?);
    }
    lines.push(format!("ExecStart={}", exec_parts.join(" ")));
    lines.push("Restart=always".to_string());
    lines.push("RestartSec=2".to_string());
    lines.push(format!(
        "RestartPreventExitStatus={RUNTIME_CONFLICT_EXIT_CODE}"
    ));
    lines.push("KillMode=control-group".to_string());
    lines.push(String::new());
    lines.push("[Install]".to_string());
    lines.push("WantedBy=default.target".to_string());
    lines.push(String::new());
    Ok(lines.join("\n"))
}

fn default_node_platform() -> String {
    if cfg!(target_os = "macos") {
        "darwin".to_string()
    } else if cfg!(windows) {
        "win32".to_string()
    } else {
        "linux".to_string()
    }
}

pub struct NodeServiceManager {
    env: BTreeMap<String, String>,
    platform: String,
    home: PathBuf,
    hub_dir: PathBuf,
    config_path: PathBuf,
    uid: u32,
    uid_opt: Option<u32>,
    username: Option<String>,
    domain: String,
    cli_path: Option<PathBuf>,
    exec_path: Option<PathBuf>,
    custom_runner: bool,
    run: NodeServiceCommandRunner,
}

impl NodeServiceManager {
    pub fn new(options: NodeServiceOptions) -> Self {
        let env = options.env.unwrap_or_else(current_env_map);
        let platform = options.platform.unwrap_or_else(default_node_platform);
        let home_raw = options
            .home
            .or_else(|| env.get("HOME").map(PathBuf::from))
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| PathBuf::from("."));
        let home = canonical_path_lossy(&home_raw);
        let hub_dir = canonical_path_lossy(&options.hub_dir.unwrap_or_else(resolve_hub_dir));
        let config_path = hub_dir.join("node_service.json");
        let uid_opt = options.uid.or_else(current_process_uid);
        let uid = uid_opt.unwrap_or(0);
        let domain = format!("gui/{uid}");
        let custom_runner = options.run_command.is_some();
        let env_for_run = env.clone();
        let run: NodeServiceCommandRunner = options.run_command.unwrap_or_else(|| {
            Arc::new(move |cmd, args| {
                let env_cloned = env_for_run.clone();
                Box::pin(async move { exec_node_command(cmd, args, env_cloned).await })
            })
        });
        Self {
            env,
            platform,
            home,
            hub_dir,
            config_path,
            uid,
            uid_opt,
            username: options.username,
            domain,
            cli_path: options.cli_path,
            exec_path: options.exec_path,
            custom_runner,
            run,
        }
    }

    fn manager(&self) -> MangosteenResult<ServiceManagerKind> {
        match self.platform.as_str() {
            "darwin" => Ok(ServiceManagerKind::Launchd),
            "linux" => Ok(ServiceManagerKind::Systemd),
            other => fail(format!("不支持在当前平台 ({other}) 安装节点常驻服务")),
        }
    }

    fn identity(&self, kind: ServiceManagerKind) -> (String, PathBuf) {
        let default_hub = self.home.join(".mangosteen-hub");
        let suffix = if self.hub_dir == default_hub {
            String::new()
        } else {
            let hash = hex::encode(Sha256::digest(self.hub_dir.to_string_lossy().as_bytes()));
            format!("-{}", &hash[..8])
        };
        let config_home = self
            .env
            .get("XDG_CONFIG_HOME")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| self.home.join(".config"));
        match kind {
            ServiceManagerKind::Launchd => {
                let id = format!("io.mangosteen.node{suffix}");
                let def = self
                    .home
                    .join("Library")
                    .join("LaunchAgents")
                    .join(format!("{id}.plist"));
                (id, def)
            }
            ServiceManagerKind::Systemd | ServiceManagerKind::Schtasks => {
                let id = format!("mangosteen-node{suffix}.service");
                let def = config_home.join("systemd").join("user").join(&id);
                (id, def)
            }
        }
    }

    pub fn read_installation(&self) -> MangosteenResult<Option<NodeServiceInstallation>> {
        if !self.config_path.exists() {
            return Ok(None);
        }
        let raw_text = fs::read_to_string(&self.config_path).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("读取节点服务配置失败: {err}"),
            )
        })?;
        let raw: NodeServiceInstallation = serde_json::from_str(&raw_text).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("节点服务安装记录损坏: {err}"),
            )
        })?;
        if raw.schema_version != 1 || raw.id.is_empty() || raw.definition_path.is_empty() {
            return Ok(None);
        }
        if let Some(ref proxy) = raw.proxy_env {
            validate_proxy_env_map(proxy, "节点服务安装记录字段无效")?;
        }
        Ok(Some(raw))
    }

    async fn run_cmd(&self, cmd: &str, args: Vec<String>) -> NodeServiceCommandResult {
        match (self.run)(cmd.to_string(), args).await {
            Ok(res) => res,
            Err(err) => NodeServiceCommandResult {
                exit_code: 1,
                stdout: String::new(),
                stderr: err,
            },
        }
    }

    async fn checked(
        &self,
        kind: ServiceManagerKind,
        args: &[&str],
    ) -> MangosteenResult<NodeServiceCommandResult> {
        let cmd = if kind == ServiceManagerKind::Systemd {
            "systemctl"
        } else {
            "launchctl"
        };
        let mut full_args: Vec<String> = Vec::new();
        if kind == ServiceManagerKind::Systemd {
            full_args.push("--user".to_string());
        }
        for a in args {
            full_args.push((*a).to_string());
        }
        let res = self.run_cmd(cmd, full_args.clone()).await;
        if res.exit_code != 0 {
            let detail = if !res.stderr.trim().is_empty() {
                res.stderr.trim()
            } else {
                res.stdout.trim()
            };
            return fail(format!("{cmd} {} 失败: {detail}", full_args.join(" ")));
        }
        Ok(res)
    }

    async fn native_state(&self, s: &NodeServiceInstallation) -> (bool, bool) {
        if s.manager == ServiceManagerKind::Systemd {
            let res = self
                .run_cmd(
                    "systemctl",
                    vec!["--user".to_string(), "is-active".to_string(), s.id.clone()],
                )
                .await;
            let active = res.stdout.trim() == "active";
            return (active, active);
        }
        let res = self
            .run_cmd(
                "launchctl",
                vec!["print".to_string(), format!("{}/{}", self.domain, s.id)],
            )
            .await;
        let loaded = res.exit_code == 0;
        let active = loaded && LAUNCHCTL_RUNNING_RE.is_match(&res.stdout);
        (loaded, active)
    }

    fn linger_probe_options(&self) -> LingerProbeOptions {
        let run = Arc::clone(&self.run);
        let linger_runner: LingerCommandRunner = Arc::new(move |cmd, args| {
            let run_inner = Arc::clone(&run);
            Box::pin(async move {
                let r = run_inner(cmd, args).await?;
                Ok(LingerCommandResult {
                    exit_code: r.exit_code,
                    stdout: r.stdout,
                    stderr: r.stderr,
                })
            })
        });
        LingerProbeOptions {
            env: Some(self.env.clone()),
            uid: self.uid_opt,
            username: self.username.clone(),
            run_command: linger_runner,
        }
    }

    pub async fn get_status(
        &self,
        installation: Option<&NodeServiceInstallation>,
        linger_override: Option<LingerResult>,
    ) -> NodeServiceStatus {
        let client_cfg = read_node_client_config(Some(&self.hub_dir)).ok().flatten();
        let hub_url = client_cfg.as_ref().map(|c| c.hub_url.clone());
        let node_id = client_cfg.as_ref().map(|c| c.node_id.clone());

        let owned: Option<NodeServiceInstallation>;
        let s = match installation {
            Some(inst) => Some(inst),
            None => {
                owned = self.read_installation().ok().flatten();
                owned.as_ref()
            }
        };

        let Some(s) = s else {
            return NodeServiceStatus {
                installed: false,
                manager: None,
                id: None,
                active: false,
                definition_path: None,
                hub_url,
                node_id,
                linger: None,
                linger_warning: None,
            };
        };

        let (_loaded, active) = self.native_state(s).await;
        let linger_res = if s.manager == ServiceManagerKind::Systemd {
            Some(match linger_override {
                Some(lr) => lr,
                None => probe_user_linger(&self.linger_probe_options()).await,
            })
        } else {
            None
        };

        NodeServiceStatus {
            installed: true,
            manager: Some(s.manager),
            id: Some(s.id.clone()),
            active,
            definition_path: Some(s.definition_path.clone()),
            hub_url,
            node_id,
            linger: linger_res.as_ref().map(|r| r.linger),
            linger_warning: linger_res.and_then(|r| r.linger_warning),
        }
    }

    pub async fn control(
        &self,
        action: NodeServiceAction,
        control_options: NodeServiceControlOptions,
    ) -> MangosteenResult<NodeServiceStatus> {
        let _ = self.uid;
        if action == NodeServiceAction::Install {
            let client_cfg = read_node_client_config(Some(&self.hub_dir))?;
            if client_cfg.is_none() {
                return fail(
                    "尚未配置节点连接信息；请先运行 mgs node connect <hubUrl> --id <id> --token <token> --save-only",
                );
            }
            let kind = self.manager()?;
            let (id, def_path) = self.identity(kind);
            let exe_raw = match self.exec_path {
                Some(ref p) => p.clone(),
                None => std::env::current_exe().map_err(|err| {
                    MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        format!("无法解析当前可执行路径: {err}"),
                    )
                })?,
            };
            let bun_path = mgs_core::fs::canonical_root(&exe_raw).unwrap_or(exe_raw);
            let cli_path = match self.cli_path {
                Some(ref p) => canonical_path_lossy(p),
                None => bun_path.clone(),
            };
            let bun_dir = bun_path
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default();
            let raw_path = self.env.get("PATH").map(String::as_str).unwrap_or("");
            let mut path_parts: Vec<String> = Vec::new();
            for p in raw_path.split(':') {
                if !p.is_empty() && Path::new(p).is_absolute() && !path_parts.iter().any(|x| x == p)
                {
                    path_parts.push(p.to_string());
                }
            }
            if !bun_dir.is_empty() && !path_parts.iter().any(|x| x == &bun_dir) {
                path_parts.push(bun_dir);
            }
            let search_path = path_parts.join(":");
            validate_service_text(&search_path, NODE_TEXT_ERR)?;

            let existing = self.read_installation()?;
            let proxy_env = resolve_service_proxy_env(
                &self.env,
                existing.as_ref().and_then(|e| e.proxy_env.as_ref()),
                control_options.clear_proxy,
            )?;

            let home_str = self.home.to_string_lossy().into_owned();
            let next = NodeServiceInstallation {
                schema_version: 1,
                manager: kind,
                id: id.clone(),
                definition_path: def_path.to_string_lossy().into_owned(),
                bun_path: bun_path.to_string_lossy().into_owned(),
                cli_path: cli_path.to_string_lossy().into_owned(),
                working_directory: home_str.clone(),
                hub_dir: self.hub_dir.to_string_lossy().into_owned(),
                path: search_path,
                proxy_env,
            };

            let rendered = render_node_service_definition(&next, &home_str)?;
            let prev_def = fs::read_to_string(&def_path).ok();
            #[cfg(unix)]
            let prev_def_mode: u32 = if prev_def.is_some() {
                use std::os::unix::fs::PermissionsExt;
                fs::metadata(&def_path)
                    .map(|m| m.permissions().mode() & 0o777)
                    .unwrap_or(0o644)
            } else {
                0o644
            };
            #[cfg(not(unix))]
            let prev_def_mode: u32 = 0o644;

            let (prev_loaded, prev_active) = self.native_state(&next).await;
            let prev_enabled = if kind == ServiceManagerKind::Systemd && prev_def.is_some() {
                let r = self
                    .run_cmd(
                        "systemctl",
                        vec![
                            "--user".to_string(),
                            "is-enabled".to_string(),
                            next.id.clone(),
                        ],
                    )
                    .await;
                r.exit_code == 0 && SYSTEMCTL_ENABLED_RE.is_match(r.stdout.trim())
            } else {
                false
            };

            create_dir_all_with_mode(&self.hub_dir, 0o700).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("创建 Hub 目录失败: {err}"),
                )
            })?;
            if let Some(parent) = def_path.parent() {
                fs::create_dir_all(parent).map_err(|err| {
                    MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        format!("创建服务定义目录失败: {err}"),
                    )
                })?;
            }
            let file_mode = if next.proxy_env.is_some() {
                0o600
            } else {
                0o644
            };
            atomic_write_file(
                &def_path,
                &rendered,
                AtomicWriteOptions::with_mode(file_mode),
            )?;

            let install_res: MangosteenResult<()> = async {
                if kind == ServiceManagerKind::Systemd {
                    self.checked(ServiceManagerKind::Systemd, &["daemon-reload"])
                        .await?;
                    self.checked(ServiceManagerKind::Systemd, &["enable", "--now", &next.id])
                        .await?;
                    if prev_active {
                        self.checked(ServiceManagerKind::Systemd, &["restart", &next.id])
                            .await?;
                    }
                } else {
                    if prev_loaded {
                        let _ = self
                            .run_cmd(
                                "launchctl",
                                vec![
                                    "bootout".to_string(),
                                    self.domain.clone(),
                                    next.definition_path.clone(),
                                ],
                            )
                            .await;
                    }
                    self.checked(
                        ServiceManagerKind::Launchd,
                        &["bootstrap", &self.domain, &next.definition_path],
                    )
                    .await?;
                }
                Ok(())
            }
            .await;

            if let Err(err) = install_res {
                // Roll back unit/plist file on failure and restore any previously working service.
                if let Some(prev) = prev_def {
                    let _ = atomic_write_file(
                        &def_path,
                        &prev,
                        AtomicWriteOptions::with_mode(prev_def_mode),
                    );
                    if kind == ServiceManagerKind::Systemd {
                        if !prev_enabled {
                            let _ = self
                                .run_cmd(
                                    "systemctl",
                                    vec![
                                        "--user".to_string(),
                                        "disable".to_string(),
                                        next.id.clone(),
                                    ],
                                )
                                .await;
                        }
                        let _ = self
                            .run_cmd(
                                "systemctl",
                                vec!["--user".to_string(), "daemon-reload".to_string()],
                            )
                            .await;
                        if prev_enabled {
                            let _ = self
                                .run_cmd(
                                    "systemctl",
                                    vec![
                                        "--user".to_string(),
                                        "enable".to_string(),
                                        next.id.clone(),
                                    ],
                                )
                                .await;
                        }
                        if prev_active {
                            let _ = self
                                .run_cmd(
                                    "systemctl",
                                    vec![
                                        "--user".to_string(),
                                        "restart".to_string(),
                                        next.id.clone(),
                                    ],
                                )
                                .await;
                        }
                    } else if prev_loaded {
                        let _ = self
                            .run_cmd(
                                "launchctl",
                                vec![
                                    "bootstrap".to_string(),
                                    self.domain.clone(),
                                    next.definition_path.clone(),
                                ],
                            )
                            .await;
                    }
                } else {
                    let _ = fs::remove_file(&def_path);
                    if kind == ServiceManagerKind::Systemd {
                        let _ = self
                            .run_cmd(
                                "systemctl",
                                vec!["--user".to_string(), "disable".to_string(), next.id.clone()],
                            )
                            .await;
                        let _ = self
                            .run_cmd(
                                "systemctl",
                                vec!["--user".to_string(), "daemon-reload".to_string()],
                            )
                            .await;
                    }
                }
                return Err(err);
            }

            // Persist installation record only AFTER native service registration succeeds.
            atomic_write_json(
                &self.config_path,
                &next,
                AtomicWriteOptions::with_mode(0o600),
            )?;
            let linger_res = if kind == ServiceManagerKind::Systemd {
                Some(
                    ensure_user_linger(&self.linger_probe_options(), control_options.no_linger)
                        .await,
                )
            } else {
                None
            };
            if !self.custom_runner {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            return Ok(self.get_status(Some(&next), linger_res).await);
        }

        let existing = self.read_installation()?;
        let Some(existing) = existing else {
            if matches!(
                action,
                NodeServiceAction::Status | NodeServiceAction::Uninstall
            ) {
                return Ok(self.get_status(None, None).await);
            }
            return fail("尚未安装节点常驻服务；运行 mgs node install");
        };

        if action == NodeServiceAction::Status {
            return Ok(self.get_status(Some(&existing), None).await);
        }

        if matches!(
            action,
            NodeServiceAction::Start | NodeServiceAction::Restart
        ) {
            if existing.manager == ServiceManagerKind::Systemd {
                let verb = if action == NodeServiceAction::Restart {
                    "restart"
                } else {
                    "start"
                };
                self.checked(ServiceManagerKind::Systemd, &[verb, &existing.id])
                    .await?;
            } else {
                let (loaded, _active) = self.native_state(&existing).await;
                if loaded {
                    let target = format!("{}/{}", self.domain, existing.id);
                    if action == NodeServiceAction::Restart {
                        self.checked(ServiceManagerKind::Launchd, &["kickstart", "-k", &target])
                            .await?;
                    } else {
                        self.checked(ServiceManagerKind::Launchd, &["kickstart", &target])
                            .await?;
                    }
                } else {
                    self.checked(
                        ServiceManagerKind::Launchd,
                        &["bootstrap", &self.domain, &existing.definition_path],
                    )
                    .await?;
                }
            }
            if !self.custom_runner {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            return Ok(self.get_status(Some(&existing), None).await);
        }

        // Stop or Uninstall
        if existing.manager == ServiceManagerKind::Systemd {
            if action == NodeServiceAction::Uninstall {
                self.checked(
                    ServiceManagerKind::Systemd,
                    &["disable", "--now", &existing.id],
                )
                .await?;
            } else {
                self.checked(ServiceManagerKind::Systemd, &["stop", &existing.id])
                    .await?;
            }
        } else {
            let (loaded, _active) = self.native_state(&existing).await;
            if loaded {
                self.checked(
                    ServiceManagerKind::Launchd,
                    &["bootout", &self.domain, &existing.definition_path],
                )
                .await?;
            }
        }

        if action == NodeServiceAction::Uninstall {
            let def = Path::new(&existing.definition_path);
            if def.exists() {
                let _ = fs::remove_file(def);
            }
            if existing.manager == ServiceManagerKind::Systemd {
                let _ = self
                    .checked(ServiceManagerKind::Systemd, &["daemon-reload"])
                    .await;
            }
            if self.config_path.exists() {
                let _ = fs::remove_file(&self.config_path);
            }
            return Ok(self.get_status(None, None).await);
        }

        Ok(self.get_status(Some(&existing), None).await)
    }
}
