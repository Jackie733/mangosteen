use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const WSL_DISTRO_CACHE_TTL: Duration = Duration::from_secs(30);
static WSL_DISTRO_CACHE: OnceLock<Mutex<Option<(Instant, Vec<String>)>>> = OnceLock::new();

fn wsl_distro_cache() -> &'static Mutex<Option<(Instant, Vec<String>)>> {
    WSL_DISTRO_CACHE.get_or_init(|| Mutex::new(None))
}

pub fn invalidate_wsl_distro_cache() {
    if let Ok(mut guard) = wsl_distro_cache().lock() {
        *guard = None;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedEditor {
    pub id: String,
    pub label: String,
    pub command: String,
    pub supports_wsl_remote: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorEnvironmentInfo {
    pub editors: Vec<DetectedEditor>,
    pub preferred_editor: Option<String>,
    pub wsl_distros: Vec<String>,
    pub node_wsl_map: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenInEditorRequest {
    pub path: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
    pub editor_id: Option<String>,
    pub node_id: Option<String>,
    pub wsl_distro: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandSpec {
    pub program: String,
    pub args: Vec<String>,
}

struct EditorCandidate {
    id: &'static str,
    label: &'static str,
    bins: &'static [&'static str],
    mac_apps: &'static [&'static str],
    win_rel_paths: &'static [&'static str],
    supports_wsl_remote: bool,
}

const EDITOR_CANDIDATES: &[EditorCandidate] = &[
    EditorCandidate {
        id: "cursor",
        label: "Cursor",
        bins: &["cursor"],
        mac_apps: &["/Applications/Cursor.app/Contents/Resources/app/bin/cursor"],
        win_rel_paths: &["Programs\\cursor\\Cursor.exe"],
        supports_wsl_remote: true,
    },
    EditorCandidate {
        id: "vscode",
        label: "VS Code",
        bins: &["code"],
        mac_apps: &["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"],
        win_rel_paths: &["Programs\\Microsoft VS Code\\Code.exe"],
        supports_wsl_remote: true,
    },
    EditorCandidate {
        id: "zed",
        label: "Zed",
        bins: &["zed"],
        mac_apps: &["/Applications/Zed.app/Contents/MacOS/cli"],
        win_rel_paths: &["Programs\\Zed\\Zed.exe"],
        supports_wsl_remote: false,
    },
    EditorCandidate {
        id: "windsurf",
        label: "Windsurf",
        bins: &["windsurf"],
        mac_apps: &["/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf"],
        win_rel_paths: &["Programs\\Windsurf\\Windsurf.exe"],
        supports_wsl_remote: true,
    },
    EditorCandidate {
        id: "agy",
        label: "Antigravity",
        bins: &["agy"],
        mac_apps: &["/Applications/Antigravity.app/Contents/Resources/app/bin/agy"],
        win_rel_paths: &["Programs\\Antigravity\\Antigravity.exe"],
        supports_wsl_remote: true,
    },
    EditorCandidate {
        id: "webstorm",
        label: "WebStorm",
        bins: &["webstorm"],
        mac_apps: &["/Applications/WebStorm.app/Contents/MacOS/webstorm"],
        win_rel_paths: &[],
        supports_wsl_remote: false,
    },
    EditorCandidate {
        id: "idea",
        label: "IntelliJ IDEA",
        bins: &["idea"],
        mac_apps: &["/Applications/IntelliJ IDEA.app/Contents/MacOS/idea"],
        win_rel_paths: &[],
        supports_wsl_remote: false,
    },
];

fn validate_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("路径不能为空".to_string());
    }
    if trimmed.contains('\0') {
        return Err("路径包含非法字符".to_string());
    }
    Ok(trimmed.to_string())
}

fn validate_wsl_distro(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("WSL 发行版名称格式不正确".to_string());
    }
    Ok(trimmed.to_string())
}

fn is_shell_batch_script(program: &str) -> bool {
    let lower = program.to_ascii_lowercase();
    lower.ends_with(".cmd") || lower.ends_with(".bat")
}

