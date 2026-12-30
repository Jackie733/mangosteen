//! Versioned, capability-gated `/v1` Mobile RPC router running exclusively inside
//! Noise-authenticated mobile sessions.
//!
//! Mirrors `src/server/mobile/mobile_router.ts` with 100% parity:
//! - Fail-closed `is_local: false` delegation to `HubApiHandler`
//! - Per-device project allowlist enforcement
//! - Mandatory `Idempotency-Key` on mutating endpoints
//! - Strict exclusion of admin, node-proxy, and interactive terminal surfaces

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};

use axum::http::{HeaderMap, HeaderValue, Method, header::CONTENT_TYPE};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use mgs_core::attachments::{StageUploadInput, stage_upload_in_hub};
use mgs_core::engine::{InspectTaskWorktreeOptions, inspect_task_worktree};
use mgs_core::idempotency::{
    IdempotencyBeginResult, IdempotencyStore, hash_idempotency_request, validate_idempotency_key,
};
use mgs_crypto::error::CryptoError;
use mgs_crypto::mobile_auth::{
    MobileBarkCategories, MobileBarkCategoriesPatch, MobileBarkConfigInput, MobileClientRecord,
    MobileConfigPatch, MobilePermissionKind, PatchField, assert_mobile_client_authorized,
    is_project_allowed_for_mobile_client, read_mobile_config, write_mobile_config,
};
use mgs_hub::elicitation_broker::ElicitationLookupResult;
use mgs_hub::executor::HubExecutor;
use mgs_hub::registry::read_hub_config_in_hub;
use mgs_protocol::{
    ElicitationResponsePayload, GENERAL_WORKSPACE_ID, MAX_ATTACHMENT_TOTAL_BYTES, MangosteenError,
    MangosteenErrorCode, MangosteenResult,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

use crate::event_bus::RuntimeEventBus;
use crate::hub_api::{HubApiHandler, build_inbox_from_values};
use crate::project_api::shared::ProjectApiRequestContext;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRpcRequest {
    pub req_id: String,
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub body: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRpcResponse {
    pub req_id: String,
    pub status: u16,
    pub body: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replayed: Option<bool>,
}

pub type ResolveLocalProjectRootFn = Arc<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>;

pub struct MobileRouterDeps {
    pub runtime_id: String,
    pub instance_nonce: String,
    pub hub_dir: PathBuf,
    pub executor: HubExecutor,
    pub event_bus: RuntimeEventBus,
    pub idempotency_store: Arc<std::sync::Mutex<IdempotencyStore>>,
    pub hub_api: HubApiHandler,
    pub resolve_local_project_root: ResolveLocalProjectRootFn,
}

const FORBIDDEN_PREFIXES: &[&str] = &[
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

static TERMINALS_SEG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/terminals(?:/|$)").expect("valid terminals regex"));
static IDEMP_LOOKUP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/v1/idempotency/([A-Za-z0-9._:-]{8,128})$").expect("valid idemp lookup regex")
});
static ELICIT_STATUS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/v1/elicitations/([A-Za-z0-9._-]+)$").expect("valid elicit status regex")
});
static ELICIT_RESPOND_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/v1/runs/([A-Za-z0-9._-]+)/elicitations/([A-Za-z0-9._-]+)$")
        .expect("valid elicit respond regex")
});
static PROJ_SCOPE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^/v1/projects/([^/]+)(/.*)$").expect("valid proj scope regex"));
static TASK_SUB_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/tasks/(task-[a-z0-9]{6,24})(?:/(.*))?$").expect("valid task sub regex")
});
static CHECK_LOG_SUB_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^checks/[A-Za-z0-9._-]+/log$").expect("valid check log sub regex")
});
static RUN_ASSET_SUB_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^runs/[A-Za-z0-9._-]+/(log|trace|context)$").expect("valid run asset sub regex")
});
static ATT_SUB_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^attachments/[A-Za-z0-9._-]+$").expect("valid att sub regex"));
static QUEUE_STEER_SUB_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^queue/[A-Za-z0-9._-]+/steer$").expect("valid queue steer regex")
});
static QUEUE_ITEM_SUB_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^queue/[A-Za-z0-9._-]+$").expect("valid queue item regex"));

