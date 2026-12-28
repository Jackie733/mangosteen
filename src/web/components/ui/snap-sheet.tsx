import { useMemo, useRef, useState, type ReactNode } from "react";
import { Maximize2, Minimize2, X } from "lucide-react";
import { Drawer } from "vaul";
import { cn } from "../../lib/utils.ts";
import { Button } from "./button.tsx";

export const SNAP_SHEET_PEEK = 0.6;
export const SNAP_SHEET_FULL = 0.92;
export const SNAP_SHEET_POINTS: [number, number] = [SNAP_SHEET_PEEK, SNAP_SHEET_FULL];

export interface SnapSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: string;
  srOnlyTitle?: boolean;
  headerContent?: ReactNode;
  headerActions?: ReactNode;
  footer?: ReactNode;
  initialSnap?: number;
  snapPoints?: number[];
  showSnapToggle?: boolean;
  showCloseButton?: boolean;
  closeLabel?: string;
  layer?: "drawer" | "dialog";
  nested?: boolean;
  testId?: string;
  contentClassName?: string;
  bodyClassName?: string;
  children: ReactNode;
}

function SnapSheetInstance({
  open,
  onOpenChange,
  title,
  description,
  srOnlyTitle = false,
  headerContent,
  headerActions,
  footer,
  initialSnap = SNAP_SHEET_FULL,
  snapPoints,
  showSnapToggle = true,
  showCloseButton = true,
  closeLabel = "关闭面板",
  layer = "drawer",
  nested = false,
  testId,
  contentClassName,
  bodyClassName,
  children,
}: SnapSheetProps) {
  const normalizedPoints = useMemo(
    () => (snapPoints && snapPoints.length > 0 ? snapPoints : SNAP_SHEET_POINTS),
    [snapPoints],
  );
  const resolvedInitial = normalizedPoints.includes(initialSnap)
    ? initialSnap
    : normalizedPoints[normalizedPoints.length - 1]!;
  const [activeSnap, setActiveSnap] = useState<number | string | null>(resolvedInitial);

  const numericSnap =
    typeof activeSnap === "number" && Number.isFinite(activeSnap)
      ? activeSnap
      : resolvedInitial;
  const minSnap = normalizedPoints[0]!;
  const maxSnap = normalizedPoints[normalizedPoints.length - 1]!;
  const isFull = numericSnap >= maxSnap - 0.01;
  const canToggleSnap = showSnapToggle && normalizedPoints.length > 1;
  const zClass = layer === "dialog" ? "z-[var(--z-dialog)]" : "z-[var(--z-drawer)]";

  const RootComponent = nested ? Drawer.NestedRoot : Drawer.Root;

  return (
    <RootComponent
      open={open}
      onOpenChange={onOpenChange}
      snapPoints={normalizedPoints}
      fadeFromIndex={0}
      activeSnapPoint={activeSnap}
      setActiveSnapPoint={setActiveSnap}
      noBodyStyles
      repositionInputs={false}
    >
      <Drawer.Portal>
        <Drawer.Overlay
          className={cn(
            "fixed inset-0 bg-backdrop backdrop-blur-[1.5px] data-[state=closed]:pointer-events-none [animation-duration:180ms]! [transition-duration:180ms]! motion-reduce:[animation-duration:0ms]! motion-reduce:[transition-duration:0ms]!",
            zClass,
          )}
        />
        <Drawer.Content
          aria-describedby={description ? undefined : undefined}
          className={cn(
            "fixed inset-x-0 bottom-0 mx-auto flex h-[var(--mobile-height,100dvh)] max-w-[44rem] flex-col rounded-t-[20px] border-t border-border bg-[var(--surface-floating)] text-foreground shadow-[var(--elev-3)] outline-none data-[state=closed]:pointer-events-none [animation-duration:180ms]! [transition-duration:180ms]! motion-reduce:[animation-duration:0ms]! motion-reduce:[transition-duration:0ms]!",
            zClass,
            contentClassName,
          )}
        >
          {/* Visible viewport-capped frame matched to active snap point so sticky footers and bounds stay exact */}
          <div
            data-testid={testId}
            data-snap-sheet="true"
            data-snap={String(numericSnap)}
            style={{ height: `calc(var(--mobile-height, 100dvh) * ${numericSnap})` }}
            className="flex min-h-0 w-full flex-col overflow-hidden rounded-t-[20px]"
          >
            {/* Top drag handle (36x4px) */}
            <div className="flex shrink-0 flex-col items-center pt-2.5 pb-1.5">
              <div
                aria-hidden="true"
                className="h-1 w-9 rounded-full bg-[var(--border-strong)]"
              />
            </div>

            {/* Sheet Header */}
            <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 pb-2.5">
              <Drawer.Title
                className={cn(
                  srOnlyTitle
                    ? "sr-only"
                    : "min-w-0 flex-1 truncate text-base font-semibold leading-tight text-foreground",
                )}
              >
                {title}
              </Drawer.Title>
              {description && (
                <Drawer.Description className="sr-only">{description}</Drawer.Description>
              )}

              {headerContent && (
                <div data-vaul-no-drag="" className="min-w-0 flex-1">{headerContent}</div>
              )}

              <div data-vaul-no-drag="" className="flex shrink-0 items-center gap-1">
                {headerActions}
                {canToggleSnap && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xl"
                    data-testid={testId ? `${testId}-snap-toggle` : "snap-sheet-toggle"}
                    aria-label={isFull ? "收起至半屏" : "展开至全屏"}
                    title={isFull ? "收起至半屏" : "展开至全屏"}
                    className="size-10 rounded-full text-muted-foreground"
                    onClick={() => setActiveSnap(isFull ? minSnap : maxSnap)}
                  >
                    {isFull ? (
                      <Minimize2 aria-hidden="true" className="size-4" />
                    ) : (
                      <Maximize2 aria-hidden="true" className="size-4" />
                    )}
                  </Button>
                )}
                {showCloseButton && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xl"
                    aria-label={closeLabel}
                    className="size-10 rounded-full text-muted-foreground"
                    onClick={() => onOpenChange(false)}
                  >
                    <X aria-hidden="true" className="size-4.5" />
                  </Button>
                )}
              </div>
            </div>

            {/* Body */}
            <div className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", bodyClassName)}>
              {children}
            </div>

            {/* Sticky Footer */}
            {footer ? (
              <div className="shrink-0 border-t border-border bg-[var(--surface-floating)] px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]">
                {footer}
              </div>
            ) : (
              <div className="h-[env(safe-area-inset-bottom,0px)] shrink-0" />
            )}
          </div>
        </Drawer.Content>
      </Drawer.Portal>
    </RootComponent>
  );
}

export function SnapSheet(props: SnapSheetProps) {
  const prevOpenRef = useRef(false);
  const epochRef = useRef(0);
  if (props.open && !prevOpenRef.current) {
    epochRef.current += 1;
  }
  prevOpenRef.current = props.open;

  if (!props.open) {
    return null;
  }

  return <SnapSheetInstance key={epochRef.current} {...props} />;
}
