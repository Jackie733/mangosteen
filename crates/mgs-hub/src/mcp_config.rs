//! Global & per-project MCP server configuration store (`~/.mangosteen-hub/mcp.json` and
//! `mcp-projects/<hash>.json`), credential-safe merging, sanitization, effective server
//! resolution, SHA-256 signature calculation, and HTTP/stdio connectivity probes.
//!
//! Mirrors `src/hub/mcp_config.ts`.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use mgs_core::fs::{
    AtomicWriteOptions, atomic_write_json, canonical_root, create_dir_all_with_mode,
    read_json_strict,
};
use mgs_core::process_tree::{
    KillProcessTreeOptions, configure_tokio_process_group, kill_tokio_child_process_tree,
};
use mgs_core::shell::{ShellResolveDeps, resolve_command_spawn, which_in_path};
use mgs_core::task_engine::{
    EnvSanitizePurpose, SanitizeEnvOptions, build_local_no_proxy_env, build_sanitized_child_env,
};
use mgs_core::validate::{is_safe_text_str, sanitize_output};
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult, SkippedMcpServer};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command as TokioCommand;
use url::Url;

pub use mgs_protocol::{
    MCP_TRANSPORT_TYPES, McpConfigFile, McpScope, McpServerConfig, McpServerTestResult,
    McpServerUpsertInput, McpTransportType, ResolvedMcpServer, ResolvedMcpServersResult,
    SanitizedMcpServer,
};

use crate::registry::resolve_hub_dir;

pub const MAX_MCP_SERVERS: usize = 32;
pub const MAX_MCP_ARGS: usize = 64;
pub const MAX_MCP_KV_ENTRIES: usize = 64;

pub static MCP_SERVER_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9_-]{0,47}$").expect("valid mcp id regex"));

pub static MCP_ENV_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$").expect("valid mcp env key regex")
});

pub static MCP_HEADER_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$").expect("valid mcp header key regex")
});

pub fn global_mcp_config_path(hub_dir: Option<&Path>) -> PathBuf {
    hub_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_hub_dir)
        .join("mcp.json")
}

fn project_mcp_hash(project_root: &Path) -> MangosteenResult<String> {
    let canon = canonical_root(project_root)?;
    let digest = hex::encode(Sha256::digest(canon.to_string_lossy().as_bytes()));
    Ok(digest[..24].to_string())
}

pub fn project_mcp_config_path(
    project_root: &Path,
    hub_dir: Option<&Path>,
) -> MangosteenResult<PathBuf> {
    let base = hub_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_hub_dir);
    Ok(base
        .join("mcp-projects")
        .join(format!("{}.json", project_mcp_hash(project_root)?)))
}

fn validate_kv_map(
    raw: Option<&Value>,
    key_re: &Regex,
    label: &str,
) -> MangosteenResult<Option<BTreeMap<String, String>>> {
    let Some(val) = raw else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let Some(obj) = val.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label} 必须是键值对象"),
        ));
    };
    if obj.len() > MAX_MCP_KV_ENTRIES {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label} 条目过多（最多 {MAX_MCP_KV_ENTRIES} 项）"),
        ));
    }
    let mut out = BTreeMap::new();
    for (k, v) in obj {
        let Some(val_str) = v.as_str() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("{label}.{k} 格式不合法"),
            ));
        };
        if !key_re.is_match(k) || val_str.len() > 4096 || val_str.contains('\0') {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("{label}.{k} 格式不合法"),
            ));
        }
        out.insert(k.clone(), val_str.to_string());
    }
    Ok((!out.is_empty()).then_some(out))
}

