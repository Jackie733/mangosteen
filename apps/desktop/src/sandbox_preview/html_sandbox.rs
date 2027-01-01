//! Pure-Rust 100% parity port of `src/web/lib/htmlSandbox.ts` plus custom protocol
//! (`mgs-sandbox`) origin/CSP/response builders for native `gpui-webview` (`wry`).

use std::borrow::Cow;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

pub const SANDBOX_SCHEME: &str = "mgs-sandbox";

pub const SANDBOX_HTML_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' mgs-sandbox: http://mgs-sandbox.localhost; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

pub const SANDBOX_OUTER_SHELL_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

/// Strict HTTP response CSP for `mgs-sandbox` custom protocol assets.
/// Allows inline shell bootstrapping and local `mgs-sandbox` origin assets (such as
/// `/vendor/chart.umd.min.js`) while blocking all external network requests, frames,
/// plugins, `<base>`, and form submissions.
pub const SANDBOX_PROTOCOL_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' mgs-sandbox: http://mgs-sandbox.localhost; style-src 'unsafe-inline' mgs-sandbox: http://mgs-sandbox.localhost; img-src data: blob: mgs-sandbox: http://mgs-sandbox.localhost; font-src data: mgs-sandbox: http://mgs-sandbox.localhost; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

pub const SANDBOX_MIN_HEIGHT: u32 = 180;
pub const SANDBOX_MAX_HEIGHT: u32 = 760;
pub const SANDBOX_DEFAULT_HEIGHT: u32 = 380;
pub const MAX_SANDBOX_DRAFT_CHARS: usize = 2_000;
pub const MAX_SANDBOX_ERROR_CHARS: usize = 400;

