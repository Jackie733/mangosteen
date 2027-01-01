//! Sandbox preview process lifecycle, OS-verified port ownership, and anti-SSRF management.
//!
//! Mirrors `src/hub/preview.ts` with 100% functional, security, and behavioral parity:
//! - Zero-config `package.json` `dev` script detection (bun/pnpm/yarn/npm)
//! - ANSI stripping & conflict-aware candidate port extraction
//! - Fail-closed OS socket-table `-pgid` / descendant loopback host verification
//!   (Linux `/proc`, macOS `lsof`+`ps`, Windows `resolve_windows_owned_loopback_hosts`)
//! - Sanitized child env (`EnvSanitizePurpose::Preview`), process-group reaping (`SIGTERM` -> `SIGKILL`)
//! - Concurrent start coalescing, 16 KiB sanitized log tailing, idle timeout reaping, and anti-SSRF
//!   `is_active_port` / `touch_active_port` gates

use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::{IpAddr, SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mgs_core::fs::{canonical_root, is_process_alive};
use mgs_core::process_tree::configure_tokio_process_group;
#[cfg(unix)]
use mgs_core::process_tree::is_process_group_alive;
use mgs_core::shell::{ShellResolveDeps, resolve_execution_shell};
use mgs_core::task_engine::{EnvSanitizePurpose, SanitizeEnvOptions, build_sanitized_child_env};
use mgs_core::validate::sanitize_output;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::net::TcpStream;
use tokio::process::Command as TokioCommand;
use tokio::sync::watch;
use tokio::task::JoinHandle;

pub const MAX_LOG_TAIL_CHARS: usize = 16 * 1024;
pub const DEFAULT_IDLE_TIMEOUT_MS: u64 = 15 * 60 * 1000;
pub const DEFAULT_READY_TIMEOUT_MS: u64 = 45_000;
const MAX_LINE_BUF_CHARS: usize = 8192;

static ANSI_ESCAPE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)").expect("valid regex")
});

static LOCAL_URL_PORT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{2,5})\b")
        .expect("valid regex")
});

static PORT_CONFLICT_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:already\s+in\s+use|in\s+use|EADDRINUSE|trying\s+another)\b")
        .expect("valid regex")
});

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxPreviewState {
    Idle,
    Starting,
    Running,
    Failed,
    Stopped,
}

impl SandboxPreviewState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxPreviewInfo {
    pub project_root: String,
    pub task_id: String,
    pub code_root: String,
    pub command: String,
    pub state: SandboxPreviewState,
    pub port: Option<u16>,
    pub url: Option<String>,
    pub pid: Option<u32>,
    pub started_at: Option<i64>,
    pub last_access_at: Option<i64>,
    pub idle_timeout_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_tail: Option<String>,
}

