//! Cross-language JSON roundtrip parity tests verifying that Rust deserializes real
//! TypeScript-formatted & iOS Swift-formatted JSON fixtures and re-serializes identically.

#![recursion_limit = "256"]

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use mgs_protocol::*;

fn assert_json_roundtrip<T>(fixture: Value) -> T
where
    T: DeserializeOwned + Serialize,
{
    let parsed: T = serde_json::from_value(fixture.clone())
        .unwrap_or_else(|err| panic!("failed to deserialize fixture: {err}\nfixture: {fixture}"));
    let reserialized = serde_json::to_value(&parsed)
        .unwrap_or_else(|err| panic!("failed to serialize value: {err}"));
    assert_eq!(reserialized, fixture, "JSON roundtrip mismatch");
    parsed
}

#[test]
fn all_24_error_codes_and_http_statuses_match_typescript() {
    let expected: &[(MangosteenErrorCode, &str, u16)] = &[
        (MangosteenErrorCode::NotInitialized, "not_initialized", 404),
        (
            MangosteenErrorCode::AlreadyInitialized,
            "already_initialized",
            500,
        ),
        (MangosteenErrorCode::InvalidPath, "invalid_path", 400),
        (
            MangosteenErrorCode::SymlinkNotAllowed,
            "symlink_not_allowed",
            400,
        ),
        (MangosteenErrorCode::InvalidInput, "invalid_input", 400),
        (MangosteenErrorCode::Forbidden, "forbidden", 403),
        (
            MangosteenErrorCode::PayloadTooLarge,
            "payload_too_large",
            413,
        ),
        (MangosteenErrorCode::NotFound, "not_found", 404),
        (
            MangosteenErrorCode::RevisionConflict,
            "revision_conflict",
            409,
        ),
        (MangosteenErrorCode::Conflict, "conflict", 409),
        (MangosteenErrorCode::AlreadyRunning, "already_running", 409),
        (
            MangosteenErrorCode::RuntimeAlreadyRunning,
            "runtime_already_running",
            409,
        ),
        (
            MangosteenErrorCode::InvalidTransition,
            "invalid_transition",
            409,
        ),
        (
            MangosteenErrorCode::ApprovalRequired,
            "approval_required",
            500,
        ),
        (
            MangosteenErrorCode::AcceptanceGateFailed,
            "acceptance_gate_failed",
            500,
        ),
        (MangosteenErrorCode::CorruptRecord, "corrupt_record", 422),
        (
            MangosteenErrorCode::CapabilityUnsupported,
            "capability_unsupported",
            501,
        ),
        (
            MangosteenErrorCode::UnsupportedSchema,
            "unsupported_schema",
            500,
        ),
        (MangosteenErrorCode::SchemaMismatch, "schema_mismatch", 409),
        (MangosteenErrorCode::LockTimeout, "lock_timeout", 409),
        (MangosteenErrorCode::NodeOffline, "node_offline", 503),
        (
            MangosteenErrorCode::NodeUnreachable,
            "node_unreachable",
            502,
        ),
        (
            MangosteenErrorCode::ProtocolMismatch,
            "protocol_mismatch",
            426,
        ),
        (
            MangosteenErrorCode::ExecutionFailed,
            "execution_failed",
            500,
        ),
    ];

    assert_eq!(expected.len(), 24);
    assert_eq!(MangosteenErrorCode::ALL.len(), 24);

    for &(code, wire, status) in expected {
        assert_eq!(code.as_str(), wire);
        assert_eq!(code.to_string(), wire);
        assert_eq!(code.http_status(), status);
        let v = serde_json::to_value(code).unwrap();
        assert_eq!(v, json!(wire));
        let back: MangosteenErrorCode = serde_json::from_value(v).unwrap();
        assert_eq!(back, code);
    }

    // MangosteenError serialization parity with MangosteenError.prototype.toJSON()
    let err_no_details = MangosteenError::new(MangosteenErrorCode::NotFound, "任务不存在");
    assert_eq!(err_no_details.http_status(), 404);
    assert_eq!(err_no_details.to_string(), "任务不存在");
    assert_eq!(
        serde_json::to_value(&err_no_details).unwrap(),
        json!({ "code": "not_found", "message": "任务不存在" })
    );

    let err_with_details = MangosteenError::new(MangosteenErrorCode::RevisionConflict, "版本冲突")
        .with_detail("expected", json!(3))
        .with_detail("actual", json!(4));
    assert_eq!(err_with_details.http_status(), 409);
    assert_json_roundtrip::<MangosteenError>(json!({
        "code": "revision_conflict",
        "message": "版本冲突",
        "details": { "expected": 3, "actual": 4 }
    }));

    assert_json_roundtrip::<ErrorEnvelope>(json!({
        "error": {
            "code": "protocol_mismatch",
            "message": "upgrade required"
        }
    }));
}

