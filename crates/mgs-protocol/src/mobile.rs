//! Mobile V1 wire framing, Noise transport JSON envelopes, RPC contracts, pairing, and iOS parity models.
//!
//! Mirrors `src/server/mobile/mobile_router.ts`, `src/server/mobile/mobile_channel.ts`,
//! `src/core/mobile_auth.ts`, `src/core/inbox_triage.ts`, and `apps/ios/Packages/MangosteenProtocol`.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use url::{Url, form_urlencoded};

use crate::errors::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use crate::git::TaskDiffStats;
use crate::runs::{DriverCapabilities, ElicitationMode, PendingElicitationItem};
use crate::shared::{AttachmentMeta, default_schema_v1};
use crate::task::TaskDerivedStatus;

pub const MOBILE_PROTOCOL_VERSION: u32 = 1;

/// 1-byte outer wire frame discriminators shared identically with TS `mobile_channel.ts`
/// and Swift `MangosteenTransport`.
pub const MOBILE_WIRE_PAIR_HS: u8 = 0x10;
pub const MOBILE_WIRE_SESSION_HS: u8 = 0x11;
pub const MOBILE_WIRE_TRANSPORT: u8 = 0x20;
pub const MOBILE_WIRE_CONTROL_ERR: u8 = 0x7F;

/// Individual encrypted JSON chunk ceiling safely below Noise's 65,519-byte plaintext cap.
pub const MAX_ENCRYPTED_JSON_BYTES: usize = 48 * 1024;
pub const MAX_CHUNKED_REQ_BYTES: usize = 16 * 1024 * 1024;

pub const MOBILE_IDENTITY_FILENAME: &str = "mobile_identity.json";
pub const MOBILE_CLIENTS_FILENAME: &str = "mobile_clients.json";
pub const MOBILE_CONFIG_FILENAME: &str = "mobile_config.json";
pub const MOBILE_LOCK_FILENAME: &str = "mobile.lock";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum MobileWireTag {
    PairHandshake = MOBILE_WIRE_PAIR_HS,
    SessionHandshake = MOBILE_WIRE_SESSION_HS,
    Transport = MOBILE_WIRE_TRANSPORT,
    ControlError = MOBILE_WIRE_CONTROL_ERR,
}

impl MobileWireTag {
    pub const fn from_u8(tag: u8) -> Option<Self> {
        match tag {
            MOBILE_WIRE_PAIR_HS => Some(Self::PairHandshake),
            MOBILE_WIRE_SESSION_HS => Some(Self::SessionHandshake),
            MOBILE_WIRE_TRANSPORT => Some(Self::Transport),
            MOBILE_WIRE_CONTROL_ERR => Some(Self::ControlError),
            _ => None,
        }
    }

    pub const fn as_u8(self) -> u8 {
        self as u8
    }
}

