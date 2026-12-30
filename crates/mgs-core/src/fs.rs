//! Safe filesystem primitives, canonical path confinement, bounded reads, atomic writes,
//! incremental JSONL trace reading, and cross-process advisory file locks.
//!
//! Mirrors `src/core/fs.ts`.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mgs_protocol::{MANGOSTEEN_DIR, MangosteenError, MangosteenErrorCode, MangosteenResult};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use uuid::Uuid;

pub const LOCK_STALE_MS: u64 = 15_000;
pub const LOCK_WAIT_MS: u64 = 5_000;
const TRACE_FILE_CACHE_MAX: usize = 64;

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

/// Normalizes a Windows drive letter prefix (`c:\repo` -> `C:\repo`) so project IDs and prefix
/// containment checks stay consistent across tools that report mixed drive casing.
pub fn normalize_platform_path(file_path: &str) -> String {
    normalize_platform_path_for(file_path, cfg!(windows))
}

/// Platform-parameterized variant of [`normalize_platform_path`] for cross-platform testing.
pub fn normalize_platform_path_for(file_path: &str, is_windows: bool) -> String {
    if is_windows {
        let bytes = file_path.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_lowercase()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            let mut out = String::with_capacity(file_path.len());
            out.push((bytes[0] as char).to_ascii_uppercase());
            out.push_str(&file_path[1..]);
            return out;
        }
    }
    file_path.to_string()
}

/// Applies POSIX file permissions on an open file handle; no-ops safely on Windows.
pub fn fchmod_best_effort(file: &File, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        file.set_permissions(fs::Permissions::from_mode(mode))
    }
    #[cfg(not(unix))]
    {
        let _ = (file, mode);
        Ok(())
    }
}

/// Applies POSIX file permissions on a path; no-ops safely on Windows.
pub fn chmod_best_effort(file_path: &Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        fs::set_permissions(file_path, fs::Permissions::from_mode(mode))
    }
    #[cfg(not(unix))]
    {
        let _ = (file_path, mode);
        Ok(())
    }
}

/// Creates a directory tree applying `mode` (on Unix) to newly created directories.
pub fn create_dir_all_with_mode(dir: &Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        if dir.exists() {
            return Ok(());
        }
        let mut missing = Vec::new();
        let mut cur = dir;
        while !cur.exists() {
            missing.push(cur.to_path_buf());
            match cur.parent() {
                Some(p) if !p.as_os_str().is_empty() => cur = p,
                _ => break,
            }
        }
        for path in missing.into_iter().rev() {
            match fs::create_dir(&path) {
                Ok(()) => {
                    let _ = fs::set_permissions(&path, fs::Permissions::from_mode(mode));
                }
                Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = mode;
        fs::create_dir_all(dir)
    }
}

/// Runs a synchronous filesystem mutation with bounded retry on Windows transient lock errors
/// (`EBUSY` / `EPERM` / `EACCES` caused by Defender or Search Indexer holding brief handles).
pub fn retry_win32_fs_sync<T, F>(mut f: F) -> std::io::Result<T>
where
    F: FnMut() -> std::io::Result<T>,
{
    let max_attempts = if cfg!(windows) { 5 } else { 1 };
    let mut attempt = 0;
    loop {
        match f() {
            Ok(val) => return Ok(val),
            Err(err) => {
                attempt += 1;
                let transient = matches!(
                    err.kind(),
                    ErrorKind::PermissionDenied | ErrorKind::ResourceBusy
                );
                if attempt >= max_attempts || !transient {
                    return Err(err);
                }
                std::thread::sleep(Duration::from_millis(30 * attempt as u64));
            }
        }
    }
}

fn has_path_control_chars(s: &str) -> bool {
    s.bytes().any(|b| b <= 0x1f || b == 0x7f)
}

fn strip_win_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(normalize_platform_path(stripped));
        }
        PathBuf::from(normalize_platform_path(&s))
    }
    #[cfg(not(windows))]
    {
        path
    }
}

/// Canonicalizes a path and strips Windows `\\?\` verbatim prefixes + normalizes drive casing.
pub(crate) fn canonicalize_clean(path: &Path) -> std::io::Result<PathBuf> {
    fs::canonicalize(path).map(strip_win_verbatim_prefix)
}

/// Resolves and validates the canonical project root directory.
pub fn canonical_root(root: &Path) -> MangosteenResult<PathBuf> {
    let raw = root.to_string_lossy();
    if raw.is_empty() || has_path_control_chars(&raw) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            "项目路径无效",
        ));
    }
    let resolved = canonicalize_clean(root).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("项目目录不存在或无法访问: {}", root.display()),
        )
    })?;
    let info = fs::metadata(&resolved).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("项目目录不存在或无法访问: {}", root.display()),
        )
    })?;
    if !info.is_dir() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("项目路径不是目录: {}", root.display()),
        ));
    }
    Ok(resolved)
}

