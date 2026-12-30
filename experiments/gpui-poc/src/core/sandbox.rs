//! Pure-Rust logic for Phase 0 Scenario 6 (`HtmlSandboxPreview`):
//! custom protocol (`mgs-sandbox`) URL mapping, strict CSP, HTML+Chart demo payload,
//! response builder, IPC event parsing, viewport presets, and lazy slot tracking.

use std::borrow::Cow;

pub const SANDBOX_SCHEME: &str = "mgs-sandbox";

/// Strict CSP: only self / sandbox origin and inline styles/scripts for the bundled demo;
/// blocks arbitrary external network fetches, frames, and object embeds.
pub const SANDBOX_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' mgs-sandbox: http://mgs-sandbox.localhost; style-src 'unsafe-inline' mgs-sandbox: http://mgs-sandbox.localhost; img-src 'self' data: mgs-sandbox: http://mgs-sandbox.localhost; connect-src mgs-sandbox: http://mgs-sandbox.localhost;";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewportPreset {
    Desktop,
    Mobile,
}

impl ViewportPreset {
    pub fn width_px(self) -> f32 {
        match self {
            Self::Desktop => 980.0,
            Self::Mobile => 390.0,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Desktop => "Desktop (980px)",
            Self::Mobile => "Mobile (390px)",
        }
    }
}

/// Returns the platform-appropriate custom protocol origin:
/// - Windows (`wry`/WebView2): `http://mgs-sandbox.localhost`
/// - macOS / Linux (`WKWebView` / `WebKitGTK`): `mgs-sandbox://localhost`
pub fn sandbox_origin_for(is_windows: bool) -> String {
    if is_windows {
        format!("http://{SANDBOX_SCHEME}.localhost")
    } else {
        format!("{SANDBOX_SCHEME}://localhost")
    }
}

pub fn sandbox_url_for(path: &str, is_windows: bool) -> String {
    let normalized = path.trim_start_matches('/');
    format!("{}/{}", sandbox_origin_for(is_windows), normalized)
}

