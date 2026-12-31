//! Thread-safe UniFFI wrappers for Noise_XX / Noise_IK E2EE handshakes, transport cipher
//! sessions, X25519 key generation, SAS codes, and public key fingerprints.

use std::fmt;
use std::sync::{Arc, Mutex};

use mgs_crypto::noise::{
    NOISE_DHLEN, NOISE_HASHLEN, NoiseHandshake, NoiseHandshakeOptions, NoisePattern, NoiseRole,
    NoiseTransport, X25519KeyPair, derive_sas_code as crypto_derive_sas_code,
    format_public_key_fingerprint as crypto_format_public_key_fingerprint,
    format_sas_code as crypto_format_sas_code, from_base64_url, generate_x25519_key_pair,
    to_base64_url, x25519_key_pair_from_private, x25519_public_key_from_private as crypto_pub,
};

use crate::error::FfiError;

/// Supported Noise handshake patterns exposed to Swift.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiNoisePattern {
    Xx,
    Ik,
}

impl From<NoisePattern> for FfiNoisePattern {
    fn from(pattern: NoisePattern) -> Self {
        match pattern {
            NoisePattern::XX => Self::Xx,
            NoisePattern::IK => Self::Ik,
        }
    }
}

/// Role in a Noise handshake exposed to Swift.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiNoiseRole {
    Initiator,
    Responder,
}

impl From<NoiseRole> for FfiNoiseRole {
    fn from(role: NoiseRole) -> Self {
        match role {
            NoiseRole::Initiator => Self::Initiator,
            NoiseRole::Responder => Self::Responder,
        }
    }
}

/// Raw 32-byte X25519 key pair plus Base64URL public key and display fingerprint.
#[derive(Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiX25519KeyPair {
    pub private_key: Vec<u8>,
    pub public_key: Vec<u8>,
    pub public_key_b64: String,
    pub fingerprint: String,
}

impl fmt::Debug for FfiX25519KeyPair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FfiX25519KeyPair")
            .field("private_key", &"[REDACTED]")
            .field("public_key_b64", &self.public_key_b64)
            .field("fingerprint", &self.fingerprint)
            .finish()
    }
}

impl From<X25519KeyPair> for FfiX25519KeyPair {
    fn from(kp: X25519KeyPair) -> Self {
        let public_key = kp.public_key().to_vec();
        let public_key_b64 = to_base64_url(&public_key);
        let fingerprint = crypto_format_public_key_fingerprint(&public_key);
        Self {
            private_key: kp.private_key().to_vec(),
            public_key,
            public_key_b64,
            fingerprint,
        }
    }
}

struct HandshakeInner {
    handshake: NoiseHandshake,
    pending_transport: Option<NoiseTransport>,
    transport_taken: bool,
    handshake_hash: Option<[u8; NOISE_HASHLEN]>,
    remote_static_public_key: Option<[u8; NOISE_DHLEN]>,
}

/// Thread-safe stateful Noise handshake (`Noise_XX_25519_AESGCM_SHA256` or
/// `Noise_IK_25519_AESGCM_SHA256`) wrapped in an internal `Mutex` for Swift 6 `Sendable` safety.
#[derive(uniffi::Object)]
pub struct FfiNoiseHandshake {
    pattern: FfiNoisePattern,
    role: FfiNoiseRole,
    inner: Mutex<HandshakeInner>,
}

impl FfiNoiseHandshake {
    fn from_options(options: NoiseHandshakeOptions) -> Result<Self, FfiError> {
        let pattern = options.pattern.into();
        let role = options.role.into();
        let handshake = NoiseHandshake::new(options)?;
        let initial_remote_static = handshake.remote_static_public_key().copied();
        Ok(Self {
            pattern,
            role,
            inner: Mutex::new(HandshakeInner {
                handshake,
                pending_transport: None,
                transport_taken: false,
                handshake_hash: None,
                remote_static_public_key: initial_remote_static,
            }),
        })
    }

