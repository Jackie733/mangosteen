//! Safe attachment staging, claiming, direct raster archival, copying, serving, and worktree image preview.
//!
//! Mirrors `src/core/attachments.ts`.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_protocol::{
    AttachmentMeta, AttachmentSource, MANGOSTEEN_DIR, MAX_ATTACHMENT_BYTES,
    MAX_ATTACHMENT_CAPTION_CHARS, MAX_ATTACHMENT_NAME_CHARS, MAX_ATTACHMENT_TOTAL_BYTES,
    MAX_ATTACHMENTS_PER_ITEM, MangosteenError, MangosteenErrorCode, MangosteenResult,
};
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::fs::{
    AtomicWriteOptions, atomic_write_buffer, canonical_root, canonicalize_clean,
    create_dir_all_with_mode, read_json_strict, resolve_safe_path,
};
use crate::general_workspace::resolve_hub_base_dir;
use crate::validate::primitives::{SHA256_RE, as_safe_int, has_control_chars, truncate_utf8};

/// Allowed extension -> server MIME whitelist. SVG/HTML and executable types are disallowed for uploads.
pub const ATTACHMENT_MIME_BY_EXT: &[(&str, &str)] = &[
    ("png", "image/png"),
    ("jpeg", "image/jpeg"),
    ("jpg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("pdf", "application/pdf"),
    ("txt", "text/plain"),
    ("md", "text/markdown"),
    ("json", "application/json"),
    ("csv", "text/csv"),
    ("log", "text/plain"),
    ("zip", "application/zip"),
    ("ts", "text/plain"),
    ("tsx", "text/plain"),
    ("js", "text/plain"),
    ("jsx", "text/plain"),
    ("mjs", "text/plain"),
    ("cjs", "text/plain"),
    ("py", "text/plain"),
    ("rs", "text/plain"),
    ("go", "text/plain"),
    ("java", "text/plain"),
    ("kt", "text/plain"),
    ("c", "text/plain"),
    ("cpp", "text/plain"),
    ("h", "text/plain"),
    ("hpp", "text/plain"),
    ("sql", "text/plain"),
    ("yaml", "text/plain"),
    ("yml", "text/plain"),
    ("toml", "text/plain"),
    ("xml", "text/plain"),
    ("diff", "text/plain"),
    ("patch", "text/plain"),
    ("sh", "text/plain"),
    ("css", "text/plain"),
    ("scss", "text/plain"),
    ("har", "application/json"),
];

const WORKTREE_IMAGE_MIME_BY_EXT: &[(&str, &str)] = &[
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("svg", "image/svg+xml"),
];

pub const ATTACHMENT_STAGING_TTL_MS: i64 = 24 * 60 * 60 * 1000;

static ATTACHMENT_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^ATT-[A-Za-z0-9][A-Za-z0-9._-]{0,59}$").expect("valid regex"));

static WHITESPACE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").expect("valid regex"));

fn lookup_attachment_mime(ext: &str) -> Option<&'static str> {
    ATTACHMENT_MIME_BY_EXT
        .iter()
        .find_map(|(k, v)| (*k == ext).then_some(*v))
}

fn lookup_worktree_image_mime(ext: &str) -> Option<&'static str> {
    WORKTREE_IMAGE_MIME_BY_EXT
        .iter()
        .find_map(|(k, v)| (*k == ext).then_some(*v))
}

pub fn is_attachment_id(value: &str) -> bool {
    ATTACHMENT_ID_RE.is_match(value)
}

/// Extracts lowercase extension; returns empty string if none (or leading dot only).
pub fn attachment_extension(name: &str) -> String {
    let normalized = name.replace('\\', "/");
    let base = normalized.rsplit('/').next().unwrap_or("");
    match base.rfind('.') {
        Some(dot) if dot > 0 && dot + 1 < base.len() => base[dot + 1..].to_ascii_lowercase(),
        _ => String::new(),
    }
}

