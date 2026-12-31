//! Outbound node export authorization persistence (`node_export.json`) and client validation.
//!
//! Mirrors `src/core/node_export.ts`.

use std::fs;
use std::io::ErrorKind;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::fs::{
    AtomicWriteOptions, NamedAdvisoryLockOptions, atomic_write_json, create_dir_all_with_mode,
    read_json_strict, with_named_advisory_lock,
};
use crate::general_workspace::resolve_hub_base_dir;

pub const NODE_EXPORT_FILENAME: &str = "node_export.json";
pub const NODE_EXPORT_LOCK_FILENAME: &str = "node_export.lock";

const NODE_EXPORT_MAX_BYTES: usize = 16 * 1024;
const LOCAL_NODE_ID: &str = "local";

static NODE_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,31}$").expect("valid regex"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeExportConfig {
    pub schema_version: u32,
    pub hub_url: String,
    pub node_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeExportConfigInput {
    pub hub_url: String,
    pub node_id: String,
}

/// Structural subset of `NodeClientConfig` so `mgs-core` stays decoupled from `mgs-hub`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeClientConfigLike {
    pub hub_url: String,
    pub node_id: String,
    pub token: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeExportValidationReason {
    ClientMissing,
    TokenMissing,
    HubUrlMismatch,
    NodeIdMismatch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeExportValidationResult {
    Ok {
        hub_url: String,
        node_id: String,
    },
    Err {
        reason: NodeExportValidationReason,
        message: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemoveNodeExportResult {
    pub removed: bool,
}

pub fn node_export_config_path(hub_dir: Option<&Path>) -> PathBuf {
    let base = hub_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_hub_base_dir);
    base.join(NODE_EXPORT_FILENAME)
}

pub fn node_export_lock_path(hub_dir: Option<&Path>) -> PathBuf {
    let base = hub_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_hub_base_dir);
    base.join(NODE_EXPORT_LOCK_FILENAME)
}

fn normalize_export_hub_url(raw: &str) -> MangosteenResult<String> {
    let parsed = Url::parse(raw.trim()).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效的共享目标 Hub 地址: {raw}"),
        )
    })?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("共享目标 Hub 地址必须以 http:// 或 https:// 开头: {raw}"),
        ));
    }
    let origin = parsed.origin().ascii_serialization();
    if origin == "null" {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效的共享目标 Hub 地址: {raw}"),
        ));
    }
    Ok(origin)
}

fn normalize_export_node_id(raw: &str) -> MangosteenResult<String> {
    let cleaned = raw.trim().to_ascii_lowercase();
    if cleaned.is_empty() || cleaned == LOCAL_NODE_ID || !NODE_ID_RE.is_match(&cleaned) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!(
                "共享节点 ID 无效（需由小写字母、数字或连字符组成，长度 1-32，且不可为 local）: {raw}"
            ),
        ));
    }
    Ok(cleaned)
}

fn is_loopback_host(hostname: &str) -> bool {
    let bare = hostname
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if bare == "localhost" || bare == "localhost." {
        return true;
    }
    if let Ok(ip) = bare.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => v4.is_loopback(),
            IpAddr::V6(v6) => {
                v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
            }
        };
    }
    false
}

/// Returns `true` when `url` uses cleartext `http://` or `ws://` targeting a non-loopback host.
/// Encrypted transports (`https://`, `wss://`) and loopback hosts (`127.0.0.0/8`, `localhost`, `[::1]`) return `false`.
pub fn is_insecure_non_loopback_url(raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url.trim()) else {
        return false;
    };
    let proto = parsed.scheme();
    if proto != "http" && proto != "ws" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    !is_loopback_host(host)
}

/// Reads `<hubDir>/node_export.json` if present.
/// Returns `Ok(None)` when absent; throws `CorruptRecord` when malformed.
pub fn read_node_export_config(
    hub_dir: Option<&Path>,
) -> MangosteenResult<Option<NodeExportConfig>> {
    let file = node_export_config_path(hub_dir);
    let stat = match fs::symlink_metadata(&file) {
        Ok(st) => st,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("无法读取节点共享授权配置: {}", file.display()),
            ));
        }
    };
    if stat.file_type().is_symlink() || !stat.is_file() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("拒绝读取非普通文件的节点共享授权配置: {}", file.display()),
        ));
    }
    let raw: Value = read_json_strict(&file, NODE_EXPORT_MAX_BYTES)?;
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点共享授权配置损坏: {}", file.display()),
        ));
    };
    if obj.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点共享授权配置损坏: {}", file.display()),
        ));
    }
    let Some(raw_hub_url) = obj.get("hubUrl").and_then(Value::as_str) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点共享授权配置损坏: {}", file.display()),
        ));
    };
    let Some(raw_node_id) = obj.get("nodeId").and_then(Value::as_str) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点共享授权配置损坏: {}", file.display()),
        ));
    };

    let hub_url = normalize_export_hub_url(raw_hub_url).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点共享授权配置字段无效: {}", file.display()),
        )
    })?;
    let node_id = normalize_export_node_id(raw_node_id).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点共享授权配置字段无效: {}", file.display()),
        )
    })?;
    Ok(Some(NodeExportConfig {
        schema_version: 1,
        hub_url,
        node_id,
    }))
}