    #[cfg(test)]
    pub(crate) fn new_with_ephemeral<F>(
        pattern: NoisePattern,
        role: NoiseRole,
        local_static_private_key: &[u8],
        remote_static_public_key: Option<&[u8]>,
        prologue: Option<&[u8]>,
        ephemeral_generator: F,
    ) -> Result<Self, FfiError>
    where
        F: FnMut() -> X25519KeyPair + Send + 'static,
    {
        let local_static = X25519KeyPair::from_private_key(local_static_private_key)?;
        let mut options = NoiseHandshakeOptions::new(pattern, role, local_static)
            .with_ephemeral_generator(ephemeral_generator);
        if let Some(rs) = remote_static_public_key {
            options = options.with_remote_static(rs);
        }
        if let Some(p) = prologue {
            options = options.with_prologue(p);
        }
        Self::from_options(options)
    }

    fn lock_inner(&self) -> Result<std::sync::MutexGuard<'_, HandshakeInner>, FfiError> {
        self.inner.lock().map_err(|_| FfiError::ExecutionFailed {
            message: "Noise handshake state lock poisoned".to_owned(),
        })
    }
}

#[uniffi::export]
impl FfiNoiseHandshake {
    /// Creates a `Noise_XX_25519_AESGCM_SHA256` initiator handshake (mobile QR pairing).
    #[uniffi::constructor(default(prologue = None))]
    pub fn new_xx_initiator(
        local_static_private_key: Vec<u8>,
        prologue: Option<Vec<u8>>,
    ) -> Result<Self, FfiError> {
        let local_static = X25519KeyPair::from_private_key(&local_static_private_key)?;
        let mut options =
            NoiseHandshakeOptions::new(NoisePattern::XX, NoiseRole::Initiator, local_static);
        if let Some(p) = prologue {
            options = options.with_prologue(p);
        }
        Self::from_options(options)
    }

    /// Creates a `Noise_XX_25519_AESGCM_SHA256` responder handshake.
    #[uniffi::constructor(default(prologue = None))]
    pub fn new_xx_responder(
        local_static_private_key: Vec<u8>,
        prologue: Option<Vec<u8>>,
    ) -> Result<Self, FfiError> {
        let local_static = X25519KeyPair::from_private_key(&local_static_private_key)?;
        let mut options =
            NoiseHandshakeOptions::new(NoisePattern::XX, NoiseRole::Responder, local_static);
        if let Some(p) = prologue {
            options = options.with_prologue(p);
        }
        Self::from_options(options)
    }

    /// Creates a `Noise_IK_25519_AESGCM_SHA256` initiator handshake (1-RTT paired reconnect).
    #[uniffi::constructor(default(prologue = None))]
    pub fn new_ik_initiator(
        local_static_private_key: Vec<u8>,
        remote_static_public_key: Vec<u8>,
        prologue: Option<Vec<u8>>,
    ) -> Result<Self, FfiError> {
        let local_static = X25519KeyPair::from_private_key(&local_static_private_key)?;
        let mut options =
            NoiseHandshakeOptions::new(NoisePattern::IK, NoiseRole::Initiator, local_static)
                .with_remote_static(remote_static_public_key);
        if let Some(p) = prologue {
            options = options.with_prologue(p);
        }
        Self::from_options(options)
    }

    /// Creates a `Noise_IK_25519_AESGCM_SHA256` responder handshake.
    #[uniffi::constructor(default(prologue = None))]
    pub fn new_ik_responder(
        local_static_private_key: Vec<u8>,
        prologue: Option<Vec<u8>>,
    ) -> Result<Self, FfiError> {
        let local_static = X25519KeyPair::from_private_key(&local_static_private_key)?;
        let mut options =
            NoiseHandshakeOptions::new(NoisePattern::IK, NoiseRole::Responder, local_static);
        if let Some(p) = prologue {
            options = options.with_prologue(p);
        }
        Self::from_options(options)
    }

    /// Returns the handshake pattern (`Xx` or `Ik`).
    pub fn pattern(&self) -> FfiNoisePattern {
        self.pattern
    }

