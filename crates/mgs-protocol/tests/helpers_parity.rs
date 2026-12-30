//! Parity tests for pure helper logic: language detection, reply segmentation,
//! release target resolution, git source revision parsing, mobile URI/deep-link parsing,
//! cross-device inbox merging, and elicitation risk classification.

use std::path::Path;

use mgs_protocol::*;

#[test]
fn language_normalization_detection_and_resolution() {
    assert_eq!(DEFAULT_OUTPUT_LANGUAGE, OutputLanguage::Auto);
    assert_eq!(
        normalize_output_language("zh-CN"),
        Some(OutputLanguage::ZhCn)
    );
    assert_eq!(
        normalize_output_language("  en  "),
        Some(OutputLanguage::En)
    );
    assert_eq!(
        normalize_output_language("auto"),
        Some(OutputLanguage::Auto)
    );
    assert_eq!(normalize_output_language("fr"), None);
    assert_eq!(normalize_output_language("zh-cn"), None);

    // Detection parity with tests/core/language.test.ts
    assert_eq!(
        detect_language_from_text(Some("请帮我重构登录模块")),
        ResolvedOutputLanguage::ZhCn
    );
    assert_eq!(
        detect_language_from_text(Some(
            "Please refactor the authentication middleware cleanly"
        )),
        ResolvedOutputLanguage::En
    );
    assert_eq!(
        detect_language_from_text(None),
        ResolvedOutputLanguage::ZhCn
    );
    assert_eq!(
        detect_language_from_text(Some("   ")),
        ResolvedOutputLanguage::ZhCn
    );

    // Code blocks, inline code, and URLs are stripped before counting
    let code_heavy_zh = "请看 ```ts\nconst authenticateUserSession = true;\nfunction validateTokenPayload() {}\n``` 和 `runIntegrationTests` 以及 https://example.com/some/english/path";
    assert_eq!(
        detect_language_from_text(Some(code_heavy_zh)),
        ResolvedOutputLanguage::ZhCn
    );

    // Short English (< 4 Latin words) defaults to zh-CN just like TS
    assert_eq!(
        detect_language_from_text(Some("fix bug now")),
        ResolvedOutputLanguage::ZhCn
    );
    assert_eq!(
        detect_language_from_text(Some("fix the bug now")),
        ResolvedOutputLanguage::En
    );

    // Precedence: project > hub > default ("auto")
    assert_eq!(
        resolve_configured_output_language(Some(OutputLanguage::En), Some(OutputLanguage::ZhCn)),
        OutputLanguage::En
    );
    assert_eq!(
        resolve_configured_output_language(None, Some(OutputLanguage::ZhCn)),
        OutputLanguage::ZhCn
    );
    assert_eq!(
        resolve_configured_output_language(None, None),
        OutputLanguage::Auto
    );
}

