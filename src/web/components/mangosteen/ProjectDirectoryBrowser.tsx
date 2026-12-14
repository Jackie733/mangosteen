import { ArrowUp, Folder, FolderGit2, GitBranch } from "lucide-react";
import type { BrowseDirResponse } from "../../api.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Empty, EmptyHeader, EmptyTitle } from "../ui/empty.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Spinner } from "../ui/spinner.tsx";

export function ProjectDirectoryBrowser({
  dirData,
  loading,
  busy = false,
  onBrowse,
  onSelectRepo,
}: {
  dirData: BrowseDirResponse | null;
  loading: boolean;
  busy?: boolean;
  onBrowse: (targetPath: string) => void;
  onSelectRepo: (repoPath: string) => void;
}) {
  return (
    <div
      className="overflow-hidden rounded-xl border border-border/80 bg-background"
      data-testid="fs-browse-list"
    >
      {dirData ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/30 px-3 py-2">
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={dirData.currentPath}>
              {dirData.currentPath}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              {dirData.isGitRepo ? (
                <Badge variant="success" size="sm">
                  <GitBranch aria-hidden="true" className="size-3" />
                  <span>Git 仓库</span>
                </Badge>
              ) : (
                <Badge variant="secondary" size="sm">普通目录</Badge>
              )}
              {dirData.mangosteenInitialized && (
                <Badge variant="info" size="sm">已初始化</Badge>
              )}
              {dirData.parentPath && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={loading || busy}
                  onClick={() => onBrowse(dirData.parentPath!)}
                >
                  <ArrowUp aria-hidden="true" className="size-3.5" />
                  <span>上级</span>
                </Button>
              )}
            </div>
          </div>

          <ScrollArea
            className="h-auto"
            viewportProps={{ className: "max-h-[220px]" }}
            overscrollContain
          >
            {loading ? (
              <div className="flex items-center justify-center gap-2 p-5 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>正在读取目录…</span>
              </div>
            ) : dirData.entries.length === 0 ? (
              <Empty className="gap-1 py-6 px-3">
                <EmptyHeader>
                  <EmptyTitle className="text-xs font-normal text-muted-foreground">
                    当前目录下没有子文件夹
                  </EmptyTitle>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="divide-y divide-border/50">
                {dirData.entries.map((entry) => (
                  <div
                    key={entry.path}
                    className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs transition-colors hover:bg-accent/50"
                  >
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onBrowse(entry.path)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
                    >
                      {entry.isGitRepo ? (
                        <FolderGit2 aria-hidden="true" className="size-4 shrink-0 text-success" />
                      ) : (
                        <Folder aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate text-foreground">{entry.name}</span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {entry.isGitRepo && <Badge variant="success" size="sm">git</Badge>}
                      {entry.mangosteenInitialized && <Badge variant="info" size="sm">mgs</Badge>}
                      {entry.isGitRepo && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          aria-label={`选择仓库 ${entry.name}`}
                          disabled={busy}
                          onClick={() => onSelectRepo(entry.path)}
                        >
                          选择
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </ScrollArea>
        </>
      ) : (
        <div className="flex items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>正在加载本地目录…</span>
        </div>
      )}
    </div>
  );
}
