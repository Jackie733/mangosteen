//! GitHub remote URL parsing and `gh` CLI PR inspection/creation helpers.
//!
//! Mirrors `src/core/github.ts`.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

use chrono::DateTime;
use mgs_git::util::{
    canonical_root, is_full_oid, now_ms, sanitize_output, validate_git_branch_name,
};
use mgs_protocol::{
    CiStatus, MangosteenError, MangosteenErrorCode, MangosteenResult, PrState, RemotePrLink,
};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use url::Url;

use crate::shell::which_in_path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GhExecResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GhExecOptions {
    pub cwd: PathBuf,
    pub stdin: Option<String>,
    pub timeout_ms: Option<u64>,
}

pub type WhichGhFn<'a> = dyn Fn() -> Option<String> + Send + Sync + 'a;
pub type RunGhFuture = Pin<Box<dyn Future<Output = Result<GhExecResult, String>> + Send>>;
pub type RunGhFn<'a> = dyn Fn(&str, Vec<String>, GhExecOptions) -> RunGhFuture + Send + Sync + 'a;

#[derive(Default)]
pub struct GitHubCommandDeps<'a> {
    pub which_gh: Option<&'a WhichGhFn<'a>>,
    pub run_gh: Option<&'a RunGhFn<'a>>,
}

#[derive(Debug, Clone)]
pub struct CreateOrUpdateGitHubPrInput<'a> {
    pub root: &'a Path,
    pub repo: &'a str,
    pub head_branch: &'a str,
    pub base_branch: &'a str,
    pub title: &'a str,
    pub body: Option<&'a str>,
    pub default_create_body: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateOrUpdatePrResult {
    pub pr: RemotePrLink,
    pub created: bool,
}

fn error_with_key(
    code: MangosteenErrorCode,
    message: impl Into<String>,
    key: &str,
    params: Option<Value>,
) -> MangosteenError {
    let mut details = Map::new();
    details.insert("messageKey".to_string(), Value::String(key.to_string()));
    if let Some(p) = params {
        details.insert("messageParams".to_string(), p);
    }
    MangosteenError::with_details(code, message, details)
}

