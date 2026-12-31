//! Comprehensive parity tests for the `mgs-core` Store & Persistence track.
//!
//! Covers `fs`, `validate/**`, `task_store`, `attachments`, `general_workspace`,
//! `runtime_lease`, `idempotency`, `node_export`, and real TS-written `.mangosteen/` fixtures.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mgs_core::attachments::{
    StageUploadInput, StoreDirectAttachmentInput, claim_attachments_in_hub, copy_attachments,
    discard_staged_attachments_in_hub, format_attachment_size, normalize_attachment_name,
    normalize_attachments, read_attachment_for_serve, read_staged_attachment_for_serve_in_hub,
    remove_attachment, serve_worktree_image, stage_upload_in_hub, store_direct_attachment,
    sweep_staged_uploads_in_hub, validate_staged_attachment_ids_in_hub,
};
#[cfg(unix)]
use mgs_core::fs::list_dir_safe;
use mgs_core::fs::{
    AtomicWriteOptions, NamedAdvisoryLockOptions, atomic_write_buffer, atomic_write_file,
    atomic_write_json, canonical_root, is_process_alive, normalize_platform_path_for,
    read_bounded_text, read_json_strict, read_jsonl_trace_incremental, resolve_safe_path,
    tasklist_csv_contains_pid, with_file_lock_sync, with_named_advisory_lock,
    with_project_write_lock,
};
use mgs_core::general_workspace::{
    GENERAL_PROJECT_META_ID, ReadScratchFileOptions, ensure_general_task_scratch_dir_in_hub,
    ensure_general_workspace_initialized_sync_in_hub, is_general_workspace,
    is_general_workspace_path_in_hub, list_general_task_scratch_files_in_hub,
    read_general_task_scratch_file_in_hub, remove_general_task_scratch_dir_in_hub,
};
use mgs_core::idempotency::{
    IdempotencyBeginResult, IdempotencyStore, IdempotencyStoreOptions, hash_idempotency_request,
    validate_idempotency_key,
};
use mgs_core::node_export::{
    NodeClientConfigLike, NodeExportConfig, NodeExportConfigInput, NodeExportValidationReason,
    NodeExportValidationResult, RemoveNodeExportResult, is_insecure_non_loopback_url,
    node_export_config_path, read_node_export_config, remove_node_export_config,
    validate_node_export_against_client, write_node_export_config,
};
use mgs_core::runtime_lease::{
    RUNTIME_CAPABILITIES_M0, RUNTIME_CAPABILITIES_M2, RUNTIME_CONFLICT_EXIT_CODE,
    RuntimeCapabilitiesOptions, RuntimeHealthProbeMode, RuntimeHealthProbeResult,
    RuntimeLeaseOptions, RuntimeLockRecord, acquire_runtime_lease, build_runtime_capabilities,
    ensure_runtime_id, parse_linux_proc_stat_start_ticks, parse_macos_boot_time, read_runtime_id,
    read_runtime_lock_record, runtime_id_path, runtime_lock_path,
};
#[cfg(target_os = "linux")]
use mgs_core::runtime_lease::{read_process_start_ticks, read_system_boot_id};
use mgs_core::task_store::{
    ObservedTaskContext, PlanMarkdownPatch, TaskMutationOutput, UpdateIndexDiffStatsOptions,
    compute_effective_task_signals, compute_task_plan_sha256, create_task_record,
    delete_task_record, ensure_git_local_exclude, generate_task_id, is_project_initialized,
    mutate_task, read_project_meta, read_project_meta_or_null, read_task_index,
    read_task_plan_markdown, read_task_plan_snapshot, read_task_state, rebuild_task_index,
    save_task_plan_snapshot, task_json_path, tasks_index_path, tasks_root_dir,
    update_task_index_diff_stats, write_project_meta,
};
use mgs_core::validate::{
    DeriveTitleOptions, DeriveTitlePasteBlock, MarkdownKind, assert_safe_extension_keys,
    assert_task_id, clip_head_tail_utf8, derive_title_from_prompt, is_default_task_title,
    is_safe_https_url, is_valid_git_branch_name, is_valid_git_ref_name, normalize_reason,
    normalize_title, sanitize_harness_session_title, sanitize_output, truncate_utf8,
    validate_agent_run_record, validate_git_branch_name, validate_git_remote_name,
    validate_github_repo_slug, validate_markdown_content, validate_model_target,
    validate_project_metadata, validate_provider_sessions, validate_queued_turn,
    validate_task_index, validate_task_message, validate_task_promotion_record,
    validate_task_state,
};
use mgs_protocol::{
    AttachmentSource, ElicitationField, ElicitationFieldKind, GENERAL_WORKSPACE_NAME,
    GitRemoteProvider, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_TOTAL_BYTES, MAX_ATTACHMENTS_PER_ITEM,
    MAX_TASK_BYTES, MangosteenErrorCode, PrState, PrivacyMode, ProjectMetadata, ReviewFinding,
    ReviewFindingDisposition, ReviewFindingSeverity, ReviewReport, ReviewVerdict, SCHEMA_VERSION,
    TaskChecksSnapshot, TaskDeliveryMode, TaskDeliveryState, TaskDiffStats, TaskInteractionMode,
    TaskMessage, TaskMessageRole, TaskPrLink, TaskState, TaskStatus, TaskTier, TaskTitleSource,
    TaskWorktreeState, WorkspaceKind,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[cfg(unix)]
use std::os::unix::fs::{PermissionsExt, symlink};

fn init_test_project(root: &Path) -> ProjectMetadata {
    let now = 1_700_000_000_000i64;
    let meta = ProjectMetadata {
        schema_version: SCHEMA_VERSION,
        project_id: "proj-test01".to_string(),
        kind: Some(WorkspaceKind::Project),
        name: "Test Project".to_string(),
        privacy_mode: PrivacyMode::Local,
        output_language: None,
        shell: None,
        checks: None,
        github: None,
        worktree: None,
        created_at: now,
        updated_at: now,
    };
    write_project_meta(root, &meta).expect("write project meta")
}

fn make_sample_task(id: &str, title: &str, now: i64) -> TaskState {
    TaskState {
        schema_version: SCHEMA_VERSION,
        id: id.to_string(),
        title: title.to_string(),
        title_source: Some(TaskTitleSource::User),
        status: TaskStatus::Open,
        pinned: None,
        revision: 1,
        mode: TaskInteractionMode::Auto,
        tier: TaskTier::Standard,
        worktree: TaskWorktreeState {
            enabled: false,
            branch_mode: None,
            branch_owned: None,
            path: None,
            branch: None,
            base_branch: None,
            base_ref: None,
            base_head: None,
            setup_status: None,
            setup_error: None,
            copied_files: None,
            recycled_at: None,
        },
        messages: Vec::new(),
        queued_turns: Vec::new(),
        runs: Vec::new(),
        provider_sessions: BTreeMap::new(),
        next_dispatch_seq: None,
        latest_checks: None,
        latest_review: None,
        delivery: None,
        attachments: Vec::new(),
        attention_reason: None,
        compacted_summary: None,
        compacted_up_to_message_id: None,
        compacted_files: None,
        promoted_to: None,
        handed_off_from: None,
        handed_off_to: None,
        created_at: now,
        updated_at: now,
        closed_at: None,
    }
}

fn valid_png_bytes() -> Vec<u8> {
    vec![
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]
}

fn valid_jpeg_bytes() -> Vec<u8> {
    vec![
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]
}

// ---------------------------------------------------------------------------
// 1. fs.rs: atomic writes, bounded reads, symlink/traversal guards, JSONL trace, locks
// ---------------------------------------------------------------------------

#[test]
fn fs_atomic_write_preserves_bytes_mode_and_leaves_no_tmp_files() {
    let dir = TempDir::new().unwrap();
    let target = dir.path().join("nested").join("file.bin");
    for (bytes, mode) in [
        (b"hello world".as_slice(), 0o600),
        (b"".as_slice(), 0o644),
        (&[0u8, 1, 2, 255, 128][..], 0o600),
    ] {
        atomic_write_buffer(&target, bytes, AtomicWriteOptions::with_mode(mode)).unwrap();
        assert_eq!(fs::read(&target).unwrap(), bytes);
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            mode
        );
        let leftovers: Vec<String> = fs::read_dir(target.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "unexpected tmp leftovers: {leftovers:?}"
        );
    }
}

#[test]
fn fs_normalize_platform_path_and_safe_path_guards() {
    assert_eq!(
        normalize_platform_path_for(r"c:\repo\project", true),
        r"C:\repo\project"
    );
    assert_eq!(normalize_platform_path_for("d:/work", true), "D:/work");
    assert_eq!(normalize_platform_path_for(r"c:\repo", false), r"c:\repo");

    let dir = TempDir::new().unwrap();
    assert_eq!(
        canonical_root(Path::new("")).unwrap_err().code,
        MangosteenErrorCode::InvalidPath
    );
    assert_eq!(
        canonical_root(Path::new("bad\x00path")).unwrap_err().code,
        MangosteenErrorCode::InvalidPath
    );
    let file_path = dir.path().join("regular.txt");
    fs::write(&file_path, "x").unwrap();
    assert_eq!(
        canonical_root(&file_path).unwrap_err().code,
        MangosteenErrorCode::InvalidPath
    );

    // Path traversal & backslash & absolute rejection
    for bad in [
        "../escape",
        "a/../b",
        "./a",
        "",
        "/etc/passwd",
        r"a\b",
        "a//b",
        "C:foo",
        "bad\x07seg",
    ] {
        assert_eq!(
            resolve_safe_path(dir.path(), &[bad]).unwrap_err().code,
            MangosteenErrorCode::InvalidPath,
            "expected InvalidPath for {bad:?}"
        );
    }

    // Valid nested path succeeds even when not yet created
    let safe = resolve_safe_path(dir.path(), &[".mangosteen", "tasks", "task-abcdef"]).unwrap();
    assert!(safe.ends_with(".mangosteen/tasks/task-abcdef"));

    // Symlink rejection in resolve_safe_path, read_bounded_text, and list_dir_safe
    #[cfg(unix)]
    {
        let outside = TempDir::new().unwrap();
        let outside_file = outside.path().join("secret.txt");
        fs::write(&outside_file, "top-secret").unwrap();
        let link_path = dir.path().join("link.txt");
        symlink(&outside_file, &link_path).unwrap();

        assert_eq!(
            resolve_safe_path(dir.path(), &["link.txt"])
                .unwrap_err()
                .code,
            MangosteenErrorCode::SymlinkNotAllowed
        );
        assert_eq!(
            read_bounded_text(&link_path, 1024).unwrap_err().code,
            MangosteenErrorCode::SymlinkNotAllowed
        );

        let link_dir = dir.path().join("link_dir");
        symlink(outside.path(), &link_dir).unwrap();
        assert_eq!(
            resolve_safe_path(dir.path(), &["link_dir", "secret.txt"])
                .unwrap_err()
                .code,
            MangosteenErrorCode::SymlinkNotAllowed
        );
        assert_eq!(
            list_dir_safe(&link_dir).unwrap_err().code,
            MangosteenErrorCode::SymlinkNotAllowed
        );

        // list_dir_safe skips symlink entries inside a normal directory
        let entries = list_dir_safe(dir.path()).unwrap();
        assert!(entries.iter().any(|e| e.name == "regular.txt"));
        assert!(!entries.iter().any(|e| e.name == "link.txt"));
        assert!(!entries.iter().any(|e| e.name == "link_dir"));
    }
}

