use crate::editors::detect_wsl_distros;
use crate::profiles::{default_local_hub_port, profile_short_hash, profile_url_port};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use url::Url;

pub const DEFAULT_RELEASE_REPO: &str = "Jackie733/mangosteen";

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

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

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionLogEvent {
    pub line: String,
    pub stream: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedHubReleaseInstaller {
    pub tag_name: String,
    pub install_script_url: String,
    pub manifest_url: Option<String>,
    pub linux_x64_url: Option<String>,
    pub linux_arm64_url: Option<String>,
    pub windows_x64_url: Option<String>,
}

impl ResolvedHubReleaseInstaller {
    pub fn linux_binary_url_for_arch(&self, arch: &str) -> Option<(&'static str, &str)> {
        match arch.trim().to_ascii_lowercase().as_str() {
            "x86_64" | "amd64" | "x64" => self
                .linux_x64_url
                .as_deref()
                .map(|url| ("mgs-linux-x64", url)),
            "aarch64" | "arm64" => self
                .linux_arm64_url
                .as_deref()
                .map(|url| ("mgs-linux-arm64", url)),
            _ => None,
        }
    }
}

/// Pure policy check (M1): remote GitHub release lookup must ONLY run when the user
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
        return Err(format!("{label}包含非法字符，仅支持主机名或 IPv4/IPv6 地址"));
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
    let clean_remote_host = validate_bind_or_remote_host(
        remote_host.unwrap_or("127.0.0.1"),
        "SSH 转发远端监听地址",
    )?;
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

pub fn is_loopback_hub_url(raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url) else {
        return false;
    };
    match parsed.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Some(url::Host::Domain(host)) => {
            let lower = host.to_ascii_lowercase();
            lower == "localhost"
                || (lower.ends_with(".localhost")
                    && !lower.starts_with('.')
                    && !lower.contains(".."))
        }
        None => false,
    }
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
                return Some(PathBuf::from(trimmed).join("Mangosteen").join("bin").join("mgs.exe"));
            }
        }
        return dirs::home_dir().map(|h| h.join(".local").join("bin").join("mgs.exe"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        dirs::home_dir().map(|h| h.join(".local").join("bin").join("mgs"))
    }
}

pub fn find_local_mgs_binary() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Some(preferred) = default_user_mgs_install_path() {
            if preferred.is_file() {
                return Some(preferred);
            }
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
        if let Ok(out) = cmd.output() {
            if out.status.success() {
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
        }
        return None;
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
            {
                if out.status.success() {
                    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !s.is_empty() && PathBuf::from(&s).is_file() {
                        return Some(PathBuf::from(s));
                    }
                }
            }
        }
        None
    }
}

// ---------- Option B: Bundled Runtime Seed Binary (Windows & macOS Out-of-the-Box) ----------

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
        inst.build_time.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        seed_info.build_time.as_deref().map(str::trim).filter(|s| !s.is_empty()),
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
        probe.hub_commit.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        bin_info.commit.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (Some(running_commit), Some(bin_commit)) => running_commit == bin_commit,
        (None, Some(_)) => false,
        _ => true,
    };
    if !commit_matches {
        return false;
    }
    match (
        probe.hub_build_time.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        bin_info.build_time.as_deref().map(str::trim).filter(|s| !s.is_empty()),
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
        if lower.ends_with(".ts") || lower.ends_with(".tsx") || lower.ends_with(".js") || lower.ends_with(".mjs") {
            return true;
        }
    }
    true
}

pub fn probe_mgs_binary_build_info(bin: &Path) -> Option<MgsBinaryBuildInfo> {
    let mut json_cmd = Command::new(bin);
    configure_hidden(&mut json_cmd);
    json_cmd.args(["version", "--json"]).stdin(Stdio::null());
    if let Ok(out) = json_cmd.output() {
        if out.status.success() {
            if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                if let Some(version) = val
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
            }
        }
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
    if let Ok(out) = cmd.output() {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if parse_semver_tuple(&text).is_some() {
                return Some(text);
            }
        }
    }
    let mut status_cmd = Command::new(bin);
    configure_hidden(&mut status_cmd);
    status_cmd.args(["status", "--json"]).stdin(Stdio::null());
    if let Ok(out) = status_cmd.output() {
        let text = String::from_utf8_lossy(&out.stdout);
        if let Ok(parsed) = parse_cli_status_json(&text) {
            if let Some(v) = parsed.version {
                if parse_semver_tuple(&v).is_some() {
                    return Some(v);
                }
            }
        }
    }
    None
}