pub fn is_forbidden_mobile_path(pathname: &str) -> bool {
    if FORBIDDEN_PREFIXES
        .iter()
        .any(|prefix| pathname == *prefix || pathname.starts_with(prefix))
    {
        return true;
    }
    if TERMINALS_SEG_RE.is_match(pathname) || pathname == "/ws/terminal" {
        return true;
    }
    if pathname.starts_with("/v1/nodes/") || pathname.starts_with("/api/nodes/") {
        return true;
    }
    false
}

pub fn crypto_error_to_mangosteen(err: CryptoError) -> MangosteenError {
    let code = match err.code() {
        "invalid_input" => MangosteenErrorCode::InvalidInput,
        "forbidden" => MangosteenErrorCode::Forbidden,
        "payload_too_large" => MangosteenErrorCode::PayloadTooLarge,
        "invalid_transition" => MangosteenErrorCode::InvalidTransition,
        "corrupt_record" => MangosteenErrorCode::CorruptRecord,
        "capability_unsupported" => MangosteenErrorCode::CapabilityUnsupported,
        "not_found" => MangosteenErrorCode::NotFound,
        "conflict" => MangosteenErrorCode::Conflict,
        "protocol_mismatch" => MangosteenErrorCode::ProtocolMismatch,
        "lock_timeout" => MangosteenErrorCode::LockTimeout,
        "symlink_not_allowed" => MangosteenErrorCode::SymlinkNotAllowed,
        "invalid_path" => MangosteenErrorCode::InvalidPath,
        _ => MangosteenErrorCode::ExecutionFailed,
    };
    let mut out = MangosteenError::new(code, err.to_string());
    if let Some(reason) = err.reason() {
        out = out.with_detail("reason", Value::String(reason.to_string()));
    }
    out
}

