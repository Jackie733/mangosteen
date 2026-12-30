//! Streaming conversation feed, incremental Markdown, worklog timeline, elicitation cards,
//! task header, scroll pinning, HTML artifact cards, and selection-to-composer helpers.

pub mod artifacts;
pub mod elicitation;
pub mod header;
pub mod scroll;
pub mod selection;
pub mod timeline;

#[cfg(feature = "gui")]
pub mod view;

pub use artifacts::{
    HtmlArtifactCard, InspectorArtifactRequest, active_inspector_artifact,
    clear_active_inspector_artifact, extract_html_artifacts_from_markdown,
    set_active_inspector_artifact,
};
pub use elicitation::{
    ApprovalRiskTone, ElicitationCardModel, ElicitationFieldDraft, SECRET_MASK_DISPLAY,
    detect_approval_risk,
};
pub use header::{
    HeaderChecksBadge, HeaderQuickAction, ModelBadgeModel, StatusPillTone, TaskHeaderModel,
    derived_status_pill, format_branch_badge,
};
pub use scroll::ScrollFollowState;
pub use selection::SelectionIslandState;
pub use timeline::{
    ExecutionStepItem, ExecutionStepKind, ProcessTimelineNode, StepDetailModel, StepStatus,
    TimelineNoticeTone, WorklogTimelineBlock, build_process_timeline, build_step_summary_line,
    build_worklog_blocks_from_message, collapse_one_line, extract_execution_steps,
    format_duration_ms, format_short_file_labels, get_step_category_label,
    resolve_trailing_live_thinking,
};

#[cfg(feature = "gui")]
pub use view::ChatStageView;
