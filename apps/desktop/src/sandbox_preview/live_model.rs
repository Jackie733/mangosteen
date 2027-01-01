//! Pure-Rust state machine, URL normalization, IPC bridge script generator, and prompt
//! formatters for the Live Dev Server Preview (`LivePreviewView`).
//!
//! 100% headless-testable under `cargo test -p mgs-desktop --no-default-features`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::sandbox_preview::html_sandbox::escape_js_single_quoted;
use crate::state::TaskPreviewStatusSummary;

pub const MAX_LIVE_CONSOLE_ENTRIES: usize = 100;
pub const MAX_LIVE_IPC_TEXT_CHARS: usize = 1200;

/// Responsive viewport preset for the embedded live Dev Server browser.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LiveViewportPreset {
    #[default]
    Desktop,
    Tablet,
    Mobile,
}

impl LiveViewportPreset {
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Desktop => "桌面",
            Self::Tablet => "平板 768",
            Self::Mobile => "手机 390",
        }
    }

    /// Fixed width in logical pixels, or `None` for responsive full width.
    #[must_use]
    pub const fn width_px(self) -> Option<f32> {
        match self {
            Self::Desktop => None,
            Self::Tablet => Some(768.0),
            Self::Mobile => Some(390.0),
        }
    }
}

/// Zoom presets supported by `gpui-webview::WebView::set_zoom`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LiveZoomPreset {
    Zoom75,
    #[default]
    Zoom100,
    Zoom125,
}

impl LiveZoomPreset {
    #[must_use]
    pub const fn factor(self) -> f64 {
        match self {
            Self::Zoom75 => 0.75,
            Self::Zoom100 => 1.0,
            Self::Zoom125 => 1.25,
        }
    }

    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Zoom75 => "75%",
            Self::Zoom100 => "100%",
            Self::Zoom125 => "125%",
        }
    }

    #[must_use]
    pub const fn next(self) -> Self {
        match self {
            Self::Zoom75 => Self::Zoom100,
            Self::Zoom100 => Self::Zoom125,
            Self::Zoom125 => Self::Zoom75,
        }
    }
}

/// Bottom collapsible diagnostics drawer tab inside `LivePreviewView`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum LiveDrawerTab {
    #[default]
    ServerLogs,
    Console,
}

/// Runtime diagnostic severity captured from the embedded page via IPC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LiveConsoleLevel {
    Error,
    Warn,
    Network,
}

impl LiveConsoleLevel {
    #[must_use]
    pub const fn badge_label(self) -> &'static str {
        match self {
            Self::Error => "错误",
            Self::Warn => "警告",
            Self::Network => "网络",
        }
    }
}

/// Single runtime error / warning / failed network entry captured from the live page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveConsoleEntry {
    pub id: u64,
    pub level: LiveConsoleLevel,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_url: Option<String>,
}

/// Structured DOM element captured via the in-page Visual Element Picker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePickedElement {
    pub selector: String,
    pub tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_attr: Option<String>,
    #[serde(default)]
    pub classes: Vec<String>,
    #[serde(default)]
    pub text_excerpt: String,
    pub rect_w: u32,
    pub rect_h: u32,
    #[serde(default)]
    pub styles_summary: String,
    #[serde(default)]
    pub page_url: String,
    pub viewport_width: u32,
}

/// Verified IPC event emitted by the injected live preview bridge script.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LivePreviewIpcEvent {
    Location {
        url: String,
        title: Option<String>,
    },
    Console {
        level: LiveConsoleLevel,
        message: String,
        source: Option<String>,
        stack: Option<String>,
        page_url: Option<String>,
    },
    ElementPicked(LivePickedElement),
    PickerCancelled,
}