    /// Returns the handshake role (`Initiator` or `Responder`).
    pub fn role(&self) -> FfiNoiseRole {
        self.role
    }

    /// Writes the next Noise handshake message carrying an optional plaintext payload.
    pub fn write_message(&self, payload: Vec<u8>) -> Result<Vec<u8>, FfiError> {
        let mut guard = self.lock_inner()?;
        let res = guard.handshake.write_message(&payload)?;
        if let Some(rs) = guard.handshake.remote_static_public_key().copied() {
            guard.remote_static_public_key = Some(rs);
        }
        if let Some(tx) = res.transport {
            guard.handshake_hash = Some(*tx.handshake_hash());
            guard.remote_static_public_key = Some(*tx.remote_static_public_key());
            guard.pending_transport = Some(tx);
        }
        Ok(res.message)
    }

    /// Reads and authenticates the next Noise handshake message, returning its decrypted payload.
    pub fn read_message(&self, message: Vec<u8>) -> Result<Vec<u8>, FfiError> {
        let mut guard = self.lock_inner()?;
        let res = guard.handshake.read_message(&message)?;
        if let Some(rs) = guard.handshake.remote_static_public_key().copied() {
            guard.remote_static_public_key = Some(rs);
        }
        if let Some(tx) = res.transport {
            guard.handshake_hash = Some(*tx.handshake_hash());
            guard.remote_static_public_key = Some(*tx.remote_static_public_key());
            guard.pending_transport = Some(tx);
        }
        Ok(res.payload)
    }

    /// Returns `true` once all handshake messages have been exchanged and transport keys are ready.
    pub fn is_finished(&self) -> bool {
        self.inner
            .lock()
            .map(|guard| guard.handshake.is_complete())
            .unwrap_or(false)
    }

    /// Returns the 32-byte remote static public key once known (immediately for IK initiator, or
    /// once received during the handshake).
    pub fn remote_static_public_key(&self) -> Option<Vec<u8>> {
        self.inner
            .lock()
            .ok()
            .and_then(|guard| guard.remote_static_public_key.map(|k| k.to_vec()))
    }

    /// Returns the final 32-byte Noise handshake hash (`h`) once the handshake has finished.
    pub fn handshake_hash(&self) -> Option<Vec<u8>> {
        self.inner
            .lock()
            .ok()
            .and_then(|guard| guard.handshake_hash.map(|h| h.to_vec()))
    }

    /// Returns the 6-digit SAS code (e.g. `"927676"`) once the handshake has finished.
    pub fn sas_code(&self) -> Option<String> {
        self.inner.lock().ok().and_then(|guard| {
            guard
                .handshake_hash
                .and_then(|h| crypto_derive_sas_code(&h).ok())
        })
    }

    /// Returns the formatted 6-digit SAS code (e.g. `"927 676"`) once the handshake has finished.
    pub fn formatted_sas_code(&self) -> Option<String> {
        self.sas_code().map(|code| crypto_format_sas_code(&code))
    }

    /// Finalizes the completed handshake and transitions into a bidirectional [`FfiNoiseTransport`].
    ///
    /// Returns [`FfiError::InvalidTransition`] if the handshake has not finished or if transport
    /// has already been extracted.
    pub fn finish_transport(&self) -> Result<Arc<FfiNoiseTransport>, FfiError> {
        let mut guard = self.lock_inner()?;
        if !guard.handshake.is_complete() {
            return Err(FfiError::InvalidTransition {
                message: "Noise handshake is not finished yet".to_owned(),
            });
        }
        if guard.transport_taken {
            return Err(FfiError::InvalidTransition {
                message: "Noise transport has already been extracted from this handshake"
                    .to_owned(),
            });
        }
        let transport =
            guard
                .pending_transport
                .take()
                .ok_or_else(|| FfiError::ExecutionFailed {
                    message: "completed Noise handshake is missing transport state".to_owned(),
                })?;
        guard.transport_taken = true;
        Ok(Arc::new(FfiNoiseTransport::new(transport)))
    }
}

