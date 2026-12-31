//! Automation HTTP routes (`/api/hub/automations/*`).
//!
//! Mirrors `src/server/automation_api.ts`.

use std::sync::LazyLock;

use axum::http::{Method, StatusCode};
use axum::response::Response;
use mgs_hub::automations::AutomationService;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::project_api::shared::{json_response, parse_json_body};

static AUTOMATION_ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/hub/automations/([a-f0-9-]{36})(?:/(run|history))?$")
        .expect("valid automation id regex")
});

fn require_object_body(raw_body: &[u8]) -> MangosteenResult<Value> {
    let val = parse_json_body(raw_body)?;
    if !val.is_object() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "请提供自动化配置",
        ));
    }
    Ok(val)
}

pub async fn handle_automation_api(
    method: &Method,
    pathname: &str,
    raw_body: &[u8],
    service: &AutomationService,
    cancel: CancellationToken,
) -> MangosteenResult<Response> {
    if pathname == "/api/hub/automations" {
        if *method == Method::GET {
            return Ok(json_response(
                json!({
                    "rules": service.list(),
                    "loadFailures": service.load_failures(),
                }),
                StatusCode::OK,
            ));
        }
        if *method == Method::POST {
            let body = require_object_body(raw_body)?;
            let rule = service.save(&body, None)?;
            return Ok(json_response(json!({ "rule": rule }), StatusCode::CREATED));
        }
    }

    if pathname == "/api/hub/automations/preview" && *method == Method::POST {
        let body = require_object_body(raw_body)?;
        let report = service.preview(&body, cancel).await?;
        return Ok(json_response(json!({ "report": report }), StatusCode::OK));
    }

    if let Some(caps) = AUTOMATION_ID_RE.captures(pathname) {
        let id = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let command = caps.get(2).map(|m| m.as_str());
        match (command, method) {
            (Some("run"), m) if *m == Method::POST => {
                let rule = service.run(id)?;
                return Ok(json_response(json!({ "rule": rule }), StatusCode::ACCEPTED));
            }
            (Some("history"), m) if *m == Method::GET => {
                let runs = service.history(id)?;
                return Ok(json_response(json!({ "runs": runs }), StatusCode::OK));
            }
            (None, m) if *m == Method::PUT => {
                let body = require_object_body(raw_body)?;
                let rule = service.save(&body, Some(id))?;
                return Ok(json_response(json!({ "rule": rule }), StatusCode::OK));
            }
            (None, m) if *m == Method::DELETE => {
                service.remove(id)?;
                return Ok(json_response(json!({ "ok": true }), StatusCode::OK));
            }
            _ => {}
        }
    }

    Err(MangosteenError::new(
        MangosteenErrorCode::NotFound,
        "未知的自动化操作",
    ))
}
