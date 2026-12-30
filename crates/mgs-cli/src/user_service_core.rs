//! Shared user-level service helpers: proxy environment persistence, XML/systemd escaping,
//! and Windows Task Scheduler 1.2 XML rendering.
//!
//! Mirrors `src/cli/user_service_core.ts` with 100% parity.

use std::collections::BTreeMap;

use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ServiceManagerKind {
    Launchd,
    Systemd,
    Schtasks,
}

impl ServiceManagerKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Launchd => "launchd",
            Self::Systemd => "systemd",
            Self::Schtasks => "schtasks",
        }
    }
}

/// Standard proxy environment variables persisted across managed service installs.
pub const PROXY_ENV_KEYS: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
];

const PROXY_ENDPOINT_KEYS: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
];

pub const DEFAULT_SERVICE_TEXT_ERROR: &str =
    "服务路径和环境值不能包含控制字符或换行符（NUL、CR 或 LF）";

pub fn validate_service_text<'a>(value: &'a str, error_message: &str) -> MangosteenResult<&'a str> {
    if value.contains('\0') || value.contains('\r') || value.contains('\n') {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            error_message,
        ));
    }
    Ok(value)
}

/// Formats a single Windows command-line argument safely for Task Scheduler `<Arguments>`.
pub fn quote_windows_task_arg(value: &str) -> MangosteenResult<String> {
    let clean = validate_service_text(value, DEFAULT_SERVICE_TEXT_ERROR)?;
    let needs_quote = clean.is_empty()
        || clean.chars().any(|c| {
            c.is_whitespace() || matches!(c, '"' | '&' | '|' | '<' | '>' | '^' | '(' | ')')
        });
    if !needs_quote {
        return Ok(clean.to_string());
    }
    let mut out = String::with_capacity(clean.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in clean.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    Ok(out)
}

pub struct WindowsTaskXmlOptions<'a> {
    pub marker: &'a str,
    pub description: &'a str,
    pub command: &'a str,
    pub arguments: &'a [String],
    pub working_directory: &'a str,
}

/// Renders a user-level Windows Task Scheduler 1.2 XML definition (LogonTrigger, LeastPrivilege,
/// Hidden, no UAC, no SCM Session 0) carrying the Mangosteen ownership marker.
pub fn build_windows_task_xml(opts: &WindowsTaskXmlOptions<'_>) -> MangosteenResult<String> {
    let mut quoted_args = Vec::with_capacity(opts.arguments.len());
    for arg in opts.arguments {
        quoted_args.push(quote_windows_task_arg(arg)?);
    }
    let args_line = quoted_args.join(" ");
    let lines = [
        r#"<?xml version="1.0" encoding="UTF-16"?>"#.to_string(),
        format!("<!-- {} -->", escape_xml(opts.marker)?),
        r#"<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">"#
            .to_string(),
        "  <RegistrationInfo>".to_string(),
        format!(
            "    <Description>{}</Description>",
            escape_xml(opts.description)?
        ),
        "  </RegistrationInfo>".to_string(),
        "  <Triggers>".to_string(),
        "    <LogonTrigger>".to_string(),
        "      <Enabled>true</Enabled>".to_string(),
        "    </LogonTrigger>".to_string(),
        "  </Triggers>".to_string(),
        "  <Principals>".to_string(),
        r#"    <Principal id="Author">"#.to_string(),
        "      <LogonType>InteractiveToken</LogonType>".to_string(),
        "      <RunLevel>LeastPrivilege</RunLevel>".to_string(),
        "    </Principal>".to_string(),
        "  </Principals>".to_string(),
        "  <Settings>".to_string(),
        "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>".to_string(),
        "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>".to_string(),
        "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>".to_string(),
        "    <AllowHardTerminate>true</AllowHardTerminate>".to_string(),
        "    <StartWhenAvailable>true</StartWhenAvailable>".to_string(),
        "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>".to_string(),
        "    <AllowStartOnDemand>true</AllowStartOnDemand>".to_string(),
        "    <Enabled>true</Enabled>".to_string(),
        "    <Hidden>true</Hidden>".to_string(),
        "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>".to_string(),
        "    <RestartOnFailure>".to_string(),
        "      <Interval>PT1M</Interval>".to_string(),
        "      <Count>3</Count>".to_string(),
        "    </RestartOnFailure>".to_string(),
        "  </Settings>".to_string(),
        r#"  <Actions Context="Author">"#.to_string(),
        "    <Exec>".to_string(),
        format!("      <Command>{}</Command>", escape_xml(opts.command)?),
        format!("      <Arguments>{}</Arguments>", escape_xml(&args_line)?),
        format!(
            "      <WorkingDirectory>{}</WorkingDirectory>",
            escape_xml(opts.working_directory)?
        ),
        "    </Exec>".to_string(),
        "  </Actions>".to_string(),
        "</Task>".to_string(),
        String::new(),
    ];
    Ok(lines.join("\n"))
}