/// Sanitizes an untrusted filename for display only; disk names are always server-generated.
pub fn normalize_attachment_name(raw: &str) -> String {
    let normalized_slashes = raw.replace('\\', "/");
    let without_path = normalized_slashes.rsplit('/').next().unwrap_or("");
    let stripped: String = without_path
        .chars()
        .filter(|&c| !matches!(c as u32, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f))
        .collect();
    let mut name = WHITESPACE_RE.replace_all(&stripped, " ").trim().to_string();
    if name.is_empty() {
        name = "attachment".to_string();
    }
    let ext = attachment_extension(&name);
    let suffix = if ext.is_empty() {
        String::new()
    } else {
        format!(".{ext}")
    };
    let mut base = if suffix.is_empty() {
        name.clone()
    } else {
        name[..name.len() - suffix.len()].to_string()
    };
    if base.is_empty() {
        base = "attachment".to_string();
    }
    let suffix_bytes = suffix.len();
    let max_base_bytes = MAX_ATTACHMENT_NAME_CHARS
        .saturating_sub(suffix_bytes)
        .max(1);
    if base.len() > max_base_bytes {
        let (truncated, _) = truncate_utf8(&base, max_base_bytes);
        let trimmed = truncated.trim();
        base = if trimmed.is_empty() {
            "attachment".to_string()
        } else {
            trimmed.to_string()
        };
    }
    let candidate = format!("{base}{suffix}");
    if candidate.len() > MAX_ATTACHMENT_NAME_CHARS {
        let safe_suffix = if suffix_bytes < MAX_ATTACHMENT_NAME_CHARS {
            suffix.as_str()
        } else {
            ""
        };
        let fallback_budget = MAX_ATTACHMENT_NAME_CHARS
            .saturating_sub(safe_suffix.len())
            .max(1);
        let stem = &"attachment"[..fallback_budget.min("attachment".len())];
        return format!("{stem}{safe_suffix}");
    }
    candidate
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DetectedRasterFormat {
    pub mime_type: &'static str,
    pub ext: &'static str,
}

/// Validates common raster bitmap magic bytes (PNG, JPEG, GIF87a/89a, WebP).
pub fn detect_raster_image_format(bytes: &[u8]) -> Option<DetectedRasterFormat> {
    if bytes.len() < 12 {
        return None;
    }
    if bytes[..8] == [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] {
        return Some(DetectedRasterFormat {
            mime_type: "image/png",
            ext: "png",
        });
    }
    if bytes[..3] == [0xff, 0xd8, 0xff] {
        return Some(DetectedRasterFormat {
            mime_type: "image/jpeg",
            ext: "jpg",
        });
    }
    if &bytes[..4] == b"GIF8" && (bytes[4] == b'7' || bytes[4] == b'9') && bytes[5] == b'a' {
        return Some(DetectedRasterFormat {
            mime_type: "image/gif",
            ext: "gif",
        });
    }
    if &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(DetectedRasterFormat {
            mime_type: "image/webp",
            ext: "webp",
        });
    }
    None
}

pub fn normalize_attachment_caption(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let cleaned: String = raw
        .chars()
        .filter(|&c| !matches!(c as u32, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f))
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() <= MAX_ATTACHMENT_CAPTION_CHARS {
        return Some(trimmed.to_string());
    }
    let ellipsis = "…";
    let budget = MAX_ATTACHMENT_CAPTION_CHARS.saturating_sub(ellipsis.len());
    let (head, _) = truncate_utf8(trimmed, budget);
    let result = format!("{}{ellipsis}", head.trim_end());
    (result.len() <= MAX_ATTACHMENT_CAPTION_CHARS).then_some(result)
}

/// Resolves MIME type from filename extension; rejects non-whitelisted types.
pub fn attachment_mime_type(name: &str) -> MangosteenResult<&'static str> {
    let ext = attachment_extension(name);
    if let Some(mime) = lookup_attachment_mime(&ext) {
        return Ok(mime);
    }
    let images: Vec<&str> = ATTACHMENT_MIME_BY_EXT
        .iter()
        .filter(|(_, m)| m.starts_with("image/"))
        .map(|(e, _)| *e)
        .collect();
    let files: Vec<&str> = ATTACHMENT_MIME_BY_EXT
        .iter()
        .filter(|(_, m)| !m.starts_with("image/"))
        .map(|(e, _)| *e)
        .collect();
    let ext_label = if ext.is_empty() {
        "(无扩展名)"
    } else {
        ext.as_str()
    };
    Err(MangosteenError::new(
        MangosteenErrorCode::InvalidInput,
        format!(
            "不支持的附件类型: .{ext_label}；仅允许图片 {} 与文件 {}",
            images.join("/"),
            files.join("/")
        ),
    ))
}

pub fn attachment_file_name(meta: &AttachmentMeta) -> MangosteenResult<String> {
    let ext = attachment_extension(&meta.name);
    let Some(mime) = lookup_attachment_mime(&ext) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("附件 {} 的类型元数据损坏", meta.id),
        ));
    };
    if mime != meta.mime_type {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("附件 {} 的类型元数据损坏", meta.id),
        ));
    }
    Ok(format!("{}.{ext}", meta.id))
}

pub fn format_attachment_size(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    if bytes < 1024 * 1024 {
        return format!("{:.1} KB", bytes as f64 / 1024.0);
    }
    format!("{:.2} MB", bytes as f64 / (1024.0 * 1024.0))
}

/// Task attachment directory: `<root>/.mangosteen/tasks/<taskId>/attachments`.
pub fn task_attachments_dir(root: &Path, task_id: &str) -> MangosteenResult<PathBuf> {
    resolve_safe_path(root, &[MANGOSTEEN_DIR, "tasks", task_id, "attachments"])
}

pub fn attachments_staging_root() -> PathBuf {
    attachments_staging_root_in_hub(&resolve_hub_base_dir())
}

pub fn attachments_staging_root_in_hub(hub_dir: &Path) -> PathBuf {
    hub_dir.join("uploads")
}

fn assert_attachment_set_within_limits(
    metas: &[AttachmentMeta],
    label: &str,
) -> MangosteenResult<()> {
    if metas.len() > MAX_ATTACHMENTS_PER_ITEM {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!(
                "{label}最多 {MAX_ATTACHMENTS_PER_ITEM} 个，当前 {} 个",
                metas.len()
            ),
        ));
    }
    let total: u64 = metas.iter().map(|m| m.size).sum();
    if total > MAX_ATTACHMENT_TOTAL_BYTES as u64 {
        return Err(MangosteenError::new(
            MangosteenErrorCode::PayloadTooLarge,
            format!(
                "{label}合计大小超过 {} 上限",
                format_attachment_size(MAX_ATTACHMENT_TOTAL_BYTES as u64)
            ),
        ));
    }
    Ok(())
}

