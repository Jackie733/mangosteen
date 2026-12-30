//! Multi-node types, scoped project IDs, tunnel wire frames, and HTTP proxy envelopes.
//!
//! Mirrors `src/hub/nodes/types.ts` with 100% wire-format parity.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use mgs_core::runtime_lease::RUNTIME_PROTOCOL_VERSION;
use mgs_protocol::{
    MangosteenError, MangosteenErrorCode, MangosteenResult, PendingElicitationItem, SteerMode,
    TaskSummary,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::telemetry::ActiveModelCooldown;
use crate::types::{HarnessInfo, HubModelVisibilityConfig, HubTerminalConfig};

pub const LOCAL_NODE_ID: &str = "local";
pub const NODE_PROTOCOL_VERSION: u32 = RUNTIME_PROTOCOL_VERSION;
pub const NODE_TOKEN_PREFIX: &str = "mgsn_";

pub static NODE_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,31}$").expect("valid NODE_ID_RE"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedProjectRef {
    pub node_id: String,
    pub local_project_id: String,
    pub is_remote: bool,
}

pub fn is_valid_remote_node_id(value: &str) -> bool {
    value != LOCAL_NODE_ID && NODE_ID_RE.is_match(value)
}

pub fn format_scoped_project_id(node_id: &str, local_project_id: &str) -> String {
    if node_id.is_empty() || node_id == LOCAL_NODE_ID {
        return local_project_id.to_string();
    }
    format!("{node_id}::{local_project_id}")
}

