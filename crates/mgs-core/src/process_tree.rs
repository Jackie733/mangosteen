//! Cross-platform process-tree termination and Windows boot/process/socket inspection helpers.
//!
//! Mirrors `src/core/process_tree.ts`.

use std::collections::{HashMap, HashSet};
use std::io;
use std::process::{Child as StdChild, Command as StdCommand, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use regex::Regex;
use tokio::process::{Child as TokioChild, Command as TokioCommand};

#[cfg(unix)]
use std::os::unix::process::CommandExt as _;

static CACHED_WIN32_BOOT_ID: OnceLock<Mutex<Option<String>>> = OnceLock::new();

pub type ExecFileSyncFn<'a> =
    dyn Fn(&str, &[&str], Option<u64>) -> io::Result<String> + Send + Sync + 'a;
pub type ExecFileAsyncFn<'a> = dyn Fn(&str, &[&str], Option<u64>) + Send + Sync + 'a;
pub type UptimeSecondsFn<'a> = dyn Fn() -> f64 + Send + Sync + 'a;
pub type NowMsFn<'a> = dyn Fn() -> i64 + Send + Sync + 'a;
pub type IsGroupAliveFn<'a> = dyn Fn(u32) -> bool + Send + Sync + 'a;

/// Injectable system command dependencies for testing Windows helpers on any platform.
#[derive(Default)]
pub struct WindowsExecDeps<'a> {
    pub exec_file_sync: Option<&'a ExecFileSyncFn<'a>>,
    pub exec_file: Option<&'a ExecFileAsyncFn<'a>>,
    pub uptime_seconds: Option<&'a UptimeSecondsFn<'a>>,
    pub now_ms: Option<&'a NowMsFn<'a>>,
}

impl<'a> WindowsExecDeps<'a> {
    fn has_custom_boot_deps(&self) -> bool {
        self.exec_file_sync.is_some() || self.uptime_seconds.is_some() || self.now_ms.is_some()
    }
}

/// Options for [`kill_child_process_tree_async`], [`kill_std_child_process_tree`], and [`kill_process_tree_by_pid`].
pub struct KillProcessTreeOptions<'a> {
    pub grace_ms: u64,
    pub platform: Option<&'a str>,
    pub exec_file: Option<&'a ExecFileAsyncFn<'a>>,
    pub is_group_alive: Option<&'a IsGroupAliveFn<'a>>,
}

impl Default for KillProcessTreeOptions<'_> {
    fn default() -> Self {
        Self {
            grace_ms: 1_500,
            platform: None,
            exec_file: None,
            is_group_alive: None,
        }
    }
}

/// Normalized loopback listening socket parsed from Windows `netstat -ano -p tcp`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct WindowsListeningSocket {
    pub host: &'static str,
    pub port: u16,
    pub pid: u32,
}

fn current_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn default_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn default_uptime_seconds() -> f64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(raw) = std::fs::read_to_string("/proc/uptime")
            && let Some(first) = raw.split_whitespace().next()
            && let Ok(secs) = first.parse::<f64>()
        {
            return secs;
        }
    }
    0.0
}