pub fn sandbox_url(path: &str) -> String {
    sandbox_url_for(path, cfg!(target_os = "windows"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub csp: &'static str,
    pub body: Cow<'static, [u8]>,
}

/// Extracts a clean path from either `mgs-sandbox://localhost/index.html`,
/// `http://mgs-sandbox.localhost/index.html`, or `/index.html`.
pub fn normalize_request_path(uri: &str) -> Option<String> {
    let without_query = uri.split('?').next().unwrap_or(uri);
    let raw_path = if let Some(after_scheme) = without_query.split_once("://") {
        // Strip authority (`localhost` or `mgs-sandbox.localhost`)
        match after_scheme.1.find('/') {
            Some(idx) => &after_scheme.1[idx..],
            None => "/",
        }
    } else {
        without_query
    };

    if raw_path.contains("..") || raw_path.contains('\\') {
        return None;
    }

    if raw_path.is_empty() || raw_path == "/" {
        Some("/index.html".to_string())
    } else {
        Some(raw_path.to_string())
    }
}

/// Builds the custom protocol HTTP response for `mgs-sandbox`.
pub fn build_protocol_response(request_uri: &str) -> SandboxResponse {
    let Some(path) = normalize_request_path(request_uri) else {
        return SandboxResponse {
            status: 400,
            content_type: "text/plain; charset=utf-8",
            csp: SANDBOX_CSP,
            body: Cow::Borrowed(b"400 Bad Request: invalid sandbox path"),
        };
    };

    match path.as_str() {
        "/index.html" => SandboxResponse {
            status: 200,
            content_type: "text/html; charset=utf-8",
            csp: SANDBOX_CSP,
            body: Cow::Borrowed(SANDBOX_DEMO_HTML.as_bytes()),
        },
        "/health.json" => SandboxResponse {
            status: 200,
            content_type: "application/json; charset=utf-8",
            csp: SANDBOX_CSP,
            body: Cow::Borrowed(br#"{"ok":true,"protocol":"mgs-sandbox","csp":"strict"}"#),
        },
        _ => SandboxResponse {
            status: 404,
            content_type: "text/plain; charset=utf-8",
            csp: SANDBOX_CSP,
            body: Cow::Borrowed(b"404 Not Found in mgs-sandbox"),
        },
    }
}

/// Parsed bidirectional IPC payload received from `window.ipc.postMessage(...)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WidgetActionEvent {
    pub action: String,
    pub payload: String,
    pub raw: String,
}

impl WidgetActionEvent {
    pub fn parse(raw: &str) -> Self {
        let trimmed = raw.trim();
        let action = extract_json_string_field(trimmed, "action")
            .unwrap_or_else(|| "raw_message".to_string());
        let payload =
            extract_json_string_field(trimmed, "payload").unwrap_or_else(|| trimmed.to_string());
        Self {
            action,
            payload,
            raw: trimmed.to_string(),
        }
    }
}

fn extract_json_string_field(json: &str, field: &str) -> Option<String> {
    let needle = format!("\"{field}\"");
    let start = json.find(&needle)? + needle.len();
    let rest = json[start..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let mut out = String::new();
    let mut escaped = false;
    for ch in rest.chars() {
        if escaped {
            out.push(ch);
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if ch == '"' {
            return Some(out);
        } else {
            out.push(ch);
        }
    }
    None
}

/// Escapes an arbitrary string for safe embedding inside a single-quoted JavaScript
/// string literal (`'...'`) passed to `evaluate_script`.
pub fn escape_js_single_quoted(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            _ => out.push(ch),
        }
    }
    out
}

/// Tracks active lazy WebView slots (must be 0 at startup and 0 after Destroy).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SandboxSlotTracker {
    active_slots: usize,
    total_mounts: u64,
    total_destroys: u64,
}

impl SandboxSlotTracker {
    pub const fn new() -> Self {
        Self {
            active_slots: 0,
            total_mounts: 0,
            total_destroys: 0,
        }
    }

    pub fn active_slots(&self) -> usize {
        self.active_slots
    }

    pub fn total_mounts(&self) -> u64 {
        self.total_mounts
    }

    pub fn total_destroys(&self) -> u64 {
        self.total_destroys
    }

    pub fn record_mount(&mut self) {
        self.active_slots += 1;
        self.total_mounts += 1;
    }

    pub fn record_destroy(&mut self) {
        if self.active_slots > 0 {
            self.active_slots -= 1;
            self.total_destroys += 1;
        }
    }
}

/// Self-contained interactive HTML + SVG/Canvas chart demo served over `mgs-sandbox`.
pub const SANDBOX_DEMO_HTML: &str = r#"<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Mangosteen HtmlSandboxPreview</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0f172a;
      --card: #1e293b;
      --border: #334155;
      --fg: #e2e8f0;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --ok: #34d399;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 18px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
      background: var(--bg);
      color: var(--fg);
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 14px;
    }
    .badge {
      font-size: 12px;
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(52, 211, 153, 0.16);
      color: var(--ok);
      border: 1px solid rgba(52, 211, 153, 0.35);
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px;
      margin-bottom: 12px;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 10px;
    }
    button {
      background: #0284c7;
      color: #fff;
      border: none;
      border-radius: 6px;
      padding: 8px 12px;
      font-size: 13px;
      cursor: pointer;
    }
    button.secondary {
      background: #334155;
    }
    button:hover { opacity: 0.92; }
    canvas {
      width: 100%;
      height: 170px;
      display: block;
      border-radius: 6px;
      background: #0b1220;
    }
    pre {
      margin: 8px 0 0;
      font-size: 12px;
      color: var(--muted);
      white-space: pre-wrap;
    }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h2 style="margin:0;font-size:17px;">HtmlSandboxPreview (mgs-sandbox)</h2>
      <div style="font-size:12px;color:var(--muted);">按需挂载 WebView + 严格 CSP + 双向 IPC 验证</div>
    </div>
    <span class="badge" id="origin-badge">loading...</span>
  </div>

  <div class="card">
    <div style="font-size:13px;font-weight:600;margin-bottom:8px;">实时帧延迟对比图表 (Canvas Interactive Chart)</div>
    <canvas id="chart" width="680" height="170"></canvas>
    <div class="actions">
      <button id="btn-approve">发送 WidgetAction: approve_plan</button>
      <button id="btn-metric" class="secondary">刷新图表并上报指标</button>
      <button id="btn-csp" class="secondary">测试 CSP 拦截外链</button>
    </div>
    <pre id="status">等待交互事件...</pre>
  </div>

  <script>
    const originBadge = document.getElementById('origin-badge');
    originBadge.textContent = location.origin || location.protocol;

    let series = [4.2, 3.8, 5.1, 4.4, 3.9, 4.7, 3.5, 4.1, 3.7, 4.0];

    function drawChart() {
      const canvas = document.getElementById('chart');
      const ctx = canvas.getContext('2d');
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      // Grid lines
      ctx.strokeStyle = 'rgba(148,163,184,0.18)';
      ctx.lineWidth = 1;
      for (let i = 1; i <= 3; i++) {
        const y = (h / 4) * i;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }

      // Bars
      const barW = (w - 40) / series.length;
      series.forEach((val, idx) => {
        const barH = Math.min(h - 32, (val / 16.6) * (h - 24));
        const x = 20 + idx * barW + 6;
        const y = h - 22 - barH;
        ctx.fillStyle = val < 8 ? '#38bdf8' : '#f59e0b';
        ctx.fillRect(x, y, barW - 14, barH);
        ctx.fillStyle = '#cbd5e1';
        ctx.font = '11px monospace';
        ctx.fillText(val.toFixed(1) + 'ms', x, y - 4);
      });
    }

    function sendIpc(action, payload) {
      const msg = JSON.stringify({ action, payload, ts: Date.now() });
      document.getElementById('status').textContent = 'IPC -> GPUI: ' + msg;
      if (window.ipc && typeof window.ipc.postMessage === 'function') {
        window.ipc.postMessage(msg);
      }
    }

    document.getElementById('btn-approve').addEventListener('click', () => {
      sendIpc('approve_plan', '用户确认执行 Phase 0 验收清单');
    });

    document.getElementById('btn-metric').addEventListener('click', () => {
      series = series.map(() => +(2.8 + Math.random() * 4.5).toFixed(1));
      drawChart();
      const avg = (series.reduce((a, b) => a + b, 0) / series.length).toFixed(2);
      sendIpc('chart_refreshed', 'avg_frame_ms=' + avg);
    });

    document.getElementById('btn-csp').addEventListener('click', async () => {
      try {
        await fetch('https://example.com/');
        sendIpc('csp_check', 'UNEXPECTED_ALLOW');
      } catch (err) {
        sendIpc('csp_blocked', 'external fetch blocked by strict CSP');
      }
    });

    // Called from GPUI host via evaluate_script for bidirectional confirmation
    window.__mgsHostAck = function(msg) {
      document.getElementById('status').textContent = 'GPUI -> WebView Ack: ' + msg;
    };

    drawChart();
  </script>
