import type { CSSProperties, ReactNode, Ref } from "react";

export function MangosteenPanel({
  side,
  open,
  width,
  modal = false,
  drawerKind,
  panelRef,
  children,
}: {
  side: "left" | "right";
  open: boolean;
  width: number | null;
  modal?: boolean;
  drawerKind?: "mobile-sidebar" | "overlay-right-panel";
  panelRef?: Ref<HTMLDivElement>;
  children?: ReactNode;
}) {
  const id = side === "left" ? "mgs-sidebar" : "mgs-right-panel";
  const label = side === "left" ? "项目与任务导航" : "任务工程面板";
  const isModalOpen = modal && open;
  return (
    <div
      ref={panelRef}
      id={id}
      data-testid={id}
      data-side={side}
      data-open={open}
      inert={!open}
      className="mangosteen-panel"
      style={width === null ? undefined : ({ "--mangosteen-panel-size": `${width}px` } as CSSProperties)}
    >
      <aside
        className={isModalOpen ? "mangosteen-panel-inner outline-none" : "mangosteen-panel-inner"}
        role={isModalOpen ? "dialog" : undefined}
        aria-modal={isModalOpen ? true : undefined}
        aria-label={label}
        data-drawer={isModalOpen ? (drawerKind ?? (side === "left" ? "mobile-sidebar" : "overlay-right-panel")) : undefined}
        tabIndex={isModalOpen ? -1 : undefined}
      >
        {children}
      </aside>
    </div>
  );
}
