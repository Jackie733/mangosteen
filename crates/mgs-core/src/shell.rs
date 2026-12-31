//! Cross-platform shell resolution, interactive terminal shell selection,
//! Windows `.cmd` shim unwrapping, and safe `cmd.exe` argument escaping.
//!
//! Mirrors `src/core/shell.ts`.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::OnceLock;

use mgs_protocol::{
    MangosteenError, MangosteenErrorCode, MangosteenResult, ProjectShellPreference,
};
use regex::Regex;

pub const DEFAULT_HUB_PORT_POSIX: u16 = 4318;
pub const DEFAULT_HUB_PORT_WIN32: u16 = 4319;

/// Returns the default loopback port for a local Hub runtime
/// (`4319` on Windows to avoid WSL2 `4318` forwarding collisions).
pub fn default_hub_port(platform: Option<&str>) -> u16 {
    let p = platform.unwrap_or(current_platform());
    if p == "win32" {
        DEFAULT_HUB_PORT_WIN32
    } else {
        DEFAULT_HUB_PORT_POSIX
    }
}

fn current_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

pub type WhichFn<'a> = dyn Fn(&str) -> Option<String> + Send + Sync + 'a;
pub type ExistsFn<'a> = dyn Fn(&str) -> bool + Send + Sync + 'a;
pub type IsExecutableFn<'a> = dyn Fn(&str) -> bool + Send + Sync + 'a;
pub type ReadFileFn<'a> = dyn Fn(&str) -> io::Result<String> + Send + Sync + 'a;

/// Injectable environment/filesystem lookups for cross-platform shell resolution and testing.
#[derive(Default)]
pub struct ShellResolveDeps<'a> {
    pub platform: Option<&'a str>,
    pub env: Option<&'a HashMap<String, String>>,
    pub which: Option<&'a WhichFn<'a>>,
    pub exists: Option<&'a ExistsFn<'a>>,
    pub is_executable: Option<&'a IsExecutableFn<'a>>,
    pub read_file: Option<&'a ReadFileFn<'a>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ShellKind {
    Bash,
    Sh,
    Powershell,
    GitBash,
    Cmd,
}

