//! Gitee v5 issue digest & change-detection automation runner.
//!
//! Mirrors `src/hub/automation_gitee.ts` with 100% functional, security, and behavioral parity:
//! - Strict repo slug validation (`is_gitee_repo`) before sending credentials
//! - Insertion-ordered `GiteeSnapshot` keyed by `owner/repo#number` (never trusting upstream URLs)
//! - Exact pagination & header consistency verification (`total_page`, `total_count`, max 100 pages)
//! - Never leaks Bearer tokens or response bodies in error messages or persisted history
//! - Exact Chinese report formatting (overdue, 48h soon, baseline, diffs, removed issues)

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::LazyLock;

use chrono::{DateTime, NaiveDate, TimeZone, Utc};
use mgs_core::validate::{as_safe_int, is_safe_text};
use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use regex::Regex;
use serde::de::{MapAccess, Visitor};
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::types::{AutomationAction, AutomationItem, AutomationItemGroup, AutomationReport};

const PAGE_SIZE: usize = 100;
const PRIORITIES: [&str; 5] = ["未指定", "不重要", "次要", "主要", "严重"];
const HOUR_MS: i64 = 3_600_000;

static BUG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bbug\b|缺陷|漏洞").expect("valid regex"));

static BUG_TITLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[【\[]?(?:bug\b|缺陷|漏洞)").expect("valid regex"));

static ISSUE_NUMBER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9]+$").expect("valid regex"));

static DEADLINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$")
        .expect("valid regex")
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GiteeIssue {
    pub title: String,
    pub group: AutomationItemGroup,
    pub status: String,
    pub priority: usize,
    pub deadline: Option<i64>,
}

/// Insertion-ordered map of `owner/repo#number` -> [`GiteeIssue`], serializing as a plain JSON
/// object identically to TS `Record<string, Issue>` so diff and digest item ordering is preserved.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GiteeSnapshot {
    entries: Vec<(String, GiteeIssue)>,
}

impl GiteeSnapshot {
    pub fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.entries.iter().any(|(k, _)| k == key)
    }

    pub fn get(&self, key: &str) -> Option<&GiteeIssue> {
        self.entries.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    pub fn insert(&mut self, key: String, value: GiteeIssue) -> Option<GiteeIssue> {
        if let Some((_, existing)) = self.entries.iter_mut().find(|(k, _)| *k == key) {
            return Some(std::mem::replace(existing, value));
        }
        self.entries.push((key, value));
        None
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &GiteeIssue)> {
        self.entries.iter().map(|(k, v)| (k.as_str(), v))
    }
}

impl Serialize for GiteeSnapshot {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.entries.len()))?;
        for (k, v) in &self.entries {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}

impl<'de> Deserialize<'de> for GiteeSnapshot {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct SnapshotVisitor;

        impl<'de> Visitor<'de> for SnapshotVisitor {
            type Value = GiteeSnapshot;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a JSON object mapping owner/repo#number to GiteeIssue")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Self::Value, A::Error> {
                let mut snapshot = GiteeSnapshot::new();
                while let Some((k, v)) = access.next_entry::<String, GiteeIssue>()? {
                    snapshot.insert(k, v);
                }
                Ok(snapshot)
            }
        }

        deserializer.deserialize_map(SnapshotVisitor)
    }
}

#[derive(Debug, Clone)]
pub struct GiteeHttpRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub redirect_error: bool,
}

#[derive(Debug, Clone)]
pub struct GiteeHttpResponse {
    pub status: u16,
    /// Header names should be lowercased for case-insensitive lookup.
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

pub type GiteeHttpFuture<'a> =
    Pin<Box<dyn Future<Output = Result<GiteeHttpResponse, String>> + Send + 'a>>;

/// Transport abstraction for Gitee v5 GET calls (allows deterministic mocking in tests).
pub trait GiteeHttpClient: Send + Sync {
    fn send<'a>(&'a self, request: GiteeHttpRequest) -> GiteeHttpFuture<'a>;
}

/// Default production HTTP client using `reqwest` with redirects strictly rejected (`redirect: "error"`).
#[derive(Clone)]
pub struct ReqwestGiteeClient {
    client: reqwest::Client,
}

