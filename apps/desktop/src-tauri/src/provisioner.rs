use crate::editors::detect_wsl_distros;
use crate::profiles::{profile_short_hash, profile_url_port};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionResult {
    pub ok: bool,
    pub url: String,
    pub version: Option<String>,
    pub service_mode: Option<String>,
    pub logs: Vec<String>,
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapJsonLine {
    ok: Option<bool>,
    url: Option<String>,
    service_mode: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedHubReleaseInstaller {
    pub tag_name: String,
    pub install_script_url: String,
}

/// Pure policy check (M1): remote GitHub release lookup must ONLY run when the user
/// explicitly requested deploy/upgrade AND `mgs` is not already installed on the target.
pub fn should_fetch_remote_installer(has_installed_mgs: bool, allow_remote_download: bool) -> bool {
    !has_installed_mgs && allow_remote_download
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

pub fn find_local_mgs_binary() -> Option<PathBuf> {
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
    #[cfg(not(target_os = "windows"))]
    {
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
    }
    None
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
        "--",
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
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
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
        let install_url = rel
            .get("assets")
            .and_then(|v| v.as_array())
            .and_then(|assets| {
                assets.iter().find_map(|a| {
                    if a.get("name").and_then(|v| v.as_str()) == Some("install.sh") {
                        a.get("browser_download_url")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                    } else {
                        None
                    }
                })
            });
        if let Some(url) = install_url {
            return Some(ResolvedHubReleaseInstaller {
                tag_name: tag.to_string(),
                install_script_url: url,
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
    let version = body
        .get("version")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    Some(version.unwrap_or_else(|| "unknown".to_string()))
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

pub async fn detect_environment() -> DesktopEnvironmentInfo {
    let local_version = probe_hub_health("http://127.0.0.1:4318").await;
    let wsl_distros = detect_wsl_distros();
    let local_mgs_path = find_local_mgs_binary().map(|p| p.to_string_lossy().to_string());
    let ssh_available = is_ssh_available();
    let ssh_hosts = if ssh_available {
        list_ssh_config_hosts()
    } else {
        Vec::new()
    };

    DesktopEnvironmentInfo {
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        local_hub_reachable: local_version.is_some(),
        local_hub_version: local_version,
        local_mgs_path,
        wsl_distros,
        ssh_available,
        ssh_hosts,
    }
}

/// Builds an idempotent POSIX shell script (sent via `sh -s` stdin) that installs `mgs` if absent and starts Hub.
pub fn build_hub_bootstrap_script(
    bind_host: &str,
    port: u16,
    repo: &str,
    installer: Option<&ResolvedHubReleaseInstaller>,
) -> String {
    let safe_host = if bind_host == "0.0.0.0" {
        "0.0.0.0"
    } else {
        "127.0.0.1"
    };
    let q_host = shell_single_quote(safe_host);
    let q_repo = shell_single_quote(repo);
    let display_url = format!(
        "http://{}:{port}",
        if safe_host == "0.0.0.0" {
            "127.0.0.1"
        } else {
            safe_host
        }
    );
    let q_json_url = shell_single_quote(
        &serde_json::to_string(&display_url).unwrap_or_else(|_| "\"\"".to_string()),
    );

    let install_block = if let Some(rel) = installer {
        let q_install_url = shell_single_quote(&rel.install_script_url);
        let q_tag = shell_single_quote(&rel.tag_name);
        format!(
            r#"  if command -v curl >/dev/null 2>&1; then
    curl -fsSL {q_install_url} | MANGOSTEEN_REPO={q_repo} sh -s -- --version {q_tag} --hub --host {q_host} --port {port} --json
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- {q_install_url} | MANGOSTEEN_REPO={q_repo} sh -s -- --version {q_tag} --hub --host {q_host} --port {port} --json
  else
    echo "缺少 curl/wget，无法自动下载 mgs" >&2
    exit 1
  fi"#
        )
    } else {
        r#"  echo "未找到已安装的 mgs，且当前未获取远端安装包，请先在目标机器手动安装 mgs 或联网后重试部署。" >&2
  exit 1"#
            .to_string()
    };

    format!(
        r#"set -eu
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
BIN="$(command -v mgs 2>/dev/null || true)"
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ]; then
  echo "未检测到 mgs，正在下载已发布的 Hub 独立版本..."
{install_block}
  exit 0
fi
echo "检测到已安装 mgs: $BIN"
SERVICE_MODE="daemon"
if "$BIN" service install --host {q_host} --port {port} >/dev/null 2>&1; then
  SERVICE_MODE="service"
else
  echo "用户级服务不可用，改用后台守护进程启动..."
  "$BIN" start --host {q_host} --port {port}
fi
printf '{{"ok":true,"mode":"hub","url":%s,"serviceMode":"%s"}}\n' {q_json_url} "$SERVICE_MODE"
"#
    )
}

/// Builds an idempotent POSIX shell script (sent via `sh -s` stdin) that installs `mgs` if absent and connects a remote Node.
pub fn build_node_bootstrap_script(
    hub_url: &str,
    node_id: &str,
    token: &str,
    repo: &str,
    installer: Option<&ResolvedHubReleaseInstaller>,
) -> String {
    let q_hub = shell_single_quote(hub_url);
    let q_id = shell_single_quote(node_id);
    let q_token = shell_single_quote(token);
    let q_repo = shell_single_quote(repo);
    let q_json_url = shell_single_quote(
        &serde_json::to_string(hub_url).unwrap_or_else(|_| "\"\"".to_string()),
    );

    let install_block = if let Some(rel) = installer {
        let q_install_url = shell_single_quote(&rel.install_script_url);
        let q_tag = shell_single_quote(&rel.tag_name);
        format!(
            r#"  if command -v curl >/dev/null 2>&1; then
    curl -fsSL {q_install_url} | MANGOSTEEN_REPO={q_repo} sh -s -- --version {q_tag} --node-join {q_hub} --node-id {q_id} --node-token {q_token} --json
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- {q_install_url} | MANGOSTEEN_REPO={q_repo} sh -s -- --version {q_tag} --node-join {q_hub} --node-id {q_id} --node-token {q_token} --json
  else
    echo "缺少 curl/wget，无法自动下载 mgs" >&2
    exit 1
  fi"#
        )
    } else {
        r#"  echo "未找到已安装的 mgs，且无法获取已发布的 Hub 独立版本，请先在目标机器手动安装 mgs。" >&2
  exit 1"#
            .to_string()
    };

    format!(
        r#"set -eu
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
BIN="$(command -v mgs 2>/dev/null || true)"
if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/mgs" ]; then BIN="$HOME/.local/bin/mgs"; fi
if [ -z "$BIN" ]; then
  echo "未检测到 mgs，正在自动下载安装执行节点..."
{install_block}
  exit 0
fi
echo "检测到已安装 mgs: $BIN，正在接入主控 Hub..."
"$BIN" node connect {q_hub} --id {q_id} --token {q_token} --save-only
SERVICE_MODE="daemon"
if "$BIN" node install >/dev/null 2>&1; then
  SERVICE_MODE="service"
else
  echo "用户级服务不可用，改用后台进程启动节点..."
  nohup "$BIN" node run >/dev/null 2>&1 &
fi
printf '{{"ok":true,"mode":"node","url":%s,"serviceMode":"%s"}}\n' {q_json_url} "$SERVICE_MODE"
"#
    )
}

fn emit_log(app: &AppHandle, line: &str, stream: &str) {
    let _ = app.emit(
        "desktop:provision-log",
        ProvisionLogEvent {
            line: line.to_string(),
            stream: stream.to_string(),
        },
    );
}

fn run_command_streaming(
    app: &AppHandle,
    mut cmd: Command,
    stdin_payload: Option<String>,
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

    let app_err = app.clone();
    let stderr_handle = std::thread::spawn(move || {
        let mut lines = Vec::new();
        if let Some(err_stream) = stderr {
            for line in BufReader::new(err_stream).lines().map_while(Result::ok) {
                let clean = line.trim_end().to_string();
                if !clean.is_empty() {
                    emit_log(&app_err, &clean, "stderr");
                    lines.push(clean);
                }
            }
        }
        lines
    });

    let mut logs = Vec::new();
    let mut parsed_json: Option<BootstrapJsonLine> = None;
    if let Some(out_stream) = stdout {
        for line in BufReader::new(out_stream).lines().map_while(Result::ok) {
            let clean = line.trim_end().to_string();
            if clean.is_empty() {
                continue;
            }
            if clean.starts_with('{') && clean.ends_with('}') {
                if let Ok(parsed) = serde_json::from_str::<BootstrapJsonLine>(&clean) {
                    parsed_json = Some(parsed);
                    continue;
                }
            }
            emit_log(app, &clean, "stdout");
            logs.push(clean);
        }
    }

    if let Some(h) = stdin_handle {
        let _ = h.join();
    }
    let stderr_lines = stderr_handle.join().unwrap_or_default();
    let status = child
        .wait()
        .map_err(|e| format!("等待部署命令结束失败: {e}"))?;

    logs.extend(stderr_lines.iter().cloned());

    if !status.success() {
        let tail = stderr_lines
            .last()
            .or_else(|| logs.last())
            .cloned()
            .unwrap_or_else(|| format!("命令退出码 {:?}", status.code()));
        return Err(tail);
    }

    Ok((logs, parsed_json))
}

fn release_repo() -> String {
    std::env::var("MANGOSTEEN_REPO")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_RELEASE_REPO.to_string())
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
        });
    }

    let repo = release_repo();
    let has_mgs = find_local_mgs_binary().is_some();
    let installer = if should_fetch_remote_installer(has_mgs, true) {
        resolve_latest_hub_installer(&repo).await.ok()
    } else {
        None
    };
    let script = build_hub_bootstrap_script("127.0.0.1", port, &repo, installer.as_ref());
    let app_clone = app.clone();
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("sh");
        cmd.arg("-s");
        run_command_streaming(&app_clone, cmd, Some(script))
    })
    .await
    .map_err(|e| format!("本机 Hub 部署任务异常: {e}"))??;

    let Some(version) = wait_for_hub_health(&target_url, Duration::from_secs(12)).await else {
        return Err(format!(
            "本机 Hub 启动后健康检查超时（{target_url}/api/health 不可达），请检查部署日志或端口占用"
        ));
    };
    Ok(ProvisionResult {
        ok: true,
        url: parsed
            .as_ref()
            .and_then(|p| p.url.clone())
            .unwrap_or(target_url),
        version: Some(version),
        service_mode: parsed.and_then(|p| p.service_mode),
        logs,
    })
}

