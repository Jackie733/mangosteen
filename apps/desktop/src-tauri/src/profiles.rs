use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;
use uuid::Uuid;

pub const DEFAULT_LOCAL_HUB_ID: &str = "local-default";
pub const DEFAULT_LOCAL_HUB_NAME: &str = "本机 Hub";
pub const DEFAULT_LOCAL_HUB_URL: &str = "http://127.0.0.1:4318";
pub const DEFAULT_WINDOWS_LOCAL_HUB_PORT: u16 = 4319;
pub const DEFAULT_POSIX_LOCAL_HUB_PORT: u16 = 4318;
pub const DEFAULT_QUICK_BAR_SHORTCUT: &str = "CommandOrControl+Shift+M";

pub fn default_local_hub_port() -> u16 {
    #[cfg(target_os = "windows")]
    {
        DEFAULT_WINDOWS_LOCAL_HUB_PORT
    }
    #[cfg(not(target_os = "windows"))]
    {
        DEFAULT_POSIX_LOCAL_HUB_PORT
    }
}

pub fn default_local_profile_kind() -> HubProfileKind {
    #[cfg(target_os = "windows")]
    {
        HubProfileKind::LocalWindows
    }
    #[cfg(not(target_os = "windows"))]
    {
        HubProfileKind::LocalMac
    }
}

pub fn default_local_profile_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "本机 Windows"
    }
    #[cfg(target_os = "macos")]
    {
        "本机 macOS"
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        "本机 Linux"
    }
}

pub fn is_local_host_profile_kind(kind: &HubProfileKind) -> bool {
    matches!(kind, HubProfileKind::LocalMac | HubProfileKind::LocalWindows)
}

fn default_quick_bar_shortcut() -> String {
    DEFAULT_QUICK_BAR_SHORTCUT.to_string()
}

fn default_true() -> bool {
    true
}

fn is_false(value: &bool) -> bool {
    !*value
}

