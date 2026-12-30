//! Node registry persistence (`nodes.json`, `0o600`), scrypt token hashing/verification,
//! enrollment/rotation/removal, cached metadata, and client configuration (`node_client.json`, `0o600`).
//!
//! Mirrors `src/hub/nodes/node_registry.ts` with 100% disk and cryptographic parity.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use mgs_core::fs::{
    AtomicWriteOptions, atomic_write_json, create_dir_all_with_mode, read_json_strict,
};
use mgs_crypto::scrypt::{encode_scrypt_secret, verify_scrypt_secret};
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use rand::RngCore;
use rand::rngs::OsRng;
use regex::Regex;
use serde_json::Value;
use url::Url;

use crate::registry::resolve_hub_dir;

use super::types::{
    NODE_TOKEN_PREFIX, NodeClientConfig, NodeProjectSnapshot, NodeRegistryFile,
    StoredCachedProject, StoredNodeMeta, StoredNodeRecord, is_valid_remote_node_id,
};

const REGISTRY_MAX_BYTES: usize = 512 * 1024;
const CLIENT_CONFIG_MAX_BYTES: usize = 16 * 1024;

static NON_NODE_ID_CHARS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[^a-z0-9-]+").expect("valid regex"));

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn resolve_dir(hub_dir: Option<&Path>) -> PathBuf {
    hub_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(resolve_hub_dir)
}

pub fn nodes_registry_path(hub_dir: Option<&Path>) -> PathBuf {
    resolve_dir(hub_dir).join("nodes.json")
}

pub fn node_client_config_path(hub_dir: Option<&Path>) -> PathBuf {
    resolve_dir(hub_dir).join("node_client.json")
}

fn generate_node_token() -> String {
    let mut bytes = [0u8; 24];
    OsRng.fill_bytes(&mut bytes);
    format!("{NODE_TOKEN_PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes))
}

fn encode_token_hash(token: &str) -> MangosteenResult<String> {
    encode_scrypt_secret(token).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("节点令牌哈希计算失败: {err}"),
        )
    })
}

fn verify_token_hash(token: &str, encoded: &str) -> bool {
    verify_scrypt_secret(token, encoded)
}

pub fn normalize_node_id(raw: &str) -> MangosteenResult<String> {
    let lowered = raw.trim().to_ascii_lowercase();
    let replaced = NON_NODE_ID_CHARS_RE.replace_all(&lowered, "-");
    let trimmed = replaced.trim_matches('-');
    let cleaned: String = trimmed.chars().take(32).collect();
    if !is_valid_remote_node_id(&cleaned) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!(
                "节点 ID 无效（需由小写字母、数字或连字符组成，长度 1-32，且不可为 local）: {raw}"
            ),
        ));
    }
    Ok(cleaned)
}

pub fn read_nodes_registry(hub_dir: Option<&Path>) -> MangosteenResult<NodeRegistryFile> {
    let file = nodes_registry_path(hub_dir);
    let stat = match fs::symlink_metadata(&file) {
        Ok(st) => st,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Ok(NodeRegistryFile {
                schema_version: 1,
                nodes: Vec::new(),
            });
        }
        Err(_) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("拒绝读取非普通文件的节点注册表: {}", file.display()),
            ));
        }
    };
    if stat.file_type().is_symlink() || !stat.is_file() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("拒绝读取非普通文件的节点注册表: {}", file.display()),
        ));
    }

    let raw: Value = read_json_strict(&file, REGISTRY_MAX_BYTES)?;
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点注册表损坏: {}", file.display()),
        ));
    };
    if obj.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点注册表损坏: {}", file.display()),
        ));
    }
    let Some(raw_nodes) = obj.get("nodes").and_then(Value::as_array) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点注册表损坏: {}", file.display()),
        ));
    };

    let mut nodes = Vec::with_capacity(raw_nodes.len());
    for item in raw_nodes {
        let Some(rec) = item.as_object() else {
            continue;
        };
        let Some(id) = rec.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !is_valid_remote_node_id(id) {
            continue;
        }
        let Some(name) = rec.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Some(token_hash) = rec.get("tokenHash").and_then(Value::as_str) else {
            continue;
        };
        let created_at = rec
            .get("createdAt")
            .and_then(Value::as_i64)
            .unwrap_or_else(now_millis);
        let last_seen_at = rec.get("lastSeenAt").and_then(Value::as_i64);
        let last_meta = rec
            .get("lastMeta")
            .filter(|v| v.is_object())
            .and_then(|v| serde_json::from_value::<StoredNodeMeta>(v.clone()).ok());
        let cached_projects = rec
            .get("cachedProjects")
            .filter(|v| v.is_array())
            .and_then(|v| serde_json::from_value::<Vec<StoredCachedProject>>(v.clone()).ok());

        nodes.push(StoredNodeRecord {
            id: id.to_string(),
            name: name.to_string(),
            token_hash: token_hash.to_string(),
            created_at,
            last_seen_at,
            last_meta,
            cached_projects,
        });
    }

    Ok(NodeRegistryFile {
        schema_version: 1,
        nodes,
    })
}

