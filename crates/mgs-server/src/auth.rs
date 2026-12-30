//! LAN access credentials, session cookies, Bearer auth, login lockout, and cross-origin guards.
//!
//! Mirrors `src/server/auth.ts` with 100% security, format, and behavioral parity.

use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{HeaderMap, Method, Uri};
use hmac::{Hmac, Mac};
use mgs_core::fs::{
    AtomicWriteOptions, atomic_write_json, create_dir_all_with_mode, read_json_strict,
};
use mgs_crypto::scrypt::{encode_scrypt_secret, verify_scrypt_secret};
use mgs_hub::registry::resolve_hub_dir;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use rand::{Rng, RngCore, rngs::OsRng};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use url::Url;

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_COOKIE: &str = "mgs_session";
pub const SESSION_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MAX_LOGIN_FAILURES: u32 = 5;
const LOGIN_LOCKOUT_MS: i64 = 60_000;
const MAX_LOGIN_FAILURE_ENTRIES: usize = 4096;
const AUTH_FILE_MAX_BYTES: usize = 16 * 1024;

static HEX_SHA256_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{64}$").expect("valid hex sha256 regex"));
static HUB_SESSION_TOKEN_SHAPE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^v1\.\d+\.[0-9a-f]{64}$").expect("valid session token shape regex")
});

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthFile {
    schema_version: u32,
    password_hash: String,
    session_secret: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnsureAuthCredentialsResult {
    pub created: bool,
    pub password: Option<String>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn auth_file_path(hub_dir: Option<&Path>) -> PathBuf {
    let base = hub_dir.map(PathBuf::from).unwrap_or_else(resolve_hub_dir);
    base.join("auth.json")
}

fn read_auth_file(hub_dir: &Path) -> MangosteenResult<Option<AuthFile>> {
    let file = auth_file_path(Some(hub_dir));
    let meta = match fs::symlink_metadata(&file) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("读取访问凭据元数据失败: {err}"),
            ));
        }
    };
    if !meta.file_type().is_file() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("拒绝读取非普通文件的访问凭据: {}", file.display()),
        ));
    }
    let raw: serde_json::Value = read_json_strict(&file, AUTH_FILE_MAX_BYTES)?;
    let schema_version = raw.get("schemaVersion").and_then(|v| v.as_u64());
    let password_hash = raw.get("passwordHash").and_then(|v| v.as_str());
    let session_secret = raw.get("sessionSecret").and_then(|v| v.as_str());
    if schema_version != Some(1) || password_hash.is_none() || session_secret.is_none() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!(
                "访问凭据损坏: {}；运行 mgs service password 重置",
                file.display()
            ),
        ));
    }
    Ok(Some(AuthFile {
        schema_version: 1,
        password_hash: password_hash.unwrap().to_string(),
        session_secret: session_secret.unwrap().to_string(),
    }))
}

fn write_auth_file(hub_dir: &Path, file: &AuthFile) -> MangosteenResult<()> {
    create_dir_all_with_mode(hub_dir, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建 Hub 目录失败: {err}"),
        )
    })?;
    atomic_write_json(
        &auth_file_path(Some(hub_dir)),
        file,
        AtomicWriteOptions {
            mode: Some(0o600),
            ..Default::default()
        },
    )
}

fn generate_password() -> String {
    let n: u32 = OsRng.gen_range(100_000..1_000_000);
    n.to_string()
}

fn generate_session_secret_hex() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn encode_password_hash(password: &str) -> MangosteenResult<String> {
    encode_scrypt_secret(password).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("生成密码哈希失败: {err}"),
        )
    })
}

/// Idempotently creates LAN credentials; returns the plaintext only on first creation.
pub fn ensure_auth_credentials(
    hub_dir: Option<&Path>,
) -> MangosteenResult<EnsureAuthCredentialsResult> {
    let base = hub_dir.map(PathBuf::from).unwrap_or_else(resolve_hub_dir);
    if read_auth_file(&base)?.is_some() {
        return Ok(EnsureAuthCredentialsResult {
            created: false,
            password: None,
        });
    }
    let password = generate_password();
    write_auth_file(
        &base,
        &AuthFile {
            schema_version: 1,
            password_hash: encode_password_hash(&password)?,
            session_secret: generate_session_secret_hex(),
        },
    )?;
    Ok(EnsureAuthCredentialsResult {
        created: true,
        password: Some(password),
    })
}