pub fn validate_mcp_server_config(raw: &Value, label: &str) -> MangosteenResult<McpServerConfig> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label} 必须是对象"),
        ));
    };
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if !MCP_SERVER_ID_RE.is_match(id) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("{label}.id 不合法（仅允许 1-48 位小写字母、数字、连字符或下划线）"),
        ));
    }
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if name.is_empty() || !is_safe_text_str(name, 80, false) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("{label}.name 不能为空或包含非法字符"),
        ));
    }
    let transport_str = obj
        .get("transport")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let transport = match transport_str {
        "stdio" => McpTransportType::Stdio,
        "http" => McpTransportType::Http,
        _ => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("{label}.transport 必须是 stdio 或 http"),
            ));
        }
    };
    // Match TS: `raw.enabled === undefined ? true : Boolean(raw.enabled)`
    // Note that explicit `enabled: null` evaluates to `false` in JS (`Boolean(null) === false`).
    let enabled = match obj.get("enabled") {
        None => true,
        Some(Value::Bool(b)) => *b,
        Some(Value::Null) => false,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    };

    if transport == McpTransportType::Stdio {
        let command = obj
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if command.is_empty()
            || !is_safe_text_str(command, 512, false)
            || command.bytes().any(|b| matches!(b, b'\r' | b'\n' | 0))
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("{label}.command 不能为空或包含控制字符"),
            ));
        }
        let mut args = None;
        if let Some(raw_args) = obj.get("args")
            && !raw_args.is_null()
        {
            let Some(arr) = raw_args.as_array() else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("{label}.args 必须是最多 {MAX_MCP_ARGS} 项的字符串数组"),
                ));
            };
            if arr.len() > MAX_MCP_ARGS {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("{label}.args 必须是最多 {MAX_MCP_ARGS} 项的字符串数组"),
                ));
            }
            let mut parsed = Vec::with_capacity(arr.len());
            for arg in arr {
                let Some(s) = arg.as_str() else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("{label}.args 包含非法参数"),
                    ));
                };
                if !is_safe_text_str(s, 1024, true) || s.contains('\0') {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("{label}.args 包含非法参数"),
                    ));
                }
                parsed.push(s.to_string());
            }
            if !parsed.is_empty() {
                args = Some(parsed);
            }
        }

        let mut cwd = None;
        if let Some(raw_cwd) = obj.get("cwd")
            && !raw_cwd.is_null()
        {
            let Some(s) = raw_cwd.as_str() else {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("{label}.cwd 格式不合法"),
                ));
            };
            if s.bytes().any(|b| matches!(b, b'\r' | b'\n' | 0)) {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("{label}.cwd 格式不合法"),
                ));
            }
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                if !is_safe_text_str(trimmed, 512, false) {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidInput,
                        format!("{label}.cwd 格式不合法"),
                    ));
                }
                cwd = Some(trimmed.to_string());
            }
        }

        let env = validate_kv_map(obj.get("env"), &MCP_ENV_KEY_RE, &format!("{label}.env"))?;
        return Ok(McpServerConfig {
            id: id.to_string(),
            name: name.to_string(),
            transport: McpTransportType::Stdio,
            enabled,
            command: Some(command.to_string()),
            args,
            cwd,
            env,
            url: None,
            headers: None,
        });
    }

    // http transport
    let raw_url = obj
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if raw_url.is_empty()
        || raw_url.len() > 2048
        || raw_url.bytes().any(|b| matches!(b, b'\r' | b'\n' | 0))
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("{label}.url 不能为空或过长"),
        ));
    }
    let parsed_url = Url::parse(raw_url).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("{label}.url 不是有效的 HTTP(S) URL"),
        )
    })?;
    if !matches!(parsed_url.scheme(), "http" | "https") {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("{label}.url 仅支持 http:// 或 https:// 协议"),
        ));
    }
    let headers = validate_kv_map(
        obj.get("headers"),
        &MCP_HEADER_KEY_RE,
        &format!("{label}.headers"),
    )?;
    Ok(McpServerConfig {
        id: id.to_string(),
        name: name.to_string(),
        transport: McpTransportType::Http,
        enabled,
        command: None,
        args: None,
        cwd: None,
        env: None,
        url: Some(raw_url.to_string()),
        headers,
    })
}

pub fn validate_mcp_config_file(raw: &Value) -> MangosteenResult<McpConfigFile> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "MCP 配置文件根节点必须是 JSON 对象",
        ));
    };
    if obj.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "MCP 配置文件 schemaVersion 必须为 1",
        ));
    }
    let Some(arr) = obj.get("servers").and_then(Value::as_array) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("MCP 配置文件 servers 必须是数组且不超过 {MAX_MCP_SERVERS} 项"),
        ));
    };
    if arr.len() > MAX_MCP_SERVERS {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("MCP 配置文件 servers 必须是数组且不超过 {MAX_MCP_SERVERS} 项"),
        ));
    }
    let mut seen = HashSet::new();
    let mut servers = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let validated = validate_mcp_server_config(item, &format!("servers[{i}]"))?;
        if !seen.insert(validated.id.clone()) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("MCP 配置存在重复的 id: {}", validated.id),
            ));
        }
        servers.push(validated);
    }
    Ok(McpConfigFile {
        schema_version: 1,
        servers,
    })
}

