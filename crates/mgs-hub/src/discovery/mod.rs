//! Harness discovery (Codex CLI, Antigravity `agy`, Custom ACP agents), durable probe
//! snapshot caching, execution identity invalidation, and cross-platform executable lookup.
//!
//! Mirrors `src/hub/discovery.ts`.

pub mod capabilities;
pub mod catalog;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mgs_core::fs::{
    AtomicWriteOptions, NamedAdvisoryLockOptions, atomic_write_json, read_json_strict,
    with_named_advisory_lock,
};
use mgs_core::process_tree::{
    KillProcessTreeOptions, configure_tokio_process_group, kill_tokio_child_process_tree,
};
use mgs_core::shell::{ShellResolveDeps, resolve_command_spawn, which_in_path};
use mgs_protocol::RunBillingMode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::process::Command as TokioCommand;
use tokio_util::sync::CancellationToken;

use crate::acp_config::{
    AcpConfigStatus, acp_config_path, format_custom_acp_model_id, try_read_acp_config_status,
};
use crate::discovery::capabilities::{
    CapabilityIndex, CustomAcpAgentEffortDefaults, CustomAcpEffortOverride,
    ResolveCustomAcpModelEffortInput, classify_tier, create_capability_index, enrich_codex_index,
    merge_models, normalize_agy_models, resolve_custom_acp_model_effort,
};
use crate::discovery::catalog::{
    agy_default_models, detect_agy_billing_mode, detect_codex_billing_mode,
    get_local_catalog_fingerprint, parse_agy_cli_output, parse_codex_models,
};
use crate::harness_slash_commands::builtin_slash_commands_for_harness;
use crate::registry::{canonicalize_clean, resolve_hub_dir};
use crate::types::{
    DiscoveredModel, DiscoveredModelSource, DiscoveredModelTier, HARNESS_IDS, HarnessId,
    HarnessInfo,
};

pub use crate::discovery::capabilities::{
    ModelCapabilityMeta, classify_tier as classify_model_tier,
};
pub use crate::discovery::catalog::get_local_catalog_fingerprint as local_catalog_fingerprint;

pub type WhichLookupFn = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
pub type RunCmdResult = (i32, String);
pub type RunCmdFuture = Pin<Box<dyn Future<Output = RunCmdResult> + Send>>;
pub type RunCmdFn = Arc<dyn Fn(String, Vec<String>, u64) -> RunCmdFuture + Send + Sync>;

#[derive(Clone, Default)]
pub struct ProbeDependencies {
    pub home_dir: Option<PathBuf>,
    /// `None` = auto-resolve (use `resolve_hub_dir()` unless test overrides are supplied);
    /// `Some(None)` = explicitly disable snapshot disk cache;
    /// `Some(Some(dir))` = explicit hub directory.
    pub hub_dir: Option<Option<PathBuf>>,
    pub which: Option<WhichLookupFn>,
    pub run_cmd: Option<RunCmdFn>,
    pub cancel: Option<CancellationToken>,
}

