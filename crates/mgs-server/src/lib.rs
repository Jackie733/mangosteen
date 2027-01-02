//! Mangosteen HTTP/WebSocket Hub server, authentication, event bus, project & hub APIs,
//! automations API, and Mobile v1 Noise E2EE / Blind Relay / Bonjour / Bark stack.

pub mod auth;
pub mod automation_api;
pub mod event_bus;
pub mod feishu_channel;
pub mod hub_api;
pub mod mobile;
pub mod project_api;
pub mod runtime_stack;
pub mod server;
pub mod web_assets;

pub use auth::{
    EnsureAuthCredentialsResult, HubAuthorizationMatcher, SESSION_COOKIE, SESSION_TTL_MS,
    SessionVerifier, auth_file_path, clear_login_failures, ensure_auth_credentials,
    expired_session_cookie_header, is_cross_origin_request, is_local_request, is_loopback_bind,
    is_secure_request, issue_session_token, login_lock_remaining_ms, parse_allowed_origins,
    parse_cookie_value, record_login_failure, reset_auth_password, session_cookie_header,
    verify_login_password,
};
pub use automation_api::handle_automation_api;
pub use event_bus::{
    RuntimeEventBus, RuntimeEventBusOptions, RuntimeEventFilter, RuntimeEventHandler,
    RuntimeEventReplayResult, RuntimeEventScope, RuntimeEventSource, RuntimeEventSubscription,
    STREAM_BATCH_MS, SequencedRuntimeEvent, create_node_export_event_filter,
    create_ui_scope_filter, is_general_workspace_event, is_remote_node_event,
    matches_runtime_event_filter,
};
pub use feishu_channel::{
    BuildHubFeishuServiceParams, FeishuManagerServiceAdapter, HubChannelWorkspaceBackend,
    HubChannelWorkspaceBackendDeps, build_hub_feishu_service,
};
pub use hub_api::{
    FeishuChannelService, HubApiDeps, HubApiHandler, RuntimeRole, find_project_id_in_hub,
};
pub use mobile::{
    BarkFetchFn, BarkHttpResponse, MobileAttentionEvent, MobileBonjourHandle, MobileChannelManager,
    MobileChannelManagerDeps, MobileConnectionSink, MobilePushCategory, MobilePushTrigger,
    MobileRelayClient, MobileRelayClientOptions, MobileRelayClientStatus,
    MobileRelayStatusSnapshot, MobileRouterDeps, MobileRpcRequest, MobileRpcResponse,
    MobileSubsystem, MobileSubsystemDeps, MobileV1Router, WIRE_CONTROL_ERR, WIRE_PAIR_HS,
    WIRE_SESSION_HS, WIRE_TRANSPORT, build_mobile_deep_link, encrypt_bark_payload_aes_gcm,
    is_forbidden_mobile_path, start_mobile_bonjour_publisher,
};
pub use project_api::{
    LocalProjectSnapshot, ProjectApiContext, ProjectApiDeps, ProjectApiRequestContext,
    build_local_project_snapshot, error_response, handle_project_api, http_status_for_error,
    json_response, parse_json_body, read_string_array,
};
pub use runtime_stack::{CoreHubComponents, CoreHubComponentsOptions, enrich_elicitation_root};
pub use server::{
    BuiltHubServer, HubServerConfig, HubServerDeps, HubServerHandle, HubServerState,
    create_hub_server, resolve_terminal_target_node, start_hub_server,
};
pub use web_assets::WebAssetsService;
