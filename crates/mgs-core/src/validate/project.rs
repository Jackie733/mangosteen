//! Validation for `.mangosteen/project.json` and `ModelTarget`.
//!
//! Mirrors `src/core/validate/project.ts`.

use std::collections::HashSet;

use mgs_protocol::{
    HarnessId, MangosteenError, MangosteenErrorCode, MangosteenResult, ModelTarget, OutputLanguage,
    PrivacyMode, ProjectCheckCommand, ProjectChecksConfig, ProjectGitHubConfig, ProjectMetadata,
    ProjectShellPreference, ProjectWorktreeConfig, ReasoningEffort, SCHEMA_VERSION, WorkspaceKind,
};
use serde_json::{Map, Value};

use super::git::{GITHUB_REPO_RE, is_valid_git_branch_name};
use super::primitives::{
    TOKEN_ID_RE, assert_safe_extension_keys, is_safe_int, is_safe_text, is_safe_text_str,
};

fn parse_harness_id(s: &str) -> Option<HarnessId> {
    match s {
        "codex" => Some(HarnessId::Codex),
        "agy" => Some(HarnessId::Agy),
        "acp" => Some(HarnessId::Acp),
        _ => None,
    }
}

fn parse_reasoning_effort(s: &str) -> Option<ReasoningEffort> {
    match s {
        "minimal" => Some(ReasoningEffort::Minimal),
        "low" => Some(ReasoningEffort::Low),
        "medium" => Some(ReasoningEffort::Medium),
        "high" => Some(ReasoningEffort::High),
        "xhigh" => Some(ReasoningEffort::Xhigh),
        "max" => Some(ReasoningEffort::Max),
        "ultra" => Some(ReasoningEffort::Ultra),
        "auto" => Some(ReasoningEffort::Auto),
        _ => None,
    }
}

fn parse_workspace_kind(s: &str) -> Option<WorkspaceKind> {
    match s {
        "project" => Some(WorkspaceKind::Project),
        "general" => Some(WorkspaceKind::General),
        _ => None,
    }
}

fn parse_output_language(s: &str) -> Option<OutputLanguage> {
    match s {
        "zh-CN" => Some(OutputLanguage::ZhCn),
        "en" => Some(OutputLanguage::En),
        "auto" => Some(OutputLanguage::Auto),
        _ => None,
    }
}

fn parse_project_shell_preference(s: &str) -> Option<ProjectShellPreference> {
    match s {
        "auto" => Some(ProjectShellPreference::Auto),
        "powershell" => Some(ProjectShellPreference::Powershell),
        "git-bash" => Some(ProjectShellPreference::GitBash),
        "cmd" => Some(ProjectShellPreference::Cmd),
        _ => None,
    }
}

fn validate_project_github_config(
    raw: Option<&Value>,
) -> MangosteenResult<Option<ProjectGitHubConfig>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.json github 配置必须是对象",
        ));
    };
    assert_safe_extension_keys(
        obj,
        "project.github",
        MangosteenErrorCode::CorruptRecord,
        128,
    )?;
    if let Some(repo) = obj.get("repo") {
        let valid = repo
            .as_str()
            .is_some_and(|s| GITHUB_REPO_RE.is_match(s.trim()));
        if !valid {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "project.github.repo 格式不合法",
            ));
        }
    }
    if let Some(base) = obj.get("defaultBaseBranch") {
        let valid = base
            .as_str()
            .is_some_and(|s| is_valid_git_branch_name(s.trim()));
        if !valid {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "project.github.defaultBaseBranch 格式不合法",
            ));
        }
    }
    let cfg: ProjectGitHubConfig = serde_json::from_value(raw.clone()).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.json github 配置损坏",
        )
    })?;
    Ok(Some(cfg))
}

fn validate_legacy_project_automation_config(raw: Option<&Value>) -> MangosteenResult<()> {
    let Some(raw) = raw else {
        return Ok(());
    };
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.json automation 配置必须是对象",
        ));
    };
    assert_safe_extension_keys(
        obj,
        "project.automation",
        MangosteenErrorCode::CorruptRecord,
        128,
    )?;
    for key in ["autoCheck", "autoHeal", "autoReview"] {
        if let Some(val) = obj.get(key)
            && !val.is_boolean()
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "project.automation 字段必须是布尔值",
            ));
        }
    }
    Ok(())
}

