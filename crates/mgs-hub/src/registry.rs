//! Hub project registry, preferences persistence (`~/.mangosteen-hub/hub.json`),
//! daemon info (`daemon.json`), and safe directory browsing.
//!
//! Mirrors `src/hub/registry.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_core::fs::{
    AtomicWriteOptions, atomic_write_json, canonical_root, create_dir_all_with_mode,
    normalize_platform_path, read_json_strict,
};
use mgs_core::general_workspace::{is_general_workspace_path_in_hub, resolve_hub_base_dir};
use mgs_core::validate::is_safe_text_str;
use mgs_protocol::{
    DEFAULT_OUTPUT_LANGUAGE, GENERAL_WORKSPACE_ID, MANGOSTEEN_DIR, MangosteenError,
    MangosteenErrorCode, MangosteenResult, OutputLanguage, RunBillingMode,
    normalize_output_language,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::model_visibility::{
    normalize_model_visibility_config, normalize_model_visibility_config_value,
};
use crate::types::{
    BrowseEntry, DaemonInfo, HubConfig, HubFeishuConfig, HubModelVisibilityConfig,
    HubNotificationsConfig, HubObservabilityConfig, HubProjectEntry, HubTerminalConfig,
    ModelPriceOverride,
};

const LOCAL_NODE_ID: &str = "local";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopedProjectRef {
    pub node_id: String,
    pub local_project_id: String,
    pub is_remote: bool,
}

/// Local copy of `parseScopedProjectId` (matching `src/hub/nodes/types.ts`) so `registry`
/// stays independent of `crate::nodes`.
pub fn parse_scoped_project_id(scoped_id: &str) -> ScopedProjectRef {
    if let Some((node_id, local_project_id)) = scoped_id.split_once("::")
        && !node_id.is_empty()
        && !local_project_id.is_empty()
        && node_id != LOCAL_NODE_ID
    {
        return ScopedProjectRef {
            node_id: node_id.to_string(),
            local_project_id: local_project_id.to_string(),
            is_remote: true,
        };
    }
    ScopedProjectRef {
        node_id: LOCAL_NODE_ID.to_string(),
        local_project_id: scoped_id.to_string(),
        is_remote: false,
    }
}

/// Canonicalizes a path and strips Windows `\\?\` verbatim prefixes + normalizes drive casing,
/// matching `mgs_core::fs::canonicalize_clean` so file containment checks match `canonical_root`.
pub(crate) fn canonicalize_clean(path: &Path) -> std::io::Result<PathBuf> {
    let resolved = fs::canonicalize(path)?;
    #[cfg(windows)]
    {
        let s = resolved.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(normalize_platform_path(stripped)));
        }
        return Ok(PathBuf::from(normalize_platform_path(&s)));
    }
    #[cfg(not(windows))]
    {
        let _ = normalize_platform_path;
        Ok(resolved)
    }
}

pub fn resolve_hub_dir() -> PathBuf {
    resolve_hub_base_dir()
}

pub fn hub_config_path() -> PathBuf {
    hub_config_path_in_hub(&resolve_hub_dir())
}

pub fn hub_config_path_in_hub(hub_dir: &Path) -> PathBuf {
    hub_dir.join("hub.json")
}

pub fn daemon_info_path() -> PathBuf {
    daemon_info_path_in_hub(&resolve_hub_dir())
}

pub fn daemon_info_path_in_hub(hub_dir: &Path) -> PathBuf {
    hub_dir.join("daemon.json")
}

pub fn hub_log_path() -> PathBuf {
    hub_log_path_in_hub(&resolve_hub_dir())
}

pub fn hub_log_path_in_hub(hub_dir: &Path) -> PathBuf {
    hub_dir.join("hub.log")
}

fn ensure_hub_dir_in(hub_dir: &Path) -> MangosteenResult<()> {
    create_dir_all_with_mode(hub_dir, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建 Hub 目录失败 {}: {err}", hub_dir.display()),
        )
    })
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn project_id_for_root(canonical: &str) -> String {
    static NON_SLUG_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[^A-Za-z0-9_-]+").expect("valid non-slug regex"));
    let base_name = Path::new(canonical)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let replaced = NON_SLUG_RE.replace_all(base_name, "-");
    let trimmed = replaced.trim_matches('-');
    let slug: String = trimmed.chars().take(24).collect();
    let slug = if slug.is_empty() {
        "repo".to_string()
    } else {
        slug
    };
    let hash = hex::encode(Sha256::digest(canonical.as_bytes()));
    format!("{slug}-{}", &hash[..8])
}

