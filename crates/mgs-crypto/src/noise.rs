//! Noise Protocol Framework (Revision 34) implementation for Mangosteen Mobile E2EE:
//! - `Noise_XX_25519_AESGCM_SHA256`: initial QR pairing with mutual static key exchange + 6-digit SAS
//! - `Noise_IK_25519_AESGCM_SHA256`: 1-RTT mutually authenticated reconnect using pinned static public keys
//!
//! Matches `src/core/noise_e2ee.ts` and `apps/ios/Packages/MangosteenCrypto/Sources/MangosteenCrypto/NoiseE2EE.swift`
//! byte-for-byte using X25519 + AES-256-GCM + SHA-256 + HKDF-SHA256.

use std::fmt;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use rand::RngCore;
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use x25519_dalek::{X25519_BASEPOINT_BYTES, x25519};
use zeroize::Zeroizing;

use crate::error::{CryptoError, CryptoResult};

pub const NOISE_PROTOCOL_XX: &str = "Noise_XX_25519_AESGCM_SHA256";
pub const NOISE_PROTOCOL_IK: &str = "Noise_IK_25519_AESGCM_SHA256";
pub const MANGOSTEEN_NOISE_PROLOGUE: &[u8] = b"mangosteen-mobile-e2ee/v1";
pub const MANGOSTEEN_SAS_INFO: &[u8] = b"mangosteen-sas-v1";

pub const NOISE_DHLEN: usize = 32;
pub const NOISE_HASHLEN: usize = 32;
pub const NOISE_TAGLEN: usize = 16;
pub const NOISE_MAX_MESSAGE_BYTES: usize = 65_535;
pub const NOISE_MAX_PLAINTEXT_BYTES: usize = NOISE_MAX_MESSAGE_BYTES - NOISE_TAGLEN;

const MAX_NONCE: u64 = u64::MAX;

type HmacSha256 = Hmac<Sha256>;

/// Supported Noise handshake patterns.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum NoisePattern {
    #[serde(rename = "XX")]
    XX,
    #[serde(rename = "IK")]
    IK,
}

/// Role in a Noise handshake.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NoiseRole {
    Initiator,
    Responder,
}

/// Raw 32-byte X25519 key pair. Private key bytes are zeroized on drop and redacted from `Debug`.
#[derive(Clone)]
pub struct X25519KeyPair {
    private_key: Zeroizing<[u8; NOISE_DHLEN]>,
    public_key: [u8; NOISE_DHLEN],
}

impl fmt::Debug for X25519KeyPair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("X25519KeyPair")
            .field("private_key", &"[REDACTED]")
            .field("public_key", &hex::encode(self.public_key))
            .finish()
    }
}

impl PartialEq for X25519KeyPair {
    fn eq(&self, other: &Self) -> bool {
        let priv_eq: bool = self.private_key.ct_eq(&*other.private_key).into();
        let pub_eq: bool = self.public_key.ct_eq(&other.public_key).into();
        priv_eq && pub_eq
    }
}

impl Eq for X25519KeyPair {}

impl X25519KeyPair {
    /// Generates a fresh random 32-byte X25519 key pair using `OsRng`.
    pub fn generate() -> Self {
        let mut raw_private = Zeroizing::new([0u8; NOISE_DHLEN]);
        OsRng.fill_bytes(&mut *raw_private);
        let public_key = x25519(*raw_private, X25519_BASEPOINT_BYTES);
        Self {
            private_key: raw_private,
            public_key,
        }
    }

    /// Reconstructs an X25519 key pair from a raw 32-byte private key scalar.
    pub fn from_private_key(raw_private: &[u8]) -> CryptoResult<Self> {
        let priv_arr = slice_to_32(raw_private, "X25519 private key must be 32 bytes")?;
        let public_key = x25519(priv_arr, X25519_BASEPOINT_BYTES);
        Ok(Self {
            private_key: Zeroizing::new(priv_arr),
            public_key,
        })
    }

    /// Constructs a key pair from raw private and public key slices after validating both lengths
    /// and verifying that the public key matches the private key.
    pub fn from_parts(raw_private: &[u8], raw_public: &[u8]) -> CryptoResult<Self> {
        let priv_arr = slice_to_32(raw_private, "X25519 private key must be 32 bytes")?;
        let pub_arr = slice_to_32(raw_public, "X25519 public key must be 32 bytes")?;
        let derived = x25519(priv_arr, X25519_BASEPOINT_BYTES);
        if !bool::from(derived.ct_eq(&pub_arr)) {
            return Err(CryptoError::InvalidInput(
                "X25519 public key does not match private key".into(),
            ));
        }
        Ok(Self {
            private_key: Zeroizing::new(priv_arr),
            public_key: pub_arr,
        })
    }

