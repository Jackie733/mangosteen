//! Race-free passive check reuse tracking (`AgentVerifiedCheckTracker`) and conservative
//! shell command matching for configured project checks.
//!
//! Mirrors `src/hub/executor/check_reuse.ts`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Command as StdCommand, Stdio};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::UNIX_EPOCH;

use mgs_core::engine::ReusableCheckResult;
use mgs_core::fs::canonical_root;
use mgs_git::{
    EXCLUDE_PATHSPECS, SnapshotOptions, exec_git, observe_git_snapshot, parse_porcelain_z,
    resolve_git_toplevel,
};
use mgs_protocol::{ProjectCheckCommand, RunToolCategory, RunTraceEventPayload};
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::types::{hide_std_command_window, now_ms};

static SHELL_WRAPPER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:/(?:usr/)?bin/)?(?:sh|bash|zsh)\s+-(?:l?c|cl)\s+([\s\S]+)$")
        .expect("valid shell wrapper regex")
});

static UNSAFE_CHAIN_STATE_CMD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(?:(?:pushd|popd|export|unset|alias|unalias|source|\.|builtin|command|declare|typeset|local|readonly|set|shopt|eval|exec|env|function|hash|trap|umask|enable)(?:\s|$)|[A-Za-z_][A-Za-z0-9_]*=)",
    )
    .expect("valid unsafe chain state cmd regex")
});

static BENIGN_POST_CHECK_SENTINEL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:echo|printf|true|pwd|:)(?:\s|$)").expect("valid benign sentinel regex")
});

static GIT_BIN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:/(?:usr/(?:local/)?)?bin/)?git$").expect("valid git bin re"));

static CD_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^cd\s+([^\s&;|]+)\s*&&\s*([\s\S]+)$").expect("valid cd prefix"));

static CD_SEGMENT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^cd\s+(.+)$").expect("valid cd segment"));

static HEX_OID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{40,64}$").expect("valid hex oid regex"));

const SAFE_GIT_GLOBAL_BOOL_FLAGS: &[&str] = &[
    "-P",
    "--no-pager",
    "--paginate",
    "--no-optional-locks",
    "--literal-pathspecs",
    "--glob-pathspecs",
    "--noglob-pathspecs",
    "--icase-pathspecs",
];

const SAFE_GIT_READONLY_SUBCOMMANDS: &[&str] =
    &["status", "diff", "rev-parse", "log", "show", "ls-files"];

const UNSAFE_GIT_DIFF_OR_LOG_FLAGS: &[&str] = &["--output", "--ext-diff", "--textconv"];

const SAFE_GIT_BRANCH_READONLY_FLAGS: &[&str] = &[
    "--show-current",
    "-a",
    "--all",
    "-r",
    "--remotes",
    "-v",
    "-vv",
    "--verbose",
    "--list",
    "-l",
];

fn normalize_spaces(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn unquote_outer_strict(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.len() < 2 {
        return None;
    }
    let bytes = s.as_bytes();
    let quote = bytes[0];
    if quote != b'\'' && quote != b'"' {
        return None;
    }
    if bytes[bytes.len() - 1] != quote {
        return None;
    }
    let inner = &s[1..s.len() - 1];
    if quote == b'\'' {
        return (!inner.contains('\'')).then(|| inner.to_string());
    }
    let chars: Vec<char> = inner.chars().collect();
    let mut out = String::with_capacity(inner.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '\\' && i + 1 < chars.len() {
            let next = chars[i + 1];
            if matches!(next, '"' | '\\' | '$' | '`') {
                out.push(next);
            } else {
                out.push('\\');
                out.push(next);
            }
            i += 2;
            continue;
        }
        if ch == '"' {
            return None;
        }
        out.push(ch);
        i += 1;
    }
    Some(out)
}

fn unquote_outer(raw: &str) -> String {
    unquote_outer_strict(raw).unwrap_or_else(|| raw.trim().to_string())
}

/// Quote-aware splitter for top-level `&&` chains.
/// Returns `None` if quotes are unclosed or any unsafe shell metacharacter appears
/// outside quotes (`|`, `||`, `;`, `<`, `>`, `` ` ``, `$(`, `\n`, single `&`) or
/// command substitution appears inside double quotes.
pub fn split_top_level_and_chain(body: &str) -> Option<Vec<String>> {
    let chars: Vec<char> = body.chars().collect();
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();

        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            current.push(ch);
            i += 1;
            continue;
        }

        if in_double {
            if ch == '\\'
                && let Some(n) = next
            {
                current.push(ch);
                current.push(n);
                i += 2;
                continue;
            }
            if ch == '`' || (ch == '$' && next == Some('(')) {
                return None;
            }
            if ch == '"' {
                in_double = false;
            }
            current.push(ch);
            i += 1;
            continue;
        }

        if ch == '\\'
            && let Some(n) = next
        {
            current.push(ch);
            current.push(n);
            i += 2;
            continue;
        }
        if ch == '\'' {
            in_single = true;
            current.push(ch);
            i += 1;
            continue;
        }
        if ch == '"' {
            in_double = true;
            current.push(ch);
            i += 1;
            continue;
        }
        if matches!(
            ch,
            '|' | ';' | '<' | '>' | '`' | '(' | ')' | '{' | '}' | '\n' | '\r'
        ) {
            return None;
        }
        if ch == '$' && next == Some('(') {
            return None;
        }
        if ch == '&' {
            if next == Some('&') {
                let trimmed = current.trim();
                if trimmed.is_empty() {
                    return None;
                }
                segments.push(trimmed.to_string());
                current.clear();
                i += 2;
                continue;
            }
            return None;
        }
        current.push(ch);
        i += 1;
    }

    if in_single || in_double {
        return None;
    }
    let tail = current.trim();
    if tail.is_empty() {
        return None;
    }
    segments.push(tail.to_string());
    Some(segments)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCommandMeta {
    pub command: String,
    pub cwd: Option<String>,
}