pub fn default_hub_config() -> HubConfig {
    HubConfig {
        schema_version: 1,
        active_project_id: None,
        projects: Vec::new(),
        output_language: Some(DEFAULT_OUTPUT_LANGUAGE),
        model_visibility: None,
        notifications: None,
        terminal: None,
        feishu: None,
        observability: None,
    }
}

#[derive(Clone)]
struct HubConfigCacheEntry {
    file_path: PathBuf,
    sig: String,
    config: HubConfig,
    by_root: HashMap<String, HubProjectEntry>,
}

static HUB_CONFIG_CACHE: LazyLock<Mutex<Option<HubConfigCacheEntry>>> =
    LazyLock::new(|| Mutex::new(None));

fn file_stat_sig(meta: &fs::Metadata) -> String {
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!("{}:{}:{}:{}", meta.dev(), meta.ino(), mtime_ns, meta.len())
    }
    #[cfg(not(unix))]
    {
        format!("{}:{}", mtime_ns, meta.len())
    }
}

fn build_cache_entry(file_path: PathBuf, sig: String, config: HubConfig) -> HubConfigCacheEntry {
    let mut by_root = HashMap::new();
    for p in &config.projects {
        by_root.insert(p.root.clone(), p.clone());
    }
    HubConfigCacheEntry {
        file_path,
        sig,
        config,
        by_root,
    }
}

static FEISHU_APP_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^cli_[A-Za-z0-9]{6,64}$").expect("valid feishu app id regex"));
static FEISHU_OPEN_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^ou_[A-Za-z0-9]{6,64}$").expect("valid feishu open id regex"));

pub fn is_valid_feishu_app_id(value: &str) -> bool {
    FEISHU_APP_ID_RE.is_match(value)
}

pub fn is_valid_feishu_open_id(value: &str) -> bool {
    FEISHU_OPEN_ID_RE.is_match(value)
}

fn normalize_feishu_config_value(raw: Option<&Value>) -> Option<HubFeishuConfig> {
    let obj = raw?.as_object()?;
    let mut out = HubFeishuConfig::default();
    let mut has_any = false;
    if let Some(enabled) = obj.get("enabled").and_then(Value::as_bool) {
        out.enabled = Some(enabled);
        has_any = true;
    }
    if let Some(app_id) = obj.get("appId").and_then(Value::as_str) {
        let trimmed = app_id.trim();
        if is_valid_feishu_app_id(trimmed) {
            out.app_id = Some(trimmed.to_string());
            has_any = true;
        }
    }
    if let Some(open_id) = obj.get("openId").and_then(Value::as_str) {
        let trimmed = open_id.trim();
        if is_valid_feishu_open_id(trimmed) {
            out.open_id = Some(trimmed.to_string());
            has_any = true;
        }
    }
    if let Some(default_project_id) = obj.get("defaultProjectId").and_then(Value::as_str) {
        let trimmed = default_project_id.trim();
        if !trimmed.is_empty() && trimmed.len() <= 128 {
            out.default_project_id = Some(trimmed.to_string());
            has_any = true;
        }
    }
    has_any.then_some(out)
}

fn normalize_feishu_config(raw: &HubFeishuConfig) -> Option<HubFeishuConfig> {
    let mut out = HubFeishuConfig::default();
    let mut has_any = false;
    if let Some(enabled) = raw.enabled {
        out.enabled = Some(enabled);
        has_any = true;
    }
    if let Some(app_id) = raw.app_id.as_deref() {
        let trimmed = app_id.trim();
        if is_valid_feishu_app_id(trimmed) {
            out.app_id = Some(trimmed.to_string());
            has_any = true;
        }
    }
    if let Some(open_id) = raw.open_id.as_deref() {
        let trimmed = open_id.trim();
        if is_valid_feishu_open_id(trimmed) {
            out.open_id = Some(trimmed.to_string());
            has_any = true;
        }
    }
    if let Some(default_project_id) = raw.default_project_id.as_deref() {
        let trimmed = default_project_id.trim();
        if !trimmed.is_empty() && trimmed.len() <= 128 {
            out.default_project_id = Some(trimmed.to_string());
            has_any = true;
        }
    }
    has_any.then_some(out)
}

fn normalize_terminal_config_value(raw: Option<&Value>) -> Option<HubTerminalConfig> {
    let obj = raw?.as_object()?;
    let allow_remote = obj.get("allowRemote").and_then(Value::as_bool)?;
    Some(HubTerminalConfig {
        allow_remote: Some(allow_remote),
    })
}