    /// Raw 32-byte X25519 private key bytes.
    pub fn private_key(&self) -> &[u8; NOISE_DHLEN] {
        &self.private_key
    }

    /// Raw 32-byte X25519 public key bytes.
    pub fn public_key(&self) -> &[u8; NOISE_DHLEN] {
        &self.public_key
    }
}

fn slice_to_32(bytes: &[u8], err_msg: &str) -> CryptoResult<[u8; 32]> {
    if bytes.len() != 32 {
        return Err(CryptoError::InvalidInput(err_msg.into()));
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(bytes);
    Ok(out)
}

/// Derives the raw 32-byte X25519 public key from a raw 32-byte private key.
pub fn x25519_public_key_from_private(raw_private: &[u8]) -> CryptoResult<[u8; NOISE_DHLEN]> {
    let priv_arr = slice_to_32(raw_private, "X25519 private key must be 32 bytes")?;
    Ok(x25519(priv_arr, X25519_BASEPOINT_BYTES))
}

/// Generates a fresh raw 32-byte X25519 key pair.
pub fn generate_x25519_key_pair() -> X25519KeyPair {
    X25519KeyPair::generate()
}

/// Reconstructs an X25519 key pair from a raw 32-byte private key.
pub fn x25519_key_pair_from_private(raw_private: &[u8]) -> CryptoResult<X25519KeyPair> {
    X25519KeyPair::from_private_key(raw_private)
}

/// Computes the X25519 Diffie-Hellman shared secret and rejects low-order all-zero outputs.
pub fn x25519_dh(
    private_key: &[u8],
    public_key: &[u8],
) -> CryptoResult<Zeroizing<[u8; NOISE_DHLEN]>> {
    let priv_arr = slice_to_32(private_key, "X25519 private key must be 32 bytes")?;
    let pub_arr = slice_to_32(public_key, "X25519 public key must be 32 bytes")?;
    let secret = Zeroizing::new(x25519(priv_arr, pub_arr));
    let is_zero: bool = secret.ct_eq(&[0u8; NOISE_DHLEN]).into();
    if is_zero {
        return Err(CryptoError::Forbidden(
            "detected weak all-zero X25519 shared secret".into(),
        ));
    }
    Ok(secret)
}

/// Computes SHA-256 digest of `data`.
pub fn sha256(data: &[u8]) -> [u8; NOISE_HASHLEN] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize().into()
}

/// Computes HMAC-SHA256 of `data` under `key`.
pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; NOISE_HASHLEN] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key)
        .expect("HMAC-SHA256 accepts keys of arbitrary length");
    mac.update(data);
    mac.finalize().into_bytes().into()
}

/// Noise Protocol Revision 34 Section 4.3 HKDF-2 using HMAC-SHA256.
pub fn noise_hkdf2(
    chaining_key: &[u8],
    input_key_material: &[u8],
) -> (
    Zeroizing<[u8; NOISE_HASHLEN]>,
    Zeroizing<[u8; NOISE_HASHLEN]>,
) {
    let temp_key = Zeroizing::new(hmac_sha256(chaining_key, input_key_material));
    let out1 = Zeroizing::new(hmac_sha256(&*temp_key, &[0x01]));
    let mut second_input = Zeroizing::new([0u8; NOISE_HASHLEN + 1]);
    second_input[..NOISE_HASHLEN].copy_from_slice(&*out1);
    second_input[NOISE_HASHLEN] = 0x02;
    let out2 = Zeroizing::new(hmac_sha256(&*temp_key, &*second_input));
    (out1, out2)
}

fn encode_aes_gcm_nonce(nonce: u64) -> [u8; 12] {
    let mut buf = [0u8; 12];
    buf[4..12].copy_from_slice(&nonce.to_be_bytes());
    buf
}

/// Noise AESGCM CipherState (32-bit zero prefix + 64-bit big-endian nonce).
pub struct NoiseCipherState {
    key: Option<Zeroizing<[u8; 32]>>,
    nonce: u64,
}

impl fmt::Debug for NoiseCipherState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NoiseCipherState")
            .field("has_key", &self.key.is_some())
            .field("nonce", &self.nonce)
            .finish()
    }
}

