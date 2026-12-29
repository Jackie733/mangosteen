use keyring::Entry;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};

const KEYRING_SERVICE: &str = "com.mangosteen.desktop";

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
        || !profile_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("无效的 Hub 配置 ID".to_string());
    }
    Ok(format!("{profile_id}.secret"))
}

fn fallback_secret_path(config_dir: &Path, profile_id: &str) -> Result<PathBuf, String> {
    Ok(config_dir.join("secrets").join(safe_secret_filename(profile_id)?))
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
            // Clean any stale fallback file once OS keychain succeeded.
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
    fs::write(&fallback_path, format!("{trimmed}\n")).map_err(|e| format!("写入本地凭据文件失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&fallback_path, fs::Permissions::from_mode(0o600));
    }
    cache_set(config_dir, profile_id, Some(trimmed.to_string()));
    Ok(())
}

pub fn store_hub_password(config_dir: &Path, profile_id: &str, password: &str) -> Result<(), String> {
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

#[cfg(test)]
pub(crate) fn store_hub_password_for_test(
    config_dir: &Path,
    profile_id: &str,
    password: &str,
) -> Result<(), String> {
    store_hub_password_with_ops(config_dir, profile_id, password, |_, _| Ok(()), |_| {})
}

fn load_hub_password_with_reader<F>(config_dir: &Path, profile_id: &str, read_keychain: F) -> Option<String>
where
    F: FnOnce(&str) -> Option<String>,
{
    // A fallback file only exists when a newer write could not reach the OS keychain
    // (successful OS keychain writes always remove the fallback file).
    // Reading it first prevents reverting to a stale OS keychain entry once the keychain recovers.
    if let Ok(fallback_path) = fallback_secret_path(config_dir, profile_id) {
        if let Ok(raw) = fs::read_to_string(&fallback_path) {
            let trimmed = raw.trim().to_string();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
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
    let mut cache = password_cache()
        .write()
        .unwrap_or_else(|e| e.into_inner());
    // Preserve any concurrent store/delete that populated the slot while reading the OS keychain.
    cache.entry(key).or_insert(loaded).clone()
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

pub fn delete_hub_password(config_dir: &Path, profile_id: &str) -> Result<(), String> {
    delete_hub_password_with_deleter(config_dir, profile_id, |pid| {
        if let Ok(entry) = keyring_entry(pid) {
            let _ = entry.delete_credential();
        }
    })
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
pub(crate) fn delete_hub_password_for_test(
    config_dir: &Path,
    profile_id: &str,
) -> Result<(), String> {
    delete_hub_password_with_deleter(config_dir, profile_id, |_| {})
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use uuid::Uuid;

    #[test]
    fn prefers_newer_fallback_file_over_stale_keychain_entry() {
        let dir = std::env::temp_dir().join(format!("mgs-keychain-test-{}", Uuid::new_v4()));
        let pid = format!("test-prof-{}", &Uuid::new_v4().simple().to_string()[..8]);
        let path = fallback_secret_path(&dir, &pid).unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "new-fallback-secret\n").unwrap();

        // Even when the OS keychain recovers and holds a stale older value, the newer fallback file wins.
        let loaded = load_hub_password_with_reader(&dir, &pid, |_| Some("stale-keychain-secret".into()));
        assert_eq!(loaded.as_deref(), Some("new-fallback-secret"));

        // Once the fallback file is removed (on a subsequent successful keychain write), keychain is read.
        fs::remove_file(&path).unwrap();
        let after_recovery = load_hub_password_with_reader(&dir, &pid, |_| Some("fresh-keychain-secret".into()));
        assert_eq!(after_recovery.as_deref(), Some("fresh-keychain-secret"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn caches_password_reads_and_updates_atomically_on_store_and_delete() {
        let dir = std::env::temp_dir().join(format!("mgs-keychain-cache-{}", Uuid::new_v4()));
        let pid = format!("cache-prof-{}", &Uuid::new_v4().simple().to_string()[..8]);
        let reads = AtomicUsize::new(0);

        // First read populates cache from reader.
        let first = load_hub_password_cached_with_reader(&dir, &pid, |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            Some("initial-secret".into())
        });
        assert_eq!(first.as_deref(), Some("initial-secret"));
        assert_eq!(reads.load(Ordering::SeqCst), 1);

        // Second read hits cache and never re-invokes the OS keychain reader.
        let second = load_hub_password_cached_with_reader(&dir, &pid, |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            Some("should-not-be-read".into())
        });
        assert_eq!(second.as_deref(), Some("initial-secret"));
        assert_eq!(reads.load(Ordering::SeqCst), 1);
        assert!(has_hub_password(&dir, &pid));

        // Storing a new password updates the cache atomically (keychain success path).
        store_hub_password_with_ops(&dir, &pid, "  updated-secret  ", |_, _| Ok(()), |_| {})
            .unwrap();
        let after_store = load_hub_password_cached_with_reader(&dir, &pid, |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            Some("stale-reader-value".into())
        });
        assert_eq!(after_store.as_deref(), Some("updated-secret"));
        assert_eq!(reads.load(Ordering::SeqCst), 1);
        assert!(has_hub_password(&dir, &pid));

        // Storing via file-fallback path also updates the cache atomically.
        store_hub_password_with_ops(
            &dir,
            &pid,
            "fallback-secret",
            |_, _| {
                Err(keyring::Error::NoStorageAccess(Box::new(
                    std::io::Error::other("headless test"),
                )))
            },
            |_| {},
        )
        .unwrap();
        assert_eq!(load_hub_password(&dir, &pid).as_deref(), Some("fallback-secret"));
        assert_eq!(reads.load(Ordering::SeqCst), 1);

        // Deleting sets cached value to None without re-reading OS keychain.
        delete_hub_password_with_deleter(&dir, &pid, |_| {}).unwrap();
        let after_delete = load_hub_password_cached_with_reader(&dir, &pid, |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            Some("should-not-resurrect".into())
        });
        assert_eq!(after_delete, None);
        assert_eq!(reads.load(Ordering::SeqCst), 1);
        assert!(!has_hub_password(&dir, &pid));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn caches_absent_passwords_and_isolates_by_config_dir_and_profile_id() {
        let dir_a = std::env::temp_dir().join(format!("mgs-keychain-a-{}", Uuid::new_v4()));
        let dir_b = std::env::temp_dir().join(format!("mgs-keychain-b-{}", Uuid::new_v4()));
        let pid = format!("iso-prof-{}", &Uuid::new_v4().simple().to_string()[..8]);
        let reads = AtomicUsize::new(0);

        // None is also cached so passwordless profiles do not hammer CredReadW.
        let first = load_hub_password_cached_with_reader(&dir_a, &pid, |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            None
        });
        assert_eq!(first, None);
        let second = load_hub_password_cached_with_reader(&dir_a, &pid, |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            Some("unexpected".into())
        });
        assert_eq!(second, None);
        assert_eq!(reads.load(Ordering::SeqCst), 1);

        // Different config_dir has an isolated cache entry.
        let other_dir = load_hub_password_cached_with_reader(&dir_b, &pid, |_| {
            reads.fetch_add(1, Ordering::SeqCst);
            Some("dir-b-secret".into())
        });
        assert_eq!(other_dir.as_deref(), Some("dir-b-secret"));
        assert_eq!(reads.load(Ordering::SeqCst), 2);
        assert_eq!(load_hub_password(&dir_a, &pid), None);

        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_b);
    }
}