fn looks_absolute_segment(raw: &str) -> bool {
    if raw.starts_with('/') || raw.starts_with('\\') || Path::new(raw).is_absolute() {
        return true;
    }
    let bytes = raw.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Validates relative segments under an already-verified non-symlink directory inside `canonical_root`.
pub fn resolve_safe_subpath(
    verified_dir: &Path,
    base: &Path,
    relative_parts: &[&str],
) -> MangosteenResult<PathBuf> {
    let mut parts: Vec<&str> = Vec::new();
    for raw in relative_parts {
        if raw.is_empty()
            || has_path_control_chars(raw)
            || raw.contains('\\')
            || looks_absolute_segment(raw)
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidPath,
                format!("非法相对路径: {raw}"),
            ));
        }
        for seg in raw.split('/') {
            if seg.is_empty() || seg == "." || seg == ".." {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidPath,
                    format!("路径不允许包含空段或越界段: {raw}"),
                ));
            }
            parts.push(seg);
        }
    }

    let mut cursor = verified_dir.to_path_buf();
    for seg in parts {
        cursor.push(seg);
        match fs::symlink_metadata(&cursor) {
            Ok(stat) => {
                if stat.file_type().is_symlink() {
                    let rel = cursor
                        .strip_prefix(base)
                        .map(|p| p.display().to_string())
                        .unwrap_or_else(|_| cursor.display().to_string());
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::SymlinkNotAllowed,
                        format!("不允许访问符号链接路径: {rel}"),
                    ));
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => continue,
            Err(_) => {
                let rel = cursor
                    .strip_prefix(base)
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|_| cursor.display().to_string());
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidPath,
                    format!("无法校验路径安全性: {rel}"),
                ));
            }
        }
    }

    let normalized_cursor = PathBuf::from(normalize_platform_path(&cursor.to_string_lossy()));
    let normalized_base = PathBuf::from(normalize_platform_path(&base.to_string_lossy()));
    if !normalized_cursor.starts_with(&normalized_base) || normalized_cursor == normalized_base {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            "路径越出项目根目录",
        ));
    }
    Ok(normalized_cursor)
}

/// Validates a relative path and ensures no traversal or symlink escape exists inside `canonical_root`.
pub fn resolve_safe_path(root: &Path, relative_parts: &[&str]) -> MangosteenResult<PathBuf> {
    let base = canonical_root(root)?;
    resolve_safe_subpath(&base, &base, relative_parts)
}

fn open_read_no_follow(file_path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    opts.custom_flags(libc::O_NOFOLLOW);
    opts.open(file_path)
}

fn is_eloop(err: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        err.raw_os_error() == Some(libc::ELOOP)
    }
    #[cfg(not(unix))]
    {
        let _ = err;
        false
    }
}

fn file_basename(file_path: &Path) -> String {
    file_path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| file_path.display().to_string())
}

/// Reads a regular non-symlink UTF-8 file within `max_bytes`.
pub fn read_bounded_text(file_path: &Path, max_bytes: usize) -> MangosteenResult<String> {
    let lstat = match fs::symlink_metadata(file_path) {
        Ok(st) => st,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                format!("文件不存在: {}", file_basename(file_path)),
            ));
        }
        Err(err) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("无法读取文件元数据 {}: {err}", file_basename(file_path)),
            ));
        }
    };
    if lstat.file_type().is_symlink() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::SymlinkNotAllowed,
            format!("不允许读取符号链接: {}", file_path.display()),
        ));
    }
    if !lstat.is_file() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("目标不是普通文件: {}", file_path.display()),
        ));
    }

    let file = match open_read_no_follow(file_path) {
        Ok(f) => f,
        Err(err) if is_eloop(&err) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::SymlinkNotAllowed,
                format!("不允许读取符号链接: {}", file_path.display()),
            ));
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                format!("文件不存在: {}", file_basename(file_path)),
            ));
        }
        Err(_) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("读取或解码 UTF-8 文件失败: {}", file_basename(file_path)),
            ));
        }
    };

    let stat = file.metadata().map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("读取或解码 UTF-8 文件失败: {}", file_basename(file_path)),
        )
    })?;
    if !stat.is_file() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("目标不是普通文件: {}", file_path.display()),
        ));
    }
    if stat.len() > max_bytes as u64 {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!(
                "文件超出最大长度限制 ({max_bytes} 字节): {}",
                file_basename(file_path)
            ),
        ));
    }

    let mut buf = Vec::with_capacity(stat.len() as usize);
    let mut limited = file.take((max_bytes as u64).saturating_add(1));
    limited.read_to_end(&mut buf).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("读取或解码 UTF-8 文件失败: {}", file_basename(file_path)),
        )
    })?;
    if buf.len() > max_bytes {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!(
                "文件超出最大长度限制 ({max_bytes} 字节): {}",
                file_basename(file_path)
            ),
        ));
    }
    String::from_utf8(buf).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("读取或解码 UTF-8 文件失败: {}", file_basename(file_path)),
        )
    })
}

