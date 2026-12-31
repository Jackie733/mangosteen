//! Custom ACP agent configuration (`~/.mangosteen-hub/acp.json`), fail-closed validation,
//! secret sanitization, `<agentId>/<model>` identifier parsing, and live `initialize` probe.
//!
//! Mirrors `src/hub/acp_config.ts`.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use mgs_core::fs::{
    AtomicWriteOptions, atomic_write_json, create_dir_all_with_mode, read_json_strict,
};
use mgs_core::process_tree::{
    KillProcessTreeOptions, configure_tokio_process_group, kill_tokio_child_process_tree,
};
use mgs_core::shell::{ShellResolveDeps, resolve_command_spawn, which_in_path};
use mgs_core::task_engine::{EnvSanitizePurpose, SanitizeEnvOptions, build_sanitized_child_env};
use mgs_core::validate::is_safe_text_str;
use mgs_protocol::{
    MangosteenError, MangosteenErrorCode, MangosteenResult, REASONING_EFFORTS, ReasoningEffort,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command as TokioCommand;

use crate::registry::resolve_hub_dir;

pub const MAX_CUSTOM_ACP_AGENTS: usize = 32;
pub const MAX_CUSTOM_ACP_ARGS: usize = 64;
pub const MAX_CUSTOM_ACP_MODELS: usize = 64;
pub const MAX_CUSTOM_ACP_ENV_ENTRIES: usize = 64;

pub static CUSTOM_ACP_AGENT_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,31}$").expect("valid acp agent id regex"));

pub static CUSTOM_ACP_ENV_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$").expect("valid acp env key regex")
});

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAcpModelEffortSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_efforts: Option<Vec<ReasoningEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_locked: Option<bool>,
}

const fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAcpAgentConfig {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_efforts: Option<Vec<ReasoningEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_efforts: Option<BTreeMap<String, CustomAcpModelEffortSpec>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warm_pool: Option<bool>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConfigFile {
    pub schema_version: u32,
    pub agents: Vec<CustomAcpAgentConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedCustomAcpAgent {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env_keys: Vec<String>,
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_efforts: Option<Vec<ReasoningEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_efforts: Option<BTreeMap<String, CustomAcpModelEffortSpec>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warm_pool: Option<bool>,
    pub enabled: bool,
}

fn corrupt_field(message: impl Into<String>, field: &str) -> MangosteenError {
    MangosteenError::new(MangosteenErrorCode::CorruptRecord, message)
        .with_detail("messageKey", json!("acp.errConfigCorrupt"))
        .with_detail("messageParams", json!({ "field": field }))
}

fn parse_reasoning_effort_str(raw: &str) -> Option<ReasoningEffort> {
    match raw {
        "minimal" => Some(ReasoningEffort::Minimal),
        "low" => Some(ReasoningEffort::Low),
        "medium" => Some(ReasoningEffort::Medium),
        "high" => Some(ReasoningEffort::High),
        "xhigh" => Some(ReasoningEffort::Xhigh),
        "max" => Some(ReasoningEffort::Max),
        "ultra" => Some(ReasoningEffort::Ultra),
        "auto" => Some(ReasoningEffort::Auto),
        _ => None,
    }
}

fn validate_effort_list(raw: &Value, field_path: &str) -> MangosteenResult<Vec<ReasoningEffort>> {
    let Some(arr) = raw.as_array() else {
        return Err(corrupt_field(
            format!("acp.json 中 {field_path} 必须是合法的思考深度数组"),
            field_path,
        ));
    };
    if arr.len() > REASONING_EFFORTS.len() {
        return Err(corrupt_field(
            format!("acp.json 中 {field_path} 必须是合法的思考深度数组"),
            field_path,
        ));
    }
    let mut out = Vec::new();
    for item in arr {
        let Some(eff) = item.as_str().and_then(parse_reasoning_effort_str) else {
            return Err(corrupt_field(
                format!("acp.json 中 {field_path} 包含不支持的思考深度值"),
                field_path,
            ));
        };
        if !out.contains(&eff) {
            out.push(eff);
        }
    }
    Ok(out)
}

fn validate_optional_effort(raw: &Value, field_path: &str) -> MangosteenResult<ReasoningEffort> {
    raw.as_str()
        .and_then(parse_reasoning_effort_str)
        .ok_or_else(|| {
            corrupt_field(
                format!("acp.json 中 {field_path} 不是合法的思考深度值"),
                field_path,
            )
        })
}

pub fn acp_config_path(hub_dir: Option<&Path>) -> PathBuf {
    hub_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_hub_dir)
        .join("acp.json")
}

pub fn validate_custom_acp_agent(
    raw: &Value,
    index_label: &str,
) -> MangosteenResult<CustomAcpAgentConfig> {
    let Some(obj) = raw.as_object() else {
        return Err(corrupt_field(
            format!("acp.json 中 {index_label} 必须是对象"),
            index_label,
        ));
    };

    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if !CUSTOM_ACP_AGENT_ID_RE.is_match(id) {
        return Err(corrupt_field(
            format!("acp.json 中 {index_label}.id 不合法（仅允许 1-32 位小写字母、数字与连字符）"),
            &format!("{index_label}.id"),
        ));
    }

    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if name.is_empty() || !is_safe_text_str(name, 80, false) {
        return Err(corrupt_field(
            format!("acp.json 中 {index_label}.name 不能为空或包含非法字符"),
            &format!("{index_label}.name"),
        ));
    }

    let command = obj
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if command.is_empty()
        || !is_safe_text_str(command, 512, false)
        || command.bytes().any(|b| matches!(b, b'\r' | b'\n' | 0))
    {
        return Err(corrupt_field(
            format!("acp.json 中 {index_label}.command 不能为空或包含控制字符"),
            &format!("{index_label}.command"),
        ));
    }

    let mut args = None;
    if let Some(raw_args) = obj.get("args")
        && !raw_args.is_null()
    {
        let Some(arr) = raw_args.as_array() else {
            return Err(corrupt_field(
                format!("acp.json 中 {index_label}.args 必须是字符串数组"),
                &format!("{index_label}.args"),
            ));
        };
        if arr.len() > MAX_CUSTOM_ACP_ARGS {
            return Err(corrupt_field(
                format!("acp.json 中 {index_label}.args 必须是字符串数组"),
                &format!("{index_label}.args"),
            ));
        }
        let mut parsed = Vec::with_capacity(arr.len());
        for arg in arr {
            let Some(s) = arg.as_str() else {
                return Err(corrupt_field(
                    format!("acp.json 中 {index_label}.args 包含非法项"),
                    &format!("{index_label}.args"),
                ));
            };
            if !is_safe_text_str(s, 1024, true) || s.contains('\0') {
                return Err(corrupt_field(
                    format!("acp.json 中 {index_label}.args 包含非法项"),
                    &format!("{index_label}.args"),
                ));
            }
            parsed.push(s.to_string());
        }
        if !parsed.is_empty() {
            args = Some(parsed);
        }
    }

    let mut env = None;
    if let Some(raw_env) = obj.get("env")
        && !raw_env.is_null()
    {
        let Some(env_obj) = raw_env.as_object() else {
            return Err(corrupt_field(
                format!("acp.json 中 {index_label}.env 必须是键值对象"),
                &format!("{index_label}.env"),
            ));
        };
        if env_obj.len() > MAX_CUSTOM_ACP_ENV_ENTRIES {
            return Err(corrupt_field(
                format!("acp.json 中 {index_label}.env 条目过多"),
                &format!("{index_label}.env"),
            ));
        }
        let mut parsed = BTreeMap::new();
        for (k, v) in env_obj {
            let Some(val_str) = v.as_str() else {
                return Err(corrupt_field(
                    format!("acp.json 中 {index_label}.env.{k} 不合法"),
                    &format!("{index_label}.env"),
                ));
            };
            if !CUSTOM_ACP_ENV_KEY_RE.is_match(k) || val_str.len() > 4096 || val_str.contains('\0')
            {
                return Err(corrupt_field(
                    format!("acp.json 中 {index_label}.env.{k} 不合法"),
                    &format!("{index_label}.env"),
                ));
            }
            parsed.insert(k.clone(), val_str.to_string());
        }
        if !parsed.is_empty() {
            env = Some(parsed);
        }
    }

    let mut models = None;
    if let Some(raw_models) = obj.get("models")
        && !raw_models.is_null()
    {
        let Some(arr) = raw_models.as_array() else {
            return Err(corrupt_field(
                format!("acp.json 中 {index_label}.models 必须是字符串数组"),
                &format!("{index_label}.models"),
            ));
        };
        if arr.len() > MAX_CUSTOM_ACP_MODELS {
            return Err(corrupt_field(
                format!("acp.json 中 {index_label}.models 必须是字符串数组"),
                &format!("{index_label}.models"),
            ));
        }
        let mut parsed = Vec::new();
        for m in arr {
            let Some(s) = m.as_str() else {
                return Err(corrupt_field(
                    format!("acp.json 中 {index_label}.models 包含非法项"),
                    &format!("{index_label}.models"),
                ));
            };
            let clean = s.trim();
            if clean.is_empty() || !is_safe_text_str(clean, 160, false) {
                return Err(corrupt_field(
                    format!("acp.json 中 {index_label}.models 包含非法项"),
                    &format!("{index_label}.models"),
                ));
            }
            if !parsed.iter().any(|x| x == clean) {
                parsed.push(clean.to_string());
            }
        }
        if !parsed.is_empty() {
            models = Some(parsed);
        }
    }

    let mut default_model = None;
    if let Some(raw_dm) = obj.get("defaultModel")
        && !raw_dm.is_null()
    {
        let Some(s) = raw_dm.as_str() else {
            return Err(corrupt_field(
                format!("acp.json 中 {index_label}.defaultModel 不合法"),
                &format!("{index_label}.defaultModel"),
            ));
        };
        let clean = s.trim();
        if clean.is_empty() || !is_safe_text_str(clean, 160, false) {
            return Err(corrupt_field(
                format!("acp.json 中 {index_label}.defaultModel 不合法"),
                &format!("{index_label}.defaultModel"),
            ));
        }
        default_model = Some(clean.to_string());
    }

    let supported_efforts = match obj.get("supportedEfforts") {
        Some(v) if !v.is_null() => Some(validate_effort_list(
            v,
            &format!("{index_label}.supportedEfforts"),
        )?),
        _ => None,
    };

    let default_effort = match obj.get("defaultEffort") {
        Some(v) if !v.is_null() => Some(validate_optional_effort(
            v,
            &format!("{index_label}.defaultEffort"),
        )?),
        _ => None,
    };

    let mut model_efforts = None;
    if let Some(raw_me) = obj.get("modelEfforts")
        && !raw_me.is_null()
    {
        let Some(me_obj) = raw_me.as_object() else {
            return Err(corrupt_field(
                format!("acp.json 中 {index_label}.modelEfforts 必须是对象"),
                &format!("{index_label}.modelEfforts"),
            ));
        };
        if me_obj.len() > MAX_CUSTOM_ACP_MODELS {
            return Err(corrupt_field(
                format!("acp.json 中 {index_label}.modelEfforts 条目过多"),
                &format!("{index_label}.modelEfforts"),
            ));
        }
        let mut parsed = BTreeMap::new();
        for (model_key, raw_spec) in me_obj {
            let clean_key = model_key.trim();
            let Some(spec_obj) = raw_spec.as_object() else {
                return Err(corrupt_field(
                    format!("acp.json 中 {index_label}.modelEfforts.{model_key} 不合法"),
                    &format!("{index_label}.modelEfforts"),
                ));
            };
            if clean_key.is_empty() || !is_safe_text_str(clean_key, 160, false) {
                return Err(corrupt_field(
                    format!("acp.json 中 {index_label}.modelEfforts.{model_key} 不合法"),
                    &format!("{index_label}.modelEfforts"),
                ));
            }
            let mut spec = CustomAcpModelEffortSpec::default();
            if let Some(se) = spec_obj.get("supportedEfforts")
                && !se.is_null()
            {
                spec.supported_efforts = Some(validate_effort_list(
                    se,
                    &format!("{index_label}.modelEfforts.{clean_key}.supportedEfforts"),
                )?);
            }
            if let Some(de) = spec_obj.get("defaultEffort")
                && !de.is_null()
            {
                spec.default_effort = Some(validate_optional_effort(
                    de,
                    &format!("{index_label}.modelEfforts.{clean_key}.defaultEffort"),
                )?);
            }
            if let Some(el) = spec_obj.get("effortLocked")
                && !el.is_null()
            {
                let Some(b) = el.as_bool() else {
                    return Err(corrupt_field(
                        format!(
                            "acp.json 中 {index_label}.modelEfforts.{clean_key}.effortLocked 必须是布尔值"
                        ),
                        &format!("{index_label}.modelEfforts"),
                    ));
                };
                spec.effort_locked = Some(b);
            }
            parsed.insert(clean_key.to_string(), spec);
        }
        if !parsed.is_empty() {
            model_efforts = Some(parsed);
        }
    }

    let warm_pool = match obj.get("warmPool") {
        Some(v) if !v.is_null() => Some(v.as_bool().ok_or_else(|| {
            corrupt_field(
                format!("acp.json 中 {index_label}.warmPool 必须是布尔值"),
                &format!("{index_label}.warmPool"),
            )
        })?),
        _ => None,
    };

    let enabled = match obj.get("enabled") {
        Some(v) if !v.is_null() => v.as_bool().ok_or_else(|| {
            corrupt_field(
                format!("acp.json 中 {index_label}.enabled 必须是布尔值"),
                &format!("{index_label}.enabled"),
            )
        })?,
        _ => true,
    };

    Ok(CustomAcpAgentConfig {
        id: id.to_string(),
        name: name.to_string(),
        command: command.to_string(),
        args,
        env,
        models,
        default_model,
        supported_efforts,
        default_effort,
        model_efforts,
        warm_pool,
        enabled,
    })
}

/// Fail-closed validator for `~/.mangosteen-hub/acp.json`.
/// Rejects the entire file if `schemaVersion` is invalid or ANY agent entry is malformed or duplicated.
pub fn validate_acp_config_file(raw: &Value) -> MangosteenResult<AcpConfigFile> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "acp.json 根节点必须是 JSON 对象",
        )
        .with_detail("messageKey", json!("acp.errConfigCorrupt")));
    };
    if obj.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "acp.json 的 schemaVersion 必须为 1",
        )
        .with_detail("messageKey", json!("acp.errConfigCorrupt")));
    }
    let Some(arr) = obj.get("agents").and_then(Value::as_array) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "acp.json 的 agents 必须是数组且不超过 32 项",
        )
        .with_detail("messageKey", json!("acp.errConfigCorrupt")));
    };
    if arr.len() > MAX_CUSTOM_ACP_AGENTS {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "acp.json 的 agents 必须是数组且不超过 32 项",
        )
        .with_detail("messageKey", json!("acp.errConfigCorrupt")));
    }

    let mut seen_ids = HashSet::new();
    let mut agents = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let validated = validate_custom_acp_agent(item, &format!("agents[{i}]"))?;
        if !seen_ids.insert(validated.id.clone()) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("acp.json 中存在重复的 agent id: {}", validated.id),
            )
            .with_detail("messageKey", json!("acp.errConfigCorrupt"))
            .with_detail("messageParams", json!({ "id": validated.id })));
        }
        agents.push(validated);
    }

    Ok(AcpConfigFile {
        schema_version: 1,
        agents,
    })
}