pub fn collect_proxy_env(
    env: &BTreeMap<String, String>,
) -> MangosteenResult<Option<BTreeMap<String, String>>> {
    let mut proxy_env = BTreeMap::new();
    for key in PROXY_ENV_KEYS {
        if let Some(value) = env.get(*key)
            && !value.is_empty()
        {
            validate_service_text(value, DEFAULT_SERVICE_TEXT_ERROR)?;
            proxy_env.insert((*key).to_string(), value.clone());
        }
    }
    if proxy_env.is_empty() {
        Ok(None)
    } else {
        Ok(Some(proxy_env))
    }
}

/// Resolves proxy variables for a managed service install/reinstall.
pub fn resolve_service_proxy_env(
    env: &BTreeMap<String, String>,
    existing_proxy_env: Option<&BTreeMap<String, String>>,
    clear_proxy: bool,
) -> MangosteenResult<Option<BTreeMap<String, String>>> {
    if clear_proxy {
        return Ok(None);
    }
    let collected = collect_proxy_env(env)?;
    if let Some(ref c) = collected
        && PROXY_ENDPOINT_KEYS.iter().any(|k| c.contains_key(*k))
    {
        return Ok(Some(c.clone()));
    }
    if let Some(existing) = existing_proxy_env
        && !existing.is_empty()
    {
        return Ok(Some(existing.clone()));
    }
    Ok(collected)
}

pub fn validate_proxy_env_record(proxy_env: &Value, label_prefix: &str) -> MangosteenResult<()> {
    let Some(map) = proxy_env.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("{label_prefix}: proxyEnv"),
        ));
    };
    for (key, value) in map {
        let Some(val_str) = value.as_str() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("{label_prefix}: proxyEnv.{key}"),
            ));
        };
        if !PROXY_ENV_KEYS.contains(&key.as_str()) || val_str.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("{label_prefix}: proxyEnv.{key}"),
            ));
        }
        validate_service_text(val_str, DEFAULT_SERVICE_TEXT_ERROR)?;
    }
    Ok(())
}

pub fn validate_proxy_env_map(
    proxy_env: &BTreeMap<String, String>,
    label_prefix: &str,
) -> MangosteenResult<()> {
    for (key, value) in proxy_env {
        if !PROXY_ENV_KEYS.contains(&key.as_str()) || value.is_empty() {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("{label_prefix}: proxyEnv.{key}"),
            ));
        }
        validate_service_text(value, DEFAULT_SERVICE_TEXT_ERROR)?;
    }
    Ok(())
}

pub fn escape_xml(value: &str) -> MangosteenResult<String> {
    let clean = validate_service_text(value, DEFAULT_SERVICE_TEXT_ERROR)?;
    let mut out = String::with_capacity(clean.len());
    for ch in clean.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    Ok(out)
}

/// Escapes values for systemd `ExecStart` and `Environment` directives.
/// Escapes backslashes, quotes, specifiers (`%` -> `%%`), and for executable arguments `$` -> `$$`.
pub fn escape_systemd_value(value: &str, executable_argument: bool) -> MangosteenResult<String> {
    let clean = validate_service_text(value, DEFAULT_SERVICE_TEXT_ERROR)?;
    let mut escaped = clean
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%");
    if executable_argument {
        escaped = escaped.replace('$', "$$");
    }
    Ok(format!("\"{escaped}\""))
}

/// Builds a snapshot of current process environment variables.
pub fn current_env_map() -> BTreeMap<String, String> {
    std::env::vars().collect()
}