impl Default for ReqwestGiteeClient {
    fn default() -> Self {
        Self::new()
    }
}

impl ReqwestGiteeClient {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                attempt.error("redirects are disabled for Gitee API requests")
            }))
            .build()
            .expect("valid reqwest client");
        Self { client }
    }
}

impl GiteeHttpClient for ReqwestGiteeClient {
    fn send<'a>(&'a self, request: GiteeHttpRequest) -> GiteeHttpFuture<'a> {
        Box::pin(async move {
            let mut req = self.client.get(&request.url);
            for (k, v) in &request.headers {
                req = req.header(k, v);
            }
            let resp = req.send().await.map_err(|err| err.to_string())?;
            let status = resp.status().as_u16();
            let mut headers = HashMap::new();
            for (k, v) in resp.headers() {
                if let Ok(val) = v.to_str() {
                    headers.insert(k.as_str().to_ascii_lowercase(), val.to_string());
                }
            }
            let body = resp.bytes().await.map_err(|err| err.to_string())?.to_vec();
            Ok(GiteeHttpResponse {
                status,
                headers,
                body,
            })
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GiteeQueryOutput {
    pub report: AutomationReport,
    pub snapshot: GiteeSnapshot,
    pub notify: bool,
}

/// Validates a Gitee repository slug `owner/repo`.
/// Exact mirror of `/^(?!\.{1,2}\/)[\w.-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/`.
pub fn is_gitee_repo(value: &str) -> bool {
    let mut parts = value.split('/');
    let (Some(owner), Some(repo), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    is_valid_gitee_segment(owner) && is_valid_gitee_segment(repo)
}

fn is_valid_gitee_segment(seg: &str) -> bool {
    if seg.is_empty() || seg.len() > 100 || seg == "." || seg == ".." {
        return false;
    }
    seg.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn require_data(ok: bool) -> MangosteenResult<()> {
    if ok {
        Ok(())
    } else {
        Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "Gitee 返回的数据不完整或格式有误",
        ))
    }
}

fn page_count(
    headers: &HashMap<String, String>,
    name: &str,
    expected: Option<usize>,
) -> MangosteenResult<Option<usize>> {
    let raw = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str());
    let Some(raw) = raw else {
        return Ok(expected);
    };
    require_data(!raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()))?;
    let value: usize = raw.parse().map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "Gitee 返回的数据不完整或格式有误",
        )
    })?;
    require_data(value <= (mgs_core::validate::MAX_SAFE_INT as usize))?;
    require_data(expected.is_none() || expected == Some(value))?;
    Ok(Some(value))
}

fn parse_deadline(value: Option<&Value>) -> MangosteenResult<Option<i64>> {
    let Some(val) = value else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let Some(s) = val.as_str() else {
        require_data(false)?;
        unreachable!()
    };
    require_data(DEADLINE_RE.is_match(s))?;

    // Validate calendar date (rejects invalid dates like 2026-02-30).
    let date_prefix = &s[..10];
    let parsed_date = NaiveDate::parse_from_str(date_prefix, "%Y-%m-%d").map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "Gitee 返回的数据不完整或格式有误",
        )
    })?;
    require_data(parsed_date.format("%Y-%m-%d").to_string() == date_prefix)?;

    // Date-only deadlines last through the specified day in China (+08:00), independent of Hub TZ.
    let rfc3339 = if s.len() == 10 {
        format!("{s}T23:59:59.999+08:00")
    } else {
        s.to_string()
    };
    let parsed = DateTime::parse_from_rfc3339(&rfc3339).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "Gitee 返回的数据不完整或格式有误",
        )
    })?;
    Ok(Some(parsed.timestamp_millis()))
}

fn format_deadline(time: Option<i64>) -> String {
    let Some(ms) = time else {
        return "未设置".to_string();
    };
    let Some(dt) = Utc.timestamp_millis_opt(ms + 8 * HOUR_MS).single() else {
        return "未设置".to_string();
    };
    let iso = dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    if iso.ends_with("T23:59:59.999Z") {
        iso[..10].to_string()
    } else {
        iso[..19].replace('T', " ")
    }
}

