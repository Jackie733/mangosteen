//! Low-level Git CLI invocation helpers, commit environment resolution, porcelain-z parsing,
//! and fast `gix`-backed toplevel/rev-parse helpers.
//!
//! Mirrors `src/core/git/commands.ts`.

use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::gix_fast;
use crate::util::{canonical_root, is_valid_oid};

pub const GIT_TIMEOUT_MS: u64 = 10_000;
pub const GIT_MAX_BUFFER_BYTES: usize = 16 * 1024 * 1024;
pub const EXCLUDE_PATHSPECS: [&str; 2] = [":(exclude).mangosteen", ":(exclude).omp/mangosteen"];

/// Shared predicate for paths excluded from Mangosteen snapshots, checkpoints, and tree hashes.
pub fn is_excluded_git_path(rel_path: &str, extra_prefixes: &[String]) -> bool {
    if rel_path.is_empty() || rel_path.ends_with('/') {
        return true;
    }
    if rel_path == "node_modules"
        || rel_path.starts_with("node_modules/")
        || rel_path == ".mangosteen"
        || rel_path.starts_with(".mangosteen/")
        || rel_path == ".omp/mangosteen"
        || rel_path.starts_with(".omp/mangosteen/")
    {
        return true;
    }
    for prefix in extra_prefixes {
        if rel_path == prefix.as_str()
            || (rel_path.len() > prefix.len()
                && rel_path.starts_with(prefix.as_str())
                && rel_path.as_bytes()[prefix.len()] == b'/')
        {
            return true;
        }
    }
    false
}

/// Raw Git subprocess output.
#[derive(Debug, Clone)]
pub struct ExecResult {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl ExecResult {
    pub fn stdout_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    pub fn stderr_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stderr).into_owned()
    }

    pub fn trimmed_error_output(&self) -> String {
        let stderr = self.stderr_lossy();
        let trimmed = stderr.trim();
        if !trimmed.is_empty() {
            trimmed.to_string()
        } else {
            self.stdout_lossy().trim().to_string()
        }
    }
}

/// Error returned when spawning, running, or timing out a `git` subprocess fails.
#[derive(Debug)]
pub enum GitExecError {
    CwdMissing(PathBuf),
    Spawn(std::io::Error),
    Io(std::io::Error),
    TimedOut(u64),
    SignalTerminated,
    MaxBufferExceeded(usize),
}

impl fmt::Display for GitExecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::CwdMissing(p) => write!(f, "cwd no longer exists: {}", p.display()),
            Self::Spawn(e) => write!(f, "failed to spawn git: {e}"),
            Self::Io(e) => write!(f, "git I/O error: {e}"),
            Self::TimedOut(ms) => write!(f, "git command timed out after {ms}ms"),
            Self::SignalTerminated => write!(f, "git command terminated by signal"),
            Self::MaxBufferExceeded(max) => {
                write!(f, "git command output exceeded maxBuffer ({max} bytes)")
            }
        }
    }
}

impl std::error::Error for GitExecError {}

