import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type WheelEvent } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  ImagePlus,
  Info,
  Paperclip,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { AttachmentMeta } from "../../../core/types.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogDescription,
  DialogPortal,
  DialogPrimitive,
  DialogTitle,
} from "../ui/dialog.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Separator } from "../ui/separator.tsx";

export const MIN_LIGHTBOX_SCALE = 0.5;
export const MAX_LIGHTBOX_SCALE = 6;
const ZOOM_STEP = 1.25;
const WHEEL_SENSITIVITY = 0.0015;

export function clampLightboxScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(MAX_LIGHTBOX_SCALE, Math.max(MIN_LIGHTBOX_SCALE, Math.round(scale * 100) / 100));
}

export function stepLightboxScale(current: number, direction: "in" | "out"): number {
  return clampLightboxScale(direction === "in" ? current * ZOOM_STEP : current / ZOOM_STEP);
}

export function nextLightboxRotation(current: number): number {
  return (current + 90) % 360;
}

export function isSameOriginDownloadUrl(href: string | undefined): boolean {
  if (!href) return false;
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  if (trimmed.startsWith("blob:") || trimmed.startsWith("data:")) return true;
  if (typeof window === "undefined") return false;
  try {
    return new URL(trimmed, window.location.origin).origin === window.location.origin;
  } catch {
    return false;
  }
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface LightboxImageItem {
  id: string;
  name: string;
  src: string;
  downloadHref?: string;
  size?: number;
  caption?: string;
}

export function ImageLightbox({
  images,
  activeId,
  onActiveIdChange,
}: {
  images: LightboxImageItem[];
  activeId: string | null;
  onActiveIdChange: (id: string | null) => void;
}) {
  const [renderedImage, setRenderedImage] = useState<LightboxImageItem | null>(null);
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [showCaption, setShowCaption] = useState(false);
  const [copiedCaption, setCopiedCaption] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const suppressBackdropClickRef = useRef(false);

  const activeIndex = activeId === null ? -1 : images.findIndex((meta) => meta.id === activeId);
  const activeImage = activeIndex >= 0 ? images[activeIndex]! : null;
  const displayedImage = activeImage ?? renderedImage;

  useEffect(() => {
    if (activeImage) setRenderedImage(activeImage);
  }, [activeImage]);

  const resetTransform = () => {
    setScale(1);
    setRotation(0);
    setPan({ x: 0, y: 0 });
    setDragging(false);
    dragRef.current = null;
  };

  useEffect(() => {
    resetTransform();
    setShowCaption(false);
    setCopiedCaption(false);
  }, [activeId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!activeImage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft" && images.length > 1) {
        event.preventDefault();
        onActiveIdChange(images[(activeIndex - 1 + images.length) % images.length]!.id);
      } else if (event.key === "ArrowRight" && images.length > 1) {
        event.preventDefault();
        onActiveIdChange(images[(activeIndex + 1) % images.length]!.id);
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setScale((prev) => stepLightboxScale(prev, "in"));
      } else if (event.key === "-") {
        event.preventDefault();
        setScale((prev) => {
          const next = stepLightboxScale(prev, "out");
          if (next <= 1) setPan({ x: 0, y: 0 });
          return next;
        });
      } else if (event.key === "0") {
        event.preventDefault();
        resetTransform();
      } else if (event.key === "r" || event.key === "R") {
        event.preventDefault();
        setRotation((prev) => nextLightboxRotation(prev));
      } else if ((event.key === "i" || event.key === "I") && activeImage.caption) {
        event.preventDefault();
        setShowCaption((prev) => !prev);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeImage, activeIndex, images, onActiveIdChange]);

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const factor = Math.exp(-event.deltaY * WHEEL_SENSITIVITY);
    setScale((prev) => {
      const next = clampLightboxScale(prev * factor);
      if (next <= 1) setPan({ x: 0, y: 0 });
      return next;
    });
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (scale <= 1 || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: pan.x,
      originY: pan.y,
      moved: false,
    };
    setDragging(true);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      drag.moved = true;
    }
    setPan({
      x: drag.originX + dx,
      y: drag.originY + dy,
    });
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.moved) {
      suppressBackdropClickRef.current = true;
    }
    dragRef.current = null;
    setDragging(false);
  };

  const handleStageClick = (event: MouseEvent<HTMLDivElement>) => {
    if (suppressBackdropClickRef.current) {
      suppressBackdropClickRef.current = false;
      return;
    }
    if (event.target === event.currentTarget) {
      onActiveIdChange(null);
    }
  };

  const handleDoubleClick = () => {
    if (scale > 1) {
      setScale(1);
      setPan({ x: 0, y: 0 });
    } else {
      setScale(2);
    }
  };

  const isTransformed = scale !== 1 || rotation !== 0 || pan.x !== 0 || pan.y !== 0;
  const lightboxBtnClass =
    "text-white/85 hover:bg-white/15 hover:text-white focus-visible:ring-white/60 disabled:opacity-40";

  return (
    <Dialog
      open={activeImage !== null}
      onOpenChange={(open) => {
        if (!open) onActiveIdChange(null);
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setRenderedImage(null);
      }}
    >
      {displayedImage && (
        <DialogPortal>
          <DialogBackdrop className="bg-black/60 backdrop-blur-md" />
          <DialogPrimitive.Popup
            data-testid="attachment-lightbox"
            className="fixed inset-0 z-50 flex flex-col text-white outline-none transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0"
          >
            <header className="flex h-12 shrink-0 items-center justify-between gap-4 px-4">
              <div className="flex min-w-0 items-center gap-2.5">
                <DialogTitle className="truncate font-sans text-sm font-medium text-white/95">
                  {displayedImage.name}
                </DialogTitle>
                {images.length > 1 && activeIndex >= 0 && (
                  <span className="shrink-0 text-xs text-white/70 tabular-nums">
                    {activeIndex + 1} / {images.length}
                  </span>
                )}
                <DialogDescription className="sr-only">
                  {displayedImage.size !== undefined ? `${formatSize(displayedImage.size)} · ` : ""}
                  {images.length > 1 ? "左右方向键切换 · " : ""}
                  滚轮缩放 · 双击放大 · 点击空白处或按 Esc 关闭
                </DialogDescription>
              </div>

              <div className="flex shrink-0 items-center gap-0.5" data-testid="lightbox-controls">
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label="缩小"
                  title="缩小 (-)"
                  disabled={scale <= MIN_LIGHTBOX_SCALE}
                  data-testid="lightbox-zoom-out"
                  onClick={() =>
                    setScale((prev) => {
                      const next = stepLightboxScale(prev, "out");
                      if (next <= 1) setPan({ x: 0, y: 0 });
                      return next;
                    })
                  }
                  className={lightboxBtnClass}
                >
                  <ZoomOut aria-hidden="true" className="size-4" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="重置缩放"
                  title="重置缩放与旋转 (0)"
                  disabled={!isTransformed}
                  data-testid="lightbox-zoom-reset"
                  onClick={resetTransform}
                  className={`min-w-11 px-1.5 font-mono text-xs tabular-nums ${lightboxBtnClass}`}
                >
                  {Math.round(scale * 100)}%
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label="放大"
                  title="放大 (+)"
                  disabled={scale >= MAX_LIGHTBOX_SCALE}
                  data-testid="lightbox-zoom-in"
                  onClick={() => setScale((prev) => stepLightboxScale(prev, "in"))}
                  className={lightboxBtnClass}
                >
                  <ZoomIn aria-hidden="true" className="size-4" />
                </Button>
                <Separator orientation="vertical" className="mx-1 h-4 bg-white/15" />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label="顺时针旋转 90 度"
                  title="旋转 90° (R)"
                  data-testid="lightbox-rotate"
                  onClick={() => setRotation((prev) => nextLightboxRotation(prev))}
                  className={lightboxBtnClass}
                >
                  <RotateCw aria-hidden="true" className="size-4" />
                </Button>
                {displayedImage.caption && (
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={showCaption ? "隐藏生成提示词" : "查看生成提示词"}
                    aria-pressed={showCaption}
                    title="生成提示词 (I)"
                    data-testid="lightbox-caption-toggle"
                    onClick={() => setShowCaption((prev) => !prev)}
                    className={`${lightboxBtnClass} ${showCaption ? "bg-white/15 text-white" : ""}`}
                  >
                    <Info aria-hidden="true" className="size-4" />
                  </Button>
                )}
                {isSameOriginDownloadUrl(displayedImage.downloadHref ?? displayedImage.src) && (
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="下载原图"
                    title="下载原图"
                    data-testid="lightbox-download"
                    className={lightboxBtnClass}
                    render={<a href={displayedImage.downloadHref ?? displayedImage.src} download={displayedImage.name} />}
                  >
                    <Download aria-hidden="true" className="size-4" />
                  </Button>
                )}
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="在新标签页打开原图"
                  title="在新标签页打开原图"
                  className={lightboxBtnClass}
                  render={<a href={displayedImage.src} target="_blank" rel="noreferrer" />}
                >
                  <ExternalLink aria-hidden="true" className="size-4" />
                </Button>
                <DialogClose
                  render={
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      aria-label="关闭预览"
                      title="关闭 (Esc)"
                      data-testid="lightbox-close"
                      className={lightboxBtnClass}
                    />
                  }
                >
                  <X aria-hidden="true" className="size-4" />
                </DialogClose>
              </div>
            </header>

            <div
              onClick={handleStageClick}
              onWheel={handleWheel}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              data-testid="lightbox-stage"
              className={`relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-6 py-4 select-none touch-none sm:px-12 sm:py-6 ${
                scale > 1 ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-default"
              }`}
            >
              <img
                src={displayedImage.src}
                alt={displayedImage.name}
                draggable={false}
                onDoubleClick={handleDoubleClick}
                data-testid="lightbox-image"
                style={{
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale}) rotate(${rotation}deg)`,
                  transition: dragging ? "none" : "transform 160ms cubic-bezier(0.215, 0.61, 0.355, 1)",
                }}
                className={`max-h-full w-auto max-w-full rounded-sm object-contain shadow-2xl will-change-transform motion-reduce:transition-none ${
                  scale > 1 ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in"
                }`}
              />
              {images.length > 1 && activeIndex >= 0 && (
                <>
                  <Button
                    type="button"
                    size="icon-lg"
                    variant="ghost"
                    aria-label="上一张图片"
                    title="上一张图片 (←)"
                    onClick={(event) => {
                      event.stopPropagation();
                      onActiveIdChange(images[(activeIndex - 1 + images.length) % images.length]!.id);
                    }}
                    className="absolute top-1/2 left-4 -translate-y-1/2 rounded-full border border-white/15 bg-black/45 text-white/90 shadow-lg backdrop-blur-sm hover:bg-black/65 hover:text-white focus-visible:ring-white/60 before:rounded-full"
                  >
                    <ChevronLeft aria-hidden="true" className="size-5" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-lg"
                    variant="ghost"
                    aria-label="下一张图片"
                    title="下一张图片 (→)"
                    onClick={(event) => {
                      event.stopPropagation();
                      onActiveIdChange(images[(activeIndex + 1) % images.length]!.id);
                    }}
                    className="absolute top-1/2 right-4 -translate-y-1/2 rounded-full border border-white/15 bg-black/45 text-white/90 shadow-lg backdrop-blur-sm hover:bg-black/65 hover:text-white focus-visible:ring-white/60 before:rounded-full"
                  >
                    <ChevronRight aria-hidden="true" className="size-5" />
                  </Button>
                </>
              )}
              {showCaption && displayedImage.caption && (
                <div
                  data-testid="lightbox-caption-panel"
                  onClick={(event) => event.stopPropagation()}
                  onWheel={(event) => event.stopPropagation()}
                  onPointerDown={(event) => event.stopPropagation()}
                  className="absolute top-2 right-4 z-10 flex w-[min(24rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-white/15 bg-zinc-950/90 text-white shadow-2xl backdrop-blur-md"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3 py-2">
                    <span className="text-xs font-medium text-white/90">生成提示词</span>
                    <div className="flex items-center gap-0.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={async () => {
                          const ok = await copyTextToClipboard(displayedImage.caption ?? "");
                          if (!ok) return;
                          setCopiedCaption(true);
                          if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                          copyTimerRef.current = setTimeout(() => setCopiedCaption(false), 1600);
                        }}
                        className={`h-6 px-2 text-[11px] ${lightboxBtnClass}`}
                      >
                        {copiedCaption ? <Check aria-hidden="true" className="size-3" /> : <Copy aria-hidden="true" className="size-3" />}
                        <span>{copiedCaption ? "已复制" : "复制"}</span>
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label="关闭提示词面板"
                        onClick={() => setShowCaption(false)}
                        className={`size-6 ${lightboxBtnClass}`}
                      >
                        <X aria-hidden="true" className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                  <ScrollArea
                    className="h-auto max-h-64 [&_[data-slot=scroll-area-thumb]]:bg-white/25"
                    scrollFade
                    overscrollContain
                  >
                    <p className="select-text px-3 py-2.5 text-xs leading-relaxed break-words whitespace-pre-wrap text-white/80">
                      {displayedImage.caption}
                    </p>
                  </ScrollArea>
                </div>
              )}
            </div>
          </DialogPrimitive.Popup>
        </DialogPortal>
      )}
    </Dialog>
  );
}

export function AttachmentPreview({
  attachments,
  urlFor,
  onRemove,
  onReuseImage,
  compact = false,
  variant,
  align = "start",
}: {
  attachments: AttachmentMeta[];
  urlFor: (attachmentId: string) => string;
  onRemove?: (attachmentId: string) => void;
  onReuseImage?: (meta: AttachmentMeta) => void;
  /** Composer 草稿中使用小缩略图，聊天流中使用大缩略图。 */
  compact?: boolean;
  /** 展示形态：gallery 用于助手生成的展示型大图卡片。 */
  variant?: "compact" | "default" | "gallery";
  align?: "start" | "end";
}) {
  const [previewId, setPreviewId] = useState<string | null>(null);

  const images = attachments.filter((meta) => meta.mimeType.startsWith("image/"));
  const files = attachments.filter((meta) => !meta.mimeType.startsWith("image/"));

  if (attachments.length === 0) return null;

  const effectiveVariant = variant ?? (compact ? "compact" : "default");
  const isGallery = effectiveVariant === "gallery";
  const lightboxItems: LightboxImageItem[] = images.map((meta) => ({
    id: meta.id,
    name: meta.name,
    src: urlFor(meta.id),
    size: meta.size,
    caption: meta.caption,
  }));

  return (
    <div
      className={`flex flex-wrap items-center ${isGallery ? "mt-3 gap-3" : "gap-1.5"} ${align === "end" ? "justify-end" : ""}`}
      data-testid={isGallery ? "assistant-attachment-gallery" : undefined}
    >
      {images.map((meta) =>
        isGallery ? (
          <figure
            key={meta.id}
            className="group relative flex max-w-full flex-col overflow-hidden rounded-xl border border-border/65 bg-muted/25 shadow-xs"
          >
            <button
              type="button"
              data-testid="attachment-image"
              data-attachment-id={meta.id}
              title={`${meta.name} · ${formatSize(meta.size)}`}
              aria-label={`预览图片 ${meta.name}`}
              onClick={() => setPreviewId(meta.id)}
              className="flex min-h-20 min-w-36 cursor-zoom-in items-center justify-center overflow-hidden bg-muted/20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <img
                src={urlFor(meta.id)}
                alt={meta.name}
                loading="lazy"
                decoding="async"
                className="max-h-96 w-auto max-w-full object-contain transition-opacity group-hover:opacity-95"
              />
            </button>
            <figcaption className="flex items-center justify-between gap-2 border-t border-border/50 bg-background/80 px-2.5 py-1.5 text-[11px] text-muted-foreground">
              <span className="min-w-0 truncate font-mono" title={meta.name}>
                {meta.name}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <span className="font-mono tabular-nums">{formatSize(meta.size)}</span>
                {onReuseImage && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-testid={`reuse-attachment-${meta.id}`}
                    title="引用此图到输入框继续编辑"
                    onClick={() => onReuseImage(meta)}
                    className="h-6 px-1.5 text-[11px]"
                  >
                    <ImagePlus aria-hidden="true" className="size-3" />
                    <span>继续编辑</span>
                  </Button>
                )}
                <Button
                  size="icon-xs"
                  variant="ghost"
                  title="下载原图"
                  aria-label={`下载 ${meta.name}`}
                  className="size-6"
                  render={<a href={urlFor(meta.id)} download={meta.name} />}
                >
                  <Download aria-hidden="true" className="size-3" />
                </Button>
              </div>
            </figcaption>
          </figure>
        ) : (
          <div key={meta.id} className="relative">
            <button
              type="button"
              data-testid="attachment-image"
              data-attachment-id={meta.id}
              title={`${meta.name} · ${formatSize(meta.size)}`}
              aria-label={`预览图片 ${meta.name}`}
              onClick={() => setPreviewId(meta.id)}
              className={`block cursor-pointer overflow-hidden border border-border/70 bg-muted transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                effectiveVariant === "compact" ? "rounded-lg" : "rounded-xl"
              }`}
            >
              <img
                src={urlFor(meta.id)}
                alt={meta.name}
                loading="lazy"
                decoding="async"
                className={
                  effectiveVariant === "compact"
                    ? "size-12 object-cover"
                    : "h-24 w-auto max-w-60 object-cover"
                }
              />
            </button>
            {onRemove && (
              <Button
                type="button"
                size="icon-xs"
                variant="outline"
                aria-label={`移除附件 ${meta.name}`}
                title="移除附件"
                onClick={() => onRemove(meta.id)}
                className="absolute -top-1.5 -right-1.5 size-5 rounded-full bg-background p-0 text-muted-foreground shadow-sm hover:text-foreground before:rounded-full"
              >
                <X aria-hidden="true" className="size-3" />
              </Button>
            )}
          </div>
        ),
      )}

      {files.map((meta) =>
        onRemove ? (
          <Badge
            key={meta.id}
            variant="outline"
            size="sm"
            className="gap-1 font-normal text-muted-foreground"
            title={`${meta.name} · ${formatSize(meta.size)}`}
          >
            <Paperclip aria-hidden="true" className="size-3" />
            <span className="max-w-[160px] truncate">{meta.name}</span>
            <button
              type="button"
              aria-label={`移除附件 ${meta.name}`}
              onClick={() => onRemove(meta.id)}
              className="cursor-pointer rounded-xs hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
            >
              <X aria-hidden="true" className="size-3" />
            </button>
          </Badge>
        ) : (
          <Badge
            key={meta.id}
            variant="outline"
            size="sm"
            className="gap-1 font-normal text-muted-foreground hover:text-foreground"
            title={`${meta.name} · ${formatSize(meta.size)}`}
            render={<a href={urlFor(meta.id)} target="_blank" rel="noreferrer" />}
          >
            <Paperclip aria-hidden="true" className="size-3" />
            <span className="max-w-[160px] truncate">{meta.name}</span>
          </Badge>
        ),
      )}

      <ImageLightbox
        images={lightboxItems}
        activeId={previewId}
        onActiveIdChange={setPreviewId}
      />
    </div>
  );
}
