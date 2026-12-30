//! Local Hub HTTP client with loopback/local-interface pinning, no-proxy/no-redirect enforcement,
//! and automatic Mangosteen session token retry on HTTP 401 (`x-mangosteen-auth: session`).
//!
//! Mirrors `src/cli/hub_http.ts` with 100% security parity.

use std::net::IpAddr;
use std::path::Path;
use std::time::Duration;

use mgs_server::issue_session_token;
use reqwest::{Method, redirect::Policy as RedirectPolicy};
use serde_json::Value;
use url::Url;

use crate::helpers::hub_bind_url;

/// Returns `true` for IPv4 `127.0.0.0/8`, IPv6 `::1`, and IPv4-mapped loopback `::ffff:127.x.x.x`.
pub fn is_loopback_address(address: &str) -> bool {
    let bare = address.trim().trim_start_matches('[').trim_end_matches(']');
    let Ok(ip) = bare.parse::<IpAddr>() else {
        return false;
    };
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
    }
}

/// Enumerates all IP addresses currently assigned to local network interfaces across Unix & Windows.
/// Falls back to loopback literals only if OS enumeration fails.
pub fn local_interface_addrs() -> Vec<IpAddr> {
    match if_addrs::get_if_addrs() {
        Ok(ifaces) if !ifaces.is_empty() => ifaces.into_iter().map(|iface| iface.ip()).collect(),
        _ => vec![
            IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
            IpAddr::V6(std::net::Ipv6Addr::LOCALHOST),
        ],
    }
}

/// Resolves a Hub bind host to an IP address literal.
pub async fn resolve_hub_bind_address(host: &str) -> Result<String, String> {
    let url = Url::parse(&hub_bind_url(host, 80))
        .map_err(|err| format!("Invalid Hub bind host {host}: {err}"))?;
    let hostname = url
        .host_str()
        .ok_or_else(|| format!("Invalid Hub bind host {host}"))?
        .trim_start_matches('[')
        .trim_end_matches(']');
    if hostname.parse::<IpAddr>().is_ok() {
        return Ok(hostname.to_string());
    }
    let mut addrs = tokio::net::lookup_host((hostname, 80))
        .await
        .map_err(|err| format!("Failed to resolve Hub bind host {hostname}: {err}"))?;
    let first = addrs
        .next()
        .ok_or_else(|| format!("No address resolved for Hub bind host {hostname}"))?;
    Ok(first.ip().to_string())
}

async fn resolve_local_hub_url(
    host: &str,
    port: u16,
    pathname: &str,
    label: &str,
) -> Result<Url, String> {
    let mut address = resolve_hub_bind_address(host).await?;
    if address == "0.0.0.0" {
        address = "127.0.0.1".to_string();
    } else if address == "::" {
        address = "::1".to_string();
    }
    if !is_loopback_address(&address) {
        let target_ip: IpAddr = address
            .parse()
            .map_err(|_| "Hub bind address does not resolve to a local interface".to_string())?;
        let local = local_interface_addrs()
            .into_iter()
            .any(|ip| ip == target_ip);
        if !local {
            return Err("Hub bind address does not resolve to a local interface".to_string());
        }
    }
    let base = hub_bind_url(&address, port);
    let base_url = Url::parse(&base).map_err(|err| format!("Invalid local Hub URL: {err}"))?;
    let url = base_url
        .join(pathname)
        .map_err(|err| format!("Invalid {label} pathname: {err}"))?;
    if url.origin() != base_url.origin() {
        return Err(format!("{label} must use the local origin"));
    }
    Ok(url)
}

#[derive(Debug, Clone)]
pub struct LocalHubHttpError {
    pub message: String,
    pub is_network_error: bool,
}

impl std::fmt::Display for LocalHubHttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for LocalHubHttpError {}

