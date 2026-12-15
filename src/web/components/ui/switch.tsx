"use client";

import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import type React from "react";
import { cn } from "../../lib/utils.ts";

export function Switch({
  className,
  size = "default",
  ...props
}: SwitchPrimitive.Root.Props & {
  size?: "sm" | "default";
}): React.ReactElement {
  return (
    <SwitchPrimitive.Root
      className={cn(
        "relative inline-flex shrink-0 cursor-pointer items-center rounded-full border border-transparent bg-input p-0.5 outline-none ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-offset-background data-checked:bg-primary data-disabled:cursor-not-allowed data-disabled:opacity-50",
        size === "sm"
          ? "[--thumb-size:14px] h-[18px] w-[32px]"
          : "[--thumb-size:16px] h-[20px] w-[36px]",
        className,
      )}
      data-size={size}
      data-slot="switch"
      {...props}
    >
      <SwitchPrimitive.Thumb
        className="pointer-events-none block size-(--thumb-size) rounded-full bg-background ring-0 transition-transform duration-150 ease-out motion-reduce:transition-none data-checked:translate-x-(--thumb-size)"
        data-slot="switch-thumb"
      />
    </SwitchPrimitive.Root>
  );
}

export { SwitchPrimitive };
