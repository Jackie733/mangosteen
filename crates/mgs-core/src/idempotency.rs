//! Per-client write idempotency receipt store with canonical request hashing, TTL pruning, and disk persistence.
//!
//! Mirrors `src/core/idempotency.ts`.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::fs::{
    AtomicWriteOptions, atomic_write_json, create_dir_all_with_mode, read_json_strict,
};

pub const MOBILE_IDEMPOTENCY_FILENAME: &str = "mobile_idempotency.json";
const DEFAULT_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES: usize = 2_000;
const MAX_PERSISTED_BYTES: usize = 4 * 1024 * 1024;

static IDEMPOTENCY_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._:-]{8,128}$").expect("valid regex"));

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IdempotencyState {
    InProgress,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdempotencyReceipt {
    pub client_id: String,
    pub key: String,
    pub request_hash: String,
    pub state: IdempotencyState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<Value>,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedIdempotencyFile {
    schema_version: u32,
    receipts: Vec<IdempotencyReceipt>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum IdempotencyBeginResult {
    Acquired,
    Replay {
        status: u16,
        body: Option<Value>,
        completed_at: i64,
    },
    InProgress,
    PayloadMismatch,
}

fn canonicalize_value(value: &Value) -> Value {
    match value {
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_value).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut sorted = Map::new();
            for k in keys {
                sorted.insert(k.clone(), canonicalize_value(&map[k]));
            }
            Value::Object(sorted)
        }
        other => other.clone(),
    }
}

/// Struct preserves exact JS key order `{"method":...,"path":...,"body":...}` for byte-for-byte SHA-256 parity.
#[derive(Serialize)]
struct CanonicalHashEnvelope<'a> {
    method: String,
    path: &'a str,
    body: Value,
}

/// Deterministic SHA-256 hash over method + path + canonicalized JSON body.
pub fn hash_idempotency_request(method: &str, route_path: &str, body: Option<&Value>) -> String {
    let body_val = body.map_or(Value::Null, canonicalize_value);
    let envelope = CanonicalHashEnvelope {
        method: method.to_ascii_uppercase(),
        path: route_path,
        body: body_val,
    };
    let payload = serde_json::to_string(&envelope).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(payload.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn validate_idempotency_key(raw: Option<&str>) -> MangosteenResult<String> {
    let cleaned = raw.map(str::trim).unwrap_or("");
    if !IDEMPOTENCY_KEY_RE.is_match(cleaned) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "变更操作必须提供合法的 Idempotency-Key（8-128 位字母/数字/._:-）",
        ));
    }
    Ok(cleaned.to_string())
}

pub type NowFn = Arc<dyn Fn() -> i64 + Send + Sync>;

fn default_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Clone, Default)]
pub struct IdempotencyStoreOptions {
    pub persist_path: Option<PathBuf>,
    pub ttl_ms: Option<i64>,
    pub max_entries: Option<usize>,
    pub now: Option<NowFn>,
}

/// Per-client write idempotency receipt store preventing duplicate mutations across flaky network retries.
pub struct IdempotencyStore {
    receipts: HashMap<String, IdempotencyReceipt>,
    persist_path: Option<PathBuf>,
    ttl_ms: i64,
    max_entries: usize,
    now: NowFn,
}

impl IdempotencyStore {
    pub fn new(options: IdempotencyStoreOptions) -> Self {
        let mut store = Self {
            receipts: HashMap::new(),
            persist_path: options.persist_path,
            ttl_ms: options.ttl_ms.unwrap_or(DEFAULT_TTL_MS),
            max_entries: options.max_entries.unwrap_or(DEFAULT_MAX_ENTRIES),
            now: options.now.unwrap_or_else(|| Arc::new(default_now)),
        };
        store.load_from_disk();
        store
    }

    fn map_key(client_id: &str, key: &str) -> String {
        format!("{client_id}::{key}")
    }

