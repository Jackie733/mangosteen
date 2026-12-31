//! UniFFI bindings for pairing URI encoding/parsing, blind-relay mailbox derivation,
//! and salted scrypt secret hashing/verification.

use mgs_crypto::mobile_auth::{
    PairingUriParams, build_pairing_uri as crypto_build_pairing_uri,
    compute_relay_mailbox_id as crypto_compute_relay_mailbox_id,
    parse_pairing_uri as crypto_parse_pairing_uri,
};
use mgs_crypto::noise::format_public_key_fingerprint;
use mgs_crypto::scrypt::{
    encode_scrypt_secret as crypto_encode_scrypt_secret,
    verify_scrypt_secret as crypto_verify_scrypt_secret,
};

use crate::error::FfiError;

/// Parsed `mangosteen://pair#...` QR pairing URI with precomputed mailbox ID and fingerprint.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiParsedPairingUri {
    pub version: u32,
    pub runtime_id: String,
    pub runtime_public_key: Vec<u8>,
    pub runtime_public_key_b64: String,
    pub invite_id: String,
    pub relay_url: Option<String>,
    pub lan_address: Option<String>,
    pub mailbox_id: String,
    pub fingerprint: String,
}

impl From<mgs_crypto::mobile_auth::ParsedPairingUri> for FfiParsedPairingUri {
    fn from(parsed: mgs_crypto::mobile_auth::ParsedPairingUri) -> Self {
        let mailbox_id =
            crypto_compute_relay_mailbox_id(&parsed.runtime_id, &parsed.runtime_public_key_b64);
        let fingerprint = format_public_key_fingerprint(&parsed.runtime_public_key);
        Self {
            version: parsed.version,
            runtime_id: parsed.runtime_id,
            runtime_public_key: parsed.runtime_public_key.to_vec(),
            runtime_public_key_b64: parsed.runtime_public_key_b64,
            invite_id: parsed.invite_id,
            relay_url: parsed.relay_url,
            lan_address: parsed.lan_address,
            mailbox_id,
            fingerprint,
        }
    }
}

impl From<mgs_protocol::ParsedPairingUri> for FfiParsedPairingUri {
    fn from(parsed: mgs_protocol::ParsedPairingUri) -> Self {
        let mailbox_id =
            crypto_compute_relay_mailbox_id(&parsed.runtime_id, &parsed.runtime_public_key_b64);
        let fingerprint = format_public_key_fingerprint(&parsed.runtime_public_key);
        Self {
            version: parsed.version,
            runtime_id: parsed.runtime_id,
            runtime_public_key: parsed.runtime_public_key.to_vec(),
            runtime_public_key_b64: parsed.runtime_public_key_b64,
            invite_id: parsed.invite_id,
            relay_url: parsed.relay_url,
            lan_address: parsed.lan_address,
            mailbox_id,
            fingerprint,
        }
    }
}

/// Computes the opaque 32-hex Blind Relay mailbox ID from `runtime_id` and Base64URL static key.
#[uniffi::export]
pub fn compute_relay_mailbox_id(runtime_id: String, runtime_public_key_b64: String) -> String {
    crypto_compute_relay_mailbox_id(&runtime_id, &runtime_public_key_b64)
}

/// Builds a short-lived `mangosteen://pair#...` QR pairing URI (fragment-only, never leaks keys).
#[uniffi::export]
pub fn build_pairing_uri(
    runtime_id: String,
    runtime_public_key_b64: String,
    invite_id: String,
    relay_url: Option<String>,
    lan_address: Option<String>,
) -> String {
    crypto_build_pairing_uri(PairingUriParams {
        runtime_id: &runtime_id,
        runtime_public_key_b64: &runtime_public_key_b64,
        invite_id: &invite_id,
        relay_url: relay_url.as_deref(),
        lan_address: lan_address.as_deref(),
    })
}

/// Parses and validates a `mangosteen://pair#...` QR pairing URI.
#[uniffi::export]
pub fn parse_pairing_uri(raw: String) -> Result<FfiParsedPairingUri, FfiError> {
    Ok(crypto_parse_pairing_uri(&raw)?.into())
}

/// Encodes a password or bearer token as a salted scrypt hash (`scrypt$<saltHex>$<hashHex>`).
#[uniffi::export]
pub fn encode_scrypt_secret(secret: String) -> Result<String, FfiError> {
    Ok(crypto_encode_scrypt_secret(&secret)?)
}

/// Verifies a plaintext secret against a stored `scrypt$<saltHex>$<hashHex>` digest in constant time.
#[uniffi::export]
pub fn verify_scrypt_secret(secret: String, encoded: String) -> bool {
    crypto_verify_scrypt_secret(&secret, &encoded)
}