fn normalize_terminal_config(raw: &HubTerminalConfig) -> Option<HubTerminalConfig> {
    raw.allow_remote.map(|allow_remote| HubTerminalConfig {
        allow_remote: Some(allow_remote),
    })
}

fn normalize_notifications_config_value(raw: Option<&Value>) -> Option<HubNotificationsConfig> {
    let obj = raw?.as_object()?;
    let mut out = HubNotificationsConfig::default();
    let mut has_any = false;
    if let Some(enabled) = obj.get("webhookEnabled").and_then(Value::as_bool) {
        out.webhook_enabled = Some(enabled);
        has_any = true;
    }
    if let Some(url) = obj.get("webhookUrl").and_then(Value::as_str) {
        let trimmed = url.trim();
        if !trimmed.is_empty() && trimmed.len() <= 2048 {
            out.webhook_url = Some(trimmed.to_string());
            has_any = true;
        }
    }
    if let Some(base) = obj.get("publicBaseUrl").and_then(Value::as_str) {
        let trimmed = base.trim().trim_end_matches('/');
        if !trimmed.is_empty() && trimmed.len() <= 512 {
            out.public_base_url = Some(trimmed.to_string());
            has_any = true;
        }
    }
    has_any.then_some(out)
}

fn normalize_notifications_config(raw: &HubNotificationsConfig) -> Option<HubNotificationsConfig> {
    let mut out = HubNotificationsConfig::default();
    let mut has_any = false;
    if let Some(enabled) = raw.webhook_enabled {
        out.webhook_enabled = Some(enabled);
        has_any = true;
    }
    if let Some(url) = raw.webhook_url.as_deref() {
        let trimmed = url.trim();
        if !trimmed.is_empty() && trimmed.len() <= 2048 {
            out.webhook_url = Some(trimmed.to_string());
            has_any = true;
        }
    }
    if let Some(base) = raw.public_base_url.as_deref() {
        let trimmed = base.trim().trim_end_matches('/');
        if !trimmed.is_empty() && trimmed.len() <= 512 {
            out.public_base_url = Some(trimmed.to_string());
            has_any = true;
        }
    }
    has_any.then_some(out)
}

fn normalize_observability_config_value(raw: Option<&Value>) -> Option<HubObservabilityConfig> {
    let obj = raw?.as_object()?;
    let mut out = HubObservabilityConfig::default();
    let mut has_any = false;

    if let Some(billing_obj) = obj.get("billingOverrides").and_then(Value::as_object) {
        let mut clean_billing = BTreeMap::new();
        for (k, v) in billing_obj {
            let key = k.trim();
            if key.is_empty() {
                continue;
            }
            let mode = match v.as_str() {
                Some("subscription") => Some(RunBillingMode::Subscription),
                Some("api") => Some(RunBillingMode::Api),
                Some("free") => Some(RunBillingMode::Free),
                _ => None,
            };
            if let Some(m) = mode {
                clean_billing.insert(key.to_string(), m);
            }
        }
        if !clean_billing.is_empty() {
            out.billing_overrides = Some(clean_billing);
            has_any = true;
        }
    }

    if let Some(pricing_obj) = obj.get("pricingOverrides").and_then(Value::as_object) {
        let mut clean_pricing = BTreeMap::new();
        for (k, v) in pricing_obj {
            let key = k.trim();
            if key.is_empty() {
                continue;
            }
            let Some(pv) = v.as_object() else {
                continue;
            };
            let Some(input) = pv.get("input").and_then(Value::as_f64) else {
                continue;
            };
            let Some(output) = pv.get("output").and_then(Value::as_f64) else {
                continue;
            };
            if !input.is_finite() || input < 0.0 || !output.is_finite() || output < 0.0 {
                continue;
            }
            let cache_read = pv
                .get("cacheRead")
                .and_then(Value::as_f64)
                .filter(|x| x.is_finite() && *x >= 0.0);
            let cache_write = pv
                .get("cacheWrite")
                .and_then(Value::as_f64)
                .filter(|x| x.is_finite() && *x >= 0.0);
            let context_window = pv
                .get("contextWindow")
                .and_then(Value::as_f64)
                .filter(|x| x.is_finite() && *x > 0.0)
                .map(|x| x.floor() as u64);
            clean_pricing.insert(
                key.to_string(),
                ModelPriceOverride {
                    input,
                    output,
                    cache_read,
                    cache_write,
                    context_window,
                },
            );
        }
        if !clean_pricing.is_empty() {
            out.pricing_overrides = Some(clean_pricing);
            has_any = true;
        }
    }

    has_any.then_some(out)
}