fn is_safe_display_name(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= MAX_ATTACHMENT_NAME_CHARS
        && !has_control_chars(value)
}

/// Defensively validates untrusted attachment metadata arrays (rejects unknown keys, bad MIME, duplicate IDs).
pub fn normalize_attachments(raw: Option<&Value>) -> MangosteenResult<Option<Vec<AttachmentMeta>>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let Some(arr) = raw.as_array() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "attachments 字段必须是数组",
        ));
    };
    let mut ids = HashSet::new();
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(obj) = entry.as_object() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "attachments 中的记录必须是对象",
            ));
        };
        if obj.keys().any(|k| {
            !matches!(
                k.as_str(),
                "id" | "name" | "mimeType" | "size" | "sha256" | "addedAt" | "source" | "caption"
            )
        }) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "attachments 记录包含未知字段",
            ));
        }

        let Some(id) = obj.get("id").and_then(Value::as_str) else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "attachments 记录字段损坏",
            ));
        };
        let Some(name) = obj.get("name").and_then(Value::as_str) else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "attachments 记录字段损坏",
            ));
        };
        let Some(mime_type) = obj.get("mimeType").and_then(Value::as_str) else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "attachments 记录字段损坏",
            ));
        };
        let Some(size) = obj.get("size").and_then(as_safe_int) else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "attachments 记录字段损坏",
            ));
        };
        let Some(sha256) = obj.get("sha256").and_then(Value::as_str) else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "attachments 记录字段损坏",
            ));
        };
        let Some(added_at) = obj.get("addedAt").and_then(as_safe_int) else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "attachments 记录字段损坏",
            ));
        };
        let source = match obj.get("source") {
            None => None,
            Some(v) => match v.as_str() {
                Some("user") => Some(AttachmentSource::User),
                Some("assistant") => Some(AttachmentSource::Assistant),
                _ => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CorruptRecord,
                        "attachments 记录字段损坏",
                    ));
                }
            },
        };
        let caption = match obj.get("caption") {
            None => None,
            Some(v) => match v.as_str() {
                Some(s)
                    if !has_control_chars(s)
                        && s.chars().count() <= MAX_ATTACHMENT_CAPTION_CHARS =>
                {
                    if s.trim().is_empty() {
                        None
                    } else {
                        Some(s.to_string())
                    }
                }
                _ => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::CorruptRecord,
                        "attachments 记录字段损坏",
                    ));
                }
            },
        };

        if !is_attachment_id(id)
            || !is_safe_display_name(name)
            || size < 0
            || (size as usize) > MAX_ATTACHMENT_BYTES
            || !SHA256_RE.is_match(sha256)
            || added_at < 0
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "attachments 记录字段损坏",
            ));
        }
        let ext = attachment_extension(name);
        let expected_mime = lookup_attachment_mime(&ext);
        if expected_mime != Some(mime_type) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("附件 {id} 的文件名或 MIME 不在白名单内"),
            ));
        }
        if !ids.insert(id.to_string()) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("附件 ID 重复: {id}"),
            ));
        }
        out.push(AttachmentMeta {
            id: id.to_string(),
            name: name.to_string(),
            mime_type: mime_type.to_string(),
            size: size as u64,
            sha256: sha256.to_string(),
            added_at,
            source,
            caption,
        });
    }
    assert_attachment_set_within_limits(&out, "附件")?;
    Ok(Some(out))
}

fn now_millis_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn encode_base36(mut value: u64) -> String {
    if value == 0 {
        return "0".to_string();
    }
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut chars = Vec::new();
    while value > 0 {
        chars.push(DIGITS[(value % 36) as usize] as char);
        value /= 36;
    }
    chars.into_iter().rev().collect()
}

