//! Native OS keychain credential store (`keyring 3`) with `0o600` file fallback,
//! atomic per-`(config_dir, key)` read cache, Feishu secret helpers, and in-memory mock backend.
//!
//! Full port of `apps/desktop/src-tauri/src/keychain.rs`.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};

use keyring::Entry;

pub const KEYRING_SERVICE: &str = "com.mangosteen.desktop";
pub const FEISHU_APP_SECRET_NAME: &str = "feishu_app_secret";

type PasswordCacheKey = (PathBuf, String);
type PasswordCache = RwLock<HashMap<PasswordCacheKey, Option<String>>>;

static PASSWORD_CACHE: OnceLock<PasswordCache> = OnceLock::new();

fn password_cache() -> &'static PasswordCache {
    PASSWORD_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn cache_key(config_dir: &Path, profile_id: &str) -> PasswordCacheKey {
    (config_dir.to_path_buf(), profile_id.to_string())
}

fn cache_get(config_dir: &Path, profile_id: &str) -> Option<Option<String>> {
    let key = cache_key(config_dir, profile_id);
    password_cache()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned()
}

fn cache_set(config_dir: &Path, profile_id: &str, value: Option<String>) {
    let key = cache_key(config_dir, profile_id);
    password_cache()
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, value);
}

fn safe_secret_filename(profile_id: &str) -> Result<String, String> {
    if profile_id.is_empty()
        || profile_id.len() > 64
        || !profile_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("无效的 Hub 配置 ID".to_string());
    }
    Ok(format!("{profile_id}.secret"))
}

fn fallback_secret_path(config_dir: &Path, profile_id: &str) -> Result<PathBuf, String> {
    Ok(config_dir
        .join("secrets")
        .join(safe_secret_filename(profile_id)?))
}

fn keyring_entry(profile_id: &str) -> Result<Entry, String> {
    let key = format!("hub-password:{profile_id}");
    Entry::new(KEYRING_SERVICE, &key).map_err(|e| format!("初始化系统钥匙串失败: {e}"))
}

fn should_use_file_fallback(err: &keyring::Error) -> bool {
    matches!(
        err,
        keyring::Error::PlatformFailure(_) | keyring::Error::NoStorageAccess(_)
    )
}

fn named_secret_id(name: &str) -> Result<String, String> {
    let clean = name.trim();
    if clean.is_empty()
        || clean.len() > 48
        || !clean
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("无效的凭据名称".to_string());
    }
    Ok(format!("app_{clean}"))
}

