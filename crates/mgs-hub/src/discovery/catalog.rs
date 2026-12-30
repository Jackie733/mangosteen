//! Local CLI model caches, billing mode detection (Codex & AGY), and cache fingerprinting.
//!
//! Mirrors `src/hub/discovery/catalog.ts`.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;

use mgs_protocol::{ReasoningEffort, RunBillingMode};
use regex::Regex;
use serde_json::{Map, Value};

use crate::discovery::capabilities::{REVIEW_TOKEN_RE, RawModelSpec, parse_reasoning_effort};

static LEGACY_DESC_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(previous generation|legacy|deprecated)\b").expect("valid legacy desc re")
});

static CODEX_MODEL_TOML_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?m)^model\s*=\s*"([^"]+)""#).expect("valid codex toml re"));

static CODEX_PREF_AUTH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)^\s*preferred_auth_method\s*=\s*"([^"]+)""#).expect("valid pref auth re")
});

static CODEX_PROVIDER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)^\s*model_provider\s*=\s*"([^"]+)""#).expect("valid provider re")
});

static ANSI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]").expect("valid ansi re"));

static AGY_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^([a-z0-9][a-z0-9._-]+)(?:(?:\t+|\s{2,})(.+))?$").expect("valid agy line re")
});

static TRUTHY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(1|true|yes)$").expect("valid truthy re"));

pub fn agy_default_models() -> Vec<RawModelSpec> {
    const DEFAULTS: &[(&str, &str)] = &[
        ("gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen (XHigh)"),
        ("gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"),
        ("gemini-4-hydrogen-medium", "Gemini 4 Hydrogen (Medium)"),
        ("gemini-4-hydrogen-low", "Gemini 4 Hydrogen (Low)"),
        ("gemini-4-argon-high", "Gemini 4 Argon (High)"),
        ("gemini-4-argon-medium", "Gemini 4 Argon (Medium)"),
        ("gemini-4-argon-low", "Gemini 4 Argon (Low)"),
        ("gemini-pro-orchestrator-g1-pro", "Orchestrator (Argon)"),
        ("gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"),
        ("gemini-3.8-flash-medium", "Gemini 3.8 Flash (Medium)"),
        ("gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)"),
        ("claude-opus-5-5-high", "Claude Opus 5.5 (High)"),
        ("claude-opus-5-5-medium", "Claude Opus 5.5 (Medium)"),
        ("claude-opus-5-5-low", "Claude Opus 5.5 (Low)"),
        ("claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"),
        ("claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)"),
        ("claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low)"),
        ("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"),
    ];
    DEFAULTS
        .iter()
        .map(|&(id, label)| RawModelSpec {
            id: id.to_string(),
            label: Some(label.to_string()),
            ..Default::default()
        })
        .collect()
}

#[derive(Debug, Clone)]
pub struct ParsedCodexModels {
    pub models: Vec<RawModelSpec>,
    pub default_model: Option<String>,
    pub from_cache: bool,
}