impl ShellKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Bash => "bash",
            Self::Sh => "sh",
            Self::Powershell => "powershell",
            Self::GitBash => "git-bash",
            Self::Cmd => "cmd",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedShellCommand {
    pub command: String,
    pub args: Vec<String>,
    pub kind: ShellKind,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InteractiveTerminalShell {
    pub cmd: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedWindowsCmdShim {
    pub command: String,
    pub prefix_args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCommandSpawn {
    pub command: String,
    pub args: Vec<String>,
    pub used_cmd_fallback: bool,
}

fn default_is_executable(target: &str, platform: &str) -> bool {
    let path = Path::new(target);
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    if platform != "win32" {
        use std::os::unix::fs::PermissionsExt;
        return (meta.permissions().mode() & 0o111) != 0;
    }
    let _ = platform;
    true
}

/// Resolves an executable on `PATH` (best-effort equivalent to `Bun.which`).
pub fn which_in_path(cmd: &str) -> Option<String> {
    if cmd.is_empty() {
        return None;
    }
    let platform = current_platform();
    if cmd.contains('/') || cmd.contains('\\') {
        return default_is_executable(cmd, platform).then(|| cmd.to_string());
    }
    let path_var = std::env::var_os("PATH")?;
    let pathext: Vec<String> = if platform == "win32" {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
            .split(';')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect()
    } else {
        Vec::new()
    };

    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(cmd);
        let cand_str = candidate.to_string_lossy();
        if default_is_executable(&cand_str, platform) {
            return Some(cand_str.into_owned());
        }
        if platform == "win32" && !cmd.contains('.') {
            for ext in &pathext {
                let with_ext = dir.join(format!("{cmd}{ext}"));
                let s = with_ext.to_string_lossy();
                if default_is_executable(&s, platform) {
                    return Some(s.into_owned());
                }
            }
        }
    }
    None
}

fn env_get(deps: &ShellResolveDeps<'_>, key: &str) -> Option<String> {
    if let Some(env_map) = deps.env {
        env_map.get(key).cloned()
    } else {
        std::env::var(key).ok()
    }
}

fn lookup_which(deps: &ShellResolveDeps<'_>, cmd: &str) -> Option<String> {
    match deps.which {
        Some(f) => f(cmd),
        None => which_in_path(cmd),
    }
}

fn check_exists(deps: &ShellResolveDeps<'_>, target: &str) -> bool {
    match deps.exists {
        Some(f) => f(target),
        None => Path::new(target).exists(),
    }
}

fn check_executable(deps: &ShellResolveDeps<'_>, target: &str, platform: &str) -> bool {
    match deps.is_executable {
        Some(f) => f(target),
        None => default_is_executable(target, platform),
    }
}

fn read_text(deps: &ShellResolveDeps<'_>, target: &str) -> io::Result<String> {
    match deps.read_file {
        Some(f) => f(target),
        None => fs::read_to_string(target),
    }
}

// --- Pure Win32 path helpers (platform-independent so win32 resolution works identically on POSIX) ---

fn win32_is_absolute(p: &str) -> bool {
    let bytes = p.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return bytes.get(2).is_some_and(|&b| b == b'\\' || b == b'/');
    }
    p.starts_with('\\') || p.starts_with('/')
}

fn win32_dirname(p: &str) -> String {
    let trimmed = p.trim_end_matches(['\\', '/']);
    if trimmed.is_empty() {
        return if p.starts_with('\\') || p.starts_with('/') {
            "\\".to_string()
        } else {
            ".".to_string()
        };
    }
    if trimmed.len() == 2
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':'
    {
        return format!("{trimmed}\\");
    }
    match trimmed.rfind(['\\', '/']) {
        Some(idx) => {
            let head = &trimmed[..idx];
            if head.is_empty() {
                "\\".to_string()
            } else if head.len() == 2
                && head.as_bytes()[0].is_ascii_alphabetic()
                && head.as_bytes()[1] == b':'
            {
                format!("{head}\\")
            } else {
                head.to_string()
            }
        }
        None => ".".to_string(),
    }
}

fn win32_normalize(p: &str) -> String {
    let replaced = p.replace('/', "\\");
    let (prefix, rest) = if let Some(after) = replaced.strip_prefix("\\\\") {
        // UNC prefix `\\server\share`
        let mut parts = after.split('\\');
        match (parts.next(), parts.next()) {
            (Some(server), Some(share)) if !server.is_empty() && !share.is_empty() => {
                let prefix_len = 2 + server.len() + 1 + share.len();
                (
                    format!("\\\\{server}\\{share}"),
                    replaced[prefix_len..].trim_start_matches('\\'),
                )
            }
            _ => ("\\".to_string(), after.trim_start_matches('\\')),
        }
    } else if replaced.len() >= 2
        && replaced.as_bytes()[0].is_ascii_alphabetic()
        && replaced.as_bytes()[1] == b':'
    {
        let drive = &replaced[..2];
        let after = &replaced[2..];
        if let Some(stripped) = after.strip_prefix('\\') {
            (format!("{drive}\\"), stripped)
        } else {
            (drive.to_string(), after)
        }
    } else if let Some(stripped) = replaced.strip_prefix('\\') {
        ("\\".to_string(), stripped)
    } else {
        (String::new(), replaced.as_str())
    };

    let rooted = prefix.ends_with('\\') || prefix.starts_with("\\\\");
    let mut stack: Vec<&str> = Vec::new();
    for seg in rest.split('\\') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(&top) = stack.last()
                && top != ".."
            {
                stack.pop();
            } else if !rooted {
                stack.push("..");
            }
        } else {
            stack.push(seg);
        }
    }

    let joined = stack.join("\\");
    if prefix.is_empty() {
        if joined.is_empty() {
            ".".to_string()
        } else {
            joined
        }
    } else if prefix.ends_with('\\') {
        format!("{prefix}{joined}")
    } else if prefix.starts_with("\\\\") {
        if joined.is_empty() {
            format!("{prefix}\\")
        } else {
            format!("{prefix}\\{joined}")
        }
    } else {
        format!("{prefix}{joined}")
    }
}

fn win32_join(parts: &[&str]) -> String {
    let raw = parts
        .iter()
        .copied()
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join("\\");
    win32_normalize(&raw)
}

fn win32_extname(p: &str) -> &str {
    let base = match p.rfind(['\\', '/']) {
        Some(idx) => &p[idx + 1..],
        None => p,
    };
    match base.rfind('.') {
        Some(idx) if idx > 0 => &base[idx..],
        _ => "",
    }
}

