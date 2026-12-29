import { useEffect, useRef, useState } from "react";
import {
  AppWindow,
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
import { isHtmlFilePath } from "../../lib/htmlSandbox.ts";
import { cn } from "../../lib/utils.ts";
import { useScratchFilePreviewQuery, useScratchFilesQuery } from "../../queries.ts";
import { useDraftStore } from "../../stores/draftStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Button } from "../ui/button.tsx";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { ImageLightbox, type LightboxImageItem } from "./AttachmentPreview.tsx";
import { HtmlSandboxPreview } from "./HtmlSandboxPreview.tsx";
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
  if (isHtmlFilePath(file.path)) return <AppWindow aria-hidden="true" className="size-3.5 shrink-0 text-brand" />;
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
  const [htmlViewMode, setHtmlViewMode] = useState<"preview" | "source">("preview");
  const lastPreviewMtimeRef = useRef<{ path: string; mtimeMs: number } | null>(null);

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

  const selectedFile = files.find((f) => f.path === selectedPath) ?? files[0] ?? null;
  const selectedIsSvg = Boolean(selectedFile && isSvgPath(selectedFile.path));
  const selectedIsHtml = Boolean(selectedFile && isHtmlFilePath(selectedFile.path));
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

  // Hot-refresh preview content when the agent updates the currently selected scratch file.
  useEffect(() => {
    if (!selectedFile || !needsTextPreview) return;
    const prev = lastPreviewMtimeRef.current;
    if (prev && prev.path === selectedFile.path && prev.mtimeMs !== selectedFile.mtimeMs) {
      void refetchPreview();
    }
    lastPreviewMtimeRef.current = { path: selectedFile.path, mtimeMs: selectedFile.mtimeMs };
  }, [selectedFile, needsTextPreview, refetchPreview]);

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
        <span>加载中…</span>
      </div>
    );
  }

  if (files.length === 0) {
    return (
      <Empty className="gap-3 py-8" data-testid="scratch-files-empty">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FolderOpen aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle className="text-sm">暂无文件</EmptyTitle>
        </EmptyHeader>
        <Button type="button" size="xs" variant="outline" loading={isFetching} onClick={handleRefresh}>
          <RefreshCw aria-hidden="true" className="size-3" />
          <span>刷新</span>
        </Button>
      </Empty>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-testid="scratch-files-tab">
      {/* File List (flat hairline list, no card-in-card nesting) */}
      <div className="flex max-h-48 flex-col gap-1 overflow-y-auto border-b border-border pb-3">
        {files.map((file) => {
          const active = selectedFile?.path === file.path;
          return (
            <div
              key={file.path}
              data-testid={`scratch-file-row-${file.path}`}
              className={cn(
                "group flex items-center gap-2 rounded-lg px-2 py-1 text-xs transition-colors",
                active ? "bg-brand-soft font-medium text-brand" : "text-foreground/80 hover:bg-accent",
              )}
            >
              <button
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => setSelectedPath(file.path)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <FileKindIcon file={file} />
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>
                  {file.path}
                </span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                  {formatFileSize(file.size)}
                </span>
              </button>
              <div className="flex shrink-0 items-center gap-1">
                {!isClosed && (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    title="引用到输入框"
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

      {/* Selected File Preview (flat section) */}
      {selectedFile && (
        <div className="flex flex-col gap-3" data-testid="scratch-file-preview">
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <div className="min-w-0">
              <div className="truncate font-mono text-sm font-semibold text-foreground" title={selectedFile.path}>
                {selectedFile.path}
              </div>
              <div className="text-xs text-muted-foreground tabular-nums">
                {formatFileSize(selectedFile.size)}
                {previewData?.truncated ? " · 前 256 KB" : ""}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="刷新文件列表"
                title="刷新"
                data-testid="scratch-files-refresh-btn"
                disabled={isFetching || previewFetching}
                onClick={handleRefresh}
              >
                <RefreshCw aria-hidden="true" className={cn("size-3.5", (isFetching || previewFetching) && "animate-spin")} />
              </Button>
              {(selectedIsSvg || selectedIsHtml) && (
                <SegmentedControl size="sm" role="group" aria-label="文件显示模式">
                  <SegmentedControlItem
                    aria-pressed={(selectedIsHtml ? htmlViewMode : svgViewMode) === "preview"}
                    data-testid={selectedIsHtml ? "scratch-html-tab-preview" : undefined}
                    data-checked={(selectedIsHtml ? htmlViewMode : svgViewMode) === "preview" ? "" : undefined}
                    onClick={() => (selectedIsHtml ? setHtmlViewMode("preview") : setSvgViewMode("preview"))}
                    className="text-xs"
                  >
                    预览
                  </SegmentedControlItem>
                  <SegmentedControlItem
                    aria-pressed={(selectedIsHtml ? htmlViewMode : svgViewMode) === "source"}
                    data-testid={selectedIsHtml ? "scratch-html-tab-source" : undefined}
                    data-checked={(selectedIsHtml ? htmlViewMode : svgViewMode) === "source" ? "" : undefined}
                    onClick={() => (selectedIsHtml ? setHtmlViewMode("source") : setSvgViewMode("source"))}
                    className="text-xs"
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
            <div className="flex justify-center overflow-hidden rounded-lg bg-[var(--surface-sunken)] p-2">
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
                <span>加载中…</span>
              </div>
            ) : previewError ? (
              <div role="alert" className="py-6 text-center text-xs text-destructive-foreground">无法预览</div>
            ) : selectedIsHtml && htmlViewMode === "preview" ? (
              previewData?.truncated ? (
                <div className="flex flex-col items-center gap-2 rounded-lg border border-border bg-[var(--surface-sunken)] px-4 py-6 text-center text-xs text-muted-foreground">
                  <span>超过 256 KB，请下载查看</span>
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
              ) : (
                <HtmlSandboxPreview
                  code={previewData?.content ?? ""}
                  filePath={selectedFile.path}
                  defaultMode="preview"
                  embedded
                  maxPreviewHeight={560}
                />
              )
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
                  <MarkdownContent reading content={previewData?.content ?? ""} />
                </MarkdownMediaProvider>
              </div>
            ) : (
              <pre className="max-h-[420px] overflow-auto rounded-lg border border-border bg-[var(--surface-sunken)] p-3 font-mono text-xs leading-relaxed text-foreground">
                {previewData?.content ?? ""}
              </pre>
            )
          ) : (
            <div className="flex flex-col items-center gap-2 py-8 text-center text-xs text-muted-foreground">
              <span>无法预览</span>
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
