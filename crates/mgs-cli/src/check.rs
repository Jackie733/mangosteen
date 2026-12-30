//! Deployment verification check (`mgs check`): validates live Hub HTTP/WS endpoints and
//! optional CLI task listing against a running Hub.
//!
//! Mirrors `src/cli/check.ts` with 100% parity.

use std::path::{Path, PathBuf};
use std::process::Command as StdCommand;
use std::sync::LazyLock;
use std::time::Duration;

use futures_util::SinkExt;
use mgs_hub::registry::read_daemon_info_in_hub;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult, SCHEMA_VERSION};
use regex::Regex;
use reqwest::redirect::Policy as RedirectPolicy;
use serde::Serialize;
use serde_json::Value;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};
use url::Url;

use crate::daemon::is_daemon_healthy;
use crate::helpers::CliContext;

const STEP_TIMEOUT: Duration = Duration::from_secs(10);

static APP_MOUNT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\bid=["']app["']"#).expect("valid regex"));
static SCRIPT_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<script\b[^>]*>").expect("valid regex"));
static LINK_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<link\b[^>]*>").expect("valid regex"));
static TYPE_MODULE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\btype=["']module["']"#).expect("valid regex"));
static SRC_APP_JS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\bsrc=["']/app\.js["']"#).expect("valid regex"));
static REL_STYLESHEET_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\brel=["']stylesheet["']"#).expect("valid regex"));
static HREF_STYLES_CSS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\bhref=["']/styles\.css["']"#).expect("valid regex"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentCheckItem {
    pub label: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentCheckResult {
    pub url: String,
    pub passed: bool,
    pub checks: Vec<DeploymentCheckItem>,
}

#[derive(Debug, Clone, Default)]
pub struct DeploymentCheckOptions {
    pub url: Option<String>,
    pub root: Option<PathBuf>,
    pub silent: bool,
}

pub fn normalize_check_url(raw: &str, map_wildcard: bool) -> MangosteenResult<String> {
    let mut url = Url::parse(raw).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "--url 必须是合法的 HTTP(S) Hub origin（不含路径、查询参数或凭据）",
        )
    })?;
    if (url.scheme() != "http" && url.scheme() != "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "--url must be an HTTP(S) Hub origin without credentials, path, query, or fragment.",
        ));
    }
    if map_wildcard {
        if url.host_str() == Some("0.0.0.0") {
            let _ = url.set_host(Some("127.0.0.1"));
        } else if url.host_str() == Some("[::]") {
            let _ = url.set_host(Some("[::1]"));
        }
    }
    Ok(url.origin().ascii_serialization())
}

async fn fetch_text_with_headers(
    base: &str,
    resource: &str,
    content_types: &[&str],
) -> Result<(String, reqwest::header::HeaderMap), String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(RedirectPolicy::none())
        .timeout(STEP_TIMEOUT)
        .build()
        .map_err(|err| format!("GET {resource}: HTTP client error: {err}"))?;
    let resp = client
        .get(format!("{base}{resource}"))
        .send()
        .await
        .map_err(|err| format!("GET {resource}: {err}"))?;
    let status = resp.status().as_u16();
    if status != 200 {
        return Err(format!("GET {resource}: expected 200, received {status}."));
    }
    let headers = resp.headers().clone();
    let raw_ct = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let mime = raw_ct
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !content_types.contains(&mime.as_str()) {
        return Err(format!(
            "GET {resource}: unexpected Content-Type {:?}.",
            mime
        ));
    }
    let text = resp
        .text()
        .await
        .map_err(|err| format!("GET {resource}: {err}"))?;
    if text.trim().is_empty() {
        return Err(format!("GET {resource}: empty response."));
    }
    Ok((text, headers))
}

async fn fetch_text(base: &str, resource: &str, content_types: &[&str]) -> Result<String, String> {
    fetch_text_with_headers(base, resource, content_types)
        .await
        .map(|(text, _)| text)
}