async fn send_local_hub_request(
    url: &Url,
    method: Method,
    hub_dir: &Path,
    payload: Option<&str>,
    timeout: Duration,
) -> Result<(u16, String), LocalHubHttpError> {
    // No proxy, redirect, or second DNS lookup may receive the session token.
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(RedirectPolicy::none())
        .timeout(timeout)
        .build()
        .map_err(|err| LocalHubHttpError {
            message: format!("Failed to construct local HTTP client: {err}"),
            is_network_error: true,
        })?;

    let send_once = |token: Option<String>| {
        let client = client.clone();
        let url = url.clone();
        let method = method.clone();
        let payload = payload.map(ToString::to_string);
        async move {
            let mut req = client.request(method, url);
            if let Some(tok) = token {
                req = req.header("Authorization", format!("Bearer {tok}"));
            }
            if let Some(body) = payload {
                req = req.header("Content-Type", "application/json").body(body);
            }
            let resp = req.send().await.map_err(|err| LocalHubHttpError {
                message: err.to_string(),
                is_network_error: err.is_connect() || err.is_timeout() || err.is_request(),
            })?;
            let status = resp.status().as_u16();
            let mangosteen_auth = resp
                .headers()
                .get("x-mangosteen-auth")
                .and_then(|v| v.to_str().ok())
                == Some("session");
            let body = resp.text().await.map_err(|err| LocalHubHttpError {
                message: err.to_string(),
                is_network_error: true,
            })?;
            Ok((status, body, mangosteen_auth))
        }
    };

    let (mut status, mut body, mangosteen_auth) = send_once(None).await?;
    if status == 401 && mangosteen_auth {
        let token = issue_session_token(Some(hub_dir)).map_err(|err| LocalHubHttpError {
            message: err.message,
            is_network_error: false,
        })?;
        let retried = send_once(Some(token)).await?;
        status = retried.0;
        body = retried.1;
    }
    Ok((status, body))
}

pub async fn get_local_hub_json(
    host: &str,
    port: u16,
    pathname: &str,
    hub_dir: &Path,
    timeout: Duration,
) -> Result<Value, LocalHubHttpError> {
    let url = resolve_local_hub_url(host, port, pathname, "Hub probe")
        .await
        .map_err(|message| LocalHubHttpError {
            message,
            is_network_error: false,
        })?;
    let (status, body) = send_local_hub_request(&url, Method::GET, hub_dir, None, timeout).await?;
    if status != 200 {
        return Err(LocalHubHttpError {
            message: format!("GET {} returned HTTP {status}", url.path()),
            is_network_error: false,
        });
    }
    serde_json::from_str::<Value>(&body).map_err(|_| LocalHubHttpError {
        message: format!("GET {} returned invalid JSON", url.path()),
        is_network_error: false,
    })
}

pub async fn request_local_hub_json(
    host: &str,
    port: u16,
    method: Method,
    pathname: &str,
    hub_dir: &Path,
    body: Option<&Value>,
    timeout: Duration,
) -> Result<Value, LocalHubHttpError> {
    let url = resolve_local_hub_url(host, port, pathname, "Hub request")
        .await
        .map_err(|message| LocalHubHttpError {
            message,
            is_network_error: false,
        })?;
    let payload = body
        .map(serde_json::to_string)
        .transpose()
        .map_err(|err| LocalHubHttpError {
            message: err.to_string(),
            is_network_error: false,
        })?;
    let (status, resp_body) =
        send_local_hub_request(&url, method.clone(), hub_dir, payload.as_deref(), timeout).await?;
    let parsed: Option<Value> = if resp_body.is_empty() {
        None
    } else {
        serde_json::from_str(&resp_body).ok()
    };
    if !(200..300).contains(&status) {
        let msg = parsed
            .as_ref()
            .and_then(|v| v.get("error"))
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("{} {} returned HTTP {status}", method, url.path()));
        return Err(LocalHubHttpError {
            message: msg,
            is_network_error: false,
        });
    }
    Ok(parsed.unwrap_or(Value::Null))
}