/// Pure-Rust viewmodel backing `LivePreviewView`.
#[derive(Debug, Clone, Default)]
pub struct LivePreviewModel {
    pub status: TaskPreviewStatusSummary,
    pub current_url: String,
    pub page_title: Option<String>,
    pub viewport: LiveViewportPreset,
    pub zoom: LiveZoomPreset,
    pub picker_active: bool,
    pub drawer_open: bool,
    pub drawer_tab: LiveDrawerTab,
    pub log_filter: String,
    pub console_entries: Vec<LiveConsoleEntry>,
    pub next_console_id: u64,
    pub busy: bool,
    pub action_error: Option<String>,
    pub status_notice: Option<String>,
}

impl LivePreviewModel {
    pub fn apply_status(&mut self, next: TaskPreviewStatusSummary) {
        let became_running = next.state == "running" && self.status.state != "running";
        let url_changed = next.url.as_deref() != self.status.url.as_deref();
        if next.state == "failed" {
            self.drawer_open = true;
            self.drawer_tab = LiveDrawerTab::ServerLogs;
        }
        if (became_running || url_changed || self.current_url.is_empty())
            && let Some(ref url) = next.url
        {
            self.current_url = url.clone();
        }
        if next.state != "running" {
            self.picker_active = false;
        }
        self.status = next;
    }

    pub fn push_console_entry(
        &mut self,
        level: LiveConsoleLevel,
        message: String,
        source: Option<String>,
        stack: Option<String>,
        page_url: Option<String>,
    ) {
        self.next_console_id = self.next_console_id.wrapping_add(1);
        let id = self.next_console_id;
        if self.console_entries.len() >= MAX_LIVE_CONSOLE_ENTRIES {
            self.console_entries.remove(0);
        }
        self.console_entries.push(LiveConsoleEntry {
            id,
            level,
            message,
            source,
            stack,
            page_url,
        });
    }

    pub fn clear_console(&mut self) {
        self.console_entries.clear();
    }

    #[must_use]
    pub fn error_count(&self) -> usize {
        self.console_entries
            .iter()
            .filter(|e| matches!(e.level, LiveConsoleLevel::Error | LiveConsoleLevel::Network))
            .count()
    }

    #[must_use]
    pub fn is_running(&self) -> bool {
        self.status.state == "running" && self.status.url.is_some()
    }

    #[must_use]
    pub fn is_starting(&self) -> bool {
        self.status.state == "starting"
    }

    #[must_use]
    pub fn filtered_log_lines(&self) -> Vec<&str> {
        let Some(raw) = self.status.log_tail.as_deref() else {
            return Vec::new();
        };
        let q = self.log_filter.trim().to_ascii_lowercase();
        raw.lines()
            .filter(|line| q.is_empty() || line.to_ascii_lowercase().contains(&q))
            .collect()
    }

    pub fn reset_for_task_switch(&mut self) {
        self.status = TaskPreviewStatusSummary::default();
        self.current_url.clear();
        self.page_title = None;
        self.picker_active = false;
        self.console_entries.clear();
        self.action_error = None;
        self.status_notice = None;
        self.busy = false;
    }
}

fn clamp_chars(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars).collect();
    out.push('…');
    out
}

/// Resolves user input from the preview URL bar against the active Dev Server base URL.
///
/// Accepts relative paths (`/dashboard`, `settings?tab=1`) as well as explicit `http://`/`https://`
/// URLs. Rejects unsafe schemes (`javascript:`, `file:`, `data:`).
pub fn normalize_preview_navigation_url(base_url: &str, raw_input: &str) -> Result<String, String> {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() {
        return Err("请输入要访问的预览路径或 URL".to_string());
    }
    if trimmed.contains("://") || trimmed.contains(':') && !trimmed.starts_with('/') {
        let parsed = url::Url::parse(trimmed).map_err(|_| "无效的 URL 格式".to_string())?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("仅支持 http:// 或 https:// 预览地址".to_string());
        }
        return Ok(parsed.to_string());
    }
    let base = url::Url::parse(base_url.trim())
        .map_err(|_| "当前开发服务尚未就绪，缺少基准预览地址".to_string())?;
    let rel = if trimmed.starts_with('/') || trimmed.starts_with('?') || trimmed.starts_with('#') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    };
    base.join(&rel)
        .map(|u| u.to_string())
        .map_err(|_| "无法解析相对预览路径".to_string())
}