impl NoiseCipherState {
    /// Creates a new `NoiseCipherState`, optionally initialized with a 32-byte AES-256 key.
    pub fn new(key: Option<&[u8]>) -> CryptoResult<Self> {
        let mut state = Self {
            key: None,
            nonce: 0,
        };
        if let Some(k) = key {
            state.initialize_key(Some(k))?;
        }
        Ok(state)
    }

    /// Initializes or clears the 32-byte AES-256-GCM key and resets the nonce to 0.
    pub fn initialize_key(&mut self, key: Option<&[u8]>) -> CryptoResult<()> {
        match key {
            None => {
                self.key = None;
                self.nonce = 0;
                Ok(())
            }
            Some(k) => {
                let arr = slice_to_32(k, "AES-256-GCM key must be 32 bytes")?;
                self.key = Some(Zeroizing::new(arr));
                self.nonce = 0;
                Ok(())
            }
        }
    }

    pub fn has_key(&self) -> bool {
        self.key.is_some()
    }

    pub fn nonce(&self) -> u64 {
        self.nonce
    }

    /// Encrypts `plaintext` with associated data `ad` (returning ciphertext || 16-byte tag),
    /// or returns a copy of `plaintext` unchanged if no key has been set.
    pub fn encrypt_with_ad(&mut self, ad: &[u8], plaintext: &[u8]) -> CryptoResult<Vec<u8>> {
        let Some(ref key) = self.key else {
            return Ok(plaintext.to_vec());
        };
        if self.nonce == MAX_NONCE {
            return Err(CryptoError::ExecutionFailed(
                "Noise transport nonce overflow; session must be re-established".into(),
            ));
        }
        let iv = encode_aes_gcm_nonce(self.nonce);
        let cipher = Aes256Gcm::new_from_slice(&**key)
            .map_err(|_| CryptoError::ExecutionFailed("failed to initialize AES-256-GCM".into()))?;
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&iv),
                Payload {
                    msg: plaintext,
                    aad: ad,
                },
            )
            .map_err(|_| CryptoError::ExecutionFailed("AES-256-GCM encryption failed".into()))?;
        self.nonce += 1;
        Ok(ct)
    }

    /// Decrypts `ciphertext` (ciphertext || 16-byte tag) with associated data `ad`,
    /// or returns a copy of `ciphertext` unchanged if no key has been set.
    /// Does not advance the nonce on authentication failure.
    pub fn decrypt_with_ad(&mut self, ad: &[u8], ciphertext: &[u8]) -> CryptoResult<Vec<u8>> {
        let Some(ref key) = self.key else {
            return Ok(ciphertext.to_vec());
        };
        if self.nonce == MAX_NONCE {
            return Err(CryptoError::ExecutionFailed(
                "Noise transport nonce overflow; session must be re-established".into(),
            ));
        }
        if ciphertext.len() < NOISE_TAGLEN {
            return Err(CryptoError::Forbidden(
                "ciphertext too short to contain authentication tag".into(),
            ));
        }
        let iv = encode_aes_gcm_nonce(self.nonce);
        let cipher = Aes256Gcm::new_from_slice(&**key)
            .map_err(|_| CryptoError::ExecutionFailed("failed to initialize AES-256-GCM".into()))?;
        let pt = cipher
            .decrypt(
                Nonce::from_slice(&iv),
                Payload {
                    msg: ciphertext,
                    aad: ad,
                },
            )
            .map_err(|_| {
                CryptoError::Forbidden(
                    "Noise ciphertext authentication failed (key mismatch, tampered data, or out-of-order message)"
                        .into(),
                )
            })?;
        self.nonce += 1;
        Ok(pt)
    }
}

struct NoiseSymmetricState {
    cipher: NoiseCipherState,
    ck: Zeroizing<[u8; NOISE_HASHLEN]>,
    h: [u8; NOISE_HASHLEN],
}

impl NoiseSymmetricState {
    fn new(protocol_name: &str) -> Self {
        let name_bytes = protocol_name.as_bytes();
        let h = if name_bytes.len() <= NOISE_HASHLEN {
            let mut padded = [0u8; NOISE_HASHLEN];
            padded[..name_bytes.len()].copy_from_slice(name_bytes);
            padded
        } else {
            sha256(name_bytes)
        };
        Self {
            cipher: NoiseCipherState {
                key: None,
                nonce: 0,
            },
            ck: Zeroizing::new(h),
            h,
        }
    }

