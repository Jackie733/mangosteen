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
pub const DEFAULT_QUICK_BAR_SHORTCUT: &str = "CommandOrControl+Shift+M";

fn default_quick_bar_shortcut() -> String {
    DEFAULT_QUICK_BAR_SHORTCUT.to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HubProfile {
    pub id: String,
    pub name: String,
    pub url: String,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopConfig {
    pub schema_version: u32,
    pub close_to_tray: bool,
    pub active_profile_id: Option<String>,
    pub profiles: Vec<HubProfile>,
    #[serde(default)]
    pub preferred_editor: Option<String>,
    #[serde(default = "default_quick_bar_shortcut")]
    pub quick_bar_shortcut: String,
    #[serde(default)]
    pub node_wsl_map: BTreeMap<String, String>,
    #[serde(default = "default_true")]
    pub desktop_notifications_enabled: bool,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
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
    let parsed = Url::parse(&with_scheme).map_err(|_| "Hub 地址格式不正确，请输入 http:// 或 https:// 地址".to_string())?;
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
        let ts = now_ms();
        Self {
            schema_version: 1,
            close_to_tray: true,
            active_profile_id: Some(DEFAULT_LOCAL_HUB_ID.to_string()),
            profiles: vec![HubProfile {
                id: DEFAULT_LOCAL_HUB_ID.to_string(),
                name: DEFAULT_LOCAL_HUB_NAME.to_string(),
                url: DEFAULT_LOCAL_HUB_URL.to_string(),
                created_at: ts,
                updated_at: ts,
            }],
            preferred_editor: None,
            quick_bar_shortcut: default_quick_bar_shortcut(),
            node_wsl_map: BTreeMap::new(),
            desktop_notifications_enabled: true,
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
    if cfg.profiles.is_empty() {
        return DesktopConfig::default();
    }
    if cfg.active_profile_id.as_ref().is_none_or(|id| !cfg.profiles.iter().any(|p| &p.id == id)) {
        cfg.active_profile_id = cfg.profiles.first().map(|p| p.id.clone());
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

pub fn upsert_profile(
    cfg: &mut DesktopConfig,
    id: Option<String>,
    name: String,
    raw_url: String,
    activate: bool,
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
            item.updated_at = ts;
            item.clone()
        } else {
            let created = HubProfile {
                id: existing_id,
                name: clean_name.to_string(),
                url: clean_url,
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
            created_at: ts,
            updated_at: ts,
        };
        cfg.profiles.push(created.clone());
        created
    };

    if activate || cfg.active_profile_id.is_none() {
        cfg.active_profile_id = Some(saved.id.clone());
    }
    Ok(saved)
}

pub fn delete_profile(cfg: &mut DesktopConfig, id: &str) -> Result<(), String> {
    if cfg.profiles.len() <= 1 {
        return Err("至少保留一个 Hub 连接配置".to_string());
    }
    let before = cfg.profiles.len();
    cfg.profiles.retain(|p| p.id != id);
    if cfg.profiles.len() == before {
        return Err("未找到目标 Hub 配置".to_string());
    }
    if cfg.active_profile_id.as_deref() == Some(id) {
        cfg.active_profile_id = cfg.profiles.first().map(|p| p.id.clone());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_valid_hub_urls_and_rejects_unsafe_ones() {
        assert_eq!(normalize_hub_url("http://127.0.0.1:4318/").unwrap(), "http://127.0.0.1:4318");
        assert_eq!(normalize_hub_url("192.168.1.116:4318").unwrap(), "http://192.168.1.116:4318");
        assert_eq!(normalize_hub_url("https://mgs.example.com/").unwrap(), "https://mgs.example.com");
        assert!(normalize_hub_url("ftp://example.com").is_err());
        assert!(normalize_hub_url("http://user:pass@127.0.0.1:4318").is_err());
        assert!(normalize_hub_url("http://127.0.0.1:4318/?a=1").is_err());
    }

    #[test]
    fn persists_and_updates_profiles_cleanly() {
        let dir = std::env::temp_dir().join(format!("mgs-desktop-prof-{}", Uuid::new_v4()));
        let mut cfg = load_config(&dir);
        assert_eq!(cfg.profiles.len(), 1);
        assert_eq!(cfg.active_profile_id.as_deref(), Some(DEFAULT_LOCAL_HUB_ID));

        let lan = upsert_profile(&mut cfg, None, "Linux 主控".into(), "http://192.168.1.116:4318/".into(), true).unwrap();
        save_config(&dir, &cfg).unwrap();

        let reloaded = load_config(&dir);
        assert_eq!(reloaded.profiles.len(), 2);
        assert_eq!(reloaded.active_profile_id.as_deref(), Some(lan.id.as_str()));

        let mut cfg2 = reloaded;
        delete_profile(&mut cfg2, &lan.id).unwrap();
        assert_eq!(cfg2.profiles.len(), 1);
        assert_eq!(cfg2.active_profile_id.as_deref(), Some(DEFAULT_LOCAL_HUB_ID));
        assert!(delete_profile(&mut cfg2, DEFAULT_LOCAL_HUB_ID).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