/// Extracts the raw shell command string and optional explicit `cwd` from a structured
/// `tool.start` `inputText` payload.
pub fn extract_tool_command_meta(input_text: Option<&str>) -> Option<ToolCommandMeta> {
    let trimmed = input_text?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with('{') {
        let parsed: Value = serde_json::from_str(trimmed).ok()?;
        let obj = parsed.as_object()?;
        let mut command = None;
        for key in ["command", "CommandLine", "cmd"] {
            if let Some(s) = obj.get(key).and_then(Value::as_str).map(str::trim)
                && !s.is_empty()
            {
                command = Some(s.to_string());
                break;
            }
        }
        let command = command?;
        let mut cwd = None;
        for key in [
            "cwd",
            "Cwd",
            "workdir",
            "workingDirectory",
            "WorkingDirectory",
            "working_directory",
        ] {
            if let Some(s) = obj.get(key).and_then(Value::as_str).map(str::trim)
                && !s.is_empty()
            {
                cwd = Some(s.to_string());
                break;
            }
        }
        return Some(ToolCommandMeta { command, cwd });
    }
    Some(ToolCommandMeta {
        command: trimmed.to_string(),
        cwd: None,
    })
}

pub fn extract_command_from_tool_input(input_text: Option<&str>) -> Option<String> {
    extract_tool_command_meta(input_text).map(|m| m.command)
}

/// Strips outer `sh -lc '...'` / `/usr/bin/zsh -lc "..."` wrappers emitted by harnesses like Codex.
pub fn unwrap_shell_command(raw: &str) -> String {
    let trimmed = raw.trim();
    let Some(caps) = SHELL_WRAPPER_RE.captures(trimmed) else {
        return trimmed.to_string();
    };
    let payload = caps[1].trim();
    if payload.starts_with('\'') || payload.starts_with('"') {
        unquote_outer_strict(payload)
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|| trimmed.to_string())
    } else {
        payload.to_string()
    }
}

fn is_same_dir_as_code_root(raw_target: &str, code_root: &Path) -> bool {
    let unquoted = unquote_outer(raw_target);
    let unquoted = unquoted.trim();
    if unquoted.is_empty() {
        return false;
    }
    if unquoted == "." || unquoted == "./" {
        return true;
    }
    let candidate = Path::new(unquoted);
    let resolved_path = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        code_root.join(candidate)
    };
    match (canonical_root(&resolved_path), canonical_root(code_root)) {
        (Ok(a), Ok(b)) => a == b,
        _ => resolved_path == code_root,
    }
}

