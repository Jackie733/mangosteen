import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Play,
  ShieldCheck,
  SkipForward,
  Square,
  XCircle,
} from "lucide-react";
import type { ModelTarget, TaskDetail } from "../../../core/types.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../../../hub/types.ts";
import { api, type SandboxPreviewInfo } from "../../api.ts";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Card, CardPanel } from "../ui/card.tsx";
import { ModelTargetSettings } from "./ReviewerModelSettings.tsx";

export function ChecksTab({
  projectId,
  taskId,
  detail,
  preview,
  previewCommand,
  harnesses,
  modelVisibility,
  reviewerTarget,
  isClosed,
  busyAction,
  onRunChecks,
  onRunReview,
  onChangeReviewer,
  onStartPreview,
  onStopPreview,
}: {
  projectId: string | null;
  taskId: string;
  detail: TaskDetail;
  preview: SandboxPreviewInfo;
  previewCommand: string | undefined;
  harnesses: HarnessInfo[];
  modelVisibility?: HubModelVisibilityConfig | null;
  reviewerTarget: ModelTarget | null;
  isClosed: boolean;
  busyAction: string | null;
  onRunChecks: () => Promise<void> | void;
  onRunReview: () => Promise<void> | void;
  onChangeReviewer: (target: ModelTarget) => void;
  onStartPreview: () => Promise<void> | void;
  onStopPreview: () => Promise<void> | void;
}) {
  const [openCheckLogId, setOpenCheckLogId] = useState<string | null>(null);
  const [checkLogs, setCheckLogs] = useState<Record<string, string>>({});
  const state = detail.state;

  const toggleCheckLog = async (resultId: string) => {
    if (openCheckLogId === resultId) {
      setOpenCheckLogId(null);
      return;
    }
    setOpenCheckLogId(resultId);
    if (!checkLogs[resultId]) {
      try {
        const res = await api.getCheckLog(taskId, resultId, projectId);
        setCheckLogs((prev) => ({ ...prev, [resultId]: res.log }));
      } catch {
        setCheckLogs((prev) => ({ ...prev, [resultId]: "(无法读取日志)" }));
      }
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <div className="text-xs font-semibold text-foreground">项目检查（透明信号）</div>
        <Button
          size="xs"
          variant="outline"
          disabled={busyAction !== null}
          loading={busyAction === "checks"}
          onClick={() => void onRunChecks()}
        >
          <Play className="size-3" />
          <span>运行 Checks</span>
        </Button>
      </div>

      {state.latestChecks && state.latestChecks.results.length > 0 ? (
        <div className="flex flex-col gap-2">
          {!isClosed && detail.checksStale && (
            <Alert variant="warning" className="text-xs">
              <AlertTriangle />
              <AlertDescription>上次检查后代码已有新变更，可点击上方按钮重跑。</AlertDescription>
            </Alert>
          )}
          {state.latestChecks.results.map((r) => (
            <Card key={r.id} className="rounded-xl">
              <CardPanel className="p-2.5 text-xs">
                <button
                  type="button"
                  onClick={() => void toggleCheckLog(r.id)}
                  className="flex w-full items-center justify-between gap-2 text-left"
                >
                  <div className="flex min-w-0 items-center gap-2 font-medium">
                    {r.skipped ? (
                      <SkipForward className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : r.cancelled || r.outcome === "cancelled" ? (
                      <Square className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : r.passed ? (
                      <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />
                    ) : (
                      <XCircle className="size-3.5 shrink-0 text-red-500" />
                    )}
                    <span className="shrink-0">{r.name}</span>
                    {r.skipped && (
                      <Badge size="sm" variant="secondary" className="shrink-0 font-normal">
                        已跳过
                      </Badge>
                    )}
                    {(r.cancelled || r.outcome === "cancelled") && !r.skipped && (
                      <Badge size="sm" variant="secondary" className="shrink-0 font-normal">
                        已取消
                      </Badge>
                    )}
                    <span className="truncate font-mono text-[11px] text-muted-foreground">{r.command}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                    <span className="tabular-nums">
                      {r.skipped
                        ? (r.skipReason ?? "未命中路径")
                        : r.cancelled || r.outcome === "cancelled"
                          ? "已取消"
                          : `${(r.durationMs / 1000).toFixed(1)}s`}
                    </span>
                    <ChevronDown className="size-3.5" />
                  </div>
                </button>
                {openCheckLogId === r.id && (
                  <pre className="mt-2 max-h-60 overflow-auto rounded-lg border border-border/60 bg-muted/40 p-2 font-mono text-[11px] whitespace-pre-wrap">
                    {checkLogs[r.id] ?? r.outputPreview ?? "(无输出)"}
                  </pre>
                )}
              </CardPanel>
            </Card>
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-border p-5 text-center text-xs text-muted-foreground">
          暂无检查记录。可在「项目设置 → Checks 命令」配置 <code>typecheck</code> / <code>test</code> 命令。
        </div>
      )}

      {/* Manual Code Review */}
      <Card className="rounded-xl" data-testid="manual-review-card">
        <CardPanel className="space-y-3 p-3.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="font-semibold text-foreground">代码审查（手动触发）</span>
              {state.latestReview && (
                <Badge
                  size="sm"
                  variant={
                    state.latestReview.verdict === "pass"
                      ? "success"
                      : state.latestReview.verdict === "concern"
                        ? "warning"
                        : "error"
                  }
                >
                  {state.latestReview.verdict === "pass"
                    ? "通过"
                    : state.latestReview.verdict === "concern"
                      ? "存在关注点"
                      : "建议修复"}
                </Badge>
              )}
              {!isClosed && state.latestReview && detail.reviewStale && (
                <Badge size="sm" variant="secondary">已过期</Badge>
              )}
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="manual-review-btn"
              disabled={isClosed || !reviewerTarget || busyAction !== null}
              loading={busyAction === "review"}
              onClick={() => void onRunReview()}
            >
              <ShieldCheck className="size-3" />
              <span>执行审查</span>
            </Button>
          </div>
          {reviewerTarget ? (
            <ModelTargetSettings
              value={reviewerTarget}
              harnesses={harnesses}
              modelVisibility={modelVisibility}
              onChange={onChangeReviewer}
              selectTestId="manual-review-select"
              effortTestId="manual-review-effort"
              ariaLabel="审查模型"
              effortTitle="审查模型思考深度"
              disabled={isClosed || busyAction === "review"}
            />
          ) : (
            <p className="text-xs text-muted-foreground">正在加载模型列表…</p>
          )}
          {state.latestReview?.summary && (
            <p className="line-clamp-2 text-[11px] text-muted-foreground">
              最近审查：{state.latestReview.summary}
            </p>
          )}
        </CardPanel>
      </Card>

      {/* Sandbox Preview */}
      <Card className="rounded-xl">
        <CardPanel className="flex items-center justify-between gap-2 p-3.5 text-xs">
          <div className="min-w-0">
            <div className="font-semibold text-foreground">一键沙箱预览</div>
            <div className="truncate font-mono text-[11px] text-muted-foreground">
              {previewCommand || "尚未配置 worktree.previewCommand"}
            </div>
          </div>
          {preview.state === "running" ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {preview.url && (
                <Button
                  size="xs"
                  render={<a href={preview.url} target="_blank" rel="noreferrer" />}
                >
                  <span>打开预览</span>
                  <ExternalLink className="size-3" />
                </Button>
              )}
              <Button
                size="icon-xs"
                variant="destructive"
                title="停止预览"
                onClick={() => void onStopPreview()}
              >
                <Square className="size-3" />
              </Button>
            </div>
          ) : (
            <Button
              size="xs"
              variant="outline"
              disabled={!previewCommand || busyAction !== null}
              loading={busyAction === "start-preview"}
              onClick={() => void onStartPreview()}
            >
              <Play className="size-3" />
              <span>启动预览</span>
            </Button>
          )}
        </CardPanel>
      </Card>
    </div>
  );
}
