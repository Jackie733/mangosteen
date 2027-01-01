//! Application state controller, zero-hop in-process local Hub stack, and GPUI `Global` bridge.

pub mod controller;
pub mod local_hub;
pub mod types;

pub use controller::{DesktopAppController, DesktopControllerOptions};
pub use local_hub::{LocalHubOptions, LocalHubStack};
pub use types::{
    ActiveView, AnswerElicitationRequest, ComposerDraft, ConsultTaskRequest, CreateTaskRequest,
    DesktopUiChange, DesktopUiSnapshot, DiffReviewComment, HubProfileView, LastBranchChoice,
    LastModelChoice, NavigationState, PlanQuoteDraft, PreviewContextChip, PreviewContextKind,
    PreviewSubMode, RewindExecuteRequest, RightPanelTab, SaveProfileInput, SearchResultItem,
    SendTurnRequest, SettingsSection, TaskFilter, TaskPreviewStatusSummary, UpdateTaskMetaRequest,
};

/// GPUI `Global` holding the shared [`DesktopAppController`] for Wave 5B desktop views.
#[cfg(feature = "gui")]
#[derive(Clone)]
pub struct DesktopStateGlobal {
    pub controller: DesktopAppController,
}

#[cfg(feature = "gui")]
impl gpui_kit::Global for DesktopStateGlobal {}

#[cfg(feature = "gui")]
impl DesktopStateGlobal {
    #[must_use]
    pub fn new(controller: DesktopAppController) -> Self {
        Self { controller }
    }

    #[must_use]
    pub fn global(cx: &gpui_kit::App) -> &Self {
        cx.global::<Self>()
    }

    #[must_use]
    pub fn try_global(cx: &gpui_kit::App) -> Option<&Self> {
        cx.try_global::<Self>()
    }
}
