//! UniFFI bindings for the local-first SQLite `ClientCacheStore` (`mgs-client`).
//!
//! Exposes WAL-backed device, snapshot, project, task, task-detail, message, sync-cursor,
//! offline draft, and pending idempotent write storage to iOS Swift 6 with seamless upgrade
//! from legacy Swift `LocalDatabase` v0 files.

use std::collections::HashMap;
use std::sync::Arc;

use mgs_client::store::{
    CachedDeviceRecord, CachedMessageRecord, CachedProjectRecord, CachedTaskRecord,
    ClientCacheStore, LocalDraftRecord, PendingWriteOperation, PendingWriteState, SyncCursorRecord,
};
use mgs_protocol::RuntimeTaskKey;
use serde_json::Value;

use crate::error::FfiError;
use crate::protocol::FfiRuntimeTaskKey;

/// State of a persisted idempotent write operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiPendingWriteState {
    Sending,
    Unknown,
    Confirmed,
}

impl From<PendingWriteState> for FfiPendingWriteState {
    fn from(state: PendingWriteState) -> Self {
        match state {
            PendingWriteState::Sending => Self::Sending,
            PendingWriteState::Unknown => Self::Unknown,
            PendingWriteState::Confirmed => Self::Confirmed,
        }
    }
}

impl From<FfiPendingWriteState> for PendingWriteState {
    fn from(state: FfiPendingWriteState) -> Self {
        match state {
            FfiPendingWriteState::Sending => Self::Sending,
            FfiPendingWriteState::Unknown => Self::Unknown,
            FfiPendingWriteState::Confirmed => Self::Confirmed,
        }
    }
}

/// Idempotent write operation persisted across app restarts/offline periods.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiPendingWriteOperation {
    pub idempotency_key: String,
    pub runtime_id: String,
    pub project_id: String,
    pub task_id: Option<String>,
    pub summary: String,
    pub state: FfiPendingWriteState,
    pub created_at: i64,
}

impl From<PendingWriteOperation> for FfiPendingWriteOperation {
    fn from(op: PendingWriteOperation) -> Self {
        Self {
            idempotency_key: op.idempotency_key,
            runtime_id: op.runtime_id,
            project_id: op.project_id,
            task_id: op.task_id,
            summary: op.summary,
            state: op.state.into(),
            created_at: op.created_at,
        }
    }
}

impl From<FfiPendingWriteOperation> for PendingWriteOperation {
    fn from(op: FfiPendingWriteOperation) -> Self {
        Self {
            idempotency_key: op.idempotency_key,
            runtime_id: op.runtime_id,
            project_id: op.project_id,
            task_id: op.task_id,
            summary: op.summary,
            state: op.state.into(),
            created_at: op.created_at,
        }
    }
}

/// Offline composer draft scoped strictly to `(runtimeId, projectId, taskId)`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiLocalDraftRecord {
    pub scope_key: String,
    pub runtime_id: String,
    pub project_id: String,
    pub task_id: String,
    pub text: String,
    pub meta_json: Option<String>,
    pub updated_at: i64,
}

impl From<LocalDraftRecord> for FfiLocalDraftRecord {
    fn from(rec: LocalDraftRecord) -> Self {
        Self {
            scope_key: rec.scope_key,
            runtime_id: rec.runtime_id,
            project_id: rec.project_id,
            task_id: rec.task_id,
            text: rec.text,
            meta_json: rec.meta_json,
            updated_at: rec.updated_at,
        }
    }
}

/// Cached paired device/runtime metadata.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiCachedDeviceRecord {
    pub runtime_id: String,
    pub profile_id: Option<String>,
    pub name: String,
    pub kind: String,
    pub url: Option<String>,
    pub payload_json: String,
    pub updated_at: i64,
}

impl From<CachedDeviceRecord> for FfiCachedDeviceRecord {
    fn from(rec: CachedDeviceRecord) -> Self {
        Self {
            runtime_id: rec.runtime_id,
            profile_id: rec.profile_id,
            name: rec.name,
            kind: rec.kind,
            url: rec.url,
            payload_json: rec.payload_json,
            updated_at: rec.updated_at,
        }
    }
}