#[test]
fn reply_segments_interaction_tools_and_commentary_guards() {
    for name in [
        "question",
        "ask_question",
        "ask_user",
        "ask_user_question",
        "askuserquestion",
        "request_user_input",
        "elicitation",
        "ASK_QUESTION",
        "run ask_question",
        "run   request_user_input",
        "question_1",
        "elicitation-form",
        "ask_user:confirm",
        "ask_user_questions",
    ] {
        assert!(
            is_user_interaction_tool(Some(name)),
            "expected true for {name}"
        );
    }

    for name in [
        "",
        "   ",
        "bash",
        "read_file",
        "mcp__ask_user",
        "questionable",
        "run_question",
    ] {
        assert!(
            !is_user_interaction_tool(Some(name)),
            "expected false for {name}"
        );
    }
    assert!(!is_user_interaction_tool(None));

    // Brief commentary guards
    assert!(is_brief_pre_tool_commentary("   ", Some("bash"), None));
    assert!(is_brief_pre_tool_commentary(
        "我先核对文档和代码。",
        Some("read_file"),
        None
    ));
    assert!(!is_brief_pre_tool_commentary(
        "我先核对文档和代码。",
        Some("ask_question"),
        None
    ));
    assert!(!is_brief_pre_tool_commentary(
        "我先核对文档和代码。",
        Some("ask_question"),
        Some(AssistantMessagePhase::Commentary)
    ));
    assert!(!is_brief_pre_tool_commentary(
        "Short note",
        Some("bash"),
        Some(AssistantMessagePhase::FinalAnswer)
    ));
    assert!(is_brief_pre_tool_commentary(
        "# Heading even with markdown",
        Some("bash"),
        Some(AssistantMessagePhase::Commentary)
    ));

    // Length > 220 chars is substantive
    let long_text = "a".repeat(BRIEF_COMMENTARY_MAX_CHARS + 1);
    assert!(!is_brief_pre_tool_commentary(
        &long_text,
        Some("bash"),
        None
    ));
    let exact_220 = "a".repeat(BRIEF_COMMENTARY_MAX_CHARS);
    assert!(is_brief_pre_tool_commentary(&exact_220, Some("bash"), None));

    // Structural markdown & multi-line guards
    assert!(!is_brief_pre_tool_commentary(
        "Para 1\n\nPara 2",
        Some("bash"),
        None
    ));
    assert!(!is_brief_pre_tool_commentary(
        "Line 1\nLine 2\nLine 3",
        Some("bash"),
        None
    ));
    assert!(is_brief_pre_tool_commentary(
        "Line 1\nLine 2",
        Some("bash"),
        None
    ));
    assert!(!is_brief_pre_tool_commentary(
        "# Heading",
        Some("bash"),
        None
    ));
    assert!(!is_brief_pre_tool_commentary(
        "```rs\nlet x = 1;\n```",
        Some("bash"),
        None
    ));
    assert!(!is_brief_pre_tool_commentary(
        "~~~sh\necho hi\n~~~",
        Some("bash"),
        None
    ));
    assert!(!is_brief_pre_tool_commentary(
        "> quoted",
        Some("bash"),
        None
    ));
    assert!(!is_brief_pre_tool_commentary(
        "- item 1",
        Some("bash"),
        None
    ));
    assert!(!is_brief_pre_tool_commentary(
        "1. ordered",
        Some("bash"),
        None
    ));
    assert!(!is_brief_pre_tool_commentary(
        "| col1 | col2 |",
        Some("bash"),
        None
    ));
    assert!(!is_brief_pre_tool_commentary("||foo|", Some("bash"), None));
    assert!(is_brief_pre_tool_commentary("||", Some("bash"), None));
}