/// Thread-safe post-handshake bidirectional Noise transport cipher pair.
///
/// Immutable handshake metadata (`handshake_hash`, `remote_static_public_key`, `sas_code`) is
/// readable without acquiring the cipher lock; `encrypt` and `decrypt` serialize through a `Mutex`.
#[derive(uniffi::Object)]
pub struct FfiNoiseTransport {
    handshake_hash: [u8; NOISE_HASHLEN],
    remote_static_public_key: [u8; NOISE_DHLEN],
    inner: Mutex<NoiseTransport>,
}

impl FfiNoiseTransport {
    fn new(transport: NoiseTransport) -> Self {
        Self {
            handshake_hash: *transport.handshake_hash(),
            remote_static_public_key: *transport.remote_static_public_key(),
            inner: Mutex::new(transport),
        }
    }

    fn lock_inner(&self) -> Result<std::sync::MutexGuard<'_, NoiseTransport>, FfiError> {
        self.inner.lock().map_err(|_| FfiError::ExecutionFailed {
            message: "Noise transport state lock poisoned".to_owned(),
        })
    }
}

#[uniffi::export]
impl FfiNoiseTransport {
    /// Encrypts a single Noise transport plaintext message (`<= 65,519` bytes).
    pub fn encrypt(&self, plaintext: Vec<u8>) -> Result<Vec<u8>, FfiError> {
        let mut guard = self.lock_inner()?;
        Ok(guard.encrypt(&plaintext)?)
    }

    /// Decrypts and authenticates a single Noise transport ciphertext message (`<= 65,535` bytes).
    pub fn decrypt(&self, ciphertext: Vec<u8>) -> Result<Vec<u8>, FfiError> {
        let mut guard = self.lock_inner()?;
        Ok(guard.decrypt(&ciphertext)?)
    }

    /// Returns the final 32-byte Noise handshake hash (`h`).
    pub fn handshake_hash(&self) -> Vec<u8> {
        self.handshake_hash.to_vec()
    }

    /// Returns the 6-digit SAS verification code (e.g. `"927676"`).
    pub fn sas_code(&self) -> String {
        crypto_derive_sas_code(&self.handshake_hash).expect("handshake_hash is always 32 bytes")
    }

    /// Returns the visually grouped 6-digit SAS verification code (e.g. `"927 676"`).
    pub fn formatted_sas_code(&self) -> String {
        crypto_format_sas_code(&self.sas_code())
    }

    /// Returns the authenticated 32-byte X25519 static public key of the remote peer.
    pub fn remote_static_public_key(&self) -> Vec<u8> {
        self.remote_static_public_key.to_vec()
    }

    /// Returns the middle-dot-separated hex fingerprint of the remote peer's static public key.
    pub fn remote_static_fingerprint(&self) -> String {
        crypto_format_public_key_fingerprint(&self.remote_static_public_key)
    }

    /// Returns the current outbound transport nonce.
    pub fn send_nonce(&self) -> Result<u64, FfiError> {
        Ok(self.lock_inner()?.send_nonce())
    }

    /// Returns the current inbound transport nonce.
    pub fn recv_nonce(&self) -> Result<u64, FfiError> {
        Ok(self.lock_inner()?.recv_nonce())
    }
}

/// Generates a fresh random 32-byte X25519 key pair using the OS CSPRNG.
#[uniffi::export]
pub fn generate_x25519_keypair() -> FfiX25519KeyPair {
    generate_x25519_key_pair().into()
}

/// Reconstructs an X25519 key pair (and derived public key / fingerprint) from a 32-byte private key.
#[uniffi::export]
pub fn x25519_keypair_from_private(private_key: Vec<u8>) -> Result<FfiX25519KeyPair, FfiError> {
    Ok(x25519_key_pair_from_private(&private_key)?.into())
}

/// Derives the 32-byte X25519 public key from a raw 32-byte private key.
#[uniffi::export]
pub fn x25519_public_key_from_private(private_key: Vec<u8>) -> Result<Vec<u8>, FfiError> {
    Ok(crypto_pub(&private_key)?.to_vec())
}