    fn mix_key(&mut self, ikm: &[u8]) -> CryptoResult<()> {
        let (next_ck, temp_k) = noise_hkdf2(&*self.ck, ikm);
        self.ck = next_ck;
        self.cipher.initialize_key(Some(&*temp_k))
    }

    fn mix_hash(&mut self, data: &[u8]) {
        let mut hasher = Sha256::new();
        hasher.update(self.h);
        hasher.update(data);
        self.h = hasher.finalize().into();
    }

    fn encrypt_and_hash(&mut self, plaintext: &[u8]) -> CryptoResult<Vec<u8>> {
        let ct = self.cipher.encrypt_with_ad(&self.h, plaintext)?;
        self.mix_hash(&ct);
        Ok(ct)
    }

    fn decrypt_and_hash(&mut self, ciphertext: &[u8]) -> CryptoResult<Vec<u8>> {
        let pt = self.cipher.decrypt_with_ad(&self.h, ciphertext)?;
        self.mix_hash(ciphertext);
        Ok(pt)
    }

    fn has_key(&self) -> bool {
        self.cipher.has_key()
    }

    fn handshake_hash(&self) -> [u8; NOISE_HASHLEN] {
        self.h
    }

    fn split(&self) -> CryptoResult<(NoiseCipherState, NoiseCipherState)> {
        let (k1, k2) = noise_hkdf2(&*self.ck, &[]);
        Ok((
            NoiseCipherState::new(Some(&*k1))?,
            NoiseCipherState::new(Some(&*k2))?,
        ))
    }
}

/// Post-handshake bidirectional Noise transport cipher pair.
#[derive(Debug)]
pub struct NoiseTransport {
    handshake_hash: [u8; NOISE_HASHLEN],
    remote_static_public_key: [u8; NOISE_DHLEN],
    send_cipher: NoiseCipherState,
    recv_cipher: NoiseCipherState,
}

impl NoiseTransport {
    /// Final 32-byte Noise handshake hash (`h`).
    pub fn handshake_hash(&self) -> &[u8; NOISE_HASHLEN] {
        &self.handshake_hash
    }

    /// Authenticated 32-byte X25519 static public key of the remote peer.
    pub fn remote_static_public_key(&self) -> &[u8; NOISE_DHLEN] {
        &self.remote_static_public_key
    }

    /// Current outbound transport nonce.
    pub fn send_nonce(&self) -> u64 {
        self.send_cipher.nonce()
    }

    /// Current inbound transport nonce.
    pub fn recv_nonce(&self) -> u64 {
        self.recv_cipher.nonce()
    }

    /// Encrypts a single Noise transport message (`<= 65,519` plaintext bytes).
    pub fn encrypt(&mut self, plaintext: &[u8]) -> CryptoResult<Vec<u8>> {
        if plaintext.len() > NOISE_MAX_PLAINTEXT_BYTES {
            return Err(CryptoError::PayloadTooLarge(format!(
                "Noise transport message exceeds maximum plaintext size ({NOISE_MAX_PLAINTEXT_BYTES} bytes)"
            )));
        }
        self.send_cipher.encrypt_with_ad(&[], plaintext)
    }

    /// Decrypts a single Noise transport message (`<= 65,535` ciphertext bytes).
    pub fn decrypt(&mut self, ciphertext: &[u8]) -> CryptoResult<Vec<u8>> {
        if ciphertext.len() > NOISE_MAX_MESSAGE_BYTES {
            return Err(CryptoError::PayloadTooLarge(format!(
                "Noise ciphertext message exceeds maximum size ({NOISE_MAX_MESSAGE_BYTES} bytes)"
            )));
        }
        self.recv_cipher.decrypt_with_ad(&[], ciphertext)
    }

    /// Derives the 6-digit SAS verification code from the final handshake hash.
    pub fn sas_code(&self) -> String {
        derive_sas_code(&self.handshake_hash).expect("handshake_hash is always 32 bytes")
    }
}

/// Derives a deterministic 6-digit SAS code (e.g. `"582913"`) from a 32-byte Noise handshake hash.
pub fn derive_sas_code(handshake_hash: &[u8]) -> CryptoResult<String> {
    if handshake_hash.len() != NOISE_HASHLEN {
        return Err(CryptoError::InvalidInput(
            "handshakeHash must be 32 bytes".into(),
        ));
    }
    let mac = hmac_sha256(handshake_hash, MANGOSTEEN_SAS_INFO);
    let value = u32::from_be_bytes([mac[0], mac[1], mac[2], mac[3]]) % 1_000_000;
    Ok(format!("{value:06}"))
}

