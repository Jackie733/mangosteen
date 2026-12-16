use crate::editors::detect_wsl_distros;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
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
    match parsed.host_str().map(str::to_ascii_lowercase).as_deref() {
        Some("127.0.0.1" | "localhost" | "::1" | "[::1]" | "0.0.0.0") => true,
        Some(host) if host.starts_with("127.") => true,
        _ => false,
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
        // macOS GUI apps inherit a minimal PATH and users default to zsh, so probe the user's
        // login shell (e.g. /bin/zsh) before falling back to /bin/sh.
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
        .map(str::to_string)
        .or_else(|| {
            body.get("schemaVersion")
                .and_then(|v| v.as_u64())
                .map(|s| format!("v{s}"))
        });
    Some(version.unwrap_or_else(|| "7".to_string()))
}

/// Checks if a Hub is reachable (either `/api/health` 200 OK or `/api/auth/status` 200 OK for LAN-password Hubs).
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
/// All dynamic values (including `hub_url`) are single-quoted and pre-serialized to JSON so no shell syntax can ever execute.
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

    let stdin_handle = if let (Some(mut stdin_pipe), Some(payload)) = (child.stdin.take(), stdin_payload) {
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
    let installer = if find_local_mgs_binary().is_some() {
        None
    } else {
        resolve_latest_hub_installer(&repo).await.ok()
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
        url: parsed.as_ref().and_then(|p| p.url.clone()).unwrap_or(target_url),
        version: Some(version),
        service_mode: parsed.and_then(|p| p.service_mode),
        logs,
    })
}