fn write_nodes_registry(
    file_data: &NodeRegistryFile,
    hub_dir: Option<&Path>,
) -> MangosteenResult<()> {
    let dir = resolve_dir(hub_dir);
    create_dir_all_with_mode(&dir, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建 Hub 目录失败 {}: {err}", dir.display()),
        )
    })?;
    atomic_write_json(
        &nodes_registry_path(Some(&dir)),
        file_data,
        AtomicWriteOptions::with_mode(0o600),
    )
}

pub fn list_registered_nodes(hub_dir: Option<&Path>) -> MangosteenResult<Vec<StoredNodeRecord>> {
    Ok(read_nodes_registry(hub_dir)?.nodes)
}

pub fn get_registered_node(
    node_id: &str,
    hub_dir: Option<&Path>,
) -> MangosteenResult<Option<StoredNodeRecord>> {
    Ok(read_nodes_registry(hub_dir)?
        .nodes
        .into_iter()
        .find(|n| n.id == node_id))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedNodeRecord {
    pub node: StoredNodeRecord,
    pub token: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemoveRegisteredNodeResult {
    pub removed: bool,
}

pub fn create_registered_node(
    id: &str,
    name: Option<&str>,
    hub_dir: Option<&Path>,
) -> MangosteenResult<CreatedNodeRecord> {
    let normalized_id = normalize_node_id(id)?;
    let resolved_name: String = match name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(n) => n.chars().take(64).collect(),
        None => normalized_id.chars().take(64).collect(),
    };
    let mut reg = read_nodes_registry(hub_dir)?;
    if reg.nodes.iter().any(|n| n.id == normalized_id) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::Conflict,
            format!("节点已存在: {normalized_id}"),
        ));
    }
    let token = generate_node_token();
    let node = StoredNodeRecord {
        id: normalized_id,
        name: resolved_name,
        token_hash: encode_token_hash(&token)?,
        created_at: now_millis(),
        last_seen_at: None,
        last_meta: None,
        cached_projects: None,
    };
    reg.nodes.push(node.clone());
    write_nodes_registry(&reg, hub_dir)?;
    Ok(CreatedNodeRecord { node, token })
}

pub fn rotate_registered_node_token(
    node_id: &str,
    hub_dir: Option<&Path>,
) -> MangosteenResult<CreatedNodeRecord> {
    let mut reg = read_nodes_registry(hub_dir)?;
    let Some(target) = reg.nodes.iter_mut().find(|n| n.id == node_id) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未找到节点: {node_id}"),
        ));
    };
    let token = generate_node_token();
    target.token_hash = encode_token_hash(&token)?;
    let updated = target.clone();
    write_nodes_registry(&reg, hub_dir)?;
    Ok(CreatedNodeRecord {
        node: updated,
        token,
    })
}

pub fn remove_registered_node(
    node_id: &str,
    hub_dir: Option<&Path>,
) -> MangosteenResult<RemoveRegisteredNodeResult> {
    let reg = read_nodes_registry(hub_dir)?;
    let prev_len = reg.nodes.len();
    let next: Vec<StoredNodeRecord> = reg.nodes.into_iter().filter(|n| n.id != node_id).collect();
    if next.len() == prev_len {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未找到节点: {node_id}"),
        ));
    }
    write_nodes_registry(
        &NodeRegistryFile {
            schema_version: 1,
            nodes: next,
        },
        hub_dir,
    )?;
    Ok(RemoveRegisteredNodeResult { removed: true })
}

pub fn verify_registered_node_token(
    node_id: &str,
    token: &str,
    hub_dir: Option<&Path>,
) -> Option<StoredNodeRecord> {
    if node_id.is_empty() || token.is_empty() || !is_valid_remote_node_id(node_id) {
        return None;
    }
    let target = get_registered_node(node_id, hub_dir).ok().flatten()?;
    if verify_token_hash(token, &target.token_hash) {
        Some(target)
    } else {
        None
    }
}

#[derive(Debug, Clone, Default)]
pub struct NodeCacheUpdate {
    pub last_seen_at: Option<i64>,
    pub meta: Option<StoredNodeMeta>,
    pub projects: Option<Vec<NodeProjectSnapshot>>,
}

