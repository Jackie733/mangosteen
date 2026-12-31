//! Background Hub daemon lifecycle (`startDaemon`, `stopDaemon`, health probing, LAN URL discovery,
//! and cross-platform browser opening).
//!
//! Mirrors `src/cli/daemon.ts` with 100% parity.

use std::fs::{self, OpenOptions};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use mgs_core::fs::{create_dir_all_with_mode, is_process_alive};
use mgs_core::shell::default_hub_port;
use mgs_hub::registry::{
    hub_log_path_in_hub, read_daemon_info_in_hub, read_hub_config_in_hub, remove_daemon_info_in_hub,
};
use mgs_hub::types::DaemonInfo;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use url::Url;

use crate::hub_http::{get_local_hub_json, local_interface_addrs};

const DEFAULT_HUB_HOST: &str = "127.0.0.1";
const MAX_HUB_LOG_BYTES: u64 = 5 * 1024 * 1024;

static DAEMON_CMDLINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:\bmangosteen\b|\bmgs(?:\.exe)?\b|src[\\/]cli[\\/]index\.ts).*serve\b|\bserve\b.*--hub\b")
        .expect("valid daemon cmdline regex")
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonHealthProbe {
    pub healthy: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance_nonce: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    pub running: bool,
    pub info: Option<DaemonInfo>,
    pub projects_count: usize,
    pub active_project_id: Option<String>,
    #[serde(skip_serializing)]
    pub health: Option<DaemonHealthProbe>,
}

