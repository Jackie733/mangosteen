//! Offline diagnostics bundle collector, secret scrubbing, bounded tail log reader,
//! lifecycle event logger (`hub.log`), and `.json` / `.json.gz` bundle writer.
//!
//! Mirrors `src/hub/diagnostics.ts`.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{SecondsFormat, Utc};
use mgs_core::engine::{
    ListTasksOptions, ListTasksScope, general_workspace_root, list_tasks, read_task_state,
};
use mgs_core::fs::{
    AtomicWriteOptions, atomic_write_file, canonical_root, create_dir_all_with_mode,
    is_process_alive,
};
use mgs_core::general_workspace::general_workspace_root_in_hub;
use mgs_protocol::{
    GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME, MangosteenError, MangosteenErrorCode,
    MangosteenResult, RunStatus, TaskStatus,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::discovery::{ProbeDependencies, discover_harnesses};
use crate::registry::{
    daemon_info_path_in_hub, hub_config_path_in_hub, hub_log_path_in_hub, read_daemon_info_in_hub,
    read_hub_config_in_hub, resolve_hub_dir,
};
use crate::types::{DaemonInfo, HarnessInfo};

pub const MAX_DIAGNOSTICS_BUNDLE_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_HUB_LOG_TAIL_LINES: usize = 2000;
const DEFAULT_HUB_LOG_MAX_BYTES: usize = 512 * 1024;
const MAX_FAILED_RUN_SAMPLES: usize = 10;
const MAX_RUN_LOG_TAIL_BYTES: usize = 32 * 1024;
const MAX_RUN_TRACE_TAIL_LINES: usize = 40;

pub use mgs_core::fs::is_process_alive as is_pid_alive;

#[derive(Debug, Clone, Default)]
pub struct ScrubSecretsOptions {
    pub keep_home: bool,
    pub home_dir: Option<String>,
}

static BEARER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}").unwrap());
static JWT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b").unwrap()
});
static SK_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b").unwrap());
static GH_TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bgh[pousr]_[A-Za-z0-9]{16,}\b").unwrap());
static GH_PAT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bgithub_pat_[A-Za-z0-9_]{16,}\b").unwrap());
static GL_PAT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bglpat-[A-Za-z0-9_-]{16,}\b").unwrap());
static SLACK_TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bxox[baprs]-[A-Za-z0-9-]{12,}\b").unwrap());
static GOOGLE_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bAIza[A-Za-z0-9_-]{20,}\b").unwrap());
static AWS_KEY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bAKIA[0-9A-Z]{16}\b").unwrap());
static URL_CREDS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)(https?://)([^:@\s/"']+):([^@\s/"']+)@"#).unwrap());
static QUERY_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)([?&](?:token|access_token|secret|key|api_key|apikey|password|webhook_token|sig|signature)=)([^&\s"'`]+)"#,
    )
    .unwrap()
});
static WEBHOOK_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(https?://[^\s"'`]*(?:hooks\.slack\.com|discord\.com/api/webhooks|open\.feishu\.cn/open-apis/bot/v2/hook|oapi\.dingtalk\.com/robot/send|qyapi\.weixin\.qq\.com/cgi-bin/webhook/send)[^\s"'`]*)"#,
    )
    .unwrap()
});
static JSON_SECRET_FIELD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)("(?:api[_-]?key|token|secret|password|passwordHash|salt|webhookUrl|accessToken|refreshToken|privateKey|authorization|cookie|sessionToken)"\s*:\s*)"[^"]*""#,
    )
    .unwrap()
});
static ENV_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"\b([A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PASSWORD|PASSWD|PRIVATE_KEY|COOKIE)[A-Z0-9_]*)=([^\s"'`]+)"#,
    )
    .unwrap()
});
static UNCLEAN_SHUTDOWN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#""event"\s*:\s*"unclean_shutdown""#).unwrap());

