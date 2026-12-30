use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use mgs_core::code_lock::{
    CodeRootLockMode, CodeRootLockOwner, acquire_code_root_lock, with_code_root_lock,
    with_code_root_lock_sync,
};
use mgs_core::elicitation::{
    ElicitationRiskLevel, MAX_PERSISTED_QUESTION_OPTIONS, MAX_PERSISTED_QUESTIONS,
    build_recommended_content, can_apply_all_recommended, classify_elicitation_risk,
    extract_url_host, field_allows_custom_replacement, find_pending_async_question_message,
    find_recommended_option, format_elicitation_answer_prompt, format_elicitation_answer_summary,
    normalize_persisted_questions, normalize_persisted_questions_from_json,
    parse_recommended_label, parse_safe_http_url, validate_elicitation_response_content,
    validate_elicitation_response_json,
};
use mgs_core::github::{
    CreateOrUpdateGitHubPrInput, GhExecOptions, GhExecResult, GitHubCommandDeps,
    create_or_update_github_pr, find_open_pr_for_branch, parse_github_repo_from_remote_url,
    validate_github_repo_slug, view_github_pr,
};
use mgs_core::inbox_triage::{
    InboxElicitationInput, InboxGeneralWorkspaceInput, InboxLiveRunInput, InboxProjectInput,
    InboxSourceStateInput, InboxTaskItem, attention_priority, collect_inbox_tasks,
    compare_inbox_task_items, is_attention_status,
};
#[cfg(unix)]
use mgs_core::process_tree::KillProcessTreeOptions;
use mgs_core::process_tree::{
    WindowsExecDeps, WindowsListeningSocket, parse_windows_boot_time_output,
    parse_windows_netstat_listening_ports, parse_windows_process_parent_map,
    read_windows_process_start_ticks, read_windows_system_boot_id,
    resolve_windows_owned_loopback_hosts, terminate_windows_process_tree,
};
use mgs_core::prompts::{
    CHECK_FIX_GUIDANCE, REVIEW_FIX_GUIDANCE, format_check_fix_prompt,
    format_consultation_adopt_prompt, format_review_fix_prompt, is_failed_check_result,
    is_generated_check_fix_prompt, is_generated_review_fix_prompt,
};
use mgs_core::review_evidence::{review_keys, select_review};
use mgs_core::review_report::{
    format_review_report_markdown, is_review_markdown_redundant_with_findings,
    is_review_markdown_substantive, review_severity_label, review_verdict_label,
    strip_review_verdict_prefix,
};
use mgs_core::shell::{
    DEFAULT_HUB_PORT_POSIX, DEFAULT_HUB_PORT_WIN32, InteractiveTerminalShell, ParsedWindowsCmdShim,
    ShellKind, ShellResolveDeps, default_hub_port, escape_windows_cmd_arg, parse_windows_cmd_shim,
    resolve_command_spawn, resolve_execution_shell, resolve_interactive_terminal_shell,
};
use mgs_core::skills::{
    discover_project_skills_with_home, discover_user_skills_in,
    load_skill_prompt_content_with_home, parse_skill_markdown,
};
use mgs_protocol::{
    AgentAction, CheckOutcome, CiStatus, ConsultationRecommendation, ElicitationAction,
    ElicitationField, ElicitationFieldKind, ElicitationMode, ElicitationOption,
    ElicitationResponsePayload, ElicitationValue, GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME,
    MANGOSTEEN_DIR, MangosteenErrorCode, PendingElicitationItem, PrState, ProjectShellPreference,
    ReviewEvidence, ReviewEvidenceCoverage, ReviewFinding, ReviewFindingDisposition,
    ReviewFindingSeverity, ReviewReport, ReviewVerdict, SCHEMA_VERSION, SkillSource,
    SlashCommandKind, TaskCheckResult, TaskConsultationReport, TaskDerivedStatus, TaskDiffStats,
    TaskFileMention, TaskIndexEntry, TaskInteractionMode, TaskMessage, TaskMessageRole, TaskState,
    TaskStatus, TaskSummary, TaskTier, TaskWorktreeState,
};
use serde_json::json;
use tempfile::TempDir;

// ============================================================================
// Helpers
// ============================================================================

fn make_task_summary(id: &str, derived_status: TaskDerivedStatus, updated_at: i64) -> TaskSummary {
    TaskSummary {
        entry: TaskIndexEntry {
            id: id.to_string(),
            title: id.to_string(),
            status: TaskStatus::Open,
            pinned: None,
            mode: Some(TaskInteractionMode::Auto),
            tier: TaskTier::Standard,
            branch: None,
            base_branch: Some("main".to_string()),
            branch_mode: None,
            worktree_path: None,
            has_plan: false,
            message_count: 1,
            queued_count: 0,
            checks_all_passed: None,
            review_verdict: None,
            has_delivery: false,
            pr: None,
            has_undelivered_changes: None,
            observed_code_tree_hash: None,
            observed_base_branch_head: None,
            observed_baseline_head: None,
            attention_reason: None,
            has_pending_questions: None,
            diff_stats: TaskDiffStats::default(),
            created_at: 1_000,
            updated_at,
            closed_at: None,
        },
        derived_status,
        is_running: derived_status == TaskDerivedStatus::Running,
        waiting_elicitation_count: 0,
    }
}

fn make_base_review_report() -> ReviewReport {
    ReviewReport {
        evidence: None,
        id: "rev-test01".to_string(),
        reviewer_harness: "codex".to_string(),
        reviewer_model: "gpt-6.2-sol".to_string(),
        verdict: ReviewVerdict::Block,
        summary: "存在高危权限绕过风险。".to_string(),
        markdown: String::new(),
        verification_note: None,
        findings: None,
        verified_checks: None,
        reviewed_code_tree_hash: Some("hash-1".to_string()),
        reviewed_base_branch_head: None,
        reviewed_commit: None,
        reviewer_session_id: None,
        reviewed_at: 1_700_000_000_000,
    }
}

fn make_base_field(key: &str, kind: ElicitationFieldKind, title: &str) -> ElicitationField {
    ElicitationField {
        key: key.to_string(),
        kind,
        header: None,
        title: title.to_string(),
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
    }
}

fn make_base_task_state() -> TaskState {
    TaskState {
        schema_version: SCHEMA_VERSION,
        id: "task-abc123".to_string(),
        title: "Demo".to_string(),
        title_source: None,
        status: TaskStatus::Open,
        pinned: None,
        revision: 1,
        mode: TaskInteractionMode::Auto,
        tier: TaskTier::Standard,
        worktree: TaskWorktreeState {
            enabled: true,
            branch_mode: None,
            branch_owned: None,
            path: None,
            branch: Some("task/abc123".to_string()),
            base_branch: Some("main".to_string()),
            base_ref: Some("refs/heads/main".to_string()),
            base_head: Some("a".repeat(40)),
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
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
        closed_at: None,
    }
}

fn make_message(id: &str, role: TaskMessageRole, text: &str) -> TaskMessage {
    TaskMessage {
        delegation: None,
        id: id.to_string(),
        role,
        at: 1_700_000_000_000,
        text: text.to_string(),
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
    }
}

fn make_check_result(name: &str, command: &str, passed: bool) -> TaskCheckResult {
    TaskCheckResult {
        id: format!("res-{name}"),
        check_id: name.to_string(),
        name: name.to_string(),
        command: command.to_string(),
        passed,
        outcome: None,
        skipped: None,
        skip_reason: None,
        cancelled: None,
        reused_from_run: None,
        exit_code: Some(if passed { 0 } else { 1 }),
        timed_out: false,
        duration_ms: 42,
        output_preview: String::new(),
        log_path: "checks/c.log".to_string(),
        ran_at: 1_700_000_000_000,
    }
}

// ============================================================================
// 1. code_lock
// ============================================================================

#[tokio::test]
async fn code_lock_rw_semantics_reentrancy_and_git_sharing() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();

    // Multiple concurrent readers are allowed.
    let r1 = acquire_code_root_lock(
        root,
        CodeRootLockMode::Read,
        CodeRootLockOwner {
            kind: "ask".to_string(),
            task_id: Some("task-r1".to_string()),
            run_id: None,
        },
        None,
    )
    .unwrap();
    let r2 = mgs_git::code_lock::acquire_code_root_lock(
        root,
        CodeRootLockMode::Read,
        CodeRootLockOwner::kind_only("review"),
        None,
    )
    .unwrap();
    assert!(r1.id.starts_with("CRL-"));

    // Writer blocked while readers active (exact error code + message).
    let err = acquire_code_root_lock(
        root,
        CodeRootLockMode::Write,
        CodeRootLockOwner::kind_only("implement"),
        None,
    )
    .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::RevisionConflict);
    assert!(err.message.contains("当前有只读任务"));

    drop(r1);
    drop(r2);

    // Exclusive writer blocks readers & other writers, allows re-entrant child lease.
    let mut writer = acquire_code_root_lock(
        root,
        CodeRootLockMode::Write,
        CodeRootLockOwner {
            kind: "implement".to_string(),
            task_id: Some("task-w1".to_string()),
            run_id: None,
        },
        None,
    )
    .unwrap();

    let read_err = acquire_code_root_lock(
        root,
        CodeRootLockMode::Read,
        CodeRootLockOwner::kind_only("ask"),
        None,
    )
    .unwrap_err();
    assert_eq!(read_err.code, MangosteenErrorCode::RevisionConflict);
    assert!(read_err.message.contains("task-w1 / implement"));
    assert!(read_err.message.contains("再执行只读任务"));

    let write_err = acquire_code_root_lock(
        root,
        CodeRootLockMode::Write,
        CodeRootLockOwner::kind_only("fix"),
        None,
    )
    .unwrap_err();
    assert_eq!(write_err.code, MangosteenErrorCode::RevisionConflict);
    assert!(write_err.message.contains("禁止并发写入同一工作区"));

    // Re-entrant child lease succeeds and dropping it does not release parent.
    {
        let child = acquire_code_root_lock(
            root,
            CodeRootLockMode::Write,
            CodeRootLockOwner::kind_only("wip"),
            Some(&writer.id),
        )
        .unwrap();
        assert_eq!(child.id, writer.id);
    }
    assert!(
        acquire_code_root_lock(
            root,
            CodeRootLockMode::Read,
            CodeRootLockOwner::kind_only("ask"),
            None,
        )
        .is_err()
    );

    writer.release();

    // Pre-creation worktree path normalization + async & sync helpers.
    let future_wt = root.join("wt-not-yet-created");
    let v = with_code_root_lock(
        &future_wt,
        CodeRootLockMode::Write,
        CodeRootLockOwner::kind_only("create"),
        None,
        |lease| {
            let id = lease.id.clone();
            async move { Ok(id) }
        },
    )
    .await
    .unwrap();
    assert!(v.starts_with("CRL-"));

    let sync_v = with_code_root_lock_sync(
        root,
        CodeRootLockMode::Read,
        CodeRootLockOwner::kind_only("check"),
        None,
        |_| Ok(42),
    )
    .unwrap();
    assert_eq!(sync_v, 42);
}

