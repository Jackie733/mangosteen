//! Linux `systemd-logind` user linger probe and enablement helpers.
//!
//! Mirrors `src/cli/linger.ts` with 100% parity.

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, LazyLock};

use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LingerStatus {
    Enabled,
    Disabled,
    Unavailable,
}

impl LingerStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Enabled => "enabled",
            Self::Disabled => "disabled",
            Self::Unavailable => "unavailable",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LingerCommandResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub type LingerCommandFuture =
    Pin<Box<dyn Future<Output = Result<LingerCommandResult, String>> + Send>>;

pub type LingerCommandRunner =
    Arc<dyn Fn(String, Vec<String>) -> LingerCommandFuture + Send + Sync>;

#[derive(Clone)]
pub struct LingerProbeOptions {
    pub env: Option<BTreeMap<String, String>>,
    pub uid: Option<u32>,
    pub username: Option<String>,
    pub run_command: LingerCommandRunner,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LingerResult {
    pub linger: LingerStatus,
    pub linger_warning: Option<String>,
    pub user: Option<String>,
}

static SAFE_LINGER_USER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:[A-Za-z0-9_][A-Za-z0-9._@-]*\$?|\d+)$").expect("valid safe linger user regex")
});
static SIMPLE_SHELL_USER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]+$").expect("valid simple shell user regex"));
static LINGER_YES_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?im)^\s*Linger\s*=\s*yes\s*$").expect("valid linger yes regex"));
static LINGER_NO_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?im)^\s*Linger\s*=\s*no\s*$").expect("valid linger no regex"));

fn is_safe_linger_user(value: &str) -> bool {
    if value.is_empty()
        || value
            .chars()
            .any(|c| c == '\0' || c == '\r' || c == '\n' || c.is_whitespace())
    {
        return false;
    }
    SAFE_LINGER_USER_RE.is_match(value)
}

pub fn current_process_uid() -> Option<u32> {
    #[cfg(unix)]
    {
        // SAFETY: `libc::getuid()` is always safe to call and has no failure modes.
        Some(unsafe { libc::getuid() })
    }
    #[cfg(not(unix))]
    {
        None
    }
}

fn try_os_username() -> Option<String> {
    #[cfg(unix)]
    {
        use std::ffi::CStr;
        let uid = unsafe { libc::getuid() };
        // Use getpwuid_r for thread safety.
        let mut pwd = std::mem::MaybeUninit::<libc::passwd>::uninit();
        let mut buf = vec![0u8; 4096];
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                pwd.as_mut_ptr(),
                buf.as_mut_ptr().cast::<libc::c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == 0 && !result.is_null() {
            let pw_name = unsafe { (*result).pw_name };
            if !pw_name.is_null() {
                let s = unsafe { CStr::from_ptr(pw_name) }
                    .to_string_lossy()
                    .into_owned();
                if !s.is_empty() {
                    return Some(s);
                }
            }
        }
        None
    }
    #[cfg(not(unix))]
    {
        std::env::var("USERNAME")
            .ok()
            .filter(|s| !s.trim().is_empty())
    }
}

fn first_error_line(text: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|part| !part.is_empty())
        .unwrap_or("");
    if line.is_empty() {
        return String::new();
    }
    if line.chars().count() > 200 {
        let prefix: String = line.chars().take(197).collect();
        format!("{prefix}...")
    } else {
        line.to_string()
    }
}

pub fn resolve_linger_user(
    env: Option<&BTreeMap<String, String>>,
    uid: Option<u32>,
    username: Option<&str>,
) -> Option<String> {
    if let Some(u) = username {
        let trimmed = u.trim();
        return if is_safe_linger_user(trimmed) {
            Some(trimmed.to_string())
        } else {
            None
        };
    }

    let current_uid = current_process_uid();
    let target_uid = uid.or(current_uid);

    // When operating as the current process UID, trust the OS account for that UID
    // rather than potentially mismatched USER/LOGNAME env vars.
    if let Some(t_uid) = target_uid
        && target_uid == current_uid
    {
        if let Some(os_user) = try_os_username()
            && is_safe_linger_user(&os_user)
        {
            return Some(os_user);
        }
        let uid_text = t_uid.to_string();
        return is_safe_linger_user(&uid_text).then_some(uid_text);
    }

    let get_env = |key: &str| -> Option<String> {
        match env {
            Some(map) => map.get(key).cloned(),
            None => std::env::var(key).ok(),
        }
    };

    let candidates: Vec<Option<String>> = match target_uid {
        Some(t_uid) => vec![get_env("USER"), get_env("LOGNAME"), Some(t_uid.to_string())],
        None => vec![try_os_username(), get_env("USER"), get_env("LOGNAME")],
    };

    for candidate in candidates.into_iter().flatten() {
        let trimmed = candidate.trim();
        if is_safe_linger_user(trimmed) {
            return Some(trimmed.to_string());
        }
    }
    None
}