fn read_hub_config_entry_in(hub_dir: &Path) -> HubConfigCacheEntry {
    let file_path = hub_config_path_in_hub(hub_dir);
    let Ok(st) = fs::symlink_metadata(&file_path) else {
        let mut guard = HUB_CONFIG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
        return build_cache_entry(file_path, String::new(), default_hub_config());
    };
    let sig = file_stat_sig(&st);
    {
        let guard = HUB_CONFIG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.as_ref()
            && entry.file_path == file_path
            && entry.sig == sig
        {
            return entry.clone();
        }
    }

    let Ok(raw) = read_json_strict::<Value>(&file_path, 256 * 1024) else {
        let mut guard = HUB_CONFIG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
        return build_cache_entry(file_path, String::new(), default_hub_config());
    };

    let Some(raw_obj) = raw.as_object() else {
        let mut guard = HUB_CONFIG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
        return build_cache_entry(file_path, String::new(), default_hub_config());
    };

    let mut projects = Vec::new();
    let mut seen_roots = HashSet::new();
    if let Some(arr) = raw_obj.get("projects").and_then(Value::as_array) {
        for p in arr {
            let Some(obj) = p.as_object() else {
                continue;
            };
            let Some(id) = obj.get("id").and_then(Value::as_str) else {
                continue;
            };
            let Some(raw_root) = obj.get("root").and_then(Value::as_str) else {
                continue;
            };
            if id == GENERAL_WORKSPACE_ID {
                continue;
            }
            if let Some(node_id_val) = obj.get("nodeId")
                && !node_id_val.is_null()
                && node_id_val.as_str() != Some(LOCAL_NODE_ID)
            {
                continue;
            }
            let Ok(canon) = canonical_root(Path::new(raw_root)) else {
                continue;
            };
            if is_general_workspace_path_in_hub(hub_dir, &canon) {
                continue;
            }
            let root_str = canon.to_string_lossy().into_owned();
            if !seen_roots.insert(root_str.clone()) {
                continue;
            }
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| {
                    canon
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("project")
                        .to_string()
                });
            let now = now_millis();
            let added_at = obj.get("addedAt").and_then(Value::as_i64).unwrap_or(now);
            let last_opened_at = obj
                .get("lastOpenedAt")
                .and_then(Value::as_i64)
                .unwrap_or(now);
            let pinned = (obj.get("pinned").and_then(Value::as_bool) == Some(true)).then_some(true);
            projects.push(HubProjectEntry {
                id: id.to_string(),
                name,
                root: root_str,
                added_at,
                last_opened_at,
                pinned,
            });
        }
    }

    let active_project_id = match raw_obj.get("activeProjectId").and_then(Value::as_str) {
        Some(GENERAL_WORKSPACE_ID) => Some(GENERAL_WORKSPACE_ID.to_string()),
        Some(aid)
            if projects.iter().any(|p| p.id == aid) || parse_scoped_project_id(aid).is_remote =>
        {
            Some(aid.to_string())
        }
        _ => projects.first().map(|p| p.id.clone()),
    };

    let output_language = raw_obj
        .get("outputLanguage")
        .and_then(Value::as_str)
        .and_then(normalize_output_language)
        .unwrap_or(DEFAULT_OUTPUT_LANGUAGE);
    let model_visibility = raw_obj
        .get("modelVisibility")
        .and_then(normalize_model_visibility_config_value);
    let notifications = normalize_notifications_config_value(raw_obj.get("notifications"));
    let terminal = normalize_terminal_config_value(raw_obj.get("terminal"));
    let feishu = normalize_feishu_config_value(raw_obj.get("feishu"));
    let observability = normalize_observability_config_value(raw_obj.get("observability"));

    let config = HubConfig {
        schema_version: 1,
        active_project_id,
        projects,
        output_language: Some(output_language),
        model_visibility,
        notifications,
        terminal,
        feishu,
        observability,
    };

    let entry = build_cache_entry(file_path, sig, config);
    let mut guard = HUB_CONFIG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(entry.clone());
    entry
}

pub fn read_hub_config() -> HubConfig {
    read_hub_config_in_hub(&resolve_hub_dir())
}

pub fn read_hub_config_in_hub(hub_dir: &Path) -> HubConfig {
    read_hub_config_entry_in(hub_dir).config
}

/// Fast O(1) cached lookup of a registered Hub project by canonical root path.
pub fn find_hub_project_by_root(root: &str) -> Option<HubProjectEntry> {
    find_hub_project_by_root_in_hub(&resolve_hub_dir(), root)
}