fn tokenize_shell_segment(segment: &str) -> Option<Vec<String>> {
    let chars: Vec<char> = segment.chars().collect();
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut has_token = false;
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                cur.push(ch);
            }
            i += 1;
            continue;
        }
        if in_double {
            if ch == '\\'
                && let Some(n) = next
            {
                cur.push(n);
                i += 2;
                continue;
            }
            if ch == '`' || (ch == '$' && next == Some('(')) {
                return None;
            }
            if ch == '"' {
                in_double = false;
            } else {
                cur.push(ch);
            }
            i += 1;
            continue;
        }
        if ch == '\\'
            && let Some(n) = next
        {
            cur.push(n);
            has_token = true;
            i += 2;
            continue;
        }
        if ch == '\'' {
            in_single = true;
            has_token = true;
            i += 1;
            continue;
        }
        if ch == '"' {
            in_double = true;
            has_token = true;
            i += 1;
            continue;
        }
        if ch.is_whitespace() {
            if has_token {
                tokens.push(std::mem::take(&mut cur));
                has_token = false;
            }
            i += 1;
            continue;
        }
        cur.push(ch);
        has_token = true;
        i += 1;
    }
    if in_single || in_double {
        return None;
    }
    if has_token {
        tokens.push(cur);
    }
    Some(tokens)
}

/// Returns true if a single shell segment (already validated by `split_top_level_and_chain`)
/// is a strictly read-only Git inspection command with no config overrides (`-c`) or
/// file-writing flags (`--output`/`--ext-diff`/`--textconv`).
pub fn is_read_only_git_segment(segment: &str, code_root: &Path) -> bool {
    let Some(tokens) = tokenize_shell_segment(segment.trim()) else {
        return false;
    };
    if tokens.len() < 2 {
        return false;
    }
    if !GIT_BIN_RE.is_match(&tokens[0]) {
        return false;
    }

    let mut i = 1;
    while i < tokens.len() && tokens[i].starts_with('-') {
        let flag = &tokens[i];
        if flag == "-c"
            || flag.starts_with("-c")
            || flag == "--config-env"
            || flag.starts_with("--config-env=")
        {
            return false;
        }
        if SAFE_GIT_GLOBAL_BOOL_FLAGS.contains(&flag.as_str()) {
            i += 1;
            continue;
        }
        if flag == "-C" {
            let Some(target) = tokens.get(i + 1) else {
                return false;
            };
            if !is_same_dir_as_code_root(target, code_root) {
                return false;
            }
            i += 2;
            continue;
        }
        if let Some(rest) = flag.strip_prefix("-C")
            && !rest.is_empty()
        {
            if !is_same_dir_as_code_root(rest, code_root) {
                return false;
            }
            i += 1;
            continue;
        }
        return false;
    }

    let Some(subcommand) = tokens.get(i).map(String::as_str) else {
        return false;
    };
    let sub_args = &tokens[i + 1..];

    if subcommand == "branch" {
        if sub_args.is_empty() {
            return true;
        }
        return sub_args
            .iter()
            .all(|arg| SAFE_GIT_BRANCH_READONLY_FLAGS.contains(&arg.as_str()));
    }

    if !SAFE_GIT_READONLY_SUBCOMMANDS.contains(&subcommand) {
        return false;
    }

    if matches!(subcommand, "diff" | "log" | "show") {
        for arg in sub_args {
            if UNSAFE_GIT_DIFF_OR_LOG_FLAGS.contains(&arg.as_str())
                || arg.starts_with("--output=")
                || arg.starts_with("--ext-diff=")
                || arg.starts_with("--textconv=")
            {
                return false;
            }
        }
    }
    true
}

fn is_benign_post_check_segment(segment: &str, code_root: &Path) -> bool {
    if BENIGN_POST_CHECK_SENTINEL_RE.is_match(segment) {
        return true;
    }
    is_read_only_git_segment(segment, code_root)
}

/// Returns true if the entire bash command consists solely of strictly read-only inspection
/// segments so running it after a verified check will not spuriously bump `mutation_epoch`.
pub fn is_read_only_inspection_bash_command(raw_command: &str, code_root: &Path) -> bool {
    if raw_command.trim().is_empty() {
        return false;
    }
    let unwrapped = unwrap_shell_command(raw_command);
    if unwrapped.is_empty() {
        return false;
    }
    let Some(raw_segments) = split_top_level_and_chain(&unwrapped) else {
        return false;
    };
    if raw_segments.is_empty() {
        return false;
    }

    let mut saw_inspection = false;
    for seg in raw_segments {
        let trimmed = seg.trim();
        if trimmed.is_empty() || UNSAFE_CHAIN_STATE_CMD_RE.is_match(trimmed) {
            return false;
        }
        if let Some(caps) = CD_SEGMENT_RE.captures(trimmed) {
            if !is_same_dir_as_code_root(&caps[1], code_root) {
                return false;
            }
            continue;
        }
        if !is_benign_post_check_segment(trimmed, code_root) {
            return false;
        }
        saw_inspection = true;
    }
    saw_inspection
}

