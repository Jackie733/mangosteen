//! CLI argument parsing and foreground `mgs serve` port resolution.
//!
//! Mirrors `src/cli/args.ts` with 100% flag/positional compatibility.

use std::collections::BTreeMap;

use mgs_core::shell::default_hub_port;
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};

/// Parsed value of a CLI flag: either a bare boolean (`--json`) or a string (`--port 4318`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FlagValue {
    Bool(bool),
    Str(String),
}

impl FlagValue {
    pub fn is_true(&self) -> bool {
        matches!(self, Self::Bool(true))
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s.as_str()),
            Self::Bool(_) => None,
        }
    }

    pub fn display_value(&self) -> String {
        match self {
            Self::Bool(b) => b.to_string(),
            Self::Str(s) => s.clone(),
        }
    }
}

/// Parsed CLI invocation mirroring `ParsedArgs` in `src/cli/args.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedArgs {
    pub command: String,
    pub positionals: Vec<String>,
    pub flags: BTreeMap<String, FlagValue>,
}

impl ParsedArgs {
    pub fn flag_bool(&self, key: &str) -> bool {
        self.flags.get(key).is_some_and(FlagValue::is_true)
    }

    pub fn flag_str(&self, key: &str) -> Option<&str> {
        self.flags.get(key).and_then(FlagValue::as_str)
    }

    pub fn has_flag(&self, key: &str) -> bool {
        self.flags.contains_key(key)
    }
}

/// Foreground `mgs serve` default port (POSIX `4318`, Windows `4319`; `--port 0` requests random).
pub fn default_foreground_serve_port() -> u16 {
    default_hub_port(None)
}

/// Resolves the foreground `mgs serve` port from `--port`.
/// Matches `resolveForegroundServePort` in `src/cli/args.ts`.
pub fn resolve_foreground_serve_port(port_flag: Option<&FlagValue>) -> MangosteenResult<u16> {
    match port_flag {
        None | Some(FlagValue::Bool(_)) => Ok(default_foreground_serve_port()),
        Some(FlagValue::Str(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("无效端口号: {raw}"),
                ));
            }
            trimmed.parse::<u16>().map_err(|_| {
                MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("无效端口号: {raw}"),
                )
            })
        }
    }
}

const BOOLEAN_FLAGS: &[&str] = &[
    "json",
    "general",
    "help",
    "version",
    "hub",
    "single",
    "keep-home",
    "save-only",
    "no-linger",
    "allow-insecure-lan",
    "read-only",
    "allow-deliver",
    "encrypt",
];

fn is_boolean_flag(key: &str, cmd: Option<&str>) -> bool {
    if key == "hub" && cmd == Some("nodes") {
        return false;
    }
    BOOLEAN_FLAGS.contains(&key)
}

/// Parses CLI arguments using the exact token rules of `parseCliArgs` in `src/cli/args.ts`.
pub fn parse_cli_args<S: AsRef<str>>(argv: &[S]) -> ParsedArgs {
    let mut flags = BTreeMap::new();
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < argv.len() {
        let token = argv[i].as_ref();
        if token == "--" {
            for rest in &argv[i + 1..] {
                positionals.push(rest.as_ref().to_string());
            }
            break;
        }
        if let Some(stripped) = token.strip_prefix("--") {
            if let Some(eq_idx) = stripped.find('=') {
                let key = stripped[..eq_idx].to_string();
                let val = stripped[eq_idx + 1..].to_string();
                flags.insert(key, FlagValue::Str(val));
            } else {
                let key = stripped;
                let next = argv.get(i + 1).map(AsRef::as_ref);
                let cmd = positionals.first().map(String::as_str);
                let is_bool = is_boolean_flag(key, cmd);
                if !is_bool
                    && let Some(next_val) = next
                    && !next_val.starts_with("--")
                {
                    flags.insert(key.to_string(), FlagValue::Str(next_val.to_string()));
                    i += 1;
                } else {
                    flags.insert(key.to_string(), FlagValue::Bool(true));
                }
            }
        } else if token == "-h" {
            flags.insert("help".to_string(), FlagValue::Bool(true));
        } else if token == "-v" || token == "-V" {
            flags.insert("version".to_string(), FlagValue::Bool(true));
        } else {
            positionals.push(token.to_string());
        }
        i += 1;
    }

    let command = if positionals.is_empty() {
        "help".to_string()
    } else {
        positionals.remove(0)
    };
    ParsedArgs {
        command,
        positionals,
        flags,
    }
}

/// Clap-backed command metadata used for binary name/version introspection.
#[derive(Debug, clap::Parser)]
#[command(
    name = "mgs",
    version,
    about = "Mangosteen — 对话驱动的异步多 Worktree 指挥台",
    disable_help_flag = true,
    disable_version_flag = true
)]
pub struct MgsCliMeta {
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub args: Vec<String>,
}
