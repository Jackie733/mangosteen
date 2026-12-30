//! Mobile identity, paired device registry, QR pairing URI, ephemeral single-use pairing invite
//! lifecycle, blind-relay mailbox derivation, and per-device authorization policy.
//!
//! Matches `src/core/mobile_auth.ts` 1:1 on disk schemas, file modes (`0600` inside `0700` hub dir),
//! advisory locking (`mobile.lock`), URI encoding, and error codes.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::future::Future;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::task::{Context, Poll, Waker};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rand::RngCore;
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;

use crate::error::{CryptoError, CryptoResult};
use crate::noise::{
    NOISE_DHLEN, X25519KeyPair, format_public_key_fingerprint, from_base64_url,
    generate_x25519_key_pair, sha256, to_base64_url, x25519_public_key_from_private,
};

pub const MOBILE_IDENTITY_FILENAME: &str = "mobile_identity.json";
pub const MOBILE_CLIENTS_FILENAME: &str = "mobile_clients.json";
pub const MOBILE_CONFIG_FILENAME: &str = "mobile_config.json";
pub const MOBILE_LOCK_FILENAME: &str = "mobile.lock";

/// 1-byte outer wire frame discriminators shared identically with TypeScript (`mobile_channel.ts`)
/// and Swift (`MangosteenTransport`).
pub const MOBILE_WIRE_PAIR_HS: u8 = 0x10;
pub const MOBILE_WIRE_SESSION_HS: u8 = 0x11;
pub const MOBILE_WIRE_TRANSPORT: u8 = 0x20;
pub const MOBILE_WIRE_CONTROL_ERR: u8 = 0x7f;

const MAX_IDENTITY_FILE_BYTES: u64 = 16 * 1024;
const MAX_CONFIG_FILE_BYTES: u64 = 32 * 1024;
const MAX_MOBILE_FILE_BYTES: u64 = 256 * 1024;
const DEFAULT_INVITE_TTL_MS: u64 = 5 * 60 * 1000;
const MIN_INVITE_TTL_MS: u64 = 5_000;
const MAX_INVITE_TTL_MS: u64 = 15 * 60 * 1000;
const MAX_PENDING_INVITES: usize = 32;
const LOCK_STALE_MS: u64 = 15_000;
const LOCK_WAIT_MS: u64 = 5_000;

/// On-disk schema of `<hubDir>/mobile_identity.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MobileIdentityFile {
    pub schema_version: u32,
    pub public_key_b64: String,
    pub private_key_b64: String,
    pub created_at: u64,
}

/// Loaded runtime X25519 identity for mobile E2EE.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobileIdentity {
    pub key_pair: X25519KeyPair,
    pub public_key_b64: String,
    pub fingerprint: String,
    pub created_at: u64,
}

/// Project access scope for a paired mobile device.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MobileProjectScope {
    All,
    Allowlist,
}

/// Per-device authorization policy persisted in `mobile_clients.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileClientPolicy {
    pub project_scope: MobileProjectScope,
    pub allowed_project_ids: Vec<String>,
    /// Allows creating tasks, sending turns, stop/queue/steer, plan/check/review/consult/handoff.
    pub can_chat: bool,
    /// Allows responding to live elicitations & high-risk confirmations.
    pub can_elicit: bool,
    /// Allows Git delivery actions (PR create/sync, Squash merge, branch commit/push).
    pub can_deliver: bool,
    /// Interactive remote shell is strictly disabled in Mobile V1 (always `false`).
    pub can_terminal: bool,
}

impl Default for MobileClientPolicy {
    fn default() -> Self {
        Self {
            project_scope: MobileProjectScope::All,
            allowed_project_ids: Vec::new(),
            can_chat: true,
            can_elicit: true,
            can_deliver: false,
            can_terminal: false,
        }
    }
}

/// Partial policy update or deserialized raw policy input.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileClientPolicyPatch {
    pub project_scope: Option<MobileProjectScope>,
    pub allowed_project_ids: Option<Vec<String>>,
    pub can_chat: Option<bool>,
    pub can_elicit: Option<bool>,
    pub can_deliver: Option<bool>,
    pub can_terminal: Option<bool>,
}

/// Paired mobile device entry stored in `<hubDir>/mobile_clients.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileClientRecord {
    pub id: String,
    pub name: String,
    pub public_key_b64: String,
    pub fingerprint: String,
    pub policy: MobileClientPolicy,
    pub created_at: u64,
    pub last_seen_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MobileClientsFile {
    schema_version: u32,
    clients: Vec<MobileClientRecord>,
}

/// Bark push notification category flags.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileBarkCategories {
    pub approval: bool,
    pub failure: bool,
    pub finished: bool,
}

impl Default for MobileBarkCategories {
    fn default() -> Self {
        Self {
            approval: true,
            failure: true,
            finished: false,
        }
    }
}

/// Bark push notification configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileBarkConfig {
    pub enabled: bool,
    pub server_url: String,
    pub device_key: String,
    /// Optional 32-byte Base64URL AES-256-GCM key shared with Bark client for E2EE ciphertext pushes.
    #[serde(default)]
    pub encryption_key_b64: Option<String>,
    #[serde(default)]
    pub categories: Option<MobileBarkCategories>,
}

/// Input structure for configuring Bark in [`write_mobile_config`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobileBarkConfigInput {
    pub enabled: Option<bool>,
    pub server_url: String,
    pub device_key: String,
    pub encryption_key_b64: Option<String>,
    pub categories: Option<MobileBarkCategoriesPatch>,
}

/// Partial Bark category flags with Mangosteen defaults (`approval=true, failure=true, finished=false`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MobileBarkCategoriesPatch {
    pub approval: Option<bool>,
    pub failure: Option<bool>,
    pub finished: Option<bool>,
}

/// On-disk schema of `<hubDir>/mobile_config.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileConfigFile {
    pub schema_version: u32,
    pub relay_url: Option<String>,
    pub relay_token: Option<String>,
    pub lan_enabled: bool,
    pub bark: Option<MobileBarkConfig>,
}

impl Default for MobileConfigFile {
    fn default() -> Self {
        Self {
            schema_version: 1,
            relay_url: None,
            relay_token: None,
            lan_enabled: true,
            bark: None,
        }
    }
}

/// Tri-state field update for [`MobileConfigPatch`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum PatchField<T> {
    #[default]
    Unchanged,
    Clear,
    Set(T),
}

/// Patch object for [`write_mobile_config`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MobileConfigPatch {
    pub relay_url: PatchField<String>,
    pub relay_token: PatchField<String>,
    pub lan_enabled: Option<bool>,
    pub bark: PatchField<MobileBarkConfigInput>,
}

/// Resolves Mangosteen's hub base directory (`MANGOSTEEN_HUB_DIR` or `~/.mangosteen-hub`).
pub fn resolve_hub_base_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("MANGOSTEEN_HUB_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".mangosteen-hub")
}

pub fn mobile_identity_path(hub_dir: &Path) -> PathBuf {
    hub_dir.join(MOBILE_IDENTITY_FILENAME)
}

pub fn mobile_clients_path(hub_dir: &Path) -> PathBuf {
    hub_dir.join(MOBILE_CLIENTS_FILENAME)
}

pub fn mobile_config_path(hub_dir: &Path) -> PathBuf {
    hub_dir.join(MOBILE_CONFIG_FILENAME)
}

