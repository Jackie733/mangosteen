//! Static Web UI asset serving for configurable `--web-dist-dir` (and optional `legacy-web-ui` feature).
//!
//! Serves prebuilt HTML/CSS/JS/chunks/brand/PWA assets with ETag (`If-None-Match` -> 304) and
//! `Accept-Encoding: gzip` negotiation, keeping the default binary free of bundled JS assets.
//! Mirrors the HTTP contract of `src/server/web_assets.ts`.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::http::header::{
    ACCEPT_ENCODING, ALLOW, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, ETAG,
    IF_NONE_MATCH, VARY,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::Response;
use flate2::Compression;
use flate2::write::GzEncoder;
use sha2::{Digest, Sha256};

const BRAND_ASSETS: &[(&str, &str, &str)] = &[
    ("/favicon.svg", "favicon.svg", "image/svg+xml"),
    ("/favicon.ico", "favicon.ico", "image/x-icon"),
    ("/apple-touch-icon.png", "apple-touch-icon.png", "image/png"),
    (
        "/brand/symbol-compact.svg",
        "symbol-compact.svg",
        "image/svg+xml",
    ),
    ("/brand/icon-192.png", "icon-192.png", "image/png"),
    ("/brand/icon-512.png", "icon-512.png", "image/png"),
    (
        "/brand/icon-maskable-512.png",
        "icon-maskable-512.png",
        "image/png",
    ),
];

const BRAND_CACHE_CONTROL: &str = "public, max-age=86400";

const FALLBACK_HTML: &str = "<!doctype html><html><meta charset='utf-8'><title>Mangosteen</title><body><h1>Mangosteen Core Running</h1><p>Web UI assets not built yet.</p></body></html>";

#[derive(Clone, Default)]
pub struct WebAssetsService {
    dist_dir: Option<PathBuf>,
}

impl WebAssetsService {
    pub fn new(dist_dir: Option<PathBuf>) -> Self {
        Self { dist_dir }
    }

    pub fn serve(&self, method: &Method, pathname: &str, headers: &HeaderMap) -> Response {
        if let Some((_, file_name, content_type)) =
            BRAND_ASSETS.iter().find(|(route, _, _)| *route == pathname)
        {
            if *method != Method::GET && *method != Method::HEAD {
                return Response::builder()
                    .status(StatusCode::METHOD_NOT_ALLOWED)
                    .header(ALLOW, "GET, HEAD")
                    .header(CACHE_CONTROL, "no-store")
                    .body(Body::from("Method Not Allowed"))
                    .expect("valid 405");
            }
            if let Some(dir) = &self.dist_dir {
                let candidate_brand = dir.join("brand").join(file_name);
                let candidate_root = dir.join(file_name);
                let path = if candidate_brand.is_file() {
                    Some(candidate_brand)
                } else if candidate_root.is_file() {
                    Some(candidate_root)
                } else {
                    None
                };
                if let Some(p) = path
                    && let Ok(bytes) = fs::read(&p)
                {
                    return serve_bytes_with_etag(
                        method,
                        headers,
                        &bytes,
                        content_type,
                        BRAND_CACHE_CONTROL,
                        false,
                        None,
                    );
                }
            }
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header(CACHE_CONTROL, "no-store")
                .body(Body::from("Not Found"))
                .expect("valid 404");
        }

        let Some(dir) = &self.dist_dir else {
            return html_response(method, FALLBACK_HTML, true);
        };

        let index_path = dir.join("index.html");
        if !index_path.is_file() {
            return html_response(method, FALLBACK_HTML, true);
        }

        match pathname {
            "/manifest.webmanifest" => serve_dist_file(
                dir,
                "manifest.webmanifest",
                method,
                headers,
                "application/manifest+json; charset=utf-8",
                "no-cache",
                None,
            ),
            "/sw.js" => serve_dist_file(
                dir,
                "sw.js",
                method,
                headers,
                "application/javascript; charset=utf-8",
                "no-cache",
                Some(("Service-Worker-Allowed", "/")),
            ),
            "/styles.css" => serve_dist_file(
                dir,
                "styles.css",
                method,
                headers,
                "text/css; charset=utf-8",
                "no-cache",
                None,
            ),
            "/xterm.css" => serve_dist_file(
                dir,
                "xterm.css",
                method,
                headers,
                "text/css; charset=utf-8",
                "public, max-age=86400",
                None,
            ),
            "/vendor/mermaid.min.js" => serve_dist_file(
                dir,
                "vendor/mermaid.min.js",
                method,
                headers,
                "application/javascript; charset=utf-8",
                "public, max-age=86400",
                None,
            ),
            "/vendor/chart.umd.min.js" => serve_dist_file(
                dir,
                "vendor/chart.umd.min.js",
                method,
                headers,
                "application/javascript; charset=utf-8",
                "public, max-age=86400",
                None,
            ),
            "/app.js" => serve_dist_file(
                dir,
                "app.js",
                method,
                headers,
                "application/javascript; charset=utf-8",
                "no-cache",
                None,
            ),
            p if p.starts_with("/chunks/") => {
                let rel = p.trim_start_matches('/');
                if rel.contains("..") || rel.contains('\\') {
                    return Response::builder()
                        .status(StatusCode::NOT_FOUND)
                        .body(Body::from("Not Found"))
                        .expect("valid 404");
                }
                let ct = if rel.ends_with(".css") {
                    "text/css; charset=utf-8"
                } else {
                    "application/javascript; charset=utf-8"
                };
                serve_dist_file(
                    dir,
                    rel,
                    method,
                    headers,
                    ct,
                    "public, max-age=31536000, immutable",
                    None,
                )
            }
            _ => {
                let html =
                    fs::read_to_string(&index_path).unwrap_or_else(|_| FALLBACK_HTML.to_string());
                html_response(method, &html, false)
            }
        }
    }
}