/// Compact offline Tailwind-compatible utility CSS kit injected into air-gapped HTML prototypes
/// so models can use standard utility classes without relying on external CDNs (`connect-src 'none'`).
pub const SANDBOX_UTILITY_CSS: &str = "\
:root{--mgs-bg:#fff;--mgs-fg:#0f172a;--mgs-muted:#64748b;--mgs-card:#f8fafc;--mgs-border:#e2e8f0;--mgs-accent:#2563eb;}
:root[data-theme=\"dark\"]{--mgs-bg:#0b0f19;--mgs-fg:#e2e8f0;--mgs-muted:#94a3b8;--mgs-card:#111827;--mgs-border:#1f2937;--mgs-accent:#60a5fa;}
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--mgs-bg);color:var(--mgs-fg);line-height:1.5;}
.flex{display:flex}.inline-flex{display:inline-flex}.grid{display:grid}.block{display:block}.hidden{display:none}
.flex-col{flex-direction:column}.flex-wrap{flex-wrap:wrap}.items-center{align-items:center}.items-start{align-items:flex-start}
.justify-between{justify-content:space-between}.justify-center{justify-content:center}.flex-1{flex:1 1 0%}
.grid-cols-1{grid-template-columns:repeat(1,minmax(0,1fr))}.grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}.grid-cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}.grid-cols-4{grid-template-columns:repeat(4,minmax(0,1fr))}
.gap-1{gap:.25rem}.gap-2{gap:.5rem}.gap-3{gap:.75rem}.gap-4{gap:1rem}.gap-6{gap:1.5rem}
.p-2{padding:.5rem}.p-3{padding:.75rem}.p-4{padding:1rem}.p-5{padding:1.25rem}.p-6{padding:1.5rem}.px-2{padding-left:.5rem;padding-right:.5rem}.px-3{padding-left:.75rem;padding-right:.75rem}.px-4{padding-left:1rem;padding-right:1rem}.py-1{padding-top:.25rem;padding-bottom:.25rem}.py-2{padding-top:.5rem;padding-bottom:.5rem}.py-3{padding-top:.75rem;padding-bottom:.75rem}
.m-0{margin:0}.mt-1{margin-top:.25rem}.mt-2{margin-top:.5rem}.mt-3{margin-top:.75rem}.mt-4{margin-top:1rem}.mb-2{margin-bottom:.5rem}.mb-3{margin-bottom:.75rem}.mb-4{margin-bottom:1rem}.mx-auto{margin-left:auto;margin-right:auto}
.w-full{width:100%}.max-w-3xl{max-width:48rem}.max-w-4xl{max-width:56rem}.max-w-5xl{max-width:64rem}.max-w-6xl{max-width:72rem}
.text-xs{font-size:.75rem}.text-sm{font-size:.875rem}.text-base{font-size:1rem}.text-lg{font-size:1.125rem}.text-xl{font-size:1.25rem}.text-2xl{font-size:1.5rem}
.font-medium{font-weight:500}.font-semibold{font-weight:600}.font-bold{font-weight:700}.font-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.text-muted{color:var(--mgs-muted)}.text-slate-500,.text-gray-500{color:var(--mgs-muted)}.text-blue-600{color:var(--mgs-accent)}.text-emerald-600{color:#059669}.text-rose-600{color:#e11d48}.text-amber-600{color:#d97706}
.bg-white,.bg-card{background:var(--mgs-card)}.bg-slate-50,.bg-gray-50{background:var(--mgs-card)}.bg-blue-600{background:#2563eb;color:#fff}.bg-emerald-600{background:#059669;color:#fff}
.border{border:1px solid var(--mgs-border)}.border-b{border-bottom:1px solid var(--mgs-border)}.border-t{border-top:1px solid var(--mgs-border)}
.rounded{border-radius:.25rem}.rounded-md{border-radius:.375rem}.rounded-lg{border-radius:.5rem}.rounded-xl{border-radius:.75rem}.rounded-full{border-radius:9999px}
.shadow-sm{box-shadow:0 1px 2px rgba(0,0,0,.06)}.shadow{box-shadow:0 2px 8px rgba(0,0,0,.08)}.cursor-pointer{cursor:pointer}.overflow-auto{overflow:auto}.truncate{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SandboxTheme {
    Light,
    Dark,
}

impl SandboxTheme {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxViewportPreset {
    Desktop,
    Mobile,
}

impl SandboxViewportPreset {
    pub const fn width_px(self) -> Option<f32> {
        match self {
            Self::Desktop => None,
            Self::Mobile => Some(390.0),
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Desktop => "Desktop",
            Self::Mobile => "Mobile (390px)",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxDisplayMode {
    Inline,
    Inspector,
    Fullscreen,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxViewMode {
    Preview,
    Source,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SandboxVendorNeeds {
    pub needs_chart_js: bool,
    pub needs_mermaid_js: bool,
    pub needs_utility_css: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComposerFillMode {
    Append,
    Replace,
}

/// Authenticated bridge message received from a sandboxed HTML prototype.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SandboxBridgeMessage {
    Resize { height: u32 },
    Error { message: String, line: Option<u32> },
    SuggestDraft { text: String, label: Option<String> },
}

/// High-level widget actions emitted by `SandboxPreviewView` to the desktop host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SandboxWidgetAction {
    Resize {
        height: u32,
    },
    RuntimeError {
        message: String,
        line: Option<u32>,
    },
    FillComposer {
        text: String,
        label: Option<String>,
        mode: ComposerFillMode,
    },
    OpenInInspector,
    ToggleFullscreen(bool),
    CopyHtml {
        code: String,
    },
}

impl SandboxBridgeMessage {
    pub fn into_widget_action(self) -> SandboxWidgetAction {
        match self {
            Self::Resize { height } => SandboxWidgetAction::Resize { height },
            Self::Error { message, line } => SandboxWidgetAction::RuntimeError { message, line },
            Self::SuggestDraft { text, label } => SandboxWidgetAction::FillComposer {
                text,
                label,
                mode: ComposerFillMode::Append,
            },
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SandboxDocOptions<'a> {
    pub token: &'a str,
    pub theme: SandboxTheme,
    pub vendor_chart_js: Option<&'a str>,
    pub vendor_mermaid_js: Option<&'a str>,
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

pub fn create_sandbox_instance_token() -> String {
    Uuid::new_v4().to_string()
}

pub fn is_html_language(lang: &str) -> bool {
    let t = lang.trim();
    t.eq_ignore_ascii_case("html")
        || t.eq_ignore_ascii_case("htm")
        || t.eq_ignore_ascii_case("xhtml")
}

pub fn is_html_file_path(file_path: &str) -> bool {
    let lower = file_path.trim().to_ascii_lowercase();
    lower.ends_with(".html") || lower.ends_with(".htm")
}

/// Detects whether raw HTML uses Chart.js, Mermaid, or Tailwind-style utility classes.
pub fn detect_sandbox_vendor_needs(raw_html: &str) -> SandboxVendorNeeds {
    SandboxVendorNeeds {
        needs_chart_js: detects_chart_js(raw_html),
        needs_mermaid_js: detects_mermaid_js(raw_html),
        needs_utility_css: detects_utility_css(raw_html),
    }
}

fn detects_mermaid_js(raw_html: &str) -> bool {
    let lower = raw_html.to_ascii_lowercase();
    lower.contains("data-mgs-mermaid")
        || lower.contains("mermaid.min.js")
        || lower.contains("mermaid.initialize")
        || lower.contains("mermaid.render")
        || lower.contains("class=\"mermaid\"")
        || lower.contains("class='mermaid'")
}

fn detects_chart_js(raw_html: &str) -> bool {
    let lower = raw_html.to_ascii_lowercase();
    if lower.contains("chart.js")
        || lower.contains("chart.min.js")
        || lower.contains("chart.umd.js")
        || lower.contains("chart.umd.min.js")
    {
        return true;
    }

    // Check `new Chart(` with word boundaries and flexible whitespace
    let bytes = raw_html.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if has_ascii_word_at(raw_html, i, "new") {
            let mut j = i + 3;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > i + 3 && has_ascii_word_at(raw_html, j, "chart") {
                let mut k = j + 5;
                while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k < bytes.len() && bytes[k] == b'(' {
                    return true;
                }
            }
        }
        if has_ascii_word_at(raw_html, i, "chart")
            && bytes.get(i + 5) == Some(&b'.')
            && (has_ascii_word_at(raw_html, i + 6, "register")
                || has_ascii_word_at(raw_html, i + 6, "defaults"))
        {
            return true;
        }
        i += 1;
    }
    false
}

fn detects_utility_css(raw_html: &str) -> bool {
    let lower = raw_html.to_ascii_lowercase();
    if lower.contains("cdn.tailwindcss.com") {
        return true;
    }

    // Scan `class="..."` and `class='...'` attributes for utility class tokens
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if has_ascii_word_at(&lower, i, "class") {
            let mut j = i + 5;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if bytes.get(j) == Some(&b'=') {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if let Some(&quote) = bytes.get(j)
                    && (quote == b'"' || quote == b'\'')
                {
                    let start = j + 1;
                    if let Some(rel_end) = bytes[start..].iter().position(|&b| b == quote) {
                        let attr_val = &lower[start..start + rel_end];
                        if attr_val.split_whitespace().any(is_utility_token) {
                            return true;
                        }
                        i = start + rel_end + 1;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    false
}

fn is_utility_token(tok: &str) -> bool {
    if matches!(
        tok,
        "flex"
            | "grid"
            | "rounded-md"
            | "rounded-lg"
            | "rounded-xl"
            | "bg-white"
            | "bg-slate"
            | "bg-gray"
            | "bg-blue"
            | "bg-emerald"
            | "text-xs"
            | "text-sm"
            | "text-lg"
            | "text-xl"
    ) {
        return true;
    }
    if let Some(rest) = tok.strip_prefix("grid-cols-")
        && rest.bytes().next().is_some_and(|b| b.is_ascii_digit())
    {
        return true;
    }
    if let Some(rest) = tok
        .strip_prefix("gap-")
        .or_else(|| tok.strip_prefix("px-"))
        .or_else(|| tok.strip_prefix("py-"))
        && rest.bytes().next().is_some_and(|b| b.is_ascii_digit())
    {
        return true;
    }
    if let Some(rest) = tok.strip_prefix("bg-")
        && (rest.starts_with("white")
            || rest.starts_with("slate")
            || rest.starts_with("gray")
            || rest.starts_with("blue")
            || rest.starts_with("emerald"))
    {
        return true;
    }
    false
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn has_ascii_word_at(haystack: &str, idx: usize, word_lower: &str) -> bool {
    let bytes = haystack.as_bytes();
    let end = idx + word_lower.len();
    if end > bytes.len() {
        return false;
    }
    if idx > 0 && is_word_byte(bytes[idx - 1]) {
        return false;
    }
    if end < bytes.len() && is_word_byte(bytes[end]) {
        return false;
    }
    bytes[idx..end].eq_ignore_ascii_case(word_lower.as_bytes())
}

fn contains_tag_open(lower: &str, tag: &str) -> bool {
    let needle = format!("<{tag}");
    let bytes = lower.as_bytes();
    let mut start = 0usize;
    while let Some(pos) = lower[start..].find(&needle) {
        let abs = start + pos;
        let after = abs + needle.len();
        if after == bytes.len()
            || matches!(bytes[after], b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')
        {
            return true;
        }
        start = after;
    }
    false
}

fn contains_tag_pair(lower: &str, tag: &str) -> bool {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let bytes = lower.as_bytes();
    let mut start = 0usize;
    while let Some(pos) = lower[start..].find(&open) {
        let abs = start + pos;
        let after = abs + open.len();
        if after < bytes.len()
            && matches!(bytes[after], b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')
            && lower[after..].contains(&close)
        {
            return true;
        }
        start = after;
    }
    false
}

fn contains_any_html_tag(code: &str) -> bool {
    let bytes = code.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<'
            && i + 1 < bytes.len()
            && bytes[i + 1].is_ascii_alphabetic()
            && bytes[i + 1..].contains(&b'>')
        {
            return true;
        }
        i += 1;
    }
    false
}

/// Heuristic deciding whether a fenced `html` block is a complete interactive prototype.
pub fn is_previewable_html_document(code: &str) -> bool {
    let trimmed = code.trim();
    if trimmed.len() < 60 {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("<!doctype html") {
        return true;
    }
    if contains_tag_pair(&lower, "html") || contains_tag_pair(&lower, "body") {
        return true;
    }
    if trimmed.len() >= 160
        && (contains_tag_open(&lower, "style") || contains_tag_open(&lower, "script"))
        && [
            "div", "main", "section", "article", "header", "nav", "form", "canvas", "svg", "table",
            "button", "input",
        ]
        .iter()
        .any(|tag| contains_tag_open(&lower, tag))
    {
        return true;
    }
    false
}

pub fn can_manually_preview_html(code: &str) -> bool {
    let trimmed = code.trim();
    trimmed.len() >= 40 && contains_any_html_tag(trimmed)
}

fn is_control_char(ch: char) -> bool {
    let code = ch as u32;
    (code <= 0x08) || code == 0x0B || code == 0x0C || (0x0E..=0x1F).contains(&code) || code == 0x7F
}

fn strip_control_chars(input: &str) -> String {
    input.chars().filter(|&c| !is_control_char(c)).collect()
}

fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

/// Extracts and sanitizes `<title>...</title>` text (max 80 chars, suffixed with `…`).
pub fn extract_html_document_title(code: &str) -> Option<String> {
    let lower = code.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut search_from = 0usize;
    let open_end = loop {
        let pos = lower[search_from..].find("<title")?;
        let abs = search_from + pos;
        let after = abs + 6;
        if after < bytes.len()
            && matches!(bytes[after], b'>' | b' ' | b'\t' | b'\r' | b'\n')
            && let Some(gt_rel) = lower[after..].find('>')
        {
            break after + gt_rel + 1;
        }
        search_from = after;
    };

    let close_rel = lower[open_end..].find("</title>")?;
    let raw_inner = &code[open_end..open_end + close_rel];
    let stripped = strip_control_chars(&strip_html_tags(raw_inner));
    let collapsed = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }

    let char_count = collapsed.chars().count();
    if char_count > 80 {
        let prefix: String = collapsed.chars().take(79).collect();
        Some(format!("{prefix}…"))
    } else {
        Some(collapsed)
    }
}

/// Strips attacker-supplied `<meta http-equiv="content-security-policy|refresh">`, `<base>`,
/// and external `http(s)://` `<script src>` / `<link href>` directives.
pub fn strip_unsafe_document_directives(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut out = String::with_capacity(html.len());
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] == b'<'
            && let Some(skip_to) = match_unsafe_tag_span(&lower, i)
        {
            i = skip_to;
            continue;
        }
        let ch = html[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn match_unsafe_tag_span(lower: &str, start: usize) -> Option<usize> {
    let rest = &lower[start..];
    let tag_end = find_tag_close(rest)? + start + 1;
    let tag_slice = &lower[start..tag_end];

    if starts_with_tag(tag_slice, "base") {
        return Some(tag_end);
    }

    if starts_with_tag(tag_slice, "meta") {
        if let Some(equiv) = extract_attr_value(tag_slice, "http-equiv") {
            let trimmed = equiv.trim();
            if trimmed == "content-security-policy" || trimmed == "refresh" {
                return Some(tag_end);
            }
        }
        return None;
    }

    if starts_with_tag(tag_slice, "link") {
        if let Some(href) = extract_attr_value(tag_slice, "href") {
            let trimmed = href.trim();
            if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
                return Some(tag_end);
            }
        }
        return None;
    }

    if starts_with_tag(tag_slice, "script") {
        if let Some(src) = extract_attr_value(tag_slice, "src") {
            let trimmed = src.trim();
            if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
                // Consume matching empty or whitespace-only `</script>` if immediately present.
                let after = &lower[tag_end..];
                let ws_len = after.len() - after.trim_start().len();
                let after_ws = &after[ws_len..];
                if let Some(close_end) = after_ws
                    .strip_prefix("</script")
                    .and_then(|s| s.find('>').map(|gt| tag_end + ws_len + 8 + gt + 1))
                {
                    return Some(close_end);
                }
                return Some(tag_end);
            }
        }
        return None;
    }

    None
}

fn starts_with_tag(tag_lower: &str, name: &str) -> bool {
    let prefix = format!("<{name}");
    if !tag_lower.starts_with(&prefix) {
        return false;
    }
    let after = tag_lower.as_bytes().get(prefix.len()).copied();
    matches!(
        after,
        Some(b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n') | None
    )
}

fn find_tag_close(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut quote: Option<u8> = None;
    for (idx, &b) in bytes.iter().enumerate() {
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'>' {
            return Some(idx);
        }
    }
    None
}

fn extract_attr_value<'a>(tag_lower: &'a str, attr_name: &str) -> Option<&'a str> {
    let bytes = tag_lower.as_bytes();
    let mut i = 1usize;
    while i < bytes.len() {
        if has_ascii_word_at(tag_lower, i, attr_name) {
            let mut j = i + attr_name.len();
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if bytes.get(j) == Some(&b'=') {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if let Some(&q) = bytes.get(j)
                    && (q == b'"' || q == b'\'')
                {
                    let start = j + 1;
                    let end = bytes[start..].iter().position(|&b| b == q)? + start;
                    return Some(&tag_lower[start..end]);
                }
                let start = j;
                while j < bytes.len()
                    && !bytes[j].is_ascii_whitespace()
                    && bytes[j] != b'>'
                    && bytes[j] != b'/'
                {
                    j += 1;
                }
                return Some(&tag_lower[start..j]);
            }
        }
        i += 1;
    }
    None
}

/// Escapes an arbitrary string for safe embedding inside a single-quoted JavaScript string literal.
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

/// Serializes a string as a safe JSON/JS string literal that cannot break out of `<script>`.
pub fn serialize_js_string(value: &str) -> String {
    let json = serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string());
    json.replace("</", "<\\/")
        .replace("<!--", "<\\!--")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

fn build_injected_bridge_script_body(token: &str, theme: SandboxTheme) -> String {
    let safe_token = serialize_js_string(token);
    let safe_theme = serialize_js_string(theme.as_str());
    format!(
        r#"(function(){{
var TOKEN={safe_token};
var curTheme={safe_theme};
function post(payload){{try{{window.parent.postMessage(Object.assign({{token:TOKEN}},payload),"*");}}catch(_){{}}}}
try{{window.alert=function(){{}};window.confirm=function(){{return false;}};window.prompt=function(){{return null;}};}}catch(_){{}}
function applyTheme(t){{
  curTheme=t==="dark"?"dark":"light";
  try{{
    document.documentElement.dataset.theme=curTheme;
    document.documentElement.style.colorScheme=curTheme;
    window.dispatchEvent(new CustomEvent("mgs:themechange",{{detail:{{theme:curTheme}}}}));
  }}catch(_){{}}
}}
applyTheme(curTheme);
try{{
  Object.defineProperty(window,"mgs",{{
    value:Object.freeze({{
      get theme(){{return curTheme;}},
      suggestPrompt:function(text,label){{
        if(typeof text!=="string")return;
        var clean=text.trim();
        if(!clean)return;
        post({{type:"mgs:suggest_draft",text:clean.slice(0,{MAX_SANDBOX_DRAFT_CHARS}),label:typeof label==="string"?label.slice(0,120):undefined}});
      }}
    }}),
    configurable:false,
    writable:false
  }});
}}catch(_){{}}
window.addEventListener("message",function(ev){{
  var d=ev&&ev.data;
  if(!d||typeof d!=="object"||d.token!==TOKEN)return;
  if(d.type==="mgs:theme")applyTheme(d.theme);
}});
var errCount=0;
function reportErr(msg,line){{
  if(errCount>=3)return;
  errCount+=1;
  var text=String(msg||"Script error").slice(0,{MAX_SANDBOX_ERROR_CHARS});
  post({{type:"mgs:error",message:text,line:typeof line==="number"&&isFinite(line)&&line>0?Math.floor(line):undefined}});
}}
window.addEventListener("error",function(ev){{
  if(!ev)return;
  reportErr(ev.message||(ev.error&&ev.error.message)||"Runtime error",ev.lineno);
}});
window.addEventListener("unhandledrejection",function(ev){{
  var r=ev&&ev.reason;
  reportErr(r&&r.message?r.message:String(r||"Unhandled promise rejection"));
}});
var lastH=0,timer=null;
function measure(){{
  try{{
    var de=document.documentElement,b=document.body;
    var h=Math.max(de?de.scrollHeight:0,b?b.scrollHeight:0,b?b.offsetHeight:0);
    if(h>0&&Math.abs(h-lastH)>=4){{lastH=h;post({{type:"mgs:resize",height:h}});}}
  }}catch(_){{}}
}}
function scheduleMeasure(){{
  if(timer)return;
  timer=setTimeout(function(){{timer=null;measure();}},120);
}}
window.addEventListener("DOMContentLoaded",function(){{
  measure();
  if(typeof ResizeObserver==="function"){{
    try{{
      var ro=new ResizeObserver(scheduleMeasure);
      if(document.documentElement)ro.observe(document.documentElement);
      if(document.body)ro.observe(document.body);
    }}catch(_){{}}
  }}
}});
window.addEventListener("load",function(){{measure();setTimeout(measure,250);}});
}})();"#
    )
}

/// Wraps raw untrusted HTML so our strict CSP, optional utility CSS, bridge script,
/// and optional Chart.js vendor bundle are installed at byte 0 of `<head>` BEFORE any
/// untrusted HTML bytes are parsed.
pub fn build_sandboxed_html_doc(raw_html: &str, opts: SandboxDocOptions<'_>) -> String {
    let theme_str = opts.theme.as_str();
    let bridge_body = build_injected_bridge_script_body(opts.token, opts.theme);
    let vendor_needs = detect_sandbox_vendor_needs(raw_html);
    let cleaned = strip_unsafe_document_directives(raw_html);

    let utility_css = if vendor_needs.needs_utility_css {
        format!("\n{SANDBOX_UTILITY_CSS}")
    } else {
        String::new()
    };

    let mut head_parts = vec![
        "<meta charset=\"utf-8\">".to_string(),
        format!("<meta http-equiv=\"Content-Security-Policy\" content=\"{SANDBOX_HTML_CSP}\">"),
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">".to_string(),
        format!(
            "<style data-mgs-base=\"1\">:root{{color-scheme:{theme_str};}}*,*::before,*::after{{box-sizing:border-box;}}{utility_css}</style>"
        ),
        format!("<script data-mgs-bridge=\"1\">{bridge_body}</script>"),
    ];

    if let Some(chart_js) = opts
        .vendor_chart_js
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if is_sandbox_vendor_url(chart_js) {
            head_parts.push(format!(
                "<script data-mgs-vendor=\"chartjs\" src=\"{chart_js}\"></script>"
            ));
        } else {
            let escaped_chart = escape_closing_script_tag(chart_js);
            head_parts.push(format!(
                "<script data-mgs-vendor=\"chartjs\">{escaped_chart}</script>"
            ));
        }
    }

    if let Some(mermaid_js) = opts
        .vendor_mermaid_js
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if is_sandbox_vendor_url(mermaid_js) {
            head_parts.push(format!(
                "<script data-mgs-vendor=\"mermaid\" src=\"{mermaid_js}\"></script>"
            ));
        } else {
            let escaped_mermaid = escape_closing_script_tag(mermaid_js);
            head_parts.push(format!(
                "<script data-mgs-vendor=\"mermaid\">{escaped_mermaid}</script>"
            ));
        }
    }

    format!(
        "<!doctype html>\n<html data-theme=\"{theme_str}\">\n<head>\n{}\n</head>\n<body>\n{cleaned}\n</body>\n</html>",
        head_parts.join("\n")
    )
}

fn is_sandbox_vendor_url(value: &str) -> bool {
    (value.starts_with("mgs-sandbox://")
        || value.starts_with("http://mgs-sandbox.localhost/")
        || value.starts_with("/vendor/"))
        && !value.contains(['"', '\'', '<', '>', '\n', '\r'])
}

fn escape_closing_script_tag(src: &str) -> String {
    let lower = src.to_ascii_lowercase();
    let mut out = String::with_capacity(src.len());
    let mut last = 0usize;
    let mut search = 0usize;
    while let Some(pos) = lower[search..].find("</script") {
        let abs = search + pos;
        out.push_str(&src[last..abs]);
        out.push_str("<\\/script");
        last = abs + 8;
        search = last;
    }
    out.push_str(&src[last..]);
    out
}

/// Builds the two-layer sandboxed outer shell document:
/// - Outer shell enforces `SANDBOX_OUTER_SHELL_CSP` (`frame-src 'none'`, `connect-src 'none'`).
/// - Inner `<iframe id="mgs-sandbox-inner" sandbox="allow-scripts" referrerpolicy="no-referrer">`
///   loads the sanitized inner document via `srcdoc`.
/// - Forwards token-authenticated inner messages to BOTH `window.ipc.postMessage(...)` (native
///   `wry` desktop IPC) and `window.parent.postMessage(...)` (when hosted inside a parent frame).
/// - Exposes `window.__mgsSetTheme(theme)` so GPUI can live-sync theme without reloading.
pub fn build_sandboxed_shell_doc(raw_html: &str, opts: SandboxDocOptions<'_>) -> String {
    let inner_doc = build_sandboxed_html_doc(raw_html, opts);
    let safe_token = serialize_js_string(opts.token);
    let safe_inner_doc = serialize_js_string(&inner_doc);

    [
        "<!doctype html>".to_string(),
        "<html>".to_string(),
        "<head>".to_string(),
        "<meta charset=\"utf-8\">".to_string(),
        format!("<meta http-equiv=\"Content-Security-Policy\" content=\"{SANDBOX_OUTER_SHELL_CSP}\">"),
        "<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}iframe{display:block;width:100%;height:100%;border:0;}</style>".to_string(),
        "</head>".to_string(),
        "<body>".to_string(),
        "<iframe id=\"mgs-sandbox-inner\" data-testid=\"html-sandbox-inner-iframe\" sandbox=\"allow-scripts\" referrerpolicy=\"no-referrer\"></iframe>".to_string(),
        "<script>(function(){".to_string(),
        format!("var TOKEN={safe_token};"),
        "var inner=document.getElementById(\"mgs-sandbox-inner\");".to_string(),
        "var pendingTheme=null;".to_string(),
        "function forwardTheme(theme){".to_string(),
        "  var msg={type:\"mgs:theme\",token:TOKEN,theme:theme===\"dark\"?\"dark\":\"light\"};".to_string(),
        "  pendingTheme=msg;".to_string(),
        "  try{if(inner&&inner.contentWindow)inner.contentWindow.postMessage(msg,\"*\");}catch(_){}".to_string(),
        "}".to_string(),
        "window.__mgsSetTheme=forwardTheme;".to_string(),
        "window.addEventListener(\"message\",function(ev){".to_string(),
        "  var d=ev&&ev.data;".to_string(),
        "  if(!d||typeof d!==\"object\"||d.token!==TOKEN)return;".to_string(),
        "  if(window.parent&&window.parent!==window&&ev.source===window.parent){".to_string(),
        "    if(d.type===\"mgs:theme\"){forwardTheme(d.theme);}".to_string(),
        "  }else if(inner&&ev.source===inner.contentWindow){".to_string(),
        "    try{if(window.ipc&&typeof window.ipc.postMessage===\"function\"){window.ipc.postMessage(JSON.stringify(d));}}catch(_){}".to_string(),
        "    try{if(window.parent&&window.parent!==window){window.parent.postMessage(d,\"*\");}}catch(_){}".to_string(),
        "  }".to_string(),
        "});".to_string(),
        "inner.addEventListener(\"load\",function(){".to_string(),
        "  if(pendingTheme){".to_string(),
        "    try{if(inner&&inner.contentWindow)inner.contentWindow.postMessage(pendingTheme,\"*\");}catch(_){}".to_string(),
        "  }".to_string(),
        "});".to_string(),
        format!("inner.srcdoc={safe_inner_doc};"),
        "})();</script>".to_string(),
        "</body>".to_string(),
        "</html>".to_string(),
    ]
    .join("\n")
}

fn sanitize_bridge_string(raw: Option<&Value>, max_chars: usize) -> Option<String> {
    let text = raw?.as_str()?;
    let cleaned = strip_control_chars(text).trim().to_string();
    if cleaned.is_empty() {
        return None;
    }
    if cleaned.chars().count() > max_chars {
        Some(cleaned.chars().take(max_chars).collect())
    } else {
        Some(cleaned)
    }
}

/// Validates and clamps a raw JSON IPC payload from a sandboxed preview against `expected_token`.
pub fn parse_sandbox_bridge_message(
    raw_json: &str,
    expected_token: &str,
) -> Option<SandboxBridgeMessage> {
    let value: Value = serde_json::from_str(raw_json.trim()).ok()?;
    parse_sandbox_bridge_value(&value, expected_token)
}

/// Validates and clamps a parsed JSON [`Value`] from a sandboxed preview against `expected_token`.
pub fn parse_sandbox_bridge_value(
    data: &Value,
    expected_token: &str,
) -> Option<SandboxBridgeMessage> {
    let rec = data.as_object()?;
    let token = rec.get("token")?.as_str()?;
    if token != expected_token {
        return None;
    }

    match rec.get("type")?.as_str()? {
        "mgs:resize" => {
            let h = rec.get("height")?.as_f64()?;
            if !h.is_finite() {
                return None;
            }
            let clamped = (h.ceil() as i64)
                .clamp(i64::from(SANDBOX_MIN_HEIGHT), i64::from(SANDBOX_MAX_HEIGHT))
                as u32;
            Some(SandboxBridgeMessage::Resize { height: clamped })
        }
        "mgs:error" => {
            let message = sanitize_bridge_string(rec.get("message"), MAX_SANDBOX_ERROR_CHARS)?;
            let line = rec
                .get("line")
                .and_then(Value::as_u64)
                .filter(|&n| n > 0 && n <= u64::from(u32::MAX))
                .map(|n| n as u32);
            Some(SandboxBridgeMessage::Error { message, line })
        }
        "mgs:suggest_draft" => {
            let text = sanitize_bridge_string(rec.get("text"), MAX_SANDBOX_DRAFT_CHARS)?;
            let label = sanitize_bridge_string(rec.get("label"), 120);
            Some(SandboxBridgeMessage::SuggestDraft { text, label })
        }
        _ => None,
    }
}

/// Extracts a clean path from `mgs-sandbox://localhost/...`, `http://mgs-sandbox.localhost/...`, or `/...`.
/// Returns `None` on path traversal (`..`) or backslash characters.
pub fn normalize_request_path(uri: &str) -> Option<String> {
    let without_frag = uri.split('#').next().unwrap_or(uri);
    let without_query = without_frag.split('?').next().unwrap_or(without_frag);
    let raw_path = if let Some((_, after_scheme)) = without_query.split_once("://") {
        match after_scheme.find('/') {
            Some(idx) => &after_scheme[idx..],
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxProtocolResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub csp: &'static str,
    pub body: Cow<'static, [u8]>,
}

/// Builds an HTTP custom-protocol response for `mgs-sandbox`:
/// - `/index.html` (or `/`): serves `shell_html` with strict CSP
/// - `/vendor/chart.umd.min.js`: serves optional local Chart.js asset with strict CSP
/// - `/vendor/mermaid.min.js`: serves optional local Mermaid.js asset (or embedded fallback)
/// - `/health.json`: protocol health probe
/// - Any traversal (`..`, `\`) returns `400`; unknown paths return `404`.
pub fn build_protocol_response(
    request_uri: &str,
    shell_html: &str,
    vendor_chart_js: Option<&str>,
) -> SandboxProtocolResponse {
    build_protocol_response_with_vendors(request_uri, shell_html, vendor_chart_js, None)
}

/// Extended protocol response builder supporting both Chart.js and Mermaid.js offline bundles.
pub fn build_protocol_response_with_vendors(
    request_uri: &str,
    shell_html: &str,
    vendor_chart_js: Option<&str>,
    vendor_mermaid_js: Option<&str>,
) -> SandboxProtocolResponse {
    let Some(path) = normalize_request_path(request_uri) else {
        return SandboxProtocolResponse {
            status: 400,
            content_type: "text/plain; charset=utf-8",
            csp: SANDBOX_PROTOCOL_CSP,
            body: Cow::Borrowed(b"400 Bad Request: invalid sandbox path"),
        };
    };

    match path.as_str() {
        "/index.html" => SandboxProtocolResponse {
            status: 200,
            content_type: "text/html; charset=utf-8",
            csp: SANDBOX_PROTOCOL_CSP,
            body: Cow::Owned(shell_html.as_bytes().to_vec()),
        },
        "/vendor/chart.umd.min.js" => {
            if let Some(js) = vendor_chart_js.filter(|s| !s.is_empty()) {
                SandboxProtocolResponse {
                    status: 200,
                    content_type: "application/javascript; charset=utf-8",
                    csp: SANDBOX_PROTOCOL_CSP,
                    body: Cow::Owned(js.as_bytes().to_vec()),
                }
            } else {
                SandboxProtocolResponse {
                    status: 404,
                    content_type: "text/plain; charset=utf-8",
                    csp: SANDBOX_PROTOCOL_CSP,
                    body: Cow::Borrowed(b"404 Not Found: local chart.umd.min.js unavailable"),
                }
            }
        }
        "/vendor/mermaid.min.js" => {
            if let Some(js) = vendor_mermaid_js.filter(|s| !s.is_empty()) {
                SandboxProtocolResponse {
                    status: 200,
                    content_type: "application/javascript; charset=utf-8",
                    csp: SANDBOX_PROTOCOL_CSP,
                    body: Cow::Owned(js.as_bytes().to_vec()),
                }
            } else if !BUNDLED_MERMAID_JS.trim().is_empty() {
                SandboxProtocolResponse {
                    status: 200,
                    content_type: "application/javascript; charset=utf-8",
                    csp: SANDBOX_PROTOCOL_CSP,
                    body: Cow::Borrowed(BUNDLED_MERMAID_JS.as_bytes()),
                }
            } else {
                SandboxProtocolResponse {
                    status: 404,
                    content_type: "text/plain; charset=utf-8",
                    csp: SANDBOX_PROTOCOL_CSP,
                    body: Cow::Borrowed(b"404 Not Found: local mermaid.min.js unavailable"),
                }
            }
        }
        "/health.json" => SandboxProtocolResponse {
            status: 200,
            content_type: "application/json; charset=utf-8",
            csp: SANDBOX_PROTOCOL_CSP,
            body: Cow::Borrowed(br#"{"ok":true,"protocol":"mgs-sandbox","csp":"strict"}"#),
        },
        _ => SandboxProtocolResponse {
            status: 404,
            content_type: "text/plain; charset=utf-8",
            csp: SANDBOX_PROTOCOL_CSP,
            body: Cow::Borrowed(b"404 Not Found in mgs-sandbox"),
        },
    }
}

/// Offline Chart.js bundle embedded directly into `mgs-desktop` so charts always render
/// without network access or external `node_modules`.
const BUNDLED_CHART_JS: &str = include_str!("../../assets/vendor/chart.umd.min.js");

/// Offline Mermaid.js bundle embedded directly into `mgs-desktop` and served via
/// `/vendor/mermaid.min.js` on the `mgs-sandbox` custom protocol so diagrams work offline
/// without inflating `srcdoc` with megabytes of inline JS.
const BUNDLED_MERMAID_JS: &str = include_str!("../../assets/vendor/mermaid.min.js");

fn exe_vendor_search_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        roots.push(dir.to_path_buf());
        if let Some(contents) = dir.parent() {
            roots.push(contents.join("Resources"));
        }
    }
    roots
}

/// Attempts to locate and load a local offline `chart.umd.min.js` bundle, falling back to the
/// binary-embedded copy in `apps/desktop/assets/vendor/chart.umd.min.js`.
pub fn load_local_chart_js(search_roots: &[PathBuf]) -> Option<String> {
    const RELATIVE_CANDIDATES: &[&str] = &[
        "vendor/chart.umd.min.js",
        "assets/vendor/chart.umd.min.js",
        "apps/desktop/assets/vendor/chart.umd.min.js",
        "dist/vendor/chart.umd.min.js",
    ];
    for root in search_roots.iter().chain(exe_vendor_search_roots().iter()) {
        for rel in RELATIVE_CANDIDATES {
            let candidate = root.join(rel);
            if let Ok(content) = std::fs::read_to_string(&candidate)
                && !content.trim().is_empty()
            {
                return Some(content);
            }
        }
    }
    if !BUNDLED_CHART_JS.trim().is_empty() {
        Some(BUNDLED_CHART_JS.to_string())
    } else {
        None
    }
}

/// Attempts to locate and load a local offline `mermaid.min.js` bundle from app bundle resources
/// or workspace asset directories, falling back to the binary-embedded copy in
/// `apps/desktop/assets/vendor/mermaid.min.js`.
pub fn load_local_mermaid_js(search_roots: &[PathBuf]) -> Option<String> {
    const RELATIVE_CANDIDATES: &[&str] = &[
        "vendor/mermaid.min.js",
        "assets/vendor/mermaid.min.js",
        "apps/desktop/assets/vendor/mermaid.min.js",
        "dist/vendor/mermaid.min.js",
    ];
    for root in search_roots.iter().chain(exe_vendor_search_roots().iter()) {
        for rel in RELATIVE_CANDIDATES {
            let candidate = root.join(rel);
            if let Ok(content) = std::fs::read_to_string(&candidate)
                && !content.trim().is_empty()
            {
                return Some(content);
            }
        }
    }
    if !BUNDLED_MERMAID_JS.trim().is_empty() {
        Some(BUNDLED_MERMAID_JS.to_string())
    } else {
        None
    }
}

/// Builds a self-contained HTML preview document for a Mermaid diagram block that renders
/// offline using the injected `mermaid.min.js` bundle and reacts live to theme updates.
pub fn build_mermaid_sandbox_html(mermaid_source: &str) -> String {
    let source_js = serialize_js_string(mermaid_source.trim());
    format!(
        r##"<!doctype html>
<html>
<head>
<title>Mermaid 图表预览</title>
<style>
  html, body {{
    margin: 0;
    padding: 16px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: transparent;
    color: #1f1a24;
  }}
  html[data-theme="dark"] body {{
    color: #f3eff7;
  }}
  #diagram {{
    display: flex;
    justify-content: center;
    align-items: flex-start;
    overflow: auto;
    min-height: 120px;
  }}
  #diagram svg {{
    max-width: 100%;
    height: auto;
  }}
  pre.fallback {{
    padding: 12px;
    border-radius: 8px;
    background: rgba(128,128,128,0.12);
    overflow-x: auto;
    font-size: 12px;
    line-height: 1.5;
  }}
  .err {{
    color: #dc2626;
    font-size: 12px;
    margin-bottom: 8px;
  }}
</style>
</head>
<body data-mgs-mermaid="1">
<div id="err" class="err" style="display:none;"></div>
<div id="diagram"></div>
<script>
(function() {{
  var SOURCE = {source_js};
  var seq = 0;
  function render(theme) {{
    var container = document.getElementById("diagram");
    var errEl = document.getElementById("err");
    if (!window.mermaid || typeof window.mermaid.render !== "function") {{
      errEl.style.display = "block";
      errEl.textContent = "离线 Mermaid 引擎未加载，已回退展示源码。";
      container.innerHTML = "";
      var pre = document.createElement("pre");
      pre.className = "fallback";
      pre.textContent = SOURCE;
      container.appendChild(pre);
      return;
    }}
    errEl.style.display = "none";
    window.mermaid.initialize({{
      startOnLoad: false,
      securityLevel: "strict",
      theme: theme === "dark" ? "dark" : "default",
    }});
    var id = "mgs-mermaid-" + (++seq);
    Promise.resolve(window.mermaid.render(id, SOURCE)).then(function(res) {{
      container.innerHTML = (res && res.svg) ? res.svg : "";
    }}).catch(function(e) {{
      errEl.style.display = "block";
      errEl.textContent = "Mermaid 渲染失败: " + (e && e.message ? e.message : String(e));
      container.innerHTML = "";
      var pre = document.createElement("pre");
      pre.className = "fallback";
      pre.textContent = SOURCE;
      container.appendChild(pre);
    }});
  }}
  var initialTheme = document.documentElement.getAttribute("data-theme") || "light";
  render(initialTheme);
  window.addEventListener("message", function(ev) {{
    var d = ev && ev.data;
    if (d && d.type === "mgs:theme" && (d.theme === "dark" || d.theme === "light")) {{
      render(d.theme);
    }}
  }});
}})();
</script>
</body>
</html>"##
    )
}