pub fn format_manual_linger_command(user: Option<&str>) -> Option<String> {
    let user = user?;
    if !is_safe_linger_user(user) {
        return None;
    }
    if SIMPLE_SHELL_USER_RE.is_match(user) {
        Some(format!("sudo loginctl enable-linger {user}"))
    } else {
        Some(format!("sudo loginctl enable-linger '{user}'"))
    }
}

fn format_disabled_warning(user: Option<&str>, skipped: bool, reason: Option<&str>) -> String {
    let cmd = format_manual_linger_command(user);
    let cmd_hint = match cmd {
        Some(c) => format!("可手动执行：{c}"),
        None => "可手动执行 sudo loginctl enable-linger <user> 开启".to_string(),
    };
    if skipped {
        return format!(
            "已通过 --no-linger 跳过自动启用 linger，断开会话或注销后不保活；如需开启{cmd_hint}。"
        );
    }
    if let Some(r) = reason
        && !r.is_empty()
    {
        return format!("未能自动启用 linger（{r}），断开会话或注销后不保活；{cmd_hint}。");
    }
    format!("当前未启用 linger，断开会话或注销后不保活；{cmd_hint}。")
}

fn format_unavailable_warning(user: Option<&str>, reason: Option<&str>) -> String {
    let cmd = format_manual_linger_command(user);
    let reason_part = match reason {
        Some(r) if !r.is_empty() => format!("（{r}）"),
        _ => String::new(),
    };
    let cmd_part = match cmd {
        Some(c) => format!("；如宿主机支持 systemd-logind，可手动执行：{c}"),
        None => String::new(),
    };
    format!("无法检测或启用 linger{reason_part}，断开会话或注销后不保活{cmd_part}。")
}

fn is_enoent_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("enoent")
        || lower.contains("command not found")
        || lower.contains("no such file or directory")
}

pub async fn probe_user_linger(options: &LingerProbeOptions) -> LingerResult {
    let user = resolve_linger_user(
        options.env.as_ref(),
        options.uid,
        options.username.as_deref(),
    );
    let Some(user) = user else {
        return LingerResult {
            linger: LingerStatus::Unavailable,
            user: None,
            linger_warning: Some(format_unavailable_warning(
                None,
                Some("无法确定当前 Linux 用户名"),
            )),
        };
    };

    let res = match (options.run_command)(
        "loginctl".to_string(),
        vec![
            "--property=Linger".to_string(),
            "show-user".to_string(),
            user.clone(),
        ],
    )
    .await
    {
        Ok(r) => r,
        Err(msg) => {
            let reason = if is_enoent_message(&msg) {
                "未找到 loginctl".to_string()
            } else {
                let first = first_error_line(&msg);
                if first.is_empty() {
                    "loginctl 执行失败".to_string()
                } else {
                    first
                }
            };
            return LingerResult {
                linger: LingerStatus::Unavailable,
                linger_warning: Some(format_unavailable_warning(Some(&user), Some(&reason))),
                user: Some(user),
            };
        }
    };

    if res.exit_code == 0 {
        if LINGER_YES_RE.is_match(&res.stdout) {
            return LingerResult {
                linger: LingerStatus::Enabled,
                linger_warning: None,
                user: Some(user),
            };
        }
        if LINGER_NO_RE.is_match(&res.stdout) {
            return LingerResult {
                linger: LingerStatus::Disabled,
                linger_warning: Some(format_disabled_warning(Some(&user), false, None)),
                user: Some(user),
            };
        }
        return LingerResult {
            linger: LingerStatus::Unavailable,
            linger_warning: Some(format_unavailable_warning(
                Some(&user),
                Some("loginctl 未返回有效的 Linger 状态"),
            )),
            user: Some(user),
        };
    }

    let combined = format!("{}\n{}", res.stderr, res.stdout);
    if combined
        .to_ascii_lowercase()
        .contains("not logged in or lingering")
    {
        return LingerResult {
            linger: LingerStatus::Disabled,
            linger_warning: Some(format_disabled_warning(Some(&user), false, None)),
            user: Some(user),
        };
    }

    let detail = first_error_line(if !res.stderr.is_empty() {
        &res.stderr
    } else {
        &res.stdout
    });
    let reason = if is_enoent_message(&detail) {
        "未找到 loginctl".to_string()
    } else if !detail.is_empty() {
        detail
    } else {
        format!("loginctl 退出码 {}", res.exit_code)
    };

    LingerResult {
        linger: LingerStatus::Unavailable,
        linger_warning: Some(format_unavailable_warning(Some(&user), Some(&reason))),
        user: Some(user),
    }
}

