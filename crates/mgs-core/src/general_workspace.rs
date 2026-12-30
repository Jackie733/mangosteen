//! Built-in non-project general conversation workspace bootstrap and per-task scratch sandbox files.
//!
//! Mirrors `src/core/general_workspace.ts`.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_protocol::{
    GENERAL_WORKSPACE_NAME, MangosteenError, MangosteenErrorCode, MangosteenResult, PrivacyMode,
    ProjectChecksConfig, ProjectMetadata, ProjectWorktreeConfig, SCHEMA_VERSION, WorkspaceKind,
};
use serde::{Deserialize, Serialize};

use crate::attachments::encode_rfc5987_value;
use crate::fs::{canonical_root, canonicalize_clean, create_dir_all_with_mode, resolve_safe_path};
use crate::task_store::{
    project_meta_path, read_project_meta_or_null, rebuild_task_index, tasks_index_path,
    write_project_meta,
};
use crate::validate::assert_task_id;

pub const GENERAL_PROJECT_META_ID: &str = "general-workspace";

const SCRATCH_SKIP_DIRS: &[&str] = &[".git", "node_modules", "__pycache__", ".venv", ".cache"];
const MAX_SCRATCH_DOWNLOAD_BYTES: u64 = 20 * 1024 * 1024;
const MAX_SCRATCH_TEXT_PREVIEW_BYTES: usize = 256 * 1024;
const MAX_SCRATCH_WALK_FILES: usize = 5_000;

fn lookup_scratch_image_mime(ext: &str) -> Option<&'static str> {
    match ext {
        ".png" => Some("image/png"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".gif" => Some("image/gif"),
        ".webp" => Some("image/webp"),
        _ => None,
    }
}

fn lookup_scratch_text_mime(ext: &str) -> Option<&'static str> {
    match ext {
        ".txt" | ".toml" | ".ts" | ".tsx" | ".jsx" | ".py" | ".sh" | ".sql" | ".go" | ".rs"
        | ".java" | ".c" | ".cpp" | ".h" | ".log" => Some("text/plain; charset=utf-8"),
        ".md" | ".markdown" => Some("text/markdown; charset=utf-8"),
        ".json" => Some("application/json; charset=utf-8"),
        ".jsonl" => Some("application/x-ndjson; charset=utf-8"),
        ".csv" => Some("text/csv; charset=utf-8"),
        ".tsv" => Some("text/tab-separated-values; charset=utf-8"),
        ".yaml" | ".yml" => Some("text/yaml; charset=utf-8"),
        ".xml" => Some("application/xml; charset=utf-8"),
        ".html" => Some("text/html; charset=utf-8"),
        ".css" => Some("text/css; charset=utf-8"),
        ".js" | ".mjs" => Some("text/javascript; charset=utf-8"),
        ".svg" => Some("image/svg+xml"),
        _ => None,
    }
}

pub fn resolve_hub_base_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("MANGOSTEEN_HUB_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            return if p.is_absolute() {
                p
            } else {
                std::env::current_dir().map(|cwd| cwd.join(&p)).unwrap_or(p)
            };
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".mangosteen-hub")
}

pub fn general_workspace_root() -> PathBuf {
    general_workspace_root_in_hub(&resolve_hub_base_dir())
}

pub fn general_workspace_root_in_hub(hub_dir: &Path) -> PathBuf {
    hub_dir.join("general")
}

pub fn general_scratch_root() -> PathBuf {
    general_scratch_root_in_hub(&resolve_hub_base_dir())
}

pub fn general_scratch_root_in_hub(hub_dir: &Path) -> PathBuf {
    hub_dir.join("scratch")
}

pub fn general_task_scratch_dir_path(task_id: &str) -> MangosteenResult<PathBuf> {
    general_task_scratch_dir_path_in_hub(&resolve_hub_base_dir(), task_id)
}

pub fn general_task_scratch_dir_path_in_hub(
    hub_dir: &Path,
    task_id: &str,
) -> MangosteenResult<PathBuf> {
    assert_task_id(task_id)?;
    Ok(general_scratch_root_in_hub(hub_dir).join(task_id))
}