#[test]
fn reply_segments_tracker_and_trace_partitioner_conservation_and_parity() {
    let events = vec![
        RunTraceEvent {
            seq: 1,
            ts: 10,
            payload: RunTraceEventPayload::AssistantMessage {
                turn_index: 1,
                text: "Let me inspect the files.".to_owned(),
                phase: None,
                truncated: None,
            },
        },
        RunTraceEvent {
            seq: 2,
            ts: 20,
            payload: RunTraceEventPayload::ToolStart {
                turn_index: 1,
                call_id: "c1".to_owned(),
                parent_call_id: None,
                tool_name: "read_file".to_owned(),
                category: RunToolCategory::Read,
                summary: "read".to_owned(),
                input_text: None,
                input_truncated: None,
                files_touched: None,
                mgs_command: None,
            },
        },
        RunTraceEvent {
            seq: 3,
            ts: 30,
            payload: RunTraceEventPayload::AssistantMessage {
                turn_index: 1,
                text: "Please choose the deployment target:".to_owned(),
                phase: None,
                truncated: None,
            },
        },
        RunTraceEvent {
            seq: 4,
            ts: 40,
            payload: RunTraceEventPayload::ToolStart {
                turn_index: 1,
                call_id: "c2".to_owned(),
                parent_call_id: None,
                tool_name: "ask_question".to_owned(),
                category: RunToolCategory::Other,
                summary: "ask".to_owned(),
                input_text: None,
                input_truncated: None,
                files_touched: None,
                mgs_command: None,
            },
        },
        RunTraceEvent {
            seq: 5,
            ts: 50,
            payload: RunTraceEventPayload::AssistantMessage {
                turn_index: 1,
                text: "Trailing commentary".to_owned(),
                phase: Some(AssistantMessagePhase::Commentary),
                truncated: None,
            },
        },
        RunTraceEvent {
            seq: 6,
            ts: 60,
            payload: RunTraceEventPayload::AssistantMessage {
                turn_index: 1,
                text: "All done!".to_owned(),
                phase: Some(AssistantMessagePhase::FinalAnswer),
                truncated: None,
            },
        },
    ];

    let mut tracker = ReplySegmentTracker::new();
    for ev in &events {
        match &ev.payload {
            RunTraceEventPayload::AssistantMessage { text, phase, .. } => {
                tracker.push_assistant_message(text, *phase);
            }
            RunTraceEventPayload::ToolStart { tool_name, .. } => {
                tracker.on_tool_call(Some(tool_name));
            }
            _ => {}
        }
    }

    let partitioned = partition_trace_assistant_messages(&events);
    assert_eq!(
        partitioned.commentary_notes.len() + partitioned.answer_segments.len(),
        partitioned.all_assistant_messages.len()
    );
    assert_eq!(
        partitioned.commentary_notes,
        vec!["Let me inspect the files.", "Trailing commentary"]
    );
    assert_eq!(
        partitioned.answer_segments,
        vec!["Please choose the deployment target:", "All done!"]
    );
    assert_eq!(
        tracker.build_reply(),
        "Please choose the deployment target:\n\nAll done!"
    );

    assert_eq!(find_next_tool_name_after(&events, 0), Some("read_file"));
    assert_eq!(find_next_tool_name_after(&events, 2), Some("ask_question"));
    assert_eq!(find_next_tool_name_after(&events, 4), None);

    // Fallback commentary when interrupted before any answer
    tracker.reset();
    tracker.push_assistant_message(
        "Checking status...",
        Some(AssistantMessagePhase::Commentary),
    );
    tracker.on_tool_call(Some("bash"));
    let fallback = tracker.build_reply();
    assert_eq!(fallback, "Checking status...");
    assert!(is_fallback_commentary_reply(
        &fallback,
        false,
        false,
        &["Checking status..."]
    ));
    assert!(!is_fallback_commentary_reply(
        &fallback,
        true,
        false,
        &["Checking status..."]
    ));

    // Prose prefix matching & stripping
    let full = "First paragraph.\n\nSecond paragraph.\n\nFinal conclusion.";
    let m = match_rendered_prose_prefix(full, &["First paragraph.", "Second paragraph."]);
    assert!(m.matched_all);
    assert_eq!(m.remaining, "Final conclusion.");
    assert_eq!(
        strip_rendered_prose_prefix(full, &["First paragraph."]),
        "Second paragraph.\n\nFinal conclusion."
    );

    let mismatch = match_rendered_prose_prefix(full, &["Non-matching prefix"]);
    assert!(!mismatch.matched_all);
    assert_eq!(mismatch.remaining, full);
}

#[test]
fn runtime_binary_release_targets_and_revision_helpers() {
    assert_eq!(DEFAULT_GITHUB_REPO, "Jackie733/mangosteen");

    // Node.js identifiers (matches tests/core/windows_native.test.ts)
    assert_eq!(
        resolve_release_target_name("win32", "x64"),
        Some("mgs-windows-x64.exe")
    );
    assert_eq!(
        resolve_release_target_name("win32", "arm64"),
        Some("mgs-windows-arm64.exe")
    );
    assert_eq!(
        resolve_release_target_name("darwin", "arm64"),
        Some("mgs-darwin-arm64")
    );
    assert_eq!(
        resolve_release_target_name("darwin", "x64"),
        Some("mgs-darwin-x64")
    );
    assert_eq!(
        resolve_release_target_name("linux", "x64"),
        Some("mgs-linux-x64")
    );
    assert_eq!(
        resolve_release_target_name("linux", "arm64"),
        Some("mgs-linux-arm64")
    );

    // Rust std::env::consts identifiers
    assert_eq!(
        resolve_release_target_name("windows", "x86_64"),
        Some("mgs-windows-x64.exe")
    );
    assert_eq!(
        resolve_release_target_name("macos", "aarch64"),
        Some("mgs-darwin-arm64")
    );
    assert_eq!(
        resolve_release_target_name("linux", "x86_64"),
        Some("mgs-linux-x64")
    );
    assert_eq!(resolve_release_target_name("freebsd", "x64"), None);

    // Revision parsing
    let sha1 = "0123456789ABCDEF0123456789abcdef01234567";
    let sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert!(is_valid_git_revision(sha1));
    assert!(is_valid_git_revision(sha256));
    assert!(!is_valid_git_revision("012345"));
    assert!(!is_valid_git_revision(&"g".repeat(40)));

    assert_eq!(
        parse_source_revision_output(&format!("\n{sha1}\n")),
        Some(sha1.to_ascii_lowercase())
    );
    // Nested subdirectory must be rejected
    assert_eq!(
        parse_source_revision_output(&format!("subdir/\n{sha1}\n")),
        None
    );
    assert_eq!(short_revision(sha1), "0123456789AB");
    assert_eq!(
        short_revision("提交版本测试一二三四五六七八九"),
        "提交版本测试一二三四五六"
    );

    // Current repo root should resolve a valid revision
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let rev = read_source_revision(repo_root);
    assert!(rev.as_deref().is_some_and(is_valid_git_revision));
}