fn is_bug(row: &serde_json::Map<String, Value>, title: &str) -> MangosteenResult<bool> {
    let labels = match row.get("labels") {
        None | Some(Value::Null) => None,
        Some(Value::Array(arr)) => Some(arr),
        Some(_) => {
            require_data(false)?;
            unreachable!()
        }
    };

    if let Some(Value::Object(type_obj)) = row.get("issue_type_detail") {
        if let Some(ident) = type_obj.get("ident").and_then(Value::as_str)
            && BUG_RE.is_match(ident)
        {
            return Ok(true);
        }
        if let Some(t) = type_obj.get("title").and_then(Value::as_str)
            && BUG_RE.is_match(t)
        {
            return Ok(true);
        }
    }
    if let Some(issue_type) = row.get("issue_type").and_then(Value::as_str)
        && BUG_RE.is_match(issue_type)
    {
        return Ok(true);
    }
    if let Some(arr) = labels {
        for label in arr {
            if let Some(name) = label
                .as_object()
                .and_then(|o| o.get("name"))
                .and_then(Value::as_str)
                && BUG_RE.is_match(name)
            {
                return Ok(true);
            }
        }
    }
    Ok(BUG_TITLE_RE.is_match(title))
}

fn collect_issue(
    snapshot: &mut GiteeSnapshot,
    repo: &str,
    state: &str,
    login: &str,
    row: &Value,
) -> MangosteenResult<()> {
    let Some(obj) = row.as_object() else {
        return require_data(false);
    };
    let Some(row_state) = obj.get("state").and_then(Value::as_str) else {
        return require_data(false);
    };
    require_data(matches!(
        row_state,
        "open" | "progressing" | "closed" | "rejected"
    ))?;

    let assignee = obj.get("assignee");
    if row_state != state || matches!(assignee, Some(Value::Null)) {
        return Ok(());
    }
    let Some(assignee_login) = assignee
        .and_then(Value::as_object)
        .and_then(|a| a.get("login"))
        .and_then(Value::as_str)
    else {
        return require_data(false);
    };
    if !assignee_login.eq_ignore_ascii_case(login) {
        return Ok(());
    }

    let number = obj.get("number").and_then(Value::as_str);
    let title_val = obj.get("title").unwrap_or(&Value::Null);
    require_data(
        number.is_some_and(|n| ISSUE_NUMBER_RE.is_match(n)) && is_safe_text(title_val, 4096, false),
    )?;
    let number = number.expect("validated above");
    let title = title_val.as_str().expect("validated above").to_string();

    let priority: usize = match obj.get("priority") {
        None | Some(Value::Null) => 0,
        Some(v) => {
            let p = as_safe_int(v).ok_or_else(|| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    "Gitee 返回的数据不完整或格式有误",
                )
            })?;
            require_data(p >= 0 && (p as usize) < PRIORITIES.len())?;
            p as usize
        }
    };

    let key = format!("{repo}#{number}");
    if snapshot.contains_key(&key) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            "Gitee 分页结果重复，请重新查询",
        ));
    }

    let status_base = if state == "open" {
        "待办"
    } else {
        "进行中"
    };
    let custom_val = match obj.get("issue_state_detail") {
        Some(Value::Object(detail)) => detail.get("title"),
        _ => obj.get("issue_state"),
    };
    let custom = match custom_val {
        None | Some(Value::Null) => None,
        Some(v) => {
            require_data(is_safe_text(v, 256, false))?;
            v.as_str()
        }
    };
    let status = match custom {
        Some(c) if c != status_base && c != format!("{status_base}的") => {
            format!("{status_base}（{c}）")
        }
        _ => status_base.to_string(),
    };

    let group = if is_bug(obj, &title)? {
        AutomationItemGroup::Bug
    } else {
        AutomationItemGroup::Requirement
    };
    let deadline = parse_deadline(obj.get("deadline"))?;

    snapshot.insert(
        key,
        GiteeIssue {
            title,
            group,
            status,
            priority,
            deadline,
        },
    );
    Ok(())
}