pub fn ensure_general_task_scratch_dir(task_id: &str) -> MangosteenResult<PathBuf> {
    ensure_general_task_scratch_dir_in_hub(&resolve_hub_base_dir(), task_id)
}

pub fn ensure_general_task_scratch_dir_in_hub(
    hub_dir: &Path,
    task_id: &str,
) -> MangosteenResult<PathBuf> {
    assert_task_id(task_id)?;
    let scratch_root = general_scratch_root_in_hub(hub_dir);
    create_dir_all_with_mode(&scratch_root, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建临时沙箱根目录失败: {err}"),
        )
    })?;
    let canon_root = canonical_root(&scratch_root)?;
    let dir = resolve_safe_path(&canon_root, &[task_id])?;
    create_dir_all_with_mode(&dir, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建任务临时目录失败: {err}"),
        )
    })?;
    canonical_root(&dir)
}

pub fn remove_general_task_scratch_dir(task_id: &str) {
    remove_general_task_scratch_dir_in_hub(&resolve_hub_base_dir(), task_id);
}

pub fn remove_general_task_scratch_dir_in_hub(hub_dir: &Path, task_id: &str) {
    if assert_task_id(task_id).is_err() {
        return;
    }
    let scratch_root = general_scratch_root_in_hub(hub_dir);
    if !scratch_root.exists() {
        return;
    }
    if let Ok(canon_root) = canonical_root(&scratch_root)
        && let Ok(dir) = resolve_safe_path(&canon_root, &[task_id])
        && dir.exists()
    {
        let _ = fs::remove_dir_all(dir);
    }
}

pub fn resolve_workspace_kind(meta: Option<&ProjectMetadata>) -> WorkspaceKind {
    if meta.and_then(|m| m.kind) == Some(WorkspaceKind::General) {
        WorkspaceKind::General
    } else {
        WorkspaceKind::Project
    }
}

pub fn is_general_workspace_meta(meta: Option<&ProjectMetadata>) -> bool {
    meta.and_then(|m| m.kind) == Some(WorkspaceKind::General)
}

pub fn is_general_workspace(root: &Path) -> bool {
    read_project_meta_or_null(root)
        .ok()
        .flatten()
        .is_some_and(|meta| is_general_workspace_meta(Some(&meta)))
}

fn canonicalize_path_allow_non_existent(target_path: &Path) -> MangosteenResult<PathBuf> {
    let abs = if target_path.is_absolute() {
        target_path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(target_path))
            .unwrap_or_else(|_| target_path.to_path_buf())
    };
    if abs.exists() {
        return canonical_root(&abs);
    }
    let mut missing_parts: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = abs.as_path();
    while !cur.exists() {
        let Some(parent) = cur.parent() else {
            break;
        };
        if parent == cur {
            break;
        }
        if let Some(name) = cur.file_name() {
            missing_parts.push(name.to_os_string());
        }
        cur = parent;
    }
    let mut base = if cur.exists() {
        canonical_root(cur)?
    } else {
        cur.to_path_buf()
    };
    for part in missing_parts.into_iter().rev() {
        base.push(part);
    }
    Ok(base)
}

pub fn is_general_workspace_path(root: &Path) -> bool {
    is_general_workspace_path_in_hub(&resolve_hub_base_dir(), root)
}

pub fn is_general_workspace_path_in_hub(hub_dir: &Path, root: &Path) -> bool {
    let Ok(target) = canonicalize_path_allow_non_existent(root) else {
        return false;
    };
    let Ok(general_dir) =
        canonicalize_path_allow_non_existent(&general_workspace_root_in_hub(hub_dir))
    else {
        return false;
    };
    target == general_dir
}

#[derive(Debug, Clone)]
pub struct InitializedGeneralWorkspace {
    pub root: PathBuf,
    pub project: ProjectMetadata,
}

fn now_millis_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Lazily and idempotently initializes `<hubDir>/general/.mangosteen/project.json`
/// for the built-in non-project general conversation workspace.
pub fn ensure_general_workspace_initialized_sync() -> MangosteenResult<InitializedGeneralWorkspace>
{
    ensure_general_workspace_initialized_sync_in_hub(&resolve_hub_base_dir())
}

