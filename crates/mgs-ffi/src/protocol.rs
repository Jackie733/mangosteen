//! UniFFI bindings for core `mgs-protocol` constants, mobile deep links, forbidden path
//! enforcement, elicitation risk classification, and cross-device unified inbox merging.

use mgs_crypto::noise::{
    MANGOSTEEN_NOISE_PROLOGUE, NOISE_DHLEN, NOISE_HASHLEN, NOISE_MAX_MESSAGE_BYTES,
    NOISE_MAX_PLAINTEXT_BYTES, NOISE_PROTOCOL_IK, NOISE_PROTOCOL_XX, NOISE_TAGLEN,
};
use mgs_protocol::{
    AgentAction, ElicitationField, ElicitationFieldKind, ElicitationMode, ElicitationRiskLevel,
    HUB_PROTOCOL_VERSION, MAX_CHUNKED_REQ_BYTES, MAX_ENCRYPTED_JSON_BYTES, MOBILE_PROTOCOL_VERSION,
    MOBILE_WIRE_CONTROL_ERR, MOBILE_WIRE_PAIR_HS, MOBILE_WIRE_SESSION_HS, MOBILE_WIRE_TRANSPORT,
    MobileDeepLink, MobileTaskSummary, MobileWireTag, PendingElicitationItem, RuntimeTaskKey,
    SCHEMA_VERSION, TaskDerivedStatus, TaskDiffStats, UnifiedInboxEntry,
    classify_elicitation_risk as proto_classify_elicitation_risk,
    is_forbidden_mobile_path as proto_is_forbidden_mobile_path,
    merge_cross_device_inbox as proto_merge_cross_device_inbox,
};

use crate::auth::FfiParsedPairingUri;
use crate::error::FfiError;

/// Canonical wire, schema, and Noise constants shared across Rust, TypeScript, and iOS Swift.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiProtocolConstants {
    pub hub_protocol_version: u32,
    pub mobile_protocol_version: u32,
    pub schema_version: u32,
    pub wire_tag_pair_handshake: u8,
    pub wire_tag_session_handshake: u8,
    pub wire_tag_transport: u8,
    pub wire_tag_control_error: u8,
    pub noise_protocol_xx: String,
    pub noise_protocol_ik: String,
    pub noise_prologue: Vec<u8>,
    pub noise_dh_len: u32,
    pub noise_hash_len: u32,
    pub noise_tag_len: u32,
    pub noise_max_message_bytes: u32,
    pub noise_max_plaintext_bytes: u32,
    pub max_encrypted_json_bytes: u32,
    pub max_chunked_req_bytes: u32,
}

/// 1-byte outer mobile wire frame discriminators (`0x10`, `0x11`, `0x20`, `0x7F`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiMobileWireTag {
    PairHandshake,
    SessionHandshake,
    Transport,
    ControlError,
}

impl From<MobileWireTag> for FfiMobileWireTag {
    fn from(tag: MobileWireTag) -> Self {
        match tag {
            MobileWireTag::PairHandshake => Self::PairHandshake,
            MobileWireTag::SessionHandshake => Self::SessionHandshake,
            MobileWireTag::Transport => Self::Transport,
            MobileWireTag::ControlError => Self::ControlError,
        }
    }
}

impl From<FfiMobileWireTag> for MobileWireTag {
    fn from(tag: FfiMobileWireTag) -> Self {
        match tag {
            FfiMobileWireTag::PairHandshake => Self::PairHandshake,
            FfiMobileWireTag::SessionHandshake => Self::SessionHandshake,
            FfiMobileWireTag::Transport => Self::Transport,
            FfiMobileWireTag::ControlError => Self::ControlError,
        }
    }
}

/// Parsed mobile deep link (`mangosteen://pair#...`, `mangosteen://open?...`,
/// `mangosteen://compose?...`).
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum FfiMobileDeepLink {
    Pair {
        pairing: FfiParsedPairingUri,
    },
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

impl From<MobileDeepLink> for FfiMobileDeepLink {
    fn from(link: MobileDeepLink) -> Self {
        match link {
            MobileDeepLink::Pair(pairing) => Self::Pair {
                pairing: pairing.into(),
            },
            MobileDeepLink::OpenTask {
                runtime_id,
                project_id,
                task_id,
                elicitation_id,
                kind,
            } => Self::OpenTask {
                runtime_id,
                project_id,
                task_id,
                elicitation_id,
                kind,
            },
            MobileDeepLink::ComposeDraft {
                text,
                project_id,
                runtime_id,
            } => Self::ComposeDraft {
                text,
                project_id,
                runtime_id,
            },
        }
    }
}

/// Elicitation presentation mode (`form` vs external `url`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiElicitationMode {
    Form,
    Url,
}