pub async fn provision_wsl_hub(
    app: &AppHandle,
    distro: &str,
    port: u16,
    allow_remote_download: bool,
) -> Result<ProvisionResult, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let target_url = format!("http://127.0.0.1:{port}");

    // M1: First probe & wake offline — never query GitHub releases if WSL Hub is already reachable or `mgs` is installed.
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
        });
    }

    emit_log(
        app,
        &format!("正在 WSL2 发行版「{clean_distro}」中检查并启动 Mangosteen Hub..."),
        "stdout",
    );

    let d_probe = clean_distro.clone();
    let has_mgs = tauri::async_runtime::spawn_blocking(move || probe_wsl_mgs_binary(&d_probe))
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .is_some();

    let repo = release_repo();
    let installer = if should_fetch_remote_installer(has_mgs, allow_remote_download) {
        emit_log(app, "未检测到本地 mgs，正在查询最新 Hub 安装包...", "stdout");
        resolve_latest_hub_installer(&repo).await.ok()
    } else {
        None
    };

    let script = build_hub_bootstrap_script("127.0.0.1", port, &repo, installer.as_ref());
    let app_clone = app.clone();
    let distro_owned = clean_distro.clone();
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["-d", &distro_owned, "--", "sh", "-s"]);
        run_command_streaming(&app_clone, cmd, Some(script))
    })
    .await
    .map_err(|e| format!("WSL2 部署任务异常: {e}"))??;

    let Some(version) = wait_for_hub_health(&target_url, Duration::from_secs(15)).await else {
        return Err(format!(
            "WSL2「{clean_distro}」启动完成，但 {target_url}/api/health 仍无法访问，请检查 WSL2 systemd 与 localhost 端口转发"
        ));
    };
    Ok(ProvisionResult {
        ok: true,
        url: parsed
            .as_ref()
            .and_then(|p| p.url.clone())
            .unwrap_or(target_url),
        version: Some(version),
        service_mode: parsed.and_then(|p| p.service_mode),
        logs,
    })
}