fn mobile_lock_path(hub_dir: &Path) -> PathBuf {
    hub_dir.join(MOBILE_LOCK_FILENAME)
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_valid_client_id(id: &str) -> bool {
    let Some(hex_part) = id.strip_prefix("mob-") else {
        return false;
    };
    (8..=24).contains(&hex_part.len())
        && hex_part
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn sanitize_device_name(name: &str) -> String {
    let trimmed: String = name.trim().chars().take(64).collect();
    if trimmed.is_empty() {
        "iPhone".to_string()
    } else {
        trimmed
    }
}

/// Validates and normalizes a mobile client policy, rejecting `canTerminal: true`.
pub fn normalize_mobile_policy(
    input: Option<&MobileClientPolicyPatch>,
) -> CryptoResult<MobileClientPolicy> {
    if let Some(patch) = input
        && patch.can_terminal == Some(true)
    {
        return Err(CryptoError::CapabilityUnsupported(
            "Mobile V1 does not support granting remote terminal permission".into(),
        ));
    }

    let defaults = MobileClientPolicy::default();
    let project_scope = input
        .and_then(|p| p.project_scope)
        .unwrap_or(MobileProjectScope::All);

    let allowed_project_ids = if project_scope == MobileProjectScope::Allowlist {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        if let Some(ids) = input.and_then(|p| p.allowed_project_ids.as_ref()) {
            for item in ids {
                let trimmed = item.trim();
                if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                    out.push(trimmed.to_string());
                }
            }
        }
        out
    } else {
        Vec::new()
    };

    Ok(MobileClientPolicy {
        project_scope,
        allowed_project_ids,
        can_chat: input.and_then(|p| p.can_chat).unwrap_or(defaults.can_chat),
        can_elicit: input
            .and_then(|p| p.can_elicit)
            .unwrap_or(defaults.can_elicit),
        can_deliver: input
            .and_then(|p| p.can_deliver)
            .unwrap_or(defaults.can_deliver),
        can_terminal: false,
    })
}

fn merge_policy_patch(
    prev: &MobileClientPolicy,
    patch: &MobileClientPolicyPatch,
) -> CryptoResult<MobileClientPolicy> {
    let combined = MobileClientPolicyPatch {
        project_scope: Some(patch.project_scope.unwrap_or(prev.project_scope)),
        allowed_project_ids: Some(
            patch
                .allowed_project_ids
                .clone()
                .unwrap_or_else(|| prev.allowed_project_ids.clone()),
        ),
        can_chat: Some(patch.can_chat.unwrap_or(prev.can_chat)),
        can_elicit: Some(patch.can_elicit.unwrap_or(prev.can_elicit)),
        can_deliver: Some(patch.can_deliver.unwrap_or(prev.can_deliver)),
        can_terminal: patch.can_terminal,
    };
    normalize_mobile_policy(Some(&combined))
}

fn ensure_private_dir(dir: &Path) -> CryptoResult<()> {
    fs::create_dir_all(dir).map_err(|e| {
        CryptoError::ExecutionFailed(format!("failed to create directory {}: {e}", dir.display()))
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn read_regular_json_value(
    file: &Path,
    max_bytes: u64,
    label: &str,
) -> CryptoResult<serde_json::Value> {
    let meta = fs::symlink_metadata(file).map_err(|e| {
        CryptoError::CorruptRecord(format!("failed to stat {label} {}: {e}", file.display()))
    })?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(CryptoError::CorruptRecord(format!(
            "refusing to read non-regular {label}: {}",
            file.display()
        )));
    }
    if meta.len() > max_bytes {
        return Err(CryptoError::CorruptRecord(format!(
            "{label} exceeds maximum allowed size ({max_bytes} bytes): {}",
            file.display()
        )));
    }

    let mut f = fs::File::open(file).map_err(|e| {
        CryptoError::CorruptRecord(format!("failed to open {label} {}: {e}", file.display()))
    })?;
    let opened_meta = f.metadata().map_err(|e| {
        CryptoError::CorruptRecord(format!("failed to fstat {label} {}: {e}", file.display()))
    })?;
    if !opened_meta.file_type().is_file() || opened_meta.len() > max_bytes {
        return Err(CryptoError::CorruptRecord(format!(
            "invalid {label} file metadata: {}",
            file.display()
        )));
    }

    let mut buf = Vec::with_capacity(opened_meta.len() as usize);
    (&mut f)
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| {
            CryptoError::CorruptRecord(format!("failed to read {label} {}: {e}", file.display()))
        })?;
    if (buf.len() as u64) > max_bytes {
        return Err(CryptoError::CorruptRecord(format!(
            "{label} exceeds maximum allowed size ({max_bytes} bytes): {}",
            file.display()
        )));
    }

    let text = String::from_utf8(buf).map_err(|_| {
        CryptoError::CorruptRecord(format!("invalid UTF-8 in {label}: {}", file.display()))
    })?;
    serde_json::from_str(&text).map_err(|_| {
        CryptoError::CorruptRecord(format!("invalid JSON in {label}: {}", file.display()))
    })
}

fn atomic_write_json<T: Serialize>(file_path: &Path, value: &T, mode: u32) -> CryptoResult<()> {
    let dir = file_path
        .parent()
        .ok_or_else(|| CryptoError::InvalidPath("target path has no parent directory".into()))?;
    ensure_private_dir(dir)?;

    let mut serialized = serde_json::to_string_pretty(value)
        .map_err(|e| CryptoError::ExecutionFailed(format!("JSON serialization failed: {e}")))?;
    serialized.push('\n');

    let tmp_name = format!(
        "{}.tmp-{}",
        file_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file"),
        Uuid::new_v4()
    );
    let tmp_path = dir.join(tmp_name);

    let write_res = (|| -> CryptoResult<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(mode);
        }
        #[cfg(not(unix))]
        let _ = mode;
        let mut f = opts.open(&tmp_path).map_err(|e| {
            CryptoError::ExecutionFailed(format!(
                "failed to create temp file {}: {e}",
                tmp_path.display()
            ))
        })?;
        f.write_all(serialized.as_bytes()).map_err(|e| {
            CryptoError::ExecutionFailed(format!(
                "failed to write temp file {}: {e}",
                tmp_path.display()
            ))
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = f.set_permissions(fs::Permissions::from_mode(mode));
        }
        f.sync_all().map_err(|e| {
            CryptoError::ExecutionFailed(format!(
                "failed to fsync temp file {}: {e}",
                tmp_path.display()
            ))
        })?;
        drop(f);
        fs::rename(&tmp_path, file_path).map_err(|e| {
            CryptoError::ExecutionFailed(format!(
                "failed to rename {} -> {}: {e}",
                tmp_path.display(),
                file_path.display()
            ))
        })?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

fn in_process_lock_for(lock_path: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let key = lock_path.to_path_buf();
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(key)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn is_path_not_found(path: &Path) -> bool {
    matches!(
        fs::symlink_metadata(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound
    )
}

fn is_pid_alive(pid: u32) -> Option<bool> {
    if pid == 0 {
        return Some(false);
    }
    if pid == std::process::id() {
        return Some(true);
    }
    #[cfg(target_os = "linux")]
    {
        Some(Path::new(&format!("/proc/{pid}")).exists())
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

fn try_create_lock_file(lock_path: &Path) -> CryptoResult<Option<String>> {
    let token = Uuid::new_v4().to_string();
    let payload = serde_json::json!({
        "token": token,
        "pid": std::process::id(),
        "createdAt": now_unix_ms(),
    })
    .to_string();

    let dir = lock_path
        .parent()
        .ok_or_else(|| CryptoError::InvalidPath("lock path has no parent".into()))?;
    let tmp_path = dir.join(format!(
        "{}.init-{token}",
        lock_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("mobile.lock")
    ));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut f = opts.open(&tmp_path).map_err(|e| {
        CryptoError::ExecutionFailed(format!("failed to create temp lock file: {e}"))
    })?;
    let write_ok = f.write_all(payload.as_bytes());
    drop(f);
    if let Err(e) = write_ok {
        let _ = fs::remove_file(&tmp_path);
        return Err(CryptoError::ExecutionFailed(format!(
            "failed to write temp lock file: {e}"
        )));
    }

    let link_res = fs::hard_link(&tmp_path, lock_path);
    let _ = fs::remove_file(&tmp_path);
    match link_res {
        Ok(()) => Ok(Some(token)),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(None),
        Err(_) => {
            // Fallback for filesystems without hard links.
            let mut fb = OpenOptions::new();
            fb.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                fb.mode(0o600);
            }
            match fb.open(lock_path) {
                Ok(mut file) => {
                    let _ = file.write_all(payload.as_bytes());
                    Ok(Some(token))
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(None),
                Err(e) => Err(CryptoError::ExecutionFailed(format!(
                    "failed to create lock file {}: {e}",
                    lock_path.display()
                ))),
            }
        }
    }
}

fn is_lock_payload_stale(
    val: Option<&serde_json::Value>,
    pre_meta: &fs::Metadata,
    now_ms: u64,
    pid_liveness: impl FnOnce(u32) -> Option<bool>,
) -> bool {
    let mtime_stale = || {
        pre_meta
            .modified()
            .ok()
            .and_then(|m| SystemTime::now().duration_since(m).ok())
            .map(|d| d.as_millis() as u64 > LOCK_STALE_MS)
            .unwrap_or(false)
    };
    let Some(val) = val else {
        return mtime_stale();
    };
    if let Some(pid) = val.get("pid").and_then(|p| p.as_u64())
        && let Some(alive) = pid_liveness(pid as u32)
    {
        return !alive;
    }
    if let Some(created_at) = val.get("createdAt").and_then(|c| c.as_u64()) {
        return now_ms.saturating_sub(created_at) > LOCK_STALE_MS;
    }
    mtime_stale()
}

fn try_break_stale_lock(lock_path: &Path) -> bool {
    let Ok(pre_meta) = fs::symlink_metadata(lock_path) else {
        return false;
    };
    let parsed = fs::read_to_string(lock_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
    if !is_lock_payload_stale(parsed.as_ref(), &pre_meta, now_unix_ms(), is_pid_alive) {
        return false;
    }
    // Re-verify inode identity on Unix before unlinking to narrow concurrent stale-break races.
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let Ok(cur_meta) = fs::symlink_metadata(lock_path) else {
            return false;
        };
        if cur_meta.dev() != pre_meta.dev() || cur_meta.ino() != pre_meta.ino() {
            return false;
        }
    }
    fs::remove_file(lock_path).is_ok()
}

fn release_lock_file(lock_path: &Path, token: &str) {
    if let Ok(raw) = fs::read_to_string(lock_path)
        && let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw)
        && val.get("token").and_then(|t| t.as_str()) == Some(token)
    {
        let _ = fs::remove_file(lock_path);
    }
}

fn with_mobile_advisory_lock<T>(
    hub_dir: &Path,
    f: impl FnOnce() -> CryptoResult<T>,
) -> CryptoResult<T> {
    ensure_private_dir(hub_dir)?;
    let lock_path = mobile_lock_path(hub_dir);
    let in_proc = in_process_lock_for(&lock_path);
    let _in_proc_guard = in_proc.lock().unwrap_or_else(|e| e.into_inner());

    let deadline = Instant::now() + Duration::from_millis(LOCK_WAIT_MS);
    let token = loop {
        if let Some(tok) = try_create_lock_file(&lock_path)? {
            break tok;
        }
        if try_break_stale_lock(&lock_path) {
            continue;
        }
        if Instant::now() >= deadline {
            return Err(CryptoError::LockTimeout(
                "mobile state lock timed out; another process is writing".into(),
            ));
        }
        thread::sleep(Duration::from_millis(15));
    };

    let result = f();
    release_lock_file(&lock_path, &token);
    result
}

/// Reads or atomically creates `<hubDir>/mobile_identity.json` (mode `0600`).
/// Never silently regenerates a corrupt identity file so paired clients cannot suffer silent MITM rotation.
pub fn ensure_mobile_identity(hub_dir: &Path) -> CryptoResult<MobileIdentity> {
    let file = mobile_identity_path(hub_dir);
    match fs::symlink_metadata(&file) {
        Ok(_) => {
            let raw = read_regular_json_value(&file, MAX_IDENTITY_FILE_BYTES, "mobile identity")?;
            let obj = raw.as_object().ok_or_else(|| {
                CryptoError::CorruptRecord(format!(
                    "corrupt mobile identity file: {}",
                    file.display()
                ))
            })?;
            let schema_version = obj.get("schemaVersion").and_then(|v| v.as_u64());
            let public_key_b64 = obj.get("publicKeyB64").and_then(|v| v.as_str());
            let private_key_b64 = obj.get("privateKeyB64").and_then(|v| v.as_str());
            let created_at = obj.get("createdAt").and_then(|v| v.as_u64());

            let (Some(1), Some(pub_b64), Some(priv_b64), Some(created_at)) =
                (schema_version, public_key_b64, private_key_b64, created_at)
            else {
                return Err(CryptoError::CorruptRecord(format!(
                    "corrupt mobile identity file: {}",
                    file.display()
                )));
            };

            let private_key = from_base64_url(priv_b64).map_err(|_| {
                CryptoError::CorruptRecord(format!(
                    "invalid private key encoding in mobile identity file: {}",
                    file.display()
                ))
            })?;
            let public_key = from_base64_url(pub_b64).map_err(|_| {
                CryptoError::CorruptRecord(format!(
                    "invalid public key encoding in mobile identity file: {}",
                    file.display()
                ))
            })?;
            if private_key.len() != NOISE_DHLEN || public_key.len() != NOISE_DHLEN {
                return Err(CryptoError::CorruptRecord(format!(
                    "invalid key length in mobile identity file: {}",
                    file.display()
                )));
            }
            let derived_pub = x25519_public_key_from_private(&private_key).map_err(|_| {
                CryptoError::CorruptRecord(format!(
                    "invalid private key in mobile identity file: {}",
                    file.display()
                ))
            })?;
            if derived_pub.as_slice() != public_key.as_slice() {
                return Err(CryptoError::CorruptRecord(format!(
                    "mobile identity public/private key mismatch: {}",
                    file.display()
                )));
            }

            let key_pair = X25519KeyPair::from_parts(&private_key, &public_key)?;
            let fingerprint = format_public_key_fingerprint(key_pair.public_key());
            Ok(MobileIdentity {
                key_pair,
                public_key_b64: pub_b64.to_string(),
                fingerprint,
                created_at,
            })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            ensure_private_dir(hub_dir)?;
            let key_pair = generate_x25519_key_pair();
            let public_key_b64 = to_base64_url(key_pair.public_key());
            let private_key_b64 = to_base64_url(key_pair.private_key());
            let created_at = now_unix_ms();
            let payload = MobileIdentityFile {
                schema_version: 1,
                public_key_b64: public_key_b64.clone(),
                private_key_b64,
                created_at,
            };
            atomic_write_json(&file, &payload, 0o600)?;
            let fingerprint = format_public_key_fingerprint(key_pair.public_key());
            Ok(MobileIdentity {
                key_pair,
                public_key_b64,
                fingerprint,
                created_at,
            })
        }
        Err(e) => Err(CryptoError::CorruptRecord(format!(
            "cannot read mobile identity file {}: {e}",
            file.display()
        ))),
    }
}

/// Computes an opaque 32-hex mailbox ID from `runtime_id` and Base64URL-encoded runtime static
/// public key so the blind relay never learns raw `runtimeId` or static public keys.
pub fn compute_relay_mailbox_id(runtime_id: &str, runtime_public_key_b64: &str) -> String {
    let input = format!("mangosteen-mailbox-v1:{runtime_id}:{runtime_public_key_b64}");
    let digest = sha256(input.as_bytes());
    hex::encode(&digest[..16])
}

/// Computes an opaque 32-hex mailbox ID from `runtime_id` and raw runtime static public key bytes.
pub fn compute_relay_mailbox_id_from_bytes(runtime_id: &str, runtime_public_key: &[u8]) -> String {
    let pub_b64 = to_base64_url(runtime_public_key);
    compute_relay_mailbox_id(runtime_id, &pub_b64)
}

fn parse_policy_from_value(value: Option<&serde_json::Value>) -> CryptoResult<MobileClientPolicy> {
    let Some(val) = value else {
        return normalize_mobile_policy(None);
    };
    let Some(obj) = val.as_object() else {
        return normalize_mobile_policy(None);
    };
    if obj.get("canTerminal").and_then(|v| v.as_bool()) == Some(true) {
        return Err(CryptoError::CapabilityUnsupported(
            "Mobile V1 does not support granting remote terminal permission".into(),
        ));
    }
    let project_scope = match obj.get("projectScope").and_then(|v| v.as_str()) {
        Some("allowlist") => Some(MobileProjectScope::Allowlist),
        _ => Some(MobileProjectScope::All),
    };
    let allowed_project_ids = obj
        .get("allowedProjectIds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(ToString::to_string))
                .collect()
        });
    let patch = MobileClientPolicyPatch {
        project_scope,
        allowed_project_ids,
        can_chat: obj.get("canChat").and_then(|v| v.as_bool()),
        can_elicit: obj.get("canElicit").and_then(|v| v.as_bool()),
        can_deliver: obj.get("canDeliver").and_then(|v| v.as_bool()),
        can_terminal: obj.get("canTerminal").and_then(|v| v.as_bool()),
    };
    normalize_mobile_policy(Some(&patch))
}

fn read_mobile_clients_file(hub_dir: &Path) -> CryptoResult<MobileClientsFile> {
    let file = mobile_clients_path(hub_dir);
    if is_path_not_found(&file) {
        return Ok(MobileClientsFile {
            schema_version: 1,
            clients: Vec::new(),
        });
    }

    let raw = read_regular_json_value(&file, MAX_MOBILE_FILE_BYTES, "mobile clients")?;
    let obj = raw.as_object().ok_or_else(|| {
        CryptoError::CorruptRecord(format!("corrupt mobile clients file: {}", file.display()))
    })?;
    if obj.get("schemaVersion").and_then(|v| v.as_u64()) != Some(1) {
        return Err(CryptoError::CorruptRecord(format!(
            "corrupt mobile clients file: {}",
            file.display()
        )));
    }
    let items = obj
        .get("clients")
        .and_then(|v| v.as_array())
        .ok_or_else(|| {
            CryptoError::CorruptRecord(format!("corrupt mobile clients file: {}", file.display()))
        })?;

    let mut clients = Vec::with_capacity(items.len());
    for item in items {
        let entry = item.as_object().ok_or_else(|| {
            CryptoError::CorruptRecord(format!("corrupt mobile client entry: {}", file.display()))
        })?;
        let id = entry.get("id").and_then(|v| v.as_str());
        let name = entry.get("name").and_then(|v| v.as_str());
        let public_key_b64 = entry.get("publicKeyB64").and_then(|v| v.as_str());
        let created_at = entry.get("createdAt").and_then(|v| v.as_u64());

        let (Some(id), Some(name), Some(pub_b64), Some(created_at)) =
            (id, name, public_key_b64, created_at)
        else {
            return Err(CryptoError::CorruptRecord(format!(
                "corrupt mobile client entry: {}",
                file.display()
            )));
        };
        if !is_valid_client_id(id) {
            return Err(CryptoError::CorruptRecord(format!(
                "invalid mobile client id in {}: {id}",
                file.display()
            )));
        }
        let pub_bytes = from_base64_url(pub_b64).map_err(|_| {
            CryptoError::CorruptRecord(format!("invalid mobile client public key: {id}"))
        })?;
        if pub_bytes.len() != NOISE_DHLEN {
            return Err(CryptoError::CorruptRecord(format!(
                "invalid mobile client public key length: {id}"
            )));
        }
        let fingerprint = entry
            .get("fingerprint")
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
            .unwrap_or_else(|| format_public_key_fingerprint(&pub_bytes));
        let policy = parse_policy_from_value(entry.get("policy"))?;
        let last_seen_at = entry.get("lastSeenAt").and_then(|v| v.as_u64());
        clients.push(MobileClientRecord {
            id: id.to_string(),
            name: name.to_string(),
            public_key_b64: pub_b64.to_string(),
            fingerprint,
            policy,
            created_at,
            last_seen_at,
        });
    }

    Ok(MobileClientsFile {
        schema_version: 1,
        clients,
    })
}

/// Lists all paired mobile clients stored in `<hubDir>/mobile_clients.json`.
pub fn list_paired_mobile_clients(hub_dir: &Path) -> CryptoResult<Vec<MobileClientRecord>> {
    Ok(read_mobile_clients_file(hub_dir)?.clients)
}

/// Finds a paired mobile client by raw 32-byte X25519 public key.
pub fn find_paired_mobile_client_by_public_key(
    public_key: &[u8],
    hub_dir: &Path,
) -> CryptoResult<Option<MobileClientRecord>> {
    let pub_b64 = to_base64_url(public_key);
    find_paired_mobile_client_by_public_key_b64(&pub_b64, hub_dir)
}

/// Finds a paired mobile client by Base64URL-encoded public key.
pub fn find_paired_mobile_client_by_public_key_b64(
    public_key_b64: &str,
    hub_dir: &Path,
) -> CryptoResult<Option<MobileClientRecord>> {
    Ok(read_mobile_clients_file(hub_dir)?
        .clients
        .into_iter()
        .find(|c| c.public_key_b64 == public_key_b64))
}

/// Finds a paired mobile client by client ID (`mob-...`).
pub fn find_paired_mobile_client_by_id(
    client_id: &str,
    hub_dir: &Path,
) -> CryptoResult<Option<MobileClientRecord>> {
    Ok(read_mobile_clients_file(hub_dir)?
        .clients
        .into_iter()
        .find(|c| c.id == client_id))
}

/// Input for [`register_paired_mobile_client`].
#[derive(Debug, Clone)]
pub struct RegisterMobileClientInput<'a> {
    pub name: &'a str,
    pub public_key: &'a [u8],
    pub policy: Option<MobileClientPolicyPatch>,
}

/// Registers (or updates by public key) a paired mobile client under an advisory lock.
pub fn register_paired_mobile_client(
    input: RegisterMobileClientInput<'_>,
    hub_dir: &Path,
) -> CryptoResult<MobileClientRecord> {
    if input.public_key.len() != NOISE_DHLEN {
        return Err(CryptoError::InvalidInput(
            "mobile client public key must be 32 bytes".into(),
        ));
    }
    let clean_name = sanitize_device_name(input.name);
    let public_key_b64 = to_base64_url(input.public_key);
    let fingerprint = format_public_key_fingerprint(input.public_key);
    let policy = normalize_mobile_policy(input.policy.as_ref())?;

    with_mobile_advisory_lock(hub_dir, || {
        let mut file = read_mobile_clients_file(hub_dir)?;
        let now = now_unix_ms();
        if let Some(existing) = file
            .clients
            .iter_mut()
            .find(|c| c.public_key_b64 == public_key_b64)
        {
            existing.name = clean_name;
            existing.policy = policy;
            existing.last_seen_at = Some(now);
            let record = existing.clone();
            atomic_write_json(&mobile_clients_path(hub_dir), &file, 0o600)?;
            Ok(record)
        } else {
            let mut id_bytes = [0u8; 6];
            OsRng.fill_bytes(&mut id_bytes);
            let record = MobileClientRecord {
                id: format!("mob-{}", hex::encode(id_bytes)),
                name: clean_name,
                public_key_b64,
                fingerprint,
                policy,
                created_at: now,
                last_seen_at: Some(now),
            };
            file.clients.push(record.clone());
            atomic_write_json(&mobile_clients_path(hub_dir), &file, 0o600)?;
            Ok(record)
        }
    })
}

/// Patch for [`update_paired_mobile_client_policy`].
#[derive(Debug, Clone, Default)]
pub struct MobileClientUpdatePatch {
    pub name: Option<String>,
    pub policy: Option<MobileClientPolicyPatch>,
}

/// Updates an existing paired mobile client's name and/or authorization policy.
pub fn update_paired_mobile_client_policy(
    client_id: &str,
    patch: MobileClientUpdatePatch,
    hub_dir: &Path,
) -> CryptoResult<MobileClientRecord> {
    with_mobile_advisory_lock(hub_dir, || {
        let mut file = read_mobile_clients_file(hub_dir)?;
        let Some(existing) = file.clients.iter_mut().find(|c| c.id == client_id) else {
            return Err(CryptoError::not_found(
                format!("paired mobile client not found: {client_id}"),
                None,
            ));
        };
        if let Some(ref raw_name) = patch.name {
            let trimmed: String = raw_name.trim().chars().take(64).collect();
            if !trimmed.is_empty() {
                existing.name = trimmed;
            }
        }
        if let Some(ref policy_patch) = patch.policy {
            existing.policy = merge_policy_patch(&existing.policy, policy_patch)?;
        }
        let updated = existing.clone();
        atomic_write_json(&mobile_clients_path(hub_dir), &file, 0o600)?;
        Ok(updated)
    })
}

/// Updates `lastSeenAt` for a paired mobile client if present.
pub fn touch_mobile_client_last_seen(client_id: &str, hub_dir: &Path) -> CryptoResult<()> {
    if is_path_not_found(&mobile_clients_path(hub_dir)) {
        return Ok(());
    }
    with_mobile_advisory_lock(hub_dir, || {
        let mut file = read_mobile_clients_file(hub_dir)?;
        if let Some(target) = file.clients.iter_mut().find(|c| c.id == client_id) {
            target.last_seen_at = Some(now_unix_ms());
            atomic_write_json(&mobile_clients_path(hub_dir), &file, 0o600)?;
        }
        Ok(())
    })
}

/// Result of [`revoke_paired_mobile_client`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevokeMobileClientResult {
    pub revoked: bool,
    pub client: Option<MobileClientRecord>,
}

/// Permanently removes a paired mobile client from `<hubDir>/mobile_clients.json`.
pub fn revoke_paired_mobile_client(
    client_id: &str,
    hub_dir: &Path,
) -> CryptoResult<RevokeMobileClientResult> {
    if is_path_not_found(&mobile_clients_path(hub_dir)) {
        return Ok(RevokeMobileClientResult {
            revoked: false,
            client: None,
        });
    }
    with_mobile_advisory_lock(hub_dir, || {
        let mut file = read_mobile_clients_file(hub_dir)?;
        let Some(idx) = file.clients.iter().position(|c| c.id == client_id) else {
            return Ok(RevokeMobileClientResult {
                revoked: false,
                client: None,
            });
        };
        let removed = file.clients.remove(idx);
        atomic_write_json(&mobile_clients_path(hub_dir), &file, 0o600)?;
        Ok(RevokeMobileClientResult {
            revoked: true,
            client: Some(removed),
        })
    })
}

/// Reads `<hubDir>/mobile_config.json`, returning defaults if it does not exist.
pub fn read_mobile_config(hub_dir: &Path) -> CryptoResult<MobileConfigFile> {
    let file = mobile_config_path(hub_dir);
    if is_path_not_found(&file) {
        return Ok(MobileConfigFile::default());
    }
    let raw = read_regular_json_value(&file, MAX_CONFIG_FILE_BYTES, "mobile config")?;
    let obj = raw.as_object().ok_or_else(|| {
        CryptoError::CorruptRecord(format!("corrupt mobile config file: {}", file.display()))
    })?;
    if obj.get("schemaVersion").and_then(|v| v.as_u64()) != Some(1) {
        return Err(CryptoError::CorruptRecord(format!(
            "corrupt mobile config file: {}",
            file.display()
        )));
    }
    let relay_url = obj
        .get("relayUrl")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let relay_token = obj
        .get("relayToken")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let lan_enabled = obj
        .get("lanEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let bark = match obj.get("bark") {
        None | Some(serde_json::Value::Null) => None,
        Some(v) => Some(
            serde_json::from_value::<MobileBarkConfig>(v.clone()).map_err(|_| {
                CryptoError::CorruptRecord(format!(
                    "corrupt bark config in mobile config file: {}",
                    file.display()
                ))
            })?,
        ),
    };
    Ok(MobileConfigFile {
        schema_version: 1,
        relay_url,
        relay_token,
        lan_enabled,
        bark,
    })
}

/// Validates and atomically writes updates to `<hubDir>/mobile_config.json` (mode `0600`).
pub fn write_mobile_config(
    patch: MobileConfigPatch,
    hub_dir: &Path,
) -> CryptoResult<MobileConfigFile> {
    with_mobile_advisory_lock(hub_dir, || {
        let prev = read_mobile_config(hub_dir)?;

        let relay_url = match patch.relay_url {
            PatchField::Unchanged => prev.relay_url,
            PatchField::Clear => None,
            PatchField::Set(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    let parsed = Url::parse(trimmed).map_err(|_| {
                        CryptoError::InvalidInput(format!("invalid blind relay URL: {raw}"))
                    })?;
                    match parsed.scheme() {
                        "ws" | "wss" | "http" | "https" => {}
                        _ => {
                            return Err(CryptoError::InvalidInput(
                                "blind relay URL must start with wss://, ws://, https://, or http://"
                                    .into(),
                            ));
                        }
                    }
                    Some(parsed.as_str().trim_end_matches('/').to_string())
                }
            }
        };

        let relay_token = match patch.relay_token {
            PatchField::Unchanged => prev.relay_token,
            PatchField::Clear => None,
            PatchField::Set(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                }
            }
        };

        let bark = match patch.bark {
            PatchField::Unchanged => prev.bark,
            PatchField::Clear => None,
            PatchField::Set(input) => {
                let parsed = Url::parse(input.server_url.trim()).map_err(|_| {
                    CryptoError::InvalidInput(format!(
                        "invalid Bark server URL: {}",
                        input.server_url
                    ))
                })?;
                match parsed.scheme() {
                    "http" | "https" => {}
                    _ => {
                        return Err(CryptoError::InvalidInput(
                            "Bark server URL must start with http:// or https://".into(),
                        ));
                    }
                }
                let device_key = input.device_key.trim();
                if device_key.is_empty() {
                    return Err(CryptoError::InvalidInput(
                        "Bark config requires non-empty deviceKey".into(),
                    ));
                }
                let encryption_key_b64 = match input.encryption_key_b64 {
                    Some(ref raw) if !raw.trim().is_empty() => {
                        let key_buf = from_base64_url(raw)?;
                        if key_buf.len() != 32 {
                            return Err(CryptoError::InvalidInput(
                                "Bark AES-256-GCM encryptionKeyB64 must decode to 32 bytes".into(),
                            ));
                        }
                        Some(raw.trim().to_string())
                    }
                    _ => None,
                };
                let categories = MobileBarkCategories {
                    approval: input
                        .categories
                        .as_ref()
                        .and_then(|c| c.approval)
                        .unwrap_or(true),
                    failure: input
                        .categories
                        .as_ref()
                        .and_then(|c| c.failure)
                        .unwrap_or(true),
                    finished: input
                        .categories
                        .as_ref()
                        .and_then(|c| c.finished)
                        .unwrap_or(false),
                };
                Some(MobileBarkConfig {
                    enabled: input.enabled.unwrap_or(true),
                    server_url: parsed.as_str().trim_end_matches('/').to_string(),
                    device_key: device_key.to_string(),
                    encryption_key_b64,
                    categories: Some(categories),
                })
            }
        };

        let next = MobileConfigFile {
            schema_version: 1,
            relay_url,
            relay_token,
            lan_enabled: patch.lan_enabled.unwrap_or(prev.lan_enabled),
            bark,
        };
        atomic_write_json(&mobile_config_path(hub_dir), &next, 0o600)?;
        Ok(next)
    })
}

/// Parsed Mangosteen QR pairing URI (`mangosteen://pair#...`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPairingUri {
    pub version: u32,
    pub runtime_id: String,
    pub runtime_public_key: [u8; NOISE_DHLEN],
    pub runtime_public_key_b64: String,
    pub invite_id: String,
    pub relay_url: Option<String>,
    pub lan_address: Option<String>,
}

/// Parameters for [`build_pairing_uri`].
#[derive(Debug, Clone)]
pub struct PairingUriParams<'a> {
    pub runtime_id: &'a str,
    pub runtime_public_key_b64: &'a str,
    pub invite_id: &'a str,
    pub relay_url: Option<&'a str>,
    pub lan_address: Option<&'a str>,
}

