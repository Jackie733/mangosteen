//! On-demand lazy `HtmlSandboxPreview` powered by `gpui-webview` (`wry`).

pub mod html_sandbox;
pub mod live_model;
#[cfg(feature = "gui")]
pub mod live_view;
pub mod slots;
#[cfg(feature = "gui")]
pub mod view;

pub use html_sandbox::{
    ComposerFillMode, MAX_SANDBOX_DRAFT_CHARS, MAX_SANDBOX_ERROR_CHARS, SANDBOX_DEFAULT_HEIGHT,
    SANDBOX_HTML_CSP, SANDBOX_MAX_HEIGHT, SANDBOX_MIN_HEIGHT, SANDBOX_OUTER_SHELL_CSP,
    SANDBOX_PROTOCOL_CSP, SANDBOX_SCHEME, SANDBOX_UTILITY_CSS, SandboxBridgeMessage,
    SandboxDisplayMode, SandboxDocOptions, SandboxProtocolResponse, SandboxTheme,
    SandboxVendorNeeds, SandboxViewMode, SandboxViewportPreset, SandboxWidgetAction,
    build_mermaid_sandbox_html, build_protocol_response, build_sandboxed_html_doc,
    build_sandboxed_shell_doc, can_manually_preview_html, create_sandbox_instance_token,
    detect_sandbox_vendor_needs, escape_js_single_quoted, extract_html_document_title,
    is_html_file_path, is_html_language, is_previewable_html_document, load_local_chart_js,
    load_local_mermaid_js, normalize_request_path, parse_sandbox_bridge_message,
    parse_sandbox_bridge_value, sandbox_origin_for, sandbox_url, sandbox_url_for,
    serialize_js_string, strip_unsafe_document_directives,
};
pub use live_model::{
    LiveConsoleEntry, LiveConsoleLevel, LiveDrawerTab, LivePickedElement, LivePreviewIpcEvent,
    LivePreviewModel, LiveViewportPreset, LiveZoomPreset, MAX_LIVE_CONSOLE_ENTRIES,
    build_live_preview_init_script, format_console_errors_chip, format_picked_element_chip,
    format_server_log_error_chip, normalize_preview_navigation_url, parse_live_preview_ipc,
};
#[cfg(feature = "gui")]
pub use live_view::{LivePreviewEvent, LivePreviewView};
pub use slots::{
    EvictionCallback, MAX_ACTIVE_SANDBOX_SLOTS, SandboxSlotManager, SharedSandboxSlots,
};
#[cfg(feature = "gui")]
pub use view::{SandboxActionHandler, SandboxPreviewConfig, SandboxPreviewView};