/// Formats a picked DOM element into `(chip_label, structured_markdown_detail)`.
#[must_use]
pub fn format_picked_element_chip(el: &LivePickedElement) -> (String, String) {
    let short_sel = clamp_chars(
        if el.selector.is_empty() {
            el.tag.as_str()
        } else {
            el.selector.as_str()
        },
        42,
    );
    let label = if el.text_excerpt.trim().is_empty() {
        short_sel
    } else {
        format!("{} · \"{}\"", short_sel, clamp_chars(&el.text_excerpt, 20))
    };

    let mut detail = String::new();
    detail.push_str(&format!("- Selector: `{}`\n", el.selector));
    detail.push_str(&format!("- Tag: `<{}>`", el.tag));
    if let Some(id) = el.id_attr.as_deref().filter(|s| !s.is_empty()) {
        detail.push_str(&format!(" · `#{id}`"));
    }
    if !el.classes.is_empty() {
        detail.push_str(&format!(" · `.{}`", el.classes.join(".")));
    }
    detail.push('\n');
    if !el.text_excerpt.trim().is_empty() {
        detail.push_str(&format!("- Text: \"{}\"\n", el.text_excerpt.trim()));
    }
    detail.push_str(&format!(
        "- Box: `{}×{} px` (viewport `{}px`)\n",
        el.rect_w, el.rect_h, el.viewport_width
    ));
    if !el.styles_summary.trim().is_empty() {
        detail.push_str(&format!("- Computed: `{}`\n", el.styles_summary.trim()));
    }
    (label, detail.trim_end().to_string())
}

/// Formats captured browser console/network errors into `(chip_label, structured_markdown_detail)`.
#[must_use]
pub fn format_console_errors_chip(entries: &[LiveConsoleEntry]) -> (String, String) {
    let errors: Vec<&LiveConsoleEntry> = entries
        .iter()
        .filter(|e| matches!(e.level, LiveConsoleLevel::Error | LiveConsoleLevel::Network))
        .collect();
    let target = if errors.is_empty() {
        entries.iter().collect::<Vec<_>>()
    } else {
        errors
    };
    let count = target.len();
    let first_msg = target
        .last()
        .map(|e| clamp_chars(&e.message, 36))
        .unwrap_or_else(|| "运行时报错".to_string());
    let label = if count <= 1 {
        first_msg
    } else {
        format!("{count} 条页面报错 · {first_msg}")
    };

    let mut detail = String::new();
    for entry in target.iter().rev().take(8).rev() {
        detail.push_str(&format!(
            "- [{}] {}",
            entry.level.badge_label(),
            entry.message.trim()
        ));
        if let Some(src) = entry.source.as_deref().filter(|s| !s.is_empty()) {
            detail.push_str(&format!(" ({src})"));
        }
        detail.push('\n');
        if let Some(stack) = entry.stack.as_deref().filter(|s| !s.trim().is_empty()) {
            let trimmed_stack = clamp_chars(stack, 360);
            detail.push_str(&format!("  ```\n  {trimmed_stack}\n  ```\n"));
        }
    }
    (label, detail.trim_end().to_string())
}

/// Formats a Dev Server failure / log tail excerpt into `(chip_label, structured_markdown_detail)`.
#[must_use]
pub fn format_server_log_error_chip(
    command: &str,
    error: Option<&str>,
    log_tail: &str,
) -> (String, String) {
    let label = error
        .map(|e| clamp_chars(e, 42))
        .unwrap_or_else(|| format!("Dev Server 日志 ({})", clamp_chars(command, 24)));
    let tail_lines: Vec<&str> = log_tail.lines().rev().take(40).collect();
    let excerpt: String = tail_lines.into_iter().rev().collect::<Vec<_>>().join("\n");
    let mut detail = String::new();
    if !command.trim().is_empty() {
        detail.push_str(&format!("- Command: `{}`\n", command.trim()));
    }
    if let Some(err) = error.filter(|s| !s.trim().is_empty()) {
        detail.push_str(&format!("- Error: {}\n", err.trim()));
    }
    if !excerpt.trim().is_empty() {
        detail.push_str("```text\n");
        detail.push_str(&clamp_chars(&excerpt, 2400));
        detail.push_str("\n```");
    }
    (label, detail.trim_end().to_string())
}

