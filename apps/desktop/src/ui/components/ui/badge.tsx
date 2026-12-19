// shadcn/ui Badge（本地化拷贝；asChild/Slot 本段用不到，不引 Radix 依赖）。
// 换装校准（DESIGN.md·Badge Pills & Status Markers）：全圆角 pill、高 20px、
// 水平内边距 8px、label-xs（JetBrains Mono 10px）；新增 running 变体 = Agent Running
// （黑底白字 + 4px 白色脉动圆点）；既有变体名保持向后兼容。
import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";

import { cn } from "../../lib/utils.js";

const badgeVariants = cva(
  "inline-flex h-5 items-center justify-center gap-1.5 rounded-full border px-2 text-label-xs w-fit whitespace-nowrap shrink-0 [&>svg]:size-3 [&>svg]:pointer-events-none transition-colors overflow-hidden",
  {
    variants: {
      variant: {
        // Inactive/Info：底 #FAFAFA、边 1px #EAEAEA、字 #666666。
        default: "border-border bg-hover-canvas text-ink-secondary",
        secondary: "border-transparent bg-secondary text-secondary-foreground",
        destructive:
          "border-[color-mix(in_oklab,var(--wb-danger)_38%,transparent)] bg-[var(--wb-danger-wash)] text-[var(--wb-danger)]",
        outline: "border-border text-on-surface",
        // Agent Running：黑底白字 + 白色脉动圆点（圆点在组件内渲染）。
        running: "border-transparent bg-primary text-primary-foreground",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

function Badge({ className, variant, ...props }: ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return (
    <span data-slot="badge" data-variant={variant} className={cn(badgeVariants({ variant }), className)} {...props}>
      {variant === "running" && <span aria-hidden className="animate-pulse-dot size-1 shrink-0 rounded-full bg-primary-foreground" />}
      {props.children}
    </span>
  );
}

export { Badge, badgeVariants };