/// Formats a 6-digit SAS code as `"582 913"` for visual comparison across devices.
pub fn format_sas_code(code: &str) -> String {
    let digits: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() != 6 {
        return code.to_string();
    }
    format!("{} {}", &digits[..3], &digits[3..])
}

/// Derives a short middle-dot-separated hex fingerprint for a static public key
/// (e.g. `"3D8A · 6F09 · 92A1 · E5B2"`).
pub fn format_public_key_fingerprint(public_key: &[u8]) -> String {
    let digest = sha256(public_key);
    let hex_str = hex::encode_upper(&digest[..8]);
    format!(
        "{} · {} · {} · {}",
        &hex_str[0..4],
        &hex_str[4..8],
        &hex_str[8..12],
        &hex_str[12..16]
    )
}

/// Configuration options for constructing a [`NoiseHandshake`].
pub struct NoiseHandshakeOptions {
    pub pattern: NoisePattern,
    pub role: NoiseRole,
    pub local_static: X25519KeyPair,
    /// Required for `IK` initiator (the known 32-byte responder static public key).
    pub remote_static_public_key: Option<Vec<u8>>,
    /// Defaults to [`MANGOSTEEN_NOISE_PROLOGUE`].
    pub prologue: Option<Vec<u8>>,
    /// Deterministic ephemeral keypair generator hook for cross-platform test vectors ONLY.
    pub generate_ephemeral: Option<Box<dyn FnMut() -> X25519KeyPair + Send>>,
}

impl NoiseHandshakeOptions {
    pub fn new(pattern: NoisePattern, role: NoiseRole, local_static: X25519KeyPair) -> Self {
        Self {
            pattern,
            role,
            local_static,
            remote_static_public_key: None,
            prologue: None,
            generate_ephemeral: None,
        }
    }

    pub fn with_remote_static(mut self, remote_static: impl Into<Vec<u8>>) -> Self {
        self.remote_static_public_key = Some(remote_static.into());
        self
    }

    pub fn with_prologue(mut self, prologue: impl Into<Vec<u8>>) -> Self {
        self.prologue = Some(prologue.into());
        self
    }

    pub fn with_ephemeral_generator<F>(mut self, generator: F) -> Self
    where
        F: FnMut() -> X25519KeyPair + Send + 'static,
    {
        self.generate_ephemeral = Some(Box::new(generator));
        self
    }
}

#[derive(Clone, Copy)]
enum HandshakeToken {
    E,
    S,
    Ee,
    Es,
    Se,
    Ss,
}

const XX_MESSAGES: &[&[HandshakeToken]] = &[
    &[HandshakeToken::E],
    &[
        HandshakeToken::E,
        HandshakeToken::Ee,
        HandshakeToken::S,
        HandshakeToken::Es,
    ],
    &[HandshakeToken::S, HandshakeToken::Se],
];

const IK_MESSAGES: &[&[HandshakeToken]] = &[
    &[
        HandshakeToken::E,
        HandshakeToken::Es,
        HandshakeToken::S,
        HandshakeToken::Ss,
    ],
    &[HandshakeToken::E, HandshakeToken::Ee, HandshakeToken::Se],
];

/// Output of [`NoiseHandshake::write_message`].
#[derive(Debug)]
pub struct NoiseWriteResult {
    pub message: Vec<u8>,
    pub transport: Option<NoiseTransport>,
}

/// Output of [`NoiseHandshake::read_message`].
#[derive(Debug)]
pub struct NoiseReadResult {
    pub payload: Vec<u8>,
    pub transport: Option<NoiseTransport>,
}

/// Stateful Noise handshake machine implementing `Noise_XX_25519_AESGCM_SHA256` and
/// `Noise_IK_25519_AESGCM_SHA256`.
pub struct NoiseHandshake {
    pattern: NoisePattern,
    role: NoiseRole,
    symmetric: NoiseSymmetricState,
    s: X25519KeyPair,
    e: Option<X25519KeyPair>,
    rs: Option<[u8; NOISE_DHLEN]>,
    re: Option<[u8; NOISE_DHLEN]>,
    generate_ephemeral: Box<dyn FnMut() -> X25519KeyPair + Send>,
    step_index: usize,
    completed: bool,
}

