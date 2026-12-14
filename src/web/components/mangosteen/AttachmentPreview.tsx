import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type WheelEvent } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Paperclip,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { AttachmentMeta } from "../../../core/types.ts";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogDescription,
  DialogPortal,
  DialogPrimitive,
  DialogTitle,
} from "../ui/dialog.tsx";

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

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AttachmentPreview({
  attachments,
  urlFor,
  onRemove,
  compact = false,
  align = "start",
}: {
  attachments: AttachmentMeta[];
  urlFor: (attachmentId: string) => string;
  onRemove?: (attachmentId: string) => void;
  /** Composer 草稿中使用小缩略图，聊天流中使用大缩略图。 */
  compact?: boolean;
  align?: "start" | "end";
}) {
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const suppressBackdropClickRef = useRef(false);

  const images = attachments.filter((meta) => meta.mimeType.startsWith("image/"));
  const files = attachments.filter((meta) => !meta.mimeType.startsWith("image/"));
  const activeIndex = previewId === null ? -1 : images.findIndex((meta) => meta.id === previewId);
  const activeImage = activeIndex >= 0 ? images[activeIndex]! : null;

  const resetTransform = () => {
    setScale(1);
    setRotation(0);
    setPan({ x: 0, y: 0 });
    setDragging(false);
    dragRef.current = null;
  };

  useEffect(() => {
    resetTransform();
  }, [previewId]);

  useEffect(() => {
    if (!activeImage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft" && images.length > 1) {
        event.preventDefault();
        setPreviewId(images[(activeIndex - 1 + images.length) % images.length]!.id);
      } else if (event.key === "ArrowRight" && images.length > 1) {
        event.preventDefault();
        setPreviewId(images[(activeIndex + 1) % images.length]!.id);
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
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeImage, activeIndex, images]);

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
      setPreviewId(null);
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

  if (attachments.length === 0) return null;

  const isTransformed = scale !== 1 || rotation !== 0 || pan.x !== 0 || pan.y !== 0;
  const toolButtonClass =
    "inline-flex size-8 items-center justify-center rounded-md text-white/85 transition-colors hover:bg-white/15 hover:text-white focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40";

  return (
    <div className={`flex flex-wrap items-center gap-1.5 ${align === "end" ? "justify-end" : ""}`}>
      {images.map((meta) => (
        <div key={meta.id} className="relative">
          <button
            type="button"
            data-testid="attachment-image"
            data-attachment-id={meta.id}
            title={`${meta.name} · ${formatSize(meta.size)}`}
            aria-label={`预览图片 ${meta.name}`}
            onClick={() => setPreviewId(meta.id)}
            className={`block overflow-hidden border border-border/70 bg-muted transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
              compact ? "rounded-lg" : "rounded-xl"
            }`}
          >
            <img
              src={urlFor(meta.id)}
              alt={meta.name}
              loading="lazy"
              decoding="async"
              className={
                compact
                  ? "size-12 object-cover"
                  : "h-24 w-auto max-w-60 object-cover"
              }
            />
          </button>
          {onRemove && (
            <button
              type="button"
              aria-label={`移除附件 ${meta.name}`}
              title="移除附件"
              onClick={() => onRemove(meta.id)}
              className="absolute -top-1.5 -right-1.5 rounded-full border border-border bg-background p-0.5 text-muted-foreground shadow-sm hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      ))}

      {files.map((meta) =>
        onRemove ? (
          <span
            key={meta.id}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background/80 px-1.5 py-0.5 text-[11px] text-muted-foreground"
            title={`${meta.name} · ${formatSize(meta.size)}`}
          >
            <Paperclip className="size-3" />
            <span className="max-w-[160px] truncate">{meta.name}</span>
            <button
              type="button"
              aria-label={`移除附件 ${meta.name}`}
              onClick={() => onRemove(meta.id)}
              className="hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </span>
        ) : (
          <a
            key={meta.id}
            href={urlFor(meta.id)}
            target="_blank"
            rel="noreferrer"
            title={`${meta.name} · ${formatSize(meta.size)}`}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background/80 px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
          >
            <Paperclip className="size-3" />
            <span className="max-w-[160px] truncate">{meta.name}</span>
          </a>
        ),
      )}

      <Dialog open={activeImage !== null} onOpenChange={(open) => !open && setPreviewId(null)}>
        {activeImage && (
          <DialogPortal>
            <DialogBackdrop className="bg-black/55 backdrop-blur-md" />
            <DialogPrimitive.Popup
              data-testid="attachment-lightbox"
              className="fixed inset-0 z-50 flex flex-col text-white outline-none transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0"
            >
              <header className="flex h-12 shrink-0 items-center justify-between gap-4 px-4">
                <div className="flex min-w-0 items-center gap-2.5">
                  <DialogTitle className="truncate font-sans text-sm font-medium text-white/95">
                    {activeImage.name}
                  </DialogTitle>
                  {images.length > 1 && (
                    <span className="shrink-0 text-xs text-white/70 tabular-nums">
                      {activeIndex + 1} / {images.length}
                    </span>
                  )}
                  <DialogDescription className="sr-only">
                    {formatSize(activeImage.size)}
                    {images.length > 1 ? " · 左右方向键切换" : ""}
                    {" · 滚轮缩放 · 双击放大 · 点击空白处或按 Esc 关闭"}
                  </DialogDescription>
                </div>

                <div className="flex shrink-0 items-center gap-0.5" data-testid="lightbox-controls">
                  <button
                    type="button"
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
                    className={toolButtonClass}
                  >
                    <ZoomOut className="size-4" />
                  </button>
                  <button
                    type="button"
                    aria-label="重置缩放"
                    title="重置缩放与旋转 (0)"
                    disabled={!isTransformed}
                    data-testid="lightbox-zoom-reset"
                    onClick={resetTransform}
                    className="inline-flex h-8 min-w-11 items-center justify-center rounded-md px-1.5 font-mono text-xs text-white/85 tabular-nums transition-colors hover:bg-white/15 hover:text-white focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
                  >
                    {Math.round(scale * 100)}%
                  </button>
                  <button
                    type="button"
                    aria-label="放大"
                    title="放大 (+)"
                    disabled={scale >= MAX_LIGHTBOX_SCALE}
                    data-testid="lightbox-zoom-in"
                    onClick={() => setScale((prev) => stepLightboxScale(prev, "in"))}
                    className={toolButtonClass}
                  >
                    <ZoomIn className="size-4" />
                  </button>
                  <span aria-hidden="true" className="mx-1 h-4 w-px bg-white/15" />
                  <button
                    type="button"
                    aria-label="顺时针旋转 90 度"
                    title="旋转 90° (R)"
                    data-testid="lightbox-rotate"
                    onClick={() => setRotation((prev) => nextLightboxRotation(prev))}
                    className={toolButtonClass}
                  >
                    <RotateCw className="size-4" />
                  </button>
                  <a
                    href={urlFor(activeImage.id)}
                    download={activeImage.name}
                    title="下载原图"
                    aria-label="下载原图"
                    className={toolButtonClass}
                  >
                    <Download className="size-4" />
                  </a>
                  <a
                    href={urlFor(activeImage.id)}
                    target="_blank"
                    rel="noreferrer"
                    title="在新标签页打开原图"
                    aria-label="在新标签页打开原图"
                    className={toolButtonClass}
                  >
                    <ExternalLink className="size-4" />
                  </a>
                  <DialogClose
                    aria-label="关闭预览"
                    title="关闭 (Esc)"
                    data-testid="lightbox-close"
                    className={toolButtonClass}
                  >
                    <X className="size-4" />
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
                className={`relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-6 pt-4 pb-12 select-none touch-none sm:px-12 ${
                  scale > 1 ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-default"
                }`}
              >
                <img
                  src={urlFor(activeImage.id)}
                  alt={activeImage.name}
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
                {images.length > 1 && (
                  <>
                    <button
                      type="button"
                      aria-label="上一张图片"
                      title="上一张图片 (←)"
                      onClick={(event) => {
                        event.stopPropagation();
                        setPreviewId(images[(activeIndex - 1 + images.length) % images.length]!.id);
                      }}
                      className="absolute top-1/2 left-4 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full border border-white/15 bg-black/45 text-white/90 shadow-lg backdrop-blur-sm transition-colors hover:bg-black/65 focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:outline-none"
                    >
                      <ChevronLeft className="size-5" />
                    </button>
                    <button
                      type="button"
                      aria-label="下一张图片"
                      title="下一张图片 (→)"
                      onClick={(event) => {
                        event.stopPropagation();
                        setPreviewId(images[(activeIndex + 1) % images.length]!.id);
                      }}
                      className="absolute top-1/2 right-4 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full border border-white/15 bg-black/45 text-white/90 shadow-lg backdrop-blur-sm transition-colors hover:bg-black/65 focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:outline-none"
                    >
                      <ChevronRight className="size-5" />
                    </button>
                  </>
                )}
              </div>
            </DialogPrimitive.Popup>
          </DialogPortal>
        )}
      </Dialog>
    </div>
  );
}
