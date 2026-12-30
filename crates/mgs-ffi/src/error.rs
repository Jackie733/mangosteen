//! UniFFI error types and Mangosteen machine-readable error code helpers.

use mgs_client::store::StoreError;
use mgs_client::transport::TransportError;
use mgs_crypto::CryptoError;
use mgs_protocol::{MangosteenError, MangosteenErrorCode};
use thiserror::Error;

/// Stable machine-readable error codes shared across Mangosteen core, server, CLI, web, and iOS.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiErrorCode {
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

impl From<MangosteenErrorCode> for FfiErrorCode {
    fn from(code: MangosteenErrorCode) -> Self {
        match code {
            MangosteenErrorCode::NotInitialized => Self::NotInitialized,
            MangosteenErrorCode::AlreadyInitialized => Self::AlreadyInitialized,
            MangosteenErrorCode::InvalidPath => Self::InvalidPath,
            MangosteenErrorCode::SymlinkNotAllowed => Self::SymlinkNotAllowed,
            MangosteenErrorCode::InvalidInput => Self::InvalidInput,
            MangosteenErrorCode::Forbidden => Self::Forbidden,
            MangosteenErrorCode::PayloadTooLarge => Self::PayloadTooLarge,
            MangosteenErrorCode::NotFound => Self::NotFound,
            MangosteenErrorCode::RevisionConflict => Self::RevisionConflict,
            MangosteenErrorCode::Conflict => Self::Conflict,
            MangosteenErrorCode::AlreadyRunning => Self::AlreadyRunning,
            MangosteenErrorCode::RuntimeAlreadyRunning => Self::RuntimeAlreadyRunning,
            MangosteenErrorCode::InvalidTransition => Self::InvalidTransition,
            MangosteenErrorCode::ApprovalRequired => Self::ApprovalRequired,
            MangosteenErrorCode::AcceptanceGateFailed => Self::AcceptanceGateFailed,
            MangosteenErrorCode::CorruptRecord => Self::CorruptRecord,
            MangosteenErrorCode::CapabilityUnsupported => Self::CapabilityUnsupported,
            MangosteenErrorCode::UnsupportedSchema => Self::UnsupportedSchema,
            MangosteenErrorCode::SchemaMismatch => Self::SchemaMismatch,
            MangosteenErrorCode::LockTimeout => Self::LockTimeout,
            MangosteenErrorCode::NodeOffline => Self::NodeOffline,
            MangosteenErrorCode::NodeUnreachable => Self::NodeUnreachable,
            MangosteenErrorCode::ProtocolMismatch => Self::ProtocolMismatch,
            MangosteenErrorCode::ExecutionFailed => Self::ExecutionFailed,
        }
    }
}

impl From<FfiErrorCode> for MangosteenErrorCode {
    fn from(code: FfiErrorCode) -> Self {
        match code {
            FfiErrorCode::NotInitialized => Self::NotInitialized,
            FfiErrorCode::AlreadyInitialized => Self::AlreadyInitialized,
            FfiErrorCode::InvalidPath => Self::InvalidPath,
            FfiErrorCode::SymlinkNotAllowed => Self::SymlinkNotAllowed,
            FfiErrorCode::InvalidInput => Self::InvalidInput,
            FfiErrorCode::Forbidden => Self::Forbidden,
            FfiErrorCode::PayloadTooLarge => Self::PayloadTooLarge,
            FfiErrorCode::NotFound => Self::NotFound,
            FfiErrorCode::RevisionConflict => Self::RevisionConflict,
            FfiErrorCode::Conflict => Self::Conflict,
            FfiErrorCode::AlreadyRunning => Self::AlreadyRunning,
            FfiErrorCode::RuntimeAlreadyRunning => Self::RuntimeAlreadyRunning,
            FfiErrorCode::InvalidTransition => Self::InvalidTransition,
            FfiErrorCode::ApprovalRequired => Self::ApprovalRequired,
            FfiErrorCode::AcceptanceGateFailed => Self::AcceptanceGateFailed,
            FfiErrorCode::CorruptRecord => Self::CorruptRecord,
            FfiErrorCode::CapabilityUnsupported => Self::CapabilityUnsupported,
            FfiErrorCode::UnsupportedSchema => Self::UnsupportedSchema,
            FfiErrorCode::SchemaMismatch => Self::SchemaMismatch,
            FfiErrorCode::LockTimeout => Self::LockTimeout,
            FfiErrorCode::NodeOffline => Self::NodeOffline,
            FfiErrorCode::NodeUnreachable => Self::NodeUnreachable,
            FfiErrorCode::ProtocolMismatch => Self::ProtocolMismatch,
            FfiErrorCode::ExecutionFailed => Self::ExecutionFailed,
        }
    }
}