fn validate_project_checks_config(
    raw: Option<&Value>,
) -> MangosteenResult<Option<ProjectChecksConfig>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.json checks 配置必须是对象",
        ));
    };
    assert_safe_extension_keys(
        obj,
        "project.checks",
        MangosteenErrorCode::CorruptRecord,
        128,
    )?;
    let Some(raw_commands) = obj.get("commands").and_then(Value::as_array) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.checks.commands 必须是最多 16 条的数组",
        ));
    };
    if raw_commands.len() > 16 {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.checks.commands 必须是最多 16 条的数组",
        ));
    }
    let fail_fast = match obj.get("failFast") {
        None => None,
        Some(v) => match v.as_bool() {
            Some(b) => Some(b),
            None => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    "project.checks.failFast 必须是布尔值",
                ));
            }
        },
    };
    let mut commands = Vec::with_capacity(raw_commands.len());
    let mut used = HashSet::new();
    for entry in raw_commands {
        let Some(eobj) = entry.as_object() else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "check command 必须是对象",
            ));
        };
        assert_safe_extension_keys(
            eobj,
            "project.checks.command",
            MangosteenErrorCode::CorruptRecord,
            128,
        )?;
        let Some(id) = eobj.get("id").and_then(Value::as_str) else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "project.checks.command 字段不合法",
            ));
        };
        let name = eobj.get("name");
        let command = eobj.get("command");
        let run_on_auto_ok = eobj.get("runOnAutoCheck").is_none_or(Value::is_boolean);
        let match_paths_val = eobj.get("matchPaths");
        let match_paths_ok = match match_paths_val {
            None => true,
            Some(v) => v.as_array().is_some_and(|arr| {
                arr.len() <= 32 && arr.iter().all(|p| is_safe_text(p, 256, false))
            }),
        };
        if !TOKEN_ID_RE.is_match(id)
            || used.contains(id)
            || !name.is_some_and(|v| is_safe_text(v, 120, false))
            || !command.is_some_and(|v| is_safe_text(v, 512, false))
            || !run_on_auto_ok
            || !match_paths_ok
        {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "project.checks.command 字段不合法",
            ));
        }
        used.insert(id.to_string());
        let match_paths = match_paths_val.and_then(Value::as_array).map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .collect::<Vec<_>>()
        });
        commands.push(ProjectCheckCommand {
            id: id.to_string(),
            name: name
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string(),
            command: command
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string(),
            match_paths,
        });
    }
    Ok(Some(ProjectChecksConfig {
        commands,
        fail_fast,
    }))
}

fn validate_project_worktree_config(
    raw: Option<&Value>,
) -> MangosteenResult<Option<ProjectWorktreeConfig>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.json worktree 配置必须是对象",
        ));
    };
    assert_safe_extension_keys(
        obj,
        "project.worktree",
        MangosteenErrorCode::CorruptRecord,
        128,
    )?;
    if let Some(enabled) = obj.get("enabled")
        && !enabled.is_boolean()
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.worktree.enabled 必须是布尔值",
        ));
    }
    if let Some(copy_files) = obj.get("copyFiles") {
        let ok = copy_files
            .as_array()
            .is_some_and(|arr| arr.len() <= 64 && arr.iter().all(|f| is_safe_text(f, 256, false)));
        if !ok {
            return Err(MangosteenError::new(
                MangosteenErrorCode::CorruptRecord,
                "project.worktree.copyFiles 格式不合法",
            ));
        }
    }
    if let Some(setup_script) = obj.get("setupScript")
        && !is_safe_text(setup_script, 2048, true)
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.worktree.setupScript 格式不合法",
        ));
    }
    if let Some(preview_command) = obj.get("previewCommand")
        && !is_safe_text(preview_command, 2048, true)
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.worktree.previewCommand 格式不合法",
        ));
    }
    if let Some(hours) = obj.get("autoCleanupIdleHours")
        && !is_safe_int(hours, 0)
    {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.worktree.autoCleanupIdleHours 必须是非负整数",
        ));
    }
    let cfg: ProjectWorktreeConfig = serde_json::from_value(raw.clone()).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.json worktree 配置损坏",
        )
    })?;
    Ok(Some(cfg))
}