/// Builds a short-lived pairing URI using the URL fragment (`#...`) so neither web servers
/// nor relays ever see pairing parameters in HTTP request logs. Never includes private keys.
pub fn build_pairing_uri(params: PairingUriParams<'_>) -> String {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    ser.append_pair("v", "1");
    ser.append_pair("rid", params.runtime_id);
    ser.append_pair("rpk", params.runtime_public_key_b64);
    ser.append_pair("inv", params.invite_id);
    if let Some(relay) = params.relay_url
        && !relay.is_empty()
    {
        ser.append_pair("relay", relay);
    }
    if let Some(lan) = params.lan_address
        && !lan.is_empty()
    {
        ser.append_pair("lan", lan);
    }
    format!("mangosteen://pair#{}", ser.finish())
}

/// Parses and validates a `mangosteen://pair#...` QR pairing URI.
pub fn parse_pairing_uri(raw: &str) -> CryptoResult<ParsedPairingUri> {
    let url = Url::parse(raw.trim())
        .map_err(|_| CryptoError::InvalidInput("invalid pairing URI format".into()))?;
    if url.scheme() != "mangosteen" || url.host_str() != Some("pair") {
        return Err(CryptoError::InvalidInput(
            "not a valid Mangosteen pairing URI (must start with mangosteen://pair#)".into(),
        ));
    }
    let frag = url.fragment().unwrap_or("");
    if frag.is_empty() {
        return Err(CryptoError::InvalidInput(
            "pairing URI is missing parameter fragment".into(),
        ));
    }

    let mut version: Option<String> = None;
    let mut runtime_id: Option<String> = None;
    let mut rpk: Option<String> = None;
    let mut invite_id: Option<String> = None;
    let mut relay_url: Option<String> = None;
    let mut lan_address: Option<String> = None;

    for (k, v) in url::form_urlencoded::parse(frag.as_bytes()) {
        match k.as_ref() {
            "v" if version.is_none() => version = Some(v.into_owned()),
            "rid" if runtime_id.is_none() => runtime_id = Some(v.into_owned()),
            "rpk" if rpk.is_none() => rpk = Some(v.into_owned()),
            "inv" if invite_id.is_none() => invite_id = Some(v.into_owned()),
            "relay" if relay_url.is_none() => relay_url = Some(v.into_owned()),
            "lan" if lan_address.is_none() => lan_address = Some(v.into_owned()),
            _ => {}
        }
    }

    if version.as_deref() != Some("1") {
        return Err(CryptoError::ProtocolMismatch(format!(
            "unsupported pairing protocol version: {}",
            version.as_deref().unwrap_or("missing")
        )));
    }

    let runtime_id = runtime_id.unwrap_or_default().trim().to_string();
    let rpk = rpk.unwrap_or_default().trim().to_string();
    let invite_id = invite_id.unwrap_or_default().trim().to_string();
    if runtime_id.is_empty() || rpk.is_empty() || invite_id.is_empty() {
        return Err(CryptoError::InvalidInput(
            "pairing URI missing required fields (rid / rpk / inv)".into(),
        ));
    }

    let pub_vec = from_base64_url(&rpk)?;
    if pub_vec.len() != NOISE_DHLEN {
        return Err(CryptoError::InvalidInput(
            "pairing URI runtime public key has invalid length".into(),
        ));
    }
    let mut runtime_public_key = [0u8; NOISE_DHLEN];
    runtime_public_key.copy_from_slice(&pub_vec);

    let relay_url = relay_url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let lan_address = lan_address
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    Ok(ParsedPairingUri {
        version: 1,
        runtime_id,
        runtime_public_key,
        runtime_public_key_b64: rpk,
        invite_id,
        relay_url,
        lan_address,
    })
}