pub fn read_acp_config_file(hub_dir: Option<&Path>) -> MangosteenResult<AcpConfigFile> {
    let file_path = acp_config_path(hub_dir);
    if !file_path.exists() {
        return Ok(AcpConfigFile {
            schema_version: 1,
            agents: Vec::new(),
        });
    }
    let raw = read_json_strict::<Value>(&file_path, 256 * 1024).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("读取 acp.json 失败：{}", err.message),
        )
        .with_detail("messageKey", json!("acp.errConfigCorrupt"))
    })?;
    validate_acp_config_file(&raw)
}

#[derive(Debug, Clone)]
pub enum AcpConfigStatus {
    Ok {
        config: AcpConfigFile,
        config_path: PathBuf,
    },
    Err {
        error: String,
        message_key: String,
        config_path: PathBuf,
    },
}

pub fn try_read_acp_config_status(hub_dir: Option<&Path>) -> AcpConfigStatus {
    let config_path = acp_config_path(hub_dir);
    match read_acp_config_file(hub_dir) {
        Ok(config) => AcpConfigStatus::Ok {
            config,
            config_path,
        },
        Err(err) => {
            let message_key = err
                .details
                .as_ref()
                .and_then(|d| d.get("messageKey"))
                .and_then(Value::as_str)
                .unwrap_or("acp.errConfigCorrupt")
                .to_string();
            AcpConfigStatus::Err {
                error: err.message,
                message_key,
                config_path,
            }
        }
    }
}

