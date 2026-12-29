import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  CornerDownRight,
  FileCode2,
  Folder,
  FolderGit2,
  FolderPlus,
  ListPlus,
  MessageSquare,
  Mic,
  MicOff,
  Paperclip,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { findPendingAsyncQuestionMessage } from "../../../core/elicitation.ts";
import {
  GENERAL_WORKSPACE_ID,
  GENERAL_WORKSPACE_NAME,
  LARGE_PASTE_THRESHOLD_BYTES,
  type DiscoveredSkill,
  type HarnessId,
  type ModelTarget,
  type PendingElicitationItem,
  type QueuedTurn,
  type ReasoningEffort,
  type TaskMessage,
  type AgentRunRecord,
} from "../../../core/types.ts";
import {
  filterHarnessSlashCommands,
  NO_ARG_HARNESS_SLASH_COMMANDS,
} from "../../../hub/harness_slash_commands.ts";
import { hasActiveModelVisibilityFilter } from "../../../hub/model_visibility.ts";
import { resolveQuotaPool } from "../../../hub/pricing.ts";
import { resolveConversationTarget } from "../../../hub/routing.ts";
import type { HarnessInfo } from "../../../hub/types.ts";
import { api, type LiveRunInfo } from "../../api.ts";
import {
  collectModelOptions,
  cycleReasoningEffort,
  filterRunnerModelOptions,
  getModelEffortCapability,
  pickDefaultOracleTarget,
  resolveNextEffortForModelSwitch,
  resolveRememberedModelTarget,
} from "../../lib/models.ts";
import { resolveModelVendor } from "../../lib/modelVendor.ts";
import { cn } from "../../lib/utils.ts";
import {
  isProjectNodeOffline,
  parseScopedProjectId,
  resolveNodeCooldowns,
  resolveNodeForProject,
  resolveNodeHarnesses,
  resolveNodeModelVisibility,
} from "../../lib/nodeScope.ts";
import { hasCoreSlashCommand, parseAskCommand, togglePlanCommandPrefix } from "../../lib/composerCommands.ts";
import {
  applyAuthoritativeTaskDetail,
  invalidateProjectTasks,
  qk,
  queryClient,
  useHubStateQuery,
  useProjectBranchesQuery,
  useProjectQuery,
  useTaskFilesQuery,
} from "../../queries.ts";
import {
  assembleTextWithPasteBlocks,
  countLines,
  detectPasteKind,
  normalizePastedText,
  shouldFoldPaste,
} from "../../lib/composerPaste.ts";
import { getIncompatibleSlashCommand, serializePlanQuotes } from "../../lib/planQuotes.ts";
import { computeLatestContextUsage, formatCompactTokens } from "../../lib/runUsage.ts";
import { makeChatScrollKey, setChatScrollSnapshot } from "../../stores/chatScrollStore.ts";
import {
  EMPTY_DRAFT,
  useDraftStore,
  type ClearAfterSendSnapshot,
  type DraftRollbackSnapshot,
} from "../../stores/draftStore.ts";
import { resolveEffectiveBranchState, useLastBranchStore } from "../../stores/lastBranchStore.ts";
import { useLastModelStore } from "../../stores/lastModelStore.ts";
import {
  EMPTY_OPTIMISTIC_QUEUED,
  filterUnconfirmedOptimisticQueued,
  optimisticTaskKey,
  useOptimisticStore,
} from "../../stores/optimisticStore.ts";
import { useStreamStore } from "../../stores/streamStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  Composer as UiComposer,
  ComposerActionGroup,
  ComposerActions,
  ComposerInput,
} from "../ui/composer.tsx";
import {
  Dialog,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu.tsx";
import { ModelPickerMenu } from "../ui/ModelPickerMenu.tsx";
import { ModelVendorIcon } from "../ui/ModelVendorIcon.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { BranchWorkspacePicker } from "./BranchWorkspacePicker.tsx";
import { ComposerHintLine, dispatchComposerLayoutSync } from "./composer/ComposerHintLine.tsx";
import { ComposerDock } from "./ComposerDock.tsx";
import { ComposerModelEffortPicker } from "./ComposerModelEffortPicker.tsx";
import { useDesktopComposerContext } from "./DesktopComposerContext.tsx";
import {
  detectApprovalRisk,
  dispatchFocusElicitationCard,
  FOCUS_ELICITATION_EVENT,
  type FocusElicitationDetail,
} from "./ElicitationCard.tsx";

function revealActiveMenuItem(viewport: HTMLElement | null, item: HTMLElement | null) {
  if (!viewport || !item) return;
  const viewportRect = viewport.getBoundingClientRect();
  const itemRect = item.getBoundingClientRect();
  if (itemRect.top < viewportRect.top) {
    viewport.scrollTop -= viewportRect.top - itemRect.top;
  } else if (itemRect.bottom > viewportRect.bottom) {
    viewport.scrollTop += itemRect.bottom - viewportRect.bottom;
  }
}

export function shouldFocusCreatedTask(input: {
  stayNewAfterCreate?: boolean;
  initialProjectId: string | null;
  initialSelectionVersion: number;
  currentProjectId: string | null;
  currentSelectedTaskId: string | null;
  currentSelectionVersion: number;
}): boolean {
  if (input.stayNewAfterCreate) return false;
  return (
    input.currentSelectionVersion === input.initialSelectionVersion &&
    input.currentSelectedTaskId === null &&
    (input.currentProjectId ?? null) === (input.initialProjectId ?? null)
  );
}

export interface SlashEntry {
  kind: "command" | "harness" | "skill";
  id: string;
  label: string;
  description: string;
  insertText?: string;
  badge?: string;
}

const CORE_SLASH_COMMANDS: SlashEntry[] = [
  { kind: "command", id: "plan", label: "/plan", description: "讨论或完善方案", insertText: "/plan " },
  { kind: "command", id: "ask", label: "/ask", description: "跨模型只读会诊", insertText: "/ask " },
  { kind: "command", id: "review", label: "/review", description: "审查当前 Diff", insertText: "/review" },
  { kind: "command", id: "check", label: "/check", description: "运行项目 Checks", insertText: "/check" },
  { kind: "command", id: "compact", label: "/compact", description: "压缩上下文", insertText: "/compact" },
];

const GENERAL_SLASH_COMMANDS: SlashEntry[] = [
  { kind: "command", id: "plan", label: "/plan", description: "讨论或完善方案", insertText: "/plan " },
  { kind: "command", id: "ask", label: "/ask", description: "跨模型只读会诊", insertText: "/ask " },
  { kind: "command", id: "compact", label: "/compact", description: "压缩上下文", insertText: "/compact" },
];

function harnessSlashBadge(harnessId: HarnessId): string {
  if (harnessId === "agy") return "AGY";
  if (harnessId === "acp") return "ACP";
  return harnessId.toUpperCase();
}

export function buildComposerSlashEntries(input: {
  isGeneral: boolean;
  skills: readonly DiscoveredSkill[];
  harnessId: HarnessId;
  harnesses: readonly HarnessInfo[];
  query: string;
}): SlashEntry[] {
  const coreEntries = input.isGeneral ? GENERAL_SLASH_COMMANDS : CORE_SLASH_COMMANDS;
  const skillEntries: SlashEntry[] = input.skills.map((s) => ({
    kind: "skill",
    id: s.name,
    label: `/${s.name}`,
    description: s.description || `${s.source === "project" ? "项目" : "全局"} Skill`,
  }));

  const reservedNames = new Set<string>([
    ...coreEntries.map((item) => item.id.toLowerCase()),
    ...skillEntries.map((item) => item.id.toLowerCase()),
  ]);

  const activeHarness = input.harnesses.find((h) => h.id === input.harnessId);
  const badge = harnessSlashBadge(input.harnessId);
  const filteredNative = filterHarnessSlashCommands(
    input.harnessId,
    activeHarness?.slashCommands ?? [],
    "runtime",
  );
  const harnessEntries: SlashEntry[] = [];
  for (const cmd of filteredNative) {
    const lower = cmd.name.toLowerCase();
    if (reservedNames.has(lower)) continue;
    reservedNames.add(lower);
    harnessEntries.push({
      kind: "harness",
      id: cmd.name,
      label: `/${cmd.name}`,
      description: cmd.description || `${badge} 原生指令`,
      insertText: NO_ARG_HARNESS_SLASH_COMMANDS.has(lower) ? `/${cmd.name}` : `/${cmd.name} `,
      badge,
    });
  }

  const all = [...coreEntries, ...harnessEntries, ...skillEntries];
  const q = input.query.trim().toLowerCase();
  return q
    ? all.filter((item) => item.id.toLowerCase().includes(q) || item.description.toLowerCase().includes(q))
    : all;
}

export function Composer({
  projectId,
  taskId,
  worktreePath = null,
  taskRuns,
  taskMessages = [],
  taskClosed,
  activeRun,
  activeOracleRun = null,
  taskBusy = false,
  queuedTurns,
  pendingElicitations,
  mobile = false,
}: {
  projectId: string | null;
  taskId: string | null;
  worktreePath?: string | null;
  taskRuns: AgentRunRecord[];
  taskMessages?: TaskMessage[];
  taskClosed: boolean;
  activeRun: LiveRunInfo | null;
  activeOracleRun?: LiveRunInfo | null;
  taskBusy?: boolean;
  queuedTurns: QueuedTurn[];
  pendingElicitations: PendingElicitationItem[];
  mobile?: boolean;
}) {
  const projectKey = projectId ?? "__local__";
  const draftKey = taskId ?? `__new__:${projectKey}`;
  const draft = useDraftStore((s) => s.draftsByKey[draftKey] ?? EMPTY_DRAFT);
  const patchDraft = useDraftStore((s) => s.patchDraft);
  const addMention = useDraftStore((s) => s.addMention);
  const removeMention = useDraftStore((s) => s.removeMention);
  const addAttachments = useDraftStore((s) => s.addAttachments);
  const removeAttachment = useDraftStore((s) => s.removeAttachment);
  const clearAfterSend = useDraftStore((s) => s.clearAfterSend);
  const restoreAfterSendFailure = useDraftStore((s) => s.restoreAfterSendFailure);
  const removePlanQuote = useDraftStore((s) => s.removePlanQuote);
  const addPasteBlock = useDraftStore((s) => s.addPasteBlock);
  const removePasteBlock = useDraftStore((s) => s.removePasteBlock);

  const selectTask = useUiStore((s) => s.selectTask);
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);
  const setAddProjectOpen = useUiStore((s) => s.setAddProjectOpen);
  const showToast = useUiStore((s) => s.showToast);

  const rememberedTarget = useLastModelStore((s) => s.targetsByProject[projectKey] ?? null);
  const rememberModel = useLastModelStore((s) => s.rememberModel);
  const rememberedOracleTarget = useLastModelStore((s) => s.oracleTargetsByProject[projectKey] ?? null);
  const rememberOracleModel = useLastModelStore((s) => s.rememberOracleModel);
  const effortByModelKey = useLastModelStore((s) => s.effortByModelKey);
  const rememberModelEffort = useLastModelStore((s) => s.rememberModelEffort);
  const rememberedBranch = useLastBranchStore((s) => s.selectionsByProject[projectKey] ?? null);
  const rememberBranch = useLastBranchStore((s) => s.rememberBranch);

  const { data: hub } = useHubStateQuery();
  const desktopCtx = useDesktopComposerContext();
  const { data: projectData } = useProjectQuery(projectId);
  const skills: DiscoveredSkill[] = projectData?.skills ?? [];
  const isGeneral = projectId === GENERAL_WORKSPACE_ID || projectData?.workspaceKind === "general";
  const hubProjects = hub?.hubMode ? (hub.projects ?? []) : [];
  const activeHubProject = hub?.hubMode && projectId && !isGeneral
    ? hubProjects.find((p) => p.id === projectId) ?? null
    : null;
  const isGitProject = isGeneral
    ? false
    : activeHubProject
      ? activeHubProject.isGitRepo
      : projectData !== undefined
        ? Boolean(projectData.currentBranch || projectData.defaultBranch)
        : true;
  const { data: branchesData, isLoading: branchesLoading } = useProjectBranchesQuery(
    projectId,
    !taskId && !isGeneral && isGitProject,
  );
  const mainBranchName = isGeneral
    ? null
    : (branchesData?.currentBranch ?? projectData?.currentBranch ?? projectData?.defaultBranch ?? null);
  const effectiveBranchState = useMemo(
    () =>
      !taskId && !isGeneral && isGitProject
        ? resolveEffectiveBranchState({
            branches: branchesData,
            draftSelection: draft.branchSelection,
            remembered: rememberedBranch,
            legacyUseWorktree: draft.useWorktree,
            fallbackBranch: mainBranchName,
          })
        : { selection: null, error: null, isExplicitDraft: false },
    [taskId, isGeneral, isGitProject, branchesData, draft.branchSelection, rememberedBranch, draft.useWorktree, mainBranchName],
  );
  const effectiveBranchSelection = effectiveBranchState.selection;
  const branchSelectionError = effectiveBranchState.error;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [submittingCounts, setSubmittingCounts] = useState<Record<string, number>>({});
  const submittingCountsRef = useRef<Record<string, number>>({});
  const submitting = (submittingCounts[draftKey] ?? 0) > 0;
  const beginSubmit = (key: string): boolean => {
    if ((submittingCountsRef.current[key] ?? 0) > 0) return false;
    submittingCountsRef.current = { ...submittingCountsRef.current, [key]: 1 };
    setSubmittingCounts(submittingCountsRef.current);
    return true;
  };
  const endSubmit = (key: string) => {
    const current = submittingCountsRef.current[key] ?? 0;
    if (current <= 1) {
      const { [key]: _, ...rest } = submittingCountsRef.current;
      submittingCountsRef.current = rest;
    } else {
      submittingCountsRef.current = { ...submittingCountsRef.current, [key]: current - 1 };
    }
    setSubmittingCounts(submittingCountsRef.current);
  };
  const [reopening, setReopening] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [menuIdx, setMenuIdx] = useState(0);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [oraclePopoverOpen, setOraclePopoverOpen] = useState(false);
  const [projectSheetOpen, setProjectSheetOpen] = useState(false);
  const [desktopProjectPopoverOpen, setDesktopProjectPopoverOpen] = useState(false);
  const [desktopAddDevicePickerOpen, setDesktopAddDevicePickerOpen] = useState(false);
  const [projectQuery, setProjectQuery] = useState("");
  const [oracleQuery, setOracleQuery] = useState("");
  const [dismissedAsyncMsgIds, setDismissedAsyncMsgIds] = useState<ReadonlySet<string>>(new Set());
  const [composerFocused, setComposerFocused] = useState(false);
  const [steerBypass, setSteerBypass] = useState(false);
  const [activeElicitationId, setActiveElicitationId] = useState<string | null>(null);
  const [dictating, setDictating] = useState(false);
  const speechRecognitionRef = useRef<{ stop: () => void } | null>(null);
  const speechSupported =
    mobile &&
    typeof window !== "undefined" &&
    Boolean(
      (window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown })
        .SpeechRecognition ||
        (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition,
    );
  const pendingMorphFocusRef = useRef<FocusElicitationDetail | null>(null);
  const composerCardWrapRef = useRef<HTMLDivElement | null>(null);
  const lastComposerHeightRef = useRef<number | null>(null);
  const slashMenuViewportRef = useRef<HTMLDivElement | null>(null);
  const mentionMenuViewportRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      try {
        speechRecognitionRef.current?.stop();
      } catch {
        // ignore stop errors on unmount
      }
      speechRecognitionRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (slashQuery === null) return;
    revealActiveMenuItem(
      slashMenuViewportRef.current,
      slashMenuViewportRef.current?.querySelector<HTMLElement>(`[data-menu-idx="${menuIdx}"]`) ?? null,
    );
  }, [slashQuery, menuIdx]);

  useEffect(() => {
    if (mentionQuery === null) return;
    revealActiveMenuItem(
      mentionMenuViewportRef.current,
      mentionMenuViewportRef.current?.querySelector<HTMLElement>(`[data-menu-idx="${menuIdx}"]`) ?? null,
    );
  }, [mentionQuery, menuIdx]);

  const contextUsage = useMemo(
    () => (taskId ? computeLatestContextUsage(taskRuns, taskMessages) : null),
    [taskId, taskRuns, taskMessages],
  );

  const isRunning = Boolean(activeRun && activeRun.status === "running");
  const isBusy = isRunning || taskBusy;
  const isRestagingAttachments = Boolean(draft.restagingAttachmentsToken);
  const activeAsyncQuestions = useMemo(() => {
    if (!taskId || taskClosed || isBusy || pendingElicitations.length > 0) return null;
    const pendingMsg = findPendingAsyncQuestionMessage(taskMessages);
    if (!pendingMsg || !pendingMsg.questions || dismissedAsyncMsgIds.has(pendingMsg.id)) {
      return null;
    }
    return { messageId: pendingMsg.id, fields: pendingMsg.questions };
  }, [taskId, taskClosed, isBusy, pendingElicitations.length, taskMessages, dismissedAsyncMsgIds]);

  const hasPendingApproval = pendingElicitations.length > 0 || Boolean(activeAsyncQuestions);
  const activeElicitation = useMemo(() => {
    if (pendingElicitations.length === 0) return null;
    if (activeElicitationId) {
      const matched = pendingElicitations.find((item) => item.elicitationId === activeElicitationId);
      if (matched) return matched;
    }
    return pendingElicitations[0]!;
  }, [pendingElicitations, activeElicitationId]);
  const approvalRisk = useMemo(() => detectApprovalRisk(activeElicitation), [activeElicitation]);
  const isMorphed = !mobile && hasPendingApproval && !steerBypass;
  const isSteerBypass = !mobile && hasPendingApproval && steerBypass;

  useEffect(() => {
    setSteerBypass(false);
  }, [taskId]);

  useEffect(() => {
    if (!hasPendingApproval && steerBypass) {
      setSteerBypass(false);
    }
  }, [hasPendingApproval, steerBypass]);

  useEffect(() => {
    if (pendingElicitations.length === 0) {
      if (activeElicitationId !== null) setActiveElicitationId(null);
      return;
    }
    if (!activeElicitationId || !pendingElicitations.some((item) => item.elicitationId === activeElicitationId)) {
      setActiveElicitationId(pendingElicitations[0]!.elicitationId);
    }
  }, [activeElicitationId, pendingElicitations]);

  // Ensure mgs:focus-elicitation switches back from free-input bypass into the target approval card.
  useEffect(() => {
    if (mobile) return;
    const onFocusReq = (ev: Event) => {
      const detail = (ev as CustomEvent<FocusElicitationDetail | undefined>).detail;
      if (!hasPendingApproval) return;
      if (detail && pendingElicitations.length > 0) {
        const matched = detail.targetId
          ? pendingElicitations.find((item) => item.elicitationId === detail.targetId)
          : detail.toolCallId
            ? pendingElicitations.find((item) => item.toolCallId === detail.toolCallId)
            : undefined;
        if (matched && matched.elicitationId !== activeElicitationId) {
          setActiveElicitationId(matched.elicitationId);
        }
      }
      if (steerBypass) {
        pendingMorphFocusRef.current = detail ?? {};
        setSteerBypass(false);
      }
    };
    window.addEventListener(FOCUS_ELICITATION_EVENT, onFocusReq);
    return () => window.removeEventListener(FOCUS_ELICITATION_EVENT, onFocusReq);
  }, [mobile, hasPendingApproval, pendingElicitations, activeElicitationId, steerBypass]);

  useEffect(() => {
    if (!isMorphed || !pendingMorphFocusRef.current) return;
    const pendingDetail = pendingMorphFocusRef.current;
    pendingMorphFocusRef.current = null;
    const frame = window.requestAnimationFrame(() => {
      dispatchFocusElicitationCard(pendingDetail);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isMorphed]);

  // Notify MessageFeed via rAF when Composer height changes (especially during in-place approval morph)
  // so bottom-anchored feeds never let the morphed card cover the last assistant message.
  useEffect(() => {
    const el = composerCardWrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let frameId: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextHeight = entry.contentRect.height;
      const prevHeight = lastComposerHeightRef.current;
      lastComposerHeightRef.current = nextHeight;
      if (prevHeight === null || Math.abs(nextHeight - prevHeight) < 0.5) return;
      const delta = nextHeight - prevHeight;
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        dispatchComposerLayoutSync({ height: nextHeight, delta, morphed: isMorphed });
      });
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (frameId !== null) window.cancelAnimationFrame(frameId);
    };
  }, [isMorphed]);
  const canSteer = Boolean(
    activeRun && isRunning
    && activeRun.capabilities?.steerMode && activeRun.capabilities.steerMode !== "none"
    // One-shot runs (e.g. delivery summarize) and read-only plan runs cannot
    // receive an auto-mode steer, and explicit slash commands always queue.
    && (activeRun.action === "turn" || activeRun.action === "heal")
    && !hasCoreSlashCommand(draft.text),
  );
  const isCancelAndContinueSteer = activeRun?.capabilities?.steerMode === "cancel_and_continue";

  const { data: filesData } = useTaskFilesQuery(projectId, taskId, mentionQuery ?? "", mentionQuery !== null && Boolean(taskId));
  const mentionFiles = filesData?.files ?? [];

  const isRemoteProject = parseScopedProjectId(projectId).isRemote;
  const harnesses = useMemo(() => resolveNodeHarnesses(hub, projectId), [hub, projectId]);
  const nodeCooldowns = useMemo(() => resolveNodeCooldowns(hub, projectId), [hub, projectId]);
  const nodeOffline = isProjectNodeOffline(hub, projectId);
  const currentNode = resolveNodeForProject(hub, projectId);
  const modelVisibility = useMemo(() => resolveNodeModelVisibility(hub, projectId), [hub, projectId]);
  const hasVisibilityFilter = hasActiveModelVisibilityFilter(modelVisibility);

  const rememberedRunner = taskId ? null : resolveRememberedModelTarget(harnesses, rememberedTarget, modelVisibility);
  const activeTarget =
    draft.runnerOverride ??
    (taskId
      ? resolveConversationTarget(harnesses, taskRuns, modelVisibility)
      : rememberedRunner ?? resolveConversationTarget(harnesses, [], modelVisibility));
  const slashItems = useMemo<SlashEntry[]>(() => {
    if (slashQuery === null) return [];
    return buildComposerSlashEntries({
      isGeneral,
      skills,
      harnessId: activeTarget.harness,
      harnesses,
      query: slashQuery,
    });
  }, [skills, slashQuery, isGeneral, activeTarget.harness, harnesses]);
  const preserveKey = taskId || draft.runnerOverride ? `${activeTarget.harness}::${activeTarget.model}` : undefined;
  const modelOptions = useMemo(
    () => collectModelOptions(harnesses, modelVisibility, preserveKey),
    [harnesses, modelVisibility, preserveKey],
  );
  const allActiveRuns = useStreamStore((s) => s.activeRuns);
  const activePoolCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const run of Object.values(allActiveRuns)) {
      if (run.action === "summarize") continue;
      const pool = resolveQuotaPool(run.harness, run.model).quotaPool;
      counts[pool] = (counts[pool] ?? 0) + 1;
    }
    return counts;
  }, [allActiveRuns]);
  const activeCountByOptionKey = useMemo(() => {
    const map: Record<string, number> = {};
    for (const option of modelOptions) {
      const pool = resolveQuotaPool(option.harnessId, option.modelId).quotaPool;
      const count = activePoolCounts[pool] ?? 0;
      if (count > 0) map[option.key] = count;
    }
    return map;
  }, [modelOptions, activePoolCounts]);
  const activeTargetPool = resolveQuotaPool(activeTarget.harness, activeTarget.model);
  const activeTargetPoolCount = activePoolCounts[activeTargetPool.quotaPool] ?? 0;
  const cooldownUntilByOptionKey = useMemo(() => {
    const map: Record<string, number> = {};
    const now = Date.now();
    const activeCooldowns = nodeCooldowns.activeCooldowns;
    const poolCooldowns = nodeCooldowns.poolCooldowns;
    for (const option of modelOptions) {
      const modelUntil =
        activeCooldowns.find((c) => c.harness === option.harnessId && c.model === option.modelId)?.until ?? 0;
      const pool = resolveQuotaPool(option.harnessId, option.modelId).quotaPool;
      const poolUntil = poolCooldowns[pool] ?? 0;
      const maxUntil = Math.max(modelUntil, poolUntil);
      if (maxUntil > now) map[option.key] = maxUntil;
    }
    return map;
  }, [modelOptions, nodeCooldowns]);
  const activeTargetCooldownUntil =
    cooldownUntilByOptionKey[`${activeTarget.harness}::${activeTarget.model}`] ??
    ((nodeCooldowns.poolCooldowns[activeTargetPool.quotaPool] ?? 0) > Date.now()
      ? nodeCooldowns.poolCooldowns[activeTargetPool.quotaPool]
      : undefined);
  const activeTargetCooldownLabel =
    activeTargetCooldownUntil && activeTargetCooldownUntil > Date.now()
      ? `${Math.max(1, Math.ceil((activeTargetCooldownUntil - Date.now()) / 60_000))}m`
      : null;
  const askCmd = useMemo(() => parseAskCommand(draft.text), [draft.text]);
  const isOracleRunning = Boolean(activeOracleRun && activeOracleRun.status === "running");
  const oracleTarget = useMemo(
    () =>
      pickDefaultOracleTarget({
        harnesses,
        leadTarget: activeTarget,
        rememberedOracle: rememberedOracleTarget,
        modelVisibility,
        cooldownUntilByOptionKey,
      }),
    [harnesses, activeTarget, rememberedOracleTarget, modelVisibility, cooldownUntilByOptionKey],
  );
  const oracleOptions = useMemo(
    () => collectModelOptions(harnesses, modelVisibility, `${oracleTarget.harness}::${oracleTarget.model}`),
    [harnesses, modelVisibility, oracleTarget.harness, oracleTarget.model],
  );
  const effortCap = getModelEffortCapability(harnesses, activeTarget.harness, activeTarget.model);
  const currentEffort =
    effortCap.mode === "configurable" &&
    activeTarget.reasoningEffort &&
    effortCap.efforts.includes(activeTarget.reasoningEffort)
      ? activeTarget.reasoningEffort
      : undefined;

  const applyComposerEffort = (nextEffort: ReasoningEffort | undefined) => {
    const next: ModelTarget = {
      harness: activeTarget.harness,
      model: activeTarget.model,
      ...(nextEffort ? { reasoningEffort: nextEffort } : {}),
    };
    patchDraft(draftKey, { runnerOverride: next });
    rememberModel(projectKey, next);
    rememberModelEffort(`${activeTarget.harness}::${activeTarget.model}`, nextEffort);
  };

  const focusInput = () => {
    document.getElementById("mgs-composer-input")?.focus();
  };

  const handleMobileTriggerSlash = () => {
    if (taskClosed || nodeOffline) return;
    if (slashQuery !== null) {
      setSlashQuery(null);
      return;
    }
    const nextText = draft.text.trim().length === 0 ? "/" : draft.text.startsWith("/") ? draft.text : `/${draft.text}`;
    patchDraft(draftKey, { text: nextText });
    setSlashQuery(nextText.slice(1).split(/\s/)[0] ?? "");
    setMentionQuery(null);
    setMenuIdx(0);
    window.requestAnimationFrame(() => focusInput());
  };

  const handleMobileTriggerMention = () => {
    if (taskClosed || nodeOffline || !taskId || isGeneral) return;
    if (mentionQuery !== null) {
      setMentionQuery(null);
      return;
    }
    const current = draft.text;
    const needsSpace = current.length > 0 && !/[\s([{"'`]$/.test(current);
    const nextText = current.endsWith("@") ? current : `${current}${needsSpace ? " " : ""}@`;
    patchDraft(draftKey, { text: nextText });
    setMentionQuery("");
    setSlashQuery(null);
    setMenuIdx(0);
    window.requestAnimationFrame(() => focusInput());
  };

  const handleToggleDictation = () => {
    if (!speechSupported || taskClosed || nodeOffline) return;
    if (dictating && speechRecognitionRef.current) {
      try {
        speechRecognitionRef.current.stop();
      } catch {
        // ignore
      }
      speechRecognitionRef.current = null;
      setDictating(false);
      return;
    }
    const win = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        continuous: boolean;
        interimResults: boolean;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        continuous: boolean;
        interimResults: boolean;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
    };
    const Ctor = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!Ctor) return;
    try {
      const rec = new Ctor();
      rec.lang = "zh-CN";
      rec.continuous = false;
      rec.interimResults = false;
      rec.onresult = (ev) => {
        const parts: string[] = [];
        for (let i = 0; i < ev.results.length; i += 1) {
          const item = ev.results[i]?.[0]?.transcript;
          if (item) parts.push(item);
        }
        const spoken = parts.join("").trim();
        if (spoken) {
          const latest = useDraftStore.getState().getDraft(draftKey).text;
          const sep = latest.length > 0 && !/\s$/.test(latest) ? " " : "";
          patchDraft(draftKey, { text: `${latest}${sep}${spoken}` });
        }
      };
      rec.onerror = () => {
        setDictating(false);
        speechRecognitionRef.current = null;
      };
      rec.onend = () => {
        setDictating(false);
        speechRecognitionRef.current = null;
      };
      speechRecognitionRef.current = rec;
      setDictating(true);
      rec.start();
    } catch {
      setDictating(false);
      speechRecognitionRef.current = null;
      showToast("语音输入启动失败", "warning");
    }
  };

  const handleUploadFiles = async (files: File[]) => {
    if (files.length === 0) return;
    if (nodeOffline) {
      showToast(`设备「${currentNode?.name ?? "远端节点"}」当前离线，无法上传附件`, "warning");
      return;
    }
    setUploading(true);
    try {
      const res = await api.uploadFiles(files, projectId);
      addAttachments(draftKey, res.attachments);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "上传附件失败", "error");
    } finally {
      setUploading(false);
    }
  };

  const handleTogglePlanPrefix = () => {
    if (taskClosed) return;
    const inputEl = document.getElementById("mgs-composer-input") as HTMLTextAreaElement | null;
    const prevText = draft.text;
    const nextText = togglePlanCommandPrefix(prevText);
    const prevPos = inputEl?.selectionEnd ?? prevText.length;
    const nextPos = Math.max(0, Math.min(nextText.length, prevPos + (nextText.length - prevText.length)));
    patchDraft(draftKey, { text: nextText });
    setSlashQuery(null);
    window.requestAnimationFrame(() => {
      const el = document.getElementById("mgs-composer-input") as HTMLTextAreaElement | null;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextPos, nextPos);
    });
  };

  const optKey = optimisticTaskKey(projectId, taskId);
  const optimisticQueuedRaw = useOptimisticStore((s) =>
    taskId ? (s.queuedByKey[optKey] ?? EMPTY_OPTIMISTIC_QUEUED) : EMPTY_OPTIMISTIC_QUEUED,
  );
  const effectiveQueuedTurns = useMemo<QueuedTurn[]>(() => {
    const pending = filterUnconfirmedOptimisticQueued(optimisticQueuedRaw, queuedTurns);
    if (pending.length === 0) return queuedTurns;
    return [
      ...queuedTurns,
      ...pending.map((item) => ({
        id: item.tempId,
        createdAt: item.createdAt,
        text: item.text,
        mode: item.mode,
      })),
    ];
  }, [optimisticQueuedRaw, queuedTurns]);

  const submitMessage = async (opts: { dispatch?: "send" | "steer" | "queue"; stayNewAfterCreate?: boolean } = {}) => {
    const userText = draft.text.trim();
    const pasteBlocks = [...(draft.pasteBlocks ?? [])];
    if ((!userText && pasteBlocks.length === 0) || submitting || taskClosed || nodeOffline || isRestagingAttachments) return;
    const planQuotes = [...(draft.planQuotes ?? [])];
    const incompatible = planQuotes.length > 0 ? getIncompatibleSlashCommand(userText) : null;
    if (incompatible) {
      showToast(
        `/${incompatible} 不支持携带计划引用：计划引用请使用普通消息或 /plan，或先移除引用`,
        "error",
      );
      return;
    }
    if (!taskId && branchSelectionError) {
      showToast(branchSelectionError, "error");
      return;
    }
    const { text: assembledText, pasteBlockHints } = assembleTextWithPasteBlocks(userText, pasteBlocks);
    const text = serializePlanQuotes(assembledText, planQuotes);
    const parsedAsk = parseAskCommand(text);
    if (parsedAsk.isAsk) {
      if (!taskId) {
        showToast("请先创建或打开任务后再使用 /ask 跨模型会诊", "warning");
        return;
      }
      if (!parsedAsk.question) {
        showToast("请输入会诊问题，例如：/ask 这个设计有没有并发竞态？", "warning");
        return;
      }
      if (isOracleRunning) {
        showToast("当前任务已有进行中的会诊，请等待完成或先停止", "warning");
        return;
      }
      const stagedAttachments = [...draft.attachments];
      const sentMentions = [...draft.mentions];
      const clearSnapshot: ClearAfterSendSnapshot = {
        text: draft.text,
        attachmentIds: stagedAttachments.map((a) => a.id),
        mentions: sentMentions,
        planQuoteIds: planQuotes.map((q) => q.id),
        pasteBlockIds: pasteBlocks.map((b) => b.id),
        skillName: draft.skillName,
      };
      const rollbackSnapshot: DraftRollbackSnapshot = {
        text: draft.text,
        attachments: stagedAttachments,
        mentions: sentMentions,
        planQuotes,
        pasteBlocks,
        skillName: draft.skillName,
      };
      if (!beginSubmit(draftKey)) return;
      setSlashQuery(null);
      setMentionQuery(null);
      setOraclePopoverOpen(false);
      clearAfterSend(draftKey, clearSnapshot);
      try {
        const res = await api.consultTask(
          taskId,
          {
            question: parsedAsk.question,
            target: oracleTarget,
            mentions: sentMentions,
            stagedAttachmentIds: stagedAttachments.map((a) => a.id),
          },
          projectId,
        );
        applyAuthoritativeTaskDetail(projectId, res.detail, {
          preserveWorkspaceDerivedStats: true,
          upsertTaskList: true,
        });
        void queryClient.invalidateQueries({ queryKey: qk.task(projectId, taskId) });
      } catch (err) {
        restoreAfterSendFailure(draftKey, rollbackSnapshot);
        showToast(err instanceof Error ? err.message : "发起跨模型会诊失败", "error");
      } finally {
        endSubmit(draftKey);
      }
      return;
    }

    const slashMatch = /^\/(plan|review|check|compact)(?:\s|$)/i.exec(text.trim());
    const slashCommand = slashMatch ? (slashMatch[1]!.toLowerCase() as "plan" | "review" | "check" | "compact") : undefined;
    const sentAt = Date.now();
    const stagedAttachments = [...draft.attachments];
    const sentMentions = [...draft.mentions];
    const sentSkillName = draft.skillName;
    const sentRunnerOverride = draft.runnerOverride;
    const sentBranchSelection = draft.branchSelection;
    const clearSnapshot: ClearAfterSendSnapshot = {
      text: draft.text,
      attachmentIds: stagedAttachments.map((a) => a.id),
      mentions: sentMentions,
      planQuoteIds: planQuotes.map((q) => q.id),
      pasteBlockIds: pasteBlocks.map((b) => b.id),
      skillName: sentSkillName,
    };
    const rollbackSnapshot: DraftRollbackSnapshot = {
      text: draft.text,
      attachments: stagedAttachments,
      mentions: sentMentions,
      planQuotes,
      pasteBlocks,
      skillName: sentSkillName,
    };

    const tempId = `opt-${sentAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const queuedTempId = `opt-q-${sentAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const optimisticStore = useOptimisticStore.getState();

    if (!beginSubmit(draftKey)) return;
    setSlashQuery(null);
    setMentionQuery(null);
    // Immediately clear composer input (< 16ms) before awaiting network; restore losslessly on error.
    clearAfterSend(draftKey, clearSnapshot);

    try {
      const stagedAttachmentIds = stagedAttachments.map((a) => a.id);
      if (!taskId) {
        const { taskSelectionVersion: initialSelectionVersion } = useUiStore.getState();
        const branchMode = isGeneral
          ? "main_dir"
          : (effectiveBranchSelection?.branchMode ?? (draft.useWorktree ? "spawn" : "main_dir"));
        if (!opts.stayNewAfterCreate) {
          optimisticStore.addMessage({
            tempId,
            projectId,
            taskId: null,
            dispatch: "send",
            text,
            sentAt,
            mode: slashCommand === "plan" ? "plan" : "auto",
            ...(slashCommand ? { slashCommand } : {}),
            ...(sentSkillName ? { skillName: sentSkillName } : {}),
            ...(sentMentions.length > 0 ? { mentions: sentMentions } : {}),
            ...(stagedAttachments.length > 0 ? { attachments: stagedAttachments } : {}),
            baselineLastMessageId: null,
            creatingTask: true,
            creatingLabel: isGeneral || branchMode === "main_dir" ? "正在创建会话…" : "正在准备隔离工作区…",
          });
        }
        const res = await api.createTask(
          {
            initialPrompt: text,
            mode: "auto",
            useWorktree: isGeneral ? false : branchMode !== "main_dir",
            ...(!isGeneral && isGitProject && effectiveBranchSelection
              ? {
                  branchMode,
                  branch: effectiveBranchSelection.branch,
                  branchSource: effectiveBranchSelection.branchSource,
                }
              : {}),
            stagedAttachmentIds,
            mentions: sentMentions,
            ...(pasteBlockHints.length > 0 ? { pasteBlockHints } : {}),
            // Keep the dispatched target aligned with what the Composer shows: an explicit pick
            // or the project's remembered model; for remote nodes always send the displayed target
            // so the remote executor does not fall back to different node-local preferences.
            runnerOverride:
              sentRunnerOverride ?? rememberedRunner ?? (isRemoteProject ? activeTarget : undefined),
            skillName: sentSkillName ?? undefined,
          },
          projectId,
        );
        if (!opts.stayNewAfterCreate) {
          optimisticStore.removeMessage(projectId, null, tempId);
        }
        // The blank-canvas draft is reused by later new tasks: drop this task's one-off overrides
        // only if the user has not already picked new ones while creation was in flight.
        const latestDraft = useDraftStore.getState().getDraft(draftKey);
        const draftResetPatch: Partial<typeof latestDraft> = {};
        if (latestDraft.runnerOverride === sentRunnerOverride) {
          draftResetPatch.runnerOverride = null;
        }
        if (latestDraft.branchSelection === sentBranchSelection) {
          draftResetPatch.branchSelection = null;
        }
        if (Object.keys(draftResetPatch).length > 0) {
          patchDraft(draftKey, draftResetPatch);
        }
        const dispatched = res.dispatch;
        const matchedActiveRun = dispatched?.runId
          ? (useStreamStore.getState().activeRuns[dispatched.runId] ?? null)
          : null;
        // Pre-populate detail + task list cache BEFORE selectTask so frame 1 renders with zero skeleton flash,
        // then mark the task detail stale so any fast run/fallback settled while POST /api/tasks was in flight
        // reconciles immediately instead of waiting for staleTime (10s).
        applyAuthoritativeTaskDetail(projectId, res.detail, {
          activeRun: matchedActiveRun,
          upsertTaskList: true,
        });
        void queryClient.invalidateQueries({ queryKey: qk.task(projectId, res.detail.state.id) });
        void queryClient.invalidateQueries({ queryKey: projectId ? ["tasks", projectId] : ["tasks"] });
        void queryClient.invalidateQueries({ queryKey: qk.hub });
        void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
        if (projectId) {
          void queryClient.invalidateQueries({ queryKey: qk.worktreeOverlaps(projectId) });
          void queryClient.invalidateQueries({ queryKey: qk.projectBranches(projectId) });
        }
        const selection = useUiStore.getState();
        const shouldAutoSelect = shouldFocusCreatedTask({
          stayNewAfterCreate: opts.stayNewAfterCreate,
          initialProjectId: projectId,
          initialSelectionVersion,
          currentProjectId: selection.activeProjectId,
          currentSelectedTaskId: selection.selectedTaskId,
          currentSelectionVersion: selection.taskSelectionVersion,
        });
        if (opts.stayNewAfterCreate) {
          showToast(`已在后台启动：${res.detail.state.title}`, "success", {
            action: {
              label: "查看",
              onClick: () => selectTask(res.detail.state.id, projectId),
            },
          });
        } else if (shouldAutoSelect) {
          selectTask(res.detail.state.id, projectId);
        } else {
          const firstUserMsg = res.detail.state.messages.find((m) => m.role === "user");
          if (firstUserMsg) {
            setChatScrollSnapshot(makeChatScrollKey(projectId, res.detail.state.id), {
              mode: "turn-top",
              anchor: { kind: "persisted", messageId: firstUserMsg.id },
              updatedAt: Date.now(),
            });
          }
          showToast(`已创建并启动新会话：${res.detail.state.title}`, "success", {
            action: {
              label: "查看",
              onClick: () => selectTask(res.detail.state.id, projectId),
            },
          });
        }
      } else {
        const dispatchMode = opts.dispatch ?? (isBusy ? "queue" : "send");
        const baselineLastMessageId = taskMessages[taskMessages.length - 1]?.id ?? null;
        const baselineQueuedIds = queuedTurns.map((q) => q.id);

        if (dispatchMode === "queue") {
          optimisticStore.addQueuedTurn({
            tempId: queuedTempId,
            projectId,
            taskId,
            text,
            mode: slashCommand === "plan" ? "plan" : "auto",
            createdAt: sentAt,
            baselineQueuedIds,
          });
        } else {
          optimisticStore.addMessage({
            tempId,
            projectId,
            taskId,
            dispatch: dispatchMode,
            text,
            sentAt,
            mode: slashCommand === "plan" ? "plan" : "auto",
            ...(slashCommand ? { slashCommand } : {}),
            ...(sentSkillName ? { skillName: sentSkillName } : {}),
            ...(sentMentions.length > 0 ? { mentions: sentMentions } : {}),
            ...(stagedAttachments.length > 0 ? { attachments: stagedAttachments } : {}),
            baselineLastMessageId,
          });
        }

        const res = await api.dispatchTurn(
          taskId,
          {
            text,
            mode: "auto",
            stagedAttachmentIds,
            mentions: sentMentions,
            ...(pasteBlockHints.length > 0 ? { pasteBlockHints } : {}),
            runnerOverride: sentRunnerOverride ?? (isRemoteProject ? activeTarget : undefined),
            skillName: sentSkillName ?? undefined,
            dispatch: dispatchMode,
          },
          projectId,
        );

        useUiStore.getState().dismissRewindToast(taskId);
        // Apply authoritative server detail directly into cache and remove optimistic item in the same tick.
        if (dispatchMode === "steer" && res.result.kind === "queued") {
          optimisticStore.promoteMessageToQueue(projectId, taskId, tempId, baselineQueuedIds);
        }
        applyAuthoritativeTaskDetail(projectId, res.detail, {
          preserveWorkspaceDerivedStats: true,
          upsertTaskList: true,
        });
        if (dispatchMode === "queue") {
          optimisticStore.removeQueuedTurn(projectId, taskId, queuedTempId);
        } else {
          optimisticStore.removeMessage(projectId, taskId, tempId);
          optimisticStore.removeQueuedTurn(projectId, taskId, tempId);
        }
        void queryClient.invalidateQueries({ queryKey: projectId ? ["tasks", projectId] : ["tasks"] });
        void queryClient.invalidateQueries({ queryKey: qk.hub });
        void queryClient.invalidateQueries({ queryKey: qk.hubAttention });

        if (res.result.kind === "queued") {
          showToast("已加入待发队列，本轮结束后自动执行", "info");
        } else if (res.result.kind === "steered") {
          showToast("已实时插话引导当前任务", "info");
        }
      }
    } catch (err) {
      if (!taskId) {
        if (!opts.stayNewAfterCreate) {
          optimisticStore.removeMessage(projectId, null, tempId);
        }
      } else {
        optimisticStore.removeMessage(projectId, taskId, tempId);
        optimisticStore.removeQueuedTurn(projectId, taskId, queuedTempId);
      }
      restoreAfterSendFailure(draftKey, rollbackSnapshot);
      showToast(err instanceof Error ? err.message : "发送失败", "error");
    } finally {
      endSubmit(draftKey);
    }
  };

  const handleSubmitAsyncQuestions = async (formattedPrompt: string) => {
    if (!taskId || submitting || taskClosed || nodeOffline) return;
    const sentAt = Date.now();
    const tempId = `opt-${sentAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const baselineLastMessageId = taskMessages[taskMessages.length - 1]?.id ?? null;
    const optimisticStore = useOptimisticStore.getState();
    if (!beginSubmit(draftKey)) return;
    optimisticStore.addMessage({
      tempId,
      projectId,
      taskId,
      dispatch: "send",
      text: formattedPrompt,
      sentAt,
      mode: "auto",
      baselineLastMessageId,
    });
    try {
      const res = await api.dispatchTurn(
        taskId,
        {
          text: formattedPrompt,
          mode: "auto",
          runnerOverride: draft.runnerOverride ?? (isRemoteProject ? activeTarget : undefined),
          dispatch: "send",
        },
        projectId,
      );
      useUiStore.getState().dismissRewindToast(taskId);
      applyAuthoritativeTaskDetail(projectId, res.detail, {
        preserveWorkspaceDerivedStats: true,
        upsertTaskList: true,
      });
      optimisticStore.removeMessage(projectId, taskId, tempId);
      void queryClient.invalidateQueries({ queryKey: projectId ? ["tasks", projectId] : ["tasks"] });
      void queryClient.invalidateQueries({ queryKey: qk.hub });
      void queryClient.invalidateQueries({ queryKey: qk.hubAttention });
    } catch (err) {
      optimisticStore.removeMessage(projectId, taskId, tempId);
      showToast(err instanceof Error ? err.message : "发送回答失败", "error");
    } finally {
      endSubmit(draftKey);
    }
  };

  const handleStop = async () => {
    if (!taskId) return;
    try {
      await api.stopTask(taskId, activeRun?.id, projectId);
      invalidateProjectTasks(projectId, taskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "停止失败", "error");
    }
  };

  const handleReopenTask = async () => {
    if (!taskId || reopening) return;
    setReopening(true);
    try {
      await api.reopenTask(taskId, projectId);
      invalidateProjectTasks(projectId, taskId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "重新打开失败", "error");
    } finally {
      setReopening(false);
    }
  };

  const onTextChange = (val: string) => {
    patchDraft(draftKey, { text: val });
    const slashMatch = /^\/([^\s/]{0,32})$/.exec(val);
    if (slashMatch) {
      setSlashQuery(slashMatch[1]!);
      setMentionQuery(null);
      setMenuIdx(0);
      return;
    }
    setSlashQuery(null);

    const atMatch = /(?:^|[\s([{"'`])@([^\s@]{0,40})$/.exec(val);
    if (atMatch && taskId) {
      setMentionQuery(atMatch[1]!);
      setMenuIdx(0);
    } else {
      setMentionQuery(null);
    }
  };

  const applySlashEntry = (entry: SlashEntry) => {
    setSlashQuery(null);
    if (entry.kind === "skill") {
      patchDraft(draftKey, { skillName: entry.id, text: "" });
    } else {
      patchDraft(draftKey, { text: entry.insertText ?? `/${entry.id} ` });
    }
    focusInput();
  };

  const applyFileMention = (filePath: string) => {
    const cleaned = draft.text.replace(/(^|[\s([{"'`])@[^\s@]{0,40}$/, "$1");
    patchDraft(draftKey, { text: cleaned });
    addMention(draftKey, { path: filePath });
    setMentionQuery(null);
    focusInput();
  };

  const generalWorkspace = hub?.hubMode ? (hub.generalWorkspace ?? null) : null;
  const projectRoot = isGeneral ? null : (projectData?.root ?? activeHubProject?.root ?? null);
  const dirBasename = projectRoot
    ? (projectRoot.split(/[\\/]/).filter(Boolean).pop() ?? projectRoot)
    : null;
  const projectName = isGeneral
    ? (generalWorkspace?.name ?? GENERAL_WORKSPACE_NAME)
    : (activeHubProject?.name || projectData?.project?.name || dirBasename);
  const ProjectIcon = isGeneral ? MessageSquare : isGitProject ? FolderGit2 : Folder;
  const canSwitchProject = !taskId && Boolean(hub?.hubMode) && (Boolean(generalWorkspace) || hubProjects.length > 1);
  const projectTooltip = isGeneral
    ? `${GENERAL_WORKSPACE_NAME}：不绑定代码仓库，独立沙箱自由对话`
    : [
        projectName ? `项目：${projectName}` : null,
        projectRoot ? `目录：${projectRoot}` : null,
        taskId && worktreePath ? `Worktree：${worktreePath}` : null,
      ]
        .filter(Boolean)
        .join("\n");

  const mobileProjectGroups = useMemo(() => {
    if (!mobile) return [];
    const q = projectQuery.trim().toLowerCase();
    const filtered = q
      ? hubProjects.filter((p) =>
          `${p.name} ${p.root} ${p.nodeName ?? ""}`.toLowerCase().includes(q),
        )
      : hubProjects;
    const nodeIds = new Set(filtered.map((p) => p.nodeId ?? "local"));
    if (nodeIds.size <= 1) {
      return filtered.length > 0 ? [{ key: "default", label: "代码项目", items: filtered }] : [];
    }
    const groups = new Map<string, { key: string; label: string; items: typeof filtered }>();
    for (const proj of filtered) {
      const key = proj.nodeId ?? "local";
      const label = proj.nodeName ?? "本机设备";
      const existing = groups.get(key);
      if (existing) {
        existing.items.push(proj);
      } else {
        groups.set(key, { key, label, items: [proj] });
      }
    }
    return Array.from(groups.values());
  }, [mobile, hubProjects, projectQuery]);

  const showGeneralInMobileSheet = useMemo(() => {
    if (!mobile || !generalWorkspace) return false;
    const q = projectQuery.trim().toLowerCase();
    if (!q) return true;
    return `${generalWorkspace.name} 通用 会话 general`.toLowerCase().includes(q);
  }, [mobile, generalWorkspace, projectQuery]);

  const filteredMobileOracleOptions = useMemo(
    () => (mobile && oraclePopoverOpen ? filterRunnerModelOptions(oracleOptions, oracleQuery) : []),
    [mobile, oraclePopoverOpen, oracleOptions, oracleQuery],
  );

  const desktopOnlineDevices = useMemo(
    () => (desktopCtx ? desktopCtx.devices.filter((d) => d.online) : []),
    [desktopCtx],
  );
  const desktopOnlineProjects = useMemo(
    () => (desktopCtx ? desktopCtx.projects.filter((p) => p.online && !p.isGeneral) : []),
    [desktopCtx],
  );
  const desktopFilteredProjectGroups = useMemo(() => {
    if (!desktopCtx || !desktopProjectPopoverOpen) return [];
    const q = projectQuery.trim().toLowerCase();
    const filtered = q
      ? desktopOnlineProjects.filter((p) =>
          `${p.projectName} ${p.root ?? ""} ${p.profileName}`.toLowerCase().includes(q),
        )
      : desktopOnlineProjects;
    const groups = new Map<string, { profileId: string; profileName: string; items: typeof filtered }>();
    for (const proj of filtered) {
      const existing = groups.get(proj.profileId);
      if (existing) existing.items.push(proj);
      else groups.set(proj.profileId, { profileId: proj.profileId, profileName: proj.profileName, items: [proj] });
    }
    return Array.from(groups.values());
  }, [desktopCtx, desktopProjectPopoverOpen, desktopOnlineProjects, projectQuery]);
  const desktopFilteredGeneralDevices = useMemo(() => {
    if (!desktopCtx || !desktopProjectPopoverOpen) return [];
    const q = projectQuery.trim().toLowerCase();
    if (!q) return desktopOnlineDevices;
    return desktopOnlineDevices.filter((d) =>
      `通用对话 通用 会话 general ${d.profileName}`.toLowerCase().includes(q),
    );
  }, [desktopCtx, desktopProjectPopoverOpen, desktopOnlineDevices, projectQuery]);
  const useDesktopCrossDevicePicker =
    !mobile && !taskId && Boolean(desktopCtx) && desktopOnlineDevices.length > 0;
  const desktopCurrentTargetLabel = useMemo(() => {
    if (!useDesktopCrossDevicePicker || !desktopCtx) return null;
    if (isGeneral) return "通用对话";
    const matched = desktopCtx.projects.find(
      (p) => p.profileId === desktopCtx.activeProfileId && p.projectId === projectId,
    );
    return matched?.projectName || projectName || "选择项目";
  }, [useDesktopCrossDevicePicker, desktopCtx, isGeneral, projectId, projectName]);

  const showMobileWorkspaceBar =
    mobile && !taskId && (Boolean(projectName) || (!isGeneral && isGitProject));

  return (
    <div className={mobile ? "shrink-0 px-3 pb-2.5 pt-2" : "shrink-0 pb-1.5 pt-2"}>
      <div
        ref={composerCardWrapRef}
        onFocusCapture={() => setComposerFocused(true)}
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setComposerFocused(false);
          }
        }}
        className={
          mobile
            ? "relative mx-auto w-full max-w-3xl"
            : "@container/composer relative mx-auto w-full max-w-[768px] px-4 sm:px-6"
        }
      >
        {/* Mobile Workspace & Branch Context Bar (New Task) */}
        {showMobileWorkspaceBar && (
          <div
            data-testid="mobile-workspace-bar"
            className="mb-2 flex items-center gap-2"
          >
            {projectName && (
              canSwitchProject ? (
                <button
                  type="button"
                  data-testid="composer-project-btn"
                  aria-label={`选择工作区：${projectName}`}
                  onClick={() => {
                    setProjectQuery("");
                    setProjectSheetOpen(true);
                  }}
                  className="inline-flex h-10 min-w-0 max-w-full shrink items-center gap-1.5 rounded-full border border-border/80 bg-surface/80 px-3 text-xs font-medium text-foreground transition-colors active:bg-brand-soft"
                >
                  <ProjectIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate">{projectName}</span>
                  <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                </button>
              ) : (
                <div
                  data-testid="composer-project-indicator"
                  className="inline-flex h-10 min-w-0 max-w-full shrink items-center gap-1.5 rounded-full border border-border/60 bg-surface/60 px-3 text-xs font-medium text-muted-foreground select-none"
                >
                  <ProjectIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-80" />
                  <span className="min-w-0 truncate">{projectName}</span>
                </div>
              )
            )}

            {!isGeneral && isGitProject && (
              <BranchWorkspacePicker
                mobile
                projectId={projectId}
                branches={branchesData}
                loading={branchesLoading}
                selection={effectiveBranchSelection}
                selectionError={branchSelectionError}
                fallbackBranch={mainBranchName}
                disabled={submitting || nodeOffline}
                onChange={(next) => {
                  patchDraft(draftKey, {
                    useWorktree: next.branchMode !== "main_dir",
                    branchSelection: next,
                  });
                  rememberBranch(projectKey, next);
                }}
                onOpenTask={(occupiedTaskId) => selectTask(occupiedTaskId, projectId)}
                onBranchesUpdated={(updated) => {
                  queryClient.setQueryData(qk.projectBranches(projectId), updated);
                }}
              />
            )}
          </div>
        )}

        {/* Slash Command / Skill Popover Menu */}
        {slashQuery !== null && slashItems.length > 0 && (
          <div
            role="listbox"
            aria-label="命令与技能"
            data-testid="composer-slash-menu"
            className="absolute right-1 bottom-full left-1 z-30 mb-2 overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg"
          >
            <ScrollArea
              className="h-auto"
              viewportProps={{
                ref: slashMenuViewportRef,
                className: mobile
                  ? "max-h-[min(15rem,calc(var(--mobile-height,100dvh)-12rem))] p-1.5"
                  : "max-h-72 p-1.5",
              }}
              overscrollContain
            >
              {slashItems.map((item, idx) => {
                const activeIdx = Math.min(menuIdx, Math.max(0, slashItems.length - 1));
                return (
                <button
                  key={`${item.kind}:${item.id}`}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIdx}
                  data-menu-idx={idx}
                  data-slash-kind={item.kind}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySlashEntry(item);
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-3 rounded-lg text-left transition-colors",
                    mobile ? "min-h-[44px] px-3 py-2 text-sm" : "px-2 py-2 text-xs",
                    idx === activeIdx ? "bg-accent text-accent-foreground" : "hover:bg-accent",
                  )}
                >
                  <div className="flex shrink-0 items-center gap-2 font-mono font-medium">
                    {item.kind === "skill" && <Sparkles aria-hidden="true" className="size-3 text-brand" />}
                    <span>{item.label}</span>
                    {item.kind === "harness" && item.badge && (
                      <span className="rounded bg-muted px-1 py-0.5 font-sans text-[10px] font-medium text-muted-foreground">
                        {item.badge}
                      </span>
                    )}
                  </div>
                  <span className="truncate text-muted-foreground">{item.description}</span>
                </button>
                );
              })}
            </ScrollArea>
          </div>
        )}

        {/* @File Fuzzy Mention Popover Menu */}
        {mentionQuery !== null && taskId && (!isGeneral || mentionFiles.length > 0) && (
          <div
            role="listbox"
            aria-label="引用文件"
            data-testid="composer-mention-menu"
            className="absolute right-1 bottom-full left-1 z-30 mb-2 overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg"
          >
            <ScrollArea
              className="h-auto"
              viewportProps={{
                ref: mentionMenuViewportRef,
                className: mobile
                  ? "max-h-[min(14rem,calc(var(--mobile-height,100dvh)-12rem))] p-1"
                  : "max-h-56 p-1",
              }}
              overscrollContain
            >
              {mentionFiles.length === 0 ? (
                <div className="px-2 py-2 text-xs text-muted-foreground">未找到匹配文件</div>
              ) : (
                mentionFiles.map((fp, idx) => (
                  <button
                    key={fp}
                    type="button"
                    role="option"
                    aria-selected={idx === menuIdx}
                    data-menu-idx={idx}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyFileMention(fp);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg text-left font-mono transition-colors",
                      mobile ? "min-h-[44px] px-3 py-2 text-sm" : "px-2 py-2 text-xs",
                      idx === menuIdx ? "bg-accent text-accent-foreground" : "hover:bg-accent",
                    )}
                  >
                    <FileCode2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{fp}</span>
                  </button>
                ))
              )}
            </ScrollArea>
          </div>
        )}

        {/* coss UI Composer Surface */}
        <UiComposer
          data-testid="mgs-composer"
          data-approval-morph={isMorphed ? approvalRisk : undefined}
          className={
            mobile
              ? "max-h-[calc(var(--mobile-height,100dvh)*0.52)] overflow-y-auto overscroll-contain"
              : cn(
                  "rounded-2xl bg-[var(--surface-raised)] shadow-[var(--elev-2)] dark:bg-[var(--surface-raised)] dark:shadow-[var(--elev-2)]",
                  isMorphed
                    ? approvalRisk === "danger"
                      ? "cursor-default border-[var(--status-danger-raw)] shadow-[0_0_0_3px_var(--status-danger-soft),var(--elev-2)] focus-within:border-[var(--status-danger-raw)] focus-within:ring-0 dark:shadow-[0_0_0_3px_var(--status-danger-soft),var(--elev-2)]"
                      : "cursor-default border-[var(--status-info-raw)] shadow-[0_0_0_3px_var(--status-info-soft),var(--elev-2)] focus-within:border-[var(--status-info-raw)] focus-within:ring-0 dark:shadow-[0_0_0_3px_var(--status-info-soft),var(--elev-2)]"
                    : "border-border focus-within:border-brand focus-within:ring-2 focus-within:ring-[var(--brand-soft)]",
                )
          }
          value={draft.text}
          onValueChange={onTextChange}
          disabled={taskClosed || nodeOffline}
          submitOnEnter={false}
          onSubmit={() => void submitMessage({ dispatch: isBusy ? "queue" : "send" })}
        >
          {/* Layer 1: Dynamic Dock (also hosts desktop In-Place Approval Morph) */}
          <ComposerDock
            projectId={projectId}
            taskId={taskId}
            activeRunAction={isRunning ? activeRun?.action ?? null : null}
            pendingElicitations={mobile ? [] : pendingElicitations}
            asyncQuestions={activeAsyncQuestions}
            onSubmitAsyncQuestions={handleSubmitAsyncQuestions}
            onDismissAsyncQuestions={() => {
              if (!activeAsyncQuestions) return;
              setDismissedAsyncMsgIds((prev) => {
                const next = new Set(prev);
                next.add(activeAsyncQuestions.messageId);
                return next;
              });
            }}
            queuedTurns={effectiveQueuedTurns}
            attachments={draft.attachments}
            mentions={draft.mentions}
            skillName={draft.skillName}
            planQuotes={draft.planQuotes ?? []}
            pasteBlocks={draft.pasteBlocks ?? []}
            onRemoveAttachment={(id) => removeAttachment(draftKey, id)}
            onRemoveMention={(fp) => removeMention(draftKey, fp)}
            onClearSkill={() => patchDraft(draftKey, { skillName: null })}
            onRemovePlanQuote={(id) => removePlanQuote(draftKey, id)}
            onRemovePasteBlock={(id) => removePasteBlock(draftKey, id)}
            morphMode={isMorphed ? "morphed" : isSteerBypass ? "steer_bypass" : "none"}
            activeElicitationId={activeElicitationId}
            onActiveElicitationIdChange={setActiveElicitationId}
            approvalRisk={approvalRisk}
            onSwitchToSteer={() => {
              setSteerBypass(true);
              window.requestAnimationFrame(() => focusInput());
            }}
            onReturnToApproval={() => {
              setSteerBypass(false);
            }}
          />

          {/* Layer 2 & 3: Hidden in-place while Desktop Approval Morph is active */}
          {!isMorphed && (
          <>
          {/* Layer 2: coss ScrollArea Auto-growing Textarea */}
          <ComposerInput
            id="mgs-composer-input"
            data-testid="composer-input"
            enterKeyHint={mobile ? "enter" : "send"}
            aria-label={isGeneral ? "输入会话消息" : "输入任务指令"}
            rows={2}
            placeholder={
              nodeOffline
                ? `设备「${currentNode?.name ?? "远端节点"}」当前离线，开机重连后可继续发送…`
                : taskClosed
                ? isGeneral
                  ? "会话已关闭"
                  : "任务已关闭"
                : pendingElicitations.length > 0
                  ? canSteer
                    ? "完成上方确认，或直接输入自由回复并插话…"
                    : "请先完成上方问题确认…"
                  : activeAsyncQuestions
                    ? "在上方选择回答，或直接输入自由回复…"
                    : isRunning
                      ? canSteer
                        ? "排队或插话…"
                        : "加入待发队列…"
                      : isBusy
                        ? "加入待发队列…"
                        : isGeneral
                          ? "输入消息…"
                          : "描述需求…"
            }
            className={mobile ? "text-[16px] leading-[1.5]" : "text-(length:--fs-reading) leading-[1.6]"}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files ?? []);
              if (files.length > 0) {
                e.preventDefault();
                void handleUploadFiles(files);
                return;
              }
              const pasted = e.clipboardData?.getData("text/plain") ?? "";
              if (new Blob([pasted]).size > LARGE_PASTE_THRESHOLD_BYTES) {
                e.preventDefault();
                const file = new File([pasted], `paste-${Date.now().toString(36)}.txt`, { type: "text/plain" });
                void handleUploadFiles([file]);
                showToast("超大粘贴内容已自动转为文本附件", "info");
                return;
              }
              if (shouldFoldPaste(pasted)) {
                e.preventDefault();
                const normalized = normalizePastedText(pasted);
                const html = e.clipboardData?.getData("text/html") ?? "";
                addPasteBlock(draftKey, {
                  text: normalized,
                  lineCount: countLines(normalized),
                  kind: detectPasteKind(normalized, html),
                });
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Tab" && e.shiftKey) {
                e.preventDefault();
                handleTogglePlanPrefix();
                return;
              }
              if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "/" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                setModelPopoverOpen((prev) => !prev);
                return;
              }
              if (
                (e.metaKey || e.ctrlKey) &&
                !e.shiftKey &&
                !e.altKey &&
                e.key === "." &&
                !e.nativeEvent.isComposing &&
                effortCap.mode === "configurable"
              ) {
                e.preventDefault();
                const nextEffort = cycleReasoningEffort(currentEffort, effortCap);
                applyComposerEffort(nextEffort);
                return;
              }
              if (slashQuery !== null && slashItems.length > 0) {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSlashQuery(null);
                  return;
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMenuIdx((i) => (i + 1) % slashItems.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setMenuIdx((i) => (i - 1 + slashItems.length) % slashItems.length);
                  return;
                }
                if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                  e.preventDefault();
                  applySlashEntry(slashItems[Math.min(menuIdx, slashItems.length - 1)]!);
                  return;
                }
              }
              if (mentionQuery !== null && mentionFiles.length > 0) {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setMentionQuery(null);
                  return;
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMenuIdx((i) => (i + 1) % mentionFiles.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setMenuIdx((i) => (i - 1 + mentionFiles.length) % mentionFiles.length);
                  return;
                }
                if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                  e.preventDefault();
                  applyFileMention(mentionFiles[Math.min(menuIdx, mentionFiles.length - 1)]!);
                  return;
                }
              }

              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                const mod = e.metaKey || e.ctrlKey;
                // Decision 6a: on mobile, soft-keyboard Enter inserts a newline;
                // explicit 40x40px submit/queue/steer button (or hardware Cmd/Ctrl+Enter) sends.
                if (mobile && !mod) {
                  return;
                }
                e.preventDefault();
                if (!taskId && mod && e.altKey) {
                  void submitMessage({ stayNewAfterCreate: true });
                } else if (isBusy) {
                  void submitMessage({ dispatch: mod && canSteer ? "steer" : "queue" });
                } else {
                  void submitMessage({ dispatch: "send" });
                }
              }
            }}
          />

          {/* Layer 3: Minimal coss Footer Controls */}
          {mobile ? (
            <ComposerActions className="gap-1.5 px-2 pb-2 pt-1">
              <ComposerActionGroup align="start" className="min-w-0 flex-1 flex-nowrap gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = "";
                    void handleUploadFiles(files);
                  }}
                />
                <Button
                  type="button"
                  size="icon-xl"
                  variant="ghost"
                  aria-label="添加附件"
                  disabled={uploading || taskClosed || nodeOffline}
                  className="size-10 shrink-0 rounded-full text-muted-foreground"
                  onClick={() => fileInputRef.current?.click()}
                >
                  {uploading ? <Spinner className="size-4" /> : <Paperclip aria-hidden="true" className="size-4" />}
                </Button>

                <Button
                  type="button"
                  size="icon-xl"
                  variant={slashQuery !== null ? "secondary" : "ghost"}
                  aria-label="插入斜杠命令"
                  aria-pressed={slashQuery !== null}
                  data-testid="mobile-composer-slash-btn"
                  disabled={taskClosed || nodeOffline}
                  className="size-9 shrink-0 rounded-full font-mono text-sm font-semibold text-muted-foreground"
                  onClick={handleMobileTriggerSlash}
                >
                  /
                </Button>

                {taskId && !isGeneral && (
                  <Button
                    type="button"
                    size="icon-xl"
                    variant={mentionQuery !== null ? "secondary" : "ghost"}
                    aria-label="引用文件"
                    aria-pressed={mentionQuery !== null}
                    data-testid="mobile-composer-mention-btn"
                    disabled={taskClosed || nodeOffline}
                    className="size-9 shrink-0 rounded-full text-muted-foreground"
                    onClick={handleMobileTriggerMention}
                  >
                    <AtSign aria-hidden="true" className="size-4" />
                  </Button>
                )}

                {speechSupported && (
                  <Button
                    type="button"
                    size="icon-xl"
                    variant={dictating ? "secondary" : "ghost"}
                    aria-label={dictating ? "停止语音输入" : "语音输入"}
                    aria-pressed={dictating}
                    data-testid="mobile-composer-dictate-btn"
                    disabled={taskClosed || nodeOffline}
                    className={cn(
                      "size-9 shrink-0 rounded-full",
                      dictating ? "text-destructive" : "text-muted-foreground",
                    )}
                    onClick={handleToggleDictation}
                  >
                    {dictating ? (
                      <MicOff aria-hidden="true" className="size-4" />
                    ) : (
                      <Mic aria-hidden="true" className="size-4" />
                    )}
                  </Button>
                )}

                <ComposerModelEffortPicker
                  mobile
                  harnesses={harnesses}
                  options={modelOptions}
                  activeTarget={activeTarget}
                  open={modelPopoverOpen}
                  onOpenChange={setModelPopoverOpen}
                  filtered={hasVisibilityFilter}
                  activeCountByOptionKey={activeCountByOptionKey}
                  cooldownUntilByOptionKey={cooldownUntilByOptionKey}
                  activeTargetCooldownLabel={activeTargetCooldownLabel}
                  activeTargetPoolLabel={activeTargetPool.label}
                  activeTargetPoolCount={activeTargetPoolCount}
                  disabled={taskClosed || nodeOffline}
                  onSelectModel={(option) => {
                    const nextEffort = resolveNextEffortForModelSwitch({
                      harnesses,
                      harnessId: option.harnessId,
                      modelId: option.modelId,
                      currentEffort,
                      rememberedModelEffort: effortByModelKey[option.key],
                    });
                    const next: ModelTarget = {
                      harness: option.harnessId as HarnessId,
                      model: option.modelId,
                      ...(nextEffort ? { reasoningEffort: nextEffort } : {}),
                    };
                    patchDraft(draftKey, { runnerOverride: next });
                    rememberModel(projectKey, next);
                  }}
                  onSelectEffort={(nextEffort) => {
                    applyComposerEffort(nextEffort);
                  }}
                />

                {askCmd.isAsk && taskId && (
                  <button
                    type="button"
                    data-testid="composer-oracle-model-btn"
                    onClick={() => {
                      setOracleQuery("");
                      setOraclePopoverOpen(true);
                    }}
                    className="inline-flex h-10 min-w-0 max-w-[140px] shrink items-center gap-1 rounded-full border border-brand/40 bg-brand-soft/60 px-2.5 text-xs font-medium text-brand"
                  >
                    <Sparkles aria-hidden="true" className="size-3.5 shrink-0" />
                    <span className="truncate font-mono">{oracleTarget.model}</span>
                  </button>
                )}
              </ComposerActionGroup>

              <ComposerActionGroup align="end" className="shrink-0 flex-nowrap gap-1.5">
                {contextUsage && (
                  contextUsage.level === "high" && !taskClosed && !isBusy ? (
                    <Badge
                      size="sm"
                      variant="error"
                      data-testid="composer-context-usage"
                      data-level={contextUsage.level}
                      className="cursor-pointer font-mono text-xs tabular-nums"
                      render={
                        <button
                          type="button"
                          onClick={() => patchDraft(draftKey, { text: "/compact " })}
                        />
                      }
                    >
                      {contextUsage.percent}%
                    </Badge>
                  ) : (
                    <Badge
                      size="sm"
                      variant={contextUsage.level === "high" ? "error" : contextUsage.level === "warn" ? "warning" : "secondary"}
                      data-testid="composer-context-usage"
                      data-level={contextUsage.level}
                      className={
                        contextUsage.level === "normal"
                          ? "bg-transparent font-mono text-xs font-normal text-muted-foreground tabular-nums"
                          : "font-mono text-xs tabular-nums"
                      }
                    >
                      {contextUsage.percent}%
                    </Badge>
                  )
                )}

                {isRestagingAttachments && (
                  <span
                    data-testid="composer-restaging-attachments"
                    className="inline-flex items-center gap-1 text-xs text-muted-foreground"
                  >
                    <Spinner className="size-3.5" />
                  </span>
                )}

                {isBusy && !askCmd.isAsk && (draft.text.trim() || (draft.pasteBlocks?.length ?? 0) > 0) ? (
                  <>
                    {canSteer && (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={submitting || isRestagingAttachments}
                        data-testid="composer-steer-btn"
                        className="h-10 rounded-full px-3 text-xs font-medium"
                        onClick={() => void submitMessage({ dispatch: "steer" })}
                      >
                        <CornerDownRight aria-hidden="true" className="size-3.5" />
                        <span>{isCancelAndContinueSteer ? "中断插话" : "插话"}</span>
                      </Button>
                    )}
                    <Button
                      type="button"
                      disabled={submitting || isRestagingAttachments}
                      data-testid="composer-queue-btn"
                      className="h-10 rounded-full px-3.5 text-xs font-medium"
                      onClick={() => void submitMessage({ dispatch: "queue" })}
                    >
                      <ListPlus aria-hidden="true" className="size-3.5" />
                      <span>排队</span>
                    </Button>
                  </>
                ) : isBusy && !askCmd.isAsk ? (
                  <Button
                    type="button"
                    size="icon-xl"
                    variant="destructive"
                    data-testid="composer-stop-btn"
                    aria-label={isRunning ? "停止运行" : "停止后台检查/自愈"}
                    className="size-10 rounded-full"
                    onClick={() => void handleStop()}
                  >
                    <Square aria-hidden="true" className="size-4" />
                  </Button>
                ) : taskClosed && taskId ? (
                  <Button
                    type="button"
                    variant="outline"
                    data-testid="composer-reopen-btn"
                    loading={reopening}
                    className="h-10 rounded-full px-3.5 text-xs font-medium"
                    onClick={() => void handleReopenTask()}
                  >
                    <RotateCcw aria-hidden="true" className="size-3.5" />
                    <span>重新打开</span>
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="icon-xl"
                    disabled={
                      submitting ||
                      isRestagingAttachments ||
                      (!draft.text.trim() && (draft.pasteBlocks?.length ?? 0) === 0) ||
                      taskClosed
                    }
                    data-testid="composer-send-btn"
                    aria-label={isRestagingAttachments ? "正在恢复附件，请稍候" : "发送消息"}
                    className="size-10 rounded-full border-brand bg-brand text-brand-foreground hover:bg-brand/90"
                    onClick={() => void submitMessage({ dispatch: "send" })}
                  >
                    {submitting || isRestagingAttachments ? (
                      <Spinner className="size-4" />
                    ) : (
                      <ArrowUp aria-hidden="true" className="size-4.5" />
                    )}
                  </Button>
                )}
              </ComposerActionGroup>
            </ComposerActions>
          ) : (
          <ComposerActions>
            <ComposerActionGroup align="start" className="flex-wrap">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = "";
                  void handleUploadFiles(files);
                }}
              />
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="添加附件"
                title="添加附件"
                disabled={uploading || taskClosed || nodeOffline}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploading ? <Spinner className="size-3.5" /> : <Paperclip aria-hidden="true" className="size-3.5" />}
              </Button>

              {/* Current Project / Directory Indicator (Desktop cross-device Popover OR Web Hub Menu) */}
              {useDesktopCrossDevicePicker && desktopCtx ? (
                <Popover
                  open={desktopProjectPopoverOpen}
                  onOpenChange={(next) => {
                    setDesktopProjectPopoverOpen(next);
                    if (!next) {
                      setProjectQuery("");
                      setDesktopAddDevicePickerOpen(false);
                    }
                  }}
                >
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-testid="composer-project-btn"
                        title={
                          desktopCtx.activeProfileName
                            ? `${desktopCurrentTargetLabel} · ${desktopCtx.activeProfileName}`
                            : projectTooltip
                        }
                        className="max-w-[260px] text-muted-foreground hover:text-foreground"
                      >
                        <ProjectIcon aria-hidden="true" className="size-3.5 shrink-0" />
                        <span className="truncate font-medium text-foreground/90">
                          {desktopCurrentTargetLabel}
                        </span>
                        {desktopOnlineDevices.length > 1 && desktopCtx.activeProfileName && (
                          <span className="max-w-[100px] truncate text-muted-foreground/75">
                            · {desktopCtx.activeProfileName}
                          </span>
                        )}
                        <ChevronDown aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                      </Button>
                    }
                  />
                  <PopoverPopup
                    align="start"
                    side="top"
                    sideOffset={6}
                    data-testid="desktop-composer-project-popover"
                    className="w-[300px] overflow-hidden rounded-xl p-0"
                    viewportClassName="p-0"
                  >
                    <div className="border-b border-border/70 px-2.5 py-2">
                      <div className="flex items-center gap-1.5 rounded-lg border border-border/80 bg-background px-2 focus-within:border-brand focus-within:ring-2 focus-within:ring-brand-soft">
                        <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                        <input
                          type="search"
                          aria-label="搜索项目或设备"
                          data-testid="desktop-composer-project-search"
                          placeholder="搜索项目或设备…"
                          value={projectQuery}
                          onChange={(e) => setProjectQuery(e.target.value)}
                          className="h-7 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                        />
                        {projectQuery && (
                          <button
                            type="button"
                            aria-label="清空搜索"
                            onClick={() => setProjectQuery("")}
                            className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
                          >
                            <X aria-hidden="true" className="size-3" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="max-h-72 overflow-y-auto p-1.5">
                      {desktopFilteredGeneralDevices.length > 0 && (
                        <div className="mb-1.5 space-y-0.5">
                          <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                            通用对话
                          </div>
                          {desktopFilteredGeneralDevices.map((dev) => {
                            const isCurrent =
                              dev.profileId === desktopCtx.activeProfileId &&
                              projectId === GENERAL_WORKSPACE_ID;
                            return (
                              <button
                                key={`general:${dev.profileId}`}
                                type="button"
                                data-testid={`desktop-composer-target-${dev.profileId}-${GENERAL_WORKSPACE_ID}`}
                                onClick={() => {
                                  setDesktopProjectPopoverOpen(false);
                                  setProjectQuery("");
                                  if (isCurrent) return;
                                  desktopCtx.onSelectTarget(dev.profileId, GENERAL_WORKSPACE_ID, draft.text);
                                }}
                                className={cn(
                                  "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent",
                                  isCurrent && "bg-accent/70 text-foreground",
                                )}
                              >
                                <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                                  {desktopOnlineDevices.length > 1
                                    ? `通用对话 · ${dev.profileName}`
                                    : "通用对话"}
                                </span>
                                {isCurrent && <Check aria-hidden="true" className="size-3.5 shrink-0 text-brand" />}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {desktopFilteredProjectGroups.length > 0 && (
                        <div className="space-y-1.5">
                          {desktopFilteredProjectGroups.map((group) => (
                            <div key={group.profileId} className="space-y-0.5">
                              {desktopOnlineDevices.length > 1 && (
                                <div className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-muted-foreground">
                                  {group.profileName}
                                </div>
                              )}
                              {group.items.map((proj) => {
                                const isCurrent =
                                  proj.profileId === desktopCtx.activeProfileId &&
                                  proj.projectId === projectId;
                                const RowIcon = proj.isGitRepo === false ? Folder : FolderGit2;
                                return (
                                  <button
                                    key={`${proj.profileId}:${proj.projectId}`}
                                    type="button"
                                    data-testid={`desktop-composer-target-${proj.profileId}-${proj.projectId}`}
                                    onClick={() => {
                                      setDesktopProjectPopoverOpen(false);
                                      setProjectQuery("");
                                      if (isCurrent) return;
                                      desktopCtx.onSelectTarget(proj.profileId, proj.projectId, draft.text);
                                    }}
                                    className={cn(
                                      "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent",
                                      isCurrent && "bg-accent/70 text-foreground",
                                    )}
                                  >
                                    <RowIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                                    <div className="min-w-0 flex-1">
                                      <div className="truncate font-medium text-foreground">
                                        {proj.projectName}
                                      </div>
                                      {proj.root && (
                                        <div
                                          className="truncate font-mono text-[10px] text-muted-foreground"
                                          title={proj.root}
                                        >
                                          {proj.root}
                                        </div>
                                      )}
                                    </div>
                                    {isCurrent && <Check aria-hidden="true" className="size-3.5 shrink-0 text-brand" />}
                                  </button>
                                );
                              })}
                            </div>
                          ))}
                        </div>
                      )}

                      {desktopFilteredGeneralDevices.length === 0 && desktopFilteredProjectGroups.length === 0 && (
                        <div className="py-5 text-center text-xs text-muted-foreground">
                          未找到匹配的项目或设备
                        </div>
                      )}
                    </div>

                    <div className="border-t border-border/70 p-1.5">
                      {desktopOnlineDevices.length === 1 ? (
                        <button
                          type="button"
                          data-testid="desktop-composer-add-project-btn"
                          onClick={() => {
                            const onlyDev = desktopOnlineDevices[0]!;
                            setDesktopProjectPopoverOpen(false);
                            setProjectQuery("");
                            desktopCtx.onAddProjectForDevice(onlyDev.profileId);
                          }}
                          className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        >
                          <FolderPlus aria-hidden="true" className="size-3.5 shrink-0" />
                          <span>+ 添加项目目录…</span>
                        </button>
                      ) : (
                        <div className="space-y-0.5">
                          <button
                            type="button"
                            data-testid="desktop-composer-add-project-btn"
                            onClick={() => setDesktopAddDevicePickerOpen((v) => !v)}
                            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          >
                            <span className="inline-flex items-center gap-2">
                              <FolderPlus aria-hidden="true" className="size-3.5 shrink-0" />
                              <span>+ 添加项目目录…</span>
                            </span>
                            <ChevronDown
                              aria-hidden="true"
                              className={cn(
                                "size-3 shrink-0 transition-transform",
                                desktopAddDevicePickerOpen && "rotate-180",
                              )}
                            />
                          </button>
                          {desktopAddDevicePickerOpen && (
                            <div className="space-y-0.5 pl-4">
                              {desktopOnlineDevices.map((dev) => (
                                <button
                                  key={`add-proj:${dev.profileId}`}
                                  type="button"
                                  data-testid={`desktop-composer-add-project-${dev.profileId}`}
                                  onClick={() => {
                                    setDesktopProjectPopoverOpen(false);
                                    setDesktopAddDevicePickerOpen(false);
                                    setProjectQuery("");
                                    desktopCtx.onAddProjectForDevice(dev.profileId);
                                  }}
                                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-foreground/85 transition-colors hover:bg-accent hover:text-foreground"
                                >
                                  <span className="truncate">添加项目到 {dev.profileName}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </PopoverPopup>
                </Popover>
              ) : projectName && (
                canSwitchProject ? (
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          data-testid="composer-project-btn"
                          title={projectTooltip}
                          className="max-w-[180px] text-muted-foreground"
                        >
                          <ProjectIcon aria-hidden="true" className="size-3.5 shrink-0" />
                          <span className="truncate">{projectName}</span>
                          <ChevronDown aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                        </Button>
                      }
                    />
                    <MenuPopup align="start" side="top" sideOffset={6} className="max-w-80 min-w-56">
                      {generalWorkspace && (
                        <>
                          <MenuItem
                            data-testid={`composer-project-option-${GENERAL_WORKSPACE_ID}`}
                            onClick={() => {
                              if (projectId === GENERAL_WORKSPACE_ID) return;
                              selectTask(null, GENERAL_WORKSPACE_ID);
                              void api.activateHubProject(GENERAL_WORKSPACE_ID).catch(() => {});
                            }}
                          >
                            <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                              {generalWorkspace.name}
                            </span>
                            {projectId === GENERAL_WORKSPACE_ID && (
                              <Check aria-hidden="true" className="size-3.5 shrink-0 text-brand" />
                            )}
                          </MenuItem>
                          {hubProjects.length > 0 && <MenuSeparator />}
                        </>
                      )}
                      {hubProjects.map((proj) => {
                        const isCurrent = proj.id === projectId;
                        return (
                          <MenuItem
                            key={proj.id}
                            data-testid={`composer-project-option-${proj.id}`}
                            onClick={() => {
                              if (proj.id === projectId) return;
                              selectTask(null, proj.id);
                              void api.activateHubProject(proj.id).catch(() => {});
                            }}
                          >
                            <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                              <span className="max-w-full truncate font-medium text-foreground">
                                {proj.name}
                              </span>
                              <span
                                className="max-w-full truncate font-mono text-xs text-muted-foreground"
                                title={proj.root}
                              >
                                {proj.root}
                              </span>
                            </div>
                            {isCurrent && <Check aria-hidden="true" className="size-3.5 shrink-0 text-brand" />}
                          </MenuItem>
                        );
                      })}
                      {hub?.hubMode && (
                        <>
                          <MenuSeparator />
                          <MenuItem
                            data-testid="composer-add-project-option"
                            onClick={() => setAddProjectOpen(true)}
                          >
                            <FolderPlus aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                            <span>添加本地项目…</span>
                          </MenuItem>
                        </>
                      )}
                    </MenuPopup>
                  </Menu>
                ) : (
                  <div
                    data-testid="composer-project-indicator"
                    title={projectTooltip}
                    className="hidden h-6 max-w-[160px] items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground select-none sm:inline-flex"
                  >
                    <ProjectIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-80" />
                    <span className="truncate">{projectName}</span>
                  </div>
                )
              )}

              {/* Inline Oracle Model Chip when drafting /ask (independent from Composer lead model) */}
              {askCmd.isAsk && taskId && (
                <Popover open={oraclePopoverOpen} onOpenChange={setOraclePopoverOpen}>
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid="composer-oracle-model-btn"
                        title={`会诊模型：${oracleTarget.harness}/${oracleTarget.model}（独立于主程模型，仅本次与后续 /ask 会诊使用）`}
                        className="max-w-[min(240px,50vw)] gap-1 border-brand/40 bg-brand-soft/40 text-foreground hover:bg-brand-soft/70"
                      >
                        <Sparkles aria-hidden="true" className="size-3 shrink-0 text-brand" />
                        <span className="shrink-0 text-muted-foreground">会诊</span>
                        <span className="min-w-0 truncate font-mono">
                          {oracleTarget.harness}/{oracleTarget.model}
                        </span>
                        <ChevronDown aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                      </Button>
                    }
                  />
                  <PopoverPopup
                    align="start"
                    side="top"
                    sideOffset={6}
                    data-testid="composer-oracle-model-popover"
                    className="w-[min(360px,calc(100vw-2rem))] overflow-hidden rounded-xl p-0"
                    viewportClassName="p-0"
                  >
                    <ModelPickerMenu
                      options={oracleOptions}
                      selectedKey={`${oracleTarget.harness}::${oracleTarget.model}`}
                      testIdPrefix="composer-oracle-model"
                      filtered={hasVisibilityFilter}
                      activeCountByOptionKey={activeCountByOptionKey}
                      cooldownUntilByOptionKey={cooldownUntilByOptionKey}
                      onManageModels={() => {
                        setOraclePopoverOpen(false);
                        setGlobalSettingsOpen(true, "cli");
                      }}
                      onSelect={(option) => {
                        rememberOracleModel(projectKey, {
                          harness: option.harnessId as HarnessId,
                          model: option.modelId,
                        });
                        setOraclePopoverOpen(false);
                      }}
                    />
                  </PopoverPopup>
                </Popover>
              )}

              {/* New-task Branch & Workspace Mode Picker (hidden for general workspace & non-Git directories) */}
              {!taskId && !isGeneral && isGitProject && (
                <BranchWorkspacePicker
                  projectId={projectId}
                  branches={branchesData}
                  loading={branchesLoading}
                  selection={effectiveBranchSelection}
                  selectionError={branchSelectionError}
                  fallbackBranch={mainBranchName}
                  disabled={submitting || nodeOffline}
                  onChange={(next) => {
                    patchDraft(draftKey, {
                      useWorktree: next.branchMode !== "main_dir",
                      branchSelection: next,
                    });
                    rememberBranch(projectKey, next);
                  }}
                  onOpenTask={(occupiedTaskId) => selectTask(occupiedTaskId, projectId)}
                  onBranchesUpdated={(updated) => {
                    queryClient.setQueryData(qk.projectBranches(projectId), updated);
                  }}
                />
              )}
            </ComposerActionGroup>

            {/* Right Action Group: Context Usage + Model + Effort + Send / Stop / Steer+Queue */}
            <ComposerActionGroup align="end" className="shrink flex-wrap justify-end gap-1">
              {contextUsage && (
                contextUsage.level === "high" && !taskClosed && !isBusy ? (
                  <Badge
                    size="sm"
                    variant="error"
                    data-testid="composer-context-usage"
                    data-level={contextUsage.level}
                    title={`上下文占用 ${formatCompactTokens(contextUsage.peakContextTokens)} / ${formatCompactTokens(contextUsage.contextWindow)}（${contextUsage.percent}%）· 点击填入 /compact 压缩上下文`}
                    className="cursor-pointer font-mono text-xs tabular-nums"
                    render={
                      <button
                        type="button"
                        onClick={() => patchDraft(draftKey, { text: "/compact " })}
                      />
                    }
                  >
                    {contextUsage.percent}%
                  </Badge>
                ) : (
                  <Badge
                    size="sm"
                    variant={contextUsage.level === "high" ? "error" : contextUsage.level === "warn" ? "warning" : "secondary"}
                    data-testid="composer-context-usage"
                    data-level={contextUsage.level}
                    title={`上下文占用 ${formatCompactTokens(contextUsage.peakContextTokens)} / ${formatCompactTokens(contextUsage.contextWindow)}（${contextUsage.percent}%）`}
                    className={
                      contextUsage.level === "normal"
                        ? "bg-transparent font-mono text-xs font-normal text-muted-foreground tabular-nums"
                        : "font-mono text-xs tabular-nums"
                    }
                  >
                    {contextUsage.percent}%
                  </Badge>
                )
              )}
              {/* Unified Searchable Model + Thinking Depth Picker */}
              <ComposerModelEffortPicker
                harnesses={harnesses}
                options={modelOptions}
                activeTarget={activeTarget}
                open={modelPopoverOpen}
                onOpenChange={setModelPopoverOpen}
                filtered={hasVisibilityFilter}
                activeCountByOptionKey={activeCountByOptionKey}
                cooldownUntilByOptionKey={cooldownUntilByOptionKey}
                activeTargetCooldownLabel={activeTargetCooldownLabel}
                activeTargetPoolLabel={activeTargetPool.label}
                activeTargetPoolCount={activeTargetPoolCount}
                onManageModels={() => setGlobalSettingsOpen(true, "cli")}
                onSelectModel={(option) => {
                  const nextEffort = resolveNextEffortForModelSwitch({
                    harnesses,
                    harnessId: option.harnessId,
                    modelId: option.modelId,
                    currentEffort,
                    rememberedModelEffort: effortByModelKey[option.key],
                  });
                  const next: ModelTarget = {
                    harness: option.harnessId as HarnessId,
                    model: option.modelId,
                    ...(nextEffort ? { reasoningEffort: nextEffort } : {}),
                  };
                  patchDraft(draftKey, { runnerOverride: next });
                  rememberModel(projectKey, next);
                }}
                onSelectEffort={(nextEffort) => {
                  applyComposerEffort(nextEffort);
                }}
              />
              {isRestagingAttachments && (
                <span
                  data-testid="composer-restaging-attachments"
                  className="inline-flex items-center gap-2 text-xs text-muted-foreground"
                >
                  <Spinner className="size-3" />
                  <span>恢复附件…</span>
                </span>
              )}
              {isBusy && !askCmd.isAsk && (draft.text.trim() || (draft.pasteBlocks?.length ?? 0) > 0) ? (
                <>
                  {canSteer && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={submitting || isRestagingAttachments}
                      data-testid="composer-steer-btn"
                      title={
                        isRestagingAttachments
                          ? "正在恢复附件，请稍候…"
                          : isCancelAndContinueSteer
                            ? "中止当前步骤并发送引导（ACP 引擎可能保留未完成改动，Cmd/Ctrl+Enter）"
                            : "立即插话引导 (Cmd/Ctrl+Enter)"
                      }
                      onClick={() => void submitMessage({ dispatch: "steer" })}
                    >
                      <CornerDownRight aria-hidden="true" className="size-3.5" />
                      <span>{isCancelAndContinueSteer ? "中断并插话" : "插话"}</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    disabled={submitting || isRestagingAttachments}
                    data-testid="composer-queue-btn"
                    title={isRestagingAttachments ? "正在恢复附件，请稍候…" : "加入待发队列 (Enter)"}
                    onClick={() => void submitMessage({ dispatch: "queue" })}
                  >
                    <ListPlus aria-hidden="true" className="size-3.5" />
                    <span>排队</span>
                  </Button>
                </>
              ) : isBusy && !askCmd.isAsk ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="destructive"
                  data-testid="composer-stop-btn"
                  aria-label={isRunning ? "停止运行" : "停止后台检查/自愈"}
                  title={isRunning ? "停止运行" : "停止后台检查/自愈"}
                  className="rounded-full"
                  onClick={() => void handleStop()}
                >
                  <Square aria-hidden="true" className="size-3.5" />
                </Button>
              ) : taskClosed && taskId ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="composer-reopen-btn"
                  loading={reopening}
                  onClick={() => void handleReopenTask()}
                >
                  <RotateCcw aria-hidden="true" className="size-3.5" />
                  <span>重新打开</span>
                </Button>
              ) : (
                <Button
                  type="button"
                  size="icon-sm"
                  disabled={
                    submitting ||
                    isRestagingAttachments ||
                    (!draft.text.trim() && (draft.pasteBlocks?.length ?? 0) === 0) ||
                    taskClosed
                  }
                  data-testid="composer-send-btn"
                  aria-label={isRestagingAttachments ? "正在恢复附件，请稍候" : "发送消息"}
                  title={isRestagingAttachments ? "正在恢复附件，请稍候…" : "发送 (Enter)"}
                  className="rounded-full border-brand bg-brand text-brand-foreground hover:bg-brand/90"
                  onClick={() => void submitMessage({ dispatch: "send" })}
                >
                  {submitting || isRestagingAttachments ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <ArrowUp aria-hidden="true" className="size-4" />
                  )}
                </Button>
              )}
            </ComposerActionGroup>
          </ComposerActions>
          )}
          </>
          )}
        </UiComposer>

        {!mobile && !taskClosed && !nodeOffline && (
          <ComposerHintLine
            focused={composerFocused}
            isMorphed={isMorphed}
            isBusy={isBusy}
            canSteer={canSteer}
          />
        )}

        {/* Mobile Project / Workspace Bottom Sheet */}
        {mobile && canSwitchProject && (
          <Dialog
            open={projectSheetOpen}
            onOpenChange={(next) => {
              if (!next) setProjectQuery("");
              setProjectSheetOpen(next);
            }}
          >
            <DialogPopup
              className="mobile-sheet mobile-sheet-tall"
              data-testid="mobile-project-sheet"
              closeProps={{ "aria-label": "关闭工作区选择" }}
            >
              <DialogHeader>
                <DialogTitle>选择工作区与项目</DialogTitle>
              </DialogHeader>

              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {hubProjects.length > 5 && (
                  <div className="shrink-0 border-b border-border px-4 py-2.5">
                    <div className="flex items-center gap-2 rounded-xl border border-border/80 bg-background px-3 focus-within:border-brand focus-within:ring-2 focus-within:ring-brand-soft">
                      <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <input
                        type="search"
                        aria-label="搜索项目"
                        data-testid="mobile-project-search"
                        placeholder="搜索项目名称或路径…"
                        value={projectQuery}
                        onChange={(e) => setProjectQuery(e.target.value)}
                        className="h-11 min-w-0 flex-1 bg-transparent text-[16px] text-foreground outline-none placeholder:text-muted-foreground"
                      />
                      {projectQuery && (
                        <button
                          type="button"
                          aria-label="清空搜索"
                          onClick={() => setProjectQuery("")}
                          className="grid size-9 place-items-center text-muted-foreground"
                        >
                          <X className="size-4" />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 pb-8">
                  <div className="flex flex-col gap-4">
                    {showGeneralInMobileSheet && generalWorkspace && (
                      <div>
                        <div className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          自由对话
                        </div>
                        <div className="mobile-group overflow-hidden">
                          <button
                            type="button"
                            data-testid={`composer-project-option-${GENERAL_WORKSPACE_ID}`}
                            onClick={() => {
                              setProjectSheetOpen(false);
                              if (projectId === GENERAL_WORKSPACE_ID) return;
                              selectTask(null, GENERAL_WORKSPACE_ID);
                              void api.activateHubProject(GENERAL_WORKSPACE_ID).catch(() => {});
                            }}
                            className={cn(
                              "mobile-row",
                              projectId === GENERAL_WORKSPACE_ID && "bg-brand-soft/60",
                            )}
                          >
                            <span className="mobile-icon bg-brand-soft text-brand">
                              <MessageSquare aria-hidden="true" />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-medium text-foreground">
                                {generalWorkspace.name}
                              </div>
                              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                                不绑定代码仓库，独立沙箱自由对话
                              </div>
                            </div>
                            {projectId === GENERAL_WORKSPACE_ID && (
                              <Check aria-hidden="true" className="size-4.5 shrink-0 text-brand" />
                            )}
                          </button>
                        </div>
                      </div>
                    )}

                    {mobileProjectGroups.map((group) => (
                      <div key={group.key}>
                        <div className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          {group.label}
                        </div>
                        <div className="mobile-group overflow-hidden">
                          {group.items.map((proj) => {
                            const isCurrent = proj.id === projectId;
                            const isOffline = proj.nodeOnline === false;
                            const RowIcon = proj.isGitRepo ? FolderGit2 : Folder;
                            return (
                              <button
                                key={proj.id}
                                type="button"
                                data-testid={`composer-project-option-${proj.id}`}
                                onClick={() => {
                                  setProjectSheetOpen(false);
                                  if (proj.id === projectId) return;
                                  selectTask(null, proj.id);
                                  void api.activateHubProject(proj.id).catch(() => {});
                                }}
                                className={cn(
                                  "mobile-row",
                                  isCurrent && "bg-brand-soft/60",
                                  isOffline && "opacity-60",
                                )}
                              >
                                <span className="mobile-icon bg-surface text-muted-foreground">
                                  <RowIcon aria-hidden="true" />
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span
                                      className={cn(
                                        "truncate text-sm font-medium",
                                        isCurrent ? "text-brand" : "text-foreground",
                                      )}
                                    >
                                      {proj.name}
                                    </span>
                                    {isOffline && (
                                      <Badge size="sm" variant="warning" className="shrink-0">
                                        离线
                                      </Badge>
                                    )}
                                  </div>
                                  <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                                    {proj.root}
                                  </div>
                                </div>
                                {isCurrent && (
                                  <Check aria-hidden="true" className="size-4.5 shrink-0 text-brand" />
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}

                    {!showGeneralInMobileSheet && mobileProjectGroups.length === 0 && (
                      <p className="py-10 text-center text-sm text-muted-foreground">
                        未找到匹配的项目
                      </p>
                    )}
                  </div>
                </div>
              </div>
            </DialogPopup>
          </Dialog>
        )}

        {/* Mobile Oracle Model Bottom Sheet (/ask) */}
        {mobile && askCmd.isAsk && taskId && (
          <Dialog
            open={oraclePopoverOpen}
            onOpenChange={(next) => {
              if (!next) setOracleQuery("");
              setOraclePopoverOpen(next);
            }}
          >
            <DialogPopup
              className="mobile-sheet mobile-sheet-tall"
              data-testid="mobile-oracle-sheet"
              closeProps={{ "aria-label": "关闭会诊模型选择" }}
            >
              <DialogHeader>
                <DialogTitle>选择会诊模型 (/ask)</DialogTitle>
              </DialogHeader>
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {oracleOptions.length > 5 && (
                  <div className="shrink-0 border-b border-border px-4 py-2.5">
                    <div className="flex items-center gap-2 rounded-xl border border-border/80 bg-background px-3 focus-within:border-brand focus-within:ring-2 focus-within:ring-brand-soft">
                      <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <input
                        type="search"
                        aria-label="搜索会诊模型"
                        placeholder="搜索会诊模型…"
                        value={oracleQuery}
                        onChange={(e) => setOracleQuery(e.target.value)}
                        className="h-11 min-w-0 flex-1 bg-transparent text-[16px] text-foreground outline-none placeholder:text-muted-foreground"
                      />
                    </div>
                  </div>
                )}
                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 pb-8">
                  <div className="mobile-group overflow-hidden">
                    {filteredMobileOracleOptions.map((option) => {
                      const selected =
                        option.harnessId === oracleTarget.harness &&
                        option.modelId === oracleTarget.model;
                      return (
                        <button
                          key={option.key}
                          type="button"
                          data-testid={`composer-oracle-model-option-${option.key}`}
                          onClick={() => {
                            rememberOracleModel(projectKey, {
                              harness: option.harnessId as HarnessId,
                              model: option.modelId,
                            });
                            setOraclePopoverOpen(false);
                          }}
                          className={cn(
                            "flex min-h-[52px] w-full items-center gap-3 border-t border-border/60 px-4 py-2.5 text-left first:border-t-0 active:bg-brand-soft",
                            selected && "bg-brand-soft/60",
                          )}
                        >
                          <ModelVendorIcon vendor={resolveModelVendor(option)} className="size-4.5 shrink-0" />
                          <div className="min-w-0 flex-1">
                            <div className={cn("truncate font-mono text-sm", selected ? "font-semibold text-brand" : "text-foreground")}>
                              {option.modelId}
                            </div>
                            <div className="mt-0.5 text-xs text-muted-foreground">
                              {option.harnessLabel || option.harnessId}
                            </div>
                          </div>
                          {selected && <Check aria-hidden="true" className="size-4.5 shrink-0 text-brand" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </DialogPopup>
          </Dialog>
        )}
      </div>
    </div>
  );
}