/// Typed FFI error enum exposed to Swift (`Error`, `Equatable`, `Hashable`, `Sendable`).
#[derive(Debug, Clone, PartialEq, Eq, Error, uniffi::Error)]
pub enum FfiError {
    #[error("{message}")]
    InvalidInput { message: String },

    #[error("{message}")]
    Forbidden { message: String },

    #[error("{message}")]
    PayloadTooLarge { message: String },

    #[error("{message}")]
    InvalidTransition { message: String },

    #[error("{message}")]
    ProtocolMismatch { message: String },

    #[error("{message}")]
    CorruptRecord { message: String },

    #[error("{message}")]
    CapabilityUnsupported { message: String },

    #[error("{message}")]
    NotFound {
        message: String,
        reason: Option<String>,
    },

    #[error("{message}")]
    Conflict {
        message: String,
        reason: Option<String>,
    },

    #[error("{message}")]
    LockTimeout { message: String },

    #[error("{message}")]
    SymlinkNotAllowed { message: String },

    #[error("{message}")]
    InvalidPath { message: String },

    #[error("{message}")]
    ExecutionFailed { message: String },

    #[error("{message}")]
    ProtocolError { code: FfiErrorCode, message: String },

    #[error("{message}")]
    NotConnected { message: String },

    #[error("{message}")]
    NoAvailableRoute { message: String },

    #[error("{message}")]
    PubkeyMismatch { message: String },

    #[error("{message}")]
    ServerRejected { code: String, message: String },

    #[error("{message}")]
    RemoteError {
        status: u16,
        code: Option<String>,
        message: String,
    },

    #[error("{message}")]
    Network { message: String },

    #[error("{message}")]
    Cancelled { message: String },

    #[error("{message}")]
    Storage { message: String },
}

impl FfiError {
    /// Returns the canonical Mangosteen error code for this error.
    pub fn code(&self) -> FfiErrorCode {
        match self {
            Self::InvalidInput { .. } => FfiErrorCode::InvalidInput,
            Self::Forbidden { .. } => FfiErrorCode::Forbidden,
            Self::PayloadTooLarge { .. } => FfiErrorCode::PayloadTooLarge,
            Self::InvalidTransition { .. } => FfiErrorCode::InvalidTransition,
            Self::ProtocolMismatch { .. } => FfiErrorCode::ProtocolMismatch,
            Self::CorruptRecord { .. } => FfiErrorCode::CorruptRecord,
            Self::CapabilityUnsupported { .. } => FfiErrorCode::CapabilityUnsupported,
            Self::NotFound { .. } => FfiErrorCode::NotFound,
            Self::Conflict { .. } => FfiErrorCode::Conflict,
            Self::LockTimeout { .. } => FfiErrorCode::LockTimeout,
            Self::SymlinkNotAllowed { .. } => FfiErrorCode::SymlinkNotAllowed,
            Self::InvalidPath { .. } => FfiErrorCode::InvalidPath,
            Self::ExecutionFailed { .. } => FfiErrorCode::ExecutionFailed,
            Self::ProtocolError { code, .. } => *code,
            Self::NotConnected { .. } => FfiErrorCode::NodeOffline,
            Self::NoAvailableRoute { .. } | Self::Network { .. } => FfiErrorCode::NodeUnreachable,
            Self::PubkeyMismatch { .. } => FfiErrorCode::Forbidden,
            Self::ServerRejected { code, .. } => {
                if code == "client_revoked" || code == "pair_rejected" {
                    FfiErrorCode::Forbidden
                } else {
                    error_code_from_wire_string(code.clone())
                        .unwrap_or(FfiErrorCode::ExecutionFailed)
                }
            }
            Self::RemoteError { code, .. } => code
                .as_deref()
                .and_then(|c| error_code_from_wire_string(c.to_owned()))
                .unwrap_or(FfiErrorCode::ExecutionFailed),
            Self::Cancelled { .. } | Self::Storage { .. } => FfiErrorCode::ExecutionFailed,
        }
    }
}

impl From<StoreError> for FfiError {
    fn from(err: StoreError) -> Self {
        match err {
            StoreError::Io(io_err) => Self::Storage {
                message: io_err.to_string(),
            },
            StoreError::Sqlite(sql_err) => Self::Storage {
                message: sql_err.to_string(),
            },
            StoreError::Serde(serde_err) => Self::CorruptRecord {
                message: serde_err.to_string(),
            },
            StoreError::LockPoisoned => Self::ExecutionFailed {
                message: "client cache store lock poisoned".to_owned(),
            },
        }
    }
}