/// Lifecycle state of an ephemeral single-use pairing invite.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PairingInviteStatus {
    WaitingScan,
    PendingApproval,
    Approved,
    Rejected,
    Expired,
}

/// Public snapshot of a pairing invite.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingInvitePublicView {
    pub invite_id: String,
    pub uri: String,
    pub status: PairingInviteStatus,
    pub created_at: u64,
    pub expires_at: u64,
    pub default_policy: MobileClientPolicy,
    pub sas_code: Option<String>,
    pub client_name: Option<String>,
    pub client_fingerprint: Option<String>,
    pub approved_client_id: Option<String>,
}

/// Host decision delivered to a pending pairing session after SAS comparison.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairingDecision {
    Approved(MobileClientRecord),
    Rejected { reason: String },
}

struct DecisionSlot {
    value: Option<PairingDecision>,
    waker: Option<Waker>,
}

/// Handle returned by [`PairingInviteStore::claim_for_approval`] that supports both
/// `.await` (via [`Future`]) and synchronous `.try_recv()` / `.wait_blocking()` without
/// pulling in an async runtime dependency.
#[derive(Clone)]
pub struct PairingDecisionHandle {
    state: Arc<(Mutex<DecisionSlot>, Condvar)>,
}

impl PairingDecisionHandle {
    fn pair() -> (PairingDecisionSender, Self) {
        let state = Arc::new((
            Mutex::new(DecisionSlot {
                value: None,
                waker: None,
            }),
            Condvar::new(),
        ));
        (
            PairingDecisionSender {
                state: Arc::clone(&state),
            },
            Self { state },
        )
    }

