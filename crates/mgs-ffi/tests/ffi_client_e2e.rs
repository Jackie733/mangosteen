//! End-to-end integration tests for Phase 4C `mgs-ffi` (`store`, `stream`, `transport`):
//! 1. `FfiClientCacheStore`: full lifecycle, Swift `LocalDatabase` v0 migration, cross-runtime
//!    isolation, monotonic sync cursors, `clear_cache_preserving_drafts`, and `wipe_runtime`.
//! 2. `FfiStreamReducer`: monotonic sequence/snapshot guards, pre-tool commentary folding,
//!    envelope unwrapping, per-task snapshots, and `clear_task`.
//! 3. Live E2E `FfiNoisePairingClient` (`pair_over_lan` & `pair_over_relay` with SAS callback +
//!    MITM `PubkeyMismatch` check) and `FfiNoiseMobileTransport` (`Noise_IK` over BOTH direct LAN
//!    `/ws/mobile` AND live `mgs_relay::spawn_server`, chunked >44 KiB RPC, `ping_rtt_ms`,
//!    `stream_resume`, `FfiMobileEventListener`, and `client_revoked` fail-fast).

use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use mgs_ffi::{
    FfiCachedDeviceRecord, FfiCachedMessageRecord, FfiCachedProjectRecord, FfiCachedTaskRecord,
    FfiClientCacheStore, FfiError, FfiMobileConnectionState, FfiMobileEventListener,
    FfiMobileRouteKind, FfiNoiseMobileTransport, FfiNoisePairingClient, FfiPairedRuntimeEndpoint,
    FfiPairingCallback, FfiPendingWriteOperation, FfiPendingWriteState, FfiRoutePreference,
    FfiRuntimeTaskKey, FfiStreamReducer, build_pairing_uri, compute_relay_mailbox_id,
    generate_x25519_keypair, parse_pairing_uri,
};
use mgs_relay::{RelayConfig, spawn_server};
use mgs_server::{HubServerConfig, HubServerDeps, start_hub_server};
use serde_json::{Value, json};
use tempfile::TempDir;

fn init_temp_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let status = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Mangosteen Test")
            .env("GIT_AUTHOR_EMAIL", "test@mangosteen.local")
            .env("GIT_COMMITTER_NAME", "Mangosteen Test")
            .env("GIT_COMMITTER_EMAIL", "test@mangosteen.local")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("spawn git");
        assert!(status.success(), "git {args:?} failed");
    };
    run(&["init", "-b", "main"]);
    std::fs::write(dir.join("README.md"), "# FFI E2E Repo\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "-m", "initial commit"]);
}

// =============================================================================
// 1. FfiClientCacheStore Lifecycle, Swift v0 Migration & Draft Preservation
// =============================================================================