fn generate_attachment_candidate_id(now_ms: i64) -> String {
    let ts = encode_base36(now_ms.max(0) as u64);
    let rand_hex = hex::encode(&Uuid::new_v4().as_bytes()[..3]);
    format!("ATT-{ts}-{rand_hex}")
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

/// Lazily sweeps staged upload directories older than [`ATTACHMENT_STAGING_TTL_MS`].
pub fn sweep_staged_uploads(now_ms: Option<i64>) -> usize {
    sweep_staged_uploads_in_hub(&resolve_hub_base_dir(), now_ms)
}

pub fn sweep_staged_uploads_in_hub(hub_dir: &Path, now_ms: Option<i64>) -> usize {
    let root = attachments_staging_root_in_hub(hub_dir);
    if !root.exists() {
        return 0;
    }
    let now = now_ms.unwrap_or_else(now_millis_i64);
    let mut removed = 0usize;
    let Ok(entries) = fs::read_dir(&root) else {
        return 0;
    };
    for entry in entries.flatten() {
        let dir = entry.path();
        let Ok(stat) = fs::symlink_metadata(&dir) else {
            continue;
        };
        if stat.file_type().is_symlink() {
            if fs::remove_file(&dir).is_ok() {
                removed += 1;
            }
            continue;
        }
        if !stat.is_dir() {
            continue;
        }
        let mtime_ms = stat
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if now.saturating_sub(mtime_ms) > ATTACHMENT_STAGING_TTL_MS
            && fs::remove_dir_all(&dir).is_ok()
        {
            removed += 1;
        }
    }
    removed
}

#[derive(Debug, Clone)]
pub struct StageUploadInput {
    pub name: String,
    pub bytes: Vec<u8>,
}

/// Validates and stages uploaded files under `<hubDir>/uploads/`.
pub fn stage_upload(files: &[StageUploadInput]) -> MangosteenResult<Vec<AttachmentMeta>> {
    stage_upload_in_hub(&resolve_hub_base_dir(), files)
}

pub fn stage_upload_in_hub(
    hub_dir: &Path,
    files: &[StageUploadInput],
) -> MangosteenResult<Vec<AttachmentMeta>> {
    if files.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "请选择至少一个附件文件",
        ));
    }
    if files.len() > MAX_ATTACHMENTS_PER_ITEM {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!(
                "单次最多上传 {MAX_ATTACHMENTS_PER_ITEM} 个附件，当前 {} 个",
                files.len()
            ),
        ));
    }

    let now = now_millis_i64();
    let mut prepared = Vec::with_capacity(files.len());
    let mut total: usize = 0;
    for file in files {
        let name = normalize_attachment_name(&file.name);
        let mime_type = attachment_mime_type(&name)?;
        if file.bytes.len() > MAX_ATTACHMENT_BYTES {
            return Err(MangosteenError::new(
                MangosteenErrorCode::PayloadTooLarge,
                format!(
                    "文件 {name} 超过单文件 {} 上限",
                    format_attachment_size(MAX_ATTACHMENT_BYTES as u64)
                ),
            ));
        }
        total = total.saturating_add(file.bytes.len());
        prepared.push((name, mime_type, &file.bytes));
    }
    if total > MAX_ATTACHMENT_TOTAL_BYTES {
        return Err(MangosteenError::new(
            MangosteenErrorCode::PayloadTooLarge,
            format!(
                "附件合计大小超过 {} 上限",
                format_attachment_size(MAX_ATTACHMENT_TOTAL_BYTES as u64)
            ),
        ));
    }

    sweep_staged_uploads_in_hub(hub_dir, Some(now));
    let root = attachments_staging_root_in_hub(hub_dir);
    create_dir_all_with_mode(&root, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建附件暂存目录失败: {err}"),
        )
    })?;
    let staging_root = canonical_root(&root)?;
    let mut created: Vec<PathBuf> = Vec::new();
    let mut metas: Vec<AttachmentMeta> = Vec::with_capacity(prepared.len());

    let res: MangosteenResult<()> = (|| {
        for (name, mime_type, bytes) in prepared {
            let mut id = String::new();
            for _ in 0..8 {
                let candidate = generate_attachment_candidate_id(now);
                if !staging_root.join(&candidate).exists() {
                    id = candidate;
                    break;
                }
            }
            if id.is_empty() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    "无法生成唯一附件 ID，请重试",
                ));
            }
            let dir = resolve_safe_path(&staging_root, &[&id])?;
            fs::create_dir(&dir).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("创建暂存子目录失败: {err}"),
                )
            })?;
            let _ = crate::fs::chmod_best_effort(&dir, 0o700);
            created.push(dir.clone());

            let ext = attachment_extension(&name);
            let file_name = format!("{id}.{ext}");
            let meta = AttachmentMeta {
                id,
                name,
                mime_type: mime_type.to_string(),
                size: bytes.len() as u64,
                sha256: sha256_hex(bytes),
                added_at: now,
                source: None,
                caption: None,
            };
            atomic_write_buffer(
                &resolve_safe_path(&dir, &[&file_name])?,
                bytes,
                AtomicWriteOptions::with_mode(0o600),
            )?;
            let mut meta_json = serde_json::to_string_pretty(&meta).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("附件元数据序列化失败: {err}"),
                )
            })?;
            meta_json.push('\n');
            atomic_write_buffer(
                &resolve_safe_path(&dir, &["meta.json"])?,
                meta_json.as_bytes(),
                AtomicWriteOptions::with_mode(0o600),
            )?;
            metas.push(meta);
        }
        Ok(())
    })();

    if let Err(err) = res {
        for dir in created {
            let _ = fs::remove_dir_all(dir);
        }
        return Err(err);
    }
    Ok(metas)
}

struct StagedEntry {
    meta: AttachmentMeta,
    dir: PathBuf,
    file_path: PathBuf,
}

fn read_staged_meta_in_hub(hub_dir: &Path, id: &str) -> MangosteenResult<StagedEntry> {
    if !is_attachment_id(id) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效的附件 ID: {id}"),
        ));
    }
    let root = attachments_staging_root_in_hub(hub_dir);
    if !root.exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "附件暂存区不存在或附件已过期",
        ));
    }
    let staging_root = canonical_root(&root)?;
    let dir = staging_root.join(id);
    let Ok(dir_stat) = fs::symlink_metadata(&dir) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "附件不存在或已过期，请重新上传",
        ));
    };
    if dir_stat.file_type().is_symlink() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "附件不存在或已过期，请重新上传",
        ));
    }
    let meta_path = resolve_safe_path(&staging_root, &[id, "meta.json"])?;
    if !meta_path.exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "附件元数据已过期，请重新上传",
        ));
    }
    let parsed: Value = read_json_strict(&meta_path, 16 * 1024)?;
    let metas = normalize_attachments(Some(&Value::Array(vec![parsed])))?;
    let meta = metas.and_then(|mut v| v.pop()).filter(|m| m.id == id);
    let Some(meta) = meta else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "附件暂存元数据损坏",
        ));
    };
    let file_name = attachment_file_name(&meta)?;
    let file_path = resolve_safe_path(&staging_root, &[id, &file_name])?;
    if !file_path.exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "附件文件不存在或已过期，请重新上传",
        ));
    }
    Ok(StagedEntry {
        meta,
        dir,
        file_path,
    })
}