// ============================================================================
// 2. process_tree
// ============================================================================

#[test]
fn process_tree_windows_parsers_and_mock_kill() {
    assert_eq!(
        parse_windows_boot_time_output("2026-12-29T08:00:00Z\r\n"),
        Some("win32:2026-12-29T08:00:00Z".to_string())
    );
    assert_eq!(
        parse_windows_boot_time_output("639000000000000000"),
        Some("win32:639000000000000000".to_string())
    );
    assert_eq!(parse_windows_boot_time_output("   "), None);

    let ok_exec = |_file: &str, _args: &[&str], _timeout: Option<u64>| {
        Ok("2026-12-29T08:00:00Z\n".to_string())
    };
    let boot = read_windows_system_boot_id(Some(&WindowsExecDeps {
        exec_file_sync: Some(&ok_exec),
        ..Default::default()
    }));
    assert_eq!(boot, "win32:2026-12-29T08:00:00Z");

    let fail_exec = |_file: &str, _args: &[&str], _timeout: Option<u64>| {
        Err(std::io::Error::other("cim unavailable"))
    };
    let fixed_now = || 1_700_000_100_000i64;
    let fixed_up = || 100.0f64;
    let fallback_boot = read_windows_system_boot_id(Some(&WindowsExecDeps {
        exec_file_sync: Some(&fail_exec),
        now_ms: Some(&fixed_now),
        uptime_seconds: Some(&fixed_up),
        ..Default::default()
    }));
    assert_eq!(fallback_boot, "win32-uptime:1700000000");

    let ticks_exec = |_file: &str, _args: &[&str], _timeout: Option<u64>| {
        Ok("639000123456789000\r\n".to_string())
    };
    assert_eq!(
        read_windows_process_start_ticks(
            4242,
            Some(&WindowsExecDeps {
                exec_file_sync: Some(&ticks_exec),
                ..Default::default()
            })
        ),
        Some("win32:639000123456789000".to_string())
    );
    assert_eq!(read_windows_process_start_ticks(0, None), None);

    let netstat_sample = [
        "Active Connections",
        "  Proto  Local Address          Foreign Address        State           PID",
        "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       2002",
        "  TCP    0.0.0.0:4319           0.0.0.0:0              LISTENING       9999",
        "  TCP    [::1]:5173             [::]:0                 LISTENING       2003",
        "  TCP    127.0.0.1:5173         127.0.0.1:55555        ESTABLISHED     2002",
    ]
    .join("\r\n");

    let sockets = parse_windows_netstat_listening_ports(&netstat_sample);
    assert_eq!(
        sockets,
        vec![
            WindowsListeningSocket {
                host: "127.0.0.1",
                port: 5173,
                pid: 2002,
            },
            WindowsListeningSocket {
                host: "127.0.0.1",
                port: 4319,
                pid: 9999,
            },
            WindowsListeningSocket {
                host: "::1",
                port: 5173,
                pid: 2003,
            },
        ]
    );

    let parent_map =
        parse_windows_process_parent_map("2001,1000\r\n2002,2001\r\n2003,2001\r\n9999,4\r\n");
    assert_eq!(parent_map.get(&2002), Some(&2001));
    assert_eq!(parent_map.get(&2001), Some(&1000));

    let netstat_clone = netstat_sample.clone();
    let owned_exec = move |file: &str, _args: &[&str], _timeout: Option<u64>| {
        if file == "netstat.exe" {
            Ok(netstat_clone.clone())
        } else {
            Ok("2001,1000\r\n2002,2001\r\n2003,2001\r\n".to_string())
        }
    };
    let mut owned = resolve_windows_owned_loopback_hosts(
        1000,
        5173,
        Some(&WindowsExecDeps {
            exec_file_sync: Some(&owned_exec),
            ..Default::default()
        }),
    );
    owned.sort_unstable();
    assert_eq!(owned, vec!["127.0.0.1", "::1"]);

    let unrelated_exec = move |file: &str, _args: &[&str], _timeout: Option<u64>| {
        if file == "netstat.exe" {
            Ok(netstat_sample.clone())
        } else {
            Ok("9999,4\r\n".to_string())
        }
    };
    assert!(
        resolve_windows_owned_loopback_hosts(
            1000,
            4319,
            Some(&WindowsExecDeps {
                exec_file_sync: Some(&unrelated_exec),
                ..Default::default()
            }),
        )
        .is_empty()
    );

    // Mock taskkill invocation & self-PID safety guard.
    type RecordedCall = (String, Vec<String>);
    let calls: Arc<Mutex<Vec<RecordedCall>>> = Arc::new(Mutex::new(Vec::new()));
    let calls_ref = calls.clone();
    let recorder = move |file: &str, args: &[&str], _timeout: Option<u64>| {
        calls_ref.lock().unwrap().push((
            file.to_string(),
            args.iter().map(|s| (*s).to_string()).collect(),
        ));
    };
    terminate_windows_process_tree(std::process::id(), true, Some(&recorder));
    terminate_windows_process_tree(1, true, Some(&recorder));
    terminate_windows_process_tree(999_999, false, Some(&recorder));
    terminate_windows_process_tree(999_999, true, Some(&recorder));

    let logged = calls.lock().unwrap();
    assert_eq!(logged.len(), 2);
    assert_eq!(
        logged[0],
        (
            "taskkill".to_string(),
            vec!["/PID".to_string(), "999999".to_string(), "/T".to_string()]
        )
    );
    assert_eq!(
        logged[1],
        (
            "taskkill".to_string(),
            vec![
                "/PID".to_string(),
                "999999".to_string(),
                "/T".to_string(),
                "/F".to_string()
            ]
        )
    );
}