impl SandboxPreviewInfo {
    /// Converts into the compact mobile wire summary (`mgs_protocol::SandboxPreviewInfo`).
    pub fn to_mobile_info(&self) -> mgs_protocol::SandboxPreviewInfo {
        mgs_protocol::SandboxPreviewInfo {
            state: self.state.as_str().to_string(),
            port: self.port,
            url: self.url.clone(),
            command: (!self.command.is_empty()).then(|| self.command.clone()),
            error: self.error.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopPreviewReason {
    Manual,
    IdleTimeout,
    Cleanup,
    Shutdown,
}

#[derive(Debug, Clone)]
pub struct StartPreviewInput {
    pub project_root: PathBuf,
    pub task_id: String,
    pub code_root: PathBuf,
    pub command: String,
    pub expected_worktree_path: Option<PathBuf>,
    pub expected_branch: Option<String>,
    pub idle_timeout_ms: Option<u64>,
    pub ready_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TouchPreviewResult {
    pub touched: bool,
    pub preview: SandboxPreviewInfo,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StopPreviewResult {
    pub stopped: bool,
    pub preview: SandboxPreviewInfo,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivePreviewTarget {
    pub host: String,
    pub port: u16,
}

pub type ExcludedPortsFn = Arc<dyn Fn() -> HashSet<u16> + Send + Sync>;
pub type PreviewChangeCallback = Arc<dyn Fn(SandboxPreviewInfo) + Send + Sync>;

#[derive(Clone)]
pub struct PreviewManagerOptions {
    pub bind_host: String,
    pub default_idle_timeout_ms: u64,
    pub ready_timeout_ms: u64,
    /// Ports that must NEVER be accepted by port sniffing (e.g. Hub's own listening port).
    pub get_excluded_ports: Option<ExcludedPortsFn>,
    pub on_change: Option<PreviewChangeCallback>,
}

impl Default for PreviewManagerOptions {
    fn default() -> Self {
        Self {
            bind_host: "127.0.0.1".to_string(),
            default_idle_timeout_ms: DEFAULT_IDLE_TIMEOUT_MS,
            ready_timeout_ms: DEFAULT_READY_TIMEOUT_MS,
            get_excluded_ports: None,
            on_change: None,
        }
    }
}

pub fn strip_ansi_codes(text: &str) -> String {
    ANSI_ESCAPE_RE.replace_all(text, "").into_owned()
}

/// Extracts candidate local TCP ports from a single stdout/stderr log line after stripping ANSI codes.
/// Intentionally ignores lines reporting port conflicts (e.g. Vite "Port 5173 is in use, trying another...").
pub fn extract_candidate_ports_from_line(raw_line: &str) -> Vec<u16> {
    let clean = strip_ansi_codes(raw_line);
    if clean.is_empty() || PORT_CONFLICT_LINE_RE.is_match(&clean) {
        return Vec::new();
    }
    let mut ports = Vec::new();
    for cap in LOCAL_URL_PORT_RE.captures_iter(&clean) {
        if let Some(m) = cap.get(1)
            && let Ok(port) = m.as_str().parse::<u16>()
            && port >= 1
        {
            ports.push(port);
        }
    }
    ports
}

/// Zero-config preview command detector: inspects `package.json` for a `dev` script (or web
/// `start` script) and picks the repository's package manager based on lockfiles (`bun`, `pnpm`,
/// `yarn`, fallback `npm`), then falls back to Django `manage.py` or a root static `index.html`.
pub fn detect_default_preview_command(code_root: &Path) -> Option<String> {
    let pkg_path = code_root.join("package.json");
    if let Ok(raw) = std::fs::read_to_string(&pkg_path)
        && raw.len() <= 512 * 1024
        && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
        && let Some(scripts) = parsed.get("scripts").and_then(Value::as_object)
    {
        let pm_run = |script: &str| -> String {
            if code_root.join("bun.lock").exists() || code_root.join("bun.lockb").exists() {
                format!("bun run {script}")
            } else if code_root.join("pnpm-lock.yaml").exists() {
                format!("pnpm run {script}")
            } else if code_root.join("yarn.lock").exists() {
                format!("yarn {script}")
            } else {
                format!("npm run {script}")
            }
        };

        if let Some(dev_script) = scripts.get("dev").and_then(Value::as_str)
            && !dev_script.trim().is_empty()
        {
            return Some(pm_run("dev"));
        }

        if let Some(start_script) = scripts.get("start").and_then(Value::as_str) {
            let lower = start_script.trim().to_ascii_lowercase();
            let looks_like_web_dev = [
                "vite",
                "next ",
                "astro",
                "react-scripts",
                "webpack",
                "parcel",
                "nuxt",
                "svelte",
                "ng serve",
                "storybook",
                "expo",
            ]
            .iter()
            .any(|needle| lower.contains(needle));
            if looks_like_web_dev {
                return Some(pm_run("start"));
            }
        }
    }

    if code_root.join("manage.py").is_file() {
        #[cfg(windows)]
        return Some("python manage.py runserver 127.0.0.1:%PORT%".to_string());
        #[cfg(not(windows))]
        return Some("python3 manage.py runserver 127.0.0.1:$PORT".to_string());
    }
    if code_root.join("index.html").is_file() {
        #[cfg(windows)]
        return Some("python -m http.server %PORT% --bind 127.0.0.1".to_string());
        #[cfg(not(windows))]
        return Some("python3 -m http.server $PORT --bind 127.0.0.1".to_string());
    }
    None
}

pub fn format_preview_url(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("http://[{host}]:{port}")
    } else {
        format!("http://{host}:{port}")
    }
}

#[cfg(target_os = "linux")]
const PROC_IPV4_LOOPBACK_HEX: &str = if cfg!(target_endian = "little") {
    "0100007F"
} else {
    "7F000001"
};
#[cfg(target_os = "linux")]
const PROC_IPV4_ANY_HEX: &str = "00000000";
#[cfg(target_os = "linux")]
const PROC_IPV6_LOOPBACK_HEX: &str = if cfg!(target_endian = "little") {
    "00000000000000000000000001000000"
} else {
    "00000000000000000000000000000001"
};
#[cfg(target_os = "linux")]
const PROC_IPV6_ANY_HEX: &str = "00000000000000000000000000000000";
#[cfg(target_os = "linux")]
const PROC_IPV6_V4MAPPED_LOOPBACK_HEX: &str = if cfg!(target_endian = "little") {
    "0000000000000000FFFF00000100007F"
} else {
    "00000000000000000000FFFF7F000001"
};
#[cfg(target_os = "linux")]
const PROC_IPV6_V4MAPPED_ANY_HEX: &str = if cfg!(target_endian = "little") {
    "0000000000000000FFFF000000000000"
} else {
    "00000000000000000000FFFF00000000"
};

/// Resolves the exact loopback host addresses (`"127.0.0.1"` / `"::1"`) on `port` that are actively
/// listened on by a process belonging to `root_pid`'s process group (`-pgid` or descendant tree),
/// and NEVER by the Hub process itself.
/// Only verifies the exact address family owned by the child (e.g. a listener on `[::1]:port`
/// authorizes `"::1"` only, never an unrelated IPv4 listener on `127.0.0.1:port`).
/// Fail-closed (`[]`) on unknown/unreadable OS state to prevent SSRF via spoofed stdout URLs.
pub fn resolve_owned_loopback_hosts_for_process_group(
    root_pid: u32,
    port: u16,
) -> Vec<&'static str> {
    let current_pid = std::process::id();
    if root_pid <= 1 || root_pid == current_pid || port == 0 {
        return Vec::new();
    }

    #[cfg(target_os = "linux")]
    {
        resolve_linux_owned_loopback_hosts(root_pid, current_pid, port)
    }

    #[cfg(target_os = "macos")]
    {
        resolve_macos_owned_loopback_hosts(root_pid, current_pid, port)
    }

    #[cfg(windows)]
    {
        mgs_core::process_tree::resolve_windows_owned_loopback_hosts(root_pid, port, None)
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        Vec::new()
    }
}

#[cfg(target_os = "linux")]
fn resolve_linux_owned_loopback_hosts(
    root_pid: u32,
    current_pid: u32,
    port: u16,
) -> Vec<&'static str> {
    let Ok(proc_entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };

    let mut group_pids = HashSet::<u32>::new();
    let mut parent_by_pid = HashMap::<u32, u32>::new();

    for entry in proc_entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(pid) = name_str.parse::<u32>() else {
            continue;
        };
        if pid == current_pid {
            continue;
        }
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            continue;
        };
        let Some(close_paren) = stat.rfind(')') else {
            continue;
        };
        let rest = stat.get(close_paren + 2..).unwrap_or("");
        let mut fields = rest.split_whitespace();
        let _state = fields.next();
        let ppid = fields.next().and_then(|s| s.parse::<u32>().ok());
        let pgrp = fields.next().and_then(|s| s.parse::<u32>().ok());
        if let Some(pp) = ppid {
            parent_by_pid.insert(pid, pp);
        }
        if pid == root_pid || pgrp == Some(root_pid) {
            group_pids.insert(pid);
        }
    }

    // Include descendants even if a child created a sub-process-group.
    let all_pids: Vec<u32> = parent_by_pid.keys().copied().collect();
    for pid in all_pids {
        if group_pids.contains(&pid) {
            continue;
        }
        let mut cur = Some(pid);
        for _ in 0..16 {
            let Some(c) = cur else {
                break;
            };
            let Some(&parent) = parent_by_pid.get(&c) else {
                break;
            };
            if parent <= 1 || parent == current_pid {
                break;
            }
            if parent == root_pid || group_pids.contains(&parent) {
                group_pids.insert(pid);
                break;
            }
            cur = Some(parent);
        }
    }

    if group_pids.is_empty() {
        return Vec::new();
    }

    let mut socket_inodes = HashSet::<String>::new();
    for pid in &group_pids {
        let Ok(fds) = std::fs::read_dir(format!("/proc/{pid}/fd")) else {
            continue;
        };
        for fd in fds.flatten() {
            let Ok(link) = std::fs::read_link(fd.path()) else {
                continue;
            };
            let link_str = link.to_string_lossy();
            if let Some(rest) = link_str.strip_prefix("socket:[")
                && let Some(inode) = rest.strip_suffix(']')
                && !inode.is_empty()
                && inode.bytes().all(|b| b.is_ascii_digit())
            {
                socket_inodes.insert(inode.to_string());
            }
        }
    }

    if socket_inodes.is_empty() {
        return Vec::new();
    }

    let mut owned_set = HashSet::<&'static str>::new();
    let mut owned_vec = Vec::<&'static str>::new();
    let port_hex = format!("{port:04X}");

    for proc_file in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(content) = std::fs::read_to_string(proc_file) else {
            continue;
        };
        for line in content.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 10 {
                continue;
            }
            let local_addr = cols[1];
            let state = cols[3];
            let inode = cols[9];
            if state != "0A" {
                continue;
            }
            let Some((ip_part, port_part)) = local_addr.rsplit_once(':') else {
                continue;
            };
            if !port_part.eq_ignore_ascii_case(&port_hex) || !socket_inodes.contains(inode) {
                continue;
            }
            let ip_hex = ip_part.to_ascii_uppercase();
            if proc_file == "/proc/net/tcp" {
                if (ip_hex == PROC_IPV4_LOOPBACK_HEX || ip_hex == PROC_IPV4_ANY_HEX)
                    && owned_set.insert("127.0.0.1")
                {
                    owned_vec.push("127.0.0.1");
                }
            } else if ip_hex == PROC_IPV6_LOOPBACK_HEX || ip_hex == PROC_IPV6_ANY_HEX {
                if owned_set.insert("::1") {
                    owned_vec.push("::1");
                }
            } else if (ip_hex == PROC_IPV6_V4MAPPED_LOOPBACK_HEX
                || ip_hex == PROC_IPV6_V4MAPPED_ANY_HEX)
                && owned_set.insert("127.0.0.1")
            {
                owned_vec.push("127.0.0.1");
            }
        }
    }

    owned_vec
}