#[test]
fn shared_constants_match_typescript() {
    assert_eq!(SCHEMA_VERSION, 7);
    assert_eq!(MANGOSTEEN_DIR, ".mangosteen");
    assert_eq!(MAX_PLAN_BYTES, 256 * 1024);
    assert_eq!(LIVING_HANDOFF_MAX_BYTES, 48 * 1024);
    assert_eq!(MAX_HANDOFF_BYTES, 128 * 1024);
    assert_eq!(MAX_TASK_BYTES, 2 * 1024 * 1024);
    assert_eq!(MAX_TASK_MESSAGES, 400);
    assert_eq!(MAX_QUEUED_TURNS, 24);
    assert_eq!(MAX_AGENT_RUNS, 100);
    assert_eq!(MAX_CHECK_LOG_BYTES, 512 * 1024);
    assert_eq!(MAX_RUN_LOG_BYTES, 4 * 1024 * 1024);
    assert_eq!(MAX_RUN_TRACE_BYTES, 8 * 1024 * 1024);
    assert_eq!(MAX_TOOL_INPUT_BYTES, 16 * 1024);
    assert_eq!(MAX_TOOL_OUTPUT_BYTES, 32 * 1024);
    assert_eq!(MAX_TRACE_TEXT_BYTES, 64 * 1024);
    assert_eq!(MAX_TITLE_CHARS, 120);
    assert_eq!(MAX_REASON_CHARS, 2000);
    assert_eq!(LARGE_PASTE_THRESHOLD_BYTES, 32 * 1024);
    assert_eq!(MAX_ATTACHMENT_BYTES, 10 * 1024 * 1024);
    assert_eq!(MAX_ATTACHMENTS_PER_ITEM, 12);
    assert_eq!(MAX_TASK_ATTACHMENTS, 120);
    assert_eq!(MAX_ATTACHMENT_TOTAL_BYTES, 20 * 1024 * 1024);
    assert_eq!(MAX_ATTACHMENT_NAME_CHARS, 120);
    assert_eq!(MAX_ATTACHMENT_CAPTION_CHARS, 2000);
    assert_eq!(MAX_PASTE_BLOCKS, 16);
    assert_eq!(GENERAL_WORKSPACE_ID, "__general__");
    assert_eq!(GENERAL_WORKSPACE_NAME, "通用会话");
    assert_eq!(HUB_PROTOCOL_VERSION, 1);
    assert_eq!(MOBILE_PROTOCOL_VERSION, 1);
}

#[test]
fn project_metadata_roundtrip_and_legacy_field_tolerance() {
    let fixture = json!({
        "schemaVersion": 7,
        "projectId": "proj-demo01",
        "kind": "project",
        "name": "Mangosteen",
        "privacyMode": "local",
        "outputLanguage": "zh-CN",
        "shell": "git-bash",
        "checks": {
            "commands": [
                {
                    "id": "typecheck",
                    "name": "TypeScript",
                    "command": "bun run typecheck",
                    "matchPaths": ["src/**/*.ts", "src/**/*.tsx"]
                }
            ],
            "failFast": true
        },
        "github": {
            "repo": "Jackie733/mangosteen",
            "defaultBaseBranch": "main"
        },
        "worktree": {
            "enabled": true,
            "copyFiles": [".env.local"],
            "setupScript": "bun install --offline",
            "previewCommand": "bun run dev",
            "autoCleanupIdleHours": 24
        },
        "createdAt": 1735600000000_i64,
        "updatedAt": 1735600100000_i64
    });
    let parsed: ProjectMetadata = assert_json_roundtrip(fixture);
    assert_eq!(parsed.output_language, Some(OutputLanguage::ZhCn));
    assert_eq!(parsed.shell, Some(ProjectShellPreference::GitBash));

    // Legacy project.json with removed routing/automation/gitee/runOnAutoCheck fields
    let legacy = json!({
        "schemaVersion": 7,
        "projectId": "proj-legacy",
        "name": "Legacy",
        "privacyMode": "tracked",
        "routing": { "default": "codex" },
        "automation": { "autoCheck": true, "autoHeal": false },
        "gitee": { "repo": "org/repo" },
        "checks": {
            "commands": [
                {
                    "id": "test",
                    "name": "Test",
                    "command": "bun test",
                    "runOnAutoCheck": true
                }
            ]
        },
        "createdAt": 1700000000000_i64,
        "updatedAt": 1700000001000_i64
    });
    let parsed_legacy: ProjectMetadata = serde_json::from_value(legacy).unwrap();
    let cleaned = serde_json::to_value(&parsed_legacy).unwrap();
    assert!(cleaned.get("routing").is_none());
    assert!(cleaned.get("automation").is_none());
    assert!(cleaned.get("gitee").is_none());
    assert!(
        cleaned["checks"]["commands"][0]
            .get("runOnAutoCheck")
            .is_none()
    );
}

