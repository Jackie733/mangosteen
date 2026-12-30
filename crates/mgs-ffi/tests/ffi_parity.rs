use std::sync::Arc;
use std::thread;

use mgs_ffi::{
    FfiElicitationMode, FfiElicitationRiskInput, FfiElicitationRiskLevel, FfiError, FfiErrorCode,
    FfiMobileDeepLink, FfiMobileTaskSummary, FfiMobileWireTag, FfiNoiseHandshake, FfiNoisePattern,
    FfiNoiseRole, FfiRuntimeTaskKey, FfiTaskDerivedStatus, FfiTaskDiffStats, FfiUnifiedInboxEntry,
    base64url_decode, base64url_encode, build_pairing_uri, classify_elicitation_risk,
    classify_elicitation_risk_json, compute_relay_mailbox_id, derive_sas_code,
    encode_scrypt_secret, error_code_from_wire_string, error_code_http_status,
    error_code_wire_string, format_public_key_fingerprint, format_sas_code,
    generate_x25519_keypair, hub_protocol_version, is_forbidden_mobile_path,
    merge_cross_device_inbox, mobile_protocol_version, mobile_wire_tag_from_byte,
    mobile_wire_tag_to_byte, parse_mobile_deep_link, parse_pairing_uri, protocol_constants,
    task_derived_status_attention_priority, task_derived_status_requires_attention,
    verify_scrypt_secret, x25519_keypair_from_private, x25519_public_key_from_private,
};
use mgs_protocol::MangosteenErrorCode;

#[test]
fn x25519_keygen_and_golden_key_derivation() {
    let generated = generate_x25519_keypair();
    assert_eq!(generated.private_key.len(), 32);
    assert_eq!(generated.public_key.len(), 32);
    assert_eq!(
        base64url_decode(generated.public_key_b64.clone()).unwrap(),
        generated.public_key
    );
    assert_eq!(
        format_public_key_fingerprint(generated.public_key.clone()),
        generated.fingerprint
    );
    assert_eq!(
        x25519_public_key_from_private(generated.private_key.clone()).unwrap(),
        generated.public_key
    );

    // Golden responder key from noise_vectors.json
    let resp_priv =
        hex::decode("0202020202020202020202020202020202020202020202020202020202020202").unwrap();
    let resp_pub =
        hex::decode("ce8d3ad1ccb633ec7b70c17814a5c76ecd029685050d344745ba05870e587d59").unwrap();
    let derived = x25519_keypair_from_private(resp_priv).unwrap();
    assert_eq!(derived.public_key, resp_pub);
    assert_eq!(derived.fingerprint, "CFA5 · 70C6 · 53BD · 212B");

    // Debug output must redact private key bytes.
    let dbg = format!("{derived:?}");
    assert!(dbg.contains("[REDACTED]"));
    assert!(!dbg.contains("02020202"));

    // Invalid key length must return InvalidInput.
    assert!(matches!(
        x25519_keypair_from_private(vec![0u8; 16]),
        Err(FfiError::InvalidInput { .. })
    ));
}

