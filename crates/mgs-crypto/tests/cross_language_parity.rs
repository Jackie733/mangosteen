//! Cross-language golden vector parity and security tests proving 100% byte-for-byte
//! interoperability between Rust (`mgs-crypto`), TypeScript (`src/core/noise_e2ee.ts`,
//! `src/core/scrypt.ts`, `src/core/mobile_auth.ts`), and iOS Swift (`MangosteenCrypto`).

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use mgs_crypto::mobile_auth::{
    ApprovePairingOptions, ClaimPairingHandshake, CreatePairingInviteInput,
    MobileBarkCategoriesPatch, MobileBarkConfigInput, MobileClientPolicy, MobileClientPolicyPatch,
    MobileClientUpdatePatch, MobileConfigPatch, MobilePermissionKind, MobileProjectScope,
    PairingDecision, PairingInviteStatus, PairingInviteStore, PairingUriParams, PatchField,
    RegisterMobileClientInput, assert_mobile_client_authorized, build_pairing_uri,
    compute_relay_mailbox_id, compute_relay_mailbox_id_from_bytes, ensure_mobile_identity,
    find_paired_mobile_client_by_id, find_paired_mobile_client_by_public_key,
    list_paired_mobile_clients, mobile_clients_path, mobile_identity_path, normalize_mobile_policy,
    parse_pairing_uri, read_mobile_config, register_paired_mobile_client,
    revoke_paired_mobile_client, touch_mobile_client_last_seen, update_paired_mobile_client_policy,
    write_mobile_config,
};
use mgs_crypto::noise::{
    MANGOSTEEN_NOISE_PROLOGUE, NOISE_MAX_MESSAGE_BYTES, NOISE_MAX_PLAINTEXT_BYTES,
    NoiseCipherState, NoiseHandshake, NoiseHandshakeOptions, NoisePattern, NoiseRole,
    X25519KeyPair, derive_sas_code, format_public_key_fingerprint, format_sas_code,
    from_base64_url, generate_x25519_key_pair, to_base64_url, x25519_dh,
    x25519_key_pair_from_private,
};
use mgs_crypto::scrypt::{
    encode_scrypt_secret, encode_scrypt_secret_with_salt, verify_scrypt_secret,
};
use serde::Deserialize;
use tempfile::TempDir;

// ---------------------------------------------------------------------------
// Golden Noise vectors captured from Bun (`scripts/generate-noise-vectors.ts`)
// and shared identically with iOS Swift (`Fixtures/noise_vectors.json`).
// ---------------------------------------------------------------------------

const PROLOGUE_HEX: &str = "6d616e676f737465656e2d6d6f62696c652d653265652f7631";

const INIT_STATIC_PRIV_HEX: &str =
    "0101010101010101010101010101010101010101010101010101010101010101";
const INIT_STATIC_PUB_HEX: &str =
    "a4e09292b651c278b9772c569f5fa9bb13d906b46ab68c9df9dc2b4409f8a209";
const RESP_STATIC_PRIV_HEX: &str =
    "0202020202020202020202020202020202020202020202020202020202020202";
const RESP_STATIC_PUB_HEX: &str =
    "ce8d3ad1ccb633ec7b70c17814a5c76ecd029685050d344745ba05870e587d59";
const RESP_FINGERPRINT: &str = "CFA5 · 70C6 · 53BD · 212B";

const INIT_EPH_PRIV_HEX: &str = "0303030303030303030303030303030303030303030303030303030303030303";
const INIT_EPH_PUB_HEX: &str = "5dfedd3b6bd47f6fa28ee15d969d5bb0ea53774d488bdaf9df1c6e0124b3ef22";
const RESP_EPH_PRIV_HEX: &str = "0404040404040404040404040404040404040404040404040404040404040404";
const RESP_EPH_PUB_HEX: &str = "ac01b2209e86354fb853237b5de0f4fab13c7fcbf433a61c019369617fecf10b";

const XX_PAYLOAD1_HEX: &str = "706169722d696e6974";
const XX_MSG1_HEX: &str =
    "5dfedd3b6bd47f6fa28ee15d969d5bb0ea53774d488bdaf9df1c6e0124b3ef22706169722d696e6974";
const XX_PAYLOAD2_HEX: &str = "706169722d72657370";
const XX_MSG2_HEX: &str = "ac01b2209e86354fb853237b5de0f4fab13c7fcbf433a61c019369617fecf10bffcf3d9d7e44ddd1fc370c31ff19ac9b3d6f8d4020d927ab41dd396933d649b85fe7cdadca1cc72585c58c6588d08a7e965022c8fe464b927a6199826ba9ceda8780470a994d0194e9";
const XX_PAYLOAD3_HEX: &str = "706169722d66696e";
const XX_MSG3_HEX: &str = "83e4288f16618a236f39315c841e0cf02e8bc3b147052ab0a386bbdd54ed693eec0838ae95e351a1b5ef323122ddc6e3915b8f3ed880239f4e2d36427cb51ed3f894529d1d65c5c5";
const XX_HANDSHAKE_HASH_HEX: &str =
    "5b9fd4b2fb0dd8ce2c1599f9d56fb72c6607ea9e6b13f1a10d60b862ce7ece6e";
const XX_SAS_CODE: &str = "927676";
const XX_SAS_FORMATTED: &str = "927 676";

const XX_I2R_SEQ: &[(&str, &str)] = &[
    (
        "68656c6c6f2d66726f6d2d696f73",
        "a502aa21c357c2a181545815b8aaa610505c3bbf45d74104c4e639eb39ef",
    ),
    ("", "16f9fdaf5257ecc7cd41bf2749127678"),
    (
        "74686972642d6d6573736167652d776974682d757466382df09f9a80",
        "695e49c487b64ba28c092771a69bf955fb08342f26178a216fabe1055f189e2f5cdaaa6b1eeda973cccd1d72",
    ),
];

const XX_R2I_SEQ: &[(&str, &str)] = &[
    (
        "68656c6c6f2d66726f6d2d72756e74696d65",
        "7168692b29ee25a52e1f8eb174ddebae0846117b51ae1aa5b864dde69314374aa56f",
    ),
    (
        "7365636f6e642d72756e74696d652d6672616d65",
        "1fbeac704a21f7f2629c67ee2edd8d8601b51e7c76d0f5ca2dfe9e8b4f4c64ef970ccf2b",
    ),
    ("", "4c77a6d70e2575a16c5fee3f6afbf685"),
];