pub fn find_hub_project_by_root_in_hub(hub_dir: &Path, root: &str) -> Option<HubProjectEntry> {
    if root.is_empty() {
        return None;
    }
    let entry = read_hub_config_entry_in(hub_dir);
    if let Some(direct) = entry.by_root.get(root) {
        return Some(direct.clone());
    }
    let canon = canonical_root(Path::new(root)).ok()?;
    entry
        .by_root
        .get(&canon.to_string_lossy().into_owned())
        .cloned()
}

pub fn find_hub_project_id_by_root(root: &str) -> Option<String> {
    find_hub_project_id_by_root_in_hub(&resolve_hub_dir(), root)
}

pub fn find_hub_project_id_by_root_in_hub(hub_dir: &Path, root: &str) -> Option<String> {
    if !root.is_empty() && is_general_workspace_path_in_hub(hub_dir, Path::new(root)) {
        return Some(GENERAL_WORKSPACE_ID.to_string());
    }
    find_hub_project_by_root_in_hub(hub_dir, root).map(|p| p.id)
}

pub fn write_hub_config(config: &HubConfig) -> MangosteenResult<HubConfig> {
    write_hub_config_in_hub(&resolve_hub_dir(), config)
}

pub fn write_hub_config_in_hub(hub_dir: &Path, config: &HubConfig) -> MangosteenResult<HubConfig> {
    ensure_hub_dir_in(hub_dir)?;
    let file_path = hub_config_path_in_hub(hub_dir);
    atomic_write_json(&file_path, config, AtomicWriteOptions::default())?;
    let mut guard = HUB_CONFIG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Ok(st) = fs::symlink_metadata(&file_path) {
        let sig = file_stat_sig(&st);
        *guard = Some(build_cache_entry(file_path, sig, config.clone()));
    } else {
        *guard = None;
    }
    Ok(config.clone())
}

#[derive(Debug, Clone, Default)]
pub struct RegisterHubProjectOptions {
    pub name: Option<String>,
    pub activate: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct RegisterHubProjectResult {
    pub config: HubConfig,
    pub project: HubProjectEntry,
}

pub fn register_hub_project(
    root: &Path,
    options: RegisterHubProjectOptions,
) -> MangosteenResult<RegisterHubProjectResult> {
    register_hub_project_in_hub(&resolve_hub_dir(), root, options)
}

pub fn register_hub_project_in_hub(
    hub_dir: &Path,
    root: &Path,
    options: RegisterHubProjectOptions,
) -> MangosteenResult<RegisterHubProjectResult> {
    let base_path = canonical_root(root)?;
    if is_general_workspace_path_in_hub(hub_dir, &base_path) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "不能将内置通用会话目录注册为普通项目",
        ));
    }
    let base = base_path.to_string_lossy().into_owned();
    let mut config = read_hub_config_in_hub(hub_dir);
    let now = now_millis();

    let mut inferred_name = options
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    if inferred_name.is_none() {
        let proj_file = base_path.join(MANGOSTEEN_DIR).join("project.json");
        if proj_file.exists()
            && let Ok(meta) = read_json_strict::<Value>(&proj_file, 64 * 1024)
            && let Some(name) = meta
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            inferred_name = Some(name.to_string());
        }
    }

    let project = if let Some(idx) = config.projects.iter().position(|p| p.root == base) {
        let prev = config.projects[idx].clone();
        let next = HubProjectEntry {
            name: inferred_name.unwrap_or(prev.name),
            last_opened_at: now,
            ..prev
        };
        config.projects[idx] = next.clone();
        next
    } else {
        let fallback_name = base_path
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("project")
            .to_string();
        let next = HubProjectEntry {
            id: project_id_for_root(&base),
            name: inferred_name.unwrap_or(fallback_name),
            root: base,
            added_at: now,
            last_opened_at: now,
            pinned: None,
        };
        config.projects.insert(0, next.clone());
        next
    };

    if options.activate != Some(false) || config.active_project_id.is_none() {
        config.active_project_id = Some(project.id.clone());
    }
    let config = write_hub_config_in_hub(hub_dir, &config)?;
    Ok(RegisterHubProjectResult { config, project })
}

pub fn remove_hub_project(project_id: &str) -> MangosteenResult<HubConfig> {
    remove_hub_project_in_hub(&resolve_hub_dir(), project_id)
}

pub fn remove_hub_project_in_hub(hub_dir: &Path, project_id: &str) -> MangosteenResult<HubConfig> {
    let mut config = read_hub_config_in_hub(hub_dir);
    config.projects.retain(|p| p.id != project_id);
    if config.active_project_id.as_deref() == Some(project_id) {
        config.active_project_id = config.projects.first().map(|p| p.id.clone());
    }
    write_hub_config_in_hub(hub_dir, &config)
}

