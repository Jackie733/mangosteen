//! General-workspace -> project task promotion helpers and local/remote promotion orchestrator.
//!
//! Mirrors `src/hub/promote.ts` with clean bridge traits so Wave 2 `crate::executor` and
//! `crate::nodes` can wire in with zero circular dependency.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use mgs_core::attachments::{
    attachment_file_name, copy_attachments, normalize_attachment_caption, task_attachments_dir,
    validate_staged_attachment_ids,
};
use mgs_core::engine::{
    AppendTaskMessageInput, CleanupTaskWorktreeOptions, CreateTaskInput, CreateTaskWorktreeInput,
    CreateTaskWorktreeOptions, GetTaskOptions, InitProjectInput, RuntimeTaskSignals,
    TaskMutationOutput, TaskPromotionCloseSkippedReason, append_task_message,
    claim_task_attachments, cleanup_task_worktree, create_task, create_task_worktree, delete_task,
    get_task, init_project, is_general_workspace, is_project_initialized, mutate_task,
    read_task_plan_markdown, read_task_state, record_task_promotion, save_task_plan,
    task_handoff_path,
};
use mgs_core::fs::{AtomicWriteOptions, atomic_write_file, canonical_root};
use mgs_core::task_engine::{RecordTaskPromotionInput, RecordTaskPromotionResult};
use mgs_git::{
    CheckoutMainBranchInput, checkout_main_workspace_branch, read_current_git_branch,
    rev_parse_commit,
};
use mgs_protocol::{
    AttachmentMeta, AttachmentSource, BranchRefSource, GENERAL_WORKSPACE_ID,
    MAX_ATTACHMENT_TOTAL_BYTES, MAX_ATTACHMENTS_PER_ITEM, MangosteenError, MangosteenErrorCode,
    MangosteenResult, ModelTarget, PrivacyMode, TaskBranchMode, TaskDetail, TaskInteractionMode,
    TaskMessageRole, TaskState, TaskStatus,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::context_brief::{
    BuildLivingHandoffInput, build_living_handoff_markdown, build_promotion_brief,
};

pub const LOCAL_NODE_ID: &str = "local";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopedProjectRef {
    pub node_id: String,
    pub local_project_id: String,
    pub is_remote: bool,
}

/// Parses a possibly node-scoped project identifier (`<nodeId>::<localProjectId>`).
/// Mirrors `parseScopedProjectId` in `src/hub/nodes/types.ts`.
pub fn parse_scoped_project_id(scoped_id: &str) -> ScopedProjectRef {
    let Some(idx) = scoped_id.find("::") else {
        return ScopedProjectRef {
            node_id: LOCAL_NODE_ID.to_string(),
            local_project_id: scoped_id.to_string(),
            is_remote: false,
        };
    };
    if idx == 0 {
        return ScopedProjectRef {
            node_id: LOCAL_NODE_ID.to_string(),
            local_project_id: scoped_id.to_string(),
            is_remote: false,
        };
    }
    let node_id = &scoped_id[..idx];
    let local_project_id = &scoped_id[idx + 2..];
    if local_project_id.is_empty() || node_id == LOCAL_NODE_ID {
        return ScopedProjectRef {
            node_id: LOCAL_NODE_ID.to_string(),
            local_project_id: scoped_id.to_string(),
            is_remote: false,
        };
    }
    ScopedProjectRef {
        node_id: node_id.to_string(),
        local_project_id: local_project_id.to_string(),
        is_remote: true,
    }
}

/// RFC 3986 / JS `encodeURIComponent` percent-encoder for query parameters.
fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub type BoxPromoteFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type BoxPromoteExclusiveOp =
    Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = MangosteenResult<()>> + Send>> + Send>;

#[derive(Debug, Clone)]
pub struct PromoteDispatchTurnInput {
    pub text: String,
    pub mode: TaskInteractionMode,
    pub runner_override: Option<ModelTarget>,
    pub dispatch: String,
}

/// Decoupled bridge for `HubExecutor` methods needed by promotion orchestration.
pub trait PromoteExecutorBridge: Send + Sync {
    fn dispatch_task_turn<'a>(
        &'a self,
        root: &'a Path,
        task_id: &'a str,
        input: PromoteDispatchTurnInput,
    ) -> BoxPromoteFuture<'a, MangosteenResult<Value>>;

    fn get_runtime_signals_for_root(&self, root: &Path) -> HashMap<String, RuntimeTaskSignals>;

    fn is_task_busy(&self, _root: &Path, _task_id: &str) -> bool {
        false
    }

    fn supports_exclusive_task_lock(&self) -> bool {
        false
    }

    fn with_exclusive_task_lock<'a>(
        &'a self,
        _root: &'a Path,
        _task_id: &'a str,
        _busy_message: &'a str,
        op: BoxPromoteExclusiveOp,
    ) -> BoxPromoteFuture<'a, MangosteenResult<()>> {
        Box::pin(async move { op().await })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProjectInfo {
    pub id: String,
    pub name: String,
    pub root: String,
    pub node_name: String,
    pub is_git_repo: bool,
}

#[derive(Debug, Clone)]
pub struct RemoteUploadFile {
    pub name: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUploadedAttachment {
    pub id: String,
}

/// Decoupled bridge for `NodeTunnelServer` operations needed by cross-node promotion.
pub trait RemotePromoteBridge: Send + Sync {
    fn is_node_online(&self, node_id: &str) -> bool;

    fn list_remote_projects(&self) -> Vec<RemoteProjectInfo>;

    fn upload_attachments<'a>(
        &'a self,
        node_id: &'a str,
        files: Vec<RemoteUploadFile>,
    ) -> BoxPromoteFuture<'a, MangosteenResult<Vec<RemoteUploadedAttachment>>>;

    fn request_json<'a>(
        &'a self,
        node_id: &'a str,
        method: &'a str,
        path: &'a str,
        body: Value,
    ) -> BoxPromoteFuture<'a, MangosteenResult<Value>>;
}