pub fn parse_scoped_project_id(scoped_id: &str) -> ScopedProjectRef {
    let Some(idx) = scoped_id.find("::") else {
        return ScopedProjectRef {
            node_id: LOCAL_NODE_ID.to_string(),
            local_project_id: scoped_id.to_string(),
            is_remote: false,
        };
    };
    if idx == 0 {
        return ScopedProjectRef {
            node_id: LOCAL_NODE_ID.to_string(),
            local_project_id: scoped_id.to_string(),
            is_remote: false,
        };
    }
    let node_id = &scoped_id[..idx];
    let local_project_id = &scoped_id[idx + 2..];
    if local_project_id.is_empty() || node_id == LOCAL_NODE_ID {
        return ScopedProjectRef {
            node_id: LOCAL_NODE_ID.to_string(),
            local_project_id: scoped_id.to_string(),
            is_remote: false,
        };
    }
    ScopedProjectRef {
        node_id: node_id.to_string(),
        local_project_id: local_project_id.to_string(),
        is_remote: true,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeProjectSnapshot {
    pub id: String,
    pub name: String,
    pub root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    pub initialized: bool,
    pub is_git_repo: bool,
    #[serde(default)]
    pub open_count: u64,
    #[serde(default)]
    pub attention_count: u64,
    #[serde(default)]
    pub running_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_tasks: Option<Vec<TaskSummary>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeLiveRunStatus {
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeLiveRunCapabilities {
    pub steer_mode: SteerMode,
    pub token_streaming: bool,
    pub native_resume: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeLiveRunSnapshot {
    pub id: String,
    pub task_id: String,
    pub root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub action: String,
    pub harness: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_fallback: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub status: NodeLiveRunStatus,
    pub started_at: i64,
    #[serde(default)]
    pub ended_at: Option<i64>,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<NodeLiveRunCapabilities>,
    #[serde(default)]
    pub waiting_elicitation_count: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeRuntimeSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    #[serde(default)]
    pub projects: Vec<NodeProjectSnapshot>,
    #[serde(default)]
    pub harnesses: Vec<HarnessInfo>,
    #[serde(default)]
    pub active_runs: Vec<NodeLiveRunSnapshot>,
    #[serde(default)]
    pub pending_elicitations: Vec<PendingElicitationItem>,
    #[serde(default)]
    pub active_cooldowns: Vec<ActiveModelCooldown>,
    #[serde(default)]
    pub pool_cooldowns: BTreeMap<String, i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_visibility: Option<HubModelVisibilityConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<HubTerminalConfig>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeSummary {
    pub id: String,
    pub name: String,
    pub is_local: bool,
    pub online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duplicate_runtime_warning: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    pub last_seen_at: Option<i64>,
    pub connected_at: Option<i64>,
    pub project_count: usize,
    #[serde(default)]
    pub harnesses: Vec<HarnessInfo>,
    #[serde(default)]
    pub active_cooldowns: Vec<ActiveModelCooldown>,
    #[serde(default)]
    pub pool_cooldowns: BTreeMap<String, i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_visibility: Option<HubModelVisibilityConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<HubTerminalConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeExportStatus {
    pub enabled: bool,
    pub connected: bool,
    pub node_id: Option<String>,
    pub hub_url: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCachedProject {
    pub id: String,
    pub name: String,
    pub root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    pub initialized: bool,
    pub is_git_repo: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredNodeMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredNodeRecord {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_meta: Option<StoredNodeMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_projects: Option<Vec<StoredCachedProject>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeRegistryFile {
    pub schema_version: u32,
    pub nodes: Vec<StoredNodeRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeClientConfig {
    pub schema_version: u32,
    pub hub_url: String,
    pub node_id: String,
    pub token: String,
    pub updated_at: i64,
}

/// Tunnel frames sent from an execution node to the Primary Hub over `/ws/node`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NodeToHubFrame {
    #[serde(rename_all = "camelCase")]
    Hello {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        protocol_version: Option<u32>,
        node_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        runtime_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        capabilities: Option<Vec<String>>,
        version: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        commit: Option<String>,
        platform: String,
        arch: String,
        hostname: String,
        snapshot: NodeRuntimeSnapshot,
    },
    #[serde(rename_all = "camelCase")]
    Snapshot { snapshot: NodeRuntimeSnapshot },
    #[serde(rename_all = "camelCase")]
    Event { event: Value },
    #[serde(rename_all = "camelCase")]
    Pong { at: i64 },
    #[serde(rename_all = "camelCase")]
    HttpResHead {
        req_id: String,
        status: u16,
        headers: Vec<(String, String)>,
    },
    #[serde(rename_all = "camelCase")]
    HttpResChunk { req_id: String, data_base64: String },
    #[serde(rename_all = "camelCase")]
    HttpResEnd {
        req_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    StreamOpened {
        stream_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        protocol: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    StreamData {
        stream_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data_base64: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    StreamClose {
        stream_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

/// Discriminated `stream_open` payload (`kind: "terminal"` vs `kind: "preview_ws"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StreamOpenPayload {
    #[serde(rename_all = "camelCase")]
    Terminal {
        term_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cursor: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    PreviewWs {
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task_id: Option<String>,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        protocols: Option<Vec<String>>,
    },
}

/// Tunnel frames sent from the Primary Hub to an execution node over `/ws/node`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToNodeFrame {
    #[serde(rename_all = "camelCase")]
    HelloAck {
        protocol_version: u32,
        hub_version: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hub_runtime_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        capabilities: Option<Vec<String>>,
        node_id: String,
        node_name: String,
        heartbeat_ms: u64,
    },
    #[serde(rename_all = "camelCase")]
    Ping { at: i64 },
    #[serde(rename_all = "camelCase")]
    HttpReq {
        req_id: String,
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        has_body: bool,
        /// Trusted locality propagated from the Primary Hub (absent => false / fail-closed).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        is_local: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    PreviewHttpReq {
        req_id: String,
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task_id: Option<String>,
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        has_body: bool,
    },
    #[serde(rename_all = "camelCase")]
    HttpReqChunk { req_id: String, data_base64: String },
    #[serde(rename_all = "camelCase")]
    HttpReqEnd { req_id: String },
    #[serde(rename_all = "camelCase")]
    HttpReqAbort { req_id: String },
    #[serde(rename_all = "camelCase")]
    StreamOpen {
        stream_id: String,
        #[serde(flatten)]
        payload: StreamOpenPayload,
    },
    #[serde(rename_all = "camelCase")]
    StreamData {
        stream_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data_base64: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    StreamClose {
        stream_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

/// Streaming or buffered HTTP body carried across the tunnel.
#[derive(Debug)]
pub enum TunnelHttpBody {
    Empty,
    Bytes(Vec<u8>),
    Stream(mpsc::Receiver<MangosteenResult<Vec<u8>>>),
}

impl TunnelHttpBody {
    pub fn empty() -> Self {
        Self::Empty
    }

    pub fn from_bytes(bytes: impl Into<Vec<u8>>) -> Self {
        let vec = bytes.into();
        if vec.is_empty() {
            Self::Empty
        } else {
            Self::Bytes(vec)
        }
    }

    pub fn from_stream(rx: mpsc::Receiver<MangosteenResult<Vec<u8>>>) -> Self {
        Self::Stream(rx)
    }

    pub fn is_empty(&self) -> bool {
        match self {
            Self::Empty => true,
            Self::Bytes(b) => b.is_empty(),
            Self::Stream(_) => false,
        }
    }

    pub async fn collect_bytes(self) -> MangosteenResult<Vec<u8>> {
        match self {
            Self::Empty => Ok(Vec::new()),
            Self::Bytes(b) => Ok(b),
            Self::Stream(mut rx) => {
                let mut out = Vec::new();
                while let Some(chunk) = rx.recv().await {
                    out.extend_from_slice(&chunk?);
                }
                Ok(out)
            }
        }
    }

    pub async fn collect_text(self) -> MangosteenResult<String> {
        let bytes = self.collect_bytes().await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
}

/// Framework-agnostic HTTP request proxied over a node tunnel.
#[derive(Debug)]
pub struct TunnelHttpRequest {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: TunnelHttpBody,
}

impl TunnelHttpRequest {
    pub fn new(method: impl Into<String>, path: impl Into<String>) -> Self {
        Self {
            method: method.into(),
            path: path.into(),
            headers: Vec::new(),
            body: TunnelHttpBody::Empty,
        }
    }

    pub fn with_headers(mut self, headers: Vec<(String, String)>) -> Self {
        self.headers = headers;
        self
    }

    pub fn with_header(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((key.into(), value.into()));
        self
    }

    pub fn with_body(mut self, body: TunnelHttpBody) -> Self {
        self.body = body;
        self
    }

    pub fn with_bytes_body(mut self, bytes: impl Into<Vec<u8>>) -> Self {
        self.body = TunnelHttpBody::from_bytes(bytes);
        self
    }

    pub fn get_header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Framework-agnostic HTTP response returned over a node tunnel.
#[derive(Debug)]
pub struct TunnelHttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: TunnelHttpBody,
}

impl TunnelHttpResponse {
    pub fn empty(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: TunnelHttpBody::Empty,
        }
    }

    pub fn from_bytes(
        status: u16,
        headers: Vec<(String, String)>,
        bytes: impl Into<Vec<u8>>,
    ) -> Self {
        Self {
            status,
            headers,
            body: TunnelHttpBody::from_bytes(bytes),
        }
    }

    pub fn from_text(status: u16, text: impl Into<String>) -> Self {
        Self {
            status,
            headers: vec![(
                "content-type".to_string(),
                "text/plain; charset=utf-8".to_string(),
            )],
            body: TunnelHttpBody::from_bytes(text.into().into_bytes()),
        }
    }

    pub fn from_json<T: Serialize>(status: u16, value: &T) -> Self {
        let bytes = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
        Self {
            status,
            headers: vec![(
                "content-type".to_string(),
                "application/json; charset=utf-8".to_string(),
            )],
            body: TunnelHttpBody::from_bytes(bytes),
        }
    }

    pub fn from_stream(
        status: u16,
        headers: Vec<(String, String)>,
        rx: mpsc::Receiver<MangosteenResult<Vec<u8>>>,
    ) -> Self {
        Self {
            status,
            headers,
            body: TunnelHttpBody::Stream(rx),
        }
    }

    pub fn is_ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn get_header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub fn get_all_headers(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
            .collect()
    }

    pub async fn bytes(self) -> MangosteenResult<Vec<u8>> {
        self.body.collect_bytes().await
    }

    pub async fn text(self) -> MangosteenResult<String> {
        self.body.collect_text().await
    }

    pub async fn json<T: serde::de::DeserializeOwned>(self) -> MangosteenResult<T> {
        let bytes = self.body.collect_bytes().await?;
        serde_json::from_slice(&bytes).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("解析隧道 JSON 响应失败: {err}"),
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn wire_frames_round_trip_exact_camel_case() {
        let open_term = HubToNodeFrame::StreamOpen {
            stream_id: "s1".to_string(),
            payload: StreamOpenPayload::Terminal {
                term_id: "term-1".to_string(),
                cursor: Some(42),
            },
        };
        let v = serde_json::to_value(&open_term).unwrap();
        assert_eq!(
            v,
            json!({
                "type": "stream_open",
                "streamId": "s1",
                "kind": "terminal",
                "termId": "term-1",
                "cursor": 42,
            })
        );
        let decoded: HubToNodeFrame = serde_json::from_value(v).unwrap();
        assert_eq!(decoded, open_term);

        let open_ws = HubToNodeFrame::StreamOpen {
            stream_id: "s2".to_string(),
            payload: StreamOpenPayload::PreviewWs {
                port: 5173,
                task_id: Some("task-1".to_string()),
                path: "/__vite_hmr".to_string(),
                protocols: Some(vec!["vite-hmr".to_string()]),
            },
        };
        let v = serde_json::to_value(&open_ws).unwrap();
        assert_eq!(
            v,
            json!({
                "type": "stream_open",
                "streamId": "s2",
                "kind": "preview_ws",
                "port": 5173,
                "taskId": "task-1",
                "path": "/__vite_hmr",
                "protocols": ["vite-hmr"],
            })
        );
        let decoded: HubToNodeFrame = serde_json::from_value(v).unwrap();
        assert_eq!(decoded, open_ws);

        let chunk = NodeToHubFrame::HttpResChunk {
            req_id: "r1".to_string(),
            data_base64: "aGVsbG8=".to_string(),
        };
        let v = serde_json::to_value(&chunk).unwrap();
        assert_eq!(
            v,
            json!({
                "type": "http_res_chunk",
                "reqId": "r1",
                "dataBase64": "aGVsbG8=",
            })
        );
        let decoded: NodeToHubFrame = serde_json::from_value(v).unwrap();
        assert_eq!(decoded, chunk);
    }
}