impl fmt::Debug for NoiseHandshake {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NoiseHandshake")
            .field("pattern", &self.pattern)
            .field("role", &self.role)
            .field("step_index", &self.step_index)
            .field("completed", &self.completed)
            .finish()
    }
}

impl NoiseHandshake {
    pub fn new(options: NoiseHandshakeOptions) -> CryptoResult<Self> {
        let protocol_name = match options.pattern {
            NoisePattern::XX => NOISE_PROTOCOL_XX,
            NoisePattern::IK => NOISE_PROTOCOL_IK,
        };
        let mut symmetric = NoiseSymmetricState::new(protocol_name);
        let prologue = options
            .prologue
            .as_deref()
            .unwrap_or(MANGOSTEEN_NOISE_PROLOGUE);
        symmetric.mix_hash(prologue);

        let mut rs = None;
        if options.pattern == NoisePattern::IK {
            if options.role == NoiseRole::Initiator {
                let raw_rs = options.remote_static_public_key.as_deref().ok_or_else(|| {
                    CryptoError::InvalidInput(
                        "Noise_IK initiator requires a 32-byte responder static public key".into(),
                    )
                })?;
                let rs_arr = slice_to_32(
                    raw_rs,
                    "Noise_IK initiator requires a 32-byte responder static public key",
                )?;
                symmetric.mix_hash(&rs_arr);
                rs = Some(rs_arr);
            } else {
                symmetric.mix_hash(options.local_static.public_key());
            }
        }

        let generate_ephemeral: Box<dyn FnMut() -> X25519KeyPair + Send> = options
            .generate_ephemeral
            .unwrap_or_else(|| Box::new(X25519KeyPair::generate));

        Ok(Self {
            pattern: options.pattern,
            role: options.role,
            symmetric,
            s: options.local_static,
            e: None,
            rs,
            re: None,
            generate_ephemeral,
            step_index: 0,
            completed: false,
        })
    }

    pub fn pattern(&self) -> NoisePattern {
        self.pattern
    }

    pub fn role(&self) -> NoiseRole {
        self.role
    }

    pub fn is_complete(&self) -> bool {
        self.completed
    }

    pub fn remote_static_public_key(&self) -> Option<&[u8; NOISE_DHLEN]> {
        self.rs.as_ref()
    }