impl From<FfiCachedDeviceRecord> for CachedDeviceRecord {
    fn from(rec: FfiCachedDeviceRecord) -> Self {
        Self {
            runtime_id: rec.runtime_id,
            profile_id: rec.profile_id,
            name: rec.name,
            kind: rec.kind,
            url: rec.url,
            payload_json: rec.payload_json,
            updated_at: rec.updated_at,
        }
    }
}

/// Cached project summary scoped to `runtime_id`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiCachedProjectRecord {
    pub runtime_id: String,
    pub project_id: String,
    pub name: String,
    pub root: Option<String>,
    pub is_general: bool,
    pub open_count: u64,
    pub attention_count: u64,
    pub running_count: u64,
    pub payload_json: String,
    pub updated_at: i64,
}

impl From<CachedProjectRecord> for FfiCachedProjectRecord {
    fn from(rec: CachedProjectRecord) -> Self {
        Self {
            runtime_id: rec.runtime_id,
            project_id: rec.project_id,
            name: rec.name,
            root: rec.root,
            is_general: rec.is_general,
            open_count: rec.open_count,
            attention_count: rec.attention_count,
            running_count: rec.running_count,
            payload_json: rec.payload_json,
            updated_at: rec.updated_at,
        }
    }
}

impl From<FfiCachedProjectRecord> for CachedProjectRecord {
    fn from(rec: FfiCachedProjectRecord) -> Self {
        Self {
            runtime_id: rec.runtime_id,
            project_id: rec.project_id,
            name: rec.name,
            root: rec.root,
            is_general: rec.is_general,
            open_count: rec.open_count,
            attention_count: rec.attention_count,
            running_count: rec.running_count,
            payload_json: rec.payload_json,
            updated_at: rec.updated_at,
        }
    }
}

/// Cached task summary scoped strictly to `(runtimeId, projectId, taskId)`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiCachedTaskRecord {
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

impl From<CachedTaskRecord> for FfiCachedTaskRecord {
    fn from(rec: CachedTaskRecord) -> Self {
        Self {
            runtime_id: rec.runtime_id,
            project_id: rec.project_id,
            task_id: rec.task_id,
            title: rec.title,
            status: rec.status,
            derived_status: rec.derived_status,
            is_running: rec.is_running,
            payload_json: rec.payload_json,
            updated_at: rec.updated_at,
        }
    }
}

impl From<FfiCachedTaskRecord> for CachedTaskRecord {
    fn from(rec: FfiCachedTaskRecord) -> Self {
        Self {
            runtime_id: rec.runtime_id,
            project_id: rec.project_id,
            task_id: rec.task_id,
            title: rec.title,
            status: rec.status,
            derived_status: rec.derived_status,
            is_running: rec.is_running,
            payload_json: rec.payload_json,
            updated_at: rec.updated_at,
        }
    }
}

/// Cached task conversation message ordered by `(seq, created_at, message_id)`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiCachedMessageRecord {
    pub runtime_id: String,
    pub project_id: String,
    pub task_id: String,
    pub message_id: String,
    pub seq: i64,
    pub role: String,
    pub payload_json: String,
    pub created_at: i64,
}

impl From<CachedMessageRecord> for FfiCachedMessageRecord {
    fn from(rec: CachedMessageRecord) -> Self {
        Self {
            runtime_id: rec.runtime_id,
            project_id: rec.project_id,
            task_id: rec.task_id,
            message_id: rec.message_id,
            seq: rec.seq,
            role: rec.role,
            payload_json: rec.payload_json,
            created_at: rec.created_at,
        }
    }
}

impl From<FfiCachedMessageRecord> for CachedMessageRecord {
    fn from(rec: FfiCachedMessageRecord) -> Self {
        Self {
            runtime_id: rec.runtime_id,
            project_id: rec.project_id,
            task_id: rec.task_id,
            message_id: rec.message_id,
            seq: rec.seq,
            role: rec.role,
            payload_json: rec.payload_json,
            created_at: rec.created_at,
        }
    }
}

