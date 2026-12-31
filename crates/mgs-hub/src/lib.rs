//! Unified Mangosteen Hub execution engine, multi-CLI drivers, PTY terminal,
//! sandbox preview, multi-node tunnels, native Feishu channels, and automations.

// Wave 1 — Runtime
pub mod acp_config;
pub mod approval_policy;
pub mod diagnostics;
pub mod discovery;
pub mod elicitation_broker;
pub mod harness_catalog;
pub mod harness_cmd;
pub mod harness_slash_commands;
pub mod mcp_config;
pub mod media_ingest;
pub mod model_visibility;
pub mod notifications;
pub mod pr_watcher;
pub mod pricing;
pub mod project_watchers;
pub mod registry;
pub mod routing;
pub mod self_update;
pub mod telemetry;
pub mod types;

// Wave 1 — Drivers & Context
pub mod codex_app_server;
pub mod context_brief;
pub mod drivers;
pub mod handoff;
pub mod promote;
pub mod prompt;
pub mod stream_adapters;
pub mod trace_collector;

// Wave 1 — Terminal, Preview & Automations
pub mod automations;
pub mod preview;
pub mod terminal;

// Wave 2 — Executor, Nodes & Channels
pub mod channels;
pub mod executor;
pub mod nodes;