#[test]
fn mobile_pairing_uri_deep_link_inbox_and_risk_helpers() {
    // 32-byte key encoded as Base64URL (43 chars unpadded: 32 zero bytes -> 43 'A's)
    let rpk = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    let uri = build_pairing_uri(
        "rt-ubuntu-1",
        rpk,
        "inv-abcdef1234567890",
        Some("wss://relay.example.com/v1"),
        Some("192.168.1.5:4318"),
    );
    let parsed = parse_pairing_uri(&uri).unwrap();
    assert_eq!(parsed.version, 1);
    assert_eq!(parsed.runtime_id, "rt-ubuntu-1");
    assert_eq!(parsed.runtime_public_key, [0u8; 32]);
    assert_eq!(parsed.invite_id, "inv-abcdef1234567890");
    assert_eq!(
        parsed.relay_url.as_deref(),
        Some("wss://relay.example.com/v1")
    );
    assert_eq!(parsed.lan_address.as_deref(), Some("192.168.1.5:4318"));

    // Protocol mismatch error code on v=2
    let bad_ver = parse_pairing_uri(&format!("mangosteen://pair#v=2&rid=r&rpk={rpk}&inv=i"));
    assert_eq!(
        bad_ver.unwrap_err().code,
        MangosteenErrorCode::ProtocolMismatch
    );

    // Invalid key length
    let bad_key = parse_pairing_uri("mangosteen://pair#v=1&rid=r&rpk=AAAA&inv=i");
    assert_eq!(bad_key.unwrap_err().code, MangosteenErrorCode::InvalidInput);

    // Deep links (matches iOS ProtocolTests.swift)
    assert_eq!(
        MobileDeepLink::parse(
            "mangosteen://open?v=1&rid=rt-ubuntu-1&pid=proj-1&tid=task-abc123&eid=ELI-1&kind=approval"
        ),
        Some(MobileDeepLink::OpenTask {
            runtime_id: "rt-ubuntu-1".to_owned(),
            project_id: Some("proj-1".to_owned()),
            task_id: "task-abc123".to_owned(),
            elicitation_id: Some("ELI-1".to_owned()),
            kind: Some("approval".to_owned()),
        })
    );
    assert_eq!(
        MobileDeepLink::parse("mangosteen://compose?text=hello&pid=proj-1"),
        Some(MobileDeepLink::ComposeDraft {
            text: "hello".to_owned(),
            project_id: Some("proj-1".to_owned()),
            runtime_id: None,
        })
    );

    // Forbidden mobile paths
    assert!(is_forbidden_mobile_path("/v1/hub/mcp"));
    assert!(is_forbidden_mobile_path("/v1/hub/restart"));
    assert!(is_forbidden_mobile_path("/v1/fs/read"));
    assert!(is_forbidden_mobile_path("/v1/projects/p1/terminals/t1"));
    assert!(is_forbidden_mobile_path("/ws/terminal"));
    assert!(is_forbidden_mobile_path("/v1/nodes/n1/tasks"));
    assert!(!is_forbidden_mobile_path("/v1/snapshot"));
    assert!(!is_forbidden_mobile_path("/v1/projects/p1/tasks"));

    // Cross-device inbox merge (matches iOS ProtocolTests.swift)
    let ubuntu_task = UnifiedInboxEntry {
        key: RuntimeTaskKey {
            runtime_id: "rt-ubuntu".to_owned(),
            project_id: "demo".to_owned(),
            task_id: "task-111111".to_owned(),
        },
        runtime_name: "Ubuntu".to_owned(),
        project_name: "Mangosteen".to_owned(),
        task: MobileTaskSummary {
            id: "task-111111".to_owned(),
            title: "Ubuntu Task".to_owned(),
            status: "open".to_owned(),
            derived_status: TaskDerivedStatus::NeedsAttention,
            is_running: true,
            waiting_elicitation_count: 1,
            branch: None,
            attention_reason: None,
            diff_stats: None,
            updated_at: 100,
        },
        derived_status: TaskDerivedStatus::NeedsAttention,
        is_running: true,
        is_runtime_online: true,
    };
    let wsl_task = UnifiedInboxEntry {
        key: RuntimeTaskKey {
            runtime_id: "rt-wsl".to_owned(),
            project_id: "demo".to_owned(),
            task_id: "task-111111".to_owned(),
        },
        runtime_name: "Windows WSL".to_owned(),
        project_name: "Mangosteen".to_owned(),
        task: MobileTaskSummary {
            id: "task-111111".to_owned(),
            title: "WSL Task".to_owned(),
            status: "open".to_owned(),
            derived_status: TaskDerivedStatus::ChecksFailed,
            is_running: false,
            waiting_elicitation_count: 0,
            branch: None,
            attention_reason: None,
            diff_stats: None,
            updated_at: 200,
        },
        derived_status: TaskDerivedStatus::ChecksFailed,
        is_running: false,
        is_runtime_online: false,
    };
    let merged = merge_cross_device_inbox(&[wsl_task, ubuntu_task.clone(), ubuntu_task]);
    assert_eq!(merged.attention.len(), 2);
    assert_eq!(merged.attention[0].key.runtime_id, "rt-ubuntu");
    assert_eq!(merged.attention[1].key.runtime_id, "rt-wsl");
    assert_eq!(merged.online_badge_count, 1);

    // Elicitation risk classification
    let high_risk = PendingElicitationItem {
        elicitation_id: "ELI-1".to_owned(),
        run_id: "run-1".to_owned(),
        root: String::new(),
        project_id: Some("p1".to_owned()),
        task_id: "task-1".to_owned(),
        action: AgentAction::Turn,
        harness: "codex".to_owned(),
        tool_call_id: None,
        mode: Some(ElicitationMode::Form),
        source: Some(ElicitationSource::AcpElicitation),
        url: None,
        server_name: None,
        message: "允许联网运行回归测试？".to_owned(),
        fields: vec![],
        requested_at: 1000,
    };
    assert_eq!(
        classify_elicitation_risk(&high_risk),
        ElicitationRiskLevel::HighRisk
    );

    let standard_item = PendingElicitationItem {
        elicitation_id: "ELI-2".to_owned(),
        run_id: "run-1".to_owned(),
        root: String::new(),
        project_id: Some("p1".to_owned()),
        task_id: "task-1".to_owned(),
        action: AgentAction::Turn,
        harness: "codex".to_owned(),
        tool_call_id: None,
        mode: Some(ElicitationMode::Form),
        source: Some(ElicitationSource::CodexUserInput),
        url: None,
        server_name: None,
        message: "Choose sidebar layout".to_owned(),
        fields: vec![ElicitationField {
            key: "layout".to_owned(),
            kind: ElicitationFieldKind::SingleSelect,
            header: Some("Layout".to_owned()),
            title: "Default layout".to_owned(),
            description: None,
            required: true,
            options: Some(vec![ElicitationOption {
                value: "rail".to_owned(),
                label: "Auto-collapse".to_owned(),
                description: None,
                recommended: Some(true),
            }]),
            default_value: None,
            custom_field_key: Some("layout_custom".to_owned()),
            custom_placeholder: None,
            custom_replaces_selection: Some(true),
            secret: None,
            format: None,
            min_length: None,
            max_length: None,
            min_items: None,
            max_items: None,
            minimum: None,
            maximum: None,
            integer: None,
        }],
        requested_at: 1000,
    };
    assert_eq!(
        classify_elicitation_risk(&standard_item),
        ElicitationRiskLevel::Standard
    );

    // Project allowlist enforcement
    let allowlist_client = MobileClientRecord {
        id: "mob-aabbccdd".to_owned(),
        name: "iPhone".to_owned(),
        public_key_b64: rpk.to_owned(),
        fingerprint: "0000".to_owned(),
        policy: MobileClientPolicy {
            project_scope: MobileProjectScope::Allowlist,
            allowed_project_ids: vec!["proj-1".to_owned()],
            ..MobileClientPolicy::default()
        },
        created_at: 1000,
        last_seen_at: None,
    };
    assert!(is_project_allowed_for_mobile_client(
        &allowlist_client,
        "proj-1"
    ));
    assert!(!is_project_allowed_for_mobile_client(
        &allowlist_client,
        "proj-2"
    ));
}