    /// Returns the decision immediately if already resolved.
    pub fn try_recv(&self) -> Option<PairingDecision> {
        let guard = self.state.0.lock().unwrap_or_else(|e| e.into_inner());
        guard.value.clone()
    }

    /// Blocks the current thread until a pairing decision is produced.
    pub fn wait_blocking(&self) -> PairingDecision {
        let (lock, cvar) = &*self.state;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(ref decision) = guard.value {
                return decision.clone();
            }
            guard = cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
    }
}

impl Future for PairingDecisionHandle {
    type Output = PairingDecision;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let mut guard = self.state.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref decision) = guard.value {
            Poll::Ready(decision.clone())
        } else {
            guard.waker = Some(cx.waker().clone());
            Poll::Pending
        }
    }
}

struct PairingDecisionSender {
    state: Arc<(Mutex<DecisionSlot>, Condvar)>,
}

impl PairingDecisionSender {
    fn resolve(self, decision: PairingDecision) {
        let (lock, cvar) = &*self.state;
        let waker = {
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if guard.value.is_none() {
                guard.value = Some(decision);
            }
            guard.waker.take()
        };
        cvar.notify_all();
        if let Some(w) = waker {
            w.wake();
        }
    }
}

/// Input for [`PairingInviteStore::create_invite`].
#[derive(Debug, Clone)]
pub struct CreatePairingInviteInput {
    pub runtime_id: String,
    pub runtime_public_key_b64: String,
    pub relay_url: Option<String>,
    pub lan_address: Option<String>,
    pub default_policy: Option<MobileClientPolicyPatch>,
    pub ttl_ms: Option<u64>,
}