/// Generates a new password; the session secret is preserved so existing logins stay valid.
pub fn reset_auth_password(hub_dir: Option<&Path>) -> MangosteenResult<String> {
    let base = hub_dir.map(PathBuf::from).unwrap_or_else(resolve_hub_dir);
    let existing = read_auth_file(&base)?;
    let password = generate_password();
    let session_secret = existing
        .map(|f| f.session_secret)
        .unwrap_or_else(generate_session_secret_hex);
    write_auth_file(
        &base,
        &AuthFile {
            schema_version: 1,
            password_hash: encode_password_hash(&password)?,
            session_secret,
        },
    )?;
    Ok(password)
}

/// Always reads fresh so a CLI password reset takes effect without restarting the Hub.
pub fn verify_login_password(password: &str, hub_dir: Option<&Path>) -> MangosteenResult<bool> {
    if password.is_empty() {
        return Ok(false);
    }
    let base = hub_dir.map(PathBuf::from).unwrap_or_else(resolve_hub_dir);
    let Some(file) = read_auth_file(&base)? else {
        return Ok(false);
    };
    Ok(verify_scrypt_secret(password, &file.password_hash))
}

fn sign_payload(payload: &str, secret_hex: &str) -> String {
    let secret_bytes = hex::decode(secret_hex).unwrap_or_default();
    let mut mac = <HmacSha256 as Mac>::new_from_slice(&secret_bytes)
        .expect("HMAC-SHA256 accepts keys of any length");
    mac.update(payload.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

pub fn issue_session_token(hub_dir: Option<&Path>) -> MangosteenResult<String> {
    let base = hub_dir.map(PathBuf::from).unwrap_or_else(resolve_hub_dir);
    let Some(file) = read_auth_file(&base)? else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "尚未生成访问凭据；运行 mgs service password",
        ));
    };
    let payload = format!("v1.{}", now_ms() + SESSION_TTL_MS);
    let sig = sign_payload(&payload, &file.session_secret);
    Ok(format!("{payload}.{sig}"))
}

pub fn is_secure_request(headers: &HeaderMap, uri: &Uri) -> bool {
    if let Some(proto) = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
    {
        return proto == "https";
    }
    uri.scheme_str()
        .is_some_and(|s| s.eq_ignore_ascii_case("https"))
}

pub fn session_cookie_header(token: &str, secure: bool) -> String {
    let suffix = if secure { "; Secure" } else { "" };
    format!(
        "{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}{suffix}",
        SESSION_TTL_MS / 1000
    )
}

pub fn expired_session_cookie_header(secure: bool) -> String {
    let suffix = if secure { "; Secure" } else { "" };
    format!("{SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{suffix}")
}

pub fn parse_cookie_value(header: Option<&str>, name: &str) -> Option<String> {
    let header = header?;
    for part in header.split(';') {
        let Some((k, v)) = part.split_once('=') else {
            continue;
        };
        if k.trim() == name {
            let trimmed = v.trim();
            return if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
        }
    }
    None
}