pub async fn ensure_user_linger(options: &LingerProbeOptions, no_linger: bool) -> LingerResult {
    let probed = probe_user_linger(options).await;
    if probed.linger == LingerStatus::Enabled {
        return LingerResult {
            linger: LingerStatus::Enabled,
            linger_warning: None,
            user: probed.user,
        };
    }

    if no_linger {
        if probed.linger == LingerStatus::Disabled {
            return LingerResult {
                linger: LingerStatus::Disabled,
                linger_warning: Some(format_disabled_warning(probed.user.as_deref(), true, None)),
                user: probed.user,
            };
        }
        return probed;
    }

    if probed.linger == LingerStatus::Unavailable {
        return probed;
    }
    let Some(user) = probed.user.clone() else {
        return probed;
    };

    let mut enable_failure_reason: Option<String> = None;
    match (options.run_command)(
        "loginctl".to_string(),
        vec![
            "--no-ask-password".to_string(),
            "enable-linger".to_string(),
            user.clone(),
        ],
    )
    .await
    {
        Ok(enabled) => {
            if enabled.exit_code != 0 {
                let detail = first_error_line(if !enabled.stderr.is_empty() {
                    &enabled.stderr
                } else {
                    &enabled.stdout
                });
                enable_failure_reason = Some(if detail.is_empty() {
                    format!("loginctl 退出码 {}", enabled.exit_code)
                } else {
                    detail
                });
            }
        }
        Err(msg) => {
            let reason = if is_enoent_message(&msg) {
                "未找到 loginctl".to_string()
            } else {
                let first = first_error_line(&msg);
                if first.is_empty() {
                    "loginctl 执行失败".to_string()
                } else {
                    first
                }
            };
            enable_failure_reason = Some(reason);
        }
    }

    let verified = probe_user_linger(options).await;
    if verified.linger == LingerStatus::Enabled {
        return LingerResult {
            linger: LingerStatus::Enabled,
            linger_warning: None,
            user: verified.user,
        };
    }
    if let Some(reason) = enable_failure_reason {
        if verified.linger == LingerStatus::Disabled {
            return LingerResult {
                linger: LingerStatus::Disabled,
                linger_warning: Some(format_disabled_warning(Some(&user), false, Some(&reason))),
                user: Some(user),
            };
        }
        return LingerResult {
            linger: LingerStatus::Unavailable,
            linger_warning: Some(format_unavailable_warning(Some(&user), Some(&reason))),
            user: Some(user),
        };
    }
    verified
}

pub fn format_linger_status_lines(
    linger: Option<LingerStatus>,
    linger_warning: Option<&str>,
) -> Vec<String> {
    let Some(linger) = linger else {
        return Vec::new();
    };
    if linger == LingerStatus::Enabled {
        return vec!["  会话保活 (linger)：已启用".to_string()];
    }
    let label = match linger {
        LingerStatus::Disabled => "未启用（断开会话或注销后不保活）",
        LingerStatus::Unavailable => "不可用（断开会话或注销后不保活）",
        LingerStatus::Enabled => unreachable!(),
    };
    let mut lines = vec![format!("  会话保活 (linger)：{label}")];
    if let Some(warn) = linger_warning
        && !warn.is_empty()
    {
        lines.push(format!("  提示：{warn}"));
    }
    lines
}