pub fn set_active_hub_project(project_id: &str) -> MangosteenResult<RegisterHubProjectResult> {
    set_active_hub_project_in_hub(&resolve_hub_dir(), project_id)
}

pub fn set_active_hub_project_in_hub(
    hub_dir: &Path,
    project_id: &str,
) -> MangosteenResult<RegisterHubProjectResult> {
    let mut config = read_hub_config_in_hub(hub_dir);
    let Some(found) = config.projects.iter_mut().find(|p| p.id == project_id) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未在 Hub 中注册该项目: {project_id}"),
        ));
    };
    found.last_opened_at = now_millis();
    let project = found.clone();
    config.active_project_id = Some(project.id.clone());
    let config = write_hub_config_in_hub(hub_dir, &config)?;
    Ok(RegisterHubProjectResult { config, project })
}

pub fn set_active_general_workspace() -> MangosteenResult<HubConfig> {
    set_active_general_workspace_in_hub(&resolve_hub_dir())
}

pub fn set_active_general_workspace_in_hub(hub_dir: &Path) -> MangosteenResult<HubConfig> {
    let mut config = read_hub_config_in_hub(hub_dir);
    config.active_project_id = Some(GENERAL_WORKSPACE_ID.to_string());
    write_hub_config_in_hub(hub_dir, &config)
}

pub fn set_active_remote_project(scoped_project_id: &str) -> MangosteenResult<HubConfig> {
    set_active_remote_project_in_hub(&resolve_hub_dir(), scoped_project_id)
}

pub fn set_active_remote_project_in_hub(
    hub_dir: &Path,
    scoped_project_id: &str,
) -> MangosteenResult<HubConfig> {
    if !parse_scoped_project_id(scoped_project_id).is_remote {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效的远端项目 ID: {scoped_project_id}"),
        ));
    }
    let mut config = read_hub_config_in_hub(hub_dir);
    config.active_project_id = Some(scoped_project_id.to_string());
    write_hub_config_in_hub(hub_dir, &config)
}

pub fn clear_active_project_for_node(node_id: &str) -> MangosteenResult<HubConfig> {
    clear_active_project_for_node_in_hub(&resolve_hub_dir(), node_id)
}

pub fn clear_active_project_for_node_in_hub(
    hub_dir: &Path,
    node_id: &str,
) -> MangosteenResult<HubConfig> {
    let mut config = read_hub_config_in_hub(hub_dir);
    if let Some(active) = config.active_project_id.as_deref()
        && parse_scoped_project_id(active).node_id == node_id
    {
        config.active_project_id = Some(
            config
                .projects
                .first()
                .map(|p| p.id.clone())
                .unwrap_or_else(|| GENERAL_WORKSPACE_ID.to_string()),
        );
        return write_hub_config_in_hub(hub_dir, &config);
    }
    Ok(config)
}

#[derive(Debug, Clone, Default)]
pub struct UpdateHubProjectPatch {
    pub name: Option<String>,
    pub root: Option<String>,
    pub pinned: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct UpdateHubProjectResult {
    pub config: HubConfig,
    pub project: HubProjectEntry,
    pub previous_root: String,
}

pub fn update_hub_project(
    project_id: &str,
    patch: UpdateHubProjectPatch,
) -> MangosteenResult<UpdateHubProjectResult> {
    update_hub_project_in_hub(&resolve_hub_dir(), project_id, patch)
}

pub fn update_hub_project_in_hub(
    hub_dir: &Path,
    project_id: &str,
    patch: UpdateHubProjectPatch,
) -> MangosteenResult<UpdateHubProjectResult> {
    let mut config = read_hub_config_in_hub(hub_dir);
    let Some(idx) = config.projects.iter().position(|p| p.id == project_id) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未找到已注册的项目: {project_id}"),
        ));
    };
    let previous_root = config.projects[idx].root.clone();

    if let Some(name) = patch.name {
        let clean = name.trim();
        if !is_safe_text_str(clean, 200, false) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "项目名称无效或过长",
            )
            .with_detail("messageKey", json!("projectManage.errInvalidName")));
        }
        config.projects[idx].name = clean.to_string();
    }

    if let Some(raw_root) = patch.root {
        let next_root_path = canonical_root(Path::new(raw_root.trim()))?;
        if is_general_workspace_path_in_hub(hub_dir, &next_root_path) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "不能将项目目录修改为内置通用会话目录",
            ));
        }
        let next_root = next_root_path.to_string_lossy().into_owned();
        if config
            .projects
            .iter()
            .any(|p| p.id != project_id && p.root == next_root)
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("该项目目录已在 Hub 中注册: {next_root}"),
            )
            .with_detail("messageKey", json!("projectManage.errDuplicatePath"))
            .with_detail("messageParams", json!({ "path": next_root })));
        }
        config.projects[idx].root = next_root;
    }

    if let Some(pinned) = patch.pinned {
        config.projects[idx].pinned = pinned.then_some(true);
    }

    let project = config.projects[idx].clone();
    let config = write_hub_config_in_hub(hub_dir, &config)?;
    Ok(UpdateHubProjectResult {
        config,
        project,
        previous_root,
    })
}