fn find_windows_git_bash(deps: &ShellResolveDeps<'_>) -> Option<String> {
    static SYS32_BASH_RE: OnceLock<Regex> = OnceLock::new();
    let sys32_re = SYS32_BASH_RE.get_or_init(|| Regex::new(r"(?i)\\system32\\bash\.exe$").unwrap());

    let mut candidates: Vec<String> = Vec::new();
    if let Some(git_bin) = lookup_which(deps, "git.exe").or_else(|| lookup_which(deps, "git")) {
        let git_dir = win32_dirname(&git_bin);
        let git_root = win32_dirname(&git_dir);
        candidates.push(win32_join(&[&git_root, "bin", "bash.exe"]));
        candidates.push(win32_join(&[&git_root, "usr", "bin", "bash.exe"]));
    }

    let program_files = env_get(deps, "ProgramFiles")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| r"C:\Program Files".to_string());
    let program_files_x86 = env_get(deps, "ProgramFiles(x86)")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| r"C:\Program Files (x86)".to_string());
    let local_app_data = env_get(deps, "LOCALAPPDATA").filter(|s| !s.is_empty());

    candidates.push(win32_join(&[&program_files, "Git", "bin", "bash.exe"]));
    candidates.push(win32_join(&[
        &program_files,
        "Git",
        "usr",
        "bin",
        "bash.exe",
    ]));
    candidates.push(win32_join(&[&program_files_x86, "Git", "bin", "bash.exe"]));
    if let Some(lad) = local_app_data {
        candidates.push(win32_join(&[&lad, "Programs", "Git", "bin", "bash.exe"]));
    }

    if let Some(on_path) = lookup_which(deps, "bash.exe").or_else(|| lookup_which(deps, "bash"))
        && !sys32_re.is_match(&on_path)
    {
        candidates.push(on_path);
    }

    candidates
        .into_iter()
        .find(|candidate| !candidate.is_empty() && check_exists(deps, candidate))
}

fn find_windows_powershell(deps: &ShellResolveDeps<'_>) -> String {
    lookup_which(deps, "pwsh.exe")
        .or_else(|| lookup_which(deps, "pwsh"))
        .or_else(|| lookup_which(deps, "powershell.exe"))
        .or_else(|| lookup_which(deps, "powershell"))
        .unwrap_or_else(|| "powershell.exe".to_string())
}

/// Resolves the shell binary and argument list for executing project checks, worktree setup scripts,
/// and preview commands. Defaults to PowerShell (`pwsh` -> `powershell.exe`) on Windows and `bash`/`sh` on POSIX.
pub fn resolve_execution_shell(
    script: &str,
    preference: Option<ProjectShellPreference>,
    deps: &ShellResolveDeps<'_>,
) -> ResolvedShellCommand {
    let platform = deps.platform.unwrap_or(current_platform());
    let pref = preference.unwrap_or(ProjectShellPreference::Auto);

    if platform != "win32" {
        if let Some(bash) = lookup_which(deps, "bash") {
            return ResolvedShellCommand {
                command: bash,
                args: vec!["-lc".to_string(), script.to_string()],
                kind: ShellKind::Bash,
            };
        }
        return ResolvedShellCommand {
            command: "sh".to_string(),
            args: vec!["-lc".to_string(), script.to_string()],
            kind: ShellKind::Sh,
        };
    }

    if pref == ProjectShellPreference::Cmd {
        let comspec = env_get(deps, "ComSpec")
            .and_then(|s| {
                let t = s.trim();
                (!t.is_empty()).then(|| t.to_string())
            })
            .or_else(|| {
                env_get(deps, "COMSPEC").and_then(|s| {
                    let t = s.trim();
                    (!t.is_empty()).then(|| t.to_string())
                })
            })
            .unwrap_or_else(|| "cmd.exe".to_string());
        return ResolvedShellCommand {
            command: comspec,
            args: vec![
                "/d".to_string(),
                "/s".to_string(),
                "/c".to_string(),
                script.to_string(),
            ],
            kind: ShellKind::Cmd,
        };
    }

    if pref == ProjectShellPreference::GitBash
        && let Some(git_bash) = find_windows_git_bash(deps)
    {
        return ResolvedShellCommand {
            command: git_bash,
            args: vec!["-lc".to_string(), script.to_string()],
            kind: ShellKind::GitBash,
        };
    }

    let ps = find_windows_powershell(deps);
    ResolvedShellCommand {
        command: ps,
        args: vec![
            "-NoProfile".to_string(),
            "-NonInteractive".to_string(),
            "-ExecutionPolicy".to_string(),
            "Bypass".to_string(),
            "-Command".to_string(),
            script.to_string(),
        ],
        kind: ShellKind::Powershell,
    }
}