impl From<FfiElicitationMode> for ElicitationMode {
    fn from(mode: FfiElicitationMode) -> Self {
        match mode {
            FfiElicitationMode::Form => Self::Form,
            FfiElicitationMode::Url => Self::Url,
        }
    }
}

/// Risk classification distinguishing standard decision forms from high-risk confirmations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiElicitationRiskLevel {
    Standard,
    HighRisk,
}

impl From<ElicitationRiskLevel> for FfiElicitationRiskLevel {
    fn from(level: ElicitationRiskLevel) -> Self {
        match level {
            ElicitationRiskLevel::Standard => Self::Standard,
            ElicitationRiskLevel::HighRisk => Self::HighRisk,
        }
    }
}

/// Lightweight elicitation metadata used to classify risk without serializing full JSON payloads.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiElicitationRiskInput {
    pub mode: Option<FfiElicitationMode>,
    pub message: String,
    pub field_count: u32,
    pub has_secret_field: bool,
}

/// Canonical three-part isolation key `(runtimeId, projectId, taskId)`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, uniffi::Record)]
pub struct FfiRuntimeTaskKey {
    pub runtime_id: String,
    pub project_id: String,
    pub task_id: String,
}

impl From<FfiRuntimeTaskKey> for RuntimeTaskKey {
    fn from(key: FfiRuntimeTaskKey) -> Self {
        Self {
            runtime_id: key.runtime_id,
            project_id: key.project_id,
            task_id: key.task_id,
        }
    }
}

impl From<RuntimeTaskKey> for FfiRuntimeTaskKey {
    fn from(key: RuntimeTaskKey) -> Self {
        Self {
            runtime_id: key.runtime_id,
            project_id: key.project_id,
            task_id: key.task_id,
        }
    }
}

/// Derived task attention/execution status used for cross-device inbox triage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, uniffi::Enum)]
pub enum FfiTaskDerivedStatus {
    NeedsAttention,
    ChecksFailed,
    ReviewConcern,
    ReadyToDeliver,
    Running,
    Idle,
    Closed,
}

impl From<FfiTaskDerivedStatus> for TaskDerivedStatus {
    fn from(status: FfiTaskDerivedStatus) -> Self {
        match status {
            FfiTaskDerivedStatus::NeedsAttention => Self::NeedsAttention,
            FfiTaskDerivedStatus::ChecksFailed => Self::ChecksFailed,
            FfiTaskDerivedStatus::ReviewConcern => Self::ReviewConcern,
            FfiTaskDerivedStatus::ReadyToDeliver => Self::ReadyToDeliver,
            FfiTaskDerivedStatus::Running => Self::Running,
            FfiTaskDerivedStatus::Idle => Self::Idle,
            FfiTaskDerivedStatus::Closed => Self::Closed,
        }
    }
}

impl From<TaskDerivedStatus> for FfiTaskDerivedStatus {
    fn from(status: TaskDerivedStatus) -> Self {
        match status {
            TaskDerivedStatus::NeedsAttention => Self::NeedsAttention,
            TaskDerivedStatus::ChecksFailed => Self::ChecksFailed,
            TaskDerivedStatus::ReviewConcern => Self::ReviewConcern,
            TaskDerivedStatus::ReadyToDeliver => Self::ReadyToDeliver,
            TaskDerivedStatus::Running => Self::Running,
            TaskDerivedStatus::Idle => Self::Idle,
            TaskDerivedStatus::Closed => Self::Closed,
        }
    }
}

/// Compact diff stats attached to a mobile task summary.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiTaskDiffStats {
    pub additions: u64,
    pub deletions: u64,
    pub files_changed: u64,
}

impl From<FfiTaskDiffStats> for TaskDiffStats {
    fn from(stats: FfiTaskDiffStats) -> Self {
        Self {
            additions: stats.additions,
            deletions: stats.deletions,
            files_changed: stats.files_changed,
        }
    }
}

impl From<TaskDiffStats> for FfiTaskDiffStats {
    fn from(stats: TaskDiffStats) -> Self {
        Self {
            additions: stats.additions,
            deletions: stats.deletions,
            files_changed: stats.files_changed,
        }
    }
}

/// Compact mobile task summary used inside unified inbox entries.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiMobileTaskSummary {
    pub id: String,
    pub title: String,
    pub status: String,
    pub derived_status: FfiTaskDerivedStatus,
    pub is_running: bool,
    pub waiting_elicitation_count: u64,
    pub branch: Option<String>,
    pub attention_reason: Option<String>,
    pub diff_stats: Option<FfiTaskDiffStats>,
    pub updated_at: i64,
}