/// Canonical three-part isolation key `(runtimeId, projectId, taskId)`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeTaskKey {
    pub runtime_id: String,
    pub project_id: String,
    pub task_id: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MobileProjectScope {
    #[default]
    All,
    Allowlist,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileClientPolicy {
    #[serde(default)]
    pub project_scope: MobileProjectScope,
    #[serde(default)]
    pub allowed_project_ids: Vec<String>,
    /// Allows creating tasks, sending turns, stop/queue/steer, plan/check/review/consult/handoff.
    #[serde(default = "default_true")]
    pub can_chat: bool,
    /// Allows responding to live elicitations & high-risk confirmations.
    #[serde(default = "default_true")]
    pub can_elicit: bool,
    /// Allows Git delivery actions (PR create/sync, Squash merge, branch commit/push).
    #[serde(default)]
    pub can_deliver: bool,
    /// Interactive remote shell is strictly disabled in Mobile V1.
    #[serde(default)]
    pub can_terminal: bool,
}

impl Default for MobileClientPolicy {
    fn default() -> Self {
        Self {
            project_scope: MobileProjectScope::All,
            allowed_project_ids: Vec::new(),
            can_chat: true,
            can_elicit: true,
            can_deliver: false,
            can_terminal: false,
        }
    }
}

const fn default_true() -> bool {
    true
}

/// Mobile route preference matching Swift `RoutePreference` (`"automatic" | "lanOnly"`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RoutePreference {
    #[default]
    Automatic,
    LanOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileIdentityFile {
    #[serde(default = "default_schema_v1")]
    pub schema_version: u32,
    pub public_key_b64: String,
    pub private_key_b64: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileClientRecord {
    pub id: String,
    pub name: String,
    pub public_key_b64: String,
    pub fingerprint: String,
    pub policy: MobileClientPolicy,
    pub created_at: i64,
    #[serde(default)]
    pub last_seen_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileClientsFile {
    #[serde(default = "default_schema_v1")]
    pub schema_version: u32,
    #[serde(default)]
    pub clients: Vec<MobileClientRecord>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileBarkCategories {
    #[serde(default = "default_true")]
    pub approval: bool,
    #[serde(default = "default_true")]
    pub failure: bool,
    #[serde(default)]
    pub finished: bool,
}

impl Default for MobileBarkCategories {
    fn default() -> Self {
        Self {
            approval: true,
            failure: true,
            finished: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileBarkConfig {
    pub enabled: bool,
    pub server_url: String,
    pub device_key: String,
    /// Optional 32-byte Base64URL AES-256-GCM key shared with Bark client.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encryption_key_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub categories: Option<MobileBarkCategories>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileConfigFile {
    #[serde(default = "default_schema_v1")]
    pub schema_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bark: Option<MobileBarkConfig>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PairingInviteStatus {
    WaitingScan,
    PendingApproval,
    Approved,
    Rejected,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingInvitePublicView {
    pub invite_id: String,
    pub uri: String,
    pub status: PairingInviteStatus,
    pub created_at: i64,
    pub expires_at: i64,
    pub default_policy: MobileClientPolicy,
    #[serde(default)]
    pub sas_code: Option<String>,
    #[serde(default)]
    pub client_name: Option<String>,
    #[serde(default)]
    pub client_fingerprint: Option<String>,
    #[serde(default)]
    pub approved_client_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MobilePermissionKind {
    Read,
    Chat,
    Elicit,
    Deliver,
    Terminal,
    Admin,
}

/// Mobile V1 RPC request envelope matching `MobileRpcRequest` in `src/server/mobile/mobile_router.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRpcRequest {
    pub req_id: String,
    pub method: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<Value>,
}

/// Mobile V1 RPC response envelope matching `MobileRpcResponse` in `src/server/mobile/mobile_router.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRpcResponse {
    pub req_id: String,
    pub status: u16,
    pub body: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replayed: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamResyncReason {
    RuntimeRestarted,
    WindowExceeded,
}

/// Plaintext JSON payload carried inside `0x20` (`MOBILE_WIRE_TRANSPORT`) Noise frames.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MobileTransportMessage {
    #[serde(rename_all = "camelCase")]
    Ping {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ts: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    Pong {
        ts: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        echo_ts: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    RpcReq {
        req_id: String,
        method: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        idempotency_key: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        body: Option<Value>,
    },
    #[serde(rename_all = "camelCase")]
    RpcRes {
        req_id: String,
        status: u16,
        body: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        replayed: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    RpcReqChunk {
        req_id: String,
        index: u32,
        total: u32,
        data_b64: String,
    },
    #[serde(rename_all = "camelCase")]
    RpcResChunk {
        req_id: String,
        index: u32,
        total: u32,
        data_b64: String,
    },
    #[serde(rename_all = "camelCase")]
    StreamResume {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        instance_nonce: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        since_seq: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    StreamResync {
        reason: StreamResyncReason,
        instance_nonce: String,
        current_seq: u64,
    },
    #[serde(rename_all = "camelCase")]
    StreamEvent {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seq: Option<u64>,
        instance_nonce: String,
        event: Value,
    },
    #[serde(rename_all = "camelCase")]
    StreamCaughtUp {
        instance_nonce: String,
        current_seq: u64,
    },
    #[serde(rename_all = "camelCase")]
    PairWaiting {
        invite_id: String,
        sas_code: String,
        #[serde(default)]
        default_policy: Option<MobileClientPolicy>,
    },
    #[serde(rename_all = "camelCase")]
    PairApproved {
        client_id: String,
        runtime_id: String,
        host_name: String,
        policy: MobileClientPolicy,
    },
    #[serde(rename_all = "camelCase")]
    PairRejected { reason: String },
    #[serde(rename_all = "camelCase")]
    AuthRevoked { reason: String },
}

/// Unencrypted control error frame body sent under wire tag `0x7F` (`MOBILE_WIRE_CONTROL_ERR`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileControlError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileClientInfo {
    pub id: String,
    pub name: String,
    pub policy: MobileClientPolicy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileTaskSummary {
    pub id: String,
    pub title: String,
    #[serde(default = "default_open_status")]
    pub status: String,
    pub derived_status: TaskDerivedStatus,
    pub is_running: bool,
    #[serde(default)]
    pub waiting_elicitation_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_stats: Option<TaskDiffStats>,
    pub updated_at: i64,
}

fn default_open_status() -> String {
    "open".to_owned()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileProjectSummary {
    pub id: String,
    pub name: String,
    pub open_count: u64,
    pub attention_count: u64,
    pub running_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_tasks: Option<Vec<MobileTaskSummary>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneralWorkspaceSummary {
    pub id: String,
    pub name: String,
    pub open_count: u64,
    pub attention_count: u64,
    pub running_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_tasks: Option<Vec<MobileTaskSummary>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileInboxItem {
    pub project_id: String,
    pub project_name: String,
    pub is_general: bool,
    pub task: MobileTaskSummary,
    pub derived_status: TaskDerivedStatus,
    pub is_running: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileInboxSnapshot {
    #[serde(default)]
    pub attention: Vec<MobileInboxItem>,
    #[serde(default)]
    pub running: Vec<MobileInboxItem>,
    pub attention_count: u64,
    pub running_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessModelOption {
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_efforts: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<HarnessModelOption>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRunSnapshot {
    pub id: String,
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub action: String,
    pub harness: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_model: Option<String>,
    pub status: String,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<DriverCapabilities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_elicitation_count: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelinePhaseInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxPreviewInfo {
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Response payload for `GET /v1/snapshot`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSnapshotResponse {
    pub protocol_version: u32,
    pub runtime_id: String,
    pub instance_nonce: String,
    pub current_seq: u64,
    pub host_name: String,
    pub client: MobileClientInfo,
    #[serde(default)]
    pub general_workspace: Option<GeneralWorkspaceSummary>,
    #[serde(default)]
    pub projects: Vec<MobileProjectSummary>,
    pub inbox: MobileInboxSnapshot,
    #[serde(default)]
    pub harnesses: Vec<HarnessInfo>,
    #[serde(default)]
    pub active_runs: Vec<LiveRunSnapshot>,
    #[serde(default)]
    pub pending_elicitations: Vec<PendingElicitationItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_cooldowns: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pool_cooldowns: Option<BTreeMap<String, Value>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileNotificationPrefsResponse {
    pub bark_configured: bool,
    pub bark_encrypted: bool,
    pub categories: MobileBarkCategories,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdempotencyLookupResponse {
    pub found: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentlyResolvedElicitation {
    pub elicitation_id: String,
    pub run_id: String,
    pub task_id: String,
    pub message: String,
    pub action: String,
    pub source: String,
    pub resolved_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_by: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ElicitationStatusKind {
    Pending,
    Resolved,
    NotFound,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationStatusResponse {
    pub status: ElicitationStatusKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<PendingElicitationItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved: Option<RecentlyResolvedElicitation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadFileInput {
    pub name: String,
    pub data_b64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadAttachmentsRequest {
    pub files: Vec<UploadFileInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadAttachmentsResponse {
    pub attachments: Vec<AttachmentMeta>,
}

/// Cross-device unified inbox entry preserving strict `(runtimeId, projectId, taskId)` isolation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnifiedInboxEntry {
    pub key: RuntimeTaskKey,
    pub runtime_name: String,
    pub project_name: String,
    pub task: MobileTaskSummary,
    pub derived_status: TaskDerivedStatus,
    pub is_running: bool,
    pub is_runtime_online: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MergedCrossDeviceInbox {
    pub attention: Vec<UnifiedInboxEntry>,
    pub running: Vec<UnifiedInboxEntry>,
    pub online_badge_count: usize,
}

/// Merges snapshots from multiple independent Runtimes deterministically, matching
/// `mergeCrossDeviceInbox` in iOS `MangosteenProtocol/Models.swift` and `src/core/inbox_triage.ts`.
pub fn merge_cross_device_inbox(entries: &[UnifiedInboxEntry]) -> MergedCrossDeviceInbox {
    let mut seen = HashSet::new();
    let mut attention = Vec::new();
    let mut running = Vec::new();

    for entry in entries {
        if entry.task.status != "open" || !seen.insert(entry.key.clone()) {
            continue;
        }
        if entry.derived_status.requires_attention() {
            attention.push(entry.clone());
        } else if entry.is_running || entry.derived_status == TaskDerivedStatus::Running {
            running.push(entry.clone());
        }
    }

    let cmp = |lhs: &UnifiedInboxEntry, rhs: &UnifiedInboxEntry| {
        lhs.derived_status
            .attention_priority()
            .cmp(&rhs.derived_status.attention_priority())
            .then_with(|| rhs.task.updated_at.cmp(&lhs.task.updated_at))
            .then_with(|| lhs.key.cmp(&rhs.key))
    };

    attention.sort_by(cmp);
    running.sort_by(cmp);
    let online_badge_count = attention.iter().filter(|e| e.is_runtime_online).count();

    MergedCrossDeviceInbox {
        attention,
        running,
        online_badge_count,
    }
}

/// Parsed `mangosteen://pair#...` QR pairing URI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPairingUri {
    pub version: u32,
    pub runtime_id: String,
    pub runtime_public_key: [u8; 32],
    pub runtime_public_key_b64: String,
    pub invite_id: String,
    pub relay_url: Option<String>,
    pub lan_address: Option<String>,
}

/// Builds a short-lived pairing URI using the URL fragment (`#...`), matching `buildPairingUri`.
pub fn build_pairing_uri(
    runtime_id: &str,
    runtime_public_key_b64: &str,
    invite_id: &str,
    relay_url: Option<&str>,
    lan_address: Option<&str>,
) -> String {
    let mut serializer = form_urlencoded::Serializer::new(String::new());
    serializer.append_pair("v", "1");
    serializer.append_pair("rid", runtime_id);
    serializer.append_pair("rpk", runtime_public_key_b64);
    serializer.append_pair("inv", invite_id);
    if let Some(relay) = relay_url
        && !relay.is_empty()
    {
        serializer.append_pair("relay", relay);
    }
    if let Some(lan) = lan_address
        && !lan.is_empty()
    {
        serializer.append_pair("lan", lan);
    }
    format!("mangosteen://pair#{}", serializer.finish())
}

fn decode_base64url(input: &str) -> Option<Vec<u8>> {
    let trimmed = input.trim_end_matches('=');
    let bytes = trimmed.as_bytes();
    if bytes.len() % 4 == 1 {
        return None;
    }
    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'-' => Some(62),
            b'_' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    let (chunks, rem) = bytes.as_chunks::<4>();
    for chunk in chunks {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        let c = val(chunk[2])?;
        let d = val(chunk[3])?;
        out.push((a << 2) | (b >> 4));
        out.push((b << 4) | (c >> 2));
        out.push((c << 6) | d);
    }
    match rem.len() {
        0 => {}
        2 => {
            let a = val(rem[0])?;
            let b = val(rem[1])?;
            out.push((a << 2) | (b >> 4));
        }
        3 => {
            let a = val(rem[0])?;
            let b = val(rem[1])?;
            let c = val(rem[2])?;
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
        }
        _ => return None,
    }
    Some(out)
}

/// Parses and validates a `mangosteen://pair#...` pairing URI, matching `parsePairingUri`
/// in `src/core/mobile_auth.ts` and `ParsedPairingURI.parse` in Swift.
pub fn parse_pairing_uri(raw: &str) -> MangosteenResult<ParsedPairingUri> {
    let url = Url::parse(raw.trim())
        .map_err(|_| MangosteenError::new(MangosteenErrorCode::InvalidInput, "配对链接格式无效"))?;
    if url.scheme() != "mangosteen" || url.host_str() != Some("pair") {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "不是有效的 Mangosteen 配对链接（需以 mangosteen://pair# 开头）",
        ));
    }
    let fragment = url.fragment().unwrap_or("");
    if fragment.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "配对链接缺少参数片段",
        ));
    }

    let mut params = BTreeMap::<String, String>::new();
    for (k, v) in form_urlencoded::parse(fragment.as_bytes()) {
        params.insert(k.into_owned(), v.into_owned());
    }

    if params.get("v").map(String::as_str) != Some("1") {
        let found = params.get("v").map(String::as_str).unwrap_or("missing");
        return Err(MangosteenError::new(
            MangosteenErrorCode::ProtocolMismatch,
            format!("不支持的配对协议版本: {found}"),
        ));
    }

    let runtime_id = params
        .get("rid")
        .map(|s| s.trim().to_owned())
        .unwrap_or_default();
    let rpk = params
        .get("rpk")
        .map(|s| s.trim().to_owned())
        .unwrap_or_default();
    let invite_id = params
        .get("inv")
        .map(|s| s.trim().to_owned())
        .unwrap_or_default();
    if runtime_id.is_empty() || rpk.is_empty() || invite_id.is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "配对链接缺少必要字段（rid / rpk / inv）",
        ));
    }

    let decoded = decode_base64url(&rpk).ok_or_else(|| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "配对链接中的设备公钥编码无效",
        )
    })?;
    let runtime_public_key: [u8; 32] = decoded.try_into().map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "配对链接中的设备公钥长度无效",
        )
    })?;

    let relay_url = params
        .get("relay")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let lan_address = params
        .get("lan")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    Ok(ParsedPairingUri {
        version: 1,
        runtime_id,
        runtime_public_key,
        runtime_public_key_b64: rpk,
        invite_id,
        relay_url,
        lan_address,
    })
}

/// Deep links supported by the mobile client (`mangosteen://pair#...`, `mangosteen://open?...`,
/// `mangosteen://compose?...`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MobileDeepLink {
    Pair(ParsedPairingUri),
    OpenTask {
        runtime_id: String,
        project_id: Option<String>,
        task_id: String,
        elicitation_id: Option<String>,
        kind: Option<String>,
    },
    ComposeDraft {
        text: String,
        project_id: Option<String>,
        runtime_id: Option<String>,
    },
}

impl MobileDeepLink {
    pub fn parse(raw: &str) -> Option<Self> {
        let url = Url::parse(raw.trim()).ok()?;
        if url.scheme() != "mangosteen" {
            return None;
        }
        match url.host_str()? {
            "pair" => parse_pairing_uri(raw).ok().map(Self::Pair),
            "open" => {
                let mut params = BTreeMap::<String, String>::new();
                for (k, v) in url.query_pairs() {
                    params.insert(k.into_owned(), v.into_owned());
                }
                let runtime_id = params.get("rid").filter(|s| !s.is_empty())?.clone();
                let task_id = params.get("tid").filter(|s| !s.is_empty())?.clone();
                Some(Self::OpenTask {
                    runtime_id,
                    project_id: params.get("pid").filter(|s| !s.is_empty()).cloned(),
                    task_id,
                    elicitation_id: params.get("eid").filter(|s| !s.is_empty()).cloned(),
                    kind: params.get("kind").filter(|s| !s.is_empty()).cloned(),
                })
            }
            "compose" => {
                let mut params = BTreeMap::<String, String>::new();
                for (k, v) in url.query_pairs() {
                    params.insert(k.into_owned(), v.into_owned());
                }
                Some(Self::ComposeDraft {
                    text: params.get("text").cloned().unwrap_or_default(),
                    project_id: params.get("pid").filter(|s| !s.is_empty()).cloned(),
                    runtime_id: params.get("rid").filter(|s| !s.is_empty()).cloned(),
                })
            }
            _ => None,
        }
    }
}

const FORBIDDEN_MOBILE_PREFIXES: &[&str] = &[
    "/v1/hub/acp-agents",
    "/v1/hub/mcp",
    "/v1/hub/nodes",
    "/v1/hub/restart",
    "/v1/hub/upgrade",
    "/v1/fs/",
    "/api/hub/acp-agents",
    "/api/hub/mcp",
    "/api/hub/nodes",
    "/api/hub/restart",
    "/api/hub/upgrade",
    "/api/fs/",
];

/// Returns `true` when `pathname` targets a local admin, terminal, or multi-hop node surface
/// forbidden to mobile clients, matching `isForbiddenMobilePath` in `mobile_router.ts`.
pub fn is_forbidden_mobile_path(pathname: &str) -> bool {
    if FORBIDDEN_MOBILE_PREFIXES
        .iter()
        .any(|prefix| pathname == *prefix || pathname.starts_with(prefix))
    {
        return true;
    }
    if pathname == "/ws/terminal" || pathname.split('/').any(|seg| seg == "terminals") {
        return true;
    }
    if pathname.starts_with("/v1/nodes/") || pathname.starts_with("/api/nodes/") {
        return true;
    }
    false
}

/// Checks whether a paired mobile client is allowed to access `project_id`.
pub fn is_project_allowed_for_mobile_client(client: &MobileClientRecord, project_id: &str) -> bool {
    match client.policy.project_scope {
        MobileProjectScope::All => true,
        MobileProjectScope::Allowlist => client
            .policy
            .allowed_project_ids
            .iter()
            .any(|id| id == project_id),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ElicitationRiskLevel {
    Standard,
    HighRisk,
}

const HIGH_RISK_KEYWORDS: &[&str] = &[
    "rm ",
    "delete",
    "drop ",
    "force",
    "push",
    "reset --hard",
    "network",
    "联网",
    "密码",
    "密钥",
    "token",
    "secret",
    "oauth",
    "授权",
    "删除",
    "批准",
    "执行",
];

/// Distinguishes high-risk confirmation prompts from standard structured decision forms,
/// matching `ElicitationHelper.classifyRisk` in iOS `MangosteenProtocol`.
pub fn classify_elicitation_risk(item: &PendingElicitationItem) -> ElicitationRiskLevel {
    if item.mode == Some(ElicitationMode::Url) {
        return ElicitationRiskLevel::HighRisk;
    }
    if item.fields.is_empty() {
        return ElicitationRiskLevel::HighRisk;
    }
    if item.fields.iter().any(|f| f.secret == Some(true)) {
        return ElicitationRiskLevel::HighRisk;
    }
    let lower = item.message.to_lowercase();
    if HIGH_RISK_KEYWORDS.iter().any(|kw| lower.contains(kw)) {
        return ElicitationRiskLevel::HighRisk;
    }
    ElicitationRiskLevel::Standard
}
