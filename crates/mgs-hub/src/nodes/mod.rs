//! Multi-node registry, reverse tunnel client/server, outbound node runtime,
//! and remote sandbox preview reverse proxy.

pub mod node_registry;
pub mod node_runtime;
pub mod node_tunnel_client;
pub mod node_tunnel_server;
pub mod remote_preview_proxy;
pub mod types;

pub use node_registry::{
    CreatedNodeRecord, NodeCacheUpdate, RemoveRegisteredNodeResult, create_registered_node,
    get_registered_node, list_registered_nodes, node_client_config_path, nodes_registry_path,
    normalize_hub_url, normalize_node_id, read_node_client_config, read_nodes_registry,
    remove_registered_node, rotate_registered_node_token, update_registered_node_cache,
    verify_registered_node_token, write_node_client_config,
};
pub use node_runtime::{
    AttachNodeTransportOptions, AttachedNodeTransportHandle, EventUnsubscribe, FnHttpDispatcher,
    LoopbackHttpDispatcher, NodeExportConnectionPlan, NodeExportController,
    NodeLocalHttpDispatcher, STRUCTURAL_SNAPSHOT_EVENTS, StartNodeExportOptions, SubscribeEventsFn,
    attach_node_transport, is_node_terminal_http_path, is_structural_snapshot_event,
    resolve_node_export_connection, should_export_outbound_node_event,
};
pub use node_tunnel_client::{
    BoxHttpFuture, CHUNK_SIZE_BYTES as CLIENT_CHUNK_SIZE_BYTES, ClientStreamKind,
    DEFAULT_BASE_RECONNECT_MS, DEFAULT_MAX_RECONNECT_MS, MAX_TUNNEL_BODY_BYTES, NodeClientStatus,
    NodeHttpContext, NodeHttpHandler, NodePreviewHttpHandler, NodePreviewWsCallbacks,
    NodePreviewWsOpener, NodeSnapshotFn, NodeStatusChangeCallback, NodeTerminalCallbacks,
    NodeTerminalOpener, NodeTerminalStreamHandle, NodeTunnelClient, NodeTunnelClientOptions,
    hub_ws_url,
};
pub use node_tunnel_server::{
    AggregatedProjectSummary, AuthenticatedNodeUpgrade, CHUNK_SIZE_BYTES, DEFAULT_HEARTBEAT_MS,
    DEFAULT_HEARTBEAT_TIMEOUT_MS, DEFAULT_HTTP_TIMEOUT_MS, NodeEventCallback,
    NodeStateChangeCallback, NodeTerminalDisabledCallback, NodeTunnelPromoteBridge,
    NodeTunnelServer, NodeTunnelServerOptions, NodeWarningCallback, ProxyHttpOptions,
    ProxyPreviewHttpOptions, SESSION_COOKIE, ScopedRemoteElicitation, ScopedRemoteRun,
    TunnelBinaryCallback, TunnelCloseCallback, TunnelOpenCallback, TunnelOutgoingMessage,
    TunnelStreamCallbacks, TunnelStreamHandle, TunnelTextCallback, is_hub_session_set_cookie,
    scope_event_for_node, scope_project_id_for_node, strip_hub_session_cookie_header,
};
pub use remote_preview_proxy::{
    EnsurePreviewProxyInput, HubAuthHeaderMatcher, PreviewAuthCallback, PreviewProxyBinding,
    PreviewTunnelBackend, RemotePreviewProxyManager, RemotePreviewProxyOptions,
    RemotePreviewRequestMeta, WS_OPEN_HANDSHAKE_TIMEOUT_MS, is_cross_origin_request,
    normalize_ws_close_code, resolve_proxy_host,
};
pub use types::{
    HubToNodeFrame, LOCAL_NODE_ID, NODE_ID_RE, NODE_PROTOCOL_VERSION, NODE_TOKEN_PREFIX,
    NodeClientConfig, NodeExportStatus, NodeLiveRunCapabilities, NodeLiveRunSnapshot,
    NodeLiveRunStatus, NodeProjectSnapshot, NodeRegistryFile, NodeRuntimeSnapshot, NodeSummary,
    NodeToHubFrame, ScopedProjectRef, StoredCachedProject, StoredNodeMeta, StoredNodeRecord,
    StreamOpenPayload, TunnelHttpBody, TunnelHttpRequest, TunnelHttpResponse,
    format_scoped_project_id, is_valid_remote_node_id, parse_scoped_project_id,
};
