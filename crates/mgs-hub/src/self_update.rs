//! Hub / Node self-update manifest checking, semver comparison, SHA-256 verification,
//! atomic binary replacement (with Windows rename-aside rollback), and service/daemon restart handoff.
//!
//! Mirrors `src/hub/self_update.ts`.

use std::collections::BTreeMap;
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Command as StdCommand, Stdio};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mgs_core::shell::default_hub_port;
use mgs_protocol::{
    DEFAULT_GITHUB_REPO, HUB_PROTOCOL_VERSION, InstallMode, MangosteenError, MangosteenErrorCode,
    MangosteenResult, RuntimeBuildMetadata, current_release_target_name,
    resolve_release_target_name,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::registry::{canonicalize_clean, read_daemon_info_in_hub, resolve_hub_dir};

const DEFAULT_HUB_HOST: &str = "127.0.0.1";

static SHA256_HEX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{64}$").expect("valid sha256 regex"));

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelfUpdateRole {
    #[default]
    Hub,
    Node,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifestBinary {
    pub file: String,
    pub sha256: String,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifest {
    pub schema_version: u32,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<u32>,
    #[serde(default)]
    pub binaries: BTreeMap<String, ReleaseManifestBinary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubVersionInfo {
    pub version: String,
    pub commit: String,
    pub build_time: String,
    pub install_mode: InstallMode,
    pub protocol_version: u32,
    pub platform: String,
    pub arch: String,
    pub target_binary: Option<String>,
    pub service_managed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubUpdateCheckResult {
    pub current_version: String,
    pub current_commit: String,
    pub install_mode: InstallMode,
    pub latest_version: Option<String>,
    pub latest_commit: Option<String>,
    pub update_available: bool,
    pub download_url: Option<String>,
    pub sha256: Option<String>,
    pub checked_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitHubReleaseAsset {
    pub name: Option<String>,
    pub browser_download_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitHubReleaseRecord {
    pub draft: Option<bool>,
    pub prerelease: Option<bool>,
    pub tag_name: Option<String>,
    pub assets: Option<Vec<GitHubReleaseAsset>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectedHubRelease {
    pub tag_name: String,
    pub manifest_url: String,
}

/// Injectable HTTP response for manifest/binary fetches (enables deterministic offline tests).
#[derive(Debug, Clone)]
pub struct UpdateHttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

pub type UpdateFetchFuture =
    Pin<Box<dyn Future<Output = Result<UpdateHttpResponse, String>> + Send>>;
pub type UpdateFetchFn =
    Arc<dyn Fn(String, BTreeMap<String, String>) -> UpdateFetchFuture + Send + Sync>;

pub fn compare_semver(a: &str, b: &str) -> i32 {
    let parse = |v: &str| -> Vec<u64> {
        let stripped = v
            .strip_prefix("hub-v")
            .or_else(|| v.strip_prefix("hub-V"))
            .or_else(|| v.strip_prefix("HUB-v"))
            .or_else(|| v.strip_prefix("HUB-V"))
            .or_else(|| v.strip_prefix('v'))
            .or_else(|| v.strip_prefix('V'))
            .unwrap_or(v);
        let core = stripped.split('-').next().unwrap_or("");
        core.split('.')
            .map(|n| n.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let pa = parse(a);
    let pb = parse(b);
    let len = pa.len().max(pb.len());
    for i in 0..len {
        let da = pa.get(i).copied().unwrap_or(0);
        let db = pb.get(i).copied().unwrap_or(0);
        if da != db {
            return if da > db { 1 } else { -1 };
        }
    }
    0
}

pub fn default_runtime_build_metadata() -> RuntimeBuildMetadata {
    let install_mode = if std::env::var("MANGOSTEEN_INSTALL_MODE").ok().as_deref() == Some("source")
    {
        InstallMode::Source
    } else {
        InstallMode::Binary
    };
    RuntimeBuildMetadata {
        version: option_env!("MANGOSTEEN_BUILD_VERSION")
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(env!("CARGO_PKG_VERSION"))
            .to_string(),
        commit: option_env!("MANGOSTEEN_GIT_COMMIT")
            .unwrap_or("")
            .to_string(),
        build_time: option_env!("MANGOSTEEN_BUILD_TIME")
            .unwrap_or("")
            .to_string(),
        install_mode,
        protocol_version: HUB_PROTOCOL_VERSION,
    }
}

fn current_node_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn current_node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// Checks whether a user/node service installation manifest exists in `hub_dir`.
pub fn is_service_managed_in_hub(hub_dir: &Path, role: SelfUpdateRole) -> bool {
    let file_name = match role {
        SelfUpdateRole::Hub => "service.json",
        SelfUpdateRole::Node => "node_service.json",
    };
    let path = hub_dir.join(file_name);
    let Ok(raw) = fs::read_to_string(&path) else {
        return false;
    };
    serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .is_some_and(|obj| obj.get("schemaVersion").and_then(|v| v.as_u64()) == Some(1))
}

pub fn get_hub_version_info(
    hub_dir: Option<&Path>,
    role: SelfUpdateRole,
    metadata_override: Option<RuntimeBuildMetadata>,
) -> HubVersionInfo {
    let meta = metadata_override.unwrap_or_else(default_runtime_build_metadata);
    let effective_hub_dir = hub_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_hub_dir);
    let service_managed = is_service_managed_in_hub(&effective_hub_dir, role);
    HubVersionInfo {
        version: meta.version,
        commit: meta.commit,
        build_time: meta.build_time,
        install_mode: meta.install_mode,
        protocol_version: meta.protocol_version,
        platform: current_node_platform().to_string(),
        arch: current_node_arch().to_string(),
        target_binary: current_release_target_name().map(ToString::to_string),
        service_managed,
    }
}

pub fn resolve_explicit_manifest_url(manifest_url: Option<&str>) -> Option<String> {
    if let Some(u) = manifest_url.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(u.to_string());
    }
    std::env::var("MANGOSTEEN_UPDATE_MANIFEST_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Selects the newest non-draft Hub release from GitHub Releases API output,
/// ignoring `desktop-v*` releases so Desktop updates never mask Hub releases.
pub fn select_latest_hub_release(releases: &[GitHubReleaseRecord]) -> Option<SelectedHubRelease> {
    for rel in releases {
        if rel.draft == Some(true) {
            continue;
        }
        let tag = rel.tag_name.as_deref().map(str::trim).unwrap_or("");
        if tag.is_empty() || tag.starts_with("desktop-v") {
            continue;
        }
        if let Some(assets) = &rel.assets {
            for asset in assets {
                if asset.name.as_deref() == Some("manifest.json")
                    && let Some(url) = asset
                        .browser_download_url
                        .as_deref()
                        .filter(|s| !s.is_empty())
                {
                    return Some(SelectedHubRelease {
                        tag_name: tag.to_string(),
                        manifest_url: url.to_string(),
                    });
                }
            }
        }
    }
    None
}

async fn default_fetch(
    url: String,
    headers: BTreeMap<String, String>,
    timeout_ms: u64,
) -> Result<UpdateHttpResponse, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .map_err(|e| e.to_string())?;
    let mut req = client.get(&url);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let body = resp.bytes().await.map_err(|e| e.to_string())?.to_vec();
    Ok(UpdateHttpResponse { status, body })
}

async fn fetch_with_impl(
    fetch_fn: Option<&UpdateFetchFn>,
    url: String,
    headers: BTreeMap<String, String>,
    timeout_ms: u64,
) -> Result<UpdateHttpResponse, String> {
    match fetch_fn {
        Some(f) => f(url, headers).await,
        None => default_fetch(url, headers, timeout_ms).await,
    }
}

#[derive(Clone, Default)]
pub struct CheckHubUpdateOptions {
    pub manifest_url: Option<String>,
    pub repo: Option<String>,
    pub fetch_fn: Option<UpdateFetchFn>,
    pub metadata_override: Option<RuntimeBuildMetadata>,
    pub target_name_override: Option<String>,
}

pub async fn check_hub_update(opts: CheckHubUpdateOptions) -> HubUpdateCheckResult {
    let meta = opts
        .metadata_override
        .unwrap_or_else(default_runtime_build_metadata);
    let checked_at = now_millis();
    let repo = opts
        .repo
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            std::env::var("MANGOSTEEN_REPO")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| DEFAULT_GITHUB_REPO.to_string());

    let fail = |msg: String| HubUpdateCheckResult {
        current_version: meta.version.clone(),
        current_commit: meta.commit.clone(),
        install_mode: meta.install_mode,
        latest_version: None,
        latest_commit: None,
        update_available: false,
        download_url: None,
        sha256: None,
        checked_at,
        error: Some(msg),
    };

    let mut manifest_url = resolve_explicit_manifest_url(opts.manifest_url.as_deref());
    let mut resolved_tag: Option<String> = None;

    if manifest_url.is_none() {
        let api_url = format!("https://api.github.com/repos/{repo}/releases?per_page=20");
        let mut headers = BTreeMap::new();
        headers.insert(
            "Accept".to_string(),
            "application/vnd.github+json".to_string(),
        );
        headers.insert(
            "User-Agent".to_string(),
            format!("MangosteenHub/{}", meta.version),
        );
        let rel_resp = match fetch_with_impl(opts.fetch_fn.as_ref(), api_url, headers, 10_000).await
        {
            Ok(r) => r,
            Err(err) => return fail(err),
        };
        if !(200..300).contains(&rel_resp.status) {
            return fail(format!("查询 Hub 发布列表失败 (HTTP {})", rel_resp.status));
        }
        let releases: Vec<GitHubReleaseRecord> =
            serde_json::from_slice(&rel_resp.body).unwrap_or_default();
        let Some(hub_release) = select_latest_hub_release(&releases) else {
            return fail("暂未找到已发布的 Hub 独立版本".to_string());
        };
        manifest_url = Some(hub_release.manifest_url);
        resolved_tag = Some(hub_release.tag_name);
    }

    let mut headers = BTreeMap::new();
    headers.insert("Accept".to_string(), "application/json".to_string());
    let resp = match fetch_with_impl(
        opts.fetch_fn.as_ref(),
        manifest_url.unwrap(),
        headers,
        10_000,
    )
    .await
    {
        Ok(r) => r,
        Err(err) => return fail(err),
    };
    if !(200..300).contains(&resp.status) {
        return fail(format!("拉取版本清单失败 (HTTP {})", resp.status));
    }
    let manifest: ReleaseManifest = match serde_json::from_slice(&resp.body) {
        Ok(m) => m,
        Err(err) => return fail(err.to_string()),
    };

    let latest_version = {
        let v = manifest.version.trim();
        (!v.is_empty()).then(|| v.to_string())
    };
    let latest_commit = manifest
        .commit
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let target_name = opts.target_name_override.or_else(|| {
        resolve_release_target_name(std::env::consts::OS, std::env::consts::ARCH)
            .map(ToString::to_string)
    });
    let target_key = target_name
        .as_deref()
        .map(|t| t.strip_prefix("mgs-").unwrap_or(t));
    let bin_entry = target_key.and_then(|k| manifest.binaries.get(k));

    let download_url = bin_entry.and_then(|entry| {
        entry.url.clone().or_else(|| {
            resolved_tag.as_ref().map(|tag| {
                format!(
                    "https://github.com/{repo}/releases/download/{tag}/{}",
                    entry.file
                )
            })
        })
    });

    let mut update_available = false;
    if let Some(ref lv) = latest_version {
        let cmp = compare_semver(lv, &meta.version);
        if cmp > 0 {
            update_available = true;
        } else if cmp == 0
            && let Some(ref lc) = latest_commit
            && !meta.commit.is_empty()
            && !lc.starts_with(&meta.commit)
            && !meta.commit.starts_with(lc.as_str())
        {
            update_available = true;
        }
    }

    HubUpdateCheckResult {
        current_version: meta.version,
        current_commit: meta.commit,
        install_mode: meta.install_mode,
        latest_version,
        latest_commit,
        update_available,
        download_url,
        sha256: bin_entry.map(|e| e.sha256.clone()),
        checked_at,
        error: None,
    }
}

pub fn shell_quote_posix(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

pub fn quote_powershell_single(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

pub fn build_unmanaged_restart_shell_command(
    old_pid: u32,
    cmd: &str,
    args: &[String],
    log_file: Option<&str>,
) -> String {
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(shell_quote_posix(cmd));
    for a in args {
        parts.push(shell_quote_posix(a));
    }
    let exec_line = parts.join(" ");
    let redirect = match log_file {
        Some(lf) => format!(">> {} 2>&1", shell_quote_posix(lf)),
        None => ">/dev/null 2>&1".to_string(),
    };
    format!(
        "i=0; while [ \"$i\" -lt 100 ] && kill -0 {old_pid} 2>/dev/null; do sleep 0.1; i=$((i+1)); done; \
         unset MANGOSTEEN_HUB_PID INVOCATION_ID XPC_SERVICE_NAME; \
         exec {exec_line} </dev/null {redirect}"
    )
}

pub fn build_unmanaged_restart_powershell_command(
    old_pid: u32,
    cmd: &str,
    args: &[String],
    log_file: Option<&str>,
) -> String {
    let arg_list = args
        .iter()
        .map(|a| quote_powershell_single(a))
        .collect::<Vec<_>>()
        .join(", ");
    let redirect = match log_file {
        Some(lf) => format!(
            " -RedirectStandardOutput {} -RedirectStandardError {}",
            quote_powershell_single(lf),
            quote_powershell_single(lf)
        ),
        None => String::new(),
    };
    format!(
        "for ($i = 0; $i -lt 100; $i++) {{ if (-not (Get-Process -Id {old_pid} -ErrorAction SilentlyContinue)) {{ break }}; Start-Sleep -Milliseconds 100 }}; \
         Remove-Item Env:MANGOSTEEN_HUB_PID -ErrorAction SilentlyContinue; \
         Start-Process -FilePath {} -ArgumentList @({arg_list}) -WindowStyle Hidden{redirect}",
        quote_powershell_single(cmd)
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplaceBinaryResult {
    pub backup_path: Option<PathBuf>,
}

/// Atomically replaces an executable on disk. On Windows (`platform == "win32"`), renames
/// the running executable aside to `<execPath>.old` before moving the staged binary into place,
/// rolling back if the final rename fails.
pub fn replace_binary_atomic(
    exec_path: &Path,
    bytes: &[u8],
    platform_override: Option<&str>,
    pid_override: Option<u32>,
) -> std::io::Result<ReplaceBinaryResult> {
    let platform = platform_override.unwrap_or(current_node_platform());
    let pid = pid_override.unwrap_or_else(std::process::id);

    let mut tmp_os = exec_path.as_os_str().to_os_string();
    tmp_os.push(format!(".upgrade.{pid}"));
    let tmp_path = PathBuf::from(tmp_os);

    fs::write(&tmp_path, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o755))?;
    }

    if platform != "win32" {
        fs::rename(&tmp_path, exec_path)?;
        return Ok(ReplaceBinaryResult { backup_path: None });
    }

    let mut bak_os = exec_path.as_os_str().to_os_string();
    bak_os.push(".old");
    let backup_path = PathBuf::from(bak_os);
    if backup_path.exists() {
        let _ = fs::remove_file(&backup_path);
    }
    fs::rename(exec_path, &backup_path)?;
    if let Err(err) = fs::rename(&tmp_path, exec_path) {
        if !exec_path.exists() && backup_path.exists() {
            let _ = fs::rename(&backup_path, exec_path);
        }
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(ReplaceBinaryResult {
        backup_path: Some(backup_path),
    })
}

/// Best-effort removal of a stale `<execPath>.old` left behind by a Windows rename-aside self-update.
pub fn cleanup_stale_upgrade_backup(exec_path: Option<&Path>) {
    let owned;
    let path = match exec_path {
        Some(p) => p,
        None => match std::env::current_exe() {
            Ok(p) => {
                owned = p;
                &owned
            }
            Err(_) => return,
        },
    };
    let resolved = canonicalize_clean(path).unwrap_or_else(|_| path.to_path_buf());
    let mut old_os = resolved.as_os_str().to_os_string();
    old_os.push(".old");
    let old_path = PathBuf::from(old_os);
    if old_path.exists() {
        let _ = fs::remove_file(old_path);
    }
}

pub fn build_service_restart_sub_args(role: SelfUpdateRole) -> Vec<String> {
    match role {
        SelfUpdateRole::Node => vec!["node".to_string(), "restart".to_string()],
        SelfUpdateRole::Hub => vec!["service".to_string(), "restart".to_string()],
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelfSpawnArgs {
    pub cmd: String,
    pub args: Vec<String>,
}

pub fn build_self_spawn_args(
    sub_args: &[String],
    exec_path_override: Option<&str>,
) -> SelfSpawnArgs {
    let cmd = exec_path_override
        .map(ToString::to_string)
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .map(|p| p.to_string_lossy().into_owned())
        })
        .unwrap_or_else(|| "mgs".to_string());
    SelfSpawnArgs {
        cmd,
        args: sub_args.to_vec(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RestartStrategy {
    Service,
    Daemon,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRestartResult {
    pub scheduled: bool,
    pub strategy: RestartStrategy,
    pub previous_pid: u32,
}

pub type SpawnRestartFn =
    Arc<dyn Fn(&str, &[String], &BTreeMap<String, String>) -> Result<(), String> + Send + Sync>;
pub type OnShutdownFn = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone, Default)]
pub struct ScheduleHubRestartOptions {
    pub hub_dir: Option<PathBuf>,
    pub delay_ms: Option<u64>,
    pub role: SelfUpdateRole,
    pub hostname: Option<String>,
    pub port: Option<u16>,
    pub root: Option<String>,
    pub on_shutdown: Option<OnShutdownFn>,
    pub spawn_fn: Option<SpawnRestartFn>,
    pub exec_path_override: Option<String>,
}

fn default_spawn_detached(
    cmd: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
) -> Result<(), String> {
    let mut command = StdCommand::new(cmd);
    command
        .args(args)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        command.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
    }
    command.spawn().map(|_| ()).map_err(|e| e.to_string())
}

pub fn schedule_hub_restart(opts: ScheduleHubRestartOptions) -> ScheduleRestartResult {
    let delay_ms = opts.delay_ms.unwrap_or(350);
    let role = opts.role;
    let previous_pid = std::process::id();
    let hub_dir = opts.hub_dir.clone().unwrap_or_else(resolve_hub_dir);
    let strategy = if is_service_managed_in_hub(&hub_dir, role) {
        RestartStrategy::Service
    } else {
        RestartStrategy::Daemon
    };

    let spawn_impl = opts.spawn_fn.clone();
    let hub_dir_override = opts.hub_dir.clone();

    if strategy == RestartStrategy::Service {
        let sub_args = build_service_restart_sub_args(role);
        let SelfSpawnArgs { cmd, args } =
            build_self_spawn_args(&sub_args, opts.exec_path_override.as_deref());
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(delay_ms));
            let mut env: BTreeMap<String, String> = std::env::vars().collect();
            if let Some(hd) = hub_dir_override {
                env.insert(
                    "MANGOSTEEN_HUB_DIR".to_string(),
                    hd.to_string_lossy().into_owned(),
                );
            }
            let _ = match spawn_impl {
                Some(ref f) => f(&cmd, &args, &env),
                None => default_spawn_detached(&cmd, &args, &env),
            };
        });
        return ScheduleRestartResult {
            scheduled: true,
            strategy,
            previous_pid,
        };
    }

    let daemon = if role == SelfUpdateRole::Hub {
        read_daemon_info_in_hub(&hub_dir)
    } else {
        None
    };
    let bind_host = opts
        .hostname
        .or_else(|| daemon.as_ref().map(|d| d.hostname.clone()))
        .unwrap_or_else(|| DEFAULT_HUB_HOST.to_string());
    let bind_port = opts
        .port
        .or_else(|| daemon.as_ref().map(|d| d.port))
        .unwrap_or_else(|| default_hub_port(None));

    let sub_args = match role {
        SelfUpdateRole::Node => vec!["node".to_string(), "run".to_string()],
        SelfUpdateRole::Hub => {
            let mut a = vec![
                "serve".to_string(),
                "--hub".to_string(),
                "--host".to_string(),
                bind_host,
                "--port".to_string(),
                bind_port.to_string(),
            ];
            if let Some(r) = opts.root {
                a.push("--root".to_string());
                a.push(r);
            }
            a
        }
    };
    let SelfSpawnArgs { cmd, args } =
        build_self_spawn_args(&sub_args, opts.exec_path_override.as_deref());
    let log_file = hub_dir
        .join(match role {
            SelfUpdateRole::Node => "node.log",
            SelfUpdateRole::Hub => "daemon.log",
        })
        .to_string_lossy()
        .into_owned();
    let is_win = cfg!(windows);
    let handoff_cmd = if is_win {
        build_unmanaged_restart_powershell_command(previous_pid, &cmd, &args, Some(&log_file))
    } else {
        build_unmanaged_restart_shell_command(previous_pid, &cmd, &args, Some(&log_file))
    };
    let on_shutdown = opts.on_shutdown.clone();

    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(delay_ms));
        let mut env: BTreeMap<String, String> = std::env::vars().collect();
        if let Some(hd) = hub_dir_override {
            env.insert(
                "MANGOSTEEN_HUB_DIR".to_string(),
                hd.to_string_lossy().into_owned(),
            );
        }
        env.remove("MANGOSTEEN_HUB_PID");
        env.remove("INVOCATION_ID");
        env.remove("XPC_SERVICE_NAME");

        let (shell_cmd, shell_args) = if is_win {
            (
                "powershell.exe",
                vec![
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-WindowStyle".to_string(),
                    "Hidden".to_string(),
                    "-Command".to_string(),
                    handoff_cmd,
                ],
            )
        } else {
            ("sh", vec!["-c".to_string(), handoff_cmd])
        };

        let spawned = match spawn_impl {
            Some(ref f) => f(shell_cmd, &shell_args, &env),
            None => default_spawn_detached(shell_cmd, &shell_args, &env),
        };
        if spawned.is_err() {
            return;
        }
        if let Some(ref cb) = on_shutdown {
            cb();
        }
        if spawn_impl.is_none() {
            std::thread::sleep(Duration::from_millis(100));
            std::process::exit(0);
        }
    });

    ScheduleRestartResult {
        scheduled: true,
        strategy,
        previous_pid,
    }
}

#[derive(Clone, Default)]
pub struct PerformHubUpgradeOptions {
    pub hub_dir: Option<PathBuf>,
    pub role: SelfUpdateRole,
    pub manifest_url: Option<String>,
    pub repo: Option<String>,
    pub fetch_fn: Option<UpdateFetchFn>,
    pub skip_restart: bool,
    pub hostname: Option<String>,
    pub port: Option<u16>,
    pub root: Option<String>,
    pub on_shutdown: Option<OnShutdownFn>,
    pub metadata_override: Option<RuntimeBuildMetadata>,
    pub target_name_override: Option<String>,
    pub exec_path_override: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerformHubUpgradeResult {
    pub ok: bool,
    pub mode: InstallMode,
    pub previous_version: String,
    pub target_version: Option<String>,
    pub previous_pid: u32,
    pub restarting: bool,
    pub message: String,
}

pub async fn perform_hub_upgrade(
    opts: PerformHubUpgradeOptions,
) -> MangosteenResult<PerformHubUpgradeResult> {
    let meta = opts
        .metadata_override
        .clone()
        .unwrap_or_else(default_runtime_build_metadata);
    let role = opts.role;
    let label = match role {
        SelfUpdateRole::Node => "节点",
        SelfUpdateRole::Hub => "Hub",
    };

    if meta.install_mode == InstallMode::Binary {
        let check = check_hub_update(CheckHubUpdateOptions {
            manifest_url: opts.manifest_url.clone(),
            repo: opts.repo.clone(),
            fetch_fn: opts.fetch_fn.clone(),
            metadata_override: Some(meta.clone()),
            target_name_override: opts.target_name_override.clone(),
        })
        .await;
        if let Some(err) = check.error {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                err,
            ));
        }
        if !check.update_available {
            if let Some(ref lv) = check.latest_version
                && compare_semver(lv, &meta.version) < 0
            {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    format!(
                        "远端发布版本 (v{lv}) 低于当前版本 (v{})，已拒绝降级",
                        meta.version
                    ),
                ));
            }
            return Ok(PerformHubUpgradeResult {
                ok: true,
                mode: InstallMode::Binary,
                previous_version: meta.version.clone(),
                target_version: check.latest_version,
                previous_pid: std::process::id(),
                restarting: false,
                message: format!("当前{label} (v{}) 已是最新版本，无需升级", meta.version),
            });
        }
        let Some(download_url) = check.download_url else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CapabilityUnsupported,
                format!(
                    "未找到适配当前平台 ({}-{}) 的安装包",
                    current_node_platform(),
                    current_node_arch()
                ),
            ));
        };

        let resp = fetch_with_impl(
            opts.fetch_fn.as_ref(),
            download_url,
            BTreeMap::new(),
            120_000,
        )
        .await
        .map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("下载新版本失败: {err}"),
            )
        })?;
        if !(200..300).contains(&resp.status) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("下载新版本失败 (HTTP {})", resp.status),
            ));
        }
        let Some(expected_sha) = check
            .sha256
            .as_deref()
            .map(str::trim)
            .filter(|s| SHA256_HEX_RE.is_match(s))
        else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "发布清单缺少有效的 SHA256 校验值，已中止升级",
            ));
        };
        let actual = hex::encode(Sha256::digest(&resp.body));
        if !actual.eq_ignore_ascii_case(expected_sha) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "下载文件 SHA256 校验失败，已中止升级",
            ));
        }

        let exec_path = match opts.exec_path_override {
            Some(p) => p,
            None => {
                let exe = std::env::current_exe().map_err(|err| {
                    MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        format!("无法定位当前可执行文件: {err}"),
                    )
                })?;
                canonicalize_clean(&exe).unwrap_or(exe)
            }
        };
        replace_binary_atomic(&exec_path, &resp.body, None, None).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("替换二进制文件失败: {err}"),
            )
        })?;

        let restarting = !opts.skip_restart;
        if restarting {
            schedule_hub_restart(ScheduleHubRestartOptions {
                hub_dir: opts.hub_dir,
                delay_ms: None,
                role,
                hostname: opts.hostname,
                port: opts.port,
                root: opts.root,
                on_shutdown: opts.on_shutdown,
                spawn_fn: None,
                exec_path_override: None,
            });
        }
        let target_label = check.latest_version.as_deref().unwrap_or("最新版本");
        return Ok(PerformHubUpgradeResult {
            ok: true,
            mode: InstallMode::Binary,
            previous_version: meta.version,
            target_version: check.latest_version.clone(),
            previous_pid: std::process::id(),
            restarting,
            message: format!("已升级{label}至 {target_label}，正在重启服务…"),
        });
    }

    // Source-mode upgrade: verify clean git worktree and fast-forward pull.
    let source_root = opts
        .root
        .as_deref()
        .map(PathBuf::from)
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let status_out = StdCommand::new("git")
        .args(["status", "--porcelain"])
        .current_dir(&source_root)
        .output()
        .map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("源码拉取更新失败：{err}"),
            )
        })?;
    if !status_out.status.success() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!(
                "源码拉取更新失败：{}",
                String::from_utf8_lossy(&status_out.stderr).trim()
            ),
        ));
    }
    if !String::from_utf8_lossy(&status_out.stdout)
        .trim()
        .is_empty()
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::Conflict,
            "源码目录存在未提交改动，请先提交或暂存后再执行自动升级",
        ));
    }
    let pull_out = StdCommand::new("git")
        .args(["pull", "--ff-only"])
        .current_dir(&source_root)
        .output()
        .map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("源码拉取更新失败：{err}"),
            )
        })?;
    if !pull_out.status.success() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!(
                "源码拉取更新失败：{}",
                String::from_utf8_lossy(&pull_out.stderr).trim()
            ),
        ));
    }

    let restarting = !opts.skip_restart;
    if restarting {
        schedule_hub_restart(ScheduleHubRestartOptions {
            hub_dir: opts.hub_dir,
            delay_ms: None,
            role,
            hostname: opts.hostname,
            port: opts.port,
            root: opts.root,
            on_shutdown: opts.on_shutdown,
            spawn_fn: None,
            exec_path_override: None,
        });
    }
    Ok(PerformHubUpgradeResult {
        ok: true,
        mode: InstallMode::Source,
        previous_version: meta.version,
        target_version: None,
        previous_pid: std::process::id(),
        restarting,
        message: format!("已拉取最新源码并刷新依赖，正在重启{label}服务…"),
    })
}
