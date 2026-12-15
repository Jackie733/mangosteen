import { MangosteenError } from "../errors.ts";
import {
  HARNESS_IDS,
  OUTPUT_LANGUAGES,
  REASONING_EFFORTS,
  WORKSPACE_KINDS,
  type HarnessId,
  type ModelTarget,
  type OutputLanguage,
  type ProjectAutomationConfig,
  type ProjectCheckCommand,
  type ProjectChecksConfig,
  type ProjectGitHubConfig,
  type ProjectGiteeConfig,
  type ProjectMetadata,
  type ProjectWorktreeConfig,
  type ReasoningEffort,
  type WorkspaceKind,
} from "../types/project.ts";
import { SCHEMA_VERSION } from "../types/shared.ts";
import { GIT_BRANCH_RE, GITEE_ENTERPRISE_RE, GITHUB_REPO_RE } from "./git.ts";
import { assertSafeExtensionKeys, isRecord, isSafeInt, isSafeText, TOKEN_ID_RE } from "./primitives.ts";

function validateProjectGitHubConfig(raw: unknown): ProjectGitHubConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "project.json github 配置必须是对象");
  assertSafeExtensionKeys(raw, "project.github");
  if (raw.repo !== undefined && (typeof raw.repo !== "string" || !GITHUB_REPO_RE.test(raw.repo.trim()))) {
    throw new MangosteenError("corrupt_record", "project.github.repo 格式不合法");
  }
  if (
    raw.defaultBaseBranch !== undefined &&
    (typeof raw.defaultBaseBranch !== "string" || !GIT_BRANCH_RE.test(raw.defaultBaseBranch.trim()) || raw.defaultBaseBranch.includes("//"))
  ) {
    throw new MangosteenError("corrupt_record", "project.github.defaultBaseBranch 格式不合法");
  }
  return raw as unknown as ProjectGitHubConfig;
}

function validateProjectGiteeConfig(raw: unknown): ProjectGiteeConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "project.json gitee 配置必须是对象");
  assertSafeExtensionKeys(raw, "project.gitee");
  if (raw.repo !== undefined && (typeof raw.repo !== "string" || !GITHUB_REPO_RE.test(raw.repo.trim()))) {
    throw new MangosteenError("corrupt_record", "project.gitee.repo 格式不合法");
  }
  if (raw.enterprise !== undefined && (typeof raw.enterprise !== "string" || !GITEE_ENTERPRISE_RE.test(raw.enterprise.trim()))) {
    throw new MangosteenError("corrupt_record", "project.gitee.enterprise 格式不合法");
  }
  if (
    raw.defaultBaseBranch !== undefined &&
    (typeof raw.defaultBaseBranch !== "string" || !GIT_BRANCH_RE.test(raw.defaultBaseBranch.trim()) || raw.defaultBaseBranch.includes("//"))
  ) {
    throw new MangosteenError("corrupt_record", "project.gitee.defaultBaseBranch 格式不合法");
  }
  return raw as unknown as ProjectGiteeConfig;
}

function validateProjectAutomationConfig(raw: unknown): ProjectAutomationConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "project.json automation 配置必须是对象");
  assertSafeExtensionKeys(raw, "project.automation");
  if (
    typeof raw.autoCheck !== "boolean" ||
    typeof raw.autoHeal !== "boolean" ||
    (raw.autoReview !== undefined && typeof raw.autoReview !== "boolean")
  ) {
    throw new MangosteenError("corrupt_record", "project.automation 字段必须是布尔值");
  }
  return {
    autoCheck: raw.autoCheck,
    autoHeal: raw.autoHeal,
  };
}

function validateProjectChecksConfig(raw: unknown): ProjectChecksConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "project.json checks 配置必须是对象");
  assertSafeExtensionKeys(raw, "project.checks");
  if (!Array.isArray(raw.commands) || raw.commands.length > 16) {
    throw new MangosteenError("corrupt_record", "project.checks.commands 必须是最多 16 条的数组");
  }
  if (raw.failFast !== undefined && typeof raw.failFast !== "boolean") {
    throw new MangosteenError("corrupt_record", "project.checks.failFast 必须是布尔值");
  }
  const commands: ProjectCheckCommand[] = [];
  const used = new Set<string>();
  for (const entry of raw.commands) {
    if (!isRecord(entry)) throw new MangosteenError("corrupt_record", "check command 必须是对象");
    assertSafeExtensionKeys(entry, "project.checks.command");
    if (
      typeof entry.id !== "string" ||
      !TOKEN_ID_RE.test(entry.id) ||
      used.has(entry.id) ||
      !isSafeText(entry.name, 120) ||
      !isSafeText(entry.command, 512) ||
      (entry.runOnAutoCheck !== undefined && typeof entry.runOnAutoCheck !== "boolean") ||
      (entry.matchPaths !== undefined &&
        (!Array.isArray(entry.matchPaths) || entry.matchPaths.length > 32 || entry.matchPaths.some((p) => !isSafeText(p, 256))))
    ) {
      throw new MangosteenError("corrupt_record", "project.checks.command 字段不合法");
    }
    used.add(entry.id);
    commands.push({
      id: entry.id,
      name: entry.name.trim(),
      command: entry.command.trim(),
      ...(entry.runOnAutoCheck !== undefined ? { runOnAutoCheck: entry.runOnAutoCheck } : {}),
      ...(Array.isArray(entry.matchPaths) ? { matchPaths: entry.matchPaths.map((p) => String(p).trim()) } : {}),
    });
  }
  return {
    commands,
    ...(raw.failFast !== undefined ? { failFast: raw.failFast } : {}),
  };
}

