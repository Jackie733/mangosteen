//! Single-owner per-hubDir Runtime process lease (`runtime.lock`) and persistent UUID identity (`runtime.json`).
//!
//! Mirrors `src/core/runtime_lease.ts`.

use std::fs::{self, OpenOptions};
use std::future::Future;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use uuid::Uuid;

use crate::fs::{
    AtomicWriteOptions, atomic_write_json, create_dir_all_with_mode, fchmod_best_effort,
    is_process_alive, read_json_strict,
};
use crate::general_workspace::resolve_hub_base_dir;

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

/// Exit code returned when another Mangosteen Runtime already owns the hubDir lease (`systemd RestartPreventExitStatus=78`).
pub const RUNTIME_CONFLICT_EXIT_CODE: i32 = 78;
pub const RUNTIME_PROTOCOL_VERSION: u32 = 1;
pub const RUNTIME_LOCK_FILENAME: &str = "runtime.lock";
pub const RUNTIME_ID_FILENAME: &str = "runtime.json";

pub const RUNTIME_CAPABILITY_RUNTIME_ID: &str = "runtime-id";
pub const RUNTIME_CAPABILITY_ATTACHED_RUNTIME: &str = "attached-runtime";
pub const RUNTIME_CAPABILITY_SCOPE_LOCAL: &str = "scope-local";
pub const RUNTIME_CAPABILITY_AUTOMATIONS: &str = "automations";

pub const RUNTIME_CAPABILITIES_M0: &[&str] = &[
    RUNTIME_CAPABILITY_RUNTIME_ID,
    RUNTIME_CAPABILITY_ATTACHED_RUNTIME,
];

pub const RUNTIME_CAPABILITIES_M2: &[&str] = &[
    RUNTIME_CAPABILITY_RUNTIME_ID,
    RUNTIME_CAPABILITY_ATTACHED_RUNTIME,
    RUNTIME_CAPABILITY_SCOPE_LOCAL,
];

const RUNTIME_LOCK_MAX_BYTES: usize = 16 * 1024;
const RUNTIME_ID_MAX_BYTES: usize = 4 * 1024;
const MAX_ACQUIRE_ATTEMPTS: usize = 6;
const DEFAULT_HEALTH_PROBE_TIMEOUT_MS: u64 = 500;

static UUID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        .expect("valid regex")
});

static MACOS_BOOTTIME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)").expect("valid regex")
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLockRecord {
    pub schema_version: u32,
    pub pid: u32,
    pub boot_id: String,
    pub start_ticks: String,
    pub port: Option<u16>,
    pub instance_nonce: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeIdentityRecord {
    pub schema_version: u32,
    pub runtime_id: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RuntimeHealthProbeResult {
    pub instance_nonce: Option<String>,
    pub extra: Map<String, Value>,
}

pub type HealthProbeFn = Arc<
    dyn Fn(u16) -> Pin<Box<dyn Future<Output = Option<RuntimeHealthProbeResult>> + Send>>
        + Send
        + Sync,
>;

#[derive(Clone, Default)]
pub enum RuntimeHealthProbeMode {
    #[default]
    Default,
    Disabled,
    Custom(HealthProbeFn),
}

pub type LinkFileFn = Arc<dyn Fn(&Path, &Path) -> std::io::Result<()> + Send + Sync>;

#[derive(Clone, Default)]
pub struct RuntimeLeaseOptions {
    pub port: Option<u16>,
    pub probe_health: RuntimeHealthProbeMode,
    pub current_pid: Option<u32>,
    pub get_boot_id: Option<Arc<dyn Fn() -> String + Send + Sync>>,
    pub get_start_ticks: Option<Arc<dyn Fn(u32) -> Option<String> + Send + Sync>>,
    pub is_process_alive: Option<Arc<dyn Fn(u32) -> bool + Send + Sync>>,
    pub generate_nonce: Option<Arc<dyn Fn() -> String + Send + Sync>>,
    pub link_file: Option<LinkFileFn>,
}

#[derive(Debug, Clone, Default)]
pub struct RuntimeCapabilitiesOptions {
    pub scope_local: bool,
    pub attached_runtime: Option<bool>,
    pub automations: bool,
}

pub fn build_runtime_capabilities(options: Option<&RuntimeCapabilitiesOptions>) -> Vec<String> {
    let mut caps = vec![RUNTIME_CAPABILITY_RUNTIME_ID.to_string()];
    let attached = options.and_then(|o| o.attached_runtime).unwrap_or(true);
    if attached {
        caps.push(RUNTIME_CAPABILITY_ATTACHED_RUNTIME.to_string());
    }
    if options.is_some_and(|o| o.scope_local) {
        caps.push(RUNTIME_CAPABILITY_SCOPE_LOCAL.to_string());
    }
    if options.is_some_and(|o| o.automations) {
        caps.push(RUNTIME_CAPABILITY_AUTOMATIONS.to_string());
    }
    caps
}

pub fn runtime_lock_path(hub_dir: Option<&Path>) -> PathBuf {
    let base = hub_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_hub_base_dir);
    base.join(RUNTIME_LOCK_FILENAME)
}

pub fn runtime_id_path(hub_dir: Option<&Path>) -> PathBuf {
    let base = hub_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_hub_base_dir);
    base.join(RUNTIME_ID_FILENAME)
}