async fn read_bounded<R: AsyncRead + Unpin>(
    mut reader: R,
    max_bytes: usize,
) -> Result<Vec<u8>, GitExecError> {
    let mut buf = Vec::new();
    let mut chunk = vec![0u8; 8192];
    loop {
        let n = reader.read(&mut chunk).await.map_err(GitExecError::Io)?;
        if n == 0 {
            break;
        }
        if buf.len().saturating_add(n) > max_bytes {
            return Err(GitExecError::MaxBufferExceeded(max_bytes));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    Ok(buf)
}

/// Executes `git` asynchronously with timeout, bounded stdout/stderr buffers, optional stdin,
/// and optional environment override. Rejects timeouts, OS/spawn errors, and signal kills
/// so killed Git operations can never resolve as exit code 0.
pub async fn exec_git(
    cwd: impl AsRef<Path>,
    args: &[&str],
    timeout_ms: u64,
    stdin_text: Option<&str>,
    env: Option<&HashMap<String, String>>,
) -> Result<ExecResult, GitExecError> {
    let cwd = cwd.as_ref().to_path_buf();
    let args: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    let stdin_owned = stdin_text.map(|s| s.as_bytes().to_vec());
    let env_owned = env.cloned();

    Box::pin(async move {
        if !cwd.exists() {
            return Err(GitExecError::CwdMissing(cwd));
        }

        let mut cmd = Command::new("git");
        #[cfg(windows)]
        {
            cmd.arg("-c").arg("core.longpaths=true");
            // CREATE_NO_WINDOW
            cmd.creation_flags(0x0800_0000);
        }
        cmd.args(&args)
            .current_dir(&cwd)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .stdin(if stdin_owned.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .kill_on_drop(true);

        if let Some(env_map) = env_owned {
            cmd.env_clear().envs(env_map);
        }

        let mut child = cmd.spawn().map_err(GitExecError::Spawn)?;
        let stdout_pipe = child
            .stdout
            .take()
            .ok_or_else(|| GitExecError::Io(std::io::Error::other("missing stdout pipe")))?;
        let stderr_pipe = child
            .stderr
            .take()
            .ok_or_else(|| GitExecError::Io(std::io::Error::other("missing stderr pipe")))?;
        let stdin_pipe = child.stdin.take();

        let run_future = async {
            let write_stdin = async move {
                if let (Some(mut pipe), Some(bytes)) = (stdin_pipe, stdin_owned) {
                    // Ignore BrokenPipe if git exited early before reading stdin.
                    let _ = pipe.write_all(&bytes).await;
                    let _ = pipe.shutdown().await;
                }
            };

            let (_, stdout_res, stderr_res) = tokio::join!(
                write_stdin,
                read_bounded(stdout_pipe, GIT_MAX_BUFFER_BYTES),
                read_bounded(stderr_pipe, GIT_MAX_BUFFER_BYTES),
            );
            let stdout = stdout_res?;
            let stderr = stderr_res?;
            let status = child.wait().await.map_err(GitExecError::Io)?;
            match status.code() {
                Some(code) => Ok(ExecResult {
                    code,
                    stdout,
                    stderr,
                }),
                None => Err(GitExecError::SignalTerminated),
            }
        };

        match tokio::time::timeout(Duration::from_millis(timeout_ms), run_future).await {
            Ok(res) => res,
            Err(_) => Err(GitExecError::TimedOut(timeout_ms)),
        }
    })
    .await
}

/// Convenience wrapper for `exec_git` with default timeout (`GIT_TIMEOUT_MS`), no stdin, no env override.
pub async fn exec_git_default(
    cwd: impl AsRef<Path>,
    args: &[&str],
) -> Result<ExecResult, GitExecError> {
    exec_git(cwd, args, GIT_TIMEOUT_MS, None, None).await
}

fn build_commit_env(cfg_name: &str, cfg_email: &str) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = std::env::vars().collect();
    let has_env = |env: &HashMap<String, String>, key: &str| {
        env.get(key).map(|v| !v.is_empty()).unwrap_or(false)
    };
    if !has_env(&env, "GIT_AUTHOR_NAME") && cfg_name.is_empty() {
        env.insert("GIT_AUTHOR_NAME".to_string(), "Mangosteen".to_string());
    }
    if !has_env(&env, "GIT_COMMITTER_NAME") && cfg_name.is_empty() {
        let fallback = env
            .get("GIT_AUTHOR_NAME")
            .filter(|v| !v.is_empty())
            .cloned()
            .unwrap_or_else(|| "Mangosteen".to_string());
        env.insert("GIT_COMMITTER_NAME".to_string(), fallback);
    }
    if !has_env(&env, "GIT_AUTHOR_EMAIL") && cfg_email.is_empty() {
        env.insert(
            "GIT_AUTHOR_EMAIL".to_string(),
            "mangosteen@local".to_string(),
        );
    }
    if !has_env(&env, "GIT_COMMITTER_EMAIL") && cfg_email.is_empty() {
        let fallback = env
            .get("GIT_AUTHOR_EMAIL")
            .filter(|v| !v.is_empty())
            .cloned()
            .unwrap_or_else(|| "mangosteen@local".to_string());
        env.insert("GIT_COMMITTER_EMAIL".to_string(), fallback);
    }
    env
}

fn read_git_config_sync(repo_dir: &Path, key: &str) -> String {
    let mut cmd = StdCommand::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    match cmd
        .arg("-C")
        .arg(repo_dir)
        .args(["config", "--get", key])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
    {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout).trim().to_string(),
        _ => String::new(),
    }
}

/// Resolves commit environment variables, preserving the repository's configured
/// `user.name` / `user.email` and only injecting `Mangosteen <mangosteen@local>` as fallback
/// when Git identity is unset.
pub fn resolve_git_commit_env(repo_dir: impl AsRef<Path>) -> HashMap<String, String> {
    let dir = repo_dir.as_ref();
    if let Some((cfg_name, cfg_email)) = gix_fast::read_user_identity(dir) {
        return build_commit_env(&cfg_name, &cfg_email);
    }
    let cfg_name = read_git_config_sync(dir, "user.name");
    let cfg_email = read_git_config_sync(dir, "user.email");
    build_commit_env(&cfg_name, &cfg_email)
}

/// Async non-blocking variant of `resolve_git_commit_env`.
pub async fn resolve_git_commit_env_async(repo_dir: impl AsRef<Path>) -> HashMap<String, String> {
    let dir = repo_dir.as_ref();
    if let Some((cfg_name, cfg_email)) = gix_fast::read_user_identity(dir) {
        return build_commit_env(&cfg_name, &cfg_email);
    }
    let (name_res, email_res) = tokio::join!(
        exec_git_default(dir, &["config", "--get", "user.name"]),
        exec_git_default(dir, &["config", "--get", "user.email"]),
    );
    let cfg_name = match name_res {
        Ok(r) if r.code == 0 => r.stdout_lossy().trim().to_string(),
        _ => String::new(),
    };
    let cfg_email = match email_res {
        Ok(r) if r.code == 0 => r.stdout_lossy().trim().to_string(),
        _ => String::new(),
    };
    build_commit_env(&cfg_name, &cfg_email)
}

/// Resolves the enclosing Git repository toplevel so repo-root-relative porcelain paths
/// work inside monorepo subdirectories. Uses `gix` fast path with `git rev-parse` fallback.
pub async fn resolve_git_toplevel(dir: impl AsRef<Path>) -> PathBuf {
    let dir = dir.as_ref();
    if let Some(top) = gix_fast::resolve_toplevel(dir) {
        return top;
    }
    if let Ok(res) = exec_git_default(dir, &["rev-parse", "--show-toplevel"]).await
        && res.code == 0
    {
        let top = res.stdout_lossy().trim().to_string();
        if !top.is_empty()
            && let Ok(canon) = canonical_root(&top)
        {
            return canon;
        }
    }
    dir.to_path_buf()
}

/// Parsed entry from `git status --porcelain=v1 -z`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PorcelainEntry {
    pub xy: String,
    pub path: String,
    pub orig_path: Option<String>,
}

