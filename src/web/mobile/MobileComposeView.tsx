import { ChevronLeft } from "lucide-react";
import { GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME } from "../../core/types.ts";
import { BrandMark } from "../components/BrandMark.tsx";
import { Composer } from "../components/mangosteen/Composer.tsx";
import { Button } from "../components/ui/button.tsx";
import { useHubStateQuery } from "../queries.ts";
import { useUiStore } from "../stores/uiStore.ts";

export function MobileComposeView({ onBack }: { onBack: () => void }) {
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();

  const isGeneral = activeProjectId === GENERAL_WORKSPACE_ID;
  const projectName = isGeneral
    ? (hub?.generalWorkspace?.name || GENERAL_WORKSPACE_NAME)
    : (hub?.projects.find((p) => p.id === activeProjectId)?.name ?? "选择项目");

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--surface-paper)]" data-testid="mobile-compose-view">
      <header className="mobile-nav flex shrink-0 items-center gap-1 border-b border-border/80 bg-[var(--surface-paper)] px-2 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-xl"
          className="size-11 shrink-0 text-brand"
          aria-label="返回"
          onClick={onBack}
        >
          <ChevronLeft className="size-6" />
        </Button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-base font-semibold leading-tight">新建任务</h1>
          <p className="truncate text-xs text-muted-foreground">{projectName}</p>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
        <BrandMark className="mb-3 size-11" />
        <h2 className="text-lg font-semibold">开始一个新任务</h2>
        <p className="mt-1.5 max-w-xs text-sm text-muted-foreground">
          在下方选择项目、分支模式与模型，输入需求即可自动创建隔离工作树并启动。
        </p>
      </div>

      <div className="mobile-composer-dock relative z-20 max-h-none! overflow-visible! shrink-0 border-t border-border/80 bg-[var(--surface-paper)]">
        <Composer
          mobile
          projectId={activeProjectId}
          taskId={null}
          taskRuns={[]}
          taskMessages={[]}
          taskClosed={false}
          activeRun={null}
          queuedTurns={[]}
          pendingElicitations={[]}
        />
      </div>
    </div>
  );
}