pub fn should_bootstrap_default_local_profile(
    cfg: &DesktopConfig,
    local_kind: &HubProfileKind,
) -> bool {
    if cfg.local_oob_dismissed {
        return false;
    }
    !cfg.profiles.iter().any(|p| p.kind == *local_kind)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum HubProfileKind {
    #[default]
    ManualUrl,
    LocalMac,
    LocalWindows,
    LocalWsl,
    RemoteSsh,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HubProfile {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub kind: HubProfileKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wsl_distro: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_remote_port: Option<u16>,
    #[serde(default)]
    pub use_ssh_tunnel: bool,
    /// Bound Mangosteen Runtime UUID established on first verified connection (M2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
    /// Whether this profile participates in the multi-device workspace aggregation (M2/M3).
    /// Legacy profiles lacking this field default to `false` on upgrade so they are never auto-dialed unprompted.
    #[serde(default)]
    pub include_in_workspace: bool,
    /// Opt-in Windows logon keepalive task toggle for WSL profiles (M1, default false).
    #[serde(default)]
    pub wsl_keepalive_enabled: bool,
    /// Persisted dedicated loopback port used only on platforms falling back from `*.localhost`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_bridge_port: Option<u16>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWebhookConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub webhook_url: String,
    #[serde(default)]
    pub public_base_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesktopFeishuDefaultTarget {
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub project_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesktopFeishuConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub app_id: String,
    #[serde(default)]
    pub open_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_target: Option<DesktopFeishuDefaultTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopConfig {
    pub schema_version: u32,
    pub close_to_tray: bool,
    pub active_profile_id: Option<String>,
    pub profiles: Vec<HubProfile>,
    /// Persisted fixed loopback port for the single-listener `*.localhost` bridge (M3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bridge_port: Option<u16>,
    #[serde(default)]
    pub preferred_editor: Option<String>,
    #[serde(default = "default_quick_bar_shortcut")]
    pub quick_bar_shortcut: String,
    #[serde(default)]
    pub node_wsl_map: BTreeMap<String, String>,
    #[serde(default = "default_true")]
    pub desktop_notifications_enabled: bool,
    /// App-level default output language (`"auto" | "zh-CN" | "en"`). `None` until configured in Desktop Settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_language: Option<String>,
    /// App-level webhook notification settings. `None` until configured in Desktop Settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook: Option<DesktopWebhookConfig>,
    /// App-level desktop-hosted Feishu channel config (secret stored in OS keychain).
    #[serde(default)]
    pub feishu: DesktopFeishuConfig,
    /// Set to `true` when the user explicitly removes the host's default local device so startup OOB does not re-create it.
    #[serde(default, skip_serializing_if = "is_false")]
    pub local_oob_dismissed: bool,
    /// Optional preferred profile ID for general conversations (`None` = auto, preferring online local host).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_general_profile_id: Option<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Computes a stable, process-independent 12-hex-char hash (FNV-1a 64-bit) of `profile_id`
/// for deterministic `*.localhost` subdomain assignment across desktop restarts.
pub fn profile_short_hash(profile_id: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in profile_id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{:012x}", hash & 0x0000_ffff_ffff_ffff)
}

/// Stable local-scoped detail view hostname (`p-<hash>.localhost`).
pub fn profile_local_bridge_host(profile_id: &str) -> String {
    format!("p-{}.localhost", profile_short_hash(profile_id))
}

/// Stable legacy/aggregated view hostname (`agg-<hash>.localhost`), completely isolated from local detail storage.
pub fn profile_aggregated_bridge_host(profile_id: &str) -> String {
    format!("agg-{}.localhost", profile_short_hash(profile_id))
}

/// Extracts the effective TCP port from a Hub URL (defaulting to 80 for http / 443 for https / 4318 fallback).
pub fn profile_url_port(raw_url: &str) -> u16 {
    Url::parse(raw_url)
        .ok()
        .and_then(|u| u.port_or_known_default())
        .unwrap_or(4318)
}

/// Matches a `LocalWsl` profile strictly by both WSL distro name and effective port.
pub fn matches_wsl_profile(profile: &HubProfile, distro: &str, port: u16) -> bool {
    profile.kind == HubProfileKind::LocalWsl
        && profile
            .wsl_distro
            .as_deref()
            .is_some_and(|d| d.eq_ignore_ascii_case(distro.trim()))
        && profile_url_port(&profile.url) == port
}

/// Matches a `RemoteSsh` profile strictly by both SSH target host and remote port.
pub fn matches_ssh_profile(profile: &HubProfile, ssh_target: &str, remote_port: u16) -> bool {
    profile.kind == HubProfileKind::RemoteSsh
        && profile.ssh_target.as_deref() == Some(ssh_target.trim())
        && profile.ssh_remote_port.unwrap_or(4318) == remote_port
}

/// Finds an existing profile already bound to `runtime_id`, optionally excluding `exclude_profile_id`.
pub fn find_profile_by_runtime_id<'a>(
    cfg: &'a DesktopConfig,
    runtime_id: &str,
    exclude_profile_id: Option<&str>,
) -> Option<&'a HubProfile> {
    let clean = runtime_id.trim();
    if clean.is_empty() {
        return None;
    }
    cfg.profiles.iter().find(|p| {
        exclude_profile_id != Some(p.id.as_str())
            && p.runtime_id
                .as_deref()
                .is_some_and(|rid| rid.eq_ignore_ascii_case(clean))
    })
}

pub fn desktop_config_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("MANGOSTEEN_DESKTOP_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Some(base) = dirs::config_dir() {
        return base.join("mangosteen-desktop");
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".mangosteen-desktop")
}

pub fn profiles_file_path(dir: &Path) -> PathBuf {
    dir.join("profiles.json")
}

/// Validates and normalizes a Hub base URL (`http://` or `https://`, no embedded credentials, no trailing slash).
pub fn normalize_hub_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Hub 地址不能为空".to_string());
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{}", trimmed)
    };
    let parsed = Url::parse(&with_scheme)
        .map_err(|_| "Hub 地址格式不正确，请输入 http:// 或 https:// 地址".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("Hub 地址仅支持 http:// 或 https:// 协议".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("Hub 地址缺少有效主机名".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("请勿在 Hub URL 中嵌入凭据，请使用密码字段保存在系统钥匙串中".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Hub 基础地址不应包含查询参数或锚点".to_string());
    }
    let normalized = parsed.as_str().trim_end_matches('/').to_string();
    Ok(normalized)
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            schema_version: 2,
            close_to_tray: true,
            active_profile_id: None,
            profiles: Vec::new(),
            bridge_port: None,
            preferred_editor: None,
            quick_bar_shortcut: default_quick_bar_shortcut(),
            node_wsl_map: BTreeMap::new(),
            desktop_notifications_enabled: true,
            output_language: None,
            webhook: None,
            feishu: DesktopFeishuConfig::default(),
            local_oob_dismissed: false,
            default_general_profile_id: None,
        }
    }
}

pub fn load_config(dir: &Path) -> DesktopConfig {
    let file = profiles_file_path(dir);
    let Ok(raw) = fs::read_to_string(&file) else {
        return DesktopConfig::default();
    };
    let Ok(mut cfg) = serde_json::from_str::<DesktopConfig>(&raw) else {
        return DesktopConfig::default();
    };
    if cfg
        .active_profile_id
        .as_ref()
        .is_some_and(|id| !cfg.profiles.iter().any(|p| &p.id == id))
    {
        cfg.active_profile_id = cfg.profiles.first().map(|p| p.id.clone());
    }
    if cfg
        .default_general_profile_id
        .as_ref()
        .is_some_and(|id| !cfg.profiles.iter().any(|p| &p.id == id))
    {
        cfg.default_general_profile_id = None;
    }
    cfg
}

pub fn save_config(dir: &Path, cfg: &DesktopConfig) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("创建桌面配置目录失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    let target = profiles_file_path(dir);
    let tmp = dir.join(format!("profiles.json.tmp-{}", Uuid::new_v4()));
    let json = serde_json::to_string_pretty(cfg).map_err(|e| format!("序列化配置失败: {e}"))?;
    fs::write(&tmp, format!("{json}\n")).map_err(|e| format!("写入临时配置失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存配置失败: {e}")
    })
}