fn read_mcp_file(file_path: &Path) -> MangosteenResult<McpConfigFile> {
    if !file_path.exists() {
        return Ok(McpConfigFile {
            schema_version: 1,
            servers: Vec::new(),
        });
    }
    let raw = read_json_strict::<Value>(file_path, 256 * 1024)?;
    validate_mcp_config_file(&raw)
}

fn write_mcp_file(file_path: &Path, file: &McpConfigFile) -> MangosteenResult<McpConfigFile> {
    let as_val = serde_json::to_value(file).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("序列化 MCP 配置失败: {err}"),
        )
    })?;
    let validated = validate_mcp_config_file(&as_val)?;
    if let Some(parent) = file_path.parent() {
        create_dir_all_with_mode(parent, 0o700).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("创建目录失败 {}: {err}", parent.display()),
            )
        })?;
    }
    atomic_write_json(file_path, &validated, AtomicWriteOptions::with_mode(0o600))?;
    Ok(validated)
}

pub fn sanitize_mcp_server(server: &McpServerConfig, scope: McpScope) -> SanitizedMcpServer {
    let mut env_keys: Vec<String> = server
        .env
        .as_ref()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    env_keys.sort();
    let mut header_keys: Vec<String> = server
        .headers
        .as_ref()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    header_keys.sort();
    SanitizedMcpServer {
        id: server.id.clone(),
        name: server.name.clone(),
        transport: server.transport,
        enabled: server.enabled,
        scope,
        command: server.command.clone(),
        args: server.args.clone().unwrap_or_default(),
        cwd: server.cwd.clone(),
        env_keys,
        url: server.url.clone(),
        header_keys,
    }
}

pub fn read_global_mcp_config(hub_dir: Option<&Path>) -> MangosteenResult<McpConfigFile> {
    read_mcp_file(&global_mcp_config_path(hub_dir))
}

pub fn read_project_mcp_config(
    project_root: &Path,
    hub_dir: Option<&Path>,
) -> MangosteenResult<McpConfigFile> {
    read_mcp_file(&project_mcp_config_path(project_root, hub_dir)?)
}

fn extract_url_origin_safe(raw_url: Option<&str>) -> Option<String> {
    let raw = raw_url?.trim();
    let parsed = Url::parse(raw).ok()?;
    Some(parsed.origin().ascii_serialization())
}

fn merge_upsert_server(
    existing: Option<&McpServerConfig>,
    input: &McpServerUpsertInput,
) -> MangosteenResult<McpServerConfig> {
    let transport_changed = existing.is_some_and(|e| e.transport != input.transport);
    let command_changed = existing.is_some_and(|e| {
        e.transport == McpTransportType::Stdio
            && input.transport == McpTransportType::Stdio
            && e.command.as_deref().map(str::trim).unwrap_or("")
                != input.command.as_deref().map(str::trim).unwrap_or("")
    });
    let http_origin_changed = existing.is_some_and(|e| {
        e.transport == McpTransportType::Http
            && input.transport == McpTransportType::Http
            && extract_url_origin_safe(e.url.as_deref())
                != extract_url_origin_safe(input.url.as_deref())
    });

    // Never silently carry old credentials across a transport switch, command change, or HTTP origin change.
    let mut next_env: BTreeMap<String, String> =
        if existing.is_none() || transport_changed || command_changed {
            BTreeMap::new()
        } else {
            existing.and_then(|e| e.env.clone()).unwrap_or_default()
        };
    if let Some(rm_keys) = &input.remove_env_keys {
        for key in rm_keys {
            next_env.remove(key);
        }
    }
    if let Some(in_env) = &input.env {
        for (k, v) in in_env {
            next_env.insert(k.clone(), v.clone());
        }
    }

    let mut next_headers: BTreeMap<String, String> =
        if existing.is_none() || transport_changed || http_origin_changed {
            BTreeMap::new()
        } else {
            existing.and_then(|e| e.headers.clone()).unwrap_or_default()
        };
    if let Some(rm_keys) = &input.remove_header_keys {
        for key in rm_keys {
            next_headers.remove(key);
        }
    }
    if let Some(in_headers) = &input.headers {
        for (k, v) in in_headers {
            next_headers.insert(k.clone(), v.clone());
        }
    }

    let enabled = input
        .enabled
        .or_else(|| existing.map(|e| e.enabled))
        .unwrap_or(true);
    let cwd_value = match &input.cwd {
        None => Value::Null,
        Some(None) => Value::Null,
        Some(Some(s)) => Value::String(s.clone()),
    };

    let candidate = if input.transport == McpTransportType::Stdio {
        json!({
            "id": input.id,
            "name": input.name,
            "transport": "stdio",
            "enabled": enabled,
            "command": input.command,
            "args": input.args,
            "cwd": cwd_value,
            "env": if next_env.is_empty() { Value::Null } else { json!(next_env) },
        })
    } else {
        json!({
            "id": input.id,
            "name": input.name,
            "transport": "http",
            "enabled": enabled,
            "url": input.url,
            "headers": if next_headers.is_empty() { Value::Null } else { json!(next_headers) },
        })
    };

    validate_mcp_server_config(&candidate, "mcpServer")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UpsertMode {
    Create,
    Upsert,
}

fn upsert_mcp_server_in_file(
    file_path: &Path,
    input: &McpServerUpsertInput,
    mode: UpsertMode,
) -> MangosteenResult<McpConfigFile> {
    let current = read_mcp_file(file_path)?;
    let id = input.id.trim();
    let idx = current.servers.iter().position(|s| s.id == id);
    if mode == UpsertMode::Create && idx.is_some() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::Conflict,
            format!("MCP Server \"{id}\" 已存在，请更换 ID 或编辑现有配置"),
        ));
    }
    let existing = idx.map(|i| &current.servers[i]);
    let next_server = merge_upsert_server(existing, input)?;
    let mut next_servers = current.servers;
    if let Some(i) = idx {
        next_servers[i] = next_server;
    } else {
        if next_servers.len() >= MAX_MCP_SERVERS {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("最多允许配置 {MAX_MCP_SERVERS} 个 MCP Server"),
            ));
        }
        next_servers.push(next_server);
    }
    write_mcp_file(
        file_path,
        &McpConfigFile {
            schema_version: 1,
            servers: next_servers,
        },
    )
}

