//! Multi-line Composer, slash commands (`/plan`, `/review`, `/check`, `/ask`, `/compact`,
//! `/clear` + `SKILL.md` skills), `@` code-root file mentions, attachment/paste chips,
//! `BranchWorkspacePicker`, and model/effort/mode pickers.

pub mod branch_picker;
pub mod draft;
pub mod mentions;
pub mod model_picker;
pub mod slash;

#[cfg(feature = "gui")]
pub mod view;

pub use branch_picker::{
    BranchSelectOutcome, BranchWorkspacePickerModel, BranchWorkspaceSelection,
    FilteredBranchBuckets, ProjectBranchOption,
};
pub use draft::{
    ComposerAttachmentChip, ComposerDispatchMode, ComposerDockModel, ComposerPasteChip,
    LARGE_PASTE_THRESHOLD_BYTES, LARGE_PASTE_THRESHOLD_LINES, detect_paste_kind,
};
pub use mentions::{
    AtMentionTrigger, FileMentionCandidate, apply_at_mention, collect_code_root_files,
    detect_at_mention_trigger, match_file_mentions,
};
pub use model_picker::{
    ModelEffortPickerState, ModelPickerOption, effort_description_zh, effort_label_zh,
    is_high_effort,
};
pub use slash::{
    ParsedSlashInvocation, SlashCommandEntry, SlashEntryKind, SlashTrigger, apply_slash_selection,
    detect_slash_trigger, filter_slash_commands, parse_skills_json, parse_submitted_slash_command,
};

#[cfg(feature = "gui")]
pub use view::ComposerDockView;