pub fn default_which_for_platform(
    cmd: &str,
    platform: Option<&str>,
    home_override: Option<&Path>,
    env_override: Option<&HashMap<String, String>>,
) -> Option<String> {
    if let Some(found) = which_in_path(cmd) {
        return Some(found);
    }

    let current_platform = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let platform = platform.unwrap_or(current_platform);
    let owned_home;
    let home = match home_override {
        Some(h) => h,
        None => {
            owned_home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
            &owned_home
        }
    };
    let env_get = |k: &str| -> Option<String> {
        match env_override {
            Some(map) => map.get(k).cloned(),
            None => std::env::var(k).ok(),
        }
    };

    if platform == "win32" {
        let has_ext = Path::new(cmd).extension().is_some();
        let ext_names: Vec<String> = if has_ext {
            vec![cmd.to_string()]
        } else {
            vec![
                format!("{cmd}.exe"),
                format!("{cmd}.cmd"),
                format!("{cmd}.bat"),
                cmd.to_string(),
            ]
        };
        let mut dirs_to_check: Vec<String> = Vec::new();
        if let Some(lad) = env_get("LOCALAPPDATA").filter(|s| !s.is_empty()) {
            dirs_to_check.push(format!(r"{lad}\Mangosteen\bin"));
        }
        let home_str = home.to_string_lossy();
        dirs_to_check.push(format!(r"{home_str}\.bun\bin"));
        if let Some(appdata) = env_get("APPDATA").filter(|s| !s.is_empty()) {
            dirs_to_check.push(format!(r"{appdata}\npm"));
        }
        dirs_to_check.push(format!(r"{home_str}\.local\bin"));
        dirs_to_check.push(format!(r"{home_str}\scoop\shims"));
        if let Some(lad) = env_get("LOCALAPPDATA").filter(|s| !s.is_empty()) {
            dirs_to_check.push(format!(r"{lad}\Programs\Antigravity\resources\app\bin"));
        }
        for dir in dirs_to_check {
            for name in &ext_names {
                let candidate = format!(r"{dir}\{name}");
                if fs::metadata(&candidate).is_ok_and(|m| m.is_file()) {
                    return Some(candidate);
                }
            }
        }
        return None;
    }

    let mut extra_dirs: Vec<PathBuf> = vec![
        home.join(".local/share/mise/shims"),
        home.join(".local/bin"),
        home.join(".bun/bin"),
        home.join(".volta/bin"),
        home.join(".vite-plus/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    for version_parent in [
        home.join(".vite-plus/js_runtime/node"),
        home.join(".nvm/versions/node"),
    ] {
        if let Ok(read_dir) = fs::read_dir(&version_parent) {
            let mut entries: Vec<String> = read_dir
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect();
            entries.sort();
            entries.reverse();
            for entry in entries {
                extra_dirs.push(version_parent.join(entry).join("bin"));
            }
        }
    }

    for dir in extra_dirs {
        let candidate = dir.join(cmd);
        let Ok(meta) = fs::metadata(&candidate) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if (meta.permissions().mode() & 0o111) == 0 {
                continue;
            }
        }
        return Some(candidate.to_string_lossy().into_owned());
    }
    None
}

fn default_which(cmd: &str) -> Option<String> {
    default_which_for_platform(cmd, None, None, None)
}

async fn default_run_cmd(
    cmd: String,
    args: Vec<String>,
    timeout_ms: u64,
    cancel: Option<CancellationToken>,
) -> RunCmdResult {
    if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
        return (1, String::new());
    }
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let cmd_dir = if Path::new(&cmd).is_absolute() {
        Path::new(&cmd)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default()
    } else {
        PathBuf::new()
    };

    let mut extra_dirs: Vec<PathBuf> = Vec::new();
    if !cmd_dir.as_os_str().is_empty() {
        extra_dirs.push(cmd_dir);
    }
    if cfg!(windows) {
        if let Ok(lad) = std::env::var("LOCALAPPDATA")
            && !lad.is_empty()
        {
            extra_dirs.push(PathBuf::from(lad).join("Mangosteen").join("bin"));
        }
        extra_dirs.push(home.join(".bun").join("bin"));
        if let Ok(appdata) = std::env::var("APPDATA")
            && !appdata.is_empty()
        {
            extra_dirs.push(PathBuf::from(appdata).join("npm"));
        }
        extra_dirs.push(home.join(".local").join("bin"));
    } else {
        extra_dirs.push(home.join(".local/bin"));
        extra_dirs.push(PathBuf::from("/opt/homebrew/bin"));
        extra_dirs.push(PathBuf::from("/usr/local/bin"));
    }

    let existing_path = std::env::var_os("PATH").unwrap_or_default();
    let mut seen_paths = HashSet::new();
    let mut all_paths: Vec<PathBuf> = Vec::new();
    for p in extra_dirs
        .into_iter()
        .chain(std::env::split_paths(&existing_path))
    {
        if !p.as_os_str().is_empty() && seen_paths.insert(p.clone()) {
            all_paths.push(p);
        }
    }
    let merged_path = std::env::join_paths(all_paths).unwrap_or(existing_path);

    let Ok(resolved) = resolve_command_spawn(&cmd, &args, &ShellResolveDeps::default()) else {
        return (1, String::new());
    };

    let mut command = TokioCommand::new(&resolved.command);
    command
        .args(&resolved.args)
        .env("PATH", merged_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_tokio_process_group(&mut command);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let Ok(mut child) = command.spawn() else {
        return (1, String::new());
    };

    let stdout_pipe = child.stdout.take();
    let read_stdout = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let mut chunk = [0u8; 8192];
            while buf.len() < 2 * 1024 * 1024 {
                match pipe.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let take = n.min(2 * 1024 * 1024 - buf.len());
                        buf.extend_from_slice(&chunk[..take]);
                    }
                }
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    });

    let wait_outcome = match cancel {
        Some(token) => {
            tokio::select! {
                res = tokio::time::timeout(Duration::from_millis(timeout_ms), child.wait()) => res.ok(),
                _ = token.cancelled() => None,
            }
        }
        None => tokio::time::timeout(Duration::from_millis(timeout_ms), child.wait())
            .await
            .ok(),
    };

    match wait_outcome {
        Some(Ok(status)) => {
            let stdout = read_stdout.await.unwrap_or_default();
            let code = status.code().unwrap_or(1);
            (code, stdout)
        }
        _ => {
            kill_tokio_child_process_tree(
                &mut child,
                KillProcessTreeOptions {
                    grace_ms: 500,
                    ..Default::default()
                },
            )
            .await;
            read_stdout.abort();
            (1, String::new())
        }
    }
}

