//! Controlled multimodal media ingestion after agent runs: trusted root containment,
//! pre-run image snapshotting, protocol-captured & Markdown-referenced raster image
//! archival into task `attachments/`, general scratch mirroring, and safe Markdown
//! rewriting to `mgs-attachment://<attId>` while skipping fenced/indented/inline code.
//!
//! Mirrors `src/hub/media_ingest.ts`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::registry::canonicalize_clean;
use base64::Engine as _;
use mgs_core::attachments::{
    attachment_extension, detect_raster_image_format, normalize_attachment_name,
};
use mgs_core::engine::{GeneratedAttachmentInput, ingest_task_generated_attachments};
use mgs_core::fs::{AtomicWriteOptions, atomic_write_buffer, canonical_root, resolve_safe_path};
use mgs_protocol::{
    AttachmentMeta, HarnessId, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_ITEM, MangosteenResult,
};
use regex::Regex;
use sha2::{Digest, Sha256};

pub const MGS_ATTACHMENT_SCHEME: &str = "mgs-attachment://";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CapturedMediaOrigin {
    CodexImageGen,
    AcpContent,
    MarkdownRef,
    TrustedDirScan,
}

#[derive(Debug, Clone)]
pub struct CapturedGeneratedMedia {
    pub saved_path: Option<String>,
    pub base64_data: Option<String>,
    pub mime_type: Option<String>,
    pub file_name: Option<String>,
    pub caption: Option<String>,
    pub origin: CapturedMediaOrigin,
}

#[derive(Debug, Clone, Default)]
pub struct TrustedMediaPathOverrides {
    pub codex_home: Option<PathBuf>,
    pub agy_brain_base: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ImageFileStamp {
    pub size: u64,
    pub mtime_ms: f64,
}

#[derive(Debug, Clone, Default)]
pub struct PreRunImageSnapshot {
    pub files: HashMap<PathBuf, ImageFileStamp>,
}

const RASTER_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp"];

const SKIP_SCAN_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "__pycache__",
    ".venv",
    ".cache",
    ".mangosteen",
    ".system_generated",
    ".user_uploaded",
];
const MAX_SCAN_FILES: usize = 1000;

static SAFE_SESSION_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$").unwrap());

static DATA_URI_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^data:image/[a-z0-9.+-]+;base64,").unwrap());

static EXTERNAL_SCHEME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:https?:|data:|blob:|javascript:|mailto:|mgs-attachment:|#)").unwrap()
});

static WIN_DRIVE_LEADING_SLASH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/[a-zA-Z]:[/\\]").unwrap());

fn canonical_if_exists(dir_path: &Path) -> Option<PathBuf> {
    if dir_path.as_os_str().is_empty() || !dir_path.exists() {
        return None;
    }
    let st = fs::symlink_metadata(dir_path).ok()?;
    if st.file_type().is_symlink() || !st.is_dir() {
        return None;
    }
    canonical_root(dir_path).ok()
}

pub fn resolve_codex_generated_images_dir(
    session_id: Option<&str>,
    overrides: Option<&TrustedMediaPathOverrides>,
) -> Option<PathBuf> {
    let sid = session_id?;
    if !SAFE_SESSION_ID_RE.is_match(sid) {
        return None;
    }
    let codex_home = overrides
        .and_then(|o| o.codex_home.clone())
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(|| {
            std::env::var("CODEX_HOME")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join(".codex")
        });
    Some(codex_home.join("generated_images").join(sid))
}

pub fn resolve_agy_brain_dir(
    session_id: Option<&str>,
    overrides: Option<&TrustedMediaPathOverrides>,
) -> Option<PathBuf> {
    let sid = session_id?;
    if !SAFE_SESSION_ID_RE.is_match(sid) {
        return None;
    }
    let brain_base = overrides
        .and_then(|o| o.agy_brain_base.clone())
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join(".gemini")
                .join("antigravity-cli")
                .join("brain")
        });
    Some(brain_base.join(sid))
}

#[derive(Debug, Clone)]
pub struct TrustedMediaRoots {
    pub all_roots: Vec<PathBuf>,
    pub session_output_roots: Vec<PathBuf>,
    pub canonical_code_root: Option<PathBuf>,
}