#[derive(Debug, Clone)]
pub struct PromoteGeneralTaskInput {
    pub source_root: PathBuf,
    pub source_task_id: String,
    pub target_root: PathBuf,
    pub title: Option<String>,
    pub use_worktree: Option<bool>,
    pub branch_mode: Option<TaskBranchMode>,
    pub branch: Option<String>,
    pub branch_source: Option<BranchRefSource>,
    pub base_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteGeneralTaskResult {
    pub task: TaskState,
    pub copied_plan: bool,
    pub copied_attachments_count: usize,
    pub has_summary: bool,
}

struct CollectedSourceAttachments {
    selected: Vec<AttachmentMeta>,
    skipped_count: usize,
}

fn collect_existing_source_attachments(
    source_root: &Path,
    source_task: &TaskState,
) -> CollectedSourceAttachments {
    let Ok(dir) = task_attachments_dir(source_root, &source_task.id) else {
        return CollectedSourceAttachments {
            selected: Vec::new(),
            skipped_count: 0,
        };
    };
    if !dir.exists() {
        return CollectedSourceAttachments {
            selected: Vec::new(),
            skipped_count: 0,
        };
    }

    let mut order: Vec<String> = Vec::new();
    let mut by_id: HashMap<String, AttachmentMeta> = HashMap::new();
    for att in &source_task.attachments {
        if !by_id.contains_key(&att.id) {
            order.push(att.id.clone());
            by_id.insert(att.id.clone(), att.clone());
        }
    }
    for msg in &source_task.messages {
        for att in msg.attachments.as_deref().unwrap_or(&[]) {
            if !by_id.contains_key(&att.id) {
                order.push(att.id.clone());
                by_id.insert(att.id.clone(), att.clone());
            }
        }
    }

    let mut available: Vec<AttachmentMeta> = Vec::new();
    for id in order {
        let Some(att) = by_id.remove(&id) else {
            continue;
        };
        let Ok(file_name) = attachment_file_name(&att) else {
            continue;
        };
        let full_path = dir.join(file_name);
        let Ok(stat) = fs::symlink_metadata(&full_path) else {
            continue;
        };
        if stat.file_type().is_symlink() || !stat.is_file() {
            continue;
        }
        available.push(att);
    }

    if available.is_empty() {
        return CollectedSourceAttachments {
            selected: Vec::new(),
            skipped_count: 0,
        };
    }

    // Prefer the most recent attachments within both count and total-byte budgets
    // so image-heavy general conversations stay promotable without failing mid-promotion.
    let mut newest_first = available.clone();
    newest_first.sort_by_key(|a| std::cmp::Reverse(a.added_at));

    let mut picked_ids: HashSet<String> = HashSet::new();
    let mut total_bytes: u64 = 0;
    for att in newest_first {
        if picked_ids.len() >= MAX_ATTACHMENTS_PER_ITEM {
            break;
        }
        if total_bytes.saturating_add(att.size) > MAX_ATTACHMENT_TOTAL_BYTES as u64 {
            continue;
        }
        picked_ids.insert(att.id);
        total_bytes = total_bytes.saturating_add(att.size);
    }

    let total_available = available.len();
    let selected: Vec<AttachmentMeta> = available
        .into_iter()
        .filter(|a| picked_ids.contains(&a.id))
        .collect();
    let skipped_count = total_available.saturating_sub(selected.len());
    CollectedSourceAttachments {
        selected,
        skipped_count,
    }
}

#[derive(Debug, Clone)]
pub struct PromotedAttachmentPayload {
    pub meta: AttachmentMeta,
    pub full_path: PathBuf,
}

#[derive(Debug, Clone)]
pub struct GeneralTaskPromoteBundle {
    pub source_task: TaskState,
    pub title: String,
    pub plan_markdown: Option<String>,
    pub compacted_summary: Option<String>,
    pub handoff_markdown: Option<String>,
    pub attachments: Vec<PromotedAttachmentPayload>,
    pub skipped_attachments_count: usize,
    pub system_notice: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromotedAttachmentMetadataOverride {
    pub staged_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<AttachmentSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ImportPromotedTaskInput {
    pub target_root: PathBuf,
    pub title: String,
    pub use_worktree: Option<bool>,
    pub branch_mode: Option<TaskBranchMode>,
    pub branch: Option<String>,
    pub branch_source: Option<BranchRefSource>,
    pub base_branch: Option<String>,
    pub plan_markdown: Option<String>,
    pub compacted_summary: Option<String>,
    pub handoff_markdown: Option<String>,
    pub staged_attachment_ids: Option<Vec<String>>,
    pub attachment_metadata: Option<Vec<PromotedAttachmentMetadataOverride>>,
    pub system_notice: Option<String>,
}

/// Reads a source attachment file for cross-node promotion after verifying it is a
/// regular non-symlink file whose size and SHA-256 digest match the recorded metadata.
pub fn read_verified_promoted_attachment_bytes(
    item: &PromotedAttachmentPayload,
) -> MangosteenResult<Vec<u8>> {
    let stat = fs::symlink_metadata(&item.full_path).map_err(|_| {
        MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("源附件文件缺失: {}", item.meta.name),
        )
    })?;
    if stat.file_type().is_symlink() || !stat.is_file() {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("源附件不是普通文件: {}", item.meta.name),
        ));
    }
    let bytes = fs::read(&item.full_path).map_err(|err| {
        MangosteenError::new(
            MangosteenErrorCode::ExecutionFailed,
            format!("读取源附件失败 {}: {err}", item.meta.name),
        )
    })?;
    if bytes.len() as u64 != item.meta.size {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("源附件大小校验失败: {}", item.meta.name),
        ));
    }
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let actual_sha = hex::encode(hasher.finalize());
    if actual_sha != item.meta.sha256 {
        return Err(MangosteenError::new(
            MangosteenErrorCode::CorruptRecord,
            format!("源附件完整性校验失败: {}", item.meta.name),
        ));
    }
    Ok(bytes)
}