pub fn ensure_general_workspace_initialized_sync_in_hub(
    hub_dir: &Path,
) -> MangosteenResult<InitializedGeneralWorkspace> {
    let dir = general_workspace_root_in_hub(hub_dir);
    create_dir_all_with_mode(&dir, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建通用会话目录失败: {err}"),
        )
    })?;
    let base = canonical_root(&dir)?;
    let meta_path = project_meta_path(&base)?;
    let meta_exists = meta_path.exists();
    let existing = read_project_meta_or_null(&base)?;
    if let Some(proj) = existing {
        if proj.kind == Some(WorkspaceKind::General) {
            if !tasks_index_path(&base)?.exists() {
                rebuild_task_index(&base, None)?;
            }
            return Ok(InitializedGeneralWorkspace {
                root: base,
                project: proj,
            });
        }
        return Err(MangosteenError::new(
            MangosteenErrorCode::Conflict,
            format!(
                "目录 {} 已包含普通 Mangosteen 项目「{}」({})，拒绝覆写为内置通用会话空间",
                base.display(),
                proj.name,
                proj.project_id
            ),
        ));
    }
    if meta_exists {
        return Err(MangosteenError::new(
            MangosteenErrorCode::Conflict,
            format!(
                "目录 {} 已存在非通用会话的 .mangosteen/project.json，拒绝覆写为内置通用会话空间",
                base.display()
            ),
        ));
    }
    let now = now_millis_i64();
    let project = write_project_meta(
        &base,
        &ProjectMetadata {
            schema_version: SCHEMA_VERSION,
            project_id: GENERAL_PROJECT_META_ID.to_string(),
            kind: Some(WorkspaceKind::General),
            name: GENERAL_WORKSPACE_NAME.to_string(),
            privacy_mode: PrivacyMode::Local,
            output_language: None,
            shell: None,
            checks: Some(ProjectChecksConfig {
                commands: Vec::new(),
                fail_fast: None,
            }),
            github: None,
            worktree: Some(ProjectWorktreeConfig {
                enabled: Some(false),
                copy_files: None,
                setup_script: None,
                preview_command: None,
                auto_cleanup_idle_hours: Some(0),
            }),
            created_at: now,
            updated_at: now,
        },
    )?;
    if !tasks_index_path(&base)?.exists() {
        rebuild_task_index(&base, None)?;
    }
    Ok(InitializedGeneralWorkspace {
        root: base,
        project,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScratchFileEntry {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub is_text: bool,
    pub is_image: bool,
    pub mime_type: String,
}

/// Validates that `<hub>/scratch/<taskId>` is a real, non-symlink directory
/// strictly contained under the canonical scratch parent before following any path.
pub fn resolve_validated_task_scratch_dir(task_id: &str) -> MangosteenResult<Option<PathBuf>> {
    resolve_validated_task_scratch_dir_in_hub(&resolve_hub_base_dir(), task_id)
}

pub fn resolve_validated_task_scratch_dir_in_hub(
    hub_dir: &Path,
    task_id: &str,
) -> MangosteenResult<Option<PathBuf>> {
    assert_task_id(task_id)?;
    let scratch_base = general_scratch_root_in_hub(hub_dir);
    if !scratch_base.exists() {
        return Ok(None);
    }
    let canonical_scratch_base = canonical_root(&scratch_base)?;
    let safe_task_dir = resolve_safe_path(&canonical_scratch_base, &[task_id])?;
    let st = match fs::symlink_metadata(&safe_task_dir) {
        Ok(st) => st,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("无法读取临时目录元数据: {err}"),
            ));
        }
    };
    if st.file_type().is_symlink() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::SymlinkNotAllowed,
            "禁止读取符号链接临时目录",
        ));
    }
    if !st.is_dir() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            "临时文件目录路径不是目录",
        ));
    }
    let real_task_dir = canonicalize_clean(&safe_task_dir).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("无法解析临时目录路径: {err}"),
        )
    })?;
    if real_task_dir != safe_task_dir || !real_task_dir.starts_with(&canonical_scratch_base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::SymlinkNotAllowed,
            "临时文件目录越出受控沙箱根目录",
        ));
    }
    Ok(Some(real_task_dir))
}

