//! Project metadata, harness/model targets, and workspace configuration contracts.
//!
//! Mirrors `src/core/types/project.ts`.

use serde::{Deserialize, Serialize};

use crate::shared::default_schema_version;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrivacyMode {
    Local,
    Tracked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceKind {
    Project,
    General,
}

pub const WORKSPACE_KINDS: &[WorkspaceKind] = &[WorkspaceKind::Project, WorkspaceKind::General];

pub const GENERAL_WORKSPACE_ID: &str = "__general__";

pub const GENERAL_WORKSPACE_NAME: &str = "通用会话";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OutputLanguage {
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en")]
    En,
    #[serde(rename = "auto")]
    Auto,
}

impl OutputLanguage {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ZhCn => "zh-CN",
            Self::En => "en",
            Self::Auto => "auto",
        }
    }
}

pub const OUTPUT_LANGUAGES: &[OutputLanguage] = &[
    OutputLanguage::ZhCn,
    OutputLanguage::En,
    OutputLanguage::Auto,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ProjectShellPreference {
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "powershell")]
    Powershell,
    #[serde(rename = "git-bash")]
    GitBash,
    #[serde(rename = "cmd")]
    Cmd,
}

pub const PROJECT_SHELL_PREFERENCES: &[ProjectShellPreference] = &[
    ProjectShellPreference::Auto,
    ProjectShellPreference::Powershell,
    ProjectShellPreference::GitBash,
    ProjectShellPreference::Cmd,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitRemoteProvider {
    Github,
    Gitee,
}

pub const GIT_REMOTE_PROVIDERS: &[GitRemoteProvider] =
    &[GitRemoteProvider::Github, GitRemoteProvider::Gitee];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessId {
    Codex,
    Agy,
    Acp,
}

impl HarnessId {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Agy => "agy",
            Self::Acp => "acp",
        }
    }
}

pub const HARNESS_IDS: &[HarnessId] = &[HarnessId::Codex, HarnessId::Agy, HarnessId::Acp];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningEffort {
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
    Ultra,
    Auto,
}

impl ReasoningEffort {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Minimal => "minimal",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
            Self::Ultra => "ultra",
            Self::Auto => "auto",
        }
    }

    pub fn parse_exact(raw: &str) -> Option<Self> {
        match raw {
            "minimal" => Some(Self::Minimal),
            "low" => Some(Self::Low),
            "medium" => Some(Self::Medium),
            "high" => Some(Self::High),
            "xhigh" => Some(Self::Xhigh),
            "max" => Some(Self::Max),
            "ultra" => Some(Self::Ultra),
            "auto" => Some(Self::Auto),
            _ => None,
        }
    }

    pub fn parse_ascii_ci(raw: &str) -> Option<Self> {
        if raw.eq_ignore_ascii_case("minimal") {
            Some(Self::Minimal)
        } else if raw.eq_ignore_ascii_case("low") {
            Some(Self::Low)
        } else if raw.eq_ignore_ascii_case("medium") {
            Some(Self::Medium)
        } else if raw.eq_ignore_ascii_case("high") {
            Some(Self::High)
        } else if raw.eq_ignore_ascii_case("xhigh") {
            Some(Self::Xhigh)
        } else if raw.eq_ignore_ascii_case("max") {
            Some(Self::Max)
        } else if raw.eq_ignore_ascii_case("ultra") {
            Some(Self::Ultra)
        } else if raw.eq_ignore_ascii_case("auto") {
            Some(Self::Auto)
        } else {
            None
        }
    }
}

pub const REASONING_EFFORTS: &[ReasoningEffort] = &[
    ReasoningEffort::Minimal,
    ReasoningEffort::Low,
    ReasoningEffort::Medium,
    ReasoningEffort::High,
    ReasoningEffort::Xhigh,
    ReasoningEffort::Max,
    ReasoningEffort::Ultra,
    ReasoningEffort::Auto,
];

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelTarget {
    pub harness: HarnessId,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<ReasoningEffort>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCheckCommand {
    pub id: String,
    pub name: String,
    pub command: String,
    /// Optional glob patterns (e.g. `["src/web/**"]`); when set, skip unless a task changed file matches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_paths: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectChecksConfig {
    #[serde(default)]
    pub commands: Vec<ProjectCheckCommand>,
    /// Stop executing subsequent checks in a run after the first failed/timed-out check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fail_fast: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGitHubConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_base_branch: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorktreeConfig {
    /// Default true for Git repos; tasks automatically allocate isolated worktrees on creation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    /// Additional gitignored local files to copy into newly created worktrees (complements `.worktreeinclude`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copy_files: Option<Vec<String>>,
    /// Optional shell command executed once inside a newly created worktree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_script: Option<String>,
    /// Optional shell command to start an interactive sandbox preview in `codeRoot`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_command: Option<String>,
    /// Automatically recycle idle zero-change worktrees after this many hours (0 disables; defaults to 24).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_cleanup_idle_hours: Option<u64>,
}

/// Persisted `.mangosteen/project.json` metadata (`schemaVersion: 7`).
///
/// Legacy fields (`routing`, `automation`, `gitee`, `runOnAutoCheck`) are silently ignored on
/// load and stripped on re-save, matching `validateProjectMetadata` in `src/core/validate/project.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMetadata {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<WorkspaceKind>,
    pub name: String,
    pub privacy_mode: PrivacyMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_language: Option<OutputLanguage>,
    /// Optional Windows shell override for project checks, setup scripts, and preview commands.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<ProjectShellPreference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<ProjectChecksConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github: Option<ProjectGitHubConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<ProjectWorktreeConfig>,
    pub created_at: i64,
    pub updated_at: i64,
}