pub fn validate_model_target(raw: &Value, label: &str) -> MangosteenResult<ModelTarget> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label} 必须是对象"),
        ));
    };
    assert_safe_extension_keys(obj, label, MangosteenErrorCode::CorruptRecord, 128)?;
    let raw_harness = obj
        .get("harness")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let raw_model = obj
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let Some(harness) = parse_harness_id(raw_harness) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label}.harness 格式不合法: {:?}", obj.get("harness")),
        ));
    };
    if !is_safe_text_str(raw_model, 200, false) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("{label}.model 格式不合法"),
        ));
    }
    let reasoning_effort = match obj.get("reasoningEffort") {
        None => None,
        Some(v) => match v.as_str().and_then(parse_reasoning_effort) {
            Some(effort) => Some(effort),
            None => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    format!("{label}.reasoningEffort 格式不合法"),
                ));
            }
        },
    };
    Ok(ModelTarget {
        harness,
        model: raw_model.to_string(),
        reasoning_effort,
    })
}

pub fn validate_project_metadata(raw: &Value) -> MangosteenResult<ProjectMetadata> {
    let Some(obj) = raw.as_object() else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.json 必须是对象",
        ));
    };
    assert_safe_extension_keys(obj, "project.json", MangosteenErrorCode::CorruptRecord, 128)?;
    if obj.get("schemaVersion").and_then(Value::as_u64) != Some(SCHEMA_VERSION as u64) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::SchemaMismatch,
            format!(
                "不支持的 project.json schemaVersion: {:?}（当前需要 v{SCHEMA_VERSION}）",
                obj.get("schemaVersion")
            ),
        ));
    }
    let project_id_ok = obj
        .get("projectId")
        .and_then(Value::as_str)
        .is_some_and(|s| TOKEN_ID_RE.is_match(s));
    let name_ok = obj.get("name").is_some_and(|v| is_safe_text(v, 120, false));
    let privacy_mode = match obj.get("privacyMode").and_then(Value::as_str) {
        Some("local") => Some(PrivacyMode::Local),
        Some("tracked") => Some(PrivacyMode::Tracked),
        _ => None,
    };
    let created_at_ok = obj.get("createdAt").is_some_and(|v| is_safe_int(v, 0));
    let updated_at_ok = obj.get("updatedAt").is_some_and(|v| is_safe_int(v, 0));
    if !project_id_ok || !name_ok || privacy_mode.is_none() || !created_at_ok || !updated_at_ok {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            "project.json 字段损坏或缺失",
        ));
    }

    let kind = match obj.get("kind") {
        None => None,
        Some(v) => match v.as_str().and_then(parse_workspace_kind) {
            Some(k) => Some(k),
            None => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    "project.json kind 格式不合法",
                ));
            }
        },
    };
    let output_language = match obj.get("outputLanguage") {
        None => None,
        Some(v) => match v.as_str().and_then(parse_output_language) {
            Some(lang) => Some(lang),
            None => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    "project.json outputLanguage 格式不合法",
                ));
            }
        },
    };
    let shell = match obj.get("shell") {
        None => None,
        Some(v) => match v.as_str().and_then(parse_project_shell_preference) {
            Some(sh) => Some(sh),
            None => {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::CorruptRecord,
                    "project.json shell 格式不合法",
                ));
            }
        },
    };

    // Tolerate legacy `routing`, `automation`, `gitee`, and `checks.commands[*].runOnAutoCheck`
    // while stripping them from the normalized metadata view.
    validate_legacy_project_automation_config(obj.get("automation"))?;
    let checks = validate_project_checks_config(obj.get("checks"))?;
    let github = validate_project_github_config(obj.get("github"))?;
    let worktree = validate_project_worktree_config(obj.get("worktree"))?;

    let _ = Map::<String, Value>::new();
    Ok(ProjectMetadata {
        schema_version: SCHEMA_VERSION,
        project_id: obj
            .get("projectId")
            .and_then(Value::as_str)
            .unwrap()
            .to_string(),
        kind,
        name: obj.get("name").and_then(Value::as_str).unwrap().to_string(),
        privacy_mode: privacy_mode.unwrap(),
        output_language,
        shell,
        checks,
        github,
        worktree,
        created_at: super::primitives::as_safe_int(obj.get("createdAt").unwrap()).unwrap(),
        updated_at: super::primitives::as_safe_int(obj.get("updatedAt").unwrap()).unwrap(),
    })
}