fn find_in_path(bin: &str) -> Option<String> {
    // On Windows, ONLY resolve direct executables (.exe), never .cmd/.bat shell wrappers.
    let exts: &[&str] = if cfg!(windows) { &[".exe"] } else { &[""] };
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for ext in exts {
                let candidate = dir.join(format!("{bin}{ext}"));
                if candidate.is_file() {
                    return Some(candidate.to_string_lossy().to_string());
                }
            }
        }
    }
    // macOS GUI apps launched from Finder/Dock inherit a minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin),
    // so also probe standard Homebrew, user local, and JetBrains Toolbox bin directories.
    #[cfg(target_os = "macos")]
    {
        let mut extra_dirs: Vec<PathBuf> = vec![
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ];
        if let Some(home) = dirs::home_dir() {
            extra_dirs.push(home.join(".local").join("bin"));
            extra_dirs.push(
                home.join("Library")
                    .join("Application Support")
                    .join("JetBrains")
                    .join("Toolbox")
                    .join("scripts"),
            );
        }
        for dir in extra_dirs {
            let candidate = dir.join(bin);
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn find_macos_app_binary(app_path: &str) -> Option<PathBuf> {
    let direct = PathBuf::from(app_path);
    if direct.is_file() {
        return Some(direct);
    }
    if let (Some(home), Some(rel)) = (dirs::home_dir(), app_path.strip_prefix("/Applications/")) {
        let user_app = home.join("Applications").join(rel);
        if user_app.is_file() {
            return Some(user_app);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn macos_app_exists(bundle_name: &str) -> bool {
    if Path::new("/Applications").join(bundle_name).exists() {
        return true;
    }
    if let Some(home) = dirs::home_dir() {
        if home.join("Applications").join(bundle_name).exists() {
            return true;
        }
    }
    false
}

fn detect_candidate(c: &EditorCandidate) -> Option<DetectedEditor> {
    #[cfg(target_os = "windows")]
    {
        for env_key in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Ok(root) = std::env::var(env_key) {
                let base = PathBuf::from(root);
                for rel in c.win_rel_paths {
                    let full = base.join(rel);
                    if full.is_file() {
                        return Some(DetectedEditor {
                            id: c.id.to_string(),
                            label: c.label.to_string(),
                            command: full.to_string_lossy().to_string(),
                            supports_wsl_remote: c.supports_wsl_remote,
                        });
                    }
                    // Also check direct install root (e.g. C:\Program Files\Microsoft VS Code\Code.exe)
                    if let Some(stripped) = rel.strip_prefix("Programs\\") {
                        let direct = base.join(stripped);
                        if direct.is_file() {
                            return Some(DetectedEditor {
                                id: c.id.to_string(),
                                label: c.label.to_string(),
                                command: direct.to_string_lossy().to_string(),
                                supports_wsl_remote: c.supports_wsl_remote,
                            });
                        }
                    }
                }
            }
        }
    }
    for bin in c.bins {
        if let Some(found) = find_in_path(bin) {
            return Some(DetectedEditor {
                id: c.id.to_string(),
                label: c.label.to_string(),
                command: found,
                supports_wsl_remote: c.supports_wsl_remote,
            });
        }
    }
    #[cfg(target_os = "macos")]
    {
        for app_path in c.mac_apps {
            if let Some(found) = find_macos_app_binary(app_path) {
                return Some(DetectedEditor {
                    id: c.id.to_string(),
                    label: c.label.to_string(),
                    command: found.to_string_lossy().to_string(),
                    supports_wsl_remote: c.supports_wsl_remote,
                });
            }
        }
    }
    let _ = (c.mac_apps, c.win_rel_paths, Path::new(""), PathBuf::new());
    None
}

pub fn detect_installed_editors() -> Vec<DetectedEditor> {
    EDITOR_CANDIDATES
        .iter()
        .filter_map(detect_candidate)
        .collect()
}

/// Decodes `wsl.exe -l -q` output which on Windows is often UTF-16LE with BOM/NULs.
pub fn parse_wsl_distro_list(raw: &[u8]) -> Vec<String> {
    let text = if raw.len() >= 2 && (raw.starts_with(&[0xFF, 0xFE]) || raw.iter().skip(1).step_by(2).take(8).all(|&b| b == 0)) {
        let slice = if raw.starts_with(&[0xFF, 0xFE]) { &raw[2..] } else { raw };
        let u16s: Vec<u16> = slice
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else {
        String::from_utf8_lossy(raw).into_owned()
    };

    text.lines()
        .map(|l| l.trim().trim_matches('\0').trim_start_matches('\u{feff}'))
        .filter(|l| !l.is_empty())
        .map(ToString::to_string)
        .collect()
}

fn detect_wsl_distros_uncached() -> Vec<String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Stdio;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["-l", "-q"])
            .stdin(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                return parse_wsl_distro_list(&out.stdout);
            }
        }
    }
    Vec::new()
}

fn detect_wsl_distros_with<F>(now: Instant, probe: F) -> Vec<String>
where
    F: FnOnce() -> Vec<String>,
{
    if let Ok(guard) = wsl_distro_cache().lock() {
        if let Some((cached_at, distros)) = guard.as_ref() {
            if now.saturating_duration_since(*cached_at) < WSL_DISTRO_CACHE_TTL {
                return distros.clone();
            }
        }
    }
    let fresh = probe();
    if let Ok(mut guard) = wsl_distro_cache().lock() {
        *guard = Some((now, fresh.clone()));
    }
    fresh
}

pub fn detect_wsl_distros() -> Vec<String> {
    detect_wsl_distros_with(Instant::now(), detect_wsl_distros_uncached)
}

pub fn linux_path_to_wsl_unc(distro: &str, linux_path: &str) -> String {
    let clean = linux_path.trim_start_matches('/').replace('/', "\\");
    if clean.is_empty() {
        format!(r"\\wsl.localhost\{distro}")
    } else {
        format!(r"\\wsl.localhost\{distro}\{clean}")
    }
}

pub fn build_editor_command(
    editor: &DetectedEditor,
    path: &str,
    line: Option<u32>,
    column: Option<u32>,
    wsl_distro: Option<&str>,
    is_windows: bool,
) -> Result<CommandSpec, String> {
    let clean_path = validate_path(path)?;
    let use_wsl_remote = is_windows
        && clean_path.starts_with('/')
        && wsl_distro.is_some();

    let mut args = Vec::new();

    if use_wsl_remote {
        let distro = validate_wsl_distro(wsl_distro.unwrap())?;
        if editor.supports_wsl_remote {
            args.push("--remote".to_string());
            args.push(format!("wsl+{distro}"));
            if let Some(ln) = line {
                let col = column.unwrap_or(1);
                args.push("--goto".to_string());
                args.push(format!("{clean_path}:{ln}:{col}"));
            } else {
                args.push(clean_path);
            }
        } else {
            // Non-WSL-remote editors (e.g. Zed / JetBrains) receive the Windows UNC path.
            let unc = linux_path_to_wsl_unc(&distro, &clean_path);
            if editor.id == "zed" {
                if let Some(ln) = line {
                    let col = column.unwrap_or(1);
                    args.push(format!("{unc}:{ln}:{col}"));
                } else {
                    args.push(unc);
                }
            } else {
                if let Some(ln) = line {
                    args.push("--line".to_string());
                    args.push(ln.to_string());
                }
                args.push(unc);
            }
        }
    } else if editor.supports_wsl_remote {
        if let Some(ln) = line {
            let col = column.unwrap_or(1);
            args.push("--goto".to_string());
            args.push(format!("{clean_path}:{ln}:{col}"));
        } else {
            args.push(clean_path);
        }
    } else if editor.id == "zed" {
        if let Some(ln) = line {
            let col = column.unwrap_or(1);
            args.push(format!("{clean_path}:{ln}:{col}"));
        } else {
            args.push(clean_path);
        }
    } else {
        if let Some(ln) = line {
            args.push("--line".to_string());
            args.push(ln.to_string());
        }
        args.push(clean_path);
    }

    Ok(CommandSpec {
        program: editor.command.clone(),
        args,
    })
}

pub fn build_terminal_command(
    path: &str,
    wsl_distro: Option<&str>,
    target_os: &str,
) -> Result<CommandSpec, String> {
    let clean_path = validate_path(path)?;
    match target_os {
        "windows" => {
            if clean_path.starts_with('/') {
                if let Some(distro_raw) = wsl_distro {
                    let distro = validate_wsl_distro(distro_raw)?;
                    if find_in_path("wt").is_some() {
                        return Ok(CommandSpec {
                            program: "wt.exe".to_string(),
                            args: vec![
                                "-w".into(),
                                "0".into(),
                                "new-tab".into(),
                                "wsl.exe".into(),
                                "-d".into(),
                                distro,
                                "--cd".into(),
                                clean_path,
                            ],
                        });
                    }
                    return Ok(CommandSpec {
                        program: "wsl.exe".to_string(),
                        args: vec!["-d".into(), distro, "--cd".into(), clean_path],
                    });
                }
            }
            if find_in_path("wt").is_some() {
                Ok(CommandSpec {
                    program: "wt.exe".to_string(),
                    args: vec!["-w".into(), "0".into(), "new-tab".into(), "-d".into(), clean_path],
                })
            } else {
                Ok(CommandSpec {
                    program: "powershell.exe".to_string(),
                    args: vec![
                        "-NoExit".into(),
                        "-Command".into(),
                        format!("Set-Location -LiteralPath '{}'", clean_path.replace('\'', "''")),
                    ],
                })
            }
        }
        "macos" => {
            let app = {
                #[cfg(target_os = "macos")]
                {
                    const CANDIDATES: &[(&str, &str)] = &[
                        ("Ghostty.app", "Ghostty"),
                        ("Warp.app", "Warp"),
                        ("iTerm.app", "iTerm"),
                        ("WezTerm.app", "WezTerm"),
                    ];
                    CANDIDATES
                        .iter()
                        .find_map(|(bundle, name)| macos_app_exists(bundle).then_some(*name))
                        .unwrap_or("Terminal")
                }
                #[cfg(not(target_os = "macos"))]
                {
                    if Path::new("/Applications/Ghostty.app").exists() {
                        "Ghostty"
                    } else if Path::new("/Applications/Warp.app").exists() {
                        "Warp"
                    } else if Path::new("/Applications/iTerm.app").exists() {
                        "iTerm"
                    } else if Path::new("/Applications/WezTerm.app").exists() {
                        "WezTerm"
                    } else {
                        "Terminal"
                    }
                }
            };
            Ok(CommandSpec {
                program: "open".to_string(),
                args: vec!["-a".into(), app.into(), clean_path],
            })
        }
        _ => {
            for (term, flag) in [("kitty", "--directory"), ("alacritty", "--working-directory")] {
                if let Some(bin) = find_in_path(term) {
                    return Ok(CommandSpec {
                        program: bin,
                        args: vec![flag.into(), clean_path],
                    });
                }
            }
            if let Some(bin) = find_in_path("gnome-terminal") {
                return Ok(CommandSpec {
                    program: bin,
                    args: vec![format!("--working-directory={clean_path}")],
                });
            }
            Err("未检测到可用的本地终端应用".to_string())
        }
    }
}

pub fn build_file_manager_command(
    path: &str,
    wsl_distro: Option<&str>,
    target_os: &str,
) -> Result<CommandSpec, String> {
    let clean_path = validate_path(path)?;
    match target_os {
        "windows" => {
            let target = if clean_path.starts_with('/') {
                if let Some(distro_raw) = wsl_distro {
                    let distro = validate_wsl_distro(distro_raw)?;
                    linux_path_to_wsl_unc(&distro, &clean_path)
                } else {
                    clean_path
                }
            } else {
                clean_path
            };
            Ok(CommandSpec {
                program: "explorer.exe".to_string(),
                args: vec![target],
            })
        }
        "macos" => {
            if Path::new(&clean_path).is_file() {
                Ok(CommandSpec {
                    program: "open".to_string(),
                    args: vec!["-R".into(), clean_path],
                })
            } else {
                Ok(CommandSpec {
                    program: "open".to_string(),
                    args: vec![clean_path],
                })
            }
        }
        _ => Ok(CommandSpec {
            program: "xdg-open".to_string(),
            args: vec![clean_path],
        }),
    }
}

fn spawn_detached(spec: &CommandSpec) -> Result<(), String> {
    if is_shell_batch_script(&spec.program) {
        return Err("出于安全原因，禁止通过批处理脚本或命令解释器启动编辑器".to_string());
    }
    Command::new(&spec.program)
        .args(&spec.args)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("启动 {} 失败: {e}", spec.program))
}

