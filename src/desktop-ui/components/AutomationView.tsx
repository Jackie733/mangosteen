import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { ArrowUpCircle, Clock3, ExternalLink, Play, Plus, RefreshCw, RotateCcw, Server } from "lucide-react";
import type {
  AutomationAction,
  AutomationInput,
  AutomationReport,
  AutomationRule,
  AutomationRun,
  AutomationSchedule,
  AutomationSeed,
} from "../../hub/automation_types.ts";
import { Alert, AlertDescription, AlertTitle } from "../../web/components/ui/alert.tsx";
import {
  AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogPopup, AlertDialogTitle, AlertDialogTrigger,
} from "../../web/components/ui/alert-dialog.tsx";
import { Badge } from "../../web/components/ui/badge.tsx";
import { Button } from "../../web/components/ui/button.tsx";
import {
  Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader,
  DialogPanel, DialogPopup, DialogTitle,
} from "../../web/components/ui/dialog.tsx";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../../web/components/ui/empty.tsx";
import { Input } from "../../web/components/ui/input.tsx";
import { Label } from "../../web/components/ui/label.tsx";
import { ScrollArea } from "../../web/components/ui/scroll-area.tsx";
import { SimpleSelect } from "../../web/components/ui/select.tsx";
import { Switch } from "../../web/components/ui/switch.tsx";
import { Textarea } from "../../web/components/ui/textarea.tsx";
import { createDeviceApi, DeviceApiError, resolveDeviceApiBaseUrl, type AutomationApi, type AutomationList } from "../deviceApi.ts";
import { desktopIpc, listenTauri } from "../ipc.ts";
import { isLoopbackHostname } from "../logic.ts";
import type { WorkspaceSourceSnapshot } from "../types.ts";
import type { DeviceOpProgress } from "./SettingsCanvas.tsx";

type Editor = { seed?: AutomationSeed; rule?: AutomationRule };
const statusText = { success: "成功", failed: "失败", skipped: "已跳过" };
const templates = [
  { value: "digest", label: "Gitee 工作日晨报" },
  { value: "changes", label: "Gitee 变更提醒" },
];
const frequencies = [
  { value: "manual", label: "仅手动" },
  { value: "daily", label: "每天" },
  { value: "weekdays", label: "工作日（周一至周五）" },
  { value: "interval", label: "每隔几小时" },
];
const dateTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

function scheduleText(schedule: AutomationSchedule) {
  switch (schedule.kind) {
    case "manual": return "仅手动";
    case "interval": return `每 ${schedule.hours} 小时`;
    default: return `${schedule.kind === "daily" ? "每天" : "工作日"} ${schedule.time}（${schedule.timeZone}）`;
  }
}

function ErrorAlert({ message }: { message: string }) {
  return <Alert variant="error"><AlertTitle className="wrap-anywhere text-xs">{message}</AlertTitle></Alert>;
}

