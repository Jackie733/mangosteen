use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeepLinkTarget {
    pub project: Option<String>,
    pub task: Option<String>,
}

fn is_safe_project_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 128 {
        return false;
    }
    if value == "__general__" {
        return true;
    }
    value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'))
}

fn is_safe_task_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("task-") else {
        return false;
    };
    (6..=24).contains(&rest.len()) && rest.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// Parses `mangosteen://open?project=...&task=...` or `mangosteen://task/<taskId>?project=...`.
pub fn parse_mangosteen_deeplink(raw: &str) -> Option<DeepLinkTarget> {
    let parsed = Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "mangosteen" {
        return None;
    }
    let mut project: Option<String> = None;
    let mut task: Option<String> = None;

    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "project" if is_safe_project_id(&v) => project = Some(v.into_owned()),
            "task" if is_safe_task_id(&v) => task = Some(v.into_owned()),
            _ => {}
        }
    }

    if task.is_none() && parsed.host_str() == Some("task") {
        let seg = parsed.path().trim_matches('/');
        if is_safe_task_id(seg) {
            task = Some(seg.to_string());
        }
    }

    if project.is_none() && task.is_none() {
        return None;
    }
    Some(DeepLinkTarget { project, task })
}

impl DeepLinkTarget {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_open_and_task_deeplinks_and_rejects_malicious_inputs() {
        let t1 = parse_mangosteen_deeplink("mangosteen://open?project=wsl::demo-1&task=task-abc12345").unwrap();
        assert_eq!(t1.project.as_deref(), Some("wsl::demo-1"));
        assert_eq!(t1.task.as_deref(), Some("task-abc12345"));
        assert_eq!(t1.to_relative_route(), "/?project=wsl%3A%3Ademo-1&task=task-abc12345");

        let t2 = parse_mangosteen_deeplink("mangosteen://task/task-deadbeef?project=__general__").unwrap();
        assert_eq!(t2.project.as_deref(), Some("__general__"));
        assert_eq!(t2.task.as_deref(), Some("task-deadbeef"));

        assert!(parse_mangosteen_deeplink("https://evil.com/?task=task-abc12345").is_none());
        assert!(parse_mangosteen_deeplink("mangosteen://open?project=../etc&task=bad").is_none());
    }
}