#[test]
fn task_state_full_ts_fixture_roundtrip() {
    let fixture = json!({
        "schemaVersion": 7,
        "id": "task-a1b2c3d4e5",
        "title": "Implement mgs-protocol crate",
        "titleSource": "user",
        "status": "open",
        "pinned": true,
        "revision": 12,
        "mode": "auto",
        "tier": "sota",
        "worktree": {
            "enabled": true,
            "branchMode": "spawn",
            "branchOwned": true,
            "path": "/home/user/.mangosteen-hub/worktrees/abc/task-a1b2c3d4e5",
            "branch": "task/a1b2c3d4e5",
            "baseBranch": "main",
            "baseRef": "refs/heads/main",
            "baseHead": "0123456789abcdef0123456789abcdef01234567",
            "setupStatus": "ok",
            "copiedFiles": [".env.local"]
        },
        "messages": [
            {
                "id": "msg-01",
                "role": "user",
                "at": 1735600001000_i64,
                "text": "Port protocol types to Rust",
                "mode": "auto",
                "attachments": [
                    {
                        "id": "ATT-m1a2b3-x1y2z3",
                        "name": "spec.md",
                        "mimeType": "text/markdown",
                        "size": 2048,
                        "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                        "addedAt": 1735600000500_i64,
                        "source": "user",
                        "caption": "Protocol spec"
                    }
                ],
                "mentions": [
                    { "path": "src/core/types.ts", "startLine": 1, "endLine": 50 }
                ],
                "pasteBlocks": [
                    { "start": 0, "end": 20, "lineCount": 3, "kind": "code" }
                ],
                "slashCommand": "plan",
                "skillName": "rust-parity",
                "checkpoint": {
                    "gitCommit": "1111111111111111111111111111111111111111",
                    "baseHead": "0123456789abcdef0123456789abcdef01234567",
                    "worktreeBaseHead": "0123456789abcdef0123456789abcdef01234567",
                    "indexTree": "2222222222222222222222222222222222222222",
                    "refName": "refs/mangosteen/checkpoints/task-a1b2c3d4e5/msg-01",
                    "codeTreeHash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                    "planHash": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                    "capturedAt": 1735600001000_i64
                }
            },
            {
                "id": "msg-02",
                "role": "assistant",
                "at": 1735600015000_i64,
                "text": "Done implementing all modules.",
                "mode": "auto",
                "runId": "run-01",
                "harness": "codex",
                "model": "gpt-5.3-codex",
                "effectiveModel": "gpt-5.3-codex",
                "modelFallback": false,
                "stepsSummary": {
                    "thinkingMs": 1200,
                    "readFiles": 14,
                    "editedFiles": ["crates/mgs-protocol/src/lib.rs"],
                    "editedFilesCount": 1,
                    "commandsRun": 3,
                    "commandsFailed": 0,
                    "totalTools": 18
                },
                "blocks": [
                    {
                        "kind": "prose",
                        "text": "Checking TS sources first.",
                        "commentary": true
                    },
                    {
                        "kind": "steps",
                        "summary": {
                            "readFiles": 14,
                            "editedFiles": ["crates/mgs-protocol/src/lib.rs"],
                            "commandsRun": 3,
                            "commandsFailed": 0,
                            "totalTools": 18
                        }
                    },
                    {
                        "kind": "question",
                        "callId": "call-q1",
                        "title": "Select target crate",
                        "answerSummary": "mgs-protocol",
                        "durationMs": 4500
                    }
                ],
                "questions": [
                    {
                        "key": "scope",
                        "kind": "single_select",
                        "header": "Scope",
                        "title": "Include iOS models?",
                        "required": true,
                        "options": [
                            { "value": "yes", "label": "Yes", "recommended": true }
                        ],
                        "defaultValue": "yes",
                        "customFieldKey": "scope_custom",
                        "customReplacesSelection": true
                    }
                ]
            },
            {
                "id": "msg-03",
                "role": "reviewer",
                "at": 1735600020000_i64,
                "text": "Review passed with 1 waived note.",
                "reviewReport": {
                    "evidence": {
                        "dispatchSeq": 3,
                        "baselineHead": "0123456789abcdef0123456789abcdef01234567",
                        "requirements": "100% wire parity",
                        "scope": "crates/mgs-protocol/**",
                        "coverage": "full"
                    },
                    "id": "rev-01",
                    "reviewerHarness": "agy",
                    "reviewerModel": "claude-opus-4-6",
                    "verdict": "concern",
                    "summary": "Minor naming suggestion",
                    "markdown": "## Summary\nLooks solid.",
                    "verificationNote": "cargo test -p mgs-protocol passed",
                    "findings": [
                        {
                            "id": "f-1",
                            "severity": "low",
                            "title": "Optional doc comment",
                            "detail": "Add doc comment on helper",
                            "files": ["crates/mgs-protocol/src/lib.rs"],
                            "suggestion": "Document re-exports",
                            "disposition": "waived",
                            "waivedReason": "Self-explanatory",
                            "waivedAt": 1735600025000_i64
                        }
                    ],
                    "verifiedChecks": [
                        {
                            "name": "cargo test",
                            "status": "passed",
                            "method": "cli",
                            "evidence": "42 passed"
                        }
                    ],
                    "reviewedCodeTreeHash": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
                    "reviewedBaseBranchHead": "0123456789abcdef0123456789abcdef01234567",
                    "reviewedCommit": "3333333333333333333333333333333333333333",
                    "reviewerSessionId": "sess-rev-1",
                    "reviewedAt": 1735600020000_i64
                },
                "consultation": {
                    "id": "cons-01",
                    "oracleHarness": "agy",
                    "oracleModel": "gemini-3-pro",
                    "question": "Flatten or duplicate TaskSummary?",
                    "summary": "Flatten with Deref",
                    "markdown": "Use `#[serde(flatten)]`.",
                    "recommendations": [
                        { "id": "rec-1", "title": "Flatten TaskIndexEntry", "files": ["crates/mgs-protocol/src/task.rs"] }
                    ],
                    "consultedCodeTreeHash": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
                    "consultedAt": 1735600022000_i64
                },
                "checksSnapshot": {
                    "id": "chk-snap-1",
                    "ranAt": 1735600023000_i64,
                    "codeTreeHash": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
                    "baseBranchHead": "0123456789abcdef0123456789abcdef01234567",
                    "allPassed": true,
                    "partial": false,
                    "applicableCount": 1,
                    "results": [
                        {
                            "id": "chk-res-1",
                            "checkId": "cargo-test",
                            "name": "Cargo Test",
                            "command": "cargo test -p mgs-protocol",
                            "passed": true,
                            "outcome": "passed",
                            "reusedFromRun": true,
                            "exitCode": 0,
                            "timedOut": false,
                            "durationMs": 850,
                            "outputPreview": "test result: ok.",
                            "logPath": "checks/chk-res-1.log",
                            "ranAt": 1735600023000_i64
                        }
                    ]
                },
                "delegation": {
                    "kind": "research",
                    "status": "succeeded",
                    "delegatedByRunId": "run-01",
                    "sourceMessageId": "msg-01",
                    "dispatchSeq": 2,
                    "commit": "3333333333333333333333333333333333333333",
                    "tree": "4444444444444444444444444444444444444444",
                    "baseline": "0123456789abcdef0123456789abcdef01234567",
                    "tip": "3333333333333333333333333333333333333333",
                    "files": ["src/core/types.ts"],
                    "objective": "Legacy M5 archive check",
                    "needsVerification": false
                }
            }
        ],
        "queuedTurns": [
            {
                "id": "qt-01",
                "createdAt": 1735600030000_i64,
                "text": "Run clippy next",
                "mode": "plan",
                "runnerOverride": {
                    "harness": "codex",
                    "model": "gpt-5.3-codex",
                    "reasoningEffort": "high"
                },
                "slashCommand": "check"
            }
        ],
        "runs": [
            {
                "reviewInput": {
                    "sourceMessageId": "msg-01",
                    "codeTreeHash": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
                    "baselineHead": "0123456789abcdef0123456789abcdef01234567",
                    "baseBranchHead": "0123456789abcdef0123456789abcdef01234567",
                    "nativeReadOnly": true,
                    "snapshot": {
                        "runId": "run-00",
                        "commit": "3333333333333333333333333333333333333333",
                        "manifestHash": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
                        "requirements": "100% parity",
                        "scope": "crates/mgs-protocol",
                        "coverage": "full"
                    }
                },
                "reviewRetry": {
                    "retryOfRunId": "run-00",
                    "idempotencyKey": "retry-key-12345678",
                    "requestHash": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
                },
                "id": "run-01",
                "taskId": "task-a1b2c3d4e5",
                "action": "turn",
                "harness": "codex",
                "model": "gpt-5.3-codex",
                "status": "succeeded",
                "startedAt": 1735600001000_i64,
                "endedAt": 1735600015000_i64,
                "exitCode": 0,
                "durationMs": 14000,
                "logPath": "runs/run-01.log",
                "quotaPool": "codex:subscription",
                "billingMode": "subscription",
                "dispatchReason": "user",
                "handoffMode": "first_run",
                "usage": {
                    "inputTokens": 5000,
                    "uncachedInputTokens": 3000,
                    "cacheReadTokens": 2000,
                    "cacheWriteTokens": 0,
                    "outputTokens": 1200,
                    "reasoningTokens": 400,
                    "totalTokens": 6200
                },
                "usageSource": "reported",
                "cost": {
                    "apiCostUsd": 0.0,
                    "equivalentCostUsd": 0.125,
                    "billingMode": "subscription",
                    "costSource": "estimated",
                    "quotaPool": "codex:subscription",
                    "currency": "USD"
                },
                "turnsCount": 2,
                "toolCallsCount": 18,
                "toolErrorCount": 0,
                "compactionCount": 0,
                "peakContextTokens": 12000,
                "contextWindow": 200000,
                "llmDurationMs": 9000,
                "toolDurationMs": 5000,
                "ttftMs": 450,
                "codeChanged": true,
                "wipCommitHash": "3333333333333333333333333333333333333333",
                "tracePath": "runs/run-01.events.jsonl",
                "contextPath": "runs/run-01.context.json",
                "traceTruncated": false,
                "rewound": false,
                "healthWarnings": []
            }
        ],
        "providerSessions": {
            "codex::gpt-5.3-codex": {
                "harness": "codex",
                "model": "gpt-5.3-codex",
                "sessionId": "thr-1234",
                "lastSyncedMessageId": "msg-02",
                "lastSyncedRunId": "run-01",
                "lastSyncedAt": 1735600015000_i64,
                "lastDispatchId": "disp-1",
                "dispatchSeq": 3,
                "healthy": true,
                "lastSyncedMode": "auto",
                "lastSyncedOutputLanguage": "zh-CN",
                "reuseKey": "9999999999999999999999999999999999999999999999999999999999999999"
            }
        },
        "nextDispatchSeq": 4,
        "latestChecks": null,
        "latestReview": null,
        "delivery": {
            "deliveredAt": 1735600050000_i64,
            "mode": "pr",
            "commitHash": "3333333333333333333333333333333333333333",
            "shortHash": "3333333",
            "commitMessage": "feat(protocol): port mgs-protocol",
            "targetBranch": "main",
            "filesCount": 14,
            "codeTreeHash": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
            "pushedToRemote": true,
            "pushRemote": "origin",
            "pushedAt": 1735600049000_i64,
            "pr": {
                "provider": "github",
                "repo": "Jackie733/mangosteen",
                "number": 42,
                "url": "https://github.com/Jackie733/mangosteen/pull/42",
                "title": "feat(protocol): port mgs-protocol",
                "headBranch": "task/a1b2c3d4e5",
                "baseBranch": "main",
                "state": "open",
                "ciStatus": "success",
                "lastSyncedAt": 1735600051000_i64
            }
        },
        "attachments": [],
        "compactedFiles": {
            "modified": ["crates/mgs-protocol/src/lib.rs"],
            "read": ["src/core/types.ts"]
        },
        "promotedTo": [
            {
                "projectId": "proj-demo01",
                "projectName": "Mangosteen",
                "taskId": "task-ff00112233",
                "taskTitle": "Follow-up task",
                "promotedAt": 1735600060000_i64
            }
        ],
        "handedOffFrom": {
            "taskId": "task-0000000000",
            "taskTitle": "Origin task",
            "branch": "task/0000000000",
            "handedOffAt": 1735599999000_i64,
            "originMode": "current_branch"
        },
        "handedOffTo": [
            {
                "taskId": "task-9999999999",
                "taskTitle": "Child task",
                "handedOffAt": 1735600070000_i64
            }
        ],
        "createdAt": 1735600000000_i64,
        "updatedAt": 1735600070000_i64
    });

    let state: TaskState = assert_json_roundtrip(fixture);
    assert_eq!(state.schema_version, SCHEMA_VERSION);
    assert_eq!(
        resolve_effective_review_verdict(state.messages[2].review_report.as_ref()),
        Some(ReviewVerdict::Pass)
    );
}

