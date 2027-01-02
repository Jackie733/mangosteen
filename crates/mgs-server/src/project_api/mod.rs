//! Unified project-scoped API handler shared by single-project and multi-project Hub modes.
//!
//! Mirrors `src/server/project_api.ts` and `src/server/project_api/*.ts`.

pub mod project_routes;
pub mod run_elicitation_routes;
pub mod shared;
pub mod task_delivery_routes;
pub mod task_routes;

use std::path::Path;

use axum::http::Method;
use axum::response::Response;
use mgs_protocol::MangosteenResult;
use url::Url;

pub use shared::{
    LocalProjectSnapshot, ProjectApiContext, ProjectApiDeps, ProjectApiRequestContext,
    build_local_project_snapshot, error_response, http_status_for_error, json_response, ok_json,
    parse_json_body, read_string_array,
};

/// Dispatches a project-scoped HTTP request against a canonical local project root `base`.
/// Returns `Ok(None)` when no project route matched.
pub async fn handle_project_api(
    method: &Method,
    url: &Url,
    raw_body: &[u8],
    base: &Path,
    ctx: &ProjectApiContext,
    req_ctx: ProjectApiRequestContext,
) -> MangosteenResult<Option<Response>> {
    let pathname = url.pathname_str();

    if let Some(res) = Box::pin(project_routes::handle_project_routes(
        method, url, pathname, raw_body, base, ctx, req_ctx,
    ))
    .await?
    {
        return Ok(Some(res));
    }

    if let Some(res) = Box::pin(run_elicitation_routes::handle_run_elicitation_routes(
        method, pathname, raw_body, base, ctx,
    ))
    .await?
    {
        return Ok(Some(res));
    }

    if let Some(res) = Box::pin(task_routes::handle_task_routes(
        method, url, pathname, raw_body, base, ctx,
    ))
    .await?
    {
        return Ok(Some(res));
    }

    if let Some(res) = Box::pin(task_delivery_routes::handle_task_delivery_routes(
        method, url, pathname, raw_body, base, ctx,
    ))
    .await?
    {
        return Ok(Some(res));
    }

    Ok(None)
}

trait UrlPathExt {
    fn pathname_str(&self) -> &str;
}

impl UrlPathExt for Url {
    fn pathname_str(&self) -> &str {
        self.path()
    }
}