#[cfg(target_os = "macos")]
fn resolve_macos_owned_loopback_hosts(
    root_pid: u32,
    current_pid: u32,
    port: u16,
) -> Vec<&'static str> {
    let Ok(output) = std::process::Command::new("lsof")
        .args(["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-Fptn"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let out = String::from_utf8_lossy(&output.stdout);
    let mut owned_set = HashSet::<&'static str>::new();
    let mut owned_vec = Vec::<&'static str>::new();
    let mut pid_owned_cache = HashMap::<u32, bool>::new();

    let mut is_pid_owned = |pid: u32| -> bool {
        if pid <= 1 || pid == current_pid {
            return false;
        }
        if let Some(&cached) = pid_owned_cache.get(&pid) {
            return cached;
        }
        let owned = if pid == root_pid {
            true
        } else {
            std::process::Command::new("ps")
                .args(["-o", "pgid=", "-p", &pid.to_string()])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| {
                    String::from_utf8_lossy(&o.stdout)
                        .trim()
                        .parse::<u32>()
                        .ok()
                })
                == Some(root_pid)
        };
        pid_owned_cache.insert(pid, owned);
        owned
    };

    let mut current_p: Option<u32> = None;
    let mut current_family = String::new();
    let suffix = format!(":{port}");
    for line in out.lines() {
        if line.is_empty() {
            continue;
        }
        let tag = &line[..1];
        let value = line[1..].trim();
        match tag {
            "p" => {
                current_p = value.parse::<u32>().ok();
                current_family.clear();
            }
            "t" => {
                current_family = value.to_string();
            }
            "n" => {
                if let Some(p) = current_p
                    && is_pid_owned(p)
                    && let Some(host_part) = value.strip_suffix(&suffix)
                {
                    if host_part == "127.0.0.1"
                        || host_part == "0.0.0.0"
                        || (host_part == "*" && current_family == "IPv4")
                    {
                        if owned_set.insert("127.0.0.1") {
                            owned_vec.push("127.0.0.1");
                        }
                    } else if (host_part == "[::1]"
                        || host_part == "[::]"
                        || (host_part == "*" && current_family == "IPv6"))
                        && owned_set.insert("::1")
                    {
                        owned_vec.push("::1");
                    }
                }
            }
            _ => {}
        }
    }
    owned_vec
}

/// Verifies via OS socket tables that `port` (and optionally an exact loopback `host`) is actively
/// listened on by a process belonging to `root_pid`'s process group (`-pgid` or descendant tree),
/// and NEVER by the Hub process itself.
pub fn verify_port_owned_by_process_group(root_pid: u32, port: u16, host: Option<&str>) -> bool {
    let hosts = resolve_owned_loopback_hosts_for_process_group(root_pid, port);
    match host {
        Some(h) => hosts.contains(&h),
        None => !hosts.is_empty(),
    }
}

pub fn allocate_free_port(host: &str) -> MangosteenResult<u16> {
    let ip: IpAddr = host
        .parse()
        .unwrap_or(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST));
    let listener = TcpListener::bind(SocketAddr::new(ip, 0)).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("无法分配空闲预览端口: {err}"),
        )
    })?;
    let port = listener
        .local_addr()
        .map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("无法分配空闲预览端口: {err}"),
            )
        })?
        .port();
    drop(listener);
    Ok(port)
}

pub async fn probe_tcp_port(host: &str, port: u16, timeout_ms: u64) -> bool {
    let addr = if let Ok(ip) = host.parse::<IpAddr>() {
        SocketAddr::new(ip, port).to_string()
    } else if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    tokio::time::timeout(Duration::from_millis(timeout_ms), TcpStream::connect(&addr))
        .await
        .map(|res| res.is_ok())
        .unwrap_or(false)
}

fn append_log_tail(current: &str, chunk: &str) -> String {
    let clean = sanitize_output(chunk, MAX_LOG_TAIL_CHARS).text;
    if clean.is_empty() {
        return current.to_string();
    }
    let mut combined = String::with_capacity(current.len() + clean.len());
    combined.push_str(current);
    combined.push_str(&clean);
    if combined.len() <= MAX_LOG_TAIL_CHARS {
        return combined;
    }
    let mut start = combined.len() - MAX_LOG_TAIL_CHARS;
    while start < combined.len() && !combined.is_char_boundary(start) {
        start += 1;
    }
    combined[start..].to_string()
}