/// Validates and trims a GitHub `owner/repo` slug (parity with `validateGitHubRepoSlug`).
pub fn validate_github_repo_slug(repo: &str) -> MangosteenResult<String> {
    static REPO_RE: OnceLock<Regex> = OnceLock::new();
    let re = REPO_RE
        .get_or_init(|| Regex::new(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$").unwrap());
    let trimmed = repo.trim();
    if !re.is_match(trimmed) {
        return Err(error_with_key(
            MangosteenErrorCode::InvalidInput,
            format!("无效的 GitHub 仓库标识（应为 owner/repo）: {repo}"),
            "github.errInvalidRepo",
            Some(json!({ "repo": repo })),
        ));
    }
    Ok(trimmed.to_string())
}

fn default_which_gh() -> Option<String> {
    if let Some(found) = which_in_path("gh") {
        return Some(found);
    }
    for candidate in [
        "/home/linuxbrew/.linuxbrew/bin/gh",
        "/opt/homebrew/bin/gh",
        "/usr/local/bin/gh",
        "/usr/bin/gh",
    ] {
        if Path::new(candidate).exists() {
            return Some(candidate.to_string());
        }
    }
    None
}

async fn default_run_gh(
    gh_bin: &str,
    args: Vec<String>,
    options: GhExecOptions,
) -> Result<GhExecResult, String> {
    let mut cmd = Command::new(gh_bin);
    cmd.args(&args)
        .current_dir(&options.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        if let Some(input) = options.stdin {
            let _ = stdin.write_all(input.as_bytes()).await;
        }
        let _ = stdin.shutdown().await;
    }
    let timeout = Duration::from_millis(options.timeout_ms.unwrap_or(25_000));
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| "gh command timed out".to_string())?
        .map_err(|e| e.to_string())?;
    Ok(GhExecResult {
        code: output.status.code().unwrap_or(1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

fn resolve_gh_bin(deps: Option<&GitHubCommandDeps<'_>>) -> MangosteenResult<String> {
    let found = match deps.and_then(|d| d.which_gh) {
        Some(f) => f(),
        None => default_which_gh(),
    };
    found.ok_or_else(|| {
        error_with_key(
            MangosteenErrorCode::ExecutionFailed,
            "未在本机检测到 GitHub CLI (gh)，请先安装并执行 gh auth login",
            "github.errGhMissing",
            None,
        )
    })
}

async fn invoke_gh(
    gh_bin: &str,
    args: Vec<String>,
    options: GhExecOptions,
    deps: Option<&GitHubCommandDeps<'_>>,
) -> MangosteenResult<GhExecResult> {
    let res = match deps.and_then(|d| d.run_gh) {
        Some(f) => f(gh_bin, args, options).await,
        None => default_run_gh(gh_bin, args, options).await,
    };
    res.map_err(|e| MangosteenError::new(MangosteenErrorCode::ExecutionFailed, e))
}

/// Extracts canonical `"owner/repo"` from SSH or HTTPS GitHub remote URLs, or `None` if non-GitHub.
pub fn parse_github_repo_from_remote_url(remote_url: Option<&str>) -> Option<String> {
    static SCP_RE: OnceLock<Regex> = OnceLock::new();
    static SEG_RE: OnceLock<Regex> = OnceLock::new();

    let raw = remote_url?.trim();
    if raw.is_empty() {
        return None;
    }

    let scp_re = SCP_RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:ssh://)?git@github\.com[:/]([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/?$",
        )
        .unwrap()
    });
    if let Some(caps) = scp_re.captures(raw) {
        return Some(format!("{}/{}", &caps[1], &caps[2]));
    }

    let parsed = Url::parse(raw).ok()?;
    if parsed.host_str()?.eq_ignore_ascii_case("github.com") {
        let trimmed_path = parsed.path().trim_matches('/');
        let segments: Vec<&str> = trimmed_path.split('/').collect();
        if segments.len() == 2 && !segments[0].is_empty() && !segments[1].is_empty() {
            let repo_name = if segments[1].len() >= 4
                && segments[1][segments[1].len() - 4..].eq_ignore_ascii_case(".git")
            {
                &segments[1][..segments[1].len() - 4]
            } else {
                segments[1]
            };
            let seg_re = SEG_RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9_.-]+$").unwrap());
            if seg_re.is_match(segments[0]) && seg_re.is_match(repo_name) {
                return Some(format!("{}/{}", segments[0], repo_name));
            }
        }
    }
    None
}

fn parse_url_last_number(text: &str) -> Option<(String, u64)> {
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    let re = URL_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/(?:issues|pull)/(\d+))",
        )
        .unwrap()
    });
    let caps = re.captures(text)?;
    let num = caps.get(2)?.as_str().parse::<u64>().ok()?;
    if num < 1 {
        return None;
    }
    Some((caps.get(1)?.as_str().to_string(), num))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhPrListItem {
    number: Option<u64>,
    url: Option<String>,
    title: Option<String>,
    base_ref_name: Option<String>,
    head_ref_name: Option<String>,
}

/// Searches for an open GitHub PR matching `head_branch` in `repo`.
pub async fn find_open_pr_for_branch(
    root: impl AsRef<Path>,
    repo: &str,
    head_branch: &str,
    deps: Option<&GitHubCommandDeps<'_>>,
) -> MangosteenResult<Option<RemotePrLink>> {
    let base = canonical_root(root)?;
    let repo = validate_github_repo_slug(repo)?;
    let head_branch = validate_git_branch_name(head_branch)?;
    let gh_bin = resolve_gh_bin(deps)?;

    let res = invoke_gh(
        &gh_bin,
        vec![
            "pr".into(),
            "list".into(),
            "--repo".into(),
            repo,
            "--head".into(),
            head_branch.clone(),
            "--state".into(),
            "open".into(),
            "--json".into(),
            "number,url,title,state,baseRefName,headRefName".into(),
        ],
        GhExecOptions {
            cwd: base,
            stdin: None,
            timeout_ms: None,
        },
        deps,
    )
    .await?;

    if res.code != 0 {
        return Ok(None);
    }

    let Ok(list) = serde_json::from_str::<Vec<GhPrListItem>>(&res.stdout) else {
        return Ok(None);
    };
    let Some(first) = list.into_iter().next() else {
        return Ok(None);
    };
    let (Some(number), Some(url)) = (first.number, first.url) else {
        return Ok(None);
    };
    Ok(Some(RemotePrLink {
        number,
        provider_id: None,
        url,
        title: first.title.unwrap_or_else(|| format!("PR #{number}")),
        head_branch: first.head_ref_name.unwrap_or(head_branch),
        base_branch: first.base_ref_name.unwrap_or_else(|| "main".to_string()),
        state: PrState::Open,
        merged_at: None,
        merge_commit: None,
        head_ref_oid: None,
        ci_status: None,
        ci_failed_names: None,
        last_synced_at: now_ms(),
    }))
}