/// Matches an executed agent shell command against configured project check commands.
pub fn match_auto_check_commands(
    raw_command: &str,
    code_root: &Path,
    auto_check_commands: &[ProjectCheckCommand],
) -> Vec<ProjectCheckCommand> {
    if raw_command.trim().is_empty() || auto_check_commands.is_empty() {
        return Vec::new();
    }
    let unwrapped = unwrap_shell_command(raw_command);
    if unwrapped.is_empty() {
        return Vec::new();
    }

    let mut body = unwrapped;
    if let Some(caps) = CD_PREFIX_RE.captures(&body) {
        if !is_same_dir_as_code_root(&caps[1], code_root) {
            return Vec::new();
        }
        body = caps[2].trim().to_string();
    }

    let normalized_full = normalize_spaces(&body);
    let mut matched_ids = HashSet::new();
    let mut matched = Vec::new();

    // 1. Exact full-command match.
    for cmd in auto_check_commands {
        if normalize_spaces(&cmd.command) == normalized_full && matched_ids.insert(cmd.id.clone()) {
            matched.push(cmd.clone());
        }
    }
    if !matched.is_empty() {
        return matched;
    }

    // 2. Quote-aware top-level `&&` chain match.
    let Some(raw_segments) = split_top_level_and_chain(&body) else {
        return Vec::new();
    };
    if raw_segments.len() < 2 {
        return Vec::new();
    }

    let mut normalized_segments = Vec::new();
    for seg in raw_segments {
        let trimmed = seg.trim();
        if UNSAFE_CHAIN_STATE_CMD_RE.is_match(trimmed) {
            return Vec::new();
        }
        if let Some(caps) = CD_SEGMENT_RE.captures(trimmed) {
            if !is_same_dir_as_code_root(&caps[1], code_root) {
                return Vec::new();
            }
            continue;
        }
        normalized_segments.push(normalize_spaces(trimmed));
    }
    if normalized_segments.is_empty() {
        return Vec::new();
    }

    let mut cmds_by_normalized: HashMap<String, Vec<&ProjectCheckCommand>> = HashMap::new();
    for cmd in auto_check_commands {
        cmds_by_normalized
            .entry(normalize_spaces(&cmd.command))
            .or_default()
            .push(cmd);
    }

    for (i, seg) in normalized_segments.iter().enumerate() {
        let Some(matched_cmds) = cmds_by_normalized.get(seg) else {
            continue;
        };
        let mut safe_tail = true;
        for after in &normalized_segments[i + 1..] {
            if !cmds_by_normalized.contains_key(after)
                && !is_benign_post_check_segment(after, code_root)
            {
                safe_tail = false;
                break;
            }
        }
        if !safe_tail {
            continue;
        }
        for cmd in matched_cmds {
            if matched_ids.insert(cmd.id.clone()) {
                matched.push((*cmd).clone());
            }
        }
    }
    matched
}

