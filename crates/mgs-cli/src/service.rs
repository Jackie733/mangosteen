//! User-level Hub service management (`mgs service install|start|stop|restart|status|uninstall|hold`)
//! across macOS `launchd`, Linux `systemd --user` (+ `loginctl` linger), and Windows Task Scheduler.
//!
//! Mirrors `src/cli/service.ts` with 100% parity.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use chrono::{SecondsFormat, Utc};
use mgs_core::fs::{
    AtomicWriteOptions, atomic_write_file, atomic_write_json, chmod_best_effort,
    create_dir_all_with_mode, is_process_alive,
};
use mgs_core::runtime_lease::{
    RUNTIME_CONFLICT_EXIT_CODE, read_runtime_id, read_runtime_lock_record,
};
use mgs_core::shell::default_hub_port;
use mgs_hub::registry::{read_daemon_info_in_hub, resolve_hub_dir};
use mgs_hub::types::DaemonInfo;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use mgs_server::{ensure_auth_credentials, is_loopback_bind};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use url::Url;

use crate::daemon::{is_daemon_healthy, lan_url_for, send_process_signal};
use crate::helpers::{canonical_path_lossy, hub_bind_url};
use crate::hub_http::get_local_hub_json;
use crate::linger::{
    LingerCommandResult, LingerCommandRunner, LingerProbeOptions, LingerResult, LingerStatus,
    current_process_uid, ensure_user_linger, probe_user_linger,
};
use crate::user_service_core::{
    DEFAULT_SERVICE_TEXT_ERROR, ServiceManagerKind, WindowsTaskXmlOptions, build_windows_task_xml,
    current_env_map, escape_systemd_value, escape_xml, resolve_service_proxy_env,
    validate_proxy_env_map, validate_service_text,
};

pub const SERVICE_MARKER: &str = "Mangosteen managed user Hub; schemaVersion=1";

pub const DEFAULT_SERVICE_HOLD_INTERVAL_MS: u64 = 30_000;
pub const MIN_SERVICE_HOLD_INTERVAL_MS: u64 = 50;
pub const MAX_SERVICE_HOLD_INTERVAL_MS: u64 = 3_600_000;

static HOST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9.\[\]:-]+$").expect("valid host regex"));
static LAUNCHCTL_PID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*pid = (\d+)").expect("valid pid regex"));
static LAUNCHCTL_RUNNING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bstate = running\b").expect("valid running regex"));
static SCHTASKS_RUNNING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)Status:\s*(?:Running|正在运行)").expect("valid regex"));
static SCHTASKS_NOT_FOUND_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)cannot find|cannot be found|not exist|找不到").expect("valid regex")
});
static LAUNCHCTL_NOT_FOUND_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)could not find service|service not found|no such process")
        .expect("valid regex")
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ServiceAction {
    Start,
    Stop,
    Restart,
    Status,
    Uninstall,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceInstallation {
    pub schema_version: u32,
    pub manager: ServiceManagerKind,
    pub id: String,
    pub definition_path: String,
    pub bun_path: String,
    pub cli_path: String,
    pub working_directory: String,
    pub hub_dir: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_env: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub installed: bool,
    pub manager: Option<ServiceManagerKind>,
    pub id: Option<String>,
    pub active: bool,
    pub healthy: bool,
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_url: Option<String>,
    pub definition_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generated_password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linger: Option<LingerStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linger_warning: Option<String>,
}

impl ServiceStatus {
    pub fn not_installed() -> Self {
        Self {
            installed: false,
            manager: None,
            id: None,
            active: false,
            healthy: false,
            url: None,
            lan_url: None,
            definition_path: None,
            generated_password: None,
            linger: None,
            linger_warning: None,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct InstallUserServiceOptions {
    pub port: Option<u16>,
    pub host: Option<String>,
    pub no_linger: bool,
    pub clear_proxy: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceCommandResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub type ServiceCommandFuture =
    Pin<Box<dyn Future<Output = Result<ServiceCommandResult, String>> + Send>>;

pub type ServiceCommandRunner =
    Arc<dyn Fn(String, Vec<String>) -> ServiceCommandFuture + Send + Sync>;

#[derive(Clone, Default)]
pub struct UserServiceOptions {
    pub platform: Option<String>,
    pub home: Option<PathBuf>,
    pub hub_dir: Option<PathBuf>,
    pub env: Option<BTreeMap<String, String>>,
    pub exec_path: Option<PathBuf>,
    pub cli_path: Option<PathBuf>,
    pub uid: Option<u32>,
    pub username: Option<String>,
    pub run_command: Option<ServiceCommandRunner>,
}

fn fail<T>(message: impl Into<String>) -> MangosteenResult<T> {
    Err(MangosteenError::new(
        MangosteenErrorCode::ExecutionFailed,
        message,
    ))
}

fn valid_port(port: u16) -> MangosteenResult<()> {
    if port == 0 {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效端口号: {port}"),
        ));
    }
    Ok(())
}

fn valid_host(host: &str) -> MangosteenResult<()> {
    validate_service_text(host, DEFAULT_SERVICE_TEXT_ERROR)?;
    if host.is_empty() || host.len() > 253 || !HOST_RE.is_match(host) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效监听地址: {host}（可用 127.0.0.1、0.0.0.0、局域网 IP 或主机名）"),
        ));
    }
    Ok(())
}

/// Checks whether `host:port` is available for binding; never switches ports automatically.
pub async fn assert_port_available(port: u16, host: &str) -> MangosteenResult<()> {
    let bind_addr = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    match TcpListener::bind(&bind_addr).await {
        Ok(listener) => {
            drop(listener);
            Ok(())
        }
        Err(err) => Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("端口 {host}:{port} 不可用；不会自动换端口: {err}"),
        )),
    }
}

pub fn service_args(s: &ServiceInstallation) -> Vec<String> {
    let sub_args = vec![
        "serve".to_string(),
        "--hub".to_string(),
        "--host".to_string(),
        s.host.clone().unwrap_or_else(|| "127.0.0.1".to_string()),
        "--port".to_string(),
        s.port.to_string(),
        "--root".to_string(),
        s.working_directory.clone(),
    ];
    if s.cli_path == s.bun_path {
        let mut out = vec![s.bun_path.clone()];
        out.extend(sub_args);
        out
    } else {
        let mut out = vec![s.bun_path.clone(), "run".to_string(), s.cli_path.clone()];
        out.extend(sub_args);
        out
    }
}

