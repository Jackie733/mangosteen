use keyring::Entry;
use std::fs;
use std::path::{Path, PathBuf};

const KEYRING_SERVICE: &str = "com.mangosteen.desktop";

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

pub fn store_hub_password(config_dir: &Path, profile_id: &str, password: &str) -> Result<(), String> {
    let trimmed = password.trim();
    if trimmed.is_empty() {
        return delete_hub_password(config_dir, profile_id);
    }
    let fallback_path = fallback_secret_path(config_dir, profile_id)?;
    if let Ok(entry) = keyring_entry(profile_id) {
        match entry.set_password(trimmed) {
            Ok(()) => {
                // Clean any stale fallback file once OS keychain succeeded.
                let _ = fs::remove_file(&fallback_path);
                return Ok(());
            }
            Err(err) if !should_use_file_fallback(&err) => {
                return Err(format!("写入系统钥匙串失败: {err}"));
            }
            Err(_) => {
                // Best-effort clear stale OS keychain value when falling back to 0600 file.
                let _ = entry.delete_credential();
            }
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
    Ok(())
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

pub fn load_hub_password(config_dir: &Path, profile_id: &str) -> Option<String> {
    load_hub_password_with_reader(config_dir, profile_id, |pid| {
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
    if let Ok(entry) = keyring_entry(profile_id) {
        let _ = entry.delete_credential();
    }
    if let Ok(path) = fallback_secret_path(config_dir, profile_id) {
        let _ = fs::remove_file(path);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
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
}