#[derive(Debug, Clone, Default)]
pub struct ProfileMetadataPatch {
    pub kind: Option<HubProfileKind>,
    pub wsl_distro: Option<Option<String>>,
    pub ssh_target: Option<Option<String>>,
    pub ssh_remote_port: Option<Option<u16>>,
    pub use_ssh_tunnel: Option<bool>,
    pub runtime_id: Option<Option<String>>,
    pub include_in_workspace: Option<bool>,
    pub wsl_keepalive_enabled: Option<bool>,
    pub fallback_bridge_port: Option<Option<u16>>,
}

pub fn upsert_profile_with_meta(
    cfg: &mut DesktopConfig,
    id: Option<String>,
    name: String,
    raw_url: String,
    activate: bool,
    meta: ProfileMetadataPatch,
) -> Result<HubProfile, String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err("Hub 名称不能为空".to_string());
    }
    let clean_url = normalize_hub_url(&raw_url)?;
    let ts = now_ms();

    let saved = if let Some(existing_id) = id.filter(|s| !s.trim().is_empty()) {
        if let Some(item) = cfg.profiles.iter_mut().find(|p| p.id == existing_id) {
            item.name = clean_name.to_string();
            item.url = clean_url;
            if let Some(k) = meta.kind {
                item.kind = k;
            }
            if let Some(d) = meta.wsl_distro {
                item.wsl_distro = d;
            }
            if let Some(t) = meta.ssh_target {
                item.ssh_target = t;
            }
            if let Some(rp) = meta.ssh_remote_port {
                item.ssh_remote_port = rp;
            }
            if let Some(ut) = meta.use_ssh_tunnel {
                item.use_ssh_tunnel = ut;
            }
            if let Some(rid) = meta.runtime_id {
                item.runtime_id = rid;
            }
            if let Some(inc) = meta.include_in_workspace {
                item.include_in_workspace = inc;
            }
            if let Some(ka) = meta.wsl_keepalive_enabled {
                item.wsl_keepalive_enabled = ka;
            }
            if let Some(fp) = meta.fallback_bridge_port {
                item.fallback_bridge_port = fp;
            }
            item.updated_at = ts;
            item.clone()
        } else {
            let created = HubProfile {
                id: existing_id,
                name: clean_name.to_string(),
                url: clean_url,
                kind: meta.kind.unwrap_or_default(),
                wsl_distro: meta.wsl_distro.flatten(),
                ssh_target: meta.ssh_target.flatten(),
                ssh_remote_port: meta.ssh_remote_port.flatten(),
                use_ssh_tunnel: meta.use_ssh_tunnel.unwrap_or(false),
                runtime_id: meta.runtime_id.flatten(),
                include_in_workspace: meta.include_in_workspace.unwrap_or(false),
                wsl_keepalive_enabled: meta.wsl_keepalive_enabled.unwrap_or(false),
                fallback_bridge_port: meta.fallback_bridge_port.flatten(),
                created_at: ts,
                updated_at: ts,
            };
            cfg.profiles.push(created.clone());
            created
        }
    } else {
        let created = HubProfile {
            id: format!("hub-{}", &Uuid::new_v4().simple().to_string()[..8]),
            name: clean_name.to_string(),
            url: clean_url,
            kind: meta.kind.unwrap_or_default(),
            wsl_distro: meta.wsl_distro.flatten(),
            ssh_target: meta.ssh_target.flatten(),
            ssh_remote_port: meta.ssh_remote_port.flatten(),
            use_ssh_tunnel: meta.use_ssh_tunnel.unwrap_or(false),
            runtime_id: meta.runtime_id.flatten(),
            include_in_workspace: meta.include_in_workspace.unwrap_or(false),
            wsl_keepalive_enabled: meta.wsl_keepalive_enabled.unwrap_or(false),
            fallback_bridge_port: meta.fallback_bridge_port.flatten(),
            created_at: ts,
            updated_at: ts,
        };
        cfg.profiles.push(created.clone());
        created
    };

    if saved.kind == default_local_profile_kind() {
        cfg.local_oob_dismissed = false;
    }
    if activate || cfg.active_profile_id.is_none() {
        cfg.active_profile_id = Some(saved.id.clone());
    }
    Ok(saved)
}

