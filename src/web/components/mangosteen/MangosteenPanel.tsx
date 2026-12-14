import type { CSSProperties, ReactNode } from "react";

export function MangosteenPanel({
  side,
  open,
  width,
  children,
}: {
  side: "left" | "right";
  open: boolean;
  width: number | null;
  children?: ReactNode;
}) {
  const id = side === "left" ? "mgs-sidebar" : "mgs-right-panel";
  const label = side === "left" ? "项目与任务导航" : "任务工程面板";
  return (
    <div
      id={id}
      data-testid={id}
      data-side={side}
      data-open={open}
      inert={!open}
      className="mangosteen-panel"
      style={width === null ? undefined : ({ "--mangosteen-panel-size": `${width}px` } as CSSProperties)}
    >
      <aside className="mangosteen-panel-inner" aria-label={label}>
        {children}
      </aside>
    </div>
  );
}