pub fn bundled_seed_binary_path(app: &AppHandle) -> Option<PathBuf> {
    let res_dir = app.path().resource_dir().ok()?;
    let candidates: &[&str] = if cfg!(target_os = "windows") {
        &["seed/mgs-seed.exe", "resources/mgs-seed.exe", "mgs-seed.exe"]
    } else {
        &["seed/mgs-seed", "resources/mgs-seed", "mgs-seed"]
    };
    for rel in candidates {
        let full = res_dir.join(rel);
        if let Ok(meta) = std::fs::metadata(&full) {
            // Ignore tiny placeholder files like `.gitkeep` (real compiled binaries are >10 MiB).
            if meta.is_file() && meta.len() > 1024 {
                return Some(full);
            }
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
pub fn ensure_seeded_local_mgs_binary(app: &AppHandle) -> Result<Option<SeedBinaryOutcome>, String> {
    let Some(seed_path) = bundled_seed_binary_path(app) else {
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
    if let Some(existing_bin) = find_local_mgs_binary() {
        if existing_bin != target_path && is_source_mgs_symlink(&existing_bin) {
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

// ---------- M1 & M2: CLI `mgs status --json`, Offline Binary Discovery & Identity Cross-Check ----------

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
        // Fallback 2: multi-line pretty-printed JSON object (real `mgs status --json` output via `printJson`)
        // preceded by login shell banners or followed by trailing lines.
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
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&slice[idx..]) {
                if v.is_object() {
                    return Ok(v);
                }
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
/// against the HTTP loopback `/api/health` / `/api/hub/state` response (M2).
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

    if let Some(cli) = cli_probe {
        if cli.running {
            if let Some(ref cli_url) = cli.url {
                let actual_port = profile_url_port(cli_url);
                if actual_port != expected_port {
                    return Err(format!(
                        "目标环境服务监听端口为 {actual_port}，与当前配置端口 {expected_port} 不一致（可能连接到了错误的发行版或实例）"
                    ));
                }
            }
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

    // Fallback when `mgs` is installed in `$HOME/.local/bin` (outside default `--exec` PATH).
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

/// Runs `mgs status --json` on an authenticated SSH target for M2 identity cross-checking.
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

// ---------- M1: Opt-in Windows WSL Logon Keepalive (schtasks.exe, NEVER edits .wslconfig) ----------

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

/// Decodes raw stdout/stderr bytes from Windows CLI utilities (`schtasks.exe`, `whoami.exe`, etc.).
/// Tries UTF-8 first, then Windows OEM / ANSI code pages (e.g. GBK / CP936 on zh-CN Windows) so
/// localized messages never degrade into replacement-character (`\u{FFFD}`) mojibake.
pub fn decode_windows_cli_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(decoded) = decode_windows_multibyte_codepage(bytes, 1 /* CP_OEMCP */)
            .or_else(|| decode_windows_multibyte_codepage(bytes, 0 /* CP_ACP */))
        {
            return decoded;
        }
    }
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(target_os = "windows")]
fn decode_windows_multibyte_codepage(bytes: &[u8], code_page: u32) -> Option<String> {
    const MB_ERR_INVALID_CHARS: u32 = 0x0000_0008;
    #[link(name = "kernel32")]
    extern "system" {
        fn MultiByteToWideChar(
            code_page: u32,
            dw_flags: u32,
            lp_multi_byte_str: *const u8,
            cb_multi_byte: i32,
            lp_wide_char_str: *mut u16,
            cch_wide_char: i32,
        ) -> i32;
    }
    if bytes.len() > i32::MAX as usize {
        return None;
    }
    let len = bytes.len() as i32;
    for flags in [MB_ERR_INVALID_CHARS, 0] {
        // SAFETY: passing null output buffer with cch_wide_char = 0 queries required UTF-16 length.
        let required = unsafe {
            MultiByteToWideChar(code_page, flags, bytes.as_ptr(), len, std::ptr::null_mut(), 0)
        };
        if required <= 0 {
            continue;
        }
        let mut wide = vec![0u16; required as usize];
        // SAFETY: `wide` has exact capacity `required` returned by the length query.
        let written = unsafe {
            MultiByteToWideChar(
                code_page,
                flags,
                bytes.as_ptr(),
                len,
                wide.as_mut_ptr(),
                required,
            )
        };
        if written > 0 {
            wide.truncate(written as usize);
            return Some(String::from_utf16_lossy(&wide));
        }
    }
    None
}

fn xml_escape_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Encodes a UTF-8 string as UTF-16LE with BOM (`0xFF 0xFE`), matching `encoding="UTF-16"` XML
/// expected by Windows Task Scheduler (`schtasks.exe /Create /XML`).
pub fn encode_utf16le_with_bom(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(2 + text.len() * 2);
    bytes.extend_from_slice(&[0xFF, 0xFE]);
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

#[cfg(target_os = "windows")]
fn resolve_windows_current_user_id() -> Option<String> {
    let username = std::env::var("USERNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let domain = std::env::var("USERDOMAIN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(user) = username {
        return Some(match domain {
            Some(dom) => format!("{dom}\\{user}"),
            None => user,
        });
    }
    let mut cmd = Command::new("whoami.exe");
    configure_hidden(&mut cmd);
    cmd.stdin(Stdio::null());
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let who = decode_windows_cli_output(&out.stdout).trim().to_string();
    if who.is_empty() {
        None
    } else {
        Some(who)
    }
}

/// Builds a per-user Windows Task Scheduler 1.2 XML definition for WSL logon keepalive.
/// Explicitly scopes `<LogonTrigger><UserId>` and `<Principal><UserId>` to the current user with
/// `InteractiveToken` + `LeastPrivilege`, which allows standard non-admin users to register an
/// `ONLOGON` task without triggering UAC / `Access is denied`.
/// Never modifies `%USERPROFILE%\.wslconfig`.
pub fn build_wsl_keepalive_task_xml(
    distro: &str,
    abs_mgs_path: &str,
    user_id: Option<&str>,
) -> Result<String, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let clean_bin = validate_wsl_abs_binary_path(abs_mgs_path)?;
    let distro_arg = if clean_distro.contains(' ') {
        format!("\"{clean_distro}\"")
    } else {
        clean_distro.clone()
    };
    let exec_args = format!(
        "--headless wsl.exe -d {distro_arg} --exec {clean_bin} service hold"
    );
    let clean_user = user_id.map(str::trim).filter(|s| !s.is_empty());
    let trigger_user_xml = clean_user
        .map(|u| format!("\n      <UserId>{}</UserId>", xml_escape_text(u)))
        .unwrap_or_default();
    let principal_user_xml = clean_user
        .map(|u| format!("\n      <UserId>{}</UserId>", xml_escape_text(u)))
        .unwrap_or_default();
    let description = format!("Mangosteen WSL2 logon keepalive ({clean_distro})");

    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>{desc}</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>{trigger_user}
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">{principal_user}
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>{args}</Arguments>
    </Exec>
  </Actions>
</Task>
"#,
        desc = xml_escape_text(&description),
        trigger_user = trigger_user_xml,
        principal_user = principal_user_xml,
        args = xml_escape_text(&exec_args),
    ))
}

/// Builds the exact `schtasks.exe` `/Create /XML` arguments for registering a per-user keepalive task.
pub fn build_schtasks_create_xml_args(distro: &str, xml_path: &Path) -> Result<Vec<String>, String> {
    let task_name = wsl_keepalive_task_name(distro)?;
    Ok(vec![
        "/Create".to_string(),
        "/F".to_string(),
        "/TN".to_string(),
        task_name,
        "/XML".to_string(),
        xml_path.to_string_lossy().to_string(),
    ])
}

/// Builds the legacy `schtasks.exe` `/Create` arguments (retained for command validation tests).
pub fn build_schtasks_create_args(distro: &str, abs_mgs_path: &str) -> Result<Vec<String>, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let clean_bin = validate_wsl_abs_binary_path(abs_mgs_path)?;
    let task_name = wsl_keepalive_task_name(&clean_distro)?;
    let distro_arg = if clean_distro.contains(' ') {
        format!("\"{clean_distro}\"")
    } else {
        clean_distro
    };
    let tr_cmd = format!(
        "conhost.exe --headless wsl.exe -d {distro_arg} --exec {clean_bin} service hold"
    );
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
        if lower.starts_with("status:") || line.starts_with("状态:") {
            if let Some((_, rhs)) = line.split_once(':') {
                let val = rhs.trim();
                status_text = Some(val.to_string());
                let vl = val.to_ascii_lowercase();
                if vl.contains("running") || val.contains("正在运行") {
                    active = true;
                }
            }
        }
    }
    (found_task || status_text.is_some(), active, status_text)
}

pub fn query_wsl_keepalive_status(distro: Option<&str>, configured_enabled: bool) -> WslKeepaliveStatus {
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
                let text = decode_windows_cli_output(&out.stdout);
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
            let current_user = resolve_windows_current_user_id();
            let xml_content =
                build_wsl_keepalive_task_xml(&clean_distro, &abs_mgs, current_user.as_deref())?;
            let tmp_xml = std::env::temp_dir().join(format!(
                "mangosteen-wsl-keepalive-{}.xml",
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::write(&tmp_xml, encode_utf16le_with_bom(&xml_content))
                .map_err(|e| format!("写入 Windows 计划任务 XML 失败: {e}"))?;

            let args = build_schtasks_create_xml_args(&clean_distro, &tmp_xml)?;
            let mut cmd = Command::new("schtasks.exe");
            configure_hidden(&mut cmd);
            cmd.args(&args).stdin(Stdio::null());
            let out_res = cmd
                .output()
                .map_err(|e| format!("调用 schtasks.exe 注册登录任务失败: {e}"));
            let _ = std::fs::remove_file(&tmp_xml);
            let out = out_res?;
            if !out.status.success() {
                let err = decode_windows_cli_output(&out.stderr).trim().to_string();
                let stdout = decode_windows_cli_output(&out.stdout).trim().to_string();
                return Err(format!(
                    "注册 Windows 登录保活任务失败: {}",
                    if !err.is_empty() { err } else { stdout }
                ));
            }
            // Start the scheduled task immediately for the current session as well (best-effort).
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
                    decode_windows_cli_output(&out.stdout),
                    decode_windows_cli_output(&out.stderr)
                )
                .to_ascii_lowercase();
                // Idempotent when already deleted.
                if !combined.contains("cannot find") && !combined.contains("找不到") {
                    return Err(format!("删除 Windows 登录保活任务失败: {}", combined.trim()));
                }
            }
            Ok(query_wsl_keepalive_status(Some(&clean_distro), false))
        }
    }
}

// ---------- Hub Release Installer Lookup (ONLY invoked on explicit deploy/upgrade) ----------

/// Selects the newest published stable Hub release (never draft, prerelease, or `desktop-v*`)
/// that includes `install.sh`.
pub fn select_latest_hub_release_installer(
    releases: &[serde_json::Value],
) -> Option<ResolvedHubReleaseInstaller> {
    for rel in releases {
        if rel.get("draft").and_then(|v| v.as_bool()).unwrap_or(false)
            || rel.get("prerelease").and_then(|v| v.as_bool()).unwrap_or(false)
        {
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
        let find_asset = |asset_name: &str| {
            assets.and_then(|list| {
                list.iter().find_map(|a| {
                    if a.get("name").and_then(|v| v.as_str()) == Some(asset_name) {
                        a.get("browser_download_url")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                    } else {
                        None
                    }
                })
            })
        };
        if let Some(url) = find_asset("install.sh") {
            return Some(ResolvedHubReleaseInstaller {
                tag_name: tag.to_string(),
                install_script_url: url,
                manifest_url: find_asset("manifest.json"),
                linux_x64_url: find_asset("mgs-linux-x64"),
                linux_arm64_url: find_asset("mgs-linux-arm64"),
                windows_x64_url: find_asset("mgs-windows-x64.exe"),
            });
        }
    }
    None
}

pub async fn resolve_latest_hub_installer(repo: &str) -> Result<ResolvedHubReleaseInstaller, String> {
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

    let auth_json = auth_res.json::<serde_json::Value>().await.unwrap_or_default();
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

    if let Ok(res) = health_req.send().await {
        if res.status().is_success() {
            if let Ok(v) = res.json::<serde_json::Value>().await {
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
        }
    }

    // If `/api/health` omitted `capabilities` or `runtimeId`, verify via `/api/hub/state?scope=local`
    // (still relying strictly on explicitly declared `capabilities`, never version guessing).
    if capabilities.is_empty() || runtime_id.is_none() {
        let mut state_req = client.get(format!("{clean_base}/api/hub/state?scope=local"));
        if let Some(tok) = bearer.filter(|t| !t.is_empty()) {
            state_req = state_req.header("Authorization", format!("Bearer {tok}"));
        }
        if let Ok(res) = state_req.send().await {
            if res.status().is_success() {
                if let Ok(v) = res.json::<serde_json::Value>().await {
                    if runtime_id.is_none() {
                        runtime_id = v
                            .get("runtimeId")
                            .and_then(|s| s.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string);
                    }
                    if capabilities.is_empty() {
                        if let Some(arr) = v.get("capabilities").and_then(|c| c.as_array()) {
                            capabilities = arr
                                .iter()
                                .filter_map(|item| item.as_str().map(ToString::to_string))
                                .collect();
                        }
                    }
                }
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

/// M1 WSL on-demand wakeup: if loopback is unreachable, executes `wsl.exe -d <distro> --exec mgs status --json`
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
            let cli = tauri::async_runtime::spawn_blocking(move || probe_wsl_cli_status(&d))
                .await
                .ok()
                .and_then(Result::ok);
            return (initial, cli, None);
        }
        return (initial, None, None);
    }

    // Loopback unreachable: wake WSL via `wsl.exe -d <distro> --exec mgs status --json`.
    let d = distro.to_string();
    let cli_res = tauri::async_runtime::spawn_blocking(move || probe_wsl_cli_status(&d))
        .await
        .map_err(|e| format!("WSL 唤醒任务异常: {e}"))
        .and_then(|r| r);

    let (cli_probe, wake_err) = match cli_res {
        Ok(p) => (Some(p), None),
        Err(e) => (None, Some(e)),
    };

    // Retry loopback briefly to allow systemd/localhost forwarding to finish warming up.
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

pub async fn detect_environment(app: Option<&AppHandle>) -> DesktopEnvironmentInfo {
    let default_port = default_local_hub_port();
    let local_url = format!("http://127.0.0.1:{default_port}");
    let local_version = probe_hub_health(&local_url).await;
    let wsl_distros = detect_wsl_distros();
    let local_mgs_path = find_local_mgs_binary().map(|p| p.to_string_lossy().to_string());
    let bundled_seed_available = app.and_then(bundled_seed_binary_path).is_some();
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

/// Shared POSIX shell helpers for source-install protection and M0/M2 capability detection.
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
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ] && [ -L "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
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

/// Offline probe for `mgs` installation / M0+M2 capability / source-repo state in WSL (zero network calls).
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
    Ok(parse_target_mgs_state(&String::from_utf8_lossy(&out.stdout)))
}

/// Offline probe for `mgs` installation / M0+M2 capability / source-repo state on an SSH host (zero GitHub calls).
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
    Ok(parse_target_mgs_state(&String::from_utf8_lossy(&out.stdout)))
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
  if [ -z "${{HTTP_PROXY:-}}${{HTTPS_PROXY:-}}${{http_proxy:-}}${{https_proxy:-}}${{ALL_PROXY:-}}${{all_proxy:-}}" ] && [ -f "$HUB_DIR/service.json" ]; then
    for _pk in HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy; do
      _pv="$(sed -nE "s/.*\"${{_pk}}\"[[:space:]]*:[[:space:]]*\"([^\"]+)\".*/\\1/p" "$HUB_DIR/service.json" | head -n 1 || true)"
      if [ -n "$_pv" ]; then
        export "$_pk=$_pv"
      fi
    done
  fi
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 15 --speed-limit 1024 --speed-time 60 {q_install_url} | MANGOSTEEN_REPO={q_repo} sh -s -- --version {q_tag} --install-dir "$INSTALL_DIR"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --dns-timeout=15 --connect-timeout=15 --read-timeout=60 --tries=3 {q_install_url} | MANGOSTEEN_REPO={q_repo} sh -s -- --version {q_tag} --install-dir "$INSTALL_DIR"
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
    build_hub_bootstrap_script_inner(options, repo, installer, false, false)
}

fn build_hub_bootstrap_script_inner(
    options: &HubBootstrapOptions,
    repo: &str,
    installer: Option<&ResolvedHubReleaseInstaller>,
    pre_upgraded_binary: bool,
    force_restart_service: bool,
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
    let migrate_legacy_flag = if options.migrate_legacy_node { "1" } else { "0" };
    let enable_export_flag = if options.enable_mobile_export { "1" } else { "0" };
    let preserve_bind_flag = if options.preserve_existing_bind { "1" } else { "0" };
    let initial_upgraded_binary = if pre_upgraded_binary { "true" } else { "false" };
    let force_restart_flag = if force_restart_service { "1" } else { "0" };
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
  if [ "$UPGRADED_BINARY" = "true" ] || [ "$FORCE_RESTART_SERVICE" = "1" ]; then
    echo "正在重启用户级服务以加载当前二进制..."
    "$BIN" service restart >/dev/null
  fi
else
  if { [ "$UPGRADED_BINARY" = "true" ] || [ "$FORCE_RESTART_SERVICE" = "1" ]; } && "$BIN" status --json >/dev/null 2>&1; then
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
  if [ "$UPGRADED_BINARY" = "true" ] || [ "$FORCE_RESTART_SERVICE" = "1" ]; then
    echo "正在重启用户级服务以加载当前二进制..."
    "$BIN" service restart >/dev/null
  fi
else
  if {{ [ "$UPGRADED_BINARY" = "true" ] || [ "$FORCE_RESTART_SERVICE" = "1" ]; }} && "$BIN" status --json >/dev/null 2>&1; then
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
FORCE_RESTART_SERVICE="{force_restart_flag}"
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
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ] && [ -L "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi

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
/// M1 §3 compliance: when a full `mgs service` / local Runtime is ALREADY installed or active on the target,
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
    let q_json_url = shell_single_quote(
        &serde_json::to_string(hub_url).unwrap_or_else(|_| "\"\"".to_string()),
    );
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
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ] && [ -L "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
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
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ] && [ -L "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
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
        return Err("修改手机共享入口地址时，请同时填写节点 ID 与节点令牌（或仅通过 SSH 转发更新）".to_string());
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
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ] && [ -L "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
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

pub fn parse_mobile_export_status_json(val: &serde_json::Value) -> crate::registry::MobileExportStatus {
    if !val.is_object() {
        return crate::registry::MobileExportStatus {
            state: "unknown".to_string(),
            ..Default::default()
        };
    }
    let enabled = val.get("enabled").and_then(|x| x.as_bool()).unwrap_or(false);
    let connected = val.get("connected").and_then(|x| x.as_bool()).unwrap_or(false);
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

fn emit_log_for(app: &AppHandle, profile_id: Option<&str>, line: &str, stream: &str) {
    let _ = app.emit(
        "desktop:provision-log",
        ProvisionLogEvent {
            line: line.to_string(),
            stream: stream.to_string(),
            profile_id: profile_id.map(str::to_string),
        },
    );
}

fn emit_log(app: &AppHandle, line: &str, stream: &str) {
    emit_log_for(app, None, line, stream);
}

/// Idle (no-output) timeout for streaming bootstrap/upgrade commands.
/// Commands that keep producing progress logs are NOT killed prematurely on slow networks.
const DEFAULT_STREAMING_COMMAND_IDLE_TIMEOUT: Duration = Duration::from_secs(180);
/// Generous upper-bound safety ceiling for any single streaming command (30 minutes).
const DEFAULT_STREAMING_COMMAND_MAX_TOTAL: Duration = Duration::from_secs(30 * 60);

fn run_command_streaming_with_redaction(
    app: &AppHandle,
    cmd: Command,
    stdin_payload: Option<String>,
    secrets: Vec<String>,
) -> Result<(Vec<String>, Option<BootstrapJsonLine>), String> {
    run_command_streaming_with_redaction_for(app, None, cmd, stdin_payload, secrets)
}

fn run_command_streaming_with_redaction_for(
    app: &AppHandle,
    profile_id: Option<&str>,
    cmd: Command,
    stdin_payload: Option<String>,
    secrets: Vec<String>,
) -> Result<(Vec<String>, Option<BootstrapJsonLine>), String> {
    run_command_streaming_with_timeout_for(
        app,
        profile_id,
        cmd,
        stdin_payload,
        secrets,
        DEFAULT_STREAMING_COMMAND_IDLE_TIMEOUT,
        DEFAULT_STREAMING_COMMAND_MAX_TOTAL,
    )
}

fn run_command_streaming_with_timeout_for(
    app: &AppHandle,
    profile_id: Option<&str>,
    cmd: Command,
    stdin_payload: Option<String>,
    secrets: Vec<String>,
    idle_timeout: Duration,
    max_total_timeout: Duration,
) -> Result<(Vec<String>, Option<BootstrapJsonLine>), String> {
    let app_log = app.clone();
    let pid_log = profile_id.map(str::to_string);
    run_command_with_idle_timeout_internal(
        cmd,
        stdin_payload,
        secrets,
        idle_timeout,
        max_total_timeout,
        Arc::new(move |line, stream| {
            emit_log_for(&app_log, pid_log.as_deref(), line, stream);
        }),
    )
}

fn run_command_with_idle_timeout_internal(
    mut cmd: Command,
    stdin_payload: Option<String>,
    secrets: Vec<String>,
    idle_timeout: Duration,
    max_total_timeout: Duration,
    on_log: Arc<dyn Fn(&str, &str) + Send + Sync>,
) -> Result<(Vec<String>, Option<BootstrapJsonLine>), String> {
    configure_hidden(&mut cmd);
    cmd.stdin(if stdin_payload.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动外部命令: {e}"))?;

    let start = Instant::now();
    let last_activity_ms = Arc::new(AtomicU64::new(0));

    let stdin_handle =
        if let (Some(mut stdin_pipe), Some(payload)) = (child.stdin.take(), stdin_payload) {
            Some(std::thread::spawn(move || {
                let _ = stdin_pipe.write_all(payload.as_bytes());
                let _ = stdin_pipe.flush();
                drop(stdin_pipe);
            }))
        } else {
            None
        };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let log_err = Arc::clone(&on_log);
    let act_err = Arc::clone(&last_activity_ms);
    let err_secrets = secrets.clone();
    let stderr_handle = std::thread::spawn(move || {
        let refs: Vec<&str> = err_secrets.iter().map(String::as_str).collect();
        let mut lines = Vec::new();
        if let Some(err_stream) = stderr {
            for line in BufReader::new(err_stream).lines().map_while(Result::ok) {
                act_err.store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
                let clean = redact_secrets_in_text(line.trim_end(), &refs);
                if !clean.is_empty() {
                    log_err(&clean, "stderr");
                    lines.push(clean);
                }
            }
        }
        lines
    });

    let log_out = Arc::clone(&on_log);
    let act_out = Arc::clone(&last_activity_ms);
    let out_secrets = secrets.clone();
    let stdout_handle = std::thread::spawn(move || {
        let refs: Vec<&str> = out_secrets.iter().map(String::as_str).collect();
        let mut logs = Vec::new();
        let mut parsed_json: Option<BootstrapJsonLine> = None;
        if let Some(out_stream) = stdout {
            for line in BufReader::new(out_stream).lines().map_while(Result::ok) {
                act_out.store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
                let clean = redact_secrets_in_text(line.trim_end(), &refs);
                if clean.is_empty() {
                    continue;
                }
                if clean.starts_with('{') && clean.ends_with('}') {
                    if let Ok(parsed) = serde_json::from_str::<BootstrapJsonLine>(&clean) {
                        parsed_json = Some(parsed);
                        continue;
                    }
                }
                log_out(&clean, "stdout");
                logs.push(clean);
            }
        }
        (logs, parsed_json)
    });

    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                let elapsed = start.elapsed();
                let last_ms = last_activity_ms.load(Ordering::Relaxed);
                let idle_elapsed = elapsed.saturating_sub(Duration::from_millis(last_ms));
                if idle_elapsed >= idle_timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let msg = format!(
                        "部署/升级命令连续 {} 秒无新输出（疑似卡死），请检查网络连接或目标设备状态后重试",
                        idle_timeout.as_secs()
                    );
                    on_log(&msg, "stderr");
                    return Err(msg);
                }
                if elapsed >= max_total_timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let msg = format!(
                        "部署/升级命令总耗时超过 {} 分钟上限，已中止",
                        max_total_timeout.as_secs() / 60
                    );
                    on_log(&msg, "stderr");
                    return Err(msg);
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) => return Err(format!("等待部署命令结束失败: {e}")),
        }
    };

    if let Some(h) = stdin_handle {
        let _ = h.join();
    }
    let (mut logs, parsed_json) = stdout_handle.join().unwrap_or_default();
    let stderr_lines = stderr_handle.join().unwrap_or_default();

    logs.extend(stderr_lines.iter().cloned());

    let out_refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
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

fn run_command_streaming_for(
    app: &AppHandle,
    profile_id: Option<&str>,
    cmd: Command,
    stdin_payload: Option<String>,
) -> Result<(Vec<String>, Option<BootstrapJsonLine>), String> {
    run_command_streaming_with_redaction_for(app, profile_id, cmd, stdin_payload, Vec::new())
}

#[allow(dead_code)]
fn run_command_streaming(
    app: &AppHandle,
    cmd: Command,
    stdin_payload: Option<String>,
) -> Result<(Vec<String>, Option<BootstrapJsonLine>), String> {
    run_command_streaming_for(app, None, cmd, stdin_payload)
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
        if probe.reachable && (probe.supports_scope_local() || (probe.auth_required && !probe.authenticated)) {
            return probe;
        }
        last = probe;
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    last
}

/// Pure-Rust FIPS 180-4 SHA-256 helper (zero external crate dependencies, streaming 64 KiB chunks).
struct Sha256State {
    h: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256State {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    fn new() -> Self {
        Self {
            h: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
                0x1f83d9ab, 0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        self.h[0] = self.h[0].wrapping_add(a);
        self.h[1] = self.h[1].wrapping_add(b);
        self.h[2] = self.h[2].wrapping_add(c);
        self.h[3] = self.h[3].wrapping_add(d);
        self.h[4] = self.h[4].wrapping_add(e);
        self.h[5] = self.h[5].wrapping_add(f);
        self.h[6] = self.h[6].wrapping_add(g);
        self.h[7] = self.h[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                self.compress(&block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            self.compress(&block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finalize_hex(mut self) -> String {
        let bit_len = self.total_len.wrapping_mul(8);
        self.update(&[0x80]);
        if self.buf_len > 56 {
            let pad = [0u8; 64];
            let rem = 64 - self.buf_len;
            self.update(&pad[..rem]);
        }
        if self.buf_len < 56 {
            let pad = [0u8; 56];
            let rem = 56 - self.buf_len;
            self.update(&pad[..rem]);
        }
        self.update(&bit_len.to_be_bytes());
        let mut out = String::with_capacity(64);
        for word in self.h {
            out.push_str(&format!("{word:08x}"));
        }
        out
    }
}

pub fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let mut state = Sha256State::new();
    state.update(bytes);
    state.finalize_hex()
}

pub fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("打开文件计算 SHA-256 失败 ({}): {e}", path.display()))?;
    let mut state = Sha256State::new();
    let mut chunk = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut chunk)
            .map_err(|e| format!("读取文件计算 SHA-256 失败 ({}): {e}", path.display()))?;
        if n == 0 {
            break;
        }
        state.update(&chunk[..n]);
    }
    Ok(state.finalize_hex())
}

/// Extracts the validated 64-char lowercase hex SHA-256 for an artifact (e.g. `mgs-windows-x64.exe`
/// or `mgs-linux-x64`) from a release `manifest.json`.
pub fn extract_manifest_sha256(manifest: &serde_json::Value, artifact: &str) -> Option<String> {
    let key = artifact.strip_prefix("mgs-").unwrap_or(artifact);
    let binaries = manifest.get("binaries")?.as_object()?;
    let entry = binaries.get(key).or_else(|| {
        binaries
            .values()
            .find(|v| v.get("file").and_then(|f| f.as_str()) == Some(artifact))
    })?;
    let raw = entry.get("sha256")?.as_str()?.trim().to_ascii_lowercase();
    if raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(raw)
    } else {
        None
    }
}

async fn verify_downloaded_binary_sha256(
    manifest_url: &str,
    artifact: &str,
    file_path: &Path,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .user_agent(format!("MangosteenDesktop/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("初始化校验客户端失败: {e}"))?;
    let resp = client
        .get(manifest_url)
        .send()
        .await
        .map_err(|e| format!("下载 release manifest.json 失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "下载 release manifest.json 失败 (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let manifest: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("解析 manifest.json 失败: {e}"))?;
    let expected = extract_manifest_sha256(&manifest, artifact).ok_or_else(|| {
        format!("manifest.json 缺少 {artifact} 的有效 SHA-256 校验值")
    })?;
    let p = file_path.to_path_buf();
    let actual = tauri::async_runtime::spawn_blocking(move || sha256_file_hex(&p))
        .await
        .map_err(|e| format!("计算 SHA-256 任务异常: {e}"))??;
    if actual != expected {
        return Err(format!(
            "{artifact} SHA-256 校验失败（期望 {expected}，实际 {actual}），已中止安装"
        ));
    }
    Ok(())
}

/// Stages a downloaded binary onto the target directory's volume first, then swaps it into
/// `target_path` atomically (using rename-aside for running Windows executables) and restores
/// the original binary if the final swap fails.
pub fn install_staged_binary_atomically(src_tmp: &Path, target_path: &Path) -> Result<(), String> {
    let parent = target_path
        .parent()
        .ok_or_else(|| "无法解析目标二进制所在目录".to_string())?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("创建本机 Runtime 目录失败 ({}): {e}", parent.display()))?;

    // 1. Stage on the SAME volume/directory before touching the installed executable.
    let staged_name = format!(
        ".{}.new-{}",
        target_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("mgs"),
        uuid::Uuid::new_v4().simple()
    );
    let staged_path = parent.join(staged_name);
    if let Err(copy_err) = std::fs::copy(src_tmp, &staged_path) {
        let _ = std::fs::remove_file(&staged_path);
        return Err(format!("暂存新版本二进制到目标卷失败: {copy_err}"));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&staged_path, std::fs::Permissions::from_mode(0o755));
    }

    // 2. Rename existing executable aside on the same volume, swap staged file in, and roll back on failure.
    let old_path = target_path.with_extension("exe.old");
    let mut moved_old = false;
    if target_path.is_file() {
        let _ = std::fs::remove_file(&old_path);
        if let Err(backup_err) = std::fs::rename(target_path, &old_path) {
            let _ = std::fs::remove_file(&staged_path);
            return Err(format!("备份现有本机 Runtime 失败: {backup_err}"));
        }
        moved_old = true;
    }

    if let Err(swap_err) = std::fs::rename(&staged_path, target_path) {
        let _ = std::fs::remove_file(&staged_path);
        if moved_old {
            let _ = std::fs::rename(&old_path, target_path);
        }
        return Err(format!("替换本机 Runtime 失败（已回滚原版本）: {swap_err}"));
    }

    let _ = std::fs::remove_file(src_tmp);
    Ok(())
}

/// Runs native Windows install, upgrade, or startup using the seeded or installed `mgs.exe`.
async fn provision_or_upgrade_windows_local_runtime(
    app: &AppHandle,
    profile_id: Option<&str>,
    options: &HubBootstrapOptions,
    allow_remote_download: bool,
) -> Result<ProvisionResult, String> {
    let mut logs: Vec<String> = Vec::new();
    let mut upgraded_binary = false;
    let mut current_build_info: Option<MgsBinaryBuildInfo> = None;

    let app_for_seed = app.clone();
    match tauri::async_runtime::spawn_blocking(move || ensure_seeded_local_mgs_binary(&app_for_seed))
        .await
        .map_err(|e| format!("释放内置 Windows Runtime 任务异常: {e}"))?
    {
        Ok(Some(outcome)) => {
            current_build_info = outcome.build_info.clone();
            if outcome.seeded {
                upgraded_binary = outcome.upgraded;
                let msg = format!(
                    "已从桌面端离线释放本机 Runtime 至 {} ({})",
                    outcome.path.display(),
                    outcome.version.as_deref().unwrap_or("bundled")
                );
                emit_log_for(app, profile_id, &msg, "stdout");
                logs.push(msg);
            }
        }
        Ok(None) => {}
        Err(err) => {
            let msg = format!("离线种子释放跳过：{err}");
            emit_log_for(app, profile_id, &msg, "stderr");
            logs.push(msg);
        }
    }

    let mut mgs_bin = find_local_mgs_binary();
    if current_build_info.is_none() {
        if let Some(ref existing) = mgs_bin {
            let p = existing.clone();
            current_build_info = tauri::async_runtime::spawn_blocking(move || probe_mgs_binary_build_info(&p))
                .await
                .ok()
                .flatten();
        }
    }

    let repo = release_repo();
    let check_remote = allow_remote_download && (mgs_bin.is_none() || options.force_upgrade);
    if check_remote {
        let msg = "正在检查已发布的独立 Hub 版本…".to_string();
        emit_log_for(app, profile_id, &msg, "stdout");
        logs.push(msg);

        match resolve_latest_hub_installer(&repo).await {
            Ok(rel) => {
                let needs_remote = mgs_bin.is_none()
                    || release_is_newer_than_build(&rel.tag_name, current_build_info.as_ref());
                if !needs_remote {
                    let cur_ver = current_build_info
                        .as_ref()
                        .map(|b| b.version.as_str())
                        .unwrap_or("最新");
                    let up_to_date_msg = format!(
                        "本机 Windows Runtime 已是最新版本（v{cur_ver}，随桌面端同步；最新独立发布 {}），无需重新下载。",
                        rel.tag_name
                    );
                    emit_log_for(app, profile_id, &up_to_date_msg, "stdout");
                    logs.push(up_to_date_msg);
                } else if let (Some(win_url), Some(manifest_url)) = (
                    rel.windows_x64_url.as_deref(),
                    rel.manifest_url.as_deref(),
                ) {
                    let tmp_bin = download_hub_binary_on_host(
                        app,
                        profile_id,
                        win_url,
                        "mgs-windows-x64.exe",
                        &rel.tag_name,
                    )
                    .await?;
                    emit_log_for(
                        app,
                        profile_id,
                        "正在校验 mgs-windows-x64.exe 的 SHA-256 摘要…",
                        "stdout",
                    );
                    if let Err(err) = verify_downloaded_binary_sha256(
                        manifest_url,
                        "mgs-windows-x64.exe",
                        &tmp_bin,
                    )
                    .await
                    {
                        let _ = std::fs::remove_file(&tmp_bin);
                        return Err(err);
                    }
                    let install_res = tauri::async_runtime::spawn_blocking(move || -> Result<PathBuf, String> {
                        let target_path = default_user_mgs_install_path()
                            .ok_or_else(|| "无法解析本机 Windows Runtime 安装目录".to_string())?;
                        install_staged_binary_atomically(&tmp_bin, &target_path)?;
                        #[cfg(target_os = "windows")]
                        if let Some(parent) = target_path.parent() {
                            ensure_windows_user_path_entry(parent);
                        }
                        Ok(target_path)
                    })
                    .await
                    .map_err(|e| format!("安装本机 Windows Runtime 任务异常: {e}"))??;
                    let ok_msg = format!(
                        "SHA-256 校验通过，已更新本机 Windows Runtime 至 {} ({})",
                        install_res.display(),
                        rel.tag_name
                    );
                    emit_log_for(app, profile_id, &ok_msg, "stdout");
                    logs.push(ok_msg);
                    upgraded_binary = true;
                    mgs_bin = Some(install_res);
                } else {
                    let script_url = format!(
                        "https://raw.githubusercontent.com/{repo}/main/scripts/install.ps1"
                    );
                    let ps_log = format!(
                        "正在通过 PowerShell 安装/升级 Windows Runtime ({}, {})…",
                        rel.tag_name, script_url
                    );
                    emit_log_for(app, profile_id, &ps_log, "stdout");
                    logs.push(ps_log);
                    let ps_cmd = format!(
                        "$s = Invoke-RestMethod -Uri '{url}'; & ([ScriptBlock]::Create($s)) -Repo '{repo}' -Version '{ver}' -NoService",
                        url = script_url.replace('\'', "''"),
                        repo = repo.replace('\'', "''"),
                        ver = rel.tag_name.replace('\'', "''"),
                    );
                    let app_clone = app.clone();
                    let pid_owned = profile_id.map(str::to_string);
                    let (ps_logs, _) = tauri::async_runtime::spawn_blocking(move || {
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
                        run_command_streaming_for(&app_clone, pid_owned.as_deref(), cmd, None)
                    })
                    .await
                    .map_err(|e| format!("PowerShell 安装 Windows Runtime 任务异常: {e}"))??;
                    logs.extend(ps_logs);
                    upgraded_binary = true;
                    mgs_bin = find_local_mgs_binary();
                }
            }
            Err(err) => {
                if mgs_bin.is_none() {
                    return Err(format!("无法获取最新 Hub 安装包：{err}；请检查网络或 GitHub 访问后重试"));
                }
                let warn_msg = format!("检查远端独立版本跳过（将保留当前本机 Runtime）：{err}");
                emit_log_for(app, profile_id, &warn_msg, "stderr");
                logs.push(warn_msg);
            }
        }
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
    let app_clone = app.clone();
    let pid_owned = profile_id.map(str::to_string);
    let (start_logs, _) = tauri::async_runtime::spawn_blocking(move || {
        // Check if managed scheduled-task service is already installed; if so, restart/start via service manager
        // so Desktop and CLI never fight over `runtime.lock`.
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
            cmd.args([
                "service",
                if force_restart { "restart" } else { "start" },
            ]);
        } else if force_restart {
            cmd.args(["restart", "--host", &host_arg, "--port", &port_str]);
        } else {
            cmd.args(["start", "--host", &host_arg, "--port", &port_str]);
        }
        run_command_streaming_for(&app_clone, pid_owned.as_deref(), cmd, None)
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

/// Resolves the user's real shell `PATH` when Mangosteen Desktop is launched from macOS Finder/Dock
/// (where GUI apps only inherit `/usr/bin:/bin:/usr/sbin:/sbin`), so LaunchAgent installation
/// captures Node/nvm/vite-plus/volta/homebrew/bun paths needed to discover `codex` and `agy`.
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
            {
                if out.status.success() {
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
    }
    None
}

/// Runs install, upgrade, or startup on a local macOS/Linux/Windows host.
/// Always checks/seeds the Desktop-bundled runtime binary first for offline OOB support.
pub async fn provision_or_upgrade_local_runtime(
    app: &AppHandle,
    profile_id: Option<&str>,
    options: &HubBootstrapOptions,
    allow_remote_download: bool,
) -> Result<ProvisionResult, String> {
    if cfg!(target_os = "windows") {
        return provision_or_upgrade_windows_local_runtime(
            app,
            profile_id,
            options,
            allow_remote_download,
        )
        .await;
    }

    // Seed bundled macOS/Linux binary into `~/.local/bin/mgs` first so fresh Desktop installs work 100% offline.
    let app_for_seed = app.clone();
    let mut seed_upgraded = false;
    let mut current_build_info: Option<MgsBinaryBuildInfo> = None;
    if let Ok(Ok(Some(outcome))) =
        tauri::async_runtime::spawn_blocking(move || ensure_seeded_local_mgs_binary(&app_for_seed))
            .await
    {
        current_build_info = outcome.build_info.clone();
        if outcome.seeded {
            seed_upgraded = outcome.upgraded;
            emit_log_for(
                app,
                profile_id,
                &format!(
                    "已从桌面端离线释放本机 Runtime 至 {} ({})",
                    outcome.path.display(),
                    outcome.version.as_deref().unwrap_or("bundled")
                ),
                "stdout",
            );
        }
    }
    if current_build_info.is_none() {
        if let Some(existing) = find_local_mgs_binary() {
            current_build_info = tauri::async_runtime::spawn_blocking(move || {
                probe_mgs_binary_build_info(&existing)
            })
            .await
            .ok()
            .flatten();
        }
    }

    let repo = release_repo();
    let mgs_state = tauri::async_runtime::spawn_blocking(probe_local_mgs_state)
        .await
        .unwrap_or(TargetMgsState::Missing);
    let mut effective_force_upgrade = options.force_upgrade;
    let installer = if should_fetch_installer_for_target(
        mgs_state,
        options.force_upgrade,
        allow_remote_download,
    ) {
        emit_log_for(app, profile_id, "正在查询最新已发布的 Hub 独立安装包…", "stdout");
        match resolve_latest_hub_installer(&repo).await {
            Ok(rel)
                if matches!(mgs_state, TargetMgsState::Missing | TargetMgsState::Outdated)
                    || release_is_newer_than_build(&rel.tag_name, current_build_info.as_ref()) =>
            {
                Some(rel)
            }
            Ok(rel) => {
                let cur_ver = current_build_info
                    .as_ref()
                    .map(|b| b.version.as_str())
                    .unwrap_or("最新");
                emit_log_for(
                    app,
                    profile_id,
                    &format!(
                        "本机 Runtime 已是最新版本（v{cur_ver}，最新独立发布 {}），无需重新下载。",
                        rel.tag_name
                    ),
                    "stdout",
                );
                effective_force_upgrade = false;
                None
            }
            Err(err) => {
                if seed_upgraded {
                    effective_force_upgrade = false;
                    None
                } else if options.force_upgrade
                    || matches!(mgs_state, TargetMgsState::Missing | TargetMgsState::Outdated)
                {
                    return Err(format!("无法获取最新 Hub 安装包：{err}；请检查网络或 GitHub 访问后重试"));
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
    // Decide restart independently of download so local repair still reloads a stale in-memory daemon.
    let force_restart_service = options.force_upgrade || seed_upgraded;
    let script = build_hub_bootstrap_script_inner(
        &script_opts,
        &repo,
        installer.as_ref(),
        seed_upgraded,
        force_restart_service,
    )?;
    let app_clone = app.clone();
    let pid_owned = profile_id.map(str::to_string);
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("sh");
        cmd.arg("-s");
        #[cfg(target_os = "macos")]
        if let Some(login_path) = resolve_macos_login_shell_path() {
            cmd.env("PATH", login_path);
        }
        run_command_streaming_for(&app_clone, pid_owned.as_deref(), cmd, Some(script))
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

fn probe_detached_daemon_bind(bin: &Path, fallback_host: &str, fallback_port: u16) -> (String, u16) {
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
    app: &AppHandle,
    local_port: u16,
    bearer: Option<&str>,
) -> bool {
    let app_for_seed = app.clone();
    let Ok(Ok(Some(outcome))) =
        tauri::async_runtime::spawn_blocking(move || ensure_seeded_local_mgs_binary(&app_for_seed))
            .await
    else {
        return false;
    };

    if outcome.is_source_symlink {
        return false;
    }

    let target_url = format!("http://127.0.0.1:{local_port}");
    let probe = probe_hub_http(&target_url, bearer).await;
    if !probe.reachable
        || !probe.authenticated
        || probe.install_mode.as_deref() != Some("binary")
    {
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
    let restarted = tauri::async_runtime::spawn_blocking(move || {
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

fn probe_wsl_arch(distro: &str) -> Result<String, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let mut cmd = Command::new("wsl.exe");
    configure_hidden(&mut cmd);
    cmd.args(["-d", &clean_distro, "--exec", "uname", "-m"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let out = cmd
        .output()
        .map_err(|e| format!("探测 WSL「{clean_distro}」CPU 架构失败: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "探测 WSL「{clean_distro}」CPU 架构失败: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn build_wsl_stdin_binary_install_script() -> String {
    format!(
        r#"set -eu
if [ -z "${{HOME:-}}" ]; then
  _uid="$(id -u 2>/dev/null || true)"
  if [ -n "$_uid" ] && command -v getent >/dev/null 2>&1; then
    HOME="$(getent passwd "$_uid" 2>/dev/null | cut -d: -f6 || true)"
  fi
  if [ -z "${{HOME:-}}" ] && [ -n "$_uid" ] && [ -r /etc/passwd ]; then
    HOME="$(awk -F: -v uid="$_uid" '$3 == uid {{ print $6; exit }}' /etc/passwd 2>/dev/null || true)"
  fi
  export HOME
fi
if [ -z "${{HOME:-}}" ]; then
  echo "写入 WSL 二进制失败：无法解析 WSL 用户主目录 (HOME)" >&2
  exit 1
fi
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
HUB_DIR="${{MANGOSTEEN_HUB_DIR:-$HOME/.mangosteen-hub}}"
{POSIX_MGS_DETECTION_HELPERS}
BIN="$(command -v mgs 2>/dev/null || true)"
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ] && [ -L "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -n "$BIN" ] && is_source_install "$BIN"; then
  cat >/dev/null
  echo "检测到源码仓库安装模式 (${{BIN}}，installMode=source)，已跳过覆盖二进制文件；请在源码仓库执行 git pull && bun install 更新。"
  echo "MGS_PUSH_STATUS=source"
  exit 0
fi
INSTALL_DIR="$HOME/.local/bin"
if [ -n "$BIN" ]; then
  _bin_dir="$(dirname "$BIN")"
  case "$_bin_dir" in
    /mnt/*) ;;
    *)
      if [ -w "$_bin_dir" ]; then
        INSTALL_DIR="$_bin_dir"
      fi
      ;;
  esac
fi
mkdir -p "$INSTALL_DIR"
TMP_BIN="$INSTALL_DIR/.mgs.tmp.$$"
trap 'rm -f "$TMP_BIN"' EXIT INT TERM
cat > "$TMP_BIN"
if [ ! -s "$TMP_BIN" ]; then
  echo "写入 WSL 二进制失败：接收到空文件" >&2
  exit 1
fi
chmod 755 "$TMP_BIN"
mv -f "$TMP_BIN" "$INSTALL_DIR/mgs"
trap - EXIT INT TERM
echo "已推送并更新 mgs 二进制 -> $INSTALL_DIR/mgs"
echo "MGS_PUSH_STATUS=installed"
"#
    )
}

/// Builds `wsl.exe` arguments for streaming a binary into WSL via `sh -c`.
/// Uses `--exec` (bypassing `$SHELL -c`) so Windows-to-WSL quoting never double-expands
/// shell variables like `$INSTALL_DIR` inside the script argument.
fn build_wsl_push_binary_args(clean_distro: &str, script: &str) -> Vec<String> {
    vec![
        "-d".to_string(),
        clean_distro.to_string(),
        "--exec".to_string(),
        "sh".to_string(),
        "-c".to_string(),
        script.to_string(),
    ]
}

fn resolve_wsl_push_outcome(
    success: bool,
    exit_code: Option<i32>,
    installed: bool,
    logs: Vec<String>,
    stderr_lines: &[String],
    stdin_res: Result<(), String>,
) -> Result<(Vec<String>, bool), String> {
    if !success {
        let tail = stderr_lines
            .last()
            .cloned()
            .or_else(|| stdin_res.err())
            .or_else(|| logs.last().cloned())
            .unwrap_or_else(|| format!("WSL 写入退出码 {:?}", exit_code));
        return Err(tail);
    }
    if installed {
        stdin_res?;
    }
    Ok((logs, installed))
}

/// Per-chunk stall timeout: abort/retry only if ZERO bytes arrive for 60 seconds.
const DOWNLOAD_STALL_TIMEOUT: Duration = Duration::from_secs(60);
/// Generous upper-bound total ceiling (45 minutes) so slow-but-active links are never killed at 5 minutes.
const DOWNLOAD_MAX_TOTAL_DURATION: Duration = Duration::from_secs(45 * 60);
const DOWNLOAD_MAX_RETRIES: usize = 3;

/// Parses an HTTP `Content-Range: bytes start-end/total` header into `(start, end, Option<total>)`.
pub fn parse_content_range(header_value: &str) -> Option<(u64, u64, Option<u64>)> {
    let body = header_value.trim().strip_prefix("bytes ")?.trim();
    let (range_part, total_str) = body.split_once('/')?;
    let (start_str, end_str) = range_part.trim().split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end = end_str.trim().parse::<u64>().ok()?;
    if end < start {
        return None;
    }
    let total = match total_str.trim() {
        "*" => None,
        s => Some(s.parse::<u64>().ok().filter(|n| *n > 0)?),
    };
    Some((start, end, total))
}

/// Parses total entity length from an HTTP `Content-Range: bytes start-end/total` header.
pub fn parse_content_range_total(header_value: &str) -> Option<u64> {
    parse_content_range(header_value).and_then(|(_, _, total)| total)
}

fn extract_entity_validator(headers: &reqwest::header::HeaderMap) -> Option<String> {
    headers
        .get(reqwest::header::ETAG)
        .or_else(|| headers.get(reqwest::header::LAST_MODIFIED))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Formats instantaneous or average transfer speed in human-readable units.
pub fn format_transfer_speed(bytes: u64, elapsed: Duration) -> String {
    let secs = elapsed.as_secs_f64();
    if secs <= 0.0 || bytes == 0 {
        return "0 KB/s".to_string();
    }
    let bps = bytes as f64 / secs;
    if bps >= 1_048_576.0 {
        format!("{:.1} MB/s", bps / 1_048_576.0)
    } else if bps >= 1024.0 {
        format!("{:.0} KB/s", bps / 1024.0)
    } else {
        format!("{:.0} B/s", bps)
    }
}

/// Streams a remote artifact to a temporary file using stall detection (no short 5-minute wall-clock
/// kill), automatic HTTP `Range` resume on transient mid-stream drops, and real-time speed logging.
async fn download_url_to_temp_file<F>(
    url: &str,
    artifact: &str,
    tag: &str,
    stall_timeout: Duration,
    max_total_duration: Duration,
    max_retries: usize,
    on_log: F,
) -> Result<PathBuf, String>
where
    F: Fn(&str, &str),
{
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .user_agent(format!("MangosteenDesktop/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("初始化下载客户端失败: {e}"))?;

    on_log(
        &format!("正在通过本机网络下载 {artifact} ({tag})…"),
        "stdout",
    );

    let tmp_path = std::env::temp_dir().join(format!(
        "mangosteen-{artifact}-{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&tmp_path)
        .map_err(|e| format!("创建临时下载文件失败: {e}"))?;

    let started_at = Instant::now();
    let overall_deadline = started_at + max_total_duration;
    let mut downloaded: u64 = 0;
    let mut expected_total: Option<u64> = None;
    let mut entity_validator: Option<String> = None;
    let mut attempt: usize = 0;

    loop {
        if Instant::now() >= overall_deadline {
            drop(file);
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!(
                "下载 {artifact} 总耗时超过 {} 分钟上限，已中止",
                max_total_duration.as_secs() / 60
            ));
        }

        let mut req = client.get(url);
        if downloaded > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={downloaded}-"));
            if let Some(ref validator) = entity_validator {
                req = req.header(reqwest::header::IF_RANGE, validator);
            }
        }

        let send_res = tokio::time::timeout(Duration::from_secs(30), req.send()).await;
        let mut resp = match send_res {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                if attempt < max_retries {
                    attempt += 1;
                    on_log(
                        &format!(
                            "下载 {artifact} 连接波动（{e}），2 秒后尝试第 {attempt}/{max_retries} 次断点续传…"
                        ),
                        "stderr",
                    );
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                }
                drop(file);
                let _ = std::fs::remove_file(&tmp_path);
                return Err(format!("下载 {artifact} 失败: {e}"));
            }
            Err(_) => {
                if attempt < max_retries {
                    attempt += 1;
                    on_log(
                        &format!(
                            "连接下载服务器超时，2 秒后尝试第 {attempt}/{max_retries} 次重试…"
                        ),
                        "stderr",
                    );
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                }
                drop(file);
                let _ = std::fs::remove_file(&tmp_path);
                return Err(format!(
                    "连接下载 {artifact} 超时（30 秒），请检查网络或代理设置"
                ));
            }
        };

        let status = resp.status();
        let resp_validator = extract_entity_validator(resp.headers());
        if downloaded > 0 && status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            // If we already have all bytes, complete cleanly; otherwise restart from 0.
            if expected_total.is_some_and(|t| downloaded >= t) {
                break;
            }
            downloaded = 0;
            expected_total = None;
            entity_validator = None;
            file.set_len(0)
                .and_then(|_| file.seek(SeekFrom::Start(0)))
                .map_err(|e| format!("重置临时下载文件失败: {e}"))?;
            continue;
        }
        if !status.is_success() {
            drop(file);
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("下载 {artifact} 失败 (HTTP {})", status.as_u16()));
        }

        if downloaded > 0 && status == reqwest::StatusCode::OK {
            // Origin ignored Range or If-Range detected a changed artifact; restart cleanly from 0.
            downloaded = 0;
            expected_total = resp.content_length().filter(|t| *t > 0);
            entity_validator = resp_validator;
            file.set_len(0)
                .and_then(|_| file.seek(SeekFrom::Start(0)))
                .map_err(|e| format!("重置临时下载文件失败: {e}"))?;
        } else if downloaded > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT {
            // Strictly validate Content-Range start offset, total length, and entity validator
            // so we NEVER concatenate bytes from two different artifacts or misaligned ranges.
            let parsed_range = resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_content_range);
            let range_matches = parsed_range.is_some_and(|(start, _end, total)| {
                start == downloaded
                    && match (expected_total, total) {
                        (Some(exp), Some(got)) => exp == got,
                        _ => true,
                    }
            });
            let validator_matches = match (&entity_validator, &resp_validator) {
                (Some(exp), Some(got)) => exp == got,
                _ => true,
            };
            if !range_matches || !validator_matches {
                downloaded = 0;
                expected_total = None;
                entity_validator = None;
                file.set_len(0)
                    .and_then(|_| file.seek(SeekFrom::Start(0)))
                    .map_err(|e| format!("重置临时下载文件失败: {e}"))?;
                if attempt < max_retries {
                    attempt += 1;
                    on_log(
                        &format!(
                            "续传响应的区间或文件标识与本地分片不一致，正在重新从头下载（第 {attempt}/{max_retries} 次）…"
                        ),
                        "stderr",
                    );
                    continue;
                }
                drop(file);
                let _ = std::fs::remove_file(&tmp_path);
                return Err(format!(
                    "下载 {artifact} 续传校验失败（远端文件可能已变更），请重试"
                ));
            }
            file.seek(SeekFrom::End(0))
                .map_err(|e| format!("定位续传文件偏移失败: {e}"))?;
            if expected_total.is_none() {
                expected_total = parsed_range
                    .and_then(|(_, _, total)| total)
                    .or_else(|| resp.content_length().map(|rem| downloaded + rem));
            }
            if entity_validator.is_none() {
                entity_validator = resp_validator;
            }
        } else if downloaded == 0 {
            if expected_total.is_none() {
                expected_total = resp.content_length().filter(|t| *t > 0);
            }
            if entity_validator.is_none() {
                entity_validator = resp_validator;
            }
        }

        let mut last_logged = Instant::now();
        let mut last_pct: u64 = expected_total
            .map(|t| (downloaded * 100 / t).min(100))
            .unwrap_or(0);
        let mut window_started = Instant::now();
        let mut window_bytes: u64 = 0;
        let mut need_retry_reason: Option<String> = None;

        loop {
            if Instant::now() >= overall_deadline {
                drop(file);
                let _ = std::fs::remove_file(&tmp_path);
                return Err(format!(
                    "下载 {artifact} 总耗时超过 {} 分钟上限，已中止",
                    max_total_duration.as_secs() / 60
                ));
            }

            let next_chunk = match tokio::time::timeout(stall_timeout, resp.chunk()).await {
                Ok(Ok(chunk)) => chunk,
                Ok(Err(e)) => {
                    need_retry_reason = Some(format!("传输中断（{e}）"));
                    break;
                }
                Err(_) => {
                    need_retry_reason = Some(format!(
                        "连续 {} 秒无数据传输",
                        stall_timeout.as_secs()
                    ));
                    break;
                }
            };

            let Some(chunk) = next_chunk else {
                break;
            };
            if let Err(e) = file.write_all(&chunk) {
                drop(file);
                let _ = std::fs::remove_file(&tmp_path);
                return Err(format!("写入临时下载文件失败: {e}"));
            }
            let chunk_len = chunk.len() as u64;
            downloaded += chunk_len;
            window_bytes += chunk_len;

            let should_log = if let Some(total) = expected_total {
                let pct = (downloaded * 100 / total).min(100);
                pct >= last_pct + 10 || last_logged.elapsed() >= Duration::from_secs(2)
            } else {
                last_logged.elapsed() >= Duration::from_secs(2)
            };
            if should_log {
                let speed = format_transfer_speed(window_bytes, window_started.elapsed());
                last_logged = Instant::now();
                if window_started.elapsed() >= Duration::from_secs(4) {
                    window_started = Instant::now();
                    window_bytes = 0;
                }
                if let Some(total) = expected_total {
                    let pct = (downloaded * 100 / total).min(100);
                    last_pct = pct;
                    on_log(
                        &format!(
                            "正在下载 {artifact} ({tag})：{pct}% ({:.1} / {:.1} MB · {speed})",
                            downloaded as f64 / 1_048_576.0,
                            total as f64 / 1_048_576.0
                        ),
                        "stdout",
                    );
                } else {
                    on_log(
                        &format!(
                            "正在下载 {artifact} ({tag})：已下载 {:.1} MB ({speed})…",
                            downloaded as f64 / 1_048_576.0
                        ),
                        "stdout",
                    );
                }
            }
        }

        if let Some(reason) = need_retry_reason {
            let _ = file.flush();
            if attempt < max_retries {
                attempt += 1;
                on_log(
                    &format!(
                        "下载 {artifact} {reason}，正在从 {:.1} MB 处第 {attempt}/{max_retries} 次断点续传…",
                        downloaded as f64 / 1_048_576.0
                    ),
                    "stderr",
                );
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }
            drop(file);
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!(
                "下载 {artifact} 失败（{reason}，已重试 {max_retries} 次），请检查网络或代理后重试"
            ));
        }

        if let Some(total) = expected_total {
            if downloaded < total {
                let _ = file.flush();
                if attempt < max_retries {
                    attempt += 1;
                    on_log(
                        &format!(
                            "下载 {artifact} 提前结束（已收 {:.1} / {:.1} MB），正在第 {attempt}/{max_retries} 次断点续传…",
                            downloaded as f64 / 1_048_576.0,
                            total as f64 / 1_048_576.0
                        ),
                        "stderr",
                    );
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                }
                drop(file);
                let _ = std::fs::remove_file(&tmp_path);
                return Err(format!(
                    "下载 {artifact} 不完整（{downloaded}/{total} 字节），请重试"
                ));
            }
        }

        break;
    }

    if let Err(e) = file.flush() {
        drop(file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("落盘临时下载文件失败: {e}"));
    }
    if downloaded == 0 {
        drop(file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("下载 {artifact} 失败：文件为空"));
    }
    let avg_speed = format_transfer_speed(downloaded, started_at.elapsed());
    on_log(
        &format!(
            "下载完成：{artifact} ({:.1} MB · 平均 {avg_speed})",
            downloaded as f64 / 1_048_576.0
        ),
        "stdout",
    );
    Ok(tmp_path)
}

async fn download_hub_binary_on_host(
    app: &AppHandle,
    profile_id: Option<&str>,
    url: &str,
    artifact: &str,
    tag: &str,
) -> Result<PathBuf, String> {
    download_url_to_temp_file(
        url,
        artifact,
        tag,
        DOWNLOAD_STALL_TIMEOUT,
        DOWNLOAD_MAX_TOTAL_DURATION,
        DOWNLOAD_MAX_RETRIES,
        |line, stream| emit_log_for(app, profile_id, line, stream),
    )
    .await
}

fn push_binary_into_wsl(
    app: &AppHandle,
    profile_id: Option<&str>,
    distro: &str,
    local_bin_path: &Path,
) -> Result<(Vec<String>, bool), String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let script = build_wsl_stdin_binary_install_script();
    let mut cmd = Command::new("wsl.exe");
    configure_hidden(&mut cmd);
    cmd.args(build_wsl_push_binary_args(&clean_distro, &script))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 wsl.exe 推送二进制: {e}"))?;

    let src_path = local_bin_path.to_path_buf();
    let stdin_handle = child.stdin.take().map(|mut stdin_pipe| {
        std::thread::spawn(move || -> Result<(), String> {
            let mut f = std::fs::File::open(&src_path)
                .map_err(|e| format!("打开已下载二进制失败: {e}"))?;
            std::io::copy(&mut f, &mut stdin_pipe)
                .map_err(|e| format!("向 WSL 传输二进制失败: {e}"))?;
            let _ = stdin_pipe.flush();
            Ok(())
        })
    });

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let app_err = app.clone();
    let pid_err = profile_id.map(str::to_string);
    let stderr_handle = std::thread::spawn(move || {
        let mut lines = Vec::new();
        if let Some(stream) = stderr {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                let clean = line.trim_end().to_string();
                if !clean.is_empty() {
                    emit_log_for(&app_err, pid_err.as_deref(), &clean, "stderr");
                    lines.push(clean);
                }
            }
        }
        lines
    });
    let app_out = app.clone();
    let pid_out = profile_id.map(str::to_string);
    let stdout_handle = std::thread::spawn(move || {
        let mut lines = Vec::new();
        let mut installed = false;
        if let Some(stream) = stdout {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                let clean = line.trim_end().to_string();
                if clean.is_empty() {
                    continue;
                }
                if clean == "MGS_PUSH_STATUS=installed" {
                    installed = true;
                    continue;
                }
                if clean == "MGS_PUSH_STATUS=source" {
                    continue;
                }
                emit_log_for(&app_out, pid_out.as_deref(), &clean, "stdout");
                lines.push(clean);
            }
        }
        (lines, installed)
    });

    let deadline = Instant::now() + Duration::from_secs(120);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("向 WSL 推送 mgs 二进制超时（120 秒）".to_string());
                }
                std::thread::sleep(Duration::from_millis(80));
            }
            Err(e) => return Err(format!("等待 WSL 写入进程失败: {e}")),
        }
    };

    let (mut logs, installed) = stdout_handle.join().unwrap_or_default();
    let stderr_lines = stderr_handle.join().unwrap_or_default();
    let stdin_res = match stdin_handle {
        Some(h) => h
            .join()
            .unwrap_or_else(|_| Err("向 WSL 传输二进制线程异常".to_string())),
        None => Ok(()),
    };
    logs.extend(stderr_lines.iter().cloned());

    resolve_wsl_push_outcome(
        status.success(),
        status.code(),
        installed,
        logs,
        &stderr_lines,
        stdin_res,
    )
}

/// Runs install, legacy-node migration, or upgrade inside a WSL2 distro.
/// Offline-safe when target `mgs` is already up-to-date and `force_upgrade` is false.
/// When downloading a new binary is needed, downloads it on the Windows host (inheriting
/// Windows system proxy + reporting live download progress) and pushes it directly into WSL.
pub async fn provision_or_migrate_wsl_runtime(
    app: &AppHandle,
    profile_id: Option<&str>,
    distro: &str,
    options: &HubBootstrapOptions,
    allow_remote_download: bool,
) -> Result<ProvisionResult, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    emit_log_for(
        app,
        profile_id,
        &format!("正在 WSL2 发行版「{clean_distro}」中检查 Mangosteen Runtime 环境…"),
        "stdout",
    );

    let d_probe = clean_distro.clone();
    let mgs_state = tauri::async_runtime::spawn_blocking(move || probe_wsl_mgs_state(&d_probe))
        .await
        .map_err(|e| format!("探测 WSL mgs 状态异常: {e}"))??;

    let repo = release_repo();
    let installer = if should_fetch_installer_for_target(
        mgs_state,
        options.force_upgrade,
        allow_remote_download,
    ) {
        emit_log_for(
            app,
            profile_id,
            "检测到 mgs 缺失或需升级，正在查询最新 Hub 安装包…",
            "stdout",
        );
        match resolve_latest_hub_installer(&repo).await {
            Ok(rel) => Some(rel),
            Err(err) => {
                if options.force_upgrade || matches!(mgs_state, TargetMgsState::Missing | TargetMgsState::Outdated) {
                    return Err(format!("无法获取最新 Hub 安装包：{err}；请检查网络或 GitHub 访问后重试"));
                }
                None
            }
        }
    } else {
        None
    };

    let mut pre_logs: Vec<String> = Vec::new();
    let mut pre_upgraded_binary = false;
    let mut effective_options = options.clone();
    let mut script_installer = installer.as_ref();

    if let Some(rel) = installer.as_ref() {
        if mgs_state != TargetMgsState::SourceInstall {
            let d_arch = clean_distro.clone();
            let arch_res = tauri::async_runtime::spawn_blocking(move || probe_wsl_arch(&d_arch))
                .await
                .ok()
                .and_then(Result::ok);
            if let Some((artifact, bin_url)) = arch_res
                .as_deref()
                .and_then(|arch| rel.linux_binary_url_for_arch(arch))
            {
                let tmp_bin = download_hub_binary_on_host(
                    app,
                    profile_id,
                    bin_url,
                    artifact,
                    &rel.tag_name,
                )
                .await?;
                if let Some(manifest_url) = rel.manifest_url.as_deref() {
                    emit_log_for(
                        app,
                        profile_id,
                        &format!("正在校验 {artifact} 的 SHA-256 摘要…"),
                        "stdout",
                    );
                    if let Err(err) =
                        verify_downloaded_binary_sha256(manifest_url, artifact, &tmp_bin).await
                    {
                        let _ = std::fs::remove_file(&tmp_bin);
                        return Err(err);
                    }
                }
                emit_log_for(app, profile_id, "正在将二进制推送至 WSL2…", "stdout");
                let app_push = app.clone();
                let pid_push = profile_id.map(str::to_string);
                let distro_push = clean_distro.clone();
                let tmp_bin_for_push = tmp_bin.clone();
                let push_res = tauri::async_runtime::spawn_blocking(move || {
                    push_binary_into_wsl(&app_push, pid_push.as_deref(), &distro_push, &tmp_bin_for_push)
                })
                .await
                .map_err(|e| format!("向 WSL 推送二进制任务异常: {e}"));
                let _ = std::fs::remove_file(&tmp_bin);

                let (push_logs, installed) = push_res??;
                pre_logs.extend(push_logs);
                pre_upgraded_binary = installed;
                effective_options.force_upgrade = false;
                script_installer = None;
            }
        }
    }

    let script = build_hub_bootstrap_script_inner(
        &effective_options,
        &repo,
        script_installer,
        pre_upgraded_binary,
        false,
    )?;
    let app_clone = app.clone();
    let pid_owned = profile_id.map(str::to_string);
    let distro_owned = clean_distro.clone();
    let (mut logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["-d", &distro_owned, "--exec", "sh", "-s"]);
        run_command_streaming_for(&app_clone, pid_owned.as_deref(), cmd, Some(script))
    })
    .await
    .map_err(|e| format!("WSL2 Runtime 迁移/升级任务异常: {e}"))??;
    pre_logs.append(&mut logs);

    let fallback_url = format!("http://127.0.0.1:{}", options.port);
    let resolved_url = parsed
        .as_ref()
        .and_then(|p| p.url.clone())
        .unwrap_or(fallback_url);
    let version = wait_for_hub_health(&resolved_url, Duration::from_secs(15)).await;
    Ok(provision_result_from_bootstrap(
        resolved_url,
        version,
        pre_logs,
        parsed,
    ))
}

/// Runs install, legacy-node migration, or upgrade on a remote SSH host.
/// Offline-safe when target `mgs` is already up-to-date and `force_upgrade` is false.
pub async fn provision_or_migrate_ssh_runtime(
    app: &AppHandle,
    profile_id: Option<&str>,
    ssh_target: &str,
    options: &HubBootstrapOptions,
    use_tunnel: bool,
    allow_remote_download: bool,
) -> Result<ProvisionResult, String> {
    let clean_target = validate_ssh_target(ssh_target)?;
    emit_log_for(
        app,
        profile_id,
        &format!(
            "正在通过 SSH 连接 {clean_target} 检查并配置 Mangosteen Runtime（目标端口 {}）…",
            options.port
        ),
        "stdout",
    );

    let t_probe = clean_target.clone();
    let mgs_state = tauri::async_runtime::spawn_blocking(move || probe_ssh_mgs_state(&t_probe))
        .await
        .map_err(|e| format!("探测远端 SSH mgs 状态异常: {e}"))??;

    let repo = release_repo();
    let installer = if should_fetch_installer_for_target(
        mgs_state,
        options.force_upgrade,
        allow_remote_download,
    ) {
        emit_log_for(
            app,
            profile_id,
            "检测到远端 mgs 缺失或需升级，正在查询最新 Hub 安装包…",
            "stdout",
        );
        match resolve_latest_hub_installer(&repo).await {
            Ok(rel) => Some(rel),
            Err(err) => {
                if options.force_upgrade || matches!(mgs_state, TargetMgsState::Missing | TargetMgsState::Outdated) {
                    return Err(format!("无法获取最新 Hub 安装包：{err}；请检查网络或 GitHub 访问后重试"));
                }
                None
            }
        }
    } else {
        None
    };

    let script = build_hub_bootstrap_script(options, &repo, installer.as_ref())?;
    let app_clone = app.clone();
    let pid_owned = profile_id.map(str::to_string);
    let target_owned = clean_target.clone();
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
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
        run_command_streaming_for(&app_clone, pid_owned.as_deref(), cmd, Some(script))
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
    app: &AppHandle,
    profile_id: Option<&str>,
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
    let app_clone = app.clone();
    let pid_owned = profile_id.map(str::to_string);
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["-d", &clean_distro, "--exec", "sh", "-s"]);
        run_command_streaming_with_redaction_for(
            &app_clone,
            pid_owned.as_deref(),
            cmd,
            Some(script),
            secrets,
        )
    })
    .await
    .map_err(|e| format!("WSL 手机共享配置任务异常: {e}"))??;
    Ok((logs, parsed.and_then(|p| p.export_status)))
}

pub async fn run_mobile_export_on_ssh(
    app: &AppHandle,
    profile_id: Option<&str>,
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
    let app_clone = app.clone();
    let pid_owned = profile_id.map(str::to_string);
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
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
        run_command_streaming_with_redaction_for(
            &app_clone,
            pid_owned.as_deref(),
            cmd,
            Some(script),
            secrets,
        )
    })
    .await
    .map_err(|e| format!("SSH 手机共享配置任务异常: {e}"))??;
    Ok((logs, parsed.and_then(|p| p.export_status)))
}

pub async fn run_mobile_export_local(
    app: &AppHandle,
    profile_id: Option<&str>,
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
        let app_clone = app.clone();
        let pid_owned = profile_id.map(str::to_string);
        let (logs, status_val) = tauri::async_runtime::spawn_blocking(move || {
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
                    let (l, _) = run_command_streaming_with_redaction_for(
                        &app_clone,
                        pid_owned.as_deref(),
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
                let (l, _) = run_command_streaming_with_redaction_for(
                    &app_clone,
                    pid_owned.as_deref(),
                    en,
                    None,
                    secrets.clone(),
                )?;
                all_logs.extend(l);
            } else {
                let mut dis = Command::new(&bin);
                configure_hidden(&mut dis);
                dis.args(["node", "export", "disable"]);
                let (l, _) = run_command_streaming_with_redaction_for(
                    &app_clone,
                    pid_owned.as_deref(),
                    dis,
                    None,
                    secrets.clone(),
                )?;
                all_logs.extend(l);
            }
            let mut st = Command::new(&bin);
            configure_hidden(&mut st);
            st.args(["node", "export", "status", "--json"]).stdin(Stdio::null());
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
    let app_clone = app.clone();
    let pid_owned = profile_id.map(str::to_string);
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("sh");
        cmd.arg("-s");
        run_command_streaming_with_redaction_for(
            &app_clone,
            pid_owned.as_deref(),
            cmd,
            Some(script),
            secrets,
        )
    })
    .await
    .map_err(|e| format!("本机手机共享配置任务异常: {e}"))??;
    Ok((logs, parsed.and_then(|p| p.export_status)))
}

pub async fn provision_local_mac_hub(app: &AppHandle, port: u16) -> Result<ProvisionResult, String> {
    let target_url = format!("http://127.0.0.1:{port}");
    if let Some(version) = probe_hub_health(&target_url).await {
        emit_log(app, &format!("检测到本机 Hub 已就绪 (v{version})"), "stdout");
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
    let res = provision_or_upgrade_local_runtime(app, None, &opts, true).await?;
    if res.version.is_none() {
        return Err(format!(
            "本机 Hub 启动后健康检查超时（{}/api/health 不可达），请检查部署日志或端口占用",
            res.url
        ));
    }
    Ok(res)
}

pub async fn provision_wsl_hub(
    app: &AppHandle,
    distro: &str,
    port: u16,
    allow_remote_download: bool,
) -> Result<ProvisionResult, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let target_url = format!("http://127.0.0.1:{port}");

    // M1: First probe & wake offline — never query GitHub releases if WSL Hub is already reachable or `mgs` is up-to-date.
    let (probe, _cli, _err) = wake_wsl_and_probe(&clean_distro, &target_url, None, false).await;
    if probe.reachable {
        let version = probe.hub_version.unwrap_or_else(|| "unknown".to_string());
        emit_log(
            app,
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
    let res = provision_or_migrate_wsl_runtime(app, None, &clean_distro, &opts, allow_remote_download)
        .await?;
    if res.version.is_none() {
        return Err(format!(
            "WSL2「{clean_distro}」启动完成，但 {}/api/health 仍无法访问，请检查 WSL2 systemd 与 localhost 端口转发",
            res.url
        ));
    }
    Ok(res)
}

pub async fn provision_ssh_hub(
    app: &AppHandle,
    ssh_target: &str,
    remote_port: u16,
    use_tunnel: bool,
) -> Result<ProvisionResult, String> {
    let bind_host = if use_tunnel { "127.0.0.1" } else { "0.0.0.0" };
    let opts = HubBootstrapOptions::simple(bind_host, remote_port);
    provision_or_migrate_ssh_runtime(app, None, ssh_target, &opts, use_tunnel, true).await
}

pub async fn provision_wsl_node(
    app: &AppHandle,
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
        app,
        &format!("正在 WSL2「{clean_distro}」中配置节点共享/接入 {clean_id}..."),
        "stdout",
    );

    let d_probe = clean_distro.clone();
    let mgs_state = tauri::async_runtime::spawn_blocking(move || probe_wsl_mgs_state(&d_probe))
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
    let app_clone = app.clone();
    let distro_owned = clean_distro.clone();
    let secrets = vec![clean_token];
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["-d", &distro_owned, "--exec", "sh", "-s"]);
        run_command_streaming_with_redaction(&app_clone, cmd, Some(script), secrets)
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
    app: &AppHandle,
    ssh_target: &str,
    hub_url: &str,
    node_id: &str,
    token: &str,
    allow_insecure_lan: bool,
) -> Result<ProvisionResult, String> {
    let clean_target = validate_ssh_target(ssh_target)?;
    if is_loopback_hub_url(hub_url) {
        return Err("远端 SSH 节点无法回连回环地址（127.0.0.1 / localhost），请填写主控 Hub 的局域网或 Tailscale 可达地址".to_string());
    }
    let clean_id = validate_node_identifier(node_id, "节点 ID")?;
    let clean_token = validate_node_identifier(token, "节点 Token")?;
    emit_log(
        app,
        &format!("正在通过 SSH ({clean_target}) 配置节点共享/接入 {clean_id}..."),
        "stdout",
    );

    let t_probe = clean_target.clone();
    let mgs_state = tauri::async_runtime::spawn_blocking(move || probe_ssh_mgs_state(&t_probe))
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
    let app_clone = app.clone();
    let target_owned = clean_target.clone();
    let secrets = vec![clean_token];
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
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
        run_command_streaming_with_redaction(&app_clone, cmd, Some(script), secrets)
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
    app: &AppHandle,
    hub_url: &str,
    node_id: &str,
    token: &str,
    allow_insecure_lan: bool,
) -> Result<ProvisionResult, String> {
    if cfg!(target_os = "windows") {
        return Err("Windows 本机请使用 WSL2 节点接入".to_string());
    }
    if is_loopback_hub_url(hub_url) {
        return Err("本机作为远端执行节点接入时，请填写主控 Hub 的局域网或 Tailscale 可达地址（不能使用 127.0.0.1 / localhost）".to_string());
    }
    let clean_id = validate_node_identifier(node_id, "节点 ID")?;
    let clean_token = validate_node_identifier(token, "节点 Token")?;
    emit_log(
        app,
        &format!("正在将本机配置为节点共享/接入 {clean_id} -> {hub_url}..."),
        "stdout",
    );

    let repo = release_repo();
    let mgs_state = tauri::async_runtime::spawn_blocking(probe_local_mgs_state)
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
    let app_clone = app.clone();
    let secrets = vec![clean_token];
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("sh");
        cmd.arg("-s");
        run_command_streaming_with_redaction(&app_clone, cmd, Some(script), secrets)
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

// ---------- M3 §2: Per-Profile SshTunnelManager (serialized per profile, concurrent across profiles) ----------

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
    fn slot_for(&self, profile_id: &str) -> Arc<Mutex<Option<ActiveTunnel>>> {
        let mut map = self.slots.lock().unwrap();
        map.entry(profile_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(None)))
            .clone()
    }

    /// Stops and removes ONLY the tunnel belonging to `profile_id`.
    /// Never affects any other profile's active tunnel.
    pub fn stop_profile(&self, profile_id: &str) {
        let slot = {
            let map = self.slots.lock().unwrap();
            map.get(profile_id).cloned()
        };
        if let Some(slot) = slot {
            let mut guard = slot.lock().unwrap();
            if let Some(mut active) = guard.take() {
                active.terminate();
            }
        }
    }

    /// Stops all tunnels created by this application (called on app exit).
    pub fn stop_all(&self) {
        let slots: Vec<Arc<Mutex<Option<ActiveTunnel>>>> = {
            let mut map = self.slots.lock().unwrap();
            map.drain().map(|(_, v)| v).collect()
        };
        for slot in slots {
            let mut guard = slot.lock().unwrap();
            if let Some(mut active) = guard.take() {
                active.terminate();
            }
        }
    }

    /// Returns the currently active tunnel loopback URL for `profile_id` if alive.
    pub fn active_url(&self, profile_id: &str) -> Option<String> {
        let slot = {
            let map = self.slots.lock().unwrap();
            map.get(profile_id).cloned()
        }?;
        let mut guard = slot.lock().unwrap();
        if let Some(active) = guard.as_mut() {
            if matches!(active.child.try_wait(), Ok(None)) {
                return Some(format!("http://127.0.0.1:{}", active.local_port));
            }
        }
        if let Some(mut dead) = guard.take() {
            dead.terminate();
        }
        None
    }

    pub fn active_profile_ids(&self) -> Vec<String> {
        let entries: Vec<(String, Arc<Mutex<Option<ActiveTunnel>>>)> = {
            let map = self.slots.lock().unwrap();
            map.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
        };
        let mut out = Vec::new();
        for (pid, slot) in entries {
            let mut guard = slot.lock().unwrap();
            if let Some(active) = guard.as_mut() {
                if matches!(active.child.try_wait(), Ok(None)) {
                    out.push(pid);
                }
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
        let mut guard = slot.lock().unwrap();

        if let Some(active) = guard.as_mut() {
            if active.ssh_target == clean_target
                && active.remote_port == remote_port
                && matches!(active.child.try_wait(), Ok(None))
            {
                return Ok(format!("http://127.0.0.1:{}", active.local_port));
            }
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

    /// Test helper: injects a dummy child handle to verify per-profile concurrency and isolation.
    #[cfg(test)]
    fn insert_test_tunnel(
        &self,
        profile_id: &str,
        ssh_target: &str,
        remote_port: u16,
        local_port: u16,
        child: Child,
    ) {
        let slot = self.slot_for(profile_id);
        let mut guard = slot.lock().unwrap();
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
            }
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
            }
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
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_ssh_targets_and_blocks_option_injection() {
        assert_eq!(
            validate_ssh_target("tsien@192.168.1.116").unwrap(),
            "tsien@192.168.1.116"
        );
        assert_eq!(validate_ssh_target("my-dev-box").unwrap(), "my-dev-box");
        assert!(validate_ssh_target("").is_err());
        assert!(validate_ssh_target("-oProxyCommand=evil").is_err());
        assert!(validate_ssh_target("host; rm -rf /").is_err());
        assert!(validate_ssh_target("host $(whoami)").is_err());
    }

    #[test]
    fn detects_loopback_hub_urls_strictly() {
        assert!(is_loopback_hub_url("http://127.0.0.1:4318"));
        assert!(is_loopback_hub_url("http://127.0.0.2:4318"));
        assert!(is_loopback_hub_url("http://localhost:4318"));
        assert!(is_loopback_hub_url("http://p-abc123.localhost:43180"));
        assert!(is_loopback_hub_url("http://[::1]:4318"));
        assert!(is_loopback_hub_url("http://0.0.0.0:4318"));
        assert!(!is_loopback_hub_url("http://127.evil.com:4318"));
        assert!(!is_loopback_hub_url("http://localhost.evil.com:4318"));
        assert!(!is_loopback_hub_url("http://.localhost:4318"));
        assert!(!is_loopback_hub_url("http://192.168.1.116:4318"));
        assert!(!is_loopback_hub_url("https://hub.example.com"));
    }

    #[test]
    fn parses_ssh_config_hosts_ignoring_wildcards_and_comments() {
        let sample = r#"
# Dev servers
Host tsien-server prod-box # inline comment
  HostName 192.168.1.116
  User tsien

Host *.internal !bastion
  User ops

Host dev_mac
  HostName 10.0.0.5
"#;
        assert_eq!(
            parse_ssh_config_hosts(sample),
            vec!["tsien-server", "prod-box", "dev_mac"]
        );
    }

    #[test]
    fn quotes_shell_arguments_safely() {
        assert_eq!(shell_single_quote("127.0.0.1"), "'127.0.0.1'");
        assert_eq!(shell_single_quote("it's"), "'it'\"'\"'s'");
    }

    #[test]
    fn offline_installer_guard_never_fetches_when_mgs_installed_or_connect_only() {
        assert!(!should_fetch_remote_installer(true, true));
        assert!(!should_fetch_remote_installer(true, false));
        assert!(!should_fetch_remote_installer(false, false));
        assert!(should_fetch_remote_installer(false, true));
    }

    #[test]
    fn parses_cli_status_json_and_cross_checks_wrong_distro_or_port_collision() {
        let raw = "welcome banner\n{\"running\":true,\"url\":\"http://127.0.0.1:4318\",\"runtimeId\":\"11111111-1111-4111-8111-111111111111\",\"capabilities\":[\"scope-local\"],\"version\":\"7.2.0\",\"pid\":912}\n";
        let cli = parse_cli_status_json(raw).unwrap();
        assert!(cli.running);
        assert_eq!(
            cli.runtime_id.as_deref(),
            Some("11111111-1111-4111-8111-111111111111")
        );
        assert_eq!(cli.capabilities, vec!["scope-local"]);
        assert_eq!(cli.pid, Some(912));

        // Exact match succeeds.
        assert_eq!(
            cross_check_runtime_identity(
                Some(&cli),
                4318,
                Some("11111111-1111-4111-8111-111111111111")
            )
            .unwrap()
            .as_deref(),
            Some("11111111-1111-4111-8111-111111111111")
        );

        // Wrong distro / mismatched runtimeId fails immediately!
        let mismatch = cross_check_runtime_identity(
            Some(&cli),
            4318,
            Some("22222222-2222-4222-8222-222222222222"),
        );
        assert!(mismatch.is_err());
        assert!(mismatch.unwrap_err().contains("身份交叉核验失败"));

        // Same host different port mismatch fails immediately!
        let wrong_port = cross_check_runtime_identity(
            Some(&cli),
            4319,
            Some("11111111-1111-4111-8111-111111111111"),
        );
        assert!(wrong_port.is_err());
        assert!(wrong_port.unwrap_err().contains("4319"));

        // Uninitialized runtime returns runtimeId: null cleanly (both legacy `reason` and CLI `runtimeIdError`).
        let uninit = parse_cli_status_json(r#"{"running":false,"runtimeId":null,"reason":"not_initialized"}"#).unwrap();
        assert!(!uninit.running);
        assert_eq!(uninit.runtime_id, None);
        assert_eq!(uninit.raw_error.as_deref(), Some("not_initialized"));

        // Real pretty-printed multi-line `mgs status --json` output after SSH/WSL login banner
        // with nested `info.{pid,version,url}` and `runtimeIdError`.
        let pretty_running = "Last login: Mon Dec 29 10:00:00\n{\n  \"running\": true,\n  \"info\": {\n    \"pid\": 4242,\n    \"port\": 4318,\n    \"hostname\": \"127.0.0.1\",\n    \"url\": \"http://127.0.0.1:4318\",\n    \"startedAt\": 1700000000000,\n    \"version\": \"1.1.0\"\n  },\n  \"projectsCount\": 1,\n  \"activeProjectId\": \"demo\",\n  \"url\": \"http://127.0.0.1:4318\",\n  \"runtimeId\": \"11111111-1111-4111-8111-111111111111\",\n  \"capabilities\": [\n    \"runtime-id\",\n    \"attached-runtime\",\n    \"scope-local\"\n  ],\n  \"service\": null\n}\n";
        let parsed_pretty = parse_cli_status_json(pretty_running).unwrap();
        assert!(parsed_pretty.running);
        assert_eq!(parsed_pretty.url.as_deref(), Some("http://127.0.0.1:4318"));
        assert_eq!(
            parsed_pretty.runtime_id.as_deref(),
            Some("11111111-1111-4111-8111-111111111111")
        );
        assert_eq!(
            parsed_pretty.capabilities,
            vec!["runtime-id", "attached-runtime", "scope-local"]
        );
        assert_eq!(parsed_pretty.version.as_deref(), Some("1.1.0"));
        assert_eq!(parsed_pretty.pid, Some(4242));

        let pretty_uninit = "banner line\n{\n  \"running\": false,\n  \"info\": null,\n  \"url\": null,\n  \"runtimeId\": null,\n  \"runtimeIdError\": \"Runtime 身份尚未初始化\",\n  \"capabilities\": []\n}\n";
        let parsed_uninit = parse_cli_status_json(pretty_uninit).unwrap();
        assert!(!parsed_uninit.running);
        assert_eq!(parsed_uninit.runtime_id, None);
        assert_eq!(parsed_uninit.raw_error.as_deref(), Some("Runtime 身份尚未初始化"));
    }

    #[test]
    fn builds_and_parses_windows_schtasks_keepalive_commands_safely() {
        let args = build_schtasks_create_args("Ubuntu-22.04", "/home/tsien/.local/bin/mgs").unwrap();
        assert_eq!(args[0], "/Create");
        assert!(args.contains(&"ONLOGON".to_string()));
        assert!(args.contains(&"LIMITED".to_string()));
        let tr = args.last().unwrap();
        assert_eq!(
            tr,
            "conhost.exe --headless wsl.exe -d Ubuntu-22.04 --exec /home/tsien/.local/bin/mgs service hold"
        );
        assert!(!tr.contains(".wslconfig"));

        // Reject relative/unsafe mgs paths and malicious distro names.
        assert!(build_schtasks_create_args("Ubuntu", "mgs").is_err());
        assert!(build_schtasks_create_args("Ubuntu", "/home/tsien/../bin/mgs").is_err());
        assert!(build_schtasks_create_args("Ubuntu;calc", "/usr/bin/mgs").is_err());

        let del = build_schtasks_delete_args("Ubuntu-22.04").unwrap();
        assert_eq!(del[0], "/Delete");
        assert_eq!(del[2], wsl_keepalive_task_name("Ubuntu-22.04").unwrap());

        let sample_query = "HostName: WIN-DEV\nTaskName: \\MangosteenWslKeepalive-Ubuntu-22_04-123456\nStatus: Running\n";
        let (reg, active, status) = parse_schtasks_query_output(sample_query);
        assert!(reg);
        assert!(active);
        assert_eq!(status.as_deref(), Some("Running"));

        let sample_zh = "主机名: WIN-DEV\n任务名: \\MangosteenWslKeepalive-Ubuntu\n状态: 就绪\n";
        let (reg2, active2, status2) = parse_schtasks_query_output(sample_zh);
        assert!(reg2);
        assert!(!active2);
        assert_eq!(status2.as_deref(), Some("就绪"));
    }

    #[test]
    fn per_profile_ssh_tunnel_manager_supports_concurrent_profiles_and_isolated_stop() {
        #[cfg(unix)]
        {
            let mgr = SshTunnelManager::default();
            let c1 = Command::new("sleep").arg("30").spawn().unwrap();
            let c2 = Command::new("sleep").arg("30").spawn().unwrap();
            let c_probe = Command::new("sleep").arg("30").spawn().unwrap();

            mgr.insert_test_tunnel("hub-ubuntu-4318", "tsien@192.168.1.116", 4318, 51001, c1);
            mgr.insert_test_tunnel("hub-ubuntu-4319", "tsien@192.168.1.116", 4319, 51002, c2);
            mgr.insert_test_tunnel("probe:inactive", "tsien@10.0.0.9", 4318, 51003, c_probe);

            // Dual targets on same host different ports stay concurrently active!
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

            // Stopping an inactive/test tunnel NEVER kills either active tunnel!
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

            // Stopping one profile leaves the other intact.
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

    #[test]
    fn classifies_ssh_tunnel_errors_with_distinct_actionable_diagnostics() {
        let key_err = classify_ssh_tunnel_error("Permission denied (publickey).", "ubuntu", 4318);
        assert!(key_err.contains("密钥认证失败"));

        let port_err = classify_ssh_tunnel_error("bind: Address already in use", "ubuntu", 4318);
        assert!(port_err.contains("端口被占用"));

        let net_err = classify_ssh_tunnel_error("ssh: connect to host ubuntu: Connection refused", "ubuntu", 4318);
        assert!(net_err.contains("离线或网络不可达"));
    }

    #[test]
    fn selects_latest_non_desktop_hub_release_installer() {
        let releases = vec![
            serde_json::json!({
                "draft": false,
                "tag_name": "desktop-v0.3.0",
                "assets": [{ "name": "Mangosteen.msi", "browser_download_url": "https://example.com/desktop.msi" }]
            }),
            serde_json::json!({
                "draft": true,
                "tag_name": "hub-v7.2.0",
                "assets": [{ "name": "install.sh", "browser_download_url": "https://example.com/draft/install.sh" }]
            }),
            serde_json::json!({
                "draft": false,
                "tag_name": "hub-v7.1.0",
                "assets": [
                    { "name": "install.sh", "browser_download_url": "https://example.com/hub-v7.1.0/install.sh" },
                    { "name": "mgs-linux-x64", "browser_download_url": "https://example.com/hub-v7.1.0/mgs-linux-x64" },
                    { "name": "mgs-linux-arm64", "browser_download_url": "https://example.com/hub-v7.1.0/mgs-linux-arm64" }
                ]
            }),
        ];
        let picked = select_latest_hub_release_installer(&releases).unwrap();
        assert_eq!(picked.tag_name, "hub-v7.1.0");
        assert_eq!(
            picked.install_script_url,
            "https://example.com/hub-v7.1.0/install.sh"
        );
        assert_eq!(
            picked.linux_binary_url_for_arch("x86_64"),
            Some(("mgs-linux-x64", "https://example.com/hub-v7.1.0/mgs-linux-x64"))
        );
        assert_eq!(
            picked.linux_binary_url_for_arch("aarch64"),
            Some(("mgs-linux-arm64", "https://example.com/hub-v7.1.0/mgs-linux-arm64"))
        );
        assert_eq!(picked.linux_binary_url_for_arch("riscv64"), None);
    }

    #[test]
    fn compares_desktop_semver_correctly() {
        assert_eq!(
            compare_semver("desktop-v0.3.0", "0.2.0"),
            std::cmp::Ordering::Greater
        );
        assert_eq!(compare_semver("0.2.0", "0.2.0"), std::cmp::Ordering::Equal);
        assert_eq!(compare_semver("0.1.9", "0.2.0"), std::cmp::Ordering::Less);
    }

    #[test]
    fn builds_hub_and_node_bootstrap_scripts_safely_without_raw_url_interpolation() {
        let installer = ResolvedHubReleaseInstaller {
            tag_name: "hub-v7.1.0".into(),
            install_script_url:
                "https://github.com/tsien-dev/mangosteen/releases/download/hub-v7.1.0/install.sh"
                    .into(),
            manifest_url: None,
            linux_x64_url: None,
            linux_arm64_url: None,
            windows_x64_url: None,
        };
        let hub_opts = HubBootstrapOptions::simple("127.0.0.1", 4318);
        let hub_script =
            build_hub_bootstrap_script(&hub_opts, "tsien-dev/mangosteen", Some(&installer))
                .unwrap();
        assert!(hub_script.contains("service install --host '127.0.0.1' --port 4318"));
        assert!(hub_script.contains("--version 'hub-v7.1.0'"));
        assert!(hub_script.contains("--connect-timeout 15 --speed-limit 1024 --speed-time 60"));
        assert!(hub_script.contains("--dns-timeout=15 --connect-timeout=15 --read-timeout=60 --tries=3"));
        assert!(!hub_script.contains("--max-time 240"));

        let tricky_url = "http://192.168.1.116:4318/$(whoami)\"`id`";
        let node_script = build_node_bootstrap_script(
            tricky_url,
            "wsl-1",
            "tok_abc",
            false,
            "tsien-dev/mangosteen",
            Some(&installer),
        );
        assert!(node_script.contains("--version 'hub-v7.1.0'"));
        assert!(node_script.contains("node export enable"));
        assert!(node_script.contains("node install"));
        assert!(!node_script.contains("node service install"));
        assert!(!node_script.contains(&format!("\"\\\"{tricky_url}\\\"\"")));
        let expected_json_arg = shell_single_quote(&serde_json::to_string(tricky_url).unwrap());
        assert!(node_script.contains(&expected_json_arg));

        #[cfg(unix)]
        {
            for script in [&hub_script, &node_script] {
                let mut child = Command::new("sh")
                    .arg("-n")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .unwrap();
                child
                    .stdin
                    .take()
                    .unwrap()
                    .write_all(script.as_bytes())
                    .unwrap();
                let out = child.wait_with_output().unwrap();
                assert!(
                    out.status.success(),
                    "POSIX sh -n failed: {}",
                    String::from_utf8_lossy(&out.stderr)
                );
            }
        }
    }

    #[test]
    fn validates_ports_hosts_ssh_forward_installer_policy_and_redaction() {
        assert!(validate_port(0, "端口").is_err());
        assert_eq!(validate_port(4318, "端口").unwrap(), 4318);

        assert_eq!(
            validate_bind_or_remote_host("127.0.0.1", "host").unwrap(),
            "127.0.0.1"
        );
        assert_eq!(
            validate_bind_or_remote_host("10.10.0.2", "host").unwrap(),
            "10.10.0.2"
        );
        assert!(validate_bind_or_remote_host("", "host").is_err());
        assert!(validate_bind_or_remote_host("-bad", "host").is_err());
        assert!(validate_bind_or_remote_host("127.0.0.1;id", "host").is_err());
        assert!(validate_bind_or_remote_host("host%h", "host").is_err());

        let sf = validate_ssh_forward_spec("ubuntu-dev", None, None, None).unwrap();
        assert_eq!(sf.ssh_target, "ubuntu-dev");
        assert_eq!(sf.remote_host, "127.0.0.1");
        assert_eq!(sf.remote_port, 4318);
        assert_eq!(sf.local_port, 14318);
        assert!(validate_ssh_forward_spec("-oProxyCommand=bad", None, None, None).is_err());
        assert!(validate_ssh_forward_spec("ubuntu-dev", None, Some(0), None).is_err());
        assert!(validate_ssh_forward_spec("ubuntu-dev", None, None, Some(0)).is_err());

        assert!(is_insecure_non_loopback_url("http://192.168.1.116:4318"));
        assert!(is_insecure_non_loopback_url("ws://10.0.0.8:4318"));
        assert!(!is_insecure_non_loopback_url("http://127.0.0.1:14318"));
        assert!(!is_insecure_non_loopback_url("http://localhost:4318"));
        assert!(!is_insecure_non_loopback_url("https://hub.example.com"));

        // Source installs NEVER fetch remote installer even when force_upgrade is true.
        assert!(!should_fetch_installer_for_target(
            TargetMgsState::SourceInstall,
            true,
            true
        ));
        // Up-to-date binary stays offline-safe when force_upgrade is false.
        assert!(!should_fetch_installer_for_target(
            TargetMgsState::UpToDate,
            false,
            true
        ));
        assert!(should_fetch_installer_for_target(
            TargetMgsState::UpToDate,
            true,
            true
        ));
        assert!(should_fetch_installer_for_target(
            TargetMgsState::Outdated,
            false,
            true
        ));
        assert!(should_fetch_installer_for_target(
            TargetMgsState::Missing,
            false,
            true
        ));
        assert!(!should_fetch_installer_for_target(
            TargetMgsState::Missing,
            true,
            false
        ));

        assert_eq!(
            parse_target_mgs_state("login banner\nMGS_STATE=source\n"),
            TargetMgsState::SourceInstall
        );
        assert_eq!(
            parse_target_mgs_state("MGS_STATE=up_to_date\n"),
            TargetMgsState::UpToDate
        );
        assert_eq!(
            parse_target_mgs_state("MGS_STATE=outdated\n"),
            TargetMgsState::Outdated
        );
        assert_eq!(parse_target_mgs_state(""), TargetMgsState::Missing);

        assert_eq!(
            redact_secrets_in_text(
                "connect token=mgsn_secret123 ok",
                &["mgsn_secret123", ""]
            ),
            "connect token=[REDACTED] ok"
        );

        let conn = parse_mobile_export_status_json(&serde_json::json!({
            "enabled": true,
            "connected": true,
            "nodeId": "wsl",
            "hubUrl": "http://127.0.0.1:14318"
        }));
        assert_eq!(conn.state, "connected");
        assert!(conn.enabled && conn.connected);
        let dis = parse_mobile_export_status_json(&serde_json::json!({
            "enabled": false,
            "connected": false
        }));
        assert_eq!(dis.state, "disabled");
    }

    #[cfg(unix)]
    fn run_posix_script_in_env(
        script: &str,
        envs: &[(&str, &str)],
    ) -> (bool, String, String, Option<BootstrapJsonLine>) {
        let mut cmd = Command::new("sh");
        cmd.arg("-s")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in envs {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(script.as_bytes())
            .unwrap();
        let out = child.wait_with_output().unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        let stderr = String::from_utf8_lossy(&out.stderr).to_string();
        let parsed = stdout.lines().rev().find_map(|line| {
            let l = line.trim();
            if l.starts_with('{') && l.ends_with('}') {
                serde_json::from_str::<BootstrapJsonLine>(l).ok()
            } else {
                None
            }
        });
        (out.status.success(), stdout, stderr, parsed)
    }

    #[cfg(unix)]
    fn write_executable(path: &std::path::Path, content: &str) {
        use std::os::unix::fs::PermissionsExt;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn builds_and_executes_ssh_forward_unit_updating_node_client_without_token_leak() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = std::env::temp_dir().join(format!("mgs-ssh-fwd-{}", uuid::Uuid::new_v4()));
        let home = tmp.join("home");
        let hub_dir = tmp.join("hub");
        let bin_dir = tmp.join("bin");
        let xdg = home.join(".config");
        std::fs::create_dir_all(&hub_dir).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();

        let sys_log = tmp.join("systemctl.log");
        write_executable(
            &bin_dir.join("systemctl"),
            &format!("#!/bin/sh\necho \"$*\" >> '{}'\nexit 0\n", sys_log.display()),
        );
        write_executable(&bin_dir.join("ssh"), "#!/bin/sh\nexit 0\n");

        let secret_token = "mgsn_SUPER_SECRET_SSH_FWD_TOKEN_9876";
        std::fs::write(
            hub_dir.join("node_client.json"),
            format!(
                "{{\n  \"schemaVersion\": 1,\n  \"hubUrl\": \"http://192.168.1.116:4318\",\n  \"nodeId\": \"wsl-dev\",\n  \"token\": \"{secret_token}\"\n}}\n"
            ),
        )
        .unwrap();

        let spec = validate_ssh_forward_spec(
            "tsien@ubuntu-box",
            Some("10.10.0.2"),
            Some(4318),
            Some(14318),
        )
        .unwrap();
        let script = build_ssh_forward_unit_script(&spec, true).unwrap();
        let path_env = format!("{}:/usr/bin:/bin", bin_dir.display());
        let (ok, stdout, stderr, _) = run_posix_script_in_env(
            &script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("XDG_CONFIG_HOME", xdg.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(ok, "stderr: {stderr}\nstdout: {stdout}");
        assert!(!stdout.contains(secret_token));
        assert!(!stderr.contains(secret_token));

        let unit_path = xdg
            .join("systemd")
            .join("user")
            .join("mangosteen-node-ssh-tunnel.service");
        let unit_text = std::fs::read_to_string(&unit_path).unwrap();
        assert!(unit_text.contains(
            "-N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:14318:10.10.0.2:4318"
        ));
        assert!(unit_text.contains("tsien@ubuntu-box"));
        assert!(unit_text.contains("Restart=always"));
        assert_eq!(
            std::fs::metadata(&unit_path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let sys_calls = std::fs::read_to_string(&sys_log).unwrap();
        assert!(sys_calls.contains("--user daemon-reload"));
        assert!(sys_calls.contains("--user enable --now mangosteen-node-ssh-tunnel.service"));
        assert!(sys_calls.contains("--user restart mangosteen-node-ssh-tunnel.service"));

        let nc_text = std::fs::read_to_string(hub_dir.join("node_client.json")).unwrap();
        let nc_json: serde_json::Value = serde_json::from_str(&nc_text).unwrap();
        assert_eq!(nc_json["hubUrl"], "http://127.0.0.1:14318");
        assert_eq!(nc_json["nodeId"], "wsl-dev");
        assert_eq!(nc_json["token"], secret_token);
        assert_eq!(
            std::fs::metadata(hub_dir.join("node_client.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn legacy_node_migration_blocks_active_tasks_then_migrates_backs_up_and_preserves_client() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = std::env::temp_dir().join(format!("mgs-migrate-{}", uuid::Uuid::new_v4()));
        let home = tmp.join("home");
        let hub_dir = tmp.join("hub");
        let proj_dir = tmp.join("proj-demo");
        let bin_dir = home.join(".local").join("bin");
        let xdg = home.join(".config");
        std::fs::create_dir_all(&hub_dir).unwrap();
        std::fs::create_dir_all(proj_dir.join(".mangosteen/tasks/task-live01")).unwrap();

        let secret_token = "mgsn_MIGRATION_SECRET_TOKEN_4242";
        std::fs::write(
            hub_dir.join("hub.json"),
            serde_json::json!({
                "schemaVersion": 1,
                "projects": [{ "id": "demo", "root": proj_dir.to_str().unwrap() }]
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            hub_dir.join("node_client.json"),
            serde_json::json!({
                "schemaVersion": 1,
                "hubUrl": "http://127.0.0.1:14318",
                "nodeId": "wsl",
                "token": secret_token
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            hub_dir.join("node_service.json"),
            r#"{"schemaVersion":1,"id":"mangosteen-node.service"}"#,
        )
        .unwrap();

        let mgs_log = tmp.join("mgs.log");
        // Mock mgs intentionally deletes node_client.json on `node uninstall` to verify backup restoration!
        write_executable(
            &bin_dir.join("mgs"),
            &format!(
                r#"#!/bin/sh
echo "$*" >> '{log}'
case "$*" in
  *"--help"*)
    echo "mgs node export enable | disable | status"
    echo "mgs service hold"
    exit 0
    ;;
  "node status --json")
    echo '{{"installed":true,"active":true,"nodeId":"wsl"}}'
    exit 0
    ;;
  "node stop")
    exit 0
    ;;
  "node uninstall")
    rm -f "$MANGOSTEEN_HUB_DIR/node_client.json"
    exit 0
    ;;
  "service install"*)
    exit 0
    ;;
  "node export enable"*)
    echo "enabled"
    exit 0
    ;;
  "node export status --json")
    echo '{{"enabled":true,"connected":true,"nodeId":"wsl","hubUrl":"http://127.0.0.1:14318"}}'
    exit 0
    ;;
esac
exit 0
"#,
                log = mgs_log.display()
            ),
        );

        let opts = HubBootstrapOptions {
            host: "127.0.0.1".into(),
            port: 19318,
            force_upgrade: false,
            migrate_legacy_node: true,
            enable_mobile_export: true,
            allow_insecure_lan: false,
            ssh_forward: None,
            preserve_existing_bind: false,
        };
        let script = build_hub_bootstrap_script(&opts, "Jackie733/mangosteen", None).unwrap();
        let path_env = format!("{}:/usr/bin:/bin", bin_dir.display());

        // Case A: active running task MUST abort migration cleanly before stopping anything!
        std::fs::write(
            proj_dir.join(".mangosteen/tasks/task-live01/task.json"),
            serde_json::json!({
                "id": "task-live01",
                "status": "open",
                "runs": [{ "id": "run-1", "status": "running" }]
            })
            .to_string(),
        )
        .unwrap();
        let (ok_active, _out_a, err_a, _) = run_posix_script_in_env(
            &script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("XDG_CONFIG_HOME", xdg.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(!ok_active, "migration must fail while active task is running");
        assert!(
            err_a.contains("运行中的任务") && err_a.contains("task-live01"),
            "unexpected stderr: {err_a}"
        );
        let calls_a = std::fs::read_to_string(&mgs_log).unwrap_or_default();
        assert!(!calls_a.contains("node stop"));
        assert!(!calls_a.contains("node uninstall"));
        assert!(!calls_a.contains("service install"));

        // Case A2: even with force_upgrade=true + installer, active task refuses BEFORE downloading/clobbering mgs!
        let curl_marker = tmp.join("curl_should_not_run");
        let tools_dir = tmp.join("tools");
        write_executable(
            &tools_dir.join("curl"),
            &format!("#!/bin/sh\ntouch '{}'\nexit 0\n", curl_marker.display()),
        );
        let installer = ResolvedHubReleaseInstaller {
            tag_name: "hub-v1.2.0".into(),
            install_script_url: "https://example.invalid/install.sh".into(),
            manifest_url: None,
            linux_x64_url: None,
            linux_arm64_url: None,
            windows_x64_url: None,
        };
        let force_mig_script = build_hub_bootstrap_script(
            &HubBootstrapOptions {
                force_upgrade: true,
                ..opts.clone()
            },
            "Jackie733/mangosteen",
            Some(&installer),
        )
        .unwrap();
        let path_with_tools = format!("{}:{}:/usr/bin:/bin", bin_dir.display(), tools_dir.display());
        let (ok_a2, _, err_a2, _) = run_posix_script_in_env(
            &force_mig_script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("XDG_CONFIG_HOME", xdg.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_with_tools),
            ],
        );
        assert!(!ok_a2);
        assert!(err_a2.contains("运行中的任务"));
        assert!(!curl_marker.exists(), "active task preflight must run before downloading binary");

        // Case B: once task is idle/succeeded, migration runs cleanly, backs up (0700), restores node_client.json, enables export.
        std::fs::write(
            proj_dir.join(".mangosteen/tasks/task-live01/task.json"),
            serde_json::json!({
                "id": "task-live01",
                "status": "open",
                "runs": [{ "id": "run-1", "status": "succeeded" }]
            })
            .to_string(),
        )
        .unwrap();
        let _ = std::fs::remove_file(&mgs_log);

        let (ok_clean, stdout, stderr, parsed) = run_posix_script_in_env(
            &script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("XDG_CONFIG_HOME", xdg.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(ok_clean, "stderr: {stderr}\nstdout: {stdout}");
        assert!(!stdout.contains(secret_token));
        assert!(!stderr.contains(secret_token));

        let json = parsed.expect("expected structured BootstrapJsonLine");
        assert_eq!(json.ok, Some(true));
        assert_eq!(json.mode.as_deref(), Some("migrate"));
        assert_eq!(json.service_mode.as_deref(), Some("service"));
        assert!(json.migrated_legacy_node);
        assert!(json.mobile_export_enabled);
        assert!(!json.upgraded_binary);
        let backup_dir = PathBuf::from(json.backup_dir.expect("backupDir must be reported"));
        assert!(backup_dir.is_dir());
        assert_eq!(
            std::fs::metadata(&backup_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert!(backup_dir.join("hub.json").is_file());
        assert!(backup_dir.join("node_client.json").is_file());

        // node_client.json was restored intact after mock `node uninstall` deleted it!
        let restored = std::fs::read_to_string(hub_dir.join("node_client.json")).unwrap();
        assert!(restored.contains(secret_token));
        assert_eq!(
            std::fs::metadata(hub_dir.join("node_client.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        let calls = std::fs::read_to_string(&mgs_log).unwrap();
        assert!(calls.contains("node stop"));
        assert!(calls.contains("node uninstall"));
        assert!(calls.contains("service install --host 127.0.0.1 --port 19318"));
        assert!(calls.contains("node export enable"));
        assert!(!calls.contains("--allow-insecure-lan"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn detects_outdated_binary_for_upgrade_and_protects_source_repo_symlinks() {
        let tmp = std::env::temp_dir().join(format!("mgs-upgrade-{}", uuid::Uuid::new_v4()));
        let home = tmp.join("home");
        let hub_dir = tmp.join("hub");
        let bin_dir = home.join(".local").join("bin");
        let tools_dir = tmp.join("tools");
        std::fs::create_dir_all(&hub_dir).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&tools_dir).unwrap();

        let curl_log = tmp.join("curl.log");
        let new_mgs_log = tmp.join("new_mgs.log");
        // Mock curl emits a tiny installer script that writes an upgraded mock `mgs`.
        write_executable(
            &tools_dir.join("curl"),
            &format!(
                r#"#!/bin/sh
echo "$*" >> '{log}'
cat <<'INST'
#!/bin/sh
set -eu
INSTALL_DIR="$HOME/.local/bin"
while [ $# -gt 0 ]; do
  case "$1" in
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    *) shift 1 ;;
  esac
done
cat > "$INSTALL_DIR/mgs" <<'NEWMGS'
#!/bin/sh
echo "$*" >> '{mgs_log}'
case "$*" in
  *"--help"*) echo "mgs node export enable | disable | status"; exit 0 ;;
  "service install"*) exit 0 ;;
  "service restart"*) exit 0 ;;
esac
exit 0
NEWMGS
chmod 755 "$INSTALL_DIR/mgs"
INST
"#,
                log = curl_log.display(),
                mgs_log = new_mgs_log.display(),
            ),
        );

        // Case A: outdated standalone binary gets upgraded automatically AND restarts managed service!
        write_executable(
            &bin_dir.join("mgs"),
            "#!/bin/sh\ncase \"$*\" in\n  *\"--help\"*) echo \"old mgs v0.9\"; exit 0 ;;\n  \"node export\"*) exit 1 ;;\nesac\nexit 0\n",
        );

        let installer = ResolvedHubReleaseInstaller {
            tag_name: "hub-v1.2.0".into(),
            install_script_url: "https://example.invalid/install.sh".into(),
            manifest_url: None,
            linux_x64_url: None,
            linux_arm64_url: None,
            windows_x64_url: None,
        };
        let opts = HubBootstrapOptions::simple("127.0.0.1", 19319);
        let script =
            build_hub_bootstrap_script(&opts, "Jackie733/mangosteen", Some(&installer)).unwrap();
        let path_env = format!("{}:{}:/usr/bin:/bin", bin_dir.display(), tools_dir.display());
        let (ok_upg, stdout_u, stderr_u, parsed_u) = run_posix_script_in_env(
            &script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(ok_upg, "stderr: {stderr_u}\nstdout: {stdout_u}");
        let json_u = parsed_u.unwrap();
        assert!(json_u.upgraded_binary);
        assert!(curl_log.is_file());
        let upg_calls = std::fs::read_to_string(&new_mgs_log).unwrap();
        assert!(
            upg_calls.contains("service install --host 127.0.0.1 --port 19319"),
            "expected service install call, got: {upg_calls}"
        );
        assert!(
            upg_calls.contains("service restart"),
            "upgraded binary must restart managed service so new binary loads into memory, got: {upg_calls}"
        );

        // Case B: symlinked source-repo `*.ts` install is NEVER clobbered even with force_upgrade=true,
        // and does NOT run `service restart` since UPGRADED_BINARY="false"!
        let _ = std::fs::remove_file(&curl_log);
        let _ = std::fs::remove_file(bin_dir.join("mgs"));
        let src_log = tmp.join("src_mgs.log");
        let src_cli = tmp.join("repo/src/cli/index.ts");
        let original_src = format!(
            "#!/bin/sh\necho \"$*\" >> '{}'\ncase \"$*\" in\n  *\"--help\"*) echo \"mgs node export status\"; exit 0 ;;\n  \"service install\"*) exit 0 ;;\nesac\nexit 0\n",
            src_log.display()
        );
        write_executable(&src_cli, &original_src);
        std::os::unix::fs::symlink(&src_cli, bin_dir.join("mgs")).unwrap();

        let force_opts = HubBootstrapOptions {
            force_upgrade: true,
            preserve_existing_bind: true,
            ..HubBootstrapOptions::simple("127.0.0.1", 19319)
        };
        let force_script =
            build_hub_bootstrap_script(&force_opts, "Jackie733/mangosteen", Some(&installer))
                .unwrap();
        let (ok_src, stdout_s, stderr_s, parsed_s) = run_posix_script_in_env(
            &force_script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(ok_src, "stderr: {stderr_s}\nstdout: {stdout_s}");
        assert!(stdout_s.contains("源码仓库安装模式"));
        assert!(!curl_log.exists(), "curl must NEVER run for source install");
        assert!(
            std::fs::symlink_metadata(bin_dir.join("mgs"))
                .unwrap()
                .file_type()
                .is_symlink(),
            "source symlink must stay a symlink"
        );
        assert_eq!(std::fs::read_to_string(&src_cli).unwrap(), original_src);
        assert!(!parsed_s.unwrap().upgraded_binary);
        let src_calls = std::fs::read_to_string(&src_log).unwrap();
        assert!(src_calls.contains("service install"));
        assert!(
            !src_calls.contains("service restart"),
            "service restart must not run when binary was not upgraded, got: {src_calls}"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn upgrade_script_preserves_existing_service_json_bind_host_and_port() {
        let tmp = std::env::temp_dir().join(format!("mgs-bind-{}", uuid::Uuid::new_v4()));
        let home = tmp.join("home");
        let hub_dir = tmp.join("hub");
        let bin_dir = home.join(".local").join("bin");
        std::fs::create_dir_all(&hub_dir).unwrap();
        std::fs::write(
            hub_dir.join("service.json"),
            r#"{"schemaVersion":1,"host":"10.10.0.2","port":4399}"#,
        )
        .unwrap();

        let mgs_log = tmp.join("mgs.log");
        write_executable(
            &bin_dir.join("mgs"),
            &format!(
                "#!/bin/sh\necho \"$*\" >> '{}'\ncase \"$*\" in\n  *\"--help\"*) echo \"mgs node export status\"; exit 0 ;;\nesac\nexit 0\n",
                mgs_log.display()
            ),
        );

        let opts = HubBootstrapOptions {
            host: "127.0.0.1".into(),
            port: 4318,
            force_upgrade: false,
            migrate_legacy_node: false,
            enable_mobile_export: false,
            allow_insecure_lan: false,
            ssh_forward: None,
            preserve_existing_bind: true,
        };
        let script = build_hub_bootstrap_script(&opts, "Jackie733/mangosteen", None).unwrap();
        let path_env = format!("{}:/usr/bin:/bin", bin_dir.display());
        let (ok, stdout, stderr, parsed) = run_posix_script_in_env(
            &script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(ok, "stderr: {stderr}\nstdout: {stdout}");
        let calls = std::fs::read_to_string(&mgs_log).unwrap();
        assert!(calls.contains("service install --host 10.10.0.2 --port 4399"));
        assert!(!calls.contains("service restart"));
        assert_eq!(parsed.unwrap().url.as_deref(), Some("http://10.10.0.2:4399"));

        // Also verify `preserve_existing_bind: true` + `force_upgrade: true` restarts the managed service after upgrading!
        let tools_dir = tmp.join("tools");
        let upg_log = tmp.join("upg_mgs.log");
        write_executable(
            &tools_dir.join("curl"),
            &format!(
                r#"#!/bin/sh
cat <<'INST'
#!/bin/sh
set -eu
INSTALL_DIR="$HOME/.local/bin"
while [ $# -gt 0 ]; do
  case "$1" in
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    *) shift 1 ;;
  esac
done
cat > "$INSTALL_DIR/mgs" <<'NEWMGS'
#!/bin/sh
echo "$*" >> '{log}'
case "$*" in
  *"--help"*) echo "mgs node export status"; exit 0 ;;
esac
exit 0
NEWMGS
chmod 755 "$INSTALL_DIR/mgs"
INST
"#,
                log = upg_log.display()
            ),
        );
        let installer = ResolvedHubReleaseInstaller {
            tag_name: "hub-v1.2.0".into(),
            install_script_url: "https://example.invalid/install.sh".into(),
            manifest_url: None,
            linux_x64_url: None,
            linux_arm64_url: None,
            windows_x64_url: None,
        };
        let force_opts = HubBootstrapOptions {
            force_upgrade: true,
            ..opts
        };
        let force_script =
            build_hub_bootstrap_script(&force_opts, "Jackie733/mangosteen", Some(&installer))
                .unwrap();
        let path_env2 = format!("{}:{}:/usr/bin:/bin", bin_dir.display(), tools_dir.display());
        let (ok2, stdout2, stderr2, parsed2) = run_posix_script_in_env(
            &force_script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env2),
            ],
        );
        assert!(ok2, "stderr: {stderr2}\nstdout: {stdout2}");
        let json2 = parsed2.unwrap();
        assert!(json2.upgraded_binary);
        assert_eq!(json2.url.as_deref(), Some("http://10.10.0.2:4399"));
        let calls2 = std::fs::read_to_string(&upg_log).unwrap();
        assert!(calls2.contains("service install --host 10.10.0.2 --port 4399"));
        assert!(calls2.contains("service restart"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn node_bootstrap_prefers_node_export_over_node_install_when_full_runtime_exists() {
        let tmp = std::env::temp_dir().join(format!("mgs-node-m1-{}", uuid::Uuid::new_v4()));
        let home = tmp.join("home");
        let hub_dir = tmp.join("hub");
        let bin_dir = home.join(".local").join("bin");
        std::fs::create_dir_all(&hub_dir).unwrap();
        let mgs_log = tmp.join("mgs.log");
        let token = "mgsn_NODE_BOOTSTRAP_SECRET_777";

        // Case A: full Runtime ALREADY installed -> MUST use `node connect --save-only` + `node export enable`, NEVER `node install`/`node run`!
        write_executable(
            &bin_dir.join("mgs"),
            &format!(
                r#"#!/bin/sh
echo "$*" >> '{log}'
case "$*" in
  *"--help"*) echo "mgs node export enable | disable | status"; exit 0 ;;
  "service status --json") echo '{{"installed":true,"active":true}}'; exit 0 ;;
  "node connect"*) echo "saved"; exit 0 ;;
  "node export enable"*) echo "export enabled"; exit 0 ;;
esac
exit 0
"#,
                log = mgs_log.display()
            ),
        );
        let script = build_node_bootstrap_script(
            "http://127.0.0.1:14318",
            "wsl",
            token,
            false,
            "Jackie733/mangosteen",
            None,
        );
        let path_env = format!("{}:/usr/bin:/bin", bin_dir.display());
        let (ok_a, stdout_a, stderr_a, parsed_a) = run_posix_script_in_env(
            &script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(ok_a, "stderr: {stderr_a}\nstdout: {stdout_a}");
        assert!(!stdout_a.contains(token));
        assert!(!stderr_a.contains(token));
        let json_a = parsed_a.unwrap();
        assert_eq!(json_a.mode.as_deref(), Some("node_export"));
        assert_eq!(json_a.service_mode.as_deref(), Some("runtime_export"));
        assert!(json_a.mobile_export_enabled);
        let calls_a = std::fs::read_to_string(&mgs_log).unwrap();
        assert!(calls_a.contains("node connect http://127.0.0.1:14318 --id wsl"));
        assert!(calls_a.contains("--save-only"));
        assert!(calls_a.contains("node export enable"));
        assert!(!calls_a.contains("node install"));
        assert!(!calls_a.contains("node run"));

        // Case B: NO full Runtime installed and `/api/health` unreachable -> falls back to headless `node install`.
        let _ = std::fs::remove_file(&mgs_log);
        write_executable(&bin_dir.join("curl"), "#!/bin/sh\nexit 1\n");
        write_executable(&bin_dir.join("wget"), "#!/bin/sh\nexit 1\n");
        write_executable(
            &bin_dir.join("mgs"),
            &format!(
                r#"#!/bin/sh
echo "$*" >> '{log}'
case "$*" in
  *"--help"*) echo "mgs node export enable"; exit 0 ;;
  "service status --json") echo '{{"installed":false,"active":false}}'; exit 0 ;;
  "status --json") echo '{{"running":false}}'; exit 0 ;;
  "node connect"*) echo "saved"; exit 0 ;;
  "node install") exit 0 ;;
esac
exit 0
"#,
                log = mgs_log.display()
            ),
        );
        let (ok_b, stdout_b, stderr_b, parsed_b) = run_posix_script_in_env(
            &script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(ok_b, "stderr: {stderr_b}\nstdout: {stdout_b}");
        let json_b = parsed_b.unwrap();
        assert_eq!(json_b.mode.as_deref(), Some("node"));
        assert_eq!(json_b.service_mode.as_deref(), Some("service"));
        assert!(!json_b.mobile_export_enabled);
        let calls_b = std::fs::read_to_string(&mgs_log).unwrap();
        assert!(calls_b.contains("node install"));
        assert!(!calls_b.contains("node export enable"));

        // Case C: `service status` says not installed, BUT local `/api/health` is reachable -> MUST still use `node export enable`, NEVER `node install`!
        let _ = std::fs::remove_file(&mgs_log);
        write_executable(
            &bin_dir.join("curl"),
            "#!/bin/sh\necho '{\"ok\":true,\"version\":\"1.2.0\"}'\nexit 0\n",
        );
        let (ok_c, stdout_c, stderr_c, parsed_c) = run_posix_script_in_env(
            &script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(ok_c, "stderr: {stderr_c}\nstdout: {stdout_c}");
        let json_c = parsed_c.unwrap();
        assert_eq!(json_c.mode.as_deref(), Some("node_export"));
        assert_eq!(json_c.service_mode.as_deref(), Some("runtime_export"));
        assert!(json_c.mobile_export_enabled);
        let calls_c = std::fs::read_to_string(&mgs_log).unwrap();
        assert!(calls_c.contains("node export enable"));
        assert!(!calls_c.contains("node install"));
        assert!(!calls_c.contains("node run"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn mobile_export_script_enforces_validation_and_executes_enable_disable() {
        // Insecure LAN without opt-in is rejected immediately.
        assert!(build_mobile_export_script(&MobileExportScriptOptions {
            enabled: true,
            hub_url: Some("http://192.168.1.116:4318".into()),
            node_id: Some("wsl".into()),
            token: Some("mgsn_abc".into()),
            allow_insecure_lan: false,
            ssh_forward: None,
        })
        .is_err());

        // Partial credentials rejected.
        assert!(build_mobile_export_script(&MobileExportScriptOptions {
            enabled: true,
            hub_url: Some("https://hub.example.com".into()),
            node_id: Some("wsl".into()),
            token: None,
            allow_insecure_lan: false,
            ssh_forward: None,
        })
        .is_err());

        // Reserved nodeId `local` rejected.
        assert!(build_mobile_export_script(&MobileExportScriptOptions {
            enabled: true,
            hub_url: Some("https://hub.example.com".into()),
            node_id: Some("local".into()),
            token: Some("mgsn_abc".into()),
            allow_insecure_lan: false,
            ssh_forward: None,
        })
        .is_err());

        // Real execution of enable (with credentials + ssh_forward) and disable.
        let tmp = std::env::temp_dir().join(format!("mgs-export-{}", uuid::Uuid::new_v4()));
        let home = tmp.join("home");
        let hub_dir = tmp.join("hub");
        let bin_dir = home.join(".local").join("bin");
        let xdg = home.join(".config");
        std::fs::create_dir_all(&hub_dir).unwrap();
        let mgs_log = tmp.join("mgs.log");
        let token = "mgsn_MOBILE_EXPORT_SECRET_555";

        write_executable(&bin_dir.join("systemctl"), "#!/bin/sh\nexit 0\n");
        write_executable(&bin_dir.join("ssh"), "#!/bin/sh\nexit 0\n");
        write_executable(
            &bin_dir.join("mgs"),
            &format!(
                r#"#!/bin/sh
echo "$*" >> '{log}'
case "$*" in
  *"--help"*) echo "mgs node export enable | disable | status"; exit 0 ;;
  "node connect"*)
    printf '{{"schemaVersion":1,"hubUrl":"http://127.0.0.1:14318","nodeId":"wsl","token":"ok"}}\n' > "$MANGOSTEEN_HUB_DIR/node_client.json"
    exit 0
    ;;
  "node export enable"*)
    echo "enabled"
    exit 0
    ;;
  "node export disable"*)
    echo "disabled"
    exit 0
    ;;
  "node export status --json")
    echo '{{"enabled":true,"connected":true,"nodeId":"wsl","hubUrl":"http://127.0.0.1:14318"}}'
    exit 0
    ;;
esac
exit 0
"#,
                log = mgs_log.display()
            ),
        );

        let enable_script = build_mobile_export_script(&MobileExportScriptOptions {
            enabled: true,
            hub_url: None,
            node_id: Some("wsl".into()),
            token: Some(token.into()),
            allow_insecure_lan: false,
            ssh_forward: Some(validate_ssh_forward_spec("ubuntu", None, None, None).unwrap()),
        })
        .unwrap();
        let path_env = format!("{}:/usr/bin:/bin", bin_dir.display());
        let (ok_en, stdout_en, stderr_en, parsed_en) = run_posix_script_in_env(
            &enable_script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("XDG_CONFIG_HOME", xdg.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(ok_en, "stderr: {stderr_en}\nstdout: {stdout_en}");
        assert!(!stdout_en.contains(token));
        assert!(!stderr_en.contains(token));
        let json_en = parsed_en.unwrap();
        assert!(json_en.mobile_export_enabled);
        let export_status = parse_mobile_export_status_json(json_en.export_status.as_ref().unwrap());
        assert_eq!(export_status.state, "connected");
        assert_eq!(export_status.node_id.as_deref(), Some("wsl"));

        let disable_script = build_mobile_export_script(&MobileExportScriptOptions {
            enabled: false,
            hub_url: None,
            node_id: None,
            token: None,
            allow_insecure_lan: false,
            ssh_forward: None,
        })
        .unwrap();
        let (ok_dis, stdout_dis, stderr_dis, parsed_dis) = run_posix_script_in_env(
            &disable_script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("XDG_CONFIG_HOME", xdg.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(ok_dis, "stderr: {stderr_dis}\nstdout: {stdout_dis}");
        assert!(!parsed_dis.unwrap().mobile_export_enabled);
        assert!(hub_dir.join("node_client.json").is_file());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn bundled_seed_policy_is_monotonic_and_protects_source_symlinks() {
        assert_eq!(parse_semver_tuple("1.2.0"), Some((1, 2, 0)));
        assert_eq!(parse_semver_tuple("v1.3.4"), Some((1, 3, 4)));
        assert_eq!(parse_semver_tuple("hub-v2.0.1-rc.1"), Some((2, 0, 1)));
        assert_eq!(parse_semver_tuple("not-a-version"), None);

        // Fresh install always seeds.
        assert!(should_seed_binary(None, Some("1.2.0"), false));
        // Monotonic upgrade when bundled seed is newer.
        assert!(should_seed_binary(Some("1.2.0"), Some("1.3.0"), false));
        // Never re-seed same version or downgrade a newer standalone binary.
        assert!(!should_seed_binary(Some("1.2.0"), Some("1.2.0"), false));
        assert!(!should_seed_binary(Some("1.4.0"), Some("1.2.0"), false));
        // Never overwrite a source-repo symlink (`bun link`).
        assert!(!should_seed_binary(None, Some("1.2.0"), true));
        assert!(!should_seed_binary(Some("1.0.0"), Some("9.9.9"), true));

        // Same semver upgrades when bundled seed has a strictly newer buildTime (never downgrades).
        let old_build = MgsBinaryBuildInfo {
            version: "1.2.0".into(),
            commit: Some("aaaa1111".into()),
            build_time: Some("2026-12-29T05:00:00.000Z".into()),
        };
        let new_build = MgsBinaryBuildInfo {
            version: "1.2.0".into(),
            commit: Some("bbbb2222".into()),
            build_time: Some("2026-12-30T01:00:00.000Z".into()),
        };
        let legacy_no_bt = MgsBinaryBuildInfo {
            version: "1.2.0".into(),
            commit: None,
            build_time: None,
        };
        assert!(should_seed_binary_build(Some(&old_build), Some(&new_build), false));
        assert!(should_seed_binary_build(Some(&legacy_no_bt), Some(&new_build), false));
        assert!(!should_seed_binary_build(Some(&new_build), Some(&old_build), false));
        assert!(!should_seed_binary_build(Some(&new_build), Some(&new_build), false));
        assert!(!should_seed_binary_build(Some(&old_build), Some(&new_build), true));

        // Running Hub mismatch detection compares version, commit, and buildTime cleanly.
        let matching_probe = HttpHubProbe {
            reachable: true,
            authenticated: true,
            hub_version: Some("1.2.0".into()),
            hub_commit: Some("bbbb2222".into()),
            hub_build_time: Some("2026-12-30T01:00:00.000Z".into()),
            ..Default::default()
        };
        let stale_commit_probe = HttpHubProbe {
            hub_commit: Some("aaaa1111".into()),
            ..matching_probe.clone()
        };
        let stale_build_time_probe = HttpHubProbe {
            hub_build_time: Some("2026-12-29T05:00:00.000Z".into()),
            ..matching_probe.clone()
        };
        assert!(running_hub_matches_binary(&matching_probe, &new_build));
        assert!(!running_hub_matches_binary(&stale_commit_probe, &new_build));
        assert!(!running_hub_matches_binary(&stale_build_time_probe, &new_build));

        // Explicit release comparison prevents downgrading a newer bundled seed.
        assert!(release_is_newer_than_build("hub-v1.3.0", Some(&new_build)));
        assert!(!release_is_newer_than_build("hub-v1.2.0", Some(&new_build)));
        assert!(!release_is_newer_than_build("hub-v1.1.0", Some(&new_build)));

        // Idle check is fail-closed when activeRuns is absent or non-empty.
        assert!(is_hub_state_explicitly_idle(&serde_json::json!({ "activeRuns": [] })));
        assert!(!is_hub_state_explicitly_idle(&serde_json::json!({})));
        assert!(!is_hub_state_explicitly_idle(&serde_json::json!({
            "activeRuns": [{ "id": "r1", "status": "running" }]
        })));
    }

    #[test]
    fn wsl_push_binary_args_use_exec_to_bypass_outer_shell_expansion() {
        let script = build_wsl_stdin_binary_install_script();
        let args = build_wsl_push_binary_args("Ubuntu-24.04", &script);
        assert_eq!(args.len(), 6);
        assert_eq!(args[0], "-d");
        assert_eq!(args[1], "Ubuntu-24.04");
        assert_eq!(args[2], "--exec");
        assert_eq!(args[3], "sh");
        assert_eq!(args[4], "-c");
        assert_eq!(args[5], script);
        assert!(args[5].contains(r#"mkdir -p "$INSTALL_DIR""#));
    }

    #[test]
    fn wsl_push_outcome_prefers_wsl_stderr_over_secondary_broken_pipe() {
        let err = resolve_wsl_push_outcome(
            false,
            Some(1),
            false,
            vec!["mkdir: cannot create directory '': No such file or directory".to_string()],
            &["mkdir: cannot create directory '': No such file or directory".to_string()],
            Err("向 WSL 传输二进制失败: 管道正在被关闭。 (os error 232)".to_string()),
        )
        .unwrap_err();
        assert_eq!(
            err,
            "mkdir: cannot create directory '': No such file or directory"
        );

        // Falls back to stdin error when WSL produced no stderr.
        let err_no_stderr = resolve_wsl_push_outcome(
            false,
            Some(1),
            false,
            Vec::new(),
            &[],
            Err("向 WSL 传输二进制失败: broken pipe".to_string()),
        )
        .unwrap_err();
        assert_eq!(err_no_stderr, "向 WSL 传输二进制失败: broken pipe");

        // Propagates stdin failure if installed=true to avoid accepting truncated binaries.
        let err_truncated = resolve_wsl_push_outcome(
            true,
            Some(0),
            true,
            vec!["已推送并更新 mgs 二进制".to_string()],
            &[],
            Err("向 WSL 传输二进制失败: short write".to_string()),
        )
        .unwrap_err();
        assert_eq!(err_truncated, "向 WSL 传输二进制失败: short write");

        // Source-install skip succeeds cleanly.
        let ok_source = resolve_wsl_push_outcome(
            true,
            Some(0),
            false,
            vec!["skipped".to_string()],
            &[],
            Ok(()),
        )
        .unwrap();
        assert_eq!(ok_source.1, false);
    }

    #[cfg(unix)]
    #[test]
    fn wsl_stdin_binary_install_script_atomically_installs_and_protects_source_symlinks() {
        let tmp = std::env::temp_dir().join(format!(
            "mgs-wsl-push-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let home = tmp.join("home");
        let bin_dir = home.join(".local/bin");
        let hub_dir = home.join(".mangosteen-hub");
        // Intentionally do NOT pre-create `bin_dir` so Case 1 exercises `mkdir -p "$INSTALL_DIR"`.
        std::fs::create_dir_all(&hub_dir).unwrap();

        // Case 1: standalone binary gets atomically replaced from stdin payload.
        let script = build_wsl_stdin_binary_install_script();
        let payload = b"#!/bin/sh\necho new-binary-v2\n";
        let mut cmd = Command::new("sh");
        cmd.args(["-c", &script])
            .env("HOME", &home)
            .env("MANGOSTEEN_HUB_DIR", &hub_dir)
            .env("PATH", format!("{}:/usr/bin:/bin", bin_dir.display()))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().unwrap();
        child.stdin.take().unwrap().write_all(payload).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("MGS_PUSH_STATUS=installed"));
        assert_eq!(std::fs::read(bin_dir.join("mgs")).unwrap(), payload);

        // Case 2: source-repo symlink is never overwritten.
        std::fs::remove_file(bin_dir.join("mgs")).unwrap();
        let src_entry = tmp.join("repo/src/cli/index.ts");
        std::fs::create_dir_all(src_entry.parent().unwrap()).unwrap();
        write_executable(&src_entry, "#!/usr/bin/env bun\nconsole.log('source');\n");
        std::os::unix::fs::symlink(&src_entry, bin_dir.join("mgs")).unwrap();

        let mut cmd2 = Command::new("sh");
        cmd2.args(["-c", &script])
            .env("HOME", &home)
            .env("MANGOSTEEN_HUB_DIR", &hub_dir)
            .env("PATH", format!("{}:/usr/bin:/bin", bin_dir.display()))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child2 = cmd2.spawn().unwrap();
        child2.stdin.take().unwrap().write_all(b"should-not-overwrite").unwrap();
        let out2 = child2.wait_with_output().unwrap();
        assert!(out2.status.success(), "stderr: {}", String::from_utf8_lossy(&out2.stderr));
        let stdout2 = String::from_utf8_lossy(&out2.stdout);
        assert!(stdout2.contains("MGS_PUSH_STATUS=source"));
        assert!(std::fs::symlink_metadata(bin_dir.join("mgs")).unwrap().file_type().is_symlink());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn builds_per_user_zero_uac_wsl_keepalive_task_xml_and_utf16le_bom() {
        let xml = build_wsl_keepalive_task_xml(
            "Ubuntu-22.04",
            "/home/tsien/.local/bin/mgs",
            Some("DESKTOP-PC\\tsien&dev"),
        )
        .unwrap();
        assert!(xml.starts_with(r#"<?xml version="1.0" encoding="UTF-16"?>"#));
        // Must scope LogonTrigger & Principal to the current user with LeastPrivilege (zero UAC).
        assert!(xml.contains("<LogonTrigger>"));
        assert!(xml.contains("<UserId>DESKTOP-PC\\tsien&amp;dev</UserId>"));
        assert!(xml.contains("<LogonType>InteractiveToken</LogonType>"));
        assert!(xml.contains("<RunLevel>LeastPrivilege</RunLevel>"));
        assert!(xml.contains("<Command>conhost.exe</Command>"));
        assert!(xml.contains(
            "<Arguments>--headless wsl.exe -d Ubuntu-22.04 --exec /home/tsien/.local/bin/mgs service hold</Arguments>"
        ));
        assert!(!xml.contains(".wslconfig"));

        // Rejects relative/unsafe mgs paths and malicious distro names.
        assert!(build_wsl_keepalive_task_xml("Ubuntu", "mgs", Some("PC\\u")).is_err());
        assert!(build_wsl_keepalive_task_xml("Ubuntu;calc", "/usr/bin/mgs", Some("PC\\u")).is_err());

        // UTF-16LE with BOM round-trip verification.
        let encoded = encode_utf16le_with_bom(&xml);
        assert_eq!(&encoded[..2], &[0xFF, 0xFE]);
        let units: Vec<u16> = encoded[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(String::from_utf16(&units).unwrap(), xml);

        // XML schtasks create arguments use `/XML` instead of UAC-requiring `/SC ONLOGON`.
        let xml_path = Path::new("C:\\Temp\\keepalive.xml");
        let args = build_schtasks_create_xml_args("Ubuntu-22.04", xml_path).unwrap();
        assert_eq!(args[0], "/Create");
        assert!(args.contains(&"/XML".to_string()));
        assert!(!args.contains(&"ONLOGON".to_string()));
        assert_eq!(args.last().map(String::as_str), Some("C:\\Temp\\keepalive.xml"));

        // UTF-8 decoding fast-path preserves localized text cleanly.
        assert_eq!(
            decode_windows_cli_output("错误: 拒绝访问。".as_bytes()),
            "错误: 拒绝访问。"
        );
    }

    #[test]
    fn parses_content_range_and_formats_transfer_speed() {
        assert_eq!(parse_content_range_total("bytes 100-199/200"), Some(200));
        assert_eq!(parse_content_range_total("bytes 0-1023/*"), None);
        assert_eq!(parse_content_range_total("invalid"), None);

        assert_eq!(format_transfer_speed(0, Duration::from_secs(1)), "0 KB/s");
        assert_eq!(format_transfer_speed(512, Duration::from_secs(1)), "512 B/s");
        assert_eq!(
            format_transfer_speed(256 * 1024, Duration::from_secs(1)),
            "256 KB/s"
        );
        assert_eq!(
            format_transfer_speed(2 * 1024 * 1024, Duration::from_secs(1)),
            "2.0 MB/s"
        );
    }

    #[tokio::test]
    async fn download_url_to_temp_file_resumes_mid_stream_drop_via_http_range() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let full_payload: Vec<u8> = (0..128 * 1024).map(|i| (i % 251) as u8).collect();
        let split_at = 48 * 1024usize;
        let payload_server = full_payload.clone();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let mut req_idx = 0usize;
            while req_idx < 2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                req_idx += 1;
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                let req_str = String::from_utf8_lossy(&buf[..n]);

                let range_start = req_str
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                    .and_then(|l| l.split_once("bytes="))
                    .and_then(|(_, rest)| rest.split('-').next())
                    .and_then(|s| s.trim().parse::<usize>().ok());

                if req_idx == 1 {
                    // First attempt: advertise full length, stream first part in slow chunks, then drop connection early!
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",
                        payload_server.len()
                    );
                    sock.write_all(header.as_bytes()).await.unwrap();
                    for chunk in payload_server[..split_at].chunks(8192) {
                        sock.write_all(chunk).await.unwrap();
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                    let _ = sock.shutdown().await;
                } else {
                    // Second attempt MUST send Range: bytes=<split_at>- and receive 206 Partial Content!
                    assert_eq!(range_start, Some(split_at));
                    let remaining = &payload_server[split_at..];
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        split_at,
                        payload_server.len() - 1,
                        payload_server.len(),
                        remaining.len()
                    );
                    sock.write_all(header.as_bytes()).await.unwrap();
                    for chunk in remaining.chunks(8192) {
                        sock.write_all(chunk).await.unwrap();
                        tokio::time::sleep(Duration::from_millis(15)).await;
                    }
                    let _ = sock.shutdown().await;
                }
            }
        });

        let logs = Arc::new(Mutex::new(Vec::<String>::new()));
        let logs_cb = Arc::clone(&logs);
        let url = format!("http://127.0.0.1:{}/mgs-linux-x64", addr.port());
        let path = download_url_to_temp_file(
            &url,
            "mgs-linux-x64",
            "hub-v1.3.0",
            Duration::from_secs(5),
            Duration::from_secs(60),
            3,
            move |line, _| {
                logs_cb.lock().unwrap().push(line.to_string());
            },
        )
        .await
        .expect("resumed download should succeed");

        let downloaded = std::fs::read(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        server.await.unwrap();

        assert_eq!(downloaded, full_payload);
        let captured = logs.lock().unwrap().join("\n");
        assert!(
            captured.contains("断点续传"),
            "expected resume log line, got:\n{captured}"
        );
        assert!(
            captured.contains("下载完成"),
            "expected completion log line, got:\n{captured}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn streaming_command_uses_idle_timeout_so_slow_active_commands_complete_while_hung_commands_abort() {
        // Case 1: Active command takes 600ms total (exceeding 350ms idle timeout) while emitting every 120ms -> MUST succeed!
        let mut active_cmd = Command::new("sh");
        active_cmd.args([
            "-c",
            "i=0; while [ $i -lt 5 ]; do echo tick-$i; sleep 0.12; i=$((i+1)); done",
        ]);
        let (logs, _) = run_command_with_idle_timeout_internal(
            active_cmd,
            None,
            Vec::new(),
            Duration::from_millis(350),
            Duration::from_secs(5),
            Arc::new(|_, _| {}),
        )
        .expect("actively logging command should survive past idle timeout");
        assert_eq!(logs.len(), 5);

        // Case 2: Completely silent command hanging for 5s -> MUST be aborted shortly after 300ms idle timeout!
        let mut hung_cmd = Command::new("sh");
        hung_cmd.args(["-c", "sleep 5"]);
        let err = run_command_with_idle_timeout_internal(
            hung_cmd,
            None,
            Vec::new(),
            Duration::from_millis(300),
            Duration::from_secs(5),
            Arc::new(|_, _| {}),
        )
        .expect_err("silent hung command should fail on idle timeout");
        assert!(err.contains("无新输出"), "unexpected error: {err}");
    }

    #[test]
    fn verifies_sha256_digest_manifest_lookup_and_prerelease_exclusion() {
        // Standard NIST FIPS 180-4 SHA-256 test vectors.
        assert_eq!(
            sha256_bytes_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_bytes_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let tmp = std::env::temp_dir().join(format!(
            "mgs-sha256-test-{}.bin",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::write(&tmp, b"abc").unwrap();
        assert_eq!(
            sha256_file_hex(&tmp).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let _ = std::fs::remove_file(&tmp);

        let manifest = serde_json::json!({
            "schemaVersion": 1,
            "binaries": {
                "windows-x64.exe": {
                    "file": "mgs-windows-x64.exe",
                    "sha256": "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD"
                },
                "linux-x64": {
                    "file": "mgs-linux-x64",
                    "sha256": "not-a-valid-sha"
                }
            }
        });
        assert_eq!(
            extract_manifest_sha256(&manifest, "mgs-windows-x64.exe").as_deref(),
            Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        assert_eq!(extract_manifest_sha256(&manifest, "mgs-linux-x64"), None);

        // Prereleases MUST be excluded when resolving latest stable Hub release.
        let releases = vec![
            serde_json::json!({
                "draft": false,
                "prerelease": true,
                "tag_name": "hub-v9.0.0-rc.1",
                "assets": [
                    { "name": "install.sh", "browser_download_url": "https://example.com/rc/install.sh" },
                    { "name": "manifest.json", "browser_download_url": "https://example.com/rc/manifest.json" }
                ]
            }),
            serde_json::json!({
                "draft": false,
                "prerelease": false,
                "tag_name": "hub-v8.0.0",
                "assets": [
                    { "name": "install.sh", "browser_download_url": "https://example.com/v8/install.sh" },
                    { "name": "manifest.json", "browser_download_url": "https://example.com/v8/manifest.json" },
                    { "name": "mgs-windows-x64.exe", "browser_download_url": "https://example.com/v8/mgs-windows-x64.exe" }
                ]
            }),
        ];
        let picked = select_latest_hub_release_installer(&releases).unwrap();
        assert_eq!(picked.tag_name, "hub-v8.0.0");
        assert_eq!(
            picked.manifest_url.as_deref(),
            Some("https://example.com/v8/manifest.json")
        );
        assert_eq!(
            picked.windows_x64_url.as_deref(),
            Some("https://example.com/v8/mgs-windows-x64.exe")
        );
    }

    #[test]
    fn install_staged_binary_atomically_preserves_existing_on_staging_failure_and_swaps_cleanly() {
        let dir = std::env::temp_dir().join(format!(
            "mgs-atomic-swap-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("mgs.exe");
        std::fs::write(&target, b"working-v1-binary").unwrap();

        // Failure while staging missing source MUST NOT touch the working executable.
        let missing_src = dir.join("does-not-exist.tmp");
        assert!(install_staged_binary_atomically(&missing_src, &target).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"working-v1-binary");

        // Valid staged install replaces target cleanly and preserves previous executable in `.exe.old`.
        let new_src = dir.join("downloaded.tmp");
        std::fs::write(&new_src, b"verified-v2-binary").unwrap();
        install_staged_binary_atomically(&new_src, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"verified-v2-binary");
        assert_eq!(
            std::fs::read(target.with_extension("exe.old")).unwrap(),
            b"working-v1-binary"
        );
        assert!(!new_src.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn local_repair_restarts_managed_service_even_when_binary_is_already_current() {
        let tmp = std::env::temp_dir().join(format!(
            "mgs-repair-restart-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let home = tmp.join("home");
        let bin_dir = home.join(".local/bin");
        let hub_dir = home.join(".mangosteen-hub");
        let log_file = tmp.join("calls.log");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&hub_dir).unwrap();

        write_executable(
            &bin_dir.join("mgs"),
            &format!(
                r#"#!/bin/sh
echo "$*" >> "{log}"
case "$*" in
  *"--help"*) echo "node export"; exit 0 ;;
  "node export"*) exit 0 ;;
  "service install"*) exit 0 ;;
  "service restart"*) exit 0 ;;
esac
exit 0
"#,
                log = log_file.display()
            ),
        );

        let opts = HubBootstrapOptions {
            force_upgrade: false,
            preserve_existing_bind: true,
            ..HubBootstrapOptions::simple("127.0.0.1", 19331)
        };
        let script =
            build_hub_bootstrap_script_inner(&opts, "Jackie733/mangosteen", None, false, true)
                .unwrap();
        let path_env = format!("{}:/usr/bin:/bin", bin_dir.display());
        let (ok, stdout, stderr, parsed) = run_posix_script_in_env(
            &script,
            &[
                ("HOME", home.to_str().unwrap()),
                ("MANGOSTEEN_HUB_DIR", hub_dir.to_str().unwrap()),
                ("PATH", &path_env),
            ],
        );
        assert!(ok, "stdout={stdout}\nstderr={stderr}");
        assert!(!parsed.unwrap().upgraded_binary);
        let calls = std::fs::read_to_string(&log_file).unwrap();
        assert!(
            calls.contains("service restart"),
            "expected managed service restart when force_restart_service=true, got:\n{calls}"
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn download_url_to_temp_file_restarts_from_zero_when_partial_content_validator_changes() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let artifact_v1: Vec<u8> = vec![b'A'; 64 * 1024];
        let artifact_v2: Vec<u8> = vec![b'B'; 64 * 1024];
        let split_at = 24 * 1024usize;
        let v1_srv = artifact_v1.clone();
        let v2_srv = artifact_v2.clone();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for req_idx in 1..=3 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                let req_str = String::from_utf8_lossy(&buf[..n]);

                if req_idx == 1 {
                    // Initial response: artifact_v1 with ETag "v1", drops mid-stream.
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        v1_srv.len()
                    );
                    sock.write_all(header.as_bytes()).await.unwrap();
                    sock.write_all(&v1_srv[..split_at]).await.unwrap();
                    let _ = sock.shutdown().await;
                } else if req_idx == 2 {
                    // Misbehaving server ignores If-Range and sends 206 with DIFFERENT ETag "v2"!
                    assert!(req_str.to_ascii_lowercase().contains("if-range: \"v1\""));
                    let rem = &v2_srv[split_at..];
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nETag: \"v2\"\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        split_at,
                        v2_srv.len() - 1,
                        v2_srv.len(),
                        rem.len()
                    );
                    sock.write_all(header.as_bytes()).await.unwrap();
                    sock.write_all(rem).await.unwrap();
                    let _ = sock.shutdown().await;
                } else {
                    // Client MUST reject the mixed 206 and request the full file from byte 0 (no Range header)!
                    assert!(!req_str.to_ascii_lowercase().contains("range:"));
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nETag: \"v2\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        v2_srv.len()
                    );
                    sock.write_all(header.as_bytes()).await.unwrap();
                    sock.write_all(&v2_srv).await.unwrap();
                    let _ = sock.shutdown().await;
                }
            }
        });

        let url = format!("http://127.0.0.1:{}/mgs-linux-x64", addr.port());
        let path = download_url_to_temp_file(
            &url,
            "mgs-linux-x64",
            "hub-v1.3.0",
            Duration::from_secs(5),
            Duration::from_secs(60),
            3,
            |_, _| {},
        )
        .await
        .expect("download should recover cleanly from validator mismatch");

        let downloaded = std::fs::read(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        server.await.unwrap();

        // Must be pure artifact_v2 — NEVER a corrupted A+B concatenation!
        assert_eq!(downloaded, artifact_v2);
    }
}