    fn pattern_messages(&self) -> &'static [&'static [HandshakeToken]] {
        match self.pattern {
            NoisePattern::XX => XX_MESSAGES,
            NoisePattern::IK => IK_MESSAGES,
        }
    }

    fn expect_turn(&self, is_write: bool) -> CryptoResult<&'static [HandshakeToken]> {
        let messages = self.pattern_messages();
        if self.step_index >= messages.len() {
            return Err(CryptoError::InvalidTransition(
                "Noise handshake has already completed".into(),
            ));
        }
        let initiator_sends = self.step_index.is_multiple_of(2);
        let is_my_write = match self.role {
            NoiseRole::Initiator => initiator_sends,
            NoiseRole::Responder => !initiator_sends,
        };
        if is_write != is_my_write {
            let action = if is_write { "write" } else { "read" };
            return Err(CryptoError::InvalidTransition(format!(
                "Noise handshake step {} does not permit {action}",
                self.step_index
            )));
        }
        Ok(messages[self.step_index])
    }

    fn maybe_finalize(&mut self) -> CryptoResult<Option<NoiseTransport>> {
        let messages = self.pattern_messages();
        if self.step_index < messages.len() {
            return Ok(None);
        }
        let rs = self.rs.ok_or_else(|| {
            CryptoError::ExecutionFailed(
                "Noise handshake completed without remote static public key".into(),
            )
        })?;
        let (c1, c2) = self.symmetric.split()?;
        let (send_cipher, recv_cipher) = match self.role {
            NoiseRole::Initiator => (c1, c2),
            NoiseRole::Responder => (c2, c1),
        };
        self.completed = true;
        Ok(Some(NoiseTransport {
            send_cipher,
            recv_cipher,
            handshake_hash: self.symmetric.handshake_hash(),
            remote_static_public_key: rs,
        }))
    }

    fn mix_dh_token(&mut self, token: HandshakeToken) -> CryptoResult<()> {
        match token {
            HandshakeToken::Ee => {
                let e = self.e.as_ref().ok_or_else(|| {
                    CryptoError::InvalidTransition("missing local ephemeral key for ee".into())
                })?;
                let re = self.re.as_ref().ok_or_else(|| {
                    CryptoError::InvalidTransition("missing remote ephemeral key for ee".into())
                })?;
                let shared = x25519_dh(e.private_key(), re)?;
                self.symmetric.mix_key(&*shared)
            }
            HandshakeToken::Es => match self.role {
                NoiseRole::Initiator => {
                    let e = self.e.as_ref().ok_or_else(|| {
                        CryptoError::InvalidTransition("missing local ephemeral key for es".into())
                    })?;
                    let rs = self.rs.as_ref().ok_or_else(|| {
                        CryptoError::InvalidTransition("missing remote static key for es".into())
                    })?;
                    let shared = x25519_dh(e.private_key(), rs)?;
                    self.symmetric.mix_key(&*shared)
                }
                NoiseRole::Responder => {
                    let re = self.re.as_ref().ok_or_else(|| {
                        CryptoError::InvalidTransition("missing remote ephemeral key for es".into())
                    })?;
                    let shared = x25519_dh(self.s.private_key(), re)?;
                    self.symmetric.mix_key(&*shared)
                }
            },
            HandshakeToken::Se => match self.role {
                NoiseRole::Initiator => {
                    let re = self.re.as_ref().ok_or_else(|| {
                        CryptoError::InvalidTransition("missing remote ephemeral key for se".into())
                    })?;
                    let shared = x25519_dh(self.s.private_key(), re)?;
                    self.symmetric.mix_key(&*shared)
                }
                NoiseRole::Responder => {
                    let e = self.e.as_ref().ok_or_else(|| {
                        CryptoError::InvalidTransition("missing local ephemeral key for se".into())
                    })?;
                    let rs = self.rs.as_ref().ok_or_else(|| {
                        CryptoError::InvalidTransition("missing remote static key for se".into())
                    })?;
                    let shared = x25519_dh(e.private_key(), rs)?;
                    self.symmetric.mix_key(&*shared)
                }
            },
            HandshakeToken::Ss => {
                let rs = self.rs.as_ref().ok_or_else(|| {
                    CryptoError::InvalidTransition("missing remote static key for ss".into())
                })?;
                let shared = x25519_dh(self.s.private_key(), rs)?;
                self.symmetric.mix_key(&*shared)
            }
            HandshakeToken::E | HandshakeToken::S => unreachable!(),
        }
    }

    /// Writes the next handshake message carrying optional `payload`.
    pub fn write_message(&mut self, payload: &[u8]) -> CryptoResult<NoiseWriteResult> {
        let tokens = self.expect_turn(true)?;
        let mut out = Vec::with_capacity(NOISE_DHLEN * 2 + NOISE_TAGLEN * 2 + payload.len());

        for &token in tokens {
            match token {
                HandshakeToken::E => {
                    let eph = (self.generate_ephemeral)();
                    out.extend_from_slice(eph.public_key());
                    self.symmetric.mix_hash(eph.public_key());
                    self.e = Some(eph);
                }
                HandshakeToken::S => {
                    let enc_static = self.symmetric.encrypt_and_hash(self.s.public_key())?;
                    out.extend_from_slice(&enc_static);
                }
                HandshakeToken::Ee
                | HandshakeToken::Es
                | HandshakeToken::Se
                | HandshakeToken::Ss => {
                    self.mix_dh_token(token)?;
                }
            }
        }

        let enc_payload = self.symmetric.encrypt_and_hash(payload)?;
        out.extend_from_slice(&enc_payload);

        if out.len() > NOISE_MAX_MESSAGE_BYTES {
            return Err(CryptoError::PayloadTooLarge(
                "Noise handshake message exceeds 65535-byte limit".into(),
            ));
        }

        self.step_index += 1;
        let transport = self.maybe_finalize()?;
        Ok(NoiseWriteResult {
            message: out,
            transport,
        })
    }

    /// Reads and verifies the next handshake message from the remote peer.
    pub fn read_message(&mut self, message: &[u8]) -> CryptoResult<NoiseReadResult> {
        let tokens = self.expect_turn(false)?;
        if message.len() > NOISE_MAX_MESSAGE_BYTES {
            return Err(CryptoError::PayloadTooLarge(
                "Noise handshake message exceeds 65535-byte limit".into(),
            ));
        }

        let mut offset = 0usize;
        for &token in tokens {
            match token {
                HandshakeToken::E => {
                    if offset + NOISE_DHLEN > message.len() {
                        return Err(CryptoError::Forbidden(
                            "truncated Noise handshake message (missing e)".into(),
                        ));
                    }
                    let mut re = [0u8; NOISE_DHLEN];
                    re.copy_from_slice(&message[offset..offset + NOISE_DHLEN]);
                    offset += NOISE_DHLEN;
                    self.symmetric.mix_hash(&re);
                    self.re = Some(re);
                }
                HandshakeToken::S => {
                    let len = if self.symmetric.has_key() {
                        NOISE_DHLEN + NOISE_TAGLEN
                    } else {
                        NOISE_DHLEN
                    };
                    if offset + len > message.len() {
                        return Err(CryptoError::Forbidden(
                            "truncated Noise handshake message (missing s)".into(),
                        ));
                    }
                    let enc_static = &message[offset..offset + len];
                    offset += len;
                    let decrypted = self.symmetric.decrypt_and_hash(enc_static)?;
                    if decrypted.len() != NOISE_DHLEN {
                        return Err(CryptoError::Forbidden(
                            "decrypted remote static public key has invalid length".into(),
                        ));
                    }
                    let mut rs = [0u8; NOISE_DHLEN];
                    rs.copy_from_slice(&decrypted);
                    self.rs = Some(rs);
                }
                HandshakeToken::Ee
                | HandshakeToken::Es
                | HandshakeToken::Se
                | HandshakeToken::Ss => {
                    self.mix_dh_token(token)?;
                }
            }
        }

        let payload = self.symmetric.decrypt_and_hash(&message[offset..])?;
        self.step_index += 1;
        let transport = self.maybe_finalize()?;
        Ok(NoiseReadResult { payload, transport })
    }
}