fn store_hub_password_with_ops<W, D>(
    config_dir: &Path,
    profile_id: &str,
    password: &str,
    write_keychain: W,
    delete_keychain: D,
) -> Result<(), String>
where
    W: FnOnce(&str, &str) -> Result<(), keyring::Error>,
    D: FnOnce(&str),
{
    let trimmed = password.trim();
    if trimmed.is_empty() {
        return delete_hub_password_with_deleter(config_dir, profile_id, delete_keychain);
    }
    let fallback_path = fallback_secret_path(config_dir, profile_id)?;
    match write_keychain(profile_id, trimmed) {
        Ok(()) => {
            // Remove any stale fallback file once OS keychain succeeded.
            let _ = fs::remove_file(&fallback_path);
            cache_set(config_dir, profile_id, Some(trimmed.to_string()));
            return Ok(());
        }
        Err(err) if !should_use_file_fallback(&err) => {
            return Err(format!("写入系统钥匙串失败: {err}"));
        }
        Err(_) => {
            // Best-effort clear stale OS keychain value when falling back to 0600 file.
            delete_keychain(profile_id);
        }
    }
    if let Some(parent) = fallback_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建凭据目录失败: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    fs::write(&fallback_path, format!("{trimmed}\n"))
        .map_err(|e| format!("写入本地凭据文件失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&fallback_path, fs::Permissions::from_mode(0o600));
    }
    cache_set(config_dir, profile_id, Some(trimmed.to_string()));
    Ok(())
}

fn load_hub_password_with_reader<F>(
    config_dir: &Path,
    profile_id: &str,
    read_keychain: F,
) -> Option<String>
where
    F: FnOnce(&str) -> Option<String>,
{
    if let Ok(fallback_path) = fallback_secret_path(config_dir, profile_id)
        && let Ok(raw) = fs::read_to_string(&fallback_path)
    {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    read_keychain(profile_id)
}

fn load_hub_password_cached_with_reader<F>(
    config_dir: &Path,
    profile_id: &str,
    read_keychain: F,
) -> Option<String>
where
    F: FnOnce(&str) -> Option<String>,
{
    if let Some(cached) = cache_get(config_dir, profile_id) {
        return cached;
    }
    let loaded = load_hub_password_with_reader(config_dir, profile_id, read_keychain);
    let key = cache_key(config_dir, profile_id);
    let mut cache = password_cache().write().unwrap_or_else(|e| e.into_inner());
    cache.entry(key).or_insert(loaded).clone()
}

fn delete_hub_password_with_deleter<D>(
    config_dir: &Path,
    profile_id: &str,
    delete_keychain: D,
) -> Result<(), String>
where
    D: FnOnce(&str),
{
    delete_keychain(profile_id);
    if let Ok(path) = fallback_secret_path(config_dir, profile_id) {
        let _ = fs::remove_file(path);
    }
    cache_set(config_dir, profile_id, None);
    Ok(())
}

/// Abstract secret storage backend allowing deterministic in-memory mocking in headless tests.
pub trait SecretStore: Send + Sync {
    fn store_hub_password(
        &self,
        config_dir: &Path,
        profile_id: &str,
        password: &str,
    ) -> Result<(), String>;

    fn load_hub_password(&self, config_dir: &Path, profile_id: &str) -> Option<String>;

    fn has_hub_password(&self, config_dir: &Path, profile_id: &str) -> bool {
        self.load_hub_password(config_dir, profile_id).is_some()
    }

    fn delete_hub_password(&self, config_dir: &Path, profile_id: &str) -> Result<(), String>;

    fn store_named_secret(
        &self,
        config_dir: &Path,
        name: &str,
        secret: &str,
    ) -> Result<(), String> {
        let id = named_secret_id(name)?;
        self.store_hub_password(config_dir, &id, secret)
    }

    fn load_named_secret(&self, config_dir: &Path, name: &str) -> Option<String> {
        let id = named_secret_id(name).ok()?;
        self.load_hub_password(config_dir, &id)
    }

    fn has_named_secret(&self, config_dir: &Path, name: &str) -> bool {
        self.load_named_secret(config_dir, name).is_some()
    }

    fn delete_named_secret(&self, config_dir: &Path, name: &str) -> Result<(), String> {
        let id = named_secret_id(name)?;
        self.delete_hub_password(config_dir, &id)
    }

    fn store_feishu_secret(&self, config_dir: &Path, secret: &str) -> Result<(), String> {
        self.store_named_secret(config_dir, FEISHU_APP_SECRET_NAME, secret)
    }

    fn load_feishu_secret(&self, config_dir: &Path) -> Option<String> {
        self.load_named_secret(config_dir, FEISHU_APP_SECRET_NAME)
    }

    fn has_feishu_secret(&self, config_dir: &Path) -> bool {
        self.has_named_secret(config_dir, FEISHU_APP_SECRET_NAME)
    }

    fn delete_feishu_secret(&self, config_dir: &Path) -> Result<(), String> {
        self.delete_named_secret(config_dir, FEISHU_APP_SECRET_NAME)
    }
}

/// Native OS keychain (`keyring 3`) + `0o600` file fallback implementation.
#[derive(Debug, Clone, Copy, Default)]
pub struct OsKeychainStore;

impl SecretStore for OsKeychainStore {
    fn store_hub_password(
        &self,
        config_dir: &Path,
        profile_id: &str,
        password: &str,
    ) -> Result<(), String> {
        store_hub_password(config_dir, profile_id, password)
    }

    fn load_hub_password(&self, config_dir: &Path, profile_id: &str) -> Option<String> {
        load_hub_password(config_dir, profile_id)
    }

    fn delete_hub_password(&self, config_dir: &Path, profile_id: &str) -> Result<(), String> {
        delete_hub_password(config_dir, profile_id)
    }
}

/// Pure in-memory secret store for headless tests and sandboxed CI runs.
/// Enforces the exact same ID validation and whitespace trimming as [`OsKeychainStore`].
#[derive(Debug, Default)]
pub struct MemorySecretStore {
    entries: RwLock<HashMap<(PathBuf, String), String>>,
}

impl MemorySecretStore {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Number of non-empty secrets currently held in memory.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.read().unwrap_or_else(|e| e.into_inner()).len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl SecretStore for MemorySecretStore {
    fn store_hub_password(
        &self,
        config_dir: &Path,
        profile_id: &str,
        password: &str,
    ) -> Result<(), String> {
        let _ = safe_secret_filename(profile_id)?;
        let trimmed = password.trim();
        let key = (config_dir.to_path_buf(), profile_id.to_string());
        let mut guard = self.entries.write().unwrap_or_else(|e| e.into_inner());
        if trimmed.is_empty() {
            guard.remove(&key);
        } else {
            guard.insert(key, trimmed.to_string());
        }
        Ok(())
    }

    fn load_hub_password(&self, config_dir: &Path, profile_id: &str) -> Option<String> {
        let _ = safe_secret_filename(profile_id).ok()?;
        let key = (config_dir.to_path_buf(), profile_id.to_string());
        self.entries
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
    }

    fn delete_hub_password(&self, config_dir: &Path, profile_id: &str) -> Result<(), String> {
        let _ = safe_secret_filename(profile_id)?;
        let key = (config_dir.to_path_buf(), profile_id.to_string());
        self.entries
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
        Ok(())
    }
}

pub fn store_hub_password(
    config_dir: &Path,
    profile_id: &str,
    password: &str,
) -> Result<(), String> {
    store_hub_password_with_ops(
        config_dir,
        profile_id,
        password,
        |pid, secret| match keyring_entry(pid) {
            Ok(entry) => entry.set_password(secret),
            Err(_) => Err(keyring::Error::NoStorageAccess(Box::new(
                std::io::Error::other("keyring entry unavailable"),
            ))),
        },
        |pid| {
            if let Ok(entry) = keyring_entry(pid) {
                let _ = entry.delete_credential();
            }
        },
    )
}

pub fn load_hub_password(config_dir: &Path, profile_id: &str) -> Option<String> {
    load_hub_password_cached_with_reader(config_dir, profile_id, |pid| {
        if let Ok(entry) = keyring_entry(pid) {
            match entry.get_password() {
                Ok(secret) => {
                    let trimmed = secret.trim().to_string();
                    if !trimmed.is_empty() {
                        return Some(trimmed);
                    }
                }
                Err(keyring::Error::NoEntry) => {}
                Err(_) => {}
            }
        }
        None
    })
}

pub fn has_hub_password(config_dir: &Path, profile_id: &str) -> bool {
    load_hub_password(config_dir, profile_id).is_some()
}

pub fn delete_hub_password(config_dir: &Path, profile_id: &str) -> Result<(), String> {
    delete_hub_password_with_deleter(config_dir, profile_id, |pid| {
        if let Ok(entry) = keyring_entry(pid) {
            let _ = entry.delete_credential();
        }
    })
}

pub fn store_named_secret(config_dir: &Path, name: &str, secret: &str) -> Result<(), String> {
    let id = named_secret_id(name)?;
    store_hub_password(config_dir, &id, secret)
}

pub fn load_named_secret(config_dir: &Path, name: &str) -> Option<String> {
    let id = named_secret_id(name).ok()?;
    load_hub_password(config_dir, &id)
}

pub fn has_named_secret(config_dir: &Path, name: &str) -> bool {
    load_named_secret(config_dir, name).is_some()
}

pub fn delete_named_secret(config_dir: &Path, name: &str) -> Result<(), String> {
    let id = named_secret_id(name)?;
    delete_hub_password(config_dir, &id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use uuid::Uuid;

    #[test]
    fn prefers_newer_fallback_file_over_stale_keychain_entry() {
        let dir = std::env::temp_dir().join(format!("mgs-gpui-keychain-{}", Uuid::new_v4()));
        let pid = format!("test-prof-{}", &Uuid::new_v4().simple().to_string()[..8]);
        let path = fallback_secret_path(&dir, &pid).unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "new-fallback-secret\n").unwrap();

        let loaded =
            load_hub_password_with_reader(&dir, &pid, |_| Some("stale-keychain-secret".into()));
        assert_eq!(loaded.as_deref(), Some("new-fallback-secret"));

        fs::remove_file(&path).unwrap();
        let after_recovery =
            load_hub_password_with_reader(&dir, &pid, |_| Some("fresh-keychain-secret".into()));
        assert_eq!(after_recovery.as_deref(), Some("fresh-keychain-secret"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn caches_reads_and_updates_atomically() {
        let dir = std::env::temp_dir().join(format!("mgs-gpui-kcache-{}", Uuid::new_v4()));
        let pid = format!("cache-prof-{}", &Uuid::new_v4().simple().to_string()[..8]);
        let reads = AtomicUsize::new(0);

        let first = load_hub_password_cached_with_reader(&dir, &pid, |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            Some("initial-secret".into())
        });
        assert_eq!(first.as_deref(), Some("initial-secret"));
        assert_eq!(reads.load(Ordering::SeqCst), 1);

        let second = load_hub_password_cached_with_reader(&dir, &pid, |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            Some("should-not-read".into())
        });
        assert_eq!(second.as_deref(), Some("initial-secret"));
        assert_eq!(reads.load(Ordering::SeqCst), 1);

        store_hub_password_with_ops(&dir, &pid, "  updated  ", |_, _| Ok(()), |_| {}).unwrap();
        assert_eq!(load_hub_password(&dir, &pid).as_deref(), Some("updated"));

        delete_hub_password_with_deleter(&dir, &pid, |_| {}).unwrap();
        assert_eq!(load_hub_password(&dir, &pid), None);

        let _ = fs::remove_dir_all(&dir);
    }
}
