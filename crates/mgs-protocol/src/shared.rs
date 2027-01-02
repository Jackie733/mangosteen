//! Shared schema constants, storage budgets, and attachment metadata.
//!
//! Mirrors `src/core/types/shared.ts`.

use std::sync::{Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

pub const SCHEMA_VERSION: u32 = 7;

pub const MANGOSTEEN_DIR: &str = ".mangosteen";

pub const MAX_PLAN_BYTES: usize = 256 * 1024;

/// Deterministic writer budget for living `.mangosteen/tasks/<id>/handoff.md`.
pub const LIVING_HANDOFF_MAX_BYTES: usize = 48 * 1024;

/// Permissive storage/validation ceiling for `.mangosteen/tasks/<id>/handoff.md`.
pub const MAX_HANDOFF_BYTES: usize = 128 * 1024;

pub const MAX_TASK_BYTES: usize = 2 * 1024 * 1024;

pub const MAX_TASK_MESSAGES: usize = 400;

pub const MAX_QUEUED_TURNS: usize = 24;

pub const MAX_AGENT_RUNS: usize = 100;

pub const MAX_CHECK_LOG_BYTES: usize = 512 * 1024;

pub const MAX_RUN_LOG_BYTES: usize = 4 * 1024 * 1024;

pub const MAX_RUN_TRACE_BYTES: usize = 8 * 1024 * 1024;

pub const MAX_TOOL_INPUT_BYTES: usize = 16 * 1024;

pub const MAX_TOOL_OUTPUT_BYTES: usize = 32 * 1024;

pub const MAX_TRACE_TEXT_BYTES: usize = 64 * 1024;

pub const MAX_TITLE_CHARS: usize = 120;

pub const MAX_REASON_CHARS: usize = 2000;

pub const LARGE_PASTE_THRESHOLD_BYTES: usize = 32 * 1024;

/// Attachment limits (shared by images and general files).
pub const MAX_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;

pub const MAX_ATTACHMENTS_PER_ITEM: usize = 12;

pub const MAX_TASK_ATTACHMENTS: usize = 120;

pub const MAX_ATTACHMENT_TOTAL_BYTES: usize = 20 * 1024 * 1024;

pub const MAX_ATTACHMENT_NAME_CHARS: usize = 120;

pub const MAX_ATTACHMENT_CAPTION_CHARS: usize = 2000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentSource {
    User,
    Assistant,
}

/// Attachment metadata persisted inside task records; binary payloads live separately on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentMeta {
    /// `ATT-<timestamp36>-<rand6>`, matching `TOKEN_ID_RE`.
    pub id: String,
    /// Sanitized original filename for display only.
    pub name: String,
    /// Server-resolved MIME type derived from extension (never trusts client declaration).
    pub mime_type: String,
    pub size: u64,
    pub sha256: String,
    pub added_at: i64,
    /// Attachment origin (legacy records omitting this default to user input).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<AttachmentSource>,
    /// Optional caption or revised generation prompt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
}

pub(crate) const fn default_schema_version() -> u32 {
    SCHEMA_VERSION
}

pub(crate) const fn default_schema_v1() -> u32 {
    1
}

/// Current Unix timestamp in milliseconds as `i64` (returns `0` if system clock precedes epoch).
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Current Unix timestamp in milliseconds as `u64` (returns `0` if system clock precedes epoch).
pub fn now_ms_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Poison-recovering convenience extension for `std::sync::Mutex`.
pub trait MutexExt<T> {
    fn lock_or_recover(&self) -> MutexGuard<'_, T>;
}

impl<T> MutexExt<T> for Mutex<T> {
    fn lock_or_recover(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Poison-recovering convenience extension for `std::sync::RwLock`.
pub trait RwLockExt<T> {
    fn read_or_recover(&self) -> RwLockReadGuard<'_, T>;
    fn write_or_recover(&self) -> RwLockWriteGuard<'_, T>;
}

impl<T> RwLockExt<T> for RwLock<T> {
    fn read_or_recover(&self) -> RwLockReadGuard<'_, T> {
        self.read().unwrap_or_else(|e| e.into_inner())
    }

    fn write_or_recover(&self) -> RwLockWriteGuard<'_, T> {
        self.write().unwrap_or_else(|e| e.into_inner())
    }
}
