//! Salted scrypt password/token hashing matching `src/core/scrypt.ts` byte-for-byte.
//!
//! Parameters match Node.js / Bun `crypto.scryptSync(secret, salt, 64)` defaults:
//! - `N = 16384` (`log_n = 14`)
//! - `r = 8`
//! - `p = 1`
//! - `dkLen = 64` (during encoding; during verification matches the decoded hash length)
//! - Wire/storage format: `scrypt$<saltHex>$<hashHex>` with 16-byte random salt.

use rand::RngCore;
use rand::rngs::OsRng;
use scrypt::{Params, scrypt};
use subtle::ConstantTimeEq;

use crate::error::{CryptoError, CryptoResult};

/// Default scrypt `log2(N)` (`2^14 = 16384`), matching Node.js / Bun `scryptSync`.
pub const SCRYPT_LOG_N: u8 = 14;
/// Default scrypt block size `r = 8`, matching Node.js / Bun `scryptSync`.
pub const SCRYPT_R: u32 = 8;
/// Default scrypt parallelization `p = 1`, matching Node.js / Bun `scryptSync`.
pub const SCRYPT_P: u32 = 1;
/// Default random salt length in bytes (16 bytes -> 32 lowercase hex chars).
pub const SCRYPT_SALT_BYTES: usize = 16;
/// Default derived key length in bytes (64 bytes -> 128 lowercase hex chars).
pub const SCRYPT_KEY_LEN: usize = 64;

fn default_params(output_len: usize) -> CryptoResult<Params> {
    Params::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P, output_len)
        .map_err(|e| CryptoError::InvalidInput(format!("invalid scrypt parameters: {e}")))
}

/// Derives raw scrypt key bytes using Mangosteen's standard parameters (`N=16384, r=8, p=1`).
pub fn scrypt_derive(secret: &[u8], salt: &[u8], output_len: usize) -> CryptoResult<Vec<u8>> {
    if salt.is_empty() || output_len == 0 {
        return Err(CryptoError::InvalidInput(
            "scrypt salt and output_len must be non-empty".into(),
        ));
    }
    let params = default_params(output_len)?;
    let mut output = vec![0u8; output_len];
    scrypt(secret, salt, &params, &mut output)
        .map_err(|e| CryptoError::ExecutionFailed(format!("scrypt derivation failed: {e}")))?;
    Ok(output)
}

/// Deterministically encodes a secret with an explicit salt and output length as
/// `scrypt$<saltHex>$<hashHex>`. Useful for testing and cross-language golden vector verification.
pub fn encode_scrypt_secret_with_salt(
    secret: &str,
    salt: &[u8],
    output_len: usize,
) -> CryptoResult<String> {
    let hash = scrypt_derive(secret.as_bytes(), salt, output_len)?;
    Ok(format!(
        "scrypt${}${}",
        hex::encode(salt),
        hex::encode(hash)
    ))
}

/// Encodes a password or bearer token as a salted scrypt hash (`scrypt$<saltHex>$<hashHex>`).
pub fn encode_scrypt_secret(secret: &str) -> CryptoResult<String> {
    let mut salt = [0u8; SCRYPT_SALT_BYTES];
    OsRng.fill_bytes(&mut salt);
    encode_scrypt_secret_with_salt(secret, &salt, SCRYPT_KEY_LEN)
}

/// Verifies a plaintext secret against a stored `scrypt$<saltHex>$<hashHex>` digest in constant time.
pub fn verify_scrypt_secret(secret: &str, encoded: &str) -> bool {
    let mut parts = encoded.split('$');
    let (Some(prefix), Some(salt_hex), Some(hash_hex), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    if prefix != "scrypt" {
        return false;
    }
    let Ok(salt) = hex::decode(salt_hex) else {
        return false;
    };
    let Ok(expected) = hex::decode(hash_hex) else {
        return false;
    };
    if salt.is_empty() || expected.is_empty() {
        return false;
    }
    let Ok(actual) = scrypt_derive(secret.as_bytes(), &salt, expected.len()) else {
        return false;
    };
    actual.len() == expected.len() && bool::from(actual.ct_eq(&expected))
}
