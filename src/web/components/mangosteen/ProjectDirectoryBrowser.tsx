import { ArrowUp, Folder, FolderGit2, GitBranch } from "lucide-react";
import type { BrowseDirResponse } from "../../api.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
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
    <div className="browse-box" data-testid="fs-browse-list">
      {dirData ? (
        <>
          <div className="browse-head">
            <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
              {dirData.currentPath}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              {dirData.isGitRepo ? (
                <Badge variant="success" size="sm">
                  <GitBranch className="size-3" />
                  Git 仓库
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
                  <ArrowUp className="size-3.5" />
                  <span>上级</span>
                </Button>
              )}
            </div>
          </div>

          <ScrollArea
            className="browse-entries h-auto"
            viewportProps={{ className: "max-h-[220px]" }}
            overscrollContain
          >
            {loading ? (
              <div className="flex items-center justify-center gap-2 p-4 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>正在读取目录...</span>
              </div>
            ) : dirData.entries.length === 0 ? (
              <div className="p-3 text-center text-xs text-muted-foreground">当前目录下没有子文件夹</div>
            ) : (
              dirData.entries.map((entry) => (
                <div
                  key={entry.path}
                  className="browse-entry"
                  onClick={() => {
                    if (!busy) onBrowse(entry.path);
                  }}
                >
                  <span className="browse-entry-name min-w-0 flex-1">
                    {entry.isGitRepo ? (
                      <FolderGit2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Folder className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate">{entry.name}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                    {entry.isGitRepo && <Badge variant="success" size="sm">git</Badge>}
                    {entry.mangosteenInitialized && <Badge variant="info" size="sm">mgs</Badge>}
                    {entry.isGitRepo && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => onSelectRepo(entry.path)}
                      >
                        选择
                      </Button>
                    )}
                  </span>
                </div>
              ))
            )}
          </ScrollArea>
        </>
      ) : (
        <div className="flex items-center justify-center gap-2 p-5 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>正在加载本地目录...</span>
        </div>
      )}
    </div>
  );
}