fn verify_token_with_secret(token: &str, secret_hex: &str) -> bool {
    let mut parts = token.split('.');
    let (Some(ver), Some(expiry_str), Some(actual), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    if ver != "v1" {
        return false;
    }
    let Ok(expiry) = expiry_str.parse::<i64>() else {
        return false;
    };
    if expiry <= now_ms() {
        return false;
    }
    if !HEX_SHA256_RE.is_match(actual) {
        return false;
    }
    let expected = sign_payload(&format!("v1.{expiry_str}"), secret_hex);
    if actual.len() != expected.len() {
        return false;
    }
    let Ok(actual_buf) = hex::decode(actual) else {
        return false;
    };
    let Ok(expected_buf) = hex::decode(&expected) else {
        return false;
    };
    if actual_buf.len() != expected_buf.len() {
        return false;
    }
    bool::from(actual_buf.ct_eq(&expected_buf))
}

fn read_auth_file_stat_sig(hub_dir: &Path) -> Option<String> {
    let file = auth_file_path(Some(hub_dir));
    let meta = fs::symlink_metadata(&file).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    let id_part = {
        use std::os::unix::fs::MetadataExt;
        format!("{}:{}:", meta.dev(), meta.ino())
    };
    #[cfg(not(unix))]
    let id_part = String::new();
    Some(format!("{id_part}{mtime_nanos}:{}", meta.len()))
}

struct CachedAuthState {
    sig: Option<String>,
    auth: Option<AuthFile>,
}

fn load_cached_auth(hub_dir: &Path, cache: &Mutex<CachedAuthState>) -> Option<AuthFile> {
    let sig = read_auth_file_stat_sig(hub_dir);
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    if guard.sig != sig {
        guard.sig = sig.clone();
        guard.auth = if sig.is_some() {
            read_auth_file(hub_dir).ok().flatten()
        } else {
            None
        };
    }
    guard.auth.clone()
}

/// Stat-checked predicate identifying whether an HTTP `Authorization` header carries a
/// Mangosteen Hub credential (session token or Hub password).
#[derive(Clone)]
pub struct HubAuthorizationMatcher {
    hub_dir: PathBuf,
    cache: Arc<Mutex<CachedAuthState>>,
}

impl HubAuthorizationMatcher {
    pub fn new(hub_dir: Option<&Path>) -> Self {
        let dir = hub_dir.map(PathBuf::from).unwrap_or_else(resolve_hub_dir);
        let sig = read_auth_file_stat_sig(&dir);
        let auth = if sig.is_some() {
            read_auth_file(&dir).ok().flatten()
        } else {
            None
        };
        Self {
            hub_dir: dir,
            cache: Arc::new(Mutex::new(CachedAuthState { sig, auth })),
        }
    }

    pub fn is_hub_authorization(&self, authorization_header: Option<&str>) -> bool {
        let Some(raw) = authorization_header else {
            return false;
        };
        if raw.len() < 7 || !raw[..7].eq_ignore_ascii_case("bearer ") {
            return false;
        }
        let bearer = raw[7..].trim();
        if bearer.is_empty() {
            return false;
        }
        // Strip anything matching the Hub session token format (even if expired).
        if HUB_SESSION_TOKEN_SHAPE_RE.is_match(bearer) {
            return true;
        }
        let Some(active) = load_cached_auth(&self.hub_dir, &self.cache) else {
            return false;
        };
        if verify_token_with_secret(bearer, &active.session_secret) {
            return true;
        }
        verify_scrypt_secret(bearer, &active.password_hash)
    }
}

/// Stat-checked secret verifier honoring `auth.json` rotation/deletion and login lockout.
#[derive(Clone)]
pub struct SessionVerifier {
    hub_dir: PathBuf,
    cache: Arc<Mutex<CachedAuthState>>,
}

impl SessionVerifier {
    pub fn new(hub_dir: Option<&Path>) -> Self {
        let dir = hub_dir.map(PathBuf::from).unwrap_or_else(resolve_hub_dir);
        let sig = read_auth_file_stat_sig(&dir);
        let auth = if sig.is_some() {
            read_auth_file(&dir).ok().flatten()
        } else {
            None
        };
        Self {
            hub_dir: dir,
            cache: Arc::new(Mutex::new(CachedAuthState { sig, auth })),
        }
    }

    pub fn verify_headers(&self, headers: &HeaderMap, remote_address: Option<&str>) -> bool {
        let cookie_header = headers.get("cookie").and_then(|v| v.to_str().ok());
        let auth_header = headers.get("authorization").and_then(|v| v.to_str().ok());
        self.verify_raw(cookie_header, auth_header, remote_address)
    }

    pub fn verify_raw(
        &self,
        cookie_header: Option<&str>,
        authorization_header: Option<&str>,
        remote_address: Option<&str>,
    ) -> bool {
        let verify_token = |token: &str| -> bool {
            load_cached_auth(&self.hub_dir, &self.cache)
                .is_some_and(|active| verify_token_with_secret(token, &active.session_secret))
        };

        if let Some(cookie) = parse_cookie_value(cookie_header, SESSION_COOKIE)
            && verify_token(&cookie)
        {
            return true;
        }

        if let Some(auth) = authorization_header
            && auth.len() >= 7
            && auth[..7].eq_ignore_ascii_case("bearer ")
        {
            let bearer = auth[7..].trim();
            if bearer.is_empty() {
                return false;
            }
            if verify_token(bearer) {
                return true;
            }
            if login_lock_remaining_ms(remote_address) > 0 {
                return false;
            }
            if let Some(active) = load_cached_auth(&self.hub_dir, &self.cache)
                && verify_scrypt_secret(bearer, &active.password_hash)
            {
                clear_login_failures(remote_address);
                return true;
            }
            record_login_failure(remote_address);
        }
        false
    }
}

pub fn is_loopback_bind(hostname: &str) -> bool {
    let h = hostname.trim().to_ascii_lowercase();
    let unbracketed = h.trim_start_matches('[').trim_end_matches(']');
    unbracketed == "localhost" || unbracketed == "::1" || unbracketed.starts_with("127.")
}

/// Loopback peers are trusted only when the Host header is a loopback literal or the bound
/// hostname. A DNS-rebinding page sends its own domain as Host and fails this check.
pub fn is_local_request(
    remote_address: Option<&str>,
    host_header: Option<&str>,
    bind_hostname: &str,
) -> bool {
    let Some(remote) = remote_address else {
        return false;
    };
    let addr = remote.trim().to_ascii_lowercase();
    if !(addr.starts_with("127.") || addr == "::1" || addr == "::ffff:127.0.0.1") {
        return false;
    }
    let Some(host_raw) = host_header else {
        return false;
    };
    let Ok(parsed) = Url::parse(&format!("http://{host_raw}")) else {
        return false;
    };
    let Some(host_str) = parsed.host_str() else {
        return false;
    };
    let host = host_str
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let bind = bind_hostname
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    host == "localhost" || host == "127.0.0.1" || host == "::1" || host == bind
}

fn normalize_origin(raw: &str) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    if origin == "null" {
        return None;
    }
    Some(origin.to_ascii_lowercase())
}