pub fn upsert_profile(
    cfg: &mut DesktopConfig,
    id: Option<String>,
    name: String,
    raw_url: String,
    activate: bool,
) -> Result<HubProfile, String> {
    upsert_profile_with_meta(
        cfg,
        id,
        name,
        raw_url,
        activate,
        ProfileMetadataPatch::default(),
    )
}

pub fn delete_profile(cfg: &mut DesktopConfig, id: &str) -> Result<(), String> {
    let default_kind = default_local_profile_kind();
    let removed_default_local = cfg
        .profiles
        .iter()
        .find(|p| p.id == id)
        .is_some_and(|p| p.kind == default_kind);
    let before = cfg.profiles.len();
    cfg.profiles.retain(|p| p.id != id);
    if cfg.profiles.len() == before {
        return Err("未找到目标 Hub 配置".to_string());
    }
    if removed_default_local && !cfg.profiles.iter().any(|p| p.kind == default_kind) {
        cfg.local_oob_dismissed = true;
    }
    if cfg.active_profile_id.as_deref() == Some(id) {
        cfg.active_profile_id = cfg.profiles.first().map(|p| p.id.clone());
    }
    if cfg.default_general_profile_id.as_deref() == Some(id) {
        cfg.default_general_profile_id = None;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_valid_hub_urls_and_rejects_unsafe_ones() {
        assert_eq!(
            normalize_hub_url("http://127.0.0.1:4318/").unwrap(),
            "http://127.0.0.1:4318"
        );
        assert_eq!(
            normalize_hub_url("192.168.1.116:4318").unwrap(),
            "http://192.168.1.116:4318"
        );
        assert_eq!(
            normalize_hub_url("https://mgs.example.com/").unwrap(),
            "https://mgs.example.com"
        );
        assert!(normalize_hub_url("ftp://example.com").is_err());
        assert!(normalize_hub_url("http://user:pass@127.0.0.1:4318").is_err());
        assert!(normalize_hub_url("http://127.0.0.1:4318/?a=1").is_err());
    }

    #[test]
    fn persists_identity_workspace_flags_bridge_port_and_handles_legacy_upgrade() {
        let dir = std::env::temp_dir().join(format!("mgs-desktop-prof-{}", Uuid::new_v4()));
        // Fresh config starts empty so Workspace Home renders onboarding CTAs without auto-dialing.
        let mut cfg = load_config(&dir);
        assert!(cfg.profiles.is_empty());
        assert_eq!(cfg.active_profile_id, None);
        assert_eq!(cfg.bridge_port, None);

        cfg.bridge_port = Some(43991);
        let wsl = upsert_profile_with_meta(
            &mut cfg,
            Some("hub-wsl".into()),
            "WSL Ubuntu".into(),
            "http://127.0.0.1:4318".into(),
            true,
            ProfileMetadataPatch {
                kind: Some(HubProfileKind::LocalWsl),
                wsl_distro: Some(Some("Ubuntu-22.04".into())),
                runtime_id: Some(Some("11111111-1111-4111-8111-111111111111".into())),
                include_in_workspace: Some(true),
                wsl_keepalive_enabled: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        let ssh = upsert_profile_with_meta(
            &mut cfg,
            Some("hub-ubuntu".into()),
            "Ubuntu SSH".into(),
            "http://127.0.0.1:4318".into(),
            false,
            ProfileMetadataPatch {
                kind: Some(HubProfileKind::RemoteSsh),
                ssh_target: Some(Some("tsien@192.168.1.116".into())),
                ssh_remote_port: Some(Some(4318)),
                use_ssh_tunnel: Some(true),
                runtime_id: Some(Some("22222222-2222-4222-8222-222222222222".into())),
                include_in_workspace: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        save_config(&dir, &cfg).unwrap();

        let reloaded = load_config(&dir);
        assert_eq!(reloaded.bridge_port, Some(43991));
        assert_eq!(reloaded.profiles.len(), 2);
        let r_wsl = reloaded.profiles.iter().find(|p| p.id == wsl.id).unwrap();
        assert_eq!(
            r_wsl.runtime_id.as_deref(),
            Some("11111111-1111-4111-8111-111111111111")
        );
        assert!(r_wsl.include_in_workspace);
        assert!(r_wsl.wsl_keepalive_enabled);

        // Duplicate runtimeId detection works across profiles while ignoring self.
        assert_eq!(
            find_profile_by_runtime_id(
                &reloaded,
                "11111111-1111-4111-8111-111111111111",
                Some(&ssh.id)
            )
            .map(|p| p.id.as_str()),
            Some("hub-wsl")
        );
        assert!(find_profile_by_runtime_id(
            &reloaded,
            "11111111-1111-4111-8111-111111111111",
            Some(&wsl.id)
        )
        .is_none());

        // Matches WSL by (distro, port) and SSH by (target, remote_port): same host different ports are distinct!
        assert!(matches_wsl_profile(r_wsl, "Ubuntu-22.04", 4318));
        assert!(!matches_wsl_profile(r_wsl, "Debian", 4318));
        assert!(!matches_wsl_profile(r_wsl, "Ubuntu-22.04", 4319));

        let r_ssh = reloaded.profiles.iter().find(|p| p.id == ssh.id).unwrap();
        assert!(matches_ssh_profile(r_ssh, "tsien@192.168.1.116", 4318));
        assert!(!matches_ssh_profile(r_ssh, "tsien@192.168.1.116", 4319));
        assert!(!matches_ssh_profile(r_ssh, "other@192.168.1.116", 4318));

        // Deleting all profiles is permitted so empty state works cleanly.
        let mut cfg2 = reloaded;
        delete_profile(&mut cfg2, &ssh.id).unwrap();
        delete_profile(&mut cfg2, &wsl.id).unwrap();
        assert!(cfg2.profiles.is_empty());
        assert_eq!(cfg2.active_profile_id, None);
        save_config(&dir, &cfg2).unwrap();
        assert!(load_config(&dir).profiles.is_empty());

        // Legacy JSON without runtimeId / includeInWorkspace loads cleanly with includeInWorkspace=false (no auto-dial).
        let legacy_json = r#"{
          "schemaVersion": 1,
          "closeToTray": true,
          "activeProfileId": "hub-legacy",
          "profiles": [{
            "id": "hub-legacy",
            "name": "Legacy",
            "url": "http://192.168.1.5:4318",
            "createdAt": 1,
            "updatedAt": 2
          }]
        }"#;
        fs::write(profiles_file_path(&dir), legacy_json).unwrap();
        let legacy_loaded = load_config(&dir);
        assert_eq!(legacy_loaded.profiles[0].kind, HubProfileKind::ManualUrl);
        assert!(!legacy_loaded.profiles[0].use_ssh_tunnel);
        assert_eq!(legacy_loaded.profiles[0].runtime_id, None);
        assert!(!legacy_loaded.profiles[0].include_in_workspace);
        assert!(!legacy_loaded.profiles[0].wsl_keepalive_enabled);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn generates_stable_deterministic_subdomain_hosts_across_calls() {
        let h1 = profile_local_bridge_host("hub-wsl");
        let h2 = profile_local_bridge_host("hub-wsl");
        let h_other = profile_local_bridge_host("hub-ubuntu");
        let agg = profile_aggregated_bridge_host("hub-wsl");

        assert_eq!(h1, h2);
        assert_ne!(h1, h_other);
        assert_ne!(h1, agg);
        assert!(h1.starts_with("p-") && h1.ends_with(".localhost"));
        assert!(agg.starts_with("agg-") && agg.ends_with(".localhost"));
    }

    #[test]
    fn persists_local_windows_profile_cleanly() {
        let dir = std::env::temp_dir().join(format!("mgs-desktop-win-prof-{}", Uuid::new_v4()));
        let mut cfg = load_config(&dir);

        let win = upsert_profile_with_meta(
            &mut cfg,
            None,
            "本机 Windows".into(),
            "http://127.0.0.1:4319".into(),
            true,
            ProfileMetadataPatch {
                kind: Some(HubProfileKind::LocalWindows),
                include_in_workspace: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        save_config(&dir, &cfg).unwrap();

        let reloaded = load_config(&dir);
        assert_eq!(reloaded.profiles.len(), 1);
        assert_eq!(reloaded.profiles[0].id, win.id);
        assert_eq!(reloaded.profiles[0].kind, HubProfileKind::LocalWindows);
        assert!(is_local_host_profile_kind(&reloaded.profiles[0].kind));
        assert_eq!(profile_url_port(&reloaded.profiles[0].url), DEFAULT_WINDOWS_LOCAL_HUB_PORT);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_local_profile_bootstrap_runs_even_when_wsl_or_ssh_exists_until_dismissed() {
        let default_kind = default_local_profile_kind();
        let mut cfg = DesktopConfig::default();
        assert!(should_bootstrap_default_local_profile(&cfg, &default_kind));

        // Existing WSL / SSH devices must NOT suppress bootstrapping the host's default Windows/macOS device.
        upsert_profile_with_meta(
            &mut cfg,
            None,
            "WSL".into(),
            "http://127.0.0.1:4318".into(),
            true,
            ProfileMetadataPatch {
                kind: Some(HubProfileKind::LocalWsl),
                wsl_distro: Some(Some("Ubuntu".into())),
                include_in_workspace: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(should_bootstrap_default_local_profile(&cfg, &default_kind));

        let local = upsert_profile_with_meta(
            &mut cfg,
            None,
            default_local_profile_name().into(),
            format!("http://127.0.0.1:{}", default_local_hub_port()),
            false,
            ProfileMetadataPatch {
                kind: Some(default_kind.clone()),
                include_in_workspace: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!should_bootstrap_default_local_profile(&cfg, &default_kind));
        assert!(!cfg.local_oob_dismissed);

        // Explicitly deleting the host's default local device records dismissal so startup respects user intent.
        delete_profile(&mut cfg, &local.id).unwrap();
        assert!(cfg.local_oob_dismissed);
        assert!(!should_bootstrap_default_local_profile(&cfg, &default_kind));

        // Re-adding it clears the dismissal flag.
        upsert_profile_with_meta(
            &mut cfg,
            None,
            default_local_profile_name().into(),
            format!("http://127.0.0.1:{}", default_local_hub_port()),
            true,
            ProfileMetadataPatch {
                kind: Some(default_kind.clone()),
                include_in_workspace: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!cfg.local_oob_dismissed);
    }
}