fn service_env_entries(s: &ServiceInstallation) -> Vec<(String, String)> {
    // Fixed keys come last so a tampered record can never override PATH/HOME/MANGOSTEEN_HUB_DIR.
    let mut entries = Vec::new();
    if let Some(ref proxy) = s.proxy_env {
        for (k, v) in proxy {
            if k != "PATH" && k != "HOME" && k != "MANGOSTEEN_HUB_DIR" {
                entries.push((k.clone(), v.clone()));
            }
        }
    }
    entries.push(("PATH".to_string(), s.path.clone()));
    entries.push(("HOME".to_string(), s.working_directory.clone()));
    entries.push(("MANGOSTEEN_HUB_DIR".to_string(), s.hub_dir.clone()));
    entries
}

pub fn render_systemd_definition(
    s: &ServiceInstallation,
    include_restart_prevent: bool,
) -> MangosteenResult<String> {
    let env_entries = service_env_entries(s);
    let args = service_args(s);
    let mut exec_parts = Vec::with_capacity(args.len());
    for arg in &args {
        exec_parts.push(escape_systemd_value(arg, true)?);
    }
    let mut env_lines = Vec::with_capacity(env_entries.len());
    for (k, v) in &env_entries {
        env_lines.push(format!(
            "Environment={}",
            escape_systemd_value(&format!("{k}={v}"), false)?
        ));
    }
    let restart_prevent = if include_restart_prevent {
        format!("\nRestartPreventExitStatus={RUNTIME_CONFLICT_EXIT_CODE}")
    } else {
        String::new()
    };
    let workdir =
        validate_service_text(&s.working_directory, DEFAULT_SERVICE_TEXT_ERROR)?.replace('%', "%%");
    Ok(format!(
        "# {SERVICE_MARKER}\n[Unit]\nDescription=Mangosteen user Hub\n\n[Service]\nType=simple\nExecStart={}\nWorkingDirectory={workdir}\n{}\nRestart=on-failure\nRestartSec=5{restart_prevent}\nTimeoutStopSec=15\nKillMode=control-group\n\n[Install]\nWantedBy=default.target\n",
        exec_parts.join(" "),
        env_lines.join("\n"),
    ))
}

pub fn render_service_definition(s: &ServiceInstallation) -> MangosteenResult<String> {
    match s.manager {
        ServiceManagerKind::Launchd => {
            let env_entries = service_env_entries(s);
            let args = service_args(s);
            let log = Path::new(&s.hub_dir)
                .join("service.log")
                .to_string_lossy()
                .into_owned();
            let mut arg_xml = String::new();
            for arg in &args {
                arg_xml.push_str(&format!("<string>{}</string>", escape_xml(arg)?));
            }
            let mut env_xml = String::new();
            for (k, v) in &env_entries {
                env_xml.push_str(&format!(
                    "<key>{k}</key><string>{}</string>",
                    escape_xml(v)?
                ));
            }
            Ok(format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<!-- {SERVICE_MARKER} -->\n<plist version=\"1.0\"><dict>\n<key>Label</key><string>{}</string>\n<key>ProgramArguments</key><array>{arg_xml}</array>\n<key>WorkingDirectory</key><string>{}</string>\n<key>EnvironmentVariables</key><dict>{env_xml}</dict>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n<key>ThrottleInterval</key><integer>5</integer>\n<key>StandardOutPath</key><string>{}</string>\n<key>StandardErrorPath</key><string>{}</string>\n</dict></plist>\n",
                escape_xml(&s.id)?,
                escape_xml(&s.working_directory)?,
                escape_xml(&log)?,
                escape_xml(&log)?,
            ))
        }
        ServiceManagerKind::Schtasks => {
            let args = service_args(s);
            let (cmd, rest) = args.split_first().ok_or_else(|| {
                MangosteenError::new(MangosteenErrorCode::ExecutionFailed, "服务启动命令不能为空")
            })?;
            build_windows_task_xml(&WindowsTaskXmlOptions {
                marker: SERVICE_MARKER,
                description: &format!("Mangosteen user Hub ({})", s.id),
                command: cmd,
                arguments: rest,
                working_directory: &s.working_directory,
            })
        }
        ServiceManagerKind::Systemd => render_systemd_definition(s, true),
    }
}

fn is_owned_definition(s: &ServiceInstallation, disk_content: &str) -> MangosteenResult<bool> {
    if disk_content == render_service_definition(s)? {
        return Ok(true);
    }
    Ok(s.manager == ServiceManagerKind::Systemd
        && disk_content == render_systemd_definition(s, false)?)
}