    fn load_from_disk(&mut self) {
        let Some(ref path) = self.persist_path else {
            return;
        };
        let Ok(stat) = fs::symlink_metadata(path) else {
            return;
        };
        if stat.file_type().is_symlink() || !stat.is_file() {
            return;
        }
        let Ok(raw) = read_json_strict::<Value>(path, MAX_PERSISTED_BYTES) else {
            return;
        };
        let Some(obj) = raw.as_object() else {
            return;
        };
        if obj.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
            return;
        }
        let Some(arr) = obj.get("receipts").and_then(Value::as_array) else {
            return;
        };
        let t = (self.now)();
        for item in arr {
            let Ok(receipt) = serde_json::from_value::<IdempotencyReceipt>(item.clone()) else {
                continue;
            };
            if receipt.state != IdempotencyState::Completed || receipt.expires_at <= t {
                continue;
            }
            let key = Self::map_key(&receipt.client_id, &receipt.key);
            self.receipts.insert(key, receipt);
        }
    }

    fn flush_to_disk(&self) {
        let Some(ref path) = self.persist_path else {
            return;
        };
        if let Some(dir) = path.parent() {
            let _ = create_dir_all_with_mode(dir, 0o700);
        }
        let completed: Vec<IdempotencyReceipt> = self
            .receipts
            .values()
            .filter(|r| r.state == IdempotencyState::Completed)
            .cloned()
            .collect();
        let file = PersistedIdempotencyFile {
            schema_version: 1,
            receipts: completed,
        };
        let _ = atomic_write_json(path, &file, AtomicWriteOptions::with_mode(0o600));
    }

    fn prune(&mut self) {
        let t = (self.now)();
        self.receipts.retain(|_, v| v.expires_at > t);
        if self.receipts.len() > self.max_entries {
            let mut ordered: Vec<(String, i64, IdempotencyState)> = self
                .receipts
                .iter()
                .map(|(k, v)| (k.clone(), v.created_at, v.state))
                .collect();
            ordered.sort_by_key(|(_, created_at, _)| *created_at);
            let excess = self.receipts.len() - self.max_entries;
            for (k, _, state) in ordered.into_iter().take(excess) {
                if state == IdempotencyState::Completed {
                    self.receipts.remove(&k);
                }
            }
        }
    }

    pub fn begin(
        &mut self,
        client_id: &str,
        raw_key: &str,
        request_hash: &str,
    ) -> MangosteenResult<IdempotencyBeginResult> {
        let key = validate_idempotency_key(Some(raw_key))?;
        self.prune();
        let composite = Self::map_key(client_id, &key);
        if let Some(existing) = self.receipts.get(&composite) {
            if existing.request_hash != request_hash {
                return Ok(IdempotencyBeginResult::PayloadMismatch);
            }
            if existing.state == IdempotencyState::InProgress {
                return Ok(IdempotencyBeginResult::InProgress);
            }
            return Ok(IdempotencyBeginResult::Replay {
                status: existing.status.unwrap_or(200),
                body: existing.body.clone(),
                completed_at: existing.completed_at.unwrap_or(existing.created_at),
            });
        }

        let now = (self.now)();
        self.receipts.insert(
            composite,
            IdempotencyReceipt {
                client_id: client_id.to_string(),
                key,
                request_hash: request_hash.to_string(),
                state: IdempotencyState::InProgress,
                status: None,
                body: None,
                created_at: now,
                completed_at: None,
                expires_at: now.saturating_add(self.ttl_ms),
            },
        );
        Ok(IdempotencyBeginResult::Acquired)
    }

    pub fn complete(
        &mut self,
        client_id: &str,
        raw_key: &str,
        status: u16,
        body: Option<Value>,
    ) -> MangosteenResult<()> {
        let key = validate_idempotency_key(Some(raw_key))?;
        let composite = Self::map_key(client_id, &key);
        let completed_at = (self.now)();
        if let Some(existing) = self.receipts.get_mut(&composite) {
            existing.state = IdempotencyState::Completed;
            existing.status = Some(status);
            existing.body = body;
            existing.completed_at = Some(completed_at);
            self.prune();
            self.flush_to_disk();
        }
        Ok(())
    }

    pub fn abort(&mut self, client_id: &str, raw_key: &str) -> MangosteenResult<()> {
        let key = validate_idempotency_key(Some(raw_key))?;
        let composite = Self::map_key(client_id, &key);
        if self
            .receipts
            .get(&composite)
            .is_some_and(|e| e.state == IdempotencyState::InProgress)
        {
            self.receipts.remove(&composite);
        }
        Ok(())
    }

    pub fn lookup(
        &mut self,
        client_id: &str,
        raw_key: &str,
    ) -> MangosteenResult<Option<IdempotencyReceipt>> {
        let key = validate_idempotency_key(Some(raw_key))?;
        self.prune();
        Ok(self.receipts.get(&Self::map_key(client_id, &key)).cloned())
    }

    pub fn clear_client(&mut self, client_id: &str) {
        let before = self.receipts.len();
        self.receipts.retain(|_, v| v.client_id != client_id);
        if self.receipts.len() != before {
            self.flush_to_disk();
        }
    }
}