pub fn sync_hub_project_name_by_root(root: &Path, name: &str) -> bool {
    sync_hub_project_name_by_root_in_hub(&resolve_hub_dir(), root, name)
}

pub fn sync_hub_project_name_by_root_in_hub(hub_dir: &Path, root: &Path, name: &str) -> bool {
    let Ok(base_path) = canonical_root(root) else {
        return false;
    };
    let clean = name.trim();
    if !is_safe_text_str(clean, 200, false) {
        return false;
    }
    let base = base_path.to_string_lossy().into_owned();
    let mut config = read_hub_config_in_hub(hub_dir);
    let Some(target) = config.projects.iter_mut().find(|p| p.root == base) else {
        return false;
    };
    if target.name == clean {
        return false;
    }
    target.name = clean.to_string();
    write_hub_config_in_hub(hub_dir, &config).is_ok()
}

#[derive(Debug, Clone, Default)]
pub struct UpdateHubPreferencesPatch {
    pub output_language: Option<OutputLanguage>,
    /// `None` = unchanged, `Some(None)` = clear, `Some(Some(v))` = update.
    pub model_visibility: Option<Option<HubModelVisibilityConfig>>,
    pub notifications: Option<Option<HubNotificationsConfig>>,
    pub terminal: Option<Option<HubTerminalConfig>>,
}

pub fn update_hub_preferences(patch: UpdateHubPreferencesPatch) -> MangosteenResult<HubConfig> {
    update_hub_preferences_in_hub(&resolve_hub_dir(), patch)
}

pub fn update_hub_preferences_in_hub(
    hub_dir: &Path,
    patch: UpdateHubPreferencesPatch,
) -> MangosteenResult<HubConfig> {
    let mut config = read_hub_config_in_hub(hub_dir);
    if let Some(lang) = patch.output_language {
        config.output_language = Some(lang);
    }
    if let Some(vis_patch) = patch.model_visibility {
        config.model_visibility = vis_patch
            .as_ref()
            .and_then(|v| normalize_model_visibility_config(Some(v)));
    }
    if let Some(notif_patch) = patch.notifications {
        config.notifications = notif_patch
            .as_ref()
            .and_then(normalize_notifications_config);
    }
    if let Some(term_patch) = patch.terminal {
        config.terminal = term_patch.as_ref().and_then(normalize_terminal_config);
    }
    write_hub_config_in_hub(hub_dir, &config)
}

/// Replaces the Feishu bot settings. Invalid ids are rejected rather than silently dropped.
pub fn update_hub_feishu_config(next: &HubFeishuConfig) -> MangosteenResult<HubConfig> {
    update_hub_feishu_config_in_hub(&resolve_hub_dir(), next)
}

pub fn update_hub_feishu_config_in_hub(
    hub_dir: &Path,
    next: &HubFeishuConfig,
) -> MangosteenResult<HubConfig> {
    if let Some(app_id) = next.app_id.as_deref()
        && !is_valid_feishu_app_id(app_id)
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "App ID 格式不正确，应以 cli_ 开头",
        ));
    }
    if let Some(open_id) = next.open_id.as_deref()
        && !is_valid_feishu_open_id(open_id)
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "open_id 格式不正确，应以 ou_ 开头",
        ));
    }
    let mut config = read_hub_config_in_hub(hub_dir);
    config.feishu = normalize_feishu_config(next);
    write_hub_config_in_hub(hub_dir, &config)
}

pub fn write_daemon_info(info: &DaemonInfo) -> MangosteenResult<PathBuf> {
    write_daemon_info_in_hub(&resolve_hub_dir(), info)
}

pub fn write_daemon_info_in_hub(hub_dir: &Path, info: &DaemonInfo) -> MangosteenResult<PathBuf> {
    ensure_hub_dir_in(hub_dir)?;
    let file_path = daemon_info_path_in_hub(hub_dir);
    atomic_write_json(&file_path, info, AtomicWriteOptions::default())?;
    Ok(file_path)
}