impl From<TransportError> for FfiError {
    fn from(err: TransportError) -> Self {
        match err {
            TransportError::NotConnected => Self::NotConnected {
                message: err.to_string(),
            },
            TransportError::ServerRejected { code, message } => {
                Self::ServerRejected { code, message }
            }
            TransportError::RemoteError {
                status,
                code,
                message,
            } => Self::RemoteError {
                status,
                code,
                message,
            },
            TransportError::PubkeyMismatch => Self::PubkeyMismatch {
                message: err.to_string(),
            },
            TransportError::NoAvailableRoute => Self::NoAvailableRoute {
                message: err.to_string(),
            },
            TransportError::AuthRequired(message) | TransportError::Crypto(message) => {
                Self::Forbidden { message }
            }
            TransportError::InvalidInput(message) => Self::InvalidInput { message },
            TransportError::Network(message) => Self::Network { message },
            TransportError::Serialization(message) => Self::CorruptRecord { message },
            TransportError::Cancelled => Self::Cancelled {
                message: err.to_string(),
            },
            TransportError::Internal(message) => Self::ExecutionFailed { message },
        }
    }
}

impl From<CryptoError> for FfiError {
    fn from(err: CryptoError) -> Self {
        match err {
            CryptoError::InvalidInput(message) => Self::InvalidInput { message },
            CryptoError::Forbidden(message) => Self::Forbidden { message },
            CryptoError::PayloadTooLarge(message) => Self::PayloadTooLarge { message },
            CryptoError::InvalidTransition(message) => Self::InvalidTransition { message },
            CryptoError::ExecutionFailed(message) => Self::ExecutionFailed { message },
            CryptoError::CorruptRecord(message) => Self::CorruptRecord { message },
            CryptoError::CapabilityUnsupported(message) => Self::CapabilityUnsupported { message },
            CryptoError::NotFound { message, reason } => Self::NotFound {
                message,
                reason: reason.map(str::to_owned),
            },
            CryptoError::Conflict { message, reason } => Self::Conflict {
                message,
                reason: reason.map(str::to_owned),
            },
            CryptoError::ProtocolMismatch(message) => Self::ProtocolMismatch { message },
            CryptoError::LockTimeout(message) => Self::LockTimeout { message },
            CryptoError::SymlinkNotAllowed(message) => Self::SymlinkNotAllowed { message },
            CryptoError::InvalidPath(message) => Self::InvalidPath { message },
        }
    }
}

impl From<MangosteenError> for FfiError {
    fn from(err: MangosteenError) -> Self {
        let message = err.message;
        match err.code {
            MangosteenErrorCode::InvalidInput => Self::InvalidInput { message },
            MangosteenErrorCode::Forbidden => Self::Forbidden { message },
            MangosteenErrorCode::PayloadTooLarge => Self::PayloadTooLarge { message },
            MangosteenErrorCode::InvalidTransition => Self::InvalidTransition { message },
            MangosteenErrorCode::ProtocolMismatch => Self::ProtocolMismatch { message },
            MangosteenErrorCode::CorruptRecord => Self::CorruptRecord { message },
            MangosteenErrorCode::CapabilityUnsupported => Self::CapabilityUnsupported { message },
            MangosteenErrorCode::NotFound => Self::NotFound {
                message,
                reason: None,
            },
            MangosteenErrorCode::Conflict => Self::Conflict {
                message,
                reason: None,
            },
            MangosteenErrorCode::LockTimeout => Self::LockTimeout { message },
            MangosteenErrorCode::SymlinkNotAllowed => Self::SymlinkNotAllowed { message },
            MangosteenErrorCode::InvalidPath => Self::InvalidPath { message },
            MangosteenErrorCode::ExecutionFailed => Self::ExecutionFailed { message },
            other => Self::ProtocolError {
                code: other.into(),
                message,
            },
        }
    }
}

/// Returns the canonical snake_case wire string for an `FfiErrorCode`.
#[uniffi::export]
pub fn error_code_wire_string(code: FfiErrorCode) -> String {
    MangosteenErrorCode::from(code).as_str().to_owned()
}

/// Parses a snake_case wire error code string into `FfiErrorCode`.
#[uniffi::export]
pub fn error_code_from_wire_string(raw: String) -> Option<FfiErrorCode> {
    MangosteenErrorCode::ALL
        .iter()
        .copied()
        .find(|code| code.as_str() == raw)
        .map(FfiErrorCode::from)
}

/// Returns the canonical HTTP status code for an `FfiErrorCode`.
#[uniffi::export]
pub fn error_code_http_status(code: FfiErrorCode) -> u16 {
    MangosteenErrorCode::from(code).http_status()
}