fn reap_process_group(pid: Option<u32>, child_already_exited: bool) {
    let Some(pid) = pid.filter(|&p| p > 0) else {
        return;
    };

    #[cfg(windows)]
    {
        mgs_core::process_tree::terminate_windows_process_tree(pid, child_already_exited, None);
        if !child_already_exited {
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1500));
                mgs_core::process_tree::terminate_windows_process_tree(pid, true, None);
            });
        }
    }

    #[cfg(unix)]
    {
        if child_already_exited && !is_process_group_alive(pid) {
            return;
        }
        let pgid = -(pid as libc::pid_t);
        let mut alive = unsafe { libc::kill(pgid, libc::SIGTERM) == 0 };
        if !alive && !child_already_exited {
            alive = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) == 0 };
        }
        if alive {
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1500));
                if is_process_group_alive(pid) {
                    unsafe {
                        let _ = libc::kill(pgid, libc::SIGKILL);
                    }
                } else if is_process_alive(pid) {
                    unsafe {
                        let _ = libc::kill(pid as libc::pid_t, libc::SIGKILL);
                    }
                }
            });
        }
    }
}

struct PreviewEntryState {
    key: String,
    project_root: String,
    task_id: String,
    code_root: String,
    command: String,
    state: SandboxPreviewState,
    host: String,
    port: Option<u16>,
    url: Option<String>,
    pid: Option<u32>,
    started_at: Option<i64>,
    last_access_at: Option<i64>,
    idle_timeout_ms: u64,
    idle_task: Option<JoinHandle<()>>,
    log_tail: String,
    error: Option<String>,
    stopping: bool,
    child_exited: bool,
    exit_code: Option<i32>,
    spawn_error: Option<String>,
    starting_rx: Option<watch::Receiver<Option<MangosteenResult<SandboxPreviewInfo>>>>,
    candidate_ports: HashSet<u16>,
    stdout_line_buf: String,
    stderr_line_buf: String,
}

impl PreviewEntryState {
    fn to_snapshot(&self) -> SandboxPreviewInfo {
        SandboxPreviewInfo {
            project_root: self.project_root.clone(),
            task_id: self.task_id.clone(),
            code_root: self.code_root.clone(),
            command: self.command.clone(),
            state: self.state,
            port: self.port,
            url: self.url.clone(),
            pid: self.pid,
            started_at: self.started_at,
            last_access_at: self.last_access_at,
            idle_timeout_ms: self.idle_timeout_ms,
            error: self.error.clone(),
            log_tail: (!self.log_tail.is_empty()).then(|| self.log_tail.clone()),
        }
    }

    fn clear_idle_timer(&mut self) {
        if let Some(handle) = self.idle_task.take() {
            handle.abort();
        }
    }

    fn ingest_log(&mut self, chunk: &str, is_stderr: bool) {
        self.log_tail = append_log_tail(&self.log_tail, chunk);
        let buf = if is_stderr {
            &mut self.stderr_line_buf
        } else {
            &mut self.stdout_line_buf
        };
        buf.push_str(chunk);
        let combined = std::mem::take(buf);
        let mut parts: Vec<&str> = combined.split('\n').collect();
        let raw_trailing = parts.pop().unwrap_or("");
        let trailing = raw_trailing.strip_suffix('\r').unwrap_or(raw_trailing);
        let trimmed_trailing = if trailing.len() > MAX_LINE_BUF_CHARS {
            let mut start = trailing.len() - MAX_LINE_BUF_CHARS;
            while start < trailing.len() && !trailing.is_char_boundary(start) {
                start += 1;
            }
            &trailing[start..]
        } else {
            trailing
        };
        *buf = trimmed_trailing.to_string();

        for raw_line in parts {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            for p in extract_candidate_ports_from_line(line) {
                self.candidate_ports.insert(p);
            }
        }
        if !trimmed_trailing.is_empty() {
            for p in extract_candidate_ports_from_line(trimmed_trailing) {
                self.candidate_ports.insert(p);
            }
        }
    }
}

struct PreviewManagerInner {
    entries: Mutex<HashMap<String, Arc<Mutex<PreviewEntryState>>>>,
    bind_host: String,
    default_idle_timeout_ms: u64,
    default_ready_timeout_ms: u64,
    get_excluded_ports: Option<ExcludedPortsFn>,
    on_change: Option<PreviewChangeCallback>,
}

impl PreviewManagerInner {
    fn is_excluded_port(&self, port: u16) -> bool {
        self.get_excluded_ports
            .as_ref()
            .is_some_and(|f| f().contains(&port))
    }

    fn emit_change(&self, snap: SandboxPreviewInfo) {
        if let Some(cb) = self.on_change.as_ref() {
            cb(snap);
        }
    }

    fn make_key(project_root: &Path, task_id: &str) -> MangosteenResult<(String, String)> {
        let base = canonical_root(project_root)?.to_string_lossy().to_string();
        Ok((format!("{base}::{task_id}"), base))
    }

    fn arm_idle_timer(self: &Arc<Self>, entry_arc: &Arc<Mutex<PreviewEntryState>>) {
        let (key, project_root, task_id, idle_timeout_ms) = {
            let mut st = entry_arc.lock().expect("preview entry lock poisoned");
            st.clear_idle_timer();
            if st.idle_timeout_ms == 0 || st.state != SandboxPreviewState::Running {
                return;
            }
            (
                st.key.clone(),
                st.project_root.clone(),
                st.task_id.clone(),
                st.idle_timeout_ms,
            )
        };

        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let weak_mgr = Arc::downgrade(self);
        let weak_entry = Arc::downgrade(entry_arc);
        let handle = rt.spawn(async move {
            tokio::time::sleep(Duration::from_millis(idle_timeout_ms)).await;
            let (Some(mgr), Some(entry)) = (weak_mgr.upgrade(), weak_entry.upgrade()) else {
                return;
            };
            let is_still_same_running = {
                let entries = mgr.entries.lock().expect("preview entries lock poisoned");
                entries
                    .get(&key)
                    .is_some_and(|cur| Arc::ptr_eq(cur, &entry))
                    && entry.lock().expect("preview entry lock poisoned").state
                        == SandboxPreviewState::Running
            };
            if is_still_same_running {
                let _ = mgr.stop_preview_by_base(
                    &project_root,
                    &task_id,
                    StopPreviewReason::IdleTimeout,
                );
            }
        });

        let mut st = entry_arc.lock().expect("preview entry lock poisoned");
        if st.state == SandboxPreviewState::Running && !st.stopping {
            st.idle_task = Some(handle);
        } else {
            handle.abort();
        }
    }

