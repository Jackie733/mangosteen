import { GitBranch, MessageSquare, Sparkles } from "lucide-react";
import type { DiscoveredSkill, TaskBranchMode } from "../../../../core/types.ts";
import { focusComposerInput } from "../../../lib/quickNewTask.ts";
import {
  useProjectBranchesQuery,
  useProjectQuery,
} from "../../../queries.ts";
import { EMPTY_DRAFT, useDraftStore } from "../../../stores/draftStore.ts";
import {
  resolveEffectiveBranchState,
  useLastBranchStore,
} from "../../../stores/lastBranchStore.ts";
import { BrandMark } from "../../BrandMark.tsx";

const MODE_SHORT_LABEL: Record<TaskBranchMode, string> = {
  spawn: "独立 Worktree (spawn)",
  attach: "续写分支 (attach)",
  main_dir: "主目录直跑",
};

export interface BlankTaskCanvasHeaderProps {
  title: string;
  projectId: string | null;
  taskId: string | null;
  isGeneral: boolean;
  hubReady: boolean;
}

export function BlankTaskCanvasHeader({
  title,
  projectId,
  taskId,
  isGeneral,
  hubReady,
}: BlankTaskCanvasHeaderProps) {
  const projectKey = projectId ?? "__local__";
  const draftKey = taskId ?? `__new__:${projectKey}`;

  const draft = useDraftStore((s) => s.draftsByKey[draftKey] ?? EMPTY_DRAFT);
  const rememberedBranch = useLastBranchStore((s) => s.selectionsByProject[projectKey] ?? null);

  const { data: projectData } = useProjectQuery(projectId, !isGeneral && hubReady);
  const { data: branchesData } = useProjectBranchesQuery(projectId, !isGeneral && hubReady);

  const fallbackBranch = projectData?.currentBranch ?? projectData?.defaultBranch ?? null;
  const effectiveBranch = !isGeneral
    ? resolveEffectiveBranchState({
        branches: branchesData,
        draftSelection: draft.branchSelection,
        remembered: rememberedBranch,
        legacyUseWorktree: draft.useWorktree,
        fallbackBranch,
      }).selection
    : null;

  const branchName = effectiveBranch
    ? effectiveBranch.branchSource === "remote"
      ? `origin/${effectiveBranch.branch}`
      : effectiveBranch.branch
    : fallbackBranch;

  const modeLabel = effectiveBranch
    ? MODE_SHORT_LABEL[effectiveBranch.branchMode]
    : draft.useWorktree
      ? MODE_SHORT_LABEL.spawn
      : MODE_SHORT_LABEL.main_dir;

  return (
    <div className="flex flex-1 basis-0 flex-col justify-end">
      <div
        data-testid="new-task-canvas"
        className="new-task-heading mb-6 flex flex-col items-center gap-2.5 px-4 text-center"
      >
        <BrandMark className="size-8" />
        <h2 className="text-xl font-semibold tracking-tight text-foreground">
          {title}
        </h2>
        {isGeneral ? (
          <div
            data-testid="blank-canvas-context-pill"
            className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-[var(--surface-sunken)] px-2.5 py-0.5 text-xs text-[var(--text-secondary)]"
          >
            <MessageSquare aria-hidden="true" className="size-3 opacity-75" />
            <span>无需绑定仓库 · 可随时转入项目任务</span>
          </div>
        ) : branchName ? (
          <div
            data-testid="blank-canvas-branch-pill"
            className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/70 bg-[var(--surface-sunken)] px-2.5 py-0.5 font-mono text-xs text-[var(--text-secondary)]"
          >
            <GitBranch aria-hidden="true" className="size-3 shrink-0 opacity-75" />
            <span className="truncate">{branchName}</span>
            <span aria-hidden="true" className="text-[var(--text-tertiary)]">·</span>
            <span className="shrink-0 font-sans text-[var(--text-tertiary)]">{modeLabel}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export interface BlankTaskSkillCapsulesProps {
  projectId: string | null;
  taskId: string | null;
  isGeneral: boolean;
  hubReady: boolean;
}

export function selectRepoQuickSkills(skills: readonly DiscoveredSkill[] | undefined, limit = 3): DiscoveredSkill[] {
  if (!skills || skills.length === 0) return [];
  return skills.filter((s) => s.source === "project").slice(0, limit);
}

export function BlankTaskSkillCapsules({
  projectId,
  taskId,
  isGeneral,
  hubReady,
}: BlankTaskSkillCapsulesProps) {
  const projectKey = projectId ?? "__local__";
  const draftKey = taskId ?? `__new__:${projectKey}`;
  const patchDraft = useDraftStore((s) => s.patchDraft);

  const { data: projectData } = useProjectQuery(projectId, !isGeneral && hubReady);
  const repoSkills = isGeneral ? [] : selectRepoQuickSkills(projectData?.skills, 3);

  const handleInsertSkill = (skillName: string) => {
    const prefix = `/${skillName} `;
    const prev = useDraftStore.getState().getDraft(draftKey).text;
    const nextText = !prev.trim()
      ? prefix
      : prev.startsWith(prefix)
        ? prev
        : `${prefix}${prev.trimStart()}`;
    patchDraft(draftKey, { text: nextText });
    focusComposerInput();
    window.requestAnimationFrame(() => {
      const el = document.getElementById("mgs-composer-input");
      if (el instanceof HTMLTextAreaElement) {
        const end = el.value.length;
        el.setSelectionRange(end, end);
      }
    });
  };

  return (
    <div className="flex flex-1 basis-0 flex-col items-center justify-start px-4 pt-3.5">
      {repoSkills.length > 0 && (
        <div
          data-testid="blank-canvas-skills"
          className="flex max-w-[680px] flex-wrap items-center justify-center gap-1.5"
        >
          <span className="text-xs text-[var(--text-tertiary)]">仓库 SKILL.md：</span>
          {repoSkills.map((skill) => (
            <button
              key={skill.name}
              type="button"
              data-testid={`blank-skill-capsule-${skill.name}`}
              title={skill.description || `插入 /${skill.name}`}
              onClick={() => handleInsertSkill(skill.name)}
              className="inline-flex h-7 max-w-56 items-center gap-1.5 rounded-full border border-border bg-[var(--surface-sunken)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--brand)]/30 hover:bg-[var(--brand-soft)] hover:text-[var(--brand-text)] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <Sparkles aria-hidden="true" className="size-3 shrink-0 opacity-75" />
              <span className="shrink-0 font-mono">/{skill.name}</span>
              {skill.description && (
                <span className="min-w-0 truncate text-[11px] opacity-75">{skill.description}</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
