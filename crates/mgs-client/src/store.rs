//! Local SQLite cache for devices, projects, tasks, messages, offline drafts,
//! pending idempotent writes, and stream sync cursors.
//!
//! Shared by Desktop (`GPUI`) and iOS (`mgs-ffi`), preserving 100% invariant parity with
//! `apps/ios/Packages/MangosteenStore/Sources/MangosteenStore/LocalStore.swift`:
//! - WAL mode (`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`)
//! - Versioned schema migrations (`PRAGMA user_version` + `schema_migrations` table)
//! - Strict `(runtime_id, project_id, task_id)` composite keys preventing cross-runtime collision
//! - Physical table separation: `clear_cache_preserving_drafts()` wipes ONLY cached server data
//!   and NEVER deletes `local_drafts` or `pending_ops`
//! - `wipe_runtime(runtime_id)` atomically purges every record for a revoked device without
//!   touching any other runtime

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_protocol::mobile::{MobileSnapshotResponse, RuntimeTaskKey};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

pub const CURRENT_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("store I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("JSON serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("store mutex poisoned")]
    LockPoisoned,
}

pub type StoreResult<T> = Result<T, StoreError>;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Reads a millisecond timestamp column written either as SQLite `INTEGER` (Rust) or
/// `REAL` (legacy Swift `LocalStore.swift`).
fn read_timestamp_ms(row: &Row<'_>, idx: usize) -> rusqlite::Result<i64> {
    match row.get_ref(idx)? {
        ValueRef::Integer(i) => Ok(i),
        ValueRef::Real(f) => Ok(f as i64),
        other => Err(rusqlite::Error::InvalidColumnType(
            idx,
            "timestamp".to_string(),
            other.data_type(),
        )),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingWriteState {
    Sending,
    Unknown,
    Confirmed,
}

fn deserialize_i64_or_f64<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Num {
        Int(i64),
        Float(f64),
    }
    match Num::deserialize(deserializer)? {
        Num::Int(v) => Ok(v),
        Num::Float(f) => Ok(f as i64),
    }
}

/// Idempotent write operation persisted across app restarts/offline periods.
/// Wire-compatible with `PendingWriteOperation` in `LocalStore.swift`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingWriteOperation {
    pub idempotency_key: String,
    pub runtime_id: String,
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub summary: String,
    pub state: PendingWriteState,
    #[serde(deserialize_with = "deserialize_i64_or_f64")]
    pub created_at: i64,
}

/// Offline composer draft scoped strictly to `(runtime_id, project_id, task_id)`.
/// Wire-compatible with `LocalDraftRecord` in `LocalStore.swift`, with optional structured
/// `meta_json` for Desktop composer state (mentions, attachments, plan quotes, diff comments).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDraftRecord {
    pub scope_key: String,
    pub runtime_id: String,
    pub project_id: String,
    pub task_id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta_json: Option<String>,
    pub updated_at: i64,
}