pub fn make_gitee_report(
    digest: bool,
    snapshot: &GiteeSnapshot,
    previous: Option<&GiteeSnapshot>,
    now: i64,
) -> (AutomationReport, bool) {
    let mut items = Vec::new();
    let mut bugs = 0usize;
    let mut overdue = 0usize;
    let mut soon = 0usize;

    for (key, issue) in snapshot.iter() {
        let old = previous.and_then(|p| p.get(key));
        let status_changed = old.is_some_and(|o| o.status != issue.status);
        let priority_changed = old.is_some_and(|o| o.priority != issue.priority);
        let due_changed = old.is_some_and(|o| o.deadline != issue.deadline);

        if !digest && old.is_some() && !status_changed && !priority_changed && !due_changed {
            continue;
        }
        if issue.group == AutomationItemGroup::Bug {
            bugs += 1;
        }
        let mut details = vec![key.to_string()];
        if previous.is_some() && old.is_none() {
            details.push("新分配".to_string());
        }
        if let Some(o) = old
            && status_changed
        {
            details.push(format!("状态：{} → {}", o.status, issue.status));
        } else {
            details.push(issue.status.clone());
        }
        if let Some(o) = old
            && priority_changed
        {
            details.push(format!(
                "优先级：{} → {}",
                PRIORITIES[o.priority], PRIORITIES[issue.priority]
            ));
        } else {
            details.push(format!("优先级：{}", PRIORITIES[issue.priority]));
        }
        if issue.deadline.is_some() || due_changed {
            if let Some(o) = old
                && due_changed
            {
                details.push(format!(
                    "截止：{} → {}",
                    format_deadline(o.deadline),
                    format_deadline(issue.deadline)
                ));
            } else {
                details.push(format!("截止：{}", format_deadline(issue.deadline)));
            }
            if let Some(dl) = issue.deadline {
                if dl < now {
                    details.push("已逾期".to_string());
                    overdue += 1;
                } else if dl <= now + 48 * HOUR_MS {
                    details.push("即将到期".to_string());
                    soon += 1;
                }
            }
        }
        items.push(AutomationItem {
            title: issue.title.clone(),
            group: issue.group,
            url: format!("https://gitee.com/{}", key.replacen('#', "/issues/", 1)),
            detail: details.join(" · "),
        });
    }

    if !digest && let Some(prev) = previous {
        for (key, old_issue) in prev.iter() {
            if snapshot.contains_key(key) {
                continue;
            }
            items.push(AutomationItem {
                title: old_issue.title.clone(),
                group: old_issue.group,
                url: format!("https://gitee.com/{}", key.replacen('#', "/issues/", 1)),
                detail: format!("{key} · 已移出（可能已关闭、拒绝或转派）"),
            });
        }
        let summary = if !items.is_empty() {
            format!("自上次成功查询以来，{} 项有变化", items.len())
        } else {
            "自上次成功查询以来无变化".to_string()
        };
        let notify = !items.is_empty();
        return (
            AutomationReport {
                summary,
                items: Some(items),
                text: None,
            },
            notify,
        );
    }

    let counts = format!(
        "我负责的未关闭事项：需求 {} 项，Bug {} 项；已逾期 {} 项，48 小时内到期 {} 项",
        items.len().saturating_sub(bugs),
        bugs,
        overdue,
        soon
    );
    let summary = if digest {
        counts
    } else {
        format!("首次查询已建立基线，不发送提醒。{counts}")
    };
    (
        AutomationReport {
            summary,
            items: Some(items),
            text: None,
        },
        digest,
    )
}