pub fn parse_codex_models(home_dir: &Path) -> ParsedCodexModels {
    let mut models = Vec::new();
    let mut default_model = None;

    let cache_path = home_dir.join(".codex").join("models_cache.json");
    if let Ok(raw_str) = fs::read_to_string(&cache_path)
        && let Ok(raw_val) = serde_json::from_str::<Value>(&raw_str)
        && let Some(list) = raw_val.get("models").and_then(Value::as_array)
    {
        for item in list {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let slug = obj
                .get("slug")
                .and_then(Value::as_str)
                .or_else(|| obj.get("id").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let Some(slug) = slug else {
                continue;
            };
            let efforts = obj
                .get("supported_reasoning_levels")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|e| {
                            e.get("effort")
                                .and_then(Value::as_str)
                                .and_then(parse_reasoning_effort)
                        })
                        .collect::<Vec<_>>()
                });
            let def_effort = obj
                .get("default_reasoning_level")
                .and_then(Value::as_str)
                .and_then(parse_reasoning_effort);
            let desc = obj.get("description").and_then(Value::as_str).unwrap_or("");
            let is_legacy = LEGACY_DESC_RE.is_match(desc)
                || (obj.get("visibility").and_then(Value::as_str) == Some("hide")
                    && !REVIEW_TOKEN_RE.is_match(slug));
            let label = obj
                .get("display_name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let context_window = obj
                .get("context_window")
                .and_then(Value::as_u64)
                .filter(|&w| w > 0);
            let priority = obj.get("priority").and_then(Value::as_i64);

            models.push(RawModelSpec {
                id: slug.to_string(),
                provider: Some("openai-codex".to_string()),
                label,
                context_window,
                supported_efforts: efforts,
                default_effort: def_effort,
                priority,
                is_legacy: is_legacy.then_some(true),
                ..Default::default()
            });
        }
    }

    let cfg_path = home_dir.join(".codex").join("config.toml");
    if let Ok(toml) = fs::read_to_string(&cfg_path)
        && let Some(caps) = CODEX_MODEL_TOML_RE.captures(&toml)
        && let Some(m) = caps.get(1)
    {
        default_model = Some(m.as_str().to_string());
    }

    if models.is_empty() {
        let fallback_efforts = vec![
            ReasoningEffort::Low,
            ReasoningEffort::Medium,
            ReasoningEffort::High,
            ReasoningEffort::Xhigh,
            ReasoningEffort::Max,
        ];
        let mut with_ultra = fallback_efforts.clone();
        with_ultra.push(ReasoningEffort::Ultra);
        return ParsedCodexModels {
            models: vec![
                RawModelSpec {
                    id: "gpt-6.2-sol".to_string(),
                    supported_efforts: Some(with_ultra.clone()),
                    default_effort: Some(ReasoningEffort::Low),
                    priority: Some(1),
                    ..Default::default()
                },
                RawModelSpec {
                    id: "gpt-6.2-astra".to_string(),
                    supported_efforts: Some(with_ultra.clone()),
                    default_effort: Some(ReasoningEffort::Low),
                    priority: Some(2),
                    ..Default::default()
                },
                RawModelSpec {
                    id: "gpt-6.1-terra".to_string(),
                    supported_efforts: Some(with_ultra),
                    default_effort: Some(ReasoningEffort::Low),
                    priority: Some(3),
                    ..Default::default()
                },
                RawModelSpec {
                    id: "codex-auto-review".to_string(),
                    supported_efforts: Some(fallback_efforts),
                    default_effort: Some(ReasoningEffort::Medium),
                    priority: Some(12),
                    ..Default::default()
                },
            ],
            default_model,
            from_cache: false,
        };
    }

    ParsedCodexModels {
        models,
        default_model,
        from_cache: true,
    }
}

pub fn parse_agy_cli_output(stdout: &str) -> Vec<RawModelSpec> {
    let without_ansi = ANSI_RE.replace_all(stdout, "");
    let clean = without_ansi.replace('\r', "\n");
    let mut out = Vec::new();
    for raw_line in clean.split('\n') {
        let line = raw_line.trim();
        if line.is_empty() || line.contains("Fetching available models") {
            continue;
        }
        let Some(caps) = AGY_LINE_RE.captures(line) else {
            continue;
        };
        let Some(id_match) = caps.get(1) else {
            continue;
        };
        let id = id_match.as_str().trim().to_string();
        let label = caps
            .get(2)
            .map(|m| m.as_str().trim().to_string())
            .filter(|s| !s.is_empty());
        out.push(RawModelSpec {
            id,
            label,
            provider: Some("google-antigravity".to_string()),
            ..Default::default()
        });
    }
    out
}

fn env_lookup(env: Option<&HashMap<String, String>>, key: &str) -> Option<String> {
    match env {
        Some(map) => map.get(key).cloned(),
        None => std::env::var(key).ok(),
    }
}

fn resolve_codex_home_dir(home_dir: &Path, env: Option<&HashMap<String, String>>) -> PathBuf {
    if let Some(custom) = env_lookup(env, "CODEX_HOME") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    home_dir.join(".codex")
}

