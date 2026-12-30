//! Codex App-Server `HarnessRunDriver` implementation and attach-option mapping.
//!
//! Mirrors `src/hub/drivers/codex_driver.ts`.

use std::sync::Arc;

use mgs_protocol::{
    DriverCapabilities, DriverOsSandboxMode, HarnessId, MangosteenResult, ReasoningEffort,
    SteerMode,
};

use crate::codex_app_server::{CodexAppServerOptions, drive_codex_app_server_process};
use crate::drivers::types::{
    DriverAttachOptions, DriverAuthoritativeTotals, DriverInputAttachment, DriverResolveContext,
    DriverRunResult, DriverSpawn, HarnessRunDriver, RunDriverId, RunDriverSession,
    RunPermissionPolicy, WarmPoolProtocol,
};

pub const CODEX_CAPABILITIES: DriverCapabilities = DriverCapabilities {
    steer_mode: SteerMode::NativeMidTurn,
    token_streaming: true,
    native_resume: true,
    os_sandbox: Some(DriverOsSandboxMode::Native),
};

/// Codex App-Server driver (`codex app-server --stdio`) supporting native mid-turn steering,
/// token streaming, native thread resume, and native OS sandboxing.
#[derive(Debug, Default, Clone, Copy)]
pub struct CodexAppServerDriver;

/// Returns a shared instance of [`CodexAppServerDriver`] for driver registry wiring.
pub fn codex_app_server_driver() -> Arc<dyn HarnessRunDriver> {
    Arc::new(CodexAppServerDriver)
}

impl HarnessRunDriver for CodexAppServerDriver {
    fn id(&self) -> RunDriverId {
        RunDriverId::CodexAppServer
    }

    fn warm_pool_protocol(&self) -> Option<WarmPoolProtocol> {
        Some(WarmPoolProtocol::Codex)
    }

    fn capabilities(&self, _ctx: &DriverResolveContext) -> DriverCapabilities {
        CODEX_CAPABILITIES
    }

    fn can_handle(&self, ctx: &DriverResolveContext) -> bool {
        ctx.target.harness == HarnessId::Codex
    }

    fn resolve_spawn(&self, ctx: &DriverResolveContext) -> MangosteenResult<DriverSpawn> {
        let bin = ctx
            .target_harness_info
            .as_ref()
            .and_then(|info| info.executable.as_deref())
            .filter(|s| !s.is_empty())
            .unwrap_or("codex")
            .to_string();
        let mut display_command = format!("{bin} app-server --stdio --model {}", ctx.target.model);
        if let Some(resumed) = ctx.resumed_session_id.as_deref().filter(|s| !s.is_empty()) {
            display_command.push_str(&format!(" --resume {resumed}"));
        }
        Ok(DriverSpawn {
            command: bin,
            args: vec!["app-server".to_string(), "--stdio".to_string()],
            display_command,
            stdio_pipe: true,
            env: None,
        })
    }

    fn attach(
        &self,
        child: tokio::process::Child,
        options: DriverAttachOptions,
    ) -> RunDriverSession {
        let handle = drive_codex_app_server_process(child, map_codex_attach_options(options));
        let (done, cancel_fn, graceful_interrupt_fn, steer_fn) = handle.into_parts();
        let mapped_done = Box::pin(async move { DriverRunResult::from(done.await) });
        RunDriverSession::new(
            RunDriverId::CodexAppServer,
            CODEX_CAPABILITIES,
            mapped_done,
            cancel_fn,
            Some(graceful_interrupt_fn),
            Arc::new(|| {}),
            Arc::new(String::new),
            Some(steer_fn),
        )
    }
}

fn to_image_paths(atts: &[DriverInputAttachment]) -> Vec<String> {
    atts.iter()
        .filter(|att| att.mime_type.starts_with("image/") && !att.path.is_empty())
        .map(|att| att.path.clone())
        .collect()
}

fn reasoning_effort_to_wire(effort: ReasoningEffort) -> &'static str {
    match effort {
        ReasoningEffort::Minimal => "minimal",
        ReasoningEffort::Low => "low",
        ReasoningEffort::Medium => "medium",
        ReasoningEffort::High => "high",
        ReasoningEffort::Xhigh => "xhigh",
        ReasoningEffort::Max => "max",
        ReasoningEffort::Ultra => "ultra",
        ReasoningEffort::Auto => "auto",
    }
}