fn default_exec_sync(file: &str, args: &[&str], _timeout_ms: Option<u64>) -> io::Result<String> {
    let mut cmd = StdCommand::new(file);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output()?;
    if !output.status.success() {
        return Err(io::Error::other(format!(
            "{file} exited with status {}",
            output.status
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn default_exec_async(file: &str, args: &[&str], _timeout_ms: Option<u64>) {
    let mut cmd = StdCommand::new(file);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = cmd.spawn();
}

/// Configures a `std::process::Command` to spawn in its own process group on Unix (`setpgid(0, 0)`),
/// enabling safe `-pgid` process-tree termination.
pub fn configure_std_process_group(cmd: &mut StdCommand) {
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    #[cfg(not(unix))]
    {
        let _ = cmd;
    }
}

/// Configures a `tokio::process::Command` to spawn in its own process group on Unix (`setpgid(0, 0)`),
/// enabling safe `-pgid` process-tree termination.
pub fn configure_tokio_process_group(cmd: &mut TokioCommand) {
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    #[cfg(not(unix))]
    {
        let _ = cmd;
    }
}

/// Checks whether a Unix process group (`-pgid`) still has any live process.
pub fn is_process_group_alive(pgid: u32) -> bool {
    if pgid <= 1 || pgid == std::process::id() {
        return false;
    }
    #[cfg(unix)]
    {
        let Ok(raw_pgid) = libc::pid_t::try_from(pgid) else {
            return false;
        };
        // SAFETY: `killpg(pgid, 0)` performs an existence/permission check without delivering a signal.
        let rc = unsafe { libc::killpg(raw_pgid, 0) };
        if rc == 0 {
            return true;
        }
        io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        false
    }
}

#[cfg(unix)]
fn send_signal_to_group_or_pid(pid: u32, sig: libc::c_int, fallback_pid: bool) -> bool {
    if pid <= 1 || pid == std::process::id() {
        return false;
    }
    let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: `killpg` delivers the signal to the child's dedicated process group (never our own PID/group).
    if unsafe { libc::killpg(raw_pid, sig) } == 0 {
        return true;
    }
    if fallback_pid {
        // SAFETY: fallback direct signal to the child PID itself.
        return unsafe { libc::kill(raw_pid, sig) } == 0;
    }
    false
}

/// Normalizes a PowerShell/CIM ISO timestamp (or numeric ticks string) into a stable boot/start identifier.
pub fn parse_windows_boot_time_output(raw: &str) -> Option<String> {
    static ISO_RE: OnceLock<Regex> = OnceLock::new();
    static TICKS_RE: OnceLock<Regex> = OnceLock::new();

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let iso_re = ISO_RE.get_or_init(|| {
        Regex::new(r"(?i)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)").unwrap()
    });
    if let Some(caps) = iso_re.captures(trimmed)
        && let Some(m) = caps.get(1)
    {
        return Some(format!("win32:{}", m.as_str()));
    }
    let ticks_re = TICKS_RE.get_or_init(|| Regex::new(r"^(\d{10,})$").unwrap());
    if let Some(caps) = ticks_re.captures(trimmed)
        && let Some(m) = caps.get(1)
    {
        return Some(format!("win32:{}", m.as_str()));
    }
    None
}

/// Reads a stable boot identifier on Windows (cached once per process lifetime so lock checks stay fast).
/// Prefers `Win32_OperatingSystem.LastBootUpTime`, falling back to a quantized `now - uptime` bucket.
pub fn read_windows_system_boot_id(deps: Option<&WindowsExecDeps<'_>>) -> String {
    let has_custom = deps.is_some_and(WindowsExecDeps::has_custom_boot_deps);
    let cache = CACHED_WIN32_BOOT_ID.get_or_init(|| Mutex::new(None));
    if !has_custom
        && let Ok(guard) = cache.lock()
        && let Some(cached) = guard.as_ref()
    {
        return cached.clone();
    }

    let args = [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')",
    ];
    let exec_result = match deps.and_then(|d| d.exec_file_sync) {
        Some(f) => f("powershell.exe", &args, Some(3_000)),
        None => default_exec_sync("powershell.exe", &args, Some(3_000)),
    };
    if let Ok(out) = exec_result
        && let Some(parsed) = parse_windows_boot_time_output(&out)
    {
        if !has_custom && let Ok(mut guard) = cache.lock() {
            *guard = Some(parsed.clone());
        }
        return parsed;
    }

    let now = deps
        .and_then(|d| d.now_ms)
        .map_or_else(default_now_ms, |f| f());
    let up = deps
        .and_then(|d| d.uptime_seconds)
        .map_or_else(default_uptime_seconds, |f| f());
    let boot_ms = (now as f64) - (up * 1000.0);
    let boot_slot = (boot_ms / 10_000.0).floor() as i64 * 10;
    let fallback = format!("win32-uptime:{boot_slot}");
    if !has_custom && let Ok(mut guard) = cache.lock() {
        *guard = Some(fallback.clone());
    }
    fallback
}

/// Reads a stable per-process start timestamp on Windows (`win32:<ticks>`) to defeat PID-reuse races.
pub fn read_windows_process_start_ticks(
    pid: u32,
    deps: Option<&WindowsExecDeps<'_>>,
) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let command = format!(
        "$p = Get-Process -Id {pid} -ErrorAction SilentlyContinue; if ($p) {{ $p.StartTime.ToUniversalTime().Ticks }}"
    );
    let args = ["-NoProfile", "-NonInteractive", "-Command", &command];
    let out = match deps.and_then(|d| d.exec_file_sync) {
        Some(f) => f("powershell.exe", &args, Some(3_000)).ok()?,
        None => default_exec_sync("powershell.exe", &args, Some(3_000)).ok()?,
    };
    parse_windows_boot_time_output(&out)
}

/// Terminates a Windows process tree via `taskkill /PID <pid> /T` (or `/F` for hard kill).
pub fn terminate_windows_process_tree(
    pid: u32,
    force: bool,
    exec_file: Option<&ExecFileAsyncFn<'_>>,
) {
    if pid <= 1 || pid == std::process::id() {
        return;
    }
    let pid_str = pid.to_string();
    let args: Vec<&str> = if force {
        vec!["/PID", &pid_str, "/T", "/F"]
    } else {
        vec!["/PID", &pid_str, "/T"]
    };
    match exec_file {
        Some(f) => f("taskkill", &args, Some(5_000)),
        None => default_exec_async("taskkill", &args, Some(5_000)),
    }
}

/// Terminates a process group / tree identified by `pid`:
/// - POSIX: sends `SIGTERM` to `-pid`, polls until the group exits or `grace_ms` elapses, then escalates to `SIGKILL`.
/// - Windows: invokes `taskkill /PID <pid> /T`, escalates to `taskkill /PID <pid> /T /F` after `grace_ms`.
pub async fn kill_process_tree_by_pid(pid: u32, options: KillProcessTreeOptions<'_>) {
    if pid <= 1 || pid == std::process::id() {
        return;
    }
    let platform = options.platform.unwrap_or(current_platform());
    let grace = Duration::from_millis(options.grace_ms);

    if platform == "win32" {
        terminate_windows_process_tree(pid, false, options.exec_file);
        if !grace.is_zero() {
            tokio::time::sleep(grace).await;
        }
        terminate_windows_process_tree(pid, true, options.exec_file);
        return;
    }

    let check_alive = |pgid: u32| -> bool {
        match options.is_group_alive {
            Some(f) => f(pgid),
            None => is_process_group_alive(pgid),
        }
    };

    if !check_alive(pid) {
        return;
    }

    #[cfg(unix)]
    {
        send_signal_to_group_or_pid(pid, libc::SIGTERM, true);
    }

    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        if !check_alive(pid) {
            return;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        tokio::time::sleep(remaining.min(Duration::from_millis(25))).await;
    }

    if check_alive(pid) {
        #[cfg(unix)]
        {
            send_signal_to_group_or_pid(pid, libc::SIGKILL, true);
        }
    }
}

/// Terminates a spawned `tokio::process::Child` and its entire descendant process tree,
/// escalating from graceful termination (`SIGTERM` / `taskkill /T`) to hard kill (`SIGKILL` / `taskkill /T /F`)
/// after `grace_ms` and reaping the child process.
pub async fn kill_tokio_child_process_tree(
    child: &mut TokioChild,
    options: KillProcessTreeOptions<'_>,
) {
    let Some(pid) = child.id() else {
        return;
    };
    if pid <= 1 || pid == std::process::id() {
        return;
    }
    let platform = options.platform.unwrap_or(current_platform());
    let grace = Duration::from_millis(options.grace_ms);
    let already_exited = matches!(child.try_wait(), Ok(Some(_)));

    if platform == "win32" {
        terminate_windows_process_tree(pid, already_exited, options.exec_file);
        if already_exited {
            return;
        }
        let exited = tokio::time::timeout(grace, child.wait()).await.is_ok();
        // Clean up any surviving grandchildren in the tree even after parent exits or times out.
        terminate_windows_process_tree(pid, true, options.exec_file);
        if !exited {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        return;
    }

    let check_alive = |pgid: u32| -> bool {
        match options.is_group_alive {
            Some(f) => f(pgid),
            None => is_process_group_alive(pgid),
        }
    };

    if already_exited && !check_alive(pid) {
        return;
    }

    #[cfg(unix)]
    {
        send_signal_to_group_or_pid(pid, libc::SIGTERM, !already_exited);
    }

    let deadline = Instant::now() + grace;
    if !already_exited {
        let _ = tokio::time::timeout(grace, child.wait()).await;
    }
    while Instant::now() < deadline {
        if !check_alive(pid) {
            return;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        tokio::time::sleep(remaining.min(Duration::from_millis(25))).await;
    }

    let exited_now = matches!(child.try_wait(), Ok(Some(_)));
    if exited_now {
        if check_alive(pid) {
            #[cfg(unix)]
            {
                send_signal_to_group_or_pid(pid, libc::SIGKILL, false);
            }
        }
        return;
    }

    #[cfg(unix)]
    {
        if !send_signal_to_group_or_pid(pid, libc::SIGKILL, true) {
            let _ = child.kill().await;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = child.kill().await;
    }
    let _ = child.wait().await;
}

/// Synchronous process-tree termination for a `std::process::Child`.
pub fn kill_std_child_process_tree(child: &mut StdChild, options: KillProcessTreeOptions<'_>) {
    let pid = child.id();
    if pid <= 1 || pid == std::process::id() {
        return;
    }
    let platform = options.platform.unwrap_or(current_platform());
    let grace = Duration::from_millis(options.grace_ms);
    let already_exited = matches!(child.try_wait(), Ok(Some(_)));

    if platform == "win32" {
        terminate_windows_process_tree(pid, already_exited, options.exec_file);
        if already_exited {
            return;
        }
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        terminate_windows_process_tree(pid, true, options.exec_file);
        let _ = child.try_wait();
        return;
    }

    let check_alive = |pgid: u32| -> bool {
        match options.is_group_alive {
            Some(f) => f(pgid),
            None => is_process_group_alive(pgid),
        }
    };

    if already_exited && !check_alive(pid) {
        return;
    }

    #[cfg(unix)]
    {
        send_signal_to_group_or_pid(pid, libc::SIGTERM, !already_exited);
    }

    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        let exited_now = matches!(child.try_wait(), Ok(Some(_)));
        if exited_now && !check_alive(pid) {
            return;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(remaining.min(Duration::from_millis(25)));
    }

    let exited_now = matches!(child.try_wait(), Ok(Some(_)));
    if exited_now {
        if check_alive(pid) {
            #[cfg(unix)]
            {
                send_signal_to_group_or_pid(pid, libc::SIGKILL, false);
            }
        }
        return;
    }

    #[cfg(unix)]
    {
        if !send_signal_to_group_or_pid(pid, libc::SIGKILL, true) {
            let _ = child.kill();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = child.kill();
    }
    let _ = child.wait();
}

/// Parses `netstat -ano -p tcp` (and `tcpv6`) output into normalized loopback/wildcard LISTEN entries.
pub fn parse_windows_netstat_listening_ports(output: &str) -> Vec<WindowsListeningSocket> {
    let mut results = Vec::new();
    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 || !cols[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        let local_addr = cols[1];
        if !cols[3].eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        let Ok(pid) = cols[4].parse::<u32>() else {
            continue;
        };
        if pid == 0 {
            continue;
        }

        let Some(colon_idx) = local_addr.rfind(':') else {
            continue;
        };
        let host_part = &local_addr[..colon_idx];
        let Ok(port) = local_addr[colon_idx + 1..].parse::<u16>() else {
            continue;
        };
        if port == 0 {
            continue;
        }

        if host_part == "127.0.0.1" || host_part == "0.0.0.0" {
            results.push(WindowsListeningSocket {
                host: "127.0.0.1",
                port,
                pid,
            });
        } else if matches!(host_part, "[::1]" | "[::]" | "::1" | "::") {
            results.push(WindowsListeningSocket {
                host: "::1",
                port,
                pid,
            });
        }
    }
    results
}

/// Parses `pid,ppid` lines from PowerShell `Win32_Process` query into a `pid -> parentPid` map.
pub fn parse_windows_process_parent_map(output: &str) -> HashMap<u32, u32> {
    let mut map = HashMap::new();
    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|p| !p.is_empty())
            .collect();
        if parts.len() < 2 {
            continue;
        }
        if let (Ok(pid), Ok(ppid)) = (parts[0].parse::<u32>(), parts[1].parse::<u32>())
            && pid > 0
        {
            map.insert(pid, ppid);
        }
    }
    map
}

/// Resolves loopback hosts (`127.0.0.1` / `::1`) actively listened on by `root_pid` or any of its
/// descendants on Windows, enforcing the same anti-SSRF ownership guarantee as Linux `/proc` and macOS `lsof`.
pub fn resolve_windows_owned_loopback_hosts(
    root_pid: u32,
    port: u16,
    deps: Option<&WindowsExecDeps<'_>>,
) -> Vec<&'static str> {
    let current_pid = std::process::id();
    if root_pid <= 1 || root_pid == current_pid {
        return Vec::new();
    }

    let run_sync = |file: &str, args: &[&str], timeout_ms: Option<u64>| -> io::Result<String> {
        match deps.and_then(|d| d.exec_file_sync) {
            Some(f) => f(file, args, timeout_ms),
            None => default_exec_sync(file, args, timeout_ms),
        }
    };

    let Ok(netstat_out) = run_sync("netstat.exe", &["-ano", "-p", "TCP"], Some(2_000)) else {
        return Vec::new();
    };
    let netstat_v6_out =
        run_sync("netstat.exe", &["-ano", "-p", "TCPv6"], Some(2_000)).unwrap_or_default();

    let combined = format!("{netstat_out}\n{netstat_v6_out}");
    let candidates: Vec<WindowsListeningSocket> = parse_windows_netstat_listening_ports(&combined)
        .into_iter()
        .filter(|entry| entry.port == port && entry.pid != current_pid)
        .collect();
    if candidates.is_empty() {
        return Vec::new();
    }

    let mut owned_set: HashSet<&'static str> = HashSet::new();
    let mut owned_vec: Vec<&'static str> = Vec::new();
    let mut need_tree_check: Vec<WindowsListeningSocket> = Vec::new();

    for entry in candidates {
        if entry.pid == root_pid {
            if owned_set.insert(entry.host) {
                owned_vec.push(entry.host);
            }
        } else {
            need_tree_check.push(entry);
        }
    }

    if !need_tree_check.is_empty() {
        let Ok(proc_out) = run_sync(
            "powershell.exe",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                r#"Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId)" }"#,
            ],
            Some(3_000),
        ) else {
            return Vec::new();
        };
        let parent_by_pid = parse_windows_process_parent_map(&proc_out);
        for entry in need_tree_check {
            let mut cur = Some(entry.pid);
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
                if parent == root_pid {
                    if owned_set.insert(entry.host) {
                        owned_vec.push(entry.host);
                    }
                    break;
                }
                cur = Some(parent);
            }
        }
    }

    owned_vec
}