impl From<FfiMobileTaskSummary> for MobileTaskSummary {
    fn from(summary: FfiMobileTaskSummary) -> Self {
        Self {
            id: summary.id,
            title: summary.title,
            status: summary.status,
            derived_status: summary.derived_status.into(),
            is_running: summary.is_running,
            waiting_elicitation_count: summary.waiting_elicitation_count,
            branch: summary.branch,
            attention_reason: summary.attention_reason,
            diff_stats: summary.diff_stats.map(Into::into),
            updated_at: summary.updated_at,
        }
    }
}

impl From<MobileTaskSummary> for FfiMobileTaskSummary {
    fn from(summary: MobileTaskSummary) -> Self {
        Self {
            id: summary.id,
            title: summary.title,
            status: summary.status,
            derived_status: summary.derived_status.into(),
            is_running: summary.is_running,
            waiting_elicitation_count: summary.waiting_elicitation_count,
            branch: summary.branch,
            attention_reason: summary.attention_reason,
            diff_stats: summary.diff_stats.map(Into::into),
            updated_at: summary.updated_at,
        }
    }
}

/// Cross-device unified inbox entry preserving strict `(runtimeId, projectId, taskId)` isolation.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiUnifiedInboxEntry {
    pub key: FfiRuntimeTaskKey,
    pub runtime_name: String,
    pub project_name: String,
    pub task: FfiMobileTaskSummary,
    pub derived_status: FfiTaskDerivedStatus,
    pub is_running: bool,
    pub is_runtime_online: bool,
}

impl From<FfiUnifiedInboxEntry> for UnifiedInboxEntry {
    fn from(entry: FfiUnifiedInboxEntry) -> Self {
        Self {
            key: entry.key.into(),
            runtime_name: entry.runtime_name,
            project_name: entry.project_name,
            task: entry.task.into(),
            derived_status: entry.derived_status.into(),
            is_running: entry.is_running,
            is_runtime_online: entry.is_runtime_online,
        }
    }
}

impl From<UnifiedInboxEntry> for FfiUnifiedInboxEntry {
    fn from(entry: UnifiedInboxEntry) -> Self {
        Self {
            key: entry.key.into(),
            runtime_name: entry.runtime_name,
            project_name: entry.project_name,
            task: entry.task.into(),
            derived_status: entry.derived_status.into(),
            is_running: entry.is_running,
            is_runtime_online: entry.is_runtime_online,
        }
    }
}

/// Deterministic merged result across multiple independent Runtimes.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiMergedCrossDeviceInbox {
    pub attention: Vec<FfiUnifiedInboxEntry>,
    pub running: Vec<FfiUnifiedInboxEntry>,
    pub online_badge_count: u64,
}

/// Returns the canonical Hub wire protocol version (`HUB_PROTOCOL_VERSION`).
#[uniffi::export]
pub fn hub_protocol_version() -> u32 {
    HUB_PROTOCOL_VERSION
}

/// Returns the canonical Mobile V1 protocol version (`MOBILE_PROTOCOL_VERSION`).
#[uniffi::export]
pub fn mobile_protocol_version() -> u32 {
    MOBILE_PROTOCOL_VERSION
}

/// Returns all shared Mangosteen protocol, wire-tag, and Noise framing constants.
#[uniffi::export]
pub fn protocol_constants() -> FfiProtocolConstants {
    FfiProtocolConstants {
        hub_protocol_version: HUB_PROTOCOL_VERSION,
        mobile_protocol_version: MOBILE_PROTOCOL_VERSION,
        schema_version: SCHEMA_VERSION,
        wire_tag_pair_handshake: MOBILE_WIRE_PAIR_HS,
        wire_tag_session_handshake: MOBILE_WIRE_SESSION_HS,
        wire_tag_transport: MOBILE_WIRE_TRANSPORT,
        wire_tag_control_error: MOBILE_WIRE_CONTROL_ERR,
        noise_protocol_xx: NOISE_PROTOCOL_XX.to_owned(),
        noise_protocol_ik: NOISE_PROTOCOL_IK.to_owned(),
        noise_prologue: MANGOSTEEN_NOISE_PROLOGUE.to_vec(),
        noise_dh_len: NOISE_DHLEN as u32,
        noise_hash_len: NOISE_HASHLEN as u32,
        noise_tag_len: NOISE_TAGLEN as u32,
        noise_max_message_bytes: NOISE_MAX_MESSAGE_BYTES as u32,
        noise_max_plaintext_bytes: NOISE_MAX_PLAINTEXT_BYTES as u32,
        max_encrypted_json_bytes: MAX_ENCRYPTED_JSON_BYTES as u32,
        max_chunked_req_bytes: MAX_CHUNKED_REQ_BYTES as u32,
    }
}