fn html_response(method: &Method, html: &str, headless_fallback: bool) -> Response {
    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(html.to_string())
    };
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/html; charset=utf-8")
        .header(CACHE_CONTROL, "no-store");
    if headless_fallback {
        builder = builder.header("X-Mangosteen-Web-Assets", "none");
    }
    builder.body(body).expect("valid html")
}

fn serve_dist_file(
    dir: &Path,
    rel: &str,
    method: &Method,
    headers: &HeaderMap,
    content_type: &str,
    cache_control: &str,
    extra_header: Option<(&str, &str)>,
) -> Response {
    let path = dir.join(rel);
    let Ok(bytes) = fs::read(&path) else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(CACHE_CONTROL, "no-store")
            .body(Body::from("Not Found"))
            .expect("valid 404");
    };
    serve_bytes_with_etag(
        method,
        headers,
        &bytes,
        content_type,
        cache_control,
        true,
        extra_header,
    )
}

fn accepts_gzip(headers: &HeaderMap) -> bool {
    headers
        .get(ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|raw| {
            raw.split(',').any(|entry| {
                let mut parts = entry.trim().split(';');
                let enc = parts.next().unwrap_or("").trim().to_ascii_lowercase();
                if enc != "gzip" {
                    return false;
                }
                for param in parts {
                    if let Some((k, v)) = param.trim().split_once('=')
                        && k.trim().eq_ignore_ascii_case("q")
                    {
                        return v.trim().parse::<f64>().unwrap_or(0.0) > 0.0;
                    }
                }
                true
            })
        })
}

fn gzip_bytes(raw: &[u8]) -> Option<Vec<u8>> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(raw).ok()?;
    enc.finish().ok()
}

fn matches_if_none_match(headers: &HeaderMap, etag: &str) -> bool {
    let Some(raw) = headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    raw.split(',').any(|item| {
        let trimmed = item.trim();
        trimmed == "*" || trimmed.trim_start_matches("W/") == etag
    })
}

fn serve_bytes_with_etag(
    method: &Method,
    headers: &HeaderMap,
    raw: &[u8],
    content_type: &str,
    cache_control: &str,
    allow_gzip: bool,
    extra_header: Option<(&str, &str)>,
) -> Response {
    let (body_bytes, is_gzip) = if allow_gzip && accepts_gzip(headers) {
        match gzip_bytes(raw) {
            Some(gz) => (gz, true),
            None => (raw.to_vec(), false),
        }
    } else {
        (raw.to_vec(), false)
    };

    let mut hasher = Sha256::new();
    hasher.update(&body_bytes);
    let etag = format!("\"{}\"", hex::encode(hasher.finalize()));

    let mut builder = Response::builder()
        .header(CONTENT_TYPE, content_type)
        .header(CACHE_CONTROL, cache_control)
        .header(ETAG, &etag);
    if allow_gzip {
        builder = builder.header(VARY, "Accept-Encoding");
    }
    if is_gzip {
        builder = builder.header(CONTENT_ENCODING, "gzip");
    }
    if let Some((k, v)) = extra_header
        && let (Ok(name), Ok(val)) = (
            axum::http::HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        )
    {
        builder = builder.header(name, val);
    }

    if (*method == Method::GET || *method == Method::HEAD) && matches_if_none_match(headers, &etag)
    {
        return builder
            .status(StatusCode::NOT_MODIFIED)
            .body(Body::empty())
            .expect("valid 304");
    }

    let len = body_bytes.len();
    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(body_bytes)
    };
    builder
        .status(StatusCode::OK)
        .header(CONTENT_LENGTH, len.to_string())
        .body(body)
        .expect("valid asset response")
}