    fn stop_preview_by_base(
        &self,
        base: &str,
        task_id: &str,
        reason: StopPreviewReason,
    ) -> StopPreviewResult {
        let key = format!("{base}::{task_id}");
        let entry_opt = {
            let entries = self.entries.lock().expect("preview entries lock poisoned");
            entries.get(&key).cloned()
        };
        let Some(entry_arc) = entry_opt else {
            return StopPreviewResult {
                stopped: false,
                preview: SandboxPreviewInfo {
                    project_root: base.to_string(),
                    task_id: task_id.to_string(),
                    code_root: String::new(),
                    command: String::new(),
                    state: SandboxPreviewState::Idle,
                    port: None,
                    url: None,
                    pid: None,
                    started_at: None,
                    last_access_at: None,
                    idle_timeout_ms: self.default_idle_timeout_ms,
                    error: None,
                    log_tail: None,
                },
            };
        };

        let (was_active, target_pid, child_exited, snap) = {
            let mut st = entry_arc.lock().expect("preview entry lock poisoned");
            let was_active = matches!(
                st.state,
                SandboxPreviewState::Running | SandboxPreviewState::Starting
            ) || st.pid.is_some_and(is_process_alive);
            st.stopping = true;
            st.clear_idle_timer();
            let target_pid = st.pid;
            let child_exited = st.child_exited;
            st.state = SandboxPreviewState::Stopped;
            st.pid = None;
            st.port = None;
            st.url = None;
            st.error = None;
            (was_active, target_pid, child_exited, st.to_snapshot())
        };

        reap_process_group(target_pid, child_exited);

        // Prune inactive entries if cache grows past 64.
        {
            let mut entries = self.entries.lock().expect("preview entries lock poisoned");
            if entries.len() > 64 {
                let removable: Vec<String> = entries
                    .iter()
                    .filter(|(k, item)| {
                        k.as_str() != key.as_str()
                            && matches!(
                                item.lock().expect("preview entry lock poisoned").state,
                                SandboxPreviewState::Stopped
                                    | SandboxPreviewState::Failed
                                    | SandboxPreviewState::Idle
                            )
                    })
                    .map(|(k, _)| k.clone())
                    .collect();
                for k in removable {
                    entries.remove(&k);
                    if entries.len() <= 64 {
                        break;
                    }
                }
            }
        }

        if reason != StopPreviewReason::Shutdown && was_active {
            self.emit_change(snap.clone());
        }

        StopPreviewResult {
            stopped: was_active,
            preview: snap,
        }
    }

    fn stop_all(&self) {
        let targets: Vec<(String, String)> = {
            let entries = self.entries.lock().expect("preview entries lock poisoned");
            entries
                .values()
                .map(|e| {
                    let st = e.lock().expect("preview entry lock poisoned");
                    (st.project_root.clone(), st.task_id.clone())
                })
                .collect()
        };
        for (project_root, task_id) in targets {
            self.stop_preview_by_base(&project_root, &task_id, StopPreviewReason::Shutdown);
        }
        self.entries
            .lock()
            .expect("preview entries lock poisoned")
            .clear();
    }
}

impl Drop for PreviewManagerInner {
    fn drop(&mut self) {
        self.stop_all();
    }
}

#[derive(Clone)]
pub struct PreviewManager {
    inner: Arc<PreviewManagerInner>,
}

impl Default for PreviewManager {
    fn default() -> Self {
        Self::new(PreviewManagerOptions::default())
    }
}

impl PreviewManager {
    pub fn new(options: PreviewManagerOptions) -> Self {
        Self {
            inner: Arc::new(PreviewManagerInner {
                entries: Mutex::new(HashMap::new()),
                bind_host: options.bind_host,
                default_idle_timeout_ms: options.default_idle_timeout_ms,
                default_ready_timeout_ms: options.ready_timeout_ms,
                get_excluded_ports: options.get_excluded_ports,
                on_change: options.on_change,
            }),
        }
    }

    pub fn get_preview(
        &self,
        project_root: &Path,
        task_id: &str,
        command_hint: &str,
    ) -> MangosteenResult<SandboxPreviewInfo> {
        let (key, base) = PreviewManagerInner::make_key(project_root, task_id)?;
        let entry_opt = {
            let entries = self
                .inner
                .entries
                .lock()
                .expect("preview entries lock poisoned");
            entries.get(&key).cloned()
        };
        let Some(entry_arc) = entry_opt else {
            return Ok(SandboxPreviewInfo {
                project_root: base,
                task_id: task_id.to_string(),
                code_root: String::new(),
                command: command_hint.to_string(),
                state: SandboxPreviewState::Idle,
                port: None,
                url: None,
                pid: None,
                started_at: None,
                last_access_at: None,
                idle_timeout_ms: self.inner.default_idle_timeout_ms,
                error: None,
                log_tail: None,
            });
        };

        let mut st = entry_arc.lock().expect("preview entry lock poisoned");
        if st.state == SandboxPreviewState::Running && !st.pid.is_some_and(is_process_alive) {
            st.clear_idle_timer();
            st.state = SandboxPreviewState::Stopped;
            st.pid = None;
            st.port = None;
            st.url = None;
        }
        Ok(st.to_snapshot())
    }

    pub fn touch_preview(
        &self,
        project_root: &Path,
        task_id: &str,
    ) -> MangosteenResult<TouchPreviewResult> {
        let (key, base) = PreviewManagerInner::make_key(project_root, task_id)?;
        let entry_opt = {
            let entries = self
                .inner
                .entries
                .lock()
                .expect("preview entries lock poisoned");
            entries.get(&key).cloned()
        };
        let Some(entry_arc) = entry_opt else {
            return Ok(TouchPreviewResult {
                touched: false,
                preview: self.get_preview(Path::new(&base), task_id, "")?,
            });
        };

        let outcome = {
            let mut st = entry_arc.lock().expect("preview entry lock poisoned");
            if st.state == SandboxPreviewState::Running {
                if !st.pid.is_some_and(is_process_alive) {
                    st.clear_idle_timer();
                    st.state = SandboxPreviewState::Stopped;
                    st.pid = None;
                    st.port = None;
                    st.url = None;
                    (false, st.to_snapshot())
                } else {
                    st.last_access_at = Some(now_ms());
                    (true, st.to_snapshot())
                }
            } else {
                (false, st.to_snapshot())
            }
        };

        if outcome.0 {
            self.inner.arm_idle_timer(&entry_arc);
            self.inner.emit_change(outcome.1.clone());
        }
        Ok(TouchPreviewResult {
            touched: outcome.0,
            preview: outcome.1,
        })
    }