/// Redact credentials, tokens, passwords, webhook URLs, auth hashes, and home directory paths
/// before exporting diagnostics.
pub fn scrub_secrets(text: &str, options: &ScrubSecretsOptions) -> String {
    if text.is_empty() {
        return String::new();
    }
    let out = BEARER_RE.replace_all(text, "${1}[REDACTED]");
    let out = JWT_RE.replace_all(&out, "[REDACTED_JWT]");
    let out = SK_KEY_RE.replace_all(&out, "[REDACTED_KEY]");
    let out = GH_TOKEN_RE.replace_all(&out, "[REDACTED_GH_TOKEN]");
    let out = GH_PAT_RE.replace_all(&out, "[REDACTED_GH_TOKEN]");
    let out = GL_PAT_RE.replace_all(&out, "[REDACTED_GL_TOKEN]");
    let out = SLACK_TOKEN_RE.replace_all(&out, "[REDACTED_SLACK_TOKEN]");
    let out = GOOGLE_KEY_RE.replace_all(&out, "[REDACTED_GOOGLE_KEY]");
    let out = AWS_KEY_RE.replace_all(&out, "[REDACTED_AWS_KEY]");
    let out = URL_CREDS_RE.replace_all(&out, "${1}[REDACTED]:[REDACTED]@");
    let out = QUERY_SECRET_RE.replace_all(&out, "${1}[REDACTED]");
    let out = WEBHOOK_URL_RE.replace_all(&out, "[REDACTED_WEBHOOK_URL]");
    let out = JSON_SECRET_FIELD_RE.replace_all(&out, r#"${1}"[REDACTED]""#);
    let mut result = ENV_SECRET_RE
        .replace_all(&out, "${1}=[REDACTED]")
        .into_owned();

    if !options.keep_home {
        let raw_home = options
            .home_dir
            .clone()
            .or_else(|| dirs::home_dir().map(|p| p.to_string_lossy().into_owned()))
            .unwrap_or_default();
        let home_dir = raw_home.trim_end_matches(['/', '\\']);
        if home_dir.len() > 1 {
            result = result.replace(home_dir, "~");
            let fwd = home_dir.replace('\\', "/");
            if fwd != home_dir {
                result = result.replace(&fwd, "~");
            }
        }
    }

    result
}

/// Append a structured JSON event line to `<hubDir>/hub.log`.
pub fn append_hub_lifecycle_event(event: &str, payload: Map<String, Value>) {
    append_hub_lifecycle_event_in_hub(&resolve_hub_dir(), event, payload);
}

pub fn append_hub_lifecycle_event_in_hub(hub_dir: &Path, event: &str, payload: Map<String, Value>) {
    let _ = create_dir_all_with_mode(hub_dir, 0o700);
    let mut obj = Map::new();
    obj.insert(
        "ts".to_string(),
        Value::String(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)),
    );
    obj.insert("event".to_string(), Value::String(event.to_string()));
    for (k, v) in payload {
        obj.insert(k, v);
    }
    let line = format!("{}\n", Value::Object(obj));

    let log_path = hub_log_path_in_hub(hub_dir);
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    if let Ok(mut file) = opts.open(&log_path) {
        let _ = file.write_all(line.as_bytes());
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TailLinesResult {
    pub text: String,
    pub total_bytes: u64,
    pub truncated: bool,
}

/// Read only the tail of a potentially huge file without loading the entire file into memory.
pub fn read_tail_lines(file_path: &Path, max_lines: usize, max_bytes: usize) -> TailLinesResult {
    let Ok(meta) = fs::metadata(file_path) else {
        return TailLinesResult {
            text: String::new(),
            total_bytes: 0,
            truncated: false,
        };
    };
    let total_bytes = meta.len();
    if total_bytes == 0 {
        return TailLinesResult {
            text: String::new(),
            total_bytes: 0,
            truncated: false,
        };
    }
    let read_size = (total_bytes as usize).min(max_bytes);
    let offset = total_bytes - read_size as u64;
    let Ok(mut file) = File::open(file_path) else {
        return TailLinesResult {
            text: String::new(),
            total_bytes,
            truncated: false,
        };
    };
    if offset > 0 && file.seek(SeekFrom::Start(offset)).is_err() {
        return TailLinesResult {
            text: String::new(),
            total_bytes,
            truncated: false,
        };
    }
    let mut buf = vec![0u8; read_size];
    let n = file.read(&mut buf).unwrap_or(0);
    buf.truncate(n);

    let mut raw = String::from_utf8_lossy(&buf).into_owned();
    let mut truncated = offset > 0;
    if offset > 0
        && let Some(nl) = raw.find('\n')
    {
        raw = raw[nl + 1..].to_string();
    }
    let lines: Vec<&str> = raw.split('\n').map(|l| l.trim_end_matches('\r')).collect();
    if lines.len() > max_lines {
        truncated = true;
        raw = lines[lines.len() - max_lines..].join("\n");
    }
    TailLinesResult {
        text: raw,
        total_bytes,
        truncated,
    }
}

fn read_git_version() -> Option<String> {
    let mut cmd = Command::new("git");
    cmd.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty()).then_some(s)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticRunSample {
    pub project_id: String,
    pub project_name: String,
    pub task_id: String,
    pub run_id: String,
    pub action: String,
    pub harness: String,
    pub model: String,
    pub status: String,
    pub exit_code: Option<i32>,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_context_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_tail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_tail: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsMeta {
    pub mangosteen_version: String,
    pub bun_version: String,
    pub platform: String,
    pub arch: String,
    pub git_version: Option<String>,
    pub days: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_filter: Option<String>,
    pub keep_home: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsDaemonSummary {
    pub present: bool,
    pub alive: bool,
    pub info: Option<DaemonInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsProjectSummary {
    pub id: String,
    pub name: String,
    pub root: String,
    pub exists: bool,
    pub open_task_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_config_fields: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsHubSummary {
    pub hub_dir: String,
    pub config_exists: bool,
    pub auth_configured: bool,
    pub project_count: usize,
    pub output_language: String,
    pub notifications_enabled: bool,
    pub webhook_configured: bool,
    pub projects: Vec<DiagnosticsProjectSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsHarnessSummary {
    pub id: String,
    pub label: String,
    pub installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    pub model_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsHubLogSummary {
    pub total_bytes: u64,
    pub truncated: bool,
    pub tail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsBundle {
    pub schema_version: u32,
    pub generated_at: String,
    pub truncated: bool,
    pub meta: DiagnosticsMeta,
    pub daemon: DiagnosticsDaemonSummary,
    pub hub: DiagnosticsHubSummary,
    pub harnesses: Vec<DiagnosticsHarnessSummary>,
    pub unclean_shutdown_count: usize,
    pub hub_log: DiagnosticsHubLogSummary,
    pub failed_runs: Vec<DiagnosticRunSample>,
}

#[derive(Debug, Clone, Default)]
pub struct CollectDiagnosticsOptions {
    pub hub_dir: Option<PathBuf>,
    pub root: Option<PathBuf>,
    pub days: Option<u32>,
    pub task_id: Option<String>,
    pub keep_home: bool,
    pub home_dir: Option<String>,
    pub max_bytes: Option<usize>,
    pub harnesses: Option<Vec<HarnessInfo>>,
    pub version: Option<String>,
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn current_node_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn current_node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

pub async fn collect_diagnostics(options: CollectDiagnosticsOptions) -> DiagnosticsBundle {
    let days = options
        .days
        .filter(|&d| d > 0)
        .map(|d| d.min(90))
        .unwrap_or(7);
    let keep_home = options.keep_home;
    let scrub_opts = ScrubSecretsOptions {
        keep_home,
        home_dir: options.home_dir.clone(),
    };
    let scrub = |s: &str| scrub_secrets(s, &scrub_opts);

    let hub_dir = options.hub_dir.clone().unwrap_or_else(resolve_hub_dir);
    let config_exists = hub_config_path_in_hub(&hub_dir).exists();
    let auth_configured = hub_dir.join("auth.json").exists();
    let hub_config = read_hub_config_in_hub(&hub_dir);
    let daemon_info = if daemon_info_path_in_hub(&hub_dir).exists() {
        read_daemon_info_in_hub(&hub_dir)
    } else {
        None
    };
    let daemon_alive = daemon_info
        .as_ref()
        .is_some_and(|info| is_process_alive(info.pid));

    struct ProjInfo {
        id: String,
        name: String,
        root: PathBuf,
    }

    let mut project_roots: BTreeMap<String, ProjInfo> = BTreeMap::new();
    for p in &hub_config.projects {
        project_roots.insert(
            p.root.clone(),
            ProjInfo {
                id: p.id.clone(),
                name: p.name.clone(),
                root: PathBuf::from(&p.root),
            },
        );
    }

    let general_dir = if options.hub_dir.is_some() {
        general_workspace_root_in_hub(&hub_dir)
    } else {
        general_workspace_root()
    };
    if general_dir.exists()
        && let Ok(canon) = canonical_root(&general_dir)
    {
        let key = canon.to_string_lossy().into_owned();
        project_roots.entry(key).or_insert(ProjInfo {
            id: GENERAL_WORKSPACE_ID.to_string(),
            name: GENERAL_WORKSPACE_NAME.to_string(),
            root: canon,
        });
    }

    if let Some(ref extra_root) = options.root
        && let Ok(canon) = canonical_root(extra_root)
    {
        let key = canon.to_string_lossy().into_owned();
        let name = canon
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("cli-root")
            .to_string();
        project_roots.entry(key).or_insert(ProjInfo {
            id: "cli-root".to_string(),
            name,
            root: canon,
        });
    }

    let cutoff_ms = now_millis() - (days as i64) * 24 * 60 * 60 * 1000;
    let mut projects_summary = Vec::new();
    struct CandidateRun {
        started_at: i64,
        sample: DiagnosticRunSample,
        project_root: PathBuf,
    }
    let mut candidate_runs: Vec<CandidateRun> = Vec::new();

    for proj in project_roots.values() {
        let exists = proj.root.exists();
        let mut open_task_count = 0usize;
        let mut legacy_config_fields = Vec::new();

        if exists {
            let raw_project_json_path = proj.root.join(".mangosteen").join("project.json");
            if raw_project_json_path.exists()
                && let Ok(raw_str) = fs::read_to_string(&raw_project_json_path)
                && let Ok(Value::Object(raw_obj)) = serde_json::from_str::<Value>(&raw_str)
            {
                if raw_obj.get("routing").is_some_and(|v| !v.is_null()) {
                    legacy_config_fields.push("routing".to_string());
                }
                if let Some(raw_auto) = raw_obj.get("automation").filter(|v| !v.is_null()) {
                    legacy_config_fields.push("automation".to_string());
                    if raw_auto
                        .as_object()
                        .is_some_and(|a| a.contains_key("autoReview"))
                    {
                        legacy_config_fields.push("automation.autoReview".to_string());
                    }
                }
                if let Some(cmds) = raw_obj
                    .get("checks")
                    .and_then(Value::as_object)
                    .and_then(|c| c.get("commands"))
                    .and_then(Value::as_array)
                    && cmds.iter().any(|c| {
                        c.as_object()
                            .is_some_and(|co| co.contains_key("runOnAutoCheck"))
                    })
                {
                    legacy_config_fields.push("checks.commands.runOnAutoCheck".to_string());
                }
            }

            if let Ok(summaries) = list_tasks(
                &proj.root,
                &ListTasksOptions {
                    scope: ListTasksScope::All,
                    query: None,
                    runtime_by_task_id: None,
                },
            ) {
                open_task_count = summaries
                    .iter()
                    .filter(|t| t.status == TaskStatus::Open)
                    .count();
                for summary in summaries {
                    if let Some(ref filter_tid) = options.task_id
                        && &summary.id != filter_tid
                    {
                        continue;
                    }
                    if options.task_id.is_none() && summary.updated_at < cutoff_ms {
                        continue;
                    }
                    if let Ok(state) = read_task_state(&proj.root, &summary.id) {
                        for run in state.runs {
                            let include = options.task_id.is_some()
                                || matches!(run.status, RunStatus::Failed | RunStatus::Cancelled)
                                || run.exit_code.is_some_and(|c| c != 0);
                            if !include {
                                continue;
                            }
                            if options.task_id.is_none() && run.started_at < cutoff_ms {
                                continue;
                            }
                            let model = run
                                .effective_model
                                .clone()
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| run.model.clone());
                            let action_str = serde_json::to_value(run.action)
                                .ok()
                                .and_then(|v| v.as_str().map(ToString::to_string))
                                .unwrap_or_else(|| "turn".to_string());
                            let status_str = serde_json::to_value(run.status)
                                .ok()
                                .and_then(|v| v.as_str().map(ToString::to_string))
                                .unwrap_or_else(|| "failed".to_string());
                            let handoff_mode = run.handoff_mode.and_then(|m| {
                                serde_json::to_value(m)
                                    .ok()
                                    .and_then(|v| v.as_str().map(ToString::to_string))
                            });
                            candidate_runs.push(CandidateRun {
                                started_at: run.started_at,
                                project_root: proj.root.clone(),
                                sample: DiagnosticRunSample {
                                    project_id: proj.id.clone(),
                                    project_name: scrub(&proj.name),
                                    task_id: state.id.clone(),
                                    run_id: run.id.clone(),
                                    action: action_str,
                                    harness: run.harness.clone(),
                                    model,
                                    status: status_str,
                                    exit_code: run.exit_code,
                                    started_at: run.started_at,
                                    ended_at: run.ended_at,
                                    handoff_mode,
                                    peak_context_tokens: run.peak_context_tokens,
                                    context_window: run.context_window,
                                    error_summary: run.error_summary.as_deref().map(scrub),
                                    log_tail: None,
                                    trace_tail: None,
                                },
                            });
                        }
                    }
                }
            }
        }

        projects_summary.push(DiagnosticsProjectSummary {
            id: proj.id.clone(),
            name: scrub(&proj.name),
            root: scrub(&proj.root.to_string_lossy()),
            exists,
            open_task_count,
            legacy_config_fields: (!legacy_config_fields.is_empty())
                .then_some(legacy_config_fields),
        });
    }

    candidate_runs.sort_by_key(|r| std::cmp::Reverse(r.started_at));
    let failed_runs: Vec<DiagnosticRunSample> = candidate_runs
        .into_iter()
        .take(MAX_FAILED_RUN_SAMPLES)
        .map(|mut item| {
            let runs_dir = item
                .project_root
                .join(".mangosteen")
                .join("tasks")
                .join(&item.sample.task_id)
                .join("runs");
            let log_file = runs_dir.join(format!("{}.log", item.sample.run_id));
            let trace_file = runs_dir.join(format!("{}.events.jsonl", item.sample.run_id));
            let log_tail_raw = read_tail_lines(&log_file, 200, MAX_RUN_LOG_TAIL_BYTES).text;
            let trace_tail_raw = read_tail_lines(
                &trace_file,
                MAX_RUN_TRACE_TAIL_LINES,
                MAX_RUN_LOG_TAIL_BYTES,
            )
            .text;
            if !log_tail_raw.is_empty() {
                item.sample.log_tail = Some(scrub(&log_tail_raw));
            }
            if !trace_tail_raw.is_empty() {
                let lines: Vec<String> = trace_tail_raw
                    .lines()
                    .filter(|l| !l.is_empty())
                    .map(scrub)
                    .collect();
                if !lines.is_empty() {
                    item.sample.trace_tail = Some(lines);
                }
            }
            item.sample
        })
        .collect();

    let hub_log_read = read_tail_lines(
        &hub_log_path_in_hub(&hub_dir),
        DEFAULT_HUB_LOG_TAIL_LINES,
        DEFAULT_HUB_LOG_MAX_BYTES,
    );
    let scrubbed_hub_log = scrub(&hub_log_read.text);
    let unclean_shutdown_count = UNCLEAN_SHUTDOWN_RE.find_iter(&scrubbed_hub_log).count();

    let harnesses = match options.harnesses {
        Some(h) => h,
        None => discover_harnesses(ProbeDependencies::default()).await,
    };

    let bundle = DiagnosticsBundle {
        schema_version: 1,
        generated_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        truncated: hub_log_read.truncated,
        meta: DiagnosticsMeta {
            mangosteen_version: options
                .version
                .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string()),
            bun_version: format!("rust-{}", env!("CARGO_PKG_VERSION")),
            platform: current_node_platform().to_string(),
            arch: current_node_arch().to_string(),
            git_version: read_git_version(),
            days,
            task_filter: options.task_id,
            keep_home,
        },
        daemon: DiagnosticsDaemonSummary {
            present: daemon_info.is_some(),
            alive: daemon_alive,
            info: daemon_info.map(|mut info| {
                info.url = scrub(&info.url);
                info
            }),
        },
        hub: DiagnosticsHubSummary {
            hub_dir: scrub(&hub_dir.to_string_lossy()),
            config_exists,
            auth_configured,
            project_count: projects_summary.len(),
            output_language: hub_config
                .output_language
                .map(|l| l.as_str().to_string())
                .unwrap_or_else(|| "auto".to_string()),
            notifications_enabled: hub_config
                .notifications
                .as_ref()
                .and_then(|n| n.webhook_enabled)
                == Some(true),
            webhook_configured: hub_config
                .notifications
                .as_ref()
                .and_then(|n| n.webhook_url.as_deref())
                .is_some_and(|u| !u.is_empty()),
            projects: projects_summary,
        },
        harnesses: harnesses
            .into_iter()
            .map(|h| DiagnosticsHarnessSummary {
                id: h.id.as_str().to_string(),
                label: h.label,
                installed: h.installed,
                executable: h.executable.as_deref().map(scrub),
                version: None,
                default_model: h.default_model,
                model_count: h.models.len(),
            })
            .collect(),
        unclean_shutdown_count,
        hub_log: DiagnosticsHubLogSummary {
            total_bytes: hub_log_read.total_bytes,
            truncated: hub_log_read.truncated,
            tail: scrubbed_hub_log,
        },
        failed_runs,
    };

    enforce_bundle_size_budget(
        bundle,
        options.max_bytes.unwrap_or(MAX_DIAGNOSTICS_BUNDLE_BYTES),
    )
}

fn json_pretty_byte_len(bundle: &DiagnosticsBundle) -> usize {
    serde_json::to_string_pretty(bundle)
        .map(|s| s.len())
        .unwrap_or(0)
}

fn tail_chars_owned(s: &str, keep_chars: usize) -> String {
    let total = s.chars().count();
    if total <= keep_chars {
        return s.to_string();
    }
    let skip = total - keep_chars;
    match s.char_indices().nth(skip) {
        Some((idx, _)) => s[idx..].to_string(),
        None => String::new(),
    }
}

fn enforce_bundle_size_budget(
    mut bundle: DiagnosticsBundle,
    max_bytes: usize,
) -> DiagnosticsBundle {
    let mut current_bytes = json_pretty_byte_len(&bundle);
    if current_bytes <= max_bytes {
        return bundle;
    }

    bundle.truncated = true;

    // 1. Drop per-run traceTail and clamp logTail from oldest runs first
    for i in (0..bundle.failed_runs.len()).rev() {
        if current_bytes <= max_bytes {
            return bundle;
        }
        if bundle.failed_runs[i].trace_tail.is_some() {
            bundle.failed_runs[i].trace_tail = None;
            current_bytes = json_pretty_byte_len(&bundle);
            if current_bytes <= max_bytes {
                return bundle;
            }
        }
        if let Some(ref log_tail) = bundle.failed_runs[i].log_tail
            && log_tail.chars().count() > 2048
        {
            bundle.failed_runs[i].log_tail = Some(tail_chars_owned(log_tail, 2048));
            current_bytes = json_pretty_byte_len(&bundle);
            if current_bytes <= max_bytes {
                return bundle;
            }
        }
    }

    // 2. Trim hubLog.tail in a single step based on excess bytes
    if current_bytes > max_bytes && !bundle.hub_log.tail.is_empty() {
        bundle.hub_log.truncated = true;
        let excess = current_bytes - max_bytes;
        let char_len = bundle.hub_log.tail.chars().count();
        let keep_chars = char_len.saturating_sub(excess + 256);
        bundle.hub_log.tail = if keep_chars > 0 {
            tail_chars_owned(&bundle.hub_log.tail, keep_chars)
        } else {
            String::new()
        };
        current_bytes = json_pretty_byte_len(&bundle);
    }

    // 3. Final safety trim if max_bytes is very small
    while current_bytes > max_bytes && !bundle.failed_runs.is_empty() {
        bundle.failed_runs.pop();
        current_bytes = json_pretty_byte_len(&bundle);
    }
    if !bundle.hub_log.tail.is_empty() && json_pretty_byte_len(&bundle) > max_bytes {
        bundle.hub_log.truncated = true;
        bundle.hub_log.tail.clear();
    }

    bundle
}

/// Computes IEEE 802.3 CRC-32 for RFC 1952 gzip trailer.
fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xffff_ffff;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xedb8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

/// Encodes arbitrary bytes into a standards-compliant RFC 1952 gzip stream using
/// DEFLATE stored blocks (zero external compression dependencies required).
pub fn gzip_encode_stored(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + 32);
    // RFC 1952 10-byte header: ID1, ID2, CM=8 (deflate), FLG=0, MTIME=0, XFL=0, OS=255
    out.extend_from_slice(&[0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0x00, 0xff]);

    if data.is_empty() {
        // Single final empty stored block
        out.push(0x01);
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(!0u16).to_le_bytes());
    } else {
        const MAX_BLOCK: usize = 65_535;
        let mut offset = 0usize;
        while offset < data.len() {
            let remaining = data.len() - offset;
            let len = remaining.min(MAX_BLOCK);
            let is_final = offset + len == data.len();
            out.push(if is_final { 0x01 } else { 0x00 });
            let len_u16 = len as u16;
            out.extend_from_slice(&len_u16.to_le_bytes());
            out.extend_from_slice(&(!len_u16).to_le_bytes());
            out.extend_from_slice(&data[offset..offset + len]);
            offset += len;
        }
    }

    let crc = crc32_ieee(data);
    let isize_val = (data.len() as u64 & 0xffff_ffff) as u32;
    out.extend_from_slice(&crc.to_le_bytes());
    out.extend_from_slice(&isize_val.to_le_bytes());
    out
}

#[derive(Debug, Clone)]
pub struct WrittenDiagnosticsBundle {
    pub path: PathBuf,
    pub bytes: usize,
    pub bundle: DiagnosticsBundle,
}

pub async fn write_diagnostics_bundle(
    options: CollectDiagnosticsOptions,
    out_path: Option<&Path>,
) -> MangosteenResult<WrittenDiagnosticsBundle> {
    let bundle = collect_diagnostics(options).await;
    let stamp = Utc::now()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
        .replace([':', '.'], "-");
    let target_path = match out_path {
        Some(p) if !p.as_os_str().is_empty() => {
            if p.is_absolute() {
                p.to_path_buf()
            } else {
                std::env::current_dir()
                    .map(|cwd| cwd.join(p))
                    .unwrap_or_else(|_| p.to_path_buf())
            }
        }
        _ => std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(format!("mangosteen-diagnose-{stamp}.json")),
    };

    let mut serialized = serde_json::to_string_pretty(&bundle).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("序列化诊断报告失败: {err}"),
        )
    })?;
    serialized.push('\n');

    if target_path.to_string_lossy().ends_with(".gz") {
        let gz = gzip_encode_stored(serialized.as_bytes());
        if let Some(parent) = target_path.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("创建诊断目录失败: {err}"),
                )
            })?;
        }
        fs::write(&target_path, &gz).map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("写入诊断压缩包失败: {err}"),
            )
        })?;
        return Ok(WrittenDiagnosticsBundle {
            path: target_path,
            bytes: gz.len(),
            bundle,
        });
    }

    atomic_write_file(&target_path, &serialized, AtomicWriteOptions::default())?;
    let bytes = serialized.len();
    Ok(WrittenDiagnosticsBundle {
        path: target_path,
        bytes,
        bundle,
    })
}

/// Convenience helper for logging lifecycle JSON events with simple key-value pairs.
pub fn lifecycle_payload(pairs: &[(&str, Value)]) -> Map<String, Value> {
    let mut map = Map::new();
    for (k, v) in pairs {
        map.insert((*k).to_string(), v.clone());
    }
    map
}