fn read_json_object_safe(file_path: &Path) -> Option<Map<String, Value>> {
    let raw = fs::read_to_string(file_path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    val.as_object().cloned()
}

fn non_empty_str(val: Option<&Value>) -> bool {
    val.and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
}

/// Positively verifies whether Codex CLI is running in ChatGPT subscription mode.
/// Any API key env var, non-ChatGPT auth_mode/provider, or missing/unreadable auth.json
/// fails closed to `RunBillingMode::Api`.
pub fn detect_codex_billing_mode(
    home_dir: &Path,
    env: Option<&HashMap<String, String>>,
) -> RunBillingMode {
    if env_lookup(env, "OPENAI_API_KEY").is_some_and(|v| !v.trim().is_empty())
        || env_lookup(env, "CODEX_API_KEY").is_some_and(|v| !v.trim().is_empty())
    {
        return RunBillingMode::Api;
    }

    let codex_home = resolve_codex_home_dir(home_dir, env);
    let cfg_path = codex_home.join("config.toml");
    if let Ok(toml) = fs::read_to_string(&cfg_path) {
        if let Some(pref_auth) = CODEX_PREF_AUTH_RE
            .captures(&toml)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().trim().to_ascii_lowercase())
            && !pref_auth.is_empty()
            && pref_auth != "chatgpt"
            && pref_auth != "chatgpt_auth_tokens"
        {
            return RunBillingMode::Api;
        }
        if let Some(provider) = CODEX_PROVIDER_RE
            .captures(&toml)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().trim().to_ascii_lowercase())
            && !provider.is_empty()
            && provider != "openai"
            && provider != "chatgpt"
        {
            return RunBillingMode::Api;
        }
    }

    let Some(auth) = read_json_object_safe(&codex_home.join("auth.json")) else {
        return RunBillingMode::Api;
    };

    let has_stored_api_key = non_empty_str(auth.get("OPENAI_API_KEY"));
    if let Some(mode) = auth.get("auth_mode").and_then(Value::as_str) {
        let lower = mode.trim().to_ascii_lowercase();
        if (lower == "chatgpt" || lower == "chatgpt_auth_tokens") && !has_stored_api_key {
            return RunBillingMode::Subscription;
        }
        return RunBillingMode::Api;
    }

    if !has_stored_api_key
        && let Some(tokens) = auth.get("tokens").and_then(Value::as_object)
        && (non_empty_str(tokens.get("access_token"))
            || non_empty_str(tokens.get("id_token"))
            || non_empty_str(tokens.get("refresh_token")))
    {
        return RunBillingMode::Subscription;
    }

    RunBillingMode::Api
}

const AGY_API_AUTH_TYPES: &[&str] = &[
    "gemini-api-key",
    "api-key",
    "apikey",
    "api",
    "vertex-ai",
    "vertex",
];

const AGY_SUBSCRIPTION_AUTH_TYPES: &[&str] = &[
    "oauth-personal",
    "login-with-google",
    "google-account",
    "antigravity",
    "subscription",
    "oauth",
];

