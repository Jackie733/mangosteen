import { useEffect, useState } from "react";
import {
  AtSign,
  Copy,
  Download,
  FileCode2,
  FileImage,
  FileText,
  FolderOpen,
  RefreshCw,
} from "lucide-react";
import { scratchFileUrl, type ScratchFileEntry } from "../../api.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { cn } from "../../lib/utils.ts";
import { useScratchFilePreviewQuery, useScratchFilesQuery } from "../../queries.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { ImageLightbox, type LightboxImageItem } from "./AttachmentPreview.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { MarkdownMediaProvider } from "./MarkdownMediaContext.tsx";
import type { ScratchFileTarget } from "./MangosteenWorkspace.tsx";

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isMarkdownPath(p: string): boolean {
  const lower = p.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown");
}

function isSvgPath(p: string): boolean {
  return p.toLowerCase().endsWith(".svg");
}

function FileKindIcon({ file }: { file: ScratchFileEntry }) {
  if (file.isImage || isSvgPath(file.path)) return <FileImage aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
  if (isMarkdownPath(file.path) || file.path.toLowerCase().endsWith(".txt")) {
    return <FileText aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return <FileCode2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
}

export function ScratchFilesTab({
  projectId,
  taskId,
  isClosed,
  targetFile,
  onTargetConsumed,
}: {
  projectId: string | null;
  taskId: string;
  isClosed: boolean;
  targetFile?: ScratchFileTarget | null;
  onTargetConsumed?: (id: number) => void;
}) {
  const addMention = useDraftStore((s) => s.addMention);
  const showToast = useUiStore((s) => s.showToast);

  const { data, isLoading, isFetching, refetch } = useScratchFilesQuery(projectId, taskId, true);
  const files = data?.files ?? [];

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [lightboxId, setLightboxId] = useState<string | null>(null);
  const [svgViewMode, setSvgViewMode] = useState<"preview" | "source">("preview");

  useEffect(() => {
    if (files.length === 0) {
      setSelectedPath(null);
      return;
    }
    if (targetFile && files.some((f) => f.path === targetFile.path)) {
      setSelectedPath(targetFile.path);
      onTargetConsumed?.(targetFile.id);
      return;
    }
    if (!selectedPath || !files.some((f) => f.path === selectedPath)) {
      setSelectedPath(files[0]!.path);
    }
  }, [files, onTargetConsumed, selectedPath, targetFile]);

  const selectedFile = files.find((f) => f.path === selectedPath) ?? null;
  const selectedIsSvg = Boolean(selectedFile && isSvgPath(selectedFile.path));
  const needsTextPreview = Boolean(selectedFile && selectedFile.isText && (!selectedIsSvg || svgViewMode === "source"));
  const {
    data: previewData,
    isLoading: previewLoading,
    isFetching: previewFetching,
    isError: previewError,
    refetch: refetchPreview,
  } = useScratchFilePreviewQuery(
    projectId,
    taskId,
    needsTextPreview && selectedFile ? selectedFile.path : null,
    needsTextPreview,
  );

  const previewableImages: LightboxImageItem[] = files
    .filter((f) => f.isImage || isSvgPath(f.path))
    .map((f) => ({
      id: f.path,
      name: f.name,
      src: scratchFileUrl(taskId, f.path, { raw: true, v: Math.round(f.mtimeMs) + refreshSeq }, projectId),
      downloadHref: scratchFileUrl(taskId, f.path, { download: true }, projectId),
      size: f.size,
    }));

  const handleRefresh = () => {
    setRefreshSeq((n) => n + 1);
    void refetch();
    if (selectedFile?.isText) {
      void refetchPreview();
    }
  };

  if (isLoading && !data) {
    return (
      <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
        <Spinner className="size-3.5" />
        <span>正在读取临时文件…</span>
      </div>
    );
  }

  if (files.length === 0) {
    return (
      <Empty className="py-10" data-testid="scratch-files-empty">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FolderOpen aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle className="text-sm">暂无临时文件</EmptyTitle>
          <EmptyDescription className="text-xs">
            Agent 在本会话独立沙箱目录生成的脚本、CSV、图表或文档会出现在这里，支持预览与下载。
          </EmptyDescription>
        </EmptyHeader>
        <Button type="button" size="xs" variant="outline" loading={isFetching} onClick={handleRefresh}>
          <RefreshCw aria-hidden="true" className="size-3" />
          <span>刷新</span>
        </Button>
      </Empty>
    );
  }

  return (
    <div className="flex flex-col gap-3" data-testid="scratch-files-tab">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-semibold text-foreground">沙箱临时文件</span>
          <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
            {files.length}
          </Badge>
        </div>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="刷新文件列表"
          title="刷新文件列表"
          data-testid="scratch-files-refresh-btn"
          disabled={isFetching || previewFetching}
          onClick={handleRefresh}
        >
          <RefreshCw aria-hidden="true" className={cn("size-3.5", (isFetching || previewFetching) && "animate-spin")} />
        </Button>
      </div>

      {/* File List */}
      <div className="flex max-h-48 flex-col gap-0.5 overflow-y-auto rounded-lg border border-border/60 bg-muted/20 p-1">
        {files.map((file) => {
          const active = selectedFile?.path === file.path;
          return (
            <div
              key={file.path}
              data-testid={`scratch-file-row-${file.path}`}
              className={cn(
                "group flex items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors",
                active ? "bg-accent font-medium text-foreground" : "text-foreground/85 hover:bg-accent/50",
              )}
            >
              <button
                type="button"
                onClick={() => setSelectedPath(file.path)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:outline-none"
              >
                <FileKindIcon file={file} />
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]" title={file.path}>
                  {file.path}
                </span>
                <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground tabular-nums">
                  {formatFileSize(file.size)}
                </span>
              </button>
              <div className="flex shrink-0 items-center gap-0.5">
                {!isClosed && (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    title="引用到输入框 (@)"
                    aria-label={`引用 ${file.path}`}
                    className="size-6 opacity-70 hover:opacity-100"
                    onClick={() => {
                      addMention(taskId, { path: file.path });
                      document.getElementById("mgs-composer-input")?.focus();
                      showToast(`已引用 ${file.path}`, "info");
                    }}
                  >
                    <AtSign aria-hidden="true" className="size-3" />
                  </Button>
                )}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title="下载文件"
                  aria-label={`下载 ${file.name}`}
                  className="size-6 opacity-70 hover:opacity-100"
                  render={
                    <a
                      href={scratchFileUrl(taskId, file.path, { download: true }, projectId)}
                      download={file.name}
                    />
                  }
                >
                  <Download aria-hidden="true" className="size-3" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Selected File Preview */}
      {selectedFile && (
        <div className="flex flex-col gap-2 rounded-xl border border-border/70 bg-background p-3" data-testid="scratch-file-preview">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
            <div className="min-w-0">
              <div className="truncate font-mono text-xs font-semibold text-foreground" title={selectedFile.path}>
                {selectedFile.path}
              </div>
              <div className="text-[11px] text-muted-foreground">
                {formatFileSize(selectedFile.size)}
                {previewData?.truncated ? " · 仅预览前 256 KB" : ""}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {selectedIsSvg && (
                <SegmentedControl size="sm">
                  <SegmentedControlItem
                    data-checked={svgViewMode === "preview" ? "" : undefined}
                    onClick={() => setSvgViewMode("preview")}
                    className="text-[11px]"
                  >
                    预览
                  </SegmentedControlItem>
                  <SegmentedControlItem
                    data-checked={svgViewMode === "source" ? "" : undefined}
                    onClick={() => setSvgViewMode("source")}
                    className="text-[11px]"
                  >
                    源码
                  </SegmentedControlItem>
                </SegmentedControl>
              )}
              {needsTextPreview && previewData?.content !== null && previewData?.content !== undefined && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={async () => {
                    const ok = await copyTextToClipboard(previewData.content ?? "");
                    showToast(ok ? "已复制文件内容" : "复制失败", ok ? "success" : "error");
                  }}
                >
                  <Copy aria-hidden="true" className="size-3" />
                  <span>复制</span>
                </Button>
              )}
              <Button
                size="xs"
                variant="outline"
                data-testid="scratch-file-download-btn"
                render={
                  <a
                    href={scratchFileUrl(taskId, selectedFile.path, { download: true }, projectId)}
                    download={selectedFile.name}
                  />
                }
              >
                <Download aria-hidden="true" className="size-3" />
                <span>下载</span>
              </Button>
            </div>
          </div>

          {selectedFile.isImage || (selectedIsSvg && svgViewMode === "preview") ? (
            <div className="flex justify-center overflow-hidden rounded-lg bg-muted/30 p-2">
              <button
                type="button"
                aria-label={`放大预览 ${selectedFile.name}`}
                title="点击放大预览"
                onClick={() => setLightboxId(selectedFile.path)}
                className="cursor-zoom-in rounded focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <img
                  src={scratchFileUrl(
                    taskId,
                    selectedFile.path,
                    { raw: true, v: Math.round(selectedFile.mtimeMs) + refreshSeq },
                    projectId,
                  )}
                  alt={selectedFile.name}
                  className="max-h-96 max-w-full rounded object-contain"
                />
              </button>
            </div>
          ) : selectedFile.isText ? (
            previewLoading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>正在加载预览…</span>
              </div>
            ) : previewError ? (
              <div className="py-6 text-center text-xs text-destructive-foreground">预览加载失败，请尝试下载查看。</div>
            ) : isMarkdownPath(selectedFile.path) ? (
              <div className="prose-sm max-w-none text-xs">
                <MarkdownMediaProvider
                  value={{
                    projectId,
                    taskId,
                    isGeneral: true,
                    baseDir: selectedFile.path.includes("/")
                      ? selectedFile.path.slice(0, selectedFile.path.lastIndexOf("/"))
                      : undefined,
                  }}
                >
                  <MarkdownContent content={previewData?.content ?? ""} />
                </MarkdownMediaProvider>
              </div>
            ) : (
              <pre className="max-h-[420px] overflow-auto rounded-lg bg-muted/40 p-3 font-mono text-[11.5px] leading-relaxed text-foreground">
                {previewData?.content ?? ""}
              </pre>
            )
          ) : (
            <div className="flex flex-col items-center gap-2 py-8 text-center text-xs text-muted-foreground">
              <span>该文件为二进制格式，暂不支持在线预览。</span>
              <Button
                size="xs"
                variant="outline"
                render={
                  <a
                    href={scratchFileUrl(taskId, selectedFile.path, { download: true }, projectId)}
                    download={selectedFile.name}
                  />
                }
              >
                <Download aria-hidden="true" className="size-3" />
                <span>下载 {selectedFile.name}</span>
              </Button>
            </div>
          )}
        </div>
      )}

      <ImageLightbox
        images={previewableImages}
        activeId={lightboxId}
        onActiveIdChange={setLightboxId}
      />
    </div>
  );
}