#[test]
fn fs_read_bounded_text_and_json_strict_error_codes() {
    let dir = TempDir::new().unwrap();
    assert_eq!(
        read_bounded_text(&dir.path().join("missing.json"), 1024)
            .unwrap_err()
            .code,
        MangosteenErrorCode::NotFound
    );
    assert_eq!(
        read_bounded_text(dir.path(), 1024).unwrap_err().code,
        MangosteenErrorCode::InvalidPath
    );

    let big = dir.path().join("big.txt");
    fs::write(&big, "a".repeat(200)).unwrap();
    assert_eq!(
        read_bounded_text(&big, 100).unwrap_err().code,
        MangosteenErrorCode::CorruptRecord
    );

    let bad_utf8 = dir.path().join("bad.bin");
    fs::write(&bad_utf8, [0xff, 0xfe, 0xfd]).unwrap();
    assert_eq!(
        read_bounded_text(&bad_utf8, 1024).unwrap_err().code,
        MangosteenErrorCode::CorruptRecord
    );

    let bad_json = dir.path().join("bad.json");
    fs::write(&bad_json, "{not valid json").unwrap();
    assert_eq!(
        read_json_strict::<Value>(&bad_json, 1024).unwrap_err().code,
        MangosteenErrorCode::CorruptRecord
    );
}

#[test]
fn fs_jsonl_trace_incremental_handles_appends_partial_lines_and_pagination() {
    let dir = TempDir::new().unwrap();
    let trace_path = dir.path().join("run-1.events.jsonl");

    // Write 2 complete lines + 1 partial trailing line
    fs::write(
        &trace_path,
        "{\"seq\":1,\"type\":\"turn.start\"}\n{\"seq\":2,\"type\":\"thinking\",\"text\":\"hi\"}\n{\"seq\":3,\"type\":\"tool",
    )
    .unwrap();

    let page1 = read_jsonl_trace_incremental(&trace_path, 1024 * 1024, 0, 1).unwrap();
    assert_eq!(page1.total_events, 2);
    assert_eq!(page1.events.len(), 1);
    assert_eq!(page1.next_seq, 1);
    assert!(page1.has_more);

    let page2 = read_jsonl_trace_incremental(&trace_path, 1024 * 1024, 1, 10).unwrap();
    assert_eq!(page2.total_events, 2);
    assert_eq!(page2.events.len(), 1);
    assert_eq!(page2.next_seq, 2);
    assert!(!page2.has_more);

    // Complete line 3 and add line 4 without trailing newline (valid JSON at EOF)
    fs::write(
        &trace_path,
        "{\"seq\":1,\"type\":\"turn.start\"}\n{\"seq\":2,\"type\":\"thinking\",\"text\":\"hi\"}\n{\"seq\":3,\"type\":\"tool.start\"}\n{\"seq\":4,\"type\":\"run.end\"}",
    )
    .unwrap();
    let page3 = read_jsonl_trace_incremental(&trace_path, 1024 * 1024, 2, 10).unwrap();
    assert_eq!(page3.total_events, 4);
    assert_eq!(page3.events.len(), 2);
    assert_eq!(page3.next_seq, 4);
    assert!(!page3.has_more);
}