#[test]
fn ffi_noise_xx_full_roundtrip_and_security_guards() {
    let init_key = generate_x25519_keypair();
    let resp_key = generate_x25519_keypair();

    let init = FfiNoiseHandshake::new_xx_initiator(init_key.private_key.clone(), None).unwrap();
    let resp = FfiNoiseHandshake::new_xx_responder(resp_key.private_key.clone(), None).unwrap();
    assert_eq!(init.pattern(), FfiNoisePattern::Xx);
    assert_eq!(init.role(), FfiNoiseRole::Initiator);
    assert_eq!(resp.pattern(), FfiNoisePattern::Xx);
    assert_eq!(resp.role(), FfiNoiseRole::Responder);

    // Responder cannot write before reading message 1.
    assert!(matches!(
        resp.write_message(vec![]),
        Err(FfiError::InvalidTransition { .. })
    ));

    let m1 = init.write_message(b"hello-1".to_vec()).unwrap();
    assert_eq!(resp.read_message(m1).unwrap(), b"hello-1");

    let m2 = resp.write_message(b"hello-2".to_vec()).unwrap();
    assert_eq!(init.read_message(m2).unwrap(), b"hello-2");
    assert_eq!(
        init.remote_static_public_key(),
        Some(resp_key.public_key.clone())
    );

    let m3 = init.write_message(b"hello-3".to_vec()).unwrap();
    assert!(init.is_finished());
    assert_eq!(resp.read_message(m3).unwrap(), b"hello-3");
    assert!(resp.is_finished());

    let init_tx = init.finish_transport().unwrap();
    let resp_tx = resp.finish_transport().unwrap();

    assert_eq!(init_tx.handshake_hash(), resp_tx.handshake_hash());
    assert_eq!(init_tx.sas_code(), resp_tx.sas_code());
    assert_eq!(init_tx.formatted_sas_code(), resp_tx.formatted_sas_code());
    assert_eq!(init_tx.sas_code().len(), 6);
    assert_eq!(init_tx.formatted_sas_code().len(), 7);
    assert_eq!(init_tx.remote_static_public_key(), resp_key.public_key);
    assert_eq!(resp_tx.remote_static_public_key(), init_key.public_key);

    // Bidirectional transport encryption/decryption.
    let ct1 = init_tx.encrypt(b"from-ios".to_vec()).unwrap();
    assert_eq!(resp_tx.decrypt(ct1.clone()).unwrap(), b"from-ios");

    // Replaying an earlier ciphertext must fail authentication.
    assert!(matches!(
        resp_tx.decrypt(ct1),
        Err(FfiError::Forbidden { .. })
    ));

    // Tampering a byte must fail authentication without advancing nonce.
    let mut ct2 = resp_tx.encrypt(b"from-hub".to_vec()).unwrap();
    let mut tampered = ct2.clone();
    tampered[0] ^= 0xFF;
    assert!(matches!(
        init_tx.decrypt(tampered),
        Err(FfiError::Forbidden { .. })
    ));
    assert_eq!(init_tx.decrypt(ct2.split_off(0)).unwrap(), b"from-hub");

    // Oversized plaintext must return PayloadTooLarge.
    let oversized = vec![0u8; 65_520];
    assert!(matches!(
        init_tx.encrypt(oversized),
        Err(FfiError::PayloadTooLarge { .. })
    ));
}

#[test]
fn ffi_noise_ik_roundtrip_and_concurrent_transport_safety() {
    let init_key = generate_x25519_keypair();
    let resp_key = generate_x25519_keypair();

    let init = FfiNoiseHandshake::new_ik_initiator(
        init_key.private_key.clone(),
        resp_key.public_key.clone(),
        None,
    )
    .unwrap();
    let resp = FfiNoiseHandshake::new_ik_responder(resp_key.private_key.clone(), None).unwrap();

    assert_eq!(init.pattern(), FfiNoisePattern::Ik);
    assert_eq!(
        init.remote_static_public_key(),
        Some(resp_key.public_key.clone())
    );

    let m1 = init.write_message(b"ik-1".to_vec()).unwrap();
    assert_eq!(resp.read_message(m1).unwrap(), b"ik-1");
    assert_eq!(
        resp.remote_static_public_key(),
        Some(init_key.public_key.clone())
    );

    let m2 = resp.write_message(b"ik-2".to_vec()).unwrap();
    assert!(resp.is_finished());
    assert_eq!(init.read_message(m2).unwrap(), b"ik-2");
    assert!(init.is_finished());

    let init_tx = init.finish_transport().unwrap();
    let resp_tx = resp.finish_transport().unwrap();
    assert_eq!(init_tx.handshake_hash(), resp_tx.handshake_hash());
    assert_eq!(init_tx.sas_code(), resp_tx.sas_code());

    // Verify Arc<FfiNoiseTransport> is safely Send + Sync across threads.
    let init_tx_clone = Arc::clone(&init_tx);
    let resp_tx_clone = Arc::clone(&resp_tx);
    let handle = thread::spawn(move || {
        let mut ciphers = Vec::new();
        for i in 0..8u8 {
            ciphers.push(init_tx_clone.encrypt(vec![i; 16]).unwrap());
        }
        ciphers
    });
    let ciphers = handle.join().unwrap();
    for (i, ct) in ciphers.into_iter().enumerate() {
        assert_eq!(resp_tx_clone.decrypt(ct).unwrap(), vec![i as u8; 16]);
    }
    assert_eq!(init_tx.send_nonce().unwrap(), 8);
    assert_eq!(resp_tx.recv_nonce().unwrap(), 8);
}