pub fn resolve_trusted_media_roots(
    harness: HarnessId,
    code_root: &Path,
    session_id: Option<&str>,
    overrides: Option<&TrustedMediaPathOverrides>,
) -> TrustedMediaRoots {
    let canonical_code_root = canonical_if_exists(code_root);
    let mut session_output_roots = Vec::new();

    if harness == HarnessId::Codex {
        if let Some(dir) = resolve_codex_generated_images_dir(session_id, overrides)
            && let Some(canon) = canonical_if_exists(&dir)
        {
            session_output_roots.push(canon);
        }
    } else if harness == HarnessId::Agy
        && let Some(dir) = resolve_agy_brain_dir(session_id, overrides)
        && let Some(canon) = canonical_if_exists(&dir)
    {
        session_output_roots.push(canon);
    }

    let mut all_roots = Vec::new();
    let mut seen = HashSet::new();
    if let Some(ref cr) = canonical_code_root
        && seen.insert(cr.clone())
    {
        all_roots.push(cr.clone());
    }
    for r in &session_output_roots {
        if seen.insert(r.clone()) {
            all_roots.push(r.clone());
        }
    }

    TrustedMediaRoots {
        all_roots,
        session_output_roots,
        canonical_code_root,
    }
}

fn is_contained_in_any_root(real_file: &Path, roots: &[PathBuf]) -> bool {
    roots
        .iter()
        .any(|root| real_file != root && real_file.starts_with(root))
}

fn metadata_mtime_ms(st: &fs::Metadata) -> f64 {
    st.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

#[derive(Debug, Clone)]
struct WalkedImage {
    real_path: PathBuf,
    size: u64,
    mtime_ms: f64,
}

fn walk_raster_images(root_dir: &Path, max_depth: usize) -> Vec<WalkedImage> {
    let Some(canon_root) = canonical_if_exists(root_dir) else {
        return Vec::new();
    };
    let mut results = Vec::new();

    fn walk(
        dir: &Path,
        canon_root: &Path,
        depth: usize,
        max_depth: usize,
        results: &mut Vec<WalkedImage>,
    ) {
        if depth > max_depth || results.len() >= MAX_SCAN_FILES {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            if results.len() >= MAX_SCAN_FILES {
                return;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let abs = entry.path();
            if ft.is_dir() {
                if SKIP_SCAN_DIRS.contains(&name.as_str()) || name.starts_with('.') {
                    continue;
                }
                walk(&abs, canon_root, depth + 1, max_depth, results);
            } else if ft.is_file() {
                let ext = attachment_extension(&name);
                if !RASTER_EXTS.contains(&ext.as_str()) {
                    continue;
                }
                let Ok(st) = fs::symlink_metadata(&abs) else {
                    continue;
                };
                if st.file_type().is_symlink()
                    || !st.is_file()
                    || st.len() == 0
                    || st.len() as usize > MAX_ATTACHMENT_BYTES
                {
                    continue;
                }
                let Ok(real) = canonicalize_clean(&abs) else {
                    continue;
                };
                if real == canon_root || !real.starts_with(canon_root) {
                    continue;
                }
                results.push(WalkedImage {
                    real_path: real,
                    size: st.len(),
                    mtime_ms: metadata_mtime_ms(&st),
                });
            }
        }
    }

    walk(&canon_root, &canon_root, 0, max_depth, &mut results);
    results
}

/// Captures a pre-run snapshot of existing raster images in trusted output directories.
pub fn snapshot_trusted_run_images(
    harness: HarnessId,
    code_root: &Path,
    is_general: bool,
    existing_session_id: Option<&str>,
    overrides: Option<&TrustedMediaPathOverrides>,
) -> PreRunImageSnapshot {
    let mut files = HashMap::new();
    let roots = resolve_trusted_media_roots(harness, code_root, existing_session_id, overrides);
    let mut dirs_to_scan = roots.session_output_roots;
    if is_general && let Some(cr) = roots.canonical_code_root {
        dirs_to_scan.push(cr);
    }
    for dir in dirs_to_scan {
        for item in walk_raster_images(&dir, 4) {
            files.insert(
                item.real_path,
                ImageFileStamp {
                    size: item.size,
                    mtime_ms: item.mtime_ms,
                },
            );
        }
    }
    PreRunImageSnapshot { files }
}

#[derive(Debug, Clone)]
pub struct TrustedRasterImage {
    pub real_path: PathBuf,
    pub name: String,
    pub bytes: Vec<u8>,
}

pub fn read_trusted_raster_image(
    candidate_path: &Path,
    trusted_roots: &[PathBuf],
) -> Option<TrustedRasterImage> {
    let raw_str = candidate_path.to_string_lossy();
    if raw_str.is_empty() || raw_str.contains('\0') || trusted_roots.is_empty() {
        return None;
    }
    let ext = attachment_extension(&raw_str);
    if !RASTER_EXTS.contains(&ext.as_str()) {
        return None;
    }
    let stat = fs::symlink_metadata(candidate_path).ok()?;
    if stat.file_type().is_symlink() || !stat.is_file() {
        return None;
    }
    if stat.len() == 0 || stat.len() as usize > MAX_ATTACHMENT_BYTES {
        return None;
    }
    let real_path = canonicalize_clean(candidate_path).ok()?;
    if !is_contained_in_any_root(&real_path, trusted_roots) {
        return None;
    }
    let bytes = fs::read(&real_path).ok()?;
    detect_raster_image_format(&bytes)?;
    let name = real_path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "generated.png".to_string());
    Some(TrustedRasterImage {
        real_path,
        name,
        bytes,
    })
}

fn decode_base64_image(
    raw_base64: &str,
    preferred_name: Option<&str>,
) -> Option<(String, Vec<u8>)> {
    let trimmed = raw_base64.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = DATA_URI_PREFIX_RE.replace(trimmed, "");
    let cleaned: String = stripped.chars().filter(|c| !c.is_whitespace()).collect();
    let max_b64_len = (MAX_ATTACHMENT_BYTES * 4).div_ceil(3) + 64;
    if cleaned.is_empty() || cleaned.len() > max_b64_len {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&cleaned)
        .ok()?;
    if bytes.is_empty() || bytes.len() > MAX_ATTACHMENT_BYTES {
        return None;
    }
    let detected = detect_raster_image_format(&bytes)?;
    let base_name = preferred_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_attachment_name)
        .unwrap_or_else(|| {
            let ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            format!("generated-{ts:x}.{}", detected.ext)
        });
    let current_ext = attachment_extension(&base_name);
    let name = if !current_ext.is_empty() && RASTER_EXTS.contains(&current_ext.as_str()) {
        base_name
    } else {
        let stem = match base_name.rfind('.') {
            Some(dot) if dot > 0 => &base_name[..dot],
            _ => &base_name,
        };
        let stem = if stem.is_empty() { "generated" } else { stem };
        format!("{stem}.{}", detected.ext)
    };
    Some((name, bytes))
}

