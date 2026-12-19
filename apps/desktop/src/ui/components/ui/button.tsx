// shadcn/ui Button（本地化拷贝：cva 变体 + asChild 略去，本段用不到 Slot）。
// 换装校准（DESIGN.md·Buttons & Interactive Controls）：主按钮实心黑、高 32px、
// 13px/500、8px 圆角，hover #222222 / active #333333；次按钮透明底 1px 结构线边框、
// hover #FAFAFA + 边框加深 #D4D4D4；图标按钮 28×28。variant 名保持向后兼容。
import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";

import { cn } from "../../lib/utils.js";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-[13px] font-medium leading-none transition-colors disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-offset-2 focus-visible:ring-offset-background aria-invalid:ring-destructive/20 aria-invalid:border-destructive",
  {
    variants: {
      variant: {
        // Primary：实心 #000000、白字；hover/active 按规范两档灰黑。
        default: "bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-active",
        destructive: "bg-[var(--wb-danger-fill)] text-[var(--wb-danger-ink)] hover:bg-[var(--wb-danger-fill)]/90 focus-visible:ring-destructive/30",
        // Secondary（DESIGN.md Ghost 型）：透明底 + 1px 结构线，hover 落 #FAFAFA、边框加深。
        outline: "border border-input bg-transparent text-on-surface hover:bg-hover-canvas hover:border-border-strong",
        // 面底型次级（原 secondary 语义保留：surface-container-low 底）。
        secondary: "bg-secondary text-secondary-foreground hover:bg-surface-container",
        ghost: "border border-transparent bg-transparent hover:bg-[var(--wb-hover)] hover:text-on-surface active:bg-[var(--wb-accent-wash)] active:text-[var(--wb-accent)]",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        // 规范主按钮 32px；sm 28px 与图标按钮同高；icon 28×28。
        default: "h-8 px-3 has-[>svg]:px-2.5",
        sm: "h-7 gap-1.5 rounded-md px-2.5 has-[>svg]:px-2",
        lg: "h-9 rounded-md px-5 has-[>svg]:px-4",
        icon: "size-7",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function Button({ className, variant, size, ...props }: ComponentProps<"button"> & VariantProps<typeof buttonVariants>) {
  return <button type="button" data-slot="button" className={cn(buttonVariants({ variant, size, className }))} {...props} />;
}

export { Button, buttonVariants };
