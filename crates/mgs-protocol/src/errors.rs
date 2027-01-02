//! Domain and storage errors with stable machine-readable error codes and HTTP status mapping.
//!
//! Mirrors `src/core/errors.ts` and `httpStatusForError` in `src/server/project_api/shared.ts`.

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;

/// Stable machine-readable error codes shared across core, hub, server, CLI, web, and mobile.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MangosteenErrorCode {
    NotInitialized,
    AlreadyInitialized,
    InvalidPath,
    SymlinkNotAllowed,
    InvalidInput,
    Forbidden,
    PayloadTooLarge,
    NotFound,
    RevisionConflict,
    Conflict,
    AlreadyRunning,
    RuntimeAlreadyRunning,
    InvalidTransition,
    ApprovalRequired,
    AcceptanceGateFailed,
    CorruptRecord,
    CapabilityUnsupported,
    UnsupportedSchema,
    SchemaMismatch,
    LockTimeout,
    NodeOffline,
    NodeUnreachable,
    ProtocolMismatch,
    ExecutionFailed,
}

impl MangosteenErrorCode {
    /// All valid machine-readable error codes.
    pub const ALL: &'static [Self] = &[
        Self::NotInitialized,
        Self::AlreadyInitialized,
        Self::InvalidPath,
        Self::SymlinkNotAllowed,
        Self::InvalidInput,
        Self::Forbidden,
        Self::PayloadTooLarge,
        Self::NotFound,
        Self::RevisionConflict,
        Self::Conflict,
        Self::AlreadyRunning,
        Self::RuntimeAlreadyRunning,
        Self::InvalidTransition,
        Self::ApprovalRequired,
        Self::AcceptanceGateFailed,
        Self::CorruptRecord,
        Self::CapabilityUnsupported,
        Self::UnsupportedSchema,
        Self::SchemaMismatch,
        Self::LockTimeout,
        Self::NodeOffline,
        Self::NodeUnreachable,
        Self::ProtocolMismatch,
        Self::ExecutionFailed,
    ];

    /// Canonical wire string for this error code.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NotInitialized => "not_initialized",
            Self::AlreadyInitialized => "already_initialized",
            Self::InvalidPath => "invalid_path",
            Self::SymlinkNotAllowed => "symlink_not_allowed",
            Self::InvalidInput => "invalid_input",
            Self::Forbidden => "forbidden",
            Self::PayloadTooLarge => "payload_too_large",
            Self::NotFound => "not_found",
            Self::RevisionConflict => "revision_conflict",
            Self::Conflict => "conflict",
            Self::AlreadyRunning => "already_running",
            Self::RuntimeAlreadyRunning => "runtime_already_running",
            Self::InvalidTransition => "invalid_transition",
            Self::ApprovalRequired => "approval_required",
            Self::AcceptanceGateFailed => "acceptance_gate_failed",
            Self::CorruptRecord => "corrupt_record",
            Self::CapabilityUnsupported => "capability_unsupported",
            Self::UnsupportedSchema => "unsupported_schema",
            Self::SchemaMismatch => "schema_mismatch",
            Self::LockTimeout => "lock_timeout",
            Self::NodeOffline => "node_offline",
            Self::NodeUnreachable => "node_unreachable",
            Self::ProtocolMismatch => "protocol_mismatch",
            Self::ExecutionFailed => "execution_failed",
        }
    }

    /// HTTP status mapping matching `httpStatusForError` in `src/server/project_api/shared.ts`.
    pub const fn http_status(self) -> u16 {
        match self {
            Self::InvalidInput | Self::InvalidPath | Self::SymlinkNotAllowed => 400,
            Self::Forbidden => 403,
            Self::NotFound | Self::NotInitialized => 404,
            Self::RevisionConflict
            | Self::Conflict
            | Self::InvalidTransition
            | Self::AlreadyRunning
            | Self::RuntimeAlreadyRunning
            | Self::LockTimeout
            | Self::SchemaMismatch => 409,
            Self::PayloadTooLarge => 413,
            Self::CorruptRecord => 422,
            Self::ProtocolMismatch => 426,
            Self::CapabilityUnsupported => 501,
            Self::NodeUnreachable => 502,
            Self::NodeOffline => 503,
            Self::AlreadyInitialized
            | Self::ApprovalRequired
            | Self::AcceptanceGateFailed
            | Self::UnsupportedSchema
            | Self::ExecutionFailed => 500,
        }
    }
}

impl fmt::Display for MangosteenErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Domain and storage error with a stable machine-readable error code.
///
/// Serializes identically to `MangosteenError.prototype.toJSON()`:
/// `{ "code": "...", "message": "...", "details"?: { ... } }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Error)]
#[error("{message}")]
pub struct MangosteenError {
    pub code: MangosteenErrorCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Map<String, Value>>,
}

impl MangosteenError {
    pub fn new(code: MangosteenErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(
        code: MangosteenErrorCode,
        message: impl Into<String>,
        details: Map<String, Value>,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            details: Some(details),
        }
    }

    pub fn with_detail(mut self, key: impl Into<String>, value: Value) -> Self {
        self.details
            .get_or_insert_with(Map::new)
            .insert(key.into(), value);
        self
    }

    pub const fn http_status(&self) -> u16 {
        self.code.http_status()
    }
}

macro_rules! define_error_ctors {
    ($($fn_name:ident => $variant:ident),* $(,)?) => {
        impl MangosteenError {
            $(
                pub fn $fn_name(message: impl Into<String>) -> Self {
                    Self::new(MangosteenErrorCode::$variant, message)
                }
            )*
        }
    };
}

define_error_ctors!(
    not_initialized => NotInitialized,
    already_initialized => AlreadyInitialized,
    invalid_path => InvalidPath,
    symlink_not_allowed => SymlinkNotAllowed,
    invalid_input => InvalidInput,
    forbidden => Forbidden,
    payload_too_large => PayloadTooLarge,
    not_found => NotFound,
    revision_conflict => RevisionConflict,
    conflict => Conflict,
    already_running => AlreadyRunning,
    runtime_already_running => RuntimeAlreadyRunning,
    invalid_transition => InvalidTransition,
    approval_required => ApprovalRequired,
    acceptance_gate_failed => AcceptanceGateFailed,
    corrupt_record => CorruptRecord,
    capability_unsupported => CapabilityUnsupported,
    unsupported_schema => UnsupportedSchema,
    schema_mismatch => SchemaMismatch,
    lock_timeout => LockTimeout,
    node_offline => NodeOffline,
    node_unreachable => NodeUnreachable,
    protocol_mismatch => ProtocolMismatch,
    execution_failed => ExecutionFailed,
);

/// Standard HTTP / Mobile RPC error body envelope `{ "error": { ... } }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorEnvelope {
    pub error: MangosteenError,
}

impl From<MangosteenError> for ErrorEnvelope {
    fn from(error: MangosteenError) -> Self {
        Self { error }
    }
}

/// Convenience result alias using [`MangosteenError`].
pub type MangosteenResult<T> = Result<T, MangosteenError>;
