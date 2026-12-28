import type { ChildProcess } from "node:child_process";
import type {
  AgentAction,
  DriverCapabilities,
  ElicitationField,
  ElicitationResponsePayload,
  HarnessId,
  RunTokenUsage,
  SteerMode,
} from "../../core/types.ts";
import type { RunApprovalHandler } from "../approval_policy.ts";
import type { ElicitationRequestInput, ElicitationResolveSource } from "../elicitation_broker.ts";
import type { CapturedGeneratedMedia } from "../media_ingest.ts";
import type { ResolvedMcpServer } from "../mcp_config.ts";
import type { PartialTraceEvent } from "../stream_adapters.ts";
import type { DiscoveredModel, HarnessInfo, HarnessSlashCommand, ModelTarget } from "../types.ts";

export type { DriverCapabilities, SteerMode };

export type SteerRejectReason = "unsupported" | "initializing" | "turn_completed" | "not_running";

export interface SteerResult {
  accepted: boolean;
  mode: SteerMode;
  turnIndex?: number;
  reason?: SteerRejectReason;
  detail?: string;
}

export type RunPermissionPolicy = "active_review" | "plan" | "write";

export type RunDriverId = "codex_app_server" | "acp" | "mock";

export type RunExecutionPhase = "spawning" | "initializing" | "resuming_session" | "awaiting_first_token";

export interface DriverResolveContext {
  target: ModelTarget;
  action: AgentAction;
  targetHarnessInfo?: HarnessInfo;
  resumedSessionId?: string;
  /** Additional readable workspace directories (e.g. task attachments dir for AGY `--add-dir` / ACP `additionalDirectories`). */
  extraDirs?: string[];
}

export interface DriverSpawn {
  command: string;
  args: string[];
  displayCommand: string;
  /** true 表示需要为子进程打开 stdin 管道（协议 JSON-RPC）。 */
  stdioPipe: boolean;
  /** Optional extra environment variables for this driver (e.g. custom ACP agents). */
  env?: Record<string, string>;
}

export interface DriverAuthoritativeTotals {
  usage?: RunTokenUsage;
  costUsd?: number;
  turnsCount?: number;
}

export interface DriverInputAttachment {
  id: string;
  name: string;
  mimeType: string;
  path: string;
}

export interface NativeSlashPromptPayload {
  /** Normalized command name without leading `/`. */
  command: string;
  /** Trimmed raw user message starting with `/<command>`. */
  rawUserText: string;
  /** Non-user context sections (role prefix, handoff brief, mentions, deltas). */
  contextPrefix: string;
  /** True for zero-arg local query commands like `/usage` that must not carry trailing text. */
  isNoArgCommand?: boolean;
  /** True when the command MUST run on an existing resumed session (e.g. native `/compact`) and never start an empty `session/new`. */
  requireExistingSession?: boolean;
}

