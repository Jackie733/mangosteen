//! Core domain engine for Mangosteen: atomic task/project storage, validation,
//! worktree lifecycle, checks, delivery, rewind, skills, and process management.

// Wave 1 — Store track
pub mod attachments;
pub mod fs;
pub mod general_workspace;
pub mod idempotency;
pub mod node_export;
pub mod runtime_lease;
pub mod task_store;
pub mod validate;

// Wave 1 — Utils track
pub mod code_lock;
pub mod elicitation;
pub mod github;
pub mod inbox_triage;
pub mod process_tree;
pub mod prompts;
pub mod review_evidence;
pub mod review_report;
pub mod shell;
pub mod skills;

// Wave 2 — Worktree, checks, diff preview, rewind, delivery
pub mod task_checks;
pub mod task_delivery;
pub mod task_diff_preview;
pub mod task_rewind;
pub mod task_worktree;

// Wave 3 — Task engine & facade
pub mod engine;
pub mod task_engine;
