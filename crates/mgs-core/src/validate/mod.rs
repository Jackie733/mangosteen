//! Schema and domain input validation for projects, tasks, and runs.
//!
//! Mirrors `src/core/validate.ts` and `src/core/validate/{primitives,input,git,project,runs,task}.ts`.

pub mod git;
pub mod input;
pub mod primitives;
pub mod project;
pub mod runs;
pub mod task;

pub use git::{
    GIT_REF_RE, GITHUB_REPO_RE, MAX_GIT_BRANCH_BYTES, MAX_GIT_REF_BYTES, is_valid_git_branch_name,
    is_valid_git_ref_name, is_valid_git_remote_name, validate_git_branch_name,
    validate_git_remote_name, validate_github_repo_slug,
};
pub use input::{
    ClippedOutput, DeriveTitleOptions, DeriveTitlePasteBlock, MarkdownKind, SanitizedOutput,
    clip_head_tail_utf8, derive_title_from_prompt, is_default_task_title, normalize_reason,
    normalize_title, sanitize_harness_session_title, sanitize_output, validate_markdown_content,
};
pub use primitives::{
    CONTROL_CHARS_RE, MAX_SAFE_INT, SHA256_RE, TASK_ID_RE, TOKEN_ID_RE, as_safe_int,
    assert_safe_extension_keys, assert_task_id, has_control_chars, is_record, is_safe_https_url,
    is_safe_int, is_safe_text, is_safe_text_str, truncate_utf8,
};
pub use project::{validate_model_target, validate_project_metadata};
pub use runs::{
    RUN_HANDOFF_MODES, is_finite_non_neg, validate_agent_run_record, validate_provider_sessions,
};
pub use task::{
    MAX_MESSAGE_BLOCKS, is_slash_command, parse_slash_command, validate_attachment_meta,
    validate_consultation_report, validate_message_blocks, validate_queued_turn,
    validate_review_report, validate_task_checks_snapshot, validate_task_handoff_origin,
    validate_task_handoff_target, validate_task_index, validate_task_message,
    validate_task_promotion_record, validate_task_state,
};