fn extract_nested_auth_type(obj: &Map<String, Value>) -> Option<String> {
    for key in ["selectedAuthType", "authMode", "auth_mode", "type"] {
        if let Some(s) = obj
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_ascii_lowercase());
        }
    }
    obj.get("security")
        .and_then(Value::as_object)
        .and_then(|sec| sec.get("auth"))
        .and_then(Value::as_object)
        .and_then(|auth| auth.get("selectedType"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
}

/// Positively verifies whether AGY CLI is using subscription/OAuth account billing.
/// Any Gemini/Google API key or Vertex AI env/setting, or unverified auth state,
/// fails closed to `RunBillingMode::Api`.
pub fn detect_agy_billing_mode(
    home_dir: &Path,
    env: Option<&HashMap<String, String>>,
) -> RunBillingMode {
    if env_lookup(env, "GEMINI_API_KEY").is_some_and(|v| !v.trim().is_empty())
        || env_lookup(env, "GOOGLE_API_KEY").is_some_and(|v| !v.trim().is_empty())
        || env_lookup(env, "ANTIGRAVITY_API_KEY").is_some_and(|v| !v.trim().is_empty())
        || env_lookup(env, "GOOGLE_GENAI_USE_VERTEXAI")
            .is_some_and(|v| TRUTHY_RE.is_match(v.trim()))
    {
        return RunBillingMode::Api;
    }

    let settings_paths = [
        home_dir
            .join(".gemini")
            .join("antigravity-cli")
            .join("settings.json"),
        home_dir.join(".gemini").join("settings.json"),
    ];
    let mut verified_subscription_by_setting = false;
    for settings_path in &settings_paths {
        let Some(parsed) = read_json_object_safe(settings_path) else {
            continue;
        };
        let Some(auth_type) = extract_nested_auth_type(&parsed) else {
            continue;
        };
        if AGY_API_AUTH_TYPES.contains(&auth_type.as_str()) {
            return RunBillingMode::Api;
        }
        if AGY_SUBSCRIPTION_AUTH_TYPES.contains(&auth_type.as_str()) {
            verified_subscription_by_setting = true;
        }
    }

    let auth_paths = [
        home_dir
            .join(".gemini")
            .join("antigravity-cli")
            .join("auth.json"),
        home_dir.join(".gemini").join("oauth_creds.json"),
    ];
    for auth_path in &auth_paths {
        let Some(parsed) = read_json_object_safe(auth_path) else {
            continue;
        };
        let has_api_key = non_empty_str(parsed.get("apiKey"))
            || non_empty_str(parsed.get("api_key"))
            || non_empty_str(parsed.get("GEMINI_API_KEY"));
        if has_api_key {
            return RunBillingMode::Api;
        }
        if let Some(auth_type) = extract_nested_auth_type(&parsed) {
            if AGY_API_AUTH_TYPES.contains(&auth_type.as_str()) {
                return RunBillingMode::Api;
            }
            if AGY_SUBSCRIPTION_AUTH_TYPES.contains(&auth_type.as_str()) {
                return RunBillingMode::Subscription;
            }
        }
        if non_empty_str(parsed.get("refresh_token")) || non_empty_str(parsed.get("access_token")) {
            return RunBillingMode::Subscription;
        }
    }

    if verified_subscription_by_setting {
        RunBillingMode::Subscription
    } else {
        RunBillingMode::Api
    }
}

/// Returns a lightweight fingerprint of local CLI model & auth caches to detect external updates.
pub fn get_local_catalog_fingerprint(
    home_dir: Option<&Path>,
    env: Option<&HashMap<String, String>>,
) -> String {
    let owned_home;
    let home = match home_dir {
        Some(h) => h,
        None => {
            owned_home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
            &owned_home
        }
    };
    let codex_home = resolve_codex_home_dir(home, env);
    let watch_files = [
        codex_home.join("models_cache.json"),
        codex_home.join("config.toml"),
        codex_home.join("auth.json"),
        home.join(".gemini").join("settings.json"),
        home.join(".gemini").join("oauth_creds.json"),
        home.join(".gemini")
            .join("antigravity-cli")
            .join("settings.json"),
        home.join(".gemini")
            .join("antigravity-cli")
            .join("auth.json"),
    ];
    let env_flags = [
        env_lookup(env, "OPENAI_API_KEY")
            .is_some_and(|v| !v.trim().is_empty())
            .to_string(),
        env_lookup(env, "CODEX_API_KEY")
            .is_some_and(|v| !v.trim().is_empty())
            .to_string(),
        env_lookup(env, "GEMINI_API_KEY")
            .is_some_and(|v| !v.trim().is_empty())
            .to_string(),
        env_lookup(env, "GOOGLE_API_KEY")
            .is_some_and(|v| !v.trim().is_empty())
            .to_string(),
        env_lookup(env, "ANTIGRAVITY_API_KEY")
            .is_some_and(|v| !v.trim().is_empty())
            .to_string(),
        env_lookup(env, "GOOGLE_GENAI_USE_VERTEXAI")
            .is_some_and(|v| TRUTHY_RE.is_match(v.trim()))
            .to_string(),
        codex_home.to_string_lossy().into_owned(),
    ]
    .join(",");

    let file_sigs: Vec<String> = watch_files
        .iter()
        .map(|p| match fs::metadata(p) {
            Ok(st) => {
                let mtime_ms = st
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                format!("{mtime_ms}:{}", st.len())
            }
            Err(_) => "0".to_string(),
        })
        .collect();

    format!("{env_flags}|{}", file_sigs.join("|"))
}