/// Parses field 22 (`starttime`, clock ticks since boot) from Linux `/proc/<pid>/stat`.
/// Locates the last `)` to safely handle process names (`comm`) containing spaces or parentheses.
pub fn parse_linux_proc_stat_start_ticks(stat_content: &str) -> Option<String> {
    let close_paren = stat_content.rfind(')')?;
    let remainder = stat_content[close_paren + 1..].trim();
    if remainder.is_empty() {
        return None;
    }
    let start_ticks = remainder.split_whitespace().nth(19)?;
    if !start_ticks.is_empty() && start_ticks.bytes().all(|b| b.is_ascii_digit()) {
        Some(start_ticks.to_string())
    } else {
        None
    }
}

/// Parses macOS `sysctl -n kern.boottime` output into a timezone-independent boot identifier.
pub fn parse_macos_boot_time(sysctl_output: &str) -> Option<String> {
    let trimmed = sysctl_output.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(caps) = MACOS_BOOTTIME_RE.captures(trimmed) {
        return Some(format!("{}:{}", &caps[1], &caps[2]));
    }
    Some(trimmed.to_string())
}

pub fn read_system_boot_id() -> String {
    #[cfg(target_os = "linux")]
    {
        if let Ok(raw) = fs::read_to_string("/proc/sys/kernel/random/boot_id") {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        "unknown".to_string()
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("sysctl")
            .args(["-n", "kern.boottime"])
            .output()
            && out.status.success()
            && let Some(parsed) = parse_macos_boot_time(&String::from_utf8_lossy(&out.stdout))
        {
            return parsed;
        }
        "unknown".to_string()
    }
    #[cfg(target_os = "windows")]
    {
        crate::process_tree::read_windows_system_boot_id(None)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        "unknown".to_string()
    }
}

pub fn read_process_start_ticks(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        parse_linux_proc_stat_start_ticks(&stat)
    }
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("ps")
            .args(["-o", "lstart=", "-p", &pid.to_string()])
            .env("LC_ALL", "C")
            .env("TZ", "UTC")
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let trimmed = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }
    #[cfg(target_os = "windows")]
    {
        crate::process_tree::read_windows_process_start_ticks(pid, None)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

fn is_valid_port(port: u16) -> bool {
    port >= 1
}

fn parse_runtime_lock_payload(raw: &Value) -> Option<RuntimeLockRecord> {
    let obj = raw.as_object()?;
    if obj.get("schemaVersion")?.as_u64()? != 1 {
        return None;
    }
    let pid_u64 = obj.get("pid")?.as_u64()?;
    let pid = u32::try_from(pid_u64).ok()?;
    if pid == 0 {
        return None;
    }
    let boot_id = obj.get("bootId")?.as_str()?;
    if boot_id.trim().is_empty() {
        return None;
    }
    let start_ticks = match obj.get("startTicks")? {
        Value::String(s) if !s.trim().is_empty() => s.clone(),
        Value::Number(n) if n.as_f64().is_some_and(f64::is_finite) => n.to_string(),
        _ => return None,
    };
    let instance_nonce = obj.get("instanceNonce")?.as_str()?;
    if instance_nonce.trim().is_empty() {
        return None;
    }
    let port = match obj.get("port") {
        None | Some(Value::Null) => None,
        Some(v) => v
            .as_u64()
            .and_then(|p| u16::try_from(p).ok())
            .filter(|&p| is_valid_port(p)),
    };
    Some(RuntimeLockRecord {
        schema_version: 1,
        pid,
        boot_id: boot_id.to_string(),
        start_ticks,
        port,
        instance_nonce: instance_nonce.to_string(),
    })
}

/// Reads the current runtime lock file if present and valid; returns `None` if absent or malformed.
pub fn read_runtime_lock_record(
    hub_dir: Option<&Path>,
) -> MangosteenResult<Option<RuntimeLockRecord>> {
    let file = runtime_lock_path(hub_dir);
    let stat = match fs::symlink_metadata(&file) {
        Ok(st) => st,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("读取 Runtime 锁元数据失败: {err}"),
            ));
        }
    };
    if stat.file_type().is_symlink() || !stat.is_file() {
        return Ok(None);
    }
    match read_json_strict::<Value>(&file, RUNTIME_LOCK_MAX_BYTES) {
        Ok(raw) => Ok(parse_runtime_lock_payload(&raw)),
        Err(_) => Ok(None),
    }
}

