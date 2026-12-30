//! Shared path canonicalization, Git ref/branch/remote validation, output sanitization,
//! UTF-8 truncation, and read-only project metadata helpers.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_protocol::{
    MANGOSTEEN_DIR, MangosteenError, MangosteenErrorCode, MangosteenResult, ProjectMetadata,
    SCHEMA_VERSION, TaskIndexFile, WorkspaceKind,
};
use regex::Regex;
use serde_json::{Map, Value, json};

pub const MAX_GIT_BRANCH_BYTES: usize = 1024;
pub const MAX_GIT_REF_BYTES: usize = 1280;

const MAX_PROJECT_META_BYTES: u64 = 256 * 1024;
const MAX_TASK_INDEX_BYTES: u64 = 4 * 1024 * 1024;

/// Returns current Unix timestamp in milliseconds.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Normalizes a Windows drive letter prefix (`c:\repo` -> `C:\repo`) and strips `\\?\` verbatim prefixes.
pub fn normalize_platform_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
        let bytes = stripped.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_lowercase()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            let mut normalized = String::with_capacity(stripped.len());
            normalized.push((bytes[0] as char).to_ascii_uppercase());
            normalized.push_str(&stripped[1..]);
            return PathBuf::from(normalized);
        }
        return PathBuf::from(stripped);
    }
    #[cfg(not(windows))]
    {
        path
    }
}

/// Resolves and validates the canonical project root directory (exact parity with `canonicalRoot`).
pub fn canonical_root(root: impl AsRef<Path>) -> MangosteenResult<PathBuf> {
    let root_path = root.as_ref();
    let raw = root_path.to_string_lossy();
    if raw.is_empty() || raw.bytes().any(|b| b <= 0x1f || b == 0x7f) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            "项目路径无效",
        ));
    }
    let resolved = fs::canonicalize(root_path)
        .map(normalize_platform_path)
        .map_err(|_| {
            MangosteenError::new(
                MangosteenErrorCode::InvalidPath,
                format!("项目目录不存在或无法访问: {}", root_path.display()),
            )
        })?;
    let meta = fs::metadata(&resolved).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("项目目录不存在或无法访问: {}", root_path.display()),
        )
    })?;
    if !meta.is_dir() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("项目路径不是目录: {}", root_path.display()),
        ));
    }
    Ok(resolved)
}

/// Computes a POSIX-style (`/`-separated) relative path from `from` to `to`,
/// matching Node's `path.relative(from, to).split(path.sep).join("/")`.
pub fn relative_posix_path(from: &Path, to: &Path) -> String {
    let from_comps: Vec<Component<'_>> = from.components().collect();
    let to_comps: Vec<Component<'_>> = to.components().collect();
    let mut common = 0;
    while common < from_comps.len()
        && common < to_comps.len()
        && from_comps[common] == to_comps[common]
    {
        common += 1;
    }
    let mut parts: Vec<String> = Vec::new();
    for comp in &from_comps[common..] {
        if matches!(comp, Component::Normal(_)) {
            parts.push("..".to_string());
        }
    }
    for comp in &to_comps[common..] {
        match comp {
            Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            Component::ParentDir => parts.push("..".to_string()),
            _ => {}
        }
    }
    parts.join("/")
}