pub fn read_daemon_info() -> Option<DaemonInfo> {
    read_daemon_info_in_hub(&resolve_hub_dir())
}

pub fn read_daemon_info_in_hub(hub_dir: &Path) -> Option<DaemonInfo> {
    let file_path = daemon_info_path_in_hub(hub_dir);
    let raw = fs::read_to_string(&file_path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let obj = val.as_object()?;
    if obj.get("pid").and_then(Value::as_u64).is_none()
        || obj.get("port").and_then(Value::as_u64).is_none()
        || obj.get("url").and_then(Value::as_str).is_none()
    {
        return None;
    }
    serde_json::from_value(val).ok()
}

pub fn remove_daemon_info(expected_pid: Option<u32>) {
    remove_daemon_info_in_hub(&resolve_hub_dir(), expected_pid);
}

pub fn remove_daemon_info_in_hub(hub_dir: &Path, expected_pid: Option<u32>) {
    let expected = expected_pid.unwrap_or_else(std::process::id);
    if let Some(current) = read_daemon_info_in_hub(hub_dir)
        && current.pid == expected
    {
        let _ = fs::remove_file(daemon_info_path_in_hub(hub_dir));
    }
}

/// Returns `true` when a directory looks like a project repo and is not the default user home directory.
pub fn is_auto_registrable_project_root(root: &Path) -> MangosteenResult<bool> {
    let canonical = canonical_root(root)?;
    let mut home_candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_home) = std::env::var("HOME") {
        let trimmed = env_home.trim();
        if !trimmed.is_empty() {
            home_candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Some(h) = dirs::home_dir() {
        home_candidates.push(h);
    }
    for candidate in home_candidates {
        if let Ok(canon_home) = canonical_root(&candidate)
            && canonical == canon_home
        {
            return Ok(false);
        }
    }
    Ok(canonical.join(".git").exists()
        || canonical.join(MANGOSTEEN_DIR).join("project.json").exists())
}

/// Lists available Windows drive roots (e.g. `C:\`, `D:\`) for the folder browser.
pub fn list_filesystem_roots_with(platform: &str, exists_fn: impl Fn(&str) -> bool) -> Vec<String> {
    if platform != "win32" {
        return vec!["/".to_string()];
    }
    let mut roots = Vec::new();
    for code in b'A'..=b'Z' {
        let drive = format!("{}:\\", code as char);
        if exists_fn(&drive) {
            roots.push(drive);
        }
    }
    roots
}

pub fn list_filesystem_roots() -> Vec<String> {
    let platform = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    list_filesystem_roots_with(platform, |p| Path::new(p).exists())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseDirectoryResult {
    pub current_path: String,
    pub parent_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roots: Option<Vec<String>>,
    pub is_git_repo: bool,
    pub mangosteen_initialized: bool,
    pub entries: Vec<BrowseEntry>,
}

/// Lists immediate subdirectories safely for the local directory browser modal.
pub fn browse_directory(target_path: Option<&str>) -> MangosteenResult<BrowseDirectoryResult> {
    let raw_target = target_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    let current = canonical_root(&raw_target)?;
    let parent_path = current
        .parent()
        .filter(|p| *p != current.as_path())
        .map(|p| p.to_string_lossy().into_owned());
    let roots = if cfg!(windows) {
        Some(list_filesystem_roots())
    } else {
        None
    };

    let is_git = |dir: &Path| dir.join(".git").exists();
    let is_mgs = |dir: &Path| dir.join(MANGOSTEEN_DIR).join("project.json").exists();

    let dirents = fs::read_dir(&current).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("无法读取目录 {}: {err}", current.display()),
        )
    })?;

    let mut entries = Vec::new();
    for entry in dirents.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let full = current.join(&name);
        entries.push(BrowseEntry {
            name,
            path: full.to_string_lossy().into_owned(),
            is_directory: true,
            is_git_repo: is_git(&full),
            mangosteen_initialized: is_mgs(&full),
        });
    }

    entries.sort_by(|a, b| {
        b.is_git_repo
            .cmp(&a.is_git_repo)
            .then_with(|| a.name.cmp(&b.name))
    });
    entries.truncate(200);

    Ok(BrowseDirectoryResult {
        current_path: current.to_string_lossy().into_owned(),
        parent_path,
        roots,
        is_git_repo: is_git(&current),
        mangosteen_initialized: is_mgs(&current),
        entries,
    })
}