/// Decodes a 1-byte outer mobile wire frame tag into `FfiMobileWireTag`.
#[uniffi::export]
pub fn mobile_wire_tag_from_byte(tag: u8) -> Option<FfiMobileWireTag> {
    MobileWireTag::from_u8(tag).map(Into::into)
}

/// Encodes an `FfiMobileWireTag` back to its canonical wire byte (`0x10`/`0x11`/`0x20`/`0x7F`).
#[uniffi::export]
pub fn mobile_wire_tag_to_byte(tag: FfiMobileWireTag) -> u8 {
    MobileWireTag::from(tag).as_u8()
}

/// Parses a `mangosteen://` mobile deep link (`pair`, `open`, or `compose`).
#[uniffi::export]
pub fn parse_mobile_deep_link(raw: String) -> Option<FfiMobileDeepLink> {
    MobileDeepLink::parse(&raw).map(Into::into)
}

/// Distinguishes high-risk confirmation prompts from standard structured decision forms,
/// delegating directly to `mgs_protocol::classify_elicitation_risk`.
#[uniffi::export]
pub fn classify_elicitation_risk(input: FfiElicitationRiskInput) -> FfiElicitationRiskLevel {
    let field_count = usize::try_from(input.field_count).unwrap_or(0);
    let mut fields = Vec::with_capacity(field_count.min(1));
    if field_count > 0 {
        fields.push(ElicitationField {
            key: "field_0".to_owned(),
            kind: ElicitationFieldKind::Text,
            header: None,
            title: "field".to_owned(),
            description: None,
            required: false,
            options: None,
            default_value: None,
            custom_field_key: None,
            custom_placeholder: None,
            custom_replaces_selection: None,
            secret: Some(input.has_secret_field),
            format: None,
            min_length: None,
            max_length: None,
            min_items: None,
            max_items: None,
            minimum: None,
            maximum: None,
            integer: None,
        });
    }
    let item = PendingElicitationItem {
        elicitation_id: String::new(),
        run_id: String::new(),
        root: String::new(),
        project_id: None,
        task_id: String::new(),
        action: AgentAction::Turn,
        harness: String::new(),
        tool_call_id: None,
        mode: input.mode.map(Into::into),
        source: None,
        url: None,
        server_name: None,
        message: input.message,
        fields,
        requested_at: 0,
    };
    proto_classify_elicitation_risk(&item).into()
}

/// Classifies elicitation risk directly from a wire-format `PendingElicitationItem` JSON string.
#[uniffi::export]
pub fn classify_elicitation_risk_json(
    pending_elicitation_json: String,
) -> Result<FfiElicitationRiskLevel, FfiError> {
    let item: PendingElicitationItem =
        serde_json::from_str(&pending_elicitation_json).map_err(|err| FfiError::InvalidInput {
            message: format!("invalid PendingElicitationItem JSON: {err}"),
        })?;
    Ok(proto_classify_elicitation_risk(&item).into())
}

/// Returns `true` when `pathname` targets a local admin, terminal, or multi-hop node surface
/// forbidden to mobile clients.
#[uniffi::export]
pub fn is_forbidden_mobile_path(pathname: String) -> bool {
    proto_is_forbidden_mobile_path(&pathname)
}

/// Merges snapshots from multiple independent Runtimes deterministically by
/// `(runtimeId, projectId, taskId)` priority and excludes offline caches from badge count.
#[uniffi::export]
pub fn merge_cross_device_inbox(entries: Vec<FfiUnifiedInboxEntry>) -> FfiMergedCrossDeviceInbox {
    let proto_entries: Vec<UnifiedInboxEntry> = entries.into_iter().map(Into::into).collect();
    let merged = proto_merge_cross_device_inbox(&proto_entries);
    FfiMergedCrossDeviceInbox {
        attention: merged.attention.into_iter().map(Into::into).collect(),
        running: merged.running.into_iter().map(Into::into).collect(),
        online_badge_count: merged.online_badge_count as u64,
    }
}

/// Returns the deterministic attention sort priority (`0` = highest attention, `6` = closed).
#[uniffi::export]
pub fn task_derived_status_attention_priority(status: FfiTaskDerivedStatus) -> u8 {
    TaskDerivedStatus::from(status).attention_priority()
}

/// Returns `true` if a task in `status` belongs in the mobile Attention section.
#[uniffi::export]
pub fn task_derived_status_requires_attention(status: FfiTaskDerivedStatus) -> bool {
    TaskDerivedStatus::from(status).requires_attention()
}
