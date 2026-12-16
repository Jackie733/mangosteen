import { readTaskStateOrNull } from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import { GENERAL_WORKSPACE_ID } from "../../core/types.ts";
import type { HubExecutor } from "../executor.ts";
import { getVisibleModelsForHarness, isHarnessDisabled } from "../model_visibility.ts";
import { buildTaskDeepLink } from "../notifications.ts";
import { isValidFeishuAppId, isValidFeishuOpenId, readHubConfig, updateHubFeishuConfig } from "../registry.ts";
import type { HubFeishuConfig } from "../types.ts";
import { createChannelStore, normalizeTaskRefNodeId, type ChannelStore } from "./channel_store.ts";
import type { ChannelAttentionEvent, ChannelControllerDeps, ChannelModelOption } from "./controller.ts";
import {
  clearFeishuSecret,
  feishuChannelStatePath,
  FeishuSendError,
  readFeishuEnvConfig,
  readFeishuSecret,
  startFeishuChannel,
  writeFeishuSecret,
  type FeishuChannelHandle,
  type FeishuEnvConfig,
  type FeishuConfig,
} from "./feishu.ts";

export type FeishuConnectionState = "disabled" | "incomplete" | "connecting" | "connected" | "reconnecting" | "failed";

export interface FeishuSettingsView {
  /** `env` means MANGOSTEEN_FEISHU_* variables manage the bot and the UI is read-only. */
  source: "env" | "settings";
  enabled: boolean;
  appId: string;
  openId: string;
  defaultProjectId: string;
  secretSet: boolean;
  state: FeishuConnectionState;
  error: string | null;
  connectedAt: number | null;
  focus: { projectId: string; taskId: string; title: string; nodeId?: string; nodeName?: string } | null;
}

export interface FeishuSettingsUpdate {
  enabled?: boolean;
  appId?: string;
  openId?: string;
  defaultProjectId?: string;
  appSecret?: string;
  clearSecret?: boolean;
}

type ChannelDeps = Omit<ChannelControllerDeps, "send" | "store" | "downloadResource" | "defaultWorkspace" | "updateMessage" | "uploadImage" | "buildTaskUrl">;

export interface FeishuChannelManagerOptions {
  channel: ChannelDeps;
  onStatusChange(): void;
  /** Injectable for tests. */
  startChannel?: typeof startFeishuChannel;
  store?: ChannelStore;
}

const TEST_MESSAGE = "Mangosteen · 测试消息：飞书机器人连接正常。发送 /help 查看可用命令。";

/**
 * Owns the Feishu bot lifecycle inside the Hub: resolves config (env first,
 * then settings + secret file), (re)connects on change and reports status.
 */
