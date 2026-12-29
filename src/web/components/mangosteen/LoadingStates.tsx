import { AlertTriangle } from "lucide-react";
import { cn } from "../../lib/utils.ts";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Button } from "../ui/button.tsx";
import { Skeleton } from "../ui/skeleton.tsx";

export function HubStateLoadingState() {
  const widths = ["w-3/4", "w-2/3", "w-5/6", "w-3/5"];
  return (
    <div
      className="flex flex-col gap-3 px-3 py-2"
      data-testid="hub-state-loading"
      aria-busy="true"
      aria-label="正在加载工作台状态"
    >
      <div className="flex items-center justify-between gap-2">
        <Skeleton className="h-3.5 w-24 rounded-md" />
        <Skeleton className="size-4 rounded-md" />
      </div>
      <div className="flex flex-col gap-1">
        {widths.map((width, index) => (
          <div key={index} className="flex items-center gap-2 rounded-md px-1.5 py-1.5">
            <Skeleton className="size-2 shrink-0 rounded-full" />
            <Skeleton className={`h-3.5 rounded-md ${width}`} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function HubStateErrorState({
  message,
  onRetry,
  className,
  variant = "card",
}: {
  message?: string;
  onRetry: () => Promise<unknown> | unknown;
  className?: string;
  variant?: "card" | "strip";
}) {
  if (variant === "strip") {
    return (
      <div
        className={cn(
          "shrink-0 border-b border-border/70 bg-[var(--status-danger-soft)] px-3 py-1.5 sm:px-4",
          className,
        )}
        data-testid="hub-state-error"
      >
        <Alert variant="error" className="border-0 bg-transparent p-0 text-xs shadow-none">
          <AlertTriangle aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center gap-1.5 text-foreground">
            <span className="font-medium">工作台状态加载失败</span>
            {message && <span className="break-words text-muted-foreground">{message}</span>}
          </AlertDescription>
          <AlertAction>
            <AsyncButton
              size="xs"
              variant="outline"
              type="button"
              data-testid="hub-state-retry-btn"
              onAction={onRetry}
            >
              重试
            </AsyncButton>
          </AlertAction>
        </Alert>
      </div>
    );
  }
  return (
    <div className={cn("px-3 py-2", className)} data-testid="hub-state-error">
      <Alert variant="error" className="py-2 text-xs">
        <AlertTriangle aria-hidden="true" />
        <AlertTitle>工作台状态加载失败</AlertTitle>
        {message && (
          <AlertDescription className="break-words text-foreground">
            {message}
          </AlertDescription>
        )}
        <AlertAction>
          <AsyncButton
            size="xs"
            variant="outline"
            type="button"
            data-testid="hub-state-retry-btn"
            onAction={onRetry}
          >
            重试
          </AsyncButton>
        </AlertAction>
      </Alert>
    </div>
  );
}

export function TaskListSkeleton({ rows = 4 }: { rows?: number }) {
  const widths = ["w-3/4", "w-2/3", "w-5/6", "w-3/5", "w-4/5"];
  return (
    <div className="flex flex-col gap-0.5 px-2" data-testid="task-list-skeleton" aria-busy="true">
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="flex items-center gap-2 rounded-md px-2 py-1.5">
          <Skeleton className="size-2 shrink-0 rounded-full" />
          <Skeleton className={`h-3.5 rounded-md ${widths[index % widths.length]}`} />
          <Skeleton className="ms-auto h-3 w-7 shrink-0 rounded-md" />
        </div>
      ))}
    </div>
  );
}

export function TaskListErrorState({
  message,
  onRetry,
}: {
  message?: string;
  onRetry: () => Promise<unknown> | unknown;
}) {
  return (
    <div className="px-2 py-2" data-testid="task-list-error">
      <Alert variant="error" className="py-2 text-xs">
        <AlertTriangle aria-hidden="true" />
        <AlertDescription className="text-foreground">
          {message || "任务列表加载失败"}
        </AlertDescription>
        <AlertAction>
          <AsyncButton size="xs" variant="outline" type="button" onAction={onRetry}>
            重试
          </AsyncButton>
        </AlertAction>
      </Alert>
    </div>
  );
}

export function TaskDetailLoadingState() {
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 py-6 sm:px-6"
      data-testid="task-detail-skeleton"
      aria-busy="true"
      aria-label="正在加载任务对话"
    >
      <div className="mx-auto flex w-full max-w-[768px] flex-col gap-6">
        <div className="flex justify-end">
          <div className="flex w-2/3 max-w-md flex-col items-end gap-2 rounded-2xl border border-border bg-[var(--surface-sunken)] px-4 py-3">
            <Skeleton className="h-3.5 w-full rounded-md" />
            <Skeleton className="h-3.5 w-3/4 rounded-md" />
          </div>
        </div>
        <div className="flex flex-col gap-3">
          <Skeleton className="h-3 w-28 rounded-md" />
          <Skeleton className="h-4 w-full rounded-md" />
          <Skeleton className="h-4 w-11/12 rounded-md" />
          <Skeleton className="h-4 w-2/3 rounded-md" />
        </div>
        <div className="flex flex-col gap-2">
          <Skeleton className="h-3 w-36 rounded-md" />
          <Skeleton className="h-16 w-full rounded-xl" />
        </div>
      </div>
    </div>
  );
}

export function TaskDetailErrorState({
  message,
  onRetry,
  onReset,
}: {
  message?: string;
  onRetry: () => Promise<unknown> | unknown;
  onReset?: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6" data-testid="task-detail-error">
      <div className="w-full max-w-md">
        <Alert variant="error">
          <AlertTriangle aria-hidden="true" />
          <AlertTitle>任务加载失败</AlertTitle>
          {message && (
            <AlertDescription className="text-foreground">
              {message}
            </AlertDescription>
          )}
          <AlertAction>
            {onReset && (
              <Button
                size="xs"
                variant="ghost"
                type="button"
                data-testid="task-detail-reset-btn"
                onClick={onReset}
              >
                返回
              </Button>
            )}
            <AsyncButton size="xs" variant="outline" type="button" onAction={onRetry}>
              重试
            </AsyncButton>
          </AlertAction>
        </Alert>
      </div>
    </div>
  );
}