pub async fn provision_ssh_hub(
    app: &AppHandle,
    ssh_target: &str,
    remote_port: u16,
    use_tunnel: bool,
) -> Result<ProvisionResult, String> {
    let clean_target = validate_ssh_target(ssh_target)?;
    let bind_host = if use_tunnel { "127.0.0.1" } else { "0.0.0.0" };
    emit_log(
        app,
        &format!("正在通过 SSH 连接 {clean_target} 并部署 Mangosteen Hub（监听 {bind_host}:{remote_port}）..."),
        "stdout",
    );

    let t_probe = clean_target.clone();
    let has_mgs = tauri::async_runtime::spawn_blocking(move || probe_ssh_mgs_binary(&t_probe))
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .is_some();

    let repo = release_repo();
    let installer = if should_fetch_remote_installer(has_mgs, true) {
        resolve_latest_hub_installer(&repo).await.ok()
    } else {
        None
    };
    let script = build_hub_bootstrap_script(bind_host, remote_port, &repo, installer.as_ref());
    let app_clone = app.clone();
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
        run_command_streaming(&app_clone, cmd, Some(script))
    })
    .await
    .map_err(|e| format!("SSH 部署任务异常: {e}"))??;

    let url = if use_tunnel {
        format!("http://127.0.0.1:{remote_port}")
    } else {
        let host_only = clean_target
            .rsplit('@')
            .next()
            .unwrap_or(&clean_target)
            .to_string();
        format!("http://{host_only}:{remote_port}")
    };

    Ok(ProvisionResult {
        ok: parsed.as_ref().and_then(|p| p.ok).unwrap_or(true),
        url,
        version: None,
        service_mode: parsed.and_then(|p| p.service_mode),
        logs,
    })
}