/// Handshake details presented when a mobile client scans and completes Noise_XX for an invite.
#[derive(Debug, Clone)]
pub struct ClaimPairingHandshake {
    pub client_public_key: Vec<u8>,
    pub client_name: String,
    pub sas_code: String,
}

/// Options for [`PairingInviteStore::approve`].
#[derive(Debug, Clone, Default)]
pub struct ApprovePairingOptions {
    pub name: Option<String>,
    pub policy: Option<MobileClientPolicyPatch>,
}

struct InternalInvite {
    invite_id: String,
    uri: String,
    status: PairingInviteStatus,
    created_at: u64,
    expires_at: u64,
    default_policy: MobileClientPolicy,
    sas_code: Option<String>,
    client_name: Option<String>,
    client_public_key: Option<[u8; NOISE_DHLEN]>,
    client_fingerprint: Option<String>,
    approved_client_id: Option<String>,
    decision_senders: Vec<PairingDecisionSender>,
}

impl InternalInvite {
    fn to_public_view(&self) -> PairingInvitePublicView {
        PairingInvitePublicView {
            invite_id: self.invite_id.clone(),
            uri: self.uri.clone(),
            status: self.status,
            created_at: self.created_at,
            expires_at: self.expires_at,
            default_policy: self.default_policy.clone(),
            sas_code: self.sas_code.clone(),
            client_name: self.client_name.clone(),
            client_fingerprint: self.client_fingerprint.clone(),
            approved_client_id: self.approved_client_id.clone(),
        }
    }
}