#[derive(Debug, Clone, Default)]
pub struct StartDaemonOptions {
    pub port: Option<u16>,
    pub hostname: Option<String>,
    pub register_root: Option<PathBuf>,
    pub hub_dir: PathBuf,
    pub exe_path: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartDaemonResult {
    pub started: bool,
    pub info: DaemonInfo,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopDaemonResult {
    pub stopped: bool,
    pub pid: Option<u32>,
}

pub async fn probe_daemon_health(info: &DaemonInfo, hub_dir: &Path) -> DaemonHealthProbe {
    if !is_process_alive(info.pid) {
        return DaemonHealthProbe {
            healthy: false,
            runtime_id: None,
            capabilities: None,
            instance_nonce: None,
        };
    }
    let host = if !info.hostname.trim().is_empty() {
        info.hostname.clone()
    } else {
        Url::parse(&info.url)
            .ok()
            .and_then(|u| u.host_str().map(ToString::to_string))
            .unwrap_or_else(|| DEFAULT_HUB_HOST.to_string())
    };
    let Ok(body) = get_local_hub_json(
        &host,
        info.port,
        "/api/health",
        hub_dir,
        Duration::from_millis(800),
    )
    .await
    else {
        return DaemonHealthProbe {
            healthy: false,
            runtime_id: None,
            capabilities: None,
            instance_nonce: None,
        };
    };

    let ok = body.get("ok").and_then(Value::as_bool) == Some(true);
    let server_pid = body.get("serverPid").and_then(Value::as_u64);
    let pid_matches = server_pid.is_none() || server_pid == Some(u64::from(info.pid));
    if !ok || !pid_matches {
        return DaemonHealthProbe {
            healthy: false,
            runtime_id: None,
            capabilities: None,
            instance_nonce: None,
        };
    }

    let runtime_id = body
        .get("runtimeId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let capabilities = body
        .get("capabilities")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .map(|v| v.as_str().map(ToString::to_string))
                .collect::<Option<Vec<String>>>()
        });
    let instance_nonce = body
        .get("instanceNonce")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    DaemonHealthProbe {
        healthy: true,
        runtime_id,
        capabilities,
        instance_nonce,
    }
}

pub async fn is_daemon_healthy(info: &DaemonInfo, hub_dir: &Path) -> bool {
    probe_daemon_health(info, hub_dir).await.healthy
}

pub async fn get_daemon_status_with_health(hub_dir: &Path) -> DaemonStatus {
    let cfg = read_hub_config_in_hub(hub_dir);
    let info = read_daemon_info_in_hub(hub_dir);
    let health = match info.as_ref() {
        Some(di) => Some(probe_daemon_health(di, hub_dir).await),
        None => None,
    };
    let running = health.as_ref().is_some_and(|h| h.healthy);
    if let Some(ref di) = info
        && !running
        && !is_process_alive(di.pid)
    {
        remove_daemon_info_in_hub(hub_dir, Some(di.pid));
    }
    DaemonStatus {
        running,
        info: if running { info } else { None },
        projects_count: cfg.projects.len(),
        active_project_id: cfg.active_project_id,
        health: if running { health } else { None },
    }
}

pub async fn get_daemon_status(hub_dir: &Path) -> DaemonStatus {
    get_daemon_status_with_health(hub_dir).await
}

pub async fn start_daemon(options: StartDaemonOptions) -> MangosteenResult<StartDaemonResult> {
    let hub_dir = &options.hub_dir;
    if let Some(existing) = read_daemon_info_in_hub(hub_dir) {
        if is_daemon_healthy(&existing, hub_dir).await {
            return Ok(StartDaemonResult {
                started: false,
                info: existing,
            });
        }
        if !is_process_alive(existing.pid) {
            remove_daemon_info_in_hub(hub_dir, Some(existing.pid));
        }
    }

    create_dir_all_with_mode(hub_dir, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建 Hub 目录失败 {}: {err}", hub_dir.display()),
        )
    })?;
    let log_file = hub_log_path_in_hub(hub_dir);
    if let Ok(meta) = fs::metadata(&log_file)
        && meta.len() > MAX_HUB_LOG_BYTES
    {
        let _ = fs::write(&log_file, b"");
    }

    let out_file = open_append_private(&log_file).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("打开日志文件失败 {}: {err}", log_file.display()),
        )
    })?;
    let err_file = out_file.try_clone().map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("复制日志句柄失败: {err}"),
        )
    })?;

    let exe = match options.exe_path {
        Some(p) => p,
        None => std::env::current_exe().map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("无法确定当前可执行文件路径: {err}"),
            )
        })?,
    };
    let port = options.port.unwrap_or_else(|| default_hub_port(None));
    let hostname = options
        .hostname
        .unwrap_or_else(|| DEFAULT_HUB_HOST.to_string());

    let mut sub_args = vec![
        "serve".to_string(),
        "--hub".to_string(),
        "--port".to_string(),
        port.to_string(),
        "--host".to_string(),
        hostname,
        "--hub-dir".to_string(),
        hub_dir.to_string_lossy().into_owned(),
    ];
    if let Some(ref root) = options.register_root {
        sub_args.push("--root".to_string());
        sub_args.push(root.to_string_lossy().into_owned());
    }

    let mut cmd = StdCommand::new(&exe);
    cmd.args(&sub_args)
        .stdin(Stdio::null())
        .stdout(Stdio::from(out_file))
        .stderr(Stdio::from(err_file))
        // Strip service-manager markers inherited from a hosted parent so CLI-spawned daemons
        // are not misclassified as externally managed services.
        .env_remove("INVOCATION_ID")
        .env_remove("XPC_SERVICE_NAME")
        .env("MANGOSTEEN_HUB_DIR", hub_dir);

    if let Some(home) = dirs::home_dir() {
        cmd.current_dir(home);
    }

    configure_detached(&mut cmd);

    let _child = cmd.spawn().map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("启动 Mangosteen Hub 后台进程失败: {err}"),
        )
    })?;

    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if let Some(info) = read_daemon_info_in_hub(hub_dir)
            && is_daemon_healthy(&info, hub_dir).await
        {
            return Ok(StartDaemonResult {
                started: true,
                info,
            });
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }

    Err(MangosteenError::new(
        MangosteenErrorCode::ExecutionFailed,
        format!(
            "启动 Mangosteen Hub 后台守护进程超时，请检查日志: {}",
            log_file.display()
        ),
    ))
}

fn open_append_private(path: &Path) -> std::io::Result<fs::File> {
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn configure_detached(cmd: &mut StdCommand) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: `setsid` is async-signal-safe and detaches the daemon into a new session.
        unsafe {
            cmd.pre_exec(|| {
                let _ = libc::setsid();
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS | CREATE_NO_WINDOW);
    }
}

fn is_likely_mangosteen_daemon_pid(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let out = StdCommand::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &format!(
                    "(Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\").CommandLine"
                ),
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output();
        let Ok(out) = out else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        let cmdline = String::from_utf8_lossy(&out.stdout).trim().to_string();
        !cmdline.is_empty() && DAEMON_CMDLINE_RE.is_match(&cmdline)
    }
    #[cfg(not(windows))]
    {
        let out = StdCommand::new("ps")
            .args(["-o", "args=", "-p", &pid.to_string()])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output();
        let Ok(out) = out else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        let cmdline = String::from_utf8_lossy(&out.stdout).trim().to_string();
        !cmdline.is_empty() && DAEMON_CMDLINE_RE.is_match(&cmdline)
    }
}