fn is_hardlink_unsupported(err: &std::io::Error) -> bool {
    let kind_unsupported = matches!(
        err.kind(),
        ErrorKind::PermissionDenied | ErrorKind::Unsupported | ErrorKind::CrossesDevices
    );
    #[cfg(unix)]
    {
        kind_unsupported
            || err.raw_os_error().is_some_and(|code| {
                code == libc::EPERM
                    || code == libc::EXDEV
                    || code == libc::ENOTSUP
                    || code == libc::EOPNOTSUPP
            })
    }
    #[cfg(not(unix))]
    {
        kind_unsupported
    }
}

fn try_publish_lock_file(
    lock_path: &Path,
    record: &RuntimeLockRecord,
    link_file: &(dyn Fn(&Path, &Path) -> std::io::Result<()> + Send + Sync),
) -> MangosteenResult<bool> {
    let mut payload = serde_json::to_string_pretty(record).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("序列化 Runtime 锁失败: {err}"),
        )
    })?;
    payload.push('\n');

    let mut tmp_os = lock_path.as_os_str().to_os_string();
    tmp_os.push(format!(".init-{}", record.instance_nonce));
    let tmp_path = PathBuf::from(tmp_os);

    struct Cleanup(PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
    let _cleanup = Cleanup(tmp_path.clone());

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);

    {
        let mut f = opts.open(&tmp_path).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建 Runtime 锁临时文件失败: {err}"),
            )
        })?;
        f.write_all(payload.as_bytes()).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("写入 Runtime 锁临时文件失败: {err}"),
            )
        })?;
        let _ = fchmod_best_effort(&f, 0o600);
    }

    match link_file(&tmp_path, lock_path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(false),
        Err(err) if is_hardlink_unsupported(&err) => {
            let mut fb = OpenOptions::new();
            fb.write(true).create_new(true);
            #[cfg(unix)]
            fb.mode(0o600).custom_flags(libc::O_NOFOLLOW);
            match fb.open(lock_path) {
                Ok(mut f) => {
                    f.write_all(payload.as_bytes()).map_err(|werr| {
                        MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!("写入 Runtime 锁文件失败: {werr}"),
                        )
                    })?;
                    let _ = fchmod_best_effort(&f, 0o600);
                    Ok(true)
                }
                Err(fb_err) if fb_err.kind() == ErrorKind::AlreadyExists => Ok(false),
                Err(fb_err) => Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("创建 Runtime 锁文件失败: {fb_err}"),
                )),
            }
        }
        Err(err) => Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("发布 Runtime 锁文件失败: {err}"),
        )),
    }
}

fn same_inode(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        a.dev() == b.dev() && a.ino() == b.ino()
    }
    #[cfg(not(unix))]
    {
        a.len() == b.len() && a.modified().ok() == b.modified().ok()
    }
}

fn unlink_if_same_inode(lock_path: &Path, expected_stat: &fs::Metadata) -> bool {
    let Ok(cur_stat) = fs::symlink_metadata(lock_path) else {
        return false;
    };
    if !same_inode(&cur_stat, expected_stat) {
        return false;
    }
    fs::remove_file(lock_path).is_ok()
}

fn decode_chunked_body(raw: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut cursor = raw;
    loop {
        let crlf = cursor.windows(2).position(|w| w == b"\r\n")?;
        let size_str = std::str::from_utf8(&cursor[..crlf]).ok()?.trim();
        let size_hex = size_str.split(';').next()?.trim();
        let chunk_len = usize::from_str_radix(size_hex, 16).ok()?;
        cursor = &cursor[crlf + 2..];
        if chunk_len == 0 {
            return Some(out);
        }
        if cursor.len() < chunk_len + 2 {
            return None;
        }
        out.extend_from_slice(&cursor[..chunk_len]);
        cursor = &cursor[chunk_len + 2..];
    }
}

