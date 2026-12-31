//! Error types for `mgs-crypto` with stable machine-readable codes matching TypeScript
//! `MangosteenErrorCode` 1:1.

use thiserror::Error;

/// Result alias for `mgs-crypto` operations.
pub type CryptoResult<T> = Result<T, CryptoError>;

/// Cryptographic, encoding, storage, and mobile-authorization error with stable machine-readable
/// error codes matching `src/core/errors.ts` (`MangosteenErrorCode`).
#[derive(Debug, Error)]
pub enum CryptoError {
    /// Invalid key length, malformed encoding, invalid URL/URI, or bad parameter (`invalid_input`).
    #[error("{0}")]
    InvalidInput(String),

    /// Authentication/AEAD failure, weak DH secret, truncated handshake frame, or unauthorized
    /// mobile client action (`forbidden`).
    #[error("{0}")]
    Forbidden(String),

    /// Plaintext, ciphertext, or handshake frame exceeds Noise 65,535-byte limit (`payload_too_large`).
    #[error("{0}")]
    PayloadTooLarge(String),

    /// Handshake turn violation, handshake already finished, or invalid pairing state transition
    /// (`invalid_transition`).
    #[error("{0}")]
    InvalidTransition(String),

    /// Nonce overflow or unexpected internal cryptographic/IO failure (`execution_failed`).
    #[error("{0}")]
    ExecutionFailed(String),

    /// Corrupt, oversized, mismatched, or non-regular persisted auth/identity record (`corrupt_record`).
    #[error("{0}")]
    CorruptRecord(String),

    /// Disallowed capability such as mobile remote terminal or admin surface (`capability_unsupported`).
    #[error("{0}")]
    CapabilityUnsupported(String),

    /// Referenced client or pairing invite does not exist (`not_found`).
    #[error("{message}")]
    NotFound {
        message: String,
        reason: Option<&'static str>,
    },

    /// Pairing invite expired or already consumed (`conflict`).
    #[error("{message}")]
    Conflict {
        message: String,
        reason: Option<&'static str>,
    },

    /// Unsupported pairing URI or protocol version (`protocol_mismatch`).
    #[error("{0}")]
    ProtocolMismatch(String),

    /// Timed out waiting for cross-process advisory lock (`lock_timeout`).
    #[error("{0}")]
    LockTimeout(String),

    /// Refused to operate on a symbolic link (`symlink_not_allowed`).
    #[error("{0}")]
    SymlinkNotAllowed(String),

    /// Path is invalid or not a regular file/directory (`invalid_path`).
    #[error("{0}")]
    InvalidPath(String),
}

impl CryptoError {
    /// Returns the exact machine-readable error code matching TypeScript `MangosteenErrorCode`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidInput(_) => "invalid_input",
            Self::Forbidden(_) => "forbidden",
            Self::PayloadTooLarge(_) => "payload_too_large",
            Self::InvalidTransition(_) => "invalid_transition",
            Self::ExecutionFailed(_) => "execution_failed",
            Self::CorruptRecord(_) => "corrupt_record",
            Self::CapabilityUnsupported(_) => "capability_unsupported",
            Self::NotFound { .. } => "not_found",
            Self::Conflict { .. } => "conflict",
            Self::ProtocolMismatch(_) => "protocol_mismatch",
            Self::LockTimeout(_) => "lock_timeout",
            Self::SymlinkNotAllowed(_) => "symlink_not_allowed",
            Self::InvalidPath(_) => "invalid_path",
        }
    }

    /// Optional machine-readable sub-reason (e.g. `invite_not_found`, `invite_expired`, `invite_used`).
    pub fn reason(&self) -> Option<&'static str> {
        match self {
            Self::NotFound { reason, .. } | Self::Conflict { reason, .. } => *reason,
            _ => None,
        }
    }

    pub(crate) fn not_found(message: impl Into<String>, reason: Option<&'static str>) -> Self {
        Self::NotFound {
            message: message.into(),
            reason,
        }
    }

    pub(crate) fn conflict(message: impl Into<String>, reason: Option<&'static str>) -> Self {
        Self::Conflict {
            message: message.into(),
            reason,
        }
    }
}