pub async fn provision_wsl_node(
    app: &AppHandle,
    distro: &str,
    hub_url: &str,
    node_id: &str,
    token: &str,
) -> Result<ProvisionResult, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let clean_id = validate_node_identifier(node_id, "节点 ID")?;
    let clean_token = validate_node_identifier(token, "节点 Token")?;
    emit_log(
        app,
        &format!("正在 WSL2「{clean_distro}」中自动接入执行节点 {clean_id}..."),
        "stdout",
    );

    let d_probe = clean_distro.clone();
    let has_mgs = tauri::async_runtime::spawn_blocking(move || probe_wsl_mgs_binary(&d_probe))
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .is_some();

    let repo = release_repo();
    let installer = if should_fetch_remote_installer(has_mgs, true) {
        resolve_latest_hub_installer(&repo).await.ok()
    } else {
        None
    };
    let script =
        build_node_bootstrap_script(hub_url, &clean_id, &clean_token, &repo, installer.as_ref());
    let app_clone = app.clone();
    let distro_owned = clean_distro.clone();
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["-d", &distro_owned, "--", "sh", "-s"]);
        run_command_streaming(&app_clone, cmd, Some(script))
    })
    .await
    .map_err(|e| format!("WSL2 节点接入任务异常: {e}"))??;

    Ok(ProvisionResult {
        ok: true,
        url: hub_url.to_string(),
        version: None,
        service_mode: parsed.and_then(|p| p.service_mode),
        logs,
    })
}