#[cfg(unix)]
#[tokio::test]
async fn process_tree_unix_kills_child_and_grandchild_including_sigterm_escalation() {
    use mgs_core::process_tree::{
        configure_tokio_process_group, is_process_group_alive, kill_tokio_child_process_tree,
    };
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::process::Command;

    // Spawn a subshell in its own process group that traps SIGTERM and spawns a grandchild sleep.
    let mut cmd = Command::new("sh");
    cmd.args(["-c", "trap '' TERM; sleep 60 & echo $!; wait"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_tokio_process_group(&mut cmd);

    let mut child = cmd.spawn().expect("spawn sh");
    let pgid = child.id().expect("child pid");
    let stdout = child.stdout.take().expect("stdout");
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .await
        .expect("read grandchild pid");
    let grandchild_pid: u32 = line.trim().parse().expect("grandchild pid integer");

    assert!(is_process_group_alive(pgid));
    // SAFETY: kill(pid, 0) checks grandchild existence.
    assert_eq!(unsafe { libc::kill(grandchild_pid as libc::pid_t, 0) }, 0);

    // Because sh ignores SIGTERM, grace_ms (120ms) will escalate to SIGKILL on -pgid,
    // killing both sh and its grandchild sleep.
    kill_tokio_child_process_tree(
        &mut child,
        KillProcessTreeOptions {
            grace_ms: 120,
            ..Default::default()
        },
    )
    .await;

    // Give kernel a brief moment to reap the killed grandchild.
    for _ in 0..20 {
        if !is_process_group_alive(pgid) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }

    assert!(!is_process_group_alive(pgid));
    // SAFETY: verify grandchild is gone (ESRCH).
    assert_ne!(unsafe { libc::kill(grandchild_pid as libc::pid_t, 0) }, 0);
}

// ============================================================================
// 3. shell
// ============================================================================

#[test]
fn shell_resolution_windows_and_posix_parity() {
    assert_eq!(default_hub_port(Some("win32")), DEFAULT_HUB_PORT_WIN32);
    assert_eq!(default_hub_port(Some("win32")), 4319);
    assert_eq!(default_hub_port(Some("linux")), DEFAULT_HUB_PORT_POSIX);
    assert_eq!(default_hub_port(Some("darwin")), 4318);

    // POSIX bash / sh fallback.
    let which_bash = |c: &str| (c == "bash").then(|| "/usr/bin/bash".to_string());
    let posix_bash = resolve_execution_shell(
        "echo hi",
        None,
        &ShellResolveDeps {
            platform: Some("linux"),
            which: Some(&which_bash),
            ..Default::default()
        },
    );
    assert_eq!(posix_bash.kind, ShellKind::Bash);
    assert_eq!(posix_bash.command, "/usr/bin/bash");
    assert_eq!(posix_bash.args, vec!["-lc", "echo hi"]);

    let which_none = |_: &str| None;
    let posix_sh = resolve_execution_shell(
        "echo hi",
        None,
        &ShellResolveDeps {
            platform: Some("linux"),
            which: Some(&which_none),
            ..Default::default()
        },
    );
    assert_eq!(posix_sh.kind, ShellKind::Sh);
    assert_eq!(posix_sh.command, "sh");
    assert_eq!(posix_sh.args, vec!["-lc", "echo hi"]);

    // Windows PowerShell default, git-bash, and cmd overrides.
    let which_pwsh =
        |c: &str| (c == "pwsh.exe").then(|| r"C:\Program Files\PowerShell\7\pwsh.exe".to_string());
    let pwsh_res = resolve_execution_shell(
        "bun test",
        None,
        &ShellResolveDeps {
            platform: Some("win32"),
            which: Some(&which_pwsh),
            ..Default::default()
        },
    );
    assert_eq!(pwsh_res.kind, ShellKind::Powershell);
    assert_eq!(pwsh_res.command, r"C:\Program Files\PowerShell\7\pwsh.exe");
    assert_eq!(
        pwsh_res.args,
        vec![
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "bun test"
        ]
    );

    let which_git =
        |c: &str| (c == "git.exe").then(|| r"C:\Program Files\Git\cmd\git.exe".to_string());
    let exists_git_bash = |p: &str| p == r"C:\Program Files\Git\bin\bash.exe";
    let git_bash = resolve_execution_shell(
        "echo hi",
        Some(ProjectShellPreference::GitBash),
        &ShellResolveDeps {
            platform: Some("win32"),
            which: Some(&which_git),
            exists: Some(&exists_git_bash),
            ..Default::default()
        },
    );
    assert_eq!(git_bash.kind, ShellKind::GitBash);
    assert_eq!(git_bash.command, r"C:\Program Files\Git\bin\bash.exe");
    assert_eq!(git_bash.args, vec!["-lc", "echo hi"]);

    let mut win_env = HashMap::new();
    win_env.insert(
        "ComSpec".to_string(),
        r"C:\Windows\System32\cmd.exe".to_string(),
    );
    let cmd_shell = resolve_execution_shell(
        "dir",
        Some(ProjectShellPreference::Cmd),
        &ShellResolveDeps {
            platform: Some("win32"),
            env: Some(&win_env),
            ..Default::default()
        },
    );
    assert_eq!(cmd_shell.kind, ShellKind::Cmd);
    assert_eq!(cmd_shell.command, r"C:\Windows\System32\cmd.exe");
    assert_eq!(cmd_shell.args, vec!["/d", "/s", "/c", "dir"]);

    // Interactive terminal shells.
    assert_eq!(
        resolve_interactive_terminal_shell(
            None,
            &ShellResolveDeps {
                platform: Some("win32"),
                which: Some(&which_pwsh),
                ..Default::default()
            }
        ),
        InteractiveTerminalShell {
            cmd: r"C:\Program Files\PowerShell\7\pwsh.exe".to_string(),
            args: vec!["-NoLogo".to_string()],
        }
    );
    assert_eq!(
        resolve_interactive_terminal_shell(
            None,
            &ShellResolveDeps {
                platform: Some("win32"),
                which: Some(&which_none),
                env: Some(&win_env),
                ..Default::default()
            }
        ),
        InteractiveTerminalShell {
            cmd: r"C:\Windows\System32\cmd.exe".to_string(),
            args: vec![],
        }
    );

    let is_exec_zsh = |p: &str| p == "/bin/zsh";
    let mut posix_env = HashMap::new();
    posix_env.insert("SHELL".to_string(), "/bin/zsh".to_string());
    assert_eq!(
        resolve_interactive_terminal_shell(
            None,
            &ShellResolveDeps {
                platform: Some("darwin"),
                env: Some(&posix_env),
                is_executable: Some(&is_exec_zsh),
                ..Default::default()
            }
        ),
        InteractiveTerminalShell {
            cmd: "/bin/zsh".to_string(),
            args: vec!["-i".to_string()],
        }
    );

    // npm .cmd shim unwrapping, sibling .exe preference, and batch fallback.
    let shim_path = r"C:\Users\dev\AppData\Roaming\npm\codex.cmd";
    let entry_script = r"C:\Users\dev\AppData\Roaming\npm\node_modules\@openai\codex\bin\codex.js";
    let shim_content = [
        "@ECHO off",
        "GOTO start",
        ":start",
        r#"SET "_prog=node""#,
        r#""%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*"#,
    ]
    .join("\r\n");

    let exists_entry = |p: &str| p == entry_script;
    let read_shim = move |_p: &str| Ok(shim_content.clone());
    let which_node_and_codex = |c: &str| match c {
        "codex" => Some(shim_path.to_string()),
        "node.exe" => Some(r"C:\Program Files\nodejs\node.exe".to_string()),
        _ => None,
    };

    assert_eq!(
        parse_windows_cmd_shim(
            shim_path,
            &ShellResolveDeps {
                exists: Some(&exists_entry),
                read_file: Some(&read_shim),
                which: Some(&which_node_and_codex),
                ..Default::default()
            }
        ),
        Some(ParsedWindowsCmdShim {
            command: r"C:\Program Files\nodejs\node.exe".to_string(),
            prefix_args: vec![entry_script.to_string()],
        })
    );

    let spawned = resolve_command_spawn(
        "codex",
        &["app-server".to_string(), "--stdio".to_string()],
        &ShellResolveDeps {
            platform: Some("win32"),
            which: Some(&which_node_and_codex),
            exists: Some(&exists_entry),
            read_file: Some(&read_shim),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(!spawned.used_cmd_fallback);
    assert_eq!(spawned.command, r"C:\Program Files\nodejs\node.exe");
    assert_eq!(spawned.args, vec![entry_script, "app-server", "--stdio"]);

    let exists_sibling_exe = |p: &str| p == r"C:\Users\dev\AppData\Roaming\npm\codex.exe";
    let exe_pref = resolve_command_spawn(
        shim_path,
        &["--version".to_string()],
        &ShellResolveDeps {
            platform: Some("win32"),
            exists: Some(&exists_sibling_exe),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(!exe_pref.used_cmd_fallback);
    assert_eq!(
        exe_pref.command,
        r"C:\Users\dev\AppData\Roaming\npm\codex.exe"
    );

    let exists_none = |_: &str| false;
    let read_custom = |_: &str| Ok("@echo custom".to_string());
    let batch = resolve_command_spawn(
        r"C:\Tools\custom.bat",
        &["hello & calc.exe".to_string()],
        &ShellResolveDeps {
            platform: Some("win32"),
            exists: Some(&exists_none),
            read_file: Some(&read_custom),
            env: Some(&win_env),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(batch.used_cmd_fallback);
    assert_eq!(batch.command, r"C:\Windows\System32\cmd.exe");
    assert_eq!(&batch.args[..3], &["/d", "/s", "/c"]);
    assert!(batch.args[3].contains("^&"));

    assert!(escape_windows_cmd_arg("bad\narg").is_err());
    assert!(escape_windows_cmd_arg("bad\0arg").is_err());
}

// ============================================================================
// 4. github
// ============================================================================

#[tokio::test]
async fn github_url_parsing_and_gh_cli_pr_flows() {
    assert_eq!(
        parse_github_repo_from_remote_url(Some("git@github.com:org/repo.git")),
        Some("org/repo".to_string())
    );
    assert_eq!(
        parse_github_repo_from_remote_url(Some("ssh://git@github.com/org/repo.git/")),
        Some("org/repo".to_string())
    );
    assert_eq!(
        parse_github_repo_from_remote_url(Some("https://github.com/Org-1/repo.name.git")),
        Some("Org-1/repo.name".to_string())
    );
    assert_eq!(
        parse_github_repo_from_remote_url(Some("https://github.com/org/repo/")),
        Some("org/repo".to_string())
    );
    assert_eq!(
        parse_github_repo_from_remote_url(Some("https://gitee.com/org/repo.git")),
        None
    );
    assert_eq!(
        parse_github_repo_from_remote_url(Some("https://github.com/org/repo/extra")),
        None
    );
    assert_eq!(parse_github_repo_from_remote_url(None), None);

    assert_eq!(validate_github_repo_slug(" org/repo ").unwrap(), "org/repo");
    let bad_slug = validate_github_repo_slug("not-a-slug").unwrap_err();
    assert_eq!(bad_slug.code, MangosteenErrorCode::InvalidInput);
    assert_eq!(
        bad_slug.details.as_ref().and_then(|d| d.get("messageKey")),
        Some(&json!("github.errInvalidRepo"))
    );

    let dir = TempDir::new().unwrap();

    // Missing gh binary maps to ExecutionFailed + github.errGhMissing.
    let no_gh = || None;
    let missing_err = find_open_pr_for_branch(
        dir.path(),
        "org/repo",
        "feat/a",
        Some(&GitHubCommandDeps {
            which_gh: Some(&no_gh),
            run_gh: None,
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(missing_err.code, MangosteenErrorCode::ExecutionFailed);
    assert_eq!(
        missing_err
            .details
            .as_ref()
            .and_then(|d| d.get("messageKey")),
        Some(&json!("github.errGhMissing"))
    );

    // Same head & base branch rejected.
    let has_gh = || Some("/usr/bin/gh".to_string());
    let same_err = create_or_update_github_pr(
        CreateOrUpdateGitHubPrInput {
            root: dir.path(),
            repo: "org/repo",
            head_branch: "main",
            base_branch: "main",
            title: "Test",
            body: None,
            default_create_body: None,
        },
        Some(&GitHubCommandDeps {
            which_gh: Some(&has_gh),
            run_gh: None,
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(same_err.code, MangosteenErrorCode::InvalidInput);
    assert_eq!(
        same_err.details.as_ref().and_then(|d| d.get("messageKey")),
        Some(&json!("github.errSameBranch"))
    );

    // Create new PR via mocked gh.
    let create_runner = |_bin: &str, args: Vec<String>, opts: GhExecOptions| {
        Box::pin(async move {
            if args.get(1).map(String::as_str) == Some("list") {
                Ok(GhExecResult {
                    code: 0,
                    stdout: "[]".to_string(),
                    stderr: String::new(),
                })
            } else {
                assert_eq!(args.get(1).map(String::as_str), Some("create"));
                assert_eq!(opts.stdin.as_deref(), Some("default body"));
                Ok(GhExecResult {
                    code: 0,
                    stdout: "https://github.com/org/repo/pull/42\n".to_string(),
                    stderr: String::new(),
                })
            }
        }) as _
    };
    let created = create_or_update_github_pr(
        CreateOrUpdateGitHubPrInput {
            root: dir.path(),
            repo: "org/repo",
            head_branch: "feat/demo",
            base_branch: "main",
            title: "Add\nfeature",
            body: None,
            default_create_body: Some("default body"),
        },
        Some(&GitHubCommandDeps {
            which_gh: Some(&has_gh),
            run_gh: Some(&create_runner),
        }),
    )
    .await
    .unwrap();
    assert!(created.created);
    assert_eq!(created.pr.number, 42);
    assert_eq!(created.pr.title, "Add feature");
    assert_eq!(created.pr.url, "https://github.com/org/repo/pull/42");

    // View PR with MERGED state, valid mergeCommit, headRefOid, and mixed CI rollup.
    let valid_sha = "a".repeat(40);
    let head_sha = "b".repeat(40);
    let view_payload = json!({
        "number": 7,
        "url": "https://github.com/org/repo/pull/7",
        "title": "PR Title",
        "state": "MERGED",
        "mergedAt": "2026-12-29T10:00:00Z",
        "mergeCommit": { "oid": valid_sha },
        "headRefOid": head_sha,
        "headRefName": "task/a",
        "baseRefName": "main",
        "statusCheckRollup": [
            { "name": "lint", "conclusion": "SUCCESS" },
            { "name": "unit", "conclusion": "FAILURE" },
            { "name": "unit", "conclusion": "FAILURE" },
            { "context": "deploy", "state": "ERROR" }
        ]
    })
    .to_string();
    let view_runner = move |_bin: &str, _args: Vec<String>, _opts: GhExecOptions| {
        let out = view_payload.clone();
        Box::pin(async move {
            Ok(GhExecResult {
                code: 0,
                stdout: out,
                stderr: String::new(),
            })
        }) as _
    };
    let viewed = view_github_pr(
        dir.path(),
        "org/repo",
        7,
        Some(&GitHubCommandDeps {
            which_gh: Some(&has_gh),
            run_gh: Some(&view_runner),
        }),
    )
    .await
    .unwrap();
    assert_eq!(viewed.state, PrState::Merged);
    assert!(viewed.merged_at.is_some());
    assert_eq!(viewed.merge_commit.as_deref(), Some(valid_sha.as_str()));
    assert_eq!(viewed.head_ref_oid.as_deref(), Some(head_sha.as_str()));
    assert_eq!(viewed.ci_status, Some(CiStatus::Failure));
    assert_eq!(
        viewed.ci_failed_names,
        Some(vec!["unit".to_string(), "deploy".to_string()])
    );

    // Invalid mergeCommit SHA is ignored (null).
    let bad_sha_runner = |_bin: &str, _args: Vec<String>, _opts: GhExecOptions| {
        Box::pin(async move {
            Ok(GhExecResult {
                code: 0,
                stdout: json!({
                    "number": 8,
                    "state": "OPEN",
                    "mergeCommit": { "oid": "short-bad" }
                })
                .to_string(),
                stderr: String::new(),
            })
        }) as _
    };
    let viewed_bad = view_github_pr(
        dir.path(),
        "org/repo",
        8,
        Some(&GitHubCommandDeps {
            which_gh: Some(&has_gh),
            run_gh: Some(&bad_sha_runner),
        }),
    )
    .await
    .unwrap();
    assert_eq!(viewed_bad.merge_commit, None);
    assert_eq!(viewed_bad.url, "https://github.com/org/repo/pull/8");
}

// ============================================================================
// 5. skills
// ============================================================================

fn write_skill(base: &Path, subdir: &str, folder: &str, content: &str) {
    let dir = base.join(subdir).join(folder);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("SKILL.md"), content).unwrap();
}

#[test]
fn skills_frontmatter_discovery_precedence_and_general_workspace() {
    let parsed = parse_skill_markdown(
        "---\nname: \"my-skill\"\ndescription: >\n  Line one\n  line two\n---\n# Heading\nBody text",
    );
    assert_eq!(parsed.name.as_deref(), Some("my-skill"));
    assert_eq!(parsed.description.as_deref(), Some("Line one line two"));
    assert_eq!(parsed.body, "# Heading\nBody text");

    let no_fm = parse_skill_markdown("# Direct Title\nDo the work.");
    assert_eq!(no_fm.name, None);
    assert_eq!(no_fm.body, "# Direct Title\nDo the work.");

    let tmp = TempDir::new().unwrap();
    let home = tmp.path().join("home");
    let project = tmp.path().join("project");
    let worktree = tmp.path().join("worktree");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&project).unwrap();
    fs::create_dir_all(&worktree).unwrap();

    // User skills
    write_skill(
        &home,
        ".agents/skills",
        "shared",
        "---\nname: shared\ndescription: from-user\n---\nUser body",
    );
    write_skill(
        &home,
        ".claude/skills",
        "user-only",
        "# User Only Fallback Desc\nInstructions",
    );

    // Project root skills (.agents takes precedence over .claude)
    write_skill(
        &project,
        ".agents/skills",
        "shared",
        "---\nname: shared\ndescription: from-project\n---\nProject body",
    );
    write_skill(
        &project,
        ".claude/skills",
        "shared-dup",
        "---\nname: shared\ndescription: from-claude\n---\nClaude body",
    );

    // Worktree overrides project root!
    write_skill(
        &worktree,
        ".mangosteen/skills",
        "shared",
        "---\nname: shared\ndescription: from-worktree\n---\nWorktree body",
    );

    let discovered =
        discover_project_skills_with_home(&project, Some(&worktree), Some(&home)).unwrap();
    assert_eq!(discovered.len(), 2);
    // Project skills sorted before User skills.
    assert_eq!(discovered[0].name, "shared");
    assert_eq!(discovered[0].source, SkillSource::Project);
    assert_eq!(discovered[0].description, "from-worktree");

    assert_eq!(discovered[1].name, "user-only");
    assert_eq!(discovered[1].source, SkillSource::User);
    assert_eq!(discovered[1].description, "User Only Fallback Desc");

    let loaded =
        load_skill_prompt_content_with_home(&project, "shared", Some(&worktree), Some(&home))
            .unwrap()
            .expect("skill loaded");
    assert_eq!(loaded.content, "Worktree body");

    // General workspace returns only user skills.
    let gen_root = tmp.path().join("general");
    fs::create_dir_all(gen_root.join(MANGOSTEEN_DIR)).unwrap();
    fs::write(
        gen_root.join(MANGOSTEEN_DIR).join("project.json"),
        json!({
            "schemaVersion": SCHEMA_VERSION,
            "projectId": "general-workspace",
            "kind": "general",
            "name": "通用会话",
            "privacyMode": "local",
            "createdAt": 1,
            "updatedAt": 1
        })
        .to_string(),
    )
    .unwrap();
    write_skill(
        &gen_root,
        ".agents/skills",
        "ignored-in-general",
        "---\nname: ignored\ndescription: nope\n---\nbody",
    );
    let gen_skills = discover_project_skills_with_home(&gen_root, None, Some(&home)).unwrap();
    assert_eq!(gen_skills, discover_user_skills_in(&home));
    assert!(gen_skills.iter().all(|s| s.source == SkillSource::User));
}

// ============================================================================
// 6. elicitation
// ============================================================================

#[test]
fn elicitation_normalization_validation_recommendations_and_formatting() {
    // find_pending_async_question_message skips trailing system messages.
    let mut ask_msg = make_message("m1", TaskMessageRole::Assistant, "Please choose");
    ask_msg.questions = Some(vec![make_base_field(
        "q1",
        ElicitationFieldKind::Text,
        "Name?",
    )]);
    let sys_msg = make_message("m2", TaskMessageRole::System, "Checks passed");
    let user_msg = make_message("m3", TaskMessageRole::User, "Answered");

    assert_eq!(
        find_pending_async_question_message(&[ask_msg.clone(), sys_msg.clone()])
            .map(|m| m.id.as_str()),
        Some("m1")
    );
    assert!(find_pending_async_question_message(&[ask_msg, sys_msg, user_msg]).is_none());

    // Normalization: forbidden key, duplicate key, empty select -> text, control chars, caps.
    let raw_json = json!([
        {
            "key": "__proto__",
            "kind": "single_select",
            "title": "Pick\u{0007} one",
            "required": true,
            "options": [],
            "customFieldKey": "custom_1"
        },
        {
            "key": "dup",
            "kind": "text",
            "title": "First",
            "required": false
        },
        {
            "key": "dup",
            "kind": "text",
            "title": "Second",
            "required": true
        },
        {
            "key": "bad",
            "kind": "invalid_kind",
            "title": "Skipped"
        }
    ]);
    let norm = normalize_persisted_questions_from_json(&raw_json);
    assert_eq!(norm.len(), 3);
    assert_eq!(norm[0].key, "q_1");
    assert_eq!(norm[0].kind, ElicitationFieldKind::Text); // downgraded because options empty
    assert_eq!(norm[0].title, "Pick one"); // bell control char stripped
    assert_eq!(norm[0].custom_field_key, None); // stripped for non-select
    assert_eq!(norm[1].key, "dup");
    assert_eq!(norm[2].key, "dup_2");

    // 24-question and 64-option caps.
    let many: Vec<ElicitationField> = (0..30)
        .map(|i| {
            let mut f = make_base_field(&format!("k{i}"), ElicitationFieldKind::SingleSelect, "T");
            f.options = Some(
                (0..80)
                    .map(|j| ElicitationOption {
                        value: format!("v{j}"),
                        label: format!("L{j}"),
                        description: None,
                        recommended: None,
                    })
                    .collect(),
            );
            f
        })
        .collect();
    let capped = normalize_persisted_questions(Some(&many));
    assert_eq!(capped.len(), MAX_PERSISTED_QUESTIONS);
    assert_eq!(
        capped[0].options.as_ref().unwrap().len(),
        MAX_PERSISTED_QUESTION_OPTIONS
    );

    // Validation across all field kinds + custom replacement.
    let mut f_single = make_base_field("mode", ElicitationFieldKind::SingleSelect, "模式");
    f_single.header = Some("部署模式".to_string());
    f_single.options = Some(vec![
        ElicitationOption {
            value: "fast".to_string(),
            label: "快速".to_string(),
            description: None,
            recommended: Some(true),
        },
        ElicitationOption {
            value: "safe".to_string(),
            label: "安全".to_string(),
            description: None,
            recommended: None,
        },
    ]);
    f_single.custom_field_key = Some("mode_other".to_string());
    assert!(field_allows_custom_replacement(&f_single));

    let mut f_num = make_base_field("port", ElicitationFieldKind::Number, "端口");
    f_num.integer = Some(true);
    f_num.minimum = Some(1.0);
    f_num.maximum = Some(65535.0);
    f_num.default_value = Some(ElicitationValue::Int(8080));

    let mut f_secret = make_base_field("token", ElicitationFieldKind::Text, "令牌");
    f_secret.required = false;
    f_secret.secret = Some(true);
    f_secret.min_length = Some(4);

    let fields = vec![f_single.clone(), f_num.clone(), f_secret.clone()];

    // Non-object JSON rejected.
    let arr_err = validate_elicitation_response_json(&fields, Some(&json!([])));
    assert!(!arr_err.ok);
    assert_eq!(arr_err.error.as_deref(), Some("表单响应内容必须是对象"));

    // Custom replacement satisfies required single_select.
    let mut custom_content = BTreeMap::new();
    custom_content.insert(
        "mode_other".to_string(),
        ElicitationValue::String("自定义模式".to_string()),
    );
    custom_content.insert("port".to_string(), ElicitationValue::Int(3000));
    assert!(validate_elicitation_response_content(&fields, Some(&custom_content)).ok);

    // Non-integer fails integer constraint.
    let mut bad_num = custom_content.clone();
    bad_num.insert("port".to_string(), ElicitationValue::Number(3.5));
    let res = validate_elicitation_response_content(&fields, Some(&bad_num));
    assert!(!res.ok);
    assert_eq!(res.error.as_deref(), Some("「端口」必须为整数"));

    // Recommended labels & apply-all-recommended.
    let p1 = parse_recommended_label("(Recommended) 顶部按钮旁");
    assert!(p1.recommended);
    assert_eq!(p1.label, "顶部按钮旁");
    let p2 = parse_recommended_label("使用默认配置（推荐）");
    assert!(p2.recommended);
    assert_eq!(p2.label, "使用默认配置");
    let p3 = parse_recommended_label("普通选项");
    assert!(!p3.recommended);
    assert_eq!(p3.label, "普通选项");

    assert_eq!(
        find_recommended_option(&f_single).map(|o| o.value.as_str()),
        Some("fast")
    );
    assert!(can_apply_all_recommended(&fields));
    let rec_content = build_recommended_content(&fields);
    assert_eq!(
        rec_content.get("mode"),
        Some(&ElicitationValue::String("fast".to_string()))
    );
    assert_eq!(rec_content.get("port"), Some(&ElicitationValue::Int(8080)));

    // Safe HTTP URLs and host extraction.
    assert_eq!(
        parse_safe_http_url(Some("https://example.com:8443/oauth")),
        Some("https://example.com:8443/oauth".to_string())
    );
    assert_eq!(
        extract_url_host(Some("https://example.com:8443/oauth")),
        Some("example.com:8443".to_string())
    );
    assert_eq!(
        extract_url_host(Some("https://example.com:443/oauth")),
        Some("example.com".to_string())
    );
    assert_eq!(parse_safe_http_url(Some("javascript:alert(1)")), None);
    assert_eq!(parse_safe_http_url(Some("file:///etc/passwd")), None);

    // Summary redacts secrets; prompt preserves them.
    let mut answer_map = BTreeMap::new();
    answer_map.insert(
        "mode".to_string(),
        ElicitationValue::String("fast".to_string()),
    );
    answer_map.insert("port".to_string(), ElicitationValue::Int(8080));
    answer_map.insert(
        "token".to_string(),
        ElicitationValue::String("sk-secret-value".to_string()),
    );
    let payload = ElicitationResponsePayload {
        action: ElicitationAction::Accept,
        content: Some(answer_map),
    };
    let summary = format_elicitation_answer_summary(&fields, &payload);
    assert!(summary.contains("1. 部署模式：快速"));
    assert!(summary.contains("2. 端口：8080"));
    assert!(summary.contains("3. 令牌：••••••"));
    assert!(!summary.contains("sk-secret-value"));

    let prompt = format_elicitation_answer_prompt(&fields, &payload);
    assert!(prompt.starts_with("以下是我对你提出的问题的选择："));
    assert!(prompt.contains("sk-secret-value"));

    let decline = ElicitationResponsePayload {
        action: ElicitationAction::Decline,
        content: None,
    };
    assert_eq!(
        format_elicitation_answer_summary(&fields, &decline),
        "已跳过提问"
    );
    assert_eq!(
        format_elicitation_answer_prompt(&fields, &decline),
        "我选择跳过上述提问，请基于你的推荐方案或合理默认直接继续。"
    );

    // Risk classification re-export check.
    let item = PendingElicitationItem {
        elicitation_id: "e1".to_string(),
        run_id: "r1".to_string(),
        root: "/tmp".to_string(),
        project_id: None,
        task_id: "task-1".to_string(),
        action: AgentAction::Turn,
        harness: "codex".to_string(),
        tool_call_id: None,
        mode: Some(ElicitationMode::Url),
        source: None,
        url: Some("https://example.com".to_string()),
        server_name: None,
        message: "Authorize".to_string(),
        fields: Vec::new(),
        requested_at: 1,
    };
    assert_eq!(
        classify_elicitation_risk(&item),
        ElicitationRiskLevel::HighRisk
    );
}

// ============================================================================
// 7. inbox_triage
// ============================================================================

#[test]
fn inbox_triage_priority_overlays_and_deterministic_tie_breaking() {
    let empty = collect_inbox_tasks(None, &BTreeMap::new(), &[]);
    assert!(empty.attention.is_empty());
    assert!(empty.running.is_empty());
    assert_eq!(empty.attention_count, 0);
    assert_eq!(empty.running_count, 0);

    assert!(is_attention_status(TaskDerivedStatus::NeedsAttention));
    assert!(is_attention_status(TaskDerivedStatus::ChecksFailed));
    assert!(is_attention_status(TaskDerivedStatus::ReviewConcern));
    assert!(is_attention_status(TaskDerivedStatus::ReadyToDeliver));
    assert!(!is_attention_status(TaskDerivedStatus::Running));
    assert!(!is_attention_status(TaskDerivedStatus::Idle));
    assert!(!is_attention_status(TaskDerivedStatus::Closed));

    assert!(
        attention_priority(TaskDerivedStatus::NeedsAttention)
            < attention_priority(TaskDerivedStatus::ChecksFailed)
    );
    assert!(
        attention_priority(TaskDerivedStatus::ChecksFailed)
            < attention_priority(TaskDerivedStatus::ReviewConcern)
    );
    assert!(
        attention_priority(TaskDerivedStatus::ReviewConcern)
            < attention_priority(TaskDerivedStatus::ReadyToDeliver)
    );
    assert!(
        attention_priority(TaskDerivedStatus::ReadyToDeliver)
            < attention_priority(TaskDerivedStatus::Running)
    );

    let mut closed_task =
        make_task_summary("task-gen-closed", TaskDerivedStatus::NeedsAttention, 9999);
    closed_task.entry.status = TaskStatus::Closed;

    let state = InboxSourceStateInput {
        general_workspace: Some(InboxGeneralWorkspaceInput {
            id: None,
            name: None,
            open_tasks: vec![
                make_task_summary("task-gen-run", TaskDerivedStatus::Running, 500),
                make_task_summary("task-gen-idle", TaskDerivedStatus::Idle, 999),
                closed_task,
            ],
        }),
        projects: vec![InboxProjectInput {
            id: "proj-a".to_string(),
            name: "Project A".to_string(),
            node_id: Some("local".to_string()),
            node_name: Some("Local".to_string()),
            open_tasks: vec![
                make_task_summary("task-ready-new", TaskDerivedStatus::ReadyToDeliver, 300),
                make_task_summary("task-ready-old", TaskDerivedStatus::ReadyToDeliver, 100),
                make_task_summary("task-review", TaskDerivedStatus::ReviewConcern, 50),
                make_task_summary("task-checks", TaskDerivedStatus::ChecksFailed, 10),
                make_task_summary("task-attn", TaskDerivedStatus::NeedsAttention, 5),
                make_task_summary("task-run-fast", TaskDerivedStatus::Running, 900),
            ],
        }],
        active_runs: Vec::new(),
        pending_elicitations: Vec::new(),
    };

    let result = collect_inbox_tasks(Some(&state), &BTreeMap::new(), &[]);
    let attn_ids: Vec<&str> = result
        .attention
        .iter()
        .map(|i| i.task.id.as_str())
        .collect();
    assert_eq!(
        attn_ids,
        vec![
            "task-attn",
            "task-checks",
            "task-review",
            "task-ready-new",
            "task-ready-old"
        ]
    );
    let run_ids: Vec<&str> = result.running.iter().map(|i| i.task.id.as_str()).collect();
    assert_eq!(run_ids, vec!["task-run-fast", "task-gen-run"]);
    assert_eq!(result.attention_count, 5);
    assert_eq!(result.running_count, 2);
    assert!(result.running[1].is_general);
    assert_eq!(result.running[1].project_id, GENERAL_WORKSPACE_ID);
    assert_eq!(result.running[1].project_name, GENERAL_WORKSPACE_NAME);

    // Live run & elicitation overlays must not leak across projects.
    let overlay_state = InboxSourceStateInput {
        general_workspace: None,
        projects: vec![
            InboxProjectInput {
                id: "proj-1".to_string(),
                name: "Project 1".to_string(),
                open_tasks: vec![
                    make_task_summary("task-same", TaskDerivedStatus::Idle, 200),
                    make_task_summary("task-run-1", TaskDerivedStatus::Idle, 150),
                ],
                node_id: None,
                node_name: None,
            },
            InboxProjectInput {
                id: "proj-2".to_string(),
                name: "Project 2".to_string(),
                open_tasks: vec![make_task_summary("task-same", TaskDerivedStatus::Idle, 200)],
                node_id: None,
                node_name: None,
            },
        ],
        active_runs: vec![InboxLiveRunInput {
            status: "running".to_string(),
            project_id: Some("proj-1".to_string()),
            task_id: "task-run-1".to_string(),
        }],
        pending_elicitations: Vec::new(),
    };
    let mut live_runs = BTreeMap::new();
    live_runs.insert(
        "r-live".to_string(),
        InboxLiveRunInput {
            status: "running".to_string(),
            project_id: Some("proj-1".to_string()),
            task_id: "task-same".to_string(),
        },
    );
    let snap = collect_inbox_tasks(
        Some(&overlay_state),
        &live_runs,
        &[InboxElicitationInput {
            project_id: Some("proj-1".to_string()),
            task_id: "task-same".to_string(),
        }],
    );
    assert_eq!(snap.attention.len(), 1);
    assert_eq!(snap.attention[0].project_id, "proj-1");
    assert_eq!(
        snap.attention[0].derived_status,
        TaskDerivedStatus::NeedsAttention
    );
    assert!(snap.attention[0].is_running);
    assert_eq!(snap.running.len(), 1);
    assert_eq!(snap.running[0].project_id, "proj-1");
    assert_eq!(snap.running[0].task.id, "task-run-1");

    // Tie-breaker order independent of input ordering.
    let same_ts = 5_000;
    let projects_forward = vec![
        InboxProjectInput {
            id: "proj-b".to_string(),
            name: "B".to_string(),
            node_id: Some("wsl".to_string()),
            node_name: None,
            open_tasks: vec![
                make_task_summary("task-2", TaskDerivedStatus::ChecksFailed, same_ts),
                make_task_summary("task-1", TaskDerivedStatus::ChecksFailed, same_ts),
            ],
        },
        InboxProjectInput {
            id: "proj-a".to_string(),
            name: "A".to_string(),
            node_id: Some("local".to_string()),
            node_name: None,
            open_tasks: vec![make_task_summary(
                "task-9",
                TaskDerivedStatus::ChecksFailed,
                same_ts,
            )],
        },
        InboxProjectInput {
            id: "proj-a".to_string(),
            name: "A on wsl".to_string(),
            node_id: Some("wsl".to_string()),
            node_name: None,
            open_tasks: vec![make_task_summary(
                "task-3",
                TaskDerivedStatus::ChecksFailed,
                same_ts,
            )],
        },
    ];
    let projects_reversed: Vec<InboxProjectInput> = projects_forward
        .iter()
        .rev()
        .map(|p| {
            let mut copy = p.clone();
            copy.open_tasks.reverse();
            copy
        })
        .collect();

    let order_a: Vec<String> = collect_inbox_tasks(
        Some(&InboxSourceStateInput {
            projects: projects_forward,
            ..Default::default()
        }),
        &BTreeMap::new(),
        &[],
    )
    .attention
    .iter()
    .map(|i| {
        format!(
            "{}:{}:{}",
            i.node_id.as_deref().unwrap_or(""),
            i.project_id,
            i.task.id
        )
    })
    .collect();
    let order_b: Vec<String> = collect_inbox_tasks(
        Some(&InboxSourceStateInput {
            projects: projects_reversed,
            ..Default::default()
        }),
        &BTreeMap::new(),
        &[],
    )
    .attention
    .iter()
    .map(|i| {
        format!(
            "{}:{}:{}",
            i.node_id.as_deref().unwrap_or(""),
            i.project_id,
            i.task.id
        )
    })
    .collect();
    assert_eq!(
        order_a,
        vec![
            "local:proj-a:task-9",
            "wsl:proj-a:task-3",
            "wsl:proj-b:task-1",
            "wsl:proj-b:task-2",
        ]
    );
    assert_eq!(order_b, order_a);

    let r1 = InboxTaskItem {
        project_id: "demo".to_string(),
        project_name: "demo".to_string(),
        node_id: Some("local".to_string()),
        node_name: None,
        is_general: false,
        task: make_task_summary("task-a", TaskDerivedStatus::Running, same_ts),
        derived_status: TaskDerivedStatus::Running,
        is_running: true,
    };
    let mut r2 = r1.clone();
    r2.task = make_task_summary("task-b", TaskDerivedStatus::Running, same_ts);
    assert!(compare_inbox_task_items(&r1, &r2).is_lt());
}

// ============================================================================
// 8. review_report
// ============================================================================

#[test]
fn review_report_helpers_and_markdown_rendering() {
    assert_eq!(review_verdict_label(ReviewVerdict::Block), "建议修复");
    assert_eq!(review_verdict_label(ReviewVerdict::Concern), "关注点");
    assert_eq!(review_verdict_label(ReviewVerdict::Pass), "通过");
    assert_eq!(review_severity_label(ReviewFindingSeverity::High), "高");
    assert_eq!(review_severity_label(ReviewFindingSeverity::Medium), "中");
    assert_eq!(review_severity_label(ReviewFindingSeverity::Low), "低");

    assert_eq!(
        strip_review_verdict_prefix("结论 block。公开文章可能暴露私密图片。"),
        "公开文章可能暴露私密图片。"
    );
    assert_eq!(
        strip_review_verdict_prefix("**结论** `block`。公开文章可能暴露私密图片。"),
        "公开文章可能暴露私密图片。"
    );
    assert_eq!(
        strip_review_verdict_prefix("Verdict: concern — Missing validation"),
        "Missing validation"
    );
    assert_eq!(strip_review_verdict_prefix("结论 block"), "结论 block");

    assert!(!is_review_markdown_substantive("存在风险", "", None));
    assert!(!is_review_markdown_substantive(
        "存在风险",
        "结论 block。存在风险",
        None
    ));
    assert!(!is_review_markdown_substantive(
        "存在风险",
        "存在风险\n\n类型检查通过",
        Some("类型检查通过")
    ));
    assert!(is_review_markdown_substantive(
        "存在风险",
        "详细背景分析，附带 [plan.md](plan.md) 链接。",
        None
    ));

    let findings = vec![
        ReviewFinding {
            id: "F-1".to_string(),
            severity: ReviewFindingSeverity::High,
            title: "公开页暴露私密图片".to_string(),
            detail: Some("发布时继承了已移除附件。".to_string()),
            suggestion: Some("按当前正文引用过滤附件。".to_string()),
            files: Some(vec![
                "worker/publish.ts".to_string(),
                "worker/reading.ts".to_string(),
            ]),
            disposition: None,
            waived_reason: None,
            waived_at: None,
        },
        ReviewFinding {
            id: "F-2".to_string(),
            severity: ReviewFindingSeverity::Medium,
            title: "缓存窗口偏长".to_string(),
            detail: None,
            suggestion: None,
            files: None,
            disposition: Some(ReviewFindingDisposition::Waived),
            waived_reason: None,
            waived_at: None,
        },
    ];
    assert!(is_review_markdown_redundant_with_findings(
        "旧版重复的 F-1 列表...",
        &findings
    ));
    assert!(!is_review_markdown_redundant_with_findings(
        "跨模块说明：本次同时调整了缓存策略。",
        &findings
    ));

    let mut structured = make_base_review_report();
    structured.summary = "结论 block。公开页存在私密数据泄露。".to_string();
    structured.verification_note = Some("npm run test 通过，工作树无修改。".to_string());
    structured.markdown = "旧版重复的 F-1 列表...".to_string();
    structured.findings = Some(findings);

    let rendered = format_review_report_markdown(&structured);
    assert!(rendered.contains("**代码审查 · 建议修复**：公开页存在私密数据泄露。"));
    assert!(rendered.contains("- **[高] [F-1] 公开页暴露私密图片**"));
    assert!(rendered.contains("建议：按当前正文引用过滤附件。"));
    assert!(rendered.contains("`worker/publish.ts` · `worker/reading.ts`"));
    assert!(rendered.contains("- **[中] [F-2] 缓存窗口偏长**（已忽略）"));
    assert!(rendered.contains("npm run test 通过，工作树无修改。"));
    assert!(!rendered.contains("旧版重复的 F-1 列表"));

    let mut pass_with_note = make_base_review_report();
    pass_with_note.verdict = ReviewVerdict::Pass;
    pass_with_note.summary = "所有改动均已通过检查。".to_string();
    pass_with_note.markdown = "部署提示：上线后请观察缓存命中率。".to_string();
    pass_with_note.verification_note = Some("bun test 通过。".to_string());
    let pass_rendered = format_review_report_markdown(&pass_with_note);
    assert!(pass_rendered.contains("**代码审查 · 通过**：所有改动均已通过检查。"));
    assert!(pass_rendered.contains("部署提示：上线后请观察缓存命中率。"));
    assert!(pass_rendered.contains("bun test 通过。"));
}

// ============================================================================
// 9. review_evidence
// ============================================================================

#[test]
fn review_evidence_sha256_matches_typescript_and_select_review_rules() {
    let mut task = make_base_task_state();
    let mut m1 = make_message("m1", TaskMessageRole::User, "implement feature");
    m1.mentions = Some(vec![TaskFileMention {
        path: "src/a.ts".to_string(),
        start_line: Some(1),
        end_line: Some(10),
    }]);
    let m2 = make_message("m2", TaskMessageRole::Assistant, "done");
    let mut m3 = make_message("m3", TaskMessageRole::User, "plan it");
    m3.slash_command = Some(SlashCommandKind::Plan);
    let mut m4 = make_message("m4", TaskMessageRole::User, "review it");
    m4.slash_command = Some(SlashCommandKind::Review);
    task.messages = vec![m1, m2, m3, m4];

    // Exact byte-for-byte SHA-256 parity with TS `reviewKeys(task, "  API only  ")` and `reviewKeys(task)`.
    let focused = review_keys(&task, "  API only  ");
    assert_eq!(
        focused.requirements,
        "27024b9c43a1586c38e243eebea1365f8182086ea9eca3955add429e37cbdcdd"
    );
    assert_eq!(
        focused.scope,
        "56c7b359ee0ef788e1733ad7e51e077c992f4b518a2d3803516e19442adbd285"
    );

    let keys = review_keys(&task, "");
    assert_eq!(
        keys.requirements,
        "27024b9c43a1586c38e243eebea1365f8182086ea9eca3955add429e37cbdcdd"
    );
    assert_eq!(
        keys.scope,
        "0c9c6d2387e4711bbaf0bd4ebc9ab95985e56a8503103402074ceed373319715"
    );

    // Attach multiple reviews and test select_review selection rules.
    let make_ev_report = |id: &str, seq: u64, coverage: ReviewEvidenceCoverage, baseline: &str| {
        let mut r = make_base_review_report();
        r.id = id.to_string();
        r.reviewed_code_tree_hash = Some("tree-1".to_string());
        r.reviewed_base_branch_head = Some("tip-1".to_string());
        r.evidence = Some(ReviewEvidence {
            dispatch_seq: seq,
            baseline_head: baseline.to_string(),
            requirements: keys.requirements.clone(),
            scope: keys.scope.clone(),
            coverage,
        });
        r
    };

    let mut rev_msg_1 = make_message("r1", TaskMessageRole::Reviewer, "rev1");
    rev_msg_1.review_report = Some(make_ev_report(
        "rev-seq-1",
        1,
        ReviewEvidenceCoverage::Full,
        "base-1",
    ));
    let mut rev_msg_partial = make_message("r2", TaskMessageRole::Reviewer, "rev2");
    rev_msg_partial.review_report = Some(make_ev_report(
        "rev-seq-5-partial",
        5,
        ReviewEvidenceCoverage::Partial,
        "base-1",
    ));
    let mut rev_msg_3 = make_message("r3", TaskMessageRole::Reviewer, "rev3");
    rev_msg_3.review_report = Some(make_ev_report(
        "rev-seq-3",
        3,
        ReviewEvidenceCoverage::Full,
        "tip-1",
    ));
    task.messages.push(rev_msg_1);
    task.messages.push(rev_msg_partial);
    task.messages.push(rev_msg_3);

    // baseline: None (undefined) -> picks highest dispatch_seq with Full coverage ("rev-seq-3").
    assert_eq!(
        select_review(&task, Some("tree-1"), Some("tip-1"), None).map(|r| r.id.as_str()),
        Some("rev-seq-3")
    );
    // baseline: Some(None) (null) -> requires baseline_head == tip ("rev-seq-3").
    assert_eq!(
        select_review(&task, Some("tree-1"), Some("tip-1"), Some(None)).map(|r| r.id.as_str()),
        Some("rev-seq-3")
    );
    // baseline: Some(Some("base-1")) -> selects "rev-seq-1".
    assert_eq!(
        select_review(&task, Some("tree-1"), Some("tip-1"), Some(Some("base-1")))
            .map(|r| r.id.as_str()),
        Some("rev-seq-1")
    );
    // Missing tree/tip returns None.
    assert!(select_review(&task, None, Some("tip-1"), None).is_none());

    // Closed task returns latest_review unconditionally.
    let mut closed_rev = make_base_review_report();
    closed_rev.id = "rev-closed-latest".to_string();
    task.latest_review = Some(closed_rev);
    task.status = TaskStatus::Closed;
    assert_eq!(
        select_review(&task, None, None, None).map(|r| r.id.as_str()),
        Some("rev-closed-latest")
    );
}

// ============================================================================
// 10. prompts
// ============================================================================

#[test]
fn prompts_check_fix_review_fix_and_consultation_adopt_verbatim_parity() {
    // check_fix_prompt
    let passed = make_check_result("lint", "bun run lint", true);
    let mut skipped = make_check_result("web", "bun run web", false);
    skipped.skipped = Some(true);
    let mut cancelled = make_check_result("e2e", "bun run e2e", false);
    cancelled.outcome = Some(CheckOutcome::Cancelled);

    assert!(!is_failed_check_result(&passed));
    assert!(!is_failed_check_result(&skipped));
    assert!(!is_failed_check_result(&cancelled));
    assert_eq!(
        format_check_fix_prompt(&[passed.clone(), skipped.clone(), cancelled.clone()]),
        ""
    );

    let mut failed_one = make_check_result("typecheck", "bun run typecheck", false);
    failed_one.exit_code = Some(2);
    failed_one.output_preview = "a".repeat(1300);
    assert!(is_failed_check_result(&failed_one));

    let single_check_prompt = format_check_fix_prompt(&[passed, failed_one.clone()]);
    assert!(is_generated_check_fix_prompt(&single_check_prompt));
    assert!(
        single_check_prompt
            .starts_with("请修复检查失败项：**typecheck**（`bun run typecheck`，退出码 2）。")
    );
    assert!(single_check_prompt.contains("错误输出摘要：\n```\n…\n"));
    assert!(single_check_prompt.ends_with(CHECK_FIX_GUIDANCE));

    let mut timed_out = make_check_result("test", "bun test", false);
    timed_out.timed_out = true;
    timed_out.exit_code = None;
    let multi_check_prompt = format_check_fix_prompt(&[failed_one, timed_out]);
    assert!(is_generated_check_fix_prompt(&multi_check_prompt));
    assert!(multi_check_prompt.starts_with("请修复以下 2 个检查失败项："));
    assert!(multi_check_prompt.contains("2. **test**（`bun test`，超时）"));
    assert!(!is_generated_check_fix_prompt("请帮我优化性能"));

    // review_fix_prompt (exact parity with tests/web/review_fix_prompt.test.ts)
    assert_eq!(format_review_fix_prompt(&[]), "");
    let f1 = ReviewFinding {
        id: "F-1".to_string(),
        severity: ReviewFindingSeverity::High,
        title: "空指针风险".to_string(),
        detail: Some("当 user 为空时直接访问 user.id 会抛异常".to_string()),
        suggestion: Some("补充空值守卫并返回默认提示".to_string()),
        files: Some(vec!["src/a.ts".to_string(), "src/b.ts".to_string()]),
        disposition: None,
        waived_reason: None,
        waived_at: None,
    };
    let single_review = format_review_fix_prompt(&[f1]);
    assert_eq!(
        single_review,
        [
            "请修复审查中指出的问题 [F-1] 空指针风险（涉及文件：src/a.ts, src/b.ts）：",
            "问题说明：当 user 为空时直接访问 user.id 会抛异常",
            "修复建议：补充空值守卫并返回默认提示",
            "",
            REVIEW_FIX_GUIDANCE,
        ]
        .join("\n")
    );
    assert!(is_generated_review_fix_prompt(&single_review));

    let f2 = ReviewFinding {
        id: "F-2".to_string(),
        severity: ReviewFindingSeverity::Medium,
        title: "缺少超时配置".to_string(),
        detail: None,
        suggestion: Some("给 fetch 请求增加 10s AbortSignal 超时".to_string()),
        files: None,
        disposition: None,
        waived_reason: None,
        waived_at: None,
    };
    assert_eq!(
        format_review_fix_prompt(&[f2]),
        format!(
            "请修复审查中指出的问题 [F-2] 缺少超时配置：给 fetch 请求增加 10s AbortSignal 超时\n\n{REVIEW_FIX_GUIDANCE}"
        )
    );

    let batch = format_review_fix_prompt(&[
        ReviewFinding {
            id: "F-1".to_string(),
            severity: ReviewFindingSeverity::High,
            title: "并发竞态导致重复写入".to_string(),
            detail: Some("两个并发请求同时读改写文件会互相覆盖".to_string()),
            suggestion: Some("使用项目锁串行化写入".to_string()),
            files: Some(vec!["src/core/task_store.ts".to_string()]),
            disposition: None,
            waived_reason: None,
            waived_at: None,
        },
        ReviewFinding {
            id: "F-2".to_string(),
            severity: ReviewFindingSeverity::Medium,
            title: "错误提示未脱敏".to_string(),
            detail: None,
            suggestion: Some("移除堆栈路径信息".to_string()),
            files: Some(vec!["src/server/shared.ts".to_string()]),
            disposition: None,
            waived_reason: None,
            waived_at: None,
        },
        ReviewFinding {
            id: "F-3".to_string(),
            severity: ReviewFindingSeverity::Low,
            title: "未使用的导出".to_string(),
            detail: Some("helperFn 未在任何位置引用".to_string()),
            suggestion: None,
            files: None,
            disposition: None,
            waived_reason: None,
            waived_at: None,
        },
    ]);
    assert_eq!(
        batch,
        [
            "请一并修复异构审查中指出的以下 3 个问题：",
            "",
            "1. [high] [F-1] 并发竞态导致重复写入（涉及文件：src/core/task_store.ts）",
            "   问题说明：两个并发请求同时读改写文件会互相覆盖",
            "   修复建议：使用项目锁串行化写入",
            "2. [medium] [F-2] 错误提示未脱敏（涉及文件：src/server/shared.ts）",
            "   修复建议：移除堆栈路径信息",
            "3. [low] [F-3] 未使用的导出",
            "   问题说明：helperFn 未在任何位置引用",
            "",
            REVIEW_FIX_GUIDANCE,
        ]
        .join("\n")
    );
    assert!(is_generated_review_fix_prompt(&batch));
    assert!(!is_generated_review_fix_prompt("请把默认超时改成 30 秒"));

    // consultation_adopt_prompt
    let report = TaskConsultationReport {
        id: "con-1".to_string(),
        oracle_harness: "agy".to_string(),
        oracle_model: "gemini-4-hydrogen".to_string(),
        question: "  读锁方案是否有死锁风险？ ".to_string(),
        summary: "无死锁风险".to_string(),
        markdown: "详细分析正文".to_string(),
        recommendations: Some(vec![ConsultationRecommendation {
            id: "C-1".to_string(),
            title: "避免污染 activeRunByTask".to_string(),
            detail: Some("单独维护 activeOracleByTask".to_string()),
            files: Some(vec!["src/hub/executor/run_supervisor.ts".to_string()]),
        }]),
        consulted_code_tree_hash: None,
        consulted_at: 1_700_000_000_000,
    };
    let adopt_recs = format_consultation_adopt_prompt(&report, None);
    assert_eq!(
        adopt_recs,
        [
            "请采纳跨模型会诊（agy/gemini-4-hydrogen）针对问题「读锁方案是否有死锁风险？」的以下 1 条建议并继续执行：",
            "",
            "1. [C-1] 避免污染 activeRunByTask（涉及文件：src/hub/executor/run_supervisor.ts）",
            "   说明：单独维护 activeOracleByTask",
            "",
            "请结合当前代码实际核实上述建议，采用最简可逆方案落地并做对应验证。",
        ]
        .join("\n")
    );

    let mut plain_report = report.clone();
    plain_report.recommendations = None;
    plain_report.markdown = "x".repeat(6010);
    let adopt_plain = format_consultation_adopt_prompt(&plain_report, None);
    assert!(adopt_plain.starts_with(
        "请采纳跨模型会诊（agy/gemini-4-hydrogen）针对问题「读锁方案是否有死锁风险？」的结论并继续执行：\n\n"
    ));
    assert!(adopt_plain.contains(&format!("{}\n…", "x".repeat(6000))));
    assert!(
        adopt_plain.ends_with("请结合当前代码实际核实上述结论，采用最简可逆方案落地并做对应验证。")
    );
}

// ============================================================================
// Additional edge-case parity tests
// ============================================================================

#[tokio::test]
async fn github_pr_update_ci_rollup_and_error_mapping_edge_cases() {
    let dir = TempDir::new().unwrap();
    let has_gh = || Some("/usr/bin/gh".to_string());

    // Updating existing PR without explicit body omits `--body-file`.
    let seen_args: Arc<Mutex<Vec<Vec<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = seen_args.clone();
    let edit_runner = move |_bin: &str, args: Vec<String>, opts: GhExecOptions| {
        let seen_inner = seen_clone.clone();
        Box::pin(async move {
            seen_inner.lock().unwrap().push(args.clone());
            if args.get(1).map(String::as_str) == Some("list") {
                Ok(GhExecResult {
                    code: 0,
                    stdout: json!([{
                        "number": 15,
                        "url": "https://github.com/org/repo/pull/15",
                        "title": "Old",
                        "baseRefName": "main",
                        "headRefName": "feat/x"
                    }])
                    .to_string(),
                    stderr: String::new(),
                })
            } else {
                assert!(opts.stdin.is_none());
                assert!(!args.contains(&"--body-file".to_string()));
                Ok(GhExecResult {
                    code: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                })
            }
        }) as _
    };
    let updated = create_or_update_github_pr(
        CreateOrUpdateGitHubPrInput {
            root: dir.path(),
            repo: "org/repo",
            head_branch: "feat/x",
            base_branch: "main",
            title: "Updated Title",
            body: None,
            default_create_body: Some("ignored on edit"),
        },
        Some(&GitHubCommandDeps {
            which_gh: Some(&has_gh),
            run_gh: Some(&edit_runner),
        }),
    )
    .await
    .unwrap();
    assert!(!updated.created);
    assert_eq!(updated.pr.number, 15);
    assert_eq!(updated.pr.title, "Updated Title");

    // CI rollup: pending beats success, neutral when only skipped/neutral, invalid JSON error.
    let pending_runner = |_bin: &str, _args: Vec<String>, _opts: GhExecOptions| {
        Box::pin(async move {
            Ok(GhExecResult {
                code: 0,
                stdout: json!({
                    "number": 20,
                    "state": "OPEN",
                    "statusCheckRollup": [
                        { "name": "build", "conclusion": "SUCCESS" },
                        { "name": "e2e", "status": "IN_PROGRESS" }
                    ]
                })
                .to_string(),
                stderr: String::new(),
            })
        }) as _
    };
    let pr_pending = view_github_pr(
        dir.path(),
        "org/repo",
        20,
        Some(&GitHubCommandDeps {
            which_gh: Some(&has_gh),
            run_gh: Some(&pending_runner),
        }),
    )
    .await
    .unwrap();
    assert_eq!(pr_pending.ci_status, Some(CiStatus::Pending));
    assert_eq!(pr_pending.ci_failed_names, None);

    let invalid_json_runner = |_bin: &str, _args: Vec<String>, _opts: GhExecOptions| {
        Box::pin(async move {
            Ok(GhExecResult {
                code: 0,
                stdout: "not json".to_string(),
                stderr: String::new(),
            })
        }) as _
    };
    let err = view_github_pr(
        dir.path(),
        "org/repo",
        20,
        Some(&GitHubCommandDeps {
            which_gh: Some(&has_gh),
            run_gh: Some(&invalid_json_runner),
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, MangosteenErrorCode::ExecutionFailed);
    assert_eq!(
        err.details.as_ref().and_then(|d| d.get("messageKey")),
        Some(&json!("github.errPrJsonInvalid"))
    );

    let invalid_num = view_github_pr(
        dir.path(),
        "org/repo",
        0,
        Some(&GitHubCommandDeps {
            which_gh: Some(&has_gh),
            run_gh: None,
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(invalid_num.code, MangosteenErrorCode::InvalidInput);
    assert_eq!(
        invalid_num
            .details
            .as_ref()
            .and_then(|d| d.get("messageKey")),
        Some(&json!("github.errInvalidPrNumber"))
    );
}

#[test]
fn shell_bun_shim_and_system32_bash_rejection() {
    // Rejects WSL C:\Windows\System32\bash.exe when resolving git-bash and falls back to PowerShell.
    let which_sys32_bash = |c: &str| match c {
        "bash.exe" => Some(r"C:\Windows\System32\bash.exe".to_string()),
        "powershell.exe" => {
            Some(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe".to_string())
        }
        _ => None,
    };
    let exists_sys32 = |p: &str| p == r"C:\Windows\System32\bash.exe";
    let res = resolve_execution_shell(
        "echo test",
        Some(ProjectShellPreference::GitBash),
        &ShellResolveDeps {
            platform: Some("win32"),
            which: Some(&which_sys32_bash),
            exists: Some(&exists_sys32),
            ..Default::default()
        },
    );
    assert_eq!(res.kind, ShellKind::Powershell);

    // Bun `.cmd` shim resolves to bun.exe directly.
    let shim_path = r"C:\Users\dev\.bun\bin\tool.cmd";
    let entry_ts = r"C:\Users\dev\.bun\bin\scripts\tool.ts";
    let bun_shim = "@ECHO off\r\nbun \"%dp0%\\scripts\\tool.ts\" %*\r\n";
    let exists_bun = |p: &str| p == entry_ts;
    let read_bun = |_: &str| Ok(bun_shim.to_string());
    let which_bun =
        |c: &str| (c == "bun.exe").then(|| r"C:\Users\dev\.bun\bin\bun.exe".to_string());
    assert_eq!(
        parse_windows_cmd_shim(
            shim_path,
            &ShellResolveDeps {
                exists: Some(&exists_bun),
                read_file: Some(&read_bun),
                which: Some(&which_bun),
                ..Default::default()
            }
        ),
        Some(ParsedWindowsCmdShim {
            command: r"C:\Users\dev\.bun\bin\bun.exe".to_string(),
            prefix_args: vec![entry_ts.to_string()],
        })
    );
}

#[cfg(unix)]
#[test]
fn skills_follows_symlinked_skill_dirs_and_truncates_description() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new().unwrap();
    let project = tmp.path().join("project");
    let home = tmp.path().join("home");
    let real_skill = tmp.path().join("store/linked-skill");
    fs::create_dir_all(&real_skill).unwrap();
    fs::create_dir_all(project.join(".agents/skills")).unwrap();
    fs::create_dir_all(&home).unwrap();

    let long_desc = "长".repeat(250);
    fs::write(
        real_skill.join("SKILL.md"),
        format!("---\nname: linked-skill\ndescription: {long_desc}\n---\nPrompt body"),
    )
    .unwrap();
    symlink(&real_skill, project.join(".agents/skills/linked-skill")).unwrap();

    let skills = discover_project_skills_with_home(&project, None, Some(&home)).unwrap();
    assert_eq!(skills.len(), 1);
    assert_eq!(skills[0].name, "linked-skill");
    assert_eq!(skills[0].description.chars().count(), 200);
}

#[test]
fn elicitation_multi_select_text_boolean_and_custom_replace_false() {
    let mut ms = make_base_field("tags", ElicitationFieldKind::MultiSelect, "标签");
    ms.options = Some(vec![
        ElicitationOption {
            value: "a".to_string(),
            label: "A".to_string(),
            description: None,
            recommended: Some(true),
        },
        ElicitationOption {
            value: "b".to_string(),
            label: "B".to_string(),
            description: None,
            recommended: Some(true),
        },
        ElicitationOption {
            value: "c".to_string(),
            label: "C".to_string(),
            description: None,
            recommended: None,
        },
    ]);
    ms.min_items = Some(2);
    ms.max_items = Some(2);
    ms.custom_field_key = Some("tags_other".to_string());
    ms.custom_replaces_selection = Some(false);
    assert!(!field_allows_custom_replacement(&ms));

    let mut txt = make_base_field("note", ElicitationFieldKind::Text, "备注");
    txt.min_length = Some(2);
    txt.max_length = Some(4);

    let flag = make_base_field("confirm", ElicitationFieldKind::Boolean, "确认");

    let fields = vec![ms, txt, flag];

    // Custom text alone cannot satisfy required multi_select when customReplacesSelection is false.
    let mut data = BTreeMap::new();
    data.insert(
        "tags_other".to_string(),
        ElicitationValue::String("custom".to_string()),
    );
    data.insert(
        "note".to_string(),
        ElicitationValue::String("中文测试".to_string()),
    );
    data.insert("confirm".to_string(), ElicitationValue::Bool(true));
    let r1 = validate_elicitation_response_content(&fields, Some(&data));
    assert!(!r1.ok);
    assert_eq!(r1.error.as_deref(), Some("请完成必填项「标签」"));

    // Valid selection (2 items), 4-char CJK text (char count = 4 <= maxLength 4), boolean true.
    data.insert(
        "tags".to_string(),
        ElicitationValue::StringArray(vec!["a".to_string(), "b".to_string()]),
    );
    assert!(validate_elicitation_response_content(&fields, Some(&data)).ok);

    // 5-char CJK text exceeds max_length = 4.
    data.insert(
        "note".to_string(),
        ElicitationValue::String("中文测试超".to_string()),
    );
    let r2 = validate_elicitation_response_content(&fields, Some(&data));
    assert!(!r2.ok);
    assert_eq!(r2.error.as_deref(), Some("「备注」不能超过 4 个字符"));

    // Too many items exceeds max_items = 2.
    data.insert(
        "note".to_string(),
        ElicitationValue::String("你好".to_string()),
    );
    data.insert(
        "tags".to_string(),
        ElicitationValue::StringArray(vec!["a".to_string(), "b".to_string(), "c".to_string()]),
    );
    let r3 = validate_elicitation_response_content(&fields, Some(&data));
    assert!(!r3.ok);
    assert_eq!(r3.error.as_deref(), Some("「标签」最多选择 2 项"));
}