pub async fn query_gitee(
    action: &AutomationAction,
    token: &str,
    previous: Option<&GiteeSnapshot>,
    now: i64,
    cancel: CancellationToken,
    client: &dyn GiteeHttpClient,
) -> MangosteenResult<GiteeQueryOutput> {
    let (is_digest, repos) = match action {
        AutomationAction::Digest { repos } => (true, repos),
        AutomationAction::Changes { repos } => (false, repos),
        AutomationAction::Ask { .. } => {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "未知的自动化操作",
            ));
        }
    };

    if token.trim().is_empty() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "请提供 Gitee 私人令牌",
        ));
    }
    if repos.is_empty() || !repos.iter().all(|r| is_gitee_repo(r)) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "请填写有效的 Gitee 仓库路径（owner/repo）",
        ));
    }

    let headers = vec![
        ("Authorization".to_string(), format!("Bearer {token}")),
        ("Accept".to_string(), "application/json".to_string()),
    ];

    let get = |path: String| {
        let headers = headers.clone();
        let cancel = cancel.clone();
        async move {
            if cancel.is_cancelled() {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    "Gitee 查询超时或已取消",
                ));
            }
            let req = GiteeHttpRequest {
                url: format!("https://gitee.com/api/v5/{path}"),
                method: "GET".to_string(),
                headers,
                redirect_error: true,
            };
            let resp = tokio::select! {
                _ = cancel.cancelled() => {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        "Gitee 查询超时或已取消",
                    ));
                }
                res = client.send(req) => {
                    res.map_err(|_| {
                        // Fetch errors and response bodies can contain credentials. Never persist them.
                        MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            if cancel.is_cancelled() {
                                "Gitee 查询超时或已取消"
                            } else {
                                "无法连接 Gitee，请检查网络"
                            },
                        )
                    })?
                }
            };

            if resp.status != 200 {
                let hint = if resp.status == 429 {
                    "请求过于频繁，请稍后重试"
                } else if resp.status >= 500 {
                    "请稍后重试"
                } else {
                    "请检查令牌、仓库路径和访问权限"
                };
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("Gitee 查询失败（HTTP {}），{hint}", resp.status),
                ));
            }

            let data: Value = serde_json::from_slice(&resp.body).map_err(|_| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    if cancel.is_cancelled() {
                        "Gitee 查询超时或已取消"
                    } else {
                        "无法读取 Gitee 返回的数据"
                    },
                )
            })?;
            Ok((data, resp.headers))
        }
    };

    let (user_val, _) = get("user".to_string()).await?;
    let user_login = user_val
        .as_object()
        .and_then(|o| o.get("login"))
        .filter(|v| is_safe_text(v, 256, false))
        .and_then(Value::as_str);
    require_data(user_login.is_some())?;
    let user_login = user_login.expect("validated above").to_string();

    let mut snapshot = GiteeSnapshot::new();
    let mut seen_repos = HashSet::new();

    for repo in repos {
        if !seen_repos.insert(repo.as_str()) {
            continue;
        }
        for state in ["open", "progressing"] {
            let mut count = 0usize;
            let mut total: Option<usize> = None;
            let mut pages: Option<usize> = None;
            for page in 1usize.. {
                if page > 100 {
                    return Err(MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        "Gitee 返回的事项过多，请缩小查询范围",
                    ));
                }
                let mut qs = url::form_urlencoded::Serializer::new(String::new());
                qs.append_pair("assignee", &user_login)
                    .append_pair("state", state)
                    .append_pair("sort", "created")
                    .append_pair("direction", "asc")
                    .append_pair("per_page", &PAGE_SIZE.to_string())
                    .append_pair("page", &page.to_string());
                let query_str = qs.finish();

                let (data, resp_headers) = get(format!("repos/{repo}/issues?{query_str}")).await?;
                let Some(arr) = data.as_array() else {
                    require_data(false)?;
                    unreachable!()
                };
                require_data(arr.len() <= PAGE_SIZE)?;
                for row in arr {
                    collect_issue(&mut snapshot, repo, state, &user_login, row)?;
                }
                count += arr.len();
                pages = page_count(&resp_headers, "total_page", pages)?;
                total = page_count(&resp_headers, "total_count", total)?;
                let more = if let Some(p) = pages {
                    page < p
                } else if let Some(t) = total {
                    count < t
                } else {
                    arr.len() == PAGE_SIZE
                };
                require_data(pages != Some(0) || count == 0)?;
                require_data(
                    total.is_none()
                        || total.is_some_and(|t| if more { count < t } else { count == t }),
                )?;
                if !more {
                    break;
                }
                require_data(!arr.is_empty())?;
            }
        }
    }

    let (report, notify) = make_gitee_report(is_digest, &snapshot, previous, now);
    Ok(GiteeQueryOutput {
        report,
        snapshot,
        notify,
    })
}