#[derive(Debug, Clone)]
pub struct DeleteMcpServerResult {
    pub removed: bool,
    pub config: McpConfigFile,
}

fn delete_mcp_server_in_file(
    file_path: &Path,
    server_id: &str,
) -> MangosteenResult<DeleteMcpServerResult> {
    let current = read_mcp_file(file_path)?;
    let prev_len = current.servers.len();
    let next_servers: Vec<McpServerConfig> = current
        .servers
        .iter()
        .filter(|s| s.id != server_id)
        .cloned()
        .collect();
    if next_servers.len() == prev_len {
        return Ok(DeleteMcpServerResult {
            removed: false,
            config: current,
        });
    }
    let config = write_mcp_file(
        file_path,
        &McpConfigFile {
            schema_version: 1,
            servers: next_servers,
        },
    )?;
    Ok(DeleteMcpServerResult {
        removed: true,
        config,
    })
}

pub fn create_global_mcp_server(
    input: &McpServerUpsertInput,
    hub_dir: Option<&Path>,
) -> MangosteenResult<McpConfigFile> {
    upsert_mcp_server_in_file(&global_mcp_config_path(hub_dir), input, UpsertMode::Create)
}

pub fn upsert_global_mcp_server(
    input: &McpServerUpsertInput,
    hub_dir: Option<&Path>,
) -> MangosteenResult<McpConfigFile> {
    upsert_mcp_server_in_file(&global_mcp_config_path(hub_dir), input, UpsertMode::Upsert)
}

pub fn delete_global_mcp_server(
    server_id: &str,
    hub_dir: Option<&Path>,
) -> MangosteenResult<DeleteMcpServerResult> {
    delete_mcp_server_in_file(&global_mcp_config_path(hub_dir), server_id)
}

pub fn create_project_mcp_server(
    project_root: &Path,
    input: &McpServerUpsertInput,
    hub_dir: Option<&Path>,
) -> MangosteenResult<McpConfigFile> {
    let file_path = project_mcp_config_path(project_root, hub_dir)?;
    upsert_mcp_server_in_file(&file_path, input, UpsertMode::Create)
}

pub fn upsert_project_mcp_server(
    project_root: &Path,
    input: &McpServerUpsertInput,
    hub_dir: Option<&Path>,
) -> MangosteenResult<McpConfigFile> {
    let file_path = project_mcp_config_path(project_root, hub_dir)?;
    upsert_mcp_server_in_file(&file_path, input, UpsertMode::Upsert)
}

pub fn delete_project_mcp_server(
    project_root: &Path,
    server_id: &str,
    hub_dir: Option<&Path>,
) -> MangosteenResult<DeleteMcpServerResult> {
    let file_path = project_mcp_config_path(project_root, hub_dir)?;
    delete_mcp_server_in_file(&file_path, server_id)
}