    pub async fn start_preview(
        &self,
        input: StartPreviewInput,
    ) -> MangosteenResult<SandboxPreviewInfo> {
        let (key, base) = PreviewManagerInner::make_key(&input.project_root, &input.task_id)?;
        let resolved_code_root_path = canonical_root(&input.code_root)?;
        let resolved_code_root = resolved_code_root_path.to_string_lossy().to_string();
        let clean_command = {
            let trimmed = input.command.trim();
            if !trimmed.is_empty() {
                trimmed.to_string()
            } else {
                detect_default_preview_command(&resolved_code_root_path).unwrap_or_default()
            }
        };
        if clean_command.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "项目尚未配置沙箱预览命令（worktree.previewCommand），且未检测到 package.json dev 脚本",
            )
            .with_detail("messageKey", json!("preview.errCommandNotConfigured")));
        }

        // Check for existing running/starting entry to reuse or coalesce.
        let existing_opt = {
            let entries = self
                .inner
                .entries
                .lock()
                .expect("preview entries lock poisoned");
            entries.get(&key).cloned()
        };

        if let Some(existing_arc) = existing_opt {
            let action = {
                let mut st = existing_arc.lock().expect("preview entry lock poisoned");
                if st.state == SandboxPreviewState::Running
                    && st.command == clean_command
                    && st.code_root == resolved_code_root
                    && st.pid.is_some_and(is_process_alive)
                {
                    st.last_access_at = Some(now_ms());
                    Ok(Some(st.to_snapshot()))
                } else if st.state == SandboxPreviewState::Starting
                    && st.command == clean_command
                    && st.code_root == resolved_code_root
                    && let Some(rx) = st.starting_rx.clone()
                {
                    Err(rx)
                } else {
                    Ok(None)
                }
            };

            match action {
                Ok(Some(snap)) => {
                    self.inner.arm_idle_timer(&existing_arc);
                    return Ok(snap);
                }
                Err(mut rx) => loop {
                    if let Some(res) = rx.borrow().clone() {
                        return res;
                    }
                    if rx.changed().await.is_err() {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidTransition,
                            "预览启动已被取消",
                        ));
                    }
                },
                Ok(None) => {
                    self.inner.stop_preview_by_base(
                        &base,
                        &input.task_id,
                        StopPreviewReason::Cleanup,
                    );
                }
            }
        }

        let idle_timeout_ms = input
            .idle_timeout_ms
            .unwrap_or(self.inner.default_idle_timeout_ms);
        let ready_timeout_ms = input
            .ready_timeout_ms
            .unwrap_or(self.inner.default_ready_timeout_ms);
        let started_at = now_ms();

        let (tx, rx) = watch::channel::<Option<MangosteenResult<SandboxPreviewInfo>>>(None);
        let entry_arc = Arc::new(Mutex::new(PreviewEntryState {
            key: key.clone(),
            project_root: base.clone(),
            task_id: input.task_id.clone(),
            code_root: resolved_code_root.clone(),
            command: clean_command.clone(),
            state: SandboxPreviewState::Starting,
            host: self.inner.bind_host.clone(),
            port: None,
            url: None,
            pid: None,
            started_at: Some(started_at),
            last_access_at: Some(started_at),
            idle_timeout_ms,
            idle_task: None,
            log_tail: String::new(),
            error: None,
            stopping: false,
            child_exited: false,
            exit_code: None,
            spawn_error: None,
            starting_rx: Some(rx),
            candidate_ports: HashSet::new(),
            stdout_line_buf: String::new(),
            stderr_line_buf: String::new(),
        }));

        // Reserve entry synchronously before any `.await`.
        {
            let mut entries = self
                .inner
                .entries
                .lock()
                .expect("preview entries lock poisoned");
            entries.insert(key.clone(), Arc::clone(&entry_arc));
        }

        let result = self
            .run_start_sequence(
                Arc::clone(&entry_arc),
                &key,
                &base,
                &input.task_id,
                &resolved_code_root_path,
                &clean_command,
                ready_timeout_ms,
            )
            .await;

        {
            let mut st = entry_arc.lock().expect("preview entry lock poisoned");
            st.starting_rx = None;
        }
        let _ = tx.send(Some(result.clone()));
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_start_sequence(
        &self,
        entry_arc: Arc<Mutex<PreviewEntryState>>,
        key: &str,
        base: &str,
        task_id: &str,
        resolved_code_root: &Path,
        clean_command: &str,
        ready_timeout_ms: u64,
    ) -> MangosteenResult<SandboxPreviewInfo> {
        let is_cancelled = || -> bool {
            let st_stopping = entry_arc
                .lock()
                .expect("preview entry lock poisoned")
                .stopping;
            if st_stopping {
                return true;
            }
            let entries = self
                .inner
                .entries
                .lock()
                .expect("preview entries lock poisoned");
            !entries
                .get(key)
                .is_some_and(|cur| Arc::ptr_eq(cur, &entry_arc))
        };

        let port = match allocate_free_port(&self.inner.bind_host) {
            Ok(p) => p,
            Err(err) => {
                if !is_cancelled() {
                    let snap = {
                        let mut st = entry_arc.lock().expect("preview entry lock poisoned");
                        st.state = SandboxPreviewState::Failed;
                        st.error = Some(err.message.clone());
                        st.to_snapshot()
                    };
                    self.inner.emit_change(snap);
                }
                return Err(err);
            }
        };

        if is_cancelled() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidTransition,
                "预览启动已被取消",
            ));
        }

        let mut overrides = BTreeMap::new();
        overrides.insert("PORT".to_string(), Some(port.to_string()));
        overrides.insert("HOST".to_string(), Some(self.inner.bind_host.clone()));
        overrides.insert(
            "MANGOSTEEN_PREVIEW_PORT".to_string(),
            Some(port.to_string()),
        );
        overrides.insert(
            "MANGOSTEEN_PREVIEW_HOST".to_string(),
            Some(self.inner.bind_host.clone()),
        );
        overrides.insert("MANGOSTEEN_ROOT".to_string(), Some(base.to_string()));
        overrides.insert("MANGOSTEEN_TASK_ID".to_string(), Some(task_id.to_string()));

        let child_env = build_sanitized_child_env(&SanitizeEnvOptions {
            purpose: EnvSanitizePurpose::Preview,
            harness: None,
            base_env: None,
            overrides: Some(overrides),
            platform: None,
        });
        let shell = resolve_execution_shell(clean_command, None, &ShellResolveDeps::default());

        let mut cmd = TokioCommand::new(&shell.command);
        cmd.args(&shell.args)
            .current_dir(resolved_code_root)
            .env_clear()
            .envs(&child_env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_tokio_process_group(&mut cmd);
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW (matches TS `windowsHide: true`).
            cmd.creation_flags(0x0800_0000);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                let fail_msg = format!("预览启动失败：{err}");
                let snap = {
                    let mut st = entry_arc.lock().expect("preview entry lock poisoned");
                    st.child_exited = true;
                    st.spawn_error = Some(err.to_string());
                    st.state = SandboxPreviewState::Failed;
                    st.pid = None;
                    st.port = None;
                    st.url = None;
                    st.error = Some(fail_msg.clone());
                    st.to_snapshot()
                };
                self.inner.emit_change(snap.clone());
                return Err(
                    MangosteenError::new(MangosteenErrorCode::ExecutionFailed, fail_msg)
                        .with_detail("preview", json!(snap)),
                );
            }
        };

        let child_pid = child.id();
        {
            let mut st = entry_arc.lock().expect("preview entry lock poisoned");
            st.port = Some(port);
            st.pid = child_pid;
        }

        if is_cancelled() {
            reap_process_group(child_pid, false);
            let _ = child.start_kill();
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidTransition,
                "预览启动已被停止",
            ));
        }

        // Spawn stdout/stderr log tailers & port sniffers.
        if let Some(mut stdout) = child.stdout.take() {
            let entry_out = Arc::clone(&entry_arc);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                while let Ok(n) = stdout.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let text = String::from_utf8_lossy(&buf[..n]);
                    entry_out
                        .lock()
                        .expect("preview entry lock poisoned")
                        .ingest_log(&text, false);
                }
            });
        }
        if let Some(mut stderr) = child.stderr.take() {
            let entry_err = Arc::clone(&entry_arc);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                while let Ok(n) = stderr.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let text = String::from_utf8_lossy(&buf[..n]);
                    entry_err
                        .lock()
                        .expect("preview entry lock poisoned")
                        .ingest_log(&text, true);
                }
            });
        }

        // Spawn background exit monitor for the child process.
        {
            let inner_bg = Arc::clone(&self.inner);
            let entry_bg = Arc::clone(&entry_arc);
            let key_bg = key.to_string();
            tokio::spawn(async move {
                let status = child.wait().await.ok();
                let code = status.and_then(|s| s.code());
                let emit = {
                    let mut st = entry_bg.lock().expect("preview entry lock poisoned");
                    st.child_exited = true;
                    st.exit_code = code;
                    let is_current = {
                        let entries = inner_bg
                            .entries
                            .lock()
                            .expect("preview entries lock poisoned");
                        entries
                            .get(&key_bg)
                            .is_some_and(|cur| Arc::ptr_eq(cur, &entry_bg))
                    };
                    if st.stopping || !is_current {
                        None
                    } else if st.state == SandboxPreviewState::Running {
                        st.clear_idle_timer();
                        st.state = if code == Some(0) {
                            SandboxPreviewState::Stopped
                        } else {
                            SandboxPreviewState::Failed
                        };
                        st.pid = None;
                        st.port = None;
                        st.url = None;
                        if code != Some(0) {
                            let code_str = code
                                .map(|c| c.to_string())
                                .unwrap_or_else(|| "unknown".to_string());
                            st.error = Some(format!("预览服务已退出（exit code {code_str}）"));
                        }
                        Some(st.to_snapshot())
                    } else {
                        None
                    }
                };
                if let Some(snap) = emit {
                    inner_bg.emit_change(snap);
                }
            });
        }

        let is_port_used_by_other_entry = |cand_port: u16| -> bool {
            let entries = self
                .inner
                .entries
                .lock()
                .expect("preview entries lock poisoned");
            for other in entries.values() {
                if Arc::ptr_eq(other, &entry_arc) {
                    continue;
                }
                let ost = other.lock().expect("preview entry lock poisoned");
                if matches!(
                    ost.state,
                    SandboxPreviewState::Running | SandboxPreviewState::Starting
                ) && ost.port == Some(cand_port)
                    && ost.pid.is_some_and(is_process_alive)
                {
                    return true;
                }
            }
            false
        };

        let deadline = tokio::time::Instant::now() + Duration::from_millis(ready_timeout_ms);
        loop {
            let exited = entry_arc
                .lock()
                .expect("preview entry lock poisoned")
                .child_exited;
            if is_cancelled() || exited || tokio::time::Instant::now() > deadline {
                break;
            }

            let mut ready_port: Option<u16> = None;
            let mut ready_host = self.inner.bind_host.clone();

            // 1. Probe Hub-allocated $PORT first (supports IPv4 127.0.0.1 and, when owned by child, IPv6 ::1).
            if !self.inner.is_excluded_port(port) {
                if probe_tcp_port(&self.inner.bind_host, port, 250).await {
                    ready_port = Some(port);
                    ready_host = self.inner.bind_host.clone();
                } else if self.inner.bind_host == "127.0.0.1"
                    && (cfg!(windows)
                        || child_pid.is_some_and(|pid| {
                            pid > 0 && verify_port_owned_by_process_group(pid, port, Some("::1"))
                        }))
                    && probe_tcp_port("::1", port, 250).await
                {
                    ready_port = Some(port);
                    ready_host = "::1".to_string();
                }
            }

            // 2. If the dev server ignored $PORT, check ANSI-stripped sniffed ports ONLY on exact
            //    loopback hosts verified by OS socket-table `-pgid` ownership to prevent SSRF.
            if ready_port.is_none()
                && let Some(pid) = child_pid.filter(|&p| p > 0)
            {
                let candidates: Vec<u16> = entry_arc
                    .lock()
                    .expect("preview entry lock poisoned")
                    .candidate_ports
                    .iter()
                    .copied()
                    .collect();

                for cand_port in candidates {
                    if cand_port == port
                        || self.inner.is_excluded_port(cand_port)
                        || is_port_used_by_other_entry(cand_port)
                    {
                        continue;
                    }
                    let owned_hosts =
                        resolve_owned_loopback_hosts_for_process_group(pid, cand_port);
                    if owned_hosts.is_empty() {
                        continue;
                    }
                    let mut ordered_hosts: Vec<&str> = Vec::with_capacity(owned_hosts.len());
                    if owned_hosts.contains(&self.inner.bind_host.as_str()) {
                        ordered_hosts.push(self.inner.bind_host.as_str());
                    }
                    for h in owned_hosts {
                        if h != self.inner.bind_host.as_str() {
                            ordered_hosts.push(h);
                        }
                    }
                    for cand_host in ordered_hosts {
                        if probe_tcp_port(cand_host, cand_port, 250).await {
                            ready_port = Some(cand_port);
                            ready_host = cand_host.to_string();
                            break;
                        }
                    }
                    if ready_port.is_some() {
                        break;
                    }
                }
            }

            if is_cancelled() {
                reap_process_group(child_pid, false);
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidTransition,
                    "预览启动已被停止",
                ));
            }

            if let Some(rp) = ready_port {
                let maybe_snap = {
                    let mut st = entry_arc.lock().expect("preview entry lock poisoned");
                    if !st.child_exited && !st.stopping {
                        st.state = SandboxPreviewState::Running;
                        st.port = Some(rp);
                        st.host = ready_host.clone();
                        st.url = Some(format_preview_url(&ready_host, rp));
                        st.last_access_at = Some(now_ms());
                        Some(st.to_snapshot())
                    } else {
                        None
                    }
                };
                if let Some(snap) = maybe_snap {
                    self.inner.arm_idle_timer(&entry_arc);
                    self.inner.emit_change(snap.clone());
                    return Ok(snap);
                }
            }

            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        if is_cancelled() {
            reap_process_group(child_pid, false);
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidTransition,
                "预览启动已被停止",
            ));
        }

        let (fail_msg, child_exited, snap) = {
            let mut st = entry_arc.lock().expect("preview entry lock poisoned");
            let fail_msg = if let Some(ref spawn_err) = st.spawn_error {
                format!("预览启动失败：{spawn_err}")
            } else if st.child_exited {
                let code_str = st
                    .exit_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "unknown".to_string());
                format!("预览进程在端口 {port} 就绪前提前退出（exit code {code_str}）")
            } else {
                let secs = (ready_timeout_ms + 500) / 1000;
                format!("预览服务在 {secs}s 内未监听端口 {port}")
            };
            let exited = st.child_exited;
            st.clear_idle_timer();
            st.state = SandboxPreviewState::Failed;
            st.pid = None;
            st.port = None;
            st.url = None;
            st.error = Some(fail_msg.clone());
            (fail_msg, exited, st.to_snapshot())
        };

        reap_process_group(child_pid, child_exited);
        self.inner.emit_change(snap.clone());
        Err(
            MangosteenError::new(MangosteenErrorCode::ExecutionFailed, fail_msg)
                .with_detail("preview", json!(snap)),
        )
    }

    pub fn stop_preview(
        &self,
        project_root: &Path,
        task_id: &str,
        reason: StopPreviewReason,
    ) -> MangosteenResult<StopPreviewResult> {
        let (_, base) = PreviewManagerInner::make_key(project_root, task_id)?;
        Ok(self.inner.stop_preview_by_base(&base, task_id, reason))
    }

    pub fn stop_project_previews(&self, project_root: &Path) -> usize {
        let target_root = canonical_root(project_root)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| project_root.to_string_lossy().to_string());
        let matching: Vec<(String, String, String)> = {
            let entries = self
                .inner
                .entries
                .lock()
                .expect("preview entries lock poisoned");
            entries
                .values()
                .filter_map(|e| {
                    let st = e.lock().expect("preview entry lock poisoned");
                    if st.project_root == target_root {
                        Some((st.key.clone(), st.project_root.clone(), st.task_id.clone()))
                    } else {
                        None
                    }
                })
                .collect()
        };
        let mut stopped = 0;
        for (key, root, task_id) in matching {
            self.inner
                .stop_preview_by_base(&root, &task_id, StopPreviewReason::Cleanup);
            self.inner
                .entries
                .lock()
                .expect("preview entries lock poisoned")
                .remove(&key);
            stopped += 1;
        }
        stopped
    }

    pub fn is_active_port(&self, port: u16, task_id: Option<&str>) -> bool {
        if port == 0 {
            return false;
        }
        let entries = self
            .inner
            .entries
            .lock()
            .expect("preview entries lock poisoned");
        for entry in entries.values() {
            let st = entry.lock().expect("preview entry lock poisoned");
            // Only authorize ports AFTER listening ownership by this preview's -pgid has transitioned to `running`.
            if st.state == SandboxPreviewState::Running
                && st.port == Some(port)
                && st.pid.is_some_and(is_process_alive)
            {
                if let Some(tid) = task_id
                    && st.task_id != tid
                {
                    continue;
                }
                return true;
            }
        }
        false
    }

    /// Validates that `port` belongs to an active preview entry (anti-SSRF gate for remote preview
    /// proxying), refreshes its idle lease so active browsing never hits the 15m idle kill, and
    /// returns the verified loopback target host (`127.0.0.1` or `::1`).
    pub fn touch_active_port(
        &self,
        port: u16,
        task_id: Option<&str>,
    ) -> Option<ActivePreviewTarget> {
        if port == 0 {
            return None;
        }
        let matched: Option<(Arc<Mutex<PreviewEntryState>>, ActivePreviewTarget)> = {
            let entries = self
                .inner
                .entries
                .lock()
                .expect("preview entries lock poisoned");
            let mut found = None;
            for entry in entries.values() {
                let mut st = entry.lock().expect("preview entry lock poisoned");
                if st.state == SandboxPreviewState::Running
                    && st.port == Some(port)
                    && st.pid.is_some_and(is_process_alive)
                {
                    if let Some(tid) = task_id
                        && st.task_id != tid
                    {
                        continue;
                    }
                    st.last_access_at = Some(now_ms());
                    let host = if st.host.is_empty() {
                        self.inner.bind_host.clone()
                    } else {
                        st.host.clone()
                    };
                    found = Some((Arc::clone(entry), ActivePreviewTarget { host, port }));
                    break;
                }
            }
            found
        };

        if let Some((entry_arc, target)) = matched {
            self.inner.arm_idle_timer(&entry_arc);
            Some(target)
        } else {
            None
        }
    }

    /// Lists all currently active (`Starting` or `Running`) sandbox preview servers across tasks,
    /// sorted newest-first.
    pub fn list_active_previews(&self) -> Vec<SandboxPreviewInfo> {
        let entries = self
            .inner
            .entries
            .lock()
            .expect("preview entries lock poisoned");
        let mut out = Vec::new();
        for entry in entries.values() {
            let st = entry.lock().expect("preview entry lock poisoned");
            if matches!(
                st.state,
                SandboxPreviewState::Starting | SandboxPreviewState::Running
            ) && (st.state == SandboxPreviewState::Starting
                || st.pid.is_some_and(is_process_alive))
            {
                out.push(st.to_snapshot());
            }
        }
        out.sort_by_key(|a| std::cmp::Reverse(a.started_at));
        out
    }

    pub fn stop_all(&self) {
        self.inner.stop_all();
    }
}