/// Returns true if `s` matches `/^[0-9a-f]{7,64}$/i`.
pub fn is_valid_oid(s: &str) -> bool {
    let len = s.len();
    (7..=64).contains(&len) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Returns true if `s` matches `/^[0-9a-f]{40,64}$/i`.
pub fn is_full_oid(s: &str) -> bool {
    let len = s.len();
    (40..=64).contains(&len) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Validates a Git ref or branch-like identifier strictly according to `git-check-ref-format(1)`
/// without restricting to ASCII (native Unicode/Chinese supported), and rejecting leading `-`.
pub fn is_valid_git_ref_name(r: &str) -> bool {
    if r.is_empty() || r.len() > MAX_GIT_REF_BYTES {
        return false;
    }
    if r == "@" {
        return false;
    }
    if r.starts_with('-') || r.starts_with('/') || r.ends_with('/') || r.ends_with('.') {
        return false;
    }
    if r.contains("..") || r.contains("//") || r.contains("@{") {
        return false;
    }
    if r.bytes().any(|b| {
        b <= 0x20
            || b == 0x7f
            || matches!(b, b'~' | b'^' | b':' | b'?' | b'*' | b'[' | b'\\' | b']')
    }) {
        return false;
    }
    for component in r.split('/') {
        if component.is_empty() || component.starts_with('.') || component.ends_with(".lock") {
            return false;
        }
    }
    true
}

/// Validates a Git branch name according to `git check-ref-format --branch`.
pub fn is_valid_git_branch_name(branch: &str) -> bool {
    if branch == "HEAD" || branch.len() > MAX_GIT_BRANCH_BYTES {
        return false;
    }
    is_valid_git_ref_name(branch)
}

/// Validates and trims a Git branch name, returning `MangosteenError(InvalidInput)` on failure.
pub fn validate_git_branch_name(branch: &str) -> MangosteenResult<String> {
    let trimmed = branch.trim();
    if !is_valid_git_branch_name(trimmed) {
        let mut details = Map::new();
        details.insert(
            "messageKey".into(),
            Value::String("git.errInvalidBranch".into()),
        );
        details.insert("messageParams".into(), json!({ "branch": branch }));
        return Err(MangosteenError::with_details(
            MangosteenErrorCode::InvalidInput,
            format!("非法的 Git 分支名: {branch}"),
            details,
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates and trims a Git remote name (`GIT_REMOTE_RE`, excluding `"HEAD"`).
pub fn validate_git_remote_name(remote: &str) -> MangosteenResult<String> {
    let trimmed = remote.trim();
    let valid = !trimmed.is_empty()
        && trimmed.len() <= 64
        && trimmed != "HEAD"
        && !trimmed.starts_with('-')
        && !trimmed.starts_with('.')
        && !trimmed.ends_with('.')
        && !trimmed.ends_with(".lock")
        && !trimmed.contains("..")
        && !trimmed.contains("@{")
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));

    if !valid {
        let mut details = Map::new();
        details.insert(
            "messageKey".into(),
            Value::String("git.errInvalidRemote".into()),
        );
        details.insert("messageParams".into(), json!({ "remote": remote }));
        return Err(MangosteenError::with_details(
            MangosteenErrorCode::InvalidInput,
            format!("非法的 Git 远程仓库名称: {remote}"),
            details,
        ));
    }
    Ok(trimmed.to_string())
}

/// Truncates UTF-8 text to at most `max_bytes` without splitting multi-byte characters.
pub fn truncate_utf8(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

/// Strips ANSI sequences, redacts common credentials, and truncates safely by UTF-8 byte limit.
pub fn sanitize_output(raw: &str, max_bytes: usize) -> (String, bool) {
    static ANSI_RE: OnceLock<Regex> = OnceLock::new();
    static CTRL_RE: OnceLock<Regex> = OnceLock::new();
    static PRIVKEY_RE: OnceLock<Regex> = OnceLock::new();
    static BEARER_RE: OnceLock<Regex> = OnceLock::new();
    static SECRET_KV_RE: OnceLock<Regex> = OnceLock::new();
    static CRED_RE: OnceLock<Regex> = OnceLock::new();

    let ansi = ANSI_RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").unwrap());
    let ctrl = CTRL_RE.get_or_init(|| Regex::new(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]").unwrap());
    let privkey = PRIVKEY_RE.get_or_init(|| {
        Regex::new(
            r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
        )
        .unwrap()
    });
    let bearer =
        BEARER_RE.get_or_init(|| Regex::new(r"(?i)\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*").unwrap());
    let secret_kv = SECRET_KV_RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\b((?:api[_-]?key|access[_-]?token|token|password|secret|authorization)\s*[:=]\s*)[^\s,;'"`&]+"#,
        )
        .unwrap()
    });
    let cred = CRED_RE.get_or_init(|| {
        Regex::new(
            r"\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})",
        )
        .unwrap()
    });

    let s = ansi.replace_all(raw, "");
    let s = ctrl.replace_all(&s, " ");
    let s = privkey.replace_all(&s, "[PRIVATE KEY REDACTED]");
    let s = bearer.replace_all(&s, "${1}[REDACTED]");
    let s = secret_kv.replace_all(&s, "${1}[REDACTED]");
    let s = cred.replace_all(&s, "[CREDENTIAL REDACTED]");

    truncate_utf8(&s, max_bytes)
}

/// Approximates JS `String.prototype.localeCompare` default (UCA) ordering for file paths:
/// case-insensitive primary comparison with UCA punctuation weights (`_` < `-` < `.` < `/`),
/// breaking ties with lowercase before uppercase (`'a' < 'A'`).
pub fn js_locale_cmp(a: &str, b: &str) -> Ordering {
    fn primary_key(ch: char) -> u32 {
        match ch {
            '_' => 0x0010,
            '-' => 0x0011,
            ',' => 0x0012,
            ';' => 0x0013,
            ':' => 0x0014,
            '!' => 0x0015,
            '?' => 0x0016,
            '.' => 0x0017,
            '/' => 0x0018,
            '@' => 0x0019,
            '0'..='9' => 0x0020 + (ch as u32 - '0' as u32),
            'a'..='z' => 0x0040 + (ch as u32 - 'a' as u32),
            'A'..='Z' => 0x0040 + (ch as u32 - 'A' as u32),
            _ => 0x0100 + (ch.to_lowercase().next().unwrap_or(ch) as u32),
        }
    }
    fn case_tie(ch: char) -> u8 {
        if ch.is_ascii_lowercase() {
            0
        } else if ch.is_ascii_uppercase() {
            1
        } else {
            2
        }
    }

    let mut secondary = Ordering::Equal;
    let mut ia = a.chars();
    let mut ib = b.chars();
    loop {
        match (ia.next(), ib.next()) {
            (Some(ca), Some(cb)) => {
                let ord = primary_key(ca).cmp(&primary_key(cb));
                if ord != Ordering::Equal {
                    return ord;
                }
                if secondary == Ordering::Equal {
                    let tie = case_tie(ca).cmp(&case_tie(cb)).then_with(|| ca.cmp(&cb));
                    if tie != Ordering::Equal {
                        secondary = tie;
                    }
                }
            }
            (None, None) => return secondary,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
        }
    }
}

/// Reads `<root>/.mangosteen/project.json` if present and valid (matching `readProjectMetaOrNull`).
pub fn read_project_meta_or_null(root: &Path) -> Option<ProjectMetadata> {
    let mgs_dir = root.join(MANGOSTEEN_DIR);
    let mgs_lstat = fs::symlink_metadata(&mgs_dir).ok()?;
    if mgs_lstat.file_type().is_symlink() || !mgs_lstat.is_dir() {
        return None;
    }
    let meta_path = mgs_dir.join("project.json");
    let lstat = fs::symlink_metadata(&meta_path).ok()?;
    if lstat.file_type().is_symlink() || !lstat.is_file() || lstat.len() > MAX_PROJECT_META_BYTES {
        return None;
    }
    let raw = fs::read_to_string(&meta_path).ok()?;
    let meta: ProjectMetadata = serde_json::from_str(&raw).ok()?;
    if meta.schema_version != SCHEMA_VERSION {
        return None;
    }
    Some(meta)
}

/// Returns true if `<root>` is the built-in non-project general workspace.
pub fn is_general_workspace(root: &Path) -> bool {
    read_project_meta_or_null(root)
        .map(|meta| meta.kind == Some(WorkspaceKind::General))
        .unwrap_or(false)
}

/// Reads `<root>/.mangosteen/tasks/index.json` when the project is initialized, returning a map of
/// canonical worktree path -> `(task_id, task_title)`.
pub fn read_task_worktree_map(root: &Path) -> HashMap<PathBuf, (String, String)> {
    let mut map = HashMap::new();
    let Some(meta) = read_project_meta_or_null(root) else {
        return map;
    };
    if meta.schema_version != SCHEMA_VERSION {
        return map;
    }
    let index_path = root.join(MANGOSTEEN_DIR).join("tasks").join("index.json");
    let Ok(lstat) = fs::symlink_metadata(&index_path) else {
        return map;
    };
    if lstat.file_type().is_symlink() || !lstat.is_file() || lstat.len() > MAX_TASK_INDEX_BYTES {
        return map;
    }
    let Ok(raw) = fs::read_to_string(&index_path) else {
        return map;
    };
    let Ok(index) = serde_json::from_str::<TaskIndexFile>(&raw) else {
        return map;
    };
    for entry in index.tasks {
        if let Some(wt) = entry.worktree_path
            && let Ok(canon) = canonical_root(&wt)
        {
            map.insert(canon, (entry.id, entry.title));
        }
    }
    map
}