/// Strictly reads and parses a bounded UTF-8 JSON file.
pub fn read_json_strict<T: DeserializeOwned>(
    file_path: &Path,
    max_bytes: usize,
) -> MangosteenResult<T> {
    let raw = read_bounded_text(file_path, max_bytes)?;
    serde_json::from_str(&raw).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("JSON 解析失败: {}", file_basename(file_path)),
        )
    })
}

fn sync_dir_best_effort(dir: &Path) {
    #[cfg(unix)]
    {
        if let Ok(d) = File::open(dir) {
            let _ = d.sync_all();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
}

#[derive(Debug, Clone, Copy)]
pub struct AtomicWriteOptions {
    pub mode: Option<u32>,
    /// Defaults to `true`. Set `false` only for reproducible caches/mirrors that do not require fsync barriers.
    pub durable: bool,
}

impl Default for AtomicWriteOptions {
    fn default() -> Self {
        Self {
            mode: None,
            durable: true,
        }
    }
}

impl AtomicWriteOptions {
    pub fn with_mode(mode: u32) -> Self {
        Self {
            mode: Some(mode),
            durable: true,
        }
    }

    pub fn non_durable() -> Self {
        Self {
            mode: None,
            durable: false,
        }
    }
}

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Atomically writes raw bytes via temp file + optional fsync + rename.
pub fn atomic_write_buffer(
    file_path: &Path,
    content: &[u8],
    options: AtomicWriteOptions,
) -> MangosteenResult<()> {
    let dir = file_path.parent().ok_or_else(|| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("无效的目标文件路径: {}", file_path.display()),
        )
    })?;
    fs::create_dir_all(dir).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建目录失败 {}: {err}", dir.display()),
        )
    })?;

    let mut tmp_os = file_path.as_os_str().to_os_string();
    tmp_os.push(format!(".tmp-{}", Uuid::new_v4()));
    let temp_path = PathBuf::from(tmp_os);
    let mut guard = TempFileGuard::new(temp_path.clone());

    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        let mode = options.mode.unwrap_or(0o644);
        open_opts.mode(mode).custom_flags(libc::O_NOFOLLOW);
    }

    {
        let mut file = open_opts.open(&temp_path).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建临时文件失败 {}: {err}", temp_path.display()),
            )
        })?;
        file.write_all(content).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("写入临时文件失败 {}: {err}", temp_path.display()),
            )
        })?;
        if let Some(explicit_mode) = options.mode {
            fchmod_best_effort(&file, explicit_mode).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("设置文件权限失败 {}: {err}", temp_path.display()),
                )
            })?;
        }
        if options.durable {
            file.sync_all().map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("落盘同步失败 {}: {err}", temp_path.display()),
                )
            })?;
        }
    }

    retry_win32_fs_sync(|| fs::rename(&temp_path, file_path)).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("原子替换文件失败 {}: {err}", file_path.display()),
        )
    })?;
    guard.disarm();

    if options.durable {
        sync_dir_best_effort(dir);
    }
    Ok(())
}

/// Atomically writes UTF-8 text via temp file + optional fsync + rename.
pub fn atomic_write_file(
    file_path: &Path,
    content: &str,
    options: AtomicWriteOptions,
) -> MangosteenResult<()> {
    atomic_write_buffer(file_path, content.as_bytes(), options)
}

/// Atomically writes pretty-printed JSON with a trailing newline.
pub fn atomic_write_json<T: Serialize>(
    file_path: &Path,
    value: &T,
    options: AtomicWriteOptions,
) -> MangosteenResult<()> {
    let mut json = serde_json::to_string_pretty(value).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("JSON 序列化失败: {err}"),
        )
    })?;
    json.push('\n');
    atomic_write_file(file_path, &json, options)
}

#[derive(Debug, Clone)]
struct JsonlTraceCacheEntry {
    file_id: FileIdentity,
    parsed_bytes: u64,
    events: Vec<(u64, Value)>,
    monotonic: bool,
    last_used: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(not(unix))]
    created: Option<SystemTime>,
}

impl FileIdentity {
    fn from_metadata(meta: &fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            Self {
                dev: meta.dev(),
                ino: meta.ino(),
            }
        }
        #[cfg(not(unix))]
        {
            Self {
                created: meta.created().ok(),
            }
        }
    }
}

struct TraceCacheState {
    clock: u64,
    entries: HashMap<PathBuf, JsonlTraceCacheEntry>,
}

static JSONL_TRACE_CACHE: LazyLock<Mutex<TraceCacheState>> = LazyLock::new(|| {
    Mutex::new(TraceCacheState {
        clock: 0,
        entries: HashMap::new(),
    })
});

#[derive(Debug, Clone, PartialEq)]
pub struct JsonlTracePage<T> {
    pub events: Vec<T>,
    pub next_seq: u64,
    pub total_events: usize,
    pub has_more: bool,
}