export function createFeishuChannelManager(options: FeishuChannelManagerOptions) {
  const startChannel = options.startChannel ?? startFeishuChannel;
  let store = options.store;
  const getStore = () => (store ??= createChannelStore(feishuChannelStatePath()));
  let handle: FeishuChannelHandle | undefined;
  let generation = 0;
  let state: FeishuConnectionState = "disabled";
  let error: string | null = null;
  let connectedAt: number | null = null;
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;

  const envConfig = (): FeishuEnvConfig => readFeishuEnvConfig();
  const envManaged = (env: FeishuEnvConfig) => env.kind !== "none";
  const savedConfig = (): HubFeishuConfig => readHubConfig().feishu ?? {};

  function resolveDefaultProjectId(): string {
    // Environment-managed setups never inherit saved settings from hub.json.
    if (envManaged(envConfig())) return GENERAL_WORKSPACE_ID;
    const configured = savedConfig().defaultProjectId;
    if (configured && configured !== GENERAL_WORKSPACE_ID && options.channel.projects().some((p) => p.id === configured)) {
      return configured;
    }
    return GENERAL_WORKSPACE_ID;
  }

  function listVisibleModels(): ChannelModelOption[] {
    if (options.channel.listModels) return options.channel.listModels();
    const exec = options.channel.executor as Partial<Pick<HubExecutor, "getHarnessesSnapshot">>;
    if (typeof exec.getHarnessesSnapshot !== "function") return [];
    const visibility = readHubConfig().modelVisibility;
    const out: ChannelModelOption[] = [];
    for (const harness of exec.getHarnessesSnapshot()) {
      if (!harness.installed || isHarnessDisabled(visibility, harness.id)) continue;
      for (const model of getVisibleModelsForHarness(harness, visibility)) {
        out.push({
          harness: harness.id,
          harnessLabel: harness.label,
          model: model.id,
          label: model.label || model.id,
          ...(model.supportedEfforts?.length ? { supportedEfforts: model.supportedEfforts } : {}),
          ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
          ...(model.effortLocked ? { effortLocked: true } : {}),
        });
      }
    }
    return out;
  }

  function resolveDefaultWorkspace() {
    const id = resolveDefaultProjectId();
    if (id !== GENERAL_WORKSPACE_ID) {
      const project = options.channel.projects().find((p) => p.id === id);
      if (project) return project;
    }
    return options.channel.general;
  }

  function setState(next: FeishuConnectionState, nextError: string | null = null) {
    if (state === next && error === nextError) return;
    state = next;
    error = nextError;
    connectedAt = next === "connected" ? Date.now() : next === "reconnecting" ? connectedAt : null;
    options.onStatusChange();
  }

  function resolveConfig(): { config?: FeishuConfig; idle: FeishuConnectionState; error?: string } {
    const env = envConfig();
    if (env.kind === "ok") return { config: env.config, idle: "disabled" };
    // Never fall back to saved settings when the environment claims ownership but is broken.
    if (env.kind === "invalid") return { idle: "failed", error: env.error };
    const saved = savedConfig();
    if (!saved.enabled) return { idle: "disabled" };
    const secret = readFeishuSecret();
    if (!saved.appId || !saved.openId || !secret) return { idle: "incomplete" };
    return { config: { appId: saved.appId, appSecret: secret, openId: saved.openId }, idle: "disabled" };
  }

  async function restart() {
    const current = ++generation;
    handle?.stop();
    handle = undefined;
    if (stopped) return;
    const { config, idle, error: configError } = resolveConfig();
    if (!config) {
      if (configError) console.warn(`[mangosteen] 飞书机器人未启动：${configError}`);
      setState(idle, configError ?? (idle === "incomplete" ? "已启用，但 App ID、App Secret 或 open_id 尚未填写完整" : null));
      return;
    }
    setState("connecting");
    const guard = (fn: () => void) => () => {
      if (current === generation && !stopped) fn();
    };
    try {
      const next = await startChannel(
        config,
        {
          ...options.channel,
          defaultWorkspace: resolveDefaultWorkspace,
          listModels: listVisibleModels,
          buildTaskUrl: (projectId, taskId) =>
            buildTaskDeepLink(readHubConfig().notifications?.publicBaseUrl, projectId, taskId),
          store: getStore(),
          onFocusChange: options.onStatusChange,
        },
        {
        onReady: guard(() => setState("connected")),
        onReconnecting: guard(() => setState("reconnecting")),
        onError: guard(() => setState("failed", "连接失败，请检查 App ID、App Secret 和网络")),
      });
      if (current !== generation || stopped) {
        next.stop();
        return;
      }
      handle = next;
    } catch {
      if (current === generation) setState("failed", "飞书机器人初始化失败");
    }
  }

  function reload(): Promise<void> {
    chain = chain.then(restart, restart);
    return chain;
  }

  function focusView(): FeishuSettingsView["focus"] {
    const channelState = getStore().state;
    const focus = channelState.focus;
    if (!focus) return null;
    const general = options.channel.general;
    const focusNode = normalizeTaskRefNodeId(focus.nodeId);
    const workspace = [general, ...options.channel.projects()].find(
      (ws) => normalizeTaskRefNodeId(ws.nodeId) === focusNode && ws.root === focus.root,
    );
    if (!workspace) return null;
    let title = channelState.focusTitle?.trim() || focus.taskId;
    if (focusNode === "local") {
      try {
        title = readTaskStateOrNull(focus.root, focus.taskId)?.title || title;
      } catch {
        // Best-effort title lookup.
      }
    }
    return {
      projectId: workspace.id,
      taskId: focus.taskId,
      title,
      ...(focusNode !== "local" ? { nodeId: focusNode, ...(workspace.nodeName ? { nodeName: workspace.nodeName } : {}) } : {}),
    };
  }

  return {
    start: reload,
    getSettings(): FeishuSettingsView {
      const env = envConfig();
      const saved = savedConfig();
      if (envManaged(env)) {
        const config = env.kind === "ok" ? env.config : undefined;
        return {
          source: "env",
          enabled: true,
          appId: config?.appId ?? process.env.MANGOSTEEN_FEISHU_APP_ID?.trim() ?? "",
          openId: config?.openId ?? process.env.MANGOSTEEN_FEISHU_OPEN_ID?.trim() ?? "",
          defaultProjectId: GENERAL_WORKSPACE_ID,
          secretSet: Boolean(config),
          state,
          error,
          connectedAt,
          focus: focusView(),
        };
      }
      return {
        source: "settings",
        enabled: Boolean(saved.enabled),
        appId: saved.appId ?? "",
        openId: saved.openId ?? "",
        defaultProjectId: resolveDefaultProjectId(),
        secretSet: Boolean(readFeishuSecret()),
        state,
        error,
        connectedAt,
        focus: focusView(),
      };
    },
    async update(input: FeishuSettingsUpdate): Promise<FeishuSettingsView> {
      if (envManaged(envConfig())) {
        throw new MangosteenError("conflict", "飞书机器人当前由环境变量 MANGOSTEEN_FEISHU_* 管理，请先移除环境变量");
      }
      const saved = savedConfig();
      const pick = (value: string | undefined, fallback: string | undefined) =>
        value === undefined ? fallback : value.trim() || undefined;
      const registeredIds = new Set(options.channel.projects().map((p) => p.id));
      let defaultProjectId: string | undefined;
      if (input.defaultProjectId !== undefined) {
        const requested = input.defaultProjectId.trim();
        if (requested && requested !== GENERAL_WORKSPACE_ID) {
          if (!registeredIds.has(requested)) {
            throw new MangosteenError("invalid_input", "默认工作空间不存在，请选择有效项目或通用会话");
          }
          defaultProjectId = requested;
        }
      } else if (saved.defaultProjectId && saved.defaultProjectId !== GENERAL_WORKSPACE_ID && registeredIds.has(saved.defaultProjectId)) {
        // Silently drop a stale saved project ID when the caller updates unrelated fields (e.g. disabling the bot).
        defaultProjectId = saved.defaultProjectId;
      }
      const next: HubFeishuConfig = {
        enabled: input.enabled ?? saved.enabled ?? false,
        appId: pick(input.appId, saved.appId),
        openId: pick(input.openId, saved.openId),
        ...(defaultProjectId ? { defaultProjectId } : {}),
      };
      if (next.appId && !isValidFeishuAppId(next.appId)) {
        throw new MangosteenError("invalid_input", "App ID 格式不正确，应以 cli_ 开头");
      }
      if (next.openId && !isValidFeishuOpenId(next.openId)) {
        throw new MangosteenError("invalid_input", "open_id 格式不正确，应以 ou_ 开头");
      }
      const secret = typeof input.appSecret === "string" ? input.appSecret.trim() : "";
      if (secret && (secret.length > 256 || /\s/.test(secret))) {
        throw new MangosteenError("invalid_input", "App Secret 格式不正确");
      }
      const willHaveSecret = secret ? true : input.clearSecret ? false : Boolean(readFeishuSecret());
      if (next.enabled && (!next.appId || !next.openId || !willHaveSecret)) {
        throw new MangosteenError("invalid_input", "启用前请填写 App ID、App Secret 和 open_id");
      }
      const connectionChanged =
        Boolean(saved.enabled) !== Boolean(next.enabled)
        || saved.appId !== next.appId
        || saved.openId !== next.openId
        || Boolean(secret)
        || Boolean(input.clearSecret);
      const shouldReload =
        connectionChanged
        || (Boolean(next.enabled) && (state === "failed" || state === "incomplete" || !handle));
      // Validate everything before writing anything.
      if (secret) writeFeishuSecret(secret);
      else if (input.clearSecret) clearFeishuSecret();
      updateHubFeishuConfig(next);
      if (shouldReload) await reload();
      else options.onStatusChange();
      return this.getSettings();
    },
    async sendTest(): Promise<void> {
      if (!handle) throw new MangosteenError("invalid_input", "飞书机器人未启用，请先保存并启用");
      try {
        await handle.sendText(TEST_MESSAGE);
      } catch (err) {
        const code = err instanceof FeishuSendError ? `，飞书错误码 ${err.code ?? "未知"}` : "，请检查网络和凭证";
        throw new MangosteenError("execution_failed", `测试消息发送失败${code}`);
      }
    },
    /** Pushes alerts that bypass executor events (PR watcher). No-op while disconnected. */
    notifyAttention(event: ChannelAttentionEvent) {
      handle?.notifyAttention(event);
    },
    /** Clears the focus only if it still points at `expectedTaskId`, so a stale view cannot clear another task. */
    clearFocus(expectedTaskId?: string) {
      const channelStore = getStore();
      const current = channelStore.state.focus;
      if (expectedTaskId !== undefined && current?.taskId !== expectedTaskId) {
        throw new MangosteenError("conflict", "手机端当前任务已变化，请刷新后重试");
      }
      channelStore.setFocus(null);
      channelStore.save();
      options.onStatusChange();
    },
    stop() {
      stopped = true;
      generation++;
      handle?.stop();
      handle = undefined;
    },
  };
}

export type FeishuChannelManager = ReturnType<typeof createFeishuChannelManager>;