#[test]
fn sas_and_base64url_helpers_match_vectors() {
    let xx_hash =
        hex::decode("5b9fd4b2fb0dd8ce2c1599f9d56fb72c6607ea9e6b13f1a10d60b862ce7ece6e").unwrap();
    assert_eq!(derive_sas_code(xx_hash).unwrap(), "927676");
    assert_eq!(format_sas_code("927676".to_owned()), "927 676");
    assert!(matches!(
        derive_sas_code(vec![0u8; 16]),
        Err(FfiError::InvalidInput { .. })
    ));

    let raw = vec![0xFF, 0x00, 0xFE, 0x12, 0x34];
    let encoded = base64url_encode(raw.clone());
    assert!(!encoded.contains('='));
    assert_eq!(base64url_decode(encoded).unwrap(), raw);
    assert!(matches!(
        base64url_decode("not+valid/base64=".to_owned()),
        Err(FfiError::InvalidInput { .. })
    ));
}

#[test]
fn scrypt_encode_and_verify_roundtrip() {
    let encoded = encode_scrypt_secret("mangosteen-secret-token-42".to_owned()).unwrap();
    assert!(encoded.starts_with("scrypt$"));
    assert!(verify_scrypt_secret(
        "mangosteen-secret-token-42".to_owned(),
        encoded.clone()
    ));
    assert!(!verify_scrypt_secret("wrong-token".to_owned(), encoded));
    assert!(!verify_scrypt_secret(
        "mangosteen-secret-token-42".to_owned(),
        "invalid-format".to_owned()
    ));
}

#[test]
fn pairing_uri_and_mailbox_id_roundtrip() {
    let key = generate_x25519_keypair();
    let uri = build_pairing_uri(
        "rt-ubuntu-1".to_owned(),
        key.public_key_b64.clone(),
        "inv-123456".to_owned(),
        Some("wss://relay.mangosteen.dev/ws".to_owned()),
        Some("192.168.1.42:4318".to_owned()),
    );
    assert!(uri.starts_with("mangosteen://pair#"));

    let parsed = parse_pairing_uri(uri).unwrap();
    assert_eq!(parsed.version, 1);
    assert_eq!(parsed.runtime_id, "rt-ubuntu-1");
    assert_eq!(parsed.runtime_public_key, key.public_key);
    assert_eq!(parsed.runtime_public_key_b64, key.public_key_b64);
    assert_eq!(parsed.invite_id, "inv-123456");
    assert_eq!(
        parsed.relay_url.as_deref(),
        Some("wss://relay.mangosteen.dev/ws")
    );
    assert_eq!(parsed.lan_address.as_deref(), Some("192.168.1.42:4318"));
    assert_eq!(
        parsed.mailbox_id,
        compute_relay_mailbox_id("rt-ubuntu-1".to_owned(), key.public_key_b64.clone())
    );
    assert_eq!(parsed.mailbox_id.len(), 32);
    assert_eq!(parsed.fingerprint, key.fingerprint);

    assert!(matches!(
        parse_pairing_uri(format!(
            "mangosteen://pair#v=2&rid=rt&rpk={}&inv=abc",
            key.public_key_b64
        )),
        Err(FfiError::ProtocolMismatch { .. })
    ));
    assert!(matches!(
        parse_pairing_uri("https://example.com/pair#v=1".to_owned()),
        Err(FfiError::InvalidInput { .. })
    ));
}