fn parse_trace_line(trimmed: &str) -> Option<(u64, Value)> {
    let val: Value = serde_json::from_str(trimmed).ok()?;
    let obj = val.as_object()?;
    let seq = obj.get("seq")?.as_u64()?;
    let _ty = obj.get("type")?.as_str()?;
    Some((seq, val))
}

/// Incrementally parses append-only JSONL trace files by byte offset so `after_seq`
/// polling is O(deltaBytes + log E) instead of re-reading and parsing the entire file.
pub fn read_jsonl_trace_incremental(
    file_path: &Path,
    max_bytes: usize,
    after_seq: u64,
    limit: usize,
) -> MangosteenResult<JsonlTracePage<Value>> {
    let lstat = match fs::symlink_metadata(file_path) {
        Ok(st) => st,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            if let Ok(mut cache) = JSONL_TRACE_CACHE.lock() {
                cache.entries.remove(file_path);
            }
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                format!("文件不存在: {}", file_basename(file_path)),
            ));
        }
        Err(err) => {
            if let Ok(mut cache) = JSONL_TRACE_CACHE.lock() {
                cache.entries.remove(file_path);
            }
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("无法读取文件元数据 {}: {err}", file_basename(file_path)),
            ));
        }
    };

    if lstat.file_type().is_symlink() {
        if let Ok(mut cache) = JSONL_TRACE_CACHE.lock() {
            cache.entries.remove(file_path);
        }
        return Err(MangosteenError::new(
            MangosteenErrorCode::SymlinkNotAllowed,
            format!("不允许读取符号链接: {}", file_path.display()),
        ));
    }
    if !lstat.is_file() {
        if let Ok(mut cache) = JSONL_TRACE_CACHE.lock() {
            cache.entries.remove(file_path);
        }
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("目标不是普通文件: {}", file_path.display()),
        ));
    }
    if lstat.len() > max_bytes as u64 {
        if let Ok(mut cache) = JSONL_TRACE_CACHE.lock() {
            cache.entries.remove(file_path);
        }
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!(
                "文件超出最大长度限制 ({max_bytes} 字节): {}",
                file_basename(file_path)
            ),
        ));
    }

    let file_id = FileIdentity::from_metadata(&lstat);
    let mut entry = {
        let cache = JSONL_TRACE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        cache
            .entries
            .get(file_path)
            .filter(|e| e.file_id == file_id && lstat.len() >= e.parsed_bytes)
            .cloned()
            .unwrap_or_else(|| JsonlTraceCacheEntry {
                file_id,
                parsed_bytes: 0,
                events: Vec::new(),
                monotonic: true,
                last_used: 0,
            })
    };

    if lstat.len() > entry.parsed_bytes {
        let read_res: MangosteenResult<()> = (|| {
            let mut file = open_read_no_follow(file_path).map_err(|err| {
                if is_eloop(&err) {
                    MangosteenError::new(
                        MangosteenErrorCode::SymlinkNotAllowed,
                        format!("不允许读取符号链接: {}", file_path.display()),
                    )
                } else {
                    MangosteenError::new(
                        MangosteenErrorCode::CorruptRecord,
                        format!("读取或解码 UTF-8 文件失败: {}", file_basename(file_path)),
                    )
                }
            })?;
            let stat = file.metadata().map_err(|_| {
                MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    format!("读取或解码 UTF-8 文件失败: {}", file_basename(file_path)),
                )
            })?;
            if !stat.is_file() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidPath,
                    format!("目标不是普通文件: {}", file_path.display()),
                ));
            }
            if stat.len() > max_bytes as u64 {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    format!(
                        "文件超出最大长度限制 ({max_bytes} 字节): {}",
                        file_basename(file_path)
                    ),
                ));
            }
            if stat.len() < entry.parsed_bytes {
                entry.parsed_bytes = 0;
                entry.events.clear();
                entry.monotonic = true;
            }
            let delta_size = (stat.len() - entry.parsed_bytes) as usize;
            if delta_size > 0 {
                file.seek(SeekFrom::Start(entry.parsed_bytes))
                    .map_err(|_| {
                        MangosteenError::new(
                            MangosteenErrorCode::CorruptRecord,
                            format!("读取或解码 UTF-8 文件失败: {}", file_basename(file_path)),
                        )
                    })?;
                let mut buf = vec![0u8; delta_size];
                let mut offset = 0usize;
                while offset < delta_size {
                    let n = file.read(&mut buf[offset..]).map_err(|_| {
                        MangosteenError::new(
                            MangosteenErrorCode::CorruptRecord,
                            format!("读取或解码 UTF-8 文件失败: {}", file_basename(file_path)),
                        )
                    })?;
                    if n == 0 {
                        break;
                    }
                    offset += n;
                }
                let slice = &buf[..offset];
                let complete_len = slice.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
                if complete_len > 0 {
                    let complete_text =
                        std::str::from_utf8(&slice[..complete_len]).map_err(|_| {
                            MangosteenError::new(
                                MangosteenErrorCode::CorruptRecord,
                                format!("读取或解码 UTF-8 文件失败: {}", file_basename(file_path)),
                            )
                        })?;
                    for line in complete_text.lines() {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Some((seq, val)) = parse_trace_line(trimmed) {
                            if let Some(&(prev_seq, _)) = entry.events.last()
                                && seq < prev_seq
                            {
                                entry.monotonic = false;
                            }
                            entry.events.push((seq, val));
                        }
                    }
                    entry.parsed_bytes += complete_len as u64;
                }
                if complete_len < offset
                    && let Ok(tail_text) = std::str::from_utf8(&slice[complete_len..])
                {
                    let trimmed = tail_text.trim();
                    if !trimmed.is_empty()
                        && let Some((seq, val)) = parse_trace_line(trimmed)
                    {
                        if let Some(&(prev_seq, _)) = entry.events.last()
                            && seq < prev_seq
                        {
                            entry.monotonic = false;
                        }
                        entry.events.push((seq, val));
                        entry.parsed_bytes += (offset - complete_len) as u64;
                    }
                }
            }
            Ok(())
        })();

        if let Err(err) = read_res {
            if let Ok(mut cache) = JSONL_TRACE_CACHE.lock() {
                cache.entries.remove(file_path);
            }
            return Err(err);
        }
    }

    let total_events = entry.events.len();
    let (events, has_more) = if entry.monotonic {
        let lo = entry.events.partition_point(|(seq, _)| *seq <= after_seq);
        let remaining = total_events.saturating_sub(lo);
        let has_more = remaining > limit;
        let end = if has_more { lo + limit } else { total_events };
        let events = entry.events[lo..end]
            .iter()
            .map(|(_, v)| v.clone())
            .collect::<Vec<_>>();
        (events, has_more)
    } else {
        let filtered: Vec<&(u64, Value)> = entry
            .events
            .iter()
            .filter(|(seq, _)| *seq > after_seq)
            .collect();
        let has_more = filtered.len() > limit;
        let slice = if has_more {
            &filtered[..limit]
        } else {
            &filtered[..]
        };
        let events = slice.iter().map(|(_, v)| v.clone()).collect::<Vec<_>>();
        (events, has_more)
    };

    let last_all_seq = entry.events.last().map_or(after_seq, |(seq, _)| *seq);
    let next_seq = events
        .last()
        .and_then(|v| v.get("seq"))
        .and_then(Value::as_u64)
        .unwrap_or_else(|| after_seq.max(last_all_seq));

    {
        let mut cache = JSONL_TRACE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        cache.clock = cache.clock.wrapping_add(1);
        entry.last_used = cache.clock;
        cache.entries.insert(file_path.to_path_buf(), entry);
        if cache.entries.len() > TRACE_FILE_CACHE_MAX
            && let Some(oldest_key) = cache
                .entries
                .iter()
                .min_by_key(|(_, v)| v.last_used)
                .map(|(k, _)| k.clone())
        {
            cache.entries.remove(&oldest_key);
        }
    }

    Ok(JsonlTracePage {
        events,
        next_seq,
        total_events,
        has_more,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProcessLiveness {
    Alive,
    Dead,
    #[cfg_attr(unix, allow(dead_code))]
    Unknown,
}

/// Checks whether Windows `tasklist /FO CSV /NH` output contains an exact quoted PID column `,"<pid>",`.
pub fn tasklist_csv_contains_pid(csv_stdout: &str, pid: u32) -> bool {
    let needle = format!(",\"{pid}\",");
    csv_stdout
        .lines()
        .any(|line| line.trim_start().starts_with('"') && line.contains(&needle))
}

fn probe_process_liveness(pid: u32) -> ProcessLiveness {
    if pid == 0 {
        return ProcessLiveness::Dead;
    }
    #[cfg(unix)]
    {
        // Guard against signed wrap-around (`pid_t` is i32): negative PIDs signal process groups.
        let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
            return ProcessLiveness::Dead;
        };
        if raw_pid <= 0 {
            return ProcessLiveness::Dead;
        }
        // SAFETY: `kill(pid, 0)` with a strictly positive PID performs a read-only liveness check.
        let res = unsafe { libc::kill(raw_pid, 0) };
        if res == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) {
            ProcessLiveness::Alive
        } else {
            ProcessLiveness::Dead
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        if pid == std::process::id() {
            return ProcessLiveness::Alive;
        }
        let Ok(out) = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            return ProcessLiveness::Unknown;
        };
        if !out.status.success() {
            return ProcessLiveness::Unknown;
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        if tasklist_csv_contains_pid(&stdout, pid) {
            ProcessLiveness::Alive
        } else {
            ProcessLiveness::Dead
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        if pid == std::process::id() {
            ProcessLiveness::Alive
        } else {
            ProcessLiveness::Unknown
        }
    }
}

/// Checks whether a process ID is currently alive on the host OS.
pub fn is_process_alive(pid: u32) -> bool {
    matches!(probe_process_liveness(pid), ProcessLiveness::Alive)
}

fn now_millis_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn metadata_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn same_file_inode(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        a.dev() == b.dev() && a.ino() == b.ino()
    }
    #[cfg(not(unix))]
    {
        a.len() == b.len() && metadata_mtime_ms(a) == metadata_mtime_ms(b)
    }
}

fn try_break_stale_lock(lock_path: &Path, stale_ms: u64) -> bool {
    let pre_stat = match fs::symlink_metadata(lock_path) {
        Ok(st) => st,
        Err(_) => return false,
    };
    let now = now_millis_i64();
    let stale_ms_i64 = stale_ms as i64;

    let should_break = match fs::read_to_string(lock_path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Object(map)) => {
                let expired_by_age = || {
                    if let Some(created_at) = map.get("createdAt").and_then(Value::as_i64) {
                        now.saturating_sub(created_at) > stale_ms_i64
                    } else {
                        now.saturating_sub(metadata_mtime_ms(&pre_stat)) > stale_ms_i64
                    }
                };
                if let Some(pid_val) = map.get("pid").and_then(Value::as_u64) {
                    // Never steal a lock owned by a live process; if liveness cannot be probed
                    // (e.g. transient `tasklist` failure on Windows), fall back to age expiry.
                    match u32::try_from(pid_val).map(probe_process_liveness) {
                        Ok(ProcessLiveness::Alive) => false,
                        Ok(ProcessLiveness::Dead) | Err(_) => true,
                        Ok(ProcessLiveness::Unknown) => expired_by_age(),
                    }
                } else {
                    expired_by_age()
                }
            }
            _ => now.saturating_sub(metadata_mtime_ms(&pre_stat)) > stale_ms_i64,
        },
        Err(_) => now.saturating_sub(metadata_mtime_ms(&pre_stat)) > stale_ms_i64,
    };

    if !should_break {
        return false;
    }

    // Re-verify inode identity right before unlinking to narrow concurrent stale-break ABA races.
    let cur_stat = match fs::symlink_metadata(lock_path) {
        Ok(st) => st,
        Err(_) => return false,
    };
    if !same_file_inode(&pre_stat, &cur_stat) {
        return false;
    }
    fs::remove_file(lock_path).is_ok()
}