async fn exec_service_command(
    command: String,
    args: Vec<String>,
    env: BTreeMap<String, String>,
) -> Result<ServiceCommandResult, String> {
    let mut cmd = tokio::process::Command::new(&command);
    cmd.args(&args).env_clear().envs(&env);
    if command == "loginctl" {
        cmd.env("LC_ALL", "C");
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let timeout_ms = if command == "loginctl" { 5_000 } else { 15_000 };
    let out = tokio::time::timeout(Duration::from_millis(timeout_ms), cmd.output())
        .await
        .map_err(|_| format!("{command} {}: timed out", args.join(" ")))?
        .map_err(|err| format!("{command} {}: {err}", args.join(" ")))?;
    Ok(ServiceCommandResult {
        exit_code: out.status.code().unwrap_or(1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

fn assert_regular_file(file: &Path) -> MangosteenResult<()> {
    let meta = fs::symlink_metadata(file).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("无法读取文件元数据 {}: {err}", file.display()),
        )
    })?;
    if !meta.file_type().is_file() {
        return fail(format!("拒绝访问非普通文件或符号链接: {}", file.display()));
    }
    Ok(())
}

fn default_platform() -> String {
    if cfg!(target_os = "macos") {
        "darwin".to_string()
    } else if cfg!(windows) {
        "win32".to_string()
    } else {
        "linux".to_string()
    }
}

fn is_abs_for_platform(p: &str, platform: &str) -> bool {
    if platform == "win32" {
        let bytes = p.as_bytes();
        (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/'))
            || p.starts_with(r"\\")
            || p.starts_with('/')
    } else {
        Path::new(p).is_absolute()
    }
}

pub struct UserServiceManager {
    platform: String,
    env: BTreeMap<String, String>,
    home: PathBuf,
    hub_dir: PathBuf,
    config_path: PathBuf,
    uid: Option<u32>,
    username: Option<String>,
    domain: String,
    exec_path: Option<PathBuf>,
    cli_path: Option<PathBuf>,
    run: ServiceCommandRunner,
}

impl UserServiceManager {
    pub fn new(options: UserServiceOptions) -> Self {
        let platform = options.platform.unwrap_or_else(default_platform);
        let env = options.env.unwrap_or_else(current_env_map);
        let home = options
            .home
            .or_else(|| {
                if platform == "win32" {
                    env.get("USERPROFILE")
                        .or_else(|| env.get("HOME"))
                        .map(PathBuf::from)
                } else {
                    env.get("HOME").map(PathBuf::from)
                }
            })
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| PathBuf::from("."));
        let hub_dir = canonical_path_lossy(&options.hub_dir.unwrap_or_else(resolve_hub_dir));
        let config_path = hub_dir.join("service.json");
        let uid = options.uid.or_else(current_process_uid);
        let domain = match uid {
            Some(u) => format!("gui/{u}"),
            None => "gui/undefined".to_string(),
        };
        let env_for_run = env.clone();
        let run: ServiceCommandRunner = options.run_command.unwrap_or_else(|| {
            Arc::new(move |cmd, args| {
                let env_cloned = env_for_run.clone();
                Box::pin(async move { exec_service_command(cmd, args, env_cloned).await })
            })
        });
        Self {
            platform,
            env,
            home,
            hub_dir,
            config_path,
            uid,
            username: options.username,
            domain,
            exec_path: options.exec_path,
            cli_path: options.cli_path,
            run,
        }
    }

    fn manager(&self) -> MangosteenResult<ServiceManagerKind> {
        match self.platform.as_str() {
            "darwin" => Ok(ServiceManagerKind::Launchd),
            "linux" => Ok(ServiceManagerKind::Systemd),
            "win32" => Ok(ServiceManagerKind::Schtasks),
            other => fail(format!("当前平台 ({other}) 暂不支持用户级服务托管。")),
        }
    }

    pub fn identity(&self, kind: ServiceManagerKind) -> MangosteenResult<(String, PathBuf)> {
        let hash = hex::encode(Sha256::digest(self.hub_dir.to_string_lossy().as_bytes()));
        let short = &hash[..12];
        let home_str = self.home.to_string_lossy();
        match kind {
            ServiceManagerKind::Schtasks => {
                if !is_abs_for_platform(&home_str, &self.platform) {
                    return fail("USERPROFILE/HOME 必须是绝对路径");
                }
                let id = format!("MangosteenHub-{short}");
                let def = self.hub_dir.join(format!("{id}.xml"));
                Ok((id, def))
            }
            ServiceManagerKind::Launchd => {
                if !is_abs_for_platform(&home_str, &self.platform) {
                    return fail("HOME 必须是绝对路径");
                }
                let id = format!("com.mangosteen.hub-{short}");
                let def = self
                    .home
                    .join("Library")
                    .join("LaunchAgents")
                    .join(format!("{id}.plist"));
                Ok((id, def))
            }
            ServiceManagerKind::Systemd => {
                if !is_abs_for_platform(&home_str, &self.platform) {
                    return fail("HOME 必须是绝对路径");
                }
                let id = format!("mangosteen-hub-{short}.service");
                let config_home = self
                    .env
                    .get("XDG_CONFIG_HOME")
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| self.home.join(".config"));
                if !is_abs_for_platform(&config_home.to_string_lossy(), &self.platform) {
                    return fail("XDG_CONFIG_HOME 必须是绝对路径");
                }
                let def = config_home.join("systemd").join("user").join(&id);
                Ok((id, def))
            }
        }
    }

    pub fn read_service_installation(&self) -> MangosteenResult<Option<ServiceInstallation>> {
        if !self.config_path.exists() {
            match fs::symlink_metadata(&self.config_path) {
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Ok(_) => {
                    return fail(format!("无效服务安装记录: {}", self.config_path.display()));
                }
                Err(err) => {
                    return fail(format!(
                        "读取服务安装记录失败 {}: {err}",
                        self.config_path.display()
                    ));
                }
            }
        }
        assert_regular_file(&self.config_path)?;
        let raw_text = fs::read_to_string(&self.config_path).map_err(|_| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("服务安装记录损坏: {}", self.config_path.display()),
            )
        })?;
        let s: ServiceInstallation = serde_json::from_str(&raw_text).map_err(|_| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("服务安装记录损坏: {}", self.config_path.display()),
            )
        })?;
        if s.schema_version != 1 || s.manager != self.manager()? {
            return fail(format!(
                "服务安装记录版本或平台不匹配: {}",
                self.config_path.display()
            ));
        }
        for (key, val) in [
            ("id", s.id.as_str()),
            ("definitionPath", s.definition_path.as_str()),
            ("bunPath", s.bun_path.as_str()),
            ("cliPath", s.cli_path.as_str()),
            ("workingDirectory", s.working_directory.as_str()),
            ("hubDir", s.hub_dir.as_str()),
            ("path", s.path.as_str()),
        ] {
            if val.is_empty() {
                return fail(format!("服务安装记录字段无效: {key}"));
            }
            validate_service_text(val, DEFAULT_SERVICE_TEXT_ERROR)?;
        }
        valid_port(s.port)?;
        if let Some(ref host) = s.host {
            valid_host(host)?;
        }
        if let Some(ref proxy) = s.proxy_env {
            validate_proxy_env_map(proxy, "服务安装记录字段无效")?;
        }

        let (expected_id, expected_def) = self.identity(s.manager)?;
        let path_sep = if self.platform == "win32" { ';' } else { ':' };
        let path_invalid = s
            .path
            .split(path_sep)
            .any(|part| !is_abs_for_platform(part, &self.platform));
        if s.id != expected_id
            || s.definition_path != expected_def.to_string_lossy()
            || s.hub_dir != self.hub_dir.to_string_lossy()
            || s.working_directory != self.home.to_string_lossy()
            || !is_abs_for_platform(&s.bun_path, &self.platform)
            || !is_abs_for_platform(&s.cli_path, &self.platform)
            || path_invalid
        {
            return fail(format!(
                "服务安装记录与当前用户/Hub 不匹配: {}",
                self.config_path.display()
            ));
        }

        let def_path = Path::new(&s.definition_path);
        if !def_path.exists() {
            return fail(format!(
                "服务定义缺失: {}；请恢复定义后卸载或重新安装",
                s.definition_path
            ));
        }
        assert_regular_file(def_path)?;
        let disk_content = fs::read_to_string(def_path).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("读取服务定义失败: {err}"),
            )
        })?;
        if !is_owned_definition(&s, &disk_content)? {
            return fail(format!(
                "拒绝修改不属于当前 Mangosteen 安装的服务定义: {}",
                s.definition_path
            ));
        }
        Ok(Some(s))
    }

    fn session_hint(&self) -> String {
        if self.platform == "win32" {
            return "需要当前 Windows 用户会话支持任务计划程序 (schtasks.exe)；安装程序不调用 UAC 或系统服务。也可直接运行 mgs serve --port 4319 前台启动。".to_string();
        }
        if self.platform == "darwin" {
            return "需要当前用户的图形登录会话 (launchctl gui/<uid>)。".to_string();
        }
        let mut wsl = self
            .env
            .get("WSL_DISTRO_NAME")
            .is_some_and(|v| !v.is_empty());
        if self.platform == "linux"
            && !wsl
            && let Ok(rel) = fs::read_to_string("/proc/sys/kernel/osrelease")
        {
            let lower = rel.to_ascii_lowercase();
            wsl = lower.contains("microsoft") || lower.contains("wsl");
        }
        if wsl {
            "WSL2 需要启用 systemd 并具有可用的 systemctl --user 会话；参见 https://learn.microsoft.com/en-us/windows/wsl/systemd 。安装程序不会修改 /etc/wsl.conf 或调用 sudo。".to_string()
        } else {
            "需要可用的 systemd --user 会话总线；安装程序不会调用 sudo。可主动使用 mgs serve --port 4318 前台运行。".to_string()
        }
    }

    async fn command(
        &self,
        kind: ServiceManagerKind,
        args: &[&str],
    ) -> MangosteenResult<ServiceCommandResult> {
        let executable = match kind {
            ServiceManagerKind::Launchd => "launchctl",
            ServiceManagerKind::Schtasks => "schtasks.exe",
            ServiceManagerKind::Systemd => "systemctl",
        };
        let mut actual_args = Vec::new();
        if kind == ServiceManagerKind::Systemd {
            actual_args.push("--user".to_string());
        }
        for a in args {
            actual_args.push((*a).to_string());
        }
        (self.run)(executable.to_string(), actual_args.clone())
            .await
            .map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!(
                        "{executable} {}: {err}\n{}",
                        actual_args.join(" "),
                        self.session_hint()
                    ),
                )
            })
    }

    async fn checked(
        &self,
        kind: ServiceManagerKind,
        args: &[&str],
    ) -> MangosteenResult<ServiceCommandResult> {
        let result = self.command(kind, args).await?;
        let label = match kind {
            ServiceManagerKind::Launchd => "launchctl",
            ServiceManagerKind::Schtasks => "schtasks.exe",
            ServiceManagerKind::Systemd => "systemctl --user",
        };
        if result.exit_code != 0 {
            let detail = if !result.stderr.trim().is_empty() {
                result.stderr.trim()
            } else {
                result.stdout.trim()
            };
            return fail(format!(
                "{label} {} 失败 ({}): {detail}\n{}",
                args.join(" "),
                result.exit_code,
                self.session_hint()
            ));
        }
        Ok(result)
    }

    async fn ensure_manager(&self, kind: ServiceManagerKind) -> MangosteenResult<()> {
        if kind == ServiceManagerKind::Launchd && self.uid.is_none() {
            return fail("无法确定当前用户 UID");
        }
        match kind {
            ServiceManagerKind::Schtasks => {
                self.checked(kind, &["/Query", "/TN", "\\"]).await?;
            }
            ServiceManagerKind::Launchd => {
                self.checked(kind, &["print", &self.domain]).await?;
            }
            ServiceManagerKind::Systemd => {
                self.checked(kind, &["show-environment"]).await?;
            }
        }
        Ok(())
    }

    fn daemon_info(&self) -> Option<DaemonInfo> {
        read_daemon_info_in_hub(&self.hub_dir)
    }

    async fn native_state(&self, s: &ServiceInstallation) -> MangosteenResult<(bool, bool, u32)> {
        if s.manager == ServiceManagerKind::Schtasks {
            let result = self
                .command(s.manager, &["/Query", "/TN", &s.id, "/FO", "LIST", "/V"])
                .await?;
            if result.exit_code != 0 {
                let combined = format!("{}\n{}", result.stderr, result.stdout);
                if SCHTASKS_NOT_FOUND_RE.is_match(&combined) {
                    return Ok((false, false, 0));
                }
                return fail(format!(
                    "schtasks.exe /Query 失败: {}\n{}",
                    if !result.stderr.is_empty() {
                        &result.stderr
                    } else {
                        &result.stdout
                    },
                    self.session_hint()
                ));
            }
            let running_by_task = SCHTASKS_RUNNING_RE.is_match(&result.stdout);
            let info = self.daemon_info();
            let pid = info
                .filter(|d| is_process_alive(d.pid))
                .map(|d| d.pid)
                .unwrap_or(0);
            return Ok((true, running_by_task || pid > 0, pid));
        }

        if s.manager == ServiceManagerKind::Launchd {
            let target = format!("{}/{}", self.domain, s.id);
            let result = self.command(s.manager, &["print", &target]).await?;
            if result.exit_code != 0 {
                if LAUNCHCTL_NOT_FOUND_RE.is_match(&result.stderr) {
                    return Ok((false, false, 0));
                }
                return fail(format!(
                    "launchctl print 失败: {}\n{}",
                    if !result.stderr.is_empty() {
                        &result.stderr
                    } else {
                        &result.stdout
                    },
                    self.session_hint()
                ));
            }
            let active = LAUNCHCTL_RUNNING_RE.is_match(&result.stdout);
            let pid = LAUNCHCTL_PID_RE
                .captures(&result.stdout)
                .and_then(|c| c.get(1))
                .and_then(|m| m.as_str().parse::<u32>().ok())
                .unwrap_or(0);
            return Ok((true, active, pid));
        }

        let result = self
            .command(
                s.manager,
                &["show", &s.id, "--property=LoadState,ActiveState,MainPID"],
            )
            .await?;
        let mut props = BTreeMap::new();
        for line in result.stdout.trim().lines() {
            if let Some((k, v)) = line.split_once('=') {
                props.insert(k.to_string(), v.to_string());
            }
        }
        if props.get("LoadState").map(String::as_str) == Some("not-found") {
            return Ok((false, false, 0));
        }
        let load_ok = props.get("LoadState").map(String::as_str) == Some("loaded");
        let active_state = props.get("ActiveState").map(String::as_str).unwrap_or("");
        let main_pid_str = props.get("MainPID").map(String::as_str).unwrap_or("");
        let main_pid_ok =
            !main_pid_str.is_empty() && main_pid_str.bytes().all(|b| b.is_ascii_digit());
        if result.exit_code != 0 || !load_ok || active_state.is_empty() || !main_pid_ok {
            return fail(format!(
                "systemctl --user show 失败: {}\n{}",
                if !result.stderr.is_empty() {
                    &result.stderr
                } else {
                    &result.stdout
                },
                self.session_hint()
            ));
        }
        let active = matches!(
            active_state,
            "active" | "activating" | "reloading" | "deactivating"
        );
        let pid = main_pid_str.parse::<u32>().unwrap_or(0);
        Ok((true, active, pid))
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
            uid: self.uid,
            username: self.username.clone(),
            run_command: linger_runner,
        }
    }

    fn with_linger(mut base: ServiceStatus, lr: LingerResult) -> ServiceStatus {
        base.linger = Some(lr.linger);
        base.linger_warning = lr.linger_warning;
        base
    }

    async fn status(
        &self,
        s: &ServiceInstallation,
        include_linger: bool,
    ) -> MangosteenResult<ServiceStatus> {
        let (_loaded, active, pid) = self.native_state(s).await?;
        let info = self.daemon_info();
        let host = s.host.as_deref().unwrap_or("127.0.0.1");
        let url = hub_bind_url(host, s.port);
        let lan_url = lan_url_for(host, s.port);
        let healthy = if active && pid > 0 {
            if let Some(ref di) = info {
                di.pid == pid
                    && di.port == s.port
                    && di.url == url
                    && is_daemon_healthy(di, &self.hub_dir).await
            } else {
                false
            }
        } else {
            false
        };
        let base = ServiceStatus {
            installed: true,
            manager: Some(s.manager),
            id: Some(s.id.clone()),
            active,
            healthy,
            url: if healthy { Some(url) } else { None },
            lan_url,
            definition_path: Some(s.definition_path.clone()),
            generated_password: None,
            linger: None,
            linger_warning: None,
        };
        if include_linger && s.manager == ServiceManagerKind::Systemd {
            let lr = probe_user_linger(&self.linger_probe_options()).await;
            return Ok(Self::with_linger(base, lr));
        }
        Ok(base)
    }

    async fn wait_healthy(
        &self,
        s: &ServiceInstallation,
        include_linger: bool,
    ) -> MangosteenResult<ServiceStatus> {
        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline {
            let current = self.status(s, false).await?;
            if current.healthy {
                if include_linger && s.manager == ServiceManagerKind::Systemd {
                    let lr = probe_user_linger(&self.linger_probe_options()).await;
                    return Ok(Self::with_linger(current, lr));
                }
                return Ok(current);
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        let log_hint = match s.manager {
            ServiceManagerKind::Launchd => self.hub_dir.join("service.log").display().to_string(),
            ServiceManagerKind::Schtasks => self.hub_dir.join("hub.log").display().to_string(),
            ServiceManagerKind::Systemd => format!("journalctl --user -u {}", s.id),
        };
        fail(format!(
            "用户服务未在 30 秒内通过健康检查（端口 {}，不会自动换端口）。检查 {log_hint}；安装记录已保留，可运行 mgs service status/uninstall。",
            s.port
        ))
    }

    async fn start_internal(
        &self,
        s: &ServiceInstallation,
        restart: bool,
        include_linger: bool,
    ) -> MangosteenResult<ServiceStatus> {
        for file in [&s.bun_path, &s.cli_path] {
            if fs::metadata(file).is_err() {
                return fail(format!(
                    "服务路径不可读: {file}；请从固定源码目录重新运行部署安装"
                ));
            }
        }
        match s.manager {
            ServiceManagerKind::Systemd => {
                let verb = if restart { "restart" } else { "start" };
                self.checked(s.manager, &[verb, &s.id]).await?;
            }
            ServiceManagerKind::Schtasks => {
                if restart {
                    self.stop_internal(s, false).await?;
                }
                let (loaded, _, _) = self.native_state(s).await?;
                if !loaded {
                    self.checked(
                        s.manager,
                        &["/Create", "/TN", &s.id, "/XML", &s.definition_path, "/F"],
                    )
                    .await?;
                }
                self.checked(s.manager, &["/Run", "/TN", &s.id]).await?;
            }
            ServiceManagerKind::Launchd => {
                let (loaded, _, _) = self.native_state(s).await?;
                if loaded {
                    let target = format!("{}/{}", self.domain, s.id);
                    if restart {
                        self.checked(s.manager, &["kickstart", "-k", &target])
                            .await?;
                    } else {
                        self.checked(s.manager, &["kickstart", &target]).await?;
                    }
                } else {
                    self.checked(s.manager, &["bootstrap", &self.domain, &s.definition_path])
                        .await?;
                }
            }
        }
        self.wait_healthy(s, include_linger).await
    }

    async fn stop_internal(
        &self,
        s: &ServiceInstallation,
        uninstall: bool,
    ) -> MangosteenResult<()> {
        let (loaded, _, _) = self.native_state(s).await?;
        match s.manager {
            ServiceManagerKind::Systemd => {
                if uninstall {
                    self.checked(s.manager, &["disable", "--now", &s.id])
                        .await?;
                } else {
                    self.checked(s.manager, &["stop", &s.id]).await?;
                }
            }
            ServiceManagerKind::Schtasks => {
                if loaded {
                    let _ = self.command(s.manager, &["/End", "/TN", &s.id]).await;
                    if uninstall {
                        self.checked(s.manager, &["/Delete", "/TN", &s.id, "/F"])
                            .await?;
                    }
                }
                if let Some(info) = self.daemon_info()
                    && is_process_alive(info.pid)
                {
                    let _ = send_process_signal(info.pid, false);
                }
            }
            ServiceManagerKind::Launchd => {
                if loaded {
                    self.checked(s.manager, &["bootout", &self.domain, &s.definition_path])
                        .await?;
                }
            }
        }
        let deadline = Instant::now() + Duration::from_secs(30);
        while self.native_state(s).await?.1 {
            if Instant::now() >= deadline {
                return fail(format!("服务未停止，保留安装定义和记录: {}", s.id));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Ok(())
    }

    pub async fn install_user_service(
        &self,
        install_options: InstallUserServiceOptions,
    ) -> MangosteenResult<ServiceStatus> {
        let kind = self.manager()?;
        let existing = self.read_service_installation()?;
        let port = install_options
            .port
            .or_else(|| existing.as_ref().map(|e| e.port))
            .unwrap_or_else(|| default_hub_port(Some(&self.platform)));
        valid_port(port)?;

        let raw_host = match install_options.host {
            Some(h) => Some(h.trim().to_string()),
            None => existing.as_ref().and_then(|e| e.host.clone()),
        };
        if let Some(ref h) = raw_host {
            valid_host(h)?;
        }
        let host = raw_host.filter(|h| !h.is_empty() && h != "127.0.0.1");
        let bind_host = host.as_deref().unwrap_or("127.0.0.1");
        let (id, def_path) = self.identity(kind)?;

        let home_str = self.home.to_string_lossy().into_owned();
        validate_service_text(&home_str, DEFAULT_SERVICE_TEXT_ERROR)?;
        if !self.home.is_dir() {
            return fail(format!("用户 HOME 不可访问: {home_str}"));
        }

        let exe_raw = match self.exec_path {
            Some(ref p) => p.clone(),
            None => std::env::current_exe().map_err(|_| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    "无法读取当前可执行文件路径；请保留固定安装目录后重装",
                )
            })?,
        };
        let bun_path = mgs_core::fs::canonical_root(&exe_raw).map_err(|_| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "Bun 或 Mangosteen 源码不完整/不可读；请保留固定源码目录及其依赖后重装",
            )
        })?;
        let cli_path = match self.cli_path {
            Some(ref p) => canonical_path_lossy(p),
            None => bun_path.clone(),
        };
        if fs::metadata(&cli_path).is_err() {
            return fail("Bun 或 Mangosteen 源码不完整/不可读；请保留固定源码目录及其依赖后重装");
        }

        let git = (self.run)("git".to_string(), vec!["--version".to_string()])
            .await
            .map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("Git 不可用: {err}"),
                )
            })?;
        if git.exit_code != 0 {
            return fail(format!(
                "Git 不可用: {}",
                if !git.stderr.is_empty() {
                    git.stderr
                } else {
                    git.stdout
                }
            ));
        }

        self.ensure_manager(kind).await?;

        let path_sep = if self.platform == "win32" { ';' } else { ':' };
        let raw_path = self
            .env
            .get("PATH")
            .or_else(|| self.env.get("Path"))
            .map(String::as_str)
            .unwrap_or("");
        let mut path_parts: Vec<String> = Vec::new();
        for part in raw_path.split(path_sep) {
            if !part.is_empty()
                && is_abs_for_platform(part, &self.platform)
                && !path_parts.iter().any(|x| x == part)
            {
                path_parts.push(part.to_string());
            }
        }
        if let Some(parent) = bun_path.parent() {
            let p_str = parent.to_string_lossy().into_owned();
            if !path_parts.iter().any(|x| x == &p_str) {
                path_parts.push(p_str);
            }
        }
        let search_path = path_parts.join(&path_sep.to_string());
        validate_service_text(&search_path, DEFAULT_SERVICE_TEXT_ERROR)?;

        let proxy_env = resolve_service_proxy_env(
            &self.env,
            existing.as_ref().and_then(|e| e.proxy_env.as_ref()),
            install_options.clear_proxy,
        )?;

        let next = ServiceInstallation {
            schema_version: 1,
            manager: kind,
            id: id.clone(),
            definition_path: def_path.to_string_lossy().into_owned(),
            bun_path: bun_path.to_string_lossy().into_owned(),
            cli_path: cli_path.to_string_lossy().into_owned(),
            working_directory: home_str,
            hub_dir: self.hub_dir.to_string_lossy().into_owned(),
            port,
            host: host.clone(),
            path: search_path,
            proxy_env,
        };

        // Render before stopping anything so invalid syntax cannot interrupt a working Hub.
        let contents = render_service_definition(&next)?;

        let finalize = |mut base: ServiceStatus,
                        gen_pw: Option<String>,
                        lr: Option<LingerResult>|
         -> ServiceStatus {
            if let Some(r) = lr {
                base = Self::with_linger(base, r);
            }
            if gen_pw.is_some() {
                base.generated_password = gen_pw;
            }
            base
        };

        if let Some(ref ex) = existing {
            let disk_matches = *ex == next
                && fs::read_to_string(&ex.definition_path).ok().as_deref() == Some(&contents);
            if disk_matches {
                let current = self.status(ex, false).await?;
                if current.healthy {
                    let lr = if kind == ServiceManagerKind::Systemd {
                        Some(
                            ensure_user_linger(
                                &self.linger_probe_options(),
                                install_options.no_linger,
                            )
                            .await,
                        )
                    } else {
                        None
                    };
                    return Ok(finalize(current, None, lr));
                }
                if let Some(info) = self.daemon_info()
                    && is_daemon_healthy(&info, &self.hub_dir).await
                {
                    return fail(
                        "发现未托管的健康 Hub；请先运行 mgs stop，避免中断正在运行的任务，再安装用户服务。",
                    );
                }
                assert_port_available(port, bind_host).await?;
                let gen_pw = if !is_loopback_bind(bind_host) {
                    ensure_auth_credentials(Some(&self.hub_dir))?.password
                } else {
                    None
                };
                let healthy_status = if kind == ServiceManagerKind::Systemd {
                    self.checked(kind, &["daemon-reload"]).await?;
                    self.checked(kind, &["enable", "--now", &ex.id]).await?;
                    self.wait_healthy(ex, false).await?
                } else {
                    self.start_internal(ex, false, false).await?
                };
                let lr = if kind == ServiceManagerKind::Systemd {
                    Some(
                        ensure_user_linger(&self.linger_probe_options(), install_options.no_linger)
                            .await,
                    )
                } else {
                    None
                };
                return Ok(finalize(healthy_status, gen_pw, lr));
            } else {
                let (_, prev_active, _) = self.native_state(ex).await?;
                if ex.port != port || !prev_active {
                    assert_port_available(port, bind_host).await?;
                }
                let _ = writeln!(
                    std::io::stderr(),
                    "Mangosteen 服务配置变更，正在停止并重新安装；运行中的任务将被中断。"
                );
                self.stop_internal(ex, false).await?;
                if ex.port == port && prev_active {
                    assert_port_available(port, bind_host).await?;
                }
            }
        } else {
            if fs::symlink_metadata(&def_path).is_ok() {
                return fail(format!("拒绝覆盖未知服务定义: {}", def_path.display()));
            }
            if let Some(info) = self.daemon_info()
                && is_daemon_healthy(&info, &self.hub_dir).await
            {
                return fail(
                    "发现未托管的健康 Hub；请先运行 mgs stop，避免中断正在运行的任务，再安装用户服务。",
                );
            }
            assert_port_available(port, bind_host).await?;
        }

        create_dir_all_with_mode(&self.hub_dir, 0o700).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建 Hub 目录失败: {err}"),
            )
        })?;
        let gen_pw = if !is_loopback_bind(bind_host) {
            ensure_auth_credentials(Some(&self.hub_dir))?.password
        } else {
            None
        };
        if let Some(parent) = def_path.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("创建服务定义目录失败: {err}"),
                )
            })?;
        }
        let def_opts = if next.proxy_env.is_some() {
            AtomicWriteOptions::with_mode(0o600)
        } else {
            AtomicWriteOptions::default()
        };
        atomic_write_file(&def_path, &contents, def_opts)?;
        atomic_write_json(&self.config_path, &next, AtomicWriteOptions::default())?;
        let _ = chmod_best_effort(&self.config_path, 0o600);

        if kind == ServiceManagerKind::Schtasks {
            self.checked(
                kind,
                &[
                    "/Create",
                    "/TN",
                    &next.id,
                    "/XML",
                    &next.definition_path,
                    "/F",
                ],
            )
            .await?;
        }
        let healthy_status = if kind == ServiceManagerKind::Systemd {
            self.checked(kind, &["daemon-reload"]).await?;
            self.checked(kind, &["enable", "--now", &next.id]).await?;
            self.wait_healthy(&next, false).await?
        } else {
            self.start_internal(&next, false, false).await?
        };
        let lr = if kind == ServiceManagerKind::Systemd {
            Some(ensure_user_linger(&self.linger_probe_options(), install_options.no_linger).await)
        } else {
            None
        };
        Ok(finalize(healthy_status, gen_pw, lr))
    }

    pub async fn control_user_service(
        &self,
        action: ServiceAction,
    ) -> MangosteenResult<ServiceStatus> {
        let Some(s) = self.read_service_installation()? else {
            if matches!(action, ServiceAction::Status | ServiceAction::Uninstall) {
                return Ok(ServiceStatus::not_installed());
            }
            return fail("尚未安装用户服务；运行 mgs service install");
        };
        self.ensure_manager(s.manager).await?;
        if action == ServiceAction::Status {
            return self.status(&s, true).await;
        }
        if matches!(action, ServiceAction::Start | ServiceAction::Restart) {
            if action == ServiceAction::Start {
                let current = self.status(&s, false).await?;
                if current.healthy {
                    if s.manager == ServiceManagerKind::Systemd {
                        let lr = probe_user_linger(&self.linger_probe_options()).await;
                        return Ok(Self::with_linger(current, lr));
                    }
                    return Ok(current);
                }
            }
            return self
                .start_internal(&s, action == ServiceAction::Restart, true)
                .await;
        }

        self.stop_internal(&s, action == ServiceAction::Uninstall)
            .await?;
        if action == ServiceAction::Stop {
            return self.status(&s, true).await;
        }

        // Revalidate ownership after external commands, before removing either file.
        self.read_service_installation()?;
        fs::remove_file(&s.definition_path).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("删除服务定义失败: {err}"),
            )
        })?;
        if s.manager == ServiceManagerKind::Systemd
            && let Err(err) = self.checked(s.manager, &["daemon-reload"]).await
        {
            // Restore stopped definition exclusively so installation stays diagnosable.
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(if s.proxy_env.is_some() { 0o600 } else { 0o644 });
            }
            if let Ok(rendered) = render_service_definition(&s)
                && let Err(restore_err) = opts
                    .open(&s.definition_path)
                    .and_then(|mut f| f.write_all(rendered.as_bytes()))
            {
                return fail(format!(
                    "{}\n恢复已停用的服务定义失败: {restore_err}",
                    err.message
                ));
            }
            return Err(err);
        }
        fs::remove_file(&self.config_path).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("删除服务安装记录失败: {err}"),
            )
        })?;
        Ok(ServiceStatus::not_installed())
    }
}