#[test]
fn mobile_deep_links_and_forbidden_paths() {
    let key = generate_x25519_keypair();
    let pair_uri = build_pairing_uri(
        "rt-1".to_owned(),
        key.public_key_b64.clone(),
        "inv-9".to_owned(),
        None,
        Some("10.0.0.5:4318".to_owned()),
    );

    match parse_mobile_deep_link(pair_uri) {
        Some(FfiMobileDeepLink::Pair { pairing }) => {
            assert_eq!(pairing.runtime_id, "rt-1");
            assert_eq!(pairing.invite_id, "inv-9");
            assert_eq!(pairing.fingerprint, key.fingerprint);
        }
        other => panic!("expected Pair deep link, got {other:?}"),
    }

    match parse_mobile_deep_link(
        "mangosteen://open?rid=rt-1&pid=proj-a&tid=task-7&eid=el-2&kind=approval".to_owned(),
    ) {
        Some(FfiMobileDeepLink::OpenTask {
            runtime_id,
            project_id,
            task_id,
            elicitation_id,
            kind,
        }) => {
            assert_eq!(runtime_id, "rt-1");
            assert_eq!(project_id.as_deref(), Some("proj-a"));
            assert_eq!(task_id, "task-7");
            assert_eq!(elicitation_id.as_deref(), Some("el-2"));
            assert_eq!(kind.as_deref(), Some("approval"));
        }
        other => panic!("expected OpenTask deep link, got {other:?}"),
    }

    match parse_mobile_deep_link("mangosteen://compose?text=Fix%20tests&pid=proj-a".to_owned()) {
        Some(FfiMobileDeepLink::ComposeDraft {
            text,
            project_id,
            runtime_id,
        }) => {
            assert_eq!(text, "Fix tests");
            assert_eq!(project_id.as_deref(), Some("proj-a"));
            assert_eq!(runtime_id, None);
        }
        other => panic!("expected ComposeDraft deep link, got {other:?}"),
    }

    assert_eq!(
        parse_mobile_deep_link("https://mangosteen.dev".to_owned()),
        None
    );

    assert!(is_forbidden_mobile_path("/v1/hub/restart".to_owned()));
    assert!(is_forbidden_mobile_path("/ws/terminal".to_owned()));
    assert!(is_forbidden_mobile_path(
        "/v1/projects/p1/terminals/t1".to_owned()
    ));
    assert!(is_forbidden_mobile_path("/v1/nodes/n1/projects".to_owned()));
    assert!(!is_forbidden_mobile_path("/v1/snapshot".to_owned()));
    assert!(!is_forbidden_mobile_path(
        "/v1/projects/p1/tasks".to_owned()
    ));
}

#[test]
fn elicitation_risk_classification_parity() {
    assert_eq!(
        classify_elicitation_risk(FfiElicitationRiskInput {
            mode: Some(FfiElicitationMode::Url),
            message: "Choose an option".to_owned(),
            field_count: 1,
            has_secret_field: false,
        }),
        FfiElicitationRiskLevel::HighRisk
    );
    assert_eq!(
        classify_elicitation_risk(FfiElicitationRiskInput {
            mode: Some(FfiElicitationMode::Form),
            message: "Confirm action".to_owned(),
            field_count: 0,
            has_secret_field: false,
        }),
        FfiElicitationRiskLevel::HighRisk
    );
    assert_eq!(
        classify_elicitation_risk(FfiElicitationRiskInput {
            mode: Some(FfiElicitationMode::Form),
            message: "Enter credentials".to_owned(),
            field_count: 1,
            has_secret_field: true,
        }),
        FfiElicitationRiskLevel::HighRisk
    );
    assert_eq!(
        classify_elicitation_risk(FfiElicitationRiskInput {
            mode: Some(FfiElicitationMode::Form),
            message: "Run git reset --hard?".to_owned(),
            field_count: 1,
            has_secret_field: false,
        }),
        FfiElicitationRiskLevel::HighRisk
    );
    assert_eq!(
        classify_elicitation_risk(FfiElicitationRiskInput {
            mode: Some(FfiElicitationMode::Form),
            message: "Which database migration style do you prefer?".to_owned(),
            field_count: 1,
            has_secret_field: false,
        }),
        FfiElicitationRiskLevel::Standard
    );

    let json = r#"{
        "elicitationId": "el-1",
        "runId": "run-1",
        "taskId": "task-1",
        "action": "turn",
        "harness": "codex",
        "mode": "form",
        "message": "Pick a color scheme",
        "fields": [{
            "key": "theme",
            "kind": "single_select",
            "title": "Theme",
            "required": true
        }],
        "requestedAt": 1700000000000
    }"#;
    assert_eq!(
        classify_elicitation_risk_json(json.to_owned()).unwrap(),
        FfiElicitationRiskLevel::Standard
    );
    assert!(matches!(
        classify_elicitation_risk_json("{not json".to_owned()),
        Err(FfiError::InvalidInput { .. })
    ));
}

