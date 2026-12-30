import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { AlertTriangle, ImagePlus, Send, Trash2, X } from "lucide-react";
import { BrandMark } from "../../web/components/BrandMark.tsx";
import { Alert, AlertAction, AlertTitle } from "../../web/components/ui/alert.tsx";
import { Button } from "../../web/components/ui/button.tsx";
import { SegmentedControl, SegmentedControlItem } from "../../web/components/ui/segmented-control.tsx";
import { Textarea } from "../../web/components/ui/textarea.tsx";
import { cn } from "../../web/lib/utils.ts";
import { useDesktopTheme } from "../hooks/useDesktopTheme.ts";
import { desktopIpc, hasTauriIpc, listenTauri } from "../ipc.ts";
import {
  isTimeoutError,
  makeProjectOptionKey,
  resolveQuickBarGeneralOption,
  type StatusTone,
} from "../logic.ts";
import type { InlineAttachmentInput, QuickProjectOption } from "../types.ts";
import { StatusBadge } from "./StatusPill.tsx";

interface StatusBanner {
  text: string;
  tone: StatusTone;
  actions?: Array<{ label: string; primary?: boolean; onClick: () => void }>;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

export function QuickBarApp() {
  useDesktopTheme();

  const [projects, setProjects] = useState<QuickProjectOption[]>([]);
  const [defaultGeneralProfileId, setDefaultGeneralProfileId] = useState<string | null>(null);
  const [onlineCount, setOnlineCount] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [hubName, setHubName] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  // Explicit selection — NEVER defaults to last-used or first project!
  const [selectedKey, setSelectedKey] = useState("");
  const [selectionError, setSelectionError] = useState(false);
  const [mode, setMode] = useState<"auto" | "plan">("auto");
  const [prompt, setPrompt] = useState("");
  const [attachment, setAttachment] = useState<InlineAttachmentInput | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusBanner | null>(null);

  const selectRef = useRef<HTMLSelectElement | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const selectedKeyRef = useRef(selectedKey);
  const promptValRef = useRef(prompt);
  const attachmentRef = useRef(attachment);
  const refreshInFlightRef = useRef(false);
  const refreshPendingRef = useRef(false);

  selectedKeyRef.current = selectedKey;
  promptValRef.current = prompt;
  attachmentRef.current = attachment;

  const isMac =
    typeof navigator !== "undefined" &&
    /Mac/i.test(navigator.platform || navigator.userAgent || "");

  const projectByKey = useMemo(() => {
    const map = new Map<string, QuickProjectOption>();
    for (const p of projects) {
      map.set(makeProjectOptionKey(p), p);
    }
    return map;
  }, [projects]);

  const generalOption = useMemo(
    () => resolveQuickBarGeneralOption(projects, defaultGeneralProfileId),
    [projects, defaultGeneralProfileId],
  );

  const groupedProjects = useMemo(() => {
    const groups = new Map<
      string,
      { profileId: string; profileName: string; online: boolean; items: QuickProjectOption[] }
    >();
    for (const p of projects) {
      if (p.isGeneral || p.id === "__general__") continue;
      const groupKey = p.profileId || p.profileName || "default";
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          profileId: p.profileId || "",
          profileName: p.profileName || p.nodeName || "未知设备",
          online: Boolean(p.online && !p.stale),
          items: [],
        };
        groups.set(groupKey, group);
      }
      if (p.online && !p.stale) group.online = true;
      group.items.push(p);
    }
    return Array.from(groups.values());
  }, [projects]);

  const openWorkspaceOverview = useCallback(async () => {
    if (!hasTauriIpc()) return;
    await desktopIpc.hideQuickbar().catch(() => {});
    try {
      await desktopIpc.openOverview();
    } catch {
      await desktopIpc.openWorkspace({ route: "/" }).catch(() => {});
    }
  }, []);

  const refreshProjects = useCallback(
    async (options?: { preserveSelection?: boolean; keepStatus?: boolean }) => {
      if (!hasTauriIpc()) return;
      const preserveSelection = options?.preserveSelection !== false;
      if (refreshInFlightRef.current) {
        refreshPendingRef.current = true;
        return;
      }
      refreshInFlightRef.current = true;
      try {
        const res = await desktopIpc.quickListProjects();
        const total = Number(res?.totalSourceCount ?? 0);
        const online = Number(res?.onlineSourceCount ?? 0);
        const list = Array.isArray(res?.projects) ? res.projects : [];

        const nextDefaultGeneralProfileId = res?.defaultGeneralProfileId ?? null;
        setTotalCount(total);
        setOnlineCount(online);
        setHubName(res?.hubName ?? null);
        setConnected(Boolean(res?.connected));
        setDefaultGeneralProfileId(nextDefaultGeneralProfileId);
        setProjects(list);

        // Validate preserved selection strictly against actually rendered options (single resolved general + code projects).
        const visibleMap = new Map<string, QuickProjectOption>();
        const visibleGeneral = resolveQuickBarGeneralOption(list, nextDefaultGeneralProfileId);
        if (visibleGeneral) {
          visibleMap.set(makeProjectOptionKey(visibleGeneral), visibleGeneral);
        }
        for (const p of list) {
          if (p.isGeneral || p.id === "__general__") continue;
          visibleMap.set(makeProjectOptionKey(p), p);
        }

        if (preserveSelection && selectedKeyRef.current) {
          const prevProj = visibleMap.get(selectedKeyRef.current);
          if (!prevProj || !prevProj.online || prevProj.stale) {
            setSelectedKey("");
            setStatus({
              text: "之前选择的目标设备或项目已变更或当前不可用，请重新明确选择目标。",
              tone: "warn",
            });
          }
        } else if (!preserveSelection) {
          setSelectedKey("");
        }

        if (total === 0 && !res?.connected) {
          setStatus({
            text: "尚未加入任何设备，请先在工作空间中连接 WSL / SSH 或已有服务。",
            tone: "warn",
            actions: [
              {
                label: "打开工作空间",
                primary: true,
                onClick: () => void openWorkspaceOverview(),
              },
            ],
          });
        } else if (!res?.connected || (total > 0 && online === 0)) {
          setStatus({
            text: res?.error || "已加入的设备当前均不可达，无法派发新任务。",
            tone: "err",
            actions: [{ label: "刷新", onClick: () => void manualRefresh() }],
          });
        } else if (online < total && !options?.keepStatus) {
          setStatus({
            text: `有 ${total - online} 台设备当前离线（其已过期项目已禁用写入），仅可向在线设备派发。`,
            tone: "warn",
          });
        } else if (!options?.keepStatus) {
          setStatus(null);
        }
      } catch (err) {
        setStatus({ text: String(err), tone: "err" });
      } finally {
        refreshInFlightRef.current = false;
        if (refreshPendingRef.current) {
          refreshPendingRef.current = false;
          void refreshProjects({ preserveSelection: true, keepStatus: true });
        }
      }
    },
    [openWorkspaceOverview],
  );

  const manualRefresh = useCallback(async () => {
    if (!hasTauriIpc()) return;
    await desktopIpc.refreshWorkspace(null).catch(() => {});
    await refreshProjects({ preserveSelection: true });
  }, [refreshProjects]);

  const dispatch = useCallback(
    async (openMainWindow: boolean) => {
      if (busy || !hasTauriIpc()) return;
      const proj = selectedKey ? projectByKey.get(selectedKey) : null;
      if (!proj) {
        setSelectionError(true);
        setStatus({
          text: "请先明确选择目标设备和项目（不会自动写入最近使用的项目）。",
          tone: "warn",
        });
        selectRef.current?.focus();
        return;
      }
      if (!proj.online || proj.stale) {
        setSelectionError(true);
        setStatus({
          text: `「${proj.profileName || "目标设备"}」当前离线，已过期项目不可写入，请重新选择在线项目。`,
          tone: "err",
        });
        selectRef.current?.focus();
        return;
      }
      const text = prompt.trim();
      if (!text && !attachment) {
        setStatus({ text: "请输入任务描述或粘贴图片附件。", tone: "warn" });
        promptRef.current?.focus();
        return;
      }

      setSelectionError(false);
      setBusy(true);
      const targetName =
        proj.isGeneral || proj.id === "__general__"
          ? "通用对话"
          : `${proj.profileName || proj.profileId} / ${proj.name}`;
      setStatus({ text: `正在派发至 ${targetName}…`, tone: "info" });

      try {
        await desktopIpc.quickDispatchTask({
          profileId: proj.profileId,
          runtimeId: proj.runtimeId ?? null,
          generation: proj.generation ?? null,
          projectId: proj.id,
          nodeId: proj.nodeId || null,
          prompt: text,
          mode,
          attachment,
          openMainWindow,
        });
        setPrompt("");
        setAttachment(null);
        setSelectedKey("");
        setStatus(null);
      } catch (err) {
        if (isTimeoutError(err)) {
          // Preserve user's draft on timeout!
          setStatus({
            text: "结果未知，请刷新确认（请勿盲目重复提交，先刷新工作空间核对任务是否已创建）。",
            tone: "warn",
            actions: [
              { label: "刷新确认", primary: true, onClick: () => void manualRefresh() },
              { label: "打开工作空间", onClick: () => void openWorkspaceOverview() },
            ],
          });
        } else {
          setStatus({ text: String(err), tone: "err" });
          void refreshProjects({ preserveSelection: true, keepStatus: true });
        }
      } finally {
        setBusy(false);
      }
    },
    [attachment, busy, manualRefresh, mode, openWorkspaceOverview, projectByKey, prompt, refreshProjects, selectedKey],
  );

  const handleImageFile = async (file: File) => {
    try {
      const base64 = await fileToBase64(file);
      setAttachment({
        fileName: file.name || `paste-${Date.now()}.png`,
        mimeType: file.type || "image/png",
        base64,
      });
      setStatus(null);
    } catch (err) {
      setStatus({ text: String(err), tone: "err" });
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((i) => i.type && i.type.startsWith("image/"));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    void handleImageFile(file);
  };

  const handlePromptKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      void desktopIpc.hideQuickbar().catch(() => {});
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void dispatch(e.metaKey || e.ctrlKey);
    }
  };

  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        void desktopIpc.hideQuickbar().catch(() => {});
      }
    };
    window.addEventListener("keydown", onKeyDown);

    const unsubs = [
      listenTauri("desktop:quickbar-opened", () => {
        const hasDraft = Boolean(promptValRef.current.trim() || attachmentRef.current);
        if (!hasDraft) {
          setSelectedKey("");
        }
        void refreshProjects({ preserveSelection: hasDraft });
        setTimeout(() => {
          if (!selectedKeyRef.current) selectRef.current?.focus();
          else promptRef.current?.focus();
        }, 30);
      }),
      listenTauri("desktop:workspace-changed", () => {
        void refreshProjects({ preserveSelection: true, keepStatus: true });
      }),
    ];

    void refreshProjects({ preserveSelection: false });

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      for (const unsub of unsubs) unsub();
    };
  }, [refreshProjects]);

  const hasOnlineProject = projects.some((p) => p.online && !p.stale);
  const badgeTone =
    totalCount > 0
      ? onlineCount > 0
        ? "ok"
        : "err"
      : hubName
        ? connected
          ? "ok"
          : "err"
        : "warn";
  const badgeLabel =
    totalCount > 0 ? `${onlineCount}/${totalCount} 台在线` : hubName || "未加入设备";

  return (
    <div
      data-testid="quickbar-shell"
      className="flex h-dvh w-screen flex-col overflow-hidden border border-border bg-[var(--surface-floating)] text-foreground"
    >
      {/* Header */}
      <header
        data-tauri-drag-region
        className="flex h-10 shrink-0 select-none items-center justify-between border-b border-border/70 px-3"
      >
        <div data-tauri-drag-region className="flex min-w-0 items-center gap-2">
          <BrandMark className="size-4 shrink-0" />
          <span className="text-xs font-semibold tracking-tight text-foreground">快速派发任务</span>
          <StatusBadge tone={badgeTone} data-testid="qb-hub-badge">
            {badgeLabel}
          </StatusBadge>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span className="font-mono text-[10px] text-muted-foreground">ESC 关闭</span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="关闭快速派发"
            data-testid="qb-close-btn"
            onClick={() => void desktopIpc.hideQuickbar().catch(() => {})}
          >
            <X aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </header>

      {/* Controls: Device-labeled Project Selector + Mode */}
      <div className="flex shrink-0 items-center gap-2 px-3 pt-2.5">
        <select
          ref={selectRef}
          aria-label="目标设备与项目"
          data-testid="qb-project-select"
          value={selectedKey}
          onChange={(e) => {
            setSelectedKey(e.target.value);
            setSelectionError(false);
            if (e.target.value) setStatus(null);
          }}
          className={cn(
            "h-8 min-w-0 flex-1 rounded-lg border bg-background px-2.5 text-[13px]! leading-tight text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20",
            selectionError ? "border-destructive ring-2 ring-destructive/20" : "border-input",
          )}
        >
          <option value="">
            {hasOnlineProject ? "请选择目标（通用对话或项目）…" : "暂无可用的在线目标"}
          </option>
          {generalOption && (() => {
            const key = makeProjectOptionKey(generalOption);
            const available = Boolean(generalOption.online && !generalOption.stale);
            return (
              <option key={`general:${key}`} value={key} disabled={!available}>
                {available ? "通用对话" : "通用对话（离线 · 已过期）"}
              </option>
            );
          })()}
          {groupedProjects.map((group) => (
            <optgroup
              key={group.profileId || group.profileName}
              label={
                group.online
                  ? `${group.profileName} · 在线`
                  : `${group.profileName} · 离线（已过期）`
              }
            >
              {group.items.map((p) => {
                const key = makeProjectOptionKey(p);
                const deviceLabel = p.profileName || group.profileName;
                const projLabel = p.name || p.id;
                const available = Boolean(p.online && !p.stale);
                return (
                  <option key={key} value={key} disabled={!available}>
                    {available
                      ? `${deviceLabel} / ${projLabel}`
                      : `${deviceLabel} / ${projLabel}（离线 · 已过期）`}
                  </option>
                );
              })}
            </optgroup>
          ))}
        </select>

        <SegmentedControl size="sm" aria-label="执行模式">
          <SegmentedControlItem
            data-testid="qb-mode-auto"
            data-checked={mode === "auto" ? "" : undefined}
            onClick={() => setMode("auto")}
          >
            自动执行
          </SegmentedControlItem>
          <SegmentedControlItem
            data-testid="qb-mode-plan"
            data-checked={mode === "plan" ? "" : undefined}
            onClick={() => setMode("plan")}
          >
            先出规划
          </SegmentedControlItem>
        </SegmentedControl>
      </div>

      {/* Prompt Editor + Optional Image Attachment */}
      <div className="flex min-h-0 flex-1 flex-col gap-2 px-3 py-2.5">
        <Textarea
          ref={promptRef}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={handlePromptKeyDown}
          placeholder="输入要异步派发给编码智能体的需求…（需明确选择目标设备与项目；支持粘贴截图）"
          data-testid="qb-prompt-input"
          className="min-h-0 flex-1 [&_textarea]:h-full [&_textarea]:resize-none [&_textarea]:text-[13px]! [&_textarea]:leading-relaxed"
        />

        {attachment && (
          <div
            data-testid="qb-attachment-preview"
            className="flex items-center justify-between gap-2 rounded-lg border border-border bg-[var(--surface-sunken)] px-2.5 py-1.5"
          >
            <div className="flex min-w-0 items-center gap-2">
              <img
                src={`data:${attachment.mimeType};base64,${attachment.base64}`}
                alt="附件预览"
                className="size-8 rounded object-cover"
              />
              <span className="truncate text-xs text-foreground">{attachment.fileName}</span>
            </div>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="移除附件"
              onClick={() => setAttachment(null)}
            >
              <Trash2 aria-hidden="true" className="size-3.5 text-destructive" />
            </Button>
          </div>
        )}
      </div>

      {/* Conditional Status Banner */}
      {status && (
        <div className="shrink-0 px-3 pb-2">
          <Alert
            variant={
              status.tone === "err"
                ? "error"
                : status.tone === "warn"
                  ? "warning"
                  : status.tone === "ok"
                    ? "success"
                    : "info"
            }
            data-testid="qb-status-banner"
          >
            {status.tone !== "ok" && <AlertTriangle aria-hidden="true" />}
            <AlertTitle className="text-xs">{status.text}</AlertTitle>
            {status.actions && status.actions.length > 0 && (
              <AlertAction>
                {status.actions.map((act) => (
                  <Button
                    key={act.label}
                    size="xs"
                    variant={act.primary ? "default" : "outline"}
                    onClick={act.onClick}
                  >
                    {act.label}
                  </Button>
                ))}
              </AlertAction>
            )}
          </Alert>
        </div>
      )}

      {/* Footer */}
      <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 bg-[var(--surface-sunken)]/50 px-3 py-2">
        <div className="flex items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleImageFile(file);
              e.target.value = "";
            }}
          />
          <Button
            size="icon-xs"
            variant="ghost"
            title="附加图片"
            aria-label="附加图片"
            onClick={() => fileInputRef.current?.click()}
          >
            <ImagePlus aria-hidden="true" className="size-3.5 text-muted-foreground" />
          </Button>
          <span className="text-[11px] text-muted-foreground">
            {isMac ? "↩ 静默派发 · ⌘↩ 派发并跳转" : "Enter 静默派发 · Ctrl+Enter 派发并跳转"}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            data-testid="qb-open-main-btn"
            onClick={() => void openWorkspaceOverview()}
          >
            打开工作空间
          </Button>
          <Button
            size="sm"
            variant="default"
            loading={busy}
            data-testid="qb-send-btn"
            onClick={() => void dispatch(false)}
          >
            <Send aria-hidden="true" className="size-3.5" />
            <span>立即派发</span>
          </Button>
        </div>
      </footer>
    </div>
  );
}