impl LocalDraftRecord {
    pub fn make_scope_key(runtime_id: &str, project_id: &str, task_id: &str) -> String {
        format!("{runtime_id}::{project_id}::{task_id}")
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedDeviceRecord {
    pub runtime_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    pub name: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub payload_json: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedProjectRecord {
    pub runtime_id: String,
    pub project_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<String>,
    pub is_general: bool,
    pub open_count: u64,
    pub attention_count: u64,
    pub running_count: u64,
    pub payload_json: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedTaskRecord {
    pub runtime_id: String,
    pub project_id: String,
    pub task_id: String,
    pub title: String,
    pub status: String,
    pub derived_status: String,
    pub is_running: bool,
    pub payload_json: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedMessageRecord {
    pub runtime_id: String,
    pub project_id: String,
    pub task_id: String,
    pub message_id: String,
    pub seq: i64,
    pub role: String,
    pub payload_json: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncCursorRecord {
    pub runtime_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_nonce: Option<String>,
    pub last_seen_seq: u64,
    pub updated_at: i64,
}

/// Unified thread-safe SQLite client cache backed by bundled `rusqlite`.
pub struct ClientCacheStore {
    conn: Mutex<Connection>,
}

impl ClientCacheStore {
    /// Opens (or creates) a persistent SQLite cache database in WAL mode and runs migrations.
    pub fn open(path: impl AsRef<Path>) -> StoreResult<Self> {
        let path = path.as_ref();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
            }
        }
        let mut conn = Connection::open(path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
        Self::configure_and_migrate(&mut conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Opens an ephemeral in-memory SQLite database (useful for tests and transient sessions).
    pub fn open_in_memory() -> StoreResult<Self> {
        let mut conn = Connection::open_in_memory()?;
        Self::configure_and_migrate(&mut conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn configure_and_migrate(conn: &mut Connection) -> StoreResult<()> {
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;
            ",
        )?;

        let current_version: u32 = conn.query_row("PRAGMA user_version;", [], |row| row.get(0))?;
        if current_version < 1 {
            let tx = conn.transaction()?;
            Self::migrate_v1(&tx)?;
            tx.commit()?;
        }
        Ok(())
    }

    fn table_columns(tx: &Transaction<'_>, table: &str) -> StoreResult<HashSet<String>> {
        let mut stmt = tx.prepare(&format!("PRAGMA table_info({table});"))?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
        let mut cols = HashSet::new();
        for col in rows {
            cols.insert(col?);
        }
        Ok(cols)
    }

    fn migrate_v1(tx: &Transaction<'_>) -> StoreResult<()> {
        tx.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                applied_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS cached_devices (
                runtime_id TEXT PRIMARY KEY,
                profile_id TEXT,
                name TEXT NOT NULL,
                kind TEXT NOT NULL,
                url TEXT,
                payload_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS cached_snapshots (
                runtime_id TEXT PRIMARY KEY,
                payload BLOB NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS cached_projects (
                runtime_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                name TEXT NOT NULL,
                root TEXT,
                is_general INTEGER NOT NULL DEFAULT 0,
                open_count INTEGER NOT NULL DEFAULT 0,
                attention_count INTEGER NOT NULL DEFAULT 0,
                running_count INTEGER NOT NULL DEFAULT 0,
                payload_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (runtime_id, project_id)
            );

            CREATE TABLE IF NOT EXISTS cached_tasks (
                runtime_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                title TEXT NOT NULL,
                status TEXT NOT NULL,
                derived_status TEXT NOT NULL,
                is_running INTEGER NOT NULL DEFAULT 0,
                payload_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (runtime_id, project_id, task_id)
            );

            CREATE TABLE IF NOT EXISTS cached_task_details (
                runtime_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                payload BLOB NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (runtime_id, project_id, task_id)
            );

            CREATE TABLE IF NOT EXISTS cached_messages (
                runtime_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                role TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (runtime_id, project_id, task_id, message_id)
            );

            CREATE INDEX IF NOT EXISTS idx_cached_messages_order
                ON cached_messages (runtime_id, project_id, task_id, seq, created_at);

            CREATE TABLE IF NOT EXISTS sync_cursors (
                runtime_id TEXT PRIMARY KEY,
                instance_nonce TEXT,
                last_seen_seq INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS local_drafts (
                runtime_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                text TEXT NOT NULL,
                meta_json TEXT,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (runtime_id, project_id, task_id)
            );

            CREATE TABLE IF NOT EXISTS pending_ops (
                idempotency_key TEXT PRIMARY KEY,
                runtime_id TEXT NOT NULL,
                project_id TEXT NOT NULL DEFAULT '',
                task_id TEXT,
                payload BLOB NOT NULL,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_pending_ops_runtime
                ON pending_ops (runtime_id, created_at DESC);
            ",
        )?;

        // Seamless upgrade path for pre-existing Swift `LocalDatabase` v0 files that lacked
        // `local_drafts.meta_json` or `pending_ops.{project_id, task_id}`.
        let draft_cols = Self::table_columns(tx, "local_drafts")?;
        if !draft_cols.contains("meta_json") {
            tx.execute("ALTER TABLE local_drafts ADD COLUMN meta_json TEXT;", [])?;
        }
        let pending_cols = Self::table_columns(tx, "pending_ops")?;
        if !pending_cols.contains("project_id") {
            tx.execute(
                "ALTER TABLE pending_ops ADD COLUMN project_id TEXT NOT NULL DEFAULT '';",
                [],
            )?;
        }
        if !pending_cols.contains("task_id") {
            tx.execute("ALTER TABLE pending_ops ADD COLUMN task_id TEXT;", [])?;
        }

        tx.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?1, ?2);",
            params![CURRENT_SCHEMA_VERSION, now_ms()],
        )?;
        tx.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION)?;
        Ok(())
    }

    fn with_conn<T>(&self, f: impl FnOnce(&mut Connection) -> StoreResult<T>) -> StoreResult<T> {
        let mut guard = self.conn.lock().map_err(|_| StoreError::LockPoisoned)?;
        f(&mut guard)
    }

    pub fn schema_version(&self) -> StoreResult<u32> {
        self.with_conn(|conn| {
            let v: u32 = conn.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
            Ok(v)
        })
    }

    pub fn journal_mode(&self) -> StoreResult<String> {
        self.with_conn(|conn| {
            let mode: String = conn.query_row("PRAGMA journal_mode;", [], |r| r.get(0))?;
            Ok(mode)
        })
    }

    // -------------------------------------------------------------------------
    // Cached Devices / Profiles
    // -------------------------------------------------------------------------

    pub fn upsert_device(&self, record: &CachedDeviceRecord) -> StoreResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO cached_devices
                 (runtime_id, profile_id, name, kind, url, payload_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7);",
                params![
                    record.runtime_id,
                    record.profile_id,
                    record.name,
                    record.kind,
                    record.url,
                    record.payload_json,
                    record.updated_at,
                ],
            )?;
            Ok(())
        })
    }

    pub fn load_device(&self, runtime_id: &str) -> StoreResult<Option<CachedDeviceRecord>> {
        self.with_conn(|conn| {
            let row = conn
                .query_row(
                    "SELECT runtime_id, profile_id, name, kind, url, payload_json, updated_at
                     FROM cached_devices WHERE runtime_id = ?1;",
                    params![runtime_id],
                    |r| {
                        Ok(CachedDeviceRecord {
                            runtime_id: r.get(0)?,
                            profile_id: r.get(1)?,
                            name: r.get(2)?,
                            kind: r.get(3)?,
                            url: r.get(4)?,
                            payload_json: r.get(5)?,
                            updated_at: r.get(6)?,
                        })
                    },
                )
                .optional()?;
            Ok(row)
        })
    }

    pub fn list_devices(&self) -> StoreResult<Vec<CachedDeviceRecord>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT runtime_id, profile_id, name, kind, url, payload_json, updated_at
                 FROM cached_devices ORDER BY updated_at DESC, runtime_id ASC;",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(CachedDeviceRecord {
                    runtime_id: r.get(0)?,
                    profile_id: r.get(1)?,
                    name: r.get(2)?,
                    kind: r.get(3)?,
                    url: r.get(4)?,
                    payload_json: r.get(5)?,
                    updated_at: r.get(6)?,
                })
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
    }

    pub fn delete_device(&self, runtime_id: &str) -> StoreResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "DELETE FROM cached_devices WHERE runtime_id = ?1;",
                params![runtime_id],
            )?;
            Ok(())
        })
    }

    // -------------------------------------------------------------------------
    // Cached Snapshots (iOS MobileSnapshotResponse & Desktop Inbox Snapshots)
    // -------------------------------------------------------------------------

    pub fn save_mobile_snapshot(&self, snapshot: &MobileSnapshotResponse) -> StoreResult<()> {
        let bytes = serde_json::to_vec(snapshot)?;
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO cached_snapshots (runtime_id, payload, updated_at)
                 VALUES (?1, ?2, ?3);",
                params![snapshot.runtime_id, bytes, now_ms()],
            )?;
            Ok(())
        })
    }

    pub fn load_mobile_snapshot(
        &self,
        runtime_id: &str,
    ) -> StoreResult<Option<MobileSnapshotResponse>> {
        self.with_conn(|conn| {
            let blob: Option<Vec<u8>> = conn
                .query_row(
                    "SELECT payload FROM cached_snapshots WHERE runtime_id = ?1;",
                    params![runtime_id],
                    |r| r.get(0),
                )
                .optional()?;
            match blob {
                Some(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
                None => Ok(None),
            }
        })
    }

    pub fn load_all_mobile_snapshots(
        &self,
    ) -> StoreResult<BTreeMap<String, MobileSnapshotResponse>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare("SELECT runtime_id, payload FROM cached_snapshots;")?;
            let rows = stmt.query_map([], |r| {
                let rid: String = r.get(0)?;
                let blob: Vec<u8> = r.get(1)?;
                Ok((rid, blob))
            })?;
            let mut out = BTreeMap::new();
            for row in rows {
                let (rid, blob) = row?;
                if let Ok(snap) = serde_json::from_slice::<MobileSnapshotResponse>(&blob) {
                    out.insert(rid, snap);
                }
            }
            Ok(out)
        })
    }

    pub fn save_snapshot_json(&self, runtime_id: &str, payload: &Value) -> StoreResult<()> {
        let bytes = serde_json::to_vec(payload)?;
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO cached_snapshots (runtime_id, payload, updated_at)
                 VALUES (?1, ?2, ?3);",
                params![runtime_id, bytes, now_ms()],
            )?;
            Ok(())
        })
    }

    pub fn load_snapshot_json(&self, runtime_id: &str) -> StoreResult<Option<Value>> {
        self.with_conn(|conn| {
            let blob: Option<Vec<u8>> = conn
                .query_row(
                    "SELECT payload FROM cached_snapshots WHERE runtime_id = ?1;",
                    params![runtime_id],
                    |r| r.get(0),
                )
                .optional()?;
            match blob {
                Some(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
                None => Ok(None),
            }
        })
    }

    // -------------------------------------------------------------------------
    // Cached Projects
    // -------------------------------------------------------------------------

    pub fn upsert_project(&self, project: &CachedProjectRecord) -> StoreResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO cached_projects
                 (runtime_id, project_id, name, root, is_general, open_count, attention_count, running_count, payload_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10);",
                params![
                    project.runtime_id,
                    project.project_id,
                    project.name,
                    project.root,
                    i64::from(project.is_general),
                    project.open_count as i64,
                    project.attention_count as i64,
                    project.running_count as i64,
                    project.payload_json,
                    project.updated_at,
                ],
            )?;
            Ok(())
        })
    }

    pub fn replace_projects(
        &self,
        runtime_id: &str,
        projects: &[CachedProjectRecord],
    ) -> StoreResult<()> {
        self.with_conn(|conn| {
            let tx = conn.transaction()?;
            tx.execute(
                "DELETE FROM cached_projects WHERE runtime_id = ?1;",
                params![runtime_id],
            )?;
            for project in projects {
                tx.execute(
                    "INSERT OR REPLACE INTO cached_projects
                     (runtime_id, project_id, name, root, is_general, open_count, attention_count, running_count, payload_json, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10);",
                    params![
                        runtime_id,
                        project.project_id,
                        project.name,
                        project.root,
                        i64::from(project.is_general),
                        project.open_count as i64,
                        project.attention_count as i64,
                        project.running_count as i64,
                        project.payload_json,
                        project.updated_at,
                    ],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn list_projects(&self, runtime_id: &str) -> StoreResult<Vec<CachedProjectRecord>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT runtime_id, project_id, name, root, is_general, open_count, attention_count, running_count, payload_json, updated_at
                 FROM cached_projects WHERE runtime_id = ?1
                 ORDER BY is_general DESC, name ASC, project_id ASC;",
            )?;
            let rows = stmt.query_map(params![runtime_id], |r| {
                Ok(CachedProjectRecord {
                    runtime_id: r.get(0)?,
                    project_id: r.get(1)?,
                    name: r.get(2)?,
                    root: r.get(3)?,
                    is_general: r.get::<_, i64>(4)? != 0,
                    open_count: r.get::<_, i64>(5)?.max(0) as u64,
                    attention_count: r.get::<_, i64>(6)?.max(0) as u64,
                    running_count: r.get::<_, i64>(7)?.max(0) as u64,
                    payload_json: r.get(8)?,
                    updated_at: r.get(9)?,
                })
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
    }

    // -------------------------------------------------------------------------
    // Cached Tasks & Task Details
    // -------------------------------------------------------------------------

    pub fn upsert_task(&self, task: &CachedTaskRecord) -> StoreResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO cached_tasks
                 (runtime_id, project_id, task_id, title, status, derived_status, is_running, payload_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9);",
                params![
                    task.runtime_id,
                    task.project_id,
                    task.task_id,
                    task.title,
                    task.status,
                    task.derived_status,
                    i64::from(task.is_running),
                    task.payload_json,
                    task.updated_at,
                ],
            )?;
            Ok(())
        })
    }

    pub fn replace_tasks(
        &self,
        runtime_id: &str,
        project_id: &str,
        tasks: &[CachedTaskRecord],
    ) -> StoreResult<()> {
        self.with_conn(|conn| {
            let tx = conn.transaction()?;
            tx.execute(
                "DELETE FROM cached_tasks WHERE runtime_id = ?1 AND project_id = ?2;",
                params![runtime_id, project_id],
            )?;
            for task in tasks {
                tx.execute(
                    "INSERT OR REPLACE INTO cached_tasks
                     (runtime_id, project_id, task_id, title, status, derived_status, is_running, payload_json, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9);",
                    params![
                        runtime_id,
                        project_id,
                        task.task_id,
                        task.title,
                        task.status,
                        task.derived_status,
                        i64::from(task.is_running),
                        task.payload_json,
                        task.updated_at,
                    ],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn list_tasks(
        &self,
        runtime_id: &str,
        project_id: &str,
    ) -> StoreResult<Vec<CachedTaskRecord>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT runtime_id, project_id, task_id, title, status, derived_status, is_running, payload_json, updated_at
                 FROM cached_tasks WHERE runtime_id = ?1 AND project_id = ?2
                 ORDER BY updated_at DESC, task_id ASC;",
            )?;
            let rows = stmt.query_map(params![runtime_id, project_id], |r| {
                Ok(CachedTaskRecord {
                    runtime_id: r.get(0)?,
                    project_id: r.get(1)?,
                    task_id: r.get(2)?,
                    title: r.get(3)?,
                    status: r.get(4)?,
                    derived_status: r.get(5)?,
                    is_running: r.get::<_, i64>(6)? != 0,
                    payload_json: r.get(7)?,
                    updated_at: r.get(8)?,
                })
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
    }

    pub fn save_task_detail_typed<T: Serialize>(
        &self,
        key: &RuntimeTaskKey,
        detail: &T,
    ) -> StoreResult<()> {
        let bytes = serde_json::to_vec(detail)?;
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO cached_task_details
                 (runtime_id, project_id, task_id, payload, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5);",
                params![key.runtime_id, key.project_id, key.task_id, bytes, now_ms()],
            )?;
            Ok(())
        })
    }

    pub fn load_task_detail_typed<T: DeserializeOwned>(
        &self,
        key: &RuntimeTaskKey,
    ) -> StoreResult<Option<T>> {
        self.with_conn(|conn| {
            let blob: Option<Vec<u8>> = conn
                .query_row(
                    "SELECT payload FROM cached_task_details
                     WHERE runtime_id = ?1 AND project_id = ?2 AND task_id = ?3;",
                    params![key.runtime_id, key.project_id, key.task_id],
                    |r| r.get(0),
                )
                .optional()?;
            match blob {
                Some(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
                None => Ok(None),
            }
        })
    }

    pub fn save_task_detail(&self, key: &RuntimeTaskKey, detail: &Value) -> StoreResult<()> {
        self.save_task_detail_typed(key, detail)
    }

    pub fn load_task_detail(&self, key: &RuntimeTaskKey) -> StoreResult<Option<Value>> {
        self.load_task_detail_typed(key)
    }

    // -------------------------------------------------------------------------
    // Cached Messages
    // -------------------------------------------------------------------------

    pub fn upsert_message(&self, msg: &CachedMessageRecord) -> StoreResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO cached_messages
                 (runtime_id, project_id, task_id, message_id, seq, role, payload_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8);",
                params![
                    msg.runtime_id,
                    msg.project_id,
                    msg.task_id,
                    msg.message_id,
                    msg.seq,
                    msg.role,
                    msg.payload_json,
                    msg.created_at,
                ],
            )?;
            Ok(())
        })
    }

    pub fn replace_messages(
        &self,
        key: &RuntimeTaskKey,
        messages: &[CachedMessageRecord],
    ) -> StoreResult<()> {
        self.with_conn(|conn| {
            let tx = conn.transaction()?;
            tx.execute(
                "DELETE FROM cached_messages
                 WHERE runtime_id = ?1 AND project_id = ?2 AND task_id = ?3;",
                params![key.runtime_id, key.project_id, key.task_id],
            )?;
            for msg in messages {
                tx.execute(
                    "INSERT OR REPLACE INTO cached_messages
                     (runtime_id, project_id, task_id, message_id, seq, role, payload_json, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8);",
                    params![
                        key.runtime_id,
                        key.project_id,
                        key.task_id,
                        msg.message_id,
                        msg.seq,
                        msg.role,
                        msg.payload_json,
                        msg.created_at,
                    ],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn list_messages(&self, key: &RuntimeTaskKey) -> StoreResult<Vec<CachedMessageRecord>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT runtime_id, project_id, task_id, message_id, seq, role, payload_json, created_at
                 FROM cached_messages
                 WHERE runtime_id = ?1 AND project_id = ?2 AND task_id = ?3
                 ORDER BY seq ASC, created_at ASC, message_id ASC;",
            )?;
            let rows = stmt.query_map(params![key.runtime_id, key.project_id, key.task_id], |r| {
                Ok(CachedMessageRecord {
                    runtime_id: r.get(0)?,
                    project_id: r.get(1)?,
                    task_id: r.get(2)?,
                    message_id: r.get(3)?,
                    seq: r.get(4)?,
                    role: r.get(5)?,
                    payload_json: r.get(6)?,
                    created_at: r.get(7)?,
                })
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
    }

    // -------------------------------------------------------------------------
    // Stream Sync Cursors (Last-seen seq & instance_nonce per runtime)
    // -------------------------------------------------------------------------

    pub fn save_sync_cursor(
        &self,
        runtime_id: &str,
        instance_nonce: Option<&str>,
        last_seen_seq: u64,
    ) -> StoreResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO sync_cursors (runtime_id, instance_nonce, last_seen_seq, updated_at)
                 VALUES (?1, ?2, ?3, ?4);",
                params![runtime_id, instance_nonce, last_seen_seq as i64, now_ms()],
            )?;
            Ok(())
        })
    }

    /// Monotonically advances the cursor for `runtime_id`:
    /// - If `instance_nonce` changed (runtime restarted), resets cursor to `(instance_nonce, seq)`.
    /// - Otherwise, updates ONLY if `seq > current_last_seen_seq`.
    ///
    /// Returns `true` if the stored cursor changed.
    pub fn advance_sync_cursor_monotonic(
        &self,
        runtime_id: &str,
        instance_nonce: Option<&str>,
        seq: u64,
    ) -> StoreResult<bool> {
        self.with_conn(|conn| {
            let tx = conn.transaction()?;
            let existing: Option<(Option<String>, i64)> = tx
                .query_row(
                    "SELECT instance_nonce, last_seen_seq FROM sync_cursors WHERE runtime_id = ?1;",
                    params![runtime_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;

            let should_write = match existing {
                None => true,
                Some((prev_nonce, prev_seq)) => {
                    let nonce_changed = prev_nonce.as_deref() != instance_nonce;
                    nonce_changed || (seq as i64) > prev_seq
                }
            };

            if should_write {
                tx.execute(
                    "INSERT OR REPLACE INTO sync_cursors (runtime_id, instance_nonce, last_seen_seq, updated_at)
                     VALUES (?1, ?2, ?3, ?4);",
                    params![runtime_id, instance_nonce, seq as i64, now_ms()],
                )?;
            }
            tx.commit()?;
            Ok(should_write)
        })
    }

    pub fn load_sync_cursor(&self, runtime_id: &str) -> StoreResult<Option<SyncCursorRecord>> {
        self.with_conn(|conn| {
            let row = conn
                .query_row(
                    "SELECT runtime_id, instance_nonce, last_seen_seq, updated_at
                     FROM sync_cursors WHERE runtime_id = ?1;",
                    params![runtime_id],
                    |r| {
                        Ok(SyncCursorRecord {
                            runtime_id: r.get(0)?,
                            instance_nonce: r.get(1)?,
                            last_seen_seq: r.get::<_, i64>(2)?.max(0) as u64,
                            updated_at: r.get(3)?,
                        })
                    },
                )
                .optional()?;
            Ok(row)
        })
    }

    // -------------------------------------------------------------------------
    // Local Drafts (Survive cache clear; never auto-sent on reconnect)
    // -------------------------------------------------------------------------

    pub fn save_draft(
        &self,
        runtime_id: &str,
        project_id: &str,
        task_id: &str,
        text: &str,
        meta_json: Option<&str>,
    ) -> StoreResult<()> {
        if text.trim().is_empty() && meta_json.is_none() {
            return self.delete_draft(runtime_id, project_id, task_id);
        }
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO local_drafts
                 (runtime_id, project_id, task_id, text, meta_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6);",
                params![runtime_id, project_id, task_id, text, meta_json, now_ms()],
            )?;
            Ok(())
        })
    }

    pub fn load_draft(
        &self,
        runtime_id: &str,
        project_id: &str,
        task_id: &str,
    ) -> StoreResult<Option<LocalDraftRecord>> {
        self.with_conn(|conn| {
            let row = conn
                .query_row(
                    "SELECT runtime_id, project_id, task_id, text, meta_json, updated_at
                     FROM local_drafts
                     WHERE runtime_id = ?1 AND project_id = ?2 AND task_id = ?3;",
                    params![runtime_id, project_id, task_id],
                    |r| {
                        let rid: String = r.get(0)?;
                        let pid: String = r.get(1)?;
                        let tid: String = r.get(2)?;
                        Ok(LocalDraftRecord {
                            scope_key: LocalDraftRecord::make_scope_key(&rid, &pid, &tid),
                            runtime_id: rid,
                            project_id: pid,
                            task_id: tid,
                            text: r.get(3)?,
                            meta_json: r.get(4)?,
                            updated_at: read_timestamp_ms(r, 5)?,
                        })
                    },
                )
                .optional()?;
            Ok(row)
        })
    }

    pub fn delete_draft(
        &self,
        runtime_id: &str,
        project_id: &str,
        task_id: &str,
    ) -> StoreResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "DELETE FROM local_drafts
                 WHERE runtime_id = ?1 AND project_id = ?2 AND task_id = ?3;",
                params![runtime_id, project_id, task_id],
            )?;
            Ok(())
        })
    }

    pub fn load_all_drafts(&self) -> StoreResult<Vec<LocalDraftRecord>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT runtime_id, project_id, task_id, text, meta_json, updated_at
                 FROM local_drafts ORDER BY updated_at DESC;",
            )?;
            let rows = stmt.query_map([], |r| {
                let rid: String = r.get(0)?;
                let pid: String = r.get(1)?;
                let tid: String = r.get(2)?;
                Ok(LocalDraftRecord {
                    scope_key: LocalDraftRecord::make_scope_key(&rid, &pid, &tid),
                    runtime_id: rid,
                    project_id: pid,
                    task_id: tid,
                    text: r.get(3)?,
                    meta_json: r.get(4)?,
                    updated_at: read_timestamp_ms(r, 5)?,
                })
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
    }

    // -------------------------------------------------------------------------
    // Pending Idempotent Write Operations (Survive cache clear)
    // -------------------------------------------------------------------------

    pub fn save_pending_op(&self, op: &PendingWriteOperation) -> StoreResult<()> {
        let bytes = serde_json::to_vec(op)?;
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO pending_ops
                 (idempotency_key, runtime_id, project_id, task_id, payload, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6);",
                params![
                    op.idempotency_key,
                    op.runtime_id,
                    op.project_id,
                    op.task_id,
                    bytes,
                    op.created_at,
                ],
            )?;
            Ok(())
        })
    }

    pub fn remove_pending_op(&self, idempotency_key: &str) -> StoreResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "DELETE FROM pending_ops WHERE idempotency_key = ?1;",
                params![idempotency_key],
            )?;
            Ok(())
        })
    }

    pub fn load_pending_ops(
        &self,
        runtime_id: Option<&str>,
    ) -> StoreResult<Vec<PendingWriteOperation>> {
        self.with_conn(|conn| {
            let mut out = Vec::new();
            if let Some(rid) = runtime_id {
                let mut stmt = conn.prepare(
                    "SELECT payload FROM pending_ops WHERE runtime_id = ?1 ORDER BY created_at DESC;",
                )?;
                let rows = stmt.query_map(params![rid], |r| r.get::<_, Vec<u8>>(0))?;
                for row in rows {
                    if let Ok(op) = serde_json::from_slice::<PendingWriteOperation>(&row?) {
                        out.push(op);
                    }
                }
            } else {
                let mut stmt =
                    conn.prepare("SELECT payload FROM pending_ops ORDER BY created_at DESC;")?;
                let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
                for row in rows {
                    if let Ok(op) = serde_json::from_slice::<PendingWriteOperation>(&row?) {
                        out.push(op);
                    }
                }
            }
            Ok(out)
        })
    }

    // -------------------------------------------------------------------------
    // Maintenance & Revocation Wipe
    // -------------------------------------------------------------------------

    /// Clears ONLY cached server tables (`cached_devices`, `cached_snapshots`, `cached_projects`,
    /// `cached_tasks`, `cached_task_details`, `cached_messages`, `sync_cursors`).
    /// Strictly preserves `local_drafts` and `pending_ops`.
    pub fn clear_cache_preserving_drafts(&self) -> StoreResult<()> {
        self.with_conn(|conn| {
            let tx = conn.transaction()?;
            tx.execute_batch(
                "
                DELETE FROM cached_devices;
                DELETE FROM cached_snapshots;
                DELETE FROM cached_projects;
                DELETE FROM cached_tasks;
                DELETE FROM cached_task_details;
                DELETE FROM cached_messages;
                DELETE FROM sync_cursors;
                ",
            )?;
            tx.commit()?;
            Ok(())
        })
    }

    /// Atomically wipes ALL cached data, sync cursors, drafts, and pending operations for a
    /// single revoked/removed runtime without touching any other runtime.
    pub fn wipe_runtime(&self, runtime_id: &str) -> StoreResult<()> {
        self.with_conn(|conn| {
            let tx = conn.transaction()?;
            for table in [
                "cached_devices",
                "cached_snapshots",
                "cached_projects",
                "cached_tasks",
                "cached_task_details",
                "cached_messages",
                "sync_cursors",
                "local_drafts",
                "pending_ops",
            ] {
                tx.execute(
                    &format!("DELETE FROM {table} WHERE runtime_id = ?1;"),
                    params![runtime_id],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
    }
}