fn is_hardlink_unsupported(err: &std::io::Error) -> bool {
    let kind_unsupported = matches!(
        err.kind(),
        ErrorKind::PermissionDenied | ErrorKind::Unsupported | ErrorKind::CrossesDevices
    );
    #[cfg(unix)]
    {
        kind_unsupported
            || err.raw_os_error().is_some_and(|code| {
                code == libc::EPERM
                    || code == libc::EXDEV
                    || code == libc::ENOTSUP
                    || code == libc::EOPNOTSUPP
            })
    }
    #[cfg(not(unix))]
    {
        kind_unsupported
    }
}

fn try_create_lock_file(
    lock_path: &Path,
    holder_meta: Option<&HashMap<String, String>>,
) -> MangosteenResult<Option<String>> {
    let token = Uuid::new_v4().to_string();
    let mut obj = serde_json::Map::new();
    obj.insert("token".into(), Value::String(token.clone()));
    obj.insert("pid".into(), Value::from(std::process::id()));
    obj.insert("createdAt".into(), Value::from(now_millis_i64()));
    if let Some(holder) = holder_meta
        && !holder.is_empty()
    {
        let hmap = holder
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect();
        obj.insert("holder".into(), Value::Object(hmap));
    }
    let payload = Value::Object(obj).to_string();

    let mut tmp_os = lock_path.as_os_str().to_os_string();
    tmp_os.push(format!(".init-{token}"));
    let tmp_path = PathBuf::from(tmp_os);
    let _guard = TempFileGuard::new(tmp_path.clone());

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);

    {
        let mut f = opts.open(&tmp_path).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建锁初始化文件失败 {}: {err}", tmp_path.display()),
            )
        })?;
        f.write_all(payload.as_bytes()).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("写入锁初始化文件失败 {}: {err}", tmp_path.display()),
            )
        })?;
    }

    match fs::hard_link(&tmp_path, lock_path) {
        Ok(()) => Ok(Some(token)),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(None),
        Err(err) if is_hardlink_unsupported(&err) => {
            let mut fb = OpenOptions::new();
            fb.write(true).create_new(true);
            #[cfg(unix)]
            fb.mode(0o600).custom_flags(libc::O_NOFOLLOW);
            match fb.open(lock_path) {
                Ok(mut f) => {
                    f.write_all(payload.as_bytes()).map_err(|werr| {
                        MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            format!("写入锁文件失败 {}: {werr}", lock_path.display()),
                        )
                    })?;
                    Ok(Some(token))
                }
                Err(fb_err) if fb_err.kind() == ErrorKind::AlreadyExists => Ok(None),
                Err(fb_err) => Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("创建锁文件失败 {}: {fb_err}", lock_path.display()),
                )),
            }
        }
        Err(err) => Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("发布锁文件失败 {}: {err}", lock_path.display()),
        )),
    }
}