pub fn validate_staged_attachment_ids(ids: &[String]) -> MangosteenResult<Vec<AttachmentMeta>> {
    validate_staged_attachment_ids_in_hub(&resolve_hub_base_dir(), ids)
}

pub fn validate_staged_attachment_ids_in_hub(
    hub_dir: &Path,
    ids: &[String],
) -> MangosteenResult<Vec<AttachmentMeta>> {
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for id in ids {
        if seen.insert(id.as_str()) {
            unique.push(id.as_str());
        }
    }
    let mut metas = Vec::with_capacity(unique.len());
    for id in unique {
        metas.push(read_staged_meta_in_hub(hub_dir, id)?.meta);
    }
    assert_attachment_set_within_limits(&metas, "附件")?;
    Ok(metas)
}

pub fn discard_staged_attachments(ids: &[String]) {
    discard_staged_attachments_in_hub(&resolve_hub_base_dir(), ids);
}

pub fn discard_staged_attachments_in_hub(hub_dir: &Path, ids: &[String]) {
    let root = attachments_staging_root_in_hub(hub_dir);
    if !root.exists() {
        return;
    }
    for id in ids {
        if !is_attachment_id(id) {
            continue;
        }
        let _ = fs::remove_dir_all(root.join(id));
    }
}

fn ensure_dir(dir: &Path) -> MangosteenResult<PathBuf> {
    create_dir_all_with_mode(dir, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建附件目录失败 {}: {err}", dir.display()),
        )
    })?;
    canonical_root(dir)
}

fn move_file(source: &Path, target: &Path) -> MangosteenResult<()> {
    match fs::rename(source, target) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::CrossesDevices || is_exdev(&err) => {
            fs::copy(source, target).map_err(|e| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("跨设备复制附件失败: {e}"),
                )
            })?;
            fs::remove_file(source).map_err(|e| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("清理暂存附件失败: {e}"),
                )
            })?;
            Ok(())
        }
        Err(err) => Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("移动附件失败: {err}"),
        )),
    }
}

fn is_exdev(err: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        err.raw_os_error() == Some(libc::EXDEV)
    }
    #[cfg(not(unix))]
    {
        let _ = err;
        false
    }
}

#[derive(Debug, Clone)]
pub struct StoreDirectAttachmentInput<'a> {
    pub name: &'a str,
    pub bytes: &'a [u8],
    pub source: Option<AttachmentSource>,
    pub caption: Option<&'a str>,
    pub existing: &'a [AttachmentMeta],
    pub require_raster_image: bool,
    pub allow_create: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreDirectAttachmentResult {
    pub meta: AttachmentMeta,
    pub reused: bool,
}

/// Server-controlled direct attachment archival (raster magic-byte verification + sha256 dedup).
pub fn store_direct_attachment(
    target_dir: &Path,
    input: StoreDirectAttachmentInput<'_>,
) -> MangosteenResult<StoreDirectAttachmentResult> {
    if input.bytes.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "附件内容为空",
        ));
    }
    if input.bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(MangosteenError::new(
            MangosteenErrorCode::PayloadTooLarge,
            format!(
                "文件超过单文件 {} 上限",
                format_attachment_size(MAX_ATTACHMENT_BYTES as u64)
            ),
        ));
    }

    let detected = detect_raster_image_format(input.bytes);
    let mut name = normalize_attachment_name(input.name);
    let mut ext = attachment_extension(&name);
    let mut mime_type = lookup_attachment_mime(&ext);

    if input.require_raster_image || mime_type.is_some_and(|m| m.starts_with("image/")) {
        let Some(det) = detected else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("文件 {name} 不是有效的 PNG/JPEG/GIF/WebP 图片"),
            ));
        };
        if mime_type != Some(det.mime_type) {
            let base = if !ext.is_empty() && name.len() > ext.len() + 1 {
                &name[..name.len() - ext.len() - 1]
            } else {
                name.as_str()
            };
            let stem = if base.is_empty() { "image" } else { base };
            name = normalize_attachment_name(&format!("{stem}.{}", det.ext));
            ext = det.ext.to_string();
            mime_type = Some(det.mime_type);
        }
    } else if mime_type.is_none() {
        let ext_label = if ext.is_empty() {
            "(无扩展名)"
        } else {
            ext.as_str()
        };
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("不支持的附件类型: .{ext_label}"),
        ));
    }

    let mime_type = mime_type.unwrap();
    let sha256 = sha256_hex(input.bytes);
    let target = ensure_dir(target_dir)?;
    let caption = normalize_attachment_caption(input.caption);

    if let Some(dup) = input
        .existing
        .iter()
        .find(|m| m.sha256 == sha256 && m.mime_type == mime_type)
    {
        let existing_path = resolve_safe_path(&target, &[&attachment_file_name(dup)?])?;
        if existing_path.exists() {
            let mut meta = dup.clone();
            if meta.caption.is_none() && caption.is_some() {
                meta.caption = caption;
            }
            return Ok(StoreDirectAttachmentResult { meta, reused: true });
        }
    }

    if !input.allow_create {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "已达单任务附件数量上限",
        ));
    }

    let now = now_millis_i64();
    let mut id = String::new();
    for _ in 0..8 {
        let candidate = generate_attachment_candidate_id(now);
        let candidate_file = resolve_safe_path(&target, &[&format!("{candidate}.{ext}")])?;
        if !candidate_file.exists() {
            id = candidate;
            break;
        }
    }
    if id.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "无法生成唯一附件 ID，请重试",
        ));
    }

    let meta = AttachmentMeta {
        id: id.clone(),
        name,
        mime_type: mime_type.to_string(),
        size: input.bytes.len() as u64,
        sha256,
        added_at: now,
        source: input.source,
        caption,
    };
    atomic_write_buffer(
        &resolve_safe_path(&target, &[&format!("{id}.{ext}")])?,
        input.bytes,
        AtomicWriteOptions::with_mode(0o600),
    )?;
    Ok(StoreDirectAttachmentResult {
        meta,
        reused: false,
    })
}

