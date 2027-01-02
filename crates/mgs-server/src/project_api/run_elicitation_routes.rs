//! Run elicitation response route (`POST /api/runs/:runId/elicitations/:elicitationId`).
//!
//! Mirrors `src/server/project_api/run_elicitation_routes.ts`.

use std::path::Path;
use std::sync::LazyLock;

use axum::http::Method;
use axum::response::Response;
use mgs_protocol::{ElicitationResponsePayload, MangosteenError, MangosteenResult};
use regex::Regex;

use super::shared::{ProjectApiContext, ok_json, parse_json_body};

static ELICIT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/runs/([A-Za-z0-9._-]+)/elicitations/([A-Za-z0-9._-]+)$")
        .expect("valid elicitation route regex")
});

pub async fn handle_run_elicitation_routes(
    method: &Method,
    pathname: &str,
    raw_body: &[u8],
    _base: &Path,
    ctx: &ProjectApiContext,
) -> MangosteenResult<Option<Response>> {
    if *method == Method::POST
        && let Some(caps) = ELICIT_RE.captures(pathname)
    {
        let run_id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let elicitation_id = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let raw_val = parse_json_body(raw_body)?;
        let action_str = raw_val.get("action").and_then(|v| v.as_str()).unwrap_or("");
        if action_str != "accept" && action_str != "decline" && action_str != "cancel" {
            return Err(MangosteenError::invalid_input(format!(
                "无效的提问响应动作: {action_str}"
            )));
        }
        let body: ElicitationResponsePayload = serde_json::from_value(raw_val)
            .map_err(|err| MangosteenError::invalid_input(format!("无效的提问响应体: {err}")))?;
        let payload = ctx
            .executor
            .resolve_elicitation(run_id, elicitation_id, body, None)?;
        return Ok(Some(ok_json(payload)));
    }
    Ok(None)
}
