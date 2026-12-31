//! Remote messaging channel subsystem (Feishu Long-Connection Bot, Cards, Routing, Controller).
//!
//! Pure native Rust implementation replacing `@larksuiteoapi/node-sdk` with `tokio-tungstenite`,
//! `prost` (`pbbp2`), and `reqwest`. Cleanly decoupled from `crate::executor` and `crate::nodes`
//! via `ChannelWorkspaceBackend`.

pub mod cards;
pub mod channel_store;
pub mod controller;
pub mod feishu;
pub mod feishu_cards;
pub mod feishu_manager;
pub mod feishu_proto;
pub mod format;
pub mod router;
pub mod workspace_backend;

pub use cards::{
    AttentionCardPayload, CardToast, CardToastType, ChannelCardActionResult, ChannelCardPayload,
    ChannelOutboundMessage, CloseConfirmCardPayload, DeliverCardExistingPr, DeliverCardMode,
    DeliverCardPayload, DeliverCardPhase, DeliverTargetCheckedOutIn, DiffCardFileItem,
    DiffCardPayload, ElicitationCardPayload, ElicitationResolvedStatus, ModelsCardItem,
    ModelsCardPayload, PlanCardPayload, ProgressCardKind, ProgressCardPayload, ProgressCardPhase,
    ProjectsCardItem, ProjectsCardPayload, PromoteCardPayload, PromoteCardPhase,
    PromoteCardPreviousItem, PromoteCardProjectItem, ResultCardAction, ResultCardImage,
    ResultCardPayload, ResultCardStatus, StatusCardPayload, TasksCardItem, TasksCardPayload,
};
pub use channel_store::{
    ChannelState, ChannelStore, MessageRef, OrderedStringMap, OutboundKind, SEEN_TTL_MS, TaskRef,
    empty_channel_state, normalize_task_ref_node_id, parse_channel_state, same_task_ref, task_key,
};
pub use controller::{
    ChannelAttentionEvent, ChannelCardActionContext, ChannelController, ChannelControllerDeps,
    ChannelTaskUpdatedEvent, ChannelTransport, DEFAULT_PROGRESS_THROTTLE_MS,
    DefaultWorkspaceResolver, FocusChangeCallback, InboundMessage, InboundResource,
    InboundResourceType, ModelsResolver, ProjectsResolver, TaskUpdatedCallback, TaskUrlBuilder,
};
pub use feishu::{
    DEFAULT_FEISHU_OPENAPI_BASE_URL, FEISHU_WS_HANDSHAKE_TIMEOUT_MS, FEISHU_WS_PING_TIMEOUT_SEC,
    FeishuChannelHandle, FeishuClientOptions, FeishuConfig, FeishuConnectionCallbacks,
    FeishuEnvConfig, FeishuOpenApiClient, FeishuSendError, FeishuWsClient, FeishuWsEventHandler,
    FeishuWsNegotiateError, NegotiatedWsEndpoint, StartFeishuChannelDeps, clear_feishu_secret,
    clear_feishu_secret_in_hub, extract_card_action_context, extract_card_action_value,
    feishu_channel_state_path, feishu_channel_state_path_in_hub, feishu_secret_path,
    feishu_secret_path_in_hub, format_feishu_api_error, read_feishu_env_config, read_feishu_secret,
    read_feishu_secret_in_hub, start_feishu_channel, start_feishu_channel_with_options,
    to_inbound_message, to_menu_inbound_message, write_feishu_secret, write_feishu_secret_in_hub,
};
pub use feishu_cards::{FeishuCardJson, build_card_action_http_response, render_feishu_card};
pub use feishu_manager::{
    EnvConfigReader, FeishuChannelManager, FeishuChannelManagerOptions, FeishuChannelStarter,
    FeishuConfigSource, FeishuConnectionState, FeishuFocusView, FeishuManagerChannelDeps,
    FeishuSettingsUpdate, FeishuSettingsView, HarnessesSnapshotProvider, ManagedFeishuChannel,
    StatusChangeCallback,
};
pub use feishu_proto::{
    FRAGMENT_TTL, FRAME_METHOD_CONTROL, FRAME_METHOD_DATA, FragmentCache, HEADER_BIZ_RT,
    HEADER_MESSAGE_ID, HEADER_SEQ, HEADER_SUM, HEADER_TRACE_ID, HEADER_TYPE, MSG_TYPE_CARD,
    MSG_TYPE_EVENT, MSG_TYPE_PING, MSG_TYPE_PONG, PbFrame, PbHeader, WS_ERR_AUTH_FAILED,
    WS_ERR_EXCEED_CONN_LIMIT, WS_ERR_FORBIDDEN, WS_ERR_INTERNAL_ERROR, WS_ERR_OK,
    WS_ERR_SYSTEM_BUSY, WsAckPayload, WsClientConfig, WsEndpointData, WsEndpointRequest,
    WsEndpointResponse,
};
pub use format::{
    ElicitationAnswer, FormattedToolProgress, MAX_REPLY_CHARS, ToolProgressInput,
    degrade_rich_fences_for_feishu, detect_natural_delivery_intent, extract_markdown_outline,
    format_elicitation, format_tool_progress_label, parse_elicitation_answer,
    parse_elicitation_form_values, sanitize_markdown_for_feishu, split_markdown_chunks,
    status_label, status_label_str, strip_local_path_prefix, task_header, truncate_body,
};
pub use router::{
    CHANNEL_HELP, ChannelIntent, CoreAgentSlashCommand, DeliverIntentMode, ModelSlotScope,
    PlanSubcommand, drop_first_token, parse_channel_text,
};
pub use workspace_backend::{
    BackendListScope, BoxFuture, ChannelCloseTaskResult, ChannelDispatchResult,
    ChannelEventListener, ChannelEventUnsubscribe, ChannelModelOption, ChannelPromoteTaskResult,
    ChannelWorkspace, ChannelWorkspaceBackend, CloseTaskBackendOptions, CommitBranchBackendOptions,
    CommitBranchBackendResult, CreatePrBackendOptions, CreatePrBackendResult,
    CreateTaskBackendInput, DispatchTurnBackendInput, ListTasksBackendOptions,
    MergeTaskBackendOptions, MergeTaskBackendResult, PromoteTaskBackendOptions,
    PushDeliveryBackendOptions, PushDeliveryBackendResult, SuggestDeliveryBackendOptions,
    SyncPrBackendResult, SyncWorktreeBackendResult, visible_models_from_harnesses,
};