#[tokio::test]
async fn fs_advisory_locks_live_protection_dead_recovery_and_mutual_exclusion() {
    // Process liveness safety checks
    assert!(is_process_alive(std::process::id()));
    assert!(!is_process_alive(0));
    assert!(!is_process_alive(u32::MAX));
    assert!(!is_process_alive(999_999_991));

    // Windows tasklist CSV parser exact quoted PID column matching
    assert!(tasklist_csv_contains_pid(
        "\"mgs.exe\",\"4242\",\"Console\",\"1\",\"12,340 K\"\r\n",
        4242
    ));
    assert!(!tasklist_csv_contains_pid(
        "\"other.exe\",\"9999\",\"Console\",\"1\",\"4242 K\"\r\n",
        4242
    ));
    assert!(!tasklist_csv_contains_pid(
        "INFO: No tasks are running which match the specified criteria (PID 4242).\r\n",
        4242
    ));

    // 1. Live-PID lock is NEVER stolen even with ancient timestamp and stale_ms = 1
    {
        let dir = TempDir::new().unwrap();
        let lock_path = dir.path().join("state.lock");
        fs::write(
            &lock_path,
            json!({ "token": "live-tok", "pid": std::process::id(), "createdAt": 1000 })
                .to_string(),
        )
        .unwrap();
        let err = with_named_advisory_lock(
            &lock_path,
            NamedAdvisoryLockOptions {
                wait_timeout_ms: Some(50),
                stale_ms: Some(1),
                poll_ms: Some(10),
                ..Default::default()
            },
            || async { Ok(()) },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, MangosteenErrorCode::LockTimeout);
        assert!(lock_path.exists());
    }

    // 2. Dead-PID lock IS recovered cleanly by both sync and async locks
    {
        let dir = TempDir::new().unwrap();
        let lock_path = dir.path().join("dead.lock");
        fs::write(
            &lock_path,
            json!({ "token": "dead", "pid": 999_999_991u32, "createdAt": 1_700_000_000_000i64 })
                .to_string(),
        )
        .unwrap();
        let res = with_file_lock_sync(&lock_path, || Ok("recovered")).unwrap();
        assert_eq!(res, "recovered");
        assert!(!lock_path.exists());
    }

    // 3. Concurrent async tasks never overlap and leave zero files
    {
        let dir = TempDir::new().unwrap();
        let lock_path = dir.path().join("mutex.lock");
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for i in 0..8usize {
            let lp = lock_path.clone();
            let active = active.clone();
            let max_active = max_active.clone();
            handles.push(tokio::spawn(async move {
                with_named_advisory_lock(
                    &lp,
                    NamedAdvisoryLockOptions::default(),
                    move || async move {
                        let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                        max_active.fetch_max(cur, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(3)).await;
                        active.fetch_sub(1, Ordering::SeqCst);
                        if i % 3 == 0 {
                            return Err(mgs_protocol::MangosteenError::new(
                                MangosteenErrorCode::ExecutionFailed,
                                format!("boom-{i}"),
                            ));
                        }
                        Ok(i)
                    },
                )
                .await
            }));
        }
        for (i, h) in handles.into_iter().enumerate() {
            let res = h.await.unwrap();
            if i % 3 == 0 {
                assert!(res.is_err());
            } else {
                assert_eq!(res.unwrap(), i);
            }
        }
        assert_eq!(max_active.load(Ordering::SeqCst), 1);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    // 4. with_project_write_lock serializes concurrent callers
    {
        let dir = TempDir::new().unwrap();
        init_test_project(dir.path());
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for i in 0..6usize {
            let root = dir.path().to_path_buf();
            let active = active.clone();
            let max_active = max_active.clone();
            handles.push(tokio::spawn(async move {
                with_project_write_lock(&root, move || async move {
                    let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                    max_active.fetch_max(cur, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(3)).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok(i)
                })
                .await
            }));
        }
        for (i, h) in handles.into_iter().enumerate() {
            assert_eq!(h.await.unwrap().unwrap(), i);
        }
        assert_eq!(max_active.load(Ordering::SeqCst), 1);
    }
}

// ---------------------------------------------------------------------------
// 2. validate/**: primitives, git, input, project, runs, task
// ---------------------------------------------------------------------------

#[test]
fn validate_primitives_and_git_rules() {
    assert!(is_safe_https_url(&json!("https://example.com/a"), 1024));
    assert!(is_safe_https_url(&json!("http://localhost:4318"), 1024));
    assert!(!is_safe_https_url(&json!("javascript:alert(1)"), 1024));
    assert!(!is_safe_https_url(&json!("file:///etc/passwd"), 1024));

    assert!(assert_task_id("task-abc123").is_ok());
    assert_eq!(
        assert_task_id("task-BAD").unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        assert_task_id("../task-abc123").unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );

    let mut bad_map = serde_json::Map::new();
    bad_map.insert("__proto__".into(), json!({}));
    assert_eq!(
        assert_safe_extension_keys(&bad_map, "obj", MangosteenErrorCode::CorruptRecord, 128)
            .unwrap_err()
            .code,
        MangosteenErrorCode::CorruptRecord
    );

    let (trunc, was_trunc) = truncate_utf8("你好世界", 7);
    assert!(was_trunc);
    assert_eq!(trunc, "你好");

    // Git branch / ref / remote / repo slug
    assert!(is_valid_git_branch_name("feat/登录优化"));
    assert!(is_valid_git_branch_name("task/fix-123"));
    assert!(!is_valid_git_branch_name("HEAD"));
    assert!(!is_valid_git_branch_name("-leading-dash"));
    assert!(!is_valid_git_branch_name("a..b"));
    assert!(!is_valid_git_branch_name("a.lock"));
    assert!(!is_valid_git_branch_name("a@{0}"));
    assert!(!is_valid_git_ref_name("@"));

    assert_eq!(
        validate_github_repo_slug("  owner/repo-1.2 ").unwrap(),
        "owner/repo-1.2"
    );
    assert_eq!(
        validate_github_repo_slug("bad/repo/extra")
            .unwrap_err()
            .code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(validate_git_branch_name(" main ").unwrap(), "main");
    assert_eq!(
        validate_git_branch_name("HEAD").unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(validate_git_remote_name("origin").unwrap(), "origin");
    assert_eq!(
        validate_git_remote_name("-origin").unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        validate_git_remote_name("origin.lock").unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        validate_git_remote_name("HEAD").unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );
}

#[test]
fn validate_input_title_derivation_and_sanitization_parity() {
    assert!(is_default_task_title("新任务"));
    assert!(is_default_task_title("New Chat"));
    assert!(!is_default_task_title("修复 Bug"));

    // Matches tests/core/task_title.test.ts exactly
    assert_eq!(
        derive_title_from_prompt("你好，帮我看看为什么登录态刷新会死循环。", None),
        "为什么登录态刷新会死循环"
    );
    assert_eq!(
        derive_title_from_prompt(
            "Hi, could you please fix the OAuth token refresh loop?",
            None
        ),
        "fix the OAuth token refresh loop?"
    );
    assert_eq!(derive_title_from_prompt("hi", None), "hi");
    assert_eq!(derive_title_from_prompt("帮我修", None), "帮我修");
    assert_eq!(
        derive_title_from_prompt(
            "Import these dependencies into the project\nnpm ERR! ERESOLVE unable to resolve",
            None
        ),
        "Import these dependencies into the..."
    );

    let raw_stack = [
        "Traceback (most recent call last):",
        r#"  File "app/server.py", line 42, in handle"#,
        "    raise TimeoutError('db pool exhausted')",
        "怎么解决这个连接池超时问题？",
    ]
    .join("\n");
    assert_eq!(
        derive_title_from_prompt(&raw_stack, None),
        "怎么解决这个连接池超时问题？"
    );

    let with_code_fence = [
        "```ts",
        "const foo = bar();",
        "export function baz() {}",
        "```",
        "请问上面的函数为什么在 Safari 下报错？",
    ]
    .join("\n");
    assert_eq!(
        derive_title_from_prompt(&with_code_fence, None),
        "上面的函数为什么在 Safari 下报错？"
    );

    let pasted = "ERROR line 1\nERROR line 2\n\n帮我排查上面的构建报错";
    let paste_opts = DeriveTitleOptions {
        paste_blocks: vec![DeriveTitlePasteBlock {
            start: 0,
            end: "ERROR line 1\nERROR line 2".len(),
        }],
        ..Default::default()
    };
    assert_eq!(
        derive_title_from_prompt(pasted, Some(&paste_opts)),
        "排查上面的构建报错"
    );

    let only_trace = [
        "Traceback (most recent call last):",
        r#"  File "src/auth.py", line 18, in verify"#,
        "ValueError: invalid JWT signature",
    ]
    .join("\n");
    assert_eq!(
        derive_title_from_prompt(&only_trace, None),
        "ValueError: invalid JWT signature"
    );

    assert_eq!(
        derive_title_from_prompt(
            "优化 @src/hub/drivers/acp_driver.ts:120-180 的会话标题解析",
            None
        ),
        "优化 acp_driver.ts 的会话标题解析"
    );

    let long_zh = "现在发起一个新的会话会把用户的第一个消息当作会话标题，那么主流产品是怎么设定这个会话标题的呢？";
    assert_eq!(
        derive_title_from_prompt(long_zh, None),
        "现在发起一个新的会话会把用户的第一个消息当作会话标题"
    );

    let long_en = "Refactor the sidebar conversation list rendering pipeline so keyboard navigation stays responsive";
    let derived_en = derive_title_from_prompt(long_en, None);
    assert!(derived_en.chars().count() <= 40);
    assert!(derived_en.ends_with("..."));
    assert!(!derived_en.ends_with(" ..."));

    assert_eq!(
        derive_title_from_prompt(
            "   ",
            Some(&DeriveTitleOptions {
                mention_paths: vec!["src/core/task_engine.ts".into()],
                ..Default::default()
            })
        ),
        "处理 task_engine.ts"
    );
    assert_eq!(
        derive_title_from_prompt(
            "",
            Some(&DeriveTitleOptions {
                attachment_names: vec!["error-screenshot.png".into()],
                ..Default::default()
            })
        ),
        "查看 error-screenshot.png"
    );
    assert_eq!(
        derive_title_from_prompt(
            "",
            Some(&DeriveTitleOptions {
                fallback: Some("新对话".into()),
                ..Default::default()
            })
        ),
        "新对话"
    );

    // sanitize_harness_session_title
    assert_eq!(
        sanitize_harness_session_title("「主流 AI 会话标题生成策略。」").as_deref(),
        Some("主流 AI 会话标题生成策略")
    );
    assert_eq!(
        sanitize_harness_session_title("\"Fix OAuth token refresh\"").as_deref(),
        Some("Fix OAuth token refresh")
    );
    assert_eq!(
        sanitize_harness_session_title("New session - 2026-12-09T10:07:29.444Z"),
        None
    );
    assert_eq!(sanitize_harness_session_title("Empty conversation"), None);
    assert_eq!(sanitize_harness_session_title("Untitled"), None);
    assert_eq!(sanitize_harness_session_title("新对话"), None);
    assert_eq!(
        sanitize_harness_session_title("You are working inside Mangosteen task task-123"),
        None
    );
    assert_eq!(sanitize_harness_session_title("第一行\n第二行"), None);
    assert_eq!(sanitize_harness_session_title(&"a".repeat(85)), None);

    // normalize_title / normalize_reason / validate_markdown_content
    assert_eq!(normalize_title("  fix   bug  ").unwrap(), "fix bug");
    assert_eq!(
        normalize_title("   ").unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(normalize_reason("  ok  ", "原因").unwrap(), "ok");
    assert_eq!(
        validate_markdown_content("bad\x00md", MarkdownKind::Plan, true)
            .unwrap_err()
            .code,
        MangosteenErrorCode::InvalidInput
    );

    // sanitize_output + clip_head_tail_utf8
    let raw = "\x1b[31mERROR\x1b[0m Bearer abc.def token=secret123 sk-1234567890abcdef -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----";
    let sanitized = sanitize_output(raw, 4096);
    assert!(!sanitized.truncated);
    assert!(!sanitized.text.contains("\x1b["));
    assert!(sanitized.text.contains("Bearer [REDACTED]"));
    assert!(sanitized.text.contains("token=[REDACTED]"));
    assert!(sanitized.text.contains("[CREDENTIAL REDACTED]"));
    assert!(sanitized.text.contains("[PRIVATE KEY REDACTED]"));

    let clipped = clip_head_tail_utf8(&"你好世界".repeat(50), 20, 20, true);
    assert!(clipped.truncated);
    assert!(clipped.text.contains("已截断中间"));
}

#[test]
fn validate_project_runs_and_task_edge_cases() {
    // Legacy project.json stripping & schema_mismatch
    let legacy_project = json!({
        "schemaVersion": SCHEMA_VERSION,
        "projectId": "proj-legacy1",
        "name": "Legacy",
        "privacyMode": "local",
        "routing": { "default": "codex" },
        "automation": { "autoCheck": true, "autoHeal": false },
        "gitee": { "repo": "o/r" },
        "checks": {
            "failFast": true,
            "commands": [
                { "id": "typecheck", "name": " Typecheck ", "command": " bun run typecheck ", "runOnAutoCheck": true, "matchPaths": [" src/** "] }
            ]
        },
        "createdAt": 1000,
        "updatedAt": 2000
    });
    let meta = validate_project_metadata(&legacy_project).unwrap();
    assert_eq!(meta.project_id, "proj-legacy1");
    let cmds = &meta.checks.unwrap().commands;
    assert_eq!(cmds[0].name, "Typecheck");
    assert_eq!(cmds[0].command, "bun run typecheck");
    assert_eq!(
        cmds[0].match_paths.as_deref(),
        Some(&["src/**".to_string()][..])
    );

    assert_eq!(
        validate_project_metadata(&json!({ "schemaVersion": 6 }))
            .unwrap_err()
            .code,
        MangosteenErrorCode::SchemaMismatch
    );
    assert!(
        validate_model_target(
            &json!({ "harness": "codex", "model": "gpt-5", "reasoningEffort": "high" }),
            "t"
        )
        .is_ok()
    );
    assert_eq!(
        validate_model_target(&json!({ "harness": "unknown", "model": "m" }), "t")
            .unwrap_err()
            .code,
        MangosteenErrorCode::CorruptRecord
    );

    // QueuedTurn drops retired harness runnerOverride cleanly instead of failing task load
    let qt = validate_queued_turn(&json!({
        "id": "qt-1",
        "createdAt": 100,
        "text": "hello",
        "mode": "auto",
        "runnerOverride": { "harness": "retired-cli", "model": "old-model" }
    }))
    .unwrap();
    assert!(qt.runner_override.is_none());

    // Paste blocks overlapping / out-of-bounds rejection
    let base_msg = json!({
        "id": "msg-abc123",
        "role": "user",
        "at": 1_700_000_000_000i64,
        "text": "0123456789",
        "pasteBlocks": [
            { "start": 0, "end": 6, "lineCount": 4 },
            { "start": 5, "end": 9, "lineCount": 4 }
        ]
    });
    assert_eq!(
        validate_task_message(&base_msg).unwrap_err().code,
        MangosteenErrorCode::CorruptRecord
    );
    let oob_msg = json!({
        "id": "msg-abc123",
        "role": "user",
        "at": 1_700_000_000_000i64,
        "text": "0123456789",
        "pasteBlocks": [{ "start": 0, "end": 20, "lineCount": 4 }]
    });
    assert_eq!(
        validate_task_message(&oob_msg).unwrap_err().code,
        MangosteenErrorCode::CorruptRecord
    );

    // AgentRunRecord & ProviderSessions
    let valid_run = json!({
        "id": "run-1",
        "taskId": "task-abc123",
        "action": "turn",
        "harness": "codex",
        "model": "gpt-5",
        "status": "succeeded",
        "startedAt": 100,
        "endedAt": 200,
        "exitCode": 0,
        "durationMs": 100,
        "logPath": "runs/run-1.log",
        "usage": {
            "inputTokens": 10,
            "uncachedInputTokens": 5,
            "cacheReadTokens": 5,
            "cacheWriteTokens": 0,
            "outputTokens": 20,
            "reasoningTokens": 3,
            "totalTokens": 30
        },
        "cost": {
            "apiCostUsd": 0.01,
            "equivalentCostUsd": 0.01,
            "billingMode": "api",
            "costSource": "reported",
            "quotaPool": "default",
            "currency": "USD"
        }
    });
    assert!(validate_agent_run_record(&valid_run).is_ok());

    let sessions = validate_provider_sessions(&json!({
        "lead:codex:gpt-5": {
            "harness": "codex",
            "model": "gpt-5",
            "sessionId": "sess-1",
            "lastSyncedAt": 100,
            "lastDispatchId": "d-1",
            "dispatchSeq": 1,
            "healthy": true,
            "reuseKey": "a".repeat(64)
        }
    }))
    .unwrap();
    assert_eq!(sessions.len(), 1);

    // Promotion record validation
    assert!(
        validate_task_promotion_record(&json!({
            "projectId": "p1",
            "projectName": "P1",
            "taskId": "task-abc123",
            "taskTitle": "Promoted",
            "promotedAt": 100
        }))
        .is_ok()
    );
}

// ---------------------------------------------------------------------------
// 3. task_store.rs: CRUD, revision OCC, size cap, snapshots, signals, index rebuild
// ---------------------------------------------------------------------------

#[tokio::test]
async fn task_store_lifecycle_occ_noop_sizecap_and_snapshots() {
    let dir = TempDir::new().unwrap();
    assert!(!is_project_initialized(dir.path()));
    assert!(read_project_meta_or_null(dir.path()).unwrap().is_none());

    init_test_project(dir.path());
    assert!(is_project_initialized(dir.path()));
    assert_eq!(
        read_project_meta(dir.path()).unwrap().project_id,
        "proj-test01"
    );

    // ensure_git_local_exclude works for both .git dir and gitdir worktree pointer
    fs::create_dir_all(dir.path().join(".git")).unwrap();
    ensure_git_local_exclude(dir.path()).unwrap();
    let exclude = fs::read_to_string(dir.path().join(".git/info/exclude")).unwrap();
    assert!(exclude.contains("/.mangosteen/"));

    let task_id = generate_task_id();
    let state = make_sample_task(&task_id, "Initial", 1_700_000_000_000);
    let created = create_task_record(dir.path(), &state, Some("# Plan v1"))
        .await
        .unwrap();
    assert_eq!(created.revision, 1);
    assert_eq!(
        read_task_plan_markdown(dir.path(), &task_id)
            .unwrap()
            .as_deref(),
        Some("# Plan v1")
    );

    // No-op mutateTask preserves revision & updatedAt
    let before = read_task_state(dir.path(), &task_id).unwrap();
    let noop = mutate_task(dir.path(), &task_id, Some(1), |cur, _| async move {
        Ok(TaskMutationOutput::state_only(cur))
    })
    .await
    .unwrap();
    assert_eq!(noop.revision, 1);
    assert_eq!(noop.updated_at, before.updated_at);

    // Revision conflict
    let conflict = mutate_task(dir.path(), &task_id, Some(99), |mut cur, _| async move {
        cur.title = "Conflict".into();
        Ok(TaskMutationOutput::state_only(cur))
    })
    .await
    .unwrap_err();
    assert_eq!(conflict.code, MangosteenErrorCode::RevisionConflict);

    // Invalid plan pre-validation fails BEFORE writing task.json
    let bad_plan_err = mutate_task(dir.path(), &task_id, Some(1), |mut cur, _| async move {
        cur.title = "ShouldNotCommit".into();
        Ok(TaskMutationOutput {
            state: cur,
            plan_markdown: Some(PlanMarkdownPatch::Write("bad\x00plan".into())),
            diff_stats: None,
            preserve_updated_at: false,
            observed_code_tree_hash: None,
            observed_base_branch_head: None,
            observed_baseline_head: None,
        })
    })
    .await
    .unwrap_err();
    assert_eq!(bad_plan_err.code, MangosteenErrorCode::InvalidInput);
    assert_eq!(
        read_task_state(dir.path(), &task_id).unwrap().title,
        "Initial"
    );

    // preserve_updated_at keeps old timestamp
    let pinned_res = mutate_task(dir.path(), &task_id, Some(1), |mut cur, _| async move {
        cur.pinned = Some(true);
        Ok(TaskMutationOutput {
            state: cur,
            plan_markdown: None,
            diff_stats: None,
            preserve_updated_at: true,
            observed_code_tree_hash: None,
            observed_base_branch_head: None,
            observed_baseline_head: None,
        })
    })
    .await
    .unwrap();
    assert_eq!(pinned_res.revision, 2);
    assert_eq!(pinned_res.updated_at, before.updated_at);

    // Oversized task (> MAX_TASK_BYTES) rejected atomically with PayloadTooLarge
    let before_disk = fs::read(task_json_path(dir.path(), &task_id).unwrap()).unwrap();
    let huge_messages: Vec<TaskMessage> = (0..40)
        .map(|i| TaskMessage {
            delegation: None,
            id: format!("msg-big-{i}"),
            role: TaskMessageRole::Assistant,
            at: 1_700_000_000_000 + i,
            text: "x".repeat(60_000),
            mode: None,
            run_id: None,
            harness: None,
            model: None,
            effective_model: None,
            model_fallback: None,
            attachments: None,
            mentions: None,
            paste_blocks: None,
            slash_command: None,
            skill_name: None,
            steps_summary: None,
            blocks: None,
            checkpoint: None,
            review_report: None,
            consultation: None,
            checks_snapshot: None,
            questions: None,
        })
        .collect();
    let too_large = mutate_task(dir.path(), &task_id, None, move |mut cur, _| async move {
        cur.messages = huge_messages;
        Ok(TaskMutationOutput::state_only(cur))
    })
    .await
    .unwrap_err();
    assert_eq!(too_large.code, MangosteenErrorCode::PayloadTooLarge);
    assert_eq!(
        fs::read(task_json_path(dir.path(), &task_id).unwrap()).unwrap(),
        before_disk
    );
    assert!(before_disk.len() <= MAX_TASK_BYTES);

    // Plan snapshots round-trip case-insensitively and reject invalid hashes
    let md = "# Plan snapshot\n中文内容";
    let hash = save_task_plan_snapshot(dir.path(), &task_id, md).unwrap();
    assert_eq!(hash, compute_task_plan_sha256(md));
    assert_eq!(
        read_task_plan_snapshot(dir.path(), &task_id, &hash)
            .unwrap()
            .as_deref(),
        Some(md)
    );
    assert_eq!(
        read_task_plan_snapshot(dir.path(), &task_id, &hash.to_uppercase())
            .unwrap()
            .as_deref(),
        Some(md)
    );
    assert_eq!(
        read_task_plan_snapshot(dir.path(), &task_id, "../../etc/passwd").unwrap(),
        None
    );

    // update_task_index_diff_stats skips lock on no-op
    let stats = TaskDiffStats {
        additions: 10,
        deletions: 2,
        files_changed: 3,
    };
    update_task_index_diff_stats(
        dir.path(),
        &task_id,
        stats,
        UpdateIndexDiffStatsOptions::default(),
    )
    .await
    .unwrap();
    let lock_path = dir.path().join(".mangosteen").join(".lock");
    fs::write(
        &lock_path,
        json!({ "token": "held", "pid": std::process::id(), "createdAt": 1_700_000_000_000i64 })
            .to_string(),
    )
    .unwrap();
    // Must not block/timeout because stats are unchanged
    update_task_index_diff_stats(
        dir.path(),
        &task_id,
        stats,
        UpdateIndexDiffStatsOptions::default(),
    )
    .await
    .unwrap();
    fs::remove_file(&lock_path).unwrap();

    // rebuild_task_index isolates corrupt / wrong-version / __proto__ task dirs
    let bad1 = tasks_root_dir(dir.path()).unwrap().join("task-corrupt1");
    fs::create_dir_all(&bad1).unwrap();
    fs::write(bad1.join("task.json"), "{ truncated").unwrap();
    let bad2 = tasks_root_dir(dir.path()).unwrap().join("task-corrupt2");
    fs::create_dir_all(&bad2).unwrap();
    fs::write(
        bad2.join("task.json"),
        json!({ "schemaVersion": 999, "id": "task-corrupt2" }).to_string(),
    )
    .unwrap();

    let rebuilt = rebuild_task_index(dir.path(), None).unwrap();
    assert_eq!(rebuilt.tasks.len(), 1);
    assert_eq!(rebuilt.tasks[0].id, task_id);

    // delete_task_record removes directory and index entry
    delete_task_record(dir.path(), &task_id).await.unwrap();
    assert_eq!(read_task_index(dir.path()).unwrap().tasks.len(), 0);
}

#[test]
fn task_store_effective_signals_waivers_staleness_and_pr_boundary() {
    let mut state = make_sample_task("task-sig001", "Signals", 1_000);
    state.latest_checks = Some(TaskChecksSnapshot {
        id: "chk-1".into(),
        ran_at: 2_000,
        code_tree_hash: Some("tree-1".into()),
        base_branch_head: Some("base-1".into()),
        all_passed: false,
        partial: None,
        applicable_count: None,
        results: Vec::new(),
    });
    state.latest_review = Some(ReviewReport {
        evidence: None,
        id: "rev-1".into(),
        reviewer_harness: "codex".into(),
        reviewer_model: "gpt-5".into(),
        verdict: ReviewVerdict::Concern,
        summary: "minor".into(),
        markdown: "md".into(),
        verification_note: None,
        findings: Some(vec![ReviewFinding {
            id: "F1".into(),
            severity: ReviewFindingSeverity::Low,
            title: "nit".into(),
            detail: None,
            files: None,
            suggestion: None,
            disposition: Some(ReviewFindingDisposition::Waived),
            waived_reason: Some("accepted".into()),
            waived_at: Some(2_500),
        }]),
        verified_checks: None,
        reviewed_code_tree_hash: Some("tree-1".into()),
        reviewed_base_branch_head: Some("base-1".into()),
        reviewed_commit: None,
        reviewer_session_id: None,
        reviewed_at: 2_100,
    });
    state.messages.push(TaskMessage {
        delegation: None,
        id: "msg-q1".into(),
        role: TaskMessageRole::Assistant,
        at: 2_200,
        text: "Need input".into(),
        mode: None,
        run_id: None,
        harness: None,
        model: None,
        effective_model: None,
        model_fallback: None,
        attachments: None,
        mentions: None,
        paste_blocks: None,
        slash_command: None,
        skill_name: None,
        steps_summary: None,
        blocks: None,
        checkpoint: None,
        review_report: None,
        consultation: None,
        checks_snapshot: None,
        questions: Some(vec![ElicitationField {
            key: "confirm".into(),
            kind: ElicitationFieldKind::Boolean,
            header: None,
            title: "Proceed?".into(),
            description: None,
            required: true,
            options: None,
            default_value: None,
            custom_field_key: None,
            custom_placeholder: None,
            custom_replaces_selection: None,
            secret: None,
            format: None,
            min_length: None,
            max_length: None,
            min_items: None,
            max_items: None,
            minimum: None,
            maximum: None,
            integer: None,
        }]),
    });

    // Fresh tree: checks failed, waived review -> Pass, pending questions -> true
    let sig1 = compute_effective_task_signals(
        &state,
        &ObservedTaskContext {
            current_code_tree_hash: Some("tree-1"),
            current_base_branch_head: Some("base-1"),
            current_baseline_head: None,
        },
    );
    assert_eq!(sig1.checks_all_passed, Some(false));
    assert_eq!(sig1.review_verdict, Some(ReviewVerdict::Pass));
    assert!(sig1.has_pending_questions);
    assert!(!sig1.checks_stale);
    assert!(!sig1.review_stale);

    // Base branch drifted -> both checks and review become stale
    let sig2 = compute_effective_task_signals(
        &state,
        &ObservedTaskContext {
            current_code_tree_hash: Some("tree-1"),
            current_base_branch_head: Some("base-2"),
            current_baseline_head: None,
        },
    );
    assert!(sig2.checks_stale);
    assert!(sig2.checks_base_drifted);
    assert!(sig2.review_stale);
    assert!(sig2.review_base_drifted);
    assert_eq!(sig2.checks_all_passed, None);
    assert_eq!(sig2.review_verdict, None);

    // Open PR delivered after checks & question suppresses pre-delivery failure/question and detects undelivered changes
    state.delivery = Some(TaskDeliveryState {
        delivered_at: 3_000,
        mode: TaskDeliveryMode::Pr,
        commit_hash: None,
        short_hash: None,
        commit_message: None,
        target_branch: Some("main".into()),
        files_count: Some(1),
        code_tree_hash: Some("tree-0".into()),
        pushed_to_remote: Some(true),
        push_remote: Some("origin".into()),
        pushed_at: Some(3_000),
        push_error: None,
        pr: Some(TaskPrLink {
            provider: GitRemoteProvider::Github,
            repo: "owner/repo".into(),
            number: 42,
            provider_id: None,
            url: "https://github.com/owner/repo/pull/42".into(),
            title: "PR".into(),
            head_branch: "task/a".into(),
            base_branch: "main".into(),
            state: PrState::Open,
            merged_at: None,
            merge_commit: None,
            head_ref_oid: None,
            ci_status: None,
            ci_failed_names: None,
            last_synced_at: 3_000,
        }),
    });
    let sig3 = compute_effective_task_signals(
        &state,
        &ObservedTaskContext {
            current_code_tree_hash: Some("tree-1"),
            current_base_branch_head: Some("base-1"),
            current_baseline_head: None,
        },
    );
    assert_eq!(sig3.checks_all_passed, None);
    assert!(!sig3.has_pending_questions);
    assert!(sig3.has_undelivered_changes);
}

// ---------------------------------------------------------------------------
// 4. attachments.rs: MIME whitelist, limits, staging, claiming, direct archival, worktree images
// ---------------------------------------------------------------------------

#[test]
fn attachments_whitelist_limits_lifecycle_and_worktree_preview() {
    let hub = TempDir::new().unwrap();
    let target = TempDir::new().unwrap();
    let copy_target = TempDir::new().unwrap();

    // Disallowed types rejected
    for bad in ["evil.svg", "evil.html", "run.exe", "noext"] {
        assert_eq!(
            stage_upload_in_hub(
                hub.path(),
                &[StageUploadInput {
                    name: bad.into(),
                    bytes: b"x".to_vec(),
                }]
            )
            .unwrap_err()
            .code,
            MangosteenErrorCode::InvalidInput
        );
    }

    // Limits
    assert_eq!(
        stage_upload_in_hub(
            hub.path(),
            &[StageUploadInput {
                name: "big.png".into(),
                bytes: vec![0u8; MAX_ATTACHMENT_BYTES + 1],
            }]
        )
        .unwrap_err()
        .code,
        MangosteenErrorCode::PayloadTooLarge
    );
    let too_many: Vec<StageUploadInput> = (0..=MAX_ATTACHMENTS_PER_ITEM)
        .map(|i| StageUploadInput {
            name: format!("f-{i}.txt"),
            bytes: b"ok".to_vec(),
        })
        .collect();
    assert_eq!(
        stage_upload_in_hub(hub.path(), &too_many).unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        stage_upload_in_hub(
            hub.path(),
            &[
                StageUploadInput {
                    name: "a.zip".into(),
                    bytes: vec![0u8; 8 * 1024 * 1024],
                },
                StageUploadInput {
                    name: "b.zip".into(),
                    bytes: vec![0u8; 8 * 1024 * 1024],
                },
                StageUploadInput {
                    name: "c.zip".into(),
                    bytes: vec![0u8; 8 * 1024 * 1024],
                },
            ]
        )
        .unwrap_err()
        .code,
        MangosteenErrorCode::PayloadTooLarge
    );
    assert_eq!(
        format_attachment_size(MAX_ATTACHMENT_TOTAL_BYTES as u64),
        "20.00 MB"
    );

    // Filename normalization including multi-byte CJK UTF-8 ceiling
    assert_eq!(
        normalize_attachment_name("../../etc/passwd.txt"),
        "passwd.txt"
    );
    assert_eq!(
        normalize_attachment_name(r"evil\win\report.pdf"),
        "report.pdf"
    );
    assert_eq!(
        normalize_attachment_name("bad\x00name\x1f.png"),
        "badname.png"
    );
    assert_eq!(normalize_attachment_name("   "), "attachment");
    let cjk_long = format!("{}.png", "中文测试截图文档".repeat(12));
    let normalized = normalize_attachment_name(&cjk_long);
    assert!(normalized.ends_with(".png"));
    assert!(normalized.len() <= 120);

    // Full stage -> preview -> validate -> claim -> serve -> copy -> remove
    let png = valid_png_bytes();
    let pdf = b"%PDF-1.4\nhello".to_vec();
    let staged = stage_upload_in_hub(
        hub.path(),
        &[
            StageUploadInput {
                name: "截图.png".into(),
                bytes: png.clone(),
            },
            StageUploadInput {
                name: "日志.pdf".into(),
                bytes: pdf.clone(),
            },
        ],
    )
    .unwrap();
    assert_eq!(staged.len(), 2);
    assert_eq!(staged[0].sha256.len(), 64);

    let preview = read_staged_attachment_for_serve_in_hub(hub.path(), &staged[0].id).unwrap();
    assert_eq!(preview.bytes, png);
    assert_eq!(preview.headers["Content-Type"], "image/png");
    assert!(preview.headers["Content-Disposition"].contains("inline"));
    assert_eq!(preview.headers["X-Content-Type-Options"], "nosniff");
    assert_eq!(preview.headers["Content-Security-Policy"], "sandbox");

    assert_eq!(
        read_staged_attachment_for_serve_in_hub(hub.path(), "../../etc/passwd")
            .unwrap_err()
            .code,
        MangosteenErrorCode::InvalidInput
    );

    let ids: Vec<String> = staged.iter().map(|m| m.id.clone()).collect();
    assert_eq!(
        validate_staged_attachment_ids_in_hub(hub.path(), &ids)
            .unwrap()
            .len(),
        2
    );

    let claimed = claim_attachments_in_hub(hub.path(), &ids, target.path(), &[]).unwrap();
    assert_eq!(claimed.len(), 2);

    let served_pdf = read_attachment_for_serve(target.path(), &claimed[1].id, &claimed).unwrap();
    assert_eq!(served_pdf.bytes, pdf);
    assert!(served_pdf.headers["Content-Disposition"].contains("attachment"));
    assert!(served_pdf.headers["Content-Disposition"].contains("filename*=UTF-8''"));

    let copied = copy_attachments(target.path(), &claimed, copy_target.path()).unwrap();
    assert_eq!(copied.len(), 2);

    // Direct raster archival + dedup + allow_create=false
    let direct1 = store_direct_attachment(
        target.path(),
        StoreDirectAttachmentInput {
            name: "wrong-ext.png",
            bytes: &valid_jpeg_bytes(),
            source: Some(AttachmentSource::Assistant),
            caption: Some("Generated chart"),
            existing: &claimed,
            require_raster_image: true,
            allow_create: true,
        },
    )
    .unwrap();
    assert!(!direct1.reused);
    assert_eq!(direct1.meta.mime_type, "image/jpeg");
    assert!(direct1.meta.name.ends_with(".jpg"));

    let direct2 = store_direct_attachment(
        target.path(),
        StoreDirectAttachmentInput {
            name: "again.jpg",
            bytes: &valid_jpeg_bytes(),
            source: Some(AttachmentSource::Assistant),
            caption: None,
            existing: std::slice::from_ref(&direct1.meta),
            require_raster_image: true,
            allow_create: false,
        },
    )
    .unwrap();
    assert!(direct2.reused);
    assert_eq!(direct2.meta.id, direct1.meta.id);

    // Fake raster rejected
    assert_eq!(
        store_direct_attachment(
            target.path(),
            StoreDirectAttachmentInput {
                name: "fake.png",
                bytes: b"not a png image at all",
                source: None,
                caption: None,
                existing: &[],
                require_raster_image: true,
                allow_create: true,
            }
        )
        .unwrap_err()
        .code,
        MangosteenErrorCode::InvalidInput
    );

    // Remove attachment
    let remaining = remove_attachment(target.path(), &claimed[0].id, &claimed, false).unwrap();
    assert_eq!(remaining.len(), 1);
    assert!(
        !target
            .path()
            .join(format!("{}.png", claimed[0].id))
            .exists()
    );

    // Discard staged upload
    let extra = stage_upload_in_hub(
        hub.path(),
        &[StageUploadInput {
            name: "temp.txt".into(),
            bytes: b"tmp".to_vec(),
        }],
    )
    .unwrap();
    discard_staged_attachments_in_hub(hub.path(), &[extra[0].id.clone()]);
    assert_eq!(
        read_staged_attachment_for_serve_in_hub(hub.path(), &extra[0].id)
            .unwrap_err()
            .code,
        MangosteenErrorCode::NotFound
    );

    // Sweep expired staged uploads (passing a future timestamp > TTL)
    let _to_expire = stage_upload_in_hub(
        hub.path(),
        &[StageUploadInput {
            name: "old.txt".into(),
            bytes: b"old".to_vec(),
        }],
    )
    .unwrap();
    let far_future = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
        + 48 * 60 * 60 * 1000;
    assert_eq!(sweep_staged_uploads_in_hub(hub.path(), Some(far_future)), 1);

    // normalize_attachments validation
    let valid_val = json!([{
        "id": "ATT-abc123",
        "name": "ok.png",
        "mimeType": "image/png",
        "size": 10,
        "sha256": "a".repeat(64),
        "addedAt": 1000
    }]);
    assert_eq!(
        normalize_attachments(Some(&valid_val))
            .unwrap()
            .unwrap()
            .len(),
        1
    );
    assert!(normalize_attachments(None).unwrap().is_none());
    assert_eq!(
        normalize_attachments(Some(&json!([{
            "id": "ATT-abc123",
            "name": "ok.png",
            "mimeType": "image/svg+xml",
            "size": 10,
            "sha256": "a".repeat(64),
            "addedAt": 1000
        }])))
        .unwrap_err()
        .code,
        MangosteenErrorCode::CorruptRecord
    );

    // Worktree image preview (PNG + SVG + symlink guard)
    let wt = TempDir::new().unwrap();
    fs::create_dir_all(wt.path().join("assets")).unwrap();
    fs::write(wt.path().join("assets/logo.png"), &png).unwrap();
    fs::write(wt.path().join("assets/icon.svg"), "<svg/>").unwrap();
    let wt_png = serve_worktree_image(wt.path(), "assets/logo.png", false).unwrap();
    assert_eq!(wt_png.mime_type, "image/png");
    let wt_svg = serve_worktree_image(wt.path(), "assets/icon.svg", false).unwrap();
    assert_eq!(wt_svg.mime_type, "image/svg+xml");
    assert_eq!(wt_svg.headers["Content-Security-Policy"], "sandbox");
    assert_eq!(
        serve_worktree_image(wt.path(), "../secret.png", false)
            .unwrap_err()
            .code,
        MangosteenErrorCode::InvalidInput
    );
    #[cfg(unix)]
    {
        let out = TempDir::new().unwrap();
        let out_png = out.path().join("ext.png");
        fs::write(&out_png, &png).unwrap();
        symlink(&out_png, wt.path().join("assets/link.png")).unwrap();
        assert_eq!(
            serve_worktree_image(wt.path(), "assets/link.png", false)
                .unwrap_err()
                .code,
            MangosteenErrorCode::SymlinkNotAllowed
        );
    }
}

// ---------------------------------------------------------------------------
// 5. general_workspace.rs: bootstrap, conflict guard, scratch sandbox files
// ---------------------------------------------------------------------------

#[test]
fn general_workspace_bootstrap_conflict_and_scratch_files() {
    let hub = TempDir::new().unwrap();
    let init1 = ensure_general_workspace_initialized_sync_in_hub(hub.path()).unwrap();
    assert_eq!(init1.project.project_id, GENERAL_PROJECT_META_ID);
    assert_eq!(init1.project.name, GENERAL_WORKSPACE_NAME);
    assert_eq!(init1.project.kind, Some(WorkspaceKind::General));
    assert!(is_general_workspace(&init1.root));
    assert!(is_general_workspace_path_in_hub(hub.path(), &init1.root));
    assert!(tasks_index_path(&init1.root).unwrap().exists());

    // Idempotent second call
    let init2 = ensure_general_workspace_initialized_sync_in_hub(hub.path()).unwrap();
    assert_eq!(init2.project.created_at, init1.project.created_at);

    // Refuses to overwrite a regular project directory at `<hub>/general`
    let hub2 = TempDir::new().unwrap();
    let general_dir = hub2.path().join("general");
    fs::create_dir_all(&general_dir).unwrap();
    init_test_project(&general_dir);
    assert_eq!(
        ensure_general_workspace_initialized_sync_in_hub(hub2.path())
            .unwrap_err()
            .code,
        MangosteenErrorCode::Conflict
    );

    // Scratch directory file listing, classification, truncation, and cleanup
    let task_id = "task-scr001";
    let scratch_dir = ensure_general_task_scratch_dir_in_hub(hub.path(), task_id).unwrap();
    fs::create_dir_all(scratch_dir.join("sub")).unwrap();
    fs::create_dir_all(scratch_dir.join("node_modules")).unwrap();
    fs::write(scratch_dir.join("node_modules/ignored.txt"), "skip").unwrap();
    fs::write(scratch_dir.join("notes.md"), "# Hello").unwrap();
    fs::write(scratch_dir.join("sub/plain_no_ext"), "hello text").unwrap();
    fs::write(scratch_dir.join("sub/bin.dat"), [0u8, 1, 2, 0, 3]).unwrap();
    fs::write(scratch_dir.join("big.txt"), "a".repeat(300 * 1024)).unwrap();

    let files = list_general_task_scratch_files_in_hub(hub.path(), task_id, 200).unwrap();
    assert!(!files.iter().any(|f| f.path.contains("node_modules")));
    let notes = files.iter().find(|f| f.path == "notes.md").unwrap();
    assert!(notes.is_text);
    assert_eq!(notes.mime_type, "text/markdown; charset=utf-8");
    let plain = files.iter().find(|f| f.path == "sub/plain_no_ext").unwrap();
    assert!(plain.is_text);
    let bin = files.iter().find(|f| f.path == "sub/bin.dat").unwrap();
    assert!(!bin.is_text && !bin.is_image);
    assert_eq!(bin.mime_type, "application/octet-stream");

    let preview = read_general_task_scratch_file_in_hub(
        hub.path(),
        task_id,
        "big.txt",
        ReadScratchFileOptions::default(),
    )
    .unwrap();
    assert!(preview.truncated);
    assert_eq!(preview.bytes.len(), 256 * 1024);
    assert!(preview.text.is_some());
    assert_eq!(preview.headers["X-Content-Type-Options"], "nosniff");
    assert_eq!(preview.headers["Content-Security-Policy"], "sandbox");

    let raw_full = read_general_task_scratch_file_in_hub(
        hub.path(),
        task_id,
        "big.txt",
        ReadScratchFileOptions {
            download: true,
            raw: false,
        },
    )
    .unwrap();
    assert!(!raw_full.truncated);
    assert_eq!(raw_full.bytes.len(), 300 * 1024);
    assert!(raw_full.text.is_none());
    assert!(raw_full.headers["Content-Disposition"].starts_with("attachment;"));

    assert_eq!(
        read_general_task_scratch_file_in_hub(
            hub.path(),
            task_id,
            "../other",
            ReadScratchFileOptions::default()
        )
        .unwrap_err()
        .code,
        MangosteenErrorCode::InvalidPath
    );

    remove_general_task_scratch_dir_in_hub(hub.path(), task_id);
    assert!(!scratch_dir.exists());
}

// ---------------------------------------------------------------------------
// 6. runtime_lease.rs: capabilities, proc parsing, lease lifecycle, staleness, TCP health probe, runtimeId
// ---------------------------------------------------------------------------

#[tokio::test]
async fn runtime_lease_parity_and_health_probe() {
    assert_eq!(RUNTIME_CONFLICT_EXIT_CODE, 78);
    assert_eq!(RUNTIME_CAPABILITIES_M0, &["runtime-id", "attached-runtime"]);
    assert_eq!(
        RUNTIME_CAPABILITIES_M2,
        &["runtime-id", "attached-runtime", "scope-local"]
    );
    assert_eq!(
        build_runtime_capabilities(Some(&RuntimeCapabilitiesOptions {
            scope_local: true,
            attached_runtime: Some(false),
            automations: true,
        })),
        vec!["runtime-id", "scope-local", "automations"]
    );

    // /proc/<pid>/stat & macOS kern.boottime parsing
    let tricky_stat = "4242 (bun (worker) v2) S 1 4242 4242 0 -1 4194304 100 0 0 0 12 3 0 0 20 0 4 0 987654321 123456 500";
    assert_eq!(
        parse_linux_proc_stat_start_ticks(tricky_stat).as_deref(),
        Some("987654321")
    );
    assert_eq!(
        parse_linux_proc_stat_start_ticks("4242 (short) S 1 2 3"),
        None
    );
    assert_eq!(
        parse_macos_boot_time("{ sec = 1700000000, usec = 123456 } Tue Nov 14 22:13:20 2023\n")
            .as_deref(),
        Some("1700000000:123456")
    );
    #[cfg(target_os = "linux")]
    {
        assert_ne!(read_system_boot_id(), "unknown");
        let ticks = read_process_start_ticks(std::process::id()).unwrap();
        assert!(ticks.bytes().all(|b| b.is_ascii_digit()));
    }

    // Acquire, updatePort, idempotent release, post-release updatePort no-op
    let hub = TempDir::new().unwrap();
    let lease = acquire_runtime_lease(
        Some(hub.path()),
        RuntimeLeaseOptions {
            get_boot_id: Some(Arc::new(|| "boot-abc".into())),
            get_start_ticks: Some(Arc::new(|_| Some("111222".into()))),
            generate_nonce: Some(Arc::new(|| "nonce-1".into())),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(lease.lock_path(), runtime_lock_path(Some(hub.path())));
    assert_eq!(lease.record().instance_nonce, "nonce-1");
    #[cfg(unix)]
    assert_eq!(
        fs::metadata(lease.lock_path())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    lease.update_port(4318).unwrap();
    assert_eq!(
        read_runtime_lock_record(Some(hub.path()))
            .unwrap()
            .unwrap()
            .port,
        Some(4318)
    );
    lease.release();
    assert!(!lease.lock_path().exists());
    lease.release();
    lease.update_port(4319).unwrap();
    assert!(!lease.lock_path().exists());

    // Hardlink ENOTSUP fallback
    let lease_fb = acquire_runtime_lease(
        Some(hub.path()),
        RuntimeLeaseOptions {
            port: Some(4318),
            get_boot_id: Some(Arc::new(|| "boot-fb".into())),
            get_start_ticks: Some(Arc::new(|_| Some("777".into()))),
            generate_nonce: Some(Arc::new(|| "nonce-fb".into())),
            link_file: Some(Arc::new(|_, _| {
                Err(std::io::Error::new(ErrorKind::Unsupported, "ENOTSUP"))
            })),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        read_runtime_lock_record(Some(hub.path()))
            .unwrap()
            .unwrap()
            .instance_nonce,
        "nonce-fb"
    );
    lease_fb.release();

    // Stale lock reclamation: bootId mismatch, same PID, startTicks mismatch, dead PID, corrupt JSON
    for (name, rec, cur_pid, cur_boot, alive_fn, ticks_fn) in [
        (
            "boot_mismatch",
            RuntimeLockRecord {
                schema_version: 1,
                pid: 9001,
                boot_id: "boot-old".into(),
                start_ticks: "555".into(),
                port: Some(4318),
                instance_nonce: "old".into(),
            },
            9002u32,
            "boot-new",
            Arc::new(|_: u32| true) as Arc<dyn Fn(u32) -> bool + Send + Sync>,
            Arc::new(|_: u32| Some("555".into()))
                as Arc<dyn Fn(u32) -> Option<String> + Send + Sync>,
        ),
        (
            "same_pid",
            RuntimeLockRecord {
                schema_version: 1,
                pid: 7000,
                boot_id: "boot-same".into(),
                start_ticks: "123".into(),
                port: Some(4318),
                instance_nonce: "old".into(),
            },
            7000u32,
            "boot-same",
            Arc::new(|_: u32| true),
            Arc::new(|_: u32| Some("123".into())),
        ),
        (
            "ticks_mismatch",
            RuntimeLockRecord {
                schema_version: 1,
                pid: 7777,
                boot_id: "boot-same".into(),
                start_ticks: "1000".into(),
                port: Some(4318),
                instance_nonce: "old".into(),
            },
            8888u32,
            "boot-same",
            Arc::new(|_: u32| true),
            Arc::new(|pid: u32| Some(if pid == 7777 { "9999" } else { "10000" }.into())),
        ),
        (
            "dead_pid",
            RuntimeLockRecord {
                schema_version: 1,
                pid: 65432,
                boot_id: "boot-same".into(),
                start_ticks: "4200".into(),
                port: Some(4318),
                instance_nonce: "old".into(),
            },
            65433u32,
            "boot-same",
            Arc::new(|pid: u32| pid == 65433),
            Arc::new(|pid: u32| (pid == 65433).then(|| "4300".into())),
        ),
    ] {
        let sub = TempDir::new().unwrap();
        atomic_write_json(
            &runtime_lock_path(Some(sub.path())),
            &rec,
            AtomicWriteOptions::with_mode(0o600),
        )
        .unwrap();
        let boot_str = cur_boot.to_string();
        let reclaimed = acquire_runtime_lease(
            Some(sub.path()),
            RuntimeLeaseOptions {
                current_pid: Some(cur_pid),
                get_boot_id: Some(Arc::new(move || boot_str.clone())),
                is_process_alive: Some(alive_fn),
                get_start_ticks: Some(ticks_fn),
                generate_nonce: Some(Arc::new(|| "winner".into())),
                probe_health: RuntimeHealthProbeMode::Disabled,
                ..Default::default()
            },
        )
        .await
        .unwrap_or_else(|e| panic!("expected reclaim for {name}, got {e:?}"));
        assert_eq!(reclaimed.record().instance_nonce, "winner");
        reclaimed.release();
    }

    // Live conflict with real TCP /api/health endpoint
    {
        let sub = TempDir::new().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"ok":true,"instanceNonce":"live-http-nonce"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let rec = RuntimeLockRecord {
            schema_version: 1,
            pid: 6001,
            boot_id: "boot-http".into(),
            start_ticks: "8888".into(),
            port: Some(port),
            instance_nonce: "live-http-nonce".into(),
        };
        atomic_write_json(
            &runtime_lock_path(Some(sub.path())),
            &rec,
            AtomicWriteOptions::with_mode(0o600),
        )
        .unwrap();

        let err = acquire_runtime_lease(
            Some(sub.path()),
            RuntimeLeaseOptions {
                current_pid: Some(6002),
                get_boot_id: Some(Arc::new(|| "boot-http".into())),
                is_process_alive: Some(Arc::new(|_| true)),
                get_start_ticks: Some(Arc::new(|pid| {
                    Some(if pid == 6001 { "8888" } else { "9999" }.into())
                })),
                ..Default::default()
            },
        )
        .await
        .err()
        .expect("expected live conflict");
        assert_eq!(err.code, MangosteenErrorCode::RuntimeAlreadyRunning);
        assert!(err.message.contains(&format!("127.0.0.1:{port}")));
        let details = err.details.unwrap();
        assert_eq!(details["exitCode"], json!(78));
        assert_eq!(details["holderPid"], json!(6001));
        assert_eq!(details["healthConfirmed"], json!(true));
        server.await.unwrap();

        // Failing probe NEVER treats live lock as stale
        let err2 = acquire_runtime_lease(
            Some(sub.path()),
            RuntimeLeaseOptions {
                current_pid: Some(6003),
                get_boot_id: Some(Arc::new(|| "boot-http".into())),
                is_process_alive: Some(Arc::new(|_| true)),
                get_start_ticks: Some(Arc::new(|pid| {
                    Some(if pid == 6001 { "8888" } else { "9999" }.into())
                })),
                probe_health: RuntimeHealthProbeMode::Custom(Arc::new(|_| {
                    Box::pin(async { None::<RuntimeHealthProbeResult> })
                })),
                ..Default::default()
            },
        )
        .await
        .err()
        .expect("expected live conflict even when probe fails");
        assert_eq!(err2.code, MangosteenErrorCode::RuntimeAlreadyRunning);
        assert_eq!(err2.details.unwrap()["healthConfirmed"], json!(false));
    }

    // release never deletes a lock owned by a different instanceNonce
    {
        let sub = TempDir::new().unwrap();
        let lease_a = acquire_runtime_lease(
            Some(sub.path()),
            RuntimeLeaseOptions {
                current_pid: Some(1111),
                get_boot_id: Some(Arc::new(|| "boot-1".into())),
                get_start_ticks: Some(Arc::new(|_| Some("100".into()))),
                generate_nonce: Some(Arc::new(|| "nonce-a".into())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        atomic_write_json(
            &runtime_lock_path(Some(sub.path())),
            &RuntimeLockRecord {
                schema_version: 1,
                pid: 2222,
                boot_id: "boot-1".into(),
                start_ticks: "200".into(),
                port: Some(4318),
                instance_nonce: "nonce-b".into(),
            },
            AtomicWriteOptions::with_mode(0o600),
        )
        .unwrap();
        lease_a.release();
        assert_eq!(
            read_runtime_lock_record(Some(sub.path()))
                .unwrap()
                .unwrap()
                .instance_nonce,
            "nonce-b"
        );
    }

    // runtime.json persistence + fail-closed on corrupt + symlink rejection
    {
        let sub = TempDir::new().unwrap();
        assert!(read_runtime_id(Some(sub.path())).unwrap().is_none());
        let id1 = ensure_runtime_id(Some(sub.path())).unwrap();
        assert_eq!(
            read_runtime_id(Some(sub.path())).unwrap().as_deref(),
            Some(id1.as_str())
        );
        assert_eq!(ensure_runtime_id(Some(sub.path())).unwrap(), id1);
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(runtime_id_path(Some(sub.path())))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        let id_file = runtime_id_path(Some(sub.path()));
        fs::write(&id_file, "{ broken json").unwrap();
        assert_eq!(
            ensure_runtime_id(Some(sub.path())).unwrap_err().code,
            MangosteenErrorCode::CorruptRecord
        );
        // Must NOT overwrite corrupt content
        assert_eq!(fs::read_to_string(&id_file).unwrap(), "{ broken json");

        #[cfg(unix)]
        {
            let target = sub.path().join("other.txt");
            fs::write(&target, "x").unwrap();
            symlink(&target, runtime_lock_path(Some(sub.path()))).unwrap();
            assert_eq!(
                acquire_runtime_lease(
                    Some(sub.path()),
                    RuntimeLeaseOptions {
                        get_boot_id: Some(Arc::new(|| "b".into())),
                        get_start_ticks: Some(Arc::new(|_| Some("1".into()))),
                        ..Default::default()
                    }
                )
                .await
                .err()
                .unwrap()
                .code,
                MangosteenErrorCode::SymlinkNotAllowed
            );

            fs::remove_file(&id_file).unwrap();
            symlink(&target, &id_file).unwrap();
            assert_eq!(
                read_runtime_id(Some(sub.path())).unwrap_err().code,
                MangosteenErrorCode::CorruptRecord
            );
        }
    }
}

// ---------------------------------------------------------------------------
// 7. idempotency.rs: canonical hashing, state machine, persistence, TTL & capacity eviction
// ---------------------------------------------------------------------------

#[test]
fn idempotency_store_hashing_replay_persistence_and_ttl() {
    let dir = TempDir::new().unwrap();
    let persist = dir.path().join("mobile_idempotency.json");
    let now = Arc::new(AtomicI64::new(1_700_000_000_000));
    let now_clone = now.clone();
    let now_fn = Arc::new(move || now_clone.load(Ordering::SeqCst));

    let hash_a = hash_idempotency_request(
        "POST",
        "/v1/projects/p1/tasks/task-1/turns",
        Some(&json!({ "text": "hello", "mode": "auto" })),
    );
    let hash_a_reordered = hash_idempotency_request(
        "post",
        "/v1/projects/p1/tasks/task-1/turns",
        Some(&json!({ "mode": "auto", "text": "hello" })),
    );
    assert_eq!(hash_a, hash_a_reordered);
    // Exact SHA-256 parity vector produced by TypeScript `hashIdempotencyRequest`.
    assert_eq!(
        hash_a,
        "46db822614f3fb33c9c41188db3d421dcc84348bb2458e9a73961e26b9aeb7fd"
    );

    let hash_b = hash_idempotency_request(
        "POST",
        "/v1/projects/p1/tasks/task-1/turns",
        Some(&json!({ "text": "other", "mode": "auto" })),
    );
    assert_ne!(hash_a, hash_b);

    assert_eq!(
        validate_idempotency_key(Some("short")).unwrap_err().code,
        MangosteenErrorCode::InvalidInput
    );

    let mut store = IdempotencyStore::new(IdempotencyStoreOptions {
        persist_path: Some(persist.clone()),
        ttl_ms: Some(60_000),
        max_entries: Some(2),
        now: Some(now_fn.clone()),
    });

    assert_eq!(
        store.begin("mob-1", "req-00000001", &hash_a).unwrap(),
        IdempotencyBeginResult::Acquired
    );
    assert_eq!(
        store.begin("mob-1", "req-00000001", &hash_a).unwrap(),
        IdempotencyBeginResult::InProgress
    );
    assert_eq!(
        store.begin("mob-1", "req-00000001", &hash_b).unwrap(),
        IdempotencyBeginResult::PayloadMismatch
    );

    store
        .complete(
            "mob-1",
            "req-00000001",
            201,
            Some(json!({ "runId": "run-42" })),
        )
        .unwrap();

    match store.begin("mob-1", "req-00000001", &hash_a).unwrap() {
        IdempotencyBeginResult::Replay { status, body, .. } => {
            assert_eq!(status, 201);
            assert_eq!(body, Some(json!({ "runId": "run-42" })));
        }
        other => panic!("expected replay, got {other:?}"),
    }

    // Separate client isolated + abort
    assert_eq!(
        store.begin("mob-2", "req-00000001", &hash_b).unwrap(),
        IdempotencyBeginResult::Acquired
    );
    store.abort("mob-2", "req-00000001").unwrap();
    assert!(store.lookup("mob-2", "req-00000001").unwrap().is_none());

    // Reload from disk preserves completed receipts
    let mut reloaded = IdempotencyStore::new(IdempotencyStoreOptions {
        persist_path: Some(persist),
        ttl_ms: Some(60_000),
        max_entries: None,
        now: Some(now_fn),
    });
    assert_eq!(
        reloaded
            .lookup("mob-1", "req-00000001")
            .unwrap()
            .unwrap()
            .body,
        Some(json!({ "runId": "run-42" }))
    );

    // Expiry evicts old entries
    now.fetch_add(120_000, Ordering::SeqCst);
    assert!(reloaded.lookup("mob-1", "req-00000001").unwrap().is_none());
}

// ---------------------------------------------------------------------------
// 8. node_export.rs: secret-free persistence, loopback URL checks, client validation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn node_export_persistence_security_and_validation() {
    let hub = TempDir::new().unwrap();
    assert!(read_node_export_config(Some(hub.path())).unwrap().is_none());
    assert_eq!(
        remove_node_export_config(Some(hub.path())).await.unwrap(),
        RemoveNodeExportResult { removed: false }
    );
    assert_eq!(
        remove_node_export_config(Some(&hub.path().join("nonexistent-sub")))
            .await
            .unwrap(),
        RemoveNodeExportResult { removed: false }
    );

    let written = write_node_export_config(
        &NodeExportConfigInput {
            hub_url: "http://127.0.0.1:14318/extra/path".into(),
            node_id: "WSL-Dev".into(),
        },
        Some(hub.path()),
    )
    .await
    .unwrap();
    assert_eq!(
        written,
        NodeExportConfig {
            schema_version: 1,
            hub_url: "http://127.0.0.1:14318".into(),
            node_id: "wsl-dev".into(),
        }
    );

    let file = node_export_config_path(Some(hub.path()));
    #[cfg(unix)]
    assert_eq!(
        fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let raw_disk = fs::read_to_string(&file).unwrap();
    assert!(!raw_disk.contains("token"));
    assert_eq!(
        read_node_export_config(Some(hub.path())).unwrap(),
        Some(written.clone())
    );

    assert_eq!(
        remove_node_export_config(Some(hub.path())).await.unwrap(),
        RemoveNodeExportResult { removed: true }
    );
    assert_eq!(
        remove_node_export_config(Some(hub.path())).await.unwrap(),
        RemoveNodeExportResult { removed: false }
    );

    // Invalid inputs & corrupt file
    assert_eq!(
        write_node_export_config(
            &NodeExportConfigInput {
                hub_url: "ftp://127.0.0.1:4318".into(),
                node_id: "wsl".into(),
            },
            Some(hub.path())
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::InvalidInput
    );
    assert_eq!(
        write_node_export_config(
            &NodeExportConfigInput {
                hub_url: "http://127.0.0.1:4318".into(),
                node_id: "local".into(),
            },
            Some(hub.path())
        )
        .await
        .unwrap_err()
        .code,
        MangosteenErrorCode::InvalidInput
    );

    fs::write(&file, "{not json").unwrap();
    assert_eq!(
        read_node_export_config(Some(hub.path())).unwrap_err().code,
        MangosteenErrorCode::CorruptRecord
    );
    fs::write(
        &file,
        json!({ "schemaVersion": 2, "hubUrl": "http://127.0.0.1:4318", "nodeId": "wsl" })
            .to_string(),
    )
    .unwrap();
    assert_eq!(
        read_node_export_config(Some(hub.path())).unwrap_err().code,
        MangosteenErrorCode::CorruptRecord
    );

    // Insecure cleartext non-loopback detection (all cases from tests/core/node_export.test.ts)
    for insecure in [
        "http://192.168.1.10:4318",
        "ws://192.168.1.10:4318/ws/node",
        "HTTP://10.0.0.5:4318",
        "WS://ubuntu.internal:4318/ws/node",
        "http://0.0.0.0:4318",
        "http://127.evil.com:4318",
        "http://[fe80::1]:4318",
        "http://[::ffff:192.168.1.10]:4318",
    ] {
        assert!(
            is_insecure_non_loopback_url(insecure),
            "expected insecure: {insecure}"
        );
    }
    for safe in [
        "http://127.0.0.1:14318",
        "ws://127.0.0.1:14318/ws/node",
        "http://127.0.0.2:4318",
        "http://localhost:14318",
        "ws://localhost:14318/ws/node",
        "http://[::1]:14318",
        "ws://[::1]:14318/ws/node",
        "http://[::ffff:127.0.0.1]:14318",
        "https://192.168.1.10:4318",
        "wss://ubuntu.example.com/ws/node",
        "https://hub.example.com",
    ] {
        assert!(!is_insecure_non_loopback_url(safe), "expected safe: {safe}");
    }

    // Client validation across token rotation & mismatches
    let export_cfg = NodeExportConfig {
        schema_version: 1,
        hub_url: "http://127.0.0.1:14318".into(),
        node_id: "wsl".into(),
    };
    assert!(matches!(
        validate_node_export_against_client(&export_cfg, None),
        NodeExportValidationResult::Err {
            reason: NodeExportValidationReason::ClientMissing,
            ..
        }
    ));
    assert_eq!(
        validate_node_export_against_client(
            &export_cfg,
            Some(&NodeClientConfigLike {
                hub_url: "http://127.0.0.1:14318/".into(),
                node_id: "wsl".into(),
                token: Some("mgsn_token_v1".into()),
            })
        ),
        NodeExportValidationResult::Ok {
            hub_url: "http://127.0.0.1:14318".into(),
            node_id: "wsl".into(),
        }
    );
    assert!(matches!(
        validate_node_export_against_client(
            &export_cfg,
            Some(&NodeClientConfigLike {
                hub_url: "http://127.0.0.1:14318".into(),
                node_id: "wsl".into(),
                token: Some("   ".into()),
            })
        ),
        NodeExportValidationResult::Err {
            reason: NodeExportValidationReason::TokenMissing,
            ..
        }
    ));
    assert!(matches!(
        validate_node_export_against_client(
            &export_cfg,
            Some(&NodeClientConfigLike {
                hub_url: "http://127.0.0.1:24318".into(),
                node_id: "wsl".into(),
                token: Some("tok".into()),
            })
        ),
        NodeExportValidationResult::Err {
            reason: NodeExportValidationReason::HubUrlMismatch,
            ..
        }
    ));
    assert!(matches!(
        validate_node_export_against_client(
            &export_cfg,
            Some(&NodeClientConfigLike {
                hub_url: "http://127.0.0.1:14318".into(),
                node_id: "wsl-other".into(),
                token: Some("tok".into()),
            })
        ),
        NodeExportValidationResult::Err {
            reason: NodeExportValidationReason::NodeIdMismatch,
            ..
        }
    ));
}

// ---------------------------------------------------------------------------
// 9. Real TS-written `.mangosteen/` fixture loading & cross-runtime parity
// ---------------------------------------------------------------------------

#[test]
fn loads_real_ts_written_mangosteen_fixture_and_backfills_pr() {
    let dir = TempDir::new().unwrap();
    let mgs = dir.path().join(".mangosteen");
    let task_id = "task-a1b2c3d4e5";
    let tdir = mgs.join("tasks").join(task_id);
    fs::create_dir_all(tdir.join("runs")).unwrap();
    fs::create_dir_all(tdir.join("checks")).unwrap();
    fs::create_dir_all(tdir.join("attachments")).unwrap();

    // Realistic TS-written project.json (with legacy automation/routing/runOnAutoCheck fields)
    let project_json = json!({
        "schemaVersion": 7,
        "projectId": "proj-tsfix01",
        "kind": "project",
        "name": "Workbench",
        "privacyMode": "local",
        "outputLanguage": "zh-CN",
        "shell": "auto",
        "routing": { "lead": "codex" },
        "automation": { "autoCheck": false, "autoHeal": false, "autoReview": false },
        "checks": {
            "failFast": true,
            "commands": [
                {
                    "id": "typecheck",
                    "name": "TypeScript",
                    "command": "bun run typecheck",
                    "runOnAutoCheck": true,
                    "matchPaths": ["src/**"]
                }
            ]
        },
        "github": {
            "repo": "Jackie733/mangosteen",
            "defaultBaseBranch": "main"
        },
        "worktree": {
            "enabled": true,
            "copyFiles": [".env.local"],
            "autoCleanupIdleHours": 24
        },
        "createdAt": 1_735_000_000_000i64,
        "updatedAt": 1_735_000_010_000i64
    });
    atomic_write_json(
        &mgs.join("project.json"),
        &project_json,
        AtomicWriteOptions::default(),
    )
    .unwrap();

    // Realistic TS-written task.json (with legacy permissionMode, messages, pasteBlocks, blocks, run, PR delivery)
    let task_json = json!({
        "schemaVersion": 7,
        "id": task_id,
        "title": "修复并发锁竞态",
        "titleSource": "derived",
        "status": "open",
        "pinned": true,
        "revision": 4,
        "mode": "auto",
        "tier": "sota",
        "permissionMode": "legacy-ignored",
        "worktree": {
            "enabled": true,
            "branchMode": "spawn",
            "branchOwned": true,
            "path": "/tmp/wt/task-a1b2c3d4e5",
            "branch": "task/fix-lock",
            "baseBranch": "main",
            "baseRef": "refs/heads/main",
            "baseHead": "0123456789abcdef0123456789abcdef01234567",
            "setupStatus": "ok"
        },
        "messages": [
            {
                "id": "msg-1",
                "role": "user",
                "at": 1_735_000_001_000i64,
                "text": "修复锁问题\nconst x = 1;",
                "mode": "auto",
                "pasteBlocks": [{ "start": 6, "end": 18, "lineCount": 1, "kind": "code" }]
            },
            {
                "id": "msg-2",
                "role": "assistant",
                "at": 1_735_000_005_000i64,
                "text": "已完成修复。",
                "runId": "run-1",
                "harness": "codex",
                "model": "gpt-5",
                "blocks": [
                    {
                        "kind": "steps",
                        "summary": {
                            "thinkingMs": 500,
                            "readFiles": 2,
                            "editedFiles": ["src/core/fs.ts"],
                            "editedFilesCount": 1,
                            "commandsRun": 1,
                            "commandsFailed": 0,
                            "totalTools": 3
                        }
                    },
                    {
                        "kind": "prose",
                        "text": "已完成修复。"
                    }
                ]
            }
        ],
        "queuedTurns": [
            {
                "id": "qt-1",
                "createdAt": 1_735_000_006_000i64,
                "text": "补充测试",
                "mode": "auto",
                "runnerOverride": { "harness": "legacy-retired", "model": "old" }
            }
        ],
        "runs": [
            {
                "id": "run-1",
                "taskId": task_id,
                "action": "turn",
                "harness": "codex",
                "model": "gpt-5",
                "status": "succeeded",
                "startedAt": 1_735_000_001_500i64,
                "endedAt": 1_735_000_005_000i64,
                "exitCode": 0,
                "durationMs": 3500,
                "logPath": "runs/run-1.log",
                "codeChanged": true
            }
        ],
        "providerSessions": {
            "lead:codex:gpt-5": {
                "harness": "codex",
                "model": "gpt-5",
                "sessionId": "sess-xyz",
                "lastSyncedAt": 1_735_000_005_000i64,
                "lastDispatchId": "disp-1",
                "dispatchSeq": 1,
                "healthy": true
            }
        },
        "nextDispatchSeq": 2,
        "latestChecks": null,
        "latestReview": null,
        "delivery": {
            "deliveredAt": 1_735_000_008_000i64,
            "mode": "pr",
            "targetBranch": "main",
            "filesCount": 1,
            "codeTreeHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "pr": {
                "provider": "github",
                "repo": "Jackie733/mangosteen",
                "number": 108,
                "url": "https://github.com/Jackie733/mangosteen/pull/108",
                "title": "Fix lock race",
                "headBranch": "task/fix-lock",
                "baseBranch": "main",
                "state": "open",
                "ciStatus": "success",
                "lastSyncedAt": 1_735_000_009_000i64
            }
        },
        "attachments": [],
        "createdAt": 1_735_000_000_000i64,
        "updatedAt": 1_735_000_009_000i64
    });
    atomic_write_json(
        &tdir.join("task.json"),
        &task_json,
        AtomicWriteOptions::default(),
    )
    .unwrap();
    atomic_write_file(
        &tdir.join("plan.md"),
        "# Fix plan\n",
        AtomicWriteOptions::default(),
    )
    .unwrap();

    // Legacy index.json with hasDelivery=true and missing `pr` key -> triggers PR backfill on read_task_index!
    let legacy_index_json = json!({
        "schemaVersion": 7,
        "tasks": [
            {
                "id": task_id,
                "title": "修复并发锁竞态",
                "status": "open",
                "pinned": true,
                "mode": "auto",
                "tier": "sota",
                "branch": "task/fix-lock",
                "baseBranch": "main",
                "branchMode": "spawn",
                "worktreePath": "/tmp/wt/task-a1b2c3d4e5",
                "hasPlan": true,
                "messageCount": 2,
                "queuedCount": 1,
                "checksAllPassed": null,
                "reviewVerdict": null,
                "hasDelivery": true,
                "attentionReason": null,
                "diffStats": { "additions": 12, "deletions": 3, "filesChanged": 1 },
                "createdAt": 1_735_000_000_000i64,
                "updatedAt": 1_735_000_009_000i64
            }
        ]
    });
    atomic_write_json(
        &mgs.join("tasks/index.json"),
        &legacy_index_json,
        AtomicWriteOptions::default(),
    )
    .unwrap();

    // Validate loading project, task, plan, and index PR backfill
    let project = read_project_meta(dir.path()).unwrap();
    assert_eq!(project.project_id, "proj-tsfix01");
    assert_eq!(project.checks.as_ref().unwrap().commands.len(), 1);

    let task = read_task_state(dir.path(), task_id).unwrap();
    assert_eq!(task.revision, 4);
    assert_eq!(task.messages.len(), 2);
    assert!(task.queued_turns[0].runner_override.is_none());
    assert_eq!(
        read_task_plan_markdown(dir.path(), task_id)
            .unwrap()
            .as_deref(),
        Some("# Fix plan\n")
    );

    let index = read_task_index(dir.path()).unwrap();
    assert_eq!(index.tasks.len(), 1);
    let pr = index.tasks[0]
        .pr
        .as_ref()
        .expect("PR summary must be backfilled from task.json");
    assert_eq!(pr.number, 108);
    assert_eq!(pr.provider, GitRemoteProvider::Github);

    // Direct validate_task_state schema mismatch & valid check
    assert_eq!(
        validate_task_state(&json!({ "schemaVersion": 6 }))
            .unwrap_err()
            .code,
        MangosteenErrorCode::SchemaMismatch
    );
    assert!(validate_task_state(&task_json).is_ok());

    // Also validate strict index validator directly
    assert!(validate_task_index(&legacy_index_json).is_ok());

    // Keep unused-import-free sanity check for HashMap / Mutex
    let _m: HashMap<String, usize> = HashMap::new();
    let _g = Mutex::new(());
}

#[tokio::test]
async fn cross_runtime_ts_and_rust_bidirectional_store_interop() {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("workspace root");
    if !repo_root.join("src/core/task_engine.ts").exists() {
        return;
    }
    let Ok(bun_ver) = std::process::Command::new("bun").arg("--version").output() else {
        return;
    };
    if !bun_ver.status.success() {
        return;
    }

    // 1. TS writes a real `.mangosteen/` project + task + plan + attachment, Rust reads & mutates it
    let ts_proj = TempDir::new().unwrap();
    let ts_hub = TempDir::new().unwrap();
    let script = r##"
        import { initProject, createTask, appendTaskMessage, writeTaskPlanMarkdown, rebuildTaskIndex } from "./src/core/engine.ts";
        import { writeNodeExportConfig } from "./src/core/node_export.ts";
        import { IdempotencyStore, hashIdempotencyRequest } from "./src/core/idempotency.ts";
        import * as path from "node:path";

        const root = process.env.TEST_PROJ_ROOT!;
        const hub = process.env.TEST_HUB_DIR!;
        await initProject(root, { name: "TS Written Repo" });
        const task = await createTask(root, {
            initialPrompt: "你好，帮我看看为什么登录态刷新会死循环。",
            worktree: { enabled: false },
        });
        await appendTaskMessage(root, task.id, { role: "user", text: "你好，帮我看看为什么登录态刷新会死循环。" });
        await appendTaskMessage(root, task.id, { role: "assistant", text: "已定位原因。" });
        writeTaskPlanMarkdown(root, task.id, "# Plan from TS\n- Step 1\n");
        rebuildTaskIndex(root);
        await writeNodeExportConfig({ hubUrl: "http://127.0.0.1:14318/abc", nodeId: "TS-Node" }, hub);
        const store = new IdempotencyStore({ persistPath: path.join(hub, "mobile_idempotency.json") });
        const h = hashIdempotencyRequest("POST", "/v1/projects/p1/tasks/task-1/turns", { text: "hello", mode: "auto" });
        store.begin("mob-ts", "ts-key-00001", h);
        store.complete("mob-ts", "ts-key-00001", 200, { ok: true, from: "ts" });
        console.log(task.id);
    "##;
    let out = std::process::Command::new("bun")
        .args(["-e", script])
        .current_dir(repo_root)
        .env("TEST_PROJ_ROOT", ts_proj.path())
        .env("TEST_HUB_DIR", ts_hub.path())
        .env("MANGOSTEEN_HUB_DIR", ts_hub.path())
        .output()
        .expect("run bun fixture writer");
    assert!(
        out.status.success(),
        "bun writer failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let ts_task_id = String::from_utf8(out.stdout).unwrap().trim().to_string();

    // Rust reads everything TS wrote!
    let meta = read_project_meta(ts_proj.path()).unwrap();
    assert_eq!(meta.name, "TS Written Repo");
    assert_eq!(meta.schema_version, SCHEMA_VERSION);

    let task = read_task_state(ts_proj.path(), &ts_task_id).unwrap();
    assert_eq!(task.title, "为什么登录态刷新会死循环");
    assert_eq!(task.messages.len(), 2);
    assert_eq!(
        read_task_plan_markdown(ts_proj.path(), &ts_task_id)
            .unwrap()
            .as_deref(),
        Some("# Plan from TS\n- Step 1\n")
    );

    let idx = read_task_index(ts_proj.path()).unwrap();
    assert_eq!(idx.tasks.len(), 1);
    assert_eq!(idx.tasks[0].id, ts_task_id);
    assert!(idx.tasks[0].has_plan);

    let export_cfg = read_node_export_config(Some(ts_hub.path()))
        .unwrap()
        .expect("TS node_export.json must load in Rust");
    assert_eq!(export_cfg.hub_url, "http://127.0.0.1:14318");
    assert_eq!(export_cfg.node_id, "ts-node");

    let mut rust_idemp = IdempotencyStore::new(IdempotencyStoreOptions {
        persist_path: Some(ts_hub.path().join("mobile_idempotency.json")),
        ..Default::default()
    });
    let rust_hash = hash_idempotency_request(
        "POST",
        "/v1/projects/p1/tasks/task-1/turns",
        Some(&json!({ "mode": "auto", "text": "hello" })),
    );
    match rust_idemp
        .begin("mob-ts", "ts-key-00001", &rust_hash)
        .unwrap()
    {
        IdempotencyBeginResult::Replay { status, body, .. } => {
            assert_eq!(status, 200);
            assert_eq!(body, Some(json!({ "ok": true, "from": "ts" })));
        }
        other => panic!("expected replay from TS persisted receipt, got {other:?}"),
    }

    // 2. Rust mutates the TS-created task, then TS validates & reads it back!
    mutate_task(
        ts_proj.path(),
        &ts_task_id,
        Some(task.revision),
        |mut cur, _| async move {
            cur.title = "Rust Updated Title".into();
            Ok(TaskMutationOutput {
                state: cur,
                plan_markdown: Some(PlanMarkdownPatch::Write("# Plan from Rust\n".into())),
                diff_stats: None,
                preserve_updated_at: false,
                observed_code_tree_hash: None,
                observed_base_branch_head: None,
                observed_baseline_head: None,
            })
        },
    )
    .await
    .unwrap();

    let verify_script = r##"
        import { readProjectMeta, readTaskState, readTaskIndex, readTaskPlanMarkdown } from "./src/core/task_store.ts";
        const root = process.env.TEST_PROJ_ROOT!;
        const taskId = process.env.TEST_TASK_ID!;
        const proj = readProjectMeta(root);
        const task = readTaskState(root, taskId);
        const idx = readTaskIndex(root);
        const plan = readTaskPlanMarkdown(root, taskId);
        if (proj.name !== "TS Written Repo") throw new Error("bad proj name");
        if (task.title !== "Rust Updated Title") throw new Error("bad task title");
        if (idx.tasks[0]?.title !== "Rust Updated Title") throw new Error("bad index title");
        if (plan !== "# Plan from Rust\n") throw new Error("bad plan");
        console.log("OK");
    "##;
    let verify_out = std::process::Command::new("bun")
        .args(["-e", verify_script])
        .current_dir(repo_root)
        .env("TEST_PROJ_ROOT", ts_proj.path())
        .env("TEST_TASK_ID", &ts_task_id)
        .output()
        .expect("run bun verifier");
    assert!(
        verify_out.status.success(),
        "bun verifier failed: {}",
        String::from_utf8_lossy(&verify_out.stderr)
    );
    assert_eq!(String::from_utf8(verify_out.stdout).unwrap().trim(), "OK");
}