/// Parses `MANGOSTEEN_ALLOW_ORIGINS` (comma separated) for reverse proxies that rewrite `Host`.
pub fn parse_allowed_origins(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in raw.split(',') {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(norm) = normalize_origin(trimmed)
            && !out.contains(&norm)
        {
            out.push(norm);
        }
    }
    out
}

fn requested_origin(headers: &HeaderMap, uri: &Uri) -> Option<String> {
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| uri.authority().map(|a| a.as_str()))?;
    let scheme = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .or_else(|| uri.scheme_str().map(|s| s.to_ascii_lowercase()))
        .unwrap_or_else(|| "http".to_string());
    normalize_origin(&format!("{scheme}://{host}"))
}

/// Rejects browser requests issued by another origin before authentication.
pub fn is_cross_origin_request(
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    allowed_origins: &[String],
) -> bool {
    if let Some(raw_origin) = headers.get("origin") {
        let Ok(raw_str) = raw_origin.to_str() else {
            return true;
        };
        let Some(origin) = normalize_origin(raw_str) else {
            return true;
        };
        if requested_origin(headers, uri).as_deref() == Some(origin.as_str()) {
            return false;
        }
        return !allowed_origins.iter().any(|allowed| allowed == &origin);
    }
    if matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return false;
    }
    let site = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase());
    matches!(site.as_deref(), Some("cross-site" | "same-site"))
}

#[derive(Debug, Clone)]
struct LoginFailureEntry {
    key: String,
    count: u32,
    locked_until: i64,
    last_failure_at: i64,
}

static LOGIN_FAILURES: LazyLock<Mutex<VecDeque<LoginFailureEntry>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

pub fn login_lock_remaining_ms(remote_address: Option<&str>) -> i64 {
    let key = remote_address.unwrap_or("unknown");
    let mut guard = LOGIN_FAILURES.lock().unwrap_or_else(|e| e.into_inner());
    let Some(pos) = guard.iter().position(|e| e.key == key) else {
        return 0;
    };
    let now = now_ms();
    let entry = &guard[pos];
    if entry.locked_until <= 0 {
        if now - entry.last_failure_at > LOGIN_LOCKOUT_MS {
            guard.remove(pos);
        }
        return 0;
    }
    let remaining = entry.locked_until - now;
    if remaining <= 0 {
        guard.remove(pos);
        return 0;
    }
    remaining
}

pub fn record_login_failure(remote_address: Option<&str>) {
    let key = remote_address.unwrap_or("unknown").to_string();
    let now = now_ms();
    let mut guard = LOGIN_FAILURES.lock().unwrap_or_else(|e| e.into_inner());
    let prev = guard
        .iter()
        .position(|e| e.key == key)
        .and_then(|pos| guard.remove(pos));

    let mut entry = match prev {
        Some(p) if now - p.last_failure_at <= LOGIN_LOCKOUT_MS => p,
        _ => LoginFailureEntry {
            key,
            count: 0,
            locked_until: 0,
            last_failure_at: now,
        },
    };
    entry.count += 1;
    entry.last_failure_at = now;
    if entry.count >= MAX_LOGIN_FAILURES {
        entry.locked_until = now + LOGIN_LOCKOUT_MS;
    }
    guard.push_back(entry);

    if guard.len() > MAX_LOGIN_FAILURE_ENTRIES {
        guard.retain(|e| !(e.locked_until <= now && now - e.last_failure_at > LOGIN_LOCKOUT_MS));
        while guard.len() > MAX_LOGIN_FAILURE_ENTRIES {
            guard.pop_front();
        }
    }
}

pub fn clear_login_failures(remote_address: Option<&str>) {
    let key = remote_address.unwrap_or("unknown");
    let mut guard = LOGIN_FAILURES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(pos) = guard.iter().position(|e| e.key == key) {
        guard.remove(pos);
    }
}