/// In-memory ephemeral single-use pairing invite registry.
/// Invites expire after 5 minutes (default), can never be reused once scanned/completed,
/// and require explicit desktop/CLI confirmation after SAS verification.
pub struct PairingInviteStore {
    invites: Mutex<HashMap<String, InternalInvite>>,
    now: Arc<dyn Fn() -> u64 + Send + Sync>,
}

impl Default for PairingInviteStore {
    fn default() -> Self {
        Self::new()
    }
}

impl PairingInviteStore {
    pub fn new() -> Self {
        Self {
            invites: Mutex::new(HashMap::new()),
            now: Arc::new(now_unix_ms),
        }
    }

    /// Creates a store with a custom millisecond clock for deterministic tests.
    pub fn with_clock<F>(clock: F) -> Self
    where
        F: Fn() -> u64 + Send + Sync + 'static,
    {
        Self {
            invites: Mutex::new(HashMap::new()),
            now: Arc::new(clock),
        }
    }

    fn sweep_expired_locked(invites: &mut HashMap<String, InternalInvite>, now: u64) {
        for invite in invites.values_mut() {
            if matches!(
                invite.status,
                PairingInviteStatus::WaitingScan | PairingInviteStatus::PendingApproval
            ) && now >= invite.expires_at
            {
                invite.status = PairingInviteStatus::Expired;
                for sender in invite.decision_senders.drain(..) {
                    sender.resolve(PairingDecision::Rejected {
                        reason: "invite_expired".to_string(),
                    });
                }
            }
        }
        if invites.len() > MAX_PENDING_INVITES {
            let mut order: Vec<(String, u64, PairingInviteStatus)> = invites
                .values()
                .map(|v| (v.invite_id.clone(), v.created_at, v.status))
                .collect();
            order.sort_by_key(|(_, created_at, _)| *created_at);
            for (id, _, status) in order {
                if invites.len() <= MAX_PENDING_INVITES {
                    break;
                }
                if !matches!(
                    status,
                    PairingInviteStatus::WaitingScan | PairingInviteStatus::PendingApproval
                ) {
                    invites.remove(&id);
                }
            }
        }
    }

    /// Creates a fresh single-use pairing invite with a `mangosteen://pair#...` URI.
    pub fn create_invite(
        &self,
        input: CreatePairingInviteInput,
    ) -> CryptoResult<PairingInvitePublicView> {
        let default_policy = normalize_mobile_policy(input.default_policy.as_ref())?;
        let now = (self.now)();
        let ttl_ms = input
            .ttl_ms
            .unwrap_or(DEFAULT_INVITE_TTL_MS)
            .clamp(MIN_INVITE_TTL_MS, MAX_INVITE_TTL_MS);
        let uuid_hex = Uuid::new_v4().simple().to_string();
        let invite_id = format!("inv-{}", &uuid_hex[..16]);
        let uri = build_pairing_uri(PairingUriParams {
            runtime_id: &input.runtime_id,
            runtime_public_key_b64: &input.runtime_public_key_b64,
            invite_id: &invite_id,
            relay_url: input.relay_url.as_deref(),
            lan_address: input.lan_address.as_deref(),
        });

        let entry = InternalInvite {
            invite_id: invite_id.clone(),
            uri,
            status: PairingInviteStatus::WaitingScan,
            created_at: now,
            expires_at: now.saturating_add(ttl_ms),
            default_policy,
            sas_code: None,
            client_name: None,
            client_public_key: None,
            client_fingerprint: None,
            approved_client_id: None,
            decision_senders: Vec::new(),
        };
        let view = entry.to_public_view();

        let mut guard = self.invites.lock().unwrap_or_else(|e| e.into_inner());
        Self::sweep_expired_locked(&mut guard, now);
        guard.insert(invite_id, entry);
        Ok(view)
    }

    pub fn get_invite(&self, invite_id: &str) -> Option<PairingInvitePublicView> {
        let now = (self.now)();
        let mut guard = self.invites.lock().unwrap_or_else(|e| e.into_inner());
        Self::sweep_expired_locked(&mut guard, now);
        guard.get(invite_id).map(InternalInvite::to_public_view)
    }

    pub fn list_invites(&self) -> Vec<PairingInvitePublicView> {
        let now = (self.now)();
        let mut guard = self.invites.lock().unwrap_or_else(|e| e.into_inner());
        Self::sweep_expired_locked(&mut guard, now);
        let mut views: Vec<_> = guard.values().map(InternalInvite::to_public_view).collect();
        views.sort_by_key(|a| std::cmp::Reverse(a.created_at));
        views
    }

    /// Claims a `waiting_scan` invite once `Noise_XX` has completed and derived the 6-digit SAS code.
    /// Rejects expired, unknown, or already-claimed/used invites.
    pub fn claim_for_approval(
        &self,
        invite_id: &str,
        handshake: ClaimPairingHandshake,
    ) -> CryptoResult<PairingDecisionHandle> {
        if handshake.client_public_key.len() != NOISE_DHLEN {
            return Err(CryptoError::InvalidInput(
                "client public key must be 32 bytes".into(),
            ));
        }
        let mut pub_arr = [0u8; NOISE_DHLEN];
        pub_arr.copy_from_slice(&handshake.client_public_key);

        let now = (self.now)();
        let mut guard = self.invites.lock().unwrap_or_else(|e| e.into_inner());
        Self::sweep_expired_locked(&mut guard, now);

        let Some(entry) = guard.get_mut(invite_id) else {
            return Err(CryptoError::not_found(
                "pairing invite does not exist or was cleaned up",
                Some("invite_not_found"),
            ));
        };
        if entry.status == PairingInviteStatus::Expired || now >= entry.expires_at {
            entry.status = PairingInviteStatus::Expired;
            return Err(CryptoError::conflict(
                "pairing invite has expired; generate a new QR code on desktop",
                Some("invite_expired"),
            ));
        }
        if entry.status != PairingInviteStatus::WaitingScan {
            return Err(CryptoError::conflict(
                "pairing invite has already been used or cancelled and cannot be reused",
                Some("invite_used"),
            ));
        }

        entry.status = PairingInviteStatus::PendingApproval;
        entry.client_public_key = Some(pub_arr);
        entry.client_name = Some(sanitize_device_name(&handshake.client_name));
        entry.client_fingerprint = Some(format_public_key_fingerprint(&pub_arr));
        entry.sas_code = Some(handshake.sas_code);

        let (sender, handle) = PairingDecisionHandle::pair();
        entry.decision_senders.push(sender);
        Ok(handle)
    }