/// Monotonic stream sync cursor stored per runtime.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiSyncCursorRecord {
    pub runtime_id: String,
    pub instance_nonce: Option<String>,
    pub last_seen_seq: u64,
    pub updated_at: i64,
}

impl From<SyncCursorRecord> for FfiSyncCursorRecord {
    fn from(rec: SyncCursorRecord) -> Self {
        Self {
            runtime_id: rec.runtime_id,
            instance_nonce: rec.instance_nonce,
            last_seen_seq: rec.last_seen_seq,
            updated_at: rec.updated_at,
        }
    }
}

/// Thread-safe UniFFI wrapper around `mgs_client::store::ClientCacheStore`.
#[derive(uniffi::Object)]
pub struct FfiClientCacheStore {
    inner: ClientCacheStore,
}

#[uniffi::export]
impl FfiClientCacheStore {
    /// Opens (or creates) a persistent SQLite cache database in WAL mode and runs migrations.
    #[uniffi::constructor]
    pub fn open(path: String) -> Result<Arc<Self>, FfiError> {
        let store = ClientCacheStore::open(path)?;
        Ok(Arc::new(Self { inner: store }))
    }

    /// Opens an ephemeral in-memory SQLite cache database.
    #[uniffi::constructor]
    pub fn open_in_memory() -> Result<Arc<Self>, FfiError> {
        let store = ClientCacheStore::open_in_memory()?;
        Ok(Arc::new(Self { inner: store }))
    }

    /// Returns the current SQLite `PRAGMA user_version`.
    pub fn schema_version(&self) -> Result<u32, FfiError> {
        Ok(self.inner.schema_version()?)
    }

    /// Returns the active SQLite `PRAGMA journal_mode` (e.g. `"wal"`).
    pub fn journal_mode(&self) -> Result<String, FfiError> {
        Ok(self.inner.journal_mode()?)
    }

    // -------------------------------------------------------------------------
    // Cached Devices
    // -------------------------------------------------------------------------

    pub fn upsert_device(&self, record: FfiCachedDeviceRecord) -> Result<(), FfiError> {
        let core_record: CachedDeviceRecord = record.into();
        Ok(self.inner.upsert_device(&core_record)?)
    }

    pub fn load_device(
        &self,
        runtime_id: String,
    ) -> Result<Option<FfiCachedDeviceRecord>, FfiError> {
        Ok(self.inner.load_device(&runtime_id)?.map(Into::into))
    }

