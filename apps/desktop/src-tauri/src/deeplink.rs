use crate::profiles::HubProfile;
use crate::registry::{ConnectionStatus, WorkspaceSourceSnapshot};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use url::Url;
use uuid::Uuid;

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeepLinkResolution {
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
    if value.is_empty() || value.len() > 164 || value.contains("..") || value.contains('/') || value.contains('\\') {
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
                if parse_scoped_project_param(&v).is_none() {
                    return None;
                }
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
    sources: &[WorkspaceSourceSnapshot],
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
                message: format!("设备「{}」尚未加入工作空间或未在线，请先在工作空间连接", profile.name),
                runtime_id: Some(rt.clone()),
                project: target.project.clone(),
                task: target.task.clone(),
                candidates: Vec::new(),
            });
        };

        if source.status == ConnectionStatus::IdentityMismatch {
            return DeepLinkResolution::ReturnToOverview(DeeplinkNotice {
                kind: "identity_mismatch".to_string(),
                message: format!("设备「{}」存在身份校验冲突，已阻断跳转，请前往连接管理重新绑定", profile.name),
                runtime_id: Some(rt.clone()),
                project: target.project.clone(),
                task: target.task.clone(),
                candidates: Vec::new(),
            });
        }
        if source.status != ConnectionStatus::Online {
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
                        message: "带 runtime 参数的深链不允许嵌套远端节点前缀，已返回总览".to_string(),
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

    // Case 2: Legacy scoped project (`wsl::demo`) without `runtime` — resolve via Ubuntu-reported `runtimeId` alias!
    if let Some(ref raw_proj) = target.project {
        if let Some((Some(node_id), local_project)) = parse_scoped_project_param(raw_proj) {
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
    }

    // Case 3: Legacy unscoped link (`project=demo&task=task-abc123` without `runtime`) -> direct open ONLY on unique match!
    let mut matches: Vec<DeepLinkCandidate> = Vec::new();
    for source in sources {
        if source.status != ConnectionStatus::Online {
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
        } else if let Some(ref tid) = target.task {
            if let Some(item) = source
                .inbox
                .all_active
                .iter()
                .find(|t| t.task_id == *tid)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profiles::HubProfileKind;
    use crate::provisioner::WslKeepaliveStatus;
    use crate::registry::{
        DirectConnectionStatus, LocalServiceStatus, MobileExportStatus, WorkspaceInboxSnapshot,
        WorkspaceProjectSummary,
    };

    fn make_profile(id: &str, name: &str, rt: Option<&str>) -> HubProfile {
        HubProfile {
            id: id.into(),
            name: name.into(),
            url: "http://127.0.0.1:4318".into(),
            kind: HubProfileKind::ManualUrl,
            wsl_distro: None,
            ssh_target: None,
            ssh_remote_port: None,
            use_ssh_tunnel: false,
            runtime_id: rt.map(ToString::to_string),
            include_in_workspace: true,
            wsl_keepalive_enabled: false,
            fallback_bridge_port: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    fn make_source(
        profile_id: &str,
        name: &str,
        rt: &str,
        status: ConnectionStatus,
        project_ids: &[&str],
    ) -> WorkspaceSourceSnapshot {
        WorkspaceSourceSnapshot {
            profile_id: profile_id.into(),
            runtime_id: Some(rt.into()),
            observed_runtime_id: None,
            name: name.into(),
            kind: HubProfileKind::ManualUrl,
            url: "http://127.0.0.1:4318".into(),
            wsl_distro: None,
            ssh_target: None,
            use_ssh_tunnel: false,
            generation: 1,
            status,
            stale: false,
            last_seen_at: Some(1000),
            error: None,
            hub_version: Some("7.2.0".into()),
            capabilities: vec!["scope-local".into()],
            bridge_url: None,
            legacy_aggregated_url: None,
            api_base_url: format!("http://127.0.0.1:43180/p/{profile_id}"),
            aggregated_api_base_url: format!("http://127.0.0.1:43180/agg/{profile_id}"),
            local_service_status: LocalServiceStatus::default(),
            direct_status: DirectConnectionStatus {
                state: status,
                detail: None,
                via: "loopback".into(),
            },
            mobile_export_status: MobileExportStatus::default(),
            keepalive_status: WslKeepaliveStatus::default(),
            projects: project_ids
                .iter()
                .map(|pid| WorkspaceProjectSummary {
                    profile_id: profile_id.into(),
                    runtime_id: Some(rt.into()),
                    profile_name: name.into(),
                    id: (*pid).into(),
                    name: (*pid).into(),
                    root: format!("/code/{pid}"),
                    is_general: *pid == "__general__",
                    initialized: true,
                    is_git_repo: true,
                    open_count: 1,
                    attention_count: 0,
                    running_count: 0,
                    online: status == ConnectionStatus::Online,
                    stale: status != ConnectionStatus::Online,
                })
                .collect(),
            inbox: WorkspaceInboxSnapshot::default(),
            tasks: vec![],
            elicitations: vec![],
        }
    }

    #[test]
    fn parses_runtime_and_legacy_deeplinks_and_rejects_malicious_or_duplicate_params() {
        let rt = "11111111-1111-4111-8111-111111111111";
        let t1 = parse_mangosteen_deeplink(&format!(
            "mangosteen://open?runtime={rt}&project=demo&task=task-abc12345"
        ))
        .unwrap();
        assert_eq!(t1.runtime.as_deref(), Some(rt));
        assert_eq!(t1.project.as_deref(), Some("demo"));
        assert_eq!(t1.task.as_deref(), Some("task-abc12345"));
        assert_eq!(t1.to_relative_route(), "/?project=demo&task=task-abc12345");

        let t2 = parse_mangosteen_deeplink("mangosteen://open?project=wsl::demo-1&task=task-abc12345").unwrap();
        assert_eq!(t2.runtime, None);
        assert_eq!(t2.project.as_deref(), Some("wsl::demo-1"));

        let t3 = parse_mangosteen_deeplink("mangosteen://task/task-deadbeef?project=__general__").unwrap();
        assert_eq!(t3.project.as_deref(), Some("__general__"));
        assert_eq!(t3.task.as_deref(), Some("task-deadbeef"));

        // Reject invalid runtime UUID, duplicate params, local:: prefix, nested prefixes, and traversal!
        assert!(parse_mangosteen_deeplink("mangosteen://open?runtime=not-a-uuid&project=demo").is_none());
        assert!(parse_mangosteen_deeplink("mangosteen://open?project=a&project=b").is_none());
        assert!(parse_mangosteen_deeplink("mangosteen://open?project=local::demo&task=task-abc12345").is_none());
        assert!(parse_mangosteen_deeplink("mangosteen://open?project=a::b::c&task=task-abc12345").is_none());
        assert!(parse_mangosteen_deeplink("mangosteen://open?project=::demo&task=task-abc12345").is_none());
        assert!(parse_mangosteen_deeplink("mangosteen://open?project=wsl::&task=task-abc12345").is_none());
        assert!(parse_mangosteen_deeplink("mangosteen://open?project=../etc&task=task-abc12345").is_none());
        assert!(parse_mangosteen_deeplink("https://evil.com/?task=task-abc12345").is_none());
    }

    #[test]
    fn resolves_runtime_bound_wsl_alias_and_ambiguous_legacy_deeplinks_safely() {
        let rt_wsl = "11111111-1111-4111-8111-111111111111";
        let rt_ubu = "22222222-2222-4222-8222-222222222222";
        let rt_off = "33333333-3333-4333-8333-333333333333";

        let profiles = vec![
            make_profile("p-wsl", "WSL", Some(rt_wsl)),
            make_profile("p-ubuntu", "Ubuntu", Some(rt_ubu)),
            make_profile("p-off", "OfflineBox", Some(rt_off)),
        ];
        let sources = vec![
            make_source("p-wsl", "WSL", rt_wsl, ConnectionStatus::Online, &["demo", "wsl-only"]),
            make_source("p-ubuntu", "Ubuntu", rt_ubu, ConnectionStatus::Online, &["demo", "ubu-only"]),
            make_source("p-off", "OfflineBox", rt_off, ConnectionStatus::Offline, &["off-proj"]),
        ];
        let aliases = vec![("p-ubuntu".into(), "wsl".into(), rt_wsl.into())];

        // 1. Explicit runtime opens directly on bound online profile.
        let direct = parse_mangosteen_deeplink(&format!(
            "mangosteen://open?runtime={rt_wsl}&project=demo&task=task-abc123"
        ))
        .unwrap();
        assert_eq!(
            resolve_deeplink(&direct, &profiles, &sources, &aliases),
            DeepLinkResolution::OpenDirect {
                profile_id: "p-wsl".into(),
                runtime_id: rt_wsl.into(),
                project: Some("demo".into()),
                task: Some("task-abc123".into()),
            }
        );

        // 2. Unknown runtime returns to overview without implicit connect.
        let unknown = parse_mangosteen_deeplink(
            "mangosteen://open?runtime=99999999-9999-4999-8999-999999999999&project=demo",
        )
        .unwrap();
        match resolve_deeplink(&unknown, &profiles, &sources, &aliases) {
            DeepLinkResolution::ReturnToOverview(n) => assert_eq!(n.kind, "unknown_runtime"),
            other => panic!("expected unknown_runtime notice, got {other:?}"),
        }

        // 3. Offline runtime returns to overview without implicit connect.
        let offline = parse_mangosteen_deeplink(&format!(
            "mangosteen://open?runtime={rt_off}&project=off-proj"
        ))
        .unwrap();
        match resolve_deeplink(&offline, &profiles, &sources, &aliases) {
            DeepLinkResolution::ReturnToOverview(n) => assert_eq!(n.kind, "offline"),
            other => panic!("expected offline notice, got {other:?}"),
        }

        // 4. Legacy `wsl::demo` resolves via Ubuntu's reported `runtimeId` alias straight to WSL direct detail!
        let scoped = parse_mangosteen_deeplink("mangosteen://open?project=wsl::demo&task=task-abc123").unwrap();
        assert_eq!(
            resolve_deeplink(&scoped, &profiles, &sources, &aliases),
            DeepLinkResolution::OpenDirect {
                profile_id: "p-wsl".into(),
                runtime_id: rt_wsl.into(),
                project: Some("demo".into()),
                task: Some("task-abc123".into()),
            }
        );

        // 5. Legacy unscoped link with UNIQUE match (`wsl-only`) opens directly.
        let unique = parse_mangosteen_deeplink("mangosteen://open?project=wsl-only&task=task-abc123").unwrap();
        assert_eq!(
            resolve_deeplink(&unique, &profiles, &sources, &aliases),
            DeepLinkResolution::OpenDirect {
                profile_id: "p-wsl".into(),
                runtime_id: rt_wsl.into(),
                project: Some("wsl-only".into()),
                task: Some("task-abc123".into()),
            }
        );

        // 6. Legacy unscoped link with AMBIGUOUS match (`demo` on both WSL & Ubuntu) returns to overview with 2 candidates!
        let ambiguous = parse_mangosteen_deeplink("mangosteen://open?project=demo&task=task-abc123").unwrap();
        match resolve_deeplink(&ambiguous, &profiles, &sources, &aliases) {
            DeepLinkResolution::ReturnToOverview(n) => {
                assert_eq!(n.kind, "ambiguous");
                assert_eq!(n.candidates.len(), 2);
            }
            other => panic!("expected ambiguous notice, got {other:?}"),
        }
    }
}