async fn default_probe_health(port: u16) -> Option<RuntimeHealthProbeResult> {
    if !is_valid_port(port) {
        return None;
    }
    let fut = async move {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.ok()?;
        let req = format!(
            "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.ok()?;
        let mut buf = Vec::new();
        let mut limited = stream.take(64 * 1024);
        limited.read_to_end(&mut buf).await.ok()?;
        let header_end = buf.windows(4).position(|w| w == b"\r\n\r\n")?;
        let headers = std::str::from_utf8(&buf[..header_end]).ok()?;
        let status_line = headers.lines().next()?;
        let status_code: u16 = status_line.split_whitespace().nth(1)?.parse().ok()?;
        if !(200..300).contains(&status_code) {
            return None;
        }
        let body_raw = &buf[header_end + 4..];
        let is_chunked = headers.lines().any(|line| {
            let lower = line.to_ascii_lowercase();
            lower.starts_with("transfer-encoding:") && lower.contains("chunked")
        });
        let body_bytes = if is_chunked {
            decode_chunked_body(body_raw)?
        } else {
            body_raw.to_vec()
        };
        let val: Value = serde_json::from_slice(&body_bytes).ok()?;
        let obj = val.as_object()?.clone();
        let instance_nonce = obj
            .get("instanceNonce")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        Some(RuntimeHealthProbeResult {
            instance_nonce,
            extra: obj,
        })
    };
    tokio::time::timeout(Duration::from_millis(DEFAULT_HEALTH_PROBE_TIMEOUT_MS), fut)
        .await
        .ok()
        .flatten()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StaleReason {
    CorruptLock,
    BootIdMismatch,
    SamePid,
    PidNotAlive,
    StartTicksMismatch,
}

fn evaluate_lock_staleness(
    existing: Option<&RuntimeLockRecord>,
    current_pid: u32,
    current_boot_id: &str,
    check_alive: &(dyn Fn(u32) -> bool + Send + Sync),
    get_start_ticks: &(dyn Fn(u32) -> Option<String> + Send + Sync),
) -> Option<StaleReason> {
    let existing = match existing {
        Some(e) => e,
        None => return Some(StaleReason::CorruptLock),
    };
    if existing.boot_id != current_boot_id {
        return Some(StaleReason::BootIdMismatch);
    }
    if existing.pid == current_pid {
        return Some(StaleReason::SamePid);
    }
    if !check_alive(existing.pid) {
        return Some(StaleReason::PidNotAlive);
    }
    let observed = get_start_ticks(existing.pid);
    if observed.as_deref() != Some(existing.start_ticks.as_str()) {
        return Some(StaleReason::StartTicksMismatch);
    }
    None
}

struct LeaseInner {
    record: RuntimeLockRecord,
    released: bool,
}

/// Active handle to the exclusive Runtime process lease.
pub struct RuntimeLeaseHandle {
    lock_path: PathBuf,
    inner: Mutex<LeaseInner>,
}

impl RuntimeLeaseHandle {
    pub fn lock_path(&self) -> &Path {
        &self.lock_path
    }

    pub fn record(&self) -> RuntimeLockRecord {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .record
            .clone()
    }

    fn is_still_owned_by_self(&self, nonce: &str) -> bool {
        let Ok(stat) = fs::symlink_metadata(&self.lock_path) else {
            return false;
        };
        if stat.file_type().is_symlink() || !stat.is_file() {
            return false;
        }
        let Ok(raw) = read_json_strict::<Value>(&self.lock_path, RUNTIME_LOCK_MAX_BYTES) else {
            return false;
        };
        parse_runtime_lock_payload(&raw).is_some_and(|disk| disk.instance_nonce == nonce)
    }

    pub fn update_port(&self, port: u16) -> MangosteenResult<()> {
        if !is_valid_port(port) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("无效的 Runtime 端口: {port}"),
            ));
        }
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.released {
            return Ok(());
        }
        if !self.is_still_owned_by_self(&guard.record.instance_nonce) {
            return Ok(());
        }
        guard.record.port = Some(port);
        atomic_write_json(
            &self.lock_path,
            &guard.record,
            AtomicWriteOptions::with_mode(0o600),
        )
    }

    pub fn release(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.released {
            return;
        }
        guard.released = true;
        let nonce = guard.record.instance_nonce.clone();
        drop(guard);

        let Ok(stat) = fs::symlink_metadata(&self.lock_path) else {
            return;
        };
        if stat.file_type().is_symlink() || !stat.is_file() {
            return;
        }
        if let Ok(raw) = read_json_strict::<Value>(&self.lock_path, RUNTIME_LOCK_MAX_BYTES)
            && parse_runtime_lock_payload(&raw).is_some_and(|disk| disk.instance_nonce == nonce)
        {
            unlink_if_same_inode(&self.lock_path, &stat);
        }
    }
}