fn system_hostname() -> String {
    #[cfg(unix)]
    {
        if let Ok(h) = std::fs::read_to_string("/etc/hostname") {
            let trimmed = h.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Mangosteen".to_string())
}

fn percent_decode(raw: &str) -> String {
    url::form_urlencoded::parse(format!("v={raw}").as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_else(|| raw.to_string())
}

#[derive(Clone)]
pub struct MobileV1Router {
    deps: Arc<MobileRouterDeps>,
}

impl MobileV1Router {
    pub fn new(deps: MobileRouterDeps) -> Self {
        Self {
            deps: Arc::new(deps),
        }
    }

    pub async fn dispatch(
        &self,
        client: &MobileClientRecord,
        req: MobileRpcRequest,
    ) -> MobileRpcResponse {
        let req_id = req.req_id.clone();
        match self.dispatch_inner(client, &req).await {
            Ok(res) => res,
            Err(err) => MobileRpcResponse {
                req_id,
                status: err.http_status(),
                body: json!({ "error": err }),
                replayed: None,
            },
        }
    }

    async fn delegate_local_api(
        &self,
        method_str: &str,
        internal_path_with_query: &str,
        body: Option<&Value>,
    ) -> MangosteenResult<(u16, Value)> {
        let method = Method::from_bytes(method_str.as_bytes()).map_err(|_| {
            MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("无效 HTTP 方法: {method_str}"),
            )
        })?;
        let url =
            Url::parse(&format!("http://127.0.0.1{internal_path_with_query}")).map_err(|_| {
                MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    format!("无效路径: {internal_path_with_query}"),
                )
            })?;
        let mut headers = HeaderMap::new();
        let raw_body = if let Some(b) = body
            && method != Method::GET
            && method != Method::HEAD
        {
            headers.insert(
                CONTENT_TYPE,
                HeaderValue::from_static("application/json; charset=utf-8"),
            );
            serde_json::to_vec(b).unwrap_or_default()
        } else {
            Vec::new()
        };

        let res = self
            .deps
            .hub_api
            .handle(
                &method,
                &url,
                &headers,
                &raw_body,
                ProjectApiRequestContext { is_local: false },
            )
            .await?;

        let status = res.status().as_u16();
        let ct = res
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let bytes = axum::body::to_bytes(res.into_body(), 32 * 1024 * 1024)
            .await
            .unwrap_or_default();
        let parsed_body = if ct.contains("application/json") {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        } else {
            json!({
                "contentType": if ct.is_empty() { "application/octet-stream" } else { ct.as_str() },
                "dataB64": BASE64_STANDARD.encode(&bytes),
            })
        };
        Ok((status, parsed_body))
    }

    async fn execute_with_idempotency<F, Fut>(
        &self,
        client: &MobileClientRecord,
        req: &MobileRpcRequest,
        executor_fn: F,
    ) -> MangosteenResult<MobileRpcResponse>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = MangosteenResult<(u16, Value)>>,
    {
        let key = validate_idempotency_key(req.idempotency_key.as_deref())?;
        let request_hash = hash_idempotency_request(&req.method, &req.path, req.body.as_ref());
        let gate = {
            let mut store = self
                .deps
                .idempotency_store
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            store.begin(&client.id, &key, &request_hash)?
        };
        match gate {
            IdempotencyBeginResult::Replay { status, body, .. } => {
                return Ok(MobileRpcResponse {
                    req_id: req.req_id.clone(),
                    status,
                    body: body.unwrap_or(Value::Null),
                    replayed: Some(true),
                });
            }
            IdempotencyBeginResult::InProgress => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    "相同 Idempotency-Key 的请求正在执行中，请稍候查询状态",
                )
                .with_detail("reason", json!("idempotency_in_progress")));
            }
            IdempotencyBeginResult::PayloadMismatch => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::Conflict,
                    "相同 Idempotency-Key 不能用于不同请求参数",
                )
                .with_detail("reason", json!("idempotency_payload_mismatch")));
            }
            IdempotencyBeginResult::Acquired => {}
        }

        match executor_fn().await {
            Ok((status, body)) => {
                let mut store = self
                    .deps
                    .idempotency_store
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if (400..500).contains(&status) && status != 409 {
                    let _ = store.abort(&client.id, &key);
                } else {
                    let _ = store.complete(&client.id, &key, status, Some(body.clone()));
                }
                Ok(MobileRpcResponse {
                    req_id: req.req_id.clone(),
                    status,
                    body,
                    replayed: None,
                })
            }
            Err(err) => {
                let status = err.http_status();
                let mut store = self
                    .deps
                    .idempotency_store
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if (400..500).contains(&status) && status != 409 {
                    let _ = store.abort(&client.id, &key);
                } else {
                    let _ = store.complete(&client.id, &key, status, Some(json!({ "error": err })));
                }
                Err(err)
            }
        }
    }

    async fn dispatch_inner(
        &self,
        client: &MobileClientRecord,
        req: &MobileRpcRequest,
    ) -> MangosteenResult<MobileRpcResponse> {
        let method = req.method.to_ascii_uppercase();
        let parsed_url = Url::parse(&format!("http://127.0.0.1{}", req.path)).map_err(|_| {
            MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                format!("无效移动端路径: {}", req.path),
            )
        })?;
        let pathname = parsed_url.path();

        if is_forbidden_mobile_path(pathname) {
            let perm = if pathname.contains("terminal") {
                MobilePermissionKind::Terminal
            } else {
                MobilePermissionKind::Admin
            };
            assert_mobile_client_authorized(client, perm, None)
                .map_err(crypto_error_to_mangosteen)?;
        }

        // 1. Mobile Snapshot
        if method == "GET" && pathname == "/v1/snapshot" {
            assert_mobile_client_authorized(client, MobilePermissionKind::Read, None)
                .map_err(crypto_error_to_mangosteen)?;
            let (status, state) = self
                .delegate_local_api("GET", "/api/hub/state?scope=local", None)
                .await?;
            if status != 200 || !state.is_object() {
                return Ok(MobileRpcResponse {
                    req_id: req.req_id.clone(),
                    status,
                    body: state,
                    replayed: None,
                });
            }
            let all_projects = state
                .get("projects")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let allowed_projects: Vec<Value> = all_projects
                .into_iter()
                .filter(|p| {
                    p.get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| is_project_allowed_for_mobile_client(client, id))
                })
                .collect();
            let mut allowed_set: HashSet<String> = allowed_projects
                .iter()
                .filter_map(|p| p.get("id").and_then(Value::as_str).map(ToString::to_string))
                .collect();
            let include_general =
                is_project_allowed_for_mobile_client(client, GENERAL_WORKSPACE_ID);
            if include_general {
                allowed_set.insert(GENERAL_WORKSPACE_ID.to_string());
            }

            let general_workspace = if include_general {
                state
                    .get("generalWorkspace")
                    .cloned()
                    .unwrap_or(Value::Null)
            } else {
                Value::Null
            };
            let active_runs: Vec<Value> = state
                .get("activeRuns")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|r| {
                    r.get("projectId")
                        .and_then(Value::as_str)
                        .is_some_and(|pid| allowed_set.contains(pid))
                })
                .collect();
            let pending_elicitations: Vec<Value> = state
                .get("pendingElicitations")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|e| {
                    e.get("projectId")
                        .and_then(Value::as_str)
                        .is_some_and(|pid| allowed_set.contains(pid))
                })
                .collect();

            let gw_opt = if general_workspace.is_null() {
                None
            } else {
                Some(&general_workspace)
            };
            let inbox = build_inbox_from_values(
                gw_opt,
                &allowed_projects,
                &active_runs,
                &pending_elicitations,
            );

            return Ok(MobileRpcResponse {
                req_id: req.req_id.clone(),
                status: 200,
                body: json!({
                    "protocolVersion": 1,
                    "runtimeId": self.deps.runtime_id,
                    "instanceNonce": self.deps.instance_nonce,
                    "currentSeq": self.deps.event_bus.current_seq(),
                    "hostName": system_hostname(),
                    "client": {
                        "id": client.id,
                        "name": client.name,
                        "policy": client.policy,
                    },
                    "generalWorkspace": general_workspace,
                    "projects": allowed_projects,
                    "inbox": inbox,
                    "harnesses": state.get("harnesses").cloned().unwrap_or_else(|| json!([])),
                    "activeRuns": active_runs,
                    "pendingElicitations": pending_elicitations,
                    "activeCooldowns": state.get("activeCooldowns").cloned().unwrap_or_else(|| json!([])),
                    "poolCooldowns": state.get("poolCooldowns").cloned().unwrap_or_else(|| json!({})),
                }),
                replayed: None,
            });
        }

        // 2. Idempotency Receipt Lookup
        if method == "GET"
            && let Some(caps) = IDEMP_LOOKUP_RE.captures(pathname)
        {
            assert_mobile_client_authorized(client, MobilePermissionKind::Read, None)
                .map_err(crypto_error_to_mangosteen)?;
            let key = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let receipt = {
                let mut store = self
                    .deps
                    .idempotency_store
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                store.lookup(&client.id, key)?
            };
            let body = match receipt {
                Some(r) => json!({
                    "found": true,
                    "state": r.state,
                    "status": r.status,
                    "body": r.body,
                    "createdAt": r.created_at,
                    "completedAt": r.completed_at,
                }),
                None => json!({ "found": false }),
            };
            return Ok(MobileRpcResponse {
                req_id: req.req_id.clone(),
                status: 200,
                body,
                replayed: None,
            });
        }

        // 2.5 Notification Preferences
        if pathname == "/v1/notifications/preferences" {
            assert_mobile_client_authorized(client, MobilePermissionKind::Read, None)
                .map_err(crypto_error_to_mangosteen)?;
            if method == "GET" {
                let cfg =
                    read_mobile_config(&self.deps.hub_dir).map_err(crypto_error_to_mangosteen)?;
                let categories = cfg
                    .bark
                    .as_ref()
                    .and_then(|b| b.categories.clone())
                    .unwrap_or_default();
                return Ok(MobileRpcResponse {
                    req_id: req.req_id.clone(),
                    status: 200,
                    body: json!({
                        "barkConfigured": cfg.bark.as_ref().is_some_and(|b| b.enabled),
                        "barkEncrypted": cfg.bark.as_ref().and_then(|b| b.encryption_key_b64.as_ref()).is_some(),
                        "categories": categories,
                    }),
                    replayed: None,
                });
            }
            if method == "PUT" {
                let cfg =
                    read_mobile_config(&self.deps.hub_dir).map_err(crypto_error_to_mangosteen)?;
                let Some(bark_cfg) = cfg.bark else {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::InvalidTransition,
                        "电脑端尚未配置 Bark 推送服务，请先运行 mgs mobile bark set",
                    ));
                };
                let body_obj = req.body.as_ref().and_then(Value::as_object);
                let prev = bark_cfg.categories.clone().unwrap_or_default();
                let next_cats = MobileBarkCategories {
                    approval: body_obj
                        .and_then(|o| o.get("approval"))
                        .and_then(Value::as_bool)
                        .unwrap_or(prev.approval),
                    failure: body_obj
                        .and_then(|o| o.get("failure"))
                        .and_then(Value::as_bool)
                        .unwrap_or(prev.failure),
                    finished: body_obj
                        .and_then(|o| o.get("finished"))
                        .and_then(Value::as_bool)
                        .unwrap_or(prev.finished),
                };
                write_mobile_config(
                    MobileConfigPatch {
                        bark: PatchField::Set(MobileBarkConfigInput {
                            enabled: Some(bark_cfg.enabled),
                            server_url: bark_cfg.server_url,
                            device_key: bark_cfg.device_key,
                            encryption_key_b64: bark_cfg.encryption_key_b64.clone(),
                            categories: Some(MobileBarkCategoriesPatch {
                                approval: Some(next_cats.approval),
                                failure: Some(next_cats.failure),
                                finished: Some(next_cats.finished),
                            }),
                        }),
                        ..Default::default()
                    },
                    &self.deps.hub_dir,
                )
                .map_err(crypto_error_to_mangosteen)?;
                return Ok(MobileRpcResponse {
                    req_id: req.req_id.clone(),
                    status: 200,
                    body: json!({
                        "barkConfigured": bark_cfg.enabled,
                        "barkEncrypted": bark_cfg.encryption_key_b64.is_some(),
                        "categories": next_cats,
                    }),
                    replayed: None,
                });
            }
        }

        // 2.6 Staged Attachment Upload over Noise E2EE JSON
        if method == "POST" && pathname == "/v1/uploads" {
            assert_mobile_client_authorized(client, MobilePermissionKind::Chat, None)
                .map_err(crypto_error_to_mangosteen)?;
            let raw_files = req
                .body
                .as_ref()
                .and_then(|b| b.get("files"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if raw_files.is_empty() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::InvalidInput,
                    "请选择至少一个附件文件",
                ));
            }
            let mut total_bytes = 0usize;
            let mut inputs = Vec::with_capacity(raw_files.len());
            for item in raw_files {
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("attachment.bin")
                    .to_string();
                let data_b64 = item.get("dataB64").and_then(Value::as_str).unwrap_or("");
                let bytes = BASE64_STANDARD.decode(data_b64).unwrap_or_default();
                total_bytes += bytes.len();
                if total_bytes > MAX_ATTACHMENT_TOTAL_BYTES {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::PayloadTooLarge,
                        format!(
                            "附件总大小超过 {} MB 上限",
                            MAX_ATTACHMENT_TOTAL_BYTES / (1024 * 1024)
                        ),
                    ));
                }
                inputs.push(StageUploadInput { name, bytes });
            }
            let attachments = stage_upload_in_hub(&self.deps.hub_dir, &inputs)?;
            return Ok(MobileRpcResponse {
                req_id: req.req_id.clone(),
                status: 201,
                body: json!({ "attachments": attachments }),
                replayed: None,
            });
        }

        // 3. Elicitation Status Lookup
        if method == "GET"
            && let Some(caps) = ELICIT_STATUS_RE.captures(pathname)
        {
            assert_mobile_client_authorized(client, MobilePermissionKind::Read, None)
                .map_err(crypto_error_to_mangosteen)?;
            let eid = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let lookup = self.deps.executor.get_elicitation_status(eid);
            match lookup {
                ElicitationLookupResult::NotFound => {
                    return Ok(MobileRpcResponse {
                        req_id: req.req_id.clone(),
                        status: 200,
                        body: json!({ "status": "not_found" }),
                        replayed: None,
                    });
                }
                ElicitationLookupResult::Pending(item) => {
                    let cfg = read_hub_config_in_hub(&self.deps.hub_dir);
                    let pid = cfg
                        .projects
                        .iter()
                        .find(|p| p.root == item.root)
                        .map(|p| p.id.clone())
                        .unwrap_or_else(|| GENERAL_WORKSPACE_ID.to_string());
                    if !is_project_allowed_for_mobile_client(client, &pid) {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::Forbidden,
                            "当前移动设备未被授权查看该交互请求",
                        ));
                    }
                    return Ok(MobileRpcResponse {
                        req_id: req.req_id.clone(),
                        status: 200,
                        body: json!({ "status": "pending", "projectId": pid, "item": item }),
                        replayed: None,
                    });
                }
                ElicitationLookupResult::Resolved(resolved) => {
                    let cfg = read_hub_config_in_hub(&self.deps.hub_dir);
                    let pid = cfg
                        .projects
                        .iter()
                        .find(|p| p.root == resolved.root)
                        .map(|p| p.id.clone())
                        .unwrap_or_else(|| GENERAL_WORKSPACE_ID.to_string());
                    if !is_project_allowed_for_mobile_client(client, &pid) {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::Forbidden,
                            "当前移动设备未被授权查看该交互请求",
                        ));
                    }
                    return Ok(MobileRpcResponse {
                        req_id: req.req_id.clone(),
                        status: 200,
                        body: json!({ "status": "resolved", "projectId": pid, "resolved": resolved }),
                        replayed: None,
                    });
                }
            }
        }

        // 4. Resolve Live Elicitation
        if method == "POST"
            && let Some(caps) = ELICIT_RESPOND_RE.captures(pathname)
        {
            let run_id = caps.get(1).map(|m| m.as_str()).unwrap_or("").to_string();
            let elicitation_id = caps.get(2).map(|m| m.as_str()).unwrap_or("").to_string();
            let lookup = self.deps.executor.get_elicitation_status(&elicitation_id);
            let root = match &lookup {
                ElicitationLookupResult::Pending(item) => Some(item.root.as_str()),
                ElicitationLookupResult::Resolved(res) => Some(res.root.as_str()),
                ElicitationLookupResult::NotFound => None,
            };
            let cfg = read_hub_config_in_hub(&self.deps.hub_dir);
            let pid = root.map(|r| {
                cfg.projects
                    .iter()
                    .find(|p| p.root == r)
                    .map(|p| p.id.clone())
                    .unwrap_or_else(|| GENERAL_WORKSPACE_ID.to_string())
            });
            assert_mobile_client_authorized(client, MobilePermissionKind::Elicit, pid.as_deref())
                .map_err(crypto_error_to_mangosteen)?;

            let client_id = client.id.clone();
            let raw_payload = req.body.clone().unwrap_or_else(|| json!({}));
            return self
                .execute_with_idempotency(client, req, move || async move {
                    let action_str = raw_payload
                        .get("action")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if action_str != "accept" && action_str != "decline" && action_str != "cancel" {
                        return Err(MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            format!("无效的提问响应动作: {action_str}"),
                        ));
                    }
                    let payload: ElicitationResponsePayload = serde_json::from_value(raw_payload)
                        .map_err(|e| {
                        MangosteenError::new(
                            MangosteenErrorCode::InvalidInput,
                            format!("无效的提问响应体: {e}"),
                        )
                    })?;
                    let resolved = self.deps.executor.resolve_elicitation(
                        &run_id,
                        &elicitation_id,
                        payload,
                        Some(format!("mobile:{client_id}")),
                    )?;
                    Ok((200, serde_json::to_value(resolved).unwrap_or(Value::Null)))
                })
                .await;
        }

        // 5. Project-Scoped Routes: /v1/projects/:projectId/...
        if let Some(caps) = PROJ_SCOPE_RE.captures(pathname) {
            let project_id = percent_decode(caps.get(1).map(|m| m.as_str()).unwrap_or(""));
            let sub_path = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            if project_id.contains("::") {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CapabilityUnsupported,
                    "移动端接口仅访问当前设备的本机项目，不支持二跳代理",
                ));
            }

            let with_project = |api_path: &str| -> String {
                let mut ser = url::form_urlencoded::Serializer::new(String::new());
                for (k, v) in parsed_url.query_pairs() {
                    if k != "project" {
                        ser.append_pair(&k, &v);
                    }
                }
                ser.append_pair("project", &project_id);
                format!("{api_path}?{}", ser.finish())
            };

            if method == "GET" && sub_path == "/tasks" {
                assert_mobile_client_authorized(
                    client,
                    MobilePermissionKind::Read,
                    Some(&project_id),
                )
                .map_err(crypto_error_to_mangosteen)?;
                let (status, body) = self
                    .delegate_local_api("GET", &with_project("/api/tasks"), None)
                    .await?;
                return Ok(MobileRpcResponse {
                    req_id: req.req_id.clone(),
                    status,
                    body,
                    replayed: None,
                });
            }
            if method == "GET" && sub_path == "/branches" {
                assert_mobile_client_authorized(
                    client,
                    MobilePermissionKind::Read,
                    Some(&project_id),
                )
                .map_err(crypto_error_to_mangosteen)?;
                let (status, body) = self
                    .delegate_local_api("GET", &with_project("/api/project/branches"), None)
                    .await?;
                return Ok(MobileRpcResponse {
                    req_id: req.req_id.clone(),
                    status,
                    body,
                    replayed: None,
                });
            }
            if method == "GET" && sub_path == "/overlaps" {
                assert_mobile_client_authorized(
                    client,
                    MobilePermissionKind::Read,
                    Some(&project_id),
                )
                .map_err(crypto_error_to_mangosteen)?;
                let (status, body) = self
                    .delegate_local_api("GET", &with_project("/api/worktrees/overlaps"), None)
                    .await?;
                return Ok(MobileRpcResponse {
                    req_id: req.req_id.clone(),
                    status,
                    body,
                    replayed: None,
                });
            }
            if method == "POST" && sub_path == "/tasks" {
                assert_mobile_client_authorized(
                    client,
                    MobilePermissionKind::Chat,
                    Some(&project_id),
                )
                .map_err(crypto_error_to_mangosteen)?;
                let target = with_project("/api/tasks");
                return self
                    .execute_with_idempotency(client, req, || async {
                        self.delegate_local_api("POST", &target, req.body.as_ref())
                            .await
                    })
                    .await;
            }

            if let Some(t_caps) = TASK_SUB_RE.captures(sub_path) {
                let task_id = t_caps.get(1).map(|m| m.as_str()).unwrap_or("");
                let task_sub = t_caps.get(2).map(|m| m.as_str()).unwrap_or("");
                let api_base = if task_sub.is_empty() {
                    format!("/api/tasks/{task_id}")
                } else {
                    format!("/api/tasks/{task_id}/{task_sub}")
                };

                // Pure reads
                if method == "GET"
                    && (matches!(
                        task_sub,
                        "" | "diff"
                            | "diff/file"
                            | "plan"
                            | "files"
                            | "repo-file"
                            | "scratch-files"
                            | "scratch-files/content"
                            | "preview"
                            | "handoff/preview"
                    ) || CHECK_LOG_SUB_RE.is_match(task_sub)
                        || RUN_ASSET_SUB_RE.is_match(task_sub)
                        || ATT_SUB_RE.is_match(task_sub))
                {
                    assert_mobile_client_authorized(
                        client,
                        MobilePermissionKind::Read,
                        Some(&project_id),
                    )
                    .map_err(crypto_error_to_mangosteen)?;
                    let (status, body) = self
                        .delegate_local_api("GET", &with_project(&api_base), None)
                        .await?;
                    return Ok(MobileRpcResponse {
                        req_id: req.req_id.clone(),
                        status,
                        body,
                        replayed: None,
                    });
                }

                // Delivery routes (require canDeliver + optional expectedCodeTreeHash + idempotency)
                if method == "POST"
                    && matches!(
                        task_sub,
                        "deliver/pr"
                            | "deliver/merge"
                            | "deliver/commit"
                            | "deliver/push"
                            | "deliver/sync-pr"
                    )
                {
                    assert_mobile_client_authorized(
                        client,
                        MobilePermissionKind::Deliver,
                        Some(&project_id),
                    )
                    .map_err(crypto_error_to_mangosteen)?;
                    let target = with_project(&api_base);
                    let pid_owned = project_id.clone();
                    let tid_owned = task_id.to_string();
                    return self
                        .execute_with_idempotency(client, req, || async move {
                            if let Some(expected) = req
                                .body
                                .as_ref()
                                .and_then(|b| b.get("expectedCodeTreeHash"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                && let Some(root) =
                                    (self.deps.resolve_local_project_root)(&pid_owned)
                                && let Ok(insp) = inspect_task_worktree(
                                    &root,
                                    &tid_owned,
                                    InspectTaskWorktreeOptions {
                                        sync_index: false,
                                        fresh: false,
                                    },
                                )
                                .await
                                && let Some(current_hash) = insp.code_tree_hash
                                && current_hash != expected
                            {
                                return Err(MangosteenError::new(
                                    MangosteenErrorCode::RevisionConflict,
                                    "工作区代码快照已发生变化，请刷新 Diff 与检查结果后再确认交付",
                                )
                                .with_detail("expectedCodeTreeHash", json!(expected))
                                .with_detail("currentCodeTreeHash", json!(current_hash)));
                            }
                            self.delegate_local_api("POST", &target, req.body.as_ref())
                                .await
                        })
                        .await;
                }

                // Delivery summary suggestion
                if method == "POST" && task_sub == "deliver/suggest" {
                    assert_mobile_client_authorized(
                        client,
                        MobilePermissionKind::Read,
                        Some(&project_id),
                    )
                    .map_err(crypto_error_to_mangosteen)?;
                    let (status, body) = self
                        .delegate_local_api("POST", &with_project(&api_base), req.body.as_ref())
                        .await?;
                    return Ok(MobileRpcResponse {
                        req_id: req.req_id.clone(),
                        status,
                        body,
                        replayed: None,
                    });
                }

                // Chat / task mutation routes requiring idempotency
                if method == "POST"
                    && (matches!(
                        task_sub,
                        "turns"
                            | "consult"
                            | "checks"
                            | "handoff"
                            | "promote"
                            | "retry"
                            | "close"
                            | "reopen"
                    ) || QUEUE_STEER_SUB_RE.is_match(task_sub))
                {
                    assert_mobile_client_authorized(
                        client,
                        MobilePermissionKind::Chat,
                        Some(&project_id),
                    )
                    .map_err(crypto_error_to_mangosteen)?;
                    if task_sub == "promote"
                        && let Some(target_pid) = req
                            .body
                            .as_ref()
                            .and_then(|b| b.get("targetProjectId"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    {
                        assert_mobile_client_authorized(
                            client,
                            MobilePermissionKind::Chat,
                            Some(target_pid),
                        )
                        .map_err(crypto_error_to_mangosteen)?;
                    }
                    let target = with_project(&api_base);
                    return self
                        .execute_with_idempotency(client, req, || async {
                            self.delegate_local_api("POST", &target, req.body.as_ref())
                                .await
                        })
                        .await;
                }

                // Non-idempotent-key lightweight controls
                if (method == "POST"
                    && matches!(task_sub, "stop" | "attention/dismiss" | "queue/drain"))
                    || (method == "PATCH"
                        && (matches!(task_sub, "" | "review-findings")
                            || QUEUE_ITEM_SUB_RE.is_match(task_sub)))
                    || (method == "PUT" && task_sub == "plan")
                    || (method == "DELETE"
                        && (matches!(task_sub, "plan" | "queue")
                            || QUEUE_ITEM_SUB_RE.is_match(task_sub)))
                {
                    assert_mobile_client_authorized(
                        client,
                        MobilePermissionKind::Chat,
                        Some(&project_id),
                    )
                    .map_err(crypto_error_to_mangosteen)?;
                    let (status, body) = self
                        .delegate_local_api(&method, &with_project(&api_base), req.body.as_ref())
                        .await?;
                    return Ok(MobileRpcResponse {
                        req_id: req.req_id.clone(),
                        status,
                        body,
                        replayed: None,
                    });
                }
            }
        }

        Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未知移动端接口: {method} {pathname}"),
        ))
    }
}