// ---------------------------------------------------------------------------
// `mgs service hold` — WSL/logon keepalive probe loop
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceHoldProbeResult {
    pub state: String, // "healthy" | "unavailable"
    pub url: Option<String>,
    pub runtime_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub type HoldProbeFuture = Pin<Box<dyn Future<Output = ServiceHoldProbeResult> + Send>>;
pub type HoldProbeFn = Arc<dyn Fn() -> HoldProbeFuture + Send + Sync>;

pub struct ServiceHoldOptions {
    pub interval_ms: u64,
    pub as_json: bool,
    pub hub_dir: PathBuf,
    pub installation: Option<ServiceInstallation>,
    pub probe: Option<HoldProbeFn>,
    pub write: Arc<dyn Fn(&str) + Send + Sync>,
    pub shutdown_rx: Option<tokio::sync::oneshot::Receiver<String>>,
}

async fn probe_local_hub_for_hold(
    hub_dir: &Path,
    installation: Option<&ServiceInstallation>,
) -> ServiceHoldProbeResult {
    let mut candidates: Vec<(String, u16, Option<u32>, String)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut add_candidate = |host: String, port: u16, expected_pid: Option<u32>| {
        if port == 0 {
            return;
        }
        let key = format!(
            "{host}:{port}:{}",
            expected_pid.map(|p| p.to_string()).unwrap_or_default()
        );
        if seen.insert(key) {
            let url = hub_bind_url(&host, port);
            candidates.push((host, port, expected_pid, url));
        }
    };

    if let Some(daemon) = read_daemon_info_in_hub(hub_dir)
        && is_process_alive(daemon.pid)
    {
        let host = if !daemon.hostname.trim().is_empty() {
            daemon.hostname.clone()
        } else {
            Url::parse(&daemon.url)
                .ok()
                .and_then(|u| u.host_str().map(ToString::to_string))
                .unwrap_or_else(|| "127.0.0.1".to_string())
        };
        add_candidate(host, daemon.port, Some(daemon.pid));
    }

    if let Some(inst) = installation {
        add_candidate(
            inst.host.clone().unwrap_or_else(|| "127.0.0.1".to_string()),
            inst.port,
            None,
        );
    }

    if let Ok(Some(lock)) = read_runtime_lock_record(Some(hub_dir))
        && let Some(port) = lock.port
        && is_process_alive(lock.pid)
    {
        add_candidate("127.0.0.1".to_string(), port, Some(lock.pid));
    }

    if candidates.is_empty() {
        return ServiceHoldProbeResult {
            state: "unavailable".to_string(),
            url: None,
            runtime_id: None,
            error: Some("本机服务未运行".to_string()),
        };
    }

    let mut last_error = "本机服务不可达".to_string();
    for (host, port, expected_pid, url) in &candidates {
        match get_local_hub_json(
            host,
            *port,
            "/api/health",
            hub_dir,
            Duration::from_millis(1_500),
        )
        .await
        {
            Ok(body) => {
                let ok = body.get("ok").and_then(Value::as_bool) == Some(true);
                let server_pid = body.get("serverPid").and_then(Value::as_u64);
                let pid_matches = expected_pid.is_none()
                    || server_pid.is_none()
                    || server_pid == expected_pid.map(u64::from);
                if ok && pid_matches {
                    let runtime_id = body
                        .get("runtimeId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                        .or_else(|| read_runtime_id(Some(hub_dir)).ok().flatten());
                    return ServiceHoldProbeResult {
                        state: "healthy".to_string(),
                        url: Some(url.clone()),
                        runtime_id,
                        error: None,
                    };
                }
                last_error = "健康检查未通过".to_string();
            }
            Err(err) => {
                last_error = err.message;
            }
        }
    }

    ServiceHoldProbeResult {
        state: "unavailable".to_string(),
        url: candidates.first().map(|c| c.3.clone()),
        runtime_id: None,
        error: Some(last_error),
    }
}

pub async fn run_service_hold(options: ServiceHoldOptions) -> i32 {
    let mut last_fingerprint: Option<String> = None;
    let interval = Duration::from_millis(options.interval_ms);
    let mut shutdown_rx = options.shutdown_rx;

    let stop_signal_name: String;
    loop {
        let result = match &options.probe {
            Some(f) => f().await,
            None => probe_local_hub_for_hold(&options.hub_dir, options.installation.as_ref()).await,
        };
        let fp = format!(
            "{}|{}|{}|{}",
            result.state,
            result.url.as_deref().unwrap_or(""),
            result.runtime_id.as_deref().unwrap_or(""),
            result.error.as_deref().unwrap_or("")
        );
        if last_fingerprint.as_deref() != Some(fp.as_str()) {
            last_fingerprint = Some(fp);
            let at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
            if options.as_json {
                let mut obj = serde_json::to_value(&result).unwrap_or_else(|_| json!({}));
                if let Some(map) = obj.as_object_mut() {
                    map.insert("event".to_string(), json!("status"));
                    map.insert("at".to_string(), json!(at));
                }
                (options.write)(&format!("{obj}\n"));
            } else if result.state == "healthy" {
                let id_part = match &result.runtime_id {
                    Some(id) => format!(" (runtimeId={id})"),
                    None => String::new(),
                };
                let target = result.url.as_deref().unwrap_or("local");
                (options.write)(&format!(
                    "[{at}] [mgs service hold] healthy — {target}{id_part}\n"
                ));
            } else {
                let reason = match &result.error {
                    Some(err) => format!(" — {err}"),
                    None => String::new(),
                };
                (options.write)(&format!("[{at}] [mgs service hold] unavailable{reason}\n"));
            }
        }

        if let Some(rx) = shutdown_rx.as_mut() {
            tokio::select! {
                res = rx => {
                    stop_signal_name = res.unwrap_or_else(|_| "ABORT".to_string());
                    break;
                }
                _ = tokio::time::sleep(interval) => {}
            }
        } else {
            tokio::select! {
                sig = wait_os_shutdown_signal() => {
                    stop_signal_name = sig;
                    break;
                }
                _ = tokio::time::sleep(interval) => {}
            }
        }
    }

    let at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    if options.as_json {
        (options.write)(&format!(
            "{}\n",
            json!({
                "event": "stopped",
                "signal": stop_signal_name,
                "at": at,
            })
        ));
    } else {
        (options.write)(&format!(
            "[{at}] [mgs service hold] stopped ({stop_signal_name})\n"
        ));
    }
    0
}

/// Waits for OS `SIGINT` or `SIGTERM` (Unix) / `Ctrl+C` (Windows) and returns the signal name.
pub async fn wait_os_shutdown_signal() -> String {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        let mut sigint = signal(SignalKind::interrupt()).ok();
        match (sigterm.as_mut(), sigint.as_mut()) {
            (Some(t), Some(i)) => {
                tokio::select! {
                    _ = t.recv() => "SIGTERM".to_string(),
                    _ = i.recv() => "SIGINT".to_string(),
                }
            }
            (Some(t), None) => {
                let _ = t.recv().await;
                "SIGTERM".to_string()
            }
            (None, Some(i)) => {
                let _ = i.recv().await;
                "SIGINT".to_string()
            }
            (None, None) => {
                let _ = tokio::signal::ctrl_c().await;
                "SIGINT".to_string()
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
        "SIGINT".to_string()
    }
}