/// Extracts plan, compacted summary, handoff archive, and verified attachment paths
/// from a general conversation so it can be promoted either locally or over a node tunnel.
pub fn prepare_general_task_promote_bundle(
    source_root: &Path,
    source_task_id: &str,
    title: Option<&str>,
) -> MangosteenResult<GeneralTaskPromoteBundle> {
    let source_base = canonical_root(source_root)?;
    if !is_general_workspace(&source_base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "仅支持从通用会话转入项目",
        ));
    }
    let source_task = read_task_state(&source_base, source_task_id)?;
    let source_plan = read_task_plan_markdown(&source_base, source_task_id)?;
    let CollectedSourceAttachments {
        selected: source_attachments,
        skipped_count: skipped_attachments_count,
    } = collect_existing_source_attachments(&source_base, &source_task);
    let source_dir = task_attachments_dir(&source_base, &source_task.id)?;
    let mut attachments: Vec<PromotedAttachmentPayload> =
        Vec::with_capacity(source_attachments.len());
    for meta in source_attachments {
        let file_name = attachment_file_name(&meta)?;
        attachments.push(PromotedAttachmentPayload {
            meta,
            full_path: source_dir.join(file_name),
        });
    }

    let has_discussion = !source_task.messages.is_empty()
        || source_task
            .compacted_summary
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
    let mut compacted_summary: Option<String> = None;
    let mut handoff_markdown: Option<String> = None;
    if has_discussion {
        let promo_brief = build_promotion_brief(&source_task);
        compacted_summary = Some(format!(
            "Inherited from general conversation \"{}\" ({}):\n\n{promo_brief}",
            source_task.title, source_task.id
        ));
        handoff_markdown = Some(build_living_handoff_markdown(&BuildLivingHandoffInput {
            project_root: &source_base,
            task: &source_task,
            workspace: None,
            recent_commit_subjects: None,
            recent_commands: None,
        }));
    }

    let copied_plan = source_plan.as_deref().is_some_and(|p| !p.trim().is_empty());
    let mut carry_parts: Vec<String> = Vec::new();
    if copied_plan {
        carry_parts.push("含方案文档 plan.md".to_string());
    }
    if !attachments.is_empty() {
        carry_parts.push(format!("{} 个附件", attachments.len()));
    }
    if skipped_attachments_count > 0 {
        carry_parts.push(format!(
            "跳过 {skipped_attachments_count} 个超出大小预算的较早附件"
        ));
    }
    if compacted_summary.is_some() {
        carry_parts.push("讨论交接摘要".to_string());
    }
    let detail_note = if !carry_parts.is_empty() {
        format!("（{}）", carry_parts.join(" · "))
    } else {
        String::new()
    };
    let system_notice = format!(
        "已从通用会话「{}」转入本项目{detail_note}。继续发送消息即可基于前序讨论开始工作。",
        source_task.title
    );

    let resolved_title = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| source_task.title.clone());

    Ok(GeneralTaskPromoteBundle {
        source_task,
        title: resolved_title,
        plan_markdown: if copied_plan { source_plan } else { None },
        compacted_summary,
        handoff_markdown,
        attachments,
        skipped_attachments_count,
        system_notice,
    })
}

struct MaterializePromotedTaskInput {
    target_root: PathBuf,
    title: String,
    use_worktree: Option<bool>,
    branch_mode: Option<TaskBranchMode>,
    branch: Option<String>,
    branch_source: Option<BranchRefSource>,
    base_branch: Option<String>,
    plan_markdown: Option<String>,
    compacted_summary: Option<String>,
    handoff_markdown: Option<String>,
    system_notice: Option<String>,
}

