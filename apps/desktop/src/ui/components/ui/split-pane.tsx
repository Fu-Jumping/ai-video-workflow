// 可折叠双栏容器（DESIGN.md·Layout & Spacing 的 Master Split）。
// 左栏弹性（最小 640px 由调用方内容约束），右栏 380–520px 可拖拽调宽；
// 分隔手柄 = 1px 结构线 + 隐形 8px 抓取区，hover 显黑色 1px 追踪线，双击折叠/展开。
// 响应式：<1280px 右栏改为覆盖式抽屉（顶栏切换按钮由调用方提供），≥1280px 双栏并开。
// 只用 CSS 断点与鼠标事件，不依赖 matchMedia（jsdom 组件测试可直接渲染）。
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { cn } from "../../lib/utils.js";

export interface SplitPaneProps {
  left: ReactNode;
  right: ReactNode;
  /** 右栏折叠态（受控）：true 时右栏与手柄都不渲染，左栏占满。 */
  collapsed: boolean;
  /** 折叠/展开的第二入口（双击手柄）。不传则双击无效果。 */
  onCollapsedChange?: (collapsed: boolean) => void;
  /** 右栏初始宽度（px，按 min/max 钳制；缺省 440）。 */
  initialRightWidth?: number;
  minRightWidth?: number;
  maxRightWidth?: number;
  className?: string;
  leftClassName?: string;
  rightClassName?: string;
}

const DEFAULT_RIGHT_WIDTH = 440;
const DEFAULT_MIN_RIGHT = 380;
const DEFAULT_MAX_RIGHT = 520;
/** 键盘单次调整步长（px）。 */
const KEYBOARD_STEP = 24;

/** 主分栏：左内容 / 右 AI 面板。宽度状态在组件内自持，折叠态由调用方受控。 */
export function SplitPane({
  left,
  right,
  collapsed,
  onCollapsedChange,
  initialRightWidth = DEFAULT_RIGHT_WIDTH,
  minRightWidth = DEFAULT_MIN_RIGHT,
  maxRightWidth = DEFAULT_MAX_RIGHT,
  className,
  leftClassName,
  rightClassName,
}: SplitPaneProps) {
  const [rightWidth, setRightWidth] = useState(() => Math.min(maxRightWidth, Math.max(minRightWidth, initialRightWidth)));
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    cleanupDragRef.current?.();
  }, []);

  useEffect(() => {
    if (collapsed) {
      cleanupDragRef.current?.();
    }
  }, [collapsed]);

  /** 手柄拖拽：右栏在左侧，向左拖 = 加宽；全程钳制在 [min, max]。 */
  const beginDrag = useCallback(
    (down: React.MouseEvent) => {
      if (down.button !== 0) return;
      down.preventDefault();
      cleanupDragRef.current?.();
      dragRef.current = { startX: down.clientX, startWidth: rightWidth };
      const onMove = (move: MouseEvent): void => {
        const start = dragRef.current;
        if (start === null) return;
        setRightWidth(Math.min(maxRightWidth, Math.max(minRightWidth, start.startWidth + (start.startX - move.clientX))));
      };
      const cleanup = (): void => {
        dragRef.current = null;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", cleanup);
        window.removeEventListener("blur", cleanup);
        if (cleanupDragRef.current === cleanup) {
          cleanupDragRef.current = null;
        }
      };
      cleanupDragRef.current = cleanup;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", cleanup);
      window.addEventListener("blur", cleanup);
    },
    [rightWidth, minRightWidth, maxRightWidth],
  );

  /** 手柄键盘操作（UI 打磨轮补齐）：←/→ 每次 ±24px 调宽（与拖拽同向），Enter/Space 折叠（与双击等效）。 */
  const handleDividerKeyDown = useCallback(
    (event: React.KeyboardEvent): void => {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const delta = event.key === "ArrowLeft" ? KEYBOARD_STEP : -KEYBOARD_STEP;
        setRightWidth((current) => Math.min(maxRightWidth, Math.max(minRightWidth, current + delta)));
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onCollapsedChange?.(true);
      }
    },
    [minRightWidth, maxRightWidth, onCollapsedChange],
  );

  return (
    <div className={cn("relative flex min-h-0 flex-1", className)} data-testid="split-pane" data-collapsed={collapsed}>
      <div className={cn("min-w-0 flex-1", leftClassName)} data-testid="split-pane-left">
        {left}
      </div>

      {!collapsed && (
        <>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="调整右栏宽度"
            aria-valuenow={rightWidth}
            aria-valuemin={minRightWidth}
            aria-valuemax={maxRightWidth}
            tabIndex={0}
            data-testid="split-pane-divider"
            onMouseDown={beginDrag}
            onDoubleClick={() => onCollapsedChange?.(true)}
            onKeyDown={handleDividerKeyDown}
            className="border-border hover:bg-primary relative z-10 hidden w-px shrink-0 cursor-col-resize border-l bg-transparent transition-colors hover:transition-none outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring xl:block"
          >
            {/* 隐形 8px 抓取边距：命中区扩到缝两侧各 3.5px */}
            <span aria-hidden className="absolute inset-y-0 -left-[3.5px] -right-[3.5px]" />
          </div>

          <aside
            data-testid="split-pane-panel"
            style={{ "--split-pane-right-width": `${rightWidth}px` } as CSSProperties}
            className={cn(
              "border-border bg-canvas min-w-0 shrink-0",
              // <1280px：覆盖式抽屉（含浮层微阴影）；≥1280px：并排静态栏，宽度走内联变量。
              "absolute inset-y-0 right-0 z-20 w-[min(32.5rem,calc(100vw-3rem))] border-l shadow-overlay",
              "xl:static xl:z-auto xl:w-[var(--split-pane-right-width)] xl:shadow-none",
              rightClassName,
            )}
          >
            {right}
          </aside>
        </>
      )}
    </div>
  );
}