fn read_lock_holder(lock_path: &Path) -> Option<HashMap<String, String>> {
    let raw = fs::read_to_string(lock_path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let holder = val.get("holder")?.as_object()?;
    let mut out = HashMap::new();
    for (k, v) in holder {
        if let Some(s) = v.as_str() {
            out.insert(k.clone(), s.to_string());
        }
    }
    if out.is_empty() { None } else { Some(out) }
}

fn release_advisory_lock(lock_path: &Path, token: &str) {
    if let Ok(raw) = fs::read_to_string(lock_path)
        && let Ok(val) = serde_json::from_str::<Value>(&raw)
        && val.get("token").and_then(Value::as_str) == Some(token)
    {
        let _ = fs::remove_file(lock_path);
    }
}

pub struct LockWaitInfo {
    pub waited_ms: u64,
    pub holder: Option<HashMap<String, String>>,
}

pub type OnWaitCallback = Arc<dyn Fn(LockWaitInfo) + Send + Sync>;

#[derive(Clone, Default)]
pub struct NamedAdvisoryLockOptions {
    pub wait_timeout_ms: Option<u64>,
    pub stale_ms: Option<u64>,
    pub poll_ms: Option<u64>,
    pub busy_message: Option<String>,
    pub holder_meta: Option<HashMap<String, String>>,
    pub on_wait: Option<OnWaitCallback>,
    pub wait_notify_interval_ms: Option<u64>,
}

static IN_PROCESS_LOCKS: LazyLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

type LockHolderMap = HashMap<PathBuf, Option<HashMap<String, String>>>;

static IN_PROCESS_HOLDERS: LazyLock<Mutex<LockHolderMap>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn get_in_process_lock(key: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let mut map = IN_PROCESS_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    map.entry(key.to_path_buf())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

fn resolve_abs_path(p: &Path) -> PathBuf {
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(p))
            .unwrap_or_else(|_| p.to_path_buf())
    }
}