async fn materialize_promoted_task<F, Fut>(
    input: MaterializePromotedTaskInput,
    attach_to_task: F,
) -> MangosteenResult<PromoteGeneralTaskResult>
where
    F: FnOnce(PathBuf, String) -> Fut,
    Fut: Future<Output = MangosteenResult<Vec<AttachmentMeta>>>,
{
    let target_base = canonical_root(&input.target_root)?;
    if is_general_workspace(&target_base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "目标项目不能是内置通用会话空间",
        ));
    }
    if !is_project_initialized(&target_base) {
        init_project(
            &target_base,
            InitProjectInput {
                privacy_mode: Some(PrivacyMode::Local),
                ..Default::default()
            },
        )
        .await?;
    }

    let resolved_branch_mode = match input.branch_mode {
        Some(m) => m,
        None => {
            if input.use_worktree == Some(false) {
                TaskBranchMode::MainDir
            } else {
                TaskBranchMode::Spawn
            }
        }
    };
    let use_worktree = resolved_branch_mode != TaskBranchMode::MainDir;

    let mut main_dir_branch: Option<String> = None;
    let mut main_dir_head: Option<String> = None;
    if resolved_branch_mode == TaskBranchMode::MainDir {
        if let Some(br) = input
            .branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let switched = checkout_main_workspace_branch(
                &target_base,
                CheckoutMainBranchInput {
                    branch: br.to_string(),
                    source: Some(input.branch_source.unwrap_or(BranchRefSource::Local)),
                    remote: None,
                    has_active_main_dir_task: false,
                },
            )
            .await?;
            main_dir_branch = Some(switched.branch);
            main_dir_head = switched.head;
        } else {
            main_dir_branch = read_current_git_branch(&target_base).await?;
            main_dir_head = rev_parse_commit(&target_base, "HEAD").await;
        }
    }

    let task_title = {
        let t = input.title.trim();
        if t.is_empty() {
            "转入任务".to_string()
        } else {
            t.to_string()
        }
    };
    let created = create_task(
        &target_base,
        CreateTaskInput {
            title: Some(task_title),
            mode: Some(TaskInteractionMode::Auto),
            worktree: Some(if use_worktree {
                CreateTaskWorktreeInput {
                    enabled: Some(true),
                    branch_mode: Some(resolved_branch_mode),
                    branch_owned: Some(resolved_branch_mode == TaskBranchMode::Spawn),
                    ..Default::default()
                }
            } else {
                CreateTaskWorktreeInput {
                    enabled: Some(false),
                    branch_mode: Some(TaskBranchMode::MainDir),
                    branch_owned: Some(false),
                    branch: main_dir_branch,
                    base_head: main_dir_head,
                    ..Default::default()
                }
            }),
            ..Default::default()
        },
    )
    .await?;

    let setup_result: MangosteenResult<PromoteGeneralTaskResult> = async {
        if use_worktree {
            let strict_error = input.branch.is_some()
                || input.base_branch.is_some()
                || resolved_branch_mode == TaskBranchMode::Attach;
            let wt_res = create_task_worktree(
                &target_base,
                &created.id,
                CreateTaskWorktreeOptions {
                    branch_mode: Some(if resolved_branch_mode == TaskBranchMode::Attach {
                        TaskBranchMode::Attach
                    } else {
                        TaskBranchMode::Spawn
                    }),
                    branch: input.branch.clone(),
                    branch_source: input.branch_source,
                    base_branch: input.base_branch.clone(),
                    ..Default::default()
                },
            )
            .await;
            if let Err(err) = wt_res
                && strict_error
            {
                return Err(err);
            }
        }

        let mut copied_plan = false;
        if let Some(plan_md) = input.plan_markdown.as_deref()
            && !plan_md.trim().is_empty()
        {
            save_task_plan(&target_base, &created.id, plan_md).await?;
            copied_plan = true;
        }

        let attachments = attach_to_task(target_base.clone(), created.id.clone()).await?;

        if let Some(handoff_md) = input.handoff_markdown.as_deref()
            && !handoff_md.trim().is_empty()
            && let Ok(handoff_path) = task_handoff_path(&target_base, &created.id)
        {
            let _ = atomic_write_file(&handoff_path, handoff_md, AtomicWriteOptions::default());
        }

        let seeded_summary = input
            .compacted_summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let has_summary = seeded_summary.is_some();
        let copied_attachments_count = attachments.len();

        if seeded_summary.is_some() || !attachments.is_empty() {
            let summary_clone = seeded_summary.clone();
            let attachments_clone = attachments.clone();
            mutate_task(
                &target_base,
                &created.id,
                None,
                move |mut current, _now| async move {
                    if let Some(s) = summary_clone {
                        current.compacted_summary = Some(s);
                    }
                    if !attachments_clone.is_empty() {
                        current.attachments = attachments_clone;
                    }
                    Ok(TaskMutationOutput::state_only(current))
                },
            )
            .await?;
        }

        if let Some(notice) = input
            .system_notice
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            append_task_message(
                &target_base,
                &created.id,
                AppendTaskMessageInput::new(TaskMessageRole::System, notice),
                None,
            )
            .await?;
        }

        Ok(PromoteGeneralTaskResult {
            task: read_task_state(&target_base, &created.id)?,
            copied_plan,
            copied_attachments_count,
            has_summary,
        })
    }
    .await;

    if let Err(err) = setup_result {
        let _ = cleanup_task_worktree(
            &target_base,
            &created.id,
            CleanupTaskWorktreeOptions {
                force: true,
                delete_branch: true,
                ..Default::default()
            },
        )
        .await;
        let _ = delete_task(&target_base, &created.id).await;
        return Err(err);
    }

    setup_result
}

/// Materializes a promoted general-conversation bundle inside a target project root.
/// Used on remote execution nodes (receiving uploaded stagedAttachmentIds over tunnel).
pub async fn import_promoted_task_into_project(
    input: ImportPromotedTaskInput,
) -> MangosteenResult<PromoteGeneralTaskResult> {
    let staged_ids = input.staged_attachment_ids.unwrap_or_default();
    if !staged_ids.is_empty() {
        validate_staged_attachment_ids(&staged_ids)?;
    }
    let metadata_overrides = input.attachment_metadata.unwrap_or_default();

    materialize_promoted_task(
        MaterializePromotedTaskInput {
            target_root: input.target_root,
            title: input.title,
            use_worktree: input.use_worktree,
            branch_mode: input.branch_mode,
            branch: input.branch,
            branch_source: input.branch_source,
            base_branch: input.base_branch,
            plan_markdown: input.plan_markdown,
            compacted_summary: input.compacted_summary,
            handoff_markdown: input.handoff_markdown,
            system_notice: input.system_notice,
        },
        move |target_base, task_id| async move {
            if staged_ids.is_empty() {
                return Ok(Vec::new());
            }
            let raw_claimed = claim_task_attachments(&target_base, &task_id, &staged_ids).await?;
            let mut override_by_id: HashMap<String, PromotedAttachmentMetadataOverride> =
                HashMap::new();
            for meta in metadata_overrides {
                override_by_id.insert(meta.staged_id.clone(), meta);
            }
            Ok(raw_claimed
                .into_iter()
                .map(|mut att| {
                    if let Some(ov) = override_by_id.get(&att.id) {
                        if let Some(src) = ov.source {
                            att.source = Some(src);
                        }
                        if let Some(cap) = normalize_attachment_caption(ov.caption.as_deref()) {
                            att.caption = Some(cap);
                        }
                    }
                    att
                })
                .collect())
        },
    )
    .await
}

/// Promotes a general (non-project) conversation into a new task inside a target
/// project, carrying over plan.md, verified attachments, and a compacted handoff
/// archive so the very first engineering turn inherits prior discussion context.
pub async fn promote_general_task_to_project(
    input: PromoteGeneralTaskInput,
) -> MangosteenResult<PromoteGeneralTaskResult> {
    let source_base = canonical_root(&input.source_root)?;
    if !is_general_workspace(&source_base) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "仅支持从通用会话转入本地项目",
        ));
    }
    let bundle = prepare_general_task_promote_bundle(
        &source_base,
        &input.source_task_id,
        input.title.as_deref(),
    )?;
    let source_task_id = bundle.source_task.id.clone();
    let attachment_metas: Vec<AttachmentMeta> = bundle
        .attachments
        .into_iter()
        .map(|item| item.meta)
        .collect();

    materialize_promoted_task(
        MaterializePromotedTaskInput {
            target_root: input.target_root,
            title: bundle.title,
            use_worktree: input.use_worktree,
            branch_mode: input.branch_mode,
            branch: input.branch,
            branch_source: input.branch_source,
            base_branch: input.base_branch,
            plan_markdown: bundle.plan_markdown,
            compacted_summary: bundle.compacted_summary,
            handoff_markdown: bundle.handoff_markdown,
            system_notice: Some(bundle.system_notice),
        },
        move |target_base, task_id| async move {
            if attachment_metas.is_empty() {
                return Ok(Vec::new());
            }
            let src_dir = task_attachments_dir(&source_base, &source_task_id)?;
            let dst_dir = task_attachments_dir(&target_base, &task_id)?;
            copy_attachments(&src_dir, &attachment_metas, &dst_dir)
        },
    )
    .await
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromoteLocalProjectTarget {
    pub id: String,
    pub name: String,
    pub root: PathBuf,
}

