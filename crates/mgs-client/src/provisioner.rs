//! Local, WSL2, and SSH Hub Runtime provisioning, binary seeding, CLI/HTTP probing,
//! Windows WSL logon keepalive (`schtasks.exe`), per-profile SSH tunnel management,
//! and Desktop update checks.
//!
//! 100% functional port of `apps/desktop/src-tauri/src/provisioner.rs` decoupled from Tauri
//! via [`crate::events::ClientEventSink`].

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::editors::detect_wsl_distros;
pub use crate::events::ProvisionLogEvent;
use crate::events::{ClientEventSink, SharedEventSink};
pub use crate::profiles::is_loopback_hub_url;
use crate::profiles::{default_local_hub_port, profile_short_hash, profile_url_port};

pub const DEFAULT_RELEASE_REPO: &str = "Jackie733/mangosteen";

/// Windows process creation flag suppressing console window flashes for background subprocesses.
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

fn configure_hidden(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopEnvironmentInfo {
    pub platform: String,
    pub arch: String,
    pub default_local_port: u16,
    pub bundled_seed_available: bool,
    pub local_hub_reachable: bool,
    pub local_hub_version: Option<String>,
    pub local_mgs_path: Option<String>,
    pub wsl_distros: Vec<String>,
    pub ssh_available: bool,
    pub ssh_hosts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionResult {
    pub ok: bool,
    pub url: String,
    pub version: Option<String>,
    pub service_mode: Option<String>,
    pub logs: Vec<String>,
    pub mode: Option<String>,
    pub migrated_legacy_node: bool,
    pub mobile_export_enabled: bool,
    pub upgraded_binary: bool,
    pub backup_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateCheckResult {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub release_url: Option<String>,
    pub download_url: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CliStatusProbe {
    pub running: bool,
    pub url: Option<String>,
    pub runtime_id: Option<String>,
    pub capabilities: Vec<String>,
    pub version: Option<String>,
    pub pid: Option<u32>,
    pub mgs_path: Option<String>,
    pub raw_error: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct HttpHubProbe {
    pub reachable: bool,
    pub authenticated: bool,
    pub auth_required: bool,
    pub hub_version: Option<String>,
    pub hub_commit: Option<String>,
    pub hub_build_time: Option<String>,
    pub install_mode: Option<String>,
    pub runtime_id: Option<String>,
    pub instance_nonce: Option<String>,
    pub capabilities: Vec<String>,
    pub pid: Option<u32>,
    pub error: Option<String>,
}

impl HttpHubProbe {
    pub fn supports_scope_local(&self) -> bool {
        self.capabilities.iter().any(|c| c == "scope-local")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct WslKeepaliveStatus {
    pub supported: bool,
    pub enabled: bool,
    pub active: bool,
    pub task_name: Option<String>,
    pub distro: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapJsonLine {
    pub ok: Option<bool>,
    pub mode: Option<String>,
    pub url: Option<String>,
    pub service_mode: Option<String>,
    #[serde(default)]
    pub migrated_legacy_node: bool,
    #[serde(default)]
    pub mobile_export_enabled: bool,
    #[serde(default)]
    pub upgraded_binary: bool,
    pub backup_dir: Option<String>,
    pub export_status: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshForwardSpec {
    pub ssh_target: String,
    pub remote_host: String,
    pub remote_port: u16,
    pub local_port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HubBootstrapOptions {
    pub host: String,
    pub port: u16,
    pub force_upgrade: bool,
    pub migrate_legacy_node: bool,
    pub enable_mobile_export: bool,
    pub allow_insecure_lan: bool,
    pub ssh_forward: Option<SshForwardSpec>,
    pub preserve_existing_bind: bool,
}

impl HubBootstrapOptions {
    pub fn simple(host: impl Into<String>, port: u16) -> Self {
        Self {
            host: host.into(),
            port,
            force_upgrade: false,
            migrate_legacy_node: false,
            enable_mobile_export: false,
            allow_insecure_lan: false,
            ssh_forward: None,
            preserve_existing_bind: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobileExportScriptOptions {
    pub enabled: bool,
    pub hub_url: Option<String>,
    pub node_id: Option<String>,
    pub token: Option<String>,
    pub allow_insecure_lan: bool,
    pub ssh_forward: Option<SshForwardSpec>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetMgsState {
    Missing,
    Outdated,
    UpToDate,
    SourceInstall,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedHubReleaseInstaller {
    pub tag_name: String,
    pub install_script_url: String,
    pub manifest_url: Option<String>,
    pub linux_x64_url: Option<String>,
    pub linux_arm64_url: Option<String>,
    pub windows_x64_url: Option<String>,
}

impl ResolvedHubReleaseInstaller {
    #[must_use]
    pub fn linux_binary_url_for_arch(&self, arch: &str) -> Option<&str> {
        match arch.trim().to_ascii_lowercase().as_str() {
            "x86_64" | "amd64" => self.linux_x64_url.as_deref(),
            "aarch64" | "arm64" => self.linux_arm64_url.as_deref(),
            _ => None,
        }
    }
}

/// Builds `wsl.exe` arguments that bypass the outer login shell (`--exec`) so `$HOME` / `$INSTALL_DIR`
/// are expanded strictly by the target `sh` script and not mangled by the user's login shell.
#[must_use]
pub fn build_wsl_push_binary_args(distro: &str, script: &str) -> Vec<String> {
    vec![
        "-d".to_string(),
        distro.to_string(),
        "--exec".to_string(),
        "sh".to_string(),
        "-c".to_string(),
        script.to_string(),
    ]
}

/// Resolves the outcome of streaming a binary into `wsl.exe --exec sh -c ...`:
/// prefers WSL's stderr over secondary Windows broken-pipe (`os error 232`) write errors,
/// and rejects truncated writes even when the child process reports success.
pub fn resolve_wsl_push_outcome(
    stdin_write_err: Option<&str>,
    child_success: bool,
    child_stderr: &str,
) -> Result<(), String> {
    let trimmed_err = child_stderr.trim();
    if !child_success {
        if !trimmed_err.is_empty() {
            return Err(trimmed_err.to_string());
        }
        if let Some(we) = stdin_write_err {
            return Err(format!("写入 WSL 二进制流失败: {we}"));
        }
        return Err("WSL 二进制推送命令执行失败".to_string());
    }
    if let Some(we) = stdin_write_err {
        return Err(format!("WSL 二进制流写入不完整: {we}"));
    }
    Ok(())
}

/// Pure policy check: remote GitHub release lookup must ONLY run when the user
/// explicitly requested deploy/upgrade AND `mgs` is not already installed on the target.
pub fn should_fetch_remote_installer(has_installed_mgs: bool, allow_remote_download: bool) -> bool {
    !has_installed_mgs && allow_remote_download
}

/// Pure policy check for Runtime install / migration / upgrade:
/// - NEVER fetches remote installer for a source-repo install (protects local checkout).
/// - Offline-safe when `mgs` is already up-to-date and `force_upgrade` is false.
/// - Fetches installer when `mgs` is missing/outdated or `force_upgrade` is explicitly requested.
pub fn should_fetch_installer_for_target(
    state: TargetMgsState,
    force_upgrade: bool,
    allow_remote_download: bool,
) -> bool {
    if !allow_remote_download {
        return false;
    }
    match state {
        TargetMgsState::SourceInstall => false,
        TargetMgsState::Missing | TargetMgsState::Outdated => true,
        TargetMgsState::UpToDate => force_upgrade,
    }
}

pub fn validate_port(port: u16, label: &str) -> Result<u16, String> {
    if port == 0 {
        return Err(format!("{label}必须在 1..=65535 范围内"));
    }
    Ok(port)
}

pub fn validate_bind_or_remote_host(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{label}不能为空"));
    }
    if trimmed.len() > 253 {
        return Err(format!("{label}过长"));
    }
    if trimmed.starts_with('-') {
        return Err(format!("{label}不能以 '-' 开头"));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']'))
    {
        return Err(format!(
            "{label}包含非法字符，仅支持主机名或 IPv4/IPv6 地址"
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_ssh_forward_spec(
    ssh_target: &str,
    remote_host: Option<&str>,
    remote_port: Option<u16>,
    local_port: Option<u16>,
) -> Result<SshForwardSpec, String> {
    let clean_target = validate_ssh_target(ssh_target)?;
    let clean_remote_host =
        validate_bind_or_remote_host(remote_host.unwrap_or("127.0.0.1"), "SSH 转发远端监听地址")?;
    let clean_remote_port = validate_port(remote_port.unwrap_or(4318), "SSH 转发远端端口")?;
    let clean_local_port = validate_port(local_port.unwrap_or(14318), "SSH 转发本地端口")?;
    Ok(SshForwardSpec {
        ssh_target: clean_target,
        remote_host: clean_remote_host,
        remote_port: clean_remote_port,
        local_port: clean_local_port,
    })
}

pub fn is_insecure_non_loopback_url(raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url.trim()) else {
        return false;
    };
    matches!(parsed.scheme(), "http" | "ws") && !is_loopback_hub_url(raw_url)
}

pub fn redact_secrets_in_text(text: &str, secrets: &[&str]) -> String {
    let mut out = text.to_string();
    for secret in secrets {
        let trimmed = secret.trim();
        if !trimmed.is_empty() {
            out = out.replace(trimmed, "[REDACTED]");
        }
    }
    out
}

pub fn parse_target_mgs_state(stdout: &str) -> TargetMgsState {
    for line in stdout.lines().rev() {
        let trimmed = line.trim();
        if let Some(val) = trimmed.strip_prefix("MGS_STATE=") {
            return match val.trim() {
                "source" => TargetMgsState::SourceInstall,
                "up_to_date" => TargetMgsState::UpToDate,
                "outdated" => TargetMgsState::Outdated,
                _ => TargetMgsState::Missing,
            };
        }
    }
    TargetMgsState::Missing
}

/// Strictly validates an SSH target (`alias`, `user@host`, or `host`) and blocks OpenSSH option injection.
pub fn validate_ssh_target(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("SSH 主机不能为空".to_string());
    }
    if trimmed.len() > 256 {
        return Err("SSH 主机名过长".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("SSH 主机名不能以 '-' 开头".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '.' | '-' | '_' | ':' | '[' | ']'))
    {
        return Err("SSH 主机包含非法字符，仅支持字母、数字及 @ . - _ : [ ]".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn validate_wsl_distro_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.starts_with('-') {
        return Err("无效的 WSL 发行版名称".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ' '))
    {
        return Err("WSL 发行版名称包含非法字符".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn validate_wsl_abs_binary_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with('/') || trimmed.len() > 200 {
        return Err("无效的 WSL mgs 绝对路径".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'))
    {
        return Err("WSL mgs 路径包含不支持的特殊字符".to_string());
    }
    if trimmed.contains("..") {
        return Err("WSL mgs 路径不能包含相对上级目录".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn validate_node_identifier(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.starts_with('-') {
        return Err(format!("无效的 {label}"));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':' | '/'))
    {
        return Err(format!("{label} 包含非法字符"));
    }
    Ok(trimmed.to_string())
}

/// Single-quotes an argument safely for POSIX `/bin/sh`.
pub fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

/// Parses non-wildcard `Host` aliases from `~/.ssh/config`.
pub fn parse_ssh_config_hosts(content: &str) -> Vec<String> {
    let mut hosts = Vec::new();
    for raw_line in content.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(keyword) = parts.next() else {
            continue;
        };
        if !keyword.eq_ignore_ascii_case("host") {
            continue;
        }
        for token in parts {
            if token.contains('*') || token.contains('?') || token.starts_with('!') {
                continue;
            }
            if validate_ssh_target(token).is_ok() && !hosts.iter().any(|h| h == token) {
                hosts.push(token.to_string());
            }
        }
    }
    hosts
}

pub fn list_ssh_config_hosts() -> Vec<String> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let cfg_path = home.join(".ssh").join("config");
    let Ok(content) = std::fs::read_to_string(cfg_path) else {
        return Vec::new();
    };
    parse_ssh_config_hosts(&content)
}

pub fn is_ssh_available() -> bool {
    let mut cmd = Command::new("ssh");
    configure_hidden(&mut cmd);
    cmd.arg("-V")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok()
}

pub fn default_user_mgs_install_path() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let trimmed = local_app_data.trim();
            if !trimmed.is_empty() {
                return Some(
                    PathBuf::from(trimmed)
                        .join("Mangosteen")
                        .join("bin")
                        .join("mgs.exe"),
                );
            }
        }
        dirs::home_dir().map(|h| h.join(".local").join("bin").join("mgs.exe"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        dirs::home_dir().map(|h| h.join(".local").join("bin").join("mgs"))
    }
}

pub fn find_local_mgs_binary() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Some(preferred) = default_user_mgs_install_path()
            && preferred.is_file()
        {
            return Some(preferred);
        }
        if let Some(home) = dirs::home_dir() {
            for candidate in [
                home.join(".local").join("bin").join("mgs.exe"),
                home.join(".bun").join("bin").join("mgs.exe"),
                home.join(".local").join("bin").join("mgs"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        let mut cmd = Command::new("where.exe");
        configure_hidden(&mut cmd);
        cmd.arg("mgs").stdin(Stdio::null());
        if let Ok(out) = cmd.output()
            && out.status.success()
        {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    let p = PathBuf::from(trimmed);
                    if p.is_file() {
                        return Some(p);
                    }
                }
            }
        }
        None
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(home) = dirs::home_dir() {
            for candidate in [
                home.join(".local").join("bin").join("mgs"),
                home.join(".bun").join("bin").join("mgs"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        for static_bin in ["/opt/homebrew/bin/mgs", "/usr/local/bin/mgs"] {
            let p = PathBuf::from(static_bin);
            if p.is_file() {
                return Some(p);
            }
        }
        let mut shells: Vec<String> = Vec::new();
        if let Ok(sh) = std::env::var("SHELL") {
            let trimmed = sh.trim();
            if !trimmed.is_empty() && PathBuf::from(trimmed).is_file() {
                shells.push(trimmed.to_string());
            }
        }
        #[cfg(target_os = "macos")]
        if !shells.iter().any(|s| s == "/bin/zsh") && PathBuf::from("/bin/zsh").is_file() {
            shells.push("/bin/zsh".to_string());
        }
        if !shells.iter().any(|s| s == "sh" || s == "/bin/sh") {
            shells.push("sh".to_string());
        }
        for shell in shells {
            if let Ok(out) = Command::new(&shell)
                .args(["-lc", "command -v mgs"])
                .stdin(Stdio::null())
                .output()
                && out.status.success()
            {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !s.is_empty() && PathBuf::from(&s).is_file() {
                    return Some(PathBuf::from(s));
                }
            }
        }
        None
    }
}

// ---------- Bundled Runtime Seed Binary (Windows & macOS Out-of-the-Box) ----------

/// Parses a SemVer string (e.g. `1.2.0`, `v1.2.3-beta.1`, `hub-v1.3.0`) into `(major, minor, patch)`.
pub fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let cleaned = raw
        .trim()
        .trim_start_matches("hub-")
        .trim_start_matches('v')
        .trim_start_matches('V');
    let core = cleaned.split(['-', '+', ' ', '\r', '\n']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MgsBinaryBuildInfo {
    pub version: String,
    pub commit: Option<String>,
    pub build_time: Option<String>,
}

/// Pure policy check for bundled seed installation:
/// - NEVER overwrites a source-repo symlink (`bun link` developer checkout).
/// - Seeds when no binary is installed yet.
/// - Upgrades monotonically when `seed.version > installed.version`, OR when versions match and
///   `seed.build_time` is strictly newer than `installed.build_time` (never downgrades).
pub fn should_seed_binary_build(
    installed: Option<&MgsBinaryBuildInfo>,
    seed: Option<&MgsBinaryBuildInfo>,
    is_source_symlink: bool,
) -> bool {
    if is_source_symlink {
        return false;
    }
    let Some(inst) = installed else {
        return true;
    };
    let Some(seed_info) = seed else {
        return false;
    };
    let (Some(inst_ver), Some(seed_ver)) = (
        parse_semver_tuple(&inst.version),
        parse_semver_tuple(&seed_info.version),
    ) else {
        return false;
    };
    if seed_ver != inst_ver {
        return seed_ver > inst_ver;
    }
    match (
        inst.build_time
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        seed_info
            .build_time
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(inst_bt), Some(seed_bt)) => seed_bt > inst_bt,
        (None, Some(_)) => true,
        _ => false,
    }
}

pub fn should_seed_binary(
    installed_version: Option<&str>,
    seed_version: Option<&str>,
    is_source_symlink: bool,
) -> bool {
    let inst = installed_version.map(|v| MgsBinaryBuildInfo {
        version: v.to_string(),
        commit: None,
        build_time: None,
    });
    let seed = seed_version.map(|v| MgsBinaryBuildInfo {
        version: v.to_string(),
        commit: None,
        build_time: None,
    });
    should_seed_binary_build(inst.as_ref(), seed.as_ref(), is_source_symlink)
}

/// Returns whether a running Hub's `/api/health` identity matches the expected on-disk binary.
pub fn running_hub_matches_binary(probe: &HttpHubProbe, bin_info: &MgsBinaryBuildInfo) -> bool {
    if probe.hub_version.as_deref() != Some(bin_info.version.as_str()) {
        return false;
    }
    let commit_matches = match (
        probe
            .hub_commit
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        bin_info
            .commit
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(running_commit), Some(bin_commit)) => running_commit == bin_commit,
        (None, Some(_)) => false,
        _ => true,
    };
    if !commit_matches {
        return false;
    }
    match (
        probe
            .hub_build_time
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        bin_info
            .build_time
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(running_bt), Some(bin_bt)) => running_bt == bin_bt,
        (None, Some(_)) => false,
        _ => true,
    }
}

pub fn release_is_newer_than_build(tag_name: &str, current: Option<&MgsBinaryBuildInfo>) -> bool {
    let Some(cur) = current else {
        return true;
    };
    let (Some(rel_ver), Some(cur_ver)) = (
        parse_semver_tuple(tag_name),
        parse_semver_tuple(&cur.version),
    ) else {
        return false;
    };
    rel_ver > cur_ver
}

/// Fail-closed check: returns `true` ONLY when `/api/hub/state?scope=local` contains an explicit
/// `activeRuns` array with zero running entries.
pub fn is_hub_state_explicitly_idle(val: &serde_json::Value) -> bool {
    let Some(runs) = val.get("activeRuns").and_then(|v| v.as_array()) else {
        return false;
    };
    !runs.iter().any(|r| {
        r.get("status")
            .and_then(|s| s.as_str())
            .map(|s| s == "running")
            .unwrap_or(true)
    })
}

pub fn is_source_mgs_symlink(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.file_type().is_symlink() {
        return false;
    }
    if let Ok(target) = std::fs::read_link(path) {
        let lower = target.to_string_lossy().to_ascii_lowercase();
        if lower.ends_with(".ts")
            || lower.ends_with(".tsx")
            || lower.ends_with(".js")
            || lower.ends_with(".mjs")
        {
            return true;
        }
    }
    true
}

pub fn probe_mgs_binary_build_info(bin: &Path) -> Option<MgsBinaryBuildInfo> {
    let mut json_cmd = Command::new(bin);
    configure_hidden(&mut json_cmd);
    json_cmd.args(["version", "--json"]).stdin(Stdio::null());
    if let Ok(out) = json_cmd.output()
        && out.status.success()
        && let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout)
        && let Some(version) = val
            .get("version")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| parse_semver_tuple(v).is_some())
    {
        let commit = val
            .get("commit")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let build_time = val
            .get("buildTime")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        return Some(MgsBinaryBuildInfo {
            version: version.to_string(),
            commit,
            build_time,
        });
    }
    probe_mgs_binary_version(bin).map(|version| MgsBinaryBuildInfo {
        version,
        commit: None,
        build_time: None,
    })
}

pub fn probe_mgs_binary_version(bin: &Path) -> Option<String> {
    let mut cmd = Command::new(bin);
    configure_hidden(&mut cmd);
    cmd.arg("--version").stdin(Stdio::null());
    if let Ok(out) = cmd.output()
        && out.status.success()
    {
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if parse_semver_tuple(&text).is_some() {
            return Some(text);
        }
    }
    let mut status_cmd = Command::new(bin);
    configure_hidden(&mut status_cmd);
    status_cmd.args(["status", "--json"]).stdin(Stdio::null());
    if let Ok(out) = status_cmd.output() {
        let text = String::from_utf8_lossy(&out.stdout);
        if let Ok(parsed) = parse_cli_status_json(&text)
            && let Some(v) = parsed.version
            && parse_semver_tuple(&v).is_some()
        {
            return Some(v);
        }
    }
    None
}

pub fn bundled_seed_binary_path(resource_dir: &Path) -> Option<PathBuf> {
    let candidates: &[&str] = if cfg!(target_os = "windows") {
        &[
            "seed/mgs-seed.exe",
            "resources/mgs-seed.exe",
            "mgs-seed.exe",
        ]
    } else {
        &["seed/mgs-seed", "resources/mgs-seed", "mgs-seed"]
    };
    for rel in candidates {
        let full = resource_dir.join(rel);
        if let Ok(meta) = std::fs::metadata(&full)
            && meta.is_file()
            && meta.len() > 1024
        {
            return Some(full);
        }
    }
    None
}

#[derive(Debug, Clone)]
pub struct SeedBinaryOutcome {
    pub path: PathBuf,
    pub seeded: bool,
    pub upgraded: bool,
    pub is_source_symlink: bool,
    pub version: Option<String>,
    pub build_info: Option<MgsBinaryBuildInfo>,
}

/// Ensures the user's standard `mgs` binary (`%LOCALAPPDATA%\Mangosteen\bin\mgs.exe` on Windows,
/// `~/.local/bin/mgs` on macOS/Linux) is seeded from the Desktop bundle when missing or older,
/// without ever overwriting source-repo symlinks or downgrading a newer standalone install.
pub fn ensure_seeded_local_mgs_binary(
    resource_dir: Option<&Path>,
) -> Result<Option<SeedBinaryOutcome>, String> {
    let Some(res_dir) = resource_dir else {
        return Ok(None);
    };
    let Some(seed_path) = bundled_seed_binary_path(res_dir) else {
        return Ok(None);
    };
    let Some(target_path) = default_user_mgs_install_path() else {
        return Err("无法解析本机用户二进制安装目录".to_string());
    };

    if is_source_mgs_symlink(&target_path) {
        let build_info = probe_mgs_binary_build_info(&target_path);
        return Ok(Some(SeedBinaryOutcome {
            path: target_path,
            seeded: false,
            upgraded: false,
            is_source_symlink: true,
            version: build_info.as_ref().map(|b| b.version.clone()),
            build_info,
        }));
    }

    // Also protect developer source-repo `bun link` installs in `~/.bun/bin/mgs` (or elsewhere on PATH)
    // so seeding `~/.local/bin/mgs` never silently shadows an active source checkout.
    if let Some(existing_bin) = find_local_mgs_binary()
        && existing_bin != target_path
        && is_source_mgs_symlink(&existing_bin)
    {
        let build_info = probe_mgs_binary_build_info(&existing_bin);
        return Ok(Some(SeedBinaryOutcome {
            path: existing_bin,
            seeded: false,
            upgraded: false,
            is_source_symlink: true,
            version: build_info.as_ref().map(|b| b.version.clone()),
            build_info,
        }));
    }

    let existed = target_path.is_file();
    let installed_info = if existed {
        probe_mgs_binary_build_info(&target_path)
    } else {
        None
    };
    let seed_info = probe_mgs_binary_build_info(&seed_path);

    if !should_seed_binary_build(installed_info.as_ref(), seed_info.as_ref(), false) {
        let current = installed_info.or(seed_info);
        return Ok(Some(SeedBinaryOutcome {
            path: target_path,
            seeded: false,
            upgraded: false,
            is_source_symlink: false,
            version: current.as_ref().map(|b| b.version.clone()),
            build_info: current,
        }));
    }

    if let Some(parent) = target_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建本机 Runtime 目录失败 ({}): {e}", parent.display()))?;
    }

    let tmp_path = target_path.with_extension(format!("seed-tmp-{}", std::process::id()));
    std::fs::copy(&seed_path, &tmp_path)
        .map_err(|e| format!("释放内置 mgs 种子二进制失败: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o755));
    }

    #[cfg(target_os = "windows")]
    {
        if existed {
            let old_path = target_path.with_extension("exe.old");
            let _ = std::fs::remove_file(&old_path);
            let _ = std::fs::rename(&target_path, &old_path);
        }
    }

    if let Err(err) = std::fs::rename(&tmp_path, &target_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("落盘本机 mgs 二进制失败: {err}"));
    }

    #[cfg(target_os = "windows")]
    if let Some(parent) = target_path.parent() {
        ensure_windows_user_path_entry(parent);
    }

    Ok(Some(SeedBinaryOutcome {
        path: target_path,
        seeded: true,
        upgraded: existed,
        is_source_symlink: false,
        version: seed_info.as_ref().map(|b| b.version.clone()),
        build_info: seed_info,
    }))
}

#[cfg(target_os = "windows")]
fn ensure_windows_user_path_entry(dir: &Path) {
    let dir_str = dir.to_string_lossy().replace('\'', "''");
    let script = format!(
        "$d = '{dir_str}'; $cur = [Environment]::GetEnvironmentVariable('Path', 'User'); \
         $parts = @(); if ($cur) {{ $parts = $cur.Split(';') | Where-Object {{ $_.Trim() -ne '' }} }}; \
         if (-not ($parts | Where-Object {{ $_.TrimEnd('\\') -ieq $d.TrimEnd('\\') }})) {{ \
           [Environment]::SetEnvironmentVariable('Path', ((@($parts) + $d) -join ';'), 'User') \
         }}"
    );
    let mut cmd = Command::new("powershell.exe");
    configure_hidden(&mut cmd);
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _ = cmd.status();
}

// ---------- CLI `mgs status --json`, Offline Binary Discovery & Identity Cross-Check ----------

pub fn parse_cli_status_json(raw: &str) -> Result<CliStatusProbe, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("mgs status --json 返回为空".to_string());
    }
    let val: serde_json::Value = serde_json::from_str(trimmed).or_else(|_| {
        // Fallback 1: single-line JSON object at the end in case login scripts printed banners.
        if let Some(v) = trimmed.lines().rev().find_map(|line| {
            let l = line.trim();
            if l.starts_with('{') && l.ends_with('}') {
                serde_json::from_str::<serde_json::Value>(l).ok()
            } else {
                None
            }
        }) {
            return Ok(v);
        }
        // Fallback 2: multi-line pretty-printed JSON object preceded by login shell banners.
        let end = trimmed.rfind('}').map(|i| i + 1).unwrap_or(trimmed.len());
        let slice = &trimmed[..end];
        let mut starts: Vec<usize> = slice
            .char_indices()
            .filter_map(|(idx, ch)| {
                (ch == '{' && (idx == 0 || slice.as_bytes()[idx - 1] == b'\n')).then_some(idx)
            })
            .collect();
        starts.reverse();
        for idx in starts {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&slice[idx..])
                && v.is_object()
            {
                return Ok(v);
            }
        }
        Err("无法解析 mgs status --json 输出".to_string())
    })?;

    let info = val.get("info").and_then(|v| v.as_object());
    let running = val
        .get("running")
        .and_then(|v| v.as_bool())
        .or_else(|| val.get("ok").and_then(|v| v.as_bool()))
        .unwrap_or(false);
    let url = val
        .get("url")
        .or_else(|| info.and_then(|i| i.get("url")))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let runtime_id = val
        .get("runtimeId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let capabilities = val
        .get("capabilities")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(ToString::to_string))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let version = val
        .get("version")
        .or_else(|| info.and_then(|i| i.get("version")))
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let pid = val
        .get("pid")
        .or_else(|| val.get("serverPid"))
        .or_else(|| info.and_then(|i| i.get("pid")))
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok());
    let raw_error = val
        .get("runtimeIdError")
        .or_else(|| val.get("reason"))
        .or_else(|| val.get("error"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string);

    Ok(CliStatusProbe {
        running,
        url,
        runtime_id,
        capabilities,
        version,
        pid,
        mgs_path: None,
        raw_error,
    })
}

/// Cross-checks `runtimeId` (and optional port) reported by CLI (`wsl.exe`/`ssh mgs status --json`)
/// against the HTTP loopback `/api/health` / `/api/hub/state` response.
pub fn cross_check_runtime_identity(
    cli_probe: Option<&CliStatusProbe>,
    expected_port: u16,
    http_runtime_id: Option<&str>,
) -> Result<Option<String>, String> {
    let clean_http = http_runtime_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let clean_cli = cli_probe
        .and_then(|p| p.runtime_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    if let Some(cli) = cli_probe
        && cli.running
        && let Some(ref cli_url) = cli.url
    {
        let actual_port = profile_url_port(cli_url);
        if actual_port != expected_port {
            return Err(format!(
                "目标环境服务监听端口为 {actual_port}，与当前配置端口 {expected_port} 不一致（可能连接到了错误的发行版或实例）"
            ));
        }
    }

    match (clean_cli, clean_http) {
        (Some(cli_id), Some(http_id)) => {
            if !cli_id.eq_ignore_ascii_case(&http_id) {
                return Err(format!(
                    "身份交叉核验失败：目标端口返回的 runtimeId ({http_id}) 与环境 CLI 上报 ({cli_id}) 不一致（可能是错误的 WSL 发行版或端口冲突）"
                ));
            }
            Ok(Some(http_id))
        }
        (Some(cli_id), None) => Ok(Some(cli_id)),
        (None, Some(http_id)) => Ok(Some(http_id)),
        (None, None) => Ok(None),
    }
}

/// Offline check for an installed `mgs` binary inside a WSL distro (never touches the internet).
pub fn probe_wsl_mgs_binary(distro: &str) -> Result<Option<String>, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let mut cmd = Command::new("wsl.exe");
    configure_hidden(&mut cmd);
    cmd.args([
        "-d",
        &clean_distro,
        "--exec",
        "sh",
        "-lc",
        r#"export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:$PATH"; command -v mgs 2>/dev/null || { [ -x "$HOME/.local/bin/mgs" ] && echo "$HOME/.local/bin/mgs"; }"#,
    ])
    .stdin(Stdio::null());

    let out = cmd
        .output()
        .map_err(|e| format!("无法调用 wsl.exe 检测发行版「{clean_distro}」: {e}"))?;
    if !out.status.success() {
        return Ok(None);
    }
    let path = String::from_utf8_lossy(&out.stdout)
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| l.starts_with('/'))
        .map(ToString::to_string);
    match path {
        Some(p) => Ok(Some(validate_wsl_abs_binary_path(&p)?)),
        None => Ok(None),
    }
}

/// Offline check for an installed `mgs` binary on an SSH host (never touches GitHub).
pub fn probe_ssh_mgs_binary(ssh_target: &str) -> Result<Option<String>, String> {
    let clean_target = validate_ssh_target(ssh_target)?;
    let mut cmd = Command::new("ssh");
    configure_hidden(&mut cmd);
    cmd.args([
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        "--",
        &clean_target,
        r#"sh -lc 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; command -v mgs 2>/dev/null || { [ -x "$HOME/.local/bin/mgs" ] && echo "$HOME/.local/bin/mgs"; }'"#,
    ])
    .stdin(Stdio::null());

    let out = cmd
        .output()
        .map_err(|e| format!("无法通过 SSH 检测远端 mgs: {e}"))?;
    if !out.status.success() {
        return Ok(None);
    }
    let path = String::from_utf8_lossy(&out.stdout)
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| l.starts_with('/'))
        .map(ToString::to_string);
    Ok(path)
}

/// Executes `wsl.exe -d <distro> --exec mgs status --json` (waking the WSL distro on demand
/// and reading its `runtimeId` / `capabilities`). Falls back to the resolved absolute path
/// if `mgs` lives in `~/.local/bin` outside Windows-spawned non-login PATH.
pub fn probe_wsl_cli_status(distro: &str) -> Result<CliStatusProbe, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let mut direct = Command::new("wsl.exe");
    configure_hidden(&mut direct);
    direct
        .args(["-d", &clean_distro, "--exec", "mgs", "status", "--json"])
        .stdin(Stdio::null());

    if let Ok(out) = direct.output() {
        let stdout = String::from_utf8_lossy(&out.stdout);
        if let Ok(parsed) = parse_cli_status_json(&stdout) {
            return Ok(parsed);
        }
    }

    let Some(abs_path) = probe_wsl_mgs_binary(&clean_distro)? else {
        return Err(format!(
            "WSL 发行版「{clean_distro}」未检测到已安装的 mgs，请确认发行版名称或先部署服务"
        ));
    };
    let mut exec_abs = Command::new("wsl.exe");
    configure_hidden(&mut exec_abs);
    exec_abs
        .args(["-d", &clean_distro, "--exec", &abs_path, "status", "--json"])
        .stdin(Stdio::null());

    let out = exec_abs
        .output()
        .map_err(|e| format!("在 WSL「{clean_distro}」中执行 mgs status 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut parsed = parse_cli_status_json(&stdout).map_err(|e| {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if stderr.is_empty() {
            format!("WSL「{clean_distro}」状态探测失败: {e}")
        } else {
            format!("WSL「{clean_distro}」状态探测失败: {stderr}")
        }
    })?;
    parsed.mgs_path = Some(abs_path);
    Ok(parsed)
}

/// Runs `mgs status --json` on an authenticated SSH target for identity cross-checking.
pub fn probe_ssh_cli_status(ssh_target: &str) -> Result<CliStatusProbe, String> {
    let clean_target = validate_ssh_target(ssh_target)?;
    let mut cmd = Command::new("ssh");
    configure_hidden(&mut cmd);
    cmd.args([
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        "--",
        &clean_target,
        r#"sh -lc 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; mgs status --json'"#,
    ])
    .stdin(Stdio::null());

    let out = cmd
        .output()
        .map_err(|e| format!("无法通过 SSH 执行 mgs status: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    parse_cli_status_json(&stdout).map_err(|e| {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if stderr.is_empty() {
            format!("SSH 主机 {clean_target} 状态探测失败: {e}")
        } else {
            format!("SSH 主机 {clean_target} 状态探测失败: {stderr}")
        }
    })
}

pub fn probe_local_cli_status() -> Result<CliStatusProbe, String> {
    let Some(bin) = find_local_mgs_binary() else {
        return Err("本机未找到 mgs 可执行文件".to_string());
    };
    let mut cmd = Command::new(&bin);
    configure_hidden(&mut cmd);
    cmd.args(["status", "--json"]).stdin(Stdio::null());
    let out = cmd
        .output()
        .map_err(|e| format!("执行本机 mgs status 失败: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut parsed = parse_cli_status_json(&stdout)?;
    parsed.mgs_path = Some(bin.to_string_lossy().to_string());
    Ok(parsed)
}

// ---------- Opt-in Windows WSL Logon Keepalive (schtasks.exe, NEVER edits .wslconfig) ----------

/// Builds a deterministic, safe Windows Scheduled Task name for a WSL distro.
pub fn wsl_keepalive_task_name(distro: &str) -> Result<String, String> {
    let clean = validate_wsl_distro_name(distro)?;
    let sanitized: String = clean
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(36)
        .collect();
    let short = &profile_short_hash(&clean.to_ascii_lowercase())[..6];
    Ok(format!("MangosteenWslKeepalive-{sanitized}-{short}"))
}

/// Builds the exact `schtasks.exe` `/Create` arguments for a per-user windowless ONLOGON task
/// running `wsl.exe -d <distro> --exec <abs_mgs_path> service hold`.
/// Never modifies `%USERPROFILE%\.wslconfig`.
pub fn build_schtasks_create_args(distro: &str, abs_mgs_path: &str) -> Result<Vec<String>, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let clean_bin = validate_wsl_abs_binary_path(abs_mgs_path)?;
    let task_name = wsl_keepalive_task_name(&clean_distro)?;
    let distro_arg = if clean_distro.contains(' ') {
        format!("\"{clean_distro}\"")
    } else {
        clean_distro
    };
    let tr_cmd =
        format!("conhost.exe --headless wsl.exe -d {distro_arg} --exec {clean_bin} service hold");
    if tr_cmd.len() > 260 {
        return Err("生成的 Windows 计划任务命令超过 260 字符限制".to_string());
    }
    Ok(vec![
        "/Create".to_string(),
        "/F".to_string(),
        "/SC".to_string(),
        "ONLOGON".to_string(),
        "/RL".to_string(),
        "LIMITED".to_string(),
        "/TN".to_string(),
        task_name,
        "/TR".to_string(),
        tr_cmd,
    ])
}

pub fn build_schtasks_delete_args(distro: &str) -> Result<Vec<String>, String> {
    let task_name = wsl_keepalive_task_name(distro)?;
    Ok(vec![
        "/Delete".to_string(),
        "/TN".to_string(),
        task_name,
        "/F".to_string(),
    ])
}

pub fn build_schtasks_query_args(distro: &str) -> Result<Vec<String>, String> {
    let task_name = wsl_keepalive_task_name(distro)?;
    Ok(vec![
        "/Query".to_string(),
        "/TN".to_string(),
        task_name,
        "/FO".to_string(),
        "LIST".to_string(),
    ])
}

/// Parses `schtasks.exe /Query /TN ... /FO LIST` output into `(registered, active_running, status_label)`.
pub fn parse_schtasks_query_output(output: &str) -> (bool, bool, Option<String>) {
    let trimmed = output.trim();
    if trimmed.is_empty() {
        return (false, false, None);
    }
    let mut found_task = false;
    let mut active = false;
    let mut status_text = None;
    for line in trimmed.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("taskname:") || line.starts_with("任务名:") {
            found_task = true;
        }
        if (lower.starts_with("status:") || line.starts_with("状态:"))
            && let Some((_, rhs)) = line.split_once(':')
        {
            let val = rhs.trim();
            status_text = Some(val.to_string());
            let vl = val.to_ascii_lowercase();
            if vl.contains("running") || val.contains("正在运行") {
                active = true;
            }
        }
    }
    (found_task || status_text.is_some(), active, status_text)
}

pub fn query_wsl_keepalive_status(
    distro: Option<&str>,
    configured_enabled: bool,
) -> WslKeepaliveStatus {
    let Some(raw_distro) = distro.map(str::trim).filter(|s| !s.is_empty()) else {
        return WslKeepaliveStatus {
            supported: false,
            enabled: false,
            active: false,
            task_name: None,
            distro: None,
            detail: None,
        };
    };

    #[cfg(not(target_os = "windows"))]
    {
        let task_name = wsl_keepalive_task_name(raw_distro).ok();
        WslKeepaliveStatus {
            supported: false,
            enabled: configured_enabled,
            active: false,
            task_name,
            distro: Some(raw_distro.to_string()),
            detail: Some("仅 Windows 主机支持 WSL 登录保活任务".to_string()),
        }
    }

    #[cfg(target_os = "windows")]
    {
        let Ok(task_name) = wsl_keepalive_task_name(raw_distro) else {
            return WslKeepaliveStatus {
                supported: false,
                enabled: false,
                active: false,
                task_name: None,
                distro: Some(raw_distro.to_string()),
                detail: Some("无效的 WSL 发行版名称".to_string()),
            };
        };
        let Ok(args) = build_schtasks_query_args(raw_distro) else {
            return WslKeepaliveStatus {
                supported: true,
                enabled: configured_enabled,
                active: false,
                task_name: Some(task_name),
                distro: Some(raw_distro.to_string()),
                detail: Some("查询登录保活任务失败".to_string()),
            };
        };
        let mut cmd = Command::new("schtasks.exe");
        configure_hidden(&mut cmd);
        cmd.args(&args).stdin(Stdio::null());
        match cmd.output() {
            Ok(out) if out.status.success() => {
                let text = String::from_utf8_lossy(&out.stdout);
                let (registered, active, status_label) = parse_schtasks_query_output(&text);
                WslKeepaliveStatus {
                    supported: true,
                    enabled: registered,
                    active,
                    task_name: Some(task_name),
                    distro: Some(raw_distro.to_string()),
                    detail: if active {
                        Some("保活任务正在运行".to_string())
                    } else if registered {
                        Some(format!(
                            "已注册登录任务（{}）",
                            status_label.unwrap_or_else(|| "就绪".to_string())
                        ))
                    } else {
                        Some("未开启".to_string())
                    },
                }
            }
            _ => WslKeepaliveStatus {
                supported: true,
                enabled: false,
                active: false,
                task_name: Some(task_name),
                distro: Some(raw_distro.to_string()),
                detail: Some(if configured_enabled {
                    "计划任务未注册，可重新开启".to_string()
                } else {
                    "未开启".to_string()
                }),
            },
        }
    }
}

pub fn set_wsl_keepalive(distro: &str, enabled: bool) -> Result<WslKeepaliveStatus, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (clean_distro, enabled);
        Err("WSL 登录后保活任务仅支持在 Windows 主机上配置".to_string())
    }
    #[cfg(target_os = "windows")]
    {
        let task_name = wsl_keepalive_task_name(&clean_distro)?;
        if enabled {
            let abs_mgs = probe_wsl_mgs_binary(&clean_distro)?.ok_or_else(|| {
                format!("无法在 WSL「{clean_distro}」中解析 mgs 绝对路径，请先安装 mgs")
            })?;
            let args = build_schtasks_create_args(&clean_distro, &abs_mgs)?;
            let mut cmd = Command::new("schtasks.exe");
            configure_hidden(&mut cmd);
            cmd.args(&args).stdin(Stdio::null());
            let out = cmd
                .output()
                .map_err(|e| format!("调用 schtasks.exe 注册登录任务失败: {e}"))?;
            if !out.status.success() {
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
                return Err(format!(
                    "注册 Windows 登录保活任务失败: {}",
                    if !err.is_empty() { err } else { stdout }
                ));
            }
            let mut run_now = Command::new("schtasks.exe");
            configure_hidden(&mut run_now);
            let _ = run_now
                .args(["/Run", "/TN", &task_name])
                .stdin(Stdio::null())
                .output();
            Ok(query_wsl_keepalive_status(Some(&clean_distro), true))
        } else {
            let mut end_now = Command::new("schtasks.exe");
            configure_hidden(&mut end_now);
            let _ = end_now
                .args(["/End", "/TN", &task_name])
                .stdin(Stdio::null())
                .output();

            let args = build_schtasks_delete_args(&clean_distro)?;
            let mut cmd = Command::new("schtasks.exe");
            configure_hidden(&mut cmd);
            cmd.args(&args).stdin(Stdio::null());
            let out = cmd
                .output()
                .map_err(|e| format!("调用 schtasks.exe 删除登录任务失败: {e}"))?;
            if !out.status.success() {
                let combined = format!(
                    "{} {}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                )
                .to_ascii_lowercase();
                if !combined.contains("cannot find") && !combined.contains("找不到") {
                    return Err(format!(
                        "删除 Windows 登录保活任务失败: {}",
                        combined.trim()
                    ));
                }
            }
            Ok(query_wsl_keepalive_status(Some(&clean_distro), false))
        }
    }
}

// ---------- Hub Release Installer Lookup (ONLY invoked on explicit deploy/upgrade) ----------

/// Selects the newest non-draft Hub release (never `desktop-v*`) that includes `install.sh`.
pub fn select_latest_hub_release_installer(
    releases: &[serde_json::Value],
) -> Option<ResolvedHubReleaseInstaller> {
    for rel in releases {
        if rel.get("draft").and_then(|v| v.as_bool()).unwrap_or(false) {
            continue;
        }
        let tag = rel
            .get("tag_name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if tag.is_empty() || tag.starts_with("desktop-v") {
            continue;
        }
        let assets = rel.get("assets").and_then(|v| v.as_array());
        let find_asset = |pred: &dyn Fn(&str) -> bool| -> Option<String> {
            assets.and_then(|arr| {
                arr.iter().find_map(|a| {
                    let name = a.get("name")?.as_str()?;
                    if pred(name) {
                        a.get("browser_download_url")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                    } else {
                        None
                    }
                })
            })
        };
        let install_url = find_asset(&|n| n == "install.sh");
        if let Some(url) = install_url {
            return Some(ResolvedHubReleaseInstaller {
                tag_name: tag.to_string(),
                install_script_url: url,
                manifest_url: find_asset(&|n| n == "manifest.json"),
                linux_x64_url: find_asset(&|n| n == "mgs-linux-x64" || n == "mgs-linux-amd64"),
                linux_arm64_url: find_asset(&|n| {
                    n == "mgs-linux-arm64" || n == "mgs-linux-aarch64"
                }),
                windows_x64_url: find_asset(&|n| {
                    n == "mgs-windows-x64.exe" || n == "mgs-win32-x64.exe"
                }),
            });
        }
    }
    None
}

pub async fn resolve_latest_hub_installer(
    repo: &str,
) -> Result<ResolvedHubReleaseInstaller, String> {
    let api_url = format!("https://api.github.com/repos/{repo}/releases?per_page=20");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .user_agent(format!("MangosteenDesktop/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;
    let resp = client
        .get(&api_url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("查询 Hub Release 列表失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "查询 Hub Release 列表失败 (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let releases = resp
        .json::<Vec<serde_json::Value>>()
        .await
        .map_err(|e| format!("解析 Hub Release 列表失败: {e}"))?;
    select_latest_hub_release_installer(&releases)
        .ok_or_else(|| format!("未在 {repo} 找到已发布的 Hub 独立版本（非 desktop-v*）"))
}

// ---------- HTTP Hub Health, Auth, RuntimeId & Capability Probing ----------

pub async fn probe_hub_http(base_url: &str, bearer: Option<&str>) -> HttpHubProbe {
    let clean_base = base_url.trim_end_matches('/');
    let mut client_builder = reqwest::Client::builder().timeout(Duration::from_secs(4));
    if is_loopback_hub_url(clean_base) {
        client_builder = client_builder.no_proxy();
    }
    let client = match client_builder.build() {
        Ok(c) => c,
        Err(e) => {
            return HttpHubProbe {
                error: Some(format!("创建网络客户端失败: {e}")),
                ..Default::default()
            };
        }
    };

    let mut auth_req = client.get(format!("{clean_base}/api/auth/status"));
    if let Some(tok) = bearer.filter(|t| !t.is_empty()) {
        auth_req = auth_req.header("Authorization", format!("Bearer {tok}"));
    }

    let auth_res = match auth_req.send().await {
        Ok(res) => res,
        Err(err) => {
            return HttpHubProbe {
                error: Some(format!("无法连接到 Hub：{err}")),
                ..Default::default()
            };
        }
    };

    if !auth_res.status().is_success() {
        return HttpHubProbe {
            error: Some(format!("目标服务返回 HTTP {}", auth_res.status().as_u16())),
            ..Default::default()
        };
    }

    let auth_json = auth_res
        .json::<serde_json::Value>()
        .await
        .unwrap_or_default();
    let required = auth_json
        .get("required")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let authenticated = auth_json
        .get("authenticated")
        .and_then(|v| v.as_bool())
        .unwrap_or(!required);

    if required && !authenticated {
        return HttpHubProbe {
            reachable: true,
            authenticated: false,
            auth_required: true,
            error: Some("该 Hub 开启了访问密码，请输入正确密码".to_string()),
            ..Default::default()
        };
    }

    let mut health_req = client.get(format!("{clean_base}/api/health"));
    if let Some(tok) = bearer.filter(|t| !t.is_empty()) {
        health_req = health_req.header("Authorization", format!("Bearer {tok}"));
    }

    let mut hub_version = None;
    let mut hub_commit = None;
    let mut hub_build_time = None;
    let mut install_mode = None;
    let mut runtime_id = None;
    let mut instance_nonce = None;
    let mut capabilities: Vec<String> = Vec::new();
    let mut pid = None;

    if let Ok(res) = health_req.send().await
        && res.status().is_success()
        && let Ok(v) = res.json::<serde_json::Value>().await
    {
        hub_version = v
            .get("version")
            .and_then(|s| s.as_str())
            .map(ToString::to_string);
        hub_commit = v
            .get("commit")
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        hub_build_time = v
            .get("buildTime")
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        install_mode = v
            .get("installMode")
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        runtime_id = v
            .get("runtimeId")
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        instance_nonce = v
            .get("instanceNonce")
            .and_then(|s| s.as_str())
            .map(ToString::to_string);
        pid = v
            .get("serverPid")
            .or_else(|| v.get("pid"))
            .and_then(|n| n.as_u64())
            .and_then(|n| u32::try_from(n).ok());
        if let Some(arr) = v.get("capabilities").and_then(|c| c.as_array()) {
            capabilities = arr
                .iter()
                .filter_map(|item| item.as_str().map(ToString::to_string))
                .collect();
        }
    }

    if capabilities.is_empty() || runtime_id.is_none() {
        let mut state_req = client.get(format!("{clean_base}/api/hub/state?scope=local"));
        if let Some(tok) = bearer.filter(|t| !t.is_empty()) {
            state_req = state_req.header("Authorization", format!("Bearer {tok}"));
        }
        if let Ok(res) = state_req.send().await
            && res.status().is_success()
            && let Ok(v) = res.json::<serde_json::Value>().await
        {
            if runtime_id.is_none() {
                runtime_id = v
                    .get("runtimeId")
                    .and_then(|s| s.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
            }
            if capabilities.is_empty()
                && let Some(arr) = v.get("capabilities").and_then(|c| c.as_array())
            {
                capabilities = arr
                    .iter()
                    .filter_map(|item| item.as_str().map(ToString::to_string))
                    .collect();
            }
        }
    }

    HttpHubProbe {
        reachable: true,
        authenticated: true,
        auth_required: required,
        hub_version,
        hub_commit,
        hub_build_time,
        install_mode,
        runtime_id,
        instance_nonce,
        capabilities,
        pid,
        error: None,
    }
}

pub async fn probe_hub_health(base_url: &str) -> Option<String> {
    let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(2));
    if is_loopback_hub_url(base_url) {
        builder = builder.no_proxy();
    }
    let client = builder.build().ok()?;
    let url = format!("{}/api/health", base_url.trim_end_matches('/'));
    let resp = client.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.json::<serde_json::Value>().await.ok()?;
    if body.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }
    let has_runtime_id = body
        .get("runtimeId")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty());
    let has_scope_local = body
        .get("capabilities")
        .and_then(|v| v.as_array())
        .is_some_and(|arr| arr.iter().any(|c| c.as_str() == Some("scope-local")));
    if !has_runtime_id || !has_scope_local {
        return None;
    }
    let version = body
        .get("version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)?;
    Some(version)
}

/// Checks if a Hub is reachable (either `/api/health` 200 OK or `/api/auth/status` 200 OK for password-protected Hubs).
pub async fn probe_hub_reachable(base_url: &str) -> Option<Option<String>> {
    if let Some(v) = probe_hub_health(base_url).await {
        return Some(Some(v));
    }
    let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(2));
    if is_loopback_hub_url(base_url) {
        builder = builder.no_proxy();
    }
    let client = builder.build().ok()?;
    let url = format!("{}/api/auth/status", base_url.trim_end_matches('/'));
    let resp = client.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.json::<serde_json::Value>().await.ok()?;
    if body.get("required").is_some() {
        return Some(None);
    }
    None
}

/// WSL on-demand wakeup: if loopback is unreachable, executes `wsl.exe -d <distro> --exec mgs status --json`
/// to wake the distro & resolve its `runtimeId`, then retries loopback. Never hits GitHub/remote installer.
pub async fn wake_wsl_and_probe(
    distro: &str,
    base_url: &str,
    bearer: Option<&str>,
    always_cli_crosscheck: bool,
) -> (HttpHubProbe, Option<CliStatusProbe>, Option<String>) {
    let initial = probe_hub_http(base_url, bearer).await;
    if initial.reachable {
        if always_cli_crosscheck {
            let d = distro.to_string();
            let cli = tokio::task::spawn_blocking(move || probe_wsl_cli_status(&d))
                .await
                .ok()
                .and_then(Result::ok);
            return (initial, cli, None);
        }
        return (initial, None, None);
    }

    let d = distro.to_string();
    let cli_res = tokio::task::spawn_blocking(move || probe_wsl_cli_status(&d))
        .await
        .map_err(|e| format!("WSL 唤醒任务异常: {e}"))
        .and_then(|r| r);

    let (cli_probe, wake_err) = match cli_res {
        Ok(p) => (Some(p), None),
        Err(e) => (None, Some(e)),
    };

    let deadline = Instant::now() + Duration::from_secs(4);
    let mut last_probe = initial;
    while Instant::now() < deadline {
        let retry = probe_hub_http(base_url, bearer).await;
        if retry.reachable {
            return (retry, cli_probe, None);
        }
        last_probe = retry;
        tokio::time::sleep(Duration::from_millis(350)).await;
    }

    let detail = wake_err.or_else(|| {
        if cli_probe.as_ref().is_some_and(|c| !c.running) {
            Some(format!(
                "WSL「{distro}」已唤醒，但 Mangosteen 服务未在运行，请检查 `mgs service status`"
            ))
        } else {
            last_probe.error.clone()
        }
    });
    (last_probe, cli_probe, detail)
}

pub async fn detect_environment(resource_dir: Option<&Path>) -> DesktopEnvironmentInfo {
    let default_port = default_local_hub_port();
    let local_url = format!("http://127.0.0.1:{default_port}");
    let local_version = probe_hub_health(&local_url).await;
    let wsl_distros = detect_wsl_distros();
    let local_mgs_path = find_local_mgs_binary().map(|p| p.to_string_lossy().to_string());
    let bundled_seed_available = resource_dir.and_then(bundled_seed_binary_path).is_some();
    let ssh_available = is_ssh_available();
    let ssh_hosts = if ssh_available {
        list_ssh_config_hosts()
    } else {
        Vec::new()
    };

    DesktopEnvironmentInfo {
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        default_local_port: default_port,
        bundled_seed_available,
        local_hub_reachable: local_version.is_some(),
        local_hub_version: local_version,
        local_mgs_path,
        wsl_distros,
        ssh_available,
        ssh_hosts,
    }
}

/// Shared POSIX shell helpers for source-install protection and capability detection.
const POSIX_MGS_DETECTION_HELPERS: &str = r##"is_source_install() {
  _bin="$1"
  if [ "${MANGOSTEEN_INSTALL_MODE:-}" = "source" ]; then
    return 0
  fi
  if [ -L "$_bin" ]; then
    _target="$(readlink -f "$_bin" 2>/dev/null || readlink "$_bin" 2>/dev/null || true)"
    case "$_target" in
      *.ts|*.tsx|*.js|*.mjs) return 0 ;;
    esac
    if [ -n "$_target" ] && [ -d "$(dirname "$_target")/../../.git" ]; then
      return 0
    fi
  fi
  case "$_bin" in
    *.ts|*.tsx) return 0 ;;
  esac
  if [ -f "$_bin" ]; then
    _head="$(dd if="$_bin" bs=256 count=1 2>/dev/null | tr '\0' ' ' || true)"
    case "$_head" in
      *"#!/usr/bin/env bun"*|*"src/cli/index.ts"*) return 0 ;;
    esac
  fi
  if [ -f "$HUB_DIR/service.json" ] && grep -Eq '"cliPath"[[:space:]]*:[[:space:]]*"[^"]*\.ts"' "$HUB_DIR/service.json" 2>/dev/null; then
    return 0
  fi
  if [ -n "${TARGET_PORT:-}" ] && command -v curl >/dev/null 2>&1; then
    _h="$(curl -fsS --max-time 2 "http://127.0.0.1:${TARGET_PORT}/api/health" 2>/dev/null || true)"
    case "$_h" in
      *'"installMode":"source"'*|*'"installMode": "source"'*) return 0 ;;
    esac
  fi
  return 1
}

is_mgs_up_to_date() {
  _bin="$1"
  _help="$("$_bin" node export status --help 2>&1 || true)"
  case "$_help" in
    *"node export"*) return 0 ;;
  esac
  _help2="$("$_bin" service hold --help 2>&1 || true)"
  case "$_help2" in
    *"service hold"*) return 0 ;;
  esac
  if "$_bin" node export status --json >/dev/null 2>&1; then
    return 0
  fi
  return 1
}
"##;

const POSIX_TARGET_MGS_STATE_PROBE: &str = r##"set -u
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
HUB_DIR="${MANGOSTEEN_HUB_DIR:-$HOME/.mangosteen-hub}"
BIN="$(command -v mgs 2>/dev/null || true)"
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" -o -L "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ]; then echo "MGS_STATE=missing"; exit 0; fi
if [ "${MANGOSTEEN_INSTALL_MODE:-}" = "source" ]; then echo "MGS_STATE=source"; exit 0; fi
if [ -L "$BIN" ]; then
  _t="$(readlink -f "$BIN" 2>/dev/null || readlink "$BIN" 2>/dev/null || true)"
  case "$_t" in *.ts|*.tsx|*.js|*.mjs) echo "MGS_STATE=source"; exit 0 ;; esac
  if [ -n "$_t" ] && [ -d "$(dirname "$_t")/../../.git" ]; then echo "MGS_STATE=source"; exit 0; fi
fi
case "$BIN" in *.ts|*.tsx) echo "MGS_STATE=source"; exit 0 ;; esac
if [ -f "$BIN" ]; then
  _h="$(dd if="$BIN" bs=256 count=1 2>/dev/null | tr '\0' ' ' || true)"
  case "$_h" in *"#!/usr/bin/env bun"*|*"src/cli/index.ts"*) echo "MGS_STATE=source"; exit 0 ;; esac
fi
if [ -f "$HUB_DIR/service.json" ] && grep -Eq '"cliPath"[[:space:]]*:[[:space:]]*"[^"]*\.ts"' "$HUB_DIR/service.json" 2>/dev/null; then
  echo "MGS_STATE=source"; exit 0
fi
_help="$("$BIN" node export status --help 2>&1 || true)"
case "$_help" in *"node export"*) echo "MGS_STATE=up_to_date"; exit 0 ;; esac
_help2="$("$BIN" service hold --help 2>&1 || true)"
case "$_help2" in *"service hold"*) echo "MGS_STATE=up_to_date"; exit 0 ;; esac
if "$BIN" node export status --json >/dev/null 2>&1; then
  echo "MGS_STATE=up_to_date"; exit 0