/// Resolves the interactive shell for persistent worktree terminals.
/// Uses PowerShell (`pwsh.exe` -> `powershell.exe` -> `cmd.exe`) on Windows ConPTY
/// and `$SHELL`/`bash`/`zsh`/`sh` on POSIX.
pub fn resolve_interactive_terminal_shell(
    override_shell: Option<&str>,
    deps: &ShellResolveDeps<'_>,
) -> InteractiveTerminalShell {
    static PS_NAME_RE: OnceLock<Regex> = OnceLock::new();
    let platform = deps.platform.unwrap_or(current_platform());

    if platform == "win32" {
        let ps_re = PS_NAME_RE
            .get_or_init(|| Regex::new(r"(?i)(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$").unwrap());

        let comspec_fallback = env_get(deps, "ComSpec")
            .or_else(|| env_get(deps, "COMSPEC"))
            .or_else(|| lookup_which(deps, "cmd.exe"))
            .unwrap_or_else(|| "cmd.exe".to_string());

        let candidates: [(Option<String>, Option<bool>); 4] = [
            (override_shell.map(ToString::to_string), None),
            (
                lookup_which(deps, "pwsh.exe").or_else(|| lookup_which(deps, "pwsh")),
                Some(true),
            ),
            (
                lookup_which(deps, "powershell.exe").or_else(|| lookup_which(deps, "powershell")),
                Some(true),
            ),
            (Some(comspec_fallback), Some(false)),
        ];

        for (value, is_ps_hint) in candidates {
            if let Some(raw) = value {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let is_ps = is_ps_hint.unwrap_or_else(|| ps_re.is_match(trimmed));
                return InteractiveTerminalShell {
                    cmd: trimmed.to_string(),
                    args: if is_ps {
                        vec!["-NoLogo".to_string()]
                    } else {
                        Vec::new()
                    },
                };
            }
        }
        return InteractiveTerminalShell {
            cmd: "powershell.exe".to_string(),
            args: vec!["-NoLogo".to_string()],
        };
    }

    let env_shell = env_get(deps, "SHELL");
    let candidates: [Option<&str>; 5] = [
        override_shell,
        env_shell.as_deref(),
        Some("/bin/bash"),
        Some("/bin/zsh"),
        Some("/bin/sh"),
    ];

    for cand in candidates.into_iter().flatten() {
        if cand.trim().is_empty() {
            continue;
        }
        if check_executable(deps, cand, platform) {
            let base = Path::new(cand)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            let args = if base == "bash" || base == "zsh" {
                vec!["-i".to_string()]
            } else {
                Vec::new()
            };
            return InteractiveTerminalShell {
                cmd: cand.to_string(),
                args,
            };
        }
    }

    InteractiveTerminalShell {
        cmd: "/bin/sh".to_string(),
        args: Vec::new(),
    }
}

/// Escapes a single argument safely for Windows `cmd.exe /d /s /c`.
pub fn escape_windows_cmd_arg(arg: &str) -> MangosteenResult<String> {
    if arg.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "Windows 命令参数不能包含控制字符或换行符",
        ));
    }
    let mut double_escaped = String::with_capacity(arg.len() + 4);
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2) {
                double_escaped.push('\\');
            }
            backslashes = 0;
            double_escaped.push_str("\\\"");
        } else {
            for _ in 0..backslashes {
                double_escaped.push('\\');
            }
            backslashes = 0;
            double_escaped.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        double_escaped.push('\\');
    }

    let quoted = format!("\"{double_escaped}\"");
    let mut out = String::with_capacity(quoted.len() + 4);
    for ch in quoted.chars() {
        if matches!(ch, '%' | '!' | '^' | '&' | '|' | '<' | '>' | '(' | ')') {
            out.push('^');
        }
        out.push(ch);
    }
    Ok(out)
}

/// Builds a safely escaped Windows `cmd.exe /d /s /c` command line from an executable and args.
pub fn build_windows_cmd_line(executable: &str, args: &[String]) -> MangosteenResult<String> {
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(escape_windows_cmd_arg(executable)?);
    for arg in args {
        parts.push(escape_windows_cmd_arg(arg)?);
    }
    Ok(parts.join(" "))
}