/// Parses `git status --porcelain=v1 -z` NUL-delimited output.
pub fn parse_porcelain_z(buf: &[u8]) -> Vec<PorcelainEntry> {
    let mut entries = Vec::new();
    let raw = String::from_utf8_lossy(buf);
    let tokens: Vec<&str> = raw.split('\0').collect();
    let mut i = 0;
    while i < tokens.len() {
        let entry = tokens[i];
        i += 1;
        if entry.is_empty() || entry.len() < 4 {
            continue;
        }
        let xy = &entry[..2];
        let file_path = &entry[3..];
        if file_path.is_empty() {
            continue;
        }
        let first = xy.as_bytes()[0];
        if first == b'R' || first == b'C' {
            let orig_path = tokens.get(i).copied().unwrap_or_default().to_string();
            i += 1;
            entries.push(PorcelainEntry {
                xy: xy.to_string(),
                path: file_path.to_string(),
                orig_path: Some(orig_path),
            });
        } else {
            entries.push(PorcelainEntry {
                xy: xy.to_string(),
                path: file_path.to_string(),
                orig_path: None,
            });
        }
    }
    entries
}

/// Resolves `git_ref` to a commit OID, or `None` if unresolvable or not a commit.
pub async fn rev_parse_commit(repo_dir: impl AsRef<Path>, git_ref: &str) -> Option<String> {
    let dir = repo_dir.as_ref();
    if let Some(oid) = gix_fast::rev_parse_commit(dir, git_ref) {
        return Some(oid);
    }
    let spec = format!("{git_ref}^{{commit}}");
    let res = exec_git_default(dir, &["rev-parse", "--verify", &spec])
        .await
        .ok()?;
    if res.code != 0 {
        return None;
    }
    let oid = res.stdout_lossy().trim().to_string();
    if is_valid_oid(&oid) { Some(oid) } else { None }
}

/// Best-effort synchronous deletion of all refs under `prefix`.
pub fn delete_git_refs_with_prefix_sync(repo_dir: impl AsRef<Path>, prefix: &str) {
    let dir = repo_dir.as_ref();
    let mut cmd = StdCommand::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let Ok(out) = cmd
        .arg("-C")
        .arg(dir)
        .args(["for-each-ref", "--format=%(refname)", prefix])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
    else {
        return;
    };
    if !out.status.success() {
        return;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    for ref_name in stdout.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let mut del = StdCommand::new("git");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            del.creation_flags(0x0800_0000);
        }
        let _ = del
            .arg("-C")
            .arg(dir)
            .args(["update-ref", "-d", ref_name])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output();
    }
}