pub fn harnesses_snapshot_path(hub_dir: Option<&Path>) -> PathBuf {
    hub_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_hub_dir)
        .join("harnesses-snapshot.json")
}

const PENDING_NOTE: &str = "模型目录为内置名单，CLI 枚举完成后自动刷新；未验证当前账号可用性";
const STALE_NOTE: &str = "本次 CLI 枚举未成功，已保留上次探测快照";
const FAILED_NOTE: &str = "模型目录来自内置名单（CLI 枚举失败），未验证当前账号可用性";
const RETRY_COOLDOWN_MS: i64 = 30_000;

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeStamp {
    pub identity: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct CachedProbe {
    pub identity: String,
    pub retry_at: Option<i64>,
    pub harness: HarnessInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HarnessesSnapshotFile {
    schema_version: u32,
    saved_at: i64,
    harnesses: Vec<HarnessInfo>,
    probes: HashMap<String, ProbeStamp>,
}

fn is_remote_harness(id: HarnessId) -> bool {
    id == HarnessId::Agy
}

fn probe_args_for(id: HarnessId) -> Vec<String> {
    match id {
        HarnessId::Agy => vec!["models".to_string()],
        _ => Vec::new(),
    }
}

fn has_detected_models(harness: &HarnessInfo) -> bool {
    harness
        .models
        .iter()
        .any(|m| m.source == DiscoveredModelSource::Detected)
}

fn mark_failure(harness: &HarnessInfo) -> HarnessInfo {
    let note = if has_detected_models(harness) {
        STALE_NOTE
    } else {
        FAILED_NOTE
    };
    if harness.note.as_deref() == Some(note) {
        harness.clone()
    } else {
        let mut next = harness.clone();
        next.note = Some(note.to_string());
        next
    }
}

fn read_harnesses_snapshot(file_path: &Path) -> HashMap<HarnessId, CachedProbe> {
    let mut entries = HashMap::new();
    let Ok(raw) = read_json_strict::<HarnessesSnapshotFile>(file_path, 1024 * 1024) else {
        return entries;
    };
    if raw.schema_version != 1 {
        return entries;
    }
    for harness in raw.harnesses {
        if !is_remote_harness(harness.id) || !harness.installed {
            continue;
        }
        let Some(stamp) = raw.probes.get(harness.id.as_str()) else {
            continue;
        };
        if stamp.retry_at.is_none() && !has_detected_models(&harness) {
            continue;
        }
        entries.insert(
            harness.id,
            CachedProbe {
                identity: stamp.identity.clone(),
                retry_at: stamp.retry_at,
                harness,
            },
        );
    }
    entries
}

async fn write_harnesses_snapshot<F>(
    file_path: &Path,
    id: HarnessId,
    entry: CachedProbe,
    is_current: &F,
) -> Option<CachedProbe>
where
    F: Fn() -> bool + Send + Sync,
{
    let mut lock_os = file_path.as_os_str().to_os_string();
    lock_os.push(".lock");
    let lock_path = PathBuf::from(lock_os);
    let file_path_owned = file_path.to_path_buf();

    let lock_opts = NamedAdvisoryLockOptions {
        wait_timeout_ms: Some(250),
        ..Default::default()
    };

    let result = with_named_advisory_lock(&lock_path, lock_opts, || {
        let file_path_inner = file_path_owned.clone();
        let entry_clone = entry.clone();
        async move {
            if !is_current() {
                return Ok(None);
            }
            let mut entries = read_harnesses_snapshot(&file_path_inner);
            let mut final_entry = entry_clone;
            if final_entry.retry_at.is_some()
                && let Some(prev) = entries.get(&id)
                && prev.identity == final_entry.identity
                && has_detected_models(&prev.harness)
                && (!has_detected_models(&final_entry.harness)
                    || prev.harness.detected_at > final_entry.harness.detected_at)
            {
                final_entry.harness = mark_failure(&prev.harness);
            }
            entries.insert(id, final_entry.clone());

            let mut harnesses = Vec::new();
            let mut probes = HashMap::new();
            for (hid, cached) in entries {
                harnesses.push(cached.harness);
                probes.insert(
                    hid.as_str().to_string(),
                    ProbeStamp {
                        identity: cached.identity,
                        retry_at: cached.retry_at,
                    },
                );
            }
            let file = HarnessesSnapshotFile {
                schema_version: 1,
                saved_at: now_millis(),
                harnesses,
                probes,
            };
            atomic_write_json(
                &file_path_inner,
                &file,
                AtomicWriteOptions::with_mode(0o600),
            )?;
            Ok(Some(final_entry))
        }
    })
    .await;

    match result {
        Ok(saved) => saved,
        Err(_) => {
            if is_current() {
                Some(entry)
            } else {
                None
            }
        }
    }
}

fn resolve_snapshot_hub_dir(deps: &ProbeDependencies) -> Option<PathBuf> {
    if let Some(explicit) = &deps.hub_dir {
        return explicit.clone();
    }
    if deps.home_dir.is_some() || deps.which.is_some() || deps.run_cmd.is_some() {
        return None;
    }
    Some(resolve_hub_dir())
}

fn file_identity(file: &Path) -> String {
    let Ok(meta) = fs::metadata(file) else {
        return String::new();
    };
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!(
            "{}:{}:{}:{}:{}",
            meta.dev(),
            meta.ino(),
            meta.len(),
            mtime_ns,
            meta.ctime_nsec()
        )
    }
    #[cfg(not(unix))]
    {
        format!("{}:{}", meta.len(), mtime_ns)
    }
}

fn execution_identity(id: HarnessId, executable: &str, home: &Path) -> String {
    let config_home = std::env::var("XDG_CONFIG_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| home.join(".config").to_string_lossy().into_owned());
    let data_home = std::env::var("XDG_DATA_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| home.join(".local/share").to_string_lossy().into_owned());
    let state_home = std::env::var("XDG_STATE_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| home.join(".local/state").to_string_lossy().into_owned());
    let real_path = canonicalize_clean(Path::new(executable))
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| executable.to_string());
    let provider_context = std::env::var("SSH_CONNECTION")
        .ok()
        .is_some_and(|s| !s.is_empty())
        || std::env::var("SSH_CLIENT")
            .ok()
            .is_some_and(|s| !s.is_empty());

    #[cfg(unix)]
    let euid: Option<u32> = Some(unsafe { libc::geteuid() });
    #[cfg(not(unix))]
    let euid: Option<u32> = None;

    let payload = serde_json::json!([
        id.as_str(),
        executable,
        real_path,
        file_identity(Path::new(&real_path)),
        euid,
        home.to_string_lossy(),
        config_home,
        data_home,
        state_home,
        provider_context,
    ])
    .to_string();
    hex::encode(Sha256::digest(payload.as_bytes()))
}

fn agy_default_model(models: &[DiscoveredModel]) -> Option<String> {
    models
        .iter()
        .find(|m| m.id == "gemini-4-argon")
        .or_else(|| models.iter().find(|m| m.id == "gemini-4-argon-medium"))
        .or_else(|| models.first())
        .map(|m| m.id.clone())
}

fn build_custom_acp_harness(
    hub_dir: Option<&Path>,
    which: &WhichLookupFn,
    now: i64,
    cap_index: Option<&CapabilityIndex>,
) -> Option<HarnessInfo> {
    let status = try_read_acp_config_status(hub_dir);
    let config = match status {
        AcpConfigStatus::Err { error, .. } => {
            return Some(HarnessInfo {
                id: HarnessId::Acp,
                label: "Custom ACP".to_string(),
                subscription: "Custom ACP".to_string(),
                installed: false,
                executable: None,
                models: Vec::new(),
                default_model: None,
                detected_at: now,
                note: Some(error),
                billing_mode: None,
                slash_commands: None,
            });
        }
        AcpConfigStatus::Ok { config, .. } => config,
    };

    let enabled_agents: Vec<_> = config.agents.into_iter().filter(|a| a.enabled).collect();
    if enabled_agents.is_empty() {
        return None;
    }

    let mut models = Vec::new();
    let mut first_executable: Option<String> = None;

    for agent in enabled_agents {
        let resolved_cmd = if Path::new(&agent.command).is_absolute() {
            Path::new(&agent.command)
                .exists()
                .then(|| agent.command.clone())
        } else {
            which(&agent.command)
        };
        let Some(cmd_path) = resolved_cmd else {
            continue;
        };
        if first_executable.is_none() {
            first_executable = Some(cmd_path);
        }

        let raw_models: Vec<String> =
            if let Some(list) = agent.models.as_ref().filter(|l| !l.is_empty()) {
                list.clone()
            } else if let Some(dm) = agent.default_model.as_ref() {
                vec![dm.clone()]
            } else {
                vec!["default".to_string()]
            };

        for m in raw_models {
            let model_override = agent
                .model_efforts
                .as_ref()
                .and_then(|me| me.get(&m))
                .map(|ov| CustomAcpEffortOverride {
                    supported_efforts: ov.supported_efforts.as_deref(),
                    default_effort: ov.default_effort,
                    effort_locked: ov.effort_locked,
                });
            let agent_defaults = Some(CustomAcpAgentEffortDefaults {
                supported_efforts: agent.supported_efforts.as_deref(),
                default_effort: agent.default_effort,
            });
            let effort_spec = resolve_custom_acp_model_effort(&ResolveCustomAcpModelEffortInput {
                bare_model: &m,
                agent_id: &agent.id,
                model_override,
                agent_defaults,
                cap_index,
            });
            let label = if m == "default" {
                agent.name.clone()
            } else {
                format!("{} · {m}", agent.name)
            };
            models.push(DiscoveredModel {
                id: format_custom_acp_model_id(&agent.id, Some(&m)),
                label: Some(label),
                provider: Some(agent.id.clone()),
                tier: if m == "default" {
                    DiscoveredModelTier::Balanced
                } else {
                    classify_tier(&m)
                },
                source: DiscoveredModelSource::Detected,
                supported_efforts: Some(effort_spec.supported_efforts),
                default_effort: effort_spec.default_effort,
                intelligence: None,
                cost: None,
                context_window: None,
                is_free: None,
                is_legacy: None,
                priority: None,
                effort_locked: effort_spec.effort_locked,
                effort_variants: None,
            });
        }
    }

    let installed = first_executable.is_some() && !models.is_empty();
    let default_model = models.first().map(|m| m.id.clone());
    let note = if models.is_empty() {
        Some(
            "已配置自定义 ACP Agent，但未找到可执行命令，请检查 ~/.mangosteen-hub/acp.json"
                .to_string(),
        )
    } else {
        None
    };

    Some(HarnessInfo {
        id: HarnessId::Acp,
        label: "Custom ACP".to_string(),
        subscription: "Custom ACP".to_string(),
        installed,
        executable: first_executable,
        models,
        default_model,
        detected_at: now,
        note,
        billing_mode: None,
        slash_commands: None,
    })
}

#[derive(Clone)]
struct LocalCatalog {
    key: String,
    harnesses: Vec<HarnessInfo>,
    cap_index: CapabilityIndex,
}

fn read_local_harnesses(
    home_dir: &Path,
    codex_exec: Option<String>,
    agy_exec: Option<String>,
    hub_dir: Option<&Path>,
    which: &WhichLookupFn,
) -> (Vec<HarnessInfo>, CapabilityIndex) {
    let codex_parsed = parse_codex_models(home_dir);
    let mut cap_index = create_capability_index();
    enrich_codex_index(&mut cap_index, &codex_parsed.models);
    let now = now_millis();

    let codex_billing = detect_codex_billing_mode(home_dir, None);
    let agy_billing = detect_agy_billing_mode(home_dir, None);
    let codex_source = if codex_parsed.from_cache {
        DiscoveredModelSource::Detected
    } else {
        DiscoveredModelSource::Builtin
    };
    let codex_default = codex_parsed
        .default_model
        .clone()
        .or_else(|| codex_parsed.models.first().map(|m| m.id.clone()));
    let codex_models = merge_models(
        codex_parsed.models,
        codex_source,
        Some(&cap_index),
        Some("openai-codex"),
    );

    let agy_models = merge_models(
        normalize_agy_models(agy_default_models()),
        DiscoveredModelSource::Builtin,
        Some(&cap_index),
        Some("google-antigravity"),
    );
    let agy_default = agy_default_model(&agy_models);

    let mut harnesses = vec![
        HarnessInfo {
            id: HarnessId::Codex,
            label: "Codex CLI".to_string(),
            subscription: if codex_billing == RunBillingMode::Subscription {
                "ChatGPT Plus".to_string()
            } else {
                "OpenAI API".to_string()
            },
            installed: codex_exec.is_some(),
            executable: codex_exec,
            models: codex_models,
            default_model: codex_default,
            detected_at: now,
            note: None,
            billing_mode: Some(codex_billing),
            slash_commands: None,
        },
        HarnessInfo {
            id: HarnessId::Agy,
            label: "Antigravity (agy)".to_string(),
            subscription: if agy_billing == RunBillingMode::Subscription {
                "Google AI Pro / AGY".to_string()
            } else {
                "Gemini API".to_string()
            },
            installed: agy_exec.is_some(),
            executable: agy_exec,
            models: agy_models,
            default_model: agy_default,
            detected_at: now,
            note: Some(PENDING_NOTE.to_string()),
            billing_mode: Some(agy_billing),
            slash_commands: builtin_slash_commands_for_harness(HarnessId::Agy),
        },
    ];

    if let Some(custom_acp) = build_custom_acp_harness(hub_dir, which, now, Some(&cap_index)) {
        harnesses.push(custom_acp);
    }

    (harnesses, cap_index)
}

fn parse_probe_result(
    stdout: &str,
    cap_index: &CapabilityIndex,
) -> Option<(Vec<DiscoveredModel>, Option<String>)> {
    let parsed = parse_agy_cli_output(stdout);
    if parsed.is_empty() {
        return None;
    }
    let models = merge_models(
        normalize_agy_models(parsed),
        DiscoveredModelSource::Detected,
        Some(cap_index),
        Some("google-antigravity"),
    );
    let default_model = agy_default_model(&models);
    Some((models, default_model))
}

pub struct HarnessProbe {
    pub id: HarnessId,
    pub identity: String,
    pub cached: Option<CachedProbe>,
    executable: String,
    fallback: HarnessInfo,
    cap_index: CapabilityIndex,
    discovery: Arc<HarnessDiscoveryInner>,
}

impl HarnessProbe {
    pub async fn run(&self, cancel: Option<CancellationToken>) -> Option<HarnessInfo> {
        self.discovery
            .probe(
                self.id,
                &self.executable,
                &self.identity,
                &self.fallback,
                &self.cap_index,
                cancel,
            )
            .await
    }
}

pub struct ObservedHarnesses {
    pub harnesses: Vec<HarnessInfo>,
    pub probes: Vec<HarnessProbe>,
}

pub struct AcpEnrichmentContext {
    pub hub_dir: Option<PathBuf>,
    pub cap_index: Option<CapabilityIndex>,
}

struct HarnessDiscoveryInner {
    deps: ProbeDependencies,
    which: WhichLookupFn,
    hub_dir: Option<PathBuf>,
    snapshot_path: Option<PathBuf>,
    cached: Mutex<HashMap<HarnessId, CachedProbe>>,
    local: Mutex<Option<LocalCatalog>>,
}

impl HarnessDiscoveryInner {
    fn home_dir(&self) -> PathBuf {
        self.deps
            .home_dir
            .clone()
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| PathBuf::from("."))
    }

    async fn probe(
        &self,
        id: HarnessId,
        executable: &str,
        identity: &str,
        fallback: &HarnessInfo,
        cap_index: &CapabilityIndex,
        cancel: Option<CancellationToken>,
    ) -> Option<HarnessInfo> {
        let home = self.home_dir();
        let is_current = || -> bool {
            if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
                return false;
            }
            (self.which)(id.as_str()).as_deref() == Some(executable)
                && execution_identity(id, executable, &home) == identity
        };
        if !is_current() {
            return None;
        }
        let timeout_ms = if id == HarnessId::Agy { 8_000 } else { 6_000 };
        let args = probe_args_for(id);
        let (code, stdout) = if let Some(ref run_cmd) = self.deps.run_cmd {
            run_cmd(executable.to_string(), args, timeout_ms).await
        } else {
            default_run_cmd(executable.to_string(), args, timeout_ms, cancel.clone()).await
        };
        let result = if code == 0 {
            parse_probe_result(&stdout, cap_index)
        } else {
            None
        };
        if !is_current() {
            return None;
        }

        let now = now_millis();
        let entry = if let Some((models, default_model)) = result {
            let mut next = fallback.clone();
            next.note = None;
            next.models = models;
            next.default_model = default_model;
            next.detected_at = now;
            CachedProbe {
                identity: identity.to_string(),
                retry_at: None,
                harness: next,
            }
        } else {
            let prev_harness = {
                let guard = self.cached.lock().unwrap_or_else(|e| e.into_inner());
                guard
                    .get(&id)
                    .filter(|p| p.identity == identity)
                    .map(|p| p.harness.clone())
            };
            let base = prev_harness.as_ref().unwrap_or(fallback);
            CachedProbe {
                identity: identity.to_string(),
                retry_at: Some(now + RETRY_COOLDOWN_MS),
                harness: mark_failure(base),
            }
        };

        let saved = if let Some(ref snap_path) = self.snapshot_path {
            write_harnesses_snapshot(snap_path, id, entry, &is_current).await
        } else {
            Some(entry)
        };
        let saved = saved?;
        if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
            return None;
        }
        let harness = saved.harness.clone();
        self.cached
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, saved);
        Some(harness)
    }
}