pub fn update_registered_node_cache(
    node_id: &str,
    update: &NodeCacheUpdate,
    hub_dir: Option<&Path>,
) -> MangosteenResult<()> {
    let mut reg = read_nodes_registry(hub_dir)?;
    let Some(target) = reg.nodes.iter_mut().find(|n| n.id == node_id) else {
        return Ok(());
    };
    if let Some(ts) = update.last_seen_at {
        target.last_seen_at = Some(ts);
    }
    if let Some(meta) = &update.meta {
        let mut merged = target.last_meta.clone().unwrap_or_default();
        if meta.platform.is_some() {
            merged.platform.clone_from(&meta.platform);
        }
        if meta.arch.is_some() {
            merged.arch.clone_from(&meta.arch);
        }
        if meta.hostname.is_some() {
            merged.hostname.clone_from(&meta.hostname);
        }
        if meta.version.is_some() {
            merged.version.clone_from(&meta.version);
        }
        if meta.commit.is_some() {
            merged.commit.clone_from(&meta.commit);
        }
        if meta.runtime_id.is_some() {
            merged.runtime_id.clone_from(&meta.runtime_id);
        }
        if meta.protocol_version.is_some() {
            merged.protocol_version = meta.protocol_version;
        }
        if meta.capabilities.is_some() {
            merged.capabilities.clone_from(&meta.capabilities);
        }
        target.last_meta = Some(merged);
    }
    if let Some(projects) = &update.projects {
        let cached: Vec<StoredCachedProject> = projects
            .iter()
            .map(|p| StoredCachedProject {
                id: p.id.clone(),
                name: p.name.clone(),
                root: p.root.clone(),
                pinned: p.pinned.filter(|&v| v),
                initialized: p.initialized,
                is_git_repo: p.is_git_repo,
            })
            .collect();
        target.cached_projects = Some(cached);
    }
    write_nodes_registry(&reg, hub_dir)
}

pub fn normalize_hub_url(raw: &str) -> MangosteenResult<String> {
    let parsed = Url::parse(raw.trim()).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效的 Hub 地址: {raw}"),
        )
    })?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("Hub 地址必须以 http:// 或 https:// 开头: {raw}"),
        ));
    }
    let origin = parsed.origin().ascii_serialization();
    if origin == "null" {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效的 Hub 地址: {raw}"),
        ));
    }
    Ok(origin)
}

pub fn read_node_client_config(
    hub_dir: Option<&Path>,
) -> MangosteenResult<Option<NodeClientConfig>> {
    let file = node_client_config_path(hub_dir);
    let stat = match fs::symlink_metadata(&file) {
        Ok(st) => st,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                format!("拒绝读取非普通文件的节点客户端配置: {}", file.display()),
            ));
        }
    };
    if stat.file_type().is_symlink() || !stat.is_file() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("拒绝读取非普通文件的节点客户端配置: {}", file.display()),
        ));
    }

    let raw: Value = read_json_strict(&file, CLIENT_CONFIG_MAX_BYTES)?;
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点客户端配置损坏: {}", file.display()),
        ));
    };
    if obj.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点客户端配置损坏: {}", file.display()),
        ));
    }
    let Some(hub_url) = obj.get("hubUrl").and_then(Value::as_str) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点客户端配置损坏: {}", file.display()),
        ));
    };
    let Some(node_id) = obj.get("nodeId").and_then(Value::as_str) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点客户端配置损坏: {}", file.display()),
        ));
    };
    let Some(token) = obj.get("token").and_then(Value::as_str) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("节点客户端配置损坏: {}", file.display()),
        ));
    };
    let updated_at = obj
        .get("updatedAt")
        .and_then(Value::as_i64)
        .unwrap_or_else(now_millis);

    Ok(Some(NodeClientConfig {
        schema_version: 1,
        hub_url: hub_url.to_string(),
        node_id: node_id.to_string(),
        token: token.to_string(),
        updated_at,
    }))
}

pub fn write_node_client_config(
    hub_url: &str,
    node_id: &str,
    token: &str,
    hub_dir: Option<&Path>,
) -> MangosteenResult<NodeClientConfig> {
    let trimmed_token = token.trim();
    if trimmed_token.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "节点访问令牌不能为空",
        ));
    }
    let config = NodeClientConfig {
        schema_version: 1,
        hub_url: normalize_hub_url(hub_url)?,
        node_id: normalize_node_id(node_id)?,
        token: trimmed_token.to_string(),
        updated_at: now_millis(),
    };
    let dir = resolve_dir(hub_dir);
    create_dir_all_with_mode(&dir, 0o700).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("创建 Hub 目录失败 {}: {err}", dir.display()),
        )
    })?;
    atomic_write_json(
        &node_client_config_path(Some(&dir)),
        &config,
        AtomicWriteOptions::with_mode(0o600),
    )?;
    Ok(config)
}