/// Claims staged attachments into `target_dir`, re-validating merged item count and total size limits.
pub fn claim_attachments(
    attachment_ids: &[String],
    target_dir: &Path,
    existing: &[AttachmentMeta],
) -> MangosteenResult<Vec<AttachmentMeta>> {
    claim_attachments_in_hub(
        &resolve_hub_base_dir(),
        attachment_ids,
        target_dir,
        existing,
    )
}

pub fn claim_attachments_in_hub(
    hub_dir: &Path,
    attachment_ids: &[String],
    target_dir: &Path,
    existing: &[AttachmentMeta],
) -> MangosteenResult<Vec<AttachmentMeta>> {
    let mut unique_ids: Vec<&str> = Vec::new();
    for raw in attachment_ids {
        if !is_attachment_id(raw) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                format!("附件不存在或已过期: {raw}"),
            ));
        }
        if !unique_ids.contains(&raw.as_str()) {
            unique_ids.push(raw.as_str());
        }
    }
    if unique_ids.is_empty() {
        return Ok(Vec::new());
    }
    if existing.len() + unique_ids.len() > MAX_ATTACHMENTS_PER_ITEM {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!(
                "单条记录最多 {MAX_ATTACHMENTS_PER_ITEM} 个附件，已有 {} 个，无法再添加 {} 个",
                existing.len(),
                unique_ids.len()
            ),
        ));
    }

    let mut staged = Vec::with_capacity(unique_ids.len());
    for id in &unique_ids {
        staged.push(read_staged_meta_in_hub(hub_dir, id)?);
    }

    let merged_bytes: u64 = existing.iter().map(|m| m.size).sum::<u64>()
        + staged.iter().map(|s| s.meta.size).sum::<u64>();
    if merged_bytes > MAX_ATTACHMENT_TOTAL_BYTES as u64 {
        return Err(MangosteenError::new(
            MangosteenErrorCode::PayloadTooLarge,
            format!(
                "附件合计大小超过 {} 上限",
                format_attachment_size(MAX_ATTACHMENT_TOTAL_BYTES as u64)
            ),
        ));
    }
    if existing.iter().any(|m| unique_ids.contains(&m.id.as_str())) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "附件 ID 已存在于目标记录",
        ));
    }

    let target = ensure_dir(target_dir)?;
    let mut moved: Vec<PathBuf> = Vec::new();
    let mut result: Vec<AttachmentMeta> = Vec::with_capacity(staged.len());
    let move_res: MangosteenResult<()> = (|| {
        for item in &staged {
            let dest = resolve_safe_path(&target, &[&attachment_file_name(&item.meta)?])?;
            if dest.exists() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("目标位置已存在同名附件: {}", item.meta.id),
                ));
            }
            move_file(&item.file_path, &dest)?;
            moved.push(dest);
            result.push(item.meta.clone());
        }
        Ok(())
    })();

    if let Err(err) = move_res {
        for dest in moved {
            let _ = fs::remove_file(dest);
        }
        return Err(err);
    }
    for item in staged {
        let _ = fs::remove_dir_all(item.dir);
    }
    Ok(result)
}