</body>
</html>
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_custom_protocol_urls_match_wry_conventions() {
        assert_eq!(
            sandbox_url_for("/index.html", false),
            "mgs-sandbox://localhost/index.html"
        );
        assert_eq!(
            sandbox_url_for("index.html", true),
            "http://mgs-sandbox.localhost/index.html"
        );
    }

    #[test]
    fn protocol_response_serves_demo_health_404_and_blocks_traversal() {
        let index = build_protocol_response("mgs-sandbox://localhost/index.html");
        assert_eq!(index.status, 200);
        assert_eq!(index.content_type, "text/html; charset=utf-8");
        assert!(index.csp.contains("default-src 'none'"));
        assert!(
            std::str::from_utf8(&index.body)
                .unwrap()
                .contains("window.ipc.postMessage")
        );

        let win_root = build_protocol_response("http://mgs-sandbox.localhost/");
        assert_eq!(win_root.status, 200);

        let health = build_protocol_response("mgs-sandbox://localhost/health.json?v=1");
        assert_eq!(health.status, 200);
        assert_eq!(health.content_type, "application/json; charset=utf-8");

        let missing = build_protocol_response("mgs-sandbox://localhost/nope.js");
        assert_eq!(missing.status, 404);

        let traversal = build_protocol_response("mgs-sandbox://localhost/../etc/passwd");
        assert_eq!(traversal.status, 400);
    }

    #[test]
    fn parses_widget_action_ipc_payload() {
        let ev = WidgetActionEvent::parse(
            r#"{"action":"approve_plan","payload":"用户确认执行 Phase 0","ts":123}"#,
        );
        assert_eq!(ev.action, "approve_plan");
        assert_eq!(ev.payload, "用户确认执行 Phase 0");
    }

    #[test]
    fn escapes_js_single_quoted_strings_safely() {
        assert_eq!(
            escape_js_single_quoted("a\\b'c\nd\re\u{2028}f\u{2029}"),
            "a\\\\b\\'c\\nd\\re\\u2028f\\u2029"
        );
    }

    #[test]
    fn slot_tracker_starts_at_zero_and_returns_to_zero() {
        let mut slots = SandboxSlotTracker::new();
        assert_eq!(slots.active_slots(), 0);
        slots.record_mount();
        assert_eq!(slots.active_slots(), 1);
        assert_eq!(slots.total_mounts(), 1);
        slots.record_destroy();
        assert_eq!(slots.active_slots(), 0);
        assert_eq!(slots.total_destroys(), 1);
    }
}