pub fn resolve_effective_wsl_distro(
    explicit: Option<&str>,
    node_id: Option<&str>,
    node_wsl_map: &BTreeMap<String, String>,
) -> Option<String> {
    if let Some(d) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(d.to_string());
    }
    if let Some(nid) = node_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(mapped) = node_wsl_map.get(nid).map(|s| s.trim()).filter(|s| !s.is_empty()) {
            return Some(mapped.to_string());
        }
    }
    None
}

pub fn launch_in_editor(
    req: &OpenInEditorRequest,
    preferred_editor: Option<&str>,
    node_wsl_map: &BTreeMap<String, String>,
) -> Result<String, String> {
    let editors = detect_installed_editors();
    if editors.is_empty() {
        return Err("未在本机检测到 Cursor / VS Code / Zed 等代码编辑器".to_string());
    }
    let chosen_id = req
        .editor_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or(preferred_editor);
    let editor = chosen_id
        .and_then(|id| editors.iter().find(|e| e.id == id))
        .unwrap_or(&editors[0]);

    let wsl_distro = resolve_effective_wsl_distro(
        req.wsl_distro.as_deref(),
        req.node_id.as_deref(),
        node_wsl_map,
    );

    if cfg!(windows) && req.path.trim().starts_with('/') && wsl_distro.is_none() {
        return Err("该路径为远端/Linux 路径，请先为对应节点绑定本机 WSL 发行版后再打开".to_string());
    }

    let spec = build_editor_command(
        editor,
        &req.path,
        req.line,
        req.column,
        wsl_distro.as_deref(),
        cfg!(windows),
    )?;
    spawn_detached(&spec)?;
    Ok(editor.label.clone())
}