    /// Approves a `pending_approval` invite, persists the paired client into `hub_dir`, and
    /// delivers [`PairingDecision::Approved`] to the waiting handshake handle.
    pub fn approve(
        &self,
        invite_id: &str,
        options: ApprovePairingOptions,
        hub_dir: &Path,
    ) -> CryptoResult<MobileClientRecord> {
        let now = (self.now)();
        let (client, senders) = {
            let mut guard = self.invites.lock().unwrap_or_else(|e| e.into_inner());
            Self::sweep_expired_locked(&mut guard, now);

            let Some(entry) = guard.get_mut(invite_id) else {
                return Err(CryptoError::not_found(
                    "pairing invite does not exist",
                    None,
                ));
            };
            if entry.status == PairingInviteStatus::Expired || now >= entry.expires_at {
                entry.status = PairingInviteStatus::Expired;
                return Err(CryptoError::conflict(
                    "pairing invite has expired; generate a new QR code",
                    Some("invite_expired"),
                ));
            }
            let (PairingInviteStatus::PendingApproval, Some(client_pub)) =
                (entry.status, entry.client_public_key)
            else {
                return Err(CryptoError::InvalidTransition(format!(
                    "invite status ({:?}) is not awaiting SAS approval",
                    entry.status
                )));
            };

            let merged_policy = match options.policy.as_ref() {
                Some(patch) => merge_policy_patch(&entry.default_policy, patch)?,
                None => entry.default_policy.clone(),
            };
            let client_name = options
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| entry.client_name.clone())
                .unwrap_or_else(|| "iPhone".to_string());

            let policy_patch = MobileClientPolicyPatch {
                project_scope: Some(merged_policy.project_scope),
                allowed_project_ids: Some(merged_policy.allowed_project_ids),
                can_chat: Some(merged_policy.can_chat),
                can_elicit: Some(merged_policy.can_elicit),
                can_deliver: Some(merged_policy.can_deliver),
                can_terminal: Some(false),
            };
            // Hold `self.invites` across persistence so a concurrent `approve()` or `reject()`
            // cannot race with the state transition; resolve wakers only after dropping the lock.
            let client = register_paired_mobile_client(
                RegisterMobileClientInput {
                    name: &client_name,
                    public_key: &client_pub,
                    policy: Some(policy_patch),
                },
                hub_dir,
            )?;

            entry.status = PairingInviteStatus::Approved;
            entry.approved_client_id = Some(client.id.clone());
            let senders = std::mem::take(&mut entry.decision_senders);
            (client, senders)
        };
        for sender in senders {
            sender.resolve(PairingDecision::Approved(client.clone()));
        }
        Ok(client)
    }

    /// Rejects a `waiting_scan` or `pending_approval` invite and notifies any waiting handle.
    pub fn reject(&self, invite_id: &str, reason: Option<&str>) -> bool {
        let now = (self.now)();
        let reason_str = reason.unwrap_or("rejected_by_host").to_string();
        let senders = {
            let mut guard = self.invites.lock().unwrap_or_else(|e| e.into_inner());
            Self::sweep_expired_locked(&mut guard, now);
            let Some(entry) = guard.get_mut(invite_id) else {
                return false;
            };
            if !matches!(
                entry.status,
                PairingInviteStatus::WaitingScan | PairingInviteStatus::PendingApproval
            ) {
                return false;
            }
            entry.status = PairingInviteStatus::Rejected;
            std::mem::take(&mut entry.decision_senders)
        };
        for sender in senders {
            sender.resolve(PairingDecision::Rejected {
                reason: reason_str.clone(),
            });
        }
        true
    }
}

/// Permission kind checked on every `/api/mobile/v1` request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MobilePermissionKind {
    Read,
    Chat,
    Elicit,
    Deliver,
    Terminal,
    Admin,
}

/// Checks whether a paired mobile client is permitted to access `project_id`.
pub fn is_project_allowed_for_mobile_client(client: &MobileClientRecord, project_id: &str) -> bool {
    match client.policy.project_scope {
        MobileProjectScope::All => true,
        MobileProjectScope::Allowlist => client
            .policy
            .allowed_project_ids
            .iter()
            .any(|id| id == project_id),
    }
}

/// Enforces per-device capability and project-allowlist checks on every `/api/mobile/v1` request.
pub fn assert_mobile_client_authorized(
    client: &MobileClientRecord,
    permission: MobilePermissionKind,
    project_id: Option<&str>,
) -> CryptoResult<()> {
    match permission {
        MobilePermissionKind::Terminal => {
            return Err(CryptoError::CapabilityUnsupported(
                "remote terminal is not exposed to mobile clients".into(),
            ));
        }
        MobilePermissionKind::Admin => {
            return Err(CryptoError::CapabilityUnsupported(
                "local high-privilege admin surface is not exposed to mobile clients".into(),
            ));
        }
        _ => {}
    }

    if let Some(pid) = project_id
        && !pid.is_empty()
        && !is_project_allowed_for_mobile_client(client, pid)
    {
        return Err(CryptoError::Forbidden(format!(
            "mobile client is not authorized to access project: {pid}"
        )));
    }

    match permission {
        MobilePermissionKind::Chat if !client.policy.can_chat => Err(CryptoError::Forbidden(
            "mobile client is read-only and cannot send tasks or mutations".into(),
        )),
        MobilePermissionKind::Elicit if !client.policy.can_elicit => Err(CryptoError::Forbidden(
            "mobile client is not authorized to respond to elicitations or confirmations".into(),
        )),
        MobilePermissionKind::Deliver if !client.policy.can_deliver => Err(CryptoError::Forbidden(
            "mobile client is not authorized for Git delivery actions".into(),
        )),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn stale_lock_falls_back_to_created_at_when_pid_liveness_is_unknown() {
        let dir = TempDir::new().unwrap();
        let lock_file = dir.path().join("mobile.lock");
        fs::write(&lock_file, "{}").unwrap();
        let meta = fs::symlink_metadata(&lock_file).unwrap();

        let now = 1_700_000_050_000u64;
        // Fresh lock with unknown PID liveness (e.g. macOS/Windows other process) must NOT be stolen.
        let fresh = serde_json::json!({ "pid": 999_999, "createdAt": now - 1_000 });
        assert!(!is_lock_payload_stale(Some(&fresh), &meta, now, |_| None));

        // Expired lock with unknown PID liveness MUST be considered stale.
        let expired = serde_json::json!({ "pid": 999_999, "createdAt": now - LOCK_STALE_MS - 1 });
        assert!(is_lock_payload_stale(Some(&expired), &meta, now, |_| None));

        // Live PID is never stolen even if createdAt looks old.
        assert!(!is_lock_payload_stale(
            Some(&expired),
            &meta,
            now,
            |_| Some(true)
        ));

        // Confirmed dead PID is broken immediately.
        assert!(is_lock_payload_stale(Some(&fresh), &meta, now, |_| Some(
            false
        )));

        // Current process is always reported alive; PID 0 is always reported dead.
        assert_eq!(is_pid_alive(std::process::id()), Some(true));
        assert_eq!(is_pid_alive(0), Some(false));
    }
}