#[derive(Debug, Clone)]
pub struct OrchestratePromoteGeneralTaskInput {
    pub source_root: PathBuf,
    pub source_task_id: String,
    pub target_project_id: String,
    pub title: Option<String>,
    pub use_worktree: Option<bool>,
    pub branch_mode: Option<TaskBranchMode>,
    pub branch: Option<String>,
    pub branch_source: Option<BranchRefSource>,
    pub base_branch: Option<String>,
    pub close_source: Option<bool>,
    pub initial_prompt: Option<String>,
    pub runner_override: Option<ModelTarget>,
}

#[derive(Debug, Clone)]
pub struct PromoteTargetCreatedInfo {
    pub target_project_id: String,
    pub target_root: PathBuf,
    pub node_id: Option<String>,
    pub task_id: String,
    pub is_remote: bool,
}

pub type ResolveLocalProjectFn<'a> =
    &'a (dyn Fn(&str) -> Option<PromoteLocalProjectTarget> + Send + Sync);
pub type OnPromoteSourceUpdatedFn<'a> = &'a (dyn Fn(&Path, &str) + Send + Sync);
pub type OnPromoteTargetCreatedFn<'a> = &'a (dyn Fn(PromoteTargetCreatedInfo) + Send + Sync);

pub struct OrchestratePromoteGeneralTaskDeps<'a> {
    pub executor: &'a dyn PromoteExecutorBridge,
    pub node_tunnel: Option<&'a dyn RemotePromoteBridge>,
    pub resolve_local_project: ResolveLocalProjectFn<'a>,
    pub on_source_updated: Option<OnPromoteSourceUpdatedFn<'a>>,
    pub on_target_created: Option<OnPromoteTargetCreatedFn<'a>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PromotedTaskDetail {
    Local(Box<TaskDetail>),
    Remote(Value),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratePromoteGeneralTaskResult {
    pub project_id: String,
    pub project_name: String,
    pub target_root: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub task_id: String,
    pub task_title: String,
    pub detail: PromotedTaskDetail,
    pub copied_plan: bool,
    pub copied_attachments_count: usize,
    pub has_summary: bool,
    pub source_closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_close_skipped_reason: Option<TaskPromotionCloseSkippedReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_update_error: Option<String>,
    pub dispatch: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedPromoteAttachment {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub size: u64,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<AttachmentSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedPromoteBundle {
    pub title: String,
    pub source_revision: u64,
    pub plan_markdown: Option<String>,
    pub compacted_summary: Option<String>,
    pub handoff_markdown: Option<String>,
    pub system_notice: String,
    pub skipped_attachments_count: usize,
    pub attachments: Vec<ExportedPromoteAttachment>,
}

/// Exports a JSON-serializable promotion bundle (without raw attachment bytes; callers
/// download each verified attachment via `/api/tasks/:id/attachments/:attId`).
pub fn export_general_task_promote_bundle(
    source_root: &Path,
    source_task_id: &str,
    title: Option<&str>,
) -> MangosteenResult<ExportedPromoteBundle> {
    let bundle = prepare_general_task_promote_bundle(source_root, source_task_id, title)?;
    Ok(ExportedPromoteBundle {
        title: bundle.title,
        source_revision: bundle.source_task.revision,
        plan_markdown: bundle.plan_markdown,
        compacted_summary: bundle.compacted_summary,
        handoff_markdown: bundle.handoff_markdown,
        system_notice: bundle.system_notice,
        skipped_attachments_count: bundle.skipped_attachments_count,
        attachments: bundle
            .attachments
            .into_iter()
            .map(|item| ExportedPromoteAttachment {
                id: item.meta.id,
                name: item.meta.name,
                mime_type: item.meta.mime_type,
                size: item.meta.size,
                sha256: item.meta.sha256,
                source: item.meta.source,
                caption: item.meta.caption,
            })
            .collect(),
    })
}

#[derive(Debug, Clone)]
pub struct FinalizeSourceTaskPromotionInput {
    pub source_root: PathBuf,
    pub source_task_id: String,
    pub project_id: String,
    pub project_name: String,
    pub target_task_id: String,
    pub target_task_title: String,
    pub close_source: Option<bool>,
    pub profile_id: Option<String>,
    pub expected_source_revision: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalizeSourceTaskPromotionResult {
    pub source_closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_close_skipped_reason: Option<TaskPromotionCloseSkippedReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_update_error: Option<String>,
}

pub type SourceUpdatedCallback<'a> = &'a (dyn Fn(&Path, &str) + Send + Sync);

/// Records a completed promotion on the source general conversation and closes it
/// if requested and not busy, degrading cleanly to `source_update_error` on failure.
pub async fn finalize_source_task_promotion(
    input: FinalizeSourceTaskPromotionInput,
    executor: &dyn PromoteExecutorBridge,
    on_source_updated: Option<SourceUpdatedCallback<'_>>,
) -> MangosteenResult<FinalizeSourceTaskPromotionResult> {
    let source_root = canonical_root(&input.source_root)?;
    if !is_general_workspace(&source_root) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "仅支持在通用会话上记录转入结果",
        ));
    }
    let want_close_source = input.close_source != Some(false);
    let status = finalize_source_promotion_with_options(
        &source_root,
        &input.source_task_id,
        want_close_source,
        &input.project_id,
        &input.project_name,
        &input.target_task_id,
        &input.target_task_title,
        input.profile_id.as_deref(),
        input.expected_source_revision,
        executor,
        on_source_updated,
    )
    .await;
    Ok(FinalizeSourceTaskPromotionResult {
        source_closed: status.source_closed,
        source_close_skipped_reason: status.source_close_skipped_reason,
        source_update_error: status.source_update_error,
    })
}