#[test]
fn task_index_summary_and_detail_roundtrip() {
    let index_fixture = json!({
        "schemaVersion": 7,
        "tasks": [
            {
                "id": "task-111111",
                "title": "Test task",
                "status": "open",
                "tier": "standard",
                "branch": null,
                "worktreePath": null,
                "hasPlan": false,
                "messageCount": 2,
                "queuedCount": 0,
                "checksAllPassed": null,
                "reviewVerdict": null,
                "hasDelivery": false,
                "attentionReason": null,
                "diffStats": { "additions": 10, "deletions": 2, "filesChanged": 1 },
                "createdAt": 1735600000000_i64,
                "updatedAt": 1735600005000_i64
            }
        ]
    });
    assert_json_roundtrip::<TaskIndexFile>(index_fixture);

    let summary_fixture = json!({
        "id": "task-111111",
        "title": "Test task",
        "status": "open",
        "pinned": false,
        "mode": "plan",
        "tier": "standard",
        "branch": "task/111111",
        "baseBranch": "main",
        "branchMode": "spawn",
        "worktreePath": "/tmp/wt",
        "hasPlan": true,
        "messageCount": 4,
        "queuedCount": 1,
        "checksAllPassed": true,
        "reviewVerdict": "pass",
        "hasDelivery": false,
        "pr": {
            "provider": "github",
            "number": 7,
            "url": "https://github.com/org/repo/pull/7",
            "state": "open",
            "ciStatus": "pending"
        },
        "hasUndeliveredChanges": true,
        "attentionReason": null,
        "hasPendingQuestions": false,
        "diffStats": { "additions": 10, "deletions": 2, "filesChanged": 1 },
        "createdAt": 1735600000000_i64,
        "updatedAt": 1735600005000_i64,
        "derivedStatus": "ready_to_deliver",
        "isRunning": false,
        "waitingElicitationCount": 0
    });
    let summary: TaskSummary = assert_json_roundtrip(summary_fixture);
    assert_eq!(summary.id, "task-111111");
    assert_eq!(summary.derived_status, TaskDerivedStatus::ReadyToDeliver);

    let detail_fixture = json!({
        "recoveryTarget": { "harness": "codex", "model": "gpt-5.3-codex", "reasoningEffort": "medium" },
        "nativeReviewTargets": [
            { "harness": "codex", "model": "gpt-5.3-codex" }
        ],
        "state": {
            "schemaVersion": 7,
            "id": "task-111111",
            "title": "Test task",
            "status": "open",
            "revision": 1,
            "mode": "auto",
            "tier": "standard",
            "worktree": {
                "enabled": false,
                "path": null,
                "branch": null,
                "baseBranch": null,
                "baseHead": null
            },
            "messages": [],
            "queuedTurns": [],
            "runs": [],
            "providerSessions": {},
            "latestChecks": null,
            "latestReview": null,
            "delivery": null,
            "attachments": [],
            "createdAt": 1735600000000_i64,
            "updatedAt": 1735600000000_i64
        },
        "derivedStatus": "idle",
        "planMarkdown": null,
        "diffStats": { "additions": 0, "deletions": 0, "filesChanged": 0 },
        "checksStale": false,
        "reviewStale": false,
        "checksBaseDrifted": false,
        "reviewBaseDrifted": false,
        "behindCommits": 0,
        "currentCodeTreeHash": null,
        "isRunning": false,
        "waitingElicitationCount": 0
    });
    assert_json_roundtrip::<TaskDetail>(detail_fixture);
}