fn classify_scratch_file(name: &str, file_path: &Path, size: u64) -> (bool, bool, String) {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_ascii_lowercase()))
        .unwrap_or_default();

    if let Some(mime) = lookup_scratch_image_mime(&ext) {
        return (false, true, mime.to_string());
    }
    if let Some(mime) = lookup_scratch_text_mime(&ext) {
        return (true, false, mime.to_string());
    }
    if ext == ".pdf" {
        return (false, false, "application/pdf".to_string());
    }
    if ext == ".zip" {
        return (false, false, "application/zip".to_string());
    }
    if size <= 64 * 1024
        && let Ok(mut f) = File::open(file_path)
    {
        let probe_len = (size as usize).min(4096);
        let mut probe = vec![0u8; probe_len];
        if let Ok(n) = f.read(&mut probe)
            && !probe[..n].contains(&0)
        {
            return (true, false, "text/plain; charset=utf-8".to_string());
        }
    }
    (false, false, "application/octet-stream".to_string())
}

fn metadata_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn list_general_task_scratch_files(
    task_id: &str,
    limit: usize,
) -> MangosteenResult<Vec<ScratchFileEntry>> {
    list_general_task_scratch_files_in_hub(&resolve_hub_base_dir(), task_id, limit)
}

pub fn list_general_task_scratch_files_in_hub(
    hub_dir: &Path,
    task_id: &str,
    limit: usize,
) -> MangosteenResult<Vec<ScratchFileEntry>> {
    let Some(root) = resolve_validated_task_scratch_dir_in_hub(hub_dir, task_id)? else {
        return Ok(Vec::new());
    };
    let cap = limit.clamp(1, 500);
    struct RawEntry {
        abs_file: PathBuf,
        rel_path: String,
        name: String,
        size: u64,
        mtime_ms: i64,
    }
    let mut raw_entries: Vec<RawEntry> = Vec::new();

    fn walk(abs_dir: &Path, rel_prefix: &str, raw_entries: &mut Vec<RawEntry>) {
        if raw_entries.len() >= MAX_SCRATCH_WALK_FILES {
            return;
        }
        let Ok(dirents) = fs::read_dir(abs_dir) else {
            return;
        };
        for d in dirents.flatten() {
            if raw_entries.len() >= MAX_SCRATCH_WALK_FILES {
                return;
            }
            let Ok(ft) = d.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name = d.file_name().to_string_lossy().into_owned();
            let path = d.path();
            if ft.is_dir() {
                if SCRATCH_SKIP_DIRS.contains(&name.as_str()) {
                    continue;
                }
                let next_prefix = if rel_prefix.is_empty() {
                    name
                } else {
                    format!("{rel_prefix}/{name}")
                };
                walk(&path, &next_prefix, raw_entries);
            } else if ft.is_file()
                && let Ok(st) = fs::symlink_metadata(&path)
                && !st.file_type().is_symlink()
                && st.is_file()
            {
                let rel_path = if rel_prefix.is_empty() {
                    name.clone()
                } else {
                    format!("{rel_prefix}/{name}")
                };
                raw_entries.push(RawEntry {
                    abs_file: path,
                    rel_path,
                    name,
                    size: st.len(),
                    mtime_ms: metadata_mtime_ms(&st),
                });
            }
        }
    }

    walk(&root, "", &mut raw_entries);
    raw_entries.sort_by(|a, b| {
        b.mtime_ms
            .cmp(&a.mtime_ms)
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    Ok(raw_entries
        .into_iter()
        .take(cap)
        .map(|item| {
            let (is_text, is_image, mime_type) =
                classify_scratch_file(&item.name, &item.abs_file, item.size);
            ScratchFileEntry {
                path: item.rel_path,
                name: item.name,
                size: item.size,
                mtime_ms: item.mtime_ms,
                is_text,
                is_image,
                mime_type,
            }
        })
        .collect())
}

#[derive(Debug, Clone, Default)]
pub struct ReadScratchFileOptions {
    pub download: bool,
    pub raw: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ReadScratchFileResult {
    pub entry: ScratchFileEntry,
    pub bytes: Vec<u8>,
    pub text: Option<String>,
    pub truncated: bool,
    pub headers: BTreeMap<String, String>,
}

pub fn read_general_task_scratch_file(
    task_id: &str,
    rel_path: &str,
    opts: ReadScratchFileOptions,
) -> MangosteenResult<ReadScratchFileResult> {
    read_general_task_scratch_file_in_hub(&resolve_hub_base_dir(), task_id, rel_path, opts)
}

pub fn read_general_task_scratch_file_in_hub(
    hub_dir: &Path,
    task_id: &str,
    rel_path: &str,
    opts: ReadScratchFileOptions,
) -> MangosteenResult<ReadScratchFileResult> {
    assert_task_id(task_id)?;
    let clean_rel = rel_path.trim().trim_start_matches('/');
    if clean_rel.is_empty() || clean_rel.contains('\0') {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "无效的文件路径",
        ));
    }
    let Some(root) = resolve_validated_task_scratch_dir_in_hub(hub_dir, task_id)? else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "当前会话暂无临时文件",
        ));
    };
    let segments: Vec<&str> = clean_rel.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "无效的文件路径",
        ));
    }
    let abs_file = resolve_safe_path(&root, &segments)?;
    let st = fs::symlink_metadata(&abs_file).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未找到文件: {clean_rel}"),
        )
    })?;
    if st.file_type().is_symlink() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::SymlinkNotAllowed,
            "禁止读取符号链接文件",
        ));
    }
    if !st.is_file() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "目标路径不是普通文件",
        ));
    }
    let real_file = canonicalize_clean(&abs_file).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未找到文件: {clean_rel}"),
        )
    })?;
    if !real_file.starts_with(&root) || real_file == root {
        return Err(MangosteenError::new(
            MangosteenErrorCode::SymlinkNotAllowed,
            "目标文件越出受控沙箱目录",
        ));
    }
    if st.len() > MAX_SCRATCH_DOWNLOAD_BYTES {
        return Err(MangosteenError::new(
            MangosteenErrorCode::PayloadTooLarge,
            "文件超过 20 MB 读取上限",
        ));
    }

    let name = abs_file
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let (is_text, is_image, mime_type) = classify_scratch_file(&name, &abs_file, st.len());
    let entry = ScratchFileEntry {
        path: segments.join("/"),
        name: name.clone(),
        size: st.len(),
        mtime_ms: metadata_mtime_ms(&st),
        is_text,
        is_image,
        mime_type: mime_type.clone(),
    };

    let wants_raw = opts.download || opts.raw;
    let mut truncated = false;
    let bytes = if !wants_raw && is_text && st.len() > MAX_SCRATCH_TEXT_PREVIEW_BYTES as u64 {
        let mut f = File::open(&abs_file).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("读取临时文件失败: {err}"),
            )
        })?;
        let mut buf = vec![0u8; MAX_SCRATCH_TEXT_PREVIEW_BYTES];
        let n = f.read(&mut buf).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("读取临时文件失败: {err}"),
            )
        })?;
        buf.truncate(n);
        truncated = true;
        buf
    } else {
        fs::read(&abs_file).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("读取临时文件失败: {err}"),
            )
        })?
    };

    let safe_ascii_raw: String = name
        .chars()
        .map(|c| {
            if (0x20..=0x7e).contains(&(c as u32)) && !matches!(c, '"' | '\\' | '\r' | '\n') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let safe_ascii_name = if safe_ascii_raw.is_empty() {
        "download".to_string()
    } else {
        safe_ascii_raw
    };
    let encoded_name = encode_rfc5987_value(&name);
    let disposition = if opts.download || (!is_image && !is_text) {
        "attachment"
    } else {
        "inline"
    };
    let mut headers = BTreeMap::new();
    headers.insert("Content-Type".into(), mime_type);
    headers.insert("X-Content-Type-Options".into(), "nosniff".into());
    headers.insert("Content-Security-Policy".into(), "sandbox".into());
    headers.insert("Cache-Control".into(), "no-store".into());
    headers.insert(
        "Content-Disposition".into(),
        format!("{disposition}; filename=\"{safe_ascii_name}\"; filename*=UTF-8''{encoded_name}"),
    );

    let text = if !wants_raw && is_text {
        Some(String::from_utf8_lossy(&bytes).into_owned())
    } else {
        None
    };

    Ok(ReadScratchFileResult {
        entry,
        bytes,
        text,
        truncated,
        headers,
    })
}