pub fn send_process_signal(pid: u32, force: bool) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
        // SAFETY: POSIX `kill` with a validated non-zero PID.
        unsafe { libc::kill(pid as libc::pid_t, sig) == 0 }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut args = vec!["/PID".to_string(), pid.to_string(), "/T".to_string()];
        if force {
            args.push("/F".to_string());
        }
        StdCommand::new("taskkill.exe")
            .args(&args)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}

fn current_parent_pid() -> Option<u32> {
    #[cfg(unix)]
    {
        // SAFETY: `libc::getppid()` is always safe to call.
        Some(unsafe { libc::getppid() } as u32)
    }
    #[cfg(not(unix))]
    {
        None
    }
}

pub async fn stop_daemon(hub_dir: &Path) -> StopDaemonResult {
    let Some(info) = read_daemon_info_in_hub(hub_dir) else {
        return StopDaemonResult {
            stopped: false,
            pid: None,
        };
    };
    if !is_process_alive(info.pid) {
        remove_daemon_info_in_hub(hub_dir, Some(info.pid));
        return StopDaemonResult {
            stopped: false,
            pid: Some(info.pid),
        };
    }

    let parent_hub_pid = std::env::var("MANGOSTEEN_HUB_PID")
        .ok()
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|&p| p > 0);
    let self_pid = std::process::id();
    let ppid = current_parent_pid();
    if info.managed_service == Some(true)
        || info.pid == self_pid
        || ppid == Some(info.pid)
        || parent_hub_pid == Some(info.pid)
    {
        return StopDaemonResult {
            stopped: false,
            pid: Some(info.pid),
        };
    }

    // Guard against PID reuse: only signal if it responds as our healthy Hub
    // or its OS command line matches a Mangosteen Hub server invocation.
    let verified_hub =
        is_daemon_healthy(&info, hub_dir).await || is_likely_mangosteen_daemon_pid(info.pid);
    if !verified_hub {
        remove_daemon_info_in_hub(hub_dir, Some(info.pid));
        return StopDaemonResult {
            stopped: false,
            pid: Some(info.pid),
        };
    }

    if !send_process_signal(info.pid, false) {
        remove_daemon_info_in_hub(hub_dir, Some(info.pid));
        return StopDaemonResult {
            stopped: false,
            pid: Some(info.pid),
        };
    }

    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        if !is_process_alive(info.pid) {
            remove_daemon_info_in_hub(hub_dir, Some(info.pid));
            return StopDaemonResult {
                stopped: true,
                pid: Some(info.pid),
            };
        }
        tokio::time::sleep(Duration::from_millis(60)).await;
    }

    let _ = send_process_signal(info.pid, true);
    remove_daemon_info_in_hub(hub_dir, Some(info.pid));
    StopDaemonResult {
        stopped: true,
        pid: Some(info.pid),
    }
}

pub fn open_url_in_browser(url: &str) {
    #[cfg(windows)]
    {
        let mut cmd = StdCommand::new("cmd.exe");
        cmd.args(["/c", "start", "", url])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_detached(&mut cmd);
        let _ = cmd.spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = StdCommand::new("open");
        cmd.arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = cmd.spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let wsl_cmd = Path::new("/mnt/c/Windows/System32/cmd.exe");
        if wsl_cmd.exists() {
            let _ = StdCommand::new(wsl_cmd)
                .args(["/c", "start", "", url])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        } else {
            let _ = StdCommand::new("xdg-open")
                .arg(url)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
    }
}

/// Human-reachable LAN URL for wildcard binds; `None` for loopback/specific binds.
pub fn lan_url_for(hostname: &str, port: u16) -> Option<String> {
    if hostname != "0.0.0.0" && hostname != "::" && hostname != "[::]" {
        return None;
    }
    for addr in local_interface_addrs() {
        if let IpAddr::V4(v4) = addr
            && !v4.is_loopback()
            && !v4.is_unspecified()
        {
            return Some(format!("http://{v4}:{port}"));
        }
    }
    None
}