#[test]
fn git_models_roundtrip() {
    let obs_fixture = json!({
        "isGitRepo": true,
        "head": "0123456789abcdef0123456789abcdef01234567",
        "fingerprint": null,
        "dirty": true,
        "files": [
            { "path": "src/lib.rs", "status": "M", "staged": true, "unstaged": false, "additions": 12, "deletions": 3 }
        ],
        "filesScope": "baseline-relative",
        "diff": "--- a/src/lib.rs\n+++ b/src/lib.rs\n",
        "diffBytes": 34,
        "diffTruncated": false,
        "diffStatus": "captured",
        "diffReason": null,
        "binaryFiles": [],
        "omittedFiles": [],
        "baselineRequested": "main",
        "baselineHead": "0123456789abcdef0123456789abcdef01234567",
        "baselineAvailable": true,
        "commits": [
            {
                "hash": "0123456789abcdef0123456789abcdef01234567",
                "shortHash": "0123456",
                "author": "Alice",
                "at": 1735600000000_i64,
                "subject": "Initial commit"
            }
        ],
        "capturedAt": 1735600001000_i64
    });
    let obs: GitObservation = assert_json_roundtrip(obs_fixture);
    assert_eq!(obs.files_scope, DiffFilesScope::BaselineRelative);

    let branches_fixture = json!({
        "isGitRepo": true,
        "currentBranch": "main",
        "defaultBranch": "main",
        "mainDirty": false,
        "mainDirtyFilesCount": 0,
        "hasOriginRemote": true,
        "local": [
            {
                "name": "main",
                "refName": "refs/heads/main",
                "source": "local",
                "head": "0123456789abcdef0123456789abcdef01234567",
                "shortHead": "0123456",
                "subject": "Init",
                "committedAt": 1735600000000_i64,
                "isCurrent": true,
                "isDefault": true,
                "upstream": "origin/main",
                "aheadRemote": 0,
                "behindRemote": 0,
                "checkedOutIn": "main",
                "checkedOutPath": "/repo",
                "checkedOutTaskId": null,
                "checkedOutTaskTitle": null
            }
        ],
        "remote": []
    });
    assert_json_roundtrip::<ProjectBranchesResponse>(branches_fixture);

    assert_json_roundtrip::<DeliverySuggestResponse>(json!({
        "subject": "feat: add protocol crate",
        "body": "Ported all schemas.",
        "prBody": "## Summary\nPorted all schemas.",
        "source": "model",
        "model": "gpt-5.3-codex",
        "resolvedTarget": { "harness": "codex", "model": "gpt-5.3-codex" },
        "fingerprint": null
    }));

    assert_json_roundtrip::<CascadeSyncItemResult>(json!({
        "taskId": "task-123456",
        "status": "up_to_date",
        "behindCount": 0
    }));
}