pub fn launch_in_terminal(
    path: &str,
    node_id: Option<&str>,
    explicit_wsl_distro: Option<&str>,
    node_wsl_map: &BTreeMap<String, String>,
) -> Result<(), String> {
    let wsl_distro = resolve_effective_wsl_distro(
        explicit_wsl_distro,
        node_id,
        node_wsl_map,
    );
    if cfg!(windows) && path.trim().starts_with('/') && wsl_distro.is_none() {
        return Err("该路径为远端/Linux 路径，请先为对应节点绑定本机 WSL 发行版后再打开".to_string());
    }
    let spec = build_terminal_command(path, wsl_distro.as_deref(), std::env::consts::OS)?;
    spawn_detached(&spec)
}

pub fn launch_in_file_manager(
    path: &str,
    node_id: Option<&str>,
    explicit_wsl_distro: Option<&str>,
    node_wsl_map: &BTreeMap<String, String>,
) -> Result<(), String> {
    let wsl_distro = resolve_effective_wsl_distro(
        explicit_wsl_distro,
        node_id,
        node_wsl_map,
    );
    if cfg!(windows) && path.trim().starts_with('/') && wsl_distro.is_none() {
        return Err("该路径为远端/Linux 路径，请先为对应节点绑定本机 WSL 发行版后再打开".to_string());
    }
    let spec = build_file_manager_command(path, wsl_distro.as_deref(), std::env::consts::OS)?;
    spawn_detached(&spec)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cursor_editor() -> DetectedEditor {
        DetectedEditor {
            id: "cursor".into(),
            label: "Cursor".into(),
            command: "cursor".into(),
            supports_wsl_remote: true,
        }
    }

    #[test]
    fn builds_cursor_wsl_remote_and_local_goto_commands() {
        let wsl_dir = build_editor_command(
            &cursor_editor(),
            "/home/tsien/code/app",
            None,
            None,
            Some("Ubuntu-22.04"),
            true,
        )
        .unwrap();
        assert_eq!(
            wsl_dir.args,
            vec!["--remote", "wsl+Ubuntu-22.04", "/home/tsien/code/app"]
        );

        let wsl_line = build_editor_command(
            &cursor_editor(),
            "/home/tsien/code/app/src/main.ts",
            Some(42),
            Some(7),
            Some("Ubuntu"),
            true,
        )
        .unwrap();
        assert_eq!(
            wsl_line.args,
            vec!["--remote", "wsl+Ubuntu", "--goto", "/home/tsien/code/app/src/main.ts:42:7"]
        );

        let mac_line = build_editor_command(
            &cursor_editor(),
            "/Users/dev/app/src/index.ts",
            Some(12),
            None,
            None,
            false,
        )
        .unwrap();
        assert_eq!(mac_line.args, vec!["--goto", "/Users/dev/app/src/index.ts:12:1"]);
    }

    #[test]
    fn converts_wsl_paths_to_windows_unc_and_decodes_utf16_wsl_list() {
        assert_eq!(
            linux_path_to_wsl_unc("Ubuntu", "/home/tsien/code/workbench"),
            r"\\wsl.localhost\Ubuntu\home\tsien\code\workbench"
        );

        let mut utf16 = vec![0xFFu8, 0xFEu8];
        for ch in "Ubuntu-22.04\r\nDebian\r\n".encode_utf16() {
            utf16.extend_from_slice(&ch.to_le_bytes());
        }
        assert_eq!(
            parse_wsl_distro_list(&utf16),
            vec!["Ubuntu-22.04".to_string(), "Debian".to_string()]
        );
    }

    #[test]
    fn rejects_invalid_wsl_distro_names_and_null_paths() {
        assert!(build_editor_command(
            &cursor_editor(),
            "/home/tsien/app",
            None,
            None,
            Some("Ubuntu; calc.exe"),
            true
        )
        .is_err());
        assert!(build_file_manager_command("/home/a\0b", None, "linux").is_err());
    }

    #[test]
    fn refuses_shell_batch_wrappers_and_never_auto_guesses_wsl_distro() {
        let bad_spec = CommandSpec {
            program: r"C:\Users\dev\AppData\Local\Programs\Microsoft VS Code\bin\code.cmd".into(),
            args: vec!["foo & calc".into()],
        };
        assert!(spawn_detached(&bad_spec).is_err());

        let empty_map = BTreeMap::new();
        assert_eq!(resolve_effective_wsl_distro(None, Some("remote-linux"), &empty_map), None);

        let mut map = BTreeMap::new();
        map.insert("wsl-node".into(), "Ubuntu-22.04".into());
        assert_eq!(
            resolve_effective_wsl_distro(None, Some("wsl-node"), &map).as_deref(),
            Some("Ubuntu-22.04")
        );
    }

    #[test]
    fn reveals_existing_file_with_finder_r_flag_and_opens_directory_normally_on_macos() {
        let dir = std::env::temp_dir();
        let dir_spec = build_file_manager_command(dir.to_str().unwrap(), None, "macos").unwrap();
        assert_eq!(dir_spec.program, "open");
        assert_eq!(dir_spec.args, vec![dir.to_str().unwrap().to_string()]);

        let tmp_file = dir.join(format!("mgs-reveal-test-{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&tmp_file, "ok").unwrap();
        let file_spec = build_file_manager_command(tmp_file.to_str().unwrap(), None, "macos").unwrap();
        let _ = std::fs::remove_file(&tmp_file);
        assert_eq!(file_spec.program, "open");
        assert_eq!(file_spec.args, vec!["-R".to_string(), tmp_file.to_str().unwrap().to_string()]);
    }

    #[test]
    fn detect_wsl_distros_cache_hits_within_ttl_expires_and_invalidates() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        invalidate_wsl_distro_cache();
        let calls = AtomicUsize::new(0);
        let t0 = Instant::now();

        let first = detect_wsl_distros_with(t0, || {
            calls.fetch_add(1, Ordering::SeqCst);
            vec!["Ubuntu-22.04".to_string()]
        });
        assert_eq!(first, vec!["Ubuntu-22.04".to_string()]);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Within 30s TTL: returns cached value without invoking probe again.
        let second = detect_wsl_distros_with(t0 + Duration::from_secs(10), || {
            calls.fetch_add(1, Ordering::SeqCst);
            vec!["Debian".to_string()]
        });
        assert_eq!(second, vec!["Ubuntu-22.04".to_string()]);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Manual invalidation forces a fresh probe immediately even within TTL.
        invalidate_wsl_distro_cache();
        let third = detect_wsl_distros_with(t0 + Duration::from_secs(12), || {
            calls.fetch_add(1, Ordering::SeqCst);
            vec!["Ubuntu-22.04".to_string(), "Debian".to_string()]
        });
        assert_eq!(
            third,
            vec!["Ubuntu-22.04".to_string(), "Debian".to_string()]
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // After 30s TTL expires: re-probes automatically.
        let fourth = detect_wsl_distros_with(t0 + Duration::from_secs(45), || {
            calls.fetch_add(1, Ordering::SeqCst);
            vec!["Arch".to_string()]
        });
        assert_eq!(fourth, vec!["Arch".to_string()]);
        assert_eq!(calls.load(Ordering::SeqCst), 3);

        invalidate_wsl_distro_cache();
    }
}