fn resolve_abs(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

/// Acquires the exclusive per-hubDir Runtime process lease (`<hubDir>/runtime.lock`).
pub async fn acquire_runtime_lease(
    hub_dir: Option<&Path>,
    options: RuntimeLeaseOptions,
) -> MangosteenResult<RuntimeLeaseHandle> {
    let resolved_hub_dir = resolve_abs(
        &hub_dir
            .map(Path::to_path_buf)
            .unwrap_or_else(resolve_hub_base_dir),
    );
    create_dir_all_with_mode(&resolved_hub_dir, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建 hubDir 目录失败: {err}"),
        )
    })?;

    let lock_path = runtime_lock_path(Some(&resolved_hub_dir));
    let current_pid = options.current_pid.unwrap_or_else(std::process::id);
    let get_boot_id = options
        .get_boot_id
        .unwrap_or_else(|| Arc::new(read_system_boot_id));
    let get_start_ticks = options
        .get_start_ticks
        .unwrap_or_else(|| Arc::new(read_process_start_ticks));
    let check_alive = options
        .is_process_alive
        .unwrap_or_else(|| Arc::new(is_process_alive));
    let generate_nonce = options
        .generate_nonce
        .unwrap_or_else(|| Arc::new(|| Uuid::new_v4().to_string()));
    let link_file: LinkFileFn = options
        .link_file
        .unwrap_or_else(|| Arc::new(|src, dst| fs::hard_link(src, dst)));

    let initial_port = match options.port {
        None => None,
        Some(p) if is_valid_port(p) => Some(p),
        Some(p) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("无效的 Runtime 端口: {p}"),
            ));
        }
    };

    let raw_boot = get_boot_id();
    let current_boot_id = if raw_boot.is_empty() {
        "unknown".to_string()
    } else {
        raw_boot
    };
    let current_start_ticks = get_start_ticks(current_pid).unwrap_or_else(|| "unknown".to_string());
    let record = RuntimeLockRecord {
        schema_version: 1,
        pid: current_pid,
        boot_id: current_boot_id.clone(),
        start_ticks: current_start_ticks,
        port: initial_port,
        instance_nonce: generate_nonce(),
    };

    for _ in 0..MAX_ACQUIRE_ATTEMPTS {
        if try_publish_lock_file(&lock_path, &record, link_file.as_ref())? {
            return Ok(RuntimeLeaseHandle {
                lock_path,
                inner: Mutex::new(LeaseInner {
                    record,
                    released: false,
                }),
            });
        }

        let pre_stat = match fs::symlink_metadata(&lock_path) {
            Ok(st) => st,
            Err(_) => continue,
        };
        if pre_stat.file_type().is_symlink() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::SymlinkNotAllowed,
                format!(
                    "拒绝使用符号链接作为 Runtime 锁文件: {}",
                    lock_path.display()
                ),
            ));
        }
        if !pre_stat.is_file() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidPath,
                format!("Runtime 锁路径不是普通文件: {}", lock_path.display()),
            ));
        }

        let existing = read_json_strict::<Value>(&lock_path, RUNTIME_LOCK_MAX_BYTES)
            .ok()
            .and_then(|raw| parse_runtime_lock_payload(&raw));

        if evaluate_lock_staleness(
            existing.as_ref(),
            current_pid,
            &current_boot_id,
            check_alive.as_ref(),
            get_start_ticks.as_ref(),
        )
        .is_some()
        {
            unlink_if_same_inode(&lock_path, &pre_stat);
            continue;
        }

        let live_holder = existing.expect("non-stale lock must have valid record");
        let health_probe = match (&options.probe_health, live_holder.port) {
            (RuntimeHealthProbeMode::Disabled, _) => None,
            (_, None) => None,
            (RuntimeHealthProbeMode::Default, Some(p)) if is_valid_port(p) => {
                default_probe_health(p).await
            }
            (RuntimeHealthProbeMode::Custom(f), Some(p)) if is_valid_port(p) => f(p).await,
            _ => None,
        };

        let health_confirmed = health_probe.as_ref().is_some_and(|probe| {
            probe.instance_nonce.is_none()
                || probe.instance_nonce.as_deref() == Some(live_holder.instance_nonce.as_str())
        });

        let message = match live_holder.port.filter(|&p| is_valid_port(p)) {
            Some(port) if health_confirmed => format!(
                "另一个 Mangosteen Runtime 实例 (PID {}) 正在运行；请连接 127.0.0.1:{port} 上的已有服务",
                live_holder.pid
            ),
            Some(port) => format!(
                "另一个 Mangosteen Runtime 实例 (PID {}) 正在运行，已记录地址 127.0.0.1:{port}",
                live_holder.pid
            ),
            None => format!(
                "另一个 Mangosteen Runtime 实例 (PID {}) 正在运行",
                live_holder.pid
            ),
        };

        let mut details = Map::new();
        details.insert("exitCode".into(), Value::from(RUNTIME_CONFLICT_EXIT_CODE));
        details.insert(
            "lockPath".into(),
            Value::String(lock_path.display().to_string()),
        );
        details.insert("holderPid".into(), Value::from(live_holder.pid));
        details.insert(
            "holderPort".into(),
            live_holder.port.map_or(Value::Null, Value::from),
        );
        details.insert(
            "holderInstanceNonce".into(),
            Value::String(live_holder.instance_nonce),
        );
        details.insert("healthConfirmed".into(), Value::Bool(health_confirmed));

        return Err(MangosteenError::with_details(
            MangosteenErrorCode::RuntimeAlreadyRunning,
            message,
            details,
        ));
    }

    let mut details = Map::new();
    details.insert("exitCode".into(), Value::from(RUNTIME_CONFLICT_EXIT_CODE));
    details.insert(
        "lockPath".into(),
        Value::String(lock_path.display().to_string()),
    );
    Err(MangosteenError::with_details(
        MangosteenErrorCode::RuntimeAlreadyRunning,
        format!(
            "无法获取 Runtime 独占锁（并发竞争）: {}",
            lock_path.display()
        ),
        details,
    ))
}