pub fn write_acp_config_file(
    config: &AcpConfigFile,
    hub_dir: Option<&Path>,
) -> MangosteenResult<AcpConfigFile> {
    let as_val = serde_json::to_value(config).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("序列化 acp.json 失败: {err}"),
        )
    })?;
    let validated = validate_acp_config_file(&as_val)?;
    let file_path = acp_config_path(hub_dir);
    if let Some(parent) = file_path.parent() {
        create_dir_all_with_mode(parent, 0o700).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建目录失败 {}: {err}", parent.display()),
            )
        })?;
    }
    atomic_write_json(&file_path, &validated, AtomicWriteOptions::with_mode(0o600))?;
    Ok(validated)
}

pub fn upsert_custom_acp_agent(
    agent_input: &Value,
    hub_dir: Option<&Path>,
) -> MangosteenResult<AcpConfigFile> {
    let agent = validate_custom_acp_agent(agent_input, "agent")?;
    let current = read_acp_config_file(hub_dir)?;
    let mut next_agents: Vec<CustomAcpAgentConfig> = current
        .agents
        .into_iter()
        .filter(|a| a.id != agent.id)
        .collect();
    next_agents.push(agent);
    write_acp_config_file(
        &AcpConfigFile {
            schema_version: 1,
            agents: next_agents,
        },
        hub_dir,
    )
}