/// Parses standard npm / pnpm / bun Windows `.cmd` shims to extract the underlying JS/TS entry point
/// and interpreter so Mangosteen can spawn the runtime directly without going through `cmd.exe`.
pub fn parse_windows_cmd_shim(
    shim_path: &str,
    deps: &ShellResolveDeps<'_>,
) -> Option<ParsedWindowsCmdShim> {
    static SCRIPT_RE: OnceLock<Regex> = OnceLock::new();
    static BUN_RE: OnceLock<Regex> = OnceLock::new();
    static NODE_RE: OnceLock<Regex> = OnceLock::new();

    let content = read_text(deps, shim_path).ok()?;
    let script_re = SCRIPT_RE.get_or_init(|| {
        Regex::new(r#"(?i)"%(?:~?dp0|basedir)%[\\/]+([^"\r\n]+\.(?:[cm]?js|ts))""#).unwrap()
    });
    let caps = script_re.captures(&content)?;
    let rel_raw = caps.get(1)?.as_str();
    let rel_script = rel_raw.replace('/', "\\");
    let dir = win32_dirname(shim_path);
    let resolved_script = win32_normalize(&win32_join(&[&dir, &rel_script]));
    if !check_exists(deps, &resolved_script) {
        return None;
    }

    let bun_re = BUN_RE.get_or_init(|| Regex::new(r"(?i)\bbun(?:\.exe)?\b").unwrap());
    let node_re = NODE_RE.get_or_init(|| Regex::new(r"(?i)\bnode(?:\.exe)?\b").unwrap());
    let uses_bun = bun_re.is_match(&content) && !node_re.is_match(&content);

    let local_node = win32_join(&[&dir, "node.exe"]);
    let local_bun = win32_join(&[&dir, "bun.exe"]);

    if uses_bun {
        let bun_cmd = if check_exists(deps, &local_bun) {
            local_bun
        } else {
            lookup_which(deps, "bun.exe").or_else(|| lookup_which(deps, "bun"))?
        };
        return Some(ParsedWindowsCmdShim {
            command: bun_cmd,
            prefix_args: vec![resolved_script],
        });
    }

    let node_cmd = if check_exists(deps, &local_node) {
        local_node
    } else {
        lookup_which(deps, "node.exe").or_else(|| lookup_which(deps, "node"))?
    };
    Some(ParsedWindowsCmdShim {
        command: node_cmd,
        prefix_args: vec![resolved_script],
    })
}

/// Resolves a command + arguments for safe spawning on Windows without `shell: true`:
/// - `.exe` / `.com`: spawned directly.
/// - `.cmd` / `.bat`: prefers a sibling `.exe`, then parses npm/pnpm/bun shims to invoke `node.exe`/`bun.exe` directly,
///   falling back to `cmd.exe /d /s /c` with strict escaping only for arbitrary batch files.
/// - POSIX: returns `{ command, args }` unchanged.
pub fn resolve_command_spawn(
    command: &str,
    args: &[String],
    deps: &ShellResolveDeps<'_>,
) -> MangosteenResult<ResolvedCommandSpawn> {
    let platform = deps.platform.unwrap_or(current_platform());
    if platform != "win32" {
        return Ok(ResolvedCommandSpawn {
            command: command.to_string(),
            args: args.to_vec(),
            used_cmd_fallback: false,
        });
    }

    let trimmed = command.trim();
    let resolved = if win32_is_absolute(trimmed) {
        trimmed.to_string()
    } else {
        lookup_which(deps, trimmed).unwrap_or_else(|| trimmed.to_string())
    };
    let ext = win32_extname(&resolved).to_ascii_lowercase();

    if ext == ".cmd" || ext == ".bat" {
        let stem = &resolved[..resolved.len() - ext.len()];
        let sibling_exe = format!("{stem}.exe");
        if check_exists(deps, &sibling_exe) {
            return Ok(ResolvedCommandSpawn {
                command: sibling_exe,
                args: args.to_vec(),
                used_cmd_fallback: false,
            });
        }
        if let Some(parsed) = parse_windows_cmd_shim(&resolved, deps) {
            let mut full_args = parsed.prefix_args;
            full_args.extend(args.iter().cloned());
            return Ok(ResolvedCommandSpawn {
                command: parsed.command,
                args: full_args,
                used_cmd_fallback: false,
            });
        }
        let comspec = env_get(deps, "ComSpec")
            .and_then(|s| {
                let t = s.trim();
                (!t.is_empty()).then(|| t.to_string())
            })
            .or_else(|| {
                env_get(deps, "COMSPEC").and_then(|s| {
                    let t = s.trim();
                    (!t.is_empty()).then(|| t.to_string())
                })
            })
            .unwrap_or_else(|| "cmd.exe".to_string());
        let cmd_line = build_windows_cmd_line(&resolved, args)?;
        return Ok(ResolvedCommandSpawn {
            command: comspec,
            args: vec![
                "/d".to_string(),
                "/s".to_string(),
                "/c".to_string(),
                cmd_line,
            ],
            used_cmd_fallback: true,
        });
    }

    Ok(ResolvedCommandSpawn {
        command: resolved,
        args: args.to_vec(),
        used_cmd_fallback: false,
    })
}