/// Parses and token-verifies a raw JSON IPC payload emitted by the injected live preview script.
#[must_use]
pub fn parse_live_preview_ipc(raw: &str, expected_token: &str) -> Option<LivePreviewIpcEvent> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let obj = val.as_object()?;
    let token = obj.get("token").and_then(Value::as_str)?;
    if token != expected_token {
        return None;
    }
    let kind = obj.get("type").and_then(Value::as_str)?;
    match kind {
        "location" => {
            let url = obj.get("url").and_then(Value::as_str)?.trim().to_string();
            if !(url.starts_with("http://") || url.starts_with("https://")) {
                return None;
            }
            let title = obj
                .get("title")
                .and_then(Value::as_str)
                .map(|s| clamp_chars(s, 120))
                .filter(|s| !s.is_empty());
            Some(LivePreviewIpcEvent::Location { url, title })
        }
        "console" => {
            let level = match obj.get("level").and_then(Value::as_str)? {
                "error" => LiveConsoleLevel::Error,
                "warn" => LiveConsoleLevel::Warn,
                "network" => LiveConsoleLevel::Network,
                _ => return None,
            };
            let message = obj
                .get("message")
                .and_then(Value::as_str)
                .map(|s| clamp_chars(s, MAX_LIVE_IPC_TEXT_CHARS))
                .filter(|s| !s.is_empty())?;
            let source = obj
                .get("source")
                .and_then(Value::as_str)
                .map(|s| clamp_chars(s, 200))
                .filter(|s| !s.is_empty());
            let stack = obj
                .get("stack")
                .and_then(Value::as_str)
                .map(|s| clamp_chars(s, MAX_LIVE_IPC_TEXT_CHARS))
                .filter(|s| !s.is_empty());
            let page_url = obj
                .get("url")
                .and_then(Value::as_str)
                .map(|s| clamp_chars(s, 300))
                .filter(|s| !s.is_empty());
            Some(LivePreviewIpcEvent::Console {
                level,
                message,
                source,
                stack,
                page_url,
            })
        }
        "element_picked" => {
            let selector = obj
                .get("selector")
                .and_then(Value::as_str)
                .map(|s| clamp_chars(s, 240))
                .filter(|s| !s.is_empty())?;
            let tag = obj
                .get("tag")
                .and_then(Value::as_str)
                .unwrap_or("element")
                .to_ascii_lowercase();
            let id_attr = obj
                .get("id")
                .and_then(Value::as_str)
                .map(|s| clamp_chars(s, 80))
                .filter(|s| !s.is_empty());
            let classes = obj
                .get("classes")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(|s| clamp_chars(s, 60))
                        .filter(|s| !s.is_empty())
                        .take(8)
                        .collect()
                })
                .unwrap_or_default();
            let text_excerpt = obj
                .get("text")
                .and_then(Value::as_str)
                .map(|s| clamp_chars(s, 140))
                .unwrap_or_default();
            let rect_w = obj
                .get("width")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(0);
            let rect_h = obj
                .get("height")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(0);
            let styles_summary = obj
                .get("styles")
                .and_then(Value::as_str)
                .map(|s| clamp_chars(s, 300))
                .unwrap_or_default();
            let page_url = obj
                .get("url")
                .and_then(Value::as_str)
                .map(|s| clamp_chars(s, 300))
                .unwrap_or_default();
            let viewport_width = obj
                .get("viewportWidth")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(0);
            Some(LivePreviewIpcEvent::ElementPicked(LivePickedElement {
                selector,
                tag,
                id_attr,
                classes,
                text_excerpt,
                rect_w,
                rect_h,
                styles_summary,
                page_url,
                viewport_width,
            }))
        }
        "picker_cancelled" => Some(LivePreviewIpcEvent::PickerCancelled),
        _ => None,
    }
}