#[derive(Debug, Clone)]
pub struct DeleteCustomAcpAgentResult {
    pub removed: bool,
    pub config: AcpConfigFile,
}

pub fn delete_custom_acp_agent(
    agent_id: &str,
    hub_dir: Option<&Path>,
) -> MangosteenResult<DeleteCustomAcpAgentResult> {
    let clean_id = agent_id.trim();
    if !CUSTOM_ACP_AGENT_ID_RE.is_match(clean_id) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效的自定义 ACP Agent ID: {agent_id}"),
        ));
    }
    let current = read_acp_config_file(hub_dir)?;
    let prev_len = current.agents.len();
    let next_agents: Vec<CustomAcpAgentConfig> = current
        .agents
        .iter()
        .filter(|a| a.id != clean_id)
        .cloned()
        .collect();
    if next_agents.len() == prev_len {
        return Ok(DeleteCustomAcpAgentResult {
            removed: false,
            config: current,
        });
    }
    let config = write_acp_config_file(
        &AcpConfigFile {
            schema_version: 1,
            agents: next_agents,
        },
        hub_dir,
    )?;
    Ok(DeleteCustomAcpAgentResult {
        removed: true,
        config,
    })
}

pub fn sanitize_custom_acp_agent(agent: &CustomAcpAgentConfig) -> SanitizedCustomAcpAgent {
    let mut env_keys: Vec<String> = agent
        .env
        .as_ref()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    env_keys.sort();
    SanitizedCustomAcpAgent {
        id: agent.id.clone(),
        name: agent.name.clone(),
        command: agent.command.clone(),
        args: agent.args.clone().unwrap_or_default(),
        env_keys,
        models: agent.models.clone().unwrap_or_default(),
        default_model: agent.default_model.clone(),
        supported_efforts: agent.supported_efforts.clone(),
        default_effort: agent.default_effort,
        model_efforts: agent.model_efforts.clone(),
        warm_pool: agent.warm_pool,
        enabled: agent.enabled,
    }
}