/// Copies verified attachments from `source_dir` to `target_dir` with SHA-256 verification and rollback.
pub fn copy_attachments(
    source_dir: &Path,
    metas: &[AttachmentMeta],
    target_dir: &Path,
) -> MangosteenResult<Vec<AttachmentMeta>> {
    if metas.is_empty() {
        return Ok(Vec::new());
    }
    assert_attachment_set_within_limits(metas, "附件")?;
    if !source_dir.exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "源附件目录不存在",
        ));
    }
    let source = canonical_root(source_dir)?;
    let target = ensure_dir(target_dir)?;
    let mut copied: Vec<PathBuf> = Vec::new();
    let res: MangosteenResult<()> = (|| {
        for meta in metas {
            let file_name = attachment_file_name(meta)?;
            let src = resolve_safe_path(&source, &[&file_name])?;
            let stat = fs::symlink_metadata(&src).map_err(|_| {
                MangosteenError::new(
                    MangosteenErrorCode::NotFound,
                    format!("源附件文件不存在: {}", meta.name),
                )
            })?;
            if stat.file_type().is_symlink() || !stat.is_file() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::SymlinkNotAllowed,
                    format!("附件不是普通文件: {}", meta.name),
                ));
            }
            let bytes = fs::read(&src).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("读取源附件失败 {}: {err}", meta.name),
                )
            })?;
            let digest = sha256_hex(&bytes);
            if digest != meta.sha256 {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    format!("附件 {} 内容摘要校验失败", meta.name),
                ));
            }
            let dest = resolve_safe_path(&target, &[&file_name])?;
            atomic_write_buffer(&dest, &bytes, AtomicWriteOptions::with_mode(0o600))?;
            copied.push(dest);
        }
        Ok(())
    })();

    if let Err(err) = res {
        for dest in copied {
            let _ = fs::remove_file(dest);
        }
        return Err(err);
    }
    Ok(metas.to_vec())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServedAttachment {
    pub bytes: Vec<u8>,
    pub headers: BTreeMap<String, String>,
    pub mime_type: String,
    pub name: String,
}

/// RFC 5987 percent-encoding matching JS `encodeURIComponent(name).replace(/['()*!]/g, ...)`.
pub(crate) fn encode_rfc5987_value(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for &b in name.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub(crate) fn content_disposition_filename(name: &str) -> String {
    let ascii_fallback: String = name
        .chars()
        .map(|c| {
            if (0x20..=0x7e).contains(&(c as u32)) && !matches!(c, '"' | '\\' | '\r' | '\n') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let encoded = encode_rfc5987_value(name);
    format!("filename=\"{ascii_fallback}\"; filename*=UTF-8''{encoded}")
}

fn served_attachment(meta: &AttachmentMeta, bytes: Vec<u8>) -> ServedAttachment {
    let is_image = meta.mime_type.starts_with("image/");
    let mut headers = BTreeMap::new();
    headers.insert("Content-Type".into(), meta.mime_type.clone());
    headers.insert("Content-Length".into(), bytes.len().to_string());
    headers.insert(
        "Content-Disposition".into(),
        format!(
            "{}; {}",
            if is_image { "inline" } else { "attachment" },
            content_disposition_filename(&meta.name)
        ),
    );
    headers.insert("X-Content-Type-Options".into(), "nosniff".into());
    headers.insert("Content-Security-Policy".into(), "sandbox".into());
    headers.insert("Cache-Control".into(), "private, max-age=3600".into());

    ServedAttachment {
        bytes,
        headers,
        mime_type: meta.mime_type.clone(),
        name: meta.name.clone(),
    }
}

/// Reads an attachment by whitelist metadata and attaches safe response headers.
pub fn read_attachment_for_serve(
    base_dir: &Path,
    att_id: &str,
    metas: &[AttachmentMeta],
) -> MangosteenResult<ServedAttachment> {
    let Some(meta) = metas.iter().find(|m| m.id == att_id) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "附件不存在",
        ));
    };
    if !is_attachment_id(att_id) || !base_dir.exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "附件不存在",
        ));
    }
    let base = canonical_root(base_dir)?;
    let file_path = resolve_safe_path(&base, &[&attachment_file_name(meta)?])?;
    let Ok(stat) = fs::symlink_metadata(&file_path) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "附件文件不存在",
        ));
    };
    if stat.file_type().is_symlink() || !stat.is_file() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "附件文件不存在",
        ));
    }
    let bytes = fs::read(&file_path).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("读取附件失败: {err}"),
        )
    })?;
    Ok(served_attachment(meta, bytes))
}

/// Reads an unclaimed staged attachment for pre-send preview.
pub fn read_staged_attachment_for_serve(att_id: &str) -> MangosteenResult<ServedAttachment> {
    read_staged_attachment_for_serve_in_hub(&resolve_hub_base_dir(), att_id)
}

pub fn read_staged_attachment_for_serve_in_hub(
    hub_dir: &Path,
    att_id: &str,
) -> MangosteenResult<ServedAttachment> {
    let staged = read_staged_meta_in_hub(hub_dir, att_id)?;
    let bytes = fs::read(&staged.file_path).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("读取暂存附件失败: {err}"),
        )
    })?;
    Ok(served_attachment(&staged.meta, bytes))
}

/// Removes an attachment from metadata and (unless `keep_file` is true) deletes its file from disk.
pub fn remove_attachment(
    base_dir: &Path,
    att_id: &str,
    metas: &[AttachmentMeta],
    keep_file: bool,
) -> MangosteenResult<Vec<AttachmentMeta>> {
    let Some(meta) = metas.iter().find(|m| m.id == att_id) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "附件不存在",
        ));
    };
    if !is_attachment_id(att_id) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "附件不存在",
        ));
    }
    if !keep_file {
        let base = canonical_root(base_dir)?;
        let file_path = resolve_safe_path(&base, &[&attachment_file_name(meta)?])?;
        let Ok(stat) = fs::symlink_metadata(&file_path) else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                "附件文件不存在",
            ));
        };
        if stat.file_type().is_symlink() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::SymlinkNotAllowed,
                "拒绝删除符号链接附件",
            ));
        }
        let _ = fs::remove_file(&file_path);
    }
    Ok(metas.iter().filter(|m| m.id != att_id).cloned().collect())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedRelativeImagePath {
    pub rel_path: String,
    pub segments: Vec<String>,
    pub name: String,
    pub ext: String,
    pub mime_type: String,
}