fn resolve_command_absolute(command: &str) -> String {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if Path::new(trimmed).is_absolute() || trimmed.contains('/') || trimmed.contains('\\') {
        return trimmed.to_string();
    }
    which_in_path(trimmed).unwrap_or_else(|| trimmed.to_string())
}

fn resolve_single_mcp_server(
    server: &McpServerConfig,
    scope: McpScope,
) -> (Option<ResolvedMcpServer>, Option<String>) {
    if server.transport == McpTransportType::Http {
        let Some(url) = server.url.clone() else {
            return (None, Some("MCP Server 缺少 url".to_string()));
        };
        let headers = server.headers.as_ref().filter(|h| !h.is_empty()).cloned();
        return (
            Some(ResolvedMcpServer {
                id: server.id.clone(),
                name: server.name.clone(),
                transport: McpTransportType::Http,
                scope,
                command: None,
                args: None,
                cwd: None,
                env: None,
                url: Some(url),
                headers,
            }),
            None,
        );
    }

    let Some(raw_cmd) = server.command.as_deref() else {
        return (None, Some("MCP Server 缺少 command".to_string()));
    };
    let env = server.env.as_ref().filter(|e| !e.is_empty()).cloned();
    let args = server.args.as_ref().filter(|a| !a.is_empty()).cloned();
    (
        Some(ResolvedMcpServer {
            id: server.id.clone(),
            name: server.name.clone(),
            transport: McpTransportType::Stdio,
            scope,
            command: Some(resolve_command_absolute(raw_cmd)),
            args,
            cwd: server.cwd.clone(),
            env,
            url: None,
            headers: None,
        }),
        None,
    )
}

pub fn compute_mcp_servers_signature(servers: &[ResolvedMcpServer]) -> String {
    if servers.is_empty() {
        return String::new();
    }
    let mut sorted: Vec<&ResolvedMcpServer> = servers.iter().collect();
    sorted.sort_by(|a, b| a.id.cmp(&b.id));
    let mut hasher = Sha256::new();
    for s in sorted {
        let env_pairs: Vec<(&String, &String)> = s
            .env
            .as_ref()
            .map(|m| m.iter().collect())
            .unwrap_or_default();
        let header_pairs: Vec<(&String, &String)> = s
            .headers
            .as_ref()
            .map(|m| m.iter().collect())
            .unwrap_or_default();
        let mut obj = serde_json::Map::new();
        obj.insert("id".into(), json!(s.id));
        obj.insert("transport".into(), json!(s.transport));
        if let Some(cmd) = &s.command {
            obj.insert("command".into(), json!(cmd));
        }
        obj.insert("args".into(), json!(s.args.as_deref().unwrap_or(&[])));
        if let Some(cwd) = &s.cwd {
            obj.insert("cwd".into(), json!(cwd));
        }
        obj.insert("env".into(), json!(env_pairs));
        if let Some(url) = &s.url {
            obj.insert("url".into(), json!(url));
        }
        obj.insert("headers".into(), json!(header_pairs));
        let payload = Value::Object(obj).to_string();
        hasher.update(payload.as_bytes());
        hasher.update(b"\0");
    }
    let digest = hex::encode(hasher.finalize());
    digest[..24].to_string()
}

/// Resolves enabled MCP servers for a project (global + project, with project overriding global by id).
/// Tolerates unreadable files fail-soft so broken MCP config never blocks normal coding sessions.
pub fn resolve_effective_mcp_servers(
    project_root: Option<&Path>,
    hub_dir: Option<&Path>,
) -> ResolvedMcpServersResult {
    let mut by_id: BTreeMap<String, (McpServerConfig, McpScope)> = BTreeMap::new();

    if let Ok(global_cfg) = read_global_mcp_config(hub_dir) {
        for s in global_cfg.servers {
            by_id.insert(s.id.clone(), (s, McpScope::Global));
        }
    }
    if let Some(root) = project_root
        && let Ok(proj_cfg) = read_project_mcp_config(root, hub_dir)
    {
        for s in proj_cfg.servers {
            by_id.insert(s.id.clone(), (s, McpScope::Project));
        }
    }

    let mut servers = Vec::new();
    let mut skipped = Vec::new();

    for (server, scope) in by_id.into_values() {
        if !server.enabled {
            continue;
        }
        let (resolved, skip_reason) = resolve_single_mcp_server(&server, scope);
        if let Some(r) = resolved {
            servers.push(r);
        } else if let Some(reason) = skip_reason {
            skipped.push(SkippedMcpServer {
                id: server.id,
                name: server.name,
                reason,
            });
        }
    }

    servers.sort_by(|a, b| a.id.cmp(&b.id));
    let signature = compute_mcp_servers_signature(&servers);
    ResolvedMcpServersResult {
        servers,
        skipped,
        signature,
    }
}