pub async fn provision_ssh_node(
    app: &AppHandle,
    ssh_target: &str,
    hub_url: &str,
    node_id: &str,
    token: &str,
) -> Result<ProvisionResult, String> {
    let clean_target = validate_ssh_target(ssh_target)?;
    if is_loopback_hub_url(hub_url) {
        return Err("远端 SSH 节点无法回连回环地址（127.0.0.1 / localhost），请填写主控 Hub 的局域网或 Tailscale 可达地址".to_string());
    }
    let clean_id = validate_node_identifier(node_id, "节点 ID")?;
    let clean_token = validate_node_identifier(token, "节点 Token")?;
    emit_log(
        app,
        &format!("正在通过 SSH ({clean_target}) 自动接入执行节点 {clean_id}..."),
        "stdout",
    );

    let t_probe = clean_target.clone();
    let has_mgs = tauri::async_runtime::spawn_blocking(move || probe_ssh_mgs_binary(&t_probe))
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .is_some();

    let repo = release_repo();
    let installer = if should_fetch_remote_installer(has_mgs, true) {
        resolve_latest_hub_installer(&repo).await.ok()
    } else {
        None
    };
    let script =
        build_node_bootstrap_script(hub_url, &clean_id, &clean_token, &repo, installer.as_ref());
    let app_clone = app.clone();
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
        run_command_streaming(&app_clone, cmd, Some(script))
    })
    .await
    .map_err(|e| format!("SSH 节点接入任务异常: {e}"))??;

    Ok(ProvisionResult {
        ok: true,
        url: hub_url.to_string(),
        version: None,
        service_mode: parsed.and_then(|p| p.service_mode),
        logs,
    })
}

pub async fn provision_local_node(
    app: &AppHandle,
    hub_url: &str,
    node_id: &str,
    token: &str,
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
        &format!("正在将本机配置为执行节点 {clean_id} 并接入 {hub_url}..."),
        "stdout",
    );

    let repo = release_repo();
    let has_mgs = find_local_mgs_binary().is_some();
    let installer = if should_fetch_remote_installer(has_mgs, true) {
        resolve_latest_hub_installer(&repo).await.ok()
    } else {
        None
    };
    let script =
        build_node_bootstrap_script(hub_url, &clean_id, &clean_token, &repo, installer.as_ref());
    let app_clone = app.clone();
    let (logs, parsed) = tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("sh");
        cmd.arg("-s");
        run_command_streaming(&app_clone, cmd, Some(script))
    })
    .await
    .map_err(|e| format!("本机节点接入任务异常: {e}"))??;

    Ok(ProvisionResult {
        ok: true,
        url: hub_url.to_string(),
        version: None,
        service_mode: parsed.and_then(|p| p.service_mode),
        logs,
    })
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
                "assets": [{ "name": "install.sh", "browser_download_url": "https://example.com/hub-v7.1.0/install.sh" }]
            }),
        ];
        let picked = select_latest_hub_release_installer(&releases).unwrap();
        assert_eq!(picked.tag_name, "hub-v7.1.0");
        assert_eq!(
            picked.install_script_url,
            "https://example.com/hub-v7.1.0/install.sh"
        );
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
        };
        let hub_script = build_hub_bootstrap_script(
            "127.0.0.1",
            4318,
            "tsien-dev/mangosteen",
            Some(&installer),
        );
        assert!(hub_script.contains("service install --host '127.0.0.1' --port 4318"));
        assert!(hub_script.contains("--version 'hub-v7.1.0'"));

        let tricky_url = "http://192.168.1.116:4318/$(whoami)\"`id`";
        let node_script = build_node_bootstrap_script(
            tricky_url,
            "wsl-1",
            "tok_abc",
            "tsien-dev/mangosteen",
            Some(&installer),
        );
        assert!(node_script.contains("--version 'hub-v7.1.0'"));
        assert!(node_script.contains("node install"));
        assert!(!node_script.contains("node service install"));
        assert!(!node_script.contains(&format!("\"\\\"{tricky_url}\\\"\"")));
        let expected_json_arg = shell_single_quote(&serde_json::to_string(tricky_url).unwrap());
        assert!(node_script.contains(&expected_json_arg));
    }
}