/// Creates a new GitHub PR or updates an existing open PR for `head_branch`.
pub async fn create_or_update_github_pr(
    input: CreateOrUpdateGitHubPrInput<'_>,
    deps: Option<&GitHubCommandDeps<'_>>,
) -> MangosteenResult<CreateOrUpdatePrResult> {
    let base = canonical_root(input.root)?;
    let repo = validate_github_repo_slug(input.repo)?;
    let head_branch = validate_git_branch_name(input.head_branch)?;
    let base_branch = validate_git_branch_name(input.base_branch)?;
    if head_branch == base_branch {
        return Err(error_with_key(
            MangosteenErrorCode::InvalidInput,
            format!("源分支与目标分支不能同为 {base_branch}，请先创建特性分支"),
            "github.errSameBranch",
            Some(json!({ "baseBranch": base_branch })),
        ));
    }

    static NEWLINES_RE: OnceLock<Regex> = OnceLock::new();
    let nl_re = NEWLINES_RE.get_or_init(|| Regex::new(r"[\r\n]+").unwrap());
    let (sanitized_title, _) = sanitize_output(input.title.trim(), 240);
    let clean_title = nl_re.replace_all(&sanitized_title, " ").trim().to_string();
    if clean_title.is_empty() {
        return Err(error_with_key(
            MangosteenErrorCode::InvalidInput,
            "PR 标题不能为空",
            "github.errPrTitleRequired",
            None,
        ));
    }

    let has_explicit_body = input.body.is_some();
    let raw_body = input
        .body
        .or(input.default_create_body)
        .unwrap_or("")
        .trim();
    let (clean_body, _) = sanitize_output(raw_body, 40_000);

    let gh_bin = resolve_gh_bin(deps)?;
    if let Some(existing) = find_open_pr_for_branch(&base, &repo, &head_branch, deps).await? {
        let mut edit_args = vec![
            "pr".into(),
            "edit".into(),
            existing.number.to_string(),
            "--repo".into(),
            repo,
            "--title".into(),
            clean_title.clone(),
        ];
        if has_explicit_body {
            edit_args.push("--body-file".into());
            edit_args.push("-".into());
        }
        let edit_res = invoke_gh(
            &gh_bin,
            edit_args,
            GhExecOptions {
                cwd: base,
                stdin: has_explicit_body.then_some(clean_body),
                timeout_ms: None,
            },
            deps,
        )
        .await?;
        if edit_res.code != 0 {
            let detail_raw = if !edit_res.stderr.trim().is_empty() {
                edit_res.stderr.trim()
            } else {
                edit_res.stdout.trim()
            };
            let (msg, _) = sanitize_output(detail_raw, 600);
            let (key, params) = if !msg.is_empty() {
                (
                    "github.errEditPrFailedDetail",
                    json!({ "number": existing.number, "detail": msg }),
                )
            } else {
                (
                    "github.errEditPrFailed",
                    json!({ "number": existing.number }),
                )
            };
            return Err(error_with_key(
                MangosteenErrorCode::ExecutionFailed,
                format!(
                    "更新已有 PR #{} 失败: {}",
                    existing.number,
                    if msg.is_empty() { "未知错误" } else { &msg }
                ),
                key,
                Some(params),
            ));
        }
        let mut updated = existing;
        updated.title = clean_title;
        updated.base_branch = base_branch;
        updated.last_synced_at = now_ms();
        return Ok(CreateOrUpdatePrResult {
            pr: updated,
            created: false,
        });
    }

    let res = invoke_gh(
        &gh_bin,
        vec![
            "pr".into(),
            "create".into(),
            "--repo".into(),
            repo.clone(),
            "--base".into(),
            base_branch.clone(),
            "--head".into(),
            head_branch.clone(),
            "--title".into(),
            clean_title.clone(),
            "--body-file".into(),
            "-".into(),
        ],
        GhExecOptions {
            cwd: base.clone(),
            stdin: Some(clean_body),
            timeout_ms: None,
        },
        deps,
    )
    .await?;

    if res.code != 0 {
        let detail_raw = if !res.stderr.trim().is_empty() {
            res.stderr.trim()
        } else {
            res.stdout.trim()
        };
        let (msg, _) = sanitize_output(detail_raw, 800);
        let (key, params) = if !msg.is_empty() {
            (
                "github.errCreatePrFailedDetail",
                Some(json!({ "detail": msg })),
            )
        } else {
            ("github.errCreatePrFailed", None)
        };
        return Err(error_with_key(
            MangosteenErrorCode::ExecutionFailed,
            format!(
                "创建 GitHub PR 失败: {}",
                if msg.is_empty() {
                    "gh pr create 返回非零"
                } else {
                    &msg
                }
            ),
            key,
            params,
        ));
    }

    let combined = format!("{}\n{}", res.stdout, res.stderr);
    if let Some((url, number)) = parse_url_last_number(&combined) {
        return Ok(CreateOrUpdatePrResult {
            pr: RemotePrLink {
                number,
                provider_id: None,
                url,
                title: clean_title,
                head_branch,
                base_branch,
                state: PrState::Open,
                merged_at: None,
                merge_commit: None,
                head_ref_oid: None,
                ci_status: None,
                ci_failed_names: None,
                last_synced_at: now_ms(),
            },
            created: true,
        });
    }

    let Some(viewed) = find_open_pr_for_branch(&base, &repo, &head_branch, deps).await? else {
        return Err(error_with_key(
            MangosteenErrorCode::ExecutionFailed,
            "PR 已提交但无法获取 PR 编号与 URL",
            "github.errCreatePrMissingUrl",
            None,
        ));
    };
    Ok(CreateOrUpdatePrResult {
        pr: viewed,
        created: true,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhMergeCommit {
    oid: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhStatusCheckItem {
    name: Option<String>,
    context: Option<String>,
    status: Option<String>,
    conclusion: Option<String>,
    state: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhPrViewResponse {
    number: Option<u64>,
    url: Option<String>,
    title: Option<String>,
    state: Option<String>,
    merged_at: Option<String>,
    merge_commit: Option<GhMergeCommit>,
    base_ref_name: Option<String>,
    head_ref_name: Option<String>,
    head_ref_oid: Option<String>,
    status_check_rollup: Option<Vec<Value>>,
}

/// Inspects a GitHub PR by number via `gh pr view`, including state, merge commit, head OID, and CI rollup.
pub async fn view_github_pr(
    root: impl AsRef<Path>,
    repo: &str,
    pr_number: u64,
    deps: Option<&GitHubCommandDeps<'_>>,
) -> MangosteenResult<RemotePrLink> {
    let base = canonical_root(root)?;
    let repo = validate_github_repo_slug(repo)?;
    if pr_number < 1 {
        return Err(error_with_key(
            MangosteenErrorCode::InvalidInput,
            format!("无效的 PR 编号: {pr_number}"),
            "github.errInvalidPrNumber",
            Some(json!({ "prNumber": pr_number.to_string() })),
        ));
    }

    let gh_bin = resolve_gh_bin(deps)?;
    let res = invoke_gh(
        &gh_bin,
        vec![
            "pr".into(),
            "view".into(),
            pr_number.to_string(),
            "--repo".into(),
            repo.clone(),
            "--json".into(),
            "number,url,title,state,mergedAt,mergeCommit,baseRefName,headRefName,headRefOid,statusCheckRollup".into(),
        ],
        GhExecOptions {
            cwd: base,
            stdin: None,
            timeout_ms: None,
        },
        deps,
    )
    .await?;

    if res.code != 0 {
        let detail_raw = if !res.stderr.trim().is_empty() {
            res.stderr.trim()
        } else {
            res.stdout.trim()
        };
        let (msg, _) = sanitize_output(detail_raw, 600);
        let (key, params) = if !msg.is_empty() {
            (
                "github.errViewPrFailedDetail",
                json!({ "number": pr_number, "detail": msg }),
            )
        } else {
            ("github.errViewPrFailed", json!({ "number": pr_number }))
        };
        return Err(error_with_key(
            MangosteenErrorCode::ExecutionFailed,
            format!(
                "查询 PR #{pr_number} 状态失败: {}",
                if msg.is_empty() { "未知错误" } else { &msg }
            ),
            key,
            Some(params),
        ));
    }

    let parsed: GhPrViewResponse = serde_json::from_str(&res.stdout).map_err(|_| {
        error_with_key(
            MangosteenErrorCode::ExecutionFailed,
            "无法解析 gh pr view 返回的 JSON",
            "github.errPrJsonInvalid",
            None,
        )
    })?;

    let raw_state = parsed.state.as_deref().unwrap_or("").to_ascii_uppercase();
    let state = match raw_state.as_str() {
        "MERGED" => PrState::Merged,
        "CLOSED" => PrState::Closed,
        _ => PrState::Open,
    };

    let merged_at = parsed.merged_at.as_deref().and_then(|s| {
        if s.is_empty() {
            return None;
        }
        let ts = DateTime::parse_from_rfc3339(s)
            .map(|dt| dt.timestamp_millis())
            .ok()
            .filter(|&v| v != 0)
            .unwrap_or_else(now_ms);
        Some(ts)
    });

    let head_ref_oid = parsed.head_ref_oid.filter(|oid| is_full_oid(oid));

    let merge_commit = parsed
        .merge_commit
        .and_then(|mc| mc.oid)
        .filter(|oid| is_full_oid(oid));

    let mut ci_status: Option<CiStatus> = None;
    let mut ci_failed_names: Vec<String> = Vec::new();
    if let Some(rollup) = parsed.status_check_rollup
        && !rollup.is_empty()
    {
        let mut has_pending = false;
        let mut has_success = false;
        for raw_item in rollup {
            if !raw_item.is_object() {
                continue;
            }
            let Ok(item) = serde_json::from_value::<GhStatusCheckItem>(raw_item) else {
                continue;
            };
            let check_name = item
                .name
                .as_deref()
                .filter(|s| !s.is_empty())
                .or_else(|| item.context.as_deref().filter(|s| !s.is_empty()))
                .unwrap_or("CI")
                .trim()
                .to_string();
            let conclusion = item
                .conclusion
                .as_deref()
                .unwrap_or("")
                .to_ascii_uppercase();
            let check_status = item.status.as_deref().unwrap_or("").to_ascii_uppercase();
            let ctx_state = item.state.as_deref().unwrap_or("").to_ascii_uppercase();

            if matches!(
                conclusion.as_str(),
                "FAILURE" | "TIMED_OUT" | "STARTUP_FAILURE" | "ACTION_REQUIRED"
            ) || matches!(ctx_state.as_str(), "FAILURE" | "ERROR")
            {
                if !ci_failed_names.contains(&check_name) {
                    ci_failed_names.push(check_name);
                }
            } else if matches!(
                check_status.as_str(),
                "QUEUED" | "IN_PROGRESS" | "PENDING" | "WAITING"
            ) || matches!(ctx_state.as_str(), "PENDING" | "EXPECTED")
            {
                has_pending = true;
            } else if conclusion == "SUCCESS" || ctx_state == "SUCCESS" {
                has_success = true;
            }
        }
        ci_status = Some(if !ci_failed_names.is_empty() {
            CiStatus::Failure
        } else if has_pending {
            CiStatus::Pending
        } else if has_success {
            CiStatus::Success
        } else {
            CiStatus::Neutral
        });
    }

    let url = match parsed.url {
        Some(u) if u.starts_with("https://") => u,
        _ => format!("https://github.com/{repo}/pull/{pr_number}"),
    };
    let raw_title = parsed.title.unwrap_or_else(|| format!("PR #{pr_number}"));
    let (title, _) = sanitize_output(&raw_title, 300);

    let ci_failed_names_opt = if ci_failed_names.is_empty() {
        None
    } else {
        ci_failed_names.truncate(12);
        Some(ci_failed_names)
    };

    Ok(RemotePrLink {
        number: parsed.number.unwrap_or(pr_number),
        provider_id: None,
        url,
        title,
        head_branch: parsed.head_ref_name.unwrap_or_default(),
        base_branch: parsed.base_ref_name.unwrap_or_else(|| "main".to_string()),
        state,
        merged_at,
        merge_commit,
        head_ref_oid,
        ci_status,
        ci_failed_names: ci_failed_names_opt,
        last_synced_at: now_ms(),
    })
}