/// Maps generic [`DriverAttachOptions`] into Codex-specific [`CodexAppServerOptions`].
pub fn map_codex_attach_options(options: DriverAttachOptions) -> CodexAppServerOptions {
    let input_images = to_image_paths(&options.input_attachments);
    let fallback_images_vec = to_image_paths(&options.fallback_input_attachments);
    let fallback_input_images = (!fallback_images_vec.is_empty()).then_some(fallback_images_vec);
    let on_authoritative_totals = options.on_authoritative_totals;

    CodexAppServerOptions {
        cwd: options.cwd,
        prompt: options.prompt,
        developer_instructions: options.developer_instructions,
        prompt_without_role_prefix: options.prompt_without_role_prefix,
        fallback_fresh_prompt: options.fallback_fresh_prompt,
        input_images,
        fallback_input_images,
        mcp_servers: options.mcp_servers,
        mcp_signature: options.mcp_signature,
        model: (!options.model.is_empty()).then_some(options.model),
        reasoning_effort: options
            .reasoning_effort
            .map(|e| reasoning_effort_to_wire(e).to_string()),
        resumed_session_id: options.resumed_session_id,
        permission_policy: options.permission_policy,
        external_sandbox_active: options.os_sandbox_active
            && options.permission_policy == RunPermissionPolicy::Write,
        on_activity: Some(options.on_activity),
        on_phase: options.on_phase,
        on_protocol_setup_ms: options.on_protocol_setup_ms,
        on_session_id: Some(options.on_session_id),
        on_session_title: options.on_session_title,
        on_delta: Some(options.on_delta),
        on_trace_event: Some(options.on_trace_event),
        on_context_usage: options.on_context_usage,
        on_usage: Some(Arc::new(move |usage, turns_count| {
            on_authoritative_totals(DriverAuthoritativeTotals {
                usage: Some(usage),
                cost_usd: None,
                turns_count,
            });
        })),
        on_reply_text: Some(options.on_reply_text),
        on_generated_media: options.on_generated_media,
        on_display_text: Some(options.on_display_text),
        on_warning: Some(options.on_warning),
        on_approval_request: options.on_approval_request,
        on_elicitation_request: options.on_elicitation_request,
        on_cancel_elicitation: options.on_cancel_elicitation,
        on_structured_questions: options.on_structured_questions,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mgs_protocol::{AgentAction, ModelTarget};

    fn make_ctx(
        harness: HarnessId,
        executable: Option<&str>,
        resumed: Option<&str>,
    ) -> DriverResolveContext {
        DriverResolveContext {
            target: ModelTarget {
                harness,
                model: "gpt-5.4".to_string(),
                reasoning_effort: Some(ReasoningEffort::High),
            },
            action: AgentAction::Turn,
            target_harness_info: executable.map(|exe| crate::drivers::types::DriverHarnessInfo {
                id: harness,
                label: "Codex".to_string(),
                subscription: "ChatGPT Plus".to_string(),
                installed: true,
                executable: Some(exe.to_string()),
                models: Vec::new(),
                default_model: Some("gpt-5.4".to_string()),
                detected_at: 0,
                note: None,
                billing_mode: None,
                slash_commands: None,
            }),
            resumed_session_id: resumed.map(ToString::to_string),
            extra_dirs: Vec::new(),
            custom_acp_lookup: None,
        }
    }

    #[test]
    fn codex_driver_metadata_and_spawn_resolution() {
        let driver = codex_app_server_driver();
        assert_eq!(driver.id(), RunDriverId::CodexAppServer);
        assert_eq!(driver.warm_pool_protocol(), Some(WarmPoolProtocol::Codex));

        let codex_ctx = make_ctx(
            HarnessId::Codex,
            Some("/usr/local/bin/codex"),
            Some("thr-99"),
        );
        assert!(driver.can_handle(&codex_ctx));
        assert_eq!(driver.capabilities(&codex_ctx), CODEX_CAPABILITIES);
        let spawn = driver.resolve_spawn(&codex_ctx).unwrap();
        assert_eq!(spawn.command, "/usr/local/bin/codex");
        assert_eq!(spawn.args, vec!["app-server", "--stdio"]);
        assert_eq!(
            spawn.display_command,
            "/usr/local/bin/codex app-server --stdio --model gpt-5.4 --resume thr-99"
        );
        assert!(spawn.stdio_pipe);

        let agy_ctx = make_ctx(HarnessId::Agy, None, None);
        assert!(!driver.can_handle(&agy_ctx));
    }
}