/// Encodes a custom ACP agent + model into the single `"acp"` harness model identifier:
/// `<agentId>/<model>` (or `<agentId>/default`).
pub fn format_custom_acp_model_id(agent_id: &str, model: Option<&str>) -> String {
    let suffix = model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    format!("{agent_id}/{suffix}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCustomAcpModelId {
    pub agent_id: String,
    pub model: Option<String>,
}

pub fn parse_custom_acp_model_id(model_id: &str) -> Option<ParsedCustomAcpModelId> {
    let trimmed = model_id.trim();
    match trimmed.find('/') {
        None => CUSTOM_ACP_AGENT_ID_RE
            .is_match(trimmed)
            .then(|| ParsedCustomAcpModelId {
                agent_id: trimmed.to_string(),
                model: None,
            }),
        Some(0) => None,
        Some(slash) => {
            let agent_id = &trimmed[..slash];
            let rest = trimmed[slash + 1..].trim();
            if !CUSTOM_ACP_AGENT_ID_RE.is_match(agent_id) {
                return None;
            }
            Some(ParsedCustomAcpModelId {
                agent_id: agent_id.to_string(),
                model: (!rest.is_empty() && rest != "default").then(|| rest.to_string()),
            })
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAcpTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_info: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct TestCustomAcpAgentOptions {
    pub cwd: Option<PathBuf>,
    pub timeout_ms: Option<u64>,
    pub client_version: Option<String>,
}

/// Verifies a custom ACP agent executable by performing a minimal stdio ACP `initialize` handshake.
pub async fn test_custom_acp_agent(
    agent: &CustomAcpAgentConfig,
    options: TestCustomAcpAgentOptions,
) -> CustomAcpTestResult {
    let started = Instant::now();
    let timeout_ms = options.timeout_ms.unwrap_or(6_000);
    let cwd = options
        .cwd
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let version = options
        .client_version
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());

    let bin = if Path::new(&agent.command).is_absolute() {
        agent.command.clone()
    } else {
        which_in_path(&agent.command).unwrap_or_else(|| agent.command.clone())
    };
    let raw_args = agent.args.clone().unwrap_or_default();
    let resolved_spawn = match resolve_command_spawn(&bin, &raw_args, &ShellResolveDeps::default())
    {
        Ok(s) => s,
        Err(err) => {
            return CustomAcpTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                server_info: None,
                error: Some(err.message),
            };
        }
    };

    let overrides = agent.env.as_ref().map(|m| {
        m.iter()
            .map(|(k, v)| (k.clone(), Some(v.clone())))
            .collect::<BTreeMap<String, Option<String>>>()
    });
    let child_env = build_sanitized_child_env(&SanitizeEnvOptions {
        purpose: EnvSanitizePurpose::AcpTest,
        harness: None,
        base_env: None,
        overrides,
        platform: None,
    });

    let mut cmd = TokioCommand::new(&resolved_spawn.command);
    cmd.args(&resolved_spawn.args)
        .current_dir(&cwd)
        .env_clear()
        .envs(&child_env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_tokio_process_group(&mut cmd);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return CustomAcpTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                server_info: None,
                error: Some(err.to_string()),
            };
        }
    };

    let mut stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let init_payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false } },
            "clientInfo": { "name": "mangosteen", "version": version }
        }
    });

    if let Some(ref mut writer) = stdin {
        let line = format!("{init_payload}\n");
        let _ = writer.write_all(line.as_bytes()).await;
        let _ = writer.flush().await;
    }

    let stderr_handle = tokio::spawn(async move {
        let mut out = String::new();
        if let Some(err_stream) = stderr {
            let mut reader = BufReader::new(err_stream);
            let mut line = String::new();
            while out.len() < 4000 {
                line.clear();
                match reader.read_line(&mut line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => out.push_str(&line),
                }
            }
        }
        out
    });

    let probe_fut = async {
        let Some(out_stream) = stdout else {
            return Err("stdout unavailable".to_string());
        };
        let mut reader = BufReader::new(out_stream);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) => return Err("ACP process exited before initialize response".to_string()),
                Err(err) => return Err(err.to_string()),
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    if val.get("id").and_then(Value::as_i64) != Some(1) {
                        continue;
                    }
                    if let Some(err_val) = val.get("error").filter(|v| !v.is_null()) {
                        let msg = err_val
                            .get("message")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                            .unwrap_or_else(|| format!("JSON-RPC error: {err_val}"));
                        return Err(msg);
                    }
                    let result = val
                        .get("result")
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_default();
                    return Ok(result);
                }
            }
        }
    };

    let outcome = tokio::time::timeout(Duration::from_millis(timeout_ms), probe_fut).await;
    drop(stdin);
    kill_tokio_child_process_tree(
        &mut child,
        KillProcessTreeOptions {
            grace_ms: 500,
            ..Default::default()
        },
    )
    .await;
    let stderr_text = stderr_handle.await.unwrap_or_default();
    let latency_ms = started.elapsed().as_millis() as u64;

    match outcome {
        Ok(Ok(res_obj)) => {
            let server_info = res_obj
                .get("agentInfo")
                .and_then(Value::as_object)
                .or_else(|| res_obj.get("serverInfo").and_then(Value::as_object))
                .cloned();
            CustomAcpTestResult {
                ok: true,
                latency_ms,
                server_info,
                error: None,
            }
        }
        Ok(Err(msg)) => {
            let detail = if stderr_text.trim().is_empty() {
                msg
            } else {
                format!("{msg}: {}", stderr_text.trim())
            };
            CustomAcpTestResult {
                ok: false,
                latency_ms,
                server_info: None,
                error: Some(detail),
            }
        }
        Err(_) => CustomAcpTestResult {
            ok: false,
            latency_ms,
            server_info: None,
            error: Some(format!("ACP initialize timed out after {}ms", timeout_ms)),
        },
    }
}