/// Builds the lightweight nonce-authenticated initialization script injected into the Live Dev
/// Server `wry::WebView` to stream SPA location updates, runtime console/network errors, and
/// Plum-highlighted Visual Element Picker selections back to Mangosteen Desktop.
#[must_use]
pub fn build_live_preview_init_script(token: &str) -> String {
    let safe_token = escape_js_single_quoted(token);
    format!(
        r#"(function() {{
  if (window !== window.top || window.__mgsLiveBridgeInstalled) return;
  window.__mgsLiveBridgeInstalled = true;
  var TOKEN = '{safe_token}';
  function post(payload) {{
    try {{
      if (window.ipc && typeof window.ipc.postMessage === 'function') {{
        payload.token = TOKEN;
        window.ipc.postMessage(JSON.stringify(payload));
      }}
    }} catch (_e) {{}}
  }}
  function formatArgs(args) {{
    var out = [];
    for (var i = 0; i < args.length; i++) {{
      var v = args[i];
      if (v instanceof Error) {{
        out.push(v.message || String(v));
      }} else if (typeof v === 'string') {{
        out.push(v);
      }} else {{
        try {{ out.push(JSON.stringify(v)); }} catch (_e) {{ out.push(String(v)); }}
      }}
    }}
    return out.join(' ').slice(0, 1000);
  }}
  var origErr = console.error;
  console.error = function() {{
    try {{
      post({{ type: 'console', level: 'error', message: formatArgs(arguments), url: location.href }});
    }} catch (_e) {{}}
    return origErr.apply(console, arguments);
  }};
  var origWarn = console.warn;
  console.warn = function() {{
    try {{
      post({{ type: 'console', level: 'warn', message: formatArgs(arguments), url: location.href }});
    }} catch (_e) {{}}
    return origWarn.apply(console, arguments);
  }};
  window.addEventListener('error', function(ev) {{
    try {{
      var src = ev.filename ? (ev.filename + ':' + (ev.lineno || 0)) : '';
      var stack = ev.error && ev.error.stack ? String(ev.error.stack).slice(0, 1000) : '';
      post({{ type: 'console', level: 'error', message: String(ev.message || 'Script error'), source: src, stack: stack, url: location.href }});
    }} catch (_e) {{}}
  }});
  window.addEventListener('unhandledrejection', function(ev) {{
    try {{
      var r = ev.reason;
      var msg = (r && r.message) ? String(r.message) : String(r || 'Unhandled promise rejection');
      var stack = (r && r.stack) ? String(r.stack).slice(0, 1000) : '';
      post({{ type: 'console', level: 'error', message: 'UnhandledRejection: ' + msg, stack: stack, url: location.href }});
    }} catch (_e) {{}}
  }});
  if (typeof window.fetch === 'function') {{
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {{
      var reqUrl = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      var method = (init && init.method) || (input && input.method) || 'GET';
      return origFetch(input, init).then(function(res) {{
        if (!res.ok && res.status >= 400) {{
          post({{ type: 'console', level: 'network', message: 'HTTP ' + res.status + ' ' + method + ' ' + reqUrl, url: location.href }});
        }}
        return res;
      }}, function(err) {{
        post({{ type: 'console', level: 'network', message: 'NetworkError ' + method + ' ' + reqUrl + ': ' + (err && err.message ? err.message : String(err)), url: location.href }});
        throw err;
      }});
    }};
  }}
  function reportLoc() {{
    post({{ type: 'location', url: location.href, title: document.title || '' }});
  }}
  var origPush = history.pushState;
  history.pushState = function() {{ var r = origPush.apply(history, arguments); reportLoc(); return r; }};
  var origReplace = history.replaceState;
  history.replaceState = function() {{ var r = origReplace.apply(history, arguments); reportLoc(); return r; }};
  window.addEventListener('popstate', reportLoc);
  window.addEventListener('hashchange', reportLoc);
  window.addEventListener('DOMContentLoaded', reportLoc);
  setTimeout(reportLoc, 60);

  // Visual Element Picker (Plum highlight overlay)
  var pickerOn = false;
  var overlay = null;
  var labelEl = null;
  function ensureOverlay() {{
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.id = '__mgs_picker_overlay__';
    overlay.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #6c3082;background:rgba(108,48,130,0.12);border-radius:4px;box-sizing:border-box;display:none;transition:all 40ms ease-out;';
    labelEl = document.createElement('div');
    labelEl.style.cssText = 'position:absolute;left:0;top:-22px;background:#6c3082;color:#fff;font:600 11px/16px ui-monospace,SFMono-Regular,Menlo,monospace;padding:2px 6px;border-radius:4px;white-space:nowrap;max-width:320px;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 8px rgba(0,0,0,0.22);';
    overlay.appendChild(labelEl);
    (document.documentElement || document.body).appendChild(overlay);
  }}
  function buildSelector(el) {{
    var parts = [];
    var cur = el;
    for (var depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {{
      var seg = cur.tagName.toLowerCase();
      if (cur.id) {{
        seg += '#' + cur.id;
        parts.unshift(seg);
        break;
      }}
      if (cur.classList && cur.classList.length) {{
        var cls = [];
        for (var i = 0; i < Math.min(cur.classList.length, 2); i++) {{
          cls.push(cur.classList[i]);
        }}
        if (cls.length) seg += '.' + cls.join('.');
      }}
      parts.unshift(seg);
      cur = cur.parentElement;
    }}
    return parts.join(' > ');
  }}
  function onMove(ev) {{
    if (!pickerOn) return;
    var el = document.elementFromPoint(ev.clientX, ev.clientY);
    if (!el || el === overlay || (overlay && overlay.contains(el))) return;
    ensureOverlay();
    var rect = el.getBoundingClientRect();
    overlay.style.display = 'block';
    overlay.style.left = rect.left + 'px';
    overlay.style.top = rect.top + 'px';
    overlay.style.width = rect.width + 'px';
    overlay.style.height = rect.height + 'px';
    labelEl.style.top = rect.top < 26 ? (rect.height + 4) + 'px' : '-22px';
    labelEl.textContent = buildSelector(el) + ' · ' + Math.round(rect.width) + '×' + Math.round(rect.height);
  }}
  function onClick(ev) {{
    if (!pickerOn) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
    var el = document.elementFromPoint(ev.clientX, ev.clientY);
    window.__mgsSetPickerActive(false);
    if (!el || el === overlay) return;
    var rect = el.getBoundingClientRect();
    var cs = window.getComputedStyle(el);
    var styles = [
      'display:' + cs.display,
      'font:' + cs.fontSize + '/' + cs.lineHeight,
      'color:' + cs.color,
      'bg:' + cs.backgroundColor,
      'padding:' + cs.padding,
      'radius:' + cs.borderRadius
    ].join('; ');
    var classes = el.classList ? Array.prototype.slice.call(el.classList, 0, 8) : [];
    var text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    post({{
      type: 'element_picked',
      selector: buildSelector(el),
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      classes: classes,
      text: text,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      styles: styles,
      url: location.href,
      viewportWidth: window.innerWidth
    }});
  }}
  function onKey(ev) {{
    if (pickerOn && ev.key === 'Escape') {{
      ev.preventDefault();
      window.__mgsSetPickerActive(false);
      post({{ type: 'picker_cancelled' }});
    }}
  }}
  window.__mgsSetPickerActive = function(active) {{
    pickerOn = !!active;
    if (pickerOn) {{
      ensureOverlay();
      document.addEventListener('mousemove', onMove, true);
      document.addEventListener('click', onClick, true);
      document.addEventListener('keydown', onKey, true);
      if (document.documentElement) document.documentElement.style.cursor = 'crosshair';
    }} else {{
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      if (overlay) overlay.style.display = 'none';
      if (document.documentElement) document.documentElement.style.cursor = '';
    }}
  }};
}})();"#
    )
}