#[test]
fn ffi_client_cache_store_full_lifecycle_v0_migration_and_draft_preservation() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("ios-cache.sqlite3");
    let db_path_str = db_path.to_string_lossy().into_owned();

    // 1. Seed a legacy Swift `LocalDatabase` v0 SQLite file with REAL timestamps and legacy schema.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "
            CREATE TABLE cached_snapshots (
                runtime_id TEXT PRIMARY KEY,
                payload BLOB NOT NULL,
                updated_at REAL NOT NULL
            );
            CREATE TABLE local_drafts (
                runtime_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                text TEXT NOT NULL,
                updated_at REAL NOT NULL,
                PRIMARY KEY (runtime_id, project_id, task_id)
            );
            CREATE TABLE pending_ops (
                idempotency_key TEXT PRIMARY KEY,
                runtime_id TEXT NOT NULL,
                payload BLOB NOT NULL,
                created_at REAL NOT NULL
            );
            INSERT INTO local_drafts (runtime_id, project_id, task_id, text, updated_at)
                VALUES ('rt-a', 'proj-legacy', 'task-0001', 'swift v0 unsent draft', 1700000001000.75);
            INSERT INTO pending_ops (idempotency_key, runtime_id, payload, created_at)
                VALUES ('swift-op-1', 'rt-a',
                    CAST('{\"idempotencyKey\":\"swift-op-1\",\"runtimeId\":\"rt-a\",\"projectId\":\"proj-legacy\",\"taskId\":\"task-0001\",\"summary\":\"Swift Legacy Turn\",\"state\":\"unknown\",\"createdAt\":1700000002000.5}' AS BLOB),
                    1700000002000.5);
            ",
        )
        .unwrap();
    }

    // 2. Open with FfiClientCacheStore -> upgrades v0 -> v1 in WAL mode preserving legacy data.
    {
        let store = FfiClientCacheStore::open(db_path_str.clone()).unwrap();
        assert_eq!(store.schema_version().unwrap(), 1);
        assert_eq!(store.journal_mode().unwrap().to_ascii_lowercase(), "wal");

        let migrated_draft = store
            .load_draft("rt-a".into(), "proj-legacy".into(), "task-0001".into())
            .unwrap()
            .expect("migrated draft");
        assert_eq!(migrated_draft.text, "swift v0 unsent draft");
        assert_eq!(migrated_draft.scope_key, "rt-a::proj-legacy::task-0001");
        assert_eq!(migrated_draft.meta_json, None);

        let migrated_ops = store.load_pending_ops(Some("rt-a".into())).unwrap();
        assert_eq!(migrated_ops.len(), 1);
        assert_eq!(migrated_ops[0].idempotency_key, "swift-op-1");
        assert_eq!(migrated_ops[0].state, FfiPendingWriteState::Unknown);
        assert_eq!(migrated_ops[0].created_at, 1_700_000_002_000);

        // Device CRUD
        store
            .upsert_device(FfiCachedDeviceRecord {
                runtime_id: "rt-a".into(),
                profile_id: Some("prof-a".into()),
                name: "Mac Studio".into(),
                kind: "local_mac".into(),
                url: Some("ws://192.168.1.10:4318/ws/mobile".into()),
                payload_json: r#"{"os":"macos"}"#.into(),
                updated_at: 100,
            })
            .unwrap();
        store
            .upsert_device(FfiCachedDeviceRecord {
                runtime_id: "rt-b".into(),
                profile_id: Some("prof-b".into()),
                name: "Linux Box".into(),
                kind: "remote_ssh".into(),
                url: None,
                payload_json: "{}".into(),
                updated_at: 200,
            })
            .unwrap();
        assert_eq!(store.list_devices().unwrap().len(), 2);
        assert_eq!(
            store.load_device("rt-a".into()).unwrap().unwrap().name,
            "Mac Studio"
        );
        store.delete_device("rt-b".into()).unwrap();
        assert!(store.load_device("rt-b".into()).unwrap().is_none());

        // Snapshot JSON CRUD + invalid JSON rejection
        assert!(matches!(
            store.save_snapshot_json("rt-a".into(), "{not-json".into()),
            Err(FfiError::InvalidInput { .. })
        ));
        let mobile_snap = json!({
            "protocolVersion": 1,
            "runtimeId": "rt-a",
            "instanceNonce": "nonce-a",
            "currentSeq": 7,
            "hostName": "mac-studio",
            "client": {
                "id": "mob-1",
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
            "projects": [],
            "inbox": { "attention": [], "running": [], "attentionCount": 0, "runningCount": 0 },
            "harnesses": [],
            "activeRuns": [],
            "pendingElicitations": []
        });
        store
            .save_snapshot_json("rt-a".into(), mobile_snap.to_string())
            .unwrap();
        let loaded_snap_str = store
            .load_snapshot_json("rt-a".into())
            .unwrap()
            .expect("cached snapshot");
        let loaded_snap: Value = serde_json::from_str(&loaded_snap_str).unwrap();
        assert_eq!(loaded_snap["currentSeq"], 7);
        let all_snaps = store.load_all_mobile_snapshots_json().unwrap();
        assert!(all_snaps.contains_key("rt-a"));

        // Projects, Tasks, TaskDetails, Messages with strict (runtimeId, projectId, taskId) isolation
        store
            .replace_projects(
                "rt-a".into(),
                vec![FfiCachedProjectRecord {
                    runtime_id: "rt-a".into(),
                    project_id: "shared".into(),
                    name: "Shared on A".into(),
                    root: Some("/a/shared".into()),
                    is_general: false,
                    open_count: 3,
                    attention_count: 1,
                    running_count: 1,
                    payload_json: "{}".into(),
                    updated_at: 100,
                }],
            )
            .unwrap();
        store
            .upsert_project(FfiCachedProjectRecord {
                runtime_id: "rt-b".into(),
                project_id: "shared".into(),
                name: "Shared on B".into(),
                root: Some("/b/shared".into()),
                is_general: true,
                open_count: 1,
                attention_count: 0,
                running_count: 0,
                payload_json: "{}".into(),
                updated_at: 100,
            })
            .unwrap();
        assert_eq!(
            store.list_projects("rt-a".into()).unwrap()[0].name,
            "Shared on A"
        );
        assert_eq!(
            store.list_projects("rt-b".into()).unwrap()[0].name,
            "Shared on B"
        );

        let key_a = FfiRuntimeTaskKey {
            runtime_id: "rt-a".into(),
            project_id: "shared".into(),
            task_id: "task-42".into(),
        };
        let key_b = FfiRuntimeTaskKey {
            runtime_id: "rt-b".into(),
            project_id: "shared".into(),
            task_id: "task-42".into(),
        };
        store
            .replace_tasks(
                "rt-a".into(),
                "shared".into(),
                vec![FfiCachedTaskRecord {
                    runtime_id: "rt-a".into(),
                    project_id: "shared".into(),
                    task_id: "task-42".into(),
                    title: "Task on A".into(),
                    status: "open".into(),
                    derived_status: "running".into(),
                    is_running: true,
                    payload_json: "{}".into(),
                    updated_at: 500,
                }],
            )
            .unwrap();
        assert_eq!(
            store
                .list_tasks("rt-a".into(), "shared".into())
                .unwrap()
                .len(),
            1
        );

        store
            .save_task_detail_json(key_a.clone(), r#"{"owner":"A"}"#.into())
            .unwrap();
        store
            .save_task_detail_json(key_b.clone(), r#"{"owner":"B"}"#.into())
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(
                &store.load_task_detail_json(key_a.clone()).unwrap().unwrap()
            )
            .unwrap()["owner"],
            "A"
        );
        assert_eq!(
            serde_json::from_str::<Value>(
                &store.load_task_detail_json(key_b.clone()).unwrap().unwrap()
            )
            .unwrap()["owner"],
            "B"
        );

        store
            .replace_messages(
                key_a.clone(),
                vec![
                    FfiCachedMessageRecord {
                        runtime_id: "rt-a".into(),
                        project_id: "shared".into(),
                        task_id: "task-42".into(),
                        message_id: "msg-2".into(),
                        seq: 2,
                        role: "assistant".into(),
                        payload_json: r#"{"text":"world"}"#.into(),
                        created_at: 20,
                    },
                    FfiCachedMessageRecord {
                        runtime_id: "rt-a".into(),
                        project_id: "shared".into(),
                        task_id: "task-42".into(),
                        message_id: "msg-1".into(),
                        seq: 1,
                        role: "user".into(),
                        payload_json: r#"{"text":"hello"}"#.into(),
                        created_at: 10,
                    },
                ],
            )
            .unwrap();
        let msgs = store.list_messages(key_a.clone()).unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].message_id, "msg-1");
        assert_eq!(msgs[1].message_id, "msg-2");

        // Monotonic sync cursor
        assert!(
            store
                .advance_sync_cursor("rt-a".into(), Some("nonce-1".into()), 10)
                .unwrap()
        );
        assert!(
            !store
                .advance_sync_cursor("rt-a".into(), Some("nonce-1".into()), 9)
                .unwrap()
        );
        assert!(
            !store
                .advance_sync_cursor("rt-a".into(), Some("nonce-1".into()), 10)
                .unwrap()
        );
        assert!(
            store
                .advance_sync_cursor("rt-a".into(), Some("nonce-1".into()), 14)
                .unwrap()
        );
        assert_eq!(
            store
                .load_sync_cursor("rt-a".into())
                .unwrap()
                .unwrap()
                .last_seen_seq,
            14
        );
        // Runtime restart (changed instance_nonce) resets cleanly to seq=1.
        assert!(
            store
                .advance_sync_cursor("rt-a".into(), Some("nonce-2".into()), 1)
                .unwrap()
        );
        let cursor = store.load_sync_cursor("rt-a".into()).unwrap().unwrap();
        assert_eq!(cursor.instance_nonce.as_deref(), Some("nonce-2"));
        assert_eq!(cursor.last_seen_seq, 1);

        // Save second runtime draft + pending op
        store
            .save_draft(
                "rt-b".into(),
                "shared".into(),
                "task-42".into(),
                "draft on rt-b".into(),
                Some(r#"{"useWorktree":true}"#.into()),
            )
            .unwrap();
        store
            .save_pending_op(FfiPendingWriteOperation {
                idempotency_key: "idem-b".into(),
                runtime_id: "rt-b".into(),
                project_id: "shared".into(),
                task_id: Some("task-42".into()),
                summary: "Send turn on B".into(),
                state: FfiPendingWriteState::Sending,
                created_at: 2_000,
            })
            .unwrap();
    }

    // 3. Reopen from disk -> test clear_cache_preserving_drafts & wipe_runtime!
    let store = FfiClientCacheStore::open(db_path_str).unwrap();
    assert_eq!(store.load_all_drafts().unwrap().len(), 2);
    assert_eq!(store.load_pending_ops(None).unwrap().len(), 2);

    store.clear_cache_preserving_drafts().unwrap();
    assert!(store.list_devices().unwrap().is_empty());
    assert!(store.load_snapshot_json("rt-a".into()).unwrap().is_none());
    assert!(store.list_projects("rt-a".into()).unwrap().is_empty());
    assert!(store.load_sync_cursor("rt-a".into()).unwrap().is_none());
    // Drafts & pending ops MUST survive cache clear!
    assert_eq!(store.load_all_drafts().unwrap().len(), 2);
    assert_eq!(store.load_pending_ops(None).unwrap().len(), 2);

    // Wipe ONLY rt-a -> rt-b remains intact
    store
        .save_snapshot_json("rt-a".into(), r#"{"ok":true}"#.into())
        .unwrap();
    store
        .save_snapshot_json("rt-b".into(), r#"{"ok":true}"#.into())
        .unwrap();
    store.wipe_runtime("rt-a".into()).unwrap();

    assert!(store.load_snapshot_json("rt-a".into()).unwrap().is_none());
    assert!(store.load_snapshot_json("rt-b".into()).unwrap().is_some());
    assert!(
        store
            .load_draft("rt-a".into(), "proj-legacy".into(), "task-0001".into())
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .load_draft("rt-b".into(), "shared".into(), "task-42".into())
            .unwrap()
            .is_some()
    );
    assert!(
        store
            .load_pending_ops(Some("rt-a".into()))
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        store.load_pending_ops(Some("rt-b".into())).unwrap().len(),
        1
    );

    // In-memory store constructor sanity check
    let mem = FfiClientCacheStore::open_in_memory().unwrap();
    assert_eq!(mem.schema_version().unwrap(), 1);
    mem.save_draft("rt".into(), "p".into(), "t".into(), "hi".into(), None)
        .unwrap();
    assert_eq!(
        mem.load_draft("rt".into(), "p".into(), "t".into())
            .unwrap()
            .unwrap()
            .text,
        "hi"
    );
}

// =============================================================================
// 2. FfiStreamReducer Monotonicity & Pre-Tool Commentary Folding
// =============================================================================

#[test]
fn ffi_stream_reducer_monotonicity_and_pre_tool_commentary_folding() {
    let reducer = FfiStreamReducer::new();
    reducer.set_ws_connected(true).unwrap();

    // Start run-1 on proj-a/task-1 (sequenced seq=1)
    let started_ev = json!({
        "type": "run.started",
        "projectId": "proj-a",
        "taskId": "task-1",
        "at": 1000,
        "run": {
            "id": "run-1",
            "action": "chat",
            "harness": "codex",
            "model": "gpt-5",
            "status": "running",
            "startedAt": 1000
        }
    });
    let r1 = reducer
        .apply_sequenced_event_json(1, started_ev.to_string())
        .unwrap();
    assert!(r1.applied && r1.mutated);
    assert_eq!(r1.dirty_run_id.as_deref(), Some("run-1"));
    assert!(
        reducer
            .is_task_running(Some("proj-a".into()), "task-1".into())
            .unwrap()
    );

    // Duplicate/out-of-order seq=1 MUST be dropped!
    let dup = reducer
        .apply_sequenced_event_json(
            1,
            json!({
                "type": "run.delta",
                "runId": "run-1",
                "kind": "text",
                "text": "SHOULD BE DROPPED",
                "at": 1005
            })
            .to_string(),
        )
        .unwrap();
    assert!(!dup.applied && !dup.mutated);

    // 1) Brief pre-tool commentary ("Let me check src/lib.rs.") followed by `tool.start`
    // MUST be folded away (NOT retained in `retainedSegments`).
    let brief_wrapped = json!({
        "kind": "hub_event",
        "seq": 2,
        "payload": {
            "type": "run.delta",
            "runId": "run-1",
            "kind": "text",
            "text": "Let me check src/lib.rs.",
            "at": 1010
        }
    });
    assert!(
        reducer
            .apply_sequenced_event_json(2, brief_wrapped.to_string())
            .unwrap()
            .applied
    );
    let tool1 = json!({
        "type": "run.trace",
        "runId": "run-1",
        "at": 1020,
        "event": {
            "seq": 1,
            "ts": 1020,
            "type": "tool.start",
            "turnIndex": 0,
            "callId": "call-1",
            "toolName": "read_file",
            "category": "read",
            "summary": "Read src/lib.rs"
        }
    });
    assert!(
        reducer
            .apply_sequenced_event_json(3, tool1.to_string())
            .unwrap()
            .applied
    );

    // 2) Substantial multi-paragraph analysis prose before a second tool call MUST be retained!
    let substantial = format!(
        "## Architectural Findings\n\n{}",
        "Detailed prose. ".repeat(20)
    );
    assert!(
        reducer
            .apply_sequenced_event_json(
                4,
                json!({
                    "type": "run.delta",
                    "runId": "run-1",
                    "kind": "text",
                    "text": substantial,
                    "at": 1030
                })
                .to_string()
            )
            .unwrap()
            .applied
    );
    let tool2 = json!({
        "type": "run.trace",
        "runId": "run-1",
        "at": 1040,
        "event": {
            "seq": 2,
            "ts": 1040,
            "type": "tool.start",
            "turnIndex": 0,
            "callId": "call-2",
            "toolName": "run_command",
            "category": "bash",
            "summary": "Run cargo test"
        }
    });
    assert!(
        reducer
            .apply_sequenced_event_json(5, tool2.to_string())
            .unwrap()
            .applied
    );

    // 3) Final answer delta + log line (using `chunk` wire alias)
    assert!(
        reducer
            .apply_sequenced_event_json(
                6,
                json!({
                    "type": "run.delta",
                    "runId": "run-1",
                    "kind": "text",
                    "text": "All checks passed.",
                    "at": 1050
                })
                .to_string()
            )
            .unwrap()
            .applied
    );
    assert!(
        reducer
            .apply_sequenced_event_json(
                7,
                json!({
                    "type": "run.log",
                    "runId": "run-1",
                    "stream": "stdout",
                    "chunk": "test result: ok\n",
                    "at": 1055
                })
                .to_string()
            )
            .unwrap()
            .applied
    );

    // Non-stream event advances seq high-water mark cleanly without error.
    let non_stream = reducer
        .apply_sequenced_event_json(
            8,
            json!({ "type": "task.updated", "taskId": "task-1" }).to_string(),
        )
        .unwrap();
    assert!(!non_stream.applied);
    assert_eq!(reducer.last_stream_seq().unwrap(), Some(8));

    // Inspect task-1 snapshot: brief commentary folded, substantial prose retained, stepCount == 2!
    let snap_raw = reducer
        .snapshot_task_json(Some("proj-a".into()), "task-1".into())
        .unwrap();
    let snap: Value = serde_json::from_str(&snap_raw).unwrap();
    assert_eq!(snap["isRunning"], true);
    assert_eq!(snap["lastStreamSeq"], 8);
    assert_eq!(snap["activeRuns"].as_array().unwrap().len(), 1);
    let active0 = &snap["activeRuns"][0];
    assert_eq!(active0["stepCount"], 2);
    let retained = active0["delta"]["retainedSegments"].as_array().unwrap();
    assert_eq!(
        retained.len(),
        1,
        "brief pre-tool commentary must be folded away"
    );
    assert!(
        retained[0]
            .as_str()
            .unwrap()
            .starts_with("## Architectural Findings")
    );
    assert_eq!(active0["delta"]["segmentText"], "All checks passed.");
    assert_eq!(active0["logs"][0]["text"], "test result: ok\n");

    // Start a second isolated task (task-2) at t=2100 (after snapshotAt=1500)
    reducer
        .apply_event_json(
            json!({
                "type": "run.started",
                "projectId": "proj-a",
                "taskId": "task-2",
                "at": 2100,
                "run": {
                    "id": "run-2",
                    "action": "chat",
                    "harness": "codex",
                    "model": "gpt-5",
                    "status": "running",
                    "startedAt": 2100
                }
            })
            .to_string(),
        )
        .unwrap();

    // End run-1 at t=2000; stale sync.snapshot at t=1500 MUST NOT resurrect run-1!
    reducer
        .apply_event_json(
            json!({
                "type": "run.ended",
                "projectId": "proj-a",
                "taskId": "task-1",
                "at": 2000,
                "run": { "id": "run-1", "status": "succeeded", "endedAt": 2000 }
            })
            .to_string(),
        )
        .unwrap();
    assert!(
        !reducer
            .is_task_running(Some("proj-a".into()), "task-1".into())
            .unwrap()
    );

    reducer
        .apply_event_json(
            json!({
                "type": "sync.snapshot",
                "snapshotAt": 1500,
                "runs": [
                    {
                        "id": "run-1",
                        "projectId": "proj-a",
                        "taskId": "task-1",
                        "action": "chat",
                        "harness": "codex",
                        "model": "gpt-5",
                        "status": "running",
                        "startedAt": 1000
                    }
                ]
            })
            .to_string(),
        )
        .unwrap();
    assert!(
        !reducer
            .is_task_running(Some("proj-a".into()), "task-1".into())
            .unwrap(),
        "stale snapshot must not resurrect ended run-1"
    );

    // Settled snapshot exists for task-1, then `clear_task` clears task-1 without touching task-2!
    let settled_snap: Value = serde_json::from_str(
        &reducer
            .snapshot_task_json(Some("proj-a".into()), "task-1".into())
            .unwrap(),
    )
    .unwrap();
    assert_eq!(settled_snap["settledRuns"].as_array().unwrap().len(), 1);

    reducer
        .clear_task(Some("proj-a".into()), "task-1".into())
        .unwrap();
    let cleared_snap: Value = serde_json::from_str(
        &reducer
            .snapshot_task_json(Some("proj-a".into()), "task-1".into())
            .unwrap(),
    )
    .unwrap();
    assert!(cleared_snap["settledRuns"].as_array().unwrap().is_empty());
    assert!(cleared_snap["endedRuns"].as_array().unwrap().is_empty());
    assert!(
        reducer
            .is_task_running(Some("proj-a".into()), "task-2".into())
            .unwrap(),
        "clear_task on task-1 must not affect task-2"
    );
}

// =============================================================================
// 3. Live E2E FfiNoisePairingClient + FfiNoiseMobileTransport (LAN + mgs-relay)
// =============================================================================

struct RecordingPairingCallback {
    sas_slot: Arc<Mutex<Option<(String, String)>>>,
    http: reqwest::Client,
    server_url: String,
    invite_id: String,
    device_name: String,
    rt_handle: tokio::runtime::Handle,
}

impl FfiPairingCallback for RecordingPairingCallback {
    fn on_sas_ready(&self, sas_code: String, formatted_sas_code: String) {
        *self.sas_slot.lock().unwrap() = Some((sas_code.clone(), formatted_sas_code));
        let http = self.http.clone();
        let base = self.server_url.clone();
        let inv_id = self.invite_id.clone();
        let name = self.device_name.clone();
        self.rt_handle.block_on(async move {
            // Poll host invite until `pending_approval` with identical 6-digit SAS code.
            for _ in 0..40 {
                let resp = http
                    .get(format!("{base}/api/hub/mobile/invites/{inv_id}"))
                    .send()
                    .await
                    .unwrap();
                let body: Value = resp.json().await.unwrap();
                if body["invite"]["status"] == "pending_approval" {
                    assert_eq!(body["invite"]["sasCode"].as_str(), Some(sas_code.as_str()));
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            let approve = http
                .post(format!("{base}/api/hub/mobile/invites/{inv_id}/approve"))
                .json(&json!({ "name": name }))
                .send()
                .await
                .unwrap();
            assert!(approve.status().is_success());
        });
    }
}

struct NoopPairingCallback;

impl FfiPairingCallback for NoopPairingCallback {
    fn on_sas_ready(&self, _sas_code: String, _formatted_sas_code: String) {}
}

#[derive(Default)]
struct ListenerLog {
    events: Vec<Value>,
    states: Vec<FfiMobileConnectionState>,
    revocations: Vec<String>,
}

struct RecordingEventListener {
    log: Arc<Mutex<ListenerLog>>,
}

impl FfiMobileEventListener for RecordingEventListener {
    fn on_event_json(&self, event_json: String) {
        if let Ok(val) = serde_json::from_str::<Value>(&event_json) {
            self.log.lock().unwrap().events.push(val);
        }
    }

    fn on_state_changed(&self, state: FfiMobileConnectionState) {
        self.log.lock().unwrap().states.push(state);
    }

    fn on_revoked(&self, reason: String) {
        self.log.lock().unwrap().revocations.push(reason);
    }
}

#[tokio::test]
async fn ffi_noise_pairing_and_mobile_transport_live_e2e_over_lan_and_relay() {
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("ffi-e2e-repo");
    let hub_dir = tmp.path().join("hub");
    std::fs::create_dir_all(&repo_dir).unwrap();
    std::fs::create_dir_all(&hub_dir).unwrap();
    init_temp_git_repo(&repo_dir);

    // 1. Start live `mgs-relay` with relay auth token.
    let relay = spawn_server(RelayConfig {
        host: "127.0.0.1".into(),
        port: 0,
        relay_token: Some("ffi-relay-secret".into()),
        ..Default::default()
    })
    .await
    .expect("spawn live mgs-relay");

    // 2. Start live `mgs-server`.
    let mut srv_cfg = HubServerConfig::new(&repo_dir);
    srv_cfg.hub_dir = Some(hub_dir.clone());
    srv_cfg.hub_mode = true;
    srv_cfg.port = 0;
    let server = start_hub_server(srv_cfg, HubServerDeps::default())
        .await
        .expect("start live hub server");

    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let cfg_resp = http
        .put(format!("{}/api/hub/mobile/config", server.url))
        .json(&json!({
            "relayUrl": relay.ws_base_url(),
            "relayToken": "ffi-relay-secret",
            "lanEnabled": true,
        }))
        .send()
        .await
        .expect("put mobile config");
    assert!(cfg_resp.status().is_success());
    let mobile_status: Value = cfg_resp.json().await.unwrap();
    let runtime_id = mobile_status["runtimeId"].as_str().unwrap().to_string();
    let pub_key_b64 = mobile_status["publicKeyB64"].as_str().unwrap().to_string();
    let mailbox_id = compute_relay_mailbox_id(runtime_id.clone(), pub_key_b64.clone());
    assert_eq!(
        mobile_status["mailboxId"].as_str(),
        Some(mailbox_id.as_str())
    );

    // Wait for runtime's outbound relay tunnel to register mailbox.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if relay.stats().online_mailboxes >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        relay.stats().online_mailboxes >= 1,
        "runtime did not connect to live mgs-relay"
    );

    let lan_ws_url = format!("{}/ws/mobile", server.url.replace("http://", "ws://"));
    let create_invite = |http: reqwest::Client, base: String, lan: String| async move {
        let resp = http
            .post(format!("{base}/api/hub/mobile/invites"))
            .json(&json!({
                "lanAddress": lan,
                "policy": {
                    "projectScope": "all",
                    "canChat": true,
                    "canElicit": true,
                    "canDeliver": true,
                }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 201);
        let body: Value = resp.json().await.unwrap();
        (
            body["invite"]["inviteId"].as_str().unwrap().to_string(),
            body["invite"]["uri"].as_str().unwrap().to_string(),
        )
    };

    // 3a. MITM protection: tampered `rpk` MUST fail fast with `FfiError::PubkeyMismatch`.
    let (lan_invite_id, lan_invite_uri) =
        create_invite(http.clone(), server.url.clone(), lan_ws_url.clone()).await;
    let parsed_orig = parse_pairing_uri(lan_invite_uri.clone()).unwrap();
    let fake_key = generate_x25519_keypair();
    let tampered_uri = build_pairing_uri(
        parsed_orig.runtime_id.clone(),
        fake_key.public_key_b64.clone(),
        parsed_orig.invite_id.clone(),
        None,
        Some(lan_ws_url.clone()),
    );
    let mitm_keys = generate_x25519_keypair();
    let mitm_client = FfiNoisePairingClient::from_uri(
        tampered_uri,
        mitm_keys.private_key,
        "MITM Probe".into(),
        None,
    )
    .unwrap();
    let mitm_err = mitm_client
        .pair_over_lan(None, Box::new(NoopPairingCallback))
        .await;
    assert!(matches!(mitm_err, Err(FfiError::PubkeyMismatch { .. })));

    // 3b. Genuine `Noise_XX` pairing via `FfiNoisePairingClient::pair_over_lan`!
    let lan_mobile_keys = generate_x25519_keypair();
    let lan_pairing_client = FfiNoisePairingClient::from_uri(
        lan_invite_uri,
        lan_mobile_keys.private_key.clone(),
        "iPhone LAN".into(),
        None,
    )
    .unwrap();
    let lan_sas_slot = Arc::new(Mutex::new(None));
    let lan_outcome = lan_pairing_client
        .pair_over_lan(
            None,
            Box::new(RecordingPairingCallback {
                sas_slot: Arc::clone(&lan_sas_slot),
                http: http.clone(),
                server_url: server.url.clone(),
                invite_id: lan_invite_id,
                device_name: "iPhone LAN".into(),
                rt_handle: tokio::runtime::Handle::current(),
            }),
        )
        .await
        .expect("FfiNoisePairingClient::pair_over_lan");
    assert_eq!(lan_outcome.runtime_id, runtime_id);
    assert_eq!(lan_outcome.route, FfiMobileRouteKind::LanDirect);
    assert_eq!(lan_outcome.sas_code.len(), 6);
    assert_eq!(lan_outcome.formatted_sas_code.len(), 7);
    assert_eq!(
        lan_sas_slot
            .lock()
            .unwrap()
            .as_ref()
            .map(|(s, _)| s.as_str()),
        Some(lan_outcome.sas_code.as_str())
    );
    assert!(lan_outcome.client_id.starts_with("mob-"));

    // 3c. Genuine `Noise_XX` pairing via `FfiNoisePairingClient::pair_over_relay`!
    let (relay_invite_id, relay_invite_uri) =
        create_invite(http.clone(), server.url.clone(), lan_ws_url.clone()).await;
    let relay_mobile_keys = generate_x25519_keypair();
    let relay_pairing_client = FfiNoisePairingClient::from_uri(
        relay_invite_uri,
        relay_mobile_keys.private_key.clone(),
        "iPhone Relay".into(),
        Some("ffi-relay-secret".into()),
    )
    .unwrap();
    let relay_sas_slot = Arc::new(Mutex::new(None));
    let relay_outcome = relay_pairing_client
        .pair_over_relay(
            Some(relay.ws_base_url()),
            None,
            Box::new(RecordingPairingCallback {
                sas_slot: Arc::clone(&relay_sas_slot),
                http: http.clone(),
                server_url: server.url.clone(),
                invite_id: relay_invite_id,
                device_name: "iPhone Relay".into(),
                rt_handle: tokio::runtime::Handle::current(),
            }),
        )
        .await
        .expect("FfiNoisePairingClient::pair_over_relay");
    assert_eq!(relay_outcome.runtime_id, runtime_id);
    assert_eq!(relay_outcome.route, FfiMobileRouteKind::BlindRelay);
    assert_eq!(
        relay_sas_slot
            .lock()
            .unwrap()
            .as_ref()
            .map(|(s, _)| s.as_str()),
        Some(relay_outcome.sas_code.as_str())
    );

    // 4. Connect `FfiNoiseMobileTransport` over Direct LAN `/ws/mobile` (`Noise_IK` 1-RTT)!
    let lan_log = Arc::new(Mutex::new(ListenerLog::default()));
    let lan_transport = FfiNoiseMobileTransport::new(
        FfiPairedRuntimeEndpoint {
            runtime_id: runtime_id.clone(),
            runtime_public_key_b64: pub_key_b64.clone(),
            mailbox_id: String::new(), // auto-derived
            lan_address: Some(lan_ws_url.clone()),
            relay_url: None,
            relay_token: None,
            route_preference: FfiRoutePreference::LanOnly,
            app_version: "0.2.0".into(),
            device_name: "iPhone 16 Pro".into(),
        },
        lan_mobile_keys.private_key.clone(),
        None,
        Some(Box::new(RecordingEventListener {
            log: Arc::clone(&lan_log),
        })),
    )
    .unwrap();

    let lan_ack = lan_transport
        .connect()
        .await
        .expect("FFI Noise_IK connect over LAN");
    assert_eq!(lan_ack.client_id, lan_outcome.client_id);
    assert_eq!(lan_ack.runtime_id, runtime_id);
    assert_eq!(lan_ack.route, FfiMobileRouteKind::LanDirect);
    assert_eq!(
        lan_transport.active_route().await,
        Some(FfiMobileRouteKind::LanDirect)
    );

    let lan_rtt = lan_transport.ping_rtt_ms().await.expect("LAN ping_rtt_ms");
    assert!(lan_rtt < 5_000);

    // Resume live event stream over Noise_IK
    lan_transport
        .stream_resume(
            Some(lan_ack.instance_nonce.clone()),
            Some(lan_ack.current_seq),
        )
        .await
        .expect("LAN stream_resume");

    // Fetch `/v1/snapshot` via `rpc_json`
    let snap_res = lan_transport
        .rpc_json("GET".into(), "/v1/snapshot".into(), None, None)
        .await
        .expect("LAN GET /v1/snapshot");
    assert_eq!(snap_res.status, 200);
    let snap_val: Value = serde_json::from_str(&snap_res.body_json).unwrap();
    assert_eq!(snap_val["runtimeId"], runtime_id);
    let project_id = snap_val["projects"][0]["id"]
        .as_str()
        .expect("project id")
        .to_string();

    // Create task via `rpc_json` with idempotency key & confirm live event reaches FfiMobileEventListener!
    let create_res = lan_transport
        .rpc_json(
            "POST".into(),
            format!("/v1/projects/{project_id}/tasks"),
            Some(
                json!({
                    "title": "FFI LAN Noise_IK task",
                    "prompt": "Created via UniFFI FfiNoiseMobileTransport",
                })
                .to_string(),
            ),
            Some("ffi-idemp-create-1".into()),
        )
        .await
        .expect("LAN POST create task");
    assert_eq!(create_res.status, 201);
    let create_val: Value = serde_json::from_str(&create_res.body_json).unwrap();
    let task_id = create_val["detail"]["state"]["id"]
        .as_str()
        .expect("task id")
        .to_string();

    // Wait for `on_event_json` to receive the live encrypted `task.created`/`task.updated` event.
    let ev_deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    let mut saw_live_task_event = false;
    while tokio::time::Instant::now() < ev_deadline {
        if lan_log.lock().unwrap().events.iter().any(|ev| {
            ev.get("kind").and_then(Value::as_str) == Some("hub_event")
                && matches!(
                    ev.get("eventType").and_then(Value::as_str),
                    Some("task.created" | "task.updated")
                )
                && ev["payload"]["taskId"].as_str() == Some(task_id.as_str())
        }) {
            saw_live_task_event = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        saw_live_task_event,
        "expected encrypted HubEvent delivered to FfiMobileEventListener::on_event_json"
    );

    // Transparent >44 KiB chunked RPC via `/v1/uploads`!
    let big_payload = vec![b'M'; 56 * 1024];
    let big_b64 = BASE64_STANDARD.encode(&big_payload);
    let upload_res = lan_transport
        .rpc_json(
            "POST".into(),
            "/v1/uploads".into(),
            Some(
                json!({
                    "files": [{ "name": "ffi-chunked.txt", "dataB64": big_b64 }]
                })
                .to_string(),
            ),
            None,
        )
        .await
        .expect("FFI chunked >44 KiB RPC upload");
    assert_eq!(upload_res.status, 201);
    let upload_val: Value = serde_json::from_str(&upload_res.body_json).unwrap();
    assert_eq!(
        upload_val["attachments"][0]["name"].as_str(),
        Some("ffi-chunked.txt")
    );

    lan_transport.disconnect().await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    {
        let log = lan_log.lock().unwrap();
        assert!(
            log.states
                .iter()
                .any(|s| matches!(s, FfiMobileConnectionState::Connecting))
        );
        assert!(log.states.iter().any(|s| matches!(
            s,
            FfiMobileConnectionState::Online {
                route: FfiMobileRouteKind::LanDirect,
                ..
            }
        )));
        assert!(
            log.states
                .iter()
                .any(|s| matches!(s, FfiMobileConnectionState::Offline { .. }))
        );
    }

    // 5. Connect `FfiNoiseMobileTransport` over live `mgs-relay` (`BlindRelay`, `Noise_IK`)!
    let relay_log = Arc::new(Mutex::new(ListenerLog::default()));
    let relay_transport = FfiNoiseMobileTransport::new(
        FfiPairedRuntimeEndpoint {
            runtime_id: runtime_id.clone(),
            runtime_public_key_b64: pub_key_b64.clone(),
            mailbox_id: mailbox_id.clone(),
            lan_address: None,
            relay_url: Some(relay.ws_base_url()),
            relay_token: Some("ffi-relay-secret".into()),
            route_preference: FfiRoutePreference::Automatic,
            app_version: "0.2.0".into(),
            device_name: "iPhone Relay".into(),
        },
        relay_mobile_keys.private_key.clone(),
        None,
        Some(Box::new(RecordingEventListener {
            log: Arc::clone(&relay_log),
        })),
    )
    .unwrap();

    let relay_ack = relay_transport
        .connect()
        .await
        .expect("FFI Noise_IK connect over live mgs-relay");
    assert_eq!(relay_ack.client_id, relay_outcome.client_id);
    assert_eq!(relay_ack.route, FfiMobileRouteKind::BlindRelay);
    assert_eq!(
        relay_transport.active_route().await,
        Some(FfiMobileRouteKind::BlindRelay)
    );
    assert!(relay_transport.ping_rtt_ms().await.expect("Relay ping") < 5_000);

    // Verify task created over LAN is visible via encrypted Relay RPC!
    let list_res = relay_transport
        .rpc_json(
            "GET".into(),
            format!("/v1/projects/{project_id}/tasks"),
            None,
            None,
        )
        .await
        .expect("Relay GET tasks");
    assert_eq!(list_res.status, 200);
    let list_val: Value = serde_json::from_str(&list_res.body_json).unwrap();
    assert!(
        list_val["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"].as_str() == Some(task_id.as_str()))
    );

    // 6. Revoke Relay client -> verify fail-fast `ServerRejected("client_revoked")` + `on_revoked`!
    let rev_resp = http
        .delete(format!(
            "{}/api/hub/mobile/clients/{}",
            server.url, relay_outcome.client_id
        ))
        .send()
        .await
        .unwrap();
    assert!(rev_resp.status().is_success());
    tokio::time::sleep(Duration::from_millis(100)).await;
    relay_transport.disconnect().await.unwrap();

    let rev_err = relay_transport.reconnect_with_backoff(3, 50, 200).await;
    assert!(matches!(
        rev_err,
        Err(FfiError::ServerRejected { ref code, .. }) if code == "client_revoked"
    ));
    assert!(matches!(
        relay_transport.state(),
        FfiMobileConnectionState::Revoked { .. }
    ));

    let rev_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < rev_deadline {
        if !relay_log.lock().unwrap().revocations.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        !relay_log.lock().unwrap().revocations.is_empty(),
        "expected FfiMobileEventListener::on_revoked to fire on revocation"
    );

    // 7. Verify non-revoked reconnect_with_backoff failure transitions listener Connecting -> Offline!
    let offline_log = Arc::new(Mutex::new(ListenerLog::default()));
    let unreachable_transport = FfiNoiseMobileTransport::new(
        FfiPairedRuntimeEndpoint {
            runtime_id: runtime_id.clone(),
            runtime_public_key_b64: pub_key_b64.clone(),
            mailbox_id: String::new(),
            lan_address: None,
            relay_url: None,
            relay_token: None,
            route_preference: FfiRoutePreference::LanOnly,
            app_version: "0.2.0".into(),
            device_name: "Offline Probe".into(),
        },
        lan_mobile_keys.private_key,
        None,
        Some(Box::new(RecordingEventListener {
            log: Arc::clone(&offline_log),
        })),
    )
    .unwrap();
    let offline_err = unreachable_transport
        .reconnect_with_backoff(2, 10, 20)
        .await;
    assert!(matches!(
        offline_err,
        Err(FfiError::NoAvailableRoute { .. })
    ));
    {
        let states = &offline_log.lock().unwrap().states;
        assert!(matches!(
            states.first(),
            Some(FfiMobileConnectionState::Connecting)
        ));
        assert!(matches!(
            states.last(),
            Some(FfiMobileConnectionState::Offline { reason: Some(_) })
        ));
    }

    server.stop();
    server.wait_for_shutdown().await;
    relay.shutdown().await;
}