async fn check_websocket(base: &str) -> Result<(), String> {
    let mut url = Url::parse(base)
        .and_then(|u| u.join("/ws"))
        .map_err(|err| format!("Invalid WebSocket URL: {err}"))?;
    let next_scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    let _ = url.set_scheme(next_scheme);
    let url_str = url.to_string();
    let connect_res = tokio::time::timeout(STEP_TIMEOUT, connect_async(&url_str))
        .await
        .map_err(|_| "Timed out waiting for WebSocket /ws open (10s).".to_string())?;
    let (mut socket, _resp) =
        connect_res.map_err(|err| format!("WebSocket connection failed: {url_str} ({err})"))?;
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code: CloseCode::Normal,
            reason: "deployment_check_complete".into(),
        })))
        .await;
    let _ = socket.close(None).await;
    Ok(())
}

pub async fn run_deployment_check(
    ctx: &CliContext,
    options: DeploymentCheckOptions,
) -> MangosteenResult<DeploymentCheckResult> {
    if let Some(ref root) = options.root
        && !root.is_absolute()
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "--root must be an absolute path.",
        ));
    }

    let daemon = read_daemon_info_in_hub(&ctx.hub_dir);
    if options.url.is_none() {
        let healthy = match daemon.as_ref() {
            Some(di) => is_daemon_healthy(di, &ctx.hub_dir).await,
            None => false,
        };
        if !healthy {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                "No healthy Hub daemon record in the current MANGOSTEEN_HUB_DIR. Supply --url or start the Hub explicitly; this check never starts it.",
            ));
        }
    }

    let base = match options.url.as_deref() {
        Some(raw) => normalize_check_url(raw, false)?,
        None => normalize_check_url(&daemon.as_ref().unwrap().url, true)?,
    };

    let matches_local_daemon = daemon.as_ref().is_some_and(|d| {
        normalize_check_url(&d.url, true).ok() == normalize_check_url(&base, true).ok()
    });
    let expected_daemon_pid = daemon.as_ref().map(|d| d.pid);

    let mut checks: Vec<DeploymentCheckItem> = Vec::new();
    let mut passed = true;

    if !options.silent {
        ctx.write_stdout(&format!("Checking Mangosteen Hub at {base}...\n"));
    }

    macro_rules! run_step {
        ($label:expr, $fut:expr) => {{
            let label = String::from($label);
            match $fut.await {
                Ok(()) => {
                    checks.push(DeploymentCheckItem {
                        label: label.clone(),
                        ok: true,
                        error: None,
                    });
                    if !options.silent {
                        ctx.write_stdout(&format!("PASS {label}\n"));
                    }
                }
                Err(err_msg) => {
                    passed = false;
                    checks.push(DeploymentCheckItem {
                        label: label.clone(),
                        ok: false,
                        error: Some(err_msg.clone()),
                    });
                    if !options.silent {
                        ctx.write_stderr(&format!("FAIL {label}: {err_msg}\n"));
                    }
                }
            }
        }};
    }

    run_step!("HTTP /api/health", async {
        let text = fetch_text(&base, "/api/health", &["application/json"]).await?;
        let body: Value =
            serde_json::from_str(&text).map_err(|err| format!("Invalid JSON: {err}"))?;
        let ok = body.get("ok").and_then(Value::as_bool) == Some(true);
        let hub_mode = body.get("hubMode").and_then(Value::as_bool) == Some(true);
        let schema_ok =
            body.get("schemaVersion").and_then(Value::as_u64) == Some(u64::from(SCHEMA_VERSION));
        let server_pid = body.get("serverPid").and_then(Value::as_u64);
        if !ok || !hub_mode || !schema_ok || server_pid.is_none_or(|p| p == 0) {
            return Err(format!(
                "Expected ok=true, hubMode=true, schemaVersion={SCHEMA_VERSION}, and a positive integer serverPid."
            ));
        }
        if matches_local_daemon
            && let Some(dpid) = expected_daemon_pid
            && server_pid != Some(u64::from(dpid))
        {
            return Err(format!(
                "Daemon PID mismatch: metadata {dpid}, health {}.",
                server_pid.unwrap_or(0)
            ));
        }
        Ok::<(), String>(())
    });

    run_step!("HTTP /api/hub/state", async {
        let text = fetch_text(&base, "/api/hub/state", &["application/json"]).await?;
        let body: Value =
            serde_json::from_str(&text).map_err(|err| format!("Invalid JSON: {err}"))?;
        let projects_ok = body.get("projects").is_some_and(Value::is_array);
        let harnesses_ok = body.get("harnesses").is_some_and(Value::is_array);
        if !projects_ok || !harnesses_ok {
            return Err("Invalid /api/hub/state payload.".to_string());
        }
        Ok::<(), String>(())
    });

    let mut headless_web_assets = false;
    run_step!("HTTP / (real Web app)", async {
        let (html, headers) = fetch_text_with_headers(&base, "/", &["text/html"]).await?;
        let is_headless = headers
            .get("x-mangosteen-web-assets")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.eq_ignore_ascii_case("none"));
        if is_headless {
            headless_web_assets = true;
            return Ok::<(), String>(());
        }
        let has_mount = APP_MOUNT_RE.is_match(&html);
        let has_script = SCRIPT_TAG_RE.find_iter(&html).any(|m| {
            let tag = m.as_str();
            TYPE_MODULE_RE.is_match(tag) && SRC_APP_JS_RE.is_match(tag)
        });
        let has_link = LINK_TAG_RE.find_iter(&html).any(|m| {
            let tag = m.as_str();
            REL_STYLESHEET_RE.is_match(tag) && HREF_STYLES_CSS_RE.is_match(tag)
        });
        if !has_mount || !has_script || !has_link {
            return Err("HTML is missing app mount, module entry, or stylesheet.".to_string());
        }
        Ok::<(), String>(())
    });

    if !headless_web_assets {
        run_step!("HTTP /app.js", async {
            fetch_text(
                &base,
                "/app.js",
                &["application/javascript", "text/javascript"],
            )
            .await
            .map(|_| ())
        });

        run_step!("HTTP /styles.css", async {
            fetch_text(&base, "/styles.css", &["text/css"])
                .await
                .map(|_| ())
        });
    }

    run_step!("WS /ws handshake", check_websocket(&base));

    if let Some(ref root) = options.root {
        let label = format!("CLI mgs tasks --json ({})", root.display());
        let root_clone = root.clone();
        let hub_dir_clone = ctx.hub_dir.clone();
        run_step!(label, async move {
            run_cli_tasks_probe(&root_clone, &hub_dir_clone)
        });
    }

    Ok(DeploymentCheckResult {
        url: base,
        passed,
        checks,
    })
}

fn run_cli_tasks_probe(root: &Path, hub_dir: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|err| format!("current_exe failed: {err}"))?;
    let mut cmd = StdCommand::new(exe);
    cmd.args([
        "tasks",
        "--root",
        &root.to_string_lossy(),
        "--hub-dir",
        &hub_dir.to_string_lossy(),
        "--json",
    ])
    .env("MANGOSTEEN_HUB_DIR", hub_dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd
        .output()
        .map_err(|err| format!("Failed to spawn mgs tasks: {err}"))?;
    if !out.status.success() {
        return Err(format!(
            "mgs tasks --json exited with {:?}: {}",
            out.status.code(),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let parsed: Value = serde_json::from_slice(&out.stdout)
        .map_err(|err| format!("mgs tasks --json returned invalid JSON: {err}"))?;
    if !parsed.get("items").is_some_and(Value::is_array) {
        return Err("mgs tasks --json did not return an items array.".to_string());
    }
    Ok(())
}