function validateProjectWorktreeConfig(raw: unknown): ProjectWorktreeConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "project.json worktree 配置必须是对象");
  assertSafeExtensionKeys(raw, "project.worktree");
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new MangosteenError("corrupt_record", "project.worktree.enabled 必须是布尔值");
  }
  if (raw.copyFiles !== undefined) {
    if (!Array.isArray(raw.copyFiles) || raw.copyFiles.length > 64 || raw.copyFiles.some((f) => !isSafeText(f, 256))) {
      throw new MangosteenError("corrupt_record", "project.worktree.copyFiles 格式不合法");
    }
  }
  if (raw.setupScript !== undefined && !isSafeText(raw.setupScript, 2048, true)) {
    throw new MangosteenError("corrupt_record", "project.worktree.setupScript 格式不合法");
  }
  if (raw.previewCommand !== undefined && !isSafeText(raw.previewCommand, 2048, true)) {
    throw new MangosteenError("corrupt_record", "project.worktree.previewCommand 格式不合法");
  }
  if (raw.autoCleanupIdleHours !== undefined && !isSafeInt(raw.autoCleanupIdleHours, 0)) {
    throw new MangosteenError("corrupt_record", "project.worktree.autoCleanupIdleHours 必须是非负整数");
  }
  return raw as unknown as ProjectWorktreeConfig;
}

export function validateModelTarget(raw: unknown, label: string): ModelTarget {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", `${label} 必须是对象`);
  assertSafeExtensionKeys(raw, label);
  const rawHarness = typeof raw.harness === "string" ? raw.harness.trim() : "";
  const rawModel = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!(HARNESS_IDS as readonly string[]).includes(rawHarness)) {
    throw new MangosteenError("corrupt_record", `${label}.harness 格式不合法: ${String(raw.harness)}`);
  }
  if (!isSafeText(rawModel, 200)) {
    throw new MangosteenError("corrupt_record", `${label}.model 格式不合法`);
  }
  if (
    raw.reasoningEffort !== undefined &&
    (typeof raw.reasoningEffort !== "string" || !(REASONING_EFFORTS as readonly string[]).includes(raw.reasoningEffort))
  ) {
    throw new MangosteenError("corrupt_record", `${label}.reasoningEffort 格式不合法`);
  }
  return {
    harness: rawHarness as HarnessId,
    model: rawModel,
    ...(raw.reasoningEffort !== undefined ? { reasoningEffort: raw.reasoningEffort as ReasoningEffort } : {}),
  };
}

export function validateProjectMetadata(raw: unknown): ProjectMetadata {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "project.json 必须是对象");
  assertSafeExtensionKeys(raw, "project.json");
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new MangosteenError(
      "schema_mismatch",
      `不支持的 project.json schemaVersion: ${String(raw.schemaVersion)}（当前需要 v${SCHEMA_VERSION}）`,
    );
  }
  if (
    typeof raw.projectId !== "string" ||
    !TOKEN_ID_RE.test(raw.projectId) ||
    !isSafeText(raw.name, 120) ||
    (raw.privacyMode !== "local" && raw.privacyMode !== "tracked") ||
    !isSafeInt(raw.createdAt, 0) ||
    !isSafeInt(raw.updatedAt, 0)
  ) {
    throw new MangosteenError("corrupt_record", "project.json 字段损坏或缺失");
  }
  if (
    raw.kind !== undefined &&
    (typeof raw.kind !== "string" || !(WORKSPACE_KINDS as readonly string[]).includes(raw.kind))
  ) {
    throw new MangosteenError("corrupt_record", "project.json kind 格式不合法");
  }
  if (
    raw.outputLanguage !== undefined &&
    (typeof raw.outputLanguage !== "string" || !(OUTPUT_LANGUAGES as readonly string[]).includes(raw.outputLanguage))
  ) {
    throw new MangosteenError("corrupt_record", "project.json outputLanguage 格式不合法");
  }
  // Tolerate legacy `routing` on disk while stripping it from the normalized metadata view.
  const automation = validateProjectAutomationConfig(raw.automation);
  validateProjectChecksConfig(raw.checks);
  validateProjectGitHubConfig(raw.github);
  validateProjectGiteeConfig(raw.gitee);
  validateProjectWorktreeConfig(raw.worktree);
  const { routing: _legacyRouting, ...rest } = raw;
  return {
    ...(rest as unknown as ProjectMetadata),
    ...(raw.kind !== undefined ? { kind: raw.kind as WorkspaceKind } : {}),
    ...(automation ? { automation } : {}),
    ...(raw.outputLanguage !== undefined ? { outputLanguage: raw.outputLanguage as OutputLanguage } : {}),
  };
}