async fn acquire_advisory_lock(
    lock_path: &Path,
    options: &NamedAdvisoryLockOptions,
) -> MangosteenResult<String> {
    let wait_timeout_ms = options.wait_timeout_ms.unwrap_or(LOCK_WAIT_MS);
    let stale_ms = options.stale_ms.unwrap_or(LOCK_STALE_MS);
    let poll_ms = options.poll_ms.unwrap_or(25);
    let notify_interval_ms = options.wait_notify_interval_ms.unwrap_or(15_000);
    let started_wait_at = std::time::Instant::now();
    let mut notified_once = false;
    let mut last_notified_at = std::time::Instant::now();

    loop {
        if let Some(token) = try_create_lock_file(lock_path, options.holder_meta.as_ref())? {
            return Ok(token);
        }
        if try_break_stale_lock(lock_path, stale_ms) {
            continue;
        }
        let waited_ms = started_wait_at.elapsed().as_millis() as u64;
        if waited_ms >= wait_timeout_ms {
            return Err(MangosteenError::new(
                MangosteenErrorCode::LockTimeout,
                options
                    .busy_message
                    .clone()
                    .unwrap_or_else(|| "项目正在被另一个工作台进程写入，请稍后重试".to_string()),
            ));
        }
        if let Some(on_wait) = &options.on_wait
            && ((!notified_once && waited_ms >= 200)
                || (notified_once
                    && last_notified_at.elapsed().as_millis() as u64 >= notify_interval_ms))
        {
            notified_once = true;
            last_notified_at = std::time::Instant::now();
            on_wait(LockWaitInfo {
                waited_ms,
                holder: read_lock_holder(lock_path),
            });
        }
        tokio::time::sleep(Duration::from_millis(poll_ms)).await;
    }
}

fn acquire_advisory_lock_sync(lock_path: &Path) -> MangosteenResult<String> {
    let started = std::time::Instant::now();
    loop {
        if let Some(token) = try_create_lock_file(lock_path, None)? {
            return Ok(token);
        }
        if try_break_stale_lock(lock_path, LOCK_STALE_MS) {
            continue;
        }
        if started.elapsed().as_millis() as u64 >= LOCK_WAIT_MS {
            return Err(MangosteenError::new(
                MangosteenErrorCode::LockTimeout,
                "文件正在被另一个工作台进程写入，请稍后重试",
            ));
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

struct LockReleaseGuard {
    lock_path: PathBuf,
    token: Option<String>,
}

impl Drop for LockReleaseGuard {
    fn drop(&mut self) {
        if let Some(token) = self.token.take() {
            release_advisory_lock(&self.lock_path, &token);
        }
    }
}

/// Serializes read-modify-write operations on a shared lock file synchronously across processes.
pub fn with_file_lock_sync<T, F>(lock_path: &Path, f: F) -> MangosteenResult<T>
where
    F: FnOnce() -> MangosteenResult<T>,
{
    if let Some(parent) = lock_path.parent() {
        create_dir_all_with_mode(parent, 0o700).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建锁目录失败 {}: {err}", parent.display()),
            )
        })?;
    }
    let token = acquire_advisory_lock_sync(lock_path)?;
    let _guard = LockReleaseGuard {
        lock_path: lock_path.to_path_buf(),
        token: Some(token),
    };
    f()
}