static GIT_TOPLEVEL_CACHE: LazyLock<Mutex<HashMap<PathBuf, PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn resolve_git_toplevel_cached_sync(base: &Path) -> Option<PathBuf> {
    if let Ok(cache) = GIT_TOPLEVEL_CACHE.lock()
        && let Some(hit) = cache.get(base)
    {
        return Some(hit.clone());
    }
    let mut cmd = StdCommand::new("git");
    cmd.args([
        "-C",
        &base.to_string_lossy(),
        "--no-optional-locks",
        "rev-parse",
        "--show-toplevel",
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    hide_std_command_window(&mut cmd);
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let git_root = if raw.is_empty() {
        base.to_path_buf()
    } else {
        canonical_root(Path::new(&raw)).unwrap_or_else(|_| PathBuf::from(raw))
    };
    if let Ok(mut cache) = GIT_TOPLEVEL_CACHE.lock() {
        if cache.len() >= 128 {
            cache.clear();
        }
        cache.insert(base.to_path_buf(), git_root.clone());
    }
    Some(git_root)
}

fn resolve_git_head_oid_fast_sync(base: &Path) -> Option<String> {
    let dot_git = base.join(".git");
    let meta = fs::symlink_metadata(&dot_git).ok()?;
    let git_dir = if meta.is_file() {
        let ptr = fs::read_to_string(&dot_git).ok()?;
        let trimmed = ptr.trim();
        let rest = trimmed
            .strip_prefix("gitdir:")
            .or_else(|| trimmed.strip_prefix("GITDIR:"))?
            .trim();
        base.join(rest)
    } else {
        dot_git
    };
    let head_raw = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let head_trimmed = head_raw.trim();
    if HEX_OID_RE.is_match(head_trimmed) {
        return Some(head_trimmed.to_string());
    }
    let ref_name = head_trimmed.strip_prefix("ref:")?.trim();
    if ref_name.is_empty() {
        return None;
    }
    let common_dir_file = git_dir.join("commondir");
    let common_dir = if common_dir_file.exists() {
        let rel = fs::read_to_string(&common_dir_file).ok()?;
        git_dir.join(rel.trim())
    } else {
        git_dir
    };
    let loose_ref = common_dir.join(ref_name);
    if loose_ref.exists() {
        let oid = fs::read_to_string(&loose_ref).ok()?.trim().to_string();
        if HEX_OID_RE.is_match(&oid) {
            return Some(oid);
        }
    }
    let packed_refs = common_dir.join("packed-refs");
    if packed_refs.exists()
        && let Ok(content) = fs::read_to_string(&packed_refs)
    {
        for line in content.lines() {
            if line.is_empty() || line.starts_with('#') || line.starts_with('^') {
                continue;
            }
            if let Some((oid, name)) = line.split_once(' ')
                && name.trim() == ref_name
            {
                let oid = oid.trim();
                if HEX_OID_RE.is_match(oid) {
                    return Some(oid.to_string());
                }
            }
        }
    }
    None
}

fn is_excluded_tree_path(rel_path: &str) -> bool {
    rel_path.is_empty()
        || rel_path == "node_modules"
        || rel_path.starts_with("node_modules/")
        || rel_path == ".mangosteen"
        || rel_path.starts_with(".mangosteen/")
}

fn metadata_mtime_ms(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

#[cfg(unix)]
fn metadata_exec_bits_and_ino(meta: &fs::Metadata) -> (u32, u64) {
    use std::os::unix::fs::MetadataExt;
    (meta.mode() & 0o111, meta.ino())
}

#[cfg(not(unix))]
fn metadata_exec_bits_and_ino(_meta: &fs::Metadata) -> (u32, u64) {
    (0, 0)
}

fn hash_porcelain_entries_sync(git_root: &Path, head: &str, status_buf: &[u8]) -> String {
    let mut entries = parse_porcelain_z(status_buf);
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    let mut hasher = Sha256::new();
    hasher.update(format!("head:{head}\0").as_bytes());
    for entry in entries {
        if is_excluded_tree_path(&entry.path) {
            continue;
        }
        let full = git_root.join(&entry.path);
        match fs::symlink_metadata(&full) {
            Ok(st) if st.file_type().is_symlink() => {
                let target = fs::read_link(&full)
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default();
                hasher.update(format!("L:{}:{}:{target}\0", entry.xy, entry.path).as_bytes());
            }
            Ok(st) if st.is_file() && st.len() <= 512 * 1024 => {
                if let Ok(bytes) = fs::read(&full) {
                    let content_hash = hex::encode(Sha256::digest(&bytes));
                    let (exec_bits, _) = metadata_exec_bits_and_ino(&st);
                    hasher.update(
                        format!("F:{}:{}:{exec_bits}:{content_hash}\0", entry.xy, entry.path)
                            .as_bytes(),
                    );
                } else {
                    hasher.update(format!("D:{}:{}\0", entry.xy, entry.path).as_bytes());
                }
            }
            Ok(st) => {
                let (_, ino) = metadata_exec_bits_and_ino(&st);
                let mtime_ms = metadata_mtime_ms(&st);
                hasher.update(
                    format!(
                        "M:{}:{}:{}:{mtime_ms}:{ino}\0",
                        entry.xy,
                        entry.path,
                        st.len()
                    )
                    .as_bytes(),
                );
            }
            Err(_) => {
                hasher.update(format!("D:{}:{}\0", entry.xy, entry.path).as_bytes());
            }
        }
    }
    hex::encode(hasher.finalize())
}

/// Lightweight synchronous working-tree content token captured immediately inside `tool.end`
/// to eliminate the TOCTOU window where a post-check edit lands before async hashing settles.
pub fn capture_quick_tree_token_sync(code_root: &Path) -> Option<String> {
    let base = canonical_root(code_root).ok()?;
    let git_root = resolve_git_toplevel_cached_sync(&base)?;
    let head = match resolve_git_head_oid_fast_sync(&base) {
        Some(oid) => oid,
        None => {
            let mut head_cmd = StdCommand::new("git");
            head_cmd
                .args([
                    "-C",
                    &base.to_string_lossy(),
                    "--no-optional-locks",
                    "rev-parse",
                    "HEAD",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            hide_std_command_window(&mut head_cmd);
            let out = head_cmd.output().ok()?;
            if !out.status.success() {
                return None;
            }
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }
    };
    let mut args = vec![
        "-C".to_string(),
        base.to_string_lossy().to_string(),
        "--no-optional-locks".to_string(),
        "status".to_string(),
        "--porcelain=v1".to_string(),
        "-z".to_string(),
        "-uall".to_string(),
        "--".to_string(),
        ".".to_string(),
    ];
    for pat in EXCLUDE_PATHSPECS {
        args.push((*pat).to_string());
    }
    let mut status_cmd = StdCommand::new("git");
    status_cmd
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    hide_std_command_window(&mut status_cmd);
    let status_out = status_cmd.output().ok()?;
    if !status_out.status.success() {
        return None;
    }
    Some(hash_porcelain_entries_sync(
        &git_root,
        &head,
        &status_out.stdout,
    ))
}

/// Non-blocking async working-tree content token used for post-snapshot re-verification.
pub async fn capture_quick_tree_token_async(code_root: &Path) -> Option<String> {
    let base = canonical_root(code_root).ok()?;
    let mut status_args = vec![
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "-z",
        "-uall",
        "--",
        ".",
    ];
    status_args.extend_from_slice(&EXCLUDE_PATHSPECS);

    let (git_root, head_res, status_res) = tokio::join!(
        resolve_git_toplevel(&base),
        exec_git(
            &base,
            &["--no-optional-locks", "rev-parse", "HEAD"],
            5_000,
            None,
            None
        ),
        exec_git(&base, &status_args, 5_000, None, None),
    );

    let head_out = head_res.ok()?;
    let status_out = status_res.ok()?;
    if head_out.code != 0 || status_out.code != 0 {
        return None;
    }
    let head = String::from_utf8_lossy(&head_out.stdout).trim().to_string();
    let mut entries = parse_porcelain_z(&status_out.stdout);
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    let mut hasher = Sha256::new();
    hasher.update(format!("head:{head}\0").as_bytes());
    for entry in entries {
        if is_excluded_tree_path(&entry.path) {
            continue;
        }
        let full = git_root.join(&entry.path);
        match tokio::fs::symlink_metadata(&full).await {
            Ok(st) if st.file_type().is_symlink() => {
                let target = tokio::fs::read_link(&full)
                    .await
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default();
                hasher.update(format!("L:{}:{}:{target}\0", entry.xy, entry.path).as_bytes());
            }
            Ok(st) if st.is_file() && st.len() <= 512 * 1024 => {
                if let Ok(bytes) = tokio::fs::read(&full).await {
                    let content_hash = hex::encode(Sha256::digest(&bytes));
                    let (exec_bits, _) = metadata_exec_bits_and_ino(&st);
                    hasher.update(
                        format!("F:{}:{}:{exec_bits}:{content_hash}\0", entry.xy, entry.path)
                            .as_bytes(),
                    );
                } else {
                    hasher.update(format!("D:{}:{}\0", entry.xy, entry.path).as_bytes());
                }
            }
            Ok(st) => {
                let (_, ino) = metadata_exec_bits_and_ino(&st);
                let mtime_ms = metadata_mtime_ms(&st);
                hasher.update(
                    format!(
                        "M:{}:{}:{}:{mtime_ms}:{ino}\0",
                        entry.xy,
                        entry.path,
                        st.len()
                    )
                    .as_bytes(),
                );
            }
            Err(_) => {
                hasher.update(format!("D:{}:{}\0", entry.xy, entry.path).as_bytes());
            }
        }
    }
    Some(hex::encode(hasher.finalize()))
}

pub type ObserveSnapshotFn =
    Arc<dyn Fn(&Path) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;
pub type CaptureSyncTokenFn = Arc<dyn Fn(&Path) -> Option<String> + Send + Sync>;
pub type ResolveBaseBranchHeadFn =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;

struct PendingTrackedCheck {
    commands: Vec<ProjectCheckCommand>,
    start_epoch: u64,
}

struct TrackerInnerState {
    pending_calls: HashMap<String, PendingTrackedCheck>,
    active_mutating_calls: HashSet<String>,
    verified_by_check_id: HashMap<String, ReusableCheckResult>,
    in_flight_handles: Vec<tokio::task::JoinHandle<()>>,
    mutation_epoch: u64,
}

/// Tracks configured project check commands that pass (exit code 0) during a coding run
/// and anchors each passing result to the exact `codeTreeHash` captured right when the tool ended.
#[derive(Clone)]
pub struct AgentVerifiedCheckTracker {
    code_root: PathBuf,
    auto_check_commands: Arc<Vec<ProjectCheckCommand>>,
    observe_snapshot: ObserveSnapshotFn,
    capture_sync_token: Option<CaptureSyncTokenFn>,
    resolve_base_branch_head: Option<ResolveBaseBranchHeadFn>,
    state: Arc<Mutex<TrackerInnerState>>,
}

impl AgentVerifiedCheckTracker {
    pub fn new(
        code_root: PathBuf,
        auto_check_commands: Vec<ProjectCheckCommand>,
        observe_snapshot: Option<ObserveSnapshotFn>,
        capture_sync_token: Option<CaptureSyncTokenFn>,
        resolve_base_branch_head: Option<ResolveBaseBranchHeadFn>,
    ) -> Self {
        let observe_snapshot = observe_snapshot.unwrap_or_else(|| {
            Arc::new(|dir: &Path| {
                let dir = dir.to_path_buf();
                Box::pin(async move {
                    observe_git_snapshot(
                        &dir,
                        SnapshotOptions {
                            bypass_coalesce: true,
                        },
                    )
                    .await
                    .ok()
                    .flatten()
                    .map(|snap| snap.fingerprint)
                })
            })
        });
        Self {
            code_root,
            auto_check_commands: Arc::new(auto_check_commands),
            observe_snapshot,
            capture_sync_token,
            resolve_base_branch_head,
            state: Arc::new(Mutex::new(TrackerInnerState {
                pending_calls: HashMap::new(),
                active_mutating_calls: HashSet::new(),
                verified_by_check_id: HashMap::new(),
                in_flight_handles: Vec::new(),
                mutation_epoch: 0,
            })),
        }
    }

    pub fn observe_event(&self, ev: &RunTraceEventPayload) {
        if self.auto_check_commands.is_empty() {
            return;
        }
        match ev {
            RunTraceEventPayload::ToolStart {
                call_id,
                category,
                input_text,
                input_truncated,
                ..
            } => {
                let is_read_only =
                    matches!(category, RunToolCategory::Read | RunToolCategory::Search);
                if is_read_only {
                    return;
                }
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if *category == RunToolCategory::Write {
                    st.mutation_epoch += 1;
                    st.verified_by_check_id.clear();
                    if !call_id.is_empty() {
                        st.active_mutating_calls.insert(call_id.clone());
                    }
                    return;
                }

                let tool_cmd_meta =
                    if *category == RunToolCategory::Bash && *input_truncated != Some(true) {
                        extract_tool_command_meta(input_text.as_deref())
                    } else {
                        None
                    };
                let cwd_matches = tool_cmd_meta
                    .as_ref()
                    .and_then(|m| m.cwd.as_deref())
                    .is_none_or(|cwd| is_same_dir_as_code_root(cwd, &self.code_root));
                let bash_cmd = if cwd_matches {
                    tool_cmd_meta.as_ref().map(|m| m.command.as_str())
                } else {
                    None
                };
                let is_read_only_bash = bash_cmd
                    .is_some_and(|cmd| is_read_only_inspection_bash_command(cmd, &self.code_root));
                let matched = match bash_cmd {
                    Some(cmd) if !call_id.is_empty() => {
                        match_auto_check_commands(cmd, &self.code_root, &self.auto_check_commands)
                    }
                    _ => Vec::new(),
                };

                if !matched.is_empty() && st.active_mutating_calls.is_empty() {
                    let start_epoch = st.mutation_epoch;
                    st.pending_calls.insert(
                        call_id.clone(),
                        PendingTrackedCheck {
                            commands: matched,
                            start_epoch,
                        },
                    );
                    if !is_read_only_bash {
                        st.active_mutating_calls.insert(call_id.clone());
                    }
                } else if is_read_only_bash {
                    // Pure read-only inspection: do not track and do not bump `mutation_epoch`.
                } else {
                    st.mutation_epoch += 1;
                    if !call_id.is_empty() {
                        st.active_mutating_calls.insert(call_id.clone());
                    }
                }
            }
            RunTraceEventPayload::ToolEnd {
                call_id,
                category,
                is_error,
                exit_code,
                duration_ms,
                output,
                ..
            } => {
                let pending = {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    if !call_id.is_empty() {
                        st.active_mutating_calls.remove(call_id);
                    }
                    if *category == RunToolCategory::Write {
                        st.mutation_epoch += 1;
                        st.verified_by_check_id.clear();
                        return;
                    }
                    if call_id.is_empty() {
                        return;
                    }
                    let Some(pending) = st.pending_calls.remove(call_id) else {
                        return;
                    };
                    if *is_error == Some(true) || *exit_code != Some(0) {
                        return;
                    }
                    if pending.start_epoch != st.mutation_epoch
                        || !st.active_mutating_calls.is_empty()
                    {
                        return;
                    }
                    (pending, st.mutation_epoch)
                };

                let (pending, epoch_at_end) = pending;
                let sync_token_before = match &self.capture_sync_token {
                    Some(f) => f(&self.code_root),
                    None => capture_quick_tree_token_sync(&self.code_root),
                };
                let Some(sync_token_before) = sync_token_before else {
                    return;
                };

                let duration_ms_val = duration_ms.unwrap_or(0);
                let output_str = output.clone().unwrap_or_default();
                let ran_at = now_ms();

                let code_root = self.code_root.clone();
                let observe_snapshot = Arc::clone(&self.observe_snapshot);
                let capture_sync_token = self.capture_sync_token.clone();
                let resolve_base_branch_head = self.resolve_base_branch_head.clone();
                let state = Arc::clone(&self.state);
                let commands = pending.commands;

                let Ok(rt) = tokio::runtime::Handle::try_current() else {
                    return;
                };
                let handle = rt.spawn(async move {
                    let snap_fut = observe_snapshot(&code_root);
                    let base_fut: Pin<Box<dyn Future<Output = Option<String>> + Send>> =
                        match resolve_base_branch_head {
                            Some(f) => f(),
                            None => Box::pin(async { None }),
                        };
                    let (hash_opt, base_branch_head) = tokio::join!(snap_fut, base_fut);
                    let Some(hash) = hash_opt.filter(|h| !h.is_empty()) else {
                        return;
                    };
                    {
                        let st = state.lock().unwrap_or_else(|e| e.into_inner());
                        if st.mutation_epoch != epoch_at_end || !st.active_mutating_calls.is_empty()
                        {
                            return;
                        }
                    }
                    let sync_token_after = match capture_sync_token {
                        Some(f) => f(&code_root),
                        None => capture_quick_tree_token_async(&code_root).await,
                    };
                    if sync_token_after.as_deref() != Some(sync_token_before.as_str()) {
                        return;
                    }
                    let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
                    if st.mutation_epoch != epoch_at_end || !st.active_mutating_calls.is_empty() {
                        return;
                    }
                    for cmd in commands {
                        st.verified_by_check_id.insert(
                            cmd.id.clone(),
                            ReusableCheckResult {
                                code_tree_hash: hash.clone(),
                                base_branch_head: base_branch_head.clone(),
                                command: Some(cmd.command.trim().to_string()),
                                duration_ms: duration_ms_val,
                                output: output_str.clone(),
                                ran_at,
                            },
                        );
                    }
                });

                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                st.in_flight_handles.push(handle);
            }
            _ => {}
        }
    }

    pub async fn resolve_reusable_for_hash(
        &self,
        final_code_tree_hash: Option<&str>,
    ) -> HashMap<String, ReusableCheckResult> {
        let handles = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut st.in_flight_handles)
        };
        for handle in handles {
            let _ = handle.await;
        }
        let mut out = HashMap::new();
        let Some(final_hash) = final_code_tree_hash.filter(|s| !s.is_empty()) else {
            return out;
        };
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        for (check_id, entry) in &st.verified_by_check_id {
            if entry.code_tree_hash == final_hash {
                out.insert(check_id.clone(), entry.clone());
            }
        }
        out
    }
}