#[test]
fn review_effective_verdict_and_pr_link_conversions() {
    assert_eq!(resolve_effective_review_verdict(None), None);

    let mut report = ReviewReport {
        evidence: None,
        id: "rev-1".to_owned(),
        reviewer_harness: "codex".to_owned(),
        reviewer_model: "gpt-5.3-codex".to_owned(),
        verdict: ReviewVerdict::Block,
        summary: "Found issues".to_owned(),
        markdown: "## Issues".to_owned(),
        verification_note: None,
        findings: Some(vec![
            ReviewFinding {
                id: "f1".to_owned(),
                severity: ReviewFindingSeverity::High,
                title: "Issue 1".to_owned(),
                detail: None,
                files: None,
                suggestion: None,
                disposition: Some(ReviewFindingDisposition::Waived),
                waived_reason: Some("Accepted".to_owned()),
                waived_at: Some(1000),
            },
            ReviewFinding {
                id: "f2".to_owned(),
                severity: ReviewFindingSeverity::Low,
                title: "Issue 2".to_owned(),
                detail: None,
                files: None,
                suggestion: None,
                disposition: None,
                waived_reason: None,
                waived_at: None,
            },
        ]),
        verified_checks: None,
        reviewed_code_tree_hash: None,
        reviewed_base_branch_head: None,
        reviewed_commit: None,
        reviewer_session_id: None,
        reviewed_at: 1000,
    };
    // One open finding -> stays Block
    assert_eq!(
        resolve_effective_review_verdict(Some(&report)),
        Some(ReviewVerdict::Block)
    );
    // Waive second finding -> becomes Pass
    report.findings.as_mut().unwrap()[1].disposition = Some(ReviewFindingDisposition::Waived);
    assert_eq!(
        resolve_effective_review_verdict(Some(&report)),
        Some(ReviewVerdict::Pass)
    );
    // Empty findings -> preserves original verdict
    report.findings = Some(vec![]);
    assert_eq!(
        resolve_effective_review_verdict(Some(&report)),
        Some(ReviewVerdict::Block)
    );

    let remote = RemotePrLink {
        number: 9,
        provider_id: Some(900),
        url: "https://github.com/org/repo/pull/9".to_owned(),
        title: "PR 9".to_owned(),
        head_branch: "task/abc".to_owned(),
        base_branch: "main".to_owned(),
        state: PrState::Open,
        merged_at: None,
        merge_commit: None,
        head_ref_oid: None,
        ci_status: Some(CiStatus::Success),
        ci_failed_names: None,
        last_synced_at: 2000,
    };
    let task_pr = TaskPrLink::from_remote(
        GitRemoteProvider::Github,
        "org/repo".to_owned(),
        remote.clone(),
    );
    assert_eq!(RemotePrLink::from(task_pr), remote);
}