fn resolve_abs(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

/// Atomically persists `<hubDir>/node_export.json` (mode 0600) under `with_named_advisory_lock`.
/// Strictly writes only `{ schemaVersion: 1, hubUrl, nodeId }` and NEVER copies tokens.
pub async fn write_node_export_config(
    config: &NodeExportConfigInput,
    hub_dir: Option<&Path>,
) -> MangosteenResult<NodeExportConfig> {
    let normalized = NodeExportConfig {
        schema_version: 1,
        hub_url: normalize_export_hub_url(&config.hub_url)?,
        node_id: normalize_export_node_id(&config.node_id)?,
    };
    let dir = resolve_abs(
        &hub_dir
            .map(Path::to_path_buf)
            .unwrap_or_else(resolve_hub_base_dir),
    );
    let lock_path = node_export_lock_path(Some(&dir));
    with_named_advisory_lock(
        &lock_path,
        NamedAdvisoryLockOptions::default(),
        move || async move {
            create_dir_all_with_mode(&dir, 0o700).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("创建 hubDir 目录失败: {err}"),
                )
            })?;
            atomic_write_json(
                &node_export_config_path(Some(&dir)),
                &normalized,
                AtomicWriteOptions::with_mode(0o600),
            )?;
            Ok(normalized)
        },
    )
    .await
}

/// Idempotently removes `<hubDir>/node_export.json` under `with_named_advisory_lock`.
/// Succeeds with `{ removed: false }` when the file (or hubDir) does not exist.
pub async fn remove_node_export_config(
    hub_dir: Option<&Path>,
) -> MangosteenResult<RemoveNodeExportResult> {
    let dir = resolve_abs(
        &hub_dir
            .map(Path::to_path_buf)
            .unwrap_or_else(resolve_hub_base_dir),
    );
    if !dir.exists() {
        return Ok(RemoveNodeExportResult { removed: false });
    }
    let file = node_export_config_path(Some(&dir));
    let lock_path = node_export_lock_path(Some(&dir));
    with_named_advisory_lock(
        &lock_path,
        NamedAdvisoryLockOptions::default(),
        move || async move {
            match fs::remove_file(&file) {
                Ok(()) => Ok(RemoveNodeExportResult { removed: true }),
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    Ok(RemoveNodeExportResult { removed: false })
                }
                Err(err) => Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("删除节点共享授权配置失败: {err}"),
                )),
            }
        },
    )
    .await
}

/// Validates that an enabled `node_export.json` authorization still targets the same
/// `(hubUrl, nodeId)` as `node_client.json` and that the client holds a non-empty token.
pub fn validate_node_export_against_client(
    export_cfg: &NodeExportConfig,
    client_cfg: Option<&NodeClientConfigLike>,
) -> NodeExportValidationResult {
    let Some(client_cfg) = client_cfg else {
        return NodeExportValidationResult::Err {
            reason: NodeExportValidationReason::ClientMissing,
            message: "未找到节点客户端配置 (node_client.json)，请先运行 mgs node connect".into(),
        };
    };

    let normalized_export_url = normalize_export_hub_url(&export_cfg.hub_url)
        .unwrap_or_else(|_| export_cfg.hub_url.trim().to_string());
    let normalized_client_url = normalize_export_hub_url(&client_cfg.hub_url)
        .unwrap_or_else(|_| client_cfg.hub_url.trim().to_string());

    if normalized_client_url != normalized_export_url {
        return NodeExportValidationResult::Err {
            reason: NodeExportValidationReason::HubUrlMismatch,
            message: format!(
                "共享授权目标 Hub ({normalized_export_url}) 与当前节点客户端配置 ({normalized_client_url}) 不一致，请重新授权"
            ),
        };
    }

    let export_node_id = export_cfg.node_id.trim().to_ascii_lowercase();
    let client_node_id = client_cfg.node_id.trim().to_ascii_lowercase();
    if client_node_id != export_node_id {
        return NodeExportValidationResult::Err {
            reason: NodeExportValidationReason::NodeIdMismatch,
            message: format!(
                "共享授权节点 ID ({export_node_id}) 与当前节点客户端配置 ({client_node_id}) 不一致，请重新授权"
            ),
        };
    }

    if client_cfg
        .token
        .as_deref()
        .is_none_or(|t| t.trim().is_empty())
    {
        return NodeExportValidationResult::Err {
            reason: NodeExportValidationReason::TokenMissing,
            message: "节点客户端配置缺少访问令牌，请重新连接或轮换令牌".into(),
        };
    }

    NodeExportValidationResult::Ok {
        hub_url: normalized_export_url,
        node_id: export_node_id,
    }
}