struct SourcePromotionStatus {
    source_closed: bool,
    source_close_skipped_reason: Option<TaskPromotionCloseSkippedReason>,
    source_update_error: Option<String>,
}

#[allow(clippy::too_many_arguments)]
async fn finalize_source_promotion_best_effort(
    source_root: &Path,
    source_task_id: &str,
    want_close_source: bool,
    project_id: &str,
    project_name: &str,
    target_task_id: &str,
    target_task_title: &str,
    deps: &OrchestratePromoteGeneralTaskDeps<'_>,
) -> SourcePromotionStatus {
    finalize_source_promotion_with_options(
        source_root,
        source_task_id,
        want_close_source,
        project_id,
        project_name,
        target_task_id,
        target_task_title,
        None,
        None,
        deps.executor,
        deps.on_source_updated,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn finalize_source_promotion_with_options(
    source_root: &Path,
    source_task_id: &str,
    want_close_source: bool,
    project_id: &str,
    project_name: &str,
    target_task_id: &str,
    target_task_title: &str,
    profile_id: Option<&str>,
    expected_source_revision: Option<u64>,
    executor: &dyn PromoteExecutorBridge,
    on_source_updated: Option<SourceUpdatedCallback<'_>>,
) -> SourcePromotionStatus {
    let op_res: MangosteenResult<(TaskState, Option<TaskPromotionCloseSkippedReason>)> = async {
        if want_close_source {
            let attempt: MangosteenResult<RecordTaskPromotionResult> =
                if executor.supports_exclusive_task_lock() {
                    let slot: Arc<Mutex<Option<RecordTaskPromotionResult>>> =
                        Arc::new(Mutex::new(None));
                    let slot_inner = Arc::clone(&slot);
                    let src_root_owned = source_root.to_path_buf();
                    let src_task_owned = source_task_id.to_string();
                    let promo_input = RecordTaskPromotionInput {
                        profile_id: profile_id.map(ToString::to_string),
                        project_id: project_id.to_string(),
                        project_name: project_name.to_string(),
                        target_task_id: target_task_id.to_string(),
                        target_task_title: target_task_title.to_string(),
                        close_source: true,
                        expected_source_revision,
                    };
                    executor
                        .with_exclusive_task_lock(
                            source_root,
                            source_task_id,
                            "源通用会话正在运行，转入后将保持打开",
                            Box::new(move || {
                                Box::pin(async move {
                                    let rec = record_task_promotion(
                                        &src_root_owned,
                                        &src_task_owned,
                                        promo_input,
                                    )
                                    .await?;
                                    if let Ok(mut guard) = slot_inner.lock() {
                                        *guard = Some(rec);
                                    }
                                    Ok(())
                                })
                            }),
                        )
                        .await?;
                    slot.lock().ok().and_then(|mut g| g.take()).ok_or_else(|| {
                        MangosteenError::new(
                            MangosteenErrorCode::ExecutionFailed,
                            "记录通用会话转入信息失败",
                        )
                    })
                } else if executor.is_task_busy(source_root, source_task_id) {
                    Err(MangosteenError::new(
                        MangosteenErrorCode::AlreadyRunning,
                        "源通用会话正在运行，转入后将保持打开",
                    ))
                } else {
                    record_task_promotion(
                        source_root,
                        source_task_id,
                        RecordTaskPromotionInput {
                            profile_id: profile_id.map(ToString::to_string),
                            project_id: project_id.to_string(),
                            project_name: project_name.to_string(),
                            target_task_id: target_task_id.to_string(),
                            target_task_title: target_task_title.to_string(),
                            close_source: true,
                            expected_source_revision,
                        },
                    )
                    .await
                };

            match attempt {
                Ok(recorded) => Ok((recorded.state, recorded.close_skipped_reason)),
                Err(err) if err.code == MangosteenErrorCode::AlreadyRunning => {
                    let recorded = record_task_promotion(
                        source_root,
                        source_task_id,
                        RecordTaskPromotionInput {
                            profile_id: profile_id.map(ToString::to_string),
                            project_id: project_id.to_string(),
                            project_name: project_name.to_string(),
                            target_task_id: target_task_id.to_string(),
                            target_task_title: target_task_title.to_string(),
                            close_source: false,
                            expected_source_revision: None,
                        },
                    )
                    .await?;
                    Ok((
                        recorded.state,
                        Some(TaskPromotionCloseSkippedReason::Running),
                    ))
                }
                Err(err) => Err(err),
            }
        } else {
            let recorded = record_task_promotion(
                source_root,
                source_task_id,
                RecordTaskPromotionInput {
                    profile_id: profile_id.map(ToString::to_string),
                    project_id: project_id.to_string(),
                    project_name: project_name.to_string(),
                    target_task_id: target_task_id.to_string(),
                    target_task_title: target_task_title.to_string(),
                    close_source: false,
                    expected_source_revision: None,
                },
            )
            .await?;
            Ok((recorded.state, recorded.close_skipped_reason))
        }
    }
    .await;

    match op_res {
        Ok((state, close_skipped_reason)) => {
            if let Some(cb) = on_source_updated {
                cb(source_root, source_task_id);
            }
            SourcePromotionStatus {
                source_closed: state.status == TaskStatus::Closed,
                source_close_skipped_reason: close_skipped_reason,
                source_update_error: None,
            }
        }
        Err(err) => SourcePromotionStatus {
            source_closed: false,
            source_close_skipped_reason: None,
            source_update_error: Some(err.message),
        },
    }
}

/// End-to-end promotion orchestrator shared by the Hub HTTP API and channel
/// controllers (e.g. Feishu): promotes a general conversation into either a local
/// or remote-node project, records/archives the source conversation best-effort,
/// optionally dispatches an initial turn, and triggers UI/watcher callbacks.
pub async fn orchestrate_promote_general_task(
    input: OrchestratePromoteGeneralTaskInput,
    deps: OrchestratePromoteGeneralTaskDeps<'_>,
) -> MangosteenResult<OrchestratePromoteGeneralTaskResult> {
    let source_root = canonical_root(&input.source_root)?;
    if !is_general_workspace(&source_root) {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "仅支持从通用会话转入项目",
        ));
    }
    let target_project_id = input.target_project_id.trim().to_string();
    if target_project_id.is_empty() || target_project_id == GENERAL_WORKSPACE_ID {
        return Err(MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            "请选择有效的目标项目",
        ));
    }
    let want_close_source = input.close_source != Some(false);
    let trimmed_prompt = input
        .initial_prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let scoped_target = parse_scoped_project_id(&target_project_id);
    if scoped_target.is_remote {
        let Some(tunnel) = deps.node_tunnel else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                "目标远端节点当前离线，请待节点上线后再转入",
            ));
        };
        if !tunnel.is_node_online(&scoped_target.node_id) {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NodeOffline,
                "目标远端节点当前离线，请待节点上线后再转入",
            ));
        }
        let Some(remote_proj) = tunnel
            .list_remote_projects()
            .into_iter()
            .find(|p| p.id == target_project_id)
        else {
            return Err(MangosteenError::new(
                MangosteenErrorCode::NotFound,
                format!("未找到目标远端项目: {target_project_id}"),
            ));
        };

        let bundle = prepare_general_task_promote_bundle(
            &source_root,
            &input.source_task_id,
            input.title.as_deref(),
        )?;

        let mut staged_attachment_ids: Vec<String> = Vec::new();
        let mut attachment_metadata: Vec<PromotedAttachmentMetadataOverride> = Vec::new();
        if !bundle.attachments.is_empty() {
            let mut upload_files: Vec<RemoteUploadFile> =
                Vec::with_capacity(bundle.attachments.len());
            for item in &bundle.attachments {
                let bytes = read_verified_promoted_attachment_bytes(item)?;
                upload_files.push(RemoteUploadFile {
                    name: item.meta.name.clone(),
                    mime_type: item.meta.mime_type.clone(),
                    bytes,
                });
            }
            let uploaded = tunnel
                .upload_attachments(&scoped_target.node_id, upload_files)
                .await
                .map_err(|err| {
                    MangosteenError::new(
                        MangosteenErrorCode::ExecutionFailed,
                        if err.message.is_empty() {
                            "跨设备转入时附件上传失败".to_string()
                        } else {
                            err.message
                        },
                    )
                })?;
            staged_attachment_ids = uploaded.iter().map(|att| att.id.clone()).collect();
            for (index, att) in uploaded.iter().enumerate() {
                if let Some(src_meta) = bundle.attachments.get(index).map(|i| &i.meta)
                    && (src_meta.source.is_some() || src_meta.caption.is_some())
                {
                    attachment_metadata.push(PromotedAttachmentMetadataOverride {
                        staged_id: att.id.clone(),
                        source: src_meta.source,
                        caption: src_meta.caption.clone(),
                    });
                }
            }
        }

        let effective_use_worktree = input.use_worktree.unwrap_or(remote_proj.is_git_repo);
        let mut req_body = Map::new();
        req_body.insert("title".into(), Value::String(bundle.title.clone()));
        req_body.insert("useWorktree".into(), Value::Bool(effective_use_worktree));
        if let Some(bm) = input.branch_mode {
            req_body.insert(
                "branchMode".into(),
                serde_json::to_value(bm).unwrap_or(Value::Null),
            );
        }
        if let Some(ref br) = input.branch {
            req_body.insert("branch".into(), Value::String(br.clone()));
        }
        if let Some(bs) = input.branch_source {
            req_body.insert(
                "branchSource".into(),
                serde_json::to_value(bs).unwrap_or(Value::Null),
            );
        }
        if let Some(ref bb) = input.base_branch {
            req_body.insert("baseBranch".into(), Value::String(bb.clone()));
        }
        req_body.insert(
            "planMarkdown".into(),
            bundle
                .plan_markdown
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        req_body.insert(
            "compactedSummary".into(),
            bundle
                .compacted_summary
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        req_body.insert(
            "handoffMarkdown".into(),
            bundle
                .handoff_markdown
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        req_body.insert(
            "stagedAttachmentIds".into(),
            serde_json::to_value(&staged_attachment_ids).unwrap_or(Value::Array(vec![])),
        );
        if !attachment_metadata.is_empty() {
            req_body.insert(
                "attachmentMetadata".into(),
                serde_json::to_value(&attachment_metadata).unwrap_or(Value::Array(vec![])),
            );
        }
        req_body.insert(
            "systemNotice".into(),
            Value::String(bundle.system_notice.clone()),
        );
        if let Some(ref prompt) = trimmed_prompt {
            req_body.insert("initialPrompt".into(), Value::String(prompt.clone()));
        }
        if let Some(ref ov) = input.runner_override {
            req_body.insert(
                "runnerOverride".into(),
                serde_json::to_value(ov).unwrap_or(Value::Null),
            );
        }

        let remote_path = format!(
            "/api/tasks/import-promoted?project={}",
            encode_uri_component(&scoped_target.local_project_id)
        );
        let remote_res = tunnel
            .request_json(
                &scoped_target.node_id,
                "POST",
                &remote_path,
                Value::Object(req_body),
            )
            .await?;

        let detail_val = remote_res
            .get("detail")
            .cloned()
            .unwrap_or(Value::Object(Map::new()));
        let created_task_id = detail_val
            .get("state")
            .and_then(|s| s.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let created_task_title = detail_val
            .get("state")
            .and_then(|s| s.get("title"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| bundle.title.clone());
        let remote_project_name = format!("[{}] {}", remote_proj.node_name, remote_proj.name);

        let source_status = if !created_task_id.is_empty() {
            let st = finalize_source_promotion_best_effort(
                &source_root,
                &input.source_task_id,
                want_close_source,
                &target_project_id,
                &remote_project_name,
                &created_task_id,
                &created_task_title,
                &deps,
            )
            .await;
            if let Some(cb) = deps.on_target_created {
                cb(PromoteTargetCreatedInfo {
                    target_project_id: target_project_id.clone(),
                    target_root: PathBuf::from(&remote_proj.root),
                    node_id: Some(scoped_target.node_id.clone()),
                    task_id: created_task_id.clone(),
                    is_remote: true,
                });
            }
            st
        } else {
            SourcePromotionStatus {
                source_closed: false,
                source_close_skipped_reason: None,
                source_update_error: None,
            }
        };

        return Ok(OrchestratePromoteGeneralTaskResult {
            project_id: target_project_id,
            project_name: remote_project_name,
            target_root: PathBuf::from(remote_proj.root),
            node_id: Some(scoped_target.node_id),
            task_id: created_task_id,
            task_title: created_task_title,
            detail: PromotedTaskDetail::Remote(detail_val),
            copied_plan: remote_res
                .get("copiedPlan")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            copied_attachments_count: remote_res
                .get("copiedAttachmentsCount")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
            has_summary: remote_res
                .get("hasSummary")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            source_closed: source_status.source_closed,
            source_close_skipped_reason: source_status.source_close_skipped_reason,
            source_update_error: source_status.source_update_error,
            dispatch: remote_res.get("dispatch").cloned().filter(|v| !v.is_null()),
            dispatch_error: remote_res
                .get("dispatchError")
                .and_then(Value::as_str)
                .map(ToString::to_string),
        });
    }

    let Some(target_project) = (deps.resolve_local_project)(&target_project_id) else {
        return Err(MangosteenError::new(
            MangosteenErrorCode::NotFound,
            format!("未找到目标项目: {target_project_id}"),
        ));
    };
    let effective_use_worktree = input
        .use_worktree
        .unwrap_or_else(|| target_project.root.join(".git").exists());
    let promoted = promote_general_task_to_project(PromoteGeneralTaskInput {
        source_root: source_root.clone(),
        source_task_id: input.source_task_id.clone(),
        target_root: target_project.root.clone(),
        title: input.title,
        use_worktree: Some(effective_use_worktree),
        branch_mode: input.branch_mode,
        branch: input.branch,
        branch_source: input.branch_source,
        base_branch: input.base_branch,
    })
    .await?;

    let source_status = finalize_source_promotion_best_effort(
        &source_root,
        &input.source_task_id,
        want_close_source,
        &target_project.id,
        &target_project.name,
        &promoted.task.id,
        &promoted.task.title,
        &deps,
    )
    .await;

    if let Some(cb) = deps.on_target_created {
        cb(PromoteTargetCreatedInfo {
            target_project_id: target_project.id.clone(),
            target_root: target_project.root.clone(),
            node_id: None,
            task_id: promoted.task.id.clone(),
            is_remote: false,
        });
    }

    let mut dispatch_result: Option<Value> = None;
    let mut dispatch_error: Option<String> = None;
    if let Some(prompt) = trimmed_prompt {
        match deps
            .executor
            .dispatch_task_turn(
                &target_project.root,
                &promoted.task.id,
                PromoteDispatchTurnInput {
                    text: prompt,
                    mode: TaskInteractionMode::Auto,
                    runner_override: input.runner_override,
                    dispatch: "send".to_string(),
                },
            )
            .await
        {
            Ok(val) => dispatch_result = Some(val),
            Err(err) => dispatch_error = Some(err.message),
        }
    }

    let runtime = deps
        .executor
        .get_runtime_signals_for_root(&target_project.root)
        .get(&promoted.task.id)
        .copied()
        .unwrap_or_default();
    let detail = get_task(
        &target_project.root,
        &promoted.task.id,
        &GetTaskOptions {
            runtime,
            ..Default::default()
        },
    )?;

    Ok(OrchestratePromoteGeneralTaskResult {
        project_id: target_project.id,
        project_name: target_project.name,
        target_root: target_project.root,
        node_id: None,
        task_id: promoted.task.id,
        task_title: promoted.task.title,
        detail: PromotedTaskDetail::Local(Box::new(detail)),
        copied_plan: promoted.copied_plan,
        copied_attachments_count: promoted.copied_attachments_count,
        has_summary: promoted.has_summary,
        source_closed: source_status.source_closed,
        source_close_skipped_reason: source_status.source_close_skipped_reason,
        source_update_error: source_status.source_update_error,
        dispatch: dispatch_result,
        dispatch_error,
    })
}

/// Convenience alias for [`orchestrate_promote_general_task`].
pub async fn promote_general_task(
    input: OrchestratePromoteGeneralTaskInput,
    deps: OrchestratePromoteGeneralTaskDeps<'_>,
) -> MangosteenResult<OrchestratePromoteGeneralTaskResult> {
    orchestrate_promote_general_task(input, deps).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_scoped_project_id_handles_local_and_remote() {
        let local = parse_scoped_project_id("proj-123");
        assert!(!local.is_remote);
        assert_eq!(local.node_id, LOCAL_NODE_ID);
        assert_eq!(local.local_project_id, "proj-123");

        let explicit_local = parse_scoped_project_id("local::proj-123");
        assert!(!explicit_local.is_remote);
        assert_eq!(explicit_local.node_id, LOCAL_NODE_ID);
        assert_eq!(explicit_local.local_project_id, "local::proj-123");

        let remote = parse_scoped_project_id("mac-mini::proj-456");
        assert!(remote.is_remote);
        assert_eq!(remote.node_id, "mac-mini");
        assert_eq!(remote.local_project_id, "proj-456");

        let malformed = parse_scoped_project_id("::proj-456");
        assert!(!malformed.is_remote);
    }

    #[test]
    fn encode_uri_component_matches_js() {
        assert_eq!(encode_uri_component("a/b?c=1&d=2"), "a%2Fb%3Fc%3D1%26d%3D2");
        assert_eq!(encode_uri_component("proj-1_2.3"), "proj-1_2.3");
    }
}