const IK_PAYLOAD1_HEX: &str = "696b2d68656c6c6f";
const IK_MSG1_HEX: &str = "5dfedd3b6bd47f6fa28ee15d969d5bb0ea53774d488bdaf9df1c6e0124b3ef2209a5444ba2d3c4b9d9f3472cb62f7f25ce1bf82ba40434e4226a0fbbd23172b2c311c7b223fc8ac0547df99389d5160d30803ae0b1064e94622c9c0dfda8d1e6c283cd29a039e5b0";
const IK_PAYLOAD2_HEX: &str = "696b2d61636b";
const IK_MSG2_HEX: &str = "ac01b2209e86354fb853237b5de0f4fab13c7fcbf433a61c019369617fecf10ba3b054e755afd9883b5a47f9c22d09c79de9a2c20b4d";
const IK_HANDSHAKE_HASH_HEX: &str =
    "9222f07283caabcae575c9a514b1eee66e23d850faaab9836372c942004e7772";
const IK_SAS_CODE: &str = "415547";

const IK_I2R_SEQ: &[(&str, &str)] = &[
    (
        "7270632d736e617073686f74",
        "65a022cfd144ce1aac2b9165a9ca77f1f6807b3d58619ebf538a6c66",
    ),
    (
        "7270632d73656e642d7475726e",
        "9a51be8ed79512168db0ff5c23298b127d166bfe0c64a0061533d3a31f",
    ),
    (
        "7270632d61636b",
        "0b5c30f7fef8a0e8556b5670fca72d08eefafed748a001",
    ),
];

const IK_R2I_SEQ: &[(&str, &str)] = &[
    (
        "6576656e742d7365712d31",
        "f848b46ed2af4de0036a9612a86dddf9f00008e2b0dfb39fc6c008",
    ),
    (
        "6576656e742d7365712d32",
        "bd3b2e8a9571d26a2c3acd154c6cf4a425d074a67b984dcbb113ab",
    ),
    (
        "6576656e742d7365712d33",
        "056e9c7048a3376b0870c3fe2dac6af8a919674842a0e99d5f9c8a",
    ),
];

fn from_hex(s: &str) -> Vec<u8> {
    hex::decode(s).expect("valid hex fixture")
}

#[test]
fn noise_xx_matches_ts_and_ios_golden_vectors_byte_for_byte() {
    assert_eq!(hex::encode(MANGOSTEEN_NOISE_PROLOGUE), PROLOGUE_HEX);

    let init_static = x25519_key_pair_from_private(&from_hex(INIT_STATIC_PRIV_HEX)).unwrap();
    let resp_static = x25519_key_pair_from_private(&from_hex(RESP_STATIC_PRIV_HEX)).unwrap();
    let init_eph = x25519_key_pair_from_private(&from_hex(INIT_EPH_PRIV_HEX)).unwrap();
    let resp_eph = x25519_key_pair_from_private(&from_hex(RESP_EPH_PRIV_HEX)).unwrap();

    assert_eq!(hex::encode(init_static.public_key()), INIT_STATIC_PUB_HEX);
    assert_eq!(hex::encode(resp_static.public_key()), RESP_STATIC_PUB_HEX);
    assert_eq!(hex::encode(init_eph.public_key()), INIT_EPH_PUB_HEX);
    assert_eq!(hex::encode(resp_eph.public_key()), RESP_EPH_PUB_HEX);
    assert_eq!(
        format_public_key_fingerprint(resp_static.public_key()),
        RESP_FINGERPRINT
    );

    let init_eph_clone = init_eph.clone();
    let resp_eph_clone = resp_eph.clone();

    let mut initiator = NoiseHandshake::new(
        NoiseHandshakeOptions::new(NoisePattern::XX, NoiseRole::Initiator, init_static.clone())
            .with_prologue(MANGOSTEEN_NOISE_PROLOGUE)
            .with_ephemeral_generator(move || init_eph_clone.clone()),
    )
    .unwrap();
    let mut responder = NoiseHandshake::new(
        NoiseHandshakeOptions::new(NoisePattern::XX, NoiseRole::Responder, resp_static.clone())
            .with_prologue(MANGOSTEEN_NOISE_PROLOGUE)
            .with_ephemeral_generator(move || resp_eph_clone.clone()),
    )
    .unwrap();

    // -> e
    let m1 = initiator.write_message(&from_hex(XX_PAYLOAD1_HEX)).unwrap();
    assert!(m1.transport.is_none());
    assert_eq!(hex::encode(&m1.message), XX_MSG1_HEX);
    let r1 = responder.read_message(&m1.message).unwrap();
    assert!(r1.transport.is_none());
    assert_eq!(hex::encode(&r1.payload), XX_PAYLOAD1_HEX);

    // <- e, ee, s, es
    let m2 = responder.write_message(&from_hex(XX_PAYLOAD2_HEX)).unwrap();
    assert!(m2.transport.is_none());
    assert_eq!(hex::encode(&m2.message), XX_MSG2_HEX);
    let r2 = initiator.read_message(&m2.message).unwrap();
    assert!(r2.transport.is_none());
    assert_eq!(hex::encode(&r2.payload), XX_PAYLOAD2_HEX);
    assert_eq!(
        initiator.remote_static_public_key(),
        Some(resp_static.public_key())
    );

    // -> s, se
    let m3 = initiator.write_message(&from_hex(XX_PAYLOAD3_HEX)).unwrap();
    assert_eq!(hex::encode(&m3.message), XX_MSG3_HEX);
    let mut client_tx = m3.transport.expect("initiator transport finalized");
    let r3 = responder.read_message(&m3.message).unwrap();
    assert_eq!(hex::encode(&r3.payload), XX_PAYLOAD3_HEX);
    let mut server_tx = r3.transport.expect("responder transport finalized");

    assert!(initiator.is_complete());
    assert!(responder.is_complete());
    assert_eq!(
        hex::encode(client_tx.handshake_hash()),
        XX_HANDSHAKE_HASH_HEX
    );
    assert_eq!(
        hex::encode(server_tx.handshake_hash()),
        XX_HANDSHAKE_HASH_HEX
    );
    assert_eq!(
        client_tx.remote_static_public_key(),
        resp_static.public_key()
    );
    assert_eq!(
        server_tx.remote_static_public_key(),
        init_static.public_key()
    );
    assert_eq!(client_tx.sas_code(), XX_SAS_CODE);
    assert_eq!(server_tx.sas_code(), XX_SAS_CODE);
    assert_eq!(format_sas_code(&client_tx.sas_code()), XX_SAS_FORMATTED);
    assert_eq!(
        derive_sas_code(client_tx.handshake_hash()).unwrap(),
        XX_SAS_CODE
    );

    // Multi-message initiator -> responder transport parity (nonces 0, 1, 2)
    for (idx, (plain_hex, expected_ct_hex)) in XX_I2R_SEQ.iter().enumerate() {
        assert_eq!(client_tx.send_nonce(), idx as u64);
        assert_eq!(server_tx.recv_nonce(), idx as u64);
        let pt = from_hex(plain_hex);
        let ct = client_tx.encrypt(&pt).unwrap();
        assert_eq!(hex::encode(&ct), *expected_ct_hex);
        let decrypted = server_tx.decrypt(&ct).unwrap();
        assert_eq!(decrypted, pt);
    }

    // Multi-message responder -> initiator transport parity (nonces 0, 1, 2)
    for (idx, (plain_hex, expected_ct_hex)) in XX_R2I_SEQ.iter().enumerate() {
        assert_eq!(server_tx.send_nonce(), idx as u64);
        assert_eq!(client_tx.recv_nonce(), idx as u64);
        let pt = from_hex(plain_hex);
        let ct = server_tx.encrypt(&pt).unwrap();
        assert_eq!(hex::encode(&ct), *expected_ct_hex);
        let decrypted = client_tx.decrypt(&ct).unwrap();
        assert_eq!(decrypted, pt);
    }
}

