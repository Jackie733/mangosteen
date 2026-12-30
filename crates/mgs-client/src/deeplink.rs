//! `mangosteen://` deep link URL parsing and navigation intent routing.
//!
//! Full port of `apps/desktop/src-tauri/src/deeplink.rs`, cleanly decoupled from
//! `registry.rs` via lightweight snapshot slice structs (`DeepLinkSourceSnapshot`).

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;

use crate::profiles::HubProfile;

/// Lightweight connection status mirror decoupled from `registry.rs`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum DeepLinkSourceStatus {
    #[default]
    Idle,
    Connecting,
    Online,
    Offline,
    AuthRequired,
    IdentityMismatch,
    UpgradeRequired,
}

/// Lightweight project entry within a source snapshot for deep-link matching.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeepLinkProjectRef {
    pub id: String,
    pub online: bool,
    pub stale: bool,
}

/// Lightweight active inbox task reference for task-only deep-link matching.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeepLinkActiveTaskRef {
    pub task_id: String,
    pub project_id: String,
}

/// Decoupled source snapshot slice passed to [`resolve_deeplink`] by any registry/client.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeepLinkSourceSnapshot {
    pub profile_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
    pub name: String,
    pub status: DeepLinkSourceStatus,
    #[serde(default)]
    pub projects: Vec<DeepLinkProjectRef>,
    #[serde(default)]
    pub active_tasks: Vec<DeepLinkActiveTaskRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeepLinkTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeepLinkCandidate {
    pub profile_id: String,
    pub runtime_id: String,
    pub profile_name: String,
    pub project_id: String,
    pub task_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeeplinkNotice {
    /// `"unknown_runtime" | "offline" | "ambiguous" | "identity_mismatch"`
    pub kind: String,
    pub message: String,
    pub runtime_id: Option<String>,
    pub project: Option<String>,
    pub task: Option<String>,
    pub candidates: Vec<DeepLinkCandidate>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum DeepLinkResolution {
    #[serde(rename_all = "camelCase")]
    OpenDirect {
        profile_id: String,
        runtime_id: String,
        project: Option<String>,
        task: Option<String>,
    },
    ReturnToOverview(DeeplinkNotice),
}

fn is_safe_node_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 32 || value.eq_ignore_ascii_case("local") {
        return false;
    }
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn is_safe_local_project_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 128 {
        return false;
    }
    if value == "__general__" {
        return true;
    }
    if value.contains("..") || value.contains('/') || value.contains('\\') || value.contains(':') {
        return false;
    }
    value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Validates either a local project ID (`demo`, `__general__`) or an exact single remote-scoped ID (`wsl::demo`).
/// Rejects `local::...`, empty segments, nested `a::b::c`, and path traversal (`..`, `/`, `\`).
pub fn parse_scoped_project_param(value: &str) -> Option<(Option<String>, String)> {
    if value.is_empty()
        || value.len() > 164
        || value.contains("..")
        || value.contains('/')
        || value.contains('\\')
    {
        return None;
    }
    if let Some((node_part, rest)) = value.split_once("::") {
        if rest.contains("::") || !is_safe_node_id(node_part) || !is_safe_local_project_id(rest) {
            return None;
        }
        if rest == "__general__" {
            return None;
        }
        return Some((Some(node_part.to_string()), rest.to_string()));
    }
    if is_safe_local_project_id(value) {
        return Some((None, value.to_string()));
    }
    None
}

fn is_safe_task_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("task-") else {
        return false;
    };
    (6..=24).contains(&rest.len())
        && rest
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

fn parse_valid_runtime_uuid(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let parsed = Uuid::parse_str(trimmed).ok()?;
    Some(parsed.hyphenated().to_string())
}

/// Parses `mangosteen://open?runtime=<uuid>&project=...&task=...` or `mangosteen://task/<taskId>?runtime=...&project=...`.
/// Strictly rejects invalid `runtime` UUIDs, duplicate query parameters, path traversal, and malformed scoped IDs.
pub fn parse_mangosteen_deeplink(raw: &str) -> Option<DeepLinkTarget> {
    let parsed = Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "mangosteen" {
        return None;
    }

    let mut runtime: Option<String> = None;
    let mut project: Option<String> = None;
    let mut task: Option<String> = None;
    let mut seen_runtime = false;
    let mut seen_project = false;
    let mut seen_task = false;

    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "runtime" => {
                if seen_runtime {
                    return None;
                }
                seen_runtime = true;
                runtime = Some(parse_valid_runtime_uuid(&v)?);
            }
            "project" => {
                if seen_project {
                    return None;
                }
                seen_project = true;
                parse_scoped_project_param(&v)?;
                project = Some(v.into_owned());
            }
            "task" => {
                if seen_task {
                    return None;
                }
                seen_task = true;
                if !is_safe_task_id(&v) {
                    return None;
                }
                task = Some(v.into_owned());
            }
            _ => {}
        }
    }

    if task.is_none() && parsed.host_str() == Some("task") {
        let seg = parsed.path().trim_matches('/');
        if is_safe_task_id(seg) {
            task = Some(seg.to_string());
        }
    }

    if runtime.is_none() && project.is_none() && task.is_none() {
        return None;
    }
    Some(DeepLinkTarget {
        runtime,
        project,
        task,
    })
}