fn redact_secrets(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_string();
    for secret in secrets {
        if secret.len() >= 4 {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    sanitize_output(&out, 500).text
}

pub fn parse_mcp_http_json_or_sse(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        return Some(val);
    }
    for line in trimmed.lines() {
        if let Some(rest) = line.strip_prefix("data:") {
            let payload = rest.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(payload) {
                return Some(val);
            }
        }
    }
    None
}

#[derive(Debug, Clone, Default)]
pub struct TestMcpServerOptions {
    pub scope: Option<McpScope>,
    pub project_root: Option<PathBuf>,
    pub timeout_ms: Option<u64>,
    pub client_version: Option<String>,
}

/// Tests connectivity and lists exposed tools for a configured MCP server.
pub async fn test_mcp_server_config(
    server: &McpServerConfig,
    opts: TestMcpServerOptions,
) -> McpServerTestResult {
    let started = Instant::now();
    let timeout_ms = opts.timeout_ms.unwrap_or(15_000);
    let version = opts
        .client_version
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    let (resolved, skip_reason) =
        resolve_single_mcp_server(server, opts.scope.unwrap_or(McpScope::Project));
    let Some(resolved) = resolved else {
        return McpServerTestResult {
            ok: false,
            latency_ms: started.elapsed().as_millis() as u64,
            server_name: None,
            server_version: None,
            tools: None,
            error: Some(skip_reason.unwrap_or_else(|| "MCP Server 配置不完整".to_string())),
        };
    };

    let mut secret_values: Vec<String> = Vec::new();
    if let Some(env) = &resolved.env {
        secret_values.extend(env.values().cloned());
    }
    if let Some(headers) = &resolved.headers {
        secret_values.extend(headers.values().cloned());
    }

    if resolved.transport == McpTransportType::Http {
        let url = resolved.url.as_deref().unwrap_or("");
        let client = match reqwest::Client::builder()
            .timeout(Duration::from_millis(timeout_ms))
            .build()
        {
            Ok(c) => c,
            Err(err) => {
                return McpServerTestResult {
                    ok: false,
                    latency_ms: started.elapsed().as_millis() as u64,
                    server_name: None,
                    server_version: None,
                    tools: None,
                    error: Some(redact_secrets(&err.to_string(), &secret_values)),
                };
            }
        };

        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "mangosteen", "version": version }
            }
        });

        let mut req_builder = client
            .post(url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json");
        if let Some(headers) = &resolved.headers {
            for (k, v) in headers {
                req_builder = req_builder.header(k.as_str(), v.as_str());
            }
        }

        let response = match req_builder.json(&init_req).send().await {
            Ok(r) => r,
            Err(err) => {
                return McpServerTestResult {
                    ok: false,
                    latency_ms: started.elapsed().as_millis() as u64,
                    server_name: None,
                    server_version: None,
                    tools: None,
                    error: Some(redact_secrets(&err.to_string(), &secret_values)),
                };
            }
        };

        let status = response.status();
        let raw_text = response.text().await.unwrap_or_default();
        if !status.is_success() {
            let detail = if raw_text.is_empty() {
                format!("HTTP {}", status.as_u16())
            } else {
                format!("HTTP {}: {raw_text}", status.as_u16())
            };
            return McpServerTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                server_name: None,
                server_version: None,
                tools: None,
                error: Some(redact_secrets(&detail, &secret_values)),
            };
        }

        let parsed = parse_mcp_http_json_or_sse(&raw_text);
        let Some(parsed_obj) = parsed.as_ref().and_then(Value::as_object) else {
            return McpServerTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                server_name: None,
                server_version: None,
                tools: None,
                error: Some("MCP HTTP 端点未返回有效的 JSON-RPC initialize 响应".to_string()),
            };
        };
        if parsed_obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
            || parsed_obj.get("id").and_then(Value::as_i64) != Some(1)
        {
            return McpServerTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                server_name: None,
                server_version: None,
                tools: None,
                error: Some("MCP HTTP 端点未返回有效的 JSON-RPC initialize 响应".to_string()),
            };
        }
        if let Some(err_val) = parsed_obj.get("error").filter(|v| !v.is_null()) {
            let err_msg = err_val
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| {
                    let code = err_val
                        .get("code")
                        .map(Value::to_string)
                        .unwrap_or_else(|| "unknown".to_string());
                    format!("JSON-RPC error ({code})")
                });
            return McpServerTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                server_name: None,
                server_version: None,
                tools: None,
                error: Some(redact_secrets(&err_msg, &secret_values)),
            };
        }
        let Some(result_obj) = parsed_obj.get("result").and_then(Value::as_object) else {
            return McpServerTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                server_name: None,
                server_version: None,
                tools: None,
                error: Some("MCP initialize 响应缺少有效的 result 对象".to_string()),
            };
        };
        let server_info = result_obj.get("serverInfo").and_then(Value::as_object);
        return McpServerTestResult {
            ok: true,
            latency_ms: started.elapsed().as_millis() as u64,
            server_name: server_info
                .and_then(|i| i.get("name"))
                .and_then(Value::as_str)
                .map(ToString::to_string),
            server_version: server_info
                .and_then(|i| i.get("version"))
                .and_then(Value::as_str)
                .map(ToString::to_string),
            tools: None,
            error: None,
        };
    }

    let cwd = resolved
        .cwd
        .as_deref()
        .map(PathBuf::from)
        .or(opts.project_root)
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));

    probe_stdio_mcp_server(&resolved, &cwd, timeout_ms, &version, &secret_values).await
}