#[test]
fn all_17_run_trace_event_variants_and_context_snapshot_roundtrip() {
    let events = vec![
        json!({
            "seq": 1, "ts": 1000, "type": "run.init",
            "action": "turn", "harness": "codex", "model": "gpt-5.3-codex",
            "quotaPool": "codex:sub", "billingMode": "subscription",
            "dispatchReason": "user", "handoffMode": "first_run",
            "workerMode": "warm_reuse", "protocolSetupMs": 42, "structuredJson": true
        }),
        json!({
            "seq": 2, "ts": 1001, "type": "handoff.snapshot",
            "handoffMode": "fresh_handoff", "contextPath": "runs/run-1.context.json",
            "handoffTotalBytes": 1200, "handoffBudgetBytes": 49152, "handoffEstTokens": 300,
            "promptBytes": 2000, "promptEstTokens": 500,
            "sections": [{
                "key": "plan", "label": "Plan", "priority": 1,
                "rawBytes": 500, "finalBytes": 500, "estTokens": 125, "truncated": false
            }],
            "truncatedSections": []
        }),
        json!({ "seq": 3, "ts": 1002, "type": "turn.start", "turnIndex": 1 }),
        json!({ "seq": 4, "ts": 1003, "type": "thinking", "turnIndex": 1, "text": "Analyzing...", "durationMs": 200 }),
        json!({
            "seq": 5, "ts": 1004, "type": "tool.start",
            "turnIndex": 1, "callId": "c-1", "toolName": "read_file",
            "category": "read", "summary": "Read lib.rs", "filesTouched": ["src/lib.rs"]
        }),
        json!({
            "seq": 6, "ts": 1005, "type": "tool.progress",
            "turnIndex": 1, "callId": "c-1", "outputDelta": "line 1\n", "statusText": "reading"
        }),
        json!({
            "seq": 7, "ts": 1006, "type": "tool.end",
            "turnIndex": 1, "callId": "c-1", "toolName": "read_file",
            "category": "read", "summary": "Read lib.rs",
            "output": "pub mod errors;", "outputBytes": 15, "isError": false, "exitCode": 0, "durationMs": 12
        }),
        json!({
            "seq": 8, "ts": 1007, "type": "context.compaction",
            "turnIndex": 1, "mode": "explicit", "beforeTokens": 80000, "afterTokens": 20000, "reclaimedTokens": 60000
        }),
        json!({
            "seq": 9, "ts": 1008, "type": "assistant.message",
            "turnIndex": 1, "text": "Here is the answer.", "phase": "final_answer"
        }),
        json!({
            "seq": 10, "ts": 1009, "type": "user.steer",
            "steerId": "st-1", "text": "Focus on tests", "mode": "native_mid_turn", "turnIndex": 1
        }),
        json!({
            "seq": 11, "ts": 1010, "type": "approval.requested",
            "approvalId": "apr-1", "kind": "command", "riskLevel": "high",
            "toolName": "bash", "summary": "Run deploy", "ruleKey": "cmd:deploy",
            "reason": "Requires confirmation", "command": "deploy.sh", "paths": ["deploy.sh"]
        }),
        json!({
            "seq": 12, "ts": 1011, "type": "approval.resolved",
            "approvalId": "apr-1", "resolution": "approved_once",
            "source": "human", "decision": "allow_once"
        }),
        json!({ "seq": 13, "ts": 1012, "type": "raw.line", "stream": "stderr", "text": "warn" }),
        json!({ "seq": 14, "ts": 1013, "type": "run.error", "message": "boom", "code": "execution_failed" }),
        json!({ "seq": 15, "ts": 1014, "type": "trace.truncated", "maxBytes": 8388608 }),
        json!({ "seq": 16, "ts": 1015, "type": "turn.end", "turnIndex": 1, "durationMs": 500, "contextTokens": 12345, "costUsd": 0.02 }),
        json!({
            "seq": 17, "ts": 1016, "type": "run.end",
            "status": "succeeded", "exitCode": 0, "durationMs": 1016, "codeChanged": true
        }),
    ];

    assert_eq!(events.len(), 17);
    for ev in events {
        assert_json_roundtrip::<RunTraceEvent>(ev);
    }

    let ctx_fixture = json!({
        "schemaVersion": 1,
        "runId": "run-1",
        "taskId": "task-111111",
        "action": "turn",
        "capturedAt": 1735600000000_i64,
        "handoffMode": "native_resume",
        "dispatchReason": "session_affinity",
        "selectedTarget": { "harness": "codex", "model": "gpt-5.3-codex", "reasoningEffort": "high" },
        "routeCandidates": [
            { "harness": "codex", "model": "gpt-5.3-codex" },
            { "harness": "agy", "model": "claude-opus-4-6", "skippedReason": "affinity" }
        ],
        "codeTreeHashBefore": null,
        "handoffTotalBytes": 500,
        "handoffBudgetBytes": 49152,
        "handoffEstTokens": 125,
        "promptBytes": 1000,
        "promptEstTokens": 250,
        "sections": [],
        "truncatedSections": [],
        "handoffMarkdown": "# Handoff",
        "promptText": "Proceed"
    });
    assert_json_roundtrip::<RunContextSnapshot>(ctx_fixture);
}

