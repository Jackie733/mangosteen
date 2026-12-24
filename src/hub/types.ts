import {
  HARNESS_IDS,
  REASONING_EFFORTS,
  type HarnessId,
  type ModelTarget,
  type OutputLanguage,
  type ReasoningEffort,
  type RunBillingMode,
} from "../core/types.ts";

export {
  HARNESS_IDS,
  REASONING_EFFORTS,
  type HarnessId,
  type ModelTarget,
  type ReasoningEffort,
};

export interface DiscoveredModel {
  id: string;
  label?: string;
  provider?: string;
  tier: "sota" | "balanced" | "fast" | "review";
  source: "detected" | "builtin";
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  /** Optional capability metadata enriched from local caches (models.db / models_cache.json) */
  intelligence?: number;
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  contextWindow?: number;
  isFree?: boolean;
  isLegacy?: boolean;
  priority?: number;
  /** True when the model's effort is fixed/locked (e.g. single-effort variant) */
  effortLocked?: boolean;
  /** For aggregated family models (e.g. agy), maps reasoningEffort -> underlying CLI variant ID */
  effortVariants?: Partial<Record<ReasoningEffort, string>>;
}

export interface HarnessSlashCommand {
  /** Command name without leading `/`, e.g. `"goal"` or `"usage"`. */
  name: string;
  description: string;
  /** Optional argument placeholder hint from protocol metadata. */
  inputHint?: string;
  /** Whether the command came from a live protocol update or built-in cold-start seed. */
  source?: "runtime" | "builtin";
}

export interface HarnessInfo {
  id: HarnessId;
  label: string;
  subscription: string;
  installed: boolean;
  executable: string | null;
  models: DiscoveredModel[];
  defaultModel: string | null;
  detectedAt: number;
  note?: string;
  /** Harness-native slash commands eligible for Composer discovery and protocol passthrough. */
  slashCommands?: HarnessSlashCommand[];
}

export interface HubProjectEntry {
  id: string;
  name: string;
  root: string;
  addedAt: number;
  lastOpenedAt: number;
  /** 是否在侧边栏项目列表中置顶/收藏 */
  pinned?: boolean;
}

export interface ModelPriceOverride {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  contextWindow?: number;
}

export interface HubObservabilityConfig {
  traceRetentionDays?: number;
  billingOverrides?: Record<string, RunBillingMode>;
  pricingOverrides?: Record<string, ModelPriceOverride>;
}

export type HarnessModelVisibilityMode = "all" | "allowlist";

export interface HarnessVisibilityRule {
  /** Whether this entire CLI harness is disabled in model pickers and fallback routing. */
  disabled?: boolean;
  /** Disabled sub-provider ids inside multi-provider CLIs (e.g. "anthropic", "openrouter"). */
  disabledProviders?: string[];
  /**
   * Model visibility mode:
   * - "all" (default): show all models from non-disabled sub-providers.
   * - "allowlist": show only models explicitly listed in `allowedModels`.
   */
  mode?: HarnessModelVisibilityMode;
  /** Effective when mode === "allowlist": visible model ids for this harness. */
  allowedModels?: string[];
}

export interface HubModelVisibilityConfig {
  harnesses?: Partial<Record<HarnessId, HarnessVisibilityRule>>;
}

export interface HubNotificationsConfig {
  /** Enable outgoing webhook notifications when human attention is needed. */
  webhookEnabled?: boolean;
  /** Webhook endpoint (Feishu / DingTalk / WeCom / Slack / Discord / generic JSON). */
  webhookUrl?: string;
  /** Optional base URL (e.g. http://192.168.1.10:4318) used to build clickable task deep links. */
  publicBaseUrl?: string;
}

export interface HubTerminalConfig {
  /** Allow non-loopback LAN clients to open Worktree PTY terminals (disabled by default for security). */
  allowRemote?: boolean;
}

export interface HubSandboxConfig {
  /** Additional host environment variable names or `PREFIX_*` patterns explicitly allowed through env sanitization. */
  extraEnvAllowlist?: string[];
}

/** Feishu private-chat bot settings. The App Secret is stored separately in a 0600 file, never here. */
export interface HubFeishuConfig {
  enabled?: boolean;
  appId?: string;
  /** The only Feishu user (open_id, `ou_…`) allowed to operate MGS. */
  openId?: string;
  /** Default workspace id for new conversations (`__general__` or a registered project id). */
  defaultProjectId?: string;
}

export interface HubConfig {
  schemaVersion: 1;
  activeProjectId: string | null;
  projects: HubProjectEntry[];
  outputLanguage?: OutputLanguage;
  modelVisibility?: HubModelVisibilityConfig;
  notifications?: HubNotificationsConfig;
  terminal?: HubTerminalConfig;
  sandbox?: HubSandboxConfig;
  feishu?: HubFeishuConfig;

  observability?: HubObservabilityConfig;
}

export interface DaemonInfo {
  pid: number;
  port: number;
  hostname: string;
  url: string;
  startedAt: number;
  version: string;
  /** True when launched by systemd/launchd user service; unmanaged stopDaemon must not terminate it. */
  managedService?: boolean;
}

export interface BrowseEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  isGitRepo: boolean;
  mangosteenInitialized: boolean;
}