async fn probe_stdio_mcp_server(
    server: &ResolvedMcpServer,
    cwd: &Path,
    timeout_ms: u64,
    client_version: &str,
    secret_values: &[String],
) -> McpServerTestResult {
    let started = Instant::now();
    let mut overrides: BTreeMap<String, Option<String>> = build_local_no_proxy_env(None)
        .into_iter()
        .map(|(k, v)| (k, Some(v)))
        .collect();
    if let Some(env) = &server.env {
        for (k, v) in env {
            overrides.insert(k.clone(), Some(v.clone()));
        }
    }
    let child_env = build_sanitized_child_env(&SanitizeEnvOptions {
        purpose: EnvSanitizePurpose::AcpTest,
        harness: None,
        base_env: None,
        overrides: Some(overrides),
        platform: None,
    });

    let raw_cmd = server.command.as_deref().unwrap_or("");
    let raw_args = server.args.clone().unwrap_or_default();
    let resolved_spawn =
        match resolve_command_spawn(raw_cmd, &raw_args, &ShellResolveDeps::default()) {
            Ok(s) => s,
            Err(err) => {
                return McpServerTestResult {
                    ok: false,
                    latency_ms: started.elapsed().as_millis() as u64,
                    server_name: None,
                    server_version: None,
                    tools: None,
                    error: Some(redact_secrets(&err.message, secret_values)),
                };
            }
        };

    let mut cmd = TokioCommand::new(&resolved_spawn.command);
    cmd.args(&resolved_spawn.args)
        .current_dir(cwd)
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
            return McpServerTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                server_name: None,
                server_version: None,
                tools: None,
                error: Some(redact_secrets(&err.to_string(), secret_values)),
            };
        }
    };

    let mut stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stderr_handle = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(err_stream) = stderr {
            let mut reader = BufReader::new(err_stream);
            let mut line = String::new();
            while buf.len() < 4000 {
                line.clear();
                match reader.read_line(&mut line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => buf.push_str(&line),
                }
            }
        }
        buf
    });

    let init_msg = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "mangosteen", "version": client_version }
        }
    });
    if let Some(ref mut writer) = stdin {
        let _ = writer.write_all(format!("{init_msg}\n").as_bytes()).await;
        let _ = writer.flush().await;
    }

    enum StdioOutcome {
        Ok {
            server_name: Option<String>,
            server_version: Option<String>,
            tools: Vec<String>,
        },
        Err(String),
        Eof {
            init_ok: bool,
        },
    }

    let probe_fut = async {
        let Some(out_stream) = stdout else {
            return StdioOutcome::Err("stdout unavailable".to_string());
        };
        let mut reader = BufReader::new(out_stream);
        let mut line = String::new();
        let mut init_ok = false;
        let mut server_name: Option<String> = None;
        let mut server_version: Option<String> = None;

        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) => return StdioOutcome::Eof { init_ok },
                Err(err) => return StdioOutcome::Err(err.to_string()),
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    let Some(obj) = msg.as_object() else {
                        continue;
                    };
                    let id = obj.get("id").and_then(Value::as_i64);
                    if id == Some(1) {
                        if let Some(err_val) = obj.get("error").filter(|v| !v.is_null()) {
                            let err_msg = err_val
                                .get("message")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or("MCP initialize 失败");
                            return StdioOutcome::Err(err_msg.to_string());
                        }
                        let Some(result_obj) = obj.get("result").and_then(Value::as_object) else {
                            return StdioOutcome::Err(
                                "MCP initialize 响应缺少有效的 result 对象".to_string(),
                            );
                        };
                        init_ok = true;
                        if let Some(info) = result_obj.get("serverInfo").and_then(Value::as_object)
                        {
                            server_name = info
                                .get("name")
                                .and_then(Value::as_str)
                                .map(ToString::to_string);
                            server_version = info
                                .get("version")
                                .and_then(Value::as_str)
                                .map(ToString::to_string);
                        }
                        if let Some(ref mut writer) = stdin {
                            let notif = json!({
                                "jsonrpc": "2.0",
                                "method": "notifications/initialized"
                            });
                            let list_req = json!({
                                "jsonrpc": "2.0",
                                "id": 2,
                                "method": "tools/list",
                                "params": {}
                            });
                            let _ = writer
                                .write_all(format!("{notif}\n{list_req}\n").as_bytes())
                                .await;
                            let _ = writer.flush().await;
                        }
                    } else if id == Some(2) {
                        if let Some(err_val) = obj.get("error").filter(|v| !v.is_null()) {
                            let err_msg = err_val
                                .get("message")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or("MCP tools/list 请求失败");
                            return StdioOutcome::Err(err_msg.to_string());
                        }
                        let Some(tools_arr) = obj
                            .get("result")
                            .and_then(Value::as_object)
                            .and_then(|r| r.get("tools"))
                            .and_then(Value::as_array)
                        else {
                            return StdioOutcome::Err(
                                "MCP tools/list 响应格式无效（缺少 tools 数组）".to_string(),
                            );
                        };
                        let tools: Vec<String> = tools_arr
                            .iter()
                            .filter_map(|t| {
                                t.as_object()
                                    .and_then(|o| o.get("name"))
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                                    .map(ToString::to_string)
                            })
                            .collect();
                        return StdioOutcome::Ok {
                            server_name,
                            server_version,
                            tools,
                        };
                    }
                }
            }
        }
    };

    let outcome = tokio::time::timeout(Duration::from_millis(timeout_ms), probe_fut).await;
    drop(stdin);
    let exit_code = child.try_wait().ok().flatten().and_then(|s| s.code());
    kill_tokio_child_process_tree(
        &mut child,
        KillProcessTreeOptions {
            grace_ms: 500,
            ..Default::default()
        },
    )
    .await;
    let stderr_buf = stderr_handle.await.unwrap_or_default();
    let latency_ms = started.elapsed().as_millis() as u64;

    match outcome {
        Ok(StdioOutcome::Ok {
            server_name,
            server_version,
            tools,
        }) => McpServerTestResult {
            ok: true,
            latency_ms,
            server_name,
            server_version,
            tools: Some(tools),
            error: None,
        },
        Ok(StdioOutcome::Err(err_msg)) => McpServerTestResult {
            ok: false,
            latency_ms,
            server_name: None,
            server_version: None,
            tools: None,
            error: Some(redact_secrets(&err_msg, secret_values)),
        },
        Ok(StdioOutcome::Eof { init_ok }) => {
            let code_label = exit_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "?".to_string());
            let prefix = if init_ok {
                format!("MCP 进程在完成 tools/list 前退出 (exit {code_label})")
            } else {
                format!("MCP 进程异常退出 (exit {code_label})")
            };
            let detail = if stderr_buf.trim().is_empty() {
                prefix
            } else {
                format!("{prefix}: {}", stderr_buf.trim())
            };
            McpServerTestResult {
                ok: false,
                latency_ms,
                server_name: None,
                server_version: None,
                tools: None,
                error: Some(redact_secrets(&detail, secret_values)),
            }
        }
        Err(_) => {
            let secs = ((timeout_ms as f64) / 1000.0).round() as u64;
            let detail = if stderr_buf.trim().is_empty() {
                format!("MCP 初始化超时 ({secs}s)")
            } else {
                format!("连接超时 ({secs}s): {}", stderr_buf.trim())
            };
            McpServerTestResult {
                ok: false,
                latency_ms,
                server_name: None,
                server_version: None,
                tools: None,
                error: Some(redact_secrets(&detail, secret_values)),
            }
        }
    }
}