    pub fn list_devices(&self) -> Result<Vec<FfiCachedDeviceRecord>, FfiError> {
        Ok(self
            .inner
            .list_devices()?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    pub fn delete_device(&self, runtime_id: String) -> Result<(), FfiError> {
        Ok(self.inner.delete_device(&runtime_id)?)
    }

    // -------------------------------------------------------------------------
    // Cached Snapshots (JSON)
    // -------------------------------------------------------------------------

    pub fn save_snapshot_json(
        &self,
        runtime_id: String,
        payload_json: String,
    ) -> Result<(), FfiError> {
        let value: Value =
            serde_json::from_str(&payload_json).map_err(|err| FfiError::InvalidInput {
                message: format!("invalid snapshot JSON: {err}"),
            })?;
        Ok(self.inner.save_snapshot_json(&runtime_id, &value)?)
    }

    pub fn load_snapshot_json(&self, runtime_id: String) -> Result<Option<String>, FfiError> {
        let Some(value) = self.inner.load_snapshot_json(&runtime_id)? else {
            return Ok(None);
        };
        let encoded = serde_json::to_string(&value).map_err(|err| FfiError::CorruptRecord {
            message: format!("failed to serialize cached snapshot: {err}"),
        })?;
        Ok(Some(encoded))
    }

    /// Loads all cached `MobileSnapshotResponse` entries keyed by `runtime_id` as JSON strings.
    pub fn load_all_mobile_snapshots_json(&self) -> Result<HashMap<String, String>, FfiError> {
        let map = self.inner.load_all_mobile_snapshots()?;
        let mut out = HashMap::with_capacity(map.len());
        for (runtime_id, snapshot) in map {
            let encoded =
                serde_json::to_string(&snapshot).map_err(|err| FfiError::CorruptRecord {
                    message: format!("failed to serialize mobile snapshot: {err}"),
                })?;
            out.insert(runtime_id, encoded);
        }
        Ok(out)
    }

    // -------------------------------------------------------------------------
    // Cached Projects
    // -------------------------------------------------------------------------

    pub fn upsert_project(&self, project: FfiCachedProjectRecord) -> Result<(), FfiError> {
        let core_project: CachedProjectRecord = project.into();
        Ok(self.inner.upsert_project(&core_project)?)
    }

    pub fn replace_projects(
        &self,
        runtime_id: String,
        projects: Vec<FfiCachedProjectRecord>,
    ) -> Result<(), FfiError> {
        let core_projects: Vec<CachedProjectRecord> =
            projects.into_iter().map(Into::into).collect();
        Ok(self.inner.replace_projects(&runtime_id, &core_projects)?)
    }

    pub fn list_projects(
        &self,
        runtime_id: String,
    ) -> Result<Vec<FfiCachedProjectRecord>, FfiError> {
        Ok(self
            .inner
            .list_projects(&runtime_id)?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    // -------------------------------------------------------------------------
    // Cached Tasks & Task Details
    // -------------------------------------------------------------------------

    pub fn upsert_task(&self, task: FfiCachedTaskRecord) -> Result<(), FfiError> {
        let core_task: CachedTaskRecord = task.into();
        Ok(self.inner.upsert_task(&core_task)?)
    }

    pub fn replace_tasks(
        &self,
        runtime_id: String,
        project_id: String,
        tasks: Vec<FfiCachedTaskRecord>,
    ) -> Result<(), FfiError> {
        let core_tasks: Vec<CachedTaskRecord> = tasks.into_iter().map(Into::into).collect();
        Ok(self
            .inner
            .replace_tasks(&runtime_id, &project_id, &core_tasks)?)
    }

    pub fn list_tasks(
        &self,
        runtime_id: String,
        project_id: String,
    ) -> Result<Vec<FfiCachedTaskRecord>, FfiError> {
        Ok(self
            .inner
            .list_tasks(&runtime_id, &project_id)?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    pub fn save_task_detail_json(
        &self,
        key: FfiRuntimeTaskKey,
        detail_json: String,
    ) -> Result<(), FfiError> {
        let core_key: RuntimeTaskKey = key.into();
        let value: Value =
            serde_json::from_str(&detail_json).map_err(|err| FfiError::InvalidInput {
                message: format!("invalid task detail JSON: {err}"),
            })?;
        Ok(self.inner.save_task_detail(&core_key, &value)?)
    }

    pub fn load_task_detail_json(
        &self,
        key: FfiRuntimeTaskKey,
    ) -> Result<Option<String>, FfiError> {
        let core_key: RuntimeTaskKey = key.into();
        let Some(value) = self.inner.load_task_detail(&core_key)? else {
            return Ok(None);
        };
        let encoded = serde_json::to_string(&value).map_err(|err| FfiError::CorruptRecord {
            message: format!("failed to serialize task detail: {err}"),
        })?;
        Ok(Some(encoded))
    }

    // -------------------------------------------------------------------------
    // Cached Messages
    // -------------------------------------------------------------------------

    pub fn upsert_message(&self, message: FfiCachedMessageRecord) -> Result<(), FfiError> {
        let core_msg: CachedMessageRecord = message.into();
        Ok(self.inner.upsert_message(&core_msg)?)
    }

    pub fn replace_messages(
        &self,
        key: FfiRuntimeTaskKey,
        messages: Vec<FfiCachedMessageRecord>,
    ) -> Result<(), FfiError> {
        let core_key: RuntimeTaskKey = key.into();
        let core_msgs: Vec<CachedMessageRecord> = messages.into_iter().map(Into::into).collect();
        Ok(self.inner.replace_messages(&core_key, &core_msgs)?)
    }

    pub fn list_messages(
        &self,
        key: FfiRuntimeTaskKey,
    ) -> Result<Vec<FfiCachedMessageRecord>, FfiError> {
        let core_key: RuntimeTaskKey = key.into();
        Ok(self
            .inner
            .list_messages(&core_key)?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    // -------------------------------------------------------------------------
    // Stream Sync Cursors
    // -------------------------------------------------------------------------

    pub fn save_sync_cursor(
        &self,
        runtime_id: String,
        instance_nonce: Option<String>,
        last_seen_seq: u64,
    ) -> Result<(), FfiError> {
        Ok(self
            .inner
            .save_sync_cursor(&runtime_id, instance_nonce.as_deref(), last_seen_seq)?)
    }

    /// Monotonically advances the sync cursor for `runtime_id`.
    /// Resets cleanly when `instance_nonce` changes; otherwise advances only when `seq` increases.
    pub fn advance_sync_cursor(
        &self,
        runtime_id: String,
        instance_nonce: Option<String>,
        seq: u64,
    ) -> Result<bool, FfiError> {
        Ok(self
            .inner
            .advance_sync_cursor_monotonic(&runtime_id, instance_nonce.as_deref(), seq)?)
    }

    pub fn load_sync_cursor(
        &self,
        runtime_id: String,
    ) -> Result<Option<FfiSyncCursorRecord>, FfiError> {
        Ok(self.inner.load_sync_cursor(&runtime_id)?.map(Into::into))
    }

    // -------------------------------------------------------------------------
    // Local Drafts
    // -------------------------------------------------------------------------

    pub fn save_draft(
        &self,
        runtime_id: String,
        project_id: String,
        task_id: String,
        text: String,
        meta_json: Option<String>,
    ) -> Result<(), FfiError> {
        Ok(self.inner.save_draft(
            &runtime_id,
            &project_id,
            &task_id,
            &text,
            meta_json.as_deref(),
        )?)
    }

    pub fn load_draft(
        &self,
        runtime_id: String,
        project_id: String,
        task_id: String,
    ) -> Result<Option<FfiLocalDraftRecord>, FfiError> {
        Ok(self
            .inner
            .load_draft(&runtime_id, &project_id, &task_id)?
            .map(Into::into))
    }

    pub fn delete_draft(
        &self,
        runtime_id: String,
        project_id: String,
        task_id: String,
    ) -> Result<(), FfiError> {
        Ok(self
            .inner
            .delete_draft(&runtime_id, &project_id, &task_id)?)
    }

    pub fn load_all_drafts(&self) -> Result<Vec<FfiLocalDraftRecord>, FfiError> {
        Ok(self
            .inner
            .load_all_drafts()?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    // -------------------------------------------------------------------------
    // Pending Idempotent Write Operations
    // -------------------------------------------------------------------------

    pub fn save_pending_op(&self, op: FfiPendingWriteOperation) -> Result<(), FfiError> {
        let core_op: PendingWriteOperation = op.into();
        Ok(self.inner.save_pending_op(&core_op)?)
    }

    pub fn remove_pending_op(&self, idempotency_key: String) -> Result<(), FfiError> {
        Ok(self.inner.remove_pending_op(&idempotency_key)?)
    }

    pub fn load_pending_ops(
        &self,
        runtime_id: Option<String>,
    ) -> Result<Vec<FfiPendingWriteOperation>, FfiError> {
        Ok(self
            .inner
            .load_pending_ops(runtime_id.as_deref())?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    // -------------------------------------------------------------------------
    // Maintenance & Revocation Wipe
    // -------------------------------------------------------------------------

    /// Clears ONLY cached server tables while strictly preserving `local_drafts` and `pending_ops`.
    pub fn clear_cache_preserving_drafts(&self) -> Result<(), FfiError> {
        Ok(self.inner.clear_cache_preserving_drafts()?)
    }

    /// Atomically wipes ALL cached data, sync cursors, drafts, and pending ops for one runtime.
    pub fn wipe_runtime(&self, runtime_id: String) -> Result<(), FfiError> {
        Ok(self.inner.wipe_runtime(&runtime_id)?)
    }
}