export interface DriverAttachOptions {
  /** Exposed only on a locally authorized lead. Never infer a request from output. */
  delegationKind?: "review" | "research";
  requestDelegation?: (request: unknown) => Promise<{ runId: string }>;
  harness: HarnessId;
  cwd: string;
  prompt: string;
  /** Task-invariant role instructions delivered via native developer/system prompt channels when supported. */
  developerInstructions?: string;
  /** Prompt body with `role_prefix` omitted when `developerInstructions` is injected natively. */
  promptWithoutRolePrefix?: string;
  /** Optional prompt payload delivered over child stdin for headless CLI drivers. */
  stdinPrompt?: string;
  /** Complete fresh-handoff prompt (or lazy builder) to send if protocol resume fails and transparently starts a new session. */
  fallbackFreshPrompt?: string | (() => string);
  /** Structured split for harness-native slash commands so protocol drivers preserve the leading `/cmd`. */
  nativeSlashPrompt?: NativeSlashPromptPayload;
  /** Lazy fresh-handoff split matching `fallbackFreshPrompt` when native resume fails. */
  fallbackNativeSlashPrompt?: () => NativeSlashPromptPayload;
  /** Resolved local paths for attachments included in this turn (enables native multimodal input). */
  inputAttachments?: DriverInputAttachment[];
  /** Inherited attachment paths to send if protocol resume fails and falls back to `fallbackFreshPrompt`. */
  fallbackInputAttachments?: DriverInputAttachment[];
  /** Additional readable workspace directories passed to ACP `additionalDirectories` when supported. */
  extraDirs?: string[];
  /** Effective MCP servers resolved for this project/session (injected natively via ACP `mcpServers` / Codex `config.mcp_servers`). */
  mcpServers?: ResolvedMcpServer[];
  /** Stable fingerprint of `mcpServers` for warm session fencing (never logged). */
  mcpSignature?: string;
  model: string;
  reasoningEffort?: ModelTarget["reasoningEffort"];
  resumedSessionId?: string;
  /** Native tool approval policy. Plan's filesystem restrictions are enforced by the Hub sandbox. */
  permissionPolicy: RunPermissionPolicy;
  /** Whether an OS sandbox contains the agent's commands. */
  osSandboxActive?: boolean;
  /** 已解析的目标模型能力信息，用于启动期与会话内模型 / 思考深度下发。 */
  targetModelInfo?: DiscoveredModel;
  structuredJsonEnabled: boolean;
  onActivity(): void;
  onPhase?(phase: RunExecutionPhase): void;
  onProtocolSetupMs?(ms: number): void;
  onSessionId(sessionId: string): void;
  /** True when the task title is still eligible for a harness-native auto-title upgrade. */
  collectSessionTitle?: boolean;
  /** Protocol-native session title emitted by harnesses that auto-name conversations (e.g. AGY, Codex, Custom ACP). */
  onSessionTitle?(title: string): void;
  onDelta(channel: "text" | "thinking", delta: string): void;
  onTraceEvent(event: PartialTraceEvent): void;
  /** 运行中的上下文用量通知（ACP usage_update / Codex tokenUsage），用于实时指标、权威窗口上限与峰值。 */
  onContextUsage?(update: { contextTokens?: number; contextWindow?: number; usage?: RunTokenUsage }): void;
  onAuthoritativeTotals(totals: DriverAuthoritativeTotals): void;
  onReplyText(text: string): void;
  /** Optional authoritative reply replacement (e.g. after filtering pre-tool/subagent filler). */
  onReplaceReplyText?(text: string): void;
  /** Protocol-native generated media (e.g. Codex imageGeneration item). */
  onGeneratedMedia?(media: CapturedGeneratedMedia): void;
  onDisplayText(text: string): void;
  onWarning(line: string): void;
  onEffectiveModel?(update: { model?: string; fallback?: boolean }): void;
  /** Live protocol-advertised slash commands (e.g. ACP `available_commands_update`). */
  onAvailableCommands?(commands: HarnessSlashCommand[]): void;
  /** Live models advertised by a Custom ACP agent during `session/new`. */
  onDiscoveredModels?(models: Array<{ id: string; label?: string }>): void;
  onApprovalRequest: RunApprovalHandler;
  onElicitationRequest?: (req: ElicitationRequestInput) => Promise<ElicitationResponsePayload>;
  onCancelElicitation?: (
    elicitationId: string,
    source?: Exclude<ElicitationResolveSource, "human">,
  ) => void;
  /** Structured follow-up questions emitted on non-blocking turns (e.g. Codex async `agentMessage.questions`). */
  onStructuredQuestions?: (fields: ElicitationField[]) => void;
}

export interface DriverRunResult {
  exitCode: number | null;
  sessionId?: string;
  errorMessage?: string;
  handshakeFailed?: boolean;
  /** When `resumedSessionId` was requested, indicates whether the driver actually resumed it (`false` = fell back to new session). */
  resumed?: boolean;
  /** True when the underlying persistent protocol connection remains healthy and eligible for warm pool reuse. */
  reusable?: boolean;
}

export interface RunDriverSession {
  readonly driverId: RunDriverId;
  readonly capabilities: DriverCapabilities;
  readonly done: Promise<DriverRunResult>;
  cancel(): void;
  /**
   * Gracefully interrupts an active turn (flushing any pending RPC cancel responses first)
   * and waits up to `graceMs` for clean protocol settlement before hard-cancelling.
   * Returns `true` when the turn settled cleanly (safe to preserve native session cursor).
   */
  gracefulInterrupt?(
    graceMs?: number,
    onBeforeInterrupt?: () => void,
    onBeforeHardCancel?: () => void,
  ): Promise<boolean>;
  /** 冲刷未换行的 stdout 缓冲与适配器尾部状态；必须幂等。 */
  flush(): void;
  /** headless 模式用于 finalize 兜底回复文本；协议驱动返回空串。 */
  readReplyTail(): string;
  /** 向运行中的协议会话注入实时纠偏引导。 */
  steer?(input: { text: string; steerId: string }): Promise<SteerResult>;
}

export interface HarnessRunDriver {
  readonly id: RunDriverId;
  /** Declares persistent warm-pool protocol support on real drivers (unset on custom/mock drivers). */
  readonly warmPoolProtocol?: "acp" | "codex";
  capabilities(ctx: DriverResolveContext): DriverCapabilities;
  canHandle(ctx: DriverResolveContext): boolean;
  resolveSpawn(ctx: DriverResolveContext): DriverSpawn;
  attach(child: ChildProcess, options: DriverAttachOptions): RunDriverSession;
}