pub async fn provision_wsl_hub(
    app: &AppHandle,
    distro: &str,
    port: u16,
) -> Result<ProvisionResult, String> {
    let clean_distro = validate_wsl_distro_name(distro)?;
    let target_url = format!("http://127.0.0.1:{port}");
    if let Some(version) = probe_hub_health(&target_url).await {
        emit_log(app, &format!("检测到 WSL2 Hub 已就绪 (v{version})"), "stdout");
        return Ok(ProvisionResult {
            ok: true,
            url: target_url,
            version: Some(version),
            service_mode: Some("existing".to_string()),
            logs: vec!["已复用运行中的 WSL2 Hub".to_string()],
        });
    }

    emit_log(app, &format!("正在 WSL2 发行版「{clean_distro}」中准备 Mangosteen Hub..."), "stdout");
    let repo = release_repo();
    let installer = resolve_latest_hub_installer(&repo).await.ok();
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
            "WSL2「{clean_distro}」部署完成，但 {target_url}/api/health 仍无法访问，请检查 WSL2 systemd 与 localhost 端口转发"
        ));
    };
    Ok(ProvisionResult {
        ok: true,
        url: parsed.as_ref().and_then(|p| p.url.clone()).unwrap_or(target_url),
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

    let repo = release_repo();
    let installer = resolve_latest_hub_installer(&repo).await.ok();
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

    let repo = release_repo();
    let installer = resolve_latest_hub_installer(&repo).await.ok();
    let script = build_node_bootstrap_script(hub_url, &clean_id, &clean_token, &repo, installer.as_ref());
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

    let repo = release_repo();
    let installer = resolve_latest_hub_installer(&repo).await.ok();
    let script = build_node_bootstrap_script(hub_url, &clean_id, &clean_token, &repo, installer.as_ref());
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
    let installer = if find_local_mgs_binary().is_some() {
        None
    } else {
        resolve_latest_hub_installer(&repo).await.ok()
    };
    let script = build_node_bootstrap_script(hub_url, &clean_id, &clean_token, &repo, installer.as_ref());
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

/// Manages an active local `ssh -L` tunnel for the current `RemoteSsh` Hub profile.
struct ActiveTunnel {
    profile_id: String,
    ssh_target: String,
    remote_port: u16,
    local_port: u16,
    child: Child,
}

pub struct SshTunnelManager {
    inner: Mutex<Option<ActiveTunnel>>,
}

impl Default for SshTunnelManager {
    fn default() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }
}

impl Drop for SshTunnelManager {
    fn drop(&mut self) {
        self.stop_active();
    }
}

impl SshTunnelManager {
    pub fn stop_active(&self) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(mut active) = guard.take() {
            let _ = active.child.kill();
            let _ = active.child.wait();
        }
    }

    /// Ensures a live SSH port-forward tunnel exists matching `(profile_id, ssh_target, remote_port)`.
    /// Reuses an active tunnel only when all three match; otherwise tears down the old tunnel first.
    pub fn ensure_tunnel(
        &self,
        profile_id: &str,
        ssh_target: &str,
        remote_port: u16,
    ) -> Result<String, String> {
        let clean_target = validate_ssh_target(ssh_target)?;
        {
            let mut guard = self.inner.lock().unwrap();
            if let Some(active) = guard.as_mut() {
                if active.profile_id == profile_id
                    && active.ssh_target == clean_target
                    && active.remote_port == remote_port
                    && matches!(active.child.try_wait(), Ok(None))
                {
                    return Ok(format!("http://127.0.0.1:{}", active.local_port));
                }
            }
            if let Some(mut prev) = guard.take() {
                let _ = prev.child.kill();
                let _ = prev.child.wait();
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("分配本地 SSH 隧道端口失败: {e}"))?;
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
            if let Ok(Some(status)) = child.try_wait() {
                let mut err_msg = String::new();
                if let Some(mut stderr) = child.stderr.take() {
                    let _ = std::io::Read::read_to_string(&mut stderr, &mut err_msg);
                }
                let reason = err_msg.trim();
                return Err(if reason.is_empty() {
                    format!("SSH 隧道进程提前退出 ({status})")
                } else {
                    format!("SSH 隧道建立失败: {reason}")
                });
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
            return Err(format!("等待 SSH 隧道 ({clean_target} -> 127.0.0.1:{remote_port}) 超时"));
        }

        let mut guard = self.inner.lock().unwrap();
        *guard = Some(ActiveTunnel {
            profile_id: profile_id.to_string(),
            ssh_target: clean_target,
            remote_port,
            local_port,
            child,
        });

        Ok(format!("http://127.0.0.1:{local_port}"))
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
        assert_eq!(validate_ssh_target("tsien@192.168.1.116").unwrap(), "tsien@192.168.1.116");
        assert_eq!(validate_ssh_target("my-dev-box").unwrap(), "my-dev-box");
        assert!(validate_ssh_target("").is_err());
        assert!(validate_ssh_target("-oProxyCommand=evil").is_err());
        assert!(validate_ssh_target("host; rm -rf /").is_err());
        assert!(validate_ssh_target("host $(whoami)").is_err());
    }

    #[test]
    fn detects_loopback_hub_urls_strictly() {
        assert!(is_loopback_hub_url("http://127.0.0.1:4318"));
        assert!(is_loopback_hub_url("http://localhost:4318"));
        assert!(is_loopback_hub_url("http://[::1]:4318"));
        assert!(is_loopback_hub_url("http://0.0.0.0:4318"));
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
        assert_eq!(picked.install_script_url, "https://example.com/hub-v7.1.0/install.sh");
    }

    #[test]
    fn compares_desktop_semver_correctly() {
        assert_eq!(compare_semver("desktop-v0.3.0", "0.2.0"), std::cmp::Ordering::Greater);
        assert_eq!(compare_semver("0.2.0", "0.2.0"), std::cmp::Ordering::Equal);
        assert_eq!(compare_semver("0.1.9", "0.2.0"), std::cmp::Ordering::Less);
    }

    #[test]
    fn builds_hub_and_node_bootstrap_scripts_safely_without_raw_url_interpolation() {
        let installer = ResolvedHubReleaseInstaller {
            tag_name: "hub-v7.1.0".into(),
            install_script_url: "https://github.com/tsien-dev/mangosteen/releases/download/hub-v7.1.0/install.sh".into(),
        };
        let hub_script = build_hub_bootstrap_script("127.0.0.1", 4318, "tsien-dev/mangosteen", Some(&installer));
        assert!(hub_script.contains("service install --host '127.0.0.1' --port 4318"));
        assert!(hub_script.contains("--version 'hub-v7.1.0'"));

        // Malicious URL path with shell command substitution and double quotes must stay single-quoted!
        let tricky_url = "http://192.168.1.116:4318/$(whoami)\"`id`";
        let node_script = build_node_bootstrap_script(tricky_url, "wsl-1", "tok_abc", "tsien-dev/mangosteen", Some(&installer));
        assert!(node_script.contains("--version 'hub-v7.1.0'"));
        assert!(node_script.contains("node install"));
        assert!(!node_script.contains("node service install"));
        assert!(!node_script.contains(&format!("\"\\\"{tricky_url}\\\"\"")));
        let expected_json_arg = shell_single_quote(&serde_json::to_string(tricky_url).unwrap());
        assert!(node_script.contains(&expected_json_arg));
    }
}