#[test]
fn noise_ik_matches_ts_and_ios_golden_vectors_byte_for_byte() {
    let init_static = x25519_key_pair_from_private(&from_hex(INIT_STATIC_PRIV_HEX)).unwrap();
    let resp_static = x25519_key_pair_from_private(&from_hex(RESP_STATIC_PRIV_HEX)).unwrap();
    let init_eph = x25519_key_pair_from_private(&from_hex(INIT_EPH_PRIV_HEX)).unwrap();
    let resp_eph = x25519_key_pair_from_private(&from_hex(RESP_EPH_PRIV_HEX)).unwrap();

    let mut initiator = NoiseHandshake::new(
        NoiseHandshakeOptions::new(NoisePattern::IK, NoiseRole::Initiator, init_static.clone())
            .with_remote_static(resp_static.public_key().to_vec())
            .with_prologue(MANGOSTEEN_NOISE_PROLOGUE)
            .with_ephemeral_generator(move || init_eph.clone()),
    )
    .unwrap();
    let mut responder = NoiseHandshake::new(
        NoiseHandshakeOptions::new(NoisePattern::IK, NoiseRole::Responder, resp_static.clone())
            .with_prologue(MANGOSTEEN_NOISE_PROLOGUE)
            .with_ephemeral_generator(move || resp_eph.clone()),
    )
    .unwrap();

    // -> e, es, s, ss
    let m1 = initiator.write_message(&from_hex(IK_PAYLOAD1_HEX)).unwrap();
    assert!(m1.transport.is_none());
    assert_eq!(hex::encode(&m1.message), IK_MSG1_HEX);
    let r1 = responder.read_message(&m1.message).unwrap();
    assert!(r1.transport.is_none());
    assert_eq!(hex::encode(&r1.payload), IK_PAYLOAD1_HEX);
    assert_eq!(
        responder.remote_static_public_key(),
        Some(init_static.public_key())
    );

    // <- e, ee, se
    let m2 = responder.write_message(&from_hex(IK_PAYLOAD2_HEX)).unwrap();
    assert_eq!(hex::encode(&m2.message), IK_MSG2_HEX);
    let mut server_tx = m2.transport.expect("responder transport finalized");
    let r2 = initiator.read_message(&m2.message).unwrap();
    assert_eq!(hex::encode(&r2.payload), IK_PAYLOAD2_HEX);
    let mut client_tx = r2.transport.expect("initiator transport finalized");

    assert_eq!(
        hex::encode(client_tx.handshake_hash()),
        IK_HANDSHAKE_HASH_HEX
    );
    assert_eq!(
        hex::encode(server_tx.handshake_hash()),
        IK_HANDSHAKE_HASH_HEX
    );
    assert_eq!(client_tx.sas_code(), IK_SAS_CODE);
    assert_eq!(server_tx.sas_code(), IK_SAS_CODE);

    // Multi-message initiator -> responder transport parity
    for (plain_hex, expected_ct_hex) in IK_I2R_SEQ {
        let pt = from_hex(plain_hex);
        let ct = client_tx.encrypt(&pt).unwrap();
        assert_eq!(hex::encode(&ct), *expected_ct_hex);
        assert_eq!(server_tx.decrypt(&ct).unwrap(), pt);
    }

    // Multi-message responder -> initiator transport parity
    for (plain_hex, expected_ct_hex) in IK_R2I_SEQ {
        let pt = from_hex(plain_hex);
        let ct = server_tx.encrypt(&pt).unwrap();
        assert_eq!(hex::encode(&ct), *expected_ct_hex);
        assert_eq!(client_tx.decrypt(&ct).unwrap(), pt);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IosFixture {
    prologue_hex: String,
    keys: IosFixtureKeys,
    xx: IosFixtureXx,
    ik: IosFixtureIk,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IosFixtureKeys {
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
struct IosFixtureXx {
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
struct IosFixtureIk {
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

#[test]
fn ios_swift_fixture_json_matches_rust_implementation() {
    let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../apps/ios/Packages/MangosteenCrypto/Tests/MangosteenCryptoTests/Fixtures/noise_vectors.json");
    if !fixture_path.exists() {
        // Standalone crate checkout without iOS tree still passes via embedded vectors above.
        return;
    }
    let raw = fs::read_to_string(&fixture_path).expect("read iOS noise_vectors.json");
    let f: IosFixture = serde_json::from_str(&raw).expect("parse iOS noise_vectors.json");

    assert_eq!(f.prologue_hex, PROLOGUE_HEX);
    assert_eq!(f.keys.initiator_static_private_hex, INIT_STATIC_PRIV_HEX);
    assert_eq!(f.keys.initiator_static_public_hex, INIT_STATIC_PUB_HEX);
    assert_eq!(f.keys.responder_static_private_hex, RESP_STATIC_PRIV_HEX);
    assert_eq!(f.keys.responder_static_public_hex, RESP_STATIC_PUB_HEX);
    assert_eq!(f.keys.responder_fingerprint, RESP_FINGERPRINT);
    assert_eq!(f.keys.initiator_ephemeral_private_hex, INIT_EPH_PRIV_HEX);
    assert_eq!(f.keys.responder_ephemeral_private_hex, RESP_EPH_PRIV_HEX);

    assert_eq!(f.xx.payload1_hex, XX_PAYLOAD1_HEX);
    assert_eq!(f.xx.msg1_hex, XX_MSG1_HEX);
    assert_eq!(f.xx.payload2_hex, XX_PAYLOAD2_HEX);
    assert_eq!(f.xx.msg2_hex, XX_MSG2_HEX);
    assert_eq!(f.xx.payload3_hex, XX_PAYLOAD3_HEX);
    assert_eq!(f.xx.msg3_hex, XX_MSG3_HEX);
    assert_eq!(f.xx.handshake_hash_hex, XX_HANDSHAKE_HASH_HEX);
    assert_eq!(f.xx.sas_code, XX_SAS_CODE);
    assert_eq!(f.xx.sas_formatted, XX_SAS_FORMATTED);
    assert_eq!(f.xx.transport_init_to_resp_plain_hex, XX_I2R_SEQ[0].0);
    assert_eq!(f.xx.transport_init_to_resp_cipher_hex, XX_I2R_SEQ[0].1);
    assert_eq!(f.xx.transport_resp_to_init_plain_hex, XX_R2I_SEQ[0].0);
    assert_eq!(f.xx.transport_resp_to_init_cipher_hex, XX_R2I_SEQ[0].1);

    assert_eq!(f.ik.payload1_hex, IK_PAYLOAD1_HEX);
    assert_eq!(f.ik.msg1_hex, IK_MSG1_HEX);
    assert_eq!(f.ik.payload2_hex, IK_PAYLOAD2_HEX);
    assert_eq!(f.ik.msg2_hex, IK_MSG2_HEX);
    assert_eq!(f.ik.handshake_hash_hex, IK_HANDSHAKE_HASH_HEX);
    assert_eq!(f.ik.sas_code, IK_SAS_CODE);
    assert_eq!(f.ik.transport_init_to_resp_plain_hex, IK_I2R_SEQ[0].0);
    assert_eq!(f.ik.transport_init_to_resp_cipher_hex, IK_I2R_SEQ[0].1);
    assert_eq!(f.ik.transport_resp_to_init_plain_hex, IK_R2I_SEQ[0].0);
    assert_eq!(f.ik.transport_resp_to_init_cipher_hex, IK_R2I_SEQ[0].1);
}

#[test]
fn noise_security_invariants_tamper_replay_wrong_key_and_boundaries() {
    let client_static = generate_x25519_key_pair();
    let server_static = generate_x25519_key_pair();
    let wrong_server = generate_x25519_key_pair();

    // Random XX handshake
    let mut i_xx = NoiseHandshake::new(NoiseHandshakeOptions::new(
        NoisePattern::XX,
        NoiseRole::Initiator,
        client_static.clone(),
    ))
    .unwrap();
    let mut r_xx = NoiseHandshake::new(NoiseHandshakeOptions::new(
        NoisePattern::XX,
        NoiseRole::Responder,
        server_static.clone(),
    ))
    .unwrap();

    // Turn-order violation
    assert_eq!(
        r_xx.write_message(b"too early").unwrap_err().code(),
        "invalid_transition"
    );
    assert_eq!(
        i_xx.read_message(b"wrong turn").unwrap_err().code(),
        "invalid_transition"
    );

    let m1 = i_xx.write_message(b"m1").unwrap();
    assert_eq!(r_xx.read_message(&m1.message).unwrap().payload, b"m1");
    let m2 = r_xx.write_message(b"m2").unwrap();
    assert_eq!(i_xx.read_message(&m2.message).unwrap().payload, b"m2");
    let m3 = i_xx.write_message(b"m3").unwrap();
    let mut c_tx = m3.transport.unwrap();
    let mut s_tx = r_xx.read_message(&m3.message).unwrap().transport.unwrap();

    // Post-completion write fails
    assert_eq!(
        i_xx.write_message(b"extra").unwrap_err().code(),
        "invalid_transition"
    );

    // Valid encrypt/decrypt
    let ct1 = c_tx.encrypt(b"hello runtime").unwrap();
    assert_eq!(s_tx.decrypt(&ct1).unwrap(), b"hello runtime");

    // Tampered ciphertext rejected without desyncing nonce
    let mut tampered = ct1.clone();
    tampered[0] ^= 0xff;
    assert_eq!(s_tx.decrypt(&tampered).unwrap_err().code(), "forbidden");

    // Replay of previously decrypted ciphertext rejected (nonce advanced)
    assert_eq!(s_tx.decrypt(&ct1).unwrap_err().code(), "forbidden");

    // Truncated ciphertext (< 16 bytes) rejected
    assert_eq!(s_tx.decrypt(&[0u8; 15]).unwrap_err().code(), "forbidden");

    // Subsequent valid message still decrypts cleanly
    let ct2 = c_tx.encrypt(b"second msg").unwrap();
    assert_eq!(s_tx.decrypt(&ct2).unwrap(), b"second msg");

    // Payload size boundaries
    let max_pt = vec![0x42u8; NOISE_MAX_PLAINTEXT_BYTES];
    let max_ct = c_tx.encrypt(&max_pt).unwrap();
    assert_eq!(max_ct.len(), NOISE_MAX_MESSAGE_BYTES);
    assert_eq!(s_tx.decrypt(&max_ct).unwrap(), max_pt);

    let too_big_pt = vec![0x42u8; NOISE_MAX_PLAINTEXT_BYTES + 1];
    assert_eq!(
        c_tx.encrypt(&too_big_pt).unwrap_err().code(),
        "payload_too_large"
    );
    let too_big_ct = vec![0x42u8; NOISE_MAX_MESSAGE_BYTES + 1];
    assert_eq!(
        s_tx.decrypt(&too_big_ct).unwrap_err().code(),
        "payload_too_large"
    );

    // IK wrong server static key fails decryption of message 1
    let mut i_ik = NoiseHandshake::new(
        NoiseHandshakeOptions::new(NoisePattern::IK, NoiseRole::Initiator, client_static)
            .with_remote_static(server_static.public_key().to_vec()),
    )
    .unwrap();
    let ik_m1 = i_ik.write_message(b"reconnect").unwrap();

    let mut bad_r = NoiseHandshake::new(NoiseHandshakeOptions::new(
        NoisePattern::IK,
        NoiseRole::Responder,
        wrong_server,
    ))
    .unwrap();
    assert_eq!(
        bad_r.read_message(&ik_m1.message).unwrap_err().code(),
        "forbidden"
    );

    // Low-order all-zero X25519 public key rejected
    let zero_pub = [0u8; 32];
    assert_eq!(
        x25519_dh(server_static.private_key(), &zero_pub)
            .unwrap_err()
            .code(),
        "forbidden"
    );

    // Truncated handshake message rejected
    let mut r_trunc = NoiseHandshake::new(NoiseHandshakeOptions::new(
        NoisePattern::XX,
        NoiseRole::Responder,
        server_static,
    ))
    .unwrap();
    assert_eq!(
        r_trunc.read_message(&[0u8; 10]).unwrap_err().code(),
        "forbidden"
    );

    // Invalid key lengths rejected with invalid_input
    assert_eq!(
        X25519KeyPair::from_private_key(&[1u8; 31])
            .unwrap_err()
            .code(),
        "invalid_input"
    );
    assert_eq!(
        NoiseCipherState::new(Some(&[0u8; 16])).unwrap_err().code(),
        "invalid_input"
    );
    assert_eq!(
        derive_sas_code(&[0u8; 16]).unwrap_err().code(),
        "invalid_input"
    );

    // Base64URL validation
    assert_eq!(
        from_base64_url("not+valid/b64=").unwrap_err().code(),
        "invalid_input"
    );
    assert_eq!(from_base64_url("").unwrap_err().code(), "invalid_input");
    let raw = b"hello world 1234567890";
    assert_eq!(from_base64_url(&to_base64_url(raw)).unwrap(), raw);
}

#[test]
fn scrypt_matches_ts_node_crypto_golden_vectors_byte_for_byte() {
    // Captured directly from Bun `src/core/scrypt.ts` (`scryptSync` N=16384, r=8, p=1)
    let vectors = [
        (
            "correct horse battery staple",
            "00112233445566778899aabbccddeeff",
            64usize,
            "scrypt$00112233445566778899aabbccddeeff$fcd5a58d5301bbc44e90fc9a53f156134baee795eb7735ed6473da86e34ba93009476236665814fe08f7bd38ad1f5a2709832fb447b93b94e1a4a94dc5d1442e",
        ),
        (
            "123456",
            "deadbeefcafebabe0123456789abcdef",
            64usize,
            "scrypt$deadbeefcafebabe0123456789abcdef$5520554234e6821f9441f9a259606bb01407c96b87e512707a8287c967676d20561c09c064f104536be369385681dd6bacac66a1a732a4513281d6fed5b86a0d",
        ),
        (
            "密码🔐utf8-secret!",
            "fedcba9876543210",
            32usize,
            "scrypt$fedcba9876543210$2b6b1fc045522bf1d2770562834beaed06d0f6db1ea96908d6668f59d982c6fa",
        ),
    ];

    for (secret, salt_hex, out_len, expected) in vectors {
        let salt = from_hex(salt_hex);
        let encoded = encode_scrypt_secret_with_salt(secret, &salt, out_len).unwrap();
        assert_eq!(encoded, expected);
        assert!(verify_scrypt_secret(secret, expected));
        assert!(!verify_scrypt_secret("wrong-secret", expected));
    }

    // Random salt roundtrip
    let random_encoded = encode_scrypt_secret("my-hub-passcode").unwrap();
    let parts: Vec<&str> = random_encoded.split('$').collect();
    assert_eq!(parts.len(), 3);
    assert_eq!(parts[0], "scrypt");
    assert_eq!(parts[1].len(), 32); // 16-byte salt hex
    assert_eq!(parts[2].len(), 128); // 64-byte hash hex
    assert!(verify_scrypt_secret("my-hub-passcode", &random_encoded));
    assert!(!verify_scrypt_secret("other-passcode", &random_encoded));

    // Malformed digests rejected cleanly
    assert!(!verify_scrypt_secret("x", ""));
    assert!(!verify_scrypt_secret("x", "bcrypt$aa$bb"));
    assert!(!verify_scrypt_secret("x", "scrypt$$aabb"));
    assert!(!verify_scrypt_secret("x", "scrypt$aabb$"));
    assert!(!verify_scrypt_secret("x", "scrypt$zz$aabb"));
    assert!(!verify_scrypt_secret("x", "scrypt$aabb$ccdd$extra"));
}

#[test]
fn mobile_auth_golden_vectors_mailbox_and_pairing_uri_parity() {
    let resp_static = x25519_key_pair_from_private(&from_hex(RESP_STATIC_PRIV_HEX)).unwrap();
    let rpk_b64 = to_base64_url(resp_static.public_key());

    assert_eq!(rpk_b64, "zo060cy2M-x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk");
    assert_eq!(
        format_public_key_fingerprint(resp_static.public_key()),
        "CFA5 · 70C6 · 53BD · 212B"
    );

    // Relay mailbox ID matches TS & Swift byte-for-byte
    assert_eq!(
        compute_relay_mailbox_id_from_bytes(
            "11111111-1111-4111-8111-111111111111",
            resp_static.public_key(),
        ),
        "f484f2feb4577dbe0e4ba471c19ce293"
    );
    assert_eq!(
        compute_relay_mailbox_id("rt-1", &rpk_b64),
        "505c4c74118f15fe32505f374131f917"
    );

    // Pairing URI exact character-for-character match with TS `URLSearchParams`
    let expected_uri = "mangosteen://pair#v=1&rid=11111111-1111-4111-8111-111111111111&rpk=zo060cy2M-x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk&inv=inv-0123456789abcdef&relay=wss%3A%2F%2Frelay.mgs.example.com%2Fv1&lan=192.168.1.20%3A4318";
    let built = build_pairing_uri(PairingUriParams {
        runtime_id: "11111111-1111-4111-8111-111111111111",
        runtime_public_key_b64: &rpk_b64,
        invite_id: "inv-0123456789abcdef",
        relay_url: Some("wss://relay.mgs.example.com/v1"),
        lan_address: Some("192.168.1.20:4318"),
    });
    assert_eq!(built, expected_uri);

    let parsed = parse_pairing_uri(&built).unwrap();
    assert_eq!(parsed.version, 1);
    assert_eq!(parsed.runtime_id, "11111111-1111-4111-8111-111111111111");
    assert_eq!(parsed.runtime_public_key, *resp_static.public_key());
    assert_eq!(parsed.runtime_public_key_b64, rpk_b64);
    assert_eq!(parsed.invite_id, "inv-0123456789abcdef");
    assert_eq!(
        parsed.relay_url.as_deref(),
        Some("wss://relay.mgs.example.com/v1")
    );
    assert_eq!(parsed.lan_address.as_deref(), Some("192.168.1.20:4318"));

    // Invalid URIs & protocol mismatch
    assert_eq!(
        parse_pairing_uri("https://example.com#v=1")
            .unwrap_err()
            .code(),
        "invalid_input"
    );
    assert_eq!(
        parse_pairing_uri("mangosteen://pair#v=2&rid=r&rpk=a&inv=i")
            .unwrap_err()
            .code(),
        "protocol_mismatch"
    );
    assert_eq!(
        parse_pairing_uri("mangosteen://pair#v=1&rid=r")
            .unwrap_err()
            .code(),
        "invalid_input"
    );
}

#[test]
fn mobile_identity_persistence_permissions_and_corrupt_rejection() {
    let dir = TempDir::new().unwrap();
    let hub_dir = dir.path();

    let first = ensure_mobile_identity(hub_dir).unwrap();
    let second = ensure_mobile_identity(hub_dir).unwrap();
    assert_eq!(second.public_key_b64, first.public_key_b64);
    assert_eq!(second.fingerprint, first.fingerprint);
    assert_eq!(second.key_pair, first.key_pair);

    // Verify exact TS JSON field names
    let raw: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(mobile_identity_path(hub_dir)).unwrap()).unwrap();
    assert_eq!(raw["schemaVersion"], 1);
    assert_eq!(raw["publicKeyB64"], first.public_key_b64);
    assert!(raw["privateKeyB64"].is_string());
    assert!(raw["createdAt"].is_u64());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(mobile_identity_path(hub_dir))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Corrupt identity must fail loudly (never silently rotate)
    fs::write(
        mobile_identity_path(hub_dir),
        r#"{"schemaVersion":1,"broken":true}"#,
    )
    .unwrap();
    assert_eq!(
        ensure_mobile_identity(hub_dir).unwrap_err().code(),
        "corrupt_record"
    );

    // Mismatched public/private key must fail loudly
    let other = generate_x25519_key_pair();
    fs::write(
        mobile_identity_path(hub_dir),
        serde_json::json!({
            "schemaVersion": 1,
            "publicKeyB64": to_base64_url(other.public_key()),
            "privateKeyB64": to_base64_url(first.key_pair.private_key()),
            "createdAt": 1700000000000u64,
        })
        .to_string(),
    )
    .unwrap();
    assert_eq!(
        ensure_mobile_identity(hub_dir).unwrap_err().code(),
        "corrupt_record"
    );

    // Symlink identity file must be rejected
    #[cfg(unix)]
    {
        let dir2 = TempDir::new().unwrap();
        let target = dir2.path().join("target.json");
        fs::write(&target, "{}").unwrap();
        std::os::unix::fs::symlink(&target, mobile_identity_path(dir2.path())).unwrap();
        assert_eq!(
            ensure_mobile_identity(dir2.path()).unwrap_err().code(),
            "corrupt_record"
        );
    }
}

#[test]
fn pairing_invite_lifecycle_authorization_policy_and_revocation() {
    let dir = TempDir::new().unwrap();
    let hub_dir = dir.path();
    let identity = ensure_mobile_identity(hub_dir).unwrap();

    let clock_val = Arc::new(AtomicU64::new(1_700_000_000_000));
    let clock_ref = Arc::clone(&clock_val);
    let invites = PairingInviteStore::with_clock(move || clock_ref.load(Ordering::SeqCst));

    let created = invites
        .create_invite(CreatePairingInviteInput {
            runtime_id: "11111111-1111-4111-8111-111111111111".into(),
            runtime_public_key_b64: identity.public_key_b64.clone(),
            relay_url: Some("wss://relay.mgs.example.com/v1".into()),
            lan_address: Some("192.168.1.20:4318".into()),
            default_policy: None,
            ttl_ms: Some(60_000),
        })
        .unwrap();

    assert!(created.uri.starts_with("mangosteen://pair#"));
    assert!(
        !created
            .uri
            .contains(&to_base64_url(identity.key_pair.private_key()))
    );
    assert_eq!(created.status, PairingInviteStatus::WaitingScan);

    let iphone_key = generate_x25519_key_pair();
    let decision_handle = invites
        .claim_for_approval(
            &created.invite_id,
            ClaimPairingHandshake {
                client_public_key: iphone_key.public_key().to_vec(),
                client_name: "Jackie iPhone".into(),
                sas_code: "582913".into(),
            },
        )
        .unwrap();

    // Duplicate scan of same invite must fail with conflict + invite_used
    let dup_err = invites
        .claim_for_approval(
            &created.invite_id,
            ClaimPairingHandshake {
                client_public_key: generate_x25519_key_pair().public_key().to_vec(),
                client_name: "Attacker".into(),
                sas_code: "000000".into(),
            },
        )
        .err()
        .expect("duplicate claim must fail");
    assert_eq!(dup_err.code(), "conflict");
    assert_eq!(dup_err.reason(), Some("invite_used"));

    // Approve with allowlist policy
    let approved = invites
        .approve(
            &created.invite_id,
            ApprovePairingOptions {
                name: None,
                policy: Some(MobileClientPolicyPatch {
                    project_scope: Some(MobileProjectScope::Allowlist),
                    allowed_project_ids: Some(vec!["proj-a".into(), "proj-a".into(), "  ".into()]),
                    can_chat: Some(true),
                    can_elicit: Some(true),
                    can_deliver: Some(false),
                    can_terminal: None,
                }),
            },
            hub_dir,
        )
        .unwrap();

    assert_eq!(approved.policy.allowed_project_ids, vec!["proj-a"]);
    assert!(!approved.policy.can_terminal);
    assert_eq!(
        decision_handle.wait_blocking(),
        PairingDecision::Approved(approved.clone())
    );
    assert_eq!(list_paired_mobile_clients(hub_dir).unwrap().len(), 1);
    assert_eq!(
        find_paired_mobile_client_by_public_key(iphone_key.public_key(), hub_dir)
            .unwrap()
            .map(|c| c.id),
        Some(approved.id.clone())
    );
    assert_eq!(
        find_paired_mobile_client_by_id(&approved.id, hub_dir)
            .unwrap()
            .map(|c| c.name),
        Some("Jackie iPhone".into())
    );

    // Verify exact TS JSON schema on disk
    let clients_json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(mobile_clients_path(hub_dir)).unwrap()).unwrap();
    assert_eq!(clients_json["schemaVersion"], 1);
    assert_eq!(
        clients_json["clients"][0]["policy"]["projectScope"],
        "allowlist"
    );
    assert_eq!(clients_json["clients"][0]["policy"]["canTerminal"], false);

    // Authorization checks
    assert!(
        assert_mobile_client_authorized(&approved, MobilePermissionKind::Read, Some("proj-a"))
            .is_ok()
    );
    assert!(
        assert_mobile_client_authorized(&approved, MobilePermissionKind::Chat, Some("proj-a"))
            .is_ok()
    );
    assert_eq!(
        assert_mobile_client_authorized(&approved, MobilePermissionKind::Read, Some("proj-b"))
            .unwrap_err()
            .code(),
        "forbidden"
    );
    assert_eq!(
        assert_mobile_client_authorized(&approved, MobilePermissionKind::Deliver, Some("proj-a"))
            .unwrap_err()
            .code(),
        "forbidden"
    );
    assert_eq!(
        assert_mobile_client_authorized(&approved, MobilePermissionKind::Terminal, Some("proj-a"))
            .unwrap_err()
            .code(),
        "capability_unsupported"
    );
    assert_eq!(
        assert_mobile_client_authorized(&approved, MobilePermissionKind::Admin, None)
            .unwrap_err()
            .code(),
        "capability_unsupported"
    );

    // Policy update rejects canTerminal: true
    assert_eq!(
        update_paired_mobile_client_policy(
            &approved.id,
            MobileClientUpdatePatch {
                name: None,
                policy: Some(MobileClientPolicyPatch {
                    can_terminal: Some(true),
                    ..Default::default()
                }),
            },
            hub_dir,
        )
        .unwrap_err()
        .code(),
        "capability_unsupported"
    );

    // Touch lastSeenAt works
    touch_mobile_client_last_seen(&approved.id, hub_dir).unwrap();

    // Revocation removes client permanently
    let rev = revoke_paired_mobile_client(&approved.id, hub_dir).unwrap();
    assert!(rev.revoked);
    assert!(
        find_paired_mobile_client_by_public_key(iphone_key.public_key(), hub_dir)
            .unwrap()
            .is_none()
    );

    // Invite expiry check
    let inv2 = invites
        .create_invite(CreatePairingInviteInput {
            runtime_id: "11111111-1111-4111-8111-111111111111".into(),
            runtime_public_key_b64: identity.public_key_b64.clone(),
            relay_url: None,
            lan_address: None,
            default_policy: None,
            ttl_ms: Some(10_000),
        })
        .unwrap();
    clock_val.fetch_add(15_000, Ordering::SeqCst);
    let exp_err = invites
        .claim_for_approval(
            &inv2.invite_id,
            ClaimPairingHandshake {
                client_public_key: iphone_key.public_key().to_vec(),
                client_name: "Late iPhone".into(),
                sas_code: "111222".into(),
            },
        )
        .err()
        .expect("expired invite must fail");
    assert_eq!(exp_err.code(), "conflict");
    assert_eq!(exp_err.reason(), Some("invite_expired"));

    // Reject delivers Rejected decision to waiting handle
    let inv3 = invites
        .create_invite(CreatePairingInviteInput {
            runtime_id: "11111111-1111-4111-8111-111111111111".into(),
            runtime_public_key_b64: identity.public_key_b64,
            relay_url: None,
            lan_address: None,
            default_policy: None,
            ttl_ms: Some(60_000),
        })
        .unwrap();
    let rej_handle = invites
        .claim_for_approval(
            &inv3.invite_id,
            ClaimPairingHandshake {
                client_public_key: iphone_key.public_key().to_vec(),
                client_name: "Test iPhone".into(),
                sas_code: "654321".into(),
            },
        )
        .unwrap();
    assert!(invites.reject(&inv3.invite_id, Some("sas_mismatch")));
    assert_eq!(
        rej_handle.wait_blocking(),
        PairingDecision::Rejected {
            reason: "sas_mismatch".into()
        }
    );

    // Upsert by public key preserves client ID and createdAt
    let reg1 = register_paired_mobile_client(
        RegisterMobileClientInput {
            name: "First Name",
            public_key: iphone_key.public_key(),
            policy: None,
        },
        hub_dir,
    )
    .unwrap();
    let reg2 = register_paired_mobile_client(
        RegisterMobileClientInput {
            name: "Renamed Device",
            public_key: iphone_key.public_key(),
            policy: Some(MobileClientPolicyPatch {
                can_deliver: Some(true),
                ..Default::default()
            }),
        },
        hub_dir,
    )
    .unwrap();
    assert_eq!(reg1.id, reg2.id);
    assert_eq!(reg1.created_at, reg2.created_at);
    assert_eq!(reg2.name, "Renamed Device");
    assert!(reg2.policy.can_deliver);

    // Default policy normalization
    assert_eq!(
        normalize_mobile_policy(None).unwrap(),
        MobileClientPolicy::default()
    );
}

#[test]
fn mobile_config_persistence_and_validation() {
    let dir = TempDir::new().unwrap();
    let hub_dir = dir.path();

    // Missing config returns defaults
    let def = read_mobile_config(hub_dir).unwrap();
    assert_eq!(def.schema_version, 1);
    assert!(def.lan_enabled);
    assert!(def.relay_url.is_none());
    assert!(def.bark.is_none());

    let key_b64 = to_base64_url(&[7u8; 32]);
    let saved = write_mobile_config(
        MobileConfigPatch {
            relay_url: PatchField::Set("wss://relay.example.com/v1/".into()),
            relay_token: PatchField::Set("secret-token".into()),
            lan_enabled: Some(false),
            bark: PatchField::Set(MobileBarkConfigInput {
                enabled: Some(true),
                server_url: "https://bark.example.com/".into(),
                device_key: "dev-key-1".into(),
                encryption_key_b64: Some(key_b64.clone()),
                categories: Some(MobileBarkCategoriesPatch {
                    finished: Some(true),
                    ..Default::default()
                }),
            }),
        },
        hub_dir,
    )
    .unwrap();

    assert_eq!(
        saved.relay_url.as_deref(),
        Some("wss://relay.example.com/v1")
    );
    assert_eq!(saved.relay_token.as_deref(), Some("secret-token"));
    assert!(!saved.lan_enabled);
    let bark = saved.bark.as_ref().unwrap();
    assert_eq!(bark.server_url, "https://bark.example.com");
    assert_eq!(bark.encryption_key_b64.as_deref(), Some(key_b64.as_str()));
    assert!(bark.categories.as_ref().unwrap().approval);
    assert!(bark.categories.as_ref().unwrap().failure);
    assert!(bark.categories.as_ref().unwrap().finished);

    let reloaded = read_mobile_config(hub_dir).unwrap();
    assert_eq!(reloaded, saved);

    // Invalid relay scheme rejected
    assert_eq!(
        write_mobile_config(
            MobileConfigPatch {
                relay_url: PatchField::Set("ftp://bad.example.com".into()),
                ..Default::default()
            },
            hub_dir,
        )
        .unwrap_err()
        .code(),
        "invalid_input"
    );

    // Invalid Bark encryption key length rejected
    assert_eq!(
        write_mobile_config(
            MobileConfigPatch {
                bark: PatchField::Set(MobileBarkConfigInput {
                    enabled: Some(true),
                    server_url: "https://bark.example.com".into(),
                    device_key: "dev-1".into(),
                    encryption_key_b64: Some(to_base64_url(&[1u8; 16])),
                    categories: None,
                }),
                ..Default::default()
            },
            hub_dir,
        )
        .unwrap_err()
        .code(),
        "invalid_input"
    );
}

#[test]
fn pairing_decision_handle_future_and_ts_json_interoperability() {
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::atomic::AtomicBool;
    use std::task::{Context, Poll, Wake, Waker};

    struct FlagWaker(AtomicBool);
    impl Wake for FlagWaker {
        fn wake(self: Arc<Self>) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    let dir = TempDir::new().unwrap();
    let hub_dir = dir.path();

    // Seed TS-formatted mobile_identity.json and mobile_clients.json directly on disk
    // and verify Rust reads them seamlessly.
    let resp_static = x25519_key_pair_from_private(&from_hex(RESP_STATIC_PRIV_HEX)).unwrap();
    let client_static = x25519_key_pair_from_private(&from_hex(INIT_STATIC_PRIV_HEX)).unwrap();

    fs::write(
        mobile_identity_path(hub_dir),
        format!(
            "{{\n  \"schemaVersion\": 1,\n  \"publicKeyB64\": \"{}\",\n  \"privateKeyB64\": \"{}\",\n  \"createdAt\": 1700000000123\n}}\n",
            to_base64_url(resp_static.public_key()),
            to_base64_url(resp_static.private_key()),
        ),
    )
    .unwrap();
    fs::write(
        mobile_clients_path(hub_dir),
        format!(
            "{{\n  \"schemaVersion\": 1,\n  \"clients\": [\n    {{\n      \"id\": \"mob-0123456789ab\",\n      \"name\": \"TS Paired iPhone\",\n      \"publicKeyB64\": \"{}\",\n      \"fingerprint\": \"{}\",\n      \"policy\": {{\n        \"projectScope\": \"allowlist\",\n        \"allowedProjectIds\": [\"proj-rust\"],\n        \"canChat\": true,\n        \"canElicit\": false,\n        \"canDeliver\": false,\n        \"canTerminal\": false\n      }},\n      \"createdAt\": 1700000000456,\n      \"lastSeenAt\": null\n    }}\n  ]\n}}\n",
            to_base64_url(client_static.public_key()),
            format_public_key_fingerprint(client_static.public_key()),
        ),
    )
    .unwrap();

    let loaded_identity = ensure_mobile_identity(hub_dir).unwrap();
    assert_eq!(loaded_identity.key_pair, resp_static);
    assert_eq!(loaded_identity.fingerprint, RESP_FINGERPRINT);
    assert_eq!(loaded_identity.created_at, 1_700_000_000_123);

    let loaded_client =
        find_paired_mobile_client_by_public_key(client_static.public_key(), hub_dir)
            .unwrap()
            .expect("TS-written client must load cleanly");
    assert_eq!(loaded_client.id, "mob-0123456789ab");
    assert_eq!(loaded_client.name, "TS Paired iPhone");
    assert!(loaded_client.last_seen_at.is_none());
    assert!(loaded_client.policy.can_chat);
    assert!(!loaded_client.policy.can_elicit);
    assert_eq!(
        assert_mobile_client_authorized(
            &loaded_client,
            MobilePermissionKind::Elicit,
            Some("proj-rust")
        )
        .unwrap_err()
        .code(),
        "forbidden"
    );

    // Verify Future trait on PairingDecisionHandle wakes properly on reject/approve
    let invites = PairingInviteStore::new();
    let inv = invites
        .create_invite(CreatePairingInviteInput {
            runtime_id: "rt-async".into(),
            runtime_public_key_b64: loaded_identity.public_key_b64,
            relay_url: None,
            lan_address: None,
            default_policy: None,
            ttl_ms: Some(60_000),
        })
        .unwrap();
    let mut handle = invites
        .claim_for_approval(
            &inv.invite_id,
            ClaimPairingHandshake {
                client_public_key: client_static.public_key().to_vec(),
                client_name: "Async iPhone".into(),
                sas_code: "123456".into(),
            },
        )
        .unwrap();

    let flag = Arc::new(FlagWaker(AtomicBool::new(false)));
    let waker = Waker::from(Arc::clone(&flag));
    let mut cx = Context::from_waker(&waker);
    assert!(matches!(Pin::new(&mut handle).poll(&mut cx), Poll::Pending));
    assert!(!flag.0.load(Ordering::SeqCst));

    assert!(invites.reject(&inv.invite_id, Some("user_cancelled")));
    assert!(flag.0.load(Ordering::SeqCst));
    assert_eq!(
        Pin::new(&mut handle).poll(&mut cx),
        Poll::Ready(PairingDecision::Rejected {
            reason: "user_cancelled".into(),
        })
    );
}

#[test]
fn dangling_symlinks_rejected_and_concurrent_approve_serialized() {
    #[cfg(unix)]
    {
        use mgs_crypto::mobile_auth::mobile_config_path;

        let dir = TempDir::new().unwrap();
        let hub_dir = dir.path();
        let nonexistent = hub_dir.join("does-not-exist.json");
        std::os::unix::fs::symlink(&nonexistent, mobile_clients_path(hub_dir)).unwrap();
        std::os::unix::fs::symlink(&nonexistent, mobile_config_path(hub_dir)).unwrap();

        assert_eq!(
            list_paired_mobile_clients(hub_dir).unwrap_err().code(),
            "corrupt_record"
        );
        assert_eq!(
            touch_mobile_client_last_seen("mob-0123456789ab", hub_dir)
                .unwrap_err()
                .code(),
            "corrupt_record"
        );
        assert_eq!(
            revoke_paired_mobile_client("mob-0123456789ab", hub_dir)
                .unwrap_err()
                .code(),
            "corrupt_record"
        );
        assert_eq!(
            read_mobile_config(hub_dir).unwrap_err().code(),
            "corrupt_record"
        );
    }

    // Concurrent approve + approve + reject on the same invite: exactly one wins, never double-approved.
    let dir = TempDir::new().unwrap();
    let hub_dir = dir.path().to_path_buf();
    let identity = ensure_mobile_identity(&hub_dir).unwrap();
    let invites = Arc::new(PairingInviteStore::new());
    let created = invites
        .create_invite(CreatePairingInviteInput {
            runtime_id: "rt-race".into(),
            runtime_public_key_b64: identity.public_key_b64,
            relay_url: None,
            lan_address: None,
            default_policy: None,
            ttl_ms: Some(60_000),
        })
        .unwrap();
    let client_key = generate_x25519_key_pair();
    let handle = invites
        .claim_for_approval(
            &created.invite_id,
            ClaimPairingHandshake {
                client_public_key: client_key.public_key().to_vec(),
                client_name: "Race iPhone".into(),
                sas_code: "999888".into(),
            },
        )
        .unwrap();

    let barrier = Arc::new(std::sync::Barrier::new(3));
    let mut approve_handles = Vec::new();
    for _ in 0..2 {
        let store = Arc::clone(&invites);
        let b = Arc::clone(&barrier);
        let id = created.invite_id.clone();
        let hd = hub_dir.clone();
        approve_handles.push(std::thread::spawn(move || {
            b.wait();
            store.approve(&id, ApprovePairingOptions::default(), &hd)
        }));
    }
    let store_rej = Arc::clone(&invites);
    let b_rej = Arc::clone(&barrier);
    let id_rej = created.invite_id.clone();
    let reject_handle = std::thread::spawn(move || {
        b_rej.wait();
        store_rej.reject(&id_rej, Some("concurrent_reject"))
    });

    let approve_results: Vec<_> = approve_handles
        .into_iter()
        .map(|h| h.join().unwrap())
        .collect();
    let rejected = reject_handle.join().unwrap();

    let ok_approvals = approve_results.iter().filter(|r| r.is_ok()).count();
    let err_approvals = approve_results.iter().filter(|r| r.is_err()).count();
    if rejected {
        assert_eq!(ok_approvals, 0);
        assert_eq!(err_approvals, 2);
        assert!(list_paired_mobile_clients(&hub_dir).unwrap().is_empty());
        assert_eq!(
            handle.wait_blocking(),
            PairingDecision::Rejected {
                reason: "concurrent_reject".into()
            }
        );
    } else {
        assert_eq!(ok_approvals, 1);
        assert_eq!(err_approvals, 1);
        assert_eq!(list_paired_mobile_clients(&hub_dir).unwrap().len(), 1);
        assert!(matches!(
            handle.wait_blocking(),
            PairingDecision::Approved(_)
        ));
    }
}