/// Validates an exact relative image path without trimming or rewriting backslashes.
pub fn validate_exact_relative_image_path(
    rel_path: &str,
) -> MangosteenResult<ValidatedRelativeImagePath> {
    if rel_path.is_empty()
        || rel_path.contains('\0')
        || rel_path.starts_with('/')
        || rel_path.ends_with('/')
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "无效的图片路径",
        ));
    }
    let segments: Vec<String> = rel_path.split('/').map(ToString::to_string).collect();
    for seg in &segments {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "无效的图片路径",
            ));
        }
    }
    let name = segments.last().cloned().unwrap_or_default();
    let ext = attachment_extension(&name);
    let Some(mime_type) = lookup_worktree_image_mime(&ext) else {
        let ext_label = if ext.is_empty() {
            "(无扩展名)"
        } else {
            ext.as_str()
        };
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("不支持的图片预览格式: .{ext_label}"),
        ));
    };
    Ok(ValidatedRelativeImagePath {
        rel_path: rel_path.to_string(),
        segments,
        name,
        ext,
        mime_type: mime_type.to_string(),
    })
}

pub fn build_served_image_response(
    validated: &ValidatedRelativeImagePath,
    bytes: Vec<u8>,
    download: bool,
) -> MangosteenResult<ServedAttachment> {
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(MangosteenError::new(
            MangosteenErrorCode::PayloadTooLarge,
            format!(
                "图片超过 {} 预览上限",
                format_attachment_size(MAX_ATTACHMENT_BYTES as u64)
            ),
        ));
    }
    if validated.ext != "svg" && detect_raster_image_format(&bytes).is_none() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("文件 {} 不是有效的图片内容", validated.name),
        ));
    }
    let disposition = if download { "attachment" } else { "inline" };
    let mut headers = BTreeMap::new();
    headers.insert("Content-Type".into(), validated.mime_type.clone());
    headers.insert("Content-Length".into(), bytes.len().to_string());
    headers.insert(
        "Content-Disposition".into(),
        format!(
            "{disposition}; {}",
            content_disposition_filename(&validated.name)
        ),
    );
    headers.insert("X-Content-Type-Options".into(), "nosniff".into());
    headers.insert("Content-Security-Policy".into(), "sandbox".into());
    headers.insert("Cache-Control".into(), "no-store".into());

    Ok(ServedAttachment {
        bytes,
        headers,
        mime_type: validated.mime_type.clone(),
        name: validated.name.clone(),
    })
}

/// Safely reads an image file inside a canonical `code_root` worktree, rejecting symlinks and traversal.
pub fn serve_worktree_image(
    code_root: &Path,
    rel_path: &str,
    download: bool,
) -> MangosteenResult<ServedAttachment> {
    let validated = validate_exact_relative_image_path(rel_path)?;
    if !code_root.exists() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            "任务工作区不存在",
        ));
    }
    let root = canonical_root(code_root)?;
    let mut cursor = root.clone();
    for seg in &validated.segments {
        if cfg!(windows) && seg.contains('\\') {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "无效的图片路径",
            ));
        }
        cursor.push(seg);
        let seg_stat = fs::symlink_metadata(&cursor).map_err(|_| {
            MangosteenError::new(
                MangosteenErrorCode::NotFound,
                format!("未找到图片: {}", validated.rel_path),
            )
        })?;
        if seg_stat.file_type().is_symlink() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::SymlinkNotAllowed,
                "禁止读取符号链接图片",
            ));
        }
    }
    if !cursor.starts_with(&root) || cursor == root {
        return Err(MangosteenError::new(
            MangosteenErrorCode::SymlinkNotAllowed,
            "目标图片越出任务工作区根目录",
        ));
    }
    let stat = fs::symlink_metadata(&cursor).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未找到图片: {}", validated.rel_path),
        )
    })?;
    if !stat.is_file() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "目标路径不是普通文件",
        ));
    }
    let real_file = canonicalize_clean(&cursor).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未找到图片: {}", validated.rel_path),
        )
    })?;
    if !real_file.starts_with(&root) || real_file == root {
        return Err(MangosteenError::new(
            MangosteenErrorCode::SymlinkNotAllowed,
            "目标图片越出任务工作区根目录",
        ));
    }
    if stat.len() > MAX_ATTACHMENT_BYTES as u64 {
        return Err(MangosteenError::new(
            MangosteenErrorCode::PayloadTooLarge,
            format!(
                "图片超过 {} 预览上限",
                format_attachment_size(MAX_ATTACHMENT_BYTES as u64)
            ),
        ));
    }
    let bytes = fs::read(&cursor).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("读取图片失败: {err}"),
        )
    })?;
    build_served_image_response(&validated, bytes, download)
}