#[test]
fn elicitation_values_and_mcp_contracts_roundtrip() {
    let resp_fixture = json!({
        "action": "accept",
        "content": {
            "agree": true,
            "count": 3,
            "ratio": 0.75,
            "name": "mangosteen",
            "tags": ["rust", "protocol"]
        }
    });
    let resp: ElicitationResponsePayload = assert_json_roundtrip(resp_fixture);
    let content = resp.content.unwrap();
    assert_eq!(content.get("agree"), Some(&ElicitationValue::Bool(true)));
    assert_eq!(content.get("count"), Some(&ElicitationValue::Int(3)));
    assert_eq!(content.get("ratio"), Some(&ElicitationValue::Number(0.75)));
    assert_eq!(
        content.get("name"),
        Some(&ElicitationValue::String("mangosteen".to_owned()))
    );
    assert_eq!(
        content.get("tags"),
        Some(&ElicitationValue::StringArray(vec![
            "rust".to_owned(),
            "protocol".to_owned()
        ]))
    );

    // MCP config, sanitized, resolved, test result, and tri-state upsert cwd
    assert_json_roundtrip::<McpConfigFile>(json!({
        "schemaVersion": 1,
        "servers": [
            {
                "id": "fs",
                "name": "Filesystem",
                "transport": "stdio",
                "enabled": true,
                "command": "npx",
                "args": ["-y", "@modelcontextprotocol/server-filesystem"],
                "env": { "LOG_LEVEL": "info" }
            }
        ]
    }));

    assert_json_roundtrip::<SanitizedMcpServer>(json!({
        "id": "fs",
        "name": "Filesystem",
        "transport": "stdio",
        "enabled": true,
        "scope": "global",
        "command": "npx",
        "args": [],
        "envKeys": ["LOG_LEVEL"],
        "headerKeys": []
    }));

    // Tri-state cwd on McpServerUpsertInput: omitted vs null vs string
    let upsert_omitted: McpServerUpsertInput = assert_json_roundtrip(json!({
        "id": "srv-1",
        "name": "Srv",
        "transport": "http",
        "url": "https://mcp.example.com"
    }));
    assert_eq!(upsert_omitted.cwd, None);

    let upsert_clear: McpServerUpsertInput = assert_json_roundtrip(json!({
        "id": "srv-1",
        "name": "Srv",
        "transport": "stdio",
        "command": "node",
        "cwd": null
    }));
    assert_eq!(upsert_clear.cwd, Some(None));

    let upsert_set: McpServerUpsertInput = assert_json_roundtrip(json!({
        "id": "srv-1",
        "name": "Srv",
        "transport": "stdio",
        "command": "node",
        "cwd": "/workspace"
    }));
    assert_eq!(upsert_set.cwd, Some(Some("/workspace".to_owned())));

    assert_json_roundtrip::<McpServerTestResult>(json!({
        "ok": true,
        "latencyMs": 120,
        "serverName": "demo",
        "serverVersion": "1.0.0",
        "tools": ["search", "read"]
    }));
}