function Report({ report }: { report: AutomationReport }) {
  const [error, setError] = useState("");
  return (
    <div className="space-y-2 wrap-anywhere text-sm">
      <p className="font-medium">{report.summary}</p>
      {report.text && <p className="whitespace-pre-wrap leading-relaxed">{report.text}</p>}
      {(["需求", "Bug"] as const).map((group) => {
        const items = report.items?.filter((item) => item.group === group);
        if (!items?.length) return null;
        return (
          <section key={group}>
            <h4 className="text-xs font-semibold text-muted-foreground">{group} · {items.length}</h4>
            <ul className="divide-y divide-border/70">
              {items.map((item) => (
                <li key={item.url} className="py-1.5">
                  {/^https:\/\/gitee\.com\//i.test(item.url) ? (
                    <a
                      href={item.url}
                      className="text-brand hover:underline"
                      onClick={(event) => {
                        event.preventDefault();
                        void desktopIpc.openExternalUrl(item.url).catch(() => setError("无法打开链接，请复制链接到浏览器查看。"));
                      }}
                    >
                      {item.title} <ExternalLink aria-hidden="true" className="inline size-3.5" />
                    </a>
                  ) : item.title}
                  <div className="text-xs text-muted-foreground">{item.detail}</div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {error && <ErrorAlert message={error} />}
    </div>
  );
}

function RunEntry({ run, latest }: { run: AutomationRun; latest: boolean }) {
  const [open, setOpen] = useState(latest);
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="py-2 first:pt-0">
      <summary className="cursor-pointer text-xs tabular-nums text-muted-foreground">
        {dateTime.format(run.at)} · {run.trigger === "manual" ? "手动" : "定时"} · {statusText[run.status]}
        {!open && <span className="wrap-anywhere"> · {run.summary}</span>}
      </summary>
      {open && <div className="pt-2"><Report report={run} /></div>}
    </details>
  );
}

function RunHistory({ api, rule }: { api: AutomationApi; rule: AutomationRule }) {
  const [open, setOpen] = useState(false);
  const [runs, setRuns] = useState<AutomationRun[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError("");
    void api.automationHistory(rule.id).then(
      (result) => { if (!cancelled) setRuns(result.runs); },
      (err) => { if (!cancelled) setError(err.message); },
    );
    return () => { cancelled = true; };
  }, [api, open, rule.id, rule.lastRun?.at]);

  return (
    <>
      <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(true)}>运行历史</Button>
      <Dialog open={open} onOpenChange={setOpen} onOpenChangeComplete={(shown) => { if (!shown) setRuns(null); }}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>运行历史</DialogTitle>
            <DialogDescription className="wrap-anywhere">{rule.name}{rule.running && " · 正在运行"}</DialogDescription>
          </DialogHeader>
          <DialogPanel className="divide-y divide-border">
            {error ? <ErrorAlert message={error} /> : !runs?.length ? (
              <p className="text-sm text-muted-foreground">{runs ? "暂无运行记录" : "正在读取运行记录…"}</p>
            ) : runs.map((run, index) => (
              <RunEntry key={run.at} run={run} latest={index === 0} />
            ))}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function RuleRow({ rule, api, onEdit, onChanged }: {
  rule: AutomationRule;
  api: AutomationApi;
  onEdit: () => void;
  onChanged: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState<"run" | "toggle" | "delete" | null>(null);
  const [error, setError] = useState("");
  const { action, lastRun } = rule;
  const disabled = busy !== null || rule.running;

  async function mutate(operation: "run" | "toggle" | "delete") {
    setBusy(operation);
    setError("");
    try {
      if (operation === "delete") await api.deleteAutomation(rule.id);
      else if (operation === "run") await api.runAutomation(rule.id);
      else await api.updateAutomation(rule.id, { enabled: !rule.enabled });
      setConfirm(false);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusy(null);
    }
  }

  return (
    <article data-testid={`automation-rule-${rule.id}`} className="min-w-0 space-y-2 py-4 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="wrap-anywhere text-sm font-semibold">{rule.name}</h2>
        <Badge variant={rule.enabled ? "success" : "secondary"}>{rule.enabled ? "已启用" : "已暂停"}</Badge>
        {rule.running && <Badge variant="brand">运行中</Badge>}
        {!rule.notify && <Badge variant="outline">通知已关闭</Badge>}
      </div>
      <p className="wrap-anywhere text-muted-foreground">
        {action.kind === "ask" ? "原对话只读 /ask · 不使用 MCP · 每次运行消耗模型额度，结果写回原对话" :
          `${action.kind === "digest" ? "Gitee 晨报" : "Gitee 变更提醒"} · ${action.repos.join("、")}`}
      </p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums">
        <span className="inline-flex items-center gap-1"><Clock3 aria-hidden="true" className="size-3.5" />{scheduleText(rule.schedule)}</span>
        {rule.nextAt !== null && <span>下次运行 {dateTime.format(rule.nextAt)}（本地时间）</span>}
      </div>
      <p className="wrap-anywhere text-muted-foreground">
        {lastRun ? `上次运行 ${dateTime.format(lastRun.at)} · ${statusText[lastRun.status]} · ${lastRun.summary}` : "尚未运行"}
      </p>
      {rule.attention && <Alert variant="warning"><AlertTitle className="wrap-anywhere text-xs">待处理：{rule.attention}</AlertTitle></Alert>}
      {error && !confirm && <ErrorAlert message={error} />}
      <div className="flex flex-wrap items-center gap-1">
        <Button type="button" variant="outline" size="sm" disabled={disabled} loading={busy === "run"} onClick={() => void mutate("run")}>
          <Play aria-hidden="true" />立即运行
        </Button>
        <RunHistory api={api} rule={rule} />
        <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={onEdit}>编辑</Button>
        <Button type="button" variant="ghost" size="sm" disabled={disabled} loading={busy === "toggle"} onClick={() => void mutate("toggle")}>
          {rule.enabled ? "暂停" : "启用"}
        </Button>
        <AlertDialog open={confirm} onOpenChange={(value) => {
          if (!busy) { setError(""); setConfirm(value); }
        }}>
          <AlertDialogTrigger render={<Button type="button" variant="ghost" size="sm" disabled={disabled} className="text-destructive" />}>删除</AlertDialogTrigger>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>删除自动化？</AlertDialogTitle>
              <AlertDialogDescription className="wrap-anywhere">将删除「{rule.name}」及其运行历史，无法撤销。</AlertDialogDescription>
            </AlertDialogHeader>
            {error && <div className="px-4"><ErrorAlert message={error} /></div>}
            <AlertDialogFooter>
              <AlertDialogClose render={<Button type="button" variant="ghost" disabled={!!busy} />}>取消</AlertDialogClose>
              <Button type="button" variant="destructive" loading={busy === "delete"} onClick={() => void mutate("delete")}>确认删除</Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      </div>
    </article>
  );
}

function suggestedRepos(question: string) {
  const repo = /(?:^|[^\w.:/-])(?:https?:\/\/gitee\.com\/|gitee\.com\/|git@gitee\.com:)?([\w.-]+\/[\w.-]+)/gi;
  const names = new Set<string>();
  for (const match of question.matchAll(repo)) names.add(match[1]!.replace(/\.$/, "").replace(/\.git$/, ""));
  return [...names].join("\n");
}

function RuleEditor({ editor, api, deviceName, unavailable, onRetry, onClose, onChanged }: {
  editor: Editor;
  api: AutomationApi | null;
  deviceName: string;
  unavailable: string;
  onRetry?: () => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { rule, seed } = editor;
  const origin = rule?.action.kind === "ask" ? rule.action : seed;
  const keepToken = rule && rule.action.kind !== "ask";
  const [open, setOpen] = useState(true);
  const [kind, setKind] = useState<AutomationAction["kind"]>(rule?.action.kind ?? (origin ? "ask" : "digest"));
  const [name, setName] = useState(rule?.name ?? (origin ? "对话提问" : "Gitee 工作日晨报"));
  const [question, setQuestion] = useState(origin?.question ?? "");
  const [repos, setRepos] = useState(() => rule && rule.action.kind !== "ask" ? rule.action.repos.join("\n") : suggestedRepos(question));
  const tokenInput = useRef<HTMLInputElement>(null);
  const [schedule, setSchedule] = useState<AutomationSchedule>(() => rule?.schedule ?? (origin ? { kind: "manual" } : {
    kind: "weekdays", time: "09:00", timeZone: dateTime.resolvedOptions().timeZone,
  }));
  const [notify, setNotify] = useState(rule?.notify ?? true);
  const [pending, setPending] = useState<"preview" | "save" | null>(null);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<AutomationReport | null>(null);
  const [showPreview, setShowPreview] = useState(false);

  function changeFrequency(value: string) {
    if (value === "interval") setSchedule({ kind: "interval", hours: 2 });
    else if (value === "daily" || value === "weekdays") {
      setSchedule("time" in schedule ? { ...schedule, kind: value } : { kind: value, time: "09:00", timeZone: dateTime.resolvedOptions().timeZone });
    } else setSchedule({ kind: "manual" });
  }

  function changeTemplate(value: string) {
    if (value !== "digest" && value !== "changes" && value !== "ask") return;
    setKind(value);
    setError("");
    if (name === "对话提问" || templates.some((item) => item.label === name)) {
      setName(templates.find((item) => item.value === value)?.label ?? "对话提问");
    }
    changeFrequency(value === "ask" ? "manual" : value === "changes" ? "interval" : "weekdays");
  }

  async function submit(operation: "preview" | "save") {
    if (!api || pending) return;
    if (!name.trim()) return setError("请输入自动化名称。");
    const token = tokenInput.current?.value.trim();
    let action: AutomationAction;
    if (kind === "ask") {
      if (!origin || !question.trim()) return setError("请输入要在原对话中提问的内容。");
      if (new TextEncoder().encode(question).length > 32 * 1024) return setError("问题不能超过 32 KB。");
      action = { kind, projectId: origin.projectId, taskId: origin.taskId, question: question.trim() };
    } else {
      const names = [...new Set(repos.split(/[\s,，、;；]+/).filter(Boolean))];
      if (!names.length || names.length > 20 || names.some((repo) => !/^[\w.-]+\/[\w.-]+$/.test(repo))) {
        return setError("请按 owner/repo 格式输入 1 至 20 个 Gitee 仓库。");
      }
      if (!keepToken && !token) return setError("请输入 Gitee 私人令牌。");
      action = { kind, repos: names };
    }
    if (schedule.kind === "interval" && (!Number.isInteger(schedule.hours) || schedule.hours < 1 || schedule.hours > 168)) {
      return setError("间隔必须是 1 至 168 之间的整数小时。");
    }
    if ("timeZone" in schedule) {
      try {
        new Intl.DateTimeFormat("zh-CN", { timeZone: schedule.timeZone });
      } catch {
        return setError("请输入有效的时区，例如 Asia/Shanghai。");
      }
    }
    const input: AutomationInput = { name: name.trim(), action, schedule, notify, enabled: rule?.enabled ?? true };
    if (kind !== "ask" && token) input.token = token;
    setPending(operation);
    setError("");
    try {
      if (operation === "preview") {
        const { report } = await api.previewAutomation(rule ? { ...input, id: rule.id } : input);
        setPreview(report);
        setShowPreview(true);
      } else {
        if (rule) await api.updateAutomation(rule.id, input);
        else await api.createAutomation(input);
        setOpen(false);
        onChanged();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "操作失败";
      setError(token ? message.replaceAll(token, "[已隐藏]") : message);
    } finally {
      setPending(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(value) => { if (!pending) setOpen(value); }} onOpenChangeComplete={(shown) => { if (!shown) onClose(); }}>
      <DialogPopup className="max-w-xl" showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>{rule ? "编辑自动化" : "新建自动化"}</DialogTitle>
          <DialogDescription className="wrap-anywhere">在「{deviceName}」的 Hub 上运行。定时执行需要该设备的 Hub 保持运行。</DialogDescription>
        </DialogHeader>
        <form className="contents" autoComplete="off" onSubmit={(event) => { event.preventDefault(); void submit("save"); }}>
          <DialogPanel>
            <fieldset disabled={!!pending} className="min-w-0 space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="automation-template">模板</Label>
                  <SimpleSelect id="automation-template" data-testid="automation-template" value={kind} onValueChange={changeTemplate} disabled={!!pending}
                    options={origin ? [{ value: "ask", label: "原对话只读提问" }, ...templates] : templates} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="automation-name">名称</Label>
                  <Input type="text" required maxLength={100} id="automation-name" data-testid="automation-name" value={name} onChange={(event) => setName(event.target.value)} />
                </div>
              </div>
              {kind === "ask" ? (
                <>
                  <Alert variant="warning">
                    <AlertTitle className="text-xs">试跑和每次运行都会消耗模型额度。使用原任务的只读 /ask，不调用 MCP，结果写回原对话。</AlertTitle>
                  </Alert>
                  <div className="space-y-1">
                    <Label htmlFor="automation-question">问题</Label>
                    <Textarea required id="automation-question" data-testid="automation-question" value={question} onChange={(event) => setQuestion(event.target.value)} />
                  </div>
                </>
              ) : (
                <>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {kind === "digest" ? "汇总分配给我的未关闭需求和 Bug，标出到期和变更情况。" : "首次运行建立基线，不推送历史条目。之后仅在分配、状态、优先级或截止日期等发生变化时提醒。"}
                    只读查询 Gitee，不消耗模型额度。
                  </p>
                  <div className="space-y-1">
                    <Label htmlFor="automation-repos">仓库（每行一个 owner/repo，最多 20 个）</Label>
                    <Textarea required id="automation-repos" data-testid="automation-repos" placeholder="owner/repo" spellCheck={false} value={repos} onChange={(event) => setRepos(event.target.value)} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="automation-token">Gitee 私人令牌{keepToken && "（留空保留原令牌）"}</Label>
                    <Input type="password" ref={tokenInput} autoComplete="new-password" required={!keepToken} id="automation-token" data-testid="automation-token" />
                    <p className="text-xs text-muted-foreground">令牌按规则保存在所选设备上。请仅授予读取仓库和 Issue 所需的权限。</p>
                  </div>
                </>
              )}
              <div className="flex flex-wrap items-end gap-3">
                <div className="flex-1 space-y-1">
                  <Label htmlFor="automation-schedule">运行频率</Label>
                  <SimpleSelect id="automation-schedule" data-testid="automation-schedule" options={frequencies} value={schedule.kind} disabled={!!pending} onValueChange={changeFrequency} />
                </div>
                {schedule.kind === "interval" && (
                  <div className="flex-1 space-y-1">
                    <Label htmlFor="automation-hours">间隔小时数（1–168）</Label>
                    <Input type="number" required min={1} max={168} step={1} id="automation-hours" data-testid="automation-hours" value={schedule.hours || ""} onChange={(event) => setSchedule({ kind: "interval", hours: event.target.valueAsNumber })} />
                  </div>
                )}
                {"time" in schedule && (
                  <>
                    <div className="w-28 space-y-1">
                      <Label htmlFor="automation-time">运行时间</Label>
                      <Input type="time" required id="automation-time" data-testid="automation-time" value={schedule.time} onChange={(event) => setSchedule({ ...schedule, time: event.target.value })} />
                    </div>
                    <div className="min-w-36 flex-1 space-y-1">
                      <Label htmlFor="automation-timezone">时区</Label>
                      <Input type="text" required id="automation-timezone" data-testid="automation-timezone" placeholder="Asia/Shanghai" value={schedule.timeZone} onChange={(event) => setSchedule({ ...schedule, timeZone: event.target.value })} />
                    </div>
                  </>
                )}
              </div>
              <Label><Switch size="sm" checked={notify} onCheckedChange={setNotify} />发送结果通知</Label>
            </fieldset>
          </DialogPanel>
          {(unavailable || error) && (
            <div className="flex items-center gap-2 px-4 pb-3">
              <ErrorAlert message={unavailable || error} />
              {onRetry && <Button type="button" variant="outline" size="sm" onClick={onRetry}>重试</Button>}
            </div>
          )}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="ghost" disabled={!!pending} />}>取消</DialogClose>
            <Button type="button" variant="outline" data-testid="automation-preview" disabled={!api || !!pending} loading={pending === "preview"}
              onClick={(event) => { if (event.currentTarget.form?.reportValidity()) void submit("preview"); }}>试跑</Button>
            <Button type="submit" data-testid="automation-save" disabled={!api || !!pending} loading={pending === "save"}>保存</Button>
          </DialogFooter>
        </form>
        <Dialog open={showPreview} onOpenChange={setShowPreview} onOpenChangeComplete={(shown) => { if (!shown) setPreview(null); }}>
          <DialogPopup className="max-w-2xl">
            <DialogHeader>
              <DialogTitle>试跑结果</DialogTitle>
              <DialogDescription>{kind === "ask" ? "结果已写回原对话。" : "试跑不会更新正式运行的基线。"}</DialogDescription>
            </DialogHeader>
            <DialogPanel>{preview && <Report report={preview} />}</DialogPanel>
            <DialogFooter><DialogClose render={<Button type="button" />}>返回编辑</DialogClose></DialogFooter>
          </DialogPopup>
        </Dialog>
      </DialogPopup>
    </Dialog>
  );
}

export function AutomationView({
  sources,
  initialProfileId,
  seed,
  onChanged,
  onUpgradeDevice,
  upgradingProfileIds,
  deviceOps,
  onRefreshDevice,
}: {
  sources: WorkspaceSourceSnapshot[];
  initialProfileId: string | null;
  seed: AutomationSeed | null;
  onChanged: () => void;
  onUpgradeDevice?: (profileId: string) => void;
  upgradingProfileIds?: ReadonlySet<string>;
  deviceOps?: ReadonlyMap<string, DeviceOpProgress>;
  onRefreshDevice?: (profileId: string) => void;
}) {
  const online = sources.filter((item) => item.status === "online" && !item.stale);
  const [selection, select] = useState(() => seed?.profileId ??
    online.find((item) => item.profileId === initialProfileId)?.profileId ?? online[0]?.profileId);
  const [editor, setEditor] = useState<Editor | null>(() => seed ? { seed } : null);
  const profileId = selection ?? online[0]?.profileId;
  const source = online.find((item) => item.profileId === profileId);
  const deviceName = sources.find((item) => item.profileId === profileId)?.name ?? "原设备";
  const endpoint = useMemo(() => source && ({ profileId: source.profileId, apiBaseUrl: source.apiBaseUrl }),
    [source?.profileId, source?.generation, source?.apiBaseUrl]);
  const [loaded, setLoaded] = useState<(AutomationList & { endpoint: typeof endpoint; api: AutomationApi }) | null>(null);
  const [error, setError] = useState("");
  const [unsupported, setUnsupported] = useState(false);
  const [loading, setLoading] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [revision, refresh] = useReducer((value) => value + 1, 0);
  const current = endpoint && loaded?.endpoint === endpoint ? loaded : null;
  const isUpgrading = Boolean(source && upgradingProfileIds?.has(source.profileId));
  const rawDeviceOp = source ? deviceOps?.get(source.profileId) : undefined;
  const upgradeOp = rawDeviceOp?.kind === "upgrade" ? rawDeviceOp : undefined;
  const prevUpgradingRef = useRef(isUpgrading);

  useEffect(() => {
    if (prevUpgradingRef.current && !isUpgrading && source) {
      refresh();
    }
    prevUpgradingRef.current = isUpgrading;
  }, [isUpgrading, source?.profileId]);

  useEffect(() => listenTauri<{ profileId: string }>("desktop:automation-updated", (event) => {
    if (event.profileId === profileId) refresh();
  }), [profileId]);

  useEffect(() => {
    if (!endpoint) {
      setLoaded(null);
      setUnsupported(false);
      setLoading(false);
      setError("");
      return;
    }
    let cancelled = false;
    let timer: number;
    setLoading(true);
    setUnsupported(false);
    setError("");
    async function load(target: NonNullable<typeof endpoint>) {
      try {
        const baseUrl = await resolveDeviceApiBaseUrl(target);
        if (cancelled) return;
        if (!isLoopbackHostname(new URL(baseUrl).hostname)) throw new Error("自动化仅支持本机或通过 SSH、WSL 回环连接的设备。");
        const api = createDeviceApi(baseUrl);
        async function poll() {
          const { rules, loadFailures } = await api.listAutomations();
          if (cancelled) return;
          setUnsupported(false);
          setLoaded({ endpoint: target, api, rules, loadFailures });
          setLoading(false);
          if (rules.some((rule) => rule.running)) timer = window.setTimeout(() => void poll().catch(failed), 2000);
        }
        await poll();
      } catch (err) {
        failed(err);
      }
    }
    function failed(err: unknown) {
      if (cancelled) return;
      setLoaded(null);
      if (
        err instanceof DeviceApiError &&
        (err.status === 404 || err.code === "not_found" || err.code === "capability_unsupported")
      ) {
        setUnsupported(true);
        setError("");
      } else {
        setUnsupported(false);
        setError(err instanceof Error ? err.message : "读取自动化失败");
      }
      setLoading(false);
    }
    void load(endpoint);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [endpoint, revision]);

  async function restartDevice() {
    if (!source || restarting) return;
    setRestarting(true);
    setError("");
    try {
      const baseUrl = await resolveDeviceApiBaseUrl(source);
      await createDeviceApi(baseUrl).restartHub();
      window.setTimeout(() => {
        onRefreshDevice?.(source.profileId);
        refresh();
      }, 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "重启 Hub 服务失败");
    } finally {
      setRestarting(false);
    }
  }

  function changed() {
    refresh();
    onChanged();
  }

  function edit(rule?: AutomationRule) {
    if (!source) return;
    // Pin the target until the editor closes, even if workspace snapshots reorder or drop devices.
    select(source.profileId);
    setEditor({ rule });
  }

  return (
    <div data-testid="automation-view" aria-label="自动化" className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--surface-paper)]">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
        <h1 className="mr-auto shrink-0 text-sm font-semibold tracking-tight">自动化</h1>
        {(profileId || online.length > 0) && (
          <SimpleSelect
            aria-label="目标设备" data-testid="automation-device" size="sm" className="w-auto min-w-0 max-w-52"
            leadingIcon={<Server aria-hidden="true" />} value={profileId ?? ""} disabled={!!editor}
            options={[
              ...(!source && profileId ? [{ value: profileId, label: `${deviceName}（离线）`, disabled: true }] : []),
              ...online.map((item) => ({ value: item.profileId, label: item.name })),
            ]}
            onValueChange={select}
          />
        )}
        <Button type="button" variant="ghost" size="icon-sm" aria-label="刷新自动化" disabled={!source} loading={!!source && loading} onClick={refresh}>
          <RefreshCw aria-hidden="true" />
        </Button>
        <Button type="button" size="sm" data-testid="automation-create" disabled={!current} onClick={() => edit()}>
          <Plus aria-hidden="true" />新建自动化
        </Button>
      </header>
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto w-full max-w-4xl px-4 py-4">
          {!source ? (
            <Empty className="py-16">
              <EmptyHeader>
                <EmptyMedia variant="icon"><Server aria-hidden="true" /></EmptyMedia>
                <EmptyTitle>{profileId ? `「${deviceName}」已离线` : "暂无在线设备"}</EmptyTitle>
                <EmptyDescription>请先连接设备，或选择其他在线设备。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : unsupported ? (
            <div className="space-y-4">
              {error && <ErrorAlert message={error} />}
              <Empty className="py-16" data-testid="automation-unsupported">
                <EmptyHeader>
                  <EmptyMedia variant="icon"><Clock3 aria-hidden="true" /></EmptyMedia>
                  <EmptyTitle>「{source.name}」的 Hub 服务暂不支持自动化</EmptyTitle>
                  <EmptyDescription>请升级或重启该设备的 Hub 服务后重试。</EmptyDescription>
                </EmptyHeader>
                <EmptyContent className="flex-row flex-wrap justify-center gap-2">
                  {source.kind !== "manual_url" && onUpgradeDevice && (
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      loading={isUpgrading}
                      disabled={isUpgrading || restarting}
                      data-testid="automation-upgrade-btn"
                      onClick={() => onUpgradeDevice(source.profileId)}
                    >
                      <ArrowUpCircle aria-hidden="true" />
                      升级服务
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    loading={restarting}
                    disabled={restarting || isUpgrading}
                    data-testid="automation-restart-btn"
                    onClick={() => void restartDevice()}
                  >
                    <RotateCcw aria-hidden="true" />
                    重启服务
                  </Button>
                </EmptyContent>
                {upgradeOp && (
                  <div
                    data-testid="automation-upgrade-progress"
                    className="mx-auto mt-5 w-full max-w-xl space-y-2 text-left"
                  >
                    {upgradeOp.status === "err" && upgradeOp.error && (
                      <Alert variant="error">
                        <AlertTitle className="text-xs">{upgradeOp.error.headline}</AlertTitle>
                        <AlertDescription className="text-xs">{upgradeOp.error.hint}</AlertDescription>
                      </Alert>
                    )}
                    {upgradeOp.status === "ok" && !isUpgrading && (
                      <Alert variant="warning">
                        <AlertTitle className="text-xs">
                          {upgradeOp.summary?.title || upgradeOp.title}，但该设备仍未返回自动化接口
                        </AlertTitle>
                        <AlertDescription className="text-xs">
                          若当前已发布的 Hub Release 尚未包含自动化功能，或该设备为源码仓库安装模式，请发布/编译包含自动化功能的新版 Hub 后重启服务。
                        </AlertDescription>
                      </Alert>
                    )}
                    {(upgradeOp.status === "running" || upgradeOp.logs.length > 0) && (
                      <div className="overflow-hidden rounded-lg border border-border bg-[var(--surface-sunken)]">
                        <div className="flex items-center justify-between border-b border-border/70 px-3 py-1.5 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground/90">
                            {upgradeOp.status === "running" ? upgradeOp.title : "升级日志"}
                          </span>
                          <span className="tabular-nums opacity-70">{upgradeOp.logs.length} 行</span>
                        </div>
                        <pre className="max-h-44 overflow-auto px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-words">
                          {upgradeOp.logs.length > 0 ? upgradeOp.logs.join("\n") : "正在准备升级，等待实时日志…"}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </Empty>
            </div>
          ) : (
            <>
              {error ? <ErrorAlert message={error} /> : current && current.loadFailures > 0 && (
                <Alert variant="warning">
                  <AlertTitle className="text-xs">有 {current.loadFailures} 条自动化配置无法读取，请检查设备 Hub 的 automations 目录</AlertTitle>
                </Alert>
              )}
              {!current && !error && <p role="status" className="text-xs text-muted-foreground">正在读取自动化…</p>}
              {current && (current.rules.length === 0 ? (
                <Empty className="py-16">
                  <EmptyHeader>
                    <EmptyMedia variant="icon"><Clock3 aria-hidden="true" /></EmptyMedia>
                    <EmptyTitle>还没有自动化</EmptyTitle>
                    <EmptyDescription>新建 Gitee 工作日 09:00 晨报或每 2 小时变更提醒，也可以从对话中将问题设为自动化。</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="divide-y divide-border">
                  {current.rules.map((rule) => (
                    <RuleRow key={`${profileId}:${rule.id}`} rule={rule} api={current.api} onEdit={() => edit(rule)} onChanged={changed} />
                  ))}
                </div>
              ))}
            </>
          )}
        </div>
      </ScrollArea>
      {editor && !unsupported && (
        <RuleEditor editor={editor} api={current?.api ?? null} deviceName={deviceName}
          unavailable={!source ? "目标设备已离线。请等待原设备重新连接，或取消编辑。" : error}
          onRetry={source && error ? refresh : undefined}
          onClose={() => { setEditor(null); if (seed) onChanged(); }} onChanged={changed} />
      )}
    </div>
  );
}
