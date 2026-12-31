//! UniFFI bindings layer exposing Mangosteen Rust core & client crates (`mgs-crypto`,
//! `mgs-protocol`, and `mgs-client` with `--no-default-features`) exclusively to iOS Swift
//! (Swift 6 strict concurrency ready).

uniffi::setup_scaffolding!();

pub mod auth;
pub mod error;
pub mod noise;
pub mod protocol;
pub mod store;
pub mod stream;
pub mod transport;

pub use auth::{
    FfiParsedPairingUri, build_pairing_uri, compute_relay_mailbox_id, encode_scrypt_secret,
    parse_pairing_uri, verify_scrypt_secret,
};
pub use error::{
    FfiError, FfiErrorCode, error_code_from_wire_string, error_code_http_status,
    error_code_wire_string,
};
pub use noise::{
    FfiNoiseHandshake, FfiNoisePattern, FfiNoiseRole, FfiNoiseTransport, FfiX25519KeyPair,
    base64url_decode, base64url_encode, derive_sas_code, format_public_key_fingerprint,
    format_sas_code, generate_x25519_keypair, x25519_keypair_from_private,
    x25519_public_key_from_private,
};
pub use protocol::{
    FfiElicitationMode, FfiElicitationRiskInput, FfiElicitationRiskLevel,
    FfiMergedCrossDeviceInbox, FfiMobileDeepLink, FfiMobileTaskSummary, FfiMobileWireTag,
    FfiProtocolConstants, FfiRuntimeTaskKey, FfiTaskDerivedStatus, FfiTaskDiffStats,
    FfiUnifiedInboxEntry, classify_elicitation_risk, classify_elicitation_risk_json,
    hub_protocol_version, is_forbidden_mobile_path, merge_cross_device_inbox,
    mobile_protocol_version, mobile_wire_tag_from_byte, mobile_wire_tag_to_byte,
    parse_mobile_deep_link, protocol_constants, task_derived_status_attention_priority,
    task_derived_status_requires_attention,
};
pub use store::{
    FfiCachedDeviceRecord, FfiCachedMessageRecord, FfiCachedProjectRecord, FfiCachedTaskRecord,
    FfiClientCacheStore, FfiLocalDraftRecord, FfiPendingWriteOperation, FfiPendingWriteState,
    FfiSyncCursorRecord,
};
pub use stream::{FfiStreamApplyOutcome, FfiStreamReducer};
pub use transport::{
    FfiMobileClientPolicy, FfiMobileConnectionState, FfiMobileEventListener, FfiMobileProjectScope,
    FfiMobileRouteKind, FfiMobileRpcResponse, FfiMobileSessionAck, FfiNoiseMobileTransport,
    FfiNoisePairingClient, FfiPairedRuntimeEndpoint, FfiPairingCallback, FfiPairingOutcome,
    FfiRoutePreference,
};
