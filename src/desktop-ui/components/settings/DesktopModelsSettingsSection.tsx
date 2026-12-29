import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Cpu, Server } from "lucide-react";
import {
  areModelVisibilityConfigsEqual,
  normalizeModelVisibilityConfig,
} from "../../../hub/model_visibility.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../../../hub/types.ts";
import { CliModelSettingsSection } from "../../../web/components/mangosteen/CliModelSettingsSection.tsx";
import { Alert, AlertTitle } from "../../../web/components/ui/alert.tsx";
import { Button } from "../../../web/components/ui/button.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../../web/components/ui/empty.tsx";
import { SegmentedControl, SegmentedControlItem } from "../../../web/components/ui/segmented-control.tsx";
import { createDeviceApi, resolveDeviceApiBaseUrl } from "../../deviceApi.ts";
import type { StatusTone } from "../../logic.ts";
import type { WorkspaceSourceSnapshot } from "../../types.ts";

interface LoadedDeviceCliState {
  profileId: string;
  baseUrl: string;
  harnesses: HarnessInfo[];
  savedVisibility: HubModelVisibilityConfig;
  cooldownCount: number;
}

export function DesktopModelsSettingsSection({
  sources,
  activeProfileId,
  onOpenDevices,
  onFeedback,
}: {
  sources: WorkspaceSourceSnapshot[];
  activeProfileId?: string | null;
  onOpenDevices: () => void;
  onFeedback: (text: string, tone: StatusTone) => void;
}) {
  const onlineSources = useMemo(
    () => sources.filter((s) => s.status === "online" && !s.stale),
    [sources],
  );

  const [selectedProfileId, setSelectedProfileId] = useState<string>(() => {
    if (activeProfileId && onlineSources.some((s) => s.profileId === activeProfileId)) {
      return activeProfileId;
    }
    return onlineSources[0]?.profileId ?? "";
  });

  useEffect(() => {
    if (onlineSources.length === 0) {
      setSelectedProfileId("");
      return;
    }
    if (!onlineSources.some((s) => s.profileId === selectedProfileId)) {
      const next =
        (activeProfileId && onlineSources.some((s) => s.profileId === activeProfileId)
          ? activeProfileId
          : null) ?? onlineSources[0]!.profileId;
      setSelectedProfileId(next);
    }
  }, [activeProfileId, onlineSources, selectedProfileId]);

  const selectedSource =
    onlineSources.find((s) => s.profileId === selectedProfileId) ?? onlineSources[0] ?? null;

  const [loaded, setLoaded] = useState<LoadedDeviceCliState | null>(null);
  const [draft, setDraft] = useState<HubModelVisibilityConfig>({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshingCli, setRefreshingCli] = useState(false);
  const [clearingCooldown, setClearingCooldown] = useState(false);
  const loadSeqRef = useRef(0);
  const lastLoadedProfileRef = useRef<string | null>(null);

  const loadDeviceState = useCallback(async (source: WorkspaceSourceSnapshot) => {
    const seq = ++loadSeqRef.current;
    // Immediately clear previous device's draft & API URL so Save can never target the wrong device.
    if (lastLoadedProfileRef.current !== source.profileId) {
      lastLoadedProfileRef.current = source.profileId;
      setLoaded(null);
      setDraft({});
    }
    setLoading(true);
    setLoadError(null);
    try {
      const baseUrl = await resolveDeviceApiBaseUrl(source);
      if (seq !== loadSeqRef.current) return;
      const client = createDeviceApi(baseUrl);
      const hub = await client.hubState();
      if (seq !== loadSeqRef.current) return;
      const localNode = hub.nodes?.find((n) => n.isLocal);
      const saved =
        normalizeModelVisibilityConfig(localNode?.modelVisibility ?? hub.modelVisibility) ?? {};
      const harnesses = localNode?.harnesses ?? hub.harnesses ?? [];
      const cooldownCount = localNode?.activeCooldowns?.length ?? hub.cooldownCount ?? 0;
      setLoaded({
        profileId: source.profileId,
        baseUrl,
        harnesses,
        savedVisibility: saved,
        cooldownCount,
      });
      setDraft(saved);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setLoaded(null);
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!selectedSource) {
      loadSeqRef.current += 1;
      lastLoadedProfileRef.current = null;
      setLoaded(null);
      setDraft({});
      setLoadError(null);
      return;
    }
    void loadDeviceState(selectedSource);
  }, [selectedSource?.profileId, selectedSource?.generation, loadDeviceState]);

  const activeLoaded =
    loaded && selectedSource && loaded.profileId === selectedSource.profileId ? loaded : null;

  const acpClient = useMemo(
    () => (activeLoaded?.baseUrl ? createDeviceApi(activeLoaded.baseUrl) : undefined),
    [activeLoaded?.baseUrl],
  );

  const isDirty = Boolean(
    activeLoaded && !areModelVisibilityConfigsEqual(draft, activeLoaded.savedVisibility),
  );

  const handleSave = async () => {
    if (!activeLoaded || !selectedSource) return;
    const targetProfileId = activeLoaded.profileId;
    const targetBaseUrl = activeLoaded.baseUrl;
    const targetName = selectedSource.name;
    setSaving(true);
    try {
      const normalized = normalizeModelVisibilityConfig(draft) ?? null;
      await createDeviceApi(targetBaseUrl).updatePreferences({
        modelVisibility: normalized,
      });
      const nextSaved = normalized ?? {};
      setLoaded((prev) =>
        prev && prev.profileId === targetProfileId
          ? { ...prev, savedVisibility: nextSaved }
          : prev,
      );
      setDraft((prev) =>
        selectedSource.profileId === targetProfileId ? nextSaved : prev,
      );
      onFeedback(`已保存「${targetName}」的 CLI 与模型配置。`, "ok");
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : "保存失败", "err");
    } finally {
      setSaving(false);
    }
  };

  const handleRefreshCli = async () => {
    if (!activeLoaded || !selectedSource) return;
    setRefreshingCli(true);
    try {
      await createDeviceApi(activeLoaded.baseUrl).refreshHarnesses();
      await loadDeviceState(selectedSource);
      onFeedback(`已重新探测「${selectedSource.name}」的 CLI 与模型。`, "ok");
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : "探测失败", "err");
    } finally {
      setRefreshingCli(false);
    }
  };

  const handleClearCooldown = async () => {
    if (!activeLoaded || !selectedSource) return;
    setClearingCooldown(true);
    try {
      await createDeviceApi(activeLoaded.baseUrl).clearCooldown();
      await loadDeviceState(selectedSource);
      onFeedback(`已清除「${selectedSource.name}」的模型限流冷却。`, "ok");
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : "清除失败", "err");
    } finally {
      setClearingCooldown(false);
    }
  };

  return (
    <div data-testid="settings-section-models" className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/70 pb-3.5">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-foreground">模型与 CLI</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            管理已安装的编码 CLI（Codex / Antigravity / ACP）、可见模型列表与限流冷却。
          </p>
        </div>

        {isDirty && (
          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={saving}
              data-testid="models-discard-btn"
              onClick={() => activeLoaded && setDraft(activeLoaded.savedVisibility)}
            >
              放弃
            </Button>
            <Button
              size="sm"
              variant="default"
              loading={saving}
              data-testid="models-save-btn"
              onClick={() => void handleSave()}
            >
              保存更改
            </Button>
          </div>
        )}
      </div>

      {onlineSources.length === 0 ? (
        <Empty className="rounded-xl border border-dashed border-border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Cpu aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>暂无在线设备</EmptyTitle>
            <EmptyDescription>
              CLI 与可用模型取决于设备本地环境。请先在「设备」中连接至少一台在线设备。
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" variant="outline" onClick={onOpenDevices}>
              前往设备管理
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <>
          {/* Only show compact device switcher when >= 2 online devices exist (KISS for single device) */}
          {onlineSources.length > 1 && selectedSource && (
            <div
              data-testid="models-device-switcher"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-[var(--surface-sunken)]/55 px-3.5 py-2.5"
            >
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <Server aria-hidden="true" className="size-3.5" />
                <span>目标设备</span>
              </span>
              <SegmentedControl size="sm" aria-label="选择要配置模型与 CLI 的设备">
                {onlineSources.map((src) => (
                  <SegmentedControlItem
                    key={src.profileId}
                    data-testid={`models-device-tab-${src.profileId}`}
                    data-checked={src.profileId === selectedSource.profileId ? "" : undefined}
                    onClick={() => setSelectedProfileId(src.profileId)}
                  >
                    {src.name}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </div>
          )}

          {loadError && (
            <Alert variant="error">
              <AlertTitle className="text-xs">加载设备 CLI 信息失败：{loadError}</AlertTitle>
            </Alert>
          )}

          {loading && !activeLoaded ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              正在读取「{selectedSource?.name}」的 CLI 与模型列表…
            </div>
          ) : activeLoaded ? (
            <CliModelSettingsSection
              key={activeLoaded.profileId}
              harnesses={activeLoaded.harnesses}
              value={draft}
              onChange={setDraft}
              cooldownCount={activeLoaded.cooldownCount}
              clearingCooldown={clearingCooldown}
              onClearCooldown={() => void handleClearCooldown()}
              refreshingCli={refreshingCli}
              onRefreshCli={() => void handleRefreshCli()}
              acpClient={acpClient}
            />
          ) : null}
        </>
      )}
    </div>
  );
}