fi
echo "MGS_STATE=outdated"
"##;

/// Offline probe for `mgs` installation / capability / source-repo state in WSL (zero network calls).
pub fn probe_wsl_mgs_state(distro: &str) -> Result<TargetMgsState, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let mut cmd = Command::new("wsl.exe");
    configure_hidden(&mut cmd);
    cmd.args(["-d", &clean_distro, "--exec", "sh", "-s"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法调用 wsl.exe 检测发行版「{clean_distro}」: {e}"))?;
    if let Some(mut stdin_pipe) = child.stdin.take() {
        let _ = stdin_pipe.write_all(POSIX_TARGET_MGS_STATE_PROBE.as_bytes());
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("检测 WSL「{clean_distro}」mgs 状态失败: {e}"))?;
    if !out.status.success() {
        return Ok(TargetMgsState::Missing);
    }
    Ok(parse_target_mgs_state(&String::from_utf8_lossy(
        &out.stdout,
    )))
}

/// Offline probe for `mgs` installation / capability / source-repo state on an SSH host (zero GitHub calls).
pub fn probe_ssh_mgs_state(ssh_target: &str) -> Result<TargetMgsState, String> {
    let clean_target = validate_ssh_target(ssh_target)?;
    let mut cmd = Command::new("ssh");
    configure_hidden(&mut cmd);
    cmd.args([
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        "--",
        &clean_target,
        "sh -s",
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法通过 SSH 检测远端 mgs 状态: {e}"))?;
    if let Some(mut stdin_pipe) = child.stdin.take() {
        let _ = stdin_pipe.write_all(POSIX_TARGET_MGS_STATE_PROBE.as_bytes());
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("等待 SSH 检测 mgs 状态失败: {e}"))?;
    if !out.status.success() {
        return Ok(TargetMgsState::Missing);
    }
    Ok(parse_target_mgs_state(&String::from_utf8_lossy(
        &out.stdout,
    )))
}

/// Offline probe for local `mgs` state on macOS/Linux.
pub fn probe_local_mgs_state() -> TargetMgsState {
    if cfg!(target_os = "windows") {
        return TargetMgsState::Missing;
    }
    let mut cmd = Command::new("sh");
    configure_hidden(&mut cmd);
    cmd.arg("-s")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let Ok(mut child) = cmd.spawn() else {
        return TargetMgsState::Missing;
    };
    if let Some(mut stdin_pipe) = child.stdin.take() {
        let _ = stdin_pipe.write_all(POSIX_TARGET_MGS_STATE_PROBE.as_bytes());
    }
    match child.wait_with_output() {
        Ok(out) if out.status.success() => {
            parse_target_mgs_state(&String::from_utf8_lossy(&out.stdout))
        }
        _ => TargetMgsState::Missing,
    }
}

fn format_ssh_forward_remote_host(remote_host: &str) -> String {
    if remote_host.contains(':') && !remote_host.starts_with('[') && !remote_host.ends_with(']') {
        format!("[{remote_host}]")
    } else {
        remote_host.to_string()
    }
}

/// Renders the exact systemd user unit content for `~/.config/systemd/user/mangosteen-node-ssh-tunnel.service`.
pub fn build_ssh_forward_unit_content(
    spec: &SshForwardSpec,
    ssh_bin_expr: &str,
) -> Result<String, String> {
    let valid = validate_ssh_forward_spec(
        &spec.ssh_target,
        Some(&spec.remote_host),
        Some(spec.remote_port),
        Some(spec.local_port),
    )?;
    let fmt_remote = format_ssh_forward_remote_host(&valid.remote_host);
    Ok(format!(
        "[Unit]\n\
Description=Mangosteen Node SSH Tunnel Forward\n\
After=network-online.target\n\
\n\
[Service]\n\
Type=simple\n\
ExecStart={ssh_bin_expr} -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:{local}:{remote}:{rport} -o BatchMode=yes {target}\n\
Restart=always\n\
RestartSec=3\n\
\n\
[Install]\n\
WantedBy=default.target\n",
        local = valid.local_port,
        remote = fmt_remote,
        rport = valid.remote_port,
        target = valid.ssh_target,
    ))
}

fn render_ssh_forward_unit_snippet(
    spec: &SshForwardSpec,
    update_node_client_json: bool,
) -> Result<String, String> {
    let valid = validate_ssh_forward_spec(
        &spec.ssh_target,
        Some(&spec.remote_host),
        Some(spec.remote_port),
        Some(spec.local_port),
    )?;
    let unit_body = build_ssh_forward_unit_content(&valid, "${SSH_BIN}")?;
    let forward_url = format!("http://127.0.0.1:{}", valid.local_port);
    let q_forward_url = shell_single_quote(&forward_url);
    let fmt_remote = format_ssh_forward_remote_host(&valid.remote_host);

    let update_client_block = if update_node_client_json {
        format!(
            r#"if [ -f "$HUB_DIR/node_client.json" ]; then
  MGS_NC_FILE="$HUB_DIR/node_client.json" MGS_NC_URL={q_forward_url} sh -c '
    set -eu
    umask 077
    if command -v python3 >/dev/null 2>&1; then
      python3 - <<'\''PY'\''
import json, os
p = os.environ["MGS_NC_FILE"]
u = os.environ["MGS_NC_URL"]
with open(p, "r", encoding="utf-8") as f:
    d = json.load(f)
if not isinstance(d, dict) or not d.get("nodeId") or not d.get("token"):
    raise SystemExit("node_client.json 缺少 nodeId 或 token，无法更新 hubUrl")
d["hubUrl"] = u
tmp = p + ".tmp." + str(os.getpid())
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(d, f, indent=2)
    f.write("\n")
os.replace(tmp, p)
PY
    elif command -v node >/dev/null 2>&1 || command -v bun >/dev/null 2>&1; then
      _js="$(command -v bun 2>/dev/null || command -v node)"
      "$_js" -e '\''const fs=require("fs");const p=process.env.MGS_NC_FILE;const u=process.env.MGS_NC_URL;const d=JSON.parse(fs.readFileSync(p,"utf8"));if(!d||!d.nodeId||!d.token)process.exit(1);d.hubUrl=u;const t=p+".tmp."+process.pid;fs.writeFileSync(t,JSON.stringify(d,null,2)+"\n",{{mode:0o600}});fs.renameSync(t,p);'\''
    else
      _tmp="$MGS_NC_FILE.tmp.$$"
      sed -E "s|\"hubUrl\"[[:space:]]*:[[:space:]]*\"[^\"]*\"|\"hubUrl\": \"$MGS_NC_URL\"|" "$MGS_NC_FILE" > "$_tmp"
      chmod 600 "$_tmp"
      mv -f "$_tmp" "$MGS_NC_FILE"
    fi
  '
  chmod 600 "$HUB_DIR/node_client.json"
  echo "已将 node_client.json 的转发地址更新为 {forward_url}（已保留原 nodeId 与令牌）"
fi
"#
        )
    } else {
        String::new()
    };

    Ok(format!(
        r#"SSH_BIN="$(command -v ssh 2>/dev/null || echo /usr/bin/ssh)"
UNIT_DIR="${{XDG_CONFIG_HOME:-$HOME/.config}}/systemd/user"
UNIT_FILE="$UNIT_DIR/mangosteen-node-ssh-tunnel.service"
mkdir -p "$UNIT_DIR"
chmod 700 "$UNIT_DIR" 2>/dev/null || true
cat > "$UNIT_FILE" <<EOF_MGS_SSH_UNIT
{unit_body}EOF_MGS_SSH_UNIT
chmod 600 "$UNIT_FILE"
if command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1; then
  systemctl --user enable --now mangosteen-node-ssh-tunnel.service >/dev/null 2>&1
  systemctl --user restart mangosteen-node-ssh-tunnel.service >/dev/null 2>&1
  echo "已安装并启动 SSH 转发用户服务 mangosteen-node-ssh-tunnel.service (127.0.0.1:{local_port} -> {ssh_target}/{fmt_remote}:{remote_port})"
else
  echo "当前环境未启用 systemd --user，无法启动 SSH 转发服务 mangosteen-node-ssh-tunnel.service" >&2
  exit 1
fi
{update_client_block}"#,
        local_port = valid.local_port,
        ssh_target = valid.ssh_target,
        remote_port = valid.remote_port,
    ))
}

/// Builds a standalone POSIX shell script that installs/starts `~/.config/systemd/user/mangosteen-node-ssh-tunnel.service`
/// and optionally updates `<hubDir>/node_client.json`'s `hubUrl` to `http://127.0.0.1:<localPort>` without printing the token.
pub fn build_ssh_forward_unit_script(
    spec: &SshForwardSpec,
    update_node_client_json: bool,
) -> Result<String, String> {
    let snippet = render_ssh_forward_unit_snippet(spec, update_node_client_json)?;
    Ok(format!(
        r#"set -eu
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
HUB_DIR="${{MANGOSTEEN_HUB_DIR:-$HOME/.mangosteen-hub}}"
{snippet}"#
    ))
}

fn render_install_binary_block(
    repo: &str,
    installer: Option<&ResolvedHubReleaseInstaller>,
    missing_error_msg: &str,
) -> String {
    if let Some(rel) = installer {
        let q_install_url = shell_single_quote(&rel.install_script_url);
        let q_tag = shell_single_quote(&rel.tag_name);
        let q_repo = shell_single_quote(repo);
        format!(
            r#"  INSTALL_DIR="$HOME/.local/bin"
  if [ -n "${{BIN:-}}" ]; then
    _bin_dir="$(dirname "$BIN")"
    if [ -w "$_bin_dir" ]; then
      INSTALL_DIR="$_bin_dir"
    fi
  fi
  mkdir -p "$INSTALL_DIR"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL {q_install_url} | MANGOSTEEN_REPO={q_repo} sh -s -- --version {q_tag} --install-dir "$INSTALL_DIR"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- {q_install_url} | MANGOSTEEN_REPO={q_repo} sh -s -- --version {q_tag} --install-dir "$INSTALL_DIR"
  else
    echo "缺少 curl/wget，无法自动下载 mgs" >&2
    exit 1
  fi
  BIN="$INSTALL_DIR/mgs"
  export PATH="$INSTALL_DIR:$PATH"
  UPGRADED_BINARY="true""#
        )
    } else {
        let q_msg = shell_single_quote(missing_error_msg);
        format!("  echo {q_msg} >&2\n  exit 1")
    }
}

/// Builds an idempotent POSIX shell script (sent via `sh -s` stdin) for Hub Runtime installation,
/// upgrade (with outdated detection & source-install protection), safe legacy `mgs node` migration,
/// optional SSH-forward systemd user unit, and optional mobile-export enablement.
pub fn build_hub_bootstrap_script(
    options: &HubBootstrapOptions,
    repo: &str,
    installer: Option<&ResolvedHubReleaseInstaller>,
) -> Result<String, String> {
    build_hub_bootstrap_script_inner(options, repo, installer, false)
}

fn build_hub_bootstrap_script_inner(
    options: &HubBootstrapOptions,
    repo: &str,
    installer: Option<&ResolvedHubReleaseInstaller>,
    pre_upgraded_binary: bool,
) -> Result<String, String> {
    let safe_host = validate_bind_or_remote_host(&options.host, "服务监听地址")?;
    let port = validate_port(options.port, "服务端口")?;
    let q_host = shell_single_quote(&safe_host);

    let ssh_forward_snippet = if let Some(ref sf) = options.ssh_forward {
        render_ssh_forward_unit_snippet(sf, true)?
    } else {
        String::new()
    };

    let install_missing_block = render_install_binary_block(
        repo,
        installer,
        "未找到已安装的 mgs，且当前未获取远端安装包，请先在目标机器手动安装 mgs 或联网后重试部署。",
    );
    let upgrade_existing_block = render_install_binary_block(
        repo,
        installer,
        "当前已安装的 mgs 版本过旧，但未获取到远端安装包，请联网后重试一键升级。",
    );

    let force_upgrade_flag = if options.force_upgrade { "1" } else { "0" };
    let migrate_legacy_flag = if options.migrate_legacy_node {
        "1"
    } else {
        "0"
    };
    let enable_export_flag = if options.enable_mobile_export {
        "1"
    } else {
        "0"
    };
    let preserve_bind_flag = if options.preserve_existing_bind {
        "1"
    } else {
        "0"
    };
    let initial_upgraded_binary = if pre_upgraded_binary { "true" } else { "false" };
    let export_enable_args = if options.allow_insecure_lan {
        "node export enable --allow-insecure-lan"
    } else {
        "node export enable"
    };

    let preserve_bind_block = if options.preserve_existing_bind {
        r#"if [ -f "$HUB_DIR/service.json" ]; then
  _svc_host="$(sed -nE 's/.*"host"[[:space:]]*:[[:space:]]*"([^"[:space:]]+)".*/\1/p' "$HUB_DIR/service.json" | head -n 1 || true)"
  case "$_svc_host" in
    ""|-*|*[!A-Za-z0-9._:\[\]-]*) _svc_host="" ;;
  esac
  _svc_port="$(sed -nE 's/.*"port"[[:space:]]*:[[:space:]]*([0-9]+).*/\1/p' "$HUB_DIR/service.json" | head -n 1 || true)"
  if [ -n "$_svc_host" ]; then
    TARGET_HOST="$_svc_host"
  fi
  if [ -n "$_svc_port" ] && [ "$_svc_port" -ge 1 ] 2>/dev/null && [ "$_svc_port" -le 65535 ] 2>/dev/null; then
    TARGET_PORT="$_svc_port"
  fi
  echo "保留现有用户服务监听配置: ${TARGET_HOST}:${TARGET_PORT}"
fi
"#
    } else {
        ""
    };

    let service_install_invocation = if options.preserve_existing_bind {
        r#"if "$BIN" service install --host "$TARGET_HOST" --port "$TARGET_PORT" >/dev/null 2>&1; then
  SERVICE_MODE="service"
  if [ "$UPGRADED_BINARY" = "true" ]; then
    echo "正在重启用户级服务以加载新版二进制..."
    "$BIN" service restart >/dev/null
  fi
else
  if [ "$UPGRADED_BINARY" = "true" ] && "$BIN" status --json >/dev/null 2>&1; then
    if check_no_active_tasks; then
      "$BIN" stop >/dev/null 2>&1 || true
      if "$BIN" service install --host "$TARGET_HOST" --port "$TARGET_PORT" >/dev/null 2>&1; then
        SERVICE_MODE="service"
      fi
    fi
  fi
  if [ "$SERVICE_MODE" != "service" ]; then
    echo "用户级服务不可用，改用后台守护进程启动..."
    if ! "$BIN" restart --host "$TARGET_HOST" --port "$TARGET_PORT" >/dev/null 2>&1; then
      "$BIN" start --host "$TARGET_HOST" --port "$TARGET_PORT"
    fi
  fi
fi"#
        .to_string()
    } else {
        format!(
            r#"if "$BIN" service install --host {q_host} --port {port} >/dev/null 2>&1; then
  SERVICE_MODE="service"
  if [ "$UPGRADED_BINARY" = "true" ]; then
    echo "正在重启用户级服务以加载新版二进制..."
    "$BIN" service restart >/dev/null
  fi
else
  if [ "$UPGRADED_BINARY" = "true" ] && "$BIN" status --json >/dev/null 2>&1; then
    if check_no_active_tasks; then
      "$BIN" stop >/dev/null 2>&1 || true
      if "$BIN" service install --host {q_host} --port {port} >/dev/null 2>&1; then
        SERVICE_MODE="service"
      fi
    fi
  fi
  if [ "$SERVICE_MODE" != "service" ]; then
    echo "用户级服务不可用，改用后台守护进程启动..."
    if ! "$BIN" restart --host {q_host} --port {port} >/dev/null 2>&1; then
      "$BIN" start --host {q_host} --port {port}
    fi
  fi
fi"#
        )
    };

    let ssh_forward_block = if ssh_forward_snippet.is_empty() {
        String::new()
    } else {
        format!(
            r#"if [ -z "$BACKUP_DIR" ] && [ -f "$HUB_DIR/node_client.json" ]; then
  backup_hub_configs
fi
{ssh_forward_snippet}"#
        )
    };

    Ok(format!(
        r#"set -eu
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
HUB_DIR="${{MANGOSTEEN_HUB_DIR:-$HOME/.mangosteen-hub}}"
TARGET_HOST={q_host}
TARGET_PORT={port}
FORCE_UPGRADE={force_upgrade_flag}
MIGRATE_LEGACY_NODE={migrate_legacy_flag}
ENABLE_MOBILE_EXPORT={enable_export_flag}
PRESERVE_BIND={preserve_bind_flag}
MIGRATED_LEGACY_NODE="false"
MOBILE_EXPORT_ENABLED="false"
UPGRADED_BINARY="{initial_upgraded_binary}"
BACKUP_DIR=""

{POSIX_MGS_DETECTION_HELPERS}
backup_hub_configs() {{
  umask 077
  _ts="$(date -u +%Y%m%dT%H%M%SZ)"
  BACKUP_DIR="$HUB_DIR/backups/pre-runtime-migration-${{_ts}}-$$"
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$HUB_DIR/backups" "$BACKUP_DIR" 2>/dev/null || true
  for _cfg in hub.json node_client.json node_export.json; do
    if [ -f "$HUB_DIR/$_cfg" ]; then
      cp "$HUB_DIR/$_cfg" "$BACKUP_DIR/$_cfg"
      chmod 600 "$BACKUP_DIR/$_cfg"
    fi
  done
  echo "已安全备份配置到: $BACKUP_DIR"
}}

check_no_active_tasks() {{
  case "${{NODE_STATUS_JSON:-}}" in
    *'"activeTasks":[1-9]'*|*'"activeTasks": [1-9]'*)
      echo "检测到旧节点存在运行中的任务，已中止迁移。请等待任务完成或先停止任务后再重试。" >&2
      return 1
      ;;
  esac
  MGS_CHECK_HUB_DIR="$HUB_DIR" MGS_CHECK_PORT="$TARGET_PORT" sh -c '
    set -eu
    if command -v python3 >/dev/null 2>&1; then
      python3 - <<'\''PY'\''
import glob, json, os, urllib.request

hub_dir = os.environ["MGS_CHECK_HUB_DIR"]
port = os.environ["MGS_CHECK_PORT"]
active = []

try:
    with urllib.request.urlopen(f"http://127.0.0.1:{{port}}/api/hub/state?scope=local", timeout=1.5) as resp:
        if resp.status == 200:
            data = json.loads(resp.read().decode("utf-8", "ignore"))
            for r in (data.get("activeRuns") or []):
                if isinstance(r, dict) and r.get("status") == "running":
                    active.append(str(r.get("taskId") or r.get("id") or "active-run"))
except Exception:
    pass

roots = []
hub_json = os.path.join(hub_dir, "hub.json")
if os.path.isfile(hub_json):
    try:
        with open(hub_json, "r", encoding="utf-8") as f:
            hc = json.load(f)
        for p in (hc.get("projects") or []):
            if isinstance(p, dict) and isinstance(p.get("root"), str) and p["root"]:
                roots.append(p["root"])
    except Exception:
        pass
gen_dir = os.path.join(hub_dir, "general")
if os.path.isdir(gen_dir):
    roots.append(gen_dir)

def pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except Exception:
        return False

for root in roots:
    pattern = os.path.join(root, ".mangosteen", "tasks", "*", "task.json")
    for path in glob.glob(pattern):
        try:
            with open(path, "r", encoding="utf-8") as f:
                t = json.load(f)
        except Exception:
            continue
        if not isinstance(t, dict) or t.get("status") == "closed":
            continue
        tid = str(t.get("id") or os.path.basename(os.path.dirname(path)))
        for run in (t.get("runs") or []):
            if isinstance(run, dict) and run.get("status") == "running":
                hp = run.get("hubPid")
                if hp is None or pid_alive(hp):
                    active.append(tid)
                    break
        else:
            for msg in (t.get("messages") or []):
                d = msg.get("delegation") if isinstance(msg, dict) else None
                if isinstance(d, dict) and d.get("status") == "running":
                    active.append(tid)
                    break

if active:
    uniq = sorted(set(active))
    raise SystemExit("检测到当前机器存在运行中的任务 (" + ", ".join(uniq[:5]) + ")，已中止迁移。请等待在途任务结束或手动停止后再重试。")
PY
    elif command -v bun >/dev/null 2>&1 || command -v node >/dev/null 2>&1; then
      _js_bin="$(command -v bun 2>/dev/null || command -v node)"
      "$_js_bin" -e '\''
const fs = require("fs");
const path = require("path");
const hubDir = process.env.MGS_CHECK_HUB_DIR;
const roots = [];
try {{
  const hc = JSON.parse(fs.readFileSync(path.join(hubDir, "hub.json"), "utf8"));
  for (const p of (hc.projects || [])) {{ if (p && p.root) roots.push(p.root); }}
}} catch {{}}
const genDir = path.join(hubDir, "general");
if (fs.existsSync(genDir)) roots.push(genDir);
function pidAlive(pid) {{ try {{ process.kill(Number(pid), 0); return true; }} catch (e) {{ return e && e.code === "EPERM"; }} }}
const active = new Set();
for (const root of roots) {{
  const tasksDir = path.join(root, ".mangosteen", "tasks");
  if (!fs.existsSync(tasksDir)) continue;
  for (const entry of fs.readdirSync(tasksDir)) {{
    const tf = path.join(tasksDir, entry, "task.json");
    if (!fs.existsSync(tf)) continue;
    try {{
      const t = JSON.parse(fs.readFileSync(tf, "utf8"));
      if (!t || t.status === "closed") continue;
      const tid = String(t.id || entry);
      if ((t.runs || []).some(r => r && r.status === "running" && (r.hubPid == null || pidAlive(r.hubPid)))) {{
        active.add(tid);
      }} else if ((t.messages || []).some(m => m && m.delegation && m.delegation.status === "running")) {{
        active.add(tid);
      }}
    }} catch {{}}
  }}
}}
if (active.size > 0) {{
  console.error("检测到当前机器存在运行中的任务 (" + [...active].slice(0, 5).join(", ") + ")，已中止迁移。请等待在途任务结束或手动停止后再重试。");
  process.exit(1);
}}
'\''
    else
      for _tf in "$MGS_CHECK_HUB_DIR"/general/.mangosteen/tasks/*/task.json; do
        [ -f "$_tf" ] || continue
        if grep -Eq '"status"[[:space:]]*:[[:space:]]*"running"' "$_tf" 2>/dev/null; then
          echo "检测到当前机器存在运行中的任务，已中止迁移。请等待在途任务结束或先停止任务后再重试。" >&2
          exit 1
        fi
      done
    fi
  '
}}

detect_legacy_node_service() {{
  LEGACY_NODE_DETECTED=0
  NODE_STATUS_JSON=""
  if [ -n "${{BIN:-}}" ] && [ -x "$BIN" ]; then
    NODE_STATUS_JSON="$("$BIN" node status --json 2>/dev/null || true)"
    case "$NODE_STATUS_JSON" in
      *'"installed":true'*|*'"installed": true'*|*'"active":true'*|*'"active": true'*)
        LEGACY_NODE_DETECTED=1
        ;;
    esac
  fi
  if [ -f "$HUB_DIR/node_service.json" ]; then
    LEGACY_NODE_DETECTED=1
  fi
  _sd_dir="${{XDG_CONFIG_HOME:-$HOME/.config}}/systemd/user"
  for _unit in "$_sd_dir"/mangosteen-node.service "$_sd_dir"/mangosteen-node-*.service; do
    if [ -f "$_unit" ]; then
      LEGACY_NODE_DETECTED=1
      break
    fi
  done
  for _plist in "$HOME"/Library/LaunchAgents/io.mangosteen.node*.plist; do
    if [ -f "$_plist" ]; then
      LEGACY_NODE_DETECTED=1
      break
    fi
  done
}}

BIN="$(command -v mgs 2>/dev/null || true)"
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" -o -L "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi

if [ "$MIGRATE_LEGACY_NODE" -eq 1 ]; then
  detect_legacy_node_service
  if [ "$LEGACY_NODE_DETECTED" -eq 1 ]; then
    echo "检测到旧版 mgs node 常驻服务，迁移前预检是否存在活动任务..."
    check_no_active_tasks
  fi
fi

if [ -z "$BIN" ]; then
  echo "未检测到 mgs，正在下载已发布的 Hub 独立版本..."
{install_missing_block}
else
  echo "检测到已安装 mgs: $BIN"
  MGS_OUTDATED=0
  if ! is_mgs_up_to_date "$BIN"; then
    MGS_OUTDATED=1
    echo "检测到当前 mgs 版本过旧（缺少 node export / service hold 能力）..."
  fi
  if [ "$MGS_OUTDATED" -eq 1 ] || [ "$FORCE_UPGRADE" -eq 1 ]; then
    if is_source_install "$BIN"; then
      echo "检测到源码仓库安装模式 (${{BIN}}，installMode=source)，已跳过覆盖二进制文件；请在源码仓库执行 git pull && bun install 更新。"
      if [ "$MGS_OUTDATED" -eq 1 ]; then
        echo "当前源码版 mgs 尚未包含 M0/M2 能力，请先拉取最新代码后重试。" >&2
        exit 1
      fi
    else
      echo "正在下载并升级独立版 mgs 二进制..."
{upgrade_existing_block}
    fi
  fi
fi

if [ "$MIGRATE_LEGACY_NODE" -eq 1 ]; then
  detect_legacy_node_service
  if [ "$LEGACY_NODE_DETECTED" -eq 1 ]; then
    echo "检测到旧版 mgs node 常驻服务，正在检查是否存在活动任务..."
    check_no_active_tasks
    backup_hub_configs
    echo "正在停止并卸载旧版 mgs node 服务..."
    "$BIN" node stop >/dev/null 2>&1 || true
    "$BIN" node uninstall >/dev/null 2>&1 || true
    if command -v systemctl >/dev/null 2>&1; then
      for _unit in "$_sd_dir"/mangosteen-node.service "$_sd_dir"/mangosteen-node-*.service; do
        if [ -f "$_unit" ]; then
          _uname="$(basename "$_unit")"
          systemctl --user disable --now "$_uname" >/dev/null 2>&1 || true
          rm -f "$_unit"
        fi
      done
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
    if [ -n "$BACKUP_DIR" ] && [ -f "$BACKUP_DIR/node_client.json" ] && [ ! -f "$HUB_DIR/node_client.json" ]; then
      echo "检测到 node_client.json 被移除，正在从受保护备份恢复..."
      mkdir -p "$HUB_DIR"
      chmod 700 "$HUB_DIR" 2>/dev/null || true
      cp "$BACKUP_DIR/node_client.json" "$HUB_DIR/node_client.json"
      chmod 600 "$HUB_DIR/node_client.json"
    fi
    MIGRATED_LEGACY_NODE="true"
  fi
fi

{preserve_bind_block}SERVICE_MODE="daemon"
{service_install_invocation}

{ssh_forward_block}if [ "$ENABLE_MOBILE_EXPORT" -eq 1 ]; then
  if [ -f "$HUB_DIR/node_client.json" ]; then
    echo "检测到 node_client.json，正在开启出站节点共享..."
    "$BIN" {export_enable_args}
    EXPORT_VERIFY_JSON="$("$BIN" node export status --json 2>/dev/null || true)"
    case "$EXPORT_VERIFY_JSON" in
      *'"enabled":true'*|*'"enabled": true'*)
        MOBILE_EXPORT_ENABLED="true"
        echo "已验证出站节点共享状态：已启用"
        ;;
      *)
        echo "开启出站节点共享后状态校验未通过（node export status 未返回 enabled:true）" >&2
        exit 1
        ;;
    esac
  else
    echo "未检测到已有 node_client.json，跳过自动开启手机入口共享（可稍后在设备页配置）"
  fi
fi

DISPLAY_HOST="$TARGET_HOST"
if [ "$DISPLAY_HOST" = "0.0.0.0" ] || [ "$DISPLAY_HOST" = "::" ]; then
  DISPLAY_HOST="127.0.0.1"
fi
DISPLAY_URL="http://${{DISPLAY_HOST}}:${{TARGET_PORT}}"
ESC_URL="$(printf '%s' "$DISPLAY_URL" | sed 's/\\/\\\\/g; s/"/\\"/g')"
BACKUP_JSON="null"
if [ -n "$BACKUP_DIR" ]; then
  ESC_BACKUP="$(printf '%s' "$BACKUP_DIR" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  BACKUP_JSON="\"$ESC_BACKUP\""
fi
FINAL_MODE="hub"
if [ "$MIGRATED_LEGACY_NODE" = "true" ]; then
  FINAL_MODE="migrate"
elif [ "$PRESERVE_BIND" -eq 1 ] && [ "$FORCE_UPGRADE" -eq 1 ]; then
  FINAL_MODE="upgrade"
fi
printf '{{"ok":true,"mode":"%s","url":"%s","serviceMode":"%s","migratedLegacyNode":%s,"mobileExportEnabled":%s,"upgradedBinary":%s,"backupDir":%s}}\n' \
  "$FINAL_MODE" "$ESC_URL" "$SERVICE_MODE" "$MIGRATED_LEGACY_NODE" "$MOBILE_EXPORT_ENABLED" "$UPGRADED_BINARY" "$BACKUP_JSON"
"#
    ))
}

/// Builds an idempotent POSIX shell script (sent via `sh -s` stdin) that connects a target to an upstream Hub.
/// When a full `mgs service` / local Runtime is ALREADY installed or active on the target,
/// NEVER runs `mgs node install` or `mgs node run`; instead uses `mgs node connect --save-only` + `mgs node export enable`.
pub fn build_node_bootstrap_script(
    hub_url: &str,
    node_id: &str,
    token: &str,
    allow_insecure_lan: bool,
    repo: &str,
    installer: Option<&ResolvedHubReleaseInstaller>,
) -> String {
    let q_hub = shell_single_quote(hub_url);
    let q_id = shell_single_quote(node_id);
    let q_token = shell_single_quote(token);
    let q_json_url =
        shell_single_quote(&serde_json::to_string(hub_url).unwrap_or_else(|_| "\"\"".to_string()));
    let install_missing_block = render_install_binary_block(
        repo,
        installer,
        "未找到已安装的 mgs，且无法获取已发布的 Hub 独立版本，请先在目标机器手动安装 mgs。",
    );
    let upgrade_existing_block = render_install_binary_block(
        repo,
        installer,
        "当前完整 Runtime 的 mgs 版本过旧，不支持 node export 出站共享，请先升级 Runtime。",
    );
    let export_enable_args = if allow_insecure_lan {
        "node export enable --allow-insecure-lan"
    } else {
        "node export enable"
    };

    format!(
        r#"set -eu
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
HUB_DIR="${{MANGOSTEEN_HUB_DIR:-$HOME/.mangosteen-hub}}"
TARGET_PORT=4318
UPGRADED_BINARY="false"

{POSIX_MGS_DETECTION_HELPERS}
BIN="$(command -v mgs 2>/dev/null || true)"
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" -o -L "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ]; then
  echo "未检测到 mgs，正在自动下载安装独立版本..."
{install_missing_block}
else
  echo "检测到已安装 mgs: $BIN"
fi

HAS_FULL_RUNTIME=0
SVC_STATUS="$("$BIN" service status --json 2>/dev/null || true)"
case "$SVC_STATUS" in
  *'"installed":true'*|*'"installed": true'*|*'"active":true'*|*'"active": true'*|*'"healthy":true'*|*'"healthy": true'*)
    HAS_FULL_RUNTIME=1
    ;;
esac
if [ "$HAS_FULL_RUNTIME" -eq 0 ]; then
  HUB_STATUS="$("$BIN" status --json 2>/dev/null || true)"
  case "$HUB_STATUS" in
    *'"running":true'*|*'"running": true'*)
      HAS_FULL_RUNTIME=1
      ;;
  esac
fi
if [ "$HAS_FULL_RUNTIME" -eq 0 ]; then
  if command -v curl >/dev/null 2>&1; then
    _health="$(curl -fsS --max-time 2 "http://127.0.0.1:4318/api/health" 2>/dev/null || true)"
    case "$_health" in
      *'"ok":true'*|*'"ok": true'*) HAS_FULL_RUNTIME=1 ;;
    esac
  elif command -v wget >/dev/null 2>&1; then
    _health="$(wget -qO- --timeout=2 "http://127.0.0.1:4318/api/health" 2>/dev/null || true)"
    case "$_health" in
      *'"ok":true'*|*'"ok": true'*) HAS_FULL_RUNTIME=1 ;;
    esac
  fi
fi

if [ "$HAS_FULL_RUNTIME" -eq 1 ]; then
  echo "检测到目标环境已安装/运行完整 Mangosteen Runtime，将启用出站共享（node export），不重复安装 mgs node 服务..."
  if ! is_mgs_up_to_date "$BIN"; then
    if is_source_install "$BIN"; then
      echo "检测到源码仓库安装模式 (${{BIN}}，installMode=source) 且缺少 node export 能力，请先更新源码仓库后重试。" >&2
      exit 1
    fi
    echo "正在升级 mgs 以支持 node export 出站共享..."
{upgrade_existing_block}
  fi
  MGS_NODE_TOKEN={q_token}
  "$BIN" node connect {q_hub} --id {q_id} --token "$MGS_NODE_TOKEN" --save-only
  unset MGS_NODE_TOKEN
  "$BIN" {export_enable_args}
  printf '{{"ok":true,"mode":"node_export","url":%s,"serviceMode":"runtime_export","migratedLegacyNode":false,"mobileExportEnabled":true,"upgradedBinary":%s,"backupDir":null}}\n' {q_json_url} "$UPGRADED_BINARY"
  exit 0
fi

echo "未检测到完整 Hub Runtime，将以无头执行节点模式接入主控 Hub..."
MGS_NODE_TOKEN={q_token}
"$BIN" node connect {q_hub} --id {q_id} --token "$MGS_NODE_TOKEN" --save-only
unset MGS_NODE_TOKEN
SERVICE_MODE="daemon"
if "$BIN" node install >/dev/null 2>&1; then
  SERVICE_MODE="service"
else
  echo "用户级服务不可用，改用后台进程启动节点..."
  nohup "$BIN" node run >/dev/null 2>&1 &
fi
printf '{{"ok":true,"mode":"node","url":%s,"serviceMode":"%s","migratedLegacyNode":false,"mobileExportEnabled":false,"upgradedBinary":%s,"backupDir":null}}\n' {q_json_url} "$SERVICE_MODE" "$UPGRADED_BINARY"
"#
    )
}

/// Validates and builds a POSIX shell script to enable, disable, or reconfigure mobile export
/// (`mgs node export enable|disable` + optional `node connect --save-only` + optional SSH forward unit)
/// on an existing Runtime without leaking tokens to stdout/stderr.
pub fn build_mobile_export_script(options: &MobileExportScriptOptions) -> Result<String, String> {
    if !options.enabled {
        return Ok(format!(
            r#"set -eu
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
HUB_DIR="${{MANGOSTEEN_HUB_DIR:-$HOME/.mangosteen-hub}}"
{POSIX_MGS_DETECTION_HELPERS}
BIN="$(command -v mgs 2>/dev/null || true)"
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" -o -L "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ]; then
  echo "未在目标设备找到 mgs 可执行文件" >&2
  exit 1
fi
if ! is_mgs_up_to_date "$BIN"; then
  echo "目标设备的 mgs 版本过旧，不支持 node export，请先点击「一键升级 Runtime」" >&2
  exit 1
fi
echo "正在关闭出站节点共享..."
"$BIN" node export disable
EXPORT_RAW="$("$BIN" node export status --json 2>/dev/null | tr '\n\r' '  ' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' || true)"
EXPORT_JSON="null"
case "$EXPORT_RAW" in
  \{{*\}}) EXPORT_JSON="$EXPORT_RAW" ;;
esac
printf '{{"ok":true,"mode":"node_export","url":"","serviceMode":"runtime_export","migratedLegacyNode":false,"mobileExportEnabled":false,"upgradedBinary":false,"backupDir":null,"exportStatus":%s}}\n' "$EXPORT_JSON"
"#
        ));
    }

    let valid_sf = match options.ssh_forward {
        Some(ref sf) => Some(validate_ssh_forward_spec(
            &sf.ssh_target,
            Some(&sf.remote_host),
            Some(sf.remote_port),
            Some(sf.local_port),
        )?),
        None => None,
    };

    let clean_hub = options
        .hub_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let clean_id = options
        .node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let clean_tok = options
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let has_any_cred = clean_id.is_some() || clean_tok.is_some();
    if has_any_cred && (clean_id.is_none() || clean_tok.is_none()) {
        return Err("配置手机共享入口时，节点 ID 与节点令牌必须同时填写".to_string());
    }
    if !has_any_cred && clean_hub.is_some() && valid_sf.is_none() {
        return Err(
            "修改手机共享入口地址时，请同时填写节点 ID 与节点令牌（或仅通过 SSH 转发更新）"
                .to_string(),
        );
    }

    let mut connect_block = String::new();
    let mut ssh_forward_block = String::new();
    let effective_url_for_json: String;

    if let (Some(raw_id), Some(raw_tok)) = (clean_id, clean_tok) {
        let valid_id = validate_node_identifier(raw_id, "节点 ID")?;
        if valid_id.eq_ignore_ascii_case("local") {
            return Err("节点 ID 不能为保留名称 local".to_string());
        }
        let valid_tok = validate_node_identifier(raw_tok, "节点 Token")?;

        let target_hub_url = if let Some(ref sf) = valid_sf {
            ssh_forward_block = render_ssh_forward_unit_snippet(sf, false)?;
            format!("http://127.0.0.1:{}", sf.local_port)
        } else {
            let raw_url = clean_hub
                .ok_or_else(|| "请填写手机入口 Hub 地址（或开启 SSH 加密转发）".to_string())?;
            crate::profiles::normalize_hub_url(raw_url)?
        };

        if !options.allow_insecure_lan && is_insecure_non_loopback_url(&target_hub_url) {
            return Err(format!(
                "共享目标 {target_hub_url} 使用明文 HTTP 指向非回环地址，存在令牌泄露风险；请改用 SSH 加密转发 / HTTPS，或显式勾选「允许明文局域网共享」"
            ));
        }

        let q_hub = shell_single_quote(&target_hub_url);
        let q_id = shell_single_quote(&valid_id);
        let q_tok = shell_single_quote(&valid_tok);
        connect_block = format!(
            r#"echo "正在保存节点共享凭据 ({valid_id} -> {target_hub_url})..."
MGS_NODE_TOKEN={q_tok}
"$BIN" node connect {q_hub} --id {q_id} --token "$MGS_NODE_TOKEN" --save-only
unset MGS_NODE_TOKEN
"#
        );
        effective_url_for_json = target_hub_url;
    } else if let Some(ref sf) = valid_sf {
        ssh_forward_block = format!(
            r#"if [ ! -f "$HUB_DIR/node_client.json" ]; then
  echo "目标设备尚未配置 node_client.json，请先填写节点 ID 与节点令牌" >&2
  exit 1
fi
{}"#,
            render_ssh_forward_unit_snippet(sf, true)?
        );
        effective_url_for_json = format!("http://127.0.0.1:{}", sf.local_port);
    } else {
        effective_url_for_json = String::new();
    }

    let q_json_url = shell_single_quote(
        &serde_json::to_string(&effective_url_for_json).unwrap_or_else(|_| "\"\"".to_string()),
    );
    let export_enable_args = if options.allow_insecure_lan {
        "node export enable --allow-insecure-lan"
    } else {
        "node export enable"
    };

    Ok(format!(
        r#"set -eu
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
HUB_DIR="${{MANGOSTEEN_HUB_DIR:-$HOME/.mangosteen-hub}}"
{POSIX_MGS_DETECTION_HELPERS}
BIN="$(command -v mgs 2>/dev/null || true)"
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" -o -L "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ]; then
  echo "未在目标设备找到 mgs 可执行文件" >&2
  exit 1
fi
if ! is_mgs_up_to_date "$BIN"; then
  echo "目标设备的 mgs 版本过旧，不支持 node export，请先点击「一键升级 Runtime」" >&2
  exit 1
fi
{ssh_forward_block}{connect_block}if [ ! -f "$HUB_DIR/node_client.json" ]; then
  echo "目标设备尚未配置手机共享凭据（node_client.json），请先填写手机入口 Hub 地址、节点 ID 与令牌" >&2
  exit 1
fi
echo "正在启用出站节点共享并通知本机 Runtime 重新加载..."
"$BIN" {export_enable_args}
EXPORT_RAW="$("$BIN" node export status --json 2>/dev/null | tr '\n\r' '  ' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' || true)"
EXPORT_JSON="null"
case "$EXPORT_RAW" in
  \{{*\}}) EXPORT_JSON="$EXPORT_RAW" ;;
esac
printf '{{"ok":true,"mode":"node_export","url":%s,"serviceMode":"runtime_export","migratedLegacyNode":false,"mobileExportEnabled":true,"upgradedBinary":false,"backupDir":null,"exportStatus":%s}}\n' {q_json_url} "$EXPORT_JSON"
"#
    ))
}

pub fn parse_mobile_export_status_json(
    val: &serde_json::Value,
) -> crate::registry::MobileExportStatus {
    if !val.is_object() {
        return crate::registry::MobileExportStatus {
            state: "unknown".to_string(),
            ..Default::default()
        };
    }
    let enabled = val
        .get("enabled")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);
    let connected = val
        .get("connected")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);
    let node_id = val
        .get("nodeId")
        .and_then(|x| x.as_str())
        .map(ToString::to_string);
    let hub_url = val
        .get("hubUrl")
        .and_then(|x| x.as_str())
        .map(ToString::to_string);
    let error = val
        .get("error")
        .and_then(|x| x.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(ToString::to_string);
    let state = if !enabled {
        "disabled"
    } else if connected {
        "connected"
    } else {
        "disconnected"
    };
    crate::registry::MobileExportStatus {
        state: state.to_string(),
        enabled,
        connected,
        node_id,
        hub_url,
        error,
    }
}

fn emit_log(sink: &dyn ClientEventSink, line: &str, stream: &str) {
    sink.emit_provision_log(line, stream);
}

fn emit_log_for(sink: &dyn ClientEventSink, profile_id: Option<&str>, line: &str, stream: &str) {
    sink.emit_provision_log_for(profile_id, line, stream);
}

const STREAMING_IDLE_TIMEOUT: Duration = Duration::from_secs(180);
const STREAMING_MAX_TIMEOUT: Duration = Duration::from_secs(900);

fn run_command_streaming_with_redaction(
    sink: &SharedEventSink,
    cmd: Command,
    stdin_payload: Option<String>,
    secrets: Vec<String>,
) -> Result<(Vec<String>, Option<BootstrapJsonLine>), String> {
    run_command_streaming_with_redaction_for(sink, None, cmd, stdin_payload, secrets)
}

fn run_command_streaming_with_redaction_for(
    sink: &SharedEventSink,
    profile_id: Option<&str>,
    mut cmd: Command,
    stdin_payload: Option<String>,
    secrets: Vec<String>,
) -> Result<(Vec<String>, Option<BootstrapJsonLine>), String> {
    configure_hidden(&mut cmd);
    cmd.stdin(if stdin_payload.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    let child = cmd.spawn().map_err(|e| format!("无法启动外部命令: {e}"))?;
    let child_arc = Arc::new(Mutex::new(child));
    let started_at = std::time::Instant::now();
    let last_activity_ms = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let timed_out_reason: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let done_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));

    let (stdin_opt, stdout, stderr) = {
        let mut guard = child_arc.lock().unwrap_or_else(|e| e.into_inner());
        (guard.stdin.take(), guard.stdout.take(), guard.stderr.take())
    };

    let watchdog_child = Arc::clone(&child_arc);
    let watchdog_activity = Arc::clone(&last_activity_ms);
    let watchdog_done = Arc::clone(&done_flag);
    let watchdog_reason = Arc::clone(&timed_out_reason);
    let watchdog_handle = std::thread::spawn(move || {
        while !watchdog_done.load(std::sync::atomic::Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(500));
            if watchdog_done.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            let elapsed = started_at.elapsed();
            let last_ms = watchdog_activity.load(std::sync::atomic::Ordering::SeqCst);
            let idle = elapsed.saturating_sub(Duration::from_millis(last_ms));
            let reason = if elapsed >= STREAMING_MAX_TIMEOUT {
                Some(format!(
                    "命令执行超过总超时限制（{}s），已中止",
                    STREAMING_MAX_TIMEOUT.as_secs()
                ))
            } else if idle >= STREAMING_IDLE_TIMEOUT {
                Some(format!(
                    "命令超过 {}s 无输出（空闲超时），已中止",
                    STREAMING_IDLE_TIMEOUT.as_secs()
                ))
            } else {
                None
            };
            if let Some(msg) = reason {
                if let Ok(mut g) = watchdog_reason.lock() {
                    *g = Some(msg);
                }
                if let Ok(mut ch) = watchdog_child.lock() {
                    let _ = ch.kill();
                }
                break;
            }
        }
    });

    let stdin_handle = if let (Some(mut stdin_pipe), Some(payload)) = (stdin_opt, stdin_payload) {
        Some(std::thread::spawn(move || {
            let _ = stdin_pipe.write_all(payload.as_bytes());
            let _ = stdin_pipe.flush();
            drop(stdin_pipe);
        }))
    } else {
        None
    };

    let sink_err = Arc::clone(sink);
    let err_secrets = secrets.clone();
    let err_pid = profile_id.map(ToString::to_string);
    let err_activity = Arc::clone(&last_activity_ms);
    let stderr_handle = std::thread::spawn(move || {
        let refs: Vec<&str> = err_secrets.iter().map(String::as_str).collect();
        let mut lines = Vec::new();
        if let Some(err_stream) = stderr {
            for line in BufReader::new(err_stream).lines().map_while(Result::ok) {
                err_activity.store(
                    started_at.elapsed().as_millis() as u64,
                    std::sync::atomic::Ordering::SeqCst,
                );
                let clean = redact_secrets_in_text(line.trim_end(), &refs);
                if !clean.is_empty() {
                    emit_log_for(sink_err.as_ref(), err_pid.as_deref(), &clean, "stderr");
                    lines.push(clean);
                }
            }
        }
        lines
    });

    let out_refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
    let mut logs = Vec::new();
    let mut parsed_json: Option<BootstrapJsonLine> = None;
    if let Some(out_stream) = stdout {
        for line in BufReader::new(out_stream).lines().map_while(Result::ok) {
            last_activity_ms.store(
                started_at.elapsed().as_millis() as u64,
                std::sync::atomic::Ordering::SeqCst,
            );
            let clean = redact_secrets_in_text(line.trim_end(), &out_refs);
            if clean.is_empty() {
                continue;
            }
            if clean.starts_with('{')
                && clean.ends_with('}')
                && let Ok(parsed) = serde_json::from_str::<BootstrapJsonLine>(&clean)
            {
                parsed_json = Some(parsed);
                continue;
            }
            emit_log_for(sink.as_ref(), profile_id, &clean, "stdout");
            logs.push(clean);
        }
    }

    if let Some(h) = stdin_handle {
        let _ = h.join();
    }
    let stderr_lines = stderr_handle.join().unwrap_or_default();
    let status = child_arc
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .wait()
        .map_err(|e| format!("等待部署命令结束失败: {e}"))?;
    done_flag.store(true, std::sync::atomic::Ordering::SeqCst);
    let _ = watchdog_handle.join();

    logs.extend(stderr_lines.iter().cloned());

    if let Some(timeout_msg) = timed_out_reason.lock().ok().and_then(|mut g| g.take()) {
        return Err(timeout_msg);
    }

    if !status.success() {
        let tail = stderr_lines
            .last()
            .or_else(|| logs.last())
            .cloned()
            .unwrap_or_else(|| format!("命令退出码 {:?}", status.code()));
        return Err(redact_secrets_in_text(&tail, &out_refs));
    }

    Ok((logs, parsed_json))
}

fn run_command_streaming(
    sink: &SharedEventSink,
    cmd: Command,
    stdin_payload: Option<String>,
) -> Result<(Vec<String>, Option<BootstrapJsonLine>), String> {
    run_command_streaming_with_redaction(sink, cmd, stdin_payload, Vec::new())
}

fn provision_result_from_bootstrap(
    fallback_url: String,
    version: Option<String>,
    logs: Vec<String>,
    parsed: Option<BootstrapJsonLine>,
) -> ProvisionResult {
    let p = parsed.unwrap_or_default();
    ProvisionResult {
        ok: p.ok.unwrap_or(true),
        url: p.url.unwrap_or(fallback_url),
        version,
        service_mode: p.service_mode,
        logs,
        mode: p.mode,
        migrated_legacy_node: p.migrated_legacy_node,
        mobile_export_enabled: p.mobile_export_enabled,
        upgraded_binary: p.upgraded_binary,
        backup_dir: p.backup_dir,
    }
}

fn release_repo() -> String {
    std::env::var("MANGOSTEEN_REPO")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_RELEASE_REPO.to_string())
}

pub async fn wait_for_hub_probe_with_scope_local(
    url: &str,
    bearer: Option<&str>,
    timeout: Duration,
) -> HttpHubProbe {
    let deadline = Instant::now() + timeout;
    let mut last = HttpHubProbe::default();
    while Instant::now() < deadline {
        let probe = probe_hub_http(url, bearer).await;
        if probe.reachable
            && (probe.supports_scope_local() || (probe.auth_required && !probe.authenticated))
        {
            return probe;
        }
        last = probe;
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    last
}

/// Runs native Windows install, upgrade, or startup using the seeded or installed `mgs.exe`.
async fn provision_or_upgrade_windows_local_runtime(
    sink: &SharedEventSink,
    resource_dir: Option<&Path>,
    options: &HubBootstrapOptions,
    allow_remote_download: bool,
) -> Result<ProvisionResult, String> {
    let mut logs: Vec<String> = Vec::new();
    let mut upgraded_binary = false;
    let mut seeded_build_info: Option<MgsBinaryBuildInfo> = None;

    let res_owned = resource_dir.map(Path::to_path_buf);
    match tokio::task::spawn_blocking(move || ensure_seeded_local_mgs_binary(res_owned.as_deref()))
        .await
        .map_err(|e| format!("释放内置 Windows Runtime 任务异常: {e}"))?
    {
        Ok(Some(outcome)) => {
            if outcome.seeded {
                upgraded_binary = outcome.upgraded;
                seeded_build_info = outcome.build_info.clone();
                let msg = format!(
                    "已从桌面端离线释放本机 Runtime 至 {} ({})",
                    outcome.path.display(),
                    outcome.version.as_deref().unwrap_or("bundled")
                );
                emit_log(sink.as_ref(), &msg, "stdout");
                logs.push(msg);
            }
        }
        Ok(None) => {}
        Err(err) => {
            emit_log(sink.as_ref(), &format!("离线种子释放跳过：{err}"), "stderr");
            logs.push(format!("离线种子释放跳过：{err}"));
        }
    }

    let mut mgs_bin = find_local_mgs_binary();
    let repo = release_repo();
    let should_remote_windows_install = if !allow_remote_download {
        false
    } else if mgs_bin.is_none() {
        true
    } else if options.force_upgrade {
        if !upgraded_binary {
            true
        } else {
            matches!(
                resolve_latest_hub_installer(&repo).await,
                Ok(rel) if release_is_newer_than_build(&rel.tag_name, seeded_build_info.as_ref())
            )
        }
    } else {
        false
    };
    if should_remote_windows_install {
        let script_url =
            format!("https://raw.githubusercontent.com/{repo}/main/scripts/install.ps1");
        emit_log(
            sink.as_ref(),
            &format!("正在通过 PowerShell 安装/升级 Windows Runtime ({script_url})..."),
            "stdout",
        );
        let ps_cmd = format!(
            "$s = Invoke-RestMethod -Uri '{url}'; & ([ScriptBlock]::Create($s)) -Repo '{repo}' -NoService",
            url = script_url.replace('\'', "''"),
            repo = repo.replace('\'', "''"),
        );
        let sink_clone = Arc::clone(sink);
        let (ps_logs, _) = tokio::task::spawn_blocking(move || {
            let mut cmd = Command::new("powershell.exe");
            configure_hidden(&mut cmd);
            cmd.args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                &ps_cmd,
            ]);
            run_command_streaming(&sink_clone, cmd, None)
        })
        .await
        .map_err(|e| format!("PowerShell 安装 Windows Runtime 任务异常: {e}"))??;
        logs.extend(ps_logs);
        upgraded_binary = true;
        mgs_bin = find_local_mgs_binary();
    }

    let Some(bin) = mgs_bin else {
        return Err(
            "本机未找到 mgs.exe（安装包未携带离线种子且未启用联网下载），请安装 Mangosteen Windows Runtime 后重试"
                .to_string(),
        );
    };

    let target_url = format!("http://{}:{}", options.host, options.port);
    let bin_start = bin.clone();
    let host_arg = options.host.clone();
    let port_str = options.port.to_string();
    let force_restart = options.force_upgrade || upgraded_binary;
    let sink_clone = Arc::clone(sink);
    let (start_logs, _) = tokio::task::spawn_blocking(move || {
        let mut status_cmd = Command::new(&bin_start);
        configure_hidden(&mut status_cmd);
        status_cmd
            .args(["service", "status", "--json"])
            .stdin(Stdio::null());
        let has_service = status_cmd
            .output()
            .ok()
            .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
            .and_then(|v| v.get("installed").and_then(|b| b.as_bool()))
            .unwrap_or(false);

        let mut cmd = Command::new(&bin_start);
        configure_hidden(&mut cmd);
        if has_service {
            cmd.args(["service", if force_restart { "restart" } else { "start" }]);
        } else if force_restart {
            cmd.args(["restart", "--host", &host_arg, "--port", &port_str]);
        } else {
            cmd.args(["start", "--host", &host_arg, "--port", &port_str]);
        }
        run_command_streaming(&sink_clone, cmd, None)
    })
    .await
    .map_err(|e| format!("启动本机 Windows Runtime 任务异常: {e}"))??;
    logs.extend(start_logs);

    let version = wait_for_hub_health(&target_url, Duration::from_secs(12)).await;
    Ok(ProvisionResult {
        ok: version.is_some(),
        url: target_url,
        version,
        service_mode: Some("windows-local".to_string()),
        logs,
        mode: Some("hub".to_string()),
        migrated_legacy_node: false,
        mobile_export_enabled: false,
        upgraded_binary,
        backup_dir: None,
    })
}

#[cfg(target_os = "macos")]
fn resolve_macos_login_shell_path() -> Option<String> {
    let mut shells: Vec<String> = Vec::new();
    if let Ok(sh) = std::env::var("SHELL") {
        let trimmed = sh.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            shells.push(trimmed.to_string());
        }
    }
    if !shells.iter().any(|s| s == "/bin/zsh") && Path::new("/bin/zsh").is_file() {
        shells.push("/bin/zsh".to_string());
    }
    const MARKER: &str = "__MGS_PATH__=";
    let probe_cmd = "printf '\\n__MGS_PATH__=%s\\n' \"$PATH\"";
    for shell in shells {
        for flag in ["-ilc", "-lc"] {
            if let Ok(out) = Command::new(&shell)
                .args([flag, probe_cmd])
                .stdin(Stdio::null())
                .output()
                && out.status.success()
            {
                let stdout = String::from_utf8_lossy(&out.stdout);
                if let Some(captured) = stdout
                    .lines()
                    .rev()
                    .find_map(|line| line.strip_prefix(MARKER))
                    .map(str::trim)
                    .filter(|p| !p.is_empty() && p.contains('/'))
                {
                    return Some(captured.to_string());
                }
            }
        }
    }
    None
}

/// Runs install, upgrade, or startup on a local macOS/Linux/Windows host.
/// Always checks/seeds the Desktop-bundled runtime binary first for offline OOB support.
pub async fn provision_or_upgrade_local_runtime(
    sink: &SharedEventSink,
    resource_dir: Option<&Path>,
    options: &HubBootstrapOptions,
    allow_remote_download: bool,
) -> Result<ProvisionResult, String> {
    if cfg!(target_os = "windows") {
        return provision_or_upgrade_windows_local_runtime(
            sink,
            resource_dir,
            options,
            allow_remote_download,
        )
        .await;
    }

    let res_owned = resource_dir.map(Path::to_path_buf);
    let mut seed_upgraded = false;
    let mut seeded_build_info: Option<MgsBinaryBuildInfo> = None;
    if let Ok(Ok(Some(outcome))) =
        tokio::task::spawn_blocking(move || ensure_seeded_local_mgs_binary(res_owned.as_deref()))
            .await
        && outcome.seeded
    {
        seed_upgraded = outcome.upgraded;
        seeded_build_info = outcome.build_info.clone();
        emit_log(
            sink.as_ref(),
            &format!(
                "已从桌面端离线释放本机 Runtime 至 {} ({})",
                outcome.path.display(),
                outcome.version.as_deref().unwrap_or("bundled")
            ),
            "stdout",
        );
    }

    let repo = release_repo();
    let mgs_state = tokio::task::spawn_blocking(probe_local_mgs_state)
        .await
        .unwrap_or(TargetMgsState::Missing);
    let mut effective_force_upgrade = options.force_upgrade;
    let installer = if should_fetch_installer_for_target(
        mgs_state,
        options.force_upgrade,
        allow_remote_download,
    ) {
        emit_log(
            sink.as_ref(),
            "正在查询最新已发布的 Hub 独立安装包...",
            "stdout",
        );
        match resolve_latest_hub_installer(&repo).await {
            Ok(rel)
                if !seed_upgraded
                    || release_is_newer_than_build(&rel.tag_name, seeded_build_info.as_ref()) =>
            {
                Some(rel)
            }
            Ok(_) => {
                effective_force_upgrade = false;
                None
            }
            Err(err) => {
                if seed_upgraded {
                    effective_force_upgrade = false;
                    None
                } else if options.force_upgrade
                    || matches!(
                        mgs_state,
                        TargetMgsState::Missing | TargetMgsState::Outdated
                    )
                {
                    return Err(format!(
                        "无法获取最新 Hub 安装包：{err}；请检查网络或 GitHub 访问后重试"
                    ));
                } else {
                    None
                }
            }
        }
    } else {
        if seed_upgraded {
            effective_force_upgrade = false;
        }
        None
    };

    let mut script_opts = options.clone();
    script_opts.force_upgrade = effective_force_upgrade;
    let script =
        build_hub_bootstrap_script_inner(&script_opts, &repo, installer.as_ref(), seed_upgraded)?;
    let sink_clone = Arc::clone(sink);
    let (logs, parsed) = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new("sh");
        cmd.arg("-s");
        #[cfg(target_os = "macos")]
        if let Some(login_path) = resolve_macos_login_shell_path() {
            cmd.env("PATH", login_path);
        }
        run_command_streaming(&sink_clone, cmd, Some(script))
    })
    .await
    .map_err(|e| format!("本机 Runtime 任务异常: {e}"))??;

    let fallback_url = format!("http://127.0.0.1:{}", options.port);
    let resolved_url = parsed
        .as_ref()
        .and_then(|p| p.url.clone())
        .unwrap_or(fallback_url);
    let version = wait_for_hub_health(&resolved_url, Duration::from_secs(12)).await;
    Ok(provision_result_from_bootstrap(
        resolved_url,
        version,
        logs,
        parsed,
    ))
}

async fn probe_local_hub_is_explicitly_idle(base_url: &str, bearer: Option<&str>) -> bool {
    let clean_base = base_url.trim_end_matches('/');
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .no_proxy()
        .build()
    else {
        return false;
    };
    let mut req = client.get(format!("{clean_base}/api/hub/state?scope=local"));
    if let Some(tok) = bearer.filter(|t| !t.is_empty()) {
        req = req.header("Authorization", format!("Bearer {tok}"));
    }
    let Ok(res) = req.send().await else {
        return false;
    };
    if !res.status().is_success() {
        return false;
    }
    let Ok(val) = res.json::<serde_json::Value>().await else {
        return false;
    };
    is_hub_state_explicitly_idle(&val)
}

fn probe_detached_daemon_bind(
    bin: &Path,
    fallback_host: &str,
    fallback_port: u16,
) -> (String, u16) {
    let mut cmd = Command::new(bin);
    configure_hidden(&mut cmd);
    cmd.args(["status", "--json"]).stdin(Stdio::null());
    #[cfg(target_os = "macos")]
    if let Some(login_path) = resolve_macos_login_shell_path() {
        cmd.env("PATH", login_path);
    }
    let Ok(out) = cmd.output() else {
        return (fallback_host.to_string(), fallback_port);
    };
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout) else {
        return (fallback_host.to_string(), fallback_port);
    };
    let info = val.get("info").and_then(|v| v.as_object());
    let host = info
        .and_then(|i| i.get("hostname"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .unwrap_or(fallback_host)
        .to_string();
    let port = info
        .and_then(|i| i.get("port"))
        .and_then(|v| v.as_u64())
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p > 0)
        .unwrap_or(fallback_port);
    (host, port)
}

fn restart_local_mgs_service(bin: &Path, host: &str, port: u16) -> Result<(), String> {
    let mut status_cmd = Command::new(bin);
    configure_hidden(&mut status_cmd);
    status_cmd
        .args(["service", "status", "--json"])
        .stdin(Stdio::null());
    #[cfg(target_os = "macos")]
    if let Some(login_path) = resolve_macos_login_shell_path() {
        status_cmd.env("PATH", login_path);
    }
    let has_service = status_cmd
        .output()
        .ok()
        .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
        .and_then(|v| v.get("installed").and_then(|b| b.as_bool()))
        .unwrap_or(false);

    let mut cmd = Command::new(bin);
    configure_hidden(&mut cmd);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(target_os = "macos")]
    if let Some(login_path) = resolve_macos_login_shell_path() {
        cmd.env("PATH", login_path);
    }
    if has_service {
        cmd.args(["service", "restart"]);
    } else {
        let (bind_host, bind_port) = probe_detached_daemon_bind(bin, host, port);
        let port_str = bind_port.to_string();
        cmd.args(["restart", "--host", &bind_host, "--port", &port_str]);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("重启本机 Runtime 服务失败: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Synchronizes the Desktop-bundled `mgs-seed` binary on every launch (including upgrade installs
/// over existing profiles) and restarts the running local Hub only after verifying it is an
/// authenticated standalone binary install that is explicitly idle.
pub async fn sync_local_bundled_seed_on_startup(
    resource_dir: Option<&Path>,
    local_port: u16,
    bearer: Option<&str>,
) -> bool {
    let res_owned = resource_dir.map(Path::to_path_buf);
    let Ok(Ok(Some(outcome))) =
        tokio::task::spawn_blocking(move || ensure_seeded_local_mgs_binary(res_owned.as_deref()))
            .await
    else {
        return false;
    };

    if outcome.is_source_symlink {
        return false;
    }

    let target_url = format!("http://127.0.0.1:{local_port}");
    let probe = probe_hub_http(&target_url, bearer).await;
    if !probe.reachable || !probe.authenticated || probe.install_mode.as_deref() != Some("binary") {
        return false;
    }

    let needs_restart = outcome.upgraded
        || outcome
            .build_info
            .as_ref()
            .is_some_and(|info| !running_hub_matches_binary(&probe, info));
    if !needs_restart {
        return false;
    }

    if !probe_local_hub_is_explicitly_idle(&target_url, bearer).await {
        return false;
    }

    let bin_path = outcome.path.clone();
    let restarted = tokio::task::spawn_blocking(move || {
        restart_local_mgs_service(&bin_path, "127.0.0.1", local_port)
    })
    .await
    .ok()
    .is_some_and(|r| r.is_ok());

    if restarted {
        let _ = wait_for_hub_health(&target_url, Duration::from_secs(10)).await;
    }
    restarted
}

/// Runs install, legacy-node migration, or upgrade inside a WSL2 distro.
/// Offline-safe when target `mgs` is already up-to-date and `force_upgrade` is false.
pub async fn provision_or_migrate_wsl_runtime(
    sink: &SharedEventSink,
    distro: &str,
    options: &HubBootstrapOptions,
    allow_remote_download: bool,
) -> Result<ProvisionResult, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    emit_log(
        sink.as_ref(),
        &format!("正在 WSL2 发行版「{clean_distro}」中检查 Mangosteen Runtime 环境..."),
        "stdout",
    );

    let d_probe = clean_distro.clone();
    let mgs_state = tokio::task::spawn_blocking(move || probe_wsl_mgs_state(&d_probe))
        .await
        .map_err(|e| format!("探测 WSL mgs 状态异常: {e}"))??;

    let repo = release_repo();
    let installer = if should_fetch_installer_for_target(
        mgs_state,
        options.force_upgrade,
        allow_remote_download,
    ) {
        emit_log(
            sink.as_ref(),
            "检测到 mgs 缺失或需升级，正在查询最新 Hub 安装包...",
            "stdout",
        );
        match resolve_latest_hub_installer(&repo).await {
            Ok(rel) => Some(rel),
            Err(err) => {
                if options.force_upgrade
                    || matches!(
                        mgs_state,
                        TargetMgsState::Missing | TargetMgsState::Outdated
                    )
                {
                    return Err(format!(
                        "无法获取最新 Hub 安装包：{err}；请检查网络或 GitHub 访问后重试"
                    ));
                }
                None
            }
        }
    } else {
        None
    };

    let script = build_hub_bootstrap_script(options, &repo, installer.as_ref())?;
    let sink_clone = Arc::clone(sink);
    let distro_owned = clean_distro.clone();
    let (logs, parsed) = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["-d", &distro_owned, "--exec", "sh", "-s"]);
        run_command_streaming(&sink_clone, cmd, Some(script))
    })
    .await
    .map_err(|e| format!("WSL2 Runtime 迁移/升级任务异常: {e}"))??;

    let fallback_url = format!("http://127.0.0.1:{}", options.port);
    let resolved_url = parsed
        .as_ref()
        .and_then(|p| p.url.clone())
        .unwrap_or(fallback_url);
    let version = wait_for_hub_health(&resolved_url, Duration::from_secs(15)).await;
    Ok(provision_result_from_bootstrap(
        resolved_url,
        version,
        logs,
        parsed,
    ))
}

/// Runs install, legacy-node migration, or upgrade on a remote SSH host.
/// Offline-safe when target `mgs` is already up-to-date and `force_upgrade` is false.
pub async fn provision_or_migrate_ssh_runtime(
    sink: &SharedEventSink,
    ssh_target: &str,
    options: &HubBootstrapOptions,
    use_tunnel: bool,
    allow_remote_download: bool,
) -> Result<ProvisionResult, String> {
    let clean_target = validate_ssh_target(ssh_target)?;
    emit_log(
        sink.as_ref(),
        &format!(
            "正在通过 SSH 连接 {clean_target} 检查并配置 Mangosteen Runtime（目标端口 {}）...",
            options.port
        ),
        "stdout",
    );

    let t_probe = clean_target.clone();
    let mgs_state = tokio::task::spawn_blocking(move || probe_ssh_mgs_state(&t_probe))
        .await
        .map_err(|e| format!("探测远端 SSH mgs 状态异常: {e}"))??;

    let repo = release_repo();
    let installer = if should_fetch_installer_for_target(
        mgs_state,
        options.force_upgrade,
        allow_remote_download,
    ) {
        emit_log(
            sink.as_ref(),
            "检测到远端 mgs 缺失或需升级，正在查询最新 Hub 安装包...",
            "stdout",
        );
        match resolve_latest_hub_installer(&repo).await {
            Ok(rel) => Some(rel),
            Err(err) => {
                if options.force_upgrade
                    || matches!(
                        mgs_state,
                        TargetMgsState::Missing | TargetMgsState::Outdated
                    )
                {
                    return Err(format!(
                        "无法获取最新 Hub 安装包：{err}；请检查网络或 GitHub 访问后重试"
                    ));
                }
                None
            }
        }
    } else {
        None
    };

    let script = build_hub_bootstrap_script(options, &repo, installer.as_ref())?;
    let sink_clone = Arc::clone(sink);
    let target_owned = clean_target.clone();
    let (logs, parsed) = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new("ssh");
        cmd.args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=15",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "--",
            &target_owned,
            "sh -s",
        ]);
        run_command_streaming(&sink_clone, cmd, Some(script))
    })
    .await
    .map_err(|e| format!("SSH Runtime 迁移/升级任务异常: {e}"))??;

    let fallback_url = if use_tunnel {
        format!("http://127.0.0.1:{}", options.port)
    } else {
        let host_only = clean_target
            .rsplit('@')
            .next()
            .unwrap_or(&clean_target)
            .to_string();
        format!("http://{host_only}:{}", options.port)
    };
    Ok(provision_result_from_bootstrap(
        fallback_url,
        None,
        logs,
        parsed,
    ))
}

pub async fn run_mobile_export_on_wsl(
    sink: &SharedEventSink,
    distro: &str,
    options: &MobileExportScriptOptions,
) -> Result<(Vec<String>, Option<serde_json::Value>), String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let script = build_mobile_export_script(options)?;
    let secrets: Vec<String> = options
        .token
        .iter()
        .filter(|s| !s.trim().is_empty())
        .cloned()
        .collect();
    let sink_clone = Arc::clone(sink);
    let (logs, parsed) = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["-d", &clean_distro, "--exec", "sh", "-s"]);
        run_command_streaming_with_redaction(&sink_clone, cmd, Some(script), secrets)
    })
    .await
    .map_err(|e| format!("WSL 手机共享配置任务异常: {e}"))??;
    Ok((logs, parsed.and_then(|p| p.export_status)))
}

pub async fn run_mobile_export_on_ssh(
    sink: &SharedEventSink,
    ssh_target: &str,
    options: &MobileExportScriptOptions,
) -> Result<(Vec<String>, Option<serde_json::Value>), String> {
    let clean_target = validate_ssh_target(ssh_target)?;
    let script = build_mobile_export_script(options)?;
    let secrets: Vec<String> = options
        .token
        .iter()
        .filter(|s| !s.trim().is_empty())
        .cloned()
        .collect();
    let sink_clone = Arc::clone(sink);
    let (logs, parsed) = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new("ssh");
        cmd.args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=15",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "--",
            &clean_target,
            "sh -s",
        ]);
        run_command_streaming_with_redaction(&sink_clone, cmd, Some(script), secrets)
    })
    .await
    .map_err(|e| format!("SSH 手机共享配置任务异常: {e}"))??;
    Ok((logs, parsed.and_then(|p| p.export_status)))
}

pub async fn run_mobile_export_local(
    sink: &SharedEventSink,
    options: &MobileExportScriptOptions,
) -> Result<(Vec<String>, Option<serde_json::Value>), String> {
    if cfg!(target_os = "windows") {
        let Some(bin) = find_local_mgs_binary() else {
            return Err("本机未找到 mgs.exe，请先初始化本机 Windows Runtime".to_string());
        };
        let secrets: Vec<String> = options
            .token
            .iter()
            .filter(|s| !s.trim().is_empty())
            .cloned()
            .collect();
        let enabled = options.enabled;
        let hub_url = options.hub_url.clone();
        let node_id = options.node_id.clone();
        let token = options.token.clone();
        let allow_insecure_lan = options.allow_insecure_lan;
        let sink_clone = Arc::clone(sink);
        let (logs, status_val) = tokio::task::spawn_blocking(move || {
            let mut all_logs = Vec::new();
            if enabled {
                if let (Some(u), Some(id), Some(tk)) = (hub_url, node_id, token) {
                    let mut conn = Command::new(&bin);
                    configure_hidden(&mut conn);
                    conn.args([
                        "node",
                        "connect",
                        &u,
                        "--id",
                        &id,
                        "--token",
                        &tk,
                        "--save-only",
                    ]);
                    let (l, _) = run_command_streaming_with_redaction(
                        &sink_clone,
                        conn,
                        None,
                        secrets.clone(),
                    )?;
                    all_logs.extend(l);
                }
                let mut en = Command::new(&bin);
                configure_hidden(&mut en);
                en.args(["node", "export", "enable"]);
                if allow_insecure_lan {
                    en.arg("--allow-insecure-lan");
                }
                let (l, _) =
                    run_command_streaming_with_redaction(&sink_clone, en, None, secrets.clone())?;
                all_logs.extend(l);
            } else {
                let mut dis = Command::new(&bin);
                configure_hidden(&mut dis);
                dis.args(["node", "export", "disable"]);
                let (l, _) =
                    run_command_streaming_with_redaction(&sink_clone, dis, None, secrets.clone())?;
                all_logs.extend(l);
            }
            let mut st = Command::new(&bin);
            configure_hidden(&mut st);
            st.args(["node", "export", "status", "--json"])
                .stdin(Stdio::null());
            let parsed = st
                .output()
                .ok()
                .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok());
            Ok::<_, String>((all_logs, parsed))
        })
        .await
        .map_err(|e| format!("Windows 本机手机共享配置任务异常: {e}"))??;
        return Ok((logs, status_val));
    }
    let script = build_mobile_export_script(options)?;
    let secrets: Vec<String> = options
        .token
        .iter()
        .filter(|s| !s.trim().is_empty())
        .cloned()
        .collect();
    let sink_clone = Arc::clone(sink);
    let (logs, parsed) = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new("sh");
        cmd.arg("-s");
        run_command_streaming_with_redaction(&sink_clone, cmd, Some(script), secrets)
    })
    .await
    .map_err(|e| format!("本机手机共享配置任务异常: {e}"))??;
    Ok((logs, parsed.and_then(|p| p.export_status)))
}

pub async fn provision_local_mac_hub(
    sink: &SharedEventSink,
    resource_dir: Option<&Path>,
    port: u16,
) -> Result<ProvisionResult, String> {
    let target_url = format!("http://127.0.0.1:{port}");
    if let Some(version) = probe_hub_health(&target_url).await {
        emit_log(
            sink.as_ref(),
            &format!("检测到本机 Hub 已就绪 (v{version})"),
            "stdout",
        );
        return Ok(ProvisionResult {
            ok: true,
            url: target_url,
            version: Some(version),
            service_mode: Some("existing".to_string()),
            logs: vec!["已复用运行中的本机 Hub".to_string()],
            mode: Some("hub".to_string()),
            migrated_legacy_node: false,
            mobile_export_enabled: false,
            upgraded_binary: false,
            backup_dir: None,
        });
    }

    let opts = HubBootstrapOptions::simple("127.0.0.1", port);
    let res = provision_or_upgrade_local_runtime(sink, resource_dir, &opts, true).await?;
    if res.version.is_none() {
        return Err(format!(
            "本机 Hub 启动后健康检查超时（{}/api/health 不可达），请检查部署日志或端口占用",
            res.url
        ));
    }
    Ok(res)
}

pub async fn provision_wsl_hub(
    sink: &SharedEventSink,
    distro: &str,
    port: u16,
    allow_remote_download: bool,
) -> Result<ProvisionResult, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let target_url = format!("http://127.0.0.1:{port}");

    let (probe, _cli, _err) = wake_wsl_and_probe(&clean_distro, &target_url, None, false).await;
    if probe.reachable {
        let version = probe.hub_version.unwrap_or_else(|| "unknown".to_string());
        emit_log(
            sink.as_ref(),
            &format!("检测到 WSL2「{clean_distro}」Hub 已就绪 (v{version})"),
            "stdout",
        );
        return Ok(ProvisionResult {
            ok: true,
            url: target_url,
            version: Some(version),
            service_mode: Some("existing".to_string()),
            logs: vec!["已复用运行中的 WSL2 Hub（离线可用）".to_string()],
            mode: Some("hub".to_string()),
            migrated_legacy_node: false,
            mobile_export_enabled: false,
            upgraded_binary: false,
            backup_dir: None,
        });
    }

    let opts = HubBootstrapOptions::simple("127.0.0.1", port);
    let res =
        provision_or_migrate_wsl_runtime(sink, &clean_distro, &opts, allow_remote_download).await?;
    if res.version.is_none() {
        return Err(format!(
            "WSL2「{clean_distro}」启动完成，但 {}/api/health 仍无法访问，请检查 WSL2 systemd 与 localhost 端口转发",
            res.url
        ));
    }
    Ok(res)
}

pub async fn provision_ssh_hub(
    sink: &SharedEventSink,
    ssh_target: &str,
    remote_port: u16,
    use_tunnel: bool,
) -> Result<ProvisionResult, String> {
    let bind_host = if use_tunnel { "127.0.0.1" } else { "0.0.0.0" };
    let opts = HubBootstrapOptions::simple(bind_host, remote_port);
    provision_or_migrate_ssh_runtime(sink, ssh_target, &opts, use_tunnel, true).await
}

pub async fn provision_wsl_node(
    sink: &SharedEventSink,
    distro: &str,
    hub_url: &str,
    node_id: &str,
    token: &str,
    allow_insecure_lan: bool,
) -> Result<ProvisionResult, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let clean_id = validate_node_identifier(node_id, "节点 ID")?;
    let clean_token = validate_node_identifier(token, "节点 Token")?;
    emit_log(
        sink.as_ref(),
        &format!("正在 WSL2「{clean_distro}」中配置节点共享/接入 {clean_id}..."),
        "stdout",
    );

    let d_probe = clean_distro.clone();
    let mgs_state = tokio::task::spawn_blocking(move || probe_wsl_mgs_state(&d_probe))
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(TargetMgsState::Missing);

    let repo = release_repo();
    let installer = if should_fetch_installer_for_target(mgs_state, false, true) {
        resolve_latest_hub_installer(&repo).await.ok()
    } else {
        None
    };
    let script = build_node_bootstrap_script(
        hub_url,
        &clean_id,
        &clean_token,
        allow_insecure_lan,
        &repo,
        installer.as_ref(),
    );
    let sink_clone = Arc::clone(sink);
    let distro_owned = clean_distro.clone();
    let secrets = vec![clean_token];
    let (logs, parsed) = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["-d", &distro_owned, "--exec", "sh", "-s"]);
        run_command_streaming_with_redaction(&sink_clone, cmd, Some(script), secrets)
    })
    .await
    .map_err(|e| format!("WSL2 节点接入任务异常: {e}"))??;

    Ok(provision_result_from_bootstrap(
        hub_url.to_string(),
        None,
        logs,
        parsed,
    ))
}

pub async fn provision_ssh_node(
    sink: &SharedEventSink,
    ssh_target: &str,
    hub_url: &str,
    node_id: &str,
    token: &str,
    allow_insecure_lan: bool,
) -> Result<ProvisionResult, String> {
    let clean_target = validate_ssh_target(ssh_target)?;
    if is_loopback_hub_url(hub_url) {
        return Err(
            "远端 SSH 节点无法回连回环地址（127.0.0.1 / localhost），请填写主控 Hub 的局域网或 Tailscale 可达地址"
                .to_string(),
        );
    }
    let clean_id = validate_node_identifier(node_id, "节点 ID")?;
    let clean_token = validate_node_identifier(token, "节点 Token")?;
    emit_log(
        sink.as_ref(),
        &format!("正在通过 SSH ({clean_target}) 配置节点共享/接入 {clean_id}..."),
        "stdout",
    );

    let t_probe = clean_target.clone();
    let mgs_state = tokio::task::spawn_blocking(move || probe_ssh_mgs_state(&t_probe))
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(TargetMgsState::Missing);

    let repo = release_repo();
    let installer = if should_fetch_installer_for_target(mgs_state, false, true) {
        resolve_latest_hub_installer(&repo).await.ok()
    } else {
        None
    };
    let script = build_node_bootstrap_script(
        hub_url,
        &clean_id,
        &clean_token,
        allow_insecure_lan,
        &repo,
        installer.as_ref(),
    );
    let sink_clone = Arc::clone(sink);
    let target_owned = clean_target.clone();
    let secrets = vec![clean_token];
    let (logs, parsed) = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new("ssh");
        cmd.args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=15",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "--",
            &target_owned,
            "sh -s",
        ]);
        run_command_streaming_with_redaction(&sink_clone, cmd, Some(script), secrets)
    })
    .await
    .map_err(|e| format!("SSH 节点接入任务异常: {e}"))??;

    Ok(provision_result_from_bootstrap(
        hub_url.to_string(),
        None,
        logs,
        parsed,
    ))
}

pub async fn provision_local_node(
    sink: &SharedEventSink,
    hub_url: &str,
    node_id: &str,
    token: &str,
    allow_insecure_lan: bool,
) -> Result<ProvisionResult, String> {
    if cfg!(target_os = "windows") {
        return Err("Windows 本机请使用 WSL2 节点接入".to_string());
    }
    if is_loopback_hub_url(hub_url) {
        return Err(
            "本机作为远端执行节点接入时，请填写主控 Hub 的局域网或 Tailscale 可达地址（不能使用 127.0.0.1 / localhost）"
                .to_string(),
        );
    }
    let clean_id = validate_node_identifier(node_id, "节点 ID")?;
    let clean_token = validate_node_identifier(token, "节点 Token")?;
    emit_log(
        sink.as_ref(),
        &format!("正在将本机配置为节点共享/接入 {clean_id} -> {hub_url}..."),
        "stdout",
    );

    let repo = release_repo();
    let mgs_state = tokio::task::spawn_blocking(probe_local_mgs_state)
        .await
        .unwrap_or(TargetMgsState::Missing);
    let installer = if should_fetch_installer_for_target(mgs_state, false, true) {
        resolve_latest_hub_installer(&repo).await.ok()
    } else {
        None
    };
    let script = build_node_bootstrap_script(
        hub_url,
        &clean_id,
        &clean_token,
        allow_insecure_lan,
        &repo,
        installer.as_ref(),
    );
    let sink_clone = Arc::clone(sink);
    let secrets = vec![clean_token];
    let (logs, parsed) = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new("sh");
        cmd.arg("-s");
        run_command_streaming_with_redaction(&sink_clone, cmd, Some(script), secrets)
    })
    .await
    .map_err(|e| format!("本机节点接入任务异常: {e}"))??;

    Ok(provision_result_from_bootstrap(
        hub_url.to_string(),
        None,
        logs,
        parsed,
    ))
}

pub async fn wait_for_hub_health(url: &str, timeout: Duration) -> Option<String> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(v) = probe_hub_health(url).await {
            return Some(v);
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    None
}

pub async fn wait_for_hub_reachable(url: &str, timeout: Duration) -> Option<Option<String>> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(v) = probe_hub_reachable(url).await {
            return Some(v);
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    None
}

// ---------- Per-Profile SshTunnelManager (serialized per profile, concurrent across profiles) ----------

struct ActiveTunnel {
    ssh_target: String,
    remote_port: u16,
    local_port: u16,
    child: Child,
}

impl ActiveTunnel {
    fn terminate(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn classify_ssh_tunnel_error(stderr: &str, ssh_target: &str, remote_port: u16) -> String {
    let reason = stderr.trim();
    let lower = reason.to_ascii_lowercase();
    if lower.contains("permission denied")
        || lower.contains("publickey")
        || lower.contains("host key verification")
        || lower.contains("identity file")
    {
        return format!(
            "SSH 密钥认证失败（{ssh_target}）：请检查本机 ~/.ssh/config 与免密公钥配置。详情：{reason}"
        );
    }
    if lower.contains("address already in use")
        || lower.contains("could not request local forwarding")
        || lower.contains("bind:")
    {
        return format!(
            "本地回环端口被占用，无法为 {ssh_target}:{remote_port} 建立转发。详情：{reason}"
        );
    }
    if lower.contains("could not resolve hostname")
        || lower.contains("connection refused")
        || lower.contains("network is unreachable")
        || lower.contains("no route to host")
        || lower.contains("timed out")
    {
        return format!(
            "无法通过 SSH 到达 {ssh_target}（远端端口 {remote_port}）：主机离线或网络不可达。详情：{reason}"
        );
    }
    if reason.is_empty() {
        format!("SSH 隧道进程提前退出（{ssh_target} -> 127.0.0.1:{remote_port}）")
    } else {
        format!("SSH 隧道建立失败（{ssh_target}）: {reason}")
    }
}

/// Manages independent per-profile `ssh -L` port-forward tunnels.
/// Operations on the same `profile_id` are serialized via a per-profile mutex,
/// while distinct profiles connect, test, and run concurrently without interfering with one another.
#[derive(Default)]
pub struct SshTunnelManager {
    slots: Mutex<HashMap<String, Arc<Mutex<Option<ActiveTunnel>>>>>,
}

impl Drop for SshTunnelManager {
    fn drop(&mut self) {
        self.stop_all();
    }
}

impl SshTunnelManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn slot_for(&self, profile_id: &str) -> Arc<Mutex<Option<ActiveTunnel>>> {
        let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(profile_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(None)))
            .clone()
    }

    /// Stops and removes ONLY the tunnel belonging to `profile_id`.
    /// Never affects any other profile's active tunnel.
    pub fn stop_profile(&self, profile_id: &str) {
        let slot = {
            let map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
            map.get(profile_id).cloned()
        };
        if let Some(slot) = slot {
            let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut active) = guard.take() {
                active.terminate();
            }
        }
    }

    /// Stops all tunnels created by this application (called on app exit).
    pub fn stop_all(&self) {
        let slots: Vec<Arc<Mutex<Option<ActiveTunnel>>>> = {
            let mut map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, v)| v).collect()
        };
        for slot in slots {
            let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut active) = guard.take() {
                active.terminate();
            }
        }
    }

    /// Returns the currently active tunnel loopback URL for `profile_id` if alive.
    pub fn active_url(&self, profile_id: &str) -> Option<String> {
        let slot = {
            let map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
            map.get(profile_id).cloned()
        }?;
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(active) = guard.as_mut()
            && matches!(active.child.try_wait(), Ok(None))
        {
            return Some(format!("http://127.0.0.1:{}", active.local_port));
        }
        if let Some(mut dead) = guard.take() {
            dead.terminate();
        }
        None
    }

    pub fn active_profile_ids(&self) -> Vec<String> {
        let entries: Vec<(String, Arc<Mutex<Option<ActiveTunnel>>>)> = {
            let map = self.slots.lock().unwrap_or_else(|e| e.into_inner());
            map.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
        };
        let mut out = Vec::new();
        for (pid, slot) in entries {
            let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(active) = guard.as_mut()
                && matches!(active.child.try_wait(), Ok(None))
            {
                out.push(pid);
            }
        }
        out.sort();
        out
    }

    /// Ensures a live SSH port-forward tunnel exists for `profile_id` matching `(ssh_target, remote_port)`.
    /// Always binds strictly to `127.0.0.1:<ephemeral>` (never `0.0.0.0`) and never falls back to a bare URL.
    pub fn ensure_tunnel(
        &self,
        profile_id: &str,
        ssh_target: &str,
        remote_port: u16,
    ) -> Result<String, String> {
        let clean_target = validate_ssh_target(ssh_target)?;
        let slot = self.slot_for(profile_id);
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());

        if let Some(active) = guard.as_mut()
            && active.ssh_target == clean_target
            && active.remote_port == remote_port
            && matches!(active.child.try_wait(), Ok(None))
        {
            return Ok(format!("http://127.0.0.1:{}", active.local_port));
        }
        if let Some(mut prev) = guard.take() {
            prev.terminate();
        }

        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("分配本地 SSH 隧道端口失败（回环端口不可用）: {e}"))?;
        let local_port = listener
            .local_addr()
            .map_err(|e| format!("读取本地隧道端口失败: {e}"))?
            .port();
        drop(listener);

        let forward_spec = format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}");
        let mut cmd = Command::new("ssh");
        configure_hidden(&mut cmd);
        cmd.args([
            "-N",
            "-L",
            &forward_spec,
            "-o",
            "BatchMode=yes",
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "--",
            &clean_target,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动 SSH 隧道失败（请确认已安装 OpenSSH 客户端）: {e}"))?;

        let deadline = Instant::now() + Duration::from_secs(8);
        let mut ready = false;
        while Instant::now() < deadline {
            if let Ok(Some(_status)) = child.try_wait() {
                let mut err_msg = String::new();
                if let Some(mut stderr) = child.stderr.take() {
                    let _ = std::io::Read::read_to_string(&mut stderr, &mut err_msg);
                }
                return Err(classify_ssh_tunnel_error(
                    &err_msg,
                    &clean_target,
                    remote_port,
                ));
            }
            if TcpStream::connect_timeout(
                &std::net::SocketAddr::from(([127, 0, 0, 1], local_port)),
                Duration::from_millis(150),
            )
            .is_ok()
            {
                ready = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(150));
        }

        if !ready {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "等待 SSH 隧道 ({clean_target} -> 127.0.0.1:{remote_port}) 超时，请检查远端主机网络或 SSH 密钥"
            ));
        }

        *guard = Some(ActiveTunnel {
            ssh_target: clean_target,
            remote_port,
            local_port,
            child,
        });

        Ok(format!("http://127.0.0.1:{local_port}"))
    }

    /// Test helper: injects a child handle to verify per-profile concurrency and isolation.
    #[cfg(all(test, unix))]
    pub(crate) fn insert_test_tunnel(
        &self,
        profile_id: &str,
        ssh_target: &str,
        remote_port: u16,
        local_port: u16,
        child: Child,
    ) {
        let slot = self.slot_for(profile_id);
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut prev) = guard.take() {
            prev.terminate();
        }
        *guard = Some(ActiveTunnel {
            ssh_target: ssh_target.to_string(),
            remote_port,
            local_port,
            child,
        });
    }
}

pub fn compare_semver(a: &str, b: &str) -> std::cmp::Ordering {
    let parse = |raw: &str| -> Vec<u64> {
        raw.trim()
            .trim_start_matches("desktop-v")
            .trim_start_matches('v')
            .split('-')
            .next()
            .unwrap_or("")
            .split('.')
            .map(|n| n.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let pa = parse(a);
    let pb = parse(b);
    let len = pa.len().max(pb.len());
    for i in 0..len {
        let da = *pa.get(i).unwrap_or(&0);
        let db = *pb.get(i).unwrap_or(&0);
        if da != db {
            return da.cmp(&db);
        }
    }
    std::cmp::Ordering::Equal
}

pub async fn check_desktop_update() -> DesktopUpdateCheckResult {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let repo = release_repo();
    let api_url = std::env::var("MANGOSTEEN_DESKTOP_UPDATE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("https://api.github.com/repos/{repo}/releases?per_page=10"));

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .user_agent(format!("MangosteenDesktop/{current}"))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return DesktopUpdateCheckResult {
                current_version: current,
                latest_version: None,
                update_available: false,
                release_url: None,
                download_url: None,
                error: Some(format!("初始化 HTTP 客户端失败: {e}")),
            };
        }
    };

    let resp = match client.get(&api_url).send().await {
        Ok(r) => r,
        Err(e) => {
            return DesktopUpdateCheckResult {
                current_version: current,
                latest_version: None,
                update_available: false,
                release_url: None,
                download_url: None,
                error: Some(format!("请求 GitHub Releases 失败: {e}")),
            };
        }
    };

    if !resp.status().is_success() {
        return DesktopUpdateCheckResult {
            current_version: current,
            latest_version: None,
            update_available: false,
            release_url: None,
            download_url: None,
            error: Some(format!("检查更新失败 (HTTP {})", resp.status().as_u16())),
        };
    }

    let releases = match resp.json::<Vec<serde_json::Value>>().await {
        Ok(v) => v,
        Err(e) => {
            return DesktopUpdateCheckResult {
                current_version: current,
                latest_version: None,
                update_available: false,
                release_url: None,
                download_url: None,
                error: Some(format!("解析版本信息失败: {e}")),
            };
        }
    };

    let desktop_release = releases.into_iter().find(|r| {
        !r.get("draft").and_then(|v| v.as_bool()).unwrap_or(false)
            && r.get("tag_name")
                .and_then(|v| v.as_str())
                .is_some_and(|tag| tag.starts_with("desktop-v"))
    });

    let Some(rel) = desktop_release else {
        return DesktopUpdateCheckResult {
            current_version: current,
            latest_version: None,
            update_available: false,
            release_url: None,
            download_url: None,
            error: None,
        };
    };

    let tag = rel
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let latest_clean = tag.trim_start_matches("desktop-v").to_string();
    let release_url = rel
        .get("html_url")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let preferred_ext = if cfg!(target_os = "macos") {
        ".dmg"
    } else if cfg!(target_os = "windows") {
        ".msi"
    } else {
        ""
    };
    let download_url = rel
        .get("assets")
        .and_then(|v| v.as_array())
        .and_then(|assets| {
            assets.iter().find_map(|a| {
                let name = a.get("name")?.as_str()?;
                if !preferred_ext.is_empty() && name.ends_with(preferred_ext) {
                    a.get("browser_download_url")?.as_str().map(str::to_string)
                } else {
                    None
                }
            })
        });

    let update_available = compare_semver(&latest_clean, &current) == std::cmp::Ordering::Greater;

    DesktopUpdateCheckResult {
        current_version: current,
        latest_version: Some(latest_clean),
        update_available,
        release_url,
        download_url,
        error: None,
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn per_profile_ssh_tunnel_manager_isolates_concurrent_profiles() {
        {
            let mgr = SshTunnelManager::default();
            let c1 = Command::new("sleep").arg("30").spawn().unwrap();
            let c2 = Command::new("sleep").arg("30").spawn().unwrap();
            let c_probe = Command::new("sleep").arg("30").spawn().unwrap();

            mgr.insert_test_tunnel("hub-ubuntu-4318", "tsien@192.168.1.116", 4318, 51001, c1);
            mgr.insert_test_tunnel("hub-ubuntu-4319", "tsien@192.168.1.116", 4319, 51002, c2);
            mgr.insert_test_tunnel("probe:inactive", "tsien@10.0.0.9", 4318, 51003, c_probe);

            assert_eq!(
                mgr.active_url("hub-ubuntu-4318").as_deref(),
                Some("http://127.0.0.1:51001")
            );
            assert_eq!(
                mgr.active_url("hub-ubuntu-4319").as_deref(),
                Some("http://127.0.0.1:51002")
            );
            assert_eq!(
                mgr.active_profile_ids(),
                vec!["hub-ubuntu-4318", "hub-ubuntu-4319", "probe:inactive"]
            );

            mgr.stop_profile("probe:inactive");
            assert!(mgr.active_url("probe:inactive").is_none());
            assert_eq!(
                mgr.active_url("hub-ubuntu-4318").as_deref(),
                Some("http://127.0.0.1:51001")
            );
            assert_eq!(
                mgr.active_url("hub-ubuntu-4319").as_deref(),
                Some("http://127.0.0.1:51002")
            );

            mgr.stop_profile("hub-ubuntu-4318");
            assert!(mgr.active_url("hub-ubuntu-4318").is_none());
            assert_eq!(
                mgr.active_url("hub-ubuntu-4319").as_deref(),
                Some("http://127.0.0.1:51002")
            );

            mgr.stop_all();
            assert!(mgr.active_profile_ids().is_empty());
        }
    }
}