/// Shared local and remote discovery for the foreground CLI and the hub catalog.
#[derive(Clone)]
pub struct HarnessDiscovery {
    inner: Arc<HarnessDiscoveryInner>,
}

impl HarnessDiscovery {
    pub fn new(deps: ProbeDependencies) -> Self {
        let which: WhichLookupFn = deps
            .which
            .clone()
            .unwrap_or_else(|| Arc::new(default_which));
        let hub_dir = resolve_snapshot_hub_dir(&deps);
        let snapshot_path = hub_dir.as_deref().map(|d| harnesses_snapshot_path(Some(d)));
        let cached = snapshot_path
            .as_deref()
            .map(read_harnesses_snapshot)
            .unwrap_or_default();
        Self {
            inner: Arc::new(HarnessDiscoveryInner {
                deps,
                which,
                hub_dir,
                snapshot_path,
                cached: Mutex::new(cached),
                local: Mutex::new(None),
            }),
        }
    }

    pub fn installed_ids(&self) -> HashSet<HarnessId> {
        let mut ids = HashSet::new();
        for &id in HARNESS_IDS {
            if id == HarnessId::Acp {
                if let Some(custom) = build_custom_acp_harness(
                    self.inner.hub_dir.as_deref(),
                    &self.inner.which,
                    now_millis(),
                    None,
                ) && custom.installed
                {
                    ids.insert(HarnessId::Acp);
                }
            } else if (self.inner.which)(id.as_str()).is_some() {
                ids.insert(id);
            }
        }
        ids
    }

