//! Settings canvas (general, connections, models, MCP/ACP, nodes, Feishu, mobile export, about)
//! and Automations views.

pub mod viewmodel;

#[cfg(feature = "gui")]
pub mod automations;
#[cfg(feature = "gui")]
pub mod canvas;

pub use viewmodel::{
    AutomationActionKind, AutomationFormState, AutomationRuleSummary, AutomationRunRecord,
    AutomationScheduleKind, AutomationViewState, FeishuSettingsForm, GeneralSettingsForm,
    HarnessModelsView, McpProbeOutcome, McpServerFormState, McpSettingsState, McpTransportKind,
    MobileExportSettingsState, ModelItemView, ModelsSettingsState, NodesSettingsState,
    OUTPUT_LANGUAGE_OPTIONS, RemoteNodeItem, SettingsCanvasState, SettingsTab,
    parse_automations_json,
};

#[cfg(feature = "gui")]
pub use automations::AutomationView;
#[cfg(feature = "gui")]
pub use canvas::{SettingsActionCallback, SettingsCanvas, SettingsShellRequest};