fn percent_decode_segment(seg: &str) -> String {
    let bytes = seg.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            )
        {
            out.push((h * 16 + l) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| seg.to_string())
}

fn safe_decode_uri_path(raw: &str) -> String {
    raw.split('/')
        .map(percent_decode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn normalize_lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn parse_local_target_to_abs_path(raw_target: &str, code_root: &Path) -> Option<PathBuf> {
    let mut target = raw_target.trim();
    if target.is_empty() {
        return None;
    }
    if target.starts_with('<') && target.ends_with('>') && target.len() >= 2 {
        target = target[1..target.len() - 1].trim();
    }
    if target.is_empty() || EXTERNAL_SCHEME_RE.is_match(target) || target.starts_with("/api/") {
        return None;
    }

    let mut file_path = if target.len() >= 5 && target[..5].eq_ignore_ascii_case("file:") {
        let mut body = &target[5..];
        if let Some(hash_idx) = body.find('#') {
            body = &body[..hash_idx];
        }
        if let Some(query_idx) = body.find('?') {
            body = &body[..query_idx];
        }
        if let Some(rest) = body.strip_prefix("//localhost/") {
            body = &body["//localhost".len()..];
            let _ = rest;
        } else if body.starts_with("///") {
            body = &body[2..];
        } else if body.starts_with("//") {
            let slash = body[2..].find('/')?;
            body = &body[2 + slash..];
        }
        let mut decoded = safe_decode_uri_path(body);
        if WIN_DRIVE_LEADING_SLASH_RE.is_match(&decoded) {
            decoded = decoded[1..].to_string();
        }
        decoded
    } else {
        let mut s = target;
        if let Some(hash_idx) = s.find('#') {
            s = &s[..hash_idx];
        }
        if let Some(query_idx) = s.find('?') {
            s = &s[..query_idx];
        }
        safe_decode_uri_path(s)
    };

    if file_path.is_empty() || file_path.contains('\0') {
        return None;
    }
    let ext = attachment_extension(&file_path);
    if !RASTER_EXTS.contains(&ext.as_str()) {
        return None;
    }

    let p = Path::new(&file_path);
    let resolved = if p.is_absolute() {
        normalize_lexical(p)
    } else {
        normalize_lexical(&code_root.join(p))
    };
    file_path.clear();
    let _ = file_path;
    Some(resolved)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MarkdownRefMatch {
    dest_start: usize,
    dest_end: usize,
    is_autolink: bool,
    raw_target: String,
}

fn find_matching_closing_bracket(bytes: &[u8], open_idx: usize, limit_end: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut i = open_idx;
    while i < limit_end {
        let b = bytes[i];
        if b == b'\\' {
            i += 2;
            continue;
        }
        if b == b'`' {
            // Skip inline code span inside link text so brackets inside backticks don't confuse matching.
            let run_start = i;
            while i < limit_end && bytes[i] == b'`' {
                i += 1;
            }
            let ticks = i - run_start;
            let mut j = i;
            let mut closed = false;
            while j < limit_end {
                if bytes[j] == b'`' {
                    let close_start = j;
                    while j < limit_end && bytes[j] == b'`' {
                        j += 1;
                    }
                    if j - close_start == ticks {
                        i = j;
                        closed = true;
                        break;
                    }
                } else {
                    j += 1;
                }
            }
            if !closed {
                // Unclosed backtick run is literal text; continue right after it.
            }
            continue;
        }
        if b == b'[' {
            depth += 1;
        } else if b == b']' {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

fn parse_destination_token(
    bytes: &[u8],
    after_delim: usize,
    limit_end: usize,
) -> Option<(usize, usize)> {
    let mut pos = after_delim;
    while pos < limit_end && matches!(bytes[pos], b' ' | b'\t' | b'\r' | b'\n') {
        pos += 1;
    }
    if pos >= limit_end {
        return None;
    }
    if bytes[pos] == b'<' {
        let start = pos;
        pos += 1;
        while pos < limit_end {
            match bytes[pos] {
                b'\\' => pos += 2,
                b'>' => return Some((start, pos + 1)),
                b'\n' => return None,
                _ => pos += 1,
            }
        }
        return None;
    }
    let start = pos;
    let mut paren_depth = 0usize;
    while pos < limit_end {
        match bytes[pos] {
            b'\\' => pos += 2,
            b'(' => {
                paren_depth += 1;
                pos += 1;
            }
            b')' => {
                if paren_depth == 0 {
                    break;
                }
                paren_depth -= 1;
                pos += 1;
            }
            b' ' | b'\t' | b'\r' | b'\n' => break,
            _ => pos += 1,
        }
    }
    (pos > start).then_some((start, pos))
}

fn compute_code_block_line_mask(markdown: &str) -> Vec<(usize, usize, bool)> {
    let mut lines: Vec<(usize, usize, bool)> = Vec::new();
    let mut offset = 0usize;
    let mut in_fence: Option<(u8, usize)> = None;
    let mut prev_blank = true;

    for raw_line in markdown.split_inclusive('\n') {
        let line_len = raw_line.len();
        let line = raw_line.trim_end_matches(['\r', '\n']);
        let leading_spaces = line.bytes().take_while(|&b| b == b' ').count();
        let after_spaces = &line[leading_spaces..];
        let is_blank = line.bytes().all(|b| matches!(b, b' ' | b'\t'));

        let is_code;
        if let Some((fence_ch, fence_len)) = in_fence {
            is_code = true;
            if leading_spaces <= 3 {
                let run = after_spaces.bytes().take_while(|&b| b == fence_ch).count();
                let rest = &after_spaces[run..];
                if run >= fence_len && rest.bytes().all(|b| matches!(b, b' ' | b'\t')) {
                    in_fence = None;
                }
            }
        } else if leading_spaces <= 3
            && (after_spaces.starts_with("```") || after_spaces.starts_with("~~~"))
        {
            let fence_ch = after_spaces.as_bytes()[0];
            let run = after_spaces.bytes().take_while(|&b| b == fence_ch).count();
            let info = &after_spaces[run..];
            if fence_ch == b'~' || !info.contains('`') {
                in_fence = Some((fence_ch, run));
                is_code = true;
            } else {
                is_code = false;
            }
        } else {
            is_code = prev_blank && !is_blank && (leading_spaces >= 4 || line.starts_with('\t'));
        }

        lines.push((offset, offset + line_len, is_code));
        if !is_code {
            prev_blank = is_blank;
        } else if in_fence.is_none() {
            // Indented code blocks continue across subsequent indented or blank lines.
            prev_blank = true;
        }
        offset += line_len;
    }
    if offset < markdown.len() {
        let line = &markdown[offset..];
        let is_code = in_fence.is_some()
            || (prev_blank
                && !line.bytes().all(|b| matches!(b, b' ' | b'\t'))
                && (line.starts_with("    ") || line.starts_with('\t')));
        lines.push((offset, markdown.len(), is_code));
    }
    lines
}

/// Extracts Markdown image, link, autolink, and reference-definition destinations outside
/// fenced code blocks, 4-space indented code blocks, and multi-backtick inline code spans.
/// Supports nested linked images like `[![alt](img.png)](file://img.png)`.
fn find_markdown_media_refs_outside_code(markdown: &str) -> Vec<MarkdownRefMatch> {
    if markdown.is_empty() {
        return Vec::new();
    }
    let bytes = markdown.as_bytes();
    let len = bytes.len();
    let line_mask = compute_code_block_line_mask(markdown);

    // Build byte-level mask for code-block lines so inline scanning skips them cleanly.
    let mut is_code_byte = vec![false; len];
    for &(start, end, is_code) in &line_mask {
        if is_code {
            for slot in &mut is_code_byte[start..end.min(len)] {
                *slot = true;
            }
        }
    }

    // Mark inline code spans (`...`, ``...``, etc.) outside block code.
    let mut i = 0;
    while i < len {
        if is_code_byte[i] {
            i += 1;
            continue;
        }
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == b'`' {
            let open_start = i;
            while i < len && bytes[i] == b'`' && !is_code_byte[i] {
                i += 1;
            }
            let tick_count = i - open_start;
            let mut j = i;
            let mut found_close = None;
            while j < len && !is_code_byte[j] {
                if bytes[j] == b'`' {
                    let close_start = j;
                    while j < len && bytes[j] == b'`' && !is_code_byte[j] {
                        j += 1;
                    }
                    if j - close_start == tick_count {
                        found_close = Some(j);
                        break;
                    }
                } else {
                    j += 1;
                }
            }
            if let Some(close_end) = found_close {
                for slot in &mut is_code_byte[open_start..close_end] {
                    *slot = true;
                }
                i = close_end;
            }
            continue;
        }
        i += 1;
    }

    let mut matches: Vec<MarkdownRefMatch> = Vec::new();
    let mut seen_spans: HashSet<(usize, usize)> = HashSet::new();

    // 1. Reference definitions at line start: `[label]: destination`
    for &(line_start, line_end, is_code) in &line_mask {
        if is_code {
            continue;
        }
        let mut p = line_start;
        let mut spaces = 0;
        while p < line_end && bytes[p] == b' ' && spaces < 3 {
            p += 1;
            spaces += 1;
        }
        if p < line_end
            && bytes[p] == b'['
            && !is_code_byte[p]
            && let Some(close_b) = find_matching_closing_bracket(bytes, p, line_end)
            && close_b + 1 < line_end
            && bytes[close_b + 1] == b':'
            && let Some((ds, de)) = parse_destination_token(bytes, close_b + 2, line_end)
            && seen_spans.insert((ds, de))
        {
            matches.push(MarkdownRefMatch {
                dest_start: ds,
                dest_end: de,
                is_autolink: false,
                raw_target: markdown[ds..de].to_string(),
            });
        }
    }

    // 2. Inline images `![...](dest)`, links `[...](dest)` (including nested images inside links),
    // and autolinks `<scheme:...>`.
    let mut pos = 0;
    while pos < len {
        if is_code_byte[pos] {
            pos += 1;
            continue;
        }
        if bytes[pos] == b'\\' {
            pos += 2;
            continue;
        }

        // Autolink `<file:///...>`
        if bytes[pos] == b'<' {
            let mut end = pos + 1;
            let mut valid = false;
            while end < len && !is_code_byte[end] {
                let b = bytes[end];
                if b == b'>' {
                    valid = true;
                    break;
                }
                if matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b'<') {
                    break;
                }
                end += 1;
            }
            if valid && end > pos + 1 {
                let inner = &markdown[pos + 1..end];
                if inner.contains(':') && seen_spans.insert((pos, end + 1)) {
                    matches.push(MarkdownRefMatch {
                        dest_start: pos,
                        dest_end: end + 1,
                        is_autolink: true,
                        raw_target: markdown[pos..end + 1].to_string(),
                    });
                }
                pos = end + 1;
                continue;
            }
        }

        // Image `![...](dest)` or Link `[...](dest)`
        let bracket_start = if bytes[pos] == b'!' && pos + 1 < len && bytes[pos + 1] == b'[' {
            Some(pos + 1)
        } else if bytes[pos] == b'[' {
            Some(pos)
        } else {
            None
        };

        if let Some(open_b) = bracket_start
            && let Some(close_b) = find_matching_closing_bracket(bytes, open_b, len)
            && close_b + 1 < len
            && bytes[close_b + 1] == b'('
            && !is_code_byte[close_b + 1]
            && let Some((ds, de)) = parse_destination_token(bytes, close_b + 2, len)
        {
            // Verify the destination has a closing `)` before double-newline.
            let mut scan = de;
            let mut has_close_paren = false;
            while scan < len && !is_code_byte[scan] {
                if bytes[scan] == b')' {
                    has_close_paren = true;
                    break;
                }
                if bytes[scan] == b'\n' && scan + 1 < len && bytes[scan + 1] == b'\n' {
                    break;
                }
                scan += 1;
            }
            if has_close_paren && seen_spans.insert((ds, de)) {
                matches.push(MarkdownRefMatch {
                    dest_start: ds,
                    dest_end: de,
                    is_autolink: false,
                    raw_target: markdown[ds..de].to_string(),
                });
            }
            // Advance by 1 past `[` so nested `[![alt](img)](link)` ALSO visits the inner image!
            pos = open_b + 1;
            continue;
        }

        pos += 1;
    }

    matches
}

fn mirror_image_to_scratch(scratch_root: &Path, preferred_name: &str, bytes: &[u8]) {
    let Some(canon_scratch) = canonical_if_exists(scratch_root) else {
        return;
    };
    let clean_name = normalize_attachment_name(preferred_name);
    let ext = {
        let e = attachment_extension(&clean_name);
        if e.is_empty() { "png".to_string() } else { e }
    };
    let stem = clean_name
        .strip_suffix(&format!(".{ext}"))
        .filter(|s| !s.is_empty())
        .unwrap_or("generated");
    let incoming_hash = hex::encode(Sha256::digest(bytes));

    for existing in walk_raster_images(&canon_scratch, 2) {
        if existing.size != bytes.len() as u64 {
            continue;
        }
        if let Ok(existing_bytes) = fs::read(&existing.real_path)
            && hex::encode(Sha256::digest(&existing_bytes)) == incoming_hash
        {
            return;
        }
    }

    let Ok(mut dest) = resolve_safe_path(&canon_scratch, &[&format!("{stem}.{ext}")]) else {
        return;
    };
    let mut suffix = 2usize;
    while dest.exists() && suffix <= 20 {
        let Ok(next_dest) = resolve_safe_path(&canon_scratch, &[&format!("{stem}-{suffix}.{ext}")])
        else {
            return;
        };
        dest = next_dest;
        suffix += 1;
    }
    if !dest.exists() {
        let _ = atomic_write_buffer(&dest, bytes, AtomicWriteOptions::with_mode(0o600));
    }
}

pub struct IngestRunMediaInput {
    pub project_root: PathBuf,
    pub task_id: String,
    pub code_root: PathBuf,
    pub is_general: bool,
    pub harness: HarnessId,
    pub session_id: Option<String>,
    pub started_at: i64,
    pub reply_text: String,
    pub captured_media: Vec<CapturedGeneratedMedia>,
    pub pre_run_snapshot: Option<PreRunImageSnapshot>,
    pub overrides: Option<TrustedMediaPathOverrides>,
}

pub type RewriteTextFn = Arc<dyn Fn(&str) -> String + Send + Sync>;

pub struct IngestRunMediaResult {
    pub attachments: Vec<AttachmentMeta>,
    pub rewritten_reply_text: String,
    pub rewrite_text: Option<RewriteTextFn>,
}

/// Unified post-run multimodal ingestion pipeline matching `collectAndIngestRunMedia`.
pub async fn collect_and_ingest_run_media(
    input: IngestRunMediaInput,
) -> MangosteenResult<IngestRunMediaResult> {
    let roots = resolve_trusted_media_roots(
        input.harness,
        &input.code_root,
        input.session_id.as_deref(),
        input.overrides.as_ref(),
    );

    struct PendingCandidate {
        name: String,
        bytes: Vec<u8>,
        caption: Option<String>,
        sha256: String,
        needs_scratch_mirror: bool,
    }

    let mut candidates: Vec<PendingCandidate> = Vec::new();
    let mut by_real_path: HashMap<PathBuf, usize> = HashMap::new();
    let mut by_sha256: HashMap<String, usize> = HashMap::new();

    let register_candidate = |candidates: &mut Vec<PendingCandidate>,
                              by_real_path: &mut HashMap<PathBuf, usize>,
                              by_sha256: &mut HashMap<String, usize>,
                              name: String,
                              bytes: Vec<u8>,
                              caption: Option<String>,
                              real_path: Option<PathBuf>|
     -> Option<usize> {
        let sha256 = hex::encode(Sha256::digest(&bytes));
        if let Some(&existing_idx) = by_sha256.get(&sha256) {
            if let Some(rp) = real_path {
                by_real_path.entry(rp).or_insert(existing_idx);
            }
            if caption.is_some() && candidates[existing_idx].caption.is_none() {
                candidates[existing_idx].caption = caption;
            }
            return Some(existing_idx);
        }
        if candidates.len() >= MAX_ATTACHMENTS_PER_ITEM {
            return None;
        }
        let in_scratch = input.is_general
            && roots.canonical_code_root.as_ref().is_some_and(|cr| {
                real_path
                    .as_ref()
                    .is_some_and(|rp| rp != cr && rp.starts_with(cr))
            });
        let idx = candidates.len();
        candidates.push(PendingCandidate {
            name,
            bytes,
            caption,
            sha256: sha256.clone(),
            needs_scratch_mirror: input.is_general && !in_scratch,
        });
        by_sha256.insert(sha256, idx);
        if let Some(rp) = real_path {
            by_real_path.insert(rp, idx);
        }
        Some(idx)
    };

    // 1. Protocol-captured media
    for media in &input.captured_media {
        if let Some(ref saved_path) = media.saved_path
            && let Some(trusted) =
                read_trusted_raster_image(Path::new(saved_path), &roots.all_roots)
        {
            let name = media
                .file_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or(trusted.name);
            register_candidate(
                &mut candidates,
                &mut by_real_path,
                &mut by_sha256,
                name,
                trusted.bytes,
                media.caption.clone(),
                Some(trusted.real_path),
            );
            continue;
        }
        if let Some(ref b64) = media.base64_data {
            let pref = media.file_name.as_deref().or_else(|| {
                media
                    .saved_path
                    .as_deref()
                    .and_then(|p| Path::new(p).file_name().and_then(|s| s.to_str()))
            });
            if let Some((name, bytes)) = decode_base64_image(b64, pref) {
                register_candidate(
                    &mut candidates,
                    &mut by_real_path,
                    &mut by_sha256,
                    name,
                    bytes,
                    media.caption.clone(),
                    None,
                );
            }
        }
    }

    // 2. Markdown-referenced local image paths / file:// image links inside trusted roots
    let md_refs = find_markdown_media_refs_outside_code(&input.reply_text);
    let mut resolved_ref_targets: Vec<(MarkdownRefMatch, usize)> = Vec::new();
    for mref in md_refs {
        let Some(abs) = parse_local_target_to_abs_path(&mref.raw_target, &input.code_root) else {
            continue;
        };
        let Some(trusted) = read_trusted_raster_image(&abs, &roots.all_roots) else {
            continue;
        };
        if let Some(cand_idx) = register_candidate(
            &mut candidates,
            &mut by_real_path,
            &mut by_sha256,
            trusted.name,
            trusted.bytes,
            None,
            Some(trusted.real_path),
        ) {
            resolved_ref_targets.push((mref, cand_idx));
        }
    }

    // 3. Scan trusted output roots for newly created/updated raster images during this run
    let mut scan_dirs = roots.session_output_roots.clone();
    if input.is_general
        && let Some(ref cr) = roots.canonical_code_root
    {
        scan_dirs.push(cr.clone());
    }
    let pre_files = input.pre_run_snapshot.as_ref().map(|s| &s.files);
    let fresh_threshold_ms = (input.started_at - 2000) as f64;

    for dir in scan_dirs {
        if candidates.len() >= MAX_ATTACHMENTS_PER_ITEM {
            break;
        }
        let mut found = walk_raster_images(&dir, 4);
        found.sort_by(|a, b| {
            a.mtime_ms
                .partial_cmp(&b.mtime_ms)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.real_path.cmp(&b.real_path))
        });
        for file in found {
            if candidates.len() >= MAX_ATTACHMENTS_PER_ITEM {
                break;
            }
            if by_real_path.contains_key(&file.real_path) {
                continue;
            }
            let is_new_or_updated = match pre_files.and_then(|m| m.get(&file.real_path)) {
                Some(prev) => prev.size != file.size || (prev.mtime_ms - file.mtime_ms).abs() > 1.0,
                None => file.mtime_ms >= fresh_threshold_ms,
            };
            if !is_new_or_updated {
                continue;
            }
            let Some(trusted) = read_trusted_raster_image(&file.real_path, &roots.all_roots) else {
                continue;
            };
            register_candidate(
                &mut candidates,
                &mut by_real_path,
                &mut by_sha256,
                trusted.name,
                trusted.bytes,
                None,
                Some(trusted.real_path),
            );
        }
    }

    if candidates.is_empty() {
        return Ok(IngestRunMediaResult {
            attachments: Vec::new(),
            rewritten_reply_text: input.reply_text,
            rewrite_text: None,
        });
    }

    // 4. Persist into task attachments directory
    let gen_inputs: Vec<GeneratedAttachmentInput> = candidates
        .iter()
        .map(|c| GeneratedAttachmentInput {
            name: c.name.clone(),
            bytes: c.bytes.clone(),
            caption: c.caption.clone(),
        })
        .collect();
    let ingested =
        ingest_task_generated_attachments(&input.project_root, &input.task_id, &gen_inputs).await?;
    if ingested.is_empty() {
        return Ok(IngestRunMediaResult {
            attachments: Vec::new(),
            rewritten_reply_text: input.reply_text,
            rewrite_text: None,
        });
    }

    let meta_by_sha: HashMap<String, AttachmentMeta> = ingested
        .iter()
        .map(|m| (m.sha256.clone(), m.clone()))
        .collect();

    if input.is_general
        && let Some(ref cr) = roots.canonical_code_root
    {
        for cand in &candidates {
            if !cand.needs_scratch_mirror {
                continue;
            }
            if let Some(meta) = meta_by_sha.get(&cand.sha256) {
                mirror_image_to_scratch(cr, &meta.name, &cand.bytes);
            }
        }
    }

    // 5. Rewrite matched local Markdown targets to `mgs-attachment://<id>`
    let mut rewritten = input.reply_text.clone();
    let mut meta_by_raw_target: HashMap<String, AttachmentMeta> = HashMap::new();
    if !resolved_ref_targets.is_empty() {
        let mut replacements: Vec<(MarkdownRefMatch, AttachmentMeta)> = resolved_ref_targets
            .into_iter()
            .filter_map(|(mref, cand_idx)| {
                let meta = meta_by_sha.get(&candidates[cand_idx].sha256)?.clone();
                meta_by_raw_target.insert(mref.raw_target.clone(), meta.clone());
                Some((mref, meta))
            })
            .collect();
        replacements.sort_by_key(|r| std::cmp::Reverse(r.0.dest_start));

        let mut last_replaced_start = rewritten.len() + 1;
        for (mref, meta) in replacements {
            if mref.dest_end > last_replaced_start {
                continue;
            }
            let replacement = if mref.is_autolink {
                format!("[{}]({MGS_ATTACHMENT_SCHEME}{})", meta.name, meta.id)
            } else {
                format!("{MGS_ATTACHMENT_SCHEME}{}", meta.id)
            };
            rewritten.replace_range(mref.dest_start..mref.dest_end, &replacement);
            last_replaced_start = mref.dest_start;
        }
    }

    let rewrite_text: Option<RewriteTextFn> = if meta_by_raw_target.is_empty() {
        None
    } else {
        Some(Arc::new(move |markdown: &str| {
            if markdown.is_empty() {
                return String::new();
            }
            let refs = find_markdown_media_refs_outside_code(markdown);
            if refs.is_empty() {
                return markdown.to_string();
            }
            let mut reps: Vec<(MarkdownRefMatch, AttachmentMeta)> = refs
                .into_iter()
                .filter_map(|r| {
                    let meta = meta_by_raw_target.get(&r.raw_target)?.clone();
                    Some((r, meta))
                })
                .collect();
            if reps.is_empty() {
                return markdown.to_string();
            }
            reps.sort_by_key(|r| std::cmp::Reverse(r.0.dest_start));
            let mut out = markdown.to_string();
            let mut last_start = out.len() + 1;
            for (r, meta) in reps {
                if r.dest_end > last_start {
                    continue;
                }
                let replacement = if r.is_autolink {
                    format!("[{}]({MGS_ATTACHMENT_SCHEME}{})", meta.name, meta.id)
                } else {
                    format!("{MGS_ATTACHMENT_SCHEME}{}", meta.id)
                };
                out.replace_range(r.dest_start..r.dest_end, &replacement);
                last_start = r.dest_start;
            }
            out
        }))
    };

    Ok(IngestRunMediaResult {
        attachments: ingested,
        rewritten_reply_text: rewritten,
        rewrite_text,
    })
}