    pub fn get_acp_enrichment_context(&self) -> AcpEnrichmentContext {
        let cap_index = self
            .inner
            .local
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|l| l.cap_index.clone());
        AcpEnrichmentContext {
            hub_dir: self.inner.hub_dir.clone(),
            cap_index,
        }
    }

    pub fn observe(&self) -> ObservedHarnesses {
        let home = self.inner.home_dir();
        let codex_exec = (self.inner.which)("codex");
        let agy_exec = (self.inner.which)("agy");
        let acp_id = file_identity(&acp_config_path(self.inner.hub_dir.as_deref()));
        let key = serde_json::json!([
            home.to_string_lossy(),
            codex_exec,
            agy_exec,
            get_local_catalog_fingerprint(Some(&home), None),
            acp_id,
        ])
        .to_string();

        let (harnesses, cap_index) = {
            let mut local_guard = self.inner.local.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = local_guard.as_ref()
                && existing.key == key
            {
                (existing.harnesses.clone(), existing.cap_index.clone())
            } else {
                let (h, c) = read_local_harnesses(
                    &home,
                    codex_exec,
                    agy_exec,
                    self.inner.hub_dir.as_deref(),
                    &self.inner.which,
                );
                *local_guard = Some(LocalCatalog {
                    key,
                    harnesses: h.clone(),
                    cap_index: c.clone(),
                });
                (h, c)
            }
        };

        let cached_guard = self.inner.cached.lock().unwrap_or_else(|e| e.into_inner());
        let mut probes = Vec::new();
        let mut current = Vec::with_capacity(harnesses.len());

        for fallback in harnesses {
            let Some(executable) = fallback.executable.clone() else {
                current.push(fallback);
                continue;
            };
            if !is_remote_harness(fallback.id) {
                current.push(fallback);
                continue;
            }
            let identity = execution_identity(fallback.id, &executable, &home);
            let cached = cached_guard
                .get(&fallback.id)
                .filter(|prev| prev.identity == identity)
                .cloned();
            probes.push(HarnessProbe {
                id: fallback.id,
                identity,
                cached: cached.clone(),
                executable,
                fallback: fallback.clone(),
                cap_index: cap_index.clone(),
                discovery: Arc::clone(&self.inner),
            });
            if let Some(cached_entry) = cached {
                let mut refreshed = cached_entry.harness;
                refreshed.subscription = fallback.subscription;
                refreshed.billing_mode = fallback.billing_mode;
                if refreshed.slash_commands.is_none() && fallback.slash_commands.is_some() {
                    refreshed.slash_commands = fallback.slash_commands;
                }
                current.push(refreshed);
            } else {
                current.push(fallback);
            }
        }

        ObservedHarnesses {
            harnesses: current,
            probes,
        }
    }
}

pub fn discover_harnesses_quick(deps: ProbeDependencies) -> Vec<HarnessInfo> {
    HarnessDiscovery::new(deps).observe().harnesses
}

pub async fn discover_harnesses(deps: ProbeDependencies) -> Vec<HarnessInfo> {
    let cancel = deps.cancel.clone();
    let observed = HarnessDiscovery::new(deps).observe();
    let mut harnesses = observed.harnesses;
    let mut handles = Vec::new();
    for probe in observed.probes {
        let token = cancel.clone();
        handles.push(tokio::spawn(async move { probe.run(token).await }));
    }
    for handle in handles {
        if let Ok(Some(updated)) = handle.await
            && let Some(slot) = harnesses.iter_mut().find(|h| h.id == updated.id)
        {
            *slot = updated;
        }
    }
    harnesses
}