/// Derives a deterministic 6-digit SAS verification code (e.g. `"927676"`) from a 32-byte handshake hash.
#[uniffi::export]
pub fn derive_sas_code(handshake_hash: Vec<u8>) -> Result<String, FfiError> {
    Ok(crypto_derive_sas_code(&handshake_hash)?)
}

/// Formats a 6-digit SAS code as `"927 676"` for visual device comparison.
#[uniffi::export]
pub fn format_sas_code(code: String) -> String {
    crypto_format_sas_code(&code)
}

/// Formats a public key's 16-hex-character middle-dot fingerprint (`"CFA5 · 70C6 · 53BD · 212B"`).
#[uniffi::export]
pub fn format_public_key_fingerprint(public_key: Vec<u8>) -> String {
    crypto_format_public_key_fingerprint(&public_key)
}

/// Encodes raw bytes using unpadded URL-safe Base64 (`base64url`).
#[uniffi::export]
pub fn base64url_encode(data: Vec<u8>) -> String {
    to_base64_url(&data)
}

/// Decodes unpadded URL-safe Base64 (`base64url`), rejecting non-Base64URL characters.
#[uniffi::export]
pub fn base64url_decode(encoded: String) -> Result<Vec<u8>, FfiError> {
    Ok(from_base64_url(&encoded)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct GoldenVectors {
        prologue_hex: String,
        keys: GoldenKeys,
        xx: GoldenXx,
        ik: GoldenIk,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct GoldenKeys {
        initiator_static_private_hex: String,
        initiator_static_public_hex: String,
        responder_static_private_hex: String,
        responder_static_public_hex: String,
        responder_fingerprint: String,
        initiator_ephemeral_private_hex: String,
        responder_ephemeral_private_hex: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct GoldenXx {
        payload1_hex: String,
        msg1_hex: String,
        payload2_hex: String,
        msg2_hex: String,
        payload3_hex: String,
        msg3_hex: String,
        handshake_hash_hex: String,
        sas_code: String,
        sas_formatted: String,
        transport_init_to_resp_plain_hex: String,
        transport_init_to_resp_cipher_hex: String,
        transport_resp_to_init_plain_hex: String,
        transport_resp_to_init_cipher_hex: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct GoldenIk {
        payload1_hex: String,
        msg1_hex: String,
        payload2_hex: String,
        msg2_hex: String,
        handshake_hash_hex: String,
        sas_code: String,
        transport_init_to_resp_plain_hex: String,
        transport_init_to_resp_cipher_hex: String,
        transport_resp_to_init_plain_hex: String,
        transport_resp_to_init_cipher_hex: String,
    }

    fn load_golden_vectors() -> GoldenVectors {
        let raw = include_str!(
            "../../../apps/ios/Packages/MangosteenCrypto/Tests/MangosteenCryptoTests/Fixtures/noise_vectors.json"
        );
        serde_json::from_str(raw).expect("valid golden vector JSON")
    }

    fn unhex(s: &str) -> Vec<u8> {
        hex::decode(s).expect("valid hex")
    }

    #[test]
    fn ffi_noise_xx_matches_golden_vectors_byte_for_byte() {
        let v = load_golden_vectors();
        let prologue = unhex(&v.prologue_hex);
        let init_s_priv = unhex(&v.keys.initiator_static_private_hex);
        let init_s_pub = unhex(&v.keys.initiator_static_public_hex);
        let resp_s_priv = unhex(&v.keys.responder_static_private_hex);
        let resp_s_pub = unhex(&v.keys.responder_static_public_hex);
        let init_e_priv = unhex(&v.keys.initiator_ephemeral_private_hex);
        let resp_e_priv = unhex(&v.keys.responder_ephemeral_private_hex);

        assert_eq!(
            format_public_key_fingerprint(resp_s_pub.clone()),
            v.keys.responder_fingerprint
        );

        let initiator = FfiNoiseHandshake::new_with_ephemeral(
            NoisePattern::XX,
            NoiseRole::Initiator,
            &init_s_priv,
            None,
            Some(&prologue),
            move || X25519KeyPair::from_private_key(&init_e_priv).unwrap(),
        )
        .unwrap();
        let responder = FfiNoiseHandshake::new_with_ephemeral(
            NoisePattern::XX,
            NoiseRole::Responder,
            &resp_s_priv,
            None,
            Some(&prologue),
            move || X25519KeyPair::from_private_key(&resp_e_priv).unwrap(),
        )
        .unwrap();

        assert!(!initiator.is_finished());
        assert!(!responder.is_finished());
        assert!(matches!(
            initiator.finish_transport(),
            Err(FfiError::InvalidTransition { .. })
        ));

        let msg1 = initiator.write_message(unhex(&v.xx.payload1_hex)).unwrap();
        assert_eq!(msg1, unhex(&v.xx.msg1_hex));
        let p1 = responder.read_message(msg1).unwrap();
        assert_eq!(p1, unhex(&v.xx.payload1_hex));

        let msg2 = responder.write_message(unhex(&v.xx.payload2_hex)).unwrap();
        assert_eq!(msg2, unhex(&v.xx.msg2_hex));
        let p2 = initiator.read_message(msg2).unwrap();
        assert_eq!(p2, unhex(&v.xx.payload2_hex));
        assert_eq!(
            initiator.remote_static_public_key(),
            Some(resp_s_pub.clone())
        );

        let msg3 = initiator.write_message(unhex(&v.xx.payload3_hex)).unwrap();
        assert_eq!(msg3, unhex(&v.xx.msg3_hex));
        assert!(initiator.is_finished());
        let p3 = responder.read_message(msg3).unwrap();
        assert_eq!(p3, unhex(&v.xx.payload3_hex));
        assert!(responder.is_finished());

        assert_eq!(
            initiator.handshake_hash(),
            Some(unhex(&v.xx.handshake_hash_hex))
        );
        assert_eq!(
            responder.handshake_hash(),
            Some(unhex(&v.xx.handshake_hash_hex))
        );
        assert_eq!(
            initiator.sas_code().as_deref(),
            Some(v.xx.sas_code.as_str())
        );
        assert_eq!(
            initiator.formatted_sas_code().as_deref(),
            Some(v.xx.sas_formatted.as_str())
        );

        let init_tx = initiator.finish_transport().unwrap();
        let resp_tx = responder.finish_transport().unwrap();

        // Second finish_transport must fail cleanly without panicking.
        assert!(matches!(
            initiator.finish_transport(),
            Err(FfiError::InvalidTransition { .. })
        ));

        assert_eq!(init_tx.handshake_hash(), unhex(&v.xx.handshake_hash_hex));
        assert_eq!(resp_tx.handshake_hash(), unhex(&v.xx.handshake_hash_hex));
        assert_eq!(init_tx.sas_code(), v.xx.sas_code);
        assert_eq!(resp_tx.sas_code(), v.xx.sas_code);
        assert_eq!(init_tx.formatted_sas_code(), v.xx.sas_formatted);
        assert_eq!(init_tx.remote_static_public_key(), resp_s_pub);
        assert_eq!(
            init_tx.remote_static_fingerprint(),
            v.keys.responder_fingerprint
        );
        assert_eq!(resp_tx.remote_static_public_key(), init_s_pub);

        let ct_i2r = init_tx
            .encrypt(unhex(&v.xx.transport_init_to_resp_plain_hex))
            .unwrap();
        assert_eq!(ct_i2r, unhex(&v.xx.transport_init_to_resp_cipher_hex));
        assert_eq!(
            resp_tx.decrypt(ct_i2r).unwrap(),
            unhex(&v.xx.transport_init_to_resp_plain_hex)
        );

        let ct_r2i = resp_tx
            .encrypt(unhex(&v.xx.transport_resp_to_init_plain_hex))
            .unwrap();
        assert_eq!(ct_r2i, unhex(&v.xx.transport_resp_to_init_cipher_hex));
        assert_eq!(
            init_tx.decrypt(ct_r2i).unwrap(),
            unhex(&v.xx.transport_resp_to_init_plain_hex)
        );
        assert_eq!(init_tx.send_nonce().unwrap(), 1);
        assert_eq!(init_tx.recv_nonce().unwrap(), 1);
    }

    #[test]
    fn ffi_noise_ik_matches_golden_vectors_byte_for_byte() {
        let v = load_golden_vectors();
        let prologue = unhex(&v.prologue_hex);
        let init_s_priv = unhex(&v.keys.initiator_static_private_hex);
        let init_s_pub = unhex(&v.keys.initiator_static_public_hex);
        let resp_s_priv = unhex(&v.keys.responder_static_private_hex);
        let resp_s_pub = unhex(&v.keys.responder_static_public_hex);
        let init_e_priv = unhex(&v.keys.initiator_ephemeral_private_hex);
        let resp_e_priv = unhex(&v.keys.responder_ephemeral_private_hex);

        let initiator = FfiNoiseHandshake::new_with_ephemeral(
            NoisePattern::IK,
            NoiseRole::Initiator,
            &init_s_priv,
            Some(&resp_s_pub),
            Some(&prologue),
            move || X25519KeyPair::from_private_key(&init_e_priv).unwrap(),
        )
        .unwrap();
        let responder = FfiNoiseHandshake::new_with_ephemeral(
            NoisePattern::IK,
            NoiseRole::Responder,
            &resp_s_priv,
            None,
            Some(&prologue),
            move || X25519KeyPair::from_private_key(&resp_e_priv).unwrap(),
        )
        .unwrap();

        let msg1 = initiator.write_message(unhex(&v.ik.payload1_hex)).unwrap();
        assert_eq!(msg1, unhex(&v.ik.msg1_hex));
        let p1 = responder.read_message(msg1).unwrap();
        assert_eq!(p1, unhex(&v.ik.payload1_hex));
        assert_eq!(
            responder.remote_static_public_key(),
            Some(init_s_pub.clone())
        );

        let msg2 = responder.write_message(unhex(&v.ik.payload2_hex)).unwrap();
        assert_eq!(msg2, unhex(&v.ik.msg2_hex));
        assert!(responder.is_finished());
        let p2 = initiator.read_message(msg2).unwrap();
        assert_eq!(p2, unhex(&v.ik.payload2_hex));
        assert!(initiator.is_finished());

        let init_tx = initiator.finish_transport().unwrap();
        let resp_tx = responder.finish_transport().unwrap();
        assert_eq!(init_tx.handshake_hash(), unhex(&v.ik.handshake_hash_hex));
        assert_eq!(resp_tx.handshake_hash(), unhex(&v.ik.handshake_hash_hex));
        assert_eq!(init_tx.sas_code(), v.ik.sas_code);
        assert_eq!(resp_tx.sas_code(), v.ik.sas_code);
        assert_eq!(init_tx.remote_static_public_key(), resp_s_pub);
        assert_eq!(resp_tx.remote_static_public_key(), init_s_pub);

        let ct_i2r = init_tx
            .encrypt(unhex(&v.ik.transport_init_to_resp_plain_hex))
            .unwrap();
        assert_eq!(ct_i2r, unhex(&v.ik.transport_init_to_resp_cipher_hex));
        assert_eq!(
            resp_tx.decrypt(ct_i2r).unwrap(),
            unhex(&v.ik.transport_init_to_resp_plain_hex)
        );

        let ct_r2i = resp_tx
            .encrypt(unhex(&v.ik.transport_resp_to_init_plain_hex))
            .unwrap();
        assert_eq!(ct_r2i, unhex(&v.ik.transport_resp_to_init_cipher_hex));
        assert_eq!(
            init_tx.decrypt(ct_r2i).unwrap(),
            unhex(&v.ik.transport_resp_to_init_plain_hex)
        );
    }
}