/// Reads `<hubDir>/runtime.json` if present.
/// Returns `Ok(None)` only when absent; throws `CorruptRecord` on symlink, non-file, bad JSON, or invalid UUID.
pub fn read_runtime_id(hub_dir: Option<&Path>) -> MangosteenResult<Option<String>> {
    let file = runtime_id_path(hub_dir);
    let stat = match fs::symlink_metadata(&file) {
        Ok(st) => st,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("无法读取 Runtime 身份文件: {}", file.display()),
            ));
        }
    };
    if stat.file_type().is_symlink() || !stat.is_file() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("拒绝读取非普通文件的 Runtime 身份记录: {}", file.display()),
        ));
    }
    let raw: Value = read_json_strict(&file, RUNTIME_ID_MAX_BYTES)?;
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("Runtime 身份文件损坏: {}", file.display()),
        ));
    };
    let version_ok = obj.get("schemaVersion").and_then(Value::as_u64) == Some(1);
    let id = obj
        .get("runtimeId")
        .and_then(Value::as_str)
        .filter(|s| UUID_RE.is_match(s));
    match (version_ok, id) {
        (true, Some(valid_id)) => Ok(Some(valid_id.to_string())),
        _ => Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("Runtime 身份文件损坏: {}", file.display()),
        )),
    }
}

/// Returns the persistent `runtimeId` from `<hubDir>/runtime.json`, creating it atomically (mode 0600)
/// ONLY when absent. Never silently overwrites a corrupt file.
pub fn ensure_runtime_id(hub_dir: Option<&Path>) -> MangosteenResult<String> {
    if let Some(existing) = read_runtime_id(hub_dir)? {
        return Ok(existing);
    }
    let resolved_hub_dir = resolve_abs(
        &hub_dir
            .map(Path::to_path_buf)
            .unwrap_or_else(resolve_hub_base_dir),
    );
    create_dir_all_with_mode(&resolved_hub_dir, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建 hubDir 目录失败: {err}"),
        )
    })?;
    let record = RuntimeIdentityRecord {
        schema_version: 1,
        runtime_id: Uuid::new_v4().to_string(),
    };
    atomic_write_json(
        &runtime_id_path(Some(&resolved_hub_dir)),
        &record,
        AtomicWriteOptions::with_mode(0o600),
    )?;
    Ok(record.runtime_id)
}