/// Serializes async operations both in-process and across CLI/MCP/Server processes using a named lock file.
pub async fn with_named_advisory_lock<T, F, Fut>(
    lock_path: &Path,
    options: NamedAdvisoryLockOptions,
    f: F,
) -> MangosteenResult<T>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = MangosteenResult<T>>,
{
    let queue_key = resolve_abs_path(lock_path);
    let in_proc_lock = get_in_process_lock(&queue_key);

    let _in_proc_guard = match in_proc_lock.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            if let Some(on_wait) = options.on_wait.clone() {
                let notify_interval_ms = options.wait_notify_interval_ms.unwrap_or(15_000);
                let qk = queue_key.clone();
                let wait_started = std::time::Instant::now();
                let notifier = tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    loop {
                        let holder = IN_PROCESS_HOLDERS
                            .lock()
                            .ok()
                            .and_then(|m| m.get(&qk).cloned().flatten())
                            .or_else(|| read_lock_holder(&qk));
                        on_wait(LockWaitInfo {
                            waited_ms: wait_started.elapsed().as_millis() as u64,
                            holder,
                        });
                        tokio::time::sleep(Duration::from_millis(notify_interval_ms)).await;
                    }
                });
                let guard = in_proc_lock.lock().await;
                notifier.abort();
                guard
            } else {
                in_proc_lock.lock().await
            }
        }
    };

    if let Some(parent) = queue_key.parent() {
        create_dir_all_with_mode(parent, 0o700).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建锁目录失败 {}: {err}", parent.display()),
            )
        })?;
    }

    let token = acquire_advisory_lock(&queue_key, &options).await?;
    let _file_guard = LockReleaseGuard {
        lock_path: queue_key.clone(),
        token: Some(token),
    };

    {
        let mut holders = IN_PROCESS_HOLDERS.lock().unwrap_or_else(|e| e.into_inner());
        holders.insert(queue_key.clone(), options.holder_meta.clone());
    }
    struct HolderCleanup(PathBuf);
    impl Drop for HolderCleanup {
        fn drop(&mut self) {
            if let Ok(mut holders) = IN_PROCESS_HOLDERS.lock() {
                holders.remove(&self.0);
            }
        }
    }
    let _holder_guard = HolderCleanup(queue_key);

    f().await
}

/// Serializes project writes both in-process and across CLI/MCP/Server processes.
pub async fn with_project_write_lock<T, F, Fut>(root: &Path, f: F) -> MangosteenResult<T>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = MangosteenResult<T>>,
{
    let base = canonical_root(root)?;
    let in_proc_lock = get_in_process_lock(&base);
    let _in_proc_guard = in_proc_lock.lock().await;

    let mgs_dir = base.join(MANGOSTEEN_DIR);
    let lock_path = mgs_dir.join(".lock");
    let token = if mgs_dir.exists() {
        Some(acquire_advisory_lock(&lock_path, &NamedAdvisoryLockOptions::default()).await?)
    } else {
        None
    };
    let _file_guard = LockReleaseGuard { lock_path, token };

    f().await
}

#[derive(Debug, Clone)]
pub struct SafeDirEntry {
    pub name: String,
    pub path: PathBuf,
    pub is_dir: bool,
    pub is_file: bool,
}

/// Safely lists non-symlink directory entries inside a resolved directory.
pub fn list_dir_safe(dir_path: &Path) -> MangosteenResult<Vec<SafeDirEntry>> {
    let lstat = match fs::symlink_metadata(dir_path) {
        Ok(st) => st,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidPath,
                format!("无法读取目录 {}: {err}", dir_path.display()),
            ));
        }
    };
    if lstat.file_type().is_symlink() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::SymlinkNotAllowed,
            format!("不允许读取符号链接目录: {}", dir_path.display()),
        ));
    }
    if !lstat.is_dir() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidPath,
            format!("路径不是目录: {}", dir_path.display()),
        ));
    }
    let mut out = Vec::new();
    let entries = fs::read_dir(dir_path).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("读取目录失败 {}: {err}", dir_path.display()),
        )
    })?;
    for entry_res in entries {
        let entry = entry_res.map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("读取目录项失败 {}: {err}", dir_path.display()),
            )
        })?;
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        out.push(SafeDirEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: entry.path(),
            is_dir: ft.is_dir(),
            is_file: ft.is_file(),
        });
    }
    Ok(out)
}
