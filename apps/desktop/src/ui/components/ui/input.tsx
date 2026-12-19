// shadcn/ui Input（本地化拷贝）。
// 换装校准（DESIGN.md·Form Inputs）：高 32px、8px 圆角、底 #FFFFFF、边 1px 结构线；
// focus 变 1px 黑边并取消 outline（无 ring 扩散，保持锐利）。
import type { ComponentProps } from "react";

import { cn } from "../../lib/utils.js";

function Input({ className, type, ...props }: ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "placeholder:text-ink-muted border border-transparent bg-[var(--wb-input-bg)] flex h-8 w-full min-w-0 rounded-md px-3 text-body-md text-on-surface transition-colors outline-none",
        "selection:bg-primary selection:text-primary-foreground file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium",
        "hover:bg-[var(--wb-input-hover)] focus:bg-[var(--wb-input-focus)] focus-visible:ring-[1.5px] focus-visible:ring-[var(--wb-accent)] disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
        "aria-invalid:bg-[color-mix(in_oklab,var(--wb-danger)_12%,var(--wb-input-bg))] aria-invalid:ring-1 aria-invalid:ring-destructive/45",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
