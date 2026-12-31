//! Mangosteen headless CLI and service manager (`mgs`).
//!
//! Mirrors all 12 TypeScript modules under `src/cli/` with 100% command, flag, exit-code,
//! daemon/service, node-service, mobile-command, and runtime-lease parity.

pub mod args;
pub mod check;
pub mod commands;
pub mod daemon;
pub mod helpers;
pub mod hub_http;
pub mod linger;
pub mod mobile_commands;
pub mod node_service;
pub mod service;
pub mod user_service_core;

use std::path::PathBuf;

use mgs_core::fs::canonical_root;
use mgs_core::runtime_lease::RUNTIME_CONFLICT_EXIT_CODE;
use mgs_hub::self_update::{cleanup_stale_upgrade_backup, default_runtime_build_metadata};
use mgs_protocol::{ErrorEnvelope, MangosteenError, MangosteenErrorCode};

pub use args::{
    FlagValue, MgsCliMeta, ParsedArgs, default_foreground_serve_port, parse_cli_args,
    resolve_foreground_serve_port,
};
pub use commands::{CliServices, DefaultCliServices, execute_cli_command};
pub use helpers::{CliContext, SharedBuffer, help_text, print_json, resolve_default_root};

/// Production CLI entrypoint mirroring `runCli(argv)` in `src/cli/index.ts`.
pub async fn run_cli<S: AsRef<str>>(argv: &[S]) -> i32 {
    let mut ctx = CliContext::stdio();
    let parsed = parse_cli_args(argv);
    if let Some(hub_dir_flag) = parsed
        .flag_str("hub-dir")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        ctx.hub_dir = PathBuf::from(hub_dir_flag);
    }
    let services = DefaultCliServices::new(ctx.hub_dir.clone());
    run_cli_with_context(argv, &ctx, &services).await
}

/// Testable CLI entrypoint accepting an injectable [`CliContext`] and [`CliServices`].
pub async fn run_cli_with_context<S: AsRef<str>>(
    argv: &[S],
    ctx: &CliContext,
    services: &dyn CliServices,
) -> i32 {
    if cfg!(windows) {
        cleanup_stale_upgrade_backup(None);
    }

    let parsed = parse_cli_args(argv);
    let as_json = parsed.flag_bool("json");

    if parsed.flag_bool("version") || parsed.command == "version" {
        let meta = default_runtime_build_metadata();
        if as_json {
            ctx.print_json(&meta);
        } else {
            ctx.write_stdout(&format!("{}\n", meta.version));
        }
        return 0;
    }

    if parsed.flag_bool("help") || parsed.command == "help" {
        ctx.write_stdout(&format!("{}\n", help_text()));
        return 0;
    }

    // Allow explicit `--hub-dir <path>` override while keeping default hub_dir in CliContext.
    let mut effective_ctx = ctx.clone();
    if let Some(hub_dir_flag) = parsed
        .flag_str("hub-dir")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        effective_ctx.hub_dir = PathBuf::from(hub_dir_flag);
    }

    let result = async {
        let root_arg = parsed.flag_str("root");
        let root: PathBuf = if matches!(
            parsed.command.as_str(),
            "service" | "check" | "node" | "nodes" | "desktop-feishu" | "mobile"
        ) {
            effective_ctx.cwd.clone()
        } else if let Some(raw_root) = root_arg {
            canonical_root(std::path::Path::new(raw_root))?
        } else {
            resolve_default_root(&effective_ctx.cwd)?
        };

        execute_cli_command(&effective_ctx, &parsed, &root, as_json, services).await
    }
    .await;

    match result {
        Ok(code) => code,
        Err(err) => {
            if as_json {
                let envelope = ErrorEnvelope::from(err.clone());
                let rendered = serde_json::to_string_pretty(&envelope).unwrap_or_else(|_| {
                    format!(
                        r#"{{"error":{{"code":"{}","message":{:?}}}}}"#,
                        err.code, err.message
                    )
                });
                effective_ctx.write_stderr(&format!("{rendered}\n"));
            } else {
                effective_ctx.write_stderr(&format!("错误 [{}]: {}\n", err.code, err.message));
            }
            if err.code == MangosteenErrorCode::RuntimeAlreadyRunning {
                return RUNTIME_CONFLICT_EXIT_CODE;
            }
            1
        }
    }
}

/// Convenience helper for turning arbitrary errors into [`MangosteenError`].
pub fn execution_error(message: impl Into<String>) -> MangosteenError {
    MangosteenError::new(MangosteenErrorCode::ExecutionFailed, message)
}