/// Encodes raw bytes using unpadded URL-safe Base64 (`base64url`).
pub fn to_base64_url(data: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(data)
}

/// Decodes unpadded URL-safe Base64 (`base64url`), rejecting non-Base64URL characters.
pub fn from_base64_url(encoded: &str) -> CryptoResult<Vec<u8>> {
    let cleaned = encoded.trim();
    if cleaned.is_empty()
        || !cleaned
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(CryptoError::InvalidInput(
            "invalid Base64URL encoding".into(),
        ));
    }
    URL_SAFE_NO_PAD
        .decode(cleaned)
        .map_err(|_| CryptoError::InvalidInput("invalid Base64URL encoding".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cipher_state_unkeyed_passthrough_and_nonce_overflow() {
        let mut cs = NoiseCipherState::new(None).unwrap();
        assert!(!cs.has_key());
        assert_eq!(cs.nonce(), 0);
        assert_eq!(cs.encrypt_with_ad(b"ad", b"plain").unwrap(), b"plain");
        assert_eq!(cs.decrypt_with_ad(b"ad", b"plain").unwrap(), b"plain");
        assert_eq!(cs.nonce(), 0);

        cs.initialize_key(Some(&[0x11u8; 32])).unwrap();
        assert!(cs.has_key());
        cs.nonce = MAX_NONCE;
        assert_eq!(
            cs.encrypt_with_ad(b"", b"hi").unwrap_err().code(),
            "execution_failed"
        );
        assert_eq!(
            cs.decrypt_with_ad(b"", &[0u8; 32]).unwrap_err().code(),
            "execution_failed"
        );
    }

    #[test]
    fn symmetric_state_hashes_protocol_names_over_32_bytes() {
        let short = NoiseSymmetricState::new(NOISE_PROTOCOL_XX);
        assert_eq!(NOISE_PROTOCOL_XX.len(), 28);
        assert_eq!(&short.handshake_hash()[..28], NOISE_PROTOCOL_XX.as_bytes());
        assert_eq!(&short.handshake_hash()[28..], &[0u8; 4]);

        let long_name = "Noise_XX_25519_ChaChaPoly_BLAKE2b_ExtraLongName";
        assert!(long_name.len() > NOISE_HASHLEN);
        let long_state = NoiseSymmetricState::new(long_name);
        assert_eq!(long_state.handshake_hash(), sha256(long_name.as_bytes()));
    }

    #[test]
    fn keypair_debug_redacts_private_key() {
        let kp = X25519KeyPair::from_private_key(&[0xABu8; 32]).unwrap();
        let dbg = format!("{kp:?}");
        assert!(dbg.contains("[REDACTED]"));
        assert!(!dbg.contains("abababab"));
    }
}