#[test]
fn mobile_v1_rpc_transport_and_snapshot_roundtrip() {
    assert_eq!(
        MobileWireTag::from_u8(0x10),
        Some(MobileWireTag::PairHandshake)
    );
    assert_eq!(
        MobileWireTag::from_u8(0x11),
        Some(MobileWireTag::SessionHandshake)
    );
    assert_eq!(MobileWireTag::from_u8(0x20), Some(MobileWireTag::Transport));
    assert_eq!(
        MobileWireTag::from_u8(0x7F),
        Some(MobileWireTag::ControlError)
    );
    assert_eq!(MobileWireTag::from_u8(0x99), None);

    assert_json_roundtrip::<MobileRpcRequest>(json!({
        "reqId": "req-1",
        "method": "POST",
        "path": "/v1/projects/proj-1/tasks/task-abcdef/turns",
        "idempotencyKey": "idemp-12345678",
        "body": { "text": "hello" }
    }));

    assert_json_roundtrip::<MobileRpcResponse>(json!({
        "reqId": "req-1",
        "status": 200,
        "body": { "ok": true },
        "replayed": true
    }));

    // All 14 MobileTransportMessage inner frames
    let frames = vec![
        json!({ "type": "ping", "ts": 1000 }),
        json!({ "type": "pong", "ts": 1001, "echoTs": 1000 }),
        json!({ "type": "rpc_req", "reqId": "r1", "method": "GET", "path": "/v1/snapshot" }),
        json!({ "type": "rpc_res", "reqId": "r1", "status": 200, "body": { "ok": true } }),
        json!({ "type": "rpc_req_chunk", "reqId": "r2", "index": 0, "total": 2, "dataB64": "YWJj" }),
        json!({ "type": "rpc_res_chunk", "reqId": "r2", "index": 1, "total": 2, "dataB64": "ZGVm" }),
        json!({ "type": "stream_resume", "instanceNonce": "nonce-1", "sinceSeq": 42 }),
        json!({ "type": "stream_resync", "reason": "runtime_restarted", "instanceNonce": "nonce-2", "currentSeq": 0 }),
        json!({ "type": "stream_event", "seq": 43, "instanceNonce": "nonce-1", "event": { "type": "task.updated" } }),
        json!({ "type": "stream_caught_up", "instanceNonce": "nonce-1", "currentSeq": 43 }),
        json!({
            "type": "pair_waiting",
            "inviteId": "inv-1234",
            "sasCode": "123456",
            "defaultPolicy": {
                "projectScope": "all",
                "allowedProjectIds": [],
                "canChat": true,
                "canElicit": true,
                "canDeliver": false,
                "canTerminal": false
            }
        }),
        json!({
            "type": "pair_approved",
            "clientId": "mob-a1b2c3d4",
            "runtimeId": "rt-1",
            "hostName": "workstation",
            "policy": {
                "projectScope": "allowlist",
                "allowedProjectIds": ["proj-1"],
                "canChat": true,
                "canElicit": true,
                "canDeliver": true,
                "canTerminal": false
            }
        }),
        json!({ "type": "pair_rejected", "reason": "rejected_by_host" }),
        json!({ "type": "auth_revoked", "reason": "revoked_by_host" }),
    ];
    assert_eq!(frames.len(), 14);
    for frame in frames {
        assert_json_roundtrip::<MobileTransportMessage>(frame);
    }

    // Swift RoutePreference camelCase parity
    assert_eq!(
        serde_json::to_value(RoutePreference::LanOnly).unwrap(),
        json!("lanOnly")
    );
    assert_eq!(
        serde_json::to_value(RoutePreference::Automatic).unwrap(),
        json!("automatic")
    );

    assert_json_roundtrip::<MobileSnapshotResponse>(json!({
        "protocolVersion": 1,
        "runtimeId": "rt-ubuntu-1",
        "instanceNonce": "nonce-xyz",
        "currentSeq": 15,
        "hostName": "ubuntu-dev",
        "client": {
            "id": "mob-12345678",
            "name": "iPhone",
            "policy": {
                "projectScope": "all",
                "allowedProjectIds": [],
                "canChat": true,
                "canElicit": true,
                "canDeliver": false,
                "canTerminal": false
            }
        },
        "generalWorkspace": null,
        "projects": [],
        "inbox": {
            "attention": [],
            "running": [],
            "attentionCount": 0,
            "runningCount": 0
        },
        "harnesses": [],
        "activeRuns": [],
        "pendingElicitations": []
    }));

    assert_json_roundtrip::<RuntimeBuildMetadata>(json!({
        "version": "1.2.0",
        "commit": "0123456789ab",
        "buildTime": "2026-12-30T00:00:00Z",
        "installMode": "binary",
        "protocolVersion": 1
    }));

    assert_json_roundtrip::<MobileClientRecord>(json!({
        "id": "mob-12345678",
        "name": "iPhone 16 Pro",
        "publicKeyB64": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "fingerprint": "0000-1111-2222-3333",
        "policy": {
            "projectScope": "allowlist",
            "allowedProjectIds": ["proj-1"],
            "canChat": true,
            "canElicit": true,
            "canDeliver": false,
            "canTerminal": false
        },
        "createdAt": 1735600000000_i64,
        "lastSeenAt": null
    }));

    assert_json_roundtrip::<MobileConfigFile>(json!({
        "schemaVersion": 1,
        "relayUrl": "wss://relay.example.com/v1",
        "lanEnabled": true,
        "bark": {
            "enabled": true,
            "serverUrl": "https://api.day.app",
            "deviceKey": "dev-key",
            "categories": { "approval": true, "failure": true, "finished": false }
        }
    }));

    assert_json_roundtrip::<PairingInvitePublicView>(json!({
        "inviteId": "inv-abcdef1234567890",
        "uri": "mangosteen://pair#v=1&rid=rt-1&rpk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&inv=inv-abcdef1234567890",
        "status": "pending_approval",
        "createdAt": 1735600000000_i64,
        "expiresAt": 1735600300000_i64,
        "defaultPolicy": {
            "projectScope": "all",
            "allowedProjectIds": [],
            "canChat": true,
            "canElicit": true,
            "canDeliver": false,
            "canTerminal": false
        },
        "sasCode": "654321",
        "clientName": "iPhone",
        "clientFingerprint": "abcd-1234",
        "approvedClientId": null
    }));

    assert_json_roundtrip::<ElicitationStatusResponse>(json!({
        "status": "resolved",
        "projectId": "proj-1",
        "resolved": {
            "elicitationId": "ELI-1",
            "runId": "run-1",
            "taskId": "task-111111",
            "message": "Proceed?",
            "action": "accept",
            "source": "acp_elicitation",
            "resolvedAt": 1735600010000_i64,
            "resolvedBy": "mobile:mob-12345678"
        }
    }));

    assert_json_roundtrip::<MobileNotificationPrefsResponse>(json!({
        "barkConfigured": true,
        "barkEncrypted": false,
        "categories": { "approval": true, "failure": true, "finished": false }
    }));

    assert_json_roundtrip::<IdempotencyLookupResponse>(json!({
        "found": true,
        "state": "completed",
        "status": 200,
        "body": { "ok": true },
        "createdAt": 1735600000000_i64,
        "completedAt": 1735600000500_i64
    }));

    assert_json_roundtrip::<TaskRewindPreview>(json!({
        "messageId": "msg-01",
        "messageText": "Refactor parser",
        "messagesToRemove": 3,
        "canRestoreCode": true,
        "codeChangesDetected": true,
        "planChangesDetected": false,
        "affectedFiles": [
            { "path": "src/lib.rs", "status": "M", "additions": 5, "deletions": 2 }
        ],
        "diffStats": { "additions": 5, "deletions": 2, "filesChanged": 1 },
        "hasDelivery": false,
        "hasOpenPr": false,
        "isGeneral": false,
        "checkpointKind": "exact"
    }));

    assert_json_roundtrip::<DiscoveredSkill>(json!({
        "name": "coss",
        "description": "coss UI component helper",
        "path": "/repo/.agents/skills/coss/SKILL.md",
        "source": "project"
    }));
}