#[test]
fn cross_device_inbox_merge_and_protocol_constants() {
    assert_eq!(hub_protocol_version(), 1);
    assert_eq!(mobile_protocol_version(), 1);

    let constants = protocol_constants();
    assert_eq!(constants.hub_protocol_version, 1);
    assert_eq!(constants.mobile_protocol_version, 1);
    assert_eq!(constants.schema_version, 7);
    assert_eq!(constants.wire_tag_pair_handshake, 0x10);
    assert_eq!(constants.wire_tag_session_handshake, 0x11);
    assert_eq!(constants.wire_tag_transport, 0x20);
    assert_eq!(constants.wire_tag_control_error, 0x7F);
    assert_eq!(constants.noise_protocol_xx, "Noise_XX_25519_AESGCM_SHA256");
    assert_eq!(constants.noise_protocol_ik, "Noise_IK_25519_AESGCM_SHA256");
    assert_eq!(constants.noise_max_message_bytes, 65_535);
    assert_eq!(constants.noise_max_plaintext_bytes, 65_519);

    assert_eq!(
        mobile_wire_tag_from_byte(0x20),
        Some(FfiMobileWireTag::Transport)
    );
    assert_eq!(
        mobile_wire_tag_to_byte(FfiMobileWireTag::ControlError),
        0x7F
    );
    assert_eq!(mobile_wire_tag_from_byte(0x99), None);

    assert_eq!(
        task_derived_status_attention_priority(FfiTaskDerivedStatus::NeedsAttention),
        0
    );
    assert!(task_derived_status_requires_attention(
        FfiTaskDerivedStatus::ReadyToDeliver
    ));
    assert!(!task_derived_status_requires_attention(
        FfiTaskDerivedStatus::Running
    ));

    let make_entry = |runtime_id: &str,
                      task_id: &str,
                      status: FfiTaskDerivedStatus,
                      is_running: bool,
                      online: bool,
                      updated_at: i64| {
        FfiUnifiedInboxEntry {
            key: FfiRuntimeTaskKey {
                runtime_id: runtime_id.to_owned(),
                project_id: "proj-1".to_owned(),
                task_id: task_id.to_owned(),
            },
            runtime_name: runtime_id.to_owned(),
            project_name: "Repo".to_owned(),
            task: FfiMobileTaskSummary {
                id: task_id.to_owned(),
                title: format!("Task {task_id}"),
                status: "open".to_owned(),
                derived_status: status,
                is_running,
                waiting_elicitation_count: 0,
                branch: Some("feat/test".to_owned()),
                attention_reason: None,
                diff_stats: Some(FfiTaskDiffStats {
                    additions: 10,
                    deletions: 2,
                    files_changed: 3,
                }),
                updated_at,
            },
            derived_status: status,
            is_running,
            is_runtime_online: online,
        }
    };

    let merged = merge_cross_device_inbox(vec![
        make_entry(
            "rt-b",
            "t1",
            FfiTaskDerivedStatus::ChecksFailed,
            false,
            false,
            200,
        ),
        make_entry(
            "rt-a",
            "t1",
            FfiTaskDerivedStatus::NeedsAttention,
            false,
            true,
            100,
        ),
        // Duplicate key on rt-a must be deduplicated.
        make_entry(
            "rt-a",
            "t1",
            FfiTaskDerivedStatus::NeedsAttention,
            false,
            true,
            100,
        ),
        make_entry("rt-a", "t2", FfiTaskDerivedStatus::Running, true, true, 300),
    ]);

    assert_eq!(merged.attention.len(), 2);
    assert_eq!(merged.attention[0].key.runtime_id, "rt-a");
    assert_eq!(merged.attention[1].key.runtime_id, "rt-b");
    assert_eq!(merged.running.len(), 1);
    assert_eq!(merged.running[0].key.task_id, "t2");
    // Only rt-a is online, so badge count excludes rt-b offline cache.
    assert_eq!(merged.online_badge_count, 1);
}

#[test]
fn all_24_error_codes_roundtrip_wire_string_and_http_status() {
    assert_eq!(MangosteenErrorCode::ALL.len(), 24);
    for &code in MangosteenErrorCode::ALL {
        let ffi_code = FfiErrorCode::from(code);
        let wire = error_code_wire_string(ffi_code);
        assert_eq!(wire, code.as_str());
        assert_eq!(error_code_from_wire_string(wire), Some(ffi_code));
        assert_eq!(error_code_http_status(ffi_code), code.http_status());
    }
    assert_eq!(
        error_code_from_wire_string("not_a_real_code".to_owned()),
        None
    );
}