impl DeepLinkTarget {
    /// Builds the local detail URL path+query (`/?project=...&task=...`) excluding `runtime`.
    pub fn to_relative_route(&self) -> String {
        let mut params = url::form_urlencoded::Serializer::new(String::new());
        if let Some(p) = &self.project {
            params.append_pair("project", p);
        }
        if let Some(t) = &self.task {
            params.append_pair("task", t);
        }
        let qs = params.finish();
        if qs.is_empty() {
            "/".to_string()
        } else {
            format!("/?{qs}")
        }
    }
}

/// Resolves a parsed deeplink strictly against bound profiles and online workspace snapshots.
/// Never implicitly dials/connects unknown or offline devices; returns `ReturnToOverview` with
/// an actionable notice (and selectable candidates on ambiguity) whenever direct open is unsafe.
pub fn resolve_deeplink(
    target: &DeepLinkTarget,
    profiles: &[HubProfile],
    sources: &[DeepLinkSourceSnapshot],
    node_aliases: &[(String, String, String)],
) -> DeepLinkResolution {
    let find_source = |profile_id: &str| sources.iter().find(|s| s.profile_id == profile_id);

    // Case 1: Explicit `runtime=<uuid>` parameter.
    if let Some(ref rt) = target.runtime {
        let bound_profiles: Vec<&HubProfile> = profiles
            .iter()
            .filter(|p| {
                p.runtime_id
                    .as_deref()
                    .is_some_and(|r| r.eq_ignore_ascii_case(rt))
            })
            .collect();

        if bound_profiles.is_empty() {
            return DeepLinkResolution::ReturnToOverview(DeeplinkNotice {
                kind: "unknown_runtime".to_string(),
                message: format!("未找到已绑定运行时 {rt} 的设备，已返回工作空间总览"),
                runtime_id: Some(rt.clone()),
                project: target.project.clone(),
                task: target.task.clone(),
                candidates: Vec::new(),
            });
        }
        if bound_profiles.len() > 1 {
            let candidates = bound_profiles
                .iter()
                .map(|p| DeepLinkCandidate {
                    profile_id: p.id.clone(),
                    runtime_id: rt.clone(),
                    profile_name: p.name.clone(),
                    project_id: target.project.clone().unwrap_or_default(),
                    task_id: target.task.clone(),
                })
                .collect();
            return DeepLinkResolution::ReturnToOverview(DeeplinkNotice {
                kind: "ambiguous".to_string(),
                message: "多个本地配置关联了同一个运行时，请在工作空间中选择目标设备".to_string(),
                runtime_id: Some(rt.clone()),
                project: target.project.clone(),
                task: target.task.clone(),
                candidates,
            });
        }

        let profile = bound_profiles[0];
        let Some(source) = find_source(&profile.id) else {
            return DeepLinkResolution::ReturnToOverview(DeeplinkNotice {
                kind: "offline".to_string(),
                message: format!(
                    "设备「{}」尚未加入工作空间或未在线，请先在工作空间连接",
                    profile.name
                ),
                runtime_id: Some(rt.clone()),
                project: target.project.clone(),
                task: target.task.clone(),
                candidates: Vec::new(),
            });
        };

        if source.status == DeepLinkSourceStatus::IdentityMismatch {
            return DeepLinkResolution::ReturnToOverview(DeeplinkNotice {
                kind: "identity_mismatch".to_string(),
                message: format!(
                    "设备「{}」存在身份校验冲突，已阻断跳转，请前往连接管理重新绑定",
                    profile.name
                ),
                runtime_id: Some(rt.clone()),
                project: target.project.clone(),
                task: target.task.clone(),
                candidates: Vec::new(),
            });
        }
        if source.status != DeepLinkSourceStatus::Online {
            return DeepLinkResolution::ReturnToOverview(DeeplinkNotice {
                kind: "offline".to_string(),
                message: format!("设备「{}」当前离线，已返回工作空间总览", profile.name),
                runtime_id: Some(rt.clone()),
                project: target.project.clone(),
                task: target.task.clone(),
                candidates: Vec::new(),
            });
        }

        let local_project = match target.project.as_deref() {
            Some(raw_proj) => match parse_scoped_project_param(raw_proj) {
                Some((None, p)) => Some(p),
                Some((Some(_), _)) | None => {
                    return DeepLinkResolution::ReturnToOverview(DeeplinkNotice {
                        kind: "unknown_runtime".to_string(),
                        message: "带 runtime 参数的深链不允许嵌套远端节点前缀，已返回总览"
                            .to_string(),
                        runtime_id: Some(rt.clone()),
                        project: target.project.clone(),
                        task: target.task.clone(),
                        candidates: Vec::new(),
                    });
                }
            },
            None => None,
        };

        return DeepLinkResolution::OpenDirect {
            profile_id: profile.id.clone(),
            runtime_id: rt.clone(),
            project: local_project,
            task: target.task.clone(),
        };
    }

    // Case 2: Legacy scoped project (`wsl::demo`) without `runtime` — resolve via reported `runtimeId` alias!
    if let Some(ref raw_proj) = target.project
        && let Some((Some(node_id), local_project)) = parse_scoped_project_param(raw_proj)
    {
        let mut matched_runtimes: Vec<String> = Vec::new();
        let mut seen_rt: HashSet<String> = HashSet::new();
        for (_src_profile_id, alias_node, alias_rt) in node_aliases {
            if alias_node == &node_id && seen_rt.insert(alias_rt.to_ascii_lowercase()) {
                matched_runtimes.push(alias_rt.clone());
            }
        }

        if matched_runtimes.is_empty() {
            return DeepLinkResolution::ReturnToOverview(DeeplinkNotice {
                kind: "unknown_runtime".to_string(),
                message: format!(
                    "无法将远端节点「{node_id}」映射到已绑定的直连设备（聚合入口离线或未上报 runtimeId），已返回工作空间总览"
                ),
                runtime_id: None,
                project: target.project.clone(),
                task: target.task.clone(),
                candidates: Vec::new(),
            });
        }
        if matched_runtimes.len() > 1 {
            let candidates = matched_runtimes
                .iter()
                .filter_map(|rt| {
                    profiles.iter().find(|p| {
                        p.runtime_id
                            .as_deref()
                            .is_some_and(|r| r.eq_ignore_ascii_case(rt))
                    })
                })
                .map(|p| DeepLinkCandidate {
                    profile_id: p.id.clone(),
                    runtime_id: p.runtime_id.clone().unwrap_or_default(),
                    profile_name: p.name.clone(),
                    project_id: local_project.clone(),
                    task_id: target.task.clone(),
                })
                .collect();
            return DeepLinkResolution::ReturnToOverview(DeeplinkNotice {
                kind: "ambiguous".to_string(),
                message: format!("节点名「{node_id}」对应多个运行时，请手动选择目标设备"),
                runtime_id: None,
                project: Some(local_project),
                task: target.task.clone(),
                candidates,
            });
        }

        let resolved_rt = matched_runtimes[0].clone();
        let delegated = DeepLinkTarget {
            runtime: Some(resolved_rt),
            project: Some(local_project),
            task: target.task.clone(),
        };
        return resolve_deeplink(&delegated, profiles, sources, node_aliases);
    }

    // Case 3: Legacy unscoped link (`project=demo&task=task-abc123` without `runtime`) -> direct open ONLY on unique match!
    let mut matches: Vec<DeepLinkCandidate> = Vec::new();
    for source in sources {
        if source.status != DeepLinkSourceStatus::Online {
            continue;
        }
        let Some(rt) = source.runtime_id.clone() else {
            continue;
        };
        if let Some(ref proj) = target.project {
            let has_proj = source
                .projects
                .iter()
                .any(|p| p.id == *proj && p.online && !p.stale);
            if has_proj {
                matches.push(DeepLinkCandidate {
                    profile_id: source.profile_id.clone(),
                    runtime_id: rt,
                    profile_name: source.name.clone(),
                    project_id: proj.clone(),
                    task_id: target.task.clone(),
                });
            }
        } else if let Some(ref tid) = target.task
            && let Some(item) = source.active_tasks.iter().find(|t| t.task_id == *tid)
        {
            matches.push(DeepLinkCandidate {
                profile_id: source.profile_id.clone(),
                runtime_id: rt,
                profile_name: source.name.clone(),
                project_id: item.project_id.clone(),
                task_id: Some(tid.clone()),
            });
        }
    }

    match matches.len() {
        1 => {
            let m = &matches[0];
            DeepLinkResolution::OpenDirect {
                profile_id: m.profile_id.clone(),
                runtime_id: m.runtime_id.clone(),
                project: Some(m.project_id.clone()),
                task: m.task_id.clone(),
            }
        }
        0 => DeepLinkResolution::ReturnToOverview(DeeplinkNotice {
            kind: "offline".to_string(),
            message: "当前在线设备中未找到该链接对应的项目或任务，已返回工作空间总览".to_string(),
            runtime_id: None,
            project: target.project.clone(),
            task: target.task.clone(),
            candidates: Vec::new(),
        }),
        _ => DeepLinkResolution::ReturnToOverview(DeeplinkNotice {
            kind: "ambiguous".to_string(),
            message: "多个在线设备存在同名项目，请选择要打开的来源设备".to_string(),
            runtime_id: None,
            project: target.project.clone(),
            task: target.task.clone(),
            candidates: matches,
        }),
    }
}
