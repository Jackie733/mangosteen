import type { AssistantMessagePhase, RunToolCategory } from "../../../../core/types.ts";

export interface ExecutionStepItem {
  id: string;
  kind: "thinking" | "tool";
  category?: RunToolCategory;
  toolName?: string;
  parentCallId?: string;
  title: string;
  status: "running" | "done" | "error";
  durationMs?: number;
  detail?: string;
  inputTruncated?: boolean;
  output?: string;
  outputTruncated?: boolean;
  exitCode?: number | null;
  filesTouched?: string[];
  startedAt?: number;
  /** Trace sequence number of the matching `tool.end` event so parallel tools retain completion order. */
  completedSeq?: number;
}

export type ExploreGroupItem =
  | {
      kind: "thinking";
      id: string;
      text: string;
      durationMs?: number;
      startedAt?: number;
    }
  | {
      kind: "tool";
      step: ExecutionStepItem;
    };

export type ProcessTimelineNode =
  | {
      kind: "thinking";
      id: string;
      text: string;
      status: "running" | "done";
      durationMs?: number;
      startedAt?: number;
    }
  | {
      kind: "commentary";
      id: string;
      text: string;
      phase?: AssistantMessagePhase;
      /** True when this intermediate text is substantial prose (or precedes a user interaction tool / final_answer) and should split the timeline into top-level blocks. */
      substantial?: boolean;
    }
  | {
      kind: "tool";
      id: string;
      step: ExecutionStepItem;
      children: ExecutionStepItem[];
    }
  | {
      kind: "explore_group";
      id: string;
      steps: ExecutionStepItem[];
      items: ExploreGroupItem[];
      thinkingCount: number;
      thinkingMs: number;
      status: "running" | "done";
      durationMs?: number;
    }
  | {
      kind: "subagent_group";
      id: string;
      entries: Array<{ step: ExecutionStepItem; children: ExecutionStepItem[] }>;
      spawnedCount: number;
      completedCount: number;
      runningCount: number;
      errorCount: number;
      status: "running" | "done" | "error";
      durationMs?: number;
    }
  | {
      kind: "notice";
      id: string;
      tone: "info" | "warn";
      label: string;
      detail?: string;
    };

export type RenderableTimelineEntry =
  | { kind: "node"; node: ProcessTimelineNode }
  | { kind: "compacted"; id: string; hiddenCount: number };

export type ExecutionTimelineBlock =
  | {
      kind: "steps";
      id: string;
      nodes: ProcessTimelineNode[];
    }
  | {
      kind: "prose";
      id: string;
      text: string;
      /** True for brief pre-tool transitional commentary surfaced outside collapsible steps (not part of `msg.text`). */
      commentary?: boolean;
    }
  | {
      kind: "question";
      id: string;
      step: ExecutionStepItem;
    };

export interface WorkLogDiffStats {
  additions: number;
  deletions: number;
}
